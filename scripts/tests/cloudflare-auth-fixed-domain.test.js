import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cfHelper = require("../../desktop/cloudflare-auth-helper.cjs");
const { RuntimeManager, buildCleanTunnelEnv, isTunnelTransportError } = require("../../desktop/runtime-manager.cjs");

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-cf-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeCertPem({ zoneID = "zone-111", accountID = "acct-111", apiToken = "tok-111" } = {}) {
  const payload = Buffer.from(JSON.stringify({ zoneID, accountID, apiToken }), "utf8").toString("base64");
  return `-----BEGIN ARGO TUNNEL TOKEN-----\n${payload}\n-----END ARGO TUNNEL TOKEN-----\n`;
}

test("Cloudflare hostname/prefix/zone normalization and reconciliation keep prefix and hostname consistent", () => {
  // normalizeCfAuthHostname strips scheme, path, port, trailing dots
  assert.deepEqual(cfHelper.normalizeCfAuthHostname("https://Dream.Example.Test:443/mcp?x=1"), {
    ok: true,
    hostname: "dream.example.test",
    error: "",
  });
  assert.equal(cfHelper.normalizeCfAuthHostname("not a domain").ok, false);
  assert.equal(cfHelper.normalizeCfAuthHostname("singlelabel").ok, false);
  assert.deepEqual(cfHelper.normalizeCfAuthHostname(""), { ok: true, hostname: "", error: "" });

  // Zone-aware reconciliation
  const withZone = { cfAuthZoneName: "example.test", cfAuthHostname: "old.example.test", cfAuthPrefix: "old" };
  const p1 = cfHelper.reconcileCfAuthSettingsPatch(withZone, { cfAuthPrefix: "Dream" });
  assert.equal(p1.cfAuthPrefix, "dream");
  assert.equal(p1.cfAuthHostname, "dream.example.test");

  const pRoot = cfHelper.reconcileCfAuthSettingsPatch(withZone, { cfAuthPrefix: "" });
  assert.equal(pRoot.cfAuthPrefix, "");
  assert.equal(pRoot.cfAuthHostname, "example.test");

  const pDirectHost = cfHelper.reconcileCfAuthSettingsPatch(withZone, {
    cfAuthHostname: "https://lab.example.test/mcp",
  });
  assert.equal(pDirectHost.cfAuthHostname, "lab.example.test");
  assert.equal(pDirectHost.cfAuthPrefix, "lab");

  // Without zone yet: updating prefix rewrites prefix-derived host, does not corrupt bare manual apex host
  const noZonePrefixed = { cfAuthZoneName: "", cfAuthHostname: "old.example.test", cfAuthPrefix: "old" };
  const p2 = cfHelper.reconcileCfAuthSettingsPatch(noZonePrefixed, { cfAuthPrefix: "dream" });
  assert.equal(p2.cfAuthHostname, "dream.example.test");

  const noZoneApex = { cfAuthZoneName: "", cfAuthHostname: "example.test", cfAuthPrefix: "dream" };
  const p3 = cfHelper.reconcileCfAuthSettingsPatch(noZoneApex, { cfAuthPrefix: "home" });
  assert.equal(p3.cfAuthPrefix, "home");
  assert.equal(p3.cfAuthHostname, undefined);

  // resolveZoneBoundHostname: preserves pre-typed prefix when user also typed root domain before auth
  assert.deepEqual(
    cfHelper.resolveZoneBoundHostname({
      zoneName: "example.test",
      currentHostname: "example.test",
      savedPrefix: "dream",
      hasSavedPrefix: true,
      defaultPrefix: "mcp-ryzen-abcd",
    }),
    { hostname: "dream.example.test", prefix: "dream" }
  );

  // Explicitly empty prefix keeps root domain
  assert.deepEqual(
    cfHelper.resolveZoneBoundHostname({
      zoneName: "example.test",
      currentHostname: "example.test",
      savedPrefix: "",
      hasSavedPrefix: true,
      defaultPrefix: "mcp-ryzen-abcd",
    }),
    { hostname: "example.test", prefix: "" }
  );

  // Existing subdomain under same zone is preserved and prefix synced
  assert.deepEqual(
    cfHelper.resolveZoneBoundHostname({
      zoneName: "example.test",
      currentHostname: "studio.example.test",
      savedPrefix: "old",
      hasSavedPrefix: true,
      defaultPrefix: "mcp-ryzen-abcd",
    }),
    { hostname: "studio.example.test", prefix: "studio" }
  );

  // Switching to a new zone preserves prefix and rebinds hostname to new zone
  assert.deepEqual(
    cfHelper.resolveZoneBoundHostname({
      zoneName: "newdomain.org",
      currentHostname: "dream.example.test",
      savedPrefix: "dream",
      hasSavedPrefix: true,
      defaultPrefix: "mcp-ryzen-abcd",
    }),
    { hostname: "dream.newdomain.org", prefix: "dream" }
  );
});

