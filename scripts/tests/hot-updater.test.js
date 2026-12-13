import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import hotUpdater from "../../desktop/hot-updater.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, temporary, buildRawTestZipBuffer } from "./backend-test-helpers.mjs";

test("hot-updater safely cleans legacy hot-update junctions without harming targets, respects idle/stale-task window, and reloadBackendInPlace preserves tunnel", async t => {
  const dataDir = await temporary(t);
  const bundledAppDir = await temporary(t);
  const realModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(realModules, "dotenv"), { recursive: true });
  await writeFile(path.join(realModules, "dotenv", "package.json"), JSON.stringify({ name: "dotenv", keep: true }));

  const legacyHotDir = hotUpdater.getHotUpdatePaths(dataDir).baseDir;
  const legacyVerDir = path.join(legacyHotDir, "versions", "v0.1.9");
  await mkdir(legacyVerDir, { recursive: true });
  await writeFile(path.join(legacyVerDir, "marker.txt"), "legacy");
  await symlink(realModules, path.join(legacyVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const clean1 = hotUpdater.cleanupLegacyHotUpdateArtifacts(dataDir);
  assert.equal(clean1.cleaned, true);
  assert.equal(existsSync(legacyHotDir), false);
  const intact = JSON.parse(await readFile(path.join(realModules, "dotenv", "package.json"), "utf8"));
  assert.equal(intact.keep, true);
  assert.equal(hotUpdater.cleanupLegacyHotUpdateArtifacts(dataDir).cleaned, false);

  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  assert.equal(
    hotUpdater.isSafeIdleWindow({ dataDir, startedAtMs: tenMinAgo, isWindowActive: true }).safe,
    false
  );
  const offPeakNow = new Date(2026, 11, 5, 3, 30, 0);
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 10 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).safe,
    true
  );

  const tasksDir = path.join(dataDir, ".mcp-artifacts", "tasks");
  await mkdir(tasksDir, { recursive: true });
  const freshTaskFile = path.join(tasksDir, "fresh.json");
  await writeFile(freshTaskFile, JSON.stringify({ status: "working", updatedAt: offPeakNow.toISOString() }));
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).reason,
    "active_agent_task"
  );
  await writeFile(
    freshTaskFile,
    JSON.stringify({ status: "working", updatedAt: new Date(offPeakNow.getTime() - 7 * 60 * 60 * 1000).toISOString() })
  );
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: offPeakNow.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeakNow,
    }).safe,
    true
  );

  const auditDir = path.join(dataDir, ".mcp-audit");
  await mkdir(auditDir, { recursive: true });
  await writeFile(path.join(auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');
  assert.equal(
    hotUpdater.isSafeIdleWindow({
      dataDir,
      startedAtMs: Date.now() - 30 * 60 * 1000,
      isWindowActive: false,
    }).safe,
    false
  );

  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.rotateKeyEachSession, false);
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://keep-same-temp-domain.trycloudflare.com";
  manager.activeProvider = "cloudflare_quick";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  try {
    await manager.spawnBackend(manager.generation, port);
    const snapAfterSwap = await manager.reloadBackendInPlace();
    assert.equal(snapAfterSwap.phase, "connected");
    assert.equal(snapAfterSwap.publicOrigin, "https://keep-same-temp-domain.trycloudflare.com");
    assert.equal(snapAfterSwap.sessionPort, port);
    assert.equal(snapAfterSwap.connectorUrl, `https://keep-same-temp-domain.trycloudflare.com/mcp?secret-key=${manager.sessionSecret}`);

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
  } finally {
    await manager.dispose();
  }
});

