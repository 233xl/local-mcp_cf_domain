import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectPiAuth,
} from "../availability.js";
import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { sanitizeSensitiveText } from "../store.js";
import { createTaskDiskLogger } from "../task-log.js";
import { createBinResolver, guardMacAppQuarantine, resolveCwdPath } from "./bin-resolve.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;

function extractPiAssistantText(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

/**
 * Create the native persistent bidirectional `pi --mode rpc` provider adapter.
 */
export function createPiAdapter({
  findBin: findBinOverride,
  spawnRpc: spawnRpcOverride,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
  onApprovalRequired = null,
} = {}) {
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const piBinCandidate = String(effectiveEnv.PI_COMMAND || effectiveEnv.PI_ACP_PI_COMMAND || "").trim();

  const resolvePiBin = createBinResolver({
    findBinOverride,
    names: ["pi"],
    extraCandidates: () => [
      ...(piBinCandidate ? [piBinCandidate] : []),
      path.join(effectiveHome, ".pi", "bin", process.platform === "win32" ? "pi.exe" : "pi"),
      path.join(effectiveHome, ".local", "bin", process.platform === "win32" ? "pi.exe" : "pi"),
    ],
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolvePiBin().path;

  const sessions = new Map(); // sessionKey -> { key, cwd, sessionId, rpc, isStreaming, idleTimer, activeRun }
  const activeRunsByTaskId = new Map();
  const pendingUiRequests = new Map();
  let closing = false;
  let approvalHandler = typeof onApprovalRequired === "function" ? onApprovalRequired : null;

  function setApprovalHandler(fn) {
    approvalHandler = typeof fn === "function" ? fn : null;
  }

  function clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function touchIdleTimer(entry) {
    clearIdleTimer(entry);
    if (!entry || entry.rpc.closed || entry.activeRun || !idleTtlMs || idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      sessions.delete(entry.key);
      void entry.rpc.close("Idle TTL expired").catch(() => {});
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  }

  function finishRun(run, patch = {}) {
    if (!run || run.settled) return;
    run.settled = true;
    activeRunsByTaskId.delete(run.taskId);
    if (run.entry?.activeRun === run) {
      run.entry.activeRun = null;
      run.entry.isStreaming = false;
    }
    const status = patch.status || "completed";
    const cleanSummary = sanitizeSensitiveText(run.outputText || "").trim();
    if (run.store && run.taskId) {
      run.store.updateTask(run.taskId, {
        status,
        statusMessage: patch.statusMessage || (status === "completed" ? "Pi turn completed" : "Pi turn stopped"),
        inputRequests: {},
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        ...(status === "completed"
          ? { result: { summary: cleanSummary || "Pi turn completed.", ...(run.sessionId ? { sessionId: run.sessionId } : {}) } }
          : {}),
        ...(patch.error ? { error: patch.error } : {}),
      });
    }
    run.diskLogger?.logExit?.({ code: status === "failed" ? 1 : 0, status });
    if (run.entry) touchIdleTimer(run.entry);
  }

  function handlePiEvent(entry, evt) {
    if (!evt || typeof evt !== "object") return;
    const type = String(evt.type || "").trim();

    if (type === "agent_start" || type === "turn_start") {
      entry.isStreaming = true;
      return;
    }

    if (type === "extension_ui_request") {
      const run = entry.activeRun;
      const reqId = String(evt.id || `pi_ui_${Date.now()}`);
      const method = String(evt.method || "confirm");
      if (!run || run.settled) {
        try {
          entry.rpc.sendRaw({ type: "extension_ui_response", id: reqId, cancelled: true });
        } catch {}
        return;
      }
      if (method === "notify" || method === "setStatus" || method === "setWidget") return;
      const title = sanitizeSensitiveText(String(evt.title || evt.message || `Pi UI request (${method})`));
      const options = Array.isArray(evt.options) && evt.options.length > 0
        ? evt.options.map((opt) =>
            typeof opt === "string" ? { optionId: opt, name: opt, kind: "allow_once" } : { optionId: String(opt.id || opt.value || opt.label), name: String(opt.label || opt.id), kind: "allow_once" }
          )
        : [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ];
      const pendingPerm = {
        requestId: reqId,
        sessionId: run.sessionId || entry.sessionId,
        engine: "pi",
        kind: "other",
        title,
        reason: sanitizeSensitiveText(String(evt.message || "")),
        options,
      };
      pendingUiRequests.set(run.taskId, {
        taskId: run.taskId,
        requestId: reqId,
        sessionId: pendingPerm.sessionId,
        method,
        entry,
      });
      run.store?.updateTask?.(run.taskId, {
        status: "input_required",
        statusMessage: `Pi extension request: ${title}`,
        inputRequests: { acp_permission: pendingPerm },
      });
      run.diskLogger?.logEvent?.("extension_ui_request", title);
      const snap = run.store?.getTask?.(run.taskId) || {
        taskId: run.taskId,
        engine: "pi",
        sessionId: pendingPerm.sessionId,
        inputRequests: { acp_permission: pendingPerm },
      };
      approvalHandler?.(snap, pendingPerm);
      return;
    }

    const run = entry.activeRun;
    if (!run || run.settled) {
      if (type === "agent_end" || type === "agent_settled") entry.isStreaming = false;
      return;
    }

    if (type === "message_update") {
      const aEvt = evt.assistantMessageEvent;
      if (aEvt?.type === "text_delta" && typeof aEvt.delta === "string") {
        const clean = sanitizeSensitiveText(aEvt.delta);
        if (clean) {
          run.outputText += clean;
          run.hasStreamedDeltas = true;
          run.store?.appendTaskOutput?.(run.taskId, clean);
          run.diskLogger?.writeChunk?.("stdout", clean);
        }
      }
      return;
    }

    if (type === "message_end" && evt.message?.role === "assistant") {
      if (!run.hasStreamedDeltas) {
        const text = sanitizeSensitiveText(extractPiAssistantText(evt.message));
        if (text) {
          const sep = run.outputText ? "\n" : "";
          run.outputText += `${sep}${text}`;
          run.store?.appendTaskOutput?.(run.taskId, `${sep}${text}`);
          run.diskLogger?.writeChunk?.("stdout", `${sep}${text}`);
        }
      }
      if (evt.message.errorMessage) {
        run.lastError = sanitizeSensitiveText(String(evt.message.errorMessage));
      }
      return;
    }

    if (type === "tool_execution_start" && evt.toolName) {
      run.diskLogger?.writeChunk?.("stdout", `[tool:${evt.toolName}] start\n`);
      return;
    }

    if (type === "agent_end" || type === "agent_settled") {
      entry.isStreaming = false;
      const errMsg = run.lastError || "";
      if (errMsg && !run.outputText) {
        finishRun(run, {
          status: "failed",
          statusMessage: errMsg,
          error: { code: -32000, message: errMsg },
        });
      } else {
        finishRun(run, {
          status: "completed",
          statusMessage: "Pi turn completed",
        });
      }
    }
  }

  async function acquireSession({ bin, cwd, sessionId = "", model = "", effort = "" } = {}) {
    if (closing) throw new Error("Pi RPC provider is closed.");
    const cleanSid = String(sessionId || "").trim();
    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const key = cleanSid ? `sid:${cleanSid}` : `cwd:${cwd}`;
    const existing = sessions.get(key);
    if (existing && !existing.rpc.closed) {
      clearIdleTimer(existing);
      if (cleanModel && existing.lastModel !== cleanModel) {
        const slashIdx = cleanModel.indexOf("/");
        const setModelCmd =
          slashIdx > 0
            ? { type: "set_model", provider: cleanModel.slice(0, slashIdx), modelId: cleanModel.slice(slashIdx + 1) }
            : { type: "set_model", modelId: cleanModel };
        await existing.rpc.command(setModelCmd, 5000).catch(() => {});
        existing.lastModel = cleanModel;
      }
      if (cleanEffort && existing.lastEffort !== cleanEffort) {
        await existing.rpc.command({ type: "set_thinking_level", level: cleanEffort }, 5000).catch(() => {});
        existing.lastEffort = cleanEffort;
      }
      return existing;
    }
    if (existing) {
      sessions.delete(key);
      await existing.rpc.close().catch(() => {});
    }

    const args = ["--mode", "rpc"];
    if (cleanSid) {
      args.push("--session", cleanSid);
    }
    if (cleanModel) {
      args.push("--model", cleanModel);
    }
    if (cleanEffort) {
      args.push("--thinking", cleanEffort);
    }

    const entry = {
      key,
      cwd,
      sessionId: cleanSid,
      lastModel: cleanModel,
      lastEffort: cleanEffort,
      isStreaming: false,
      idleTimer: null,
      activeRun: null,
      rpc: null,
    };

    const spawnWrapped =
      typeof spawnRpcOverride === "function"
        ? ({ command, args: sArgs, cwd: sCwd, env: sEnv }) =>
            spawnRpcOverride({ bin: command, args: sArgs, cwd: sCwd, env: sEnv })
        : null;

    entry.rpc = createJsonlRpcProcess({
      bin,
      args,
      cwd: cwd || effectiveHome,
      env: effectiveEnv,
      spawnImpl: spawnWrapped,
      diagnosticName: "Pi RPC",
      onEvent: (evt) => handlePiEvent(entry, evt),
      onExit: ({ error }) => {
        entry.isStreaming = false;
        if (sessions.get(entry.key) === entry) sessions.delete(entry.key);
        if (entry.activeRun && !entry.activeRun.settled) {
          finishRun(entry.activeRun, {
            status: "failed",
            statusMessage: error?.message || "Pi process exited",
            error: { code: -32000, message: error?.message || "Pi process exited" },
          });
        }
      },
    });

    try {
      const state = await entry.rpc.command({ type: "get_state" }, 8000);
      if (state?.sessionId) {
        entry.sessionId = String(state.sessionId).trim();
      }
    } catch {
      // Allow tests / lightweight Pi mocks without get_state handler to proceed cleanly.
    }
    if (!entry.sessionId) {
      entry.sessionId = cleanSid || `pi_${Date.now()}`;
    }

    sessions.set(key, entry);
    sessions.set(`sid:${entry.sessionId}`, entry);
    return entry;
  }

  return {
    name: "pi",
    supportsPush: true,
    setApprovalHandler,
    probe() {
      const binRes = resolvePiBin();
      const bin = binRes.path;
      const piAuth = bin ? inspectPiAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && piAuth?.loggedIn);
      const dataDir = path.join(effectiveHome, ".pi");
      const baseProbe = {
        engine: "pi",
        available: Boolean(cliReady || bin),
        installed: Boolean(bin),
        running: sessions.size > 0,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled: false,
        desktopRunning: false,
        supportsPush: Boolean(bin),
        foregroundPush: false,
        queueSupported: Boolean(cliReady),
        bundledBin: Boolean(bin),
        windowDetected: false,
        transport: bin ? "pi_rpc" : "none",
        executable: bin || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail: bin ? `Pi persistent RPC (${path.basename(bin)} --mode rpc)` : "Pi CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        piAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model = "", effort = "", taskId, store } = {}) {
      const bin = findBin();
      if (!bin) throw new Error("Pi CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "pi", bin, checkQuarantine, allowCuaFallback: false });
      const resolvedCwd = resolveCwdPath(cwd) || effectiveHome;
      const { model: effectiveModel, effort: effectiveEffort } = resolveEngineDispatchDefaults("pi", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const entry = await acquireSession({ bin, cwd: resolvedCwd, model: effectiveModel, effort: effectiveEffort });

      const diskLogger =
        taskId && store
          ? createTaskDiskLogger({
              taskId,
              bin,
              args: ["--mode", "rpc"],
              cwd: resolvedCwd,
              store,
              homeDir: effectiveHome,
              transport: "pi_rpc",
            })
          : null;
      diskLogger?.logStart?.({ pid: entry.rpc.pid || null });

      const run = {
        taskId: taskId || `pi_rpc_${Date.now()}`,
        sessionId: entry.sessionId,
        entry,
        store,
        diskLogger,
        outputText: "",
        hasStreamedDeltas: false,
        lastError: "",
        settled: false,
      };
      entry.activeRun = run;
      activeRunsByTaskId.set(run.taskId, run);

      if (store && taskId) {
        store.updateTask(taskId, {
          sessionId: entry.sessionId,
          pid: entry.rpc.pid || null,
          status: "working",
          statusMessage: `Pi RPC session started (${entry.sessionId.slice(0, 8)})`,
          transport: "pi_rpc",
          foregroundVisible: false,
          remoteStopSupported: true,
          ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
        });
      }

      await entry.rpc.command({ type: "prompt", message: prompt, streamingBehavior: "followUp" }, null).catch((err) => {
        finishRun(run, {
          status: "failed",
          statusMessage: err instanceof Error ? err.message : String(err),
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
        throw err;
      });

      return {
        sessionId: entry.sessionId,
        pid: entry.rpc.pid || null,
        status: run.settled ? "completed" : "working",
        statusMessage: `Pi RPC session active (${entry.sessionId.slice(0, 8)})`,
        remoteStopSupported: true,
        transport: "pi_rpc",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId = "", message, cwd, model = "", effort = "", taskId, store } = {}) {
      const bin = findBin();
      if (!bin) throw new Error("Pi CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "pi", bin, checkQuarantine, allowCuaFallback: false });
      const resolvedCwd = resolveCwdPath(cwd) || effectiveHome;
      const entry = await acquireSession({ bin, cwd: resolvedCwd, sessionId: targetId, model, effort });

      const diskLogger =
        taskId && store
          ? createTaskDiskLogger({
              taskId,
              bin,
              args: ["--mode", "rpc"],
              cwd: resolvedCwd,
              store,
              homeDir: effectiveHome,
              transport: "pi_rpc",
            })
          : null;
      diskLogger?.logStart?.({ pid: entry.rpc.pid || null });

      if (entry.isStreaming && entry.activeRun && !entry.activeRun.settled) {
        await entry.rpc.command({ type: "steer", message }, 10_000);
        if (store && taskId) {
          store.updateTask(taskId, {
            sessionId: entry.sessionId,
            status: "completed",
            statusMessage: `Steered active Pi session (${entry.sessionId.slice(0, 8)})`,
            transport: "pi_rpc",
            foregroundVisible: false,
            remoteStopSupported: true,
            result: { summary: `Steered active Pi turn on ${entry.sessionId}.`, sessionId: entry.sessionId },
            ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
          });
        }
        diskLogger?.logExit?.({ code: 0, status: "completed" });
        return {
          delivered: true,
          steered: true,
          queued: true,
          sessionId: entry.sessionId,
          transport: "pi_rpc",
          foregroundVisible: false,
          pid: entry.rpc.pid || null,
        };
      }

      const run = {
        taskId: taskId || `pi_rpc_${Date.now()}`,
        sessionId: entry.sessionId,
        entry,
        store,
        diskLogger,
        outputText: "",
        hasStreamedDeltas: false,
        lastError: "",
        settled: false,
      };
      entry.activeRun = run;
      activeRunsByTaskId.set(run.taskId, run);

      if (store && taskId) {
        store.updateTask(taskId, {
          sessionId: entry.sessionId,
          pid: entry.rpc.pid || null,
          status: "working",
          statusMessage: `Pi RPC follow-up sent (${entry.sessionId.slice(0, 8)})`,
          transport: "pi_rpc",
          foregroundVisible: false,
          remoteStopSupported: true,
          ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
        });
      }

      await entry.rpc.command({ type: "prompt", message, streamingBehavior: "followUp" }, null).catch((err) => {
        finishRun(run, {
          status: "failed",
          statusMessage: err instanceof Error ? err.message : String(err),
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        });
        throw err;
      });

      return {
        delivered: true,
        sessionId: entry.sessionId,
        transport: "pi_rpc",
        foregroundVisible: false,
        pid: entry.rpc.pid || null,
      };
    },
    respondToPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow = false, cancelled = false } = {}) {
      let pending = taskId ? pendingUiRequests.get(taskId) : null;
      if (!pending && (sessionId || requestId)) {
        for (const item of pendingUiRequests.values()) {
          if ((requestId && item.requestId === requestId) || (sessionId && item.sessionId === sessionId)) {
            pending = item;
            break;
          }
        }
      }
      if (!pending) return { ok: false, error: "No pending Pi UI request." };
      pendingUiRequests.delete(pending.taskId);

      const response =
        pending.method === "confirm"
          ? { type: "extension_ui_response", id: pending.requestId, confirmed: Boolean(allow) && !cancelled }
          : cancelled || !allow
          ? { type: "extension_ui_response", id: pending.requestId, cancelled: true }
          : { type: "extension_ui_response", id: pending.requestId, value: optionId || "allow" };
      pending.entry.rpc.sendRaw(response);

      const run = activeRunsByTaskId.get(pending.taskId);
      if (run && !run.settled && run.store) {
        run.store.updateTask(run.taskId, {
          status: "working",
          statusMessage: allow ? "Pi UI confirmed; resuming" : "Pi UI declined",
          inputRequests: {},
        });
      }
      return { ok: true, taskId: pending.taskId, requestId: pending.requestId, allow: Boolean(allow) };
    },
    async inspect(task) {
      if (!task?.taskId) return null;
      const run = activeRunsByTaskId.get(task.taskId);
      if (!run) return null;
      return {
        status: run.settled ? "completed" : task.status,
        statusMessage: task.statusMessage,
      };
    },
    async cancel(task, reason = "Cancelled by caller") {
      const run = task?.taskId ? activeRunsByTaskId.get(task.taskId) : null;
      if (!run || run.settled) {
        return { processKilled: false, remoteStopSupported: true };
      }
      await run.entry?.rpc?.command?.({ type: "abort" }, 5000).catch(() => {});
      finishRun(run, { status: "cancelled", statusMessage: reason });
      return { processKilled: true, remoteStopSupported: true };
    },
    async close() {
      closing = true;
      for (const run of Array.from(activeRunsByTaskId.values())) {
        finishRun(run, { status: "cancelled", statusMessage: "Provider closed" });
      }
      pendingUiRequests.clear();
      const uniq = Array.from(new Set(sessions.values()));
      sessions.clear();
      for (const entry of uniq) clearIdleTimer(entry);
      await Promise.allSettled(uniq.map((entry) => entry.rpc.close("Provider closed")));
    },
  };
}
