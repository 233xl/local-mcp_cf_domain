import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { createAgentHub } from "../src/agents/hub.js";
import { getEngineModelCatalogSync } from "../src/agents/model-catalog.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";
import { computeSessionDeltaSignature, createSessionStreamManager } from "../src/ui/session-stream.js";
import { loadCodexSessionDetail } from "../src/ui/sessions/codex.js";
import { loadClaudeSessionDetail } from "../src/ui/sessions/claude.js";
import { parseGeminiChatFile } from "../src/ui/sessions/gemini.js";
import { normalizeToolStep } from "../src/ui/tool-normalizer.js";
import {
  resolveEngineStopCapability,
  resolveSessionStopCapability,
  resolveSourceFingerprint,
  statSourceFingerprint,
} from "../src/ui/sessions/controller-helpers.js";
import { createSessionController } from "../src/ui/sessions/controller.js";

const require = createRequire(import.meta.url);

function loadPlaywrightNode() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push("playwright");
  try {
    const whichCmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(whichCmd, ["playwright-cli"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const binPath = String(res.stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (binPath && existsSync(binPath)) {
      const resolved = realpathSync(binPath);
      candidates.push(path.resolve(path.dirname(resolved), "node_modules", "playwright"));
    }
  } catch {}
  for (const mod of candidates) {
    try {
      const pw = require(mod);
      if (pw?.chromium) return pw;
    } catch {}
  }
  return null;
}

function httpRequestRaw(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(urlStr, { method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function createFakeProviders({ onDispatch, onPush, onCancel } = {}) {
  const mkProvider = (engine, probeOverrides = {}, extra = {}) => ({
    engine,
    usesCustomSpawnCli: true,
    probe: () => ({
      engine,
      installed: true,
      available: true,
      cliInstalled: true,
      cliReady: true,
      desktopInstalled: false,
      desktopRunning: false,
      running: false,
      supportsPush: true,
      foregroundPush: false,
      queueSupported: false,
      bundledBin: true,
      windowDetected: false,
      transport: `${engine}_cli`,
      acpSupported: false,
      ...probeOverrides,
    }),
    async dispatch(params) {
      if (typeof onDispatch === "function") return onDispatch(engine, params);
      return {
        sessionId: `sess_${engine}_${Date.now()}`,
        pid: process.pid,
        status: "working",
        statusMessage: `${engine} started`,
        remoteStopSupported: true,
        transport: `${engine}_cli`,
        foregroundVisible: false,
      };
    },
    async pushMessage(params) {
      if (typeof onPush === "function") return onPush(engine, params);
      return {
        delivered: true,
        transport: `${engine}_cli`,
        remoteStopSupported: true,
        pid: process.pid,
      };
    },
    async cancel(task, reason) {
      if (typeof onCancel === "function") return onCancel(engine, task, reason);
      return {
        processKilled: Boolean(task?.pid || task?.remoteStopSupported),
        cancelled: Boolean(task?.remoteStopSupported),
        remoteStopSupported: Boolean(task?.remoteStopSupported),
      };
    },
    ...extra,
  });

  return new Map([
    [
      "codex",
      mkProvider("codex", {
        transport: "codex_exec",
        foregroundPush: false,
        queueSupported: false,
      }),
    ],
    [
      "antigravity",
      mkProvider("antigravity", {
        transport: "agentapi_connectrpc",
        running: true,
        desktopRunning: true,
        foregroundPush: true,
      }),
    ],
    [
      "opencode",
      mkProvider(
        "opencode",
        {
          transport: "opencode_http",
          foregroundPush: true,
          queueSupported: true,
        },
        {
          async pushMessage(params) {
            if (typeof onPush === "function") return onPush("opencode", params);
            return {
              delivered: true,
              transport: "opencode_http",
              foregroundVisible: true,
              remoteStopSupported: false,
            };
          },
          async cancel() {
            return { processKilled: false, cancelled: false, remoteStopSupported: false };
          },
        }
      ),
    ],
    [
      "zcode",
      mkProvider("zcode", {
        transport: "zcode_cli",
        foregroundPush: false,
        queueSupported: false,
      }),
    ],
    [
      "dsh",
      mkProvider("dsh", {
        transport: "dsh_http",
        running: true,
        desktopRunning: true,
        foregroundPush: true,
      }),
    ],
    [
      "gemini",
      mkProvider("gemini", {
        transport: "gemini_cli",
      }),
    ],
  ]);
}

async function startFixtureServer(t, { providers, homeSetup } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-perf-sse-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });

  // Seed codex & gemini configs so model catalog has realistic data
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(
    path.join(home, ".codex", "config.toml"),
    'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "medium"\n',
    "utf8"
  );
  writeFileSync(
    path.join(home, ".codex", "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "gpt-5.3-codex", display_name: "GPT-5.3 Codex", visibility: "list", supported_reasoning_levels: ["low", "medium", "high"] },
        { slug: "gpt-5.4-codex", display_name: "GPT-5.4 Codex", visibility: "list", supported_reasoning_levels: ["medium", "high", "xhigh"] },
      ],
    }),
    "utf8"
  );
  mkdirSync(path.join(home, ".gemini"), { recursive: true });
  writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ model: { name: "gemini-2.5-pro" } }), "utf8");

  const agSid = "11112222-3333-4444-8555-666677778888";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  const agTranscript = path.join(agLogs, "transcript.jsonl");
  writeFileSync(
    agTranscript,
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Initial prompt" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Initial assistant answer." }),
    ].join("\n") + "\n",
    "utf8"
  );

  if (typeof homeSetup === "function") {
    homeSetup({ home, repo, agSid, agTranscript });
  }

  const secret = "perf-sse-secret-987654";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      UI_LANGUAGE: "zh",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: path.join(tmpRoot, "audit") });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "agents"),
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    homeDir: home,
    providers: providers || createFakeProviders(),
  });
  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui-cache.sqlite"),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (await router.handle(req, res, url)) return;
    if (url.pathname === "/favicon.ico" || url.pathname === "/favicon.png" || url.pathname === "/apple-touch-icon.png") {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${baseUrl}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];

  t.after(async () => {
    router.close();
    await hub.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  return { baseUrl, cookie, secret, home, repo, hub, router, agSid, agTranscript };
}

test("Static assets negotiate Brotli/Gzip compression with Vary + ETag 304 and HTML emits modulepreload hints", async (t) => {
  const { baseUrl, cookie } = await startFixtureServer(t);

  const htmlRes = await httpRequestRaw(`${baseUrl}/remote/chat`, {
    Cookie: cookie,
    "Accept-Encoding": "gzip, deflate, br",
  });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers["content-encoding"], "br");
  assert.match(String(htmlRes.headers["vary"] || ""), /Accept-Encoding/i);
  const htmlText = brotliDecompressSync(htmlRes.body).toString("utf8");
  assert.match(htmlText, /<link\s+rel="modulepreload"\s+href="\/assets\/app\.js\?v=[0-9a-f]+"/);
  assert.match(htmlText, /<link\s+rel="preload"\s+as="font"[^>]+href="\/assets\/fonts\/chakra-petch-600\.woff2\?v=[0-9a-f]+"/);
  const versionRes = await fetch(`${baseUrl}/assets/version.json`);
  const versionInfo = await versionRes.json();
  if (versionInfo.bundled) {
    assert.equal(htmlText.includes("copy.js"), false);
  } else {
    assert.match(htmlText, /<link\s+rel="modulepreload"\s+href="\/assets\/copy\.js\?v=[0-9a-f]+"/);
  }

  const verMatch = htmlText.match(/\/assets\/app\.js\?v=([0-9a-f]+)/);
  assert.ok(verMatch?.[1]);
  const v = verMatch[1];

  const rawApp = await httpRequestRaw(`${baseUrl}/assets/app.js?v=${v}`, { "Accept-Encoding": "identity" });
  const brApp = await httpRequestRaw(`${baseUrl}/assets/app.js?v=${v}`, { "Accept-Encoding": "br, gzip" });
  const gzApp = await httpRequestRaw(`${baseUrl}/assets/app.js?v=${v}`, { "Accept-Encoding": "gzip" });

  assert.equal(rawApp.status, 200);
  assert.equal(rawApp.headers["content-encoding"], undefined);
  assert.equal(brApp.status, 200);
  assert.equal(brApp.headers["content-encoding"], "br");
  assert.equal(gzApp.status, 200);
  assert.equal(gzApp.headers["content-encoding"], "gzip");

  assert.ok(brApp.body.length < rawApp.body.length / 3, `Expected br (${brApp.body.length}) < raw/3 (${rawApp.body.length / 3})`);
  assert.ok(gzApp.body.length < rawApp.body.length / 2.5, `Expected gzip (${gzApp.body.length}) < raw/2.5`);
  assert.deepEqual(brotliDecompressSync(brApp.body), rawApp.body);
  assert.deepEqual(gunzipSync(gzApp.body), rawApp.body);
  assert.equal(brApp.headers.etag, rawApp.headers.etag);

  const notMod = await httpRequestRaw(`${baseUrl}/assets/app.js?v=${v}`, {
    "Accept-Encoding": "br",
    "If-None-Match": brApp.headers.etag,
  });
  assert.equal(notMod.status, 304);
});

