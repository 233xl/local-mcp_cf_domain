import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
import { temporary } from "./backend-test-helpers.mjs";

test("Host-embedded agent discovery without global CLI detects MiniMax Design and generic cross-platform hosts cleanly", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { resolveExecutableWithOrigin } = await import("../../src/agents/availability.js");
  const { detectAcpAgent } = await import("../../src/agents/acp-registry.js");
  const { findHostBundledExecutables } = await import("../../src/agents/embedded-runtimes.js");
  const { scanOpenCodeSessions, loadOpenCodeSessionDetail, findOpenCodeSessionContext } = await import("../../src/ui/sessions/opencode.js");
  const { discoverAgentProjects } = await import("../../src/agents/projects.js");
  const { getEngineModelCatalogSync } = await import("../../src/agents/model-catalog.js");
  const { collectOpenCodeQuota } = await import("../../src/ui/engine-quota.js");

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
  const { scanOpenCodeSessions } = await import("../../src/ui/sessions/opencode.js");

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


async function seedOpenCodeSqliteDb(dbPath, rows = []) {
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project (id TEXT PRIMARY KEY, worktree TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE IF NOT EXISTS session (
        id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, path TEXT, title TEXT,
        model TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
        tokens_cache_read INTEGER, tokens_cache_write INTEGER,
        time_created INTEGER, time_updated INTEGER, time_archived INTEGER
      );
      CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    const insProj = db.prepare("INSERT OR REPLACE INTO project VALUES (?, ?, ?, ?)");
    const insSess = db.prepare("INSERT OR REPLACE INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)");
    for (const r of rows) {
      insProj.run(r.projectId || `proj-${r.id}`, r.cwd, r.updatedAt - 1000, r.updatedAt);
      insSess.run(
        r.id,
        r.projectId || `proj-${r.id}`,
        r.cwd,
        r.cwd,
        r.title,
        r.model || JSON.stringify({ id: "glm-5.3-flash", providerID: "minimax-cn" }),
        r.tokensInput ?? 100,
        r.tokensOutput ?? 50,
        0,
        r.tokensCacheRead ?? 0,
        0,
        r.updatedAt - 500,
        r.updatedAt
      );
    }
  } finally {
    db.close();
  }
}

test("Host-embedded discovery & env forwarding work on current OS without global CLI and across simulated win32/darwin/linux", async (t) => {
  const {
    buildOpenCodeLocationEnv,
    discoverOpenCodeLocations,
    findHostBundledExecutables,
    summarizeHostEmbeddedRuntimes,
  } = await import("../../src/agents/embedded-runtimes.js");
  const { resolveExecutableWithOrigin } = await import("../../src/agents/availability.js");
  const { detectAcpAgent } = await import("../../src/agents/acp-registry.js");
  const { discoverAgentProjects } = await import("../../src/agents/projects.js");
  const { getEngineModelCatalogSync } = await import("../../src/agents/model-catalog.js");
  const { collectOpenCodeQuota } = await import("../../src/ui/engine-quota.js");

  const dir = await realpath(await temporary(t));
  const plat = os.platform();
  const home = path.join(dir, "native-home");
  const localAppData = path.join(dir, "native-local");
  const appData = path.join(dir, "native-roaming");
  const workspace = path.join(dir, "native-host-proj");
  await mkdir(home, { recursive: true });
  await mkdir(path.join(workspace, ".git"), { recursive: true });

  const nativeBin =
    plat === "win32"
      ? path.join(localAppData, "Programs", "MiniMax Design", "current", "resources", "opencode", "opencode.exe")
      : plat === "darwin"
        ? path.join(home, "Applications", "MiniMax Design.app", "Contents", "Resources", "opencode", "opencode")
        : path.join(home, ".local", "opt", "MiniMax Design", "resources", "opencode", "opencode");
  await mkdir(path.dirname(nativeBin), { recursive: true });
  await writeFile(nativeBin, plat === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
  if (plat !== "win32") await chmod(nativeBin, 0o755);

  const nativeUserData =
    plat === "win32"
      ? path.join(appData, "@hilo", "desktop")
      : plat === "darwin"
        ? path.join(home, "Library", "Application Support", "@hilo", "desktop")
        : path.join(home, ".config", "@hilo", "desktop");
  const aiRoot = path.join(nativeUserData, "ai-runtime");
  const dataHome = path.join(aiRoot, "data-home");
  const configHome = path.join(aiRoot, "config-home");
  const cacheHome = path.join(aiRoot, "cache-home");
  const stateHome = path.join(aiRoot, "state-home");
  const runtimeHome = path.join(aiRoot, "home");
  await mkdir(path.join(configHome, "opencode"), { recursive: true });
  await mkdir(cacheHome, { recursive: true });
  await mkdir(stateHome, { recursive: true });
  await mkdir(runtimeHome, { recursive: true });
  await writeFile(path.join(nativeUserData, "hub-config.json"), JSON.stringify({ tokens: { access: "tok-active" } }), "utf8");

  const now = Date.now();
  await seedOpenCodeSqliteDb(path.join(dataHome, "opencode", "opencode.db"), [
    { id: "ses_native_host_1", cwd: workspace, title: "Native OS Host Session", updatedAt: now },
  ]);

  const nativeEnv = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    ProgramFiles: path.join(dir, "empty-pf"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    PATH: "",
    Path: "",
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
    LOCALMCP_DISABLE_SYSTEM_NPM_PROBE: "1",
  };

  const resolved = resolveExecutableWithOrigin(["opencode"], [], { env: nativeEnv, home, platform: plat });
  assert.equal(resolved.path, nativeBin);
  assert.equal(resolved.onPath, false);
  assert.equal(resolved.source, "host_bundled");
  assert.equal(resolved.hostId, "minimax-design");
  assert.equal(resolved.hostLabel, "MiniMax Design");

  const acpInfo = detectAcpAgent("opencode", { env: nativeEnv, home, platform: plat });
  assert.equal(acpInfo.acpSupported, true);
  assert.equal(acpInfo.acpBin, nativeBin);
  assert.equal(acpInfo.bundledInHost, true);
  assert.equal(acpInfo.env?.XDG_DATA_HOME, dataHome);
  assert.equal(acpInfo.env?.XDG_CONFIG_HOME, configHome);

  const spawned = [];
  const adapter = createOpenCodeAdapter({
    homeDir: home,
    env: nativeEnv,
    manageServer: false,
    spawnCli: (opts) => {
      spawned.push(opts);
      return { pid: 9501 };
    },
  });
  const probe = adapter.probe();
  assert.equal(probe.installed, true);
  assert.equal(probe.available, true);
  assert.equal(probe.executable, nativeBin);
  assert.equal(probe.hostId, "minimax-design");
  assert.equal(probe.hostLabel, "MiniMax Design");

  await adapter.dispatch({ prompt: "native host run", cwd: workspace });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].bin, nativeBin);
  assert.equal(spawned[0].env?.XDG_DATA_HOME, dataHome);
  assert.equal(spawned[0].env?.XDG_CONFIG_HOME, configHome);
  assert.equal(spawned[0].env?.XDG_CACHE_HOME, cacheHome);
  assert.equal(spawned[0].env?.XDG_STATE_HOME, stateHome);
  assert.equal(spawned[0].env?.OPENCODE_TEST_HOME, runtimeHome);

  const projects = discoverAgentProjects({ homeDir: home, env: nativeEnv, allowedRoots: [dir] });
  assert.ok(projects.some((p) => p.engines.includes("opencode")));

  const catalog = getEngineModelCatalogSync({ homeDir: home, env: nativeEnv });
  assert.ok(catalog.opencode.models.some((m) => m.id === "minimax-cn/glm-5.3-flash"));

  const quota = await collectOpenCodeQuota({ homeDir: home, env: nativeEnv });
  assert.equal(quota.officialAuth?.loggedIn, true);
  assert.equal(quota.localUsage.sessionCount, 1);
  assert.deepEqual(quota.embeddedHosts, ["MiniMax Design"]);

  // Cross-platform simulated checks (run on every OS CI runner)
  for (const sim of [
    {
      platform: "win32",
      home: path.join(dir, "sim-win-home"),
      binPath: path.join(dir, "sim-win-pf", "MiniMax Design", "resources", "opencode", "opencode.exe"),
      userDataDir: path.join(dir, "sim-win-app", "@hilo", "desktop"),
      extraEnv: {
        ProgramFiles: path.join(dir, "sim-win-pf"),
        LOCALAPPDATA: path.join(dir, "sim-win-local"),
        APPDATA: path.join(dir, "sim-win-app"),
      },
    },
    {
      platform: "darwin",
      home: path.join(dir, "sim-mac-home"),
      binPath: path.join(dir, "sim-mac-home", "Applications", "MiniMax Design.app", "Contents", "Resources", "bin", "opencode"),
      userDataDir: path.join(dir, "sim-mac-home", "Library", "Application Support", "@hilo", "desktop"),
      extraEnv: {},
    },
    {
      platform: "linux",
      home: path.join(dir, "sim-lnx-home"),
      binPath: path.join(dir, "sim-lnx-home", ".local", "opt", "MiniMax Design", "resources", "opencode", "opencode"),
      userDataDir: path.join(dir, "sim-lnx-home", ".config", "@hilo", "desktop"),
      extraEnv: { XDG_CONFIG_HOME: path.join(dir, "sim-lnx-home", ".config") },
    },
  ]) {
    await mkdir(sim.home, { recursive: true });
    await mkdir(path.dirname(sim.binPath), { recursive: true });
    await writeFile(sim.binPath, "bin", "utf8");
    const simDataHome = path.join(sim.userDataDir, "ai-runtime", "data-home");
    await mkdir(path.join(simDataHome, "opencode"), { recursive: true });
    await writeFile(path.join(simDataHome, "opencode", "opencode.db"), "stub", "utf8");
    const simEnv = { HOME: sim.home, USERPROFILE: sim.home, ...sim.extraEnv };

    const hits = findHostBundledExecutables(["opencode"], { platform: sim.platform, home: sim.home, env: simEnv });
    assert.ok(hits.some((h) => h.path === sim.binPath && h.hostId === "minimax-design"), `Missing hit for ${sim.platform}`);

    const locs = discoverOpenCodeLocations({ platform: sim.platform, home: sim.home, env: simEnv });
    const hostLoc = locs.find((l) => l.hostId === "minimax-design");
    assert.ok(hostLoc, `Missing OpenCode host location for ${sim.platform}`);
    assert.equal(hostLoc.bundledBin, sim.binPath);
    assert.equal(buildOpenCodeLocationEnv(hostLoc, simEnv).XDG_DATA_HOME, simDataHome);

    const summary = summarizeHostEmbeddedRuntimes({ engine: "opencode", platform: sim.platform, home: sim.home, env: simEnv });
    assert.ok(summary.some((s) => s.hostId === "minimax-design" && s.executable === sim.binPath));

    const disabledHits = findHostBundledExecutables(["opencode"], {
      platform: sim.platform,
      home: sim.home,
      env: { ...simEnv, LOCAL_MCP_DISABLE_HOST_DISCOVERY: "1" },
    });
    assert.equal(disabledHits.length, 0);
  }
});

