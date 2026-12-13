import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectOpenCodeAuth,
} from "../availability.js";
import { pushViaCua } from "../cua-push.js";
import {
  buildOpenCodeLocationEnv,
  discoverOpenCodeLocations,
} from "../embedded-runtimes.js";
import { resolveEngineDispatchDefaults } from "../model-catalog.js";
import { findOpenCodeSessionContext } from "../../ui/sessions/opencode.js";
import { sanitizeSensitiveText } from "../store.js";
import {
  PLATFORM,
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
import { createOpenCodeRpcRuntime } from "./opencode-rpc.js";

export function parseOpenCodeLine(line, state) {
  try {
    const obj = JSON.parse(line);
    const sid = obj.sessionID || obj.sessionId || obj.session_id || obj.id;
    if (typeof sid === "string" && sid.trim()) state.sessionId = sid.trim();
    if (typeof obj.text === "string" && obj.text) {
      state.finalMessage = obj.text;
    } else if (typeof obj.part?.text === "string" && obj.part.text) {
      state.finalMessage = `${state.finalMessage || ""}${obj.part.text}`;
    } else if (typeof obj.result === "string" && obj.result) {
      state.finalMessage = obj.result;
    }
  } catch {
    // Non-JSON line.
  }
}

export function createOpenCodeAdapter({
  findBin: findBinOverride,
  fetchImpl: fetchOverride,
  spawnCli: spawnCliOverride,
  serverUrls: serverUrlsOverride,
  probeServer: probeServerOverride,
  manageServer: manageServerOption,
  sse: sseOption,
  spawnServer,
  onApprovalRequired,
  cuaClient,
  checkQuarantine,
  env: envOverride,
  homeDir: homeDirOverride,
} = {}) {
  const winState = createWindowProbeState("opencode", { cuaClient });
  const effectiveEnv = envOverride || process.env;
  const effectiveHome = homeDirOverride || os.homedir();
  const resolveOpenCodeBin = createBinResolver({
    findBinOverride,
    names: ["opencode"],
    engine: "opencode",
    extraCandidates: () => [
      path.join(effectiveHome, ".opencode", "bin", PLATFORM === "win32" ? "opencode.exe" : "opencode"),
      ...(PLATFORM === "darwin" ? ["/Applications/OpenCode.app/Contents/Resources/bin/opencode"] : []),
    ],
    env: effectiveEnv,
    home: effectiveHome,
  });
  const findBin = () => resolveOpenCodeBin().path;
  const resolveHostLocationEnv = (binRes) => {
    if (!binRes || binRes.source !== "host_bundled" || !binRes.hostId) return {};
    const locs = discoverOpenCodeLocations({ platform: PLATFORM, home: effectiveHome, env: effectiveEnv });
    const matched = locs.find((l) => l.hostId === binRes.hostId) || locs.find((l) => l.kind === "host_bundled");
    return matched ? buildOpenCodeLocationEnv(matched, effectiveEnv) : {};
  };
  const runFetch = typeof fetchOverride === "function" ? fetchOverride : fetch;
  const runSpawnCli = typeof spawnCliOverride === "function" ? spawnCliOverride : spawnAsyncCli;
  const hasMockTransport = Boolean(
    typeof probeServerOverride === "function" ||
      typeof fetchOverride === "function" ||
      typeof spawnCliOverride === "function"
  );
  const rpcRuntime = createOpenCodeRpcRuntime({
    env: effectiveEnv,
    homeDir: effectiveHome,
    fetchImpl: runFetch,
    spawnServer,
    onApprovalRequired,
  });
  const shouldUseRpcStream = ({ activeUrl = "", profile = "" } = {}) => {
    if (profile === "rpc" || sseOption === true || manageServerOption === true || typeof spawnServer === "function") {
      return true;
    }
    if (hasMockTransport || typeof findBinOverride === "function" || manageServerOption === false) return false;
    return Boolean(activeUrl);
  };

  const candidateUrls = () => {
    if (Array.isArray(serverUrlsOverride)) return serverUrlsOverride.filter(Boolean);
    const envUrl = String(effectiveEnv.OPENCODE_SERVER_URL || effectiveEnv.OPENCODE_URL || "").trim();
    const list = [];
    if (envUrl) list.push(envUrl.replace(/\/+$/, ""));
    list.push("http://127.0.0.1:4096", "http://127.0.0.1:4097");
    return Array.from(new Set(list));
  };

  let cachedServerUrl = "";
  let cachedServerAt = 0;

  const probeServerUrl = async ({ force = false } = {}) => {
    if (typeof probeServerOverride === "function") {
      const url = await probeServerOverride();
      cachedServerUrl = url ? String(url).replace(/\/+$/, "") : "";
      cachedServerAt = Date.now();
      return cachedServerUrl;
    }
    const now = Date.now();
    if (!force && now - cachedServerAt < 5000) return cachedServerUrl;
    for (const base of candidateUrls()) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 700);
      try {
        const res = await runFetch(`${base}/session`, {
          method: "GET",
          signal: controller.signal,
          headers: { accept: "application/json" },
        });
        if (res.ok) {
          cachedServerUrl = base;
          cachedServerAt = Date.now();
          return cachedServerUrl;
        }
      } catch {
        // Not listening or unreachable.
      } finally {
        clearTimeout(timer);
      }
    }
    cachedServerUrl = "";
    cachedServerAt = Date.now();
    return "";
  };

  const baseInspector = createCliProcessInspector("OpenCode process");
  const baseCanceller = createCliProcessCanceller({ remoteStopFromPid: false });

  return {
    name: "opencode",
    supportsPush: true,
    setApprovalHandler(fn) {
      rpcRuntime.setApprovalHandler(fn);
    },
    async respondToPermission(opts) {
      return await rpcRuntime.respondToPermission(opts);
    },
    async refreshProbe(opts = {}) {
      await Promise.all([probeServerUrl({ force: true }), winState.refresh(opts)]);
    },
    probe() {
      const binRes = resolveOpenCodeBin();
      const bin = binRes.path;
      const desktopExe =
        typeof findBinOverride === "function"
          ? ""
          : findBundledAppExecutable("opencode", { home: effectiveHome, env: effectiveEnv });
      const locations =
        typeof findBinOverride === "function"
          ? []
          : discoverOpenCodeLocations({ platform: PLATFORM, home: effectiveHome, env: effectiveEnv });
      const defaultDataDir = path.join(effectiveHome, ".local", "share", "opencode");
      const dataDirs = Array.from(
        new Set(
          locations
            .filter((l) => l.hasDataDir || l.hasDb || l.hasLegacyStorage)
            .map((l) => l.opencodeDataDir)
            .filter(Boolean)
        )
      );
      if (dataDirs.length === 0 && existsSync(defaultDataDir)) {
        dataDirs.push(defaultDataDir);
      }
      const embeddedHostsMap = new Map();
      if (binRes.source === "host_bundled" && binRes.hostId) {
        embeddedHostsMap.set(binRes.hostId, {
          hostId: binRes.hostId,
          hostLabel: binRes.hostLabel || binRes.hostId,
          executable: bin,
        });
      }
      for (const loc of locations) {
        if (loc.kind !== "host_bundled" || !loc.hostId) continue;
        const prev = embeddedHostsMap.get(loc.hostId) || {
          hostId: loc.hostId,
          hostLabel: loc.hostLabel || loc.hostId,
        };
        if (loc.bundledBin && !prev.executable) prev.executable = loc.bundledBin;
        if (loc.hasDataDir || loc.hasDb) prev.dataDir = loc.opencodeDataDir;
        prev.hasDb = Boolean(loc.hasDb);
        embeddedHostsMap.set(loc.hostId, prev);
      }
      const embeddedHosts = Array.from(embeddedHostsMap.values());

      const envUrl = String(effectiveEnv.OPENCODE_SERVER_URL || effectiveEnv.OPENCODE_URL || "").trim().replace(/\/+$/, "");
      const managedUrl = rpcRuntime.getManagedUrl();
      const activeUrl = managedUrl || cachedServerUrl || (cachedServerAt === 0 ? envUrl : "");
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const opencodeAuth = !activeUrl && bin ? inspectOpenCodeAuth({ home: effectiveHome, env: effectiveEnv, platform: PLATFORM }) : undefined;
      const cliReady = Boolean(bin && opencodeAuth?.loggedIn);
      const desktopInstalled = Boolean(desktopExe || activeUrl || windowDetected);
      const desktopRunning = Boolean(activeUrl || windowDetected);
      const sseSupported = Boolean(sseOption === true || manageServerOption === true || typeof spawnServer === "function" || (!hasMockTransport && (activeUrl || cliReady)));
      const transport = activeUrl
        ? "opencode_http"
        : cliReady
        ? "opencode_cli"
        : windowDetected
        ? "cua_ui"
        : bin
        ? "opencode_cli"
        : "none";
      const available = Boolean(activeUrl || cliReady || windowDetected || bin);
      const primaryHostLabel = binRes.source === "host_bundled" ? binRes.hostLabel || "" : "";
      const primaryHostId = binRes.source === "host_bundled" ? binRes.hostId || "" : "";
      const detail = activeUrl
        ? `OpenCode server active at ${activeUrl}`
        : transport === "cua_ui"
        ? "OpenCode Desktop window ready (CUA UI)"
        : bin
        ? binRes.source === "host_bundled" && binRes.hostLabel
          ? `OpenCode CLI detected (${binRes.hostLabel} bundled: ${path.basename(bin)})`
          : embeddedHosts.length > 0
            ? `OpenCode CLI detected (${path.basename(bin)}; + ${embeddedHosts.map((h) => h.hostLabel).join(", ")})`
            : `OpenCode CLI detected (${path.basename(bin)})`
        : desktopExe
        ? "OpenCode Desktop installed (open window or install opencode CLI)"
        : "OpenCode not installed";
      const baseProbe = {
        engine: "opencode",
        available,
        installed: Boolean(bin || desktopExe || activeUrl || windowDetected),
        running: desktopRunning,
        cliInstalled: Boolean(bin),
        cliReady,
        desktopInstalled,
        desktopRunning,
        supportsPush: available,
        foregroundPush: desktopRunning,
        queueSupported: Boolean(activeUrl || (cliReady && sseSupported)),
        sseSupported,
        bundledBin: Boolean(bin || desktopExe),
        ...(primaryHostId ? { hostId: primaryHostId } : {}),
        ...(primaryHostLabel ? { hostLabel: primaryHostLabel } : {}),
        ...(embeddedHosts.length > 0 ? { embeddedHosts } : {}),
        ...(dataDirs.length > 0 ? { dataDirs } : {}),
        windowDetected,
        transport,
        foregroundHint: activeUrl
          ? `Live foreground push via OpenCode HTTP server (${activeUrl})`
          : cliReady
          ? "Persistent SSE serve + prompt_async (or opencode run fallback)"
          : windowDetected
          ? "OpenCode Desktop window open (CUA foreground push ready)"
          : desktopInstalled
          ? "Open OpenCode Desktop app (or install/login opencode-ai CLI)"
          : "OpenCode not installed",
        executable: bin || desktopExe || activeUrl || "",
        dataDir: dataDirs[0] || (existsSync(defaultDataDir) ? defaultDataDir : ""),
        detail,
      };
      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: binRes.onPath,
        cliEntry: bin,
        home: effectiveHome,
        env: effectiveEnv,
        platform: PLATFORM,
        opencodeAuth,
      });
      return applyAvailabilityToProbe(baseProbe, availability);
    },
    resolveSessionContext(sessionId) {
      return findOpenCodeSessionContext(effectiveHome, sessionId, { env: effectiveEnv, platform: PLATFORM });
    },
    resolveSessionCwd(sessionId) {
      return findOpenCodeSessionContext(effectiveHome, sessionId, { env: effectiveEnv, platform: PLATFORM })?.cwd || "";
    },
    async dispatch({ prompt, cwd, model = "", effort = "", title = "", profile = "", foreground = false, taskId, store, bin: binOverride = "", env: envOverride = null }) {
      const targetCwd = resolveCwdPath(cwd);
      const binRes = resolveOpenCodeBin();
      const targetBin = binOverride || binRes.path;
      const hostEnvOverrides = envOverride ? { ...envOverride } : resolveHostLocationEnv(binRes);
      const hasEnvOverrides = Object.keys(hostEnvOverrides).length > 0;
      const effectiveRunEnv = hasEnvOverrides ? { ...effectiveEnv, ...hostEnvOverrides } : effectiveEnv;
      const { model: effectiveModel } = resolveEngineDispatchDefaults("opencode", {
        model,
        effort,
        homeDir: effectiveHome,
        env: effectiveRunEnv,
        allowNativeFallback: true,
      });

      let activeUrl = rpcRuntime.getManagedUrl(hasEnvOverrides ? hostEnvOverrides : null) || (hasEnvOverrides ? "" : await probeServerUrl());
      if (!foreground && !activeUrl && targetBin && (manageServerOption === true || profile === "rpc" || typeof spawnServer === "function" || (!hasMockTransport && typeof findBinOverride !== "function" && manageServerOption !== false))) {
        try {
          activeUrl = await rpcRuntime.ensureServer({
            bin: targetBin,
            cwd: targetCwd || effectiveHome,
            env: hasEnvOverrides ? hostEnvOverrides : null,
          });
          if (!hasEnvOverrides) {
            cachedServerUrl = activeUrl;
            cachedServerAt = Date.now();
          }
        } catch {
          activeUrl = "";
        }
      }
      if (!foreground && activeUrl && shouldUseRpcStream({ activeUrl, profile })) {
        try {
          return await rpcRuntime.dispatchPrompt({
            baseUrl: activeUrl,
            prompt,
            title,
            cwd: targetCwd,
            model: effectiveModel,
            taskId,
            store,
            bin: targetBin,
          });
        } catch (err) {
          if (manageServerOption === true || sseOption === true || profile === "rpc") {
            throw err;
          }
        }
      }
      const ocModelObj =
        effectiveModel && effectiveModel.includes("/")
          ? { providerID: effectiveModel.split("/")[0], modelID: effectiveModel.split("/").slice(1).join("/") }
          : undefined;
      if (!foreground && activeUrl) {
        try {
          const dirQuery = targetCwd ? `?directory=${encodeURIComponent(targetCwd)}` : "";
          const ocHeaders = {
            "content-type": "application/json",
            accept: "application/json",
            ...(targetCwd ? { "x-opencode-directory": targetCwd } : {}),
          };
          const createBody = {
            ...(title ? { title } : {}),
            ...(targetCwd ? { directory: targetCwd } : {}),
          };
          const createRes = await runFetch(`${activeUrl}/session${dirQuery}`, {
            method: "POST",
            headers: ocHeaders,
            body: JSON.stringify(createBody),
          });
          if (createRes.ok) {
            const created = await createRes.json().catch(() => ({}));
            const sessionId = String(created?.id || created?.sessionID || "").trim();
            if (sessionId) {
              const msgRes = await runFetch(`${activeUrl}/session/${encodeURIComponent(sessionId)}/message${dirQuery}`, {
                method: "POST",
                headers: ocHeaders,
                body: JSON.stringify({
                  parts: [{ type: "text", text: prompt }],
                  ...(ocModelObj ? { model: ocModelObj } : {}),
                }),
              });
              if (msgRes.ok) {
                return {
                  sessionId,
                  status: "working",
                  statusMessage: `OpenCode foreground session started (${sessionId.slice(0, 8)})`,
                  remoteStopSupported: false,
                  transport: "opencode_http",
                  foregroundVisible: true,
                };
              }
            }
          }
        } catch {
          // Fall back to opencode run CLI.
        }
      }

      if (foreground || !targetBin) {
        await winState.refresh();
        if (winState.get().detected) {
          const cuaRes = await pushViaCua({ engine: "opencode", message: prompt, title, cwd: targetCwd, newSession: true, cuaClient });
          return formatCuaDispatchResult(cuaRes);
        }
        if (!targetBin) throw new Error("OpenCode server is offline and opencode CLI is not installed.");
      }
      await guardMacAppQuarantine({ engine: "opencode", bin: targetBin, checkQuarantine, allowCuaFallback: false });
      const args = ["run", "--format", "json"];
      if (effectiveModel) args.push("-m", effectiveModel);
      args.push(prompt);
      const child = runSpawnCli({
        bin: targetBin,
        args,
        cwd: targetCwd || cwd,
        ...(hasEnvOverrides ? { env: effectiveRunEnv } : {}),
        taskId,
        store,
        parseLine: parseOpenCodeLine,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "OpenCode CLI task started",
        remoteStopSupported: true,
        transport: "opencode_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage({ targetId, message, cwd, model = "", profile = "", taskId, store, bin: binOverride = "", env: envOverride = null }) {
      const targetCwd = resolveCwdPath(cwd);
      const sessCtx =
        !envOverride && targetId
          ? findOpenCodeSessionContext(effectiveHome, targetId, { env: effectiveEnv, platform: PLATFORM })
          : null;
      const binRes = resolveOpenCodeBin();
      const targetBin = binOverride || sessCtx?.bin || binRes.path;
      const hostEnvOverrides = envOverride
        ? { ...envOverride }
        : sessCtx?.env && Object.keys(sessCtx.env).length > 0
          ? { ...sessCtx.env }
          : !sessCtx
            ? resolveHostLocationEnv(binRes)
            : {};
      const hasEnvOverrides = Object.keys(hostEnvOverrides).length > 0;
      const effectiveRunEnv = hasEnvOverrides ? { ...effectiveEnv, ...hostEnvOverrides } : effectiveEnv;

      let activeUrl = rpcRuntime.getManagedUrl(hasEnvOverrides ? hostEnvOverrides : null) || (hasEnvOverrides ? "" : await probeServerUrl());
      if (!activeUrl && targetBin && targetId && (manageServerOption === true || profile === "rpc" || typeof spawnServer === "function" || (!hasMockTransport && typeof findBinOverride !== "function" && manageServerOption !== false))) {
        try {
          activeUrl = await rpcRuntime.ensureServer({
            bin: targetBin,
            cwd: targetCwd || sessCtx?.cwd || effectiveHome,
            env: hasEnvOverrides ? hostEnvOverrides : null,
          });
          if (!hasEnvOverrides) {
            cachedServerUrl = activeUrl;
            cachedServerAt = Date.now();
          }
        } catch {
          activeUrl = "";
        }
      }
      if (activeUrl && targetId && shouldUseRpcStream({ activeUrl, profile })) {
        try {
          return await rpcRuntime.dispatchPrompt({
            baseUrl: activeUrl,
            sessionId: targetId,
            prompt: message,
            cwd: targetCwd,
            model,
            taskId,
            store,
            bin: targetBin,
          });
        } catch (err) {
          if (manageServerOption === true || sseOption === true || profile === "rpc") {
            throw err;
          }
        }
      }
      const ocModelObj =
        model && model.includes("/")
          ? { providerID: model.split("/")[0], modelID: model.split("/").slice(1).join("/") }
          : undefined;
      if (activeUrl && targetId) {
        try {
          const ocHeaders = {
            "content-type": "application/json",
            accept: "application/json",
            ...(targetCwd ? { "x-opencode-directory": targetCwd } : {}),
          };
          const res = await runFetch(`${activeUrl}/session/${encodeURIComponent(targetId)}/message`, {
            method: "POST",
            headers: ocHeaders,
            body: JSON.stringify({
              parts: [{ type: "text", text: message }],
              ...(ocModelObj ? { model: ocModelObj } : {}),
            }),
          });
          if (res.ok) {
            const text = sanitizeSensitiveText(await res.text().catch(() => "")).slice(0, 400);
            if (taskId && store) {
              store.updateTask(taskId, {
                status: "working",
                statusMessage: "Delivered to active OpenCode server session",
                remoteStopSupported: false,
              });
            }
            return {
              delivered: true,
              transport: "opencode_http",
              foregroundVisible: true,
              remoteStopSupported: false,
              output: text || `Delivered to OpenCode session ${targetId}`,
            };
          }
        } catch {
          // Fall back to opencode run --session CLI.
        }
      }

      if (!targetBin || !targetId) {
        await winState.refresh();
        if (winState.get().detected) {
          return await pushViaCua({ engine: "opencode", message, cwd: targetCwd, cuaClient });
        }
        if (!targetBin) throw new Error("OpenCode server is offline and opencode CLI is not installed.");
      }
      const guard = await guardMacAppQuarantine({
        engine: "opencode",
        bin: targetBin,
        checkQuarantine,
        winState,
        cuaClient,
        message,
        allowCuaFallback: true,
      });
      if (guard.cuaResult) return guard.cuaResult;
      const args = ["run", "--session", targetId, "--format", "json"];
      if (model) args.push("-m", model);
      args.push(message);
      const child = runSpawnCli({
        bin: targetBin,
        args,
        cwd,
        ...(hasEnvOverrides ? { env: effectiveRunEnv } : {}),
        taskId,
        store,
        parseLine: parseOpenCodeLine,
      });
      return {
        delivered: true,
        transport: "opencode_cli",
        foregroundVisible: false,
        pid: child.pid || null,
      };
    },
    async inspect(task) {
      if (task?.transport === "opencode_http" && task?.remoteStopSupported) {
        return null;
      }
      return await baseInspector(task);
    },
    async cancel(task, reason) {
      if (task?.transport === "opencode_http" && task?.remoteStopSupported) {
        return await rpcRuntime.abortTurn(task, reason);
      }
      return await baseCanceller(task, reason);
    },
    async close() {
      await rpcRuntime.close();
    },
  };
}
