import os from "node:os";
import path from "node:path";

import { ACP_AGENT_CATALOG, detectAcpAgent, resolveAcpAgentDefinition } from "../acp-registry.js";
import { createAcpProvider } from "../acp-runner.js";
import {
  applyAvailabilityToProbe,
  evaluateEngineAvailability,
  inspectAccioAuth,
  inspectFactoryAuth,
  inspectHermesAuth,
  inspectOpenClawAuth,
} from "../availability.js";
import { launchProjectIdeWindow, pushViaCua } from "../cua-push.js";
import { AGENT_ECOSYSTEM_CATALOG, resolveEcosystemDescriptor, scanAgentEcosystem } from "../ecosystem-discovery.js";
import { scanAccioSessions } from "../../ui/sessions/accio.js";
import { scanFactorySessions } from "../../ui/sessions/factory.js";
import { scanHermesSessions } from "../../ui/sessions/hermes.js";
import { scanOpenClawSessions } from "../../ui/sessions/openclaw.js";
import {
  scanClawShellAndDesktopSessions,
  scanCoPawSessions,
  scanMoonClawSessions,
  scanQoderSessions,
} from "../../ui/sessions/ecosystem.js";
import { findBundledAppExecutable, resolveCwdPath } from "./bin-resolve.js";
import { createWindowProbeState, formatCuaDispatchResult } from "./cli-runner.js";

const GATEWAY_HEALTH_URLS = Object.freeze({
  accio: (env) => `http://127.0.0.1:${env?.ACCIO_GATEWAY_PORT || 4097}/health`,
  openclaw: (env) => `http://127.0.0.1:${env?.OPENCLAW_GATEWAY_PORT || 18789}/health`,
  moonclaw: (env) => `http://127.0.0.1:${env?.MOONGATE_PORT || 15721}/health`,
});

async function probeLoopbackGateway(url, timeoutMs = 350) {
  if (!url || typeof fetch !== "function") return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { method: "GET", signal: ctrl.signal });
    return Boolean(res && res.status < 500);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function scanSessionsForEcosystemEngine(engine, { homeDir, env = process.env } = {}) {
  const clean = String(engine || "").toLowerCase().trim();
  if (clean === "accio") return scanAccioSessions(homeDir);
  if (clean === "factory-droid") return scanFactorySessions(homeDir);
  if (clean === "hermes") return scanHermesSessions(homeDir);
  if (clean === "openclaw") return scanOpenClawSessions(homeDir, "", { env });
  if (clean === "moonclaw") return scanMoonClawSessions(homeDir, "", { env });
  if (clean === "qoder") return scanQoderSessions(homeDir);
  if (clean === "copaw") return scanCoPawSessions(homeDir);
  return scanClawShellAndDesktopSessions(homeDir, clean, { env });
}

function mergeSessionLists(diskSessions = [], acpSessions = []) {
  const bySid = new Map();
  for (const s of diskSessions) {
    if (s?.sessionId) bySid.set(s.sessionId, s);
  }
  for (const s of acpSessions) {
    if (!s?.sessionId) continue;
    const prev = bySid.get(s.sessionId);
    if (!prev) {
      bySid.set(s.sessionId, s);
    } else {
      bySid.set(s.sessionId, {
        ...prev,
        ...s,
        cwd: s.cwd || prev.cwd || "",
        title: prev.title || s.title || "",
        preview: prev.preview || s.preview || "",
        mtimeMs: Math.max(prev.mtimeMs || 0, s.mtimeMs || 0),
        extra: { ...(prev.extra || {}), ...(s.extra || {}) },
      });
    }
  }
  return Array.from(bySid.values()).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
}

function inspectAuthForEngine(engine, { homeDir, env }) {
  if (engine === "hermes") return inspectHermesAuth({ home: homeDir, env });
  if (engine === "openclaw") return inspectOpenClawAuth({ home: homeDir, env });
  if (engine === "factory-droid") return inspectFactoryAuth({ home: homeDir, env });
  if (engine === "accio") return inspectAccioAuth({ home: homeDir });
  return { loggedIn: true, reason: "default" };
}

/**
 * Create an enriched provider for any ACP or Desktop/Claw ecosystem engine.
 * Combines live ACP dispatch, Gateway health probes, CUA window push, and rich disk session scanning.
 */
