"use strict";

const {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  Tray,
} = require("electron");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  getDeviceIconState,
  setDeviceIconPreset,
  importCustomDeviceIcon,
} = require("./device-icon.cjs");
const { buildMacAppMenuKey, buildMacAppMenuTemplate } = require("./mac-menu.cjs");

function isSafeExternalUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]"
      );
    }
    if (parsed.protocol === "mailto:") {
      return (
        !parsed.search &&
        !parsed.hash &&
        /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(parsed.pathname)
      );
    }
    return false;
  } catch {
    return false;
  }
}
const { pathToFileURL } = require("node:url");
const {
  applyPreparedFullUpdateLocked,
  cleanupLegacyHotUpdateArtifacts,
  cleanupLegacyNsisUserInstall,
  cleanupLegacyProgramFilesInstall,
  cleanupStaleLkgArtifacts,
  compareSemver,
  consumePostUpdateMarker,
  consumeReconnectMarker,
  ejectMountedLocalMcpDmgs,
  healWindowsInstalledShortcuts,
  isRunningFromMacDmgVolume,
  isSafeIdleWindow,
  isUpdateBlockedByCircuit,
  launchMacAppRelaunch,
  launchMacDmgMoveToApplications,
  launchMacSilentInstaller,
  launchMacUninstallScript,
  launchWindowsFastUpdater,
  launchWindowsPortableUpdater,
  launchWindowsSilentInstaller,
  launchWindowsUninstallScript,
  markBootHealthy,
  recordBootAttempt,
  evaluateBootCrashCircuit,
  recordUpdateApplyFailure,
  recordUpdateApplySuccess,
  resolveMacAppBundlePath,
  resolveMacDmgVolumePath,
  writePostUpdateMarker,
  writeReconnectMarker,
} = require("./hot-updater.cjs");

const { createAppIconPng, createMacTrayIconPng } = require("./icon-gen.cjs");
const { migrateLegacyUserData } = require("./migration.cjs");
const {
  applyChromiumStartupSwitches,
  clearGpuCrashState,
  computeAdaptiveZoomFactor,
  detectHardwareProfile,
  normalizeWindowBounds,
  reclaimMemoryAfterWindowClosed,
  recordGpuCrash,
} = require("./perf-profile.cjs");
const { RuntimeManager } = require("./runtime-manager.cjs");
const {
  countActiveAgentTasks,
  normalizeUpdatePolicy,
} = require("../src/core/update-state.cjs");
const {
  allocateAutoInstanceSlot,
  detectCtrlLaunchModifier,
  parseDesktopMultiInstanceArgs,
  releaseInstanceLockFile,
  writeInstanceLockFile,
} = require("../src/core/instance-coordination.cjs");

const APP_DISPLAY_NAME = "本地智控";
const APP_WINDOW_TITLE = "本地智控 · LocalMCP";
const APP_DIR = path.resolve(__dirname, "..");
const EXE_DIR = path.dirname(process.execPath);
const IS_PORTABLE_MODE = fs.existsSync(path.join(EXE_DIR, "portable.flag"));
const IS_DEV_REPO = fs.existsSync(path.join(APP_DIR, ".git")) && !IS_PORTABLE_MODE;
const IS_SILENT_LAUNCH = process.argv.includes("--silent");
const IS_SMOKE_TEST = process.argv.includes("--smoke-test");
const IS_HOT_RELAUNCH = process.argv.includes("--hot-relaunch");
const IS_RECONNECT_ONCE = process.argv.includes("--reconnect-once");
const IS_SHOW_WINDOW = process.argv.includes("--show-window");

function parseUserDataDirArg(argv = process.argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i] || "");
    if (arg.startsWith("--user-data-dir=")) {
      return arg.slice("--user-data-dir=".length).trim();
    }
    if (arg === "--user-data-dir" && i + 1 < list.length) {
      return String(list[i + 1] || "").trim();
    }
  }
  return "";
}

function resolveBootHealthyDelayMs(env = process.env) {
  const raw = Number(env?.LOCAL_MCP_BOOT_HEALTHY_MS);
  if (Number.isFinite(raw) && raw >= 200 && raw <= 60_000) {
    return Math.round(raw);
  }
  return 15_000;
}

// Fix userData to a pure-ASCII, space-free directory (%APPDATA%\local-mcp / ~/Library/Application Support/local-mcp),
// and isolate --smoke-test into a disposable temp folder so smoke runs never collide with a live desktop instance.
app.setName(APP_DISPLAY_NAME);
const DEFAULT_USER_DATA_DIR = path.join(app.getPath("appData"), "local-mcp");
const MULTI_INSTANCE_ARGS = parseDesktopMultiInstanceArgs(process.argv, process.env);
const CLI_USER_DATA_DIR = parseUserDataDirArg(process.argv);
let SMOKE_EPHEMERAL_DIR = "";
let FIXED_USER_DATA_DIR = DEFAULT_USER_DATA_DIR;
let FIXED_DATA_DIR_OVERRIDE = "";
let FIXED_INSTANCE_ID = "";
let FIXED_INSTANCE_LABEL = "";
let HAS_INSTANCE_SLOT_LOCK = false;

if (IS_SMOKE_TEST) {
  const customSmokeDir = String(process.env.LOCAL_MCP_SMOKE_DATA_DIR || "").trim();
  if (customSmokeDir) {
    FIXED_USER_DATA_DIR = path.resolve(customSmokeDir);
    fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
  } else {
    SMOKE_EPHEMERAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-smoke-"));
    FIXED_USER_DATA_DIR = SMOKE_EPHEMERAL_DIR;
  }
} else if (MULTI_INSTANCE_ARGS.explicitMulti) {
  const profilesRoot = IS_PORTABLE_MODE
    ? path.join(EXE_DIR, "data-profiles")
    : path.join(app.getPath("appData"), "local-mcp-profiles");
  if (MULTI_INSTANCE_ARGS.profileSlug) {
    const slug = IS_DEV_REPO ? `dev-${MULTI_INSTANCE_ARGS.profileSlug}` : MULTI_INSTANCE_ARGS.profileSlug;
    FIXED_USER_DATA_DIR = path.join(profilesRoot, slug);
    FIXED_DATA_DIR_OVERRIDE = FIXED_USER_DATA_DIR;
    FIXED_INSTANCE_ID = `desktop:${slug}`;
    FIXED_INSTANCE_LABEL = slug;
    fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
    writeInstanceLockFile({ dataDir: FIXED_USER_DATA_DIR, instanceId: FIXED_INSTANCE_ID, mode: "desktop" });
    HAS_INSTANCE_SLOT_LOCK = true;
  } else if (MULTI_INSTANCE_ARGS.wantsNewInstance) {
    const slot = allocateAutoInstanceSlot({
      baseProfilesDir: profilesRoot,
      prefix: IS_DEV_REPO ? "dev-instance-" : "instance-",
      scopePrefix: "desktop",
    });
    FIXED_USER_DATA_DIR = slot.dataDir;
    FIXED_DATA_DIR_OVERRIDE = slot.dataDir;
    FIXED_INSTANCE_ID = slot.instanceId;
    FIXED_INSTANCE_LABEL = slot.slotName;
    HAS_INSTANCE_SLOT_LOCK = true;
  }
} else if (String(process.env.LOCAL_MCP_DATA_DIR || "").trim()) {
  const customDataDir = path.resolve(String(process.env.LOCAL_MCP_DATA_DIR).trim());
  FIXED_USER_DATA_DIR = customDataDir;
  FIXED_DATA_DIR_OVERRIDE = customDataDir;
  fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
} else if (CLI_USER_DATA_DIR) {
  const customCliDataDir = path.resolve(CLI_USER_DATA_DIR);
  FIXED_USER_DATA_DIR = customCliDataDir;
  FIXED_DATA_DIR_OVERRIDE = customCliDataDir;
  fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
} else if (IS_PORTABLE_MODE) {
  FIXED_USER_DATA_DIR = path.join(EXE_DIR, "data");
  fs.mkdirSync(FIXED_USER_DATA_DIR, { recursive: true });
}
app.setPath("userData", FIXED_USER_DATA_DIR);
const STARTUP_PERF = applyChromiumStartupSwitches(app, {
  userDataDir: FIXED_USER_DATA_DIR,
  env: process.env,
  platform: process.platform,
});
if (process.platform === "win32") {
  app.setAppUserModelId("dev.localmcp.desktop");
}

function resolveRuntimePaths() {
  let migrationResult = null;
  if (!IS_PORTABLE_MODE && !IS_DEV_REPO && !IS_SMOKE_TEST && !FIXED_DATA_DIR_OVERRIDE) {
    try {
      migrationResult = migrateLegacyUserData({
        appDataDir: app.getPath("appData"),
        targetDataDir: FIXED_USER_DATA_DIR,
      });
    } catch {
      migrationResult = null;
    }
  }

  const dataDir = IS_SMOKE_TEST
    ? FIXED_USER_DATA_DIR
    : FIXED_DATA_DIR_OVERRIDE
    ? FIXED_DATA_DIR_OVERRIDE
    : IS_PORTABLE_MODE
    ? path.join(EXE_DIR, "data")
    : IS_DEV_REPO
    ? APP_DIR
    : FIXED_USER_DATA_DIR;
  const binCandidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "bin") : "",
    path.join(EXE_DIR, "resources", "bin"),
    path.join(APP_DIR, "bin"),
  ];
  const binDir = binCandidates.find((d) => d && fs.existsSync(d)) || "";
  return {
    appDir: APP_DIR,
    dataDir,
    binDir,
    isBundled: !IS_DEV_REPO,
    mode: IS_PORTABLE_MODE ? "portable" : IS_DEV_REPO ? "dev" : "installed",
    migrationResult,
  };
}

let activeRuntimeForErrors = null;
let bootCompleted = false;
function handleStartupFatalError(kind, detail) {
  activeRuntimeForErrors?.writeAppLog("error", `${kind}: ${detail}`);
  if (!bootCompleted && !IS_SMOKE_TEST) {
    try {
      const dataDir = activeRuntimeForErrors?.dataDir || FIXED_USER_DATA_DIR;
      const ver = activeRuntimeForErrors?.appVersion || "";
      recordUpdateApplyFailure(dataDir, ver, `${kind}: ${String(detail).slice(0, 120)}`);
    } catch {}
    try {
      app.releaseSingleInstanceLock();
    } catch {}
    app.exit(1);
  }
}
process.on("uncaughtException", (err) => {
  const code = err && err.code ? String(err.code) : "";
  const msg = err && err.message ? String(err.message) : String(err);
  if (msg === "aborted" || code === "ECONNRESET" || code === "EPIPE") {
    return;
  }
  handleStartupFatalError("uncaughtException", err?.stack || msg);
});
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  if (msg === "aborted" || msg.includes("AbortError")) {
    return;
  }
  handleStartupFatalError("unhandledRejection", msg);
});

let gotSingleInstanceLock = IS_SMOKE_TEST
  ? true
  : app.requestSingleInstanceLock({
      multiInstanceIntent: Boolean(MULTI_INSTANCE_ARGS.explicitMulti),
    });
if (!gotSingleInstanceLock && IS_HOT_RELAUNCH) {
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 60 && !gotSingleInstanceLock; i += 1) {
    Atomics.wait(waitBuf, 0, 0, 200);
    gotSingleInstanceLock = app.requestSingleInstanceLock({
      multiInstanceIntent: Boolean(MULTI_INSTANCE_ARGS.explicitMulti),
    });
  }
}
if (!gotSingleInstanceLock) {
  if (
    !IS_SMOKE_TEST &&
    !IS_HOT_RELAUNCH &&
    !MULTI_INSTANCE_ARGS.explicitMulti &&
    detectCtrlLaunchModifier({ platform: process.platform, argv: process.argv, env: process.env })
  ) {
    const cleanArgs = process.argv
      .slice(1)
      .filter((a) => a !== "--silent" && a !== "--hot-relaunch");
    delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
    app.relaunch({ args: [...cleanArgs, "--new-instance", "--show-window"] });
    app.exit(0);
  }
  app.quit();
}

