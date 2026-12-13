import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { AgentStore, DEFAULT_TASK_TTL_MS, TERMINAL_TASK_STATUSES } from "./store.js";
import {
  createOrRegisterAgentProject,
  discoverAgentProjects,
  normalizeProjectPathKey,
  resolveProjectTarget,
} from "./projects.js";
import { createDefaultProviders, isPidAlive, isUuid } from "./providers.js";
import {
  applyAvailabilityToProbe,
  createStructuredError,
  evaluateEngineAvailability,
  findExecutableOnPath,
} from "./availability.js";
import { detectAcpAgent, enrichProbeWithAcp, getAcpAgentAliasMap } from "./acp-registry.js";
import { AcpTaskManager, parsePermissionReplyMessage } from "./acp-runner.js";
import {
  resolveEngineDefaultEffortOverride,
  resolveEngineDefaultModelOverride,
} from "./model-catalog.js";
import { readTaskLogTail } from "./task-log.js";
import {
  WORKFLOW_PRESETS,
  buildWorkflowPresetInstruction,
  normalizeWorkflowPresetId,
  parseSlashPresetCommand,
} from "./workflow-presets.js";
import { deliverEngineInboxMessage, readArmedEngineSession } from "./zcode-inbox.js";
import {
  scanAccioSessions,
  scanAntigravitySessions,
  scanClaudeSessions,
  scanCodexSessions,
  scanCoPawSessions,
  scanDshSessions,
  scanFactorySessions,
  scanGeminiSessions,
  scanHermesSessions,
  scanMoonClawSessions,
  scanOpenClawSessions,
  scanOpenCodeSessions,
  scanPiSessions,
  scanQoderSessions,
  scanSessionIdsByEngine,
  scanWorkBuddySessions,
  scanZCodeSessions,
} from "../ui/sessions.js";
import { createQuotaService, DEFAULT_AGENT_LIST_QUOTA_WAIT_MS } from "../ui/engine-quota.js";

const ENGINE_ALIASES = new Map([
  ...getAcpAgentAliasMap().entries(),
  ["dsh", "dsh"],
  ["windsurf", "windsurf"],
  ["zcode", "zcode"],
  ["pi", "pi"],
  ["accio", "accio"],
  ["ali-accio", "accio"],
  ["alibaba-accio", "accio"],
  ["factory", "factory-droid"],
  ["factory-desktop", "factory-droid"],
  ["moltbot", "openclaw"],
  ["clawdbot", "openclaw"],
  ["moonsuite", "moonclaw"],
  ["mooncode", "moonclaw"],
  ["autoclaw", "autoclaw"],
  ["qclaw", "qclaw"],
  ["lobsterai", "lobsterai"],
  ["easyclaw", "easyclaw"],
  ["maxclaw", "maxclaw"],
  ["kimiclaw", "kimiclaw"],
  ["arkclaw", "arkclaw"],
  ["cherrystudio", "cherrystudio"],
  ["cherry-studio", "cherrystudio"],
  ["grokbot", "grokbot"],
  ["grok-bot", "grokbot"],
  ["roo", "roo"],
  ["roo-code", "roo"],
  ["openhands", "openhands"],
]);

const ENGINE_NAMES = new Set(ENGINE_ALIASES.values());

export function normalizeEngineName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  return ENGINE_ALIASES.get(key) || key;
}

export function formatShortAgentId(engine, sessionId) {
  const normEngine = normalizeEngineName(engine);
  const sid = String(sessionId || "").trim();
  const prefix = normEngine === "antigravity" ? "ag" : normEngine;
  if (!sid) return prefix;
  const shortSource = normEngine === "dsh" && sid.startsWith("session-") ? sid.slice("session-".length) : sid;
  return `${prefix}:${shortSource.slice(0, 8)}`;
}

function isHexOrUuidPrefix(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean || isUuid(clean)) return false;
  return (
    /^[0-9a-f]{4,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean)
  );
}

function isCanonicalCandidateSessionId(engine, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return isUuid(sid);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(sid)) return false;
    const body = /^session-/i.test(sid) ? sid.slice("session-".length) : sid;
    return Boolean(body) && !isHexOrUuidPrefix(body);
  }
  if (normEngine === "opencode" || normEngine === "zcode") {
    return !isHexOrUuidPrefix(sid) && !/^ses_[0-9a-z]{4}$/i.test(sid) && !/^ses_[0-9a-f]{4,12}$/i.test(sid);
  }
  return !isHexOrUuidPrefix(sid);
}

function isShortOrInvalidSessionId(engine, rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return true;
  const normEngine = normalizeEngineName(engine);
  if (normEngine === "antigravity") return !isUuid(clean);
  if (normEngine === "dsh") {
    if (/^session-$/i.test(clean)) return true;
    if (/^session-/i.test(clean)) {
      const body = clean.slice("session-".length);
      return !isUuid(body) && (isHexOrUuidPrefix(body) || body.length < 12);
    }
    return isHexOrUuidPrefix(clean);
  }
  if (normEngine === "opencode" || normEngine === "zcode") {
    return isHexOrUuidPrefix(clean) || /^ses_[0-9a-z]{4}$/i.test(clean) || /^ses_[0-9a-f]{4,12}$/i.test(clean);
  }
  return isHexOrUuidPrefix(clean);
}

function looksLikeBareShortSessionId(rawTarget) {
  const clean = String(rawTarget || "").trim();
  if (!clean || isUuid(clean)) return false;
  return (
    /^[0-9a-f]{6,31}$/i.test(clean) ||
    /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}){1,4}(?:-[0-9a-f]{0,11})?$/i.test(clean) ||
    /^ses_[0-9a-z]{4}$/i.test(clean) ||
    /^ses_[0-9a-f]{4,12}$/i.test(clean) ||
    /^session-[0-9a-f]{4,35}(?:-[0-9a-f-]{0,31})?$/i.test(clean)
  );
}

export function parseEngineSessionTarget(rawTarget) {
  const text = String(rawTarget || "").trim();
  const idx = text.indexOf(":");
  if (idx <= 0) return null;
  const prefix = text.slice(0, idx).trim().toLowerCase();
  const sessionId = text.slice(idx + 1).trim();
  const canonical = ENGINE_ALIASES.get(prefix);
  if (!canonical || !sessionId) return null;
  return { engine: canonical, sessionId };
}

function resolveCallerOrigin({ from_agent = "", from_session = "", reply_to = "" } = {}, caller = null) {
  const rawFrom = String(from_agent || "").trim();
  const rawSession = String(from_session || "").trim();
  const rawReplyTo = String(reply_to || "").trim();
  const callerId = String(caller?.id || "").trim();
  const callerSession = String(caller?.sessionId || "").trim();
  const resolvedFromAgent = rawFrom || callerId;
  const resolvedFromSession = rawSession || callerSession;
  const resolvedSender =
    resolvedFromAgent && resolvedFromSession && !resolvedFromAgent.includes(resolvedFromSession)
      ? `${resolvedFromAgent} (session: ${resolvedFromSession})`
      : resolvedFromAgent || resolvedFromSession;
  return {
    resolvedFromAgent,
    resolvedFromSession,
    resolvedSender,
    resolvedReplyTo: rawReplyTo,
  };
}

function formatTaskDeliveryHeader(taskId, sender, replyTo) {
  return `[Task ${taskId}${sender ? ` | from: ${sender}` : ""}${replyTo ? ` | reply_to: ${replyTo}` : ""}]`;
}

function buildSessionQueueKey(engine, sessionId = "", agentId = "") {
  const normEngine = normalizeEngineName(engine);
  const cleanSid = String(sessionId || "").trim();
  if (normEngine && cleanSid) {
    return `session:${normEngine}:${cleanSid.toLowerCase()}`;
  }
  const cleanAgent = String(agentId || "").trim().toLowerCase();
  return cleanAgent ? `agent:${cleanAgent}` : "";
}

function getTaskQueueKey(task) {
  if (!task || typeof task !== "object") return "";
  if (task.queuedDispatch?.queueKey) return String(task.queuedDispatch.queueKey);
  if (task.sessionId) return buildSessionQueueKey(task.engine, task.sessionId);
  if (task.targetAgent) return buildSessionQueueKey(task.engine, "", task.targetAgent);
  return "";
}

function hasApprovalRequestPayload(task) {
  const reqs = task?.inputRequests;
  if (!reqs || typeof reqs !== "object") return false;
  return Boolean(reqs.acp_permission || reqs.dsh_approval || reqs.approval);
}

function formatTaskUiStatus(task) {
  if (!task) return "idle";
  if (task.status === "input_required") {
    return hasApprovalRequestPayload(task) ? "waiting_approval" : "waiting";
  }
  if (task.status === "queued") return "queued";
  if (task.status === "working") return "busy";
  return "idle";
}

