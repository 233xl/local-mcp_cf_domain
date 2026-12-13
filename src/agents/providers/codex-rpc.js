import os from "node:os";
import path from "node:path";

import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { ensureCodexProjectRegistered } from "../projects.js";
import { sanitizeSensitiveText } from "../store.js";
import { createTaskDiskLogger } from "../task-log.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const INIT_TIMEOUT_MS = 12_000;

function extractDeltaText(params) {
  if (!params || typeof params !== "object") return "";
  if (typeof params.delta === "string") return params.delta;
  if (typeof params.text === "string") return params.text;
  return "";
}

function extractItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function extractToolLocations(params = {}) {
  const locs = [];
  if (typeof params.cwd === "string" && params.cwd) locs.push(params.cwd);
  if (typeof params.filePath === "string" && params.filePath) locs.push(params.filePath);
  if (Array.isArray(params.changes)) {
    for (const c of params.changes) {
      if (typeof c?.path === "string" && c.path) locs.push(c.path);
    }
  }
  if (Array.isArray(params.paths)) {
    for (const p of params.paths) {
      if (typeof p === "string" && p) locs.push(p);
    }
  }
  return Array.from(new Set(locs)).slice(0, 8);
}

/**
 * Create a persistent bidirectional Codex `app-server` pool and turn manager.
 * Handles initialize handshake, thread start/resume, turn start/steer/interrupt,
 * real-time delta logging, and bidirectional approval requests.
 */
