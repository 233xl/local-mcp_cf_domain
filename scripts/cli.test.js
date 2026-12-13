import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { options } from "../src/cli/options.js";

test("options, locale precedence and explicit overrides", () => {
  assert.equal(options([], { LANG: "zh_CN.UTF-8" }).lang, "zh");
  assert.equal(options([], { LANG: "zh_CN", LC_ALL: "C" }).lang, "en");
  assert.equal(options(["--lang", "en"], { LANG: "zh_TW" }).lang, "en");
  assert.deepEqual(options(["--port", "4321", "--full-control", "--foreground"]).overrides,
    { port: 4321, mode: "full", daemon: false });
  assert.throws(() => options(["--read-only", "--full-control"]));
  assert.throws(() => options(["--port", "65536"]));
});

test("isolated daemon starts, reports the actual server, stops and resumes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-cli-test-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  const cli = (...args) => execFileSync(process.execPath, ["bin/cli.js", "--lang", "en", ...args],
    { env: { ...process.env, HOME: dir, USERPROFILE: dir }, encoding: "utf8", timeout: 45000 }).trim();
  t.after(() => { try { cli("stop"); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } });
  const sock = net.createServer();
  await new Promise(resolve => sock.listen(0, "127.0.0.1", resolve));
  const port = sock.address().port;
  await new Promise(resolve => sock.close(resolve));
  const url = "http://127.0.0.1:" + port + "/mcp";
  assert.equal(cli("--daemon", "--tunnel", "local", "--read-only", "--root", root, "--port", String(port)), url);
  assert.match(cli("status"), /Running PID \d+/);
  assert.equal(cli("url"), url);
  const uiOut = cli("ui");
  assert.ok(uiOut.startsWith(`http://127.0.0.1:${port}/remote/chat`));
  assert.ok(uiOut.includes("\u2588"));
  const uiHtml = await (await fetch(new URL("/remote/chat", url))).text();
  assert.match(uiHtml, /远程工作台/);
  const uiMdJs = await fetch(new URL("/assets/markdown.js", url));
  assert.equal(uiMdJs.status, 200);
  const legacyUiHtml = await fetch(new URL("/ui", url), { headers: { Accept: "text/html" } });
  assert.equal(legacyUiHtml.status, 404);
  assert.match(legacyUiHtml.headers.get("content-type") || "", /text\/html/);
  assert.ok((await legacyUiHtml.text()).includes('href="/"'));
  const unknownApi = await fetch(new URL("/api/unknown", url));
  assert.equal(unknownApi.status, 404);
  assert.match(unknownApi.headers.get("content-type") || "", /application\/json/);
  const uiBoot = await (await fetch(new URL("/api/ui/bootstrap", url))).json();
  assert.equal(uiBoot.ok, true);
  assert.ok(Array.isArray(uiBoot.sessions));
  const info = await (await fetch(new URL("/", url))).json();
  assert.equal(info.capabilities.writes, false);
  assert.equal(info.capabilities.shell, false);
  assert.deepEqual(info.allowedRoots, [root]);
  const pid = JSON.parse(fs.readFileSync(path.join(dir, ".local-mcp", "cli.pid.json"), "utf8")).pid;
  assert.equal(fs.realpathSync(root), fs.realpathSync(info.allowedRoots[0]));
  if (process.platform === "linux") assert.equal(fs.realpathSync("/proc/" + pid + "/cwd"), fs.realpathSync(root));
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(cli("stop"), "Stopped");
  assert.equal(cli("status"), "Stopped");
  assert.equal(cli("--resume"), url);
});

