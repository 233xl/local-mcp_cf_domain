"use strict";

const { execFile, execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { countActiveAgentTasks } = require("../src/core/update-state.cjs");

const execFileAsync = promisify(execFile);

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

function readPackagedBinVersions(pkg = null, appDir = "") {
  const pkgBins = pkg && pkg.localmcpRuntime && pkg.localmcpRuntime.bins;
  if (pkgBins && typeof pkgBins === "object" && !Array.isArray(pkgBins)) {
    const out = {};
    for (const k of Object.keys(pkgBins).sort()) {
      if (pkgBins[k]) out[k] = String(pkgBins[k]);
    }
    if (Object.keys(out).length > 0) return out;
  }
  if (appDir) {
    const binsHelper = path.join(String(appDir), "desktop", "build", "release-bins.cjs");
    if (fs.existsSync(binsHelper)) {
      try {
        const rb = require(binsHelper);
        return {
          cloudflared: String(rb.CLOUDFLARED_VERSION || ""),
          cuaDriver: String(rb.CUA_DRIVER_VERSION || ""),
          everything: String(rb.EVERYTHING_VERSION || ""),
        };
      } catch {}
    }
  }
  return null;
}

function computeRuntimeAbi(pkg, electronVersion, binVersions = null) {
  const electronMajor = String(electronVersion || "")
    .replace(/^[^\d]*/, "")
    .split(".")[0] || "0";
  const deps = Object.entries((pkg && pkg.dependencies) || {})
    .filter(([k]) => k !== "cloudflared")
    .sort(([a], [b]) => a.localeCompare(b));
  const resolvedBins =
    binVersions && typeof binVersions === "object" && !Array.isArray(binVersions)
      ? Object.keys(binVersions)
          .sort()
          .reduce((acc, k) => {
            if (binVersions[k]) acc[k] = String(binVersions[k]);
            return acc;
          }, {})
      : readPackagedBinVersions(pkg);
  const hashPayload =
    resolvedBins && Object.keys(resolvedBins).length > 0 ? { deps, bins: resolvedBins } : deps;
  const digest = crypto.createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex").slice(0, 16);
  return `abi-e${electronMajor}-b4-${digest}`;
}

function computeMainProcessHash(appDir) {
  if (!appDir) return "";
  const h = crypto.createHash("sha256");
  for (const rel of ["desktop/main.cjs", "desktop/preload.cjs", "desktop/hot-updater.cjs"]) {
    const fp = path.join(appDir, rel);
    if (!fs.existsSync(fp)) return "";
    const norm = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
    h.update(`${rel}:${norm.length}\n`);
    h.update(norm);
    h.update("\n");
  }
  for (const optRel of ["desktop/perf-profile.cjs", "desktop/runtime-manager.cjs", "desktop/device-icon.cjs", "desktop/mac-menu.cjs"]) {
    const optFile = path.join(appDir, optRel);
    if (fs.existsSync(optFile)) {
      const norm = fs.readFileSync(optFile, "utf8").replace(/\r\n/g, "\n");
      h.update(`${optRel}:${norm.length}\n`);
      h.update(norm);
      h.update("\n");
    }
  }
  return h.digest("hex").slice(0, 16);
}

function getHotUpdatePaths(dataDir) {
  const baseDir = path.join(dataDir, ".mcp-artifacts", "hot-update");
  return {
    baseDir,
    versionsDir: path.join(baseDir, "versions"),
    stagedFile: path.join(baseDir, "staged.json"),
    activeFile: path.join(baseDir, "active.json"),
  };
}

function hasRequiredRuntimePackages(modulesDir) {
  return (
    fs.existsSync(path.join(modulesDir, "@modelcontextprotocol")) &&
    fs.existsSync(path.join(modulesDir, "dotenv", "package.json"))
  );
}

function unlinkJunctionOrSymlink(linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (unlinkErr) {
    try {
      fs.rmdirSync(linkPath);
    } catch {
      throw unlinkErr;
    }
  }
}

function detachNestedSymlinks(dirPath) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of entries) {
    const childPath = path.join(dirPath, name);
    let st;
    try {
      st = fs.lstatSync(childPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      unlinkJunctionOrSymlink(childPath);
    } else if (st.isDirectory()) {
      detachNestedSymlinks(childPath);
    }
  }
}