export function createEcosystemAppAdapter({
  engine,
  label = "",
  descriptor = null,
  acpDef = null,
  env = process.env,
  homeDir = os.homedir(),
  acpManager = null,
  cuaClient,
  openWindowWaitMs,
  probeGatewayFn,
} = {}) {
  const cleanEng = String(engine || descriptor?.engine || acpDef?.engine || "").toLowerCase().trim();
  const ecoDesc = descriptor || resolveEcosystemDescriptor(cleanEng);
  const resolvedAcpDef = acpDef || resolveAcpAgentDefinition(cleanEng);
  const displayLabel = label || ecoDesc?.label || resolvedAcpDef?.label || cleanEng;
  const winState = createWindowProbeState(cleanEng, { cuaClient });
  let gatewayAlive = false;
  let cachedEcoEntry = descriptor || null;
  let cachedBundledDesktopExe = descriptor?.desktopExecutable || "";
  let resolvedBundledOnce = Boolean(descriptor);

  const acpBase = resolvedAcpDef
    ? createAcpProvider({ def: resolvedAcpDef, env, homeDir, acpManager })
    : null;

  const getEcoEntry = ({ forceRefresh = false } = {}) => {
    if (!forceRefresh && cachedEcoEntry) return cachedEcoEntry;
    try {
      cachedEcoEntry = scanAgentEcosystem({ home: homeDir, env }).byEngine.get(cleanEng) || descriptor || null;
    } catch {
      cachedEcoEntry = descriptor || null;
    }
    return cachedEcoEntry;
  };

  const getDesktopExe = ({ forceRefresh = false } = {}) => {
    const eco = getEcoEntry({ forceRefresh });
    if (eco?.desktopExecutable) return eco.desktopExecutable;
    if (!forceRefresh && resolvedBundledOnce) return cachedBundledDesktopExe;
    resolvedBundledOnce = true;
    cachedBundledDesktopExe = findBundledAppExecutable(cleanEng, { home: homeDir, env }) || "";
    return cachedBundledDesktopExe;
  };

  const listAllSessions = ({ limit = 80 } = {}) => {
    const disk = scanSessionsForEcosystemEngine(cleanEng, { homeDir, env });
    const acp = acpManager ? acpManager.listKnownSessions({ engine: cleanEng }) : [];
    return mergeSessionLists(disk, acp).slice(0, limit);
  };

  return {
    name: cleanEng,
    supportsPush: true,
    listSessions: listAllSessions,
    resolveSessionContext(sessionId) {
      const cleanSid = String(sessionId || "").trim();
      if (!cleanSid) return null;
      const disk = scanSessionsForEcosystemEngine(cleanEng, { homeDir, env });
      const hit = disk.find((s) => s.sessionId === cleanSid || s.sessionKey === cleanSid);
      if (!hit) return null;
      return {
        cwd: hit.cwd || "",
        sessionKey: hit.sessionKey || "",
        hostId: hit.hostId || "",
        hostLabel: hit.hostLabel || "",
      };
    },
    async refreshProbe(opts) {
      getEcoEntry({ forceRefresh: true });
      resolvedBundledOnce = false;
      await winState.refresh(opts).catch(() => {});
      const gwUrlFactory = GATEWAY_HEALTH_URLS[cleanEng];
      if (gwUrlFactory && String(env?.LOCAL_MCP_DISABLE_ECOSYSTEM_DISCOVERY || "") !== "1") {
        const url = gwUrlFactory(env);
        gatewayAlive =
          typeof probeGatewayFn === "function"
            ? await probeGatewayFn(url).catch(() => false)
            : await probeLoopbackGateway(url);
      }
    },
    probe() {
      const acpInfo = resolvedAcpDef ? detectAcpAgent(resolvedAcpDef, { env, home: homeDir }) : null;
      const eco = getEcoEntry();
      const win = winState.get();
      const windowDetected = Boolean(win.detected);
      const desktopExe = getDesktopExe();
      const cliExe = acpInfo?.acpSupported ? acpInfo.acpBin : eco?.cliExecutable || "";
      const desktopInstalled = Boolean(desktopExe || (eco?.appDirs?.length > 0) || windowDetected);
      const dataDir = eco?.dataDirs?.[0] || eco?.roamingDataDirs?.[0] || "";
      const installed = Boolean(cliExe || desktopInstalled || dataDir || eco?.installed);
      const acpSupported = Boolean(acpInfo?.acpSupported);
      const hasGateway = Boolean(gatewayAlive);

      const transport = acpSupported
        ? "acp"
        : windowDetected
          ? "cua_ui"
          : hasGateway
            ? `${cleanEng}_gateway`
            : desktopInstalled
              ? "cua_ui"
              : "inbox";

      const available = Boolean(acpSupported || windowDetected || hasGateway);
      const auth = inspectAuthForEngine(cleanEng, { homeDir, env });
      const skillCount = (eco?.skillDirs || []).length;
      const kernelHint =
        eco?.embeddedKernels?.length > 0 ? ` [${eco.embeddedKernels.join("+")}]` : "";

      const baseProbe = {
        engine: cleanEng,
        label: displayLabel,
        installed,
        running: Boolean(windowDetected || hasGateway || acpSupported),
        cliInstalled: Boolean(cliExe),
        cliReady: Boolean(cliExe && acpSupported),
        desktopInstalled,
        desktopRunning: windowDetected,
        gatewayRunning: hasGateway,
        available,
        supportsPush: Boolean(acpSupported || windowDetected),
        foregroundPush: windowDetected,
        queueSupported: false,
        bundledBin: Boolean(cliExe || desktopExe),
        windowDetected,
        executable: cliExe || desktopExe || "",
        onPath: Boolean(acpInfo?.onPath),
        source: acpInfo?.source || (desktopInstalled ? "ecosystem_app" : dataDir ? "ecosystem_data" : "none"),
        dataDir,
        skillDirs: eco?.skillDirs || [],
        clawDerivative: Boolean(eco?.clawDerivative),
        embeddedKernels: eco?.embeddedKernels || [],
        acpSupported,
        acpCommand: acpInfo?.acpCommand || "",
        protocolVersion: acpSupported ? acpInfo.protocolVersion : null,
        ...(acpInfo?.registryId ? { acpRegistryId: acpInfo.registryId } : {}),
        ...(eco?.vendor ? { vendor: eco.vendor } : {}),
        ...(eco?.category ? { category: eco.category } : {}),
        transport,
        foregroundHint: acpSupported
          ? `${displayLabel} ACP CLI ready`
          : windowDetected
            ? `${displayLabel} desktop window open (CUA foreground push ready)`
            : desktopInstalled
              ? `Open ${displayLabel} desktop window for CUA foreground push`
              : `${displayLabel} data discovered${kernelHint}; sessions=${skillCount} skills dir(s)`,
        detail: acpSupported
          ? `${displayLabel} ACP ready (${path.basename(cliExe)})${kernelHint}`
          : windowDetected
            ? `${displayLabel} desktop window active (CUA ready)${kernelHint}`
            : desktopInstalled
              ? `${displayLabel} installed (${path.basename(desktopExe || cleanEng)})${kernelHint}`
              : `${displayLabel} workspace/config discovered${kernelHint}`,
      };

      const availability = evaluateEngineAvailability(baseProbe, {
        onPath: acpSupported ? Boolean(acpInfo?.onPath) : true,
        cliEntry: cliExe,
        home: homeDir,
        env,
      });

      const merged = applyAvailabilityToProbe(baseProbe, availability);
      if (acpSupported && !auth.loggedIn && cleanEng === "hermes") {
        merged.authWarning = "Hermes auth not detected in ~/.hermes/.env or auth.json; CLI may rely on shell environment.";
      }
      if (merged.available && eco?.hostId) {
        merged.hostId = eco.hostId;
        merged.hostLabel = eco.hostLabel;
      }
      return merged;
    },
    async dispatch(opts = {}) {
      const { prompt, cwd, task, sessionId = "", modeId = "", policyMode = "default", title = "", strictProjectWindow } = opts;
      const acpInfo = resolvedAcpDef ? detectAcpAgent(resolvedAcpDef, { env, home: homeDir }) : null;
      if (acpBase && acpInfo?.acpSupported) {
        let acpArgsOverride = [];
        if (cleanEng === "openclaw" && sessionId) {
          const ctx = this.resolveSessionContext(sessionId);
          if (ctx?.sessionKey) {
            acpArgsOverride = [...(acpInfo.acpArgs || ["acp"]), "--session", ctx.sessionKey];
          }
        }
        return await acpBase.dispatch({
          ...opts,
          acpCommand: acpArgsOverride.length > 0 ? acpInfo.acpBin : opts.acpCommand || "",
          acpArgs: acpArgsOverride.length > 0 ? acpArgsOverride : opts.acpArgs || [],
          sessionId,
          modeId,
          policyMode,
          task,
        });
      }

      const targetCwd = resolveCwdPath(cwd);
      const eco = getEcoEntry();
      const desktopExe =
        eco?.desktopExecutable ||
        findBundledAppExecutable(cleanEng, { home: homeDir, env }) ||
        "";
      await winState.refresh();
      const canLaunch = Boolean(desktopExe && cuaClient);
      if (winState.get().detected || canLaunch) {
        const cuaRes = await pushViaCua({
          engine: cleanEng,
          message: prompt,
          title,
          cwd: targetCwd,
          strictProjectWindow: Boolean(strictProjectWindow),
          newSession: true,
          cuaClient,
          openWindowWaitMs,
          launchApp: desktopExe
            ? (dir) => launchProjectIdeWindow({ executable: desktopExe, cwd: dir || homeDir })
            : undefined,
        });
        return formatCuaDispatchResult(cuaRes);
      }
      throw new Error(`${displayLabel} has no active ACP CLI or desktop window for push dispatch; sessions & skills remain readable.`);
    },
    async pushMessage(opts = {}) {
      const { targetId = "", message, cwd, title = "", strictProjectWindow } = opts;
      const acpInfo = resolvedAcpDef ? detectAcpAgent(resolvedAcpDef, { env, home: homeDir }) : null;
      if (acpBase && acpInfo?.acpSupported && acpManager && opts.task) {
        return await acpBase.dispatch({
          ...opts,
          prompt: message,
          sessionId: targetId,
        });
      }
      const targetCwd = resolveCwdPath(cwd);
      const eco = getEcoEntry();
      const desktopExe =
        eco?.desktopExecutable ||
        findBundledAppExecutable(cleanEng, { home: homeDir, env }) ||
        "";
      await winState.refresh();
      if (winState.get().detected || (desktopExe && cuaClient)) {
        return await pushViaCua({
          engine: cleanEng,
          message,
          title,
          cwd: targetCwd,
          strictProjectWindow: Boolean(strictProjectWindow),
          cuaClient,
          openWindowWaitMs,
          launchApp: desktopExe
            ? (dir) => launchProjectIdeWindow({ executable: desktopExe, cwd: dir || homeDir })
            : undefined,
        });
      }
      throw new Error(`${displayLabel} desktop window is not running and no active ACP CLI was found.`);
    },
  };
}