function extractApprovalDetails(task, overrideApproval = null) {
  const reqs = task?.inputRequests && typeof task.inputRequests === "object" ? task.inputRequests : {};
  const acp = overrideApproval || reqs.acp_permission || null;
  const dsh = reqs.dsh_approval || null;
  const genApproval = reqs.approval || null;
  const ask = reqs.ask_question || null;
  const targetLabel = task?.sessionId
    ? `${normalizeEngineName(task.engine)}:${task.sessionId}`
    : task?.targetAgent || task?.engine || "";

  if (acp) {
    const requestId = String(acp.requestId || "").trim();
    const command = String(acp.command || "").trim();
    const locations = Array.isArray(acp.locations) ? acp.locations.filter(Boolean) : [];
    const options = Array.isArray(acp.options) ? acp.options : [];
    const title = String(acp.title || "ACP permission requested").trim();
    const summary = command ? `${title} (${command})` : title;
    const optsList = options.map((o) => o?.optionId || o).filter(Boolean);
    const optStr = optsList.length ? ` | options: ${optsList.join(", ")}` : "";
    return {
      waitingType: "waiting_approval",
      kind: String(acp.kind || "approval"),
      requestId,
      command,
      locations,
      options,
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="allow"|"deny"${optsList.length ? `|"${optsList[0]}"` : ""}) to respond${optStr}, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  if (dsh) {
    const requestId = String(dsh.requestId || "").trim();
    const command = String(dsh.command || "").trim();
    const options = Array.isArray(dsh.options) ? dsh.options : [];
    const summary = String(dsh.summary || dsh.toolName || task?.statusMessage || "DSH waiting for approval").trim();
    return {
      waitingType: "waiting_approval",
      kind: String(dsh.kind || "approval"),
      requestId,
      command,
      locations: [],
      options,
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<approval or reply>") to respond, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  if (genApproval) {
    const requestId = String(genApproval.requestId || "").trim();
    const command = String(genApproval.command || "").trim();
    const summary = String(genApproval.summary || genApproval.toolName || task?.statusMessage || "Waiting for approval").trim();
    return {
      waitingType: "waiting_approval",
      kind: String(genApproval.kind || "approval"),
      requestId,
      command,
      locations: [],
      options: Array.isArray(genApproval.options) ? genApproval.options : [],
      summary,
      guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<approval or reply>") to respond, or agent_result(task_id="${task.taskId}", action="cancel") to abort.`,
    };
  }

  const fallbackReq = ask || Object.values(reqs)[0] || {};
  const requestId = String(fallbackReq?.requestId || "").trim();
  const summary = String(fallbackReq?.prompt || fallbackReq?.summary || task?.statusMessage || "Waiting for user input").trim();
  return {
    waitingType: "waiting",
    kind: String(fallbackReq?.kind || "question"),
    requestId,
    command: "",
    locations: [],
    options: [],
    summary,
    guidance: `Call agent_notify(task_id="${task.taskId}", to_agent="${targetLabel}", message="<your answer>") to resume, or agent_result(task_id="${task.taskId}", action="cancel") to cancel.`,
  };
}

export class AgentHub {
  constructor({
    baseDir,
    resolveAllowedCwd,
    defaultCwd,
    getAllowedRoots,
    audit,
    providers,
    homeDir,
    env = process.env,
    config = null,
    acpClientFactory,
    quotaService = null,
    quotaWaitMs = DEFAULT_AGENT_LIST_QUOTA_WAIT_MS,
  } = {}) {
    this.store = new AgentStore(baseDir, { homeDir: this.homeDir });
    this.resolveAllowedCwd = resolveAllowedCwd || (async (p) => p || defaultCwd || process.cwd());
    this.defaultCwd = defaultCwd || process.cwd();
    this.getAllowedRoots =
      typeof getAllowedRoots === "function" ? getAllowedRoots : () => (this.defaultCwd ? [this.defaultCwd] : []);
    this.homeDir = homeDir || os.homedir();
    this.env = env || process.env;
    this.config = config;
    const effectiveEnv = this._getEffectiveEnv();
    this.acpManager = new AcpTaskManager({
      hub: this,
      config,
      env: effectiveEnv,
      homeDir: this.homeDir,
      ...(acpClientFactory ? { clientFactory: acpClientFactory } : {}),
    });
    const handleProviderApproval = (taskObj, pendingPerm) => {
      const currentTask = this.store.getTask(taskObj?.taskId || pendingPerm?.taskId) || taskObj;
      if (!currentTask?.taskId) return;
      this.deliverApprovalNotification(currentTask, {
        source: currentTask.engine || "rpc",
        approval: pendingPerm || currentTask.inputRequests?.acp_permission || null,
      });
      this.emitChange({
        type: "task_updated",
        taskId: currentTask.taskId,
        status: "input_required",
        pendingPermission: pendingPerm || currentTask.inputRequests?.acp_permission || null,
      });
    };
    this.providers =
      providers ||
      createDefaultProviders({
        env: effectiveEnv,
        homeDir: this.homeDir,
        acpManager: this.acpManager,
        onApprovalRequired: handleProviderApproval,
      });
    for (const provider of this.providers.values()) {
      provider?.setApprovalHandler?.(handleProviderApproval);
    }
    this.audit = audit || (async () => {});
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);
    this._closing = false;
    this._sessionQueues = new Map();
    this._drainingKeys = new Set();
    this._inspectingTasks = new Set();
    this._inspectInFlight = new Map();
    this._approvalNotifiedKeys = new Map();
    this._monitorTimer = null;
    this._unsubStoreOutput = this.store.onOutputChunk(({ taskId, chunk }) => {
      try {
        const task = this.store.getTask(taskId);
        const sessionKey = task?.sessionId ? `${task.engine}:${task.sessionId}` : `task:${taskId}`;
        this.emitChange({
          type: "task_output_chunk",
          taskId,
          sessionId: sessionKey,
          deltaLen: String(chunk || "").length,
        });
      } catch {}
    });
    this._unsubTaskUpdate = this.store.onTaskUpdate(({ prev, task }) => {
      this._handleStoreTaskUpdate(prev, task);
    });
    this._probeCache = { at: 0, value: null };
    this._sessionIndex = new Map();
    this.quotaWaitMs = quotaWaitMs;
    this.quotaService =
      quotaService ||
      createQuotaService({
        homeDir: this.homeDir,
        getProbes: () => this.probeEngines(),
      });
    this.reconcileStaleTasks({ atStartup: true });
  }

  async respondToAcpPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow, cancelled = false } = {}) {
    const acpRes = this.acpManager.respondToPermission({
      taskId,
      sessionId,
      requestId,
      optionId,
      allow,
      cancelled,
    });
    if (acpRes?.ok) return acpRes;

    const targetTask = taskId
      ? this.store.getTask(taskId)
      : sessionId
      ? this.store
          .listTasks({ limit: 50 })
          .find((t) => t.status === "input_required" && (t.sessionId === sessionId || `${t.engine}:${t.sessionId}` === sessionId))
      : null;
    const provider = targetTask?.engine ? this.providers.get(normalizeEngineName(targetTask.engine)) : null;
    if (typeof provider?.respondToPermission === "function") {
      const res = await provider.respondToPermission({
        taskId: targetTask?.taskId || taskId,
        sessionId: targetTask?.sessionId || sessionId,
        requestId,
        optionId,
        allow,
        cancelled,
      });
      if (res?.ok) return res;
    }
    return acpRes;
  }

  _getEffectiveEnv() {
    const cfgEnv = this.config?.state?.defaultModelEnv;
    if (cfgEnv && typeof cfgEnv === "object" && Object.keys(cfgEnv).length > 0) {
      return { ...(this.env || {}), ...cfgEnv };
    }
    return this.env || process.env;
  }

  async close() {
    this._closing = true;
    this._stopMonitorTimer();
    this._unsubStoreOutput?.();
    this._unsubTaskUpdate?.();
    this.quotaService?.close?.();
    await Promise.allSettled([
      this.acpManager.close(),
      ...Array.from(this.providers.values()).map((p) => p?.close?.()),
    ]);
  }

  _recordSessionIndex({ engine, sessionId, cwd = "", title = "", updatedAt = "" } = {}) {
    const normEngine = normalizeEngineName(engine);
    const sid = String(sessionId || "").trim();
    if (!normEngine || !sid || (!isCanonicalCandidateSessionId(normEngine, sid) && !this.acpManager?.hasSession?.(sid))) return;
    const key = `${normEngine}:${sid.toLowerCase()}`;
    const existing = this._sessionIndex.get(key);
    this._sessionIndex.set(key, {
      engine: normEngine,
      sessionId: sid,
      cwd: cwd || existing?.cwd || "",
      title: title || existing?.title || "",
      updatedAt: updatedAt || new Date().toISOString(),
    });
    if (this._sessionIndex.size > 1000) {
      const oldestKey = this._sessionIndex.keys().next().value;
      if (oldestKey) this._sessionIndex.delete(oldestKey);
    }
  }

  _collectSessionCandidates({ engine = "" } = {}) {
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const dedup = new Map();
    const addCandidate = (candEngine, candSid, meta = {}) => {
      const eng = normalizeEngineName(candEngine);
      const sid = String(candSid || "").trim();
      if (!eng || !sid) return;
      if (filterEngine && eng !== filterEngine) return;
      if (!this.providers.has(eng) && eng !== filterEngine) return;
      if (!isCanonicalCandidateSessionId(eng, sid) && !this.acpManager?.hasSession?.(sid)) return;
      const key = `${eng}:${sid.toLowerCase()}`;
      const prev = dedup.get(key);
      if (!prev) {
        dedup.set(key, {
          engine: eng,
          sessionId: sid,
          cwd: meta.cwd || "",
          title: meta.title || "",
          updatedAt: meta.updatedAt || "",
        });
      } else if (!prev.cwd && meta.cwd) {
        prev.cwd = meta.cwd;
      }
    };

    for (const item of this._sessionIndex.values()) {
      addCandidate(item.engine, item.sessionId, item);
    }
    for (const t of this.store.listTasks({ limit: 500 })) {
      if (t?.sessionId) {
        addCandidate(t.engine, t.sessionId, {
          cwd: t.cwd,
          title: t.title,
          updatedAt: t.lastUpdatedAt || t.createdAt,
        });
      }
    }
    for (const rec of this.store.listRegistered({ engine: filterEngine || undefined })) {
      if (rec?.targetId && rec.engine && rec.engine !== "custom") {
        addCandidate(rec.engine, rec.targetId, {
          cwd: rec.workspace,
          title: rec.agentId,
          updatedAt: rec.lastSeenAt,
        });
      }
    }

    const enginesToScan = filterEngine ? [filterEngine] : Array.from(this.providers.keys());
    for (const eng of enginesToScan) {
      const provider = this.providers.get(eng);
      if (!provider) continue;
      if (typeof provider.listSessionIds === "function") {
        for (const item of provider.listSessionIds({ limit: 500 }) || []) {
          addCandidate(eng, item?.sessionId || item, item);
        }
      } else if (typeof provider.listSessions === "function") {
        for (const item of provider.listSessions({ limit: 500 }) || []) {
          addCandidate(item?.engine || eng, item?.sessionId, item);
        }
      } else {
        for (const item of scanSessionIdsByEngine(eng, this.homeDir, { limit: 500 })) {
          addCandidate(item.engine || eng, item.sessionId, item);
        }
      }
    }

    return Array.from(dedup.values());
  }

  _resolveSessionCandidate({ engine = "", rawId = "" } = {}) {
    const cleanId = String(rawId || "").trim();
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanId) return { status: "not_found", matches: [] };

    const candidates = this._collectSessionCandidates({ engine: cleanEngine });
    const needle = cleanId.toLowerCase();

    const exactMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower === needle) return true;
      if (c.engine === "dsh") {
        return candLower === `session-${needle}` || `session-${candLower}` === needle;
      }
      return false;
    });
    if (exactMatches.length === 1) {
      return { status: "resolved", match: exactMatches[0], resolvedFromShortId: false };
    }
    if (exactMatches.length > 1) {
      return { status: "ambiguous", matches: exactMatches };
    }

    if (cleanId.length < 4) {
      return { status: "not_found", matches: [] };
    }

    const dshStrippedNeedle = needle.startsWith("session-") ? needle.slice("session-".length) : "";
    const prefixMatches = candidates.filter((c) => {
      const candLower = c.sessionId.toLowerCase();
      if (candLower.startsWith(needle)) return true;
      if (c.engine === "dsh" && candLower.startsWith("session-")) {
        const candBody = candLower.slice("session-".length);
        if (candBody.startsWith(needle)) return true;
        if (dshStrippedNeedle.length >= 4 && candBody.startsWith(dshStrippedNeedle)) return true;
      }
      return false;
    });
    if (prefixMatches.length === 1) {
      return { status: "resolved", match: prefixMatches[0], resolvedFromShortId: true };
    }
    if (prefixMatches.length > 1) {
      return { status: "ambiguous", matches: prefixMatches };
    }
    return { status: "not_found", matches: [] };
  }

  _throwAmbiguousSessionError(rawTarget, matches, engine = "") {
    const labels = matches.slice(0, 10).map((m) => `${m.engine}:${m.sessionId}`);
    const resolvedEngine = engine || (new Set(matches.map((m) => m.engine)).size === 1 ? matches[0].engine : "");
    throw createStructuredError(
      `Ambiguous session ID '${rawTarget}' matched ${matches.length} sessions: ${labels.join(", ")}.`,
      {
        engine: resolvedEngine,
        issue: "ambiguous_session_id",
        candidates: labels,
        nextStep: `Provide a longer prefix or the full session ID (for example: ${labels[0]}).`,
      }
    );
  }

  _throwSessionNotFoundError(rawTarget, engine = "") {
    const scope = engine ? ` for engine '${engine}'` : "";
    throw createStructuredError(
      `Session not found${scope}: '${rawTarget}'. Short or truncated session IDs must match an existing session before delivery.`,
      {
        engine,
        issue: "session_not_found",
        nextStep: "Run agent_list (include_sessions=true) to inspect active sessions and pass the full sessionId (or a unique matching prefix).",
      }
    );
  }

  _resolveTargetSpec({ cleanTarget = "", cleanEngine = "", forceNewSession = false } = {}) {
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";
    const targetIsEngine = Boolean(cleanTarget && (ENGINE_NAMES.has(normalizedTargetEngine) || cleanTarget.toLowerCase() === "auto"));
    const rawRegisteredTarget = cleanTarget && !forceNewSession ? this.store.resolveAgent(cleanTarget) : null;
    const isShadowedImplicit = Boolean(
      rawRegisteredTarget &&
        rawRegisteredTarget.implicit &&
        !rawRegisteredTarget.targetId &&
        (parseEngineSessionTarget(cleanTarget) || isUuid(cleanTarget) || looksLikeBareShortSessionId(cleanTarget))
    );
    const registeredTarget = isShadowedImplicit ? null : rawRegisteredTarget;

    if (registeredTarget) {
      let resolvedTargetId = registeredTarget.targetId || "";
      const regEngine = normalizeEngineName(registeredTarget.engine);
      if (registeredTarget.deliveryMode === "push" && resolvedTargetId && !isCanonicalCandidateSessionId(regEngine, resolvedTargetId)) {
        const res = this._resolveSessionCandidate({ engine: regEngine, rawId: resolvedTargetId });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(resolvedTargetId, res.matches, regEngine);
        }
        if (res.status === "resolved") {
          resolvedTargetId = res.match.sessionId;
        } else if (isShortOrInvalidSessionId(regEngine, resolvedTargetId)) {
          this._throwSessionNotFoundError(resolvedTargetId, regEngine);
        }
      }
      return { kind: "registered", registeredTarget, resolvedTargetId };
    }

    if (forceNewSession && cleanTarget && !targetIsEngine) {
      const parsedEngineOnly = parseEngineSessionTarget(cleanTarget);
      if (parsedEngineOnly) {
        return { kind: "engine", engine: cleanEngine || parsedEngineOnly.engine };
      }
    }

    const parsedSessionTarget = !forceNewSession && !targetIsEngine ? parseEngineSessionTarget(cleanTarget) : null;
    const explicitSessionTarget =
      !forceNewSession && !targetIsEngine && !parsedSessionTarget && cleanEngine && cleanEngine !== "auto" && cleanTarget
        ? { engine: cleanEngine, sessionId: cleanTarget }
        : null;

    if (parsedSessionTarget || explicitSessionTarget) {
      const spec = parsedSessionTarget || explicitSessionTarget;
      const res = this._resolveSessionCandidate({ engine: spec.engine, rawId: spec.sessionId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(cleanTarget, res.matches, spec.engine);
      }
      if (res.status === "resolved") {
        return {
          kind: "session",
          engine: res.match.engine,
          sessionId: res.match.sessionId,
          resolvedFromShortId: res.resolvedFromShortId,
        };
      }
      if (this.acpManager?.hasSession?.(spec.sessionId)) {
        return {
          kind: "session",
          engine: spec.engine,
          sessionId: spec.sessionId,
          resolvedFromShortId: false,
        };
      }
      if (isShortOrInvalidSessionId(spec.engine, spec.sessionId)) {
        this._throwSessionNotFoundError(cleanTarget, spec.engine);
      }
      return {
        kind: "session",
        engine: spec.engine,
        sessionId: spec.sessionId,
        resolvedFromShortId: false,
      };
    }

    if (!forceNewSession && !targetIsEngine && !cleanEngine && cleanTarget) {
      if (isUuid(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: false,
          };
        }
        return { kind: "session", engine: "antigravity", sessionId: cleanTarget, resolvedFromShortId: false };
      }
      if (looksLikeBareShortSessionId(cleanTarget)) {
        const res = this._resolveSessionCandidate({ rawId: cleanTarget });
        if (res.status === "ambiguous") {
          this._throwAmbiguousSessionError(cleanTarget, res.matches);
        }
        if (res.status === "resolved") {
          return {
            kind: "session",
            engine: res.match.engine,
            sessionId: res.match.sessionId,
            resolvedFromShortId: res.resolvedFromShortId,
          };
        }
        this._throwSessionNotFoundError(cleanTarget);
      }
    }

    if (targetIsEngine) {
      return {
        kind: "engine",
        engine: cleanEngine || (cleanTarget.toLowerCase() === "auto" ? "auto" : normalizedTargetEngine),
      };
    }

    if (cleanTarget && !cleanEngine) {
      return { kind: "custom", target: cleanTarget };
    }

    return { kind: "engine", engine: cleanEngine || "auto" };
  }

  emitChange(payload = { type: "sessions_updated" }) {
    this.events.emit("change", { ...payload, time: new Date().toISOString() });
  }

  reconcileStaleTasks({ atStartup = true } = {}) {
    const tasks = this.store.listTasks({ limit: 500 });
    const latestCompletedBySession = new Map();
    const rehydrateQueued = [];
    const nowMs = Date.now();
    for (const task of tasks) {
      if (!task?.taskId) continue;

      if (task.status === "queued") {
        if (atStartup) {
          if (task.queuedDispatch?.queueKey) {
            rehydrateQueued.push(task);
          } else {
            this.store.updateTask(task.taskId, {
              status: "failed",
              statusMessage: "Queued task metadata missing after server restart",
              pid: null,
              error: { code: -32000, message: "Queued task cannot resume after server restart." },
            });
          }
        }
        continue;
      }

      const sKey = task.sessionId ? `${normalizeEngineName(task.engine)}:${task.sessionId}` : "";
      const newerCompleted = sKey ? latestCompletedBySession.get(sKey) : null;
      if (sKey && task.status === "completed" && !newerCompleted) {
        latestCompletedBySession.set(sKey, task);
      }

      if (task.status !== "working" && task.status !== "input_required") continue;

      const hasPid = Boolean(task.pid);
      const alivePid = Boolean(hasPid && isPidAlive(task.pid));
      const liveAcp = Boolean(this.acpManager?.hasTask?.(task.taskId));

      if (hasPid && !alivePid && task.engine !== "custom") {
        this.store.updateTask(task.taskId, {
          status: "failed",
          statusMessage: "Task process no longer running after server restart",
          pid: null,
          error: { code: -32000, message: "Background CLI process terminated while server was offline." },
        });
        continue;
      }

      if (task.transport === "acp" && !liveAcp) {
        const createdMs = Date.parse(task.createdAt || task.lastUpdatedAt || "") || 0;
        if (atStartup || (createdMs > 0 && nowMs - createdMs > 15_000)) {
          this.store.updateTask(task.taskId, {
            status: "failed",
            statusMessage: "ACP session no longer active",
            pid: null,
            error: { code: -32000, message: "ACP session terminated or server restarted." },
          });
        }
        continue;
      }

      if (atStartup && task.status === "working" && newerCompleted && !alivePid && !liveAcp) {
        this.store.updateTask(task.taskId, {
          status: "completed",
          statusMessage: "Superseded by newer completed task on the same session",
          pid: null,
          result: { summary: newerCompleted.result?.summary || "Superseded by newer completed task", sessionId: task.sessionId || "" },
        });
      }
    }

    if (rehydrateQueued.length > 0) {
      // Tasks index is newest-first; rehydrate oldest queued task first to preserve FIFO order.
      for (let i = rehydrateQueued.length - 1; i >= 0; i -= 1) {
        const qt = rehydrateQueued[i];
        const qKey = qt.queuedDispatch.queueKey;
        const list = this._sessionQueues.get(qKey) || [];
        if (!list.includes(qt.taskId)) {
          list.push(qt.taskId);
          this._sessionQueues.set(qKey, list);
        }
      }
      this._ensureMonitorTimer();
    }
  }

  _syncRegisteredAgentStatus(agentId) {
    if (!agentId) return;
    const reg = this.store.resolveAgent(agentId);
    if (!reg) return;
    const tasks = this.store.listTasks({ limit: 120 });
    let nextStatus = "idle";
    for (const t of tasks) {
      if (!t || TERMINAL_TASK_STATUSES.has(t.status)) continue;
      const matchesAgent = t.targetAgent && t.targetAgent.toLowerCase() === reg.agentId.toLowerCase();
      const matchesSid = reg.targetId && t.sessionId && t.sessionId.toLowerCase() === reg.targetId.toLowerCase() && t.engine === normalizeEngineName(reg.engine);
      if (!matchesAgent && !matchesSid) continue;
      if (t.status === "input_required") {
        nextStatus = formatTaskUiStatus(t);
        break;
      }
      if (t.status === "working" || t.status === "queued") {
        nextStatus = "busy";
      }
    }
    if (reg.status !== nextStatus) {
      this.store.setAgentStatus(reg.agentId, nextStatus);
    }
  }

  deliverApprovalNotification(taskInput, { source = "", approval = null } = {}) {
    const task = taskInput?.taskId ? this.store.getTask(taskInput.taskId) || taskInput : taskInput;
    if (!task?.taskId) return { delivered: false, reason: "invalid_task" };

    const details = extractApprovalDetails(task, approval);
    const dedupKey = details.requestId ? `req:${details.requestId}` : `sum:${details.summary.slice(0, 120)}`;
    let alerted = this._approvalNotifiedKeys.get(task.taskId);
    if (!alerted) {
      alerted = new Set(Array.isArray(task.approvalNotifiedKeys) ? task.approvalNotifiedKeys : []);
      this._approvalNotifiedKeys.set(task.taskId, alerted);
    }
    if (alerted.has(dedupKey)) {
      return { delivered: false, deduplicated: true, requestId: details.requestId || undefined };
    }
    alerted.add(dedupKey);

    const candidateTargets = [];
    const seenTargets = new Set();
    for (const rawTarget of [task.replyTo, task.fromAgent, task.fromSession]) {
      const clean = String(rawTarget || "").trim();
      if (!clean || clean === "web-ui") continue;
      const reg = this.store.resolveAgent(clean);
      const bucket = reg ? reg.agentId : clean;
      const key = bucket.toLowerCase();
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      candidateTargets.push({ target: bucket, reg });
    }

    const title = `[等待审批] ${task.engine} ${task.taskId}${details.requestId ? ` (${details.requestId})` : ""}`;
    const lines = [
      `[LocalMCP][${details.waitingType}] 任务 ${task.taskId} (${task.engine}) 正在等待审批/人工确认`,
      `taskId: ${task.taskId}`,
      ...(details.requestId ? [`requestId: ${details.requestId}`] : []),
      ...(task.sessionId ? [`sessionId: ${task.sessionId}`] : []),
      `status: ${details.waitingType}`,
      `摘要: ${details.summary}`,
      ...(details.command && !details.summary.includes(details.command) ? [`命令: ${details.command}`] : []),
      ...(details.locations.length ? [`位置: ${details.locations.join(", ")}`] : []),
      ...(details.options.length
        ? [`可选项: ${details.options.map((o) => (typeof o === "string" ? o : `${o.optionId}(${o.name || o.kind || ""})`)).join(", ")}`]
        : []),
      `处理指引: ${details.guidance}`,
    ];
    const content = lines.join("\n");
    const meta = {
      type: "approval_required",
      ...(source ? { source } : {}),
      taskId: task.taskId,
      engine: task.engine,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      uiStatus: details.waitingType,
      ...(details.requestId ? { requestId: details.requestId } : {}),
      ...(details.command ? { command: details.command } : {}),
      summary: details.summary,
      ...(details.locations.length ? { locations: details.locations } : {}),
      ...(details.options.length ? { options: details.options } : {}),
      guidance: details.guidance,
    };

    const notifiedRecipients = [];
    for (const { target, reg } of candidateTargets) {
      try {
        this.store.enqueueMessage({
          toAgent: target,
          fromAgent: task.targetAgent || task.engine,
          title,
          content,
          taskId: task.taskId,
          delivery: "approval_wait",
          meta,
        });
        notifiedRecipients.push(target);
      } catch {}

      const parsedRef = parseEngineSessionTarget(target);
      const meshEngine =
        parsedRef && (parsedRef.engine === "claude" || parsedRef.engine === "zcode")
          ? parsedRef.engine
          : reg && (reg.engine === "claude" || reg.engine === "zcode") && reg.targetId
          ? reg.engine
          : "";
      const meshSid = parsedRef?.sessionId || reg?.targetId || "";
      if (meshEngine && meshSid) {
        const armed = readArmedEngineSession(meshEngine, meshSid, { homeDir: this.homeDir });
        if (armed) {
          void deliverEngineInboxMessage(meshEngine, {
            sessionId: armed.session,
            from: task.targetAgent || task.engine,
            title,
            body: content,
            homeDir: this.homeDir,
            waitMs: 0,
          }).catch(() => {});
        }
      }
    }

    this.emitChange({
      type: "task_approval_required",
      taskId: task.taskId,
      engine: task.engine,
      sessionId: task.sessionId || "",
      status: "input_required",
      uiStatus: details.waitingType,
      ...(details.requestId ? { requestId: details.requestId } : {}),
      summary: details.summary,
    });

    void this.audit({
      tool: "approval_notify",
      taskId: task.taskId,
      requestId: details.requestId || undefined,
      recipients: notifiedRecipients,
      uiStatus: details.waitingType,
    }).catch(() => {});

    return {
      delivered: notifiedRecipients.length > 0,
      recipients: notifiedRecipients,
      meta,
    };
  }

  _removeFromSessionQueue(taskId, queueKeyHint = "") {
    if (!taskId) return;
    if (queueKeyHint && this._sessionQueues.has(queueKeyHint)) {
      const list = this._sessionQueues.get(queueKeyHint).filter((id) => id !== taskId);
      if (list.length > 0) this._sessionQueues.set(queueKeyHint, list);
      else this._sessionQueues.delete(queueKeyHint);
      return;
    }
    for (const [k, list] of this._sessionQueues.entries()) {
      const filtered = list.filter((id) => id !== taskId);
      if (filtered.length !== list.length) {
        if (filtered.length > 0) this._sessionQueues.set(k, filtered);
        else this._sessionQueues.delete(k);
      }
    }
  }

  _handleStoreTaskUpdate(prev, task) {
    if (!task?.taskId) return;
    const prevStatus = prev?.status || "";
    const qKey = getTaskQueueKey(task);
    if (task.status === "input_required") {
      if (task.targetAgent) this._syncRegisteredAgentStatus(task.targetAgent);
      this.deliverApprovalNotification(task);
      this._ensureMonitorTimer();
      return;
    }
    if (task.status === "working") {
      if (task.targetAgent && prevStatus !== "working") {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      if (task.transport !== "acp") {
        this._ensureMonitorTimer();
      }
      return;
    }
    if (task.status === "queued") {
      this._ensureMonitorTimer();
      return;
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) {
      this._approvalNotifiedKeys.delete(task.taskId);
      this._removeFromSessionQueue(task.taskId, qKey);
      if (task.targetAgent) this._syncRegisteredAgentStatus(task.targetAgent);
      if (qKey && this._sessionQueues.has(qKey) && !this._closing) {
        this._scheduleSessionDrain(qKey);
      }
    }
  }

  _scheduleSessionDrain(queueKey) {
    if (!queueKey || this._closing) return;
    const t = setTimeout(() => {
      if (!this._closing) {
        void this._drainSessionQueue(queueKey).catch(() => {});
      }
    }, 10);
    t.unref?.();
  }

  _ensureMonitorTimer() {
    if (this._monitorTimer || this._closing) return;
    this._monitorTimer = setInterval(() => {
      void this._tickBackgroundTasks().catch(() => {});
    }, 600);
    this._monitorTimer.unref?.();
  }

  _stopMonitorTimer() {
    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
  }

  async _tickBackgroundTasks() {
    if (this._closing) {
      this._stopMonitorTimer();
      return;
    }
    const allTasks = this.store.listTasks({ limit: 200 });
    const pollable = allTasks.filter(
      (t) =>
        (t.status === "working" || t.status === "input_required") &&
        t.transport !== "acp" &&
        !this.acpManager?.hasTask?.(t.taskId) &&
        t.engine !== "custom"
    );
    for (const t of pollable) {
      await this._refreshTask(t.taskId).catch(() => {});
    }

    const queueKeys = Array.from(this._sessionQueues.keys());
    for (const qKey of queueKeys) {
      await this._drainSessionQueue(qKey).catch(() => {});
    }

    const hasRemaining =
      this._sessionQueues.size > 0 ||
      this.store.listTasks({ limit: 200 }).some(
        (t) =>
          (t.status === "working" || t.status === "input_required" || t.status === "queued") &&
          t.transport !== "acp" &&
          t.engine !== "custom"
      );
    if (!hasRemaining) {
      this._stopMonitorTimer();
    }
  }

  _findMatchingActiveTasks({ engine = "", sessionId = "", targetAgent = "" } = {}) {
    const normEngine = normalizeEngineName(engine);
    const cleanSid = String(sessionId || "").trim().toLowerCase();
    const cleanAgent = String(targetAgent || "").trim().toLowerCase();
    const tasks = this.store.listTasks({ limit: 200 });
    const matched = [];
    for (const t of tasks) {
      if (!t?.taskId || TERMINAL_TASK_STATUSES.has(t.status)) continue;
      if (cleanSid) {
        if (normalizeEngineName(t.engine) === normEngine && String(t.sessionId || "").trim().toLowerCase() === cleanSid) {
          matched.push(t);
        }
      } else if (cleanAgent && String(t.targetAgent || "").trim().toLowerCase() === cleanAgent) {
        matched.push(t);
      }
    }
    return matched;
  }

  _isNativeQueueEligible({ engine = "", sessionId = "", probe = null, headless = false, activeTasks = [] } = {}) {
    if (headless) return false;
    const isPersistentRpcTransport =
      (engine === "codex" && probe?.transport === "codex_app_server") ||
      (engine === "pi" && probe?.transport === "pi_rpc") ||
      (engine === "opencode" && probe?.transport === "opencode_http" && probe?.sseSupported);
    if (isPersistentRpcTransport && probe?.queueSupported) {
      return !activeTasks.some((t) => t.status === "input_required" || t.status === "queued");
    }
    const hasBlockedOrQueued = activeTasks.some(
      (t) => Boolean(t.pid) || t.status === "input_required" || t.status === "queued"
    );
    if (hasBlockedOrQueued) return false;
    if (engine === "dsh" && probe?.transport === "dsh_http" && probe?.queueSupported) {
      return true;
    }
    if (engine === "codex" && probe?.transport === "codex_queue" && probe?.queueSupported) {
      return !activeTasks.some((t) => t.transport === "codex_exec" || t.transport === "codex_exec_resume");
    }
    if ((engine === "claude" || engine === "zcode") && sessionId && Array.isArray(probe?.armedSessions)) {
      return probe.armedSessions.includes(sessionId);
    }
    return false;
  }

  async _cancelActiveTask(task, provider = null, reason = "Cancelled by caller") {
    const isAcp = task.transport === "acp" || this.acpManager.hasTask(task.taskId);
    let cancelMeta = { processKilled: false, remoteStopSupported: Boolean(task.remoteStopSupported) };
    let cancelError = null;
    if (isAcp) {
      const stopped = await this.acpManager.cancelTask(task.taskId).catch((err) => {
        cancelError = err instanceof Error ? err.message : String(err);
        return false;
      });
      cancelMeta = { processKilled: Boolean(stopped), remoteStopSupported: true };
      const updated = this.store.updateTask(task.taskId, {
        status: "cancelled",
        statusMessage: reason,
        pid: null,
        remoteStopSupported: cancelMeta.remoteStopSupported,
      });
      return { task: this.store.getTask(task.taskId) || updated, cancelMeta, cancelError };
    }
    const taskSnapshot = { ...task };
    let updated = this.store.updateTask(task.taskId, {
      status: "cancelled",
      statusMessage: reason,
      pid: null,
    });
    if (provider?.cancel) {
      cancelMeta = await provider.cancel(taskSnapshot, reason).catch((err) => {
        cancelError = err instanceof Error ? err.message : String(err);
        return cancelMeta;
      });
      updated = this.store.updateTask(task.taskId, {
        status: "cancelled",
        statusMessage: reason,
        pid: null,
        remoteStopSupported: cancelMeta.remoteStopSupported,
      });
    }
    return { task: this.store.getTask(task.taskId) || updated, cancelMeta, cancelError };
  }

  async _cancelTasksList(tasksToCancel = [], provider = null, reason = "Interrupted by newer task (interrupt=true)") {
    const cancelledIds = [];
    for (const active of tasksToCancel) {
      if (!active?.taskId || TERMINAL_TASK_STATUSES.has(active.status)) continue;
      if (active.status === "queued") continue;
      await this._cancelActiveTask(active, provider, reason);
      cancelledIds.push(active.taskId);
    }
    return cancelledIds;
  }

  async _drainSessionQueue(queueKey) {
    if (!queueKey || this._drainingKeys.has(queueKey) || this._closing) return false;
    const initialQueue = this._sessionQueues.get(queueKey);
    if (!initialQueue || initialQueue.length === 0) {
      this._sessionQueues.delete(queueKey);
      return false;
    }
    this._drainingKeys.add(queueKey);
    try {
      while (!this._closing) {
        const queue = this._sessionQueues.get(queueKey);
        if (!queue || queue.length === 0) {
          this._sessionQueues.delete(queueKey);
          break;
        }
        const nextTaskId = queue[0];
        let task = this.store.getTask(nextTaskId);
        if (!task || task.status !== "queued" || !task.queuedDispatch) {
          queue.shift();
          if (queue.length === 0) this._sessionQueues.delete(queueKey);
          continue;
        }

        const spec = task.queuedDispatch;
        const provider = this.providers.get(spec.engine);

        // Refresh active non-queued blocking tasks on this session before checking emptiness.
        const matching = this._findMatchingActiveTasks({
          engine: spec.engine,
          sessionId: spec.sessionId,
          targetAgent: spec.targetKind === "registered" ? spec.targetAgent : "",
        }).filter((t) => t.status !== "queued" && t.taskId !== nextTaskId);
        for (const blocker of matching) {
          await this._refreshTask(blocker.taskId).catch(() => {});
        }
        const remainingBlockers = this._findMatchingActiveTasks({
          engine: spec.engine,
          sessionId: spec.sessionId,
          targetAgent: spec.targetKind === "registered" ? spec.targetAgent : "",
        }).filter((t) => t.status !== "queued" && t.taskId !== nextTaskId);

        if (remainingBlockers.length > 0) {
          return false;
        }
        if (spec.useAcp && spec.sessionId && this.acpManager?.isSessionBusy?.(spec.sessionId)) {
          return false;
        }
        if (spec.sessionId && typeof provider?.getSessionStatus === "function") {
          const extState = await provider.getSessionStatus(spec.sessionId).catch(() => null);
          if (extState?.busy) {
            return false;
          }
        }

        // Session is now idle: pop FIFO item and dispatch immediately!
        queue.shift();
        if (queue.length === 0) this._sessionQueues.delete(queueKey);

        const freshBaseline =
          !spec.useAcp && typeof provider?.captureBaseline === "function" && spec.sessionId
            ? provider.captureBaseline(spec.sessionId)
            : null;
        task = this.store.updateTask(nextTaskId, {
          status: "working",
          statusMessage: `Dispatched from queue to ${spec.engine}`,
          ...(freshBaseline && typeof freshBaseline === "object" ? freshBaseline : {}),
        });

        try {
          const queuedSessCtx =
            spec.sessionId && typeof provider?.resolveSessionContext === "function"
              ? provider.resolveSessionContext(spec.sessionId)
              : null;
          if (spec.useAcp) {
            task =
              (await this.acpManager.startTask({
                task,
                engine: spec.engine,
                prompt: spec.prompt,
                cwd: spec.cwd,
                sessionId: spec.sessionId,
                modeId: spec.mode || "",
                model: spec.model || "",
                effort: spec.effort || "",
                policyMode: spec.profile && spec.profile !== "acp" ? spec.profile : "default",
                ...(queuedSessCtx?.bin ? { executableOverride: queuedSessCtx.bin } : {}),
                ...(queuedSessCtx?.env ? { env: queuedSessCtx.env } : {}),
              })) || task;
          } else {
            const pushRes = await this.pushTask(provider, task, {
              targetId: spec.sessionId,
              title: spec.title || `Task ${task.taskId}`,
              message:
                spec.targetKind === "registered" || spec.fromAgent || spec.replyTo
                  ? `${formatTaskDeliveryHeader(task.taskId, spec.sender, spec.replyTo)}\n${spec.prompt}`
                  : spec.prompt,
              cwd: spec.cwd,
              model: spec.model || "",
              effort: spec.effort || "",
              asUser: spec.asUser !== false,
              headless: Boolean(spec.headless),
              ...(queuedSessCtx?.bin ? { bin: queuedSessCtx.bin } : {}),
              ...(queuedSessCtx?.env ? { env: queuedSessCtx.env } : {}),
              taskId: task.taskId,
              store: this.store,
            });
            task = this.store.getTask(task.taskId) || task;
            if (pushRes?.sessionId || spec.sessionId) {
              this._recordSessionIndex({
                engine: spec.engine,
                sessionId: pushRes?.sessionId || spec.sessionId,
                cwd: spec.cwd,
                title: spec.title,
              });
            }
          }
          this.emitChange({
            type: "session_dispatched",
            engine: task.engine,
            sessionId: task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`,
            taskId: task.taskId,
            delivery: "push",
            fromQueue: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err || "");
          this.store.updateTask(nextTaskId, {
            status: "failed",
            statusMessage: msg || "Queued delivery failed",
            pid: null,
            error: { code: -32000, message: msg || "Queued delivery failed" },
          });
          // Continue loop so next queued task is not stranded by an isolated error if session is idle.
          continue;
        }
        return true;
      }
    } finally {
      this._drainingKeys.delete(queueKey);
    }
    return false;
  }

  _withPiggyback(payload, fromAgent, skipPiggyback = false) {
    if (!fromAgent) return payload;
    this.store.touchAgent(fromAgent);
    if (skipPiggyback) return payload;
    const inbox = this.store.getUnreadSummary(fromAgent);
    if (!inbox) return payload;
    return { ...payload, inboxPiggyback: inbox };
  }

  probeEngines({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._probeCache.value && now - this._probeCache.at < 5000) {
      return this._probeCache.value;
    }
    const out = [];
    for (const provider of this.providers.values()) {
      const raw = provider.probe();
      if (raw && (raw.issue !== undefined || raw.nextStep !== undefined)) {
        out.push(
          enrichProbeWithAcp(
            applyAvailabilityToProbe(raw, {
              issue: raw.issue ?? null,
              nextStep: raw.nextStep ?? "",
            }),
            { home: this.homeDir, env: this.env }
          )
        );
      } else if (raw) {
        const binName =
          raw.engine === "antigravity"
            ? ["agy"]
            : raw.engine === "workbuddy"
            ? ["codebuddy", "cbc", "workbuddy"]
            : raw.engine === "qwen-code"
            ? ["qwen", "qwen-code"]
            : [raw.engine];
        const onPath =
          typeof raw.onPath === "boolean"
            ? raw.onPath
            : raw.executable
            ? Boolean(findExecutableOnPath(binName, { env: this.env }))
            : true;
        const availability = evaluateEngineAvailability(raw, {
          onPath,
          cliEntry: raw.executable || "",
          home: this.homeDir,
          env: this.env,
          skipLiveAuthCommand: true,
        });
        out.push(enrichProbeWithAcp(applyAvailabilityToProbe(raw, availability), { home: this.homeDir, env: this.env }));
      }
    }
    this._probeCache = { at: now, value: out };
    return out;
  }

  pickAutoEngine() {
    const probes = this.probeEngines();
    const ready = probes.find((p) => p.available);
    return ready ? ready.engine : "";
  }

  async listAgents({ from_agent, engine, project, include_sessions = true, limit = 12 } = {}, { caller = null } = {}) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const refreshJobs = [];
    for (const provider of this.providers.values()) {
      if (typeof provider.refreshProbe === "function") {
        refreshJobs.push(provider.refreshProbe().catch(() => {}));
      }
    }
    if (refreshJobs.length > 0) {
      await Promise.all(refreshJobs);
    }

    const baseEngines = this.probeEngines({ force: refreshJobs.length > 0 });
    const quotaMap = this.quotaService
      ? await this.quotaService.getCompactQuotaMap({ maxWaitMs: this.quotaWaitMs, probes: baseEngines }).catch(() => new Map())
      : new Map();
    const engines = baseEngines.map((p) => {
      const q = quotaMap.get(p.engine) || {
        status: p.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
        updatedAt: "",
        tiers: [],
        providers: [],
        observed: { sessionCount: 0 },
      };
      return { ...p, quota: q };
    });
    const probeMap = new Map(engines.map((p) => [p.engine, p]));
    const filterEngine = engine ? normalizeEngineName(engine) : "";
    const registered = this.store.listRegistered({ engine: filterEngine || undefined });
    const maxLimit = Math.max(1, Math.min(Number(limit) || 12, 50));

    let discoveredSessions = [];
    if (include_sessions) {
      const wantEngine = (name) => !filterEngine || filterEngine === name;
      const pushMetaFor = (eng) => {
        const p = probeMap.get(eng);
        return {
          supportsPush: Boolean(p?.supportsPush && p?.available),
          foregroundPush: Boolean(p?.foregroundPush),
          queueSupported: Boolean(p?.queueSupported),
          transport: p?.transport || "none",
        };
      };
      const mapUiStatus = (st) => (st === "running" ? "busy" : st === "waiting" ? "waiting" : "idle");
      const mapScannedSession = (s) => {
        const meta = pushMetaFor(s.engine);
        const p = probeMap.get(s.engine);
        const inboxEngineOverride =
          s.engine === "zcode" || s.engine === "claude"
            ? s.inboxArmed
              ? {
                  inboxArmed: true,
                  supportsPush: true,
                  foregroundPush: true,
                  queueSupported: true,
                  transport: `${s.engine}_inbox`,
                }
              : {
                  inboxArmed: false,
                  foregroundPush: Boolean(p?.windowDetected),
                  queueSupported: false,
                  transport: p?.cliReady || p?.bundledBin ? `${s.engine}_cli` : p?.windowDetected ? "cua_ui" : "inbox",
                }
            : {};
        return {
          id: s.id || `${s.engine}:${s.sessionId}`,
          agentId: formatShortAgentId(s.engine, s.sessionId),
          sessionId: s.sessionId,
          engine: s.engine,
          ...(s.title ? { title: s.title } : {}),
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(s.hostId ? { hostId: s.hostId } : {}),
          ...(s.hostLabel ? { hostLabel: s.hostLabel } : {}),
          status: mapUiStatus(s.status),
          ...meta,
          ...inboxEngineOverride,
          updatedAt: s.updatedAt || new Date(s.mtimeMs || 0).toISOString(),
          preview: String(s.preview || "").slice(0, 140),
        };
      };

      const collected = [];
      if (wantEngine("antigravity")) {
        const ag = this.providers.get("antigravity");
        if (ag?.listSessions) {
          const agSessions = ag.listSessions({ limit: maxLimit });
          const meta = pushMetaFor("antigravity");
          for (const item of agSessions) {
            collected.push({
              id: item.id || `antigravity:${item.sessionId}`,
              ...meta,
              ...item,
            });
          }
        } else {
          collected.push(...scanAntigravitySessions(this.homeDir).map(mapScannedSession));
        }
      }

      const scannerByEngine = [
        ["codex", scanCodexSessions],
        ["claude", scanClaudeSessions],
        ["dsh", scanDshSessions],
        ["opencode", scanOpenCodeSessions],
        ["pi", scanPiSessions],
        ["zcode", scanZCodeSessions],
        ["workbuddy", scanWorkBuddySessions],
        ["gemini", scanGeminiSessions],
        ["accio", scanAccioSessions],
        ["factory-droid", scanFactorySessions],
        ["hermes", scanHermesSessions],
        ["openclaw", scanOpenClawSessions],
        ["moonclaw", scanMoonClawSessions],
        ["qoder", scanQoderSessions],
        ["copaw", scanCoPawSessions],
      ];
      for (const [engName, scanner] of scannerByEngine) {
        if (!wantEngine(engName)) continue;
        const provider = this.providers.get(engName);
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        } else if (provider) {
          collected.push(...scanner(this.homeDir, "", { env: this.env }).map(mapScannedSession));
        }
      }

      const coveredEngines = new Set(["antigravity", ...scannerByEngine.map(([eng]) => eng)]);
      for (const [engName, provider] of this.providers.entries()) {
        if (coveredEngines.has(engName) || !wantEngine(engName)) continue;
        if (typeof provider?.listSessions === "function") {
          const customSessions = provider.listSessions({ limit: maxLimit }) || [];
          const meta = pushMetaFor(engName);
          for (const item of customSessions) {
            collected.push({
              id: item.id || `${engName}:${item.sessionId}`,
              ...meta,
              ...item,
              ...(item.cwd && !item.projectName ? { projectName: path.basename(item.cwd) } : {}),
            });
          }
        }
      }

      const seenIds = new Set(collected.map((item) => item?.id).filter(Boolean));
      const acpSessions = this.acpManager.listKnownSessions({ engine: filterEngine });
      const acpById = new Map(acpSessions.filter((s) => s?.id).map((s) => [s.id, s]));
      for (const acpSess of acpSessions) {
        if (!wantEngine(acpSess.engine)) continue;
        if (!seenIds.has(acpSess.id)) {
          seenIds.add(acpSess.id);
          collected.push({
            agentId: formatShortAgentId(acpSess.engine, acpSess.sessionId),
            ...acpSess,
          });
        }
      }

      const activeTasksBySession = new Map();
      for (const t of this.store.listTasks({ limit: 200 })) {
        if (!t?.sessionId || TERMINAL_TASK_STATUSES.has(t.status)) continue;
        const sKey = `${normalizeEngineName(t.engine)}:${t.sessionId}`;
        const bucket = activeTasksBySession.get(sKey) || { waitingTask: null, workingTask: null, queuedCount: 0 };
        if (t.status === "input_required" && !bucket.waitingTask) bucket.waitingTask = t;
        else if (t.status === "working" && !bucket.workingTask) bucket.workingTask = t;
        else if (t.status === "queued") bucket.queuedCount += 1;
        activeTasksBySession.set(sKey, bucket);
      }
      for (const item of collected) {
        if (!item?.id) continue;
        const acpLive = acpById.get(item.id);
        const taskInfo = activeTasksBySession.get(item.id);
        if (taskInfo?.waitingTask) {
          item.status = "waiting";
          item.uiStatus = formatTaskUiStatus(taskInfo.waitingTask);
          item.waitingApproval = item.uiStatus === "waiting_approval";
          item.activeTaskId = taskInfo.waitingTask.taskId;
        } else if (acpLive?.status === "waiting") {
          item.status = "waiting";
          item.uiStatus = "waiting_approval";
          item.waitingApproval = true;
        } else if (taskInfo?.workingTask) {
          if (item.status !== "waiting") {
            item.status = "busy";
            item.uiStatus = "busy";
          }
          item.activeTaskId = taskInfo.workingTask.taskId;
        } else if (acpLive?.status === "running" || acpLive?.status === "busy") {
          if (item.status !== "waiting") {
            item.status = "busy";
            item.uiStatus = "busy";
          }
        } else if (item.status === "waiting") {
          item.uiStatus = "waiting";
        }
        if (taskInfo?.queuedCount > 0) {
          item.queuedCount = taskInfo.queuedCount;
        }
      }

      const cleanProj = String(project || "").trim();
      const filteredCollected = cleanProj
        ? (() => {
            const targetKey = normalizeProjectPathKey(cleanProj);
            const lowerProj = cleanProj.toLowerCase();
            return collected.filter((s) => {
              if (s.cwd && normalizeProjectPathKey(s.cwd) === targetKey) return true;
              const bn = s.projectName || (s.cwd ? path.basename(s.cwd) : "");
              return Boolean(bn && bn.toLowerCase() === lowerProj);
            });
          })()
        : collected;

      const totalSessions = filteredCollected.length;
      discoveredSessions = filteredCollected
        .sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0))
        .slice(0, maxLimit);
      for (const s of collected) {
        if (s?.sessionId && s?.engine) {
          this._recordSessionIndex({
            engine: s.engine,
            sessionId: s.sessionId,
            cwd: s.cwd || "",
            title: s.title || "",
            updatedAt: s.updatedAt || "",
          });
        }
      }

      const projects = discoverAgentProjects({
        homeDir: this.homeDir,
        env: this.env,
        allowedRoots: this.getAllowedRoots(),
        sessions: discoveredSessions,
        registryDir: this.store.baseDir,
      });
      const taskCap = Math.min(maxLimit, 20);
      const allRecentTasks = this.store.listTasks({ limit: 500 });
      const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
        taskId: t.taskId,
        status: t.status,
        engine: t.engine,
        targetAgent: t.targetAgent || undefined,
        sessionId: t.sessionId || undefined,
        title: t.title || undefined,
        transport: t.transport || undefined,
        foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
        lastUpdatedAt: t.lastUpdatedAt,
      }));

      return this._withPiggyback(
        {
          ok: true,
          engines,
          projects,
          registered,
          discoveredSessions,
          totalSessions,
          sessionsTruncated: totalSessions > discoveredSessions.length,
          recentTasks,
          totalTasks: allRecentTasks.length,
          tasksTruncated: allRecentTasks.length > recentTasks.length,
        },
        resolvedFromAgent
      );
    }

    const projects = discoverAgentProjects({
      homeDir: this.homeDir,
      env: this.env,
      allowedRoots: this.getAllowedRoots(),
      sessions: discoveredSessions,
      registryDir: this.store.baseDir,
    });
    const taskCap = Math.min(maxLimit, 20);
    const allRecentTasks = this.store.listTasks({ limit: 500 });
    const recentTasks = allRecentTasks.slice(0, taskCap).map((t) => ({
      taskId: t.taskId,
      status: t.status,
      engine: t.engine,
      targetAgent: t.targetAgent || undefined,
      sessionId: t.sessionId || undefined,
      title: t.title || undefined,
      transport: t.transport || undefined,
      foregroundVisible: typeof t.foregroundVisible === "boolean" ? t.foregroundVisible : undefined,
      lastUpdatedAt: t.lastUpdatedAt,
    }));

    return this._withPiggyback(
      {
        ok: true,
        engines,
        projects,
        registered,
        discoveredSessions,
        totalSessions: discoveredSessions.length,
        sessionsTruncated: false,
        recentTasks,
        totalTasks: allRecentTasks.length,
        tasksTruncated: allRecentTasks.length > recentTasks.length,
      },
      resolvedFromAgent
    );
  }

  async registerAgent(
    {
      agent_id,
      aliases,
      engine,
      role,
      workspace,
      delivery_mode,
      target_id,
      status,
      ttl_seconds,
      from_agent,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    let resolvedWorkspace = "";
    if (workspace) {
      resolvedWorkspace = await this.resolveAllowedCwd(workspace);
    }
    let normalizedEngine = engine ? normalizeEngineName(engine) : "";
    let cleanTargetId = String(target_id || "").trim();
    const parsedTargetRef = cleanTargetId ? parseEngineSessionTarget(cleanTargetId) : null;
    if (parsedTargetRef) {
      if (!normalizedEngine) normalizedEngine = parsedTargetRef.engine;
      cleanTargetId = parsedTargetRef.sessionId;
    }
    if (cleanTargetId && normalizedEngine && normalizedEngine !== "custom" && !isCanonicalCandidateSessionId(normalizedEngine, cleanTargetId)) {
      const res = this._resolveSessionCandidate({ engine: normalizedEngine, rawId: cleanTargetId });
      if (res.status === "ambiguous") {
        this._throwAmbiguousSessionError(target_id, res.matches, normalizedEngine);
      }
      if (res.status === "resolved") {
        cleanTargetId = res.match.sessionId;
      } else if (isShortOrInvalidSessionId(normalizedEngine, cleanTargetId)) {
        this._throwSessionNotFoundError(target_id, normalizedEngine);
      }
    }
    const inferredDelivery =
      delivery_mode ||
      (normalizedEngine === "antigravity" || (cleanTargetId && isUuid(cleanTargetId)) ? "push" : "inbox");

    const record = this.store.registerAgent({
      agentId: agent_id,
      aliases,
      engine: normalizedEngine || (inferredDelivery === "push" && isUuid(cleanTargetId) ? "antigravity" : "custom"),
      role,
      workspace: resolvedWorkspace,
      deliveryMode: inferredDelivery,
      targetId: cleanTargetId,
      status,
      ttlSeconds: ttl_seconds,
      implicit: false,
    });
    if (record.targetId && record.engine && record.engine !== "custom") {
      this._recordSessionIndex({
        engine: record.engine,
        sessionId: record.targetId,
        cwd: record.workspace,
        title: record.agentId,
        updatedAt: record.lastSeenAt,
      });
    }

    await this.audit({
      tool: "agent_register",
      agentId: record.agentId,
      engine: record.engine,
      deliveryMode: record.deliveryMode,
    });

    const effectiveCaller = resolvedFromAgent || record.agentId;
    return this._withPiggyback(
      {
        ok: true,
        agent: {
          ...record,
          supportsPush:
            record.deliveryMode === "push" && Boolean(record.targetId || record.engine === "antigravity"),
        },
      },
      effectiveCaller
    );
  }

  async pushTask(provider, task, params) {
    const preBaseline =
      typeof provider?.captureBaseline === "function" && params?.targetId
        ? provider.captureBaseline(params.targetId)
        : null;
    try {
      const pushRes = await provider.pushMessage(params);
      if (task?.taskId) {
        const patch = {};
        const baseline =
          pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
            ? pushRes.baseline
            : preBaseline;
        if (baseline && typeof baseline === "object") {
          Object.assign(patch, baseline);
        }
        if (pushRes?.pid) {
          patch.pid = pushRes.pid;
          patch.remoteStopSupported = true;
        } else if (typeof pushRes?.remoteStopSupported === "boolean") {
          patch.remoteStopSupported = pushRes.remoteStopSupported;
        }
        if (pushRes?.transport) {
          patch.transport = pushRes.transport;
        }
        if (typeof pushRes?.foregroundVisible === "boolean") {
          patch.foregroundVisible = pushRes.foregroundVisible;
        }
        if (typeof pushRes?.remoteStopSupported === "boolean") {
          patch.remoteStopSupported = pushRes.remoteStopSupported;
        }
        if (pushRes?.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: pushRes.sessionId,
            cwd: params?.cwd || task.cwd,
            title: params?.title || task.title,
          });
        }
        if (Object.keys(patch).length > 0) {
          this.store.updateTask(task.taskId, patch);
        }
      }
      return pushRes;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      this.store.updateTask(task.taskId, {
        status: "failed",
        statusMessage: msg || "Provider delivery failed",
        pid: null,
      });
      if (err && typeof err === "object" && (err.issue || err.nextStep)) {
        throw err;
      }
      throw new Error(`Provider delivery failed for task ${task.taskId}.`);
    }
  }

  async manageProject(
    {
      action = "list",
      project = "",
      name = "",
      path: explicitPath = "",
      cwd = "",
      parent_dir = "",
      git_init,
      engines,
      engine = "",
      query = "",
      limit = 30,
      from_agent = "",
    } = {},
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent }, caller);
    const mode = String(action || "list").trim().toLowerCase();

    if (mode === "list") {
      const agentsRes = await this.listAgents(
        {
          from_agent,
          engine: engine || undefined,
          include_sessions: true,
          limit: 50,
        },
        { caller }
      );
      let projects = Array.isArray(agentsRes?.projects) ? agentsRes.projects : [];
      const cleanEngine = engine ? normalizeEngineName(engine) : "";
      if (cleanEngine) {
        projects = projects.filter((p) => Array.isArray(p.engines) && p.engines.includes(cleanEngine));
      }
      const cleanQuery = String(query || project || name || "").trim().toLowerCase();
      if (cleanQuery) {
        projects = projects.filter(
          (p) =>
            String(p.name || "").toLowerCase().includes(cleanQuery) ||
            String(p.path || "").toLowerCase().includes(cleanQuery)
        );
      }
      const capped = projects.slice(0, Math.max(1, Math.min(Number(limit) || 30, 100)));
      return this._withPiggyback(
        {
          ok: true,
          action: "list",
          count: capped.length,
          totalCount: projects.length,
          truncated: projects.length > capped.length,
          projects: capped,
        },
        resolvedFromAgent
      );
    }

    if (mode !== "create" && mode !== "register") {
      throw new Error(`Unsupported agent_project action '${action}'. Use 'list', 'create', or 'register'.`);
    }

    const result = await createOrRegisterAgentProject({
      action: mode,
      project,
      name,
      path: explicitPath,
      cwd,
      parent_dir,
      git_init,
      engines,
      homeDir: this.homeDir,
      allowedRoots: this.getAllowedRoots(),
      defaultCwd: this.defaultCwd,
      resolveAllowedCwd: this.resolveAllowedCwd,
      registryDir: this.store.baseDir,
      providers: this.providers,
    });

    await this.audit({
      tool: "agent_project",
      action: mode,
      project: result.project?.name,
      path: result.project?.path,
      registeredCount: result.registeredEngines?.length || 0,
    });
    this.emitChange({
      type: "projects_updated",
      action: mode,
      path: result.project?.path || "",
    });
    return this._withPiggyback(result, resolvedFromAgent);
  }

  async dispatchTask(
    {
      target = "",
      engine = "",
      prompt,
      project = "",
      cwd,
      create_project = false,
      git_init = true,
      new_session = false,
      interrupt = false,
      title = "",
      model = "",
      effort = "",
      profile = "",
      preset = "",
      mode = "",
      as_user = true,
      headless = false,
      wait_seconds = 0,
      from_agent = "",
      from_session = "",
      reply_to = "",
      ttl_seconds,
      _committeeSubtask = false,
    },
    { caller = null } = {}
  ) {
    if (!String(prompt || "").trim()) {
      throw new Error("prompt is required.");
    }
    const parsedSlash = parseSlashPresetCommand(prompt);
    const activePresetId = normalizeWorkflowPresetId(preset || parsedSlash.presetId);
    const activePresetMeta = activePresetId ? WORKFLOW_PRESETS[activePresetId] : null;
    if (activePresetMeta) {
      const directive = buildWorkflowPresetInstruction({
        presets: [activePresetId],
        profileArg: parsedSlash.profileArg,
        forwardedSkills: parsedSlash.forwardedSkills,
      });
      const bodyText = parsedSlash.matched ? parsedSlash.remainingPrompt : String(prompt || "").trim();
      prompt = [directive, bodyText].filter(Boolean).join("\n\n");
      if (!title) {
        const shortTopic = (bodyText || activePresetMeta.slash).replace(/\s+/g, " ").slice(0, 60);
        title = `${activePresetMeta.titlePrefix} ${shortTopic}`.trim();
      }
      if (activePresetMeta.prefersNewSession && !new_session && !String(target || "").includes(":")) {
        new_session = true;
      }
    }
    const { resolvedFromAgent, resolvedFromSession, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    let projectTarget = null;
    try {
      projectTarget = await resolveProjectTarget({
        project,
        cwd,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
      });
    } catch (err) {
      if (!create_project || (!String(project || "").trim() && !String(cwd || "").trim())) {
        throw err;
      }
      const createdProj = await createOrRegisterAgentProject({
        action: "create",
        project,
        name: project,
        path: !project && cwd ? cwd : "",
        cwd,
        git_init,
        homeDir: this.homeDir,
        allowedRoots: this.getAllowedRoots(),
        defaultCwd: this.defaultCwd,
        resolveAllowedCwd: this.resolveAllowedCwd,
        registryDir: this.store.baseDir,
        providers: this.providers,
      });
      this.emitChange({ type: "projects_updated", action: "create", path: createdProj.project.path });
      projectTarget = {
        cwd: createdProj.project.path,
        projectName: createdProj.project.name,
        git: null,
        matchedBy: "created",
      };
    }
    const resolvedCwd = projectTarget.cwd;
    const ttlMs = ttl_seconds ? Math.max(60, Number(ttl_seconds)) * 1000 : DEFAULT_TASK_TTL_MS;
    let rawTargetInput = String(target || "").trim();
    let rawEngineInput = String(engine || "").trim();
    let forceAcp = String(profile || "").trim().toLowerCase() === "acp";
    if (/^acp:/i.test(rawEngineInput)) {
      forceAcp = true;
      rawEngineInput = rawEngineInput.slice(4).trim();
    }
    if (!forceAcp && /^acp:/i.test(rawTargetInput)) {
      const maybeEng = normalizeEngineName(rawTargetInput.slice(4));
      if (ENGINE_NAMES.has(maybeEng)) {
        forceAcp = true;
        rawTargetInput = maybeEng;
      }
    }
    const cleanTarget = rawTargetInput;
    const cleanEngine = rawEngineInput ? normalizeEngineName(rawEngineInput) : "";
    const normalizedTargetEngine = cleanTarget ? normalizeEngineName(cleanTarget) : "";

    const forceNewSession = Boolean(new_session);
    const resolvedSpec = this._resolveTargetSpec({ cleanTarget, cleanEngine, forceNewSession });
    const registeredTarget = resolvedSpec.kind === "registered" ? resolvedSpec.registeredTarget : null;
    if (registeredTarget?.workspace) await this.resolveAllowedCwd(registeredTarget.workspace);
    const strictProjectWindow = Boolean(String(project || "").trim() || String(cwd || "").trim() || registeredTarget?.workspace);

    let chosenEngine = "";
    let task = null;
    let delivery = "direct";
    let transport = "";
    let foregroundVisible;
    let queued = false;
    let queuePosition = 0;
    let queueKey = "";
    let blockingTaskId = "";
    let interruptedTaskIds = [];

    const checkBusyAndQueueOrPreempt = async ({
      targetKind,
      targetAgentName,
      targetEngine,
      targetSessionId,
      provider,
      probe,
      useAcp = false,
      effectiveCwd,
      taskTitle,
      dispatchMessage,
    }) => {
      const qKey = buildSessionQueueKey(targetEngine, targetSessionId, targetSessionId ? "" : targetAgentName);
      if (!qKey) return { handled: false, qKey: "" };
      queueKey = qKey;

      let existingTasks = this._findMatchingActiveTasks({
        engine: targetEngine,
        sessionId: targetSessionId,
        targetAgent: targetKind === "registered" ? targetAgentName : "",
      });
      for (const active of existingTasks) {
        if (active.status !== "queued") {
          await this._refreshTask(active.taskId).catch(() => {});
        }
      }
      existingTasks = this._findMatchingActiveTasks({
        engine: targetEngine,
        sessionId: targetSessionId,
        targetAgent: targetKind === "registered" ? targetAgentName : "",
      });

      const nativeQueue = this._isNativeQueueEligible({
        engine: targetEngine,
        sessionId: targetSessionId,
        probe,
        headless: Boolean(headless),
        activeTasks: existingTasks,
      });

      let isBusy = existingTasks.length > 0 || Boolean(useAcp && targetSessionId && this.acpManager?.isSessionBusy?.(targetSessionId));
      let extBusy = false;
      if (!isBusy && !nativeQueue && targetSessionId && typeof provider?.getSessionStatus === "function") {
        const ext = await provider.getSessionStatus(targetSessionId).catch(() => null);
        if (ext?.busy) {
          isBusy = true;
          extBusy = true;
        }
      }

      if (interrupt) {
        if (existingTasks.length > 0) {
          const toPreempt = existingTasks.filter((t) => t.status !== "queued");
          if (toPreempt.length > 0) {
            interruptedTaskIds = await this._cancelTasksList(
              toPreempt,
              provider,
              "Interrupted by newer task (interrupt=true)"
            );
          }
        }
        if ((extBusy || (nativeQueue && existingTasks.length === 0)) && targetSessionId && provider?.cancel) {
          await provider
            .cancel(
              { engine: targetEngine, sessionId: targetSessionId, transport: probe?.transport || "" },
              "Interrupted by newer task (interrupt=true)"
            )
            .catch(() => {});
        }
        return { handled: false, qKey };
      }

      if (nativeQueue) {
        return { handled: false, qKey };
      }

      if (!isBusy) {
        return { handled: false, qKey };
      }

      const activeBlocker =
        existingTasks.find((t) => t.status === "working" || t.status === "input_required") ||
        existingTasks[0] ||
        null;
      blockingTaskId = activeBlocker?.taskId || "";
      const qList = this._sessionQueues.get(qKey) || [];
      task = this.store.createTask({
        engine: targetEngine,
        targetAgent: targetAgentName,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        sessionId: targetSessionId,
        title: taskTitle,
        prompt,
        cwd: effectiveCwd,
        status: "queued",
        statusMessage: blockingTaskId
          ? `Queued behind ${blockingTaskId} until ${targetEngine} session is idle`
          : `Queued waiting for ${targetEngine} session to become idle`,
        ttlMs,
        remoteStopSupported: useAcp ? true : targetEngine !== "antigravity",
        queuedDispatch: {
          queueKey: qKey,
          targetKind,
          targetAgent: targetAgentName,
          engine: targetEngine,
          sessionId: targetSessionId,
          prompt,
          message: dispatchMessage,
          cwd: effectiveCwd,
          title: taskTitle,
          model,
          effort,
          profile,
          mode,
          asUser: as_user !== false,
          headless: Boolean(headless),
          useAcp: Boolean(useAcp),
          sender: resolvedSender,
          replyTo: resolvedReplyTo,
          fromAgent: resolvedFromAgent,
          ttlMs,
          blockingTaskId,
        },
      });
      qList.push(task.taskId);
      this._sessionQueues.set(qKey, qList);
      this._ensureMonitorTimer();
      delivery = "queue";
      transport = useAcp ? "acp" : probe?.transport || "";
      foregroundVisible = useAcp ? false : probe?.foregroundPush;
      queued = true;
      queuePosition = qList.length;
      if (targetKind === "registered") {
        this._syncRegisteredAgentStatus(targetAgentName);
      }
      return { handled: true, qKey };
    };

    if (registeredTarget) {
      const regEngine = normalizeEngineName(registeredTarget.engine);
      const regProvider = this.providers.get(regEngine);
      if (typeof regProvider?.refreshProbe === "function") {
        await regProvider.refreshProbe().catch(() => {});
      }
      const regProbe = regProvider?.probe();
      const canPushProvider = registeredTarget.deliveryMode === "push" && Boolean(regProbe?.available);
      const effectiveTargetId = resolvedSpec.resolvedTargetId || registeredTarget.targetId || "";

      if (canPushProvider && (effectiveTargetId || regProbe?.windowDetected)) {
        const provider = regProvider;
        chosenEngine = regEngine;
        const regCwd = registeredTarget.workspace || resolvedCwd;
        const regTitle = title || `Task for ${registeredTarget.agentId}`;
        if (effectiveTargetId) {
          this._recordSessionIndex({
            engine: chosenEngine,
            sessionId: effectiveTargetId,
            cwd: regCwd,
            title: regTitle,
          });
        }
        const gate = await checkBusyAndQueueOrPreempt({
          targetKind: "registered",
          targetAgentName: registeredTarget.agentId,
          targetEngine: chosenEngine,
          targetSessionId: effectiveTargetId,
          provider,
          probe: regProbe,
          useAcp: false,
          effectiveCwd: regCwd,
          taskTitle: regTitle,
          dispatchMessage: prompt,
        });
        if (!gate.handled) {
          task = this.store.createTask({
            engine: chosenEngine,
            targetAgent: registeredTarget.agentId,
            fromAgent: resolvedFromAgent,
            fromSession: resolvedFromSession,
            replyTo: resolvedReplyTo,
            sessionId: effectiveTargetId,
            title: regTitle,
            prompt,
            cwd: regCwd,
            ttlMs,
            remoteStopSupported: chosenEngine !== "antigravity",
          });
          if (interruptedTaskIds.length > 0) {
            task = this.store.updateTask(task.taskId, { interruptedTaskIds }) || task;
          }
          const pushRes = await this.pushTask(provider, task, {
            targetId: effectiveTargetId,
            title: title || `Task ${task.taskId}`,
            message: `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
            cwd: regCwd,
            model,
            effort,
            profile,
            asUser: as_user !== false,
            headless: Boolean(headless),
            taskId: task.taskId,
            store: this.store,
          });
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          task = this.store.getTask(task.taskId) || task;
          this.store.setAgentStatus(registeredTarget.agentId, "busy");
          delivery = "push";
        }
      } else if (canPushProvider && !effectiveTargetId) {
        chosenEngine = regEngine;
      } else {
        chosenEngine = regEngine || "custom";
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          title: title || `Task for ${registeredTarget.agentId}`,
          prompt,
          cwd: registeredTarget.workspace || resolvedCwd,
          status: "working",
          statusMessage: `Queued in inbox for ${registeredTarget.agentId}`,
          ttlMs,
          remoteStopSupported: false,
        });
        this.store.enqueueMessage({
          toAgent: registeredTarget.agentId,
          fromAgent: resolvedFromAgent || "orchestrator",
          title: title || `Task ${task.taskId}`,
          content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
          taskId: task.taskId,
          delivery: "inbox",
        });
        this.store.setAgentStatus(registeredTarget.agentId, "busy");
        delivery = "inbox";
      }
    } else if (resolvedSpec.kind === "session") {
      const sessionSpec = { engine: resolvedSpec.engine, sessionId: resolvedSpec.sessionId };
      const provider = this.providers.get(sessionSpec.engine);
      if (typeof provider?.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const latestProbe = provider?.probe();
      const acpInfo = detectAcpAgent(sessionSpec.engine, { home: this.homeDir, env: this.env });
      const acpCapable = Boolean(
        acpInfo.acpSupported ||
          this.acpManager.hasSession(sessionSpec.sessionId) ||
          this.acpManager.hasCustomClientFactory
      );
      const useAcpSession = Boolean(
        !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (forceAcp ||
            latestProbe?.transport === "acp" ||
            this.acpManager.hasSession(sessionSpec.sessionId) ||
            (resolvedFromAgent === "web-ui" &&
              sessionSpec.engine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush))
      );

      if (!useAcpSession && (!provider || !latestProbe?.available || typeof provider.pushMessage !== "function")) {
        const availability = latestProbe
          ? latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true })
          : evaluateEngineAvailability({ engine: sessionSpec.engine, installed: false, available: false });
        throw createStructuredError(
          `Engine '${sessionSpec.engine}' is unavailable for session push (${sessionSpec.sessionId})${
            latestProbe?.detail ? `: ${latestProbe.detail}` : ""
          }.`,
          {
            engine: sessionSpec.engine,
            issue: availability.issue || "not_running",
            nextStep: availability.nextStep || "",
          }
        );
      }
      chosenEngine = sessionSpec.engine;
      const sessCtx =
        typeof provider?.resolveSessionContext === "function"
          ? provider.resolveSessionContext(sessionSpec.sessionId)
          : null;
      const effectiveSessionCwd =
        (!strictProjectWindow &&
          (sessCtx?.cwd ||
            (typeof provider?.resolveSessionCwd === "function"
              ? provider.resolveSessionCwd(sessionSpec.sessionId)
              : ""))) ||
        resolvedCwd;
      this._recordSessionIndex({
        engine: chosenEngine,
        sessionId: sessionSpec.sessionId,
        cwd: effectiveSessionCwd,
        title: title || "Follow-up task",
      });
      const shortAgent = formatShortAgentId(chosenEngine, sessionSpec.sessionId);
      const gate = await checkBusyAndQueueOrPreempt({
        targetKind: "session",
        targetAgentName: shortAgent,
        targetEngine: chosenEngine,
        targetSessionId: sessionSpec.sessionId,
        provider,
        probe: latestProbe,
        useAcp: useAcpSession,
        effectiveCwd: effectiveSessionCwd,
        taskTitle: title || "Follow-up task",
        dispatchMessage: prompt,
      });
      if (!gate.handled) {
        task = this.store.createTask({
          engine: chosenEngine,
          targetAgent: shortAgent,
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: sessionSpec.sessionId,
          title: title || "Follow-up task",
          prompt,
          cwd: effectiveSessionCwd,
          ttlMs,
          remoteStopSupported: useAcpSession ? true : chosenEngine !== "antigravity",
        });
        if (interruptedTaskIds.length > 0) {
          task = this.store.updateTask(task.taskId, { interruptedTaskIds }) || task;
        }
        if (useAcpSession) {
          task =
            (await this.acpManager.startTask({
              task,
              engine: chosenEngine,
              prompt,
              cwd: effectiveSessionCwd,
              sessionId: sessionSpec.sessionId,
              modeId: mode || "",
              model,
              effort,
              policyMode: profile && profile !== "acp" ? profile : "default",
              ...(sessCtx?.bin ? { executableOverride: sessCtx.bin } : {}),
              ...(sessCtx?.env ? { env: sessCtx.env } : {}),
            })) || task;
          transport = "acp";
          foregroundVisible = false;
          delivery = "push";
        } else {
          const pushRes = await this.pushTask(provider, task, {
            targetId: sessionSpec.sessionId,
            title: title || `Task ${task.taskId}`,
            message: `${formatTaskDeliveryHeader(task.taskId, resolvedSender, resolvedReplyTo)}\n${prompt}`,
            cwd: effectiveSessionCwd,
            model,
            effort,
            profile,
            asUser: as_user !== false,
            headless: Boolean(headless),
            ...(sessCtx?.bin ? { bin: sessCtx.bin } : {}),
            ...(sessCtx?.env ? { env: sessCtx.env } : {}),
            taskId: task.taskId,
            store: this.store,
          });
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          task = this.store.getTask(task.taskId) || task;
          delivery = "push";
        }
      }
    } else if (resolvedSpec.kind === "custom") {
      chosenEngine = "custom";
      this.store.registerAgent({
        agentId: resolvedSpec.target,
        engine: "custom",
        deliveryMode: "inbox",
        implicit: true,
      });
      task = this.store.createTask({
        engine: "custom",
        targetAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `Task for ${resolvedSpec.target}`,
        prompt,
        cwd: resolvedCwd,
        status: "working",
        statusMessage: `Queued in inbox for ${resolvedSpec.target}`,
        ttlMs,
        remoteStopSupported: false,
      });
      this.store.enqueueMessage({
        toAgent: resolvedSpec.target,
        fromAgent: resolvedFromAgent || "orchestrator",
        title: title || `Task ${task.taskId}`,
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${prompt}` : prompt,
        taskId: task.taskId,
        delivery: "inbox",
      });
      delivery = "inbox";
    }

    if (!task) {
      const requestedEngine = resolvedSpec.kind === "engine" ? resolvedSpec.engine : cleanEngine || chosenEngine || "auto";
      const resolvedEngine = requestedEngine === "auto" ? this.pickAutoEngine() : requestedEngine;
      if (!resolvedEngine || !this.providers.has(resolvedEngine)) {
        const probes = this.probeEngines();
        const available = probes.filter((e) => e.available).map((e) => e.engine);
        const blockedInstalled = requestedEngine === "auto" ? probes.find((e) => e.installed && e.issue) : null;
        const availability = blockedInstalled
          ? { issue: blockedInstalled.issue, nextStep: blockedInstalled.nextStep || "" }
          : evaluateEngineAvailability({ engine: requestedEngine, installed: false, available: false });
        throw createStructuredError(
          `No available local agent engine matched '${requestedEngine}'. Available engines: ${
            available.length ? available.join(", ") : "none"
          }.`,
          { engine: requestedEngine, issue: availability.issue, nextStep: availability.nextStep }
        );
      }
      const provider = this.providers.get(resolvedEngine);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const latestProbe = provider.probe();
      const acpInfo = detectAcpAgent(resolvedEngine, { home: this.homeDir, env: this.env });
      const acpCapable = Boolean(acpInfo.acpSupported || this.acpManager.hasCustomClientFactory);
      const useAcpNew = Boolean(
        !provider?.usesCustomSpawnCli &&
          acpCapable &&
          (latestProbe?.transport === "acp" ||
            forceAcp ||
            (!latestProbe?.installed && acpInfo.acpSupported) ||
            (resolvedEngine === "antigravity" &&
              !latestProbe?.running &&
              !latestProbe?.foregroundPush &&
              ((resolvedFromAgent === "web-ui" && (Boolean(latestProbe?.executable) || acpInfo.acpSupported)) ||
                (headless && Boolean(latestProbe?.executable)))) ||
            (resolvedEngine === "cursor" &&
              !latestProbe?.available &&
              (Boolean(headless) || resolvedFromAgent === "web-ui")))
      );

      if (!latestProbe.available && !useAcpNew) {
        const availability =
          latestProbe.issue !== undefined
            ? { issue: latestProbe.issue, nextStep: latestProbe.nextStep || "" }
            : evaluateEngineAvailability(latestProbe, { home: this.homeDir, skipLiveAuthCommand: true });
        throw createStructuredError(`Engine '${resolvedEngine}' is not available: ${latestProbe.detail}`, {
          engine: resolvedEngine,
          issue: availability.issue || "not_running",
          nextStep: availability.nextStep || "",
        });
      }

      task = this.store.createTask({
        engine: resolvedEngine,
        targetAgent: registeredTarget?.agentId || resolvedEngine,
        fromAgent: resolvedFromAgent,
        fromSession: resolvedFromSession,
        replyTo: resolvedReplyTo,
        title: title || `${resolvedEngine} task`,
        prompt,
        cwd: registeredTarget?.workspace || resolvedCwd,
        ttlMs,
        remoteStopSupported: useAcpNew ? true : resolvedEngine !== "antigravity",
      });

      const dispatchEnv = this._getEffectiveEnv();
      const effectiveDispatchModel =
        String(model || "").trim() || resolveEngineDefaultModelOverride(resolvedEngine, dispatchEnv);
      const effectiveDispatchEffort =
        String(effort || "").trim() || resolveEngineDefaultEffortOverride(resolvedEngine, dispatchEnv);

      try {
        if (useAcpNew) {
          task =
            (await this.acpManager.startTask({
              task,
              engine: resolvedEngine,
              prompt,
              cwd: task.cwd,
              modeId: mode || "",
              model: effectiveDispatchModel,
              effort: effectiveDispatchEffort,
              policyMode: profile && profile !== "acp" ? profile : "default",
            })) || task;
          transport = "acp";
          foregroundVisible = false;
        } else {
          const launched = await provider.dispatch({
            prompt,
            cwd: task.cwd,
            strictProjectWindow,
            title: task.title,
            model: effectiveDispatchModel,
            effort: effectiveDispatchEffort,
            profile,
            mode,
            headless: Boolean(headless),
            taskId: task.taskId,
            store: this.store,
          });
          transport = launched.transport || "";
          foregroundVisible = launched.foregroundVisible;
          if (launched.initialOutput) {
            this.store.appendTaskOutput(task.taskId, `${launched.initialOutput}\n`);
          }
          task = this.store.updateTask(task.taskId, {
            sessionId: launched.sessionId || task.sessionId,
            pid: launched.pid ?? task.pid,
            status: launched.status || "working",
            statusMessage: launched.statusMessage || task.statusMessage,
            ...(transport ? { transport } : {}),
            ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
            ...(launched.status === "completed" && launched.initialOutput
              ? { result: { summary: launched.initialOutput, ...(launched.sessionId ? { sessionId: launched.sessionId } : {}) } }
              : {}),
            remoteStopSupported:
              launched.remoteStopSupported !== undefined ? launched.remoteStopSupported : task.remoteStopSupported,
          });
        }
        if (task.sessionId) {
          this._recordSessionIndex({
            engine: task.engine,
            sessionId: task.sessionId,
            cwd: task.cwd,
            title: task.title,
            updatedAt: task.lastUpdatedAt,
          });
        }
        if (registeredTarget && task.sessionId) {
          this.store.registerAgent({
            agentId: registeredTarget.agentId,
            targetId: task.sessionId,
            deliveryMode: "push",
            status: "busy",
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        task = this.store.updateTask(task.taskId, {
          status: "failed",
          statusMessage: message,
          error: { code: -32000, message },
        });
        throw err;
      }
    }

    const waitMs = Math.min(Math.max(Number(wait_seconds) || 0, 0), 20) * 1000;
    if (waitMs > 0 && !TERMINAL_TASK_STATUSES.has(task.status)) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        if (task.status === "queued" && queueKey) {
          await this._drainSessionQueue(queueKey).catch(() => {});
        }
        const refreshed = await this._refreshTask(task.taskId);
        if (refreshed) task = refreshed;
        if (TERMINAL_TASK_STATUSES.has(task.status) || task.status === "input_required") {
          break;
        }
      }
    }

    await this.audit({
      tool: "agent_dispatch",
      taskId: task.taskId,
      engine: task.engine,
      targetAgent: task.targetAgent,
      delivery,
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(interruptedTaskIds.length > 0 ? { interruptedTaskIds } : {}),
      transport: transport || task.transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : task.foregroundVisible,
      status: task.status,
    });

    this.emitChange({
      type: queued ? "task_queued" : "session_dispatched",
      engine: task.engine,
      sessionId: task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`,
      taskId: task.taskId,
      delivery,
      ...(queued ? { queued: true, queuePosition } : {}),
      ...(transport || task.transport ? { transport: transport || task.transport } : {}),
      ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
        ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
        : {}),
    });

    let committeeViews = null;
    if (
      activePresetId === "committee" &&
      !_committeeSubtask &&
      !queued &&
      resolvedSpec.kind !== "session" &&
      resolvedSpec.kind !== "registered" &&
      task?.engine
    ) {
      const probes = this.probeEngines();
      const contrastEngine = probes.find(
        (p) => p.available && p.engine !== task.engine && (p.supportsPush || p.acpSupported)
      );
      if (contrastEngine) {
        try {
          const second = await this.dispatchTask(
            {
              engine: contrastEngine.engine,
              prompt,
              cwd: task.cwd,
              project,
              new_session: true,
              title: `${WORKFLOW_PRESETS.committee.titlePrefix} [Panel B] ${task.title || ""}`.trim(),
              preset: "committee",
              headless,
              from_agent,
              from_session,
              reply_to,
              ttl_seconds,
              _committeeSubtask: true,
            },
            { caller }
          );
          if (second?.task) {
            committeeViews = [this._formatTaskView(task), second.task];
          }
        } catch {
          // Single-panel fallback if contrasting member fails to dispatch.
        }
      }
    }

    const resolvedProjectName = projectTarget?.projectName || (task.cwd ? path.basename(task.cwd) : "");
    return this._withPiggyback(
      {
        ok: true,
        delivery,
        ...(activePresetId ? { preset: activePresetId } : {}),
        ...(committeeViews ? { committeeTasks: committeeViews } : {}),
        ...(queued ? { queued: true, queuePosition, ...(blockingTaskId ? { blockingTaskId } : {}) } : {}),
        ...(interruptedTaskIds.length > 0 ? { interrupted: true, interruptedTaskIds } : {}),
        ...(transport || task.transport ? { transport: transport || task.transport } : {}),
        ...(typeof (foregroundVisible ?? task.foregroundVisible) === "boolean"
          ? { foregroundVisible: foregroundVisible ?? task.foregroundVisible }
          : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(resolvedProjectName ? { project: resolvedProjectName } : {}),
        task: this._formatTaskView(task),
      },
      resolvedFromAgent
    );
  }

  async _refreshTask(taskId) {
    let task = this.store.getTask(taskId);
    if (!task) return null;
    if (TERMINAL_TASK_STATUSES.has(task.status)) return task;
    if (task.status === "queued") return task;
    if (task.transport === "acp" || this.acpManager.hasTask(task.taskId)) {
      return task;
    }
    const existingPromise = this._inspectInFlight.get(taskId);
    if (existingPromise) {
      return await existingPromise;
    }

    const runRefresh = (async () => {
      let current = this.store.getTask(taskId) || task;
      const prevStatus = current.status;
      const provider = this.providers.get(current.engine);
      if (provider?.inspect) {
        this._inspectingTasks.add(taskId);
        let inspected = null;
        try {
          inspected = await provider.inspect(current).catch((err) => {
            console.error(`[AgentHub] provider.inspect failed for ${current.taskId}:`, err instanceof Error ? err.message : String(err));
            return null;
          });
        } finally {
          this._inspectingTasks.delete(taskId);
        }
        if (inspected) {
          current = this.store.updateTask(current.taskId, inspected) || current;
          if (current.targetAgent && (TERMINAL_TASK_STATUSES.has(current.status) || current.status === "input_required")) {
            this._syncRegisteredAgentStatus(current.targetAgent);
          }
          if (current.status !== prevStatus) {
            this.emitChange({
              type: "task_updated",
              taskId: current.taskId,
              engine: current.engine,
              sessionId: current.sessionId || "",
              status: current.status,
              uiStatus: formatTaskUiStatus(current),
            });
          }
        }
      }
      return current;
    })();
    this._inspectInFlight.set(taskId, runRefresh);
    try {
      return await runRefresh;
    } finally {
      if (this._inspectInFlight.get(taskId) === runRefresh) {
        this._inspectInFlight.delete(taskId);
      }
    }
  }

  _formatTaskView(task) {
    const includeLogTail = Boolean(task?.logPath && (task.status === "failed" || task.status === "cancelled"));
    const logTail = includeLogTail ? readTaskLogTail(task.logPath) : "";
    const view = {
      taskId: task.taskId,
      status: task.status,
      uiStatus: formatTaskUiStatus(task),
      statusMessage: task.statusMessage,
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttlMs: task.ttlMs,
      ...(task.pollIntervalMs ? { pollIntervalMs: task.pollIntervalMs } : {}),
      engine: task.engine,
      targetAgent: task.targetAgent || undefined,
      sessionId: task.sessionId || undefined,
      fromAgent: task.fromAgent || undefined,
      ...(task.fromSession ? { fromSession: task.fromSession } : {}),
      ...(task.replyTo ? { replyTo: task.replyTo } : {}),
      title: task.title || undefined,
      ...(task.transport ? { transport: task.transport } : {}),
      ...(typeof task.foregroundVisible === "boolean" ? { foregroundVisible: task.foregroundVisible } : {}),
      remoteStopSupported: task.remoteStopSupported,
      ...(task.logPath ? { logPath: task.logPath } : {}),
      ...(logTail ? { logTail } : {}),
    };
    if (task.status === "completed" && task.result !== undefined) {
      view.result = task.result;
    }
    if (task.status === "failed" && task.error !== undefined) {
      view.error = task.error;
    }
    if (task.status === "input_required" && task.inputRequests !== undefined) {
      view.inputRequests = task.inputRequests;
    }
    return view;
  }

  _withLogSummary(payload, task) {
    if (!task?.logPath) return payload;
    const includeTail = task.status === "failed" || task.status === "cancelled";
    const logTail = includeTail ? readTaskLogTail(task.logPath) : "";
    return {
      ...payload,
      logPath: task.logPath,
      ...(logTail ? { logTail } : {}),
    };
  }

  async getOrUpdateResult(
    {
      task_id,
      action = "get",
      message = "",
      result_text = "",
      output_cursor,
      max_chars = 4000,
      from_agent = "",
      from_session = "",
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent } = resolveCallerOrigin({ from_agent, from_session }, caller);
    let task = this.store.getTask(task_id);
    if (!task) {
      throw new Error(`Task not found or expired: ${task_id}`);
    }

    if (action === "cancel") {
      const qKey = getTaskQueueKey(task);
      const wasQueued = task.status === "queued";
      if (wasQueued) {
        this._removeFromSessionQueue(task.taskId, qKey);
      }
      const provider = this.providers.get(task.engine);
      let cancelMeta = { processKilled: false, remoteStopSupported: Boolean(task.remoteStopSupported) };
      let cancelError = null;
      const cancelReason = message || (wasQueued ? "Cancelled while queued" : "Cancelled by caller");
      if (!wasQueued && !TERMINAL_TASK_STATUSES.has(task.status)) {
        const cancelResult = await this._cancelActiveTask(task, provider, cancelReason);
        task = cancelResult.task;
        cancelMeta = cancelResult.cancelMeta;
        cancelError = cancelResult.cancelError;
      } else {
        task = this.store.updateTask(task.taskId, {
          status: "cancelled",
          statusMessage: cancelReason,
          pid: null,
          remoteStopSupported: cancelMeta.remoteStopSupported,
        });
      }
      if (task.targetAgent) {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      await this.audit({ tool: "agent_result", action: "cancel", taskId: task.taskId, status: task.status });
      return this._withPiggyback(
        this._withLogSummary(
          {
            ok: true,
            action: "cancel",
            processKilled: cancelMeta.processKilled,
            remoteStopSupported: cancelMeta.remoteStopSupported,
            ...(cancelError ? { warnings: [`Cancel hook failed: ${cancelError}`] } : {}),
            task: this._formatTaskView(task),
          },
          task
        ),
        resolvedFromAgent
      );
    }

    if (action === "complete" || action === "fail" || action === "input_required") {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new Error(`Task ${task.taskId} is already in terminal state '${task.status}'.`);
      }
      if (result_text) {
        this.store.appendTaskOutput(task.taskId, `${result_text}\n`);
      }
      const patch =
        action === "complete"
          ? {
              status: "completed",
              statusMessage: message || "Completed by target agent",
              result: { summary: result_text || message || "Completed" },
            }
          : action === "fail"
          ? {
              status: "failed",
              statusMessage: message || result_text || "Failed",
              error: { code: -32000, message: message || result_text || "Task failed" },
            }
          : {
              status: "input_required",
              statusMessage: message || "Waiting for input",
              inputRequests: {
                input_1: { kind: "message", prompt: message || result_text || "Input required" },
              },
            };
      task = this.store.updateTask(task.taskId, patch);
      if (task.targetAgent) {
        this._syncRegisteredAgentStatus(task.targetAgent);
      }
      if (action !== "input_required" && task.fromAgent && task.fromAgent !== resolvedFromAgent) {
        const rawInboxText = result_text || message || task.statusMessage || "";
        const inboxText = rawInboxText.length > 1000 ? `${rawInboxText.slice(0, 980)}... (truncated)` : rawInboxText;
        this.store.enqueueMessage({
          toAgent: task.fromAgent,
          fromAgent: resolvedFromAgent || task.targetAgent || "agent",
          title: `Task ${task.taskId} ${task.status}`,
          content: inboxText,
          taskId: task.taskId,
          delivery: "inbox",
        });
      }
      await this.audit({ tool: "agent_result", action, taskId: task.taskId, status: task.status });
      return this._withPiggyback(
        this._withLogSummary({ ok: true, action, task: this._formatTaskView(task) }, task),
        resolvedFromAgent
      );
    }

    if (task.status === "queued") {
      const qKey = getTaskQueueKey(task);
      if (qKey) {
        await this._drainSessionQueue(qKey).catch(() => {});
        task = this.store.getTask(task.taskId) || task;
      }
    }
    task = (await this._refreshTask(task.taskId)) || task;
    const output = this.store.readTaskOutput(task.taskId, {
      cursor: output_cursor !== undefined ? output_cursor : null,
      maxChars: max_chars,
    });

    return this._withPiggyback(
      this._withLogSummary(
        {
          ok: true,
          task: this._formatTaskView(task),
          output,
        },
        task
      ),
      resolvedFromAgent
    );
  }

  async notifyOrInbox(
    {
      action,
      to_agent = "",
      engine = "",
      message = "",
      title = "",
      cwd = "",
      as_user = true,
      task_id = "",
      from_agent = "",
      from_session = "",
      reply_to = "",
      mark_read = true,
      include_read = false,
      limit = 20,
    },
    { caller = null } = {}
  ) {
    const { resolvedFromAgent, resolvedSender, resolvedReplyTo } = resolveCallerOrigin(
      { from_agent, from_session, reply_to },
      caller
    );
    const mode = action || ((to_agent || task_id) && message ? "send" : "inbox");
    if (mode === "inbox") {
      const owner = from_agent || to_agent || (caller?.explicit ? caller.id : "");
      if (!owner) {
        throw new Error("from_agent (or to_agent) is required when reading inbox.");
      }
      this.store.touchAgent(owner);
      const inboxResult = this.store.readInbox(owner, {
        markRead: mark_read !== false,
        includeRead: Boolean(include_read),
        limit,
      });
      return { ok: true, action: "inbox", ...inboxResult };
    }

    const existingTaskForNotify = task_id ? this.store.getTask(task_id) : null;
    const inferredToFromTask =
      !String(to_agent || "").trim() && existingTaskForNotify
        ? existingTaskForNotify.sessionId && existingTaskForNotify.engine && existingTaskForNotify.engine !== "custom"
          ? `${normalizeEngineName(existingTaskForNotify.engine)}:${existingTaskForNotify.sessionId}`
          : existingTaskForNotify.targetAgent || ""
        : "";
    const cleanTo = String(to_agent || "").trim() || inferredToFromTask;
    const cleanEngine = engine ? normalizeEngineName(engine) : "";
    if (!cleanTo || !String(message || "").trim()) {
      throw new Error("to_agent and message are required when sending a notification.");
    }
    if (resolvedFromAgent) {
      this.store.touchAgent(resolvedFromAgent);
    }

    const resolvedCwd = cwd ? await this.resolveAllowedCwd(cwd) : "";
    const resolvedTarget = this._resolveTargetSpec({ cleanTarget: cleanTo, cleanEngine, forceNewSession: false });
    const reg = resolvedTarget.kind === "registered" ? resolvedTarget.registeredTarget : null;
    let delivery = "inbox";
    let pushError = "";
    let pushOutput = "";
    let transport = "";
    let foregroundVisible;

    const pushEngine =
      reg?.deliveryMode === "push"
        ? normalizeEngineName(reg.engine)
        : resolvedTarget.kind === "session" || resolvedTarget.kind === "engine"
        ? resolvedTarget.engine
        : "";
    const pushTargetId =
      resolvedTarget.kind === "registered"
        ? resolvedTarget.resolvedTargetId
        : resolvedTarget.kind === "session"
        ? resolvedTarget.sessionId
        : "";

    const existingTaskBefore = task_id ? this.store.getTask(task_id) : null;
    const targetMatchesTask = Boolean(
      existingTaskBefore &&
        (existingTaskBefore.targetAgent === (reg?.agentId || cleanTo) ||
          (Boolean(pushTargetId) && existingTaskBefore.sessionId === pushTargetId))
    );
    const shouldResumeTask = Boolean(
      existingTaskBefore && existingTaskBefore.status === "input_required" && targetMatchesTask
    );

    if (
      existingTaskBefore &&
      existingTaskBefore.status === "input_required" &&
      (existingTaskBefore.inputRequests?.acp_permission || this.acpManager.hasPendingPermission(task_id))
    ) {
      const pendingPerm = existingTaskBefore.inputRequests?.acp_permission || {};
      const parsed = parsePermissionReplyMessage(message, pendingPerm.options || []);
      if (parsed.matched) {
        const permRes = await this.respondToAcpPermission({
          taskId: task_id,
          optionId: parsed.optionId || "",
          allow: parsed.allow,
          cancelled: Boolean(parsed.cancelled),
        });
        if (permRes.ok) {
          const latestTask = this.store.getTask(task_id) || existingTaskBefore;
          await this.audit({
            tool: "agent_notify",
            action: "send",
            toAgent: reg ? reg.agentId : cleanTo,
            fromAgent: resolvedFromAgent || undefined,
            delivery: "push",
            transport: "acp",
            taskId: task_id,
          });
          return this._withPiggyback(
            {
              ok: true,
              action: "send",
              toAgent: reg ? reg.agentId : cleanTo,
              ...(latestTask.sessionId ? { sessionId: latestTask.sessionId } : {}),
              delivery: "push",
              transport: "acp",
              foregroundVisible: false,
              resumed: true,
              task: this._formatTaskView(latestTask),
            },
            resolvedFromAgent
          );
        }
      }
    }

    let pushBaseline = null;
    let pushPid = null;
    if (pushEngine && this.providers.has(pushEngine)) {
      const provider = this.providers.get(pushEngine);
      if (typeof provider.refreshProbe === "function") {
        await provider.refreshProbe().catch(() => {});
      }
      const probe = provider.probe();
      const pushSessCtx =
        pushTargetId && typeof provider?.resolveSessionContext === "function"
          ? provider.resolveSessionContext(pushTargetId)
          : null;
      if (pushTargetId && (probe.transport === "acp" || this.acpManager.hasSession(pushTargetId))) {
        const acpTask = this.store.createTask({
          engine: pushEngine,
          targetAgent: formatShortAgentId(pushEngine, pushTargetId),
          fromAgent: resolvedFromAgent,
          fromSession: resolvedFromSession,
          replyTo: resolvedReplyTo,
          sessionId: pushTargetId,
          title: title || "ACP notification",
          prompt: message,
          cwd: resolvedCwd || reg?.workspace || pushSessCtx?.cwd || this.defaultCwd,
          ttlMs: DEFAULT_TASK_TTL_MS,
          remoteStopSupported: true,
        });
        await this.acpManager.startTask({
          task: acpTask,
          engine: pushEngine,
          prompt: message,
          cwd: acpTask.cwd,
          sessionId: pushTargetId,
          ...(pushSessCtx?.bin ? { executableOverride: pushSessCtx.bin } : {}),
          ...(pushSessCtx?.env ? { env: pushSessCtx.env } : {}),
        });
        delivery = "push";
        transport = "acp";
        foregroundVisible = false;
      } else if (probe.available && provider.pushMessage && (pushTargetId || probe.windowDetected)) {
        const effectivePushCwd =
          resolvedCwd ||
          reg?.workspace ||
          pushSessCtx?.cwd ||
          (pushTargetId && typeof provider?.resolveSessionCwd === "function"
            ? provider.resolveSessionCwd(pushTargetId)
            : "") ||
          this.defaultCwd;
        if (pushTargetId) {
          this._recordSessionIndex({
            engine: pushEngine,
            sessionId: pushTargetId,
            cwd: effectivePushCwd,
            title: title || reg?.agentId || "",
          });
        }
        const preBaseline =
          typeof provider.captureBaseline === "function" ? provider.captureBaseline(pushTargetId) : null;
        try {
          const deliveryPrefix =
            resolvedSender || resolvedReplyTo
              ? `[${[
                  resolvedSender ? `from: ${resolvedSender}` : "",
                  resolvedReplyTo ? `reply_to: ${resolvedReplyTo}` : "",
                ]
                  .filter(Boolean)
                  .join(" | ")}] `
              : "";
          const pushRes = await provider.pushMessage({
            targetId: pushTargetId,
            title: title || (resolvedSender ? `Message from ${resolvedSender}` : "Agent Notification"),
            message: `${deliveryPrefix}${message}`,
            cwd: effectivePushCwd,
            strictProjectWindow: Boolean(resolvedCwd || reg?.workspace),
            asUser: as_user !== false,
            fromAgent: resolvedFromAgent || "",
            ...(pushSessCtx?.bin ? { bin: pushSessCtx.bin } : {}),
            ...(pushSessCtx?.env ? { env: pushSessCtx.env } : {}),
            taskId: shouldResumeTask ? task_id : undefined,
            store: shouldResumeTask ? this.store : undefined,
          });
          delivery = "push";
          pushOutput = pushRes?.output || "";
          pushPid = pushRes?.pid || null;
          transport = pushRes?.transport || "";
          foregroundVisible = pushRes?.foregroundVisible;
          if (pushRes?.sessionId) {
            this._recordSessionIndex({
              engine: pushEngine,
              sessionId: pushRes.sessionId,
              cwd: effectivePushCwd,
              title: title || reg?.agentId || "",
            });
          }
          pushBaseline =
            pushRes && typeof pushRes === "object" && pushRes.baseline && typeof pushRes.baseline === "object"
              ? pushRes.baseline
              : preBaseline;
        } catch (err) {
          if (
            err?.issue === "invalid_session_id" ||
            err?.issue === "session_not_found" ||
            err?.issue === "ambiguous_session_id"
          ) {
            throw err;
          }
          pushError = err instanceof Error ? err.message : String(err);
          delivery = "inbox_fallback";
        }
      } else {
        pushError = probe.issue
          ? `Engine '${pushEngine}' unavailable for push (${probe.issue}): ${probe.nextStep || probe.detail || ""}`.trim()
          : `Engine '${pushEngine}' unavailable for push`;
        delivery = "inbox_fallback";
      }
    }

    let inboxEntry = null;
    if (delivery !== "push") {
      inboxEntry = this.store.enqueueMessage({
        toAgent: reg ? reg.agentId : cleanTo,
        fromAgent: resolvedFromAgent || "external",
        title: title || "Notification",
        content: resolvedReplyTo ? `[reply_to: ${resolvedReplyTo}]\n${message}` : message,
        taskId: task_id,
        delivery,
      });
    }

    let updatedTask = null;
    if (shouldResumeTask) {
      updatedTask = this.store.updateTask(task_id, {
        status: "working",
        statusMessage: `Input supplied by ${resolvedFromAgent || "caller"}`,
        ...(pushBaseline || {}),
        ...(pushPid ? { pid: pushPid, remoteStopSupported: true } : {}),
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
      });
      if (updatedTask?.targetAgent) {
        this._syncRegisteredAgentStatus(updatedTask.targetAgent);
      }
    }

    await this.audit({
      tool: "agent_notify",
      action: "send",
      toAgent: reg ? reg.agentId : cleanTo,
      fromAgent: resolvedFromAgent || undefined,
      delivery,
      transport: transport || undefined,
      foregroundVisible: typeof foregroundVisible === "boolean" ? foregroundVisible : undefined,
      taskId: task_id || undefined,
    });

    this.emitChange({
      type: "session_notified",
      engine: pushEngine || reg?.engine || "custom",
      sessionId: pushEngine && pushTargetId ? `${pushEngine}:${pushTargetId}` : reg ? reg.agentId : cleanTo,
      delivery,
      ...(transport ? { transport } : {}),
      ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
    });

    return this._withPiggyback(
      {
        ok: true,
        action: "send",
        toAgent: reg ? reg.agentId : cleanTo,
        ...(pushTargetId ? { sessionId: pushTargetId } : {}),
        delivery,
        ...(transport ? { transport } : {}),
        ...(typeof foregroundVisible === "boolean" ? { foregroundVisible } : {}),
        ...(pushOutput ? { pushOutput } : {}),
        ...(pushError ? { pushFallbackReason: pushError } : {}),
        ...(inboxEntry ? { messageId: inboxEntry.messageId } : {}),
        ...(updatedTask ? { task: this._formatTaskView(updatedTask) } : {}),
      },
      resolvedFromAgent
    );
  }
}

export function createAgentHub(options) {
  return new AgentHub(options);
}
