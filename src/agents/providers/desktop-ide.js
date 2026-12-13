import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { applyAvailabilityToProbe, evaluateEngineAvailability } from "../availability.js";
import { launchProjectIdeWindow, pushViaCua } from "../cua-push.js";
import { resolveEngineDefaultModelOverride } from "../model-catalog.js";
import {
  createBinResolver,
  findBundledAppExecutable,
  findExecutable,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createWindowProbeState,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";

export function createDesktopIdeAdapter({
  engine,
  label,
  dataDir,
  cliNames = [],
  findCli: findCliOverride,
  findBundled: findBundledOverride,
  spawnCli: spawnCliOverride,
  launchApp: launchAppOverride,
  openWindowWaitMs,
  cuaClient,
  checkQuarantine,
  homeDir: homeDirOverride,
  env: envOverride,
}) {
  const winState = createWindowProbeState(engine, { cuaClient });
  const effectiveHome = homeDirOverride || os.homedir();
  const effectiveEnv = envOverride || process.env;
  const resolveHeadlessCli = createBinResolver({
    findBinOverride: findCliOverride,
    names: cliNames,
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findHeadlessCli = () => resolveHeadlessCli().path;
  const findBundled = () =>
    typeof findBundledOverride === "function"
      ? findBundledOverride()
      : findBundledAppExecutable(engine, { home: effectiveHome, env: effectiveEnv });
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;

  return {
    name: engine,
    supportsPush: true,
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    probe() {
      const cliRes = resolveHeadlessCli();
      const cli = cliRes.path;
      const bundledExe = findBundled();
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const desktopInstalled = Boolean(bundledExe || windowDetected);
      const available = Boolean(cli || windowDetected);
      const transport = cli ? `${engine}_cli` : windowDetected ? "cua_ui" : "inbox";
      const baseProbe = {
        engine,
        installed: Boolean(cli || bundledExe || windowDetected),
        running: windowDetected,
        cliInstalled: Boolean(cli),
        cliReady: Boolean(cli),
        desktopInstalled,
        desktopRunning: windowDetected,
        available,
        supportsPush: available,
        foregroundPush: windowDetected,
        queueSupported: false,
        bundledBin: Boolean(cli || bundledExe),
        windowDetected,
        executable: cli || bundledExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        transport,
        foregroundHint: cli
          ? `${label} headless CLI ready`
          : windowDetected
          ? `${label} desktop window open (CUA foreground push ready)`
          : desktopInstalled
          ? `Open ${label} desktop window for CUA foreground push`
          : `${label} not installed`,
        detail: cli
          ? `${label} CLI ready (${path.basename(cli)})`
          : windowDetected
          ? `${label} desktop window ready (CUA foreground push)`
          : bundledExe
          ? `${label} installed; open window for CUA foreground push or use registered inbox`
          : `${label} not detected`,
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: cli ? cliRes.onPath : true,
        cliEntry: cli,
        home: effectiveHome,
        env: effectiveEnv,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model = "", strictProjectWindow, title = "", foreground = false, taskId, store }) {
      const targetCwd = resolveCwdPath(cwd);
      const cleanModel = String(model || "").trim() || resolveEngineDefaultModelOverride(engine, effectiveEnv);
      const enforceProject = strictProjectWindow !== undefined ? strictProjectWindow : Boolean(targetCwd);
      const cli = findHeadlessCli();
      if (!foreground && cli && taskId && store) {
        await guardMacAppQuarantine({ engine, bin: cli, checkQuarantine, allowCuaFallback: false });
        const args = ["-p", prompt, ...(cleanModel ? ["--model", cleanModel] : []), "--output-format", "stream-json"];
        const child = runSpawnCli({ bin: cli, args, cwd: targetCwd || cwd, taskId, store });
        return {
          pid: child.pid || null,
          status: "working",
          statusMessage: `${label} CLI task started`,
          remoteStopSupported: true,
          transport: `${engine}_cli`,
          foregroundVisible: false,
        };
      }
      const bundledExe = findBundled();
      await winState.refresh();
      const canLaunchProjectWindow = Boolean(
        targetCwd &&
          enforceProject &&
          (typeof launchAppOverride === "function" || (bundledExe && Boolean(cuaClient)))
      );
      if (winState.get().detected || canLaunchProjectWindow) {
        const cuaRes = await pushViaCua({
          engine,
          message: prompt,
          title,
          cwd: targetCwd,
          strictProjectWindow: enforceProject,
          newSession: true,
          cuaClient,
          openWindowWaitMs,
          launchApp:
            typeof launchAppOverride === "function"
              ? launchAppOverride
              : bundledExe
              ? (dir) => launchProjectIdeWindow({ executable: bundledExe, cwd: dir })
              : undefined,
        });
        return formatCuaDispatchResult(cuaRes);
      }
      throw new Error(`${label} desktop window is not running and no headless CLI was found.`);
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", strictProjectWindow, foreground = false, taskId, store }) {
      const targetCwd = resolveCwdPath(cwd);
      const cleanModel = String(model || "").trim();
      const enforceProject = strictProjectWindow !== undefined ? strictProjectWindow : Boolean(targetCwd);
      const cli = findHeadlessCli();
      if (!foreground && cli && targetId) {
        const guard = await guardMacAppQuarantine({
          engine,
          bin: cli,
          checkQuarantine,
          winState,
          cuaClient,
          message,
          title,
          allowCuaFallback: true,
        });
        if (guard.cuaResult) return guard.cuaResult;
        const args = ["-p", message, "--resume", targetId, ...(cleanModel ? ["--model", cleanModel] : []), "--output-format", "stream-json"];
        const child = runSpawnCli({ bin: cli, args, cwd: targetCwd || cwd, taskId, store });
        return {
          delivered: true,
          transport: `${engine}_cli`,
          foregroundVisible: false,
          pid: child.pid || null,
        };
      }
      const bundledExe = findBundled();
      await winState.refresh();
      const canLaunchProjectWindow = Boolean(
        targetCwd &&
          enforceProject &&
          (typeof launchAppOverride === "function" || (bundledExe && Boolean(cuaClient)))
      );
      if (winState.get().detected || canLaunchProjectWindow) {
        return await pushViaCua({
          engine,
          message,
          title,
          cwd: targetCwd,
          strictProjectWindow: enforceProject,
          cuaClient,
          openWindowWaitMs,
          launchApp:
            typeof launchAppOverride === "function"
              ? launchAppOverride
              : bundledExe
              ? (dir) => launchProjectIdeWindow({ executable: bundledExe, cwd: dir })
              : undefined,
        });
      }
      throw new Error(`${label} desktop window is not running and no headless CLI was found.`);
    },
    cancel: createCliProcessCanceller({ remoteStopFromPid: true }),
  };
}

export function discoveryProvider(name, dataDir, candidates = []) {
  return {
    name,
    supportsPush: false,
    probe() {
      const executable = findExecutable([name], candidates);
      const installed = Boolean(executable);
      return {
        engine: name,
        installed,
        running: false,
        cliInstalled: false,
        cliReady: false,
        desktopInstalled: installed,
        desktopRunning: false,
        available: false,
        supportsPush: false,
        foregroundPush: false,
        queueSupported: false,
        bundledBin: Boolean(executable),
        windowDetected: false,
        transport: "inbox",
        activationMode: installed ? "needs_desktop_open" : "not_installed",
        foregroundHint: "Closed IDE without official external push IPC; use registered inbox or LocalMCP /remote/chat",
        detail: "Discovery only; use registered inbox or LocalMCP /remote/chat",
        dataDir: existsSync(dataDir) ? dataDir : "",
        executable,
      };
    },
  };
}
