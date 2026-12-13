import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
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
import frp from "../../desktop/frp-helper.cjs";
import hotUpdater from "../../desktop/hot-updater.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createSessionController, scanZCodeSessions } from "../../src/ui/sessions.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { handleClassicStatelessRpc } from "../../src/core/protocol.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { installMesh, uninstallMesh, meshInstalled } from "../../src/core/mesh.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../../src/core/context-discovery.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, temporary } from "./backend-test-helpers.mjs";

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

test("multi-language copy, localized release notes, and release-asset readiness verification", async t => {
  const { getUiCopy, pickLocalizedNotes, resolveUiLocale } = await import("../../src/ui/copy.js");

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

  const { buildReleaseNotesMarkdown } = await import("../format-release-notes.mjs");
  const { computeReleasesToPrune } = await import("../prune-old-releases.mjs");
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
  const { autoSyncMesh, cleanupOwnedMeshEverywhere } = await import("../../src/core/mesh.js");
  const { TOOL_CATALOG } = await import("../../src/core/tool-catalog.js");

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

test("auto-localized skills (zh/en/ja), session.env auto-discovery, and cross-platform localmcp-calendar skill pack", async t => {
  const home = await temporary(t);
  const dataDir = await temporary(t);
  const calStorage = path.join(home, ".test-calendar-store");
  const { autoSyncMesh, uninstallMesh } = await import("../../src/core/mesh.js");
  const { buildDefaultHints } = await import("../../src/core/context-discovery.js");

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

test("cleanupAllManagedSkillsEverywhere and cleanCachesAndInjections remove managed skills and caches while preserving user skills and config", async t => {
  const dir = await temporary(t);
  const home = path.join(dir, "home");
  const dataDir = path.join(dir, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const { autoSyncMesh, cleanupAllManagedSkillsEverywhere } = await import("../../src/core/mesh.js");
  const { installSkillPack } = await import("../../src/core/skill-packs.js");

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

test("discoverGlobalInstructionFiles deduplicates links, picks latest mtime in auto mode, and appends GUIDE.md", async t => {
  const {
    discoverGlobalInstructionFiles,
    resolveGlobalInstructionSource,
    buildServerInstructions,
  } = await import("../../src/core/context-discovery.js");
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

test("pinnedSkills prioritizes up to 10 skills in discovery and MCP instructions while enforcing cap", async t => {
  const { discoverLocalSkills, buildServerInstructions } = await import("../../src/core/context-discovery.js");
  const { RuntimeManager } = (await import("../../desktop/runtime-manager.cjs")).default;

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

test("YAML skill description parser, macOS AppleLanguages auto-locale, and macOS .app relaunch helper", async t => {
  const { extractSkillDescription } = await import("../../src/core/context-discovery.js");
  const { parseMacAppleLanguagesOutput } = await import("../../src/core/config.js");
  const { detectSystemLocale, resolveRuntimeLocale } = await import("../../src/ui/copy.js");
  const { listSkillPacks } = await import("../../src/core/skill-packs.js");
  const hotUpdater = (await import("../../desktop/hot-updater.cjs")).default;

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

test("onboarding, copy-security ack, and tray-lightweight flags persist, hot-sync, reset, and cover zh/en/ja copy", async (t) => {
  const { getUiCopy } = await import("../../src/ui/copy.js");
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

test("renderer CSP locks script-src to self and commitSingleSnapshotOnAssets excludes stray files outside allowlisted asset directories", async (t) => {
  const indexHtml = await readFile(path.join(root, "desktop", "renderer-dist", "index.html"), "utf8");
  assert.match(indexHtml, /http-equiv="Content-Security-Policy"/);
  assert.match(indexHtml, /script-src 'self'/);
  assert.match(indexHtml, /object-src 'none'/);
  assert.match(indexHtml, /base-uri 'self'/);

  const mainCjsSource = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(mainCjsSource, /function isSafeExternalUrl\(/);
  assert.match(mainCjsSource, /parsed\.username \|\| parsed\.password/);

  const { commitSingleSnapshotOnAssets } = await import("../update-wechat-group-qr.mjs");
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

test("Web Workbench upgrade: persistent URL login + IP unlock on secret rotation, SPA deep-links, skills/goal, file preview/edit/download, diff, and keep-alive shell", async (t) => {
  const http = await import("node:http");
  const { createUiRouter } = await import("../../src/ui/api.js");
  const { getUiCopy } = await import("../../src/ui/copy.js");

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
    "../../src/ui/public/syntax-highlight.js"
  );
  const { renderMarkdown } = await import("../../src/ui/public/markdown.js");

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

test("UI HTTP router supports /api/ui/quota, /api/ui/models, multi-select engine/project filters, cursor pagination, and model/effort pass-through", async (t) => {
  const { createUiRouter } = await import("../../src/ui/api.js");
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
  const { getUiCopy, SUPPORTED_UI_LOCALES } = await import("../../src/ui/copy.js");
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

test("Unified auth-page renders paste, eye toggle, extractKey in oauth/ui modes, gates /remote/chat deep-links, and retires /ui routes", async (t) => {
  const http = await import("node:http");
  const { extractCredentialFromInput, renderAuthPageHtml } = await import("../../src/core/auth-page.js");
  const { createUiRouter } = await import("../../src/ui/api.js");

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
  const { DEVICE_ID_REGEX, isValidDeviceId } = await import("../../src/core/device-id.js");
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
  const { renderNotFoundPageHtml } = await import("../../src/core/not-found-page.js");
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

test("root favicon routes, custom icon override, and MCP serverInfo.icons", async (t) => {
  const { resolveFaviconPayload, buildServerIcons } = await import("../../src/core/favicon.js");
  const { handleClassicStatelessRpc } = await import("../../src/core/protocol.js");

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
  const deviceIcon = await import("../../desktop/device-icon.cjs");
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
  const { createSessionController } = await import("../../src/ui/sessions.js");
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

test("macOS 3-menu native application menu supports zh/en/ja copy, connection state, and non-darwin null guard", async () => {
  const { buildMacAppMenuKey, buildMacAppMenuTemplate } = await import("../../desktop/mac-menu.cjs");
  const { getUiCopy } = await import("../../src/ui/copy.js");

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
  } = await import("../git-hook.mjs");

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

test("App.jsx modular short action buttons align to 64x32px with trilingual anti-truncation guard", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /function getModShortBtnClass\(/);
  assert.ok(!appSrc.includes('className="h-8 shrink-0"'), "unaligned h-8 shrink-0 without 64px module must not remain");
  const usages = appSrc.match(/getModShortBtnClass\(/g) || [];
  assert.ok(usages.length >= 6, `expected >= 6 modular short button usages (including App & Settings), got ${usages.length}`);

  const { getUiCopy } = await import("../../src/ui/copy.js");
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

test("footer background update indicator renders trilingual states only outside about page with >=13px and <=3px radius", async () => {
  const { getUiCopy } = await import("../../src/ui/copy.js");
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

test("Desktop dual-row tunnel shelf full-page pagination, compound CF domain row, Toast & IPC routing contracts", async () => {
  const appSrc = await readFile(path.join(root, "desktop", "renderer-src", "App.jsx"), "utf8");
  const cssSrc = await readFile(path.join(root, "desktop", "renderer-src", "styles.css"), "utf8");
  const preloadSrc = await readFile(path.join(root, "desktop", "preload.cjs"), "utf8");
  const mainSrc = await readFile(path.join(root, "desktop", "main.cjs"), "utf8");

  assert.equal(appSrc.includes("tempShelfOffset"), false, "Offset sliding must be replaced by full-page tempShelfPage");
  assert.equal(appSrc.includes("fixedShelfOffset"), false, "Offset sliding must be replaced by full-page fixedShelfPage");
  assert.match(appSrc, /w-\[544px\]/, "Tunnel shelf popover must lock to 8.5U = 544px");
  assert.match(appSrc, /Math\.floor\(tIdx \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /Math\.floor\(fIdx \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /Math\.ceil\(shelfItems\.length \/ TUNNEL_SHELF_VISIBLE\)/);
  assert.match(appSrc, /canPage\s*\?\s*"grid grid-cols-\[repeat\(3,minmax\(0,1fr\)\)_32px\]"\s*:\s*"grid grid-cols-3"/s);
  assert.match(appSrc, /data-shelf-empty=\{shelf\.key\}/);

  const cfRowMatch = appSrc.match(/data-cf-prefix-row="true"[\s\S]*?data-cf-switch-btn="true"/);
  assert.ok(cfRowMatch, "Expected compound CF prefix row with 0.5U icon buttons in App.jsx");
  assert.match(cfRowMatch[0], /h-8 min-w-0 flex-1 items-center rounded-\[2px\] border border-input bg-background px-2/);
  assert.match(cfRowMatch[0], /max-w-\[116px\] truncate font-mono text-\[13px\]/);
  assert.match(cfRowMatch[0], /data-cf-random-btn="true"[\s\S]*?className="h-8 w-8 shrink-0 px-0 justify-center"/);

  // Toast 1:1 alignment contracts
  assert.match(appSrc, /from "\.\.\/\.\.\/src\/ui\/public\/toast-queue\.js"/);
  assert.match(appSrc, /data-toast-stack="true"[\s\S]*?fixed top-\[44px\] left-1\/2 z-\[95\][\s\S]*?-translate-x-1\/2/);
  assert.match(appSrc, /border-l-\[2\.5px\][\s\S]*?border-l-\[#e55353\]/);
  assert.equal(appSrc.includes("bg-destructive text-white"), false, "Desktop error toast must not use harsh solid red background");
  assert.match(cssSrc, /\.hg-toast-item\.is-leaving[\s\S]*?translate\(0,\s*-6px\)/);
  assert.match(cssSrc, /@keyframes hg-toast-in[\s\S]*?translate\(0,\s*-8px\)/);

  // Main-window visible IPC toast routing contracts
  assert.match(preloadSrc, /onToast:\s*\(callback\)\s*=>[\s\S]*?ipcRenderer\.on\("mcp-desktop:toast"/);
  assert.match(mainSrc, /isMainWindowVisibleForeground\(\)/);
  assert.match(mainSrc, /sendInAppToast\([\s\S]*?webContents\.send\("mcp-desktop:toast"/);
  assert.match(mainSrc, /this\.runtime\.on\("local-port-changed"[\s\S]*?this\.sendInAppToast\(/);
  assert.match(mainSrc, /this\.runtime\.on\("tunnel-conflict-downgrade"[\s\S]*?this\.sendInAppToast\(/);
});

test("Desktop Playwright trilingual (zh/en/ja) tunnel shelf pagination, zero fake arrow, and untruncated CF domain", async (t) => {
  const distDir = path.join(root, "desktop", "renderer-dist");
  if (!existsSync(path.join(distDir, "index.html"))) {
    t.skip("desktop/renderer-dist is not built");
    return;
  }
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let pyBin = "";
  for (const bin of candidates) {
    const args = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      pyBin = bin;
      break;
    }
  }
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const mimeMap = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };
  const srv = createHttpServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      const rel = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
      const full = path.resolve(distDir, rel);
      if (!full.startsWith(distDir) || !existsSync(full)) {
        res.writeHead(404).end("Not Found");
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, { "content-type": mimeMap[ext] || "application/octet-stream" });
      res.end(await readFile(full));
    } catch (err) {
      res.writeHead(500).end(String(err?.message || err));
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  });
  const origin = `http://127.0.0.1:${srv.address().port}`;

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]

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

    for lang_code, sys_locale in (("zh", "zh-CN"), ("en", "en-US"), ("ja", "ja-JP")):
        ctx = browser.new_context(viewport={"width": 1060, "height": 740})
        init_js = f"""
        (() => {{
            const listeners = new Set();
            const toastListeners = new Set();
            let mockState = {{
                phase: "standby",
                appVersion: "0.2.9",
                systemLocale: "{sys_locale}",
                platform: "win32",
                arch: "x64",
                isPackaged: true,
                onboardingDismissed: true,
                tunnelConflict: null,
                permissions: {{
                    ALLOW_READ: true,
                    ALLOW_WRITES: false,
                    ALLOW_SHELL: false,
                    ALLOW_SCREENSHOT: false,
                    ALLOW_GUI: false,
                    ALLOW_APPLESCRIPT: false,
                    ALLOW_OPEN: true,
                    ALLOW_AGENTS: true,
                }},
                allowedRoots: ["C:/repo"],
                detectedDrives: ["C:/"],
                updateState: "idle",
                updateInfo: {{}},
                settings: {{
                    connectionMode: "tunnel",
                    tunnelProvider: "cloudflare_auth",
                    language: "{lang_code}",
                    theme: "light",
                    deviceName: "DEV-HOST",
                    deviceId: "win_bench01",
                    cfAuthAuthorized: true,
                    cfAuthHostname: "mcp-4060-29bh.localmcp.net",
                    cfAuthZoneName: "localmcp.net",
                    defaultCfAuthPrefix: "mcp-4060-29bh",
                    onboardingDismissed: true,
                    allowReads: true,
                    allowWrites: false,
                    allowShell: false,
                    allowGui: false,
                    allowAgents: true,
                    allowedRoots: ["C:/repo"],
                    skillsDirectories: [],
                    skillExposure: {{ enabled: true, mode: "all" }},
                }},
                tsFunnelStatus: {{ installed: true, ready: true, loggedIn: true }},
                tailscaleStatus: {{ installed: true, ready: true, loggedIn: true }},
            }};
            window.__emitMockToast = (message, isError = false, durationMs = 0) => {{
                for (const cb of toastListeners) cb({{ message, isError, durationMs }});
            }};
            window.mcpDesktop = {{
                platform: "win32",
                arch: "x64",
                invoke: async (action, payload) => {{
                    if (action === "getState") return JSON.parse(JSON.stringify(mockState));
                    if (action === "updateSetting" || action === "updateDesktopSettings") {{
                        mockState = {{ ...mockState, settings: {{ ...mockState.settings, ...(payload || {{}}) }} }};
                        for (const cb of listeners) cb(JSON.parse(JSON.stringify(mockState)));
                        return JSON.parse(JSON.stringify(mockState));
                    }}
                    if (action === "getGuide") return {{ content: "", preview: {{ instructions: "", length: 0 }} }};
                    if (action === "getSkills" || action === "getAgentSkills") return {{ directories: [], skills: [] }};
                    if (action === "getAgents") return {{ engines: [], available: 0 }};
                    if (action === "getAgentQuota") return {{ engines: [] }};
                    if (action === "getLogs") return {{ records: [], totalCount: 0 }};
                    if (action === "getTailscaleFunnelStatus") return mockState.tsFunnelStatus;
                    return {{ ok: true }};
                }},
                getTailscaleFunnelStatus: async () => mockState.tsFunnelStatus,
                onState: (cb) => {{ listeners.add(cb); return () => listeners.delete(cb); }},
                onToast: (cb) => {{ toastListeners.add(cb); return () => toastListeners.delete(cb); }},
                onAuditEvent: () => () => {{}},
                onLogLine: () => () => {{}},
                onUsage: () => () => {{}},
                onWindowActivity: () => () => {{}},
            }};
        }})();
        """
        ctx.add_init_script(init_js)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("response", lambda r: errors.append(f"HTTP {r.status} {r.url}") if r.status >= 400 else None)

        page.goto(origin + "/", wait_until="networkidle")
        page.wait_for_selector('[data-cf-prefix-row="true"]', timeout=10000)

        # 1. Verify CF fixed domain prefix row: h-8 (32px), full mcp-4060-29bh & .localmcp.net without clipping, 32x32 buttons
        cf_info = page.evaluate("""() => {
            const row = document.querySelector('[data-cf-prefix-row="true"]');
            const box = document.querySelector('[data-cf-domain-box="true"]');
            const inp = box.querySelector('input');
            const zone = box.querySelector('span');
            const randBtn = document.querySelector('[data-cf-random-btn="true"]');
            const swBtn = document.querySelector('[data-cf-switch-btn="true"]');
            const rr = row.getBoundingClientRect();
            const rb = randBtn.getBoundingClientRect();
            const sb = swBtn.getBoundingClientRect();
            return {
                rowH: rr.height,
                boxTitle: box.getAttribute('title'),
                inpVal: inp.value,
                inpClipped: inp.scrollWidth > inp.clientWidth + 1,
                zoneText: zone.textContent.trim(),
                zoneClipped: zone.scrollWidth > zone.clientWidth + 1,
                randW: rb.width,
                randH: rb.height,
                swW: sb.width,
                swH: sb.height,
            };
        }""")
        assert abs(cf_info["rowH"] - 32) <= 1, f"{lang_code}: CF row height != 32px: {cf_info}"
        assert cf_info["inpVal"] == "mcp-4060-29bh" and not cf_info["inpClipped"], f"{lang_code}: CF prefix clipped: {cf_info}"
        assert cf_info["zoneText"] == ".localmcp.net" and not cf_info["zoneClipped"], f"{lang_code}: CF zone clipped: {cf_info}"
        assert abs(cf_info["randW"] - 32) <= 1 and abs(cf_info["randH"] - 32) <= 1, f"{lang_code}: Random btn not 32x32: {cf_info}"
        assert abs(cf_info["swW"] - 32) <= 1 and abs(cf_info["swH"] - 32) <= 1, f"{lang_code}: Switch btn not 32x32: {cf_info}"
        assert "mcp-4060-29bh.localmcp.net" in (cf_info["boxTitle"] or ""), f"{lang_code}: Missing full title: {cf_info}"

        # 2. Open dual-row tunnel shelf popover
        page.click('[data-tunnel-provider-trigger="true"]')
        page.wait_for_selector('[data-tunnel-shelf="temp"]', timeout=5000)
        page.wait_for_timeout(180)

        p1 = page.evaluate("""() => {
            const tempShelf = document.querySelector('[data-tunnel-shelf="temp"]');
            const fixedShelf = document.querySelector('[data-tunnel-shelf="fixed"]');
            const pop = tempShelf.closest('[role="dialog"]') || tempShelf.parentElement;
            const popRect = pop.getBoundingClientRect();
            const tempCards = Array.from(tempShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard);
            const fixedCards = Array.from(fixedShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard);
            const clippedTexts = [];
            for (const el of pop.querySelectorAll('[data-shelf-card] span.truncate')) {
                if (el.scrollWidth > el.clientWidth + 1) {
                    clippedTexts.push(el.textContent.trim());
                }
            }
            const fixedRects = Array.from(fixedShelf.querySelectorAll('[data-shelf-card]')).map(el => el.getBoundingClientRect());
            const fixedGridFill = fixedRects.length === 3 ? (fixedRects[2].right - fixedRects[0].left) : 0;
            return {
                popW: popRect.width,
                tempPageText: document.querySelector('[data-shelf-page-indicator="temp"]')?.textContent?.trim(),
                tempCards,
                tempEmpty: tempShelf.querySelectorAll('[data-shelf-empty]').length,
                fixedCards,
                fixedPagerCount: document.querySelectorAll('[data-shelf-pager="fixed"]').length,
                fixedGridFill,
                clippedTexts,
            };
        }""")
        assert abs(p1["popW"] - 544) <= 1, f"{lang_code}: Popover width != 544px: {p1}"
        assert p1["tempPageText"] == "1/2", f"{lang_code}: Expected 1/2 page indicator: {p1}"
        assert p1["tempCards"] == ["auto", "cloudflare_quick", "tunnl_gg"], f"{lang_code}: Temp page 1 cards mismatch: {p1}"
        assert p1["tempEmpty"] == 0, f"{lang_code}: Page 1 should have 0 empty slots: {p1}"
        assert p1["fixedCards"] == ["cloudflare_auth", "tailscale_funnel", "frp_custom"], f"{lang_code}: Fixed cards mismatch: {p1}"
        assert p1["fixedPagerCount"] == 0, f"{lang_code}: Fixed row must NOT render fake pager arrow: {p1}"
        assert p1["fixedGridFill"] >= 538, f"{lang_code}: Fixed 3 cards should fill full 544px row: {p1}"
        assert len(p1["clippedTexts"]) == 0, f"{lang_code}: Truncated card text in 3-col shelf: {p1['clippedTexts']}"

        # 3. Click page next -> page 2/2 shows ONLY localhost_run + 2 empty grid slots (no repeated cards!)
        page.click('[data-shelf-pager="temp"]')
        page.wait_for_timeout(80)
        p2 = page.evaluate("""() => {
            const tempShelf = document.querySelector('[data-tunnel-shelf="temp"]');
            return {
                tempPageText: document.querySelector('[data-shelf-page-indicator="temp"]')?.textContent?.trim(),
                tempCards: Array.from(tempShelf.querySelectorAll('[data-shelf-card]')).map(el => el.dataset.shelfCard),
                tempEmpty: tempShelf.querySelectorAll('[data-shelf-empty]').length,
                clippedTexts: Array.from(tempShelf.querySelectorAll('[data-shelf-card] span.truncate')).filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.trim()),
            };
        }""")
        assert p2["tempPageText"] == "2/2", f"{lang_code}: Expected 2/2 page indicator: {p2}"
        assert p2["tempCards"] == ["localhost_run"], f"{lang_code}: Temp page 2 must only show localhost_run: {p2}"
        assert p2["tempEmpty"] == 2, f"{lang_code}: Temp page 2 must show 2 empty placeholder slots: {p2}"
        assert len(p2["clippedTexts"]) == 0, f"{lang_code}: Clipped card text on page 2: {p2}"

        # 4. Select localhost_run, reopen popover -> auto-positions directly on page 2/2
        page.click('[data-shelf-card="localhost_run"]')
        page.wait_for_timeout(80)
        page.click('[data-tunnel-provider-trigger="true"]')
        page.wait_for_selector('[data-shelf-page-indicator="temp"]', timeout=5000)
        reopen_ind = page.text_content('[data-shelf-page-indicator="temp"]').strip()
        assert reopen_ind == "2/2", f"{lang_code}: Reopening popover with localhost_run selected should land on 2/2, got {reopen_ind}"
        page.keyboard.press("Escape")
        page.wait_for_timeout(60)

        # 5. Verify top-center floating Toast stack (max 3 items, top-[44px], left 2.5px semantic bar, click-to-dismiss)
        page.evaluate("""() => {
            window.__emitMockToast('Info notice 1', false, 6000);
            window.__emitMockToast('Info notice 2', false, 6000);
            window.__emitMockToast('Info notice 3', false, 6000);
            window.__emitMockToast('Conflict downgrade warning', true, 6000);
        }""")
        page.wait_for_selector('[data-toast-item="true"]', timeout=3000)
        toast_info = page.evaluate("""() => {
            const stack = document.querySelector('[data-toast-stack="true"]');
            const items = Array.from(document.querySelectorAll('[data-toast-item="true"]'));
            const sr = stack.getBoundingClientRect();
            const last = items[items.length - 1];
            const st = getComputedStyle(last);
            return {
                count: items.length,
                texts: items.map(el => el.textContent.trim()),
                stackTop: sr.top,
                stackCenterX: (sr.left + sr.right) / 2,
                lastBg: st.backgroundColor,
                lastLeftBorderW: parseFloat(st.borderLeftWidth),
                lastLeftBorderColor: st.borderLeftColor,
                lastRadius: parseFloat(st.borderTopLeftRadius),
                lastFont: parseFloat(st.fontSize),
            };
        }""")
        assert toast_info["count"] == 3, f"{lang_code}: Toast queue must cap at 3: {toast_info}"
        assert "Info notice 1" not in toast_info["texts"], f"{lang_code}: Oldest toast should be evicted: {toast_info}"
        assert abs(toast_info["stackTop"] - 44) <= 2, f"{lang_code}: Toast stack top != 44px: {toast_info}"
        assert abs(toast_info["stackCenterX"] - 530) <= 3, f"{lang_code}: Toast stack not horizontally centered: {toast_info}"
        assert toast_info["lastBg"] != "rgb(229, 83, 83)", f"{lang_code}: Error toast must not use solid red bg: {toast_info}"
        assert toast_info["lastLeftBorderW"] >= 2.0 and "229, 83, 83" in toast_info["lastLeftBorderColor"], f"{lang_code}: Missing 2.5px semantic red border: {toast_info}"
        assert toast_info["lastRadius"] <= 3.1 and toast_info["lastFont"] >= 12.9, f"{lang_code}: Toast design tokens failed: {toast_info}"

        page.locator('[data-toast-item="true"]').last.click()
        page.wait_for_timeout(240)
        remaining_toasts = page.locator('[data-toast-item="true"]').count()
        assert remaining_toasts == 2, f"{lang_code}: Expected 2 toasts after dismiss click, got {remaining_toasts}"

        assert not errors, f"{lang_code}: Page errors detected: {errors}"
        ctx.close()
    print("DESKTOP_SHELF_3LOCALE_OK")
    browser.close()
`;

  const pyArgs = pyBin === "py" ? ["-3", "-c", pyScript, origin] : ["-c", pyScript, origin];
  const pyOut = await new Promise((resolve) => {
    const child = spawn(pyBin, pyArgs, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 90000);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ status: Number(code ?? 1), stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
  assert.equal(pyOut.status, 0, `Desktop Playwright failed:\nSTDOUT:\n${pyOut.stdout}\nSTDERR:\n${pyOut.stderr}`);
  if (pyOut.stdout.includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome binary available for Playwright");
    return;
  }
  assert.match(pyOut.stdout, /DESKTOP_SHELF_3LOCALE_OK/);
});