test("System proxy parsing, liveness verification, and control-plane env construction", async (t) => {
  assert.equal(cfHelper.parseWindowsProxyServer("127.0.0.1:10808"), "http://127.0.0.1:10808");
  assert.equal(
    cfHelper.parseWindowsProxyServer("http=127.0.0.1:8080;https=127.0.0.1:10808;socks=127.0.0.1:10809"),
    "http://127.0.0.1:10808"
  );
  assert.equal(cfHelper.parseWindowsProxyServer("socks=127.0.0.1:10809"), "socks5://127.0.0.1:10809");

  const winDetected = cfHelper.detectSystemProxyUrl({
    platform: "win32",
    env: {},
    execFileSyncFn: () =>
      [
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "    ProxyEnable    REG_DWORD    0x1",
        "    ProxyServer    REG_SZ    127.0.0.1:10808",
      ].join("\r\n"),
  });
  assert.equal(winDetected, "http://127.0.0.1:10808");

  const winDisabled = cfHelper.detectSystemProxyUrl({
    platform: "win32",
    env: {},
    execFileSyncFn: () =>
      "    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n",
  });
  assert.equal(winDisabled, "");

  const macDetected = cfHelper.detectSystemProxyUrl({
    platform: "darwin",
    env: {},
    execFileSyncFn: () =>
      "<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n",
  });
  assert.equal(macDetected, "http://127.0.0.1:7890");

  // Live loopback proxy probe returns true for listening port, false for closed port
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));
  const livePort = srv.address().port;

  assert.equal(await cfHelper.isProxyEndpointReachable(`http://127.0.0.1:${livePort}`), true);

  const deadSrv = net.createServer();
  await new Promise((resolve) => deadSrv.listen(0, "127.0.0.1", resolve));
  const deadPort = deadSrv.address().port;
  await new Promise((resolve) => deadSrv.close(() => resolve()));
  assert.equal(await cfHelper.isProxyEndpointReachable(`http://127.0.0.1:${deadPort}`, { timeoutMs: 250 }), false);

  const cpEnv = cfHelper.buildCloudflareControlPlaneEnv(
    { PATH: process.env.PATH, HTTP_PROXY: "http://stale:9999" },
    { proxyUrl: `http://127.0.0.1:${livePort}`, cleanEnvFn: buildCleanTunnelEnv }
  );
  assert.equal(cpEnv.HTTPS_PROXY, `http://127.0.0.1:${livePort}`);
  assert.equal(cpEnv.HTTP_PROXY, `http://127.0.0.1:${livePort}`);
  assert.ok(cpEnv.NO_PROXY.includes("127.0.0.1"));

  const cleanDataEnv = buildCleanTunnelEnv(cpEnv);
  assert.equal(cleanDataEnv.HTTPS_PROXY, undefined);
  assert.equal(cleanDataEnv.HTTP_PROXY, undefined);
});

