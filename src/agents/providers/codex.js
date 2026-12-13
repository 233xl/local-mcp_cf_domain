import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { childEnvironment } from "../../core/config.js";
import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectCodexAuth,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import { normalizeEffortToken, resolveEngineDispatchDefaults } from "../model-catalog.js";
import { resolveCliInvocation } from "../process-utils.js";
import { ensureCodexProjectRegistered } from "../projects.js";
import {
  PLATFORM,
  createBinResolver,
  findBundledAppExecutable,
  findBundledCodexCandidates,
  guardMacAppQuarantine,
  resolveCwdPath,
} from "./bin-resolve.js";
import {
  createCliProcessCanceller,
  createCliProcessInspector,
  createWindowProbeState,
  execCliCommand,
  formatCuaDispatchResult,
  spawnAsyncCli,
} from "./cli-runner.js";
import { createCodexAppServerPool } from "./codex-rpc.js";

export function parseCodexLine(line, state) {
  try {
    const obj = JSON.parse(line);
    if (obj.thread_id) state.sessionId = String(obj.thread_id);
    if (obj.item?.type === "agent_message" && obj.item?.text) {
      state.finalMessage = String(obj.item.text);
    } else if (typeof obj.message === "string") {
      state.finalMessage = obj.message;
    }
  } catch {
    // Non-JSON line.
  }
}