test("Multi-DataDir OpenCode aggregation deduplicates overlapping paths/sessions and isolates resume env across 3+ sources", async (t) => {
  const { discoverOpenCodeLocations } = await import("../../src/agents/embedded-runtimes.js");
  const { scanOpenCodeSessions, scanOpenCodeSessionIds, findOpenCodeSessionContext } = await import("../../src/ui/sessions/opencode.js");

  const dir = await realpath(await temporary(t));
  const plat = os.platform();
  const home = path.join(dir, "home");
  const localAppData = path.join(dir, "LocalAppData");
  const appData = path.join(dir, "RoamingAppData");
  const customXdgData = path.join(dir, "custom-xdg-data");
  const defaultConfigHome = path.join(home, ".config");
  const customXdgConfig = path.join(dir, "custom-xdg-config");
  const customXdgCache = path.join(dir, "custom-xdg-cache");
  const envConfigHome = plat === "linux" ? defaultConfigHome : customXdgConfig;
  const globalBinDir = path.join(dir, "global-bin");
  await mkdir(globalBinDir, { recursive: true });
  await mkdir(path.join(envConfigHome, "opencode"), { recursive: true });
  await mkdir(customXdgCache, { recursive: true });

  const globalBin = path.join(globalBinDir, plat === "win32" ? "opencode.cmd" : "opencode");
  await writeFile(globalBin, plat === "win32" ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
  if (plat !== "win32") await chmod(globalBin, 0o755);

  const defaultDataHome = path.join(home, ".local", "share");
  const now = Date.now();
  await seedOpenCodeSqliteDb(path.join(defaultDataHome, "opencode", "opencode.db"), [
    { id: "ses_shared_dedup", cwd: path.join(dir, "ws-default"), title: "Older Shared Session", updatedAt: now - 5000 },
    { id: "ses_default_only", cwd: path.join(dir, "ws-default"), title: "Default Only", updatedAt: now - 4000 },
  ]);
  await seedOpenCodeSqliteDb(path.join(customXdgData, "opencode", "opencode.db"), [
    { id: "ses_xdg_only", cwd: path.join(dir, "ws-xdg"), title: "Custom XDG Only", updatedAt: now - 3000 },
  ]);

  // MiniMax Design host runtime + generic sibling host app
  const mmBin =
    plat === "win32"
      ? path.join(localAppData, "Programs", "MiniMax Design", "current", "resources", "opencode", "opencode.exe")
      : plat === "darwin"
        ? path.join(home, "Applications", "MiniMax Design.app", "Contents", "Resources", "opencode", "opencode")
        : path.join(home, ".local", "opt", "MiniMax Design", "resources", "opencode", "opencode");
  await mkdir(path.dirname(mmBin), { recursive: true });
  await writeFile(mmBin, "bin", "utf8");
  if (plat !== "win32") await chmod(mmBin, 0o755);

  const mmUserData =
    plat === "win32"
      ? path.join(appData, "@hilo", "desktop")
      : plat === "darwin"
        ? path.join(home, "Library", "Application Support", "@hilo", "desktop")
        : path.join(home, ".config", "@hilo", "desktop");
  const mmDataHome = path.join(mmUserData, "ai-runtime", "data-home");
  const mmConfigHome = path.join(mmUserData, "ai-runtime", "config-home");
  await mkdir(path.join(mmConfigHome, "opencode"), { recursive: true });
  await seedOpenCodeSqliteDb(path.join(mmDataHome, "opencode", "opencode.db"), [
    { id: "ses_shared_dedup", cwd: path.join(dir, "ws-mm"), title: "Newer Host Shared Session", updatedAt: now - 1000 },
    { id: "ses_mm_only", cwd: path.join(dir, "ws-mm"), title: "MiniMax Host Only", updatedAt: now - 2000 },
  ]);

  const siblingBin =
    plat === "win32"
      ? path.join(localAppData, "Programs", "StudioHost", "resources", "sidecar", "opencode.exe")
      : plat === "darwin"
        ? path.join(home, "Applications", "StudioHost.app", "Contents", "Resources", "sidecar", "opencode")
        : path.join(home, ".local", "opt", "StudioHost", "resources", "sidecar", "opencode");
  await mkdir(path.dirname(siblingBin), { recursive: true });
  await writeFile(siblingBin, "bin", "utf8");
  if (plat !== "win32") await chmod(siblingBin, 0o755);

  const siblingUserData =
    plat === "win32"
      ? path.join(appData, "StudioHost")
      : plat === "darwin"
        ? path.join(home, "Library", "Application Support", "StudioHost")
        : path.join(home, ".config", "StudioHost");
  const siblingDataHome = path.join(siblingUserData, "ai-runtime", "data-home");
  await seedOpenCodeSqliteDb(path.join(siblingDataHome, "opencode", "opencode.db"), [
    { id: "ses_sibling_only", cwd: path.join(dir, "ws-sibling"), title: "Sibling Host Only", updatedAt: now - 500 },
  ]);

  // 1. Overlapping XDG_DATA_HOME === defaultDataHome must deduplicate into 1 location without duplicates
  const overlapEnv = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    ProgramFiles: path.join(dir, "empty-pf"),
    XDG_DATA_HOME: defaultDataHome,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    PATH: globalBinDir,
    Path: globalBinDir,
    LOCALMCP_DISABLE_EVERYTHING_PROBE: "1",
    LOCALMCP_DISABLE_SYSTEM_NPM_PROBE: "1",
  };
  const overlapLocs = discoverOpenCodeLocations({ home, env: overlapEnv });
  const defaultMatches = overlapLocs.filter((l) => path.resolve(l.opencodeDataDir) === path.resolve(path.join(defaultDataHome, "opencode")));
  assert.equal(defaultMatches.length, 1, "Overlapping XDG_DATA_HOME and default path must deduplicate");

  // 2. Distinct XDG_DATA_HOME + default + @hilo + StudioHost yields all 4 locations and 5 deduplicated sessions
  const multiEnv = {
    ...overlapEnv,
    XDG_DATA_HOME: customXdgData,
    XDG_CONFIG_HOME: envConfigHome,
    XDG_CACHE_HOME: customXdgCache,
  };
  const multiLocs = discoverOpenCodeLocations({ home, env: multiEnv });
  assert.ok(multiLocs.some((l) => l.kind === "env" && l.dataHome === customXdgData));
  assert.ok(multiLocs.some((l) => l.kind === "default" && l.dataHome === defaultDataHome));
  assert.ok(multiLocs.some((l) => l.hostId === "minimax-design" && l.bundledBin === mmBin));
  assert.ok(multiLocs.some((l) => l.hostId === "studiohost" && l.bundledBin === siblingBin));

  const sessions = scanOpenCodeSessions(home, "", { env: multiEnv });
  assert.equal(sessions.length, 5);
  const dedupedShared = sessions.find((s) => s.id === "opencode:ses_shared_dedup");
  assert.equal(dedupedShared?.title, "Newer Host Shared Session");
  assert.equal(dedupedShared?.hostLabel, "MiniMax Design");

  const idsOnly = scanOpenCodeSessionIds(home, 50, { env: multiEnv });
  assert.equal(idsOnly.length, 5);
  assert.equal(new Set(idsOnly.map((i) => i.sessionId)).size, 5);

  // 3. Per-session resume env isolation across custom XDG, MiniMax Design, StudioHost, and default CLI
  const spawned = [];
  const adapter = createOpenCodeAdapter({
    homeDir: home,
    env: multiEnv,
    manageServer: false,
    spawnCli: (opts) => {
      spawned.push(opts);
      return { pid: 9600 + spawned.length };
    },
  });

  await adapter.pushMessage({ targetId: "ses_mm_only", message: "ping mm", cwd: path.join(dir, "ws-mm") });
  await adapter.pushMessage({ targetId: "ses_sibling_only", message: "ping sibling", cwd: path.join(dir, "ws-sibling") });
  await adapter.pushMessage({ targetId: "ses_xdg_only", message: "ping xdg", cwd: path.join(dir, "ws-xdg") });
  await adapter.pushMessage({ targetId: "ses_default_only", message: "ping default", cwd: path.join(dir, "ws-default") });

  assert.equal(spawned.length, 4);
  assert.equal(spawned[0].bin, mmBin);
  assert.equal(spawned[0].env?.XDG_DATA_HOME, mmDataHome);
  assert.equal(spawned[0].env?.XDG_CONFIG_HOME, mmConfigHome);

  assert.equal(spawned[1].bin, siblingBin);
  assert.equal(spawned[1].env?.XDG_DATA_HOME, siblingDataHome);

  assert.equal(spawned[2].bin, globalBin);
  assert.equal(spawned[2].env?.XDG_DATA_HOME, customXdgData);
  assert.equal(spawned[2].env?.XDG_CONFIG_HOME, envConfigHome);
  assert.equal(spawned[2].env?.XDG_CACHE_HOME, customXdgCache);

  assert.equal(spawned[3].bin, globalBin);
  assert.equal(spawned[3].env?.XDG_DATA_HOME, defaultDataHome);

  const defaultCtx = findOpenCodeSessionContext(home, "ses_default_only", { env: multiEnv });
  assert.equal(defaultCtx?.env?.XDG_DATA_HOME, defaultDataHome);
});


