import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonAsync(bin, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function encodeClientWsFrame(opcode, payloadBuf, { fin = true } = {}) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ""), "utf8");
  const mask = randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, maskedPayload]);
}

function openRawWebSocket({ port, reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1");
    let rawBuf = Buffer.alloc(0);
    let handshakeDone = false;
    const frames = [];
    const waiters = [];
    let closed = false;

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        const idx = frames.findIndex(w.pred);
        if (idx >= 0) {
          waiters.splice(i, 1);
          const matched = frames.splice(idx, 1)[0];
          clearTimeout(w.timer);
          w.resolve(matched);
        }
      }
    };

    const parseWsFrames = () => {
      while (rawBuf.length >= 2) {
        const b0 = rawBuf[0];
        const b1 = rawBuf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rawBuf.length < 4) return;
          len = rawBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rawBuf.length < 10) return;
          len = Number(rawBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (rawBuf.length < offset + len) return;
        const payload = rawBuf.subarray(offset, offset + len);
        rawBuf = rawBuf.subarray(offset + len);
        let json = null;
        if (opcode === 0x1) {
          try {
            json = JSON.parse(payload.toString("utf8"));
          } catch {}
        }
        frames.push({ opcode, payload, text: opcode === 0x1 ? payload.toString("utf8") : "", json });
        notifyWaiters();
      }
    };

    const closeWaiters = [];

    socket.on("connect", () => {
      const hdrLines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        hdrLines.push(`${k}: ${v}`);
      }
      hdrLines.push("", "");
      socket.write(hdrLines.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        if (sepIdx < 0) return;
        const headStr = rawBuf.subarray(0, sepIdx).toString("utf8");
        const statusLine = headStr.split("\r\n")[0] || "";
        const statusMatch = statusLine.match(/^HTTP\/\S+\s+(\d+)/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        rawBuf = rawBuf.subarray(sepIdx + 4);
        handshakeDone = true;
        if (statusCode !== 101) {
          try { socket.destroy(); } catch {}
          resolve({ statusCode, headStr, socket: null });
          return;
        }
        parseWsFrames();
        resolve({
          statusCode,
          headStr,
          socket,
          sendJson(obj) {
            socket.write(encodeClientWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
          },
          sendRawFrame(opcode, payload, opts) {
            socket.write(encodeClientWsFrame(opcode, payload, opts));
          },
          waitForFrame(pred, timeoutMs = 3000) {
            const idx = frames.findIndex(pred);
            if (idx >= 0) {
              return Promise.resolve(frames.splice(idx, 1)[0]);
            }
            return new Promise((res2, rej2) => {
              const timer = setTimeout(() => {
                const wi = waiters.findIndex((x) => x.resolve === res2);
                if (wi >= 0) waiters.splice(wi, 1);
                rej2(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
              }, timeoutMs);
              waiters.push({ pred, resolve: res2, timer });
            });
          },
          waitForClose(timeoutMs = 2500) {
            if (closed) return Promise.resolve(true);
            return new Promise((res2, rej2) => {
              const timer = setTimeout(() => rej2(new Error("Timed out waiting for WS close")), timeoutMs);
              closeWaiters.push(() => {
                clearTimeout(timer);
                res2(true);
              });
            });
          },
          close() {
            try {
              socket.write(encodeClientWsFrame(0x8, Buffer.alloc(0)));
              socket.end();
              socket.destroy();
            } catch {}
          },
        });
        return;
      }
      parseWsFrames();
    });

    socket.on("close", () => {
      closed = true;
      for (const fn of closeWaiters.splice(0)) fn();
      if (!handshakeDone) {
        resolve({ statusCode: 0, headStr: rawBuf.toString("utf8"), socket: null });
      }
    });
    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

function seedFiveAntigravitySessions(home, count = 5) {
  const created = [];
  for (let i = 1; i <= count; i += 1) {
    const sid = `${String(i).repeat(8)}-1111-4111-8111-${String(i).padStart(12, "0")}`;
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, "transcript.jsonl");
    writeFileSync(
      tPath,
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: `Prompt for session ${i}` }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `Initial answer for session #${i}` }),
      ].join("\n") + "\n",
      "utf8"
    );
    created.push({ sid, fullId: `antigravity:${sid}`, tPath, idx: i });
  }
  return created;
}