export function createCodexAdapter({
  findBin: findBinOverride,
  execCli: execCliOverride,
  spawnCli: spawnCliOverride,
  probeQueue: probeQueueOverride,
  appServer: appServerOption,
  spawnAppServer,
  onApprovalRequired,
  cuaClient,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("codex", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveCodexBin = createBinResolver({
    findBinOverride,
    names: ["codex"],
    extraCandidates: () => [
      ...findBundledCodexCandidates({ home: effectiveHome, env: effectiveEnv }),
      path.join(effectiveHome, ".codex", "bin", PLATFORM === "win32" ? "codex.exe" : "codex"),
    ],
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveCodexBin().path;
  const runExecCli = typeof execCliOverride === "function" ? execCliOverride : execCliCommand;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const hasLegacyOverrides = Boolean(
    typeof findBinOverride === "function" ||
      typeof execCliOverride === "function" ||
      typeof spawnCliOverride === "function" ||
      typeof probeQueueOverride === "function"
  );
  const codexRpc = createCodexAppServerPool({
    env: effectiveEnv,
    homeDir: effectiveHome,
    spawnAppServer,
    onApprovalRequired,
  });

  let cachedAppServerBin = "";
  let cachedAppServerSupport = Boolean(appServerOption === true || typeof spawnAppServer === "function");
  const detectAppServerSupport = async (bin) => {
    if (appServerOption === true || typeof spawnAppServer === "function") return true;
    if (appServerOption === false || hasLegacyOverrides || !bin) return false;
    if (cachedAppServerBin === bin) return cachedAppServerSupport;
    let supported = false;
    try {
      const { stdout, stderr } = await runExecCli(bin, ["app-server", "--help"], {
        timeoutMs: 2500,
        env: effectiveEnv,
      });
      supported = /app-server|stdio|json-rpc/i.test(`${stdout}\n${stderr}`);
    } catch {
      supported = false;
    }
    cachedAppServerBin = bin;
    cachedAppServerSupport = supported;
    return supported;
  };

  let cachedQueueBin = "";
  let cachedQueueSupport = false;
  const detectQueueSupport = (bin) => {
    if (!bin) return false;
    if (cachedQueueBin === bin) return cachedQueueSupport;
    let supported = false;
    if (typeof probeQueueOverride === "function") {
      supported = Boolean(probeQueueOverride(bin));
    } else {
      try {
        const resolved = resolveCliInvocation(bin, ["queue", "--help"], childEnvironment(effectiveEnv));
        const out = execFileSync(resolved.bin, resolved.args, {
          encoding: "utf8",
          timeout: 2500,
          windowsHide: true,
          env: resolved.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        supported = /--thread/i.test(String(out || "")) && /--message/i.test(String(out || ""));
      } catch {
        supported = false;
      }
    }
    cachedQueueBin = bin;
    cachedQueueSupport = supported;
    return supported;
  };

  const baseInspector = createCliProcessInspector("Codex process");
  const baseCanceller = createCliProcessCanceller({ remoteStopFromPid: true });

  return {
    name: "codex",
    supportsPush: true,
    setApprovalHandler(fn) {
      codexRpc.setApprovalHandler(fn);
    },
    respondToPermission(opts) {
      return codexRpc.respondToPermission(opts);
    },
    async refreshProbe(opts) {
      await winState.refresh(opts);
    },
    probe() {
      const binRes = resolveCodexBin();
      const bin = binRes.path;
      const desktopExe =
        typeof findBinOverride === "function"
          ? ""
          : findBundledAppExecutable("codex", { home: effectiveHome, env: effectiveEnv });
      const dataDir = path.join(effectiveHome, ".codex");
      const appServerReady = Boolean(
        appServerOption === true ||
          typeof spawnAppServer === "function" ||
          (!hasLegacyOverrides && appServerOption !== false && bin && cachedAppServerBin === bin && cachedAppServerSupport)
      );
      const cachedQueue = bin && cachedQueueBin === bin ? cachedQueueSupport : null;
      const queueReady = cachedQueue === null ? Boolean(bin) : cachedQueue;
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const codexAuth = bin ? inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }) : undefined;
      const cliReady = Boolean(bin && codexAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || windowDetected);
      const transport = cliReady
        ? appServerReady
          ? "codex_app_server"
          : queueReady
          ? "codex_queue"
          : "codex_exec_resume"
        : windowDetected
        ? "cua_ui"
        : bin
        ? appServerReady
          ? "codex_app_server"
          : queueReady
          ? "codex_queue"
          : "codex_exec_resume"
        : "none";
      const available = Boolean(cliReady || windowDetected || bin);
      const baseProbe = {
        engine: "codex",
        available,
        installed: Boolean(bin || desktopExe || windowDetected),
        running: windowDetected,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning: windowDetected,
        supportsPush: available,
        foregroundPush: Boolean((cliReady && (appServerReady || queueReady)) || windowDetected),
        queueSupported: Boolean(cliReady && (appServerReady || queueReady)),
        appServerSupported: appServerReady,
        bundledBin: Boolean(bin || desktopExe),
        windowDetected,
        transport,
        foregroundHint: cliReady
          ? appServerReady
            ? "Persistent bidirectional Codex app-server ready (turn/start + turn/steer + approval bridge)"
            : queueReady
            ? windowDetected
              ? "Codex CLI native thread queue ready (Desktop window also open)"
              : "Native thread queue via codex queue --resume (falls back to codex exec resume)"
            : "Background resume via codex exec resume"
          : windowDetected
          ? "Codex Desktop window open (CUA foreground available)"
          : desktopInstalled
          ? "Open Codex Desktop app (or install/login @openai/codex CLI)"
          : "Codex CLI not installed",
        executable: bin || desktopExe || "",
        dataDir: existsSync(dataDir) ? dataDir : "",
        detail:
          transport === "cua_ui"
            ? "Codex Desktop window ready (CUA UI)"
            : bin
            ? appServerReady
              ? `Codex app-server RPC ready (${path.basename(bin)})`
              : queueReady
              ? `Codex CLI detected with native queue (${path.basename(bin)})`
              : `Codex CLI detected (${path.basename(bin)})`
            : desktopExe
            ? "Codex Desktop installed (open window to enable CUA UI)"
            : "Codex CLI not installed",
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        codexAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    async dispatch({ prompt, cwd, model, effort = "", title = "", profile = "", foreground = false, taskId, store }) {
      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (foreground || !bin || !cliAuthed) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "codex", message: prompt, title, cwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
      }
      if (!bin) throw new Error("Codex CLI is not installed on this machine.");
      await guardMacAppQuarantine({ engine: "codex", bin, checkQuarantine, allowCuaFallback: false });
      const resolvedCwd = resolveCwdPath(cwd);
      if (resolvedCwd) ensureCodexProjectRegistered(resolvedCwd, effectiveHome, { env: effectiveEnv });
      const { model: effectiveModel, effort: effectiveEffort } = resolveEngineDispatchDefaults("codex", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveEnv,
        allowNativeFallback: true,
      });
      const wantRpc =
        profile === "rpc" ||
        appServerOption === true ||
        typeof spawnAppServer === "function" ||
        (await detectAppServerSupport(bin));
      if (wantRpc) {
        try {
          return await codexRpc.runTurn({
            bin,
            prompt,
            cwd: resolvedCwd || cwd,
            model: effectiveModel,
            effort: effectiveEffort,
            taskId,
            store,
          });
        } catch (err) {
          if (profile === "rpc" || appServerOption === true || typeof spawnAppServer === "function") {
            throw err;
          }
        }
      }
      const args = ["exec", "--json", "--skip-git-repo-check"];
      if (effectiveModel) args.push("-m", effectiveModel);
      const cleanEffort = normalizeEffortToken(effectiveEffort);
      if (cleanEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
      if (resolvedCwd) args.push("-C", resolvedCwd);
      args.push(prompt);
      const child = runSpawnCli({ bin, args, cwd: resolvedCwd || cwd, env: effectiveEnv, taskId, store, parseLine: parseCodexLine });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Codex CLI task started",
        remoteStopSupported: true,
        transport: "codex_exec",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId = "", message, title = "", cwd, model = "", effort = "", profile = "", foreground = false, taskId, store }) {
      const bin = findBin();
      const cliAuthed = Boolean(bin && inspectCodexAuth({ home: effectiveHome, env: effectiveEnv }).loggedIn);
      if (foreground || !bin || !targetId || !cliAuthed) {
        await winState.refresh();
        if (winState.get().detected && (foreground || !bin || !targetId || !cliAuthed)) {
          return await pushViaCua({ engine: "codex", message, title, cwd, cuaClient });
        }
      }
      if (!bin) throw new Error("Codex CLI is not installed on this machine.");
      const guard = await guardMacAppQuarantine({
        engine: "codex",
        bin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        title,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;

      const wantRpc =
        profile === "rpc" ||
        appServerOption === true ||
        typeof spawnAppServer === "function" ||
        (await detectAppServerSupport(bin));
      if (wantRpc && targetId) {
        try {
          return await codexRpc.runTurn({
            bin,
            prompt: message,
            cwd: cwd || effectiveHome,
            threadId: targetId,
            model,
            effort,
            taskId,
            store,
          });
        } catch (err) {
          if (profile === "rpc" || appServerOption === true || typeof spawnAppServer === "function") {
            throw err;
          }
        }
      }

      const cleanEffort = normalizeEffortToken(effort);
      if (detectQueueSupport(bin)) {
        const queueArgs = ["queue", "--thread", targetId, "--message", message, "--resume"];
        if (model) queueArgs.push("-c", `model=${JSON.stringify(model)}`);
        if (cleanEffort) queueArgs.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
        if (cwd) queueArgs.push("-C", cwd);
        try {
          const { stdout, stderr } = await runExecCli(bin, queueArgs, { cwd, timeoutMs: 15_000, env: effectiveEnv });
          const output = `${stdout}\n${stderr}`.trim().slice(0, 400);
          if (taskId && store) {
            store.updateTask(taskId, {
              status: "working",
              statusMessage: "Queued message to Codex thread",
              remoteStopSupported: false,
            });
          }
          return {
            delivered: true,
            transport: "codex_queue",
            foregroundVisible: true,
            queued: true,
            remoteStopSupported: false,
            output: output || `Queued message for Codex thread ${targetId}`,
          };
        } catch {
          // Gracefully degrade to codex exec resume if queue fails or is unsupported.
        }
      }

      const args = ["exec", "resume", "--skip-git-repo-check"];
      if (model) args.push("-m", model);
      if (cleanEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(cleanEffort)}`);
      args.push(targetId, "--json", message);
      const child = runSpawnCli({ bin, args, cwd, env: effectiveEnv, taskId, store, parseLine: parseCodexLine });
      return {
        delivered: true,
        transport: "codex_exec_resume",
        foregroundVisible: false,
        remoteStopSupported: true,
        pid: child.pid || null,
      };
    },
    async inspect(task) {
      if (task?.transport === "codex_app_server" || codexRpc.hasActiveTask(task?.taskId)) {
        return null;
      }
      return await baseInspector(task);
    },
    async cancel(task, reason) {
      if (task?.transport === "codex_app_server" || codexRpc.hasActiveTask(task?.taskId)) {
        return await codexRpc.cancelTurn(task, reason);
      }
      return await baseCanceller(task, reason);
    },
    async close() {
      await codexRpc.close();
    },
  };
}
