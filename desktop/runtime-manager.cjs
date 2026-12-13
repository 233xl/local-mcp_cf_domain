"use strict";

const { EventEmitter } = require("node:events");
const { spawn, execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const dotenv = require("dotenv");
const {
  buildFrpcToml,
  ensureFrpcBinary,
  isFrpConfigReady,
  normalizePublicOrigin,
  parseSimpleFrpToml,
  resolveFrpcBinary,
} = require("./frp-helper.cjs");
const {
  TSFUNNEL_ADMIN_URLS,
  buildDefaultTsfunnelHostname,
  ensureTsfunnelBinary,
  getDefaultTsfunnelStateDir,
  getTsfunnelStatus,
  hasTsfunnelAuthState,
  removeTsfunnelBinary,
  resolveTsfunnelBinary,
  sanitizeHostnameLabel,
} = require("./tsfunnel-helper.cjs");
const {
  cleanupLegacyHotUpdateArtifacts,
  compareSemver: compareSemverStrict,
  computeRuntimeAbi,
  evaluateRolloutGate,
  isLegacyProgramFilesInstall,
  isUpdateBlockedByCircuit,
  prestageAppDeltaZip,
  prestageMacZipUpdate,
  prestageWinZipUpdate,
  readPackagedBinVersions,
  recordUpdateApplyFailure,
  resolveMacAppBundlePath,
  safeRemoveDirSync,
  validateSafeDataDir,
} = require("./hot-updater.cjs");
const {
  detectHardwareProfile,
  normalizeLiteUiMode,
  normalizeWindowBounds,
  resolveEffectiveLiteMode,
} = require("./perf-profile.cjs");
const {
  acquireTunnelLease,
  buildFixedTunnelResourceKeys,
  inspectPortConflict,
  pickAvailablePort,
  registerActiveInstancePort,
  resolveCoordDir,
  unregisterActiveInstancePort,
} = require("../src/core/instance-coordination.cjs");
const {
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
} = require("./tunnel-subdomain.cjs");
const {
  normalizeCfAuthZoneName,
  normalizeCfAuthHostname,
  deriveCfAuthPrefix,
  resolveZoneBoundHostname,
  reconcileCfAuthSettingsPatch,
  resolveEffectiveCfHostname,
  hasUsableCloudflareCertFile,
  readCloudflareCertMetaFromFile,
  backupCloudflareCert,
  restoreCloudflareCert,
  cleanupCloudflareCertBackup,
  adoptDownloadedCloudflareCert,
  isLoopbackUrl,
  resolveLiveControlPlaneProxy,
  buildCloudflareControlPlaneEnv,
  fetchViaHttpProxy,
  fetchJsonViaOptionalProxy,
  isCloudflareNetworkResetOrProxyError,
  formatCloudflareAuthError,
  classifyCloudflareDnsRouteError,
} = require("./cloudflare-auth-helper.cjs");

const ORIGINAL_GLOBAL_FETCH = globalThis.fetch;
const {
  DEFAULT_RELEASE_URL,
  DEFAULT_UPDATE_POLICY,
  buildUnifiedUpdateState,
  countActiveAgentTasks,
  extractReleaseDigest,
  flushUiEngagement,
  isAutoUpdateEnabledForPolicy,
  loadBundledVersionMeta,
  maxSemver,
  normalizeUpdatePolicy,
  readUpdatePreferences,
  recordUiActivity,
  writeUpdatePreferences,
} = require("../src/core/update-state.cjs");

const execFileAsync = promisify(execFile);
const CLOUDFLARE_TUNNEL_PROTOCOL = "auto";
const CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS = 7000;
const CLOUDFLARE_PROTOCOL_PREF_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const UPDATE_SOURCES = [
  "https://api.github.com/repos/ssesweb/local-mcp/releases/latest",
  "https://raw.githubusercontent.com/ssesweb/local-mcp/main/version.json",
  "https://cdn.jsdelivr.net/gh/ssesweb/local-mcp@main/version.json",
];

const COMMUNITY_QQ_GROUP = "801123215";
const COMMUNITY_PROMPT_MILESTONES = [5, 50, 200, 1000];
const COMMUNITY_PROMPT_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;
const STICKY_PORT_MIN = 20000;
const STICKY_PORT_MAX = 45000;

function isExcludedStickyPort(port) {
  return port === 22083 || (port >= 20241 && port <= 20249);
}

const VALID_DEFAULT_SHELLS = new Set(["auto", "pwsh", "powershell", "cmd", "gitbash"]);

function normalizeDefaultShell(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  return VALID_DEFAULT_SHELLS.has(clean) ? clean : "auto";
}

function normalizePreferredLocalPort(value) {
  if (value === null || value === undefined || value === "" || value === 0) return null;
  const num = Number(value);
  if (!Number.isInteger(num)) return null;
  if (num < STICKY_PORT_MIN || num > STICKY_PORT_MAX) return null;
  if (isExcludedStickyPort(num)) return null;
  return num;
}

const EXPLICIT_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(mihomo|clash|meta|sing-?box|wintun)(?:$|[^a-z0-9])/i;
const GENERIC_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(utun\d*|tun\d*)(?:$|[^a-z0-9])/i;
const TUNNEL_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
]);

function hasActiveTunInterface(interfaces = os.networkInterfaces()) {
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const nonInternal = entries.filter((item) => item && !item.internal && String(item.address || "").trim());
    if (nonInternal.length === 0) continue;
    if (EXPLICIT_TUN_ADAPTER_RE.test(name)) {
      return true;
    }
    if (GENERIC_TUN_ADAPTER_RE.test(name)) {
      const hasFakeIp = nonInternal.some((item) => {
        const addr = String(item.address || "").trim();
        return addr.startsWith("198.18.") || addr.startsWith("198.19.");
      });
      if (hasFakeIp) return true;
    }
  }
  return false;
}

function buildCleanTunnelEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[key];
  }
  const requiredNoProxy = ["127.0.0.1", "localhost", "::1"];
  const existingRaw = String(env.NO_PROXY || env.no_proxy || "").trim();
  const merged = Array.from(
    new Set([
      ...existingRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      ...requiredNoProxy,
    ])
  ).join(",");
  env.NO_PROXY = merged;
  if (Object.prototype.hasOwnProperty.call(env, "no_proxy")) {
    env.no_proxy = merged;
  }
  return env;
}

function isCloudflareAuthInvalidCacheError(text) {
  const msg = String(text || "");
  return /(?:tunnel\s+(?:[0-9a-f-]+\s+)?(?:not\s+found|deleted|does\s+not\s+exist|was\s+not\s+found)|failed\s+to\s+(?:get|find|load)\s+tunnel|invalid\s+tunnel(?:\s+(?:id|secret|token|credentials))?|provided\s+tunnel\s+(?:token|secret)\s+is\s+not\s+valid|failed\s+to\s+parse\s+credentials|credentials\s+(?:file\s+)?(?:not\s+found|invalid|mismatch|missing)|tunnel\s+secret|unauthorized|authentication\s+failed|error\s*(?:code\s*[=:]\s*)?1003\b)/i.test(
    msg
  );
}

function isCloudflareControlPlaneOrNonProtocolError(err, msg) {
  if (err?.isTunnelLeaseConflict) return true;
  if (err?.cfControlPlaneError) return true;
  if (err?.cfEnteredTunnelRun === false) return true;
  if (err?.cfTunnelRegistered) return true;
  return /429|限流|cert|凭证|绑定域名|未填写|授权登录|取消授权|already exists|no such host|tunnel list|tunnel create|tunnel route|tunnel not found|tunnel.*deleted|does not exist|unauthorized|invalid tunnel|provided tunnel token|failed to parse credentials|cloudflare api|api error|rate limit/i.test(
    String(msg || "")
  );
}

function isTunnelTransportError(err) {
  if (!err) return false;
  let cur = err;
  let hasTransportSignal = false;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    const numCode = Number(cur.code);
    if (Number.isInteger(numCode) && numCode >= 400 && numCode <= 599) {
      return false;
    }
    const status = Number(cur.status || cur.statusCode);
    if (Number.isInteger(status) && status >= 400 && status <= 599) {
      return false;
    }
    const msg = String(cur.message || "");
    if (/\bHTTP\s+[45]\d{2}\b/i.test(msg) || /\bstatus(?:\s+code)?\s*[:=]?\s*[45]\d{2}\b/i.test(msg)) {
      return false;
    }
    const strCode = String(cur.code || "").toUpperCase();
    if (TUNNEL_TRANSPORT_ERROR_CODES.has(strCode)) {
      hasTransportSignal = true;
    }
    if (cur.name === "TimeoutError" || cur.name === "AbortError") {
      hasTransportSignal = true;
    }
    if (
      /fetch failed|net::ERR_|ECONNRESET|ETIMEDOUT|ECONNREFUSED|UND_ERR_SOCKET|socket hang up|network error|aborted|timed out/i.test(
        msg
      )
    ) {
      hasTransportSignal = true;
    }
    cur = cur.cause;
  }
  return hasTransportSignal;
}

function parseCloudflaredMetricsOrigin(line) {
  const m = String(line || "").match(
    /Starting metrics server on\s+(?:https?:\/\/)?(\[[^\]]+\]:\d+|[a-zA-Z0-9.-]+:\d+)/i
  );
  if (!m) return "";
  let hostPort = m[1];
  if (/^localhost:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("localhost:".length)}`;
  } else if (/^0\.0\.0\.0:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("0.0.0.0:".length)}`;
  } else if (/^\[::\]:/i.test(hostPort)) {
    hostPort = `127.0.0.1:${hostPort.slice("[::]:".length)}`;
  }
  return `http://${hostPort}`;
}

function compareSemver(a, b) {
  const pa = String(a || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) {
      return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
  }
  return 0;
}

function parseReleaseMarkdownNotes(rawBody) {
  const clean = String(rawBody || "").split(/(?:###|<summary[^>]*>(?:<b>)?)\s*SHA-256/i)[0];
  const lines = clean.split(/\r?\n/);
  const notesI18n = {};
  let currentLang = "";
  let inFence = false;
  const flat = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith("|") || line.startsWith(">")) continue;
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(简体中文|中文)/i.test(line)) {
      currentLang = "zh";
      notesI18n.zh = notesI18n.zh || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*English\b/i.test(line)) {
      currentLang = "en";
      notesI18n.en = notesI18n.en || [];
      continue;
    }
    if (/^(?:###|<summary[^>]*>(?:<b>)?)\s*(日本語|Japanese)/i.test(line)) {
      currentLang = "ja";
      notesI18n.ja = notesI18n.ja || [];
      continue;
    }
    if (/^<\/details>/i.test(line) || /^#{1,3}\s+/.test(line)) {
      currentLang = "";
      continue;
    }
    if (/^<\/?[a-z][^>]*>$/i.test(line)) continue;
    const item = line.replace(/^[-*]\s*/, "").trim();
    if (!item) continue;
    if (currentLang) {
      notesI18n[currentLang].push(item);
    } else {
      flat.push(item);
    }
  }
  const primary = notesI18n.zh?.length ? notesI18n.zh : flat.slice(0, 6);
  return { notes: primary, notesI18n };
}