test("Bootstrap supports single-RTT inline initialDetail and SSE stream emits anti-buffering headers + catchup delta", async (t) => {
  const { baseUrl, cookie, agSid } = await startFixtureServer(t);
  const fullId = `antigravity:${agSid}`;

  const bootRes = await fetch(`${baseUrl}/api/ui/bootstrap?autoDetail=1&detailLimit=30`, {
    headers: { Cookie: cookie },
  });
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  assert.equal(boot.ok, true);
  assert.equal(boot.initialDetail?.id, fullId);
  assert.ok(Array.isArray(boot.initialDetail?.timeline) && boot.initialDetail.timeline.length >= 2);

  // Verify SSE anti-buffering headers and immediate catchup when version is omitted
  const events = [];
  await new Promise((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/api/ui/stream?sessionId=${encodeURIComponent(fullId)}`,
      { method: "GET", headers: { Cookie: cookie } },
      (res) => {
        try {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers["content-type"] || ""), /text\/event-stream/i);
          assert.match(String(res.headers["cache-control"] || ""), /no-transform/i);
          assert.equal(res.headers["x-accel-buffering"], "no");
        } catch (err) {
          req.destroy();
          reject(err);
          return;
        }
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (dataLine) {
              events.push(JSON.parse(dataLine.slice(5).trim()));
            }
          }
          if (events.some((e) => e.type === "session_delta")) {
            req.destroy();
            resolve();
          }
        });
      }
    );
    req.on("error", (err) => {
      if (err.code === "ECONNRESET") resolve();
      else reject(err);
    });
    req.end();
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 2500);
  });

  assert.ok(events.some((e) => e.type === "connected"), "Expected initial connected SSE frame");
  const catchup = events.find((e) => e.type === "session_delta");
  assert.ok(catchup, "Expected immediate catchup session_delta when client omits version");
  assert.equal(catchup.sessionId, fullId);
  assert.ok(Array.isArray(catchup.tailItems) && catchup.tailItems.length >= 2);
});

test("SQLite WAL mutations invalidate fingerprint and trigger live session_delta without checkpointing", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-wal-test-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const zDbDir = path.join(home, ".zcode", "cli", "db");
  mkdirSync(zDbDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const zDbPath = path.join(zDbDir, "db.sqlite");

  const db = new DatabaseSync(zDbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      title TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_deleted INTEGER,
      time_archived INTEGER,
      last_outcome TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      sequence INTEGER,
      data TEXT
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      message_id TEXT,
      sequence INTEGER,
      data TEXT
    );
  `);
  const now = Date.now();
  const sid = "session_wal_live_001";
  db.prepare(
    "INSERT INTO session (id, directory, title, time_created, time_updated, last_outcome) VALUES (?, ?, ?, ?, ?, NULL)"
  ).run(sid, repo, "WAL Live Test", now - 2000, now - 1000);
  db.prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)").run(
    "m1",
    sid,
    1,
    JSON.stringify({ role: "user", time: { created: now - 2000 } })
  );
  db.prepare("INSERT INTO part (id, session_id, message_id, sequence, data) VALUES (?, ?, ?, ?, ?)").run(
    "p1",
    sid,
    "m1",
    1,
    JSON.stringify({ type: "text", text: "Hello WAL" })
  );

  const config = createRuntimeConfig({
    cwd: tmpRoot,
    env: { LOCAL_CONTROL_ROOTS: repo, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: path.join(tmpRoot, "agents"),
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    homeDir: home,
    providers: createFakeProviders(),
  });
  const ctl = createSessionController({
    config,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui-cache.sqlite"),
  });
  const stream = createSessionStreamManager({ sessionCtl: ctl, pollIntervalMs: 80, idlePollIntervalMs: 120 });

  t.after(async () => {
    stream.close();
    ctl.close();
    await hub.close();
    try { db.close(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const fullId = `zcode:${sid}`;
  const fpBefore = resolveSourceFingerprint(home, "zcode", sid, { sourcePath: zDbPath, sourceMtimeMs: now - 1000 });
  assert.equal(fpBefore.isSqlite, true);
  assert.equal(statSourceFingerprint(zDbPath).isSqlite, true);

  const received = [];
  const fakeRes = {
    write(chunk) {
      const m = String(chunk).match(/^data:\s*(.+)$/m);
      if (m) received.push(JSON.parse(m[1]));
    },
  };
  stream.subscribe(fakeRes, fullId, { sinceVersion: "stale-ver" });
  assert.ok(received.length >= 1, "Initial catchup delta expected");

  // Write a new assistant reply to WAL WITHOUT checkpointing db.sqlite
  const afterMs = Date.now() + 50;
  db.prepare("INSERT INTO message (id, session_id, sequence, data) VALUES (?, ?, ?, ?)").run(
    "m2",
    sid,
    2,
    JSON.stringify({ role: "assistant", time: { created: afterMs } })
  );
  db.prepare("INSERT INTO part (id, session_id, message_id, sequence, data) VALUES (?, ?, ?, ?, ?)").run(
    "p2",
    sid,
    "m2",
    1,
    JSON.stringify({ type: "text", text: "Live WAL reply arrived!" })
  );
  db.prepare("UPDATE session SET time_updated = ?, last_outcome = 'done' WHERE id = ?").run(afterMs, sid);

  const fpAfter = resolveSourceFingerprint(home, "zcode", sid, { sourcePath: zDbPath, sourceMtimeMs: now - 1000 });
  assert.ok(
    fpAfter.size !== fpBefore.size || fpAfter.mtimeMs > fpBefore.mtimeMs,
    `Expected WAL write to change fingerprint: before=${JSON.stringify(fpBefore)}, after=${JSON.stringify(fpAfter)}`
  );

  // Wait up to 1.5s for live session_delta pushed from WAL change
  const deadline = Date.now() + 1500;
  let foundWalDelta = null;
  while (Date.now() < deadline) {
    foundWalDelta = received.find((ev) =>
      (ev.tailItems || []).some((it) => String(it?.text || "").includes("Live WAL reply arrived!"))
    );
    if (foundWalDelta) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(foundWalDelta, "Expected session-stream to push live session_delta on SQLite WAL write");
});

test("Per-engine Stop capability matrix and /api/ui/sessions/stop responses are accurately aligned across platforms", async (t) => {
  // 1. Unit capability matrix across all engines/transports
  assert.deepEqual(resolveEngineStopCapability({ engine: "codex", transport: "codex_exec" }), {
    stopMode: "hard",
    remoteStopSupported: true,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "codex", transport: "codex_queue" }), {
    stopMode: "unsupported",
    remoteStopSupported: false,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "opencode", transport: "opencode_http" }), {
    stopMode: "unsupported",
    remoteStopSupported: false,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "opencode", transport: "opencode_cli" }), {
    stopMode: "hard",
    remoteStopSupported: true,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "antigravity", transport: "agentapi_connectrpc", running: true }), {
    stopMode: "hard",
    remoteStopSupported: true,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "antigravity", transport: "agentapi", running: false, hasAgyCli: false }), {
    stopMode: "unsupported",
    remoteStopSupported: false,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "dsh", available: true, transport: "dsh_http", running: true }), {
    stopMode: "hard",
    remoteStopSupported: true,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "cursor", transport: "cua_ui" }), {
    stopMode: "unsupported",
    remoteStopSupported: false,
  });
  assert.deepEqual(resolveEngineStopCapability({ engine: "acp_agent", transport: "acp", acpSupported: true }), {
    stopMode: "hard",
    remoteStopSupported: true,
  });

  // Session-level queue_only vs hard vs unsupported
  assert.deepEqual(
    resolveSessionStopCapability({
      engine: "opencode",
      status: "running",
      transport: "opencode_http",
      queuedCount: 0,
    }),
    { stopMode: "unsupported", remoteStopSupported: false, canStop: false }
  );
  assert.deepEqual(
    resolveSessionStopCapability({
      engine: "opencode",
      status: "running",
      transport: "opencode_http",
      queuedCount: 2,
    }),
    { stopMode: "queue_only", remoteStopSupported: false, canStop: true }
  );
  assert.deepEqual(
    resolveSessionStopCapability({
      engine: "codex",
      status: "running",
      transport: "codex_exec",
      hasAlivePid: true,
      queuedCount: 0,
    }),
    { stopMode: "hard", remoteStopSupported: true, canStop: true }
  );

  // 2. API round-trip: hard stop vs queue_only vs unsupported
  const { baseUrl, cookie, hub, repo } = await startFixtureServer(t);
  const ocTask = hub.store.createTask({
    engine: "opencode",
    targetAgent: "opencode:oc-1",
    sessionId: "oc-http-session-1",
    title: "OpenCode HTTP Run",
    prompt: "Keep working",
    cwd: repo,
    status: "working",
    transport: "opencode_http",
    remoteStopSupported: false,
  });
  assert.ok(ocTask.taskId);

  // Queue a follow-up on the unsupported opencode_http session -> stop returns queue_only + clearedQueueCount: 1
  const qRes = await fetch(`${baseUrl}/api/ui/sessions/send`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "opencode:oc-http-session-1", prompt: "Follow-up in queue", queue: true }),
  });
  assert.equal(qRes.status, 200);
  const qJson = await qRes.json();
  assert.equal(qJson.queued, true);
  assert.equal(qJson.stopMode, "queue_only");
  assert.equal(qJson.canStop, true);

  const stopQRes = await fetch(`${baseUrl}/api/ui/sessions/stop`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "opencode:oc-http-session-1" }),
  });
  assert.equal(stopQRes.status, 200);
  const stopQJson = await stopQRes.json();
  assert.equal(stopQJson.stopped, false);
  assert.equal(stopQJson.stopMode, "queue_only");
  assert.equal(stopQJson.clearedQueueCount, 1);
  assert.equal(stopQJson.remoteStopSupported, false);

  // Stopping again with no queue returns unsupported
  const stopUnsupRes = await fetch(`${baseUrl}/api/ui/sessions/stop`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "opencode:oc-http-session-1" }),
  });
  const stopUnsupJson = await stopUnsupRes.json();
  assert.equal(stopUnsupJson.stopped, false);
  assert.equal(stopUnsupJson.stopMode, "unsupported");
  assert.equal(stopUnsupJson.clearedQueueCount, 0);
});

