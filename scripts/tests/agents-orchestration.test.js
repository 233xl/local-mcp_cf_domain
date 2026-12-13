import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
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
import { createAgentHub } from "../../src/agents/hub.js";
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
} from "../../src/agents/providers.js";
import { pushViaCua } from "../../src/agents/cua-push.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, execFileAsync, temporary } from "./backend-test-helpers.mjs";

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
  const { autoSyncMesh, buildMeshSkillFiles, MESH_MANAGED_MARKER } = await import("../../src/core/mesh.js");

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
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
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
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
  const { resolveExecutableWithOrigin } = await import("../../src/agents/availability.js");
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

test("Codex custom provider credentials make the CLI ready without executing auth commands", async t => {
  const { inspectCodexAuth } = await import("../../src/agents/availability.js");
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
  const { inspectCodexAuth } = await import("../../src/agents/availability.js");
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
  } = await import("../../src/agents/availability.js");
  const { getUiCopy } = await import("../../src/ui/copy.js");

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
  const { buildMeshSkillFiles } = await import("../../src/core/mesh.js");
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

test("universal localmcp-mesh connector supports tools/schema/call/status, caller detection, and permission-aware SKILL.md auto-refresh", async (t) => {
  const home = await temporary(t);
  const workDir = path.join(home, "workspace");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "alpha-connector-probe.txt"), "hello-connector", "utf8");

  const { autoSyncMesh, buildMeshSkillFiles } = await import("../../src/core/mesh.js");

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
    const { uninstallMesh } = await import("../../src/core/mesh.js");
    uninstallMesh("", home);
    await assert.rejects(readFile(openAiYamlPath, "utf8"));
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
  } = await import("../../src/agents/projects.js");
  const {
    scanAntigravitySessions,
    scanWorkBuddySessions,
    scanGeminiSessions,
  } = await import("../../src/ui/sessions.js");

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
  } = await import("../../src/agents/providers.js");
  const { toAntigravityWorkspaceUri, findMatchingDshWorkspaceId } = await import("../../src/agents/projects.js");
  const { matchDesktopWindow, pushViaCua } = await import("../../src/agents/cua-push.js");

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
  const { autoSyncMesh } = await import("../../src/core/mesh.js");
  const { AgentHub } = await import("../../src/agents/hub.js");
  const { createSessionController } = await import("../../src/ui/sessions.js");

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
  const { createOrRegisterAgentProject, discoverAgentProjects, resolveDefaultCreateParent } = await import("../../src/agents/projects.js");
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
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { autoSyncMesh } = await import("../../src/core/mesh.js");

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

test("Antigravity CreateConversation binds v2 projectId, populates planModel fallback, and blocks bare model-less SendUserCascadeMessage", async (t) => {
  const { createAntigravityAdapter, readAntigravityDefaultPlanModel } = await import("../../src/agents/providers.js");
  const {
    discoverAgentProjects,
    readAntigravityConfigProjects,
    resolveAntigravityProjectId,
    toAntigravityWorkspaceUri,
  } = await import("../../src/agents/projects.js");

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

  const { createSessionController } = await import("../../src/ui/sessions.js");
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
      const child = (await import("../../src/agents/providers/cli-runner.js")).spawnAsyncCli({
        bin: process.execPath,
        args: [fakeCliScript, "--prompt", opts.prompt],
        cwd: opts.cwd,
        taskId: opts.taskId,
        store: opts.store,
        parseLine: (await import("../../src/agents/providers/claude.js")).parseClaudeLine,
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
  let agWaitingPoll = null;
  for (let i = 0; i < 20; i += 1) {
    agWaitingPoll = await hub.getOrUpdateResult({ task_id: agTask3.task.taskId, from_agent: "coordinator" });
    if (agWaitingPoll.task.status === "input_required") break;
    await new Promise((res) => setTimeout(res, 25));
  }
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
  let dshPoll = null;
  for (let i = 0; i < 20; i += 1) {
    dshPoll = await hub.getOrUpdateResult({ task_id: dshT1.task.taskId, from_agent: "coordinator" });
    if (dshPoll.task.status === "input_required") break;
    await new Promise((res) => setTimeout(res, 25));
  }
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