export function createCodexAppServerPool({
  env = process.env,
  homeDir = os.homedir(),
  spawnAppServer = null,
  idleTtlMs = DEFAULT_IDLE_TTL_MS,
  onApprovalRequired = null,
} = {}) {
  const clients = new Map();
  const activeRunsByTaskId = new Map();
  const activeRunsByThreadId = new Map();
  const pendingApprovals = new Map();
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
    if (!entry || entry.closed || activeRunsByTaskId.size > 0 || !idleTtlMs || idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      clients.delete(entry.key);
      void entry.rpc.close("Idle TTL expired").catch(() => {});
    }, idleTtlMs);
    entry.idleTimer.unref?.();
  }

  function finishRun(run, patch = {}) {
    if (!run || run.settled) return;
    run.settled = true;
    activeRunsByTaskId.delete(run.taskId);
    if (run.threadId && activeRunsByThreadId.get(run.threadId) === run) {
      activeRunsByThreadId.delete(run.threadId);
    }
    const cleanSummary = sanitizeSensitiveText(run.outputText || "").trim();
    const status = patch.status || "completed";
    if (run.store && run.taskId) {
      run.store.updateTask(run.taskId, {
        status,
        statusMessage: patch.statusMessage || (status === "completed" ? "Codex turn completed" : "Codex turn stopped"),
        inputRequests: {},
        ...(run.threadId ? { sessionId: run.threadId } : {}),
        ...(status === "completed"
          ? { result: { summary: cleanSummary || "Codex turn completed.", ...(run.threadId ? { sessionId: run.threadId } : {}) } }
          : {}),
        ...(patch.error ? { error: patch.error } : {}),
      });
    }
    run.diskLogger?.logExit?.({ code: status === "failed" ? 1 : 0, status });
    touchIdleTimer(run.entry);
  }

  function findRunByNotification(params = {}) {
    const tid = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    if (tid && activeRunsByThreadId.has(tid)) return activeRunsByThreadId.get(tid);
    const turnId =
      typeof params?.turnId === "string"
        ? params.turnId
        : typeof params?.turn?.id === "string"
        ? params.turn.id
        : "";
    if (turnId) {
      for (const run of activeRunsByTaskId.values()) {
        if (run.turnId === turnId) return run;
      }
    }
    return null;
  }

  function handleNotification(entry, method, params = {}) {
    const run = findRunByNotification(params);
    if (!run || run.settled) return;

    if (method === "turn/started" && typeof params?.turn?.id === "string") {
      run.turnId = params.turn.id;
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = sanitizeSensitiveText(extractDeltaText(params));
      if (delta) {
        run.outputText += delta;
        run.hasStreamedDeltas = true;
        run.store?.appendTaskOutput?.(run.taskId, delta);
        run.diskLogger?.writeChunk?.("stdout", delta);
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params?.item;
      if (!item || typeof item !== "object") return;
      if (item.type === "agentMessage" && method === "item/completed") {
        const text = sanitizeSensitiveText(extractItemText(item));
        if (text && !run.hasStreamedDeltas) {
          const sep = run.outputText ? "\n" : "";
          run.outputText += `${sep}${text}`;
          run.store?.appendTaskOutput?.(run.taskId, `${sep}${text}`);
          run.diskLogger?.writeChunk?.("stdout", `${sep}${text}`);
        }
      } else if (item.type === "commandExecution" && method === "item/started" && item.command) {
        const line = `[cmd] ${sanitizeSensitiveText(String(item.command))}\n`;
        run.diskLogger?.writeChunk?.("stdout", line);
      }
      return;
    }

    if (method === "turn/completed") {
      const turnStatus = String(params?.turn?.status || "completed").toLowerCase();
      if (turnStatus === "failed") {
        const msg = sanitizeSensitiveText(String(params?.turn?.error?.message || "Codex app-server turn failed"));
        finishRun(run, {
          status: "failed",
          statusMessage: msg,
          error: { code: -32000, message: msg },
        });
      } else if (turnStatus === "interrupted" || turnStatus === "cancelled") {
        finishRun(run, {
          status: "cancelled",
          statusMessage: "Codex turn interrupted",
        });
      } else {
        finishRun(run, {
          status: "completed",
          statusMessage: "Codex turn completed",
        });
      }
      return;
    }

    if (method === "error") {
      const msg = sanitizeSensitiveText(String(params?.message || params?.error?.message || "Codex app-server error"));
      run.diskLogger?.logEvent?.("error", msg);
      if (params?.willRetry === false) {
        finishRun(run, {
          status: "failed",
          statusMessage: msg,
          error: { code: -32000, message: msg },
        });
      }
    }
  }

  function handleServerRequest(entry, method, params = {}, rawRpcId) {
    const run = findRunByNotification(params);
    if (!run || run.settled) {
      return Promise.resolve({ decision: "decline" });
    }
    const isFileChange = method === "item/fileChange/requestApproval";
    const isCommand = method === "item/commandExecution/requestApproval";
    const isUserInput = method === "item/tool/requestUserInput";
    if (!isFileChange && !isCommand && !isUserInput) {
      return Promise.resolve({});
    }

    const requestId = String(params.approvalId || params.itemId || `codex_req_${rawRpcId}`);
    const command = typeof params.command === "string" ? params.command : "";
    const reason = typeof params.reason === "string" ? params.reason : "";
    const locations = extractToolLocations(params);
    const title = isCommand
      ? command
        ? `Run command: ${command}`
        : "Run command"
      : isFileChange
      ? `Modify file${locations[0] ? `: ${path.basename(locations[0])}` : ""}`
      : String(params.title || "Codex input requested");

    const pendingPerm = {
      requestId,
      sessionId: run.threadId,
      engine: "codex",
      kind: isFileChange ? "edit" : isCommand ? "execute" : "other",
      title: sanitizeSensitiveText(title),
      command: sanitizeSensitiveText(command),
      locations: locations.map((l) => sanitizeSensitiveText(l)),
      reason: sanitizeSensitiveText(reason),
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    };

    run.store?.updateTask?.(run.taskId, {
      status: "input_required",
      statusMessage: `Codex approval requested: ${pendingPerm.title}`,
      inputRequests: { acp_permission: pendingPerm },
    });
    run.diskLogger?.logEvent?.("approval_requested", pendingPerm.title);

    const taskSnapshot = run.store?.getTask?.(run.taskId) || {
      taskId: run.taskId,
      engine: "codex",
      sessionId: run.threadId,
      inputRequests: { acp_permission: pendingPerm },
    };
    approvalHandler?.(taskSnapshot, pendingPerm);

    return new Promise((resolve) => {
      pendingApprovals.set(run.taskId, {
        taskId: run.taskId,
        requestId,
        sessionId: run.threadId,
        kind: isUserInput ? "input" : "approval",
        questions: Array.isArray(params.questions) ? params.questions : [],
        resolve: (resolution) => {
          pendingApprovals.delete(run.taskId);
          const allow = Boolean(resolution?.allow);
          const cancelled = Boolean(resolution?.cancelled);
          if (!run.settled && run.store) {
            run.store.updateTask(run.taskId, {
              status: "working",
              statusMessage: allow ? "Approval granted; resuming Codex turn" : "Approval denied",
              inputRequests: {},
            });
          }
          if (isUserInput) {
            resolve({
              answers: allow
                ? Object.fromEntries(
                    (Array.isArray(params.questions) ? params.questions : []).map((q) => [
                      q.id || "q",
                      { answers: [String(resolution?.optionId || "yes")] },
                    ])
                  )
                : {},
            });
            return;
          }
          resolve({
            decision: allow ? "accept" : cancelled ? "cancel" : "decline",
          });
        },
      });
    });
  }

  async function acquireClient({ bin, cwd }) {
    if (closing) throw new Error("Codex app-server pool is closed.");
    const key = String(bin || "codex");
    const existing = clients.get(key);
    if (existing && !existing.closed && existing.initialized) {
      clearIdleTimer(existing);
      return existing;
    }
    if (existing) {
      clients.delete(key);
      await existing.rpc.close().catch(() => {});
    }

    const entry = {
      key,
      bin: key,
      closed: false,
      initialized: false,
      idleTimer: null,
      rpc: null,
    };

    const spawnWrapped =
      typeof spawnAppServer === "function"
        ? ({ args, cwd: spawnCwd, env: spawnEnv }) => spawnAppServer({ bin: key, args, cwd: spawnCwd, env: spawnEnv })
        : null;

    entry.rpc = createJsonlRpcProcess({
      bin: key,
      args: ["app-server"],
      cwd: cwd || homeDir,
      env,
      spawnImpl: spawnWrapped,
      diagnosticName: "Codex app-server",
      defaultTimeoutMs: INIT_TIMEOUT_MS,
      onNotification: (method, params) => handleNotification(entry, method, params),
      onRequest: (method, params, rpcId) => handleServerRequest(entry, method, params, rpcId),
      onExit: ({ error }) => {
        entry.closed = true;
        if (clients.get(key) === entry) clients.delete(key);
        for (const run of Array.from(activeRunsByTaskId.values())) {
          if (run.entry === entry && !run.settled) {
            finishRun(run, {
              status: "failed",
              statusMessage: error?.message || "Codex app-server exited",
              error: { code: -32000, message: error?.message || "Codex app-server exited" },
            });
          }
        }
        for (const [taskId, pending] of pendingApprovals.entries()) {
          if (pending.sessionId && activeRunsByThreadId.get(pending.sessionId)?.entry === entry) {
            pendingApprovals.delete(taskId);
            pending.resolve({ allow: false, cancelled: true });
          }
        }
      },
    });

    await entry.rpc.request(
      "initialize",
      {
        clientInfo: { name: "local-mcp", title: "LocalMCP", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      },
      INIT_TIMEOUT_MS
    );
    entry.rpc.notify("initialized", {});
    entry.initialized = true;
    clients.set(key, entry);
    return entry;
  }

  async function runTurn({
    bin,
    prompt,
    cwd,
    threadId = "",
    model = "",
    effort = "",
    taskId = "",
    store = null,
  } = {}) {
    const cleanCwd = cwd ? path.resolve(cwd) : homeDir;
    if (cleanCwd) {
      ensureCodexProjectRegistered(cleanCwd, homeDir, { env });
    }
    const entry = await acquireClient({ bin, cwd: cleanCwd });
    const cleanThreadId = String(threadId || "").trim();
    const resolvedDefaults = cleanThreadId
      ? { model: String(model || "").trim(), effort: normalizeEffortToken(effort) }
      : resolveEngineDispatchDefaults("codex", {
          model,
          effort,
          homeDir,
          env,
          allowNativeFallback: true,
        });
    const effectiveModel = resolvedDefaults.model;
    const cleanEffort = normalizeEffortToken(resolvedDefaults.effort);

    let resolvedThreadId = cleanThreadId;
    if (!resolvedThreadId) {
      const started = await entry.rpc.request("thread/start", {
        cwd: cleanCwd,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        approvalPolicy: "on-request",
      });
      resolvedThreadId = String(started?.thread?.id || "").trim();
      if (!resolvedThreadId) {
        throw new Error("Codex app-server thread/start did not return thread id.");
      }
    }

    const diskLogger =
      taskId && store
        ? createTaskDiskLogger({
            taskId,
            bin,
            args: ["app-server"],
            cwd: cleanCwd,
            store,
            homeDir,
            transport: "codex_app_server",
          })
        : null;
    diskLogger?.logStart?.({ pid: entry.rpc.pid || null });

    const existingActiveRun = resolvedThreadId ? activeRunsByThreadId.get(resolvedThreadId) : null;
    if (existingActiveRun && !existingActiveRun.settled && existingActiveRun.turnId && existingActiveRun.entry === entry) {
      await entry.rpc.request("turn/steer", {
        threadId: resolvedThreadId,
        expectedTurnId: existingActiveRun.turnId,
        input: [{ type: "text", text: prompt }],
      });
      if (store && taskId) {
        store.updateTask(taskId, {
          sessionId: resolvedThreadId,
          status: "completed",
          statusMessage: `Steered active Codex turn (${resolvedThreadId.slice(0, 8)})`,
          transport: "codex_app_server",
          foregroundVisible: false,
          remoteStopSupported: true,
          result: { summary: `Steered active Codex turn on ${resolvedThreadId}.`, sessionId: resolvedThreadId },
          ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
        });
      }
      diskLogger?.logExit?.({ code: 0, status: "completed" });
      return {
        sessionId: resolvedThreadId,
        turnId: existingActiveRun.turnId,
        pid: entry.rpc.pid || null,
        status: "completed",
        statusMessage: `Steered Codex turn (${resolvedThreadId.slice(0, 8)})`,
        delivered: true,
        queued: true,
        steered: true,
        transport: "codex_app_server",
        foregroundVisible: false,
        remoteStopSupported: true,
      };
    }

    if (cleanThreadId) {
      try {
        await entry.rpc.request("thread/resume", { threadId: cleanThreadId, cwd: cleanCwd });
      } catch {
        // Thread may already be active in memory.
      }
    }

    const run = {
      taskId: taskId || `codex_rpc_${Date.now()}`,
      threadId: resolvedThreadId,
      turnId: "",
      entry,
      store,
      diskLogger,
      outputText: "",
      hasStreamedDeltas: false,
      settled: false,
    };
    activeRunsByTaskId.set(run.taskId, run);
    activeRunsByThreadId.set(resolvedThreadId, run);

    if (store && taskId) {
      store.updateTask(taskId, {
        sessionId: resolvedThreadId,
        pid: entry.rpc.pid || null,
        status: "working",
        statusMessage: `Codex app-server turn running (${resolvedThreadId.slice(0, 8)})`,
        transport: "codex_app_server",
        foregroundVisible: false,
        remoteStopSupported: true,
        ...(diskLogger?.logPath ? { logPath: diskLogger.logPath } : {}),
      });
    }

    try {
      const turnRes = await entry.rpc.request("turn/start", {
        threadId: resolvedThreadId,
        input: [{ type: "text", text: prompt }],
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        cwd: cleanCwd,
      });
      if (!run.turnId && turnRes?.turn?.id) {
        run.turnId = String(turnRes.turn.id);
      }
    } catch (err) {
      finishRun(run, {
        status: "failed",
        statusMessage: err instanceof Error ? err.message : String(err),
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    return {
      sessionId: resolvedThreadId,
      turnId: run.turnId,
      pid: entry.rpc.pid || null,
      status: run.settled ? "completed" : "working",
      statusMessage: `Codex app-server session active (${resolvedThreadId.slice(0, 8)})`,
      delivered: true,
      transport: "codex_app_server",
      foregroundVisible: false,
      remoteStopSupported: true,
    };
  }

  function respondToPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow = false, cancelled = false } = {}) {
    let pending = taskId ? pendingApprovals.get(taskId) : null;
    if (!pending && (sessionId || requestId)) {
      for (const item of pendingApprovals.values()) {
        if ((requestId && item.requestId === requestId) || (sessionId && item.sessionId === sessionId)) {
          pending = item;
          break;
        }
      }
    }
    if (!pending) return { ok: false, error: "No pending Codex app-server approval request." };
    pending.resolve({ allow, cancelled, optionId });
    return { ok: true, taskId: pending.taskId, requestId: pending.requestId, allow: Boolean(allow) };
  }

  async function cancelTurn({ taskId = "", sessionId = "" } = {}, reason = "Cancelled by caller") {
    let run = taskId ? activeRunsByTaskId.get(taskId) : null;
    if (!run && sessionId) run = activeRunsByThreadId.get(sessionId) || null;
    const pending = taskId ? pendingApprovals.get(taskId) : null;
    if (pending) {
      pending.resolve({ allow: false, cancelled: true });
    }
    if (!run || run.settled) {
      return { ok: false, processKilled: false, remoteStopSupported: true };
    }
    if (run.threadId && run.turnId && run.entry && !run.entry.closed) {
      await run.entry.rpc.request("turn/interrupt", { threadId: run.threadId, turnId: run.turnId }).catch(() => {});
    }
    finishRun(run, { status: "cancelled", statusMessage: reason });
    return { ok: true, processKilled: true, remoteStopSupported: true };
  }

  async function close() {
    closing = true;
    for (const pending of Array.from(pendingApprovals.values())) {
      pending.resolve({ allow: false, cancelled: true });
    }
    pendingApprovals.clear();
    for (const run of Array.from(activeRunsByTaskId.values())) {
      finishRun(run, { status: "cancelled", statusMessage: "Provider closed" });
    }
    const entries = Array.from(clients.values());
    clients.clear();
    for (const e of entries) clearIdleTimer(e);
    await Promise.allSettled(entries.map((e) => e.rpc.close("Pool closed")));
  }

  return {
    setApprovalHandler,
    runTurn,
    respondToPermission,
    cancelTurn,
    hasActiveTask(taskId) {
      return activeRunsByTaskId.has(taskId);
    },
    close,
  };
}
