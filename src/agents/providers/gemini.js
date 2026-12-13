import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectGeminiAuth,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import { resolveEngineDispatchDefaults } from "../model-catalog.js";
import {
  createBinResolver,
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

export function parseGeminiLine(line, state) {
  try {
    const obj = JSON.parse(line);
    if (typeof obj.response === "string") state.finalMessage = obj.response;
    if (obj.session_id) state.sessionId = String(obj.session_id);
  } catch {
    // Non-JSON line.
  }
}

export function createGeminiCliAdapter({
  findBin: findBinOverride,
  spawnCli: spawnCliOverride,
  cuaClient,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("gemini", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveGeminiBin = createBinResolver({
    findBinOverride,
    names: ["gemini"],
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveGeminiBin().path;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;

  return {
    name: "gemini",
    supportsPush: true,
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    probe() {
      const binRes = resolveGeminiBin();
      const bin = binRes.path;
      const dataDir = path.join(effectiveHome, ".gemini");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const browserWindowDetected = Boolean(windowDetected && win.isBrowser);
      const desktopRunning = Boolean(windowDetected && !win.isBrowser);
      const desktopInstalled = desktopRunning;
      const geminiAuth = bin ? inspectGeminiAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && geminiAuth?.loggedIn);
      const transport = cliReady
        ? "gemini_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? "gemini_cli"
        : "none";
      const available = Boolean(cliReady || windowDetected || bin);
      const baseProbe = {
        engine: "gemini",
        available,
        installed: Boolean(bin || desktopInstalled),
        running: desktopRunning,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning,
        browserWindowDetected,
        supportsPush: available,
        foregroundPush: windowDetected,
        queueSupported: false,
        bundledBin: Boolean(bin),
        windowDetected,
        transport,
        foregroundHint: cliReady
          ? "Background resume via gemini --resume"
          : browserWindowDetected
          ? "Gemini browser tab open (CUA foreground push only; @google/gemini-cli not installed)"
          : desktopRunning
          ? "Gemini window ready (CUA UI)"
          : "Gemini CLI not installed",
        executable: bin || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail:
          transport === "cua_ui"
            ? browserWindowDetected
              ? "Gemini browser tab open (CUA UI; Gemini CLI not installed)"
              : "Gemini window ready (CUA UI)"
            : bin
            ? `Gemini CLI detected (${path.basename(bin)})`
            : "Gemini CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        geminiAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model, foreground = false, title = "", taskId, store }) {
      const bin = findBin();
      const normalizedCwd = resolveCwdPath(cwd);
      if (foreground || !bin) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "gemini", message: prompt, title, cwd: normalizedCwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("Gemini CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "gemini", bin, checkQuarantine, allowCuaFallback: false });
      const { model: effectiveModel } = resolveEngineDispatchDefaults("gemini", {
        model,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const args = ["-p", prompt, "--output-format", "json"];
      if (effectiveModel) args.push("-m", effectiveModel);
      const child = runSpawnCli({
        bin,
        args,
        cwd: normalizedCwd || cwd,
        ...(envOverride ? { env: effectiveEnv } : {}),
        taskId,
        store,
        parseLine: parseGeminiLine,
        wholeDocument: true,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Gemini CLI task started",
        remoteStopSupported: true,
        transport: "gemini_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId, message, cwd, model, taskId, store }) {
      const bin = findBin();
      if (!bin) throw new Error("Gemini CLI is not installed on this machine.");
      const guard = await guardMacAppQuarantine({
        engine: "gemini",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;
      const args = ["--resume", targetId, "-p", message, "--output-format", "json"];
      if (model) args.push("-m", model);
      const child = runSpawnCli({ bin, args, cwd, taskId, store, parseLine: parseGeminiLine, wholeDocument: true });
      return {
        delivered: true,
        transport: "gemini_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    inspect: createCliProcessInspector("Gemini CLI process"),
    cancel: createCliProcessCanceller({ remoteStopFromPid: false }),
  };
}
