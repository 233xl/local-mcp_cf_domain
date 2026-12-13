import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACP_ERROR_CODES,
  createAcpClient,
  extractAcpContentText,
  pickPermissionOption,
} from "./acp-client.js";
import { detectAcpAgent, resolveAcpAgentDefinition } from "./acp-registry.js";
import { normalizeEffortToken, resolveEngineDispatchDefaults } from "./model-catalog.js";
import { sanitizeSensitiveText } from "./store.js";

const DEFAULT_POOL_IDLE_MS = 5 * 60_000;
const EVENT_FLUSH_INTERVAL_MS = 80;
const MAX_OUTPUT_SNIPPET_CHARS = 4000;

const ACP_KIND_DEFAULT_TOOL = Object.freeze({
  read: "read_file",
  edit: "edit_file",
  delete: "delete_file",
  move: "move_file",
  search: "search_files",
  execute: "run_command",
  think: "think",
  fetch: "web_fetch",
  switch_mode: "switch_mode",
  other: "acp_tool",
});

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  try {
    renameSync(tmpPath, filePath);
  } catch {
    try {
      writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    } finally {
      try { rmSync(tmpPath, { force: true }); } catch {}
    }
  }
}

function normalizePathKey(p) {
  const raw = String(p || "").trim();
  if (!raw) return "";
  const resolved = path.resolve(raw);
  return os.platform() === "win32" ? resolved.toLowerCase() : resolved;
}

function buildPoolKey({ engine, cwd, sessionId }) {
  const cleanEngine = String(engine || "acp").trim().toLowerCase();
  const cleanCwd = normalizePathKey(cwd) || ".";
  const cleanSid = String(sessionId || "").trim();
  return `${cleanEngine}::${cleanCwd}::${cleanSid || "default"}`;
}

function acpKindToToolName(kind, tc) {
  const explicitName = String(tc?.name || "").trim();
  if (explicitName) return explicitName;
  const k = String(kind || "other").trim().toLowerCase();
  return ACP_KIND_DEFAULT_TOOL[k] || "acp_tool";
}

function normalizeAcpToolStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "completed") return "completed";
  if (s === "failed" || s === "cancelled" || s === "canceled" || s === "error") return "error";
  return "running";
}

function extractDiffPreviewPayload(tc, client) {
  const contentList = Array.isArray(tc?.content) ? tc.content : [];
  const diffs = [];
  const textParts = [];

  for (const block of contentList) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "diff") {
      const filePath = String(block.path || tc?.locations?.[0]?.path || "").trim();
      diffs.push({
        path: filePath,
        oldText: block.oldText === undefined || block.oldText === null ? "" : String(block.oldText),
        newText: block.newText === undefined || block.newText === null ? "" : String(block.newText),
      });
    } else if (block.type === "terminal" && block.terminalId) {
      const termText = client?.getTerminalText?.(block.terminalId);
      if (termText) textParts.push(termText);
    } else if (block.type === "content" && block.content) {
      const txt = extractAcpContentText(block.content);
      if (txt) textParts.push(txt);
    } else {
      const txt = extractAcpContentText(block);
      if (txt) textParts.push(txt);
    }
  }

  let output = sanitizeSensitiveText(textParts.join("\n").trim());
  if (!output && tc?.rawOutput !== undefined && tc?.rawOutput !== null) {
    output = sanitizeSensitiveText(
      typeof tc.rawOutput === "string" ? tc.rawOutput : JSON.stringify(tc.rawOutput, null, 2)
    );
  }
  if (output.length > MAX_OUTPUT_SNIPPET_CHARS) {
    output = `${output.slice(0, MAX_OUTPUT_SNIPPET_CHARS - 24)}\n... (truncated)`;
  }

  return { diffs, output };
}