const CORE_MANAGED_ENGINES = new Set([
  "antigravity",
  "codex",
  "claude",
  "gemini",
  "opencode",
  "pi",
  "dsh",
  "workbuddy",
  "zcode",
  "cursor",
  "windsurf",
]);

/**
 * Populate a provider map with all installed ecosystem apps (Alibaba Accio/Qoder/CoPaw,
 * Factory Droid, Hermes, OpenClaw/Moltbot/Clawdbot, MoonClaw, Claw derivatives, and installed ACP CLIs)
 * cleanly without overwriting existing core providers.
 */
export function registerEcosystemProviders(map, { env = process.env, homeDir = os.homedir(), acpManager = null, cuaClient } = {}) {
  let ecoScan = null;
  try {
    ecoScan = scanAgentEcosystem({ home: homeDir, env });
  } catch {
    ecoScan = { agents: [], byEngine: new Map() };
  }

  // 1. Register enriched adapters for key first-class ecosystems & discovered apps
  for (const agent of ecoScan.agents) {
    if (CORE_MANAGED_ENGINES.has(agent.engine) || map.has(agent.engine)) continue;
    const acpDef = resolveAcpAgentDefinition(agent.engine);
    map.set(
      agent.engine,
      createEcosystemAppAdapter({
        engine: agent.engine,
        label: agent.label,
        descriptor: agent,
        acpDef,
        env,
        homeDir,
        acpManager,
        cuaClient,
      })
    );
  }

  // 2. Also inspect all ACP catalog entries not yet in map
  for (const def of ACP_AGENT_CATALOG) {
    if (map.has(def.engine) || CORE_MANAGED_ENGINES.has(def.engine)) continue;
    const isCoreAcp = def.engine === "kimi" || def.engine === "qwen-code";
    const detected = isCoreAcp ? null : detectAcpAgent(def, { env, home: homeDir });
    if (!isCoreAcp && !detected?.acpSupported) continue;

    // Enrich engines that have dedicated local disk session scanners
    if (["factory-droid", "hermes", "openclaw", "moonclaw", "qoder", "copaw", "traecli"].includes(def.engine)) {
      map.set(
        def.engine,
        createEcosystemAppAdapter({
          engine: def.engine,
          label: def.label,
          acpDef: def,
          descriptor: ecoScan.byEngine.get(def.engine) || null,
          env,
          homeDir,
          acpManager,
          cuaClient,
        })
      );
    } else {
      map.set(def.engine, createAcpProvider({ def, env, homeDir, acpManager }));
    }
  }

  return map;
}