test("RFC 6455 /api/ui/ws enforces auth, origin, secret rotation, Ping/Pong, fragments, and 5-session single-socket multiplexing", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ws-unit-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(repo, { recursive: true });
  const sessions = seedFiveAntigravitySessions(home, 5);

  const secret = "ws-unit-secret-2026-alpha";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "WsUnitHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 1. Unauthenticated /api/ui/ws must return 401 and destroy socket
  const unauthRes = await openRawWebSocket({ port, reqPath: "/api/ui/ws" });
  assert.equal(unauthRes.statusCode, 401);

  // 2. Cross-origin /api/ui/ws must return 403
  const crossOriginRes = await openRawWebSocket({
    port,
    reqPath: `/api/ui/ws?secret-key=${encodeURIComponent(secret)}`,
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(crossOriginRes.statusCode, 403);

  // 3. Bearer / x-secret-key auth works
  const bearerWs = await openRawWebSocket({
    port,
    reqPath: "/api/ui/ws",
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(bearerWs.statusCode, 101);
  const bearerConnected = await bearerWs.waitForFrame((f) => f.json?.type === "connected");
  assert.equal(bearerConnected.json.transport, "ws");
  bearerWs.close();

  // 4. Cookie auth + Ping/Pong + Fragmentation + 5-session single-socket multiplexing
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const ws = await openRawWebSocket({
    port,
    reqPath: "/api/ui/ws",
    headers: { Cookie: cookiePair, Origin: origin },
  });
  assert.equal(ws.statusCode, 101);
  const connFrame = await ws.waitForFrame((f) => f.json?.type === "connected");
  assert.equal(connFrame.json.transport, "ws");
  assert.ok(connFrame.json.clientId);

  // Application-level JSON ping/pong
  ws.sendJson({ type: "ping", ts: 777 });
  const pongFrame = await ws.waitForFrame((f) => f.json?.type === "pong" && f.json?.ts === 777);
  assert.equal(typeof pongFrame.json.serverTime, "number");

  // RFC 6455 protocol-level Ping (0x9) -> Pong (0xA)
  ws.sendRawFrame(0x9, Buffer.from("hb-check"));
  const protoPong = await ws.waitForFrame((f) => f.opcode === 0xA);
  assert.equal(protoPong.payload.toString("utf8"), "hb-check");

  // Fragmented text frame (0x1 fin=0 + 0x0 fin=1)
  const fragPayload = JSON.stringify({ type: "ping", ts: 888 });
  const half = Math.floor(fragPayload.length / 2);
  ws.sendRawFrame(0x1, Buffer.from(fragPayload.slice(0, half), "utf8"), { fin: false });
  ws.sendRawFrame(0x0, Buffer.from(fragPayload.slice(half), "utf8"), { fin: true });
  const fragPong = await ws.waitForFrame((f) => f.json?.type === "pong" && f.json?.ts === 888);
  assert.equal(fragPong.json.ts, 888);

  // Switch across 5 distinct sessions over the SAME single WebSocket socket
  for (const s of sessions) {
    ws.sendJson({ type: "subscribe", sessionId: s.fullId, terminalId: "term_1", workspaceCwd: repo });
    const subAck = await ws.waitForFrame((f) => f.json?.type === "subscribed" && f.json?.sessionId === s.fullId);
    assert.equal(subAck.json.terminalId, "term_1");
    const delta = await ws.waitForFrame((f) => f.json?.type === "session_delta" && f.json?.sessionId === s.fullId);
    assert.ok(delta.json.tailItems.some((it) => String(it.text || "").includes(`Initial answer for session #${s.idx}`)));
  }

  // Live file append on session 5 pushes session_delta on the same socket
  appendFileSync(
    sessions[4].tPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "WS multiplexed live delta arrived" }) + "\n",
    "utf8"
  );
  const liveDelta = await ws.waitForFrame(
    (f) => f.json?.type === "session_delta" && f.json?.tailItems?.some((it) => /WS multiplexed live delta arrived/.test(it.text || "")),
    4000
  );
  assert.equal(liveDelta.json.sessionId, sessions[4].fullId);

  // 5. Secret rotation immediately sends auth_revoked and closes the open WebSocket
  config.state.secretKey = "ws-unit-secret-rotated-999";
  await fetch(`${origin}/api/ui/session-check`);
  const revoked = await ws.waitForFrame((f) => f.json?.type === "auth_revoked", 2500);
  assert.equal(revoked.json.type, "auth_revoked");
  await ws.waitForClose(2500);
});

test("Playwright E2E: /api/ui/ws reuses 1 connection across 5 sessions, Calm mobile UI under 600ms API delay, and 4.5s disconnect grace period", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ws-e2e-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(repo, { recursive: true });
  const sessions = seedFiveAntigravitySessions(home, 5);

  const secret = "ws-e2e-calm-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "CalmWsHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const stats = {
    wsUpgradeCount: 0,
    sseConnectCount: 0,
    sseSubscribePostCount: 0,
    listDelayMs: 1800,
    blockLiveUpgrade: false,
    blockSse: false,
  };
  const activeSockets = new Set();

  const backendSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if ((u.pathname === "/api/ui/sessions" || u.pathname === "/api/ui/bootstrap") && req.method === "GET" && stats.listDelayMs > 0 && !u.searchParams.has("detail")) {
      await delay(stats.listDelayMs);
    }
    if (u.pathname === "/api/ui/stream") {
      if (stats.blockSse) {
        res.writeHead(503, { "content-type": "application/json" }).end('{"ok":false}');
        return;
      }
      stats.sseConnectCount += 1;
    }
    if (u.pathname === "/api/ui/stream/subscribe" && req.method === "POST") {
      stats.sseSubscribePostCount += 1;
    }
    void router.handle(req, res, u);
  });
  backendSrv.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/ui/ws") {
      if (stats.blockLiveUpgrade) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      stats.wsUpgradeCount += 1;
      activeSockets.add(socket);
      socket.once("close", () => activeSockets.delete(socket));
    }
    router.handleUpgrade(req, socket, head, u);
  });
  await new Promise((r) => backendSrv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${backendSrv.address().port}`;

  // Tiny control server on another port so Python Playwright can toggle outage and inspect server counters deterministically
  const ctrlSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/stats") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(stats));
      return;
    }
    if (u.pathname === "/outage") {
      const mode = u.searchParams.get("mode") || "off";
      if (mode === "on") {
        stats.blockLiveUpgrade = true;
        stats.blockSse = true;
        for (const s of Array.from(activeSockets)) {
          try { s.destroy(); } catch {}
        }
      } else {
        stats.blockLiveUpgrade = false;
        stats.blockSse = false;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    if (u.pathname === "/append5") {
      appendFileSync(
        sessions[4].tPath,
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "PW_WS_LIVE_DELTA_5" }) + "\n",
        "utf8"
      );
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => ctrlSrv.listen(0, "127.0.0.1", r));
  const ctrlOrigin = `http://127.0.0.1:${ctrlSrv.address().port}`;

  t.after(async () => {
    ctrlSrv.closeAllConnections?.();
    await new Promise((r) => ctrlSrv.close(r));
    router.close();
    await hub.close();
    backendSrv.closeAllConnections?.();
    await new Promise((r) => backendSrv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const pyScript = `
import json, sys, urllib.request
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
ctrl = sys.argv[2]
secret = sys.argv[3]
sids = json.loads(sys.argv[4])

def get_json(url):
    with urllib.request.urlopen(url) as r:
        return json.loads(r.read().decode("utf-8"))

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    # Part A: Desktop 1440x900 - 1 WS across 5 consecutive session switches + bracket net badge
    ctx_desk = browser.new_context(viewport={"width": 1440, "height": 900})
    page_d = ctx_desk.new_page()
    errs = []
    page_d.on("pageerror", lambda e: errs.append(str(e)))
    page_d.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)

    page_d.goto(f"{origin}/remote/chat#k={secret}", wait_until="domcontentloaded")
    page_d.wait_for_selector(".session-item", timeout=10000)
    page_d.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.mode === 'ws' && window.__lmcpNetMetrics.state === 'open' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=6000)

    for sid in sids:
        page_d.click(f'.session-item[data-id="{sid}"]')
        page_d.wait_for_timeout(80)

    # Probe via desktop bracket badge popover
    page_d.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
    page_d.wait_for_selector('#rtt-popover [data-action="probe-link-rtt"]', timeout=3000)
    page_d.click('#rtt-popover [data-action="probe-link-rtt"]')
    page_d.wait_for_function("""() => { const b = document.querySelector('#rtt-popover [data-action="probe-link-rtt"]'); return b && !b.disabled; }""", timeout=5000)
    page_d.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')

    # Live delta arrives on session 5 over the exact same WS connection
    get_json(f"{ctrl}/append5")
    page_d.wait_for_function("() => (document.getElementById('timeline-region')?.textContent || '').includes('PW_WS_LIVE_DELTA_5')", timeout=5000)

    m_desk = page_d.evaluate("() => window.__lmcpNetMetrics")
    srv_desk = get_json(f"{ctrl}/stats")
    assert srv_desk["wsUpgradeCount"] == 1, f"Expected 1 WS connection across 5 switches, got {srv_desk}"
    assert srv_desk["sseConnectCount"] == 0, f"Expected 0 SSE fallbacks, got {srv_desk}"
    assert m_desk["wsOpenCount"] == 1 and m_desk["reconnectCount"] == 0, f"Expected 1 open & 0 reconnects: {m_desk}"
    assert m_desk["subscribeCount"] >= 5, f"Expected >=5 subscribe frames, got {m_desk}"
    ctx_desk.close()

    # Part B: Mobile 390x844 + 320x568 - Calm UI under 1800ms cold-start API delay + 4.5s disconnect grace period
    ctx_mob = browser.new_context(viewport={"width": 390, "height": 844})
    page_m = ctx_mob.new_page()
    page_m.on("pageerror", lambda e: errs.append(str(e)))
    page_m.goto(f"{origin}/remote/chat#k={secret}", wait_until="domcontentloaded")
    page_m.wait_for_selector(".session-item", timeout=12000)
    page_m.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.state === 'open' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=6000)

    mob_calm = page_m.evaluate("""() => {
        const visPills = Array.from(document.querySelectorAll('.link-rtt-pill, .net-alert-pill, .desktop-only-rtt')).filter(el => {
            const st = getComputedStyle(el);
            return st.display !== 'none' && el.getBoundingClientRect().width > 0;
        }).length;
        const topText = (document.querySelector('.topbar')?.innerText || '').trim();
        return { visPills, topText, overflow: document.documentElement.scrollWidth - window.innerWidth };
    }""")
    assert mob_calm["visPills"] == 0, f"Mobile topbar must have 0 status/RTT pills under 1800ms API delay: {mob_calm}"
    assert "弱网" not in mob_calm["topText"] and "ms" not in mob_calm["topText"], f"Unexpected latency text in topbar: {mob_calm}"
    assert mob_calm["overflow"] <= 1, f"Mobile overflow: {mob_calm}"

    # Verify ... menu subordinate hierarchy, quiet outline probe button, zero clipping & clean RTT at 390px and 320px across zh/en/ja
    expected_proto = {"zh": "WebSocket 直连", "en": "WebSocket", "ja": "WebSocket"}
    for vw, vh in ((390, 844), (320, 568)):
        page_m.set_viewport_size({"width": vw, "height": vh})
        for lang in ("zh", "en", "ja"):
            page_m.evaluate("(l) => { localStorage.setItem('lmcp_ui_lang', l); }", lang)
            page_m.goto(f"{origin}/remote/chat", wait_until="domcontentloaded")
            page_m.wait_for_selector(".session-item", timeout=12000)
            page_m.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.state === 'open' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=6000)
            page_m.click('.topbar-actions [data-action="toggle-topbar-menu"]')
            page_m.wait_for_selector('.topbar-more-net-card', timeout=3000)
            card_info = page_m.evaluate("""() => {
                const pop = document.querySelector('.topbar-more-popover');
                const c = pop?.querySelector('.topbar-more-net-card');
                const protoWrap = c?.querySelector('.topbar-more-net-proto');
                const protoEl = c?.querySelector('[data-net-field="proto"]');
                const probeBtn = c?.querySelector('[data-action="probe-link-rtt"]');
                const quotaBtn = pop?.querySelector('[data-action="open-quota"]');
                const permsBtn = pop?.querySelector('[data-action="open-perms"]');
                const themeBtn = pop?.querySelector('[data-action="toggle-theme"]');
                const logoutBtn = pop?.querySelector('[data-action="logout"]');
                const follows = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
                const pr = pop?.getBoundingClientRect();
                return {
                    proto: protoEl?.textContent?.trim() || '',
                    last: c?.querySelector('[data-net-field="last"]')?.textContent?.trim() || '',
                    avg: c?.querySelector('[data-net-field="avg"]')?.textContent?.trim() || '',
                    lastMs: window.__lmcpNetMetrics?.lastRttMs ?? null,
                    avgMs: window.__lmcpNetMetrics?.avgRttMs ?? null,
                    hasGold: Boolean(probeBtn && probeBtn.classList.contains('btn-gold')),
                    probeBg: probeBtn ? getComputedStyle(probeBtn).backgroundColor : '',
                    orderOk: follows(quotaBtn, c) && follows(permsBtn, c) && follows(themeBtn, c) && follows(c, logoutBtn),
                    protoClipped: protoWrap ? protoWrap.scrollWidth > protoWrap.clientWidth + 1 : true,
                    labelClipped: protoEl ? protoEl.scrollWidth > protoEl.clientWidth + 1 : true,
                    btnClipped: probeBtn ? probeBtn.scrollWidth > probeBtn.clientWidth + 1 : true,
                    cardClipped: c ? c.scrollWidth > c.clientWidth + 1 : true,
                    popClipped: pop ? pop.scrollWidth > pop.clientWidth + 1 : true,
                    popLeft: pr?.left ?? -1,
                    popRight: pr?.right ?? 9999,
                    vw: window.innerWidth,
                };
            }""")
            assert card_info["proto"] == expected_proto[lang], f"{lang} {vw}x{vh} proto mismatch: {card_info}"
            assert not card_info["hasGold"] and card_info["probeBg"] in ("rgba(0, 0, 0, 0)", "transparent"), f"{lang} {vw}x{vh} probe style: {card_info}"
            assert card_info["orderOk"], f"{lang} {vw}x{vh} menu order mismatch: {card_info}"
            assert not (card_info["protoClipped"] or card_info["labelClipped"] or card_info["btnClipped"] or card_info["cardClipped"] or card_info["popClipped"]), f"{lang} {vw}x{vh} clipped: {card_info}"
            assert 0 <= card_info["popLeft"] and card_info["popRight"] <= card_info["vw"], f"{lang} {vw}x{vh} out of bounds: {card_info}"
            assert card_info["last"].endswith("ms") and card_info["lastMs"] < 250 and card_info["avgMs"] < 250, f"{lang} {vw}x{vh} cold-start RTT polluted by 1800ms API: {card_info}"
            page_m.click('.topbar-actions [data-action="toggle-topbar-menu"]')

    page_m.set_viewport_size({"width": 390, "height": 844})
    page_m.evaluate("() => localStorage.setItem('lmcp_ui_lang', 'zh')")
    page_m.goto(f"{origin}/remote/chat", wait_until="domcontentloaded")
    page_m.wait_for_selector(".session-item", timeout=12000)
    page_m.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.state === 'open' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=6000)

    # Trigger sustained outage: for first ~1.5s NO alert pill; after ~5.0s EXACTLY ONE alert pill; on restore IMMEDIATELY 0!
    get_json(f"{ctrl}/outage?mode=on")
    page_m.wait_for_timeout(1600)
    early_alerts = page_m.evaluate("""() => Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length""")
    assert early_alerts == 0, f"Alert pill must NOT appear within 4.5s grace period (at 1.6s got {early_alerts})"

    page_m.wait_for_timeout(3400)
    late_alerts = page_m.evaluate("""() => Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length""")
    assert late_alerts == 1, f"Expected strictly 1 alert pill after >4.5s continuous disconnect, got {late_alerts}"

    get_json(f"{ctrl}/outage?mode=off")
    page_m.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.state === 'open' && !window.__lmcpNetMetrics.alertVisible", timeout=8000)
    recovered_alerts = page_m.evaluate("""() => Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length""")
    assert recovered_alerts == 0, f"Alert pill must vanish immediately on reconnect, got {recovered_alerts}"
    assert not errs, f"Unexpected browser errors: {errs}"
    browser.close()
    print(f"WS_E2E_OK deskWs={srv_desk['wsUpgradeCount']} subs={m_desk['subscribeCount']} card={card_info['last']}")
`;

  const pyRes = await runPythonAsync(
    pyBin,
    ["-c", pyScript, origin, ctrlOrigin, secret, JSON.stringify(sessions.map((s) => s.fullId))],
    90000
  );
  if (pyRes.stdout.includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `WS E2E test failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /WS_E2E_OK /);
  console.log(`  [ws-e2e] ${pyRes.stdout.trim()}`);
});

test("Playwright E2E: blocked /api/ui/ws seamlessly falls back to 1 persistent SSE EventSource + POST /api/ui/stream/subscribe across 5 sessions", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-sse-fb-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(repo, { recursive: true });
  const sessions = seedFiveAntigravitySessions(home, 5);

  const secret = "sse-fallback-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "SseFallbackHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
        },
      ],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const stats = { sseConnectCount: 0, sseSubscribePostCount: 0 };

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/ui/stream") stats.sseConnectCount += 1;
    if (u.pathname === "/api/ui/stream/subscribe" && req.method === "POST") stats.sseSubscribePostCount += 1;
    if (u.pathname === "/__test/stats") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(stats));
      return;
    }
    if (u.pathname === "/__test/append5") {
      appendFileSync(
        sessions[4].tPath,
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "PW_SSE_FALLBACK_DELTA_5" }) + "\n",
        "utf8"
      );
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    void router.handle(req, res, u);
  });
  // Simulate reverse proxy stripping / blocking WebSocket upgrades
  srv.on("upgrade", (_req, socket) => {
    try {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${srv.address().port}`;

  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const pyScript = `
import json, sys, urllib.request
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
secret = sys.argv[2]
sids = json.loads(sys.argv[3])

def get_json(url):
    with urllib.request.urlopen(url) as r:
        return json.loads(r.read().decode("utf-8"))

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    ctx = browser.new_context(viewport={"width": 1280, "height": 860})
    page = ctx.new_page()
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)))

    page.goto(f"{origin}/remote/chat#k={secret}", wait_until="domcontentloaded")
    page.wait_for_selector(".session-item", timeout=10000)
    page.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.mode === 'sse' && window.__lmcpNetMetrics.state === 'open'", timeout=6000)

    for sid in sids:
        page.click(f'.session-item[data-id="{sid}"]')
        page.wait_for_timeout(80)

    get_json(f"{origin}/__test/append5")
    page.wait_for_function("() => (document.getElementById('timeline-region')?.textContent || '').includes('PW_SSE_FALLBACK_DELTA_5')", timeout=5000)

    m = page.evaluate("() => window.__lmcpNetMetrics")
    srv_stats = get_json(f"{origin}/__test/stats")
    assert srv_stats["sseConnectCount"] == 1, f"Expected 1 persistent EventSource across 5 switches, got {srv_stats}"
    assert srv_stats["sseSubscribePostCount"] >= 4, f"Expected POST /api/ui/stream/subscribe calls, got {srv_stats}"
    assert m["sseOpenCount"] == 1 and m["reconnectCount"] == 0, f"Expected 0 EventSource rebuilds: {m}"
    assert not errs, f"Unexpected page errors: {errs}"
    browser.close()
    print(f"SSE_FALLBACK_OK sse={srv_stats['sseConnectCount']} subPosts={srv_stats['sseSubscribePostCount']}")
`;

  const pyRes = await runPythonAsync(
    pyBin,
    ["-c", pyScript, origin, secret, JSON.stringify(sessions.map((s) => s.fullId))],
    90000
  );
  if (pyRes.stdout.includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `SSE fallback E2E test failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /SSE_FALLBACK_OK /);
  console.log(`  [sse-fallback] ${pyRes.stdout.trim()}`);
});