test("Model catalog discovers Gemini/WorkBuddy and POST /api/ui/sessions/create forwards model + effort to provider.dispatch", async (t) => {
  const dispatchedCalls = [];
  const providers = createFakeProviders({
    onDispatch(engine, params) {
      dispatchedCalls.push({ engine, model: params.model, effort: params.effort, prompt: params.prompt });
      return {
        sessionId: `created_${engine}_001`,
        status: "working",
        statusMessage: `${engine} created`,
        remoteStopSupported: true,
        transport: `${engine}_cli`,
      };
    },
  });

  const { baseUrl, cookie, home, repo } = await startFixtureServer(t, {
    providers,
    homeSetup({ home: h }) {
      mkdirSync(path.join(h, ".codebuddy"), { recursive: true });
      writeFileSync(
        path.join(h, ".codebuddy", "settings.json"),
        JSON.stringify({ defaultModel: "cb-pro-2", models: ["cb-pro-2", "cb-fast"] }),
        "utf8"
      );
    },
  });

  const catalog = getEngineModelCatalogSync({
    homeDir: home,
    probes: [
      { engine: "gemini", cliInstalled: true, available: true },
      { engine: "workbuddy", cliInstalled: true, available: true },
      { engine: "codex", cliInstalled: true, available: true },
    ],
  });
  assert.equal(catalog.gemini.defaultModel, "gemini-2.5-pro");
  assert.ok(catalog.gemini.models.some((m) => m.id === "gemini-2.5-flash"));
  assert.equal(catalog.workbuddy.defaultModel, "cb-pro-2");
  assert.ok(catalog.workbuddy.models.some((m) => m.id === "cb-fast"));

  const createCodex = await fetch(`${baseUrl}/api/ui/sessions/create`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      engine: "codex",
      cwd: repo,
      model: "gpt-5.4-codex",
      effort: "xhigh",
      prompt: "Build feature X with chosen model",
    }),
  });
  assert.equal(createCodex.status, 200);
  const createCodexJson = await createCodex.json();
  assert.equal(createCodexJson.ok, true);
  assert.equal(createCodexJson.sessionKey, "codex:created_codex_001");

  const createDsh = await fetch(`${baseUrl}/api/ui/sessions/create`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({
      engine: "dsh",
      cwd: repo,
      model: "deepseek-reasoner",
      prompt: "Analyze architecture",
    }),
  });
  assert.equal(createDsh.status, 200);

  assert.deepEqual(
    dispatchedCalls.map((c) => ({ engine: c.engine, model: c.model, effort: c.effort })),
    [
      { engine: "codex", model: "gpt-5.4-codex", effort: "xhigh" },
      { engine: "dsh", model: "deepseek-reasoner", effort: "" },
    ]
  );
});

