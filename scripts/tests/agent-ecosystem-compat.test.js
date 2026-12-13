import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { temporary } from "./backend-test-helpers.mjs";
import { createAgentHub, normalizeEngineName } from "../../src/agents/hub.js";
import { detectAcpAgent, resolveAcpAgentDefinition } from "../../src/agents/acp-registry.js";
import { matchDesktopWindow } from "../../src/agents/cua-push.js";
import { scanAgentEcosystem, extractShortcutTargets } from "../../src/agents/ecosystem-discovery.js";
import { createDefaultProviders } from "../../src/agents/providers.js";
import { getEngineModelCatalogSync } from "../../src/agents/model-catalog.js";
import { discoverAgentProjects } from "../../src/agents/projects.js";
import {
  inspectAccioAuth,
  inspectFactoryAuth,
  inspectHermesAuth,
  inspectOpenClawAuth,
} from "../../src/agents/availability.js";
import { discoverLocalSkills, invalidateDiscoveryCache } from "../../src/core/context-discovery.js";
import { autoSyncMesh, cleanupAllManagedSkillsEverywhere, cleanupOwnedMeshEverywhere } from "../../src/core/mesh.js";
import {
  scanAccioSessions,
  loadAccioSessionDetail,
} from "../../src/ui/sessions/accio.js";
import {
  scanFactorySessions,
  loadFactorySessionDetail,
} from "../../src/ui/sessions/factory.js";
import {
  scanHermesSessions,
  loadHermesSessionDetail,
} from "../../src/ui/sessions/hermes.js";
import {
  scanOpenClawSessions,
  loadOpenClawSessionDetail,
} from "../../src/ui/sessions/openclaw.js";
import {
  scanCoPawSessions,
  scanMoonClawSessions,
  loadMoonClawSessionDetail,
  scanQoderSessions,
  loadQoderSessionDetail,
  scanClawShellAndDesktopSessions,
} from "../../src/ui/sessions/ecosystem.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { createRuntimeConfig } from "../../src/core/config.js";

