import { existsSync, statSync } from "node:fs";
import path from "node:path";

import {
  extractAntigravityConversationId,
  isAntigravityRpcEnvelope,
} from "../../agents/providers/antigravity.js";
import { isUuid } from "../../agents/providers/bin-resolve.js";
import { isPidAlive } from "../../agents/process-utils.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import { buildFastDshIndexEntries } from "../session-index.js";
import { loadAccioSessionDetail } from "./accio.js";
import { loadAntigravitySessionDetail } from "./antigravity.js";
import { loadClaudeSessionDetail } from "./claude.js";
import { loadCodexSessionDetail } from "./codex.js";
import { loadDshSessionDetail } from "./dsh.js";
import {
  loadEcosystemSessionDetail,
  loadMoonClawSessionDetail,
  loadQoderSessionDetail,
} from "./ecosystem.js";
import { loadFactorySessionDetail } from "./factory.js";
import { loadGeminiSessionDetail } from "./gemini.js";
import { loadHermesSessionDetail } from "./hermes.js";
import { MAX_SESSIONS_PER_ENGINE, normalizeToolStep } from "./io-cache.js";
import { loadOpenClawSessionDetail } from "./openclaw.js";
import { loadOpenCodeSessionDetail } from "./opencode.js";
import { loadZCodeSessionDetail } from "./zcode.js";

export function isFallbackSessionTitle(title) {
  const s = String(title || "").trim();
  if (!s) return true;
  return /^(?:会话\s+[0-9a-f]{6,}|(?:Codex|Claude)\s+[0-9a-z_-]{6,})$/i.test(s) || /\s·\s*[0-9a-f]{8}$/i.test(s);
}

export function sanitizeTaskTimelineOutput(rawText) {
  const text = String(rawText || "");
  if (!text.trim()) return "";
  if (isAntigravityRpcEnvelope(text)) return "";
  return text;
}

export function healAntigravityMisboundTask(agentHub, task) {
  if (!task || task.engine !== "antigravity" || !task.taskId) return task;
  const candidates = [];
  if (task.result?.summary) candidates.push(String(task.result.summary));
  try {
    const out = agentHub?.store?.readTaskOutput?.(task.taskId, { cursor: null, maxChars: 16384 });
    if (out?.text) candidates.push(String(out.text));
  } catch {}
  for (const raw of candidates) {
    if (!raw || !raw.includes("conversationId")) continue;
    if (!isAntigravityRpcEnvelope(raw) && !/"newConversation"\s*:/.test(raw)) continue;
    const realSid = extractAntigravityConversationId(raw);
    if (realSid && isUuid(realSid) && realSid !== task.sessionId) {
      task.sessionId = realSid;
      try {
        agentHub?.store?.repairTaskSessionId?.(task.taskId, realSid);
      } catch {}
      try {
        agentHub?._recordSessionIndex?.({
          engine: task.engine,
          sessionId: realSid,
          cwd: task.cwd || "",
          title: task.title || "",
          updatedAt: task.lastUpdatedAt || task.createdAt || "",
        });
      } catch {}
      return task;
    }
  }
  return task;
}

export function mapTaskStatusToUi(task) {
  if (!task) return "ready";
  if (task.status === "working" || task.status === "queued") {
    if (task.pid && !isPidAlive(task.pid)) return "error";
    return "running";
  }
  if (task.status === "input_required") return "waiting";
  if (task.status === "failed") return "error";
  return "ready";
}

export const SQLITE_FILE_RE = /\.(?:sqlite|sqlite3|db)$/i;

export const NON_STOPPABLE_TRANSPORTS = new Set([
  "codex_queue",
  "opencode_http",
  "cua_ui",
  "zcode_inbox",
  "claude_inbox",
  "inbox",
]);