function removeTreeSafe(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    unlinkJunctionOrSymlink(targetPath);
    return;
  }
  if (st.isDirectory()) {
    detachNestedSymlinks(targetPath);
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function removeLinkOrDir(targetPath) {
  try {
    removeTreeSafe(targetPath);
  } catch {}
}

function safeRemoveDirSync(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return true;
  try {
    removeTreeSafe(dirPath);
    return !fs.existsSync(dirPath);
  } catch {
    return false;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function cleanupLegacyHotUpdateArtifacts(dataDir) {
  if (!dataDir) return { cleaned: false, removedPath: "" };
  const { baseDir } = getHotUpdatePaths(dataDir);
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { cleaned: false, removedPath: "" };
  }
  const ok = safeRemoveDirSync(baseDir);
  return { cleaned: Boolean(ok), removedPath: baseDir };
}

/**
 * Clean up LKG backup and temporary staging directories after healthy boot confirmation.
 */
function cleanupStaleLkgArtifacts({ execPath = "", mode = "installed", platform = process.platform, env = process.env } = {}) {
  if (platform !== "win32" || !execPath) return { cleaned: [] };
  const cleaned = [];
  const installDir = path.win32.dirname(path.win32.resolve(String(execPath)));
  const candidates = [];
  if (mode === "installed") {
    const safeCheck = validateSafeInstallDir(installDir, { expectedMode: "installed", env });
    if (safeCheck.ok) {
      candidates.push(path.win32.join(path.win32.dirname(safeCheck.resolved), "LocalMCP.lkg"));
      try {
        for (const entry of fs.readdirSync(path.win32.dirname(safeCheck.resolved), { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith(".LocalMCP-stage-")) {
            candidates.push(path.win32.join(path.win32.dirname(safeCheck.resolved), entry.name));
          }
        }
      } catch {}
    }
  } else if (mode === "portable") {
    const safeCheck = validateSafeInstallDir(installDir, { expectedMode: "portable", env });
    if (safeCheck.ok) {
      candidates.push(path.win32.join(safeCheck.resolved, ".LocalMCP-lkg"));
      try {
        for (const entry of fs.readdirSync(safeCheck.resolved, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith(".LocalMCP-stage-")) {
            candidates.push(path.win32.join(safeCheck.resolved, entry.name));
          }
        }
      } catch {}
    }
  }
  const resDir = path.win32.join(installDir, "resources");
  candidates.push(path.win32.join(resDir, "app.lkg"));
  try {
    if (fs.existsSync(resDir)) {
      for (const entry of fs.readdirSync(resDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(".app-stage-")) {
          candidates.push(path.win32.join(resDir, entry.name));
        }
      }
    }
  } catch {}

  for (const target of candidates) {
    if (!target || !fs.existsSync(target) || isProtectedSystemOrUserRoot(target, { platform, env })) continue;
    try {
      if (safeRemoveDirSync(target)) cleaned.push(target);
    } catch {}
  }
  return { cleaned };
}

function normalizeCmpPath(p, platform = process.platform) {
  if (!p) return "";
  const resolved = platform === "win32" ? path.win32.resolve(String(p)) : path.posix.resolve(String(p));
  const trimmed = resolved.replace(/[\\/]+$/, "");
  const clean = trimmed || resolved;
  return platform === "win32" ? clean.toLowerCase() : clean;
}

function isProtectedSystemOrUserRoot(
  targetPath,
  { platform = process.platform, env = process.env, homedir = os.homedir() } = {}
) {
  const raw = String(targetPath || "").trim();
  if (!raw || raw.includes("\0")) return true;
  if (/^\\\\[^\\]+\\[^\\]+[\\/]*$/.test(raw)) return true;

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  const norm = normalizeCmpPath(resolved, platform);

  if (platform === "win32") {
    if (/^[a-z]:(?:\\)?$/i.test(resolved)) return true;
    const withoutDrive = resolved.replace(/^[a-z]:[\\/]?/i, "");
    const segs = withoutDrive.split(/[\\/]+/).filter(Boolean);
    if (segs.length < 2) {
      // Allow C:\Tools\... only at depth >= 2; reject C:\, C:\Users, C:\Windows, etc.
      return true;
    }
  } else {
    if (resolved === "/") return true;
    const segs = resolved.split("/").filter(Boolean);
    if (segs.length < 2) return true;
  }

  const protectedPaths = new Set();
  const addProtected = (p) => {
    if (!p) return;
    protectedPaths.add(normalizeCmpPath(p, platform));
  };

  const homeBases = Array.from(
    new Set([homedir, env.USERPROFILE, env.HOME].map((v) => String(v || "").trim()).filter(Boolean))
  );
  for (const hBase of homeBases) {
    addProtected(hBase);
    for (const sub of ["Desktop", "Downloads", "Documents", "Pictures", "Videos", "Music", "OneDrive", "Library"]) {
      addProtected(pathApi.join(hBase, sub));
    }
    if (platform === "win32") {
      addProtected(pathApi.join(hBase, "AppData"));
      addProtected(pathApi.join(hBase, "AppData", "Local"));
      addProtected(pathApi.join(hBase, "AppData", "Roaming"));
      addProtected(pathApi.join(hBase, "AppData", "Local", "Programs"));
    } else if (platform === "darwin") {
      addProtected(pathApi.join(hBase, "Applications"));
      addProtected(pathApi.join(hBase, "Library", "Application Support"));
    }
  }

  if (platform === "win32") {
    for (const envPath of [
      env.USERPROFILE,
      env.APPDATA,
      env.LOCALAPPDATA,
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.ProgramData,
      env.SystemRoot,
      env.TEMP,
      env.TMP,
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
      "C:\\Users",
      "C:\\Users\\Public",
      "C:\\ProgramData",
    ]) {
      addProtected(envPath);
    }
    if (env.LOCALAPPDATA) {
      addProtected(pathApi.join(env.LOCALAPPDATA, "Programs"));
    }
  } else {
    for (const sysPath of [
      "/Applications",
      "/System",
      "/Library",
      "/Library/Application Support",
      "/Users",
      "/home",
      "/usr",
      "/bin",
      "/sbin",
      "/etc",
      "/var",
      "/tmp",
      env.TMPDIR,
    ]) {
      addProtected(sysPath);
    }
  }

  return protectedPaths.has(norm);
}

function validateSafeInstallDir(
  dirPath,
  {
    expectedMode = "installed",
    requireExistingMarkers = false,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = {}
) {
  const raw = String(dirPath || "").trim();
  if (!raw) return { ok: false, reason: "empty_install_dir", resolved: "" };
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  if (isProtectedSystemOrUserRoot(resolved, { platform, env, homedir })) {
    return { ok: false, reason: "protected_or_shallow_path", resolved };
  }
  const fsPath = platform === process.platform ? resolved : path.resolve(raw);
  if (fs.existsSync(fsPath)) {
    try {
      const st = fs.lstatSync(fsPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "install_dir_not_real_directory", resolved };
      }
    } catch {
      return { ok: false, reason: "install_dir_stat_failed", resolved };
    }
  } else if (requireExistingMarkers) {
    return { ok: false, reason: "install_dir_missing", resolved };
  }
  if (requireExistingMarkers && expectedMode === "portable") {
    const hasFlag = fs.existsSync(path.join(fsPath, "portable.flag"));
    const hasExe = fs.existsSync(path.join(fsPath, "LocalMCP.exe"));
    const hasAppPkg = fs.existsSync(path.join(fsPath, "resources", "app", "package.json"));
    if (!hasFlag || !hasExe || !hasAppPkg) {
      return { ok: false, reason: "missing_portable_markers", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateSafeDataDir(
  dirPath,
  {
    requireExistingMarkers = false,
    platform = process.platform,
    env = process.env,
    homedir = os.homedir(),
  } = {}
) {
  const raw = String(dirPath || "").trim();
  if (!raw) return { ok: false, reason: "empty_data_dir", resolved: "" };
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  if (isProtectedSystemOrUserRoot(resolved, { platform, env, homedir })) {
    return { ok: false, reason: "protected_or_shallow_data_dir", resolved };
  }
  const fsPath = platform === process.platform ? resolved : path.resolve(raw);
  const base = pathApi.basename(resolved).toLowerCase();
  if (base !== "local-mcp" && base !== "data") {
    return { ok: false, reason: "unexpected_data_dir_name", resolved };
  }
  if (base === "data") {
    const parent = pathApi.dirname(resolved);
    const parentSafe = !isProtectedSystemOrUserRoot(parent, { platform, env, homedir });
    if (!parentSafe) {
      return { ok: false, reason: "portable_data_parent_protected", resolved };
    }
    const fsParent = platform === process.platform ? parent : path.dirname(fsPath);
    if (
      requireExistingMarkers &&
      !fs.existsSync(path.join(fsParent, "portable.flag")) &&
      !fs.existsSync(path.join(fsParent, "LocalMCP.exe"))
    ) {
      return { ok: false, reason: "portable_data_missing_parent_markers", resolved };
    }
  }
  if (fs.existsSync(fsPath)) {
    try {
      const st = fs.lstatSync(fsPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "data_dir_not_real_directory", resolved };
      }
    } catch {
      return { ok: false, reason: "data_dir_stat_failed", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateSafeMacAppBundle(appPath, { homedir = os.homedir(), requireExisting = false } = {}) {
  const raw = String(appPath || "").trim();
  if (!raw || raw.includes("\0")) return { ok: false, reason: "empty_app_path", resolved: "" };
  const resolved = path.posix.resolve(raw.replace(/\\/g, "/"));
  if (!resolved.endsWith(".app")) {
    return { ok: false, reason: "not_dot_app_bundle", resolved };
  }
  if (isProtectedSystemOrUserRoot(resolved, { platform: "darwin", env: {}, homedir })) {
    return { ok: false, reason: "protected_app_path", resolved };
  }
  if (requireExisting) {
    const fsPath = process.platform === "darwin" ? resolved : path.resolve(raw);
    if (!fs.existsSync(fsPath)) return { ok: false, reason: "app_bundle_missing", resolved };
    const st = fs.lstatSync(fsPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, reason: "app_bundle_not_real_directory", resolved };
    }
    if (!fs.existsSync(path.join(fsPath, "Contents", "MacOS"))) {
      return { ok: false, reason: "missing_contents_macos", resolved };
    }
  }
  return { ok: true, reason: "ok", resolved };
}

function validateArchiveEntryPath(entryName, destRoot) {
  const raw = String(entryName || "");
  if (!raw || raw.includes("\0")) {
    return { ok: false, reason: "empty_or_null_entry" };
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    return { ok: false, reason: "absolute_entry_path" };
  }
  const segs = raw.split(/[\\/]+/).filter(Boolean);
  if (segs.includes("..")) {
    return { ok: false, reason: "dotdot_traversal" };
  }
  const resolvedRoot = path.resolve(String(destRoot || "."));
  const resolvedDest = path.resolve(resolvedRoot, segs.join(path.sep));
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  const cmpDest = process.platform === "win32" ? resolvedDest.toLowerCase() : resolvedDest;
  const cmpPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
  if (cmpDest !== (process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot) && !cmpDest.startsWith(cmpPrefix)) {
    return { ok: false, reason: "escaped_destination" };
  }
  return { ok: true, resolvedDest };
}

function getUpdateCircuitPath(dataDir) {
  return dataDir ? path.join(dataDir, ".mcp-artifacts", "update-circuit.json") : "";
}

function readUpdateCircuitState(dataDir) {
  const fp = getUpdateCircuitPath(dataDir);
  const raw = fp ? readJsonSafe(fp) : null;
  if (!raw || typeof raw !== "object") {
    return { versions: {} };
  }
  return {
    versions: raw.versions && typeof raw.versions === "object" ? raw.versions : {},
  };
}

function writeJsonAtomicSafe(filePath, payload) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {}
}

const UPDATE_BACKOFF_DELAYS_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];

function recordUpdateApplyFailure(dataDir, version, reason = "", { nowMs = Date.now(), maxFailures = 3 } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir || !ver) return null;
  const state = readUpdateCircuitState(dataDir);
  const prev = state.versions[ver] || {};
  const failedAttempts = (Number(prev.failedAttempts) || 0) + 1;
  const circuitOpen = failedAttempts >= maxFailures;
  const delayMs = circuitOpen
    ? 24 * 60 * 60 * 1000
    : UPDATE_BACKOFF_DELAYS_MS[Math.min(failedAttempts - 1, UPDATE_BACKOFF_DELAYS_MS.length - 1)];
  const entry = {
    failedAttempts,
    lastFailedAt: nowMs,
    nextRetryAfter: circuitOpen ? Number.MAX_SAFE_INTEGER : nowMs + delayMs,
    lastReason: String(reason || "apply_failed"),
    circuitOpen,
  };
  state.versions[ver] = entry;
  writeJsonAtomicSafe(getUpdateCircuitPath(dataDir), state);
  return entry;
}

function recordUpdateApplySuccess(dataDir, version, { nowMs = Date.now() } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir) return;
  const state = readUpdateCircuitState(dataDir);
  if (ver && state.versions[ver]) {
    delete state.versions[ver];
  }
  state.lastSuccessVersion = ver || state.lastSuccessVersion || "";
  state.lastSuccessAt = nowMs;
  writeJsonAtomicSafe(getUpdateCircuitPath(dataDir), state);
}

function isUpdateBlockedByCircuit(dataDir, version, { nowMs = Date.now() } = {}) {
  const ver = String(version || "").replace(/^v/i, "").trim();
  if (!dataDir || !ver) return { blocked: false, reason: "" };
  const state = readUpdateCircuitState(dataDir);
  const entry = state.versions[ver];
  if (!entry || typeof entry !== "object") {
    return { blocked: false, reason: "" };
  }
  if (entry.circuitOpen) {
    return {
      blocked: true,
      circuitOpen: true,
      failedAttempts: Number(entry.failedAttempts) || 0,
      reason: `circuit_open:${entry.lastReason || "repeated_failure"}`,
    };
  }
  const nextRetry = Number(entry.nextRetryAfter) || 0;
  if (nextRetry > nowMs) {
    return {
      blocked: true,
      circuitOpen: false,
      failedAttempts: Number(entry.failedAttempts) || 0,
      nextRetryAfter: nextRetry,
      reason: `backoff_active:${entry.lastReason || "recent_failure"}`,
    };
  }
  return { blocked: false, reason: "" };
}

function computeDeterministicBucket(seed, targetVersion) {
  const input = `${String(seed || "localmcp-default")}:${String(targetVersion || "").trim()}`;
  const digest = crypto.createHash("sha256").update(input).digest();
  return digest.readUInt32BE(0) % 100;
}

function evaluateRolloutGate({
  targetVersion = "",
  rolloutPercent = 100,
  killSwitch = false,
  autoUpdateHalted = false,
  blockedVersions = [],
  bucketSeed = "localmcp-default",
  isManual = false,
} = {}) {
  const cleanVer = String(targetVersion || "").replace(/^v/i, "").trim();
  if (Boolean(killSwitch) || Boolean(autoUpdateHalted)) {
    return { allowed: false, reason: "kill_switch_active", bucket: null };
  }
  const blockedList = Array.isArray(blockedVersions)
    ? blockedVersions.map((v) => String(v || "").replace(/^v/i, "").trim()).filter(Boolean)
    : [];
  if (cleanVer && blockedList.includes(cleanVer)) {
    return { allowed: false, reason: "version_blocked", bucket: null };
  }
  if (isManual) {
    return { allowed: true, reason: "manual_override", bucket: null };
  }
  const pct =
    rolloutPercent === undefined || rolloutPercent === null || rolloutPercent === ""
      ? 100
      : Math.max(0, Math.min(100, Number(rolloutPercent)));
  if (!Number.isFinite(pct) || pct <= 0) {
    return { allowed: false, reason: "rollout_paused", bucket: null };
  }
  if (pct >= 100) {
    return { allowed: true, reason: "full_rollout", bucket: 0 };
  }
  const bucket = computeDeterministicBucket(bucketSeed, cleanVer);
  return {
    allowed: bucket < pct,
    reason: bucket < pct ? "in_rollout_cohort" : "outside_rollout_cohort",
    bucket,
    rolloutPercent: pct,
  };
}

function getBootHealthPath(dataDir) {
  return dataDir ? path.join(dataDir, ".mcp-artifacts", "boot-health.json") : "";
}

function readBootHealthState(dataDir) {
  const fp = getBootHealthPath(dataDir);
  const raw = fp ? readJsonSafe(fp) : null;
  if (!raw || typeof raw !== "object") return null;
  return raw;
}

function recordBootAttempt(
  dataDir,
  version,
  { isHotRelaunch = false, nowMs = Date.now(), maxFailures = 3 } = {}
) {
  const fp = getBootHealthPath(dataDir);
  if (!fp) return { consecutiveCrashes: 0, circuitTripped: false };
  const prev = readJsonSafe(fp) || {};
  const prevHealthy = prev.healthy !== false;
  const consecutiveCrashes = prevHealthy ? 0 : (Number(prev.consecutiveCrashes) || 0) + 1;
  const circuitTripped = consecutiveCrashes >= maxFailures;
  const next = {
    version: String(version || ""),
    isHotRelaunch: Boolean(isHotRelaunch),
    healthy: false,
    startedAt: nowMs,
    consecutiveCrashes,
    circuitTripped,
  };
  writeJsonAtomicSafe(fp, next);
  return next;
}

function markBootHealthy(dataDir, version, { nowMs = Date.now() } = {}) {
  const fp = getBootHealthPath(dataDir);
  if (!fp) return;
  const next = {
    version: String(version || ""),
    healthy: true,
    healthyAt: nowMs,
    consecutiveCrashes: 0,
    circuitTripped: false,
  };
  writeJsonAtomicSafe(fp, next);
}

function findLkgRollbackCandidate({
  execPath = process.execPath,
  mode = "installed",
  platform = process.platform,
} = {}) {
  if (!execPath) return "";
  if (platform === "win32") {
    const rawExec = String(execPath);
    const pWin = process.platform !== "win32" && rawExec.startsWith("/") ? path.posix : path.win32;
    const installDir = pWin.dirname(pWin.resolve(rawExec));
    const candidates = [pWin.join(installDir, "resources", "app.lkg")];
    if (mode === "portable") {
      candidates.push(pWin.join(installDir, ".LocalMCP-lkg"));
    } else {
      candidates.push(pWin.join(pWin.dirname(installDir), "LocalMCP.lkg"));
    }
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
    return "";
  }
  if (platform === "darwin") {
    const appBundle = resolveMacAppBundlePath(execPath);
    if (!appBundle) return "";
    const parent = path.posix.dirname(appBundle);
    const base = path.posix.basename(appBundle);
    try {
      const entries = fs.readdirSync(parent, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith(`${base}.bak`)) {
          return path.posix.join(parent, entry.name);
        }
      }
    } catch {}
  }
  return "";
}

function evaluateBootCrashCircuit({
  dataDir,
  version,
  consecutiveCrashes = 0,
  maxFailures = 3,
  execPath = process.execPath,
  mode = "installed",
  platform = process.platform,
  nowMs = Date.now(),
  reason = "consecutive_boot_crashes",
} = {}) {
  const crashes = Number(consecutiveCrashes) || 0;
  if (!dataDir || crashes < maxFailures) {
    return { tripped: false, consecutiveCrashes: crashes, lkgCandidate: "", circuitEntry: null };
  }
  const ver = String(version || "").replace(/^v/i, "").trim();
  let circuitEntry = null;
  if (ver) {
    const state = readUpdateCircuitState(dataDir);
    const prev = state.versions[ver] || {};
    const failedAttempts = Math.max(Number(prev.failedAttempts) || 0, maxFailures);
    circuitEntry = {
      failedAttempts,
      lastFailedAt: nowMs,
      nextRetryAfter: Number.MAX_SAFE_INTEGER,
      lastReason: String(reason || "consecutive_boot_crashes"),
      circuitOpen: true,
    };
    state.versions[ver] = circuitEntry;
    writeJsonAtomicSafe(getUpdateCircuitPath(dataDir), state);
  }
  const lkgCandidate = findLkgRollbackCandidate({ execPath, mode, platform });
  return {
    tripped: true,
    consecutiveCrashes: crashes,
    lkgCandidate,
    circuitEntry,
  };
}

function isSafeIdleWindow({
  dataDir,
  startedAtMs,
  isWindowActive,
  now = new Date(),
  staleTaskMaxAgeMs = 6 * 60 * 60 * 1000,
}) {
  if (isWindowActive) {
    return { safe: false, reason: "window_active" };
  }
  const nowMs = now.getTime();
  if (nowMs - startedAtMs < 3 * 60 * 1000) {
    return { safe: false, reason: "recently_started" };
  }

  // Never interrupt fresh running or waiting cross-agent tasks; ignore zombie tasks older than staleTaskMaxAgeMs.
  const { activeTaskCount } = countActiveAgentTasks({
    dataDir,
    nowMs,
    staleTaskMaxAgeMs,
  });
  if (activeTaskCount > 0) {
    return { safe: false, reason: "active_agent_task", activeTaskCount };
  }

  // Require longer quiet window during daytime (20m) and shorter during off-peak night 01:00-06:59 (5m).
  const hour = now.getHours();
  const isOffPeak = hour >= 1 && hour < 7;
  const requiredQuietMs = isOffPeak ? 5 * 60 * 1000 : 20 * 60 * 1000;

  const auditFile = path.join(dataDir, ".mcp-audit", "actions.jsonl");
  try {
    if (fs.existsSync(auditFile)) {
      const mtimeMs = fs.statSync(auditFile).mtimeMs || 0;
      if (nowMs - mtimeMs < requiredQuietMs) {
        return { safe: false, reason: "recent_mcp_activity" };
      }
    }
  } catch {}

  return { safe: true, isOffPeak };
}

function isLegacyProgramFilesInstall(execPath = process.execPath, platform = process.platform, env = process.env) {
  if (platform !== "win32" || !execPath) return false;
  const norm = path.win32.normalize(String(execPath)).toLowerCase();
  const pfCandidates = [env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files", "C:\\Program Files (x86)"]
    .filter(Boolean)
    .map((p) => {
      const clean = path.win32.normalize(String(p)).toLowerCase();
      return clean.endsWith("\\") ? clean : `${clean}\\`;
    });
  return pfCandidates.some((prefix) => norm.startsWith(prefix));
}

function resolveMacAppBundlePath(execPath = process.execPath) {
  if (!execPath) return "";
  const normalized = String(execPath).replace(/\\/g, "/");
  const idx = normalized.lastIndexOf(".app/Contents/MacOS/");
  if (idx <= 0) return "";
  return normalized.slice(0, idx + 4);
}

function isRunningFromMacDmgVolume(execPath = process.execPath, platform = process.platform) {
  if (platform !== "darwin" || !execPath) return false;
  const normalized = String(execPath).replace(/\\/g, "/");
  return normalized.startsWith("/Volumes/") && normalized.includes(".app/Contents/MacOS/");
}

function resolveMacDmgVolumePath(execPath = process.execPath, volumesDir = "/Volumes") {
  if (!execPath) return "";
  const normalized = String(execPath).replace(/\\/g, "/");
  const normRoot = String(volumesDir || "/Volumes").replace(/\\/g, "/").replace(/\/+$/, "");
  for (const prefix of [normRoot, "/Volumes"]) {
    if (prefix && normalized.startsWith(`${prefix}/`)) {
      const rest = normalized.slice(prefix.length + 1);
      const volName = rest.split("/")[0];
      if (volName) {
        return prefix === "/Volumes" ? `/Volumes/${volName}` : path.join(volumesDir, volName);
      }
    }
  }
  return "";
}

function ejectMountedLocalMcpDmgs({
  execPath = process.execPath,
  platform = process.platform,
  volumesDir = "/Volumes",
  spawnFn = spawn,
} = {}) {
  if (platform !== "darwin") {
    return { skipped: true, reason: "not_darwin", ejected: [] };
  }
  if (!volumesDir || !fs.existsSync(volumesDir)) {
    return { skipped: true, reason: "volumes_dir_missing", ejected: [] };
  }

  const runningVolPath = resolveMacDmgVolumePath(execPath, volumesDir);
  const runningVolName = runningVolPath ? path.basename(runningVolPath.replace(/\\/g, "/")) : "";
  const volumeNameRe = /^(本地智控|LocalMCP)(\s|$)/i;
  const ejected = [];
  const skippedVolumes = [];

  let entries = [];
  try {
    entries = fs.readdirSync(volumesDir, { withFileTypes: true });
  } catch {
    return { skipped: true, reason: "read_failed", ejected: [] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!volumeNameRe.test(entry.name)) continue;
    if (runningVolName && entry.name === runningVolName) {
      skippedVolumes.push(entry.name);
      continue;
    }
    const volPath = volumesDir === "/Volumes" ? `/Volumes/${entry.name}` : path.join(volumesDir, entry.name);
    try {
      const child = spawnFn("/usr/bin/hdiutil", ["detach", volPath, "-quiet"], {
        stdio: "ignore",
        detached: true,
      });
      child?.unref?.();
      ejected.push(volPath);
    } catch {}
  }

  return { skipped: false, ejected, skippedVolumes };
}

function buildMacRelaunchAndHudPosixHelpers() {
  return [
    "mac_open_app() {",
    "  APP_TGT=\"$1\"",
    "  SILENT_FLAG=\"$2\"",
    "  RECONNECT_FLAG=\"$3\"",
    "  OLD_STILL_ALIVE=\"$4\"",
    "  if [ \"$OLD_STILL_ALIVE\" = \"1\" ]; then",
    "    if [ \"$SILENT_FLAG\" = \"1\" ] && [ \"$RECONNECT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -n -g -j -a \"$APP_TGT\" --args --hot-relaunch --silent --reconnect-once",
    "    elif [ \"$SILENT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -n -g -j -a \"$APP_TGT\" --args --hot-relaunch --silent",
    "    elif [ \"$RECONNECT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -n -a \"$APP_TGT\" --args --hot-relaunch --show-window --reconnect-once",
    "    else",
    "      /usr/bin/open -n -a \"$APP_TGT\" --args --hot-relaunch --show-window",
    "    fi",
    "  else",
    "    if [ \"$SILENT_FLAG\" = \"1\" ] && [ \"$RECONNECT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -g -j -a \"$APP_TGT\" --args --hot-relaunch --silent --reconnect-once",
    "    elif [ \"$SILENT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -g -j -a \"$APP_TGT\" --args --hot-relaunch --silent",
    "    elif [ \"$RECONNECT_FLAG\" = \"1\" ]; then",
    "      /usr/bin/open -a \"$APP_TGT\" --args --hot-relaunch --show-window --reconnect-once",
    "    else",
    "      /usr/bin/open -a \"$APP_TGT\" --args --hot-relaunch --show-window",
    "    fi",
    "  fi",
    "}",
    "mac_start_hud() {",
    "  HUD_SILENT=\"$1\"",
    "  HUD_LOCK_PATH=\"$2\"",
    "  HUD_LABEL_TEXT=\"$3\"",
    "  HUD_THEME_NAME=\"$4\"",
    "  if [ \"$HUD_SILENT\" = \"1\" ] || [ \"${__MCP_UPD_SKIP_RELAUNCH:-0}\" = \"1\" ] || [ ! -x /usr/bin/osascript ]; then",
    "    return 0",
    "  fi",
    "  : > \"$HUD_LOCK_PATH\" 2>/dev/null || return 0",
    "  __MCP_HUD_LOCK=\"$HUD_LOCK_PATH\" __MCP_HUD_TEXT=\"$HUD_LABEL_TEXT\" __MCP_HUD_THEME=\"$HUD_THEME_NAME\" /usr/bin/osascript -l JavaScript >/dev/null 2>&1 <<'__LOCALMCP_HUD_EOF__' &",
    "try {",
    "  ObjC.import('Cocoa');",
    "  ObjC.import('Foundation');",
    "  var env = $.NSProcessInfo.processInfo.environment;",
    "  var lockPath = ObjC.unwrap(env.objectForKey('__MCP_HUD_LOCK') || '');",
    "  var labelStr = ObjC.unwrap(env.objectForKey('__MCP_HUD_TEXT') || '') || 'LocalMCP · Launching...';",
    "  var themeStr = ObjC.unwrap(env.objectForKey('__MCP_HUD_THEME') || '') || 'dark';",
    "  var isLight = themeStr === 'light';",
    "  var app = $.NSApplication.sharedApplication;",
    "  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);",
    "  var rgba = function(r, g, b, a) {",
    "    return $.NSColor.colorWithSRGBRedGreenBlueAlpha(r / 255, g / 255, b / 255, a);",
    "  };",
    "  var makeBox = function(bx, by, bw, bh, fill, border, borderW, radius) {",
    "    var box = $.NSBox.alloc.initWithFrame($.NSMakeRect(bx, by, bw, bh));",
    "    box.setBoxType($.NSBoxCustom);",
    "    box.setTitlePosition($.NSNoTitle);",
    "    box.setContentViewMargins($.NSMakeSize(0, 0));",
    "    box.setFillColor(fill);",
    "    if (border && borderW > 0) {",
    "      box.setBorderType($.NSLineBorder);",
    "      box.setBorderWidth(borderW);",
    "      box.setBorderColor(border);",
    "    } else {",
    "      box.setBorderType($.NSNoBorder);",
    "      box.setBorderWidth(0);",
    "    }",
    "    if (radius > 0) box.setCornerRadius(radius);",
    "    return box;",
    "  };",
    "  var w = 344, h = 86;",
    "  var screenFrame = $.NSScreen.mainScreen ? $.NSScreen.mainScreen.visibleFrame : $.NSMakeRect(0, 0, 1440, 900);",
    "  var x = screenFrame.origin.x + (screenFrame.size.width - w) / 2;",
    "  var y = screenFrame.origin.y + (screenFrame.size.height - h) / 2;",
    "  var panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(",
    "    $.NSMakeRect(x, y, w, h),",
    "    $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel,",
    "    $.NSBackingStoreBuffered,",
    "    false",
    "  );",
    "  panel.setLevel($.NSFloatingWindowLevel);",
    "  panel.setHidesOnDeactivate(false);",
    "  panel.setOpaque(false);",
    "  panel.setHasShadow(true);",
    "  panel.setBackgroundColor($.NSColor.clearColor);",
    "  try {",
    "    panel.setAppearance($.NSAppearance.appearanceNamed(isLight ? $.NSAppearanceNameAqua : $.NSAppearanceNameDarkAqua));",
    "  } catch (e) {}",
    "  var vfx = $.NSVisualEffectView.alloc.initWithFrame($.NSMakeRect(0, 0, w, h));",
    "  vfx.setBlendingMode($.NSVisualEffectBlendingModeBehindWindow);",
    "  vfx.setState($.NSVisualEffectStateActive);",
    "  vfx.setMaterial(isLight ? $.NSVisualEffectMaterialLight : $.NSVisualEffectMaterialDark);",
    "  vfx.setWantsLayer(true);",
    "  vfx.layer.setCornerRadius(3);",
    "  vfx.layer.setMasksToBounds(true);",
    "  panel.setContentView(vfx);",
    "  var gold = isLight ? rgba(212, 155, 53, 1) : rgba(223, 176, 83, 1);",
    "  var veilFill = isLight ? rgba(245, 244, 241, 0.88) : rgba(25, 24, 21, 0.86);",
    "  var borderClr = isLight ? rgba(22, 21, 19, 0.16) : rgba(223, 176, 83, 0.28);",
    "  var fgClr = isLight ? rgba(22, 21, 19, 1) : rgba(242, 239, 233, 1);",
    "  var trackClr = isLight ? rgba(224, 219, 208, 1) : rgba(40, 37, 31, 1);",
    "  vfx.addSubview(makeBox(0, 0, w, h, veilFill, borderClr, 1, 3));",
    "  vfx.addSubview(makeBox(0, h - 2, w, 2, gold, null, 0, 0));",
    "  vfx.addSubview(makeBox(20, 50, 8, 8, gold, null, 0, 1.5));",
    "  var tf = $.NSTextField.labelWithString(labelStr);",
    "  tf.setFrame($.NSMakeRect(36, 43, w - 56, 22));",
    "  tf.setFont($.NSFont.systemFontOfSizeWeight(13.5, $.NSFontWeightMedium));",
    "  tf.setTextColor(fgClr);",
    "  vfx.addSubview(tf);",
    "  var trackW = w - 40, trackH = 5, beamW = 92;",
    "  var track = makeBox(20, 20, trackW, trackH, trackClr, null, 0, 2);",
    "  vfx.addSubview(track);",
    "  var beam = makeBox(0, 0, beamW, trackH, gold, null, 0, 2);",
    "  track.addSubview(beam);",
    "  panel.orderFrontRegardless;",
    "  var fm = $.NSFileManager.defaultManager;",
    "  var startAt = Date.now();",
    "  var scanX = 0;",
    "  $.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(0.033, true, function() {",
    "    scanX = (scanX + 8) % (trackW + beamW);",
    "    beam.setFrame($.NSMakeRect(scanX - beamW, 0, beamW, trackH));",
    "    if ((Date.now() - startAt) > 6500 || (lockPath && !fm.fileExistsAtPath(lockPath))) {",
    "      app.terminate(null);",
    "    }",
    "  });",
    "  app.run;",
    "} catch (e) {}",
    "__LOCALMCP_HUD_EOF__",
    "}",
    "mac_stop_hud() {",
    "  HUD_LOCK_PATH=\"$1\"",
    "  if [ -n \"$HUD_LOCK_PATH\" ]; then",
    "    rm -f \"$HUD_LOCK_PATH\" 2>/dev/null || true",
    "  fi",
    "}",
  ];
}

function buildMacMoveFromDmgScript() {
  return [
    "#!/bin/sh",
    "i=0",
    "OLD_ALIVE=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if ! kill -0 \"$__MCP_DMG_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "if [ -n \"$__MCP_DMG_PID\" ] && kill -0 \"$__MCP_DMG_PID\" 2>/dev/null; then",
    "  OLD_ALIVE=1",
    "fi",
    "if [ -n \"$__MCP_DMG_SRC_APP\" ] && [ -d \"$__MCP_DMG_SRC_APP\" ] && [ -n \"$__MCP_DMG_TARGET_APP\" ]; then",
    "  case \"$__MCP_DMG_TARGET_APP\" in",
    "    /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\"|\"\") exit 1 ;;",
    "    *.app) ;;",
    "    *) exit 1 ;;",
    "  esac",
    "  STAGE_APP=\"${__MCP_DMG_TARGET_APP}.staging.$$\"",
    "  BACKUP_APP=\"${__MCP_DMG_TARGET_APP}.bak.$$\"",
    "  rm -rf \"$STAGE_APP\" \"$BACKUP_APP\"",
    "  if /usr/bin/ditto \"$__MCP_DMG_SRC_APP\" \"$STAGE_APP\" && [ -d \"$STAGE_APP/Contents/MacOS\" ]; then",
    "    /usr/bin/xattr -cr \"$STAGE_APP\" 2>/dev/null || true",
    "    HAD_OLD=0",
    "    if [ -e \"$__MCP_DMG_TARGET_APP\" ]; then",
    "      if mv \"$__MCP_DMG_TARGET_APP\" \"$BACKUP_APP\"; then",
    "        HAD_OLD=1",
    "      else",
    "        rm -rf \"$STAGE_APP\"",
    "        exit 1",
    "      fi",
    "    fi",
    "    if mv \"$STAGE_APP\" \"$__MCP_DMG_TARGET_APP\"; then",
    "      rm -rf \"$BACKUP_APP\"",
    "      if [ \"$__MCP_DMG_TARGET_APP\" = \"/Applications/LocalMCP.app\" ] && [ -d \"/Applications/本地智控.app\" ]; then",
    "        rm -rf \"/Applications/本地智控.app\"",
    "      fi",
    "    else",
    "      rm -rf \"$__MCP_DMG_TARGET_APP\" \"$STAGE_APP\"",
    "      if [ \"$HAD_OLD\" = \"1\" ] && [ -d \"$BACKUP_APP\" ]; then",
    "        mv \"$BACKUP_APP\" \"$__MCP_DMG_TARGET_APP\"",
    "      fi",
    "    fi",
    "  else",
    "    rm -rf \"$STAGE_APP\"",
    "  fi",
    "fi",
    "if [ -n \"$__MCP_DMG_VOL\" ] && [ -d \"$__MCP_DMG_VOL\" ]; then",
    "  /usr/bin/hdiutil detach \"$__MCP_DMG_VOL\" -quiet 2>/dev/null || true",
    "fi",
    "if [ -d \"$__MCP_DMG_TARGET_APP\" ]; then",
    "  if [ \"$OLD_ALIVE\" = \"1\" ]; then",
    "    /usr/bin/open -n \"$__MCP_DMG_TARGET_APP\"",
    "  else",
    "    /usr/bin/open \"$__MCP_DMG_TARGET_APP\"",
    "  fi",
    "fi",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacDmgMoveToApplications({
  currentAppPath,
  volumePath,
  targetAppPath = "/Applications/LocalMCP.app",
  currentPid = process.pid,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
} = {}) {
  if (!currentAppPath) {
    throw new Error("Unable to resolve current macOS .app path inside DMG.");
  }
  const safeTarget = validateSafeMacAppBundle(targetAppPath);
  if (!safeTarget.ok) {
    throw new Error(`Refusing unsafe macOS move target (${safeTarget.reason}): ${targetAppPath}`);
  }
  const scriptPath = path.join(tmpDir, `localmcp-dmg-move-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, buildMacMoveFromDmgScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: {
      ...env,
      __MCP_DMG_PID: String(currentPid),
      __MCP_DMG_SRC_APP: currentAppPath,
      __MCP_DMG_TARGET_APP: safeTarget.resolved,
      __MCP_DMG_VOL: volumePath || "",
    },
  });
  child?.unref?.();
  return { scriptPath, currentAppPath, targetAppPath: safeTarget.resolved, volumePath: volumePath || "" };
}

function getReconnectMarkerPath(dataDir) {
  return path.join(dataDir, ".mcp-artifacts", "reconnect-after-update.json");
}

function writeReconnectMarker(dataDir) {
  if (!dataDir) return;
  try {
    const markerPath = getReconnectMarkerPath(dataDir);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify({ createdAt: Date.now() }), "utf8");
  } catch {}
}

function consumeReconnectMarker(dataDir, maxAgeMs = 180_000) {
  if (!dataDir) return false;
  const markerPath = getReconnectMarkerPath(dataDir);
  try {
    if (!fs.existsSync(markerPath)) return false;
    const raw = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    fs.rmSync(markerPath, { force: true });
    const ts = Number(raw?.createdAt) || 0;
    return ts > 0 && Date.now() - ts <= maxAgeMs;
  } catch {
    try { fs.rmSync(markerPath, { force: true }); } catch {}
    return false;
  }
}

function getPostUpdateMarkerPath(dataDir) {
  return path.join(dataDir, ".mcp-artifacts", "post-update-state.json");
}

function writePostUpdateMarker(
  dataDir,
  {
    targetVersion = "",
    previousVersion = "",
    summary = "",
    highlights = [],
    releaseUrl = "",
    showWindow = false,
  } = {}
) {
  if (!dataDir) return;
  try {
    const markerPath = getPostUpdateMarkerPath(dataDir);
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        targetVersion: String(targetVersion || "").trim(),
        previousVersion: String(previousVersion || "").trim(),
        summary: String(summary || "").trim(),
        highlights: Array.isArray(highlights) ? highlights.map(String).slice(0, 3) : [],
        releaseUrl: String(releaseUrl || "").trim(),
        showWindow: Boolean(showWindow),
        createdAt: Date.now(),
      }),
      "utf8"
    );
  } catch {}
}

function consumePostUpdateMarker(dataDir, maxAgeMs = 600_000) {
  if (!dataDir) return null;
  const markerPath = getPostUpdateMarkerPath(dataDir);
  try {
    if (!fs.existsSync(markerPath)) return null;
    const raw = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    fs.rmSync(markerPath, { force: true });
    const ts = Number(raw?.createdAt) || 0;
    if (ts <= 0 || Date.now() - ts > maxAgeMs) return null;
    return {
      targetVersion: String(raw?.targetVersion || "").trim(),
      previousVersion: String(raw?.previousVersion || "").trim(),
      summary: String(raw?.summary || "").trim(),
      highlights: Array.isArray(raw?.highlights) ? raw.highlights.map(String).slice(0, 3) : [],
      releaseUrl: String(raw?.releaseUrl || "").trim(),
      showWindow: Boolean(raw?.showWindow),
      createdAt: ts,
    };
  } catch {
    try { fs.rmSync(markerPath, { force: true }); } catch {}
    return null;
  }
}

function buildPsUpdaterSafetyHelpers() {
  return [
    "function Get-SafeEnvOrFolder([string]$envVal, [string]$specialFolder) {",
    "  if ($envVal -and $envVal.Trim()) { return $envVal.Trim().TrimEnd('\\') }",
    "  try { return ([Environment]::GetFolderPath($specialFolder)).TrimEnd('\\') } catch { return '' }",
    "}",
    "function Test-UnsafeRootPath([string]$p) {",
    "  if (-not $p -or -not $p.Trim()) { return $true }",
    "  try { $full = [System.IO.Path]::GetFullPath($p).TrimEnd('\\') } catch { return $true }",
    "  if ($full -match '^[A-Za-z]:$' -or $full -match '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+$') { return $true }",
    "  $noDrive = $full -replace '^[A-Za-z]:\\\\?', ''",
    "  $segs = @($noDrive -split '[\\\\/]+' | Where-Object { $_ })",
    "  if ($segs.Count -lt 2) { return $true }",
    "  $protected = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)",
    "  $userProf = Get-SafeEnvOrFolder $env:USERPROFILE 'UserProfile'",
    "  if ($userProf) {",
    "    [void]$protected.Add($userProf)",
    "    foreach ($sub in @('Desktop','Downloads','Documents','Pictures','Videos','Music','OneDrive','AppData','AppData\\Local','AppData\\Roaming','AppData\\Local\\Programs')) {",
    "      [void]$protected.Add((Join-Path $userProf $sub))",
    "    }",
    "  }",
    "  foreach ($sf in @('Desktop','MyDocuments','ApplicationData','LocalApplicationData','ProgramFiles','ProgramFilesX86','CommonApplicationData','Windows')) {",
    "    $v = Get-SafeEnvOrFolder '' $sf",
    "    if ($v) { [void]$protected.Add($v) }",
    "  }",
    "  foreach ($ep in @($env:APPDATA, $env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:SystemRoot, $env:TEMP, $env:TMP)) {",
    "    if ($ep -and $ep.Trim()) { [void]$protected.Add($ep.Trim().TrimEnd('\\')) }",
    "  }",
    "  $la = Get-SafeEnvOrFolder $env:LOCALAPPDATA 'LocalApplicationData'",
    "  if ($la) { [void]$protected.Add((Join-Path $la 'Programs')) }",
    "  return $protected.Contains($full)",
    "}",
    "function Remove-SafeReparseOrTree([string]$targetPath) {",
    "  if (-not $targetPath -or (Test-UnsafeRootPath $targetPath)) { return }",
    "  if (-not (Test-Path -LiteralPath $targetPath)) { return }",
    "  $item = Get-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  if (-not $item) { return }",
    "  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {",
    "    try {",
    "      if ($item.Attributes -band [IO.FileAttributes]::Directory) { [System.IO.Directory]::Delete($targetPath, $false) }",
    "      else { [System.IO.File]::Delete($targetPath) }",
    "    } catch {}",
    "    return",
    "  }",
    "  if ($item.PSIsContainer) {",
    "    Get-ChildItem -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "      Remove-SafeReparseOrTree $_.FullName",
    "    }",
    "    Remove-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  } else {",
    "    Remove-Item -LiteralPath $targetPath -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "function Normalize-DirPrefix([string]$dirPath) {",
    "  if (-not $dirPath) { return '' }",
    "  $cleaned = $dirPath.Trim().TrimEnd('\\')",
    "  try { $cleaned = [System.IO.Path]::GetFullPath($cleaned).TrimEnd('\\') } catch {}",
    "  return ($cleaned.ToLowerInvariant() + '\\')",
    "}",
    "function Get-LocalMcpProcessesInPrefix([string]$dirPath) {",
    "  $normPrefix = Normalize-DirPrefix $dirPath",
    "  if (-not $normPrefix) { return @() }",
    "  return @(Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Where-Object {",
    "    $p = ''",
    "    try { $p = [string]$_.Path } catch {}",
    "    $p -and $p.ToLowerInvariant().StartsWith($normPrefix)",
    "  })",
    "}",
    "function Stop-LocalMcpProcessesInPrefix([string]$dirPath) {",
    "  $normPrefix = Normalize-DirPrefix $dirPath",
    "  if (-not $normPrefix) { return }",
    "  foreach ($procName in @('LocalMCP', 'cloudflared', 'frpc', 'Everything', 'cua-driver', 'node')) {",
    "    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {",
    "      $procPath = ''",
    "      try { $procPath = [string]$_.Path } catch {}",
    "      if ($procPath -and $procPath.ToLowerInvariant().StartsWith($normPrefix)) {",
    "        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue",
    "      }",
    "    }",
    "  }",
    "}",
    "function ConvertFrom-JsonFlatStringArray([string]$jsonText) {",
    "  $list = New-Object 'System.Collections.Generic.List[string]'",
    "  if (-not $jsonText -or -not $jsonText.Trim()) { return ,([string[]]$list.ToArray()) }",
    "  try { $parsed = $jsonText | ConvertFrom-Json -ErrorAction Stop } catch { return ,([string[]]$list.ToArray()) }",
    "  $queue = New-Object 'System.Collections.Generic.Queue[object]'",
    "  if ($null -ne $parsed) { $queue.Enqueue($parsed) }",
    "  while ($queue.Count -gt 0) {",
    "    $item = $queue.Dequeue()",
    "    if ($null -eq $item) { continue }",
    "    if ($item -is [string]) {",
    "      $list.Add($item)",
    "    } elseif ($item -is [System.Collections.IEnumerable]) {",
    "      foreach ($sub in $item) {",
    "        if ($null -ne $sub) { $queue.Enqueue($sub) }",
    "      }",
    "    } else {",
    "      $list.Add([string]$item)",
    "    }",
    "  }",
    "  return ,([string[]]$list.ToArray())",
    "}",
    "function Format-WinProcessArg([string]$arg) {",
    "  if ($null -eq $arg -or $arg -eq '') { return '\"\"' }",
    "  if ($arg -notmatch '[\\s\"]') { return $arg }",
    "  $escaped = [regex]::Replace($arg, '(\\\\*)\"', '$1$1\\\"')",
    "  $escaped = [regex]::Replace($escaped, '(\\\\+)$', '$1$1')",
    "  return ('\"' + $escaped + '\"')",
    "}",
    "function Invoke-RelaunchTargetExe([string]$exePath, [string]$argsJson, [string]$logTag) {",
    "  $hasUpdLog = [bool](Get-Command 'Write-UpdLog' -ErrorAction SilentlyContinue)",
    "  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) {",
    "    if ($hasUpdLog) { Write-UpdLog \"${logTag}[relaunch][error] targetExe missing: $exePath\" }",
    "    return $null",
    "  }",
    "  if ($env:__MCP_UPD_SKIP_RELAUNCH -eq '1') {",
    "    if ($hasUpdLog) { Write-UpdLog \"${logTag}[relaunch] skipped by __MCP_UPD_SKIP_RELAUNCH\" }",
    "    return $null",
    "  }",
    "  [string[]]$relaunchArgs = ConvertFrom-JsonFlatStringArray $argsJson",
    "  $argParts = @($relaunchArgs | ForEach-Object { Format-WinProcessArg $_ })",
    "  $argLine = if ($argParts.Count -gt 0) { [string]($argParts -join ' ') } else { '' }",
    "  $exeDir = Split-Path -Parent $exePath",
    "  $launchedProc = $null",
    "  $lastErr = ''",
    "  for ($attempt = 1; $attempt -le 2; $attempt++) {",
    "    try {",
    "      if ($argLine) {",
    "        $launchedProc = Start-Process -FilePath $exePath -ArgumentList $argLine -WorkingDirectory $exeDir -PassThru -WindowStyle Normal -ErrorAction Stop",
    "      } else {",
    "        $launchedProc = Start-Process -FilePath $exePath -WorkingDirectory $exeDir -PassThru -WindowStyle Normal -ErrorAction Stop",
    "      }",
    "      if ($launchedProc -and $launchedProc.Id -gt 0) { break }",
    "      $lastErr = 'Start-Process returned empty process handle'",
    "    } catch {",
    "      $lastErr = $_.Exception.Message",
    "      if ($hasUpdLog) { Write-UpdLog \"${logTag}[relaunch][error] attempt=$attempt exe=$exePath err=$lastErr\" }",
    "    }",
    "    if ($attempt -lt 2) { Start-Sleep -Milliseconds 300 }",
    "  }",
    "  if ($launchedProc -and $launchedProc.Id -gt 0) {",
    "    if ($hasUpdLog) { Write-UpdLog \"${logTag}[relaunch] launched pid=$($launchedProc.Id) exe=$exePath args=$($relaunchArgs -join ' ')\" }",
    "  } else {",
    "    if ($hasUpdLog) { Write-UpdLog \"${logTag}[relaunch][error] failed exe=$exePath args=$($relaunchArgs -join ' ') err=$lastErr\" }",
    "  }",
    "  return $launchedProc",
    "}",
    "function Invoke-SmokeTestExe([string]$exePath, [string]$tempRoot) {",
    "  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath)) { return $false }",
    "  $smokeDir = Join-Path $tempRoot ('localmcp-smoke-' + [DateTime]::UtcNow.Ticks)",
    "  New-Item -ItemType Directory -Force -Path $smokeDir | Out-Null",
    "  try {",
    "    $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "    $psi.FileName = $exePath",
    "    $psi.Arguments = '--smoke-test'",
    "    $psi.UseShellExecute = $false",
    "    $psi.RedirectStandardOutput = $true",
    "    $psi.RedirectStandardError = $true",
    "    $psi.CreateNoWindow = $true",
    "    $psi.EnvironmentVariables['LOCAL_MCP_SMOKE_DATA_DIR'] = $smokeDir",
    "    $p = [System.Diagnostics.Process]::Start($psi)",
    "    if (-not $p) { return $false }",
    "    $outTask = $p.StandardOutput.ReadToEndAsync()",
    "    $errTask = $p.StandardError.ReadToEndAsync()",
    "    if (-not $p.WaitForExit(25000)) {",
    "      try { $p.Kill() } catch {}",
    "      return $false",
    "    }",
    "    $p.WaitForExit()",
    "    $out = $outTask.Result",
    "    return ($p.ExitCode -eq 0 -and $out -and $out.Contains('MCP_DESKTOP_SMOKE_OK:'))",
    "  } catch {",
    "    return $false",
    "  } finally {",
    "    Remove-SafeReparseOrTree $smokeDir",
    "  }",
    "}",
    "function Write-CircuitFailure([string]$dataDir, [string]$ver, [string]$reason) {",
    "  if (-not $dataDir -or -not $ver) { return }",
    "  try {",
    "    $artDir = Join-Path $dataDir '.mcp-artifacts'",
    "    New-Item -ItemType Directory -Force -Path $artDir | Out-Null",
    "    $postMarker = Join-Path $artDir 'post-update-state.json'",
    "    if (Test-Path -LiteralPath $postMarker) { Remove-Item -LiteralPath $postMarker -Force -ErrorAction SilentlyContinue }",
    "    $cFile = Join-Path $artDir 'update-circuit.json'",
    "    $doc = @{ versions = @{} }",
    "    if (Test-Path -LiteralPath $cFile) {",
    "      try {",
    "        $parsed = Get-Content -LiteralPath $cFile -Raw -Encoding UTF8 | ConvertFrom-Json",
    "        if ($parsed -and $parsed.versions) {",
    "          foreach ($prop in $parsed.versions.PSObject.Properties) {",
    "            $doc.versions[$prop.Name] = @{",
    "              failedAttempts = [int]$prop.Value.failedAttempts;",
    "              lastFailedAt = [int64]$prop.Value.lastFailedAt;",
    "              nextRetryAfter = [int64]$prop.Value.nextRetryAfter;",
    "              lastReason = [string]$prop.Value.lastReason;",
    "              circuitOpen = [bool]$prop.Value.circuitOpen",
    "            }",
    "          }",
    "        }",
    "      } catch {}",
    "    }",
    "    $prev = $doc.versions[$ver]",
    "    $attempts = if ($prev) { [int]$prev.failedAttempts + 1 } else { 1 }",
    "    $open = $attempts -ge 3",
    "    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    "    $delays = @(900000, 3600000, 21600000)",
    "    $dMs = if ($open) { 86400000 } else { $delays[[Math]::Min($attempts - 1, $delays.Length - 1)] }",
    "    $doc.versions[$ver] = @{",
    "      failedAttempts = $attempts;",
    "      lastFailedAt = $nowMs;",
    "      nextRetryAfter = if ($open) { [int64]9007199254740991 } else { $nowMs + $dMs };",
    "      lastReason = [string]$reason;",
    "      circuitOpen = $open",
    "    }",
    "    $tmp = \"$cFile.tmp\"",
    "    $jsonOut = [string]($doc | ConvertTo-Json -Depth 6)",
    "    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)",
    "    [System.IO.File]::WriteAllText($tmp, $jsonOut, $utf8NoBom)",
    "    Move-Item -LiteralPath $tmp -Destination $cFile -Force",
    "  } catch {}",
    "}",
  ];
}

function buildPsInstalledPostHelpers() {
  return [
    "function Update-HkcuDisplayVersion([string]$targetInstallDir, [string]$ver) {",
    "  if (-not $targetInstallDir -or -not $ver) { return }",
    "  $normDir = $targetInstallDir.TrimEnd('\\').ToLowerInvariant()",
    "  Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "    if (-not $props) { return }",
    "    $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "    $uninst = ([string]$props.UninstallString).Trim().ToLowerInvariant()",
    "    if ($loc -eq $normDir -or ($uninst -and $uninst.Contains($normDir)) -or (-not $loc -and ($normDir.EndsWith('\\programs\\localmcp')) -and ([string]$props.DisplayName -like '*LocalMCP*'))) {",
    "      Set-ItemProperty -LiteralPath $_.PSPath -Name 'DisplayVersion' -Value $ver -ErrorAction SilentlyContinue",
    "    }",
    "  }",
    "}",
    "function Clear-StaleNsisArtifacts([string]$canonDir, [string]$lowerDir) {",
    "  foreach ($candDir in @($canonDir, $lowerDir)) {",
    "    if ($candDir -and (Test-Path -LiteralPath $candDir)) {",
    "      Get-ChildItem -LiteralPath $candDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue",
    "      $normDir = $candDir.TrimEnd('\\').ToLowerInvariant()",
    "      Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {",
    "        $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "        if ($props -and $props.WindowsInstaller -ne 1) {",
    "          $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "          $uninst = ([string]$props.UninstallString).Trim()",
    "          $isMsi = $uninst -match '(?i)msiexec'",
    "          if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {",
    "            Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
    "function Heal-WindowsShortcuts([string]$targetExe, [string]$installDir) {",
    "  if (-not $targetExe -or -not (Test-Path -LiteralPath $targetExe)) { return }",
    "  try {",
    "    $wsh = New-Object -ComObject WScript.Shell",
    "    $hadDeadPubDesk = $false",
    "    foreach ($pubLnk in @('C:\\Users\\Public\\Desktop\\本地智控.lnk', 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\本地智控.lnk')) {",
    "      if (Test-Path -LiteralPath $pubLnk) {",
    "        $psc = $wsh.CreateShortcut($pubLnk)",
    "        $ptp = [string]$psc.TargetPath",
    "        if (-not $ptp -or -not (Test-Path -LiteralPath $ptp) -or ($ptp -ne $targetExe)) {",
    "          if ($pubLnk -like '*Desktop*') { $hadDeadPubDesk = $true }",
    "          Remove-Item -LiteralPath $pubLnk -Force -ErrorAction SilentlyContinue",
    "        }",
    "      }",
    "    }",
    "    $smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'",
    "    $smSc = if (Test-Path -LiteralPath $smLnk) { $wsh.CreateShortcut($smLnk) } else { $null }",
    "    if (-not $smSc -or -not $smSc.TargetPath -or -not (Test-Path -LiteralPath $smSc.TargetPath) -or ($smSc.TargetPath -ne $targetExe)) {",
    "      if (Test-Path -LiteralPath $smLnk) { Remove-Item -LiteralPath $smLnk -Force -ErrorAction SilentlyContinue }",
    "      $nsc = $wsh.CreateShortcut($smLnk)",
    "      $nsc.TargetPath = $targetExe",
    "      $nsc.WorkingDirectory = $installDir",
    "      $nsc.IconLocation = \"$targetExe,0\"",
    "      $nsc.Save()",
    "    }",
    "    $dkLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'",
    "    $dkExists = Test-Path -LiteralPath $dkLnk",
    "    $dkTp = if ($dkExists) { [string]($wsh.CreateShortcut($dkLnk).TargetPath) } else { '' }",
    "    if (($dkExists -and (-not $dkTp -or -not (Test-Path -LiteralPath $dkTp) -or ($dkTp -ne $targetExe))) -or (-not $dkExists -and $hadDeadPubDesk)) {",
    "      if ($dkExists) { Remove-Item -LiteralPath $dkLnk -Force -ErrorAction SilentlyContinue }",
    "      $dsc = $wsh.CreateShortcut($dkLnk)",
    "      $dsc.TargetPath = $targetExe",
    "      $dsc.WorkingDirectory = $installDir",
    "      $dsc.IconLocation = \"$targetExe,0\"",
    "      $dsc.Save()",
    "    }",
    "  } catch {}",
    "}",
    "function Expand-ZipSafeFast([string]$zipFile, [string]$destStage) {",
    "  Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "  New-Item -ItemType Directory -Force -Path $destStage | Out-Null",
    "  $stagePrefix = [System.IO.Path]::GetFullPath($destStage).TrimEnd('\\') + '\\'",
    "  $zip = [System.IO.Compression.ZipFile]::OpenRead($zipFile)",
    "  try {",
    "    foreach ($entry in $zip.Entries) {",
    "      $rawName = [string]$entry.FullName",
    "      if (-not $rawName) { continue }",
    "      if ($rawName.Contains('..') -or $rawName.StartsWith('/') -or $rawName.StartsWith('\\') -or ($rawName -match '^[A-Za-z]:')) {",
    "        throw \"Zip Slip entry rejected: $rawName\"",
    "      }",
    "      $unixMode = ([int64]$entry.ExternalAttributes -shr 16) -band 0xF000",
    "      if ($unixMode -eq 0xA000) {",
    "        throw \"Symlink entry rejected in portable zip: $rawName\"",
    "      }",
    "      $rel = $rawName.Replace('/', '\\').TrimStart('\\')",
    "      if (-not $rel) { continue }",
    "      $destFile = [System.IO.Path]::GetFullPath((Join-Path $destStage $rel))",
    "      if (-not $destFile.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) {",
    "        throw \"Zip Slip resolved path escaped stageDir: $rawName\"",
    "      }",
    "    }",
    "    $tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue",
    "    if ($tarCmd) {",
    "      & $tarCmd.Source -xf $zipFile -C $destStage 2>$null",
    "      if ($LASTEXITCODE -eq 0) { return }",
    "    }",
    "    foreach ($entry in $zip.Entries) {",
    "      $rawName = [string]$entry.FullName",
    "      if (-not $rawName) { continue }",
    "      $rel = $rawName.Replace('/', '\\').TrimStart('\\')",
    "      if (-not $rel) { continue }",
    "      $destFile = [System.IO.Path]::GetFullPath((Join-Path $destStage $rel))",
    "      if ($rawName.EndsWith('/') -or $rawName.EndsWith('\\')) {",
    "        New-Item -ItemType Directory -Force -Path $destFile | Out-Null",
    "      } else {",
    "        $parentDir = [System.IO.Path]::GetDirectoryName($destFile)",
    "        if ($parentDir) { New-Item -ItemType Directory -Force -Path $parentDir | Out-Null }",
    "        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destFile, $true)",
    "      }",
    "    }",
    "  } finally {",
    "    $zip.Dispose()",
    "  }",
    "}",
    "function Move-DirectoryAtomicWithRetry([string]$srcPath, [string]$dstPath) {",
    "  for ($r = 0; $r -lt 20; $r++) {",
    "    try {",
    "      [System.IO.Directory]::Move($srcPath, $dstPath)",
    "      return $true",
    "    } catch {",
    "      Start-Sleep -Milliseconds 150",
    "    }",
    "  }",
    "  return $false",
    "}",
  ];
}

function buildWinCutoverOverlayPs() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$lockFile = $env:__MCP_UPD_OVERLAY_LOCK",
    "$uiText = if ($env:__MCP_UPD_UI_TEXT) { $env:__MCP_UPD_UI_TEXT } else { 'LocalMCP · Updating...' }",
    "$theme = if ($env:__MCP_UPD_THEME -eq 'light') { 'light' } else { 'dark' }",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing') -TypeDefinition @'",
    "using System;",
    "using System.Drawing;",
    "using System.Windows.Forms;",
    "public class LocalMcpCutoverOverlay : Form {",
    "  protected override bool ShowWithoutActivation { get { return true; } }",
    "  protected override CreateParams CreateParams {",
    "    get {",
    "      CreateParams cp = base.CreateParams;",
    "      cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008;",
    "      return cp;",
    "    }",
    "  }",
    "}",
    "'@",
    "$bg = if ($theme -eq 'light') { [System.Drawing.Color]::FromArgb(244, 241, 234) } else { [System.Drawing.Color]::FromArgb(22, 21, 19) }",
    "$fg = if ($theme -eq 'light') { [System.Drawing.Color]::FromArgb(22, 21, 19) } else { [System.Drawing.Color]::FromArgb(242, 239, 233) }",
    "$bd = if ($theme -eq 'light') { [System.Drawing.Color]::FromArgb(204, 197, 184) } else { [System.Drawing.Color]::FromArgb(52, 48, 40) }",
    "$acc = if ($theme -eq 'light') { [System.Drawing.Color]::FromArgb(184, 130, 30) } else { [System.Drawing.Color]::FromArgb(223, 176, 83) }",
    "$trk = if ($theme -eq 'light') { [System.Drawing.Color]::FromArgb(224, 219, 208) } else { [System.Drawing.Color]::FromArgb(40, 37, 31) }",
    "$form = New-Object LocalMcpCutoverOverlay",
    "$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None",
    "$form.ShowInTaskbar = $false",
    "$form.TopMost = $true",
    "$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen",
    "$form.ClientSize = New-Object System.Drawing.Size(344, 86)",
    "$form.BackColor = $bg",
    "$script:scanX = 0",
    "$form.Add_Paint({",
    "  param($s, $e)",
    "  $g = $e.Graphics",
    "  $pen = New-Object System.Drawing.Pen($bd, 1)",
    "  $g.DrawRectangle($pen, 0, 0, $s.ClientSize.Width - 1, $s.ClientSize.Height - 1)",
    "  $pen.Dispose()",
    "  $topBrush = New-Object System.Drawing.SolidBrush($acc)",
    "  $g.FillRectangle($topBrush, 0, 0, $s.ClientSize.Width, 2)",
    "  $trkBrush = New-Object System.Drawing.SolidBrush($trk)",
    "  $g.FillRectangle($trkBrush, 20, 56, 304, 5)",
    "  $g.FillRectangle($topBrush, 20 + $script:scanX, 56, 92, 5)",
    "  $trkBrush.Dispose()",
    "  $topBrush.Dispose()",
    "})",
    "$lbl = New-Object System.Windows.Forms.Label",
    "$lbl.Text = $uiText",
    "$lbl.ForeColor = $fg",
    "$lbl.BackColor = $bg",
    "$lbl.Font = New-Object System.Drawing.Font('Segoe UI', 10.5, [System.Drawing.FontStyle]::SemiBold)",
    "$lbl.Location = New-Object System.Drawing.Point(20, 20)",
    "$lbl.Size = New-Object System.Drawing.Size(304, 24)",
    "$lbl.AutoEllipsis = $true",
    "$form.Controls.Add($lbl)",
    "$startUtc = [DateTime]::UtcNow",
    "$timer = New-Object System.Windows.Forms.Timer",
    "$timer.Interval = 32",
    "$timer.Add_Tick({",
    "  $elapsed = ([DateTime]::UtcNow - $startUtc).TotalSeconds",
    "  if ($elapsed -ge 15 -or ($lockFile -and -not (Test-Path -LiteralPath $lockFile))) {",
    "    $timer.Stop()",
    "    $form.Close()",
    "    return",
    "  }",
    "  $script:scanX = ($script:scanX + 8) % 212",
    "  $form.Invalidate((New-Object System.Drawing.Rectangle(20, 56, 304, 6)))",
    "})",
    "$timer.Start()",
    "[System.Windows.Forms.Application]::Run($form)",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function buildWindowsSilentUpdateScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UPD_PID",
    "$installer = $env:__MCP_UPD_INSTALLER",
    "$targetExe = $env:__MCP_UPD_TARGET_EXE",
    "$argsJson = $env:__MCP_UPD_ARGS_JSON",
    "$targetVer = ([string]$env:__MCP_UPD_VERSION).Trim()",
    ...buildPsUpdaterSafetyHelpers(),
    ...buildPsInstalledPostHelpers(),
    "$appData = Get-SafeEnvOrFolder $env:APPDATA 'ApplicationData'",
    "$localAppData = Get-SafeEnvOrFolder $env:LOCALAPPDATA 'LocalApplicationData'",
    "$tempRoot = if ($env:TEMP -and $env:TEMP.Trim()) { $env:TEMP.Trim() } else { [System.IO.Path]::GetTempPath() }",
    "$dataDir = if ($env:__MCP_UPD_DATA_DIR -and $env:__MCP_UPD_DATA_DIR.Trim()) { $env:__MCP_UPD_DATA_DIR.Trim() } elseif ($appData) { Join-Path $appData 'local-mcp' } else { '' }",
    "$logDir = if ($dataDir) { Join-Path $dataDir '.mcp-logs' } else { $tempRoot }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logFile = Join-Path $logDir 'win-updater.log'",
    "function Write-UpdLog([string]$msg) {",
    "  Add-Content -LiteralPath $logFile -Value (\"$([DateTime]::UtcNow.ToString('o')) $msg\") -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "function Get-AppPkgVer([string]$dir) {",
    "  $pkgPath = Join-Path $dir 'resources\\app\\package.json'",
    "  if (-not (Test-Path -LiteralPath $pkgPath)) { return [version]'0.0.0' }",
    "  try {",
    "    $raw = (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version",
    "    return [version](([string]$raw) -replace '^[^0-9]*', '')",
    "  } catch { return [version]'0.0.0' }",
    "}",
    "function Restore-LkgBackup([string]$lkgPath, [string]$destDir) {",
    "  if (-not $lkgPath -or -not (Test-Path -LiteralPath (Join-Path $lkgPath 'LocalMCP.exe')) -or (Test-UnsafeRootPath $destDir)) { return $false }",
    "  try {",
    "    Stop-LocalMcpProcessesInPrefix $destDir",
    "    Remove-SafeReparseOrTree $destDir",
    "    New-Item -ItemType Directory -Force -Path $destDir | Out-Null",
    "    Get-ChildItem -LiteralPath $lkgPath -Force | ForEach-Object {",
    "      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $destDir $_.Name) -Recurse -Force -ErrorAction Stop",
    "    }",
    "    return (Test-Path -LiteralPath (Join-Path $destDir 'LocalMCP.exe'))",
    "  } catch { return $false }",
    "}",
    "Write-UpdLog \"[start] waiting for pid=$targetPid installer=$installer ver=$targetVer\"",
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "if ($installer -and (Test-Path -LiteralPath $installer) -and $localAppData) {",
    "  $canonicalDir = Join-Path $localAppData 'Programs\\LocalMCP'",
    "  $legacyLowerDir = Join-Path $localAppData 'Programs\\local-mcp'",
    "  $lkgDir = Join-Path $tempRoot ('localmcp-msi-lkg-' + [DateTime]::UtcNow.Ticks)",
    "  $hasLkg = $false",
    "  if ($installer -match '\\.msi$') {",
    "    if ((Test-Path -LiteralPath (Join-Path $canonicalDir 'LocalMCP.exe')) -and -not (Test-UnsafeRootPath $canonicalDir)) {",
    "      try {",
    "        New-Item -ItemType Directory -Force -Path $lkgDir | Out-Null",
    "        Get-ChildItem -LiteralPath $canonicalDir -Force | ForEach-Object {",
    "          Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $lkgDir $_.Name) -Recurse -Force -ErrorAction Stop",
    "        }",
    "        $hasLkg = Test-Path -LiteralPath (Join-Path $lkgDir 'LocalMCP.exe')",
    "      } catch { $hasLkg = $false }",
    "    }",
    "    Stop-LocalMcpProcessesInPrefix $canonicalDir",
    "    Stop-LocalMcpProcessesInPrefix $legacyLowerDir",
    "    $msiUiFlag = if ($env:__MCP_UPD_SILENT -eq '1') { '/qn' } else { '/qb-!' }",
    "    $msiArgStr = (@('/i', $installer, 'REINSTALLMODE=amus', $msiUiFlag, '/norestart') | ForEach-Object { Format-WinProcessArg $_ }) -join ' '",
    "    $msiProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgStr -Wait -PassThru -WindowStyle Hidden",
    "    $msiCode = if ($msiProc) { [int]$msiProc.ExitCode } else { -1 }",
    "    Write-UpdLog \"[msiexec] finished ui=$msiUiFlag exitCode=$msiCode\"",
    "    $canonExe = Join-Path $canonicalDir 'LocalMCP.exe'",
    "    $lowerExe = Join-Path $legacyLowerDir 'LocalMCP.exe'",
    "    $canonVer = Get-AppPkgVer $canonicalDir",
    "    $lowerVer = Get-AppPkgVer $legacyLowerDir",
    "    if ((Test-Path -LiteralPath $canonExe) -and ($canonVer -ge $lowerVer)) {",
    "      $installDir = $canonicalDir",
    "      $targetExe = $canonExe",
    "    } elseif (Test-Path -LiteralPath $lowerExe) {",
    "      $installDir = $legacyLowerDir",
    "      $targetExe = $lowerExe",
    "    } else {",
    "      $installDir = $canonicalDir",
    "      $targetExe = $canonExe",
    "    }",
    "    $installOk = ($msiCode -eq 0 -or $msiCode -eq 3010) -and (Test-Path -LiteralPath $targetExe)",
    "    if ($installOk) {",
    "      $smokeOk = Invoke-SmokeTestExe $targetExe $tempRoot",
    "      if (-not $smokeOk) {",
    "        Write-UpdLog \"[error] post-MSI smoke test failed for $targetExe\"",
    "        $installOk = $false",
    "        if ($hasLkg -and (Restore-LkgBackup $lkgDir $canonicalDir)) {",
    "          $installDir = $canonicalDir",
    "          $targetExe = $canonExe",
    "          Write-UpdLog \"[rollback] restored LKG snapshot to $canonicalDir\"",
    "        }",
    "        Write-CircuitFailure $dataDir $targetVer 'msi_smoke_test_failed'",
    "      }",
    "    } else {",
    "      Write-UpdLog \"[error] msiexec failed (exitCode=$msiCode); keeping/restoring LKG\"",
    "      if ($hasLkg -and (-not (Test-Path -LiteralPath $canonExe))) {",
    "        [void](Restore-LkgBackup $lkgDir $canonicalDir)",
    "        $installDir = $canonicalDir",
    "        $targetExe = $canonExe",
    "      }",
    "      Write-CircuitFailure $dataDir $targetVer \"msiexec_exit_$msiCode\"",
    "    }",
    "    if ($hasLkg) { Remove-SafeReparseOrTree $lkgDir }",
    "    if ($installOk) {",
    "      Clear-StaleNsisArtifacts $canonicalDir $legacyLowerDir",
    "      Heal-WindowsShortcuts $targetExe $installDir",
    "      if (($installDir -eq $canonicalDir) -and (Test-Path -LiteralPath $legacyLowerDir) -and (Test-Path -LiteralPath $lowerExe) -and ($canonVer -ge $lowerVer) -and -not (Test-UnsafeRootPath $legacyLowerDir)) {",
    "        try {",
    "          Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop",
    "          [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyLowerDir, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    "        } catch {",
    "          Remove-SafeReparseOrTree $legacyLowerDir",
    "        }",
    "        Write-UpdLog \"[cleanup] moved legacy lowercase dir to Recycle Bin: $legacyLowerDir\"",
    "      }",
    "    }",
    "  } else {",
    "    $exeProc = Start-Process -FilePath $installer -ArgumentList @('/S') -Wait -PassThru -WindowStyle Hidden",
    "    Write-UpdLog \"[nsis] finished exitCode=$($exeProc.ExitCode)\"",
    "  }",
    "  Start-Sleep -Milliseconds 400",
    "  if ($env:__MCP_UPD_SKIP_RELAUNCH -eq '1') {",
    "    Write-UpdLog \"[relaunch] skipped by __MCP_UPD_SKIP_RELAUNCH\"",
    "  } elseif ($targetExe -and (Test-Path -LiteralPath $targetExe)) {",
    "    $instPrefixDir = Split-Path -Parent $targetExe",
    "    $running = Get-LocalMcpProcessesInPrefix $instPrefixDir",
    "    if (-not $running) {",
    "      [void](Invoke-RelaunchTargetExe $targetExe $argsJson '')",
    "    } else {",
    "      Write-UpdLog \"[relaunch] skipped because LocalMCP in $instPrefixDir is already running\"",
    "    }",
    "  } else {",
    "    Write-UpdLog \"[error] targetExe missing after install: $targetExe\"",
    "  }",
    "  Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function buildWindowsFastSwapScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UPD_PID",
    "$mode = ([string]$env:__MCP_UPD_SWAP_MODE).Trim()",
    "$zipPath = ([string]$env:__MCP_UPD_ZIP).Trim()",
    "$stagedRoot = ([string]$env:__MCP_UPD_STAGED_DIR).Trim().TrimEnd('\\')",
    "$installDir = ([string]$env:__MCP_UPD_INSTALL_DIR).Trim().TrimEnd('\\')",
    "$dataDir = ([string]$env:__MCP_UPD_DATA_DIR).Trim()",
    "$targetVer = ([string]$env:__MCP_UPD_VERSION).Trim()",
    "$argsJson = $env:__MCP_UPD_ARGS_JSON",
    "$overlayScript = ([string]$env:__MCP_UPD_OVERLAY_SCRIPT).Trim()",
    "$overlayLock = ([string]$env:__MCP_UPD_OVERLAY_LOCK).Trim()",
    ...buildPsUpdaterSafetyHelpers(),
    ...buildPsInstalledPostHelpers(),
    "$appData = Get-SafeEnvOrFolder $env:APPDATA 'ApplicationData'",
    "$localAppData = Get-SafeEnvOrFolder $env:LOCALAPPDATA 'LocalApplicationData'",
    "$tempRoot = if ($env:TEMP -and $env:TEMP.Trim()) { $env:TEMP.Trim() } else { [System.IO.Path]::GetTempPath() }",
    "if (-not $dataDir) {",
    "  if ($mode -eq 'portable_zip' -and $installDir) { $dataDir = Join-Path $installDir 'data' }",
    "  elseif ($appData) { $dataDir = Join-Path $appData 'local-mcp' }",
    "}",
    "$logDir = if ($dataDir) { Join-Path $dataDir '.mcp-logs' } else { $tempRoot }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logFile = Join-Path $logDir 'win-updater.log'",
    "function Write-UpdLog([string]$msg) {",
    "  Add-Content -LiteralPath $logFile -Value (\"$([DateTime]::UtcNow.ToString('o')) $msg\") -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "$overlayProc = $null",
    "function Stop-CutoverOverlay {",
    "  if ($overlayLock) { Remove-Item -LiteralPath $overlayLock -Force -ErrorAction SilentlyContinue }",
    "  if ($overlayScript) { Remove-Item -LiteralPath $overlayScript -Force -ErrorAction SilentlyContinue }",
    "}",
    "if (($env:__MCP_UPD_SILENT -ne '1') -and ($env:__MCP_UPD_SKIP_RELAUNCH -ne '1') -and $overlayScript -and (Test-Path -LiteralPath $overlayScript)) {",
    "  if ($overlayLock) { Set-Content -LiteralPath $overlayLock -Value '1' -Encoding ASCII -ErrorAction SilentlyContinue }",
    "  $overlayArgStr = (@('-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-STA','-File',$overlayScript) | ForEach-Object { Format-WinProcessArg $_ }) -join ' '",
    "  $overlayProc = Start-Process -FilePath 'powershell.exe' -ArgumentList $overlayArgStr -PassThru -WindowStyle Hidden",
    "}",
    "Write-UpdLog \"[fast-swap] start mode=$mode pid=$targetPid ver=$targetVer staged=$stagedRoot installDir=$installDir\"",
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "Stop-LocalMcpProcessesInPrefix $installDir",
    "$guardOk = $installDir -and -not (Test-UnsafeRootPath $installDir)",
    "if ($guardOk) {",
    "  $instItem = Get-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue",
    "  if (-not $instItem -or -not $instItem.PSIsContainer -or ($instItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $guardOk = $false }",
    "}",
    "$targetExe = Join-Path $installDir 'LocalMCP.exe'",
    "$swapSucceeded = $false",
    "$stageWrapToRemove = ''",
    "if (-not $guardOk) {",
    "  Write-UpdLog \"[fast-swap][error] unsafe installDir: $installDir\"",
    "  Write-CircuitFailure $dataDir $targetVer 'win_install_dir_unsafe'",
    "} else {",
    "  try {",
    "    if ($mode -eq 'app_delta') {",
    "      $resDir = Join-Path $installDir 'resources'",
    "      $appDir = Join-Path $resDir 'app'",
    "      $lkgAppDir = Join-Path $resDir 'app.lkg'",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'desktop\\main.cjs'))) {",
    "        if (-not $zipPath -or -not (Test-Path -LiteralPath $zipPath)) { throw 'Missing staged app delta dir and archive' }",
    "        $stageWrapToRemove = Join-Path $resDir ('.app-stage-' + [DateTime]::UtcNow.Ticks)",
    "        Expand-ZipSafeFast $zipPath $stageWrapToRemove",
    "        if (Test-Path -LiteralPath (Join-Path $stageWrapToRemove 'desktop\\main.cjs')) { $stagedRoot = $stageWrapToRemove }",
    "        else {",
    "          $candMain = Get-ChildItem -LiteralPath $stageWrapToRemove -Filter 'main.cjs' -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*\\desktop\\main.cjs' } | Select-Object -First 1",
    "          if ($candMain) { $stagedRoot = Split-Path -Parent $candMain.DirectoryName }",
    "        }",
    "      }",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'desktop\\main.cjs'))) { throw 'Invalid staged app delta payload' }",
    "      Remove-SafeReparseOrTree $lkgAppDir",
    "      $hasAppLkg = $false",
    "      if (Test-Path -LiteralPath $appDir) {",
    "        $hasAppLkg = Move-DirectoryAtomicWithRetry $appDir $lkgAppDir",
    "        if (-not $hasAppLkg) { throw \"Failed to move current app to LKG: $lkgAppDir\" }",
    "      }",
    "      if (-not (Move-DirectoryAtomicWithRetry $stagedRoot $appDir)) {",
    "        if ($hasAppLkg) { [void](Move-DirectoryAtomicWithRetry $lkgAppDir $appDir) }",
    "        throw 'Failed to flip staged app directory into place'",
    "      }",
    "      if ($stageWrapToRemove -and ($stageWrapToRemove -ne $stagedRoot)) { Remove-SafeReparseOrTree $stageWrapToRemove }",
    "      if (-not (Invoke-SmokeTestExe $targetExe $tempRoot)) {",
    "        Remove-SafeReparseOrTree $appDir",
    "        if ($hasAppLkg) { [void](Move-DirectoryAtomicWithRetry $lkgAppDir $appDir) }",
    "        throw 'Post-swap app-delta smoke test failed; rolled back'",
    "      }",
    "      if ($env:__MCP_UPD_SKIP_SHELL_INTEGRATION -ne '1') {",
    "        Update-HkcuDisplayVersion $installDir $targetVer",
    "      }",
    "      $swapSucceeded = $true",
    "      Write-UpdLog \"[fast-swap][app_delta] swapped app directory cleanly to v$targetVer\"",
    "    } elseif ($mode -eq 'installed_zip') {",
    "      $parentDir = Split-Path -Parent $installDir",
    "      $lkgDir = Join-Path $parentDir 'LocalMCP.lkg'",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'LocalMCP.exe'))) {",
    "        if (-not $zipPath -or -not (Test-Path -LiteralPath $zipPath)) { throw 'Missing staged install dir and archive' }",
    "        $stageWrapToRemove = Join-Path $parentDir ('.LocalMCP-stage-' + [DateTime]::UtcNow.Ticks)",
    "        Expand-ZipSafeFast $zipPath $stageWrapToRemove",
    "        if (Test-Path -LiteralPath (Join-Path $stageWrapToRemove 'LocalMCP.exe')) { $stagedRoot = $stageWrapToRemove }",
    "        else {",
    "          $subExe = Get-ChildItem -LiteralPath $stageWrapToRemove -Filter 'LocalMCP.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "          if ($subExe) { $stagedRoot = $subExe.DirectoryName }",
    "        }",
    "        $stagedExe = Join-Path $stagedRoot 'LocalMCP.exe'",
    "        if (-not (Invoke-SmokeTestExe $stagedExe $tempRoot)) { throw 'Pre-swap smoke test failed on staged executable' }",
    "      }",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'LocalMCP.exe')) -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'resources\\app\\desktop\\main.cjs'))) {",
    "        throw 'Incomplete staged Windows executable directory'",
    "      }",
    "      Remove-SafeReparseOrTree (Join-Path $stagedRoot 'portable.flag')",
    "      Remove-SafeReparseOrTree (Join-Path $stagedRoot 'data')",
    "      Remove-SafeReparseOrTree $lkgDir",
    "      $hasLkg = Move-DirectoryAtomicWithRetry $installDir $lkgDir",
    "      if (-not $hasLkg) { throw \"Failed to move $installDir to $lkgDir\" }",
    "      if (-not (Move-DirectoryAtomicWithRetry $stagedRoot $installDir)) {",
    "        [void](Move-DirectoryAtomicWithRetry $lkgDir $installDir)",
    "        throw \"Failed to rename $stagedRoot to $installDir\"",
    "      }",
    "      if ($stageWrapToRemove -and ($stageWrapToRemove -ne $stagedRoot)) { Remove-SafeReparseOrTree $stageWrapToRemove }",
    "      $stagedParentWrap = Split-Path -Parent $stagedRoot",
    "      if ($stagedParentWrap -and ($stagedParentWrap.TrimEnd('\\').ToLowerInvariant() -ne $parentDir.TrimEnd('\\').ToLowerInvariant()) -and ((Split-Path -Leaf $stagedParentWrap) -like '.LocalMCP-stage-*')) {",
    "        Remove-SafeReparseOrTree $stagedParentWrap",
    "      }",
    "      if ($env:__MCP_UPD_SKIP_SHELL_INTEGRATION -ne '1') {",
    "        Clear-StaleNsisArtifacts $installDir (Join-Path $localAppData 'Programs\\local-mcp')",
    "        Update-HkcuDisplayVersion $installDir $targetVer",
    "        Heal-WindowsShortcuts $targetExe $installDir",
    "      }",
    "      $swapSucceeded = $true",
    "      Write-UpdLog \"[fast-swap][installed_zip] O(1) directory flip succeeded to v$targetVer\"",
    "    } elseif ($mode -eq 'portable_zip') {",
    "      $lkgDir = Join-Path $installDir '.LocalMCP-lkg'",
    "      if (-not (Test-Path -LiteralPath (Join-Path $installDir 'portable.flag'))) { throw 'Missing portable.flag marker' }",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'LocalMCP.exe'))) {",
    "        if (-not $zipPath -or -not (Test-Path -LiteralPath $zipPath)) { throw 'Missing staged portable dir and archive' }",
    "        $stageWrapToRemove = Join-Path $installDir ('.LocalMCP-stage-' + [DateTime]::UtcNow.Ticks)",
    "        Expand-ZipSafeFast $zipPath $stageWrapToRemove",
    "        if (Test-Path -LiteralPath (Join-Path $stageWrapToRemove 'LocalMCP.exe')) { $stagedRoot = $stageWrapToRemove }",
    "        else {",
    "          $subExe = Get-ChildItem -LiteralPath $stageWrapToRemove -Filter 'LocalMCP.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "          if ($subExe) { $stagedRoot = $subExe.DirectoryName }",
    "        }",
    "        $stagedExe = Join-Path $stagedRoot 'LocalMCP.exe'",
    "        if (-not (Invoke-SmokeTestExe $stagedExe $tempRoot)) { throw 'Pre-swap smoke test failed on staged portable executable' }",
    "      }",
    "      if (-not $stagedRoot -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'LocalMCP.exe')) -or -not (Test-Path -LiteralPath (Join-Path $stagedRoot 'resources\\app\\desktop\\main.cjs'))) {",
    "        throw 'Incomplete staged portable directory'",
    "      }",
    "      Remove-SafeReparseOrTree $lkgDir",
    "      New-Item -ItemType Directory -Force -Path $lkgDir | Out-Null",
    "      $movedOld = $false",
    "      Get-ChildItem -LiteralPath $installDir -Force -ErrorAction Stop | ForEach-Object {",
    "        $n = $_.Name",
    "        if ($n -ne 'data' -and $n -ne 'portable.flag' -and $n -ne '.LocalMCP-lkg' -and ($n -notlike '.LocalMCP-stage-*')) {",
    "          if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { Remove-SafeReparseOrTree $_.FullName }",
    "          else {",
    "            [System.IO.Directory]::Move($_.FullName, (Join-Path $lkgDir $n))",
    "            $movedOld = $true",
    "          }",
    "        }",
    "      }",
    "      try {",
    "        Get-ChildItem -LiteralPath $stagedRoot -Force -ErrorAction Stop | ForEach-Object {",
    "          $n = $_.Name",
    "          if ($n -ne 'data' -and $n -ne 'portable.flag') {",
    "            $dstEntry = Join-Path $installDir $n",
    "            if (Test-Path -LiteralPath $dstEntry) { Remove-SafeReparseOrTree $dstEntry }",
    "            [System.IO.Directory]::Move($_.FullName, $dstEntry)",
    "          }",
    "        }",
    "      } catch {",
    "        if ($movedOld) {",
    "          Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "            $n = $_.Name",
    "            if ($n -ne 'data' -and $n -ne 'portable.flag' -and $n -ne '.LocalMCP-lkg' -and ($n -notlike '.LocalMCP-stage-*')) { Remove-SafeReparseOrTree $_.FullName }",
    "          }",
    "          Get-ChildItem -LiteralPath $lkgDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "            try { [System.IO.Directory]::Move($_.FullName, (Join-Path $installDir $_.Name)) } catch {}",
    "          }",
    "        }",
    "        throw",
    "      }",
    "      $flagPath = Join-Path $installDir 'portable.flag'",
    "      if (-not (Test-Path -LiteralPath $flagPath)) { Set-Content -LiteralPath $flagPath -Value \"portable=1`n\" -Encoding UTF8 }",
    "      if ($stageWrapToRemove) { Remove-SafeReparseOrTree $stageWrapToRemove }",
    "      Get-ChildItem -LiteralPath $installDir -Filter '.LocalMCP-stage-*' -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object { Remove-SafeReparseOrTree $_.FullName }",
    "      $swapSucceeded = $true",
    "      Write-UpdLog \"[fast-swap][portable_zip] O(1) swap succeeded preserving data/ to v$targetVer\"",
    "    } else {",
    "      throw \"Unknown fast-swap mode: $mode\"",
    "    }",
    "  } catch {",
    "    Write-UpdLog \"[fast-swap][error] $($_.Exception.Message)\"",
    "    if ($stageWrapToRemove) { Remove-SafeReparseOrTree $stageWrapToRemove }",
    "    Write-CircuitFailure $dataDir $targetVer $_.Exception.Message",
    "  }",
    "}",
    "if ($zipPath -and (Test-Path -LiteralPath $zipPath)) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }",
    "if ($swapSucceeded -and $zipPath) { Remove-Item -LiteralPath \"$zipPath.verified.json\" -Force -ErrorAction SilentlyContinue }",
    "$launchedProc = $null",
    "if ($env:__MCP_UPD_SKIP_RELAUNCH -eq '1') {",
    "  Write-UpdLog \"[fast-swap][relaunch] skipped by __MCP_UPD_SKIP_RELAUNCH\"",
    "} elseif (Test-Path -LiteralPath $targetExe) {",
    "  $running = Get-LocalMcpProcessesInPrefix $installDir",
    "  if (-not $running) {",
    "    $launchedProc = Invoke-RelaunchTargetExe $targetExe $argsJson '[fast-swap]'",
    "    if ($overlayLock -and $launchedProc) {",
    "      for ($w = 0; $w -lt 25; $w++) {",
    "        try {",
    "          $launchedProc.Refresh()",
    "          if ($launchedProc.HasExited) { break }",
    "          if ($launchedProc.MainWindowHandle -ne [IntPtr]::Zero) { break }",
    "        } catch {}",
    "        Start-Sleep -Milliseconds 150",
    "      }",
    "    }",
    "  } else {",
    "    Write-UpdLog \"[fast-swap][relaunch] skipped because LocalMCP in $installDir is already running\"",
    "  }",
    "} else {",
    "  Write-UpdLog \"[fast-swap][relaunch][error] targetExe missing: $targetExe\"",
    "}",
    "Stop-CutoverOverlay",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function spawnDetachedWindowsPsScript({ scriptPath, env = process.env, spawnFn = spawn }) {
  const vbsPath = `${scriptPath}.vbs`;
  const vbsBody = [
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Run "powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """", 0, False',
  ].join("\r\n") + "\r\n";
  fs.writeFileSync(vbsPath, vbsBody, "ascii");
  const childEnv = { ...env, __MCP_UPD_VBS: vbsPath };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("wscript.exe", ["//B", "//NoLogo", vbsPath, scriptPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: childEnv,
  });
  child?.unref?.();
  return { vbsPath, child };
}

function launchWindowsSilentInstaller({
  installerPath,
  currentPid = process.pid,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  forceSilent = true,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const targetExe = path.join(localAppData, "Programs", "LocalMCP", "LocalMCP.exe");
  const scriptPath = path.join(tmpDir, `localmcp-win-update-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsSilentUpdateScript() + "\r\n", "utf8");
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const isSilent = Boolean(forceSilent) || args.includes("--silent");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UPD_PID: String(currentPid),
      __MCP_UPD_INSTALLER: installerPath,
      __MCP_UPD_TARGET_EXE: targetExe,
      __MCP_UPD_VERSION: String(targetVersion || ""),
      __MCP_UPD_DATA_DIR: String(dataDir || ""),
      __MCP_UPD_SILENT: isSilent ? "1" : "0",
      __MCP_UPD_ARGS_JSON: JSON.stringify(args),
    },
  });
  return { scriptPath, vbsPath, targetExe };
}

function launchWindowsFastUpdater({
  swapMode = "installed_zip",
  zipPath = "",
  stagedRoot = "",
  installDir = "",
  currentPid = process.pid,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  forceSilent = false,
  overlayText = "",
  theme = "dark",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  const modeClean = String(swapMode || "installed_zip").trim();
  const resolvedInstall = installDir || (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "LocalMCP") : "");
  if (!resolvedInstall) {
    throw new Error("Missing installDir for Windows fast swap updater.");
  }
  const expectedDirMode = modeClean === "portable_zip" ? "portable" : "installed";
  if (modeClean === "portable_zip") {
    const safeCheck = validateSafeInstallDir(resolvedInstall, { expectedMode: "portable", env });
    if (!safeCheck.ok) {
      throw new Error(`Refusing unsafe portable installDir (${safeCheck.reason}): ${resolvedInstall}`);
    }
  } else {
    const safeCheck = validateSafeInstallDir(resolvedInstall, { expectedMode: expectedDirMode, env });
    if (!safeCheck.ok) {
      throw new Error(`Refusing unsafe Windows installDir (${safeCheck.reason}): ${resolvedInstall}`);
    }
  }
  const stamp = Date.now();
  const scriptPath = path.join(tmpDir, `localmcp-win-fast-update-${stamp}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsFastSwapScript() + "\r\n", "utf8");
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const isSilent = Boolean(forceSilent) || args.includes("--silent");
  let overlayScriptPath = "";
  let overlayLockPath = "";
  if (!isSilent) {
    overlayScriptPath = path.join(tmpDir, `localmcp-win-overlay-${stamp}.ps1`);
    overlayLockPath = path.join(tmpDir, `localmcp-win-overlay-${stamp}.lock`);
    fs.writeFileSync(overlayScriptPath, "\uFEFF" + buildWinCutoverOverlayPs() + "\r\n", "utf8");
  }
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UPD_PID: String(currentPid),
      __MCP_UPD_SWAP_MODE: modeClean,
      __MCP_UPD_ZIP: String(zipPath || ""),
      __MCP_UPD_STAGED_DIR: String(stagedRoot || ""),
      __MCP_UPD_INSTALL_DIR: path.resolve(resolvedInstall),
      __MCP_UPD_DATA_DIR: String(dataDir || ""),
      __MCP_UPD_VERSION: String(targetVersion || ""),
      __MCP_UPD_SILENT: isSilent ? "1" : "0",
      __MCP_UPD_OVERLAY_SCRIPT: overlayScriptPath,
      __MCP_UPD_OVERLAY_LOCK: overlayLockPath,
      __MCP_UPD_UI_TEXT: String(overlayText || `LocalMCP · Launching v${targetVersion}...`),
      __MCP_UPD_THEME: theme === "light" ? "light" : "dark",
      __MCP_UPD_ARGS_JSON: JSON.stringify(args),
    },
  });
  return {
    scriptPath,
    vbsPath,
    overlayScriptPath,
    overlayLockPath,
    installDir: path.resolve(resolvedInstall),
    targetExe: path.join(path.resolve(resolvedInstall), "LocalMCP.exe"),
  };
}

function buildWindowsPortableUpdateScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UPD_PID",
    "$zipPath = $env:__MCP_UPD_ZIP",
    "$installDir = ([string]$env:__MCP_UPD_INSTALL_DIR).Trim().TrimEnd('\\')",
    "$argsJson = $env:__MCP_UPD_ARGS_JSON",
    "$targetVer = ([string]$env:__MCP_UPD_VERSION).Trim()",
    ...buildPsUpdaterSafetyHelpers(),
    ...buildPsInstalledPostHelpers(),
    "$tempRoot = if ($env:TEMP -and $env:TEMP.Trim()) { $env:TEMP.Trim() } else { [System.IO.Path]::GetTempPath() }",
    "$dataDir = if ($env:__MCP_UPD_DATA_DIR -and $env:__MCP_UPD_DATA_DIR.Trim()) { $env:__MCP_UPD_DATA_DIR.Trim() } elseif ($installDir) { Join-Path $installDir 'data' } else { '' }",
    "$logDir = if ($dataDir) { Join-Path $dataDir '.mcp-logs' } else { $tempRoot }",
    "New-Item -ItemType Directory -Force -Path $logDir | Out-Null",
    "$logFile = Join-Path $logDir 'win-updater.log'",
    "function Write-UpdLog([string]$msg) {",
    "  Add-Content -LiteralPath $logFile -Value (\"$([DateTime]::UtcNow.ToString('o')) $msg\") -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "Write-UpdLog \"[portable] waiting for pid=$targetPid zip=$zipPath ver=$targetVer\"",
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "$guardOk = $false",
    "if ($installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  $instItem = Get-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue",
    "  if ($instItem -and $instItem.PSIsContainer -and -not ($instItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {",
    "    if ((Test-Path -LiteralPath (Join-Path $installDir 'portable.flag')) -and (Test-Path -LiteralPath (Join-Path $installDir 'LocalMCP.exe')) -and (Test-Path -LiteralPath (Join-Path $installDir 'resources\\app\\package.json'))) {",
    "      $guardOk = $true",
    "    }",
    "  }",
    "}",
    "$stageDir = if ($installDir) { Join-Path $installDir ('.LocalMCP-stage-' + [DateTime]::UtcNow.Ticks) } else { Join-Path $tempRoot ('localmcp-portable-stage-' + [DateTime]::UtcNow.Ticks) }",
    "$lkgDir = if ($installDir) { Join-Path $installDir '.LocalMCP-lkg' } else { Join-Path $tempRoot ('localmcp-portable-bak-' + [DateTime]::UtcNow.Ticks) }",
    "if (-not $guardOk) {",
    "  Write-UpdLog \"[portable][error] installDir failed safety/marker validation: $installDir\"",
    "  Write-CircuitFailure $dataDir $targetVer 'portable_install_dir_unsafe'",
    "} elseif ($zipPath -and (Test-Path -LiteralPath $zipPath)) {",
    "  $hadBackup = $false",
    "  try {",
    "    Expand-ZipSafeFast $zipPath $stageDir",
    "    $srcRoot = $stageDir",
    "    if (-not (Test-Path -LiteralPath (Join-Path $srcRoot 'LocalMCP.exe'))) {",
    "      $subExe = Get-ChildItem -LiteralPath $stageDir -Filter 'LocalMCP.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "      if ($subExe) { $srcRoot = $subExe.DirectoryName }",
    "    }",
    "    $stagedExe = Join-Path $srcRoot 'LocalMCP.exe'",
    "    $stagedMain = Join-Path $srcRoot 'resources\\app\\desktop\\main.cjs'",
    "    if (-not (Test-Path -LiteralPath $stagedExe) -or -not (Test-Path -LiteralPath $stagedMain)) {",
    "      throw 'Missing LocalMCP.exe or resources/app/desktop/main.cjs in staged archive'",
    "    }",
    "    if (-not (Invoke-SmokeTestExe $stagedExe $tempRoot)) {",
    "      throw 'Pre-swap smoke test failed on staged portable executable'",
    "    }",
    "    Stop-LocalMcpProcessesInPrefix $installDir",
    "    Start-Sleep -Milliseconds 150",
    "    Remove-SafeReparseOrTree $lkgDir",
    "    New-Item -ItemType Directory -Force -Path $lkgDir | Out-Null",
    "    Get-ChildItem -LiteralPath $installDir -Force -ErrorAction Stop | ForEach-Object {",
    "      $n = $_.Name",
    "      if ($n -ne 'data' -and $n -ne 'portable.flag' -and $n -ne '.LocalMCP-lkg' -and ($n -notlike '.LocalMCP-stage-*')) {",
    "        if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) {",
    "          Remove-SafeReparseOrTree $_.FullName",
    "        } else {",
    "          [System.IO.Directory]::Move($_.FullName, (Join-Path $lkgDir $n))",
    "          $hadBackup = $true",
    "        }",
    "      }",
    "    }",
    "    Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction Stop | ForEach-Object {",
    "      $n = $_.Name",
    "      if ($n -ne 'data' -and $n -ne 'portable.flag') {",
    "        [System.IO.Directory]::Move($_.FullName, (Join-Path $installDir $n))",
    "      }",
    "    }",
    "    $flagPath = Join-Path $installDir 'portable.flag'",
    "    if (-not (Test-Path -LiteralPath $flagPath)) { Set-Content -LiteralPath $flagPath -Value \"portable=1`n\" -Encoding UTF8 }",
    "    $installedExe = Join-Path $installDir 'LocalMCP.exe'",
    "    if (-not (Invoke-SmokeTestExe $installedExe $tempRoot)) {",
    "      throw 'Post-swap smoke test failed on portable executable'",
    "    }",
    "    Write-UpdLog \"[portable] O(1) swap preserved data/ and verified smoke test in $installDir\"",
    "  } catch {",
    "    Write-UpdLog \"[portable] update failed: $($_.Exception.Message)\"",
    "    if ($hadBackup -and (Test-Path -LiteralPath $lkgDir)) {",
    "      Stop-LocalMcpProcessesInPrefix $installDir",
    "      Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "        $n = $_.Name",
    "        if ($n -ne 'data' -and $n -ne 'portable.flag' -and $n -ne '.LocalMCP-lkg' -and ($n -notlike '.LocalMCP-stage-*')) {",
    "          Remove-SafeReparseOrTree $_.FullName",
    "        }",
    "      }",
    "      Get-ChildItem -LiteralPath $lkgDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "        try { [System.IO.Directory]::Move($_.FullName, (Join-Path $installDir $_.Name)) } catch {}",
    "      }",
    "      Write-UpdLog \"[portable][rollback] restored LKG backup into $installDir\"",
    "    }",
    "    Write-CircuitFailure $dataDir $targetVer $_.Exception.Message",
    "  }",
    "  Remove-SafeReparseOrTree $lkgDir",
    "  Remove-SafeReparseOrTree $stageDir",
    "  Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue",
    "}",
    "$targetExe = Join-Path $installDir 'LocalMCP.exe'",
    "if ($env:__MCP_UPD_SKIP_RELAUNCH -eq '1') {",
    "  Write-UpdLog \"[portable][relaunch] skipped by __MCP_UPD_SKIP_RELAUNCH\"",
    "} elseif (Test-Path -LiteralPath $targetExe) {",
    "  $running = Get-LocalMcpProcessesInPrefix $installDir",
    "  if (-not $running) {",
    "    [void](Invoke-RelaunchTargetExe $targetExe $argsJson '[portable]')",
    "  } else {",
    "    Write-UpdLog \"[portable][relaunch] skipped because LocalMCP in $installDir is already running\"",
    "  }",
    "} else {",
    "  Write-UpdLog \"[portable][relaunch][error] targetExe missing: $targetExe\"",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function launchWindowsPortableUpdater({
  zipPath,
  currentPid = process.pid,
  installDir,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!zipPath || !installDir) {
    throw new Error("Missing zipPath or installDir for portable update.");
  }
  const safeCheck = validateSafeInstallDir(installDir, { expectedMode: "portable", env });
  if (!safeCheck.ok) {
    throw new Error(`Refusing unsafe portable installDir (${safeCheck.reason}): ${installDir}`);
  }
  const scriptPath = path.join(tmpDir, `localmcp-win-portable-update-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsPortableUpdateScript() + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UPD_PID: String(currentPid),
      __MCP_UPD_ZIP: zipPath,
      __MCP_UPD_INSTALL_DIR: safeCheck.resolved,
      __MCP_UPD_DATA_DIR: String(dataDir || ""),
      __MCP_UPD_VERSION: String(targetVersion || ""),
      __MCP_UPD_ARGS_JSON: JSON.stringify(Array.isArray(relaunchArgs) ? relaunchArgs : []),
    },
  });
  return { scriptPath, vbsPath, installDir: safeCheck.resolved, targetExe: path.join(safeCheck.resolved, "LocalMCP.exe") };
}

function healWindowsInstalledShortcuts({
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
  shellApi = null,
  dirs = {},
} = {}) {
  if (platform !== "win32" || !execPath || !shellApi || typeof shellApi.writeShortcutLink !== "function") {
    return { healed: false, reason: "unsupported" };
  }
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const canonicalDir = path.win32.normalize(path.join(localAppData, "Programs", "LocalMCP"));
  const normExec = path.win32.normalize(String(execPath));
  if (
    !normExec.toLowerCase().startsWith(`${canonicalDir.toLowerCase()}\\`) ||
    path.win32.basename(normExec).toLowerCase() !== "localmcp.exe" ||
    !fs.existsSync(execPath)
  ) {
    return { healed: false, reason: "not_canonical_installed_exe" };
  }

  const userProfile = env.USERPROFILE || os.homedir();
  const appData = env.APPDATA || path.join(userProfile, "AppData", "Roaming");
  const publicRoot = env.PUBLIC || "C:\\Users\\Public";
  const programData = env.ProgramData || "C:\\ProgramData";

  const userDesktopDir = dirs.userDesktopDir || path.join(userProfile, "Desktop");
  const userProgramsDir =
    dirs.userProgramsDir || path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
  const publicDesktopDir = dirs.publicDesktopDir || path.join(publicRoot, "Desktop");
  const publicProgramsDir =
    dirs.publicProgramsDir || path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs");

  const shortcutFile = "本地智控.lnk";
  const userDesktopLnk = path.join(userDesktopDir, shortcutFile);
  const userStartMenuLnk = path.join(userProgramsDir, shortcutFile);
  const publicDesktopLnk = path.join(publicDesktopDir, shortcutFile);
  const publicStartMenuLnk = path.join(publicProgramsDir, shortcutFile);

  const inspectLnk = (lnkPath) => {
    if (!lnkPath || !fs.existsSync(lnkPath)) {
      return { exists: false, valid: false, target: "" };
    }
    try {
      const info = shellApi.readShortcutLink(lnkPath);
      const target = String(info?.target || "").trim();
      if (!target || !fs.existsSync(target)) {
        return { exists: true, valid: false, target };
      }
      const valid = path.win32.normalize(target).toLowerCase() === normExec.toLowerCase();
      return { exists: true, valid, target };
    } catch {
      return { exists: true, valid: false, target: "" };
    }
  };

  const workDir = path.dirname(execPath);
  const details = {
    target: execPath,
    cwd: workDir,
    icon: execPath,
    iconIndex: 0,
    description: "本地智控 (LocalMCP)",
    appUserModelId: "dev.localmcp.desktop",
  };

  const writeFreshShortcut = (lnkPath) => {
    fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
    if (fs.existsSync(lnkPath)) {
      try {
        fs.unlinkSync(lnkPath);
      } catch {}
    }
    const ok = shellApi.writeShortcutLink(lnkPath, "create", details);
    return Boolean(ok);
  };

  const removedPublic = [];
  const removedDuplicates = [];
  const repaired = [];
  let hadBrokenPublicDesktop = false;

  for (const pubLnk of [publicDesktopLnk, publicStartMenuLnk]) {
    const st = inspectLnk(pubLnk);
    if (st.exists && !st.valid) {
      if (pubLnk === publicDesktopLnk) hadBrokenPublicDesktop = true;
      try {
        fs.unlinkSync(pubLnk);
        removedPublic.push(pubLnk);
      } catch {
        try {
          if (shellApi.writeShortcutLink(pubLnk, "replace", details)) {
            repaired.push(pubLnk);
            if (pubLnk === publicDesktopLnk) hadBrokenPublicDesktop = false;
          }
        } catch {}
      }
    }
  }

  let hadDuplicateUserDesktop = false;
  const duplicateRe = /^(?:本地智控|LocalMCP)\s*\(\d+\)\.lnk$/i;
  for (const dirPath of [userDesktopDir, userProgramsDir]) {
    if (!dirPath || !fs.existsSync(dirPath)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!duplicateRe.test(name)) continue;
      const dupPath = path.join(dirPath, name);
      const st = inspectLnk(dupPath);
      const isOwnedOrBroken =
        !st.target ||
        !fs.existsSync(st.target) ||
        st.valid ||
        /localmcp\.exe$/i.test(path.win32.basename(st.target));
      if (!isOwnedOrBroken) continue;
      try {
        fs.unlinkSync(dupPath);
        removedDuplicates.push(dupPath);
        if (dirPath === userDesktopDir) hadDuplicateUserDesktop = true;
      } catch {}
    }
  }

  const smState = inspectLnk(userStartMenuLnk);
  if (!smState.exists || !smState.valid) {
    try {
      if (writeFreshShortcut(userStartMenuLnk)) {
        repaired.push(userStartMenuLnk);
      }
    } catch {}
  }

  const dkState = inspectLnk(userDesktopLnk);
  if (
    (dkState.exists && !dkState.valid) ||
    (!dkState.exists && (hadBrokenPublicDesktop || hadDuplicateUserDesktop))
  ) {
    try {
      if (writeFreshShortcut(userDesktopLnk)) {
        repaired.push(userDesktopLnk);
      }
    } catch {}
  }

  return {
    healed: repaired.length > 0 || removedPublic.length > 0 || removedDuplicates.length > 0,
    repaired,
    removedPublic,
    removedDuplicates,
  };
}

function cleanupLegacyProgramFilesInstall({
  execPath = process.execPath,
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (platform !== "win32" || !dataDir) return { triggered: false, reason: "non_win32" };
  if (isLegacyProgramFilesInstall(execPath, platform, env)) {
    return { triggered: false, reason: "still_running_in_program_files" };
  }
  const flagPath = path.join(dataDir, ".mcp-artifacts", "legacy-pf-cleanup-attempted.flag");
  if (fs.existsSync(flagPath)) {
    return { triggered: false, reason: "already_attempted" };
  }
  const pfDir = path.join(env.ProgramFiles || "C:\\Program Files", "LocalMCP");
  const legacyUninstaller = path.join(pfDir, "Uninstall LocalMCP.exe");
  const legacyExe = path.join(pfDir, "LocalMCP.exe");
  if (!fs.existsSync(legacyUninstaller) && !fs.existsSync(legacyExe)) {
    return { triggered: false, reason: "no_legacy_uninstaller" };
  }

  fs.mkdirSync(path.dirname(flagPath), { recursive: true });
  fs.writeFileSync(flagPath, `${new Date().toISOString()}\n`, "utf8");

  const psLines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$uninst = $env:__MCP_LEGACY_UNINST",
    "$currentExe = $env:__MCP_CURRENT_EXE",
    "$flagFile = $env:__MCP_CLEANUP_FLAG",
    "if ($uninst -and (Test-Path -LiteralPath $uninst)) {",
    "  try { Start-Process -FilePath $uninst -ArgumentList @('/S') -Wait -WindowStyle Hidden -ErrorAction Stop } catch {}",
    "}",
    "if ($currentExe -and (Test-Path -LiteralPath $currentExe)) {",
    "  $wsh = New-Object -ComObject WScript.Shell",
    "  $userLnks = @(",
    "    (Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'),",
    "    (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'),",
    "    'C:\\Users\\Public\\Desktop\\本地智控.lnk',",
    "    'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\本地智控.lnk'",
    "  )",
    "  foreach ($lnk in $userLnks) {",
    "    if (Test-Path -LiteralPath $lnk) {",
    "      $sc = $wsh.CreateShortcut($lnk)",
    "      if ($sc.TargetPath -match 'Program Files\\\\LocalMCP') {",
    "        try {",
    "          $sc.TargetPath = $currentExe",
    "          $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "          $sc.Save()",
    "        } catch {}",
    "      }",
    "    }",
    "  }",
    "  $userDeskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'",
    "  if (-not (Test-Path -LiteralPath $userDeskLnk) -and -not (Test-Path -LiteralPath 'C:\\Users\\Public\\Desktop\\本地智控.lnk')) {",
    "    try {",
    "      $sc = $wsh.CreateShortcut($userDeskLnk)",
    "      $sc.TargetPath = $currentExe",
    "      $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "      $sc.Save()",
    "    } catch {}",
    "  }",
    "}",
    "if ($flagFile -and (-not $uninst -or -not (Test-Path -LiteralPath $uninst))) {",
    "  Set-Content -LiteralPath $flagFile -Value ([DateTime]::UtcNow.ToString('o')) -Encoding UTF8 -ErrorAction SilentlyContinue",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");

  const scriptPath = path.join(tmpDir, `localmcp-legacy-cleanup-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + psLines + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_LEGACY_UNINST: legacyUninstaller,
      __MCP_CURRENT_EXE: execPath,
      __MCP_CLEANUP_FLAG: flagPath,
    },
  });
  return { triggered: true, scriptPath, vbsPath, legacyUninstaller };
}

function cleanupLegacyNsisUserInstall({
  execPath = process.execPath,
  dataDir,
  platform = process.platform,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (platform !== "win32" || !dataDir || !execPath) return { triggered: false, reason: "non_win32" };
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const canonicalDirHost = path.join(localAppData, "Programs", "LocalMCP");
  const canonicalDirWin = path.win32.normalize(canonicalDirHost);
  const legacyLowerHost = path.join(localAppData, "Programs", "local-mcp");
  const legacyLowerWin = path.win32.normalize(legacyLowerHost);
  const normExec = path.win32.normalize(String(execPath)).toLowerCase();
  if (!normExec.startsWith(`${canonicalDirWin.toLowerCase()}\\`)) {
    return { triggered: false, reason: "not_running_in_canonical_dir" };
  }
  if (!fs.existsSync(legacyLowerHost) && !fs.existsSync(legacyLowerWin)) {
    return { triggered: false, reason: "no_legacy_lowercase_user_dir" };
  }
  try {
    const curPkg = JSON.parse(fs.readFileSync(path.join(canonicalDirHost, "resources", "app", "package.json"), "utf8"));
    const legPkg = JSON.parse(fs.readFileSync(path.join(legacyLowerHost, "resources", "app", "package.json"), "utf8"));
    if (curPkg?.version && legPkg?.version && compareSemver(legPkg.version, curPkg.version) > 0) {
      return { triggered: false, reason: "legacy_dir_has_newer_version" };
    }
  } catch {}

  const psLines = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$legacyDir = $env:__MCP_LEGACY_NSIS_DIR",
    "$currentExe = $env:__MCP_CURRENT_EXE",
    "if ($legacyDir -and (Test-Path -LiteralPath $legacyDir)) {",
    "  $normDir = $legacyDir.TrimEnd('\\').ToLowerInvariant()",
    "  Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "    if ($props -and $props.WindowsInstaller -ne 1) {",
    "      $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "      $uninst = ([string]$props.UninstallString).Trim()",
    "      $isMsi = $uninst -match '(?i)msiexec'",
    "      if (-not $isMsi -and ($loc -eq $normDir -or ($uninst -and $uninst.ToLowerInvariant().Contains($normDir)))) {",
    "        Remove-Item -LiteralPath $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue",
    "      }",
    "    }",
    "  }",
    "  if ($currentExe -and (Test-Path -LiteralPath $currentExe)) {",
    "    try {",
    "      $wsh = New-Object -ComObject WScript.Shell",
    "      foreach ($lnk in @((Join-Path ([Environment]::GetFolderPath('Desktop')) '本地智控.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) '本地智控.lnk'))) {",
    "        if (Test-Path -LiteralPath $lnk) {",
    "          $sc = $wsh.CreateShortcut($lnk)",
    "          if ($sc.TargetPath -match '(?i)Programs\\\\local-mcp\\\\LocalMCP\\.exe$') {",
    "            $sc.TargetPath = $currentExe",
    "            $sc.WorkingDirectory = Split-Path -Parent $currentExe",
    "            $sc.Save()",
    "          }",
    "        }",
    "      }",
    "    } catch {}",
    "  }",
    "  try {",
    "    Add-Type -AssemblyName Microsoft.VisualBasic -ErrorAction Stop",
    "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($legacyDir, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    "  } catch {",
    "    Remove-Item -LiteralPath $legacyDir -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");

  const scriptPath = path.join(tmpDir, `localmcp-legacy-nsis-cleanup-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + psLines + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_LEGACY_NSIS_DIR: legacyLowerWin,
      __MCP_CURRENT_EXE: execPath,
    },
  });
  return { triggered: true, scriptPath, vbsPath, legacyDir: legacyLowerWin };
}

function isInsideBoundaryPath(rootReal, candidatePath) {
  const cmpRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const cmpCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const sep = path.sep;
  const prefix = cmpRoot.endsWith(sep) ? cmpRoot : cmpRoot + sep;
  return cmpCand === cmpRoot || cmpCand.startsWith(prefix);
}

/**
 * Recursively verify with native Node fs.promises lstat/realpath that no symlink escapes rootDir.
 */
async function assertNoEscapingSymlinks(rootDir) {
  const rootReal = await fs.promises.realpath(rootDir);
  const stack = [rootDir];
  while (stack.length > 0) {
    const curDir = stack.pop();
    const entries = await fs.promises.readdir(curDir);
    for (const name of entries) {
      const fullPath = path.join(curDir, name);
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink()) {
        let linkTarget = "";
        try {
          linkTarget = await fs.promises.readlink(fullPath);
        } catch (err) {
          throw new Error(`mac_invalid_bundle_or_symlink: unable to inspect symlink (${err?.message || err})`);
        }
        const syntacticTarget = path.resolve(path.dirname(fullPath), linkTarget);
        if (!isInsideBoundaryPath(rootDir, syntacticTarget) && !isInsideBoundaryPath(rootReal, syntacticTarget)) {
          throw new Error(`mac_invalid_bundle_or_symlink: symlink target escapes staging root (${name} -> ${linkTarget})`);
        }
        try {
          const resolvedTarget = await fs.promises.realpath(fullPath);
          if (!isInsideBoundaryPath(rootReal, resolvedTarget)) {
            throw new Error(`mac_invalid_bundle_or_symlink: resolved symlink escapes staging root (${name})`);
          }
        } catch (err) {
          if (err?.message?.startsWith("mac_invalid_bundle_or_symlink:")) throw err;
          throw new Error(`mac_invalid_bundle_or_symlink: dangling or invalid symlink (${name})`);
        }
      } else if (st.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

async function findStagedMacAppBundle(stageDir) {
  const queue = [{ dir: stageDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const entries = await fs.promises.readdir(dir);
    for (const name of entries) {
      const fullPath = path.join(dir, name);
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (name.endsWith(".app") && depth <= 2) {
        return fullPath;
      }
      if (depth < 2) {
        queue.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return "";
}

/**
 * Parse ZIP central directory records in pure Node to guard against Zip Slip and unix symlink entries before extract.
 */
async function inspectZipEntriesSafe(zipPath, stageDir) {
  const fh = await fs.promises.open(zipPath, "r");
  try {
    const stat = await fh.stat();
    const size = stat.size;
    if (size < 22) throw new Error("zip_slip_or_extract_failed: archive too small");
    const tailLen = Math.min(size, 65536 + 22);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocdOff = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const cmtLen = tail.readUInt16LE(i + 20);
        if (i + 22 + cmtLen === tailLen) {
          eocdOff = i;
          break;
        }
      }
    }
    if (eocdOff < 0) return { parsed: false };
    const totalEntries = tail.readUInt16LE(eocdOff + 10);
    const cdSize = tail.readUInt32LE(eocdOff + 12);
    const cdOffset = tail.readUInt32LE(eocdOff + 16);
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      return { parsed: false };
    }
    if (cdOffset + cdSize > size) throw new Error("zip_slip_or_extract_failed: truncated central directory");
    const cdBuf = Buffer.alloc(cdSize);
    await fh.read(cdBuf, 0, cdSize, cdOffset);
    let pos = 0;
    const entries = [];
    while (pos + 46 <= cdBuf.length) {
      if (cdBuf.readUInt32LE(pos) !== 0x02014b50) break;
      const flags = cdBuf.readUInt16LE(pos + 8);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const extAttrs = cdBuf.readUInt32LE(pos + 38);
      const nameEnd = pos + 46 + nameLen;
      if (nameEnd > cdBuf.length) break;
      const rawName = cdBuf.subarray(pos + 46, nameEnd).toString(flags & 0x800 ? "utf8" : "latin1");
      const check = validateArchiveEntryPath(rawName, stageDir);
      if (!check.ok) {
        throw new Error(`zip_slip_or_extract_failed: unsafe archive entry (${rawName}: ${check.reason})`);
      }
      const unixMode = (extAttrs >>> 16) & 0xf000;
      if (unixMode === 0xa000) {
        throw new Error(`invalid_bundle_or_symlink: symlink entry rejected in archive (${rawName})`);
      }
      entries.push(rawName);
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return { parsed: true, entries };
  } finally {
    await fh.close();
  }
}

/**
 * Shared staged executable --smoke-test runner used across macOS and Windows pre-staging (also warms Defender cache).
 */
async function runStagedExecutableSmokeTest(
  smokeExe,
  { cwd = path.dirname(smokeExe), smokeFailedPrefix = "pre_swap_smoke_failed", signal = null, spawnFn = spawn, timeoutMs = 25000 } = {}
) {
  const smokeTmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "localmcp-staged-smoke-"));
  const smokeDataDir = path.join(smokeTmp, "data");
  const smokeHomeDir = path.join(smokeTmp, "home");
  await fs.promises.mkdir(smokeDataDir, { recursive: true });
  await fs.promises.mkdir(smokeHomeDir, { recursive: true });

  const childEnv = {
    ...process.env,
    LOCAL_MCP_SMOKE_DATA_DIR: smokeDataDir,
    HOME: smokeHomeDir,
    USERPROFILE: smokeHomeDir,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;

  let stdoutBuf = "";
  let stderrBuf = "";
  try {
    const exitCode = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawnFn(smokeExe, ["--smoke-test"], {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let timer = null;
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error("aborted"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error(`${smokeFailedPrefix}: staged --smoke-test timed out`));
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (c) => {
        stdoutBuf += String(c);
      });
      child.stderr?.on("data", (c) => {
        stderrBuf += String(c);
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(code ?? 1);
      });
    });
    if (exitCode !== 0 || !stdoutBuf.includes("MCP_DESKTOP_SMOKE_OK:")) {
      const detail = (stderrBuf || stdoutBuf || "").trim().split(/\r?\n/).pop() || `exit=${exitCode}`;
      throw new Error(`${smokeFailedPrefix}: ${detail}`);
    }
  } finally {
    safeRemoveDirSync(smokeTmp);
  }
}

async function runMacStagedBundleSmokeTest(appBundlePath, { signal = null, spawnFn = spawn, timeoutMs = 25000 } = {}) {
  const macOsDir = path.join(appBundlePath, "Contents", "MacOS");
  if (!fs.existsSync(macOsDir) || !fs.existsSync(path.join(appBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs"))) {
    throw new Error("mac_invalid_bundle_or_symlink: missing Contents/MacOS or Contents/Resources/app/desktop/main.cjs");
  }
  const bins = (await fs.promises.readdir(macOsDir)).filter((name) => {
    try {
      const p = path.join(macOsDir, name);
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) return false;
      return process.platform === "win32" || Boolean(st.mode & 0o111);
    } catch {
      return false;
    }
  });
  if (bins.length === 0) {
    throw new Error("mac_invalid_bundle_or_symlink: no executable binary inside Contents/MacOS");
  }
  return await runStagedExecutableSmokeTest(path.join(macOsDir, bins[0]), {
    cwd: macOsDir,
    smokeFailedPrefix: "mac_pre_swap_smoke_failed",
    signal,
    spawnFn,
    timeoutMs,
  });
}

async function findFileUnderStage(stageDir, targetRelSegments, maxDepth = 3) {
  const queue = [{ dir: stageDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    const candidate = path.join(dir, ...targetRelSegments);
    if (fs.existsSync(candidate)) {
      return { root: dir, target: candidate };
    }
    if (depth >= maxDepth) continue;
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.isSymbolicLink()) {
        queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
  }
  return null;
}

async function extractWinZipWithTarOrPs(zipPath, stageDir, { signal = null, execFileFn = execFileAsync } = {}) {
  await inspectZipEntriesSafe(zipPath, stageDir);
  safeRemoveDirSync(stageDir);
  await fs.promises.mkdir(stageDir, { recursive: true });
  let tarOk = false;
  try {
    await execFileFn("tar.exe", ["-xf", zipPath, "-C", stageDir], {
      signal,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    tarOk = true;
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  if (!tarOk) {
    safeRemoveDirSync(stageDir);
    await fs.promises.mkdir(stageDir, { recursive: true });
    const psCmd =
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:__MCP_ZIP, $env:__MCP_STAGE)";
    await execFileFn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psCmd],
      {
        signal,
        windowsHide: true,
        env: { ...process.env, __MCP_ZIP: zipPath, __MCP_STAGE: stageDir },
        maxBuffer: 8 * 1024 * 1024,
      }
    );
  }
  await assertNoEscapingSymlinks(stageDir);
}

/**
 * In-process Windows Stage-1 pre-staging: extract portable ZIP onto same-volume stage dir, validate symlinks,
 * run --smoke-test to warm Defender AV cache and keep live app running cleanly if staging fails.
 */
async function prestageWinZipUpdate({
  zipPath,
  stageDir,
  mode = "installed",
  runSmokeCheck = true,
  signal = null,
  execFileFn = execFileAsync,
  spawnFn = spawn,
  smokeCheckFn = null,
} = {}) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error("win_zip_missing: update archive not found for pre-staging");
  }
  if (!stageDir) {
    throw new Error("win_stage_dir_missing: stageDir is required");
  }
  try {
    await extractWinZipWithTarOrPs(zipPath, stageDir, { signal, execFileFn });
    const found = await findFileUnderStage(stageDir, ["LocalMCP.exe"], 2);
    const stagedRoot = found?.root || "";
    const stagedExePath = found?.target || "";
    if (!stagedRoot || !stagedExePath || !fs.existsSync(path.join(stagedRoot, "resources", "app", "desktop", "main.cjs"))) {
      throw new Error("win_invalid_bundle_or_symlink: incomplete LocalMCP bundle in archive");
    }
    if (mode === "installed") {
      safeRemoveDirSync(path.join(stagedRoot, "data"));
      try { fs.rmSync(path.join(stagedRoot, "portable.flag"), { force: true }); } catch {}
    }
    if (runSmokeCheck) {
      if (typeof smokeCheckFn === "function") {
        await smokeCheckFn(stagedExePath, { signal, stagedRoot });
      } else {
        await runStagedExecutableSmokeTest(stagedExePath, {
          cwd: stagedRoot,
          smokeFailedPrefix: "win_pre_swap_smoke_failed",
          signal,
          spawnFn,
        });
      }
    }
    return { ok: true, stageDir, stagedRoot, stagedExePath };
  } catch (err) {
    safeRemoveDirSync(stageDir);
    throw err;
  }
}

/**
 * Verify staged App-Layer delta directory syntax & core module loadability before swap cutover.
 */
async function verifyStagedAppDirSmoke(appDir, { nodeBinary = process.execPath, signal = null, execFileFn = execFileAsync } = {}) {
  for (const rel of [
    "package.json",
    "desktop/main.cjs",
    "desktop/hot-updater.cjs",
    "desktop/runtime-manager.cjs",
    "src/server.js",
    "src/core/update-state.cjs",
  ]) {
    if (!fs.existsSync(path.join(appDir, rel))) {
      throw new Error(`app_delta_invalid: missing required file ${rel}`);
    }
  }
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete env.LOCAL_MCP_BUNDLED_APP_DIR;
  await execFileFn(
    nodeBinary || process.execPath,
    [
      "--check",
      path.join(appDir, "desktop", "main.cjs"),
    ],
    { cwd: appDir, env, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
  );
  await execFileFn(
    nodeBinary || process.execPath,
    [
      "-e",
      "require('./src/core/update-state.cjs');require('./desktop/hot-updater.cjs');import('./src/server.js').catch(()=>{});",
    ],
    { cwd: appDir, env, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
  );
}

/**
 * In-process Stage-1 App-Layer delta pre-staging (macOS + Windows) before same-volume resources/app swap.
 */
async function prestageAppDeltaZip({
  zipPath,
  stageDir,
  platform = process.platform,
  nodeBinary = process.execPath,
  runSmokeCheck = true,
  signal = null,
  execFileFn = execFileAsync,
  smokeCheckFn = null,
} = {}) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error("app_delta_zip_missing: delta archive not found");
  }
  if (!stageDir) {
    throw new Error("app_delta_stage_dir_missing: stageDir is required");
  }
  try {
    if (platform === "win32") {
      await extractWinZipWithTarOrPs(zipPath, stageDir, { signal, execFileFn });
    } else {
      await inspectZipEntriesSafe(zipPath, stageDir);
      safeRemoveDirSync(stageDir);
      await fs.promises.mkdir(stageDir, { recursive: true });
      await execFileFn("/usr/bin/ditto", ["-x", "-k", zipPath, stageDir], {
        signal,
        maxBuffer: 8 * 1024 * 1024,
      });
      await assertNoEscapingSymlinks(stageDir);
    }
    const found = await findFileUnderStage(stageDir, ["desktop", "main.cjs"], 2);
    const stagedAppDir = found?.root || "";
    if (!stagedAppDir) {
      throw new Error("app_delta_invalid: missing desktop/main.cjs in staged delta archive");
    }
    if (runSmokeCheck) {
      if (typeof smokeCheckFn === "function") {
        await smokeCheckFn(stagedAppDir, { signal });
      } else {
        await verifyStagedAppDirSmoke(stagedAppDir, { nodeBinary, signal, execFileFn });
      }
    }
    return { ok: true, stageDir, stagedAppDir };
  } catch (err) {
    safeRemoveDirSync(stageDir);
    throw err;
  }
}

/**
 * In-process Stage 1 macOS pre-staging: extract .zip with ditto, validate symlink containment with native lstat/realpath,
 * strip quarantine with xattr, validate bundle layout, and run staged --smoke-test while live app stays running.
 */
async function prestageMacZipUpdate({
  zipPath,
  stageDir,
  runSmokeCheck = true,
  signal = undefined,
  execFileFn = execFileAsync,
  spawnFn = spawn,
  smokeCheckFn = null,
} = {}) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw new Error("mac_zip_missing: update archive not found for pre-staging");
  }
  if (!stageDir) {
    throw new Error("mac_stage_dir_missing: stageDir is required");
  }
  const signalOpt = signal ? { signal } : {};

  // 1. Optional zipinfo Zip Slip precheck when zipinfo binary is available
  try {
    const zipRes = await execFileFn("zipinfo", ["-1", zipPath], { ...signalOpt, maxBuffer: 8 * 1024 * 1024 });
    const lines = String(zipRes?.stdout || "").split(/\r?\n/).filter(Boolean);
    for (const entry of lines) {
      const check = validateArchiveEntryPath(entry, stageDir);
      if (!check.ok) {
        throw new Error(`mac_zip_slip_or_extract_failed: unsafe archive entry (${entry}: ${check.reason})`);
      }
    }
  } catch (err) {
    if (err?.message?.startsWith("mac_zip_slip") || signal?.aborted) throw err;
  }

  safeRemoveDirSync(stageDir);
  await fs.promises.mkdir(stageDir, { recursive: true });

  try {
    await execFileFn("/usr/bin/ditto", ["-x", "-k", zipPath, stageDir], {
      ...signalOpt,
      maxBuffer: 8 * 1024 * 1024,
    });
    await assertNoEscapingSymlinks(stageDir);

    const stagedAppBundlePath = await findStagedMacAppBundle(stageDir);
    if (
      !stagedAppBundlePath ||
      !fs.existsSync(path.join(stagedAppBundlePath, "Contents", "MacOS")) ||
      !fs.existsSync(path.join(stagedAppBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs"))
    ) {
      throw new Error("mac_invalid_bundle_or_symlink: incomplete .app bundle in archive");
    }

    try {
      await execFileFn("/usr/bin/xattr", ["-cr", stagedAppBundlePath], signalOpt);
    } catch {}

    if (runSmokeCheck) {
      if (typeof smokeCheckFn === "function") {
        await smokeCheckFn(stagedAppBundlePath, { signal });
      } else {
        await runMacStagedBundleSmokeTest(stagedAppBundlePath, { signal, spawnFn });
      }
    }
    return { ok: true, stageDir, stagedAppBundlePath };
  } catch (err) {
    safeRemoveDirSync(stageDir);
    throw err;
  }
}

/**
 * Single-flight re-entrancy guard for applying prepared full updates.
 * Releases lock if aborted/cancelled/failed before spawning external updater; preserves lock once updater runs until exit.
 */
async function applyPreparedFullUpdateLocked(lockTarget, runApply) {
  if (!lockTarget || typeof lockTarget !== "object") {
    throw new Error("lockTarget is required");
  }
  if (lockTarget._applyingUpdate) {
    return { ok: false, skipped: true, reason: "apply_in_progress" };
  }
  lockTarget._applyingUpdate = true;
  let keepLockUntilQuit = false;
  try {
    const res = await runApply(() => {
      keepLockUntilQuit = true;
    });
    if (res && res.launchedInstaller) {
      keepLockUntilQuit = true;
    }
    return res;
  } finally {
    if (!keepLockUntilQuit) {
      lockTarget._applyingUpdate = false;
    }
  }
}

function buildMacSilentUpdateScript() {
  return [
    "#!/bin/sh",
    ...buildMacRelaunchAndHudPosixHelpers(),
    "mac_log() {",
    "  if [ -n \"$__MCP_UPD_DATA_DIR\" ]; then",
    "    mkdir -p \"$__MCP_UPD_DATA_DIR/.mcp-logs\" 2>/dev/null || true",
    "    TS=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown-time')",
    "    printf '%s %s\\n' \"$TS\" \"$1\" >> \"$__MCP_UPD_DATA_DIR/.mcp-logs/mac-updater.log\" 2>/dev/null || true",
    "  fi",
    "}",
    "HUD_LOCK=\"${__MCP_UPD_STAGE:-/tmp/localmcp-mac-stage}.hud.lock\"",
    "mac_log \"updater_started mode=${__MCP_UPD_MODE:-full} pid=${__MCP_UPD_PID:-0} app=${__MCP_UPD_APP:-none} staged=${__MCP_UPD_STAGED_APP:-none} ver=${__MCP_UPD_VERSION:-unknown}\"",
    "mac_start_hud \"${__MCP_UPD_SILENT:-0}\" \"$HUD_LOCK\" \"${__MCP_UPD_UI_TEXT:-LocalMCP · Updating...}\" \"${__MCP_UPD_THEME:-dark}\"",
    "OLD_ALIVE=0",
    "i=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if [ -z \"$__MCP_UPD_PID\" ] || ! kill -0 \"$__MCP_UPD_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "if [ -n \"$__MCP_UPD_PID\" ] && kill -0 \"$__MCP_UPD_PID\" 2>/dev/null; then",
    "  OLD_ALIVE=1",
    "fi",
    "mac_log \"parent_exited pid=${__MCP_UPD_PID:-0} old_alive=$OLD_ALIVE\"",
    "mac_record_failure() {",
    "  REASON=\"$1\"",
    "  mac_log \"failure reason=$REASON target=$__MCP_UPD_APP staged=${__MCP_UPD_STAGED_APP:-none}\"",
    "  if [ -n \"$__MCP_UPD_DATA_DIR\" ]; then",
    "    rm -f \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/post-update-state.json\"",
    "    mkdir -p \"$__MCP_UPD_DATA_DIR/.mcp-artifacts\"",
    "    /usr/bin/perl -MJSON::PP -e '",
    "      my ($cfile, $ver, $reason) = @ARGV;",
    "      exit 0 unless $ver;",
    "      my $doc = { versions => {} };",
    "      if (-f $cfile && open my $fh, \"<:raw\", $cfile) {",
    "        local $/; my $txt = <$fh>; close $fh;",
    "        eval { my $p = decode_json($txt); $doc = $p if ref($p) eq \"HASH\" && ref($p->{versions}) eq \"HASH\"; };",
    "      }",
    "      my $prev = $doc->{versions}{$ver} || {};",
    "      my $attempts = ($prev->{failedAttempts} || 0) + 1;",
    "      my $open = $attempts >= 3 ? JSON::PP::true : JSON::PP::false;",
    "      my $now = time() * 1000;",
    "      my @delays = (900000, 3600000, 21600000);",
    "      my $d = $attempts >= 3 ? 86400000 : $delays[$attempts - 1];",
    "      $doc->{versions}{$ver} = {",
    "        failedAttempts => $attempts + 0,",
    "        lastFailedAt => $now,",
    "        nextRetryAfter => ($attempts >= 3 ? 9007199254740991 : $now + $d),",
    "        lastReason => $reason,",
    "        circuitOpen => $open,",
    "      };",
    "      if (open my $out, \">:raw\", \"$cfile.tmp\") {",
    "        print $out encode_json($doc); close $out; rename \"$cfile.tmp\", $cfile;",
    "      }",
    "    ' \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/update-circuit.json\" \"$__MCP_UPD_VERSION\" \"$REASON\" 2>/dev/null || true",
    "  fi",
    "}",
    "mac_check_symlinks() {",
    "  CHK_ROOT=\"$1\"",
    "  [ -d \"$CHK_ROOT\" ] || return 1",
    "  find \"$CHK_ROOT\" -type l -print0 2>/dev/null | /usr/bin/perl -MCwd=abs_path -e 'my $r=abs_path($ARGV[0]); exit 1 unless defined $r; local $/=\"\\0\"; while(my $l=<STDIN>){chomp $l; next unless length $l; my $t=abs_path($l); if(!defined $t || ($t ne $r && index($t, $r.\"/\")!=0)){exit 2;}} exit 0;' \"$CHK_ROOT\"",
    "}",
    "mac_smoke_check() {",
    "  APP_PATH=\"$1\"",
    "  SMOKE_BIN=$(find \"$APP_PATH/Contents/MacOS\" -maxdepth 1 -type f -perm -100 2>/dev/null | head -n 1)",
    "  [ -n \"$SMOKE_BIN\" ] || return 1",
    "  [ -f \"$APP_PATH/Contents/Resources/app/desktop/main.cjs\" ] || return 1",
    "  SMOKE_TMP=$(mktemp -d \"${TMPDIR:-/tmp}/localmcp-mac-smoke.XXXXXX\") || return 1",
    "  LOCAL_MCP_SMOKE_DATA_DIR=\"$SMOKE_TMP/data\" HOME=\"$SMOKE_TMP/home\" \"$SMOKE_BIN\" --smoke-test > \"$SMOKE_TMP/out.txt\" 2>\"$SMOKE_TMP/err.txt\" &",
    "  SPID=$!",
    "  t=0",
    "  while kill -0 \"$SPID\" 2>/dev/null && [ \"$t\" -lt 100 ]; do",
    "    sleep 0.25",
    "    t=$((t + 1))",
    "  done",
    "  if kill -0 \"$SPID\" 2>/dev/null; then",
    "    kill -9 \"$SPID\" 2>/dev/null || true",
    "    wait \"$SPID\" 2>/dev/null || true",
    "    rm -rf \"$SMOKE_TMP\"",
    "    return 1",
    "  fi",
    "  wait \"$SPID\"",
    "  RC=$?",
    "  OUT_OK=0",
    "  if [ \"$RC\" = \"0\" ] && grep -q 'MCP_DESKTOP_SMOKE_OK:' \"$SMOKE_TMP/out.txt\" 2>/dev/null; then",
    "    OUT_OK=1",
    "  fi",
    "  rm -rf \"$SMOKE_TMP\"",
    "  [ \"$OUT_OK\" = \"1\" ]",
    "}",
    "rm -rf \"$__MCP_UPD_STAGE\"",
    "LAUNCH_APP=\"$__MCP_UPD_APP\"",
    "APP_PARENT=$(dirname \"$__MCP_UPD_APP\")",
    "case \"$__MCP_UPD_APP\" in",
    "  /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\"|\"\") mac_record_failure \"unsafe_app_path\"; mac_stop_hud \"$HUD_LOCK\"; rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"; rm -f \"$0\"; exit 1 ;;",
    "  *.app) ;;",
    "  *) mac_record_failure \"invalid_app_suffix\"; mac_stop_hud \"$HUD_LOCK\"; rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"; rm -f \"$0\"; exit 1 ;;",
    "esac",
    "if [ ! -w \"$APP_PARENT\" ] || { [ -e \"$__MCP_UPD_APP\" ] && [ ! -w \"$__MCP_UPD_APP\" ]; }; then",
    "  mac_record_failure \"macos_app_not_writable\"",
    "  rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"",
    "  if [ -d \"$LAUNCH_APP\" ] && [ \"${__MCP_UPD_SKIP_RELAUNCH:-0}\" != \"1\" ]; then",
    "    mac_open_app \"$LAUNCH_APP\" \"${__MCP_UPD_SILENT:-0}\" \"${__MCP_UPD_RECONNECT:-0}\" \"$OLD_ALIVE\"",
    "  fi",
    "  mac_stop_hud \"$HUD_LOCK\"",
    "  rm -f \"$0\"",
    "  exit 0",
    "fi",
    "if [ \"${__MCP_UPD_MODE:-full}\" = \"app_delta\" ]; then",
    "  STAGED_DIR=\"${__MCP_UPD_STAGED_APP_DIR:-}\"",
    "  if [ -z \"$STAGED_DIR\" ] || [ ! -f \"$STAGED_DIR/desktop/main.cjs\" ]; then",
    "    mkdir -p \"$__MCP_UPD_STAGE\"",
    "    if [ -n \"$__MCP_UPD_ZIP\" ] && [ -f \"$__MCP_UPD_ZIP\" ] && /usr/bin/ditto -x -k \"$__MCP_UPD_ZIP\" \"$__MCP_UPD_STAGE\"; then",
    "      if mac_check_symlinks \"$__MCP_UPD_STAGE\"; then",
    "        FOUND_MAIN=$(find \"$__MCP_UPD_STAGE\" -maxdepth 3 -path '*/desktop/main.cjs' -type f | head -n 1)",
    "        if [ -n \"$FOUND_MAIN\" ]; then",
    "          STAGED_DIR=$(dirname \"$(dirname \"$FOUND_MAIN\")\")",
    "        fi",
    "      fi",
    "    fi",
    "  fi",
    "  CUR_RES_APP=\"$__MCP_UPD_APP/Contents/Resources/app\"",
    "  BAK_RES_APP=\"$__MCP_UPD_APP/Contents/Resources/app.bak.$$\"",
    "  if [ -n \"$STAGED_DIR\" ] && [ -f \"$STAGED_DIR/desktop/main.cjs\" ] && mac_check_symlinks \"$STAGED_DIR\"; then",
    "    rm -rf \"$BAK_RES_APP\"",
    "    BAK_OK=0",
    "    if [ ! -e \"$CUR_RES_APP\" ] || mv \"$CUR_RES_APP\" \"$BAK_RES_APP\"; then",
    "      [ -d \"$BAK_RES_APP\" ] && BAK_OK=1",
    "      if { mv \"$STAGED_DIR\" \"$CUR_RES_APP\" 2>/dev/null || /usr/bin/ditto \"$STAGED_DIR\" \"$CUR_RES_APP\"; } && [ -f \"$CUR_RES_APP/desktop/main.cjs\" ]; then",
    "        /usr/bin/xattr -cr \"$CUR_RES_APP\" 2>/dev/null || true",
    "        rm -rf \"$BAK_RES_APP\"",
    "        mac_log \"app_delta_swap_ok target=$CUR_RES_APP\"",
    "      else",
    "        rm -rf \"$CUR_RES_APP\"",
    "        [ \"$BAK_OK\" = \"1\" ] && mv \"$BAK_RES_APP\" \"$CUR_RES_APP\"",
    "        mac_record_failure \"mac_app_delta_swap_failed\"",
    "      fi",
    "    else",
    "      mac_record_failure \"mac_app_delta_backup_failed\"",
    "    fi",
    "  else",
    "    mac_record_failure \"mac_app_delta_invalid\"",
    "  fi",
    "else",
    "  PRESTAGED_OK=0",
    "  READY_TO_SWAP=0",
    "  NEW_APP=\"\"",
    "  if [ -n \"${__MCP_UPD_STAGED_APP:-}\" ] && [ -d \"$__MCP_UPD_STAGED_APP\" ] && [ ! -L \"$__MCP_UPD_STAGED_APP\" ] && [ -d \"$__MCP_UPD_STAGED_APP/Contents/MacOS\" ] && [ -f \"$__MCP_UPD_STAGED_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "    if mac_check_symlinks \"$__MCP_UPD_STAGED_APP\"; then",
    "      PRESTAGED_OK=1",
    "      READY_TO_SWAP=1",
    "      NEW_APP=\"$__MCP_UPD_STAGED_APP\"",
    "      mac_log \"using_prestaged_app path=$NEW_APP\"",
    "    else",
    "      mac_log \"prestaged_symlink_check_failed path=$__MCP_UPD_STAGED_APP\"",
    "      rm -rf \"$__MCP_UPD_STAGED_APP\"",
    "    fi",
    "  fi",
    "  if [ \"$READY_TO_SWAP\" != \"1\" ]; then",
    "    mkdir -p \"$__MCP_UPD_STAGE\"",
    "    ZIP_SAFE=1",
    "    if [ -z \"$__MCP_UPD_ZIP\" ] || [ ! -f \"$__MCP_UPD_ZIP\" ]; then",
    "      ZIP_SAFE=0",
    "    elif command -v zipinfo >/dev/null 2>&1; then",
    "      if zipinfo -1 \"$__MCP_UPD_ZIP\" 2>/dev/null | grep -Eq '(^|[\\/])\\.\\.([\\/]|$)|^/|\\\\|^[A-Za-z]:'; then",
    "        ZIP_SAFE=0",
    "      fi",
    "    fi",
    "    if [ \"$ZIP_SAFE\" = \"1\" ] && /usr/bin/ditto -x -k \"$__MCP_UPD_ZIP\" \"$__MCP_UPD_STAGE\"; then",
    "      mac_log \"fallback_extract_zip_ok stage=$__MCP_UPD_STAGE\"",
    "      SYMLINK_SAFE=1",
    "      if ! mac_check_symlinks \"$__MCP_UPD_STAGE\"; then",
    "        SYMLINK_SAFE=0",
    "      fi",
    "      NEW_APP=$(find \"$__MCP_UPD_STAGE\" -maxdepth 2 -name '*.app' -type d | head -n 1)",
    "      if [ \"$SYMLINK_SAFE\" = \"1\" ] && [ -n \"$NEW_APP\" ] && [ -d \"$NEW_APP/Contents/MacOS\" ] && [ -f \"$NEW_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "        /usr/bin/xattr -cr \"$NEW_APP\" 2>/dev/null || true",
    "        if ! mac_smoke_check \"$NEW_APP\"; then",
    "          mac_record_failure \"mac_pre_swap_smoke_failed\"",
    "        else",
    "          READY_TO_SWAP=1",
    "        fi",
    "      else",
    "        mac_record_failure \"mac_invalid_bundle_or_symlink\"",
    "      fi",
    "    else",
    "      mac_record_failure \"mac_zip_slip_or_extract_failed\"",
    "    fi",
    "  fi",
    "  if [ \"$READY_TO_SWAP\" = \"1\" ]; then",
    "    TARGET_APP=\"$__MCP_UPD_APP\"",
    "    NEW_BASE=$(basename \"$NEW_APP\")",
    "    OLD_BASE=$(basename \"$__MCP_UPD_APP\")",
    "    if [ \"$OLD_BASE\" = \"本地智控.app\" ] && [ \"$NEW_BASE\" = \"LocalMCP.app\" ]; then",
    "      TARGET_APP=\"${APP_PARENT}/LocalMCP.app\"",
    "    fi",
    "    BACKUP_OLD=\"${__MCP_UPD_APP}.bak.$$\"",
    "    BACKUP_TGT=\"\"",
    "    OLD_MOVED=0",
    "    TGT_MOVED=0",
    "    rm -rf \"$BACKUP_OLD\"",
    "    mac_log \"swap_begin new=$NEW_APP target=$TARGET_APP prestaged=$PRESTAGED_OK\"",
    "    if [ ! -e \"$__MCP_UPD_APP\" ] || mv \"$__MCP_UPD_APP\" \"$BACKUP_OLD\"; then",
    "      [ -d \"$BACKUP_OLD\" ] && OLD_MOVED=1",
    "      if [ \"$TARGET_APP\" != \"$__MCP_UPD_APP\" ] && [ -e \"$TARGET_APP\" ]; then",
    "        BACKUP_TGT=\"${TARGET_APP}.bak.$$\"",
    "        rm -rf \"$BACKUP_TGT\"",
    "        if mv \"$TARGET_APP\" \"$BACKUP_TGT\"; then",
    "          TGT_MOVED=1",
    "        fi",
    "      fi",
    "      SWAP_OK=0",
    "      if { mv \"$NEW_APP\" \"$TARGET_APP\" 2>/dev/null || /usr/bin/ditto \"$NEW_APP\" \"$TARGET_APP\"; } && [ -d \"$TARGET_APP/Contents/MacOS\" ] && [ -f \"$TARGET_APP/Contents/Resources/app/desktop/main.cjs\" ]; then",
    "        if [ \"$PRESTAGED_OK\" = \"1\" ] && [ \"${__MCP_UPD_POST_SWAP_SMOKE:-0}\" != \"1\" ]; then",
    "          SWAP_OK=1",
    "        elif mac_smoke_check \"$TARGET_APP\"; then",
    "          SWAP_OK=1",
    "        fi",
    "      fi",
    "      if [ \"$SWAP_OK\" = \"1\" ]; then",
    "        /usr/bin/xattr -cr \"$TARGET_APP\" 2>/dev/null || true",
    "        rm -rf \"$BACKUP_OLD\"",
    "        [ -n \"$BACKUP_TGT\" ] && rm -rf \"$BACKUP_TGT\"",
    "        LAUNCH_APP=\"$TARGET_APP\"",
    "        mac_log \"swap_ok target=$LAUNCH_APP\"",
    "      else",
    "        mac_log \"swap_failed_rollback target=$TARGET_APP old=$__MCP_UPD_APP\"",
    "        rm -rf \"$TARGET_APP\"",
    "        if [ \"$TGT_MOVED\" = \"1\" ] && [ -d \"$BACKUP_TGT\" ]; then",
    "          mv \"$BACKUP_TGT\" \"$TARGET_APP\"",
    "        fi",
    "        if [ \"$OLD_MOVED\" = \"1\" ] && [ -d \"$BACKUP_OLD\" ]; then",
    "          mv \"$BACKUP_OLD\" \"$__MCP_UPD_APP\"",
    "        fi",
    "        LAUNCH_APP=\"$__MCP_UPD_APP\"",
    "        mac_record_failure \"mac_swap_or_post_smoke_failed\"",
    "      fi",
    "    else",
    "      mac_record_failure \"mac_backup_move_failed\"",
    "    fi",
    "  fi",
    "fi",
    "rm -rf \"$__MCP_UPD_STAGE\" \"$__MCP_UPD_ZIP\"",
    "if [ -n \"$__MCP_UPD_DATA_DIR\" ] && [ -d \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/staged-mac-update\" ]; then",
    "  rm -rf \"$__MCP_UPD_DATA_DIR/.mcp-artifacts/staged-mac-update\"",
    "fi",
    "if [ -d \"$LAUNCH_APP\" ] && [ \"${__MCP_UPD_SKIP_RELAUNCH:-0}\" != \"1\" ]; then",
    "  mac_log \"relaunch target=$LAUNCH_APP silent=${__MCP_UPD_SILENT:-0} reconnect=${__MCP_UPD_RECONNECT:-0} old_alive=$OLD_ALIVE\"",
    "  mac_open_app \"$LAUNCH_APP\" \"${__MCP_UPD_SILENT:-0}\" \"${__MCP_UPD_RECONNECT:-0}\" \"$OLD_ALIVE\"",
    "  if [ \"${__MCP_UPD_SILENT:-0}\" != \"1\" ]; then sleep 1.6; fi",
    "fi",
    "mac_stop_hud \"$HUD_LOCK\"",
    "for v in /Volumes/本地智控* /Volumes/LocalMCP*; do",
    "  if [ -d \"$v\" ]; then",
    "    case \"$LAUNCH_APP\" in",
    "      \"$v\"/*) continue ;;",
    "    esac",
    "    /usr/bin/hdiutil detach \"$v\" -quiet 2>/dev/null || true",
    "  fi",
    "done",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacSilentInstaller({
  zipPath,
  stagedAppPath = "",
  stagedAppDir = "",
  updateMode = "full",
  currentPid = process.pid,
  appBundlePath,
  relaunchArgs = [],
  targetVersion = "",
  dataDir = "",
  overlayText = "",
  theme = "dark",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const safeBundle = validateSafeMacAppBundle(appBundlePath);
  if (!safeBundle.ok) {
    throw new Error(`Refusing unsafe macOS appBundlePath (${safeBundle.reason}): ${appBundlePath}`);
  }
  let safeStagedApp = "";
  if (stagedAppPath) {
    const checkStaged = validateSafeMacAppBundle(stagedAppPath, { requireExisting: true });
    if (checkStaged.ok && fs.existsSync(path.join(stagedAppPath, "Contents", "Resources", "app", "desktop", "main.cjs"))) {
      safeStagedApp = process.platform === "darwin" ? checkStaged.resolved : path.resolve(stagedAppPath);
    }
  }
  let safeStagedAppDir = "";
  if (stagedAppDir && fs.existsSync(path.join(stagedAppDir, "desktop", "main.cjs"))) {
    safeStagedAppDir = process.platform === "darwin" ? fs.realpathSync(stagedAppDir) : path.resolve(stagedAppDir);
  }
  const scriptPath = path.join(tmpDir, `localmcp-mac-update-${Date.now()}.sh`);
  const stageDir = path.join(tmpDir, `localmcp-mac-stage-${Date.now()}`);
  fs.writeFileSync(scriptPath, buildMacSilentUpdateScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const childEnv = {
    ...env,
    __MCP_UPD_PID: String(currentPid),
    __MCP_UPD_MODE: updateMode === "app_delta" ? "app_delta" : "full",
    __MCP_UPD_ZIP: String(zipPath || ""),
    __MCP_UPD_STAGED_APP: safeStagedApp,
    __MCP_UPD_STAGED_APP_DIR: safeStagedAppDir,
    __MCP_UPD_APP: safeBundle.resolved,
    __MCP_UPD_STAGE: stageDir,
    __MCP_UPD_VERSION: String(targetVersion || ""),
    __MCP_UPD_DATA_DIR: String(dataDir || ""),
    __MCP_UPD_UI_TEXT: String(overlayText || `LocalMCP · Launching v${targetVersion || "latest"}...`),
    __MCP_UPD_THEME: theme === "light" ? "light" : "dark",
    __MCP_UPD_SILENT: args.includes("--silent") ? "1" : "0",
    __MCP_UPD_RECONNECT: args.includes("--reconnect-once") ? "1" : "0",
  };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child?.unref?.();
  return {
    scriptPath,
    stageDir,
    stagedAppPath: safeStagedApp,
    stagedAppDir: safeStagedAppDir,
    appBundlePath: safeBundle.resolved,
  };
}

function buildMacAppRelaunchScript() {
  return [
    "#!/bin/sh",
    ...buildMacRelaunchAndHudPosixHelpers(),
    "HUD_LOCK=\"${__MCP_REL_HUD_LOCK:-/tmp/localmcp-rel.hud.lock}\"",
    "mac_start_hud \"${__MCP_REL_SILENT:-0}\" \"$HUD_LOCK\" \"${__MCP_REL_UI_TEXT:-LocalMCP · Restarting...}\" \"${__MCP_REL_THEME:-dark}\"",
    "OLD_ALIVE=0",
    "i=0",
    "while [ \"$i\" -lt 80 ]; do",
    "  if ! kill -0 \"$__MCP_REL_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.15",
    "  i=$((i + 1))",
    "done",
    "if [ -n \"$__MCP_REL_PID\" ] && kill -0 \"$__MCP_REL_PID\" 2>/dev/null; then",
    "  OLD_ALIVE=1",
    "fi",
    "sleep 0.2",
    "if [ -d \"$__MCP_REL_APP\" ]; then",
    "  mac_open_app \"$__MCP_REL_APP\" \"${__MCP_REL_SILENT:-0}\" \"${__MCP_REL_RECONNECT:-0}\" \"$OLD_ALIVE\"",
    "  if [ \"${__MCP_REL_SILENT:-0}\" != \"1\" ]; then sleep 1.4; fi",
    "fi",
    "mac_stop_hud \"$HUD_LOCK\"",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacAppRelaunch({
  currentPid = process.pid,
  appBundlePath,
  relaunchArgs = [],
  overlayText = "",
  theme = "dark",
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const stamp = Date.now();
  const scriptPath = path.join(tmpDir, `localmcp-mac-relaunch-${stamp}.sh`);
  const hudLockPath = path.join(tmpDir, `localmcp-mac-relaunch-${stamp}.hud.lock`);
  fs.writeFileSync(scriptPath, buildMacAppRelaunchScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const args = Array.isArray(relaunchArgs) ? relaunchArgs : [];
  const childEnv = {
    ...env,
    __MCP_REL_PID: String(currentPid),
    __MCP_REL_APP: appBundlePath,
    __MCP_REL_HUD_LOCK: hudLockPath,
    __MCP_REL_UI_TEXT: String(overlayText || "LocalMCP · Restarting..."),
    __MCP_REL_THEME: theme === "light" ? "light" : "dark",
    __MCP_REL_SILENT: args.includes("--silent") ? "1" : "0",
    __MCP_REL_RECONNECT: args.includes("--reconnect-once") ? "1" : "0",
  };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child?.unref?.();
  return { scriptPath, appBundlePath };
}

function buildWindowsUninstallScript() {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$targetPid = [int]$env:__MCP_UNINST_PID",
    "$installDir = ([string]$env:__MCP_UNINST_INSTALL_DIR).Trim().TrimEnd('\\')",
    "$dataDir = ([string]$env:__MCP_UNINST_DATA_DIR).Trim().TrimEnd('\\')",
    "$uninstMode = ([string]$env:__MCP_UNINST_MODE).Trim().ToLowerInvariant()",
    "$purgeAll = $env:__MCP_UNINST_PURGE -eq '1'",
    ...buildPsUpdaterSafetyHelpers(),
    "for ($i = 0; $i -lt 120; $i++) {",
    "  if ($targetPid -le 0 -or -not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "if ($installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  Stop-LocalMcpProcessesInPrefix $installDir",
    "}",
    "Start-Sleep -Milliseconds 300",
    "function Test-SafeDataDirForPurge([string]$d) {",
    "  if (-not $d -or (Test-UnsafeRootPath $d)) { return $false }",
    "  if (-not (Test-Path -LiteralPath $d)) { return $false }",
    "  $item = Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue",
    "  if (-not $item -or -not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }",
    "  $leaf = [System.IO.Path]::GetFileName($d).ToLowerInvariant()",
    "  if ($leaf -eq 'local-mcp') { return $true }",
    "  if ($leaf -eq 'data') {",
    "    $par = [System.IO.Path]::GetDirectoryName($d)",
    "    if ($par -and ((Test-Path -LiteralPath (Join-Path $par 'portable.flag')) -or (Test-Path -LiteralPath (Join-Path $par 'LocalMCP.exe')))) { return $true }",
    "  }",
    "  return $false",
    "}",
    "$uninstallSucceeded = $false",
    "if ($uninstMode -eq 'portable') {",
    "  if ($installDir -and -not (Test-UnsafeRootPath $installDir) -and (Test-Path -LiteralPath (Join-Path $installDir 'portable.flag')) -and (Test-Path -LiteralPath (Join-Path $installDir 'LocalMCP.exe'))) {",
    "    Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {",
    "      if ($_.Name -ne 'data') { Remove-SafeReparseOrTree $_.FullName }",
    "    }",
    "    $uninstallSucceeded = $true",
    "  }",
    "} else {",
    "  $msiCode = ''",
    "  $regRoots = @(",
    "    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
    "    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
    "    'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
    "  )",
    "  $normInstall = $installDir.ToLowerInvariant()",
    "  foreach ($root in $regRoots) {",
    "    if ($msiCode) { break }",
    "    Get-ChildItem -Path $root -ErrorAction SilentlyContinue | ForEach-Object {",
    "      if ($msiCode) { return }",
    "      $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "      if (-not $props) { return }",
    "      $loc = ([string]$props.InstallLocation).Trim().Trim('\"').TrimEnd('\\').ToLowerInvariant()",
    "      $disp = ([string]$props.DisplayName).Trim()",
    "      $uninst = ([string]$props.UninstallString).Trim()",
    "      $matched = ($normInstall -and $loc -eq $normInstall) -or ($disp -eq '本地智控') -or ($disp -eq 'LocalMCP')",
    "      if (-not $matched) { return }",
    "      $isMsi = ($props.WindowsInstaller -eq 1) -or ($uninst -match '(?i)msiexec')",
    "      if (-not $isMsi) { return }",
    "      if ($_.PSChildName -match '^\\{[0-9A-Fa-f-]+\\}$') {",
    "        $msiCode = $_.PSChildName",
    "      } elseif ($uninst -match '(\\{[0-9A-Fa-f-]+\\})') {",
    "        $msiCode = $Matches[1]",
    "      }",
    "    }",
    "  }",
    "  if ($msiCode) {",
    "    $mProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', $msiCode, '/qb-', '/norestart') -Wait -PassThru",
    "    if ($mProc -and ($mProc.ExitCode -eq 0 -or $mProc.ExitCode -eq 3010)) { $uninstallSucceeded = $true }",
    "  } elseif ($installDir -and -not (Test-UnsafeRootPath $installDir) -and (Test-Path -LiteralPath $installDir)) {",
    "    $nsisUninst = Get-ChildItem -LiteralPath $installDir -Filter 'Uninstall *.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1",
    "    if ($nsisUninst) {",
    "      $nProc = Start-Process -FilePath $nsisUninst.FullName -ArgumentList @('/S') -Wait -PassThru -WindowStyle Hidden",
    "      if ($nProc -and ($nProc.ExitCode -eq 0 -or $nProc.ExitCode -eq 3010)) { $uninstallSucceeded = $true }",
    "    }",
    "  }",
    "}",
    "if ($purgeAll -and $uninstallSucceeded -and (Test-SafeDataDirForPurge $dataDir)) {",
    "  Remove-SafeReparseOrTree $dataDir",
    "}",
    "if ($uninstMode -eq 'portable' -and $purgeAll -and $uninstallSucceeded -and $installDir -and -not (Test-UnsafeRootPath $installDir)) {",
    "  $rem = @(Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue)",
    "  if ($rem.Count -eq 0) { Remove-Item -LiteralPath $installDir -Force -ErrorAction SilentlyContinue }",
    "}",
    "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
    "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
  ].join("\r\n");
}

function launchWindowsUninstallScript({
  currentPid = process.pid,
  installDir = "",
  dataDir = "",
  mode = "installed",
  purgeAllData = false,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (installDir) {
    const chkInst = validateSafeInstallDir(installDir, { env });
    if (!chkInst.ok) {
      throw new Error(`Refusing unsafe uninstall installDir (${chkInst.reason}): ${installDir}`);
    }
  }
  if (purgeAllData && dataDir) {
    const chkData = validateSafeDataDir(dataDir, { env });
    if (!chkData.ok) {
      throw new Error(`Refusing unsafe uninstall dataDir (${chkData.reason}): ${dataDir}`);
    }
  }
  const scriptPath = path.join(tmpDir, `localmcp-win-uninstall-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, "\uFEFF" + buildWindowsUninstallScript() + "\r\n", "utf8");
  const { vbsPath } = spawnDetachedWindowsPsScript({
    scriptPath,
    spawnFn,
    env: {
      ...env,
      __MCP_UNINST_PID: String(currentPid),
      __MCP_UNINST_INSTALL_DIR: String(installDir || ""),
      __MCP_UNINST_DATA_DIR: String(dataDir || ""),
      __MCP_UNINST_MODE: String(mode || "installed"),
      __MCP_UNINST_PURGE: purgeAllData ? "1" : "0",
    },
  });
  return { scriptPath, vbsPath, installDir, dataDir, purgeAllData: Boolean(purgeAllData) };
}

function buildMacUninstallScript() {
  return [
    "#!/bin/sh",
    "i=0",
    "while [ \"$i\" -lt 120 ]; do",
    "  if [ -z \"$__MCP_UNINST_PID\" ] || ! kill -0 \"$__MCP_UNINST_PID\" 2>/dev/null; then",
    "    break",
    "  fi",
    "  sleep 0.25",
    "  i=$((i + 1))",
    "done",
    "APP_MOVED=1",
    "if [ -n \"$__MCP_UNINST_APP\" ] && [ -d \"$__MCP_UNINST_APP\" ] && [ ! -L \"$__MCP_UNINST_APP\" ]; then",
    "  case \"$__MCP_UNINST_APP\" in",
    "    /|/Applications|/System*|/Library*|\"$HOME\"|\"$HOME/Applications\") APP_MOVED=0 ;;",
    "    *.app)",
    "      if [ -d \"$__MCP_UNINST_APP/Contents/MacOS\" ]; then",
    "        mkdir -p \"$HOME/.Trash\"",
    "        APP_BASE=$(basename \"$__MCP_UNINST_APP\")",
    "        TRASH_DEST=\"$HOME/.Trash/$APP_BASE\"",
    "        if [ -e \"$TRASH_DEST\" ]; then",
    "          STAMP=$(date +%Y%m%d%H%M%S)",
    "          STEM=${APP_BASE%.app}",
    "          TRASH_DEST=\"$HOME/.Trash/${STEM}-${STAMP}.app\"",
    "        fi",
    "        mv \"$__MCP_UNINST_APP\" \"$TRASH_DEST\" 2>/dev/null || APP_MOVED=0",
    "      fi",
    "      ;;",
    "    *) APP_MOVED=0 ;;",
    "  esac",
    "fi",
    "if [ \"$__MCP_UNINST_PURGE\" = \"1\" ] && [ \"$APP_MOVED\" = \"1\" ] && [ -n \"$__MCP_UNINST_DATA_DIR\" ] && [ -d \"$__MCP_UNINST_DATA_DIR\" ] && [ ! -L \"$__MCP_UNINST_DATA_DIR\" ]; then",
    "  DATA_BASE=$(basename \"$__MCP_UNINST_DATA_DIR\")",
    "  case \"$__MCP_UNINST_DATA_DIR\" in",
    "    /|\"$HOME\"|\"$HOME/Library\"|\"$HOME/Library/Application Support\"|/Applications*|/System*) ;;",
    "    *)",
    "      if [ \"$DATA_BASE\" = \"local-mcp\" ] || [ \"$DATA_BASE\" = \"data\" ]; then",
    "        rm -rf \"$__MCP_UNINST_DATA_DIR\"",
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    "for v in /Volumes/本地智控* /Volumes/LocalMCP*; do",
    "  if [ -d \"$v\" ]; then",
    "    /usr/bin/hdiutil detach \"$v\" -quiet 2>/dev/null || true",
    "  fi",
    "done",
    "rm -f \"$0\"",
  ].join("\n");
}

function launchMacUninstallScript({
  currentPid = process.pid,
  appBundlePath,
  dataDir = "",
  purgeAllData = false,
  env = process.env,
  spawnFn = spawn,
  tmpDir = os.tmpdir(),
}) {
  if (!appBundlePath) {
    throw new Error("Unable to resolve current macOS .app bundle path.");
  }
  const safeApp = validateSafeMacAppBundle(appBundlePath);
  if (!safeApp.ok) {
    throw new Error(`Refusing unsafe macOS uninstall appBundlePath (${safeApp.reason}): ${appBundlePath}`);
  }
  if (purgeAllData && dataDir) {
    const safeData = validateSafeDataDir(dataDir, { platform: "darwin", env });
    if (!safeData.ok) {
      throw new Error(`Refusing unsafe macOS uninstall dataDir (${safeData.reason}): ${dataDir}`);
    }
  }
  const scriptPath = path.join(tmpDir, `localmcp-mac-uninstall-${Date.now()}.sh`);
  fs.writeFileSync(scriptPath, buildMacUninstallScript() + "\n", { encoding: "utf8", mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);
  const child = spawnFn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
    env: {
      ...env,
      __MCP_UNINST_PID: String(currentPid),
      __MCP_UNINST_APP: safeApp.resolved,
      __MCP_UNINST_DATA_DIR: String(dataDir || ""),
      __MCP_UNINST_PURGE: purgeAllData ? "1" : "0",
    },
  });
  child?.unref?.();
  return { scriptPath, appBundlePath: safeApp.resolved, dataDir, purgeAllData: Boolean(purgeAllData) };
}

module.exports = {
  compareSemver,
  readPackagedBinVersions,
  computeRuntimeAbi,
  computeMainProcessHash,
  getHotUpdatePaths,
  safeRemoveDirSync,
  removeLinkOrDir,
  removeTreeSafe,
  unlinkJunctionOrSymlink,
  detachNestedSymlinks,
  cleanupLegacyHotUpdateArtifacts,
  cleanupStaleLkgArtifacts,
  isProtectedSystemOrUserRoot,
  validateSafeInstallDir,
  validateSafeDataDir,
  validateSafeMacAppBundle,
  validateArchiveEntryPath,
  getUpdateCircuitPath,
  readUpdateCircuitState,
  recordUpdateApplyFailure,
  recordUpdateApplySuccess,
  isUpdateBlockedByCircuit,
  computeDeterministicBucket,
  evaluateRolloutGate,
  getBootHealthPath,
  readBootHealthState,
  recordBootAttempt,
  markBootHealthy,
  findLkgRollbackCandidate,
  evaluateBootCrashCircuit,
  isSafeIdleWindow,
  isLegacyProgramFilesInstall,
  resolveMacAppBundlePath,
  isRunningFromMacDmgVolume,
  resolveMacDmgVolumePath,
  ejectMountedLocalMcpDmgs,
  buildMacMoveFromDmgScript,
  launchMacDmgMoveToApplications,
  writeReconnectMarker,
  consumeReconnectMarker,
  writePostUpdateMarker,
  consumePostUpdateMarker,
  spawnDetachedWindowsPsScript,
  buildWinCutoverOverlayPs,
  buildWindowsFastSwapScript,
  launchWindowsFastUpdater,
  buildWindowsSilentUpdateScript,
  launchWindowsSilentInstaller,
  buildWindowsPortableUpdateScript,
  launchWindowsPortableUpdater,
  healWindowsInstalledShortcuts,
  cleanupLegacyProgramFilesInstall,
  cleanupLegacyNsisUserInstall,
  buildMacSilentUpdateScript,
  launchMacSilentInstaller,
  buildMacAppRelaunchScript,
  launchMacAppRelaunch,
  buildWindowsUninstallScript,
  launchWindowsUninstallScript,
  buildMacUninstallScript,
  launchMacUninstallScript,
  assertNoEscapingSymlinks,
  inspectZipEntriesSafe,
  runStagedExecutableSmokeTest,
  prestageMacZipUpdate,
  prestageWinZipUpdate,
  prestageAppDeltaZip,
  verifyStagedAppDirSmoke,
  applyPreparedFullUpdateLocked,
};
