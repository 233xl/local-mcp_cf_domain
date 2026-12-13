import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const hotUpdater = require("../desktop/hot-updater.cjs");

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    platform: process.platform,
    appDir: "",
    exe: "",
    msi: "",
    portableZip: "",
    testMsiUpgrade: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--platform") opts.platform = String(argv[++i] || "").trim();
    else if (a === "--app-dir") opts.appDir = path.resolve(argv[++i]);
    else if (a === "--exe") opts.exe = path.resolve(argv[++i]);
    else if (a === "--msi") opts.msi = path.resolve(argv[++i]);
    else if (a === "--portable-zip") opts.portableZip = path.resolve(argv[++i]);
    else if (a === "--test-msi-upgrade") opts.testMsiUpgrade = true;
  }
  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export function verifyRendererDistIntegrity(appDir, label = "appDir") {
  const distDir = path.join(appDir, "desktop", "renderer-dist");
  const indexHtmlPath = path.join(distDir, "index.html");
  const assetsDir = path.join(distDir, "assets");
  assert.ok(fs.existsSync(indexHtmlPath), `[${label}] Missing renderer index.html: ${indexHtmlPath}`);
  assert.ok(fs.existsSync(assetsDir), `[${label}] Missing renderer assets dir: ${assetsDir}`);

  const assetFiles = fs.readdirSync(assetsDir);
  const indexJsFiles = assetFiles.filter((f) => /^index-[A-Za-z0-9_-]+\.js$/.test(f));
  const indexCssFiles = assetFiles.filter((f) => /^index-[A-Za-z0-9_-]+\.css$/.test(f));
  assert.equal(
    indexJsFiles.length,
    1,
    `[${label}] Expected exactly 1 index-*.js in renderer-dist/assets, found ${indexJsFiles.length}: ${indexJsFiles.join(", ")}`
  );
  assert.equal(
    indexCssFiles.length,
    1,
    `[${label}] Expected exactly 1 index-*.css in renderer-dist/assets, found ${indexCssFiles.length}: ${indexCssFiles.join(", ")}`
  );

  const html = fs.readFileSync(indexHtmlPath, "utf8");
  const refs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"?#]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 2, `[${label}] index.html has unexpectedly few ./assets/ references (${refs.length})`);
  for (const relAsset of refs) {
    const full = path.join(assetsDir, relAsset);
    assert.ok(fs.existsSync(full), `[${label}] index.html references missing asset: ${relAsset}`);
    assert.ok(fs.statSync(full).size > 0, `[${label}] index.html references empty asset: ${relAsset}`);
  }
  assert.ok(
    refs.includes(indexJsFiles[0]),
    `[${label}] index.html (${refs.join(", ")}) does not point to sole bundle ${indexJsFiles[0]}`
  );
  console.log(`[verify-e2e] OK renderer-dist integrity (${label}): ${indexJsFiles[0]}, ${indexCssFiles[0]}`);
}

