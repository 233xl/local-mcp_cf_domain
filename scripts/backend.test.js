import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
} from "../desktop/runtime-manager.cjs";
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../desktop/frp-helper.cjs";
import tsfunnel from "../desktop/tsfunnel-helper.cjs";
import { migrateLegacyUserData } from "../desktop/migration.cjs";
import hotUpdater from "../desktop/hot-updater.cjs";
import { createAgentHub } from "../src/agents/hub.js";
import {
  buildAgentApiEnv,
  createAntigravityAdapter,
  createClaudeAdapter,
  createCodexAdapter,
  createDefaultProviders,
  createDesktopIdeAdapter,
  createDshAdapter,
  createGeminiCliAdapter,
  createMacQuarantineError,
  createOpenCodeAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  extractMacAppBundlePath,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "../src/agents/providers.js";
import { pushViaCua } from "../src/agents/cua-push.js";
import { createSessionController, scanZCodeSessions } from "../src/ui/sessions.js";
import { createShellManager } from "../src/ui/shell-manager.js";
import { createUiRouter } from "../src/ui/api.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { handleClassicStatelessRpc } from "../src/core/protocol.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../src/core/mesh.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../src/core/context-discovery.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const deferredTempDirs = [];
test.after(async () => {
  for (const dir of deferredTempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-"));
  t.after(async () => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "ENOTEMPTY")) {
        deferredTempDirs.push(dir);
        return;
      }
      throw err;
    }
  });
  return dir;
}

test("desktop launches backend, authenticates, reloads permissions and serves both protocol eras", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_WRITES = false;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = "http://127.0.0.1:" + port;
    const headers = { "x-secret-key": manager.sessionSecret, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const post = (body, extra = {}) => fetch(origin + "/mcp", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    const rpc = async (method, params = {}, modern = false) => {
      const routing = {};
      if (modern) {
        params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
        routing["mcp-protocol-version"] = "2026-07-28";
        routing["mcp-method"] = method;
        if (params.name) routing["mcp-name"] = params.name;
      }
      const res = await post({ jsonrpc: "2.0", id: 1, method, params }, routing);
      assert.equal(res.status, 200);
      if (method === "initialize") {
        assert.ok(res.headers.get("mcp-session-id"), "initialize should return Mcp-Session-Id header");
      } else {
        assert.equal(res.headers.get("mcp-session-id"), null);
      }
      const body = await res.json();
      assert.equal(body.error, undefined);
      return body.result;
    };
    assert.equal((await (await fetch(origin + "/health")).json()).ok, true);
    assert.equal((await fetch(origin + "/mcp", { headers: { "x-forwarded-for": "203.0.113.42" } })).status, 401);
    assert.equal((await fetch(origin + "/mcp", { headers })).status, 405);
    assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).protocolVersion, "2025-11-25");
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    assert.ok((await rpc("server/discover", {}, true)).supportedVersions.includes("2026-07-28"));
    const expectedPlatformToolCount = process.platform === "win32" ? 29 : process.platform === "darwin" ? 24 : 23;
    const client = new Client({ name: "local-mcp-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { requestInit: { headers: { "x-secret-key": manager.sessionSecret } } }));
      assert.equal((await client.listTools()).tools.length, expectedPlatformToolCount);
      assert.equal((await client.callTool({ name: "computer_status", arguments: {} })).structuredContent.platform, process.platform);
    } finally {
      await client.close();
    }
    const tools = (await rpc("tools/list")).tools.map(tool => tool.name);
    assert.equal(tools.length, expectedPlatformToolCount);
    assert.deepEqual((await rpc("tools/list", {}, true)).tools.map(tool => tool.name), tools);
    const invalidRoute = await post({ jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }, { "mcp-method": "server/discover" });
    assert.equal(invalidRoute.status, 400);
    assert.equal((await invalidRoute.json()).error.code, -32020);
    const unsupported = await post({ jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }, { "mcp-method": "tools/list", "mcp-protocol-version": "2099-01-01" });
    assert.equal((await unsupported.json()).error.code, -32022);
    assert.equal((await post({}, { origin: "https://example.invalid" })).status, 403);
    assert.equal((await fetch(origin + "/__local_admin/state", { headers: { ...headers, forwarded: "for=unknown" } })).status, 404);
    const marker = randomUUID();
    const args = { name: "write_file", arguments: { path: "fixture.txt", content: marker, mode: "create" } };
    assert.equal((await rpc("tools/call", args)).isError, true);
    manager.settings.permissions.ALLOW_WRITES = true;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    assert.equal((await rpc("tools/call", args, true)).structuredContent.bytesWritten, marker.length);
    assert.equal((await rpc("tools/call", args)).isError, true);
    assert.equal(await readFile(path.join(dir, "fixture.txt"), "utf8"), marker);
    const read = await rpc("tools/call", { name: "read_file", arguments: { path: "fixture.txt", maxBytes: 2 } });
    assert.equal(read.structuredContent.bytesRead, 2);
    for (const file of [manager.sessionEnvPath, path.dirname(dir)]) {
      assert.equal((await rpc("tools/call", { name: "read_file", arguments: { path: file } })).isError, true);
    }
    // GUIDE.md is intentionally exposed to connected agents and surfaced in computer_status & instructions
    assert.equal((await rpc("tools/call", { name: "write_file", arguments: { path: manager.guidePath, content: "- 优先使用中文简洁回复\n" } })).isError, undefined);
    const statusWithGuide = (await rpc("tools/call", { name: "computer_status", arguments: {} })).structuredContent;
    assert.ok(statusWithGuide.guide.rules.includes("优先使用中文简洁回复"));
    assert.ok((await rpc("server/discover", {}, true)).instructions.includes("优先使用中文简洁回复"));
    assert.equal((await rpc("tools/call", { name: "computer_status", arguments: { extra: true } })).isError, true);
    const audit = await readFile(path.join(manager.auditDir, "actions.jsonl"), "utf8");
    for (const value of [manager.sessionSecret, marker, manager.sessionEnvPath]) assert.ok(!audit.includes(value));
    assert.ok(audit.includes("write_file"));

    // Desktop invocation log reader & live SSE audit stream must surface actions.jsonl entries cleanly
    const initialRecords = manager.readLogs("audit", 100);
    assert.ok(initialRecords.length >= 5, "readLogs('audit') should return recorded tool invocations");
    assert.ok(initialRecords.some(r => r.tool === "write_file" && r.level === "info" && r.message.includes("密钥鉴权")));
    assert.ok(initialRecords.some(r => r.tool === "read_file" && r.level === "error" && r.message.includes("调用失败")));

    manager.sessionPort = port;
    manager.ensureBackendSse(port, manager.sessionSecret);
    await delay(120);
    const liveEventPromise = once(manager, "audit-event");
    await rpc("tools/call", { name: "computer_status", arguments: {} });
    const [liveEvent] = await liveEventPromise;
    assert.equal(liveEvent.tool, "computer_status");
    assert.equal(liveEvent.ok, true);
    const afterLiveRecords = manager.readLogs("audit", 100);
    assert.equal(afterLiveRecords.at(-1).tool, "computer_status");

    await manager.clearLog("audit");
    assert.deepEqual(manager.readLogs("audit", 100), []);
    manager.stopBackendSse();
  } finally {
    await manager.dispose();
  }
});

test("all five agent tools share persistent task handles and enforce terminal states", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID() } });
  const options = { baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() };
  const registry = () => createToolRegistry({ config, auth: createAuthService({ config }), audit: createAuditLogger({ auditDir: config.state.auditDir }), agentHub: createAgentHub(options) });
  let service = registry();
  async function call(name, args) {
    const result = await service.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  await call("agent_register", { agent_id: "worker", delivery_mode: "inbox" });
  assert.ok((await call("agent_list", {})).registered.some(a => a.agentId === "worker"));
  const dispatch = () => call("agent_dispatch", { target: "worker", prompt: "fixture" });
  for (const [action, expected] of [["complete", "completed"], ["fail", "failed"], ["cancel", "cancelled"]]) {
    const job = await dispatch();
    const task_id = job.task?.taskId ?? job.taskId;
    service = registry();
    const result = action => call("agent_result", { task_id, action });
    assert.equal((await result("get")).task.status, "working");
    assert.equal((await result("input_required")).task.status, "input_required");
    assert.equal((await call("agent_notify", { task_id, to_agent: "worker", message: "continue" })).task.status, "working");
    assert.equal((await result(action)).task.status, expected);
    assert.equal((await result("cancel")).task.status, expected);
  }
  assert.ok((await call("agent_notify", { action: "inbox", from_agent: "worker" })).ok);
});

test("FRP configuration round trips with ephemeral credentials", () => {
  const settings = { frpServerAddr: "localhost", frpPublicUrl: "https://example.invalid", frpProxyType: "tcp", frpRemotePort: 9000, frpAuthToken: randomUUID() + ' #"\\\\', frpProtocol: "quic", frpTlsEnable: true };
  assert.ok(frp.isFrpConfigReady(settings));
  const parsed = frp.parseSimpleFrpToml(frp.buildFrpcToml(settings, 8787));
  assert.ok(parsed.authToken === settings.frpAuthToken);
  assert.equal(parsed.protocol, "quic");
  assert.equal(parsed.tlsEnable, true);
  assert.equal(parsed.proxyType, "tcp");
  assert.equal(parsed.remotePort, "9000");
  assert.throws(() => frp.buildFrpcToml(settings, 65536));
  assert.equal(frp.isFrpConfigReady({ ...settings, frpRemotePort: -1 }), false);

  const httpToml = [
    'serverAddr = "1.2.3.4"',
    "serverPort = 7000",
    "[auth]",
    'method = "token"',
    'token = "tok123"',
    "[[proxies]]",
    'name = "mcp"',
    'type = "http"',
    'customDomains = ["mcp.example.com"]',
  ].join("\n");
  const parsedHttp = frp.parseSimpleFrpToml(httpToml);
  assert.equal(parsedHttp.proxyType, "http");
  assert.equal(parsedHttp.customDomain, "mcp.example.com");
  assert.equal(parsedHttp.publicUrl, "https://mcp.example.com");

  const commentOverrideToml = [
    "# publicUrl = https://custom.example.com:8443/mcp",
    'serverAddr = "1.2.3.4"',
    "[[proxies]]",
    'type = "tcp"',
    "remotePort = 18787",
  ].join("\n");
  const parsedComment = frp.parseSimpleFrpToml(commentOverrideToml);
  assert.equal(parsedComment.proxyType, "tcp");
  assert.equal(parsedComment.remotePort, "18787");
  assert.equal(parsedComment.publicUrl, "https://custom.example.com:8443");
});

test("CLI provider persists the parsed result of a real child process", async t => {
  const dir = await temporary(t);
  const marker = randomUUID();
  const script = [
    "#!/usr/bin/env node",
    "process.stderr.write(" + JSON.stringify(marker) + ");",
    "console.log(JSON.stringify({ response: 'fixture result', detail: " + JSON.stringify(marker) + " }, null, 2));",
  ].join("\n");
  if (process.platform === "win32") {
    const pkg = path.join(dir, "node_modules", "@google", "gemini-cli");
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ bin: { gemini: "index.js" } }));
    await writeFile(path.join(pkg, "index.js"), script);
    await writeFile(path.join(dir, "gemini.cmd"), "exit /b 1");
  } else {
    await writeFile(path.join(dir, "gemini"), script, { mode: 0o700 });
  }
  const previous = process.env.PATH;
  const previousGeminiKey = process.env.GEMINI_API_KEY;
  process.env.PATH = dir + path.delimiter + previous;
  process.env.GEMINI_API_KEY = "test-gemini-fixture-key";
  t.after(() => {
    process.env.PATH = previous;
    if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiKey;
  });
  const hub = createAgentHub({ baseDir: dir, defaultCwd: dir, homeDir: dir });
  const job = await hub.dispatchTask({ engine: "gemini", prompt: "fixture" });
  const id = job.task.taskId;
  const deadline = Date.now() + 5000;
  while (hub.store.getTask(id).status === "working" && Date.now() < deadline) await delay(20);
  assert.equal(hub.store.getTask(id).status, "completed");
  assert.equal(hub.store.readTaskOutput(id).text, "fixture result");
});

test("migration restores desktop settings once", async t => {
  const dir = await temporary(t);
  const legacy = path.join(dir, "previous", ".mcp-artifacts");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "desktop-settings.json"), "{}");
  const options = { appDataDir: dir, targetDataDir: path.join(dir, "local-mcp"), legacyNames: ["previous"] };
  assert.ok(migrateLegacyUserData(options).migrated);
  assert.equal(migrateLegacyUserData(options).reason, "already_initialized");
});

test("canonical paths contain reads and writes across directory links", async t => {
  const dir = await temporary(t);
  const root = path.join(dir, "allowed");
  const outside = path.join(dir, "other");
  await mkdir(root);
  await mkdir(outside);
  await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const config = createRuntimeConfig({ cwd: root, env: { SECRET_KEY: randomUUID() } });
  await assert.rejects(config.resolveAllowedPath("link"), /outside/);
  await assert.rejects(config.resolveAllowedPath("link/new", { mustExist: false }), /outside/);
  assert.equal(await config.resolveAllowedPath("new", { mustExist: false }), path.join(await realpath(root), "new"));
});

test("OAuth requires local approval and exchanges a bound S256 code once", async t => {
  const config = createRuntimeConfig({ cwd: await temporary(t), env: { SECRET_KEY: randomUUID() } });
  const auth = createAuthService({ config });
  function request(text, method = "POST", extraHeaders = {}) {
    return Object.assign(Readable.from([Buffer.from(text)]), {
      method,
      headers: { host: "localhost", ...extraHeaders },
    });
  }
  function response() {
    return {
      writeHead(status, headers = {}) { Object.assign(this, { status, headers }); return this; },
      end(body) { this.body = body; },
    };
  }
  const redirect = "http://localhost/callback";
  const registration = response();
  await auth.handleRegister(request(JSON.stringify({ client_name: "Gemini", redirect_uris: [redirect] })), registration);
  assert.equal(registration.status, 201);
  const clientId = JSON.parse(registration.body).client_id;
  const verifier = randomUUID() + randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  // Localized GET /oauth/authorize page (zh / en / ja)
  const getParams = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "local.read",
  });
  const getZh = response();
  await auth.handleAuthorize(
    request("", "GET", { "accept-language": "zh-CN,zh;q=0.9" }),
    getZh,
    new URL(`http://localhost/oauth/authorize?${getParams}`)
  );
  assert.equal(getZh.status, 200);
  assert.ok(getZh.body.includes("授权 Gemini 连接本机") && getZh.body.includes("连接密钥"));

  const getJa = response();
  await auth.handleAuthorize(
    request("", "GET", { "accept-language": "ja-JP,ja;q=0.9" }),
    getJa,
    new URL(`http://localhost/oauth/authorize?${getParams}`)
  );
  assert.equal(getJa.status, 200);
  assert.ok(getJa.body.includes("Gemini の接続を許可") && getJa.body.includes("接続キー"));

  const fields = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: "S256",
    scope: "local.read", approve: "1", state: randomUUID(),
  });
  const authorize = async () => {
    const res = response();
    await auth.handleAuthorize(request(fields.toString()), res, new URL("http://localhost/oauth/authorize"));
    return res;
  };
  const denied = await authorize();
  assert.equal(denied.status, 403);
  assert.ok(String(denied.body).includes("连接密钥不匹配"));

  // Pasting full MCP URL with ?secret-key= also succeeds seamlessly
  fields.set("pin", `https://mcp.example.com/mcp?secret-key=${encodeURIComponent(config.state.secretKey)}`);
  const approved = await authorize();
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.Location);
  assert.equal(callback.searchParams.get("state"), fields.get("state"));
  const payload = new URLSearchParams({ client_id: fields.get("client_id"), redirect_uri: redirect,
    code: callback.searchParams.get("code"), grant_type: "authorization_code", code_verifier: verifier });
  const token = response();
  await auth.handleToken(request(payload.toString()), token);
  assert.equal(token.status, 200);
  const tokenJson = JSON.parse(token.body);
  assert.ok(tokenJson.refresh_token);

  // Stateless token + persisted client registration survive backend restart (fresh createAuthService)
  const restartedAuth = createAuthService({ config });
  const ctx = restartedAuth.authenticateRequest({ headers: { authorization: "Bearer " + tokenJson.access_token } }, callback);
  restartedAuth.requireReadAuth(ctx);
  assert.throws(() => restartedAuth.requireControlAuth("", ctx));

  // Refresh token works across restart
  const refreshPayload = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: tokenJson.refresh_token,
  });
  const refreshed = response();
  await restartedAuth.handleToken(request(refreshPayload.toString()), refreshed);
  assert.equal(refreshed.status, 200);
  const refreshedCtx = restartedAuth.authenticateRequest(
    { headers: { authorization: "Bearer " + JSON.parse(refreshed.body).access_token } },
    callback
  );
  restartedAuth.requireReadAuth(refreshedCtx);

  // Rotating secretKey immediately invalidates previously issued stateless tokens
  const prevSecret = config.state.secretKey;
  config.state.secretKey = randomUUID();
  assert.equal(
    restartedAuth.authenticateRequest({ headers: { authorization: "Bearer " + tokenJson.access_token } }, callback).kind,
    "anonymous"
  );
  config.state.secretKey = prevSecret;

  const replay = response();
  await auth.handleToken(request(payload.toString()), replay);
  assert.equal(replay.status, 400);
});

test("upgraded read_file, write_file, edit_file, apply_patch, transfer_file and search_files work end to end", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  async function callOk(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!res.isError, name + " failed: " + res.content[0].text);
    return res.structuredContent;
  }

  async function callErr(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.equal(res.isError, true, name + " should have failed");
    return res.content[0].text;
  }

  // 1. write_file utf8 + read_file line-range & line numbers & byte offset
  const sampleText = ["alpha", "beta", "gamma", "delta", "epsilon"].join("\r\n") + "\r\n";
  await callOk("write_file", { path: "notes.txt", content: sampleText, mode: "create" });

  const lineSlice = await callOk("read_file", { path: "notes.txt", startLine: 2, endLine: 4, withLineNumbers: true });
  assert.equal(lineSlice.totalLines, 5);
  assert.equal(lineSlice.startLine, 2);
  assert.equal(lineSlice.endLine, 4);
  assert.equal(lineSlice.content, "2: beta\n3: gamma\n4: delta");

  const dshSlice = await callOk("read_file", { path: "notes.txt", offset: 2, limit: 3 });
  assert.equal(dshSlice.content, "2: beta\n3: gamma\n4: delta");
  const chunk1 = await callOk("read_file", { path: "notes.txt", byteOffset: 0, maxBytes: 7 });
  const chunk2 = await callOk("read_file", { path: "notes.txt", byteOffset: chunk1.nextOffset, maxBytes: 100 });
  assert.equal(chunk1.content + chunk2.content, sampleText);
  assert.equal(chunk2.eof, true);

  // 2. write_file base64 binary + append
  const binA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const binB = Buffer.from([0x1a, 0x0a, 0x00, 0x01]);
  await callOk("write_file", { path: "bin/img.bin", content: binA.toString("base64"), encoding: "base64", mode: "create" });
  const binAppend = await callOk("write_file", { path: "bin/img.bin", content: binB.toString("base64"), encoding: "base64", mode: "append" });
  assert.equal(binAppend.totalSize, binA.length + binB.length);
  assert.deepEqual(await readFile(path.join(dir, "bin/img.bin")), Buffer.concat([binA, binB]));

  // 3. edit_file: exact replace, CRLF preservation, atomic rollback on failure, line-range partial fill, dryRun
  const editPreview = await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA", dryRun: true });
  assert.equal(editPreview.dryRun, true);
  assert.ok(editPreview.diff.includes("-beta"));
  assert.equal(await readFile(path.join(dir, "notes.txt"), "utf8"), sampleText);

  await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA" });
  const afterEdit = await readFile(path.join(dir, "notes.txt"), "utf8");
  assert.ok(afterEdit.includes("BETA\r\nGAMMA\r\n"), "CRLF should be preserved");

  // Atomic failure: second edit does not exist -> first edit must NOT be written
  await callErr("edit_file", {
    path: "notes.txt",
    edits: [
      { old_string: "alpha", new_string: "SHOULD_NOT_COMMIT" },
      { old_string: "nonexistent-needle", new_string: "x" },
    ],
  });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).startsWith("alpha\r\n"));

  // Line-range partial fill
  await callOk("edit_file", { path: "notes.txt", startLine: 4, endLine: 4, content: "DELTA_NEW" });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).includes("DELTA_NEW\r\n"));

  // 4. apply_patch: Codex Begin/End Patch (Add + Update + Move + Delete) and unified diff
  const codexPatch = [
    "*** Begin Patch",
    "*** Add File: src/hello.js",
    "+export function greet(name) {",
    "+  return 'hi ' + name;",
    "+}",
    "*** Update File: notes.txt",
    "*** Move to: docs/notes-renamed.txt",
    "@@",
    " alpha",
    "-BETA",
    "+BETA_PATCHED",
    " GAMMA",
    "*** End Patch",
  ].join("\n");
  const patchRes = await callOk("apply_patch", { patch: codexPatch });
  assert.equal(patchRes.format, "codex");
  assert.equal(patchRes.summary.added, 1);
  assert.equal(patchRes.summary.moved, 1);
  assert.ok((await readFile(path.join(dir, "docs/notes-renamed.txt"), "utf8")).includes("BETA_PATCHED\r\n"));

  const unifiedDiff = [
    "--- a/src/hello.js",
    "+++ b/src/hello.js",
    "@@ -1,3 +1,3 @@",
    " export function greet(name) {",
    "-  return 'hi ' + name;",
    "+  return 'hello ' + name;",
    " }",
  ].join("\n");
  const uniRes = await callOk("apply_patch", { patch: unifiedDiff });
  assert.equal(uniRes.format, "unified");
  assert.ok((await readFile(path.join(dir, "src/hello.js"), "utf8")).includes("hello "));

  // Reject path escape in apply_patch
  await callErr("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: ../escape.txt\n+bad\n*** End Patch",
  });

  // 5. transfer_file: write_chunk + read_chunk with SHA-256, stat, copy, move, delete, download_url
  const payloadBuf = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz".repeat(50));
  const fullSha = createHash("sha256").update(payloadBuf).digest("hex");
  const part1 = payloadBuf.subarray(0, 700);
  const part2 = payloadBuf.subarray(700);

  const w1 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: 0,
    truncate: true,
    dataBase64: part1.toString("base64"),
    expectedChunkSha256: createHash("sha256").update(part1).digest("hex"),
  });
  assert.equal(w1.nextOffset, 700);

  const w2 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: w1.nextOffset,
    eof: true,
    dataBase64: part2.toString("base64"),
    expectedFileSha256: fullSha,
  });
  assert.equal(w2.fileSha256, fullSha);

  const r1 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: 0, length: 900 });
  const r2 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: r1.nextOffset, length: 2000 });
  assert.equal(r2.eof, true);
  const reassembled = Buffer.concat([Buffer.from(r1.dataBase64, "base64"), Buffer.from(r2.dataBase64, "base64")]);
  assert.deepEqual(reassembled, payloadBuf);

  const st = await callOk("transfer_file", { action: "stat", path: "xfer/blob.dat" });
  assert.equal(st.exists, true);
  assert.equal(st.sha256, fullSha);

  await callOk("transfer_file", { action: "copy", path: "xfer/blob.dat", destination: "xfer/blob-copy.dat" });
  await callOk("transfer_file", { action: "move", path: "xfer/blob-copy.dat", destination: "xfer/blob-moved.dat" });
  await callOk("transfer_file", { action: "delete", path: "xfer/blob-moved.dat" });
  assert.equal((await callOk("transfer_file", { action: "stat", path: "xfer/blob-moved.dat" })).exists, false);

  // download_url via local ephemeral HTTP server
  const downloadBytes = Buffer.from("downloaded-payload-" + randomUUID());
  const dlServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(downloadBytes);
  });
  await new Promise(resolve => dlServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { dlServer.closeAllConnections?.(); dlServer.close(); });
  const dlPort = dlServer.address().port;
  const dlRes = await callOk("transfer_file", {
    action: "download_url",
    path: "xfer/from-http.bin",
    url: "http://127.0.0.1:" + dlPort + "/file.bin",
    expectedFileSha256: createHash("sha256").update(downloadBytes).digest("hex"),
  });
  assert.equal(dlRes.bytesWritten, downloadBytes.length);
  assert.deepEqual(await readFile(path.join(dir, "xfer/from-http.bin")), downloadBytes);

  // upload_url (raw PUT + multipart POST) via local ephemeral HTTP server
  let putReceived = null;
  let multipartReceived = "";
  const ulServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") putReceived = body;
      else multipartReceived = body.toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, size: body.length }));
    });
  });
  await new Promise(resolve => ulServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { ulServer.closeAllConnections?.(); ulServer.close(); });
  const ulPort = ulServer.address().port;
  const putRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/put" });
  assert.equal(putRes.bytesSent, downloadBytes.length);
  assert.deepEqual(putReceived, downloadBytes);
  const postRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/form", multipartField: "file" });
  assert.equal(postRes.method, "POST");
  assert.ok(multipartReceived.includes('filename="from-http.bin"'));

  // 6. search_files: glob and content regex
  const globRes = await callOk("search_files", { path: ".", pattern: "*.js" });
  assert.ok(globRes.matches.some(m => m.path === "src/hello.js"));

  const grepRes = await callOk("search_files", { path: ".", query: "hello ' \\+", isRegex: true });
  assert.equal(grepRes.matches.length, 1);
  assert.equal(grepRes.matches[0].path, "src/hello.js");
  assert.equal(grepRes.matches[0].line, 2);
});

test("skill directory discovery locks the primary library and autoScanDrives toggles cleanly", async t => {
  const fakeHome = await temporary(t);
  const oldSkillDir = path.join(fakeHome, ".claude", "skills", "legacy-helper");
  const newSkillDir = path.join(fakeHome, ".codex", "skills", "fresh-builder");
  await mkdir(oldSkillDir, { recursive: true });
  await writeFile(path.join(oldSkillDir, "SKILL.md"), "---\nname: legacy-helper\n---\n");
  await delay(30);
  await mkdir(newSkillDir, { recursive: true });
  await writeFile(path.join(newSkillDir, "SKILL.md"), "---\nname: fresh-builder\n---\n");

  const discovered = discoverLocalSkills({ homedir: fakeHome });
  assert.equal(discovered.directories.length, 2);
  assert.deepEqual(discovered.skills.map(skill => skill.name), ["fresh-builder", "legacy-helper"]);
  assert.equal(discovered.activeDirectory.id, "agents");
  const custom = discoverLocalSkills({ homedir: fakeHome, primarySkillDir: path.dirname(newSkillDir) });
  assert.deepEqual(custom.activeDirectory.skills, ["fresh-builder"]);
  assert.equal(discovered.mostRecentSkill.name, "fresh-builder");

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  assert.equal(manager.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => manager.settings.allowedRoots.includes(d)));

  const manualSnap = await manager.setAutoScanDrives(false);
  assert.equal(manualSnap.settings.autoScanDrives, false);
  const reenabledSnap = await manager.setAutoScanDrives(true);
  assert.equal(reenabledSnap.settings.autoScanDrives, true);
  assert.ok(manager.detectSystemDrives().every((d) => reenabledSnap.allowedRoots.includes(d)));
});

test("run_shell executes cross-platform scripts with lossless UTF-8 and workdir support", async t => {
  const dir = await temporary(t);
  const sub = path.join(dir, "sub");
  await mkdir(sub, { recursive: true });
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const cmd =
    process.platform === "win32"
      ? '$msg = "中文UTF8无损输出"; Write-Output "$msg|$((Get-Location).Path)"'
      : 'msg="中文UTF8无损输出"; printf "%s|%s\\n" "$msg" "$(pwd)"';

  const res = await registry.callTool(
    { params: { name: "run_shell", arguments: { command: cmd, workdir: sub } } },
    { kind: "secret-key" }
  );
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(res.structuredContent.exitCode, 0);
  assert.ok(res.structuredContent.stdout.text.includes("中文UTF8无损输出|"));
  assert.ok(res.structuredContent.stdout.text.includes("sub"));
});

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

test("MCP localmcp_info tool verifies full installer SHA-256, rejects corrupted binaries, and triggers post-response request-full-apply", async t => {
  const dataDir = await temporary(t);
  const payload = Buffer.alloc(192 * 1024, 0x42);
  const validSha = createHash("sha256").update(payload).digest("hex");
  const badSha = "f".repeat(64);
  const assetName = process.platform === "darwin" ? "LocalMCP-9.9.9-mac-arm64.zip" : "LocalMCP-9.9.9-win-x64.msi";
  let srvOrigin = "";
  const updateSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        version: "9.9.9",
        notes: ["Full installer SHA-256 verified"],
        releasePage: srvOrigin + "/release",
        downloads: { winSetup: srvOrigin + "/LocalMCP-9.9.9-win-x64.msi", macZip: srvOrigin + "/LocalMCP-9.9.9-mac-arm64.zip", checksums: srvOrigin + "/SHA256SUMS.txt" },
      }));
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(validSha + "  LocalMCP-9.9.9-win-x64.msi\n" + validSha + "  LocalMCP-9.9.9-mac-arm64.zip\n");
      return;
    }
    if (req.url === "/LocalMCP-9.9.9-win-x64.msi" || req.url === "/LocalMCP-9.9.9-mac-arm64.zip") {
      if (req.method === "HEAD") return res.writeHead(200, { "content-length": String(payload.length) }).end();
      return res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payload.length) }).end(payload);
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => updateSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { updateSrv.closeAllConnections?.(); updateSrv.close(); });
  srvOrigin = "http://127.0.0.1:" + updateSrv.address().port;
  const manager = new RuntimeManager(root, { dataDir, isBundled: true, mode: "installed", updateSources: [srvOrigin + "/version.json"], allowLoopbackPatchForTests: true });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dataDir];
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://self-update-keep-alive.trycloudflare.com";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  const fullApplyEvents = [];
  manager.on("request-full-apply", (prep) => fullApplyEvents.push(prep));
  try {
    await manager.spawnBackend(manager.generation, port);
    const mcpUrl = "http://127.0.0.1:" + port + "/mcp";
    const callMcp = async (name, args = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "x-secret-key": manager.sessionSecret, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result.structuredContent;
    };
    const checkRes = await callMcp("localmcp_info", { action: "check" });
    assert.equal(checkRes.hasUpdate, true);
    assert.equal(checkRes.updateMode, "full");
    assert.equal(checkRes.expectedBytes, payload.length);
    manager.updateInfo.sha256Map = { [assetName]: badSha };
    await assert.rejects(() => manager.downloadAndPrepareUpdate(), /SHA-256/);
    assert.equal(existsSync(path.join(manager.downloadsDir, assetName)), false);
    manager.updateInfo.sha256Map = { [assetName]: validSha };
    const applyRes = await callMcp("localmcp_info", { action: "apply" });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.mode, "full-installer");
    assert.equal(applyRes.sha256, validSha);
    for (let i = 0; i < 40 && fullApplyEvents.length === 0; i++) await delay(100);
    assert.equal(fullApplyEvents.length, 1);
    assert.equal(existsSync(fullApplyEvents[0].installerPath), true);
  } finally {
    await manager.dispose();
  }
});

test("local desktop serves MCP without a tunnel and rejects foreign HTTP origins and hosts", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local" });
  manager.connectAndVerifyTunnel = () => assert.fail("unexpected tunnel");
  try {
    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    const endpoint = "http://127.0.0.1:" + state.sessionPort;
    assert.equal(state.connectorUrl, endpoint + "/mcp");
    assert.equal((await fetch(endpoint + "/__local_admin/state")).status, 401);
    assert.equal((await fetch(endpoint, { headers: { origin: "https://example.invalid" } })).status, 403);
    assert.equal((await fetch(endpoint, { headers: { forwarded: "for=unknown" } })).status, 403);
    const badHost = await new Promise((resolve, reject) => {
      httpGet(endpoint, { headers: { host: "example.invalid" } }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(badHost, 403);
    const client = new Client({ name: "local-mode-test", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(state.connectorUrl)));
      await client.callTool({ name: "agent_register", arguments: { agent_id: "mesh-fixture", engine: "custom", delivery_mode: "inbox" } });
      const agents = await client.callTool({ name: "agent_list", arguments: {} });
      assert.ok(agents.structuredContent.engines.some(engine => engine.engine === "dsh"));
      assert.ok(agents.structuredContent.engines.some(engine => engine.engine === "workbuddy"));
    } finally { await client.close(); }
    installMesh(dir, [], dir);
    const script = path.join(dir, "localmcp-mesh", "mesh.mjs");
    const meshCall = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], {
      env: { ...process.env, LOCALMCP_URL: state.connectorUrl }, encoding: "utf8", timeout: 8000, windowsHide: true,
    }));
    assert.ok(meshCall("list").engines.some(engine => engine.engine === "dsh"));
    const receipt = meshCall("dispatch", "mesh-fixture", "temporary inbox check");
    assert.ok(receipt.task.taskId);
    const result = meshCall("result", receipt.task.taskId);
    assert.equal(result.task.taskId, receipt.task.taskId);
    uninstallMesh(dir, dir);
    await manager.setWorkspaceRoots([]);
    const admin = await fetch(endpoint + "/__local_admin/state", { headers: { "x-secret-key": manager.sessionSecret } });
    assert.deepEqual((await admin.json()).allowedRoots, []);
    assert.deepEqual(manager.loadSettings().allowedRoots, []);
    const key = manager.settings.persistedSecretKey;
    await manager.stopSession();
    manager.saveSettings({ connectionMode: "tunnel" });
    assert.equal(manager.loadSettings().persistedSecretKey, key);
  } finally { await manager.dispose(); }
});

test("mesh links are selective and collisions preserve unrelated skills", async t => {
  const home = await temporary(t);
  const src = path.join(home, ".agents", "skills", "localmcp-mesh");
  const claude = path.join(home, ".claude", "skills", "localmcp-mesh");
  const conflict = path.join(home, ".dsh", "skills", "localmcp-mesh");
  await mkdir(conflict, { recursive: true });
  await writeFile(path.join(conflict, "SKILL.md"), "user skill");
  assert.throws(() => installMesh("", ["claude","dsh"], home));
  assert.equal(meshInstalled("", home), false);
  await assert.rejects(realpath(claude));
  installMesh("", ["claude","workbuddy"], home);
  assert.equal(await realpath(claude), await realpath(src));
  assert.ok(discoverLocalSkills({ homedir: home }).directories.find(d => d.id === "claude").linked);
  uninstallMesh("", home);
  await assert.rejects(realpath(claude));
  await assert.rejects(realpath(src));
  assert.equal(await readFile(path.join(conflict, "SKILL.md"), "utf8"), "user skill");
});

test("community prompt ignores 1st/2nd launch with 0-4 calls, triggers strictly at 5/50/200/1000 call milestones, snoozes 3 days, and generates 36-char UUID secrets", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    // Default random secret is now a standard 36-char UUID
    assert.match(manager.settings.persistedSecretKey, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // Connecting and relaunching with < 5 calls must NOT show prompt
    manager.saveSettings({ everConnected: true, totalToolCalls: 4 });
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000).shouldShow, false);

    // 1st milestone: 5 calls
    manager.saveSettings({ totalToolCalls: 5 });
    const at5 = manager.getCommunityPromptState(1000);
    assert.equal(at5.shouldShow, true);
    assert.equal(at5.milestone, 5);
    assert.equal(at5.qqGroup, "801123215");

    manager.respondCommunityPrompt("snooze", 1000);
    const threeDays = 3 * 24 * 60 * 60 * 1000;
    assert.equal(manager.getCommunityPromptState(1000 + threeDays - 1).shouldShow, false);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays);

    // 2nd milestone: 50 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 50 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 1000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 1000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 2000).shouldShow, false);

    // 3rd milestone: 200 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 200 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 3000).shouldShow, true);
    manager.respondCommunityPrompt("snooze", 1000 + threeDays + 3000);
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 4000).shouldShow, false);

    // 4th milestone: 1000 calls breaks through active snooze immediately
    manager.saveSettings({ totalToolCalls: 1000 });
    assert.equal(manager.getCommunityPromptState(1000 + threeDays + 5000).shouldShow, true);

    // Dismissing hides permanently even across higher call counts & relaunches
    manager.respondCommunityPrompt("dismiss", 1000 + threeDays + 5000);
    manager.saveSettings({ totalToolCalls: 5000 });
    await manager.initialize();
    assert.equal(manager.getCommunityPromptState(1000 + threeDays * 20).shouldShow, false);
  } finally {
    await manager.dispose();
  }
});

test("desktop_inspect and desktop_act enforce permissions and call bundled Cua Driver when available", async t => {
  const dir = await temporary(t);
  const { resolveCuaDriverBinary, disposeCuaClient } = await import("../src/tools/desktop-cua.js");
  t.after(() => disposeCuaClient());
  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      ...process.env,
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_GUI: "0",
      ALLOW_SCREENSHOT: "0",
      SECRET_KEY: "test-cua-key-1234",
    },
  });
  const auth = createAuthService(config);
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const agentHub = createAgentHub({ baseDir: config.state.artifactDir });
  const registry = createToolRegistry({ config, auth, audit, agentHub });
  const names = registry.descriptors.map((d) => d.name);
  assert.ok(names.includes("desktop_inspect"));
  assert.ok(names.includes("desktop_act"));

  const denied = await registry.callTool(
    { params: { name: "desktop_act", arguments: { tool: "click", arguments: { pid: 1, x: 1, y: 1 } } } },
    { kind: "secret-key" }
  );
  assert.equal(denied.isError, true);

  const bin = resolveCuaDriverBinary();
  if (bin) {
    const enabledConfig = createRuntimeConfig({
      cwd: dir,
      env: {
        ...process.env,
        LOCAL_CONTROL_ROOTS: dir,
        ALLOW_GUI: "1",
        ALLOW_SCREENSHOT: "1",
        SECRET_KEY: "test-cua-key-1234",
      },
    });
    const enabledRegistry = createToolRegistry({
      config: enabledConfig,
      auth: createAuthService(enabledConfig),
      audit,
      agentHub,
    });
    const blockedTool = await enabledRegistry.callTool(
      { params: { name: "desktop_act", arguments: { tool: "install_extension", arguments: {} } } },
      { kind: "secret-key" }
    );
    assert.equal(blockedTool.isError, true);

    const listed = await enabledRegistry.callTool(
      { params: { name: "desktop_inspect", arguments: { action: "list_windows" } } },
      { kind: "secret-key" }
    );
    assert.notEqual(listed.isError, true, JSON.stringify(listed));
    const text = listed.content?.[0]?.text || "";
    assert.ok(text.length > 10);
  }
});

test("silent single-user updater handoff covers Windows /S user-dir, legacy takeover, and macOS .app.zip swap", async t => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../desktop/hot-updater.cjs");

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
  const { getUiCopy } = await import("../src/ui/copy.js");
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

test("ChatGPT secret-key mode strips mixed-auth securitySchemes while blocking unauthenticated MCP and exposing OAuth discovery on named tunnels", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  const namedOrigin = ["https", "://", "mcp-fixed.invalid"].join("");
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = randomUUID();
  manager.activeProvider = "cloudflare_auth";
  manager.publicOrigin = namedOrigin;
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret, {
    tunnelMode: "cloudflare_auth",
    publicMcpUrl: namedOrigin + "/mcp",
  });

  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");

    // 1. Named tunnel exposes oauth: true and serves /.well-known/* without secret-key
    const health = await (await fetch(origin + "/health")).json();
    assert.equal(health.quickTunnelProtected, false);
    assert.equal(health.oauth, true);

    const prmRes = await fetch(origin + "/.well-known/oauth-protected-resource");
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, namedOrigin + "/mcp");
    assert.deepEqual(prm.authorization_servers, [namedOrigin]);

    const asRes = await fetch(origin + "/.well-known/oauth-authorization-server");
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.equal(asMeta.issuer, namedOrigin);

    // 2. Unauthenticated remote tunnel POST /mcp (initialize / tools/list) is strictly blocked with 401 + WWW-Authenticate
    const unauthPost = await fetch(origin + "/mcp", {
      method: "POST",
      headers: {
        "x-forwarded-for": "203.0.113.42",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "1.0" } },
      }),
    });
    assert.equal(unauthPost.status, 401);
    assert.ok(
      (unauthPost.headers.get("www-authenticate") || "").includes(
        `resource_metadata="${namedOrigin}/.well-known/oauth-protected-resource/mcp"`
      )
    );

    // 3. Secret-key authenticated tools/list omits _meta.securitySchemes so ChatGPT NONE auth never triggers mixed-auth error
    const keyUrl = `${origin}/mcp?secret-key=${encodeURIComponent(manager.sessionSecret)}`;
    const listClassic = await fetch(keyUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listClassic.status, 200);
    const toolsClassic = (await listClassic.json()).result.tools;
    const expectedPlatformToolCount = process.platform === "win32" ? 29 : process.platform === "darwin" ? 24 : 23;
    assert.equal(toolsClassic.length, expectedPlatformToolCount);
    assert.equal(toolsClassic.some(tool => tool.name === "run_applescript"), process.platform === "darwin");
    assert.equal(toolsClassic.some(tool => tool.name === "run_powershell"), process.platform === "win32");
    assert.ok(toolsClassic.every(tool => tool._meta?.securitySchemes === undefined));
    assert.ok(toolsClassic.every(tool => tool.inputSchema?.properties?.control_pin === undefined));

    const listModern = await fetch(keyUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    assert.equal(listModern.status, 200);
    const toolsModern = (await listModern.json()).result.tools;
    assert.ok(toolsModern.every(tool => tool._meta?.securitySchemes === undefined));
  } finally {
    await manager.dispose();
  }
});

test("multi-language copy, localized release notes, and release-asset readiness verification", async t => {
  const { getUiCopy, pickLocalizedNotes, resolveUiLocale } = await import("../src/ui/copy.js");

  assert.equal(resolveUiLocale("auto", "zh-CN"), "zh");
  assert.equal(resolveUiLocale("auto", "ja-JP"), "ja");
  assert.equal(resolveUiLocale("auto", "en-US"), "en");
  assert.equal(resolveUiLocale("auto", "fr-FR"), "en");
  assert.equal(resolveUiLocale("ja", "zh-CN"), "ja");

  assert.equal(getUiCopy("zh").desktop.nav.settings, "通用设置");
  assert.equal(getUiCopy("zh").desktop.nav.about, "更新 / 关于");
  assert.equal(getUiCopy("en").desktop.nav.settings, "General");
  assert.equal(getUiCopy("en").desktop.nav.about, "Update / About");
  assert.equal(getUiCopy("ja").desktop.nav.settings, "一般設定");
  assert.equal(getUiCopy("ja").desktop.nav.about, "更新 / 概要");
  assert.equal(getUiCopy("zh").desktop.library.badgePrimary, "主技能库");
  assert.equal(getUiCopy("zh").desktop.library.badgeMesh, "已协同");
  assert.equal(getUiCopy("en").desktop.library.badgePrimary, "Primary");
  assert.equal(getUiCopy("ja").desktop.library.badgeMesh, "連携済");
  for (const locale of ["zh", "en", "ja"]) {
    assert.equal(getUiCopy(locale).desktop.library.badgeAcp, "ACP");
    assert.ok(getUiCopy(locale).desktop.library.statusAcpReady);
  }
  assert.equal(getUiCopy("zh").desktop.settings.secDisplay, "界面与语言");
  assert.equal(getUiCopy("en").desktop.settings.secDisplay, "Display & Language");
  assert.equal(getUiCopy("ja").desktop.settings.secDisplay, "表示と言語");
  assert.equal(getUiCopy("zh").desktop.about.copyInfoBtn, "复制信息");
  assert.equal(getUiCopy("en").desktop.about.copyInfoBtn, "Copy Info");
  assert.equal(getUiCopy("ja").desktop.about.copyInfoBtn, "情報をコピー");
  assert.equal(getUiCopy("zh").desktop.about.cancelDownloadBtn, "取消下载");
  assert.equal(getUiCopy("en").desktop.about.cancelDownloadBtn, "Cancel");
  assert.equal(getUiCopy("ja").desktop.about.cancelDownloadBtn, "キャンセル");
  assert.ok(getUiCopy("zh").desktop.about.cancelledDownloadToast);
  assert.ok(getUiCopy("en").desktop.about.cancelledDownloadToast);
  assert.ok(getUiCopy("ja").desktop.about.cancelledDownloadToast);

  const sampleUpdate = {
    notes: ["中文说明"],
    notesI18n: {
      zh: ["中文说明"],
      en: ["English note"],
      ja: ["日本語の更新内容"],
    },
  };
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "zh"), ["中文说明"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "en"), ["English note"]);
  assert.deepEqual(pickLocalizedNotes(sampleUpdate, "ja"), ["日本語の更新内容"]);

  // Verify checkForUpdates skips unreleased 404 manifests and selects published release with notesI18n
  const dir = await temporary(t);
  let srvOrigin = "";
  const srv = createHttpServer((req, res) => {
    if (req.url === "/unreleased-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "99.0.0",
          notes: ["未构建完的版本"],
          notesI18n: { zh: ["未构建完的版本"], en: ["Pending build"], ja: ["ビルド中"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/missing-99-manifest.json",
            winSetup: srvOrigin + "/missing-99-setup.exe",
            macZip: srvOrigin + "/missing-99-mac.zip",
          },
        })
      );
      return;
    }
    if (req.url === "/published-version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "98.0.0",
          notes: ["已就绪中文更新"],
          notesI18n: { zh: ["已就绪中文更新"], en: ["Published EN note"], ja: ["公開済み更新"] },
          releasePage: srvOrigin + "/releases",
          downloads: {
            patchManifest: srvOrigin + "/ready-98-manifest.json",
            winSetup: srvOrigin + "/ready-98-setup.exe",
            macZip: srvOrigin + "/ready-98-mac.zip",
          },
        })
      );
      return;
    }
    if (req.url === "/ready-98-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "98.0.0" }));
      return;
    }
    if (req.url === "/ready-98-setup.exe" || req.url === "/ready-98-mac.zip") {
      res.writeHead(200, { "content-length": "1024" });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  srvOrigin = ["http", "://127.0.0.1:", String(srv.address().port)].join("");

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    updateSources: [srvOrigin + "/unreleased-version.json", srvOrigin + "/published-version.json"],
  });
  manager.saveSettings({ language: "ja" });
  assert.equal(manager.getSnapshot().settings.language, "ja");

  const upd = await manager.checkForUpdates({ silent: false });
  assert.equal(upd.hasUpdate, true);
  assert.equal(upd.latestVersion, "98.0.0");
  assert.deepEqual(upd.notesI18n.ja, ["公開済み更新"]);

  const { buildReleaseNotesMarkdown } = await import("./format-release-notes.mjs");
  const { computeReleasesToPrune } = await import("./prune-old-releases.mjs");
  const mdBody = buildReleaseNotesMarkdown({
    tagName: "v98.1.0",
    versionMeta: {
      version: "98.1.0",
      notesI18n: {
        zh: ["第一条中文说明", "第二条中文说明"],
        en: ["First EN note", "Second EN note"],
        ja: ["日本語ノート1", "日本語ノート2"],
      },
    },
    checksumLines: ["abc123  LocalMCP-98.1.0-win-x64.msi"],
  });
  assert.ok(mdBody.indexOf("win-x64.msi") < mdBody.indexOf("mac-arm64.dmg"));
  assert.ok(mdBody.indexOf("mac-arm64.dmg") < mdBody.indexOf("win-x64-portable.zip"));

  const ghSrv = createHttpServer((req, res) => {
    if (req.url === "/gh-latest") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v98.1.0",
          html_url: "https://github.com/ssesweb/local-mcp/releases/tag/v98.1.0",
          body: mdBody,
          assets: [
            { name: "LocalMCP-98.1.0-win-x64.msi", browser_download_url: "https://example.com/win.msi" },
            { name: "LocalMCP-98.1.0-mac-arm64.zip", browser_download_url: "https://example.com/mac.zip" },
            { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/SHA256SUMS.txt" },
          ],
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => ghSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => { ghSrv.closeAllConnections?.(); ghSrv.close(); });
  const ghParsed = await manager.fetchSingleUpdateSource(`http://127.0.0.1:${ghSrv.address().port}/gh-latest`);
  assert.equal(ghParsed.checksumsUrl, "https://example.com/SHA256SUMS.txt");
  assert.deepEqual(ghParsed.notesI18n.zh, ["第一条中文说明", "第二条中文说明"]);
  assert.deepEqual(ghParsed.notesI18n.en, ["First EN note", "Second EN note"]);
  assert.deepEqual(ghParsed.notesI18n.ja, ["日本語ノート1", "日本語ノート2"]);

  const prunePlan = computeReleasesToPrune(
    ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18", "v0.0.17", "v0.0.1"],
    "0.1.9"
  );
  assert.equal(prunePlan.activeSeries, "0.1");
  assert.deepEqual(prunePlan.keep, ["v0.1.9", "v0.1.8", "v0.1.0", "v0.0.18"]);
  assert.deepEqual(prunePlan.prune, ["v0.0.17", "v0.0.1"]);
});

test("unified tool catalog auto-injects mesh skill, cleans up on disable, and pins GUIDE.md to top of MCP instructions", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await import("../src/core/mesh.js");
  const { TOOL_CATALOG } = await import("../src/core/tool-catalog.js");

  assert.ok(TOOL_CATALOG.some((e) => e.id === "codex" && e.engine === "codex"));
  assert.ok(TOOL_CATALOG.some((e) => e.id === "cursor" && e.meshTarget === true));

  const userSkillDir = path.join(home, ".cursor", "skills", "custom-user-skill");
  await mkdir(userSkillDir, { recursive: true });
  await writeFile(path.join(userSkillDir, "SKILL.md"), "---\nname: custom-user-skill\ndescription: keep me\n---\n");

  const sync1 = autoSyncMesh("", home, new Set(["codex"]));
  assert.equal(sync1.ok, true);
  assert.ok(sync1.linkedIds.includes("cursor"));
  assert.ok(sync1.linkedIds.includes("codex"));
  assert.equal(sync1.linkedIds.includes("windsurf"), false);

  await mkdir(path.join(home, ".zcode"), { recursive: true });
  const sync2 = autoSyncMesh("", home, new Set(["codex"]));
  assert.ok(sync2.linkedIds.includes("zcode"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    const discovered = await manager.discoverLocalTools({ autoSync: false, homedir: home });
    assert.equal(discovered.autoInjectMesh, true);
    const cursorRow = discovered.catalogRows.find((r) => r.id === "cursor");
    assert.ok(cursorRow);
    assert.equal(cursorRow.hasMesh, true);
    assert.equal(cursorRow.skillCount, 2);

    const afterOff = await manager.setAutoInjectMesh(false, { homedir: home });
    assert.equal(afterOff.autoInjectMesh, false);
    assert.equal(afterOff.installed, false);
    const cursorRowAfter = afterOff.catalogRows.find((r) => r.id === "cursor");
    assert.equal(cursorRowAfter.hasMesh, false);
    assert.equal(cursorRowAfter.skillCount, 1);
    assert.ok((await readFile(path.join(userSkillDir, "SKILL.md"), "utf8")).includes("keep me"));

    manager.saveGuideContent("- 默认中文直答\n- 删除先移回收站");
    const preview = await manager.buildInstructionPreview(undefined, { homedir: home });
    const guideIdx = preview.instructions.indexOf("Priority user guide");
    const defaultIdx = preview.instructions.indexOf("Default working practices:");
    assert.ok(guideIdx > 0 && guideIdx < 220, `expected GUIDE at top (<220), got ${guideIdx}`);
    assert.ok(guideIdx < defaultIdx);
    assert.ok(preview.instructions.includes("- 默认中文直答"));

    const liveOverride = await manager.buildInstructionPreview("- 临时预览规则", { homedir: home });
    assert.ok(liveOverride.instructions.includes("- 临时预览规则"));
  } finally {
    cleanupOwnedMeshEverywhere("", home);
    await manager.dispose();
  }
});


test("fast-search query builders, Everything loopback index acceleration, and zero-hit fallback", async t => {
  const { buildEverythingSearchQuery, extractMdfindSpec, fastSearchCandidateFiles } = await import("../src/core/fast-search.js");

  const evQuery = buildEverythingSearchQuery("C:\\Users\\demo\\Documents", "*.pdf");
  assert.ok(evQuery.includes('"C:\\Users\\demo\\Documents\\"'));
  assert.ok(evQuery.includes("file:"));
  assert.ok(evQuery.includes('"*.pdf"'));
  assert.ok(evQuery.includes("!\\node_modules\\"));

  const mdPdf = extractMdfindSpec("**/*.pdf");
  assert.deepEqual(mdPdf, { predicate: 'kMDItemFSName == "*.pdf"c', authoritativeZero: true });
  const mdSub = extractMdfindSpec("renderer-src");
  assert.deepEqual(mdSub, { predicate: 'kMDItemFSName == "*renderer-src*"c', authoritativeZero: false });

  if (process.platform === "win32") {
    const dir = await realpath(await temporary(t));
    const sub = path.join(dir, "contracts");
    const nm = path.join(dir, "node_modules", "pkg");
    await mkdir(sub, { recursive: true });
    await mkdir(nm, { recursive: true });
    const contractFile = path.join(sub, "q4-agreement.txt");
    const ignoredFile = path.join(nm, "q4-agreement.txt");
    const secretEnv = path.join(dir, ".env");
    await writeFile(contractFile, "Signed Q4 contract Clause 42\n");
    await writeFile(ignoredFile, "node_modules noise\n");
    await writeFile(secretEnv, "SECRET_KEY=hidden\n");

    let fakeResults = [
      { type: "file", path: sub, name: "q4-agreement.txt" },
      { type: "file", path: nm, name: "q4-agreement.txt" },
      { type: "file", path: dir, name: ".env" },
    ];

    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const s = u.searchParams.get("search") || "";
      res.writeHead(200, { "content-type": "application/json" });
      if (!s) {
        res.end(JSON.stringify({ totalResults: 1200, results: [] }));
        return;
      }
      res.end(JSON.stringify({ totalResults: fakeResults.length, results: fakeResults }));
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });

    const prevHttp = process.env.EVERYTHING_HTTP_URL;
    const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
    process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
    t.after(() => {
      if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
      else process.env.EVERYTHING_HTTP_URL = prevHttp;
      if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
      else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
    });

    const fastRes = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "*agreement*",
      includeHidden: false,
      maxResults: 20,
      assertPublicPath: (p) => {
        if (path.basename(p) === ".env") throw new Error("blocked");
      },
      matchesFilePattern: (rel, name) => name.includes("agreement") || rel.includes("agreement"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.ok(fastRes);
    assert.equal(fastRes.engine, "everything");
    assert.deepEqual(fastRes.matches.map((m) => m.path), ["contracts/q4-agreement.txt"]);

    const config = createRuntimeConfig({
      cwd: dir,
      env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: config.state.auditDir }),
      agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
    });

    const hitRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "*.txt", query: "Clause 42" } } },
      { kind: "secret-key" }
    );
    assert.equal(hitRes.isError, undefined);
    assert.equal(hitRes.structuredContent.engine, "everything");
    assert.equal(hitRes.structuredContent.count, 1);
    assert.equal(hitRes.structuredContent.matches[0].path, "contracts/q4-agreement.txt");

    fakeResults = [];
    const freshFile = path.join(sub, "brand-new.txt");
    await writeFile(freshFile, "fresh\n");
    const fallbackRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "brand-new.txt" } } },
      { kind: "secret-key" }
    );
    assert.equal(fallbackRes.isError, undefined);
    assert.equal(fallbackRes.structuredContent.count, 1);
    assert.equal(fallbackRes.structuredContent.matches[0].path, "contracts/brand-new.txt");
  }
});

test("auto-localized skills (zh/en/ja), session.env auto-discovery, and cross-platform localmcp-calendar skill pack", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const calStorage = path.join(home, ".test-calendar-store");
  const { autoSyncMesh, uninstallMesh } = await import("../src/core/mesh.js");
  const { buildDefaultHints } = await import("../src/core/context-discovery.js");

  assert.ok(buildDefaultHints("win32", "zh")[0].includes("edit_file"));
  assert.ok(buildDefaultHints("darwin", "en")[0].includes("Prefer edit_file"));
  assert.ok(buildDefaultHints("darwin", "ja")[0].includes("を優先し"));

  autoSyncMesh("", home, new Set(["codex"]), "zh");
  const meshMdPath = path.join(home, ".agents", "skills", "localmcp-mesh", "SKILL.md");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("本地多智能体协作"));

  autoSyncMesh("", home, new Set(["codex"]), "en");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("Multi-Agent Collaboration"));

  autoSyncMesh("", home, new Set(["codex"]), "ja");
  assert.ok((await readFile(meshMdPath, "utf8")).includes("ローカルマルチエージェント連携"));

  uninstallMesh("", home);
  await assert.rejects(readFile(meshMdPath, "utf8"));

  const manager = new RuntimeManager(root, { dataDir });
  try {
    manager.saveSettings({ language: "zh" });
    const afterEnable = await manager.setSkillPackEnabled("calendar", true, { homedir: home });
    const calPack = afterEnable.skillPacks.find((p) => p.id === "calendar");
    assert.ok(calPack);
    assert.equal(calPack.installed, true);
    assert.equal(calPack.platformBadge, "WIN · MAC");

    const calMdPath = path.join(home, ".agents", "skills", "localmcp-calendar", "SKILL.md");
    const calScriptPath = path.join(home, ".agents", "skills", "localmcp-calendar", "calendar.mjs");
    assert.ok((await readFile(calMdPath, "utf8")).includes("本地日程写入与查询"));

    manager.saveSettings({ language: "en" });
    const enDiscovered = await manager.discoverLocalTools({ autoSync: true, homedir: home });
    assert.equal(enDiscovered.skillPacks.find((p) => p.id === "calendar").title, "Local Calendar & Reminders");
    assert.ok((await readFile(calMdPath, "utf8")).includes("Local Calendar & Reminders"));

    const runCal = (...cliArgs) =>
      JSON.parse(
        execFileSync(process.execPath, [calScriptPath, ...cliArgs], {
          encoding: "utf8",
          timeout: 10000,
          windowsHide: true,
          env: {
            ...process.env,
            LOCALMCP_CALENDAR_MOCK: "1",
            LOCALMCP_CALENDAR_DIR: calStorage,
          },
        })
      );

    const added = runCal(
      "add",
      "--title",
      "v0.1.4 Release Sync",
      "--start",
      "2026-12-08T10:00:00Z",
      "--duration",
      "45",
      "--location",
      "Room A",
      "--notes",
      "Verify Everything & Calendar pack",
      "--reminder",
      "10"
    );
    assert.equal(added.ok, true);
    assert.equal(added.event.title, "v0.1.4 Release Sync");
    const icsRaw = await readFile(added.event.icsPath, "utf8");
    assert.ok(icsRaw.includes("BEGIN:VCALENDAR"));
    assert.ok(icsRaw.includes("SUMMARY:v0.1.4 Release Sync"));
    assert.ok(icsRaw.includes("TRIGGER:-PT10M"));

    const listed = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listed.count, 1);
    assert.equal(listed.events[0].id, added.event.id);

    const removed = runCal("remove", "--id", added.event.id);
    assert.equal(removed.ok, true);
    const listedAfter = runCal("list", "--from", "2026-12-08T00:00:00Z", "--days", "3");
    assert.equal(listedAfter.count, 0);

    const afterDisable = await manager.setSkillPackEnabled("calendar", false, { homedir: home });
    assert.equal(afterDisable.skillPacks.find((p) => p.id === "calendar").installed, false);
    await assert.rejects(readFile(calMdPath, "utf8"));
  } finally {
    await manager.dispose();
  }
});


test("slimmed MCP context keeps tools/list under 16KB, prunes cross-platform tools, and preserves OAuth _meta only when needed", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: "1234567890", CONNECTION_MODE: "tunnel", TUNNEL_MODE: "cloudflare_named", PUBLIC_MCP_URL: "https://mcp.example.com/mcp" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const secretTools = registry.descriptorsFor({ kind: "secret-key" });
  const secretChars = JSON.stringify(secretTools).length;
  assert.ok(secretChars < 16000, `Expected slimmed tools/list < 16000 chars, got ${secretChars}`);
  assert.ok(secretTools.every((tool) => tool._meta === undefined && tool.title === undefined));
  assert.ok(secretTools.every((tool) => tool.inputSchema?.properties?.control_pin === undefined));

  const oauthTools = registry.descriptorsFor({ kind: "oauth" });
  assert.ok(oauthTools.some((tool) => tool._meta?.["openai/toolInvocation/invoking"]));
  assert.ok(oauthTools.some((tool) => Array.isArray(tool._meta?.securitySchemes)));

  const statusRes = await registry.callTool(
    { params: { name: "computer_status", arguments: {} } },
    { kind: "secret-key" }
  );
  assert.equal(statusRes.isError, undefined);
  assert.ok(Array.isArray(statusRes.structuredContent.localSkills.skills));
  assert.ok(statusRes.structuredContent.hints.every((h) => !h.startsWith("[用户引导]")));
});

test("RuntimeManager constructor safely cleans legacy hot-update junctions and desktop UI guards against shrink/undef regressions", async t => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const { getHotUpdatePaths } = req("../desktop/hot-updater.cjs");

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

test("expose_port proxies local HTTP, redirects, and WebSocket through LocalMCP tunnel with strict guards", async t => {
  const dir = await temporary(t);
  const upstream = createHttpServer((req, res) => {
    if (req.url.startsWith("/hello")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        url: req.url,
        host: req.headers.host,
        secretHeader: req.headers["x-secret-key"] || null,
      }));
      return;
    }
    if (req.url === "/echo" && req.method === "POST") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(Buffer.concat(chunks));
      });
      return;
    }
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/done?from=redir" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  upstream.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || req.url !== "/ws") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on("data", (buf) => {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode !== 0x1) return;
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      const offset = masked ? 6 : 2;
      const payload = Buffer.alloc(len);
      if (masked) {
        const mask = buf.subarray(2, 6);
        for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i % 4];
      } else {
        buf.copy(payload, 0, offset, offset + len);
      }
      const reply = Buffer.from("echo:" + payload.toString("utf8"));
      const frame = Buffer.concat([Buffer.from([0x81, reply.length]), reply]);
      socket.write(frame);
    });
  });

  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections?.(); upstream.close(resolve); }));

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const wsOrigin = ["ws", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open tunnel and verify idempotent reuse on same port
    const opened = await callTool("expose_port", { action: "open", port: upstreamPort, ttlMinutes: 10, label: "demo" });
    assert.equal(opened.isError, undefined);
    const { token, pathPrefix } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.equal(pathPrefix, `/p/${token}/`);

    const reopened = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(reopened.structuredContent.token, token);

    // 2. List active tunnels
    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.count, 1);
    assert.equal(listed.structuredContent.tunnels[0].port, upstreamPort);

    // 3. Bare /p/<token> redirects to /p/<token>/
    const bareRes = await fetch(`${origin}/p/${token}`, { redirect: "manual" });
    assert.equal(bareRes.status, 302);
    assert.equal(bareRes.headers.get("location"), `/p/${token}/`);

    // 4. Proxied GET strips x-secret-key and adds x-robots-tag
    const helloRes = await fetch(`${origin}/p/${token}/hello?x=1`, {
      headers: { "x-secret-key": manager.sessionSecret },
    });
    assert.equal(helloRes.status, 200);
    assert.equal(helloRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const helloJson = await helloRes.json();
    assert.equal(helloJson.url, "/hello?x=1");
    assert.equal(helloJson.secretHeader, null);

    // 5. Proxied POST preserves body
    const echoRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "hello-tunnel" });
    assert.equal(echoRes.status, 200);
    assert.equal(await echoRes.text(), "hello-tunnel");

    // 6. Upstream relative Location redirect is rewritten under /p/<token>/
    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/done?from=redir`);

    // 7. WebSocket upgrade passthrough works end-to-end
    const wsReply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsOrigin}/p/${token}/ws`);
      const timer = setTimeout(() => reject(new Error("WebSocket echo timed out")), 5000);
      ws.addEventListener("open", () => ws.send("ping-tunnel"));
      ws.addEventListener("message", (ev) => {
        clearTimeout(timer);
        ws.close();
        resolve(String(ev.data));
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(wsReply, "echo:ping-tunnel");

    // 8. Guard: cannot expose LocalMCP's own port
    const selfBlocked = await callTool("expose_port", { action: "open", port });
    assert.equal(selfBlocked.isError, true);

    // 9. Close tunnel and verify immediate 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/hello`);
    assert.equal(afterClose.status, 404);

    // 10. Guard: ALLOW_OPEN=false blocks open while list still works
    manager.settings.permissions.ALLOW_OPEN = false;
    manager.writeSessionEnvFile(port, manager.sessionSecret);
    assert.equal((await fetch(origin + "/__local_admin/reload", { method: "POST", headers })).status, 200);
    const blockedByPerm = await callTool("expose_port", { action: "open", port: upstreamPort });
    assert.equal(blockedByPerm.isError, true);
    const listStillWorks = await callTool("expose_port", { action: "list" });
    assert.equal(listStillWorks.isError, undefined);
    assert.equal(listStillWorks.structuredContent.count, 0);
  } finally {
    await manager.dispose();
  }
});


test("expose_port mode='reverse' relays HTTP over authenticated WebSocket from remote sandbox", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. Open reverse relay without specifying a local port
    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "linux-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayUrl, relayKey, connected } = opened.structuredContent;
    assert.ok(token && token.length >= 16);
    assert.ok(relayKey && relayKey.length >= 16);
    assert.ok(relayUrl.includes(`/r/${token}?key=`));
    assert.equal(connected, false);

    // 2. Before client connects, preview returns 502
    const beforeConn = await fetch(`${origin}/p/${token}/`);
    assert.equal(beforeConn.status, 502);

    // 3. list() must not expose relayKey
    const listedBefore = await callTool("expose_port", { action: "list" });
    assert.equal(listedBefore.structuredContent.tunnels[0].relayKey, undefined);
    assert.equal(listedBefore.structuredContent.tunnels[0].connected, false);

    // 4. Wrong relay key is rejected
    const badWsRejected = await new Promise((resolve) => {
      const badWs = new WebSocket(relayUrl.replace(relayKey, "wrong-key"));
      badWs.addEventListener("open", () => { badWs.close(); resolve(false); });
      badWs.addEventListener("error", () => resolve(true));
      badWs.addEventListener("close", () => resolve(true));
    });
    assert.equal(badWsRejected, true);

    // 5. Connect authenticated reverse relay client
    const ws = new WebSocket(relayUrl);
    t.after(() => { try { ws.close(); } catch {} });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay ready timed out")), 5000);
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "ready") {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.addEventListener("error", (err) => { clearTimeout(timer); reject(err); });
    });

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type !== "http_req") return;
      if (msg.path === "/redir") {
        ws.send(JSON.stringify({
          type: "http_res",
          id: msg.id,
          status: 302,
          headers: { location: "/target" },
          bodyBase64: "",
        }));
        return;
      }
      const reqBody = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, "base64").toString("utf8") : "";
      const out = JSON.stringify({ method: msg.method, path: msg.path, body: reqBody, secretHeader: msg.headers["x-secret-key"] || null });
      ws.send(JSON.stringify({
        type: "http_res",
        id: msg.id,
        status: 200,
        headers: { "content-type": "application/json" },
        bodyBase64: Buffer.from(out, "utf8").toString("base64"),
      }));
    });

    const listedConnected = await callTool("expose_port", { action: "list" });
    assert.equal(listedConnected.structuredContent.tunnels[0].connected, true);

    // 6. GET, POST, and relative redirect all work end-to-end
    const getRes = await fetch(`${origin}/p/${token}/index.html?v=1`, { headers: { "x-secret-key": manager.sessionSecret } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const getJson = await getRes.json();
    assert.equal(getJson.path, "/index.html?v=1");
    assert.equal(getJson.secretHeader, null);

    const postRes = await fetch(`${origin}/p/${token}/echo`, { method: "POST", body: "from-browser" });
    assert.equal(postRes.status, 200);
    assert.equal((await postRes.json()).body, "from-browser");

    const redirRes = await fetch(`${origin}/p/${token}/redir`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/p/${token}/target`);

    // 7. Close tears down relay and returns 404
    const closed = await callTool("expose_port", { action: "close", token });
    assert.equal(closed.structuredContent.removedCount, 1);
    const afterClose = await fetch(`${origin}/p/${token}/`);
    assert.equal(afterClose.status, 404);
    try { ws.close(); } catch {}
  } finally {
    await manager.dispose();
  }
});


test("expose_port mode='reverse' relays HTTP over HTTPS long-poll + POST fallback", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = ["http", "://127.0.0.1:", String(port)].join("");
    const headers = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const callTool = async (name, args) => {
      const res = await fetch(origin + "/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    const opened = await callTool("expose_port", { action: "open", mode: "reverse", ttlMinutes: 10, label: "poll-sandbox" });
    assert.equal(opened.isError, undefined);
    const { token, relayHttpUrl, relayKey } = opened.structuredContent;
    assert.ok(relayHttpUrl && relayHttpUrl.includes(`/r/${token}?key=`));

    // Wrong key rejected with 403
    const badPoll = await fetch(relayHttpUrl.replace(relayKey, "bad-key"));
    assert.equal(badPoll.status, 403);

    // Start one long-poll GET, then fire browser request and submit POST response
    const pollPromise = fetch(relayHttpUrl);
    await delay(50);

    const listed = await callTool("expose_port", { action: "list" });
    assert.equal(listed.structuredContent.tunnels[0].connected, true);

    const browserPromise = fetch(`${origin}/p/${token}/hello?via=poll`, {
      method: "POST",
      body: "ping-poll",
    });

    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    const reqMsg = await pollRes.json();
    assert.equal(reqMsg.type, "http_req");
    assert.equal(reqMsg.path, "/hello?via=poll");
    assert.equal(Buffer.from(reqMsg.bodyBase64, "base64").toString("utf8"), "ping-poll");

    const postRes = await fetch(relayHttpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "http_res",
        id: reqMsg.id,
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
        bodyBase64: Buffer.from("pong-poll", "utf8").toString("base64"),
      }),
    });
    assert.equal(postRes.status, 200);

    const browserRes = await browserPromise;
    assert.equal(browserRes.status, 200);
    assert.equal(browserRes.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(await browserRes.text(), "pong-poll");

    await callTool("expose_port", { action: "close", token });
    assert.equal((await fetch(relayHttpUrl)).status, 404);
  } finally {
    await manager.dispose();
  }
});


test("desktop settings atomic backup self-heals corrupted JSON and per-agent session switch persists", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    manager.saveSettings({ deviceName: "HealthyBox", disabledSessionEngines: ["dsh"] });
    // Second write populates .bak with previous valid settings
    manager.saveSettings({ deviceName: "HealthyBoxV2", disabledSessionEngines: ["dsh", "claude"] });
    assert.deepEqual(manager.settings.disabledSessionEngines, ["dsh", "claude"]);

    // Corrupt primary desktop-settings.json
    await writeFile(manager.settingsPath, "{ broken json !!!", "utf8");
    const recovered = manager.loadSettings();
    assert.equal(recovered.deviceName, "HealthyBox");
    assert.deepEqual(recovered.disabledSessionEngines, ["dsh"]);

    // Per-agent session toggle persists cleanly
    await manager.setSessionEngineEnabled("codex", false, { homedir: dir });
    assert.ok(manager.settings.disabledSessionEngines.includes("codex"));
    await manager.setSessionEngineEnabled("codex", true, { homedir: dir });
    assert.equal(manager.settings.disabledSessionEngines.includes("codex"), false);

    // resetSettingsToDefaults restores clean defaults
    const snap = manager.resetSettingsToDefaults();
    assert.equal(snap.settings.deviceName, "");
    assert.deepEqual(manager.settings.disabledSessionEngines, []);
  } finally {
    await manager.dispose();
  }
});

test("RuntimeManager hot-syncs external desktop-settings.json writes without stale memory overwrite", async t => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  try {
    manager.saveSettings({ deviceName: "AgentSyncBox", theme: "light" });
    assert.equal(manager.getSnapshot().dataDir, dir);
    assert.equal(manager.getSnapshot().settings.frpConfigured, false);

    let emittedSnapshot = null;
    manager.on("state", (snap) => {
      emittedSnapshot = snap;
    });

    // Simulate malformed mid-write JSON on disk: should safely no-op without crashing
    const current = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    await writeFile(manager.settingsPath, "{ invalid", "utf8");
    assert.equal(manager.syncSettingsFromDiskIfChanged({ emit: true }), false);

    // Simulate external Agent atomically writing FRP settings onto disk
    const updated = {
      ...current,
      tunnelProvider: "frp_custom",
      frpServerAddr: "frp.agent.example",
      frpServerPort: 7443,
      frpAuthToken: "agent-secret-token",
      frpProxyType: "http",
      frpCustomDomain: "mcp.agent.example",
      frpPublicUrl: "https://mcp.agent.example/mcp",
    };
    const nextMtime = new Date(Date.now() + 2000);
    await writeFile(manager.settingsPath, JSON.stringify(updated, null, 2), "utf8");
    const fsSync = await import("node:fs");
    fsSync.utimesSync(manager.settingsPath, nextMtime, nextMtime);

    const changed = manager.syncSettingsFromDiskIfChanged({ emit: true });
    assert.equal(changed, true);
    assert.equal(manager.settings.tunnelProvider, "frp_custom");
    assert.equal(manager.settings.frpServerAddr, "frp.agent.example");
    assert.equal(manager.settings.frpServerPort, 7443);
    assert.equal(manager.settings.frpPublicUrl, "https://mcp.agent.example");
    assert.ok(emittedSnapshot);
    assert.equal(emittedSnapshot.settings.frpConfigured, true);
    assert.equal(emittedSnapshot.settings.tunnelProvider, "frp_custom");

    // Subsequent unrelated saveSettings must preserve externally written FRP settings
    manager.saveSettings({ theme: "dark" });
    const persisted = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    assert.equal(persisted.theme, "dark");
    assert.equal(persisted.tunnelProvider, "frp_custom");
    assert.equal(persisted.frpServerAddr, "frp.agent.example");
    assert.equal(persisted.frpPublicUrl, "https://mcp.agent.example");
  } finally {
    await manager.dispose();
  }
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
  const dmgGen = req("../desktop/build/dmg-guide-gen.cjs");
  const hu = req("../desktop/hot-updater.cjs");
  const { adoptDownloadedCloudflareCert } = req("../desktop/runtime-manager.cjs");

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

test("cleanupAllManagedSkillsEverywhere and cleanCachesAndInjections remove managed skills and caches while preserving user skills and config", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const { autoSyncMesh, cleanupAllManagedSkillsEverywhere } = await import("../src/core/mesh.js");
  const { installSkillPack } = await import("../src/core/skill-packs.js");

  await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
  await mkdir(path.join(home, ".claude", "skills"), { recursive: true });
  await mkdir(path.join(home, ".cursor", "skills"), { recursive: true });
  await mkdir(path.join(home, ".gemini", "skills"), { recursive: true });

  autoSyncMesh("", home, new Set(["codex", "claude"]), "zh");
  installSkillPack("localmcp-calendar", {
    primarySkillDir: "",
    homedir: home,
    locale: "zh",
    detectedEngines: new Set(["codex", "claude"]),
  });

  // Extra managed skill directory outside mesh/calendar names
  const extraManaged = path.join(home, ".gemini", "skills", "localmcp-extra");
  await mkdir(extraManaged, { recursive: true });
  await writeFile(path.join(extraManaged, "SKILL.md"), "---\nname: localmcp-extra\n---\n<!-- localmcp-managed: extra -->\n");

  // User-created unmanaged skills and user symlink must be preserved
  const userPrimarySkill = path.join(home, ".agents", "skills", "my-custom-skill");
  await mkdir(userPrimarySkill, { recursive: true });
  await writeFile(path.join(userPrimarySkill, "SKILL.md"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  const userLinkedSkill = path.join(home, ".claude", "skills", "my-custom-skill");
  await symlink(userPrimarySkill, userLinkedSkill, process.platform === "win32" ? "junction" : "dir");
  const userCodexSkill = path.join(home, ".codex", "skills", "user-only");
  await mkdir(userCodexSkill, { recursive: true });
  await writeFile(path.join(userCodexSkill, "SKILL.md"), "# User Only\n");

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  rmgr.saveSettings({
    deviceName: "KeepMyName",
    autoInjectMesh: true,
    enabledSkillPacks: ["localmcp-calendar"],
  });
  await writeFile(rmgr.guidePath, "# My Personal Guide\n");
  await writeFile(rmgr.baseEnvPath, "MCP_SERVER_NAME=KeepEnv\n");
  await writeFile(path.join(rmgr.downloadsDir, "old-installer.msi"), "x".repeat(4096));
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), JSON.stringify({ clients: ["c1"] }));
  await writeFile(rmgr.mainLogPath, "log line 1\n".repeat(40));
  await writeFile(path.join(rmgr.logDir, "desktop-main.log.1"), "rotated log\n");
  await writeFile(path.join(rmgr.auditDir, "actions.jsonl"), '{"tool":"read_file"}\n');

  const hotRoot = path.join(rmgr.artifactDir, "hot-update");
  const legacyVerDir = path.join(hotRoot, "versions", "v0.1.9");
  const targetKeepDir = path.join(dir, "keep-node-modules");
  await mkdir(targetKeepDir, { recursive: true });
  await writeFile(path.join(targetKeepDir, "dep.json"), '{"keep":true}');
  await mkdir(legacyVerDir, { recursive: true });
  await writeFile(path.join(legacyVerDir, "stale.bin"), "y".repeat(2048));
  await symlink(targetKeepDir, path.join(legacyVerDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(hotRoot, "active.json"), JSON.stringify({ version: "0.1.10", dir: legacyVerDir }));

  const res = await rmgr.cleanCachesAndInjections({ homedir: home });
  assert.equal(res.ok, true);
  assert.ok(res.removedSkills >= 4, `expected >= 4 removed skills, got ${res.removedSkills}`);
  assert.ok(res.freedBytes >= 6144, `expected >= 6144 freed bytes, got ${res.freedBytes}`);
  assert.equal(rmgr.settings.autoInjectMesh, false);
  assert.equal(rmgr.settings.deviceName, "KeepMyName");

  // Managed skills are gone
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".agents", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(path.join(home, ".codex", "skills", "localmcp-mesh")));
  await assert.rejects(() => stat(path.join(home, ".claude", "skills", "localmcp-calendar")));
  await assert.rejects(() => stat(extraManaged));

  // User skills remain intact
  assert.equal(await readFile(path.join(userPrimarySkill, "SKILL.md"), "utf8"), "---\nname: my-custom-skill\n---\n# User Skill\n");
  assert.ok((await stat(userLinkedSkill)).isDirectory());
  assert.equal(await readFile(path.join(userCodexSkill, "SKILL.md"), "utf8"), "# User Only\n");

  // Caches & legacy hot-update cleared without harming junction targets; user config preserved
  await assert.rejects(() => stat(path.join(rmgr.downloadsDir, "old-installer.msi")));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));
  await assert.rejects(() => stat(path.join(rmgr.logDir, "desktop-main.log.1")));
  await assert.rejects(() => stat(hotRoot));
  assert.equal(await readFile(path.join(targetKeepDir, "dep.json"), "utf8"), '{"keep":true}');
  assert.equal(await readFile(rmgr.mainLogPath, "utf8"), "");
  assert.equal(await readFile(path.join(rmgr.auditDir, "actions.jsonl"), "utf8"), "");
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# My Personal Guide\n");
  assert.equal(await readFile(rmgr.baseEnvPath, "utf8"), "MCP_SERVER_NAME=KeepEnv\n");
  const persisted = JSON.parse(await readFile(rmgr.settingsPath, "utf8"));
  assert.equal(persisted.deviceName, "KeepMyName");
  assert.equal(persisted.autoInjectMesh, false);

  // Calling cleanupAllManagedSkillsEverywhere again is a clean no-op
  const second = cleanupAllManagedSkillsEverywhere("", home);
  assert.equal(second.removedCount, 0);
  assert.deepEqual(second.removedPaths, []);
});

test("factoryReset rotates 36-char UUID key and respects clearGuide flag, and prepareUninstall enforces mode guard", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const rmgr = new RuntimeManager(root, { dataDir, mode: "installed" });
  t.after(() => rmgr.dispose());
  const oldKey = "custom-old-secret-123456";
  rmgr.saveSettings({
    deviceName: "OldDevice",
    theme: "dark",
    customSecretKey: oldKey,
    frpServerAddr: "frp.example.com",
  });
  await writeFile(rmgr.guidePath, "# Keep Me First\n");
  await writeFile(rmgr.baseEnvPath, "SECRET_KEY=from-dotenv\n");
  await writeFile(path.join(rmgr.artifactDir, "oauth-clients.json"), "{}");

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const snapKeepGuide = await rmgr.factoryReset({ clearGuide: false, homedir: home });
  assert.equal(snapKeepGuide.settings.deviceName, "");
  assert.equal(snapKeepGuide.settings.theme, "auto");
  assert.equal(snapKeepGuide.settings.frpServerAddr, "");
  assert.equal(snapKeepGuide.settings.customSecretKey.length, 36);
  assert.match(snapKeepGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapKeepGuide.settings.customSecretKey, oldKey);
  assert.equal(await readFile(rmgr.guidePath, "utf8"), "# Keep Me First\n");
  await assert.rejects(() => stat(rmgr.baseEnvPath));
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "oauth-clients.json")));

  const keyAfterFirstReset = snapKeepGuide.settings.customSecretKey;
  const snapClearGuide = await rmgr.factoryReset({ clearGuide: true, homedir: home });
  assert.equal(snapClearGuide.settings.customSecretKey.length, 36);
  assert.match(snapClearGuide.settings.customSecretKey, uuidRe);
  assert.notEqual(snapClearGuide.settings.customSecretKey, keyAfterFirstReset);
  await assert.rejects(() => stat(rmgr.guidePath));
  assert.equal(rmgr.readGuideContent(), "");

  // Dev mode must refuse self-uninstall
  const devMgr = new RuntimeManager(root, { dataDir: path.join(dir, "dev-data"), mode: "dev" });
  t.after(() => devMgr.dispose());
  await assert.rejects(() => devMgr.prepareUninstall({ purgeAllData: false, homedir: home }), /源码开发目录/);

  // Installed mode prepareUninstall succeeds and clears hot-update cache
  const hotDir = path.join(rmgr.artifactDir, "hot-update", "versions", "v0.1.10");
  await mkdir(hotDir, { recursive: true });
  await writeFile(path.join(hotDir, "a.js"), "console.log(1);");
  const uninstPrep = await rmgr.prepareUninstall({ purgeAllData: false, homedir: home });
  assert.equal(uninstPrep.ok, true);
  assert.equal(uninstPrep.purgeAllData, false);
  await assert.rejects(() => stat(path.join(rmgr.artifactDir, "hot-update")));

  const winUninstPs1 = hotUpdater.buildWindowsUninstallScript();
  assert.ok(winUninstPs1.includes("msiexec.exe"));
  assert.ok(winUninstPs1.includes("Uninstall *.exe"));
  const macUninstSh = hotUpdater.buildMacUninstallScript();
  assert.ok(macUninstSh.includes("$HOME/.Trash"));
  assert.ok(macUninstSh.includes("/usr/bin/hdiutil detach"));
});

test("injectWixUninstallCleanup injects non-upgrade WiX CustomAction and win-uninstall-cleanup.ps1 passes PowerShell AST check", async t => {
  const { injectWixUninstallCleanup } = await import("../desktop/build/build-release.cjs");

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

function listZipEntryNames(zipBuf) {
  const names = [];
  for (let i = 0; i <= zipBuf.length - 46; i += 1) {
    if (zipBuf.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLen = zipBuf.readUInt16LE(i + 28);
    const extraLen = zipBuf.readUInt16LE(i + 30);
    const commentLen = zipBuf.readUInt16LE(i + 32);
    if (i + 46 + nameLen > zipBuf.length) continue;
    names.push(zipBuf.subarray(i + 46, i + 46 + nameLen).toString("utf8"));
    i += 46 + nameLen + extraLen + commentLen - 1;
  }
  return names;
}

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

test("search_files filters, time ranges, maxDepth, sorting, metadata, and cross-platform query builders", async t => {
  const {
    normalizeExtensions,
    parseTimeFilter,
    normalizeSearchOptions,
    windowsFileTimeToMs,
  } = await import("../src/core/search-filters.js");
  const { buildEverythingSearchQuery, extractMdfindSpec } = await import("../src/core/fast-search.js");

  // 1. Unit checks for filter normalization and time parsing
  assert.deepEqual(normalizeExtensions(["pdf", ".PNG", "*.JPG", " .tar.gz ", "", "pdf"]), [
    "pdf",
    "png",
    "jpg",
    "tar.gz",
  ]);

  const fixedNow = Date.parse("2026-12-08T12:00:00.000Z");
  assert.equal(parseTimeFilter("24h", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 24 * 3600 * 1000);
  assert.equal(parseTimeFilter("7d", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 7 * 86400 * 1000);
  assert.equal(parseTimeFilter("-30m", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 30 * 60 * 1000);
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedAfter", { boundary: "after", nowMs: fixedNow }),
    Date.parse("2026-12-01T00:00:00.000Z")
  );
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedBefore", { boundary: "before", nowMs: fixedNow }),
    Date.parse("2026-12-01T23:59:59.999Z")
  );
  assert.throws(() => parseTimeFilter("not-a-valid-date", "modifiedAfter"), /Invalid time filter/);

  // 2026-01-01T00:00:00.000Z in Windows FILETIME (100ns ticks since 1601-01-01)
  const expected2026Ms = Date.parse("2026-01-01T00:00:00.000Z");
  const ft2026 = String(BigInt(expected2026Ms) * 10000n + 116444736000000000n);
  assert.equal(windowsFileTimeToMs(ft2026), expected2026Ms);
  assert.equal(windowsFileTimeToMs("0"), null);
  assert.equal(windowsFileTimeToMs("18446744073709551615"), null);
  assert.equal(windowsFileTimeToMs(""), null);

  assert.throws(() => normalizeSearchOptions({}), /Provide at least one search or filter criterion/);
  assert.throws(() => normalizeSearchOptions({ fileType: "dir", query: "hello" }), /Cannot combine fileType="dir"/);
  const depthOnlyOpts = normalizeSearchOptions({ maxDepth: 2, sortBy: "mtime", sortOrder: "asc" });
  assert.equal(depthOnlyOpts.maxDepth, 2);
  assert.equal(depthOnlyOpts.sortBy, "mtime");
  assert.equal(depthOnlyOpts.sortOrder, "asc");

  // 2. Cross-platform index query builders (Windows Everything + macOS Spotlight mdfind)
  const evDirQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", { fileType: "dir" });
  assert.ok(evDirQuery.includes("folder:"));
  assert.ok(!evDirQuery.includes("file:"));
  const evExtQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", {
    fileType: "file",
    extensions: [".PDF", "png"],
  });
  assert.ok(evExtQuery.includes("file:"));
  assert.ok(evExtQuery.includes("ext:pdf;png"));
  const evAnyQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "report", { fileType: "any" });
  assert.ok(!evAnyQuery.includes("file:") && !evAnyQuery.includes("folder:"));

  const mdExt = extractMdfindSpec("", { extensions: [".pdf", "png"] });
  assert.equal(mdExt.predicate, '(kMDItemFSName == "*.pdf"c || kMDItemFSName == "*.png"c)');
  const mdDirAndTime = extractMdfindSpec("", {
    fileType: "dir",
    modifiedAfterMs: Date.parse("2026-12-01T00:00:00.000Z"),
    createdBeforeMs: Date.parse("2026-12-08T00:00:00.000Z"),
  });
  assert.ok(mdDirAndTime.predicate.includes('kMDItemContentType == "public.folder"'));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSContentChangeDate >= $time.iso(2026-12-01T00:00:00Z)"));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSCreationDate <= $time.iso(2026-12-08T00:00:00Z)"));
  assert.equal(mdDirAndTime.authoritativeZero, false);

  // 3. End-to-end search_files against a real 3-level directory tree (fallback walk)
  const dir = await realpath(await temporary(t));
  const sub1 = path.join(dir, "sub1");
  const sub2 = path.join(dir, "sub2");
  const deep = path.join(sub1, "deep");
  await mkdir(deep, { recursive: true });
  await mkdir(sub2, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const fOldestRoot = path.join(dir, "root-oldest.pdf");
  const fNewPng = path.join(dir, "root-new.png");
  const fMidPdf = path.join(sub1, "mid.pdf");
  const fMidTxt = path.join(sub1, "mid.txt");
  const fDeepVeryOld = path.join(deep, "very-old.pdf");
  const fDeepTxt = path.join(deep, "deep.txt");

  await writeFile(fOldestRoot, "1234567890");
  await writeFile(fNewPng, "x".repeat(500));
  await writeFile(fMidPdf, "y".repeat(120));
  await writeFile(fMidTxt, "line1\nfound target-needle in depth 2\n");
  await writeFile(fDeepVeryOld, "old");
  await writeFile(fDeepTxt, "found target-needle in depth 3\n");

  await utimes(fOldestRoot, nowSec - 10 * 86400, nowSec - 10 * 86400);
  await utimes(fNewPng, nowSec - 3600, nowSec - 3600);
  await utimes(fMidPdf, nowSec - 3 * 86400, nowSec - 3 * 86400);
  await utimes(fMidTxt, nowSec - 2 * 86400, nowSec - 2 * 86400);
  await utimes(fDeepVeryOld, nowSec - 30 * 86400, nowSec - 30 * 86400);
  await utimes(fDeepTxt, nowSec - 1800, nowSec - 1800);

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const callSearch = (argumentsObj) =>
    registry.callTool({ params: { name: "search_files", arguments: argumentsObj } }, { kind: "secret-key" });

  // Reference scenario: earliest files within 2 levels
  const earliestDepth2 = await callSearch({
    path: dir,
    maxDepth: 2,
    sortBy: "mtime",
    sortOrder: "asc",
    maxResults: 2,
  });
  assert.equal(earliestDepth2.isError, undefined);
  assert.equal(earliestDepth2.structuredContent.truncated, true);
  assert.deepEqual(
    earliestDepth2.structuredContent.matches.map((m) => m.path),
    ["root-oldest.pdf", "sub1/mid.pdf"]
  );
  const firstMatch = earliestDepth2.structuredContent.matches[0];
  assert.equal(firstMatch.isDirectory, false);
  assert.equal(firstMatch.size, 10);
  assert.ok(typeof firstMatch.mtime === "string" && !Number.isNaN(Date.parse(firstMatch.mtime)));
  assert.ok(typeof firstMatch.birthtime === "string" && !Number.isNaN(Date.parse(firstMatch.birthtime)));

  // Extension filter with mixed case and leading dots
  const extRes = await callSearch({ path: dir, extensions: [".PDF", "png"], sortBy: "size", sortOrder: "desc" });
  assert.equal(extRes.isError, undefined);
  assert.deepEqual(
    extRes.structuredContent.matches.map((m) => m.path),
    ["root-new.png", "sub1/mid.pdf", "root-oldest.pdf", "sub1/deep/very-old.pdf"]
  );

  // Relative time filter: modifiedAfter / modifiedBefore
  const recentRes = await callSearch({ path: dir, modifiedAfter: "5d", sortBy: "mtime", sortOrder: "desc" });
  assert.equal(recentRes.isError, undefined);
  const recentPaths = recentRes.structuredContent.matches.map((m) => m.path);
  assert.ok(recentPaths.includes("sub1/deep/deep.txt"));
  assert.ok(recentPaths.includes("root-new.png"));
  assert.ok(!recentPaths.includes("root-oldest.pdf"));
  assert.ok(!recentPaths.includes("sub1/deep/very-old.pdf"));

  const olderRes = await callSearch({ path: dir, modifiedBefore: "5d", sortBy: "mtime", sortOrder: "asc" });
  assert.equal(olderRes.isError, undefined);
  assert.deepEqual(
    olderRes.structuredContent.matches.map((m) => m.path),
    ["sub1/deep/very-old.pdf", "root-oldest.pdf"]
  );

  // Created time filter (allow 2h window: macOS APFS clamps birthtime to utimes mtime of nowSec - 3600)
  const createdHit = await callSearch({ path: dir, extensions: ["png"], createdAfter: "2h" });
  assert.equal(createdHit.isError, undefined);
  assert.deepEqual(createdHit.structuredContent.matches.map((m) => m.path), ["root-new.png"]);
  const createdMiss = await callSearch({ path: dir, extensions: ["png"], createdBefore: "1d" });
  assert.equal(createdMiss.isError, undefined);
  assert.equal(createdMiss.structuredContent.count, 0);

  // fileType: dir and any with maxDepth
  const dirOnly = await callSearch({ path: dir, fileType: "dir", maxDepth: 1, sortBy: "name", sortOrder: "asc" });
  assert.equal(dirOnly.isError, undefined);
  assert.deepEqual(dirOnly.structuredContent.matches.map((m) => m.path), ["sub1", "sub2"]);
  assert.ok(dirOnly.structuredContent.matches.every((m) => m.isDirectory === true && m.size === 0));

  const anyDepth1 = await callSearch({ path: dir, fileType: "any", maxDepth: 1, sortBy: "name", sortOrder: "desc" });
  assert.equal(anyDepth1.isError, undefined);
  assert.deepEqual(
    anyDepth1.structuredContent.matches.map((m) => m.path),
    ["sub2", "sub1", "root-oldest.pdf", "root-new.png"]
  );

  // Relevance sort
  const relSort = await callSearch({ path: dir, pattern: "mid", sortBy: "relevance" });
  assert.equal(relSort.isError, undefined);
  assert.ok(relSort.structuredContent.matches.length === 2);
  assert.ok(relSort.structuredContent.matches.every((m) => m.path.startsWith("sub1/mid.")));

  // Content search combined with extensions + maxDepth + metadata
  const contentDepth2 = await callSearch({
    path: dir,
    query: "target-needle",
    extensions: ["txt"],
    maxDepth: 2,
  });
  assert.equal(contentDepth2.isError, undefined);
  assert.equal(contentDepth2.structuredContent.count, 1);
  assert.equal(contentDepth2.structuredContent.matches[0].path, "sub1/mid.txt");
  assert.equal(contentDepth2.structuredContent.matches[0].line, 2);
  assert.equal(contentDepth2.structuredContent.matches[0].isDirectory, false);
  assert.ok(contentDepth2.structuredContent.matches[0].size > 0);
  assert.ok(typeof contentDepth2.structuredContent.matches[0].mtime === "string");

  // Error handling for invalid filter inputs
  const badDate = await callSearch({ path: dir, modifiedAfter: "yesterday-ish" });
  assert.equal(badDate.isError, true);
  const badDirQuery = await callSearch({ path: dir, fileType: "dir", query: "target-needle" });
  assert.equal(badDirQuery.isError, true);
});

test("Everything HTTP index reuses FILETIME metadata, pushes sort/ext/folder, and falls back safely on truncated maxDepth", async t => {
  if (process.platform !== "win32") return;

  const dir = await realpath(await temporary(t));
  const sub = path.join(dir, "reports");
  const deep = path.join(sub, "archive");
  await mkdir(deep, { recursive: true });
  const f1 = path.join(dir, "alpha.pdf");
  const f2 = path.join(sub, "beta.pdf");
  const f3 = path.join(deep, "gamma.pdf");
  await writeFile(f1, "a".repeat(50));
  await writeFile(f2, "b".repeat(200));
  await writeFile(f3, "c".repeat(10));

  const toFt = (iso) => String(BigInt(Date.parse(iso)) * 10000n + 116444736000000000n);
  const seenUrls = [];
  let mockTotal = 4;
  let mockResults = [
    {
      type: "file",
      path: dir,
      name: "alpha.pdf",
      size: "50",
      date_modified: toFt("2026-12-02T10:00:00.000Z"),
      date_created: toFt("2026-12-01T08:00:00.000Z"),
    },
    {
      type: "file",
      path: sub,
      name: "beta.pdf",
      size: "200",
      date_modified: toFt("2026-12-05T10:00:00.000Z"),
      date_created: toFt("2026-12-04T08:00:00.000Z"),
    },
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
    {
      type: "folder",
      path: dir,
      name: "reports",
      date_modified: toFt("2026-12-06T10:00:00.000Z"),
      date_created: toFt("2026-12-01T07:00:00.000Z"),
    },
  ];

  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const s = u.searchParams.get("search") || "";
    res.writeHead(200, { "content-type": "application/json" });
    if (!s) {
      res.end(JSON.stringify({ totalResults: 1200, results: [] }));
      return;
    }
    seenUrls.push(u);
    res.end(JSON.stringify({ totalResults: mockTotal, results: mockResults }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  const prevHttp = process.env.EVERYTHING_HTTP_URL;
  const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
  process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
  process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
  t.after(() => {
    if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
    else process.env.EVERYTHING_HTTP_URL = prevHttp;
    if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
  });

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const evRes = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: {
          path: dir,
          extensions: ["pdf"],
          maxDepth: 2,
          sortBy: "mtime",
          sortOrder: "asc",
        },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(evRes.isError, undefined);
  assert.equal(evRes.structuredContent.engine, "everything");
  assert.deepEqual(
    evRes.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
  assert.equal(evRes.structuredContent.matches[0].mtime, "2026-12-02T10:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].birthtime, "2026-12-01T08:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].size, 50);
  assert.equal(evRes.structuredContent.matches[0].isDirectory, false);

  const lastQuery = seenUrls[seenUrls.length - 1];
  assert.equal(lastQuery.searchParams.get("sort"), "date_modified");
  assert.equal(lastQuery.searchParams.get("ascending"), "1");
  assert.equal(lastQuery.searchParams.get("date_modified_column"), "1");
  assert.equal(lastQuery.searchParams.get("date_created_column"), "1");
  assert.ok(lastQuery.searchParams.get("search").includes("ext:pdf"));

  // Directory search through Everything HTTP
  const evDirRes = await registry.callTool(
    { params: { name: "search_files", arguments: { path: dir, fileType: "dir" } } },
    { kind: "secret-key" }
  );
  assert.equal(evDirRes.isError, undefined);
  assert.equal(evDirRes.structuredContent.engine, "everything");
  assert.deepEqual(evDirRes.structuredContent.matches.map((m) => m.path), ["reports"]);
  assert.equal(evDirRes.structuredContent.matches[0].isDirectory, true);
  assert.equal(evDirRes.structuredContent.matches[0].size, 0);

  // Truncated rawTotal with maxDepth must fall back to walk so shallow files are never lost
  mockTotal = 9999;
  mockResults = [
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
  ];
  const fallbackOnTruncated = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: { path: dir, extensions: ["pdf"], maxDepth: 2, sortBy: "name", sortOrder: "asc" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(fallbackOnTruncated.isError, undefined);
  assert.equal(fallbackOnTruncated.structuredContent.engine, "walk");
  assert.deepEqual(
    fallbackOnTruncated.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
});

test("tunnel subdomain naming prioritizes short hardware tags and falls back cleanly on noisy/default hostnames", () => {
  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
  assert.equal(MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH, 32);

  // 1. Hardware tag extraction: Apple Silicon / Intel Mac / discrete GPUs / CPUs
  assert.equal(extractCpuTag([{ model: "Apple M1 Pro" }], "darwin"), "m1");
  assert.equal(extractCpuTag([{ model: "Apple M2" }], "darwin"), "m2");
  assert.equal(extractCpuTag([{ model: "Apple M3 Max" }], "darwin"), "m3");
  assert.equal(extractCpuTag([{ model: "Apple M4" }], "darwin"), "m4");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz" }], "darwin"), "intel");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) i7-13700H" }], "win32"), "i7");
  assert.equal(extractCpuTag([{ model: "Intel(R) Core(TM) Ultra 7 155H" }], "win32"), "ultra7");
  assert.equal(extractCpuTag([{ model: "AMD Ryzen 9 7950X 16-Core Processor" }], "linux"), "ryzen");

  assert.equal(
    extractGpuTag([
      "Intel(R) UHD Graphics",
      "OrayIddDriver Device",
      "GameViewer Virtual Display Adapter",
      "NVIDIA GeForce RTX 4060 Laptop GPU",
    ]),
    "4060"
  );
  assert.equal(extractGpuTag(["NVIDIA GeForce RTX 3090 Ti"]), "3090");
  assert.equal(extractGpuTag(["AMD Radeon RX 7900 XTX"]), "rx7900");
  assert.equal(extractGpuTag(["Intel(R) Arc(TM) A770 Graphics"]), "a770");
  assert.equal(extractGpuTag(["NVIDIA A100-SXM4-80GB"]), "a100");
  assert.equal(extractGpuTag(["Microsoft Basic Display Adapter", "Intel(R) Iris(R) Xe Graphics"]), "");

  // Preferred short hardware-based prefixes
  const macM1 = generateTunnelSubdomainPrefix({
    hostname: "tonglideMacBook-Air.local",
    platform: "darwin",
    cpus: [{ model: "Apple M1" }],
    gpuNames: [],
    randomSuffix: "a3f2",
  });
  assert.equal(macM1, "mcp-m1-a3f2");
  assert.match(macM1, validDnsLabelRe);

  const win4060 = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"],
    randomSuffix: "k9c1",
  });
  assert.equal(win4060, "mcp-4060-k9c1");
  assert.match(win4060, validDnsLabelRe);

  const winCpuFallback = generateTunnelSubdomainPrefix({
    hostname: "DESKTOP-9F8A7B6C",
    platform: "win32",
    cpus: [{ model: "Intel(R) Core(TM) i7-13700H" }],
    gpuNames: ["Intel(R) UHD Graphics"],
    randomSuffix: "8b2d",
  });
  assert.equal(winCpuFallback, "mcp-i7-8b2d");

  const linuxRyzen = generateTunnelSubdomainPrefix({
    hostname: "ubuntu",
    platform: "linux",
    cpus: [{ model: "AMD Ryzen 7 7840HS" }],
    gpuNames: [],
    randomSuffix: "4d8e",
  });
  assert.equal(linuxRyzen, "mcp-ryzen-4d8e");

  assert.equal(
    extractHardwareTag({
      platform: "linux",
      cpus: [{ model: "QEMU Virtual CPU version 2.5+" }],
      gpuNames: [],
      detectGpu: false,
    }),
    ""
  );
  assert.deepEqual(detectLocalGpuNames({ platform: "freebsd", useCache: false }), []);
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [{ model: "Unknown Virtual CPU" }],
      detectGpu: false,
      randomSuffix: "q7m2",
    }),
    "mcp-win-q7m2"
  );

  // 2. Noisy/default/Chinese/symbol hostnames reject cleanly and fall back to platform when hardware unavailable
  for (const noisyHost of [
    "",
    "   ",
    "localhost",
    "localhost.localdomain",
    "mcp",
    "DESKTOP-9F8A7B6C",
    "LAPTOP-AB12CD34",
    "tonglideMacBook-Air.local",
    "MacBook-Pro.local",
    "同力的主力电脑",
    "张三的电脑1",
    "我的主力机a2",
    "___---!!!@@@$$$",
    "🔥🔥🔥",
    "ubuntu",
    "ip-172-31-10-5",
    "iZ2ze8a9b0cZ",
    "9f8a7b6c5d4e",
  ]) {
    assert.equal(extractCleanHostnameSlug(noisyHost), "", `expected noisy hostname to be rejected: ${noisyHost}`);
  }

  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "tonglideMacBook-Air.local",
      platform: "darwin",
      cpus: [],
      gpuNames: [],
      randomSuffix: "7b2e",
    }),
    "mcp-mac-7b2e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "DESKTOP-9F8A7B6C",
      platform: "win32",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9x4q",
    }),
    "mcp-win-9x4q"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "同力的主力电脑",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "3p9x",
    }),
    "mcp-linux-3p9x"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "",
      platform: "",
      cpus: [],
      gpuNames: [],
      randomSuffix: "9j0k",
    }),
    "mcp-9j0k"
  );

  // 3. Meaningful custom hostnames are cleaned (accents, symbols, leading mcp- dedupe) and truncated <=32 cleanly
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "mcp-office-box",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "4d8e",
    }),
    "mcp-office-box-4d8e"
  );
  assert.equal(
    generateTunnelSubdomainPrefix({
      hostname: "---Café---München___Lab---",
      platform: "linux",
      cpus: [],
      gpuNames: [],
      randomSuffix: "ab12",
    }),
    "mcp-cafe-munchen-lab-ab12"
  );

  const overlong = generateTunnelSubdomainPrefix({
    hostname: "engineering-workstation-0123456789-shenzhen-office.local",
    platform: "linux",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.ok(overlong.length <= 32, `expected <=32 chars, got ${overlong.length}: ${overlong}`);
  assert.match(overlong, validDnsLabelRe);
  assert.ok(!overlong.includes("--"), `unexpected double hyphen: ${overlong}`);
  assert.ok(overlong.endsWith("-a7f2"), `random suffix must be preserved: ${overlong}`);

  // Truncation boundary landing right on a hyphen must strip the trailing hyphen cleanly
  const hyphenBoundary = generateTunnelSubdomainPrefix({
    hostname: "abcdefghijklmnopqrstuv-wxyz-0123456",
    platform: "win32",
    cpus: [],
    gpuNames: [],
    randomSuffix: "a7f2",
  });
  assert.equal(hyphenBoundary, "mcp-abcdefghijklmnopqrstuv-a7f2");
  assert.ok(hyphenBoundary.length <= 32);
  assert.ok(!hyphenBoundary.includes("--"));
  assert.ok(!hyphenBoundary.endsWith("-"));

  // 4. Manual prefix sanitization enforces <=32 chars, lowercase, [a-z0-9-], collapsed/trimmed hyphens
  assert.equal(sanitizeDnsLabel(`${"a".repeat(31)}-tail`, 32), "a".repeat(31));
  assert.equal(sanitizeTunnelSubdomainPrefix(""), "");
  assert.equal(sanitizeTunnelSubdomainPrefix("  ---My_Dev..Box---2026!!!  "), "my-dev-box-2026");
  assert.equal(sanitizeTunnelSubdomainPrefix("我的电脑🔥"), "");
  const manualLong = sanitizeCfAuthPrefixInput(`Dev_Team--${"x".repeat(30)}-end`);
  assert.ok(manualLong.length <= 32);
  assert.match(manualLong, validDnsLabelRe);
  assert.ok(!manualLong.endsWith("-"));
  assert.ok(!manualLong.includes("--"));

  // 5. Multi-device collision avoidance: repeated calls on identical hardware/hostname generate distinct suffixes
  const samples = new Set();
  for (let i = 0; i < 20; i += 1) {
    const p = generateTunnelSubdomainPrefix({
      hostname: "MacBook-Pro.local",
      platform: "darwin",
      cpus: [{ model: "Apple M3" }],
      gpuNames: [],
    });
    assert.ok(p.length <= 32);
    assert.match(p, validDnsLabelRe);
    assert.ok(p.startsWith("mcp-m3-"));
    assert.ok(!p.includes("--"));
    samples.add(p);
  }
  assert.ok(samples.size >= 18, `expected mostly unique prefixes, got ${samples.size}/20`);
});

test("RuntimeManager uses conflict-safe default CF prefix, validates manual input <=32, and preserves saved custom domains", async (t) => {
  const dir = await temporary(t);
  const freshDataDir = path.join(dir, "fresh");
  const legacyDataDir = path.join(dir, "legacy");
  await mkdir(freshDataDir, { recursive: true });
  await mkdir(legacyDataDir, { recursive: true });

  const validDnsLabelRe = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

  // 1. Fresh instance generates a stable, non-bare-mcp default prefix <=32 chars
  const freshMgr = new RuntimeManager(root, { dataDir: freshDataDir });
  t.after(() => freshMgr.dispose());
  const snap1 = freshMgr.getSnapshot();
  const snap2 = freshMgr.getSnapshot();
  assert.notEqual(snap1.settings.cfAuthPrefix, "mcp");
  assert.ok(snap1.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(snap1.settings.cfAuthPrefix.length <= 32);
  assert.match(snap1.settings.cfAuthPrefix, validDnsLabelRe);
  assert.equal(snap1.settings.cfAuthPrefix, snap2.settings.cfAuthPrefix);
  assert.equal(snap1.settings.defaultCfAuthPrefix, snap2.settings.defaultCfAuthPrefix);
  assert.equal(snap1.settings.cfAuthPrefixMaxLength, 32);

  // 2. First Cloudflare zone resolution binds <generated-prefix>.<zone>, not bare mcp.<zone>
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let mockZone = { id: "zone-1", name: "example.com" };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ result: { name: mockZone.name } }),
  });
  freshMgr.readCloudflareCertMeta = () => ({
    zoneID: mockZone.id,
    accountID: "acct-1",
    apiToken: "tok-1",
  });

  const resolved = await freshMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(resolved.zoneName, "example.com");
  assert.equal(resolved.hostname, `${snap1.settings.cfAuthPrefix}.example.com`);
  assert.notEqual(resolved.hostname, "mcp.example.com");

  // 3. Manual custom prefix input is sanitized, truncated <=32 without trailing hyphen, and rejects all-invalid input
  freshMgr.saveSettings({ cfAuthPrefix: "  My_Office--Node!!  " });
  assert.equal(freshMgr.settings.cfAuthPrefix, "my-office-node");
  assert.equal(freshMgr.settings.cfAuthHostname, "my-office-node.example.com");

  freshMgr.saveSettings({ cfAuthPrefix: `${"a".repeat(31)}-overflow-suffix` });
  assert.equal(freshMgr.settings.cfAuthPrefix, "a".repeat(31));
  assert.equal(freshMgr.settings.cfAuthHostname, `${"a".repeat(31)}.example.com`);

  assert.throws(
    () => freshMgr.saveSettings({ cfAuthPrefix: "我的中文电脑!!!" }),
    /32/
  );
  // Explicit empty string still allows binding root zone domain
  freshMgr.saveSettings({ cfAuthPrefix: "" });
  assert.equal(freshMgr.settings.cfAuthPrefix, "");
  assert.equal(freshMgr.settings.cfAuthHostname, "example.com");

  // 4. Randomizing prefix updates cfAuthPrefix and synced cfAuthHostname cleanly
  const beforeRand = freshMgr.settings.cfAuthPrefix;
  freshMgr.saveSettings({ randomizeCfAuthPrefix: true });
  const afterRand = freshMgr.settings.cfAuthPrefix;
  assert.notEqual(afterRand, beforeRand);
  assert.ok(afterRand.length <= 32);
  assert.match(afterRand, validDnsLabelRe);
  assert.equal(freshMgr.settings.cfAuthHostname, `${afterRand}.example.com`);

  // 5. Resetting settings generates a fresh conflict-safe default prefix (never bare "mcp")
  const resetSnap = freshMgr.resetSettingsToDefaults();
  assert.notEqual(resetSnap.settings.cfAuthPrefix, "mcp");
  assert.ok(resetSnap.settings.cfAuthPrefix.startsWith("mcp-"));
  assert.ok(resetSnap.settings.cfAuthPrefix.length <= 32);
  assert.match(resetSnap.settings.cfAuthPrefix, validDnsLabelRe);

  // 6. Backward compatibility: pre-existing saved custom hostname/prefix (including legacy mcp.<zone>) is never overwritten
  const legacyArtifactDir = path.join(legacyDataDir, ".mcp-artifacts");
  await mkdir(legacyArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "my-custom.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "my-custom",
      },
      null,
      2
    ),
    "utf8"
  );

  const legacyMgr = new RuntimeManager(root, { dataDir: legacyDataDir });
  t.after(() => legacyMgr.dispose());
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthPrefix, "my-custom");
  assert.equal(legacyMgr.getSnapshot().settings.cfAuthPrefix, "my-custom");

  // Re-authorizing the same zone must keep user's saved custom hostname intact
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const sameZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(sameZoneRes.hostname, "my-custom.example.com");
  assert.equal(legacyMgr.settings.cfAuthHostname, "my-custom.example.com");

  // Switching to a brand-new zone composes with the user's saved prefix
  mockZone = { id: "zone-2", name: "other-zone.org" };
  legacyMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-2",
    accountID: "acct-1",
    apiToken: "tok-2",
  });
  const newZoneRes = await legacyMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(newZoneRes.hostname, "my-custom.other-zone.org");

  // Legacy bare mcp.<zone> saved by an existing user is also preserved without forced overwrite
  const legacyMcpDir = path.join(dir, "legacy-mcp");
  const legacyMcpArtifactDir = path.join(legacyMcpDir, ".mcp-artifacts");
  await mkdir(legacyMcpArtifactDir, { recursive: true });
  await writeFile(
    path.join(legacyMcpArtifactDir, "desktop-settings.json"),
    JSON.stringify(
      {
        cfAuthHostname: "mcp.example.com",
        cfAuthZoneName: "example.com",
        cfAuthZoneId: "zone-1",
        cfAuthPrefix: "mcp",
      },
      null,
      2
    ),
    "utf8"
  );
  const legacyMcpMgr = new RuntimeManager(root, { dataDir: legacyMcpDir });
  t.after(() => legacyMcpMgr.dispose());
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthPrefix, "mcp");
  mockZone = { id: "zone-1", name: "example.com" };
  legacyMcpMgr.readCloudflareCertMeta = () => ({
    zoneID: "zone-1",
    accountID: "acct-1",
    apiToken: "tok-1",
  });
  const legacyMcpRes = await legacyMcpMgr.resolveCloudflareZoneInfo({ force: true });
  assert.equal(legacyMcpRes.hostname, "mcp.example.com");
  assert.equal(legacyMcpMgr.settings.cfAuthHostname, "mcp.example.com");
});

test("buildAgentApiEnv strips inherited ANTIGRAVITY_* vars and injects target hub credentials", t => {
  const prev = {
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    antigravity_extra: process.env.antigravity_extra,
  };
  process.env.ANTIGRAVITY_CONVERSATION_ID = "stale-session-id";
  process.env.ANTIGRAVITY_LS_ADDRESS = "127.0.0.1:9999";
  process.env.ANTIGRAVITY_CSRF_TOKEN = "stale-csrf";
  process.env.antigravity_extra = "should-be-removed";
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const env = buildAgentApiEnv({ httpPort: 41234, csrfToken: "fresh-csrf-token" });
  assert.equal(env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:41234");
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, "fresh-csrf-token");
  assert.equal(env.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(env.antigravity_extra, undefined);
  assert.equal(process.env.ANTIGRAVITY_CONVERSATION_ID, "stale-session-id");
});

test("Antigravity existing-session push prefers agentapi, redacts CSRF, and falls back to agy CLI with pid tracking", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const prevParentSession = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = "caller-session-should-not-leak";
  t.after(() => {
    if (prevParentSession === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevParentSession;
  });

  const agentApiCalls = [];
  const spawnCalls = [];
  let failAgentApi = false;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54321, csrfToken: "secret-csrf-xyz" }),
    brainDir,
    execAgentApi: async (file, args, opts) => {
      agentApiCalls.push({ file, args, env: opts.env });
      if (failAgentApi) throw new Error("daemon rejected request");
      return { stdout: "Delivered ok token=secret-csrf-xyz", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      if (opts.taskId && opts.store) {
        opts.store.updateTask(opts.taskId, { pid: process.pid, status: "working" });
      }
      return { pid: process.pid };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const first = await hub.dispatchTask({
    target: sessionId,
    prompt: "check existing session push",
    title: "Cross-session check",
  });
  assert.equal(first.delivery, "push");
  assert.equal(first.transport, "agentapi");
  assert.equal(first.foregroundVisible, true);
  assert.equal(first.task.sessionId, sessionId);
  assert.equal(first.task.remoteStopSupported, false);
  assert.equal(agentApiCalls.length, 1);
  assert.equal(spawnCalls.length, 0);
  assert.deepEqual(agentApiCalls[0].args.slice(0, 5), [
    "agentapi",
    "send-message",
    "--title=Cross-session check",
    "--as-user",
    sessionId,
  ]);
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_LS_ADDRESS, "127.0.0.1:54321");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CSRF_TOKEN, "secret-csrf-xyz");
  assert.equal(agentApiCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined);

  const directPush = await adapter.pushMessage({
    targetId: sessionId,
    title: "Direct",
    message: "hello",
  });
  assert.equal(directPush.transport, "agentapi");
  assert.ok(!directPush.output.includes("secret-csrf-xyz"));
  assert.ok(directPush.output.includes("[REDACTED]"));

  await hub.getOrUpdateResult({ task_id: first.task.taskId, action: "complete", result_text: "first done" });
  failAgentApi = true;
  const fallback = await hub.dispatchTask({
    target: sessionId,
    prompt: "fallback via agy cli",
    model: "gemini-test-model",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(spawnCalls.length, 1);
  assert.ok(spawnCalls[0].args.includes("--conversation"));
  assert.ok(spawnCalls[0].args.includes(sessionId));
  assert.ok(spawnCalls[0].args.includes("--model"));
  assert.ok(spawnCalls[0].args.includes("gemini-test-model"));
  assert.equal(spawnCalls[0].taskId, fallback.task.taskId);
  assert.equal(fallback.task.remoteStopSupported, true);
  assert.equal(hub.store.getTask(fallback.task.taskId).pid, process.pid);

  const inspectedFallback = await hub.getOrUpdateResult({ task_id: fallback.task.taskId });
  assert.equal(inspectedFallback.task.status, "working");
  assert.match(inspectedFallback.task.statusMessage, /agy CLI is running/i);
});

test("Antigravity existing-session baseline prevents stale old-reply completion and handles same-text & input_required resumes", async t => {
  const dir = await temporary(t);
  const brainDir = path.join(dir, "brain");
  const sessionId = randomUUID();
  const transcriptPath = path.join(brainDir, sessionId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcriptPath), { recursive: true });

  const writeTranscript = async (entries, mtimeMs) => {
    const body = entries.map(e => JSON.stringify(e)).join("\n") + "\n";
    await writeFile(transcriptPath, body, "utf8");
    const ts = new Date(mtimeMs);
    await utimes(transcriptPath, ts, ts);
  };

  const t0 = 1_770_000_000_000;
  let fakeNow = t0;
  let metadataStdout = JSON.stringify({ running: false });

  const entries = [
    { type: "USER_INPUT", content: "previous prompt", timestamp: new Date(t0 - 300_000).toISOString() },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "old completed reply", timestamp: new Date(t0 - 240_000).toISOString() },
  ];
  await writeTranscript(entries, t0 - 240_000);

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54322, csrfToken: "csrf-baseline" }),
    brainDir,
    now: () => fakeNow,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: metadataStdout, stderr: "" };
      }
      return { stdout: "sent", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  const job1 = await hub.dispatchTask({ target: sessionId, prompt: "turn 2 prompt" });
  const task1Stored = hub.store.getTask(job1.task.taskId);
  assert.equal(task1Stored.baselineLineCount, 2);
  assert.equal(task1Stored.baselineSummary, "old completed reply");

  // 1. Transcript untouched (> 180s old): must NOT misclassify stale reply as completed.
  fakeNow = t0 + 10_000;
  let poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");
  assert.match(poll1.task.statusMessage, /Waiting for Antigravity session/i);

  // 2. Only USER_INPUT appended and > 180s elapsed: must STILL wait, not fall back to old PLANNER_RESPONSE.
  entries.push({ type: "USER_INPUT", content: "turn 2 prompt", timestamp: new Date(t0 + 15_000).toISOString() });
  await writeTranscript(entries, t0 + 15_000);
  fakeNow = t0 + 250_000;
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  // 3. New PLANNER_RESPONSE written while metadata still says running: keep working until idle.
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 255_000).toISOString() });
  await writeTranscript(entries, t0 + 255_000);
  fakeNow = t0 + 256_000;
  metadataStdout = JSON.stringify({ running: true });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "working");

  metadataStdout = JSON.stringify({ running: false });
  poll1 = await hub.getOrUpdateResult({ task_id: job1.task.taskId });
  assert.equal(poll1.task.status, "completed");
  assert.equal(poll1.task.result.summary, "fresh turn 2 reply");

  // 4. Same-text reply on a brand-new turn (new plannerLineIndex >= baselineLineCount) must complete.
  fakeNow = t0 + 300_000;
  const job2 = await hub.dispatchTask({ target: sessionId, prompt: "repeat previous answer" });
  entries.push({ type: "USER_INPUT", content: "repeat previous answer", timestamp: new Date(t0 + 301_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "fresh turn 2 reply", timestamp: new Date(t0 + 302_000).toISOString() });
  await writeTranscript(entries, t0 + 302_000);
  fakeNow = t0 + 303_000;
  const poll2 = await hub.getOrUpdateResult({ task_id: job2.task.taskId });
  assert.equal(poll2.task.status, "completed");
  assert.equal(poll2.task.result.summary, "fresh turn 2 reply");

  // 5. input_required (ask_question) -> agent_notify via raw UUID refreshes baseline and waits for next turn.
  fakeNow = t0 + 400_000;
  const job3 = await hub.dispatchTask({ target: sessionId, prompt: "ask before deploy" });
  entries.push({ type: "USER_INPUT", content: "ask before deploy", timestamp: new Date(t0 + 401_000).toISOString() });
  entries.push({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    content: "Confirm production deploy?",
    tool_calls: [{ id: "tc_1", name: "ask_question" }],
    timestamp: new Date(t0 + 402_000).toISOString(),
  });
  await writeTranscript(entries, t0 + 402_000);
  fakeNow = t0 + 403_000;
  let poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "input_required");

  fakeNow = t0 + 410_000;
  const resumed = await hub.notifyOrInbox({
    task_id: job3.task.taskId,
    to_agent: sessionId,
    message: "yes, proceed",
    from_agent: "reviewer",
  });
  assert.equal(resumed.delivery, "push");
  assert.equal(resumed.task.status, "working");
  assert.equal(hub.store.getTask(job3.task.taskId).baselineLineCount, entries.length);

  // Polling before new planner response must NOT bounce back to stale input_required.
  fakeNow = t0 + 415_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "working");

  entries.push({ type: "USER_INPUT", content: "yes, proceed", timestamp: new Date(t0 + 416_000).toISOString() });
  entries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "Deployed cleanly.", timestamp: new Date(t0 + 418_000).toISOString() });
  await writeTranscript(entries, t0 + 418_000);
  fakeNow = t0 + 419_000;
  poll3 = await hub.getOrUpdateResult({ task_id: job3.task.taskId });
  assert.equal(poll3.task.status, "completed");
  assert.equal(poll3.task.result.summary, "Deployed cleanly.");
});

test("Antigravity dispatch prefers foreground agentapi, supports --as-user downgrade and explicit headless agy CLI", async t => {
  const dir = await temporary(t);
  const newSessionId = randomUUID();
  const existingSessionId = randomUUID();
  const apiCalls = [];
  const spawnCalls = [];
  let rejectAsUser = false;

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "agy_mock",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54329, csrfToken: "csrf-fg" }),
    brainDir: path.join(dir, "brain"),
    execAgentApi: async (_file, args) => {
      apiCalls.push(args);
      if (rejectAsUser && args.includes("--as-user")) {
        throw new Error("unknown flag: --as-user");
      }
      if (args[1] === "new-conversation") {
        return { stdout: `Created conversation ${newSessionId}`, stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probed = adapter.probe();
  assert.equal(probed.transport, "agentapi");
  assert.equal(probed.foregroundPush, true);
  assert.equal(probed.queueSupported, true);
  assert.ok(probed.foregroundHint.includes("agentapi"));

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  // 1. Default new dispatch uses foreground agentapi new-conversation instead of agy CLI.
  const fgCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "build feature in foreground",
    title: "Foreground Build",
  });
  assert.equal(fgCreated.transport, "agentapi");
  assert.equal(fgCreated.foregroundVisible, true);
  assert.equal(fgCreated.task.sessionId, newSessionId);
  assert.equal(spawnCalls.length, 0);
  assert.equal(apiCalls[0][1], "new-conversation");

  // 2. Explicit headless: true routes to agy CLI with foregroundVisible: false.
  const headlessCreated = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "background batch check",
    headless: true,
  });
  assert.equal(headlessCreated.transport, "agy_cli");
  assert.equal(headlessCreated.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);

  // 3. Old language_server rejecting --as-user degrades gracefully to plain send-message.
  rejectAsUser = true;
  const downgraded = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "follow-up with fallback",
    title: "Follow-up",
  });
  assert.equal(downgraded.delivery, "push");
  assert.equal(downgraded.transport, "agentapi");
  assert.equal(downgraded.foregroundVisible, true);
  const lastTwo = apiCalls.slice(-2);
  assert.ok(lastTwo[0].includes("--as-user"));
  assert.ok(!lastTwo[1].includes("--as-user"));

  // 4. Explicit as_user: false skips --as-user immediately.
  rejectAsUser = false;
  const cardOnly = await hub.notifyOrInbox({
    action: "send",
    to_agent: existingSessionId,
    message: "plain notification card",
    as_user: false,
  });
  assert.equal(cardOnly.delivery, "push");
  assert.ok(!apiCalls[apiCalls.length - 1].includes("--as-user"));
});

test("Codex adapter prefers native codex queue --resume and degrades to codex exec resume with --skip-git-repo-check", async t => {
  const dir = await temporary(t);
  const execCalls = [];
  const spawnCalls = [];
  let failQueue = false;

  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    homeDir: dir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => true,
    execCli: async (bin, args, opts) => {
      execCalls.push({ bin, args, opts });
      if (failQueue) throw new Error("queue daemon unavailable");
      return { stdout: "queued ok", stderr: "" };
    },
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  const probe = codex.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.foregroundPush, true);
  assert.equal(probe.queueSupported, true);
  assert.equal(probe.transport, "codex_queue");

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["codex", codex]]),
  });

  // 1. Dispatch includes --skip-git-repo-check for non-git Windows directories.
  const created = await hub.dispatchTask({ engine: "codex", prompt: "inspect dir", cwd: dir });
  assert.equal(created.transport, "codex_exec");
  assert.equal(created.foregroundVisible, false);
  assert.ok(spawnCalls[0].args.includes("--skip-git-repo-check"));

  // 2. Follow-up push uses codex queue --thread <id> --message <msg> --resume first.
  const queued = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "continue step 2",
  });
  assert.equal(queued.delivery, "push");
  assert.equal(queued.transport, "codex_queue");
  assert.equal(queued.foregroundVisible, true);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0].args.slice(0, 6), [
    "queue",
    "--thread",
    "019c0000-1111-2222-3333-444455556666",
    "--message",
    "continue step 2",
    "--resume",
  ]);

  // 3. When codex queue fails, gracefully degrade to codex exec resume --skip-git-repo-check.
  failQueue = true;
  const fallback = await hub.notifyOrInbox({
    action: "send",
    to_agent: "codex:019c0000-1111-2222-3333-444455556666",
    message: "fallback step 3",
  });
  assert.equal(fallback.delivery, "push");
  assert.equal(fallback.transport, "codex_exec_resume");
  assert.equal(fallback.foregroundVisible, false);
  assert.equal(spawnCalls.length, 2);
  assert.deepEqual(spawnCalls[1].args.slice(0, 5), [
    "exec",
    "resume",
    "--skip-git-repo-check",
    "019c0000-1111-2222-3333-444455556666",
    "--json",
  ]);
});

test("OpenCode, DSH, WorkBuddy/CodeBuddy, Gemini CLI and closed-IDE adapters report accurate capabilities and push commands", async t => {
  const dir = await temporary(t);
  const fetchCalls = [];
  const spawnCalls = [];
  let opencodeOnline = true;

  const opencode = createOpenCodeAdapter({
    findBin: () => "opencode",
    homeDir: dir,
    env: { OPENCODE_API_KEY: "sk-test-opencode-fixture" },
    probeServer: async () => (opencodeOnline ? "http://127.0.0.1:4096" : ""),
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/session") && init?.method === "POST") {
        return { ok: true, json: async () => ({ id: "ses_live_01" }), text: async () => "" };
      }
      return { ok: true, json: async () => ({ ok: true }), text: async () => "{\"ok\":true}" };
    },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "opencode", ...opts });
      return { pid: process.pid };
    },
  });

  await opencode.refreshProbe();
  const ocOnlineProbe = opencode.probe();
  assert.equal(ocOnlineProbe.foregroundPush, true);
  assert.equal(ocOnlineProbe.queueSupported, true);
  assert.equal(ocOnlineProbe.transport, "opencode_http");

  const ocPushLive = await opencode.pushMessage({ targetId: "ses_live_01", message: "hello live opencode", cwd: dir });
  assert.equal(ocPushLive.transport, "opencode_http");
  assert.equal(ocPushLive.foregroundVisible, true);
  assert.equal(fetchCalls[0].url, "http://127.0.0.1:4096/session/ses_live_01/message");

  opencodeOnline = false;
  await opencode.refreshProbe();
  assert.equal(opencode.probe().foregroundPush, false);
  assert.equal(opencode.probe().transport, "opencode_cli");
  const ocPushCli = await opencode.pushMessage({ targetId: "ses_live_01", message: "fallback cli", cwd: dir });
  assert.equal(ocPushCli.transport, "opencode_cli");
  assert.equal(ocPushCli.foregroundVisible, false);
  assert.deepEqual(spawnCalls[0].args, ["run", "--session", "ses_live_01", "--format", "json", "fallback cli"]);

  const dsh = createDshAdapter({
    findBin: () => "dsh.cmd",
    homeDir: dir,
    env: { DEEPSEEK_API_KEY: "sk-test-dsh-fixture" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "dsh", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(dsh.probe().supportsPush, true);
  assert.equal(dsh.probe().foregroundPush, false);
  const dshPush = await dsh.pushMessage({ targetId: "dsh-sess-1", message: "continue dsh", cwd: dir });
  assert.equal(dshPush.transport, "dsh_cli");
  assert.equal(dshPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[1].args, ["--profile", "headless", "--session-id", "dsh-sess-1", "--json", "continue dsh"]);

  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "codebuddy.exe",
    homeDir: dir,
    env: { CODEBUDDY_API_KEY: "sk-test-cb-fixture" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "workbuddy", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(workbuddy.probe().supportsPush, true);
  assert.equal(workbuddy.probe().foregroundPush, false);
  const wbPush = await workbuddy.pushMessage({ targetId: "cb-sess-9", message: "resume buddy", cwd: dir });
  assert.equal(wbPush.transport, "codebuddy_cli");
  assert.equal(wbPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[2].args, ["-p", "--resume", "cb-sess-9", "--output-format", "stream-json", "resume buddy"]);

  const gemini = createGeminiCliAdapter({
    findBin: () => "gemini",
    homeDir: dir,
    env: { GEMINI_API_KEY: "test-gemini-fixture-key" },
    spawnCli: (opts) => {
      spawnCalls.push({ engine: "gemini", ...opts });
      return { pid: process.pid };
    },
  });
  assert.equal(gemini.supportsPush, true);
  assert.equal(gemini.probe().supportsPush, true);
  const gemPush = await gemini.pushMessage({ targetId: "gem-sess-7", message: "continue gemini", cwd: dir });
  assert.equal(gemPush.transport, "gemini_cli");
  assert.equal(gemPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[3].args, ["--resume", "gem-sess-7", "-p", "continue gemini", "--output-format", "json"]);

  const noCuaClient = { async callTool() { return { content: [{ type: "text", text: JSON.stringify({ windows: [] }) }] }; } };
  const isolatedAdapters = [
    createDesktopIdeAdapter({ engine: "cursor", label: "Cursor", dataDir: path.join(dir, ".cursor"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createDesktopIdeAdapter({ engine: "windsurf", label: "Windsurf", dataDir: path.join(dir, ".windsurf"), findCli: () => "", findBundled: () => "", cuaClient: noCuaClient }),
    createZCodeAdapter({ findBin: () => "", cuaClient: noCuaClient }),
  ];
  for (const adapter of isolatedAdapters) {
    const p = adapter.probe();
    assert.equal(p.foregroundPush, false);
    assert.equal(p.supportsPush, false);
    assert.equal(p.windowDetected, false);
    assert.equal(p.transport, "inbox");
  }
});

test("AgentHub lists multi-engine sessions, routes <engine>:<sessionId> follow-ups, and emits live UI SSE change events", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const codexSessionId = "019c9999-aaaa-bbbb-cccc-ddddeeeeffff";
  const codexFile = path.join(homeDir, ".codex", "sessions", "2026", "12", "09", `rollout-2026-12-09-${codexSessionId}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: codexSessionId, cwd: dir } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check multi-engine session" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready for follow-up" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  const pushed = [];
  const codex = createCodexAdapter({
    findBin: () => "codex.exe",
    homeDir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => true,
    execCli: async (_bin, args) => {
      pushed.push(args);
      return { stdout: "queued", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([["codex", codex]]),
  });

  const config = createRuntimeConfig({
    env: {
      LOCAL_MCP_ARTIFACT_DIR: path.join(dir, "artifacts"),
      ALLOWED_ROOTS: dir,
      ALLOW_AGENTS: "true",
    },
  });
  const sessionCtl = createSessionController({ config, agentHub: hub, homeDir });
  t.after(() => sessionCtl.close());

  const uiEvents = [];
  sessionCtl.events.on("change", (ev) => uiEvents.push(ev));

  const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
  assert.ok(listed.discoveredSessions.some((s) => s.engine === "codex" && s.sessionId === codexSessionId && s.foregroundPush === true));

  const dispatched = await hub.dispatchTask({
    target: `codex:${codexSessionId}`,
    prompt: "next instruction via engine:sessionId",
  });
  assert.equal(dispatched.delivery, "push");
  assert.equal(dispatched.transport, "codex_queue");
  assert.equal(dispatched.foregroundVisible, true);
  assert.equal(pushed.length, 1);

  const notified = await hub.notifyOrInbox({
    action: "send",
    engine: "codex",
    to_agent: codexSessionId,
    message: "explicit engine + sessionId notify",
  });
  assert.equal(notified.delivery, "push");
  assert.equal(notified.transport, "codex_queue");
  assert.equal(pushed.length, 2);

  assert.ok(uiEvents.some((ev) => ev.type === "session_dispatched" && ev.engine === "codex"));
  assert.ok(uiEvents.some((ev) => ev.type === "session_notified" && ev.engine === "codex"));
});

test("Dynamic localmcp-mesh skill avoids hardcoded tool lists, embeds absolute path, supports all 8 subcommands, and redacts secret-key", async t => {
  const home = await temporary(t);
  const { autoSyncMesh, buildMeshSkillFiles, MESH_MANAGED_MARKER } = await import("../src/core/mesh.js");

  const syncRes = autoSyncMesh("", home, new Set(["codex"]), "zh");
  assert.equal(syncRes.ok, true);
  const skillDir = path.join(home, ".agents", "skills", "localmcp-mesh");
  const skillMd = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
  const meshScriptPath = path.join(skillDir, "mesh.mjs");
  const meshScript = await readFile(meshScriptPath, "utf8");

  assert.ok(skillMd.includes(MESH_MANAGED_MARKER));
  assert.ok(skillMd.includes("foregroundPush"));
  assert.ok(skillMd.includes("queueSupported"));
  assert.ok(skillMd.includes(path.join(syncRes.primarySkillPath, "mesh.mjs")));
  assert.ok(!/Codex、Claude Code、Antigravity/.test(skillMd));
  assert.ok(!meshScript.includes("2026-07-28"));

  const enFiles = buildMeshSkillFiles("en", { skillDir: syncRes.primarySkillPath });
  const jaFiles = buildMeshSkillFiles("ja", { skillDir: syncRes.primarySkillPath });
  assert.ok(enFiles["SKILL.md"].includes("Introspect First"));
  assert.ok(jaFiles["SKILL.md"].includes("動的検出"));

  // Start a local mock MCP endpoint to verify loopback passwordless connect, 401 Bearer retry, all 8 subcommands, and secret redaction.
  const secretKey = "super-secret-mesh-token-999";
  const recordedCalls = [];
  let requireChallengeNext = false;
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const authHeader = String(req.headers.authorization || "");
      const headerKey = String(req.headers["x-secret-key"] || "");
      if (requireChallengeNext) {
        if (authHeader !== `Bearer ${secretKey}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        requireChallengeNext = false;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      recordedCalls.push({
        url: req.url,
        headerKey,
        authHeader,
        method: body.method,
        name: body.params?.name,
        args: body.params?.arguments,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              ok: true,
              echoedTool: body.params?.name,
              echoedArgs: body.params?.arguments,
              leakedCandidate: `url=http://127.0.0.1/?secret-key=${secretKey}`,
            },
          },
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const runMesh = async (...cliArgs) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...cliArgs], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: {
        ...process.env,
        LOCALMCP_URL: `http://127.0.0.1:${port}/mcp?secret-key=${secretKey}`,
      },
    });
    assert.ok(!stdout.includes(secretKey), "mesh.mjs stdout must never leak secret-key");
    return JSON.parse(stdout);
  };

  await runMesh("list", "--engine", "codex", "--limit", "5");
  await runMesh("send", "codex:sid-1", "hello", "--title", "Ping", "--cwd", home, "--from", "lead", "--no-as-user");
  await runMesh("dispatch", "antigravity", "run task", "--engine", "antigravity", "--cwd", home, "--title", "Build", "--wait", "3", "--from", "lead");
  await runMesh("result", "task-123", "--cursor", "40");
  await runMesh("cancel", "task-123", "user cancelled");
  await runMesh("register", "worker-1", "--engine", "codex", "--target-id", "sid-1", "--mode", "push", "--workspace", home, "--role", "dev");
  await runMesh("notify", "worker-1", "sync now", "--from", "lead", "--title", "Sync", "--task-id", "task-123");
  requireChallengeNext = true;
  await runMesh("inbox", "worker-1", "--all");

  assert.equal(recordedCalls.length, 8);
  assert.ok(recordedCalls.slice(0, 7).every((c) => !c.headerKey && !c.authHeader && !c.url.includes("secret-key")));
  assert.equal(recordedCalls[7].headerKey, "");
  assert.equal(recordedCalls[7].authHeader, `Bearer ${secretKey}`);
  assert.deepEqual(recordedCalls[0].args, { include_sessions: true, engine: "codex", limit: 5 });
  assert.deepEqual(recordedCalls[1].args, {
    action: "send",
    to_agent: "codex:sid-1",
    message: "hello",
    as_user: false,
    title: "Ping",
    cwd: home,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[2].args, {
    target: "antigravity",
    prompt: "run task",
    engine: "antigravity",
    cwd: home,
    title: "Build",
    wait_seconds: 3,
    from_agent: "lead",
  });
  assert.deepEqual(recordedCalls[3].args, { task_id: "task-123", action: "get", output_cursor: 40 });
  assert.deepEqual(recordedCalls[4].args, { task_id: "task-123", action: "cancel", message: "user cancelled" });
  assert.deepEqual(recordedCalls[5].args, {
    agent_id: "worker-1",
    engine: "codex",
    target_id: "sid-1",
    delivery_mode: "push",
    workspace: home,
    role: "dev",
  });
  assert.deepEqual(recordedCalls[6].args, {
    action: "send",
    to_agent: "worker-1",
    message: "sync now",
    from_agent: "lead",
    title: "Sync",
    task_id: "task-123",
  });
  assert.deepEqual(recordedCalls[7].args, { action: "inbox", from_agent: "worker-1", include_read: true });

  // Auto-discover desktop quick-session.env without LOCALMCP_URL
  const fakeDataRoot =
    process.platform === "win32"
      ? path.join(home, "AppData", "Roaming", "local-mcp", ".mcp-artifacts")
      : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "local-mcp", ".mcp-artifacts")
      : path.join(home, ".config", "local-mcp", ".mcp-artifacts");
  await mkdir(fakeDataRoot, { recursive: true });
  await writeFile(
    path.join(fakeDataRoot, "quick-session.env"),
    `PORT=${port}\nHOST=127.0.0.1\nMCP_PATH=/mcp\nCONNECTION_MODE=tunnel\nSECRET_KEY="${secretKey}"\n`,
    "utf8"
  );
  const { stdout: autoDiscoveredStdout } = await execFileAsync(process.execPath, [meshScriptPath, "list", "--limit", "1"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      LOCALMCP_URL: "",
      LOCALMCP_SECRET_KEY: "",
    },
  });
  assert.ok(!autoDiscoveredStdout.includes(secretKey));
  assert.equal(JSON.parse(autoDiscoveredStdout).echoedTool, "agent_list");
});

test("L2 bundled desktop runtime discovery and ZCode .cjs execution work without standalone PATH CLIs", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const localAppData = path.join(home, "AppData", "Local");
  const appData = path.join(home, "AppData", "Roaming");
  const progFiles = path.join(dir, "ProgramFiles");

  const winCodex = path.join(progFiles, "WindowsApps", "OpenAI.Codex_26.1201.5006.0_x64__test", "app", "resources", "codex.exe");
  const winClaude = path.join(appData, "Claude", "claude-code", "2.1.0", "claude.exe");
  const zcodeShim = path.join(home, ".zcode", "cli-shim", "entry.cjs");
  const winDsh = path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
  for (const f of [winCodex, winClaude, winDsh]) {
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, "stub");
  }
  const zcodeLog = path.join(dir, "zcode-calls.jsonl");
  await mkdir(path.dirname(zcodeShim), { recursive: true });
  await writeFile(zcodeShim, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    `fs.appendFileSync(${JSON.stringify(zcodeLog)}, JSON.stringify(args) + '\\n');`,
    "if (args.includes('--resume')) { console.log(JSON.stringify({ sessionId: 'sess_z2', result: 'zcode resumed: ' + args[args.length - 1] })); }",
    "else { console.log(JSON.stringify({ sessionId: 'sess_z1', result: 'zcode ok: ' + args[args.length - 1] })); }",
  ].join("\n"));

  const fakeEnv = { LOCALAPPDATA: localAppData, APPDATA: appData, ProgramFiles: progFiles };
  assert.ok(findBundledCodexCandidates({ platform: "win32", home, env: fakeEnv }).includes(winCodex));
  assert.ok(findBundledClaudeCandidates({ platform: "win32", home, env: fakeEnv }).includes(winClaude));
  assert.ok(findBundledZCodeCandidates({ platform: "win32", home, env: fakeEnv }).includes(zcodeShim));
  assert.ok(findBundledDshCandidates({ platform: "win32", home, env: fakeEnv }).includes(winDsh));

  const zcode = createZCodeAdapter({
    findBin: () => zcodeShim,
    homeDir: home,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
  });
  const probed = zcode.probe();
  assert.equal(probed.bundledBin, true);
  assert.equal(probed.available, true);
  assert.equal(probed.supportsPush, true);
  assert.equal(probed.transport, "zcode_cli");

  const hub = createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map([["zcode", zcode]]) });
  const dispatched = await hub.dispatchTask({ engine: "zcode", prompt: "inspect project", wait_seconds: 5 });
  assert.equal(dispatched.transport, "zcode_cli");
  assert.equal(dispatched.task.status, "completed");
  assert.equal(dispatched.task.sessionId, "sess_z1");
  assert.equal(dispatched.task.result.summary, "zcode ok: inspect project");

  const pushed = await hub.notifyOrInbox({ action: "send", to_agent: "zcode:sess_z1", message: "step 2" });
  assert.equal(pushed.delivery, "push");
  assert.equal(pushed.transport, "zcode_cli");

  let callLines = [];
  for (let i = 0; i < 40; i += 1) {
    try {
      const raw = await readFile(zcodeLog, "utf8");
      callLines = raw.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      if (callLines.length >= 2) break;
    } catch {}
    await delay(50);
  }
  assert.equal(callLines.length, 2);
  assert.ok(callLines[1].includes("--resume"));
  assert.ok(callLines[1].includes("sess_z1"));
  assert.ok(callLines[1].includes("step 2"));
  await delay(150);
});

test("L3 CUA foreground injection locates chat input, escalates background_unavailable, and routes closed desktop windows", async t => {
  const dir = await temporary(t);
  const calls = [];
  let clipboardText = "old-clip";

  const mockCuaClient = {
    async callTool(name, args) {
      calls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 101, pid: 4001, app_name: "Cursor", title: "Cursor - repo", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 202, pid: 4002, app_name: "WorkBuddy", title: "WorkBuddy Chat", bounds: { x: 0, y: 0, width: 1000, height: 750 }, is_on_screen: true, minimized: false, z_index: 3 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 7,
            elements: [
              { element_token: "s00000001:1", role: "Edit", name: "Search files", frame: { x: 100, y: 40, width: 300, height: 28 } },
              { element_token: "s00000001:2", role: "TextArea", name: "Ask anything", frame: { x: 750, y: 690, width: 380, height: 64 } },
              { element_token: "s00000001:3", role: "Button", name: "Send", frame: { x: 1140, y: 710, width: 40, height: 32 } },
            ],
          },
        };
      }
      if (name === "clipboard_read") return { structuredContent: { text: clipboardText } };
      if (name === "clipboard_write") {
        clipboardText = args.text;
        return { structuredContent: { ok: true } };
      }
      if ((name === "click" || name === "hotkey" || name === "type_text" || name === "press_key") && args.delivery_mode === "background") {
        return { isError: true, content: [{ type: "text", text: "background_unavailable: Electron target drops background events" }] };
      }
      return { structuredContent: { ok: true } };
    },
  };

  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    findCli: () => "",
    findBundled: () => "",
    cuaClient: mockCuaClient,
  });
  const workbuddy = createWorkBuddyAdapter({
    findBin: () => "",
    cuaClient: mockCuaClient,
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["cursor", cursor], ["workbuddy", workbuddy]]),
  });

  const listed = await hub.listAgents({ include_sessions: false });
  const cursorMeta = listed.engines.find((e) => e.engine === "cursor");
  const wbMeta = listed.engines.find((e) => e.engine === "workbuddy");
  assert.equal(cursorMeta.windowDetected, true);
  assert.equal(cursorMeta.foregroundPush, true);
  assert.equal(cursorMeta.transport, "cua_ui");
  assert.equal(wbMeta.windowDetected, true);
  assert.equal(wbMeta.foregroundPush, true);

  const pushedCursor = await hub.notifyOrInbox({
    action: "send",
    to_agent: "cursor",
    message: "请检查当前报错并修复",
    title: "UI Check",
  });
  assert.equal(pushedCursor.delivery, "push");
  assert.equal(pushedCursor.transport, "cua_ui");
  assert.equal(pushedCursor.foregroundVisible, true);
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "background"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:2" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "clipboard_write" && c.args.text === "请检查当前报错并修复"));
  assert.ok(calls.some((c) => c.name === "hotkey" && c.args.delivery_mode === "foreground"));
  assert.ok(calls.some((c) => c.name === "click" && c.args.element_token === "s00000001:3" && c.args.delivery_mode === "foreground"));

  const wbDispatched = await hub.dispatchTask({ engine: "workbuddy", prompt: "hello workbuddy" });
  assert.equal(wbDispatched.transport, "cua_ui");
  assert.equal(wbDispatched.foregroundVisible, true);
  assert.equal(wbDispatched.task.status, "completed");
  assert.ok(calls.some((c) => c.name === "type_text" && c.args.text === "hello workbuddy" && c.args.delivery_mode === "foreground"));

  await assert.rejects(() => pushViaCua({ engine: "windsurf", message: "ping", cuaClient: mockCuaClient }), /No running desktop window/);
});

test("skills exposure toggles isolate MCP instructions and computer_status without modifying disk files", async t => {
  const fakeHome = await temporary(t);
  const codexDir = path.join(fakeHome, ".codex", "skills");
  const alphaDir = path.join(codexDir, "alpha-skill");
  const betaDir = path.join(codexDir, "beta-skill");
  const gammaDir = path.join(fakeHome, ".claude", "skills", "gamma-skill");
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  await mkdir(gammaDir, { recursive: true });

  const alphaMd = '---\nname: alpha-skill\ndescription: "Quoted double description"\n---\nAlpha body\n';
  const betaMd = "---\nname: beta-skill\ndescription: 'Quoted single description'\n---\nBeta body\n";
  const gammaMd = "---\nname: gamma-skill\ndescription: Plain description\n---\nGamma body\n";
  await writeFile(path.join(alphaDir, "SKILL.md"), alphaMd, "utf8");
  await delay(20);
  await writeFile(path.join(betaDir, "SKILL.md"), betaMd, "utf8");
  await delay(20);
  await writeFile(path.join(gammaDir, "SKILL.md"), gammaMd, "utf8");

  const fullDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["gamma-skill"],
    includeDisabled: true,
  });
  assert.equal(fullDiscovered.skills.length, 3);
  const alphaEntry = fullDiscovered.skills.find((s) => s.name === "alpha-skill");
  const betaEntry = fullDiscovered.skills.find((s) => s.name === "beta-skill");
  const gammaEntry = fullDiscovered.skills.find((s) => s.name === "gamma-skill");
  assert.equal(alphaEntry.description, "Quoted double description");
  assert.equal(alphaEntry.dirPath, alphaDir);
  assert.equal(alphaEntry.exposed, true);
  assert.equal(betaEntry.description, "Quoted single description");
  assert.equal(betaEntry.dirPath, betaDir);
  assert.equal(gammaEntry.exposed, false);
  assert.equal(fullDiscovered.mostRecentSkill.name, "beta-skill");
  assert.equal(fullDiscovered.mostRecentSkill.dirPath, betaDir);

  const filteredDiscovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: codexDir,
    disabledSkills: ["beta-skill", "gamma-skill"],
  });
  assert.deepEqual(filteredDiscovered.skills.map((s) => s.name), ["alpha-skill"]);
  assert.deepEqual(filteredDiscovered.activeDirectory.skills, ["alpha-skill"]);
  assert.equal(filteredDiscovered.activeDirectory.skillCount, 1);
  assert.equal(filteredDiscovered.mostRecentSkill.name, "alpha-skill");

  const sandboxDir = await temporary(t);
  const primaryCustomDir = path.join(sandboxDir, "skills-primary");
  const uid = randomUUID().slice(0, 8);
  const exposedName = `test-exposed-${uid}`;
  const hiddenName = `test-hidden-${uid}`;
  await mkdir(path.join(primaryCustomDir, exposedName), { recursive: true });
  await mkdir(path.join(primaryCustomDir, hiddenName), { recursive: true });
  const exposedMd = `---\nname: ${exposedName}\ndescription: "Exposed skill"\n---\n`;
  const hiddenMd = `---\nname: ${hiddenName}\ndescription: "Hidden skill"\n---\n`;
  await writeFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), exposedMd, "utf8");
  await writeFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), hiddenMd, "utf8");

  const envPath = path.join(sandboxDir, ".env");
  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      "DISABLED_SKILLS=",
    ].join("\n"),
    "utf8"
  );

  const config = createRuntimeConfig({
    cwd: sandboxDir,
    env: { DOTENV_CONFIG_PATH: envPath, PRIMARY_SKILL_DIR: undefined, DISABLED_SKILLS: undefined },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(sandboxDir, "tasks"), defaultCwd: sandboxDir, providers: new Map() }),
  });

  const authCtx = { kind: "secret-key" };
  const initialInstructions = registry.getInstructions();
  assert.ok(initialInstructions.includes(exposedName));
  assert.ok(initialInstructions.includes(hiddenName));

  const initialStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(initialStatus.localSkills.skills.includes(exposedName));
  assert.ok(initialStatus.localSkills.skills.includes(hiddenName));
  assert.ok(initialStatus.localSkills.activeDirectory.skills.includes(hiddenName));

  await writeFile(
    envPath,
    [
      `SECRET_KEY=test-secret-key-${uid}`,
      `PRIMARY_SKILL_DIR=${JSON.stringify(primaryCustomDir)}`,
      `DISABLED_SKILLS=${JSON.stringify(hiddenName)}`,
    ].join("\n"),
    "utf8"
  );
  assert.equal(config.reload({ force: true }), true);
  invalidateDiscoveryCache();

  const reloadedInstructions = registry.getInstructions();
  assert.ok(reloadedInstructions.includes(exposedName));
  assert.ok(!reloadedInstructions.includes(hiddenName));

  const reloadedStatus = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.ok(reloadedStatus.localSkills.skills.includes(exposedName));
  assert.ok(!reloadedStatus.localSkills.skills.includes(hiddenName));
  assert.ok(!reloadedStatus.localSkills.activeDirectory.skills.includes(hiddenName));
  assert.equal(reloadedStatus.localSkills.totalCount, initialStatus.localSkills.totalCount - 1);

  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  manager.saveSettings({ primarySkillDir: primaryCustomDir });
  const afterHide = await manager.setSkillExposed(hiddenName, false, { homedir: fakeHome });
  assert.equal(afterHide.skills.find((s) => s.name === hiddenName)?.exposed, false);
  assert.equal(afterHide.skills.find((s) => s.name === exposedName)?.exposed, true);
  const previewAfterHide = await manager.buildInstructionPreview("");
  assert.ok(!previewAfterHide.instructions.includes(hiddenName));
  assert.ok(previewAfterHide.instructions.includes(exposedName));

  const afterBatchOff = await manager.setSkillsExposedBatch([exposedName, hiddenName], false, { homedir: fakeHome });
  assert.equal(afterBatchOff.skills.find((s) => s.name === exposedName)?.exposed, false);
  assert.equal(afterBatchOff.skills.find((s) => s.name === hiddenName)?.exposed, false);
  const previewAllOff = await manager.buildInstructionPreview("");
  assert.ok(!previewAllOff.instructions.includes(exposedName));
  assert.ok(!previewAllOff.instructions.includes(hiddenName));

  const afterBatchOn = await manager.setSkillsExposedBatch([exposedName, hiddenName], true, { homedir: fakeHome });
  assert.equal(afterBatchOn.skills.find((s) => s.name === exposedName)?.exposed, true);
  assert.equal(afterBatchOn.skills.find((s) => s.name === hiddenName)?.exposed, true);

  assert.equal(await readFile(path.join(primaryCustomDir, exposedName, "SKILL.md"), "utf8"), exposedMd);
  assert.equal(await readFile(path.join(primaryCustomDir, hiddenName, "SKILL.md"), "utf8"), hiddenMd);
  assert.equal(buildServerInstructions({ config }).includes(hiddenName), false);
});

test("DSH L1 native HTTP RPC foreground push authenticates via HMAC cookie, queues prompts, inspects/cancels, and degrades cleanly", async t => {
  const dir = await temporary(t);
  const dshHome = path.join(dir, ".dsh");
  const wsDir = path.join(dir, "workspace");
  await mkdir(dshHome, { recursive: true });
  await mkdir(wsDir, { recursive: true });

  const b64u = (buf) =>
    Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
  const secretBytes = Buffer.alloc(32, 0x4b);
  const secretStr = b64u(secretBytes);
  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    [
      "version: 1",
      "records:",
      "  client-connection/browser-session:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      `      secret: ${secretStr}`,
      "refs:",
      "  DEEPSEEK_API_KEY: test-key",
    ].join("\n"),
    "utf8"
  );

  const loadedSecret = readDshBrowserSessionSecret(dshHome);
  assert.ok(Buffer.isBuffer(loadedSecret));
  assert.equal(loadedSecret.equals(secretBytes), true);

  const rpcCalls = [];
  let serverOnline = true;
  let sessionRunning = true;
  let sessionPendingInput = [];
  const createdSessions = [{ sessionId: "session-aaaaaaaa-1111-2222-3333-444444444444", blank: false }];

  const server = createHttpServer(async (req, res) => {
    if (!serverOnline) {
      res.writeHead(503);
      res.end("offline");
      return;
    }
    const host = req.headers.host || "";
    const expectedCookieName = `dsh-auth-${b64u(createHash("sha256").update(host).digest())}`;
    const cookieHeader = String(req.headers.cookie || "");
    const pair = cookieHeader.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${expectedCookieName}=`));
    if (!pair) {
      res.writeHead(401);
      res.end("missing auth cookie");
      return;
    }
    const tokenVal = pair.slice(expectedCookieName.length + 1);
    const [ver, bodyB64, sigB64] = tokenVal.split(".");
    const expectedSig = b64u(createHmac("sha256", secretBytes).update(bodyB64).digest());
    if (ver !== "v1" || sigB64 !== expectedSig) {
      res.writeHead(401);
      res.end("invalid signature");
      return;
    }

    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(envelope.type, "client-request");
    const method = req.url.replace(/^\/api\//, "");
    assert.equal(envelope.method, method);
    const args = envelope.payload?.args || {};
    rpcCalls.push({ method, args });

    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: envelope.rpcId, result: { ok: true, value } }));
    };

    if (method === "session/list") {
      assert.ok("_request" in args);
      return reply({ items: createdSessions });
    }
    if (method === "workspace/create") {
      assert.equal(args.request.path, wsDir);
      return reply({ workspace: { workspaceId: "ws-001", path: wsDir }, created: true });
    }
    if (method === "session/create") {
      assert.equal(args.request.workspaceId, "ws-001");
      const sid = "session-bbbbbbbb-1111-2222-3333-444444444444";
      createdSessions.push({ sessionId: sid, blank: true });
      return reply({ sessionId: sid, agentPreset: "standard" });
    }
    if (method === "session/prompt") {
      assert.equal(args.request.mode, "queue");
      assert.ok(Array.isArray(args.request.content) && args.request.content[0].type === "text");
      return reply({ accepted: true });
    }
    if (method === "session/state") {
      return reply({ cursor: 4, active: true, running: sessionRunning, queue: [], pendingInput: sessionPendingInput });
    }
    if (method === "session/events") {
      return reply({
        records: [
          { type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "DSH live done" }] } },
        ],
      });
    }
    if (method === "session/cancel") {
      sessionRunning = false;
      return reply({ accepted: true });
    }
    res.writeHead(404);
    res.end("unknown");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const serverUrl = `http://127.0.0.1:${port}`;

  // Verify mintDshAuthCookie directly
  const sampleCookie = mintDshAuthCookie(`127.0.0.1:${port}`, secretBytes);
  assert.ok(sampleCookie.includes("=v1."));

  const spawnCalls = [];
  const dsh = createDshAdapter({
    findBin: () => "dsh.cmd",
    dshHome,
    homeDir: dir,
    env: { DEEPSEEK_API_KEY: "sk-test-dsh-fixture" },
    serverUrls: [serverUrl],
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  await dsh.refreshProbe();
  const onlineProbe = dsh.probe();
  assert.equal(onlineProbe.available, true);
  assert.equal(onlineProbe.running, true);
  assert.equal(onlineProbe.supportsPush, true);
  assert.equal(onlineProbe.foregroundPush, true);
  assert.equal(onlineProbe.queueSupported, true);
  assert.equal(onlineProbe.transport, "dsh_http");
  assert.match(onlineProbe.foregroundHint, /DSH HTTP RPC/);

  const dispatched = await dsh.dispatch({ prompt: "run foreground task", cwd: wsDir });
  assert.equal(dispatched.transport, "dsh_http");
  assert.equal(dispatched.foregroundVisible, true);
  assert.equal(dispatched.remoteStopSupported, true);
  assert.equal(dispatched.sessionId, "session-bbbbbbbb-1111-2222-3333-444444444444");

  // Bare UUID target resolves canonically to session-<uuid> from live session/list
  const pushed = await dsh.pushMessage({
    targetId: "aaaaaaaa-1111-2222-3333-444444444444",
    message: "follow up live",
    cwd: wsDir,
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.queued, true);
  assert.equal(pushed.transport, "dsh_http");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.sessionId, "session-aaaaaaaa-1111-2222-3333-444444444444");
  const lastPromptCall = rpcCalls.filter((c) => c.method === "session/prompt").pop();
  assert.equal(lastPromptCall.args.request.sessionId, "session-aaaaaaaa-1111-2222-3333-444444444444");

  sessionPendingInput = ["approval"];
  const inspectedWaiting = await dsh.inspect({ status: "working", transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(inspectedWaiting.status, "input_required");

  sessionPendingInput = [];
  sessionRunning = false;
  const inspectedDone = await dsh.inspect({ status: "working", transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(inspectedDone.status, "completed");
  assert.equal(inspectedDone.result.summary, "DSH live done");

  const cancelled = await dsh.cancel({ transport: "dsh_http", sessionId: dispatched.sessionId });
  assert.equal(cancelled.remoteStopSupported, true);
  assert.equal(cancelled.cancelled, true);

  // Degrade to L2 headless CLI when DSH HTTP server goes offline
  serverOnline = false;
  await dsh.refreshProbe();
  const offlineProbe = dsh.probe();
  assert.equal(offlineProbe.foregroundPush, false);
  assert.equal(offlineProbe.queueSupported, false);
  assert.equal(offlineProbe.transport, "dsh_cli");

  const fallbackPush = await dsh.pushMessage({
    targetId: "aaaaaaaa-1111-2222-3333-444444444444",
    message: "cli fallback",
    cwd: wsDir,
  });
  assert.equal(fallbackPush.transport, "dsh_cli");
  assert.equal(fallbackPush.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0].args, ["--profile", "headless", "--session-id", "aaaaaaaa-1111-2222-3333-444444444444", "--json", "cli fallback"]);
});

test("ZCode adapter routes accurately between L2 CLI and L3 CUA and scanZCodeSessions discovers SQLite sessions", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const zDbDir = path.join(homeDir, ".zcode", "cli", "db");
  await mkdir(zDbDir, { recursive: true });

  let zcodeWindowOpen = true;
  const cuaCalls = [];
  const mockCua = {
    async callTool(name, args) {
      cuaCalls.push({ name, args });
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: zcodeWindowOpen
              ? [{ window_id: 301, pid: 5001, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 }]
              : [],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 3,
            elements: [
              { element_token: "z001:1", role: "TextArea", name: "提出后续修改要求", frame: { x: 400, y: 700, width: 420, height: 60 } },
            ],
          },
        };
      }
      if (name === "clipboard_read") return { structuredContent: { text: "" } };
      return { structuredContent: { ok: true } };
    },
  };

  const spawnCalls = [];
  const zcode = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    cuaClient: mockCua,
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  await zcode.refreshProbe();
  const winOpenProbe = zcode.probe();
  assert.equal(winOpenProbe.windowDetected, true);
  assert.equal(winOpenProbe.foregroundPush, true);
  assert.equal(winOpenProbe.queueSupported, false);
  assert.equal(winOpenProbe.cliReady, true);
  assert.equal(winOpenProbe.transport, "zcode_cli");
  assert.equal(winOpenProbe.activationMode, "cli_ready");

  // Foreground push uses CUA L3 when foreground=true
  const cuaPush = await zcode.pushMessage({ targetId: "sess_test_1", message: "hello zcode ui", foreground: true, cwd: dir });
  assert.equal(cuaPush.transport, "cua_ui");
  assert.equal(cuaPush.foregroundVisible, true);
  assert.ok(cuaCalls.some((c) => c.name === "type_text" && c.args.text === "hello zcode ui"));

  // Explicit targetId without foreground uses L2 CLI resume cleanly
  const cliPush = await zcode.pushMessage({ targetId: "sess_test_1", message: "resume zcode cli", cwd: dir });
  assert.equal(cliPush.transport, "zcode_cli");
  assert.equal(cliPush.foregroundVisible, false);
  assert.deepEqual(spawnCalls[0].args, ["--output-format", "stream-json", "--resume", "sess_test_1", "--cwd", dir, "-p", "resume zcode cli"]);

  zcodeWindowOpen = false;
  await zcode.refreshProbe({ force: true });
  const winClosedProbe = zcode.probe();
  assert.equal(winClosedProbe.windowDetected, false);
  assert.equal(winClosedProbe.foregroundPush, false);
  assert.equal(winClosedProbe.transport, "zcode_cli");

  // Test scanZCodeSessions if node:sqlite is supported on current Node runtime
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  if (DatabaseSync) {
    const dbFile = path.join(zDbDir, "db.sqlite");
    const db = new DatabaseSync(dbFile);
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(
      "sess_zcode_sqlite_1",
      dir,
      "ZCode SQLite Session",
      now - 5000,
      now
    );
    db.prepare("INSERT INTO message VALUES (?, ?, 1, ?)").run(
      "msg_u1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ role: "user", time: { created: now - 4000 } })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, 0, ?)").run(
      "part_u1",
      "msg_u1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ type: "text", text: "Check ZCode session discovery" })
    );
    db.prepare("INSERT INTO message VALUES (?, ?, 2, ?)").run(
      "msg_a1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ role: "assistant", time: { created: now - 1000 } })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, 0, ?)").run(
      "part_a1",
      "msg_a1",
      "sess_zcode_sqlite_1",
      JSON.stringify({ type: "text", text: "ZCode timeline ready" })
    );
    db.close();

    const scanned = scanZCodeSessions(homeDir, "zcode:sess_zcode_sqlite_1");
    assert.equal(scanned.length, 1);
    assert.equal(scanned[0].id, "zcode:sess_zcode_sqlite_1");
    assert.equal(scanned[0].title, "ZCode SQLite Session");
    assert.equal(scanned[0].preview, "ZCode timeline ready");
    assert.ok(Array.isArray(scanned[0].timeline) && scanned[0].timeline.length === 2);

    const hub = createAgentHub({
      baseDir: path.join(dir, "hub"),
      defaultCwd: dir,
      homeDir,
      providers: new Map([["zcode", zcode]]),
    });
    const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
    const found = listed.discoveredSessions.find((s) => s.engine === "zcode" && s.sessionId === "sess_zcode_sqlite_1");
    assert.ok(found);
    assert.equal(found.supportsPush, true);
    assert.equal(found.transport, "zcode_cli");
  }
});

test("ZCode zcode_inbox live wakeup arms watcher, delivers atomically, marks per-session inboxArmed, and degrades when unarmed/stale", async t => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const inboxRoot = path.join(homeDir, ".zcode", "mesh-inbox");
  const zDbDir = path.join(homeDir, ".zcode", "cli", "db");
  await mkdir(inboxRoot, { recursive: true });
  await mkdir(zDbDir, { recursive: true });

  const watchScript = path.join(root, "src", "agents", "zcode-inbox-watch.mjs");
  const sendScript = path.join(root, "src", "agents", "zcode-inbox-send.mjs");
  const armedSid = "sess_zcode_live_armed";
  const unarmedSid = "sess_zcode_unarmed";

  // 1. Unarmed send CLI exits with code 3
  const unarmedSend = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [sendScript, "--to", `zcode:${armedSid}`, "--from", "test", "--title", "t", "--body", "hi", "--root", inboxRoot],
      { windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
    );
  });
  assert.equal(unarmedSend.code, 3);
  assert.match(unarmedSend.stderr, /NOT_ARMED/);

  // 2. Spawn real zcode-inbox-watch.mjs and wait for armed.json
  const watcher = spawn(
    process.execPath,
    [watchScript, "--session", armedSid, "--root", inboxRoot, "--poll-ms", "80", "--batch-ms", "120"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let watcherOut = "";
  watcher.stdout.on("data", (d) => { watcherOut += d.toString("utf8"); });
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, armedSid, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      const txt = await readFile(armedFile, "utf8");
      if (JSON.parse(txt).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const spawnCalls = [];
  const noCua = { async callTool() { return { structuredContent: { windows: [] } }; } };
  const zcode = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    cuaClient: noCua,
    inboxRoot,
    inboxWaitMs: 3000,
    spawnCli: (opts) => {
      spawnCalls.push(opts);
      return { pid: process.pid };
    },
  });

  // 3. Probe detects armed watcher -> zcode_inbox, foregroundPush=true, queueSupported=true
  const armedProbe = zcode.probe();
  assert.equal(armedProbe.transport, "zcode_inbox");
  assert.equal(armedProbe.foregroundPush, true);
  assert.equal(armedProbe.queueSupported, true);
  assert.equal(armedProbe.running, true);
  assert.deepEqual(armedProbe.armedSessions, [armedSid]);

  // 4. Verify per-session inboxArmed in AgentHub discoveredSessions (if node:sqlite available)
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {}
  if (DatabaseSync) {
    const db = new DatabaseSync(path.join(zDbDir, "db.sqlite"));
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER, last_outcome TEXT);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);
    `);
    const now = Date.now();
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(armedSid, dir, "Armed Live Session", now - 2000, now);
    db.prepare("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, 'completed')").run(unarmedSid, dir, "Unarmed Session", now - 4000, now - 1000);
    db.close();

    const hub = createAgentHub({
      baseDir: path.join(dir, "hub"),
      defaultCwd: dir,
      homeDir,
      providers: new Map([["zcode", zcode]]),
    });
    const listed = await hub.listAgents({ include_sessions: true, limit: 10 });
    const armedEntry = listed.discoveredSessions.find((s) => s.sessionId === armedSid);
    const unarmedEntry = listed.discoveredSessions.find((s) => s.sessionId === unarmedSid);
    assert.ok(armedEntry && unarmedEntry);
    assert.equal(armedEntry.inboxArmed, true);
    assert.equal(armedEntry.transport, "zcode_inbox");
    assert.equal(armedEntry.foregroundPush, true);
    assert.equal(armedEntry.queueSupported, true);
    assert.equal(unarmedEntry.inboxArmed, false);
    assert.equal(unarmedEntry.queueSupported, false);
    assert.equal(unarmedEntry.transport, "zcode_cli");
  }

  // 5. Push to armed session delivers via zcode_inbox and wakes watcher (exit 0)
  const pushed = await zcode.pushMessage({
    targetId: armedSid,
    message: "wake up zcode live",
    title: "Unit Wakeup",
    fromAgent: "antigravity:test",
    cwd: dir,
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.queued, true);
  assert.equal(pushed.transport, "zcode_inbox");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.sessionId, armedSid);
  assert.equal(await watcherDone, 0);
  assert.match(watcherOut, /ZCODE_INBOX_DELIVERY/);
  assert.match(watcherOut, /wake up zcode live/);

  // 6. After watcher exits (and with stale heartbeat), probe & push degrade cleanly to L2 zcode_cli
  await mkdir(path.join(inboxRoot, unarmedSid), { recursive: true });
  await writeFile(
    path.join(inboxRoot, unarmedSid, "armed.json"),
    JSON.stringify({ v: 1, session: unarmedSid, pid: process.pid, heartbeatAt: Date.now() - 60_000 }),
    "utf8"
  );
  const staleProbe = zcode.probe();
  assert.equal(staleProbe.transport, "zcode_cli");
  assert.equal(staleProbe.foregroundPush, false);
  assert.equal(staleProbe.queueSupported, false);

  const fallbackPush = await zcode.pushMessage({
    targetId: unarmedSid,
    message: "fallback cli resume",
    cwd: dir,
  });
  assert.equal(fallbackPush.transport, "zcode_cli");
  assert.equal(fallbackPush.foregroundVisible, false);
  assert.equal(spawnCalls.length, 1);

  // 7. installMesh bundles zcode-inbox-watch.mjs & zcode-inbox-send.mjs and documents ZCode arming
  const skillRoot = path.join(dir, "skills");
  installMesh(skillRoot, [], homeDir, "zh");
  const meshDir = path.join(skillRoot, "localmcp-mesh");
  const skillMd = await readFile(path.join(meshDir, "SKILL.md"), "utf8");
  assert.match(skillMd, /zcode_inbox/);
  assert.match(skillMd, /zcode-inbox-watch\.mjs/);
  assert.ok((await readFile(path.join(meshDir, "zcode-inbox-watch.mjs"), "utf8")).includes("ZCODE_INBOX_DELIVERY"));
  assert.ok((await readFile(path.join(meshDir, "zcode-inbox-send.mjs"), "utf8")).includes("NOT_ARMED"));
});

test("Option C: mesh.mjs skips dead desktop port, auto-starts headless CLI, falls back to direct zcode_inbox, and zcode_cli fast-fails on auth/429", async t => {
  const dir = await temporary(t);
  const fakeHome = path.join(dir, "home");
  const skillRoot = path.join(dir, "skills");
  await mkdir(path.join(fakeHome, ".local-mcp"), { recursive: true });
  await mkdir(path.join(fakeHome, "AppData", "Roaming", "local-mcp", ".mcp-artifacts"), { recursive: true });

  // Write a stale quick-session.env pointing to a guaranteed-dead port
  await writeFile(
    path.join(fakeHome, "AppData", "Roaming", "local-mcp", ".mcp-artifacts", "quick-session.env"),
    "PORT=59991\nCONNECTION_MODE=local\nMCP_PATH=/mcp\n",
    "utf8"
  );

  installMesh(skillRoot, [], fakeHome, "zh");
  const meshScript = path.join(skillRoot, "localmcp-mesh", "mesh.mjs");
  const watchScript = path.join(skillRoot, "localmcp-mesh", "zcode-inbox-watch.mjs");

  // 1. Auto-start headless CLI when dead quick-session.env is skipped
  const mcpServer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ok: true, engines: [{ engine: "zcode", transport: "zcode_inbox" }], discoveredSessions: [] } },
      })
    );
  });
  await new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mcpServer.closeAllConnections?.();
    return new Promise((resolve) => mcpServer.close(resolve));
  });
  const mcpPort = mcpServer.address().port;

  const fakeCliJs = path.join(dir, "fake-localmcp-cli.mjs");
  await writeFile(
    fakeCliJs,
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import os from 'node:os';",
      "const args = process.argv.slice(2);",
      "if (!args.includes('--daemon') || !args.includes('--tunnel')) process.exit(2);",
      `const pidFile = path.join(os.homedir(), '.local-mcp', 'cli.pid.json');`,
      "fs.mkdirSync(path.dirname(pidFile), { recursive: true });",
      `const url = 'http://127.0.0.1:${mcpPort}/mcp';`,
      `fs.writeFileSync(pidFile, JSON.stringify({ pid: ${process.pid}, port: ${mcpPort}, key: '', url, provider: 'local' }), 'utf8');`,
      "console.log(url);",
    ].join("\n"),
    "utf8"
  );

  const autoStartEnv = {
    ...process.env,
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    APPDATA: path.join(fakeHome, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
    LOCALMCP_CLI_BIN: fakeCliJs,
  };
  delete autoStartEnv.LOCALMCP_URL;
  delete autoStartEnv.LOCALMCP_NO_AUTOSTART;

  const listRes = await execFileAsync(process.execPath, [meshScript, "list", "--engine", "zcode"], {
    env: autoStartEnv,
    timeout: 15_000,
    windowsHide: true,
  });
  const listJson = JSON.parse(listRes.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.engines[0].engine, "zcode");

  // 2. Extreme fallback: no server + no CLI -> direct zcode-inbox-send.mjs delivery
  const inboxRoot = path.join(fakeHome, ".zcode", "mesh-inbox");
  const sid = "sess_direct_fallback";
  const watcher = spawn(
    process.execPath,
    [watchScript, "--session", sid, "--root", inboxRoot, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, sid, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const directEnv = {
    ...autoStartEnv,
    LOCALMCP_NO_AUTOSTART: "1",
    ZCODE_INBOX_ROOT: inboxRoot,
  };
  // Point cli.pid.json to dead port so all MCP servers are unreachable
  await writeFile(
    path.join(fakeHome, ".local-mcp", "cli.pid.json"),
    JSON.stringify({ pid: 999999, port: 59992, key: "", url: "http://127.0.0.1:59992/mcp", provider: "local" }),
    "utf8"
  );
  const directSend = await execFileAsync(
    process.execPath,
    [meshScript, "send", `zcode:${sid}`, "hello direct fallback", "--from", "test"],
    { env: directEnv, timeout: 15_000, windowsHide: true }
  );
  const directJson = JSON.parse(directSend.stdout);
  assert.equal(directJson.ok, true);
  assert.equal(directJson.transport, "zcode_inbox");
  assert.equal(directJson.directFallback, true);
  assert.equal(await watcherDone, 0);

  // 3. zcode_cli fast-fail on missing model / auth error and repeated 429 retries
  const unauthShim = path.join(dir, "zcode-unauth.cjs");
  await writeFile(
    unauthShim,
    [
      "console.error('Error: Select a model before sending a message');",
      "setTimeout(() => {}, 30000);",
    ].join("\n"),
    "utf8"
  );
  const zcodeUnauth = createZCodeAdapter({
    findBin: () => unauthShim,
    homeDir: fakeHome,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    inboxRoot: "",
  });
  const hubUnauth = createAgentHub({ baseDir: path.join(dir, "hub1"), defaultCwd: dir, providers: new Map([["zcode", zcodeUnauth]]) });
  const r1 = await hubUnauth.dispatchTask({ engine: "zcode", prompt: "hi", wait_seconds: 5 });
  assert.equal(r1.task.status, "failed");
  assert.match(r1.task.statusMessage, /zcode login bigmodel/i);

  const rateLimitShim = path.join(dir, "zcode-429.cjs");
  await writeFile(
    rateLimitShim,
    [
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 1' }));",
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 2' }));",
      "console.log(JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests retry 3' }));",
      "setTimeout(() => {}, 30000);",
    ].join("\n"),
    "utf8"
  );
  const zcode429 = createZCodeAdapter({
    findBin: () => rateLimitShim,
    homeDir: fakeHome,
    env: { ZHIPU_API_KEY: "sk-test-zhipu-fixture" },
    inboxRoot: "",
  });
  const hub429 = createAgentHub({ baseDir: path.join(dir, "hub2"), defaultCwd: dir, providers: new Map([["zcode", zcode429]]) });
  const r2 = await hub429.dispatchTask({ engine: "zcode", prompt: "hi", wait_seconds: 5 });
  assert.equal(r2.task.status, "failed");
  assert.match(r2.task.statusMessage, /429/);
  assert.match(r2.task.statusMessage, /zcode login bigmodel/i);
  await delay(250);
});

test("Claude Code live inbox wakeup (claude_inbox), per-session inboxArmed, mesh direct fallback, and stream-json fast-fail", async t => {
  const { buildMeshSkillFiles } = await import("../src/core/mesh.js");
  const dir = await realpath(await temporary(t));
  const fakeHome = path.join(dir, "home");
  const skillDir = path.join(dir, "skill");
  const inboxRoot = path.join(fakeHome, ".local-mcp", "mesh-inbox", "claude");
  await mkdir(skillDir, { recursive: true });
  await mkdir(inboxRoot, { recursive: true });

  const skillFiles = buildMeshSkillFiles("zh", { skillDir });
  assert.ok(skillFiles["mesh-inbox-watch.mjs"]);
  assert.ok(skillFiles["mesh-inbox-send.mjs"]);
  assert.match(skillFiles["SKILL.md"], /claude_inbox/);
  for (const [name, content] of Object.entries(skillFiles)) {
    const outPath = path.join(skillDir, name);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, content, "utf8");
  }

  const watchScript = path.join(skillDir, "mesh-inbox-watch.mjs");
  const meshScript = path.join(skillDir, "mesh.mjs");
  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };

  // Create a fake Claude session jsonl under fakeHome/.claude/projects/demo/
  const sidArmed = "11111111-2222-3333-4444-555555555555";
  const sidIdle = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const projDir = path.join(fakeHome, ".claude", "projects", "demo-proj");
  await mkdir(projDir, { recursive: true });
  await writeFile(
    path.join(projDir, `${sidArmed}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: dir, timestamp: new Date().toISOString(), message: { content: "armed session" } })}\n`,
    "utf8"
  );
  await writeFile(
    path.join(projDir, `${sidIdle}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: dir, timestamp: new Date().toISOString(), message: { content: "idle session" } })}\n`,
    "utf8"
  );

  // 1. Arm real mesh-inbox-watch.mjs --engine claude
  const watcher = spawn(
    process.execPath,
    [watchScript, "--engine", "claude", "--session", sidArmed, "--root", inboxRoot, "--cwd", dir, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let watcherOut = "";
  watcher.stdout.on("data", (d) => { watcherOut += d.toString("utf8"); });
  const watcherDone = new Promise((resolve) => watcher.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher.kill(); } catch {} });

  const armedFile = path.join(inboxRoot, sidArmed, "armed.json");
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher.pid) break;
    } catch {}
    await delay(50);
  }

  const claudeLive = createClaudeAdapter({
    findBin: () => "/fake/claude",
    cuaClient: noCuaClient,
    inboxRoot,
    inboxWaitMs: 5000,
  });
  const probe = claudeLive.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.running, true);
  assert.equal(probe.foregroundPush, true);
  assert.equal(probe.queueSupported, true);
  assert.equal(probe.transport, "claude_inbox");
  assert.deepEqual(probe.armedSessions, [sidArmed]);

  // Verify per-session inboxArmed in AgentHub.listAgents
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub-live"),
    defaultCwd: dir,
    homeDir: fakeHome,
    providers: new Map([["claude", claudeLive]]),
  });
  const listed = await hub.listAgents({ engine: "claude" });
  const armedSession = listed.discoveredSessions.find((s) => s.sessionId === sidArmed);
  const idleSession = listed.discoveredSessions.find((s) => s.sessionId === sidIdle);
  assert.ok(armedSession);
  assert.equal(armedSession.inboxArmed, true);
  assert.equal(armedSession.transport, "claude_inbox");
  assert.equal(armedSession.foregroundPush, true);
  assert.equal(armedSession.queueSupported, true);
  assert.ok(idleSession);
  assert.equal(idleSession.inboxArmed, false);
  assert.equal(idleSession.transport, "claude_cli");
  assert.equal(idleSession.foregroundPush, false);

  // Deliver live message through claude_inbox
  const pushed = await claudeLive.pushMessage({
    targetId: sidArmed,
    message: "wake up claude live",
    title: "Test Ping",
    fromAgent: "tester",
  });
  assert.equal(pushed.delivered, true);
  assert.equal(pushed.transport, "claude_inbox");
  assert.equal(pushed.foregroundVisible, true);
  assert.equal(pushed.queueSupported, true);
  assert.equal(await watcherDone, 0);
  assert.match(watcherOut, /MESH_INBOX_DELIVERY/);
  assert.match(watcherOut, /wake up claude live/);

  // 2. Extreme mesh.mjs direct fallback for claude:<sid>
  const watcher2 = spawn(
    process.execPath,
    [watchScript, "--engine", "claude", "--session", sidArmed, "--root", inboxRoot, "--poll-ms", "60", "--batch-ms", "80"],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  const watcher2Done = new Promise((resolve) => watcher2.once("exit", (code) => resolve(code)));
  t.after(() => { try { watcher2.kill(); } catch {} });
  for (let i = 0; i < 40; i += 1) {
    try {
      if (JSON.parse(await readFile(armedFile, "utf8")).pid === watcher2.pid) break;
    } catch {}
    await delay(50);
  }
  const directEnv = {
    ...process.env,
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    APPDATA: path.join(fakeHome, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
    LOCALMCP_NO_AUTOSTART: "1",
    LOCALMCP_MESH_INBOX_ROOT: path.join(fakeHome, ".local-mcp", "mesh-inbox"),
  };
  delete directEnv.LOCALMCP_URL;
  const directSend = await execFileAsync(
    process.execPath,
    [meshScript, "send", `claude:${sidArmed}`, "hello claude direct", "--from", "test"],
    { env: directEnv, timeout: 15_000, windowsHide: true }
  );
  const directJson = JSON.parse(directSend.stdout);
  assert.equal(directJson.ok, true);
  assert.equal(directJson.transport, "claude_inbox");
  assert.equal(directJson.directFallback, true);
  assert.equal(await watcher2Done, 0);

  // 3. Helper to create cross-platform mock claude CLI binary
  const makeMockBin = async (name, jsBody) => {
    const jsPath = path.join(dir, `${name}.mjs`);
    await writeFile(jsPath, jsBody, "utf8");
    if (process.platform === "win32") {
      const cmdPath = path.join(dir, `${name}.cmd`);
      await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
      return cmdPath;
    }
    const shPath = path.join(dir, `${name}.sh`);
    await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
    await chmod(shPath, 0o755);
    return shPath;
  };

  // 3a. Harmless connectors warning on stderr must NOT abort a valid stream-json run
  const okBin = await makeMockBin(
    "claude-ok",
    [
      "console.error('Warning: claude.ai connectors are disabled because ANTHROPIC_API_KEY takes precedence.');",
      "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-ok-1' }));",
      "console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'claude ok' }] } }));",
      "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude ok' }));",
    ].join("\n")
  );
  const claudeOk = createClaudeAdapter({
    findBin: () => okBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hubOk = createAgentHub({ baseDir: path.join(dir, "hub-ok"), defaultCwd: process.cwd(), providers: new Map([["claude", claudeOk]]) });
  const okRes = await hubOk.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(okRes.task.status, "completed");
  assert.equal(okRes.task.result?.summary, "claude ok");

  // 3b. Real auth error triggers fast-fail
  const unauthBin = await makeMockBin(
    "claude-unauth",
    [
      "console.error('Not logged in · Please run claude login');",
      "setTimeout(() => {}, 1500);",
    ].join("\n")
  );
  const claudeUnauth = createClaudeAdapter({
    findBin: () => unauthBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hubUnauth = createAgentHub({ baseDir: path.join(dir, "hub-unauth"), defaultCwd: process.cwd(), providers: new Map([["claude", claudeUnauth]]) });
  const unauthRes = await hubUnauth.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(unauthRes.task.status, "failed");
  assert.match(unauthRes.task.statusMessage, /claude login/i);

  // 3c. Repeated 429 triggers fast-fail
  const rlBin = await makeMockBin(
    "claude-429",
    [
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 1' } }));",
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 2' } }));",
      "console.log(JSON.stringify({ type: 'error', error: { message: '429 rate_limit_error 3' } }));",
      "setTimeout(() => {}, 1500);",
    ].join("\n")
  );
  const claude429 = createClaudeAdapter({
    findBin: () => rlBin,
    cuaClient: noCuaClient,
    homeDir: fakeHome,
    env: { ANTHROPIC_API_KEY: "sk-test-claude-fixture" },
  });
  const hub429 = createAgentHub({ baseDir: path.join(dir, "hub-429"), defaultCwd: process.cwd(), providers: new Map([["claude", claude429]]) });
  const rlRes = await hub429.dispatchTask({ engine: "claude", prompt: "hi", wait_seconds: 5 });
  assert.equal(rlRes.task.status, "failed");
  assert.match(rlRes.task.statusMessage, /429/);

  await delay(450);
});

test("MCP availability hints (issue + nextStep) cover all issue categories for zcode and claude using isolated fixtures", async t => {
  const { buildMeshSkillFiles } = await import("../src/core/mesh.js");
  const { resolveExecutableWithOrigin } = await import("../src/agents/availability.js");
  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  const onPathDir = path.join(dir, "on-path");
  const offPathDir = path.join(dir, "off-path");
  await mkdir(emptyPathDir, { recursive: true });
  await mkdir(onPathDir, { recursive: true });
  await mkdir(offPathDir, { recursive: true });

  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };
  const baseEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };

  // 1. ZCode: not_installed
  const zHomeEmpty = path.join(dir, "zhome-empty");
  await mkdir(zHomeEmpty, { recursive: true });
  const zNotInstalled = createZCodeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeEmpty,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotInstalled.installed, false);
  assert.equal(zNotInstalled.issue, "not_installed");
  assert.match(zNotInstalled.nextStep, /zcode\.bigmodel\.cn/i);

  // 2. ZCode: not_logged_in (entry.cjs exists, no provider_config.json)
  const zHomeUnauth = path.join(dir, "zhome-unauth");
  const zEntry = path.join(zHomeUnauth, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zEntry), { recursive: true });
  await writeFile(zEntry, "// fake entry\n", "utf8");
  const zNotLoggedIn = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeUnauth,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotLoggedIn.installed, true);
  assert.equal(zNotLoggedIn.executable, zEntry);
  assert.equal(zNotLoggedIn.issue, "not_logged_in");
  assert.match(zNotLoggedIn.nextStep, /login bigmodel/i);
  assert.ok(zNotLoggedIn.nextStep.includes(zEntry));

  // 3. ZCode: not_configured (credentials present, missing defaultModelSelection)
  const zHomeNoModel = path.join(dir, "zhome-nomodel");
  const zEntry2 = path.join(zHomeNoModel, ".zcode", "cli-shim", "entry.cjs");
  const zCfgPath2 = path.join(zHomeNoModel, ".zcode", "cli", "provider_config.json");
  await mkdir(path.dirname(zEntry2), { recursive: true });
  await mkdir(path.dirname(zCfgPath2), { recursive: true });
  await writeFile(zEntry2, "// fake entry\n", "utf8");
  await writeFile(zCfgPath2, JSON.stringify({ providers: { bigmodel: { apiKey: "test-key" } } }), "utf8");
  const zNotConfigured = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeNoModel,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotConfigured.issue, "not_configured");
  assert.match(zNotConfigured.nextStep, /defaultModelSelection/i);

  // 4. ZCode: not_on_path (logged in + configured, entry.cjs exists, zcode not on PATH)
  const zHomeReadyOffPath = path.join(dir, "zhome-offpath");
  const zEntry3 = path.join(zHomeReadyOffPath, ".zcode", "cli-shim", "entry.cjs");
  const zCfgPath3 = path.join(zHomeReadyOffPath, ".zcode", "cli", "provider_config.json");
  await mkdir(path.dirname(zEntry3), { recursive: true });
  await mkdir(path.dirname(zCfgPath3), { recursive: true });
  await writeFile(zEntry3, "// fake entry\n", "utf8");
  await writeFile(
    zCfgPath3,
    JSON.stringify({
      defaultModelSelection: { provider: "bigmodel", model: "glm-4.5" },
      providers: { bigmodel: { apiKey: "test-key" } },
    }),
    "utf8"
  );
  const zNotOnPath = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeReadyOffPath,
    inboxRoot: "",
  }).probe();
  assert.equal(zNotOnPath.issue, "not_on_path");
  assert.match(zNotOnPath.nextStep, /zcode\.cmd/i);
  assert.ok(zNotOnPath.nextStep.includes(zEntry3));

  // 5. ZCode: bare dataDir without binary -> not_installed; desktop app without CLI/window -> needs_desktop_open
  const zHomeNotRunning = path.join(dir, "zhome-notrunning");
  await mkdir(path.join(zHomeNotRunning, ".zcode"), { recursive: true });
  const zBareDataDir = createZCodeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zHomeNotRunning,
    inboxRoot: "",
  }).probe();
  assert.equal(zBareDataDir.installed, false);
  assert.equal(zBareDataDir.available, false);
  assert.equal(zBareDataDir.issue, "not_installed");
  assert.equal(zBareDataDir.activationMode, "not_installed");

  if (process.platform === "win32" || process.platform === "darwin") {
    const zDesktopBin =
      process.platform === "win32"
        ? path.join(baseEnv.LOCALAPPDATA, "Programs", "ZCode", "ZCode.exe")
        : "/Applications/ZCode.app";
    if (process.platform === "win32") {
      await mkdir(path.dirname(zDesktopBin), { recursive: true });
      await writeFile(zDesktopBin, "MZ", "utf8");
      const zNotRunning = createZCodeAdapter({
        cuaClient: noCuaClient,
        env: baseEnv,
        homeDir: zHomeNotRunning,
        inboxRoot: "",
      }).probe();
      assert.equal(zNotRunning.installed, true);
      assert.equal(zNotRunning.desktopInstalled, true);
      assert.equal(zNotRunning.cliInstalled, false);
      assert.equal(zNotRunning.available, false);
      assert.equal(zNotRunning.issue, "not_running");
      assert.equal(zNotRunning.activationMode, "needs_desktop_open");
      assert.match(zNotRunning.nextStep, /手动打开/);
    }
  }

  // 6. Claude: not_installed
  const cHomeEmpty = path.join(dir, "chome-empty");
  await mkdir(cHomeEmpty, { recursive: true });
  const cNotInstalled = createClaudeAdapter({
    findBin: () => "",
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cNotInstalled.installed, false);
  assert.equal(cNotInstalled.issue, "not_installed");
  assert.match(cNotInstalled.nextStep, /@anthropic-ai\/claude-code/i);

  // 7. Claude: not_logged_in
  const binExt = process.platform === "win32" ? ".cmd" : "";
  const claudeOnPathBin = path.join(onPathDir, `claude${binExt}`);
  await writeFile(claudeOnPathBin, "echo ok\n", "utf8");
  const cNotLoggedIn = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, PATH: onPathDir },
    homeDir: cHomeEmpty,
    authStatusFn: () => ({ loggedIn: false }),
  }).probe();
  assert.equal(cNotLoggedIn.installed, true);
  assert.equal(cNotLoggedIn.issue, "not_logged_in");
  assert.match(cNotLoggedIn.nextStep, /claude login/i);

  // 8. Claude: not_on_path (discovered via NPM_CONFIG_PREFIX, logged in via env key)
  const claudeOffPathBin = path.join(offPathDir, `claude${binExt}`);
  await writeFile(claudeOffPathBin, "echo ok\n", "utf8");
  const cNotOnPath = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, NPM_CONFIG_PREFIX: offPathDir, ANTHROPIC_API_KEY: "sk-test-fixture" },
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cNotOnPath.executable, claudeOffPathBin);
  assert.equal(cNotOnPath.issue, "not_on_path");
  assert.ok(cNotOnPath.nextStep.includes(offPathDir));

  // 9. Claude: ready (on PATH + logged in -> issue === null)
  const cReady = createClaudeAdapter({
    cuaClient: noCuaClient,
    env: { ...baseEnv, PATH: onPathDir, ANTHROPIC_API_KEY: "sk-test-fixture" },
    homeDir: cHomeEmpty,
  }).probe();
  assert.equal(cReady.issue, null);
  assert.equal(cReady.nextStep, "");

  // 10. resolveExecutableWithOrigin optional everything-search fallback (mocked)
  if (process.platform === "win32") {
    const evBin = path.join(dir, "ev-tool.exe");
    const evScript = path.join(dir, "fake-search.py");
    await writeFile(evBin, "MZ", "utf8");
    await writeFile(evScript, "# fake", "utf8");
    const evRes = resolveExecutableWithOrigin(["ev-tool"], [], {
      env: { PATH: emptyPathDir, LOCALMCP_EVERYTHING_SEARCH_SCRIPT: evScript },
      home: cHomeEmpty,
      allowEverything: true,
      execSyncFn: () => `${evBin}\n`,
    });
    assert.equal(evRes.path, evBin);
    assert.equal(evRes.onPath, false);
    assert.equal(evRes.source, "everything");
  }

  // 11. MCP tool response surfaces structured issue + nextStep on unavailable engine dispatch
  const stateDir = path.join(dir, "state");
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(stateDir, "tasks"),
    defaultCwd: dir,
    homeDir: cHomeEmpty,
    providers: new Map([
      [
        "claude",
        createClaudeAdapter({
          findBin: () => "",
          cuaClient: noCuaClient,
          env: baseEnv,
          homeDir: cHomeEmpty,
        }),
      ],
    ]),
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: hub,
  });
  const dispatchErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { engine: "claude", prompt: "hello" } } },
    { kind: "secret-key" }
  );
  assert.equal(dispatchErr.isError, true);
  assert.equal(dispatchErr.structuredContent?.issue, "not_installed");
  assert.match(dispatchErr.structuredContent?.nextStep || "", /@anthropic-ai\/claude-code/i);

  // 12. mesh.mjs returns non-zero exit + structured JSON { issue: "not_running", nextStep } when LocalMCP unreachable
  const skillDir = path.join(dir, "skill");
  await mkdir(skillDir, { recursive: true });
  const files = buildMeshSkillFiles("zh", { skillDir });
  for (const [name, content] of Object.entries(files)) {
    const outPath = path.join(skillDir, name);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, content, "utf8");
  }
  const meshEnv = {
    ...process.env,
    USERPROFILE: cHomeEmpty,
    HOME: cHomeEmpty,
    APPDATA: path.join(cHomeEmpty, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(cHomeEmpty, "AppData", "Local"),
    LOCALMCP_NO_AUTOSTART: "1",
  };
  delete meshEnv.LOCALMCP_URL;
  let meshErrObj = null;
  try {
    await execFileAsync(process.execPath, [path.join(skillDir, "mesh.mjs"), "list"], {
      env: meshEnv,
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    assert.notEqual(err.code, 0);
    meshErrObj = JSON.parse(String(err.stderr || "").trim());
  }
  assert.ok(meshErrObj);
  assert.equal(meshErrObj.ok, false);
  assert.equal(meshErrObj.issue, "not_running");
  assert.match(meshErrObj.nextStep, /localmcp|@local-mcp\/cli/i);
});


test("discoverGlobalInstructionFiles deduplicates links, picks latest mtime in auto mode, and appends GUIDE.md", async t => {
  const {
    discoverGlobalInstructionFiles,
    resolveGlobalInstructionSource,
    buildServerInstructions,
  } = await import("../src/core/context-discovery.js");
  const home = await temporary(t);
  const codexDir = path.join(home, ".codex");
  const claudeDir = path.join(home, ".claude");
  const geminiDir = path.join(home, ".gemini");
  await mkdir(codexDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });
  await mkdir(geminiDir, { recursive: true });

  const codexMd = path.join(codexDir, "AGENTS.md");
  const claudeMd = path.join(claudeDir, "CLAUDE.md");
  const geminiMd = path.join(geminiDir, "GEMINI.md");
  const guideMd = path.join(home, "GUIDE.md");

  await writeFile(codexMd, "# Codex Global\nAlways use UTF-8.", "utf8");
  await writeFile(geminiMd, "# Gemini Global\nPrefer concise replies.", "utf8");
  await writeFile(guideMd, "- Extra appended rule from GUIDE", "utf8");

  // Make GEMINI.md newer than AGENTS.md
  const older = new Date(Date.now() - 60_000);
  const newer = new Date(Date.now() + 5_000);
  await utimes(codexMd, older, older);
  await utimes(geminiMd, newer, newer);

  // Symlink CLAUDE.md -> AGENTS.md when OS permits; fallback to distinct file check
  let linked = false;
  try {
    await symlink(codexMd, claudeMd);
    linked = true;
  } catch {}

  const antigravityMd = path.join(geminiDir, "AGENTS.md");
  await writeFile(antigravityMd, "# Antigravity Global\nUse concise Chinese.", "utf8");
  await utimes(antigravityMd, older, older);

  const opencodeDir = path.join(home, ".config", "opencode");
  await mkdir(opencodeDir, { recursive: true });

  const discovered = discoverGlobalInstructionFiles({ homedir: home });
  assert.equal(discovered.files[0].fileName, "GEMINI.md");
  assert.ok(discovered.files.some((f) => f.id === "antigravity" && f.fileName === "AGENTS.md"));
  assert.ok(discovered.missing.some((m) => m.id === "opencode" && m.fileName === "AGENTS.md"));
  if (linked) {
    assert.equal(discovered.files.length, 3);
    const codexItem = discovered.files.find((f) => f.id === "codex");
    assert.ok(codexItem.sharedLabels.includes("Codex"));
    assert.ok(codexItem.sharedLabels.includes("Claude Code"));
  }

  const autoRes = resolveGlobalInstructionSource({ mode: "auto", homedir: home });
  assert.equal(autoRes.activeFile?.fileName, "GEMINI.md");
  assert.match(autoRes.raw, /Prefer concise replies/);

  const fileRes = resolveGlobalInstructionSource({ mode: "file", filePath: codexMd, homedir: home });
  assert.equal(fileRes.activeFile?.fileName, "AGENTS.md");

  const noneRes = resolveGlobalInstructionSource({ mode: "none", homedir: home });
  assert.equal(noneRes.activeFile, null);
  assert.equal(noneRes.raw, "");

  const merged = buildServerInstructions({
    config: {
      state: {
        platform: process.platform,
        serverName: "TestBox",
        version: "0.1.19",
        allowedRoots: [home],
        guideFilePath: guideMd,
        guideSourceMode: "auto",
        guideSourceFile: "",
        homedir: home,
        primarySkillDir: "",
        disabledSkills: [],
        uiLanguage: "zh",
      },
    },
  });
  const globalIdx = merged.indexOf("Prefer concise replies.");
  const appendIdx = merged.indexOf("Extra appended rule from GUIDE");
  assert.ok(globalIdx > 0, "global .md should be injected");
  assert.ok(appendIdx > globalIdx, "GUIDE.md should be appended after global .md");
});

test("cleanCachesAndInjections cleans legacy hot-update junctions safely and protects target node_modules", async t => {
  const hotUpdater = (await import("../desktop/hot-updater.cjs")).default;
  const { RuntimeManager } = (await import("../desktop/runtime-manager.cjs")).default;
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

test("pinnedSkills prioritizes up to 10 skills in discovery and MCP instructions while enforcing cap", async t => {
  const { discoverLocalSkills, buildServerInstructions } = await import("../src/core/context-discovery.js");
  const { RuntimeManager } = (await import("../desktop/runtime-manager.cjs")).default;

  const sandbox = await temporary(t);
  const fakeHome = path.join(sandbox, "home");
  const skillRoot = path.join(fakeHome, ".agents", "skills");
  for (let i = 1; i <= 12; i++) {
    const name = `skill-${String(i).padStart(2, "0")}`;
    const dir = path.join(skillRoot, name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Desc ${i}\n---\n`, "utf8");
  }

  const rmgr = new RuntimeManager(root, {
    dataDir: path.join(sandbox, "data"),
    binDir: path.join(sandbox, "bin"),
  });
  rmgr.saveSettings({ primarySkillDir: skillRoot });

  let lastRes = null;
  for (let i = 12; i >= 3; i--) {
    lastRes = await rmgr.setSkillPinned(`skill-${String(i).padStart(2, "0")}`, true, { homedir: fakeHome });
    assert.equal(Boolean(lastRes.pinLimitReached), false);
  }
  const overCap = await rmgr.setSkillPinned("skill-01", true, { homedir: fakeHome });
  assert.equal(overCap.pinLimitReached, true);
  assert.equal(overCap.maxPinnedSkills, 10);
  assert.equal(rmgr.settings.pinnedSkills.length, 10);

  const discovered = discoverLocalSkills({
    homedir: fakeHome,
    primarySkillDir: skillRoot,
    pinnedSkills: ["skill-12", "skill-11"],
    maxSkillsPreview: 3,
  });
  assert.equal(discovered.skills[0].name, "skill-11");
  assert.equal(discovered.skills[0].pinned, true);
  assert.equal(discovered.skills[1].name, "skill-12");
  assert.equal(discovered.skills[1].pinned, true);
  assert.ok(discovered.activeDirectory.skills.includes("skill-12"));
  assert.ok(discovered.activeDirectory.skills.includes("skill-11"));

  const instructions = buildServerInstructions({
    config: {
      state: {
        platform: process.platform,
        serverName: "PinBox",
        version: "0.1.19",
        allowedRoots: [sandbox],
        guideFilePath: path.join(sandbox, "GUIDE.md"),
        primarySkillDir: skillRoot,
        disabledSkills: [],
        pinnedSkills: ["skill-12"],
        uiLanguage: "zh",
      },
    },
  });
  assert.match(instructions, /skill-12/);
});

test("release E2E gates verify renderer-dist integrity, mainProcessHash split-brain detection, and real wscript detached survival", async t => {
  const hotUpdater = (await import("../desktop/hot-updater.cjs")).default;
  const { verifyRendererDistIntegrity, verifyWindowsDetachedSurvival } = await import("./verify-release-e2e.mjs");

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

test("YAML skill description parser, macOS AppleLanguages auto-locale, and macOS .app relaunch helper", async t => {
  const { extractSkillDescription } = await import("../src/core/context-discovery.js");
  const { parseMacAppleLanguagesOutput } = await import("../src/core/config.js");
  const { detectSystemLocale, resolveRuntimeLocale } = await import("../src/ui/copy.js");
  const { listSkillPacks } = await import("../src/core/skill-packs.js");
  const hotUpdater = (await import("../desktop/hot-updater.cjs")).default;

  // 1. Folded block scalar (`>-`) with CJK + mixed ASCII/CJK line wraps
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: ascendc-operator-code-gen",
        "description: >-",
        "  根据设计文档生成 AscendC 算子完整代码实现并完成框架适配。当设计文档已完成，",
        "  需要生成 op_host/op_kernel 代码、注册到 PyTorch 框架或编译测试时使用。",
        "---",
        "# Body",
      ].join("\n")
    ),
    "根据设计文档生成 AscendC 算子完整代码实现并完成框架适配。当设计文档已完成，需要生成 op_host/op_kernel 代码、注册到 PyTorch 框架或编译测试时使用。"
  );

  // 2. Folded block scalar with ASCII token at line end (`P/R\n  素材分工`)
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: creatoros-premium-suite",
        "description: >-",
        "  覆盖事实证据、P/R",
        "  素材分工与尺寸验收。",
        "---",
      ].join("\n")
    ),
    "覆盖事实证据、P/R 素材分工与尺寸验收。"
  );

  // 3. Plain multi-line YAML scalar (`clawdhub` style) stops before next YAML key
  assert.equal(
    extractSkillDescription(
      [
        "---",
        "name: clawdhub",
        "description: Use the ClawdHub CLI to search, install, update, and publish agent",
        "  skills from clawdhub.com. Use when you need to fetch new skills on the fly.",
        "metadata:",
        "  description: should-not-match-nested-or-next-key",
        "---",
      ].join("\n")
    ),
    "Use the ClawdHub CLI to search, install, update, and publish agent skills from clawdhub.com. Use when you need to fetch new skills on the fly."
  );

  // 4. Escaped double quotes & single-quoted '' escape & ignoring body `description:` when frontmatter lacks it
  assert.equal(
    extractSkillDescription('---\nname: stt\ndescription: "Use for \\"speech to text\\" and \\"语音转文字\\"."\n---\n'),
    'Use for "speech to text" and "语音转文字".'
  );
  assert.equal(
    extractSkillDescription("---\nname: sq\ndescription: 'It''s ready'\n---\n"),
    "It's ready"
  );
  assert.equal(
    extractSkillDescription("---\nname: nodsc\n---\n\ndescription: body-line-must-not-leak\n"),
    ""
  );

  // 5. macOS AppleLanguages parsing & Node 21+ navigator.language immunity
  assert.equal(parseMacAppleLanguagesOutput('(\n    "zh-Hans-SG",\n    "en-SG"\n)\n'), "zh-Hans-SG");
  assert.equal(parseMacAppleLanguagesOutput('(\n    ja-JP\n)\n'), "ja-JP");
  const prevSysLocale = process.env.LOCAL_MCP_SYSTEM_LOCALE;
  try {
    process.env.LOCAL_MCP_SYSTEM_LOCALE = "zh-Hans-SG";
    assert.equal(detectSystemLocale(), "zh-Hans-SG");
    assert.equal(resolveRuntimeLocale("auto"), "zh");
  } finally {
    if (prevSysLocale === undefined) {
      delete process.env.LOCAL_MCP_SYSTEM_LOCALE;
    } else {
      process.env.LOCAL_MCP_SYSTEM_LOCALE = prevSysLocale;
    }
  }

  // 6. listSkillPacks exposes tri-lingual i18n dictionary for instant renderer locale sync
  const fakeHome = await temporary(t);
  const packs = listSkillPacks({ homedir: fakeHome, locale: "en" });
  const cal = packs.find((p) => p.id === "calendar");
  assert.ok(cal);
  assert.equal(cal.title, "Local Calendar & Reminders");
  assert.equal(cal.i18n.zh.title, "本地日程写入与查询");
  assert.ok(cal.i18n.ja.title.length > 0);

  // 7. macOS .app relaunch helper strips hot-override env vars and passes --hot-relaunch --show-window
  const tmpDir = await temporary(t);
  let capturedSpawn = null;
  const rel = hotUpdater.launchMacAppRelaunch({
    currentPid: 42424,
    appBundlePath: "/Applications/LocalMCP.app",
    relaunchArgs: ["--hot-relaunch", "--show-window", "--reconnect-once"],
    env: {
      PATH: "/usr/bin:/bin",
      LOCAL_MCP_HOT_OVERRIDE_ACTIVE: "/tmp/old-hot",
      LOCAL_MCP_BUNDLED_APP_DIR: "/Applications/LocalMCP.app/Contents/Resources/app",
    },
    spawnFn: (cmd, args, opts) => {
      capturedSpawn = { cmd, args, opts };
      return { unref() {} };
    },
    tmpDir,
  });
  assert.ok(capturedSpawn);
  assert.equal(capturedSpawn.cmd, "/bin/sh");
  assert.equal(capturedSpawn.opts.env.LOCAL_MCP_HOT_OVERRIDE_ACTIVE, undefined);
  assert.equal(capturedSpawn.opts.env.LOCAL_MCP_BUNDLED_APP_DIR, undefined);
  assert.equal(capturedSpawn.opts.env.__MCP_REL_PID, "42424");
  assert.equal(capturedSpawn.opts.env.__MCP_REL_RECONNECT, "1");
  assert.equal(capturedSpawn.opts.env.__MCP_REL_SILENT, "0");
  const relScript = await readFile(rel.scriptPath, "utf8");
  assert.ok(relScript.includes('mac_open_app "$__MCP_REL_APP"'));
  assert.ok(relScript.includes('/usr/bin/open -a "$APP_TGT" --args --hot-relaunch --show-window --reconnect-once'));
  assert.ok(relScript.includes('/usr/bin/open -n -a "$APP_TGT" --args --hot-relaunch --show-window --reconnect-once'));
});

test("macOS safe probe: candidate paths avoid Contents/MacOS and probe() executes zero third-party binaries", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  await mkdir(home, { recursive: true });

  // 1. Darwin bundled candidate lists never expose GUI Contents/MacOS entries.
  const darwinCodex = findBundledCodexCandidates({ platform: "darwin", home, env: {} });
  assert.ok(darwinCodex.includes("/Applications/Codex.app/Contents/Resources/codex"));
  assert.ok(!darwinCodex.some((p) => /Contents\/MacOS/i.test(p)));
  for (const list of [
    findBundledClaudeCandidates({ platform: "darwin", home, env: {} }),
    findBundledZCodeCandidates({ platform: "darwin", home, env: {} }),
    findBundledDshCandidates({ platform: "darwin", home, env: {} }),
  ]) {
    assert.ok(!list.some((p) => /Contents\/MacOS/i.test(p)));
  }

  // 2. Codex probe() never executes detectQueueSupport/probeQueue; only lazy-probes on pushMessage().
  let probeQueueCalls = 0;
  let spawnedCodex = 0;
  const codex = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    homeDir: home,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => {
      probeQueueCalls += 1;
      return false;
    },
    spawnCli: () => {
      spawnedCodex += 1;
      return { pid: process.pid };
    },
    checkQuarantine: () => ({ quarantined: false }),
  });

  const initialProbe = codex.probe();
  assert.equal(probeQueueCalls, 0);
  assert.equal(initialProbe.available, true);
  assert.equal(initialProbe.queueSupported, true);
  assert.equal(initialProbe.foregroundPush, true);
  assert.equal(initialProbe.transport, "codex_queue");

  const pushed = await codex.pushMessage({ targetId: "019c0000-1111-2222-3333-444455556666", message: "ping" });
  assert.equal(probeQueueCalls, 1);
  assert.equal(spawnedCodex, 1);
  assert.equal(pushed.transport, "codex_exec_resume");

  const cachedProbe = codex.probe();
  assert.equal(probeQueueCalls, 1);
  assert.equal(cachedProbe.queueSupported, false);
  assert.equal(cachedProbe.transport, "codex_exec_resume");

  // 3. Claude probe() skips live `claude auth status` execution even without findBinOverride.
  const claudeProbeDir = path.join(dir, "claude-probe-bin");
  await mkdir(claudeProbeDir, { recursive: true });
  const markerFile = path.join(dir, "claude-executed.marker");
  const fakeClaudeScript = path.join(claudeProbeDir, "claude.js");
  await writeFile(
    fakeClaudeScript,
    `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran"); console.log(JSON.stringify({ loggedIn: true }));\n`,
    "utf8"
  );
  if (process.platform === "win32") {
    await writeFile(
      path.join(claudeProbeDir, "claude.cmd"),
      `@echo off\r\n"${process.execPath}" "${fakeClaudeScript}" %*\r\n`,
      "utf8"
    );
  } else {
    const shBin = path.join(claudeProbeDir, "claude");
    await writeFile(shBin, `#!/bin/sh\n"${process.execPath}" "${fakeClaudeScript}" "$@"\n`, "utf8");
    await chmod(shBin, 0o755);
  }
  const claude = createClaudeAdapter({
    env: { PATH: claudeProbeDir },
    homeDir: home,
  });
  const claudeProbe = claude.probe();
  assert.equal(claudeProbe.installed, true);
  await assert.rejects(() => stat(markerFile));
});

test("macOS quarantine helper and multi-engine dispatch/pushMessage gracefully degrade to CUA or surface structured remediation", async t => {
  const dir = await temporary(t);

  // 1. Generic helpers: extractMacAppBundlePath, inspectMacAppQuarantine, createMacQuarantineError
  assert.equal(extractMacAppBundlePath("/Applications/Codex.app/Contents/Resources/codex"), "/Applications/Codex.app");
  assert.equal(
    extractMacAppBundlePath("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
    "/Applications/DeepSeek Harness.app"
  );
  assert.equal(extractMacAppBundlePath("/opt/homebrew/bin/codex"), "");

  let xattrCalls = [];
  assert.deepEqual(
    inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
      platform: "win32",
      execFileSyncFn: () => {
        xattrCalls.push("called");
        return "0181;test";
      },
    }),
    { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" }
  );
  assert.deepEqual(
    inspectMacAppQuarantine("/opt/homebrew/bin/codex", {
      platform: "darwin",
      execFileSyncFn: () => {
        xattrCalls.push("called");
        return "0181;test";
      },
    }),
    { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" }
  );
  assert.equal(xattrCalls.length, 0);

  const rootQuarantined = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: (cmd, args) => {
      xattrCalls.push({ cmd, args });
      if (args[2] === "/Applications/Codex.app") return "0181;65f00000;Chrome;uuid\n";
      throw new Error("No such xattr");
    },
  });
  assert.equal(rootQuarantined.quarantined, true);
  assert.equal(rootQuarantined.appBundlePath, "/Applications/Codex.app");
  assert.equal(rootQuarantined.matchedPath, "/Applications/Codex.app");
  assert.equal(xattrCalls[0].cmd, "/usr/bin/xattr");
  assert.deepEqual(xattrCalls[0].args, ["-p", "com.apple.quarantine", "/Applications/Codex.app"]);

  const binQuarantined = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: (_cmd, args) => {
      if (args[2] === "/Applications/Codex.app/Contents/Resources/codex") return "0181;65f00000;Safari;uuid\n";
      throw new Error("No such xattr");
    },
  });
  assert.equal(binQuarantined.quarantined, true);
  assert.equal(binQuarantined.matchedPath, "/Applications/Codex.app/Contents/Resources/codex");

  const cleanBundle = inspectMacAppQuarantine("/Applications/Codex.app/Contents/Resources/codex", {
    platform: "darwin",
    execFileSyncFn: () => {
      throw new Error("No such xattr: com.apple.quarantine");
    },
  });
  assert.equal(cleanBundle.quarantined, false);

  const codexErr = createMacQuarantineError({
    engine: "codex",
    bin: "/Applications/Codex.app/Contents/Resources/codex",
  });
  assert.equal(codexErr.engine, "codex");
  assert.equal(codexErr.issue, "quarantined");
  assert.match(codexErr.nextStep, /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/);
  assert.match(codexErr.nextStep, /npm i -g @openai\/codex/);

  // 2. Codex pushMessage() with open Codex desktop window gracefully falls back to CUA without executing bin.
  let codexBinExecutions = 0;
  let cuaTyped = "";
  const openCodexCua = {
    async callTool(name, args) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 301, pid: 5001, app_name: "Codex", title: "Codex", bounds: { x: 0, y: 0, width: 1100, height: 760 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ui_tree_revision: 3,
            elements: [
              { element_token: "c1:1", role: "TextArea", name: "Ask Codex anything", frame: { x: 100, y: 650, width: 600, height: 60 } },
            ],
          },
        };
      }
      if (name === "type_text") cuaTyped = args.text;
      return { structuredContent: { ok: true } };
    },
  };
  const codexOpenWin = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    probeQueue: () => {
      codexBinExecutions += 1;
      return true;
    },
    execCli: async () => {
      codexBinExecutions += 1;
      return { stdout: "", stderr: "" };
    },
    spawnCli: () => {
      codexBinExecutions += 1;
      return { pid: process.pid };
    },
    cuaClient: openCodexCua,
    checkQuarantine: (bin) => ({
      quarantined: true,
      appBundlePath: extractMacAppBundlePath(bin),
    }),
  });
  const cuaFallbackRes = await codexOpenWin.pushMessage({
    targetId: "019c0000-1111-2222-3333-444455556666",
    message: "continue via cua",
  });
  assert.equal(cuaFallbackRes.transport, "cua_ui");
  assert.equal(cuaFallbackRes.foregroundVisible, true);
  assert.equal(cuaTyped, "continue via cua");
  assert.equal(codexBinExecutions, 0);

  // 3. Codex dispatch() and closed-window pushMessage() block execution and surface structured remediation via MCP tools.
  const closedCua = {
    async callTool(name) {
      if (name === "list_windows") return { structuredContent: { windows: [] } };
      return { structuredContent: { ok: true } };
    },
  };
  const quarantineChecker = (bin) => ({
    quarantined: true,
    appBundlePath: extractMacAppBundlePath(bin),
  });
  const codexClosed = createCodexAdapter({
    findBin: () => "/Applications/Codex.app/Contents/Resources/codex",
    homeDir: dir,
    env: { OPENAI_API_KEY: "sk-test-codex-fixture" },
    probeQueue: () => {
      codexBinExecutions += 1;
      return true;
    },
    execCli: async () => {
      codexBinExecutions += 1;
      return { stdout: "", stderr: "" };
    },
    spawnCli: () => {
      codexBinExecutions += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });

  await assert.rejects(
    () => codexClosed.pushMessage({ targetId: "019c0000-1111-2222-3333-444455556666", message: "blocked" }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "codex" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/.test(err.nextStep) &&
      /npm i -g @openai\/codex/.test(err.nextStep)
  );
  await assert.rejects(
    () => codexClosed.dispatch({ prompt: "run headless", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "codex" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/.test(err.nextStep)
  );
  assert.equal(codexBinExecutions, 0);

  // 4. Multi-engine coverage: DSH (with space in .app path + CUA fallback), Claude, OpenCode
  let otherExecCount = 0;
  const dshOpenWin = createDshAdapter({
    findBin: () => "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    probeServer: async () => null,
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: {
      async callTool(name) {
        if (name === "list_windows") {
          return {
            structuredContent: {
              windows: [
                { window_id: 302, pid: 5002, app_name: "DeepSeek Harness", title: "DeepSeek Harness", bounds: { x: 0, y: 0, width: 1100, height: 760 }, is_on_screen: true, minimized: false, z_index: 5 },
              ],
            },
          };
        }
        if (name === "get_window_state") {
          return {
            structuredContent: {
              ui_tree_revision: 1,
              elements: [{ element_token: "d1:1", role: "TextArea", name: "Prompt", frame: { x: 100, y: 650, width: 500, height: 60 } }],
            },
          };
        }
        return { structuredContent: { ok: true } };
      },
    },
    checkQuarantine: quarantineChecker,
  });
  const dshCua = await dshOpenWin.pushMessage({ targetId: "sess-dsh-1", message: "hello dsh" });
  assert.equal(dshCua.transport, "cua_ui");

  const dshClosed = createDshAdapter({
    findBin: () => "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
    probeServer: async () => null,
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });
  const claudeClosed = createClaudeAdapter({
    findBin: () => "/Applications/Claude.app/Contents/Resources/claude",
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    homeDir: dir,
    env: { ANTHROPIC_API_KEY: "sk-test" },
    checkQuarantine: quarantineChecker,
  });
  const opencodeClosed = createOpenCodeAdapter({
    findBin: () => "/Applications/OpenCode.app/Contents/Resources/bin/opencode",
    probeServer: async () => "",
    spawnCli: () => {
      otherExecCount += 1;
      return { pid: process.pid };
    },
    cuaClient: closedCua,
    checkQuarantine: quarantineChecker,
  });

  await assert.rejects(
    () => dshClosed.dispatch({ prompt: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "dsh" &&
      err.nextStep.includes('xattr -r -d com.apple.quarantine "/Applications/DeepSeek Harness.app"')
  );
  await assert.rejects(
    () => claudeClosed.dispatch({ prompt: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "claude" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/Claude\.app/.test(err.nextStep) &&
      /npm i -g @anthropic-ai\/claude-code/.test(err.nextStep)
  );
  await assert.rejects(
    () => opencodeClosed.pushMessage({ targetId: "ses_1", message: "hi", cwd: dir }),
    (err) =>
      err.issue === "quarantined" &&
      err.engine === "opencode" &&
      /xattr -r -d com\.apple\.quarantine \/Applications\/OpenCode\.app/.test(err.nextStep) &&
      /npm i -g opencode-ai/.test(err.nextStep)
  );
  assert.equal(otherExecCount, 0);

  // 5. MCP tool response and hub.dispatchTask(target: "codex:sid") preserve structured quarantine error.
  const stateDir = path.join(dir, "state");
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(stateDir, "tasks"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([["codex", codexClosed]]),
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: hub,
  });

  const dispatchToolErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { engine: "codex", prompt: "hello" } } },
    { kind: "secret-key" }
  );
  assert.equal(dispatchToolErr.isError, true);
  assert.equal(dispatchToolErr.structuredContent?.issue, "quarantined");
  assert.equal(dispatchToolErr.structuredContent?.engine, "codex");
  assert.match(dispatchToolErr.structuredContent?.nextStep || "", /xattr -r -d com\.apple\.quarantine \/Applications\/Codex\.app/);

  const sessionPushErr = await registry.callTool(
    { params: { name: "agent_dispatch", arguments: { target: "codex:019c0000-1111-2222-3333-444455556666", prompt: "follow-up" } } },
    { kind: "secret-key" }
  );
  assert.equal(sessionPushErr.isError, true);
  assert.equal(sessionPushErr.structuredContent?.issue, "quarantined");
  assert.equal(sessionPushErr.structuredContent?.engine, "codex");
  assert.match(sessionPushErr.structuredContent?.nextStep || "", /npm i -g @openai\/codex/);
});

test("onboarding, copy-security ack, and tray-lightweight flags persist, hot-sync, reset, and cover zh/en/ja copy", async (t) => {
  const { getUiCopy } = await import("../src/ui/copy.js");
  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.desktop?.quickGuide?.title);
    assert.ok(copy.desktop?.quickGuide?.doneBtn);
    for (const stepId of ["connect", "domain", "context"]) {
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.title);
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.desc);
      assert.equal(Array.isArray(copy.desktop.quickGuide.steps?.[stepId]?.keywords), true);
      assert.equal(copy.desktop.quickGuide.steps[stepId].keywords.length, 4);
      assert.ok(copy.desktop.quickGuide.steps?.[stepId]?.actionLabel);
    }
    assert.ok(copy.desktop?.copySecurity?.title);
    assert.ok(copy.desktop?.copySecurity?.confirmBtn);
    assert.ok(copy.desktop?.copySecurity?.descTemp);
    assert.ok(copy.desktop?.copySecurity?.descFixed);
    assert.ok(copy.desktop?.trayLightweightNotice?.title);
    assert.ok(copy.desktop?.trayLightweightNotice?.body);
  }

  const dataDir = await realpath(await temporary(t));
  const manager = new RuntimeManager(root, { dataDir });

  const initSnap = manager.getSnapshot();
  assert.equal(initSnap.arch, process.arch);
  assert.equal(initSnap.settings.onboardingDismissed, false);
  assert.equal(initSnap.settings.copySecurityAcked, false);
  assert.equal(initSnap.settings.trayLightweightNotified, false);

  manager.saveSettings({
    onboardingDismissed: true,
    copySecurityAcked: true,
  });
  const afterAck = manager.getSnapshot();
  assert.equal(afterAck.settings.onboardingDismissed, true);
  assert.equal(afterAck.settings.copySecurityAcked, true);
  assert.equal(afterAck.settings.trayLightweightNotified, false);

  // External disk write hot-syncs cleanly
  const settingsFile = path.join(dataDir, ".mcp-artifacts", "desktop-settings.json");
  const diskJson = JSON.parse(await readFile(settingsFile, "utf8"));
  diskJson.trayLightweightNotified = true;
  diskJson.copySecurityAcked = false;
  await utimes(settingsFile, new Date(), new Date(Date.now() + 2500));
  await writeFile(settingsFile, JSON.stringify(diskJson, null, 2));
  await utimes(settingsFile, new Date(), new Date(Date.now() + 3000));
  manager.syncSettingsFromDiskIfChanged({ emit: false });
  const afterDisk = manager.getSnapshot();
  assert.equal(afterDisk.settings.trayLightweightNotified, true);
  assert.equal(afterDisk.settings.copySecurityAcked, false);

  // Factory reset clears all one-time acknowledgements back to false
  const afterReset = await manager.factoryReset({ clearGuide: false, homedir: dataDir });
  assert.equal(afterReset.settings.onboardingDismissed, false);
  assert.equal(afterReset.settings.copySecurityAcked, false);
  assert.equal(afterReset.settings.trayLightweightNotified, false);
});

test("rotating secret key immediately revokes old secret, OAuth tokens/codes, UI cookies/SSE streams, and expose_port tunnels even with rotateKeyEachSession enabled", async (t) => {
  const dir = await realpath(await temporary(t));
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.connectionMode = "tunnel";
  manager.settings.rotateKeyEachSession = true;
  manager.settings.allowedRoots = [dir];
  manager.settings.permissions.ALLOW_OPEN = true;

  const oldSecret = "initial-secret-key-123456";
  manager.settings.persistedSecretKey = oldSecret;
  manager.sessionSecret = oldSecret;
  const port = await manager.pickFreePort();
  const origin = `http://127.0.0.1:${port}`;
  manager.sessionPort = port;
  manager.publicOrigin = origin;
  manager.activeProvider = "cloudflare_auth";
  manager.writeSessionEnvFile(port, oldSecret, {
    tunnelMode: "cloudflare_auth",
    publicMcpUrl: `${origin}/mcp`,
  });

  const upstreamServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("upstream-alive");
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamAddr = upstreamServer.address();
  const upstreamPort = typeof upstreamAddr === "object" && upstreamAddr ? upstreamAddr.port : 0;

  let sseReq = null;
  try {
    await manager.spawnBackend(manager.generation, port);
  manager.phase = "connected";
  await manager.notifyBackendReload(port, oldSecret);

  const remoteHeaders = { "x-forwarded-for": "203.0.113.42" };
  const mcpRpc = async (authHeaders, method, params = {}) =>
    fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        ...remoteHeaders,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...authHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  // 0. Remote callers via tunnel cannot hit /__local_admin/reload
  const remoteAdminAttempt = await fetch(`${origin}/__local_admin/reload`, {
    method: "POST",
    headers: { ...remoteHeaders, "x-secret-key": oldSecret },
  });
  assert.equal(remoteAdminAttempt.status, 404);

  // 1. Old secret-key works for MCP RPC and opens an expose_port tunnel
  const initRpcRes = await mcpRpc({ "x-secret-key": oldSecret }, "tools/list");
  assert.equal(initRpcRes.status, 200);

  const exposeOpenRes = await mcpRpc({ "x-secret-key": oldSecret }, "tools/call", {
    name: "expose_port",
    arguments: { action: "open", port: upstreamPort, label: "revoke-test" },
  });
  assert.equal(exposeOpenRes.status, 200);
  const exposeOpenJson = await exposeOpenRes.json();
  const exposeToken = exposeOpenJson?.result?.structuredContent?.token;
  assert.ok(exposeToken, "expose_port should return a tunnel token");

  const previewBefore = await fetch(`${origin}/p/${exposeToken}/hello`, { headers: remoteHeaders });
  assert.equal(previewBefore.status, 200);
  assert.equal(await previewBefore.text(), "upstream-alive");

  // 2. Complete OAuth 2.1 PKCE grant + mint a second pending authorization code
  const regRes = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { ...remoteHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "RevokeAuditClient",
      redirect_uris: ["https://client.example.com/callback"],
    }),
  });
  assert.equal(regRes.status, 201);
  const { client_id: clientId } = await regRes.json();

  const verifier = "v".repeat(52);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const issueAuthCode = async () => {
    const authRes = await fetch(`${origin}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { ...remoteHeaders, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: "https://client.example.com/callback",
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "local.read local.control",
        approve: "1",
        pin: oldSecret,
      }).toString(),
    });
    assert.equal(authRes.status, 302);
    const loc = new URL(authRes.headers.get("location"));
    return loc.searchParams.get("code");
  };

  const code1 = await issueAuthCode();
  const pendingCode = await issueAuthCode();
  assert.ok(code1 && pendingCode);

  const tokenRes = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { ...remoteHeaders, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: "https://client.example.com/callback",
      code: code1,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token: oldAccessToken, refresh_token: oldRefreshToken } = await tokenRes.json();
  assert.ok(oldAccessToken && oldRefreshToken);

  const oauthRpcBefore = await mcpRpc({ authorization: `Bearer ${oldAccessToken}` }, "tools/list");
  assert.equal(oauthRpcBefore.status, 200);

  // 3. Login to Web UI (/api/ui/login) and open live SSE stream (/api/ui/stream)
  const uiLoginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      ...remoteHeaders,
      origin,
      host: `127.0.0.1:${port}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ key: oldSecret }),
  });
  assert.equal(uiLoginRes.status, 200);
  const setCookie = uiLoginRes.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";")[0];
  assert.ok(cookiePair.startsWith("lmcp_ui_sess="));

  let sseConnectedResolve;
  const sseConnectedPromise = new Promise((r) => {
    sseConnectedResolve = r;
  });
  const sseClosedPromise = new Promise((resolve, reject) => {
    sseReq = httpGet(
      `${origin}/api/ui/stream`,
      { headers: { ...remoteHeaders, cookie: cookiePair } },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          chunks += chunk;
          if (chunks.includes('"type":"connected"')) {
            sseConnectedResolve();
          }
        });
        res.on("end", () => resolve(chunks));
        res.on("error", reject);
      }
    );
    sseReq.on("error", reject);
  });
  await sseConnectedPromise;

  // 4. Immediately rotate secret key while rotateKeyEachSession=true (0ms sleep after requests)
  manager.saveSettings({ randomizeSecretKey: true });
  await manager.waitForPendingReload();

  const newSecret = manager.sessionSecret;
  assert.notEqual(newSecret, oldSecret);
  assert.ok(manager.getConnectorUrl().includes(`secret-key=${newSecret}`));

  // 5. Assert ZERO-LATENCY full-chain revocation
  // (a) Old secret-key rejected immediately
  const oldSecretAfter = await mcpRpc({ "x-secret-key": oldSecret }, "tools/list");
  assert.equal(oldSecretAfter.status, 401);

  // (b) Old OAuth access_token, refresh_token, and pending authorization_code rejected immediately
  const oldOauthAfter = await mcpRpc({ authorization: `Bearer ${oldAccessToken}` }, "tools/list");
  assert.equal(oldOauthAfter.status, 401);

  const oldRefreshAfter = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { ...remoteHeaders, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: oldRefreshToken,
    }).toString(),
  });
  assert.equal(oldRefreshAfter.status, 400);

  const pendingCodeAfter = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { ...remoteHeaders, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: "https://client.example.com/callback",
      code: pendingCode,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(pendingCodeAfter.status, 400);

  // (c) Old Web UI Cookie rejected AND open /api/ui/stream SSE socket closed immediately
  const uiBootstrapAfter = await fetch(`${origin}/api/ui/bootstrap`, {
    headers: { ...remoteHeaders, cookie: cookiePair },
  });
  assert.equal(uiBootstrapAfter.status, 401);

  const sseTranscript = await Promise.race([
    sseClosedPromise,
    delay(2000).then(() => {
      throw new Error("Expected /api/ui/stream SSE connection to close immediately on secret rotation");
    }),
  ]);
  assert.ok(sseTranscript.includes('"type":"auth_revoked"'));

  // (d) Old expose_port preview URL revoked immediately
  const previewAfter = await fetch(`${origin}/p/${exposeToken}/hello`, { headers: remoteHeaders });
  assert.equal(previewAfter.status, 404);

  // (e) New secret-key works immediately
  const newSecretAfter = await mcpRpc({ "x-secret-key": newSecret }, "tools/list");
  assert.equal(newSecretAfter.status, 200);
  } finally {
    try { sseReq?.destroy(); } catch {}
    try { upstreamServer.closeAllConnections?.(); } catch {}
    await new Promise((r) => upstreamServer.close(r));
    manager.stopBackendSse();
    await manager.dispose();
  }
});

test("renderer CSP locks script-src to self and commitSingleSnapshotOnAssets excludes stray files outside allowlisted asset directories", async (t) => {
  const indexHtml = await readFile(path.join(root, "desktop", "renderer-dist", "index.html"), "utf8");
  assert.match(indexHtml, /http-equiv="Content-Security-Policy"/);
  assert.match(indexHtml, /script-src 'self'/);
  assert.match(indexHtml, /object-src 'none'/);
  assert.match(indexHtml, /base-uri 'self'/);

  const mainCjsSource = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainCjsSource, /function isSafeExternalUrl\(/);
  assert.match(mainCjsSource, /parsed\.username \|\| parsed\.password/);

  const { commitSingleSnapshotOnAssets } = await import("./update-wechat-group-qr.mjs");
  const repoDir = await realpath(await temporary(t));
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);

  await mkdir(path.join(repoDir, "community"), { recursive: true });
  await mkdir(path.join(repoDir, "tutorials"), { recursive: true });
  await writeFile(path.join(repoDir, "community", "wechat-group-meta.json"), '{"ok":true}\n');
  await writeFile(path.join(repoDir, "tutorials", "manifest.json"), '{"rev":"1"}\n');
  await writeFile(path.join(repoDir, "stray-secret.env"), "SECRET=do-not-commit\n");
  execFileSync("git", ["-C", repoDir, "add", "stray-secret.env"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "seed with tracked stray file"]);

  commitSingleSnapshotOnAssets(repoDir, "chore(assets): allowlist snapshot", false);
  const trackedFiles = execFileSync("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", "assets"], {
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(trackedFiles, ["community/wechat-group-meta.json", "tutorials/manifest.json"]);
  const commitCount = execFileSync("git", ["-C", repoDir, "rev-list", "--count", "assets"], {
    encoding: "utf8",
  }).trim();
  assert.equal(commitCount, "1");
});

test("healWindowsInstalledShortcuts cleans dead Program Files public links, repairs empty AppsFolder user shortcuts, and preserves intentional desktop deletion", async (t) => {
  const dir = await temporary(t);
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const hu = req("../desktop/hot-updater.cjs");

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

test("Issue #6: cloudflare_auth verification failure, registration timeout, stale exit race, and pre-spawn config reaper leave zero orphan processes", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const fakeTunnelId = "11111111-2222-4333-8444-555555555555";
  await writeFile(path.join(cfDir, "cert.pem"), "FAKE-CERT\n", "utf8");
  await writeFile(path.join(cfDir, `${fakeTunnelId}.json`), '{"TunnelID":"11111111-2222-4333-8444-555555555555"}\n', "utf8");

  const pidFile = path.join(dir, "fake-cf.pid");
  const preloadPath = path.join(dir, "fake-cf-preload.cjs");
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
      '    if (args[1] === "list") {',
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (args[1] === "route") {',
      "      process.exit(0);",
      "    }",
      '    if (args.includes("run")) {',
      '      if (args[args.indexOf("--protocol") + 1] !== "auto") {',
      '        process.stderr.write("TLS handshake with edge error: EOF (HTTP/2 blocked)\\n");',
      '        process.exit(1);',
      '      }',
      "      if (process.env.__FAKE_CF_PID_FILE) {",
      '        fs.writeFileSync(process.env.__FAKE_CF_PID_FILE, String(process.pid), "utf8");',
      "      }",
      '      if (process.env.__FAKE_CF_MODE !== "hang") {',
      '        process.stderr.write("2026-12-09T10:00:00Z INF Registered tunnel connection connIndex=0\\n");',
      "      }",
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const isPidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const waitForPidDead = async (pid, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await delay(60);
    }
    return !isPidAlive(pid);
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevPidFile = process.env.__FAKE_CF_PID_FILE;
  const prevMode = process.env.__FAKE_CF_MODE;

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.cfConfigDir = cfDir;
  manager.hasCloudflareCert = () => true;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.settings.tunnelProvider = "cloudflare_auth";
  manager.settings.cfAuthHostname = "mcp-test.example.com";
  manager.settings.cfAuthTunnelName = "mcp-local-control";

  const extraChildren = [];
  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = fakeTunnelId;
    process.env.__FAKE_CF_PID_FILE = pidFile;

    // (1) Non-auto connectAndVerifyTunnel("cloudflare_auth", ...) kills spawned cloudflared on verifyPublicEndpoint failure
    process.env.__FAKE_CF_MODE = "register";
    await rm(pidFile, { force: true });
    manager.verifyPublicEndpoint = async () => {
      throw new Error("502 Bad Gateway from edge POP");
    };
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14078, "test-secret"),
      /502 Bad Gateway/
    );
    const tunnelConfig = await readFile(path.join(manager.artifactDir, "cf-auth-session.yml"), "utf8");
    assert.match(tunnelConfig, /^protocol: auto\r?$/m);
    const failedVerifyPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    assert.ok(Number.isFinite(failedVerifyPid) && failedVerifyPid > 0);
    assert.equal(await waitForPidDead(failedVerifyPid), true, "Orphan cloudflared must be killed when verifyPublicEndpoint fails");
    assert.equal(manager.tunnelChild, null);
    assert.equal(manager.trackedTunnelChildren.size, 0);

    // (2) Registration timeout kills hung cloudflared child instead of leaking it in background
    process.env.__FAKE_CF_MODE = "hang";
    manager.cfAuthRegisterTimeoutMs = 250;
    await rm(pidFile, { force: true });
    await assert.rejects(
      () => manager.spawnCloudflareAuthTunnel(manager.generation, 14079),
      /注册超时/
    );
    const hungPid = Number.parseInt(await readFile(pidFile, "utf8"), 10);
    assert.ok(Number.isFinite(hungPid) && hungPid > 0);
    assert.equal(await waitForPidDead(hungPid), true, "Hung cloudflared must be killed on registration timeout");
    assert.equal(manager.tunnelChild, null);
    assert.equal(manager.trackedTunnelChildren.size, 0);

    // (3) Late exit of superseded child1 does not null out newer child2 or schedule spurious reconnect
    process.env.NODE_OPTIONS = prevNodeOptions || "";
    if (!prevNodeOptions) delete process.env.NODE_OPTIONS;

    const sleeperScript = "setInterval(() => {}, 1000);";
    const child1 = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    const child2 = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    extraChildren.push(child1, child2);

    let reconnectScheduled = 0;
    const origSchedule = manager.scheduleTunnelReconnect.bind(manager);
    manager.scheduleTunnelReconnect = (...args) => {
      reconnectScheduled += 1;
      return origSchedule(...args);
    };

    const gen = manager.generation;
    manager._registerTunnelChild(child1);
    child1.once("exit", () => {
      const wasCurrent = manager.tunnelChild === child1;
      manager.trackedTunnelChildren?.delete(child1);
      if (wasCurrent) manager.tunnelChild = null;
      if (manager.generation !== gen) return;
      if (wasCurrent && manager.phase === "connected") {
        manager.scheduleTunnelReconnect(gen, "cloudflare_auth", "stale exit");
      }
    });

    manager._registerTunnelChild(child2);
    manager.phase = "connected";
    assert.equal(manager.tunnelChild, child2);

    const child1Exit = once(child1, "exit");
    child1.kill();
    await child1Exit;
    await delay(100);

    assert.equal(manager.tunnelChild, child2, "Late exit of old child must not clear active tunnelChild");
    assert.equal(reconnectScheduled, 0, "Late exit of old child must not trigger auto-reconnect");
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(child2.pid), true);

    // (4) Pre-spawn OS-level reaper terminates untracked orphan holding cf-auth-session.yml without touching unrelated process
    const targetCfg = path.join(manager.artifactDir, "cf-auth-session.yml");
    const otherCfg = path.join(manager.artifactDir, "unrelated-other.yml");
    await writeFile(targetCfg, "tunnel: test\n", "utf8");
    await writeFile(otherCfg, "tunnel: other\n", "utf8");

    const orphanProc = spawn(process.execPath, ["-e", sleeperScript, "--", "--config", targetCfg], {
      stdio: "ignore",
      windowsHide: true,
    });
    const unrelatedProc = spawn(process.execPath, ["-e", sleeperScript, "--", "--config", otherCfg], {
      stdio: "ignore",
      windowsHide: true,
    });
    extraChildren.push(orphanProc, unrelatedProc);
    await delay(250);
    assert.equal(isPidAlive(orphanProc.pid), true);
    assert.equal(isPidAlive(unrelatedProc.pid), true);

    const reapedCount = await manager.reapStaleConfigProcesses(targetCfg);
    assert.ok(reapedCount >= 1, `Expected reapStaleConfigProcesses to reap at least 1 orphan, got ${reapedCount}`);
    assert.equal(await waitForPidDead(orphanProc.pid), true, "Untracked cf-auth-session.yml orphan must be terminated");
    assert.equal(isPidAlive(unrelatedProc.pid), true, "Unrelated process with different config must remain alive");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevPidFile === undefined) delete process.env.__FAKE_CF_PID_FILE;
    else process.env.__FAKE_CF_PID_FILE = prevPidFile;
    if (prevMode === undefined) delete process.env.__FAKE_CF_MODE;
    else process.env.__FAKE_CF_MODE = prevMode;

    for (const c of extraChildren) {
      try {
        if (c?.pid && isPidAlive(c.pid)) c.kill("SIGKILL");
      } catch {}
    }
    await manager.dispose();
  }
});

test("PR #8 review: Cloudflare auto protocol falls back once to http2 on pre-registration QUIC/timeout stalls without affecting 429 or post-registration 502", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const fakeTunnelId = "22222222-3333-4444-8555-666666666666";
  await writeFile(path.join(cfDir, "cert.pem"), "-----BEGIN ARGO TUNNEL TOKEN-----\ntest\n-----END ARGO TUNNEL TOKEN-----\n", "utf8");
  await writeFile(path.join(cfDir, `${fakeTunnelId}.json`), `{"TunnelID":"${fakeTunnelId}"}\n`, "utf8");

  const pidLogPath = path.join(dir, "cf-pids.jsonl");
  const preloadPath = path.join(dir, "fake-cf-quic-preload.cjs");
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
      '    if (args[1] === "list") {',
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (args[1] === "route") process.exit(0);',
      '    const protoIdx = args.indexOf("--protocol");',
      '    const proto = protoIdx >= 0 ? args[protoIdx + 1] : "";',
      '    if (process.env.__FAKE_CF_PID_LOG) {',
      '      fs.appendFileSync(process.env.__FAKE_CF_PID_LOG, JSON.stringify({ pid: process.pid, proto, mode: process.env.__FAKE_CF_QUIC_MODE }) + "\\n", "utf8");',
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "auth_quic_hang") {',
      '      if (proto === "auto") {',
      '        process.stderr.write("2026-12-10T10:00:00Z ERR Failed to dial a quic connection error=\\"timeout: handshake did not complete in time\\"\\n");',
      "        setInterval(() => {}, 1000);",
      "        return;",
      "      }",
      '      process.stderr.write("2026-12-10T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "      return;",
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "quick_quic_fail") {',
      '      if (proto === "auto") {',
      '        process.stderr.write("https://quic-stall.trycloudflare.com\\n");',
      '        process.stderr.write("2026-12-10T10:00:00Z ERR Failed to dial a quic connection error=\\"failed to dial to edge with quic: timeout\\"\\n");',
      "        setInterval(() => {}, 1000);",
      "        return;",
      "      }",
      '      process.stderr.write("https://http2-ok.trycloudflare.com\\n");',
      '      process.stderr.write("2026-12-10T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "      return;",
      "    }",
      '    if (process.env.__FAKE_CF_QUIC_MODE === "quick_429") {',
      '      process.stderr.write("429 Too Many Requests\\n");',
      "      process.exit(1);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitForPidDead = async (pid, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await delay(50);
    }
    return !isPidAlive(pid);
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevPidLog = process.env.__FAKE_CF_PID_LOG;
  const prevMode = process.env.__FAKE_CF_QUIC_MODE;

  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.cfConfigDir = cfDir;
  manager.hasCloudflareCert = () => true;
  manager.resolveCloudflaredBinary = () => process.execPath;
  manager.settings.cfAuthHostname = "mcp-quic-test.example.com";
  manager.settings.cfAuthTunnelName = "mcp-local-control";
  manager.cfAuthRegisterTimeoutMs = 200;

  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = fakeTunnelId;
    process.env.__FAKE_CF_PID_LOG = pidLogPath;

    // 1. cloudflare_auth stalls on auto QUIC -> falls back once to http2 and succeeds
    process.env.__FAKE_CF_QUIC_MODE = "auth_quic_hang";
    manager.verifyPublicEndpoint = async () => true;
    const authOrigin = await manager.connectAndVerifyTunnel("cloudflare_auth", manager.generation, 14178, "test-secret");
    assert.equal(authOrigin, "https://mcp-quic-test.example.com");
    const cfgYml = await readFile(path.join(manager.artifactDir, "cf-auth-session.yml"), "utf8");
    assert.match(cfgYml, /^protocol: http2\r?$/m);
    const pidEntries1 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries1.map((e) => e.proto), ["auto", "http2"]);
    assert.equal(await waitForPidDead(pidEntries1[0].pid), true, "Stalled auto cloudflared must be terminated before http2 fallback");
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(pidEntries1[1].pid), true);

    // 2. cloudflare_quick prints URL then stalls unregistered on QUIC -> verifyPublicEndpoint fails unregistered -> retries once with http2
    manager.clearCloudflareProtocolPreference();
    await rm(pidLogPath, { force: true });
    process.env.__FAKE_CF_QUIC_MODE = "quick_quic_fail";
    manager.verifyPublicEndpoint = async (_gen, endpointUrl) => {
      if (endpointUrl.includes("quic-stall.trycloudflare.com")) {
        throw new Error("隧道地址暂未就绪: timeout");
      }
      return true;
    };
    const quickOrigin = await manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 14179, "test-secret");
    assert.equal(quickOrigin, "https://http2-ok.trycloudflare.com");
    const pidEntries2 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries2.map((e) => e.proto), ["auto", "http2"]);
    assert.equal(await waitForPidDead(pidEntries2[0].pid), true);
    await manager.killTunnelOnly();
    assert.equal(await waitForPidDead(pidEntries2[1].pid), true);

    // 3. cloudflare_quick rate limit (429) must NOT trigger http2 fallback retry
    manager.clearCloudflareProtocolPreference();
    await rm(pidLogPath, { force: true });
    process.env.__FAKE_CF_QUIC_MODE = "quick_429";
    await assert.rejects(
      () => manager.connectAndVerifyTunnel("cloudflare_quick", manager.generation, 14180, "test-secret"),
      /429/
    );
    const pidEntries3 = (await readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(pidEntries3.map((e) => e.proto), ["auto"]);
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevPidLog === undefined) delete process.env.__FAKE_CF_PID_LOG;
    else process.env.__FAKE_CF_PID_LOG = prevPidLog;
    if (prevMode === undefined) delete process.env.__FAKE_CF_QUIC_MODE;
    else process.env.__FAKE_CF_QUIC_MODE = prevMode;
    await manager.dispose();
  }
});

test("Cloudflare QUIC fast pre-registration fallback probe, http2 preference memory (7d TTL), and bidirectional self-healing", async (t) => {
  const dir = await temporary(t);
  const manager1 = new RuntimeManager(root, { dataDir: dir, cfAutoProbeTimeoutMs: 180 });
  try {
    // 1. Fresh environment defaults to auto and exposes a 6-8s (7000ms) default fast probe window
    const defaultProbeMgr = new RuntimeManager(root, { dataDir: await temporary(t) });
    try {
      assert.ok(
        defaultProbeMgr.cfAutoProbeTimeoutMs >= 6000 && defaultProbeMgr.cfAutoProbeTimeoutMs <= 8000,
        `Expected default cfAutoProbeTimeoutMs in [6000, 8000], got ${defaultProbeMgr.cfAutoProbeTimeoutMs}`
      );
      assert.equal(defaultProbeMgr.getPreferredCloudflareProtocol(), "auto");
    } finally {
      await defaultProbeMgr.dispose();
    }

    // 2. auto fails pre-registration with QUIC stall (using tightened registerTimeoutMs <= 180ms) -> falls back to http2 -> remembers http2 (7d TTL)
    const attempts1 = [];
    manager1.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts1.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      if (opts.protocol === "auto") {
        const err = new Error("Cloudflare 授权隧道注册超时");
        err.cfTimeout = true;
        err.cfQuicFailure = true;
        err.cfTunnelRegistered = false;
        throw err;
      }
      return "https://fast-http2.example.com";
    };
    manager1.verifyPublicEndpoint = async () => true;

    const origin1 = await manager1.connectAndVerifyTunnel("cloudflare_auth", manager1.generation, 14201, "secret-1");
    assert.equal(origin1, "https://fast-http2.example.com");
    assert.equal(attempts1.length, 2);
    assert.equal(attempts1[0].protocol, "auto");
    assert.equal(attempts1[0].registerTimeoutMs, 180);
    assert.equal(attempts1[1].protocol, "http2");
    assert.equal(attempts1[1].registerTimeoutMs, undefined);

    const savedState = JSON.parse(await readFile(manager1.tunnelStatePath, "utf8"));
    assert.equal(savedState.preferredCloudflareProtocol, "http2");
    assert.equal(savedState.expiresAt - savedState.updatedAt, 7 * 24 * 60 * 60 * 1000);
    assert.equal(manager1.getPreferredCloudflareProtocol(savedState.updatedAt + 1000), "http2");
    assert.equal(manager1.getPreferredCloudflareProtocol(savedState.expiresAt + 1), "auto");
    // Expired read should self-clean stale state file
    assert.equal(existsSync(manager1.tunnelStatePath), false);

    // Re-seed preference to test fresh process restart reuse
    assert.equal(manager1.rememberCloudflareProtocolPreference("http2", { reason: "test_restart" }), true);
  } finally {
    await manager1.dispose();
  }

  // 3. Restarted RuntimeManager remembers http2 and connects directly via http2 without auto probe delay
  const manager2 = new RuntimeManager(root, { dataDir: dir, cfAutoProbeTimeoutMs: 180 });
  try {
    assert.equal(manager2.getPreferredCloudflareProtocol(), "http2");
    const attempts2 = [];
    manager2.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts2.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      return "https://remembered-http2.example.com";
    };
    manager2.verifyPublicEndpoint = async () => true;

    const origin2 = await manager2.connectAndVerifyTunnel("cloudflare_quick", manager2.generation, 14202, "secret-2");
    assert.equal(origin2, "https://remembered-http2.example.com");
    assert.deepEqual(attempts2.map((a) => a.protocol), ["http2"]);

    // 4. Bidirectional self-healing: when remembered http2 itself fails, clear preference and fall back to auto
    const attempts3 = [];
    manager2.spawnTunnelByProvider = async (_provider, _gen, _port, opts = {}) => {
      attempts3.push({ protocol: opts.protocol, registerTimeoutMs: opts.registerTimeoutMs });
      if (opts.protocol === "http2") {
        throw new Error("TLS handshake with edge error: EOF");
      }
      return "https://healed-auto.example.com";
    };
    const origin3 = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14203, "secret-3");
    assert.equal(origin3, "https://healed-auto.example.com");
    assert.deepEqual(attempts3.map((a) => a.protocol), ["http2", "auto"]);
    assert.equal(attempts3[1].registerTimeoutMs, undefined, "Fallback from failed http2 to auto uses full register timeout");
    assert.equal(existsSync(manager2.tunnelStatePath), false, "Failed http2 preference must be cleared");
    assert.equal(manager2.getPreferredCloudflareProtocol(), "auto");

    // 5. verifyPublicEndpoint aborts unregistered QUIC stall quickly, while preserving full deadline once registered
    delete manager2.verifyPublicEndpoint;
    let fakeProbeCalls = 0;
    const mockTransportMod = {
      StreamableHTTPClientTransport: class {
        constructor() {}
      },
    };
    const mockFailClientMod = {
      Client: class {
        async connect() {
          fakeProbeCalls += 1;
          throw new Error("530 Origin DNS Error");
        }
        async close() {}
      },
    };
    const unregisteredChild = {
      exitCode: null,
      signalCode: null,
      _tunnelRegistered: false,
      _cfQuicFailure: true,
    };
    const fastStart = Date.now();
    await assert.rejects(
      () =>
        manager2.verifyPublicEndpoint(manager2.generation, "https://unregistered-stall.trycloudflare.com/mcp", "s", {
          tunActive: false,
          localPort: 0,
          tunnelChild: unregisteredChild,
          tunnelStartedAt: fastStart - 250,
          unregisteredProbeTimeoutMs: 200,
          probeIntervalMs: 10,
          maxDurationMs: 15000,
          clientMod: mockFailClientMod,
          transportMod: mockTransportMod,
        }),
      (err) => err?.cfTimeout === true && err?.cfQuicFailure === true && err?.cfTunnelRegistered === false
    );
    assert.ok(Date.now() - fastStart < 3000, "Unregistered QUIC failure should abort verifyPublicEndpoint immediately");
    assert.equal(fakeProbeCalls, 1);

    // Once _tunnelRegistered is true, verifyPublicEndpoint does not abort early via unregisteredProbeTimeoutMs
    let registeredProbeCalls = 0;
    const registeredChild = {
      exitCode: null,
      signalCode: null,
      _tunnelRegistered: true,
      _cfQuicFailure: false,
    };
    const ok = await manager2.verifyPublicEndpoint(
      manager2.generation,
      "https://registered-slow-dns.trycloudflare.com/mcp",
      "s",
      {
        tunActive: false,
        localPort: 0,
        tunnelChild: registeredChild,
        tunnelStartedAt: Date.now() - 1000,
        unregisteredProbeTimeoutMs: 100,
        probeIntervalMs: 10,
        maxDurationMs: 3000,
        clientMod: {
          Client: class {
            async connect() {
              registeredProbeCalls += 1;
              if (registeredProbeCalls < 2) throw new Error("530 temporary DNS");
            }
            async listTools() {
              return { tools: [{ name: "computer_status" }] };
            }
            async close() {}
          },
        },
        transportMod: mockTransportMod,
      }
    );
    assert.equal(ok, true);
    assert.equal(registeredProbeCalls, 2);

    // 6. Verify desktop/main.cjs showMainWindow() applies Windows top-pulse sequence
    const mainCjsSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
    const showMainIdx = mainCjsSrc.indexOf("  showMainWindow() {");
    assert.ok(showMainIdx > 0, "showMainWindow() definition must exist in desktop/main.cjs");
    const showMainSnippet = mainCjsSrc.slice(showMainIdx, showMainIdx + 700);
    assert.match(showMainSnippet, /_startWinTopPulse\(win\)/);
    assert.match(showMainSnippet, /win\.moveTop\?\.\(\)/);
    assert.match(showMainSnippet, /win\.focus\(\)/);
    const pulseIdx = mainCjsSrc.indexOf("  _startWinTopPulse(win) {");
    assert.ok(pulseIdx > 0, "_startWinTopPulse(win) definition must exist in desktop/main.cjs");
    const pulseSnippet = mainCjsSrc.slice(pulseIdx, pulseIdx + 450);
    assert.match(pulseSnippet, /setAlwaysOnTop\(true\)/);
    assert.match(pulseSnippet, /setAlwaysOnTop\(false\)/);
  } finally {
    await manager2.dispose();
  }
});

test("Codex custom provider credentials make the CLI ready without executing auth commands", async t => {
  const { inspectCodexAuth } = await import("../src/agents/availability.js");
  const home = await temporary(t);
  const codexHome = path.join(home, "custom-codex-home");
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }));
  const binDir = path.join(home, "bin");
  await mkdir(binDir);
  const bin = path.join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
  await writeFile(bin, "must never be executed");
  const env = { PATH: binDir, CODEX_HOME: codexHome, LOCALMCP_DISABLE_EVERYTHING_PROBE: "1" };
  const spawnCalls = [];
  const configPath = path.join(codexHome, "config.toml");
  const providerConfig = (fields) => `model_provider = "custom"\n[model_providers.custom]\n${fields}\n`;
  const cases = [
    ["inline bearer token", providerConfig('experimental_bearer_token = "fixture#token" # comment'), {}, true],
    ["provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), { CUSTOM_CODEX_KEY: "fixture-key" }, true],
    ["missing provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), {}, false],
    ["blank provider env key", providerConfig('env_key = "CUSTOM_CODEX_KEY"'), { CUSTOM_CODEX_KEY: "  " }, false],
    ["empty bearer token", providerConfig('experimental_bearer_token = "  "'), {}, false],
    ["URL is not a credential", providerConfig('base_url = "https://example.invalid/v1"'), {}, false],
    ["inactive provider token", 'model_provider = "other"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["no selected provider", '[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["commented token", providerConfig('# experimental_bearer_token = "fixture"'), {}, false],
    ["nested table token", providerConfig('[model_providers.custom.http_headers]\nexperimental_bearer_token = "fixture"'), {}, false],
    ["quoted provider and literal string", "model_provider = 'custom.provider'\n[model_providers.'custom.provider']\nexperimental_bearer_token = 'fixture'", {}, true],
    ["selected profile", 'profile = "work"\n[profiles.work]\nmodel_provider = "custom"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, true],
    ["profile overrides provider", 'profile = "work"\nmodel_provider = "custom"\n[profiles.work]\nmodel_provider = "other"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"', {}, false],
    ["multiline text is not config", 'description = """\nmodel_provider = "custom"\n[model_providers.custom]\nexperimental_bearer_token = "fixture"\n"""', {}, false],
    ["auth.json API key", "", {}, true, { OPENAI_API_KEY: "fixture" }],
    ["auth.json OAuth token", "", {}, true, { tokens: { access_token: "fixture" } }],
    ["environment API key", "", { OPENAI_API_KEY: "fixture" }, true],
  ];
  for (const [label, config, extraEnv, expected, auth] of cases) {
    await writeFile(configPath, config);
    await writeFile(path.join(codexHome, "auth.json"), JSON.stringify(auth || { auth_mode: "apikey", OPENAI_API_KEY: null }));
    const probeEnv = { ...env, ...extraEnv };
    assert.equal(inspectCodexAuth({ home, env: probeEnv }).loggedIn, expected, label);
    const adapter = createCodexAdapter({
      findBin: () => bin,
      homeDir: home,
      env: probeEnv,
      probeQueue: () => { throw new Error("auth precheck must not execute the CLI"); },
      spawnCli: (opts) => { spawnCalls.push(opts); return { pid: process.pid }; },
    });
    const probe = adapter.probe();
    assert.equal(probe.available, expected, label);
    assert.equal(probe.cliReady, expected, label);
    assert.equal(probe.issue, expected ? null : "not_logged_in", label);
    if (label === "inline bearer token") {
      const hub = createAgentHub({
        baseDir: path.join(home, "hub"),
        defaultCwd: home,
        homeDir: home,
        providers: new Map([["codex", adapter]]),
      });
      try {
        const created = await hub.dispatchTask({ engine: "codex", prompt: "fixture", cwd: home });
        assert.equal(created.transport, "codex_exec");
        assert.equal(spawnCalls.length, 1);
        assert.ok(spawnCalls[0].args.includes("fixture"));
      } finally {
        await hub.close();
      }
    }
  }
});

test("PR #10 review: Codex TOML boundary cases (BOM, brackets, escapes, triple quotes, dotted/inline tables, [[array]]) and real dispatchTask env forwarding", async t => {
  const { inspectCodexAuth } = await import("../src/agents/availability.js");
  const home = await temporary(t);
  const codexHome = path.join(home, "codex-edge-home");
  await mkdir(codexHome, { recursive: true });
  const configPath = path.join(codexHome, "config.toml");
  const authPath = path.join(codexHome, "auth.json");

  const boundaryCases = [
    ["UTF-8 BOM in config.toml", "\uFEFFmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["header trailing comment containing brackets", "model_provider = \"custom\"\n[model_providers.custom] # note [edge]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted provider name containing ]", "model_provider = \"my[p]\"\n[model_providers.\"my[p]\"]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["literal tab and \\U escape in unrelated keys", "title = \"a\tb\"\nemoji = \"\\U0001F600\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["single-line triple quoted strings", "model_provider = \"\"\"custom\"\"\"\n[model_providers.custom]\nexperimental_bearer_token = '''tok'''\n", {}, true],
    ["escaped triple quotes inside multiline string cannot leak fake creds", "desc = \"\"\"\n\\\"\\\"\\\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n\"\"\"\n", {}, false],
    ["quoted key with # before multiline string cannot leak fake creds", "\"a#b\" = \"\"\"\nmodel_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n\"\"\"\n", {}, false],
    ["dotted key inside [model_providers]", "model_provider = \"custom\"\n[model_providers]\ncustom.experimental_bearer_token = \"tok\"\n", {}, true],
    ["dotted key at root", "model_provider = \"custom\"\nmodel_providers.custom.experimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted key on assignment", "\"model_provider\" = \"custom\"\n[model_providers.custom]\n\"experimental_bearer_token\" = \"tok\"\n", {}, true],
    ["array of tables before provider does not block", "model_provider = \"custom\"\n[[mcp_servers]]\nexperimental_bearer_token = \"wrong\"\n[model_providers.custom]\nenv_key = \"MY_KEY\"\n", { MY_KEY: "ok" }, true],
    ["array of tables with same provider path is ignored", "model_provider = \"custom\"\n[[model_providers.custom]]\nexperimental_bearer_token = \"wrong\"\n", {}, false],
    ["array of tables under provider is ignored", "model_provider = \"custom\"\n[model_providers.custom]\n[[model_providers.custom.endpoints]]\nexperimental_bearer_token = \"wrong\"\n", {}, false],
    ["inline table provider", "model_provider = \"custom\"\n[model_providers]\ncustom = { env_key = \"INLINE_KEY\" }\n", { INLINE_KEY: "ok" }, true],
    ["nested inline table headers isolated", "model_provider = \"custom\"\n[model_providers.custom]\nheaders = { experimental_bearer_token = \"wrong\" }\n", {}, false],
    ["multiline array containing bracket text", "model_provider = \"custom\"\narr = [\n  \"[model_providers.custom]\",\n]\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["trailing unquoted garbage on assignment line rejected", "model_provider = \"custom\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\" invalid_tail\n", {}, false],
    ["malformed header/line elsewhere tolerated", "broken_line_without_equals\nbroken_unclosed = \"oops\nmodel_provider = \"custom\"\n[broken..header]\nbad_key = \"bad\"\n[model_providers.custom]\nexperimental_bearer_token = \"tok\"\n", {}, true],
    ["quoted profile with dot and hash", "profile = \"a.b#c\"\n[profiles.\"a.b#c\"]\nmodel_provider = \"p#1\"\n[model_providers.\"p#1\"]\nenv_key = \"P1_KEY\"\n", { P1_KEY: "v" }, true],
    ["empty and BOM-only files", "\uFEFF", {}, false],
    ["UTF-8 BOM in auth.json", "", {}, true, "\uFEFF{\"OPENAI_API_KEY\":\"fixture\"}"],
  ];

  for (const [label, config, extraEnv, expected, rawAuth] of boundaryCases) {
    await writeFile(configPath, config, "utf8");
    await writeFile(authPath, rawAuth || JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }), "utf8");
    assert.equal(inspectCodexAuth({ home, env: { ...extraEnv, CODEX_HOME: codexHome } }).loggedIn, expected, label);
  }

  // Real spawn path via hub.dispatchTask({ engine: "codex" }) forwards CODEX_HOME and provider env_key while stripping SECRET_KEY
  const workspaceDir = path.join(home, "work[app]");
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    configPath,
    'model_provider = "custom"\n[model_providers.custom]\nenv_key = "CUSTOM_CODEX_KEY"\n',
    "utf8"
  );
  await writeFile(authPath, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: null }), "utf8");
  const envOutPath = path.join(home, "spawned-codex-env.json");
  const fakeCodexJs = path.join(home, "fake-codex-cli.mjs");
  await writeFile(
    fakeCodexJs,
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      'if (args[0] === "queue") { console.log("queue unsupported"); process.exit(1); }',
      `fs.writeFileSync(${JSON.stringify(envOutPath)}, JSON.stringify({`,
      "  customKey: process.env.CUSTOM_CODEX_KEY || null,",
      "  codexHome: process.env.CODEX_HOME || null,",
      "  secretLeak: process.env.SECRET_KEY || null,",
      "  args,",
      "}));",
      'console.log(JSON.stringify({ thread_id: "019c0000-0000-7000-8000-000000000123" }));',
      'console.log(JSON.stringify({ item: { type: "agent_message", text: "ok" } }));',
    ].join("\n"),
    "utf8"
  );

  const realAdapter = createCodexAdapter({
    findBin: () => fakeCodexJs,
    homeDir: home,
    env: {
      PATH: process.env.PATH || "",
      CODEX_HOME: codexHome,
      CUSTOM_CODEX_KEY: "real-spawn-key",
      SECRET_KEY: "must-be-stripped",
      LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
    },
  });
  const hub = createAgentHub({
    baseDir: path.join(home, "hub-real"),
    defaultCwd: workspaceDir,
    homeDir: home,
    providers: new Map([["codex", realAdapter]]),
  });
  try {
    const dispatched = await hub.dispatchTask({
      engine: "codex",
      prompt: "verify custom env forwarding",
      cwd: workspaceDir,
      wait_seconds: 5,
    });
    assert.equal(dispatched.task.status, "completed");
    assert.equal(dispatched.transport, "codex_exec");
    const spawned = JSON.parse(await readFile(envOutPath, "utf8"));
    assert.equal(spawned.customKey, "real-spawn-key");
    assert.equal(spawned.codexHome, codexHome);
    assert.equal(spawned.secretLeak, null);
    const updatedConfig = await readFile(configPath, "utf8");
    assert.match(updatedConfig, /\[projects\./);
    // Ensure re-parsing config.toml after ensureCodexProjectRegistered appended [projects."...work[app]"] still keeps auth ready
    assert.equal(inspectCodexAuth({ home, env: { CUSTOM_CODEX_KEY: "real-spawn-key", CODEX_HOME: codexHome } }).loggedIn, true);
  } finally {
    await hub.close();
  }
});

test("Auth availability prechecks: ZCode v2/runner-home/cli priority, consistent available=false blocking in hub.dispatchTask, and zero-execution checks for DSH/Codex/WorkBuddy/OpenCode/Gemini", async t => {
  const {
    inspectZCodeCliAuth,
    inspectCodexAuth,
    inspectDshAuth,
    inspectWorkBuddyAuth,
    inspectOpenCodeAuth,
    inspectGeminiAuth,
  } = await import("../src/agents/availability.js");
  const { getUiCopy } = await import("../src/ui/copy.js");

  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  const onPathDir = path.join(dir, "on-path");
  await mkdir(emptyPathDir, { recursive: true });
  await mkdir(onPathDir, { recursive: true });

  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };
  const baseEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };

  // 1. ZCode v2 credentials.json + provider_config.json (with modelConfigRules enabled, without defaultModelSelection)
  const zV2Home = path.join(dir, "zcode-v2-home");
  const zV2Entry = path.join(zV2Home, ".zcode", "cli-shim", "entry.cjs");
  const zV2Dir = path.join(zV2Home, ".zcode", "v2");
  await mkdir(path.dirname(zV2Entry), { recursive: true });
  await mkdir(zV2Dir, { recursive: true });
  await writeFile(zV2Entry, "// fake zcode entry\n", "utf8");
  await writeFile(
    path.join(zV2Dir, "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ["opencode-go-chat"],
        providerConfigRules: {
          providerRules: [
            {
              providerId: "opencode-go-chat",
              enabled: true,
              config: { access: { type: "api-key", apiKey: "sk-test-v2-fixture" } },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            { modelId: "glm-5.3", providerId: "opencode-go-chat", config: { enabled: true } },
          ],
        },
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(zV2Dir, "credentials.json"),
    JSON.stringify({ "oauth:bigmodel:access_token": "tok-test-v2-fixture" }),
    "utf8"
  );
  const v2Auth = inspectZCodeCliAuth({ home: zV2Home, env: baseEnv });
  assert.deepEqual(v2Auth, { configured: true, loggedIn: true, reason: "ok" });

  const zV2Probe = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zV2Home,
    inboxRoot: "",
  }).probe();
  assert.equal(zV2Probe.available, true);
  assert.equal(zV2Probe.supportsPush, true);
  assert.equal(zV2Probe.issue, "not_on_path");

  // 2. ZCode v2 with only telemetry client id & no provider credentials -> not_logged_in AND available=false, supportsPush=false
  const zV2UnauthHome = path.join(dir, "zcode-v2-unauth");
  const zV2UnauthEntry = path.join(zV2UnauthHome, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zV2UnauthEntry), { recursive: true });
  await mkdir(path.join(zV2UnauthHome, ".zcode", "v2"), { recursive: true });
  await writeFile(zV2UnauthEntry, "// fake zcode entry\n", "utf8");
  await writeFile(
    path.join(zV2UnauthHome, ".zcode", "v2", "credentials.json"),
    JSON.stringify({ zcodefeedbackclientid: "device-only-id", "oauth:active_provider": "bigmodel" }),
    "utf8"
  );
  let spawnBlockedCount = 0;
  const zUnauthAdapter = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zV2UnauthHome,
    inboxRoot: "",
    spawnCli: () => {
      spawnBlockedCount += 1;
      return { pid: process.pid };
    },
  });
  const zUnauthProbe = zUnauthAdapter.probe();
  assert.equal(zUnauthProbe.installed, true);
  assert.equal(zUnauthProbe.issue, "not_logged_in");
  assert.equal(zUnauthProbe.available, false);
  assert.equal(zUnauthProbe.supportsPush, false);
  assert.equal(zUnauthProbe.foregroundPush, false);
  assert.equal(zUnauthProbe.queueSupported, false);

  // 3. ZCode runner-home fallback when primary v2 lacks defaultModelSelection and modelConfigRules
  const zRunnerHome = path.join(dir, "zcode-runner-home");
  await mkdir(path.join(zRunnerHome, ".zcode", "v2"), { recursive: true });
  await mkdir(path.join(zRunnerHome, ".zcode", "runner-home", ".zcode", "v2"), { recursive: true });
  await writeFile(
    path.join(zRunnerHome, ".zcode", "v2", "credentials.json"),
    JSON.stringify({ "oauth:bigmodel:access_token": "tok-runner-fixture" }),
    "utf8"
  );
  await writeFile(
    path.join(zRunnerHome, ".zcode", "runner-home", ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        defaultModelSelection: { providerId: "zai-coding", modelId: "glm-5.3-flash" },
      },
    }),
    "utf8"
  );
  assert.deepEqual(inspectZCodeCliAuth({ home: zRunnerHome, env: baseEnv }), {
    configured: true,
    loggedIn: true,
    reason: "ok",
  });

  // 4. ZCode v2 with credentials but NO models and NO defaultModelSelection -> not_configured + available=false
  const zNoModelHome = path.join(dir, "zcode-v2-nomodel");
  const zNoModelEntry = path.join(zNoModelHome, ".zcode", "cli-shim", "entry.cjs");
  await mkdir(path.dirname(zNoModelEntry), { recursive: true });
  await mkdir(path.join(zNoModelHome, ".zcode", "v2"), { recursive: true });
  await writeFile(zNoModelEntry, "// fake\n", "utf8");
  await writeFile(
    path.join(zNoModelHome, ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "bigmodel", enabled: true, config: { access: { type: "api-key", apiKey: "sk-only-key" } } },
          ],
        },
        modelConfigRules: { providerModelRules: [] },
      },
    }),
    "utf8"
  );
  const zNoModelAdapter = createZCodeAdapter({
    cuaClient: noCuaClient,
    env: baseEnv,
    homeDir: zNoModelHome,
    inboxRoot: "",
  });
  const zNoModelProbe = zNoModelAdapter.probe();
  assert.equal(zNoModelProbe.issue, "not_configured");
  assert.equal(zNoModelProbe.available, false);
  assert.equal(zNoModelProbe.supportsPush, false);

  // 5. ZCode with open Desktop window (cua_ui) remains available even when CLI is unauthenticated
  const openWinCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 901, pid: 7001, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const zOpenWin = createZCodeAdapter({
    cuaClient: openWinCua,
    env: baseEnv,
    homeDir: zV2UnauthHome,
    inboxRoot: "",
  });
  await zOpenWin.refreshProbe({ force: true });
  const zOpenWinProbe = zOpenWin.probe();
  assert.equal(zOpenWinProbe.transport, "cua_ui");
  assert.equal(zOpenWinProbe.available, true);
  assert.equal(zOpenWinProbe.supportsPush, true);
  assert.equal(zOpenWinProbe.issue, null);

  // 6. Helper to create canary executables that fail test if executed during probe() / listAgents()
  const execMarker = path.join(dir, "canary-executed.marker");
  const makeCanaryBin = async (name) => {
    const jsFile = path.join(dir, `${name}.canary.cjs`);
    await writeFile(jsFile, `require("node:fs").writeFileSync(${JSON.stringify(execMarker)}, "${name}");\n`, "utf8");
    if (process.platform === "win32") {
      const cmd = path.join(onPathDir, `${name}.cmd`);
      await writeFile(cmd, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, "utf8");
      return cmd;
    }
    const sh = path.join(onPathDir, name);
    await writeFile(sh, `#!/bin/sh\n"${process.execPath}" "${jsFile}" "$@"\n`, "utf8");
    await chmod(sh, 0o755);
    return sh;
  };
  const dshCanary = await makeCanaryBin("dsh");
  const codexCanary = await makeCanaryBin("codex");
  const cbCanary = await makeCanaryBin("codebuddy");
  const ocCanary = await makeCanaryBin("opencode");
  const gemCanary = await makeCanaryBin("gemini");
  const probeEnv = { ...baseEnv, PATH: onPathDir };

  // 7. DSH static auth precheck: unauth -> not_logged_in + available=false; .credentials.yaml / custom cordis.patch.yml -> available=true
  const dshEmptyHome = path.join(dir, "dsh-empty");
  await mkdir(path.join(dshEmptyHome, ".dsh"), { recursive: true });
  assert.equal(inspectDshAuth({ home: dshEmptyHome, env: probeEnv }).loggedIn, false);
  const dshUnauth = createDshAdapter({
    findBin: () => dshCanary,
    homeDir: dshEmptyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  const dshUnauthProbe = dshUnauth.probe();
  assert.equal(dshUnauthProbe.issue, "not_logged_in");
  assert.equal(dshUnauthProbe.available, false);
  assert.equal(dshUnauthProbe.supportsPush, false);

  // 7a. DSH .credentials.yaml with deepseek-account-platform/default token
  const dshAcctHome = path.join(dir, "dsh-acct");
  await mkdir(path.join(dshAcctHome, ".dsh"), { recursive: true });
  await writeFile(
    path.join(dshAcctHome, ".dsh", ".credentials.yaml"),
    [
      "version: 1",
      "records:",
      "  client-connection/browser-session:",
      "    kind: secret",
      "    payload:",
      "      secret: browser-only",
      "  deepseek-account-platform/default:",
      "    kind: token",
      "    payload:",
      "      version: 1",
      "      token: dsh-grant-fixture",
    ].join("\n"),
    "utf8"
  );
  assert.equal(inspectDshAuth({ home: dshAcctHome, env: probeEnv }).loggedIn, true);

  // 7b. DSH custom apiKeyEnv declared in profiles/headless/cordis.patch.yml
  const dshCustomHome = path.join(dir, "dsh-custom-env");
  await mkdir(path.join(dshCustomHome, ".dsh", "profiles", "headless"), { recursive: true });
  await writeFile(
    path.join(dshCustomHome, ".dsh", "profiles", "headless", "cordis.patch.yml"),
    "- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: MY_CUSTOM_DSH_KEY\n",
    "utf8"
  );
  assert.equal(inspectDshAuth({ home: dshCustomHome, env: probeEnv }).loggedIn, false);
  assert.equal(inspectDshAuth({ home: dshCustomHome, env: { ...probeEnv, MY_CUSTOM_DSH_KEY: "custom-val" } }).loggedIn, true);

  // 8. Codex static auth precheck: null tokens/key -> not_logged_in; tokens.access_token -> ready
  const codexEmptyHome = path.join(dir, "codex-empty");
  await mkdir(path.join(codexEmptyHome, ".codex"), { recursive: true });
  await writeFile(
    path.join(codexEmptyHome, ".codex", "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: null }),
    "utf8"
  );
  assert.equal(inspectCodexAuth({ home: codexEmptyHome, env: probeEnv }).loggedIn, false);
  const codexUnauth = createCodexAdapter({
    findBin: () => codexCanary,
    homeDir: codexEmptyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(codexUnauth.probe().issue, "not_logged_in");
  assert.equal(codexUnauth.probe().available, false);
  assert.equal(codexUnauth.probe().supportsPush, false);

  const codexReadyHome = path.join(dir, "codex-ready");
  await mkdir(path.join(codexReadyHome, ".codex"), { recursive: true });
  await writeFile(
    path.join(codexReadyHome, ".codex", "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "codex-tok-fixture" } }),
    "utf8"
  );
  assert.equal(inspectCodexAuth({ home: codexReadyHome, env: probeEnv }).loggedIn, true);

  // 9. WorkBuddy / CodeBuddy static auth precheck: CodeBuddyExtension/Data/Public/auth/*.info & .logged-out marker
  const wbHome = path.join(dir, "wb-home");
  const wbLocalAppData = path.join(dir, "wb-localappdata");
  const wbPlatform = process.platform;
  const wbAuthDir =
    wbPlatform === "win32"
      ? path.join(wbLocalAppData, "CodeBuddyExtension", "Data", "Public", "auth")
      : wbPlatform === "darwin"
      ? path.join(wbHome, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
      : path.join(wbHome, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
  await mkdir(wbAuthDir, { recursive: true });
  const wbEnv = { ...probeEnv, LOCALAPPDATA: wbLocalAppData };
  const wbInfoFile = path.join(wbAuthDir, "Tencent-Cloud.coding-copilot.info");
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, false);

  const wbUnauth = createWorkBuddyAdapter({
    findBin: () => cbCanary,
    homeDir: wbHome,
    env: wbEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(wbUnauth.probe().issue, "not_logged_in");
  assert.equal(wbUnauth.probe().available, false);
  assert.equal(wbUnauth.probe().supportsPush, false);

  await writeFile(
    wbInfoFile,
    JSON.stringify({
      account: { uid: "u-fixture" },
      auth: { accessToken: { $wbEncrypted: 1, envelope: "enc-fixture" } },
      accounts: [{ uid: "u-fixture" }],
    }),
    "utf8"
  );
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, true);
  await writeFile(`${wbInfoFile}.logged-out`, "marker", "utf8");
  assert.equal(inspectWorkBuddyAuth({ home: wbHome, env: wbEnv, platform: wbPlatform }).loggedIn, false);

  // 10. OpenCode & Gemini CLI static auth prechecks (separate unauth vs ready homes)
  const ocUnauthHome = path.join(dir, "oc-unauth-home");
  const ocReadyHome = path.join(dir, "oc-ready-home");
  await mkdir(path.join(ocUnauthHome, ".local", "share", "opencode"), { recursive: true });
  await mkdir(path.join(ocReadyHome, ".local", "share", "opencode"), { recursive: true });
  assert.equal(inspectOpenCodeAuth({ home: ocUnauthHome, env: probeEnv }).loggedIn, false);
  const ocUnauth = createOpenCodeAdapter({
    findBin: () => ocCanary,
    homeDir: ocUnauthHome,
    env: probeEnv,
    probeServer: async () => "",
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(ocUnauth.probe().issue, "not_logged_in");
  assert.equal(ocUnauth.probe().available, false);
  assert.equal(ocUnauth.probe().supportsPush, false);
  await writeFile(
    path.join(ocReadyHome, ".local", "share", "opencode", "auth.json"),
    JSON.stringify({ "opencode-go": { type: "api", key: "oc-key-fixture" } }),
    "utf8"
  );
  assert.equal(inspectOpenCodeAuth({ home: ocReadyHome, env: probeEnv }).loggedIn, true);

  const gemUnauthHome = path.join(dir, "gem-unauth-home");
  const gemReadyHome = path.join(dir, "gem-ready-home");
  await mkdir(path.join(gemUnauthHome, ".gemini"), { recursive: true });
  await mkdir(path.join(gemReadyHome, ".gemini"), { recursive: true });
  await writeFile(path.join(gemUnauthHome, ".gemini", "google_accounts.json"), JSON.stringify({ active: null }), "utf8");
  assert.equal(inspectGeminiAuth({ home: gemUnauthHome, env: probeEnv }).loggedIn, false);
  const gemUnauth = createGeminiCliAdapter({
    findBin: () => gemCanary,
    homeDir: gemUnauthHome,
    env: probeEnv,
    cuaClient: noCuaClient,
    spawnCli: () => { spawnBlockedCount += 1; return { pid: process.pid }; },
  });
  assert.equal(gemUnauth.probe().issue, "not_logged_in");
  assert.equal(gemUnauth.probe().available, false);
  assert.equal(gemUnauth.probe().supportsPush, false);
  await writeFile(
    path.join(gemReadyHome, ".gemini", "google_accounts.json"),
    JSON.stringify({ active: "dev@example.com" }),
    "utf8"
  );
  assert.equal(inspectGeminiAuth({ home: gemReadyHome, env: probeEnv }).loggedIn, true);

  // 11. Hub pre-dispatch blocks unauthenticated engines with structured error, skips them in pickAutoEngine, and forwards issue/nextStep to /ui
  const codexReady = createCodexAdapter({
    findBin: () => codexCanary,
    homeDir: codexReadyHome,
    env: probeEnv,
    cuaClient: noCuaClient,
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub-auth"),
    defaultCwd: dir,
    homeDir: dir,
    providers: new Map([
      ["zcode", zUnauthAdapter],
      ["dsh", dshUnauth],
      ["workbuddy", wbUnauth],
      ["opencode", ocUnauth],
      ["gemini", gemUnauth],
      ["codex", codexReady],
    ]),
  });

  const listed = await hub.listAgents({ include_sessions: false });
  assert.equal(hub.pickAutoEngine(), "codex");
  for (const eng of ["zcode", "dsh", "workbuddy", "opencode", "gemini"]) {
    const rec = listed.engines.find((e) => e.engine === eng);
    assert.equal(rec.available, false);
    assert.equal(rec.supportsPush, false);
    assert.equal(rec.issue, "not_logged_in");
    await assert.rejects(
      () => hub.dispatchTask({ engine: eng, prompt: "should block before spawn", cwd: dir }),
      (err) => err.issue === "not_logged_in" && err.engine === eng && Boolean(err.nextStep)
    );
    await assert.rejects(
      () => hub.dispatchTask({ target: `${eng}:sess-blocked-1`, prompt: "should block session push", cwd: dir }),
      (err) => err.issue === "not_logged_in" && err.engine === eng && Boolean(err.nextStep)
    );
  }
  assert.equal(spawnBlockedCount, 0);
  await assert.rejects(() => stat(execMarker), "Zero binaries may be executed during probe()/listAgents()");

  // 12. /ui sessionController exposes issue & nextStep on engines, and zh/en/ja copy defines statusNotLoggedIn/statusNotConfigured
  const uiCfg = createRuntimeConfig({
    cwd: dir,
    env: { ALLOWED_ROOTS: dir, ALLOW_AGENTS: "true" },
  });
  const uiCtl = createSessionController({ config: uiCfg, agentHub: hub, homeDir: dir });
  t.after(() => uiCtl.close());
  const uiList = uiCtl.listSessions({});
  const uiZcode = uiList.engines.find((e) => e.engine === "zcode");
  assert.equal(uiZcode.available, false);
  assert.equal(uiZcode.issue, "not_logged_in");
  assert.ok(uiZcode.nextStep);

  for (const loc of ["zh", "en", "ja"]) {
    const copy = getUiCopy(loc);
    assert.ok(copy.desktop?.library?.statusNotLoggedIn);
    assert.ok(copy.desktop?.library?.statusNotConfigured);
    assert.ok(copy.desktop?.library?.statusNeedsDesktopOpen);
    assert.ok(copy.createModal?.issueLabels?.quarantined);
  }
});

test("Channel semantics alignment: no phantom dataDir installs, L1 > L2 > L3 routing priority, Gemini browser distinction, and activationMode enum", async t => {
  const { buildMeshSkillFiles } = await import("../src/core/mesh.js");
  const dir = await realpath(await temporary(t));
  const emptyPathDir = path.join(dir, "empty-path");
  await mkdir(emptyPathDir, { recursive: true });
  const cleanEnv = {
    PATH: emptyPathDir,
    LOCALAPPDATA: path.join(dir, "empty-localappdata"),
    APPDATA: path.join(dir, "empty-appdata"),
    ProgramFiles: path.join(dir, "empty-progfiles"),
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };
  const noCuaClient = { listWindows: async () => [], sendToWindow: async () => { throw new Error("no cua"); } };

  // 1. Bare dataDir (e.g. ~/.cursor/skills, ~/.local/share/opencode, ~/.codex) must NOT report installed=true
  await mkdir(path.join(dir, ".cursor", "skills", "localmcp-mesh"), { recursive: true });
  await mkdir(path.join(dir, ".local", "share", "opencode"), { recursive: true });
  await mkdir(path.join(dir, ".codex"), { recursive: true });
  const cursorPhantom = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    cliNames: ["cursor-agent"],
    findCli: () => "",
    findBundled: () => "",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(cursorPhantom.installed, false);
  assert.equal(cursorPhantom.desktopInstalled, false);
  assert.equal(cursorPhantom.cliInstalled, false);
  assert.equal(cursorPhantom.available, false);
  assert.equal(cursorPhantom.issue, "not_installed");
  assert.equal(cursorPhantom.activationMode, "not_installed");

  const ocPhantom = createOpenCodeAdapter({
    findBin: () => "",
    probeServer: async () => "",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(ocPhantom.installed, false);
  assert.equal(ocPhantom.issue, "not_installed");
  assert.equal(ocPhantom.activationMode, "not_installed");

  // 2. Desktop-only installed (closed window, no CLI) -> needs_desktop_open + explicit nextStep
  const cursorDesktopOnly = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(dir, ".cursor"),
    cliNames: [],
    findCli: () => "",
    findBundled: () => "/Applications/Cursor.app",
    cuaClient: noCuaClient,
    homeDir: dir,
    env: cleanEnv,
  }).probe();
  assert.equal(cursorDesktopOnly.installed, true);
  assert.equal(cursorDesktopOnly.desktopInstalled, true);
  assert.equal(cursorDesktopOnly.desktopRunning, false);
  assert.equal(cursorDesktopOnly.cliInstalled, false);
  assert.equal(cursorDesktopOnly.available, false);
  assert.equal(cursorDesktopOnly.issue, "not_running");
  assert.equal(cursorDesktopOnly.activationMode, "needs_desktop_open");
  assert.match(cursorDesktopOnly.nextStep, /手动打开 Cursor 桌面版/);

  // 3. L2 ready CLI beats L3 open desktop window (no focus-stealing CUA by default) for Claude, ZCode, Codex
  const openAllWinCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 1, pid: 101, app_name: "Claude", title: "Claude", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 2, pid: 102, app_name: "ZCode", title: "ZCode", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 3, pid: 103, app_name: "Codex", title: "Codex", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 5 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const claudeReadyWithWin = createClaudeAdapter({
    findBin: () => "/fake/claude",
    homeDir: dir,
    env: { ...cleanEnv, ANTHROPIC_API_KEY: "sk-test" },
    cuaClient: openAllWinCua,
  });
  await claudeReadyWithWin.refreshProbe({ force: true });
  const cp = claudeReadyWithWin.probe();
  assert.equal(cp.cliReady, true);
  assert.equal(cp.desktopRunning, true);
  assert.equal(cp.transport, "claude_cli");
  assert.equal(cp.activationMode, "cli_ready");

  const zReadyHome = path.join(dir, "zready");
  await mkdir(path.join(zReadyHome, ".zcode", "v2"), { recursive: true });
  await writeFile(
    path.join(zReadyHome, ".zcode", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        defaultModelSelection: { providerId: "bigmodel", modelId: "glm-5.3" },
        providerConfigRules: {
          providerRules: [{ providerId: "bigmodel", enabled: true, config: { access: { type: "api-key", apiKey: "sk-z" } } }],
        },
      },
    }),
    "utf8"
  );
  const zReadyWithWin = createZCodeAdapter({
    findBin: () => "entry.cjs",
    homeDir: zReadyHome,
    env: cleanEnv,
    cuaClient: openAllWinCua,
    inboxRoot: "",
  });
  await zReadyWithWin.refreshProbe({ force: true });
  const zp = zReadyWithWin.probe();
  assert.equal(zp.cliReady, true);
  assert.equal(zp.desktopRunning, true);
  assert.equal(zp.transport, "zcode_cli");
  assert.equal(zp.activationMode, "cli_ready");

  // 4. Gemini window matching ignores IDE/terminal/arbitrary browser pages, and distinguishes Gemini browser tab vs CLI
  const ideAndDocsCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 11, pid: 201, app_name: "Code", title: "local-mcp - gemini.js", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 5 },
              { window_id: 12, pid: 202, app_name: "WindowsTerminal", title: "Gemini CLI Docs", bounds: { x: 0, y: 0, width: 1000, height: 700 }, is_on_screen: true, minimized: false, z_index: 4 },
              { window_id: 13, pid: 203, app_name: "Google Chrome", title: "GitHub - google-gemini/gemini-cli", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 3 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const gemNoMatch = createGeminiCliAdapter({
    findBin: () => "",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: ideAndDocsCua,
  });
  await gemNoMatch.refreshProbe({ force: true });
  const gemNoMatchProbe = gemNoMatch.probe();
  assert.equal(gemNoMatchProbe.installed, false);
  assert.equal(gemNoMatchProbe.windowDetected, false);
  assert.equal(gemNoMatchProbe.available, false);
  assert.equal(gemNoMatchProbe.activationMode, "not_installed");

  const browserGeminiCua = {
    async callTool(name) {
      if (name === "list_windows") {
        return {
          structuredContent: {
            windows: [
              { window_id: 14, pid: 204, app_name: "Google Chrome", title: "Google Gemini - Chrome", bounds: { x: 0, y: 0, width: 1200, height: 800 }, is_on_screen: true, minimized: false, z_index: 6 },
            ],
          },
        };
      }
      return { structuredContent: { ok: true } };
    },
  };
  const gemBrowser = createGeminiCliAdapter({
    findBin: () => "",
    homeDir: dir,
    env: cleanEnv,
    cuaClient: browserGeminiCua,
  });
  await gemBrowser.refreshProbe({ force: true });
  const gemBrowserProbe = gemBrowser.probe();
  assert.equal(gemBrowserProbe.installed, false);
  assert.equal(gemBrowserProbe.desktopInstalled, false);
  assert.equal(gemBrowserProbe.browserWindowDetected, true);
  assert.equal(gemBrowserProbe.available, true);
  assert.equal(gemBrowserProbe.transport, "cua_ui");
  assert.equal(gemBrowserProbe.activationMode, "desktop_ui_ready");
  assert.match(gemBrowserProbe.detail, /browser/i);

  // 5. localmcp-mesh SKILL.md documents activationMode and L1 > L2 > L3 routing
  const meshFiles = buildMeshSkillFiles("zh", { skillDir: dir });
  assert.ok(meshFiles["SKILL.md"].includes("activationMode"));
  assert.ok(meshFiles["SKILL.md"].includes("native_live"));
  assert.ok(meshFiles["SKILL.md"].includes("needs_desktop_open"));
});

test("sticky high local port persists in 20000-45000, reuses silently, and emits conflict event on EADDRINUSE", async (t) => {
  const dir = await temporary(t);
  const {
    STICKY_PORT_MIN,
    STICKY_PORT_MAX,
    isExcludedStickyPort,
    normalizePreferredLocalPort,
  } = await import("../desktop/runtime-manager.cjs");
  const { getUiCopy } = await import("../src/ui/copy.js");

  // 1. Validate range & exclusion helpers
  assert.equal(STICKY_PORT_MIN, 20000);
  assert.equal(STICKY_PORT_MAX, 45000);
  assert.equal(isExcludedStickyPort(22083), true);
  assert.equal(isExcludedStickyPort(20241), true);
  assert.equal(isExcludedStickyPort(20249), true);
  assert.equal(isExcludedStickyPort(25000), false);
  assert.equal(normalizePreferredLocalPort(null), null);
  assert.equal(normalizePreferredLocalPort(0), null);
  assert.equal(normalizePreferredLocalPort(8787), null);
  assert.equal(normalizePreferredLocalPort(22083), null);
  assert.equal(normalizePreferredLocalPort(20245), null);
  assert.equal(normalizePreferredLocalPort(50000), null);
  assert.equal(normalizePreferredLocalPort(28123), 28123);

  // 2. Tri-lingual notification copy exists with placeholders
  for (const loc of ["zh", "en", "ja"]) {
    const notice = getUiCopy(loc).desktop.localPortChangedNotice;
    assert.ok(notice?.title);
    assert.ok(notice?.body?.includes("{previousPort}"));
    assert.ok(notice?.body?.includes("{nextPort}"));
  }

  // 3. First launch silently initializes preferredLocalPort in 20000-45000 without event
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", preferredLocalPort: 8787 });
  const events = [];
  manager.on("local-port-changed", (ev) => events.push(ev));

  try {
    const s1 = await manager.startSession();
    assert.equal(s1.phase, "connected", s1.errorMessage);
    const firstPort = s1.sessionPort;
    assert.ok(firstPort >= 20000 && firstPort <= 45000);
    assert.equal(isExcludedStickyPort(firstPort), false);
    assert.equal(manager.loadSettings().preferredLocalPort, firstPort);
    assert.equal(events.length, 0);
    await manager.stopSession();

    // 4. Subsequent launch reuses exact same preferredLocalPort silently
    const s2 = await manager.startSession();
    assert.equal(s2.phase, "connected", s2.errorMessage);
    assert.equal(s2.sessionPort, firstPort);
    assert.equal(events.length, 0);
    await manager.stopSession();

    // 5. Conflict on persisted preferredLocalPort rotates port and emits local-port-changed
    const blocker = createHttpServer((_req, res) => res.end("busy"));
    await new Promise((resolve) => blocker.listen(firstPort, "127.0.0.1", resolve));
    try {
      const s3 = await manager.startSession();
      assert.equal(s3.phase, "connected", s3.errorMessage);
      assert.notEqual(s3.sessionPort, firstPort);
      assert.ok(s3.sessionPort >= 20000 && s3.sessionPort <= 45000);
      assert.equal(isExcludedStickyPort(s3.sessionPort), false);
      assert.equal(manager.loadSettings().preferredLocalPort, s3.sessionPort);
      assert.equal(events.length, 1);
      assert.equal(events[0].previousPort, firstPort);
      assert.equal(events[0].nextPort, s3.sessionPort);
      assert.equal(events[0].reason, "EADDRINUSE");
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  } finally {
    await manager.dispose();
  }
});

test("loopback auth allows Bearer secret-key and strict loopback in tunnel mode while blocking CSRF, forwarding headers, and raw FRP TCP", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = "bearer-compat-secret-1234";
  manager.activeProvider = "cloudflare_quick";
  manager.publicOrigin = "https://loopback-compat.trycloudflare.com";
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret, {
    tunnelMode: "cloudflare_quick",
    publicMcpUrl: "https://loopback-compat.trycloudflare.com/mcp",
  });

  try {
    await manager.spawnBackend(manager.generation, port);
    const origin = `http://127.0.0.1:${port}`;
    const rpcBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const callStatusBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "computer_status", arguments: {} },
    });

    // 1. Authorization: Bearer <secret-key> works globally including quickTunnel & admin
    const bearerRemoteRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "x-forwarded-for": "203.0.113.55",
        authorization: `Bearer ${manager.sessionSecret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: callStatusBody,
    });
    assert.equal(bearerRemoteRes.status, 200);
    const bearerJson = await bearerRemoteRes.json();
    assert.equal(bearerJson.result?.structuredContent?.platform, process.platform);

    const adminBearerRes = await fetch(`${origin}/__local_admin/state`, {
      headers: { authorization: `Bearer ${manager.sessionSecret}` },
    });
    assert.equal(adminBearerRes.status, 200);

    // 2. Direct loopback without secret-key succeeds in quickTunnel mode (and custom non-web Origin allowed)
    const loopbackNoKey = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        origin: "gemini://desktop-app",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: callStatusBody,
    });
    assert.equal(loopbackNoKey.status, 200);
    const loopbackNoKeyJson = await loopbackNoKey.json();
    assert.equal(loopbackNoKeyJson.result?.structuredContent?.platform, process.platform);

    // 3. Direct loopback with ?secret-key, x-secret-key, or Bearer also works
    const loopbackWithQuery = await fetch(`${origin}/mcp?secret-key=${encodeURIComponent(manager.sessionSecret)}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpcBody,
    });
    assert.equal(loopbackWithQuery.status, 200);

    // 4. Reverse proxy headers, cross-site web Origin, sec-fetch-site: cross-site, and foreign Host are rejected
    for (const badHeaders of [
      { "x-forwarded-host": "tunnel.example.com" },
      { "x-forwarded-proto": "https" },
      { "cf-connecting-ip": "198.51.100.1" },
      { "x-forwarded-for": "198.51.100.2" },
      { "x-real-ip": "198.51.100.3" },
      { forwarded: "for=198.51.100.4;proto=https" },
    ]) {
      const res = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          ...badHeaders,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: rpcBody,
      });
      assert.equal(res.status, 401);
    }

    const crossSiteOriginRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(crossSiteOriginRes.status, 403);

    const wrongPortOriginRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:9999",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(wrongPortOriginRes.status, 403);

    const secFetchCrossSiteRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(secFetchCrossSiteRes.status, 403);

    const foreignHostStatus = await new Promise((resolve, reject) => {
      const req = httpGet(
        `${origin}/mcp`,
        {
          headers: {
            host: "evil.example",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
    });
    assert.equal(foreignHostStatus, 401);

    // 5. frp_custom TCP raw mode disables passwordless loopback while keeping HTTP mode passwordless
    manager.activeProvider = "frp_custom";
    manager.saveSettings({ frpProxyType: "tcp" });
    manager.writeSessionEnvFile(port, manager.sessionSecret, {
      tunnelMode: "frp_custom",
      publicMcpUrl: "https://frp-tcp.example.invalid:18787/mcp",
    });
    await manager.notifyBackendReload(port, manager.sessionSecret);

    const frpTcpNoKey = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpcBody,
    });
    assert.equal(frpTcpNoKey.status, 401);

    const frpTcpBearer = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${manager.sessionSecret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(frpTcpBearer.status, 200);

    manager.saveSettings({ frpProxyType: "http" });
    manager.writeSessionEnvFile(port, manager.sessionSecret, {
      tunnelMode: "frp_custom",
      publicMcpUrl: "https://frp-http.example.invalid/mcp",
    });
    await manager.notifyBackendReload(port, manager.sessionSecret);

    const frpHttpNoKey = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: rpcBody,
    });
    assert.equal(frpHttpNoKey.status, 200);

    // 6. cloudflare_auth mode (quickTunnel === false) accepts Bearer secret-key and localhost Host loopback
    manager.activeProvider = "cloudflare_auth";
    manager.writeSessionEnvFile(port, manager.sessionSecret, {
      tunnelMode: "cloudflare_auth",
      publicMcpUrl: "https://cf-auth.example.invalid/mcp",
    });
    await manager.notifyBackendReload(port, manager.sessionSecret);

    const cfAuthBearer = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "x-forwarded-for": "203.0.113.88",
        authorization: `Bearer ${manager.sessionSecret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(cfAuthBearer.status, 200);

    const cfAuthLocalhostNoKey = await fetch(`http://localhost:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: rpcBody,
    });
    assert.equal(cfAuthLocalhostNoKey.status, 200);
  } finally {
    await manager.dispose();
  }
});

test("TUN detection, auto-route port-22 avoidance, proxy env stripping, and verifyPublicEndpoint TUN loopback bypass", async (t) => {
  const dir = await temporary(t);
  const {
    hasActiveTunInterface,
    buildCleanTunnelEnv,
    isTunnelTransportError,
  } = await import("../desktop/runtime-manager.cjs");

  // 1. Cross-platform TUN adapter detection
  assert.equal(
    hasActiveTunInterface({
      Ethernet: [{ address: "192.168.1.10", family: "IPv4", internal: false }],
      utun0: [{ address: "fe80::1", family: "IPv6", internal: false }],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    }),
    false
  );
  assert.equal(
    hasActiveTunInterface({
      Mihomo: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
    }),
    true
  );
  assert.equal(
    hasActiveTunInterface({
      WinTun: [{ address: "10.0.0.2", family: "IPv4", internal: false }],
    }),
    true
  );
  assert.equal(
    hasActiveTunInterface({
      utun4: [{ address: "198.19.0.1", family: "IPv4", internal: false }],
    }),
    true
  );

  // 2. Proxy env stripping keeps NO_PROXY loopback safe
  const cleanEnv = buildCleanTunnelEnv({
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    ALL_PROXY: "socks5://127.0.0.1:7891",
    http_proxy: "http://127.0.0.1:7890",
    https_proxy: "http://127.0.0.1:7890",
    all_proxy: "socks5://127.0.0.1:7891",
    NO_PROXY: "example.com",
    PATH: "/usr/bin",
  });
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    assert.equal(cleanEnv[k], undefined);
  }
  assert.ok(cleanEnv.NO_PROXY.includes("example.com"));
  assert.ok(cleanEnv.NO_PROXY.includes("127.0.0.1"));
  assert.ok(cleanEnv.NO_PROXY.includes("localhost"));
  assert.ok(cleanEnv.NO_PROXY.includes("::1"));

  // 3. Transport error vs HTTP status error classification
  const resetErr = new TypeError("fetch failed");
  resetErr.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(isTunnelTransportError(resetErr), true);
  assert.equal(isTunnelTransportError(Object.assign(new Error("Timeout"), { name: "TimeoutError" })), true);
  assert.equal(isTunnelTransportError(Object.assign(new Error("Error POSTing to endpoint (HTTP 502): Bad Gateway"), { code: 502 })), false);
  assert.equal(isTunnelTransportError(Object.assign(new Error("HTTP 530"), { status: 530 })), false);

  // 4. RuntimeManager auto order skips tunnl_gg under TUN and puts tunnl_gg last without TUN
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "tunnel" });
  assert.deepEqual(manager.getAutoProviderOrder(true), ["localhost_run", "cloudflare_quick"]);
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);

  // 5. verifyPublicEndpoint under TUN bypasses after 3 transport resets when local /health is 200 and tunnel registered
  const healthServer = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
  const healthPort = healthServer.address().port;

  try {
    manager.sessionPort = healthPort;
    const fakeTunnelChild = { exitCode: null, signalCode: null, _tunnelRegistered: true };
    let attempts = 0;
    const mockTransportMod = {
      StreamableHTTPClientTransport: class {
        constructor() {}
      },
    };
    const mockResetClientMod = {
      Client: class {
        async connect() {
          attempts += 1;
          const e = new TypeError("fetch failed");
          e.cause = Object.assign(new Error("socket disconnected"), { code: "UND_ERR_SOCKET" });
          throw e;
        }
        async close() {}
      },
    };

    const ok = await manager.verifyPublicEndpoint(
      manager.generation,
      "https://tun-bypass.trycloudflare.com/mcp",
      "secret-123",
      {
        tunActive: true,
        localPort: healthPort,
        tunnelChild: fakeTunnelChild,
        probeIntervalMs: 10,
        maxDurationMs: 5000,
        clientMod: mockResetClientMod,
        transportMod: mockTransportMod,
      }
    );
    assert.equal(ok, true);
    assert.equal(attempts, 3);
    const appLog = await readFile(manager.mainLogPath, "utf8");
    assert.match(appLog, /TUN/);

    // Real HTTP 502 must NOT bypass even with TUN active
    const mockHttp502ClientMod = {
      Client: class {
        async connect() {
          throw Object.assign(new Error("Error POSTing to endpoint (HTTP 502): Bad Gateway"), { code: 502 });
        }
        async close() {}
      },
    };
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://tun-http502.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: true,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockHttp502ClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /HTTP 502/
    );

    // Non-TUN environment must NOT bypass on transport errors
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://non-tun.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: false,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockResetClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /fetch failed/
    );

    // Unhealthy local /health must NOT bypass even with TUN active and tunnel registered
    await new Promise((resolve) => healthServer.close(resolve));
    await assert.rejects(
      manager.verifyPublicEndpoint(
        manager.generation,
        "https://unhealthy-local.trycloudflare.com/mcp",
        "secret-123",
        {
          tunActive: true,
          localPort: healthPort,
          tunnelChild: fakeTunnelChild,
          probeIntervalMs: 10,
          maxDurationMs: 120,
          clientMod: mockResetClientMod,
          transportMod: mockTransportMod,
        }
      ),
      /fetch failed/
    );
  } finally {
    if (healthServer.listening) {
      await new Promise((resolve) => healthServer.close(resolve));
    }
    await manager.dispose();
  }
});

test("universal localmcp-mesh connector supports tools/schema/call/status, caller detection, and permission-aware SKILL.md auto-refresh", async (t) => {
  const home = await temporary(t);
  const workDir = path.join(home, "workspace");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "alpha-connector-probe.txt"), "hello-connector", "utf8");

  const { autoSyncMesh, buildMeshSkillFiles } = await import("../src/core/mesh.js");

  // 1. Platform & permission-aware YAML frontmatter descriptions in zh/en/ja
  const winFull = buildMeshSkillFiles("zh", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: {
      version: "0.2.4",
      platform: "win32",
      permissions: { ALLOW_WRITES: true, ALLOW_SHELL: true, ALLOW_GUI: true, ALLOW_OPEN: true, ALLOW_AGENTS: true },
    },
  });
  assert.ok(winFull["SKILL.md"].includes("search_files（Everything 毫秒检索）"));
  assert.ok(winFull["SKILL.md"].includes("run_powershell"));
  assert.ok(winFull["SKILL.md"].includes("desktop_inspect/desktop_act"));
  assert.ok(winFull["SKILL.md"].includes("expose_port"));
  assert.ok(!winFull["SKILL.md"].includes("run_applescript"));
  assert.ok(!winFull["mesh.mjs"].includes("@local-mcp/cli"));
  assert.ok(winFull["mesh.mjs"].includes("localmcp-cli"));

  const restrictedEn = buildMeshSkillFiles("en", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: {
      version: "0.2.4",
      platform: "darwin",
      permissions: { ALLOW_WRITES: false, ALLOW_SHELL: true, ALLOW_GUI: false, ALLOW_OPEN: false, ALLOW_AGENTS: false, ALLOW_APPLESCRIPT: true },
    },
  });
  assert.ok(restrictedEn["SKILL.md"].includes("Spotlight instant search"));
  assert.ok(restrictedEn["SKILL.md"].includes("run_applescript"));
  assert.ok(!restrictedEn["SKILL.md"].includes("run_powershell"));
  assert.ok(!restrictedEn["SKILL.md"].includes("desktop_inspect"));
  assert.ok(!restrictedEn["SKILL.md"].includes("expose_port"));
  assert.ok(!restrictedEn["SKILL.md"].includes("agent_dispatch"));

  const jaDoc = buildMeshSkillFiles("ja", {
    skillDir: path.join(home, "skills"),
    runtimeSummary: { version: "0.2.4", platform: "linux", permissions: { ALLOW_SHELL: true } },
  });
  assert.ok(jaDoc["SKILL.md"].includes("動的検出"));
  assert.ok(!jaDoc["SKILL.md"].includes("run_powershell"));
  assert.ok(!jaDoc["SKILL.md"].includes("run_applescript"));

  // 2. Live RuntimeManager + backend integration + updatePermission auto-refreshes managed SKILL.md
  const dataDir = path.join(home, "data");
  const manager = new RuntimeManager(root, { dataDir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({
    connectionMode: "local",
    language: "zh",
    allowedRoots: [workDir],
    autoInjectMesh: true,
    primarySkillDir: "",
  });

  try {
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const installedSkillMdPath = path.join(home, ".agents", "skills", "localmcp-mesh", "SKILL.md");
    const installedMeshPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");
    assert.ok((await readFile(installedSkillMdPath, "utf8")).includes("desktop_inspect/desktop_act"));

    // Toggling ALLOW_GUI=false via updatePermission must auto-refresh managed SKILL.md
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const syncOff = autoSyncMesh("", home, new Set(["codex"]), "zh", {
      version: "0.2.4",
      platform: process.platform,
      permissions: { ...manager.settings.permissions, ALLOW_GUI: false },
    });
    assert.equal(syncOff.ok, true);
    assert.ok(!(await readFile(installedSkillMdPath, "utf8")).includes("desktop_inspect"));

    // Restore full permissions & start real backend
    await manager.updatePermission("ALLOW_GUI", true);
    autoSyncMesh("", home, new Set(["codex"]), "zh", {
      version: "0.2.4",
      platform: process.platform,
      permissions: manager.settings.permissions,
    });

    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    await manager.discoverLocalTools({ autoSync: true, homedir: home });
    const endpoint = `http://127.0.0.1:${state.sessionPort}/mcp`;

    const runConnector = async (...cliArgs) => {
      const { stdout } = await execFileAsync(process.execPath, [installedMeshPath, ...cliArgs], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 12000,
        windowsHide: true,
        env: {
          ...process.env,
          LOCALMCP_URL: endpoint,
          CODEX_THREAD_ID: "thr_connector_e2e_99",
        },
      });
      return JSON.parse(stdout);
    };

    const statusOut = await runConnector("status");
    assert.equal(statusOut.ok, true);
    assert.equal(statusOut.health.ok, true);
    assert.equal(statusOut.caller.id, "codex:thr_connector_e2e_99");

    const toolsCompact = await runConnector("tools", "--filter", "search");
    assert.equal(toolsCompact.ok, true);
    assert.ok(toolsCompact.sessionId, "tools should complete initialize handshake and get Mcp-Session-Id");
    assert.ok(toolsCompact.tools.some((item) => item.name === "search_files"));
    assert.equal(toolsCompact.tools[0].inputSchema, undefined);

    const toolsFull = await runConnector("tools", "--filter", "computer_status", "--full");
    assert.equal(toolsFull.tools[0].name, "computer_status");
    assert.ok(toolsFull.tools[0].inputSchema);

    const schemaOut = await runConnector("schema", "search_files");
    assert.equal(schemaOut.ok, true);
    assert.equal(schemaOut.name, "search_files");
    assert.ok(schemaOut.inputSchema?.properties?.query);

    const statusCall = await runConnector("call", "computer_status", "{}");
    assert.equal(statusCall.platform, process.platform);
    assert.equal(statusCall.caller?.id, "codex:thr_connector_e2e_99");
    assert.equal(statusCall.caller?.sessionId, "thr_connector_e2e_99");

    const searchCall = await runConnector(
      "call",
      "search_files",
      "--arg",
      "query=hello-connector",
      "--arg",
      `path=${workDir}`,
      "--arg",
      "maxResults=5"
    );
    assert.ok(Array.isArray(searchCall.matches));
    assert.ok(
      searchCall.matches.some((m) => String(m.path || "").endsWith("alpha-connector-probe.txt"))
    );

    // 4. Generated SKILL.md uses pure LF + safe YAML and agents/openai.yaml declares live MCP URL
    const installedMdText = await readFile(installedSkillMdPath, "utf8");
    assert.ok(!installedMdText.includes("\r"), "installed SKILL.md must use pure LF line endings");
    const openAiYamlPath = path.join(home, ".agents", "skills", "localmcp-mesh", "agents", "openai.yaml");
    const openAiYamlText = await readFile(openAiYamlPath, "utf8");
    assert.ok(!openAiYamlText.includes("\r"));
    assert.ok(openAiYamlText.includes(`http://127.0.0.1:${state.sessionPort}/mcp`));
    const { uninstallMesh } = await import("../src/core/mesh.js");
    uninstallMesh("", home);
    await assert.rejects(readFile(openAiYamlPath, "utf8"));
  } finally {
    await manager.dispose();
  }
});

test("transport caller identification via Mcp-Session-Id/query/header, audit log recording, and agent_* source auto-fallback", async (t) => {
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", allowedRoots: [dir] });

  try {
    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    const origin = `http://127.0.0.1:${state.sessionPort}`;

    // 1. initialize returns Mcp-Session-Id and subsequent tools/call inherits clientInfo caller
    const initRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "GeminiMacDesktop", version: "2.1.0", sessionId: "gem-sess-77" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid && sid.startsWith("lmcp_sid_"));

    const callBySession = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-session-id": sid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "computer_status", arguments: {} },
      }),
    });
    assert.equal(callBySession.status, 200);
    const statusBySession = (await callBySession.json()).result.structuredContent;
    assert.equal(statusBySession.caller.clientName, "GeminiMacDesktop");
    assert.equal(statusBySession.caller.sessionId, "gem-sess-77");
    assert.equal(statusBySession.caller.id, "GeminiMacDesktop:gem-sess-77");
    assert.equal(statusBySession.caller.channel, "loopback");

    // 2. Query param ?client=...&session=... also resolves caller
    const callByQuery = await fetch(`${origin}/mcp?client=CursorIDE&session=cur-88`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "computer_status", arguments: {} },
      }),
    });
    const statusByQuery = (await callByQuery.json()).result.structuredContent;
    assert.equal(statusByQuery.caller.id, "CursorIDE:cur-88");

    // 3. Audit log records caller and RuntimeManager.getLogs("audit") surfaces it
    await new Promise((r) => setTimeout(r, 80));
    const auditLines = (await readFile(path.join(manager.auditDir, "actions.jsonl"), "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(auditLines.some((e) => e.tool === "computer_status" && e.caller === "GeminiMacDesktop:gem-sess-77"));
    const formattedAudit = manager.readLogs("audit", 20);
    assert.ok(formattedAudit.some((row) => row.message.includes("GeminiMacDesktop:gem-sess-77")));

    // 4. Non-agent tool schemas remain untouched and tools/list stays < 16KB
    const listRes = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    const tools = (await listRes.json()).result.tools;
    assert.ok(JSON.stringify(tools).length < 16000);
    const statusTool = tools.find((item) => item.name === "computer_status");
    assert.deepEqual(Object.keys(statusTool.inputSchema.properties), ["includeSkillDetails"]);
    const dispatchTool = tools.find((item) => item.name === "agent_dispatch");
    assert.ok(dispatchTool.inputSchema.properties.from_agent.description);
    assert.ok(dispatchTool.inputSchema.properties.from_session);
    assert.ok(dispatchTool.inputSchema.properties.reply_to);

    // 5. Hub auto-fills caller into agent_dispatch & agent_notify and stamps message delivery headers
    const pushedMessages = [];
    const fakeProviders = new Map([
      [
        "codex",
        {
          probe: () => ({ engine: "codex", installed: true, available: true, supportsPush: true }),
          async pushMessage(opts) {
            pushedMessages.push(opts);
            return { transport: "agentapi", foregroundVisible: false };
          },
        },
      ],
    ]);
    const hub = createAgentHub({
      baseDir: path.join(dir, "hub-test"),
      defaultCwd: dir,
      resolveAllowedCwd: async (c) => c || dir,
      providers: fakeProviders,
    });
    const caller = { id: "antigravity:ag-12", clientName: "antigravity", sessionId: "ag-12", channel: "loopback", explicit: true };

    const disp = await hub.dispatchTask(
      { target: "codex:target-99", prompt: "Verify patch", reply_to: "antigravity:ag-12" },
      { caller }
    );
    assert.equal(disp.task.fromAgent, "antigravity:ag-12");
    assert.equal(disp.task.fromSession, "ag-12");
    assert.equal(disp.task.replyTo, "antigravity:ag-12");
    assert.ok(pushedMessages[0].message.includes("from: antigravity:ag-12"));
    assert.ok(pushedMessages[0].message.includes("reply_to: antigravity:ag-12"));

    const notif = await hub.notifyOrInbox(
      { action: "send", to_agent: "codex:target-99", message: "ping", reply_to: "lead-agent" },
      { caller }
    );
    assert.equal(notif.delivery, "push");
    assert.ok(pushedMessages[1].message.includes("[from: antigravity:ag-12 | reply_to: lead-agent] ping"));
  } finally {
    await manager.dispose();
  }
});

test("unified project discovery, short-name resolution, Antigravity/WorkBuddy/Gemini cwd scanning, and allowedRoots guard", async (t) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const {
    discoverAgentProjects,
    resolveProjectTarget,
    toAntigravityWorkspaceUri,
    decodeFileUriToPath,
  } = await import("../src/agents/projects.js");
  const {
    scanAntigravitySessions,
    scanWorkBuddySessions,
    scanGeminiSessions,
  } = await import("../src/ui/sessions.js");

  const home = await realpath(await temporary(t));
  const allowedRoot = path.join(home, "workspace");
  const projAlpha = path.join(allowedRoot, "projAlpha");
  const projBeta = path.join(allowedRoot, "projBeta");
  const outsideDir = path.join(home, "outsideSecret");
  await mkdir(path.join(projAlpha, ".git", "refs", "heads"), { recursive: true });
  await writeFile(path.join(projAlpha, ".git", "HEAD"), "ref: refs/heads/feat/test\n", "utf8");
  await writeFile(
    path.join(projAlpha, ".git", "config"),
    '[remote "origin"]\n\turl = https://github.com/test/projAlpha.git\n',
    "utf8"
  );
  await mkdir(projBeta, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  // Seed Antigravity conversation_summaries.db + transcript
  const agySid = "9dc3b77d-89c9-432b-8cf0-14ae58a7c1bb";
  const agyDir = path.join(home, ".gemini", "antigravity");
  const agyLogDir = path.join(agyDir, "brain", agySid, ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  await writeFile(
    path.join(agyLogDir, "transcript.jsonl"),
    `${JSON.stringify({ source: "USER", content: "Inspect projAlpha" })}\n`,
    "utf8"
  );
  const agyUri = toAntigravityWorkspaceUri(projAlpha);
  assert.equal(
    path.resolve(decodeFileUriToPath(agyUri)).toLowerCase(),
    path.resolve(projAlpha).toLowerCase()
  );
  const agyDb = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  agyDb.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, last_modified_time TEXT)"
  );
  agyDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
    .run(agySid, "Alpha Conv", "Preview", JSON.stringify([agyUri]), new Date().toISOString());
  agyDb.close();

  // Seed Codex, Claude, WorkBuddy, Gemini records
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({
      "local-projects": {
        "p-1": { id: "p-1", name: "projBeta", rootPaths: [projBeta], createdAt: 1000, updatedAt: 2000 },
      },
      "project-order": ["p-1"],
    }),
    "utf8"
  );
  await writeFile(
    path.join(home, ".claude.json"),
    JSON.stringify({ projects: { [projAlpha.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }),
    "utf8"
  );
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDb = new DatabaseSync(path.join(home, ".workbuddy", "workbuddy.db"));
  wbDb.exec(
    "CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER);"
  );
  wbDb.prepare("INSERT INTO workspaces VALUES (?, ?)").run(projAlpha, Date.now());
  wbDb
    .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
    .run("wb-sess-1", projAlpha, "WorkBuddy Alpha", null, "Completed", Date.now(), Date.now());
  wbDb.close();

  const gemChatDir = path.join(home, ".gemini", "tmp", "hash123", "chats");
  await mkdir(gemChatDir, { recursive: true });
  await writeFile(path.join(home, ".gemini", "tmp", "hash123", ".project_root"), projBeta, "utf8");
  await writeFile(
    path.join(gemChatDir, "gem-sess-1.json"),
    JSON.stringify({ sessionId: "gem-sess-1", messages: [{ role: "user", content: "Check Gemini projBeta" }] }),
    "utf8"
  );

  const projects = discoverAgentProjects({ homeDir: home, allowedRoots: [allowedRoot] });
  const alphaMeta = projects.find((p) => p.name === "projAlpha");
  const betaMeta = projects.find((p) => p.name === "projBeta");
  assert.ok(alphaMeta);
  assert.equal(alphaMeta.branch, "feat/test");
  assert.equal(alphaMeta.inAllowedRoots, true);
  assert.ok(alphaMeta.engines.includes("antigravity"));
  assert.ok(alphaMeta.engines.includes("claude"));
  assert.ok(alphaMeta.engines.includes("workbuddy"));
  assert.ok(betaMeta);
  assert.ok(betaMeta.engines.includes("codex"));
  assert.ok(betaMeta.engines.includes("gemini"));

  const agSessions = scanAntigravitySessions(home);
  assert.equal(agSessions[0].projectName, "projAlpha");
  assert.equal((await realpath(agSessions[0].cwd)).toLowerCase(), (await realpath(projAlpha)).toLowerCase());

  const wbSessions = scanWorkBuddySessions(home);
  assert.equal(wbSessions.length, 1);
  assert.equal(wbSessions[0].projectName, "projAlpha");

  const gemSessions = scanGeminiSessions(home);
  assert.equal(gemSessions.length, 1);
  assert.equal(gemSessions[0].projectName, "projBeta");

  const resolvedShort = await resolveProjectTarget({
    project: "projAlpha",
    homeDir: home,
    allowedRoots: [allowedRoot],
    resolveAllowedCwd: async (p) => {
      const rp = path.resolve(p || allowedRoot);
      if (!rp.toLowerCase().startsWith(path.resolve(allowedRoot).toLowerCase())) {
        throw new Error("Access denied outside allowedRoots");
      }
      return rp;
    },
  });
  assert.equal((await realpath(resolvedShort.cwd)).toLowerCase(), (await realpath(projAlpha)).toLowerCase());

  await assert.rejects(
    () =>
      resolveProjectTarget({
        project: outsideDir,
        homeDir: home,
        allowedRoots: [allowedRoot],
        resolveAllowedCwd: async (p) => {
          const rp = path.resolve(p || allowedRoot);
          if (!rp.toLowerCase().startsWith(path.resolve(allowedRoot).toLowerCase())) {
            throw new Error("Access denied outside allowedRoots");
          }
          return rp;
        },
      }),
    /Access denied/
  );
});

test("all 10 engines bind project directory for new sessions and CUA isolates IDE project windows", async (t) => {
  const { EventEmitter } = await import("node:events");
  const {
    createAntigravityAdapter,
    createCodexAdapter,
    createClaudeAdapter,
    createGeminiCliAdapter,
    createOpenCodeAdapter,
    createDshAdapter,
    createWorkBuddyAdapter,
    createZCodeAdapter,
    createDesktopIdeAdapter,
  } = await import("../src/agents/providers.js");
  const { toAntigravityWorkspaceUri, findMatchingDshWorkspaceId } = await import("../src/agents/projects.js");
  const { matchDesktopWindow, pushViaCua } = await import("../src/agents/cua-push.js");

  const home = await temporary(t);
  const projA = await realpath(await temporary(t));
  const projB = await realpath(await temporary(t));
  const projAName = path.basename(projA);
  const projBName = path.basename(projB);

  const spawnedRuns = [];
  const fakeSpawnCli = (opts) => {
    spawnedRuns.push({ bin: opts.bin, args: opts.args, cwd: opts.cwd });
    return { pid: 43210 + spawnedRuns.length };
  };
  const noopStore = { updateTask() {}, appendTaskOutput() {} };

  // 1. Antigravity ConnectRPC (StartCascade + workspaceUris + SendUserCascadeMessage with planModel) & agy --add-dir
  await mkdir(path.join(home, ".gemini", "antigravity"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "last_selected_agent_model: MODEL_PLACEHOLDER_M535\n",
    "utf8"
  );
  const agyRpcCalls = [];
  const agyCascadeId = "aaaaaaaa-1111-2222-3333-444444444444";
  const agyServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      agyRpcCalls.push({ url: req.url, csrf: req.headers["x-codeium-csrf-token"], body });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/StartCascade")) {
        res.end(JSON.stringify({ cascadeId: agyCascadeId, workspaceUris: body.workspaceUris }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise((r) => agyServer.listen(0, "127.0.0.1", r));
  t.after(() => agyServer.close());
  const agyPort = agyServer.address().port;

  const agAdapter = createAntigravityAdapter({
    findLsExe: () => process.execPath,
    findAgyCli: () => "/mock/agy",
    findActiveHub: () => ({ pid: process.pid, httpPort: agyPort, csrfToken: "csrf-xyz" }),
    homeDir: home,
    spawnCli: fakeSpawnCli,
    execAgentApi: async () => ({ stdout: "", stderr: "" }),
  });
  const agRes = await agAdapter.dispatch({ prompt: "Init project task", cwd: projA, title: "ProjA", taskId: "t1", store: noopStore });
  assert.equal(agRes.sessionId, agyCascadeId);
  assert.equal(agRes.transport, "agentapi_connectrpc");
  const startCall = agyRpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  assert.ok(startCall);
  assert.equal(startCall.body.source, "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE");
  assert.equal(startCall.body.metadata?.ideName, "antigravity");
  assert.equal(startCall.body.requestedModel?.model, "MODEL_PLACEHOLDER_M535");
  assert.deepEqual(startCall.body.workspaceUris, [toAntigravityWorkspaceUri(projA)]);
  const sendCall = agyRpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(sendCall?.body?.cascadeId, agyCascadeId);
  assert.equal(sendCall?.body?.items?.[0]?.text, "Init project task");
  assert.equal(sendCall?.body?.metadata?.ideName, "antigravity");
  assert.equal(sendCall?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M535");
  await agAdapter.dispatch({ prompt: "Headless agy", cwd: projA, headless: true, taskId: "t2", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));

  // 2. Codex registers workspace root in .codex-global-state.json + passes -C
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  const codex = createCodexAdapter({ findBin: () => "/mock/codex", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, OPENAI_API_KEY: "sk-test" } });
  await codex.dispatch({ prompt: "Codex projA", cwd: projA, taskId: "t3", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("-C") && spawnedRuns.at(-1).args.includes(projA));
  const codexStateAfter = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.ok(Object.values(codexStateAfter["local-projects"]).some((p) => p.rootPaths?.[0] === projA));
  assert.ok(codexStateAfter["electron-saved-workspace-roots"].includes(projA));

  // 3. Claude registers project in .claude.json + spawns in realpath cwd
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");
  const claude = createClaudeAdapter({
    findBin: () => "/mock/claude",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    authStatusFn: () => ({ loggedIn: true }),
    env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-test" },
  });
  await claude.dispatch({ prompt: "Claude projA", cwd: projA, taskId: "t4", store: noopStore });
  assert.equal(spawnedRuns.at(-1).cwd, projA);
  const claudeCfgAfter = JSON.parse(await readFile(path.join(home, ".claude.json"), "utf8"));
  assert.ok(Object.keys(claudeCfgAfter.projects).some((k) => k.toLowerCase() === projA.replaceAll("\\", "/").toLowerCase()));

  // 4. DSH reuses normalized workspaceId on HTTP RPC + passes --add-dir on CLI
  const dshCalls = [];
  const dshServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      dshCalls.push({ method: body.method, args: body.payload?.args });
      res.writeHead(200, { "content-type": "application/json" });
      if (body.method === "workspace/list") {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: { items: [{ workspaceId: "ws-existing-1", path: projA.replaceAll("\\", "/") }] } } }));
      } else if (body.method === "session/create") {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: { sessionId: "session-dsh-1" } } }));
      } else {
        res.end(JSON.stringify({ type: "server-response", result: { ok: true, value: {} } }));
      }
    });
  });
  await new Promise((r) => dshServer.listen(0, "127.0.0.1", r));
  t.after(() => dshServer.close());
  const dshPort = dshServer.address().port;
  const dsh = createDshAdapter({
    findBin: () => "/mock/dsh",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    dshHome: path.join(home, ".dsh"),
    probeServer: async () => ({ baseUrl: `http://127.0.0.1:${dshPort}`, authority: `127.0.0.1:${dshPort}`, secret: "sec" }),
  });
  const dshRes = await dsh.dispatch({ prompt: "DSH projA", cwd: projA, taskId: "t5", store: noopStore });
  assert.equal(dshRes.sessionId, "session-dsh-1");
  assert.ok(!dshCalls.some((c) => c.method === "workspace/create"), "should reuse existing normalized workspaceId");
  assert.equal(dshCalls.find((c) => c.method === "session/create")?.args?.request?.workspaceId, "ws-existing-1");
  assert.equal(findMatchingDshWorkspaceId(projA, { remoteWorkspaces: [{ workspaceId: "ws-existing-1", path: projA.replaceAll("\\", "/") }] }), "ws-existing-1");

  const dshCliOnly = createDshAdapter({
    findBin: () => "/mock/dsh",
    spawnCli: fakeSpawnCli,
    homeDir: home,
    dshHome: path.join(home, ".dsh"),
    probeServer: async () => null,
    env: { ...process.env, DEEPSEEK_API_KEY: "dsh-test" },
  });
  await dshCliOnly.dispatch({ prompt: "DSH CLI projA", cwd: projA, taskId: "t5b", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));

  // 5. OpenCode passes ?directory=... + x-opencode-directory + body.directory
  const ocCalls = [];
  const ocServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      ocCalls.push({ url: req.url, dirHdr: req.headers["x-opencode-directory"], body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "oc-sess-1" }));
    });
  });
  await new Promise((r) => ocServer.listen(0, "127.0.0.1", r));
  t.after(() => ocServer.close());
  const opencode = createOpenCodeAdapter({
    findBin: () => "/mock/opencode",
    probeServer: async () => `http://127.0.0.1:${ocServer.address().port}`,
    spawnCli: fakeSpawnCli,
    homeDir: home,
  });
  const ocRes = await opencode.dispatch({ prompt: "OpenCode projA", cwd: projA, title: "OC", taskId: "t6", store: noopStore });
  assert.equal(ocRes.sessionId, "oc-sess-1");
  assert.ok(ocCalls[0].url.includes(`directory=${encodeURIComponent(projA)}`));
  assert.equal(ocCalls[0].dirHdr, projA);
  assert.equal(ocCalls[0].body.directory, projA);

  // 6. ZCode passes --cwd & --surface desktop (when desktop present and !headless)
  const zcDesktopMock = path.join(home, "ZCode.exe");
  await writeFile(zcDesktopMock, "exe", "utf8");
  const zcCuaClient = {
    async callTool(name) {
      if (name === "list_windows") {
        return { structuredContent: { windows: [{ window_id: 90, pid: 900, app_name: "ZCode", title: "ZCode", is_on_screen: true }] } };
      }
      return { content: [] };
    },
  };
  await mkdir(path.join(home, ".zcode", "cli", "auth"), { recursive: true });
  await writeFile(path.join(home, ".zcode", "cli", "auth", "auth.json"), JSON.stringify({ bigmodel: { type: "api", key: "z-key" } }), "utf8");
  await mkdir(path.join(home, ".zcode", "cli", "config"), { recursive: true });
  await writeFile(path.join(home, ".zcode", "cli", "config", "config.json"), JSON.stringify({ model: "glm-4.5" }), "utf8");
  const zcode = createZCodeAdapter({
    findBin: () => "/mock/zcode",
    spawnCli: fakeSpawnCli,
    cuaClient: zcCuaClient,
    homeDir: home,
    env: { ...process.env, BIGMODEL_API_KEY: "z-key" },
    inboxRoot: path.join(home, ".zcode", "mesh-inbox"),
  });
  await zcode.refreshProbe();
  await zcode.dispatch({ prompt: "ZCode projA", cwd: projA, headless: false, taskId: "t7", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--cwd") && spawnedRuns.at(-1).args.includes(projA));
  assert.ok(spawnedRuns.at(-1).args.includes("--surface") && spawnedRuns.at(-1).args.includes("desktop"));
  await zcode.dispatch({ prompt: "ZCode headless", cwd: projA, headless: true, taskId: "t7b", store: noopStore });
  assert.ok(!spawnedRuns.at(-1).args.includes("--surface"));

  // 7. WorkBuddy passes --add-dir & cwd
  const wb = createWorkBuddyAdapter({ findBin: () => "/mock/codebuddy", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, CODEBUDDY_API_KEY: "wb-key" } });
  await wb.dispatch({ prompt: "WB projA", cwd: projA, taskId: "t8", store: noopStore });
  assert.ok(spawnedRuns.at(-1).args.includes("--add-dir") && spawnedRuns.at(-1).args.includes(projA));
  assert.equal(spawnedRuns.at(-1).cwd, projA);

  // 8. Gemini CLI spawns in realpath cwd
  const gem = createGeminiCliAdapter({ findBin: () => "/mock/gemini", spawnCli: fakeSpawnCli, homeDir: home, env: { ...process.env, GEMINI_API_KEY: "g-key" } });
  await gem.dispatch({ prompt: "Gem projA", cwd: projA, taskId: "t9", store: noopStore });
  assert.equal(spawnedRuns.at(-1).cwd, projA);

  // 9 & 10. Cursor & Windsurf CUA project-window isolation & auto-open + new-chat hotkey
  const winList = [{ window_id: 101, pid: 1001, app_name: "Cursor", title: `${projBName} - Cursor`, is_on_screen: true, bounds: { width: 1200, height: 800 } }];
  assert.equal(matchDesktopWindow("cursor", winList, { cwd: projA }), null, "must never route projA to projB Cursor window");
  assert.equal(matchDesktopWindow("cursor", winList, { cwd: projB })?.window_id, 101);

  const cuaActions = [];
  const launchedDirs = [];
  const cursorMockCua = {
    async callTool(name, args) {
      cuaActions.push({ name, args });
      if (name === "list_windows") {
        return { structuredContent: { windows: winList } };
      }
      if (name === "get_window_state") {
        return { structuredContent: { ui_tree_revision: 1, elements: [{ element_token: "el-chat", role: "textarea", name: "Chat", frame: { width: 400, height: 60, y: 600 } }] } };
      }
      return { content: [] };
    },
  };
  const cursor = createDesktopIdeAdapter({
    engine: "cursor",
    label: "Cursor",
    dataDir: path.join(home, ".cursor"),
    findCli: () => "",
    findBundled: () => "/mock/cursor",
    cuaClient: cursorMockCua,
    openWindowWaitMs: 900,
    launchApp: (dir) => {
      launchedDirs.push(dir);
      winList.push({ window_id: 102, pid: 1002, app_name: "Cursor", title: `${projAName} - Cursor`, is_on_screen: true, bounds: { width: 1200, height: 800 } });
      return true;
    },
  });
  const cursorRes = await cursor.dispatch({ prompt: "Cursor projA", cwd: projA, taskId: "t10", store: noopStore });
  assert.equal(cursorRes.transport, "cua_ui");
  assert.deepEqual(launchedDirs, [projA]);
  assert.ok(cuaActions.some((a) => a.name === "hotkey" && a.args.window_id === 102 && a.args.keys.includes("l")));
  assert.ok(cuaActions.some((a) => a.name === "type_text" && a.args.window_id === 102 && a.args.text === "Cursor projA"));

  const windsurf = createDesktopIdeAdapter({
    engine: "windsurf",
    label: "Windsurf",
    dataDir: path.join(home, ".windsurf"),
    findCli: () => "",
    findBundled: () => "",
    cuaClient: {
      async callTool(name) {
        if (name === "list_windows") {
          return { structuredContent: { windows: [{ window_id: 201, pid: 2001, app_name: "Windsurf", title: `${projBName} - Windsurf`, is_on_screen: true, bounds: { width: 1200, height: 800 } }] } };
        }
        return { content: [] };
      },
    },
  });
  await assert.rejects(() => windsurf.dispatch({ prompt: "Windsurf projA", cwd: projA }), /matching project/);
  await assert.rejects(() => pushViaCua({ engine: "windsurf", message: "ping", cwd: projA, cuaClient: cursorMockCua }), /No running desktop window/);
});

test("mesh.mjs projects/--project/--new-session CLI and AgentHub/UI router project scoping work end to end", async (t) => {
  const { autoSyncMesh } = await import("../src/core/mesh.js");
  const { AgentHub } = await import("../src/agents/hub.js");
  const { createSessionController } = await import("../src/ui/sessions.js");

  const home = await temporary(t);
  const allowedRoot = await realpath(await temporary(t));
  const projAlpha = path.join(allowedRoot, "creatorOS");
  await mkdir(path.join(projAlpha, ".git"), { recursive: true });

  const syncRes = autoSyncMesh("", home, new Set(["codex"]), "zh");
  assert.equal(syncRes.ok, true);
  const meshScriptPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");

  const mcpCalls = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-proj-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
        return;
      }
      mcpCalls.push(body.params);
      res.writeHead(200, { "content-type": "application/json" });
      if (body.params?.name === "agent_list") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { ok: true, projects: [{ name: "creatorOS", path: projAlpha }], discoveredSessions: [] } },
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { ok: true, project: body.params?.arguments?.project, cwd: projAlpha } },
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = server.address().port;

  const runMesh = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...args], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, LOCALMCP_URL: `http://127.0.0.1:${port}/mcp` },
    });
    return JSON.parse(stdout);
  };

  const projOut = await runMesh("projects");
  assert.equal(projOut.ok, true);
  assert.equal(projOut.count, 1);
  assert.equal(projOut.projects[0].name, "creatorOS");

  const dispOut = await runMesh("dispatch", "Start project work", "--project", "creatorOS", "--new-session");
  assert.equal(dispOut.ok, true);
  assert.equal(dispOut.project, "creatorOS");
  assert.equal(mcpCalls.at(-1).arguments.target, "auto");
  assert.equal(mcpCalls.at(-1).arguments.project, "creatorOS");
  assert.equal(mcpCalls.at(-1).arguments.new_session, true);

  // Hub + SessionController wiring
  const dispatchedArgs = [];
  const fakeProviders = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
        async dispatch(opts) {
          dispatchedArgs.push(opts);
          return { sessionId: "new-proj-sid", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          throw new Error("should not push existing session when new_session is requested");
        },
      },
    ],
  ]);
  const hub = new AgentHub({
    baseDir: path.join(home, "hub"),
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => [allowedRoot],
    resolveAllowedCwd: async (c) => path.resolve(c || allowedRoot),
    providers: fakeProviders,
  });
  const ctl = createSessionController({
    config: { state: { allowAgents: true, allowedRoots: [allowedRoot], disabledSessionEngines: [] }, resolveAllowedPath: async (p) => path.resolve(p) },
    agentHub: hub,
    homeDir: home,
  });
  t.after(() => ctl.close());

  const listing = ctl.listSessions();
  assert.ok(listing.projects.some((p) => p.name === "creatorOS"));

  const created = await ctl.createNewSession({ engine: "codex", project: "creatorOS", prompt: "Verify creatorOS", newSession: true });
  assert.equal(created.ok, true);
  assert.equal(path.resolve(dispatchedArgs[0].cwd).toLowerCase(), path.resolve(projAlpha).toLowerCase());
  assert.equal(created.task.sessionId, "new-proj-sid");
});

test("createOrRegisterAgentProject registers zero-session projects idempotently across all 10 engines and guards drive roots", async (t) => {
  const { createOrRegisterAgentProject, discoverAgentProjects, resolveDefaultCreateParent } = await import("../src/agents/projects.js");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

  const sandbox = await temporary(t);
  const home = path.join(sandbox, "home");
  const appData = path.join(sandbox, "appdata");
  const xdgConfig = path.join(sandbox, "xdg");
  const registryDir = path.join(sandbox, "registry");
  await mkdir(path.join(home, "Documents", "GitHub"), { recursive: true });
  const githubRoot = await realpath(path.join(home, "Documents", "GitHub"));
  await mkdir(registryDir, { recursive: true });

  // Prepare isolated config/storage fixtures for all engines
  const env = { ...process.env, APPDATA: appData, XDG_CONFIG_HOME: xdgConfig };
  const ideBase = (name) =>
    os.platform() === "win32"
      ? path.join(appData, name)
      : os.platform() === "darwin"
      ? path.join(home, "Library", "Application Support", name)
      : path.join(xdgConfig, name.toLowerCase());

  // Antigravity storage.json
  const agStorage = path.join(ideBase("Antigravity"), "User", "globalStorage", "storage.json");
  await mkdir(path.dirname(agStorage), { recursive: true });
  await writeFile(agStorage, JSON.stringify({ profileAssociations: { workspaces: {} }, openedPathsList: { entries: [] } }), "utf8");

  // Codex state + config.toml
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "gpt-5"\n', "utf8");

  // Claude .claude.json
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");

  // DSH storages/workspace.json (version 2)
  await mkdir(path.join(home, ".dsh", "storages"), { recursive: true });
  await writeFile(
    path.join(home, ".dsh", "storages", "workspace.json"),
    JSON.stringify({ version: 2, global: { initialized: true, workspaceIds: [] }, tables: { workspaces: {} } }),
    "utf8"
  );

  // WorkBuddy sqlite db
  await mkdir(path.join(home, ".workbuddy"), { recursive: true });
  const wbDbPath = path.join(home, ".workbuddy", "workbuddy.db");
  const wbDb = new DatabaseSync(wbDbPath);
  try {
    wbDb.exec("CREATE TABLE workspaces (path TEXT PRIMARY KEY, last_opened_at INTEGER NOT NULL);");
    wbDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, deleted_at INTEGER);");
  } finally {
    wbDb.close();
  }

  // Gemini, Cursor, Windsurf, ZCode, OpenCode dirs
  await mkdir(path.join(home, ".gemini"), { recursive: true });
  await mkdir(path.join(ideBase("Cursor"), "User", "globalStorage"), { recursive: true });
  await mkdir(ideBase("Windsurf"), { recursive: true });
  await mkdir(path.join(home, ".zcode"), { recursive: true });
  await mkdir(path.join(home, ".local", "share", "opencode"), { recursive: true });

  const rpcCalls = [];
  const fakeProviders = new Map([
    [
      "antigravity",
      {
        async registerWorkspace(dir) {
          rpcCalls.push({ engine: "antigravity", dir });
          return { ok: true, workspace: dir };
        },
      },
    ],
    [
      "dsh",
      {
        async registerWorkspace(dir) {
          rpcCalls.push({ engine: "dsh", dir });
          return { ok: true, updated: true, workspaceId: "dsh-rpc-ws-1" };
        },
      },
    ],
  ]);

  // Guard: resolveDefaultCreateParent avoids bare drive root when Documents/GitHub is available inside allowedRoots
  const safeParent = resolveDefaultCreateParent({
    homeDir: home,
    allowedRoots: [path.parse(home).root],
    defaultCwd: path.parse(home).root,
  });
  assert.equal(path.resolve(safeParent).toLowerCase(), path.resolve(githubRoot).toLowerCase());

  // 1. Create zero-session project with short name + git init
  const created = await createOrRegisterAgentProject({
    action: "create",
    project: "alpha-zero-proj",
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    defaultCwd: githubRoot,
    registryDir,
    providers: fakeProviders,
  });

  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.gitInitialized, true);
  const projPath = created.project.path;
  assert.equal(path.basename(projPath), "alpha-zero-proj");
  assert.equal(existsSync(path.join(projPath, ".git")), true);
  assert.equal(rpcCalls.length, 2);
  assert.equal(created.skippedEngines.length, 0);
  for (const expectedEng of [
    "antigravity",
    "codex",
    "claude",
    "dsh",
    "workbuddy",
    "gemini",
    "cursor",
    "windsurf",
    "zcode",
    "opencode",
  ]) {
    assert.ok(created.registeredEngines.some((r) => r.engine === expectedEng), `missing registration for ${expectedEng}`);
  }

  // Verify immediate visibility in discoverAgentProjects even with 0 sessions
  const discovered = discoverAgentProjects({
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    registryDir,
  });
  const projEntry = discovered.find((p) => p.name === "alpha-zero-proj");
  assert.ok(projEntry);
  assert.equal(projEntry.sessionCount, 0);
  for (const expectedEng of ["antigravity", "codex", "claude", "dsh", "workbuddy", "gemini", "cursor", "windsurf", "zcode", "opencode"]) {
    assert.ok(projEntry.engines.includes(expectedEng), `discoverAgentProjects missing ${expectedEng}`);
  }

  // Verify on-disk persistence formats
  const codexState = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.equal(Object.keys(codexState["local-projects"]).length, 1);
  assert.equal(codexState["project-order"].length, 1);
  assert.equal(codexState["electron-saved-workspace-roots"].length, 1);
  const codexToml = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[projects\."/);
  assert.match(codexToml, /trust_level = "trusted"/);

  const dshWs = JSON.parse(await readFile(path.join(home, ".dsh", "storages", "workspace.json"), "utf8"));
  assert.equal(dshWs.global.workspaceIds.length, 1);
  assert.equal(Object.keys(dshWs.tables.workspaces).length, 1);

  const wbCheck = new DatabaseSync(wbDbPath, { readOnly: true });
  try {
    const rows = wbCheck.prepare("SELECT path FROM workspaces").all();
    assert.equal(rows.length, 1);
  } finally {
    wbCheck.close();
  }

  // 2. Re-register idempotency check
  const reRegistered = await createOrRegisterAgentProject({
    action: "register",
    project: projPath,
    homeDir: home,
    env,
    allowedRoots: [githubRoot],
    defaultCwd: githubRoot,
    registryDir,
    providers: fakeProviders,
  });
  assert.equal(reRegistered.ok, true);
  assert.equal(reRegistered.created, false);

  const codexStateAfter = JSON.parse(await readFile(path.join(home, ".codex", ".codex-global-state.json"), "utf8"));
  assert.equal(Object.keys(codexStateAfter["local-projects"]).length, 1);
  const codexTomlAfter = await readFile(path.join(home, ".codex", "config.toml"), "utf8");
  assert.equal((codexTomlAfter.match(/\[projects\./g) || []).length, 1);

  const dshWsAfter = JSON.parse(await readFile(path.join(home, ".dsh", "storages", "workspace.json"), "utf8"));
  assert.equal(dshWsAfter.global.workspaceIds.length, 1);
  assert.equal(Object.keys(dshWsAfter.tables.workspaces).length, 1);
});

test("agent_project MCP tool, agent_dispatch create_project, /api/ui/projects/create, and mesh.mjs projects create/register work end to end", async (t) => {
  const { createUiRouter } = await import("../src/ui/api.js");
  const { autoSyncMesh } = await import("../src/core/mesh.js");

  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspaceRaw = path.join(dir, "workspace");
  const outsideDir = path.join(dir, "outside");
  await mkdir(home, { recursive: true });
  await mkdir(workspaceRaw, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const allowedRoot = await realpath(workspaceRaw);
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(
    path.join(home, ".codex", ".codex-global-state.json"),
    JSON.stringify({ "local-projects": {}, "project-order": [], "electron-saved-workspace-roots": [] }),
    "utf8"
  );
  await writeFile(path.join(home, ".claude.json"), JSON.stringify({ projects: {} }), "utf8");

  const config = createRuntimeConfig({
    cwd: allowedRoot,
    env: {
      SECRET_KEY: "proj-tool-secret-9999",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: allowedRoot,
      ALLOW_AGENTS: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const dispatched = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true, foregroundPush: false, queueSupported: false }),
        async dispatch(opts) {
          dispatched.push(opts);
          return { sessionId: "proj-created-sess-1", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          return { delivered: true, transport: "codex_exec" };
        },
      },
    ],
  ]);

  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (candidate, opts = {}) =>
      config.resolveAllowedPath(candidate || config.state.allowedRoots[0] || ".", { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers,
  });

  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  const secretChars = JSON.stringify(registry.descriptorsFor({ kind: "secret-key" })).length;
  assert.ok(secretChars < 16000, `Expected slimmed tools/list < 16000 chars with agent_project, got ${secretChars}`);

  // 1. agent_project create -> list -> register
  const createRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "create", project: "mcp-alpha", engines: ["codex", "claude"] },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(createRes.isError, undefined);
  assert.equal(createRes.structuredContent.ok, true);
  assert.equal(createRes.structuredContent.created, true);
  assert.equal(createRes.structuredContent.gitInitialized, true);
  const createdAlphaPath = createRes.structuredContent.project.path;
  assert.equal(existsSync(path.join(createdAlphaPath, ".git")), true);

  const listRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "list", query: "mcp-alpha", engine: "codex" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(listRes.isError, undefined);
  assert.equal(listRes.structuredContent.count, 1);
  assert.equal(listRes.structuredContent.projects[0].name, "mcp-alpha");

  // 2. Whitelist boundary guard
  const outsideRes = await registry.callTool(
    {
      params: {
        name: "agent_project",
        arguments: { action: "create", project: "evil-app", parent_dir: outsideDir },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(outsideRes.isError, true);

  // 3. agent_dispatch fails when project missing & create_project=false, succeeds when create_project=true
  const missingDispatch = await registry.callTool(
    {
      params: {
        name: "agent_dispatch",
        arguments: { engine: "codex", project: "brand-new-chat-proj", prompt: "init" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(missingDispatch.isError, true);

  const autoCreateDispatch = await registry.callTool(
    {
      params: {
        name: "agent_dispatch",
        arguments: { engine: "codex", project: "brand-new-chat-proj", create_project: true, prompt: "hello project" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(autoCreateDispatch.isError, undefined);
  assert.equal(autoCreateDispatch.structuredContent.project, "brand-new-chat-proj");
  assert.equal(existsSync(path.join(autoCreateDispatch.structuredContent.cwd, ".git")), true);
  assert.equal(path.basename(dispatched[0].cwd), "brand-new-chat-proj");

  // 4. /api/ui/projects/create & /api/ui/projects via UI router
  const uiRouter = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());
  const uiServer = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    void uiRouter.handle(req, res, url);
  });
  await new Promise((r) => uiServer.listen(0, "127.0.0.1", r));
  t.after(() => uiServer.close());
  const uiOrigin = `http://127.0.0.1:${uiServer.address().port}`;

  const uiCreateRes = await fetch(`${uiOrigin}/api/ui/projects/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "ui-born-app", git_init: false }),
  });
  assert.equal(uiCreateRes.status, 200);
  const uiCreateJson = await uiCreateRes.json();
  assert.equal(uiCreateJson.ok, true);
  assert.equal(uiCreateJson.gitInitialized, false);
  assert.equal(uiCreateJson.project.name, "ui-born-app");

  const uiListRes = await fetch(`${uiOrigin}/api/ui/projects`);
  assert.equal(uiListRes.status, 200);
  const uiListJson = await uiListRes.json();
  assert.ok(uiListJson.projects.some((p) => p.name === "ui-born-app"));

  // 5. mesh.mjs projects create/register + dispatch --create-project
  autoSyncMesh("", home, new Set(["codex"]), "zh");
  const meshScriptPath = path.join(home, ".agents", "skills", "localmcp-mesh", "mesh.mjs");
  const rpcCalls = [];
  const rpcServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mesh-proj-cli-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
        return;
      }
      rpcCalls.push(body.params);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true, echoedTool: body.params?.name } } }));
    });
  });
  await new Promise((r) => rpcServer.listen(0, "127.0.0.1", r));
  t.after(() => rpcServer.close());
  const runMesh = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [meshScriptPath, ...args], {
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, LOCALMCP_URL: `http://127.0.0.1:${rpcServer.address().port}/mcp` },
    });
    return JSON.parse(stdout);
  };

  await runMesh("projects", "create", "cli-app", "--parent", allowedRoot, "--engines", "codex,claude", "--no-git");
  assert.equal(rpcCalls.at(-1).name, "agent_project");
  assert.deepEqual(rpcCalls.at(-1).arguments, {
    action: "create",
    project: "cli-app",
    parent_dir: allowedRoot,
    engines: ["codex", "claude"],
    git_init: false,
  });

  await runMesh("projects", "register", createdAlphaPath, "--engines", "dsh");
  assert.equal(rpcCalls.at(-1).name, "agent_project");
  assert.deepEqual(rpcCalls.at(-1).arguments, {
    action: "register",
    project: createdAlphaPath,
    engines: ["dsh"],
  });

  await runMesh("dispatch", "Start work", "--project", "cli-new", "--create-project", "--no-git");
  assert.equal(rpcCalls.at(-1).name, "agent_dispatch");
  assert.equal(rpcCalls.at(-1).arguments.create_project, true);
  assert.equal(rpcCalls.at(-1).arguments.git_init, false);
});

test("localmcp_info & computer_status expose mcpRuntime code hashes, reloadRequired, upgradeInfo, and auto_update policy guards", async (t) => {
  const tempRoot = await temporary(t);
  const appCopy = path.join(tempRoot, "app");
  const dataDir = path.join(tempRoot, "data");
  await mkdir(dataDir, { recursive: true });
  await cp(path.join(root, "src"), path.join(appCopy, "src"), { recursive: true });
  await cp(path.join(root, "package.json"), path.join(appCopy, "package.json"));

  const config = createRuntimeConfig({
    cwd: dataDir,
    codeRootDir: appCopy,
    env: { SECRET_KEY: "self-update-policy-test-key", CONNECTION_MODE: "local", UI_LANGUAGE: "en" },
  });
  const auth = createAuthService({ config });
  const registry = createToolRegistry({
    config,
    auth,
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dataDir, "tasks"), defaultCwd: dataDir, providers: new Map() }),
  });

  // 1. Initial mcpRuntime has matching loadedCodeHash & diskCodeHash, reloadRequired === false
  const authCtx = { kind: "secret-key", caller: { id: "codex:unit-test", clientName: "codex" } };
  const status0 = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.ok(status0.mcpRuntime);
  assert.equal(status0.mcpRuntime.version, config.state.version);
  assert.ok(status0.mcpRuntime.loadedAt);
  assert.ok(status0.mcpRuntime.loadedCodeHash.length === 16);
  assert.equal(status0.mcpRuntime.diskCodeHash, status0.mcpRuntime.loadedCodeHash);
  assert.equal(status0.mcpRuntime.reloadRequired, false);
  assert.ok(status0.mcpRuntime.toolCount >= 23);
  assert.ok(status0.mcpRuntime.toolsHash.length === 16);
  assert.equal(status0.update.autoUpdate, true);
  assert.equal(status0.update.hasUpdate, false);

  // 2. Default localmcp_info action returns action="info", mcpRuntime + upgradeInfo + key-free links without network
  const selfStatus0 = (await registry.callTool({ params: { name: "localmcp_info", arguments: {} } }, authCtx)).structuredContent;
  assert.equal(selfStatus0.action, "info");
  assert.equal(selfStatus0.mcpRuntime.reloadRequired, false);
  assert.equal(selfStatus0.upgradeInfo.autoUpdate, true);
  assert.equal(selfStatus0.upgradeInfo.currentVersion, config.state.version);
  assert.ok(selfStatus0.workbenchUrl.includes("/remote/chat"));
  assert.ok(selfStatus0.sessionUrlTemplate.includes("/{engine}/session/{sessionId}"));

  // 3. Modifying src/ on disk flips diskCodeHash & reloadRequired === true immediately
  await writeFile(
    path.join(appCopy, "src", "core", "protocol.js"),
    (await readFile(path.join(appCopy, "src", "core", "protocol.js"), "utf8")) + "\n// disk modification marker\n"
  );
  const statusDirty = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.notEqual(statusDirty.mcpRuntime.diskCodeHash, statusDirty.mcpRuntime.loadedCodeHash);
  assert.equal(statusDirty.mcpRuntime.reloadRequired, true);

  // 4. Persisting auto_update=false in standalone mode survives info & computer_status
  const cfgRes = (
    await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "configure", auto_update: false } } }, authCtx)
  ).structuredContent;
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.configured, true);
  assert.equal(cfgRes.autoUpdate, false);
  assert.equal(cfgRes.upgradeInfo.autoUpdate, false);

  const statusAfterDisable = (await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)).structuredContent;
  assert.equal(statusAfterDisable.update.autoUpdate, false);

  // 5. Desktop Supervisor IPC: check surfaces i18n notes & hot mode/bytes, configure persists desktop-settings.json, and guards block silent/unforced apply
  const fakeBinBytes = Buffer.alloc(128 * 1024, 0x55);
  const fakeSha = createHash("sha256").update(fakeBinBytes).digest("hex");

  let mockOrigin = "";
  const mockSrv = createHttpServer((req, res) => {
    if (req.url === "/version.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "9.8.7",
          notes: ["中文更新说明"],
          notesI18n: {
            zh: ["中文更新说明"],
            en: ["English release notes"],
            ja: ["日本語リリースノート"],
          },
          releasePage: `${mockOrigin}/release`,
          downloads: {
            winSetup: `${mockOrigin}/LocalMCP-9.8.7-win-x64.msi`,
            macZip: `${mockOrigin}/LocalMCP-9.8.7-mac-arm64.zip`,
            checksums: `${mockOrigin}/SHA256SUMS.txt`,
          },
        })
      );
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${fakeSha}  LocalMCP-9.8.7-win-x64.msi\n${fakeSha}  LocalMCP-9.8.7-mac-arm64.zip\n`);
      return;
    }
    if (req.url === "/LocalMCP-9.8.7-win-x64.msi" || req.url === "/LocalMCP-9.8.7-mac-arm64.zip") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(fakeBinBytes.length) });
      if (req.method === "HEAD") res.end();
      else res.end(fakeBinBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  t.after(() => {
    mockSrv.closeAllConnections?.();
    mockSrv.close();
  });
  mockOrigin = `http://127.0.0.1:${mockSrv.address().port}`;

  const desktopDataDir = path.join(tempRoot, "desktop-data");
  const fakeHome = path.join(tempRoot, "home");
  await mkdir(fakeHome, { recursive: true });
  const manager = new RuntimeManager(appCopy, {
    dataDir: desktopDataDir,
    homedir: fakeHome,
    isBundled: true,
    mode: "installed",
    updateSources: [`${mockOrigin}/version.json`],
    allowLoopbackPatchForTests: true,
  });
  await symlink(path.join(root, "node_modules"), path.join(appCopy, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  manager.nodeBinary = process.execPath;
  manager.saveSettings({ connectionMode: "local", language: "en", allowedRoots: [desktopDataDir] });

  const autoUpdateEvents = [];
  manager.on("auto-update-changed", (val) => autoUpdateEvents.push(val));

  try {
    const state = await manager.startSession();
    assert.equal(state.phase, "connected", state.errorMessage);
    const mcpUrl = `http://127.0.0.1:${state.sessionPort}/mcp`;
    const postMcp = async (method, params = {}) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return await res.json();
    };

    const checkBody = (await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "check" } })).result.structuredContent;
    assert.equal(checkBody.upgradeInfo.latestVersion, "9.8.7");
    assert.equal(checkBody.upgradeInfo.hasUpdate, true);
    assert.equal(checkBody.upgradeInfo.updateMode, "full");
    assert.equal(checkBody.upgradeInfo.expectedBytes, fakeBinBytes.length);
    assert.deepEqual(checkBody.upgradeInfo.notes, ["English release notes"]);
    assert.deepEqual(checkBody.upgradeInfo.notesI18n.ja, ["日本語リリースノート"]);
    assert.equal(checkBody.upgradeInfo.autoUpdate, true);

    // Non-blocking info & computer_status reflect cached update without hitting mockSrv again
    const cachedStatus = (await postMcp("tools/call", { name: "localmcp_info", arguments: {} })).result.structuredContent;
    assert.equal(cachedStatus.action, "info");
    assert.equal(cachedStatus.upgradeInfo.latestVersion, "9.8.7");
    const csCached = (await postMcp("tools/call", { name: "computer_status", arguments: {} })).result.structuredContent;
    assert.equal(csCached.update.hasUpdate, true);
    assert.equal(csCached.update.latestVersion, "9.8.7");
    assert.deepEqual(csCached.update.notes, ["English release notes"]);

    // Disable auto_update via localmcp_info(configure)
    const disableRes = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "configure", auto_update: false } })
    ).result.structuredContent;
    assert.equal(disableRes.configured, true);
    assert.equal(disableRes.autoUpdate, false);
    assert.equal(manager.settings.autoUpdate, false);
    assert.deepEqual(autoUpdateEvents, [false]);
    const persistedSettings = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    assert.equal(persistedSettings.autoUpdate, false);

    // Silent background prepare is skipped when autoUpdate=false
    const silentSkip = await manager.prepareFullUpdateIfCompatible({ silent: true });
    assert.equal(silentSkip.mode, "skipped");
    assert.equal(silentSkip.reason, "auto_update_disabled");

    // Unforced apply is blocked when autoUpdate=false
    const blockedApply = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "apply" } })
    ).result.structuredContent;
    assert.equal(blockedApply.ok, false);
    assert.equal(blockedApply.blocked, true);
    assert.equal(blockedApply.requiresForce, true);
    assert.equal(blockedApply.reason, "auto_update_disabled");

    // Re-enable auto_update, then modify disk src/ -> silent stage & unforced apply are blocked by local_code_modified guard
    await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "configure", auto_update: true } });
    assert.equal(manager.settings.autoUpdate, true);
    await writeFile(
      path.join(appCopy, "src", "core", "protocol.js"),
      (await readFile(path.join(appCopy, "src", "core", "protocol.js"), "utf8")) + "\n// local custom patch\n"
    );
    const silentLocalSkip = await manager.prepareFullUpdateIfCompatible({ silent: true });
    assert.equal(silentLocalSkip.mode, "skipped");
    assert.equal(silentLocalSkip.reason, "local_code_modified");

    const blockedLocalApply = (
      await postMcp("tools/call", { name: "localmcp_info", arguments: { action: "apply" } })
    ).result.structuredContent;
    assert.equal(blockedLocalApply.ok, false);
    assert.equal(blockedLocalApply.blocked, true);
    assert.equal(blockedLocalApply.requiresForce, true);
    assert.equal(blockedLocalApply.reason, "local_code_modified_reload_required");
  } finally {
    await manager.dispose();
  }
});

test("localmcp_info(action='reload') preserves tunnel & port, refreshes localmcp-mesh, declares tools.listChanged, and pushes SSE notification", async (t) => {
  const tempRoot = await temporary(t);
  const appCopy = path.join(tempRoot, "app");
  const dataDir = path.join(tempRoot, "data");
  const fakeHome = path.join(tempRoot, "home");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
  await cp(path.join(root, "src"), path.join(appCopy, "src"), { recursive: true });
  await cp(path.join(root, "package.json"), path.join(appCopy, "package.json"));
  await symlink(path.join(root, "node_modules"), path.join(appCopy, "node_modules"), process.platform === "win32" ? "junction" : "dir");

  const manager = new RuntimeManager(appCopy, {
    dataDir,
    homedir: fakeHome,
    isBundled: true,
    mode: "installed",
  });
  manager.nodeBinary = process.execPath;
  manager.saveSettings({
    connectionMode: "tunnel",
    language: "zh",
    primarySkillDir: path.join(fakeHome, ".agents", "skills"),
    allowedRoots: [dataDir],
  });
  const port = await manager.pickFreePort();
  manager.sessionPort = port;
  manager.sessionSecret = manager.settings.persistedSecretKey;
  manager.publicOrigin = "https://reload-tunnel-preserved.trycloudflare.com";
  manager.phase = "connected";
  manager.writeSessionEnvFile(port, manager.sessionSecret);

  try {
    await manager.spawnBackend(manager.generation, port);
    const oldPid = manager.backendChild?.pid;
    assert.ok(oldPid);
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const baseHeaders = {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    // 1. initialize declares capabilities.tools.listChanged: true and returns Mcp-Session-Id
    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "ReloadTester", version: "1.0.0", sessionId: "reload-sse-1" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid);
    const initJson = await initRes.json();
    assert.equal(initJson.result.capabilities?.tools?.listChanged, true);

    // Also verify modern server/discover declares listChanged: true
    const discoverRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    assert.equal(discoverRes.status, 200);
    assert.equal((await discoverRes.json()).result.capabilities?.tools?.listChanged, true);

    // 2. GET /mcp without Mcp-Session-Id still returns 405; with valid Mcp-Session-Id opens SSE stream
    assert.equal((await fetch(mcpUrl, { headers: baseHeaders })).status, 405);
    const sseCtrl = new AbortController();
    t.after(() => sseCtrl.abort());
    const sseRes = await fetch(mcpUrl, {
      method: "GET",
      headers: {
        "x-secret-key": manager.sessionSecret,
        accept: "text/event-stream",
        "mcp-session-id": sid,
      },
      signal: sseCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(String(sseRes.headers.get("content-type") || "").includes("text/event-stream"));

    const sseNotifications = [];
    const sseReader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
    const readSseLoop = (async () => {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          buf += value;
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop() || "";
          for (const frame of frames) {
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("data:")) {
                try {
                  sseNotifications.push(JSON.parse(line.slice(5).trim()));
                } catch {}
              }
            }
          }
        }
      } catch {}
    })();

    // 3. Modify disk src/ -> reloadRequired becomes true
    await writeFile(
      path.join(appCopy, "src", "tools", "system.js"),
      (await readFile(path.join(appCopy, "src", "tools", "system.js"), "utf8")) + "\n// hot reload marker\n"
    );
    const preReloadRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "info" } } }),
    });
    const preReload = (await preReloadRes.json()).result.structuredContent;
    assert.equal(preReload.mcpRuntime.reloadRequired, true);
    assert.equal(preReload.mcpRuntime.callerIdentity.id, "ReloadTester:reload-sse-1");

    // 4. Call localmcp_info(action="reload") -> returns reloading: true immediately, sends notifications/tools/list_changed, restarts child on same port & tunnel, refreshes localmcp-mesh
    const reloadCallRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...baseHeaders, "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "reload" } } }),
    });
    assert.equal(reloadCallRes.status, 200);
    const reloadBody = (await reloadCallRes.json()).result.structuredContent;
    assert.equal(reloadBody.ok, true);
    assert.equal(reloadBody.reloading, true);
    assert.equal(reloadBody.tunnelPreserved, true);
    assert.equal(reloadBody.connectorUrlUnchanged, true);
    assert.equal(reloadBody.port, port);

    // Wait for SSE notification and child process swap
    const deadline = Date.now() + 10000;
    let postReload = null;
    while (Date.now() < deadline) {
      await delay(150);
      if (manager.backendChild?.pid && manager.backendChild.pid !== oldPid && !manager.backendHotSwapping) {
        try {
          const r = await fetch(mcpUrl, {
            method: "POST",
            headers: { ...baseHeaders, "mcp-session-id": sid },
            body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "localmcp_info", arguments: { action: "info" } } }),
          });
          if (r.ok) {
            postReload = (await r.json()).result.structuredContent;
            if (postReload?.mcpRuntime?.reloadRequired === false) break;
          }
        } catch {}
      }
    }

    assert.ok(sseNotifications.some((n) => n.method === "notifications/tools/list_changed"), "SSE stream must receive notifications/tools/list_changed");
    assert.ok(postReload, "New backend should be reachable on the same port after reload");
    assert.notEqual(manager.backendChild?.pid, oldPid);
    assert.equal(postReload.mcpRuntime.reloadRequired, false);
    assert.equal(postReload.mcpRuntime.callerIdentity.id, "ReloadTester:reload-sse-1");
    assert.equal(manager.sessionPort, port);
    assert.equal(manager.publicOrigin, "https://reload-tunnel-preserved.trycloudflare.com");

    // Verify localmcp-mesh SKILL.md & agents/openai.yaml were refreshed
    const meshSkillMd = await readFile(path.join(fakeHome, ".agents", "skills", "localmcp-mesh", "SKILL.md"), "utf8");
    const meshYaml = await readFile(path.join(fakeHome, ".agents", "skills", "localmcp-mesh", "agents", "openai.yaml"), "utf8");
    assert.ok(meshSkillMd.includes("localmcp-mesh"));
    assert.ok(meshYaml.includes(`http://127.0.0.1:${port}/mcp`));

    sseCtrl.abort();
    await readSseLoop;
  } finally {
    await manager.dispose();
  }
});

test("desktop performance profile: hardware detection, GPU crash fallback guard, liteUiMode persistence, and zero-motion static invariants", async (t) => {
  const perfProfile = (await import("../desktop/perf-profile.cjs")).default;
  const { RuntimeManager } = (await import("../desktop/runtime-manager.cjs")).default;

  const capable = perfProfile.detectHardwareProfile({
    cpus: 16,
    totalmem: 24 * 1024 ** 3,
    env: { SESSIONNAME: "Console" },
    platform: "win32",
    gpuFallbackActive: false,
    gpuFeatureStatus: { gpu_compositing: "enabled" },
  });
  assert.equal(capable.autoLiteRecommended, false);
  assert.equal(capable.hardwareAccelerated, true);
  assert.deepEqual(capable.reasons, []);
  assert.equal(perfProfile.resolveEffectiveLiteMode("auto", capable), false);
  assert.equal(perfProfile.resolveEffectiveLiteMode("on", capable), true);
  assert.equal(perfProfile.resolveEffectiveLiteMode("off", capable), false);

  const lowCpuMemRdp = perfProfile.detectHardwareProfile({
    cpus: 4,
    totalmem: 8 * 1024 ** 3,
    env: { SESSIONNAME: "RDP-Tcp#2" },
    platform: "win32",
    gpuFallbackActive: false,
    gpuFeatureStatus: { gpu_compositing: "disabled_software" },
  });
  assert.equal(lowCpuMemRdp.autoLiteRecommended, true);
  assert.equal(lowCpuMemRdp.hardwareAccelerated, false);
  assert.deepEqual(lowCpuMemRdp.reasons, ["low_cpu", "low_mem", "rdp", "gpu_fallback"]);
  assert.equal(perfProfile.resolveEffectiveLiteMode("auto", lowCpuMemRdp), true);
  assert.equal(perfProfile.resolveEffectiveLiteMode("off", lowCpuMemRdp), false);

  const tmpDir = await temporary(t);
  const gpuStatePath = perfProfile.getGpuFallbackStatePath(tmpDir);
  const t0 = 1_700_000_000_000;
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0).fallbackActive, false);
  const firstCrash = perfProfile.recordGpuCrash(gpuStatePath, { reason: "crashed" }, t0);
  assert.equal(firstCrash.fallbackActive, false);
  assert.equal(firstCrash.crashes.length, 1);
  const secondCrash = perfProfile.recordGpuCrash(gpuStatePath, { reason: "crashed" }, t0 + 5000);
  assert.equal(secondCrash.fallbackActive, true);
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0 + 10000).fallbackActive, true);
  assert.equal(
    perfProfile.readGpuFallbackState(gpuStatePath, t0 + perfProfile.GPU_FALLBACK_EXPIRY_MS + 60_000).fallbackActive,
    false
  );
  perfProfile.clearGpuCrashState(gpuStatePath);
  assert.equal(perfProfile.readGpuFallbackState(gpuStatePath, t0 + 10000).fallbackActive, false);

  const rmDir = await temporary(t);
  const rm = new RuntimeManager(root, { bundledAppDir: root, dataDir: rmDir, mode: "dev" });
  rm.setPerformanceContext(capable);
  assert.equal(rm.getSnapshot().settings.liteUiMode, "auto");
  assert.equal(rm.getSnapshot().performance.liteEffective, false);
  rm.saveSettings({ liteUiMode: "on" });
  assert.equal(rm.getSnapshot().settings.liteUiMode, "on");
  assert.equal(rm.getSnapshot().performance.liteEffective, true);
  rm.setPerformanceContext(lowCpuMemRdp);
  rm.saveSettings({ liteUiMode: "auto" });
  assert.equal(rm.getSnapshot().performance.liteEffective, true);
  await rm.dispose();

  assert.equal(perfProfile.computeAdaptiveZoomFactor(880, 560), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(1280, 760), 1);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(1920, 1032), 1.25);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(2048, 1104), 1.35);
  assert.equal(perfProfile.computeAdaptiveZoomFactor(2560, 1392), 1.45);
  assert.deepEqual(perfProfile.normalizeWindowBounds({ x: 100.4, y: 50.6, width: 1024, height: 700 }), {
    x: 100,
    y: 51,
    width: 1024,
    height: 700,
  });
  assert.equal(perfProfile.normalizeWindowBounds({ x: 0, y: 0, width: 300, height: 200 }), null);

  const winStateDir = await temporary(t);
  const rmWin = new RuntimeManager(root, { bundledAppDir: root, dataDir: winStateDir, mode: "dev" });
  rmWin.saveSettings({
    windowMaximized: true,
    windowBounds: { x: 120, y: 80, width: 1100, height: 720 },
  });
  await rmWin.dispose();
  const rmWinReloaded = new RuntimeManager(root, { bundledAppDir: root, dataDir: winStateDir, mode: "dev" });
  assert.equal(rmWinReloaded.settings.windowMaximized, true);
  assert.deepEqual(rmWinReloaded.settings.windowBounds, { x: 120, y: 80, width: 1100, height: 720 });
  await rmWinReloaded.dispose();

  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.doesNotMatch(mainSrc, /^\s*app\.disableHardwareAcceleration\(\);/m);
  const startupSwitchIdx = mainSrc.indexOf("applyChromiumStartupSwitches(app,");
  const whenReadyIdx = mainSrc.indexOf("app.whenReady()");
  assert.ok(startupSwitchIdx > 0 && whenReadyIdx > startupSwitchIdx, "applyChromiumStartupSwitches must run before app.whenReady()");
  assert.doesNotMatch(mainSrc, /win\.on\(["']will-move["']/);
  assert.doesNotMatch(mainSrc, /hookWindowMessage\(0x0231/);
  assert.match(mainSrc, /win\.on\(["']maximize["']/);
  assert.match(mainSrc, /win\.on\(["']unmaximize["']/);
  assert.match(mainSrc, /win\.on\(["']moved["']/);
  assert.match(mainSrc, /setZoomFactor\(/);
  assert.match(mainSrc, /persistWindowState/);
  assert.match(perfProfile.DISABLED_CHROMIUM_FEATURES, /CalculateNativeWinOcclusion/);
  assert.match(mainSrc, /titleBarStyle:\s*isMac\s*\?\s*["']hiddenInset["']\s*:\s*["']hidden["']/);
  assert.match(mainSrc, /transparent:\s*false/);
  assert.match(mainSrc, /spellcheck:\s*false/);
  assert.match(mainSrc, /reclaimMemoryAfterWindowClosed/);
  assert.match(mainSrc, /child-process-gone/);

  const createSwitchStubApp = () => {
    const switches = [];
    let hwDisabled = false;
    return {
      switches,
      get hwDisabled() {
        return hwDisabled;
      },
      disableHardwareAcceleration() {
        hwDisabled = true;
      },
      commandLine: {
        appendSwitch(name, value) {
          switches.push(value === undefined ? [name] : [name, value]);
        },
      },
    };
  };

  const winDefaultApp = createSwitchStubApp();
  const winDefaultPerf = perfProfile.applyChromiumStartupSwitches(winDefaultApp, {
    userDataDir: tmpDir,
    env: {},
    platform: "win32",
  });
  assert.equal(winDefaultPerf.directCompositionDisabled, true);
  assert.equal(winDefaultApp.hwDisabled, false);
  assert.ok(winDefaultApp.switches.some(([k]) => k === "disable-direct-composition"));
  assert.ok(winDefaultApp.switches.some(([k]) => k === "enable-gpu-rasterization"));

  const winOverrideApp = createSwitchStubApp();
  const winOverridePerf = perfProfile.applyChromiumStartupSwitches(winOverrideApp, {
    userDataDir: tmpDir,
    env: { LOCAL_MCP_ENABLE_DIRECT_COMPOSITION: "1" },
    platform: "win32",
  });
  assert.equal(winOverridePerf.directCompositionDisabled, false);
  assert.equal(winOverrideApp.hwDisabled, false);
  assert.equal(winOverrideApp.switches.some(([k]) => k === "disable-direct-composition"), false);

  for (const nonWin of ["darwin", "linux"]) {
    const nonWinApp = createSwitchStubApp();
    const nonWinPerf = perfProfile.applyChromiumStartupSwitches(nonWinApp, {
      userDataDir: tmpDir,
      env: {},
      platform: nonWin,
    });
    assert.equal(nonWinPerf.directCompositionDisabled, false);
    assert.equal(nonWinApp.switches.some(([k]) => k === "disable-direct-composition"), false);
  }

  for (const rel of [
    "desktop/renderer-src/App.jsx",
    "desktop/renderer-src/QuickGuideModal.jsx",
    "desktop/renderer-src/components/ui/dialog.jsx",
  ]) {
    const src = await readFile(path.join(root, rel), "utf8");
    assert.doesNotMatch(src, /framer-motion/, `${rel} must not import framer-motion`);
    assert.doesNotMatch(src, /backdrop-blur/, `${rel} must not use backdrop-blur`);
  }

  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /state\.updateInfo\?\.hasUpdate\s*&&\s*localizedNotes\.length\s*>\s*0/);
  assert.match(appSrc, /function PerfHud/);
  assert.match(appSrc, /localmcp:perf-pause/);
  assert.match(appSrc, /classList\.toggle\(["']perf-hidden["'],\s*!visible\)/);
  const sessionClockBlock = appSrc.match(/const SessionClock = React\.memo\([\s\S]*?\n\}\);/)?.[0] || "";
  assert.ok(sessionClockBlock.length > 0, "SessionClock definition should exist");
  assert.match(sessionClockBlock, /perf-hidden/);
  assert.match(sessionClockBlock, /e\?\.detail\?\.visible/);
  assert.doesNotMatch(sessionClockBlock, /perf-paused|e\?\.detail\?\.paused/);
  assert.doesNotMatch(appSrc, /setProperty\(["']--sx["']/);

  const cssSrc = await readFile(path.join(root, "desktop", "renderer-src", "styles.css"), "utf8");
  assert.doesNotMatch(cssSrc, /#root\s*\{[^}]*app-region:\s*no-drag/s);
  assert.doesNotMatch(cssSrc, /\bwill-change\s*:/);
  assert.match(cssSrc, /\.win-dragbar\s*\{[^}]*order:\s*-1/s);
  assert.match(cssSrc, /--hg-core-size:\s*clamp\(/);
  assert.match(cssSrc, /\.hg-page-flow\s*\{/);

  const hotUpdater = (await import("../desktop/hot-updater.cjs")).default;
  const dupRoot = await temporary(t);
  const fakeLocalAppData = path.join(dupRoot, "Local");
  const fakeExeDir = path.join(fakeLocalAppData, "Programs", "LocalMCP");
  const fakeExe = path.join(fakeExeDir, "LocalMCP.exe");
  const fakeDesktop = path.join(dupRoot, "Desktop");
  const fakeStart = path.join(dupRoot, "StartMenu");
  await mkdir(fakeExeDir, { recursive: true });
  await mkdir(fakeDesktop, { recursive: true });
  await mkdir(fakeStart, { recursive: true });
  await writeFile(fakeExe, "stub", "utf8");
  const validLnk = path.join(fakeDesktop, "本地智控.lnk");
  const dupLnk = path.join(fakeDesktop, "本地智控 (2).lnk");
  const otherLnk = path.join(fakeDesktop, "OtherApp (2).lnk");
  await writeFile(validLnk, "valid", "utf8");
  await writeFile(dupLnk, "dup-msi", "utf8");
  await writeFile(otherLnk, "other", "utf8");
  const fakeShell = {
    readShortcutLink(p) {
      if (p === validLnk) return { target: fakeExe };
      if (p === dupLnk) return { target: "" };
      return { target: "C:\\Windows\\notepad.exe" };
    },
    writeShortcutLink(p) {
      return Boolean(p);
    },
  };
  const healRes = hotUpdater.healWindowsInstalledShortcuts({
    execPath: fakeExe,
    platform: "win32",
    env: { LOCALAPPDATA: fakeLocalAppData, USERPROFILE: dupRoot, APPDATA: dupRoot },
    shellApi: fakeShell,
    dirs: { userDesktopDir: fakeDesktop, userProgramsDir: fakeStart, publicDesktopDir: path.join(dupRoot, "PubD"), publicProgramsDir: path.join(dupRoot, "PubS") },
  });
  assert.equal(healRes.healed, true);
  assert.equal(healRes.removedDuplicates.includes(dupLnk), true);
  assert.equal(existsSync(dupLnk), false);
  assert.equal(existsSync(validLnk), true);
  assert.equal(existsSync(otherLnk), true);
});

test("Antigravity CreateConversation binds v2 projectId, populates planModel fallback, and blocks bare model-less SendUserCascadeMessage", async (t) => {
  const { createAntigravityAdapter, readAntigravityDefaultPlanModel } = await import("../src/agents/providers.js");
  const {
    discoverAgentProjects,
    readAntigravityConfigProjects,
    resolveAntigravityProjectId,
    toAntigravityWorkspaceUri,
  } = await import("../src/agents/projects.js");

  const home = await temporary(t);
  const projGit = await realpath(await temporary(t));
  const projPlain = await realpath(await temporary(t));
  const projUnregistered = await realpath(await temporary(t));

  const projectsDir = path.join(home, ".gemini", "config", "projects");
  await mkdir(projectsDir, { recursive: true });
  const gitProjectId = "11111111-2222-3333-4444-555555555555";
  const plainProjectId = "66666666-7777-8888-9999-aaaaaaaaaaaa";

  await writeFile(
    path.join(projectsDir, `${gitProjectId}.json`),
    JSON.stringify({
      id: gitProjectId,
      name: "git-proj",
      projectResources: {
        resources: [{ gitFolder: { folderUri: toAntigravityWorkspaceUri(projGit), defaultBranch: "main" } }],
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, `${plainProjectId}.json`),
    JSON.stringify({
      id: plainProjectId,
      name: "plain-proj",
      projectResources: {
        resources: [{ folderUri: toAntigravityWorkspaceUri(projPlain) }],
      },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, "sidecar-ignored.json"),
    JSON.stringify({
      id: "99999999-9999-9999-9999-999999999999",
      name: "swarm/swarm_board",
      sidecar: { sidecarId: "swarm/swarm_board" },
      projectResources: { resources: [{ folderUri: toAntigravityWorkspaceUri(projUnregistered) }] },
    }),
    "utf8"
  );
  await writeFile(
    path.join(projectsDir, "default-cli-project.json"),
    JSON.stringify({ id: "default-cli-project", name: "default" }),
    "utf8"
  );

  // 1. Project discovery & resolution support both folderUri and gitFolder.folderUri while skipping sidecar/default entries.
  const cfgProjects = readAntigravityConfigProjects(home);
  assert.equal(cfgProjects.length, 2);
  assert.equal(resolveAntigravityProjectId(projGit, home), gitProjectId);
  assert.equal(resolveAntigravityProjectId(projPlain, home), plainProjectId);
  assert.equal(resolveAntigravityProjectId(projUnregistered, home), "");

  const discovered = discoverAgentProjects({ homeDir: home, allowedRoots: [projGit, projPlain] });
  const gitEntry = discovered.find((p) => p.path === projGit);
  const plainEntry = discovered.find((p) => p.path === projPlain);
  assert.ok(gitEntry?.engines.includes("antigravity"));
  assert.ok(gitEntry?.sources.includes("antigravity_project_config"));
  assert.ok(plainEntry?.engines.includes("antigravity"));

  const rpcCalls = [];
  let failCreateConversation = false;
  const createdConvId = "bbbbbbbb-1111-2222-3333-444444444444";
  const legacyCascadeId = "cccccccc-1111-2222-3333-444444444444";
  const cliConvId = "dddddddd-1111-2222-3333-444444444444";

  const mockServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      rpcCalls.push({
        url: req.url,
        agyCsrf: req.headers["x-antigravity-csrf-token"],
        codeiumCsrf: req.headers["x-codeium-csrf-token"],
        body,
      });
      if (req.url.endsWith("/CreateConversation")) {
        if (failCreateConversation) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unimplemented" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ conversation: { id: createdConvId, metadata: { projectId: body.projectId } } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/StartCascade")) {
        res.end(JSON.stringify({ cascadeId: legacyCascadeId }));
      } else {
        res.end(JSON.stringify({}));
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  t.after(() => mockServer.close());
  const port = mockServer.address().port;

  const cliCalls = [];
  const adapter = createAntigravityAdapter({
    findLsExe: () => process.execPath,
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: port, csrfToken: "csrf-v2-test" }),
    homeDir: home,
    execAgentApi: async (_file, args) => {
      cliCalls.push(args);
      return { stdout: `Created conversation ${cliConvId}`, stderr: "" };
    },
  });

  // 2. Registered project uses ConversationService/CreateConversation with default model "pro" and skips StartCascade.
  const v2Res = await adapter.dispatch({ prompt: "Run v2 task", cwd: projGit, title: "V2 Git Task" });
  assert.equal(v2Res.sessionId, createdConvId);
  assert.equal(v2Res.projectId, gitProjectId);
  assert.equal(v2Res.transport, "agentapi_connectrpc");
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].url, "/product.v1.ConversationService/CreateConversation");
  assert.equal(rpcCalls[0].agyCsrf, "csrf-v2-test");
  assert.deepEqual(rpcCalls[0].body, {
    projectId: gitProjectId,
    title: "V2 Git Task",
    model: "pro",
    prompt: [{ text: "Run v2 task" }],
  });

  // 3. No projectId and no antigravity_state.pbtxt -> MUST NOT call StartCascade or bare SendUserCascadeMessage; falls back to agentapi new-conversation.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  assert.equal(readAntigravityDefaultPlanModel(home), "");
  const fallbackCliRes = await adapter.dispatch({ prompt: "No model fallback", cwd: projUnregistered, title: "Fallback CLI" });
  assert.equal(fallbackCliRes.sessionId, cliConvId);
  assert.equal(fallbackCliRes.transport, "agentapi");
  assert.equal(rpcCalls.some((c) => c.url.endsWith("/StartCascade") || c.url.endsWith("/SendUserCascadeMessage")), false);
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0][1], "new-conversation");

  // 4. CreateConversation 404 + antigravity_state.pbtxt present -> falls back to StartCascade + SendUserCascadeMessage WITH cascadeConfig.plannerConfig.planModel.
  await mkdir(path.join(home, ".gemini", "antigravity"), { recursive: true });
  await writeFile(
    path.join(home, ".gemini", "antigravity", "antigravity_state.pbtxt"),
    "agent_onboarding_completed: AGENT_ONBOARDING_STATE_COMPLETED\nlast_selected_agent_model: MODEL_PLACEHOLDER_M535\n",
    "utf8"
  );
  assert.equal(readAntigravityDefaultPlanModel(home), "MODEL_PLACEHOLDER_M535");
  rpcCalls.length = 0;
  cliCalls.length = 0;
  failCreateConversation = true;
  const legacyRes = await adapter.dispatch({ prompt: "Legacy cascade task", cwd: projPlain, title: "Legacy Task" });
  assert.equal(legacyRes.sessionId, legacyCascadeId);
  assert.equal(legacyRes.transport, "agentapi_connectrpc");
  const startLegacy = rpcCalls.find((c) => c.url.endsWith("/StartCascade"));
  const sendLegacy = rpcCalls.find((c) => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(startLegacy?.body?.requestedModel?.model, "MODEL_PLACEHOLDER_M535");
  assert.equal(sendLegacy?.body?.cascadeConfig?.plannerConfig?.planModel, "MODEL_PLACEHOLDER_M535");
  assert.equal(cliCalls.length, 0);

  // 5. Unregistered project with explicit non-enum model alias ("flash") skips StartCascade and routes to agentapi new-conversation --model=flash.
  rpcCalls.length = 0;
  cliCalls.length = 0;
  const aliasCliRes = await adapter.dispatch({ prompt: "Flash task", cwd: projUnregistered, model: "flash", title: "Flash Alias" });
  assert.equal(aliasCliRes.sessionId, cliConvId);
  assert.equal(aliasCliRes.transport, "agentapi");
  assert.equal(rpcCalls.length, 0);
  assert.ok(cliCalls[0].includes("--model=flash"));
});

test("Short session IDs resolve across immediate new_session index, task store, and disk scans while failing fast on 0-hit and ambiguous matches", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const baseDir = path.join(dir, "hub");
  const createdUuid = "4312c958-cd87-4148-a48c-911c9b5a3b66";
  const diskOnlyUuid = "778899aa-1111-2222-3333-444455556666";
  const collideUuidA = "aabb1122-0000-0000-0000-000000000001";
  const collideUuidB = "aabb1122-0000-0000-0000-000000000002";

  const apiCalls = [];
  const makeAgAdapter = () =>
    createAntigravityAdapter({
      findLsExe: () => "language_server_mock",
      findAgyCli: () => "",
      findActiveHub: () => ({ pid: process.pid, httpPort: 54399, csrfToken: "csrf-short-id" }),
      brainDir,
      homeDir,
      execAgentApi: async (_file, args) => {
        apiCalls.push(args);
        if (args[1] === "new-conversation") {
          return { stdout: `Created conversation ${createdUuid}`, stderr: "" };
        }
        return { stdout: "ok", stderr: "" };
      },
    });

  const config = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID(), ALLOW_AGENTS: "1" } });
  const makeHubAndRegistry = () => {
    const codexExecCalls = [];
    const dshSpawnCalls = [];
    const codex = createCodexAdapter({
      findBin: () => "codex.exe",
      homeDir,
      env: { OPENAI_API_KEY: "sk-test-codex-short" },
      probeQueue: () => true,
      execCli: async (_bin, args) => {
        codexExecCalls.push(args);
        return { stdout: "queued", stderr: "" };
      },
    });
    const dsh = createDshAdapter({
      findBin: () => "dsh.cmd",
      homeDir,
      env: { DEEPSEEK_API_KEY: "sk-test-dsh-short" },
      spawnCli: (opts) => {
        dshSpawnCalls.push(opts);
        return { pid: process.pid };
      },
    });
    const hub = createAgentHub({
      baseDir,
      defaultCwd: dir,
      homeDir,
      providers: new Map([
        ["antigravity", makeAgAdapter()],
        ["codex", codex],
        ["dsh", dsh],
      ]),
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: path.join(dir, "audit") }),
      agentHub: hub,
    });
    return { hub, registry, codexExecCalls, dshSpawnCalls };
  };

  let { hub, registry } = makeHubAndRegistry();
  const callTool = async (name, args, reg = registry) => reg.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });

  // 1. new_session returns full UUID; immediate ag:<8-char> and bare 8-char follow-ups resolve before brainDir exists on disk.
  const created = await callTool("agent_dispatch", {
    engine: "antigravity",
    new_session: true,
    prompt: "first turn",
  });
  assert.equal(created.isError, undefined);
  assert.equal(created.structuredContent.task.sessionId, createdUuid);

  // Poison touchAgent with ag:4312c958 as from_agent to ensure implicit custom/inbox never shadows push routing.
  await callTool("agent_list", { from_agent: "ag:4312c958", include_sessions: false });

  await callTool("agent_result", { task_id: created.structuredContent.task.taskId, action: "complete", result_text: "first done" });
  apiCalls.length = 0;
  const followDispatch = await callTool("agent_dispatch", {
    target: "ag:4312c958",
    prompt: "second turn via short id",
  });
  assert.equal(followDispatch.isError, undefined);
  assert.equal(followDispatch.structuredContent.delivery, "push");
  assert.equal(followDispatch.structuredContent.task.sessionId, createdUuid);
  assert.equal(apiCalls.length, 1);
  assert.ok(apiCalls[0].includes(createdUuid));
  assert.ok(!apiCalls[0].includes("4312c958"));

  apiCalls.length = 0;
  const followNotify = await callTool("agent_notify", {
    action: "send",
    to_agent: "ag:4312c958",
    message: "notify via short id",
  });
  assert.equal(followNotify.isError, undefined);
  assert.equal(followNotify.structuredContent.delivery, "push");
  assert.equal(followNotify.structuredContent.sessionId, createdUuid);
  assert.equal(apiCalls.length, 1);
  assert.ok(apiCalls[0].includes(createdUuid));

  await callTool("agent_result", { task_id: followDispatch.structuredContent.task.taskId, action: "complete", result_text: "second done" });
  apiCalls.length = 0;
  const bareFollow = await callTool("agent_dispatch", {
    target: "4312c958",
    prompt: "bare short hex id",
  });
  assert.equal(bareFollow.isError, undefined);
  assert.equal(bareFollow.structuredContent.delivery, "push");
  assert.equal(bareFollow.structuredContent.task.sessionId, createdUuid);
  assert.ok(apiCalls[0].includes(createdUuid));

  await callTool("agent_result", { task_id: bareFollow.structuredContent.task.taskId, action: "complete", result_text: "third done" });
  // 2. Across hub reload (fresh in-memory _sessionIndex, still no disk brainDir), task store preserves short-ID resolution;
  //    poisoned legacy tasks with truncated sessionId are ignored.
  hub.store.createTask({ engine: "antigravity", sessionId: "4312c958", title: "legacy poisoned", prompt: "stale" });
  await hub.close();
  const reloaded = makeHubAndRegistry();
  hub = reloaded.hub;
  registry = reloaded.registry;
  t.after(async () => {
    await hub?.close?.();
  });
  apiCalls.length = 0;
  const postReload = await callTool("agent_dispatch", { target: "ag:4312c958", prompt: "after reload" });
  assert.equal(postReload.isError, undefined);
  assert.equal(postReload.structuredContent.task.sessionId, createdUuid);
  assert.ok(apiCalls[0].includes(createdUuid));
  await callTool("agent_result", { task_id: postReload.structuredContent.task.taskId, action: "complete", result_text: "fourth done" });

  // 3. Disk-only Antigravity folder (without transcript.jsonl), Codex rollout, and DSH session-* dir resolve by short ID.
  await mkdir(path.join(brainDir, diskOnlyUuid), { recursive: true });
  const codexUuid = "019c8888-aaaa-bbbb-cccc-ddddeeeeffff";
  const codexFile = path.join(homeDir, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10-${codexUuid}.jsonl`);
  await mkdir(path.dirname(codexFile), { recursive: true });
  await writeFile(codexFile, `${JSON.stringify({ type: "session_meta", payload: { id: codexUuid, cwd: dir } })}\n`, "utf8");

  const dshSid = "session-55667788-aaaa-bbbb-cccc-ddddeeeeffff";
  const dshFile = path.join(homeDir, ".dsh", "sessions", "ws1", dshSid, "session.v4.jsonl.zstd");
  await mkdir(path.dirname(dshFile), { recursive: true });
  await writeFile(dshFile, "stub", "utf8");

  const listedRes = await callTool("agent_list", { include_sessions: true, limit: 20 });
  const dshListed = listedRes.structuredContent.discoveredSessions.find((s) => s.sessionId === dshSid);
  assert.equal(dshListed?.agentId, "dsh:55667788");

  apiCalls.length = 0;
  const agDiskFollow = await callTool("agent_dispatch", { target: "ag:778899aa", prompt: "disk ag" });
  assert.equal(agDiskFollow.isError, undefined);
  assert.equal(agDiskFollow.structuredContent.task.sessionId, diskOnlyUuid);
  assert.ok(apiCalls[0].includes(diskOnlyUuid));
  await callTool("agent_result", { task_id: agDiskFollow.structuredContent.task.taskId, action: "complete", result_text: "disk done" });

  const codexShort = await callTool("agent_dispatch", { target: "codex:019c8888", prompt: "short codex" });
  assert.equal(codexShort.isError, undefined);
  assert.equal(codexShort.structuredContent.task.sessionId, codexUuid);
  assert.ok(reloaded.codexExecCalls[0].includes(codexUuid));

  const dshShort = await callTool("agent_dispatch", { target: "dsh:55667788", prompt: "short dsh" });
  assert.equal(dshShort.isError, undefined);
  assert.equal(dshShort.structuredContent.task.sessionId, dshSid);
  assert.ok(reloaded.dshSpawnCalls[0].args.includes(dshSid));

  // 4. 0-hit short IDs fail fast with session_not_found in both dispatch & notify (never push, never fake ok:true).
  apiCalls.length = 0;
  for (const [toolName, args] of [
    ["agent_dispatch", { target: "ag:deadbeef", prompt: "must fail" }],
    ["agent_dispatch", { target: "deadbeef", prompt: "bare short must fail" }],
    ["agent_dispatch", { target: "codex:deadbeef", prompt: "codex short must fail" }],
    ["agent_notify", { action: "send", to_agent: "ag:deadbeef", message: "notify must fail" }],
    ["agent_notify", { action: "send", to_agent: "deadbeef", message: "bare notify must fail" }],
  ]) {
    const errRes = await callTool(toolName, args);
    assert.equal(errRes.isError, true);
    assert.equal(errRes.structuredContent?.ok, false);
    assert.equal(errRes.structuredContent?.issue, "session_not_found");
  }
  assert.equal(apiCalls.length, 0);

  // Direct adapter pushMessage rejects non-UUID targetId instead of silently calling language_server.
  const directAg = makeAgAdapter();
  await assert.rejects(
    () => directAg.pushMessage({ targetId: "4312c958", message: "direct truncated" }),
    (err) => err.issue === "invalid_session_id" && err.engine === "antigravity"
  );
  assert.equal(apiCalls.length, 0);

  // 5. Multi-hit prefix collision fails fast with ambiguous_session_id and lists candidates.
  await mkdir(path.join(brainDir, collideUuidA), { recursive: true });
  await mkdir(path.join(brainDir, collideUuidB), { recursive: true });

  for (const [toolName, args] of [
    ["agent_dispatch", { target: "ag:aabb1122", prompt: "ambiguous" }],
    ["agent_notify", { action: "send", to_agent: "ag:aabb1122", message: "ambiguous notify" }],
  ]) {
    const ambRes = await callTool(toolName, args);
    assert.equal(ambRes.isError, true);
    assert.equal(ambRes.structuredContent?.ok, false);
    assert.equal(ambRes.structuredContent?.issue, "ambiguous_session_id");
    assert.deepEqual(
      ambRes.structuredContent?.candidates?.slice().sort(),
      [`antigravity:${collideUuidA}`, `antigravity:${collideUuidB}`]
    );
  }
  assert.equal(apiCalls.length, 0);

  // Full UUID disambiguates cleanly.
  const disambiguated = await callTool("agent_dispatch", {
    target: `ag:${collideUuidB}`,
    prompt: "exact full uuid",
  });
  assert.equal(disambiguated.isError, undefined);
  assert.equal(disambiguated.structuredContent.task.sessionId, collideUuidB);
  assert.ok(apiCalls[0].includes(collideUuidB));
});

test("Tunnel Watchdog: tiered policy, metrics parser, 3-strike recovery vs self-heal, free tunnel 429/jitter protection, power_resume, and generation race safety", async (t) => {
  const waitUntil = async (fn, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return true;
      await delay(15);
    }
    return Boolean(await fn());
  };

  const startTestHttpServer = async (handler) => {
    const srv = createHttpServer(handler);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    t.after(async () => {
      try { srv.closeAllConnections?.(); } catch {}
      await new Promise((r) => srv.close(r));
    });
    return { srv, origin, port: addr.port };
  };

  const isPidAlive = (pid) => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // 1. Metrics origin parser + tiered policy assertions
  assert.equal(parseCloudflaredMetricsOrigin("2026-12-10T10:00:00Z INF Starting metrics server on 127.0.0.1:20241/metrics"), "http://127.0.0.1:20241");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on localhost:20242/metrics"), "http://127.0.0.1:20242");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on [::1]:20243/metrics"), "http://[::1]:20243");
  assert.equal(parseCloudflaredMetricsOrigin("INF Starting metrics server on 0.0.0.0:20244/metrics"), "http://127.0.0.1:20244");

  const policyDir = await temporary(t);
  const policyMgr = new RuntimeManager(root, { dataDir: policyDir });
  t.after(() => policyMgr.dispose());
  const authPol = policyMgr.getTunnelWatchdogPolicy("cloudflare_auth");
  const frpPol = policyMgr.getTunnelWatchdogPolicy("frp_custom");
  const quickPol = policyMgr.getTunnelWatchdogPolicy("cloudflare_quick");
  const tunnlPol = policyMgr.getTunnelWatchdogPolicy("tunnl_gg");
  const lhrPol = policyMgr.getTunnelWatchdogPolicy("localhost_run");
  assert.equal(authPol.tier, "fixed");
  assert.equal(authPol.intervalMs, 45000);
  assert.deepEqual(authPol.fastRetryDelaysMs, [2000, 4000]);
  assert.equal(frpPol.tier, "fixed");
  assert.equal(frpPol.intervalMs, 45000);
  assert.deepEqual(frpPol.fastRetryDelaysMs, [2000, 4000]);
  assert.equal(quickPol.tier, "free_ephemeral");
  assert.equal(quickPol.intervalMs, 60000);
  assert.deepEqual(quickPol.fastRetryDelaysMs, [3000, 6000]);
  assert.equal(tunnlPol.tier, "free_ssh");
  assert.equal(tunnlPol.intervalMs, 150000);
  assert.deepEqual(tunnlPol.fastRetryDelaysMs, [3000, 6000]);
  assert.equal(tunnlPol.allowUnlockScreenTrigger, false);
  assert.equal(lhrPol.tier, "free_ssh");
  assert.equal(lhrPol.intervalMs, 150000);
  assert.deepEqual(policyMgr.reconnectDelaysMs, [2000, 4000, 8000, 16000, 30000, 60000]);
  assert.equal(policyMgr.reconnectJitterRatio, 0.2);

  // Local mode must never arm Watchdog
  policyMgr.settings.connectionMode = "local";
  policyMgr.phase = "connected";
  policyMgr.publicOrigin = "http://127.0.0.1:1";
  policyMgr.startTunnelWatchdog(policyMgr.generation);
  assert.equal(policyMgr.tunnelWatchdogTimer, null);
  const localSkip = await policyMgr.triggerTunnelHealthCheck("power_resume");
  assert.equal(localSkip.checked, false);
  assert.equal(localSkip.reason, "not_connected");

  // 2. Normal health check + 2-fail-then-3rd-recover (3-strike avoids false kill)
  let publicStatusList = [200, 530, 530, 200];
  let metricsReadyCount = 4;
  let publicHits = 0;
  let metricsHits = 0;
  const pubSrvA = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      publicHits += 1;
      const code = publicStatusList.length > 0 ? publicStatusList.shift() : 200;
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: code === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const metricsSrvA = await startTestHttpServer((req, res) => {
    if (req.url === "/ready") {
      metricsHits += 1;
      res.writeHead(metricsReadyCount > 0 ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: metricsReadyCount > 0 ? 200 : 503, readyConnections: metricsReadyCount }));
      return;
    }
    res.writeHead(404).end();
  });

  const dirA = await temporary(t);
  const mgrA = new RuntimeManager(root, {
    dataDir: dirA,
    tunnelWatchdogIntervalMs: 6000,
    tunnelWatchdogFastRetryDelaysMs: [40, 50],
    tunnelWatchdogProbeTimeoutMs: 500,
    tunnelWatchdogMetricsTimeoutMs: 500,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrA.dispose());
  let reconnectCallsA = 0;
  mgrA.scheduleTunnelReconnect = () => {
    reconnectCallsA += 1;
  };
  const sleeperScript = "setInterval(() => {}, 1000);";
  const childA = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(childA.pid)) childA.kill("SIGKILL"); } catch {} });
  childA._cfMetricsOrigin = metricsSrvA.origin;
  mgrA._registerTunnelChild(childA);
  mgrA.settings.connectionMode = "tunnel";
  mgrA.settings.tunnelProvider = "cloudflare_auth";
  mgrA.activeProvider = "cloudflare_auth";
  mgrA.phase = "connected";
  mgrA.publicOrigin = pubSrvA.origin;
  mgrA.sessionPort = pubSrvA.port;
  mgrA.sessionSecret = "test-secret";

  const emittedSnapshotsA = [];
  mgrA.on("state", (snap) => emittedSnapshotsA.push(snap));

  const healthyRes = await mgrA.triggerTunnelHealthCheck("periodic");
  assert.equal(healthyRes.ok, true);
  assert.equal(mgrA.tunnelWatchdogConsecutiveFailures, 0);
  assert.equal(mgrA.computeTrayLevel(), "healthy");
  assert.ok(metricsHits >= 1 && publicHits >= 1);

  // Trigger 1st fail (530) -> keeps LINK ACTIVE (healthy tray, 0 state flicker) -> schedules fast recheck 2 (530 -> SYNCING/partial) -> schedules fast recheck 3 (200 -> recovers back to LINK ACTIVE/healthy)
  const firstFailRes = await mgrA.triggerTunnelHealthCheck("periodic");
  assert.equal(firstFailRes.ok, false);
  assert.equal(firstFailRes.strike, 1);
  assert.equal(firstFailRes.action, "recheck_scheduled");
  assert.equal(firstFailRes.nextDelayMs, 40);
  assert.equal(mgrA.computeTrayLevel(), "healthy", "1st transient failure must keep LINK ACTIVE without flicker");
  assert.equal(emittedSnapshotsA.length, 0, "1st failure must not emit SYNCING state flicker");

  const recoveredOk = await waitUntil(
    () => publicHits >= 4 && mgrA.tunnelWatchdogConsecutiveFailures === 0 && mgrA.tunnelWatchdogLastResult === "healthy",
    3000
  );
  assert.equal(recoveredOk, true, "3rd check recovery must reset failure count to 0");
  assert.equal(reconnectCallsA, 0, "Recovery on 3rd check must not trigger reconnect");
  assert.equal(isPidAlive(childA.pid), true, "Healthy recovery must not kill tunnel child");
  assert.equal(mgrA.computeTrayLevel(), "healthy");
  assert.ok(
    emittedSnapshotsA.some((s) => s.phase === "connected" && s.tunnelWatchdog?.consecutiveFailures === 2 && s.trayLevel === "partial"),
    "2nd failure must surface SYNCING/partial tray state before 3rd check"
  );
  const lastSnapA = emittedSnapshotsA[emittedSnapshotsA.length - 1];
  assert.equal(lastSnapA.tunnelWatchdog?.consecutiveFailures, 0);
  assert.equal(lastSnapA.trayLevel, "healthy");
  const mainLogA = await readFile(mgrA.mainLogPath, "utf8");
  assert.match(mainLogA, /Tunnel check #1\/3 failed/);
  assert.match(mainLogA, /Tunnel check #2\/3 failed/);
  assert.match(mainLogA, /Tunnel recovered on check #3/);

  // 3. Zombie HTTP/2 returning 530 despite live process & readyConnections=4 -> 3 consecutive strikes -> kill & reconnect!
  let zombieStatus = 530;
  const pubSrvB = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(zombieStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: zombieStatus === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const dirB = await temporary(t);
  const mgrB = new RuntimeManager(root, {
    dataDir: dirB,
    tunnelWatchdogIntervalMs: 5000,
    tunnelWatchdogFastRetryDelaysMs: [35, 45],
    tunnelWatchdogProbeTimeoutMs: 400,
    tunnelWatchdogMetricsTimeoutMs: 400,
    reconnectDelaysMs: [30, 60],
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrB.dispose());

  const staleChildB = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(staleChildB.pid)) staleChildB.kill("SIGKILL"); } catch {} });
  staleChildB._cfMetricsOrigin = metricsSrvA.origin;
  mgrB._registerTunnelChild(staleChildB);
  mgrB.settings.connectionMode = "tunnel";
  mgrB.settings.tunnelProvider = "cloudflare_auth";
  mgrB.activeProvider = "cloudflare_auth";
  mgrB.phase = "connected";
  mgrB.publicOrigin = pubSrvB.origin;
  mgrB.sessionPort = pubSrvB.port;
  mgrB.sessionSecret = "secret-b";

  let rebuildCountB = 0;
  mgrB.connectAndVerifyTunnel = async (_provider, gen) => {
    rebuildCountB += 1;
    zombieStatus = 200;
    const freshChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
    t.after(() => { try { if (isPidAlive(freshChild.pid)) freshChild.kill("SIGKILL"); } catch {} });
    freshChild._cfMetricsOrigin = metricsSrvA.origin;
    if (mgrB.generation === gen) {
      mgrB._registerTunnelChild(freshChild);
    }
    return pubSrvB.origin;
  };
  mgrB.notifyBackendReload = async () => true;

  await mgrB.triggerTunnelHealthCheck("power_resume");
  assert.equal(await waitUntil(() => !isPidAlive(staleChildB.pid), 4000), true, "Stale zombie child must be killed after 3 strikes");
  assert.equal(
    await waitUntil(() => rebuildCountB >= 1 && mgrB.phase === "connected" && Boolean(mgrB.tunnelWatchdogTimer), 4000),
    true,
    "Self-heal reconnect must restore connected phase and re-arm watchdog"
  );
  const mainLogB = await readFile(mgrB.mainLogPath, "utf8");
  assert.match(mainLogB, /trigger=power_resume/);
  assert.match(mainLogB, /Tunnel confirmed dead after 3\/3 consecutive checks/);

  // 4. Free temporary tunnel protection (cloudflare_quick & tunnl_gg): 429 & transient timeout/jitter never mis-kill;
  //    only readyConnections===0 or 3 consecutive 530 triggers conservative rebuild.
  let quickMetricsReady = 2;
  let quickPublicMode = "429"; // "429" | "timeout" | "502" | "530" | "200"
  const quickMetricsSrv = await startTestHttpServer((req, res) => {
    if (req.url === "/ready") {
      res.writeHead(quickMetricsReady > 0 ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: quickMetricsReady > 0 ? 200 : 503, readyConnections: quickMetricsReady }));
      return;
    }
    res.writeHead(404).end();
  });
  const quickPubSrv = await startTestHttpServer((req, res) => {
    if (req.url !== "/health") {
      res.writeHead(404).end();
      return;
    }
    if (quickPublicMode === "timeout") {
      return; // intentionally hang past probeTimeoutMs
    }
    const statusMap = { "429": 429, "502": 502, "530": 530, "200": 200 };
    const code = statusMap[quickPublicMode] || 200;
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: code === 200 }));
  });

  const dirQ = await temporary(t);
  const mgrQ = new RuntimeManager(root, {
    dataDir: dirQ,
    tunnelWatchdogQuickIntervalMs: 8000,
    tunnelWatchdogQuickFastRetryDelaysMs: [50, 60],
    tunnelWatchdogProbeTimeoutMs: 120,
    tunnelWatchdogMetricsTimeoutMs: 250,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrQ.dispose());
  let quickReconnects = 0;
  mgrQ.scheduleTunnelReconnect = () => {
    quickReconnects += 1;
  };
  const quickChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(quickChild.pid)) quickChild.kill("SIGKILL"); } catch {} });
  quickChild._cfMetricsOrigin = quickMetricsSrv.origin;
  mgrQ._registerTunnelChild(quickChild);
  mgrQ.settings.connectionMode = "tunnel";
  mgrQ.settings.tunnelProvider = "cloudflare_quick";
  mgrQ.activeProvider = "cloudflare_quick";
  mgrQ.phase = "connected";
  mgrQ.publicOrigin = quickPubSrv.origin;

  // 429 ignored
  const q429 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(q429.ok, true);
  assert.equal(q429.rateLimited, true);
  assert.equal(mgrQ.tunnelWatchdogConsecutiveFailures, 0);

  // Timeout ignored while readyConnections > 0
  quickPublicMode = "timeout";
  const qTimeout = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(qTimeout.ok, true);
  assert.equal(qTimeout.jitterIgnored, true);
  assert.equal(mgrQ.tunnelWatchdogConsecutiveFailures, 0);

  // Transient 502 ignored while readyConnections > 0
  quickPublicMode = "502";
  const q502 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(q502.ok, true);
  assert.equal(q502.jitterIgnored, true);
  assert.equal(quickReconnects, 0);
  assert.equal(isPidAlive(quickChild.pid), true);

  // Metrics readyConnections === 0 across 3 conservative checks -> triggers kill & reconnect!
  quickMetricsReady = 0;
  const qZero1 = await mgrQ.triggerTunnelHealthCheck("periodic");
  assert.equal(qZero1.ok, false);
  assert.equal(qZero1.nextDelayMs, 50);
  assert.equal(await waitUntil(() => quickReconnects === 1 && !isPidAlive(quickChild.pid), 4000), true);

  // Free SSH tunnel (tunnl_gg / localhost_run): 429 exempt, unlock_screen skipped, power_resume 3-strike heals
  let sshStatus = 429;
  const sshSrv = await startTestHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(sshStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: sshStatus === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  const dirS = await temporary(t);
  const mgrS = new RuntimeManager(root, {
    dataDir: dirS,
    tunnelWatchdogSshIntervalMs: 12000,
    tunnelWatchdogQuickFastRetryDelaysMs: [40, 50],
    tunnelWatchdogProbeTimeoutMs: 300,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrS.dispose());
  let sshReconnects = 0;
  mgrS.scheduleTunnelReconnect = () => {
    sshReconnects += 1;
  };
  const sshChild = spawn(process.execPath, ["-e", sleeperScript], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { if (isPidAlive(sshChild.pid)) sshChild.kill("SIGKILL"); } catch {} });
  mgrS._registerTunnelChild(sshChild);
  mgrS.settings.connectionMode = "tunnel";
  mgrS.settings.tunnelProvider = "tunnl_gg";
  mgrS.activeProvider = "tunnl_gg";
  mgrS.phase = "connected";
  mgrS.publicOrigin = sshSrv.origin;

  const sshUnlock = await mgrS.triggerTunnelHealthCheck("unlock_screen");
  assert.equal(sshUnlock.checked, false);
  assert.equal(sshUnlock.reason, "unlock_screen_skipped_for_free_ssh");

  const ssh429 = await mgrS.triggerTunnelHealthCheck("power_resume");
  assert.equal(ssh429.ok, true);
  assert.equal(ssh429.rateLimited, true);
  assert.equal(sshReconnects, 0);

  sshStatus = 502;
  await mgrS.triggerTunnelHealthCheck("power_resume");
  assert.equal(await waitUntil(() => sshReconnects === 1 && !isPidAlive(sshChild.pid), 4000), true);

  // 5. Generation switch / stopSession mid-recheck prevents stale reconnect & clears timers
  const dirG = await temporary(t);
  const mgrG = new RuntimeManager(root, {
    dataDir: dirG,
    tunnelWatchdogIntervalMs: 5000,
    tunnelWatchdogFastRetryDelaysMs: [60, 60],
    tunnelWatchdogProbeTimeoutMs: 300,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgrG.dispose());
  let staleReconnects = 0;
  mgrG.scheduleTunnelReconnect = () => {
    staleReconnects += 1;
  };
  mgrG.settings.connectionMode = "tunnel";
  mgrG.settings.tunnelProvider = "frp_custom";
  mgrG.activeProvider = "frp_custom";
  mgrG.phase = "connected";
  mgrG.publicOrigin = pubSrvB.origin;
  zombieStatus = 530;

  const gRes1 = await mgrG.triggerTunnelHealthCheck("periodic");
  assert.equal(gRes1.ok, false);
  assert.equal(gRes1.action, "recheck_scheduled");
  await mgrG.stopSession();
  await delay(200);
  assert.equal(staleReconnects, 0, "stopSession/generation bump must cancel pending fast rechecks");
  assert.equal(mgrG.tunnelWatchdogTimer, null);

  // 6. Exponential backoff with +-20% jitter, exhaustion -> FAULT (error), and power_resume reset
  const dirJ = await temporary(t);
  const mgrJ = new RuntimeManager(root, {
    dataDir: dirJ,
    reconnectDelaysMs: [100, 200, 400],
    reconnectJitterRatio: 0.2,
  });
  t.after(() => mgrJ.dispose());
  mgrJ.settings.connectionMode = "tunnel";
  mgrJ.settings.tunnelProvider = "cloudflare_auth";
  mgrJ.activeProvider = "cloudflare_auth";
  mgrJ.sessionPort = pubSrvB.port;
  mgrJ.sessionSecret = "secret-j";
  mgrJ.generation = 1;

  const origSetTimeout = globalThis.setTimeout;
  mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "jitter test");
  assert.equal(mgrJ.phase, "connecting");
  assert.equal(mgrJ.reconnectAttempt, 1);
  assert.equal(mgrJ.getSnapshot().reconnectState?.maxAttempts, 3);
  clearTimeout(mgrJ.reconnectTimer);
  mgrJ.reconnectTimer = null;

  // Verify handlePowerResume resets high backoff attempt (3 -> 0 -> 1) when waiting on reconnectTimer
  mgrJ.reconnectAttempt = 4;
  mgrJ.reconnectTimer = origSetTimeout(() => {}, 60000);
  mgrJ.reconnectTimer.unref?.();
  const wakeReset = await mgrJ.handlePowerResume("power_resume");
  assert.equal(wakeReset.resetBackoff, true);
  assert.equal(mgrJ.reconnectAttempt, 1);
  clearTimeout(mgrJ.reconnectTimer);
  mgrJ.reconnectTimer = null;

  // Verify +-20% jitter stays within bounds across samples and exhausting attempts transitions to FAULT ("error")
  const realRandom = Math.random;
  try {
    Math.random = () => 0; // -20%
    mgrJ.reconnectAttempt = 0;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "min jitter");
    const minLog = await readFile(mgrJ.mainLogPath, "utf8");
    assert.match(minLog, /base=100ms, wait=80ms/);
    clearTimeout(mgrJ.reconnectTimer);
    mgrJ.reconnectTimer = null;

    Math.random = () => 1; // +20%
    mgrJ.reconnectAttempt = 1;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "max jitter");
    const maxLog = await readFile(mgrJ.mainLogPath, "utf8");
    assert.match(maxLog, /base=200ms, wait=240ms/);
    clearTimeout(mgrJ.reconnectTimer);
    mgrJ.reconnectTimer = null;

    mgrJ.reconnectAttempt = 3;
    mgrJ.scheduleTunnelReconnect(1, "cloudflare_auth", "exhausted");
    assert.equal(mgrJ.phase, "error");
    assert.equal(mgrJ.computeTrayLevel(), "error");
    assert.equal(mgrJ.reconnectAttempt, 0);
  } finally {
    Math.random = realRandom;
  }

  // 7. Verify desktop/main.cjs powerMonitor hooks, localhost_run ServerAliveCountMax, DESIGN.md tri-state UI, and copy.js zh/en/ja
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainSrc, /\bpowerMonitor\b/);
  assert.match(mainSrc, /powerMonitor\.on\(["']resume["']/);
  assert.match(mainSrc, /powerMonitor\.on\(["']unlock-screen["']/);
  assert.match(mainSrc, /handlePowerResume/);
  assert.match(mainSrc, /cleanupPowerMonitorEvents/);

  const rmSrc = await readFile(path.join(root, "desktop", "runtime-manager.cjs"), "utf8");
  assert.match(rmSrc, /"ServerAliveCountMax=3"/);

  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /isWatchdogSyncing/);
  assert.match(appSrc, /--hg-warn/);
  assert.match(appSrc, /--hg-err/);
  assert.match(appSrc, /dCopy\.connect\.watchdogRecheck/);
  assert.match(appSrc, /dCopy\.connect\.reconnecting/);

  const { getUiCopy } = await import("../src/ui/copy.js");
  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    assert.ok(c.desktop.connect.watchdogRecheck.includes("{strike}"));
    assert.ok(c.desktop.connect.reconnecting.includes("{attempt}"));
    assert.ok(c.desktop.connect.reconnectExhausted.includes("{max}"));
  }
});

test("Web Workbench upgrade: persistent URL login + IP unlock on secret rotation, SPA deep-links, skills/goal, file preview/edit/download, diff, and keep-alive shell", async (t) => {
  const http = await import("node:http");
  const { createUiRouter } = await import("../src/ui/api.js");
  const { getUiCopy } = await import("../src/ui/copy.js");

  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspaceRaw = path.join(dir, "workspace");
  const outsideDir = path.join(dir, "outside");
  await mkdir(home, { recursive: true });
  await mkdir(workspaceRaw, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const allowedRoot = await realpath(workspaceRaw);

  // Seed a local skill
  const skillDir = path.join(home, ".agents", "skills", "demo-review");
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    path.join(skillDir, "SKILL.md"),
    "---\nname: demo-review\ndescription: Review code carefully\n---\n# Demo Review\n",
    "utf8"
  );

  // Seed sample text, large (>512KB), binary, and image files inside allowedRoot + one outside file
  const sampleTxt = path.join(allowedRoot, "hello.txt");
  const largeTxt = path.join(allowedRoot, "huge.log");
  const binFile = path.join(allowedRoot, "blob.bin");
  const outsideFile = path.join(outsideDir, "secret.txt");
  await writeFile(sampleTxt, "line 1\nline 2\n", "utf8");
  await writeFile(largeTxt, "A".repeat(540 * 1024), "utf8");
  await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01, 0x02]));
  await writeFile(outsideFile, "do not leak", "utf8");

  const envVars = {
    SECRET_KEY: "wb-persist-secret-alpha-1",
    CONNECTION_MODE: "tunnel",
    LOCAL_CONTROL_ROOTS: allowedRoot,
    ALLOW_WRITES: "1",
    ALLOW_SHELL: "1",
    ALLOW_AGENTS: "1",
  };
  const config = createRuntimeConfig({ cwd: allowedRoot, env: envVars });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const dispatched = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", available: true, supportsPush: true }),
        async dispatch(opts) {
          dispatched.push(opts);
          return { sessionId: "wb-sess-001", status: "working", transport: "codex_exec" };
        },
        async pushMessage() {
          return { delivered: true };
        },
      },
    ],
  ]);
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || allowedRoot, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers,
  });

  const uiRouter1 = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter1.close());

  const srv1 = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter1.handle(req, res, url);
    if (!handled) res.writeHead(404).end("nope");
  });
  await new Promise((resolve) => srv1.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv1.closeAllConnections?.();
    return new Promise((resolve) => srv1.close(resolve));
  });
  const origin1 = `http://127.0.0.1:${srv1.address().port}`;

  // 1. Unauthenticated /remote/chat deep-link routes serve unified SSR auth page, while static assets still serve JS under /assets/*
  for (const deepPath of ["/remote/chat/codex/session/abc-123", "/remote/chat/codex/sessionabc-123"]) {
    const deepRes = await fetch(`${origin1}${deepPath}`);
    assert.equal(deepRes.status, 200);
    const html = await deepRes.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(html.includes('id="js-auth-form"'));
    assert.ok(html.includes('id="js-paste-btn"'));
    assert.ok(html.includes('id="js-reveal-btn"'));
    assert.ok(html.includes('id="js-theme-btn"'));
    assert.ok(!html.includes("/assets/app.js"));
    assert.ok(!html.includes("/ui/app.js"));
  }
  const themeInitRes = await fetch(`${origin1}/assets/theme-init.js`);
  assert.equal(themeInitRes.status, 200);
  assert.match(themeInitRes.headers.get("content-type") || "", /javascript/);
  assert.match(themeInitRes.headers.get("content-security-policy") || "", /script-src 'self'/);
  const themeInitSrc = await themeInitRes.text();
  assert.match(themeInitSrc, /lmcp_ui_theme/);
  assert.match(themeInitSrc, /prefers-color-scheme:\s*dark/);

  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    for (const k of ["label", "auto", "light", "dark", "autoHint", "lightHint", "darkHint", "switchTip"]) {
      assert.ok(typeof c.theme?.[k] === "string" && c.theme[k].length > 0, `Missing copy.theme.${k} for ${lang}`);
    }
  }

  const appJsRes = await fetch(`${origin1}/assets/app.js`);
  assert.equal(appJsRes.status, 200);
  assert.match(appJsRes.headers.get("content-type") || "", /javascript/);
  assert.match(appJsRes.headers.get("content-security-policy") || "", /font-src 'self'/);

  for (const weight of [500, 600, 700]) {
    const fontRes = await fetch(`${origin1}/assets/fonts/chakra-petch-${weight}.woff2`);
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get("content-type"), "font/woff2");
    const fontBuf = Buffer.from(await fontRes.arrayBuffer());
    assert.equal(fontBuf.subarray(0, 4).toString("ascii"), "wOF2");
  }
  const missingFontRes = await fetch(`${origin1}/assets/fonts/missing.woff2`);
  assert.equal(missingFontRes.status, 404);

  const uiCssSrc = await readFile(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.match(uiCssSrc, /--font-display:/);
  assert.match(uiCssSrc, /--font-sans:/);
  assert.match(uiCssSrc, /--font-mono:/);
  assert.match(uiCssSrc, /@media\s*\(max-width:\s*639px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*640px\)\s*and\s*\(max-width:\s*959px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*960px\)\s*and\s*\(max-width:\s*1279px\)/);
  assert.match(uiCssSrc, /@media\s*\(min-width:\s*1920px\)/);
  assert.match(uiCssSrc, /@media\s*\(max-height:\s*540px\)/);

  // 2. Full connector URL pasted directly into /api/ui/login succeeds and returns persistent cookie
  const loginRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "https://mcp-win.quietphoenix.top/mcp?secret-key=wb-persist-secret-alpha-1" }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /lmcp_ui_sess=/);
  assert.match(setCookie, /Max-Age=2592000/);
  const cookieHeader = setCookie.split(";")[0];

  // Authenticated SPA deep-link routes serve index.html with theme-init.js before styles.css
  for (const deepPath of ["/remote/chat/codex/session/abc-123", "/remote/chat/codex/sessionabc-123"]) {
    const deepAuthed = await fetch(`${origin1}${deepPath}`, { headers: { Cookie: cookieHeader } });
    assert.equal(deepAuthed.status, 200);
    const html = await deepAuthed.text();
    assert.match(html, /<!doctype html>/i);
    assert.ok(!/<html[^>]*\bclass="dark"/i.test(html), "index.html should not hardcode dark class");
    const themeInitIdx = html.indexOf("/assets/theme-init.js");
    const stylesIdx = html.indexOf("/assets/styles.css");
    assert.ok(themeInitIdx > 0 && stylesIdx > themeInitIdx, "theme-init.js must load synchronously before styles.css");
    assert.match(html, /\/assets\/app\.js/);
  }

  // Cookie survives a fresh router restart with the same SECRET_KEY
  const uiRouter2 = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter2.close());
  const srv2 = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    await uiRouter2.handle(req, res, url);
  });
  await new Promise((resolve) => srv2.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv2.closeAllConnections?.();
    return new Promise((resolve) => srv2.close(resolve));
  });
  const origin2 = `http://127.0.0.1:${srv2.address().port}`;
  const checkRestart = await fetch(`${origin2}/api/ui/session-check`, { headers: { Cookie: cookieHeader } });
  const checkRestartJson = await checkRestart.json();
  assert.equal(checkRestartJson.authenticated, true);

  // 3. Skills discovery + Skills/GOAL prompt enhancement on create
  const skillsRes = await fetch(`${origin1}/api/ui/skills`, { headers: { Cookie: cookieHeader } });
  const skillsJson = await skillsRes.json();
  assert.equal(skillsJson.ok, true);
  assert.ok(skillsJson.skills.some((s) => s.name === "demo-review"));

  const createSessRes = await fetch(`${origin1}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({
      engine: "codex",
      cwd: allowedRoot,
      prompt: "Check build",
      skills: ["demo-review"],
      goalMode: true,
    }),
  });
  assert.equal(createSessRes.status, 200);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].prompt, /\[GOAL MODE\]/);
  assert.match(dispatched[0].prompt, /\[SKILL REFERENCES\]/);
  assert.match(dispatched[0].prompt, /demo-review/);

  // 4. Workspace files list, text preview, edit save, large/binary download, and outside-root block
  const filesRes = await fetch(`${origin1}/api/ui/workspace/files?cwd=${encodeURIComponent(allowedRoot)}`, {
    headers: { Cookie: cookieHeader },
  });
  const filesJson = await filesRes.json();
  assert.equal(filesJson.ok, true);
  assert.ok(filesJson.entries.some((e) => e.name === "hello.txt"));

  const txtRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(sampleTxt)}`, {
    headers: { Cookie: cookieHeader },
  });
  const txtJson = await txtRes.json();
  assert.equal(txtJson.kind, "text");
  assert.equal(txtJson.editable, true);
  assert.equal(txtJson.content, "line 1\nline 2\n");

  const saveRes = await fetch(`${origin1}/api/ui/workspace/file`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ path: sampleTxt, content: "line 1\nupdated!\n" }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal(await readFile(sampleTxt, "utf8"), "line 1\nupdated!\n");

  const largeRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(largeTxt)}`, {
    headers: { Cookie: cookieHeader },
  });
  const largeJson = await largeRes.json();
  assert.equal(largeJson.kind, "download");
  assert.equal(largeJson.reason, "too_large");

  const binRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(binFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  const binJson = await binRes.json();
  assert.equal(binJson.kind, "download");
  assert.equal(binJson.reason, "binary");

  const dlRes = await fetch(`${origin1}${largeJson.downloadUrl}`, { headers: { Cookie: cookieHeader } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") || "", /attachment/);

  const outsideRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(outsideFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(outsideRes.status, 403);
  const outsideJson = await outsideRes.json();
  assert.equal(outsideJson.code, "OUTSIDE_ROOTS");

  const missingRes = await fetch(`${origin1}/api/ui/workspace/file?path=${encodeURIComponent(path.join(allowedRoot, "does-not-exist.md"))}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(missingRes.status, 404);
  const missingJson = await missingRes.json();
  assert.equal(missingJson.code, "NOT_FOUND");

  const sampleHtml = path.join(allowedRoot, "report.html");
  await writeFile(sampleHtml, "<!doctype html><html><body><h1>Hi</h1><script>window.__ok=1;</script></body></html>", "utf8");
  const htmlPrevRes = await fetch(`${origin1}/api/ui/workspace/html-preview?path=${encodeURIComponent(sampleHtml)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(htmlPrevRes.status, 200);
  const htmlPrevCsp = htmlPrevRes.headers.get("content-security-policy") || "";
  assert.match(htmlPrevCsp, /sandbox allow-scripts/);
  assert.ok(!htmlPrevCsp.includes("allow-same-origin"));
  const outsideHtmlRes = await fetch(`${origin1}/api/ui/workspace/html-preview?path=${encodeURIComponent(outsideFile)}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(outsideHtmlRes.status, 403);

  const parserAssetRes = await fetch(`${origin1}/assets/markdown-parser.js`);
  assert.equal(parserAssetRes.status, 200);
  const routingAssetRes = await fetch(`${origin1}/assets/preview-routing.js`);
  assert.equal(routingAssetRes.status, 200);

  // 5. Persistent keep-alive Shell: open, execute, verify output, reconnect replay from since=0, close
  const openShellRes = await fetch(`${origin1}/api/ui/shell/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ cwd: allowedRoot }),
  });
  const openShellJson = await openShellRes.json();
  assert.equal(openShellRes.status, 200);
  const shellId = openShellJson.shell.id;
  assert.ok(shellId);

  const sendShellRes = await fetch(`${origin1}/api/ui/shell/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, data: "echo LMCP_SHELL_ALIVE_99" }),
  });
  assert.equal(sendShellRes.status, 200);

  let combinedOut = "";
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 120));
    const outRes = await fetch(`${origin1}/api/ui/shell/output?id=${encodeURIComponent(shellId)}&since=0`, {
      headers: { Cookie: cookieHeader },
    });
    const outJson = await outRes.json();
    combinedOut = (outJson.chunks || []).map((c) => c.data).join("");
    if (combinedOut.includes("LMCP_SHELL_ALIVE_99")) break;
  }
  assert.match(combinedOut, /LMCP_SHELL_ALIVE_99/);

  const closeShellRes = await fetch(`${origin1}/api/ui/shell/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId }),
  });
  assert.equal(closeShellRes.status, 200);

  // 6. IP rate-limit lockout after 8 failures -> rotating SECRET_KEY immediately unlocks & revokes old cookie
  for (let i = 0; i < 8; i++) {
    const bad = await fetch(`${origin1}/api/ui/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "wrong-key" }),
    });
    assert.equal(bad.status, 401);
  }
  const lockedRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "wb-persist-secret-alpha-1" }),
  });
  assert.equal(lockedRes.status, 429);

  config.state.secretKey = "wb-persist-secret-beta-2";
  const oldCookieCheck = await fetch(`${origin1}/api/ui/session-check`, { headers: { Cookie: cookieHeader } });
  assert.equal((await oldCookieCheck.json()).authenticated, false);

  const unlockedRes = await fetch(`${origin1}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "wb-persist-secret-beta-2" }),
  });
  assert.equal(unlockedRes.status, 200);

  // 7. Trilingual copy & Desktop UI assertions (rename to Workbench, secret auto-hide scope)
  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    assert.ok(c.remoteModal.button && !/手机遥控|Mobile QR|スマホ操作/.test(c.remoteModal.button));
    assert.ok(c.workbench?.tabFiles && c.workbench?.tabDiff && c.workbench?.tabShell);
    assert.ok(c.workbench?.quoteAppend && c.workbench?.goalBtn && c.workbench?.filesDownload);
  }
  const appJsxSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appJsxSrc, /data-secret-scope="url"/);
  assert.match(appJsxSrc, /data-secret-scope="key"/);
  assert.match(appJsxSrc, /data-secret-scope="frp"/);

  // 8. Zero-dependency syntax highlighting module + Markdown fenced code + XSS safety + size guard
  const syntaxRes = await fetch(`${origin1}/assets/syntax-highlight.js`);
  assert.equal(syntaxRes.status, 200);
  assert.match(syntaxRes.headers.get("content-type") || "", /javascript/);

  const { highlightCode, resolveLanguageFromPath, MAX_HIGHLIGHT_BYTES } = await import(
    "../src/ui/public/syntax-highlight.js"
  );
  const { renderMarkdown } = await import("../src/ui/public/markdown.js");

  assert.equal(resolveLanguageFromPath("C:\\repo\\.env.production"), "dotenv");
  assert.equal(resolveLanguageFromPath("/tmp/config.ini"), "dotenv");
  assert.equal(resolveLanguageFromPath("/tmp/Dockerfile"), "shell");
  assert.equal(resolveLanguageFromPath("/tmp/app.tsx"), "typescript");
  assert.equal(resolveLanguageFromPath("/tmp/script.ps1"), "powershell");

  const envHtml = highlightCode('# comment\n[sec]\nexport API_PORT = 8080 # inline\nENABLE=true\nNAME="ok"', {
    filePath: ".env",
  });
  assert.match(envHtml, /<span class="sh-cmt"># comment<\/span>/);
  assert.match(envHtml, /<span class="sh-head">\[sec\]<\/span>/);
  assert.match(envHtml, /<span class="sh-kw">export<\/span>/);
  assert.match(envHtml, /<span class="sh-prop">API_PORT<\/span>/);
  assert.match(envHtml, /<span class="sh-op">=<\/span>/);
  assert.match(envHtml, /<span class="sh-num">8080<\/span>/);
  assert.match(envHtml, /<span class="sh-cmt"># inline<\/span>/);
  assert.match(envHtml, /<span class="sh-bool">true<\/span>/);
  assert.match(envHtml, /<span class="sh-str">&quot;ok&quot;<\/span>/);

  const jsHtml = highlightCode('const x = fn("a") + 42;\n// <script>alert(1)</script>', { lang: "js" });
  assert.match(jsHtml, /<span class="sh-kw">const<\/span>/);
  assert.match(jsHtml, /<span class="sh-fn">fn<\/span>/);
  assert.match(jsHtml, /<span class="sh-str">&quot;a&quot;<\/span>/);
  assert.match(jsHtml, /<span class="sh-num">42<\/span>/);
  assert.ok(!jsHtml.includes("<script>"), "XSS tags must be escaped inside highlighted code");

  const jsonHtml = highlightCode('{"port": 20549, "ok": true}', { lang: "json" });
  assert.match(jsonHtml, /<span class="sh-prop">&quot;port&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="sh-num">20549<\/span>/);
  assert.match(jsonHtml, /<span class="sh-bool">true<\/span>/);

  const pyHtml = highlightCode('@dec\ndef run(x):\n    return None # <img onerror=x>', { lang: "python" });
  assert.match(pyHtml, /<span class="sh-type">@dec<\/span>/);
  assert.match(pyHtml, /<span class="sh-kw">def<\/span>/);
  assert.match(pyHtml, /<span class="sh-bool">None<\/span>/);
  assert.ok(!pyHtml.includes("<img"), "HTML tags in Python comments must be escaped");

  const hugePlain = highlightCode("const a = <tag>;\n" + "x".repeat(MAX_HIGHLIGHT_BYTES + 64), { lang: "js" });
  assert.ok(!hugePlain.includes("<span class=\"sh-"), "Oversized buffers must safely degrade to plain escaped text");
  assert.ok(hugePlain.includes("&lt;tag&gt;"));

  const mdHtml = renderMarkdown("```python\ndef hi():\n    return 1\n```");
  assert.match(mdHtml, /<span class="sh-kw">def<\/span>/);
  assert.match(mdHtml, /<span class="sh-num">1<\/span>/);
});

function buildRawTestZipBuffer(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data || ""), "utf8");
    const crc = crc32(dataBuf);
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    locals.push(localHdr, nameBuf, dataBuf);

    const cenHdr = Buffer.alloc(46);
    cenHdr.writeUInt32LE(0x02014b50, 0);
    cenHdr.writeUInt16LE(0x031e, 4);
    cenHdr.writeUInt16LE(20, 6);
    cenHdr.writeUInt16LE(0x0800, 8);
    cenHdr.writeUInt16LE(0, 10);
    cenHdr.writeUInt32LE(crc, 16);
    cenHdr.writeUInt32LE(dataBuf.length, 20);
    cenHdr.writeUInt32LE(dataBuf.length, 24);
    cenHdr.writeUInt16LE(nameBuf.length, 28);
    cenHdr.writeUInt32LE(item.externalAttributes || 0, 38);
    cenHdr.writeUInt32LE(offset, 42);
    centrals.push(cenHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test("security hardening: path guards, Zip Slip blocking, fail-closed SHA-256, rollout/killSwitch/circuit, and LKG rollback", async t => {
  const dir = await temporary(t);
  const { verifyBinaryHeader } = await import("../desktop/build/release-bins.cjs").then((m) => m.default || m);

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

test("UI HTTP router supports /api/ui/quota, /api/ui/models, multi-select engine/project filters, cursor pagination, and model/effort pass-through", async (t) => {
  const { createUiRouter } = await import("../src/ui/api.js");
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const repoA = path.join(dir, "repo-a");
  const repoB = path.join(dir, "repo-b");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });

  const codexSid = "019caaaa-1111-7000-8000-000000000001";
  const codexRollout = path.join(home, ".codex", "sessions", "2026", "12", "10", `rollout-2026-12-10-${codexSid}.jsonl`);
  await mkdir(path.dirname(codexRollout), { recursive: true });
  const codexLines = [JSON.stringify({ type: "session_meta", payload: { id: codexSid, cwd: repoA } })];
  for (let i = 1; i <= 12; i += 1) {
    codexLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: `Turn ${i}` }] },
      })
    );
    codexLines.push(
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `Done ${i}` }] },
      })
    );
    codexLines.push(JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: `Done ${i}` } }));
  }
  await writeFile(codexRollout, codexLines.join("\n") + "\n", "utf8");

  const claudeSid = "bbbb1111-2222-3333-4444-555566667777";
  const claudeFile = path.join(home, ".claude", "projects", "repo-b", `${claudeSid}.jsonl`);
  await mkdir(path.dirname(claudeFile), { recursive: true });
  await writeFile(
    claudeFile,
    [
      JSON.stringify({ type: "user", cwd: repoB, message: { role: "user", content: "Claude hello" } }),
      JSON.stringify({ type: "assistant", cwd: repoB, message: { role: "assistant", content: [{ type: "text", text: "Claude reply" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  await mkdir(path.join(home, ".codex"), { recursive: true });
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "gpt-5.3-codex"\n', "utf8");

  const dispatchCalls = [];
  const pushCalls = [];
  const providers = new Map([
    [
      "codex",
      {
        probe: () => ({ engine: "codex", installed: true, available: true, cliInstalled: true, supportsPush: true }),
        async dispatch(opts) {
          dispatchCalls.push(opts);
          return { sessionId: "created-model-sid", status: "working", transport: "codex_exec" };
        },
        async pushMessage(opts) {
          pushCalls.push(opts);
          return { delivered: true, transport: "codex_queue" };
        },
      },
    ],
    [
      "claude",
      {
        probe: () => ({ engine: "claude", installed: true, available: true, cliInstalled: true, supportsPush: true }),
        async dispatch(opts) {
          dispatchCalls.push(opts);
          return { sessionId: "created-claude-sid", status: "working", transport: "claude_cli" };
        },
        async pushMessage(opts) {
          pushCalls.push(opts);
          return { delivered: true, transport: "claude_cli" };
        },
      },
    ],
  ]);

  const config = createRuntimeConfig({
    cwd: repoA,
    env: { SECRET_KEY: "ui-upgrade-secret-key", CONNECTION_MODE: "tunnel", LOCAL_CONTROL_ROOTS: dir, ALLOW_AGENTS: "1" },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repoA,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c) => path.resolve(c || repoA),
    providers,
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(home, ".local-mcp", "ui-cache.sqlite"),
  });
  t.after(() => router.close());

  const srv = createHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, url);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => {
    srv.closeAllConnections?.();
    return new Promise((r) => srv.close(r));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const login = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "ui-upgrade-secret-key" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const bootRes = await fetch(`${origin}/api/ui/bootstrap`, { headers: { Cookie: cookie } });
  const boot = await bootRes.json();
  assert.equal(boot.ok, true);
  assert.ok(boot.modelsByEngine?.codex);

  const modelsRes = await fetch(`${origin}/api/ui/models`, { headers: { Cookie: cookie } });
  const modelsJson = await modelsRes.json();
  assert.equal(modelsJson.ok, true);
  assert.equal(modelsJson.modelsByEngine.codex.defaultModel, "gpt-5.3-codex");

  const quotaRes = await fetch(`${origin}/api/ui/quota`, { headers: { Cookie: cookie } });
  const quotaJson = await quotaRes.json();
  assert.equal(quotaJson.ok, true);
  assert.ok(Array.isArray(quotaJson.engines));

  // Multi-select engine + project query
  const multiRes = await fetch(
    `${origin}/api/ui/sessions?view=recent&engine=codex&engine=claude&project=${encodeURIComponent(repoA)}&project=${encodeURIComponent(repoB)}`,
    { headers: { Cookie: cookie } }
  );
  const multiJson = await multiRes.json();
  assert.equal(multiJson.ok, true);
  assert.equal(multiJson.sessions.length, 2);

  // Cursor pagination backward + unchanged version check
  const p1Res = await fetch(`${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&limit=5`, {
    headers: { Cookie: cookie },
  });
  const p1 = await p1Res.json();
  assert.equal(p1.session.totalTurns, 24);
  assert.equal(p1.session.timeline.length, 5);
  assert.equal(p1.session.hasOlder, true);
  assert.equal(p1.session.oldestSeq, 20);

  const unchRes = await fetch(
    `${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&limit=5&version=${encodeURIComponent(p1.session.version)}`,
    { headers: { Cookie: cookie } }
  );
  assert.equal((await unchRes.json()).unchanged, true);

  const p2Res = await fetch(
    `${origin}/api/ui/sessions?detail=${encodeURIComponent(`codex:${codexSid}`)}&before=${p1.session.oldestSeq}&limit=5`,
    { headers: { Cookie: cookie } }
  );
  const p2 = await p2Res.json();
  assert.equal(p2.session.timeline.length, 5);
  assert.equal(p2.session.newestSeq, 19);
  assert.equal(p2.session.oldestSeq, 15);

  // Model + Effort pass-through on /api/ui/sessions/create & /api/ui/sessions/send
  const crRes = await fetch(`${origin}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ engine: "codex", cwd: repoA, prompt: "New", model: "gpt-5.3-codex", effort: "xhigh" }),
  });
  assert.equal(crRes.status, 200);
  assert.equal(dispatchCalls[0].model, "gpt-5.3-codex");
  assert.equal(dispatchCalls[0].effort, "xhigh");

  const sendRes = await fetch(`${origin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ id: `claude:${claudeSid}`, prompt: "Next", model: "sonnet", effort: "high" }),
  });
  assert.equal(sendRes.status, 200);
  assert.equal(pushCalls[0].model, "sonnet");
  assert.equal(pushCalls[0].effort, "high");

  const capCreateRes = await fetch(`${origin}/api/ui/sessions/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      engine: "codex",
      cwd: repoA,
      prompt: "Check latest docs",
      capabilities: ["web_search", "plan_mode"],
      goalMode: true,
    }),
  });
  assert.equal(capCreateRes.status, 200);
  assert.match(dispatchCalls[1].prompt, /\[GOAL MODE\]/);
  assert.match(dispatchCalls[1].prompt, /\[QUICK CAPABILITIES\]/);
  assert.match(dispatchCalls[1].prompt, /Web Search/);
  assert.match(dispatchCalls[1].prompt, /Deep Plan/);
});

test("UI copy locales expose unified composer effortLabelsShort and capability labels across zh/en/ja", async () => {
  const { getUiCopy, SUPPORTED_UI_LOCALES } = await import("../src/ui/copy.js");
  for (const loc of SUPPORTED_UI_LOCALES) {
    const copy = getUiCopy(loc);
    assert.ok(copy.session?.effortLabelsShort?.medium, `missing effortLabelsShort.medium for ${loc}`);
    assert.ok(copy.session?.modelPresetLabel, `missing modelPresetLabel for ${loc}`);
    assert.ok(copy.workbench?.capabilitiesTitle, `missing capabilitiesTitle for ${loc}`);
    assert.ok(copy.workbench?.skillsSectionTitle, `missing skillsSectionTitle for ${loc}`);
    assert.ok(copy.workbench?.capWebSearch, `missing capWebSearch for ${loc}`);
    assert.ok(copy.workbench?.capImageGen, `missing capImageGen for ${loc}`);
  }
});

test("unified update state machine, compact release digest, emit-once agent notice, active-task restart guard, and justUpdated receipt", async (t) => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const updateState = req("../src/core/update-state.cjs");
  const hu = req("../desktop/hot-updater.cjs");
  const { writeCachedUpdateState } = await import("../src/core/updater-client.js");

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
  const { createUiRouter } = await import("../src/ui/api.js");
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

test("pwsh probe timeout does not poison cache, gitbash avoids System32 WSL stub, and Windows PowerShell hint gate is strictly scoped", async (t) => {
  const {
    resetShellDetectionCache,
    resolvePowerShellBinary,
    resolveGitBashBinary,
    resolveActiveShellInfo,
    normalizeDefaultShell,
  } = await import("../src/core/shell-resolve.js");
  const { buildDefaultHints, buildServerInstructions } = await import("../src/core/context-discovery.js");
  const { getUiCopy } = await import("../src/ui/copy.js");

  resetShellDetectionCache();
  t.after(() => resetShellDetectionCache());

  assert.equal(normalizeDefaultShell("PWSH"), "pwsh");
  assert.equal(normalizeDefaultShell("unknown"), "auto");

  // 1. Simulate WindowsApps\pwsh.exe first-launch >3000ms timeout -> fallback to powershell.exe WITHOUT caching fallback,
  //    then succeed on the next probe and cache pwsh 7.
  const winAppsPwsh = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
  const sysPs51 = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const mockEnv = {
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    SystemRoot: "C:\\Windows",
  };
  const mockExists = (p) => [winAppsPwsh.toLowerCase(), sysPs51.toLowerCase()].includes(String(p).toLowerCase());
  let pwshAttempts = 0;
  const mockSpawnSync = (bin, args) => {
    const low = String(bin).toLowerCase();
    if (low === "where.exe") {
      return args[0] === "pwsh.exe" ? { status: 0, stdout: `${winAppsPwsh}\r\n` } : { status: 1, stdout: "" };
    }
    if (low === winAppsPwsh.toLowerCase()) {
      pwshAttempts += 1;
      if (pwshAttempts === 1) {
        return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stdout: "" };
      }
      return { status: 0, stdout: "7.7.1\r\n" };
    }
    if (low === sysPs51.toLowerCase() || low === "powershell.exe") {
      return { status: 0, stdout: "5.1.26100.9818\r\n" };
    }
    return { status: 1, stdout: "" };
  };

  const firstProbe = resolvePowerShellBinary({
    prefer: "auto",
    env: mockEnv,
    existsFn: mockExists,
    spawnSyncFn: mockSpawnSync,
  });
  assert.equal(firstProbe.edition, "powershell");
  assert.equal(pwshAttempts, 1);

  const secondProbe = resolvePowerShellBinary({
    prefer: "auto",
    env: mockEnv,
    existsFn: mockExists,
    spawnSyncFn: mockSpawnSync,
  });
  assert.equal(secondProbe.edition, "pwsh");
  assert.equal(secondProbe.version, "7.7.1");
  assert.equal(secondProbe.bin, winAppsPwsh);
  assert.equal(pwshAttempts, 2);

  // Cached hit on third call does not re-spawn pwsh
  const thirdProbe = resolvePowerShellBinary({
    prefer: "auto",
    env: mockEnv,
    existsFn: mockExists,
    spawnSyncFn: mockSpawnSync,
  });
  assert.equal(thirdProbe.edition, "pwsh");
  assert.equal(pwshAttempts, 2);

  // 2. Git Bash resolution strictly skips System32\bash.exe & WindowsApps\bash.exe
  resetShellDetectionCache();
  const gitBashPath = "C:\\Program Files\\Git\\bin\\bash.exe";
  const wslStub1 = "C:\\Windows\\System32\\bash.exe";
  const wslStub2 = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
  const probedBins = [];
  const gbResolved = resolveGitBashBinary({
    env: mockEnv,
    existsFn: (p) => [gitBashPath.toLowerCase(), wslStub1.toLowerCase(), wslStub2.toLowerCase()].includes(String(p).toLowerCase()),
    spawnSyncFn: (bin, args) => {
      const low = String(bin).toLowerCase();
      if (low === "where.exe") {
        if (args[0] === "bash.exe") return { status: 0, stdout: `${wslStub1}\r\n${wslStub2}\r\n${gitBashPath}\r\n` };
        return { status: 1, stdout: "" };
      }
      probedBins.push(bin);
      if (low === gitBashPath.toLowerCase()) {
        return { status: 0, stdout: "GNU bash, version 5.3.15(2)-release (x86_64-pc-cygwin)\n" };
      }
      return { status: 1, stdout: "" };
    },
  });
  assert.equal(gbResolved.available, true);
  assert.equal(gbResolved.bin, gitBashPath);
  assert.equal(gbResolved.version, "5.3.15");
  assert.ok(!probedBins.some((b) => /system32|windowsapps/i.test(b)), "Must skip WSL stub bash.exe paths");

  // 3. Conditional 4-line hint gate: ONLY win32 + (pwsh | powershell) receives PowerShell rules
  const winPwshHints = buildDefaultHints("win32", "zh", { activeShell: "pwsh", shellVersion: "pwsh 7.7.1", available: true });
  assert.equal(winPwshHints.length, 5);
  assert.ok(winPwshHints[1].includes("pwsh 7.7.1"));
  assert.ok(winPwshHints.some((h) => h.includes("powershell-windows")));

  const winPs51Hints = buildDefaultHints("win32", "en", { activeShell: "powershell", shellVersion: "powershell 5.1", available: true });
  assert.equal(winPs51Hints.length, 5);
  assert.ok(winPs51Hints[1].includes("powershell 5.1"));
  assert.ok(winPs51Hints.some((h) => h.includes("powershell-windows")));

  for (const excluded of [
    buildDefaultHints("win32", "zh", { activeShell: "gitbash", shellVersion: "gitbash 5.3", available: true }),
    buildDefaultHints("win32", "zh", { activeShell: "cmd", shellVersion: "cmd 10.0", available: true }),
    buildDefaultHints("darwin", "zh", { activeShell: "zsh", shellVersion: "zsh", available: true }),
    buildDefaultHints("linux", "en", { activeShell: "bash", shellVersion: "bash", available: true }),
  ]) {
    const joined = excluded.join("\n");
    assert.ok(!joined.includes("powershell -Command"), `Unexpected PS hint in: ${joined}`);
    assert.ok(!joined.includes("powershell-windows"), `Unexpected PS skill hint in: ${joined}`);
    assert.ok(!joined.includes("<<'EOF'"), `Unexpected heredoc hint in: ${joined}`);
  }

  // Non-Windows instructions must not contain Windows PowerShell rules even if defaultShell is set
  const dir = await temporary(t);
  const darwinCfg = createRuntimeConfig({ cwd: dir, env: { SECRET_KEY: randomUUID(), DEFAULT_SHELL: "pwsh" } });
  darwinCfg.state.platform = "darwin";
  const darwinInstr = buildServerInstructions({ config: darwinCfg });
  assert.ok(!darwinInstr.includes("powershell-windows"));

  // Check UI copy locales for defaultShell
  for (const lang of ["zh", "en", "ja"]) {
    const settingsCopy = getUiCopy(lang).desktop.settings;
    assert.ok(settingsCopy.defaultShellLabel);
    assert.ok(settingsCopy.defaultShellAuto);
    assert.ok(settingsCopy.defaultShellPwsh);
    assert.ok(settingsCopy.defaultShellPowershell);
    assert.ok(settingsCopy.defaultShellCmd);
    assert.ok(settingsCopy.defaultShellGitbash);
  }

  // Verify resolveActiveShellInfo honors mocked darwin platform cleanly
  const darwinShellInfo = resolveActiveShellInfo({ platform: "darwin", defaultShell: "pwsh" });
  assert.notEqual(darwinShellInfo.activeShell, "pwsh");
});

test("Windows multi-shell execution (auto/pwsh/powershell/cmd/gitbash), PS 5.1 UTF-8 read, RuntimeManager sync, and hint gate", async (t) => {
  if (process.platform !== "win32") return;

  const { resetShellDetectionCache } = await import("../src/core/shell-resolve.js");
  resetShellDetectionCache();
  t.after(() => resetShellDetectionCache());

  const dir = await temporary(t);
  const utf8File = path.join(dir, "utf8-cn.txt");
  await writeFile(utf8File, "中文无BOM读取验证-第一行\n", "utf8");

  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: randomUUID(),
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      DEFAULT_SHELL: "auto",
      UI_LANGUAGE: "zh",
    },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });
  const authCtx = { kind: "secret-key" };

  // Keep tools/list compact (< 16KB)
  const descriptors = registry.descriptorsFor(authCtx);
  assert.ok(JSON.stringify(descriptors).length < 16000, "tools/list must stay < 16KB");

  // 1. computer_status in auto mode (should hit pwsh on this host) + PowerShell hint present
  const statusAuto = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.equal(statusAuto.defaultShell, "auto");
  assert.ok(["pwsh", "powershell"].includes(statusAuto.activeShell));
  assert.ok(statusAuto.shellVersion.startsWith(statusAuto.activeShell));
  assert.ok(statusAuto.hints.some((h) => h.includes("powershell-windows")));

  // 2. auto execution
  const autoRes = (
    await registry.callTool(
      { params: { name: "run_shell", arguments: { command: "Write-Output \"AUTO:$($PSVersionTable.PSEdition)\"" } } },
      authCtx
    )
  ).structuredContent;
  assert.equal(autoRes.exitCode, 0);
  assert.ok(autoRes.stdout.text.includes("AUTO:"));

  // 3. explicit powershell (5.1) reading UTF-8 no-BOM Chinese file + BOM-less console stdout + non-zero exit
  const ps51Res = (
    await registry.callTool(
      {
        params: {
          name: "run_shell",
          arguments: {
            shell: "powershell",
            command: `$c = Get-Content -LiteralPath '${utf8File}' -Raw; Write-Output "PS51:$($PSVersionTable.PSVersion.Major).$($PSVersionTable.PSVersion.Minor)|$($c.Trim())"; exit 5`,
          },
        },
      },
      authCtx
    )
  ).structuredContent;
  assert.equal(ps51Res.shell, "powershell");
  assert.equal(ps51Res.exitCode, 5);
  assert.ok(!ps51Res.stdout.text.startsWith("\uFEFF"), "PS 5.1 stdout must not start with UTF-8 BOM");
  assert.ok(ps51Res.stdout.text.includes("PS51:5.1|中文无BOM读取验证-第一行"), ps51Res.stdout.text);

  // 4. explicit pwsh (if installed on machine)
  if (statusAuto.activeShell === "pwsh") {
    const pwshRes = (
      await registry.callTool(
        {
          params: {
            name: "run_shell",
            arguments: {
              shell: "pwsh",
              command: "Write-Output \"PWSH:$($PSVersionTable.PSVersion.ToString())\"; exit 3",
            },
          },
        },
        authCtx
      )
    ).structuredContent;
    assert.equal(pwshRes.shell, "pwsh");
    assert.equal(pwshRes.exitCode, 3);
    assert.ok(pwshRes.stdout.text.includes("PWSH:7."));
  }

  // 5. explicit cmd
  const cmdRes = (
    await registry.callTool(
      {
        params: {
          name: "run_shell",
          arguments: {
            shell: "cmd",
            command: "echo CMD中文UTF8\r\nexit /b 7",
          },
        },
      },
      authCtx
    )
  ).structuredContent;
  assert.equal(cmdRes.shell, "cmd");
  assert.equal(cmdRes.exitCode, 7);
  assert.ok(cmdRes.stdout.text.includes("CMD中文UTF8"));

  // 6. explicit gitbash (if installed)
  if (existsSync("C:\\Program Files\\Git\\bin\\bash.exe")) {
    const gbRes = (
      await registry.callTool(
        {
          params: {
            name: "run_shell",
            arguments: {
              shell: "gitbash",
              command: 'printf "GB中文|%s\\n" "$(pwd)"; exit 9',
            },
          },
        },
        authCtx
      )
    ).structuredContent;
    assert.equal(gbRes.shell, "gitbash");
    assert.equal(gbRes.exitCode, 9);
    assert.ok(gbRes.stdout.text.includes("GB中文|"), gbRes.stdout.text);
  }

  // 7. Config change to cmd / gitbash suppresses PowerShell 4-line hints in computer_status & instructions
  config.state.defaultShell = "cmd";
  const statusCmd = (
    await registry.callTool({ params: { name: "computer_status", arguments: {} } }, authCtx)
  ).structuredContent;
  assert.equal(statusCmd.defaultShell, "cmd");
  assert.equal(statusCmd.activeShell, "cmd");
  assert.ok(!statusCmd.hints.join("\n").includes("powershell-windows"));
  assert.ok(!registry.getInstructions().includes("powershell-windows"));

  // 8. RuntimeManager persists defaultShell to desktop-settings.json and session.env
  const dataDir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir });
  try {
    manager.saveSettings({ defaultShell: "gitbash" });
    assert.equal(manager.getSnapshot().settings.defaultShell, "gitbash");
    manager.writeSessionEnvFile(28799, "test-secret");
    const envRaw = await readFile(manager.sessionEnvPath, "utf8");
    assert.ok(envRaw.includes("DEFAULT_SHELL=gitbash"));
    const settingsRaw = JSON.parse(await readFile(manager.settingsPath, "utf8"));
    assert.equal(settingsRaw.defaultShell, "gitbash");
  } finally {
    await manager.dispose();
  }
});

test("Unified auth-page renders paste, eye toggle, extractKey in oauth/ui modes, gates /remote/chat deep-links, and retires /ui routes", async (t) => {
  const http = await import("node:http");
  const { extractCredentialFromInput, renderAuthPageHtml } = await import("../src/core/auth-page.js");
  const { createUiRouter } = await import("../src/ui/api.js");

  // 1. Shared extractCredentialFromInput covers raw keys, ?secret-key=, and #k= links
  assert.equal(extractCredentialFromInput("plain-secret-123"), "plain-secret-123");
  assert.equal(
    extractCredentialFromInput("https://host.example/mcp?secret-key=url-key-456"),
    "url-key-456"
  );
  assert.equal(
    extractCredentialFromInput("https://host.example/remote/chat#k=hash-key-789"),
    "hash-key-789"
  );

  // 2. renderAuthPageHtml renders shared paste/reveal/extractKey in both oauth and ui modes
  const oauthHtml = renderAuthPageHtml({
    mode: "oauth",
    lang: "zh",
    clientName: "Codex",
    serverName: "DevBox-01",
    hostDisplay: "devbox.example.com",
    hiddenFields: { client_id: "c1", approve: "1" },
  });
  assert.ok(oauthHtml.includes('id="js-paste-btn"'));
  assert.ok(oauthHtml.includes('id="js-reveal-btn"'));
  assert.ok(oauthHtml.includes("function extractKey("));
  assert.ok(oauthHtml.includes('action="/oauth/authorize"'));
  assert.ok(oauthHtml.includes('name="client_id" value="c1"'));

  const uiHtml = renderAuthPageHtml({
    mode: "ui",
    lang: "zh",
    langPref: "auto",
    serverName: "DevBox-01",
    hostDisplay: "DevBox-01",
  });
  assert.ok(uiHtml.includes('id="js-paste-btn"'));
  assert.ok(uiHtml.includes('id="js-reveal-btn"'));
  assert.ok(uiHtml.includes("function extractKey("));
  assert.ok(uiHtml.includes('id="js-theme-btn"'));
  assert.ok(uiHtml.includes('data-lang="auto"'));
  assert.ok(uiHtml.includes("DevBox-01"));
  assert.ok(uiHtml.includes("/api/ui/login"));
  assert.ok(uiHtml.includes("ZENITH"));
  assert.ok(uiHtml.includes("ECLIPSE"));

  // 3. Unauthenticated /remote/chat and /remote/chat/antigravity/session/xxx return unified SSR auth page, and /ui* is retired
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const secret = "unified-auth-gate-secret-99";
  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "UnitTest-Host",
      LOCAL_CONTROL_ROOTS: workspace,
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });
  const uiRouter = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    return new Promise((resolve) => srv.close(resolve));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  for (const p of ["/remote/chat", "/remote/chat/antigravity/session/xxx"]) {
    const unauthRes = await fetch(`${origin}${p}`);
    assert.equal(unauthRes.status, 200);
    assert.equal(unauthRes.headers.get("cache-control"), "no-store");
    const body = await unauthRes.text();
    assert.ok(body.includes('id="js-auth-form"'));
    assert.ok(body.includes('id="js-paste-btn"'));
    assert.ok(body.includes('id="js-reveal-btn"'));
    assert.ok(body.includes("UnitTest-Host"));
    assert.ok(!body.includes("/assets/app.js"));
  }

  // Direct ?secret-key= passes gate and enters /remote/chat shell
  const directRes = await fetch(`${origin}/remote/chat/antigravity/session/xxx?secret-key=${encodeURIComponent(secret)}`);
  assert.equal(directRes.status, 200);
  const directHtml = await directRes.text();
  assert.ok(directHtml.includes("/assets/app.js"));

  // Cookie login via /api/ui/login enters /remote/chat and deep-links cleanly
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: `https://example.trycloudflare.com/mcp?secret-key=${secret}` }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookiePair.startsWith("lmcp_ui_sess="));

  for (const p of ["/remote/chat", "/remote/chat/antigravity/session/xxx"]) {
    const authedRes = await fetch(`${origin}${p}`, { headers: { Cookie: cookiePair } });
    assert.equal(authedRes.status, 200);
    const authedHtml = await authedRes.text();
    assert.ok(authedHtml.includes("/assets/app.js"));
    assert.ok(!authedHtml.includes('id="js-auth-form"'));
  }

  // Legacy /ui routes are never handled by uiRouter even when authenticated
  for (const retired of ["/ui", "/ui/", "/ui/index.html", "/ui/antigravity/session/xxx", "/ui/app.js"]) {
    const retiredRes = await fetch(`${origin}${retired}`, { headers: { Cookie: cookiePair } });
    assert.equal(retiredRes.status, 404, `Retired route ${retired} must return 404`);
  }

  // 4. styles.css unifies horizontal edge padding via --edge-x across all 5 tiers
  const cssSrc = await readFile(path.join(root, "src", "ui", "public", "styles.css"), "utf8");
  assert.match(cssSrc, /--edge-x:\s*16px;/);
  assert.match(cssSrc, /--edge-x:\s*24px;/);
  assert.match(cssSrc, /--edge-x:\s*14px;/);
  assert.match(cssSrc, /--edge-x:\s*12px;/);
  assert.match(cssSrc, /--edge-x:\s*10px;/);
  assert.match(cssSrc, /\.topbar\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.detail-header\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.pane-kicker\s*\{[^}]*var\(--edge-x\)/s);
  assert.match(cssSrc, /\.right-pane-head\s*\{[^}]*var\(--edge-x\)/s);
});

test("root portal (/), /remote/chat zero-redirect routing, and full deviceId pass-through", async (t) => {
  const { DEVICE_ID_REGEX, isValidDeviceId } = await import("../src/core/device-id.js");
  const dir = await temporary(t);
  const manager = new RuntimeManager(root, { dataDir: dir });
  manager.nodeBinary = process.execPath;
  manager.settings.connectionMode = "tunnel";
  manager.settings.allowedRoots = [dir];
  manager.sessionSecret = randomUUID();
  const port = await manager.pickFreePort();
  manager.writeSessionEnvFile(port, manager.sessionSecret);
  t.after(async () => {
    try {
      await manager.dispose();
    } catch {}
  });

  await manager.spawnBackend(manager.generation, port);
  const origin = `http://127.0.0.1:${port}`;

  // 1. /health exposes valid deviceId
  const healthRes = await fetch(`${origin}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.match(health.deviceId, DEVICE_ID_REGEX);
  assert.equal(isValidDeviceId(health.deviceId, process.platform), true);

  // 2. GET / preferring JSON keeps probe compatibility and adds deviceId
  const anonJsonRoot = await fetch(`${origin}/`, {
    headers: { Accept: "application/json", "x-forwarded-for": "203.0.113.42" },
    redirect: "manual",
  });
  assert.equal(anonJsonRoot.status, 401);

  const authJsonRoot = await fetch(`${origin}/`, {
    headers: { Accept: "application/json", "x-secret-key": manager.sessionSecret },
    redirect: "manual",
  });
  assert.equal(authJsonRoot.status, 200);
  const rootMeta = await authJsonRoot.json();
  assert.equal(rootMeta.ok, true);
  assert.equal(rootMeta.deviceId, health.deviceId);
  assert.equal(rootMeta.mcp, "/mcp");

  // 3. computer_status exposes matching deviceId
  const rpcRes = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "x-secret-key": manager.sessionSecret,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "computer_status", arguments: {} },
    }),
  });
  assert.equal(rpcRes.status, 200);
  const rpcJson = await rpcRes.json();
  assert.equal(rpcJson.result.structuredContent.deviceId, health.deviceId);

  // 4. Unauthenticated browser GET / and /remote/chat/* (with and without deviceId) return 200 auth page (zero redirect) with deviceId
  const encodedDevId = encodeURIComponent(health.deviceId);
  for (const routePath of [
    "/",
    "/remote/chat",
    `/remote/chat/${encodedDevId}`,
    "/remote/chat/antigravity/session/demo-123",
    `/remote/chat/${encodedDevId}/antigravity/session/demo-123`,
  ]) {
    const res = await fetch(`${origin}${routePath}`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    assert.equal(res.status, 200, `Expected 200 zero-redirect for ${routePath}`);
    assert.equal(res.headers.get("location"), null);
    const html = await res.text();
    assert.ok(html.includes('id="js-auth-form"'));
    assert.ok(html.includes(health.deviceId));
    assert.ok(!html.includes("/assets/app.js"));
    assert.ok(!html.includes("/ui/app.js"));
  }

  // 5. Authenticate via /api/ui/login and verify session-check, /api/ui/qr, GET /, /remote/chat/*, and /assets/*
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: manager.sessionSecret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookiePair.startsWith("lmcp_ui_sess="));

  const checkRes = await fetch(`${origin}/api/ui/session-check`, { headers: { Cookie: cookiePair } });
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.authenticated, true);
  assert.equal(checkJson.deviceId, health.deviceId);

  const qrRes = await fetch(`${origin}/api/ui/qr`, { headers: { Cookie: cookiePair } });
  assert.equal(qrRes.status, 200);
  const qrJson = await qrRes.json();
  assert.ok(qrJson.url.includes(`/remote/chat/${encodedDevId}#k=`));

  const portalRes = await fetch(`${origin}/`, {
    headers: { Accept: "text/html,application/xhtml+xml", Cookie: cookiePair },
    redirect: "manual",
  });
  assert.equal(portalRes.status, 200);
  assert.equal(portalRes.headers.get("location"), null);
  const portalHtml = await portalRes.text();
  assert.ok(portalHtml.includes(`href="/remote/chat/${encodedDevId}"`));
  assert.ok(portalHtml.includes("/assets/icon.svg"));
  assert.ok(portalHtml.includes("/assets/fonts/chakra-petch-600.woff2"));
  assert.doesNotMatch(portalHtml, /["'(]\/ui\//);
  assert.ok(portalHtml.includes("Remote Chat"));
  assert.ok(portalHtml.includes(health.deviceId));
  assert.ok(portalHtml.includes("ZENITH"));
  assert.ok(portalHtml.includes("ECLIPSE"));
  assert.ok(portalHtml.includes('id="js-logout-btn"'));

  for (const chatPath of [
    "/remote/chat",
    `/remote/chat/${encodedDevId}`,
    "/remote/chat/antigravity/session/demo-123",
    `/remote/chat/${encodedDevId}/antigravity/session/demo-123`,
  ]) {
    const chatRes = await fetch(`${origin}${chatPath}`, {
      headers: { Accept: "text/html,application/xhtml+xml", Cookie: cookiePair },
      redirect: "manual",
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.headers.get("location"), null);
    const chatHtml = await chatRes.text();
    assert.ok(chatHtml.includes("/assets/app.js"));
    assert.ok(!chatHtml.includes('id="js-auth-form"'));
  }

  for (const assetPath of [
    "/assets/version.json",
    "/assets/styles.css",
    "/assets/theme-init.js",
    "/assets/app.js",
    "/assets/manifest.json",
    "/assets/icon.svg",
    "/assets/fonts/chakra-petch-600.woff2",
  ]) {
    const assetRes = await fetch(`${origin}${assetPath}`);
    assert.equal(assetRes.status, 200, `Expected 200 for ${assetPath}`);
    await assetRes.arrayBuffer();
  }

  // 6. Frontend app.js routes and brand portal link
  const appSrc = await readFile(path.join(root, "src", "ui", "public", "app.js"), "utf8");
  assert.ok(appSrc.includes("function buildChatBasePath()"));
  assert.ok(appSrc.includes('return `${base}/${encodeURIComponent(engine)}/session/${encodeURIComponent(rawId)}`;'));
  assert.ok(appSrc.includes("canonicalizeChatBaseUrl()"));
  assert.ok(appSrc.includes('class="brand-home-link" href="/"'));

  // 7. Unified 404 HTML page for retired /ui* and unknown browser routes + JSON 404 for protocol/API/non-HTML routes
  const { renderNotFoundPageHtml } = await import("../src/core/not-found-page.js");
  for (const [nfLang, expectedHeading, expectedBtn] of [
    ["zh", "页面不存在", "返回首页门户"],
    ["en", "Page Not Found", "Back to Home Portal"],
    ["ja", "ページが見つかりません", "ポータルホームへ戻る"],
  ]) {
    const nfHtml = renderNotFoundPageHtml({
      lang: nfLang,
      requestPath: '/bad/<script>alert(1)</script>?secret-key=leak',
      assetVersion: "abc1234567",
    });
    assert.ok(nfHtml.includes(expectedHeading));
    assert.ok(nfHtml.includes(expectedBtn));
    assert.ok(nfHtml.includes('href="/"'));
    assert.ok(nfHtml.includes("lmcp_ui_theme"));
    assert.ok(nfHtml.includes("ZENITH"));
    assert.ok(nfHtml.includes("ECLIPSE"));
    assert.ok(nfHtml.includes("/assets/fonts/chakra-petch-600.woff2?v=abc1234567"));
    assert.ok(!nfHtml.includes("<script>alert(1)</script>"));
    assert.ok(!nfHtml.includes("secret-key=leak"));
  }

  for (const nfPath of ["/ui", "/ui/", "/ui/index.html", "/ui/codex/session/demo", "/foo/bar"]) {
    const nfRes = await fetch(`${origin}${nfPath}?lang=en`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
    });
    assert.equal(nfRes.status, 404, `Expected 404 HTML for ${nfPath}`);
    assert.match(nfRes.headers.get("content-type") || "", /text\/html/);
    assert.equal(nfRes.headers.get("cache-control"), "no-store");
    const nfBody = await nfRes.text();
    assert.ok(nfBody.includes('href="/"'));
    assert.ok(nfBody.includes("Page Not Found"));
    assert.ok(nfBody.includes("Back to Home Portal"));
    assert.ok(nfBody.includes("lmcp_ui_theme"));
    assert.ok(nfBody.includes("/assets/fonts/chakra-petch-600.woff2"));
  }

  const headNfRes = await fetch(`${origin}/ui`, {
    method: "HEAD",
    headers: { Accept: "text/html" },
  });
  assert.equal(headNfRes.status, 404);
  assert.match(headNfRes.headers.get("content-type") || "", /text\/html/);
  assert.equal(await headNfRes.text(), "");

  // Excluded API / protocol / asset / non-HTML unmatched routes return JSON 404
  for (const json404Target of [
    { path: "/api/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/api/ui/unknown", headers: { Cookie: cookiePair, Accept: "text/html,application/xhtml+xml" } },
    { path: "/mcp/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/oauth/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/.well-known/unknown", headers: { Accept: "text/html,application/xhtml+xml" } },
    { path: "/assets/missing.woff2", headers: { Accept: "*/*" } },
    { path: "/remote/chat/missing.js", headers: { Accept: "*/*" } },
    { path: "/ui", headers: { Accept: "application/json" } },
    { path: "/foo/bar", headers: { Accept: "application/json" } },
  ]) {
    const api404Res = await fetch(`${origin}${json404Target.path}`, {
      headers: json404Target.headers,
      redirect: "manual",
    });
    assert.equal(api404Res.status, 404, `Expected 404 JSON for ${json404Target.path}`);
    assert.match(api404Res.headers.get("content-type") || "", /application\/json/);
    const api404Json = await api404Res.json();
    assert.equal(api404Json.ok, false);
  }

  // Even in remote unauthenticated quickTunnel mode, browser HTML requests to /ui or /foo/bar return 404 HTML with / portal CTA (not 401)
  manager.activeProvider = "cloudflare_quick";
  manager.writeSessionEnvFile(port, manager.sessionSecret, {
    tunnelMode: "cloudflare_quick",
    publicMcpUrl: "https://quick-404.trycloudflare.com/mcp",
  });
  await manager.notifyBackendReload(port, manager.sessionSecret);

  const qtUi404 = await fetch(`${origin}/ui`, {
    headers: {
      "x-forwarded-for": "203.0.113.42",
      Accept: "text/html,application/xhtml+xml",
    },
    redirect: "manual",
  });
  assert.equal(qtUi404.status, 404);
  assert.match(qtUi404.headers.get("content-type") || "", /text\/html/);
  assert.ok((await qtUi404.text()).includes('href="/"'));

  const qtMcpUnauth = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "x-forwarded-for": "203.0.113.42",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(qtMcpUnauth.status, 401);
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

test("cloudflare_auth fast reconnect skips list/create/route, invalidates deleted tunnel cache, and protects http2 preference from control-plane errors", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const initialTunnelId = "33333333-4444-4555-8666-777777777777";
  const recreatedTunnelId = "44444444-5555-4666-8777-888888888888";
  await writeFile(path.join(cfDir, "cert.pem"), "-----BEGIN ARGO TUNNEL TOKEN-----\ntest\n-----END ARGO TUNNEL TOKEN-----\n", "utf8");
  await writeFile(path.join(cfDir, `${initialTunnelId}.json`), `{"TunnelID":"${initialTunnelId}"}\n`, "utf8");
  await writeFile(path.join(cfDir, `${recreatedTunnelId}.json`), `{"TunnelID":"${recreatedTunnelId}"}\n`, "utf8");

  const cmdLogPath = path.join(dir, "cf-auth-cmds.jsonl");
  const preloadPath = path.join(dir, "fake-cf-fast-auth-preload.cjs");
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
      '    const sub = args.includes("run") ? "run" : (args[1] || "unknown");',
      '    const protoIdx = args.indexOf("--protocol");',
      '    const proto = protoIdx >= 0 ? args[protoIdx + 1] : "";',
      '    const cfgIdx = args.indexOf("--config");',
      '    const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : "";',
      '    let cfgTunnelId = "";',
      '    if (cfgPath && fs.existsSync(cfgPath)) {',
      '      const yml = fs.readFileSync(cfgPath, "utf8");',
      '      const m = yml.match(/^tunnel:\\s*([^\\r\\n#]+)/m);',
      '      if (m) cfgTunnelId = m[1].trim();',
      "    }",
      '    if (process.env.__FAKE_CF_CMD_LOG) {',
      '      fs.appendFileSync(process.env.__FAKE_CF_CMD_LOG, JSON.stringify({ sub, proto, cfgTunnelId, args }) + "\\n", "utf8");',
      "    }",
      '    const mode = process.env.__FAKE_CF_FAST_MODE || "ok";',
      '    if (sub === "list") {',
      '      if (mode === "list_fail") {',
      '        process.stderr.write("failed to list tunnels: dial tcp api.cloudflare.com:443: i/o timeout\\n");',
      "        process.exit(1);",
      "      }",
      '      if (mode === "list_empty_create_exists") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      if (mode === "stale_cache_recreate") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "create") {',
      '      if (mode === "list_empty_create_exists") {',
      '        process.stderr.write("failed to create tunnel: tunnel with name already exists\\n");',
      "        process.exit(1);",
      "      }",
      '      const nextId = process.env.__FAKE_CF_CREATE_ID;',
      '      process.stdout.write("Created tunnel mcp-local-control with id " + nextId + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "route") {',
      "      process.exit(0);",
      "    }",
      '    if (sub === "run") {',
      '      if (mode === "stale_cache_recreate" && cfgTunnelId === process.env.__FAKE_CF_TUNNEL_ID) {',
      '        process.stderr.write("ERR Failed to serve tunnel connection error=\\"tunnel not found\\"\\n");',
      "        process.exit(1);",
      "      }",
      '      process.stderr.write("2026-12-11T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const readCmdLog = async () => {
    if (!existsSync(cmdLogPath)) return [];
    const raw = (await readFile(cmdLogPath, "utf8")).trim();
    return raw ? raw.split(/\r?\n/).map((l) => JSON.parse(l)) : [];
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevCreateId = process.env.__FAKE_CF_CREATE_ID;
  const prevCmdLog = process.env.__FAKE_CF_CMD_LOG;
  const prevFastMode = process.env.__FAKE_CF_FAST_MODE;

  const manager1 = new RuntimeManager(root, { dataDir: dir });
  manager1.cfConfigDir = cfDir;
  manager1.hasCloudflareCert = () => true;
  manager1.resolveCloudflaredBinary = () => process.execPath;
  manager1.settings.cfAuthHostname = "mcp-fast.example.com";
  manager1.settings.cfAuthTunnelName = "mcp-local-control";
  manager1.verifyPublicEndpoint = async () => true;
  manager1.rememberCloudflareProtocolPreference("http2", { reason: "test_seed" });

  let manager2 = null;
  let manager3 = null;
  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = initialTunnelId;
    process.env.__FAKE_CF_CREATE_ID = recreatedTunnelId;
    process.env.__FAKE_CF_CMD_LOG = cmdLogPath;

    // 1. Initial connect persists cloudflareAuth alongside remembered http2 preference
    process.env.__FAKE_CF_FAST_MODE = "ok";
    const origin1 = await manager1.connectAndVerifyTunnel("cloudflare_auth", manager1.generation, 14301, "sec-1");
    assert.equal(origin1, "https://mcp-fast.example.com");
    await manager1.killTunnelOnly();

    const state1 = JSON.parse(await readFile(manager1.tunnelStatePath, "utf8"));
    assert.equal(state1.preferredCloudflareProtocol, "http2");
    assert.equal(state1.cloudflareAuth.tunnelName, "mcp-local-control");
    assert.equal(state1.cloudflareAuth.tunnelId, initialTunnelId);
    assert.equal(state1.cloudflareAuth.hostname, "mcp-fast.example.com");
    assert.equal(state1.cloudflareAuth.credentialsFile, path.join(cfDir, `${initialTunnelId}.json`));
    const cmds1 = await readCmdLog();
    assert.deepEqual(cmds1.map((c) => c.sub), ["list", "route", "run"]);

    // 2. Fast Reconnect Path on restart/reconnect skips list/create/route completely and directly runs http2
    await rm(cmdLogPath, { force: true });
    manager2 = new RuntimeManager(root, { dataDir: dir });
    manager2.cfConfigDir = cfDir;
    manager2.hasCloudflareCert = () => true;
    manager2.resolveCloudflaredBinary = () => process.execPath;
    manager2.settings.cfAuthHostname = "mcp-fast.example.com";
    manager2.settings.cfAuthTunnelName = "mcp-local-control";
    manager2.verifyPublicEndpoint = async () => true;

    const origin2 = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14302, "sec-2");
    assert.equal(origin2, "https://mcp-fast.example.com");
    await manager2.killTunnelOnly();
    const cmds2 = await readCmdLog();
    assert.deepEqual(cmds2.map((c) => c.sub), ["run"], "Fast reconnect must invoke only tunnel run");
    assert.equal(cmds2[0].proto, "http2");
    assert.equal(cmds2[0].cfgTunnelId, initialTunnelId);

    // 3. When hostname changes and tunnel list fails, local tunnelId + credentials for matching tunnelName are reused without calling tunnel create
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    manager2.settings.cfAuthHostname = "mcp-fast-v2.example.com";
    const origin2b = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14303, "sec-2b");
    assert.equal(origin2b, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2b = await readCmdLog();
    assert.equal(cmds2b.some((c) => c.sub === "create"), false, "Must NOT call tunnel create when tunnel list fails and local creds exist");
    assert.deepEqual(cmds2b.map((c) => c.sub), ["list", "route", "run"]);
    assert.equal(manager2.getPreferredCloudflareProtocol(), "http2");

    // 4. When cached tunnelId fails run because remote tunnel was deleted, clear stale cache, fall back to full list->create->route->run, and preserve http2
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "stale_cache_recreate";
    const origin2c = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14304, "sec-2c");
    assert.equal(origin2c, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2c = await readCmdLog();
    assert.deepEqual(
      cmds2c.map((c) => `${c.sub}:${c.proto || ""}:${c.cfgTunnelId || ""}`),
      [
        `run:http2:${initialTunnelId}`,
        "list::",
        "create::",
        "route::",
        `run:http2:${recreatedTunnelId}`,
      ]
    );
    const state2c = JSON.parse(await readFile(manager2.tunnelStatePath, "utf8"));
    assert.equal(state2c.preferredCloudflareProtocol, "http2");
    assert.equal(state2c.cloudflareAuth.tunnelId, recreatedTunnelId);

    // 5. Fresh manager with NO local tunnel cache: tunnel list failure throws retryable network error without calling tunnel create and WITHOUT clearing http2
    const cleanDir = await temporary(t);
    manager3 = new RuntimeManager(root, { dataDir: cleanDir });
    manager3.cfConfigDir = cfDir;
    manager3.hasCloudflareCert = () => true;
    manager3.resolveCloudflaredBinary = () => process.execPath;
    manager3.settings.cfAuthHostname = "mcp-clean.example.com";
    manager3.settings.cfAuthTunnelName = "mcp-local-control";
    manager3.verifyPublicEndpoint = async () => true;
    manager3.rememberCloudflareProtocolPreference("http2", { reason: "test_protect" });

    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14305, "sec-3"),
      (err) => /列表失败/.test(err.message) && err.cfControlPlaneError === true && err.cfRetryable === true
    );
    const cmds3 = await readCmdLog();
    assert.deepEqual(cmds3.map((c) => c.sub), ["list"], "Must NOT call tunnel create or fallback to auto on tunnel list failure");
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel list failure must NOT clear remembered http2 preference");

    // 6. Control-plane "already exists" error during tunnel create must NOT clear remembered http2 preference or fall back to auto
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_empty_create_exists";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14306, "sec-3"),
      /already exists/
    );
    const cmds3b = await readCmdLog();
    assert.deepEqual(cmds3b.map((c) => c.sub), ["list", "create"]);
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel create already exists must NOT clear remembered http2 preference");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevCreateId === undefined) delete process.env.__FAKE_CF_CREATE_ID;
    else process.env.__FAKE_CF_CREATE_ID = prevCreateId;
    if (prevCmdLog === undefined) delete process.env.__FAKE_CF_CMD_LOG;
    else process.env.__FAKE_CF_CMD_LOG = prevCmdLog;
    if (prevFastMode === undefined) delete process.env.__FAKE_CF_FAST_MODE;
    else process.env.__FAKE_CF_FAST_MODE = prevFastMode;
    await manager1.dispose();
    if (manager2) await manager2.dispose();
    if (manager3) await manager3.dispose();
  }
});

test("frp-helper clears macOS quarantine xattr and Windows Zone.Identifier safely", async t => {
  const dir = await temporary(t);
  const sample = path.join(dir, "frpc-bin");
  await writeFile(sample, "binary", "utf8");

  assert.doesNotThrow(() => frp.clearWindowsZoneIdentifier(sample, "win32"));
  assert.doesNotThrow(() => frp.clearWindowsZoneIdentifier(sample, "linux"));

  const calls = [];
  frp.clearMacQuarantine(
    sample,
    (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
    },
    "darwin"
  );
  assert.deepEqual(calls.map((c) => [c.cmd, c.args]), [
    ["/usr/bin/xattr", ["-d", "com.apple.quarantine", sample]],
  ]);

  assert.doesNotThrow(() =>
    frp.clearMacQuarantine(
      sample,
      () => {
        throw new Error("No such xattr: com.apple.quarantine");
      },
      "darwin"
    )
  );
});

test("tsfunnel-helper resolves assets, downloads with SHA-256 verification, rejects mismatch and removes binary", async t => {
  const dir = await temporary(t);
  const dataDir = path.join(dir, "data");
  const stateDir = path.join(dir, "tsfunnel-state");
  await mkdir(dataDir, { recursive: true });

  const macAsset = tsfunnel.getTsfunnelReleaseAssetInfo({
    platform: "darwin",
    arch: "arm64",
    baseUrl: "https://example.test/releases/latest/download",
  });
  assert.equal(macAsset.filename, "localmcp-tsfunnel-mac-arm64");
  assert.equal(macAsset.exeName, "localmcp-tsfunnel");

  assert.equal(
    tsfunnel.buildDefaultTsfunnelHostname({ deviceId: "win_A1b2_c3d4!" }),
    "localmcp-win-a1b2-c3d4"
  );

  const payload = Buffer.alloc(2048, 0x54);
  const expectedHash = createHash("sha256").update(payload).digest("hex");
  const winAsset = tsfunnel.getTsfunnelReleaseAssetInfo({
    platform: "win32",
    arch: "x64",
    baseUrl: "http://127.0.0.1",
  });
  let serveBadChecksum = false;

  const server = createHttpServer((req, res) => {
    if (req.url === `/${winAsset.filename}` || req.url === `/${macAsset.filename}`) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
      });
      res.end(payload);
      return;
    }
    if (req.url === "/SHA256SUMS.txt") {
      const digest = serveBadChecksum ? "0".repeat(64) : expectedHash;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${digest}  ${winAsset.filename}\n${digest}  ${macAsset.filename}\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  serveBadChecksum = true;
  await assert.rejects(
    tsfunnel.ensureTsfunnelBinary({
      dataDir,
      baseUrl,
      platform: "win32",
      arch: "x64",
    }),
    /SHA-256/
  );
  assert.equal(
    tsfunnel.resolveTsfunnelBinary({ dataDir, platform: "win32" }),
    ""
  );

  serveBadChecksum = false;
  const stages = [];
  const xattrCalls = [];
  const installedMac = await tsfunnel.ensureTsfunnelBinary({
    dataDir,
    baseUrl,
    platform: "darwin",
    arch: "arm64",
    onProgress: (p) => stages.push(p.stage),
    execFileSyncFn: (cmd, args) => {
      xattrCalls.push([cmd, args]);
    },
  });
  assert.ok(existsSync(installedMac));
  assert.ok(stages.includes("downloading") && stages.includes("verifying") && stages.includes("ready"));
  assert.deepEqual(xattrCalls, [
    ["/usr/bin/xattr", ["-d", "com.apple.quarantine", installedMac]],
  ]);

  const overrideBin = path.join(dir, "custom-tsfunnel");
  await writeFile(overrideBin, "override", "utf8");
  const envStatus = tsfunnel.getTsfunnelStatus({
    dataDir,
    stateDir,
    platform: "darwin",
    env: { LOCAL_MCP_TSFUNNEL_BIN: overrideBin },
  });
  assert.equal(envStatus.installed, true);
  assert.equal(envStatus.source, "env");
  assert.equal(envStatus.path, overrideBin);

  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "tailscaled.state"), "state-bytes", "utf8");
  assert.equal(tsfunnel.hasTsfunnelAuthState(stateDir), true);

  const removed = tsfunnel.removeTsfunnelBinary({
    dataDir,
    platform: "darwin",
    removeState: true,
    stateDir,
  });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(installedMac), false);
  assert.equal(existsSync(stateDir), false);
});

test("RuntimeManager tailscale_funnel routes smart auto order, guided events and non-destructive warmup recheck", async t => {
  const dir = await temporary(t);
  const stateDir = path.join(dir, "tsfunnel-state");
  const fakeBin = path.join(dir, process.platform === "win32" ? "localmcp-tsfunnel.exe" : "localmcp-tsfunnel");
  await writeFile(fakeBin, "fake-tsfunnel", "utf8");

  let mockChild = null;
  let spawnCount = 0;
  let spawnedEnv = null;
  let probeIdx = 0;
  let recheckTriggered = false;

  const manager = new RuntimeManager(root, {
    dataDir: dir,
    tsfunnelStateDir: stateDir,
    tsfunnelBin: fakeBin,
    tsfunnelWarmupTimeoutMs: 120,
    tsfunnelWarmupPollMs: 20,
    tsfunnelStartupTimeoutMs: 5000,
    tsfunnelProbeFn: async () => {
      probeIdx += 1;
      if (recheckTriggered) {
        return { ok: true, status: 200 };
      }
      if (probeIdx === 1) {
        const err = new Error("fetch failed");
        err.cause = Object.assign(new Error("getaddrinfo ENOTFOUND localmcp-test.tailnet.ts.net"), { code: "ENOTFOUND" });
        throw err;
      }
      const err = new Error("fetch failed");
      err.cause = new Error("tls handshake failure");
      throw err;
    },
    spawnFn: (_bin, _args, opts) => {
      spawnCount += 1;
      spawnedEnv = opts?.env || {};
      const child = new EventEmitter();
      child.pid = 99000 + spawnCount;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        if (child.exitCode === null) {
          child.exitCode = 0;
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 0, null);
        }
        return true;
      };
      mockChild = child;
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ event: "auth_url", url: "https://login.tailscale.com/a/abc123" })}\n`);
      });
      return child;
    },
  });
  t.after(async () => {
    await manager.dispose();
  });
  manager.nodeBinary = process.execPath;

  // Off by default until installed + enabled + (stateExists || authKey)
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);
  manager.saveSettings({ tailscaleEnabled: true });
  assert.deepEqual(manager.getAutoProviderOrder(false), ["localhost_run", "cloudflare_quick", "tunnl_gg"]);

  await mkdir(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, "tailscaled.state");
  await writeFile(stateFile, "saved-node-state", "utf8");
  assert.deepEqual(manager.getAutoProviderOrder(false), [
    "tailscale_funnel",
    "localhost_run",
    "cloudflare_quick",
    "tunnl_gg",
  ]);

  manager.saveSettings({
    connectionMode: "tunnel",
    tunnelProvider: "tailscale_funnel",
    tailscaleHostname: "Custom Box!",
    tailscaleAuthKey: "tskey-auth-test",
  });
  assert.equal(manager.getEffectiveTsfunnelHostname(), "custom-box");

  const observedSteps = [];
  manager.on("state", (snap) => {
    const step = snap?.tailscaleFunnel?.step;
    if (step && observedSteps[observedSteps.length - 1] !== step) {
      observedSteps.push(step);
    }
  });

  manager.generation += 1;
  const gen = manager.generation;
  const originPromise = manager.spawnTailscaleFunnelTunnel(gen, 18799, {
    interactiveGuide: true,
    warmupTimeoutMs: 120,
    pollIntervalMs: 20,
  });

  const waitUntil = async (pred, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await delay(15);
    }
    throw new Error("Timed out waiting for expected Tailscale state");
  };

  await waitUntil(() => manager.tailscaleState.step === "auth_login");
  assert.equal(manager.tailscaleState.authUrl, "https://login.tailscale.com/a/abc123");
  assert.equal(manager.tailscaleState.guidanceActive, true);
  assert.equal(spawnedEnv?.TS_AUTHKEY, "tskey-auth-test");

  mockChild.stdout.write(`${JSON.stringify({ event: "error", code: "https_disabled", message: "https must be enabled" })}\n`);
  await waitUntil(() => manager.tailscaleState.step === "enable_https");

  mockChild.stdout.write(`${JSON.stringify({ event: "error", code: "funnel_disabled", message: "funnel disabled" })}\n`);
  await waitUntil(() => manager.tailscaleState.step === "enable_funnel");

  mockChild.stdout.write(
    `${JSON.stringify({ event: "connected", fqdn: "custom-box.tailnet.ts.net.", tailscaleIPs: ["100.64.0.9"] })}\n`
  );
  mockChild.stdout.write(
    `${JSON.stringify({ event: "ready", url: "https://custom-box.tailnet.ts.net", funnel: true })}\n`
  );

  await waitUntil(() => manager.tailscaleState.step === "cert_pending");
  assert.equal(existsSync(stateFile), true, "cert_pending must preserve tailscaled.state");
  assert.equal(await readFile(stateFile, "utf8"), "saved-node-state");

  recheckTriggered = true;
  manager.recheckTailscaleFunnel();
  const origin = await originPromise;
  assert.equal(origin, "https://custom-box.tailnet.ts.net");
  assert.equal(manager.tailscaleState.step, "ready");
  assert.equal(manager.settings.tailscaleLastFqdn, "custom-box.tailnet.ts.net");
  assert.ok(observedSteps.includes("auth_login"));
  assert.ok(observedSteps.includes("enable_https"));
  assert.ok(observedSteps.includes("enable_funnel"));
  assert.ok(observedSteps.includes("dns_provisioning"));
  assert.ok(observedSteps.includes("cert_provisioning"));
  assert.ok(observedSteps.includes("cert_pending"));
  assert.ok(observedSteps.includes("ready"));

  await manager.stopSession();
  assert.equal(manager.tailscaleState.guidanceActive, false);
});













test("Linux locate search reports truncation so pattern matches past the cap fall back to the walk", async t => {
  if (process.platform === "win32") return;
  const { searchViaLocate } = await import("../src/core/fast-search.js");
  const dir = await realpath(await temporary(t));
  const names = [];
  for (let i = 1; i <= 12; i += 1) {
    const name = `file-${String(i).padStart(2, "0")}.txt`;
    names.push(name);
    await writeFile(path.join(dir, name), "x\n");
  }
  // Fake plocate: honors -l and prints paths under the prefix in name order.
  const fakeBin = path.join(dir, "fake-plocate");
  await writeFile(fakeBin, [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "let limit = Infinity; let prefix = '';",
    "for (let i = 0; i < args.length; i += 1) {",
    "  if (args[i] === '-l') limit = Number(args[i + 1]);",
    "  if (args[i] === '--') prefix = args[i + 1];",
    "}",
    "const root = prefix.replace(/\\/$/, '');",
    "const entries = fs.readdirSync(root).sort().map((name) => path.join(root, name));",
    "process.stdout.write(entries.slice(0, limit).join('\\n') + '\\n');",
    "",
  ].join("\n"));
  await chmod(fakeBin, 0o755);

  const capped = await searchViaLocate({ rootDir: dir, fetchLimit: 5, bin: fakeBin });
  assert.ok(capped, "locate result expected");
  assert.equal(capped.rawFetchedCount, 5);
  assert.ok(capped.rawTotal > capped.rawFetchedCount, "truncation must be visible to the caller");
  assert.equal(capped.items.length, 5);

  const complete = await searchViaLocate({ rootDir: dir, fetchLimit: 50, bin: fakeBin });
  assert.ok(complete, "locate result expected");
  assert.equal(complete.rawTotal, complete.rawFetchedCount);
});

test("fast-search internal batch paging, post-filter truncation, authoritativeZero, and search_files/list_directory/read_file/apply_patch regression", async t => {
  const { buildEverythingSearchQuery, extractMdfindSpec, fastSearchCandidateFiles } = await import("../src/core/fast-search.js");

  // 1. Everything query builder avoids self-excluding root inside skipDirs and normalizes slash paths
  const distQuery = buildEverythingSearchQuery("C:\\repo\\dist", "src/foo");
  assert.ok(!distQuery.includes("!\\dist\\"), "must not exclude rootDir's own dist segment");
  assert.ok(distQuery.includes('path:"src\\foo"'), "must normalize / to \\ for Everything path query");

  // 2. extractMdfindSpec clears authoritativeZero when pattern cannot be pushed down
  const unpushedMd = extractMdfindSpec("file?.txt", { extensions: ["txt"] });
  assert.equal(unpushedMd.authoritativeZero, false);

  // 3. Windows Everything internal paging finds valid hits past 550 filtered-out items and avoids false authoritativeZero
  if (process.platform === "win32") {
    const dir = await realpath(await temporary(t));
    const nmDir = path.join(dir, "node_modules", "pkg");
    const srcDir = path.join(dir, "src");
    await mkdir(nmDir, { recursive: true });
    await mkdir(srcDir, { recursive: true });
    const validFiles = [];
    for (let i = 1; i <= 4; i += 1) {
      const f = path.join(srcDir, `hit-${i}.txt`);
      validFiles.push(f);
      await writeFile(f, `line-${i}\n`, "utf8");
    }

    const totalRaw = 554;
    const allMockItems = [];
    for (let i = 0; i < 550; i += 1) {
      allMockItems.push({ type: "file", path: nmDir, name: `noise-${i}.txt` });
    }
    for (let i = 1; i <= 4; i += 1) {
      allMockItems.push({ type: "file", path: srcDir, name: `hit-${i}.txt` });
    }

    let mode = "paged";
    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const s = u.searchParams.get("search") || "";
      res.writeHead(200, { "content-type": "application/json" });
      if (!s) {
        res.end(JSON.stringify({ totalResults: 1000, results: [] }));
        return;
      }
      if (mode === "paged") {
        const off = Number(u.searchParams.get("offset") || 0);
        const cnt = Number(u.searchParams.get("count") || 500);
        res.end(JSON.stringify({ totalResults: totalRaw, results: allMockItems.slice(off, off + cnt) }));
        return;
      }
      if (mode === "capped_false_zero") {
        // Simulates capped server returning 1 filtered-out item with totalResults=9999
        res.end(JSON.stringify({ totalResults: 9999, results: [allMockItems[0]] }));
      }
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });

    const prevHttp = process.env.EVERYTHING_HTTP_URL;
    const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    process.env.EVERYTHING_HTTP_URL = `http://127.0.0.1:${srv.address().port}`;
    process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
    t.after(() => {
      if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
      else process.env.EVERYTHING_HTTP_URL = prevHttp;
      if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
      else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
    });

    const pagedRes = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "src/*.txt",
      maxResults: 20,
      assertPublicPath: () => {},
      matchesFilePattern: (rel) => rel.startsWith("src/") && rel.endsWith(".txt"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.ok(pagedRes);
    assert.equal(pagedRes.truncated, false);
    assert.deepEqual(
      pagedRes.matches.map((m) => m.path),
      ["src/hit-1.txt", "src/hit-2.txt", "src/hit-3.txt", "src/hit-4.txt"]
    );

    // When server is capped and filtered results are 0, must degrade to null (walk) instead of false authoritativeZero
    mode = "capped_false_zero";
    const degraded = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "src/*.txt",
      maxResults: 20,
      assertPublicPath: () => {},
      matchesFilePattern: (rel) => rel.startsWith("src/") && rel.endsWith(".txt"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.equal(degraded, null);
  }

  // 4. End-to-end search_files offset pagination (file + content), list_directory pagination + .env boundary, read_file & apply_patch
  const workDir = await realpath(await temporary(t));
  for (let i = 1; i <= 7; i += 1) {
    await writeFile(path.join(workDir, `doc-${i}.txt`), i <= 5 ? `alpha-token line ${i}\n` : `other ${i}\n`, "utf8");
  }
  await writeFile(path.join(workDir, ".env"), "SECRET=1\n", "utf8");
  await writeFile(path.join(workDir, "longline.dat"), "A".repeat(400) + "\nsecond\n", "utf8");
  await writeFile(path.join(workDir, "blankpatch.txt"), "top\n\nold\nbottom\n", "utf8");

  const stateDir = await realpath(await temporary(t));
  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1", LOCAL_MCP_DISABLE_FAST_SEARCH: "1" },
  });
  const registry = createToolRegistry({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: workDir, providers: new Map() }),
  });
  const callOk = async (name, args) => {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!res.isError, `${name} failed: ${res.content[0].text}`);
    return res.structuredContent;
  };

  // search_files file-mode pagination
  const sp1 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: 0 });
  const sp2 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: sp1.nextOffset });
  const sp3 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: sp2.nextOffset });
  assert.equal(sp1.hasMore, true);
  assert.equal(sp1.nextOffset, 3);
  assert.equal(sp2.hasMore, true);
  assert.equal(sp2.nextOffset, 6);
  assert.equal(sp3.hasMore, false);
  assert.equal(sp3.nextOffset, null);
  assert.equal(sp3.count, 1);
  assert.equal(new Set([...sp1.matches, ...sp2.matches, ...sp3.matches].map((m) => m.path)).size, 7);

  // search_files content-mode pagination
  const cp1 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: 0 });
  const cp2 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: cp1.nextOffset });
  const cp3 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: cp2.nextOffset });
  assert.equal(cp1.hasMore, true);
  assert.equal(cp2.hasMore, true);
  assert.equal(cp3.hasMore, false);
  assert.equal(cp3.count, 1);

  // list_directory pagination & .env boundary (9 visible files: doc-1..7 + longline.dat + blankpatch.txt)
  const ld1 = await callOk("list_directory", { path: workDir, limit: 5, offset: 0 });
  const ld2 = await callOk("list_directory", { path: workDir, limit: 5, offset: ld1.nextOffset });
  assert.equal(ld1.hasMore, true);
  assert.equal(ld1.entries.length, 5);
  assert.equal(ld2.hasMore, false);
  assert.equal(ld2.entries.length, 4);
  assert.ok(!ld2.entries.some((e) => e.name === ".env"));

  // read_file single-line byteLimit & startLine > totalLines
  const singleLineRead = await callOk("read_file", { path: "longline.dat", startLine: 1, maxBytes: 100 });
  assert.ok(singleLineRead.bytesRead <= 100);
  assert.equal(singleLineRead.truncated, true);
  assert.equal(singleLineRead.lineTruncated, true);
  assert.equal(singleLineRead.nextLine, 1);

  const pastEof = await callOk("read_file", { path: "longline.dat", startLine: 99 });
  assert.equal(pastEof.linesRead, 0);
  assert.equal(pastEof.startLine, 0);
  assert.equal(pastEof.endLine, 0);
  assert.equal(pastEof.eof, true);
  assert.equal(pastEof.truncated, false);

  // apply_patch unified diff with bare blank context line & malformed line rejection
  const blankDiff = [
    "--- a/blankpatch.txt",
    "+++ b/blankpatch.txt",
    "@@ -1,4 +1,4 @@",
    " top",
    "",
    "-old",
    "+new",
    " bottom",
  ].join("\n");
  await callOk("apply_patch", { patch: blankDiff });
  assert.equal(await readFile(path.join(workDir, "blankpatch.txt"), "utf8"), "top\n\nnew\nbottom\n");

  const badDiffRes = await registry.callTool(
    {
      params: {
        name: "apply_patch",
        arguments: { patch: "--- a/blankpatch.txt\n+++ b/blankpatch.txt\n@@ -1,2 +1,2 @@\n top\nbad-unprefixed\n" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(badDiffRes.isError, true);
});

test("truncation metadata and error visibility in context-discovery, AgentStore, RuntimeManager.readLogsPage, and run_command", async t => {
  const { parseGuideRaw } = await import("../src/core/context-discovery.js");
  const { AgentStore } = await import("../src/agents/store.js");

  // 1. parseGuideRaw reports totalRules and truncated when > 30 rules
  const manyRules = Array.from({ length: 35 }, (_, i) => `- Rule ${i + 1}`).join("\n");
  const guideState = parseGuideRaw(manyRules, "GUIDE.md");
  assert.equal(guideState.rules.length, 30);
  assert.equal(guideState.totalRules, 35);
  assert.equal(guideState.truncated, true);

  // 2. AgentStore backs up corrupt inbox.json before writing and readInbox reports totalCount/hasOlder/truncated
  const baseDir = await realpath(await temporary(t));
  const store = new AgentStore(baseDir);
  await writeFile(store.inboxPath, "{corrupt-json", "utf8");
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m1", content: "c1" });
  const hubEntries = await readdir(store.hubDir);
  assert.ok(hubEntries.some((f) => f.startsWith("inbox.json.corrupt-")), "corrupt inbox.json must be backed up");
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m2", content: "c2" });
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m3", content: "c3" });
  const inboxPage = store.readInbox("worker-a", { markRead: false, limit: 2 });
  assert.equal(inboxPage.returnedCount, 2);
  assert.equal(inboxPage.totalCount, 3);
  assert.equal(inboxPage.hasOlder, true);
  assert.equal(inboxPage.truncated, true);

  // 3. RuntimeManager.readLogsPage exposes truncation metadata while readLogs stays array
  const rmDir = await realpath(await temporary(t));
  const rm = new RuntimeManager(path.resolve("."), { dataDir: rmDir });
  const auditLines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ time: `2026-12-12T00:00:0${i}Z`, tool: "read_file", ok: true }));
  await mkdir(rm.auditDir, { recursive: true });
  await writeFile(path.join(rm.auditDir, "actions.jsonl"), auditLines.join("\n") + "\n", "utf8");
  const logsPage = rm.readLogsPage("audit", 3);
  assert.equal(logsPage.records.length, 3);
  assert.equal(logsPage.totalCount, 5);
  assert.equal(logsPage.truncated, true);
  assert.equal(logsPage.omittedCount, 2);
  assert.equal(rm.readLogs("audit", 3).length, 3);

  // 4. run_command timeout sets exitCode=124, timedOut=true, and non-empty stderr
  const cfg = createRuntimeConfig({
    cwd: baseDir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "1" },
  });
  const registry = createToolRegistry({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(baseDir, "tasks"), defaultCwd: baseDir, providers: new Map() }),
  });
  const timeoutRes = await registry.callTool(
    {
      params: {
        name: "run_command",
        arguments: { command: [process.execPath, "-e", "setTimeout(() => {}, 5000)"], timeoutMs: 1000 },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(timeoutRes.isError, undefined);
  assert.equal(timeoutRes.structuredContent.exitCode, 124);
  assert.equal(timeoutRes.structuredContent.timedOut, true);
  assert.ok(timeoutRes.structuredContent.stderr.text.includes("timed out"));
});

test("root favicon routes, custom icon override, and MCP serverInfo.icons", async (t) => {
  const { resolveFaviconPayload, buildServerIcons } = await import("../src/core/favicon.js");
  const { handleClassicStatelessRpc } = await import("../src/core/protocol.js");

  // 1. Default bundled black-gold >_ assets have valid magic bytes
  const defIco = resolveFaviconPayload("/favicon.ico", {});
  assert.equal(defIco.contentType, "image/x-icon");
  assert.equal(defIco.body[0], 0x00);
  assert.equal(defIco.body[1], 0x00);
  assert.equal(defIco.body[2], 0x01);
  assert.equal(defIco.body[3], 0x00);

  const defPng = resolveFaviconPayload("/favicon.png", {});
  assert.equal(defPng.contentType, "image/png");
  assert.deepEqual([...defPng.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const defSvg = resolveFaviconPayload("/favicon.svg", {});
  assert.equal(defSvg.contentType, "image/svg+xml; charset=utf-8");
  assert.ok(defSvg.body.toString("utf8").includes("<svg"));

  // 2. Custom PNG override via state.customIconPath wraps into valid ICO
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-favicon-"));
  t.after(async () => rm(tmpDir, { recursive: true, force: true }));
  const customPngPath = path.join(tmpDir, "device.png");
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("custom-device-icon")]);
  await writeFile(customPngPath, fakePng);

  const customPng = resolveFaviconPayload("/favicon.png", { customIconPath: customPngPath });
  assert.equal(customPng.contentType, "image/png");
  assert.deepEqual(customPng.body, fakePng);

  const customIco = resolveFaviconPayload("/favicon.ico", { customIconPath: customPngPath });
  assert.equal(customIco.contentType, "image/x-icon");
  assert.deepEqual([...customIco.body.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  assert.ok(customIco.body.includes(fakePng));

  // 3. buildServerIcons & MCP initialize serverInfo.icons
  const icons = buildServerIcons({ publicMcpUrl: "https://mcp-win.example.com/mcp" });
  assert.equal(icons[0].src, "https://mcp-win.example.com/favicon.png");
  assert.equal(icons[1].src, "https://mcp-win.example.com/favicon.svg");

  let initPayload = null;
  const mockRes = {
    writeHead() {},
    end(body) {
      initPayload = JSON.parse(String(body));
    },
  };
  const handled = await handleClassicStatelessRpc(
    { headers: { accept: "application/json" } },
    mockRes,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { getInstructions: () => "" },
    { kind: "secret-key" },
    { serverName: "LocalMCP-Test", version: "0.2.7", publicMcpUrl: "https://mcp-win.example.com/mcp" }
  );
  assert.equal(handled, true);
  assert.equal(initPayload.result.serverInfo.icons[0].src, "https://mcp-win.example.com/favicon.png");

  // 4. End-to-end HTTP check against live src/server.js
  const secretKey = randomUUID();
  const port = 34000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.resolve("src/server.js")], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      SECRET_KEY: secretKey,
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: tmpDir,
      LOCAL_MCP_CUSTOM_ICON: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(100);
  }
  assert.equal(ready, true, "server did not become healthy in time");

  const icoRes = await fetch(`${baseUrl}/favicon.ico`);
  assert.equal(icoRes.status, 200);
  assert.equal(icoRes.headers.get("content-type"), "image/x-icon");
  const icoBuf = Buffer.from(await icoRes.arrayBuffer());
  assert.deepEqual([...icoBuf.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00]);
  const etag = icoRes.headers.get("etag");
  assert.ok(etag);

  const notModRes = await fetch(`${baseUrl}/favicon.ico`, { headers: { "if-none-match": etag } });
  assert.equal(notModRes.status, 304);

  const headRes = await fetch(`${baseUrl}/apple-touch-icon.png`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "image/png");

  const pngRes = await fetch(`${baseUrl}/favicon.png`);
  assert.equal(pngRes.status, 200);
  const pngBuf = Buffer.from(await pngRes.arrayBuffer());
  assert.deepEqual([...pngBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test("desktop device-icon presets, center-crop compression, and multi-size ICO", async (t) => {
  const deviceIcon = await import("../desktop/device-icon.cjs");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-devicon-"));
  t.after(async () => rm(tmpDir, { recursive: true, force: true }));

  // 1. Default state lists all 5 presets
  const init = deviceIcon.getDeviceIconState({ baseDir: tmpDir });
  assert.equal(init.mode, "default");
  assert.equal(init.presetId, "default");
  assert.equal(init.presets.length, 6);
  assert.ok(init.previewDataUrl.startsWith("data:image/png;base64,"));

  // 2. Preset switch writes custom-icon.png + custom-icon.ico + metadata
  const winState = deviceIcon.setDeviceIconPreset("windows", { baseDir: tmpDir });
  assert.equal(winState.mode, "preset");
  assert.equal(winState.presetId, "windows");
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.png")), true);
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.ico")), true);

  // 3. Custom import performs square center-crop + 128px PNG + 32/48px multi-size ICO
  const fakeInputPath = path.join(tmpDir, "wide-avatar.png");
  await writeFile(fakeInputPath, Buffer.from("wide-source"));
  const cropCalls = [];
  const resizeCalls = [];
  const fakePngFor = (tag) =>
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
  const makeMockImage = (w, h) => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    crop(rect) {
      cropCalls.push(rect);
      return makeMockImage(rect.width, rect.height);
    },
    resize(opts) {
      resizeCalls.push(opts);
      return {
        toPNG: () => fakePngFor(`png-${opts.width}x${opts.height}`),
      };
    },
  });
  const mockNativeImage = {
    createFromPath: () => makeMockImage(800, 400),
  };

  const customState = deviceIcon.importCustomDeviceIcon(fakeInputPath, {
    nativeImage: mockNativeImage,
    baseDir: tmpDir,
  });
  assert.equal(customState.mode, "custom");
  assert.equal(customState.presetId, "custom");
  // 800x400 centered square crop => x=200, y=0, 400x400
  assert.deepEqual(cropCalls, [{ x: 200, y: 0, width: 400, height: 400 }]);
  assert.deepEqual(
    resizeCalls.map((r) => r.width),
    [128, 32, 48]
  );
  const icoBuf = await readFile(path.join(tmpDir, "custom-icon.ico"));
  // ICO header: reserved=0, type=1, count=2 (32px + 48px)
  assert.equal(icoBuf.readUInt16LE(0), 0);
  assert.equal(icoBuf.readUInt16LE(2), 1);
  assert.equal(icoBuf.readUInt16LE(4), 2);
  assert.equal(icoBuf[6], 32);
  assert.equal(icoBuf[22], 48);

  // 4. Resetting back to default cleans up custom files
  const resetState = deviceIcon.setDeviceIconPreset("default", { baseDir: tmpDir });
  assert.equal(resetState.mode, "default");
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.png")), false);
  assert.equal(existsSync(path.join(tmpDir, "custom-icon.ico")), false);
});

test("session controller persists custom session renames and restores original title when cleared", async (t) => {
  const { createSessionController } = await import("../src/ui/sessions.js");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-rename-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const cfg = createRuntimeConfig({ cwd: tmpDir, env: { SECRET_KEY: randomUUID() } });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: tmpDir, providers: new Map() });
  const ctl1 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath });
  t.after(async () => {
    ctl1.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  const res = ctl1.renameSession("antigravity:demo-123", "  画布整理算法重构  \n");
  assert.equal(res.ok, true);
  assert.equal(res.id, "antigravity:demo-123");
  assert.equal(res.title, "画布整理算法重构");
  assert.equal(res.hasCustomTitle, true);
  assert.equal(res.cleared, false);
  assert.equal(existsSync(path.join(tmpDir, "session-titles.json")), true);

  // Persisted JSON survives a fresh controller instance
  const savedJson = JSON.parse(await readFile(path.join(tmpDir, "session-titles.json"), "utf8"));
  assert.equal(savedJson["antigravity:demo-123"], "画布整理算法重构");

  const cleared = ctl1.renameSession("antigravity:demo-123", "   ");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.hasCustomTitle, false);
  assert.equal(cleared.cleared, true);
  const afterClearJson = JSON.parse(await readFile(path.join(tmpDir, "session-titles.json"), "utf8"));
  assert.equal(afterClearJson["antigravity:demo-123"], undefined);
});

test("localmcp_info info/stats/report_issue and agent_* tools return sanitized diagnostics and key-free sessionUrl links", async (t) => {
  const dir = await temporary(t);
  const convId = "11111111-2222-3333-4444-555555555555";
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: "super-secret-live-key",
      CONNECTION_MODE: "tunnel",
      PUBLIC_MCP_URL: "https://fallback.example.com/mcp?secret-key=SHOULD_NOT_LEAK",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });

  const agAdapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54999, csrfToken: "csrf-link" }),
    brainDir: path.join(dir, "brain"),
    execAgentApi: async (_file, args) => {
      if (args[1] === "new-conversation") {
        return { stdout: JSON.stringify({ response: { newConversation: { conversationId: convId } } }), stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", agAdapter]]),
  });
  const registry = createToolRegistry({ config: cfg, auth, audit, agentHub: hub });

  // Legacy self_update is completely absent from registered tools
  const tools = registry.descriptorsFor({ kind: "secret-key" });
  assert.equal(tools.some((item) => item.name === "self_update"), false);
  assert.equal(tools.some((item) => item.name === "localmcp_info"), true);

  // Auth extracts forwarded proxy origin cleanly
  const reqOriginCtx = auth.authenticateRequest(
    {
      headers: {
        "x-secret-key": "super-secret-live-key",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "mcp-win.example.com",
      },
      socket: { remoteAddress: "127.0.0.1" },
    },
    new URL("https://mcp-win.example.com/mcp")
  );
  assert.equal(reqOriginCtx.requestOrigin, "https://mcp-win.example.com");

  const infoRes = (await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "info" } } }, reqOriginCtx)).structuredContent;
  assert.equal(infoRes.action, "info");
  assert.equal(infoRes.publicOrigin, "https://mcp-win.example.com");
  assert.equal(infoRes.portalUrl, "https://mcp-win.example.com/");
  assert.ok(infoRes.workbenchUrl.startsWith("https://mcp-win.example.com/remote/chat/"));
  assert.equal(infoRes.sessionUrlTemplate, `${infoRes.workbenchUrl}/{engine}/session/{sessionId}`);
  assert.equal(infoRes.license, "Apache-2.0");
  assert.equal(infoRes.portalUrl.includes("secret-key"), false);
  assert.equal(infoRes.workbenchUrl.includes("secret-key"), false);
  assert.equal(infoRes.sessionUrlTemplate.includes("secret-key"), false);
  assert.equal(JSON.stringify(infoRes).includes("super-secret-live-key"), false);

  // agent_dispatch & agent_result include exact key-free sessionUrl
  const disp = (
    await registry.callTool(
      { params: { name: "agent_dispatch", arguments: { engine: "antigravity", prompt: "Verify preview link" } } },
      reqOriginCtx
    )
  ).structuredContent;
  const expectedUrl = `${infoRes.workbenchUrl}/antigravity/session/${convId}`;
  assert.equal(disp.sessionUrl, expectedUrl);
  assert.equal(disp.task.sessionUrl, expectedUrl);
  assert.equal(disp.sessionUrl.includes("secret-key"), false);

  const poll = (
    await registry.callTool({ params: { name: "agent_result", arguments: { task_id: disp.task.taskId } } }, reqOriginCtx)
  ).structuredContent;
  assert.equal(poll.sessionUrl, expectedUrl);
  assert.equal(poll.task.sessionUrl, expectedUrl);

  // agent_list exposes top-level workbenchUrl & sessionUrlTemplate without duplicating URLs inside every array entry
  const listed = (
    await registry.callTool({ params: { name: "agent_list", arguments: { include_sessions: true } } }, reqOriginCtx)
  ).structuredContent;
  assert.equal(listed.workbenchUrl, infoRes.workbenchUrl);
  assert.equal(listed.sessionUrlTemplate, infoRes.sessionUrlTemplate);
  assert.ok((listed.recentTasks || []).every((rt) => rt.sessionUrl === undefined));

  // Trigger a failure call and verify stats & sanitized report_issue
  await registry.callTool({ params: { name: "edit_file", arguments: { path: "notes.txt", dry_run: true } } }, reqOriginCtx);
  const stats = (await registry.callTool({ params: { name: "localmcp_info", arguments: { action: "stats" } } }, reqOriginCtx)).structuredContent;
  assert.equal(stats.action, "stats");
  assert.ok(stats.totalCalls >= 4);
  assert.ok(stats.failCount >= 1);
  assert.ok(Array.isArray(stats.byTool) && stats.byTool.some((b) => b.tool === "agent_dispatch"));

  const report = (
    await registry.callTool(
      {
        params: {
          name: "localmcp_info",
          arguments: {
            action: "report_issue",
            issue_title: `Bug at ${os.homedir()}\\proj`,
            issue_summary: "Leak check secret-key=super-secret-live-key user@private-corp.org https://internal-secret.example.org/hook",
          },
        },
      },
      reqOriginCtx
    )
  ).structuredContent;
  assert.equal(report.action, "report_issue");
  assert.equal(report.networkSent, false);
  assert.ok(report.reportUrl.startsWith("https://github.com/ssesweb/local-mcp/issues/new?"));
  const serializedReport = JSON.stringify(report);
  assert.equal(serializedReport.includes("super-secret-live-key"), false);
  assert.equal(serializedReport.includes("user@private-corp.org"), false);
  assert.equal(serializedReport.includes("internal-secret.example.org"), false);
  if (os.homedir().length > 3) {
    assert.equal(serializedReport.toLowerCase().includes(os.homedir().toLowerCase()), false);
  }
});

test("Antigravity extracts RPC conversationId ignoring prompt UUIDs, avoids RPC JSON output leak, heals misbound tasks, and prunes dead virtual shells", async (t) => {
  const dir = await temporary(t);
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const projDir = path.join(dir, "creatorOS-wt");
  await mkdir(projDir, { recursive: true });

  const promptUuid = "5b24f791-aaaa-bbbb-cccc-111111111111";
  const realConvId = "7df5c1f5-22e8-4544-90c8-66fbf729a62f";
  let fakeNow = Date.now();

  const adapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54998, csrfToken: "csrf-ag" }),
    brainDir,
    homeDir,
    now: () => fakeNow,
    missingTranscriptGraceMs: 90_000,
    execAgentApi: async (_file, args) => {
      if (args[1] === "new-conversation") {
        const rpcEnvelope = {
          prompt: `See https://workbench.local/remote/chat/antigravity/session/${promptUuid}`,
          response: { newConversation: { conversationId: realConvId, title: "Fixed Task" } },
        };
        return { stdout: JSON.stringify(rpcEnvelope), stderr: "" };
      }
      if (args[1] === "get-conversation-metadata") {
        return { stdout: JSON.stringify({ running: false }), stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
  });

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });

  // 1. new-conversation with UUID inside echoed prompt must bind realConvId and NOT leak RPC JSON into task output
  const started = await hub.dispatchTask({
    engine: "antigravity",
    prompt: `Continue session ${promptUuid}`,
    cwd: projDir,
    title: "Canvas Weights",
  });
  assert.equal(started.task.sessionId, realConvId);
  const taskOut = hub.store.readTaskOutput(started.task.taskId, { cursor: null, maxChars: 4000 });
  assert.equal(taskOut.text.trim(), "");

  // 2. Missing transcript converges to failed once missingTranscriptGraceMs passes instead of sticking 24h
  fakeNow += 95_000;
  const timedOut = await hub.getOrUpdateResult({ task_id: started.task.taskId });
  assert.equal(timedOut.task.status, "failed");

  // 3. Historical misbound task repair (promptUuid taskId -> realConvId disk session + empty virtual shell SQLite prune)
  const realLogDir = path.join(brainDir, realConvId, ".system_generated", "logs");
  await mkdir(realLogDir, { recursive: true });
  await writeFile(
    path.join(realLogDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", content: "Organize canvas weights", timestamp: "2026-12-12T02:50:00Z" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Done.", timestamp: "2026-12-12T02:51:00Z" }),
    ].join("\n") + "\n",
    "utf8"
  );

  const hub2 = createAgentHub({
    baseDir: path.join(dir, "hub-heal"),
    defaultCwd: dir,
    providers: new Map([["antigravity", adapter]]),
  });
  const misbound = hub2.store.createTask({
    engine: "antigravity",
    sessionId: promptUuid,
    cwd: projDir,
    title: "Canvas Weights Recovery",
    prompt: "fix weights",
    status: "working",
  });
  hub2.store.appendTaskOutput(
    misbound.taskId,
    JSON.stringify({ response: { newConversation: { conversationId: realConvId } } }) + "\n"
  );
  hub2.store.updateTask(misbound.taskId, { status: "cancelled", statusMessage: "User cancelled" });

  const { createSessionController } = await import("../src/ui/sessions.js");
  const cfg = createRuntimeConfig({ cwd: projDir, env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: projDir } });
  const dbPath = path.join(dir, "ui-heal.sqlite");
  const ctl = createSessionController({ config: cfg, agentHub: hub2, homeDir, dbPath });
  t.after(async () => {
    ctl.close();
  });

  const listed = ctl.listSessions({ limit: 50 });
  const fakeEntry = listed.sessions.find((s) => s.sessionId === promptUuid);
  const realEntry = listed.sessions.find((s) => s.sessionId === realConvId);
  assert.equal(fakeEntry, undefined, "Ghost virtual session 5b24f791 must be pruned");
  assert.ok(realEntry, "Real transcript session 7df5c1f5 must be surfaced");
  assert.equal(realEntry.cwd, projDir, "Real session must inherit repaired project cwd");
  assert.equal(hub2.store.getTask(misbound.taskId).sessionId, realConvId);
});

test("Registry Ajv returns explicit field errors and edit_file / transfer_file enforce destructive safety guards", async (t) => {
  const dir = await temporary(t);
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: dir, ALLOW_WRITES: "1" },
  });
  const auth = createAuthService({ config: cfg });
  const registry = createToolRegistry({
    config: cfg,
    auth,
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map() }),
  });
  const authCtx = { kind: "secret-key", caller: { id: "safety:test", clientName: "safety" } };

  const sampleFile = path.join(dir, "sample.txt");
  const subDir = path.join(dir, "nested");
  await mkdir(subDir, { recursive: true });
  await writeFile(sampleFile, "line1\nline2\nline3\n", "utf8");

  // 1. Unknown typo arg dry_run rejected explicitly naming dry_run
  const badArgRes = await registry.callTool(
    { params: { name: "edit_file", arguments: { path: sampleFile, old_string: "line1", new_string: "LINE1", dry_run: true } } },
    authCtx
  );
  assert.equal(badArgRes.isError, true);
  assert.match(badArgRes.content[0].text, /dry_run/i);
  assert.equal(await readFile(sampleFile, "utf8"), "line1\nline2\nline3\n");

  // 2. edit_file rejects mutually exclusive startLine + old_string
  const mixedEditRes = await registry.callTool(
    {
      params: {
        name: "edit_file",
        arguments: { path: sampleFile, old_string: "line1", new_string: "X", startLine: 1, content: "Y" },
      },
    },
    authCtx
  );
  assert.equal(mixedEditRes.isError, true);
  assert.match(mixedEditRes.content[0].text, /mutually exclusive/i);

  // 3. transfer_file move onto self (even with overwrite: true) refuses and keeps source file intact
  const selfMoveRes = await registry.callTool(
    {
      params: {
        name: "transfer_file",
        arguments: { action: "move", path: sampleFile, destination: sampleFile, overwrite: true },
      },
    },
    authCtx
  );
  assert.equal(selfMoveRes.isError, true);
  assert.match(selfMoveRes.content[0].text, /onto itself/i);
  assert.equal(await readFile(sampleFile, "utf8"), "line1\nline2\nline3\n");

  // 4. transfer_file move directory into its own subtree rejected
  const subMoveRes = await registry.callTool(
    {
      params: {
        name: "transfer_file",
        arguments: { action: "copy", path: subDir, destination: path.join(subDir, "inside"), recursive: true },
      },
    },
    authCtx
  );
  assert.equal(subMoveRes.isError, true);
  assert.match(subMoveRes.content[0].text, /subtree/i);

  // 5. transfer_file delete on allowedRoot itself refused
  const rootDeleteRes = await registry.callTool(
    { params: { name: "transfer_file", arguments: { action: "delete", path: dir, recursive: true } } },
    authCtx
  );
  assert.equal(rootDeleteRes.isError, true);
  assert.match(rootDeleteRes.content[0].text, /authorized root/i);
  assert.equal(existsSync(sampleFile), true);

  // 6. transfer_file delete with irrelevant destination arg refused
  const dirtyDelRes = await registry.callTool(
    { params: { name: "transfer_file", arguments: { action: "delete", path: sampleFile, destination: "other.txt" } } },
    authCtx
  );
  assert.equal(dirtyDelRes.isError, true);
  assert.match(dirtyDelRes.content[0].text, /destination/i);
});

test("macOS 3-menu native application menu supports zh/en/ja copy, connection state, and non-darwin null guard", async () => {
  const { buildMacAppMenuKey, buildMacAppMenuTemplate } = await import("../desktop/mac-menu.cjs");
  const { getUiCopy } = await import("../src/ui/copy.js");

  assert.equal(buildMacAppMenuTemplate({ platform: "win32", snapshot: {} }), null);
  assert.equal(buildMacAppMenuTemplate({ platform: "linux", snapshot: {} }), null);
  assert.equal(buildMacAppMenuKey({}, getUiCopy("en"), "win32"), "");

  assert.equal(getUiCopy("zh").desktop.tray.openCockpit, "打开远程工作台");
  assert.equal(getUiCopy("en").desktop.tray.openCockpit, "Open Remote Workbench");
  assert.equal(getUiCopy("ja").desktop.tray.openCockpit, "リモートワークベンチを開く");

  for (const locale of ["zh", "en", "ja"]) {
    const copy = getUiCopy(locale);
    const tpl = buildMacAppMenuTemplate({
      platform: "darwin",
      snapshot: { phase: "connected", hasConnectorUrl: true },
      copy,
    });
    assert.ok(Array.isArray(tpl));
    assert.equal(tpl.length, 3, `${locale} macOS menu must contain exactly 3 top-level menus (App, Edit, Window)`);
    assert.deepEqual(
      tpl.map((m) => m.id),
      ["app", "edit", "window"]
    );
    const toggleItem = tpl[0].submenu.find((i) => i.id === "toggleConnection");
    const copyUrlItem = tpl[0].submenu.find((i) => i.id === "copyUrl");
    const openWorkbenchItem = tpl[0].submenu.find((i) => i.id === "openCockpit");
    assert.equal(toggleItem.label, copy.desktop.tray.disconnect);
    assert.equal(toggleItem.enabled, true);
    assert.equal(copyUrlItem.label, copy.desktop.tray.copyUrl);
    assert.equal(copyUrlItem.accelerator, "CommandOrControl+Shift+C");
    assert.equal(copyUrlItem.enabled, true);
    assert.equal(openWorkbenchItem.label, copy.desktop.tray.openCockpit);
    assert.equal(openWorkbenchItem.accelerator, "CommandOrControl+Shift+O");
    assert.equal(openWorkbenchItem.enabled, true);
    assert.equal(tpl[2].submenu.find((i) => i.id === "resetZoom")?.accelerator, "CommandOrControl+0");
    assert.equal(tpl[2].submenu.find((i) => i.id === "reloadWindow")?.accelerator, "CommandOrControl+R");
  }

  let toggleCount = 0;
  const idleTpl = buildMacAppMenuTemplate({
    platform: "darwin",
    snapshot: { phase: "connecting", hasConnectorUrl: false },
    copy: getUiCopy("en"),
    handlers: { onToggleConnection: () => { toggleCount += 1; } },
  });
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "toggleConnection").enabled, false);
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "copyUrl").enabled, false);
  assert.equal(idleTpl[0].submenu.find((i) => i.id === "openCockpit").enabled, false);
  idleTpl[0].submenu.find((i) => i.id === "toggleConnection").click();
  assert.equal(toggleCount, 1);

  const keyConn = buildMacAppMenuKey({ phase: "connected", hasConnectorUrl: true }, getUiCopy("en"), "darwin");
  const keyIdle = buildMacAppMenuKey({ phase: "idle", hasConnectorUrl: false }, getUiCopy("en"), "darwin");
  const keyZh = buildMacAppMenuKey({ phase: "connected", hasConnectorUrl: true }, getUiCopy("zh"), "darwin");
  assert.notEqual(keyConn, keyIdle);
  assert.notEqual(keyConn, keyZh);
});

test("git-hook governance dynamically resolves 5-domain doc-ack tokens without leaking secrets and validates Chinese 3-part commits", async () => {
  const {
    GOVERNANCE_DOMAINS,
    checkPreCommitGate,
    classifyChangedDomains,
    collectSoftWarnings,
    extractDomainDocAckToken,
    validateCommitMessageText,
  } = await import("./git-hook.mjs");

  const gitHookSrc = await readFile(path.join(root, "scripts", "git-hook.mjs"), "utf8");
  assert.equal(GOVERNANCE_DOMAINS.length, 5);

  // 1. Dynamically verify all 5 real governance sections resolve distinct tokens not hardcoded in git-hook.mjs
  const liveTokens = new Set();
  for (const domain of GOVERNANCE_DOMAINS) {
    const tok = extractDomainDocAckToken(domain, { rootDir: root });
    assert.ok(tok && tok.length >= 6, `Domain ${domain.id} (${domain.sectionLabel}) must resolve a live token`);
    assert.ok(!gitHookSrc.includes(tok), `Token for domain ${domain.id} must never be hardcoded in git-hook.mjs`);
    assert.ok(!liveTokens.has(tok), `Domain ${domain.id} must use an independent token`);
    liveTokens.add(tok);
  }

  // 2. Domain classification covers all 5 core modules
  const clsAll = classifyChangedDomains([
    "desktop/renderer-src/App.jsx",
    "desktop/mac-menu.cjs",
    "bin/cli.js",
    "src/agents/hub.js",
    "desktop/build/build-release.cjs",
  ]);
  assert.deepEqual(
    clsAll.matchedDomains.map((d) => d.id),
    ["A", "B", "C", "D", "E"]
  );

  // 3. Synthetic fixture tests for single-domain, missing-domain precision block (no token leak), and comma-separated multi-domain pass
  const fakeDocs = new Map([
    ["docs/DESIGN.md", "## 5. Gate\nCheck `LOCALMCP_DOC_ACK` includes `alpha-fixture-ack`.\n"],
    [
      "AGENTS.md",
      [
        "## 3. Sync",
        "- `LOCALMCP_DOC_ACK` 包含 `beta-fixture-ack`",
        "## 5. Tools",
        "- `LOCALMCP_DOC_ACK` 包含 `delta-fixture-ack`",
        "## 6. Release",
        "- `LOCALMCP_DOC_ACK` 包含 `eps-fixture-ack`",
      ].join("\n"),
    ],
    ["docs/AGENT_SETUP.md", "Read token: `LOCALMCP_DOC_ACK` includes `gamma-fixture-ack`\n"],
  ]);
  const readFixture = (rel) => fakeDocs.get(rel) || "";

  const codeOnly = checkPreCommitGate({ stagedFiles: ["src/core/audit.js"], env: {}, readContent: readFixture });
  assert.equal(codeOnly.ok, true);

  const singlePass = checkPreCommitGate({
    stagedFiles: ["src/ui/public/app.js"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(singlePass.ok, true);

  const partialBlock = checkPreCommitGate({
    stagedFiles: ["src/ui/copy.js", "desktop/main.cjs", "bin/cli.js", "src/tools/system.js", "package.json"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack,beta-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(partialBlock.ok, false);
  assert.deepEqual(
    partialBlock.missingDomains.map((d) => d.id),
    ["C", "D", "E"]
  );
  assert.match(partialBlock.message, /AGENT_SETUP\.md/);
  assert.match(partialBlock.message, /AGENTS\.md 第 5 节/);
  assert.match(partialBlock.message, /AGENTS\.md 第 6 节/);
  for (const tok of ["alpha-fixture-ack", "beta-fixture-ack", "gamma-fixture-ack", "delta-fixture-ack", "eps-fixture-ack"]) {
    assert.ok(!partialBlock.message.includes(tok), "Blocked pre-commit output must never leak any token literal");
  }

  const allPass = checkPreCommitGate({
    stagedFiles: ["src/ui/copy.js", "desktop/main.cjs", "bin/cli.js", "src/ui/sessions/snapshot-store.js", "package.json"],
    env: { LOCALMCP_DOC_ACK: "alpha-fixture-ack,beta-fixture-ack,gamma-fixture-ack,delta-fixture-ack,eps-fixture-ack" },
    readContent: readFixture,
  });
  assert.equal(allPass.ok, true);

  // 4. [SOFT-CHECK] advisory warnings fire cleanly for all 5 domains + README heuristic
  const softAll = collectSoftWarnings({
    files: ["desktop/renderer-src/App.jsx", "desktop/main.cjs", "scripts/install.ps1", "src/agents/hub.js", "README.md", "package.json"],
    readContent: () => "See /ui and (M1-M4) notes",
  });
  assert.ok(softAll.warnings.some((w) => w.includes("[域 A]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 B]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 C]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 D]")));
  assert.ok(softAll.warnings.some((w) => w.includes("[域 E]") && w.includes("THIRD_PARTY_NOTICES.md")));

  // 5. Commit message validation
  assert.equal(validateCommitMessageText("feat(desktop): 新增 macOS 三语菜单\n\n- 补充菜单模板\n\nRelated: #1").ok, true);
  assert.equal(validateCommitMessageText("Merge branch 'main'").ok, true);
  assert.equal(validateCommitMessageText("fix(ui): 缺少空行和正文").ok, false);
  assert.equal(validateCommitMessageText("fix(ui): 结尾不能有句号。\n\n正文").ok, false);
});

test("runtime-manager loopback health probe ignores proxy env vars and spawnBackend appends quick-server.log tail", async (t) => {
  const healthSrv = createHttpServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: req.url === "/health" }));
  });
  await new Promise((resolve) => healthSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => healthSrv.close(() => resolve())));
  const port = healthSrv.address().port;

  const prevProxy = process.env.HTTP_PROXY;
  const prevHttps = process.env.HTTPS_PROXY;
  const prevAll = process.env.ALL_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  process.env.HTTPS_PROXY = "http://127.0.0.1:1";
  process.env.ALL_PROXY = "socks5://127.0.0.1:1";
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
    if (prevAll === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = prevAll;
  });

  const ok = await probeLoopbackHttpHealth(`http://127.0.0.1:${port}/health`, 1000);
  assert.equal(ok, true, "loopback health probe must connect directly even with unreachable proxy env vars");

  const dir = await temporary(t);
  const fakeRoot = path.join(dir, "fake-root");
  await mkdir(path.join(fakeRoot, "src"), { recursive: true });
  await mkdir(path.join(dir, "logs"), { recursive: true });
  await writeFile(path.join(fakeRoot, "src", "server.js"), 'console.error("EADDRINUSE fake bind crash on 127.0.0.1"); process.exit(1);\n', "utf8");
  const mgr = new RuntimeManager(fakeRoot, { dataDir: dir });
  mgr.nodeBinary = process.execPath;
  try {
    await assert.rejects(
      () => mgr.spawnBackend(mgr.generation, port + 100),
      (err) => {
        assert.match(err.message, /本地 MCP 服务启动/);
        assert.match(err.message, /EADDRINUSE fake bind crash/);
        return true;
      }
    );
    assert.match(readLastNonEmptyLogLine(mgr.serverLogPath), /EADDRINUSE fake bind crash/);
    assert.equal(await mgr.isLocalBackendHealthy(port, 1000), true);
  } finally {
    await mgr.dispose();
  }
});

test("App.jsx modular short action buttons align to 64x32px with trilingual anti-truncation guard", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /function getModShortBtnClass\(/);
  assert.ok(!appSrc.includes('className="h-8 shrink-0"'), "unaligned h-8 shrink-0 without 64px module must not remain");
  const usages = appSrc.match(/getModShortBtnClass\(/g) || [];
  assert.ok(usages.length >= 6, `expected >= 6 modular short button usages (including App & Settings), got ${usages.length}`);

  const { getUiCopy } = await import("../src/ui/copy.js");
  const fnMatch = appSrc.match(/function getModShortBtnClass\(label\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "getModShortBtnClass helper must exist");
  const evalCls = new Function(`${fnMatch[0]}; return getModShortBtnClass;`)();

  assert.equal(evalCls(getUiCopy("zh").desktop.connect.randomBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("zh").desktop.connect.switchDomainBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("zh").desktop.connect.goAuthBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("en").desktop.connect.switchDomainBtn), "h-8 w-[64px] shrink-0 px-0 justify-center");
  assert.equal(evalCls(getUiCopy("en").desktop.connect.goAuthBtn), "h-8 min-w-[64px] shrink-0 px-2 justify-center");
  assert.equal(evalCls(getUiCopy("ja").desktop.connect.cancelBtn), "h-8 min-w-[64px] shrink-0 px-2 justify-center");

  // Connected URL box locks to single-line h-[40px] (no break-all wrap jump) and CF/FRP standby reuses h-8 slot
  const urlScopeMatch = appSrc.match(/data-secret-scope="url"[\s\S]*?<\/div>\s*\) : local \?/);
  assert.ok(urlScopeMatch, "Expected connected URL data-secret-scope block in App.jsx");
  assert.match(urlScopeMatch[0], /h-\[40px\]\s+items-center/, "Connected URL container must lock to h-[40px] items-center");
  assert.equal(urlScopeMatch[0].includes("break-all"), false, "Connected URL must not use break-all multi-line wrap");
  assert.match(urlScopeMatch[0], /overflow-x-auto whitespace-nowrap/, "Revealed URL secret must stay single-line scrollable");
  assert.equal(appSrc.includes("dCopy.connect.cfContinuePickBtn"), false, "Connect panel CF standby must stay single-row without extra multi-line hint box");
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

test("footer background update indicator renders trilingual states only outside about page with >=13px and <=3px radius", async () => {
  const { getUiCopy } = await import("../src/ui/copy.js");
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  const fnMatch = appSrc.match(/function resolveFooterUpdateBadge\(updateInfo, settings, navCopy\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "resolveFooterUpdateBadge helper must exist in App.jsx");
  assert.match(appSrc, /view !== "about" \? resolveFooterUpdateBadge/);
  assert.match(appSrc, /data-footer-update-badge=\{badge\.kind\}.*rounded-\[2px\].*text-\[13px\]/s);

  const evalBadge = new Function(`${fnMatch[0]}; return resolveFooterUpdateBadge;`)();
  for (const locale of ["zh", "en", "ja"]) {
    const nav = getUiCopy(locale).desktop.nav;
    assert.ok(nav.updateDownloadingTip && nav.updateVerifyingTip && nav.updateReadyTip);
    const dl = evalBadge({ downloading: true, downloadProgress: 68 }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(dl.kind, "downloading");
    assert.ok(dl.label.includes("68%"));
    const ver = evalBadge({ verifying: true }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(ver.kind, "verifying");
    assert.equal(ver.label, nav.updateVerifyingTip);
    const rdy = evalBadge({ readyToApply: true, hasUpdate: true, latestVersion: "0.2.9" }, { updatePolicy: "auto_hot_notify_restart" }, nav);
    assert.equal(rdy.kind, "ready");
    assert.ok(rdy.label.includes("0.2.9"));
    assert.equal(evalBadge({ downloading: true, downloadProgress: 50 }, { updatePolicy: "disabled" }, nav), null);
  }
});

test("10x Windows O(1) swap, App-Layer ABI delta, pre-staging, and foreground vs silent feedback", async (t) => {
  const dir = await temporary(t);
  const { getUiCopy } = await import("../src/ui/copy.js");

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
  const updateState = req("../src/core/update-state.cjs");
  const { createRuntimeConfig } = await import("../src/core/config.js");
  const { createAuthService } = await import("../src/core/auth.js");
  const { createAuditLogger } = await import("../src/core/audit.js");
  const { createToolRegistry } = await import("../src/tools/registry.js");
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

test("Dispatch reliability: Antigravity busy queueing vs interrupt=true, waiting/approval inbox auto-delivery, native queue compat, and headless disk logs", async (t) => {
  const dir = await realpath(await temporary(t));
  const homeDir = path.join(dir, "home");
  const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
  const agSid = randomUUID();
  const agLog = path.join(brainDir, agSid, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(agLog), { recursive: true });

  const writeAgTranscript = async (entries, mtimeMs = Date.now()) => {
    await writeFile(agLog, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const dt = new Date(mtimeMs);
    await utimes(agLog, dt, dt);
  };

  let agEntries = [
    { type: "USER_INPUT", content: "old turn" },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "old reply", tool_calls: [] },
  ];
  await writeAgTranscript(agEntries, Date.now() - 60_000);

  let agMetaRunning = false;
  const agSentPrompts = [];
  const agCancelCalls = [];
  const agAdapter = createAntigravityAdapter({
    findLsExe: () => "language_server_mock",
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 54555, csrfToken: "csrf-rel" }),
    brainDir,
    homeDir,
    execAgentApi: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") {
        return { stdout: JSON.stringify({ running: agMetaRunning }), stderr: "" };
      }
      if (args[1] === "send-message") {
        agSentPrompts.push(args[args.length - 1]);
        return { stdout: "sent ok", stderr: "" };
      }
      return { stdout: "ok", stderr: "" };
    },
    fetchImpl: async (url) => {
      if (url.includes("CancelCascade")) {
        agCancelCalls.push(url);
        return { ok: true, text: async () => "{}" };
      }
      return { ok: true, text: async () => "{}" };
    },
  });

  // Mock headless CLI provider spawning real Node child process (supports live streaming log + mid-run cancel)
  const fakeCliScript = path.join(dir, "fake-claude-cli.cjs");
  await writeFile(
    fakeCliScript,
    [
      "const fs = require('node:fs');",
      "const prompt = process.argv[process.argv.length - 1] || '';",
      "console.log(JSON.stringify({ session_id: 'cl-live-1', type: 'assistant', message: { content: [{ type: 'text', text: 'streamed:' + prompt }] } }));",
      "console.error('diag-stderr secret-key=shhh123');",
      "if (prompt.includes('HOLD_FOR_CANCEL')) {",
      "  setInterval(() => { console.log('tick-line'); }, 40);",
      "} else if (prompt.includes('FAIL_NOW')) {",
      "  console.error('boom failure line');",
      "  process.exit(9);",
      "} else {",
      "  console.log(JSON.stringify({ type: 'result', result: 'cli-done:' + prompt }));",
      "}",
    ].join("\n"),
    "utf8"
  );
  const claudeAdapter = createClaudeAdapter({
    findBin: () => process.execPath,
    homeDir,
    env: {},
    authStatusFn: () => ({ loggedIn: true }),
    inboxRoot: path.join(dir, "claude-inbox-empty"),
  });
  // Wrap claudeAdapter.dispatch to pass fakeCliScript cleanly through real spawnAsyncCli
  const origClaudeDispatch = claudeAdapter.dispatch.bind(claudeAdapter);
  const wrappedClaude = {
    ...claudeAdapter,
    async dispatch(opts) {
      const child = (await import("../src/agents/providers/cli-runner.js")).spawnAsyncCli({
        bin: process.execPath,
        args: [fakeCliScript, "--prompt", opts.prompt],
        cwd: opts.cwd,
        taskId: opts.taskId,
        store: opts.store,
        parseLine: (await import("../src/agents/providers/claude.js")).parseClaudeLine,
        parseStderr: true,
      });
      return {
        pid: child.pid || null,
        status: "working",
        statusMessage: "Claude mock headless started",
        remoteStopSupported: true,
        transport: "claude_cli",
        foregroundVisible: false,
      };
    },
    async pushMessage(opts) {
      return await this.dispatch({ ...opts, prompt: opts.message });
    },
  };
  assert.ok(typeof origClaudeDispatch === "function");

  // Mock DSH HTTP RPC server supporting queue + pendingInput approval pause
  const dshHome = path.join(dir, ".dsh");
  await mkdir(dshHome, { recursive: true });
  const secretBytes = Buffer.alloc(32, 0x3a);
  const b64u = (buf) => Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
  await writeFile(
    path.join(dshHome, ".credentials.yaml"),
    `version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${b64u(secretBytes)}\n`,
    "utf8"
  );
  let dshRunning = true;
  let dshPendingInput = [];
  const dshPrompts = [];
  const dshServer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const envBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const method = req.url.replace(/^\/api\//, "");
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "server-response", rpcId: envBody.rpcId, result: { ok: true, value } }));
    };
    if (method === "session/list") return reply({ items: [{ sessionId: "session-cccccccc-1111-2222-3333-444444444444", blank: false }] });
    if (method === "workspace/create") return reply({ workspace: { workspaceId: "ws-dsh-1", path: dir } });
    if (method === "session/create") return reply({ sessionId: "session-cccccccc-1111-2222-3333-444444444444" });
    if (method === "session/prompt") {
      dshPrompts.push(envBody.payload?.args?.request);
      return reply({ accepted: true });
    }
    if (method === "session/state") {
      return reply({ cursor: 1, active: true, running: dshRunning, queue: [], pendingInput: dshPendingInput });
    }
    if (method === "session/events") {
      return reply({
        records: [
          {
            type: "approval/asked",
            data: { id: "dsh-req-42", toolName: "bash", command: "npm run deploy", reason: "Confirm deploy" },
          },
          { type: "assistant/message", message: { role: "assistant", content: [{ type: "text", text: "DSH finished" }] } },
        ],
      });
    }
    if (method === "session/cancel") {
      dshRunning = false;
      dshPendingInput = [];
      return reply({ accepted: true });
    }
    res.writeHead(404);
    res.end("nf");
  });
  await new Promise((r) => dshServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => dshServer.close(r)));
  const dshAdapter = createDshAdapter({
    findBin: () => "",
    dshHome,
    homeDir,
    serverUrls: [`http://127.0.0.1:${dshServer.address().port}`],
  });
  await dshAdapter.refreshProbe();

  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir,
    providers: new Map([
      ["antigravity", agAdapter],
      ["claude", wrappedClaude],
      ["dsh", dshAdapter],
    ]),
  });
  t.after(() => hub.close());

  // --- 1. Antigravity same-session busy queueing + auto-drain ---
  agMetaRunning = false;
  const agTask1 = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "step 1",
    from_agent: "coordinator",
  });
  assert.equal(agTask1.delivery, "push");
  assert.equal(agTask1.task.status, "working");
  assert.equal(agSentPrompts.length, 1);
  agMetaRunning = true;

  const agTask2 = await hub.dispatchTask({
    target: `ag:${agSid.slice(0, 8)}`,
    prompt: "step 2 should queue",
    from_agent: "coordinator",
  });
  assert.equal(agTask2.delivery, "queue");
  assert.equal(agTask2.queued, true);
  assert.equal(agTask2.queuePosition, 1);
  assert.equal(agTask2.blockingTaskId, agTask1.task.taskId);
  assert.equal(agTask2.task.status, "queued");
  // Critical: Task 1 must NOT be silently cancelled, and prompt 2 must NOT have been pushed yet!
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "working");
  assert.equal(agSentPrompts.length, 1);

  // Even after reconcileStaleTasks(atStartup: false), Task 1 remains working (no silent cancelled preemption!)
  hub.reconcileStaleTasks({ atStartup: false });
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "working");
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "queued");

  // Complete Turn 1 on disk + mark metadata idle -> polling/monitor auto-drains Task 2!
  agMetaRunning = false;
  agEntries.push({ type: "USER_INPUT", content: "step 1" });
  agEntries.push({ type: "PLANNER_RESPONSE", status: "DONE", content: "step 1 reply", tool_calls: [] });
  await writeAgTranscript(agEntries, Date.now() + 100);

  for (let i = 0; i < 40; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: agTask2.task.taskId });
    if (r.task.status === "working" && agSentPrompts.length === 2) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(hub.store.getTask(agTask1.task.taskId).status, "completed");
  assert.equal(agSentPrompts.length, 2);
  assert.match(agSentPrompts[1], /step 2 should queue/);
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "working");

  // --- 2. Explicit interrupt=true cancels active Task 2 and runs Task 3 immediately ---
  const agTask3 = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "urgent interrupt step 3",
    interrupt: true,
    from_agent: "coordinator",
  });
  assert.equal(agTask3.delivery, "push");
  assert.equal(agTask3.interrupted, true);
  assert.deepEqual(agTask3.interruptedTaskIds, [agTask2.task.taskId]);
  assert.equal(hub.store.getTask(agTask2.task.taskId).status, "cancelled");
  assert.ok(agCancelCalls.length >= 1);
  assert.equal(agSentPrompts.length, 3);

  // Clean up Task 3 into ask_question input_required -> verifies inbox auto-delivery & non-idle status!
  agEntries.push({
    type: "CORTEX_STEP_TYPE_ASK_QUESTION",
    id: "ag-ask-77",
    status: "WAITING_FOR_USER",
    content: "Should I apply migration?",
    args: { questions: [{ question: "Should I apply migration?" }] },
  });
  await writeAgTranscript(agEntries, Date.now() + 250_000);
  const agWaitingPoll = await hub.getOrUpdateResult({ task_id: agTask3.task.taskId, from_agent: "coordinator" });
  assert.equal(agWaitingPoll.task.status, "input_required");
  assert.equal(agWaitingPoll.task.uiStatus, "waiting");
  assert.ok(agWaitingPoll.inboxPiggyback?.unreadCount >= 1);
  const agListed = await hub.listAgents({ engine: "antigravity", include_sessions: true });
  assert.equal(agListed.discoveredSessions.find((s) => s.sessionId === agSid)?.status, "waiting");

  // --- 3. External busy detection (no active LocalMCP task) & auto-drain ---
  await hub.getOrUpdateResult({ task_id: agTask3.task.taskId, action: "complete", result_text: "done" });
  agMetaRunning = true;
  const extQueued = await hub.dispatchTask({
    target: `antigravity:${agSid}`,
    prompt: "wait for external busy turn",
    wait_seconds: 1,
  });
  assert.equal(extQueued.delivery, "queue");
  assert.equal(extQueued.queued, true);
  agMetaRunning = false;
  await hub.getOrUpdateResult({ task_id: extQueued.task.taskId, action: "cancel" });

  // --- 4. DSH waiting for approval auto-notifies coordinator + armed mesh-inbox & preserves native queue when running ---
  const coordMeshDir = path.join(homeDir, ".local-mcp", "mesh-inbox", "claude", "coord-mesh-1");
  await mkdir(path.join(coordMeshDir, "inbox"), { recursive: true });
  await mkdir(path.join(coordMeshDir, "received"), { recursive: true });
  await writeFile(
    path.join(coordMeshDir, "armed.json"),
    JSON.stringify({ v: 1, engine: "claude", session: "coord-mesh-1", pid: process.pid, heartbeatAt: Date.now() }),
    "utf8"
  );

  const dshT1 = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "run dsh task 1",
    from_agent: "coordinator",
    reply_to: "claude:coord-mesh-1",
  });
  assert.equal(dshT1.delivery, "push");
  assert.equal(dshT1.transport, "dsh_http");

  // While running (not input_required), DSH HTTP native queue works without cancelling T1
  const dshNativeQ = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "native dsh queued turn",
    from_agent: "coordinator",
  });
  assert.equal(dshNativeQ.delivery, "push");
  assert.equal(dshPrompts.length, 2);
  assert.equal(hub.store.getTask(dshT1.task.taskId).status, "working");

  // Now DSH enters waiting for approval (string fallback + approval/asked from session/events)
  dshPendingInput = ["approval"];
  const dshPoll = await hub.getOrUpdateResult({ task_id: dshT1.task.taskId, from_agent: "coordinator" });
  assert.equal(dshPoll.task.status, "input_required");
  assert.equal(dshPoll.task.uiStatus, "waiting_approval");
  assert.equal(dshPoll.task.inputRequests?.dsh_approval?.requestId, "dsh-req-42");

  // While waiting approval, a new dispatch MUST queue behind in Hub rather than firing over approval!
  const dshBlockedQ = await hub.dispatchTask({
    target: "dsh:session-cccccccc-1111-2222-3333-444444444444",
    prompt: "wait behind approval",
    from_agent: "coordinator",
  });
  assert.equal(dshBlockedQ.delivery, "queue");
  assert.equal(dshBlockedQ.queued, true);

  const coordInbox = await hub.notifyOrInbox({ action: "inbox", from_agent: "coordinator", include_read: true });
  const dshAlert = coordInbox.messages.find((m) => m.taskId === dshT1.task.taskId && m.delivery === "approval_wait");
  assert.ok(dshAlert, "DSH approval should auto-deliver structured message to coordinator inbox");
  assert.match(dshAlert.content, /dsh-req-42/);
  assert.match(dshAlert.content, /npm run deploy/);
  assert.match(dshAlert.content, /agent_notify/);
  // Also delivered atomically into armed claude mesh-inbox directory
  const { readdirSync: readDirSyncLocal } = await import("node:fs");
  let meshFiles = [];
  for (let i = 0; i < 30; i += 1) {
    meshFiles = readDirSyncLocal(path.join(coordMeshDir, "inbox")).filter((f) => f.endsWith(".json"));
    if (meshFiles.length > 0) break;
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.equal(meshFiles.length, 1);
  const meshEnv = JSON.parse(await readFile(path.join(coordMeshDir, "inbox", meshFiles[0]), "utf8"));
  assert.match(meshEnv.body, /dsh-req-42/);
  assert.match(meshEnv.body, /npm run deploy/);
  await hub.getOrUpdateResult({ task_id: dshBlockedQ.task.taskId, action: "cancel" });
  dshPendingInput = [];
  dshRunning = false;
  await hub.getOrUpdateResult({ task_id: dshT1.task.taskId, action: "complete", result_text: "ok" });
  await hub.getOrUpdateResult({ task_id: dshNativeQ.task.taskId, action: "complete", result_text: "ok" });

  // --- 5. Headless CLI task streaming log + logPath + logTail on cancel and failure ---
  const cliHold = await hub.dispatchTask({
    engine: "claude",
    prompt: "HOLD_FOR_CANCEL",
    cwd: dir,
    headless: true,
    from_agent: "coordinator",
  });
  assert.ok(cliHold.task.logPath);
  assert.ok(cliHold.task.logPath.endsWith(`${cliHold.task.taskId}.log`));
  for (let i = 0; i < 60; i += 1) {
    const txt = existsSync(cliHold.task.logPath) ? await readFile(cliHold.task.logPath, "utf8") : "";
    if (txt.includes("tick-line") && txt.includes("[stderr]")) break;
    await new Promise((res) => setTimeout(res, 30));
  }
  const cancelledCli = await hub.getOrUpdateResult({
    task_id: cliHold.task.taskId,
    action: "cancel",
    message: "stop mid-run",
  });
  assert.equal(cancelledCli.task.status, "cancelled");
  assert.equal(cancelledCli.logPath, cliHold.task.logPath);
  assert.match(cancelledCli.logTail || "", /tick-line/);
  assert.match(cancelledCli.logTail || "", /\[cancel\] stop mid-run/);
  assert.ok(!(await readFile(cliHold.task.logPath, "utf8")).includes("shhh123"));

  const cliFail = await hub.dispatchTask({
    engine: "claude",
    prompt: "FAIL_NOW",
    cwd: dir,
    headless: true,
    from_agent: "coordinator",
  });
  let failedRes = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: cliFail.task.taskId });
    if (r.task.status === "failed") {
      failedRes = r;
      break;
    }
    await new Promise((res) => setTimeout(res, 30));
  }
  assert.ok(failedRes, "Failing CLI task should transition to failed");
  assert.equal(failedRes.logPath, cliFail.task.logPath);
  assert.equal(failedRes.task.logPath, cliFail.task.logPath);
  assert.match(failedRes.logTail || "", /boom failure line/);
  assert.match(failedRes.logTail || "", /\[exit\] code=9/);
});

test("OAuth multi-instance persistence merges clients without overwrite, enforces strict redirect_uri, and keeps ?secret-key= /mcp working across restarts", async t => {
  const dir = await temporary(t);
  const envFile = path.join(dir, ".env");
  const secretKey = "multi-oauth-secret-key-alpha-123";
  await writeFile(
    envFile,
    [
      "CONNECTION_MODE=tunnel",
      "HOST=127.0.0.1",
      `SECRET_KEY=${secretKey}`,
      `PUBLIC_MCP_URL=https://multi.example.com`,
      `LOCAL_CONTROL_ROOTS=${dir}`,
      "ALLOW_AGENTS=0",
    ].join("\n") + "\n",
    "utf8"
  );

  const req = (body = "", method = "POST", headers = {}) => ({
    method,
    headers: { "content-type": "application/json", ...headers },
    async *[Symbol.asyncIterator]() {
      if (body) yield Buffer.from(body);
    },
  });
  const resObj = () => ({
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(body = "") {
      this.body = body;
    },
  });

  // 1. Overlapping multi-instance createAuthService sharing runtimeDir: registering Client 2 must NOT overwrite Client 1
  const cfgA = createRuntimeConfig({ cwd: dir });
  const cfgB = createRuntimeConfig({ cwd: dir });
  const authA = createAuthService({ config: cfgA });
  const authB = createAuthService({ config: cfgB });

  const regA = resObj();
  await authA.handleRegister(
    req(JSON.stringify({ client_name: "ClientA", redirect_uris: ["http://localhost:4101/callback"] })),
    regA
  );
  assert.equal(regA.status, 201);
  const clientA = JSON.parse(regA.body).client_id;

  const regB = resObj();
  await authB.handleRegister(
    req(JSON.stringify({ client_name: "ClientB", redirect_uris: ["http://localhost:4102/callback"] })),
    regB
  );
  assert.equal(regB.status, 201);
  const clientB = JSON.parse(regB.body).client_id;

  const persisted = JSON.parse(await readFile(path.join(cfgA.state.artifactDir, "oauth-clients.json"), "utf8"));
  const ids = persisted.clients.map((c) => c.clientId);
  assert.ok(ids.includes(clientA), "ClientA must survive concurrent ClientB registration");
  assert.ok(ids.includes(clientB), "ClientB must be persisted");

  // 2. Strict redirect_uri comparison in register, authorize (GET & POST), and token exchange
  const badReg = resObj();
  await authA.handleRegister(
    req(JSON.stringify({ client_name: "BadPad", redirect_uris: [" http://localhost:4101/callback "] })),
    badReg
  );
  assert.equal(badReg.status, 400);

  const verifier = randomUUID() + randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  for (const mismatchRedirect of [
    "http://localhost:4101/callback/",
    "http://localhost:4109/callback",
    "http://127.0.0.1:4101/callback",
    "",
  ]) {
    const q = new URLSearchParams({
      client_id: clientA,
      redirect_uri: mismatchRedirect,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const getBad = resObj();
    await authB.handleAuthorize(req("", "GET"), getBad, new URL(`http://localhost/oauth/authorize?${q}`));
    assert.equal(getBad.status, 400);
    assert.match(String(getBad.body), /Unknown client_id or redirect_uri/);

    const postBad = resObj();
    await authB.handleAuthorize(
      req(new URLSearchParams({
        client_id: clientA,
        redirect_uri: mismatchRedirect,
        code_challenge: challenge,
        code_challenge_method: "S256",
        approve: "1",
        pin: secretKey,
      }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
      postBad,
      new URL("http://localhost/oauth/authorize")
    );
    assert.equal(postBad.status, 400);
    assert.match(String(postBad.body), /Unknown client_id or redirect_uri/);
  }

  // Instance B authorizes Client A (registered only on Instance A!), then fresh restarted Instance C exchanges the code
  const authPost = resObj();
  await authB.handleAuthorize(
    req(new URLSearchParams({
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "local.read local.control",
      approve: "1",
      pin: secretKey,
      state: "st-cross-1",
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    authPost,
    new URL("http://localhost/oauth/authorize")
  );
  assert.equal(authPost.status, 302);
  const code1 = new URL(authPost.headers.Location).searchParams.get("code");
  assert.ok(code1);

  const authC = createAuthService({ config: createRuntimeConfig({ cwd: dir }) });
  const tokMismatch = resObj();
  await authC.handleToken(
    req(new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback/",
      code: code1,
      code_verifier: verifier,
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    tokMismatch
  );
  assert.equal(tokMismatch.status, 400);
  assert.match(String(tokMismatch.body), /redirect_uri mismatch/);

  // Consumed code cannot be replayed on Instance A even after mismatch failure
  const tokReplayAfterFail = resObj();
  await authA.handleToken(
    req(new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback",
      code: code1,
      code_verifier: verifier,
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    tokReplayAfterFail
  );
  assert.equal(tokReplayAfterFail.status, 400);

  // Mint second code on Instance A and redeem on fresh Instance C across restart
  const authPost2 = resObj();
  await authA.handleAuthorize(
    req(new URLSearchParams({
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "local.read local.control",
      approve: "1",
      pin: secretKey,
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    authPost2,
    new URL("http://localhost/oauth/authorize")
  );
  assert.equal(authPost2.status, 302);
  const code2 = new URL(authPost2.headers.Location).searchParams.get("code");

  const tokOk = resObj();
  await authC.handleToken(
    req(new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback",
      code: code2,
      code_verifier: verifier,
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    tokOk
  );
  assert.equal(tokOk.status, 200);
  const accessToken = JSON.parse(tokOk.body).access_token;
  assert.ok(accessToken);

  // Replaying code2 on Instance B must fail
  const tokReplay2 = resObj();
  await authB.handleToken(
    req(new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientA,
      redirect_uri: "http://localhost:4101/callback",
      code: code2,
      code_verifier: verifier,
    }).toString(), "POST", { "content-type": "application/x-www-form-urlencoded" }),
    tokReplay2
  );
  assert.equal(tokReplay2.status, 400);

  // 3. Real child server restart verifying ?secret-key= /mcp initialize + Mcp-Session-Id + OAuth persistence end-to-end
  async function findFreePort() {
    const srv = createHttpServer();
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    await new Promise((resolve) => srv.close(resolve));
    return port;
  }
  async function startRealServer(port) {
    const child = spawn(process.execPath, [path.join(root, "src", "server.js")], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), LOCALMCP_RUNTIME_DIR: dir, ALLOW_AGENTS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const origin = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i += 1) {
      try {
        const h = await fetch(`${origin}/health`);
        if (h.status === 200) return { child, origin };
      } catch {}
      await delay(80);
    }
    try { child.kill("SIGKILL"); } catch {}
    throw new Error("Server failed to boot in time");
  }

  const p1 = await findFreePort();
  const s1 = await startRealServer(p1);
  let mcpSessionId = "";
  try {
    const initRes = await fetch(`${s1.origin}/mcp?secret-key=${encodeURIComponent(secretKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "RestartCheck", version: "1.0" }, capabilities: {} },
      }),
    });
    assert.equal(initRes.status, 200);
    mcpSessionId = initRes.headers.get("mcp-session-id") || "";
    assert.ok(mcpSessionId);
  } finally {
    s1.child.kill("SIGTERM");
    await delay(150);
  }

  const p2 = await findFreePort();
  const s2 = await startRealServer(p2);
  t.after(() => {
    try { s2.child.kill("SIGKILL"); } catch {}
  });
  try {
    // ?secret-key= works after restart
    const toolsRes = await fetch(`${s2.origin}/mcp?secret-key=${encodeURIComponent(secretKey)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": mcpSessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = await toolsRes.json();
    assert.ok(Array.isArray(toolsJson.result?.tools) && toolsJson.result.tools.length > 0);

    // Persisted Mcp-Session-Id opens SSE stream with ?secret-key= across restart
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${s2.origin}/mcp?secret-key=${encodeURIComponent(secretKey)}`, {
      headers: { Accept: "text/event-stream", "Mcp-Session-Id": mcpSessionId },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("mcp-session-id"), mcpSessionId);
    sseAbort.abort();

    // OAuth Bearer token issued before restart also authenticates after restart
    const oauthToolsRes = await fetch(`${s2.origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    assert.equal(oauthToolsRes.status, 200);
  } finally {
    s2.child.kill("SIGTERM");
  }
});

test("Interactive shell manager supports Tab completion (paths/commands) and Ctrl+D EOF signal", async t => {
  const dir = await temporary(t);
  await mkdir(path.join(dir, "alpha_dir"), { recursive: true });
  await writeFile(path.join(dir, "alpha_dir", "nested.txt"), "ok\n", "utf8");
  await writeFile(path.join(dir, "alpha_file.js"), "console.log(1)\n", "utf8");
  await mkdir(path.join(dir, "space folder"), { recursive: true });
  await writeFile(path.join(dir, "space folder", "doc.md"), "# hi\n", "utf8");

  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: "shell-complete-secret-999",
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_SHELL: "1",
      ALLOW_AGENTS: "0",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: dir,
    defaultCwd: dir,
    getAllowedRoots: () => [dir],
    resolveAllowedCwd: async (p) => p || dir,
    audit: async () => {},
    providers: new Map(),
  });
  const uiRouter = createUiRouter({ config, auth, hub, audit });
  t.after(() => {
    uiRouter.close();
    void hub.close?.().catch(() => {});
  });

  const srv = createHttpServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    void uiRouter.handle(req, res, url).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("Not found");
      }
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "shell-complete-secret-999" }),
  });
  assert.equal(loginRes.status, 200);
  const cookieHeader = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const openRes = await fetch(`${origin}/api/ui/shell/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ cwd: dir }),
  });
  assert.equal(openRes.status, 200);
  const shellId = (await openRes.json()).shell.id;

  // Multi-match path prefix -> returns candidates & commonPrefix
  const compMultiRes = await fetch(`${origin}/api/ui/shell/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, line: "cat al", cursor: 6 }),
  });
  assert.equal(compMultiRes.status, 200);
  const compMulti = await compMultiRes.json();
  assert.equal(compMulti.commonPrefix, "alpha_");
  assert.ok(compMulti.candidates.some((c) => c.label.startsWith("alpha_dir")));
  assert.ok(compMulti.candidates.some((c) => c.label === "alpha_file.js"));

  // Single directory match preserves directory trailing slash
  const compDirRes = await fetch(`${origin}/api/ui/shell/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, line: "cat alpha_d", cursor: 11 }),
  });
  const compDir = await compDirRes.json();
  assert.equal(compDir.candidates.length, 1);
  assert.equal(compDir.candidates[0].isDir, true);
  assert.match(compDir.candidates[0].text, /^alpha_dir[\\/]$/);

  // Space-containing directory quotes safely
  const compSpaceRes = await fetch(`${origin}/api/ui/shell/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, line: 'cd "space f', cursor: 11 }),
  });
  const compSpace = await compSpaceRes.json();
  assert.equal(compSpace.candidates.length, 1);
  assert.match(compSpace.candidates[0].text, /^"space folder[\\/]$/);

  // Command completion on first token
  const compCmdRes = await fetch(`${origin}/api/ui/shell/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, line: "gi", cursor: 2 }),
  });
  const compCmd = await compCmdRes.json();
  assert.ok(compCmd.candidates.some((c) => c.text === "git"));

  // Outside root returns empty safely
  const compOutsideRes = await fetch(`${origin}/api/ui/shell/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, line: "cat ../../../not_allowed", cursor: 24 }),
  });
  assert.equal(compOutsideRes.status, 200);
  const compOutside = await compOutsideRes.json();
  assert.equal(compOutside.candidates.length, 0);

  // Ctrl+D (EOF) closes stdin cleanly and exits shell
  const eofRes = await fetch(`${origin}/api/ui/shell/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ id: shellId, data: "", echo: false, signal: "eof" }),
  });
  assert.equal(eofRes.status, 200);
  let closedCleanly = false;
  for (let i = 0; i < 40; i += 1) {
    const outRes = await fetch(`${origin}/api/ui/shell/output?id=${encodeURIComponent(shellId)}&since=0`, {
      headers: { Cookie: cookieHeader },
    });
    const outJson = await outRes.json();
    const joined = (outJson.chunks || []).map((c) => c.data).join("");
    if (outJson.shell?.status === "exited" && joined.includes("^D")) {
      closedCleanly = true;
      break;
    }
    await delay(100);
  }
  assert.equal(closedCleanly, true, "EOF signal should append ^D and cleanly exit shell");
});

test("Multi-instance desktop isolation, port conflict classification, and fixed-tunnel anti-hijack leases", async t => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const coord = require("../src/core/instance-coordination.cjs");
  const { startTunnel } = await import("../src/cli/tunnel.js");

  const tmpRoot = await temporary(t);
  const coordDir = path.join(tmpRoot, "coord-locks");
  const profilesDir = path.join(tmpRoot, "profiles");

  // 1. Multi-instance argv / Ctrl modifier parsing & auto slot allocation with dead-lock reclaim
  assert.deepEqual(coord.parseDesktopMultiInstanceArgs(["--profile=Work_Alpha"], {}), {
    profileSlug: "work_alpha",
    wantsNewInstance: false,
    explicitMulti: true,
  });
  assert.deepEqual(coord.parseDesktopMultiInstanceArgs(["--new-instance"], {}), {
    profileSlug: "",
    wantsNewInstance: true,
    explicitMulti: true,
  });
  assert.equal(coord.detectCtrlLaunchModifier({ platform: "linux", argv: ["--ctrl-multi"], env: {} }), true);
  assert.equal(coord.detectCtrlLaunchModifier({ platform: "linux", argv: [], env: { LOCAL_MCP_CTRL_LAUNCH: "1" } }), true);

  // Use a separate live child pid as slot owner so isInstanceLockAlive stays true
  const holderProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try { holderProc.kill("SIGKILL"); } catch {}
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  const slotA = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: holderProc.pid });
  assert.equal(slotA.slotName, "instance-2");
  const slotB = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: process.pid });
  assert.equal(slotB.slotName, "instance-3");
  assert.notEqual(slotA.dataDir, slotB.dataDir);
  coord.releaseInstanceLockFile({ dataDir: slotB.dataDir, pid: process.pid });

  // Dead PID slot must be reclaimable cleanly
  await writeFile(
    path.join(profilesDir, "instance-2", "instance.lock.json"),
    JSON.stringify({ pid: 9999999, instanceId: "desktop:instance-2" }),
    "utf8"
  );
  const reclaimed = coord.allocateAutoInstanceSlot({ baseProfilesDir: profilesDir, ownerPid: process.pid });
  assert.equal(reclaimed.slotName, "instance-2");
  coord.releaseInstanceLockFile({ dataDir: reclaimed.dataDir, pid: process.pid });

  // 2. RuntimeManager isolated instances: separate artifactDir, deviceId, secretKey & port conflict owner detection
  const dirA = path.join(tmpRoot, "deskA");
  const dirB = path.join(tmpRoot, "deskB");
  const rmA = new RuntimeManager(root, {
    dataDir: dirA,
    homedir: tmpRoot,
    coordDir,
    instanceId: "desktop:default",
    nodeBinary: process.execPath,
    allowQuickFallbackOnConflict: false,
  });
  const rmB = new RuntimeManager(root, {
    dataDir: dirB,
    homedir: tmpRoot,
    coordDir,
    instanceId: "desktop:work",
    isIsolatedInstance: true,
    nodeBinary: process.execPath,
    allowQuickFallbackOnConflict: false,
  });
  rmA.settings.allowedRoots = [dirA];
  rmB.settings.allowedRoots = [dirB];
  t.after(async () => {
    await rmB.dispose().catch(() => {});
    await rmA.dispose().catch(() => {});
  });

  await rmA.initialize();
  await rmB.initialize();
  assert.ok(rmA._deviceId && rmB._deviceId);
  assert.notEqual(rmA._deviceId, rmB._deviceId, "Isolated instances must have distinct deviceIds");
  assert.notEqual(rmA.artifactDir, rmB.artifactDir);
  assert.notEqual(rmA.tsfunnelStateDir, rmB.tsfunnelStateDir);

  // Occupy a sticky port with a real HTTP server claiming /health (simulating another LocalMCP instance)
  const netMod = await import("node:net");
  const extConns = new Set();
  const extSock = netMod.createServer((s) => {
    extConns.add(s);
    s.on("close", () => extConns.delete(s));
  });
  await new Promise((resolve) => extSock.listen(0, "127.0.0.1", resolve));
  const extPort = extSock.address().port;
  t.after(() => {
    for (const s of extConns) {
      try { s.destroy(); } catch {}
    }
    return new Promise((resolve) => extSock.close(resolve));
  });

  // Pick a port inside 20000..45000 for external socket test & localmcp registry test
  const probeFree = await coord.pickAvailablePort({ min: 25000, max: 35000, coordDir });
  const occupiedPort = probeFree.port;
  const occSrv = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "local-mcp", deviceId: rmA._deviceId, mcpPath: "/mcp" }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => occSrv.listen(occupiedPort, "127.0.0.1", resolve));
  t.after(() => {
    occSrv.closeAllConnections?.();
    return new Promise((resolve) => occSrv.close(resolve));
  });

  coord.registerActiveInstancePort({
    coordDir,
    instanceKey: dirA,
    pid: holderProc.pid,
    mode: "desktop",
    instanceId: "desktop:default",
    deviceId: rmA._deviceId,
    dataDir: dirA,
    port: occupiedPort,
  });
  const localConflict = await coord.inspectPortConflict({
    port: occupiedPort,
    coordDir,
    selfPid: process.pid,
    selfDataDir: dirB,
  });
  assert.equal(localConflict.ok, false);
  assert.equal(localConflict.ownerKind, "localmcp-instance");
  assert.equal(localConflict.ownerInfo?.instanceId, "desktop:default");

  const extConflict = await coord.inspectPortConflict({
    port: extPort,
    coordDir,
    selfPid: process.pid,
    selfDataDir: dirB,
  });
  assert.equal(extConflict.ok, false);
  assert.equal(extConflict.ownerKind, "external");

  // Force rmB preferredLocalPort = occupiedPort -> emits local-port-changed & switches cleanly
  let portChangedEvent = null;
  rmB.on("local-port-changed", (ev) => { portChangedEvent = ev; });
  rmB.settings.preferredLocalPort = occupiedPort;
  const resolvedPortB = await rmB.resolveStickyLocalPort();
  assert.notEqual(resolvedPortB, occupiedPort);
  assert.ok(portChangedEvent && portChangedEvent.ownerKind === "localmcp-instance");
  assert.equal(portChangedEvent.previousPort, occupiedPort);
  assert.equal(portChangedEvent.nextPort, resolvedPortB);

  // 3. Fixed-tunnel anti-hijack leases across cloudflare_auth, frp_custom, and tailscale_funnel
  for (const scenario of [
    {
      provider: "cloudflare_auth",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "cloudflare_auth",
        hostname: "fixed.example.com",
        cfTunnelId: "11111111-2222-3333-4444-555555555555",
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "cloudflare_auth";
        rm.settings.cfAuthHostname = "fixed.example.com";
        rm.settings.cfAuthTunnelName = "mcp-fixed";
      },
      cliCfg: { tunnel: "cloudflare_auth", cfToken: "tok", cfHostname: "fixed.example.com" },
    },
    {
      provider: "frp_custom",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "frp_custom",
        frpServerAddr: "frp.example.com",
        frpServerPort: 7000,
        frpProxyType: "http",
        frpCustomDomain: "frp-mcp.example.com",
        frpPublicUrl: "https://frp-mcp.example.com",
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "frp_custom";
        rm.settings.frpServerAddr = "frp.example.com";
        rm.settings.frpServerPort = 7000;
        rm.settings.frpProxyType = "http";
        rm.settings.frpCustomDomain = "frp-mcp.example.com";
        rm.settings.frpPublicUrl = "https://frp-mcp.example.com";
      },
      cliCfg: { tunnel: "frp_custom", frpServer: "frp.example.com", frpPort: 7000, frpDomain: "frp-mcp.example.com" },
    },
    {
      provider: "tailscale_funnel",
      keysMeta: coord.buildFixedTunnelResourceKeys({
        provider: "tailscale_funnel",
        tsHostname: "shared-ts-node",
        tsStateDir: rmB.tsfunnelStateDir,
      }),
      setupSettings: (rm) => {
        rm.settings.tunnelProvider = "tailscale_funnel";
        rm.settings.tailscaleHostname = "shared-ts-node";
      },
      cliCfg: { tunnel: "tailscale_funnel", tsHostname: "shared-ts-node" },
    },
  ]) {
    // Active holder process holds fixed tunnel lease
    const holderLeaseRes = coord.acquireTunnelLease({
      coordDir,
      provider: scenario.provider,
      displayTarget: scenario.keysMeta.displayTarget,
      keys: scenario.keysMeta.keys,
      owner: {
        pid: holderProc.pid,
        instanceId: "desktop:default",
        deviceId: rmA._deviceId,
        dataDir: dirA,
        port: occupiedPort,
        mode: "desktop",
      },
    });
    assert.equal(holderLeaseRes.ok, true);

    // Instance B (Desktop) refuses to steal and downgrades cleanly to local mode with conflict notice
    rmB.sessionForcedLocal = false;
    rmB.tunnelConflictNotice = null;
    scenario.setupSettings(rmB);
    rmB.generation += 1;
    let downgradedEv = null;
    const onDown = (ev) => { downgradedEv = ev; };
    rmB.once("tunnel-conflict-downgrade", onDown);
    const fallbackOrigin = await rmB.connectAndVerifyTunnel(scenario.provider, rmB.generation, resolvedPortB, "sec-123");
    assert.equal(fallbackOrigin, `http://127.0.0.1:${resolvedPortB}`);
    assert.equal(rmB.activeProvider, "local");
    assert.equal(rmB.isSessionLocalMode(), true);
    assert.ok(downgradedEv && downgradedEv.provider === scenario.provider && downgradedEv.downgradedTo === "local");
    assert.equal(rmB.getSnapshot().tunnelConflict?.holderPid, holderProc.pid);
    // Original holder lease must still exist on disk untouched!
    assert.equal(existsSync(holderLeaseRes.lease.files[0]), true);

    // CLI startTunnel also refuses to steal and degrades safely to local
    const cliNotes = [];
    const cliTunnel = await startTunnel(
      { ...scenario.cliCfg, coordDir, quickFallback: false, onStatus: (m) => cliNotes.push(m) },
      resolvedPortB,
      dirB
    );
    assert.equal(cliTunnel.provider, "local");
    assert.equal(cliTunnel.downgradedFrom, scenario.provider);
    assert.ok(cliNotes.some((n) => n.includes(String(holderProc.pid))));

    holderLeaseRes.lease.release();
  }

  // 4. Stale lease from dead PID is automatically cleared & re-acquired
  const staleMeta = coord.buildFixedTunnelResourceKeys({
    provider: "frp_custom",
    frpServerAddr: "frp.example.com",
    frpServerPort: 7000,
    frpCustomDomain: "stale.example.com",
  });
  const staleLease = coord.acquireTunnelLease({
    coordDir,
    provider: "frp_custom",
    displayTarget: "stale.example.com",
    keys: staleMeta.keys,
    owner: { pid: 9999999, instanceId: "dead-inst", dataDir: path.join(tmpRoot, "dead") },
  });
  assert.equal(staleLease.ok, true);
  const takeover = coord.acquireTunnelLease({
    coordDir,
    provider: "frp_custom",
    displayTarget: "stale.example.com",
    keys: staleMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:work", dataDir: dirB },
  });
  assert.equal(takeover.ok, true, "Dead-PID lease must be reclaimable cleanly");
  takeover.lease.release();
});

test("Issue #17: repo-wide windowsHide:true gate, run_command .cmd/bat & Electron isolation, code_diagnostics, and PowerShell hidden defaults", async (t) => {
  // 1. Static gate across every JS/CJS/MJS file in src/, desktop/, bin/ referencing child_process
  const walkCodeFiles = async (dirPath, out = []) => {
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      if (["renderer-dist", "renderer-src", "node_modules", ".generated"].includes(entry.name)) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) await walkCodeFiles(full, out);
      else if (/\.(?:js|cjs|mjs)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  const extractParenBody = (src, openIdx) => {
    let depth = 0;
    let quote = "";
    let esc = false;
    for (let i = openIdx; i < src.length; i += 1) {
      const ch = src[i];
      if (esc) {
        esc = false;
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          esc = true;
          continue;
        }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
        i += 1;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return src.slice(openIdx, i + 1);
      }
    }
    return src.slice(openIdx);
  };
  const callRe = /(?<![.\w$])(spawn|spawnSync|execFile|execFileSync|exec|execSync|execFileAsync|execAsync)\s*\(/g;
  const codeFiles = [
    ...(await walkCodeFiles(path.join(root, "src"))),
    ...(await walkCodeFiles(path.join(root, "desktop"))),
    ...(await walkCodeFiles(path.join(root, "bin"))),
  ];
  const violations = [];
  for (const filePath of codeFiles) {
    const src = await readFile(filePath, "utf8");
    if (!/(?:node:)?child_process/.test(src)) continue;
    const lines = src.split(/\r?\n/);
    let match;
    callRe.lastIndex = 0;
    while ((match = callRe.exec(src)) !== null) {
      const lineNum = src.slice(0, match.index).split(/\r?\n/).length;
      const lineText = lines[lineNum - 1] || "";
      if (/^\s*(?:\/\/|\*)/.test(lineText)) continue;
      const prev = src.slice(Math.max(0, match.index - 24), match.index);
      if (/\bfunction\s+$/.test(prev) || /(?:\bdb|sqlite)\s*\.\s*$/.test(prev)) continue;
      const openIdx = src.indexOf("(", match.index);
      const callBody = extractParenBody(src, openIdx);
      if (/windowsHide\s*:\s*false/.test(callBody) || !/windowsHide\s*:\s*true/.test(callBody)) {
        violations.push(`${path.relative(root, filePath)}:${lineNum} (${match[1]})`);
      }
    }
  }
  assert.deepEqual(violations, [], `Missing or false windowsHide in child_process calls: ${violations.join(", ")}`);

  // 2. Contract assertions for PowerShell -WindowStyle Hidden, open_target foreground/background boundary, and cua-push
  const systemSrc = await readFile(path.join(root, "src", "tools", "system.js"), "utf8");
  assert.match(systemSrc, /"-WindowStyle",\s*"Hidden",\s*"-ExecutionPolicy",\s*"Bypass",\s*"-Command"/);
  assert.match(systemSrc, /Start-Process:WindowStyle/);
  const openStart = systemSrc.indexOf('name: "open_target"');
  const openEnd = systemSrc.indexOf('name: "run_applescript"', openStart);
  assert.ok(openStart > 0 && openEnd > openStart);
  const openTargetBlock = systemSrc.slice(openStart, openEnd);
  assert.match(openTargetBlock, /keepBackground:\s*true/);
  assert.match(openTargetBlock, /background\s*\?\s*"Minimized"\s*:\s*"Normal"/);
  assert.match(openTargetBlock, /background\s*\?\s*\["-g",\s*resolvedTarget\]\s*:\s*\[resolvedTarget\]/);
  const cuaPushSrc = await readFile(path.join(root, "src", "agents", "cua-push.js"), "utf8");
  assert.doesNotMatch(cuaPushSrc, /windowsHide\s*:\s*false/);

  // 3. resolveRunCommandInvocation, parsePosixPsTaggedPids, isPosixProcessAlive & buildDiagnosticExecution unit assertions (incl. macOS LSUIElement Helper)
  const {
    buildWindowsCmdCommandLine,
    isPosixProcessAlive,
    parseLinuxProcStatState,
    parsePosixPsTaggedPids,
    resolveRunCommandInvocation,
    runPowerShell,
    spawnCollected,
  } = await import("../src/tools/system.js");
  assert.deepEqual(
    parsePosixPsTaggedPids(
      "  101 /bin/ps eww __LMCP_EXEC_TAG=abc123\n  202 /usr/local/bin/node __LMCP_EXEC_TAG=abc123\n  303 /usr/local/bin/node __LMCP_EXEC_TAG=other",
      "abc123",
      { selfPid: 101 }
    ),
    [202]
  );
  assert.equal(parseLinuxProcStatState("123 (node) S 1 1 1"), "S");
  assert.equal(parseLinuxProcStatState("456 (Web Content (1)) Z 1 1 1"), "Z");
  assert.equal(parseLinuxProcStatState(""), "");
  assert.equal(
    isPosixProcessAlive(456, {
      platform: "linux",
      killFn: () => {},
      readFileSyncFn: () => "456 (node) Z 1 1 1",
    }),
    false
  );
  assert.equal(
    isPosixProcessAlive(456, {
      platform: "linux",
      killFn: () => {},
      readFileSyncFn: () => {
        const err = new Error("missing");
        err.code = "ENOENT";
        throw err;
      },
    }),
    false
  );
  assert.equal(
    isPosixProcessAlive(456, {
      platform: "linux",
      killFn: () => {},
      readFileSyncFn: () => "456 (node) S 1 1 1",
    }),
    true
  );
  assert.equal(
    isPosixProcessAlive(456, {
      platform: "darwin",
      killFn: () => {
        const err = new Error("perm");
        err.code = "EPERM";
        throw err;
      },
    }),
    true
  );
  const { buildDiagnosticExecution } = await import("../src/tools/diagnostics.js");

  assert.throws(() => buildWindowsCmdCommandLine("npm.cmd", ["ok", "bad\ncmd"]), /newlines or NUL/);
  const winCmdLine = buildWindowsCmdCommandLine("C:\\Program Files\\Tool\\tool.cmd", ["hello world", "a&calc"]);
  assert.match(winCmdLine, /^".*"$/);
  const batSpec = resolveRunCommandInvocation("npm.cmd", ["--version"], {
    platform: "win32",
    cmdBinary: "C:\\Windows\\System32\\cmd.exe",
    baseEnv: { PATH: process.env.PATH || "" },
  });
  assert.equal(batSpec.bin, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(batSpec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(batSpec.windowsVerbatimArguments, true);

  const fakeWinExe = "C:\\Users\\Alice\\AppData\\Local\\Programs\\LocalMCP\\LocalMCP.exe";
  const nodeDiagSpec = buildDiagnosticExecution([fakeWinExe, "tsc.js", "--noEmit"], {
    baseEnv: {},
    execPath: fakeWinExe,
    versions: { electron: "45.6.0" },
    platform: "win32",
  });
  assert.equal(nodeDiagSpec.env.ELECTRON_RUN_AS_NODE, "1");
  const fakeMacExe = "/Applications/LocalMCP.app/Contents/MacOS/LocalMCP";
  const fakeMacHelper = "/Applications/LocalMCP.app/Contents/Frameworks/LocalMCP Helper.app/Contents/MacOS/LocalMCP Helper";
  const macDiagSpec = buildDiagnosticExecution([fakeMacExe, "eslint.js", "."], {
    baseEnv: {},
    execPath: fakeMacExe,
    versions: { electron: "45.6.0" },
    platform: "darwin",
    existsSyncFn: (p) => p === fakeMacHelper,
  });
  assert.equal(macDiagSpec.bin, fakeMacHelper);
  assert.equal(macDiagSpec.env.ELECTRON_RUN_AS_NODE, "1");
  const pyDiagSpec = buildDiagnosticExecution(["python", "-m", "ruff"], {
    baseEnv: {},
    execPath: fakeWinExe,
    versions: { electron: "45.6.0" },
    platform: "win32",
  });
  assert.equal(pyDiagSpec.env.ELECTRON_RUN_AS_NODE, undefined);

  const runCmdSelfSpec = resolveRunCommandInvocation(fakeWinExe, ["-e", "1"], {
    platform: "win32",
    baseEnv: {},
    execPath: fakeWinExe,
    versions: { electron: "45.6.0" },
  });
  assert.equal(runCmdSelfSpec.env.ELECTRON_RUN_AS_NODE, "1");
  const macRunCmdSelfSpec = resolveRunCommandInvocation(fakeMacExe, ["-e", "1"], {
    platform: "darwin",
    baseEnv: {},
    execPath: fakeMacExe,
    versions: { electron: "45.6.0" },
    existsSyncFn: (p) => p === fakeMacHelper,
  });
  assert.equal(macRunCmdSelfSpec.bin, fakeMacHelper);
  assert.equal(macRunCmdSelfSpec.env.ELECTRON_RUN_AS_NODE, "1");

  // 4. Live execution tests (Windows .bat / SAFE_EXECUTABLES npm.cmd / runPowerShell default WindowStyle / code_diagnostics)
  const dir = await temporary(t);
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "0" },
  });
  const unsafeCfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "1" },
  });
  const regSafe = createToolRegistry({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "hub-safe"), defaultCwd: dir, providers: new Map() }),
  });
  const regUnsafe = createToolRegistry({
    config: unsafeCfg,
    auth: createAuthService({ config: unsafeCfg }),
    audit: createAuditLogger({ auditDir: unsafeCfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "hub-unsafe"), defaultCwd: dir, providers: new Map() }),
  });

  if (process.platform === "win32") {
    const npmSafe = await regSafe.callTool(
      { params: { name: "run_command", arguments: { command: ["npm.cmd", "--version"] } } },
      { kind: "secret-key" }
    );
    assert.equal(npmSafe.isError, undefined, JSON.stringify(npmSafe));
    assert.equal(npmSafe.structuredContent.exitCode, 0);
    assert.match(npmSafe.structuredContent.stdout.text.trim(), /^\d+\.\d+\.\d+/);

    const printerPath = path.join(dir, "echo-argv.js");
    const batPath = path.join(dir, "space test.bat");
    await writeFile(printerPath, "console.log(JSON.stringify(process.argv.slice(2)));", "utf8");
    await writeFile(batPath, `@echo off\r\n"${process.execPath}" "${printerPath}" %*\r\n`, "utf8");
    const batRes = await regUnsafe.callTool(
      { params: { name: "run_command", arguments: { command: [batPath, "hello world", "a&echo_safe"] } } },
      { kind: "secret-key" }
    );
    assert.equal(batRes.isError, undefined, JSON.stringify(batRes));
    assert.equal(batRes.structuredContent.exitCode, 0);
    assert.deepEqual(JSON.parse(batRes.structuredContent.stdout.text.trim()), ["hello world", "a&echo_safe"]);

    const psHidden = await runPowerShell("Write-Output $PSDefaultParameterValues['Start-Process:WindowStyle']", { config: unsafeCfg });
    assert.equal(psHidden.exitCode, 0);
    assert.equal(psHidden.stdout.text.trim(), "Hidden");

    const psUnset = await runPowerShell("Write-Output ([string]$PSDefaultParameterValues['Start-Process:WindowStyle'])", {
      config: unsafeCfg,
      startProcessWindowStyle: "",
    });
    assert.equal(psUnset.exitCode, 0);
    assert.equal(psUnset.stdout.text.trim(), "");
  }

  // 5. Cross-platform child lifecycle: drain window reaps inherited-pipe & redirected-output orphans vs keep_background:true preserves them
  const isPidUp = (pid) => {
    if (process.platform !== "win32") {
      return isPosixProcessAlive(pid);
    }
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const bgChildScript = path.join(dir, "bg-child.js");
  await writeFile(
    bgChildScript,
    "const net = require('node:net'); const s = net.createServer().listen(0, '127.0.0.1', () => { console.log('CHILD_PID=' + process.pid); }); setTimeout(() => { s.close(); }, 30000);",
    "utf8"
  );
  const inheritLauncher = path.join(dir, "launch-inherit.js");
  await writeFile(
    inheritLauncher,
    `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, [${JSON.stringify(bgChildScript)}], { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] }); c.unref(); setTimeout(() => process.exit(7), 220);`,
    "utf8"
  );
  const redirLog = path.join(dir, "redir.log");
  const redirLauncher = path.join(dir, "launch-redir.js");
  await writeFile(
    redirLauncher,
    `const fs = require('node:fs'), { spawn } = require('node:child_process'); const fd = fs.openSync(${JSON.stringify(redirLog)}, 'w'); const c = spawn(process.execPath, [${JSON.stringify(bgChildScript)}], { detached: true, windowsHide: true, stdio: ['ignore', fd, fd] }); console.log('REDIR_PID=' + c.pid); c.unref(); setTimeout(() => process.exit(0), 120);`,
    "utf8"
  );

  const leakInheritRes = await regUnsafe.callTool(
    { params: { name: "run_command", arguments: { command: [process.execPath, inheritLauncher], timeoutMs: 8000 } } },
    { kind: "secret-key" }
  );
  assert.equal(leakInheritRes.structuredContent.timedOut, undefined, "Inherited-pipe grandchild must not stall until timeout");
  assert.equal(leakInheritRes.structuredContent.exitCode, 7);
  const leakedInheritPid = Number((leakInheritRes.structuredContent.stdout.text.match(/CHILD_PID=(\d+)/) || [])[1] || 0);
  assert.ok(leakedInheritPid > 0, "Expected grandchild PID from inherited stdout");
  assert.equal(isPidUp(leakedInheritPid), false, "Inherited-pipe grandchild must be reaped after drain window");

  const leakRedirRes = await regUnsafe.callTool(
    { params: { name: "run_command", arguments: { command: [process.execPath, redirLauncher], timeoutMs: 8000 } } },
    { kind: "secret-key" }
  );
  assert.equal(leakRedirRes.structuredContent.exitCode, 0);
  const leakedRedirPid = Number((leakRedirRes.structuredContent.stdout.text.match(/REDIR_PID=(\d+)/) || [])[1] || 0);
  assert.ok(leakedRedirPid > 0);
  assert.equal(isPidUp(leakedRedirPid), false, "Redirected-output orphan must be reaped when keep_background is false");

  // With keep_background: true via run_command (and spawnCollected helper), background child stays alive and command returns immediately
  const liveBgPids = [];
  t.after(() => {
    for (const p of liveBgPids) {
      try { process.kill(p, "SIGKILL"); } catch {}
    }
  });
  const keepRes = await regUnsafe.callTool(
    {
      params: {
        name: "run_command",
        arguments: { command: [process.execPath, inheritLauncher], timeoutMs: 8000, keep_background: true },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(keepRes.structuredContent.timedOut, undefined);
  assert.equal(keepRes.structuredContent.exitCode, 7);
  const keptPid = Number((keepRes.structuredContent.stdout.text.match(/CHILD_PID=(\d+)/) || [])[1] || 0);
  if (keptPid > 0) liveBgPids.push(keptPid);
  assert.ok(keptPid > 0 && isPidUp(keptPid), "keep_background: true must keep spawned child alive");

  // Verify open_target foreground / background routing and keepBackground behavior on current OS copy & registry
  const openTool = regSafe.descriptors.find((d) => d.name === "open_target");
  assert.equal(openTool?.inputSchema?.properties?.background?.type, "boolean");
  assert.equal(regSafe.descriptors.find((d) => d.name === "run_command")?.inputSchema?.properties?.keep_background?.type, "boolean");
  assert.equal(regUnsafe.descriptors.find((d) => d.name === "run_shell")?.inputSchema?.properties?.keep_background?.type, "boolean");
  assert.equal(regUnsafe.descriptors.find((d) => d.name === "run_powershell")?.inputSchema?.properties?.keep_background?.type, "boolean");

  const diagRes = await regSafe.callTool(
    { params: { name: "code_diagnostics", arguments: { path: dir } } },
    { kind: "secret-key" }
  );
  assert.equal(diagRes.isError, undefined);
  assert.equal(diagRes.structuredContent.path, await realpath(dir));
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
  const { buildEverythingLaunchPsCommand } = await import("../src/core/fast-search.js");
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

test("Host-embedded agent discovery without global CLI detects MiniMax Design and generic cross-platform hosts cleanly", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { resolveExecutableWithOrigin } = await import("../src/agents/availability.js");
  const { detectAcpAgent } = await import("../src/agents/acp-registry.js");
  const { findHostBundledExecutables } = await import("../src/agents/embedded-runtimes.js");
  const { scanOpenCodeSessions, loadOpenCodeSessionDetail, findOpenCodeSessionContext } = await import("../src/ui/sessions/opencode.js");
  const { discoverAgentProjects } = await import("../src/agents/projects.js");
  const { getEngineModelCatalogSync } = await import("../src/agents/model-catalog.js");
  const { collectOpenCodeQuota } = await import("../src/ui/engine-quota.js");

  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const localAppData = path.join(dir, "LocalAppData");
  const appData = path.join(dir, "RoamingAppData");
  const pfDir = path.join(dir, "ProgramFiles");
  const workspace = path.join(dir, "proj-minimax");
  await mkdir(home, { recursive: true });
  await mkdir(path.join(workspace, ".git"), { recursive: true });

  const curPlat = os.platform();
  // Cross-platform MiniMax Design host app fixture + embedded opencode + @hilo ai-runtime SQLite DB
  const mmBin =
    curPlat === "win32"
      ? path.join(localAppData, "Programs", "MiniMax Design", "current", "resources", "opencode", "opencode.exe")
      : curPlat === "darwin"
        ? path.join(home, "Applications", "MiniMax Design.app", "Contents", "Resources", "opencode", "opencode")
        : path.join(home, ".local", "opt", "MiniMax Design", "resources", "opencode", "opencode");
  await mkdir(path.dirname(mmBin), { recursive: true });
  await writeFile(mmBin, curPlat === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
  if (curPlat !== "win32") await chmod(mmBin, 0o755);

  const hiloRoot =
    curPlat === "win32"
      ? path.join(appData, "@hilo", "desktop")
      : curPlat === "darwin"
        ? path.join(home, "Library", "Application Support", "@hilo", "desktop")
        : path.join(home, ".config", "@hilo", "desktop");
  const dataHome = path.join(hiloRoot, "ai-runtime", "data-home");
  const configHome = path.join(hiloRoot, "ai-runtime", "config-home");
  const cacheHome = path.join(hiloRoot, "ai-runtime", "cache-home");
  const stateHome = path.join(hiloRoot, "ai-runtime", "state-home");
  const runtimeHome = path.join(hiloRoot, "ai-runtime", "home");
  await mkdir(path.join(dataHome, "opencode"), { recursive: true });
  await mkdir(path.join(configHome, "opencode"), { recursive: true });
  await mkdir(cacheHome, { recursive: true });
  await mkdir(stateHome, { recursive: true });
  await mkdir(runtimeHome, { recursive: true });
  await writeFile(path.join(hiloRoot, "hub-config.json"), JSON.stringify({ hasEverLoggedIn: true }), "utf8");

  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  try {
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT,
        model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.prepare("INSERT INTO project VALUES (?, ?, ?, ?)").run("proj-mm", workspace, now - 5000, now);
    db.prepare(
      "INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)"
    ).run(
      "ses_mm_only_1",
      "proj-mm",
      workspace,
      workspace,
      "Host Embedded Design Session",
      JSON.stringify({ id: "glm-5.3-flash", providerID: "minimax-cn" }),
      1200,
      300,
      0,
      400,
      0,
      now - 4000,
      now
    );
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      "msg_mm_u1",
      "ses_mm_only_1",
      now - 3000,
      now - 3000,
      JSON.stringify({ role: "user", time: { created: now - 3000 } })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      "part_mm_syn",
      "msg_mm_u1",
      "ses_mm_only_1",
      now - 2990,
      now - 2990,
      JSON.stringify({ id: "part_mm_syn", type: "text", synthetic: true, text: "INTERNAL SYSTEM PROMPT" })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      "part_mm_u1",
      "msg_mm_u1",
      "ses_mm_only_1",
      now - 2980,
      now - 2980,
      JSON.stringify({ id: "part_mm_u1", type: "text", text: "Build poster layout" })
    );
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
      "msg_mm_a1",
      "ses_mm_only_1",
      now - 1000,
      now - 1000,
      JSON.stringify({
        role: "assistant",
        modelID: "glm-5.3-flash",
        providerID: "minimax-cn",
        tokens: { total: 1900, input: 1200, output: 300, cache: { read: 400, write: 0 } },
        time: { created: now - 1000 },
      })
    );
    db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
      "part_mm_a1_t",
      "msg_mm_a1",
      "ses_mm_only_1",
      now - 900,
      now - 900,
      JSON.stringify({ id: "part_mm_a1_t", type: "text", text: "Poster layout ready." })
    );
  } finally {
    db.close();
  }

  const hostOnlyEnv = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    ProgramFiles: pfDir,
    PATH: "",
    Path: "",
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
    LOCALMCP_DISABLE_SYSTEM_NPM_PROBE: "1",
  };

  const resolved = resolveExecutableWithOrigin(["opencode"], [], { env: hostOnlyEnv, home, platform: curPlat });
  assert.equal(resolved.path, mmBin);
  assert.equal(resolved.onPath, false);
  assert.equal(resolved.source, "host_bundled");
  assert.equal(resolved.hostId, "minimax-design");
  assert.equal(resolved.hostLabel, "MiniMax Design");

  const acpInfo = detectAcpAgent("opencode", { env: hostOnlyEnv, home, platform: curPlat });
  assert.equal(acpInfo.acpSupported, true);
  assert.equal(acpInfo.acpBin, mmBin);
  assert.equal(acpInfo.bundledInHost, true);
  assert.equal(acpInfo.hostLabel, "MiniMax Design");
  assert.equal(acpInfo.env?.XDG_DATA_HOME, dataHome);

  const spawned = [];
  const adapter = createOpenCodeAdapter({
    homeDir: home,
    env: hostOnlyEnv,
    manageServer: false,
    spawnCli: (opts) => {
      spawned.push(opts);
      return { pid: 9011 };
    },
  });
  const probe = adapter.probe();
  assert.equal(probe.installed, true);
  assert.equal(probe.available, true);
  assert.equal(probe.executable, mmBin);
  assert.equal(probe.hostId, "minimax-design");
  assert.equal(probe.hostLabel, "MiniMax Design");
  assert.equal(probe.issue, "not_on_path");
  assert.match(probe.nextStep, /MiniMax Design/);
  assert.match(probe.detail, /MiniMax Design bundled/);

  await adapter.dispatch({ prompt: "hello bundled host", cwd: workspace });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, mmBin);
  assert.equal(spawned[0].env?.XDG_DATA_HOME, dataHome);
  assert.equal(spawned[0].env?.XDG_CONFIG_HOME, configHome);
  assert.equal(spawned[0].env?.OPENCODE_TEST_HOME, runtimeHome);

  // Cross-platform generic macOS desktop host bundle discovery (unknown host app)
  const macAppsDir = path.join(dir, "MacApplications");
  const macHostClaude = path.join(macAppsDir, "Studio Agent.app", "Contents", "Resources", "bin", "claude");
  await mkdir(path.dirname(macHostClaude), { recursive: true });
  await writeFile(macHostClaude, "#!/bin/sh\nexit 0\n", "utf8");
  const macHits = findHostBundledExecutables(["claude"], {
    platform: "darwin",
    home,
    env: { LOCAL_MCP_HOST_APP_DIRS: macAppsDir },
  });
  assert.equal(macHits.length, 1);
  assert.equal(macHits[0].path, macHostClaude);
  assert.equal(macHits[0].source, "host_bundled");
  assert.equal(macHits[0].hostId, "studio-agent");
  assert.equal(macHits[0].hostLabel, "Studio Agent");

  // Multi-DataDir aggregation even purely via host @hilo runtime
  const sessions = scanOpenCodeSessions(home, "", { env: hostOnlyEnv });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "opencode:ses_mm_only_1");
  assert.equal(sessions[0].hostLabel, "MiniMax Design");
  assert.equal(sessions[0].usage?.model, "glm-5.3-flash");

  const detail = loadOpenCodeSessionDetail(home, "ses_mm_only_1", sessions[0], { env: hostOnlyEnv });
  assert.equal(detail.timeline.length, 2);
  assert.ok(detail.timeline.every((item) => !String(item.text || "").includes("INTERNAL SYSTEM PROMPT")));
  assert.equal(detail.timeline[0].text, "Build poster layout");
  assert.equal(detail.timeline[1].text, "Poster layout ready.");

  const sessCtx = findOpenCodeSessionContext(home, "ses_mm_only_1", {
    env: hostOnlyEnv,
    platform: curPlat,
  });
  assert.ok(sessCtx);
  assert.equal(sessCtx.cwd, workspace);
  assert.equal(sessCtx.env.XDG_DATA_HOME, dataHome);

  const projects = discoverAgentProjects({ homeDir: home, env: hostOnlyEnv, allowedRoots: [dir] });
  const projRec = projects.find((p) => path.resolve(p.path).toLowerCase() === path.resolve(workspace).toLowerCase());
  assert.ok(projRec);
  assert.ok(projRec.engines.includes("opencode"));

  const catalog = getEngineModelCatalogSync({ homeDir: home, env: hostOnlyEnv });
  assert.ok(catalog.opencode.models.some((m) => m.id === "minimax-cn/glm-5.3-flash"));

  const quota = await collectOpenCodeQuota({ homeDir: home, env: hostOnlyEnv });
  assert.equal(quota.officialAuth?.loggedIn, true);
  assert.equal(quota.localUsage.sessionCount, 1);
  assert.equal(quota.localUsage.latestModel, "glm-5.3-flash");
  assert.deepEqual(quota.embeddedHosts, ["MiniMax Design"]);
});

test("Dual OpenCode coexistence merges global and host DBs and aligns resume env per session provenance", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { scanOpenCodeSessions } = await import("../src/ui/sessions/opencode.js");

  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const localAppData = path.join(dir, "LocalAppData");
  const appData = path.join(dir, "RoamingAppData");
  const pfDir = path.join(dir, "ProgramFiles");
  const globalBinDir = path.join(dir, "global-bin");
  const globalProj = path.join(dir, "proj-global");
  const hostProj = path.join(dir, "proj-host");
  await mkdir(globalBinDir, { recursive: true });
  await mkdir(path.join(globalProj, ".git"), { recursive: true });
  await mkdir(path.join(hostProj, ".git"), { recursive: true });

  const globalBin = path.join(globalBinDir, process.platform === "win32" ? "opencode.cmd" : "opencode");
  await writeFile(globalBin, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", "utf8");
  if (process.platform !== "win32") await chmod(globalBin, 0o755);

  const globalDataHome = path.join(home, ".local", "share");
  await mkdir(path.join(globalDataHome, "opencode"), { recursive: true });
  await mkdir(path.join(home, ".config", "opencode"), { recursive: true });
  await writeFile(
    path.join(globalDataHome, "opencode", "auth.json"),
    JSON.stringify({ anthropic: { type: "api", key: "test-placeholder-token" } }),
    "utf8"
  );

  const now = Date.now();
  const gDb = new DatabaseSync(path.join(globalDataHome, "opencode", "opencode.db"));
  try {
    gDb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT,
        model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    gDb.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)").run(
      "ses_global_dual_1",
      "p-g",
      globalProj,
      globalProj,
      "Global CLI Session",
      "claude-sonnet-4",
      200,
      100,
      0,
      0,
      0,
      now - 2000,
      now - 1000
    );
  } finally {
    gDb.close();
  }

  // Host app MiniMax Design side-by-side
  const hostBin =
    process.platform === "win32"
      ? path.join(localAppData, "Programs", "MiniMax Design", "current", "resources", "opencode", "opencode.exe")
      : process.platform === "darwin"
        ? path.join(home, "Applications", "MiniMax Design.app", "Contents", "Resources", "opencode", "opencode")
        : path.join(home, ".local", "opt", "MiniMax Design", "resources", "opencode", "opencode");
  await mkdir(path.dirname(hostBin), { recursive: true });
  await writeFile(hostBin, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", "utf8");
  if (process.platform !== "win32") await chmod(hostBin, 0o755);

  const hostUserData =
    process.platform === "win32"
      ? path.join(appData, "@hilo", "desktop")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support", "@hilo", "desktop")
        : path.join(home, ".config", "@hilo", "desktop");
  const hostDataHome = path.join(hostUserData, "ai-runtime", "data-home");
  const hostConfigHome = path.join(hostUserData, "ai-runtime", "config-home");
  await mkdir(path.join(hostDataHome, "opencode"), { recursive: true });
  await mkdir(path.join(hostConfigHome, "opencode"), { recursive: true });
  const hDb = new DatabaseSync(path.join(hostDataHome, "opencode", "opencode.db"));
  try {
    hDb.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT,
        model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      );
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    hDb.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)").run(
      "ses_host_dual_1",
      "p-h",
      hostProj,
      hostProj,
      "Host Embedded Session",
      JSON.stringify({ id: "glm-5.3-flash", providerID: "minimax" }),
      500,
      200,
      0,
      0,
      0,
      now - 1000,
      now
    );
  } finally {
    hDb.close();
  }

  const dualEnv = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    ProgramFiles: pfDir,
    PATH: globalBinDir,
    Path: globalBinDir,
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
  };

  const spawned = [];
  const provider = createOpenCodeAdapter({
    homeDir: home,
    env: dualEnv,
    manageServer: false,
    spawnCli: (opts) => {
      spawned.push(opts);
      return { pid: 9022 + spawned.length };
    },
  });
  const acpCalls = [];
  const hubBase = path.join(dir, "hub-state");
  const hub = createAgentHub({
    baseDir: hubBase,
    defaultCwd: dir,
    getAllowedRoots: () => [dir],
    homeDir: home,
    env: dualEnv,
    providers: new Map([["opencode", provider]]),
    acpClientFactory: (opts) => {
      acpCalls.push(opts);
      let sidCount = 0;
      const client = Object.assign(new EventEmitter(), {
        closed: false,
        initialized: false,
        agentCapabilities: { loadSession: true },
        async start() {},
        async initialize() {
          this.initialized = true;
          return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
        },
        async loadSession({ sessionId }) {
          return { sessionId };
        },
        async newSession() {
          sidCount += 1;
          return { sessionId: `acp-dual-${sidCount}` };
        },
        async prompt() {
          return { stopReason: "end_turn" };
        },
        async close() {
          if (this.closed) return;
          this.closed = true;
          this.emit("close", { code: 0 });
        },
      });
      return client;
    },
  });
  t.after(async () => {
    await hub.close?.().catch(() => {});
  });

  const probe = provider.probe();
  assert.equal(probe.installed, true);
  assert.equal(probe.hostId, undefined);
  assert.ok(Array.isArray(probe.embeddedHosts) && probe.embeddedHosts.some((h) => h.hostLabel === "MiniMax Design"));
  assert.equal(probe.dataDirs.length, 2);

  const listed = await hub.listAgents({ include_sessions: true, limit: 20 });
  const hostSess = listed.discoveredSessions.find((s) => s.id === "opencode:ses_host_dual_1");
  const globalSess = listed.discoveredSessions.find((s) => s.id === "opencode:ses_global_dual_1");
  assert.ok(hostSess);
  assert.ok(globalSess);
  assert.equal(hostSess.hostLabel, "MiniMax Design");
  assert.equal(globalSess.hostLabel, undefined);

  const directSessions = scanOpenCodeSessions(home, "", { env: dualEnv });
  assert.equal(directSessions.length, 2);

  // Resume host session via CLI -> must use host binary + @hilo XDG_DATA_HOME & XDG_CONFIG_HOME
  await hub.dispatchTask({
    target: "opencode:ses_host_dual_1",
    prompt: "continue inside host",
  });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, hostBin);
  assert.equal(spawned[0].cwd, hostProj);
  assert.equal(spawned[0].env?.XDG_DATA_HOME, hostDataHome);
  assert.equal(spawned[0].env?.XDG_CONFIG_HOME, hostConfigHome);

  // Resume global session via CLI -> must use global binary & MUST NOT leak @hilo XDG_DATA_HOME
  await hub.dispatchTask({
    target: "opencode:ses_global_dual_1",
    prompt: "continue inside global",
  });
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].bin, globalBin);
  assert.equal(spawned[1].cwd, globalProj);
  assert.notEqual(spawned[1].env?.XDG_DATA_HOME, hostDataHome);

  // Resume host session via ACP (profile: "acp") -> must spawn host binary with host XDG env
  await hub.dispatchTask({
    target: "opencode:ses_host_dual_1",
    prompt: "continue host via acp",
    profile: "acp",
  });
  assert.equal(acpCalls.length, 1);
  assert.equal(acpCalls[0].command, hostBin);
  assert.equal(acpCalls[0].env?.XDG_DATA_HOME, hostDataHome);
  assert.equal(acpCalls[0].env?.XDG_CONFIG_HOME, hostConfigHome);
});