test("Duplicate Downloads cert (1).pem adoption, cert backup/restore, and error redaction/classification", async (t) => {
  const dir = await temporary(t);
  const dlDir = path.join(dir, "Downloads");
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(dlDir, { recursive: true });
  await mkdir(cfDir, { recursive: true });

  const startedAt = Date.now();
  const stalePrimary = path.join(dlDir, "cert.pem");
  const freshDup = path.join(dlDir, "cert (1).pem");
  const validPem = makeFakeCertPem({ zoneID: "zone-dup", accountID: "acct-dup", apiToken: "tok-dup" });

  await writeFile(stalePrimary, makeFakeCertPem({ zoneID: "zone-old" }), "utf8");
  const oldTime = new Date(startedAt - 20_000);
  await utimes(stalePrimary, oldTime, oldTime);

  await writeFile(freshDup, validPem, "utf8");
  const newTime = new Date(startedAt + 500);
  await utimes(freshDup, newTime, newTime);

  const targetCert = path.join(cfDir, "cert.pem");
  const adoptRes = cfHelper.adoptDownloadedCloudflareCert({
    startedAt,
    downloadsDir: dlDir,
    targetCertPath: targetCert,
  });
  assert.equal(adoptRes.adopted, true);
  assert.equal(adoptRes.sourcePath, freshDup);
  assert.equal(await readFile(targetCert, "utf8"), validPem);

  // Backup and restore preserve existing cert if reset auth fails or is canceled
  const backupPath = cfHelper.backupCloudflareCert(targetCert);
  assert.equal(existsSync(targetCert), false);
  assert.equal(existsSync(backupPath), true);
  assert.equal(cfHelper.restoreCloudflareCert(targetCert, backupPath), true);
  assert.equal(existsSync(targetCert), true);
  assert.equal(await readFile(targetCert, "utf8"), validPem);

  // Auth error formatter redacts transfer tokens and explains TCP reset clearly
  const formattedReset = cfHelper.formatCloudflareAuthError(
    'Failed to get token from https://login.cloudflareaccess.org/transfer/abc?token=8FyVlzxMdX9mO91E=": read tcp 192.168.1.33:50292->198.41.214.156:443: wsarecv: An existing connection was forcibly closed by the remote host.',
    { usedProxy: false }
  );
  assert.equal(formattedReset.includes("8FyVlzxMdX9mO91E"), false, "Must redact auth token from error");
  assert.match(formattedReset, /代理|中断/);

  // DNS route error classifier catches zone mismatch & auth failures instead of swallowing
  const zoneErr = cfHelper.classifyCloudflareDnsRouteError(
    "Failed to add route: code 1004 hostname bad.other.com is not in zone example.test",
    { hostname: "bad.other.com", zoneName: "example.test" }
  );
  assert.equal(zoneErr.benign, false);
  assert.match(zoneErr.message, /不属于当前已授权/);

  const benignErr = cfHelper.classifyCloudflareDnsRouteError(
    "CNAME record already exists and points to this tunnel",
    { hostname: "dream.example.test", zoneName: "example.test" }
  );
  assert.equal(benignErr.benign, true);
});