test("npm tarball allowlist and manifest", t => {
  const dir = execFileSync(process.execPath, ["scripts/pack-npm.js"], { encoding: "utf8" }).trim();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const npm = process.env.npm_execpath;
  const [pack] = JSON.parse(execFileSync(process.execPath, [npm, "pack", "--dry-run", "--json"], { cwd: dir, encoding: "utf8" }));
  const paths = pack.files.map(file => file.path);
  assert.deepEqual([...new Set(paths.map(file => file.split("/")[0]))].sort(),
    ["LICENSE", "NOTICE", "README.md", "bin", "package.json", "src"]);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const root = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.deepEqual(pkg.dependencies, root.dependencies);
  assert.equal(Object.keys(pkg.dependencies).length, 9);
  assert.equal(pkg.version, root.version);
  assert.equal(pkg.name, "localmcp-cli");
  assert.deepEqual(pkg.bin, { localmcp: "bin/cli.js", "localmcp-cli": "bin/cli.js" });
  assert.ok(paths.includes("src/server.js") && paths.includes("bin/cli.js"));
});
test("help and version aliases work in both locales", () => {
  const cli = (...args) => execFileSync(process.execPath, ["bin/cli.js", ...args], { encoding: "utf8" });
  for (const flag of ["-h", "--help"]) {
    const zh = cli(flag, "--lang", "zh");
    const en = cli(flag, "--lang", "en");
    const ja = cli(flag, "--lang", "ja");
    assert.match(zh, /用法:/);
    assert.match(en, /Usage:/);
    assert.match(ja, /使い方:/);
    assert.match(zh, /Quiet_Phoenix/);
    assert.match(zh, /801123215/);
    assert.match(en, /tongfeng5861#foxmail\.com/);
    assert.doesNotMatch(zh + en + ja, /tongfeng5861@foxmail\.com/);
  }
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  for (const flag of ["-v", "--version"]) assert.equal(cli(flag).trim(), pkg.version);
});

test("interactive menu offers option 3 to disconnect when an instance is running and supports Japanese", async t => {
  const { menu, translate, options } = await import("../src/cli/options.js");
  const { PassThrough } = await import("node:stream");
  assert.equal(options([], { LANG: "ja_JP.UTF-8" }).lang, "ja");
  const input = new PassThrough();
  const chunks = [];
  const output = { write: chunk => chunks.push(chunk) };
  input.end("3\n");
  const choice = await menu({}, translate("ja"), input, output, { running: true });
  const text = chunks.join("");
  assert.match(text, /3\. 実行中の接続を切断/);
  assert.deepEqual(choice, { action: "stop" });
});

test("zero exits and backs out of each custom menu including the path prompt", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-menu-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const menu = input => execFileSync(process.execPath, ["bin/cli.js", "--lang", "en"], {
    input, encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir }, timeout: 5000,
  });
  assert.equal(menu("0\n").match(/LocalMCP CLI/g).length, 1);
  const output = menu("2\n3\n3\n0\n2\n1\n0\n0\n0\n0\n0\n");
  assert.deepEqual(output.match(/LocalMCP CLI|Permissions|Directory\n|Path: |Tunnel\n|Run\n/g),
    ["LocalMCP CLI", "Permissions", "Directory\n", "Path: ", "Directory\n", "Tunnel\n", "Run\n", "Tunnel\n", "Directory\n", "Permissions", "LocalMCP CLI"]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("audit and daemon files rotate at five MiB and replace the previous backup", async t => {
  const { createAuditLogger } = await import("../src/core/audit.js");
  const { logLimit } = await import("../src/core/bounded-log.js");
  assert.equal(logLimit, 5 * 1024 * 1024);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-rotation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logger = createAuditLogger({ auditDir: dir });
  for (const marker of ["a", "b"]) {
    for (const name of ["actions.jsonl", "cli.log"])
      fs.writeFileSync(path.join(dir, name), Buffer.alloc(logLimit, marker));
    await logger.record({ tool: "example", ok: true });
    execFileSync(process.execPath, ["--input-type=module", "-e",
      'import { redirectDaemonLog } from "./src/core/bounded-log.js"; redirectDaemonLog(process.argv[1]); console.error("daemon");',
      path.join(dir, "cli.log")]);
    for (const name of ["actions.jsonl", "cli.log"]) {
      const file = path.join(dir, name);
      assert.equal(fs.statSync(file + ".1").size, logLimit);
      assert.equal(fs.readFileSync(file + ".1")[0], marker.charCodeAt(0));
      assert.ok(fs.statSync(file).size < logLimit);
      if (name === "cli.log") assert.equal(fs.readFileSync(file, "utf8").trim(), "daemon");
      else assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).tool, "example");
    }
  }
  assert.equal(fs.readdirSync(dir).length, 4);
});