class McpDesktopApplication {
  constructor() {
    this.win = null;
    this.tray = null;
    this.quitting = false;
    this.quittingFromFatal = false;
    this.bootHealthyEligible = false;
    this.bootHealthyMarked = false;
    this.disposedDone = false;
    this.startedAtMs = Date.now();
    this.initialUpdatePollTimer = null;
    this.updatePollTimer = null;
    this.idleUpdateTimer = null;
    this.overrideRendererIndex = "";
    this.lastTrayLevel = "";
    this.lastMacAppMenuKey = "";
    this._applyingUpdate = false;
    this.rendererWatcher = null;
    this.uiCopyMod = null;
    this.cfAuthOverlayWin = null;
    this.cfAuthOverlayKey = "";
    this.macDmgPromptShown = false;
    this.trayReclaimTimer = null;
    this.gpuHealthyTimer = null;
    this.winDragEndTimer = null;
    this.winTopPulseTimer = null;
    this.powerResumeTimer = null;
    this.lastPowerCheckAtMs = 0;
    this._onPowerResume = null;
    this._onUnlockScreen = null;
    this.lastNormalBounds = null;
    this.winActivity = { focused: false, visible: false, maximized: false, dragging: false };
    this.gpuFallbackActive = Boolean(STARTUP_PERF.gpuFallbackActive);
    this.gpuFallbackReason = STARTUP_PERF.gpuFallbackReason || "";
    this.directCompositionDisabled = Boolean(STARTUP_PERF.directCompositionDisabled);
    const paths = resolveRuntimePaths();
    this.runtimePaths = paths;
    this.runtime = new RuntimeManager(paths.appDir, {
      bundledAppDir: process.env.LOCAL_MCP_BUNDLED_APP_DIR || paths.appDir,
      dataDir: paths.dataDir,
      binDir: paths.binDir,
      isBundled: paths.isBundled,
      mode: paths.mode,
      instanceId: FIXED_INSTANCE_ID,
      isIsolatedInstance: Boolean(FIXED_INSTANCE_ID || FIXED_DATA_DIR_OVERRIDE),
      externalFetch: (input, init) => {
        if (app.isReady() && net && typeof net.fetch === "function") {
          const target = input instanceof URL ? input.href : input;
          return net.fetch(target, init);
        }
        return globalThis.fetch(input, init);
      },
    });
    this.runtime.setPerformanceContext(STARTUP_PERF.hardwareProfile);
    activeRuntimeForErrors = this.runtime;
    if (paths.migrationResult?.migrated) {
      this.runtime.writeAppLog(
        "info",
        `已从旧版目录安全复制迁移配置 (${paths.migrationResult.copiedItems.length} 项): ${paths.migrationResult.sourceDir}`
      );
    }

    this.appIcon = nativeImage.createFromBuffer(createAppIconPng(64, null));
    const makeTrayIcon = (level) => {
      if (process.platform === "darwin") {
        const img = nativeImage.createFromBuffer(createMacTrayIconPng(36, level), {
          width: 18,
          height: 18,
          scaleFactor: 2,
        });
        img.setTemplateImage(true);
        return img;
      }
      return nativeImage.createFromBuffer(createAppIconPng(32, level));
    };
    this.trayIcons = {
      healthy: makeTrayIcon("healthy"),
      partial: makeTrayIcon("partial"),
      error: makeTrayIcon("error"),
      stopped: makeTrayIcon("stopped"),
    };
  }

  isEffectiveDark() {
    const mode = this.runtime.settings?.theme || "auto";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    return nativeTheme.shouldUseDarkColors;
  }

  getOverlayColors() {
    const dark = this.isEffectiveDark();
    return dark
      ? { color: "#151412", symbolColor: "#9e988e", height: 40 }
      : { color: "#ffffff", symbolColor: "#666159", height: 40 };
  }

  syncWindowOverlayTheme() {
    if (this.win && !this.win.isDestroyed()) {
      const dark = this.isEffectiveDark();
      try {
        this.win.setBackgroundColor(dark ? "#111110" : "#f5f4f1");
      } catch {}
    }
  }

  refreshHardwareProfile() {
    let gpuFeatureStatus = null;
    try {
      gpuFeatureStatus = app.getGPUFeatureStatus?.() || null;
    } catch {}
    const profile = detectHardwareProfile({
      gpuFallbackActive: this.gpuFallbackActive,
      gpuFeatureStatus,
    });
    this.runtime?.setPerformanceContext?.(profile);
    return profile;
  }

  isMainWindowVisibleForeground() {
    const win = this.win;
    return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  }