test("silent single-user updater handoff covers Windows /S user-dir, legacy takeover, and macOS .app.zip swap", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../../desktop/hot-updater.cjs");

  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Program Files\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), true);
  assert.equal(hu.isLegacyProgramFilesInstall("C:\\Users\\alice\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe", "win32", { ProgramFiles: "C:\\Program Files" }), false);
  assert.equal(hu.resolveMacAppBundlePath("/Applications/本地智控.app/Contents/MacOS/本地智控"), "/Applications/本地智控.app");
  assert.equal(hu.resolveMacAppBundlePath("/usr/local/bin/node"), "");

  assert.equal(hu.consumeReconnectMarker(dir), false);
  hu.writeReconnectMarker(dir);
  assert.equal(hu.consumeReconnectMarker(dir), true);
  assert.equal(hu.consumeReconnectMarker(dir), false);

  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { unref() {} };
  };

  const winRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "setup.bin"),
    currentPid: 42424,
    relaunchArgs: ["--silent", "--reconnect-once"],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData"), LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "0.1.19" },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.ok(winRes.targetExe.endsWith(path.join("Programs", "LocalMCP", "LocalMCP.exe")));
  assert.equal(spawned[0].cmd, "wscript.exe");
  assert.equal(spawned[0].opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.ok((await stat(winRes.vbsPath)).isFile());
  assert.match(await readFile(winRes.scriptPath, "utf8"), /-WindowStyle Normal/);
  hu.writePostUpdateMarker(dir, { targetVersion: "0.2.7", showWindow: true });
  const postMarker = hu.consumePostUpdateMarker(dir);
  assert.equal(postMarker?.targetVersion, "0.2.7");
  assert.equal(postMarker?.showWindow, true);
  assert.equal(hu.consumePostUpdateMarker(dir), null);
  const { getUiCopy } = await import("../../src/ui/copy.js");
  for (const locale of ["zh", "en", "ja"]) {
    const notice = getUiCopy(locale).desktop.updateSystemNotice;
    assert.ok(notice?.startingTitle?.includes("{ver}"));
    assert.ok(notice?.completedTitle?.includes("{ver}"));
  }
  const winMsiRes = hu.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "LocalMCP-win-x64.msi"),
    currentPid: 42425,
    relaunchArgs: [],
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.ok(winMsiRes.targetExe.endsWith(path.join("Programs", "LocalMCP", "LocalMCP.exe")));
  const canonicalAppDir = path.join(dir, "LocalAppData", "Programs", "LocalMCP", "resources", "app");
  const legacyLowerAppDir = path.join(dir, "LocalAppData", "Programs", "local-mcp", "resources", "app");
  await mkdir(canonicalAppDir, { recursive: true });
  await mkdir(legacyLowerAppDir, { recursive: true });
  await writeFile(path.join(canonicalAppDir, "package.json"), JSON.stringify({ version: "0.2.3" }), "utf8");
  await writeFile(path.join(legacyLowerAppDir, "package.json"), JSON.stringify({ version: "0.1.12" }), "utf8");
  const nsisClean = hu.cleanupLegacyNsisUserInstall({
    execPath: winMsiRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.equal(nsisClean.triggered, true);
  // Safety guard: never delete lowercase dir if its version is somehow newer than current
  await writeFile(path.join(legacyLowerAppDir, "package.json"), JSON.stringify({ version: "9.9.9" }), "utf8");
  const nsisRefuseNewer = hu.cleanupLegacyNsisUserInstall({
    execPath: winMsiRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppData") },
    spawnFn: () => ({ unref() {} }),
    tmpDir: dir,
  });
  assert.equal(nsisRefuseNewer.triggered, false);
  assert.equal(nsisRefuseNewer.reason, "legacy_dir_has_newer_version");

  const winScript = await readFile(winRes.scriptPath, "utf8");
  assert.ok(winScript.includes("'@('/S')'") === false && winScript.includes("@('/S')"));
  assert.ok(winScript.includes("win-updater.log"));
  assert.equal(spawned[0].opts.env.__MCP_UPD_PID, "42424");
  assert.ok(spawned[0].opts.env.__MCP_UPD_ARGS_JSON.includes("--reconnect-once"));

  const fakePfRoot = path.join(dir, "FakeProgramFiles");
  const fakeLegacyDir = path.join(fakePfRoot, "LocalMCP");
  await mkdir(fakeLegacyDir, { recursive: true });
  await writeFile(path.join(fakeLegacyDir, "Uninstall LocalMCP.exe"), "stub");
  const clean1 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean1.triggered, true);
  assert.equal(spawned[1].cmd, "wscript.exe");
  const clean2 = hu.cleanupLegacyProgramFilesInstall({
    execPath: winRes.targetExe,
    dataDir: dir,
    platform: "win32",
    env: { ProgramFiles: fakePfRoot },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(clean2.triggered, false);
  assert.equal(clean2.reason, "already_attempted");

  const macRes = hu.launchMacSilentInstaller({
    zipPath: path.join(dir, "LocalMCP-mac-arm64.zip"),
    currentPid: 51515,
    appBundlePath: "/Applications/本地智控.app",
    relaunchArgs: ["--reconnect-once"],
    env: {
      LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "0.2.2",
      LOCAL_MCP_BUNDLED_APP_DIR: "/Applications/LocalMCP.app/Contents/Resources/app",
    },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  const macScript = await readFile(macRes.scriptPath, "utf8");
  assert.ok(macScript.includes("/usr/bin/ditto -x -k"));
  assert.ok(macScript.includes("/usr/bin/xattr -cr"));
  assert.equal(spawned[2].opts.env.__MCP_UPD_APP, "/Applications/本地智控.app");
  assert.equal(spawned[2].opts.env.__MCP_UPD_RECONNECT, "1");
  assert.equal(spawned[2].opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.equal(spawned[2].opts.env.LOCAL_MCP_BUNDLED_APP_DIR, undefined);
});

test("RuntimeManager constructor safely cleans legacy hot-update junctions and desktop UI guards against shrink/undef regressions", async t => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const { getHotUpdatePaths } = req("../../desktop/hot-updater.cjs");

  const baseDir = await realpath(await temporary(t));
  const dataDir = await realpath(await temporary(t));
  const bundledAppDir = path.join(baseDir, "bundled-app");
  const realModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(realModules, "@modelcontextprotocol"), { recursive: true });
  await mkdir(path.join(realModules, "dotenv"), { recursive: true });
  await writeFile(path.join(realModules, "dotenv", "package.json"), JSON.stringify({ name: "dotenv", version: "16.0.0" }));
  await writeFile(path.join(bundledAppDir, "package.json"), JSON.stringify({ name: "local-mcp", version: "0.1.0" }));

  const { versionsDir, stagedFile } = getHotUpdatePaths(dataDir);
  const vDir = path.join(versionsDir, "v0.1.3");
  await mkdir(vDir, { recursive: true });
  await writeFile(stagedFile, JSON.stringify({ version: "0.1.3", appDir: vDir }));
  await symlink(realModules, path.join(vDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const manager = new RuntimeManager(bundledAppDir, { dataDir });
  try {
    assert.equal(existsSync(getHotUpdatePaths(dataDir).baseDir), false);
    const dotenvPkg = JSON.parse(await readFile(path.join(realModules, "dotenv", "package.json"), "utf8"));
    assert.equal(dotenvPkg.name, "dotenv");
  } finally {
    await manager.dispose();
  }

  // Verify App.jsx does not reference undefined uiLocale={uiLocale} and all 6 settings blocks + 3 about blocks carry shrink-0
  const appJsx = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.equal(appJsx.includes("uiLocale={uiLocale}"), false);
  assert.equal(appJsx.includes("uiLocale={resolvedLang}"), true);
  const configStart = appJsx.indexOf("[ SYS // CONFIG ]");
  const aboutStart = appJsx.indexOf("[ SYS // ABOUT ]");
  assert.ok(configStart > 0 && aboutStart > configStart);
  const settingsSlice = appJsx.slice(configStart, aboutStart);
  const settingsPanels = settingsSlice.match(/className="hg-panel[^"]*"/g) || [];
  assert.equal(settingsPanels.length, 6);
  for (const panel of settingsPanels) {
    assert.ok(panel.includes("shrink-0"), `Settings panel missing shrink-0: ${panel}`);
  }
  const aboutSlice = appJsx.slice(aboutStart, appJsx.indexOf("</section>", aboutStart));
  const aboutPanels = aboutSlice.match(/className="hg-panel[^"]*"/g) || [];
  assert.equal(aboutPanels.length, 3);
  for (const panel of aboutPanels) {
    assert.ok(panel.includes("shrink-0"), `About panel missing shrink-0: ${panel}`);
  }
  assert.equal(appJsx.includes("hasUpdate || state.updateInfo?.needsFullInstaller"), true);
});

test("update downloader resumes via HTTP Range 206 after disconnects, prunes stale packages, and probes hot vs full mode", async t => {
  const dir = await temporary(t);
  const legacyDir = await temporary(t);
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + 17) & 0xff;
  }

  let getCount = 0;
  const observedRanges = [];
  const observedIfRanges = [];
  let srvOrigin = "";

  const probeManager = new RuntimeManager(root, {
    dataDir: dir,
    isBundled: true,
    mode: "installed",
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [15, 15, 15, 15, 15],
    downloadStallTimeoutMs: 5000,
  });
  t.after(() => probeManager.dispose());
  const currentAbi = probeManager.getRuntimeAbi();

  const payloadSha = createHash("sha256").update(payload).digest("hex");
  const resumeAssetName = process.platform === "darwin" ? "LocalMCP-99.2.0-mac-arm64.zip" : "LocalMCP-99.2.0-win-x64.msi";
  const resumeExt = process.platform === "darwin" ? ".zip" : ".msi";

  const srv = createHttpServer((req, res) => {
    if (req.url === `/${resumeAssetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-length": String(payload.length),
          etag: '"msi-etag-v1"',
        });
        res.end();
        return;
      }
      getCount += 1;
      const rangeHeader = String(req.headers.range || "");
      observedRanges.push(rangeHeader);
      observedIfRanges.push(String(req.headers["if-range"] || ""));

      if (getCount === 1) {
        res.writeHead(200, {
          "content-length": String(payload.length),
          "accept-ranges": "bytes",
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(0, 40960), () => {
          setTimeout(() => req.socket.destroy(), 40);
        });
        return;
      }

      const m = rangeHeader.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;
      if (getCount === 2) {
        const endChunk = Math.min(payload.length, start + 40960);
        res.writeHead(206, {
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "content-length": String(payload.length - start),
          etag: '"msi-etag-v1"',
        });
        res.write(payload.subarray(start, endChunk), () => {
          setTimeout(() => req.socket.destroy(), 40);
        });
        return;
      }

      res.writeHead(206, {
        "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
        "content-length": String(payload.length - start),
        etag: '"msi-etag-v1"',
      });
      res.end(payload.subarray(start));
      return;
    }

    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${payloadSha}  ${resumeAssetName}\n`);
      return;
    }

    if (req.url === "/full-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.3.0",
          notes: ["全量更新测试"],
          notesI18n: { zh: ["全量更新测试"], en: ["Full update test"], ja: ["フル更新テスト"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            winSetup: srvOrigin + "/LocalMCP-99.3.0-win-x64.msi",
            macZip: srvOrigin + "/LocalMCP-99.3.0-mac-arm64.zip",
          },
        })
      );
      return;
    }

    if (req.url === "/LocalMCP-99.3.0-win-x64.msi" || req.url === "/LocalMCP-99.3.0-mac-arm64.zip") {
      res.writeHead(200, { "content-length": "155189248" });
      res.end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  probeManager.updateSources = [srvOrigin + "/full-version.json"];
  const fullUpd = await probeManager.checkForUpdates({ silent: false });
  assert.equal(fullUpd.hasUpdate, true);
  assert.equal(fullUpd.updateMode, "full");
  assert.equal(fullUpd.expectedBytes, 155189248);

  // 3. downloadAndPrepareUpdate resumes across two disconnects via HTTP Range 206 and verifies SHA-256 fail-closed
  const sawRetrying = [];
  probeManager.on("state", (snap) => {
    if (snap?.updateInfo?.retrying) sawRetrying.push(snap.updateInfo.downloadedBytes);
  });
  probeManager.updateInfo.downloadUrl = `${srvOrigin}/${resumeAssetName}`;
  probeManager.updateInfo.checksumsUrl = `${srvOrigin}/SHA256SUMS.txt`;
  probeManager.updateInfo.updateMode = "full";
  probeManager.updateInfo.expectedBytes = payload.length;

  const dlRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.ext, resumeExt);
  assert.equal(dlRes.sha256, payloadSha);
  assert.equal(path.dirname(dlRes.installerPath), probeManager.downloadsDir);
  assert.equal(getCount, 3);
  assert.equal(observedRanges[0], "");
  const r1 = Number(observedRanges[1]?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  const r2 = Number(observedRanges[2]?.match(/^bytes=(\d+)-$/)?.[1] || 0);
  assert.ok(r1 > 0 && r1 <= 40960, `unexpected first resume range: ${observedRanges[1]}`);
  assert.equal(observedIfRanges[1], '"msi-etag-v1"');
  assert.ok(r2 > r1 && r2 <= 81920, `unexpected second resume range: ${observedRanges[2]}`);
  assert.ok(sawRetrying.length >= 2);

  const downloadedBuf = await readFile(dlRes.installerPath);
  assert.ok(downloadedBuf.equals(payload));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part`));
  await assert.rejects(() => stat(`${dlRes.installerPath}.part.meta.json`));
  assert.equal(probeManager.updateInfo.downloading, false);
  assert.equal(probeManager.updateInfo.retrying, false);
  assert.equal(probeManager.updateInfo.downloadProgress, 100);
  assert.equal(probeManager.updateInfo.downloadedBytes, payload.length);
  assert.equal(probeManager.updateInfo.totalBytes, payload.length);

  // Second call reuses existing verified installer without issuing another GET,
  // and flips stale hot-update badge metadata to full mode when falling back
  probeManager.updateInfo = { ...probeManager.updateInfo, updateMode: "hot", expectedBytes: 512 };
  const reuseRes = await probeManager.downloadAndPrepareUpdate();
  assert.equal(reuseRes.reused, true);
  assert.equal(getCount, 3);
  assert.equal(probeManager.updateInfo.updateMode, "full");
  assert.equal(probeManager.updateInfo.expectedBytes, payload.length);

  // 4. pruneDownloadedUpdates removes outdated/expired packages and preserves newer .part + meta
  const outdatedMsi = path.join(probeManager.downloadsDir, "LocalMCP-0.0.1-win-x64.msi");
  const currentPart = path.join(probeManager.downloadsDir, `LocalMCP-${probeManager.appVersion}-win-x64.msi.part`);
  const expiredPart = path.join(probeManager.downloadsDir, "LocalMCP-99.9.9-win-x64.msi.part");
  const keepPart = path.join(probeManager.downloadsDir, "LocalMCP-99.8.8-win-x64.msi.part");
  const keepMeta = `${keepPart}.meta.json`;
  const legacyOldExe = path.join(legacyDir, "LocalMCP-0.0.2-win-x64-setup.exe");
  const unrelatedFile = path.join(probeManager.downloadsDir, "unrelated-notes.txt");

  await writeFile(outdatedMsi, "old");
  await writeFile(currentPart, "cur");
  await writeFile(expiredPart, "expired");
  await writeFile(keepPart, "partial-new");
  await writeFile(keepMeta, JSON.stringify({ url: "https://example.invalid/a.msi", totalBytes: 999 }));
  await writeFile(legacyOldExe, "legacy");
  await writeFile(unrelatedFile, "keep-me");

  const oldDate = new Date(Date.now() - 50 * 60 * 60 * 1000);
  await utimes(expiredPart, oldDate, oldDate);

  const pruneRes = probeManager.pruneDownloadedUpdates({
    scanDirs: [probeManager.downloadsDir, legacyDir],
  });
  assert.ok(pruneRes.removed.includes(outdatedMsi));
  assert.ok(pruneRes.removed.includes(currentPart));
  assert.ok(pruneRes.removed.includes(expiredPart));
  assert.ok(pruneRes.removed.includes(legacyOldExe));
  await assert.rejects(() => stat(outdatedMsi));
  await assert.rejects(() => stat(currentPart));
  await assert.rejects(() => stat(expiredPart));
  await assert.rejects(() => stat(legacyOldExe));
  assert.ok((await stat(keepPart)).isFile());
  assert.ok((await stat(keepMeta)).isFile());
  assert.ok((await stat(unrelatedFile)).isFile());

  // 5. MSI silent update script forces overwrite of modified unversioned files (REINSTALLMODE=amus) and cleans leftover NSIS entries
  const winSilentScript = hotUpdater.buildWindowsSilentUpdateScript();
  assert.ok(winSilentScript.includes("msiexec.exe") && winSilentScript.includes("'REINSTALLMODE=amus'") && winSilentScript.includes("'/qn'"));
  assert.ok(winSilentScript.includes("Uninstall *.exe"));
  assert.ok(winSilentScript.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"));
  assert.ok(winSilentScript.includes("WindowsInstaller -ne 1"));
  const installPs1 = await readFile(path.join(root, "scripts", "install.ps1"), "utf8");
  assert.ok(installPs1.includes("'REINSTALLMODE=amus'"));
});

test("macOS DMG guide generator, auto-eject, DMG run detection, and Downloads cert.pem adoption", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const dmgGen = req("../../desktop/build/dmg-guide-gen.cjs");
  const hu = req("../../desktop/hot-updater.cjs");
  const { adoptDownloadedCloudflareCert } = req("../../desktop/runtime-manager.cjs");

  // 1. DMG background PNG header & dimensions
  const pngBuf = dmgGen.createMacDmgBackgroundPng({ width: 540, height: 380 });
  assert.ok(Buffer.isBuffer(pngBuf) && pngBuf.length > 100);
  assert.equal(pngBuf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(pngBuf.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(pngBuf.readUInt32BE(16), 540);
  assert.equal(pngBuf.readUInt32BE(20), 380);

  // 2. Offline DMG Install Helper HTML includes zh/en/ja copy, xattr -cr, hdiutil detach, and install.sh fallback
  const helperHtml = dmgGen.createMacDmgInstallHelperHtml({ version: "0.1.10" });
  assert.ok(helperHtml.includes("简体中文"));
  assert.ok(helperHtml.includes("English"));
  assert.ok(helperHtml.includes("日本語"));
  assert.ok(helperHtml.includes("已复制！请打开终端 Command+V 回车"));
  assert.ok(helperHtml.includes("Copied! Open Terminal"));
  assert.ok(helperHtml.includes("コピー完了！ターミナルで"));
  assert.ok(helperHtml.includes('xattr -cr "/Applications/LocalMCP.app"'));
  assert.ok(helperHtml.includes('hdiutil detach "$VOL" -quiet'));
  assert.ok(helperHtml.includes("复制给 AI 助手"));
  assert.ok(helperHtml.includes("https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh"));

  // 3. isRunningFromMacDmgVolume & ejectMountedLocalMcpDmgs
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    true
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Applications/本地智控.app/Contents/MacOS/本地智控", "darwin"),
    false
  );
  assert.equal(
    hu.isRunningFromMacDmgVolume("/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控", "win32"),
    false
  );

  const fakeVolumes = path.join(dir, "Volumes");
  await mkdir(path.join(fakeVolumes, "Macintosh HD"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.9"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "本地智控 v0.1.10"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "LocalMCP 0.1.8"), { recursive: true });
  await mkdir(path.join(fakeVolumes, "OtherDisk"), { recursive: true });

  const detachCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    detachCalls.push({ cmd, args, opts });
    return { unref() {} };
  };

  const skipWin = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Applications/本地智控.app/Contents/MacOS/本地智控",
    platform: "win32",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(skipWin.skipped, true);
  assert.equal(detachCalls.length, 0);

  const ejectRes = hu.ejectMountedLocalMcpDmgs({
    execPath: "/Volumes/本地智控 v0.1.10/本地智控.app/Contents/MacOS/本地智控",
    platform: "darwin",
    volumesDir: fakeVolumes,
    spawnFn: fakeSpawn,
  });
  assert.equal(ejectRes.skipped, false);
  assert.deepEqual(ejectRes.skippedVolumes, ["本地智控 v0.1.10"]);
  assert.equal(detachCalls.length, 2);
  for (const call of detachCalls) {
    assert.equal(call.cmd, "/usr/bin/hdiutil");
    assert.equal(call.args[0], "detach");
    assert.equal(call.args[2], "-quiet");
    assert.equal(call.opts.detached, true);
    assert.equal(call.opts.stdio, "ignore");
  }
  const detachedNames = detachCalls.map(c => path.basename(c.args[1])).sort();
  assert.deepEqual(detachedNames, ["LocalMCP 0.1.8", "本地智控 v0.1.9"]);

  const macUpdateScript = hu.buildMacSilentUpdateScript();
  assert.ok(macUpdateScript.includes("/usr/bin/hdiutil detach"));
  const macMoveScript = hu.buildMacMoveFromDmgScript();
  assert.ok(macMoveScript.includes("/usr/bin/ditto"));
  assert.ok(macMoveScript.includes("/usr/bin/xattr -cr"));
  assert.ok(macMoveScript.includes("/usr/bin/hdiutil detach"));

  // 4. Downloads/cert.pem fallback adoption
  const fakeHome = path.join(dir, "fake-home");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  await mkdir(fakeDownloads, { recursive: true });
  const dlCert = path.join(fakeDownloads, "cert.pem");
  const targetCert = path.join(fakeHome, ".cloudflared", "cert.pem");
  const sessionStart = Date.now();

  // Stale cert should be ignored
  await writeFile(dlCert, "-----BEGIN ARGO TUNNEL TOKEN-----\nabc\n-----END ARGO TUNNEL TOKEN-----\n");
  const staleTime = new Date(sessionStart - 10_000);
  await utimes(dlCert, staleTime, staleTime);
  const staleRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(staleRes.adopted, false);
  assert.equal(staleRes.reason, "stale");

  // Invalid content should be ignored
  await writeFile(dlCert, "not a cloudflare tunnel token");
  const freshTime = new Date(sessionStart + 500);
  await utimes(dlCert, freshTime, freshTime);
  const badRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(badRes.adopted, false);
  assert.equal(badRes.reason, "invalid_token");

  // Valid fresh cert should be moved into ~/.cloudflared/cert.pem
  const validCert = "-----BEGIN ARGO TUNNEL TOKEN-----\nVALIDTOKEN==\n-----END ARGO TUNNEL TOKEN-----\n";
  await writeFile(dlCert, validCert);
  await utimes(dlCert, freshTime, freshTime);
  const okRes = adoptDownloadedCloudflareCert({ startedAt: sessionStart, homeDir: fakeHome });
  assert.equal(okRes.adopted, true);
  assert.equal(await readFile(targetCert, "utf8"), validCert);
  await assert.rejects(() => stat(dlCert));
});

test("injectWixUninstallCleanup injects non-upgrade WiX CustomAction and win-uninstall-cleanup.ps1 passes PowerShell AST check", async t => {
  const { injectWixUninstallCleanup } = await import("../../desktop/build/build-release.cjs");

  const sampleWithSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
    <MajorUpgrade AllowDowngrades="no"/>
    <UI>
      <Publish Dialog="WelcomeDlg" Control="Next" Event="NewDialog" Value="InstallScopeDlg" Order="2">NOT Installed</Publish>
    </UI>
    <CustomAction Id="runAfterFinish" FileKey="mainExecutable" ExeCommand="" Execute="immediate" Impersonate="yes" Return="asyncNoWait"/>
    <InstallExecuteSequence>
      <Custom Action="runAfterFinish" After="InstallFinalize">NOT Installed AND UILevel >= 4</Custom>
    </InstallExecuteSequence>
  </Product>
</Wix>`;

  const patched = injectWixUninstallCleanup(sampleWithSeq, { streamlineWizard: true });
  assert.ok(patched.includes('Schedule="afterInstallInitialize"'));
  assert.ok(patched.includes('AllowSameVersionUpgrades="yes"'));
  assert.ok(patched.includes('IgnoreRemoveFailure="yes"'));
  assert.ok(patched.includes('Property="ALLUSERS" Value="{}"'));
  assert.ok(patched.includes('Event="DoAction" Value="FindRelatedProducts"'));
  assert.ok(patched.includes('Id="cleanupOnUninstall"'));
  assert.ok(patched.includes("win-uninstall-cleanup.ps1"));
  assert.ok(patched.includes('<Custom Action="cleanupOnUninstall" After="InstallInitialize"><![CDATA[REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE]]></Custom>'));
  assert.equal(injectWixUninstallCleanup(patched, { streamlineWizard: true }), patched, "injection must be idempotent");

  const sampleNoSeq = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Product Id="*" Name="本地智控" UpgradeCode="00000000-0000-0000-0000-000000000000" Version="0.1.10" Manufacturer="Test">
  </Product>
</Wix>`;
  const patchedNoSeq = injectWixUninstallCleanup(sampleNoSeq);
  assert.ok(patchedNoSeq.includes("<InstallExecuteSequence>"));
  assert.ok(patchedNoSeq.includes('Id="cleanupOnUninstall"'));
  assert.ok(patchedNoSeq.includes('REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE'));

  if (process.platform === "win32") {
    const ps1Path = path.join(root, "desktop", "win-uninstall-cleanup.ps1");
    const astCheck = (filePath) => {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:PS1_PATH, [ref]$null, [ref]$errors); if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'AST_OK' }`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PS1_PATH: filePath },
        }
      );
      assert.ok(out.includes("AST_OK"));
    };
    astCheck(ps1Path);

    const dir = await temporary(t);
    const tmpUninst = path.join(dir, "win-uninst-check.ps1");
    await writeFile(tmpUninst, "\uFEFF" + hotUpdater.buildWindowsUninstallScript() + "\r\n", "utf8");
    astCheck(tmpUninst);
  }
});

test("Windows portable updater script preserves data and portable.flag, and macOS updater migrates legacy bundle name", async t => {
  const outDir = await temporary(t);
  const psScript = hotUpdater.buildWindowsPortableUpdateScript();
  assert.ok(psScript.includes("portable.flag"));
  assert.ok(psScript.includes("ZipFile]::OpenRead"));
  assert.ok(psScript.includes("Zip Slip"));
  assert.ok(psScript.includes("Invoke-SmokeTestExe"));
  assert.ok(psScript.includes("LOCAL_MCP_SMOKE_DATA_DIR"));
  assert.ok(psScript.includes("__MCP_UPD_INSTALL_DIR"));
  const zipPath = path.join(outDir, "LocalMCP-0.2.5-win-x64-portable.zip");
  const installDir = path.join(outDir, "LocalMCP-Portable");
  const spawnedPortable = [];
  hotUpdater.launchWindowsPortableUpdater({
    zipPath,
    installDir,
    currentPid: 99999,
    relaunchArgs: ["--hot-relaunch", "--silent"],
    spawnFn: (cmd, args, opts) => {
      spawnedPortable.push({ cmd, args, opts });
      return { unref() {} };
    },
    tmpDir: outDir,
  });
  assert.equal(spawnedPortable.length, 1);
  assert.equal(spawnedPortable[0].opts.env.__MCP_UPD_ZIP, zipPath);
  assert.equal(spawnedPortable[0].opts.env.__MCP_UPD_INSTALL_DIR, installDir);

  // macOS DMG move defaults to /Applications/LocalMCP.app and silent updater migrates 本地智控.app -> LocalMCP.app
  const dmgMoveRes = hotUpdater.launchMacDmgMoveToApplications({
    currentAppPath: "/Volumes/LocalMCP v0.1.15/LocalMCP.app",
    volumePath: "/Volumes/LocalMCP v0.1.15",
    currentPid: 99999,
    spawnFn: () => ({ unref() {} }),
    tmpDir: outDir,
  });
  assert.equal(dmgMoveRes.targetAppPath, "/Applications/LocalMCP.app");
  const dmgScript = await readFile(dmgMoveRes.scriptPath, "utf8");
  assert.ok(dmgScript.includes('"/Applications/本地智控.app"'));

  const macUpdScript = hotUpdater.buildMacSilentUpdateScript();
  assert.ok(macUpdScript.includes('OLD_BASE" = "本地智控.app"'));
  assert.ok(macUpdScript.includes('TARGET_APP="${APP_PARENT}/LocalMCP.app"'));
  assert.ok(macUpdScript.includes('/usr/bin/xattr -cr "$TARGET_APP"'));
  assert.ok(macUpdScript.includes('"$LAUNCH_APP"'));
});

