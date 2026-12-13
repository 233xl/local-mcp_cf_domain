import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../../desktop/frp-helper.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { createAuthService } from "../../src/core/auth.js";
import { root, temporary } from "./backend-test-helpers.mjs";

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
  assert.match(setCookie, /;\s*SameSite=Lax\b/i);
  assert.doesNotMatch(setCookie, /;\s*SameSite=Strict\b/i);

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