  sendInAppToast(message, { isError = false, durationMs = 0 } = {}) {
    const msg = String(message || "").trim();
    if (!msg || !this.isMainWindowVisibleForeground()) return false;
    try {
      this.win.webContents.send("mcp-desktop:toast", {
        message: msg,
        isError: Boolean(isError),
        ...(Number(durationMs) > 0 ? { durationMs: Number(durationMs) } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  emitWindowActivity(patch = {}) {
    const next = { ...this.winActivity, ...patch };
    if (
      next.focused === this.winActivity.focused &&
      next.visible === this.winActivity.visible &&
      next.maximized === this.winActivity.maximized &&
      next.dragging === this.winActivity.dragging
    ) {
      return;
    }
    this.winActivity = next;
    if (this.win && !this.win.isDestroyed()) {
      try {
        this.win.webContents.send("mcp-desktop:window-activity", next);
      } catch {}
    }
  }

  resolveInitialWindowState() {
    const savedMaximized = Boolean(this.runtime.settings?.windowMaximized);
    const savedBounds = normalizeWindowBounds(this.runtime.settings?.windowBounds);
    let validBounds = null;
    let targetDisplay = null;
    try {
      const displays = screen.getAllDisplays() || [];
      if (savedBounds && Number.isFinite(savedBounds.x) && Number.isFinite(savedBounds.y)) {
        for (const d of displays) {
          const wa = d?.workArea;
          if (!wa) continue;
          const overlapW = Math.min(savedBounds.x + savedBounds.width, wa.x + wa.width) - Math.max(savedBounds.x, wa.x);
          const overlapH = Math.min(savedBounds.y + savedBounds.height, wa.y + wa.height) - Math.max(savedBounds.y, wa.y);
          if (overlapW >= 120 && overlapH >= 80) {
            validBounds = savedBounds;
            targetDisplay = d;
            break;
          }
        }
      } else if (savedBounds) {
        validBounds = { width: savedBounds.width, height: savedBounds.height };
      }
      if (!targetDisplay) {
        targetDisplay = screen.getPrimaryDisplay?.() || displays[0] || null;
      }
    } catch {
      if (savedBounds) {
        validBounds = { width: savedBounds.width, height: savedBounds.height };
      }
    }
    return {
      maximized: savedMaximized,
      bounds: validBounds,
      targetDisplay,
    };
  }

  persistWindowState(win = this.win) {
    if (!win || win.isDestroyed() || IS_SMOKE_TEST) return;
    try {
      const maximized = Boolean(win.isMaximized());
      const minimized = Boolean(win.isMinimized());
      const rawNormal =
        typeof win.getNormalBounds === "function"
          ? win.getNormalBounds()
          : !maximized && !minimized
          ? win.getBounds()
          : null;
      const nextBounds = normalizeWindowBounds(rawNormal) || this.lastNormalBounds || null;
      if (nextBounds) {
        this.lastNormalBounds = nextBounds;
      }
      const curBounds = normalizeWindowBounds(this.runtime.settings?.windowBounds);
      const curMax = Boolean(this.runtime.settings?.windowMaximized);
      const boundsSame =
        (curBounds === null && nextBounds === null) ||
        (curBounds &&
          nextBounds &&
          curBounds.x === nextBounds.x &&
          curBounds.y === nextBounds.y &&
          curBounds.width === nextBounds.width &&
          curBounds.height === nextBounds.height);
      if (boundsSame && curMax === maximized) return;
      this.runtime.saveSettings({
        windowBounds: nextBounds,
        windowMaximized: maximized,
      });
    } catch {}
  }

  syncAdaptiveZoom(win = this.win, overrideSize = null) {
    if (!win || win.isDestroyed() || IS_SMOKE_TEST) return;
    try {
      let w = Number(overrideSize?.width) || 0;
      let h = Number(overrideSize?.height) || 0;
      if (w <= 0 || h <= 0) {
        const cb = win.getContentBounds();
        w = cb?.width || 0;
        h = cb?.height || 0;
      }
      const target = computeAdaptiveZoomFactor(w, h);
      const current = Number(win.webContents.getZoomFactor?.() || 1);
      if (Math.abs(current - target) >= 0.005) {
        win.webContents.setZoomFactor(target);
      }
    } catch {}
  }

  cancelTrayMemoryReclaim() {
    if (this.trayReclaimTimer) {
      clearTimeout(this.trayReclaimTimer);
      this.trayReclaimTimer = null;
    }
  }

  scheduleTrayMemoryReclaim() {
    this.cancelTrayMemoryReclaim();
    if (this.quitting || IS_SMOKE_TEST) return;
    this.trayReclaimTimer = setTimeout(() => {
      this.trayReclaimTimer = null;
      if (this.quitting) return;
      if (this.win && !this.win.isDestroyed()) return;
      if (BrowserWindow.getAllWindows().length > 0) return;
      void reclaimMemoryAfterWindowClosed({
        app,
        session,
        backendPid: this.runtime?.backendChild?.pid || 0,
        trimWorkingSet: process.platform === "win32",
      });
    }, 1500);
    this.trayReclaimTimer.unref?.();
  }

  async bootstrap() {
    if (!process.env.LOCAL_MCP_SYSTEM_LOCALE) {
      try {
        const preferred = app.getPreferredSystemLanguages?.()?.[0] || app.getLocale?.() || "";
        if (preferred) process.env.LOCAL_MCP_SYSTEM_LOCALE = String(preferred).trim();
      } catch {}
    }
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    this.refreshHardwareProfile();
    app.on("child-process-gone", (_event, details) => {
      if (this.quitting || !details || details.type !== "GPU") return;
      if (details.reason === "clean-exit") return;
      const crashState = recordGpuCrash(STARTUP_PERF.gpuStatePath, details);
      this.runtime?.writeAppLog?.(
        "warn",
        `GPU process exited unexpectedly (${details.reason || "unknown"}, exitCode=${details.exitCode ?? "?"}); recentCrashes=${crashState.crashes.length}, fallbackActive=${crashState.fallbackActive}`
      );
      if (crashState.fallbackActive) {
        this.gpuFallbackActive = true;
        this.gpuFallbackReason = crashState.reason || "gpu_crash_loop";
      }
      this.refreshHardwareProfile();
      this.runtime?.emitState?.();
    });
    try {
      this.uiCopyMod = await import("../src/ui/copy.js");
    } catch {}
    this.rebuildMacAppMenu(this.runtime.getSnapshot());
    this.registerIpcHandlers();
    this.bindRuntimeEvents();
    if (!IS_SMOKE_TEST) {
      const bootAttempt = recordBootAttempt(this.runtimePaths.dataDir, this.runtime.appVersion, {
        isHotRelaunch: IS_HOT_RELAUNCH,
      });
      if (bootAttempt.circuitTripped) {
        const circuitRes = evaluateBootCrashCircuit({
          dataDir: this.runtimePaths.dataDir,
          version: this.runtime.appVersion,
          consecutiveCrashes: bootAttempt.consecutiveCrashes,
          execPath: process.execPath,
          mode: this.runtimePaths.mode,
        });
        this.runtime.writeAppLog(
          "warn",
          `Boot crash circuit tripped after ${bootAttempt.consecutiveCrashes} consecutive crashes (lkg=${circuitRes.lkgCandidate || "none"})`
        );
      }
    }
    const postUpdate = consumePostUpdateMarker(this.runtimePaths.dataDir);
    const forceVisible =
      IS_SHOW_WINDOW ||
      (IS_HOT_RELAUNCH && !IS_SILENT_LAUNCH) ||
      Boolean(postUpdate?.showWindow);
    const silent = !forceVisible && (IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup));
    const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
    if (forceVisible || !silent || IS_SMOKE_TEST || !lightweight) {
      this.createMainWindow({ forceShow: forceVisible });
    } else if (process.platform === "darwin") {
      app.dock?.hide();
    }
    this.createTray();
    bootCompleted = true;
    if (IS_DEV_REPO) {
      this.watchRendererFiles();
    }
    try {
      const legacyClean = cleanupLegacyHotUpdateArtifacts(this.runtimePaths.dataDir);
      if (legacyClean?.cleaned) {
        this.runtime.writeAppLog(
          "info",
          `Cleaned legacy hot-update artifacts safely (${legacyClean.removedPath})`
        );
      }
    } catch {}
    await this.runtime.initialize();
    this.updateTray(this.runtime.getSnapshot());
    if (!IS_SMOKE_TEST) {
      this.bootHealthyEligible = true;
      const healthyDelayMs = resolveBootHealthyDelayMs(process.env);
      const healthyTimer = setTimeout(() => {
        if (!this.quitting) {
          this.bootHealthyMarked = true;
          markBootHealthy(this.runtimePaths.dataDir, this.runtime.appVersion);
          recordUpdateApplySuccess(this.runtimePaths.dataDir, this.runtime.appVersion);
          try {
            cleanupStaleLkgArtifacts({
              execPath: process.execPath,
              mode: this.runtimePaths.mode,
            });
          } catch {}
        }
      }, healthyDelayMs);
      healthyTimer.unref?.();
      if (this.runtimePaths.mode === "installed" && !FIXED_DATA_DIR_OVERRIDE) {
        if (this.runtime.settings.launchAtStartup) {
          this.applyAutoLaunchSetting(true, this.runtime.settings.silentStartup);
        }
        try {
          let userDesktopDir = "";
          try {
            userDesktopDir = app.getPath("desktop");
          } catch {}
          healWindowsInstalledShortcuts({
            execPath: process.execPath,
            shellApi: shell,
            dirs: userDesktopDir ? { userDesktopDir } : {},
          });
          cleanupLegacyProgramFilesInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
          cleanupLegacyNsisUserInstall({
            execPath: process.execPath,
            dataDir: this.runtimePaths.dataDir,
          });
        } catch {}
      }
      if (process.platform === "darwin") {
        const ejectTimer = setTimeout(() => {
          try {
            ejectMountedLocalMcpDmgs();
          } catch {}
        }, 1500);
        ejectTimer.unref?.();
        if (isRunningFromMacDmgVolume()) {
          const dmgPromptTimer = setTimeout(() => {
            void this.promptMoveFromMacDmg();
          }, 600);
          dmgPromptTimer.unref?.();
        }
      }
      const shouldReconnect = IS_RECONNECT_ONCE || consumeReconnectMarker(this.runtimePaths.dataDir);
      if (this.runtime.settings.autoConnect || shouldReconnect) {
        void this.runtime.startSession();
      }
      if (postUpdate) {
        const expectedVer = String(postUpdate.targetVersion || "").trim();
        const curVer = String(this.runtime.appVersion || "").trim();
        const versionApplied = !expectedVer || (curVer && compareSemver(curVer, expectedVer) >= 0);
        if (versionApplied) {
          const ver = curVer || expectedVer;
          recordUpdateApplySuccess(this.runtimePaths.dataDir, ver);
          this.runtime.recordPostUpdateSuccess(postUpdate);
          const copy = this.getTrayCopy(this.runtime.getSnapshot());
          const notice = copy?.desktop?.updateSystemNotice || {
            completedTitle: "已更新至 v{ver}",
            completedBody: "应用已自动重启，点击通知打开主窗口。",
          };
          this.showSystemNotice({
            title: String(notice.completedTitle || "").replace(/\{ver\}/g, ver),
            body: String(notice.completedBody || "").replace(/\{ver\}/g, ver),
            skipInAppWhenAlreadyStateNotified: true,
            onClick: () => this.showMainWindow(),
          });
        } else {
          this.runtime.writeAppLog(
            "warn",
            `Update to v${expectedVer} did not take effect (still running v${curVer}); recording circuit backoff`
          );
          recordUpdateApplyFailure(this.runtimePaths.dataDir, expectedVer, "post_update_version_mismatch");
        }
      }
      this.syncAutoUpdateTimers({ runInitial: true });
    }

    nativeTheme.on("updated", () => {
      this.syncWindowOverlayTheme();
    });
    this.bindPowerMonitorEvents();

    if (IS_SMOKE_TEST) {
      setTimeout(async () => {
        const snap = this.runtime.getSnapshot();
        process.stdout.write(
            `MCP_DESKTOP_SMOKE_OK:${JSON.stringify({
              phase: snap.phase,
              hasTray: Boolean(this.tray),
              hasWindow: Boolean(this.win && !this.win.isDestroyed()),
              mode: this.runtimePaths.mode,
              dataDir: this.runtimePaths.dataDir,
              hasBundledSsh: fs.existsSync(this.runtime.resolveSshBinary()),
              hasBundledCloudflared: fs.existsSync(this.runtime.resolveCloudflaredBinary()),
            })}\n`
        );
        this.quitting = true;
        this.disposedDone = true;
        this.closeCfAuthOverlay();
        this.rendererWatcher?.close?.();
        await this.runtime.dispose();
        if (SMOKE_EPHEMERAL_DIR) {
          try {
            fs.rmSync(SMOKE_EPHEMERAL_DIR, { recursive: true, force: true });
          } catch {}
        }
        app.exit(0);
      }, 900);
    }
  }

  async promptMoveFromMacDmg() {
    if (this.macDmgPromptShown || this.quitting || IS_SMOKE_TEST) return;
    if (!isRunningFromMacDmgVolume()) return;
    this.macDmgPromptShown = true;
    const copy = this.getTrayCopy(this.runtime.getSnapshot());
    const p = copy?.desktop?.dmgPrompt || {
      title: "本地智控 · 磁盘映像运行提示",
      message: "当前正在只读 DMG 磁盘映像内运行",
      detail:
        "直接从 DMG 磁盘运行会导致桌面残留挂载磁盘，且无法保存自动更新。是否一键移入「应用程序」文件夹、清除隔离标记并推出磁盘？",
      confirmBtn: "一键移入应用程序并推出磁盘",
      cancelBtn: "暂不",
    };
    const parentWin = this.win && !this.win.isDestroyed() ? this.win : undefined;
    try {
      const result = await dialog.showMessageBox(parentWin, {
        type: "info",
        title: p.title,
        message: p.message,
        detail: p.detail,
        buttons: [p.confirmBtn, p.cancelBtn],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (result.response !== 0) return;
      const currentAppPath = resolveMacAppBundlePath(process.execPath);
      const volumePath = resolveMacDmgVolumePath(process.execPath);
      if (!currentAppPath) return;
      launchMacDmgMoveToApplications({
        currentAppPath,
        volumePath,
        targetAppPath: "/Applications/LocalMCP.app",
        currentPid: process.pid,
      });
      setTimeout(() => {
        this.quitting = true;
        app.quit();
      }, 250);
    } catch (err) {
      this.runtime.writeAppLog("error", `DMG move prompt failed: ${err?.message || err}`);
    }
  }

  buildCfAuthOverlayHtml({ dark, copy }) {
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    const bg = dark ? "#191815" : "#ffffff";
    const fg = dark ? "#f2efe9" : "#161513";
    const muted = dark ? "#9e988e" : "#5e5a52";
    const border = dark ? "rgba(223, 176, 83, 0.45)" : "rgba(22, 21, 19, 0.2)";
    const cancelBg = dark ? "#24221d" : "#efede7";
    const cancelFg = dark ? "#dcd6cb" : "#2f2d29";
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; user-select: none; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif;
  }
  .shell {
    width: 100%;
    height: 100%;
    border: 1px solid ${border};
    border-top: 3px solid #dfb053;
    padding: 9px 12px 10px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    -webkit-app-region: drag;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 13px;
    font-weight: 700;
    line-height: 1.25;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #dfb053;
    flex: 0 0 auto;
  }
  .desc {
    font-size: 13px;
    line-height: 1.32;
    color: ${muted};
    margin: 2px 0 4px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    -webkit-app-region: no-drag;
  }
  button {
    border: 0;
    border-radius: 2px;
    height: 30px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    padding: 0 12px;
    font-family: inherit;
  }
  .primary {
    flex: 1 1 auto;
    background: #dfb053;
    color: #16130d;
  }
  .primary:hover { filter: brightness(1.04); }
  .cancel {
    flex: 0 0 auto;
    background: ${cancelBg};
    color: ${cancelFg};
  }
  .cancel:hover { filter: brightness(0.95); }
</style>
</head>
<body>
  <div class="shell">
    <div>
      <div class="head"><span class="dot"></span><span>${esc(copy.title)}</span></div>
      <div class="desc">${esc(copy.desc)}</div>
    </div>
    <div class="actions">
      <button type="button" class="primary" id="btn-go">${esc(copy.primaryBtn)}</button>
      <button type="button" class="cancel" id="btn-cancel">${esc(copy.cancelBtn)}</button>
    </div>
  </div>
  <script>
    document.getElementById("btn-go").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("continueCloudflareAuth");
    });
    document.getElementById("btn-cancel").addEventListener("click", function () {
      window.mcpDesktop && window.mcpDesktop.invoke("cancelCloudflareAuth");
    });
  </script>
</body>
</html>`;
  }

  closeCfAuthOverlay() {
    this.cfAuthOverlayKey = "";
    const overlay = this.cfAuthOverlayWin;
    this.cfAuthOverlayWin = null;
    if (overlay && !overlay.isDestroyed()) {
      try {
        overlay.destroy();
      } catch {
        try {
          overlay.close();
        } catch {}
      }
    }
  }

  showCfAuthOverlay(authUrl, snapshot) {
    if (IS_SMOKE_TEST || this.quitting || !authUrl) return;
    const dark = this.isEffectiveDark();
    const copyRoot = this.getTrayCopy(snapshot);
    const copy = copyRoot?.desktop?.cfOverlay || {
      title: "等待 Cloudflare 域名授权…",
      desc: "若首次登录完停在了 Cloudflare 首页，点下方按钮直接进入选域名页（无需重新发起）：",
      primaryBtn: "已登录 → 继续选域名 ↗",
      cancelBtn: "取消",
    };
    const renderKey = `${dark ? "dark" : "light"}|${copy.title}|${copy.primaryBtn}`;
    const html = this.buildCfAuthOverlayHtml({ dark, copy });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    if (this.cfAuthOverlayWin && !this.cfAuthOverlayWin.isDestroyed()) {
      if (this.cfAuthOverlayKey !== renderKey) {
        this.cfAuthOverlayKey = renderKey;
        void this.cfAuthOverlayWin.loadURL(dataUrl);
      }
      return;
    }

    const width = 390;
    const height = 124;
    let x = 40;
    let y = 40;
    try {
      const workArea = screen.getPrimaryDisplay().workArea;
      x = Math.max(workArea.x + 8, workArea.x + workArea.width - width - 16);
      y = Math.max(workArea.y + 8, workArea.y + workArea.height - height - 16);
    } catch {}

    const overlay = new BrowserWindow({
      width,
      height,
      x,
      y,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      backgroundColor: dark ? "#191815" : "#ffffff",
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try {
      overlay.setAlwaysOnTop(true, "floating");
    } catch {}
    this.cfAuthOverlayWin = overlay;
    this.cfAuthOverlayKey = renderKey;
    overlay.once("ready-to-show", () => {
      if (!overlay.isDestroyed() && this.cfAuthOverlayWin === overlay) {
        try {
          overlay.showInactive();
        } catch {
          overlay.show();
        }
      }
    });
    overlay.on("closed", () => {
      if (this.cfAuthOverlayWin === overlay) {
        this.cfAuthOverlayWin = null;
        this.cfAuthOverlayKey = "";
      }
    });
    void overlay.loadURL(dataUrl);
  }

  resolveRendererIndex() {
    if (this.overrideRendererIndex && fs.existsSync(this.overrideRendererIndex)) {
      return this.overrideRendererIndex;
    }
    return path.join(__dirname, "renderer-dist", "index.html");
  }

  watchRendererFiles() {
    const watchDir = path.join(__dirname, "renderer-dist");
    if (!fs.existsSync(watchDir)) return;
    let reloadDebounce = null;
    try {
      this.rendererWatcher = fs.watch(watchDir, () => {
        clearTimeout(reloadDebounce);
        reloadDebounce = setTimeout(() => {
          if (this.win && !this.win.isDestroyed() && !this.quitting) {
            this.win.webContents.reloadIgnoringCache();
          }
        }, 180);
      });
    } catch {}
  }

  createMainWindow({ forceShow = false } = {}) {
    this.cancelTrayMemoryReclaim();
    clearTimeout(this.winDragEndTimer);
    this.winDragEndTimer = null;
    const silent = !forceShow && (IS_SILENT_LAUNCH || Boolean(this.runtime.settings.silentStartup));
    const dark = this.isEffectiveDark();
    const isMac = process.platform === "darwin";
    const initialWinState = this.resolveInitialWindowState();
    const initBounds = initialWinState.bounds;
    const shouldStartMaximized = Boolean(initialWinState.maximized);
    if (initBounds) {
      this.lastNormalBounds = initBounds;
    }

    const win = new BrowserWindow({
      title: FIXED_INSTANCE_LABEL ? `${APP_WINDOW_TITLE} [${FIXED_INSTANCE_LABEL}]` : APP_WINDOW_TITLE,
      icon: this.appIcon,
      width: initBounds?.width || 880,
      height: initBounds?.height || 560,
      ...(Number.isFinite(initBounds?.x) && Number.isFinite(initBounds?.y)
        ? { x: initBounds.x, y: initBounds.y }
        : {}),
      minWidth: 800,
      minHeight: 500,
      show: false,
      transparent: false,
      frame: true,
      titleBarStyle: isMac ? "hiddenInset" : "hidden",
      roundedCorners: true,
      ...(isMac ? { trafficLightPosition: { x: 14, y: 11 } } : {}),
      backgroundColor: dark ? "#111110" : "#f5f4f1",
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.overridePreloadPath && fs.existsSync(this.overridePreloadPath)
          ? this.overridePreloadPath
          : path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        webgl: false,
        enableWebSQL: false,
        backgroundThrottling: true,
        v8CacheOptions: "bypassHeatCheck",
      },
    });
    this.win = win;
    this.winActivity = {
      focused: false,
      visible: false,
      maximized: shouldStartMaximized,
      dragging: false,
    };

    const markDragActive = () => {
      if (this.win !== win || win.isDestroyed()) return;
      if (!this.winActivity.dragging) {
        this.emitWindowActivity({ dragging: true });
      }
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = setTimeout(() => {
        this.winDragEndTimer = null;
        if (this.win === win && !win.isDestroyed()) {
          this.emitWindowActivity({ dragging: false });
        }
      }, 180);
      this.winDragEndTimer.unref?.();
    };

    win.on("move", markDragActive);
    win.on("resize", markDragActive);

    win.on("moved", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ dragging: false });
      this.persistWindowState(win);
    });

    win.on("resized", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("maximize", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ maximized: true, dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("unmaximize", () => {
      if (this.win !== win || win.isDestroyed()) return;
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      this.emitWindowActivity({ maximized: false, dragging: false });
      this.syncAdaptiveZoom(win);
      this.persistWindowState(win);
    });

    win.on("enter-full-screen", () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.syncAdaptiveZoom(win);
    });

    win.on("leave-full-screen", () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.syncAdaptiveZoom(win);
    });

    win.once("ready-to-show", () => {
      if (this.win !== win || win.isDestroyed()) return;
      const profile = this.refreshHardwareProfile();
      if (profile.hardwareAccelerated && !this.gpuHealthyTimer && !IS_SMOKE_TEST) {
        this.gpuHealthyTimer = setTimeout(() => {
          this.gpuHealthyTimer = null;
          if (!this.quitting && !this.gpuFallbackActive) {
            clearGpuCrashState(STARTUP_PERF.gpuStatePath);
          }
        }, 60000);
        this.gpuHealthyTimer.unref?.();
      }
      if ((forceShow || !silent) && !IS_SMOKE_TEST && !this.quitting) {
        if (process.platform === "darwin") {
          app.dock?.show();
          if (forceShow) {
            try { app.focus({ steal: true }); } catch {}
          }
        }
        if (process.platform === "win32" && forceShow) {
          this._startWinTopPulse(win);
        }
        if (shouldStartMaximized) {
          win.maximize();
          if (!win.isVisible()) win.show();
        } else {
          win.show();
        }
        if (process.platform === "win32" && forceShow) {
          try {
            win.moveTop?.();
          } catch {}
        }
        win.focus();
        this.syncAdaptiveZoom(win);
        this.emitWindowActivity({
          focused: win.isFocused(),
          visible: win.isVisible(),
          maximized: win.isMaximized(),
          dragging: false,
        });
        if (!IS_SMOKE_TEST && win.isVisible()) {
          this.runtime?.recordUiOpened?.();
        }
      } else if (process.platform === "darwin" && silent) {
        app.dock?.hide();
      }
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    win.on("close", (event) => {
      this.persistWindowState(win);
      if (this.quitting) return;
      const lightweight = this.runtime.settings.lightweightModeOnClose !== false;
      if (lightweight) {
        if (!IS_SMOKE_TEST && !this.runtime.settings.trayLightweightNotified) {
          try {
            this.runtime.saveSettings({ trayLightweightNotified: true });
            const copy = this.getTrayCopy(this.runtime.getSnapshot());
            const notice = copy?.desktop?.trayLightweightNotice || {
              title: "已转入托盘轻量运行",
              body: "界面内存已自动释放，连接保持在线；点击托盘图标可随时打开。",
            };
            if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
              this.tray.displayBalloon({
                iconType: "info",
                title: notice.title,
                content: notice.body,
              });
            } else if (Notification?.isSupported?.()) {
              new Notification({
                title: notice.title,
                body: notice.body,
                silent: true,
              }).show();
            }
          } catch {}
        }
        if (process.platform === "darwin") {
          app.dock?.hide();
        }
        return;
      }
      event.preventDefault();
      win.hide();
      if (process.platform === "darwin") {
        app.dock?.hide();
      }
    });

    win.on("focus", () => {
      this.emitWindowActivity({ focused: true, visible: true });
      this.runtime?.syncSettingsFromDiskIfChanged?.({ emit: true });
      if (!IS_SMOKE_TEST && win.isVisible()) {
        this.runtime?.recordUiOpened?.();
      }
    });

    win.on("blur", () => {
      this.emitWindowActivity({ focused: false, dragging: false });
    });

    win.on("show", () => {
      this.emitWindowActivity({ visible: true, maximized: win.isMaximized() });
      this.syncAdaptiveZoom(win);
      this.runtime?.syncSettingsFromDiskIfChanged?.({ emit: true });
      if (!IS_SMOKE_TEST && win.isVisible()) {
        this.runtime?.recordUiOpened?.();
      }
    });

    win.on("hide", () => {
      this.emitWindowActivity({ visible: false, focused: false, dragging: false });
    });

    win.on("minimize", () => {
      this.emitWindowActivity({ visible: false, focused: false, dragging: false });
    });

    win.on("restore", () => {
      this.emitWindowActivity({ visible: true, maximized: win.isMaximized(), dragging: false });
      this.syncAdaptiveZoom(win);
    });

    win.on("closed", () => {
      clearTimeout(this.winDragEndTimer);
      this.winDragEndTimer = null;
      if (this.win === win) {
        this.win = null;
      }
      this.winActivity = { focused: false, visible: false, maximized: false, dragging: false };
      this.scheduleTrayMemoryReclaim();
    });

    win.webContents.on("did-finish-load", () => {
      if (this.win !== win || win.isDestroyed()) return;
      const preZoomSize =
        shouldStartMaximized && !win.isMaximized() && initialWinState.targetDisplay?.workArea
          ? initialWinState.targetDisplay.workArea
          : null;
      this.syncAdaptiveZoom(win, preZoomSize);
      this.emitWindowActivity({
        focused: win.isFocused(),
        visible: win.isVisible(),
        maximized: shouldStartMaximized || win.isMaximized(),
        dragging: false,
      });
    });

    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      if (errorCode === -3 || this.quitting || win.isDestroyed()) return;
      if (String(validatedURL || "").startsWith("data:")) return;
      this.loadRecoveryPage(win, `did-fail-load (${errorCode}): ${errorDescription || "Renderer failed to load"}`);
    });

    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.quitting || win.isDestroyed()) return;
      this.loadRecoveryPage(win, `render-process-gone: ${details?.reason || "crashed"} (exitCode=${details?.exitCode ?? "?"})`);
    });

    void win.loadFile(this.resolveRendererIndex());
  }

  buildDiagnosticReport(extraError = "") {
    const lines = [
      `LocalMCP Diagnostic Report`,
      `Time: ${new Date().toISOString()}`,
      `App Version: ${this.runtime?.appVersion || "unknown"}`,
      `Platform: ${process.platform} ${process.arch} (Electron ${process.versions.electron || "?"}, Node ${process.versions.node || "?"})`,
      `Data Dir: ${this.runtimePaths?.dataDir || ""}`,
      `Settings Path: ${this.runtime?.settingsPath || ""}`,
    ];
    if (extraError) {
      lines.push("", "--- Error ---", String(extraError));
    }
    try {
      const backendLogs = this.runtime.readLogs("backend", 40);
      if (backendLogs.length > 0) {
        lines.push("", "--- Recent Backend Logs ---");
        for (const item of backendLogs.slice(-25)) {
          const msg = item.message || item.raw || [item.title, item.detail].filter(Boolean).join(" ");
          lines.push(`[${item.time || ""}] ${msg}`.trim());
        }
      }
    } catch (err) {
      lines.push("", `--- Backend Logs Error: ${err instanceof Error ? err.message : String(err)} ---`);
    }
    return lines.join("\n");
  }

  buildCliRepairCommand() {
    if (process.platform === "darwin") {
      return "curl -fsSL https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh | bash";
    }
    if (process.platform === "win32") {
      return "irm https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.ps1 | iex";
    }
    return "npx -y localmcp-cli@latest --ui";
  }

  buildRecoveryContext(reason = "") {
    const report = this.buildDiagnosticReport(reason);
    const releaseUrl = "https://github.com/ssesweb/local-mcp/releases/latest";
    const cliRepairCmd = this.buildCliRepairCommand();
    const agentPrompt = [
      "LocalMCP 桌面客户端进入了崩溃恢复页，请帮我排查并修复（优先尝试在线更新或覆盖安装最新版，保留原有配置与密钥）：",
      "",
      `- Platform: ${process.platform} ${process.arch}`,
      `- Current Version: ${this.runtime.appVersion || "unknown"}`,
      `- Data Dir: ${this.runtimePaths.dataDir}`,
      `- Latest Release: ${releaseUrl}`,
      `- CLI One-Line Repair Command:`,
      `  ${cliRepairCmd}`,
      "",
      "建议动作：如果 LocalMCP MCP 工具仍在线可先调用 localmcp_info；否则在终端执行上述单行修复命令覆盖安装最新版，或根据下方堆栈定位源码问题。",
      "",
      report,
    ].join("\n");
    return {
      report,
      agentPrompt,
      cliRepairCmd,
      releaseUrl,
      platform: process.platform,
      version: this.runtime.appVersion || "",
      dataDir: this.runtimePaths.dataDir,
    };
  }

  loadRecoveryPage(win, reason = "") {
    if (!win || win.isDestroyed()) return;
    const ctx = this.buildRecoveryContext(reason);
    const escapedReport = ctx.report
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const escapedCli = ctx.cliRepairCmd
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const payloadJson = JSON.stringify({
      releaseUrl: ctx.releaseUrl,
      cliRepairCmd: ctx.cliRepairCmd,
      agentPrompt: ctx.agentPrompt,
    }).replace(/</g, "\\u003c");
    const isMac = process.platform === "darwin";
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>LocalMCP 恢复模式</title>
<style>
  body{margin:0;background:#111110;color:#ecebe6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:${isMac ? "44px 28px 28px" : "28px"};line-height:1.5}
  .box{max-width:740px;margin:0 auto;border:1px solid #2c2a24;border-top:2px solid #dfb053;background:#181714;border-radius:3px;padding:22px}
  h1{margin:0 0 8px;font-size:18px;color:#dfb053}
  p{margin:0 0 14px;font-size:13.5px;color:#a8a498}
  .btns{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
  button{cursor:pointer;border-radius:2px;padding:7px 13px;font-size:13px;font-weight:600;border:1px solid #3a372e;background:#24221c;color:#ecebe6}
  button:hover{border-color:#dfb053}
  button.primary{background:#dfb053;color:#16130d;border-color:#dfb053}
  .cli{margin:10px 0;padding:8px 10px;background:#0e0e0c;border:1px solid #2c2a24;border-radius:2px;font-family:Consolas,monospace;font-size:12px;color:#dfb053;word-break:break-all;user-select:all}
  textarea{width:100%;height:210px;box-sizing:border-box;background:#0e0e0c;color:#c9c5b8;border:1px solid #2c2a24;border-radius:2px;padding:10px;font-family:Consolas,monospace;font-size:12.5px;resize:vertical}
  #msg{font-size:13px;color:#dfb053;min-height:20px;margin-top:8px}
</style></head><body><div class="box">
<h1>界面加载异常 · 恢复救生艇</h1>
<p>若因版本代码异常导致白屏，优先点击「一键拉取最新修复版」在线更新；也可打开下载页、复制终端单行修复命令或发给 AI 助手自动处理。</p>
<div class="btns">
  <button class="primary" onclick="doRepairUpdate()">一键拉取最新修复版</button>
  <button onclick="doCopyAgent()">复制给 AI 助手（解锁/自动修复）</button>
  <button onclick="doOpenRelease()">打开最新下载页</button>
  <button onclick="doReload()">重新加载界面</button>
</div>
<div class="btns">
  <button onclick="doCopyCli()">复制终端命令</button>
  <button onclick="doReset()">重置默认配置</button>
  <button onclick="doOpenDir()">打开配置目录</button>
</div>
<details style="margin:10px 0;"><summary style="cursor:pointer;font-size:12.5px;color:#a8a498;">查看终端一键重装命令</summary><div class="cli" title="终端单行覆盖安装最新修复版">${escapedCli}</div></details>
<textarea id="log" readonly>${escapedReport}</textarea>
<div id="msg"></div>
<script>
const api = window.mcpDesktop;
const RECOVERY = ${payloadJson};
function tip(t){ document.getElementById('msg').textContent = t; }
async function copyStr(txt, okTip){
  try { if (api) await api.invoke('copyText', { text: txt }); else await navigator.clipboard.writeText(txt); tip(okTip); } catch(e){ tip('复制失败：' + e); }
}
function doCopyCli(){ return copyStr(RECOVERY.cliRepairCmd, '已复制终端一键重装命令，粘贴到终端回车即可覆盖升级'); }
function doCopyAgent(){ return copyStr(RECOVERY.agentPrompt, '已复制 AI 诊断修复包，直接发给 Codex / Claude / Antigravity 即可'); }
async function doOpenRelease(){
  try { if (api) await api.invoke('openExternalUrl', { url: RECOVERY.releaseUrl }); else window.open(RECOVERY.releaseUrl, '_blank'); } catch(e){ tip('打开失败：' + e); }
}
async function doRepairUpdate(){
  tip('正在检查并拉取最新修复版...');
  try {
    const res = await api.invoke('repairViaUpdate');
    if (res && res.upToDate) tip('当前已是最新版本，请尝试点击「打开最新下载页」或执行上方终端命令覆盖安装。');
    else tip('已拉取修复版，正在自动应用并重启...');
  } catch(e){ tip('在线修复失败：' + (e && e.message ? e.message : e) + '，请尝试打开下载页或终端命令'); }
}
async function doReload(){
  try { if (api) await api.invoke('reloadMainWindow'); else location.reload(); } catch(e){ tip('重载失败：' + e); }
}
async function doReset(){
  try { if (api) { await api.invoke('resetSettingsToDefaults', { reload: true }); tip('已重置默认配置，正在重新加载...'); } } catch(e){ tip('重置失败：' + e); }
}
async function doOpenDir(){
  try { if (api) await api.invoke('openDataDir'); } catch(e){ tip('打开失败：' + e); }
}
</script></div></body></html>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!win.isVisible() && !IS_SMOKE_TEST) {
      win.show();
    }
  }

  _startWinTopPulse(win) {
    if (process.platform !== "win32" || !win || win.isDestroyed()) return;
    clearTimeout(this.winTopPulseTimer);
    this.winTopPulseTimer = null;
    try {
      win.setAlwaysOnTop(true);
    } catch {}
    this.winTopPulseTimer = setTimeout(() => {
      this.winTopPulseTimer = null;
      if (!win.isDestroyed()) {
        try {
          win.setAlwaysOnTop(false);
        } catch {}
      }
    }, 180);
    this.winTopPulseTimer.unref?.();
  }

  showMainWindow() {
    if (this.quitting) return;
    if (!this.win || this.win.isDestroyed()) {
      this.createMainWindow({ forceShow: true });
      return;
    }
    const win = this.win;
    if (process.platform === "darwin") {
      app.dock?.show();
      try {
        app.focus({ steal: true });
      } catch {}
    }
    if (process.platform === "win32") {
      this._startWinTopPulse(win);
    }
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    if (process.platform === "win32") {
      try {
        win.moveTop?.();
      } catch {}
    }
    win.focus();
  }

  createTray() {
    const snap = this.runtime.getSnapshot();
    const icon = this.trayIcons[snap.trayLevel] || this.trayIcons.stopped;
    this.tray = new Tray(icon);
    this.tray.setToolTip(APP_WINDOW_TITLE);
    this.tray.on("click", () => this.showMainWindow());
    this.tray.on("double-click", () => this.showMainWindow());
    this.rebuildTrayMenu(snap);
  }

  showSystemNotice({ title, body, silent = false, onClick = null, isError = false, durationMs = 0, skipInAppWhenAlreadyStateNotified = false } = {}) {
    if (IS_SMOKE_TEST || !title) return;
    if (this.isMainWindowVisibleForeground()) {
      if (skipInAppWhenAlreadyStateNotified) {
        return;
      }
      const combined = body ? `${String(title).trim()} · ${String(body).trim()}` : String(title).trim();
      if (this.sendInAppToast(combined, { isError, durationMs })) {
        return;
      }
    }
    try {
      if (Notification?.isSupported?.()) {
        const n = new Notification({
          title: String(title),
          body: String(body || ""),
          silent: Boolean(silent),
        });
        if (typeof onClick === "function") {
          n.on("click", () => {
            try {
              onClick();
            } catch {}
          });
        }
        n.show();
        return;
      }
      if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
        this.tray.displayBalloon({
          iconType: "info",
          title: String(title),
          content: String(body || ""),
        });
      }
    } catch {}
  }

  getTrayCopy(snapshot) {
    const pref = snapshot?.settings?.language || this.runtime.settings?.language || "auto";
    const sysLocale = (() => {
      try {
        return app.getLocale();
      } catch {
        return "zh";
      }
    })();
    if (this.uiCopyMod?.getUiCopy) {
      return this.uiCopyMod.getUiCopy(pref, sysLocale);
    }
    return null;
  }

  rebuildMacAppMenu(snapshot = this.runtime.getSnapshot(), copy = this.getTrayCopy(snapshot)) {
    if (process.platform !== "darwin") return;
    const key = buildMacAppMenuKey(snapshot, copy, process.platform);
    if (!key || key === this.lastMacAppMenuKey) return;
    const template = buildMacAppMenuTemplate({
      platform: process.platform,
      snapshot,
      copy,
      defaultAppName: APP_DISPLAY_NAME,
      handlers: {
        onShowWindow: () => this.showMainWindow(),
        onToggleConnection: () => {
          const curPhase = this.runtime.getSnapshot()?.phase;
          if (curPhase === "connected") {
            void this.runtime.stopSession();
          } else {
            this.showMainWindow();
            void this.runtime.startSession();
          }
        },
        onCopyUrl: async () => {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) return;
          if (!(await this.confirmSecretCopyIfNeeded())) return;
          clipboard.writeText(full);
        },
        onOpenCockpit: () => {
          const uiUrl = this.runtime.getWebUiUrl({ masked: false });
          if (uiUrl) shell.openExternal(uiUrl);
        },
        onResetZoom: () => {
          if (this.win && !this.win.isDestroyed()) {
            this.syncAdaptiveZoom(this.win);
          }
        },
        onReloadWindow: () => {
          if (this.win && !this.win.isDestroyed()) {
            this.win.webContents.reloadIgnoringCache();
          } else {
            this.showMainWindow();
          }
        },
        onQuit: () => {
          this.quitting = true;
          app.quit();
        },
      },
    });
    if (!template) return;
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    this.lastMacAppMenuKey = key;
  }

  updateTray(snapshot) {
    const copy = this.getTrayCopy(snapshot);
    this.rebuildMacAppMenu(snapshot, copy);
    if (!this.tray) return;
    const level = snapshot.trayLevel || "stopped";
    if (level !== this.lastTrayLevel) {
      this.tray.setImage(this.trayIcons[level] || this.trayIcons.stopped);
      this.lastTrayLevel = level;
    }
    const t = copy?.desktop?.tray || {
      idle: "未连接",
      connecting: "正在建立隧道",
      connected: "已连接",
      disconnecting: "正在断开",
      error: "连接未成功",
    };
    const appTitle = copy?.brand?.name || APP_DISPLAY_NAME;
    const trayPrefix = FIXED_INSTANCE_LABEL ? `${appTitle} [${FIXED_INSTANCE_LABEL}]` : appTitle;
    const trayPhase =
      snapshot.phase === "connected" && (snapshot.tunnelWatchdog?.consecutiveFailures || 0) >= 2
        ? "connecting"
        : snapshot.phase;
    this.tray.setToolTip(`${trayPrefix} - ${t[trayPhase] || t.idle}`);
    this.rebuildTrayMenu(snapshot, copy);
  }

  async confirmSecretCopyIfNeeded() {
    if (
      IS_SMOKE_TEST ||
      this.runtime.settings.connectionMode === "local" ||
      this.runtime.settings.copySecurityAcked
    ) {
      return true;
    }
    const snap = this.runtime.getSnapshot();
    const copy = this.getTrayCopy(snap);
    const cs = copy?.desktop?.copySecurity || {
      title: "连接地址等同本机钥匙",
      descTemp:
        "当前为随机临时加密地址（断开即失效），仅可粘贴到你本人的 AI 客户端，请勿发给他人或群聊。若不慎外泄，点击「随机」换新密钥即可使旧地址作废。",
      descFixed:
        "当前为专属固定地址，仅可粘贴到你本人的 AI 客户端，请勿发给他人或群聊。若不慎外泄，点击「随机」换新密钥即可使旧地址作废。",
      confirmBtn: "知晓并复制",
      close: "关闭",
    };
    const curProv = snap.activeProvider || snap.settings?.tunnelProvider || "";
    const isFixed =
      curProv === "cloudflare_auth" ||
      curProv === "frp_custom" ||
      curProv === "tailscale_funnel";
    const opts = {
      type: "warning",
      buttons: [cs.confirmBtn, cs.close],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: cs.title,
      message: cs.title,
      detail: isFixed ? cs.descFixed : cs.descTemp,
    };
    const res =
      this.win && !this.win.isDestroyed()
        ? await dialog.showMessageBox(this.win, opts)
        : await dialog.showMessageBox(opts);
    if (res.response !== 0) {
      return false;
    }
    this.runtime.saveSettings({ copySecurityAcked: true });
    this.runtime.emitState();
    return true;
  }

  rebuildTrayMenu(snapshot, copy = this.getTrayCopy(snapshot)) {
    if (!this.tray) return;
    const isConnected = snapshot.phase === "connected";
    const isBusy = snapshot.phase === "connecting" || snapshot.phase === "disconnecting";
    const t = copy?.desktop?.tray || {
      showWindow: "显示主窗口",
      copyUrl: "复制连接地址",
      openCockpit: "打开远程工作台",
      disconnect: "断开连接",
      connectLast: "开启连接 (沿用上次权限)",
      quit: "退出",
    };

    const menu = Menu.buildFromTemplate([
      {
        label: t.showWindow,
        click: () => this.showMainWindow(),
      },
      {
        label: t.copyUrl,
        enabled: snapshot.hasConnectorUrl,
        click: async () => {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) return;
          if (!(await this.confirmSecretCopyIfNeeded())) return;
          clipboard.writeText(full);
        },
      },
      {
        label: t.openCockpit,
        enabled: snapshot.hasConnectorUrl,
        click: () => {
          const uiUrl = this.runtime.getWebUiUrl({ masked: false });
          if (uiUrl) shell.openExternal(uiUrl);
        },
      },
      { type: "separator" },
      {
        label: isConnected ? t.disconnect : t.connectLast,
        enabled: !isBusy,
        click: () => {
          if (isConnected) {
            void this.runtime.stopSession();
          } else {
            this.showMainWindow();
            void this.runtime.startSession();
          }
        },
      },
      { type: "separator" },
      {
        label: t.quit,
        click: () => {
          this.quitting = true;
          app.quit();
        },
      },
    ]);
    this.tray.setContextMenu(menu);
  }

  bindRuntimeEvents() {
    this.runtime.on("state", (state) => {
      this.updateTray(state);
      this.syncWindowOverlayTheme();
      if (!IS_SMOKE_TEST && !this.quitting) {
        const cfAuthUrl = String(state?.settings?.cfAuthLoginUrl || "").trim();
        if (cfAuthUrl) {
          this.showCfAuthOverlay(cfAuthUrl, state);
        } else {
          this.closeCfAuthOverlay();
        }
      }
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("mcp-desktop:state", state);
      }
    });
    this.runtime.on("cf-auth-succeeded", () => {
      this.closeCfAuthOverlay();
      if (!IS_SMOKE_TEST && !this.quitting) {
        this.showMainWindow();
      }
    });
    this.runtime.on("audit-event", (entry) => {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.send("mcp-desktop:audit-event", entry);
      }
    });
    this.runtime.on("log-line", (entry) => {
      if (this.win && !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized()) {
        this.win.webContents.send("mcp-desktop:log-line", entry);
      }
    });
    this.runtime.on("auto-update-changed", () => {
      this.syncAutoUpdateTimers({ runInitial: false });
    });
    this.runtime.on("request-full-apply", (prep) => {
      const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
      void this.launchPreparedFullUpdate({ prep, forceSilent: !wasVisible }).catch((err) => {
        this.runtime.writeAppLog("error", `MCP localmcp_info full-apply failed: ${err?.message || err}`);
      });
    });
    this.runtime.on("local-port-changed", ({ previousPort, nextPort, ownerKind } = {}) => {
      if (IS_SMOKE_TEST || this.quitting || !previousPort || !nextPort) return;
      try {
        const copy = this.getTrayCopy(this.runtime.getSnapshot());
        const tpl =
          ownerKind === "localmcp-instance"
            ? copy?.desktop?.localPortChangedInstanceNotice ||
              copy?.desktop?.localPortChangedNotice || {
                title: "本地端口已为当前实例重新分配",
                body: "端口 {previousPort} 正被另一活跃 LocalMCP 实例占用，已自动分配空闲端口 {nextPort}，互不干扰。",
              }
            : copy?.desktop?.localPortChangedNotice || {
                title: "本地端口已自动切换",
                body: "原本地端口 {previousPort} 已被其他程序占用，已自动切换至 {nextPort}；若在本地 AI 客户端配置过固定本地地址，请同步更新。",
              };
        const title = String(tpl.title || "");
        const body = String(tpl.body || "")
          .replace(/\{previousPort\}/g, String(previousPort))
          .replace(/\{nextPort\}/g, String(nextPort));
        if (this.sendInAppToast(body ? `${title} · ${body}` : title, { isError: false, durationMs: 4200 })) {
          return;
        }
        if (Notification?.isSupported?.()) {
          new Notification({ title, body }).show();
        } else if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
          this.tray.displayBalloon({
            iconType: "warning",
            title,
            content: body,
          });
        }
      } catch {}
    });
    this.runtime.on("tunnel-conflict-downgrade", (notice = {}) => {
      if (IS_SMOKE_TEST || this.quitting || !notice?.message) return;
      try {
        const copy = this.getTrayCopy(this.runtime.getSnapshot());
        const title = String(copy?.desktop?.tunnelConflictNotice?.title || "固定隧道冲突，已安全降级");
        const body = String(notice.message || "");
        if (this.sendInAppToast(body ? `${title} · ${body}` : title, { isError: true, durationMs: 4500 })) {
          return;
        }
        if (Notification?.isSupported?.()) {
          new Notification({ title, body }).show();
        } else if (process.platform === "win32" && typeof this.tray?.displayBalloon === "function") {
          this.tray.displayBalloon({
            iconType: "warning",
            title,
            content: body,
          });
        }
      } catch {}
    });
  }

  scheduleTunnelWakeHealthCheck(trigger = "power_resume", delayMs = 1500) {
    if (this.quitting || this.disposedDone || IS_SMOKE_TEST) return;
    if (this.runtime?.settings?.connectionMode === "local") return;
    const isConnected = this.runtime?.phase === "connected";
    const isWaitingReconnect =
      trigger === "power_resume" && this.runtime?.phase === "connecting" && Boolean(this.runtime?.reconnectTimer);
    if (!isConnected && !isWaitingReconnect) return;
    const now = Date.now();
    if (trigger === "unlock_screen") {
      if (this.powerResumeTimer || now - this.lastPowerCheckAtMs < 60000) {
        return;
      }
    }
    clearTimeout(this.powerResumeTimer);
    this.runtime?.writeAppLog?.(
      "info",
      `[Watchdog] System ${trigger} detected; scheduling tunnel health check in ${delayMs}ms`
    );
    this.powerResumeTimer = setTimeout(() => {
      this.powerResumeTimer = null;
      if (this.quitting || this.disposedDone) return;
      this.lastPowerCheckAtMs = Date.now();
      const wakeFn =
        typeof this.runtime?.handlePowerResume === "function"
          ? () => this.runtime.handlePowerResume(trigger)
          : () => this.runtime?.triggerTunnelHealthCheck?.(trigger);
      void wakeFn()?.catch?.((err) => {
        this.runtime?.writeAppLog?.("warn", `[Watchdog] ${trigger} check error: ${err?.message || err}`);
      });
    }, delayMs);
    this.powerResumeTimer.unref?.();
  }

  bindPowerMonitorEvents() {
    if (IS_SMOKE_TEST || !powerMonitor || typeof powerMonitor.on !== "function") return;
    this.cleanupPowerMonitorEvents();
    this._onPowerResume = () => {
      this.scheduleTunnelWakeHealthCheck("power_resume", 1500);
    };
    this._onUnlockScreen = () => {
      this.scheduleTunnelWakeHealthCheck("unlock_screen", 1500);
    };
    powerMonitor.on("resume", this._onPowerResume);
    powerMonitor.on("unlock-screen", this._onUnlockScreen);
  }

  cleanupPowerMonitorEvents() {
    clearTimeout(this.powerResumeTimer);
    this.powerResumeTimer = null;
    if (powerMonitor && typeof powerMonitor.removeListener === "function") {
      if (this._onPowerResume) {
        powerMonitor.removeListener("resume", this._onPowerResume);
      }
      if (this._onUnlockScreen) {
        powerMonitor.removeListener("unlock-screen", this._onUnlockScreen);
      }
    }
    this._onPowerResume = null;
    this._onUnlockScreen = null;
  }

  applyAutoLaunchSetting(launchAtStartup, silentStartup) {
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(launchAtStartup),
        openAsHidden: Boolean(silentStartup),
        args: silentStartup ? ["--silent"] : [],
      });
    } catch {}
    if (process.platform === "win32" && this.runtimePaths?.mode === "installed" && !IS_SMOKE_TEST) {
      const regExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
      const normCurrent = path.win32.normalize(process.execPath).toLowerCase();
      execFile(regExe, ["query", runKey], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return;
        for (const rawLine of String(stdout).split(/\r?\n/)) {
          const m = rawLine.match(/^\s{2,}(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
          if (!m) continue;
          const valName = m[1].trim();
          const valData = m[2].trim();
          if (!/localmcp\.exe/i.test(valData)) continue;
          const exeMatch = valData.match(/"([^"]*localmcp\.exe)"|(\S*localmcp\.exe)/i);
          const exeCandidate = exeMatch ? (exeMatch[1] || exeMatch[2] || "") : "";
          if (!exeCandidate) continue;
          const normCand = path.win32.normalize(exeCandidate).toLowerCase();
          if (normCand !== normCurrent) {
            execFile(regExe, ["delete", runKey, "/v", valName, "/f"], { windowsHide: true, timeout: 4000 }, () => {});
          }
        }
      });
    }
  }

  async launchPreparedFullUpdate({ prep = null, forceSilent = false } = {}) {
    return await applyPreparedFullUpdateLocked(this, async (markUpdaterLaunched) => {
      const prepared = prep || (await this.runtime.downloadAndPrepareUpdate());
      if (prepared?.cancelled) {
        return { ok: false, cancelled: true };
      }
      const targetVersion = String(
        prepared?.version || this.runtime.updateInfo?.latestVersion || ""
      ).trim();
      if (!prepared?.installerPath || !fs.existsSync(prepared.installerPath)) {
        throw new Error("未找到已校验的安装包文件");
      }
      const baseName = path.basename(prepared.installerPath);
      const expectedSha = await this.runtime.resolveExpectedSha256(baseName, this.runtime.updateInfo);
      const actualSha = await this.runtime.computeFileSha256(prepared.installerPath);
      if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha) || actualSha !== expectedSha) {
        throw new Error("安装包二次 SHA-256 校验未通过，已中止应用更新");
      }

      const isHotDelta =
        prepared?.updateMode === "hot" ||
        this.runtime.updateInfo?.updateMode === "hot" ||
        baseName.toLowerCase().endsWith("-app.zip");
      const relaunchArgs = ["--hot-relaunch", forceSilent ? "--silent" : "--show-window"];
      const markConnected = this.runtime.phase === "connected";
      if (markConnected) {
        relaunchArgs.push("--reconnect-once");
      }
      if (MULTI_INSTANCE_ARGS.profileSlug) {
        relaunchArgs.push(`--profile=${MULTI_INSTANCE_ARGS.profileSlug}`);
      } else if (HAS_INSTANCE_SLOT_LOCK && FIXED_INSTANCE_LABEL) {
        relaunchArgs.push(`--profile=${FIXED_INSTANCE_LABEL}`);
      }
      const snap = this.runtime.getSnapshot();
      const copy = this.getTrayCopy(snap);
      const cutoverTemplate = copy?.desktop?.about?.cutoverMiniWindowTitle || "LocalMCP · Launching v{ver}...";
      const overlayText = String(cutoverTemplate).replace(/\{ver\}/g, targetVersion || this.runtime.appVersion || "");
      const themeMode = this.isEffectiveDark() ? "dark" : "light";
      const quitDelayMs = forceSilent ? 350 : 500;

      const prepareMarkers = () => {
        if (!forceSilent) {
          this.runtime.updateInfo = {
            ...this.runtime.updateInfo,
            applying: true,
            applyingVersion: targetVersion || this.runtime.updateInfo.latestVersion || "",
          };
          this.runtime.emitState();
        }
        if (markConnected) {
          writeReconnectMarker(this.runtimePaths.dataDir);
        }
        writePostUpdateMarker(this.runtimePaths.dataDir, {
          targetVersion,
          previousVersion: this.runtime.appVersion || "",
          summary: this.runtime.updateInfo?.summary || "",
          highlights: Array.isArray(this.runtime.updateInfo?.highlights) ? this.runtime.updateInfo.highlights : [],
          releaseUrl: this.runtime.updateInfo?.releaseUrl || this.runtime.updateInfo?.releasePage || "",
          showWindow: !forceSilent,
        });
      };
      const notifyUpdateStart = () => {
        if (!targetVersion) return;
        const notice = copy?.desktop?.updateSystemNotice || {
          startingTitle: "正在后台静默更新至 v{ver}",
          startingBody: "正在进行快速原子切换并自动重启（约 2 秒）。",
        };
        this.showSystemNotice({
          title: String(notice.startingTitle || "").replace(/\{ver\}/g, targetVersion),
          body: String(notice.startingBody || "").replace(/\{ver\}/g, targetVersion),
          silent: true,
        });
      };

      if (process.platform === "win32" && prepared.ext === ".zip") {
        const swapMode = isHotDelta
          ? "app_delta"
          : this.runtimePaths.mode === "portable"
          ? "portable_zip"
          : "installed_zip";
        let stagedRoot = "";
        if (isHotDelta) {
          stagedRoot = String(
            prepared.stagedAppDirPath || this.runtime.updateInfo?.stagedAppDirPath || ""
          ).trim();
          if (!this.runtime.isValidStagedAppDir?.(stagedRoot)) {
            stagedRoot = await this.runtime
              .ensureAppDeltaPrestaged?.({
                zipPath: prepared.installerPath,
                version: targetVersion,
                sha256: actualSha,
              })
              .catch(() => "");
          }
        } else {
          stagedRoot = String(
            prepared.stagedWinDirPath || this.runtime.updateInfo?.stagedWinDirPath || ""
          ).trim();
          if (!this.runtime.isValidWinStagedDir?.(stagedRoot) && this.runtime.enableWinPrestage) {
            const winStaged = await this.runtime
              .ensureWinPrestagedDir?.({
                zipPath: prepared.installerPath,
                version: targetVersion,
                sha256: actualSha,
              })
              .catch(() => null);
            stagedRoot = winStaged?.stagedRoot || "";
          }
        }
        prepareMarkers();
        if (forceSilent) notifyUpdateStart();
        markUpdaterLaunched();
        launchWindowsFastUpdater({
          swapMode,
          zipPath: prepared.installerPath,
          stagedRoot,
          installDir: EXE_DIR,
          currentPid: process.pid,
          relaunchArgs,
          targetVersion,
          dataDir: this.runtimePaths.dataDir,
          forceSilent,
          overlayText,
          theme: themeMode,
        });
        setTimeout(() => {
          this.quitting = true;
          app.quit();
        }, quitDelayMs);
        return {
          ok: true,
          launchedInstaller: true,
          silent: Boolean(forceSilent),
          fastSwap: true,
          swapMode,
          ...(isHotDelta ? { hotApplied: true } : {}),
          ...(this.runtimePaths.mode === "portable" ? { portable: true } : {}),
          installerPath: prepared.installerPath,
        };
      }

      if (
        process.platform === "win32" &&
        (prepared.ext === ".exe" || prepared.ext === ".msi") &&
        this.runtimePaths.mode === "installed"
      ) {
        prepareMarkers();
        if (forceSilent) notifyUpdateStart();
        markUpdaterLaunched();
        launchWindowsSilentInstaller({
          installerPath: prepared.installerPath,
          currentPid: process.pid,
          relaunchArgs,
          targetVersion,
          dataDir: this.runtimePaths.dataDir,
          forceSilent,
        });
        setTimeout(() => {
          this.quitting = true;
          app.quit();
        }, quitDelayMs);
        return {
          ok: true,
          launchedInstaller: true,
          silent: Boolean(forceSilent),
          installerPath: prepared.installerPath,
        };
      }

      if (process.platform === "darwin" && prepared.ext === ".zip") {
        const appBundlePath = resolveMacAppBundlePath(process.execPath);
        if (appBundlePath) {
          let stagedAppPath = "";
          let stagedAppDir = "";
          if (isHotDelta) {
            stagedAppDir = String(
              prepared.stagedAppDirPath || this.runtime.updateInfo?.stagedAppDirPath || ""
            ).trim();
            if (!this.runtime.isValidStagedAppDir?.(stagedAppDir)) {
              stagedAppDir = await this.runtime
                .ensureAppDeltaPrestaged?.({
                  zipPath: prepared.installerPath,
                  version: targetVersion,
                  sha256: actualSha,
                })
                .catch(() => "");
            }
          } else {
            stagedAppPath = String(
              prepared.stagedAppBundlePath ||
                this.runtime.updateInfo?.stagedAppBundlePath ||
                this.runtime.getVerifiedStagedAppBundlePath?.(prepared.installerPath) ||
                ""
            ).trim();
            if (!this.runtime.isValidMacStagedBundle?.(stagedAppPath)) {
              stagedAppPath = await this.runtime
                .ensureMacPrestagedApp?.({
                  zipPath: prepared.installerPath,
                  version: targetVersion,
                  sha256: actualSha,
                })
                .catch((err) => {
                  const msg = err?.message || String(err);
                  this.runtime.writeAppLog?.("warn", `On-demand macOS pre-staging fallback triggered: ${msg}`);
                  if (/mac_invalid_bundle_or_symlink|mac_pre_swap_smoke_failed|mac_zip_slip/.test(msg)) {
                    throw err;
                  }
                  return "";
                });
            }
          }
          prepareMarkers();
          if (forceSilent) notifyUpdateStart();
          markUpdaterLaunched();
          launchMacSilentInstaller({
            zipPath: prepared.installerPath,
            stagedAppPath,
            stagedAppDir,
            updateMode: isHotDelta ? "app_delta" : "full",
            currentPid: process.pid,
            appBundlePath,
            relaunchArgs,
            targetVersion,
            dataDir: this.runtimePaths.dataDir,
            overlayText,
            theme: themeMode,
          });
          setTimeout(() => {
            this.quitting = true;
            app.quit();
          }, quitDelayMs);
          return {
            ok: true,
            launchedInstaller: true,
            silent: Boolean(forceSilent),
            ...(isHotDelta ? { hotApplied: true } : {}),
            installerPath: prepared.installerPath,
            stagedAppPath,
            stagedAppDir,
          };
        }
      }

      await shell.openPath(prepared.installerPath);
      return { ok: true, launchedInstaller: false, installerPath: prepared.installerPath };
    });
  }

  clearAutoUpdateTimers() {
    if (this.initialUpdatePollTimer) {
      clearTimeout(this.initialUpdatePollTimer);
      this.initialUpdatePollTimer = null;
    }
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    if (this.idleUpdateTimer) {
      clearInterval(this.idleUpdateTimer);
      this.idleUpdateTimer = null;
    }
  }

  syncAutoUpdateTimers({ runInitial = false } = {}) {
    if (IS_SMOKE_TEST || this.quitting) {
      this.clearAutoUpdateTimers();
      return;
    }
    this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
    const policy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
    if (policy === "disabled") {
      this.clearAutoUpdateTimers();
      return;
    }

    const pollAndStage = async () => {
      this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
      const activePolicy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
      if (
        this.quitting ||
        activePolicy === "disabled" ||
        !this.runtime.isBundled ||
        this.runtime.mode === "dev" ||
        this.runtime.hasLocalCodeChanges() ||
        this.runtime.isDownloadActive()
      ) {
        return;
      }
      try {
        const info = await this.runtime.checkForUpdates({ silent: true });
        if (
          activePolicy === "auto_hot_notify_restart" &&
          info?.hasUpdate &&
          !info.killSwitch &&
          info.rolloutAllowed !== false &&
          !info.circuitBlocked &&
          this.runtime.settings.autoUpdate !== false &&
          !this.runtime.hasLocalCodeChanges() &&
          !info.readyToApply &&
          !this.runtime.isDownloadActive()
        ) {
          await this.runtime.prepareFullUpdateIfCompatible({ silent: true });
        }
      } catch {}
    };

    if (runInitial && !this.initialUpdatePollTimer) {
      this.initialUpdatePollTimer = setTimeout(() => {
        this.initialUpdatePollTimer = null;
        void pollAndStage();
      }, 4000);
      this.initialUpdatePollTimer.unref?.();
    }

    if (!this.updatePollTimer) {
      this.updatePollTimer = setInterval(() => {
        void pollAndStage();
      }, 90 * 60 * 1000);
      this.updatePollTimer.unref?.();
    }

    if (!this.idleUpdateTimer) {
      this.idleUpdateTimer = setInterval(() => {
        this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
        const activePolicy = normalizeUpdatePolicy(this.runtime.settings.updatePolicy, this.runtime.settings.autoUpdate);
        if (
          this.quitting ||
          activePolicy !== "auto_hot_notify_restart" ||
          this.runtime.settings.autoUpdate === false ||
          !this.runtime.isBundled ||
          this.runtime.mode === "dev" ||
          this.runtime.hasLocalCodeChanges()
        ) {
          return;
        }
        const upd = this.runtime.updateInfo;
        if (!upd?.readyToApply || upd.downloading || upd.verifying || upd.killSwitch || upd.rolloutAllowed === false) return;
        const circuit = isUpdateBlockedByCircuit(this.runtimePaths.dataDir, upd.latestVersion);
        if (circuit.blocked) return;
        const isWindowActive = Boolean(
          this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()
        );
        const check = isSafeIdleWindow({
          dataDir: this.runtimePaths.dataDir,
          startedAtMs: this.startedAtMs,
          isWindowActive,
        });
        if (check.safe) {
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          this.runtime.writeAppLog(
            "info",
            `Auto-applying verified full update v${upd.latestVersion} during idle window`
          );
          void this.launchPreparedFullUpdate({ forceSilent: !wasVisible }).catch((err) => {
            const msg = err?.message || String(err);
            recordUpdateApplyFailure(this.runtimePaths.dataDir, upd.latestVersion, msg);
            this.runtime.writeAppLog("error", `Auto full-update failed: ${msg}`);
          });
        }
      }, 3 * 60 * 1000);
      this.idleUpdateTimer.unref?.();
    }
  }

  async performAppRelaunch({ relaunchArgs = [] } = {}) {
    this.quitting = true;
    this.disposedDone = true;
    if (!IS_SMOKE_TEST && this.bootHealthyEligible && !this.bootHealthyMarked && !this.quittingFromFatal) {
      this.bootHealthyMarked = true;
      markBootHealthy(this.runtimePaths.dataDir, this.runtime.appVersion);
    }
    this.clearAutoUpdateTimers();
    this.rendererWatcher?.close?.();
    await this.runtime.dispose().catch(() => {});
    try { app.releaseSingleInstanceLock(); } catch {}
    if (process.platform === "darwin" && this.runtimePaths.mode === "installed") {
      const appBundlePath = resolveMacAppBundlePath(process.execPath);
      if (appBundlePath) {
        const snap = this.runtime.getSnapshot();
        const copy = this.getTrayCopy(snap);
        const overlayText = String(copy?.desktop?.about?.cutoverMiniWindowTitle || "LocalMCP · Launching v{ver}...")
          .replace(/\{ver\}/g, this.runtime.appVersion || "");
        delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
        delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
        launchMacAppRelaunch({
          currentPid: process.pid,
          appBundlePath,
          relaunchArgs,
          overlayText,
          theme: this.isEffectiveDark() ? "dark" : "light",
        });
        app.exit(0);
        return;
      }
    }
    delete process.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete process.env.LOCAL_MCP_BUNDLED_APP_DIR;
    app.relaunch({ args: relaunchArgs });
    app.exit(0);
  }

  registerIpcHandlers() {
    ipcMain.handle("mcp-desktop:invoke", async (_event, action, payload = {}) => {
      switch (action) {
        case "getState":
          this.runtime.syncSettingsFromDiskIfChanged({ emit: false });
          this.syncAutoUpdateTimers({ runInitial: false });
          return this.runtime.getSnapshot();
        case "winMinimize":
          this.win?.minimize();
          return { ok: true };
        case "winToggleMaximize": {
          if (this.win?.isMaximized()) this.win.unmaximize();
          else this.win?.maximize();
          const maximized = Boolean(this.win?.isMaximized());
          this.emitWindowActivity({ maximized });
          return { ok: true, maximized };
        }
        case "winClose":
          this.win?.close();
          return { ok: true };
        case "startSession":
          return await this.runtime.startSession(payload);
        case "stopSession":
          this.closeCfAuthOverlay();
          return await this.runtime.stopSession();
        case "authorizeCloudflare":
          return await this.runtime.authorizeCloudflareLogin({ reset: Boolean(payload?.reset) });
        case "resolveCloudflareZone":
          return await this.runtime.resolveCloudflareZoneInfo({ force: Boolean(payload?.force) });
        case "suggestCfPrefix":
          return { prefix: this.runtime.suggestCloudflarePrefix() };
        case "cancelCloudflareAuth":
          this.closeCfAuthOverlay();
          return this.runtime.cancelCloudflareAuth();
        case "continueCloudflareAuth": {
          const cfUrl = String(this.runtime.cfAuthLoginUrl || "").trim();
          if (isSafeExternalUrl(cfUrl)) {
            await shell.openExternal(cfUrl);
            return { ok: true };
          }
          return { ok: false };
        }
        case "getTailscaleFunnelStatus":
          return this.runtime.getTailscaleFunnelStatus();
        case "installTailscaleFunnel":
          return await this.runtime.installTailscaleFunnelExtension(payload || {});
        case "removeTailscaleFunnel":
          return await this.runtime.removeTailscaleFunnelExtension(payload || {});
        case "recheckTailscaleFunnel":
          return this.runtime.recheckTailscaleFunnel();
        case "cancelTailscaleFunnelSetup":
          return await this.runtime.stopSession();
        case "copyConnectorUrl": {
          const full = this.runtime.getConnectorUrl({ masked: false });
          if (!full) throw new Error("当前尚未建立连接");
          if (!(await this.confirmSecretCopyIfNeeded())) {
            return { ok: false, canceled: true };
          }
          clipboard.writeText(full);
          return { ok: true };
        }
        case "copyText": {
          const text = String(payload?.text ?? "");
          const activeSecret = String(this.runtime.sessionSecret || "");
          if (
            activeSecret &&
            this.runtime.phase === "connected" &&
            this.runtime.settings.connectionMode !== "local" &&
            (text.includes(activeSecret) || text.includes(encodeURIComponent(activeSecret)))
          ) {
            if (!(await this.confirmSecretCopyIfNeeded())) {
              return { ok: false, canceled: true };
            }
          }
          clipboard.writeText(text);
          return { ok: true };
        }
        case "updatePermission":
          return await this.runtime.updatePermission(payload.key, Boolean(payload.enabled));
        case "updatePermissionsBatch":
          return await this.runtime.updatePermissionsBatch(payload.permissions || {});
        case "pickDirectory": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择授权访问的目录",
            properties: ["openDirectory"],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, path: null };
          return { canceled: false, path: res.filePaths[0] };
        }
        case "setWorkspaceRoots":
          return await this.runtime.setWorkspaceRoots(payload.roots);
        case "updateAllowedRoots":
          return await this.runtime.updateAllowedRoots(payload.roots);
        case "setAutoScanDrives":
          return await this.runtime.setAutoScanDrives(Boolean(payload.enabled));
        case "rescanDrives":
          return await this.runtime.rescanDrives();
        case "getDeviceIcon":
          return getDeviceIconState();
        case "setDeviceIconPreset":
          return setDeviceIconPreset(payload?.presetId, { nativeImage });
        case "pickCustomDeviceIcon": {
          const picked = await dialog.showOpenDialog(this.win, {
            title: "选择设备图标（自动居中裁切并压缩）",
            properties: ["openFile"],
            filters: [
              { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "ico"] },
            ],
          });
          if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true };
          return {
            canceled: false,
            icon: importCustomDeviceIcon(picked.filePaths[0], { nativeImage }),
          };
        }
        case "updateDesktopSettings": {
          const updated = this.runtime.saveSettings(payload);
          await this.runtime.waitForPendingReload();
          if (
            payload.autoUpdate !== undefined ||
            payload.updatePolicy !== undefined ||
            payload.policy !== undefined
          ) {
            this.syncAutoUpdateTimers({ runInitial: false });
          }
          if (payload.launchAtStartup !== undefined || payload.silentStartup !== undefined) {
            this.applyAutoLaunchSetting(updated.launchAtStartup, updated.silentStartup);
          }
          this.syncWindowOverlayTheme();
          this.runtime.emitState();
          return this.runtime.getSnapshot();
        }
        case "getGuide":
          return {
            content: this.runtime.readGuideContent(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        case "saveGuide": {
          const saved = this.runtime.saveGuideContent(payload.content);
          return {
            ...saved,
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "setGuideSource": {
          const mode = ["auto", "file", "none"].includes(String(payload?.mode || "").trim().toLowerCase())
            ? String(payload.mode).trim().toLowerCase()
            : "auto";
          const filePath = mode === "file" ? String(payload?.filePath || "").trim() : "";
          this.runtime.saveSettings({ guideSourceMode: mode, guideSourceFile: filePath });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return {
            ok: true,
            state: this.runtime.getSnapshot(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "pickGuideSourceFile": {
          const picked = await dialog.showOpenDialog(this.win, {
            title: "Select Instruction File (.md)",
            properties: ["openFile"],
            filters: [
              { name: "Markdown", extensions: ["md", "txt"] },
              { name: "All Files", extensions: ["*"] },
            ],
          });
          if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true };
          const filePath = picked.filePaths[0];
          this.runtime.saveSettings({ guideSourceMode: "file", guideSourceFile: filePath });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return {
            canceled: false,
            filePath,
            state: this.runtime.getSnapshot(),
            preview: await this.runtime.buildInstructionPreview(),
          };
        }
        case "previewGuide":
          return await this.runtime.buildInstructionPreview(payload?.content);
        case "setAutoInjectMesh":
          return await this.runtime.setAutoInjectMesh(Boolean(payload?.enabled));
        case "toggleSkillPack":
          return await this.runtime.setSkillPackEnabled(payload?.id, Boolean(payload?.enabled));
        case "setSessionEngineEnabled":
          return await this.runtime.setSessionEngineEnabled(payload?.engine, Boolean(payload?.enabled));
        case "setSkillExposed":
          return await this.runtime.setSkillExposed(payload?.name, Boolean(payload?.exposed));
        case "setSkillsExposedBatch":
          return await this.runtime.setSkillsExposedBatch(payload?.names, Boolean(payload?.exposed));
        case "setSkillPinned":
          return await this.runtime.setSkillPinned(payload?.name, Boolean(payload?.pinned));
        case "getDiagnosticReport":
          return this.buildRecoveryContext(payload?.error || "");
        case "repairViaUpdate": {
          const info = await this.runtime.checkForUpdates({ silent: false });
          if (!info?.hasUpdate && !payload?.force) {
            return { ok: true, upToDate: true, currentVersion: info?.currentVersion || this.runtime.appVersion };
          }
          const prep = await this.runtime.downloadAndPrepareUpdate();
          if (prep?.cancelled) {
            return { ok: false, cancelled: true };
          }
          return await this.launchPreparedFullUpdate({ prep, forceSilent: false });
        }
        case "openDataDir":
          await shell.openPath(this.runtimePaths.dataDir);
          return { ok: true };
        case "reloadMainWindow":
          if (this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return { ok: true };
        case "restartApp": {
          const wasConnected = this.runtime.phase === "connected";
          const baseArgs = process.argv
            .slice(1)
            .filter(
              (a) =>
                a !== "--silent" &&
                a !== "--reconnect-once" &&
                a !== "--hot-relaunch" &&
                a !== "--show-window" &&
                !String(a).startsWith("-psn_")
            );
          const relaunchArgs = [...baseArgs, "--hot-relaunch", "--show-window"];
          if (wasConnected) {
            relaunchArgs.push("--reconnect-once");
            writeReconnectMarker(this.runtimePaths.dataDir);
          }
          setTimeout(() => {
            void this.performAppRelaunch({ relaunchArgs });
          }, 80);
          return { ok: true, restarting: true };
        }
        case "resetSettingsToDefaults": {
          const snap = this.runtime.resetSettingsToDefaults();
          if (payload?.reload && this.win && !this.win.isDestroyed()) {
            void this.win.loadFile(this.resolveRendererIndex());
          }
          return snap;
        }
        case "cleanCachesAndInjections": {
          const res = await this.runtime.cleanCachesAndInjections();
          try {
            await session?.defaultSession?.clearCache?.();
          } catch {}
          return res;
        }
        case "factoryReset": {
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const snap = await this.runtime.factoryReset({
            clearGuide: Boolean(payload?.clearGuide),
          });
          this.syncWindowOverlayTheme();
          return snap;
        }
        case "uninstallApp": {
          const purgeAllData = Boolean(payload?.purgeAllData);
          if (this.runtimePaths.mode === "dev") {
            throw new Error("当前运行在源码开发目录，不支持应用内卸载，请手动清理开发目录。");
          }
          this.closeCfAuthOverlay();
          this.applyAutoLaunchSetting(false, false);
          const prep = await this.runtime.prepareUninstall({ purgeAllData });
          if (process.platform === "win32") {
            launchWindowsUninstallScript({
              currentPid: process.pid,
              installDir: EXE_DIR,
              dataDir: this.runtimePaths.dataDir,
              mode: this.runtimePaths.mode,
              purgeAllData,
            });
          } else if (process.platform === "darwin") {
            const appBundlePath = resolveMacAppBundlePath(process.execPath);
            if (!appBundlePath) {
              throw new Error("未能定位当前 macOS 应用包路径，请手动将应用移入废纸篓。");
            }
            launchMacUninstallScript({
              currentPid: process.pid,
              appBundlePath,
              dataDir: this.runtimePaths.dataDir,
              purgeAllData,
            });
          } else {
            throw new Error("当前平台暂不支持应用内自动卸载，请手动移除程序目录。");
          }
          setTimeout(() => {
            this.quitting = true;
            app.quit();
          }, 300);
          return { ok: true, launched: true, ...prep };
        }
        case "setPrimarySkillDir": {
          const { invalidateDiscoveryCache } = await this.runtime.importAppModule("src", "core", "context-discovery.js");
          const { cleanupOwnedMeshEverywhere, meshInstalled } = await this.runtime.importAppModule("src", "core", "mesh.js");
          const { uninstallSkillPack } = await this.runtime.importAppModule("src", "core", "skill-packs.js");
          const oldPrimary = this.runtime.settings.primarySkillDir;
          let dir = "";
          if (payload?.dir) {
            dir = String(payload.dir).trim();
          } else if (!payload.reset) {
            const result = await dialog.showOpenDialog(this.win, { properties: ["openDirectory"] });
            if (result.canceled) return { canceled: true };
            dir = result.filePaths[0];
          }
          const homedir = require("node:os").homedir();
          const prevResolved = path.resolve(oldPrimary || path.join(homedir, ".agents", "skills"));
          const nextResolved = path.resolve(dir || path.join(homedir, ".agents", "skills"));
          if (prevResolved !== nextResolved) {
            if (this.runtime.settings.autoInjectMesh !== false) {
              cleanupOwnedMeshEverywhere(this.runtime.settings.meshDir || oldPrimary, homedir);
            }
            for (const packId of this.runtime.settings.enabledSkillPacks || []) {
              try {
                uninstallSkillPack(packId, { primarySkillDir: oldPrimary, homedir });
              } catch {}
            }
          }
          const meshDir =
            this.runtime.settings.autoInjectMesh !== false
              ? nextResolved
              : this.runtime.settings.meshDir || (meshInstalled(oldPrimary) ? prevResolved : "");
          this.runtime.saveSettings({ primarySkillDir: dir, meshDir });
          invalidateDiscoveryCache();
          await this.runtime.discoverLocalTools({ autoSync: true });
          await this.runtime.notifyActiveBackendReload();
          this.runtime.emitState();
          return { canceled: false };
        }
        case "openAuditFile": {
          const file = path.join(this.runtime.auditDir, "actions.jsonl");
          fs.mkdirSync(this.runtime.auditDir, { recursive: true });
          fs.closeSync(fs.openSync(file, "a"));
          const error = await shell.openPath(file);
          if (error) throw Error(error);
          return;
        }
        case "discoverLocalTools":
          return this.runtime.discoverLocalTools();
        case "getAgentQuotas":
          return await this.runtime.getAgentQuotas({
            forceRefresh: Boolean(payload?.forceRefresh || payload?.refresh),
          });
        case "importFrpConfigFile": {
          const res = await dialog.showOpenDialog(this.win, {
            title: "选择 frpc 配置文件",
            properties: ["openFile"],
            filters: [
              { name: "FRP 配置文件", extensions: ["toml", "ini", "conf", "txt"] },
              { name: "所有文件", extensions: ["*"] },
            ],
          });
          if (res.canceled || !res.filePaths?.[0]) return { canceled: true, found: false };
          return this.runtime.importFrpConfigFromFile(res.filePaths[0]);
        }
        case "testFrpConnection":
          return await this.runtime.testFrpConnection(payload || {});
        case "respondCommunityPrompt":
          return this.runtime.respondCommunityPrompt(payload?.action);
        case "checkUpdates":
          return await this.runtime.checkForUpdates({
            silent: Boolean(payload?.silent),
            force: Boolean(payload?.force),
          });
        case "cancelUpdateDownload": {
          const res = this.runtime.cancelUpdateDownload();
          return { ...res, snapshot: this.runtime.getSnapshot() };
        }
        case "installUpdate": {
          const prep = await this.runtime.downloadAndPrepareUpdate({
            force: Boolean(payload?.force),
            forceFull: Boolean(payload?.forceFull),
          });
          if (prep?.cancelled) {
            return { ok: false, cancelled: true };
          }
          const { activeTaskCount } = countActiveAgentTasks({ dataDir: this.runtimePaths.dataDir });
          if (activeTaskCount > 0 && !payload?.force && !payload?.confirmed) {
            return {
              ok: false,
              deferred: true,
              reason: "active_agent_tasks_running",
              activeTaskCount,
              state: "ready_to_restart",
            };
          }
          const wasVisible = Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
          return await this.launchPreparedFullUpdate({ prep, forceSilent: !wasVisible });
        }
        case "openExternalUrl": {
          const rawUrl = String(payload?.url || "").trim();
          if (!isSafeExternalUrl(rawUrl)) {
            throw new Error("仅允许打开无内嵌凭据的 HTTPS 或本机回环链接");
          }
          await shell.openExternal(rawUrl);
          return { ok: true };
        }
        case "getLogs": {
          const src = payload.source || "audit";
          const lim = payload.limit || 300;
          if (typeof this.runtime.readLogsPage === "function") {
            return this.runtime.readLogsPage(src, lim);
          }
          const records = typeof this.runtime.readLogs === "function" ? this.runtime.readLogs(src, lim) : [];
          const list = Array.isArray(records) ? records : [];
          return { records: list, totalCount: list.length, truncated: false, omittedCount: 0 };
        }
        case "clearLogs":
          return await this.runtime.clearLog(payload.source || "audit");
        case "openPath": {
          const rawTarget =
            payload.which === "logs"
              ? this.runtime.logDir
              : payload.which === "audit"
              ? this.runtime.auditDir
              : payload.path || this.runtimePaths.dataDir;
          const targetStr = String(rawTarget || "").trim();
          if (!targetStr) return { ok: false };
          const expanded =
            targetStr === "~"
              ? os.homedir()
              : /^~[\\/]/.test(targetStr)
              ? path.join(os.homedir(), targetStr.slice(2))
              : targetStr;
          const resolved = path.resolve(expanded);
          if (payload?.reveal) {
            shell.showItemInFolder(resolved);
            return { ok: true };
          }
          let st = null;
          try {
            st = fs.statSync(resolved);
          } catch {
            return { ok: false };
          }
          if (st.isDirectory()) {
            await shell.openPath(resolved);
          } else if (st.isFile() && /\.(md|txt|json|log|jsonl)$/i.test(resolved)) {
            await shell.openPath(resolved);
          } else {
            shell.showItemInFolder(resolved);
          }
          return { ok: true };
        }
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    });
  }
}

if (gotSingleInstanceLock) {
  let desktopApp = null;

  app.on("window-all-closed", (event) => {
    event.preventDefault();
  });

  app.on("second-instance", (_event, argv, _cwd, additionalData) => {
    if (additionalData?.multiInstanceIntent) return;
    if (Array.isArray(argv) && (argv.includes("--new-instance") || argv.includes("--multi-instance") || argv.includes("--ctrl-multi"))) {
      return;
    }
    desktopApp?.showMainWindow();
  });

  app.on("activate", () => {
    desktopApp?.showMainWindow();
  });

  app.whenReady().then(async () => {
    desktopApp = new McpDesktopApplication();
    await desktopApp.bootstrap();
  });

  app.on("before-quit", (event) => {
    if (desktopApp && !desktopApp.disposedDone) {
      event.preventDefault();
      desktopApp.quitting = true;
      desktopApp.disposedDone = true;
      if (!IS_SMOKE_TEST && desktopApp.bootHealthyEligible && !desktopApp.bootHealthyMarked && !desktopApp.quittingFromFatal) {
        desktopApp.bootHealthyMarked = true;
        markBootHealthy(desktopApp.runtimePaths.dataDir, desktopApp.runtime.appVersion);
      }
      desktopApp.cancelTrayMemoryReclaim?.();
      desktopApp.cleanupPowerMonitorEvents?.();
      clearTimeout(desktopApp.gpuHealthyTimer);
      clearTimeout(desktopApp.winDragEndTimer);
      clearTimeout(desktopApp.winTopPulseTimer);
      desktopApp.closeCfAuthOverlay?.();
      desktopApp.rendererWatcher?.close?.();
      void desktopApp.runtime.dispose().finally(() => {
        if (HAS_INSTANCE_SLOT_LOCK && FIXED_DATA_DIR_OVERRIDE) {
          releaseInstanceLockFile({ dataDir: FIXED_DATA_DIR_OVERRIDE });
        }
        app.exit(0);
      });
    }
  });
}