test("RuntimeManager authorizeCloudflareLogin reset/cancel rollback, proxy propagation, and fresh hostname resolution after auth", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const certPath = path.join(cfDir, "cert.pem");
  const originalCert = makeFakeCertPem({ zoneID: "zone-orig", accountID: "acct-orig", apiToken: "tok-orig" });
  const newCert = makeFakeCertPem({ zoneID: "zone-new", accountID: "acct-new", apiToken: "tok-new" });
  await writeFile(certPath, originalCert, "utf8");

  const preloadPath = path.join(dir, "fake-cf-login-preload.cjs");
  const envLogPath = path.join(dir, "login-env.json");
  await writeFile(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const Module = require("node:module");',
      'if (path.basename(process.argv[1] || "") === "tunnel") {',
      "  const args = process.argv.slice(1);",
      "  Module.runMain = () => {",
      '    const sub = args.includes("run") ? "run" : (args[1] || "");',
      '    if (sub === "login") {',
      '      fs.writeFileSync(process.env.__FAKE_LOGIN_ENV_LOG, JSON.stringify({ HTTPS_PROXY: process.env.HTTPS_PROXY || "", NO_PROXY: process.env.NO_PROXY || "" }), "utf8");',
      '      process.stderr.write("Please open the following URL:\\nhttps://dash.cloudflare.com/argotunnel?callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Ftest\\n");',
      '      if (process.env.__FAKE_LOGIN_MODE === "hang_for_cancel") {',
      "        setInterval(() => {}, 1000);",
      "        return;",
      "      }",
      '      if (process.env.__FAKE_LOGIN_MODE === "write_cert") {',
      '        setTimeout(() => {',
      '          fs.writeFileSync(process.env.__FAKE_LOGIN_CERT_PATH, process.env.__FAKE_LOGIN_CERT_CONTENT, "utf8");',
      "          process.exit(0);",
      "        }, 120);",
      "        return;",
      "      }",
      "    }",
      '    if (sub === "list") {',
      '      process.stdout.write(JSON.stringify([{ id: "55555555-6666-4777-8888-999999999999", name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "route") {',
      '      if (process.env.__FAKE_ROUTE_FAIL) {',
      '        process.stderr.write("Failed to add route: code 1004 not in zone\\n");',
      "        process.exit(1);",
      "      }",
      "      process.exit(0);",
      "    }",
      '    if (sub === "run") {',
      '      process.stderr.write("2026-12-13T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const tunnelId = "55555555-6666-4777-8888-999999999999";
  await writeFile(path.join(cfDir, `${tunnelId}.json`), `{"TunnelID":"${tunnelId}"}\n`, "utf8");

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevMode = process.env.__FAKE_LOGIN_MODE;
  const prevCertPath = process.env.__FAKE_LOGIN_CERT_PATH;
  const prevCertContent = process.env.__FAKE_LOGIN_CERT_CONTENT;
  const prevEnvLog = process.env.__FAKE_LOGIN_ENV_LOG;
  const prevRouteFail = process.env.__FAKE_ROUTE_FAIL;

  const manager = new RuntimeManager(root, { dataDir: dir, coordDir: path.join(dir, "coord") });
  manager.cfConfigDir = cfDir;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.resolveCloudflareControlPlaneProxy = async () => "http://127.0.0.1:10808";
  manager.verifyPublicEndpoint = async () => true;

  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_LOGIN_ENV_LOG = envLogPath;
    process.env.__FAKE_LOGIN_CERT_PATH = certPath;
    process.env.__FAKE_LOGIN_CERT_CONTENT = newCert;

    // 1. reset=true + cancelCloudflareAuth restores original cert.pem and resolves { canceled: true }
    process.env.__FAKE_LOGIN_MODE = "hang_for_cancel";
    const authPromise = manager.authorizeCloudflareLogin({ reset: true });
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (manager.cfAuthLoginUrl) {
          clearInterval(check);
          resolve();
        }
      }, 30);
    });
    assert.ok(manager.cfAuthLoginUrl.startsWith("https://dash.cloudflare.com/argotunnel"));
    manager.cancelCloudflareAuth();
    const cancelRes = await authPromise;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.canceled, true);
    assert.equal(manager.cfAuthLoginUrl, "");
    assert.equal(await readFile(certPath, "utf8"), originalCert, "Existing cert.pem must be restored on cancel");

    // Verify control-plane proxy was injected into cloudflared tunnel login
    const recordedEnv = JSON.parse(await readFile(envLogPath, "utf8"));
    assert.equal(recordedEnv.HTTPS_PROXY, "http://127.0.0.1:10808");
    assert.ok(recordedEnv.NO_PROXY.includes("127.0.0.1"));

    // 2. Fresh spawnCloudflareAuthTunnel starting with empty cfAuthHostname + no cert resolves post-auth hostname
    await rm(certPath, { force: true });
    manager.saveSettings({ cfAuthHostname: "", cfAuthZoneName: "", cfAuthZoneId: "", cfAuthPrefix: "dream" });
    process.env.__FAKE_LOGIN_MODE = "write_cert";
    manager.resolveCloudflareZoneInfo = async () => {
      manager.saveSettings({
        cfAuthZoneId: "zone-new",
        cfAuthZoneName: "example.test",
        cfAuthPrefix: "dream",
        cfAuthHostname: "dream.example.test",
      });
      return { zoneName: "example.test", zoneID: "zone-new", hostname: "dream.example.test" };
    };
    const origin = await manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14401, "sec-fresh");
    assert.equal(origin, "https://dream.example.test");
    await manager.killTunnelOnly();

    // 3. Cached tunnel state must NOT be reused if cert.pem zoneID changed
    const cachedBefore = manager.getReusableCloudflareAuthTunnelState("mcp-local-control", "dream.example.test");
    assert.ok(cachedBefore);
    await writeFile(certPath, makeFakeCertPem({ zoneID: "zone-different", accountID: "acct-new" }), "utf8");
    const cachedAfterZoneSwap = manager.getReusableCloudflareAuthTunnelState("mcp-local-control", "dream.example.test");
    assert.equal(cachedAfterZoneSwap, null, "Stale tunnel cache must be invalidated when cert zoneID changes");

    // 4. Zone mismatch fails fast before running tunnel
    manager.saveSettings({ cfAuthZoneName: "example.test", cfAuthHostname: "bad.other.test" });
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14402, "sec-mismatch"),
      (err) => /不属于当前已授权/.test(err.message) && err.cfControlPlaneError === true
    );

    // 5. Real DNS route failure is surfaced instead of silently swallowed
    manager.saveSettings({ cfAuthZoneName: "", cfAuthHostname: "route-fail.example.test" });
    process.env.__FAKE_ROUTE_FAIL = "1";
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14403, "sec-route-fail"),
      (err) => /不属于当前已授权/.test(err.message) && err.cfControlPlaneError === true
    );
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevMode === undefined) delete process.env.__FAKE_LOGIN_MODE;
    else process.env.__FAKE_LOGIN_MODE = prevMode;
    if (prevCertPath === undefined) delete process.env.__FAKE_LOGIN_CERT_PATH;
    else process.env.__FAKE_LOGIN_CERT_PATH = prevCertPath;
    if (prevCertContent === undefined) delete process.env.__FAKE_LOGIN_CERT_CONTENT;
    else process.env.__FAKE_LOGIN_CERT_CONTENT = prevCertContent;
    if (prevEnvLog === undefined) delete process.env.__FAKE_LOGIN_ENV_LOG;
    else process.env.__FAKE_LOGIN_ENV_LOG = prevEnvLog;
    if (prevRouteFail === undefined) delete process.env.__FAKE_ROUTE_FAIL;
    else process.env.__FAKE_ROUTE_FAIL = prevRouteFail;
    await manager.dispose();
  }
});