test("cleanCachesAndInjections cleans legacy hot-update junctions safely and protects target node_modules", async t => {
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;
  const { RuntimeManager } = (await import("../../desktop/runtime-manager.cjs")).default;
  const mainSource = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  const relaunchCalls = [...mainSource.matchAll(/(?:app\.relaunch|launchMacAppRelaunch)\(/g)];
  assert.ok(relaunchCalls.length >= 2, "expected relaunch calls in desktop/main.cjs");
  for (const m of relaunchCalls) {
    const windowBefore = mainSource.slice(Math.max(0, m.index - 600), m.index);
    assert.match(windowBefore, /delete process\.env\.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;/);
    assert.match(windowBefore, /delete process\.env\.LOCAL_MCP_BUNDLED_APP_DIR;/);
  }

  const sandbox = await temporary(t);
  const cleanDataDir = path.join(sandbox, "data");
  const fakeHome = path.join(sandbox, "home");
  const bundledAppDir = path.join(sandbox, "bundled");
  const bundledModules = path.join(bundledAppDir, "node_modules");
  await mkdir(path.join(bundledModules, "@modelcontextprotocol"), { recursive: true });
  await mkdir(path.join(bundledModules, "dotenv"), { recursive: true });
  await writeFile(path.join(bundledModules, "dotenv", "package.json"), "{\"name\":\"dotenv\"}", "utf8");
  await mkdir(fakeHome, { recursive: true });

  const hotPaths = hotUpdater.getHotUpdatePaths(cleanDataDir);
  const oldVerDir = path.join(hotPaths.versionsDir, "v0.1.17");
  await mkdir(path.join(oldVerDir, "desktop"), { recursive: true });
  await writeFile(path.join(oldVerDir, "desktop", "main.cjs"), "// stub", "utf8");
  await symlink(bundledModules, path.join(oldVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(hotPaths.activeFile, JSON.stringify({ version: "0.1.19", appDir: oldVerDir }, null, 2), "utf8");

  const rmgr = new RuntimeManager(root, { dataDir: cleanDataDir, binDir: path.join(sandbox, "bin") });
  const res = await rmgr.cleanCachesAndInjections({ homedir: fakeHome });
  assert.equal(res.ok, true);
  assert.equal(existsSync(hotPaths.baseDir), false);
  assert.ok((await stat(path.join(bundledModules, "dotenv", "package.json"))).isFile());
});

test("release E2E gates verify renderer-dist integrity, mainProcessHash split-brain detection, and real wscript detached survival", async t => {
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;
  const { verifyRendererDistIntegrity, verifyWindowsDetachedSurvival } = await import("../verify-release-e2e.mjs");

  verifyRendererDistIntegrity(root, "repo-root");

  const fakeApp = await temporary(t);
  await mkdir(path.join(fakeApp, "desktop"), { recursive: true });
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v1\r\n", "utf8");
  await writeFile(path.join(fakeApp, "desktop", "preload.cjs"), "// p1\n", "utf8");
  await writeFile(path.join(fakeApp, "desktop", "hot-updater.cjs"), "// h1\n", "utf8");
  const h1 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.ok(h1.length === 16);
  // CRLF vs LF normalization must produce identical hash across Windows & Unix
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v1\n", "utf8");
  assert.equal(hotUpdater.computeMainProcessHash(fakeApp), h1);
  // Real main-process code change must change mainProcessHash (including runtime-manager & device-icon)
  await writeFile(path.join(fakeApp, "desktop", "main.cjs"), "// v2-new-ipc\n", "utf8");
  const h2 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.notEqual(h2, h1);
  await writeFile(path.join(fakeApp, "desktop", "runtime-manager.cjs"), "// rm-v1\n", "utf8");
  const h3 = hotUpdater.computeMainProcessHash(fakeApp);
  assert.notEqual(h3, h2);
  await writeFile(path.join(fakeApp, "desktop", "runtime-manager.cjs"), "// rm-v2-readLogsPage\n", "utf8");
  assert.notEqual(hotUpdater.computeMainProcessHash(fakeApp), h3);

  // Every top-level desktop/*.cjs module must be packaged in both Windows and macOS release builders
  const winReleaseSrc = await readFile(path.join(root, "desktop", "build", "build-release.cjs"), "utf8");
  const macReleaseSrc = await readFile(path.join(root, "desktop", "build", "build-release-mac.cjs"), "utf8");
  const desktopEntries = await readdir(path.join(root, "desktop"), { withFileTypes: true });
  for (const ent of desktopEntries) {
    if (!ent.isFile() || !ent.name.endsWith(".cjs")) continue;
    const rel = `desktop/${ent.name}`;
    assert.ok(winReleaseSrc.includes(`"${rel}"`), `${rel} must be packaged in desktop/build/build-release.cjs`);
    assert.ok(macReleaseSrc.includes(`"${rel}"`), `${rel} must be packaged in desktop/build/build-release-mac.cjs`);
  }

  if (process.platform === "win32") {
    await verifyWindowsDetachedSurvival();
  }
});

test("healWindowsInstalledShortcuts cleans dead Program Files public links, repairs empty AppsFolder user shortcuts, and preserves intentional desktop deletion", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../../desktop/hot-updater.cjs");

  const localAppData = path.join(dir, "LocalAppData");
  const canonicalDir = path.join(localAppData, "Programs", "LocalMCP");
  const canonicalExe = path.join(canonicalDir, "LocalMCP.exe");
  await mkdir(canonicalDir, { recursive: true });
  await writeFile(canonicalExe, "MZ-stub", "utf8");

  const userDesktopDir = path.join(dir, "UserDesktop");
  const userProgramsDir = path.join(dir, "UserStartMenu");
  const publicDesktopDir = path.join(dir, "PublicDesktop");
  const publicProgramsDir = path.join(dir, "PublicStartMenu");
  for (const d of [userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir]) {
    await mkdir(d, { recursive: true });
  }

  const fakeLinks = new Map();
  const fakeShell = {
    readShortcutLink(lnkPath) {
      const raw = fakeLinks.get(lnkPath);
      if (raw === "THROW_APPSFOLDER") {
        throw new Error("Failed to read shortcut link");
      }
      return raw || { target: "" };
    },
    writeShortcutLink(lnkPath, _op, details) {
      fakeLinks.set(lnkPath, { ...details });
      writeFileSync(lnkPath, JSON.stringify(details), "utf8");
      return true;
    },
  };

  const pubDeskLnk = path.join(publicDesktopDir, "本地智控.lnk");
  const pubSmLnk = path.join(publicProgramsDir, "本地智控.lnk");
  const userDeskLnk = path.join(userDesktopDir, "本地智控.lnk");
  const userSmLnk = path.join(userProgramsDir, "本地智控.lnk");

  // Case 1: Dead Public shortcuts (pointing to deleted Program Files) + broken AppsFolder user desktop .lnk + missing user Start Menu .lnk
  await writeFile(pubDeskLnk, "dead-pub-desk", "utf8");
  fakeLinks.set(pubDeskLnk, { target: path.join(dir, "Program Files", "LocalMCP", "LocalMCP.exe") });
  await writeFile(pubSmLnk, "dead-pub-sm", "utf8");
  fakeLinks.set(pubSmLnk, { target: path.join(dir, "Program Files", "LocalMCP", "LocalMCP.exe") });
  await writeFile(userDeskLnk, "appsfolder-pidl", "utf8");
  fakeLinks.set(userDeskLnk, "THROW_APPSFOLDER");

  const res1 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });

  assert.equal(res1.healed, true);
  assert.equal(existsSync(pubDeskLnk), false);
  assert.equal(existsSync(pubSmLnk), false);
  assert.equal(existsSync(userSmLnk), true);
  assert.equal(existsSync(userDeskLnk), true);
  assert.equal(fakeLinks.get(userSmLnk).target, canonicalExe);
  assert.equal(fakeLinks.get(userDeskLnk).target, canonicalExe);

  // Case 2: Subsequent boot with healthy shortcuts is a no-op; if user intentionally deletes healthy desktop shortcut, do not recreate it
  const res2 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });
  assert.equal(res2.healed, false);

  await rm(userDeskLnk, { force: true });
  fakeLinks.delete(userDeskLnk);
  const res3 = hu.healWindowsInstalledShortcuts({
    execPath: canonicalExe,
    platform: "win32",
    env: { LOCALAPPDATA: localAppData },
    shellApi: fakeShell,
    dirs: { userDesktopDir, userProgramsDir, publicDesktopDir, publicProgramsDir },
  });
  assert.equal(res3.healed, false);
  assert.equal(existsSync(userDeskLnk), false);
  assert.equal(existsSync(userSmLnk), true);
});

