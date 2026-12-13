import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectZCodeCliAuth,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import {
  normalizeEffortToken,
  resolveEngineDefaultEffortOverride,
  resolveEngineDefaultModelOverride,
} from "../model-catalog.js";
import {
  deliverZCodeInboxMessage,
  listArmedZCodeSessions,
  readArmedZCodeSession,
  resolveZCodeInboxRoot,
} from "../zcode-inbox.js";
import {
  createBinResolver,
  findBundledAppExecutable,
  findBundledZCodeCandidates,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";
import {
  buildZCodeOverlayConfig,
  generateZCodeSessionId,
  lookupZCodeSessionMeta,
  prepareZCodeCliRuntime,
  runZCodeAppServerTurn,
  supportsZCodeAppServer,
  syncZCodeTasksIndex,
} from "./zcode-app-server.js";

export {
  buildZCodeOverlayConfig,
  generateZCodeSessionId,
  lookupZCodeSessionMeta,
  prepareZCodeCliRuntime,
  supportsZCodeAppServer,
  syncZCodeTasksIndex,
};

export function parseZCodeLine(line, state, stream = "stdout") {
  const raw = String(line || "").trim();
  if (!raw) return;
  let textForCheck = raw;
  try {
    const obj = JSON.parse(raw);
    const sid = obj.sessionId || obj.session_id || obj.session?.id || obj.payload?.sessionId;
    if (typeof sid === "string" && sid.trim()) state.sessionId = sid.trim();
    if (typeof obj.result === "string" && obj.result) state.finalMessage = obj.result;
    else if (typeof obj.response === "string" && obj.response) state.finalMessage = obj.response;
    else if (typeof obj.payload?.response === "string" && obj.payload.response) state.finalMessage = obj.payload.response;
    else if (typeof obj.text === "string" && obj.text) state.finalMessage = obj.text;
    else if (typeof obj.delta?.text === "string" && obj.delta.text) {
      state.finalMessage = `${state.finalMessage || ""}${obj.delta.text}`;
    } else if (typeof obj.payload?.delta === "string" && obj.payload.delta) {
      state.finalMessage = `${state.finalMessage || ""}${obj.payload.delta}`;
    } else if (typeof obj.part?.text === "string" && obj.part.text) {
      state.finalMessage = obj.part.text;
    } else if (typeof obj.payload?.text === "string" && obj.payload.text) {
      state.finalMessage = obj.payload.text;
    } else if (typeof obj.message === "string" && obj.message && obj.type !== "error") {
      state.finalMessage = obj.message;
    }
    const errText =
      typeof obj.error === "string"
        ? obj.error
        : typeof obj.error?.message === "string"
        ? obj.error.message
        : typeof obj.payload?.error?.message === "string"
        ? obj.payload.error.message
        : obj.type === "error" && typeof obj.message === "string"
        ? obj.message
        : "";
    if (errText) textForCheck = `${textForCheck} ${errText}`;
  } catch {
    if (stream === "stdout") {
      state.finalMessage = state.finalMessage ? `${state.finalMessage}\n${raw}` : raw;
    }
  }

  if (
    /select a model before sending a message|no default model|not logged in|authentication required|zcode login/i.test(
      textForCheck
    )
  ) {
    state.abortError =
      "ZCode CLI is not logged in or has no default model configured. Run 'zcode login bigmodel' first, or message an armed zcode_inbox session.";
    return;
  }
  if (/usage limit reached/i.test(textForCheck)) {
    state.abortError = `ZCode model provider quota reached: ${textForCheck.slice(0, 240)}`;
    return;
  }
  if (/\b429\b|rate.?limit|too many requests|quota exceeded/i.test(textForCheck)) {
    state.rateLimitCount = (state.rateLimitCount || 0) + 1;
    if (state.rateLimitCount >= 3) {
      state.abortError =
        "ZCode CLI hit repeated 429 rate-limit retries (likely using an unauthenticated/fallback model). Run 'zcode login bigmodel' first, or message an armed zcode_inbox session.";
    }
  }
}

export function createZCodeAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  cuaClient,
  inboxRoot: inboxRootOverride,
  inboxWaitMs,
  env: envOverride,
  homeDir: homeDirOverride,
  checkQuarantine,
} = {}) {
  const winState = createWindowProbeState("zcode", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveZCodeBin = createBinResolver({
    findBinOverride,
    names: ["zcode"],
    extraCandidates: () => findBundledZCodeCandidates({ home: effectiveHome, env: effectiveEnv }),
    env: effectiveEnv,
    home: effectiveHome,
    allowEverything: false,
  });
  const findBin = () => resolveZCodeBin().path;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const skipImplicitInboxScan =
    inboxRootOverride === undefined &&
    !process.env.ZCODE_INBOX_ROOT &&
    (typeof findBinOverride === "function" || typeof spawnCliOverride === "function");
  const effectiveInboxRoot = skipImplicitInboxScan ? "" : resolveZCodeInboxRoot(inboxRootOverride, effectiveHome);

  return {
    name: "zcode",
    supportsPush: true,
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    resolveSessionCwd(sessionId) {
      const meta = lookupZCodeSessionMeta(effectiveHome, sessionId);
      return meta?.cwd || "";
    },
    probe() {
      const binRes = resolveZCodeBin();
      const bin = binRes.path;
      const desktopExe = typeof findBinOverride === "function" ? "" : findBundledAppExecutable("zcode", { home: effectiveHome, env: effectiveEnv });
      const dataDir = path.join(effectiveHome, ".zcode");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const armedSessions = effectiveInboxRoot ? listArmedZCodeSessions({ inboxRoot: effectiveInboxRoot }) : [];
      const inboxArmed = armedSessions.length > 0;
      const zcodeAuth = bin ? inspectZCodeCliAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && zcodeAuth?.loggedIn && zcodeAuth?.configured);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const available = Boolean(inboxArmed || cliReady || windowDetected || bin);
      const transport = inboxArmed
        ? "zcode_inbox"
        : cliReady
        ? "zcode_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? "zcode_cli"
        : "inbox";
      const baseProbe = {
        engine: "zcode",
        available,
        installed: Boolean(inboxArmed || bin || desktopExe || windowDetected),
        running: Boolean(inboxArmed || windowDetected),
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning: windowDetected,
        supportsPush: available,
        foregroundPush: Boolean(inboxArmed || windowDetected),
        queueSupported: Boolean(inboxArmed),
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        armedSessions: armedSessions.map((s) => s.session),
        transport,
        foregroundHint: inboxArmed
          ? `Live foreground wakeup & queue via zcode_inbox (${armedSessions.length} armed session${armedSessions.length > 1 ? "s" : ""})`
          : cliReady
          ? windowDetected
            ? "ZCode CLI ready (Desktop window also open; pass foreground=true for CUA, or arm zcode-inbox-watch for live wakeup)"
            : "Bundled ZCode app-server / CLI resume ready (arm zcode-inbox-watch in a ZCode session for live foreground wakeup)"
          : windowDetected
          ? "ZCode Desktop window open (CUA foreground push ready; arm zcode-inbox-watch in a ZCode session for live wakeup)"
          : bin
          ? "ZCode CLI detected (requires 'zcode login bigmodel' before headless dispatch)"
          : desktopExe
          ? "Open ZCode Desktop window or arm zcode-inbox-watch"
          : "Open ZCode window, arm zcode-inbox-watch, or use registered inbox",
        executable: bin || desktopExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail: inboxArmed
          ? `ZCode live inbox armed (${armedSessions.length} session${armedSessions.length > 1 ? "s" : ""})`
          : cliReady
          ? windowDetected
            ? `ZCode CLI ready (${path.basename(bin)}) + Desktop window open`
            : `ZCode CLI ready (${path.basename(bin)})`
          : windowDetected
          ? "ZCode Desktop window ready (CUA UI)"
          : bin
          ? `ZCode CLI runtime detected (${path.basename(bin)})`
          : desktopExe
          ? "ZCode Desktop installed (open window to enable CUA UI)"
          : "ZCode not available",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        zcodeAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model, effort = "", title = "", foreground = false, headless = false, taskId, store }) {
      const bin = findBin();
      const targetCwd = resolveCwdPath(cwd);
      const cliAuth = bin ? inspectZCodeCliAuth({ home: effectiveHome, env: effectiveEnv }) : null;
      const cliReady = Boolean(cliAuth?.loggedIn && cliAuth?.configured);
      if (foreground || !bin || !cliReady) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "zcode", message: prompt, title, cwd: targetCwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("ZCode runtime is not installed and no ZCode window is open.");
      await guardMacAppQuarantine({ engine: "zcode", bin, checkQuarantine, allowCuaFallback: false });
      const desktopExe = typeof findBinOverride === "function" ? "" : findBundledAppExecutable("zcode", { home: effectiveHome, env: effectiveEnv });
      const useAppServer = typeof spawnCliOverride !== "function" && supportsZCodeAppServer(bin);
      const effectiveModel = String(model || "").trim() || resolveEngineDefaultModelOverride("zcode", effectiveEnv);
      const effectiveEffort = normalizeEffortToken(effort) || resolveEngineDefaultEffortOverride("zcode", effectiveEnv);
      const cliRuntime = prepareZCodeCliRuntime({
        bin,
        home: effectiveHome,
        baseEnv: effectiveEnv,
        model: effectiveModel,
        preferredEffort: effectiveEffort,
        preferNativeAccountAuth: useAppServer,
        skipOverlay: typeof findBinOverride === "function" && !homeDirOverride && !envOverride,
      });
      if (useAppServer) {
        const effectiveCwd = targetCwd || cwd || process.cwd();
        const newSessionId = generateZCodeSessionId();
        const child = runZCodeAppServerTurn({
          bin,
          env: cliRuntime.hasCustomEnv ? cliRuntime.env : effectiveEnv,
          cwd: effectiveCwd,
          workspaceKey: effectiveCwd,
          workspacePath: effectiveCwd,
          createSessionId: newSessionId,
          prompt,
          modelSelection: cliRuntime.modelSelection,
          desktopModel: cliRuntime.desktopModel,
          accountAuth: cliRuntime.accountAuth,
          title,
          surface: !headless && (desktopExe || winState.get().detected) ? "desktop" : "",
          taskId,
          store,
          homeDir: effectiveHome,
          onOverlayCleanup: cliRuntime.cleanup,
        });
        return {
          pid: child.pid || null,
          sessionId: newSessionId,
          status: "working",
          statusMessage: "ZCode app-server session started",
          remoteStopSupported: true,
          transport: "zcode_cli",
          foregroundVisible: false,
        };
      }
      const args = ["--output-format", "stream-json"];
      if (targetCwd) args.push("--cwd", targetCwd);
      if (!headless && (desktopExe || winState.get().detected)) {
        args.push("--surface", "desktop");
      }
      if (effectiveModel && !cliRuntime.usesConfigModelSelection) args.push("--model", effectiveModel);
      args.push("-p", prompt);
      const child = runSpawnCli({
        bin,
        args,
        cwd: targetCwd || cwd,
        ...(cliRuntime.hasCustomEnv ? { env: cliRuntime.env } : {}),
        taskId,
        store,
        parseLine: parseZCodeLine,
        parseStderr: true,
        onDone: () => cliRuntime.cleanup(),
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "ZCode CLI task started",
        remoteStopSupported: true,
        transport: "zcode_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", effort = "", foreground = false, fromAgent = "", taskId, store }) {
      if (effectiveInboxRoot) {
        let armed = targetId
          ? readArmedZCodeSession(targetId, { inboxRoot: effectiveInboxRoot })
          : null;
        if (!armed && !targetId) {
          const allArmed = listArmedZCodeSessions({ inboxRoot: effectiveInboxRoot });
          if (cwd && allArmed.length > 0) {
            const normCwd = path.resolve(cwd).toLowerCase();
            armed =
              allArmed.find((a) => a.workspace && path.resolve(a.workspace).toLowerCase() === normCwd) ||
              allArmed[0];
          } else {
            armed = allArmed[0] || null;
          }
        }
        if (armed) {
          const delivered = await deliverZCodeInboxMessage({
            sessionId: armed.session,
            from: fromAgent || "localmcp",
            title: title || "Agent Notification",
            body: message,
            inboxRoot: effectiveInboxRoot,
            ...(inboxWaitMs !== undefined ? { waitMs: inboxWaitMs } : {}),
          });
          if (delivered.ok) {
            if (taskId && store) {
              store.updateTask(taskId, {
                status: "working",
                statusMessage: `Delivered to ZCode live session (${delivered.sessionId})`,
                remoteStopSupported: false,
              });
            }
            return {
              delivered: true,
              queued: true,
              sessionId: delivered.sessionId,
              transport: "zcode_inbox",
              foregroundVisible: true,
              output: `Delivered via zcode_inbox (${delivered.status}) to ${delivered.sessionId} (watcherPid=${delivered.watcherPid})`,
            };
          }
        }
      }

      const bin = findBin();
      const cliAuth = bin ? inspectZCodeCliAuth({ home: effectiveHome, env: effectiveEnv }) : null;
      const cliReady = Boolean(cliAuth?.loggedIn && cliAuth?.configured);
      if (foreground || !bin || !cliReady || !targetId) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !cliReady || !targetId)) {
          return await pushViaCua({ engine: "zcode", message, title, cuaClient });
        }
      }
      if (!bin) throw new Error("ZCode runtime is not installed and no ZCode window is open.");
      const guard = await guardMacAppQuarantine({
        engine: "zcode",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;

      const desktopExe = typeof findBinOverride === "function" ? "" : findBundledAppExecutable("zcode", { home: effectiveHome, env: effectiveEnv });
      const sessionMeta = targetId ? lookupZCodeSessionMeta(effectiveHome, targetId) : null;
      const effectiveCwd = sessionMeta?.workspacePath || cwd || "";
      const useAppServer = typeof spawnCliOverride !== "function" && supportsZCodeAppServer(bin);
      const cliRuntime = prepareZCodeCliRuntime({
        bin,
        home: effectiveHome,
        baseEnv: effectiveEnv,
        model,
        sessionModel: sessionMeta?.model || "",
        preferredEffort: effort || sessionMeta?.thoughtLevel || "",
        preferNativeAccountAuth: useAppServer,
        skipOverlay: typeof findBinOverride === "function" && !homeDirOverride && !envOverride,
      });
      if (useAppServer) {
        const child = runZCodeAppServerTurn({
          bin,
          env: cliRuntime.hasCustomEnv ? cliRuntime.env : effectiveEnv,
          cwd: effectiveCwd,
          workspaceKey: sessionMeta?.workspaceKey || effectiveCwd,
          workspacePath: sessionMeta?.workspacePath || effectiveCwd,
          sessionId: targetId,
          prompt: message,
          modelSelection: cliRuntime.modelSelection,
          desktopModel: cliRuntime.desktopModel,
          accountAuth: cliRuntime.accountAuth,
          title: title || sessionMeta?.title || "",
          mode: sessionMeta?.mode || "",
          surface: desktopExe || winState.get().detected ? "desktop" : "",
          taskId,
          store,
          homeDir: effectiveHome,
          onOverlayCleanup: cliRuntime.cleanup,
        });
        return {
          delivered: true,
          transport: "zcode_cli",
          foregroundVisible: false,
          pid: child.pid || null,
          sessionId: targetId,
        };
      }

      const args = ["--output-format", "stream-json", "--resume", targetId];
      if (effectiveCwd) args.push("--cwd", effectiveCwd);
      if (model && !cliRuntime.usesConfigModelSelection) args.push("--model", model);
      args.push("-p", message);
      const child = runSpawnCli({
        bin,
        args,
        cwd: effectiveCwd,
        ...(cliRuntime.hasCustomEnv ? { env: cliRuntime.env } : {}),
        taskId,
        store,
        parseLine: parseZCodeLine,
        parseStderr: true,
        onDone: () => cliRuntime.cleanup(),
      });
      return {
        delivered: true,
        transport: "zcode_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    inspect: createCliProcessInspector("ZCode process"),
    cancel: createCliProcessCanceller({ remoteStopFromPid: false }),
  };
}
