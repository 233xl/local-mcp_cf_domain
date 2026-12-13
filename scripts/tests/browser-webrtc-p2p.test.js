import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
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
import { DtlsClientSession, generateSelfSignedDtlsCert } from "../../src/ui/webrtc/dtls.js";
import { SctpAssociation } from "../../src/ui/webrtc/sctp.js";
import { buildLocalSdpAnswer, parseIceCandidateString, parseRemoteSdpOffer } from "../../src/ui/webrtc/sdp.js";
import {
  buildIceBindingRequest,
  buildIceBindingSuccess,
  classifyDirectRoute,
  isStunPacket,
  parseStunMessage,
  STUN_BINDING_REQUEST,
  STUN_BINDING_RESPONSE,
} from "../../src/ui/webrtc/stun-ice.js";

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
      try {
        child.kill();
      } catch {}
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

function encodeClientWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ""), "utf8");
  const mask = randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function openRawWebSocket({ port, reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1");
    let rawBuf = Buffer.alloc(0);
    let handshakeDone = false;
    const frames = [];
    const waiters = [];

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

    socket.on("connect", () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const sepIdx = rawBuf.indexOf("\r\n\r\n");
        if (sepIdx < 0) return;
        const headStr = rawBuf.subarray(0, sepIdx).toString("utf8");
        const statusCode = Number((headStr.split("\r\n")[0] || "").match(/^HTTP\/\S+\s+(\d+)/)?.[1] || 0);
        rawBuf = rawBuf.subarray(sepIdx + 4);
        handshakeDone = true;
        if (statusCode !== 101) {
          try {
            socket.destroy();
          } catch {}
          resolve({ statusCode, headStr, socket: null });
          return;
        }
        parseWsFrames();
        resolve({
          statusCode,
          headStr,
          socket,
          frames,
          sendJson(obj) {
            socket.write(encodeClientWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
          },
          waitForFrame(pred, timeoutMs = 4000) {
            const idx = frames.findIndex(pred);
            if (idx >= 0) return Promise.resolve(frames.splice(idx, 1)[0]);
            return new Promise((res2, rej2) => {
              const timer = setTimeout(() => {
                const wi = waiters.findIndex((x) => x.resolve === res2);
                if (wi >= 0) waiters.splice(wi, 1);
                rej2(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
              }, timeoutMs);
              waiters.push({ pred, resolve: res2, timer });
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

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

function seedAntigravitySession(home) {
  const sid = "11111111-2222-4333-8444-555555555555";
  const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const tPath = path.join(logDir, "transcript.jsonl");
  writeFileSync(
    tPath,
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Hello P2P workbench" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Ready over WebRTC P2P" }),
    ].join("\n") + "\n",
    "utf8"
  );
  return { sid, fullId: `antigravity:${sid}`, tPath };
}

function createTestHarness({ tmpRoot, secret, webrtcOpts = {} }) {
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  mkdirSync(repo, { recursive: true });
  const session = seedAntigravitySession(home);

  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "WebRtcTestHost",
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
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: "",
    webrtc: webrtcOpts,
  });
  return { home, repo, session, config, auth, audit, hub, router };
}

async function createNodeTestDataChannelClient({ serverAnswerSdp, clientCert, clientUfrag, clientPwd }) {
  const parsedAns = parseRemoteSdpOffer(serverAnswerSdp);
  const targetCand =
    parsedAns.candidates.find((c) => c.ip === "127.0.0.1") ||
    parsedAns.candidates.find((c) => net.isIPv4(c.ip)) ||
    parsedAns.candidates[0];
  assert.ok(targetCand, "Expected at least one IPv4 host candidate in server SDP answer");

  const sock = dgram.createSocket("udp4");
  await new Promise((r) => sock.bind(0, "127.0.0.1", r));

  const receivedMsgs = [];
  const msgWaiters = [];
  const notifyMsgs = () => {
    for (let i = msgWaiters.length - 1; i >= 0; i -= 1) {
      const w = msgWaiters[i];
      const idx = receivedMsgs.findIndex(w.pred);
      if (idx >= 0) {
        msgWaiters.splice(i, 1);
        const m = receivedMsgs.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(m);
      }
    }
  };

  let dtls;
  let sctp;
  let dcOpenResolve;
  const dcOpened = new Promise((r) => {
    dcOpenResolve = r;
  });

  dtls = new DtlsClientSession({
    cert: clientCert,
    expectedRemoteFingerprint: parsedAns.fingerprintSha256,
    sendPacket: (buf) => {
      try {
        sock.send(buf, targetCand.port, targetCand.ip);
        return true;
      } catch {
        return false;
      }
    },
    onConnected: () => {
      sctp.initiate();
    },
    onData: (plain) => sctp.handlePacket(plain),
  });

  sctp = new SctpAssociation({
    localPort: parsedAns.sctpPort || 5000,
    remotePort: parsedAns.sctpPort || 5000,
    sendPacket: (pkt) => dtls.sendApplicationData(pkt),
    onEstablished: () => {
      sctp.openDataChannel("lmcp", { streamId: 0, ordered: true });
    },
    onChannelOpen: () => {
      dcOpenResolve(true);
    },
    onMessage: ({ data }) => {
      try {
        receivedMsgs.push(JSON.parse(String(data || "")));
        notifyMsgs();
      } catch {}
    },
  });

  let iceDone = false;
  sock.on("message", (msg, rinfo) => {
    if (isStunPacket(msg)) {
      const st = parseStunMessage(msg);
      if (!st) return;
      if (st.type === STUN_BINDING_RESPONSE && !iceDone) {
        iceDone = true;
        dtls.start();
      } else if (st.type === STUN_BINDING_REQUEST) {
        const resp = buildIceBindingSuccess({
          transactionId: st.transactionId,
          remoteAddress: rinfo.address,
          remotePort: rinfo.port,
          localPwd: clientPwd,
        });
        sock.send(resp, rinfo.port, rinfo.address);
      }
      return;
    }
    if (msg[0] >= 20 && msg[0] <= 63) {
      dtls.handlePacket(msg);
    }
  });

  const { packet: stunReq } = buildIceBindingRequest({
    remoteUfrag: parsedAns.iceUfrag,
    localUfrag: clientUfrag,
    remotePwd: parsedAns.icePwd,
    controlling: true,
    useCandidate: true,
  });
  sock.send(stunReq, targetCand.port, targetCand.ip);

  await Promise.race([
    dcOpened,
    delay(5000).then(() => {
      throw new Error("Timed out waiting for Node DTLS/SCTP DataChannel open");
    }),
  ]);

  return {
    sendJson(obj) {
      sctp.sendString(0, JSON.stringify(obj));
    },
    waitForJson(pred, timeoutMs = 4000) {
      const idx = receivedMsgs.findIndex(pred);
      if (idx >= 0) return Promise.resolve(receivedMsgs.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const wi = msgWaiters.findIndex((x) => x.resolve === resolve);
          if (wi >= 0) msgWaiters.splice(wi, 1);
          reject(new Error(`Timed out waiting for DataChannel JSON after ${timeoutMs}ms`));
        }, timeoutMs);
        msgWaiters.push({ pred, resolve, timer });
      });
    },
    close({ immediate = false } = {}) {
      try {
        sctp.close("test_client_close");
      } catch {}
      try {
        dtls.close("test_client_close");
      } catch {}
      const closeSock = () => {
        try {
          sock.close();
        } catch {}
      };
      if (immediate) {
        closeSock();
      } else {
        sock.unref?.();
        const t = setTimeout(closeSock, 20);
        t.unref?.();
      }
    },
  };
}

test("WebRTC P2P security gate, STUN srflx classification, DataChannel cutover, terminal RPC, 0ms WS fallback, and clean UDP teardown", async (t) => {
  // 1. Verify route classification covers LAN private IPv4/loopback vs global IPv6 / public STUN srflx P2P
  assert.equal(classifyDirectRoute({ localAddress: "192.168.1.10", remoteAddress: "192.168.1.25", localType: "host", remoteType: "prflx" }), "lan");
  assert.equal(classifyDirectRoute({ localAddress: "127.0.0.1", remoteAddress: "127.0.0.1", localType: "host", remoteType: "prflx" }), "lan");
  assert.equal(classifyDirectRoute({ localAddress: "192.168.1.10", remoteAddress: "203.0.113.45", localType: "srflx", remoteType: "srflx" }), "p2p");
  assert.equal(classifyDirectRoute({ localAddress: "2408:8207::1", remoteAddress: "2409:8a55::2", localType: "host", remoteType: "host" }), "p2p");

  // 2. Local mock STUN server to deterministically verify server-reflexive (srflx) discovery over the bound ICE UDP socket
  const mockStun = dgram.createSocket("udp4");
  await new Promise((r) => mockStun.bind(0, "127.0.0.1", r));
  const mockStunPort = mockStun.address().port;
  mockStun.on("message", (msg, rinfo) => {
    const parsed = parseStunMessage(msg);
    if (!parsed || parsed.type !== STUN_BINDING_REQUEST) return;
    // Respond with a TEST-NET-3 public IPv4 mapped address to prove srflx trickling works end-to-end
    const resp = buildIceBindingSuccess({
      transactionId: parsed.transactionId,
      remoteAddress: "203.0.113.77",
      remotePort: rinfo.port,
      localPwd: "",
    });
    mockStun.send(resp, rinfo.port, rinfo.address);
  });

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-webrtc-unit-"));
  const secret = "webrtc-unit-secret-2026";
  const harness = createTestHarness({
    tmpRoot,
    secret,
    webrtcOpts: {
      enableStun: true,
      stunServers: [{ host: "127.0.0.1", port: mockStunPort }],
      stunTimeoutMs: 1200,
      handshakeTimeoutMs: 1200,
      maxPeersPerClient: 2,
      maxTotalPeers: 4,
    },
  });
  const { router, hub, config, session } = harness;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const origin = `http://127.0.0.1:${port}`;

  let ws = null;
  let ws2 = null;
  let dcClient = null;
  t.after(async () => {
    try { dcClient?.close(); } catch {}
    try { ws?.close(); } catch {}
    try { ws2?.close(); } catch {}
    try {
      mockStun.close();
    } catch {}
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    await delay(120);
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
    } catch {}
  });

  const clientCert = generateSelfSignedDtlsCert({ commonName: "test-client" });
  const makeOfferSdp = (ufrag = "cliufrag1", pwd = "clipassword12345678901234") =>
    buildLocalSdpAnswer({
      iceUfrag: ufrag,
      icePwd: pwd,
      fingerprintSha256: clientCert.fingerprintSha256,
      setup: "actpass",
      sctpPort: 5000,
      candidates: [],
    });

  // 3. Security Gate: Unauthenticated POST /api/ui/webrtc/signal MUST reject 401 with zero UDP sockets allocated & zero IP leakage
  const unauthRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ action: "offer", sdp: makeOfferSdp() }),
  });
  assert.equal(unauthRes.status, 401);
  const unauthText = await unauthRes.text();
  assert.ok(!unauthText.includes("candidate:") && !unauthText.includes("127.0.0.1"), "Unauthenticated signaling leaked candidate info");
  assert.equal(router.webrtcMgr.getActiveCount(), 0, "Unauthenticated request must not allocate UDP sockets");

  // 4. Login to get HttpOnly session cookie, then verify cross-origin Origin is strictly rejected with 403
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.ok(cookie.includes("lmcp_ui_sess="));

  const crossOriginRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "https://evil.example" },
    body: JSON.stringify({ action: "offer", sdp: makeOfferSdp() }),
  });
  assert.equal(crossOriginRes.status, 403);
  assert.equal(router.webrtcMgr.getActiveCount(), 0, "Cross-origin signaling must not allocate UDP sockets");

  // 5. Handshake timeout auto-releases UDP sockets cleanly
  const staleOfferRes = await fetch(`${origin}/api/ui/webrtc/signal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: origin },
    body: JSON.stringify({ action: "offer", clientId: "timeout-client-1", sdp: makeOfferSdp() }),
  });
  assert.equal(staleOfferRes.status, 200);
  assert.equal(router.webrtcMgr.getActiveCount(), 1);
  await delay(1550);
  assert.equal(router.webrtcMgr.getActiveCount(), 0, "Timed-out WebRTC handshake must release UDP sockets automatically");

  // 6. Full WS + WebRTC DataChannel Upgrade, STUN srflx trickle, single-stream non-duplication, terminal RPC & 0ms WS downgrade
  ws = await openRawWebSocket({
    port,
    reqPath: `/api/ui/ws?sessionId=${encodeURIComponent(session.fullId)}`,
    headers: { Cookie: cookie, Origin: origin },
  });
  assert.equal(ws.statusCode, 101);
  const connFrame = await ws.waitForFrame((f) => f.json?.type === "connected");
  assert.equal(connFrame.json.webrtc?.enabled, true);

  const ufrag = "cliufrag2";
  const pwd = "clipassword22345678901234";
  ws.sendJson({ type: "webrtc_offer", attemptId: "att1", sdp: makeOfferSdp(ufrag, pwd) });
  const ansFrame = await ws.waitForFrame((f) => f.json?.type === "webrtc_answer");
  assert.equal(ansFrame.json.attemptId, "att1");
  assert.ok(ansFrame.json.sdp.includes("UDP/DTLS/SCTP webrtc-datachannel"));

  // Confirm mock STUN srflx candidate trickled over WS
  const srflxFrame = await ws.waitForFrame((f) => f.json?.type === "webrtc_ice" && String(f.json.candidate || "").includes("203.0.113.77"));
  const parsedSrflx = parseIceCandidateString(srflxFrame.json.candidate);
  assert.equal(parsedSrflx?.type, "srflx");
  assert.equal(parsedSrflx?.ip, "203.0.113.77");

  // Establish real UDP ICE + DTLS 1.2 + SCTP + DCEP DataChannel from Node client
  dcClient = await createNodeTestDataChannelClient({
    serverAnswerSdp: ansFrame.json.sdp,
    clientCert,
    clientUfrag: ufrag,
    clientPwd: pwd,
  });

  // First-frame ping/pong verification activates P2P transport
  dcClient.sendJson({ type: "ping", ts: 101, probe: "p2p_verify" });
  const pongMsg = await dcClient.waitForJson((m) => m.type === "pong" && m.ts === 101);
  assert.equal(pongMsg.transport, "p2p");
  assert.equal(pongMsg.routeKind, "lan");
  assert.equal(router.getLiveClientCounts().webrtcOpen, 1);

  // Open a real shell and subscribe to it over DataChannel
  const openShellRes = await fetch(`${origin}/api/ui/shell/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: origin },
    body: JSON.stringify({ cwd: harness.repo, title: "p2p-term" }),
  });
  const openShellData = await openShellRes.json();
  assert.equal(openShellRes.status, 200);
  const shellId = openShellData.shell.id;

  dcClient.sendJson({ type: "subscribe", sessionId: session.fullId, terminalId: shellId });
  const subAck = await dcClient.waitForJson((m) => m.type === "subscribed");
  assert.equal(subAck.transport, "p2p");
  assert.equal(subAck.terminalId, shellId);

  // Clear buffered WS frames so we can assert ZERO duplicate event delivery over WS while P2P is active
  ws.frames.length = 0;

  // Send terminal stdin via DataChannel RPC & verify live shell_output arrives ONLY over DataChannel (NOT duplicated on WS)
  dcClient.sendJson({
    type: "rpc",
    reqId: "term1",
    method: "shell_input",
    params: { id: shellId, data: "echo P2P_UNIT_TERM_42", echo: true },
  });
  const rpcRes = await dcClient.waitForJson((m) => m.type === "rpc_res" && m.reqId === "term1");
  assert.equal(rpcRes.ok, true);

  const shellOut = await dcClient.waitForJson(
    (m) => m.type === "shell_output" && m.shellId === shellId,
    5000
  );
  assert.ok(shellOut, "Expected shell_output notification over DataChannel");
  const duplicatedOnWs = ws.frames.filter((f) => f.json?.type === "shell_output");
  assert.equal(duplicatedOnWs.length, 0, "Heavy shell_output must NOT be duplicated onto hot-standby WS while P2P is active");

  // Fetch terminal stdout over DataChannel RPC and confirm our command echoed cleanly
  let termOutputText = "";
  for (let i = 0; i < 15; i += 1) {
    dcClient.sendJson({ type: "rpc", reqId: `out_${i}`, method: "shell_output", params: { id: shellId, since: 0 } });
    const outRes = await dcClient.waitForJson((m) => m.type === "rpc_res" && m.reqId === `out_${i}`, 3000);
    assert.equal(outRes.ok, true);
    termOutputText = JSON.stringify(outRes.data?.chunks || []);
    if (termOutputText.includes("P2P_UNIT_TERM_42")) break;
    await delay(120);
  }
  assert.ok(termOutputText.includes("P2P_UNIT_TERM_42"), `Expected terminal output via DataChannel RPC, got: ${termOutputText}`);

  // Verify lightweight sessions_list RPC over DataChannel works cleanly
  dcClient.sendJson({ type: "rpc", reqId: "list1", method: "sessions_list", params: { query: "" } });
  const listRpcRes = await dcClient.waitForJson((m) => m.type === "rpc_res" && m.reqId === "list1");
  assert.equal(listRpcRes.ok, true);
  assert.ok(Array.isArray(listRpcRes.data?.sessions) && listRpcRes.data.sessions.length >= 1);

  // 7. 0ms Seamless Downgrade: abruptly close P2P DataChannel -> next session_delta immediately routes over hot-standby WS with 0 loss!
  dcClient.close();
  await ws.waitForFrame((f) => f.json?.type === "p2p_downgraded", 3000);
  assert.equal(router.webrtcMgr.getActiveCount(), 0, "Closed P2P peer must release UDP socket immediately");

  appendFileSync(
    session.tPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "AFTER_P2P_DOWNGRADE_WS_DELIVERY" }) + "\n",
    "utf8"
  );
  const wsFallbackDelta = await ws.waitForFrame(
    (f) => f.json?.type === "session_delta" && JSON.stringify(f.json.tailItems || []).includes("AFTER_P2P_DOWNGRADE_WS_DELIVERY"),
    4000
  );
  assert.ok(wsFallbackDelta, "Expected live session_delta immediately over hot-standby WS after P2P drop");

  // 8. Secret key rotation immediately closes any active P2P peer
  ws2 = await openRawWebSocket({ port, reqPath: "/api/ui/ws", headers: { Cookie: cookie, Origin: origin } });
  await ws2.waitForFrame((f) => f.json?.type === "connected");
  ws2.sendJson({ type: "webrtc_offer", attemptId: "att-rot", sdp: makeOfferSdp("rotuf", "rotpwd123456789012345678") });
  await ws2.waitForFrame((f) => f.json?.type === "webrtc_answer");
  assert.equal(router.webrtcMgr.getActiveCount(), 1);
  config.state.secretKey = "rotated-secret-2026-new";
  router.handleUpgrade; // trigger via next WS ping or rotation check
  ws2.sendJson({ type: "ping", ts: 9 });
  await delay(100);
  assert.equal(router.webrtcMgr.getActiveCount(), 0, "Secret key rotation must immediately terminate stale WebRTC peers");

  ws.close();
  ws2.close();
  await delay(50);
  assert.equal(router.webrtcMgr.getActiveCount(), 0);
});