test("Playwright E2E: single-RTT boot, live zero-F5 SSE update, 0ms optimistic send + rollback, stop capability UI, and New Session model picker", async (t) => {
  const pw = loadPlaywrightNode();
  if (!pw) {
    t.skip("Playwright Node module not available in this environment");
    return;
  }

  let failNextSend = false;
  const createdPayloads = [];
  const providers = createFakeProviders({
    onDispatch(engine, params) {
      createdPayloads.push({ engine, model: params.model, effort: params.effort, prompt: params.prompt });
      return {
        sessionId: `e2e_created_${Date.now()}`,
        status: "working",
        statusMessage: "Started",
        remoteStopSupported: true,
        transport: `${engine}_cli`,
      };
    },
    async onPush(engine, params) {
      await new Promise((r) => setTimeout(r, 120));
      if (failNextSend) {
        failNextSend = false;
        throw new Error("Simulated upstream send error");
      }
      return {
        delivered: true,
        transport: engine === "opencode" ? "opencode_http" : `${engine}_cli`,
        remoteStopSupported: engine !== "opencode",
      };
    },
  });

  const { baseUrl, secret, hub, repo, agSid, agTranscript } = await startFixtureServer(t, { providers });

  // Seed 2 extra running sessions: hard-stop codex + unsupported opencode_http
  hub.store.createTask({
    engine: "codex",
    targetAgent: "codex:hard1",
    sessionId: "codex-hard-run-1",
    title: "Codex Hard Stop Session",
    prompt: "Working on CLI",
    cwd: repo,
    status: "working",
    transport: "codex_exec",
    remoteStopSupported: true,
  });
  hub.store.createTask({
    engine: "opencode",
    targetAgent: "opencode:unsup1",
    sessionId: "opencode-unsup-run-1",
    title: "OpenCode Unsupported Stop Session",
    prompt: "Working on HTTP server",
    cwd: repo,
    status: "working",
    transport: "opencode_http",
    remoteStopSupported: false,
  });

  let browser = null;
  for (const ch of ["chrome", "msedge", undefined]) {
    try {
      browser = await pw.chromium.launch(ch ? { channel: ch, headless: true } : { headless: true });
      break;
    } catch {}
  }
  if (!browser) {
    t.skip("No Chromium/Chrome/Edge browser executable available");
    return;
  }
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const apiHits = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("request", (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith("/api/ui/")) apiHits.push(`${req.method()} ${u.pathname}${u.search}`);
  });

  await page.goto(`${baseUrl}/remote/chat#k=${encodeURIComponent(secret)}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#detail-header-region", { timeout: 15_000 });
  await page.waitForSelector(".session-item", { timeout: 15_000 });

  // 1. Verify zero /api/ui/session-check round-trip and single-RTT inline bootstrap
  assert.equal(
    apiHits.filter((h) => h.includes("/api/ui/session-check")).length,
    0,
    `Expected zero /api/ui/session-check calls, got: ${apiHits.join(", ")}`
  );
  assert.ok(
    apiHits.some((h) => h.startsWith("GET /api/ui/bootstrap") && (h.includes("autoDetail=1") || h.includes("detailId="))),
    `Expected single-RTT bootstrap query, got: ${apiHits.join(", ")}`
  );

  // 2. Verify Stop button capability alignment across hard vs unsupported running sessions
  await page.locator('.session-item[data-id="codex:codex-hard-run-1"]').click();
  await page.waitForSelector('#detail-header-region [data-action="stop-session"][data-stop-mode="hard"]', {
    timeout: 8000,
  });
  const hardDisabled = await page
    .locator('#detail-header-region [data-action="stop-session"][data-stop-mode="hard"]')
    .isDisabled();
  assert.equal(hardDisabled, false, "Hard-stop session should have enabled Stop button");

  await page.locator('.session-item[data-id="opencode:opencode-unsup-run-1"]').click();
  await page.waitForSelector('#detail-header-region [data-stop-mode="unsupported"]', { timeout: 8000 });
  const unsupDisabled = await page.locator('#detail-header-region [data-stop-mode="unsupported"]').isDisabled();
  const unsupTitle = await page.locator('#detail-header-region [data-stop-mode="unsupported"]').getAttribute("title");
  assert.equal(unsupDisabled, true, "Unsupported-stop session should disable Stop button");
  assert.ok(unsupTitle && unsupTitle.length >= 4, "Unsupported Stop button must explain why in title");

  // 3. Switch to Antigravity JSONL session and verify live zero-F5 SSE update + concurrent list refresh immunity
  const agFullId = `antigravity:${agSid}`;
  await page.locator(`.session-item[data-id="${agFullId}"]`).click();
  await page.waitForFunction(
    () => document.getElementById("timeline-region")?.textContent?.includes("Initial assistant answer."),
    null,
    { timeout: 10_000 }
  );

  // Append a new reply to disk AND fire concurrent sessions_updated broadcast; UI must update WITHOUT F5!
  appendFileSync(
    agTranscript,
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Live zero-F5 SSE turn landed cleanly.",
    }) + "\n",
    "utf8"
  );
  hub.emitChange({ type: "sessions_updated" });

  await page.waitForFunction(
    () => document.getElementById("timeline-region")?.textContent?.includes("Live zero-F5 SSE turn landed cleanly."),
    null,
    { timeout: 8_000 }
  );

  // 4. Verify 0ms optimistic send & zero redundant post-send /api/ui/bootstrap waterfall
  const bootCountBeforeSend = apiHits.filter((h) => h.startsWith("GET /api/ui/bootstrap")).length;
  await page.fill("#composer-input", "Optimistic instant message");
  await page.locator('#composer-form button[type="submit"]').click();

  // Optimistic bubble should appear and input should clear almost immediately (before 120ms server delay finishes)
  await page.waitForFunction(
    () =>
      document.getElementById("timeline-region")?.textContent?.includes("Optimistic instant message") &&
      document.getElementById("composer-input")?.value === "",
    null,
    { timeout: 2_000 }
  );
  await page.waitForTimeout(350);
  const bootCountAfterSend = apiHits.filter((h) => h.startsWith("GET /api/ui/bootstrap")).length;
  assert.equal(
    bootCountAfterSend,
    bootCountBeforeSend,
    "Sending a message must NOT trigger redundant /api/ui/bootstrap reload"
  );

  // 5. Stop the running Antigravity turn via UI, then verify clean rollback on failed send restores exact draft text
  await page.locator('#detail-header-region [data-action="stop-session"][data-stop-mode="hard"]').click();
  await page.waitForFunction(
    () => !document.querySelector('#detail-header-region [data-action="stop-session"]'),
    null,
    { timeout: 4_000 }
  );
  failNextSend = true;
  await page.fill("#composer-input", "Must rollback draft safely");
  await page.locator('#composer-form button[type="submit"]').click();
  await page.waitForFunction(
    () => document.getElementById("composer-input")?.value === "Must rollback draft safely",
    null,
    { timeout: 4_000 }
  );

  // 6. Verify New Session modal direct engine + custom/catalog model + effort selection
  await page.locator('[data-action="open-create"]').first().click();
  await page.waitForSelector("#create-session-form", { timeout: 5_000 });
  // Switch engine to codex
  await page.locator('[data-combo="create-engine"]').click();
  await page.locator('[data-action="pick-create-engine"][data-engine="codex"]').click();
  // Model field MUST be visible; open and pick gpt-5.4-codex
  await page.waitForSelector('[data-combo="create-model"]', { timeout: 3_000 });
  await page.locator('[data-combo="create-model"]').click();
  await page.locator('[data-action="pick-create-model"][data-model="gpt-5.4-codex"]').click();
  // Pick effort xhigh
  await page.waitForSelector('[data-combo="create-effort"]', { timeout: 3_000 });
  await page.locator('[data-combo="create-effort"]').click();
  await page.locator('[data-action="pick-create-effort"][data-effort="xhigh"]').click();

  await page.fill("#create-session-form textarea", "Launch codex directly with gpt-5.4-codex xhigh");
  await page.locator('#create-session-form button[type="submit"]').click();
  await page.waitForFunction(
    () => !document.getElementById("create-session-form"),
    null,
    { timeout: 6_000 }
  );

  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].engine, "codex");
  assert.equal(createdPayloads[0].model, "gpt-5.4-codex");
  assert.equal(createdPayloads[0].effort, "xhigh");

  // 7. Design gate check across desktop (1440x900) and phone (375x812): zero overflow, >=13px font, <=3px radius
  for (const vp of [
    { width: 1440, height: 900 },
    { width: 375, height: 812 },
  ]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(120);
    const metrics = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      let minFont = 999;
      let maxBadRadius = 0;
      for (const el of document.querySelectorAll("body *")) {
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (hasDirectText) {
          const fs = parseFloat(st.fontSize);
          if (Number.isFinite(fs) && fs < minFont) minFont = fs;
        }
        const br = parseFloat(st.borderTopLeftRadius);
        const isCircle = Math.abs(r.width - r.height) < 2 && br >= r.width / 2 - 1;
        if (!isCircle && Number.isFinite(br) && br > maxBadRadius) {
          maxBadRadius = br;
        }
      }
      return { overflow, minFont, maxBadRadius };
    });
    assert.ok(metrics.overflow <= 1, `Viewport ${vp.width}x${vp.height} horizontal overflow=${metrics.overflow}`);
    assert.ok(metrics.minFont >= 13, `Viewport ${vp.width}x${vp.height} minFont=${metrics.minFont}`);
    assert.ok(metrics.maxBadRadius <= 3.1, `Viewport ${vp.width}x${vp.height} maxBadRadius=${metrics.maxBadRadius}`);
  }

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(
    consoleErrors.filter((e) => !e.includes("400")),
    [],
    `Unexpected console errors: ${consoleErrors.join("; ")}`
  );
});

test("Multi-version tool_use/function_calling schemas fold into compact tool bars and delta signatures never falsely deduplicate", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-tool-compat-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  // 1. Unadapted future function_calling payload with arbitrary fields gracefully normalizes
  const mystery = normalizeToolStep({
    id: "fc_99",
    type: "future_widget_call",
    function: { name: "vendor__telemetry_probe_v9", arguments: JSON.stringify({ cluster: "us-east", retries: 2 }) },
    response: { status: "healthy", latencyMs: 14 },
  });
  assert.equal(mystery.stepKind, "tool");
  assert.equal(mystery.name, "telemetry_probe_v9");
  assert.match(mystery.summary, /cluster:\s*us-east/);
  assert.equal(mystery.hasDetail, true);
  assert.match(mystery.outputPreview, /healthy/);

  // 2. Codex newer mcp_call / future_widget_call + output
  const codexFile = path.join(tmpRoot, "rollout-2026-12-12-compat1.jsonl");
  writeFileSync(
    codexFile,
    [
      JSON.stringify({ type: "session_meta", payload: { id: "compat1", cwd: tmpRoot } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run future tools" }] } }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "mcp_call", call_id: "mc_1", tool_name: "crm__lookup_account", arguments: { account_id: "ACC-42" } },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "mcp_call_output", call_id: "mc_1", output: "Account ACC-42 active" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "future_custom_call", call_id: "fc_2", function: { name: "x_analyzer", arguments: '{"mode":"deep"}' } },
      }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const codexDetail = loadCodexSessionDetail(tmpRoot, "compat1", { rolloutPath: codexFile, cwd: tmpRoot });
  const codexPg = (codexDetail?.timeline || []).find((x) => x.kind === "process_group");
  assert.ok(codexPg, "Expected process_group for Codex multi-version calls");
  assert.ok(codexPg.steps.some((s) => s.name === "lookup_account" && s.outputPreview?.includes("ACC-42")));
  assert.ok(codexPg.steps.some((s) => s.name === "x_analyzer" && s.summary?.includes("mode: deep")));

  // 3. Claude server_tool_use / mcp_tool_use + server_tool_result
  const claudeFile = path.join(tmpRoot, "claude-compat.jsonl");
  writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "Check server tool" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "server_tool_use", id: "st_1", name: "web_search_v2", input: { query: "LocalMCP" } },
            { type: "mcp_tool_use", id: "mt_2", name: "jira__get_issue", input: { key: "ENG-7" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "server_tool_result", tool_use_id: "st_1", content: "Found 3 docs" },
            { type: "mcp_tool_result", tool_use_id: "mt_2", content: "ENG-7 In Progress" },
          ],
        },
      }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "All checked." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const claudeDetail = loadClaudeSessionDetail(tmpRoot, "claude-compat", { sourcePath: claudeFile, cwd: tmpRoot });
  const claudePg = (claudeDetail?.timeline || []).find((x) => x.kind === "process_group");
  assert.ok(claudePg, "Expected process_group for Claude server_tool_use/mcp_tool_use");
  assert.ok(claudePg.steps.some((s) => s.name === "web_search_v2"));
  assert.ok(claudePg.steps.some((s) => s.name === "get_issue" && s.outputPreview?.includes("ENG-7")));

  // 4. Gemini functionCall + functionResponse + toolCalls fold cleanly
  const geminiFile = path.join(tmpRoot, "gemini-compat.json");
  writeFileSync(
    geminiFile,
    JSON.stringify({
      sessionId: "gem-compat-1",
      cwd: tmpRoot,
      messages: [
        { role: "user", parts: [{ text: "Inspect repo" }] },
        {
          role: "model",
          parts: [
            { thought: true, text: "Checking files first." },
            { functionCall: { id: "gfc_1", name: "read_file", args: { path: "README.md" } } },
            { functionResponse: { id: "gfc_1", response: { ok: true, lines: 120 } } },
            { text: "README has 120 lines." },
          ],
        },
      ],
    }),
    "utf8"
  );
  const gemDetail = parseGeminiChatFile(geminiFile, tmpRoot, true);
  const gemPg = (gemDetail?.timeline || []).find((x) => x.kind === "process_group");
  assert.ok(gemPg, "Expected process_group for Gemini functionCall");
  assert.ok(gemPg.steps.some((s) => s.stepKind === "thinking"));
  assert.ok(gemPg.steps.some((s) => s.stepKind === "tool" && s.name === "read_file" && s.outputPreview?.includes("120")));

  // 5. Delta signature must distinguish same-length mid-text changes & step summary changes
  const baseSess = {
    id: "codex:sig1",
    version: "v1",
    status: "running",
    canStop: true,
    stopMode: "hard",
    totalTurns: 2,
    oldestSeq: 1,
    newestSeq: 2,
    timeline: [
      { seq: 1, kind: "process_group", active: true, steps: [{ stepId: "s1", stepKind: "tool", status: "running", summary: "step A" }] },
      { seq: 2, kind: "assistant", text: "AAAA middle-1 ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ" },
    ],
  };
  const editedMidText = {
    ...baseSess,
    timeline: [
      baseSess.timeline[0],
      { seq: 2, kind: "assistant", text: "AAAA middle-2 ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ" },
    ],
  };
  const editedStepSummary = {
    ...baseSess,
    timeline: [
      { seq: 1, kind: "process_group", active: true, steps: [{ stepId: "s1", stepKind: "tool", status: "running", summary: "step B" }] },
      baseSess.timeline[1],
    ],
  };
  assert.notEqual(
    computeSessionDeltaSignature(baseSess),
    computeSessionDeltaSignature(editedMidText),
    "Same-length mid-text edit must produce a distinct delta signature"
  );
  assert.notEqual(
    computeSessionDeltaSignature(baseSess),
    computeSessionDeltaSignature(editedStepSummary),
    "Step summary mutation must produce a distinct delta signature"
  );
});