test("ecosystem-discovery scans MSIX Factory, Accio multi-account, shortcuts, uv tools, and heuristic Claw derivatives with isolation", async (t) => {
  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const localAppData = path.join(dir, "LocalAppData");
  const appData = path.join(dir, "Roaming");
  const workspace = path.join(dir, "proj-claw");
  await mkdir(path.join(workspace, ".git"), { recursive: true });

  // 1. Accio desktop + gateway hint + shortcut .lnk binary payload
  const accioExe = path.join(localAppData, "Programs", "Accio", "versions", "0.39.2", "Accio.exe");
  await mkdir(path.dirname(accioExe), { recursive: true });
  await writeFile(accioExe, "MZ-stub", "utf8");
  await writeFile(path.join(localAppData, "Programs", "Accio", "versions", "0.39.2", "gateway-worker.js"), "// gw\n", "utf8");
  const desktopDir = path.join(home, "Desktop");
  await mkdir(desktopDir, { recursive: true });
  const lnkFile = path.join(desktopDir, "Accio.lnk");
  const mockLnkTarget =
    process.platform === "win32"
      ? accioExe
      : "C:\\Users\\alice\\AppData\\Local\\Programs\\Accio\\versions\\0.39.2\\Accio.exe";
  await writeFile(lnkFile, Buffer.from(`LNK\0${mockLnkTarget}\0`, "utf16le"));
  assert.ok(extractShortcutTargets(lnkFile).some((p) => p.endsWith("Accio.exe")));

  // 2. Factory multi-version sorting -> prefers 0.201.0 over 0.198.1 (MSIX LocalCache on Windows, .app/app dir on POSIX)
  const facExeName = process.platform === "win32" ? "droid.exe" : "droid";
  const facOld =
    process.platform === "win32"
      ? path.join(localAppData, "Packages", "OpenAI.Codex_testpkg", "LocalCache", "Local", "Factory", "app-0.198.1", "resources", "bin", facExeName)
      : process.platform === "darwin"
        ? path.join(home, "Applications", "Factory.app", "Contents", "app-0.198.1", "resources", "bin", facExeName)
        : path.join(home, "Applications", "Factory", "app-0.198.1", "resources", "bin", facExeName);
  const facNew =
    process.platform === "win32"
      ? path.join(localAppData, "Packages", "OpenAI.Codex_testpkg", "LocalCache", "Local", "Factory", "app-0.201.0", "resources", "bin", facExeName)
      : process.platform === "darwin"
        ? path.join(home, "Applications", "Factory.app", "Contents", "app-0.201.0", "resources", "bin", facExeName)
        : path.join(home, "Applications", "Factory", "app-0.201.0", "resources", "bin", facExeName);
  const facDesk =
    process.platform === "win32"
      ? path.join(localAppData, "Packages", "OpenAI.Codex_testpkg", "LocalCache", "Local", "Factory", "app-0.201.0", "factory-desktop.exe")
      : path.join(path.dirname(path.dirname(path.dirname(facNew))), "factory-desktop");
  await mkdir(path.dirname(facOld), { recursive: true });
  await mkdir(path.dirname(facNew), { recursive: true });
  await writeFile(facOld, "old", "utf8");
  await writeFile(facNew, "new", "utf8");
  await writeFile(facDesk, "desk", "utf8");
  await mkdir(path.join(home, ".factory", "skills"), { recursive: true });

  // 3. Hermes uv tool + dotdir
  const uvFolder = process.platform === "win32"
    ? path.join(appData, "uv", "tools", "hermes-agent", "Scripts")
    : path.join(home, ".local", "share", "uv", "tools", "hermes-agent", "bin");
  const hermesBin = path.join(uvFolder, process.platform === "win32" ? "hermes.exe" : "hermes");
  await mkdir(uvFolder, { recursive: true });
  await writeFile(hermesBin, "stub", "utf8");
  await mkdir(path.join(home, ".hermes", "skills"), { recursive: true });

  // 4. OpenClaw / Moltbot & QClaw & Heuristic uncataloged Claw shell
  await mkdir(path.join(home, ".moltbot", "skills"), { recursive: true });
  await mkdir(path.join(home, ".qclaw", "skills"), { recursive: true });
  await mkdir(path.join(home, ".mybotclaw", "skills"), { recursive: true });
  await writeFile(path.join(home, ".mybotclaw", "openclaw.json"), JSON.stringify({ model: "glm-5" }), "utf8");

  const customEnv = {
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    PATH: "",
  };

  // On non-win32 platforms, inject MSIX / desktop equivalent via shortcutOverrides & Linux/Darwin dirs too
  const shortcutOverrides = process.platform === "win32" ? null : [
    { name: "Accio", targetPath: accioExe },
    { name: "Factory", targetPath: facNew },
  ];

  const eco = scanAgentEcosystem({
    platform: process.platform === "win32" ? "win32" : process.platform,
    home,
    env: customEnv,
    shortcutOverrides,
  });

  const accio = eco.byEngine.get("accio");
  assert.ok(accio?.installed);
  assert.ok(accio.embeddedKernels.includes("accio-gateway"));

  const fac = eco.byEngine.get("factory-droid");
  assert.ok(fac?.installed);
  assert.ok(fac.cliExecutable.includes("0.201.0") || fac.executables.some((p) => p.includes("0.201.0")));

  const hermes = eco.byEngine.get("hermes");
  assert.ok(hermes?.installed);
  assert.ok(hermes.cliExecutable.endsWith(path.basename(hermesBin)));

  const oc = eco.byEngine.get("openclaw");
  assert.ok(oc?.installed);

  const qclaw = eco.byEngine.get("qclaw");
  assert.ok(qclaw?.installed);
  assert.equal(qclaw.clawDerivative, true);

  const heuristicClaw = eco.byEngine.get("mybotclaw");
  assert.ok(heuristicClaw?.installed);
  assert.equal(heuristicClaw.heuristic, true);
  assert.ok(heuristicClaw.embeddedKernels.includes("openclaw"));

  // Check ACP detection for Hermes & Factory & OpenClaw aliases
  const detHermes = detectAcpAgent("hermes", { env: customEnv, home });
  assert.equal(detHermes.acpSupported, true);
  assert.match(detHermes.acpCommand, /hermes(?:\.exe)? acp$/i);

  const detFac = detectAcpAgent("factory", { env: customEnv, home });
  assert.equal(detFac.engine, "factory-droid");
  assert.equal(detFac.acpSupported, true);
  assert.match(detFac.acpCommand, /exec --output-format acp-daemon$/);

  assert.equal(normalizeEngineName("moltbot"), "openclaw");
  assert.equal(normalizeEngineName("clawdbot"), "openclaw");
  assert.equal(normalizeEngineName("moonsuite"), "moonclaw");
  assert.equal(normalizeEngineName("factory"), "factory-droid");

  // Isolation guard: disabling stops scanning
  const disabled = scanAgentEcosystem({ home, env: { LOCAL_MCP_DISABLE_ECOSYSTEM_DISCOVERY: "1" } });
  assert.equal(disabled.agents.length, 0);
});