function computeSrcCodeHash(rootDir) {
  const srcDir = path.join(String(rootDir || ""), "src");
  if (!fs.existsSync(srcDir)) return "";
  const relFiles = [];
  const walk = (dirPath, prefix = "") => {
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === ".DS_Store" || name === "Thumbs.db" || name.endsWith(".tmp") || name.endsWith(".bak")) {
        continue;
      }
      const fullPath = path.join(dirPath, name);
      const relPosix = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile()) {
        relFiles.push({ relPosix, fullPath });
      }
    }
  };
  walk(srcDir);
  if (relFiles.length === 0) return "";
  const hash = crypto.createHash("sha256");
  for (const item of relFiles) {
    hash.update(item.relPosix);
    hash.update("\0");
    hash.update(fs.readFileSync(item.fullPath));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function resolveLangCodeSync(pref = "auto") {
  const clean = String(pref || "auto").trim().toLowerCase();
  if (clean === "zh" || clean === "en" || clean === "ja") return clean;
  let sys = String(process.env.LOCAL_MCP_SYSTEM_LOCALE || process.env.LC_ALL || process.env.LANG || "").trim();
  if (!sys) {
    try {
      sys = Intl.DateTimeFormat().resolvedOptions().locale || "zh";
    } catch {
      sys = "zh";
    }
  }
  const low = sys.toLowerCase();
  if (low.startsWith("ja")) return "ja";
  if (low.startsWith("zh")) return "zh";
  return "en";
}

function pickNotesSync(info, pref = "auto") {
  if (!info || typeof info !== "object") return [];
  const code = resolveLangCodeSync(pref);
  const map = info.notesI18n;
  if (map && typeof map === "object") {
    if (Array.isArray(map[code]) && map[code].length > 0) return map[code].map(String);
    if (code !== "zh" && Array.isArray(map.en) && map.en.length > 0) return map.en.map(String);
    if (Array.isArray(map.zh) && map.zh.length > 0) return map.zh.map(String);
  }
  return Array.isArray(info.notes) ? info.notes.map(String) : [];
}

/**
 * Probe local loopback HTTP health directly via node:http (agent: false), bypassing proxy env vars.
 */
function probeLoopbackHttpHealth(urlStr, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(urlStr);
    } catch {
      resolve(false);
      return;
    }
    const ms = Math.max(100, Number(timeoutMs) || 1500);
    let settled = false;
    let req = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      resolve(Boolean(ok));
    };
    const guardTimer = setTimeout(() => {
      try {
        req?.destroy();
      } catch {}
      finish(false);
    }, ms + 50);
    guardTimer.unref?.();

    try {
      req = http.request(
        {
          hostname: target.hostname || "127.0.0.1",
          port: target.port ? Number(target.port) : 80,
          path: `${target.pathname || "/"}${target.search || ""}`,
          method: "GET",
          agent: false,
          timeout: ms,
        },
        (res) => {
          const ok = res.statusCode === 200;
          res.resume();
          finish(ok);
        }
      );
      req.on("timeout", () => {
        try {
          req.destroy();
        } catch {}
        finish(false);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

function readLastNonEmptyLogLine(filePath, maxBytes = 8192) {
  if (!filePath) return "";
  let fd = -1;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return "";
    const len = Math.min(maxBytes, st.size);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    fs.readSync(fd, buf, 0, len, st.size - len);
    const lines = buf
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const last = lines[lines.length - 1] || "";
    return last.length > 240 ? last.slice(-240) : last;
  } catch {
    return "";
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

class RuntimeManager extends EventEmitter {
  constructor(rootDir, options = {}) {
    super();
    this.rootDir = rootDir;
    this.homedir = options.homedir || os.homedir();
    this.instanceId = String(options.instanceId || process.env.LOCALMCP_INSTANCE_ID || "").trim();
    this.isIsolatedInstance = Boolean(
      options.isIsolatedInstance || (this.instanceId && this.instanceId !== "default")
    );
    this.coordDir = options.coordDir || resolveCoordDir({ homedir: this.homedir });
    this.allowQuickFallbackOnConflict = options.allowQuickFallbackOnConflict !== false;
    this.activeTunnelLease = null;
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.bundledAppDir = options.bundledAppDir || process.env.LOCAL_MCP_BUNDLED_APP_DIR || rootDir;
    this.dataDir = options.dataDir || rootDir;
    this.binDir = options.binDir || "";
    this.isBundled = Boolean(options.isBundled);
    this.mode = options.mode || "dev";
    this.externalFetch = typeof options.externalFetch === "function" ? options.externalFetch : null;
    this.forceProxyFetch = Boolean(options.forceProxyFetch);
    this.updateSources = Array.isArray(options.updateSources) && options.updateSources.length > 0 ? options.updateSources : UPDATE_SOURCES;
    this.allowLoopbackPatchForTests = Boolean(options.allowLoopbackPatchForTests);
    this.updateBucketSeed =
      String(options.updateBucketSeed || "").trim() ||
      crypto
        .createHash("sha256")
        .update(`${this.dataDir}|${os.hostname()}`)
        .digest("hex")
        .slice(0, 16);
    this.downloadRetryDelaysMs = Array.isArray(options.downloadRetryDelaysMs)
      ? options.downloadRetryDelaysMs
      : [1000, 2000, 4000, 6000, 8000];
    this.downloadStallTimeoutMs =
      Number(options.downloadStallTimeoutMs) > 0 ? Number(options.downloadStallTimeoutMs) : 25000;
    this.execPath = String(options.execPath || process.execPath || "").trim();
    this.hotRetryDelaysMs = Array.isArray(options.hotRetryDelaysMs)
      ? options.hotRetryDelaysMs
      : [600, 1200, 2000];
    this.prestageMacZipFn =
      typeof options.prestageMacZipFn === "function" ? options.prestageMacZipFn : prestageMacZipUpdate;
    const resolvedMacAppBundle = resolveMacAppBundlePath(this.execPath);
    const isRealMacAppBundle =
      Boolean(resolvedMacAppBundle) &&
      path.basename(resolvedMacAppBundle).toLowerCase() !== "electron.app";
    this.enableMacPrestage =
      options.enableMacPrestage !== undefined
        ? Boolean(options.enableMacPrestage)
        : process.platform === "darwin" &&
          (typeof options.prestageMacZipFn === "function" || isRealMacAppBundle);
    this.prestageWinZipFn =
      typeof options.prestageWinZipFn === "function" ? options.prestageWinZipFn : prestageWinZipUpdate;
    this.winInstallDirOverride = String(options.winInstallDir || "").trim();
    this.enableWinPrestage =
      options.enableWinPrestage !== undefined
        ? Boolean(options.enableWinPrestage)
        : process.platform === "win32" &&
          (typeof options.prestageWinZipFn === "function" ||
            path.basename(this.execPath || "").toLowerCase() === "localmcp.exe" ||
            Boolean(this.winInstallDirOverride));
    this.prestageAppDeltaFn =
      typeof options.prestageAppDeltaFn === "function" ? options.prestageAppDeltaFn : prestageAppDeltaZip;
    this.enableAppDeltaPrestage =
      options.enableAppDeltaPrestage !== undefined
        ? Boolean(options.enableAppDeltaPrestage)
        : this.enableMacPrestage || this.enableWinPrestage || typeof options.prestageAppDeltaFn === "function";
    this.probeAppManifestFn =
      typeof options.probeAppManifestFn === "function" ? options.probeAppManifestFn : null;
    this.sessionJustUpdatedReceipt = null;
    this.appVersion = this.readCurrentVersion();
    this.updateInfo = {
      state: "idle",
      policy: DEFAULT_UPDATE_POLICY,
      currentVersion: this.appVersion,
      latestVersion: this.appVersion,
      updateType: "full",
      requiresRestart: false,
      summary: "",
      highlights: [],
      urgency: "normal",
      publishedAt: "",
      releaseUrl: DEFAULT_RELEASE_URL,
      hasUpdate: false,
      readyToApply: false,
      updateMode: "",
      expectedBytes: 0,
      notes: [],
      notesI18n: {},
      rawBody: "",
      releaseTitle: "",
      releasePage: DEFAULT_RELEASE_URL,
      downloadUrl: "",
      appDeltaUrl: "",
      appDeltaSha256: "",
      appManifestUrl: "",
      checksumsUrl: "",
      expectedSha256: "",
      sha256Map: {},
      stagedInstallerPath: "",
      stagedAppBundlePath: "",
      stagedWinDirPath: "",
      stagedExePath: "",
      stagedAppDirPath: "",
      readySinceAt: "",
      applying: false,
      applyingVersion: "",
      verifiedSha256: "",
      killSwitch: false,
      rolloutAllowed: true,
      rolloutReason: "",
      circuitBlocked: false,
      circuitReason: "",
      checking: false,
      downloading: false,
      verifying: false,
      retrying: false,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      checkedAt: "",
      error: "",
      justUpdated: null,
    };

    this.baseEnvPath = path.join(this.dataDir, ".env");
    this.guidePath = path.join(this.dataDir, "GUIDE.md");
    this.logDir = path.join(this.dataDir, ".mcp-logs");
    this.auditDir = path.join(this.dataDir, ".mcp-audit");
    this.artifactDir = path.join(this.dataDir, ".mcp-artifacts");
    this.downloadsDir = path.join(this.artifactDir, "downloads");
    this.macUpdateStageDir = path.join(this.artifactDir, "staged-mac-update");
    this.sessionEnvPath = path.join(this.artifactDir, "quick-session.env");
    this.settingsPath = path.join(this.artifactDir, "desktop-settings.json");
    this.settingsBackupPath = `${this.settingsPath}.bak`;
    this.updateCachePath = path.join(this.artifactDir, "update-state.json");
    this.tunnelStatePath = path.join(this.artifactDir, "tunnel-state.json");
    this.tsfunnelStateDir =
      options.tsfunnelStateDir ||
      (this.isIsolatedInstance
        ? path.join(this.artifactDir, "tsfunnel-state")
        : getDefaultTsfunnelStateDir({ homedir: this.homedir }));
    this.tsfunnelBinOverride = options.tsfunnelBin || "";
    this.tsfunnelSpawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;
    this.tsfunnelProbeFn = typeof options.tsfunnelProbeFn === "function" ? options.tsfunnelProbeFn : null;
    this.tsfunnelWarmupTimeoutMs =
      Number(options.tsfunnelWarmupTimeoutMs) > 0 ? Number(options.tsfunnelWarmupTimeoutMs) : 75000;
    this.tsfunnelWarmupPollMs =
      Number(options.tsfunnelWarmupPollMs) > 0 ? Number(options.tsfunnelWarmupPollMs) : 3000;
    this.tsfunnelStartupTimeoutMs =
      Number(options.tsfunnelStartupTimeoutMs) > 0 ? Number(options.tsfunnelStartupTimeoutMs) : 30000;
    this._deviceId = this.readCachedDeviceIdSync();
    this.mainLogPath = path.join(this.logDir, "desktop-main.log");
    this.serverLogPath = path.join(this.logDir, "quick-server.log");
    this.tunnelLogPath = path.join(this.logDir, "quick-tunnel.log");

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    fs.mkdirSync(this.auditDir, { recursive: true });
    fs.mkdirSync(this.artifactDir, { recursive: true });
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    try {
      this.pruneDownloadedUpdates();
    } catch {
      // ignore startup download cleanup errors
    }
    try {
      cleanupLegacyHotUpdateArtifacts(this.dataDir);
    } catch {
      // ignore legacy hot-update cleanup errors
    }

    this.disposed = false;
    this.nodeBinary = this.resolveNodeBinary();
    this.bootSrcHash = computeSrcCodeHash(this.rootDir);
    this.backendLoadedCodeHash = "";
    this.settingsDiskMtimeMs = 0;
    this.settingsDiskSize = 0;
    this.settings = this.loadSettings();
    const diskStat = this.readSettingsDiskStat();
    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
    this.loadCachedUpdateState();
    const historyCalls = this.countAuditToolCalls();
    if (historyCalls > (Number(this.settings.totalToolCalls) || 0)) {
      this.settings.totalToolCalls = historyCalls;
    }

    // VPN-like session states: "idle" | "connecting" | "connected" | "disconnecting" | "error"
    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.sessionPort = null;
    this.sessionSecret = "";
    this.publicOrigin = "";
    this.generation = 0;

    this.backendChild = null;
    this.backendHotSwapping = false;
    this.hotSwapTimer = null;
    this.activeHotSwapPromise = null;
    this.reloadTimer = null;
    this.activeReloadPromise = null;
    this._quotaService = null;
    this.tunnelChild = null;
    this.trackedTunnelChildren = new Set();
    this.cfAuthChild = null;
    this.cfAuthLoginUrl = "";
    this.cfAuthSession = null;
    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: "",
      tailscaleIPs: [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: false,
    };
    this.tailscaleDownloadState = {
      downloading: false,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      stage: "",
      message: "",
      error: "",
    };
    this._tailscaleDownloadPromise = null;
    this._tailscaleRecheckWaiters = new Set();
    this.sseRequest = null;
    this.sseResponse = null;
    this.sseReadline = null;
    this.sseReconnectTimer = null;
    this.agentDiscoveryTimer = null;
    this.performanceContext = detectHardwareProfile();

    this.tunnelWatchdogTimer = null;
    this.tunnelWatchdogAbortController = null;
    this.tunnelWatchdogRunToken = 0;
    this.tunnelWatchdogGen = 0;
    this.tunnelWatchdogInFlight = null;
    this.tunnelWatchdogInFlightTrigger = "";
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.tunnelWatchdogIntervalMs =
      Number(options.tunnelWatchdogIntervalMs) > 0 ? Number(options.tunnelWatchdogIntervalMs) : 45000;
    this.tunnelWatchdogQuickIntervalMs =
      Number(options.tunnelWatchdogQuickIntervalMs) > 0 ? Number(options.tunnelWatchdogQuickIntervalMs) : 60000;
    this.tunnelWatchdogSshIntervalMs =
      Number(options.tunnelWatchdogSshIntervalMs) > 0 ? Number(options.tunnelWatchdogSshIntervalMs) : 150000;
    this.tunnelWatchdogFastRetryDelaysMs =
      Array.isArray(options.tunnelWatchdogFastRetryDelaysMs) && options.tunnelWatchdogFastRetryDelaysMs.length > 0
        ? options.tunnelWatchdogFastRetryDelaysMs.map((n) => Math.max(10, Number(n) || 2000))
        : [2000, 4000];
    this.tunnelWatchdogQuickFastRetryDelaysMs =
      Array.isArray(options.tunnelWatchdogQuickFastRetryDelaysMs) &&
      options.tunnelWatchdogQuickFastRetryDelaysMs.length > 0
        ? options.tunnelWatchdogQuickFastRetryDelaysMs.map((n) => Math.max(10, Number(n) || 3000))
        : [3000, 6000];
    this.tunnelWatchdogProbeTimeoutMs =
      Number(options.tunnelWatchdogProbeTimeoutMs) > 0 ? Number(options.tunnelWatchdogProbeTimeoutMs) : 5000;
    this.tunnelWatchdogMetricsTimeoutMs =
      Number(options.tunnelWatchdogMetricsTimeoutMs) > 0 ? Number(options.tunnelWatchdogMetricsTimeoutMs) : 2000;
    this.reconnectDelaysMs =
      Array.isArray(options.reconnectDelaysMs) && options.reconnectDelaysMs.length > 0
        ? options.reconnectDelaysMs.map((n) => Math.max(10, Number(n) || 2000))
        : [2000, 4000, 8000, 16000, 30000, 60000];
    this.reconnectJitterRatio =
      options.reconnectJitterRatio !== undefined && Number.isFinite(Number(options.reconnectJitterRatio))
        ? Math.max(0, Math.min(0.5, Number(options.reconnectJitterRatio)))
        : 0.2;
    this.reconnectWaitSec = 0;
    this.cfAutoProbeTimeoutMs =
      Number(options.cfAutoProbeTimeoutMs) > 0
        ? Number(options.cfAutoProbeTimeoutMs)
        : CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS;
    this.cfProtocolPrefTtlMs =
      Number(options.cfProtocolPrefTtlMs) > 0
        ? Number(options.cfProtocolPrefTtlMs)
        : CLOUDFLARE_PROTOCOL_PREF_TTL_MS;
    this._uiCopyMod = null;
    this.hasActiveTunInterfaceFn =
      typeof options.hasActiveTunInterface === "function" ? options.hasActiveTunInterface : hasActiveTunInterface;
    this._downloadInFlight = null;
    this._downloadSessionSeq = 0;
    this._downloadSessionId = 0;
    this._downloadAbortController = null;
    this._downloadSettledPromise = null;
    this._checkInFlight = null;
  }

  setPerformanceContext(profile) {
    if (profile && typeof profile === "object") {
      this.performanceContext = { ...detectHardwareProfile(), ...profile };
    }
  }

  getPerformanceInfo() {
    const hw = this.performanceContext || detectHardwareProfile();
    const liteMode = normalizeLiteUiMode(this.settings?.liteUiMode);
    return {
      ...hw,
      liteMode,
      liteEffective: resolveEffectiveLiteMode(liteMode, hw),
    };
  }

  readCurrentVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, "package.json"), "utf8"));
      if (pkg?.version) return String(pkg.version);
    } catch {}
    return "0.2.0";
  }

  getBundledAppDir() {
    return process.env.LOCAL_MCP_BUNDLED_APP_DIR || this.bundledAppDir || this.rootDir;
  }

  importAppModule(...segments) {
    return import(pathToFileURL(path.join(this.rootDir, ...segments)).href);
  }

  computeCurrentSrcHash() {
    return computeSrcCodeHash(this.rootDir);
  }

  hasLocalCodeChanges(mcpRuntime = null) {
    if (mcpRuntime && typeof mcpRuntime.reloadRequired === "boolean" && mcpRuntime.reloadRequired) {
      return true;
    }
    if (
      mcpRuntime?.loadedCodeHash &&
      mcpRuntime?.diskCodeHash &&
      mcpRuntime.loadedCodeHash !== mcpRuntime.diskCodeHash
    ) {
      return true;
    }
    const diskHash = this.computeCurrentSrcHash();
    if (this.bootSrcHash && diskHash && diskHash !== this.bootSrcHash) {
      return true;
    }
    if (this.backendLoadedCodeHash && diskHash && diskHash !== this.backendLoadedCodeHash) {
      return true;
    }
    return false;
  }

  loadCachedUpdateState() {
    if (!this.updateCachePath || !fs.existsSync(this.updateCachePath)) return;
    try {
      const cached = JSON.parse(fs.readFileSync(this.updateCachePath, "utf8"));
      if (!cached || typeof cached !== "object") return;
      const rawLatest = String(cached.latestVersion || this.appVersion).trim() || this.appVersion;
      const killSwitch = Boolean(cached.killSwitch);
      const blockedVersions = Array.isArray(cached.blockedVersions) ? cached.blockedVersions : [];
      const rolloutGate = evaluateRolloutGate({
        targetVersion: rawLatest,
        rolloutPercent: cached.rolloutPercent,
        killSwitch,
        blockedVersions,
        bucketSeed: this.updateBucketSeed,
        isManual: false,
      });
      const circuit = isUpdateBlockedByCircuit(this.dataDir, rawLatest);
      const versionAllowed = !killSwitch && !blockedVersions.includes(rawLatest);
      const hasUpdate = versionAllowed && compareSemver(rawLatest, this.appVersion) > 0;
      const latestVersion = hasUpdate ? rawLatest : this.appVersion;
      const downloadUrl = String(cached.downloadUrl || "");
      const readyToApply =
        hasUpdate &&
        rolloutGate.allowed &&
        !circuit.blocked &&
        this.hasVerifiedFullInstaller(latestVersion, downloadUrl, cached.sha256Map);
      const cachedPath =
        readyToApply && downloadUrl
          ? path.join(this.downloadsDir, path.basename(new URL(downloadUrl).pathname))
          : "";
      const stagedBundle = readyToApply && cachedPath ? this.getVerifiedStagedAppBundlePath(cachedPath) : "";
      const notesI18n = {};
      if (cached.notesI18n && typeof cached.notesI18n === "object") {
        for (const k of ["zh", "en", "ja"]) {
          if (Array.isArray(cached.notesI18n[k]) && cached.notesI18n[k].length > 0) {
            notesI18n[k] = cached.notesI18n[k].map(String);
          }
        }
      }
      const unified = buildUnifiedUpdateState({
        raw: {
          ...cached,
          currentVersion: this.appVersion,
          latestVersion,
          hasUpdate,
          readyToApply,
          updateMode: hasUpdate ? String(cached.updateMode || "full") : "",
          expectedBytes: hasUpdate ? Number(cached.expectedBytes) || 0 : 0,
          notes: Array.isArray(cached.notes) ? cached.notes.map(String) : [],
          notesI18n,
          checking: false,
          downloading: false,
          verifying: false,
          error: "",
        },
        currentVersion: this.appVersion,
        uiLanguage: this.settings?.language || "auto",
        settings: this.settings,
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
      });
      this.updateInfo = {
        ...this.updateInfo,
        ...unified.updateInfo,
        currentVersion: this.appVersion,
        latestVersion,
        hasUpdate,
        readyToApply,
        stagedInstallerPath: readyToApply ? cachedPath || this.updateInfo.stagedInstallerPath || "" : "",
        stagedAppBundlePath: readyToApply ? stagedBundle : "",
        updateMode: hasUpdate ? "full" : "",
        expectedBytes: hasUpdate ? Number(cached.expectedBytes) || 0 : 0,
        notes: Array.isArray(cached.notes) ? cached.notes.map(String) : [],
        notesI18n,
        releasePage: String(cached.releasePage || cached.releaseUrl || this.updateInfo.releasePage),
        releaseUrl: String(cached.releaseUrl || cached.releasePage || this.updateInfo.releaseUrl),
        publishedAt: String(cached.publishedAt || ""),
        downloadUrl,
        checksumsUrl: String(cached.checksumsUrl || ""),
        sha256Map: cached.sha256Map && typeof cached.sha256Map === "object" ? cached.sha256Map : {},
        killSwitch,
        rolloutAllowed: rolloutGate.allowed,
        rolloutReason: rolloutGate.reason,
        circuitBlocked: Boolean(circuit.blocked),
        circuitReason: circuit.reason || "",
        checkedAt: String(cached.checkedAt || ""),
        justUpdated: unified.justUpdated,
      };
    } catch {}
  }

  saveCachedUpdateState() {
    if (!this.updateCachePath) return;
    try {
      let existing = {};
      try {
        if (fs.existsSync(this.updateCachePath)) {
          const parsed = JSON.parse(fs.readFileSync(this.updateCachePath, "utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            existing = parsed;
          }
        }
      } catch {}

      const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
      const notifyAgentOnUpdate = this.settings.notifyAgentOnUpdate !== false;
      const unified = buildUnifiedUpdateState({
        raw: this.updateInfo,
        currentVersion: this.appVersion,
        uiLanguage: this.settings?.language || "auto",
        settings: this.settings,
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
      });
      const mergedLastNotified = maxSemver(
        String(existing.lastNotifiedVersion || ""),
        String(this.updateInfo.lastNotifiedVersion || "")
      );
      const mergedConsumedPost = maxSemver(
        String(existing.consumedPostUpdateVersion || ""),
        String(this.updateInfo.consumedPostUpdateVersion || "")
      );
      const payload = {
        ...existing,
        state: unified.state,
        policy,
        updatePolicy: policy,
        autoUpdate: isAutoUpdateEnabledForPolicy(policy),
        notifyAgentOnUpdate,
        lastNotifiedVersion: mergedLastNotified,
        consumedPostUpdateVersion: mergedConsumedPost,
        currentVersion: this.appVersion,
        latestVersion: this.updateInfo.latestVersion || this.appVersion,
        hasUpdate: Boolean(this.updateInfo.hasUpdate),
        readyToApply: Boolean(this.updateInfo.readyToApply),
        readySinceAt: this.updateInfo.readyToApply ? String(this.updateInfo.readySinceAt || "") : "",
        updateMode: String(this.updateInfo.updateMode || ""),
        updateType: unified.updateInfo.updateType,
        requiresRestart: unified.updateInfo.requiresRestart,
        summary: unified.updateInfo.summary,
        highlights: unified.updateInfo.highlights,
        urgency: unified.updateInfo.urgency,
        publishedAt: String(this.updateInfo.publishedAt || ""),
        releaseUrl: String(this.updateInfo.releaseUrl || this.updateInfo.releasePage || DEFAULT_RELEASE_URL),
        expectedBytes: Number(this.updateInfo.expectedBytes) || 0,
        notes: Array.isArray(this.updateInfo.notes) ? this.updateInfo.notes : [],
        notesI18n: this.updateInfo.notesI18n || {},
        releasePage: this.updateInfo.releasePage || DEFAULT_RELEASE_URL,
        downloadUrl: this.updateInfo.downloadUrl || "",
        appDeltaUrl: this.updateInfo.appDeltaUrl || "",
        appManifestUrl: this.updateInfo.appManifestUrl || "",
        checksumsUrl: this.updateInfo.checksumsUrl || "",
        sha256Map: this.updateInfo.sha256Map || {},
        killSwitch: Boolean(this.updateInfo.killSwitch),
        checkedAt: this.updateInfo.checkedAt || "",
        error: this.updateInfo.error || "",
        justUpdated: this.updateInfo.justUpdated || existing.justUpdated || null,
      };
      const tmp = `${this.updateCachePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.updateCachePath);
    } catch {}
  }

  getUnifiedUpdateSnapshot(langPref = "") {
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const pref = langPref || this.settings.language || "auto";
    return buildUnifiedUpdateState({
      raw: {
        ...this.updateInfo,
        justUpdated: this.sessionJustUpdatedReceipt || this.updateInfo.justUpdated,
      },
      currentVersion: this.appVersion,
      uiLanguage: pref,
      settings: this.settings,
      artifactDir: this.artifactDir,
      dataDir: this.dataDir,
    });
  }

  buildUpgradeInfoSnapshot(langPref = "") {
    const unified = this.getUnifiedUpdateSnapshot(langPref);
    return {
      ...unified.updateInfo,
      applying: Boolean(this.updateInfo.applying),
      applyingVersion: String(this.updateInfo.applyingVersion || ""),
      readySinceAt: String(this.updateInfo.readySinceAt || ""),
      justUpdated: this.sessionJustUpdatedReceipt || unified.justUpdated,
      state: unified.state,
      policy: unified.policy,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
    };
  }

  recordUiOpened() {
    try {
      recordUiActivity({
        artifactDir: this.artifactDir,
        dataDir: this.dataDir,
        currentVersion: this.appVersion,
        consumeJustUpdated: true,
        settings: this.settings,
      });
    } catch {}
  }

  recordPostUpdateSuccess(postUpdate = {}) {
    const ver = String(this.appVersion || postUpdate?.targetVersion || "").trim().replace(/^v/i, "");
    if (!ver) return null;
    const prevVer = String(postUpdate?.previousVersion || "").trim().replace(/^v/i, "");
    let highlights =
      Array.isArray(postUpdate?.highlights) && postUpdate.highlights.length > 0
        ? postUpdate.highlights.slice(0, 3)
        : Array.isArray(this.updateInfo.highlights)
        ? this.updateInfo.highlights.slice(0, 3)
        : [];
    let summary = String(postUpdate?.summary || this.updateInfo.summary || "").trim();
    const releaseUrl = String(postUpdate?.releaseUrl || this.updateInfo.releaseUrl || DEFAULT_RELEASE_URL).trim();
    if (!summary || highlights.length === 0) {
      const meta = loadBundledVersionMeta(this.getBundledAppDir());
      if (meta && meta.version && compareSemverStrict(meta.version, ver) === 0) {
        const digest = extractReleaseDigest({
          notes: meta.notes,
          notesI18n: meta.notesI18n,
          releaseUrl: releaseUrl || meta.releaseUrl || DEFAULT_RELEASE_URL,
          uiLanguage: this.settings?.language || "auto",
        });
        if (!highlights.length && digest.highlights.length > 0) highlights = digest.highlights;
        if (!summary && digest.summary) summary = digest.summary;
      }
    }
    if (!summary && highlights[0]) summary = highlights[0];
    const receipt = {
      version: ver,
      previousVersion: prevVer,
      updatedAt: new Date().toISOString(),
      summary,
      highlights,
      releaseUrl,
    };
    this.sessionJustUpdatedReceipt = receipt;
    this.updateInfo = {
      ...this.updateInfo,
      currentVersion: this.appVersion,
      latestVersion: this.appVersion,
      hasUpdate: false,
      readyToApply: false,
      readySinceAt: "",
      applying: false,
      applyingVersion: "",
      updateMode: "",
      verifying: false,
      downloading: false,
      justUpdated: receipt,
    };
    writeUpdatePreferences({
      artifactDir: this.artifactDir,
      justUpdated: receipt,
    });
    this.saveCachedUpdateState();
    this.emitState();
    return receipt;
  }

  getRuntimeAbi() {
    const bundledDir = this.getBundledAppDir();
    let electronVer = process.versions.electron;
    if (!electronVer) {
      try {
        const elPkg = JSON.parse(
          fs.readFileSync(path.join(bundledDir, "node_modules", "electron", "package.json"), "utf8")
        );
        if (elPkg?.version) electronVer = elPkg.version;
      } catch {}
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(bundledDir, "package.json"), "utf8"));
      if (!electronVer && pkg?.devDependencies?.electron) {
        electronVer = String(pkg.devDependencies.electron).replace(/^[^\d]*/, "");
      }
      if (!electronVer && pkg?.localmcpRuntime?.electronMajor) {
        electronVer = `${pkg.localmcpRuntime.electronMajor}.0.0`;
      }
      const binVersions = readPackagedBinVersions(pkg, this.rootDir);
      return computeRuntimeAbi(pkg, electronVer, binVersions);
    } catch {
      return computeRuntimeAbi({}, electronVer);
    }
  }

  resolveWinInstallDir() {
    if (this.winInstallDirOverride) return path.resolve(this.winInstallDirOverride);
    if (this.mode === "portable") {
      return path.dirname(this.execPath || process.execPath);
    }
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Programs", "LocalMCP");
  }

  resolveWinFullStageDir(targetVersion = "") {
    const cleanVer = String(targetVersion || "").replace(/[^\w.-]/g, "") || String(Date.now());
    const instDir = this.resolveWinInstallDir();
    const base = this.mode === "portable" ? instDir : path.dirname(instDir);
    return path.join(base, `.LocalMCP-stage-${cleanVer}`);
  }

  resolveAppDeltaStageDir(targetVersion = "") {
    const cleanVer = String(targetVersion || "").replace(/[^\w.-]/g, "") || String(Date.now());
    if (process.platform === "win32") {
      return path.join(this.resolveWinInstallDir(), "resources", `.app-stage-${cleanVer}`);
    }
    const macApp = resolveMacAppBundlePath(this.execPath || "");
    if (macApp) {
      const resDir = path.join(macApp, "Contents", "Resources");
      try {
        fs.accessSync(resDir, fs.constants.W_OK);
        return path.join(resDir, `.app-stage-${cleanVer}`);
      } catch {}
    }
    return path.join(this.artifactDir, `staged-app-delta-${cleanVer}`);
  }

  isValidWinStagedDir(dirPath) {
    try {
      const p = String(dirPath || "").trim();
      if (!p || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "LocalMCP.exe")) &&
        fs.existsSync(path.join(p, "resources", "app", "desktop", "main.cjs"))
      );
    } catch {
      return false;
    }
  }

  isValidStagedAppDir(dirPath) {
    try {
      const p = String(dirPath || "").trim();
      if (!p || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "package.json")) &&
        fs.existsSync(path.join(p, "desktop", "main.cjs")) &&
        fs.existsSync(path.join(p, "src", "server.js"))
      );
    } catch {
      return false;
    }
  }

  async ensureWinPrestagedDir({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableWinPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return { stagedRoot: "", stagedExePath: "" };
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedWinDirPath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidWinStagedDir(existing)) {
          return { stagedRoot: existing, stagedExePath: path.join(existing, "LocalMCP.exe") };
        }
      } catch {}
    }
    const stageDir = this.resolveWinFullStageDir(version);
    const res = await this.prestageWinZipFn({
      zipPath,
      stageDir,
      mode: this.mode === "portable" ? "portable" : "installed",
      runSmokeCheck: true,
      signal,
    });
    const stagedRoot = String(res?.stagedRoot || "").trim();
    const stagedExePath = String(res?.stagedExePath || (stagedRoot ? path.join(stagedRoot, "LocalMCP.exe") : "")).trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedWinDirPath: stagedRoot,
            stagedExePath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return { stagedRoot, stagedExePath };
  }

  async ensureAppDeltaPrestaged({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableAppDeltaPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return "";
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedAppDirPath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidStagedAppDir(existing)) {
          return existing;
        }
      } catch {}
    }
    const stageDir = this.resolveAppDeltaStageDir(version);
    const res = await this.prestageAppDeltaFn({
      zipPath,
      stageDir,
      platform: process.platform,
      nodeBinary: this.nodeBinary || process.execPath,
      runSmokeCheck: true,
      signal,
    });
    const stagedAppDirPath = String(res?.stagedAppDir || "").trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedAppDirPath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return stagedAppDirPath;
  }

  hasVerifiedFullInstaller(targetVer, downloadUrl, sha256Map = this.updateInfo?.sha256Map) {
    try {
      const rawUrl = String(downloadUrl || "").trim();
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
      const baseName = path.basename(new URL(rawUrl).pathname);
      if (!baseName) return false;
      const destPath = path.join(this.downloadsDir, baseName);
      const verifiedPath = `${destPath}.verified.json`;
      if (!fs.existsSync(destPath) || !fs.existsSync(verifiedPath)) return false;
      const meta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
      const st = fs.statSync(destPath);
      const actualMetaSha = String(meta?.sha256 || "").trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(actualMetaSha)) return false;
      if (meta.expectedShaVerified !== true) return false;
      const mapExpected = String(sha256Map?.[baseName] || "").trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(mapExpected) && actualMetaSha !== mapExpected) {
        return false;
      }
      return Boolean(
        meta &&
          meta.version === targetVer &&
          meta.url === rawUrl &&
          Number(meta.bytes) === st.size
      );
    } catch {
      return false;
    }
  }

  isValidMacStagedBundle(bundlePath) {
    try {
      const p = String(bundlePath || "").trim();
      if (!p || !p.endsWith(".app") || !fs.existsSync(p)) return false;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      return (
        fs.existsSync(path.join(p, "Contents", "MacOS")) &&
        fs.existsSync(path.join(p, "Contents", "Resources", "app", "desktop", "main.cjs"))
      );
    } catch {
      return false;
    }
  }

  getVerifiedStagedAppBundlePath(installerPath) {
    try {
      if (!installerPath) return "";
      const verifiedPath = `${installerPath}.verified.json`;
      if (!fs.existsSync(verifiedPath)) return "";
      const meta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
      const staged = String(meta?.stagedAppBundlePath || "").trim();
      return this.isValidMacStagedBundle(staged) ? staged : "";
    } catch {
      return "";
    }
  }

  async ensureMacPrestagedApp({
    zipPath,
    verifiedPath = `${zipPath}.verified.json`,
    version = this.updateInfo.latestVersion || "",
    url = "",
    bytes = 0,
    sha256 = "",
    signal = null,
  } = {}) {
    if (!this.enableMacPrestage || path.extname(String(zipPath || "")).toLowerCase() !== ".zip") {
      return "";
    }
    if (verifiedPath && fs.existsSync(verifiedPath)) {
      try {
        const prevMeta = JSON.parse(fs.readFileSync(verifiedPath, "utf8"));
        const existing = String(prevMeta?.stagedAppBundlePath || "").trim();
        if (existing && (!sha256 || prevMeta?.sha256 === sha256) && this.isValidMacStagedBundle(existing)) {
          return existing;
        }
      } catch {}
    }

    const res = await this.prestageMacZipFn({
      zipPath,
      stageDir: this.macUpdateStageDir,
      runSmokeCheck: true,
      signal,
    });
    const stagedAppBundlePath = String(res?.stagedAppBundlePath || "").trim();
    if (verifiedPath) {
      try {
        const existingMeta = fs.existsSync(verifiedPath) ? JSON.parse(fs.readFileSync(verifiedPath, "utf8")) : {};
        fs.writeFileSync(
          verifiedPath,
          JSON.stringify({
            ...existingMeta,
            version: version || existingMeta.version || "",
            url: url || existingMeta.url || "",
            bytes: bytes || existingMeta.bytes || 0,
            sha256: sha256 || existingMeta.sha256 || "",
            expectedShaVerified: true,
            stagedAppBundlePath,
            verifiedAt: existingMeta.verifiedAt || new Date().toISOString(),
          }),
          "utf8"
        );
      } catch {}
    }
    return stagedAppBundlePath;
  }

  pickPlatformDownloadUrl(downloads, fallbackPage) {
    if (!downloads || typeof downloads !== "object") return fallbackPage;
    if (process.platform === "darwin") {
      if (process.arch !== "arm64") return fallbackPage;
      return downloads.macZip || downloads.macDmg || fallbackPage;
    }
    if (this.mode === "portable") return downloads.winPortable || fallbackPage;
    return downloads.winPortable || downloads.winSetup || fallbackPage;
  }

  async fetchSingleUpdateSource(url, signal = null) {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort(signal?.reason || new Error("Request aborted"));
    if (signal) {
      if (signal.aborted) onParentAbort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await this.fetchPublic(url, {
        signal: ctrl.signal,
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
          "User-Agent": `LocalMCP/${this.appVersion}`,
        },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      let latestVersion = "";
      let notes = [];
      let notesI18n = {};
      let releasePage = DEFAULT_RELEASE_URL;
      let downloadUrl = releasePage;
      let checksumsUrl = "";
      let sha256Map = {};
      let expectedBytes = 0;
      let hasManifestDownloads = false;
      let sourceKind = "manifest";
      let killSwitch = false;
      let rolloutPercent = 100;
      let blockedVersions = [];
      let publishedAt = "";
      let releaseTitle = "";
      let rawBody = "";
      let explicitSummary = "";
      let explicitHighlights = [];
      let explicitUrgency = "";

      if (data?.version) {
        latestVersion = String(data.version).replace(/^v/i, "").trim();
        killSwitch = Boolean(data.killSwitch || data.autoUpdateHalted);
        publishedAt = String(data.publishedAt || data.releasedAt || "").trim();
        explicitSummary = String(data.summary || "").trim();
        explicitHighlights = Array.isArray(data.highlights) ? data.highlights.map(String) : [];
        explicitUrgency = String(data.urgency || "").trim();
        if (data.rolloutPercent !== undefined && data.rolloutPercent !== null && data.rolloutPercent !== "") {
          rolloutPercent = Number(data.rolloutPercent);
        }
        if (Array.isArray(data.blockedVersions)) {
          blockedVersions = data.blockedVersions.map((v) => String(v || "").replace(/^v/i, "").trim()).filter(Boolean);
        }
        if (data.notesI18n && typeof data.notesI18n === "object") {
          for (const k of ["zh", "en", "ja"]) {
            if (Array.isArray(data.notesI18n[k]) && data.notesI18n[k].length > 0) {
              notesI18n[k] = data.notesI18n[k].map(String);
            }
          }
        }
        notes = Array.isArray(data.notes) ? data.notes.map(String) : notesI18n.zh || [];
        releasePage = data.releasePage || data.releaseUrl || releasePage;
        downloadUrl = this.pickPlatformDownloadUrl(data.downloads, releasePage);
        var appDeltaZip = String(data.downloads?.appDeltaZip || "").trim();
        var appManifestUrl = String(data.downloads?.appManifest || "").trim();
        if (data.downloads?.sha256 && typeof data.downloads.sha256 === "object") {
          sha256Map = { ...data.downloads.sha256 };
        }
        checksumsUrl = String(data.downloads?.checksums || "").trim();
        if (!checksumsUrl && downloadUrl && downloadUrl !== releasePage) {
          try {
            const u = new URL(downloadUrl);
            const dirPath = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
            checksumsUrl = `${u.origin}${dirPath}SHA256SUMS.txt`;
          } catch {}
        }
        hasManifestDownloads = Boolean(data.downloads);
      } else if (data?.tag_name) {
        sourceKind = "github_release";
        latestVersion = String(data.tag_name).replace(/^v/i, "").trim();
        publishedAt = String(data.published_at || data.created_at || "").trim();
        releaseTitle = String(data.name || "").trim();
        rawBody = String(data.body || "");
        const parsed = parseReleaseMarkdownNotes(rawBody);
        notes = parsed.notes;
        notesI18n = parsed.notesI18n;
        releasePage = data.html_url || releasePage;
        const assetDownloads = {};
        const assetSizes = {};
        let sumsMain = "";
        let sumsWin = "";
        let sumsMac = "";
        if (Array.isArray(data.assets)) {
          for (const a of data.assets) {
            const name = String(a?.name || "");
            const dl = String(a?.browser_download_url || "");
            if (!name || !dl) continue;
            if (Number(a?.size) > 0) assetSizes[dl] = Number(a.size);
            const digest = String(a?.digest || "").trim();
            if (/^sha256:[0-9a-f]{64}$/i.test(digest)) {
              sha256Map[name] = digest.slice("sha256:".length).toLowerCase();
            }
            if (name.endsWith("-win-x64.msi") || name.includes("-win-x64-setup.")) assetDownloads.winSetup = dl;
            else if (name.endsWith("-win-x64-portable.zip")) assetDownloads.winPortable = dl;
            else if (name.endsWith("-mac-arm64.zip")) assetDownloads.macZip = dl;
            else if (name.endsWith("-mac-arm64.dmg")) assetDownloads.macDmg = dl;
            else if (name.endsWith("-app.zip")) assetDownloads.appDeltaZip = dl;
            else if (name === "LocalMCP-app-manifest.json") assetDownloads.appManifestUrl = dl;
            else if (name === "SHA256SUMS.txt") sumsMain = dl;
            else if (name === "SHA256SUMS-win.txt") sumsWin = dl;
            else if (name === "SHA256SUMS-mac.txt") sumsMac = dl;
          }
        }
        downloadUrl = this.pickPlatformDownloadUrl(assetDownloads, releasePage);
        var appDeltaZip = String(assetDownloads.appDeltaZip || "").trim();
        var appManifestUrl = String(assetDownloads.appManifestUrl || "").trim();
        expectedBytes = Number(assetSizes[downloadUrl] || 0);
        checksumsUrl = sumsMain || (process.platform === "darwin" ? sumsMac : sumsWin) || "";
      }

      if (!latestVersion) {
        throw new Error("Empty version");
      }
      return {
        latestVersion,
        notes,
        notesI18n,
        releasePage,
        publishedAt,
        releaseTitle,
        rawBody,
        summary: explicitSummary,
        highlights: explicitHighlights,
        urgency: explicitUrgency,
        downloadUrl,
        appDeltaZip: appDeltaZip || "",
        appManifestUrl: appManifestUrl || "",
        checksumsUrl,
        sha256Map,
        expectedBytes,
        hasManifestDownloads,
        sourceKind,
        killSwitch,
        rolloutPercent,
        blockedVersions,
      };
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onParentAbort);
      }
    }
  }

  async verifyReleaseAssetsPublished(cand) {
    if (!cand || cand.sourceKind === "github_release") return true;
    const probeUrl = cand.downloadUrl;
    if (!probeUrl || probeUrl === cand.releasePage) return false;
    try {
      const res = await this.fetchPublic(probeUrl, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(4000),
        headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
      });
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }

  isDownloadActive() {
    return Boolean(
      this._downloadInFlight ||
        this._downloadSessionId > 0 ||
        this.updateInfo.downloading ||
        this.updateInfo.retrying ||
        this.updateInfo.verifying
    );
  }

  cancelUpdateDownload() {
    const hadActive = Boolean(
      this._downloadInFlight ||
        this._downloadSessionId > 0 ||
        this._downloadAbortController ||
        this.updateInfo.downloading ||
        this.updateInfo.retrying ||
        this.updateInfo.verifying
    );
    const ctrl = this._downloadAbortController;
    this._downloadSessionId = 0;
    this._downloadInFlight = null;
    this._downloadAbortController = null;
    if (ctrl && !ctrl.signal.aborted) {
      try {
        ctrl.abort(new Error("UPDATE_DOWNLOAD_CANCELLED"));
      } catch {}
    }
    if (!hadActive) {
      return { ok: true, cancelled: false, reason: "not_downloading" };
    }
    this.updateInfo = {
      ...this.updateInfo,
      readyToApply: false,
      readySinceAt: "",
      stagedAppBundlePath: "",
      stagedWinDirPath: "",
      stagedExePath: "",
      stagedAppDirPath: "",
      downloading: false,
      retrying: false,
      verifying: false,
      downloadProgress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      error: "",
    };
    safeRemoveDirSync(this.macUpdateStageDir);
    this.saveCachedUpdateState();
    this.emitState();
    this.writeAppLog("info", "Update download cancelled by user (.part retained for resume)");
    return { ok: true, cancelled: true };
  }

  async checkForUpdates({ silent = false, force = false, _downloadSessionId = 0 } = {}) {
    const isOwnedByActiveDownload =
      _downloadSessionId > 0 && _downloadSessionId === this._downloadSessionId;
    if (_downloadSessionId > 0 && !isOwnedByActiveDownload) {
      return this.updateInfo;
    }
    if (this.isDownloadActive() && !isOwnedByActiveDownload) {
      return this.updateInfo;
    }
    if (!isOwnedByActiveDownload && this._checkInFlight) {
      return await this._checkInFlight;
    }

    const runCheck = async () => {
      this.syncSettingsFromDiskIfChanged({ emit: false });
      const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
      if (policy === "disabled" && !force) {
        if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
          return this.updateInfo;
        }
        if (this.isDownloadActive() && !isOwnedByActiveDownload) {
          return this.updateInfo;
        }
        this.updateInfo = {
          ...this.updateInfo,
          state: "disabled",
          policy: "disabled",
          checking: false,
          downloading: false,
          verifying: false,
          retrying: false,
          hasUpdate: false,
          readyToApply: false,
          error: "",
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      this.updateInfo = { ...this.updateInfo, state: "checking", checking: true, error: "" };
      this.emitState();

      const checkSignal = isOwnedByActiveDownload ? this._downloadAbortController?.signal || null : null;
      const sources = this.updateSources || UPDATE_SOURCES;
      const settled = await Promise.allSettled(sources.map((url) => this.fetchSingleUpdateSource(url, checkSignal)));

      if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
        if (this.updateInfo.checking) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
        }
        return this.updateInfo;
      }
      if (!isOwnedByActiveDownload && this.isDownloadActive()) {
        this.updateInfo = { ...this.updateInfo, checking: false };
        this.emitState();
        return this.updateInfo;
      }

      const valid = [];
      let lastErr = "";
      for (const item of settled) {
        if (item.status === "rejected") {
          lastErr = item.reason instanceof Error ? item.reason.message : String(item.reason);
          continue;
        }
        valid.push(item.value);
      }

      const globalKillSwitch = valid.some((v) => Boolean(v.killSwitch));
      const globalBlocked = Array.from(new Set(valid.flatMap((v) => (Array.isArray(v.blockedVersions) ? v.blockedVersions : []))));

      // Group by version so version.json notesI18n enriches github_release of the same version without wiping sha256Map
      const byVersion = new Map();
      for (const cand of valid) {
        const prev = byVersion.get(cand.latestVersion);
        if (!prev) {
          byVersion.set(cand.latestVersion, { ...cand });
          continue;
        }
        const mergedShaMap = { ...(prev.sha256Map || {}), ...(cand.sha256Map || {}) };
        byVersion.set(cand.latestVersion, {
          ...prev,
          ...(cand.hasManifestDownloads ? cand : {}),
          sha256Map: mergedShaMap,
          checksumsUrl: cand.checksumsUrl || prev.checksumsUrl || "",
          appDeltaZip: cand.appDeltaZip || prev.appDeltaZip || "",
          appManifestUrl: cand.appManifestUrl || prev.appManifestUrl || "",
          expectedBytes: Number(cand.expectedBytes) || Number(prev.expectedBytes) || 0,
          notes: cand.notes?.length ? cand.notes : prev.notes,
          notesI18n: Object.keys(cand.notesI18n || {}).length ? cand.notesI18n : prev.notesI18n,
          publishedAt: cand.publishedAt || prev.publishedAt || "",
          releaseTitle: cand.releaseTitle || prev.releaseTitle || "",
          rawBody: cand.rawBody || prev.rawBody || "",
          summary: cand.summary || prev.summary || "",
          highlights: cand.highlights?.length ? cand.highlights : prev.highlights || [],
          urgency: cand.urgency || prev.urgency || "",
          killSwitch: Boolean(prev.killSwitch || cand.killSwitch),
          rolloutPercent:
            cand.sourceKind === "manifest" && cand.rolloutPercent !== undefined
              ? cand.rolloutPercent
              : prev.rolloutPercent,
          blockedVersions: Array.from(new Set([...(prev.blockedVersions || []), ...(cand.blockedVersions || [])])),
          sourceKind: prev.sourceKind === "github_release" || cand.sourceKind === "github_release" ? "github_release" : prev.sourceKind,
        });
      }

      const sorted = Array.from(byVersion.values()).sort((a, b) => compareSemver(b.latestVersion, a.latestVersion));
      let best = null;
      for (const cand of sorted) {
        if (globalKillSwitch || cand.killSwitch || globalBlocked.includes(cand.latestVersion)) {
          continue;
        }
        if (compareSemver(cand.latestVersion, this.appVersion) > 0) {
          const published = await this.verifyReleaseAssetsPublished(cand);
          if (!published) continue;
        }
        best = cand;
        break;
      }
      if (!best && sorted.length > 0) {
        best = sorted.find((c) => compareSemver(c.latestVersion, this.appVersion) <= 0) || null;
      }

      if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
        if (this.updateInfo.checking) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
        }
        return this.updateInfo;
      }
      if (!isOwnedByActiveDownload && this.isDownloadActive()) {
        this.updateInfo = { ...this.updateInfo, checking: false };
        this.emitState();
        return this.updateInfo;
      }

      if (globalKillSwitch) {
        this.updateInfo = {
          ...this.updateInfo,
          currentVersion: this.appVersion,
          latestVersion: this.appVersion,
          hasUpdate: false,
          readyToApply: false,
          updateMode: "",
          expectedBytes: 0,
          stagedInstallerPath: "",
          verifiedSha256: "",
          killSwitch: true,
          rolloutAllowed: false,
          rolloutReason: "kill_switch_active",
          checking: false,
          downloading: false,
          verifying: false,
          retrying: false,
          checkedAt: new Date().toISOString(),
          error: "",
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      if (best) {
        const hasUpdate = compareSemver(best.latestVersion, this.appVersion) > 0;
        const rolloutGate = evaluateRolloutGate({
          targetVersion: best.latestVersion,
          rolloutPercent: best.rolloutPercent,
          killSwitch: best.killSwitch,
          blockedVersions: [...globalBlocked, ...(best.blockedVersions || [])],
          bucketSeed: this.updateBucketSeed,
          isManual: false,
        });
        const circuit = hasUpdate ? isUpdateBlockedByCircuit(this.dataDir, best.latestVersion) : { blocked: false, reason: "" };
        const activePreparedUrl =
          best.updateMode === "hot" || (this.updateInfo.updateMode === "hot" && this.updateInfo.appDeltaUrl)
            ? this.updateInfo.appDeltaUrl || best.appDeltaZip || best.downloadUrl
            : best.downloadUrl;
        let readyToApply =
          hasUpdate &&
          rolloutGate.allowed &&
          !circuit.blocked &&
          this.hasVerifiedFullInstaller(best.latestVersion, activePreparedUrl, best.sha256Map);
        let updateMode = "";
        let expectedBytes = 0;
        let appDeltaUrl = best.appDeltaZip || "";
        let appDeltaSha256 = "";
        if (hasUpdate) {
          const probe = await this.probeUpdateModeAndSize(best);
          updateMode = probe.updateMode;
          expectedBytes = probe.expectedBytes;
          if (probe.appDeltaUrl) appDeltaUrl = probe.appDeltaUrl;
          if (probe.appDeltaSha256) appDeltaSha256 = probe.appDeltaSha256;
          if (probe.sha256Extra) {
            best.sha256Map = { ...(best.sha256Map || {}), ...probe.sha256Extra };
          }
          const verifyUrl = updateMode === "hot" && appDeltaUrl ? appDeltaUrl : best.downloadUrl;
          readyToApply =
            rolloutGate.allowed &&
            !circuit.blocked &&
            this.hasVerifiedFullInstaller(best.latestVersion, verifyUrl, best.sha256Map);
        }
        if (_downloadSessionId > 0 && _downloadSessionId !== this._downloadSessionId) {
          if (this.updateInfo.checking) {
            this.updateInfo = { ...this.updateInfo, checking: false };
            this.emitState();
          }
          return this.updateInfo;
        }
        if (!isOwnedByActiveDownload && this.isDownloadActive()) {
          this.updateInfo = { ...this.updateInfo, checking: false };
          this.emitState();
          return this.updateInfo;
        }
        const digest = extractReleaseDigest({
          rawBody: best.rawBody || "",
          releaseTitle: best.releaseTitle || "",
          notes: best.notes || [],
          notesI18n: best.notesI18n || {},
          summary: best.summary || "",
          highlights: best.highlights || [],
          urgency: best.urgency || "",
          publishedAt: best.publishedAt || "",
          releaseUrl: best.releasePage || DEFAULT_RELEASE_URL,
          uiLanguage: this.settings.language || "auto",
        });
        const sameReadyVersion =
          readyToApply &&
          this.updateInfo.latestVersion === best.latestVersion &&
          Boolean(this.updateInfo.readySinceAt);
        this.updateInfo = {
          ...this.updateInfo,
          currentVersion: this.appVersion,
          latestVersion: hasUpdate ? best.latestVersion : this.appVersion,
          hasUpdate,
          readyToApply,
          readySinceAt: sameReadyVersion ? this.updateInfo.readySinceAt : readyToApply ? new Date().toISOString() : "",
          updateMode,
          updateType: updateMode === "hot" ? "hot" : "full",
          requiresRestart: Boolean(hasUpdate),
          summary: hasUpdate ? digest.summary : "",
          highlights: hasUpdate ? digest.highlights : [],
          urgency: hasUpdate ? digest.urgency : "normal",
          publishedAt: digest.publishedAt,
          releaseUrl: digest.releaseUrl,
          expectedBytes,
          notes: best.notes || [],
          notesI18n: best.notesI18n || {},
          rawBody: best.rawBody || "",
          releaseTitle: best.releaseTitle || "",
          releasePage: best.releasePage,
          downloadUrl: best.downloadUrl,
          appDeltaUrl,
          appDeltaSha256,
          appManifestUrl: best.appManifestUrl || "",
          checksumsUrl: best.checksumsUrl || "",
          sha256Map: best.sha256Map || {},
          stagedInstallerPath: readyToApply ? this.updateInfo.stagedInstallerPath : "",
          stagedAppBundlePath:
            readyToApply && this.isValidMacStagedBundle(this.updateInfo.stagedAppBundlePath)
              ? this.updateInfo.stagedAppBundlePath
              : "",
          stagedWinDirPath:
            readyToApply && this.isValidWinStagedDir(this.updateInfo.stagedWinDirPath)
              ? this.updateInfo.stagedWinDirPath
              : "",
          stagedExePath:
            readyToApply && this.isValidWinStagedDir(this.updateInfo.stagedWinDirPath)
              ? this.updateInfo.stagedExePath
              : "",
          stagedAppDirPath:
            readyToApply && this.isValidStagedAppDir(this.updateInfo.stagedAppDirPath)
              ? this.updateInfo.stagedAppDirPath
              : "",
          verifiedSha256: readyToApply ? this.updateInfo.verifiedSha256 : "",
          killSwitch: false,
          rolloutAllowed: rolloutGate.allowed,
          rolloutReason: rolloutGate.reason,
          circuitBlocked: Boolean(circuit.blocked),
          circuitReason: circuit.reason || "",
          checking: false,
          downloading: isOwnedByActiveDownload ? Boolean(this.updateInfo.downloading) : false,
          verifying: isOwnedByActiveDownload ? Boolean(this.updateInfo.verifying) : false,
          retrying: isOwnedByActiveDownload ? Boolean(this.updateInfo.retrying) : false,
          checkedAt: new Date().toISOString(),
          error: "",
        };
        this.saveCachedUpdateState();
        this.emitState();
        return this.updateInfo;
      }

      this.updateInfo = {
        ...this.updateInfo,
        ...(valid.length > 0 ? { hasUpdate: false, readyToApply: false, latestVersion: this.appVersion, stagedInstallerPath: "" } : {}),
        checking: false,
        verifying: isOwnedByActiveDownload ? Boolean(this.updateInfo.verifying) : false,
        checkedAt: new Date().toISOString(),
        error: silent ? "" : `检查失败: ${lastErr || "网络不可达"}`,
      };
      this.saveCachedUpdateState();
      this.emitState();
      return this.updateInfo;
    };

    if (isOwnedByActiveDownload) {
      return await runCheck();
    }

    let checkPromise = null;
    checkPromise = runCheck().finally(() => {
      if (this._checkInFlight === checkPromise) {
        this._checkInFlight = null;
      }
    });
    this._checkInFlight = checkPromise;
    return await checkPromise;
  }

  getTrustedReleaseHostRegex() {
    return this.allowLoopbackPatchForTests
      ? /^https?:\/\/(127\.0\.0\.1:\d+\/|github\.com\/ssesweb\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i
      : /^https:\/\/(github\.com\/ssesweb\/local-mcp\/|objects\.githubusercontent\.com\/|release-assets\.githubusercontent\.com\/)/i;
  }

  async fetchContentLengthHead(url, timeoutMs = 3500, signal = null) {
    if (!url || !/^https?:\/\//i.test(url)) return 0;
    try {
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const combinedSig = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;
      const res = await this.fetchPublic(url, {
        method: "HEAD",
        redirect: "follow",
        signal: combinedSig,
        headers: { "User-Agent": `LocalMCP/${this.appVersion}` },
      });
      if (!res.ok) return 0;
      const len = Number(res.headers.get("content-length") || 0);
      return Number.isFinite(len) && len > 0 ? len : 0;
    } catch {
      return 0;
    }
  }

  async probeUpdateModeAndSize(cand) {
    const manifestUrl = String(cand?.appManifestUrl || "").trim();
    const deltaUrl = String(cand?.appDeltaZip || "").trim();
    const trustedRe = this.getTrustedReleaseHostRegex();
    if (manifestUrl && deltaUrl && trustedRe.test(manifestUrl) && trustedRe.test(deltaUrl)) {
      try {
        let manifest = null;
        if (this.probeAppManifestFn) {
          manifest = await this.probeAppManifestFn(manifestUrl, cand);
        } else {
          const fetched = await this.fetchBufferWithRetry(manifestUrl, {
            accept: "application/json",
            timeoutMs: 3500,
          });
          if (fetched.ok && fetched.buffer) {
            manifest = JSON.parse(fetched.buffer.toString("utf8"));
          }
        }
        const curAbi = this.getRuntimeAbi();
        const remoteVer = String(manifest?.version || "").replace(/^v/i, "").trim();
        const targetVer = String(cand?.latestVersion || "").replace(/^v/i, "").trim();
        const manifestSha = String(manifest?.sha256 || "").trim().toLowerCase();
        const manifestSize = Number(manifest?.size || 0);
        if (
          manifest &&
          manifest.runtimeAbi &&
          curAbi &&
          manifest.runtimeAbi === curAbi &&
          remoteVer &&
          targetVer &&
          compareSemverStrict(remoteVer, targetVer) === 0 &&
          /^[0-9a-f]{64}$/.test(manifestSha) &&
          manifestSize > 0
        ) {
          const deltaBase = path.basename(new URL(deltaUrl).pathname);
          return {
            updateMode: "hot",
            expectedBytes: manifestSize,
            appDeltaUrl: deltaUrl,
            appDeltaSha256: manifestSha,
            sha256Extra: { [deltaBase]: manifestSha },
          };
        }
      } catch {}
    }

    const dlUrl = String(cand?.downloadUrl || "").trim();
    const cachedBytes = Number(cand?.expectedBytes || 0);
    const expectedBytes =
      cachedBytes > 0
        ? cachedBytes
        : dlUrl && dlUrl !== cand?.releasePage
        ? await this.fetchContentLengthHead(dlUrl, 3500)
        : 0;
    return {
      updateMode: "full",
      expectedBytes,
    };
  }

  parseSha256SumsText(text, targetFileName) {
    const want = String(targetFileName || "").trim().toLowerCase();
    if (!want || !text) return "";
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (!m) continue;
      const name = path.basename(m[2].trim()).toLowerCase();
      if (name === want) {
        return m[1].toLowerCase();
      }
    }
    return "";
  }

  async computeFileSha256(filePath) {
    return await new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const rs = fs.createReadStream(filePath);
      rs.on("data", (chunk) => hash.update(chunk));
      rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
      rs.on("error", reject);
    });
  }

  async resolveExpectedSha256(baseName, updateInfo = this.updateInfo, signal = null) {
    const direct = String(updateInfo?.expectedSha256 || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(direct)) return direct;
    const mapHit = String(updateInfo?.sha256Map?.[baseName] || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(mapHit)) return mapHit;
    const checksumsUrl = String(updateInfo?.checksumsUrl || "").trim();
    if (!checksumsUrl || !this.getTrustedReleaseHostRegex().test(checksumsUrl)) {
      return "";
    }
    try {
      const fetched = await this.fetchBufferWithRetry(checksumsUrl, {
        accept: "text/plain",
        timeoutMs: 6000,
        signal,
      });
      if (!fetched.ok || !fetched.buffer) return "";
      return this.parseSha256SumsText(fetched.buffer.toString("utf8"), baseName);
    } catch {
      return "";
    }
  }

  pruneDownloadedUpdates({ nowMs = Date.now(), maxAgeMs = 48 * 60 * 60 * 1000, scanDirs } = {}) {
    const dirs = Array.isArray(scanDirs)
      ? Array.from(new Set(scanDirs.filter(Boolean)))
      : Array.from(new Set([this.downloadsDir, os.tmpdir()].filter(Boolean)));
    const installerRe = /^LocalMCP-.*(?:\.msi|\.exe|\.dmg|-portable\.zip|-mac-arm64\.zip|-app\.zip)$/i;
    const versionRe = /^LocalMCP-v?(\d+\.\d+\.\d+)(?:-|\.)/i;
    const removed = [];
    const kept = [];

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const entryNames = new Set(entries.map((e) => e.name));
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        let isPart = false;
        let isMeta = false;
        let baseName = name;
        if (name.endsWith(".part.meta.json")) {
          isMeta = true;
          baseName = name.slice(0, -".part.meta.json".length);
        } else if (name.endsWith(".part")) {
          isPart = true;
          baseName = name.slice(0, -".part".length);
        }
        if (!installerRe.test(baseName)) continue;

        const fullPath = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const ageMs = nowMs - stat.mtimeMs;
        const vm = baseName.match(versionRe);
        const fileVer = vm ? vm[1] : "";
        const isOutdatedVersion = Boolean(fileVer && compareSemver(fileVer, this.appVersion) <= 0);
        const isExpired = ageMs > maxAgeMs;
        const isOrphanMeta = isMeta && !entryNames.has(`${baseName}.part`);
        const isFinishedUnversionedOrWrongDir =
          !isPart && !isMeta && (!fileVer && path.resolve(dir) !== path.resolve(this.downloadsDir));

        if (isOutdatedVersion || isExpired || isOrphanMeta || isFinishedUnversionedOrWrongDir) {
          try {
            fs.rmSync(fullPath, { force: true });
            removed.push(fullPath);
          } catch {
            // ignore locked file cleanup error
          }
        } else {
          kept.push(fullPath);
        }
      }
    }
    return { removed, kept };
  }

  hasBundledCuaDriver() {
    if (!this.binDir) return false;
    const exe = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
    return fs.existsSync(path.join(this.binDir, exe));
  }

  readBundledBaseVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.getBundledAppDir(), "package.json"), "utf8"));
      return String(pkg?.version || "").trim();
    } catch {
      return "";
    }
  }

  async fetchBufferWithRetry(url, { accept = "*/*", timeoutMs = 15000, onRetry, signal = null } = {}) {
    const delays = Array.isArray(this.hotRetryDelaysMs) ? this.hotRetryDelaysMs : [600, 1200, 2000];
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
      }
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort(signal?.reason || new Error("Request aborted"));
      if (signal) {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ctrl.abort(new Error("Request timeout")), timeoutMs);
      try {
        const res = await this.fetchPublic(url, {
          redirect: "follow",
          signal: ctrl.signal,
          headers: { Accept: accept, "User-Agent": `LocalMCP/${this.appVersion}` },
        });
        if (res.status === 404) {
          return { ok: false, status: 404, buffer: null };
        }
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          return { ok: true, status: res.status, buffer: buf };
        }
        const err = new Error(`HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          return { ok: false, status: res.status, buffer: null, error: err };
        }
        lastErr = err;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
      } finally {
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener("abort", onParentAbort);
        }
      }
      if (attempt < delays.length) {
        if (typeof onRetry === "function") onRetry(attempt + 1, lastErr);
        await new Promise((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          let sleepTimer = null;
          const onAbortSleep = () => {
            if (sleepTimer) clearTimeout(sleepTimer);
            resolve();
          };
          if (signal) {
            signal.addEventListener("abort", onAbortSleep, { once: true });
          }
          sleepTimer = setTimeout(() => {
            if (signal) signal.removeEventListener("abort", onAbortSleep);
            resolve();
          }, delays[attempt]);
        });
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
        }
      }
    }
    throw lastErr || new Error("Network error");
  }

  async prepareFullUpdateIfCompatible({ silent = false, force = false, forceFull = false } = {}) {
    if (!this.isBundled || this.mode === "dev") {
      return { mode: "skipped", reason: "dev_mode" };
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    if (policy === "disabled" && !force) {
      return { mode: "skipped", reason: "updates_disabled" };
    }
    if (silent && !force) {
      if (policy !== "auto_hot_notify_restart" || this.settings.autoUpdate === false) {
        return { mode: "skipped", reason: "auto_update_disabled" };
      }
      if (this.hasLocalCodeChanges()) {
        return { mode: "skipped", reason: "local_code_modified" };
      }
      if (this.isDownloadActive()) {
        return { mode: "skipped", reason: "download_in_progress" };
      }
    }
    if (this.isDownloadActive()) {
      const prep = await this.downloadAndPrepareUpdate({ force, forceFull });
      if (prep?.cancelled) {
        return { mode: "cancelled", prep };
      }
      return { mode: prep?.updateMode || "full", prep };
    }
    if (!this.updateInfo.hasUpdate || !this.updateInfo.latestVersion) {
      await this.checkForUpdates({ silent, force });
    }
    if (!this.updateInfo.hasUpdate || this.updateInfo.killSwitch) {
      return { mode: "none" };
    }
    if (silent && !force) {
      if (this.updateInfo.rolloutAllowed === false) {
        return { mode: "skipped", reason: this.updateInfo.rolloutReason || "outside_rollout_cohort" };
      }
      const circuit = isUpdateBlockedByCircuit(this.dataDir, this.updateInfo.latestVersion);
      if (circuit.blocked) {
        return { mode: "skipped", reason: circuit.reason || "circuit_blocked" };
      }
      if (this.isDownloadActive()) {
        return { mode: "skipped", reason: "download_in_progress" };
      }
    }
    try {
      const prep = await this.downloadAndPrepareUpdate({ force, forceFull });
      if (prep?.cancelled) {
        return { mode: "cancelled", prep };
      }
      return { mode: prep?.updateMode || "full", prep };
    } catch (err) {
      if (silent && !force && this.updateInfo.latestVersion) {
        recordUpdateApplyFailure(
          this.dataDir,
          this.updateInfo.latestVersion,
          err instanceof Error ? err.message : String(err)
        );
      }
      throw err;
    }
  }

  async _finalizePreparedArchive({
    useHotDelta = false,
    activeUpdateMode = "full",
    ext = "",
    destPath = "",
    verifiedPath = "",
    rawUrl = "",
    bytes = 0,
    actualSha = "",
    knownTotal = 0,
    reused = false,
    attempts = 0,
    sessionAbortCtrl = null,
    isSessionActive = () => true,
    updateSessionInfo = () => false,
  }) {
    let stagedAppBundlePath = "";
    let stagedWinDirPath = "";
    let stagedExePath = "";
    let stagedAppDirPath = "";
    try {
      fs.writeFileSync(
        verifiedPath,
        JSON.stringify({
          version: this.updateInfo.latestVersion || "",
          url: rawUrl,
          bytes,
          sha256: actualSha,
          expectedShaVerified: true,
          verifiedAt: new Date().toISOString(),
        }),
        "utf8"
      );
    } catch {}
    if (useHotDelta && ext === ".zip" && this.enableAppDeltaPrestage) {
      stagedAppDirPath = await this.ensureAppDeltaPrestaged({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      if (!isSessionActive()) {
        safeRemoveDirSync(this.resolveAppDeltaStageDir(this.updateInfo.latestVersion || ""));
        return { ok: false, cancelled: true };
      }
    } else if (this.enableMacPrestage && ext === ".zip") {
      stagedAppBundlePath = await this.ensureMacPrestagedApp({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      if (!isSessionActive()) {
        safeRemoveDirSync(this.macUpdateStageDir);
        return { ok: false, cancelled: true };
      }
    } else if (this.enableWinPrestage && ext === ".zip") {
      const winStaged = await this.ensureWinPrestagedDir({
        zipPath: destPath,
        verifiedPath,
        version: this.updateInfo.latestVersion || "",
        url: rawUrl,
        bytes,
        sha256: actualSha,
        signal: sessionAbortCtrl?.signal || null,
      });
      stagedWinDirPath = winStaged.stagedRoot || "";
      stagedExePath = winStaged.stagedExePath || "";
      if (!isSessionActive()) {
        safeRemoveDirSync(this.resolveWinFullStageDir(this.updateInfo.latestVersion || ""));
        return { ok: false, cancelled: true };
      }
    }
    const readyAt = this.updateInfo.readySinceAt || new Date().toISOString();
    const effectiveTotal = knownTotal > 0 ? knownTotal : bytes;
    if (
      !updateSessionInfo({
        updateMode: activeUpdateMode,
        updateType: activeUpdateMode === "hot" ? "hot" : "full",
        expectedBytes: effectiveTotal,
        readyToApply: true,
        readySinceAt: readyAt,
        stagedInstallerPath: destPath,
        stagedAppBundlePath,
        stagedWinDirPath,
        stagedExePath,
        stagedAppDirPath,
        verifiedSha256: actualSha,
        downloading: false,
        verifying: false,
        retrying: false,
        downloadProgress: 100,
        downloadedBytes: bytes,
        totalBytes: effectiveTotal,
        error: "",
      })
    ) {
      return { ok: false, cancelled: true };
    }
    this.saveCachedUpdateState();
    this.emitState();
    return {
      ok: true,
      updateMode: activeUpdateMode,
      installerPath: destPath,
      stagedAppBundlePath,
      stagedWinDirPath,
      stagedExePath,
      stagedAppDirPath,
      ext,
      ...(reused ? { reused: true } : {}),
      bytes,
      sha256: actualSha,
      ...(attempts ? { attempts } : {}),
    };
  }

  downloadAndPrepareUpdate({ force = false, forceFull = false } = {}) {
    if (this._downloadInFlight) {
      return this._downloadInFlight;
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    if (policy === "disabled" && !force) {
      return Promise.reject(new Error("当前更新策略已设为 disabled，已禁止下载更新包"));
    }
    if (this.updateInfo.downloading || this.updateInfo.verifying) {
      return Promise.reject(new Error("更新包正在下载或校验中，请稍候"));
    }

    this._downloadSessionSeq = (this._downloadSessionSeq || 0) + 1;
    const sessionId = this._downloadSessionSeq;
    const sessionAbortCtrl = new AbortController();
    const prevSettled = this._downloadSettledPromise;
    this._downloadSessionId = sessionId;
    this._downloadAbortController = sessionAbortCtrl;

    let run = null;
    let settled = null;
    run = this._runDownloadAndPrepareUpdate({
      force,
      forceFull,
      sessionId,
      sessionAbortCtrl,
      prevSettled,
    }).finally(() => {
      if (this._downloadSessionId === sessionId) {
        this._downloadSessionId = 0;
      }
      if (this._downloadInFlight === run) {
        this._downloadInFlight = null;
      }
      if (this._downloadAbortController === sessionAbortCtrl) {
        this._downloadAbortController = null;
      }
      if (this._downloadSettledPromise === settled) {
        this._downloadSettledPromise = null;
      }
    });
    settled = run.catch(() => {});
    this._downloadInFlight = run;
    this._downloadSettledPromise = settled;
    return run;
  }

  async _runDownloadAndPrepareUpdate({
    force = false,
    forceFull = false,
    sessionId = 0,
    sessionAbortCtrl = new AbortController(),
    prevSettled = null,
  } = {}) {
    const isSessionActive = () =>
      !this.disposed &&
      sessionId > 0 &&
      this._downloadSessionId === sessionId &&
      !sessionAbortCtrl.signal.aborted;

    const updateSessionInfo = (patch) => {
      if (!isSessionActive()) return false;
      this.updateInfo = { ...this.updateInfo, ...patch };
      return true;
    };

    const sleepAbortable = (ms) =>
      new Promise((resolve) => {
        if (!isSessionActive()) {
          resolve();
          return;
        }
        let sleepTimer = null;
        const onAbort = () => {
          if (sleepTimer) clearTimeout(sleepTimer);
          resolve();
        };
        sessionAbortCtrl.signal.addEventListener("abort", onAbort, { once: true });
        sleepTimer = setTimeout(() => {
          sessionAbortCtrl.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
      });

    if (prevSettled) {
      await prevSettled.catch(() => {});
    }
    if (!isSessionActive()) {
      return { ok: false, cancelled: true };
    }

    if (!this.updateInfo.downloadUrl) {
      await this.checkForUpdates({ silent: false, force, _downloadSessionId: sessionId });
    }
    if (!isSessionActive()) {
      return { ok: false, cancelled: true };
    }
    if (this.updateInfo.killSwitch) {
      throw new Error("远程更新通道已临时暂停（killSwitch）");
    }
    const useHotDelta = Boolean(!forceFull && this.updateInfo.updateMode === "hot" && this.updateInfo.appDeltaUrl);
    const activeUpdateMode = useHotDelta ? "hot" : "full";
    const rawUrl = String((useHotDelta ? this.updateInfo.appDeltaUrl : this.updateInfo.downloadUrl) || "").trim();
    const trustedHostRe = this.getTrustedReleaseHostRegex();
    if (!rawUrl || !trustedHostRe.test(rawUrl)) {
      throw new Error("未获取到直连安装包地址，请在浏览器打开下载页");
    }
    const parsed = new URL(rawUrl);
    const baseName =
      path.basename(parsed.pathname) || `LocalMCP-${this.updateInfo.latestVersion || "latest"}-win-x64-portable.zip`;
    const ext = path.extname(baseName).toLowerCase();
    if (![".exe", ".dmg", ".zip", ".msi"].includes(ext)) {
      throw new Error("当前更新链接为网页地址，请在浏览器打开下载");
    }
    if (process.platform === "darwin") {
      if (process.arch !== "arm64") {
        throw new Error("当前 macOS 架构不支持自动更新，请前往下载页手动获取对应版本");
      }
      if (ext !== ".zip" && ext !== ".dmg") {
        throw new Error("macOS 更新包格式不匹配，已拒绝下载");
      }
    } else if (process.platform === "win32") {
      if (this.mode === "portable" && ext !== ".zip") {
        throw new Error("便携版仅支持 portable ZIP 更新包，已拒绝下载安装版");
      }
    }

    fs.mkdirSync(this.downloadsDir, { recursive: true });
    const destPath = path.join(this.downloadsDir, baseName);
    const partPath = `${destPath}.part`;
    const metaPath = `${destPath}.part.meta.json`;
    const verifiedPath = `${destPath}.verified.json`;

    const readPartMeta = () => {
      try {
        if (!fs.existsSync(metaPath)) return null;
        return JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        return null;
      }
    };
    const writePartMeta = (meta) => {
      try {
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
      } catch {
        // ignore metadata write errors
      }
    };
    const parseContentRangeTotal = (headerVal) => {
      const m = String(headerVal || "").match(/\/(\d+)\s*$/);
      if (!m) return 0;
      const n = Number(m[1]);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    if (fs.existsSync(destPath)) {
      let destSize = 0;
      try {
        destSize = fs.statSync(destPath).size;
      } catch {
        destSize = 0;
      }
      let knownTotal =
        this.updateInfo.updateMode === "full" && Number(this.updateInfo.expectedBytes) > 0
          ? Number(this.updateInfo.expectedBytes)
          : 0;
      if (!knownTotal) {
        const meta = readPartMeta();
        if (meta && meta.url === rawUrl && Number(meta.totalBytes) > 0) {
          knownTotal = Number(meta.totalBytes);
        }
      }
      if (!knownTotal && destSize > 0) {
        knownTotal = await this.fetchContentLengthHead(rawUrl, 3500, sessionAbortCtrl.signal);
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
      }
      if (destSize > 0 && knownTotal > 0 && destSize === knownTotal) {
        if (
          !updateSessionInfo({
            downloading: false,
            verifying: true,
            retrying: false,
            error: "",
          })
        ) {
          return { ok: false, cancelled: true };
        }
        this.emitState();
        const expectedSha = await this.resolveExpectedSha256(
          baseName,
          this.updateInfo,
          sessionAbortCtrl.signal
        );
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
        const actualSha = await this.computeFileSha256(destPath);
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
        if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
          fs.rmSync(destPath, { force: true });
          fs.rmSync(verifiedPath, { force: true });
          fs.rmSync(partPath, { force: true });
          fs.rmSync(metaPath, { force: true });
          if (updateSessionInfo({ verifying: false })) {
            this.emitState();
          }
          throw new Error("未能获取官方 SHA-256 校验摘要，已拒绝复用未校验安装包");
        }
        if (actualSha !== expectedSha) {
          fs.rmSync(destPath, { force: true });
          fs.rmSync(verifiedPath, { force: true });
          fs.rmSync(partPath, { force: true });
          fs.rmSync(metaPath, { force: true });
          if (updateSessionInfo({ verifying: false })) {
            this.emitState();
          }
        } else {
          fs.rmSync(partPath, { force: true });
          fs.rmSync(metaPath, { force: true });
          return await this._finalizePreparedArchive({
            useHotDelta,
            activeUpdateMode,
            ext,
            destPath,
            verifiedPath,
            rawUrl,
            bytes: destSize,
            actualSha,
            knownTotal,
            reused: true,
            sessionAbortCtrl,
            isSessionActive,
            updateSessionInfo,
          });
        }
      }
    }

    if (!isSessionActive()) {
      return { ok: false, cancelled: true };
    }

    const initialMeta = readPartMeta();
    const initialMetaMatches = !initialMeta?.url || initialMeta.url === rawUrl;
    const initialPartSize = initialMetaMatches && fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    const initialTotal =
      (initialMetaMatches ? Number(initialMeta?.totalBytes) : 0) ||
      (this.updateInfo.updateMode === "full" ? Number(this.updateInfo.expectedBytes) || 0 : 0);
    const initialPct =
      initialTotal > 0 && initialPartSize > 0
        ? Math.min(99, Math.floor((initialPartSize / initialTotal) * 100))
        : 0;

    if (
      !updateSessionInfo({
        updateMode: activeUpdateMode,
        expectedBytes: initialTotal,
        downloading: true,
        retrying: false,
        verifying: false,
        downloadProgress: initialPct,
        downloadedBytes: initialPartSize,
        totalBytes: initialTotal,
        error: "",
      })
    ) {
      return { ok: false, cancelled: true };
    }
    this.emitState();

    const retryDelays = Array.isArray(this.downloadRetryDelaysMs)
      ? this.downloadRetryDelaysMs
      : [1000, 2000, 4000, 6000, 8000];
    const stallTimeoutMs = this.downloadStallTimeoutMs || 25000;

    let knownTotal = initialTotal;
    let lastError = null;
    let completed = false;
    let attemptsUsed = 0;

    try {
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        if (!isSessionActive()) {
          return { ok: false, cancelled: true };
        }
        attemptsUsed = attempt + 1;
        let meta = readPartMeta();
        if (meta && meta.url && meta.url !== rawUrl) {
          fs.rmSync(partPath, { force: true });
          fs.rmSync(metaPath, { force: true });
          meta = null;
        }
        let offset = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
        const headers = { "User-Agent": `LocalMCP/${this.appVersion}` };
        if (offset > 0) {
          headers.Range = `bytes=${offset}-`;
          if (meta?.etag) {
            headers["If-Range"] = meta.etag;
          } else if (meta?.lastModified) {
            headers["If-Range"] = meta.lastModified;
          }
        }

        const attemptCtrl = new AbortController();
        const onSessionAbort = () => {
          try {
            attemptCtrl.abort(sessionAbortCtrl.signal.reason || new Error("UPDATE_DOWNLOAD_CANCELLED"));
          } catch {}
        };
        sessionAbortCtrl.signal.addEventListener("abort", onSessionAbort, { once: true });
        if (sessionAbortCtrl.signal.aborted) {
          onSessionAbort();
        }
        let stallTimer = null;
        const resetStallTimer = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            attemptCtrl.abort(new Error(`下载超时（${Math.round(stallTimeoutMs / 1000)}s 无响应）`));
          }, stallTimeoutMs);
        };

        try {
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
          resetStallTimer();
          const res = await this.fetchPublic(rawUrl, {
            redirect: "follow",
            signal: attemptCtrl.signal,
            headers,
          });
          resetStallTimer();
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }

          if (res.status === 416) {
            const remoteTotal = parseContentRangeTotal(res.headers.get("content-range")) || Number(meta?.totalBytes) || 0;
            if (offset > 0 && remoteTotal > 0 && offset === remoteTotal) {
              knownTotal = remoteTotal;
              completed = true;
              break;
            }
            fs.rmSync(partPath, { force: true });
            fs.rmSync(metaPath, { force: true });
            throw new Error("HTTP 416 range mismatch");
          }

          if (res.status !== 200 && res.status !== 206) {
            const err = new Error(`下载失败 (HTTP ${res.status})`);
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
              err.nonRetryable = true;
            }
            throw err;
          }
          if (!res.body) {
            throw new Error("下载失败: 空响应体");
          }

          let writeFlags = "w";
          let received = 0;
          let totalBytes = 0;
          if (res.status === 206 && offset > 0) {
            writeFlags = "a";
            received = offset;
            const crTotal = parseContentRangeTotal(res.headers.get("content-range"));
            const cl = Number(res.headers.get("content-length") || 0);
            totalBytes = crTotal || (cl > 0 ? offset + cl : Number(meta?.totalBytes) || knownTotal || 0);
          } else {
            writeFlags = "w";
            offset = 0;
            received = 0;
            totalBytes = Number(res.headers.get("content-length") || 0);
          }
          if (totalBytes > 0) {
            knownTotal = totalBytes;
          }

          writePartMeta({
            url: rawUrl,
            etag: res.headers.get("etag") || meta?.etag || "",
            lastModified: res.headers.get("last-modified") || meta?.lastModified || "",
            totalBytes: knownTotal,
            updatedAt: new Date().toISOString(),
          });

          const startPct = knownTotal > 0 ? Math.min(99, Math.floor((received / knownTotal) * 100)) : 0;
          if (
            !updateSessionInfo({
              updateMode: activeUpdateMode,
              expectedBytes: knownTotal || this.updateInfo.expectedBytes,
              downloading: true,
              retrying: false,
              downloadProgress: startPct,
              downloadedBytes: received,
              totalBytes: knownTotal,
              error: "",
            })
          ) {
            return { ok: false, cancelled: true };
          }
          this.emitState();

          const ws = fs.createWriteStream(partPath, { flags: writeFlags });
          let lastEmitAt = Date.now();
          let lastPct = startPct;

          const closeStreamSafe = () =>
            new Promise((resolve) => {
              if (ws.closed || ws.destroyed) {
                resolve();
                return;
              }
              let done = false;
              let safetyTimer = null;
              const finish = () => {
                if (done) return;
                done = true;
                if (safetyTimer) clearTimeout(safetyTimer);
                resolve();
              };
              ws.once("close", finish);
              ws.once("error", finish);
              safetyTimer = setTimeout(finish, 2000);
              safetyTimer.unref?.();
              try {
                ws.end();
              } catch {
                finish();
              }
            });

          const waitDrain = () =>
            new Promise((resolve) => {
              if (ws.closed || ws.destroyed || !isSessionActive()) {
                resolve();
                return;
              }
              const onDone = () => {
                ws.removeListener("drain", onDone);
                ws.removeListener("close", onDone);
                ws.removeListener("error", onDone);
                sessionAbortCtrl.signal.removeEventListener("abort", onDone);
                resolve();
              };
              ws.once("drain", onDone);
              ws.once("close", onDone);
              ws.once("error", onDone);
              sessionAbortCtrl.signal.addEventListener("abort", onDone, { once: true });
            });

          await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (err) => {
              if (settled) return;
              settled = true;
              if (err) reject(err);
              else resolve();
            };
            ws.on("error", finish);

            (async () => {
              try {
                for await (const chunk of res.body) {
                  if (!isSessionActive()) break;
                  resetStallTimer();
                  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                  if (!ws.write(buf)) {
                    await waitDrain();
                  }
                  if (!isSessionActive()) break;
                  received += buf.length;
                  const now = Date.now();
                  const pct = knownTotal > 0 ? Math.min(99, Math.floor((received / knownTotal) * 100)) : 0;
                  if (pct !== lastPct || now - lastEmitAt >= 250) {
                    lastPct = pct;
                    lastEmitAt = now;
                    if (
                      updateSessionInfo({
                        updateMode: activeUpdateMode,
                        ...(knownTotal > 0 ? { expectedBytes: knownTotal } : {}),
                        downloading: true,
                        retrying: false,
                        downloadProgress: pct,
                        downloadedBytes: received,
                        totalBytes: knownTotal,
                      })
                    ) {
                      this.emitState();
                    }
                  }
                }
                await closeStreamSafe();
                finish();
              } catch (streamErr) {
                await closeStreamSafe();
                finish(streamErr);
              }
            })();
          });

          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
          if (knownTotal > 0 && received < knownTotal) {
            throw new Error(`连接提前断开 (${received}/${knownTotal} bytes)`);
          }
          completed = true;
          break;
        } catch (err) {
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
          lastError = err;
          if (err?.nonRetryable || attempt >= retryDelays.length) {
            throw err;
          }
          const curBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
          const retryPct = knownTotal > 0 ? Math.min(99, Math.floor((curBytes / knownTotal) * 100)) : 0;
          if (
            !updateSessionInfo({
              downloading: true,
              retrying: true,
              downloadProgress: retryPct,
              downloadedBytes: curBytes,
              totalBytes: knownTotal,
              error: "",
            })
          ) {
            return { ok: false, cancelled: true };
          }
          this.emitState();
          this.writeAppLog(
            "warn",
            `Update download interrupted (attempt ${attempt + 1}/${retryDelays.length + 1}, ${curBytes}/${knownTotal || "?"} bytes): ${err?.message || err}`
          );
          await sleepAbortable(retryDelays[attempt]);
          if (!isSessionActive()) {
            return { ok: false, cancelled: true };
          }
        } finally {
          if (stallTimer) clearTimeout(stallTimer);
          sessionAbortCtrl.signal.removeEventListener("abort", onSessionAbort);
        }
      }

      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      if (!completed) {
        throw lastError || new Error("下载未完成");
      }

      const finalSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      if (knownTotal > 0 && finalSize !== knownTotal) {
        throw new Error(`文件体积校验不匹配 (${finalSize}/${knownTotal} bytes)`);
      }
      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      if (fs.existsSync(destPath)) {
        fs.rmSync(destPath, { force: true });
      }
      fs.renameSync(partPath, destPath);
      fs.rmSync(metaPath, { force: true });

      if (
        !updateSessionInfo({
          downloading: false,
          verifying: true,
          retrying: false,
          downloadProgress: 100,
          downloadedBytes: finalSize,
          totalBytes: finalSize,
          error: "",
        })
      ) {
        return { ok: false, cancelled: true };
      }
      this.emitState();

      const actualSha = await this.computeFileSha256(destPath);
      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      const expectedSha = await this.resolveExpectedSha256(
        baseName,
        this.updateInfo,
        sessionAbortCtrl.signal
      );
      if (!isSessionActive()) {
        return { ok: false, cancelled: true };
      }
      if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
        fs.rmSync(destPath, { force: true });
        fs.rmSync(verifiedPath, { force: true });
        throw new Error("未能获取官方 SHA-256 校验摘要，已拒绝应用未校验安装包");
      }
      if (actualSha !== expectedSha) {
        fs.rmSync(destPath, { force: true });
        fs.rmSync(verifiedPath, { force: true });
        throw new Error(
          `安装包 SHA-256 校验失败 (expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`
        );
      }

      return await this._finalizePreparedArchive({
        useHotDelta,
        activeUpdateMode,
        ext,
        destPath,
        verifiedPath,
        rawUrl,
        bytes: finalSize,
        actualSha,
        knownTotal: finalSize,
        attempts: attemptsUsed,
        sessionAbortCtrl,
        isSessionActive,
        updateSessionInfo,
      });
    } catch (err) {
      if (!isSessionActive()) {
        safeRemoveDirSync(this.macUpdateStageDir);
        return { ok: false, cancelled: true };
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.writeAppLog("error", `Update prepare/verify failed: ${msg}`);
      if (fs.existsSync(verifiedPath)) {
        fs.rmSync(verifiedPath, { force: true });
      }
      safeRemoveDirSync(this.macUpdateStageDir);
      if (
        updateSessionInfo({
          readyToApply: false,
          readySinceAt: "",
          stagedAppBundlePath: "",
          stagedWinDirPath: "",
          stagedExePath: "",
          stagedAppDirPath: "",
          downloading: false,
          verifying: false,
          retrying: false,
          error: `下载或预检失败: ${msg}`,
        })
      ) {
        this.saveCachedUpdateState();
        this.emitState();
      }
      throw err;
    }
  }

  appendBoundedLog(filePath, text, maxBytes = 5 * 1024 * 1024) {
    try {
      const incoming = Buffer.byteLength(text, "utf8");
      if (fs.existsSync(filePath)) {
        const size = fs.statSync(filePath).size;
        if (size + incoming > maxBytes) {
          const backupPath = `${filePath}.1`;
          try {
            fs.rmSync(backupPath, { force: true });
          } catch {}
          try {
            fs.renameSync(filePath, backupPath);
          } catch {
            fs.writeFileSync(filePath, "", "utf8");
          }
        }
      }
      fs.appendFileSync(filePath, text, "utf8");
    } catch {}
  }

  writeAppLog(level, message) {
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${message}\n`;
    this.appendBoundedLog(this.mainLogPath, line);
  }

  resolveNodeBinary() {
    const startupCfgPath = path.join(this.artifactDir, "startup-config.json");
    try {
      if (fs.existsSync(startupCfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(startupCfgPath, "utf8"));
        if (cfg.NodePath && fs.existsSync(cfg.NodePath)) {
          return cfg.NodePath;
        }
      }
    } catch {}

    const candidates =
      process.platform === "win32"
        ? [
            path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
            process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, "node.exe") : "",
            process.env.FNM_MULTISHELL_PATH ? path.join(process.env.FNM_MULTISHELL_PATH, "node.exe") : "",
            process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin", "node.exe") : "",
          ]
        : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

    for (const item of candidates) {
      if (item && fs.existsSync(item)) return item;
    }
    return process.platform === "win32" ? "node.exe" : "node";
  }

  resolveSshBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `ssh${ext}`) : "",
      path.join(this.rootDir, "bin", `ssh${ext}`),
      process.platform === "win32" ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "ssh.exe" : "ssh";
  }

  resolveCloudflaredBinary() {
    const ext = process.platform === "win32" ? ".exe" : "";
    const candidates = [
      this.binDir ? path.join(this.binDir, `cloudflared${ext}`) : "",
      path.join(this.rootDir, "bin", `cloudflared${ext}`),
      path.join(this.rootDir, ".bin", `cloudflared${ext}`),
      process.platform === "darwin" ? "/opt/homebrew/bin/cloudflared" : "",
      process.platform === "darwin" ? "/usr/local/bin/cloudflared" : "",
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    return process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  }

  readInitialSeedFromDotEnv() {
    try {
      if (!fs.existsSync(this.baseEnvPath)) return {};
      return dotenv.parse(fs.readFileSync(this.baseEnvPath, "utf8"));
    } catch {
      return {};
    }
  }

  detectSystemDrives() {
    const found = [];
    if (process.platform === "win32") {
      for (let code = 67; code <= 90; code += 1) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(drive)) found.push(drive);
        } catch {}
      }
    } else if (process.platform === "darwin") {
      found.push("/");
      try {
        if (fs.existsSync("/Volumes")) {
          for (const entry of fs.readdirSync("/Volumes", { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")) {
              found.push(path.join("/Volumes", entry.name));
            }
          }
        }
      } catch {}
    } else {
      found.push(os.homedir());
      for (const mountParent of ["/mnt", "/media"]) {
        try {
          if (fs.existsSync(mountParent)) {
            for (const entry of fs.readdirSync(mountParent, { withFileTypes: true })) {
              if (entry.isDirectory() && !entry.name.startsWith(".")) {
                found.push(path.join(mountParent, entry.name));
              }
            }
          }
        } catch {}
      }
    }
    return found.length > 0 ? Array.from(new Set(found)) : [os.homedir()];
  }

  loadSettings() {
    const seed = this.readInitialSeedFromDotEnv();
    const seedRoots = String(seed.LOCAL_CONTROL_ROOTS || "")
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter((s) => s && fs.existsSync(s));
    const detectedDrives = this.detectSystemDrives();
    const defaultManualRoots = seedRoots.length > 0 ? seedRoots : [os.homedir()];

    let seedCfHost = "";
    try {
      if (seed.PUBLIC_MCP_URL) seedCfHost = new URL(seed.PUBLIC_MCP_URL).host;
    } catch {}

    const suggestedCfPrefix = this.getDefaultCfAuthPrefix();
    this._suggestedCfPrefix = suggestedCfPrefix;

    const defaults = {
      connectionMode: seed.CONNECTION_MODE === "local" ? "local" : "tunnel",
      primarySkillDir: seed.PRIMARY_SKILL_DIR || "",
      guideSourceMode: "auto",
      guideSourceFile: "",
      theme: "auto",
      language: "auto",
      defaultShell: normalizeDefaultShell(seed.DEFAULT_SHELL || "auto"),
      liteUiMode: "auto",
      tunnelProvider: "auto",
      preferredLocalPort: null,
      deviceName: String(seed.MCP_SERVER_NAME || "").trim(),
      cfAuthHostname: seedCfHost,
      cfAuthPrefix: suggestedCfPrefix,
      cfAuthZoneName: "",
      cfAuthZoneId: "",
      cfAuthTunnelName: "mcp-local-control",
      frpServerAddr: "",
      frpServerPort: 7000,
      frpAuthToken: "",
      frpUser: "",
      frpProtocol: "tcp",
      frpTlsEnable: false,
      frpProxyType: "http",
      frpRemotePort: "",
      frpCustomDomain: "",
      frpSubdomain: "",
      frpPublicUrl: "",
      tailscaleEnabled: false,
      tailscaleHostname: "",
      tailscaleAuthKey: "",
      tailscaleLastFqdn: "",
      autoConnect: false,
      autoUpdate: true,
      updatePolicy: DEFAULT_UPDATE_POLICY,
      notifyAgentOnUpdate: true,
      autoScanDrives: true,
      autoInjectMesh: true,
      enabledSkillPacks: [],
      disabledSkills: [],
      pinnedSkills: [],
      disabledSessionEngines: [],
      launchAtStartup: false,
      silentStartup: false,
      lightweightModeOnClose: true,
      rotateKeyEachSession: false,
      persistedSecretKey: seed.SECRET_KEY?.trim() || this.generateShortSecret(),
      launchCount: 0,
      everConnected: false,
      totalToolCalls: 0,
      communityPromptDismissed: false,
      communityPromptSnoozeUntil: 0,
      communityPromptSnoozedLaunch: 0,
      communityPromptSnoozedCalls: 0,
      onboardingDismissed: false,
      copySecurityAcked: false,
      trayLightweightNotified: false,
      windowMaximized: false,
      windowBounds: null,
      permissions: {
        ALLOW_WRITES: seed.ALLOW_WRITES !== undefined ? seed.ALLOW_WRITES === "1" : true,
        ALLOW_SHELL: seed.ALLOW_SHELL !== undefined ? seed.ALLOW_SHELL === "1" : true,
        ALLOW_SCREENSHOT: seed.ALLOW_SCREENSHOT !== undefined ? seed.ALLOW_SCREENSHOT === "1" : true,
        ALLOW_OPEN: seed.ALLOW_OPEN !== undefined ? seed.ALLOW_OPEN === "1" : true,
        ALLOW_GUI: seed.ALLOW_GUI !== undefined ? seed.ALLOW_GUI === "1" : true,
        ALLOW_APPLESCRIPT:
          seed.ALLOW_APPLESCRIPT !== undefined
            ? seed.ALLOW_APPLESCRIPT === "1"
            : process.platform === "darwin",
        ALLOW_AGENTS: seed.ALLOW_AGENTS !== undefined ? seed.ALLOW_AGENTS === "1" : true,
      },
      manualAllowedRoots: defaultManualRoots,
      allowedRoots: Array.from(new Set([...detectedDrives, ...seedRoots])),
    };

    const parseSettingsFile = (filePath) => {
      if (!filePath || !fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid settings object");
      }
      return parsed;
    };

    let saved = null;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      saved = parseSettingsFile(this.settingsPath);
    } catch {
      try {
        if (fs.existsSync(this.settingsPath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          fs.copyFileSync(this.settingsPath, `${this.settingsPath}.corrupt-${stamp}`);
        }
      } catch {}
      try {
        saved = parseSettingsFile(bakPath);
        if (saved) {
          fs.writeFileSync(this.settingsPath, JSON.stringify(saved, null, 2), "utf8");
        }
      } catch {
        saved = null;
      }
    }

    try {
      if (saved) {
        const autoScanDrives = saved.autoScanDrives !== undefined ? Boolean(saved.autoScanDrives) : true;
        const savedValidRoots =
          Array.isArray(saved.allowedRoots) && saved.allowedRoots.length > 0
            ? saved.allowedRoots.filter((p) => p && fs.existsSync(p))
            : [];
        const savedManualRoots =
          Array.isArray(saved.manualAllowedRoots) && saved.manualAllowedRoots.length > 0
            ? saved.manualAllowedRoots.filter((p) => p && fs.existsSync(p))
            : savedValidRoots.filter((p) => !detectedDrives.includes(p));
        const manualAllowedRoots = savedManualRoots.length > 0 ? savedManualRoots : defaultManualRoots;
        const effectiveRoots = !autoScanDrives && Array.isArray(saved.allowedRoots) ? savedValidRoots : autoScanDrives
          ? Array.from(new Set([...detectedDrives, ...savedValidRoots]))
          : savedValidRoots.length > 0
          ? savedValidRoots
          : manualAllowedRoots;

        const loadedPolicy = normalizeUpdatePolicy(saved.updatePolicy, saved.autoUpdate);
        return {
          ...defaults,
          ...saved,
          defaultShell: normalizeDefaultShell(saved.defaultShell),
          liteUiMode: normalizeLiteUiMode(saved.liteUiMode),
          windowMaximized: Boolean(saved.windowMaximized),
          windowBounds: normalizeWindowBounds(saved.windowBounds),
          preferredLocalPort: normalizePreferredLocalPort(saved.preferredLocalPort),
          autoConnect: Boolean(saved.autoConnect),
          updatePolicy: loadedPolicy,
          autoUpdate: isAutoUpdateEnabledForPolicy(loadedPolicy),
          notifyAgentOnUpdate: saved.notifyAgentOnUpdate !== false,
          autoScanDrives,
          autoInjectMesh: saved.autoInjectMesh !== false,
          enabledSkillPacks: Array.isArray(saved.enabledSkillPacks)
            ? Array.from(new Set(saved.enabledSkillPacks.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          disabledSkills: Array.isArray(saved.disabledSkills)
            ? Array.from(new Set(saved.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
            : [],
          pinnedSkills: Array.isArray(saved.pinnedSkills)
            ? Array.from(new Set(saved.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))).slice(0, 10)
            : [],
          disabledSessionEngines: Array.isArray(saved.disabledSessionEngines)
            ? Array.from(new Set(saved.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
            : [],
          manualAllowedRoots,
          permissions: {
            ...defaults.permissions,
            ...(saved.permissions && typeof saved.permissions === "object" ? saved.permissions : {}),
          },
          allowedRoots: effectiveRoots,
        };
      }
    } catch (err) {
      this.writeAppLog("error", `loadSettings normalization failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return defaults;
  }

  generateShortSecret() {
    return crypto.randomUUID();
  }

  readCachedDeviceIdSync() {
    try {
      const p = path.join(this.artifactDir, "device-id.json");
      if (!fs.existsSync(p)) return "";
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      return String(parsed?.deviceId || "").trim();
    } catch {
      return "";
    }
  }

  getDefaultTsfunnelHostname() {
    const devId = this._deviceId || this.readCachedDeviceIdSync();
    return buildDefaultTsfunnelHostname({ deviceId: devId, hostname: os.hostname() });
  }

  getEffectiveTsfunnelHostname() {
    const fallback = this.getDefaultTsfunnelHostname();
    const custom = String(this.settings?.tailscaleHostname || "").trim();
    return custom ? sanitizeHostnameLabel(custom, fallback) : fallback;
  }

  getTsfunnelEnv() {
    return this.tsfunnelBinOverride
      ? { ...process.env, LOCAL_MCP_TSFUNNEL_BIN: this.tsfunnelBinOverride }
      : process.env;
  }

  getTailscaleFunnelStatus() {
    const tsStatus = getTsfunnelStatus({
      binDir: this.binDir,
      dataDir: this.dataDir,
      homedir: this.homedir,
      stateDir: this.tsfunnelStateDir,
      env: this.getTsfunnelEnv(),
    });
    const fqdn = String(this.tailscaleState?.fqdn || this.settings?.tailscaleLastFqdn || "").trim();
    return {
      installed: Boolean(tsStatus.installed),
      binarySource: tsStatus.source || "",
      binaryPath: tsStatus.path || "",
      managedPath: tsStatus.managedPath || "",
      managedInstalled: Boolean(tsStatus.managedInstalled),
      sizeBytes: tsStatus.sizeBytes || 0,
      enabled: Boolean(this.settings?.tailscaleEnabled),
      authorized: Boolean(tsStatus.stateExists || this.settings?.tailscaleLastFqdn),
      stateExists: Boolean(tsStatus.stateExists),
      stateDir: tsStatus.stateDir,
      hostname: this.getEffectiveTsfunnelHostname(),
      defaultHostname: this.getDefaultTsfunnelHostname(),
      fqdn,
      publicOrigin: fqdn ? `https://${fqdn}` : "",
      tailscaleIPs: Array.isArray(this.tailscaleState?.tailscaleIPs)
        ? [...this.tailscaleState.tailscaleIPs]
        : [],
      downloading: Boolean(this.tailscaleDownloadState?.downloading),
      downloadProgress: Number(this.tailscaleDownloadState?.progress) || 0,
      downloadedBytes: Number(this.tailscaleDownloadState?.downloadedBytes) || 0,
      totalBytes: Number(this.tailscaleDownloadState?.totalBytes) || 0,
      downloadStage: this.tailscaleDownloadState?.stage || "",
      downloadMessage: this.tailscaleDownloadState?.message || "",
      downloadError: this.tailscaleDownloadState?.error || "",
      step: this.tailscaleState?.step || "idle",
      authUrl: this.tailscaleState?.authUrl || "",
      httpsAdminUrl: TSFUNNEL_ADMIN_URLS.dns,
      funnelAdminUrl: TSFUNNEL_ADMIN_URLS.funnel,
      machinesAdminUrl: TSFUNNEL_ADMIN_URLS.machines,
      errorCode: this.tailscaleState?.errorCode || "",
      errorMessage: this.tailscaleState?.errorMessage || "",
      probeAttempt: Number(this.tailscaleState?.probeAttempt) || 0,
      lastProbeAt: this.tailscaleState?.lastProbeAt || "",
      guidanceActive: Boolean(this.tailscaleState?.guidanceActive),
      coldStartNote: Boolean(this.tailscaleState?.coldStartNote),
    };
  }

  isTailscaleFunnelAutoReady() {
    const status = this.getTailscaleFunnelStatus();
    return Boolean(
      this.settings?.tailscaleEnabled &&
        status.installed &&
        (status.stateExists || String(this.settings?.tailscaleAuthKey || process.env.TS_AUTHKEY || "").trim())
    );
  }

  getDefaultDeviceName() {
    const rawHost = String(os.hostname() || "")
      .trim()
      .replace(/\.local$/i, "");
    const fallback = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
    return rawHost ? `LocalMCP (${rawHost})` : `LocalMCP (${fallback})`;
  }

  getDefaultCfAuthPrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  suggestCloudflarePrefix(opts = {}) {
    return generateTunnelSubdomainPrefix(opts);
  }

  readSettingsDiskStat() {
    try {
      if (!this.settingsPath || !fs.existsSync(this.settingsPath)) return { mtimeMs: 0, size: 0 };
      const st = fs.statSync(this.settingsPath);
      return { mtimeMs: st.mtimeMs || 0, size: st.size || 0 };
    } catch {
      return { mtimeMs: 0, size: 0 };
    }
  }

  syncSettingsFromDiskIfChanged({ emit = true } = {}) {
    const diskStat = this.readSettingsDiskStat();
    if (
      !diskStat.mtimeMs ||
      (diskStat.mtimeMs === this.settingsDiskMtimeMs && diskStat.size === this.settingsDiskSize)
    ) {
      return false;
    }
    let diskObj = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return false;
      }
      diskObj = parsed;
    } catch (err) {
      this.writeAppLog("warn", `syncSettingsFromDiskIfChanged failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }

    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
    const has = (k) => Object.prototype.hasOwnProperty.call(diskObj, k);
    const next = { ...this.settings };

    if (
      has("connectionMode") &&
      ["local", "tunnel"].includes(diskObj.connectionMode) &&
      ["stopped", "idle", "error"].includes(this.phase)
    ) {
      next.connectionMode = diskObj.connectionMode;
    }
    for (const key of [
      "tunnelProvider",
      "deviceName",
      "language",
      "theme",
      "primarySkillDir",
      "guideSourceMode",
      "guideSourceFile",
      "cfAuthPrefix",
      "cfAuthZoneName",
      "cfAuthZoneId",
      "cfAuthTunnelName",
      "frpServerAddr",
      "frpAuthToken",
      "frpUser",
      "frpCustomDomain",
      "frpSubdomain",
      "tailscaleHostname",
      "tailscaleAuthKey",
      "tailscaleLastFqdn",
    ]) {
      if (has(key) && diskObj[key] !== undefined && diskObj[key] !== null) {
        next[key] = String(diskObj[key]).trim();
      }
    }
    if (has("cfAuthZoneName") && diskObj.cfAuthZoneName !== undefined && diskObj.cfAuthZoneName !== null) {
      next.cfAuthZoneName = normalizeCfAuthZoneName(diskObj.cfAuthZoneName);
    }
    if (has("cfAuthHostname") && diskObj.cfAuthHostname !== undefined && diskObj.cfAuthHostname !== null) {
      const norm = normalizeCfAuthHostname(diskObj.cfAuthHostname);
      next.cfAuthHostname = norm.ok
        ? norm.hostname
        : String(diskObj.cfAuthHostname)
            .trim()
            .replace(/^https?:\/\//i, "")
            .replace(/\/.*$/, "")
            .toLowerCase();
    }
    if (has("frpServerPort")) {
      const port = Number(diskObj.frpServerPort);
      next.frpServerPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7000;
    }
    if (has("preferredLocalPort")) {
      next.preferredLocalPort = normalizePreferredLocalPort(diskObj.preferredLocalPort);
    }
    if (has("frpProtocol")) {
      const proto = String(diskObj.frpProtocol || "").trim().toLowerCase();
      if (["tcp", "kcp", "quic", "websocket"].includes(proto)) {
        next.frpProtocol = proto;
      }
    }
    if (has("frpTlsEnable")) {
      next.frpTlsEnable = Boolean(diskObj.frpTlsEnable);
    }
    if (has("frpProxyType")) {
      const pType = String(diskObj.frpProxyType || "").trim().toLowerCase();
      if (["http", "https", "tcp"].includes(pType)) {
        next.frpProxyType = pType;
      }
    }
    if (has("frpRemotePort")) {
      next.frpRemotePort =
        diskObj.frpRemotePort === undefined || diskObj.frpRemotePort === null
          ? ""
          : String(diskObj.frpRemotePort).trim();
    }
    if (has("frpPublicUrl")) {
      const rawUrl = String(diskObj.frpPublicUrl ?? "").trim();
      if (!rawUrl) {
        next.frpPublicUrl = "";
      } else {
        try {
          next.frpPublicUrl = normalizePublicOrigin(rawUrl);
        } catch {
          next.frpPublicUrl = rawUrl;
        }
      }
    }
    if (has("liteUiMode")) {
      next.liteUiMode = normalizeLiteUiMode(diskObj.liteUiMode);
    }
    if (has("defaultShell")) {
      next.defaultShell = normalizeDefaultShell(diskObj.defaultShell);
    }
    for (const boolKey of [
      "tailscaleEnabled",
      "autoConnect",
      "autoUpdate",
      "notifyAgentOnUpdate",
      "autoScanDrives",
      "autoInjectMesh",
      "launchAtStartup",
      "silentStartup",
      "lightweightModeOnClose",
      "rotateKeyEachSession",
      "communityPromptDismissed",
      "onboardingDismissed",
      "copySecurityAcked",
      "trayLightweightNotified",
      "windowMaximized",
    ]) {
      if (has(boolKey)) {
        next[boolKey] = Boolean(diskObj[boolKey]);
      }
    }
    if (has("updatePolicy") || has("autoUpdate")) {
      const syncedPolicy = normalizeUpdatePolicy(
        has("updatePolicy") ? diskObj.updatePolicy : next.updatePolicy,
        has("autoUpdate") ? diskObj.autoUpdate : next.autoUpdate
      );
      next.updatePolicy = syncedPolicy;
      next.autoUpdate = isAutoUpdateEnabledForPolicy(syncedPolicy);
    }
    if (has("windowBounds")) {
      next.windowBounds = normalizeWindowBounds(diskObj.windowBounds);
    }
    if (has("persistedSecretKey")) {
      const key = String(diskObj.persistedSecretKey || "").trim();
      if (key.length >= 8 && !/\s/.test(key)) {
        next.persistedSecretKey = key;
      }
    }
    if (has("permissions") && diskObj.permissions && typeof diskObj.permissions === "object") {
      const sanitizedPerms = { ...next.permissions };
      for (const permKey of [
        "ALLOW_WRITES",
        "ALLOW_SHELL",
        "ALLOW_SCREENSHOT",
        "ALLOW_OPEN",
        "ALLOW_GUI",
        "ALLOW_APPLESCRIPT",
        "ALLOW_AGENTS",
      ]) {
        if (Object.prototype.hasOwnProperty.call(diskObj.permissions, permKey)) {
          sanitizedPerms[permKey] = Boolean(diskObj.permissions[permKey]);
        }
      }
      next.permissions = sanitizedPerms;
    }
    if (has("allowedRoots") && Array.isArray(diskObj.allowedRoots)) {
      next.allowedRoots = Array.from(
        new Set(diskObj.allowedRoots.map((p) => String(p || "").trim()).filter((p) => p && fs.existsSync(p)))
      );
    }
    if (has("manualAllowedRoots") && Array.isArray(diskObj.manualAllowedRoots)) {
      const validManual = Array.from(
        new Set(diskObj.manualAllowedRoots.map((p) => String(p || "").trim()).filter((p) => p && fs.existsSync(p)))
      );
      if (validManual.length > 0) next.manualAllowedRoots = validManual;
    }
    if (has("disabledSkills") && Array.isArray(diskObj.disabledSkills)) {
      next.disabledSkills = Array.from(
        new Set(diskObj.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean))
      );
    }
    if (has("pinnedSkills") && Array.isArray(diskObj.pinnedSkills)) {
      next.pinnedSkills = Array.from(
        new Set(diskObj.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))
      ).slice(0, 10);
    }
    if (has("disabledSessionEngines") && Array.isArray(diskObj.disabledSessionEngines)) {
      next.disabledSessionEngines = Array.from(
        new Set(diskObj.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean))
      );
    }
    if (has("enabledSkillPacks") && Array.isArray(diskObj.enabledSkillPacks)) {
      next.enabledSkillPacks = Array.from(
        new Set(diskObj.enabledSkillPacks.map((s) => String(s || "").trim()).filter(Boolean))
      );
    }

    const prevSecret = this.settings.persistedSecretKey;
    const prevDefaultShell = this.settings.defaultShell;
    const prevLanguage = this.settings.language;
    if (JSON.stringify(next) === JSON.stringify(this.settings)) {
      return false;
    }
    this.settings = next;
    if (
      prevSecret !== next.persistedSecretKey &&
      this.phase === "connected" &&
      this.sessionPort &&
      !next.rotateKeyEachSession
    ) {
      this.sessionSecret = next.persistedSecretKey;
      void this._triggerActiveBackendReload();
    } else if (
      (prevDefaultShell !== next.defaultShell || prevLanguage !== next.language) &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      void this._triggerActiveBackendReload();
    }
    if (emit) {
      this.emitState();
    }
    return true;
  }

  saveSettings(partial = {}) {
    this.syncSettingsFromDiskIfChanged({ emit: false });
    if (partial.connectionMode !== undefined && (!["local", "tunnel"].includes(partial.connectionMode) || !["stopped", "idle", "error"].includes(this.phase))) throw new Error("请先停止服务");
    const nextPerms = partial.permissions
      ? { ...this.settings.permissions, ...partial.permissions }
      : this.settings.permissions;

    let nextRoots = this.settings.allowedRoots;
    if (Array.isArray(partial.allowedRoots)) {
      const valid = Array.from(
        new Set(
          partial.allowedRoots
            .map((r) => String(r || "").trim())
            .filter((r) => r && fs.existsSync(r))
        )
      );

      nextRoots = valid;
    }

    let nextSecret = this.settings.persistedSecretKey;
    if (partial.customSecretKey !== undefined) {
      const cleaned = String(partial.customSecretKey || "").trim();
      if (cleaned.length < 8 || /\s/.test(cleaned)) {
        throw new Error("自定义密钥需至少 8 位且不能包含空格");
      }
      nextSecret = cleaned;
    }
    if (partial.randomizeSecretKey) {
      nextSecret = this.generateShortSecret();
    }

    const rest = { ...partial };
    if (partial.primarySkillDir && /[\r\n]/.test(partial.primarySkillDir)) throw Error("目录路径含换行符");
    delete rest.customSecretKey;
    delete rest.randomizeSecretKey;
    delete rest.randomizeCfAuthPrefix;
    if (partial.randomizeCfAuthPrefix && rest.cfAuthPrefix === undefined) {
      const currentPrefix = String(this.settings.cfAuthPrefix || "").trim().toLowerCase();
      let nextPrefix = this.getDefaultCfAuthPrefix();
      for (let i = 0; i < 3 && nextPrefix === currentPrefix; i += 1) {
        nextPrefix = this.getDefaultCfAuthPrefix();
      }
      this._suggestedCfPrefix = nextPrefix;
      rest.cfAuthPrefix = nextPrefix;
    }
    if (rest.deviceName !== undefined) {
      rest.deviceName = String(rest.deviceName || "").trim();
    }
    if (rest.language !== undefined) {
      const cleanLang = String(rest.language || "auto").trim().toLowerCase();
      rest.language = ["auto", "zh", "en", "ja"].includes(cleanLang) ? cleanLang : "auto";
    }
    if (rest.defaultShell !== undefined) {
      rest.defaultShell = normalizeDefaultShell(rest.defaultShell);
    }
    if (rest.liteUiMode !== undefined) {
      rest.liteUiMode = normalizeLiteUiMode(rest.liteUiMode);
    }
    if (rest.windowMaximized !== undefined) {
      rest.windowMaximized = Boolean(rest.windowMaximized);
    }
    if (rest.windowBounds !== undefined) {
      rest.windowBounds = normalizeWindowBounds(rest.windowBounds);
    }
    const languageChanged = rest.language !== undefined && rest.language !== this.settings.language;
    Object.assign(rest, reconcileCfAuthSettingsPatch(this.settings, rest));

    if (rest.disabledSkills !== undefined) {
      rest.disabledSkills = Array.isArray(rest.disabledSkills)
        ? Array.from(new Set(rest.disabledSkills.map((s) => String(s || "").trim()).filter(Boolean)))
        : [];
    }

    if (rest.pinnedSkills !== undefined) {
      rest.pinnedSkills = Array.isArray(rest.pinnedSkills)
        ? Array.from(new Set(rest.pinnedSkills.map((s) => String(s || "").trim()).filter(Boolean))).slice(0, 10)
        : [];
    }

    if (rest.disabledSessionEngines !== undefined) {
      rest.disabledSessionEngines = Array.isArray(rest.disabledSessionEngines)
        ? Array.from(new Set(rest.disabledSessionEngines.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)))
        : [];
    }

    if (rest.preferredLocalPort !== undefined) {
      rest.preferredLocalPort = normalizePreferredLocalPort(rest.preferredLocalPort);
    }
    if (rest.updatePolicy !== undefined || rest.policy !== undefined) {
      const nextPolicy = normalizeUpdatePolicy(rest.updatePolicy ?? rest.policy);
      rest.updatePolicy = nextPolicy;
      rest.autoUpdate = isAutoUpdateEnabledForPolicy(nextPolicy);
      delete rest.policy;
    } else if (rest.autoUpdate !== undefined) {
      const nextAuto = Boolean(rest.autoUpdate);
      rest.autoUpdate = nextAuto;
      rest.updatePolicy = nextAuto ? "auto_hot_notify_restart" : "notify_only";
    }
    if (rest.notifyAgentOnUpdate !== undefined) {
      rest.notifyAgentOnUpdate = Boolean(rest.notifyAgentOnUpdate);
    }
    if (rest.tailscaleEnabled !== undefined) {
      rest.tailscaleEnabled = Boolean(rest.tailscaleEnabled);
    }
    if (rest.tailscaleHostname !== undefined) {
      const cleanTsHost = String(rest.tailscaleHostname || "").trim();
      rest.tailscaleHostname = cleanTsHost ? sanitizeHostnameLabel(cleanTsHost, "") : "";
    }
    if (rest.tailscaleAuthKey !== undefined) {
      rest.tailscaleAuthKey = String(rest.tailscaleAuthKey || "").trim();
    }
    if (rest.tailscaleLastFqdn !== undefined) {
      rest.tailscaleLastFqdn = String(rest.tailscaleLastFqdn || "").trim();
    }

    const prevPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    const prevAutoUpdate = this.settings.autoUpdate !== false;
    const prevNotifyAgent = this.settings.notifyAgentOnUpdate !== false;
    this.settings = {
      ...this.settings,
      ...rest,
      persistedSecretKey: nextSecret || this.generateShortSecret(),
      permissions: nextPerms,
      allowedRoots: nextRoots,
    };
    this.writeSettingsAtomic(this.settings);
    const nextPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);
    const nextAutoUpdate = this.settings.autoUpdate !== false;
    const nextNotifyAgent = this.settings.notifyAgentOnUpdate !== false;
    if (prevPolicy !== nextPolicy || prevAutoUpdate !== nextAutoUpdate || prevNotifyAgent !== nextNotifyAgent) {
      this.saveCachedUpdateState();
      if (prevAutoUpdate !== nextAutoUpdate) {
        this.emit("auto-update-changed", nextAutoUpdate);
      }
      if (prevPolicy !== nextPolicy) {
        this.emit("update-policy-changed", nextPolicy);
      }
    }

    if (
      (partial.customSecretKey !== undefined || partial.randomizeSecretKey) &&
      this.phase === "connected" &&
      this.sessionPort
    ) {
      this.sessionSecret = this.settings.persistedSecretKey;
      void this._triggerActiveBackendReload();
    } else if (
      (partial.deviceName !== undefined ||
        partial.language !== undefined ||
        partial.defaultShell !== undefined ||
        partial.disabledSessionEngines !== undefined ||
        partial.guideSourceMode !== undefined ||
        partial.guideSourceFile !== undefined) &&
      this.phase === "connected" &&
      this.sessionPort &&
      this.sessionSecret
    ) {
      void this._triggerActiveBackendReload();
    }

    if (languageChanged) {
      void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    }

    return this.settings;
  }

  writeSettingsAtomic(data) {
    const serialized = JSON.stringify(data, null, 2);
    const tmpPath = `${this.settingsPath}.tmp`;
    const bakPath = `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        const prev = fs.readFileSync(this.settingsPath, "utf8");
        JSON.parse(prev);
        fs.writeFileSync(bakPath, prev, "utf8");
      }
    } catch {}
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, this.settingsPath);
    const diskStat = this.readSettingsDiskStat();
    this.settingsDiskMtimeMs = diskStat.mtimeMs;
    this.settingsDiskSize = diskStat.size;
  }

  resetSettingsToDefaults() {
    const bakPath = this.settingsBackupPath || `${this.settingsPath}.bak`;
    try {
      if (fs.existsSync(this.settingsPath)) {
        fs.copyFileSync(this.settingsPath, bakPath);
      }
    } catch {}
    try {
      fs.rmSync(this.settingsPath, { force: true });
    } catch {}
    this.settings = this.loadSettings();
    this.writeSettingsAtomic(this.settings);
    this.emitState();
    return this.getSnapshot();
  }

  _measurePathBytes(targetPath) {
    try {
      const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st) return 0;
      if (st.isSymbolicLink()) return 0;
      if (st.isFile()) return st.size || 0;
      if (st.isDirectory()) {
        let total = 0;
        for (const entry of fs.readdirSync(targetPath)) {
          total += this._measurePathBytes(path.join(targetPath, entry));
        }
        return total;
      }
    } catch {}
    return 0;
  }

  _cleanupRuntimeArtifacts({ preserveActiveHotDir = true } = {}) {
    let freedBytes = 0;
    const normKey = (p) => {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };

    const downloadsDir = path.join(this.artifactDir, "downloads");
    if (fs.existsSync(downloadsDir)) {
      for (const entry of fs.readdirSync(downloadsDir)) {
        const full = path.join(downloadsDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          fs.rmSync(full, { recursive: true, force: true });
          freedBytes += bytes;
        } catch {}
      }
    }

    const oauthClientsPath = path.join(this.artifactDir, "oauth-clients.json");
    if (fs.existsSync(oauthClientsPath)) {
      const bytes = this._measurePathBytes(oauthClientsPath);
      try {
        fs.rmSync(oauthClientsPath, { force: true });
        freedBytes += bytes;
      } catch {}
    }

    const activeLogFiles = new Set(
      [this.mainLogPath, this.serverLogPath, this.tunnelLogPath].map((p) => normKey(p))
    );
    if (fs.existsSync(this.logDir)) {
      for (const entry of fs.readdirSync(this.logDir)) {
        const full = path.join(this.logDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (activeLogFiles.has(normKey(full))) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    this._cachedAuditCalls = 0;
    const auditActionsPath = path.join(this.auditDir, "actions.jsonl");
    if (fs.existsSync(this.auditDir)) {
      for (const entry of fs.readdirSync(this.auditDir)) {
        const full = path.join(this.auditDir, entry);
        const bytes = this._measurePathBytes(full);
        try {
          if (normKey(full) === normKey(auditActionsPath)) {
            fs.writeFileSync(full, "", "utf8");
          } else {
            fs.rmSync(full, { recursive: true, force: true });
          }
          freedBytes += bytes;
        } catch {
          try {
            fs.writeFileSync(full, "", "utf8");
            freedBytes += bytes;
          } catch {}
        }
      }
    }

    const hotLegacyDir = path.join(this.artifactDir, "hot-update");
    if (fs.existsSync(hotLegacyDir)) {
      const bytes = this._measurePathBytes(hotLegacyDir);
      const res = cleanupLegacyHotUpdateArtifacts(this.dataDir);
      if (res.cleaned) {
        freedBytes += bytes;
      }
    }

    return { freedBytes };
  }

  async cleanCachesAndInjections({ disableAutoInject = true, homedir = os.homedir(), preserveActiveHotDir = true } = {}) {
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    if (disableAutoInject) {
      this.saveSettings({
        autoInjectMesh: false,
        enabledSkillPacks: [],
        meshDir: "",
      });
    }
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir });
    if (disableAutoInject) {
      await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
      await this.notifyActiveBackendReload().catch(() => {});
      this.emitState();
    }
    return {
      ok: true,
      removedSkills: skillCleanup.removedCount,
      removedPaths: skillCleanup.removedPaths,
      freedBytes,
    };
  }

  async factoryReset({ clearGuide = false, homedir = os.homedir() } = {}) {
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    cleanupAllManagedSkillsEverywhere(this.settings.primarySkillDir || this.settings.meshDir, homedir);
    this._cleanupRuntimeArtifacts({ preserveActiveHotDir: true });

    for (const filePath of [
      this.sessionEnvPath,
      this.settingsPath,
      this.settingsBackupPath,
      `${this.settingsPath}.tmp`,
      this.baseEnvPath,
    ]) {
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
      } catch {}
    }

    try {
      if (fs.existsSync(this.artifactDir)) {
        for (const entry of fs.readdirSync(this.artifactDir)) {
          if (entry.startsWith("desktop-settings.json.corrupt-")) {
            fs.rmSync(path.join(this.artifactDir, entry), { force: true });
          }
        }
      }
    } catch {}

    if (clearGuide) {
      try {
        if (fs.existsSync(this.guidePath)) {
          fs.rmSync(this.guidePath, { force: true });
        }
      } catch {}
    }

    this.settings = this.loadSettings();
    this.settings.persistedSecretKey = this.generateShortSecret();
    this.writeSettingsAtomic(this.settings);
    await this.notifyActiveBackendReload().catch(() => {});
    await this.discoverLocalTools({ autoSync: false, homedir }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async prepareUninstall({ purgeAllData = false, homedir = os.homedir() } = {}) {
    if (this.mode === "dev") {
      throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
    }
    if (purgeAllData) {
      const safeData = validateSafeDataDir(this.dataDir, { homedir });
      if (!safeData.ok) {
        throw new Error(`数据目录未通过安全校验，已拦截清除操作 (${safeData.reason})。`);
      }
    }
    this.cancelCloudflareAuth();
    if (this.phase !== "idle" || this.backendChild || this.tunnelChild) {
      await this.stopSession();
    }
    const { cleanupAllManagedSkillsEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const skillCleanup = cleanupAllManagedSkillsEverywhere(
      this.settings.primarySkillDir || this.settings.meshDir,
      homedir
    );
    try {
      if (fs.existsSync(this.sessionEnvPath)) {
        fs.rmSync(this.sessionEnvPath, { force: true });
      }
    } catch {}
    const { freedBytes } = this._cleanupRuntimeArtifacts({ preserveActiveHotDir: false });
    return {
      ok: true,
      mode: this.mode,
      dataDir: this.dataDir,
      purgeAllData: Boolean(purgeAllData),
      removedSkills: skillCleanup.removedCount,
      freedBytes,
    };
  }

  isSessionLocalMode() {
    return this.settings.connectionMode === "local" || Boolean(this.sessionForcedLocal);
  }

  getConnectorUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.isSessionLocalMode()) return this.publicOrigin + "/mcp";
    const key = masked ? "••••••••" : this.sessionSecret;
    return `${this.publicOrigin}/mcp?secret-key=${key}`;
  }

  getWebUiUrl({ masked = false } = {}) {
    if (this.phase !== "connected" || !this.publicOrigin || !this.sessionSecret) {
      return "";
    }
    if (this.isSessionLocalMode()) return `${this.publicOrigin}/remote/chat`;
    const key = masked ? "••••••••" : encodeURIComponent(this.sessionSecret);
    return `${this.publicOrigin}/remote/chat#k=${key}`;
  }

  computeTrayLevel() {
    if (this.phase === "connected") {
      return (this.tunnelWatchdogConsecutiveFailures || 0) >= 2 ? "partial" : "healthy";
    }
    if (this.phase === "connecting" || this.phase === "disconnecting") return "partial";
    if (this.phase === "error") return "error";
    return "stopped";
  }

  countAuditToolCalls() {
    if (typeof this._cachedAuditCalls === "number") {
      return this._cachedAuditCalls;
    }
    let count = 0;
    for (const name of ["actions.jsonl.1", "actions.jsonl"]) {
      const p = path.join(this.auditDir, name);
      try {
        if (!fs.existsSync(p)) continue;
        const buf = fs.readFileSync(p);
        for (let i = 0; i < buf.length; i += 1) {
          if (buf[i] === 10) count += 1;
        }
      } catch {}
    }
    this._cachedAuditCalls = count;
    return count;
  }

  getCommunityPromptState(now = Date.now()) {
    const totalToolCalls = Number(this.settings.totalToolCalls) || 0;
    const launchCount = Number(this.settings.launchCount) || 0;
    const everConnected = Boolean(this.settings.everConnected);
    const dismissed = Boolean(this.settings.communityPromptDismissed);
    const snoozeUntil = Number(this.settings.communityPromptSnoozeUntil) || 0;
    const snoozedCalls = Number(this.settings.communityPromptSnoozedCalls) || 0;

    let highestMilestone = 0;
    for (const m of COMMUNITY_PROMPT_MILESTONES) {
      if (totalToolCalls >= m) highestMilestone = m;
    }

    let shouldShow = false;
    if (!dismissed && highestMilestone > 0) {
      const crossedNewMilestone = snoozedCalls < highestMilestone;
      shouldShow = crossedNewMilestone || now >= snoozeUntil;
    }
    return {
      shouldShow,
      totalToolCalls,
      launchCount,
      everConnected,
      dismissed,
      snoozeUntil,
      milestone: highestMilestone,
      qqGroup: COMMUNITY_QQ_GROUP,
    };
  }

  respondCommunityPrompt(action, now = Date.now()) {
    if (action === "dismiss") {
      this.saveSettings({ communityPromptDismissed: true });
    } else if (action === "snooze") {
      this.saveSettings({
        communityPromptSnoozeUntil: now + COMMUNITY_PROMPT_SNOOZE_MS,
        communityPromptSnoozedLaunch: Number(this.settings.launchCount) || 0,
        communityPromptSnoozedCalls: Number(this.settings.totalToolCalls) || 0,
      });
    } else {
      throw new Error(`Unsupported community prompt action: ${action}`);
    }
    this.emitState();
    return this.getSnapshot();
  }

  getSnapshot() {
    const unified = buildUnifiedUpdateState({
      raw: this.updateInfo,
      currentVersion: this.appVersion,
      uiLanguage: this.settings?.language || "auto",
      settings: this.settings,
      artifactDir: this.artifactDir,
      dataDir: this.dataDir,
    });
    return {
      platform: process.platform,
      arch: process.arch,
      mode: this.mode,
      dataDir: this.dataDir,
      instanceId: this.instanceId,
      isIsolatedInstance: this.isIsolatedInstance,
      deviceId: this._deviceId || "",
      effectiveLocalMode: this.isSessionLocalMode(),
      tunnelConflict: this.tunnelConflictNotice || null,
      phase: this.phase,
      phaseDetail: this.phaseDetail,
      errorMessage: this.errorMessage,
      trayLevel: this.computeTrayLevel(),
      connectedAt: this.connectedAt,
      sessionPort: this.sessionPort,
      publicOrigin: this.publicOrigin,
      activeProvider: this.activeProvider || "",
      connectorUrl: this.getConnectorUrl({ masked: false }),
      connectorUrlMasked: this.getConnectorUrl({ masked: true }),
      webUiUrl: this.getWebUiUrl({ masked: false }),
      webUiUrlMasked: this.getWebUiUrl({ masked: true }),
      hasConnectorUrl: Boolean(this.phase === "connected" && this.publicOrigin && this.sessionSecret),
      permissions: { ...this.settings.permissions },
      allowedRoots: [...this.settings.allowedRoots],
      detectedDrives: this.detectSystemDrives(),
      updateState: unified.state,
      updatePolicy: unified.policy,
      notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
      lastNotifiedVersion: unified.lastNotifiedVersion,
      activeTaskCount: unified.activeTaskCount,
      justUpdated: unified.justUpdated,
      updateInfo: {
        ...this.updateInfo,
        ...unified.updateInfo,
        baseVersion: this.readBundledBaseVersion(),
        needsFullInstaller: Boolean(
          this.isBundled &&
            this.mode !== "dev" &&
            (!this.hasBundledCuaDriver() || (this.mode === "installed" && isLegacyProgramFilesInstall()))
        ),
      },
      communityPrompt: this.getCommunityPromptState(),
      performance: this.getPerformanceInfo(),
      tunnelWatchdog: {
        active: Boolean(this.tunnelWatchdogTimer || this.tunnelWatchdogInFlight),
        consecutiveFailures: this.tunnelWatchdogConsecutiveFailures || 0,
        maxStrikes: this.getTunnelWatchdogPolicy().fastRetryDelaysMs.length + 1,
        lastCheckAt: this.tunnelWatchdogLastCheckAt ? new Date(this.tunnelWatchdogLastCheckAt).toISOString() : "",
        lastReason: this.tunnelWatchdogLastReason || "",
        lastResult: this.tunnelWatchdogLastResult || "",
      },
      reconnectState:
        this.reconnectAttempt > 0
          ? {
              attempt: this.reconnectAttempt,
              maxAttempts: (this.reconnectDelaysMs || []).length || 6,
              waitSec: this.reconnectWaitSec || 0,
            }
          : null,
      settings: {
        connectionMode: this.settings.connectionMode,
        primarySkillDir: this.settings.primarySkillDir,
        guideSourceMode: this.settings.guideSourceMode || "auto",
        guideSourceFile: this.settings.guideSourceFile || "",
        theme: this.settings.theme,
        language: this.settings.language || "auto",
        defaultShell: normalizeDefaultShell(this.settings.defaultShell),
        liteUiMode: normalizeLiteUiMode(this.settings.liteUiMode),
        tunnelProvider: this.settings.tunnelProvider || "auto",
        preferredLocalPort: normalizePreferredLocalPort(this.settings.preferredLocalPort),
        deviceName: this.settings.deviceName || "",
        defaultDeviceName: this.getDefaultDeviceName(),
        cfAuthAuthorized: this.hasCloudflareCert(),
        cfAuthHostname: this.settings.cfAuthHostname || "",
        cfAuthPrefix: deriveCfAuthPrefix(
          this.settings,
          this._suggestedCfPrefix || this.getDefaultCfAuthPrefix()
        ),
        defaultCfAuthPrefix: this._suggestedCfPrefix || this.getDefaultCfAuthPrefix(),
        cfAuthPrefixMaxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
        cfAuthZoneName: normalizeCfAuthZoneName(this.settings.cfAuthZoneName),
        cfAuthLoginUrl: this.cfAuthLoginUrl || "",
        frpServerAddr: this.settings.frpServerAddr || "",
        frpServerPort: Number(this.settings.frpServerPort) || 7000,
        frpAuthToken: this.settings.frpAuthToken || "",
        frpUser: this.settings.frpUser || "",
        frpProtocol: this.settings.frpProtocol || "tcp",
        frpTlsEnable: Boolean(this.settings.frpTlsEnable),
        frpProxyType: this.settings.frpProxyType || "http",
        frpRemotePort: this.settings.frpRemotePort ? String(this.settings.frpRemotePort) : "",
        frpCustomDomain: this.settings.frpCustomDomain || "",
        frpSubdomain: this.settings.frpSubdomain || "",
        frpPublicUrl: this.settings.frpPublicUrl || "",
        frpConfigured: isFrpConfigReady(this.settings),
        frpBinaryReady: Boolean(resolveFrpcBinary({ binDir: this.binDir, dataDir: this.dataDir })),
        tailscaleEnabled: Boolean(this.settings.tailscaleEnabled),
        tailscaleHostname: this.settings.tailscaleHostname || "",
        tailscaleAuthKey: this.settings.tailscaleAuthKey || "",
        tailscaleDefaultHostname: this.getDefaultTsfunnelHostname(),
        tailscaleLastFqdn: this.settings.tailscaleLastFqdn || "",
        autoConnect: Boolean(this.settings.autoConnect),
        autoUpdate: unified.autoUpdate,
        updatePolicy: unified.policy,
        notifyAgentOnUpdate: unified.notifyAgentOnUpdate,
        lastNotifiedVersion: unified.lastNotifiedVersion,
        autoScanDrives: Boolean(this.settings.autoScanDrives),
        autoInjectMesh: this.settings.autoInjectMesh !== false,
        disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
        pinnedSkills: Array.isArray(this.settings.pinnedSkills) ? [...this.settings.pinnedSkills] : [],
        launchAtStartup: Boolean(this.settings.launchAtStartup),
        silentStartup: Boolean(this.settings.silentStartup),
        lightweightModeOnClose: this.settings.lightweightModeOnClose !== false,
        rotateKeyEachSession: Boolean(this.settings.rotateKeyEachSession),
        onboardingDismissed: Boolean(this.settings.onboardingDismissed),
        copySecurityAcked: Boolean(this.settings.copySecurityAcked),
        trayLightweightNotified: Boolean(this.settings.trayLightweightNotified),
        customSecretKey: this.settings.persistedSecretKey || "",
      },
      tailscaleFunnel: this.getTailscaleFunnelStatus(),
    };
  }

  emitState() {
    if (!this.disposed) {
      this.emit("state", this.getSnapshot());
    }
  }

  async initialize() {
    if (!this._uiCopyMod) {
      this._uiCopyMod = await this.importAppModule("src", "ui", "copy.js").catch(() => null);
    }
    try {
      const devMod = await this.importAppModule("src", "core", "device-id.js");
      const devRes = devMod?.resolveOrCreateDeviceId?.({
        artifactDir: this.artifactDir,
        instanceId: this.instanceId,
      });
      if (devRes?.deviceId) {
        this._deviceId = String(devRes.deviceId).trim();
      }
    } catch {}
    const nextLaunchCount = (Number(this.settings.launchCount) || 0) + 1;
    this.saveSettings({
      launchCount: nextLaunchCount,
      totalToolCalls: Math.max(Number(this.settings.totalToolCalls) || 0, this.countAuditToolCalls()),
    });
    this.emitState();
    if (this.hasCloudflareCert() && !this.settings.cfAuthZoneName) {
      void this.resolveCloudflareZoneInfo().catch(() => {});
    }
    void this.discoverLocalTools({ autoSync: true }).catch(() => {});
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
    }
    this.agentDiscoveryTimer = setInterval(() => {
      if (!this.disposed) {
        void this.discoverLocalTools({ autoSync: true }).catch(() => {});
      }
    }, 15 * 60 * 1000);
    this.agentDiscoveryTimer.unref?.();
  }

  async isPortBindable(port, host = "127.0.0.1") {
    return await inspectPortConflict({
      port,
      host,
      coordDir: this.coordDir,
      selfPid: process.pid,
      selfDataDir: this.dataDir,
      extraPidFiles: [path.join(this.homedir, ".local-mcp", "cli.pid.json")],
    });
  }

  async pickFreePort({ min = STICKY_PORT_MIN, max = STICKY_PORT_MAX, excludePort = null } = {}) {
    const res = await pickAvailablePort({
      preferredPort: null,
      excludePorts: excludePort ? [excludePort] : [],
      min,
      max,
      host: "127.0.0.1",
      coordDir: this.coordDir,
      selfPid: process.pid,
      selfDataDir: this.dataDir,
      extraPidFiles: [path.join(this.homedir, ".local-mcp", "cli.pid.json")],
    });
    return res.port;
  }

  async resolveStickyLocalPort() {
    const previousPort = normalizePreferredLocalPort(this.settings.preferredLocalPort);
    if (previousPort) {
      const probe = await this.isPortBindable(previousPort, "127.0.0.1");
      if (probe.ok) {
        return previousPort;
      }
      const nextPort = await this.pickFreePort({ excludePort: previousPort });
      this.saveSettings({ preferredLocalPort: nextPort });
      if (probe.code === "EADDRINUSE" || probe.code === "EACCES") {
        const ownerTag =
          probe.ownerKind === "localmcp-instance"
            ? `active LocalMCP instance (pid=${probe.ownerInfo?.pid || "?"}, mode=${probe.ownerInfo?.mode || "?"})`
            : "external process";
        this.writeAppLog(
          "warn",
          `Preferred local port ${previousPort} occupied by ${ownerTag} (${probe.code}); switched to ${nextPort}`
        );
        this.emit("local-port-changed", {
          previousPort,
          nextPort,
          reason: probe.code,
          ownerKind: probe.ownerKind || "external",
          ownerInfo: probe.ownerInfo || null,
        });
      }
      return nextPort;
    }

    const initialPort = await this.pickFreePort();
    this.saveSettings({ preferredLocalPort: initialPort });
    return initialPort;
  }

  writeSessionEnvFile(port, secret, options = {}) {
    const p = this.settings.permissions;
    const effectiveLocal = this.isSessionLocalMode();
    const tunnelMode = String(
      options.tunnelMode ||
        (effectiveLocal
          ? "local"
          : this.activeProvider ||
            (this.settings.tunnelProvider && this.settings.tunnelProvider !== "auto"
              ? this.settings.tunnelProvider
              : "cloudflare_quick"))
    ).trim();
    const frpProxyType = String(this.settings.frpProxyType || "http").trim().toLowerCase() || "http";
    const publicMcpUrl = String(
      options.publicMcpUrl ??
        (!effectiveLocal && this.publicOrigin ? `${this.publicOrigin}/mcp` : "")
    ).trim();
    const lines = [
      `PORT=${port}`,
      "HOST=127.0.0.1",
      "MCP_PATH=/mcp",
      "CONNECTION_MODE=" + (effectiveLocal ? "local" : this.settings.connectionMode),
      ...(this.instanceId ? [`LOCALMCP_INSTANCE_ID=${this.instanceId}`] : []),
      `PRIMARY_SKILL_DIR=${JSON.stringify(this.settings.primarySkillDir || "")}`,
      `DISABLED_SKILLS=${JSON.stringify((this.settings.disabledSkills || []).join(","))}`,
      `PINNED_SKILLS=${JSON.stringify((this.settings.pinnedSkills || []).join(","))}`,
      `DISABLED_SESSION_ENGINES=${JSON.stringify((this.settings.disabledSessionEngines || []).join(","))}`,
      `TUNNEL_MODE=${tunnelMode}`,
      `FRP_PROXY_TYPE=${frpProxyType}`,
      `PUBLIC_MCP_URL=${publicMcpUrl}`,
      `SECRET_KEY=${secret}`,
      `MCP_SERVER_NAME=${String(this.settings.deviceName || "").trim()}`,
      `UI_LANGUAGE=${String(this.settings.language || "auto").trim()}`,
      `DEFAULT_SHELL=${normalizeDefaultShell(this.settings.defaultShell)}`,
      `GUIDE_SOURCE_MODE=${String(this.settings.guideSourceMode || "auto").trim()}`,
      `GUIDE_SOURCE_FILE=${JSON.stringify(this.settings.guideSourceFile || "")}`,
      `LOCAL_CONTROL_ROOTS=${this.settings.allowedRoots.join(path.delimiter)}`,
      `ALLOW_WRITES=${p.ALLOW_WRITES ? "1" : "0"}`,
      `ALLOW_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_UNSAFE_SHELL=${p.ALLOW_SHELL ? "1" : "0"}`,
      `ALLOW_SCREENSHOT=${p.ALLOW_SCREENSHOT ? "1" : "0"}`,
      `ALLOW_OPEN=${p.ALLOW_OPEN ? "1" : "0"}`,
      `ALLOW_GUI=${p.ALLOW_GUI ? "1" : "0"}`,
      `ALLOW_APPLESCRIPT=${p.ALLOW_APPLESCRIPT ? "1" : "0"}`,
      `ALLOW_AGENTS=${p.ALLOW_AGENTS !== false ? "1" : "0"}`,
      ...(this.binDir ? [`LOCAL_MCP_BIN_DIR=${this.binDir}`] : []),
      "",
    ];
    fs.writeFileSync(this.sessionEnvPath, lines.join(os.EOL), "utf8");
  }

  async startSession(options = {}) {
    if (this.phase === "connecting" || this.phase === "connected") {
      return this.getSnapshot();
    }
    this.syncSettingsFromDiskIfChanged({ emit: false });

    if (options.permissions || options.allowedRoots) {
      this.saveSettings({
        permissions: options.permissions,
        allowedRoots: options.allowedRoots,
      });
    } else if (this.settings.autoScanDrives) {
      const drives = this.detectSystemDrives();
      const merged = Array.from(new Set([...drives, ...this.settings.allowedRoots]));
      if (merged.length !== this.settings.allowedRoots.length) {
        this.saveSettings({ allowedRoots: merged });
      }
    }

    this.stopTunnelWatchdog();
    this.reconnectAttempt = 0;
    this.reconnectWaitSec = 0;
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.generation += 1;
    const gen = this.generation;
    this.phase = "connecting";
    this.phaseDetail = "正在启动本地 MCP 服务";
    this.errorMessage = "";
    this.publicOrigin = "";
    this.connectedAt = null;
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.emitState();

    try {
      let port = await this.resolveStickyLocalPort();
      const secret = this.settings.rotateKeyEachSession
        ? this.generateShortSecret()
        : this.settings.persistedSecretKey && this.settings.persistedSecretKey.length >= 8
        ? this.settings.persistedSecretKey
        : this.generateShortSecret();

      this.sessionPort = port;
      this.sessionSecret = secret;
      this.writeSessionEnvFile(port, secret);

      await fsp.writeFile(this.serverLogPath, "", "utf8").catch(() => {});
      await fsp.writeFile(this.tunnelLogPath, "", "utf8").catch(() => {});

      for (let bindTry = 0; bindTry < 4; bindTry += 1) {
        try {
          await this.spawnBackend(gen, port);
          break;
        } catch (bindErr) {
          const errMsg = String(bindErr?.message || "");
          if (!/EADDRINUSE/i.test(errMsg) || bindTry === 3 || this.generation !== gen || this.disposed) {
            throw bindErr;
          }
          const conflict = await inspectPortConflict({
            port,
            host: "127.0.0.1",
            coordDir: this.coordDir,
            selfPid: process.pid,
            selfDataDir: this.dataDir,
          }).catch(() => ({ ownerKind: "external", ownerInfo: null }));
          const nextPort = await this.pickFreePort({ excludePort: port });
          this.saveSettings({ preferredLocalPort: nextPort });
          this.emit("local-port-changed", {
            previousPort: port,
            nextPort,
            reason: "EADDRINUSE",
            ownerKind: conflict?.ownerKind || "external",
            ownerInfo: conflict?.ownerInfo || null,
          });
          port = nextPort;
          this.sessionPort = port;
          this.writeSessionEnvFile(port, secret);
        }
      }
      if (this.generation !== gen) return this.getSnapshot();
      registerActiveInstancePort({
        coordDir: this.coordDir,
        instanceKey: this.dataDir,
        pid: process.pid,
        backendPid: this.backendChild?.pid || 0,
        mode: "desktop",
        instanceId: this.instanceId,
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
      });
      this.ensureBackendSse(port, secret);

      const provider = this.settings.tunnelProvider || "auto";
      this.activeProvider = "";
      this.phaseDetail = provider === "auto" ? "智能路由 · 正在探测最优通道" : "正在建立临时隧道";
      this.emitState();

      const origin = this.settings.connectionMode === "local"
        ? "http://127.0.0.1:" + port
        : await this.connectAndVerifyTunnel(provider, gen, port, secret);
      if (this.generation !== gen) return this.getSnapshot();

      this.publicOrigin = origin;
      this.writeSessionEnvFile(port, secret, {
        tunnelMode: this.isSessionLocalMode() ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.isSessionLocalMode() || !origin ? "" : `${origin}/mcp`,
      });
      registerActiveInstancePort({
        coordDir: this.coordDir,
        instanceKey: this.dataDir,
        pid: process.pid,
        backendPid: this.backendChild?.pid || 0,
        mode: "desktop",
        instanceId: this.instanceId,
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
        publicOrigin: this.isSessionLocalMode() ? "" : origin,
        provider: this.isSessionLocalMode() ? "local" : this.activeProvider || "",
      });
      await this.notifyBackendReload(port, secret);
      this.phase = "connected";
      this.phaseDetail = "";
      this.connectedAt = new Date().toISOString();
      if (this.activeProvider === "tailscale_funnel") {
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "ready",
          authUrl: "",
          errorCode: "",
          errorMessage: "",
          guidanceActive: false,
        };
      } else {
        this.resetTailscaleStateForUi();
      }
      if (!this.settings.everConnected) {
        this.saveSettings({ everConnected: true });
      }
      this.ensureBackendSse(port, secret);
      if (!this.isSessionLocalMode()) {
        this.startTunnelWatchdog(gen);
      }
      this.writeAppLog("info", `Session ready on ${origin} (${this.activeProvider})`);
      this.emitState();
      return this.getSnapshot();
    } catch (err) {
      if (this.generation === gen) {
        await this.cleanupChildrenOnly();
        this.resetTailscaleStateForUi();
        if (err?.canceled) {
          this.phase = "idle";
          this.phaseDetail = "";
          this.errorMessage = "";
          this.emitState();
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.phase = "error";
          this.phaseDetail = "";
          this.errorMessage = msg;
          this.writeAppLog("error", `Session start failed: ${msg}`);
          this.emitState();
        }
      }
      return this.getSnapshot();
    }
  }

  async stopSession() {
    if (
      this.phase === "idle" &&
      !this.backendChild &&
      !this.tunnelChild &&
      (!this.trackedTunnelChildren || this.trackedTunnelChildren.size === 0)
    ) {
      return this.getSnapshot();
    }
    this.stopTunnelWatchdog();
    this.generation += 1;
    this.phase = "disconnecting";
    this.phaseDetail = "正在关闭隧道与本地服务";
    this.emitState();

    await this.cleanupChildrenOnly();

    this.phase = "idle";
    this.phaseDetail = "";
    this.errorMessage = "";
    this.connectedAt = null;
    this.publicOrigin = "";
    this.activeProvider = "";
    this.tunnelConflictNotice = null;
    this.sessionForcedLocal = false;
    this.sessionPort = null;
    this.sessionSecret = "";
    this.tunnelWatchdogLastCheckAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.resetTailscaleStateForUi();
    this.writeAppLog("info", "Quick tunnel session stopped");
    this.emitState();
    return this.getSnapshot();
  }

  _registerTunnelChild(child) {
    if (!child) return child;
    if (!this.trackedTunnelChildren) {
      this.trackedTunnelChildren = new Set();
    }
    this.trackedTunnelChildren.add(child);
    this.tunnelChild = child;
    child.once("exit", () => {
      this.trackedTunnelChildren?.delete(child);
    });
    return child;
  }

  async _terminateChildInstance(child) {
    if (!child) return;
    this.trackedTunnelChildren?.delete(child);
    if (this.tunnelChild === child) {
      this.tunnelChild = null;
    }
    if (this.backendChild === child) {
      this.backendChild = null;
    }
    const alive = child.pid && child.exitCode == null && child.signalCode == null;
    if (!alive) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await this.killProcessTree(child.pid).catch(() => {});
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
  }

  async reapStaleConfigProcesses(configFilePath) {
    const cleanPath = String(configFilePath || "").trim();
    if (!cleanPath) return 0;
    const resolved = path.resolve(cleanPath);
    const excludePids = new Set(
      [process.pid, this.backendChild?.pid, this.cfAuthChild?.pid].filter((p) => Number.isFinite(p))
    );
    const pidsToKill = [];

    if (process.platform === "win32") {
      try {
        const psBin = path.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe"
        );
        const psScript = [
          "$cfg = $env:__LMCP_REAP_CFG",
          "if (-not $cfg) { exit 0 }",
          "$cfgSlash = $cfg.Replace('\\', '/')",
          "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {",
          "  $_.CommandLine -and $_.Name -match '^(cloudflared|frpc|localmcp-tsfunnel|node|electron)(\\.exe)?$' -and (",
          "    $_.CommandLine.IndexOf($cfg, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or",
          "    $_.CommandLine.IndexOf($cfgSlash, [StringComparison]::OrdinalIgnoreCase) -ge 0",
          "  )",
          "} | ForEach-Object { Write-Output $_.ProcessId }",
        ].join("\n");
        const { stdout } = await execFileAsync(
          psBin,
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
          {
            env: { ...process.env, __LMCP_REAP_CFG: resolved },
            timeout: 5000,
            windowsHide: true,
          }
        );
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const pid = Number.parseInt(line.trim(), 10);
          if (Number.isFinite(pid) && pid > 0 && !excludePids.has(pid)) {
            pidsToKill.push(pid);
          }
        }
      } catch {}
    } else {
      try {
        const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,args="], {
          timeout: 4000,
          windowsHide: true,
        });
        for (const rawLine of String(stdout || "").split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || !line.includes(resolved)) continue;
          const m = line.match(/^(\d+)\s+(.+)$/);
          if (!m) continue;
          const pid = Number.parseInt(m[1], 10);
          const cmd = m[2];
          if (
            Number.isFinite(pid) &&
            pid > 0 &&
            !excludePids.has(pid) &&
            /\b(cloudflared|frpc|localmcp-tsfunnel|node|electron)\b/i.test(cmd)
          ) {
            pidsToKill.push(pid);
          }
        }
      } catch {}
    }

    for (const pid of pidsToKill) {
      this.writeAppLog("warn", `Reaping stale orphan tunnel process pid=${pid} matching ${path.basename(resolved)}`);
      await this.killProcessTree(pid).catch(() => {});
    }
    return pidsToKill.length;
  }

  async cleanupChildrenOnly() {
    this.stopTunnelWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.reconnectWaitSec = 0;
    this.stopBackendSse();
    this._wakeTailscaleRecheckWaiters();
    this.cancelCloudflareAuth({ silent: true });
    const backend = this.backendChild;
    this.backendChild = null;
    await Promise.all([
      this.killTunnelOnly(),
      this._terminateChildInstance(backend),
    ]);
    unregisterActiveInstancePort({
      coordDir: this.coordDir,
      instanceKey: this.dataDir,
      pid: process.pid,
    });
  }

  async notifyBackendReload(port, secret) {
    if (!port || !secret) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": secret },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  _triggerActiveBackendReload() {
    if (this.phase !== "connected" || !this.sessionPort || !this.sessionSecret) {
      return Promise.resolve(false);
    }
    const port = this.sessionPort;
    const secret = this.sessionSecret;
    this.writeSessionEnvFile(port, secret);
    const p = this.notifyBackendReload(port, secret)
      .then((ok) => {
        if (!this.disposed && this.phase === "connected" && this.sessionPort === port && this.sessionSecret === secret) {
          this.ensureBackendSse(port, secret);
        }
        return ok;
      })
      .finally(() => {
        if (this._pendingReloadPromise === p) {
          this._pendingReloadPromise = null;
        }
      });
    this._pendingReloadPromise = p;
    return p;
  }

  async waitForPendingReload() {
    if (this._pendingReloadPromise) {
      await this._pendingReloadPromise.catch(() => {});
    }
  }

  async spawnBackend(gen, port) {
    if (this.disposed || this.generation !== gen) {
      throw new Error("本地 MCP 服务启动已取消");
    }
    if (this.publicOrigin && this.sessionSecret) {
      this.writeSessionEnvFile(port, this.sessionSecret, {
        tunnelMode: this.isSessionLocalMode() ? "local" : this.activeProvider || "cloudflare_quick",
        publicMcpUrl: this.isSessionLocalMode() ? "" : `${this.publicOrigin}/mcp`,
      });
    }
    const useElectronAsNode =
      Boolean(process.versions.electron) && (this.isBundled || !fs.existsSync(this.nodeBinary));
    const bin = useElectronAsNode ? process.execPath : this.nodeBinary;
    const env = {
      ...process.env,
      DOTENV_CONFIG_PATH: this.sessionEnvPath,
      MCP_GUIDE_FILE: this.guidePath,
      PORT: String(port),
      HOST: "127.0.0.1",
      MCP_PATH: "/mcp",
      CONNECTION_MODE: this.isSessionLocalMode() ? "local" : this.settings.connectionMode,
      ...(this.instanceId ? { LOCALMCP_INSTANCE_ID: this.instanceId } : {}),
      FRP_PROXY_TYPE: String(this.settings.frpProxyType || "http").trim().toLowerCase() || "http",
      PRIMARY_SKILL_DIR: this.settings.primarySkillDir || "",
      DISABLED_SKILLS: (this.settings.disabledSkills || []).join(","),
      PINNED_SKILLS: (this.settings.pinnedSkills || []).join(","),
      DISABLED_SESSION_ENGINES: (this.settings.disabledSessionEngines || []).join(","),
      SECRET_KEY: this.sessionSecret,
      MCP_SERVER_NAME: String(this.settings.deviceName || "").trim(),
      UI_LANGUAGE: String(this.settings.language || "auto").trim(),
      DEFAULT_SHELL: normalizeDefaultShell(this.settings.defaultShell),
      LOCAL_CONTROL_ROOTS: this.settings.allowedRoots.join(path.delimiter),
      ALLOW_WRITES: this.settings.permissions.ALLOW_WRITES ? "1" : "0",
      ALLOW_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_UNSAFE_SHELL: this.settings.permissions.ALLOW_SHELL ? "1" : "0",
      ALLOW_SCREENSHOT: this.settings.permissions.ALLOW_SCREENSHOT ? "1" : "0",
      ALLOW_OPEN: this.settings.permissions.ALLOW_OPEN ? "1" : "0",
      ALLOW_GUI: this.settings.permissions.ALLOW_GUI ? "1" : "0",
      ALLOW_APPLESCRIPT: this.settings.permissions.ALLOW_APPLESCRIPT ? "1" : "0",
      ALLOW_AGENTS: this.settings.permissions.ALLOW_AGENTS !== false ? "1" : "0",
      FORCE_COLOR: "0",
    };
    if (useElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = "1";
    }

    const serverArgs = ["--optimize-for-size", "--max-old-space-size=192", path.join(this.rootDir, "src", "server.js")];
    const child = spawn(bin, serverArgs, {
      cwd: this.dataDir,
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.backendChild = child;
    this.pipeChildLogs("backend", gen, child, this.serverLogPath);
    child.on("message", (msg) => {
      void this.handleBackendIpcMessage(child, msg);
    });

    child.once("exit", (code) => {
      if (this.generation !== gen || this.backendHotSwapping) return;
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (this.phase === "connected") {
        this.phase = "error";
        this.errorMessage = `本地 MCP 服务意外退出 (code=${code ?? 0})`;
        void this.cleanupChildrenOnly();
        this.emitState();
      }
    });

    const ready = await this.waitForHttpReady(`http://127.0.0.1:${port}/health`, 15000, gen, child);
    if (!ready || this.disposed || this.generation !== gen) {
      const earlyExit =
        child.exitCode !== null || child.signalCode !== null
          ? `exit=${child.exitCode ?? child.signalCode}`
          : "";
      if (this.backendChild === child) {
        this.backendChild = null;
      }
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        await this.killProcessTree(child.pid).catch(() => {});
        if (child.exitCode == null && child.signalCode == null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
      }
      if (this.disposed || this.generation !== gen) {
        throw new Error("本地 MCP 服务启动已取消");
      }
      if (earlyExit) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const tailLine = readLastNonEmptyLogLine(this.serverLogPath);
      const baseMsg = earlyExit ? `本地 MCP 服务启动前已退出 (${earlyExit})` : "本地 MCP 服务启动超时";
      throw new Error(tailLine ? `${baseMsg}: ${tailLine}` : baseMsg);
    }
  }

  async handleBackendIpcMessage(child, msg) {
    if (!msg || msg.type !== "mcp-supervisor-req" || !msg.requestId) return;
    const reply = (ok, payload) => {
      try {
        if (child.connected) {
          child.send({
            type: "mcp-supervisor-res",
            requestId: msg.requestId,
            ok,
            ...(ok ? { result: payload } : { error: payload }),
          });
        }
      } catch {}
    };

    try {
      this.syncSettingsFromDiskIfChanged({ emit: false });
      if (msg.mcpRuntime?.loadedCodeHash) {
        this.backendLoadedCodeHash = String(msg.mcpRuntime.loadedCodeHash);
      }

      const rawAction = String(msg.action || "status").trim().toLowerCase();
      const action = ["status", "check", "apply", "reload", "configure"].includes(rawAction)
        ? rawAction
        : "status";
      const hasAutoUpdateArg = typeof msg.autoUpdate === "boolean";
      const hasPolicyArg = typeof msg.policy === "string" && msg.policy.trim().length > 0;
      const hasNotifyArg = typeof msg.notifyAgentOnUpdate === "boolean";
      const langPref = String(msg.uiLanguage || this.settings.language || "auto");
      const liveHotSwapSupported = Boolean(this.isBundled && this.mode !== "dev");

      let configured = false;
      if (hasAutoUpdateArg || hasPolicyArg || hasNotifyArg) {
        const settingsPatch = {};
        if (hasPolicyArg) {
          settingsPatch.updatePolicy = normalizeUpdatePolicy(msg.policy);
        } else if (hasAutoUpdateArg) {
          settingsPatch.autoUpdate = Boolean(msg.autoUpdate);
        }
        if (hasNotifyArg) {
          settingsPatch.notifyAgentOnUpdate = Boolean(msg.notifyAgentOnUpdate);
        }
        this.saveSettings(settingsPatch);
        configured = true;
        this.emitState();
      }

      const currentPolicy = normalizeUpdatePolicy(this.settings.updatePolicy, this.settings.autoUpdate);

      if (action === "configure") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: true,
          configured: true,
          state: upgradeInfo.state,
          policy: upgradeInfo.policy,
          autoUpdate: upgradeInfo.autoUpdate,
          notifyAgentOnUpdate: upgradeInfo.notifyAgentOnUpdate,
          lastNotifiedVersion: upgradeInfo.lastNotifiedVersion,
          activeTaskCount: upgradeInfo.activeTaskCount,
          justUpdated: upgradeInfo.justUpdated,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: `已持久化桌面更新策略：policy=${upgradeInfo.policy}, notifyAgentOnUpdate=${upgradeInfo.notifyAgentOnUpdate}。`,
        });
        return;
      }

      if (action === "status") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: true,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (action === "reload") {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        const tunnelPreserved = this.phase === "connected";
        reply(true, {
          ok: true,
          reloading: true,
          mode: "desktop-ipc-reload",
          version: this.appVersion,
          port: this.sessionPort,
          tunnelPreserved,
          connectorUrlUnchanged: true,
          swapDelayMs: 200,
          state: upgradeInfo.state,
          policy: upgradeInfo.policy,
          autoUpdate: upgradeInfo.autoUpdate,
          notifyAgentOnUpdate: upgradeInfo.notifyAgentOnUpdate,
          skillsRefreshed: true,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: `正在原地平滑重载 MCP 后端子进程（端口 ${this.sessionPort || "local"} 与外层隧道保持不断连），200ms 后完成切换。`,
        });

        clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          if (this.disposed) return;
          const reloadPromise = this.reloadBackendInPlace().catch((err) => {
            this.writeAppLog("error", `In-place reloadBackendInPlace failed: ${err?.message || err}`);
          });
          this.activeReloadPromise = reloadPromise;
          reloadPromise.finally(() => {
            if (this.activeReloadPromise === reloadPromise) {
              this.activeReloadPromise = null;
            }
          });
        }, 200);
        this.reloadTimer.unref?.();
        return;
      }

      if (currentPolicy === "disabled" && !msg.force) {
        const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);
        const isApply = action === "apply";
        reply(true, {
          ok: !isApply,
          updated: false,
          blocked: true,
          requiresForce: true,
          reason: "updates_disabled",
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message:
            "当前更新策略为 disabled（已关闭自动检查、下载与提醒）。如需恢复请先切换 policy，或传入 force=true 强制执行。",
        });
        return;
      }

      const info = await this.checkForUpdates({ silent: false, force: Boolean(msg.force) });
      const upgradeInfo = this.buildUpgradeInfoSnapshot(langPref);

      if (action === "check") {
        reply(true, {
          ok: !info.error,
          mode: "desktop-ipc",
          liveHotSwapSupported,
          ...(configured ? { configured: true } : {}),
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (!info.hasUpdate && !msg.force) {
        reply(true, {
          ok: true,
          updated: false,
          alreadyLatest: true,
          mode: "desktop-ipc",
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
        });
        return;
      }

      if (info.killSwitch) {
        reply(true, {
          ok: false,
          updated: false,
          blocked: true,
          reason: "kill_switch_active",
          mode: "desktop-ipc",
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: "远端更新通道当前处于安全熔断状态（killSwitch），已阻止自动更新。",
        });
        return;
      }

      if (!msg.force) {
        if (this.hasLocalCodeChanges(msg.mcpRuntime)) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: "local_code_modified_reload_required",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message:
              "检测到磁盘 src/ 存在未重载的本地代码改动（reloadRequired=true）。为防止覆盖本地定制代码，已拦截覆盖升级；如需重载本地代码请调用 action='reload'，确需强制覆盖远端版本请传入 force=true。",
          });
          return;
        }
        if (this.settings.autoUpdate === false) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: "auto_update_disabled",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message:
              "当前已禁用自动更新（autoUpdate=false）。为防止意外覆盖本地配置或改动，未直接执行升级；如确认要应用远端更新，请传入 force=true 调用 action='apply'。",
          });
          return;
        }
        const circuit = isUpdateBlockedByCircuit(this.dataDir, info.latestVersion);
        if (circuit.blocked) {
          reply(true, {
            ok: false,
            updated: false,
            blocked: true,
            requiresForce: true,
            reason: circuit.reason || "circuit_blocked",
            mode: "desktop-ipc",
            ...upgradeInfo,
            mcpRuntime: msg.mcpRuntime || null,
            updateInfo: upgradeInfo,
            upgradeInfo,
            message: `版本 v${info.latestVersion} 近期升级多次失败已触发退避熔断（${circuit.reason}）；如确需重试请传入 force=true。`,
          });
          return;
        }
      }

      let prep;
      try {
        prep = await this.downloadAndPrepareUpdate({ force: Boolean(msg.force) });
      } catch (dlErr) {
        reply(true, {
          ok: false,
          updated: false,
          retryable: true,
          reason: "full_installer_download_or_sha_failed",
          downloadUrl: info.downloadUrl,
          ...upgradeInfo,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: upgradeInfo,
          upgradeInfo,
          message: dlErr instanceof Error ? dlErr.message : String(dlErr),
        });
        return;
      }
      if (prep?.cancelled) {
        const latestUpgrade = this.buildUpgradeInfoSnapshot(langPref);
        reply(true, {
          ok: false,
          updated: false,
          cancelled: true,
          reason: "download_cancelled",
          ...latestUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: latestUpgrade,
          upgradeInfo: latestUpgrade,
          message: "更新包下载已取消，已保留断点文件供下次续传。",
        });
        return;
      }

      const previousVersion = this.appVersion;
      const targetVersion = info.latestVersion;
      const tunnelWillReconnect = this.phase === "connected";
      const freshUpgrade = this.buildUpgradeInfoSnapshot(langPref);

      if (!msg.force && freshUpgrade.activeTaskCount > 0) {
        reply(true, {
          ok: false,
          updated: false,
          downloaded: true,
          readyToApply: true,
          blocked: true,
          deferred: true,
          requiresForce: true,
          reason: "active_agent_tasks_running",
          activeTaskCount: freshUpgrade.activeTaskCount,
          mode: "full-installer-deferred",
          updateMode: "full",
          previousVersion,
          targetVersion,
          installerPath: prep.installerPath,
          sha256: prep.sha256 || "",
          ...freshUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: freshUpgrade,
          upgradeInfo: freshUpgrade,
          message: `v${targetVersion} 已校验就绪（state=ready_to_restart），但检测到 ${freshUpgrade.activeTaskCount} 个运行中的代理/后台任务，已延后重启以避免中断任务；可等待空闲自动生效或传入 force=true 确认重启。`,
        });
        return;
      }

      if (this.listenerCount("request-full-apply") > 0) {
        reply(true, {
          ok: true,
          updated: true,
          mode: "full-installer",
          updateMode: "full",
          previousVersion,
          targetVersion,
          installerPath: prep.installerPath,
          sha256: prep.sha256 || "",
          swapDelayMs: 350,
          tunnelWillReconnect,
          ...freshUpgrade,
          mcpRuntime: msg.mcpRuntime || null,
          updateInfo: freshUpgrade,
          upgradeInfo: freshUpgrade,
          message: `已校验 v${targetVersion} 全量安装包（SHA-256 验证通过），将在 350ms 后启动静默替换并自动恢复连接。`,
        });

        clearTimeout(this.hotSwapTimer);
        this.hotSwapTimer = setTimeout(() => {
          this.hotSwapTimer = null;
          if (this.disposed) return;
          this.emit("request-full-apply", prep);
        }, 350);
        this.hotSwapTimer.unref?.();
        return;
      }

      reply(true, {
        ok: true,
        updated: false,
        downloaded: true,
        readyToApply: true,
        mode: "full-installer-prepared",
        updateMode: "full",
        previousVersion,
        targetVersion,
        installerPath: prep.installerPath,
        sha256: prep.sha256 || "",
        ...freshUpgrade,
        mcpRuntime: msg.mcpRuntime || null,
        updateInfo: freshUpgrade,
        upgradeInfo: freshUpgrade,
        message: `已下载并校验 v${targetVersion} 全量安装包（${prep.installerPath}）。`,
      });
    } catch (err) {
      reply(false, err instanceof Error ? err.message : String(err));
    }
  }

  async reloadBackendInPlace() {
    if (this.disposed) return this.getSnapshot();
    this.syncSettingsFromDiskIfChanged({ emit: false });
    this.appVersion = this.readCurrentVersion();
    this.bootSrcHash = this.computeCurrentSrcHash();
    this.backendLoadedCodeHash = this.bootSrcHash;

    await this.discoverLocalTools({ autoSync: true, forceReloadMeshModule: true }).catch(() => {});

    if (this.phase === "connected" && this.sessionPort && this.sessionSecret && !this.disposed) {
      const swapGen = this.generation;
      this.backendHotSwapping = true;
      try {
        this.stopBackendSse();
        const oldChild = this.backendChild;
        const oldPid = oldChild?.pid;
        this.backendChild = null;
        try {
          if (oldChild?.connected) oldChild.disconnect();
        } catch {}
        if (oldPid) {
          await this.killProcessTree(oldPid);
          if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
          await new Promise((r) => setTimeout(r, 150));
        }
        if (this.disposed || this.generation !== swapGen) return this.getSnapshot();
        this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
        await this.spawnBackend(swapGen, this.sessionPort);
        if (this.disposed || this.generation !== swapGen) {
          await this.cleanupChildrenOnly();
          return this.getSnapshot();
        }
        this.ensureBackendSse(this.sessionPort, this.sessionSecret);
        this.writeAppLog(
          "info",
          `In-place reloaded MCP backend v${this.appVersion} on port ${this.sessionPort} preserving tunnel ${this.publicOrigin || "local"}`
        );
      } finally {
        this.backendHotSwapping = false;
      }
    }

    if (!this.disposed) {
      this.emitState();
    }
    return this.getSnapshot();
  }

  getCloudflareConfigDir() {
    return this.cfConfigDir || path.join(os.homedir(), ".cloudflared");
  }

  getCloudflareCertPath() {
    return path.join(this.getCloudflareConfigDir(), "cert.pem");
  }

  hasCloudflareCert() {
    return hasUsableCloudflareCertFile(this.getCloudflareCertPath());
  }

  tryAdoptDownloadedCloudflareCert(opts = {}) {
    const res = adoptDownloadedCloudflareCert({
      targetCertPath: this.getCloudflareCertPath(),
      ...opts,
    });
    if (res.adopted) {
      this.writeAppLog("info", `Adopted browser-downloaded Cloudflare cert into ${res.certPath}`);
    }
    return res;
  }

  readCloudflareCertMeta() {
    return readCloudflareCertMetaFromFile(this.getCloudflareCertPath());
  }

  async resolveCloudflareControlPlaneProxy() {
    try {
      return await resolveLiveControlPlaneProxy();
    } catch {
      return "";
    }
  }

  async fetchPublic(input, init = {}) {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : String(input?.url || "");
    if (isLoopbackUrl(rawUrl)) {
      return await fetch(input, init);
    }

    if (typeof this.externalFetch === "function") {
      try {
        return await this.externalFetch(input instanceof URL ? input.href : input, init);
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        const msg = String(err?.message || err || "");
        if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES/i.test(msg)) {
          this.writeAppLog("warn", `System proxy fetch failed (${msg}); falling back to direct fetch`);
          return await fetch(input, init);
        }
        throw err;
      }
    }

    let directErr = null;
    try {
      return await fetch(input, init);
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      directErr = err;
    }

    const canUseProxyFallback =
      (globalThis.fetch === ORIGINAL_GLOBAL_FETCH || this.forceProxyFetch) &&
      isTunnelTransportError(directErr) &&
      /^https?:\/\//i.test(rawUrl);
    if (canUseProxyFallback) {
      const proxyUrl = await this.resolveCloudflareControlPlaneProxy();
      if (/^https?:\/\//i.test(proxyUrl)) {
        return await fetchViaHttpProxy(input, init, { proxyUrl });
      }
    }
    throw directErr;
  }

  async execCloudflareControlPlane(cfBin, args, { timeout = 15000, proxyUrl } = {}) {
    const resolvedProxy = proxyUrl !== undefined ? String(proxyUrl || "").trim() : await this.resolveCloudflareControlPlaneProxy();
    const runWithEnv = async (envObj) =>
      await execFileAsync(cfBin, args, {
        env: envObj,
        timeout,
        windowsHide: true,
      });

    if (resolvedProxy) {
      try {
        return await runWithEnv(
          buildCloudflareControlPlaneEnv(process.env, {
            proxyUrl: resolvedProxy,
            cleanEnvFn: buildCleanTunnelEnv,
          })
        );
      } catch (err) {
        const msg = `${err?.stderr || ""}\n${err?.stdout || ""}\n${err?.message || ""}`;
        if (/proxyconnect|407\s+proxy|bad gateway|proxy.*refused/i.test(msg)) {
          this.writeAppLog(
            "warn",
            `Cloudflare control-plane proxy (${resolvedProxy}) failed for '${args.join(" ")}'; retrying direct`
          );
          return await runWithEnv(buildCleanTunnelEnv());
        }
        throw err;
      }
    }
    return await runWithEnv(buildCleanTunnelEnv());
  }

  async resolveCloudflareZoneInfo({ force = false } = {}) {
    const meta = this.readCloudflareCertMeta();
    const existingZone = normalizeCfAuthZoneName(this.settings.cfAuthZoneName);
    if (!meta?.zoneID || !meta?.apiToken) {
      return { zoneName: existingZone, zoneID: "", hostname: this.settings.cfAuthHostname || "" };
    }
    if (!force && this.settings.cfAuthZoneId === meta.zoneID && existingZone) {
      const bound = resolveEffectiveCfHostname(this.settings, {
        defaultPrefix: this._suggestedCfPrefix || this.getDefaultCfAuthPrefix(),
      });
      return { zoneName: existingZone, zoneID: meta.zoneID, hostname: bound };
    }
    const proxyUrl = await this.resolveCloudflareControlPlaneProxy();
    const res = await fetchJsonViaOptionalProxy(
      `https://api.cloudflare.com/client/v4/zones/${meta.zoneID}`,
      {
        timeoutMs: 8000,
        proxyUrl,
        fetchFn: (u, o) => this.fetchPublic(u, o),
        headers: {
          Authorization: `Bearer ${meta.apiToken}`,
          Accept: "application/json",
        },
      }
    );
    if (!res.ok) {
      return { zoneName: existingZone, zoneID: meta.zoneID, hostname: this.settings.cfAuthHostname || "" };
    }
    const zoneName = normalizeCfAuthZoneName(res.json?.result?.name);
    if (!zoneName) {
      return { zoneName: existingZone, zoneID: meta.zoneID, hostname: this.settings.cfAuthHostname || "" };
    }

    const zoneChanged = Boolean(this.settings.cfAuthZoneId && this.settings.cfAuthZoneId !== meta.zoneID);
    if (zoneChanged) {
      this.clearCloudflareAuthTunnelState();
    }

    const hasSavedPrefix =
      this.settings.cfAuthPrefix !== undefined && this.settings.cfAuthPrefix !== null;
    const resolved = resolveZoneBoundHostname({
      zoneName,
      currentHostname: zoneChanged ? "" : this.settings.cfAuthHostname,
      savedPrefix: this.settings.cfAuthPrefix,
      hasSavedPrefix,
      defaultPrefix: this._suggestedCfPrefix || this.getDefaultCfAuthPrefix(),
    });
    const nextPatch = {
      cfAuthZoneId: meta.zoneID,
      cfAuthZoneName: zoneName,
      cfAuthPrefix: resolved.prefix,
      cfAuthHostname: resolved.hostname,
    };
    this.saveSettings(nextPatch);
    this.emitState();
    return { zoneName, zoneID: meta.zoneID, hostname: resolved.hostname, prefix: resolved.prefix };
  }

  cancelCloudflareAuth({ silent = false } = {}) {
    const activeSession = this.cfAuthSession;
    if (activeSession) {
      activeSession.canceled = true;
      this.cfAuthSession = null;
    }
    const child = this.cfAuthChild;
    this.cfAuthChild = null;
    if (child) {
      try {
        child.kill();
      } catch {}
    }
    const hadUrl = Boolean(this.cfAuthLoginUrl);
    this.cfAuthLoginUrl = "";
    if (!silent || hadUrl || activeSession || child) {
      this.emitState();
    }
    return { ok: true, canceled: true };
  }

  async authorizeCloudflareLogin({ reset = false } = {}) {
    const cfBin = this.resolveCloudflaredBinary();
    const certPath = this.getCloudflareCertPath();
    this.cancelCloudflareAuth({ silent: true });

    let certBackupPath = "";
    if (reset && fs.existsSync(certPath)) {
      certBackupPath = backupCloudflareCert(certPath);
    }

    const session = { canceled: false };
    this.cfAuthSession = session;

    const liveProxy = await this.resolveCloudflareControlPlaneProxy();
    if (session.canceled) {
      restoreCloudflareCert(certPath, certBackupPath);
      this.emitState();
      return { ok: false, canceled: true };
    }

    const runSingleLoginAttempt = async (proxyUrl) => {
      const startedAt = Date.now();
      const loginEnv = buildCloudflareControlPlaneEnv(process.env, {
        proxyUrl,
        cleanEnvFn: buildCleanTunnelEnv,
      });
      if (proxyUrl) {
        this.writeAppLog("info", `Cloudflare tunnel login using system proxy ${proxyUrl}`);
      }
      return await new Promise((resolve, reject) => {
        let settled = false;
        const child = spawn(cfBin, ["tunnel", "login"], {
          cwd: this.dataDir,
          env: loginEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        this.cfAuthChild = child;
        let errText = "";
        const inspectChunk = (chunk) => {
          const text = chunk.toString();
          errText += text;
          const urlMatch = text.match(/https:\/\/dash\.cloudflare\.com\/[^\s"'<>]+/i);
          if (urlMatch && urlMatch[0] !== this.cfAuthLoginUrl && !session.canceled) {
            this.cfAuthLoginUrl = urlMatch[0];
            this.emitState();
          }
        };
        for (const stream of [child.stdout, child.stderr]) {
          if (!stream) continue;
          stream.on("data", inspectChunk);
        }

        const finishSuccess = async () => {
          cleanupCloudflareCertBackup(certBackupPath);
          if (reset) {
            this.clearCloudflareAuthTunnelState();
            this.saveSettings({ cfAuthZoneId: "", cfAuthZoneName: "" });
          }
          if (this.cfAuthSession === session) this.cfAuthSession = null;
          if (this.cfAuthChild === child) this.cfAuthChild = null;
          this.cfAuthLoginUrl = "";
          let zoneInfo = { zoneName: "", hostname: this.settings.cfAuthHostname || "" };
          try {
            zoneInfo = await this.resolveCloudflareZoneInfo({ force: true });
          } catch {}
          this.emitState();
          this.emit("cf-auth-succeeded", zoneInfo);
          resolve({ ok: true, ...zoneInfo });
        };

        const poll = setInterval(() => {
          if (settled) return;
          if (session.canceled) {
            settled = true;
            clearInterval(poll);
            try { child.kill(); } catch {}
            resolve({ ok: false, canceled: true });
            return;
          }
          if (!this.hasCloudflareCert()) {
            this.tryAdoptDownloadedCloudflareCert({ startedAt });
          }
          if (this.hasCloudflareCert()) {
            settled = true;
            clearInterval(poll);
            setTimeout(() => {
              try {
                child.kill();
              } catch {}
            }, 800);
            void finishSuccess();
          }
        }, 500);

        child.once("error", (err) => {
          clearInterval(poll);
          if (settled) return;
          settled = true;
          if (this.cfAuthChild === child) this.cfAuthChild = null;
          this.cfAuthLoginUrl = "";
          if (session.canceled) {
            resolve({ ok: false, canceled: true });
            return;
          }
          reject(err);
        });

        child.once("exit", (code) => {
          clearInterval(poll);
          if (settled) return;
          settled = true;
          if (this.cfAuthChild === child) this.cfAuthChild = null;
          this.cfAuthLoginUrl = "";
          if (session.canceled) {
            resolve({ ok: false, canceled: true });
            return;
          }
          const adoptRes = this.hasCloudflareCert()
            ? { adopted: false }
            : this.tryAdoptDownloadedCloudflareCert({ startedAt });
          if (this.hasCloudflareCert() && (code === 0 || adoptRes.adopted)) {
            void finishSuccess();
          } else {
            const failErr = new Error(
              formatCloudflareAuthError(errText, { usedProxy: Boolean(proxyUrl), proxyUrl })
            );
            failErr.rawOutput = errText;
            failErr.elapsedMs = Date.now() - startedAt;
            failErr.usedProxy = Boolean(proxyUrl);
            reject(failErr);
          }
        });
      });
    };

    try {
      let res;
      try {
        res = await runSingleLoginAttempt(liveProxy);
      } catch (firstErr) {
        const shouldRetryDirect =
          !session.canceled &&
          Boolean(liveProxy) &&
          firstErr?.elapsedMs < 10000 &&
          !this.hasCloudflareCert() &&
          /proxyconnect|407\s+proxy|bad gateway|proxy.*refused/i.test(String(firstErr?.rawOutput || ""));
        if (shouldRetryDirect) {
          this.writeAppLog(
            "warn",
            `Cloudflare tunnel login via proxy (${liveProxy}) failed quickly; retrying direct`
          );
          res = await runSingleLoginAttempt("");
        } else {
          throw firstErr;
        }
      }
      if (res?.canceled || session.canceled) {
        restoreCloudflareCert(certPath, certBackupPath);
        if (this.cfAuthSession === session) this.cfAuthSession = null;
        this.cfAuthLoginUrl = "";
        this.emitState();
        return { ok: false, canceled: true };
      }
      return res;
    } catch (err) {
      restoreCloudflareCert(certPath, certBackupPath);
      if (this.cfAuthSession === session) this.cfAuthSession = null;
      this.cfAuthChild = null;
      this.cfAuthLoginUrl = "";
      this.emitState();
      throw err;
    }
  }

  async testFrpConnection({ serverAddr, serverPort } = {}) {
    this.syncSettingsFromDiskIfChanged({ emit: true });
    const host = String(serverAddr ?? this.settings.frpServerAddr ?? "").trim();
    const port = Number(serverPort ?? this.settings.frpServerPort) || 7000;
    if (!host) {
      throw new Error("请先填写 FRP 服务器地址");
    }
    const start = Date.now();
    return await new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch {}
        resolve(result);
      };
      sock.setTimeout(5000);
      sock.once("connect", () => finish({ ok: true, latencyMs: Date.now() - start, host, port }));
      sock.once("timeout", () => finish({ ok: false, error: `连接超时 (${host}:${port})` }));
      sock.once("error", (err) => finish({ ok: false, error: err?.message || `无法连接到 ${host}:${port}` }));
    });
  }

  importFrpConfigFromFile(filePath) {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseSimpleFrpToml(content);
    if (!parsed.serverAddr) {
      return { found: false, error: "文件中未识别到 serverAddr / server_addr" };
    }
    return { found: true, ...parsed, sourceName: path.basename(filePath) };
  }

  releaseActiveTunnelLease() {
    if (this.activeTunnelLease) {
      try {
        this.activeTunnelLease.release();
      } catch {}
      this.activeTunnelLease = null;
    }
  }

  acquireFixedTunnelLease(provider, params = {}, port = 0) {
    this.releaseActiveTunnelLease();
    const meta = buildFixedTunnelResourceKeys({ provider, ...params });
    if (!meta.keys.length) return null;
    const res = acquireTunnelLease({
      coordDir: this.coordDir,
      provider,
      displayTarget: meta.displayTarget,
      keys: meta.keys,
      owner: {
        pid: process.pid,
        instanceId: this.instanceId || "desktop:default",
        deviceId: this._deviceId || "",
        dataDir: this.dataDir,
        port,
        mode: "desktop",
      },
    });
    if (!res.ok) {
      throw res.error;
    }
    this.activeTunnelLease = res.lease;
    return res.lease;
  }

  buildTunnelConflictNotice(conflictErr, downgradedTo) {
    const provider = String(conflictErr?.provider || "");
    const displayTarget = String(conflictErr?.displayTarget || provider || "");
    const holderPid = Number(conflictErr?.conflict?.ownerPid) || 0;
    const holderInstanceId = String(conflictErr?.conflict?.ownerInstanceId || "");
    const copy = this.getLocalizedCopy?.() || this._uiCopyMod?.getUiCopy?.(this.settings?.language || "auto");
    const tpl = copy?.desktop?.tunnelConflictNotice || {
      bodyQuick: "固定隧道 {target} 正被本机另一实例占用（PID {pid}），已保留原连接并将当前实例切换为独立临时隧道。",
      bodyLocal: "固定隧道 {target} 正被本机另一实例占用（PID {pid}），已保留原连接并将当前实例安全降级为仅本机模式。",
    };
    const rawBody = downgradedTo === "local" ? tpl.bodyLocal : tpl.bodyQuick;
    const message = String(rawBody || "")
      .replace(/\{target\}/g, displayTarget)
      .replace(/\{pid\}/g, String(holderPid || "?"));
    return {
      provider,
      displayTarget,
      holderPid,
      holderInstanceId,
      downgradedTo,
      message,
    };
  }

  async killTunnelOnly() {
    const targets = Array.from(
      new Set([...(this.trackedTunnelChildren || []), this.tunnelChild].filter(Boolean))
    );
    this.tunnelChild = null;
    this.trackedTunnelChildren?.clear();
    if (targets.length > 0) {
      await Promise.all(targets.map((child) => this._terminateChildInstance(child)));
    }
    this.releaseActiveTunnelLease();
  }

  getAutoProviderOrder(tunActive = hasActiveTunInterface()) {
    const order = [];
    if (this.hasCloudflareCert() && String(this.settings.cfAuthHostname || "").trim()) {
      order.push("cloudflare_auth");
    }
    if (this.isTailscaleFunnelAutoReady()) {
      order.push("tailscale_funnel");
    }
    if (isFrpConfigReady(this.settings)) {
      order.push("frp_custom");
    }
    order.push("localhost_run", "cloudflare_quick");
    if (!tunActive) {
      order.push("tunnl_gg");
    }
    return order;
  }

  getProviderLabel(id) {
    const map = {
      auto: "智能路由",
      tunnl_gg: "Tunnl.gg",
      localhost_run: "localhost.run",
      cloudflare_quick: "CF 临时隧道",
      cloudflare_auth: "CF 账号授权",
      frp_custom: "自定义 FRP",
      tailscale_funnel: "Tailscale Funnel",
    };
    return map[id] || id;
  }

  readTunnelRuntimeState() {
    if (!this.tunnelStatePath || !fs.existsSync(this.tunnelStatePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.tunnelStatePath, "utf8").replace(/^\uFEFF/, ""));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  writeTunnelRuntimeState(payload) {
    if (!this.tunnelStatePath) return false;
    const clean =
      payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload } : {};
    if (Object.keys(clean).length === 0) {
      try {
        fs.rmSync(this.tunnelStatePath, { force: true });
        return true;
      } catch {
        return false;
      }
    }
    try {
      fs.mkdirSync(path.dirname(this.tunnelStatePath), { recursive: true });
      const tmp = `${this.tunnelStatePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.tunnelStatePath);
      return true;
    } catch {
      return false;
    }
  }

  isValidCloudflareCredentialsFile(credFile, expectedTunnelId = "") {
    const cleanPath = String(credFile || "").trim();
    if (!cleanPath || !fs.existsSync(cleanPath)) return false;
    try {
      const raw = fs.readFileSync(cleanPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const fileTunnelId = String(parsed.TunnelID || parsed.tunnel_id || "").trim();
      const expected = String(expectedTunnelId || "").trim();
      if (expected && fileTunnelId && fileTunnelId.toLowerCase() !== expected.toLowerCase()) {
        return false;
      }
      const hasSecretOrAccount = Boolean(
        String(parsed.TunnelSecret || parsed.tunnel_secret || "").trim() ||
          String(parsed.AccountTag || parsed.account_tag || "").trim()
      );
      return Boolean(fileTunnelId || hasSecretOrAccount);
    } catch {
      return false;
    }
  }

  getCloudflareAuthTunnelState() {
    const state = this.readTunnelRuntimeState();
    const entry = state?.cloudflareAuth;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    return entry;
  }

  getReusableCloudflareAuthTunnelState(tunnelName, hostname, certMeta = null) {
    const entry = this.getCloudflareAuthTunnelState();
    if (!entry) return null;
    const cleanName = String(tunnelName || "").trim();
    const cleanHost = String(hostname || "").trim().toLowerCase();
    const entryName = String(entry.tunnelName || "").trim();
    const entryHost = String(entry.hostname || "").trim().toLowerCase();
    const tunnelId = String(entry.tunnelId || "").trim();
    const credentialsFile = String(entry.credentialsFile || "").trim();
    if (!cleanName || !cleanHost || !tunnelId || !credentialsFile) return null;
    if (entryName !== cleanName || entryHost !== cleanHost) return null;
    const activeMeta = certMeta || this.readCloudflareCertMeta();
    if (activeMeta?.zoneID && entry.certZoneId && String(entry.certZoneId).trim() !== activeMeta.zoneID) {
      return null;
    }
    if (activeMeta?.accountID && entry.certAccountId && String(entry.certAccountId).trim() !== activeMeta.accountID) {
      return null;
    }
    if (!this.isValidCloudflareCredentialsFile(credentialsFile, tunnelId)) return null;
    return {
      tunnelName: entryName,
      tunnelId,
      credentialsFile,
      hostname: String(entry.hostname || "").trim(),
      verifiedAt: Number(entry.verifiedAt) || 0,
    };
  }

  saveCloudflareAuthTunnelState({
    tunnelName,
    tunnelId,
    credentialsFile,
    hostname,
    certZoneId = "",
    certAccountId = "",
    now = Date.now(),
  } = {}) {
    const cleanName = String(tunnelName || "").trim();
    const cleanId = String(tunnelId || "").trim();
    const cleanCred = String(credentialsFile || "").trim();
    const cleanHost = String(hostname || "").trim();
    if (!cleanName || !cleanId || !cleanCred || !cleanHost) return false;
    const existing = this.readTunnelRuntimeState() || {};
    const activeMeta = (!certZoneId || !certAccountId) ? this.readCloudflareCertMeta() : null;
    return this.writeTunnelRuntimeState({
      ...existing,
      cloudflareAuth: {
        tunnelName: cleanName,
        tunnelId: cleanId,
        credentialsFile: cleanCred,
        hostname: cleanHost,
        ...(certZoneId || activeMeta?.zoneID ? { certZoneId: String(certZoneId || activeMeta.zoneID) } : {}),
        ...(certAccountId || activeMeta?.accountID ? { certAccountId: String(certAccountId || activeMeta.accountID) } : {}),
        verifiedAt: now,
      },
    });
  }

  clearCloudflareAuthTunnelState() {
    const existing = this.readTunnelRuntimeState();
    if (!existing || !("cloudflareAuth" in existing)) return false;
    const next = { ...existing };
    delete next.cloudflareAuth;
    return this.writeTunnelRuntimeState(next);
  }

  findLocalCloudflareAuthFallback(tunnelName, cfDir, { bypassTunnelCache = false } = {}) {
    if (bypassTunnelCache) return null;
    const cleanName = String(tunnelName || "").trim();
    if (!cleanName) return null;
    const cached = this.getCloudflareAuthTunnelState();
    if (
      cached &&
      String(cached.tunnelName || "").trim() === cleanName &&
      String(cached.tunnelId || "").trim() &&
      this.isValidCloudflareCredentialsFile(cached.credentialsFile, cached.tunnelId)
    ) {
      return {
        tunnelId: String(cached.tunnelId).trim(),
        credentialsFile: String(cached.credentialsFile).trim(),
        source: "tunnel-state",
      };
    }

    const cfgPath = this.artifactDir ? path.join(this.artifactDir, "cf-auth-session.yml") : "";
    if (cfgPath && fs.existsSync(cfgPath)) {
      try {
        const ymlText = fs.readFileSync(cfgPath, "utf8");
        const nameMatch = ymlText.match(/^#\s*tunnel-name:\s*([^\r\n]+)$/m);
        const recordedName = nameMatch ? String(nameMatch[1] || "").trim() : "";
        if (!recordedName || recordedName === cleanName) {
          const idMatch = ymlText.match(/^tunnel:\s*([^\r\n#]+)$/m);
          const cfgTunnelId = idMatch ? String(idMatch[1] || "").trim() : "";
          if (cfgTunnelId) {
            const credMatch = ymlText.match(/^credentials-file:\s*([^\r\n#]+)$/m);
            const candidateCred = credMatch
              ? String(credMatch[1] || "").trim()
              : path.join(cfDir, `${cfgTunnelId}.json`);
            if (this.isValidCloudflareCredentialsFile(candidateCred, cfgTunnelId)) {
              return {
                tunnelId: cfgTunnelId,
                credentialsFile: candidateCred,
                source: "cf-auth-session.yml",
              };
            }
          }
        }
      } catch {
        // Ignore malformed legacy session yaml.
      }
    }
    return null;
  }

  getPreferredCloudflareProtocol(now = Date.now()) {
    const state = this.readTunnelRuntimeState();
    if (!state) return CLOUDFLARE_TUNNEL_PROTOCOL;
    const proto = String(state.preferredCloudflareProtocol || "").trim().toLowerCase();
    const expiresAt = Number(state.expiresAt);
    if (proto === "http2" && Number.isFinite(expiresAt) && expiresAt > now) {
      return "http2";
    }
    if (proto) {
      this.clearCloudflareProtocolPreference();
    }
    return CLOUDFLARE_TUNNEL_PROTOCOL;
  }

  rememberCloudflareProtocolPreference(
    protocol,
    { reason = "", ttlMs = this.cfProtocolPrefTtlMs, now = Date.now() } = {}
  ) {
    if (protocol !== "http2") {
      this.clearCloudflareProtocolPreference();
      return false;
    }
    if (!this.tunnelStatePath) return false;
    const safeTtlMs =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Number(ttlMs)
        : CLOUDFLARE_PROTOCOL_PREF_TTL_MS;
    const existing = this.readTunnelRuntimeState() || {};
    const payload = {
      ...existing,
      preferredCloudflareProtocol: "http2",
      updatedAt: now,
      expiresAt: now + safeTtlMs,
      reason: String(reason || ""),
    };
    return this.writeTunnelRuntimeState(payload);
  }

  clearCloudflareProtocolPreference() {
    if (!this.tunnelStatePath) return false;
    const existing = this.readTunnelRuntimeState();
    if (!existing) {
      try {
        fs.rmSync(this.tunnelStatePath, { force: true });
        return true;
      } catch {
        return false;
      }
    }
    const next = { ...existing };
    delete next.preferredCloudflareProtocol;
    delete next.updatedAt;
    delete next.expiresAt;
    delete next.reason;
    return this.writeTunnelRuntimeState(next);
  }

  async _connectSingleTunnelProvider(candidate, gen, port, secret, verifyDetail = "正在验证公网端到端握手", providerOptions = {}) {
    const isCf = candidate === "cloudflare_auth" || candidate === "cloudflare_quick" || candidate === "cloudflare";
    const autoProbeMs = Math.max(
      100,
      Number(this.cfAutoProbeTimeoutMs) > 0 ? Number(this.cfAutoProbeTimeoutMs) : CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
    );

    const attemptWithProtocol = async (protocol, attemptOpts = {}) => {
      let spawnedChild = null;
      const tunnelStartedAt = Date.now();
      const useFastAutoProbe = Boolean(isCf && protocol === "auto" && attemptOpts.fastAutoProbe !== false);
      const baseTimeoutMs =
        candidate === "cloudflare_auth"
          ? this.cfAuthRegisterTimeoutMs || 25000
          : this.cfQuickRegisterTimeoutMs || 35000;
      const registerTimeoutMs = attemptOpts.registerTimeoutMs
        ? attemptOpts.registerTimeoutMs
        : useFastAutoProbe
        ? Math.min(baseTimeoutMs, autoProbeMs)
        : undefined;
      try {
        const origin = await this.spawnTunnelByProvider(candidate, gen, port, {
          ...providerOptions,
          protocol,
          ...(registerTimeoutMs ? { registerTimeoutMs } : {}),
          onChild: (c) => {
            spawnedChild = c;
          },
        });
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        this.publicOrigin = origin;
        this.phaseDetail = verifyDetail;
        this.emitState();
        const verifyOptions = useFastAutoProbe
          ? {
              tunnelStartedAt,
              unregisteredProbeTimeoutMs: registerTimeoutMs || autoProbeMs,
            }
          : undefined;
        await (verifyOptions
          ? this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret, verifyOptions)
          : this.verifyPublicEndpoint(gen, `${origin}/mcp`, secret));
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        if (candidate === "cloudflare_auth" && spawnedChild?._cfAuthTunnelInfo) {
          this.saveCloudflareAuthTunnelState(spawnedChild._cfAuthTunnelInfo);
        }
        return origin;
      } catch (err) {
        err.cfTunnelRegistered = Boolean(err.cfTunnelRegistered || spawnedChild?._tunnelRegistered);
        err.cfQuicFailure = Boolean(err.cfQuicFailure || spawnedChild?._cfQuicFailure);
        if (spawnedChild?._cfEnteredTunnelRun && !err.cfControlPlaneError) {
          err.cfEnteredTunnelRun = true;
        }
        await this.killTunnelOnly();
        throw err;
      }
    };

    if (!isCf) {
      return await attemptWithProtocol(CLOUDFLARE_TUNNEL_PROTOCOL);
    }

    const preferredProtocol = this.getPreferredCloudflareProtocol();
    const initialProtocol = preferredProtocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    if (initialProtocol === "http2") {
      this.writeAppLog("info", `Cloudflare ${candidate} using remembered http2 protocol preference`);
    }

    try {
      const origin = await attemptWithProtocol(initialProtocol, {
        fastAutoProbe: initialProtocol === "auto",
      });
      if (initialProtocol === "auto" && origin) {
        const curState = this.readTunnelRuntimeState();
        if (curState?.preferredCloudflareProtocol) {
          this.clearCloudflareProtocolPreference();
        }
      }
      return origin;
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err || "");
      const isNonProtocolError = isCloudflareControlPlaneOrNonProtocolError(err, msg);

      if (initialProtocol === "http2") {
        if (this.generation !== gen || isNonProtocolError) {
          throw err;
        }
        this.clearCloudflareProtocolPreference();
        this.writeAppLog(
          "warn",
          `Cloudflare ${candidate} failed on remembered http2 protocol (${msg}); cleared http2 preference and falling back to auto`
        );
        return await attemptWithProtocol("auto", { fastAutoProbe: false });
      }

      const shouldFallbackHttp2 =
        CLOUDFLARE_TUNNEL_PROTOCOL === "auto" &&
        this.generation === gen &&
        !err?.cfTunnelRegistered &&
        !isNonProtocolError &&
        (Boolean(err?.cfQuicFailure) || Boolean(err?.cfTimeout) || /注册超时|暂未就绪|quic|timeout|udp/i.test(msg));
      if (!shouldFallbackHttp2) {
        throw err;
      }
      this.writeAppLog(
        "warn",
        `Cloudflare ${candidate} stalled on auto protocol before registration (${msg}); retrying with http2`
      );
      const origin = await attemptWithProtocol("http2");
      if (origin && this.generation === gen) {
        this.rememberCloudflareProtocolPreference("http2", {
          reason: `auto_quic_fallback:${candidate}`,
        });
        this.writeAppLog(
          "info",
          `Remembered Cloudflare http2 protocol preference after pre-registration fallback succeeded (${candidate})`
        );
      }
      return origin;
    }
  }

  async connectAndVerifyTunnel(provider, gen, port, secret) {
    const handleConflictFallback = async (conflictErr) => {
      this.writeAppLog("warn", `Fixed tunnel lease conflict: ${conflictErr.message}`);
      await this.killTunnelOnly();
      if (this.generation !== gen) return "";
      if (this.allowQuickFallbackOnConflict) {
        const cfBin = this.resolveCloudflaredBinary?.() || "";
        const hasCfBin = Boolean(cfBin && (path.isAbsolute(cfBin) ? fs.existsSync(cfBin) : true));
        if (hasCfBin) {
          this.phaseDetail = "固定隧道已被占用 · 正在切换为独立临时隧道";
          this.emitState();
          try {
            const origin = await this._connectSingleTunnelProvider(
              "cloudflare_quick",
              gen,
              port,
              secret,
              "正在验证独立临时隧道握手",
              { fastAutoProbe: true }
            );
            this.activeProvider = "cloudflare_quick";
            const notice = this.buildTunnelConflictNotice(conflictErr, "cloudflare_quick");
            this.tunnelConflictNotice = notice;
            this.emit("tunnel-conflict-downgrade", notice);
            return origin;
          } catch (qErr) {
            this.writeAppLog("warn", `Quick tunnel fallback after conflict failed: ${qErr?.message || qErr}`);
            await this.killTunnelOnly();
          }
        }
      }
      this.sessionForcedLocal = true;
      this.activeProvider = "local";
      const notice = this.buildTunnelConflictNotice(conflictErr, "local");
      this.tunnelConflictNotice = notice;
      this.emit("tunnel-conflict-downgrade", notice);
      return `http://127.0.0.1:${port}`;
    };

    if (provider !== "auto") {
      this.activeProvider = provider;
      try {
        return await this._connectSingleTunnelProvider(provider, gen, port, secret, "正在验证公网端到端握手");
      } catch (err) {
        if (err?.isTunnelLeaseConflict && this.generation === gen) {
          return await handleConflictFallback(err);
        }
        throw err;
      }
    }

    const candidates = this.getAutoProviderOrder();
    let lastError = "";
    let lastConflictErr = null;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      if (this.generation !== gen) {
        await this.killTunnelOnly();
        return "";
      }
      const label = this.getProviderLabel(candidate);
      this.phaseDetail = `智能路由 · 尝试 ${label} (${idx + 1}/${candidates.length})`;
      this.emitState();
      try {
        const origin = await this._connectSingleTunnelProvider(
          candidate,
          gen,
          port,
          secret,
          `智能路由 · 验证 ${label}`,
          candidate === "tailscale_funnel" ? { interactiveGuide: false, warmupTimeoutMs: 25000 } : {}
        );
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return "";
        }
        this.activeProvider = candidate;
        this.writeAppLog("info", `Smart route selected ${candidate} -> ${origin}`);
        if (lastConflictErr) {
          const notice = this.buildTunnelConflictNotice(lastConflictErr, candidate);
          this.tunnelConflictNotice = notice;
          this.emit("tunnel-conflict-downgrade", notice);
        }
        return origin;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err?.isTunnelLeaseConflict) {
          lastConflictErr = err;
        }
        this.writeAppLog("warn", `Smart route candidate ${candidate} failed: ${lastError}`);
        await this.killTunnelOnly();
      }
    }
    if (lastConflictErr && this.generation === gen) {
      this.sessionForcedLocal = true;
      this.activeProvider = "local";
      const notice = this.buildTunnelConflictNotice(lastConflictErr, "local");
      this.tunnelConflictNotice = notice;
      this.emit("tunnel-conflict-downgrade", notice);
      return `http://127.0.0.1:${port}`;
    }
    throw new Error(`智能路由全部通道不可用: ${lastError || "请检查网络"}`);
  }

  async spawnTunnelByProvider(provider, gen, port, options = {}) {
    await this.killTunnelOnly();
    if (provider === "tunnl_gg") {
      return await this.spawnTunnlGgTunnel(gen, port);
    }
    if (provider === "cloudflare_auth") {
      return await this.spawnCloudflareAuthTunnel(gen, port, options);
    }
    if (provider === "tailscale_funnel") {
      return await this.spawnTailscaleFunnelTunnel(gen, port, options);
    }
    if (provider === "frp_custom") {
      return await this.spawnFrpCustomTunnel(gen, port);
    }
    if (provider === "localhost_run") {
      return await this.spawnLocalhostRunTunnel(gen, port);
    }
    if (provider === "cloudflare" || provider === "cloudflare_quick") {
      return await this.spawnQuickTunnelAndWaitOrigin(gen, port, options);
    }
    throw new Error(`暂未启用隧道提供方: ${provider}`);
  }

  async spawnFrpCustomTunnel(gen, port) {
    const publicOrigin = normalizePublicOrigin(this.settings.frpPublicUrl);
    if (!publicOrigin) {
      throw new Error("请在系统设置中填写 FRP 对应的公网 HTTPS 地址");
    }

    const proxyName = `mcp-local-control-${crypto.randomBytes(2).toString("hex")}`;
    const toml = buildFrpcToml(this.settings, port, proxyName);

    const frpLease = this.acquireFixedTunnelLease("frp_custom", {
      frpServerAddr: this.settings.frpServerAddr,
      frpServerPort: this.settings.frpServerPort,
      frpProxyType: this.settings.frpProxyType,
      frpRemotePort: this.settings.frpRemotePort,
      frpCustomDomain: this.settings.frpCustomDomain,
      frpSubdomain: this.settings.frpSubdomain,
      frpPublicUrl: publicOrigin,
    }, port);

    const frpcBin = await ensureFrpcBinary({
      binDir: this.binDir,
      dataDir: this.dataDir,
      onProgress: (msg) => {
        if (this.generation !== gen) return;
        this.phaseDetail = msg;
        this.emitState();
      },
    });
    if (this.generation !== gen) return "";

    this.phaseDetail = "正在启动自定义 FRP 隧道";
    this.emitState();

    const cfgPath = path.join(this.artifactDir, "frpc-session.toml");
    fs.writeFileSync(cfgPath, toml, "utf8");
    await this.reapStaleConfigProcesses(cfgPath);
    if (this.generation !== gen) return "";

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("自定义 FRP 隧道连接超时，请检查服务器地址、端口与 Token"));
        }
      }, 25000);

      child = spawn(frpcBin, ["-c", cfgPath], {
        cwd: this.dataDir,
        env: buildCleanTunnelEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this._registerTunnelChild(child);
      frpLease?.renew?.({ childPid: child.pid, port });

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        if (/error|failed|doesn't match|already used|refused|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (/start proxy success/i.test(line) && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(publicOrigin);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 frpc 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `FRP 隧道退出 (code=${code ?? 1})`;
          if (/token.*doesn't match|authorization failed/i.test(lastErrLine)) {
            reason = "FRP Token 校验失败，请检查鉴权密钥";
          } else if (/already used/i.test(lastErrLine)) {
            reason = "FRP 远端端口或域名已被占用，请更换后重试";
          } else if (/login to server failed/i.test(lastErrLine)) {
            reason = "无法连接 FRP 服务端，请检查地址与端口";
          } else if (lastErrLine) {
            reason = `FRP 连接失败: ${lastErrLine.slice(0, 80)}`;
          }
          reject(new Error(reason));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "frp_custom", "自定义 FRP 隧道已断开");
        }
      });
    });
  }

  _wakeTailscaleRecheckWaiters() {
    if (!this._tailscaleRecheckWaiters) return;
    for (const resolveFn of Array.from(this._tailscaleRecheckWaiters)) {
      this._tailscaleRecheckWaiters.delete(resolveFn);
      try {
        resolveFn();
      } catch {}
    }
  }

  resetTailscaleStateForUi() {
    this._wakeTailscaleRecheckWaiters();
    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: String(this.tailscaleState?.fqdn || this.settings?.tailscaleLastFqdn || "").trim(),
      tailscaleIPs: Array.isArray(this.tailscaleState?.tailscaleIPs)
        ? [...this.tailscaleState.tailscaleIPs]
        : [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: Boolean(this.tailscaleState?.coldStartNote),
    };
  }

  recheckTailscaleFunnel() {
    if (this.tailscaleState?.step === "cert_pending") {
      this.tailscaleState = {
        ...this.tailscaleState,
        step: "cert_provisioning",
        errorCode: "",
        errorMessage: "",
      };
      this.phaseDetail = "正在自动签发 HTTPS 证书，首次约 15–30 秒…";
    }
    this._wakeTailscaleRecheckWaiters();
    this.emitState();
    return { ok: true, snapshot: this.getSnapshot() };
  }

  async installTailscaleFunnelExtension(options = {}) {
    if (this._tailscaleDownloadPromise) {
      return await this._tailscaleDownloadPromise;
    }
    const runInstall = async () => {
      this.tailscaleDownloadState = {
        downloading: true,
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        stage: "downloading",
        message: "正在准备下载 Tailscale Funnel 扩展包",
        error: "",
      };
      this.emitState();
      try {
        const binPath = await ensureTsfunnelBinary({
          binDir: this.binDir,
          dataDir: this.dataDir,
          env: this.getTsfunnelEnv(),
          baseUrl: options.baseUrl,
          downloadUrl: options.downloadUrl,
          checksumsUrl: options.checksumsUrl,
          expectedSha256: options.expectedSha256,
          fetchFn: options.fetchFn,
          onProgress: (prog = {}) => {
            this.tailscaleDownloadState = {
              downloading: prog.stage !== "ready",
              progress: Number(prog.percent) || 0,
              downloadedBytes: Number(prog.downloadedBytes) || 0,
              totalBytes: Number(prog.totalBytes) || 0,
              stage: String(prog.stage || "downloading"),
              message: String(prog.message || ""),
              error: "",
            };
            this.emitState();
          },
        });
        this.tailscaleDownloadState = {
          downloading: false,
          progress: 100,
          downloadedBytes: this.tailscaleDownloadState.downloadedBytes,
          totalBytes: this.tailscaleDownloadState.totalBytes,
          stage: "ready",
          message: "Tailscale Funnel 扩展包已就绪",
          error: "",
        };
        this.saveSettings({ tailscaleEnabled: true });
        this.emitState();
        return { ok: true, path: binPath, ...this.getTailscaleFunnelStatus(), snapshot: this.getSnapshot() };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.tailscaleDownloadState = {
          downloading: false,
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          stage: "error",
          message: "",
          error: msg,
        };
        this.emitState();
        throw err;
      }
    };

    const p = runInstall().finally(() => {
      if (this._tailscaleDownloadPromise === p) {
        this._tailscaleDownloadPromise = null;
      }
    });
    this._tailscaleDownloadPromise = p;
    return await p;
  }

  async removeTailscaleFunnelExtension({ removeState = false } = {}) {
    if (
      (this.activeProvider === "tailscale_funnel" || this.settings.tunnelProvider === "tailscale_funnel") &&
      this.phase !== "idle"
    ) {
      await this.stopSession();
    }
    const res = removeTsfunnelBinary({
      dataDir: this.dataDir,
      removeState: Boolean(removeState),
      stateDir: this.tsfunnelStateDir,
    });
    const patch = { tailscaleEnabled: false };
    if (this.settings.tunnelProvider === "tailscale_funnel") {
      patch.tunnelProvider = "auto";
    }
    if (removeState) {
      patch.tailscaleLastFqdn = "";
    }
    this.saveSettings(patch);
    this.resetTailscaleStateForUi();
    if (removeState) {
      this.tailscaleState.fqdn = "";
      this.tailscaleState.tailscaleIPs = [];
      this.tailscaleState.coldStartNote = false;
    }
    this.emitState();
    return { ...res, ...this.getTailscaleFunnelStatus(), snapshot: this.getSnapshot() };
  }

  classifyTailscaleWarmupError(err) {
    const parts = [
      err?.code,
      err?.cause?.code,
      err?.message,
      err?.cause?.message,
    ]
      .filter(Boolean)
      .map((s) => String(s));
    const joined = parts.join(" ");
    if (
      /\b(ENOTFOUND|EAI_AGAIN|ESERVFAIL|NXDOMAIN)\b/i.test(joined) ||
      /getaddrinfo|could not resolve|dns/i.test(joined)
    ) {
      return "dns_provisioning";
    }
    return "cert_provisioning";
  }

  async warmUpTailscaleFunnelPublicEndpoint(gen, origin, child, options = {}) {
    const interactiveGuide = options.interactiveGuide !== false;
    const pollMs = Math.max(10, Number(options.pollIntervalMs) || this.tsfunnelWarmupPollMs || 3000);
    const initialWindowMs = Math.max(
      pollMs,
      Number(options.warmupTimeoutMs) || this.tsfunnelWarmupTimeoutMs || 75000
    );
    const probeFn =
      typeof options.probeFn === "function"
        ? options.probeFn
        : typeof this.tsfunnelProbeFn === "function"
        ? this.tsfunnelProbeFn
        : async (targetUrl, { signal } = {}) => {
            const resp = await this.fetchPublic(targetUrl, {
              method: "GET",
              redirect: "manual",
              signal,
            });
            await resp.body?.cancel?.().catch(() => {});
            return { ok: resp.status >= 200 && resp.status < 300, status: resp.status };
          };

    const waitNextPollOrRecheck = (delayMs) =>
      new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this._tailscaleRecheckWaiters.delete(finish);
          resolve();
        };
        this._tailscaleRecheckWaiters.add(finish);
        const timer = setTimeout(finish, delayMs);
        timer.unref?.();
      });

    const waitManualRecheck = () =>
      new Promise((resolve) => {
        const finish = () => {
          this._tailscaleRecheckWaiters.delete(finish);
          resolve();
        };
        this._tailscaleRecheckWaiters.add(finish);
      });

    const isChildDead = () =>
      !child || child.exitCode !== null || child.signalCode !== null;

    let windowDeadline = Date.now() + initialWindowMs;
    let attempt = 0;

    while (this.generation === gen && !this.disposed) {
      if (isChildDead()) {
        throw new Error("Tailscale Funnel 进程在公网域名预热期间退出");
      }

      attempt += 1;
      let probeOk = false;
      let nextStep = "cert_provisioning";
      let lastDetail = "";

      try {
        const res = await probeFn(`${origin}/health`, {
          signal: AbortSignal.timeout(5000),
          attempt,
        });
        if (res && (res.ok || (Number(res.status) >= 200 && Number(res.status) < 300))) {
          probeOk = true;
        } else {
          lastDetail = res?.status ? `HTTP ${res.status}` : "probe not ready";
          nextStep = "cert_provisioning";
        }
      } catch (err) {
        lastDetail = err?.cause?.message || err?.message || "probe error";
        nextStep = this.classifyTailscaleWarmupError(err);
      }

      if (this.generation !== gen || this.disposed) return false;
      if (probeOk) {
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "ready",
          authUrl: "",
          errorCode: "",
          errorMessage: "",
          probeAttempt: attempt,
          lastProbeAt: new Date().toISOString(),
          coldStartNote: attempt > 1 || Boolean(this.tailscaleState?.coldStartNote),
        };
        this.emitState();
        return true;
      }

      if (Date.now() >= windowDeadline) {
        if (!interactiveGuide) {
          throw new Error(`Tailscale Funnel 公网域名或 HTTPS 证书尚未就绪 (${lastDetail || nextStep})`);
        }
        this.tailscaleState = {
          ...this.tailscaleState,
          step: "cert_pending",
          authUrl: "",
          errorCode: "cert_pending",
          errorMessage: lastDetail,
          probeAttempt: attempt,
          lastProbeAt: new Date().toISOString(),
          guidanceActive: true,
          coldStartNote: true,
        };
        this.phaseDetail = "域名/证书仍在生效中";
        this.emitState();
        await waitManualRecheck();
        if (this.generation !== gen || this.disposed) return false;
        windowDeadline = Date.now() + Math.min(initialWindowMs, 35000);
        continue;
      }

      this.tailscaleState = {
        ...this.tailscaleState,
        step: nextStep,
        authUrl: "",
        errorCode: "",
        errorMessage: "",
        probeAttempt: attempt,
        lastProbeAt: new Date().toISOString(),
        guidanceActive: Boolean(interactiveGuide),
        coldStartNote: true,
      };
      this.phaseDetail =
        nextStep === "dns_provisioning"
          ? "正在签发公网域名…"
          : "正在自动签发 HTTPS 证书，首次约 15–30 秒…";
      this.emitState();

      await waitNextPollOrRecheck(pollMs);
    }
    return false;
  }

  async spawnTailscaleFunnelTunnel(gen, port, options = {}) {
    const interactiveGuide = options.interactiveGuide !== false;
    const hostname = this.getEffectiveTsfunnelHostname();
    const tsLease = this.acquireFixedTunnelLease("tailscale_funnel", {
      tsHostname: hostname,
      tsStateDir: this.tsfunnelStateDir,
    }, port);
    let tsBin = resolveTsfunnelBinary({
      binDir: this.binDir,
      dataDir: this.dataDir,
      env: this.getTsfunnelEnv(),
    });
    if (!tsBin) {
      if (!interactiveGuide) {
        throw new Error("未安装 Tailscale Funnel 扩展包");
      }
      this.phaseDetail = "正在下载 Tailscale Funnel 扩展包";
      this.emitState();
      const installed = await this.installTailscaleFunnelExtension();
      tsBin = installed.path;
    }
    if (this.generation !== gen) return "";

    fs.mkdirSync(this.tsfunnelStateDir, { recursive: true });
    await this.reapStaleConfigProcesses(this.tsfunnelStateDir).catch(() => {});
    if (this.generation !== gen) return "";

    this.tailscaleState = {
      step: "idle",
      authUrl: "",
      fqdn: String(this.settings?.tailscaleLastFqdn || "").trim(),
      tailscaleIPs: [],
      errorCode: "",
      errorMessage: "",
      probeAttempt: 0,
      lastProbeAt: "",
      guidanceActive: false,
      coldStartNote: false,
    };
    this.phaseDetail = "正在连接 Tailscale 网络";
    this.emitState();

    const tsProxyUrl = await this.resolveCloudflareControlPlaneProxy();
    if (this.generation !== gen) return "";
    const tsEnv = buildCloudflareControlPlaneEnv(process.env, {
      proxyUrl: tsProxyUrl,
      cleanEnvFn: buildCleanTunnelEnv,
    });
    const tsAuthKey = String(this.settings?.tailscaleAuthKey || process.env.TS_AUTHKEY || "").trim();
    if (tsAuthKey) {
      tsEnv.TS_AUTHKEY = tsAuthKey;
    }

    const spawned = await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      let startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("Tailscale Funnel 启动超时，请检查网络连接"));
        }
      }, this.tsfunnelStartupTimeoutMs);

      const clearStartupTimer = () => {
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimer = null;
        }
      };

      const args = [
        "--hostname",
        hostname,
        "--state-dir",
        this.tsfunnelStateDir,
        "--target",
        `http://127.0.0.1:${port}`,
        "--retry-interval",
        "3s",
      ];

      child = this.tsfunnelSpawnFn(tsBin, args, {
        cwd: this.dataDir,
        env: tsEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this._registerTunnelChild(child);
      tsLease?.renew?.({ childPid: child.pid, port });
      options.onChild?.(child);

      let lastErrMsg = "";

      const handleEvent = (ev) => {
        if (!ev || typeof ev !== "object" || this.generation !== gen) return;
        if (ev.event === "auth_url" && ev.url) {
          clearStartupTimer();
          if (!interactiveGuide) {
            if (!settled) {
              settled = true;
              void this._terminateChildInstance(child);
              reject(new Error("Tailscale 尚未完成登录授权"));
            }
            return;
          }
          this.tailscaleState = {
            ...this.tailscaleState,
            step: "auth_login",
            authUrl: String(ev.url).trim(),
            errorCode: "",
            errorMessage: "",
            guidanceActive: true,
          };
          this.phaseDetail = "请在浏览器登录 Tailscale 账号";
          this.emitState();
          return;
        }

        if (ev.event === "connected") {
          const fqdn = String(ev.fqdn || "").trim().replace(/\.$/, "");
          const ips = Array.isArray(ev.tailscaleIPs) ? ev.tailscaleIPs : [];
          this.tailscaleState = {
            ...this.tailscaleState,
            fqdn: fqdn || this.tailscaleState.fqdn,
            tailscaleIPs: ips,
            authUrl: "",
          };
          if (fqdn && fqdn !== this.settings.tailscaleLastFqdn) {
            this.saveSettings({ tailscaleLastFqdn: fqdn, tailscaleEnabled: true });
          }
          this.phaseDetail = "正在检测 Tailscale HTTPS 与 Funnel 状态";
          this.emitState();
          return;
        }

        if (ev.event === "error") {
          const code = String(ev.code || "other").trim();
          const msg = String(ev.message || "").trim();
          if (msg) lastErrMsg = msg;
          if (code === "https_disabled" || code === "funnel_disabled") {
            clearStartupTimer();
            if (!interactiveGuide) {
              if (!settled) {
                settled = true;
                void this._terminateChildInstance(child);
                reject(new Error(msg || `Tailscale Funnel 未就绪 (${code})`));
              }
              return;
            }
            const step = code === "https_disabled" ? "enable_https" : "enable_funnel";
            this.tailscaleState = {
              ...this.tailscaleState,
              step,
              authUrl: "",
              errorCode: code,
              errorMessage: msg,
              probeAttempt: (Number(this.tailscaleState?.probeAttempt) || 0) + 1,
              lastProbeAt: new Date().toISOString(),
              guidanceActive: true,
            };
            this.phaseDetail =
              code === "https_disabled"
                ? "请在 Tailscale 控制台开启 MagicDNS 与 HTTPS"
                : "请在 Tailscale 控制台开启 Funnel 权限";
            this.emitState();
            return;
          }
          if (!settled) {
            settled = true;
            clearStartupTimer();
            void this._terminateChildInstance(child);
            reject(new Error(msg || "Tailscale Funnel 启动失败"));
          }
          return;
        }

        if (ev.event === "ready" && ev.url) {
          clearStartupTimer();
          let origin = "";
          let fqdn = "";
          try {
            const parsed = new URL(String(ev.url).trim());
            origin = parsed.origin;
            fqdn = parsed.hostname;
          } catch {}
          if (!origin) return;
          child._tunnelRegistered = true;
          this.tailscaleState = {
            ...this.tailscaleState,
            fqdn: fqdn || this.tailscaleState.fqdn,
            authUrl: "",
            errorCode: "",
            errorMessage: "",
          };
          if (fqdn) {
            this.saveSettings({ tailscaleLastFqdn: fqdn, tailscaleEnabled: true });
          }
          if (!settled) {
            settled = true;
            resolve({ origin, child });
          }
        }
      };

      let prevLoggedSignature = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const trimmed = String(line || "").trim();
        if (!trimmed) return;
        if (trimmed.startsWith("{")) {
          try {
            const ev = JSON.parse(trimmed);
            if (ev && typeof ev === "object" && ev.event) {
              const sig = `${ev.event}:${ev.code || ""}:${ev.url || ""}`;
              if (sig !== prevLoggedSignature) {
                prevLoggedSignature = sig;
              }
              handleEvent(ev);
              return;
            }
          } catch {}
        }
        if (/error|failed|denied|timeout/i.test(trimmed)) {
          lastErrMsg = trimmed;
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearStartupTimer();
          reject(new Error(`启动 localmcp-tsfunnel 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        this._wakeTailscaleRecheckWaiters();
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearStartupTimer();
          reject(
            new Error(
              lastErrMsg
                ? `Tailscale Funnel 退出: ${lastErrMsg.slice(0, 120)}`
                : `Tailscale Funnel 意外退出 (code=${code ?? 1})`
            )
          );
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "tailscale_funnel", "Tailscale Funnel 隧道已断开");
        }
      });
    });

    if (this.generation !== gen) {
      await this.killTunnelOnly();
      return "";
    }

    await this.warmUpTailscaleFunnelPublicEndpoint(gen, spawned.origin, spawned.child, {
      interactiveGuide,
      warmupTimeoutMs: options.warmupTimeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      probeFn: options.probeFn,
    });
    if (this.generation !== gen) {
      await this.killTunnelOnly();
      return "";
    }
    return spawned.origin;
  }

  _getConnectCopy() {
    try {
      return this._uiCopyMod?.getUiCopy?.(this.settings?.language || "auto")?.desktop?.connect || null;
    } catch {
      return null;
    }
  }

  scheduleTunnelReconnect(gen, provider, reason) {
    if (this.generation !== gen) return;
    this.stopTunnelWatchdog();
    const targetMode = this.settings.tunnelProvider === "auto" ? "auto" : provider;
    const delays = this.reconnectDelaysMs || [2000, 4000, 8000, 16000, 30000, 60000];
    const attempt = (this.reconnectAttempt || 0) + 1;
    const connectCopy = this._getConnectCopy();
    if (attempt > delays.length) {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
      this.phase = "error";
      this.phaseDetail = "";
      const exhaustedTpl = connectCopy?.reconnectExhausted || "自动重连失败 ({max}/{max})";
      this.errorMessage = `${reason}（${exhaustedTpl.replace(/\{max\}/g, String(delays.length))}）`;
      void this.cleanupChildrenOnly();
      this.emitState();
      return;
    }
    this.reconnectAttempt = attempt;
    const baseWaitMs = delays[attempt - 1];
    const jitterFactor =
      this.reconnectJitterRatio > 0 ? 1 + (Math.random() * 2 - 1) * this.reconnectJitterRatio : 1;
    const waitMs = Math.max(10, Math.round(baseWaitMs * jitterFactor));
    const waitSec = Math.max(1, Math.round(waitMs / 1000));
    this.reconnectWaitSec = waitSec;
    this.phase = "connecting";
    const reconnectTpl = connectCopy?.reconnecting || "重连 {attempt}/{max} · {sec}s";
    this.phaseDetail = reconnectTpl
      .replace("{attempt}", String(attempt))
      .replace("{max}", String(delays.length))
      .replace("{sec}", String(waitSec));
    this.writeAppLog(
      "warn",
      `Scheduling tunnel reconnect (${targetMode}, attempt ${attempt}/${delays.length}, base=${baseWaitMs}ms, wait=${waitMs}ms): ${reason}`
    );
    this.emitState();

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.generation !== gen || !this.sessionPort) return;
      try {
        await this.killTunnelOnly();
        if (this.generation !== gen || !this.sessionPort) return;
        const origin = await this.connectAndVerifyTunnel(targetMode, gen, this.sessionPort, this.sessionSecret);
        if (this.generation !== gen) {
          await this.killTunnelOnly();
          return;
        }
        this.reconnectAttempt = 0;
        this.reconnectWaitSec = 0;
        this.publicOrigin = origin;
        this.writeSessionEnvFile(this.sessionPort, this.sessionSecret, {
          tunnelMode: this.activeProvider || "cloudflare_quick",
          publicMcpUrl: origin ? `${origin}/mcp` : "",
        });
        await this.notifyBackendReload(this.sessionPort, this.sessionSecret);
        this.phase = "connected";
        this.phaseDetail = "";
        this.errorMessage = "";
        this.startTunnelWatchdog(gen);
        this.writeAppLog("info", `Tunnel auto-reconnected on ${origin} (${this.activeProvider})`);
        this.emitState();
      } catch (err) {
        await this.killTunnelOnly();
        if (this.generation !== gen) return;
        this.scheduleTunnelReconnect(gen, targetMode, err.message || reason);
      }
    }, waitMs);
    this.reconnectTimer.unref?.();
  }

  async spawnTunnlGgTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();
    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("Tunnl.gg 隧道建立超时，请检查网络"));
        }
      }, 30000);

      child = spawn(
        sshBin,
        [
          "-n",
          "-T",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-R",
          `80:127.0.0.1:${port}`,
          "proxy.tunnl.gg",
        ],
        {
          cwd: this.dataDir,
          env: buildCleanTunnelEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this._registerTunnelChild(child);

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/[a-zA-Z0-9.-]+\.tunnl\.gg\b/);
        if (match && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Tunnl.gg 通道退出 (code=${code ?? 1})`));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "tunnl_gg", "Tunnl.gg 通道已断开");
        }
      });
    });
  }

  async spawnCloudflareAuthTunnel(gen, port, options = {}) {
    const protocol = options.protocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    const markControlPlaneError = (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err || "Cloudflare 控制面准备失败"));
      wrapped.cfControlPlaneError = true;
      wrapped.cfEnteredTunnelRun = false;
      return wrapped;
    };

    const defaultCfPrefix = this._suggestedCfPrefix || this.getDefaultCfAuthPrefix();
    let tunnelName = String(this.settings.cfAuthTunnelName || "mcp-local-control").trim() || "mcp-local-control";
    const initialHostname = resolveEffectiveCfHostname(this.settings, { defaultPrefix: defaultCfPrefix });
    let cfLease = initialHostname
      ? this.acquireFixedTunnelLease(
          "cloudflare_auth",
          {
            hostname: initialHostname,
            cfTunnelName: tunnelName,
          },
          port
        )
      : null;

    if (!this.hasCloudflareCert()) {
      this.phaseDetail = "请在浏览器中点击授权 (仅此一次)";
      this.emitState();
      try {
        const authRes = await this.authorizeCloudflareLogin();
        if (authRes?.canceled) {
          const cancelErr = new Error("已取消 Cloudflare 授权");
          cancelErr.canceled = true;
          throw cancelErr;
        }
      } catch (err) {
        if (err?.canceled) throw err;
        throw markControlPlaneError(err);
      }
      if (this.generation !== gen) return "";
    }

    if (this.hasCloudflareCert() && !normalizeCfAuthZoneName(this.settings.cfAuthZoneName)) {
      try {
        await this.resolveCloudflareZoneInfo();
      } catch {}
      if (this.generation !== gen) return "";
    }

    const hostname = resolveEffectiveCfHostname(this.settings, { defaultPrefix: defaultCfPrefix });
    if (!hostname) {
      throw markControlPlaneError(new Error("请在设置中填写一次绑定域名"));
    }
    const authorizedZone = normalizeCfAuthZoneName(this.settings.cfAuthZoneName);
    if (authorizedZone && hostname !== authorizedZone && !hostname.endsWith(`.${authorizedZone}`)) {
      throw markControlPlaneError(
        new Error(
          `绑定域名 ${hostname} 不属于当前已授权的 Cloudflare 域名（${authorizedZone}），请修改前缀/域名或点击「重新授权域名」`
        )
      );
    }
    if (!cfLease || hostname !== initialHostname) {
      cfLease = this.acquireFixedTunnelLease(
        "cloudflare_auth",
        {
          hostname,
          cfTunnelName: tunnelName,
        },
        port
      );
    }

    const cfBin = this.resolveCloudflaredBinary();
    const cfDir = this.getCloudflareConfigDir();
    const certMeta = this.readCloudflareCertMeta();
    const isActiveTunnel = (t) => Boolean(t?.id) && (!t.deleted_at || String(t.deleted_at).startsWith("0001-01-01"));
    const hasLocalCred = (id) => Boolean(id) && this.isValidCloudflareCredentialsFile(path.join(cfDir, `${id}.json`), id);
    const liveProxyUrl = await this.resolveCloudflareControlPlaneProxy();
    const cfEnv = buildCloudflareControlPlaneEnv(process.env, {
      proxyUrl: liveProxyUrl,
      cleanEnvFn: buildCleanTunnelEnv,
    });

    let tunnelId = "";
    let credFile = "";
    let usedFastCache = false;
    if (!options.bypassTunnelCache) {
      const cachedAuth = this.getReusableCloudflareAuthTunnelState(tunnelName, hostname, certMeta);
      if (cachedAuth) {
        tunnelId = cachedAuth.tunnelId;
        credFile = cachedAuth.credentialsFile;
        usedFastCache = true;
        this.writeAppLog(
          "info",
          `Cloudflare auth fast-reconnect reusing cached tunnel ${tunnelName} (${tunnelId}) for ${hostname}`
        );
      }
    }

    if (!usedFastCache) {
      this.phaseDetail = "正在准备 Cloudflare 命名隧道";
      this.emitState();
      const controlProxyUrl = liveProxyUrl;

      let activeTunnels = [];
      let listFailedErr = null;
      try {
        const { stdout } = await this.execCloudflareControlPlane(
          cfBin,
          ["tunnel", "list", "--output", "json"],
          { timeout: 12000, proxyUrl: controlProxyUrl }
        );
        const rawOut = String(stdout || "");
        const arrIdx = rawOut.indexOf("[");
        const parsed = arrIdx >= 0 ? JSON.parse(rawOut.slice(arrIdx)) : null;
        if (!Array.isArray(parsed)) {
          throw new Error("Cloudflare tunnel list 返回格式无效");
        }
        activeTunnels = parsed.filter(isActiveTunnel);
      } catch (err) {
        listFailedErr = err instanceof Error ? err : new Error(String(err || "tunnel list failed"));
      }

      if (listFailedErr) {
        const localFallback = this.findLocalCloudflareAuthFallback(tunnelName, cfDir, {
          bypassTunnelCache: Boolean(options.bypassTunnelCache),
        });
        if (localFallback) {
          tunnelId = localFallback.tunnelId;
          credFile = localFallback.credentialsFile;
          this.writeAppLog(
            "warn",
            `Cloudflare tunnel list failed (${listFailedErr.message}); reusing local cached tunnel ${tunnelName} (${tunnelId}) without calling tunnel create`
          );
        } else {
          const detail = String(listFailedErr.stderr || listFailedErr.message || "网络超时").trim().slice(0, 120);
          const netErr = markControlPlaneError(
            new Error(`查询 Cloudflare 命名隧道列表失败，请检查网络后重试: ${detail}`)
          );
          netErr.cfRetryable = true;
          netErr.cause = listFailedErr;
          throw netErr;
        }
      } else {
        const exactMatch = activeTunnels.find((t) => t.name === tunnelName && hasLocalCred(t.id));
        if (exactMatch) {
          tunnelId = exactMatch.id;
        } else {
          const hostSlug = String(os.hostname() || "")
            .toLowerCase()
            .replace(/\.local$/i, "")
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 20);
          const hostTunnelName = hostSlug ? `mcp-local-control-${hostSlug}` : "";
          const hostMatch = hostTunnelName
            ? activeTunnels.find((t) => t.name === hostTunnelName && hasLocalCred(t.id))
            : null;
          if (hostMatch) {
            tunnelName = hostTunnelName;
            tunnelId = hostMatch.id;
            this.saveSettings({ cfAuthTunnelName: tunnelName });
          }
        }

        if (!tunnelId) {
          const remoteNames = new Set(activeTunnels.map((t) => t.name));
          if (remoteNames.has(tunnelName)) {
            const hostSlug =
              String(os.hostname() || "host")
                .toLowerCase()
                .replace(/\.local$/i, "")
                .replace(/[^a-z0-9-]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 18) || "host";
            let candidate = `mcp-local-control-${hostSlug}`;
            if (remoteNames.has(candidate)) {
              candidate = `mcp-local-control-${hostSlug}-${crypto.randomBytes(2).toString("hex")}`;
            }
            tunnelName = candidate;
          }

          try {
            const { stdout, stderr } = await this.execCloudflareControlPlane(
              cfBin,
              ["tunnel", "create", tunnelName],
              { timeout: 15000, proxyUrl: controlProxyUrl }
            );
            const m = `${stdout}\n${stderr}`.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (!m) throw new Error("创建 Cloudflare 命名隧道失败");
            tunnelId = m[1];
            if (tunnelName !== this.settings.cfAuthTunnelName) {
              this.saveSettings({ cfAuthTunnelName: tunnelName });
            }
          } catch (err) {
            throw markControlPlaneError(err);
          }
        }
      }

      this.phaseDetail = "正在绑定 DNS 域名";
      this.emitState();

      try {
        await this.execCloudflareControlPlane(
          cfBin,
          ["tunnel", "route", "dns", "--overwrite-dns", tunnelId, hostname],
          { timeout: 15000, proxyUrl: controlProxyUrl }
        );
      } catch (routeErr) {
        const classified = classifyCloudflareDnsRouteError(routeErr, {
          hostname,
          zoneName: authorizedZone,
        });
        if (!classified.benign) {
          const wrapped = markControlPlaneError(new Error(classified.message));
          wrapped.cause = routeErr;
          throw wrapped;
        }
      }
    }

    this.phaseDetail = "正在启动 Cloudflare 授权隧道";
    this.emitState();

    credFile = credFile || path.join(cfDir, `${tunnelId}.json`);
    if (!this.isValidCloudflareCredentialsFile(credFile, tunnelId)) {
      throw markControlPlaneError(new Error(`缺少或无效的隧道凭证文件: ${path.basename(credFile)}`));
    }
    cfLease = this.acquireFixedTunnelLease("cloudflare_auth", {
      hostname,
      cfTunnelId: tunnelId,
      cfTunnelName: tunnelName,
    }, port);
    const cfgPath = path.join(this.artifactDir, "cf-auth-session.yml");
    let metricsPort = 0;
    try {
      const yml = [
        `# tunnel-name: ${tunnelName}`,
        `tunnel: ${tunnelId}`,
        `credentials-file: ${credFile.replace(/\\/g, "/")}`,
        `protocol: ${protocol}`,
        "no-autoupdate: true",
        "ingress:",
        `  - hostname: ${hostname}`,
        `    service: http://127.0.0.1:${port}`,
        "  - service: http_status:404",
        "",
      ].join(os.EOL);
      fs.writeFileSync(cfgPath, yml, "utf8");
      await this.reapStaleConfigProcesses(cfgPath);
      if (this.generation !== gen) return "";

      metricsPort = await this.pickFreeMetricsPort();
      if (this.generation !== gen) return "";
    } catch (err) {
      throw markControlPlaneError(err);
    }

    const defaultRegisterTimeoutMs =
      protocol === "auto"
        ? Math.min(
            this.cfAuthRegisterTimeoutMs || 25000,
            this.cfAutoProbeTimeoutMs || CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
          )
        : this.cfAuthRegisterTimeoutMs || 25000;
    const registerTimeoutMs =
      Number(options.registerTimeoutMs) > 0 ? Number(options.registerTimeoutMs) : defaultRegisterTimeoutMs;

    const runTunnelProcess = () =>
      new Promise((resolve, reject) => {
        let settled = false;
        let child = null;
        let lastErrLine = "";
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            void this._terminateChildInstance(child);
            const timeoutErr = new Error("Cloudflare 授权隧道注册超时");
            timeoutErr.cfTimeout = true;
            timeoutErr.cfEnteredTunnelRun = true;
            timeoutErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
            timeoutErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
            timeoutErr.cfLastErrLine = lastErrLine;
            reject(timeoutErr);
          }
        }, registerTimeoutMs);

        child = spawn(
          cfBin,
          ["tunnel", "--config", cfgPath, "--protocol", protocol, "--no-autoupdate", "--metrics", `127.0.0.1:${metricsPort}`, "run"],
          {
            cwd: this.dataDir,
            env: cfEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          }
        );
        child._cfProtocol = protocol;
        child._cfQuicFailure = false;
        child._cfEnteredTunnelRun = true;
        child._cfMetricsCandidateOrigin = `http://127.0.0.1:${metricsPort}`;
        this._registerTunnelChild(child);
        cfLease?.renew?.({ childPid: child.pid, port });
        options.onChild?.(child);

        this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
          const metricsOrigin = parseCloudflaredMetricsOrigin(line);
          if (metricsOrigin) {
            child._cfMetricsOrigin = metricsOrigin;
          }
          if (/failed to dial (?:a )?quic|quic:\s*timeout|no recent network activity|udp.*blocked/i.test(line)) {
            child._cfQuicFailure = true;
          }
          if (/failed|error|ERR|FTL|unauthorized|invalid|timeout|not found|deleted|does not exist/i.test(line)) {
            lastErrLine = line.trim();
          }
          if (usedFastCache && !settled && !child._tunnelRegistered && isCloudflareAuthInvalidCacheError(line)) {
            settled = true;
            clearTimeout(timer);
            void this._terminateChildInstance(child);
            const staleErr = new Error(`Cloudflare 缓存隧道或凭证已失效: ${line.trim().slice(0, 100)}`);
            staleErr.cfEnteredTunnelRun = true;
            staleErr.cfTunnelRegistered = false;
            staleErr.cfQuicFailure = false;
            staleErr.cfLastErrLine = line.trim();
            staleErr.cfStaleAuthCache = true;
            reject(staleErr);
            return;
          }
          if (line.includes("Registered tunnel connection") && !settled) {
            child._tunnelRegistered = true;
            child._cfAuthTunnelInfo = {
              tunnelName,
              tunnelId,
              credentialsFile: credFile,
              hostname,
              certZoneId: certMeta?.zoneID || "",
              certAccountId: certMeta?.accountID || "",
            };
            settled = true;
            clearTimeout(timer);
            resolve(`https://${hostname}`);
          }
        });

        child.once("error", (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const spawnErr = new Error(`启动 cloudflared 失败: ${err.message}`);
            spawnErr.cfEnteredTunnelRun = true;
            spawnErr.cfLastErrLine = lastErrLine;
            reject(spawnErr);
          }
        });

        child.once("exit", (code) => {
          const wasCurrent = this.tunnelChild === child;
          this.trackedTunnelChildren?.delete(child);
          if (wasCurrent) {
            this.tunnelChild = null;
          }
          if (this.generation !== gen) return;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const detail = lastErrLine ? `: ${lastErrLine.slice(0, 90)}` : "";
            const exitErr = new Error(`Cloudflare 授权隧道退出 (code=${code ?? 1})${detail}`);
            exitErr.cfEnteredTunnelRun = true;
            exitErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
            exitErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
            exitErr.cfLastErrLine = lastErrLine;
            reject(exitErr);
          } else if (wasCurrent && this.phase === "connected") {
            this.scheduleTunnelReconnect(gen, "cloudflare_auth", "Cloudflare 授权隧道已断开");
          }
        });
      });

    try {
      return await runTunnelProcess();
    } catch (runErr) {
      const runMsg = `${runErr?.message || ""}\n${runErr?.cfLastErrLine || ""}`;
      if (
        usedFastCache &&
        !options.bypassTunnelCache &&
        this.generation === gen &&
        !runErr?.cfTunnelRegistered &&
        (runErr?.cfStaleAuthCache || isCloudflareAuthInvalidCacheError(runMsg))
      ) {
        this.writeAppLog(
          "warn",
          `Cloudflare auth fast-reconnect failed (${runErr?.message || runMsg}); clearing cached tunnel state and falling back to full setup`
        );
        this.clearCloudflareAuthTunnelState();
        await this.killTunnelOnly();
        if (this.generation !== gen) return "";
        return await this.spawnCloudflareAuthTunnel(gen, port, {
          ...options,
          bypassTunnelCache: true,
        });
      }
      throw runErr;
    }
  }

  async spawnLocalhostRunTunnel(gen, port) {
    const sshBin = this.resolveSshBinary();

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          reject(new Error("localhost.run 连接超时, 请检查 2222 端口或网络"));
        }
      }, 25000);

      child = spawn(
        sshBin,
        [
          "-p",
          "2222",
          "-o",
          "StrictHostKeyChecking=no",
          "-o",
          process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null",
          "-o",
          "ServerAliveInterval=30",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "ExitOnForwardFailure=yes",
          "-T",
          "-R",
          `80:127.0.0.1:${port}`,
          "nokey@localhost.run",
        ],
        {
          cwd: this.dataDir,
          env: buildCleanTunnelEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      this._registerTunnelChild(child);

      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const match = line.match(/https:\/\/(?!(?:admin|www|docs)\.)[a-zA-Z0-9.-]+\.(?:lhr\.life|localhost\.run)\b/i);
        if (match && !settled) {
          child._tunnelRegistered = true;
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 ssh 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`localhost.run 通道退出 (code=${code ?? 1})`));
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "localhost_run", "localhost.run 临时隧道已断开");
        }
      });
    });
  }

  async spawnQuickTunnelAndWaitOrigin(gen, port, options = {}) {
    const protocol = options.protocol === "http2" ? "http2" : CLOUDFLARE_TUNNEL_PROTOCOL;
    const cfBin = this.resolveCloudflaredBinary();
    const localUrl = `http://127.0.0.1:${port}`;
    let metricsPort = 0;
    try {
      metricsPort = await this.pickFreeMetricsPort();
    } catch (err) {
      const wrapped = err instanceof Error ? err : new Error(String(err || "获取本地端口失败"));
      wrapped.cfControlPlaneError = true;
      wrapped.cfEnteredTunnelRun = false;
      throw wrapped;
    }
    if (this.generation !== gen) return "";

    const defaultRegisterTimeoutMs =
      protocol === "auto"
        ? Math.min(
            this.cfQuickRegisterTimeoutMs || 35000,
            this.cfAutoProbeTimeoutMs || CLOUDFLARE_AUTO_PROBE_TIMEOUT_MS
          )
        : this.cfQuickRegisterTimeoutMs || 35000;
    const registerTimeoutMs =
      Number(options.registerTimeoutMs) > 0 ? Number(options.registerTimeoutMs) : defaultRegisterTimeoutMs;

    const quickProxyUrl = await this.resolveCloudflareControlPlaneProxy();
    if (this.generation !== gen) return "";
    const quickEnv = buildCloudflareControlPlaneEnv(process.env, {
      proxyUrl: quickProxyUrl,
      cleanEnvFn: buildCleanTunnelEnv,
    });

    return await new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void this._terminateChildInstance(child);
          const timeoutErr = new Error("申请 Cloudflare 临时隧道超时, 请检查网络或 DNS");
          timeoutErr.cfTimeout = true;
          timeoutErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
          timeoutErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
          reject(timeoutErr);
        }
      }, registerTimeoutMs);

      child = spawn(
        cfBin,
        ["tunnel", "--url", localUrl, "--protocol", protocol, "--no-autoupdate", "--metrics", `127.0.0.1:${metricsPort}`],
        {
          cwd: this.dataDir,
          env: quickEnv,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }
      );
      child._cfProtocol = protocol;
      child._cfQuicFailure = false;
      child._cfEnteredTunnelRun = true;
      child._cfMetricsCandidateOrigin = `http://127.0.0.1:${metricsPort}`;
      this._registerTunnelChild(child);
      options.onChild?.(child);

      let lastErrLine = "";
      this.pipeChildLogs("tunnel", gen, child, this.tunnelLogPath, (line) => {
        const metricsOrigin = parseCloudflaredMetricsOrigin(line);
        if (metricsOrigin) {
          child._cfMetricsOrigin = metricsOrigin;
        }
        if (/failed to dial (?:a )?quic|quic:\s*timeout|no recent network activity|udp.*blocked/i.test(line)) {
          child._cfQuicFailure = true;
        }
        if (/429|failed|error|ERR|FTL|no such host|timeout/i.test(line)) {
          lastErrLine = line.trim();
        }
        if (line.includes("Registered tunnel connection")) {
          child._tunnelRegistered = true;
        }
        const match = line.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0]);
        }
      });

      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动 cloudflared 失败: ${err.message}`));
        }
      });

      child.once("exit", (code) => {
        const wasCurrent = this.tunnelChild === child;
        this.trackedTunnelChildren?.delete(child);
        if (wasCurrent) {
          this.tunnelChild = null;
        }
        if (this.generation !== gen) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          let reason = `cloudflared 提前退出 (code=${code ?? 1})`;
          if (/429/.test(lastErrLine)) {
            reason = "CF 临时隧道限流 (429), 请稍后重试或切换出口 IP";
          } else if (lastErrLine) {
            reason = lastErrLine.slice(0, 72);
          }
          const exitErr = new Error(reason);
          exitErr.cfQuicFailure = Boolean(child?._cfQuicFailure);
          exitErr.cfTunnelRegistered = Boolean(child?._tunnelRegistered);
          reject(exitErr);
        } else if (wasCurrent && this.phase === "connected") {
          this.scheduleTunnelReconnect(gen, "cloudflare_quick", "Cloudflare 临时隧道已断开");
        }
      });
    });
  }

  async isLocalBackendHealthy(port = this.sessionPort, timeoutMs = 2000) {
    if (!port) return false;
    return await probeLoopbackHttpHealth(`http://127.0.0.1:${port}/health`, timeoutMs);
  }

  async pickFreeMetricsPort() {
    for (let port = 20241; port <= 20249; port += 1) {
      const probe = await this.isPortBindable(port, "127.0.0.1");
      if (probe.ok) return port;
    }
    return await this.pickFreePort({ min: 45100, max: 49999 });
  }

  getTunnelWatchdogPolicy(provider = this.activeProvider || this.settings.tunnelProvider) {
    const normalized = provider === "cloudflare" ? "cloudflare_quick" : String(provider || "").trim();
    if (normalized === "cloudflare_auth") {
      return {
        provider: "cloudflare_auth",
        tier: "fixed",
        intervalMs: this.tunnelWatchdogIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogFastRetryDelaysMs],
        checkLocalMetrics: true,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: true,
      };
    }
    if (normalized === "frp_custom" || normalized === "tailscale_funnel") {
      return {
        provider: normalized,
        tier: "fixed",
        intervalMs: this.tunnelWatchdogIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogFastRetryDelaysMs],
        checkLocalMetrics: false,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: true,
      };
    }
    if (normalized === "tunnl_gg" || normalized === "localhost_run") {
      return {
        provider: normalized,
        tier: "free_ssh",
        intervalMs: this.tunnelWatchdogSshIntervalMs,
        fastRetryDelaysMs: [...this.tunnelWatchdogQuickFastRetryDelaysMs],
        checkLocalMetrics: false,
        allowPublicTimeoutFailure: true,
        allowGateway502_503Failure: true,
        allowUnlockScreenTrigger: false,
      };
    }
    return {
      provider: "cloudflare_quick",
      tier: "free_ephemeral",
      intervalMs: this.tunnelWatchdogQuickIntervalMs,
      fastRetryDelaysMs: [...this.tunnelWatchdogQuickFastRetryDelaysMs],
      checkLocalMetrics: true,
      allowPublicTimeoutFailure: false,
      allowGateway502_503Failure: false,
      allowUnlockScreenTrigger: true,
    };
  }

  async probeCloudflaredMetrics(child = this.tunnelChild, { signal } = {}) {
    const confirmedOrigin = String(child?._cfMetricsOrigin || "").trim();
    const candidateOrigin = String(child?._cfMetricsCandidateOrigin || "").trim();
    const origin = confirmedOrigin || candidateOrigin;
    if (!origin) {
      return { available: false, ok: null, reason: "metrics_not_configured" };
    }
    const timeoutSignal = AbortSignal.timeout(this.tunnelWatchdogMetricsTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      const res = await fetch(`${origin}/ready`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: combinedSignal,
      });
      const text = await res.text().catch(() => "");
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {}
      }
      const hasReadyField = Boolean(
        data && typeof data === "object" && Object.prototype.hasOwnProperty.call(data, "readyConnections")
      );
      if (!confirmedOrigin && !hasReadyField) {
        return { available: false, ok: null, reason: "metrics_unexpected_response" };
      }
      if (child && !child._cfMetricsOrigin) {
        child._cfMetricsOrigin = origin;
      }
      const readyConnections =
        hasReadyField && Number.isFinite(Number(data.readyConnections)) ? Number(data.readyConnections) : null;
      if (res.status === 200 && (readyConnections === null || readyConnections > 0)) {
        return {
          available: true,
          ok: true,
          status: res.status,
          readyConnections: readyConnections ?? 1,
          origin,
        };
      }
      return {
        available: true,
        ok: false,
        status: res.status,
        readyConnections: readyConnections ?? 0,
        origin,
        reason: readyConnections === 0 ? "ready_connections_zero" : `metrics_http_${res.status}`,
      };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (confirmedOrigin) {
        return {
          available: true,
          ok: false,
          readyConnections: 0,
          origin,
          reason: `metrics_unreachable:${err?.code || err?.name || err?.message || "error"}`,
        };
      }
      return { available: false, ok: null, reason: "metrics_not_ready" };
    }
  }

  async probePublicHealth(origin, options = {}) {
    const cleanOrigin = String(origin || "").trim().replace(/\/+$/, "");
    if (!cleanOrigin) {
      return { ok: false, reason: "missing_public_origin" };
    }
    const provider = options.provider || this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = options.policy || this.getTunnelWatchdogPolicy(provider);
    const metrics = options.metrics || null;
    const localPort = options.localPort ?? this.sessionPort;
    const child = options.child !== undefined ? options.child : this.tunnelChild;
    const signal = options.signal || null;
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs || this.tunnelWatchdogProbeTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    try {
      const res = await this.fetchPublic(`${cleanOrigin}/health`, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": "localmcp-watchdog/1.0",
        },
        signal: combinedSignal,
      });
      await res.body?.cancel?.().catch(() => {});
      const status = res.status;

      if (status === 200) {
        return { ok: true, status: 200 };
      }
      if (status === 429) {
        return { ok: true, status: 429, rateLimited: true, reason: "http_429_rate_limited" };
      }
      if (status === 401 || status === 403 || status === 405) {
        return { ok: true, status, authProtected: true };
      }
      if (status === 530) {
        return { ok: false, status: 530, reason: "http_530" };
      }
      if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 526)) {
        if (policy.tier === "free_ephemeral" && !policy.allowGateway502_503Failure && metrics?.available && metrics.ok) {
          return {
            ok: true,
            status,
            jitterIgnored: true,
            reason: `quick_http_${status}_ignored_with_ready_metrics`,
          };
        }
        return { ok: false, status, reason: `http_${status}` };
      }
      if (status >= 500) {
        return { ok: false, status, reason: `http_${status}` };
      }
      return { ok: true, status };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const isTransport = isTunnelTransportError(err);
      if (policy.tier === "free_ephemeral" && !policy.allowPublicTimeoutFailure && isTransport) {
        return {
          ok: true,
          jitterIgnored: true,
          reason: `quick_transport_ignored:${err?.code || err?.name || "timeout"}`,
        };
      }
      const tunActive =
        options.tunActive !== undefined ? Boolean(options.tunActive) : Boolean(this.hasActiveTunInterfaceFn());
      if (tunActive && isTransport) {
        const childAlive = !child || (child.exitCode === null && child.signalCode === null);
        const localOk = await this.isLocalBackendHealthy(localPort);
        if (localOk && childAlive && (!metrics?.available || metrics.ok)) {
          return {
            ok: true,
            tunLoopbackSkipped: true,
            reason: "tun_transport_error_skipped",
          };
        }
      }
      const errTag =
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? "timeout"
          : err?.code || err?.message || "fetch_failed";
      return {
        ok: false,
        reason: `network_error:${errTag}`,
      };
    }
  }

  async probeTunnelLiveness({ provider, origin, policy, signal } = {}) {
    const resolvedProvider = provider || this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const resolvedPolicy = policy || this.getTunnelWatchdogPolicy(resolvedProvider);
    const resolvedOrigin = origin || this.publicOrigin;
    const child = this.tunnelChild;

    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return { ok: false, reason: "tunnel_process_exited" };
    }

    let metrics = null;
    if (resolvedPolicy.checkLocalMetrics) {
      metrics = await this.probeCloudflaredMetrics(child, { signal });
      if (metrics.available && !metrics.ok) {
        return {
          ok: false,
          reason: metrics.reason || "cloudflared_not_ready",
          readyConnections: metrics.readyConnections ?? 0,
          metrics,
        };
      }
    }

    const pub = await this.probePublicHealth(resolvedOrigin, {
      provider: resolvedPolicy.provider,
      policy: resolvedPolicy,
      metrics,
      localPort: this.sessionPort,
      child,
      signal,
    });
    return {
      ...pub,
      ...(metrics ? { readyConnections: metrics.readyConnections, metrics } : {}),
    };
  }

  startTunnelWatchdog(gen = this.generation) {
    this.stopTunnelWatchdog();
    if (
      this.disposed ||
      this.generation !== gen ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return;
    }
    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    this.tunnelWatchdogGen = gen;
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
    this.tunnelWatchdogLastReason = "";
    this.tunnelWatchdogLastResult = "";
    this.writeAppLog(
      "info",
      `[Watchdog] Started (${policy.provider}, tier=${policy.tier}, interval=${policy.intervalMs}ms, fastRetry=${policy.fastRetryDelaysMs.join("/")}ms)`
    );
    this._scheduleNextTunnelWatchdog(gen, this.tunnelWatchdogRunToken, policy.intervalMs, "periodic");
  }

  stopTunnelWatchdog() {
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (this.tunnelWatchdogAbortController) {
      try {
        this.tunnelWatchdogAbortController.abort();
      } catch {}
      this.tunnelWatchdogAbortController = null;
    }
    this.tunnelWatchdogRunToken = (this.tunnelWatchdogRunToken || 0) + 1;
    this.tunnelWatchdogGen = 0;
    this.tunnelWatchdogConsecutiveFailures = 0;
    this.tunnelWatchdogFirstFailAt = 0;
  }

  _scheduleNextTunnelWatchdog(gen, token, delayMs, trigger = "periodic") {
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (
      this.disposed ||
      this.generation !== gen ||
      this.tunnelWatchdogRunToken !== token ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return;
    }
    const safeDelay = Math.max(10, Number(delayMs) || 45000);
    this.tunnelWatchdogTimer = setTimeout(() => {
      this.tunnelWatchdogTimer = null;
      if (this.disposed || this.generation !== gen || this.tunnelWatchdogRunToken !== token) {
        return;
      }
      void this._runTunnelWatchdogProbe(gen, token, trigger);
    }, safeDelay);
    this.tunnelWatchdogTimer.unref?.();
  }

  async _runTunnelWatchdogProbe(gen, token, trigger = "periodic") {
    const isStale = () =>
      this.disposed ||
      this.generation !== gen ||
      this.tunnelWatchdogRunToken !== token ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin;

    if (isStale()) {
      return { checked: false, aborted: true };
    }

    if (this.backendHotSwapping) {
      this._scheduleNextTunnelWatchdog(gen, token, 2000, trigger);
      return { checked: false, skipped: true, reason: "backend_hot_swapping" };
    }

    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    const ac = new AbortController();
    this.tunnelWatchdogAbortController = ac;
    this.tunnelWatchdogInFlightTrigger = trigger;

    const runPromise = (async () => {
      try {
        const probe = await this.probeTunnelLiveness({
          gen,
          provider,
          origin: this.publicOrigin,
          policy,
          trigger,
          signal: ac.signal,
        });

        if (isStale()) {
          return { checked: false, aborted: true };
        }

        this.tunnelWatchdogLastCheckAt = Date.now();

        if (probe.ok) {
          const prevFailures = this.tunnelWatchdogConsecutiveFailures;
          this.tunnelWatchdogConsecutiveFailures = 0;
          this.tunnelWatchdogFirstFailAt = 0;
          this.tunnelWatchdogLastReason = probe.reason || "";
          this.tunnelWatchdogLastResult = probe.rateLimited
            ? "rate_limited_ignored"
            : probe.tunLoopbackSkipped
            ? "tun_skipped"
            : probe.jitterIgnored
            ? "jitter_ignored"
            : "healthy";

          if (prevFailures > 0) {
            this.writeAppLog(
              "info",
              `[Watchdog] Tunnel recovered on check #${prevFailures + 1} (${policy.provider}, trigger=${trigger}${probe.rateLimited ? ", 429_ignored" : ""}); anomaly state cleared`
            );
            if (prevFailures >= 2) {
              this.emitState();
            }
          } else if (trigger === "power_resume" || trigger === "unlock_screen") {
            this.writeAppLog(
              "info",
              `[Watchdog] Tunnel verified healthy after ${trigger} (${policy.provider}, ${this.publicOrigin})`
            );
          } else if (probe.rateLimited) {
            this.writeAppLog(
              "warn",
              `[Watchdog] Public probe received HTTP 429 (${policy.provider}); keeping active tunnel and skipping penalty`
            );
          }

          this._scheduleNextTunnelWatchdog(gen, token, policy.intervalMs, "periodic");
          return { checked: true, ok: true, ...probe };
        }

        const nextStrike = this.tunnelWatchdogConsecutiveFailures + 1;
        this.tunnelWatchdogConsecutiveFailures = nextStrike;
        if (nextStrike === 1) {
          this.tunnelWatchdogFirstFailAt = Date.now();
        }
        const reason = probe.reason || "probe_failed";
        this.tunnelWatchdogLastReason = reason;
        this.tunnelWatchdogLastResult = `failed_${nextStrike}`;
        const maxStrikes = policy.fastRetryDelaysMs.length + 1;

        if (nextStrike < maxStrikes) {
          const fastDelayMs = policy.fastRetryDelaysMs[nextStrike - 1];
          this.writeAppLog(
            "warn",
            `[Watchdog] Tunnel check #${nextStrike}/${maxStrikes} failed (${policy.provider}, trigger=${trigger}, reason=${reason}); scheduling fast recheck in ${fastDelayMs}ms`
          );
          if (nextStrike >= 2) {
            this.emitState();
          }
          this._scheduleNextTunnelWatchdog(gen, token, fastDelayMs, `fast_recheck_${nextStrike + 1}`);
          return {
            checked: true,
            ok: false,
            strike: nextStrike,
            maxStrikes,
            action: "recheck_scheduled",
            nextDelayMs: fastDelayMs,
            reason,
          };
        }

        this.writeAppLog(
          "error",
          `[Watchdog] Tunnel confirmed dead after ${nextStrike}/${maxStrikes} consecutive checks (${policy.provider}, trigger=${trigger}, reason=${reason}); terminating stale child and reconnecting`
        );
        this.stopTunnelWatchdog();
        await this.killTunnelOnly();
        if (this.disposed || this.generation !== gen || this.phase === "idle" || this.phase === "disconnecting") {
          return { checked: true, ok: false, strike: nextStrike, maxStrikes, aborted: true, reason };
        }
        const reconnectLabel = `${this.getProviderLabel(policy.provider)}运行期探活失败 (${reason})`;
        this.scheduleTunnelReconnect(gen, policy.provider, reconnectLabel);
        return {
          checked: true,
          ok: false,
          strike: nextStrike,
          maxStrikes,
          action: "reconnect_triggered",
          reason,
        };
      } catch (err) {
        if (isStale() || ac.signal.aborted) {
          return { checked: false, aborted: true };
        }
        this.writeAppLog("warn", `[Watchdog] Unexpected probe exception: ${err?.message || err}`);
        this._scheduleNextTunnelWatchdog(gen, token, policy.intervalMs, "periodic");
        return { checked: true, ok: false, error: err?.message || String(err) };
      } finally {
        if (this.tunnelWatchdogAbortController === ac) {
          this.tunnelWatchdogAbortController = null;
        }
        if (this.tunnelWatchdogInFlight === runPromise) {
          this.tunnelWatchdogInFlight = null;
          this.tunnelWatchdogInFlightTrigger = "";
        }
      }
    })();

    this.tunnelWatchdogInFlight = runPromise;
    return await runPromise;
  }

  async triggerTunnelHealthCheck(trigger = "power_resume") {
    if (trigger === "power_resume") {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
    }
    if (
      this.disposed ||
      this.phase !== "connected" ||
      this.settings.connectionMode === "local" ||
      !this.publicOrigin
    ) {
      return { checked: false, skipped: true, reason: "not_connected" };
    }
    const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
    const policy = this.getTunnelWatchdogPolicy(provider);
    if (trigger === "unlock_screen" && !policy.allowUnlockScreenTrigger) {
      return { checked: false, skipped: true, reason: "unlock_screen_skipped_for_free_ssh" };
    }
    if (this.tunnelWatchdogInFlight && this.tunnelWatchdogInFlightTrigger === trigger) {
      return await this.tunnelWatchdogInFlight;
    }
    if (this.tunnelWatchdogTimer) {
      clearTimeout(this.tunnelWatchdogTimer);
      this.tunnelWatchdogTimer = null;
    }
    if (this.tunnelWatchdogAbortController) {
      try {
        this.tunnelWatchdogAbortController.abort();
      } catch {}
      this.tunnelWatchdogAbortController = null;
    }
    this.tunnelWatchdogRunToken = (this.tunnelWatchdogRunToken || 0) + 1;
    this.tunnelWatchdogGen = this.generation;
    return await this._runTunnelWatchdogProbe(this.generation, this.tunnelWatchdogRunToken, trigger);
  }

  async handlePowerResume(trigger = "power_resume") {
    if (this.disposed) {
      return { handled: false, reason: "disposed" };
    }
    if (trigger === "power_resume") {
      this.reconnectAttempt = 0;
      this.reconnectWaitSec = 0;
    }
    if (this.settings.connectionMode === "local") {
      return { handled: false, reason: "local_mode" };
    }
    if (this.phase === "connected") {
      const checkRes = await this.triggerTunnelHealthCheck(trigger);
      return { handled: true, phase: this.phase, checkRes };
    }
    if (trigger === "power_resume" && this.phase === "connecting" && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      const provider = this.activeProvider || this.settings.tunnelProvider || "cloudflare_quick";
      this.writeAppLog("info", "[Watchdog] System power_resume cleared pending backoff timer; retrying reconnect immediately");
      this.scheduleTunnelReconnect(this.generation, provider, "系统休眠唤醒恢复重连");
      return { handled: true, phase: this.phase, resetBackoff: true };
    }
    return { handled: false, phase: this.phase };
  }

  async verifyPublicEndpoint(gen, endpointUrl, secret, options = {}) {
    let clientMod = options.clientMod;
    let transportMod = options.transportMod;
    if (!clientMod || !transportMod) {
      const sdkRoot = fs.existsSync(path.join(this.rootDir, "node_modules", "@modelcontextprotocol"))
        ? this.rootDir
        : this.getBundledAppDir();
      if (!clientMod) {
        clientMod = await import(
          pathToFileURL(
            path.join(
              sdkRoot,
              "node_modules",
              "@modelcontextprotocol",
              "sdk",
              "dist",
              "esm",
              "client",
              "index.js"
            )
          ).href
        );
      }
      if (!transportMod) {
        transportMod = await import(
          pathToFileURL(
            path.join(
              sdkRoot,
              "node_modules",
              "@modelcontextprotocol",
              "sdk",
              "dist",
              "esm",
              "client",
              "streamableHttp.js"
            )
          ).href
        );
      }
    }

    const tunActive = options.tunActive !== undefined ? Boolean(options.tunActive) : hasActiveTunInterface();
    const localPort = options.localPort ?? this.sessionPort;
    const probeTimeoutMs = options.probeTimeoutMs || 5000;
    const probeIntervalMs = options.probeIntervalMs ?? 1500;
    const maxDurationMs = options.maxDurationMs || 30000;
    const unregisteredProbeTimeoutMs =
      Number(options.unregisteredProbeTimeoutMs) > 0 ? Number(options.unregisteredProbeTimeoutMs) : 0;
    const tunnelStartedAt = Number(options.tunnelStartedAt) > 0 ? Number(options.tunnelStartedAt) : Date.now();
    const unregisteredDeadline = unregisteredProbeTimeoutMs > 0 ? tunnelStartedAt + unregisteredProbeTimeoutMs : 0;

    let localHealthOk = await this.isLocalBackendHealthy(localPort);
    let consecutiveTunTransportErrors = 0;

    const deadline = Date.now() + maxDurationMs;
    let lastErr = null;
    while (Date.now() < deadline && this.generation === gen) {
      const activeChild = options.tunnelChild !== undefined ? options.tunnelChild : this.tunnelChild;
      const isUnregisteredProbe = Boolean(unregisteredDeadline > 0 && activeChild && !activeChild._tunnelRegistered);
      const effectiveProbeTimeoutMs = isUnregisteredProbe
        ? Math.max(500, Math.min(probeTimeoutMs, unregisteredDeadline - Date.now()))
        : probeTimeoutMs;
      const client = new clientMod.Client({ name: "quick-mcp-verify", version: "1.0.0" });
      try {
        const urlObj = new URL(endpointUrl);
        urlObj.searchParams.set("secret-key", secret);
        const transport = new transportMod.StreamableHTTPClientTransport(urlObj, {
          requestInit: { headers: { "x-secret-key": secret } },
          fetch: (input, init) =>
            this.fetchPublic(input, {
              ...init,
              signal: AbortSignal.any([
                ...(init?.signal ? [init.signal] : []),
                AbortSignal.timeout(effectiveProbeTimeoutMs),
              ]),
            }),
        });
        await client.connect(transport);
        const tools = await client.listTools();
        if (!tools.tools?.some((t) => t.name === "computer_status")) {
          throw new Error("未识别到 MCP 工具列表");
        }
        return true;
      } catch (err) {
        lastErr = err;
        const currentChild = options.tunnelChild !== undefined ? options.tunnelChild : this.tunnelChild;
        if (unregisteredDeadline > 0 && currentChild && !currentChild._tunnelRegistered) {
          const elapsed = Date.now() - tunnelStartedAt;
          const quicFastFailThreshold = Math.min(unregisteredProbeTimeoutMs, 3000);
          if (Date.now() >= unregisteredDeadline || (currentChild._cfQuicFailure && elapsed >= quicFastFailThreshold)) {
            const fastErr = new Error(
              currentChild._cfQuicFailure
                ? "Cloudflare QUIC 建连失败（未注册），触发快速回退"
                : "Cloudflare 边缘注册探测超时（未注册），触发快速回退"
            );
            fastErr.cfTimeout = true;
            fastErr.cfQuicFailure = Boolean(currentChild._cfQuicFailure);
            fastErr.cfTunnelRegistered = false;
            fastErr.cause = err;
            throw fastErr;
          }
        }
        if (tunActive && isTunnelTransportError(err)) {
          consecutiveTunTransportErrors += 1;
          const child = currentChild;
          const childAlive = Boolean(child && child.exitCode === null && child.signalCode === null);
          const childRegistered = Boolean(child?._tunnelRegistered);
          if (consecutiveTunTransportErrors >= 3 && childAlive && childRegistered) {
            localHealthOk = await this.isLocalBackendHealthy(localPort);
            if (localHealthOk) {
              this.writeAppLog(
                "warn",
                `检测到本地 TUN 虚拟网卡回环限制，本地服务 /health 正常且隧道进程已注册，跳过公网回连自检并放行连接 (${endpointUrl})`
              );
              return true;
            }
          }
        } else {
          consecutiveTunTransportErrors = 0;
        }
        await new Promise((r) => setTimeout(r, probeIntervalMs));
      } finally {
        await client.close().catch(() => {});
      }
    }
    throw new Error(
      `隧道地址暂未就绪: ${lastErr instanceof Error ? lastErr.message : "DNS 传播等待超时"}`
    );
  }

  pipeChildLogs(source, gen, child, logFile, onLine = null) {
    const redact = (s) =>
      String(s || "")
        .replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]")
        .replace(/(token\s*[=:]\s*["']?)[^\s"']+/gi, "$1[REDACTED]");

    const handleLine = (line) => {
      if (this.generation !== gen) return;
      const safeLine = redact(line);
      const stamped = `${new Date().toISOString()} ${safeLine}\n`;
      this.appendBoundedLog(logFile, stamped);
      this.emit("log-line", { source, line: stamped.trimEnd() });
      if (onLine) onLine(line);
    };

    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.on("error", () => {});
      const rl = readline.createInterface({ input: stream });
      rl.on("error", () => {});
      rl.on("line", handleLine);
    }
  }

  ensureBackendSse(port, secret) {
    this.stopBackendSse();
    if (!port || !secret || this.disposed) return;

    const scheduleReconnect = () => {
      if (this.disposed || this.backendHotSwapping) return;
      if (this.sessionPort !== port || this.sessionSecret !== secret || !this.backendChild) return;
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = setTimeout(() => {
        this.sseReconnectTimer = null;
        if (!this.disposed && !this.backendHotSwapping && this.sessionPort === port && this.backendChild) {
          this.ensureBackendSse(port, secret);
        }
      }, 1500);
      this.sseReconnectTimer.unref?.();
    };

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__local_admin/events",
        method: "GET",
        headers: {
          "x-secret-key": secret,
          accept: "text/event-stream",
        },
      },
      (res) => {
        res.on("error", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
        if (res.statusCode !== 200) {
          res.resume();
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
          return;
        }
        this.sseResponse = res;
        const rl = readline.createInterface({ input: res });
        this.sseReadline = rl;
        rl.on("error", () => {});
        rl.on("line", (line) => {
          if (!line.startsWith("data:")) return;
          const raw = line.slice(5).trim();
          if (!raw) return;
          try {
            const event = JSON.parse(raw);
            if (event.tool) {
              const prevShow = this.getCommunityPromptState().shouldShow;
              const nextCalls = (Number(this.settings.totalToolCalls) || 0) + 1;
              this.settings.totalToolCalls = nextCalls;
              if (
                nextCalls <= 5 ||
                COMMUNITY_PROMPT_MILESTONES.includes(nextCalls) ||
                nextCalls % 5 === 0
              ) {
                try {
                  this.writeSettingsAtomic(this.settings);
                } catch {}
              }
              this.emit("audit-event", event);
              if (!prevShow && this.getCommunityPromptState().shouldShow) {
                this.emitState();
              }
            }
          } catch {}
        });
        res.on("close", () => {
          if (this.sseRequest === req) {
            this.stopBackendSse();
            scheduleReconnect();
          }
        });
      }
    );

    this.sseRequest = req;
    req.on("error", () => {
      if (this.sseRequest === req) {
        this.stopBackendSse();
        scheduleReconnect();
      }
    });
    req.end();
  }

  stopBackendSse() {
    clearTimeout(this.sseReconnectTimer);
    this.sseReconnectTimer = null;
    const rl = this.sseReadline;
    const res = this.sseResponse;
    const req = this.sseRequest;
    this.sseReadline = null;
    this.sseResponse = null;
    this.sseRequest = null;
    try {
      rl?.close();
    } catch {}
    try {
      res?.destroy();
    } catch {}
    try {
      req?.destroy();
    } catch {}
  }

  async notifyActiveBackendReload() {
    if (this.phase !== "connected" || !this.sessionPort || !this.sessionSecret) {
      return false;
    }
    this.writeSessionEnvFile(this.sessionPort, this.sessionSecret);
    try {
      const res = await fetch(`http://127.0.0.1:${this.sessionPort}/__local_admin/reload`, {
        method: "POST",
        headers: { "x-secret-key": this.sessionSecret },
        signal: AbortSignal.timeout(2000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async updatePermission(key, enabled) {
    const nextPerms = { ...this.settings.permissions, [key]: Boolean(enabled) };
    this.saveSettings({ permissions: nextPerms });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async updatePermissionsBatch(permissionsMap) {
    this.saveSettings({ permissions: permissionsMap });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async setWorkspaceRoots(roots) {
    this.saveSettings({ autoScanDrives: false, manualAllowedRoots: roots, allowedRoots: roots });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async updateAllowedRoots(roots) {
    const drives = this.detectSystemDrives();
    const cleaned = Array.isArray(roots) ? roots.filter((p) => p && fs.existsSync(p)) : [];
    const manualOnly = cleaned.filter((p) => !drives.includes(p));
    const nextRoots = this.settings.autoScanDrives
      ? Array.from(new Set([...drives, ...cleaned]))
      : cleaned;
    this.saveSettings({
      allowedRoots: nextRoots,
      manualAllowedRoots: this.settings.autoScanDrives
        ? manualOnly.length > 0
          ? manualOnly
          : this.settings.manualAllowedRoots
        : cleaned,
    });
    await this.notifyActiveBackendReload();
    await this.discoverLocalTools({ autoSync: true }).catch(() => {});
    this.emitState();
    return this.getSnapshot();
  }

  async setAutoScanDrives(enabled) {
    const on = Boolean(enabled);
    const drives = this.detectSystemDrives();
    if (on) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p));
      const merged = Array.from(new Set([...drives, ...extra]));
      this.saveSettings({ autoScanDrives: true, allowedRoots: merged });
    } else {
      const manual = Array.isArray(this.settings.manualAllowedRoots)
        ? this.settings.manualAllowedRoots.filter((p) => p && fs.existsSync(p) && !drives.includes(p))
        : [];
      const fallback = manual.length > 0 ? manual : [os.homedir()];
      this.saveSettings({ autoScanDrives: false, allowedRoots: fallback, manualAllowedRoots: fallback });
    }
    await this.notifyActiveBackendReload();
    this.emitState();
    return this.getSnapshot();
  }

  async rescanDrives() {
    const drives = this.detectSystemDrives();
    if (this.settings.autoScanDrives) {
      const extra = (this.settings.allowedRoots || []).filter((p) => p && fs.existsSync(p) && !drives.includes(p));
      this.saveSettings({ allowedRoots: Array.from(new Set([...drives, ...extra])) });
      await this.notifyActiveBackendReload();
    }
    this.emitState();
    return this.getSnapshot();
  }

  readGuideContent() {
    if (!fs.existsSync(this.guidePath)) return "";
    try {
      return fs.readFileSync(this.guidePath, "utf8");
    } catch (err) {
      this.writeAppLog("error", `readGuideContent failed (${this.guidePath}): ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  saveGuideContent(content) {
    fs.writeFileSync(this.guidePath, String(content ?? ""), "utf8");
    void this.notifyActiveBackendReload();
    return { ok: true };
  }

  async buildInstructionPreview(guideRawOverride, { homedir = os.homedir() } = {}) {
    const { buildServerInstructions, resolveGlobalInstructionSource } = await this.importAppModule(
      "src",
      "core",
      "context-discovery.js"
    );
    const serverName = String(this.settings.deviceName || "").trim() || this.getDefaultDeviceName();
    const guideSourceMode = this.settings.guideSourceMode || "auto";
    const guideSourceFile = this.settings.guideSourceFile || "";
    const guideSources = resolveGlobalInstructionSource({
      mode: guideSourceMode,
      filePath: guideSourceFile,
      homedir,
    });
    const instructions = buildServerInstructions({
      config: {
        state: {
          platform: process.platform,
          serverName,
          version: this.appVersion,
          allowedRoots: this.settings.allowedRoots,
          guideFilePath: this.guidePath,
          guideSourceMode,
          guideSourceFile,
          homedir,
          primarySkillDir: this.settings.primarySkillDir || "",
          disabledSkills: this.settings.disabledSkills || [],
          pinnedSkills: this.settings.pinnedSkills || [],
          uiLanguage: this.settings.language || "auto",
        },
      },
      ...(guideRawOverride !== undefined ? { guideRawOverride: String(guideRawOverride) } : {}),
    });
    return {
      instructions,
      length: instructions.length,
      firstWindowChars: 512,
      guideSources: {
        mode: guideSources.mode,
        filePath: guideSources.filePath,
        activeFile: guideSources.activeFile,
        files: guideSources.files,
        missing: guideSources.missing || [],
      },
    };
  }

  async setAutoInjectMesh(enabled, { homedir = os.homedir() } = {}) {
    const on = Boolean(enabled);
    const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await this.importAppModule("src", "core", "mesh.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const locale = this.settings.language || "auto";
    if (on) {
      const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
      const detectedEngines = new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
      const res = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale, {
        version: this.appVersion,
        localPort: this.sessionPort || this.settings.preferredLocalPort || 0,
        platform: process.platform,
        permissions: this.settings.permissions,
      });
      const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
      this.saveSettings({ autoInjectMesh: true, meshDir: res.ok ? primaryDir : this.settings.meshDir || "" });
    } else {
      cleanupOwnedMeshEverywhere(this.settings.meshDir || this.settings.primarySkillDir, homedir);
      this.saveSettings({ autoInjectMesh: false, meshDir: "" });
    }
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillPackEnabled(packId, enabled, { homedir = os.homedir() } = {}) {
    const id = String(packId || "").trim();
    const on = Boolean(enabled);
    const { installSkillPack, uninstallSkillPack } = await this.importAppModule("src", "core", "skill-packs.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const current = new Set(Array.isArray(this.settings.enabledSkillPacks) ? this.settings.enabledSkillPacks : []);
    if (on) {
      const agents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
      const detectedEngines = new Set(agents.filter((a) => a.installed || a.running).map((a) => a.engine));
      installSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale: this.settings.language || "auto",
        detectedEngines,
      });
      current.add(id);
    } else {
      uninstallSkillPack(id, {
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
      });
      current.delete(id);
    }
    this.saveSettings({ enabledSkillPacks: Array.from(current) });
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSessionEngineEnabled(engine, enabled, { homedir = os.homedir() } = {}) {
    const clean = String(engine || "").trim().toLowerCase();
    if (!clean) throw new Error("Missing engine id.");
    const next = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );
    if (enabled) next.delete(clean);
    else next.add(clean);
    this.saveSettings({ disabledSessionEngines: Array.from(next) });
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillExposed(name, exposed, { homedir = os.homedir() } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Missing skill name.");
    const key = clean.toLowerCase();
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    if (exposed) next.delete(key);
    else next.set(key, clean);
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillsExposedBatch(names, exposed, { homedir = os.homedir() } = {}) {
    const list = Array.isArray(names)
      ? names.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    const next = new Map(
      (Array.isArray(this.settings.disabledSkills) ? this.settings.disabledSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    for (const item of list) {
      const key = item.toLowerCase();
      if (exposed) next.delete(key);
      else next.set(key, item);
    }
    this.saveSettings({ disabledSkills: Array.from(next.values()) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async setSkillPinned(name, pinned, { homedir = os.homedir() } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Missing skill name.");
    const key = clean.toLowerCase();
    const maxPinned = 10;
    const next = new Map(
      (Array.isArray(this.settings.pinnedSkills) ? this.settings.pinnedSkills : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s])
    );
    if (pinned) {
      if (!next.has(key) && next.size >= maxPinned) {
        const current = await this.discoverLocalTools({ autoSync: false, homedir });
        return { ...current, pinLimitReached: true, maxPinnedSkills: maxPinned };
      }
      next.set(key, clean);
    } else {
      next.delete(key);
    }
    this.saveSettings({ pinnedSkills: Array.from(next.values()).slice(0, maxPinned) });
    const { invalidateDiscoveryCache } = await this.importAppModule("src", "core", "context-discovery.js");
    invalidateDiscoveryCache();
    await this.notifyActiveBackendReload();
    this.emitState();
    return await this.discoverLocalTools({ autoSync: false, homedir });
  }

  async discoverLocalTools({ autoSync = true, homedir = this.homedir, forceReloadMeshModule = false } = {}) {
    const { discoverLocalSkills } = await this.importAppModule("src", "core", "context-discovery.js");
    const { TOOL_CATALOG, resolveCatalogParentDir, resolveCatalogSkillDir } = await this.importAppModule("src", "core", "tool-catalog.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const meshModuleUrl = pathToFileURL(path.join(this.rootDir, "src", "core", "mesh.js")).href;
    const { autoSyncMesh, meshInstalled } = await import(
      forceReloadMeshModule ? `${meshModuleUrl}?reload=${Date.now()}` : meshModuleUrl
    );
    const { listSkillPacks, syncEnabledSkillPacks } = await this.importAppModule("src", "core", "skill-packs.js");
    const { detectAllAcpAgents, enrichProbeWithAcp } = await this.importAppModule("src", "agents", "acp-registry.js");

    const rawAgents = Array.from(createDefaultProviders().values(), (provider) => provider.probe());
    const acpDetected = detectAllAcpAgents();
    const acpByEngine = new Map(acpDetected.map((item) => [String(item.engine || "").toLowerCase(), item]));
    const agents = rawAgents.map((probe) => enrichProbeWithAcp(probe));
    const detectedEngines = new Set(
      [
        ...agents.filter((a) => a.installed || a.running).map((a) => a.engine),
        ...acpDetected.filter((a) => a.acpSupported).map((a) => a.engine),
      ].filter(Boolean)
    );
    const autoInject = this.settings.autoInjectMesh !== false;
    const locale = this.settings.language || "auto";

    if (autoSync) {
      if (autoInject) {
        const syncRes = autoSyncMesh(this.settings.primarySkillDir, homedir, detectedEngines, locale, {
          version: this.appVersion,
          localPort: this.sessionPort || this.settings.preferredLocalPort || 0,
          platform: process.platform,
          permissions: this.settings.permissions,
        });
        if (syncRes.ok) {
          const primaryDir = path.resolve(this.settings.primarySkillDir || path.join(homedir, ".agents", "skills"));
          if (this.settings.meshDir !== primaryDir) {
            this.saveSettings({ meshDir: primaryDir });
          }
        }
      }
      syncEnabledSkillPacks({
        enabledPackIds: this.settings.enabledSkillPacks || [],
        primarySkillDir: this.settings.primarySkillDir,
        homedir,
        locale,
        detectedEngines,
      });
    }

    const skills = discoverLocalSkills({
      homedir,
      primarySkillDir: this.settings.primarySkillDir,
      disabledSkills: this.settings.disabledSkills || [],
      pinnedSkills: this.settings.pinnedSkills || [],
      includeDisabled: true,
    });
    const installed = meshInstalled(this.settings.meshDir || this.settings.primarySkillDir, homedir);
    const skillPacks = listSkillPacks({
      primarySkillDir: this.settings.primarySkillDir,
      homedir,
      locale,
      enabledPackIds: this.settings.enabledSkillPacks || [],
    });

    const statusRank = {
      primary: 0,
      running: 1,
      ready: 2,
      session: 3,
      linked: 4,
      detected: 5,
      missing: 6,
    };

    const disabledSet = new Set(
      (Array.isArray(this.settings.disabledSessionEngines) ? this.settings.disabledSessionEngines : []).map((s) =>
        String(s || "").trim().toLowerCase()
      )
    );

    const catalogRows = [];
    if (skills.activeDirectory.id === "custom") {
      const customDirRec = skills.directories.find((d) => d.id === "custom");
      catalogRows.push({
        id: "custom",
        label: skills.activeDirectory.label,
        engine: "",
        isPrimary: true,
        installedProgram: false,
        sessionEnabled: false,
        detected: true,
        status: "primary",
        skillDir: skills.activeDirectory.path,
        executable: "",
        openTargetPath: skills.activeDirectory.path,
        skillCount: skills.activeDirectory.skillCount,
        dirSkills: customDirRec?.skills || [],
        linked: false,
        hasMesh: installed,
      });
    }

    const catalogEngines = new Set();
    for (const entry of TOOL_CATALOG) {
      const skillDir = resolveCatalogSkillDir(entry, homedir);
      const parentDir = resolveCatalogParentDir(entry, homedir);
      const dirRecord = skills.directories.find((d) => d.id === entry.id) || null;
      const engineKey = String(entry.engine || "").toLowerCase();
      if (engineKey) catalogEngines.add(engineKey);
      const agentRecord = entry.engine ? agents.find((a) => a.engine === entry.engine) || null : null;
      const acpRecord = engineKey ? acpByEngine.get(engineKey) || null : null;
      const acpSupported = Boolean(agentRecord?.acpSupported || acpRecord?.acpSupported);
      const acpCommand = agentRecord?.acpCommand || acpRecord?.acpCommand || "";
      const isPrimary = path.relative(skillDir, skills.activeDirectory.path) === "";
      const skillDirExists = fs.existsSync(skillDir);
      const parentExists = skillDirExists || fs.existsSync(parentDir);
      const installedProgram = Boolean(agentRecord?.installed || agentRecord?.running || acpSupported);
      const detected = Boolean(isPrimary || dirRecord || parentExists || installedProgram);
      const executable = agentRecord?.executable || acpRecord?.acpBin || acpRecord?.commandPath || "";
      const openTargetPath = skillDirExists
        ? skillDir
        : fs.existsSync(parentDir)
        ? parentDir
        : executable && fs.existsSync(executable)
        ? path.dirname(executable)
        : "";

      let status = "missing";
      if (isPrimary) status = "primary";
      else if (agentRecord?.running) status = "running";
      else if (agentRecord ? agentRecord.available : acpSupported) status = "ready";
      else if (agentRecord?.installed || acpSupported) status = "session";
      else if (dirRecord?.linked) status = "linked";
      else if (detected) status = "detected";

      const hostLabel = agentRecord?.hostLabel || acpRecord?.hostLabel || "";
      const hostId = agentRecord?.hostId || acpRecord?.hostId || "";
      const embeddedHosts = Array.isArray(agentRecord?.embeddedHosts) ? agentRecord.embeddedHosts : [];

      catalogRows.push({
        id: entry.id,
        label: entry.label,
        engine: entry.engine || "",
        isPrimary,
        installedProgram,
        sessionEnabled: Boolean(entry.engine && !disabledSet.has(engineKey)),
        detected,
        status,
        agentIssue: agentRecord?.issue || null,
        agentNextStep: agentRecord?.nextStep || "",
        agentActivationMode: agentRecord?.activationMode || (acpSupported ? "acp" : ""),
        ...(hostId ? { hostId } : {}),
        ...(hostLabel ? { hostLabel } : {}),
        ...(embeddedHosts.length > 0 ? { embeddedHosts } : {}),
        skillDir,
        executable,
        openTargetPath,
        skillCount: dirRecord?.skillCount ?? 0,
        dirSkills: dirRecord?.skills || [],
        linked: Boolean(dirRecord?.linked),
        hasMesh: Boolean(dirRecord?.hasMesh || (isPrimary && installed)),
        acpSupported,
        acpCommand,
      });
    }

    for (const acp of acpDetected) {
      const engineKey = String(acp.engine || "").toLowerCase();
      if (!acp.acpSupported || !engineKey || catalogEngines.has(engineKey)) continue;
      const executable = acp.acpBin || acp.commandPath || "";
      const openTargetPath = executable && fs.existsSync(executable) ? path.dirname(executable) : "";
      catalogRows.push({
        id: `acp-${engineKey}`,
        label: acp.label || acp.engine,
        engine: acp.engine,
        isPrimary: false,
        installedProgram: true,
        sessionEnabled: !disabledSet.has(engineKey),
        detected: true,
        status: "ready",
        agentIssue: null,
        agentNextStep: "",
        agentActivationMode: "acp",
        ...(acp.hostId ? { hostId: acp.hostId } : {}),
        ...(acp.hostLabel ? { hostLabel: acp.hostLabel } : {}),
        skillDir: "",
        executable,
        openTargetPath,
        skillCount: 0,
        dirSkills: [],
        linked: false,
        hasMesh: false,
        acpSupported: true,
        acpCommand: acp.acpCommand || "",
      });
    }

    catalogRows.sort((a, b) => {
      const ra = statusRank[a.status] ?? 9;
      const rb = statusRank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (b.skillCount !== a.skillCount) return b.skillCount - a.skillCount;
      return a.label.localeCompare(b.label);
    });

    return {
      ...skills,
      installed,
      autoInjectMesh: autoInject,
      disabledSkills: Array.isArray(this.settings.disabledSkills) ? [...this.settings.disabledSkills] : [],
      pinnedSkills: Array.isArray(this.settings.pinnedSkills) ? [...this.settings.pinnedSkills] : [],
      maxPinnedSkills: 10,
      disabledSessionEngines: Array.from(disabledSet),
      skillPacks,
      agents,
      catalogRows,
    };
  }

  async _ensureStandbyQuotaService() {
    if (this._quotaService) return this._quotaService;
    const { createQuotaService } = await this.importAppModule("src", "ui", "engine-quota.js");
    const { createDefaultProviders } = await this.importAppModule("src", "agents", "providers.js");
    const { enrichProbeWithAcp } = await this.importAppModule("src", "agents", "acp-registry.js");
    const providers = createDefaultProviders({ env: process.env, homeDir: this.homedir });
    const service = createQuotaService({
      homeDir: this.homedir,
      env: process.env,
      getProbes: () =>
        Array.from(providers.values(), (provider) => enrichProbeWithAcp(provider.probe(), { home: this.homedir })),
    });
    if (this.disposed) {
      service.close?.();
      return null;
    }
    this._quotaService = service;
    return service;
  }

  async getAgentQuotas({ forceRefresh = false } = {}) {
    if (this.phase === "connected" && this.sessionPort && this.sessionSecret) {
      try {
        const res = await fetch(
          `http://127.0.0.1:${this.sessionPort}/__local_admin/quota${forceRefresh ? "?refresh=1" : ""}`,
          {
            method: "GET",
            headers: { "x-secret-key": this.sessionSecret },
            signal: AbortSignal.timeout(forceRefresh ? 8000 : 4000),
          }
        );
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.engines)) {
            return { ok: true, ...data };
          }
        }
      } catch {
        // Fallback to local standby shared quota service
      }
    }
    const service = await this._ensureStandbyQuotaService();
    if (!service) {
      return { ok: true, generatedAt: new Date().toISOString(), engines: [] };
    }
    const overview = await service.getOverview({ forceRefresh: Boolean(forceRefresh) });
    return { ok: true, ...overview };
  }

  readLogsPage(source = "audit", limit = 300) {
    const safeLimit = Math.max(1, Number(limit) || 300);
    const redact = (text) =>
      String(text || "").replace(/(secret-key=|x-secret-key[=: ]+)[^\s&"']+/gi, "$1[REDACTED]");

    if (source === "audit") {
      const file = path.join(this.auditDir, "actions.jsonl");
      if (!fs.existsSync(file)) return { records: [], totalCount: 0, truncated: false, omittedCount: 0 };
      const allLines = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      const totalCount = allLines.length;
      const lines = allLines.slice(-safeLimit);
      const records = lines.map((line, idx) => {
        try {
          const obj = JSON.parse(line);
          const isError =
            obj.ok === false ||
            obj.status === "error" ||
            (typeof obj.exitCode === "number" && obj.exitCode !== 0);
          const parts = [];
          if (isError) parts.push("调用失败");
          if (typeof obj.durationMs === "number") parts.push(`${obj.durationMs}ms`);
          if (obj.authKind) {
            parts.push(
              obj.authKind === "secret-key"
                ? "密钥鉴权"
                : obj.authKind === "oauth"
                ? "OAuth"
                : String(obj.authKind)
            );
          }
          if (obj.caller) parts.push(String(obj.caller));
          if (obj.path) parts.push(obj.path);
          if (Array.isArray(obj.command)) parts.push(obj.command.join(" "));
          if (obj.target && parts.length === 0) parts.push(obj.target);
          if (obj.x !== undefined && obj.y !== undefined) parts.push(`(${obj.x}, ${obj.y})`);
          if (Array.isArray(obj.keys)) parts.push(obj.keys.join("+"));
          const toolName = obj.tool || "call";
          return {
            id: `${obj.time || idx}-${idx}`,
            time: obj.time || "",
            level: isError ? "error" : "info",
            tool: toolName,
            message: parts.length > 0 ? `[${toolName}]  ${parts.join(" · ")}` : `[${toolName}]`,
            raw: redact(line),
          };
        } catch {
          return { id: `raw-${idx}`, time: "", level: "info", tool: "call", message: redact(line), raw: redact(line) };
        }
      });
      return {
        records,
        totalCount,
        truncated: totalCount > records.length,
        omittedCount: Math.max(0, totalCount - records.length),
      };
    }

    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;

    if (!fs.existsSync(file)) return { records: [], totalCount: 0, truncated: false, omittedCount: 0 };
    const allLines = fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    const totalCount = allLines.length;
    const lines = allLines.slice(-safeLimit);

    const records = lines.map((rawLine, idx) => {
      const clean = redact(rawLine);
      let level = "info";
      if (/\b(ERR|ERROR|FTL|FATAL)\b/i.test(clean)) level = "error";
      else if (/\b(WARN|WARNING)\b/i.test(clean)) level = "warn";
      const timeMatch = clean.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)/);
      return {
        id: `${source}-${idx}`,
        time: timeMatch ? timeMatch[1] : "",
        level,
        message: clean,
        raw: clean,
      };
    });
    return {
      records,
      totalCount,
      truncated: totalCount > records.length,
      omittedCount: Math.max(0, totalCount - records.length),
    };
  }

  readLogs(source = "audit", limit = 300) {
    return this.readLogsPage(source, limit).records;
  }

  async clearLog(source = "audit") {
    if (source === "audit") {
      this._cachedAuditCalls = 0;
      const f = path.join(this.auditDir, "actions.jsonl");
      if (fs.existsSync(f)) {
        await fsp.writeFile(f, "", "utf8").catch(() => {});
      }
      return { ok: true };
    }
    const file =
      source === "tunnel"
        ? this.tunnelLogPath
        : source === "backend"
        ? this.serverLogPath
        : this.mainLogPath;
    if (fs.existsSync(file)) {
      await fsp.writeFile(file, "", "utf8").catch(() => {});
    }
    return { ok: true };
  }

  async waitForHttpReady(url, timeoutMs, gen, child = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && this.generation === gen) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        return false;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      if (await probeLoopbackHttpHealth(url, Math.min(1500, Math.max(100, remainingMs)))) {
        return true;
      }
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        return false;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  async killProcessTree(pid) {
    if (!pid || !Number.isFinite(Number(pid))) return;
    if (process.platform === "win32") {
      try {
        await execFileAsync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
          timeout: 5000,
          windowsHide: true,
        });
      } catch {
        try { process.kill(Number(pid)); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      return;
    }
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        process.kill(Number(pid), 0);
      } catch (err) {
        if (err?.code === "ESRCH") return;
      }
    }
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {}
  }

  async dispose() {
    this.disposed = true;
    try {
      flushUiEngagement({ artifactDir: this.artifactDir, dataDir: this.dataDir });
    } catch {}
    this._downloadSessionId = 0;
    this._downloadInFlight = null;
    if (this._downloadAbortController && !this._downloadAbortController.signal.aborted) {
      try {
        this._downloadAbortController.abort(new Error("RUNTIME_DISPOSED"));
      } catch {}
    }
    this._downloadAbortController = null;
    this.stopTunnelWatchdog();
    if (this.hotSwapTimer) {
      clearTimeout(this.hotSwapTimer);
      this.hotSwapTimer = null;
    }
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    if (this.agentDiscoveryTimer) {
      clearInterval(this.agentDiscoveryTimer);
      this.agentDiscoveryTimer = null;
    }
    if (this._quotaService) {
      this._quotaService.close?.();
      this._quotaService = null;
    }
    this.generation += 1;
    await this.cleanupChildrenOnly();
    for (const pending of [this.activeHotSwapPromise, this.activeReloadPromise, this._downloadSettledPromise]) {
      if (pending) {
        await Promise.race([
          pending.catch(() => {}),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
        await this.cleanupChildrenOnly();
      }
    }
  }
}

module.exports = {
  RuntimeManager,
  adoptDownloadedCloudflareCert,
  STICKY_PORT_MIN,
  STICKY_PORT_MAX,
  isExcludedStickyPort,
  normalizePreferredLocalPort,
  hasActiveTunInterface,
  buildCleanTunnelEnv,
  isTunnelTransportError,
  parseCloudflaredMetricsOrigin,
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeTunnelSubdomainPrefix,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
};
