import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PLATFORM = os.platform();

const BIN_NAME_TO_ENGINE = Object.freeze({
  opencode: "opencode",
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  kimi: "kimi",
  qwen: "qwen-code",
  "qwen-code": "qwen-code",
  gemini: "gemini",
  dsh: "dsh",
  pi: "pi",
  codebuddy: "workbuddy",
  workbuddy: "workbuddy",
  "cursor-agent": "cursor",
  "kiro-cli": "kiro",
  qodercli: "qoder",
  qoder: "qoder",
  cline: "cline",
  kilo: "kilo",
  droid: "factory-droid",
  hermes: "hermes",
  "hermes-acp": "hermes",
  openclaw: "openclaw",
  moltbot: "openclaw",
  clawdbot: "openclaw",
  moonclaw: "moonclaw",
  copaw: "copaw",
  auggie: "auggie",
  copilot: "github-copilot-cli",
  agy: "antigravity",
});

const ENGINE_SELF_APP_PATTERN = Object.freeze({
  opencode: /^opencode(?:[\s_-].*)?$/i,
  claude: /^claude(?:\s+code|\s+desktop)?$/i,
  codex: /^codex(?:\s+app|\s+desktop)?$/i,
  gemini: /^gemini(?:\s+cli)?$/i,
  dsh: /^(?:dsh|deepseek\s*harness)$/i,
  workbuddy: /^(?:workbuddy|codebuddy)$/i,
  zcode: /^zcode$/i,
  antigravity: /^antigravity$/i,
  cursor: /^cursor$/i,
  windsurf: /^windsurf$/i,
  kimi: /^kimi$/i,
  "qwen-code": /^qwen(?:\s*code)?$/i,
  pi: /^pi$/i,
  kiro: /^kiro$/i,
  qoder: /^qoder(?:\s+(?:ide|cli))?$/i,
  cline: /^cline$/i,
  kilo: /^kilo(?:\s*code)?$/i,
  "factory-droid": /^factory(?:\s+(?:droid|desktop))?$/i,
  hermes: /^hermes(?:\s+agent)?$/i,
  openclaw: /^(?:openclaw|moltbot|clawdbot)$/i,
  moonclaw: /^moon\s*claw$/i,
  copaw: /^copaw$/i,
  accio: /^accio$/i,
  traecli: /^trae(?:\s+solo)?(?:\s+cn)?$/i,
  auggie: /^auggie$/i,
});

const IGNORED_HOST_APP_NAMES = new Set([
  "localmcp",
  "local-mcp",
  "electron",
  "microsoft",
  "windowsapps",
  "common files",
  "internet explorer",
  "windows nt",
  "windows powershell",
  "windows defender",
]);

function hasNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

export function resolveUserPath(rawPath, home = os.homedir()) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(home, s.slice(2));
  }
  return path.resolve(s);
}

function normalizePathKey(p) {
  const resolved = path.resolve(String(p || ""));
  return PLATFORM === "win32" ? resolved.toLowerCase() : resolved;
}