function formatToolCallForTimeline(tc, client, timestamp) {
  const acpKind = String(tc?.kind || "other").trim().toLowerCase() || "other";
  const title = sanitizeSensitiveText(String(tc?.title || tc?.name || "")).trim();
  const locations = Array.isArray(tc?.locations)
    ? tc.locations
        .map((loc) => ({
          ...(loc?.path ? { path: String(loc.path) } : {}),
          ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
        }))
        .filter((loc) => loc.path)
    : [];
  const { diffs, output } = extractDiffPreviewPayload(tc, client);

  let inputSummary = "";
  if (tc?.rawInput !== undefined && tc?.rawInput !== null) {
    if (typeof tc.rawInput === "string") {
      inputSummary = sanitizeSensitiveText(tc.rawInput);
    } else {
      try {
        inputSummary = sanitizeSensitiveText(JSON.stringify(tc.rawInput));
      } catch {
        inputSummary = "";
      }
    }
  } else if (locations[0]?.path) {
    inputSummary = locations[0].line ? `${locations[0].path}:${locations[0].line}` : locations[0].path;
  } else if (diffs[0]?.path) {
    inputSummary = diffs[0].path;
  }
  if (inputSummary.length > 600) {
    inputSummary = `${inputSummary.slice(0, 580)}...`;
  }

  const firstDiff = diffs[0] || null;
  return {
    kind: "tool",
    toolCallId: String(tc?.toolCallId || ""),
    name: acpKindToToolName(acpKind, tc),
    acpKind,
    title: title || acpKindToToolName(acpKind, tc),
    status: normalizeAcpToolStatus(tc?.status),
    acpStatus: String(tc?.status || "pending"),
    input: inputSummary,
    output,
    ...(tc?.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
    ...(firstDiff
      ? {
          filePath: firstDiff.path,
          diff: firstDiff,
          diffs,
        }
      : {}),
    ...(locations.length > 0 ? { locations } : {}),
    timestamp: timestamp || new Date().toISOString(),
  };
}

function sanitizePermissionPayload({
  requestId,
  sessionId,
  acpSessionId,
  engine,
  toolCall,
  options,
  reason,
}) {
  const locations = Array.isArray(toolCall?.locations)
    ? toolCall.locations.map((l) => String(l?.path || "").trim()).filter(Boolean)
    : [];
  const rawCommand =
    typeof toolCall?.rawInput?.command === "string"
      ? sanitizeSensitiveText(toolCall.rawInput.command)
      : "";
  const title = sanitizeSensitiveText(String(toolCall?.title || toolCall?.name || "ACP operation request")).trim();
  const kind = String(toolCall?.kind || "other").trim().toLowerCase();

  const normalizedOptions = (Array.isArray(options) ? options : [])
    .filter((opt) => opt && opt.optionId)
    .map((opt) => ({
      optionId: String(opt.optionId),
      name: sanitizeSensitiveText(String(opt.name || opt.optionId)),
      kind: String(opt.kind || ""),
    }));

  return {
    requestId: String(requestId),
    sessionId: String(sessionId || acpSessionId || ""),
    acpSessionId: String(acpSessionId || sessionId || ""),
    engine: String(engine || ""),
    title,
    kind,
    reason: String(reason || "confirmation_required"),
    locations,
    ...(rawCommand ? { command: rawCommand } : {}),
    options: normalizedOptions,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Parse a human/MCP reply string into an ACP permission decision.
 */
export function parsePermissionReplyMessage(message, options = []) {
  const raw = String(message || "").trim();
  if (!raw) {
    return { matched: false };
  }
  const lower = raw.toLowerCase();

  // Exact optionId match first so callers can pick e.g. allow_always / reject_once explicitly.
  for (const opt of options) {
    if (!opt?.optionId) continue;
    if (String(opt.optionId).trim().toLowerCase() === lower) {
      return { matched: true, optionId: String(opt.optionId) };
    }
  }
  // Exact option kind match (allow_once, allow_always, reject_once, reject_always).
  for (const opt of options) {
    if (!opt?.kind || !opt?.optionId) continue;
    if (String(opt.kind).trim().toLowerCase() === lower) {
      return { matched: true, optionId: String(opt.optionId) };
    }
  }

  if (/^(?:cancel|cancelled|abort|stop|取消)$/i.test(lower)) {
    return { matched: true, cancelled: true };
  }
  if (/^(?:allow_always|always|approve_always|总是允许|始终允许)$/i.test(lower)) {
    const opt = options.find((o) => o?.kind === "allow_always") || pickPermissionOption(options, "allow");
    return opt
      ? { matched: true, allow: true, optionId: String(opt.optionId) }
      : { matched: true, allow: true };
  }
  if (/^(?:allow|yes|y|ok|approve|approved|accept|permit|grant|1|允许|同意|批准|通过)$/i.test(lower)) {
    const opt = pickPermissionOption(options, "allow");
    return opt
      ? { matched: true, allow: true, optionId: String(opt.optionId) }
      : { matched: true, allow: true };
  }
  if (/^(?:deny|no|n|reject|refuse|decline|block|0|拒绝|不允许|驳回)$/i.test(lower)) {
    const opt = pickPermissionOption(options, "deny");
    return opt
      ? { matched: true, allow: false, optionId: String(opt.optionId) }
      : { matched: true, allow: false };
  }
  return { matched: false };
}

/**
 * Coordinates pooled standard ACP clients, task streaming timelines, permission pauses,
 * and cancellation across AgentHub and the Remote Cockpit UI.
 */
export class AcpTaskManager {
  constructor({
    hub = null,
    config = null,
    env = process.env,
    homeDir = os.homedir(),
    clientFactory = createAcpClient,
    poolIdleMs = DEFAULT_POOL_IDLE_MS,
  } = {}) {
    this.hub = hub;
    this.config = config;
    this.env = env;
    this.homeDir = homeDir;
    this.clientFactory = clientFactory;
    this.poolIdleMs = Math.max(5_000, Number(poolIdleMs) || DEFAULT_POOL_IDLE_MS);

    this.clients = new Map();
    this.taskRuns = new Map();
    this.sessionTimelines = new Map();
    this.knownSessions = new Map();
    this.closing = false;
  }

  get hasCustomClientFactory() {
    return this.clientFactory !== createAcpClient;
  }

  hasTask(taskId) {
    return this.taskRuns.has(String(taskId || "").trim());
  }

  hasSession(sessionId) {
    const clean = String(sessionId || "").trim();
    if (!clean) return false;
    for (const run of this.taskRuns.values()) {
      if (run.sessionId === clean || run.acpSessionId === clean) return true;
    }
    for (const entry of this.clients.values()) {
      if (entry.acpSessionId === clean && !entry.client.closed) return true;
    }
    for (const item of this.knownSessions.values()) {
      if (item.sessionId === clean) return true;
    }
    return false;
  }

  hasPendingPermission(taskId) {
    const run = this.taskRuns.get(String(taskId || "").trim());
    return Boolean(run?.pendingPermission);
  }

  isSessionBusy(sessionId) {
    const cleanSid = String(sessionId || "").trim();
    if (!cleanSid) return false;
    for (const run of this.taskRuns.values()) {
      if (
        (run.sessionId === cleanSid || run.acpSessionId === cleanSid) &&
        (run.status === "working" || run.status === "input_required")
      ) {
        return true;
      }
    }
    return false;
  }

  _emitChange(payload = {}) {
    try {
      if (typeof this.hub?.emitChange === "function") {
        this.hub.emitChange(payload);
      } else {
        this.hub?.events?.emit("change", payload);
      }
    } catch {}
  }

  _clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  _scheduleIdleEviction(poolKey) {
    const entry = this.clients.get(poolKey);
    if (!entry) return;
    this._clearIdleTimer(entry);
    if (this.closing || entry.activeTaskId) return;
    entry.idleTimer = setTimeout(() => {
      void this.evictPoolEntry(poolKey);
    }, this.poolIdleMs);
    entry.idleTimer.unref?.();
  }

  async evictPoolEntry(poolKey) {
    const entry = this.clients.get(poolKey);
    if (!entry) return;
    this._clearIdleTimer(entry);
    this.clients.delete(poolKey);
    try {
      await entry.client.close();
    } catch {}
  }

  _resolveCommandSpec(engine, overrides = {}) {
    if (overrides.acpCommand) {
      return {
        engine: String(engine || overrides.acpEngine || "acp"),
        bin: overrides.acpCommand,
        args: Array.isArray(overrides.acpArgs) ? overrides.acpArgs : [],
        acpCommand: `${overrides.acpCommand} ${(overrides.acpArgs || []).join(" ")}`.trim(),
        protocolVersion: 1,
        env: overrides.env || null,
      };
    }
    const detected = detectAcpAgent(engine, {
      env: overrides.env ? { ...(this.env || {}), ...overrides.env } : this.env,
      home: this.homeDir,
      executableOverride: overrides.executableOverride || "",
    });
    if (!detected.acpSupported || !detected.acpBin) {
      if (this.clientFactory !== createAcpClient) {
        return {
          engine: detected.engine || String(engine || "acp"),
          bin: String(engine || "acp"),
          args: Array.isArray(detected.acpArgs) ? detected.acpArgs : [],
          acpCommand: String(engine || "acp"),
          protocolVersion: 1,
          env: overrides.env || null,
        };
      }
      throw new Error(`ACP binary for engine '${engine}' is not installed on this machine.`);
    }
    return {
      engine: detected.engine,
      bin: detected.acpBin,
      args: detected.acpArgs,
      acpCommand: detected.acpCommand,
      protocolVersion: detected.protocolVersion || 1,
      env: detected.env || overrides.env || null,
    };
  }

  async _acquireClient({
    engine,
    cwd,
    sessionId = "",
    modeId = "",
    model = "",
    effort = "",
    policyMode = "default",
    acpCommand = "",
    acpArgs = [],
    executableOverride = "",
    env: extraEnv = null,
  } = {}) {
    const cleanSid = String(sessionId || "").trim();
    const spec = this._resolveCommandSpec(engine, {
      acpCommand,
      acpArgs,
      executableOverride,
      env: extraEnv,
    });
    const envDataHome = String(extraEnv?.XDG_DATA_HOME || spec.env?.XDG_DATA_HOME || "").trim();
    const baseExactKey = cleanSid ? buildPoolKey({ engine: spec.engine, cwd, sessionId: cleanSid }) : "";
    const exactKey = baseExactKey && envDataHome ? `${baseExactKey}::${normalizePathKey(envDataHome)}` : baseExactKey;

    const def = resolveAcpAgentDefinition(spec.engine);
    const mergedEnv =
      def?.env || spec.env || extraEnv
        ? { ...(def?.env || {}), ...(this.env || {}), ...(spec.env || {}), ...(extraEnv || {}) }
        : this.env;

    if (exactKey && this.clients.has(exactKey)) {
      const existing = this.clients.get(exactKey);
      if (!existing.client.closed && existing.client.initialized) {
        this._clearIdleTimer(existing);
        existing.lastUsedAt = Date.now();
        await this._applySessionModelAndEffort(existing.client, existing.acpSessionId, {
          engine: spec.engine,
          model,
          effort,
          isNewSession: false,
          mergedEnv,
        });
        return { entry: existing, reused: true, spec };
      }
      this.clients.delete(exactKey);
    }

    // Look for an entry bound to the same acpSessionId across another cwd representation.
    if (cleanSid) {
      for (const [k, existing] of this.clients.entries()) {
        if (existing.engine === spec.engine && existing.acpSessionId === cleanSid && !existing.client.closed) {
          this._clearIdleTimer(existing);
          existing.lastUsedAt = Date.now();
          await this._applySessionModelAndEffort(existing.client, existing.acpSessionId, {
            engine: spec.engine,
            model,
            effort,
            isNewSession: false,
            mergedEnv,
          });
          return { entry: existing, reused: true, spec };
        }
        if (existing.client.closed) {
          this.clients.delete(k);
        }
      }
    }
    const client = this.clientFactory({
      command: spec.bin,
      args: spec.args,
      cwd,
      env: mergedEnv,
      config: this.config,
      policyMode,
    });

    const entry = {
      key: "",
      engine: spec.engine,
      cwd,
      acpSessionId: cleanSid,
      client,
      protocolVersion: 1,
      agentInfo: null,
      agentCapabilities: null,
      activeTaskId: "",
      replaying: false,
      lastUsedAt: Date.now(),
      idleTimer: null,
      onUpdate: null,
      onPermissionRequest: null,
      onClose: null,
    };

    client.onUpdate = (event) => {
      if (entry.replaying) return;
      entry.onUpdate?.(event);
    };
    client.onPermissionRequest = async (req) => await entry.onPermissionRequest?.(req);
    client.once("close", (info) => {
      this._clearIdleTimer(entry);
      if (entry.key && this.clients.get(entry.key) === entry) {
        this.clients.delete(entry.key);
      }
      entry.onClose?.(info);
    });

    await client.start();
    const init = await client.initialize();
    entry.protocolVersion = init.protocolVersion;
    entry.agentInfo = init.agentInfo;
    entry.agentCapabilities = init.agentCapabilities;

    let effectiveSessionId = cleanSid;
    if (cleanSid) {
      let loaded = false;
      if (client.agentCapabilities?.loadSession) {
        try {
          entry.replaying = true;
          await client.loadSession({ sessionId: cleanSid, cwd });
          loaded = true;
        } catch (err) {
          if (err?.code !== ACP_ERROR_CODES.RESOURCE_NOT_FOUND && err?.code !== ACP_ERROR_CODES.METHOD_NOT_FOUND) {
            entry.replaying = false;
            await client.close().catch(() => {});
            throw err;
          }
        } finally {
          entry.replaying = false;
        }
      }
      if (!loaded && client.agentCapabilities?.sessionCapabilities?.resume) {
        try {
          await client.resumeSession({ sessionId: cleanSid, cwd });
          loaded = true;
        } catch (err) {
          if (err?.code !== ACP_ERROR_CODES.RESOURCE_NOT_FOUND && err?.code !== ACP_ERROR_CODES.METHOD_NOT_FOUND) {
            await client.close().catch(() => {});
            throw err;
          }
        }
      }
      if (!loaded) {
        const created = await client.newSession({ cwd });
        effectiveSessionId = created.sessionId;
      }
    } else {
      const created = await client.newSession({ cwd });
      effectiveSessionId = created.sessionId;
    }

    if (modeId && typeof client.setMode === "function") {
      try {
        await client.setMode(effectiveSessionId, modeId);
      } catch {
        // Not all ACP agents expose custom modes; ignore unsupported mode switches cleanly.
      }
    }

    await this._applySessionModelAndEffort(client, effectiveSessionId, {
      engine: spec.engine,
      model,
      effort,
      isNewSession: !cleanSid,
      mergedEnv,
    });

    entry.acpSessionId = effectiveSessionId;
    entry.key = buildPoolKey({ engine: spec.engine, cwd, sessionId: effectiveSessionId });
    this.clients.set(entry.key, entry);

    return { entry, reused: false, spec };
  }

  async _applySessionModelAndEffort(client, sessionId, { engine = "", model = "", effort = "", isNewSession = false, mergedEnv = null } = {}) {
    if (!client || !sessionId) return;
    const sessionState = client._sessions?.get?.(sessionId);
    const configOpts = Array.isArray(sessionState?.configOptions) ? sessionState.configOptions : [];
    const envForDefaults = { ...(mergedEnv || this.env || {}), ...(this.config?.state?.defaultModelEnv || {}) };
    const resolved = isNewSession
      ? resolveEngineDispatchDefaults(engine, {
          model,
          effort,
          homeDir: this.homeDir,
          env: envForDefaults,
          allowNativeFallback: true,
        })
      : engine === "antigravity" && (String(model || "").trim() || String(effort || "").trim())
      ? resolveEngineDispatchDefaults("antigravity", {
          model,
          effort,
          homeDir: this.homeDir,
          env: envForDefaults,
          allowNativeFallback: Boolean(String(effort || "").trim()),
        })
      : {
          model: String(model || "").trim(),
          effort: normalizeEffortToken(effort),
        };

    const cleanModel = String(resolved.model || "").trim();
    if (cleanModel) {
      const modelOpt = configOpts.find((o) => {
        const key = String(o?.category || o?.id || "").toLowerCase();
        return key === "model";
      });
      if (modelOpt && typeof client.setConfigOption === "function") {
        try {
          await client.setConfigOption(sessionId, modelOpt.id, cleanModel);
        } catch (err) {
          console.warn(`[AcpManager] Failed to set model '${cleanModel}':`, err instanceof Error ? err.message : String(err));
        }
      } else if (typeof client._sendRequest === "function" && sessionState?.models) {
        try {
          await client._sendRequest("session/set_model", { sessionId, modelId: cleanModel });
        } catch (err) {
          console.warn(`[AcpManager] session/set_model '${cleanModel}' failed:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    const cleanEffort = normalizeEffortToken(resolved.effort);
    if (cleanEffort) {
      const effOpt = configOpts.find((o) => {
        const key = String(o?.category || o?.id || "").toLowerCase();
        return key === "thought_level" || key === "reasoning_effort" || key === "effort";
      });
      if (effOpt && typeof client.setConfigOption === "function") {
        try {
          await client.setConfigOption(sessionId, effOpt.id, cleanEffort);
        } catch (err) {
          console.warn(`[AcpManager] Failed to set effort '${cleanEffort}':`, err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  _buildTimelineSnapshot(run) {
    return {
      schemaVersion: 1,
      taskId: run.taskId,
      engine: run.engine,
      sessionId: run.sessionId,
      acpSessionId: run.acpSessionId,
      protocolVersion: run.protocolVersion,
      updatedAt: new Date().toISOString(),
      items: run.items,
      ...(run.plan ? { plan: run.plan } : {}),
      ...(run.pendingPermission ? { pendingPermission: run.pendingPermission } : {}),
      ...(run.usage ? { usage: run.usage } : {}),
    };
  }

  _persistTimelineNow(run) {
    if (!this.hub?.store || !run?.taskId) return;
    if (run.flushTimer) {
      clearTimeout(run.flushTimer);
      run.flushTimer = null;
    }
    const snapshot = this._buildTimelineSnapshot(run);
    try {
      const taskDir = this.hub.store._taskDir(run.taskId);
      atomicWriteJson(path.join(taskDir, "acp-events.json"), snapshot);
    } catch (err) {
      console.error(`[AcpManager] Failed to persist timeline for ${run.taskId}:`, err instanceof Error ? err.message : String(err));
    }
    const sessionCacheKey = `${run.engine}::${run.sessionId}`;
    this.sessionTimelines.set(sessionCacheKey, [...run.items]);
  }

  _scheduleTimelineFlush(run) {
    if (run.flushTimer) return;
    run.flushTimer = setTimeout(() => {
      run.flushTimer = null;
      this._persistTimelineNow(run);
      this._emitChange({ type: "task_updated", taskId: run.taskId, status: run.status });
    }, EVENT_FLUSH_INTERVAL_MS);
    run.flushTimer.unref?.();
  }

  _recordKnownSession({ engine, sessionId, cwd, title, preview, status }) {
    const key = `${engine}:${sessionId}`;
    const prev = this.knownSessions.get(key) || {};
    this.knownSessions.set(key, {
      id: key,
      engine,
      sessionId,
      cwd: cwd || prev.cwd || "",
      projectName: cwd ? path.basename(cwd) : prev.projectName || "",
      title: title || prev.title || "",
      preview: preview !== undefined ? preview : prev.preview || "",
      status: status || prev.status || "idle",
      transport: "acp",
      acpSupported: true,
      supportsPush: true,
      queueSupported: true,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Read the persisted ACP timeline JSON for a task if it exists.
   */
  readTaskTimeline(taskId) {
    const live = this.taskRuns.get(String(taskId || ""));
    if (live) {
      return this._buildTimelineSnapshot(live);
    }
    if (!this.hub?.store || !taskId) return null;
    const eventsPath = path.join(this.hub.store._taskDir(taskId), "acp-events.json");
    if (!existsSync(eventsPath)) return null;
    try {
      return JSON.parse(readFileSync(eventsPath, "utf8"));
    } catch (err) {
      console.error(`[AcpManager] Failed to parse timeline at ${eventsPath}:`, err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /**
   * List in-memory ACP sessions created or updated during this runtime.
   */
  listKnownSessions({ engine = "" } = {}) {
    const filter = String(engine || "").trim().toLowerCase();
    return [...this.knownSessions.values()]
      .filter((s) => !filter || s.engine === filter)
      .sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0));
  }

  /**
   * Start or continue an ACP task asynchronously, returning the live Task record once initialized.
   */
  async startTask({
    task,
    engine,
    prompt,
    cwd,
    sessionId = "",
    modeId = "",
    model = "",
    effort = "",
    policyMode = "default",
    acpCommand = "",
    acpArgs = [],
    executableOverride = "",
    env = null,
  }) {
    if (!this.hub?.store) {
      throw new Error("AcpTaskManager requires an AgentHub instance.");
    }
    const resolvedCwd = path.resolve(String(cwd || this.hub.defaultCwd || process.cwd()));
    const { entry, spec } = await this._acquireClient({
      engine,
      cwd: resolvedCwd,
      sessionId,
      modeId,
      model,
      effort,
      policyMode,
      acpCommand,
      acpArgs,
      executableOverride,
      env,
    });

    const acpSessionId = entry.acpSessionId;
    const effectiveTaskSessionId = acpSessionId || sessionId || task.sessionId;
    const taskId = task.taskId;
    const nowIso = new Date().toISOString();
    const sessionCacheKey = `${spec.engine}::${effectiveTaskSessionId}`;
    const priorItems = Array.isArray(this.sessionTimelines.get(sessionCacheKey))
      ? [...this.sessionTimelines.get(sessionCacheKey)]
      : [];

    const initialUserItem = {
      kind: "user",
      text: sanitizeSensitiveText(String(prompt || "")),
      timestamp: nowIso,
    };

    const run = {
      taskId,
      engine: spec.engine,
      cwd: resolvedCwd,
      sessionId: effectiveTaskSessionId,
      acpSessionId,
      protocolVersion: entry.protocolVersion,
      client: entry.client,
      entry,
      status: "working",
      cancelled: false,
      items: [...priorItems, initialUserItem],
      turnStartIdx: priorItems.length,
      toolIdxById: new Map(),
      plan: null,
      usage: null,
      pendingPermission: null,
      pendingResolveFn: null,
      permissionAlertedIds: new Set(),
      loggedToolStarts: new Set(),
      loggedToolEnds: new Set(),
      lastLogChunkType: "",
      flushTimer: null,
    };

    this.taskRuns.set(taskId, run);
    entry.activeTaskId = taskId;

    const updatedMeta = this.hub.store.updateTask(taskId, {
      sessionId: effectiveTaskSessionId,
      pid: entry.client.pid || null,
      remoteStopSupported: true,
      transport: "acp",
      acpProtocolVersion: entry.protocolVersion,
      status: "working",
      statusMessage: `ACP session active (protocol v${entry.protocolVersion})`,
    });

    this._recordKnownSession({
      engine: spec.engine,
      sessionId: effectiveTaskSessionId,
      cwd: resolvedCwd,
      title: updatedMeta?.title || String(prompt || "").slice(0, 48),
      preview: String(prompt || "").slice(0, 140),
      status: "running",
    });

    this._persistTimelineNow(run);
    this._emitChange({ type: "task_created", taskId, engine: spec.engine, sessionId: effectiveTaskSessionId });

    const appendThoughtToRun = (text) => {
      if (!text) return;
      const last = run.items[run.items.length - 1];
      if (last && run.items.length - 1 > run.turnStartIdx && last.kind === "thought") {
        last.text += text;
        last.timestamp = new Date().toISOString();
      } else {
        run.items.push({ kind: "thought", text, timestamp: new Date().toISOString() });
      }
      this._scheduleTimelineFlush(run);
    };

    const appendAssistantToRun = (text) => {
      if (!text) return;
      const last = run.items[run.items.length - 1];
      if (last && run.items.length - 1 > run.turnStartIdx && last.kind === "assistant") {
        last.text += text;
        last.timestamp = new Date().toISOString();
      } else {
        run.items.push({ kind: "assistant", text, timestamp: new Date().toISOString() });
      }
      if (run.lastLogChunkType && run.lastLogChunkType !== "assistant") {
        this.hub.store.appendTaskOutput(taskId, "\n");
      }
      run.lastLogChunkType = "assistant";
      this.hub.store.appendTaskOutput(taskId, text);
      this._scheduleTimelineFlush(run);
    };

    entry.onUpdate = ({ sessionId: evSid, update, sessionState }) => {
      if (evSid !== acpSessionId || !update) return;
      const kind = String(update.sessionUpdate || "");
      const ts = new Date().toISOString();

      if (kind === "agent_thought_chunk") {
        appendThoughtToRun(extractAcpContentText(update.content));
        return;
      }
      if (kind === "agent_message_chunk") {
        appendAssistantToRun(extractAcpContentText(update.content));
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const tcId = String(update.toolCallId || "").trim();
        if (!tcId) return;
        const fullTc = sessionState?.toolCalls?.get(tcId) || update;
        const formatted = formatToolCallForTimeline(fullTc, entry.client, ts);
        const existingIdx = run.toolIdxById.get(tcId);
        if (typeof existingIdx === "number") {
          run.items[existingIdx] = formatted;
        } else {
          const idx = run.items.length;
          run.items.push(formatted);
          run.toolIdxById.set(tcId, idx);
        }

        if (!run.loggedToolStarts.has(tcId)) {
          run.loggedToolStarts.add(tcId);
          const prefix = run.lastLogChunkType === "assistant" ? "\n" : "";
          run.lastLogChunkType = "tool";
          this.hub.store.appendTaskOutput(taskId, `${prefix}[tool:${formatted.acpKind}] ${formatted.title}\n`);
        }
        if ((formatted.status === "completed" || formatted.status === "error") && !run.loggedToolEnds.has(tcId)) {
          run.loggedToolEnds.add(tcId);
          const prefix = run.lastLogChunkType === "assistant" ? "\n" : "";
          run.lastLogChunkType = "tool";
          const errTag = formatted.status === "error" ? " (error)" : "";
          this.hub.store.appendTaskOutput(taskId, `${prefix}[tool:done] ${formatted.title}${errTag}\n`);
        }
        this._persistTimelineNow(run);
        this._emitChange({ type: "task_updated", taskId, status: run.status });
        return;
      }
      if (kind === "plan" || kind === "plan_update") {
        const entries =
          kind === "plan"
            ? Array.isArray(update.entries)
              ? update.entries
              : []
            : Array.isArray(update.plan?.entries)
              ? update.plan.entries
              : [];
        run.plan = entries;
        let existingPlanIdx = -1;
        for (let i = run.items.length - 1; i > run.turnStartIdx; i -= 1) {
          if (run.items[i].kind === "plan") {
            existingPlanIdx = i;
            break;
          }
        }
        const planItem = { kind: "plan", entries, timestamp: ts };
        if (existingPlanIdx >= 0) {
          run.items[existingPlanIdx] = planItem;
        } else {
          run.items.push(planItem);
        }
        this._persistTimelineNow(run);
        this._emitChange({ type: "task_updated", taskId, status: run.status });
        return;
      }
      if (kind === "usage_update") {
        run.usage = sessionState?.usage || null;
        this._scheduleTimelineFlush(run);
        return;
      }
      if (kind === "session_info_update" && update.title) {
        this._recordKnownSession({
          engine: spec.engine,
          sessionId: effectiveTaskSessionId,
          cwd: resolvedCwd,
          title: sanitizeSensitiveText(String(update.title)),
        });
      }
    };

    entry.onPermissionRequest = async ({ requestId, sessionId: permSid, toolCall, options, reason, resolve }) => {
      if (permSid !== acpSessionId || run.cancelled) {
        return { cancelled: true };
      }
      const pending = sanitizePermissionPayload({
        requestId,
        sessionId: effectiveTaskSessionId,
        acpSessionId,
        engine: spec.engine,
        toolCall,
        options,
        reason,
      });
      run.pendingPermission = pending;
      run.status = "input_required";

      const reqPromptText = `ACP permission requested: ${pending.title}${pending.locations.length ? ` (${pending.locations.join(", ")})` : ""}`;
      this.hub.store.updateTask(taskId, {
        status: "input_required",
        statusMessage: reqPromptText,
        inputRequests: {
          acp_permission: pending,
        },
      });
      this._recordKnownSession({
        engine: spec.engine,
        sessionId: effectiveTaskSessionId,
        cwd: resolvedCwd,
        status: "waiting",
      });
      this.hub.store.appendTaskOutput(
        taskId,
        `${run.lastLogChunkType === "assistant" ? "\n" : ""}[permission_required] ${reqPromptText}\n`
      );
      run.lastLogChunkType = "permission";
      this._persistTimelineNow(run);
      this._emitChange({ type: "task_updated", taskId, status: "input_required", pendingPermission: pending });

      const currentTask = this.hub.store.getTask(taskId);
      if (currentTask && !run.permissionAlertedIds.has(pending.requestId)) {
        run.permissionAlertedIds.add(pending.requestId);
        try {
          if (typeof this.hub.deliverApprovalNotification === "function") {
            this.hub.deliverApprovalNotification(currentTask, { source: "acp", approval: pending });
          } else {
            const notifyTarget = currentTask?.replyTo || currentTask?.fromAgent;
            if (notifyTarget && notifyTarget !== "web-ui") {
              this.hub.store.enqueueMessage({
                toAgent: notifyTarget,
                fromAgent: currentTask.targetAgent || spec.engine,
                taskId,
                title: `[等待审批] ACP 任务 ${taskId}`,
                content: `[LocalMCP][等待授权] 任务 ${taskId} (${spec.engine}) 请求授权：${pending.title}。requestId=${pending.requestId}。可执行 options: ${pending.options.map((o) => o.optionId).join(", ")}。请调用 agent_notify(task_id="${taskId}", message="allow"|"deny"|"<optionId>") 回复。`,
              });
            }
          }
        } catch {}
      }

      return await new Promise((done) => {
        run.pendingResolveFn = (decision = {}) => {
          run.pendingPermission = null;
          run.pendingResolveFn = null;
          if (!run.cancelled) {
            run.status = "working";
            this.hub.store.updateTask(taskId, {
              status: "working",
              statusMessage: `ACP session active (protocol v${entry.protocolVersion})`,
            });
            this._recordKnownSession({
              engine: spec.engine,
              sessionId: effectiveTaskSessionId,
              cwd: resolvedCwd,
              status: "running",
            });
            this._persistTimelineNow(run);
            this._emitChange({ type: "task_updated", taskId, status: "working" });
          }
          resolve(decision);
          done(decision);
        };
      });
    };

    entry.onClose = (info) => {
      if (run.pendingResolveFn) {
        try {
          run.pendingResolveFn({ cancelled: true });
        } catch {}
      }
      if (run.status === "working" || run.status === "input_required") {
        // The prompt promise rejection will handle final state transition if active,
        // but we ensure stderr is preserved.
        if (info?.stderr) {
          this.hub.store.appendTaskOutput(taskId, `\n[stderr] ${info.stderr}\n`);
        }
      }
    };

    // Launch prompt turn asynchronously so dispatchTask returns immediately with sessionId & taskId.
    void (async () => {
      const releaseActiveRun = () => {
        entry.activeTaskId = "";
        entry.onUpdate = null;
        entry.onPermissionRequest = null;
        entry.onClose = null;
        this.taskRuns.delete(taskId);
      };
      try {
        const result = await entry.client.prompt({
          sessionId: acpSessionId,
          prompt: [{ type: "text", text: String(prompt || "") }],
        });
        run.pendingPermission = null;
        run.pendingResolveFn = null;

        const stopReason = String(result?.stopReason || "end_turn");
        const finalStatus = run.cancelled || stopReason === "cancelled" ? "cancelled" : "completed";
        run.status = finalStatus;

        const finalText = String(result?.text || "").trim();
        this._recordKnownSession({
          engine: spec.engine,
          sessionId: effectiveTaskSessionId,
          cwd: resolvedCwd,
          preview: (finalText || String(prompt || "")).slice(0, 140),
          status: "idle",
        });
        this._persistTimelineNow(run);
        releaseActiveRun();

        this.hub.store.updateTask(taskId, {
          status: finalStatus,
          stopReason,
          ...(finalStatus === "completed"
            ? {
                result: {
                  summary: finalText || `ACP turn completed (${stopReason})`,
                  sessionId: effectiveTaskSessionId,
                  stopReason,
                },
              }
            : {}),
          statusMessage:
            finalStatus === "cancelled"
              ? "ACP task cancelled."
              : `ACP turn completed (${stopReason})`,
        });

        this._emitChange({ type: "task_updated", taskId, status: finalStatus });

        const latest = this.hub.store.getTask(taskId);
        if (latest?.targetAgent) {
          this.hub.store.setAgentStatus(latest.targetAgent, "idle");
        }
      } catch (err) {
        run.pendingPermission = null;
        run.pendingResolveFn = null;
        const tail = entry.client.getStderrTail();
        const isCancel = run.cancelled || err?.code === ACP_ERROR_CODES.REQUEST_CANCELLED;
        const finalStatus = isCancel ? "cancelled" : "failed";
        run.status = finalStatus;
        const msg = sanitizeSensitiveText(err?.message || "ACP execution failed.");
        if (!isCancel) {
          this.hub.store.appendTaskOutput(
            taskId,
            `\n[error] ${msg}${tail ? `\n${tail}` : ""}\n`
          );
        }
        this._recordKnownSession({
          engine: spec.engine,
          sessionId: effectiveTaskSessionId,
          cwd: resolvedCwd,
          status: finalStatus === "failed" ? "error" : "idle",
        });
        this._persistTimelineNow(run);
        releaseActiveRun();

        this.hub.store.updateTask(taskId, {
          status: finalStatus,
          statusMessage: isCancel ? "ACP task cancelled." : msg,
          ...(finalStatus === "failed"
            ? { error: { code: err?.code ?? ACP_ERROR_CODES.INTERNAL_ERROR, message: msg } }
            : {}),
        });
        this._emitChange({ type: "task_updated", taskId, status: finalStatus });

        const latest = this.hub.store.getTask(taskId);
        if (latest?.targetAgent) {
          this.hub.store.setAgentStatus(latest.targetAgent, "idle");
        }
      } finally {
        releaseActiveRun();
        if (!entry.client.closed && !this.closing) {
          this._scheduleIdleEviction(entry.key);
        }
      }
    })();

    return updatedMeta || this.hub.store.getTask(taskId);
  }

  /**
   * Resolve a suspended ACP permission request for an active task/session.
   */
  respondToPermission({ taskId = "", sessionId = "", requestId = "", optionId = "", allow, cancelled = false } = {}) {
    let run = taskId ? this.taskRuns.get(String(taskId).trim()) : null;
    if (!run && sessionId) {
      const cleanSid = String(sessionId).trim();
      for (const candidate of this.taskRuns.values()) {
        if (candidate.sessionId === cleanSid || candidate.acpSessionId === cleanSid) {
          run = candidate;
          break;
        }
      }
    }
    if (!run || !run.pendingPermission) {
      return { ok: false, error: "No pending ACP permission request found for task or session." };
    }
    if (requestId && String(requestId) !== String(run.pendingPermission.requestId)) {
      return { ok: false, error: `Permission requestId mismatch (${requestId}).` };
    }

    const decision = {
      ...(cancelled ? { cancelled: true } : {}),
      ...(optionId ? { optionId: String(optionId) } : {}),
      ...(typeof allow === "boolean" ? { allow } : {}),
    };

    if (run.pendingResolveFn) {
      run.pendingResolveFn(decision);
      return {
        ok: true,
        taskId: run.taskId,
        sessionId: run.sessionId,
        requestId: run.pendingPermission?.requestId || requestId,
        decision,
      };
    }

    const resolvedDirect = run.client.resolvePermissionRequest(run.pendingPermission.requestId, {
      optionId:
        optionId ||
        (typeof allow === "boolean"
          ? pickPermissionOption(run.pendingPermission.options, allow ? "allow" : "deny")?.optionId || ""
          : ""),
      cancelled: Boolean(cancelled),
    });
    return {
      ok: resolvedDirect,
      taskId: run.taskId,
      sessionId: run.sessionId,
      requestId: run.pendingPermission?.requestId || requestId,
    };
  }

  /**
   * Cancel an active ACP task via standard `session/cancel`.
   */
  async cancelTask(taskId, { sessionId = "" } = {}) {
    let run = taskId ? this.taskRuns.get(String(taskId).trim()) : null;
    if (!run && sessionId) {
      const cleanSid = String(sessionId).trim();
      for (const candidate of this.taskRuns.values()) {
        if (candidate.sessionId === cleanSid || candidate.acpSessionId === cleanSid) {
          run = candidate;
          break;
        }
      }
    }
    if (!run) return false;
    run.cancelled = true;
    run.status = "cancelled";
    if (run.pendingResolveFn) {
      try {
        run.pendingResolveFn({ cancelled: true });
      } catch {}
    }
    try {
      run.client.cancel(run.acpSessionId);
    } catch {}
    if (this.hub?.store) {
      this.hub.store.updateTask(run.taskId, {
        status: "cancelled",
        statusMessage: "Cancelled by user.",
      });
      this._persistTimelineNow(run);
      this._emitChange({ type: "task_updated", taskId: run.taskId, status: "cancelled" });
    }
    return true;
  }

  /**
   * Close all pooled ACP child processes and timers cleanly.
   */
  async close() {
    this.closing = true;
    for (const run of this.taskRuns.values()) {
      run.cancelled = true;
      if (run.flushTimer) {
        clearTimeout(run.flushTimer);
        run.flushTimer = null;
      }
      if (run.pendingResolveFn) {
        try {
          run.pendingResolveFn({ cancelled: true });
        } catch {}
      }
      try {
        run.client.cancel(run.acpSessionId);
      } catch {}
    }
    const entries = [...this.clients.values()];
    this.clients.clear();
    for (const entry of entries) {
      this._clearIdleTimer(entry);
    }
    await Promise.allSettled(entries.map((entry) => entry.client.close()));
  }
}

/**
 * Create a zero-glue standard ACP provider adapter from an `ACP_AGENT_CATALOG` definition.
 */
export function createAcpProvider({ def, env = process.env, homeDir = os.homedir(), acpManager = null } = {}) {
  const engine = String(def?.engine || "").trim().toLowerCase();
  return {
    name: engine,
    probe() {
      const info = detectAcpAgent(def || engine, { env, home: homeDir });
      return {
        engine,
        label: info.label || def?.label || engine,
        available: Boolean(info.acpSupported),
        transport: "acp",
        executable: info.acpBin || "",
        onPath: Boolean(info.onPath),
        source: info.source || "none",
        acpSupported: Boolean(info.acpSupported),
        acpCommand: info.acpCommand || "",
        protocolVersion: info.acpSupported ? info.protocolVersion : null,
        acpRegistryId: info.registryId || "",
      };
    },
    listSessions() {
      return acpManager ? acpManager.listKnownSessions({ engine }) : [];
    },
    async dispatch({
      task,
      prompt,
      cwd,
      sessionId = "",
      modeId = "",
      model = "",
      effort = "",
      policyMode = "default",
      acpCommand = "",
      acpArgs = [],
    }) {
      if (!acpManager) {
        throw new Error(`ACP task manager is not attached for '${engine}'.`);
      }
      return await acpManager.startTask({
        task,
        engine,
        prompt,
        cwd,
        sessionId,
        modeId,
        model,
        effort,
        policyMode,
        acpCommand,
        acpArgs,
      });
    },
  };
}