test("all eight tunnel modes and SSH-less smart routing order", async () => {
  const {
    TUNNEL_PROVIDERS,
    resolveAutoOrder,
    hasActiveTunInterface,
    buildCleanTunnelEnv,
    LOCALHOST_RUN_URL_RE,
  } = await import("../src/cli/tunnel.js");
  assert.deepEqual(TUNNEL_PROVIDERS, [
    "auto",
    "local",
    "tunnl_gg",
    "localhost_run",
    "cloudflare_quick",
    "cloudflare_auth",
    "frp_custom",
    "tailscale_funnel",
  ]);
  for (const mode of TUNNEL_PROVIDERS) {
    assert.equal(options(["--tunnel", mode]).overrides.tunnel, mode);
  }
  assert.deepEqual(
    options(["--tunnel", "tailscale_funnel", "--ts-authkey", "tskey-auth-abc", "--ts-hostname", "my-mac"]).overrides,
    { tunnel: "tailscale_funnel", tsAuthKey: "tskey-auth-abc", tsHostname: "my-mac" },
  );
  assert.throws(() => options(["--tunnel", "invalid_tunnel"]));
  assert.deepEqual(resolveAutoOrder({}, false, false), ["cloudflare_quick"]);
  assert.deepEqual(resolveAutoOrder({ tsEnabled: true }, false, false), ["tailscale_funnel", "cloudflare_quick"]);
  assert.deepEqual(resolveAutoOrder({}, true, false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);
  assert.deepEqual(resolveAutoOrder({}, true, true), ["localhost_run", "cloudflare_quick"]);
  assert.deepEqual(
    resolveAutoOrder({ cfToken: "tok", cfHostname: "mcp.example.com" }, false, false),
    ["cloudflare_auth", "cloudflare_quick"],
  );
  assert.deepEqual(
    resolveAutoOrder({ frpServer: "1.2.3.4", frpDomain: "frp.example.com" }, false, false),
    ["frp_custom", "cloudflare_quick"],
  );
  assert.equal(
    hasActiveTunInterface({ Clash: [{ address: "198.18.0.1", family: "IPv4", internal: false }] }),
    true,
  );
  const env = buildCleanTunnelEnv({ HTTP_PROXY: "http://127.0.0.1:7890", all_proxy: "socks5://127.0.0.1:7891" });
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.all_proxy, undefined);
  assert.ok(env.NO_PROXY.includes("127.0.0.1"));

  // localhost.run banner admin URL must be excluded while assigned single/multi-label lhr.life URLs match
  assert.equal("Connect to https://admin.localhost.run to manage".match(LOCALHOST_RUN_URL_RE), null);
  assert.equal("Docs: https://www.localhost.run".match(LOCALHOST_RUN_URL_RE), null);
  assert.equal("abc123.lhr.life tunneled: https://abc123.lhr.life".match(LOCALHOST_RUN_URL_RE)?.[0], "https://abc123.lhr.life");
  assert.equal("edge.abc123.lhr.life tunneled: https://edge.abc123.lhr.life".match(LOCALHOST_RUN_URL_RE)?.[0], "https://edge.abc123.lhr.life");
});

test("interactive menu configures tailscale_funnel with optional TS_AUTHKEY and hostname", async () => {
  const { menu, translate } = await import("../src/cli/options.js");
  const { PassThrough } = await import("node:stream");

  const input1 = new PassThrough();
  const out1 = [];
  input1.end("2\n3\n1\n8\n\n\n1\n");
  const skipped = await menu({}, translate("en"), input1, { write: c => out1.push(c) });
  assert.equal(skipped.tunnel, "tailscale_funnel");
  assert.equal(skipped.mode, "full");
  assert.equal(skipped.daemon, true);
  assert.equal(skipped.tsAuthKey, undefined);
  assert.equal(skipped.tsHostname, undefined);
  assert.match(out1.join(""), /Tailscale Funnel/);
  assert.match(out1.join(""), /TS_AUTHKEY/);

  const input2 = new PassThrough();
  const out2 = [];
  input2.end("2\n3\n1\n8\n0\n8\ntskey-auth-999\ndev-node\n2\n");
  const custom = await menu({}, translate("zh"), input2, { write: c => out2.push(c) });
  assert.equal(custom.tunnel, "tailscale_funnel");
  assert.equal(custom.daemon, false);
  assert.equal(custom.tsAuthKey, "tskey-auth-999");
  assert.equal(custom.tsHostname, "dev-node");
});