test("Desktop App.jsx and copy.js maintain Cloudflare draft sync, flush-before-action, and trilingual invalid-host copy", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  const copySrc = await readFile(path.join(root, "src", "ui", "copy.js"), "utf8");

  assert.match(appSrc, /syncCfDraftsFromSettings\(next\?\.settings\)/);
  assert.match(appSrc, /const flushPendingCfDrafts = async \(\) =>/);
  assert.match(appSrc, /handleCoreClick[\s\S]*?flushPendingCfDrafts\(\)/);
  assert.match(appSrc, /startCfAuth[\s\S]*?flushPendingCfDrafts\(\)/);
  assert.match(appSrc, /if \(res\?\.canceled\)[\s\S]*?return;/);
  assert.match(appSrc, /commitCfHost/);

  const invalidToastMatches = copySrc.match(/cfHostInvalidToast:/g) || [];
  assert.equal(invalidToastMatches.length, 3, "Expected cfHostInvalidToast in zh, en, and ja locales");

  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /net\.fetch\(/, "main.cjs must wire Electron net.fetch into RuntimeManager externalFetch");
  assert.match(mainSrc, /externalFetch:\s*\(input,\s*init\)/);
});

test("End-to-end tunnel proxy fetch: loopback stays direct, public verify/watchdog honor proxy, and fetchViaHttpProxy streams POST/GET", async (t) => {
  assert.equal(cfHelper.isLoopbackUrl("http://127.0.0.1:44614/health"), true);
  assert.equal(cfHelper.isLoopbackUrl("http://localhost:8787/__local_admin/reload"), true);
  assert.equal(cfHelper.isLoopbackUrl("http://[::1]:20241/ready"), true);
  assert.equal(cfHelper.isLoopbackUrl("https://dream.example.test/mcp"), false);
  assert.equal(isTunnelTransportError(new Error("net::ERR_CONNECTION_RESET")), true);

  // Spin up a local mock HTTP proxy server that handles absolute-form requests (and verifies POST body + headers)
  const proxiedRequests = [];
  const proxySrv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      proxiedRequests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proxied: true, method: req.method, url: req.url, echo: body }));
    });
  });
  await new Promise((resolve) => proxySrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => proxySrv.close(() => resolve())));
  const proxyUrl = `http://127.0.0.1:${proxySrv.address().port}`;

  // Test fetchViaHttpProxy directly with POST JSON + Headers instance
  const postRes = await cfHelper.fetchViaHttpProxy(
    "http://dream.example.test/mcp",
    {
      method: "POST",
      headers: new Headers({ "content-type": "application/json", "x-secret-key": "test-key" }),
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    },
    { proxyUrl }
  );
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(postJson.proxied, true);
  assert.equal(postJson.method, "POST");
  assert.equal(proxiedRequests[0].headers["x-secret-key"], "test-key");

  // Test RuntimeManager.fetchPublic routes public URLs through externalFetch, keeps loopback direct, and probes Watchdog health via externalFetch
  const dir = await temporary(t);
  const localSrv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ local: true }));
  });
  await new Promise((resolve) => localSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => localSrv.close(() => resolve())));
  const localPort = localSrv.address().port;

  const externalCalls = [];
  const mgr = new RuntimeManager(root, {
    dataDir: dir,
    externalFetch: async (url, init) => {
      externalCalls.push({ url: String(url), method: init?.method || "GET" });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  t.after(() => mgr.dispose());

  // 1. Loopback MUST bypass externalFetch
  const loopRes = await mgr.fetchPublic(`http://127.0.0.1:${localPort}/health`);
  assert.equal(loopRes.status, 200);
  assert.equal((await loopRes.json()).local, true);
  assert.equal(externalCalls.length, 0, "Loopback URL must NEVER go through externalFetch / proxy");

  // 2. Public Tunnel Watchdog probe MUST go through externalFetch
  const healthRes = await mgr.probePublicHealth("https://dream.example.test", {
    provider: "cloudflare_auth",
  });
  assert.equal(healthRes.ok, true);
  assert.equal(healthRes.status, 200);
  assert.equal(externalCalls.length, 1);
  assert.equal(externalCalls[0].url, "https://dream.example.test/health");
});