export async function verifyPackagedServerBoot({ exePath, appDir, expectedVersion, label = "packaged" }) {
  assert.ok(fs.existsSync(exePath), `[${label}] Missing executable: ${exePath}`);
  const serverEntry = path.join(appDir, "src", "server.js");
  assert.ok(fs.existsSync(serverEntry), `[${label}] Missing server.js: ${serverEntry}`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-boot-"));
  const port = await getFreePort();
  let stderrBuf = "";
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    PORT: String(port),
    HOST: "127.0.0.1",
    CONNECTION_MODE: "local",
    SECRET_KEY: "12345678-1234-4234-8234-1234567890ab",
    LOCAL_CONTROL_ROOTS: tmpRoot,
    ALLOW_WRITES: "0",
    ALLOW_SHELL: "0",
    ALLOW_AGENTS: "0",
  };
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;

  const child = spawn(exePath, [serverEntry], {
    cwd: tmpRoot,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stderr?.on("data", (chunk) => {
    stderrBuf += String(chunk);
  });

  try {
    const deadline = Date.now() + 12000;
    let health = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`[${label}] Server exited early (code=${child.exitCode}):\n${stderrBuf}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          health = await res.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(health && health.ok === true, `[${label}] /health did not become ready within 12s.\n${stderrBuf}`);
    assert.equal(
      health.version,
      expectedVersion,
      `[${label}] /health version mismatch: expected ${expectedVersion}, got ${health.version}`
    );
    console.log(`[verify-e2e] OK ${label} server boot via ${path.basename(exePath)} -> /health v${health.version}`);
  } finally {
    try {
      child.kill("SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

export async function verifyPackagedDesktopSmoke({ exePath, label = "packaged-desktop" }) {
  assert.ok(fs.existsSync(exePath), `[${label}] Missing desktop executable: ${exePath}`);
  const tmpSmokeDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-desktop-smoke-"));
  const childEnv = {
    ...process.env,
    LOCAL_MCP_SMOKE_DATA_DIR: tmpSmokeDir,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
  delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;

  let stdoutBuf = "";
  let stderrBuf = "";
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(exePath, ["--smoke-test"], {
        cwd: path.dirname(exePath),
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        reject(new Error(`[${label}] Desktop --smoke-test timed out after 25s.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`));
      }, 25000);
      child.stdout?.on("data", (chunk) => {
        stdoutBuf += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderrBuf += String(chunk);
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });
    assert.equal(
      exitCode,
      0,
      `[${label}] Desktop --smoke-test exited with code ${exitCode}.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`
    );
    const match = stdoutBuf.match(/MCP_DESKTOP_SMOKE_OK:(\{[^\r\n]+\})/);
    assert.ok(match, `[${label}] Missing MCP_DESKTOP_SMOKE_OK marker.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`);
    const payload = JSON.parse(match[1]);
    assert.equal(payload.hasTray, true, `[${label}] Expected desktop smoke hasTray=true`);
    assert.equal(payload.hasWindow, true, `[${label}] Expected desktop smoke hasWindow=true`);
    assert.equal(payload.hasBundledCloudflared, true, `[${label}] Expected bundled cloudflared in packaged desktop smoke`);
    console.log(`[verify-e2e] OK ${label} real Electron --smoke-test (${path.basename(exePath)})`);
  } finally {
    try {
      fs.rmSync(tmpSmokeDir, { recursive: true, force: true });
    } catch {}
  }
}

async function terminateProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise((resolve) => {
    child.once("close", () => resolve());
    setTimeout(resolve, 4000);
  });
  try {
    if (process.platform === "win32" && child.pid) {
      try {
        execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5000,
        });
      } catch {}
    } else if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }
  } catch {}
  await closed;
}

async function waitForJsonCondition(filePath, predicate, { timeoutMs = 20000, child = null, label = "state" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastRaw = "";
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`[${label}] Process exited early with code ${child.exitCode} while waiting for ${filePath}`);
    }
    if (fs.existsSync(filePath)) {
      try {
        lastRaw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(lastRaw);
        if (predicate(parsed)) {
          return parsed;
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`[${label}] Timed out waiting for ${filePath}; last=${lastRaw || "<missing>"}`);
}

export async function verifyPackagedHotRelaunchBootLifecycle({
  exePath,
  prefixArgs = [],
  expectedVersion,
  label = "packaged-desktop",
}) {
  assert.ok(fs.existsSync(exePath), `[${label}] Missing desktop executable: ${exePath}`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-hotboot-"));
  const dataDirHealthy = path.join(tmpRoot, "data-healthy");
  const dataDirCrash = path.join(tmpRoot, "data-crash");
  const coordDir = path.join(tmpRoot, "coord");
  fs.mkdirSync(dataDirHealthy, { recursive: true });
  fs.mkdirSync(dataDirCrash, { recursive: true });
  fs.mkdirSync(coordDir, { recursive: true });

  const spawnIsolated = (args, extraEnv = {}) => {
    const childEnv = { ...process.env, ...extraEnv };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    delete childEnv.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete childEnv.LOCAL_MCP_BUNDLED_APP_DIR;
    delete childEnv.LOCAL_MCP_SMOKE_DATA_DIR;
    return spawn(exePath, [...prefixArgs, ...args], {
      cwd: path.dirname(exePath),
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  };

  try {
    // 1. Normal --hot-relaunch --silent via LOCAL_MCP_DATA_DIR transitions to healthy and never trips circuit
    const healthyPathA = hotUpdater.getBootHealthPath(dataDirHealthy);
    const procA = spawnIsolated(["--hot-relaunch", "--silent"], {
      LOCAL_MCP_DATA_DIR: dataDirHealthy,
      LOCAL_MCP_COORD_DIR: coordDir,
      LOCAL_MCP_BOOT_HEALTHY_MS: "700",
    });
    let stateA = null;
    try {
      stateA = await waitForJsonCondition(
        healthyPathA,
        (d) => d && d.healthy === true && d.consecutiveCrashes === 0 && d.circuitTripped === false,
        { timeoutMs: 25000, child: procA, label: `${label}:healthy-env` }
      );
    } finally {
      await terminateProcessTree(procA);
    }
    assert.equal(stateA.healthy, true);
    assert.equal(stateA.consecutiveCrashes, 0);
    assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDirHealthy, expectedVersion).blocked, false);

    // 2. Second normal --hot-relaunch --silent via --user-data-dir reuses isolated dir without false crash trip
    const envWithoutDataDir = { ...process.env };
    delete envWithoutDataDir.LOCAL_MCP_DATA_DIR;
    const procB = spawn(
      exePath,
      [...prefixArgs, "--hot-relaunch", "--silent", `--user-data-dir=${dataDirHealthy}`],
      {
        cwd: path.dirname(exePath),
        env: (() => {
          const e = {
            ...envWithoutDataDir,
            LOCAL_MCP_COORD_DIR: coordDir,
            LOCAL_MCP_BOOT_HEALTHY_MS: "700",
          };
          delete e.ELECTRON_RUN_AS_NODE;
          delete e.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
          delete e.LOCAL_MCP_BUNDLED_APP_DIR;
          delete e.LOCAL_MCP_SMOKE_DATA_DIR;
          return e;
        })(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }
    );
    let stateB = null;
    try {
      stateB = await waitForJsonCondition(
        healthyPathA,
        (d) => d && d.healthy === true && Number(d.healthyAt) > Number(stateA.healthyAt) && d.consecutiveCrashes === 0,
        { timeoutMs: 25000, child: procB, label: `${label}:healthy-cli-arg` }
      );
    } finally {
      await terminateProcessTree(procB);
    }
    assert.equal(stateB.consecutiveCrashes, 0);
    assert.equal(stateB.circuitTripped, false);
    assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDirHealthy, expectedVersion).blocked, false);

    // 3. Consecutive abnormal terminations before healthy boot count 0 -> 1 -> 2 -> 3 and trip circuit
    const crashHealthPath = hotUpdater.getBootHealthPath(dataDirCrash);
    const circuitPath = hotUpdater.getUpdateCircuitPath(dataDirCrash);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pCrash = spawnIsolated(["--hot-relaunch", "--silent"], {
        LOCAL_MCP_DATA_DIR: dataDirCrash,
        LOCAL_MCP_COORD_DIR: coordDir,
        LOCAL_MCP_BOOT_HEALTHY_MS: "60000",
      });
      try {
        const bootRec = await waitForJsonCondition(
          crashHealthPath,
          (d) =>
            d &&
            d.healthy === false &&
            d.isHotRelaunch === true &&
            d.consecutiveCrashes === attempt &&
            d.circuitTripped === false,
          { timeoutMs: 25000, child: pCrash, label: `${label}:crash-${attempt + 1}` }
        );
        assert.equal(bootRec.consecutiveCrashes, attempt);
      } finally {
        await terminateProcessTree(pCrash);
      }
    }
    assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDirCrash, expectedVersion).blocked, false);

    const pTrip = spawnIsolated(["--hot-relaunch", "--silent"], {
      LOCAL_MCP_DATA_DIR: dataDirCrash,
      LOCAL_MCP_COORD_DIR: coordDir,
      LOCAL_MCP_BOOT_HEALTHY_MS: "60000",
    });
    try {
      const trippedBoot = await waitForJsonCondition(
        crashHealthPath,
        (d) => d && d.healthy === false && d.consecutiveCrashes === 3 && d.circuitTripped === true,
        { timeoutMs: 25000, child: pTrip, label: `${label}:crash-trip` }
      );
      assert.equal(trippedBoot.consecutiveCrashes, 3);
      assert.equal(trippedBoot.circuitTripped, true);
      const trippedCircuit = await waitForJsonCondition(
        circuitPath,
        (c) => Boolean(c?.versions?.[expectedVersion]?.circuitOpen),
        { timeoutMs: 10000, child: pTrip, label: `${label}:circuit-file` }
      );
      assert.equal(trippedCircuit.versions[expectedVersion].circuitOpen, true);
      assert.equal(hotUpdater.isUpdateBlockedByCircuit(dataDirCrash, expectedVersion).circuitOpen, true);
    } finally {
      await terminateProcessTree(pTrip);
    }

    console.log(
      `[verify-e2e] OK ${label} real --hot-relaunch --silent boot-state healthy & 3-crash circuit (${path.basename(exePath)})`
    );
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
  }
}

export function verifyLegacyHotUpdateCleanupSafety(bundledAppDir) {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-clean-"));
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-target-"));
  try {
    const sentinel = path.join(targetDir, "keep-me.txt");
    fs.writeFileSync(sentinel, "intact", "utf8");
    const legacyVerDir = path.join(hotUpdater.getHotUpdatePaths(tmpDataDir).versionsDir, "v0.2.4");
    fs.mkdirSync(legacyVerDir, { recursive: true });
    const linkPath = path.join(legacyVerDir, "node_modules");
    fs.symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    const res = hotUpdater.cleanupLegacyHotUpdateArtifacts(tmpDataDir);
    assert.equal(res.cleaned, true);
    assert.equal(fs.existsSync(hotUpdater.getHotUpdatePaths(tmpDataDir).baseDir), false);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "intact");
    console.log(`[verify-e2e] OK legacy hot-update cleanup preserved target (${path.basename(bundledAppDir || "app")})`);
  } finally {
    try { fs.rmSync(tmpDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
  }
}

export async function verifyMacSilentSwapAndRollback() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-mac-swap-"));
  const appsDir = path.join(tmpDir, "Apps");
  const dataDir = path.join(tmpDir, "data");
  const stageParent = path.join(tmpDir, "staged");
  const oldApp = path.join(appsDir, "LocalMCP.app");
  const stagedGood = path.join(stageParent, "LocalMCP.app");
  const makeDummyApp = (dir, tag, smokeExit = 0) => {
    fs.mkdirSync(path.join(dir, "Contents", "MacOS"), { recursive: true });
    fs.mkdirSync(path.join(dir, "Contents", "Resources", "app", "desktop"), { recursive: true });
    const binPath = path.join(dir, "Contents", "MacOS", "LocalMCP");
    fs.writeFileSync(
      binPath,
      [
        "#!/bin/sh",
        smokeExit === 0
          ? `echo 'MCP_DESKTOP_SMOKE_OK:{"version":"${tag}","hasTray":true}'`
          : 'echo "CRASH" >&2',
        `exit ${smokeExit}`,
      ].join("\n") + "\n",
      { encoding: "utf8", mode: 0o755 }
    );
    fs.chmodSync(binPath, 0o755);
    fs.writeFileSync(path.join(dir, "Contents", "Resources", "app", "desktop", "main.cjs"), `// ${tag}\n`, "utf8");
  };

  try {
    for (const fn of [
      hotUpdater.buildMacSilentUpdateScript,
      hotUpdater.buildMacMoveFromDmgScript,
      hotUpdater.buildMacAppRelaunchScript,
      hotUpdater.buildMacUninstallScript,
    ]) {
      const s = fn();
      assert.doesNotMatch(s, /(?:^|[^=])(?:<\(|>\()/);
      execFileSync("/bin/sh", ["-n", "-s"], { input: s, encoding: "utf8" });
    }

    fs.mkdirSync(dataDir, { recursive: true });
    makeDummyApp(oldApp, "v-old", 0);
    makeDummyApp(stagedGood, "v-new", 0);

    const scriptPath = path.join(tmpDir, "swap-good.sh");
    fs.writeFileSync(scriptPath, hotUpdater.buildMacSilentUpdateScript() + "\n", { encoding: "utf8", mode: 0o700 });
    execFileSync("/bin/sh", [scriptPath], {
      env: {
        ...process.env,
        __MCP_UPD_PID: "9999999",
        __MCP_UPD_ZIP: path.join(tmpDir, "missing.zip"),
        __MCP_UPD_STAGED_APP: stagedGood,
        __MCP_UPD_APP: oldApp,
        __MCP_UPD_STAGE: path.join(tmpDir, "tmp-stage-1"),
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_DATA_DIR: dataDir,
        __MCP_UPD_SKIP_RELAUNCH: "1",
      },
      stdio: "pipe",
    });

    const swappedMarker = fs.readFileSync(path.join(oldApp, "Contents", "Resources", "app", "desktop", "main.cjs"), "utf8");
    assert.match(swappedMarker, /v-new/);
    const macLog = fs.readFileSync(path.join(dataDir, ".mcp-logs", "mac-updater.log"), "utf8");
    assert.match(macLog, /using_prestaged_app/);
    assert.match(macLog, /swap_ok/);

    // Verify LKG rollback when staged app fails smoke test under post-swap verification
    const badStaged = path.join(tmpDir, "staged-bad", "LocalMCP.app");
    makeDummyApp(badStaged, "v-broken", 1);
    const failScriptPath = path.join(tmpDir, "swap-bad.sh");
    fs.writeFileSync(failScriptPath, hotUpdater.buildMacSilentUpdateScript() + "\n", { encoding: "utf8", mode: 0o700 });
    execFileSync("/bin/sh", [failScriptPath], {
      env: {
        ...process.env,
        __MCP_UPD_PID: "9999999",
        __MCP_UPD_ZIP: path.join(tmpDir, "missing.zip"),
        __MCP_UPD_STAGED_APP: badStaged,
        __MCP_UPD_APP: oldApp,
        __MCP_UPD_STAGE: path.join(tmpDir, "tmp-stage-2"),
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_DATA_DIR: dataDir,
        __MCP_UPD_SKIP_RELAUNCH: "1",
        __MCP_UPD_POST_SWAP_SMOKE: "1",
      },
      stdio: "pipe",
    });
    const rolledBackMarker = fs.readFileSync(path.join(oldApp, "Contents", "Resources", "app", "desktop", "main.cjs"), "utf8");
    assert.match(rolledBackMarker, /v-new/, "LKG previous working bundle must be restored on failed swap");
    const circuit = JSON.parse(fs.readFileSync(path.join(dataDir, ".mcp-artifacts", "update-circuit.json"), "utf8"));
    assert.equal(circuit.versions["9.9.9"].failedAttempts, 1);
    console.log("[verify-e2e] OK macOS POSIX pre-staged swap, mac-updater.log, and LKG rollback");
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function verifyWindowsDetachedSurvival() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-wscript-"));
  const psPath = path.join(tmpDir, "survive-test.ps1");
  const vbsPath = `${psPath}.vbs`;
  const markerPath = path.join(tmpDir, "survived.txt");
  const launcherPath = path.join(tmpDir, "parent-exit.cjs");

  try {
    const psBody = [
      "Start-Sleep -Milliseconds 700",
      "Set-Content -LiteralPath $env:__SURVIVE_MARKER -Value 'SURVIVED_OK' -Encoding UTF8",
      "if ($env:__MCP_UPD_VBS) { Remove-Item -LiteralPath $env:__MCP_UPD_VBS -Force -ErrorAction SilentlyContinue }",
      "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
    ].join("\r\n");
    fs.writeFileSync(psPath, "\uFEFF" + psBody + "\r\n", "utf8");

    const hotUpdaterPath = path.join(ROOT_DIR, "desktop", "hot-updater.cjs");
    fs.writeFileSync(
      launcherPath,
      [
        `const { spawnDetachedWindowsPsScript } = require(${JSON.stringify(hotUpdaterPath)});`,
        `spawnDetachedWindowsPsScript({ scriptPath: ${JSON.stringify(psPath)}, env: { ...process.env, __SURVIVE_MARKER: ${JSON.stringify(markerPath)} } });`,
        "setTimeout(() => process.exit(0), 150);",
      ].join("\n"),
      "utf8"
    );

    execFileSync(process.execPath, [launcherPath], { timeout: 5000, windowsHide: true });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !fs.existsSync(markerPath)) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(fs.existsSync(markerPath), "Detached Windows PowerShell script did not survive parent process exit!");
    assert.equal(fs.readFileSync(markerPath, "utf8").trim(), "SURVIVED_OK");

    for (let i = 0; i < 15 && (fs.existsSync(psPath) || fs.existsSync(vbsPath)); i += 1) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(fs.existsSync(vbsPath), false, "Temporary .vbs launcher should self-delete");
    console.log("[verify-e2e] OK Windows wscript detached PowerShell survived parent exit & cleaned up");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

export async function verifyWindowsUpdaterRelaunchStub() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-ps51-relaunch-"));
  const ps51 = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

  try {
    const stubExe = path.join(tmpDir, "LocalMCP.exe");
    const setupStubExe = path.join(tmpDir, "setup-stub.exe");
    const outFile = path.join(tmpDir, "relaunch-out.txt");
    const csStub = [
      "using System;",
      "using System.IO;",
      "using System.Text;",
      "public static class Program {",
      "  [STAThread]",
      "  public static int Main(string[] args) {",
      "    foreach (var a in args) {",
      "      if (a == \"--smoke-test\") { Console.WriteLine(\"MCP_DESKTOP_SMOKE_OK:{\\\"stub\\\":true}\"); return 0; }",
      "    }",
      "    var f = Environment.GetEnvironmentVariable(\"__MCP_TEST_STUB_OUT\");",
      "    if (!string.IsNullOrEmpty(f)) {",
      "      var lines = new string[args.Length + 1];",
      "      lines[0] = System.Diagnostics.Process.GetCurrentProcess().Id.ToString();",
      "      for (int i = 0; i < args.Length; i++) lines[i + 1] = args[i];",
      "      File.WriteAllLines(f, lines, new UTF8Encoding(false));",
      "    }",
      "    return 0;",
      "  }",
      "}",
    ].join("\r\n");
    const compileStub = (code, outPath) => {
      const b64 = Buffer.from(code, "utf8").toString("base64");
      execFileSync(
        ps51,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `$c=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'));Add-Type -TypeDefinition $c -OutputAssembly '${outPath.replace(/'/g, "''")}' -OutputType WindowsApplication`,
        ],
        { windowsHide: true, timeout: 30000 }
      );
    };
    compileStub(csStub, stubExe);
    compileStub("using System; public static class S { public static int Main() { return 0; } }", setupStubExe);
    const stubBytes = fs.readFileSync(stubExe);

    const cleanEnv = (extra) => {
      const e = { ...process.env, ...extra };
      delete e.__MCP_UPD_SKIP_RELAUNCH;
      delete e.__MCP_UPD_VBS;
      delete e.ELECTRON_RUN_AS_NODE;
      return e;
    };
    const readOut = async (f) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (fs.existsSync(f)) {
          const raw = fs.readFileSync(f, "utf8").trim();
          if (raw) {
            const ls = raw.split(/\r?\n/);
            return { pid: Number(ls[0]), args: ls.slice(1) };
          }
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error(`Timed out waiting for relaunch output ${f}`);
    };

    const targetArgs = ["--hot-relaunch", "--show-window", "--reconnect-once"];

    // 1. buildWindowsSilentUpdateScript (no skip)
    const sApp = path.join(tmpDir, "SApp", "Programs", "LocalMCP");
    const sData = path.join(tmpDir, "SData");
    fs.mkdirSync(sApp, { recursive: true });
    fs.mkdirSync(sData, { recursive: true });
    fs.writeFileSync(path.join(sApp, "LocalMCP.exe"), stubBytes);
    const sScript = path.join(tmpDir, "s.ps1");
    fs.writeFileSync(sScript, "\uFEFF" + hotUpdater.buildWindowsSilentUpdateScript() + "\r\n", "utf8");
    execFileSync(ps51, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", sScript], {
      windowsHide: true,
      timeout: 30000,
      env: cleanEnv({
        LOCALAPPDATA: path.join(tmpDir, "SApp"),
        __MCP_UPD_PID: "0",
        __MCP_UPD_INSTALLER: setupStubExe,
        __MCP_UPD_TARGET_EXE: path.join(sApp, "LocalMCP.exe"),
        __MCP_UPD_DATA_DIR: sData,
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_ARGS_JSON: JSON.stringify(targetArgs),
        __MCP_TEST_STUB_OUT: outFile,
      }),
    });
    const rSilent = await readOut(outFile);
    assert.deepEqual(rSilent.args, targetArgs);
    assert.match(fs.readFileSync(path.join(sData, ".mcp-logs", "win-updater.log"), "utf8"), new RegExp(`\\[relaunch\\] launched pid=${rSilent.pid}\\b`));
    fs.rmSync(outFile, { force: true });

    // 2. buildWindowsFastSwapScript (no skip)
    const fParent = path.join(tmpDir, "FApp", "Programs");
    const fLive = path.join(fParent, "LocalMCP");
    const fStage = path.join(fParent, ".LocalMCP-stage-1");
    const fData = path.join(tmpDir, "FData");
    fs.mkdirSync(path.join(fLive, "resources", "app", "desktop"), { recursive: true });
    fs.writeFileSync(path.join(fLive, "LocalMCP.exe"), stubBytes);
    fs.writeFileSync(path.join(fLive, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    fs.writeFileSync(path.join(fLive, "resources", "app", "desktop", "main.cjs"), "// old");
    fs.mkdirSync(path.join(fStage, "resources", "app", "desktop"), { recursive: true });
    fs.writeFileSync(path.join(fStage, "LocalMCP.exe"), stubBytes);
    fs.writeFileSync(path.join(fStage, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.9" }));
    fs.writeFileSync(path.join(fStage, "resources", "app", "desktop", "main.cjs"), "// new");
    const fScript = path.join(tmpDir, "f.ps1");
    fs.writeFileSync(fScript, "\uFEFF" + hotUpdater.buildWindowsFastSwapScript() + "\r\n", "utf8");
    execFileSync(ps51, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fScript], {
      windowsHide: true,
      timeout: 30000,
      env: cleanEnv({
        LOCALAPPDATA: path.join(tmpDir, "FApp"),
        __MCP_UPD_PID: "0",
        __MCP_UPD_SWAP_MODE: "installed_zip",
        __MCP_UPD_STAGED_DIR: fStage,
        __MCP_UPD_INSTALL_DIR: fLive,
        __MCP_UPD_DATA_DIR: fData,
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_SILENT: "1",
        __MCP_UPD_SKIP_SHELL_INTEGRATION: "1",
        __MCP_UPD_ARGS_JSON: JSON.stringify(targetArgs),
        __MCP_TEST_STUB_OUT: outFile,
      }),
    });
    const rFast = await readOut(outFile);
    assert.deepEqual(rFast.args, targetArgs);
    assert.match(fs.readFileSync(path.join(fData, ".mcp-logs", "win-updater.log"), "utf8"), new RegExp(`\\[fast-swap\\]\\[relaunch\\] launched pid=${rFast.pid}\\b`));
    fs.rmSync(outFile, { force: true });

    // 3. buildWindowsPortableUpdateScript (no skip)
    const pDir = path.join(tmpDir, "PApp");
    fs.mkdirSync(path.join(pDir, "resources", "app", "desktop"), { recursive: true });
    fs.mkdirSync(path.join(pDir, "data"), { recursive: true });
    fs.writeFileSync(path.join(pDir, "portable.flag"), "portable=1\n");
    fs.writeFileSync(path.join(pDir, "LocalMCP.exe"), stubBytes);
    fs.writeFileSync(path.join(pDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    const pStage = path.join(tmpDir, "p-stage");
    fs.mkdirSync(path.join(pStage, "resources", "app", "desktop"), { recursive: true });
    fs.writeFileSync(path.join(pStage, "LocalMCP.exe"), stubBytes);
    fs.writeFileSync(path.join(pStage, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.9" }));
    fs.writeFileSync(path.join(pStage, "resources", "app", "desktop", "main.cjs"), "// port");
    const pZip = path.join(tmpDir, "p.zip");
    execFileSync(
      ps51,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `Compress-Archive -Path '${pStage.replace(/'/g, "''")}\\*' -DestinationPath '${pZip.replace(/'/g, "''")}' -Force`],
      { windowsHide: true, timeout: 30000 }
    );
    const pScript = path.join(tmpDir, "p.ps1");
    fs.writeFileSync(pScript, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");
    execFileSync(ps51, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", pScript], {
      windowsHide: true,
      timeout: 30000,
      env: cleanEnv({
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: pZip,
        __MCP_UPD_INSTALL_DIR: pDir,
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_ARGS_JSON: JSON.stringify(targetArgs),
        __MCP_TEST_STUB_OUT: outFile,
      }),
    });
    const rPort = await readOut(outFile);
    assert.deepEqual(rPort.args, targetArgs);
    assert.match(fs.readFileSync(path.join(pDir, "data", ".mcp-logs", "win-updater.log"), "utf8"), new RegExp(`\\[portable\\]\\[relaunch\\] launched pid=${rPort.pid}\\b`));
    console.log("[verify-e2e] OK all 3 Windows updater scripts passed PS 5.1 multi-arg relaunch without skip");
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

export function verifyWindowsPortableUpdate(zipPath, expectedVersion) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-e2e-portable-"));
  const installDir = path.join(tmpDir, "LocalMCP Portable");
  const appDir = path.join(installDir, "resources", "app");
  const dataDir = path.join(installDir, "data");
  const sentinel = path.join(dataDir, "user-settings.txt");
  const staleFile = path.join(installDir, "old-app-file.txt");
  const flag = path.join(installDir, "portable.flag");
  const scriptPath = path.join(tmpDir, "portable-updater.ps1");
  const workingZip = path.join(dataDir, path.basename(zipPath));

  try {
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(appDir, "package.json"), '{"version":"0.0.0"}');
    fs.writeFileSync(path.join(installDir, "LocalMCP.exe"), "old executable");
    fs.writeFileSync(flag, "portable=1\n");
    fs.writeFileSync(sentinel, "keep portable user data");
    fs.writeFileSync(staleFile, "remove old app files");
    // The updater removes its input archive after applying it.
    fs.copyFileSync(zipPath, workingZip);
    fs.writeFileSync(scriptPath, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");

    const env = {
      ...process.env,
      __MCP_UPD_PID: "0",
      __MCP_UPD_ZIP: workingZip,
      __MCP_UPD_INSTALL_DIR: installDir,
      __MCP_UPD_VERSION: expectedVersion,
      __MCP_UPD_ARGS_JSON: "[]",
      __MCP_UPD_SKIP_RELAUNCH: "1",
    };
    delete env.__MCP_UPD_VBS;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete env.LOCAL_MCP_BUNDLED_APP_DIR;
    execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { env, timeout: 120000, windowsHide: true }
    );

    const log = fs.readFileSync(path.join(dataDir, ".mcp-logs", "win-updater.log"), "utf8");
    const version = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")).version;
    assert.equal(version, expectedVersion, log);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "keep portable user data");
    assert.ok(fs.existsSync(flag), "Portable flag missing after upgrade");
    assert.equal(fs.existsSync(staleFile), false, "Old app file still exists after upgrade");
    console.log(`[verify-e2e] OK Windows portable ZIP in-place upgrade to v${version} (user data preserved)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function verifyMsiDatabaseTables(msiPath, expectedVersion) {
  assert.ok(fs.existsSync(msiPath), `Missing MSI: ${msiPath}`);
  const tmpCopy = path.join(os.tmpdir(), `verify-msi-${Date.now()}.msi`);
  fs.copyFileSync(msiPath, tmpCopy);
  try {
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      "$inst = New-Object -ComObject WindowsInstaller.Installer",
      "function Invoke-Com($obj, [string]$name, [string]$kind, [object[]]$argsList) {",
      "  $flags = [System.Reflection.BindingFlags]::$kind",
      "  return $obj.GetType().InvokeMember($name, $flags, $null, $obj, $argsList)",
      "}",
      "$db = Invoke-Com $inst 'OpenDatabase' 'InvokeMethod' @([string]$env:__VERIFY_MSI, [int]0)",
      "function Get-Scalar([string]$sql) {",
      "  $v = Invoke-Com $db 'OpenView' 'InvokeMethod' @([string]$sql)",
      "  $null = Invoke-Com $v 'Execute' 'InvokeMethod' $null",
      "  $r = Invoke-Com $v 'Fetch' 'InvokeMethod' $null",
      "  $val = if ($r) { [string](Invoke-Com $r 'StringData' 'GetProperty' @([int]1)) } else { '' }",
      "  $null = Invoke-Com $v 'Close' 'InvokeMethod' $null",
      "  return $val",
      "}",
      "$ver = Get-Scalar 'SELECT `Value` FROM `Property` WHERE `Property`=''ProductVersion'''",
      "$repSeqStr = Get-Scalar 'SELECT `Sequence` FROM `InstallExecuteSequence` WHERE `Action`=''RemoveExistingProducts'''",
      "$ifSeqStr  = Get-Scalar 'SELECT `Sequence` FROM `InstallExecuteSequence` WHERE `Action`=''InstallFiles'''",
      "$repSeq = if ($repSeqStr) { [int]$repSeqStr } else { -1 }",
      "$ifSeq  = if ($ifSeqStr) { [int]$ifSeqStr } else { -1 }",
      "$findEvt = Get-Scalar 'SELECT `Argument` FROM `ControlEvent` WHERE `Dialog_`=''WelcomeDlg'' AND `Control_`=''Next'' AND `Event`=''DoAction'' AND `Argument`=''FindRelatedProducts'''",
      "[PSCustomObject]@{ ProductVersion = $ver; RemoveExistingProductsSeq = $repSeq; InstallFilesSeq = $ifSeq; WelcomeFindRelated = $findEvt } | ConvertTo-Json -Compress",
    ].join("\n");

    const raw = execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
      { encoding: "utf8", windowsHide: true, env: { ...process.env, __VERIFY_MSI: tmpCopy } }
    ).trim();
    const info = JSON.parse(raw);
    assert.ok(
      String(info.ProductVersion).startsWith(expectedVersion),
      `MSI ProductVersion (${info.ProductVersion}) does not match ${expectedVersion}`
    );
    assert.ok(
      info.RemoveExistingProductsSeq > 0 && info.RemoveExistingProductsSeq < info.InstallFilesSeq,
      `MSI RemoveExistingProducts (${info.RemoveExistingProductsSeq}) must run BEFORE InstallFiles (${info.InstallFilesSeq}) (afterInstallInitialize)`
    );
    assert.equal(
      info.WelcomeFindRelated,
      "FindRelatedProducts",
      "MSI WelcomeDlg Next must trigger FindRelatedProducts for single-user upgrade detection"
    );
    console.log(
      `[verify-e2e] OK MSI tables: ProductVersion=${info.ProductVersion}, RemoveExistingProducts(${info.RemoveExistingProductsSeq}) < InstallFiles(${info.InstallFilesSeq}), WelcomeFindRelated=OK`
    );
  } finally {
    try {
      fs.rmSync(tmpCopy, { force: true });
    } catch {}
  }
}

export function verifyMsiInPlaceUpgradeOnCi(msiPath, expectedVersion) {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$newMsi = $env:__NEW_MSI",
    "$expVer = $env:__EXP_VER",
    "$canonicalDir = Join-Path $env:LOCALAPPDATA 'Programs\\LocalMCP'",
    "$prevMsi = Join-Path $env:TEMP 'localmcp-prev-ci.msi'",
    "$downloadedPrev = $false",
    "$sw = [System.Diagnostics.Stopwatch]::StartNew()",
    "try {",
    "  $headers = @{ 'User-Agent' = 'LocalMCP-Release-E2E' }",
    "  if ($env:GITHUB_TOKEN) { $headers['Authorization'] = \"Bearer $($env:GITHUB_TOKEN)\" }",
    "  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/ssesweb/local-mcp/releases/latest' -Headers $headers -TimeoutSec 20",
    "  $asset = $rel.assets | Where-Object { $_.name -match '^LocalMCP-[0-9]+\\.[0-9]+\\.[0-9]+-win-x64\\.msi$' } | Select-Object -First 1",
    "  if ($asset) {",
    "    Write-Host \"[verify-e2e] Downloading previous release MSI $($asset.name) ($([math]::Round($asset.size / 1MB, 1)) MB)...\"",
    "    [Console]::Out.Flush()",
    "    $curlExe = Join-Path $env:SystemRoot 'System32\\curl.exe'",
    "    if (Test-Path $curlExe) {",
    "      & $curlExe -fsSL --retry 2 --connect-timeout 15 --max-time 90 -o $prevMsi $asset.browser_download_url",
    "      if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $prevMsi -Force -ErrorAction SilentlyContinue }",
    "    } else {",
    "      Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $prevMsi -TimeoutSec 90",
    "    }",
    "    if ((Test-Path $prevMsi) -and ((Get-Item $prevMsi).Length -gt 20MB)) {",
    "      $downloadedPrev = $true",
    "      Write-Host \"[verify-e2e] Downloaded $($asset.name) in $([math]::Round($sw.Elapsed.TotalSeconds, 1))s\"",
    "      [Console]::Out.Flush()",
    "    }",
    "  }",
    "} catch {",
    "  Write-Host \"[verify-e2e] Previous MSI download skipped ($($_.Exception.Message)); falling back to same-version upgrade seed\"",
    "  [Console]::Out.Flush()",
    "}",
    "$seedMsi = if ($downloadedPrev) { $prevMsi } else { $newMsi }",
    "$sw.Restart()",
    "Write-Host \"[verify-e2e] Seeding initial MSI install from $(Split-Path $seedMsi -Leaf)...\"",
    "[Console]::Out.Flush()",
    "$p1 = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('\"' + $seedMsi + '\"'), '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden",
    "Write-Host \"[verify-e2e] Seed MSI install finished in $([math]::Round($sw.Elapsed.TotalSeconds, 1))s (exit=$($p1.ExitCode))\"",
    "[Console]::Out.Flush()",
    "if ($p1.ExitCode -ne 0 -and $p1.ExitCode -ne 3010) { throw \"Initial MSI install failed with exit code $($p1.ExitCode)\" }",
    "Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    "$assetsDir = Join-Path $canonicalDir 'resources\\app\\desktop\\renderer-dist\\assets'",
    "$prevJs = @()",
    "if (Test-Path $assetsDir) {",
    "  $prevJs = @(Get-ChildItem -LiteralPath $assetsDir -Filter 'index-*.js' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)",
    "}",
    "$sw.Restart()",
    "Write-Host \"[verify-e2e] Running in-place MSI upgrade to v$expVer (prev bundle: $($prevJs -join ', '))...\"",
    "[Console]::Out.Flush()",
    "$p2 = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('\"' + $newMsi + '\"'), '/qn', '/norestart') -Wait -PassThru -WindowStyle Hidden",
    "Write-Host \"[verify-e2e] In-place MSI upgrade finished in $([math]::Round($sw.Elapsed.TotalSeconds, 1))s (exit=$($p2.ExitCode))\"",
    "[Console]::Out.Flush()",
    "if ($p2.ExitCode -ne 0 -and $p2.ExitCode -ne 3010) { throw \"In-place MSI upgrade failed with exit code $($p2.ExitCode)\" }",
    "Get-Process -Name 'LocalMCP' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    "$installedPkg = Join-Path $canonicalDir 'resources\\app\\package.json'",
    "if (-not (Test-Path $installedPkg)) { throw \"Canonical install package.json missing at $installedPkg\" }",
    "$instVer = (Get-Content $installedPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version",
    "if ($instVer -ne $expVer) { throw \"Installed version mismatch after MSI upgrade: expected $expVer, got $instVer\" }",
    "$msiEntries = @()",
    "foreach ($hive in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall')) {",
    "  Get-ChildItem -Path $hive -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $pr = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue",
    "    if ($pr -and $pr.WindowsInstaller -eq 1 -and ($pr.DisplayName -match 'LocalMCP|本地智控')) { $msiEntries += $pr }",
    "  }",
    "}",
    "if ($msiEntries.Count -ne 1) { throw \"Expected exactly 1 MSI Uninstall registration after upgrade, found $($msiEntries.Count)\" }",
    "Remove-Item -LiteralPath $prevMsi -Force -ErrorAction SilentlyContinue",
    "Write-Host \"[verify-e2e] OK MSI in-place upgrade verified: v$instVer in $canonicalDir (1 clean Uninstall entry)\"",
    "[Console]::Out.Flush()",
  ].join("\n");

  execFileSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
    {
      stdio: "inherit",
      windowsHide: true,
      timeout: 480000,
      env: { ...process.env, __NEW_MSI: msiPath, __EXP_VER: expectedVersion },
    }
  );

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const installedAppDir = path.join(localAppData, "Programs", "LocalMCP", "resources", "app");
  verifyRendererDistIntegrity(installedAppDir, "msi-upgraded-install");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const expectedVersion = String(pkg.version || "").trim();

  if (opts.appDir) {
    verifyRendererDistIntegrity(opts.appDir, `${opts.platform}-packaged`);
  }
  if (opts.exe && opts.appDir) {
    await verifyPackagedServerBoot({
      exePath: opts.exe,
      appDir: opts.appDir,
      expectedVersion,
      label: `${opts.platform}-packaged`,
    });
    await verifyPackagedDesktopSmoke({
      exePath: opts.exe,
      label: `${opts.platform}-desktop`,
    });
    await verifyPackagedHotRelaunchBootLifecycle({
      exePath: opts.exe,
      expectedVersion,
      label: `${opts.platform}-desktop`,
    });
  }
  if (opts.platform === "darwin") {
    verifyLegacyHotUpdateCleanupSafety(opts.appDir);
    await verifyMacSilentSwapAndRollback();
  }
  if (opts.platform === "win32") {
    await verifyWindowsDetachedSurvival();
    await verifyWindowsUpdaterRelaunchStub();
    verifyLegacyHotUpdateCleanupSafety(opts.appDir);
    if (opts.portableZip) {
      verifyWindowsPortableUpdate(opts.portableZip, expectedVersion);
    }
    if (opts.msi) {
      verifyMsiDatabaseTables(opts.msi, expectedVersion);
      if (opts.testMsiUpgrade) {
        verifyMsiInPlaceUpgradeOnCi(opts.msi, expectedVersion);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[verify-e2e] FAILED:", err);
    process.exit(1);
  });
}