test("Accio, Factory, Hermes, OpenClaw/Moltbot, MoonClaw, Qoder, CoPaw, and Claw shells parse sessions, projects, and skills cleanly", async (t) => {
  const dir = await realpath(await temporary(t));
  const home = path.join(dir, "home");
  const wsAccio = path.join(dir, "ws-accio");
  const wsFactory = path.join(dir, "ws-factory");
  const wsClaw = path.join(dir, "ws-openclaw");
  for (const w of [wsAccio, wsFactory, wsClaw]) {
    await mkdir(path.join(w, ".git"), { recursive: true });
  }

  // ---- 1. Accio SQLite + DM + Agent JSONL + workspaces + skills ----
  const accDir = path.join(home, ".accio", "accounts", "10001");
  await mkdir(path.join(accDir, "conversations", "dm"), { recursive: true });
  await mkdir(path.join(accDir, "agents", "ag_coder", "sessions"), { recursive: true });
  await mkdir(path.join(accDir, "workspaces"), { recursive: true });
  await mkdir(path.join(accDir, "skills", "accio-custom-skill"), { recursive: true });
  await writeFile(path.join(accDir, "skills", "accio-custom-skill", "SKILL.md"), "---\nname: accio-custom-skill\n---\n");
  await writeFile(path.join(accDir, "workspaces", "session_1.json"), JSON.stringify([{ path: wsAccio }]), "utf8");

  const convDb = new DatabaseSync(path.join(accDir, "conversations", "conv-index.db"));
  convDb.exec(`
    CREATE TABLE conversations (
      conversation_id TEXT PRIMARY KEY, chat_type TEXT, agent_id TEXT, title TEXT,
      path TEXT, created_at INTEGER, updated_at INTEGER, last_user_message_at INTEGER,
      storage_key TEXT, deleted_at INTEGER, record_json TEXT
    );
  `);
  convDb.prepare("INSERT INTO conversations VALUES (?, 'dm', 'ag_coder', 'Accio DB Thread', 'dm/CID-ACC-1', ?, ?, ?, 'k', NULL, ?)")
    .run("CID-ACC-1", 1700000000000, 1700000010000, 1700000005000, JSON.stringify({ sessionModel: "qwen3-coder" }));
  convDb.close();

  await writeFile(path.join(accDir, "conversations", "dm", "CID-ACC-1.json"), JSON.stringify({ id: "CID-ACC-1", name: "Accio DM Flow", agentId: "ag_coder", sessionModel: "qwen3-coder" }), "utf8");
  await writeFile(
    path.join(accDir, "conversations", "dm", "CID-ACC-1.message_1.jsonl"),
    [
      JSON.stringify({ _id: "m1", conversationId: "CID-ACC-1", role: "req", content: "Inspect Alibaba Accio flow", ts: 1700000001000 }),
      JSON.stringify({ _id: "m2", conversationId: "CID-ACC-1", role: "tool", name: "read_file", content: "ok", ts: 1700000002000 }),
      JSON.stringify({ _id: "m3", conversationId: "CID-ACC-1", role: "res", content: "Done inspecting Accio.", ts: 1700000003000 }),
    ].join("\n") + "\n",
    "utf8"
  );

  assert.equal(inspectAccioAuth({ home }).loggedIn, true);
  const accioList = scanAccioSessions(home);
  assert.equal(accioList.length, 1);
  assert.equal(accioList[0].id, "accio:CID-ACC-1");
  const accioDet = loadAccioSessionDetail(home, "CID-ACC-1", accioList[0]);
  assert.ok(accioDet.timeline.length >= 2);
  assert.equal(accioDet.cwd, wsAccio);

  // ---- 2. Factory Droid SQLite + JSONL + settings ----
  const facDir = path.join(home, ".factory");
  const facSessDir = path.join(facDir, "sessions", "proj-fac");
  const facIdxDir = path.join(facDir, "cache", "session-index");
  await mkdir(facSessDir, { recursive: true });
  await mkdir(facIdxDir, { recursive: true });
  await writeFile(path.join(facDir, "settings.json"), JSON.stringify({ model: "claude-opus-4-6", reasoningEffort: "high" }), "utf8");
  await writeFile(path.join(facDir, "auth.v2.keyring"), "token-blob", "utf8");

  const facSid = "fac-uuid-0001";
  const facDb = new DatabaseSync(path.join(facIdxDir, "index.db"));
  facDb.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, project_key TEXT, cwd TEXT, title TEXT,
      org_id TEXT, owner TEXT, parent TEXT, archived_at INTEGER,
      first_event_at INTEGER, last_event_at INTEGER, messages_count INTEGER
    );
  `);
  facDb.prepare("INSERT INTO sessions VALUES (?, 'proj-fac', ?, 'New Session', '', '', '', NULL, ?, ?, 2)")
    .run(facSid, wsFactory, 1700000100000, 1700000105000);
  facDb.close();

  await writeFile(
    path.join(facSessDir, `${facSid}.jsonl`),
    [
      JSON.stringify({ type: "session_start", id: facSid, title: "New Session", cwd: wsFactory }),
      JSON.stringify({ type: "message", timestamp: "2026-12-01T10:00:01Z", message: { role: "user", content: [{ type: "text", text: "Fix MSIX path scanner" }] } }),
      JSON.stringify({ type: "message", timestamp: "2026-12-01T10:00:02Z", message: { role: "assistant", modelId: "claude-opus-4-6", content: [{ type: "thinking", thinking: "Scanning LocalCache" }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.js" } }, { type: "text", text: "Scanner fixed." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  assert.equal(inspectFactoryAuth({ home, env: {} }).loggedIn, true);
  const facList = scanFactorySessions(home);
  assert.equal(facList.length, 1);
  assert.equal(facList[0].title, "Fix MSIX path scanner");
  const facDet = loadFactorySessionDetail(home, facSid, facList[0]);
  assert.ok(facDet.timeline.length >= 2);
  assert.equal(facDet.usage?.model, "claude-opus-4-6");

  // ---- 3. Hermes state.db + profile state.db ----
  const hermesDir = path.join(home, ".hermes");
  const hermesProfDir = path.join(hermesDir, "profiles", "research");
  await mkdir(hermesProfDir, { recursive: true });
  await writeFile(path.join(hermesDir, ".env"), "OPENROUTER_API_KEY=sk-hermes-test\n", "utf8");
  await writeFile(path.join(hermesDir, "config.yaml"), "model:\n  default: anthropic/claude-sonnet-4\n", "utf8");

  const writeHermesDb = (dbPath, sid, title, tsSec) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, model TEXT, cwd TEXT, started_at REAL, ended_at REAL, input_tokens INTEGER, output_tokens INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, tool_calls TEXT, reasoning TEXT, timestamp REAL);
    `);
    db.prepare("INSERT INTO sessions VALUES (?, ?, 'acp', 'anthropic/claude-sonnet-4', ?, ?, ?, 120, 45)").run(sid, title, wsClaw, tsSec, tsSec + 5);
    db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', 'Run Hermes state scan', ?)").run(sid, tsSec + 1);
    db.prepare("INSERT INTO messages (session_id, role, content, reasoning, timestamp) VALUES (?, 'assistant', 'Hermes state verified.', 'Checked sqlite schema', ?)").run(sid, tsSec + 2);
    db.close();
  };
  writeHermesDb(path.join(hermesDir, "state.db"), "hms-main-1", "Main Hermes Task", 1700000200);
  writeHermesDb(path.join(hermesProfDir, "state.db"), "hms-prof-2", "Research Profile Task", 1700000250);

  assert.equal(inspectHermesAuth({ home, env: {} }).loggedIn, true);
  const hermesList = scanHermesSessions(home);
  assert.equal(hermesList.length, 2);
  const hermesDet = loadHermesSessionDetail(home, "hms-prof-2", hermesList[0]);
  assert.ok(hermesDet.timeline.length >= 2);
  assert.equal(hermesDet.profile, "research");

  // ---- 4. OpenClaw + Moltbot + QClaw derivative ----
  const ocSessDir = path.join(home, ".openclaw", "agents", "main", "sessions");
  await mkdir(path.join(home, ".openclaw", "workspace"), { recursive: true });
  await mkdir(ocSessDir, { recursive: true });
  await writeFile(path.join(home, ".openclaw", "openclaw.json"), JSON.stringify({ agents: { defaults: { model: { primary: "anthropic/claude-opus-4-6" } } } }), "utf8");
  const ocTranscript = path.join(ocSessDir, "oc-sess-01.jsonl");
  await writeFile(
    ocTranscript,
    [
      JSON.stringify({ type: "session", id: "oc-sess-01", cwd: wsClaw }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Deploy OpenClaw channel" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Channel online." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  await writeFile(
    path.join(ocSessDir, "sessions.json"),
    JSON.stringify({
      "agent:main:whatsapp:dm": {
        sessionId: "oc-sess-01",
        sessionFile: "oc-sess-01.jsonl",
        updatedAt: Date.now(),
        cwd: wsClaw,
        model: "anthropic/claude-opus-4-6",
      },
    }),
    "utf8"
  );

  // QClaw derivative wrapping OpenClaw format
  const qclawSessDir = path.join(home, ".qclaw", "agents", "main", "sessions");
  await mkdir(qclawSessDir, { recursive: true });
  await writeFile(
    path.join(qclawSessDir, "qclaw-1.jsonl"),
    [
      JSON.stringify({ type: "message", message: { role: "user", content: "QClaw task" } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "QClaw done." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );

  assert.equal(inspectOpenClawAuth({ home, env: {} }).loggedIn, true);
  const ocList = scanOpenClawSessions(home);
  assert.equal(ocList.length, 1);
  assert.equal(ocList[0].sessionKey, "agent:main:whatsapp:dm");
  const ocDet = loadOpenClawSessionDetail(home, "oc-sess-01", ocList[0]);
  assert.ok(ocDet.timeline.length >= 2);

  const qclawList = scanClawShellAndDesktopSessions(home, "qclaw");
  assert.equal(qclawList.length, 1);
  assert.equal(qclawList[0].engine, "qclaw");

  // ---- 5. MoonClaw + Qoder + CoPaw ----
  const mcSessDir = path.join(home, ".moonsuite", "products", "moonclaw", "mooncode", "sessions", "mc-run-1");
  await mkdir(mcSessDir, { recursive: true });
  await writeFile(path.join(mcSessDir, "session.json"), JSON.stringify({ title: "MoonClaw Pipeline", cwd: wsClaw, updatedAt: Date.now() }), "utf8");
  await writeFile(
    path.join(mcSessDir, "journal.jsonl"),
    [
      JSON.stringify({ role: "user", content: "Inspect MoonClaw journal" }),
      JSON.stringify({ role: "assistant", content: "MoonClaw ready." }),
    ].join("\n") + "\n",
    "utf8"
  );
  const mcList = scanMoonClawSessions(home);
  assert.equal(mcList.length, 1);
  assert.ok(loadMoonClawSessionDetail(home, "mc-run-1", mcList[0]).timeline.length >= 2);

  const qoderProj = path.join(home, ".qoder", "projects", "proj-q");
  await mkdir(qoderProj, { recursive: true });
  await writeFile(
    path.join(qoderProj, "qd-1.jsonl"),
    [
      JSON.stringify({ type: "session", id: "qd-1", cwd: wsAccio }),
      JSON.stringify({ type: "message", message: { role: "user", content: "Qoder refactor" } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Qoder done." }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  const qoderList = scanQoderSessions(home);
  assert.equal(qoderList.length, 1);
  assert.ok(loadQoderSessionDetail(home, "qd-1", qoderList[0]).timeline.length >= 2);

  const copawDir = path.join(home, ".copaw", "sessions");
  await mkdir(copawDir, { recursive: true });
  await writeFile(path.join(copawDir, "cp-1.jsonl"), JSON.stringify({ role: "user", content: "CoPaw run" }) + "\n", "utf8");
  assert.equal(scanCoPawSessions(home).length, 1);

  // ---- 6. Skills sync & cleanup + Model Catalog + Projects + SessionController integration ----
  invalidateDiscoveryCache();
  const skillsRes = discoverLocalSkills({ homedir: home });
  assert.ok(skillsRes.directories.some((d) => d.id === "accio" && d.skills.some((s) => s.name === "accio-custom-skill")));

  const syncRes = autoSyncMesh("", home, new Set(["codex", "factory-droid", "accio", "openclaw", "hermes", "moonclaw"]));
  assert.equal(syncRes.ok, true);
  assert.ok(syncRes.linkedIds.includes("accio"));
  assert.ok(syncRes.linkedIds.includes("factory"));
  assert.ok(syncRes.linkedIds.includes("openclaw"));
  assert.ok(syncRes.linkedIds.includes("hermes"));
  assert.ok(syncRes.linkedIds.includes("moonclaw"));

  cleanupOwnedMeshEverywhere("", home);
  const cleanAll = cleanupAllManagedSkillsEverywhere("", home);
  assert.equal(cleanAll.errors, undefined);

  const cat = getEngineModelCatalogSync({ homeDir: home });
  assert.equal(cat["factory-droid"]?.defaultModel, "claude-opus-4-6");
  assert.equal(cat.openclaw?.defaultModel, "anthropic/claude-opus-4-6");
  assert.equal(cat.hermes?.defaultModel, "anthropic/claude-sonnet-4");

  const projects = discoverAgentProjects({ homeDir: home, sessions: [...accioList, ...facList, ...ocList] });
  assert.ok(projects.some((p) => p.path === wsAccio));
  assert.ok(projects.some((p) => p.path === wsFactory));

  // CUA window matching across Chinese & English Claw shells
  const matchedQClaw = matchDesktopWindow("qclaw", [
    { window_id: 1, pid: 101, app_name: "QClaw", title: "腾讯龙虾 - 主窗口", is_on_screen: true },
  ]);
  assert.equal(matchedQClaw?.window_id, 1);
  const matchedHeuristic = matchDesktopWindow("mycustomclaw", [
    { window_id: 2, pid: 102, app_name: "MyCustomClaw", title: "MyCustomClaw", is_on_screen: true },
  ]);
  assert.equal(matchedHeuristic?.window_id, 2);

  // End-to-end Hub + SessionController check
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: "test-eco-secret" },
    configDir: path.join(dir, "cfg"),
    dataDir: path.join(dir, "data"),
  });
  const hub = createAgentHub({
    baseDir: path.join(dir, "hub"),
    defaultCwd: dir,
    homeDir: home,
    env: { LOCALAPPDATA: path.join(dir, "Local"), APPDATA: path.join(dir, "Roaming"), PATH: "" },
    providers: createDefaultProviders({
      homeDir: home,
      env: { LOCALAPPDATA: path.join(dir, "Local"), APPDATA: path.join(dir, "Roaming"), PATH: "" },
    }),
  });
  t.after(async () => await hub.close());

  const controller = createSessionController({ config: cfg, agentHub: hub, homeDir: home });
  t.after(() => controller.close());

  const listed = controller.listSessions({ limit: 50 });
  for (const expectedId of [
    "accio:CID-ACC-1",
    `factory-droid:${facSid}`,
    "hermes:hms-main-1",
    "openclaw:oc-sess-01",
    "qclaw:qclaw-1",
    "moonclaw:mc-run-1",
    "qoder:qd-1",
    "copaw:cp-1",
  ]) {
    assert.ok(listed.sessions.some((s) => s.id === expectedId), `Expected SessionController to include ${expectedId}`);
  }
});
