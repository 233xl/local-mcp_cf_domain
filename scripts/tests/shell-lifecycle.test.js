import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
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
import { createAgentHub } from "../../src/agents/hub.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildServerInstructions, discoverLocalSkills, invalidateDiscoveryCache } from "../../src/core/context-discovery.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, execFileAsync, temporary } from "./backend-test-helpers.mjs";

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

test("desktop_inspect and desktop_act enforce permissions and call bundled Cua Driver when available", async t => {
  const dir = await temporary(t);
  const { resolveCuaDriverBinary, disposeCuaClient } = await import("../../src/tools/desktop-cua.js");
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

test("pwsh probe timeout does not poison cache, gitbash avoids System32 WSL stub, and Windows PowerShell hint gate is strictly scoped", async (t) => {
  const {
    resetShellDetectionCache,
    resolvePowerShellBinary,
    resolveGitBashBinary,
    resolveActiveShellInfo,
    normalizeDefaultShell,
  } = await import("../../src/core/shell-resolve.js");
  const { buildDefaultHints, buildServerInstructions } = await import("../../src/core/context-discovery.js");
  const { getUiCopy } = await import("../../src/ui/copy.js");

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

  const { resetShellDetectionCache } = await import("../../src/core/shell-resolve.js");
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
  } = await import("../../src/tools/system.js");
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
  const { buildDiagnosticExecution } = await import("../../src/tools/diagnostics.js");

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