export function statSourceFingerprint(sourcePath) {
  const clean = String(sourcePath || "").trim();
  if (!clean || !existsSync(clean)) {
    return {
      exists: false,
      isSqlite: SQLITE_FILE_RE.test(clean),
      isDirectory: false,
      mtimeMs: 0,
      size: 0,
    };
  }
  try {
    const st = statSync(clean);
    const isDirectory = typeof st.isDirectory === "function" && st.isDirectory();
    const isSqlite = !isDirectory && SQLITE_FILE_RE.test(clean);
    let mtimeMs = Number(st.mtimeMs) || 0;
    let size = Number(st.size) || 0;
    if (isSqlite) {
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${clean}${suffix}`;
        if (!existsSync(sidecar)) continue;
        try {
          const sideSt = statSync(sidecar);
          if (Number(sideSt.mtimeMs) > mtimeMs) mtimeMs = Number(sideSt.mtimeMs);
          if (suffix === "-wal") size += Number(sideSt.size) || 0;
        } catch {}
      }
    }
    return { exists: true, isSqlite, isDirectory, mtimeMs, size };
  } catch {
    return {
      exists: false,
      isSqlite: SQLITE_FILE_RE.test(clean),
      isDirectory: false,
      mtimeMs: 0,
      size: 0,
    };
  }
}

export function resolveEngineStopCapability(probe) {
  if (!probe || typeof probe !== "object") {
    return { stopMode: "unsupported", remoteStopSupported: false };
  }
  const engine = String(probe.engine || "").trim().toLowerCase();
  const transport = String(probe.transport || "").trim().toLowerCase();
  if (transport === "acp" || probe.acpSupported) {
    return { stopMode: "hard", remoteStopSupported: true };
  }
  if (NON_STOPPABLE_TRANSPORTS.has(transport)) {
    return { stopMode: "unsupported", remoteStopSupported: false };
  }
  if (engine === "antigravity") {
    const supported = Boolean(
      probe.running ||
        probe.desktopRunning ||
        probe.hasAgyCli ||
        transport === "agy_cli" ||
        transport === "agentapi_connectrpc"
    );
    return { stopMode: supported ? "hard" : "unsupported", remoteStopSupported: supported };
  }
  if (engine === "dsh") {
    const supported = Boolean(
      probe.available &&
        (transport === "dsh_http" || transport === "dsh_cli" || probe.running || probe.cliInstalled)
    );
    return { stopMode: supported ? "hard" : "unsupported", remoteStopSupported: supported };
  }
  if (
    transport === "codex_exec" ||
    transport === "codex_app_server" ||
    transport === "pi_rpc" ||
    transport === "claude_cli" ||
    transport === "zcode_cli" ||
    transport === "opencode_cli" ||
    transport === "gemini_cli" ||
    transport === "codebuddy_cli" ||
    transport === "workbuddy_cli" ||
    transport === "agy_cli" ||
    transport.endsWith("_cli") ||
    transport.endsWith("_rpc")
  ) {
    return { stopMode: "hard", remoteStopSupported: true };
  }
  return { stopMode: "unsupported", remoteStopSupported: false };
}

export function resolveSessionStopCapability({
  engine = "",
  status = "ready",
  transport = "",
  activeTask = null,
  probe = null,
  hasAlivePid = false,
  isLiveAcp = false,
  queuedCount = 0,
} = {}) {
  const normEngine = String(engine || activeTask?.engine || "").trim().toLowerCase();
  const normStatus = String(status || "ready").trim().toLowerCase();
  const normTransport = String(activeTask?.transport || transport || "").trim().toLowerCase();
  const qCount = Math.max(0, Number(queuedCount || 0));

  const isRunning = normStatus === "running";
  const isWaiting = normStatus === "waiting";

  let supportsHardStop = false;
  if (hasAlivePid || isLiveAcp) {
    supportsHardStop = true;
  } else if (
    normTransport === "acp" ||
    normTransport === "codex_app_server" ||
    normTransport === "pi_rpc" ||
    normTransport.endsWith("_rpc")
  ) {
    supportsHardStop = true;
  } else if (normTransport === "opencode_http") {
    supportsHardStop = activeTask?.remoteStopSupported === true;
  } else if (NON_STOPPABLE_TRANSPORTS.has(normTransport)) {
    supportsHardStop = false;
  } else if (normEngine === "antigravity") {
    supportsHardStop = Boolean(
      probe?.running ||
        probe?.desktopRunning ||
        normTransport === "agentapi_connectrpc" ||
        normTransport === "agy_cli" ||
        activeTask?.remoteStopSupported === true
    );
  } else if (normEngine === "dsh") {
    supportsHardStop = Boolean(
      normTransport === "dsh_http" ||
        normTransport === "dsh_cli" ||
        probe?.transport === "dsh_http" ||
        probe?.running ||
        activeTask?.remoteStopSupported === true
    );
  } else if (activeTask && activeTask.remoteStopSupported === true) {
    supportsHardStop = true;
  }

  if (supportsHardStop) {
    const canStopWaiting = Boolean(
      isWaiting &&
        (normEngine === "antigravity" ||
          isLiveAcp ||
          hasAlivePid ||
          normTransport === "dsh_http" ||
          normTransport === "acp")
    );
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(isRunning || canStopWaiting || qCount > 0),
    };
  }
  if (qCount > 0) {
    return {
      stopMode: "queue_only",
      remoteStopSupported: false,
      canStop: true,
    };
  }
  return {
    stopMode: "unsupported",
    remoteStopSupported: false,
    canStop: false,
  };
}

export function formatEngineViews(probes) {
  return probes.map((p) => {
    const stopCap = resolveEngineStopCapability(p);
    return {
      engine: p.engine,
      installed: Boolean(p.installed),
      available: Boolean(p.available),
      cliInstalled: Boolean(p.cliInstalled),
      cliReady: Boolean(p.cliReady),
      desktopInstalled: Boolean(p.desktopInstalled),
      desktopRunning: Boolean(p.desktopRunning),
      activationMode: p.activationMode || (p.available ? "cli_ready" : "not_installed"),
      supportsPush: Boolean(p.supportsPush),
      foregroundPush: Boolean(p.foregroundPush),
      queueSupported: Boolean(p.queueSupported),
      bundledBin: Boolean(p.bundledBin),
      ...(p.hostId ? { hostId: p.hostId } : {}),
      ...(p.hostLabel ? { hostLabel: p.hostLabel } : {}),
      ...(Array.isArray(p.embeddedHosts) && p.embeddedHosts.length > 0 ? { embeddedHosts: p.embeddedHosts } : {}),
      ...(Array.isArray(p.dataDirs) && p.dataDirs.length > 0 ? { dataDirs: p.dataDirs } : {}),
      windowDetected: Boolean(p.windowDetected),
      transport: p.transport || "none",
      acpSupported: Boolean(p.acpSupported),
      acpCommand: p.acpCommand || "",
      protocolVersion: p.acpSupported ? p.protocolVersion ?? 1 : null,
      foregroundHint: p.foregroundHint || "",
      stopMode: stopCap.stopMode,
      remoteStopSupported: stopCap.remoteStopSupported,
      issue: p.issue ?? null,
      nextStep: p.nextStep || "",
    };
  });
}

export function buildAcpRawItems(acpEvents, taskCwd) {
  if (!Array.isArray(acpEvents?.items)) return null;
  const out = [];
  for (const ev of acpEvents.items) {
    if (!ev) continue;
    if (ev.kind === "thought" || ev.kind === "thinking") {
      out.push({ kind: "thinking", text: ev.text || "", time: ev.timestamp || "" });
    } else if (ev.kind === "user" || ev.kind === "assistant") {
      out.push({ kind: ev.kind, text: ev.text || "", time: ev.timestamp || "" });
    } else if (ev.kind === "plan" && Array.isArray(ev.entries)) {
      out.push({
        kind: "tool",
        name: "update_plan",
        arguments: {
          todos: ev.entries.map((entry) => ({
            content: entry?.content || entry?.title || "",
            status: entry?.status || "pending",
          })),
        },
        status: "ok",
        time: ev.timestamp || "",
      });
    } else if (ev.kind === "tool") {
      const diffObj = ev.diff || (Array.isArray(ev.diffs) ? ev.diffs[0] : null);
      const args = diffObj
        ? {
            file_path: ev.filePath || diffObj.path || "",
            old_string: diffObj.oldText ?? "",
            new_string: diffObj.newText ?? "",
          }
        : ev.rawInput !== undefined
        ? ev.rawInput
        : ev.input || ev.title || "";
      const step = normalizeToolStep(
        {
          id: ev.toolCallId || "",
          name: diffObj ? "edit_file" : ev.name || "acp_tool",
          arguments: args,
          output: ev.output || "",
          status: ev.status === "error" ? "error" : ev.status === "running" ? "running" : "ok",
          isError: ev.status === "error",
          time: ev.timestamp || "",
        },
        taskCwd
      );
      if (!diffObj && ev.title && ev.title !== step.summary && (!step.summary || step.summary === step.name)) {
        step.summary = sanitizeSensitiveText(ev.title).slice(0, 140);
      }
      out.push({ kind: "tool", ...step });
    }
  }
  return out;
}

export function attachReplyCapabilities(items, probeMap, registered) {
  for (const item of items) {
    const p = probeMap.get(item.engine);
    if (item.transport === "acp") {
      item.canReply = true;
      item.acpSupported = true;
      item.foregroundPush = false;
      item.queueSupported = true;
    } else if (item.engine === "zcode" || item.engine === "claude") {
      if (item.inboxArmed) {
        item.canReply = true;
        item.foregroundPush = true;
        item.queueSupported = true;
        item.transport = `${item.engine}_inbox`;
      } else if (p?.available && p?.supportsPush) {
        item.canReply = true;
        item.foregroundPush = Boolean(p.windowDetected);
        item.queueSupported = false;
        item.transport = p.windowDetected ? "cua_ui" : p.bundledBin ? `${item.engine}_cli` : "inbox";
      }
    } else if (p?.available && p?.supportsPush) {
      item.canReply = true;
      item.foregroundPush = Boolean(p.foregroundPush);
      item.queueSupported = Boolean(p.queueSupported);
      item.transport = p.transport || "";
    } else if (item.engine === "dsh") {
      const reg = registered.find(
        (r) => r.engine === "dsh" && (!item.cwd || !r.workspace || path.resolve(r.workspace) === path.resolve(item.cwd))
      );
      if (reg) {
        item.canReply = true;
        item.registeredAgentId = reg.agentId;
      }
    } else if (item.engine === "antigravity" && p?.acpSupported) {
      item.canReply = true;
      item.acpSupported = true;
    }
  }
}

export function stripInternalSession(s) {
  if (!s) return s;
  const { mtimeMs, _dshMeta, _openCodeMeta, _logTerminalDone, rolloutPath, source, sourcePath, sourceMtimeMs, sourceSize, ...rest } = s;
  if (typeof rest.preview === "string" && rest.preview.length > 140) {
    rest.preview = rest.preview.slice(0, 140);
  }
  return rest;
}

export function mergeCollabSummaries(hubSum, hintSum) {
  if (!hubSum && !hintSum) return undefined;
  if (!hubSum) return hintSum;
  if (!hintSum) return hubSum;
  const peers = [];
  const seen = new Set();
  for (const p of [...(hubSum.peers || []), ...(hintSum.peers || [])]) {
    const k = p?.id || `${p?.engine || ""}:${p?.title || ""}`;
    if (!k || seen.has(k)) continue;
    seen.add(k);
    peers.push(p);
    if (peers.length >= 4) break;
  }
  return {
    dispatchedCount: Math.max(Number(hubSum.dispatchedCount || 0), Number(hintSum.dispatchedCount || 0)),
    runningCount: Math.max(Number(hubSum.runningCount || 0), Number(hintSum.runningCount || 0)),
    receivedCount: Math.max(Number(hubSum.receivedCount || 0), Number(hintSum.receivedCount || 0)),
    peers,
  };
}

export function extractCollabSummaryFromTimeline(timeline) {
  let dispatchedCount = 0;
  let runningCount = 0;
  let receivedCount = 0;
  const peers = [];
  const seen = new Set();
  for (const item of Array.isArray(timeline) ? timeline : []) {
    if (item?.kind === "user" && item.inboundCollab) {
      receivedCount += 1;
      const ic = item.inboundCollab;
      const k = ic.fromId || ic.fromRef || ic.fromTitle;
      if (k && !seen.has(k) && peers.length < 4) {
        seen.add(k);
        peers.push({
          id: ic.fromId || "",
          title: ic.fromTitle || ic.fromRef || "Agent",
          engine: ic.fromEngine || "",
          direction: "inbound",
          status: "ok",
        });
      }
    } else if (item?.kind === "process_group" && Array.isArray(item.steps)) {
      for (const st of item.steps) {
        if (st?.stepKind === "collab" && st.collab) {
          const c = st.collab;
          if (c.direction === "inbound") receivedCount += 1;
          else dispatchedCount += 1;
          if (c.status === "running" || c.status === "waiting") runningCount += 1;
          const k = c.peerId || c.peerTitle || c.peerAgentLabel;
          if (k && !seen.has(k) && peers.length < 4) {
            seen.add(k);
            peers.push({
              id: c.peerId || "",
              title: c.peerTitle || c.peerAgentLabel || "Agent",
              engine: c.peerEngine || "",
              direction: c.direction || "outbound",
              status: c.status || "ok",
            });
          }
        }
      }
    }
  }
  if (dispatchedCount === 0 && receivedCount === 0) return null;
  return { dispatchedCount, runningCount, receivedCount, peers };
}

export function getTasksGroupedBySession(agentHub) {
  const tasks = agentHub.store.listTasks({ limit: 200 });
  tasks.sort((a, b) => {
    const tb = Date.parse(b.lastUpdatedAt || b.createdAt || "") || 0;
    const ta = Date.parse(a.lastUpdatedAt || a.createdAt || "") || 0;
    return tb - ta;
  });
  const grouped = new Map();
  for (const t of tasks) {
    if (!t?.taskId) continue;
    healAntigravityMisboundTask(agentHub, t);
    const sid = t.sessionId || "";
    const key = sid ? `${t.engine}:${sid}` : `task:${t.taskId}`;
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(t);
  }
  return grouped;
}

export function resolveSessionTaskCalibration(agentHub, scheduleTaskInspectReconcile, tasksForKey, probe, existing, nowMs = Date.now()) {
  if (!Array.isArray(tasksForKey) || tasksForKey.length === 0) return null;

  const authTask =
    tasksForKey.find(
      (t) =>
        (t.status === "working" || t.status === "input_required") &&
        ((t.pid && isPidAlive(t.pid)) || agentHub.acpManager?.hasTask?.(t.taskId))
    ) ||
    tasksForKey.find((t) => t.status === "input_required" || t.status === "working") ||
    tasksForKey.find((t) => t.status !== "queued") ||
    tasksForKey[0];

  for (const older of tasksForKey) {
    if (older === authTask) continue;
    if (older.status !== "working" && older.status !== "input_required") continue;
    if (authTask.status === "queued") continue;
    if (!authTask.interruptedTaskIds?.includes?.(older.taskId) && older.status === "input_required") continue;
    const olderAlive = Boolean((older.pid && isPidAlive(older.pid)) || agentHub.acpManager?.hasTask?.(older.taskId));
    if (!olderAlive) {
      const newerDone = authTask.status === "completed";
      if (newerDone) {
        scheduleTaskInspectReconcile(older, {
          markDone: true,
          reason: "Completed by newer session task",
          summary: authTask.result?.summary || "",
        });
      }
    }
  }

  const hasAlivePid = Boolean(authTask.pid && isPidAlive(authTask.pid));
  const hasDeadPid = Boolean(authTask.pid && !isPidAlive(authTask.pid));
  const isLiveAcp = Boolean(agentHub.acpManager?.hasTask?.(authTask.taskId));
  const isOrphanAcp = Boolean(authTask.transport === "acp" && agentHub.acpManager && !isLiveAcp);
  const taskCreatedMs = Date.parse(authTask.createdAt || authTask.lastUpdatedAt || "") || 0;
  const taskUpdatedMs = Date.parse(authTask.lastUpdatedAt || authTask.createdAt || "") || taskCreatedMs;
  const diskMtimeMs = Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0);
  const rawUiStatus = mapTaskStatusToUi(authTask);

  let effStatus = existing?.status || "ready";
  let showPendingPermission = false;

  const baselineMtime = Number(authTask.baselineMtimeMs || authTask.baseline?.mtimeMs || 0);
  const dispatchedAtMs = Number(authTask.dispatchedAtMs || 0) || taskCreatedMs;

  if (hasDeadPid) {
    const doneAfterTask = Boolean(
      existing?._logTerminalDone &&
        (baselineMtime > 0 ? diskMtimeMs > baselineMtime : diskMtimeMs >= taskCreatedMs - 1000)
    );
    effStatus = doneAfterTask ? "ready" : "error";
    scheduleTaskInspectReconcile(authTask, {
      markDone: doneAfterTask,
      markFailed: !doneAfterTask,
      reason: doneAfterTask ? "Verified completed from session log" : "Background CLI process exited",
      summary: existing?.preview || "",
    });
  } else if (isOrphanAcp) {
    effStatus = existing ? existing.status || "ready" : "error";
    scheduleTaskInspectReconcile(authTask, {
      markFailed: true,
      reason: "ACP session no longer active",
    });
  } else if (rawUiStatus === "running" || rawUiStatus === "waiting") {
    if (hasAlivePid || isLiveAcp) {
      effStatus = rawUiStatus;
      showPendingPermission = authTask.status === "input_required";
    } else {
      const updatedAfterBaseline =
        baselineMtime > 0
          ? diskMtimeMs > baselineMtime
          : dispatchedAtMs > 0 && diskMtimeMs > dispatchedAtMs;
      const completedOnDisk = Boolean(
        existing && existing._logTerminalDone && existing.status === "ready" && updatedAfterBaseline
      );
      const logStagnantPastTask = Boolean(
        authTask.status !== "input_required" &&
          existing &&
          existing.status === "ready" &&
          diskMtimeMs > 0 &&
          diskMtimeMs <= taskCreatedMs + 1000 &&
          nowMs - taskUpdatedMs > 180_000
      );
      const quietSinceMs = nowMs - Math.max(taskUpdatedMs, diskMtimeMs);
      const staleTimeout =
        authTask.status !== "input_required" &&
        ((nowMs - taskUpdatedMs > 10 * 60_000 && !probe?.desktopRunning && Boolean(existing)) ||
          (Boolean(existing) && quietSinceMs > 30 * 60_000));

      if (completedOnDisk) {
        effStatus = "ready";
        scheduleTaskInspectReconcile(authTask, {
          markDone: true,
          reason: "Verified completed from session DONE log",
          summary: existing.preview || "",
        });
      } else if (logStagnantPastTask || staleTimeout) {
        effStatus = existing?.status || "ready";
        scheduleTaskInspectReconcile(authTask);
      } else {
        effStatus = rawUiStatus;
        showPendingPermission = authTask.status === "input_required";
        if (authTask.engine === "antigravity" || authTask.transport === "dsh_http") {
          scheduleTaskInspectReconcile(authTask);
        }
      }
    }
  } else if (rawUiStatus === "error") {
    effStatus = nowMs - taskUpdatedMs < 300_000 ? "error" : existing?.status || "ready";
  } else {
    const newerDiskWait = Boolean(
      authTask.transport !== "acp" &&
        existing?.status === "waiting" &&
        existing?.sourcePath &&
        diskMtimeMs > taskUpdatedMs + 1000
    );
    effStatus = newerDiskWait ? "waiting" : "ready";
  }

  const acpTimeline = authTask.transport === "acp" ? agentHub.acpManager?.readTaskTimeline?.(authTask.taskId) : null;
  const pendingPermission = showPendingPermission
    ? authTask.inputRequests?.acp_permission || acpTimeline?.pendingPermission || null
    : null;

  const stopCap = resolveSessionStopCapability({
    engine: authTask.engine || existing?.engine || "",
    status: effStatus,
    transport: authTask.transport || existing?.transport || "",
    activeTask: authTask,
    probe,
    hasAlivePid,
    isLiveAcp,
    queuedCount: Number(existing?.queuedCount || 0),
  });

  return {
    authTask,
    effStatus,
    hasAlivePid,
    isLiveAcp,
    pendingPermission,
    canStop: stopCap.canStop,
    stopMode: stopCap.stopMode,
    remoteStopSupported: stopCap.remoteStopSupported,
    taskUpdatedMs,
  };
}

export function resolveSourceFingerprint(homeDir, engine, sid, existing) {
  let sourcePath = String(existing?.sourcePath || existing?.rolloutPath || existing?._dshMeta?.zstdFile || "");
  if (engine === "antigravity" && (!sourcePath || !existsSync(sourcePath))) {
    const full = path.join(homeDir, ".gemini", "antigravity", "brain", sid);
    const c1 = path.join(full, ".system_generated", "logs", "transcript.jsonl");
    const c2 = path.join(full, ".system_generated", "logs", "transcript_full.jsonl");
    sourcePath = existsSync(c1) ? c1 : existsSync(c2) ? c2 : "";
  } else if (engine === "dsh" && (!sourcePath || !existsSync(sourcePath))) {
    const found = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE }).find((x) => x.sessionId === sid);
    if (found?._dshMeta?.zstdFile) sourcePath = found._dshMeta.zstdFile;
  } else if (engine === "zcode" && (!sourcePath || !existsSync(sourcePath))) {
    const zdb = path.join(homeDir, ".zcode", "cli", "db", "db.sqlite");
    if (existsSync(zdb)) sourcePath = zdb;
  } else if (engine === "workbuddy" && (!sourcePath || !existsSync(sourcePath))) {
    const wbDb = path.join(homeDir, ".workbuddy", "workbuddy.db");
    if (existsSync(wbDb)) sourcePath = wbDb;
  }
  if (sourcePath && existsSync(sourcePath)) {
    const st = statSourceFingerprint(sourcePath);
    if (st.exists) {
      if (st.isSqlite) {
        return {
          sourcePath,
          isSqlite: true,
          isDirectory: false,
          mtimeMs: Math.max(st.mtimeMs, Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0)),
          size: st.size,
        };
      }
      return {
        sourcePath,
        isSqlite: false,
        isDirectory: st.isDirectory,
        mtimeMs: st.mtimeMs,
        size: st.size,
      };
    }
  }
  if (engine === "codex") {
    const histDb = path.join(homeDir, ".codex", "thread_history_1.sqlite");
    if (existsSync(histDb)) {
      const st = statSourceFingerprint(histDb);
      if (st.exists) {
        return {
          sourcePath: histDb,
          isSqlite: true,
          isDirectory: false,
          mtimeMs: Math.max(st.mtimeMs, Number(existing?.sourceMtimeMs || existing?.mtimeMs || 0)),
          size: st.size,
        };
      }
    }
  }
  return {
    sourcePath,
    isSqlite: SQLITE_FILE_RE.test(sourcePath),
    isDirectory: false,
    mtimeMs: Number(existing?.sourceMtimeMs || existing?.mtimeMs) || 0,
    size: Number(existing?.sourceSize) || 0,
  };
}

export function buildDetailVersion(merged, totalTurns, sourceMtimeMs = 0, sourceSize = 0) {
  const qLen = Number(merged?.queuedCount || 0);
  const permKey = merged?.pendingPermission?.requestId || "";
  const status = String(merged?.status || "ready");
  const canStopBit = merged?.canStop ? 1 : 0;
  const stopMode = String(merged?.stopMode || "");
  const mt = Math.round(Number(sourceMtimeMs || merged?.sourceMtimeMs || merged?.mtimeMs || 0));
  const sz = Number(sourceSize || merged?.sourceSize || 0);
  return `${mt}:${sz}:${Number(totalTurns || 0)}:${status}:${qLen}:${canStopBit}:${stopMode}:${permKey}`;
}

export function loadFullParsedDetailByEngine(
  homeDir,
  engine,
  sid,
  existing,
  { collabCtx = null, tailOnly = false, tailLimit = 15, allowIncremental = true, env = process.env } = {}
) {
  if (engine === "codex") return loadCodexSessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "dsh") return loadDshSessionDetail(homeDir, sid, existing, { collabCtx });
  if (engine === "antigravity") return loadAntigravitySessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "claude") return loadClaudeSessionDetail(homeDir, sid, existing, { collabCtx, tailOnly, tailLimit, allowIncremental });
  if (engine === "opencode") return loadOpenCodeSessionDetail(homeDir, sid, existing, { collabCtx, env });
  if (engine === "zcode") return loadZCodeSessionDetail(homeDir, sid, existing, { collabCtx });
  if (engine === "gemini") return loadGeminiSessionDetail(homeDir, sid, existing);
  if (engine === "accio") return loadAccioSessionDetail(homeDir, sid, existing);
  if (engine === "factory-droid") return loadFactorySessionDetail(homeDir, sid, existing);
  if (engine === "hermes") return loadHermesSessionDetail(homeDir, sid, existing);
  if (engine === "openclaw") return loadOpenClawSessionDetail(homeDir, sid, existing, { env });
  if (engine === "moonclaw") return loadMoonClawSessionDetail(homeDir, sid, existing, { env });
  if (engine === "qoder") return loadQoderSessionDetail(homeDir, sid, existing);
  return loadEcosystemSessionDetail(homeDir, engine, sid, existing, { env });
}