test("Node >= 24 gate rejects Node < 24 and node:sqlite works cleanly across system Node and Electron", async t => {
  const { parseNodeMajor, formatNodeUpgradeMessage, assertSupportedNodeVersion } = await import("../src/core/require-node24.js");
  assert.equal(parseNodeMajor("22.14.0"), 22);
  assert.equal(parseNodeMajor("v24.22.1"), 24);
  assert.ok(formatNodeUpgradeMessage("22.14.0").includes(">= 24.0.0"));

  let exitCode = null;
  let errOut = "";
  const blocked = assertSupportedNodeVersion({
    nodeVersion: "22.14.0",
    writeError: (msg) => { errOut += msg; },
    exit: (code) => { exitCode = code; },
  });
  assert.equal(blocked, false);
  assert.equal(exitCode, 1);
  assert.match(errOut, /24\.0\.0/);

  for (const entry of ["bin/cli.js", "src/server.js", "scripts/check.js"]) {
    const firstStmt = fs.readFileSync(entry, "utf8").split(/\r?\n/).find((line) => line.trim() && !line.startsWith("#!"));
    assert.match(firstStmt || "", /require-node24\.js/, `${entry} must import require-node24.js first`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-sqlite-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { DatabaseSync } = await import("node:sqlite");
  const dbPath = path.join(tmpDir, "sys.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
  const ins = db.prepare("INSERT INTO items (name) VALUES (?)");
  ins.run("alpha");
  const row = db.prepare("SELECT name FROM items WHERE id = ?").get(1);
  assert.equal(row?.name, "alpha");
  db.close();

  const req = createRequire(import.meta.url);
  let electronBin = "";
  try {
    // Check path.txt before require("electron") because electron@45 triggers spawnSync(install.js) download when missing
    const electronPkgDir = path.dirname(req.resolve("electron/package.json"));
    const pathFile = path.join(electronPkgDir, "path.txt");
    if (process.env.ELECTRON_OVERRIDE_DIST_PATH) {
      electronBin = path.join(
        process.env.ELECTRON_OVERRIDE_DIST_PATH,
        fs.existsSync(pathFile) ? fs.readFileSync(pathFile, "utf8").trim() : "electron"
      );
    } else if (fs.existsSync(pathFile)) {
      const relBin = fs.readFileSync(pathFile, "utf8").trim();
      if (relBin) electronBin = path.join(electronPkgDir, "dist", relBin);
    }
  } catch {}
  if (electronBin && fs.existsSync(electronBin)) {
    const eDbPath = path.join(tmpDir, "electron.db");
    const eScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(eDbPath)});`,
      "db.exec('PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);');",
      "db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('node', process.versions.node);",
      "const row = db.prepare('SELECT v FROM kv WHERE k = ?').get('node');",
      "db.close();",
      "console.log(JSON.stringify({ node: process.versions.node, val: row.v }));",
    ].join(" ");
    const out = execFileSync(electronBin, ["--input-type=module", "-e", eScript], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 30000,
    }).trim();
    const parsed = JSON.parse(out.split(/\r?\n/).pop());
    assert.ok(parseNodeMajor(parsed.node) >= 24, `Expected Electron Node >= 24, got ${parsed.node}`);
    assert.equal(parsed.val, parsed.node);
  }
});

test("CLI supports isolated --profile alongside default instance and falls back on port conflict without overwriting live PID", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-cli-multi-"));
  const rootA = path.join(dir, "projA");
  const rootB = path.join(dir, "projB");
  const coordDir = path.join(dir, "coord-locks");
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LOCAL_MCP_COORD_DIR: coordDir };
  const cli = (...args) =>
    execFileSync(process.execPath, ["bin/cli.js", "--lang", "en", ...args], {
      env,
      encoding: "utf8",
      timeout: 45000,
    }).trim();

  t.after(() => {
    try { cli("--profile", "alpha", "stop"); } catch {}
    try { cli("stop"); } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const sock = net.createServer();
  await new Promise((resolve) => sock.listen(0, "127.0.0.1", resolve));
  const sharedPort = sock.address().port;
  await new Promise((resolve) => sock.close(resolve));

  // Start default CLI on sharedPort
  const urlDefault = cli("--daemon", "--tunnel", "local", "--read-only", "--root", rootA, "--port", String(sharedPort));
  assert.equal(urlDefault, `http://127.0.0.1:${sharedPort}/mcp`);
  const defaultPidBefore = JSON.parse(fs.readFileSync(path.join(dir, ".local-mcp", "cli.pid.json"), "utf8"));

  // Start isolated --profile alpha explicitly requesting the ALREADY OCCUPIED sharedPort
  const urlAlpha = cli("--profile", "alpha", "--daemon", "--tunnel", "local", "--read-only", "--root", rootB, "--port", String(sharedPort));
  const alphaPort = Number(new URL(urlAlpha).port);
  assert.notEqual(alphaPort, sharedPort, "Conflicting CLI profile must switch to a free port instead of failing");

  // Default instance PID file and health remain completely untouched
  const defaultPidAfter = JSON.parse(fs.readFileSync(path.join(dir, ".local-mcp", "cli.pid.json"), "utf8"));
  assert.deepEqual(defaultPidAfter, defaultPidBefore);
  const alphaPid = JSON.parse(fs.readFileSync(path.join(dir, ".local-mcp", "profiles", "alpha", "cli.pid.json"), "utf8"));
  assert.equal(alphaPid.port, alphaPort);
  assert.notEqual(alphaPid.pid, defaultPidAfter.pid);

  // Separate deviceId & artifact directories
  const hDefault = await (await fetch(`http://127.0.0.1:${sharedPort}/health`)).json();
  const hAlpha = await (await fetch(`http://127.0.0.1:${alphaPort}/health`)).json();
  assert.ok(hDefault.deviceId && hAlpha.deviceId && hDefault.deviceId !== hAlpha.deviceId);
  assert.notEqual(cli("url"), cli("--profile", "alpha", "url"));

  assert.equal(cli("--profile", "alpha", "stop"), "Stopped");
  assert.match(cli("status"), /Running PID/);
  assert.equal(cli("stop"), "Stopped");

  // Long macOS TMPDIR + --profile socket paths must stay comfortably below Darwin's 104-byte sun_path limit
  const { resolveStartSocketPath } = await import("../src/cli/runtime.js");
  const deepMacProfileHome =
    "/var/folders/jn/h2s6tv791h76hrvb66f711gm0000gn/T/localmcp-cli-multi-9Ln5ik/.local-mcp/profiles/alpha";
  const shortMacSock = resolveStartSocketPath(deepMacProfileHome, {
    platform: "darwin",
    tmpdir: "/var/folders/jn/h2s6tv791h76hrvb66f711gm0000gn/T",
    hasTmp: true,
    uid: 501,
  });
  assert.ok(Buffer.byteLength(shortMacSock, "utf8") <= 92, `socket too long for macOS: ${shortMacSock}`);
  const extremeTmpSock = resolveStartSocketPath(deepMacProfileHome, {
    platform: "darwin",
    tmpdir: "/var/folders/very-deep-runner-user-folder/0000000000000000000000000000000/T",
    hasTmp: true,
    uid: 501,
  });
  assert.ok(Buffer.byteLength(extremeTmpSock, "utf8") <= 92);
  assert.ok(extremeTmpSock.replace(/\\/g, "/").startsWith("/tmp/lmcp-"));
});
