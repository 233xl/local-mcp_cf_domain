import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  ISSUE_CODES,
  applyAvailabilityToProbe,
  createStructuredError,
  evaluateEngineAvailability,
  findExecutableOnPath,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import {
  fetchAgyHubModelConfigsCached,
  resolveAntigravityModelAndEffort,
} from "../model-catalog.js";
import { isPidAlive, killProcessTree } from "../process-utils.js";
import {
  readAntigravityWorkspaceMap,
  resolveAntigravityProjectId,
  toAntigravityWorkspaceUri,
  toStandardFileUri,
} from "../projects.js";
import { sanitizeSensitiveText } from "../store.js";
import { appendTaskLogEvent } from "../task-log.js";
import {
  PLATFORM,
  UUID_FIND_RE,
  findBundledAppExecutable,
  findExecutable,
  guardMacAppQuarantine,
  isUuid,
  resolveCwdPath,
} from "./bin-resolve.js";
import { createWindowProbeState, spawnAsyncCli } from "./cli-runner.js";
import {
  DEFAULT_STALE_REPLY_WAIT_WINDOW_MS,
  buildAgentApiEnv,
  buildAgyArgs,
  captureTranscriptBaseline,
  findActiveAntigravityHub,
  inferAntigravityState,
  isTranscriptStillAtBaseline,
  parseAgyStreamLine,
  readAntigravityDefaultPlanModel,
  readTranscriptTail,
  resolveAntigravityBrainDir,
  resolveAntigravityDaemonDir,
} from "./antigravity-transcript.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MISSING_TRANSCRIPT_GRACE_MS = 90_000;
const UUID_CAPTURE_RE = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
const STRUCTURED_CONV_KEY_PATTERNS = [
  new RegExp(`"conversationId"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"cascadeId"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"conversation_id"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
  new RegExp(`"conversation"\\s*:\\s*\\{\\s*"id"\\s*:\\s*"${UUID_CAPTURE_RE}"`, "i"),
];

function extractUuidFromRpcObject(obj) {
  if (!obj || typeof obj !== "object") return "";
  const candidates = [
    obj?.response?.newConversation?.conversationId,
    obj?.response?.sendMessage?.conversationId,
    obj?.newConversation?.conversationId,
    obj?.conversation?.id,
    obj?.conversationId,
    obj?.cascadeId,
    obj?.conversation_id,
  ];
  for (const cand of candidates) {
    const clean = String(cand || "").trim();
    if (isUuid(clean)) return clean;
  }
  return "";
}

function scanJsonObjectsInText(text) {
  const out = [];
  const src = String(text || "");
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < src.length; j += 1) {
      const ch = src[j];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === "\\" && inStr) {
        esc = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const slice = src.slice(i, j + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object") out.push(parsed);
          } catch {}
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

export function isAntigravityRpcEnvelope(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (/^\s*\{\s*"response"\s*:\s*\{\s*"(?:newConversation|sendMessage|startCascade|sendUserCascadeMessage)"\b/i.test(trimmed)) {
    return true;
  }
  for (const obj of scanJsonObjectsInText(trimmed)) {
    if (
      obj?.response &&
      typeof obj.response === "object" &&
      ("newConversation" in obj.response ||
        "sendMessage" in obj.response ||
        "startCascade" in obj.response ||
        "sendUserCascadeMessage" in obj.response)
    ) {
      return true;
    }
  }
  return false;
}

export function extractAntigravityConversationId(stdout, stderr = "") {
  const rawOut = String(stdout || "").trim();
  const combined = `${rawOut}\n${String(stderr || "").trim()}`.trim();
  if (!combined) return "";

  for (const chunk of [rawOut, combined]) {
    if (!chunk) continue;
    try {
      const parsed = JSON.parse(chunk);
      const id = extractUuidFromRpcObject(parsed);
      if (id) return id;
    } catch {}
  }

  for (const chunk of [rawOut, combined]) {
    if (!chunk) continue;
    for (const line of chunk.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(t);
        const id = extractUuidFromRpcObject(parsed);
        if (id) return id;
      } catch {}
    }
    for (const obj of scanJsonObjectsInText(chunk)) {
      const id = extractUuidFromRpcObject(obj);
      if (id) return id;
    }
  }

  for (const re of STRUCTURED_CONV_KEY_PATTERNS) {
    const m = combined.match(re);
    if (m && isUuid(m[1])) return m[1];
  }

  // Only fall back to bare UUID matching for plain non-JSON CLI text; never pull UUIDs out of echoed prompt/URL JSON payloads.
  if (!isAntigravityRpcEnvelope(combined) && !/"prompt"\s*:/.test(combined) && !combined.includes("{")) {
    const bare = combined.match(UUID_FIND_RE);
    if (bare && isUuid(bare[0])) return bare[0];
  }
  return "";
}

export function createAntigravityAdapter({
  findLsExe: findLsExeOverride,
  findAgyCli: findAgyCliOverride,
  findActiveHub: findActiveHubOverride,
  brainDir: brainDirOverride,
  homeDir: homeDirOverride,
  env: envOverride,
  execAgentApi: execAgentApiOverride,
  fetchImpl: fetchOverride,
  spawnCli: spawnCliOverride,
  now: nowOverride,
  staleReplyWaitWindowMs = DEFAULT_STALE_REPLY_WAIT_WINDOW_MS,
  missingTranscriptGraceMs = DEFAULT_MISSING_TRANSCRIPT_GRACE_MS,
  cuaClient,
  checkQuarantine,
  hubConfigs: hubConfigsOverride = null,
  agyModels: agyModelsOverride = null,
  resolveLiveHubCatalog = typeof findActiveHubOverride !== "function" && typeof fetchOverride !== "function",
} = {}) {
  const winState = createWindowProbeState("antigravity", { cuaClient });
  const getNow = typeof nowOverride === "function" ? nowOverride : () => Date.now();
  const runFetch = typeof fetchOverride === "function" ? fetchOverride : fetch;
  const resolvedHomeDir = homeDirOverride || os.homedir();
  const effectiveEnv = envOverride || process.env;
  const resolveDaemonDir = () => resolveAntigravityDaemonDir(resolvedHomeDir);
  const resolveBrainDir = () => brainDirOverride || resolveAntigravityBrainDir(resolvedHomeDir);
  const findActiveHub = () =>
    typeof findActiveHubOverride === "function" ? findActiveHubOverride() : findActiveAntigravityHub(resolveDaemonDir());
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;

  const resolveModelForCall = async ({ model = "", effort = "", activeHub = null, allowDefaultFallback = true } = {}) => {
    let resolved = resolveAntigravityModelAndEffort({
      model,
      effort,
      homeDir: resolvedHomeDir,
      env: effectiveEnv,
      hubConfigs: hubConfigsOverride,
      agyModels: agyModelsOverride,
      allowDefaultFallback,
    });
    const isShortAlias = ["pro", "flash", "flash_lite"].includes(String(resolved.slugModel || "").toLowerCase());
    const needsHubEnrich =
      Boolean(activeHub) &&
      Boolean(resolveLiveHubCatalog) &&
      !hubConfigsOverride &&
      ((!resolved.slugModel && !resolved.enumModel && allowDefaultFallback) ||
        (Boolean(resolved.enumModel) && !resolved.slugModel) ||
        (Boolean(resolved.slugModel) && !resolved.enumModel && !isShortAlias));
    if (needsHubEnrich) {
      const liveHubConfigs = await fetchAgyHubModelConfigsCached(resolvedHomeDir, {
        hub: activeHub,
        fetchImpl: runFetch,
        timeoutMs: 1500,
      }).catch(() => null);
      if (liveHubConfigs) {
        resolved = resolveAntigravityModelAndEffort({
          model,
          effort,
          homeDir: resolvedHomeDir,
          env: effectiveEnv,
          hubConfigs: liveHubConfigs,
          agyModels: agyModelsOverride,
          allowDefaultFallback,
        });
      }
    }
    return resolved;
  };

  const findLsExe = () => {
    if (typeof findLsExeOverride === "function") return findLsExeOverride();
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const extras =
      PLATFORM === "win32"
        ? [path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe")]
        : [
            "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
            "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server",
          ];
    return findExecutable(["language_server"], extras);
  };

  const findAgyCli = () => {
    if (typeof findAgyCliOverride === "function") return findAgyCliOverride();
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const extras = [
      process.env.AGY_BIN || "",
      ...(PLATFORM === "win32"
        ? [path.join(localAppData, "agy", "bin", "agy.exe")]
        : [path.join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
    ];
    return findExecutable(["agy"], extras);
  };

  const postConnectRpc = async (hub, servicePath, csrfHeader, errorPrefix, method, payload = {}, timeoutMs = 15_000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await runFetch(`http://127.0.0.1:${hub.httpPort}/${servicePath}/${method}`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          [csrfHeader]: hub.csrfToken,
          "connect-protocol-version": "1",
        },
        body: JSON.stringify(payload || {}),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new Error(`${errorPrefix} ${method} HTTP ${res.status}: ${errBody.slice(0, 200)}`);
      }
      if (typeof res.text === "function") {
        const rawText = await res.text();
        if (!rawText || !rawText.trim()) return {};
        try {
          return JSON.parse(rawText);
        } catch (err) {
          throw new Error(`${errorPrefix} ${method} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (typeof res.json === "function") {
        return await res.json();
      }
      return {};
    } finally {
      clearTimeout(timer);
    }
  };

  const callConnectRpc = (hub, method, payload = {}, timeoutMs = 15_000) =>
    postConnectRpc(hub, "exa.language_server_pb.LanguageServerService", "x-codeium-csrf-token", "ConnectRPC", method, payload, timeoutMs);

  const callConversationRpc = (hub, method, payload = {}, timeoutMs = 20_000) =>
    postConnectRpc(hub, "product.v1.ConversationService", "x-antigravity-csrf-token", "ConversationService", method, payload, timeoutMs);

  const runAgentApi = async (args, timeoutMs = 20_000) => {
    const lsExe = findLsExe();
    if (!lsExe) {
      throw new Error("Antigravity language_server binary not found on this machine.");
    }
    const hub = findActiveHub();
    if (!hub) {
      throw new Error("Antigravity is not running (no active daemon hub found).");
    }
    await guardMacAppQuarantine({ engine: "antigravity", bin: lsExe, checkQuarantine, allowCuaFallback: false });
    const env = buildAgentApiEnv(hub);
    const runner = execAgentApiOverride || ((file, execArgs, opts) => execFileAsync(file, execArgs, { windowsHide: true, ...(opts || {}) }));
    const { stdout, stderr } = await runner(lsExe, ["agentapi", ...args], {
      env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }).catch((err) => {
      const detail = sanitizeSensitiveText(String(err?.stderr || err?.stdout || err?.message || "").replaceAll(hub.csrfToken, "[REDACTED]"))
        .trim()
        .slice(0, 240);
      throw new Error(detail ? `Agent API request failed: ${detail}` : "Agent API request failed.");
    });
    return {
      stdout: sanitizeSensitiveText(String(stdout || "").replaceAll(hub.csrfToken, "[REDACTED]")),
      stderr: sanitizeSensitiveText(String(stderr || "").replaceAll(hub.csrfToken, "[REDACTED]")),
    };
  };

  return {
    name: "antigravity",
    supportsPush: true,
    usesCustomSpawnCli: typeof spawnCliOverride === "function",

    captureBaseline(targetId) {
      return captureTranscriptBaseline(targetId, resolveBrainDir(), getNow());
    },

    async refreshProbe(opts) {
      await winState.refresh(opts);
    },

    probe() {
      const lsExe = findLsExe();
      const agyCli = findAgyCli();
      const desktopExe = lsExe || findBundledAppExecutable("antigravity");
      const hub = lsExe ? findActiveHub() : null;
      const agentApiReady = Boolean(lsExe && hub);
      const win = winState.get();
      const windowDetected = Boolean(agentApiReady || win.detected);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const desktopRunning = Boolean(hub || win.detected);
      const available = Boolean(agentApiReady || agyCli || windowDetected);
      const transport = agentApiReady ? "agentapi" : agyCli ? "agy_cli" : windowDetected ? "cua_ui" : "none";
      const baseProbe = {
        engine: "antigravity",
        available,
        installed: Boolean(desktopExe || agyCli || windowDetected),
        running: desktopRunning,
        cliInstalled: Boolean(agyCli),
        cliReady: Boolean(agyCli),
        desktopInstalled,
        desktopRunning,
        supportsPush: available,
        foregroundPush: Boolean(agentApiReady || windowDetected),
        queueSupported: agentApiReady,
        bundledBin: Boolean(lsExe || agyCli),
        windowDetected,
        hasAgyCli: Boolean(agyCli),
        executable: agentApiReady ? lsExe : agyCli || desktopExe || "",
        dataDir: resolveDaemonDir(),
        transport,
        foregroundHint: agentApiReady
          ? "Live foreground push via Antigravity desktop agentapi"
          : agyCli
          ? "Background headless execution via agy CLI (desktop daemon not running)"
          : desktopInstalled
          ? "Antigravity installed; start desktop app to enable foreground push"
          : "Antigravity not installed",
        detail: agentApiReady && agyCli
          ? "Antigravity desktop agentapi (foreground) & agy CLI ready"
          : agentApiReady
          ? "Active Antigravity desktop daemon ready (agentapi)"
          : agyCli
          ? "Antigravity agy CLI ready (headless fallback)"
          : desktopInstalled
          ? "Antigravity installed but daemon not running"
          : "Antigravity not installed",
      };
      const onPath = agyCli ? Boolean(findExecutableOnPath(["agy"])) : true;
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath,
        cliEntry: agyCli || "",
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },

    listSessions({ limit = 10 } = {}) {
      const brainDir = resolveBrainDir();
      if (!existsSync(brainDir)) return [];
      const agentApiReady = Boolean(findLsExe() && findActiveHub());
      const agyCli = findAgyCli();
      const pushReady = Boolean(agentApiReady || agyCli);
      let dirs = [];
      try {
        dirs = readdirSync(brainDir)
          .filter((name) => isUuid(name))
          .map((name) => {
            const full = path.join(brainDir, name);
            const st = statSync(full);
            return { id: name, full, mtimeMs: st.mtimeMs, isDir: st.isDirectory() };
          })
          .filter((d) => d.isDir)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, Math.max(1, Math.min(Number(limit) || 10, 30)));
      } catch {
        return [];
      }

      const nowMs = getNow();
      const wsMap = readAntigravityWorkspaceMap(path.dirname(brainDir));
      return dirs.map((d) => {
        const { entries, mtimeMs } = readTranscriptTail(d.id, 8, brainDir);
        const inferred = inferAntigravityState(entries, mtimeMs || d.mtimeMs, nowMs);
        const busyState = inferred.status === "working" ? "busy" : inferred.status === "input_required" ? "waiting" : "idle";
        const wsInfo = wsMap.get(d.id);
        return {
          id: `antigravity:${d.id}`,
          agentId: `ag:${d.id.slice(0, 8)}`,
          sessionId: d.id,
          engine: "antigravity",
          ...(wsInfo?.cwd ? { cwd: wsInfo.cwd, projectName: wsInfo.projectName } : {}),
          status: busyState,
          supportsPush: pushReady,
          foregroundPush: agentApiReady,
          queueSupported: agentApiReady,
          transport: agentApiReady ? "agentapi" : agyCli ? "agy_cli" : "none",
          updatedAt: new Date(mtimeMs || d.mtimeMs).toISOString(),
          preview: inferred.summary.slice(0, 140),
        };
      });
    },

    listSessionIds({ limit = 200 } = {}) {
      const brainDir = resolveBrainDir();
      if (!existsSync(brainDir)) return [];
      const maxItems = Math.max(1, Math.min(Number(limit) || 200, 500));
      try {
        return readdirSync(brainDir)
          .filter((name) => isUuid(name))
          .map((name) => {
            const full = path.join(brainDir, name);
            try {
              const st = statSync(full);
              return st.isDirectory()
                ? {
                    id: `antigravity:${name}`,
                    sessionId: name,
                    engine: "antigravity",
                    updatedAt: new Date(st.mtimeMs).toISOString(),
                    mtimeMs: st.mtimeMs,
                  }
                : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, maxItems)
          .map(({ mtimeMs: _ignored, ...rest }) => rest);
      } catch {
        return [];
      }
    },

    async registerWorkspace(projectDir) {
      const activeHub = findActiveHub();
      if (!activeHub || !projectDir) return null;
      const resolvedDir = resolveCwdPath(projectDir);
      const stdUri = toStandardFileUri(resolvedDir);
      const ok = await callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: resolvedDir })
        .then(() => true)
        .catch(() =>
          callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: stdUri })
            .then(() => true)
            .catch(() => false)
        );
      return ok ? { ok: true, workspace: resolvedDir } : null;
    },

    async dispatch({ prompt, cwd, title = "MCP Agent Task", model = "", effort = "", profile = "", mode = "", headless = false, taskId, store }) {
      const lsExe = findLsExe();
      const activeHub = findActiveHub();
      const agentApiReady = Boolean(lsExe && activeHub);
      const agyCli = findAgyCli();
      const resolvedModel = await resolveModelForCall({
        model,
        effort,
        activeHub,
        allowDefaultFallback: true,
      });

      const startProjectScopedForeground = async () => {
        if (cwd && activeHub) {
          const resolvedDir = resolveCwdPath(cwd);
          const agyUri = toAntigravityWorkspaceUri(resolvedDir);
          const stdUri = toStandardFileUri(resolvedDir);
          const projectId = resolveAntigravityProjectId(resolvedDir, resolvedHomeDir);

          // Tier 1: Antigravity 2.0 official ConversationService/CreateConversation (binds projectId + model atomically).
          // When only an unmapped MODEL_PLACEHOLDER_* enum is known without a readable slug, route to Tier 2 so the exact enum is honored.
          if (projectId && (resolvedModel.slugModel || !resolvedModel.enumModel)) {
            try {
              const createPayload = {
                projectId,
                title: title || "MCP Agent Task",
                ...(resolvedModel.slugModel ? { model: resolvedModel.slugModel } : {}),
                prompt: [{ text: prompt }],
              };
              const convRes = await callConversationRpc(
                activeHub,
                "CreateConversation",
                createPayload,
                20_000
              );
              const convId = String(convRes?.conversation?.id || "").trim();
              if (convId) {
                return {
                  sessionId: convId,
                  projectId,
                  workspaceUri: agyUri,
                  cwd: resolvedDir,
                  status: "working",
                  statusMessage: `Antigravity project conversation started (${convId.slice(0, 8)})`,
                  remoteStopSupported: true,
                  transport: "agentapi_connectrpc",
                  foregroundVisible: true,
                };
              }
            } catch {
              // Fall through to legacy StartCascade or agentapi CLI if ConversationService is unavailable.
            }
          }

          // Tier 2: Legacy StartCascade + SendUserCascadeMessage when a valid MODEL_* planModel is available (including bidirectional slug -> enum mapping).
          // Never send bare SendUserCascadeMessage without plannerConfig.planModel because it returns async HTTP 200
          // and then fails executor construction 1ms later with "plan model not specified".
          const enumPlanModel =
            resolvedModel.enumModel ||
            (!String(model || "").trim() ? readAntigravityDefaultPlanModel(resolvedHomeDir) : "");

          if (enumPlanModel) {
            try {
              await callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: resolvedDir }).catch(() =>
                callConnectRpc(activeHub, "AddTrackedWorkspace", { workspace: stdUri }).catch(() => null)
              );
              const startPayload = {
                source: "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE",
                workspaceUris: [agyUri],
                overrideWorkspaceUris: [agyUri],
                metadata: { ideName: "antigravity" },
                requestedModel: { model: enumPlanModel },
              };
              const startRes = await callConnectRpc(activeHub, "StartCascade", startPayload, 15_000);
              const cascadeId = String(startRes?.cascadeId || "").trim();
              if (cascadeId) {
                try {
                  await callConnectRpc(
                    activeHub,
                    "SendUserCascadeMessage",
                    {
                      cascadeId,
                      items: [{ text: prompt }],
                      metadata: { ideName: "antigravity" },
                      cascadeConfig: {
                        plannerConfig: {
                          planModel: enumPlanModel,
                        },
                      },
                    },
                    20_000
                  );
                } catch {
                  try {
                    const fallbackSendArgs = [
                      "send-message",
                      `--title=${title || "MCP Agent Task"}`,
                      "--as-user",
                    ];
                    if (resolvedModel.slugModel) fallbackSendArgs.push(`--model=${resolvedModel.slugModel}`);
                    fallbackSendArgs.push(cascadeId, prompt);
                    await runAgentApi(fallbackSendArgs, 20_000);
                  } catch {
                    await runAgentApi(
                      ["send-message", `--title=${title || "MCP Agent Task"}`, cascadeId, prompt],
                      20_000
                    );
                  }
                }
                return {
                  sessionId: cascadeId,
                  workspaceUri: agyUri,
                  cwd: resolvedDir,
                  status: "working",
                  statusMessage: `Antigravity project conversation started (${cascadeId.slice(0, 8)})`,
                  remoteStopSupported: true,
                  transport: "agentapi_connectrpc",
                  foregroundVisible: true,
                };
              }
            } catch {
              // Fall through to agentapi CLI new-conversation if direct ConnectRPC is rejected.
            }
          }
        }

        const args = ["new-conversation", `--title=${title || "MCP Agent Task"}`];
        if (resolvedModel.slugModel) args.push(`--model=${resolvedModel.slugModel}`);
        if (profile) args.push(`--profile=${profile}`);
        args.push(prompt);
        const { stdout, stderr } = await runAgentApi(args, 25_000);
        const combined = `${stdout}\n${stderr}`.trim();
        const sessionId = extractAntigravityConversationId(stdout, stderr);
        if (!sessionId) {
          throw new Error(`Antigravity new-conversation did not return a conversation ID: ${combined.slice(0, 240)}`);
        }
        return {
          sessionId,
          status: "working",
          statusMessage: `Antigravity foreground conversation started (${sessionId.slice(0, 8)})`,
          remoteStopSupported: Boolean(findActiveHub()),
          transport: "agentapi",
          foregroundVisible: true,
        };
      };

      if (!headless && agentApiReady) {
        try {
          return await startProjectScopedForeground();
        } catch (err) {
          if (!agyCli) throw err;
        }
      }

      if (agyCli && taskId && store) {
        await guardMacAppQuarantine({ engine: "antigravity", bin: agyCli, checkQuarantine, allowCuaFallback: false });
        const targetCwd = cwd || process.cwd();
        const args = buildAgyArgs({
          prompt,
          model: resolvedModel.slugModel,
          effort: resolvedModel.effort,
          profile,
          mode,
          cwd: targetCwd,
        });
        const child = runSpawnCli({
          bin: agyCli,
          args,
          cwd: targetCwd,
          taskId,
          store,
          parseLine: parseAgyStreamLine,
        });
        return {
          pid: child.pid || null,
          status: "working",
          statusMessage: "Antigravity agy CLI task started",
          remoteStopSupported: true,
          transport: "agy_cli",
          foregroundVisible: false,
        };
      }

      if (!agentApiReady) {
        throw new Error("Antigravity desktop daemon is not running and agy CLI is unavailable.");
      }

      return await startProjectScopedForeground();
    },

    async inspect(task) {
      if (task.pid) {
        if (isPidAlive(task.pid)) {
          return { status: "working", statusMessage: "Antigravity agy CLI is running" };
        }
        const nowMs = getNow();
        const tail = task.sessionId ? readTranscriptTail(task.sessionId, 16, resolveBrainDir()) : { entries: [], mtimeMs: 0 };
        const inferred = inferAntigravityState(tail.entries || [], tail.mtimeMs || 0, nowMs);
        if (
          task.sessionId &&
          inferred.status === "completed" &&
          !isTranscriptStillAtBaseline(tail, inferred, task, nowMs, staleReplyWaitWindowMs)
        ) {
          return {
            status: "completed",
            pid: null,
            statusMessage: "Antigravity CLI turn completed",
            result: { summary: inferred.summary, sessionId: task.sessionId },
          };
        }
        return {
          status: "failed",
          pid: null,
          statusMessage: "Antigravity CLI process exited before completion",
          error: { code: -32000, message: "Antigravity CLI process is no longer running." },
        };
      }
      if (!task.sessionId) {
        return { status: task.status, statusMessage: task.statusMessage };
      }
      let metadataText = "";
      try {
        const { stdout } = await runAgentApi(["get-conversation-metadata", task.sessionId], 10_000);
        metadataText = stdout.trim();
      } catch {
        // Fallback purely to transcript if metadata call fails transiently.
      }
      const nowMs = getNow();
      const tail = readTranscriptTail(task.sessionId, 16, resolveBrainDir());
      const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs);
      const runningHint = /"running"\s*:\s*true|STATUS_RUNNING|in_progress/i.test(metadataText);
      const waitingMetaHint = /"status"\s*:\s*"(?:waiting|waiting_approval|input_required)"|WAITING_FOR_USER|STATUS_WAITING|"pending_?approval"\s*:\s*true/i.test(metadataText);
      const hadExistingTranscript = Boolean(
        (Number.isFinite(task.baselineMtimeMs) && Number(task.baselineMtimeMs) > 0) ||
          (Number.isFinite(task.baselineLineCount) && Number(task.baselineLineCount) > 0) ||
          (Number.isFinite(task.baselineSize) && Number(task.baselineSize) > 0) ||
          task.baselineTailFingerprint ||
          task.baselinePlannerFingerprint ||
          task.baselineSummary
      );
      if (!hadExistingTranscript && tail.entries.length === 0) {
        const dispatchedAtMs = Number.isFinite(task.dispatchedAtMs)
          ? Number(task.dispatchedAtMs)
          : Date.parse(task.createdAt || "") || 0;
        const elapsedMs = dispatchedAtMs > 0 ? Math.max(0, nowMs - dispatchedAtMs) : 0;
        const maxHardWaitMs = Math.max(missingTranscriptGraceMs * 4, 300_000);
        if ((!runningHint && !waitingMetaHint && elapsedMs >= missingTranscriptGraceMs) || elapsedMs >= maxHardWaitMs) {
          return {
            status: "failed",
            statusMessage: "Antigravity session did not start (no transcript found)",
            error: {
              code: -32000,
              message: "Antigravity conversation produced no transcript within the startup grace window.",
            },
          };
        }
      }

      if (isTranscriptStillAtBaseline(tail, inferred, task, nowMs, staleReplyWaitWindowMs)) {
        return {
          status: "working",
          statusMessage: "Waiting for Antigravity session to start new turn",
        };
      }

      let status = inferred.status;
      if (waitingMetaHint && status !== "completed") {
        status = "input_required";
      } else if (runningHint && status === "completed") {
        status = "working";
      }

      if (status === "completed") {
        return {
          status: "completed",
          statusMessage: "Antigravity turn completed",
          result: {
            summary: inferred.summary,
            sessionId: task.sessionId,
          },
        };
      }
      if (status === "input_required") {
        return {
          status: "input_required",
          statusMessage: inferred.summary.slice(0, 200) || "Waiting for user input",
          inputRequests: inferred.inputRequests || {
            approval: {
              kind: "approval",
              summary: inferred.summary.slice(0, 200) || "Antigravity waiting for user confirmation",
            },
          },
        };
      }
      return {
        status: "working",
        statusMessage: inferred.summary.slice(0, 200) || "Antigravity conversation is running",
      };
    },

    async getSessionStatus(sessionId) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid || !isUuid(cleanSid)) {
        return { status: "idle", busy: false, waiting: false };
      }
      let metaRunning = false;
      let metaWaiting = false;
      let metaKnownIdle = false;
      const hasBrainDir = existsSync(path.join(resolveBrainDir(), cleanSid));
      if (hasBrainDir && findLsExe() && findActiveHub()) {
        try {
          const { stdout } = await runAgentApi(["get-conversation-metadata", cleanSid], 5_000);
          const text = String(stdout || "").trim();
          metaRunning = /"running"\s*:\s*true|STATUS_RUNNING|in_progress/i.test(text);
          metaWaiting = /"status"\s*:\s*"(?:waiting|waiting_approval|input_required)"|WAITING_FOR_USER|STATUS_WAITING|"pending_?approval"\s*:\s*true/i.test(text);
          metaKnownIdle = /"running"\s*:\s*false/i.test(text) && !metaWaiting;
        } catch {
          // Probe falls back to transcript state below.
        }
      }
      if (metaWaiting) {
        return { status: "waiting", busy: true, waiting: true, reason: "antigravity metadata waiting confirmation" };
      }
      if (metaRunning) {
        return { status: "busy", busy: true, waiting: false, reason: "antigravity metadata running" };
      }

      const nowMs = getNow();
      const tail = readTranscriptTail(cleanSid, 16, resolveBrainDir());
      if (tail.entries.length > 0) {
        const inferred = inferAntigravityState(tail.entries, tail.mtimeMs, nowMs);
        if (inferred.status === "input_required" && nowMs - tail.mtimeMs < 86_400_000) {
          return { status: "waiting", busy: true, waiting: true, reason: "antigravity transcript input_required" };
        }
        if (inferred.status === "working" && !metaKnownIdle && tail.mtimeMs > 0 && nowMs - tail.mtimeMs < 120_000) {
          return { status: "busy", busy: true, waiting: false, reason: "antigravity transcript active" };
        }
      }
      return { status: "idle", busy: false, waiting: false };
    },

    async pushMessage({
      targetId,
      title = "External Notification",
      message,
      cwd = "",
      model = "",
      effort = "",
      asUser = true,
      headless = false,
      taskId = null,
      store = null,
    }) {
      const cleanTargetId = String(targetId || "").trim();
      if (!cleanTargetId) {
        await winState.refresh();
        if (winState.get().detected && cuaClient) {
          return await pushViaCua({ engine: "antigravity", message, title, cuaClient });
        }
        throw createStructuredError("Antigravity pushMessage requires a full UUID conversation ID (got '<empty>').", {
          engine: "antigravity",
          issue: "invalid_session_id",
          nextStep:
            "Run agent_list (include_sessions=true) to retrieve the full sessionId UUID, or pass a unique ag:<shortId> prefix via agent_dispatch / agent_notify.",
        });
      }
      if (!isUuid(cleanTargetId)) {
        throw createStructuredError(
          `Antigravity pushMessage requires a full UUID conversation ID (got '${cleanTargetId}').`,
          {
            engine: "antigravity",
            issue: "invalid_session_id",
            nextStep:
              "Run agent_list (include_sessions=true) to retrieve the full sessionId UUID, or pass a unique ag:<shortId> prefix via agent_dispatch / agent_notify.",
          }
        );
      }

      const baseline = captureTranscriptBaseline(cleanTargetId, resolveBrainDir(), getNow());
      const activeHub = findActiveHub();
      const agentApiReady = Boolean(findLsExe() && activeHub);
      const agyCli = findAgyCli();
      const hasExplicitModelOrEffort = Boolean(String(model || "").trim() || String(effort || "").trim());
      const resolvedFollowUp = hasExplicitModelOrEffort
        ? await resolveModelForCall({
            model,
            effort,
            activeHub,
            allowDefaultFallback: Boolean(String(effort || "").trim()),
          })
        : { slugModel: "", effort: "" };

      const sendViaAgentApi = async () => {
        const cleanTitle = title || "External Notification";
        const wantAsUser = asUser !== false;
        if (wantAsUser) {
          const asUserArgs = ["send-message", `--title=${cleanTitle}`, "--as-user"];
          if (resolvedFollowUp.slugModel) asUserArgs.push(`--model=${resolvedFollowUp.slugModel}`);
          asUserArgs.push(cleanTargetId, message);
          try {
            const { stdout, stderr } = await runAgentApi(asUserArgs, 20_000);
            const rawOut = `${stdout}\n${stderr}`.trim();
            return {
              delivered: true,
              transport: "agentapi",
              foregroundVisible: true,
              asUser: true,
              output: isAntigravityRpcEnvelope(rawOut)
                ? `Dispatched message to Antigravity (${cleanTargetId.slice(0, 8)})`
                : rawOut.slice(0, 400),
              baseline,
            };
          } catch {
            // Older language_server or non-sidecar context may reject --as-user; retry without it.
          }
        }
        const { stdout, stderr } = await runAgentApi(
          ["send-message", `--title=${cleanTitle}`, cleanTargetId, message],
          20_000
        );
        const rawOut = `${stdout}\n${stderr}`.trim();
        return {
          delivered: true,
          transport: "agentapi",
          foregroundVisible: true,
          asUser: false,
          output: isAntigravityRpcEnvelope(rawOut)
            ? `Dispatched message to Antigravity (${cleanTargetId.slice(0, 8)})`
            : rawOut.slice(0, 400),
          baseline,
        };
      };

      if (!headless && cleanTargetId && agentApiReady) {
        try {
          return await sendViaAgentApi();
        } catch (err) {
          if (err?.issue === ISSUE_CODES.QUARANTINED && !agyCli) {
            await winState.refresh();
            if (winState.get().detected) {
              return await pushViaCua({ engine: "antigravity", message, title, cuaClient });
            }
            throw err;
          }
          if (!agyCli) throw err;
        }
      }

      if (agyCli && cleanTargetId) {
        const guard = await guardMacAppQuarantine({
          engine: "antigravity",
          bin: agyCli,
          checkQuarantine,
          winState,
          cuaClient,
          message,
          title,
          allowCuaFallback: true,
        });
        if (guard.cuaResult) return guard.cuaResult;
        const payload = title ? `[${title}]\n${message}` : message;
        const args = buildAgyArgs({
          prompt: payload,
          model: resolvedFollowUp.slugModel,
          effort: resolvedFollowUp.effort,
          conversationId: cleanTargetId,
        });
        const child = runSpawnCli({
          bin: agyCli,
          args,
          cwd: cwd || process.cwd(),
          taskId: taskId && store ? taskId : null,
          store: taskId && store ? store : null,
          parseLine: parseAgyStreamLine,
        });
        if (child?.pid) {
          return {
            delivered: true,
            transport: "agy_cli",
            foregroundVisible: false,
            pid: child.pid,
            output: `Dispatched follow-up via agy CLI (pid=${child.pid})`,
            baseline,
          };
        }
        throw new Error("Antigravity agy CLI failed to spawn.");
      }

      return sendViaAgentApi();
    },

    async cancel(task, reason = "") {
      if (task?.logPath) {
        appendTaskLogEvent(task.logPath, "cancel", reason || "Cancelled by caller");
      }
      const sessionId = String(task?.sessionId || "").trim();
      if (task?.pid) {
        const killed = await killProcessTree(task.pid);
        if (killed || !isUuid(sessionId)) {
          return { processKilled: killed, remoteStopSupported: true };
        }
      }
      const activeHub = findActiveHub();
      if (sessionId && isUuid(sessionId) && activeHub) {
        try {
          await callConnectRpc(activeHub, "CancelCascadeInvocation", { cascadeId: sessionId }, 10_000);
          return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
        } catch {
          try {
            await callConnectRpc(
              activeHub,
              "CancelCascade",
              { cascadeId: sessionId, reason: reason || "Stopped from Web UI" },
              10_000
            );
            return { processKilled: true, remoteStopSupported: true, transport: "connect_rpc" };
          } catch {
            // Fall through to agentapi message fallback if Connect-RPC cancellation fails.
          }
        }
      }
      if (sessionId && reason) {
        await runAgentApi(
          ["send-message", "--title=Task Cancelled", sessionId, `[Cancelled] ${reason}`],
          10_000
        ).catch(() => {});
      }
      return {
        processKilled: false,
        remoteStopSupported: false,
      };
    },
  };
}