function slugifyHostId(label) {
  return (
    String(label || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "host-app"
  );
}

function readJsonSafe(filePath, readFileSyncFn = readFileSync) {
  try {
    return JSON.parse(String(readFileSyncFn(filePath, "utf8") || "").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function inferEngineFromBinNames(baseNames = []) {
  for (const raw of Array.isArray(baseNames) ? baseNames : [baseNames]) {
    const clean = path
      .basename(String(raw || "").trim())
      .replace(/\.(?:exe|cmd|bat|ps1)$/i, "")
      .toLowerCase();
    if (clean && BIN_NAME_TO_ENGINE[clean]) {
      return BIN_NAME_TO_ENGINE[clean];
    }
  }
  return "";
}

function isSelfAppForEngine(appName, engine) {
  const normName = String(appName || "")
    .replace(/\.app$/i, "")
    .trim();
  if (!normName) return false;
  const eng = String(engine || "").toLowerCase();
  const pat = ENGINE_SELF_APP_PATTERN[eng];
  if (pat && pat.test(normName)) return true;
  if (eng && normName.toLowerCase() === eng) return true;
  return false;
}

export function resolvePlatformEnvDirs({ platform = PLATFORM, home = os.homedir(), env = process.env } = {}) {
  const disableDiscovery = String(env?.LOCAL_MCP_DISABLE_HOST_DISCOVERY || "") === "1";
  const isCustomHome = normalizePathKey(home) !== normalizePathKey(os.homedir());
  const useInheritedOsEnv = !isCustomHome || (Boolean(env) && env !== process.env);

  if (platform === "win32") {
    const localAppData =
      useInheritedOsEnv && hasOwn(env, "LOCALAPPDATA")
        ? hasNonEmptyString(env.LOCALAPPDATA)
          ? resolveUserPath(env.LOCALAPPDATA, home)
          : ""
        : path.join(home, "AppData", "Local");
    const appData =
      useInheritedOsEnv && hasOwn(env, "APPDATA")
        ? hasNonEmptyString(env.APPDATA)
          ? resolveUserPath(env.APPDATA, home)
          : ""
        : path.join(home, "AppData", "Roaming");

    const explicitPf =
      useInheritedOsEnv &&
      (hasOwn(env, "ProgramFiles") ||
        hasOwn(env, "PROGRAMFILES") ||
        hasOwn(env, "ProgramW6432") ||
        hasOwn(env, "ProgramFiles(x86)"));
    const programFilesRoots = [];
    const seen = new Set();
    const pushRoot = (dir) => {
      if (!hasNonEmptyString(dir)) return;
      const res = resolveUserPath(dir, home);
      const key = res.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        programFilesRoots.push(res);
      }
    };
    if (explicitPf) {
      pushRoot(env?.ProgramFiles || env?.PROGRAMFILES);
      pushRoot(env?.ProgramW6432);
      pushRoot(env?.["ProgramFiles(x86)"]);
    } else if (!isCustomHome && !disableDiscovery) {
      pushRoot(process.env.ProgramFiles || "C:\\Program Files");
      pushRoot(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)");
    }

    const appRoots = [];
    const seenAppRoots = new Set();
    const pushAppRoot = (dir) => {
      if (!hasNonEmptyString(dir)) return;
      const res = resolveUserPath(dir, home);
      const key = res.toLowerCase();
      if (!seenAppRoots.has(key)) {
        seenAppRoots.add(key);
        appRoots.push(res);
      }
    };
    if (!disableDiscovery) {
      if (hasNonEmptyString(env?.LOCAL_MCP_HOST_APP_DIRS)) {
        for (const extra of String(env.LOCAL_MCP_HOST_APP_DIRS).split(path.delimiter)) {
          pushAppRoot(extra);
        }
      }
      if (localAppData) {
        pushAppRoot(path.join(localAppData, "Programs"));
        pushAppRoot(localAppData);
        const packagesRoot = path.join(localAppData, "Packages");
        if (existsSync(packagesRoot)) {
          try {
            for (const pkg of readdirSync(packagesRoot, { withFileTypes: true })) {
              if (!pkg.isDirectory()) continue;
              const localCacheLocal = path.join(packagesRoot, pkg.name, "LocalCache", "Local");
              if (existsSync(localCacheLocal)) {
                pushAppRoot(localCacheLocal);
              }
            }
          } catch {}
        }
      }
      for (const pf of programFilesRoots) {
        pushAppRoot(pf);
      }
    }

    return {
      disableDiscovery,
      isCustomHome,
      useInheritedOsEnv,
      localAppData,
      appData,
      programFilesRoots,
      appRoots,
    };
  }

  const appRoots = [];
  const seenAppRoots = new Set();
  const pushAppRoot = (dir) => {
    if (!hasNonEmptyString(dir)) return;
    const res = resolveUserPath(dir, home);
    if (!seenAppRoots.has(res)) {
      seenAppRoots.add(res);
      appRoots.push(res);
    }
  };
  if (!disableDiscovery) {
    if (hasNonEmptyString(env?.LOCAL_MCP_HOST_APP_DIRS)) {
      for (const extra of String(env.LOCAL_MCP_HOST_APP_DIRS).split(path.delimiter)) {
        pushAppRoot(extra);
      }
    }
    if (platform === "darwin") {
      if (!isCustomHome || String(env?.LOCAL_MCP_SCAN_SYSTEM_APPS || "") === "1") {
        pushAppRoot("/Applications");
      }
      pushAppRoot(path.join(home, "Applications"));
    } else {
      if (!isCustomHome || String(env?.LOCAL_MCP_SCAN_SYSTEM_APPS || "") === "1") {
        pushAppRoot("/opt");
      }
      pushAppRoot(path.join(home, ".local", "opt"));
      pushAppRoot(path.join(home, "Applications"));
    }
  }

  const appSupportDir =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : useInheritedOsEnv && hasNonEmptyString(env?.XDG_CONFIG_HOME)
        ? resolveUserPath(env.XDG_CONFIG_HOME, home)
        : path.join(home, ".config");

  return {
    disableDiscovery,
    isCustomHome,
    useInheritedOsEnv,
    localAppData: path.join(home, ".local", "share"),
    appData: appSupportDir,
    programFilesRoots: [],
    appRoots,
  };
}

function inspectHostDesktopAuth(hostUserDataDir, { existsSyncFn = existsSync, readFileSyncFn = readFileSync } = {}) {
  if (!hostUserDataDir) return { loggedIn: false, reason: "" };
  const hubConfigPath = path.join(hostUserDataDir, "hub-config.json");
  if (!existsSyncFn(hubConfigPath)) return { loggedIn: false, reason: "" };
  const data = readJsonSafe(hubConfigPath, readFileSyncFn);
  if (!data || typeof data !== "object") return { loggedIn: false, reason: "" };
  if (data.hasEverLoggedIn === true) {
    return { loggedIn: true, reason: "host_hub_config" };
  }
  if (data.tokens && typeof data.tokens === "object") {
    for (const val of Object.values(data.tokens)) {
      if (typeof val === "string" && val.trim().length > 0) {
        return { loggedIn: true, reason: "host_hub_tokens" };
      }
    }
  }
  return { loggedIn: false, reason: "" };
}

export const HOST_RUNTIME_DESCRIPTORS = Object.freeze([
  {
    hostId: "minimax-design",
    hostLabel: "MiniMax Design",
    engines: ["opencode"],
    appNames: ["MiniMax Design", "MiniMax-Design", "MiniMaxDesign"],
    bundledBinRelPaths: {
      opencode: {
        win32: [
          "current/resources/opencode/opencode.exe",
          "resources/opencode/opencode.exe",
          "current/resources/opencode/opencode.cmd",
          "resources/opencode/opencode.cmd",
        ],
        darwin: [
          "Contents/Resources/opencode/opencode",
          "Contents/Resources/bin/opencode",
          "Contents/Resources/sidecar/opencode",
        ],
        linux: [
          "resources/opencode/opencode",
          "resources/bin/opencode",
          "resources/sidecar/opencode",
        ],
      },
    },
    resolveUserDataRoot({ platform = PLATFORM, home = os.homedir(), env = process.env } = {}) {
      const dirs = resolvePlatformEnvDirs({ platform, home, env });
      if (!dirs.appData) return "";
      return path.join(dirs.appData, "@hilo", "desktop");
    },
    resolveOpenCodePaths({ platform = PLATFORM, home = os.homedir(), env = process.env } = {}) {
      const hostUserDataDir = this.resolveUserDataRoot({ platform, home, env });
      if (!hostUserDataDir) return null;
      const aiRuntimeDir = path.join(hostUserDataDir, "ai-runtime");
      return {
        hostUserDataDir,
        dataHome: path.join(aiRuntimeDir, "data-home"),
        configHome: path.join(aiRuntimeDir, "config-home"),
        cacheHome: path.join(aiRuntimeDir, "cache-home"),
        stateHome: path.join(aiRuntimeDir, "state-home"),
        runtimeHome: path.join(aiRuntimeDir, "home"),
      };
    },
  },
]);

function buildAppNameVariants(descriptor, appDirName) {
  const clean = String(appDirName || "")
    .replace(/\.app$/i, "")
    .trim()
    .toLowerCase();
  if (!clean) return false;
  return descriptor.appNames.some((n) => clean === n.toLowerCase() || clean.startsWith(`${n.toLowerCase()} `));
}

function resolveDescriptorMatch(appDirName, hostIdHint = "") {
  for (const desc of HOST_RUNTIME_DESCRIPTORS) {
    if (hostIdHint && desc.hostId === hostIdHint) return desc;
    if (buildAppNameVariants(desc, appDirName)) return desc;
  }
  return null;
}

const HOST_INDEX_TTL_MS = 5000;
const hostBinIndexCache = new Map();
const SKIP_RESOURCE_SUBDIRS = new Set([
  "app",
  "app.asar.unpacked",
  "node_modules",
  "locales",
  "assets",
  "models",
  "extensions",
  "translations",
  "dictionaries",
  "icons",
  "images",
  "fonts",
  "themes",
  "web",
  "static",
  "comfyui",
  "vcredist",
]);

export function clearEmbeddedRuntimeCache() {
  hostBinIndexCache.clear();
}

function listDirEntriesSafe(dirPath, readdirSyncFn = readdirSync) {
  try {
    return readdirSyncFn(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isDirEntry(entry) {
  if (!entry || typeof entry === "string") return false;
  if (typeof entry.isDirectory === "function" && entry.isDirectory()) return true;
  if (typeof entry.isSymbolicLink === "function" && entry.isSymbolicLink()) return true;
  return false;
}

function indexHostAppSubdir(indexMap, dirPath, { appDir, appName, descriptor, platform, readdirSyncFn, existsSyncFn }) {
  if (!dirPath || !existsSyncFn(dirPath)) return;
  const entries = listDirEntriesSafe(dirPath, readdirSyncFn);
  for (const entry of entries) {
    const name = String(entry?.name || entry || "").trim();
    if (!name) continue;
    if (typeof entry !== "string" && isDirEntry(entry)) continue;
    const lowerName = name.toLowerCase();
    if (platform === "win32") {
      if (!/\.(?:exe|cmd|bat)$/i.test(lowerName)) continue;
    } else if (/\.(?:dll|so|dylib|json|txt|md|png|svg|ico|webp|jpg|yaml|yml|asar|pak|dat|bin|node)$/i.test(lowerName)) {
      continue;
    }
    const stem = lowerName.replace(/\.(?:exe|cmd|bat)$/i, "");
    const fullPath = path.join(dirPath, name);
    for (const key of [lowerName, stem]) {
      let arr = indexMap.get(key);
      if (!arr) {
        arr = [];
        indexMap.set(key, arr);
      }
      arr.push({ path: fullPath, appDir, appName, descriptor });
    }
  }
}

function buildHostExecutableIndex({ platform = PLATFORM, appRoots = [], existsSyncFn = existsSync, readdirSyncFn = readdirSync } = {}) {
  const indexMap = new Map();
  const seenApps = new Set();

  const scanResourceRoot = (resDir, meta) => {
    if (!existsSyncFn(resDir)) return;
    const entries = listDirEntriesSafe(resDir, readdirSyncFn);
    for (const entry of entries) {
      const subName = String(entry?.name || entry || "").trim();
      if (!subName) continue;
      if (typeof entry !== "string" && !isDirEntry(entry)) continue;
      const lowerSub = subName.toLowerCase();
      if (lowerSub === "app.asar.unpacked") {
        indexHostAppSubdir(indexMap, path.join(resDir, subName, "bin"), meta);
        indexHostAppSubdir(indexMap, path.join(resDir, subName, "node_modules", ".bin"), meta);
        continue;
      }
      if (SKIP_RESOURCE_SUBDIRS.has(lowerSub)) continue;
      const subPath = path.join(resDir, subName);
      indexHostAppSubdir(indexMap, subPath, meta);
      if (lowerSub === "runtime") {
        const runtimeChildren = listDirEntriesSafe(subPath, readdirSyncFn);
        for (const rtEntry of runtimeChildren) {
          if (typeof rtEntry !== "string" && !isDirEntry(rtEntry)) continue;
          const rtName = String(rtEntry?.name || rtEntry || "").trim();
          if (rtName && !SKIP_RESOURCE_SUBDIRS.has(rtName.toLowerCase())) {
            indexHostAppSubdir(indexMap, path.join(subPath, rtName), meta);
          }
        }
      }
    }
  };

  for (const appRoot of appRoots) {
    if (!appRoot || !existsSyncFn(appRoot)) continue;
    const entries = listDirEntriesSafe(appRoot, readdirSyncFn);
    for (const entry of entries) {
      if (typeof entry !== "string" && !isDirEntry(entry)) continue;
      const appName = String(entry?.name || entry || "").trim();
      if (!appName) continue;
      const cleanLower = appName.replace(/\.app$/i, "").toLowerCase();
      if (IGNORED_HOST_APP_NAMES.has(cleanLower)) continue;
      if (platform === "darwin" && !appName.endsWith(".app")) continue;

      const appDir = path.join(appRoot, appName);
      const appKey = normalizePathKey(appDir);
      if (seenApps.has(appKey)) continue;
      seenApps.add(appKey);

      const meta = {
        appDir,
        appName,
        descriptor: resolveDescriptorMatch(appName),
        platform,
        readdirSyncFn,
        existsSyncFn,
      };
      if (platform === "darwin") {
        scanResourceRoot(path.join(appDir, "Contents", "Resources"), meta);
        indexHostAppSubdir(indexMap, path.join(appDir, "Contents", "Helpers"), meta);
      } else if (platform === "win32") {
        scanResourceRoot(path.join(appDir, "current", "resources"), meta);
        scanResourceRoot(path.join(appDir, "resources"), meta);
        indexHostAppSubdir(indexMap, path.join(appDir, "sidecar"), meta);
        indexHostAppSubdir(indexMap, path.join(appDir, "bin"), meta);
        // Support Squirrel `app-*` and versioned `versions/*` layouts (e.g. Factory `app-0.201.0`, Accio `versions/0.39.2`).
        const appChildren = listDirEntriesSafe(appDir, readdirSyncFn);
        const squirrelDirs = appChildren
          .map((c) => String(c?.name || c || "").trim())
          .filter((n) => /^app-\d/i.test(n))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const sqName of squirrelDirs) {
          scanResourceRoot(path.join(appDir, sqName, "resources"), meta);
        }
        for (const child of appChildren) {
          const childName = String(child?.name || child || "").trim();
          if (childName && childName.toLowerCase() === "versions") {
            const verRoot = path.join(appDir, childName);
            const verNames = listDirEntriesSafe(verRoot, readdirSyncFn)
              .map((v) => String(v?.name || v || "").trim())
              .filter(Boolean)
              .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
            if (verNames[0]) {
              scanResourceRoot(path.join(verRoot, verNames[0], "resources"), meta);
            }
          }
        }
      } else {
        scanResourceRoot(path.join(appDir, "resources"), meta);
        indexHostAppSubdir(indexMap, path.join(appDir, "sidecar"), meta);
        indexHostAppSubdir(indexMap, path.join(appDir, "bin"), meta);
      }
    }
  }
  return indexMap;
}

function getCachedHostExecutableIndex({ platform = PLATFORM, appRoots = [], existsSyncFn = existsSync, readdirSyncFn = readdirSync } = {}) {
  const canCache = existsSyncFn === existsSync && readdirSyncFn === readdirSync;
  const cacheKey = `${platform}|${appRoots.map((p) => normalizePathKey(p)).join(";")}`;
  if (canCache) {
    const cached = hostBinIndexCache.get(cacheKey);
    if (cached && Date.now() - cached.at < HOST_INDEX_TTL_MS) {
      return cached.indexMap;
    }
  }
  const indexMap = buildHostExecutableIndex({ platform, appRoots, existsSyncFn, readdirSyncFn });
  if (canCache) {
    hostBinIndexCache.set(cacheKey, { at: Date.now(), indexMap });
    if (hostBinIndexCache.size > 24) {
      const oldestKey = hostBinIndexCache.keys().next().value;
      if (oldestKey !== undefined) hostBinIndexCache.delete(oldestKey);
    }
  }
  return indexMap;
}

/**
 * Scan installed desktop host applications for embedded/bundled CLI executables.
 * Respects injected { env, home, platform } strictly so tests stay isolated.
 */
export function findHostBundledExecutables(
  baseNames,
  {
    engine = "",
    platform = PLATFORM,
    home = os.homedir(),
    env = process.env,
    existsSyncFn = existsSync,
    readdirSyncFn = readdirSync,
  } = {}
) {
  const names = (Array.isArray(baseNames) ? baseNames : [baseNames]).map((x) => String(x || "").trim()).filter(Boolean);
  if (names.length === 0) return [];
  const targetEngine = String(engine || inferEngineFromBinNames(names) || "").trim().toLowerCase();
  const dirs = resolvePlatformEnvDirs({ platform, home, env });
  if (dirs.disableDiscovery || dirs.appRoots.length === 0) return [];

  const results = [];
  const seenBinKeys = new Set();

  const recordHit = ({ binPath, appDir, appName, descriptor }) => {
    const key = normalizePathKey(binPath);
    if (seenBinKeys.has(key)) return;
    seenBinKeys.add(key);

    const selfApp = isSelfAppForEngine(appName, targetEngine);
    const hostLabel = selfApp ? "" : descriptor?.hostLabel || String(appName || "").replace(/\.app$/i, "").trim();
    const hostId = selfApp ? "" : descriptor?.hostId || slugifyHostId(hostLabel);
    results.push({
      path: binPath,
      onPath: false,
      source: selfApp ? "known_dir" : "host_bundled",
      engine: targetEngine,
      hostId,
      hostLabel,
      appDir,
    });
  };

  // 1. Check known host descriptors first for deterministic ordering & canonical labels
  for (const desc of HOST_RUNTIME_DESCRIPTORS) {
    if (targetEngine && !desc.engines.includes(targetEngine)) continue;
    const rels = desc.bundledBinRelPaths?.[targetEngine]?.[platform] || [];
    if (rels.length === 0) continue;
    for (const appRoot of dirs.appRoots) {
      for (const appName of desc.appNames) {
        const dirName = platform === "darwin" && !appName.endsWith(".app") ? `${appName}.app` : appName;
        const appDir = path.join(appRoot, dirName);
        if (!existsSyncFn(appDir)) continue;
        for (const rel of rels) {
          const binPath = path.join(appDir, rel);
          if (existsSyncFn(binPath)) {
            recordHit({ binPath, appDir, appName, descriptor: desc });
            break;
          }
        }
      }
    }
  }

  // 2. Indexed O(1) lookup across installed desktop application resource directories
  const indexMap = getCachedHostExecutableIndex({
    platform,
    appRoots: dirs.appRoots,
    existsSyncFn,
    readdirSyncFn,
  });
  for (const rawBase of names) {
    const lowerBase = String(rawBase || "").trim().toLowerCase();
    if (!lowerBase) continue;
    const hits = indexMap.get(lowerBase) || [];
    for (const hit of hits) {
      if (existsSyncFn(hit.path)) {
        recordHit({
          binPath: hit.path,
          appDir: hit.appDir,
          appName: hit.appName,
          descriptor: hit.descriptor,
        });
      }
    }
  }

  return results;
}

function inspectOpenCodeConfigPaths(opencodeConfigDir, existsSyncFn = existsSync) {
  if (!opencodeConfigDir) return [];
  const paths = [];
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const p = path.join(opencodeConfigDir, name);
    if (existsSyncFn(p)) paths.push(p);
  }
  return paths;
}

function buildLocationObject({
  id,
  kind,
  hostId = "",
  hostLabel = "",
  hostUserDataDir = "",
  bundledBin = "",
  dataHome = "",
  configHome = "",
  cacheHome = "",
  stateHome = "",
  runtimeHome = "",
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
}) {
  const normDataHome = dataHome ? path.resolve(dataHome) : "";
  const normConfigHome = configHome ? path.resolve(configHome) : "";
  const normCacheHome = cacheHome ? path.resolve(cacheHome) : "";
  const normStateHome = stateHome ? path.resolve(stateHome) : "";
  const normRuntimeHome = runtimeHome ? path.resolve(runtimeHome) : "";

  const opencodeDataDir = normDataHome ? path.join(normDataHome, "opencode") : "";
  const dbPath = opencodeDataDir ? path.join(opencodeDataDir, "opencode.db") : "";
  const storageDir = opencodeDataDir ? path.join(opencodeDataDir, "storage") : "";
  const authPath = opencodeDataDir ? path.join(opencodeDataDir, "auth.json") : "";
  const opencodeConfigDir = normConfigHome ? path.join(normConfigHome, "opencode") : "";
  const configPaths = inspectOpenCodeConfigPaths(opencodeConfigDir, existsSyncFn);
  const modelsCachePath = normCacheHome ? path.join(normCacheHome, "opencode", "models.json") : "";
  const hostAuth = hostUserDataDir ? inspectHostDesktopAuth(hostUserDataDir, { existsSyncFn, readFileSyncFn }) : { loggedIn: false, reason: "" };

  const hasDb = Boolean(dbPath && existsSyncFn(dbPath));
  const hasLegacyStorage = Boolean(storageDir && existsSyncFn(path.join(storageDir, "session")));
  const hasAuthFile = Boolean(authPath && existsSyncFn(authPath));
  const hasModelsCache = Boolean(modelsCachePath && existsSyncFn(modelsCachePath));
  const hasDataDir = Boolean(opencodeDataDir && existsSyncFn(opencodeDataDir));

  return {
    id,
    kind,
    hostId,
    hostLabel,
    hostUserDataDir,
    hostLoggedIn: hostAuth.loggedIn,
    hostAuthReason: hostAuth.reason,
    bundledBin,
    dataHome: normDataHome,
    opencodeDataDir,
    dbPath,
    hasDb,
    storageDir,
    hasLegacyStorage,
    authPath,
    hasAuthFile,
    configHome: normConfigHome,
    opencodeConfigDir,
    configPaths,
    cacheHome: normCacheHome,
    modelsCachePath,
    hasModelsCache,
    stateHome: normStateHome,
    runtimeHome: normRuntimeHome,
    hasDataDir,
  };
}

/**
 * Discover all OpenCode data/config locations (env override, user default, and host-bundled XDG trees).
 */
export function discoverOpenCodeLocations({
  platform = PLATFORM,
  home: rawHome = "",
  homeDir = "",
  env = process.env,
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  readFileSyncFn = readFileSync,
} = {}) {
  const home = rawHome || homeDir || os.homedir();
  const dirs = resolvePlatformEnvDirs({ platform, home, env });
  const locations = [];
  const byDataDirKey = new Map();

  const upsertLocation = (candidate) => {
    if (!candidate?.opencodeDataDir) return;
    const key = normalizePathKey(candidate.opencodeDataDir);
    const existing = byDataDirKey.get(key);
    if (!existing) {
      byDataDirKey.set(key, candidate);
      locations.push(candidate);
      return;
    }
    if (!existing.bundledBin && candidate.bundledBin) existing.bundledBin = candidate.bundledBin;
    if (!existing.hostId && candidate.hostId) existing.hostId = candidate.hostId;
    if (!existing.hostLabel && candidate.hostLabel) existing.hostLabel = candidate.hostLabel;
    if (!existing.hostUserDataDir && candidate.hostUserDataDir) existing.hostUserDataDir = candidate.hostUserDataDir;
    if (!existing.hostLoggedIn && candidate.hostLoggedIn) {
      existing.hostLoggedIn = true;
      existing.hostAuthReason = candidate.hostAuthReason;
    }
    if (existing.kind === "default" && candidate.kind === "host_bundled") {
      existing.kind = "host_bundled";
      existing.id = candidate.id;
    }
    if (!existing.configHome && candidate.configHome) {
      existing.configHome = candidate.configHome;
      existing.opencodeConfigDir = candidate.opencodeConfigDir;
      existing.configPaths = candidate.configPaths;
    }
    if (!existing.cacheHome && candidate.cacheHome) {
      existing.cacheHome = candidate.cacheHome;
      existing.modelsCachePath = candidate.modelsCachePath;
      existing.hasModelsCache = candidate.hasModelsCache;
    }
    if (!existing.stateHome && candidate.stateHome) existing.stateHome = candidate.stateHome;
    if (!existing.runtimeHome && candidate.runtimeHome) existing.runtimeHome = candidate.runtimeHome;
  };

  const defaultDataHome = path.join(home, ".local", "share");
  const defaultConfigHome = path.join(home, ".config");
  const defaultCacheHome = path.join(home, ".cache");
  const defaultStateHome = path.join(home, ".local", "state");

  const envDataHome = dirs.useInheritedOsEnv && hasNonEmptyString(env?.XDG_DATA_HOME) ? resolveUserPath(env.XDG_DATA_HOME, home) : "";
  const envConfigHome = dirs.useInheritedOsEnv && hasNonEmptyString(env?.XDG_CONFIG_HOME) ? resolveUserPath(env.XDG_CONFIG_HOME, home) : "";
  const envCacheHome = dirs.useInheritedOsEnv && hasNonEmptyString(env?.XDG_CACHE_HOME) ? resolveUserPath(env.XDG_CACHE_HOME, home) : "";
  const envStateHome = dirs.useInheritedOsEnv && hasNonEmptyString(env?.XDG_STATE_HOME) ? resolveUserPath(env.XDG_STATE_HOME, home) : "";

  if (envDataHome) {
    upsertLocation(
      buildLocationObject({
        id: "env",
        kind: "env",
        dataHome: envDataHome,
        configHome: envConfigHome || defaultConfigHome,
        cacheHome: envCacheHome || defaultCacheHome,
        stateHome: envStateHome || defaultStateHome,
        existsSyncFn,
        readFileSyncFn,
      })
    );
  }

  const defaultCandidate = buildLocationObject({
    id: "default",
    kind: "default",
    dataHome: defaultDataHome,
    configHome: envConfigHome || defaultConfigHome,
    cacheHome: envCacheHome || defaultCacheHome,
    stateHome: envStateHome || defaultStateHome,
    existsSyncFn,
    readFileSyncFn,
  });
  const defaultHasArtifacts =
    defaultCandidate.hasDb ||
    defaultCandidate.hasLegacyStorage ||
    defaultCandidate.hasAuthFile ||
    defaultCandidate.configPaths.length > 0 ||
    defaultCandidate.hasDataDir;
  if (!envDataHome || normalizePathKey(envDataHome) !== normalizePathKey(defaultDataHome) && defaultHasArtifacts) {
    upsertLocation(defaultCandidate);
  }

  if (dirs.disableDiscovery) {
    return locations;
  }

  const bundledHits = findHostBundledExecutables(["opencode"], {
    engine: "opencode",
    platform,
    home,
    env,
    existsSyncFn,
    readdirSyncFn,
  });
  const bundledByHostId = new Map();
  for (const hit of bundledHits) {
    if (hit.hostId && !bundledByHostId.has(hit.hostId)) {
      bundledByHostId.set(hit.hostId, hit);
    }
  }

  for (const desc of HOST_RUNTIME_DESCRIPTORS) {
    if (!desc.engines.includes("opencode") || typeof desc.resolveOpenCodePaths !== "function") continue;
    const hostPaths = desc.resolveOpenCodePaths({ platform, home, env });
    if (!hostPaths) continue;
    const hit = bundledByHostId.get(desc.hostId);
    const loc = buildLocationObject({
      id: desc.hostId,
      kind: "host_bundled",
      hostId: desc.hostId,
      hostLabel: desc.hostLabel,
      hostUserDataDir: hostPaths.hostUserDataDir,
      bundledBin: hit?.path || "",
      dataHome: hostPaths.dataHome,
      configHome: hostPaths.configHome,
      cacheHome: hostPaths.cacheHome,
      stateHome: hostPaths.stateHome,
      runtimeHome: hostPaths.runtimeHome,
      existsSyncFn,
      readFileSyncFn,
    });
    if (loc.bundledBin || loc.hasDataDir || loc.hasDb || loc.hasLegacyStorage || loc.hasAuthFile || loc.hostLoggedIn) {
      upsertLocation(loc);
    }
  }

  // Generic sibling AppData / Application Support XDG lookup for any unknown host app bundling opencode
  for (const hit of bundledHits) {
    if (!hit.hostId || HOST_RUNTIME_DESCRIPTORS.some((d) => d.hostId === hit.hostId)) continue;
    if (!dirs.appData) continue;
    const hostBaseNames = Array.from(
      new Set([
        hit.hostLabel,
        hit.hostId,
        String(hit.appDir ? path.basename(hit.appDir).replace(/\.app$/i, "") : ""),
      ].filter(Boolean))
    );
    let matched = false;
    for (const folder of hostBaseNames) {
      const hostUserDataDir = path.join(dirs.appData, folder);
      if (!existsSyncFn(hostUserDataDir)) continue;
      const aiRuntime = path.join(hostUserDataDir, "ai-runtime");
      const dataHomeCand = existsSyncFn(path.join(aiRuntime, "data-home", "opencode"))
        ? path.join(aiRuntime, "data-home")
        : existsSyncFn(path.join(hostUserDataDir, "opencode"))
          ? hostUserDataDir
          : "";
      if (!dataHomeCand) continue;
      matched = true;
      upsertLocation(
        buildLocationObject({
          id: hit.hostId,
          kind: "host_bundled",
          hostId: hit.hostId,
          hostLabel: hit.hostLabel,
          hostUserDataDir,
          bundledBin: hit.path,
          dataHome: dataHomeCand,
          configHome: existsSyncFn(path.join(aiRuntime, "config-home")) ? path.join(aiRuntime, "config-home") : "",
          cacheHome: existsSyncFn(path.join(aiRuntime, "cache-home")) ? path.join(aiRuntime, "cache-home") : "",
          stateHome: existsSyncFn(path.join(aiRuntime, "state-home")) ? path.join(aiRuntime, "state-home") : "",
          runtimeHome: existsSyncFn(path.join(aiRuntime, "home")) ? path.join(aiRuntime, "home") : "",
          existsSyncFn,
          readFileSyncFn,
        })
      );
      break;
    }
    if (!matched) {
      const existingHostLoc = locations.find((l) => l.hostId === hit.hostId);
      if (existingHostLoc && !existingHostLoc.bundledBin) existingHostLoc.bundledBin = hit.path;
    }
  }

  return locations;
}

/**
 * Build isolated XDG/runtime environment overrides for launching/resuming a specific OpenCode location.
 */
export function buildOpenCodeLocationEnv(location, baseEnv = process.env, { existsSyncFn = existsSync } = {}) {
  const overrides = {};
  if (!location || !location.dataHome) return overrides;
  if (location.kind === "host_bundled" || location.kind === "env") {
    overrides.XDG_DATA_HOME = location.dataHome;
    if (location.configHome && existsSyncFn(location.configHome)) {
      overrides.XDG_CONFIG_HOME = location.configHome;
    }
    if (location.cacheHome && existsSyncFn(location.cacheHome)) {
      overrides.XDG_CACHE_HOME = location.cacheHome;
    }
    if (location.stateHome && existsSyncFn(location.stateHome)) {
      overrides.XDG_STATE_HOME = location.stateHome;
    }
    if (location.runtimeHome && existsSyncFn(location.runtimeHome)) {
      overrides.OPENCODE_TEST_HOME = location.runtimeHome;
    }
  } else if (location.kind === "default") {
    if (hasNonEmptyString(baseEnv?.XDG_DATA_HOME) && normalizePathKey(baseEnv.XDG_DATA_HOME) !== normalizePathKey(location.dataHome)) {
      overrides.XDG_DATA_HOME = location.dataHome;
    }
    if (hasNonEmptyString(baseEnv?.XDG_CONFIG_HOME) && location.configHome && normalizePathKey(baseEnv.XDG_CONFIG_HOME) !== normalizePathKey(location.configHome)) {
      overrides.XDG_CONFIG_HOME = location.configHome;
    }
  }
  return overrides;
}

export function summarizeHostEmbeddedRuntimes({
  engine = "",
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  readFileSyncFn = readFileSync,
} = {}) {
  const targetEngine = String(engine || "").trim().toLowerCase();
  const baseNamesMap = {
    opencode: ["opencode"],
    claude: ["claude"],
    codex: ["codex"],
    gemini: ["gemini"],
    kimi: ["kimi"],
    "qwen-code": ["qwen"],
    dsh: ["dsh"],
    pi: ["pi"],
  };
  const enginesToScan = targetEngine ? [targetEngine] : Object.keys(baseNamesMap);
  const hosts = [];
  const seen = new Set();

  for (const eng of enginesToScan) {
    const bins = baseNamesMap[eng];
    if (!bins) continue;
    const hits = findHostBundledExecutables(bins, {
      engine: eng,
      platform,
      home,
      env,
      existsSyncFn,
      readdirSyncFn,
    });
    for (const hit of hits) {
      if (hit.source !== "host_bundled") continue;
      const key = `${eng}:${hit.hostId}:${normalizePathKey(hit.path)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hosts.push({
        engine: eng,
        hostId: hit.hostId,
        hostLabel: hit.hostLabel,
        executable: hit.path,
        appDir: hit.appDir,
      });
    }
  }

  if (targetEngine === "opencode" || !targetEngine) {
    const locs = discoverOpenCodeLocations({ platform, home, env, existsSyncFn, readdirSyncFn, readFileSyncFn });
    for (const loc of locs) {
      if (loc.kind !== "host_bundled" || !loc.hostId) continue;
      const match = hosts.find((h) => h.engine === "opencode" && h.hostId === loc.hostId);
      if (match) {
        match.dataDir = loc.opencodeDataDir;
        match.hasDb = loc.hasDb;
        match.hostLoggedIn = loc.hostLoggedIn;
      } else {
        hosts.push({
          engine: "opencode",
          hostId: loc.hostId,
          hostLabel: loc.hostLabel,
          executable: loc.bundledBin || "",
          dataDir: loc.opencodeDataDir,
          hasDb: loc.hasDb,
          hostLoggedIn: loc.hostLoggedIn,
        });
      }
    }
  }

  return hosts;
}