test("security hardening: path guards, Zip Slip blocking, fail-closed SHA-256, rollout/killSwitch/circuit, and LKG rollback", async t => {
  const dir = await temporary(t);
  const { verifyBinaryHeader } = await import("../../desktop/build/release-bins.cjs").then((m) => m.default || m);

  // 1. Path guards block roots, shallow paths, user Downloads/Desktop/AppData, and symlink dirs
  const fakeHome = path.join(dir, "Users", "alice");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  const fakeDesktop = path.join(fakeHome, "Desktop");
  const fakeAppData = path.join(fakeHome, "AppData", "Roaming");
  await mkdir(fakeDownloads, { recursive: true });
  await mkdir(fakeDesktop, { recursive: true });
  await mkdir(fakeAppData, { recursive: true });

  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("C:\\", { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("/", { platform: "darwin", homedir: "/Users/alice" }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot("/Applications", { platform: "darwin", homedir: "/Users/alice" }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeDownloads, { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeDesktop, { platform: "win32", homedir: fakeHome }), true);
  assert.equal(hotUpdater.isProtectedSystemOrUserRoot(fakeAppData, { platform: "win32", homedir: fakeHome }), true);

  assert.equal(
    hotUpdater.validateSafeInstallDir(fakeDownloads, { expectedMode: "portable", platform: "win32", homedir: fakeHome }).ok,
    false
  );
  const badPortableDir = path.join(dir, "RandomUserProject");
  await mkdir(badPortableDir, { recursive: true });
  const badPortableCheck = hotUpdater.validateSafeInstallDir(badPortableDir, {
    expectedMode: "portable",
    requireExistingMarkers: true,
    platform: "win32",
    homedir: fakeHome,
  });
  assert.equal(badPortableCheck.ok, false);
  assert.equal(badPortableCheck.reason, "missing_portable_markers");
  const goodPortableDir = path.join(dir, "Apps", "LocalMCP-Portable");
  await mkdir(path.join(goodPortableDir, "resources", "app"), { recursive: true });
  await writeFile(path.join(goodPortableDir, "portable.flag"), "portable=1\n");
  await writeFile(path.join(goodPortableDir, "LocalMCP.exe"), "MZ");
  await writeFile(path.join(goodPortableDir, "resources", "app", "package.json"), "{}");
  assert.equal(
    hotUpdater.validateSafeInstallDir(goodPortableDir, {
      expectedMode: "portable",
      requireExistingMarkers: true,
      platform: "win32",
      homedir: fakeHome,
    }).ok,
    true
  );

  assert.equal(hotUpdater.validateSafeDataDir(fakeAppData, { platform: "win32", homedir: fakeHome }).ok, false);
  assert.equal(hotUpdater.validateSafeDataDir(path.join(dir, "MyRepo"), { platform: "win32", homedir: fakeHome }).ok, false);
  assert.equal(
    hotUpdater.validateSafeDataDir(path.join(fakeAppData, "local-mcp"), { platform: "win32", homedir: fakeHome }).ok,
    true
  );
  assert.equal(
    hotUpdater.validateSafeDataDir(path.join(goodPortableDir, "data"), {
      requireExistingMarkers: true,
      platform: "win32",
      homedir: fakeHome,
    }).ok,
    true
  );
  const macAppDir = path.join(dir, "Apps", "LocalMCP.app");
  await mkdir(path.join(macAppDir, "Contents", "MacOS"), { recursive: true });
  assert.equal(hotUpdater.validateSafeMacAppBundle("/Applications", { homedir: "/Users/alice" }).ok, false);
  assert.equal(hotUpdater.validateSafeMacAppBundle("/Applications/LocalMCP.app", { homedir: "/Users/alice" }).ok, true);
  assert.equal(hotUpdater.validateSafeMacAppBundle(macAppDir, { homedir: fakeHome, requireExisting: true }).ok, true);

  assert.throws(
    () =>
      hotUpdater.launchWindowsPortableUpdater({
        zipPath: path.join(dir, "u.zip"),
        installDir: fakeDownloads,
        env: { USERPROFILE: fakeHome },
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe portable installDir/i
  );
  assert.throws(
    () =>
      hotUpdater.launchWindowsUninstallScript({
        installDir: goodPortableDir,
        dataDir: fakeAppData,
        purgeAllData: true,
        env: { USERPROFILE: fakeHome, APPDATA: fakeAppData },
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe uninstall dataDir/i
  );
  assert.throws(
    () =>
      hotUpdater.launchMacUninstallScript({
        appBundlePath: "/Applications",
        dataDir: "/Users/alice",
        purgeAllData: true,
        spawnFn: () => ({ unref() {} }),
        tmpDir: dir,
      }),
    /unsafe macOS uninstall appBundlePath/i
  );

  // 2. Zip Slip & absolute/drive entry validation
  const stageRoot = path.join(dir, "stage");
  assert.equal(hotUpdater.validateArchiveEntryPath("../../evil.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("sub/../../evil.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("/etc/passwd", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("C:\\Windows\\system.ini", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("a\0b.txt", stageRoot).ok, false);
  assert.equal(hotUpdater.validateArchiveEntryPath("LocalMCP/resources/app/package.json", stageRoot).ok, true);

  // 3. Fail-closed SHA-256 verification, sha256Map preservation across sources, rollout & killSwitch, circuit breaker
  const payload = Buffer.alloc(64 * 1024, 0x5a);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const platAsset = process.platform === "darwin" ? "LocalMCP-8.8.8-mac-arm64.zip" : "LocalMCP-8.8.8-win-x64.msi";
  let mode = "no_sums";
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/gh-release") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v8.8.8",
          html_url: srvOrigin + "/release",
          body: "- release note",
          assets: [
            {
              name: platAsset,
              browser_download_url: `${srvOrigin}/${platAsset}`,
              size: payload.length,
              digest: `sha256:${validSha}`,
            },
          ],
        })
      );
      return;
    }
    if (req.url === "/manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "8.8.8",
          ...(mode === "kill_switch" ? { killSwitch: true } : {}),
          ...(mode === "rollout_zero" ? { rolloutPercent: 0 } : {}),
          ...(mode === "blocked_ver" ? { blockedVersions: ["8.8.8"] } : {}),
          notesI18n: { zh: ["中文"], en: ["EN"], ja: ["JA"] },
          releasePage: srvOrigin + "/release",
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-8.8.8-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-8.8.8-mac-arm64.zip`,
          },
        })
      );
      return;
    }
    if (req.url === `/${platAsset}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      res.writeHead(200, { "content-length": String(payload.length) }).end(payload);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const failClosedDir = path.join(dir, "fail-closed-data");
  const mgrNoSums = new RuntimeManager(root, {
    dataDir: failClosedDir,
    isBundled: true,
    mode: "installed",
    updateSources: [srvOrigin + "/manifest.json"],
    allowLoopbackPatchForTests: true,
  });
  t.after(() => mgrNoSums.dispose());
  await mgrNoSums.checkForUpdates({ silent: false });
  await assert.rejects(() => mgrNoSums.downloadAndPrepareUpdate(), /SHA-256/);
  assert.equal(existsSync(path.join(mgrNoSums.downloadsDir, platAsset)), false);

  // When GitHub release + manifest.json merge, sha256Map from gh-release must NOT be wiped by manifest.json
  mgrNoSums.updateSources = [srvOrigin + "/gh-release", srvOrigin + "/manifest.json"];
  const mergedUpd = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(mergedUpd.sha256Map[platAsset], validSha);
  const dlOk = await mgrNoSums.downloadAndPrepareUpdate();
  assert.equal(dlOk.sha256, validSha);

  // Stale .verified.json lacking expectedShaVerified: true must be rejected by hasVerifiedFullInstaller
  const verifiedJsonPath = path.join(mgrNoSums.downloadsDir, `${platAsset}.verified.json`);
  const parsedV = JSON.parse(await readFile(verifiedJsonPath, "utf8"));
  delete parsedV.expectedShaVerified;
  await writeFile(verifiedJsonPath, JSON.stringify(parsedV), "utf8");
  assert.equal(mgrNoSums.hasVerifiedFullInstaller("8.8.8", `${srvOrigin}/${platAsset}`, mergedUpd.sha256Map), false);

  // Kill Switch & rollout & circuit breaker gates
  mode = "kill_switch";
  const killed = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(killed.killSwitch, true);
  assert.equal(killed.hasUpdate, false);
  assert.equal(killed.readyToApply, false);

  mode = "rollout_zero";
  const zeroRoll = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(zeroRoll.hasUpdate, true);
  assert.equal(zeroRoll.rolloutAllowed, false);
  const skippedRoll = await mgrNoSums.prepareFullUpdateIfCompatible({ silent: true });
  assert.equal(skippedRoll.mode, "skipped");

  mode = "blocked_ver";
  const blockedVer = await mgrNoSums.checkForUpdates({ silent: false });
  assert.equal(blockedVer.hasUpdate, false);

  // Circuit breaker backoff & 3-strike open
  const circuitDir = path.join(dir, "circuit-data");
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0").blocked, false);
  const f1 = hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err1", { nowMs: 1_000_000 });
  assert.equal(f1.circuitOpen, false);
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0", { nowMs: 1_001_000 }).blocked, true);
  hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err2", { nowMs: 2_000_000 });
  const f3 = hotUpdater.recordUpdateApplyFailure(circuitDir, "9.0.0", "err3", { nowMs: 3_000_000 });
  assert.equal(f3.circuitOpen, true);
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0", { nowMs: 9_999_999_999 }).circuitOpen, true);
  hotUpdater.recordUpdateApplySuccess(circuitDir, "9.0.0");
  assert.equal(hotUpdater.isUpdateBlockedByCircuit(circuitDir, "9.0.0").blocked, false);

  // Binary format header validator rejects junk/HTML payloads and accepts PE x64
  const badBin = path.join(dir, "bad.exe");
  await writeFile(badBin, "<html>502 Bad Gateway</html>");
  assert.equal(verifyBinaryHeader(badBin, "win32", "x64"), false);
  const peHeader = Buffer.alloc(128, 0);
  peHeader[0] = 0x4d;
  peHeader[1] = 0x5a;
  peHeader.writeUInt32LE(64, 0x3c);
  peHeader.write("PE\0\0", 64, "ascii");
  peHeader.writeUInt16LE(0x8664, 68);
  const goodPe = path.join(dir, "good.exe");
  await writeFile(goodPe, peHeader);
  assert.equal(verifyBinaryHeader(goodPe, "win32", "x64"), true);
  assert.equal(verifyBinaryHeader(goodPe, "win32", "arm64"), false);

  // 4. Windows fault-injection tests: AST check, Zip Slip rejection, Junction safety, & LKG rollback simulation
  if (process.platform === "win32") {
    const astCmd = "$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:F,[ref]$null,[ref]$e);if($e.Count -gt 0){$e|ForEach-Object{Write-Error ($_.Message)};exit 1}";
    for (const [name, src] of [
      ["winSilent", hotUpdater.buildWindowsSilentUpdateScript()],
      ["winPortable", hotUpdater.buildWindowsPortableUpdateScript()],
      ["winFastSwap", hotUpdater.buildWindowsFastSwapScript()],
      ["winOverlay", hotUpdater.buildWinCutoverOverlayPs()],
      ["winUninstall", hotUpdater.buildWindowsUninstallScript()],
    ]) {
      const f = path.join(dir, `ast-${name}.ps1`);
      await writeFile(f, "\uFEFF" + src + "\r\n", "utf8");
      execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", astCmd], {
        env: { ...process.env, F: f },
      });
    }

    // Fault-injection A: Real PowerShell Zip Slip detection blocks ../../evil.txt
    const zipSlipFile = path.join(dir, "slip.zip");
    const escapeSentinel = path.join(dir, "escaped-sentinel.txt");
    await writeFile(
      zipSlipFile,
      buildRawTestZipBuffer([
        { name: "../../escaped-sentinel.txt", data: "PWNED" },
        { name: "LocalMCP.exe", data: "MZ" },
      ])
    );
    const slipStage = path.join(dir, "slip-stage");
    const slipScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `$stageDir = '${slipStage.replace(/'/g, "''")}'`,
      `$zipPath = '${zipSlipFile.replace(/'/g, "''")}'`,
      "New-Item -ItemType Directory -Force -Path $stageDir | Out-Null",
      "$stagePrefix = [System.IO.Path]::GetFullPath($stageDir).TrimEnd('\\') + '\\'",
      "$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)",
      "try {",
      "  foreach ($entry in $zip.Entries) {",
      "    $rawName = [string]$entry.FullName",
      "    if ($rawName.Contains('..') -or $rawName.StartsWith('/') -or $rawName.StartsWith('\\') -or ($rawName -match '^[A-Za-z]:')) { throw \"ZIP_SLIP_BLOCKED:$rawName\" }",
      "    $destFile = [System.IO.Path]::GetFullPath((Join-Path $stageDir ($rawName.Replace('/', '\\').TrimStart('\\'))))",
      "    if (-not $destFile.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw \"ZIP_SLIP_BLOCKED:$rawName\" }",
      "  }",
      "} finally { $zip.Dispose() }",
    ].join("\r\n");
    const slipPs1 = path.join(dir, "slip-check.ps1");
    await writeFile(slipPs1, "\uFEFF" + slipScript + "\r\n", "utf8");
    assert.throws(
      () => execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", slipPs1], { stdio: "pipe" }),
      /ZIP_SLIP_BLOCKED/
    );
    assert.equal(existsSync(escapeSentinel), false);

    // Fault-injection B: win-uninstall-cleanup.ps1 Remove-SafeDirectoryTree preserves junction targets
    const jTarget = path.join(dir, "junction-target");
    const jDataRoot = path.join(dir, "fake-appdata", "local-mcp");
    const jHotDir = path.join(jDataRoot, ".mcp-artifacts", "hot-update", "v0.1.0");
    await mkdir(jTarget, { recursive: true });
    await writeFile(path.join(jTarget, "important.txt"), "MUST_SURVIVE", "utf8");
    await mkdir(jHotDir, { recursive: true });
    await symlink(jTarget, path.join(jHotDir, "node_modules"), "junction");

    const cleanupSrc = await readFile(path.join(root, "desktop", "win-uninstall-cleanup.ps1"), "utf8");
    const funcExtract = cleanupSrc.slice(
      cleanupSrc.indexOf("function Remove-ReparseDir"),
      cleanupSrc.indexOf("$appData = [Environment]")
    );
    const jTestPs1 = path.join(dir, "jtest.ps1");
    await writeFile(
      jTestPs1,
      "\uFEFF" +
        funcExtract +
        `\r\nRemove-SafeDirectoryTree -TargetPath '${path.join(jDataRoot, ".mcp-artifacts", "hot-update").replace(/'/g, "''")}' -ExpectedParent '${jDataRoot.replace(/'/g, "''")}'\r\n`,
      "utf8"
    );
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", jTestPs1]);
    assert.equal(existsSync(path.join(jDataRoot, ".mcp-artifacts", "hot-update")), false);
    assert.equal(await readFile(path.join(jTarget, "important.txt"), "utf8"), "MUST_SURVIVE");

    // Fault-injection C: Portable LKG rollback restores working app when staged LocalMCP.exe fails --smoke-test
    const portDir = path.join(dir, "InstalledPortable", "LocalMCP");
    await mkdir(path.join(portDir, "resources", "app", "desktop"), { recursive: true });
    await mkdir(path.join(portDir, "data", ".mcp-artifacts"), { recursive: true });
    await writeFile(path.join(portDir, "portable.flag"), "portable=1\n");
    await writeFile(path.join(portDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.6" }));
    await writeFile(path.join(portDir, "resources", "app", "desktop", "main.cjs"), "// LKG");
    await writeFile(path.join(portDir, "data", "user-note.txt"), "KEEP_USER_DATA");
    await writeFile(path.join(portDir, "LocalMCP.exe"), "LKG_BINARY_CONTENT");
    const badZipPath = path.join(dir, "bad-portable.zip");
    const nodeExeBytes = await readFile(process.execPath);
    await writeFile(
      badZipPath,
      buildRawTestZipBuffer([
        { name: "LocalMCP.exe", data: nodeExeBytes },
        { name: "portable.flag", data: "portable=1\n" },
        { name: "resources/app/package.json", data: '{"version":"9.9.9"}' },
        { name: "resources/app/desktop/main.cjs", data: "throw new Error('broken');" },
      ])
    );
    const portUpdPs1 = path.join(dir, "run-port-lkg.ps1");
    await writeFile(portUpdPs1, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", portUpdPs1], {
      env: {
        ...process.env,
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: badZipPath,
        __MCP_UPD_INSTALL_DIR: portDir,
        __MCP_UPD_VERSION: "9.9.9",
        __MCP_UPD_ARGS_JSON: "[]",
        __MCP_UPD_SKIP_RELAUNCH: "1",
      },
    });
    assert.equal(await readFile(path.join(portDir, "LocalMCP.exe"), "utf8"), "LKG_BINARY_CONTENT");
    assert.equal(await readFile(path.join(portDir, "data", "user-note.txt"), "utf8"), "KEEP_USER_DATA");
    const circAfterLkg = hotUpdater.readUpdateCircuitState(path.join(portDir, "data"));
    assert.equal(circAfterLkg.versions["9.0.0"]?.failedAttempts || 0, 0);
    assert.equal(circAfterLkg.versions["9.9.9"]?.failedAttempts, 1);

    // Fault-injection D: Portable updater refuses to wipe a directory missing portable.flag (e.g., flat Downloads extraction)
    const unsafeUserDir = path.join(dir, "FlatUserFolder", "ExtractedHere");
    await mkdir(path.join(unsafeUserDir, "resources", "app"), { recursive: true });
    await writeFile(path.join(unsafeUserDir, "LocalMCP.exe"), "EXE");
    await writeFile(path.join(unsafeUserDir, "resources", "app", "package.json"), "{}");
    await writeFile(path.join(unsafeUserDir, "important-tax-return.pdf"), "USER_PERSONAL_FILE");
    await writeFile(badZipPath, buildRawTestZipBuffer([{ name: "LocalMCP.exe", data: nodeExeBytes }]));
    await writeFile(portUpdPs1, "\uFEFF" + hotUpdater.buildWindowsPortableUpdateScript() + "\r\n", "utf8");
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", portUpdPs1], {
      env: {
        ...process.env,
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: badZipPath,
        __MCP_UPD_INSTALL_DIR: unsafeUserDir,
        __MCP_UPD_VERSION: "9.9.10",
        __MCP_UPD_ARGS_JSON: "[]",
        __MCP_UPD_SKIP_RELAUNCH: "1",
      },
    });
    assert.equal(await readFile(path.join(unsafeUserDir, "important-tax-return.pdf"), "utf8"), "USER_PERSONAL_FILE");
  }
});

test("unified update state machine, compact release digest, emit-once agent notice, active-task restart guard, and justUpdated receipt", async (t) => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const updateState = req("../../src/core/update-state.cjs");
  const hu = req("../../desktop/hot-updater.cjs");
  const { writeCachedUpdateState } = await import("../../src/core/updater-client.js");

  // 1. State machine derivation covers all 8 states cleanly
  assert.equal(updateState.deriveUpdateState({ policy: "disabled", hasUpdate: true, readyToApply: true }), "disabled");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", verifying: true, downloading: true }), "verifying");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", downloading: true, checking: true }), "downloading");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", checking: true }), "checking");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", hasUpdate: true, readyToApply: true }), "ready_to_restart");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart", error: "network fail" }), "error");
  assert.equal(updateState.deriveUpdateState({ policy: "notify_only", hasUpdate: true }), "available");
  assert.equal(updateState.deriveUpdateState({ policy: "auto_hot_notify_restart" }), "idle");

  // 2. Release digest strips install scripts / tables / SHA-256 and caps highlights at 3 with urgency detection
  const messyBody = [
    "| Platform | Download | Notes |",
    "| :--- | :--- | :--- |",
    "| Windows | [Setup](https://example.com/a.msi) | x64 |",
    "",
    "```powershell",
    "irm https://example.com/install.ps1 | iex",
    "```",
    "",
    "<details><summary><b>English — Release Notes</b></summary>",
    "",
    "- **Security fix (CVE-2026-9999)**: prevent path escape in archive extractors.",
    "- Feature 2: add unified update state machine across Desktop, Web UI, and MCP.",
    "- Feature 3: add active task guard before restart.",
    "- Feature 4: extra bullet that must be truncated beyond 3 highlights.",
    "- Feature 5: another extra bullet.",
    "",
    "</details>",
    "",
    "### SHA-256 Checksums",
    "deadbeef LocalMCP.msi",
  ].join("\n");

  const digest = updateState.extractReleaseDigest({
    rawBody: messyBody,
    publishedAt: "2026-12-11T00:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.9.9",
    uiLanguage: "en",
  });
  assert.equal(digest.urgency, "security");
  assert.equal(digest.highlights.length, 3);
  assert.ok(digest.summary.length > 0 && digest.summary.length <= 140);
  assert.ok(!digest.highlights.some((h) => h.includes("irm ") || h.includes("deadbeef") || h.includes("Feature 4")));
  assert.equal(digest.publishedAt, "2026-12-11T00:00:00Z");
  assert.equal(digest.releaseUrl, "https://github.com/ssesweb/local-mcp/releases/tag/v9.9.9");

  // 3. Emit-once triple gate, higher-version re-trigger, and hard mute / disabled guards
  const sandbox = await temporary(t);
  const config = createRuntimeConfig({
    cwd: sandbox,
    env: {
      SECRET_KEY: "update-notice-test-secret",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: sandbox,
      UI_LANGUAGE: "en",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const agentHub = createAgentHub({
    baseDir: config.state.artifactDir,
    defaultCwd: sandbox,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => path.resolve(c || sandbox),
    providers: new Map(),
  });
  t.after(() => agentHub.close?.());
  const registry = createToolRegistry({ config, auth, audit, agentHub });
  const authCtx = { kind: "secret-key", caller: { id: "codex:notice-test" } };

  const sampleFile = path.join(sandbox, "hello.txt");
  await writeFile(sampleFile, "exact-raw-file-body", "utf8");

  // No update cached -> zero _updateNotice
  const cleanRead = await registry.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(cleanRead.content.length, 1);
  assert.equal(cleanRead.content[0].text, "exact-raw-file-body");
  assert.equal(cleanRead.structuredContent._updateNotice, undefined);

  // Publish v9.1.0 available -> first tool call (read_file) emits _updateNotice once without altering content[0].text
  const curVer = config.state.version;
  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.1.0",
    hasUpdate: true,
    readyToApply: false,
    updateMode: "full",
    summary: "Compact update summary",
    highlights: ["Highlight A", "Highlight B"],
    urgency: "normal",
    publishedAt: "2026-12-11T01:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.1.0",
    checkedAt: new Date().toISOString(),
  });

  const firstRead = await registry.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(firstRead.content[0].text, "exact-raw-file-body");
  assert.equal(firstRead.content.length, 2);
  assert.match(firstRead.content[1].text, /9\.1\.0/);
  assert.equal(firstRead.structuredContent._updateNotice.version, "9.1.0");
  assert.equal(firstRead.structuredContent._updateNotice.state, "available");

  // Second tool call in same OR brand-new registry instance -> NEVER emits again for 9.1.0
  const secondStatus = await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(secondStatus.structuredContent._updateNotice, undefined);
  assert.equal(secondStatus.structuredContent.update.lastNotifiedVersion, "9.1.0");

  const freshRegistry = createToolRegistry({ config, auth, audit, agentHub });
  const newSessionCall = await freshRegistry.callTool({ params: { name: "localmcp_info", arguments: { action: "info" } } }, authCtx);
  assert.equal(newSessionCall.structuredContent._updateNotice, undefined);

  // Remote publishes higher version 9.2.0 -> re-triggers exactly once
  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.2.0",
    hasUpdate: true,
    readyToApply: true,
    updateMode: "full",
    summary: "Security hotfix 9.2.0",
    highlights: ["Security fix"],
    urgency: "security",
    publishedAt: "2026-12-11T02:00:00Z",
    releaseUrl: "https://github.com/ssesweb/local-mcp/releases/tag/v9.2.0",
    checkedAt: new Date().toISOString(),
  });
  const bumpStatus = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(bumpStatus.structuredContent._updateNotice.version, "9.2.0");
  assert.equal(bumpStatus.structuredContent._updateNotice.state, "ready_to_restart");
  assert.equal(bumpStatus.structuredContent._updateNotice.urgency, "security");

  const afterBump = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(afterBump.structuredContent._updateNotice, undefined);

  // Mute notify_agent_on_update=false -> higher version 9.3.0 must NOT trigger _updateNotice
  const mutedRes = (
    await freshRegistry.callTool(
      { params: { name: "localmcp_info", arguments: { action: "configure", notify_agent_on_update: false } } },
      authCtx
    )
  ).structuredContent;
  assert.equal(mutedRes.notifyAgentOnUpdate, false);

  writeCachedUpdateState(config.state.artifactDir, {
    currentVersion: curVer,
    latestVersion: "9.3.0",
    hasUpdate: true,
    readyToApply: false,
    updateMode: "full",
    summary: "Feature 9.3.0",
    highlights: ["Item 1"],
  });
  const mutedCheck = await freshRegistry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx);
  assert.equal(mutedCheck.structuredContent._updateNotice, undefined);

  // policy=disabled -> blocks unforced check/apply, hides update in status and /api/ui/update-status
  const disabledCfg = (
    await freshRegistry.callTool(
      { params: { name: "localmcp_info", arguments: { action: "configure", policy: "disabled", notify_agent_on_update: true } } },
      authCtx
    )
  ).structuredContent;
  assert.equal(disabledCfg.policy, "disabled");
  assert.equal(disabledCfg.state, "disabled");
  assert.equal(disabledCfg._updateNotice, undefined);

  const disabledCheck = (
    await freshRegistry.callTool({ params: { name: "localmcp_info", arguments: { action: "check" } } }, authCtx)
  ).structuredContent;
  assert.equal(disabledCheck.blocked, true);
  assert.equal(disabledCheck.reason, "updates_disabled");
  assert.equal(disabledCheck._updateNotice, undefined);

  // Re-enable to notify_only and verify /api/ui/update-status + /api/ui/bootstrap
  await freshRegistry.callTool(
    { params: { name: "localmcp_info", arguments: { action: "configure", policy: "notify_only" } } },
    authCtx
  );
  const { createUiRouter } = await import("../../src/ui/api.js");
  const uiRouter = createUiRouter({ config, auth, audit, agentHub });
  t.after(() => uiRouter.close());
  const uiSrv = createHttpServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void uiRouter.handle(req, res, u);
  });
  await new Promise((r) => uiSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    uiSrv.closeAllConnections?.();
    uiSrv.close();
  });
  const uiOrigin = `http://127.0.0.1:${uiSrv.address().port}`;
  const updApiRes = await fetch(`${uiOrigin}/api/ui/update-status`);
  assert.equal(updApiRes.status, 200);
  const updApiJson = await updApiRes.json();
  assert.equal(updApiJson.ok, true);
  assert.equal(updApiJson.policy, "notify_only");
  assert.equal(updApiJson.state, "available");
  assert.equal(updApiJson.updateInfo.latestVersion, "9.3.0");

  // When policy is disabled, /api/ui/bootstrap and /api/ui/update-status both reflect disabled with hasUpdate=false
  await freshRegistry.callTool(
    { params: { name: "localmcp_info", arguments: { action: "configure", policy: "disabled" } } },
    authCtx
  );
  const disabledUiRes = await fetch(`${uiOrigin}/api/ui/update-status`);
  const disabledUiJson = await disabledUiRes.json();
  assert.equal(disabledUiJson.policy, "disabled");
  assert.equal(disabledUiJson.state, "disabled");
  assert.equal(disabledUiJson.updateInfo.hasUpdate, false);
  const disabledBootJson = await (await fetch(`${uiOrigin}/api/ui/bootstrap`)).json();
  assert.equal(disabledBootJson.updateStatus.state, "disabled");

  // 4. Active task protection & RuntimeManager verifying -> ready_to_restart + post-update justUpdated receipt
  const payloadBytes = Buffer.alloc(128 * 1024, 0x33);
  const payloadSha = createHash("sha256").update(payloadBytes).digest("hex");
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.1-mac-arm64.zip" : "LocalMCP-9.9.1-win-x64.msi";
  let srvOrigin = "";
  const mockSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.1",
          releasedAt: "2026-12-11T05:00:00Z",
          notes: ["Fix active task restart protection", "Compact release summary"],
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.1-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.1-mac-arm64.zip`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${payloadSha}  LocalMCP-9.9.1-win-x64.msi\n${payloadSha}  LocalMCP-9.9.1-mac-arm64.zip\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(payloadBytes.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payloadBytes.length) }).end(payloadBytes);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    mockSrv.closeAllConnections?.();
    mockSrv.close();
  });
  srvOrigin = `http://127.0.0.1:${mockSrv.address().port}`;

  const desktopDataDir = path.join(sandbox, "desktop-rt");
  const manager = new RuntimeManager(root, {
    dataDir: desktopDataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", language: "en", allowedRoots: [desktopDataDir] });

  const observedStates = [];
  manager.on("state", (snap) => {
    if (snap?.updateState && observedStates[observedStates.length - 1] !== snap.updateState) {
      observedStates.push(snap.updateState);
    }
  });
  const applyEvents = [];
  manager.on("request-full-apply", (prep) => applyEvents.push(prep));

  try {
    const rtState = await manager.startSession();
    assert.equal(rtState.phase, "connected", rtState.errorMessage);
    const mcpUrl = `http://127.0.0.1:${rtState.sessionPort}/mcp`;
    const callDesktopMcp = async (name, args = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result.structuredContent;
    };

    // Create a running task in real agent-hub/tasks/<id>/meta.json
    const activeHub = createAgentHub({
      baseDir: manager.artifactDir,
      defaultCwd: desktopDataDir,
      providers: new Map(),
    });
    const activeTask = activeHub.store.createTask({
      engine: "antigravity",
      targetAgent: "ag:11111111-1111-1111-1111-111111111111",
      status: "working",
      statusMessage: "Running background task",
    });

    const offPeak = new Date(2026, 11, 11, 3, 30, 0);
    const idleCheck = hu.isSafeIdleWindow({
      dataDir: desktopDataDir,
      startedAtMs: offPeak.getTime() - 20 * 60 * 1000,
      isWindowActive: false,
      now: offPeak,
    });
    assert.equal(idleCheck.safe, false);
    assert.equal(idleCheck.reason, "active_agent_task");
    assert.equal(idleCheck.activeTaskCount, 1);

    // Unforced apply downloads & verifies, transitions through verifying -> ready_to_restart, then defers restart!
    const deferredApply = await callDesktopMcp("localmcp_info", { action: "apply" });
    assert.equal(deferredApply.deferred, true);
    assert.equal(deferredApply.reason, "active_agent_tasks_running");
    assert.equal(deferredApply.state, "ready_to_restart");
    assert.equal(deferredApply.activeTaskCount, 1);
    assert.equal(applyEvents.length, 0);
    assert.ok(observedStates.includes("checking"));
    assert.ok(observedStates.includes("downloading"));
    assert.ok(observedStates.includes("verifying"));
    assert.ok(observedStates.includes("ready_to_restart"));

    // Mark task completed -> activeTaskCount drops to 0 and apply succeeds
    activeHub.store.updateTask(activeTask.taskId, { status: "completed" });
    const postCompleteApply = await callDesktopMcp("localmcp_info", { action: "apply" });
    assert.equal(postCompleteApply.ok, true);
    assert.equal(postCompleteApply.mode, "full-installer");
    for (let i = 0; i < 30 && applyEvents.length === 0; i += 1) await delay(50);
    assert.equal(applyEvents.length, 1);

    // Post-update marker & once-per-version justUpdated receipt
    hu.writePostUpdateMarker(desktopDataDir, {
      targetVersion: manager.appVersion,
      previousVersion: "0.2.5",
      summary: "Upgraded cleanly",
      highlights: ["Highlight 1", "Highlight 2"],
      releaseUrl: "https://github.com/ssesweb/local-mcp/releases/latest",
    });
    const marker = hu.consumePostUpdateMarker(desktopDataDir);
    assert.ok(marker);
    manager.recordPostUpdateSuccess(marker);

    const firstReceiptStatus = await callDesktopMcp("computer_status", {});
    assert.equal(firstReceiptStatus.update.justUpdated.version, manager.appVersion);
    assert.equal(firstReceiptStatus.update.justUpdated.previousVersion, "0.2.5");
    assert.deepEqual(firstReceiptStatus.update.justUpdated.highlights, ["Highlight 1", "Highlight 2"]);

    const secondReceiptStatus = await callDesktopMcp("computer_status", {});
    assert.equal(secondReceiptStatus.update.justUpdated, null);
  } finally {
    await manager.dispose();
  }
});

