import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectWorkBuddyAuth,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import { resolveEngineDispatchDefaults } from "../model-catalog.js";
import {
  createBinResolver,
  findBundledAppExecutable,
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

export function parseCodeBuddyLine(line, state) {
  try {
    const obj = JSON.parse(line);
    const sid = obj.session_id || obj.sessionId;
    if (typeof sid === "string" && sid.trim()) state.sessionId = sid.trim();
    if (obj.type === "result" && typeof obj.result === "string") {
      state.finalMessage = obj.result;
    } else if (typeof obj.result === "string" && obj.result) {
      state.finalMessage = obj.result;
    } else if (typeof obj.message?.content === "string" && obj.message.content) {
      state.finalMessage = obj.message.content;
    } else if (typeof obj.text === "string" && obj.text) {
      state.finalMessage = obj.text;
    }
  } catch {
    // Non-JSON line.
  }
}

export function createWorkBuddyAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  cuaClient,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("workbuddy", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveWorkBuddyBin = createBinResolver({
    findBinOverride,
    names: ["codebuddy", "cbc", "workbuddy"],
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveWorkBuddyBin().path;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;

  return {
    name: "workbuddy",
    supportsPush: true,
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    probe() {
      const binRes = resolveWorkBuddyBin();
      const bin = binRes.path;
      const desktopExe =
        typeof findBinOverride === "function"
          ? ""
          : findBundledAppExecutable("workbuddy", { home: effectiveHome, env: effectiveEnv });
      const dataDir = path.join(effectiveHome, ".workbuddy");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const wbAuth = bin ? inspectWorkBuddyAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && wbAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const transport = cliReady
        ? "codebuddy_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? "codebuddy_cli"
        : "none";
      const available = Boolean(cliReady || windowDetected || bin);
      const baseProbe = {
        engine: "workbuddy",
        available,
        installed: Boolean(bin || desktopExe || windowDetected),
        running: windowDetected,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning: windowDetected,
        supportsPush: available,
        foregroundPush: windowDetected,
        queueSupported: false,
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        transport,
        foregroundHint: cliReady
          ? "Background resume via codebuddy -p --resume"
          : windowDetected
          ? "WorkBuddy Desktop window open (CUA foreground push ready)"
          : "Open WorkBuddy window or install codebuddy CLI",
        executable: bin || desktopExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail:
          transport === "cua_ui"
            ? "WorkBuddy Desktop window ready (CUA UI)"
            : bin
            ? `CodeBuddy CLI detected (${path.basename(bin)})`
            : desktopExe
            ? "WorkBuddy Desktop installed (open window or install codebuddy CLI)"
            : "WorkBuddy / CodeBuddy CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        workbuddyAuth: wbAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model, title = "", foreground = false, taskId, store }) {
      const bin = findBin();
      const targetCwd = resolveCwdPath(cwd);
      const cliAuthed = Boolean(bin && inspectWorkBuddyAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (foreground || !bin || !cliAuthed) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "workbuddy", message: prompt, title, cwd: targetCwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("CodeBuddy CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "workbuddy", bin, checkQuarantine, allowCuaFallback: false });
      const { model: effectiveModel } = resolveEngineDispatchDefaults("workbuddy", {
        model,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const args = ["-p", "--output-format", "stream-json"];
      if (targetCwd) args.push("--add-dir", targetCwd);
      if (effectiveModel) args.push("--model", effectiveModel);
      args.push(prompt);
      const child = runSpawnCli({
        bin,
        args,
        cwd: targetCwd || cwd,
        ...(envOverride ? { env: effectiveEnv } : {}),
        taskId,
        store,
        parseLine: parseCodeBuddyLine,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "CodeBuddy CLI task started",
        remoteStopSupported: true,
        transport: "codebuddy_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model, foreground = false, taskId, store }) {
      const bin = findBin();
      if (foreground || !bin || !targetId) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !targetId)) {
          return await pushViaCua({ engine: "workbuddy", message, title, cuaClient });
        }
      }
      if (!bin) throw new Error("CodeBuddy CLI is not installed on this machine.");
      const guard = await guardMacAppQuarantine({
        engine: "workbuddy",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;
      const args = ["-p", "--resume", targetId, "--output-format", "stream-json"];
      if (model) args.push("--model", model);
      args.push(message);
      const child = runSpawnCli({ bin, args, cwd, taskId, store, parseLine: parseCodeBuddyLine });
      return {
        delivered: true,
        transport: "codebuddy_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    inspect: createCliProcessInspector("CodeBuddy process"),
    cancel: createCliProcessCanceller({ remoteStopFromPid: false }),
  };
}
