import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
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
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../../desktop/frp-helper.cjs";
import tsfunnel from "../../desktop/tsfunnel-helper.cjs";
import { root, temporary } from "./backend-test-helpers.mjs";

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

test("sticky high local port persists in 20000-45000, reuses silently, and emits conflict event on EADDRINUSE", async (t) => {
  const dir = await temporary(t);
  const {
    STICKY_PORT_MIN,
    STICKY_PORT_MAX,
    isExcludedStickyPort,
    normalizePreferredLocalPort,
  } = await import("../../desktop/runtime-manager.cjs");
  const { getUiCopy } = await import("../../src/ui/copy.js");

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

test("TUN detection, auto-route port-22 avoidance, proxy env stripping, and verifyPublicEndpoint TUN loopback bypass", async (t) => {
  const dir = await temporary(t);
  const {
    hasActiveTunInterface,
    buildCleanTunnelEnv,
    isTunnelTransportError,
  } = await import("../../desktop/runtime-manager.cjs");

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

  const { getUiCopy } = await import("../../src/ui/copy.js");
  for (const lang of ["zh", "en", "ja"]) {
    const c = getUiCopy(lang);
    assert.ok(c.desktop.connect.watchdogRecheck.includes("{strike}"));
    assert.ok(c.desktop.connect.reconnecting.includes("{attempt}"));
    assert.ok(c.desktop.connect.reconnectExhausted.includes("{max}"));
  }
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

test("Multi-instance desktop isolation, port conflict classification, and fixed-tunnel anti-hijack leases", async t => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const coord = require("../../src/core/instance-coordination.cjs");
  const { startTunnel } = await import("../../src/cli/tunnel.js");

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