test("downloadAndPrepareUpdate single-flight lock prevents dual-stream progress regression and mid-stream checkForUpdates clobbering", async t => {
  const dataDir = await temporary(t);
  const totalBytes = 256 * 1024;
  const payload = Buffer.alloc(totalBytes, 0x5a);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.10-mac-arm64.zip" : "LocalMCP-9.9.10-win-x64.msi";

  let srvOrigin = "";
  let installerGetCount = 0;
  let midStreamCheckStarted = false;
  let midStreamCheckPromise = null;
  let midStreamSilentPrepPromise = null;
  let managerRef = null;

  const srv = createHttpServer(async (req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.10",
          notes: ["Single-flight update download test"],
          notesI18n: { zh: ["并发锁测试"], en: ["Single-flight test"], ja: ["同時実行ロック試験"] },
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.10-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.10-mac-arm64.zip`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${validSha}  LocalMCP-9.9.10-win-x64.msi\n${validSha}  LocalMCP-9.9.10-mac-arm64.zip\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      installerGetCount += 1;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
        "accept-ranges": "bytes",
        etag: '"single-flight-v1"',
      });
      const chunkSize = 32 * 1024;
      for (let off = 0; off < payload.length; off += chunkSize) {
        if (res.destroyed) return;
        res.write(payload.subarray(off, Math.min(payload.length, off + chunkSize)));
        if (off >= chunkSize && !midStreamCheckStarted && managerRef) {
          midStreamCheckStarted = true;
          midStreamCheckPromise = managerRef.checkForUpdates({ silent: true });
          midStreamSilentPrepPromise = managerRef.prepareFullUpdateIfCompatible({ silent: true });
        }
        await delay(20);
      }
      res.end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  managerRef = manager;
  t.after(() => manager.dispose());

  const observedBytes = [];
  const observedPct = [];
  manager.on("state", (snap) => {
    const info = snap?.updateInfo;
    if (info?.downloading) {
      observedBytes.push(Number(info.downloadedBytes) || 0);
      observedPct.push(Number(info.downloadProgress) || 0);
    }
  });

  await manager.checkForUpdates({ silent: false });
  const p1 = manager.downloadAndPrepareUpdate();
  const p2 = manager.downloadAndPrepareUpdate();
  assert.equal(p1, p2, "concurrent downloadAndPrepareUpdate calls must reuse single-flight promise");

  await delay(30);
  const p3 = manager.downloadAndPrepareUpdate();
  assert.equal(p3, p1, "mid-flight downloadAndPrepareUpdate call must reuse active promise");

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r1.sha256, validSha);
  assert.equal(r2.installerPath, r1.installerPath);
  assert.equal(installerGetCount, 1, "must open exactly one HTTP download stream");

  assert.ok(midStreamCheckStarted, "expected mid-stream checkForUpdates trigger");
  await midStreamCheckPromise;
  const silentPrepRes = await midStreamSilentPrepPromise;
  assert.equal(silentPrepRes.mode, "skipped");
  assert.equal(silentPrepRes.reason, "download_in_progress");

  assert.ok(observedBytes.length >= 2, "expected multiple download progress snapshots");
  for (let i = 1; i < observedBytes.length; i += 1) {
    assert.ok(
      observedBytes[i] >= observedBytes[i - 1],
      `downloadedBytes regressed from ${observedBytes[i - 1]} to ${observedBytes[i]}`
    );
    assert.ok(
      observedPct[i] >= observedPct[i - 1],
      `downloadProgress regressed from ${observedPct[i - 1]}% to ${observedPct[i]}%`
    );
  }
  assert.equal(manager.isDownloadActive(), false);
  assert.equal(manager.updateInfo.readyToApply, true);
});

test("cancelUpdateDownload immediately aborts active stream and retry sleep, resets state cleanly, and retains .part for resume", async t => {
  const dataDir = await temporary(t);
  const totalBytes = 256 * 1024;
  const payload = Buffer.alloc(totalBytes, 0x6b);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.11-mac-arm64.zip" : "LocalMCP-9.9.11-win-x64.msi";

  let srvOrigin = "";
  let mode = "pause_after_64k";
  let signalPauseReached = null;
  const pauseReached = new Promise((resolve) => {
    signalPauseReached = resolve;
  });
  let releasePausedReq = null;
  const observedRanges = [];

  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.9.11",
          notes: ["Cancel & resume test"],
          notesI18n: { zh: ["取消续传测试"], en: ["Cancel resume test"], ja: ["キャンセル再開試験"] },
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winSetup: `${srvOrigin}/LocalMCP-9.9.11-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.11-mac-arm64.zip`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${validSha}  LocalMCP-9.9.11-win-x64.msi\n${validSha}  LocalMCP-9.9.11-mac-arm64.zip\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(payload.length) }).end();
        return;
      }
      const rangeHeader = String(req.headers.range || "");
      observedRanges.push(rangeHeader);
      const m = rangeHeader.match(/^bytes=(\d+)-$/);
      const start = m ? Number(m[1]) : 0;

      if (mode === "pause_after_64k") {
        res.writeHead(start > 0 ? 206 : 200, {
          "content-type": "application/octet-stream",
          ...(start > 0
            ? {
                "content-length": String(payload.length - start),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              }
            : { "content-length": String(payload.length) }),
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.write(payload.subarray(start, Math.min(payload.length, start + 64 * 1024)));
        signalPauseReached?.();
        releasePausedReq = () => {
          try {
            res.destroy();
          } catch {}
        };
        req.on("close", () => {
          releasePausedReq = null;
        });
        return;
      }

      if (mode === "drop_for_retry") {
        res.writeHead(start > 0 ? 206 : 200, {
          "content-type": "application/octet-stream",
          ...(start > 0
            ? {
                "content-length": String(payload.length - start),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
              }
            : { "content-length": String(payload.length) }),
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.write(payload.subarray(start, Math.min(payload.length, start + 32 * 1024)));
        setTimeout(() => res.destroy(), 15);
        return;
      }

      if (start > 0) {
        const slice = payload.subarray(start);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "accept-ranges": "bytes",
          etag: '"cancel-etag-v1"',
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
        "accept-ranges": "bytes",
        etag: '"cancel-etag-v1"',
      });
      res.end(payload);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    releasePausedReq?.();
    srv.closeAllConnections?.();
    srv.close();
  });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const manager = new RuntimeManager(root, {
    dataDir,
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    downloadRetryDelaysMs: [15000],
  });
  t.after(() => manager.dispose());

  // Idle cancel is safe and idempotent
  const idleCancel = manager.cancelUpdateDownload();
  assert.equal(idleCancel.ok, true);
  assert.equal(idleCancel.cancelled, false);

  await manager.checkForUpdates({ silent: false });
  const destPath = path.join(manager.downloadsDir, assetName);
  const partPath = `${destPath}.part`;
  const metaPath = `${destPath}.part.meta.json`;

  // 1. Cancel mid-stream after >= 64KB written
  const dl1 = manager.downloadAndPrepareUpdate();
  await pauseReached;
  for (let i = 0; i < 40 && (!existsSync(partPath) || (await stat(partPath)).size < 64 * 1024); i++) {
    await delay(15);
  }

  let postCancelBadWrite = false;
  let recordingPostCancel = false;
  manager.on("state", (snap) => {
    if (!recordingPostCancel) return;
    const info = snap?.updateInfo;
    if (info?.downloading || info?.retrying || info?.verifying || info?.error) {
      postCancelBadWrite = true;
    }
  });

  const cancelRes = manager.cancelUpdateDownload();
  recordingPostCancel = true;
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(manager.updateInfo.downloading, false);
  assert.equal(manager.updateInfo.retrying, false);
  assert.equal(manager.updateInfo.verifying, false);
  assert.equal(manager.updateInfo.error, "");
  assert.equal(manager.updateInfo.downloadProgress, 0);
  assert.equal(manager.updateInfo.downloadedBytes, 0);
  assert.equal(manager.getSnapshot().updateState, "available");

  const dl1Res = await dl1;
  assert.equal(dl1Res.ok, false);
  assert.equal(dl1Res.cancelled, true);
  await delay(40);
  assert.equal(postCancelBadWrite, false, "cancelled stream must not write stale state or error");
  assert.equal(existsSync(partPath), true, ".part file must be retained after cancel");
  assert.equal(existsSync(metaPath), true, ".part.meta.json must be retained after cancel");
  assert.equal(existsSync(destPath), false);
  const partSizeAfterCancel1 = (await stat(partPath)).size;
  assert.ok(partSizeAfterCancel1 >= 64 * 1024 && partSizeAfterCancel1 < payload.length);

  // 2. Cancel during 15s retry backoff sleep interrupts immediately
  mode = "drop_for_retry";
  recordingPostCancel = false;
  let sawRetryingResolve = null;
  const sawRetrying = new Promise((resolve) => {
    sawRetryingResolve = resolve;
  });
  const onRetryState = (snap) => {
    if (snap?.updateInfo?.retrying) {
      sawRetryingResolve?.();
    }
  };
  manager.on("state", onRetryState);
  const dl2 = manager.downloadAndPrepareUpdate();
  await sawRetrying;
  manager.off("state", onRetryState);

  const t0 = Date.now();
  const cancelRetryRes = manager.cancelUpdateDownload();
  const dl2Res = await dl2;
  const cancelElapsedMs = Date.now() - t0;
  assert.equal(cancelRetryRes.cancelled, true);
  assert.equal(dl2Res.cancelled, true);
  assert.ok(cancelElapsedMs < 2000, `retry sleep cancel took too long: ${cancelElapsedMs}ms`);
  assert.equal(manager.updateInfo.retrying, false);
  assert.equal(manager.updateInfo.downloading, false);
  assert.equal(manager.updateInfo.error, "");
  assert.equal(existsSync(partPath), true);
  const partSizeAfterCancel2 = (await stat(partPath)).size;
  assert.ok(partSizeAfterCancel2 >= partSizeAfterCancel1);

  // 3. Cancel immediately followed by new download cleanly hands off via prevSettled and completes via Range 206
  mode = "pause_after_64k";
  const dlQuickCancel = manager.downloadAndPrepareUpdate();
  await delay(20);
  assert.equal(manager.cancelUpdateDownload().cancelled, true);
  mode = "serve_rest";
  const dl3Res = await manager.downloadAndPrepareUpdate();
  const quickCancelRes = await dlQuickCancel;
  assert.equal(quickCancelRes.cancelled, true);
  assert.equal(dl3Res.ok, true);
  assert.equal(dl3Res.sha256, validSha);
  const lastRangeMatch = String(observedRanges[observedRanges.length - 1] || "").match(/^bytes=(\d+)-$/);
  assert.ok(lastRangeMatch && Number(lastRangeMatch[1]) >= partSizeAfterCancel2);
  const finalBuf = await readFile(dl3Res.installerPath);
  assert.ok(finalBuf.equals(payload));
  assert.equal(existsSync(partPath), false);
  assert.equal(existsSync(metaPath), false);

  // 4. Desktop IPC, preload, and About UI contracts for cancelUpdateDownload and 262px grid alignment
  const preloadSrc = await readFile(path.join(root, "desktop", "preload.cjs"), "utf8");
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  const appJsxSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.ok(preloadSrc.includes("cancelUpdateDownload"));
  assert.ok(mainSrc.includes('case "cancelUpdateDownload"'));
  assert.ok(mainSrc.includes("if (prep?.cancelled)"));
  assert.ok(mainSrc.includes("this.runtime.isDownloadActive()"));
  assert.ok(appJsxSrc.includes("cancelUpdateDownload"));
  assert.ok(appJsxSrc.includes("dCopy.about.cancelDownloadBtn"));
  assert.ok(appJsxSrc.includes("if (res?.cancelled)"));
  assert.ok(appJsxSrc.includes("flex shrink-0 items-center gap-1.5"));
});

test("macOS in-process pre-staging rejects escaping symlinks/failed smoke without exiting, POSIX script syntax passes, and apply mutex blocks concurrent re-entry", async (t) => {
  const dir = await temporary(t);
  const outsideDir = await temporary(t);
  await writeFile(path.join(outsideDir, "secret.txt"), "do-not-escape", "utf8");

  // 1. assertNoEscapingSymlinks + prestageMacZipUpdate
  const fakeZip = path.join(dir, "LocalMCP-9.9.9-mac-arm64.zip");
  await writeFile(fakeZip, "PK-stub", "utf8");
  const stageGood = path.join(dir, "stage-good");
  const populateApp = async (targetDir, { withEscapingLink = false } = {}) => {
    const appDir = path.join(targetDir, "LocalMCP.app");
    await mkdir(path.join(appDir, "Contents", "MacOS"), { recursive: true });
    await mkdir(path.join(appDir, "Contents", "Resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(appDir, "Contents", "MacOS", "LocalMCP"), "#!/bin/sh\necho MCP_DESKTOP_SMOKE_OK:{\"version\":\"9.9.9\"}\n", "utf8");
    await writeFile(path.join(appDir, "Contents", "Resources", "app", "desktop", "main.cjs"), "// main\n", "utf8");
    if (withEscapingLink) {
      const linkDest = path.join(appDir, "Contents", "Resources", "escape-link");
      await symlink(outsideDir, linkDest, process.platform === "win32" ? "junction" : "dir");
    }
  };

  let xattrCalled = false;
  let smokeCalled = false;
  const goodRes = await hotUpdater.prestageMacZipUpdate({
    zipPath: fakeZip,
    stageDir: stageGood,
    execFileFn: async (bin, args) => {
      if (bin === "zipinfo") return { stdout: "LocalMCP.app/Contents/MacOS/LocalMCP\n" };
      if (bin === "/usr/bin/ditto") {
        await populateApp(args[args.length - 1], { withEscapingLink: false });
        return { stdout: "" };
      }
      if (bin === "/usr/bin/xattr") {
        xattrCalled = true;
        return { stdout: "" };
      }
      return { stdout: "" };
    },
    smokeCheckFn: async (appPath) => {
      smokeCalled = true;
      assert.ok(appPath.endsWith("LocalMCP.app"));
    },
  });
  assert.equal(goodRes.ok, true);
  assert.equal(xattrCalled, true);
  assert.equal(smokeCalled, true);
  assert.ok(existsSync(path.join(goodRes.stagedAppBundlePath, "Contents", "Resources", "app", "desktop", "main.cjs")));

  // Escaping symlink/junction must fail and clean staging dir
  const stageEscape = path.join(dir, "stage-escape");
  await assert.rejects(
    () =>
      hotUpdater.prestageMacZipUpdate({
        zipPath: fakeZip,
        stageDir: stageEscape,
        execFileFn: async (bin, args) => {
          if (bin === "zipinfo") return { stdout: "" };
          if (bin === "/usr/bin/ditto") {
            await populateApp(args[args.length - 1], { withEscapingLink: true });
          }
          return { stdout: "" };
        },
        smokeCheckFn: async () => {},
      }),
    /mac_invalid_bundle_or_symlink/
  );
  assert.equal(existsSync(stageEscape), false, "failed pre-staging must clean up staging folder");

  // 2. RuntimeManager keeps running on failed pre-staging, writes desktop-main.log + updateInfo.error, and preserves readyToApply=false
  let prestageShouldFail = true;
  let fakeZipBytes = Buffer.from("mac-update-zip-payload");
  let fakeZipSha = createHash("sha256").update(fakeZipBytes).digest("hex");
  const srv = createHttpServer((req, res) => {
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeZipSha}  LocalMCP-9.9.9-mac-arm64.zip\n`);
      return;
    }
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-length": String(fakeZipBytes.length),
    });
    res.end(fakeZipBytes);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));
  const srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const rtDir = path.join(dir, "rt-data");
  const mgr = new RuntimeManager(root, {
    dataDir: rtDir,
    enableMacPrestage: true,
    prestageMacZipFn: async ({ stageDir }) => {
      assert.equal(mgr.updateInfo.verifying, true, "verifying must remain true during in-process pre-staging");
      assert.equal(mgr.updateInfo.readyToApply, false, "readyToApply must stay false until pre-staging finishes");
      if (prestageShouldFail) {
        throw new Error("mac_pre_swap_smoke_failed: exit=1");
      }
      await populateApp(stageDir);
      return { ok: true, stageDir, stagedAppBundlePath: path.join(stageDir, "LocalMCP.app") };
    },
  });
  mgr.getTrustedReleaseHostRegex = () => /^http:\/\/127\.0\.0\.1:\d+\//;
  mgr.updateInfo = {
    ...mgr.updateInfo,
    hasUpdate: true,
    latestVersion: "9.9.9",
    updateMode: "full",
    expectedBytes: fakeZipBytes.length,
    downloadUrl: `${srvOrigin}/LocalMCP-9.9.9-mac-arm64.zip`,
    checksumsUrl: `${srvOrigin}/SHA256SUMS.txt`,
    sha256Map: { "LocalMCP-9.9.9-mac-arm64.zip": fakeZipSha },
  };
  try {
    await assert.rejects(() => mgr.downloadAndPrepareUpdate({ force: true }), /mac_pre_swap_smoke_failed/);
    assert.equal(mgr.disposed, false, "pre-staging failure must never shut down running app");
    assert.equal(mgr.updateInfo.readyToApply, false);
    assert.equal(mgr.updateInfo.verifying, false);
    assert.match(mgr.updateInfo.error, /mac_pre_swap_smoke_failed/);
    const mainLog = await readFile(mgr.mainLogPath, "utf8");
    assert.match(mainLog, /mac_pre_swap_smoke_failed/);

    prestageShouldFail = false;
    const okPrep = await mgr.downloadAndPrepareUpdate({ force: true });
    assert.equal(okPrep.ok, true);
    assert.equal(mgr.updateInfo.readyToApply, true);
    assert.ok(okPrep.stagedAppBundlePath.endsWith("LocalMCP.app"));
    assert.equal(mgr.updateInfo.stagedAppBundlePath, okPrep.stagedAppBundlePath);
  } finally {
    await mgr.dispose();
  }

  // 3. Re-entrancy mutex blocks concurrent invocation during async SHA-256 / launch window
  const mutexState = { _applyingUpdate: false };
  let launchCount = 0;
  const pA = hotUpdater.applyPreparedFullUpdateLocked(mutexState, async (markLaunched) => {
    await delay(40);
    markLaunched();
    launchCount += 1;
    return { ok: true, launchedInstaller: true };
  });
  const pB = hotUpdater.applyPreparedFullUpdateLocked(mutexState, async () => {
    launchCount += 1;
    return { ok: true, launchedInstaller: true };
  });
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, false);
  assert.equal(resB.skipped, true);
  assert.equal(resB.reason, "apply_in_progress");
  assert.equal(launchCount, 1);
  assert.equal(mutexState._applyingUpdate, true, "lock must persist once detached updater spawned until exit");

  const errState = { _applyingUpdate: false };
  await assert.rejects(
    () =>
      hotUpdater.applyPreparedFullUpdateLocked(errState, async () => {
        throw new Error("sha256_mismatch");
      }),
    /sha256_mismatch/
  );
  assert.equal(errState._applyingUpdate, false, "pre-launch failure must release lock cleanly");

  // 4. All 4 macOS updater scripts & install.sh must have zero Bashisms; real sh -n and POSIX script swap/rollback
  const macScript = hotUpdater.buildMacSilentUpdateScript();
  assert.ok(macScript.includes("mac-updater.log"));
  assert.match(macScript, /-print0(?:\s+2>\/dev\/null)?\s+\|\s+\/usr\/bin\/perl/);
  assert.doesNotMatch(macScript, /(?:^|[^=])(?:<\(|>\()|(?:^|\s)\[\[(?:\s|$)/);
  assert.doesNotMatch(await readFile(path.join(root, "scripts", "install.sh"), "utf8"), /(?:^|[^=])(?:<\(|>\()/);
});

test("10x Windows O(1) swap, App-Layer ABI delta, pre-staging, and foreground vs silent feedback", async (t) => {
  const dir = await temporary(t);
  const { getUiCopy } = await import("../../src/ui/copy.js");

  // 1. Trilingual fast swap copy & Goal 3 UI cutover overlay/progress assertions
  for (const locale of ["zh", "en", "ja"]) {
    const dCopy = getUiCopy(locale).desktop;
    assert.ok(dCopy.updateSystemNotice.startingBody.includes("2"));
    assert.doesNotMatch(dCopy.updateSystemNotice.startingBody, /30|60/);
    assert.ok(dCopy.about.precheckStatus);
    assert.ok(dCopy.about.applyingOverlayTitle.includes("{ver}"));
    assert.ok(dCopy.about.applyingOverlayHotTitle.includes("{ver}"));
    assert.ok(dCopy.about.cutoverMiniWindowTitle.includes("{ver}"));
    assert.ok(dCopy.about.postUpdateArrivedToast.includes("{ver}"));
  }
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-cutover-overlay="true"/);
  assert.match(appSrc, /hg-progress-indeterminate/);
  assert.match(appSrc, /postUpdateArrivedToast/);

  // 2. MSI foreground (/qb-!) vs silent (/qn) + Windows fast updater overlay toggle
  const winSilentScript = hotUpdater.buildWindowsSilentUpdateScript();
  assert.ok(winSilentScript.includes("'/qb-!'") && winSilentScript.includes("'/qn'"));
  assert.ok(winSilentScript.includes("REINSTALLMODE=amus"));

  const spawnedCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnedCalls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const fgMsiRes = hotUpdater.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "test.msi"),
    targetVersion: "9.9.5",
    forceSilent: false,
    relaunchArgs: ["--show-window"],
    env: { LOCALAPPDATA: path.join(dir, "LocalApp") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(spawnedCalls[0].opts.env.__MCP_UPD_SILENT, "0");
  assert.ok(existsSync(fgMsiRes.scriptPath));

  const bgMsiRes = hotUpdater.launchWindowsSilentInstaller({
    installerPath: path.join(dir, "test.msi"),
    targetVersion: "9.9.5",
    forceSilent: true,
    relaunchArgs: ["--silent"],
    env: { LOCALAPPDATA: path.join(dir, "LocalApp") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(spawnedCalls[1].opts.env.__MCP_UPD_SILENT, "1");
  assert.ok(existsSync(bgMsiRes.scriptPath));

  const fastInstDir = path.join(dir, "LocalAppFast", "Programs", "LocalMCP");
  await mkdir(path.join(fastInstDir, "resources", "app", "desktop"), { recursive: true });
  await writeFile(path.join(fastInstDir, "LocalMCP.exe"), "old-exe");
  await writeFile(path.join(fastInstDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
  await writeFile(path.join(fastInstDir, "resources", "app", "desktop", "main.cjs"), "// old");

  const fgFast = hotUpdater.launchWindowsFastUpdater({
    swapMode: "installed_zip",
    installDir: fastInstDir,
    stagedRoot: path.join(dir, "LocalAppFast", "Programs", ".LocalMCP-stage-9.9.5"),
    targetVersion: "9.9.5",
    forceSilent: false,
    overlayText: "LocalMCP · Launching v9.9.5...",
    env: { LOCALAPPDATA: path.join(dir, "LocalAppFast") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.ok(fgFast.overlayScriptPath && existsSync(fgFast.overlayScriptPath), "Foreground update should stage WinForms overlay");
  assert.equal(spawnedCalls[2].opts.env.__MCP_UPD_SILENT, "0");
  assert.equal(spawnedCalls[2].opts.env.__MCP_UPD_UI_TEXT, "LocalMCP · Launching v9.9.5...");

  const bgFast = hotUpdater.launchWindowsFastUpdater({
    swapMode: "installed_zip",
    installDir: fastInstDir,
    stagedRoot: path.join(dir, "LocalAppFast", "Programs", ".LocalMCP-stage-9.9.5"),
    targetVersion: "9.9.5",
    forceSilent: true,
    env: { LOCALAPPDATA: path.join(dir, "LocalAppFast") },
    spawnFn: fakeSpawn,
    tmpDir: dir,
  });
  assert.equal(bgFast.overlayScriptPath, "", "Silent background update must NOT create overlay window");
  assert.equal(spawnedCalls[3].opts.env.__MCP_UPD_SILENT, "1");

  // 3. macOS JXA HUD & single-instance open (avoid -n after old exit)
  const macScript = hotUpdater.buildMacSilentUpdateScript();
  const macRelaunchScript = hotUpdater.buildMacAppRelaunchScript();
  const macDmgScript = hotUpdater.buildMacMoveFromDmgScript();
  for (const s of [macScript, macRelaunchScript]) {
    assert.ok(s.includes("NSApplicationActivationPolicyAccessory"));
    assert.ok(s.includes("NSVisualEffectView"));
    assert.ok(s.includes("NSAppearanceNameAqua"));
    assert.ok(s.includes("NSBoxCustom"));
    assert.ok(s.includes("rgba(223, 176, 83, 1)"));
    assert.ok(s.includes("rgba(212, 155, 53, 1)"));
    assert.ok(s.includes("if [ \"$HUD_SILENT\" = \"1\" ]"));
    assert.ok(s.includes("/usr/bin/open -g -j -a"));
    assert.ok(s.includes("OLD_ALIVE"));
  }
  const mainCjsSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.ok(mainCjsSrc.includes("const themeMode = this.isEffectiveDark() ? \"dark\" : \"light\";"));
  assert.ok(mainCjsSrc.includes("theme: this.isEffectiveDark() ? \"dark\" : \"light\","));
  assert.ok(macScript.includes("app_delta"));
  assert.ok(macDmgScript.includes("OLD_ALIVE"));

  // 4. Real Windows same-volume O(1) swap & cleanupStaleLkgArtifacts execution
  if (process.platform === "win32") {
    const swapParent = path.join(dir, "RealLocalApp", "Programs");
    const liveDir = path.join(swapParent, "LocalMCP");
    const stagedDir = path.join(swapParent, ".LocalMCP-stage-9.9.6");
    await mkdir(path.join(liveDir, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(liveDir, "LocalMCP.exe"), "old-bin");
    await writeFile(path.join(liveDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
    await writeFile(path.join(liveDir, "resources", "app", "desktop", "main.cjs"), "// old");

    await mkdir(path.join(stagedDir, "resources", "app", "desktop"), { recursive: true });
    await writeFile(path.join(stagedDir, "LocalMCP.exe"), "new-bin-v996");
    await writeFile(path.join(stagedDir, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.6" }));
    await writeFile(path.join(stagedDir, "resources", "app", "desktop", "main.cjs"), "// new");

    const swapScriptPath = path.join(dir, "run-o1-swap.ps1");
    await writeFile(swapScriptPath, "\uFEFF" + hotUpdater.buildWindowsFastSwapScript() + "\r\n", "utf8");
    execFileSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", swapScriptPath],
      {
        windowsHide: true,
        env: {
          ...process.env,
          LOCALAPPDATA: path.join(dir, "RealLocalApp"),
          __MCP_UPD_PID: "0",
          __MCP_UPD_SWAP_MODE: "installed_zip",
          __MCP_UPD_STAGED_DIR: stagedDir,
          __MCP_UPD_INSTALL_DIR: liveDir,
          __MCP_UPD_DATA_DIR: path.join(dir, "RealSwapData"),
          __MCP_UPD_VERSION: "9.9.6",
          __MCP_UPD_SILENT: "1",
          __MCP_UPD_SKIP_RELAUNCH: "1",
          __MCP_UPD_SKIP_SHELL_INTEGRATION: "1",
          __MCP_UPD_ARGS_JSON: "[]",
        },
      }
    );
    const flippedPkg = JSON.parse(await readFile(path.join(liveDir, "resources", "app", "package.json"), "utf8"));
    assert.equal(flippedPkg.version, "9.9.6");
    assert.equal(await readFile(path.join(liveDir, "LocalMCP.exe"), "utf8"), "new-bin-v996");
    assert.ok(existsSync(path.join(swapParent, "LocalMCP.lkg", "LocalMCP.exe")));
    hotUpdater.cleanupStaleLkgArtifacts({
      execPath: path.join(liveDir, "LocalMCP.exe"),
      mode: "installed",
      env: { ...process.env, LOCALAPPDATA: path.join(dir, "RealLocalApp") },
    });
    assert.equal(existsSync(path.join(swapParent, "LocalMCP.lkg")), false);
  }

  // 5. ABI delta manifest match -> updateMode: "hot"; ABI mismatch -> fallback to full
  const zipPayload = buildRawTestZipBuffer([
    { name: "package.json", data: JSON.stringify({ name: "local-mcp", version: "9.9.7" }) },
    { name: "desktop/main.cjs", data: "// main" },
    { name: "desktop/hot-updater.cjs", data: "// hu" },
    { name: "desktop/runtime-manager.cjs", data: "// rm" },
    { name: "src/server.js", data: "// srv" },
    { name: "src/core/update-state.cjs", data: "// us" },
  ]);
  const deltaSha = createHash("sha256").update(zipPayload).digest("hex");
  const fullPayload = Buffer.from("MZ" + "x".repeat(1024));
  const fullSha = createHash("sha256").update(fullPayload).digest("hex");

  const tempMgr = new RuntimeManager(root, { dataDir: path.join(dir, "probe-data") });
  const localAbi = tempMgr.getRuntimeAbi();
  await tempMgr.dispose();
  let servedAbi = localAbi;
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          version: "9.9.7",
          notes: ["App-layer delta release"],
          releasePage: `${srvOrigin}/release`,
          downloads: {
            winPortable: `${srvOrigin}/LocalMCP-9.9.7-win-x64-portable.zip`,
            winSetup: `${srvOrigin}/LocalMCP-9.9.7-win-x64.msi`,
            macZip: `${srvOrigin}/LocalMCP-9.9.7-mac-arm64.zip`,
            appDeltaZip: `${srvOrigin}/LocalMCP-9.9.7-app.zip`,
            appManifest: `${srvOrigin}/LocalMCP-app-manifest.json`,
            checksums: `${srvOrigin}/SHA256SUMS.txt`,
          },
        })
      );
    }
    if (req.url === "/LocalMCP-app-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          version: "9.9.7",
          runtimeAbi: servedAbi,
          sha256: deltaSha,
          size: zipPayload.length,
        })
      );
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(
        `${deltaSha}  LocalMCP-9.9.7-app.zip\n${fullSha}  LocalMCP-9.9.7-win-x64-portable.zip\n${fullSha}  LocalMCP-9.9.7-mac-arm64.zip\n`
      );
    }
    if (req.url === "/LocalMCP-9.9.7-app.zip") {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(zipPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(zipPayload.length) }).end(zipPayload);
    }
    if (req.url === "/LocalMCP-9.9.7-win-x64-portable.zip" || req.url === "/LocalMCP-9.9.7-mac-arm64.zip") {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(fullPayload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fullPayload.length) }).end(fullPayload);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = `http://127.0.0.1:${srv.address().port}`;

  const deltaMgr = new RuntimeManager(root, {
    dataDir: path.join(dir, "delta-rt"),
    isBundled: true,
    mode: "installed",
    updateSources: [`${srvOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
    enableAppDeltaPrestage: true,
    prestageAppDeltaFn: async ({ stageDir }) => {
      await mkdir(path.join(stageDir, "desktop"), { recursive: true });
      await mkdir(path.join(stageDir, "src"), { recursive: true });
      await writeFile(path.join(stageDir, "package.json"), JSON.stringify({ version: "9.9.7" }));
      await writeFile(path.join(stageDir, "desktop", "main.cjs"), "// delta");
      await writeFile(path.join(stageDir, "src", "server.js"), "// srv");
      return { ok: true, stageDir, stagedAppDir: stageDir };
    },
  });
  try {
    const hotCheck = await deltaMgr.checkForUpdates({ silent: true });
    assert.equal(hotCheck.updateMode, "hot");
    assert.equal(hotCheck.expectedBytes, zipPayload.length);
    const prepHot = await deltaMgr.downloadAndPrepareUpdate();
    assert.equal(prepHot.ok, true);
    assert.equal(prepHot.updateMode, "hot");
    assert.ok(prepHot.stagedAppDirPath);

    servedAbi = "abi-e99-b4-mismatched";
    const fullCheck = await deltaMgr.checkForUpdates({ silent: true });
    assert.equal(fullCheck.updateMode, "full");
    assert.equal(fullCheck.expectedBytes, fullPayload.length);
  } finally {
    await deltaMgr.dispose();
  }
});

test("one-shot post-update backfill digest and zero-nag 7-day ambient pulse", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const updateState = req("../../src/core/update-state.cjs");
  const { createRuntimeConfig } = await import("../../src/core/config.js");
  const { createAuthService } = await import("../../src/core/auth.js");
  const { createAuditLogger } = await import("../../src/core/audit.js");
  const { createToolRegistry } = await import("../../src/tools/registry.js");
  const pkgVer = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version;

  // 1. Backfill empty summary/highlights from local version.json and emit on first ANY MCP tool call
  const case1Root = path.join(dir, "case1");
  const workRoot = path.join(dir, "work");
  await mkdir(case1Root, { recursive: true });
  await mkdir(workRoot, { recursive: true });
  const sampleFile = path.join(workRoot, "sample.txt");
  await writeFile(sampleFile, "hello-world");

  const config1 = createRuntimeConfig({
    cwd: case1Root,
    env: {
      SECRET_KEY: "post-update-digest-secret",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: workRoot,
      UI_LANGUAGE: "zh",
    },
  });
  const art1 = config1.state.artifactDir;
  const auth1 = createAuthService({ config: config1 });
  const audit1 = createAuditLogger({ auditDir: config1.state.auditDir });
  const hub1 = createAgentHub({ baseDir: art1, defaultCwd: workRoot, providers: new Map() });
  t.after(() => hub1.close?.());
  const reg1 = createToolRegistry({ config: config1, auth: auth1, audit: audit1, agentHub: hub1 });
  const authCtx = { kind: "secret-key", caller: { id: "test-agent" } };

  updateState.writeUpdatePreferences({
    artifactDir: art1,
    policy: "auto_hot_notify_restart",
    notifyAgentOnUpdate: true,
    consumedPostUpdateVersion: "0.0.1",
    justUpdated: { version: pkgVer, previousVersion: "0.2.7", summary: "", highlights: [] },
  });

  const firstTool = await reg1.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  const notice1 = firstTool.structuredContent?._updateNotice;
  assert.ok(notice1, "First non-status MCP call should deliver one-shot just_updated notice");
  assert.equal(notice1.kind, "just_updated");
  assert.equal(notice1.version, pkgVer);
  assert.equal(notice1.previousVersion, "0.2.7");
  assert.ok(notice1.summary && notice1.summary.length > 0, "Summary should backfill from bundled version.json");
  assert.ok(Array.isArray(notice1.highlights) && notice1.highlights.length >= 1 && notice1.highlights.length <= 2);

  const secondTool = await reg1.callTool({ params: { name: "read_file", arguments: { path: sampleFile } } }, authCtx);
  assert.equal(secondTool.structuredContent?._updateNotice, undefined, "Second call must NOT repeat just_updated");

  // 2. Opening Desktop UI consumes post-update receipt AND resets callsSinceUiOpen
  const art2 = path.join(dir, "case2", ".mcp-artifacts");
  await mkdir(art2, { recursive: true });
  updateState.writeUpdatePreferences({
    artifactDir: art2,
    policy: "auto_hot_notify_restart",
    notifyAgentOnUpdate: true,
    consumedPostUpdateVersion: "0.0.1",
    justUpdated: { version: pkgVer, previousVersion: "0.2.7", summary: "", highlights: [] },
  });
  updateState.recordUiActivity({
    artifactDir: art2,
    currentVersion: pkgVer,
    consumeJustUpdated: true,
    nowMs: 1_000_000,
  });
  assert.equal(updateState.consumeJustUpdatedNotice({ artifactDir: art2, currentVersion: pkgVer }), null);

  // 3. Zero-nag 7-day ambient pulse (milestone & pending update > 3d)
  const art3 = path.join(dir, "case3", ".mcp-artifacts");
  await mkdir(art3, { recursive: true });
  const dayMs = 24 * 60 * 60 * 1000;
  const t0 = 1_700_000_000_000;
  updateState.writeUpdatePreferences({
    artifactDir: art3,
    policy: "notify_only",
    notifyAgentOnUpdate: true,
  });
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 1200,
      callsSinceUiOpen: 1050,
      lastAmbientDigestAt: 0,
      lastAmbientMilestone: 0,
    }),
    "utf8"
  );

  // Day 6 -> still silent (< 7 days)
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 6 * dayMs }),
    null
  );

  // Day 8 -> crosses 1000 milestone and emits ambient_pulse once
  const pulse1 = updateState.consumeAmbientPulseNotice({
    artifactDir: art3,
    currentVersion: pkgVer,
    workbenchUrl: "https://example.invalid/remote/chat",
    nowMs: t0 + 8 * dayMs,
  });
  assert.ok(pulse1);
  assert.equal(pulse1.kind, "ambient_pulse");
  assert.equal(pulse1.reason, "quiet_milestone");
  assert.equal(pulse1.milestone, 1000);
  assert.ok(pulse1.summary.length <= 180);

  // Within 7-day cooldown even with 5500 calls -> suppressed
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 5600,
      callsSinceUiOpen: 5500,
      lastAmbientDigestAt: t0 + 8 * dayMs,
      lastAmbientMilestone: 1000,
    }),
    "utf8"
  );
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 12 * dayMs }),
    null
  );

  // After 7-day cooldown (Day 16) -> even a same-mtime external rewrite must surface the 5000 milestone
  const engStatBeforeRewrite = await (await import("node:fs/promises")).stat(path.join(art3, "ui-engagement.json"));
  await writeFile(
    path.join(art3, "ui-engagement.json"),
    JSON.stringify({
      lastUiOpenedAt: t0,
      lifetimeCalls: 5700,
      callsSinceUiOpen: 5500,
      lastAmbientDigestAt: t0 + 8 * dayMs,
      lastAmbientMilestone: 1000,
    }),
    "utf8"
  );
  await utimes(path.join(art3, "ui-engagement.json"), engStatBeforeRewrite.atime, engStatBeforeRewrite.mtime);
  const pulse2 = updateState.consumeAmbientPulseNotice({
    artifactDir: art3,
    currentVersion: pkgVer,
    nowMs: t0 + 16 * dayMs,
  });
  assert.ok(pulse2);
  assert.equal(pulse2.milestone, 5000);

  // Unit tests running under bare node must NOT enable real-bundle ditto pre-staging automatically
  const bareMgr = new RuntimeManager(root, { dataDir: path.join(dir, "bare-node-rt"), isBundled: true, mode: "installed" });
  try {
    assert.equal(bareMgr.enableMacPrestage, false);
    assert.equal(bareMgr.enableWinPrestage, false);
  } finally {
    await bareMgr.dispose();
  }

  // Mute toggle blocks ambient_pulse completely
  updateState.writeUpdatePreferences({ artifactDir: art3, notifyAgentOnUpdate: false });
  assert.equal(
    updateState.consumeAmbientPulseNotice({ artifactDir: art3, currentVersion: pkgVer, nowMs: t0 + 30 * dayMs }),
    null
  );
});

test("Windows PS 5.1 multi-arg updater relaunch across all 3 scripts, fast-search escaping, and multi-instance isolation", async (t) => {
  const dir = await temporary(t);

  // 1. Cross-platform static & main.cjs multi-instance preservation contracts
  const silentScript = hotUpdater.buildWindowsSilentUpdateScript();
  const fastScript = hotUpdater.buildWindowsFastSwapScript();
  const portableScript = hotUpdater.buildWindowsPortableUpdateScript();
  for (const s of [silentScript, fastScript, portableScript]) {
    assert.ok(s.includes("ConvertFrom-JsonFlatStringArray"), "Updater script must flatten JSON arrays for PS 5.1");
    assert.ok(s.includes("Format-WinProcessArg"), "Updater script must quote Win32 args safely");
    assert.ok(s.includes("Invoke-RelaunchTargetExe"), "Updater script must use shared relaunch helper with retry and log");
    assert.equal(s.includes("@($argsJson | ConvertFrom-Json)"), false, "Must NEVER use jagged @($argsJson | ConvertFrom-Json) in PS 5.1");
  }
  const hotUpdaterRaw = await readFile(path.join(root, "desktop", "hot-updater.cjs"), "utf8");
  assert.equal(hotUpdaterRaw.includes("@($argsJson | ConvertFrom-Json)"), false);

  const mainRaw = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainRaw, /LOCAL_MCP_DATA_DIR/);
  assert.match(mainRaw, /IS_PORTABLE_MODE[\s\S]{0,160}FIXED_USER_DATA_DIR/);
  assert.match(mainRaw, /--profile=\$\{MULTI_INSTANCE_ARGS\.profileSlug\}/);

  if (process.platform !== "win32") return;

  // 2. Real system Windows PowerShell 5.1 execution WITHOUT __MCP_UPD_SKIP_RELAUNCH across all 3 scripts
  const ps51 = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  assert.ok(existsSync(ps51), `Expected Windows PowerShell 5.1 at ${ps51}`);

  const stubExe = path.join(dir, "stub-LocalMCP.exe");
  const installerStubExe = path.join(dir, "stub-setup.exe");
  const csStub = [
    "using System;",
    "using System.IO;",
    "using System.Text;",
    "public static class Program {",
    "  [STAThread]",
    "  public static int Main(string[] args) {",
    "    foreach (var a in args) {",
    "      if (a == \"--smoke-test\") {",
    "        Console.WriteLine(\"MCP_DESKTOP_SMOKE_OK:{\\\"stub\\\":true}\");",
    "        return 0;",
    "      }",
    "    }",
    "    var outFile = Environment.GetEnvironmentVariable(\"__MCP_TEST_STUB_OUT\");",
    "    if (!string.IsNullOrEmpty(outFile)) {",
    "      var lines = new string[args.Length + 1];",
    "      lines[0] = System.Diagnostics.Process.GetCurrentProcess().Id.ToString();",
    "      for (int i = 0; i < args.Length; i++) lines[i + 1] = args[i];",
    "      File.WriteAllLines(outFile, lines, new UTF8Encoding(false));",
    "    }",
    "    return 0;",
    "  }",
    "}",
  ].join("\r\n");
  const csInstaller = [
    "using System;",
    "public static class InstallerStub {",
    "  [STAThread]",
    "  public static int Main(string[] args) { return 0; }",
    "}",
  ].join("\r\n");

  const compileStub = (code, outPath) => {
    const b64 = Buffer.from(code, "utf8").toString("base64");
    const compilePs = `$c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Add-Type -TypeDefinition $c -OutputAssembly '${outPath.replace(/'/g, "''")}' -OutputType WindowsApplication`;
    execFileSync(ps51, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", compilePs], {
      windowsHide: true,
      timeout: 30000,
    });
  };
  compileStub(csStub, stubExe);
  compileStub(csInstaller, installerStubExe);
  const stubBytes = await readFile(stubExe);
  const installerStubBytes = await readFile(installerStubExe);

  const waitForStubOut = async (outPath, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(outPath)) {
        const raw = (await readFile(outPath, "utf8")).trim();
        if (raw) {
          const lines = raw.split(/\r?\n/);
          return { pid: Number(lines[0]), args: lines.slice(1) };
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for relaunched stub output at ${outPath}`);
  };

  const makeCleanPsEnv = (extra = {}) => {
    const e = { ...process.env, ...extra };
    delete e.__MCP_UPD_SKIP_RELAUNCH;
    delete e.__MCP_UPD_VBS;
    delete e.ELECTRON_RUN_AS_NODE;
    delete e.LOCAL_MCP_HOT_OVERRIDE_ACTIVE;
    delete e.LOCAL_MCP_BUNDLED_APP_DIR;
    return e;
  };

  // 2a. buildWindowsSilentUpdateScript (multi-arg + quoted arg + single-arg + retry failure logging)
  const silentLocalApp = path.join(dir, "SilentLocalApp");
  const silentAppDir = path.join(silentLocalApp, "Programs", "LocalMCP");
  const silentDataDir = path.join(dir, "SilentData");
  const silentOut1 = path.join(dir, "silent-out-1.txt");
  const silentOut2 = path.join(dir, "silent-out-2.txt");
  await mkdir(silentAppDir, { recursive: true });
  await mkdir(silentDataDir, { recursive: true });
  await writeFile(path.join(silentAppDir, "LocalMCP.exe"), stubBytes);
  const setupStub1 = path.join(dir, "stub-setup-1.exe");
  const setupStub2 = path.join(dir, "stub-setup-2.exe");
  const setupStub3 = path.join(dir, "stub-setup-bad.exe");
  await writeFile(setupStub1, installerStubBytes);
  await writeFile(setupStub2, installerStubBytes);
  await writeFile(setupStub3, installerStubBytes);

  const silentPsPath = path.join(dir, "run-silent-relaunch.ps1");
  await writeFile(silentPsPath, "\uFEFF" + silentScript + "\r\n", "utf8");
  const multiArgs = ["--hot-relaunch", "--show-window", "--reconnect-once", '--profile=work "qa"'];
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", silentPsPath],
    {
      windowsHide: true,
      timeout: 30000,
      env: makeCleanPsEnv({
        LOCALAPPDATA: silentLocalApp,
        __MCP_UPD_PID: "0",
        __MCP_UPD_INSTALLER: setupStub1,
        __MCP_UPD_TARGET_EXE: path.join(silentAppDir, "LocalMCP.exe"),
        __MCP_UPD_DATA_DIR: silentDataDir,
        __MCP_UPD_VERSION: "9.9.10",
        __MCP_UPD_ARGS_JSON: JSON.stringify(multiArgs),
        __MCP_TEST_STUB_OUT: silentOut1,
      }),
    }
  );
  const res1 = await waitForStubOut(silentOut1);
  assert.deepEqual(res1.args, multiArgs);
  const silentLog1 = await readFile(path.join(silentDataDir, ".mcp-logs", "win-updater.log"), "utf8");
  assert.match(silentLog1, new RegExp(`\\[relaunch\\] launched pid=${res1.pid}\\b`));

  // Single-element array edge case in PS 5.1
  await writeFile(silentPsPath, "\uFEFF" + silentScript + "\r\n", "utf8");
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", silentPsPath],
    {
      windowsHide: true,
      timeout: 30000,
      env: makeCleanPsEnv({
        LOCALAPPDATA: silentLocalApp,
        __MCP_UPD_PID: "0",
        __MCP_UPD_INSTALLER: setupStub2,
        __MCP_UPD_TARGET_EXE: path.join(silentAppDir, "LocalMCP.exe"),
        __MCP_UPD_DATA_DIR: silentDataDir,
        __MCP_UPD_VERSION: "9.9.10",
        __MCP_UPD_ARGS_JSON: JSON.stringify(["--silent"]),
        __MCP_TEST_STUB_OUT: silentOut2,
      }),
    }
  );
  const resSingle = await waitForStubOut(silentOut2);
  assert.deepEqual(resSingle.args, ["--silent"]);

  // Failed Start-Process retry + explicit [relaunch][error] logging (non-PE invalid exe)
  const badDataDir = path.join(dir, "BadErrData");
  const badExeDir = path.join(dir, "BadLocalApp", "Programs", "LocalMCP");
  await mkdir(badExeDir, { recursive: true });
  await mkdir(badDataDir, { recursive: true });
  await writeFile(path.join(badExeDir, "LocalMCP.exe"), "NOT_A_VALID_PE_BINARY", "utf8");
  await writeFile(silentPsPath, "\uFEFF" + silentScript + "\r\n", "utf8");
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", silentPsPath],
    {
      windowsHide: true,
      timeout: 30000,
      env: makeCleanPsEnv({
        LOCALAPPDATA: path.join(dir, "BadLocalApp"),
        __MCP_UPD_PID: "0",
        __MCP_UPD_INSTALLER: setupStub3,
        __MCP_UPD_TARGET_EXE: path.join(badExeDir, "LocalMCP.exe"),
        __MCP_UPD_DATA_DIR: badDataDir,
        __MCP_UPD_VERSION: "9.9.10",
        __MCP_UPD_ARGS_JSON: JSON.stringify(["--hot-relaunch", "--show-window"]),
      }),
    }
  );
  const errLog = await readFile(path.join(badDataDir, ".mcp-logs", "win-updater.log"), "utf8");
  assert.match(errLog, /\[relaunch\]\[error\] attempt=1/);
  assert.match(errLog, /\[relaunch\]\[error\] attempt=2/);
  assert.match(errLog, /\[relaunch\]\[error\] failed/);

  // 2b. buildWindowsFastSwapScript without __MCP_UPD_SKIP_RELAUNCH
  const fastParent = path.join(dir, "FastApp", "Programs");
  const fastLive = path.join(fastParent, "LocalMCP");
  const fastStaged = path.join(fastParent, ".LocalMCP-stage-999");
  const fastData = path.join(dir, "FastData");
  const fastOut = path.join(dir, "fast-out.txt");
  await mkdir(path.join(fastLive, "resources", "app", "desktop"), { recursive: true });
  await writeFile(path.join(fastLive, "LocalMCP.exe"), stubBytes);
  await writeFile(path.join(fastLive, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
  await writeFile(path.join(fastLive, "resources", "app", "desktop", "main.cjs"), "// old");
  await mkdir(path.join(fastStaged, "resources", "app", "desktop"), { recursive: true });
  await writeFile(path.join(fastStaged, "LocalMCP.exe"), stubBytes);
  await writeFile(path.join(fastStaged, "resources", "app", "package.json"), JSON.stringify({ version: "9.9.7" }));
  await writeFile(path.join(fastStaged, "resources", "app", "desktop", "main.cjs"), "// new");

  const fastPsPath = path.join(dir, "run-fast-relaunch.ps1");
  await writeFile(fastPsPath, "\uFEFF" + fastScript + "\r\n", "utf8");
  const fastArgs = ["--hot-relaunch", "--show-window", "--reconnect-once"];
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", fastPsPath],
    {
      windowsHide: true,
      timeout: 30000,
      env: makeCleanPsEnv({
        LOCALAPPDATA: path.join(dir, "FastApp"),
        __MCP_UPD_PID: "0",
        __MCP_UPD_SWAP_MODE: "installed_zip",
        __MCP_UPD_STAGED_DIR: fastStaged,
        __MCP_UPD_INSTALL_DIR: fastLive,
        __MCP_UPD_DATA_DIR: fastData,
        __MCP_UPD_VERSION: "9.9.7",
        __MCP_UPD_SILENT: "1",
        __MCP_UPD_SKIP_SHELL_INTEGRATION: "1",
        __MCP_UPD_ARGS_JSON: JSON.stringify(fastArgs),
        __MCP_TEST_STUB_OUT: fastOut,
      }),
    }
  );
  const fastStubRes = await waitForStubOut(fastOut);
  assert.deepEqual(fastStubRes.args, fastArgs);
  const fastLog = await readFile(path.join(fastData, ".mcp-logs", "win-updater.log"), "utf8");
  assert.match(fastLog, new RegExp(`\\[fast-swap\\]\\[relaunch\\] launched pid=${fastStubRes.pid}\\b`));

  // 2c. buildWindowsPortableUpdateScript (folder path with spaces + real smoke tests + no __MCP_UPD_SKIP_RELAUNCH)
  const portDir = path.join(dir, "Portable App");
  const portOut = path.join(dir, "portable-out.txt");
  const portZip = path.join(dir, "portable-9.9.8.zip");
  await mkdir(path.join(portDir, "resources", "app", "desktop"), { recursive: true });
  await mkdir(path.join(portDir, "data"), { recursive: true });
  await writeFile(path.join(portDir, "portable.flag"), "portable=1\n");
  await writeFile(path.join(portDir, "LocalMCP.exe"), stubBytes);
  await writeFile(path.join(portDir, "resources", "app", "package.json"), JSON.stringify({ version: "0.2.8" }));
  await writeFile(path.join(portDir, "data", "keep.txt"), "portable-keep-ok", "utf8");
  await writeFile(
    portZip,
    buildRawTestZipBuffer([
      { name: "LocalMCP.exe", data: stubBytes },
      { name: "resources/app/package.json", data: JSON.stringify({ version: "9.9.8" }) },
      { name: "resources/app/desktop/main.cjs", data: "// portable-new" },
    ])
  );
  const portPsPath = path.join(dir, "run-portable-relaunch.ps1");
  await writeFile(portPsPath, "\uFEFF" + portableScript + "\r\n", "utf8");
  const portArgs = ["--hot-relaunch", "--show-window", "--reconnect-once"];
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", portPsPath],
    {
      windowsHide: true,
      timeout: 30000,
      env: makeCleanPsEnv({
        __MCP_UPD_PID: "0",
        __MCP_UPD_ZIP: portZip,
        __MCP_UPD_INSTALL_DIR: portDir,
        __MCP_UPD_VERSION: "9.9.8",
        __MCP_UPD_ARGS_JSON: JSON.stringify(portArgs),
        __MCP_TEST_STUB_OUT: portOut,
      }),
    }
  );
  const portStubRes = await waitForStubOut(portOut);
  assert.deepEqual(portStubRes.args, portArgs);
  assert.equal(await readFile(path.join(portDir, "data", "keep.txt"), "utf8"), "portable-keep-ok");
  assert.equal(JSON.parse(await readFile(path.join(portDir, "resources", "app", "package.json"), "utf8")).version, "9.9.8");
  const portLog = await readFile(path.join(portDir, "data", ".mcp-logs", "win-updater.log"), "utf8");
  assert.match(portLog, new RegExp(`\\[portable\\]\\[relaunch\\] launched pid=${portStubRes.pid}\\b`));

  // 2d. fast-search.js buildEverythingLaunchPsCommand() spaced & quoted args in PS 5.1
  const { buildEverythingLaunchPsCommand } = await import("../../src/core/fast-search.js");
  const evOut = path.join(dir, "ev-out.txt");
  const evSpaceDir = path.join(dir, "Space Dir");
  await mkdir(evSpaceDir, { recursive: true });
  const evArgs = ["-instance", "localmcp", "-startup", "-config", path.join(evSpaceDir, 'ev "1".ini'), "-db", path.join(evSpaceDir, "ev.db")];
  execFileSync(
    ps51,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", buildEverythingLaunchPsCommand()],
    {
      windowsHide: true,
      timeout: 15000,
      env: makeCleanPsEnv({
        __MCP_EV_EXE: stubExe,
        __MCP_EV_DIR: evSpaceDir,
        __MCP_EV_ARGS: JSON.stringify(evArgs),
        __MCP_TEST_STUB_OUT: evOut,
      }),
    }
  );
  const evStubRes = await waitForStubOut(evOut);
  assert.deepEqual(evStubRes.args, evArgs);
});