test("Playwright Chromium E2E: real RTCPeerConnection upgrades to LAN Direct, streams terminal & RPC, 0ms falls back to Cloud Relay on drop, and stays calm when UDP/WebRTC is blocked", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-webrtc-e2e-"));
  const secret = "webrtc-pw-e2e-secret-2026";
  const harness = createTestHarness({
    tmpRoot,
    secret,
    webrtcOpts: {
      enableStun: false,
      browserIceServers: [],
      handshakeTimeoutMs: 5000,
    },
  });
  const { router, hub, session } = harness;

  let blockWebRtcOffers = false;
  let wsUpgradeCount = 0;

  const backendSrv = http.createServer((req, res) => {
    // Simulate a public Cloudflare/FRP reverse-proxy hop so base route starts at "relay" (云端中转)
    // and upgrades cleanly to "lan" (局域网直连) once WebRTC DataChannel handshakes.
    req.headers["x-forwarded-for"] = "203.0.113.10";
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  backendSrv.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/api/ui/ws") {
      wsUpgradeCount += 1;
      if (blockWebRtcOffers) {
        const origAccept = router.webrtcMgr.createPeer.bind(router.webrtcMgr);
        router.webrtcMgr.createPeer = () => {
          const e = new Error("Simulated strict corporate NAT / UDP blocked");
          e.statusCode = 429;
          throw e;
        };
        router.handleUpgrade(req, socket, head, u);
        router.webrtcMgr.createPeer = origAccept;
        return;
      }
    }
    router.handleUpgrade(req, socket, head, u);
  });
  await new Promise((r) => backendSrv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${backendSrv.address().port}`;

  const ctrlSrv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/stats") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          wsUpgradeCount,
          counts: router.getLiveClientCounts(),
        })
      );
      return;
    }
    if (u.pathname === "/drop-p2p") {
      router.webrtcMgr.closeAll("simulated_network_switch");
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }
    if (u.pathname === "/block-webrtc") {
      blockWebRtcOffers = u.searchParams.get("mode") === "on";
      if (blockWebRtcOffers) {
        router.webrtcMgr.maxTotalPeers = 0;
      } else {
        router.webrtcMgr.maxTotalPeers = 32;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }
    if (u.pathname === "/append-delta") {
      const tag = u.searchParams.get("tag") || "DELTA_OK";
      appendFileSync(
        session.tPath,
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: tag }) + "\n",
        "utf8"
      );
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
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
    await delay(120);
    try {
      rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
    } catch {}
  });

  const pyScript = `
import json, sys, urllib.request
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
ctrl = sys.argv[2]
secret = sys.argv[3]
sid = sys.argv[4]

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

    errs = []
    # Part 1: Mobile 390x844 real Chromium upgrade to LAN Direct, terminal RPC + event streaming, 0ms downgrade to Cloud Relay, and silent re-upgrade
    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    ctx.add_init_script("try { localStorage.setItem('lmcp_ui_lang', 'zh'); } catch {}")
    page = ctx.new_page()
    page.on("pageerror", lambda e: errs.append("pageerror:" + str(e)))
    page.on("console", lambda m: errs.append("console:" + m.text) if m.type == "error" else None)

    page.goto(f"{origin}/remote/chat#k={secret}", wait_until="domcontentloaded")
    page.wait_for_selector(".session-item", timeout=12000)

    # Wait for background WebRTC DataChannel upgrade to complete and pass first-frame ping/pong
    page.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.p2pActive === true && window.__lmcpNetMetrics.routeType === 'lan' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=10000)

    # Verify ... menu displays human-readable 局域网直连 (zero WebSocket/WebRTC jargon) + real ms latency
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_selector('.topbar-more-net-card', timeout=3000)
    lan_card = page.evaluate("""() => {
      const c = document.querySelector('.topbar-more-net-card');
      return {
        proto: c?.querySelector('[data-net-field="proto"]')?.textContent?.trim() || '',
        last: c?.querySelector('[data-net-field="last"]')?.textContent?.trim() || '',
        metrics: window.__lmcpNetMetrics,
      };
    }""")
    assert lan_card["proto"] == "局域网直连", f"Expected 局域网直连, got {lan_card}"
    assert lan_card["last"].endswith("ms") and lan_card["metrics"]["lastRttMs"] < 150, f"Unexpected LAN RTT: {lan_card}"

    # Click session and verify P2P RPC + P2P live session_delta work end-to-end
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.click(f'.session-item[data-id="{sid}"]')
    page.wait_for_selector("#timeline-region", timeout=6000)
    get_json(f"{ctrl}/append-delta?tag=PW_P2P_DIRECT_DELTA")
    page.wait_for_function("() => (document.getElementById('timeline-region')?.textContent || '').includes('PW_P2P_DIRECT_DELTA')", timeout=5000)
    m_p2p = page.evaluate("() => window.__lmcpNetMetrics")
    assert m_p2p["p2pActive"] is True and m_p2p["p2pEventCount"] >= 1 and m_p2p["p2pRpcCount"] >= 1, f"Expected live event & RPC over P2P: {m_p2p}"

    # Return to session list, trigger active link probe over P2P and verify it stays LAN Direct
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_timeout(40)
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_selector('.topbar-more-net-card [data-action="probe-link-rtt"]:not([disabled])', timeout=3000)
    page.click('.topbar-more-net-card [data-action="probe-link-rtt"]')
    page.wait_for_function("""() => { const b = document.querySelector('.topbar-more-net-card [data-action="probe-link-rtt"]'); return Boolean(b && !b.disabled); }""", timeout=5000)

    # Simulate sudden mobile network drop killing P2P DataChannel -> 0ms seamless downgrade to 云端中转 without alert or WS drop!
    ws_before = m_p2p["wsOpenCount"]
    get_json(f"{ctrl}/drop-p2p")
    page.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.p2pActive === false && window.__lmcpNetMetrics.routeType === 'relay'", timeout=4000)
    downgraded = page.evaluate("""() => {
      const c = document.querySelector('.topbar-more-net-card');
      return {
        proto: c?.querySelector('[data-net-field="proto"]')?.textContent?.trim() || '',
        metrics: window.__lmcpNetMetrics,
        alertCount: Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length,
      };
    }""")
    assert downgraded["proto"] == "云端中转", f"Expected instant fallback to 云端中转, got {downgraded}"
    assert downgraded["alertCount"] == 0 and not downgraded["metrics"]["alertVisible"], f"Must NOT show offline alert during P2P downgrade: {downgraded}"
    assert downgraded["metrics"]["wsOpenCount"] == ws_before, f"Hot-standby WS must stay open without reconnecting: {downgraded}"

    # Verify live delta IMMEDIATELY arrives over hot-standby WS after P2P dropped (0 lost events)
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.click(f'.session-item[data-id="{sid}"]')
    page.wait_for_selector("#timeline-region", timeout=6000)
    get_json(f"{ctrl}/append-delta?tag=PW_AFTER_DROP_WS_FALLBACK")
    page.wait_for_function("() => (document.getElementById('timeline-region')?.textContent || '').includes('PW_AFTER_DROP_WS_FALLBACK')", timeout=5000)

    # Return to list & click Probe -> silently re-upgrades to 局域网直连!
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_timeout(40)
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_selector('.topbar-more-net-card [data-action="probe-link-rtt"]:not([disabled])', timeout=3000)
    page.click('.topbar-more-net-card [data-action="probe-link-rtt"]')
    page.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.p2pActive === true && window.__lmcpNetMetrics.p2pUpgradeCount >= 2", timeout=8000)
    reupgraded_proto = page.evaluate("""() => document.querySelector('.topbar-more-net-card [data-net-field="proto"]')?.textContent?.trim() || ''""")
    assert reupgraded_proto == "局域网直连", f"Expected re-upgrade to 局域网直连, got {reupgraded_proto}"
    ctx.close()

    # Part 2: Strict NAT / WebRTC blocked scenario -> silently stays on 云端中转 with ZERO errors or banners
    get_json(f"{ctrl}/block-webrtc?mode=on")
    ctx_blk = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx_blk.add_init_script("try { localStorage.setItem('lmcp_ui_lang', 'zh'); } catch {}")
    page_b = ctx_blk.new_page()
    page_b.on("pageerror", lambda e: errs.append("blk-pageerror:" + str(e)))
    page_b.on("console", lambda m: errs.append("blk-console:" + m.text) if m.type == "error" else None)
    page_b.goto(f"{origin}/remote/chat#k={secret}", wait_until="domcontentloaded")
    page_b.wait_for_selector(".session-item", timeout=10000)
    page_b.wait_for_function("() => window.__lmcpNetMetrics && window.__lmcpNetMetrics.state === 'open' && window.__lmcpNetMetrics.lastRttMs !== null", timeout=6000)
    page_b.wait_for_timeout(500)
    blk_info = page_b.evaluate("""() => ({
      metrics: window.__lmcpNetMetrics,
      badge: document.querySelector('.desktop-only-rtt .link-rtt-text')?.textContent?.trim() || '',
      toasts: document.querySelectorAll('.toast-item').length,
      alerts: Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0).length,
    })""")
    assert blk_info["metrics"]["p2pActive"] is False and blk_info["metrics"]["routeType"] == "relay", f"Expected calm relay fallback: {blk_info}"
    assert "中转" in blk_info["badge"] and blk_info["toasts"] == 0 and blk_info["alerts"] == 0, f"Unexpected error UI when WebRTC blocked: {blk_info}"
    ctx_blk.close()

    assert not errs, f"Unexpected browser errors: {errs}"
    browser.close()
    print(f"PW_WEBRTC_E2E_OK lanRtt={lan_card['metrics']['lastRttMs']}ms upgrades={m_p2p['p2pUpgradeCount']}->2 events={m_p2p['p2pEventCount']} rpcs={m_p2p['p2pRpcCount']}")
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, ctrlOrigin, secret, session.fullId], 90000);
  if (pyRes.stdout.includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Playwright WebRTC E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /PW_WEBRTC_E2E_OK /);
  console.log(`  [webrtc-e2e] ${pyRes.stdout.trim()}`);
});
