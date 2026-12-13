import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { pushViaCua } from "../cua-push.js";
import { inferEngineFromBinNames } from "../embedded-runtimes.js";
import {
  ISSUE_CODES,
  createStructuredError,
  findExecutableOnPath,
  findNvmAndNpmGlobalDirs,
  resolveExecutableWithOrigin,
} from "../availability.js";
import { scanAgentEcosystem } from "../ecosystem-discovery.js";

export const PLATFORM = os.platform();
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UUID_FIND_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function isUuid(value) {
  return UUID_RE.test(String(value ?? "").trim());
}

export function resolveCwdPath(cwd) {
  if (!cwd) return "";
  return existsSync(cwd) ? realpathSync.native?.(cwd) || realpathSync(cwd) : path.resolve(cwd);
}

let cachedBinDirs = null;
let cachedBinDirsPathEnv = "";

export function commonBinDirs() {
  const rawPath = String(process.env.PATH || "");
  if (cachedBinDirs && cachedBinDirsPathEnv === rawPath) {
    return cachedBinDirs;
  }
  const home = os.homedir();
  const pathDirs = rawPath
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const envManagerDirs = [
    process.env.NVM_SYMLINK || "",
    process.env.NVM_HOME || "",
    process.env.FNM_MULTISHELL_PATH || "",
    process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin") : "",
    process.env.PNPM_HOME || "",
  ].filter(Boolean);

  const extra =
    PLATFORM === "win32"
      ? [
          ...envManagerDirs,
          path.join(localAppData, "agy", "bin"),
          path.join(localAppData, "Programs", "antigravity", "resources", "bin"),
          path.join(localAppData, "Programs", "antigravity", "bin"),
          path.join(appData, "npm"),
          path.join(localAppData, "Volta", "bin"),
          path.join(localAppData, "pnpm"),
          path.join(home, ".local", "bin"),
          path.join(home, ".codex", "bin"),
          path.join(home, ".opencode", "bin"),
        ]
      : [
          ...envManagerDirs,
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(home, ".local", "bin"),
          path.join(home, ".npm-global", "bin"),
          path.join(home, ".opencode", "bin"),
          "/Applications/Antigravity.app/Contents/Resources/bin",
          "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin",
        ];

  cachedBinDirsPathEnv = rawPath;
  cachedBinDirs = Array.from(new Set([...pathDirs, ...extra]));
  return cachedBinDirs;
}

export function findExecutable(baseNames, extraCandidates = []) {
  for (const cand of extraCandidates) {
    if (cand && existsSync(cand)) return cand;
  }
  const exts = PLATFORM === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = Array.from(new Set([...commonBinDirs(), ...findNvmAndNpmGlobalDirs()]));
  for (const dir of dirs) {
    for (const base of baseNames) {
      for (const ext of exts) {
        const full = path.join(dir, base.endsWith(ext) ? base : `${base}${ext}`);
        if (existsSync(full)) return full;
      }
    }
  }
  return "";
}

export function findNewestGlobFile(rootDir, prefix, relParts = []) {
  if (!rootDir || !existsSync(rootDir)) return "";
  try {
    const entries = readdirSync(rootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (!prefix || d.name.toLowerCase().startsWith(prefix.toLowerCase())))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const candidate = path.join(rootDir, entry.name, ...relParts);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return "";
}

export function findBundledCodexCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const list = [];
  if (platform === "win32") {
    const progFiles = env.ProgramFiles || "C:\\Program Files";
    const msixCodex = findNewestGlobFile(path.join(progFiles, "WindowsApps"), "OpenAI.Codex_", ["app", "resources", "codex.exe"]);
    if (msixCodex) list.push(msixCodex);
    list.push(
      path.join(localAppData, "Programs", "Codex", "resources", "codex.exe"),
      path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe")
    );
  } else if (platform === "darwin") {
    list.push("/Applications/Codex.app/Contents/Resources/codex");
  }
  return list.filter(Boolean);
}

export function findBundledClaudeCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const list = [];
  if (platform === "win32") {
    const vmBin = findNewestGlobFile(path.join(appData, "Claude", "claude-code"), "", ["claude.exe"]);
    if (vmBin) list.push(vmBin);
    list.push(path.join(home, ".claude", "local", "claude.exe"));
  } else if (platform === "darwin") {
    const macVm = findNewestGlobFile(path.join(home, "Library", "Application Support", "Claude", "claude-code"), "", ["claude"]);
    if (macVm) list.push(macVm);
    list.push(path.join(home, ".claude", "local", "claude"));
  } else {
    list.push(path.join(home, ".claude", "local", "claude"));
  }
  return list.filter(Boolean);
}

export function findBundledZCodeCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const progFiles = env.ProgramFiles || "C:\\Program Files";
  if (platform === "win32") {
    return [
      path.join(home, ".zcode", "cli-shim", "entry.cjs"),
      path.join(progFiles, "ZCode", "resources", "glm", "zcode.cjs"),
      path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
    ];
  }
  if (platform === "darwin") {
    return [
      path.join(home, ".zcode", "cli-shim", "entry.cjs"),
      "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
    ];
  }
  return [path.join(home, ".zcode", "cli-shim", "entry.cjs")];
}

export function findBundledDshCandidates({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  if (platform === "win32") {
    return [path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd")];
  }
  if (platform === "darwin") {
    return ["/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"];
  }
  return [];
}

export function findBundledAppExecutable(engine, { platform = PLATFORM, home = os.homedir(), env = process.env } = {}) {
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const progFiles = env.ProgramFiles || "C:\\Program Files";
  const map = {
    antigravity: platform === "win32"
      ? [path.join(localAppData, "Programs", "antigravity", "Antigravity.exe"), path.join(progFiles, "Antigravity", "Antigravity.exe")]
      : platform === "darwin"
      ? ["/Applications/Antigravity.app"]
      : [],
    codex: platform === "win32"
      ? [findNewestGlobFile(path.join(progFiles, "WindowsApps"), "OpenAI.Codex_", ["app", "Codex.exe"]), path.join(localAppData, "Programs", "Codex", "Codex.exe")]
      : platform === "darwin"
      ? ["/Applications/Codex.app"]
      : [],
    dsh: platform === "win32"
      ? [path.join(localAppData, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"), path.join(progFiles, "DeepSeek Harness", "DeepSeek Harness.exe")]
      : platform === "darwin"
      ? ["/Applications/DeepSeek Harness.app"]
      : [],
    claude: platform === "win32"
      ? [findNewestGlobFile(path.join(progFiles, "WindowsApps"), "Claude_", ["app", "claude.exe"]), path.join(localAppData, "AnthropicClaude", "claude.exe")]
      : platform === "darwin"
      ? ["/Applications/Claude.app"]
      : [],
    workbuddy: platform === "win32"
      ? [path.join(progFiles, "WorkBuddy", "WorkBuddy.exe"), path.join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe")]
      : platform === "darwin"
      ? ["/Applications/WorkBuddy.app"]
      : [],
    zcode: platform === "win32"
      ? [path.join(progFiles, "ZCode", "ZCode.exe"), path.join(localAppData, "Programs", "ZCode", "ZCode.exe")]
      : platform === "darwin"
      ? ["/Applications/ZCode.app"]
      : [],
    cursor: platform === "win32"
      ? [path.join(localAppData, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd"), path.join(localAppData, "Programs", "cursor", "Cursor.exe"), path.join(progFiles, "Cursor", "Cursor.exe")]
      : platform === "darwin"
      ? ["/Applications/Cursor.app/Contents/Resources/app/bin/cursor", "/Applications/Cursor.app"]
      : [],
    windsurf: platform === "win32"
      ? [path.join(localAppData, "Programs", "Windsurf", "resources", "app", "bin", "windsurf.cmd"), path.join(localAppData, "Programs", "Windsurf", "Windsurf.exe"), path.join(progFiles, "Windsurf", "Windsurf.exe")]
      : platform === "darwin"
      ? ["/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf", "/Applications/Windsurf.app"]
      : [],
    opencode: platform === "win32"
      ? [path.join(localAppData, "Programs", "OpenCode", "OpenCode.exe")]
      : platform === "darwin"
      ? ["/Applications/OpenCode.app", "/Applications/OpenCode.app/Contents/Resources/bin/opencode"]
      : [],
    accio: platform === "win32"
      ? [path.join(localAppData, "Programs", "Accio", "Accio.exe")]
      : platform === "darwin"
      ? ["/Applications/Accio.app"]
      : [],
    cherrystudio: platform === "win32"
      ? [path.join(localAppData, "Programs", "Cherry Studio", "Cherry Studio.exe"), path.join(progFiles, "Cherry Studio", "Cherry Studio.exe")]
      : platform === "darwin"
      ? ["/Applications/Cherry Studio.app"]
      : [],
    grokbot: platform === "win32"
      ? [path.join(progFiles, "Grok Bot", "Grok Bot.exe"), path.join(localAppData, "Programs", "Grok Bot", "Grok Bot.exe")]
      : platform === "darwin"
      ? ["/Applications/Grok Bot.app"]
      : [],
  };
  for (const p of map[engine] || []) {
    if (p && existsSync(p)) return p;
  }
  try {
    const eco = scanAgentEcosystem({ platform, home, env });
    const hit = eco.byEngine.get(engine);
    const exe = hit?.desktopExecutable || hit?.executable || "";
    if (exe && existsSync(exe)) return exe;
  } catch {}
  return "";
}

const MAC_STANDALONE_CLI_HINTS = Object.freeze({
  codex: "npm i -g @openai/codex",
  claude: "npm i -g @anthropic-ai/claude-code",
  gemini: "npm i -g @google/gemini-cli",
  opencode: "npm i -g opencode-ai",
  antigravity: "安装独立 agy CLI 或先手动打开 Antigravity.app",
  dsh: "先手动打开 DeepSeek Harness.app 或将独立 dsh CLI 加入 PATH",
  workbuddy: "先手动打开 WorkBuddy.app 或安装独立 codebuddy CLI",
  zcode: "先手动打开 ZCode.app 或使用 zcode_inbox 通道",
  openclaw: "npm i -g openclaw 或先手动打开 OpenClaw.app",
  hermes: "uv tool install hermes-agent 或配置 ~/.hermes",
  accio: "先手动打开 Accio.app",
  "factory-droid": "先安装 Factory Desktop 或 droid CLI",
});

const QTN_FLAG_USER_APPROVED = 0x0040;

/**
 * Return true when a macOS com.apple.quarantine attribute carries QTN_FLAG_USER_APPROVED (0x0040).
 */
export function isMacQuarantineUserApproved(attrValue) {
  const raw = String(attrValue ?? "").trim();
  if (!raw) return false;
  const hexToken = raw.split(";")[0].trim();
  if (!/^[0-9a-f]+$/i.test(hexToken)) return false;
  const flags = Number.parseInt(hexToken, 16);
  return Number.isFinite(flags) && (flags & QTN_FLAG_USER_APPROVED) !== 0;
}

function safeRealpath(targetPath, realpathSyncFn = realpathSync) {
  const raw = String(targetPath || "").trim();
  if (!raw) return "";
  try {
    const resolved = realpathSyncFn.native ? realpathSyncFn.native(raw) : realpathSyncFn(raw);
    return String(resolved || "").trim() || raw;
  } catch {
    return raw;
  }
}

export function extractMacAppBundlePath(targetPath, { realpathSyncFn = realpathSync } = {}) {
  const resolved = safeRealpath(targetPath, realpathSyncFn);
  if (!resolved) return "";
  const normalized = resolved.replace(/\\/g, "/");
  const idx = normalized.toLowerCase().indexOf(".app/");
  if (idx > 0) {
    return normalized.slice(0, idx + 4);
  }
  if (/\.app$/i.test(normalized)) {
    return normalized;
  }
  return "";
}

export function inspectMacAppQuarantine(
  binPath,
  { platform = PLATFORM, execFileSyncFn = execFileSync, realpathSyncFn = realpathSync } = {}
) {
  if (platform !== "darwin" || !binPath) {
    return { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" };
  }
  const rawBin = String(binPath || "").trim();
  const resolvedBin = safeRealpath(rawBin, realpathSyncFn);
  const appBundlePath =
    extractMacAppBundlePath(resolvedBin, { realpathSyncFn }) ||
    extractMacAppBundlePath(rawBin, { realpathSyncFn });
  if (!appBundlePath) {
    return { quarantined: false, appBundlePath: "", matchedPath: "", attrValue: "" };
  }
  const targets = Array.from(new Set([appBundlePath, resolvedBin, rawBin].filter(Boolean)));
  let approvedAttrValue = "";
  for (const target of targets) {
    try {
      const out = execFileSyncFn("/usr/bin/xattr", ["-p", "com.apple.quarantine", target], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const attrValue = String(out ?? "").trim();
      if (!attrValue) continue;
      if (isMacQuarantineUserApproved(attrValue)) {
        approvedAttrValue = approvedAttrValue || attrValue;
        if (target === appBundlePath) {
          return { quarantined: false, appBundlePath, matchedPath: "", attrValue: approvedAttrValue };
        }
        continue;
      }
      return {
        quarantined: true,
        appBundlePath,
        matchedPath: target,
        attrValue,
      };
    } catch {
      // No com.apple.quarantine xattr on this path; check next target.
    }
  }
  return { quarantined: false, appBundlePath, matchedPath: "", attrValue: approvedAttrValue };
}

export function createMacQuarantineError({ engine = "", bin = "", appBundlePath = "" } = {}) {
  const resolvedBundle = appBundlePath || extractMacAppBundlePath(bin) || "/Applications";
  const quotedBundle = /\s/.test(resolvedBundle) ? `"${resolvedBundle}"` : resolvedBundle;
  const xattrCmd = `xattr -r -d com.apple.quarantine ${quotedBundle}`;
  const cliHint = MAC_STANDALONE_CLI_HINTS[String(engine || "").toLowerCase()] || "";
  const cliAction = cliHint
    ? /^npm\s/i.test(cliHint)
      ? `或安装独立 CLI（${cliHint}）`
      : `或${cliHint}`
    : "";
  const nextStep = `请先在终端运行 \`${xattrCmd}\` 解除 macOS 隔离标记${cliAction}后重试。`;
  const engineLabel = engine || "agent";
  const message = `macOS Gatekeeper quarantine (com.apple.quarantine) blocked executing ${engineLabel} bundled binary inside ${resolvedBundle}. ${nextStep}`;
  return createStructuredError(message, {
    engine: engineLabel,
    issue: ISSUE_CODES.QUARANTINED,
    nextStep,
  });
}

export async function guardMacAppQuarantine({
  engine,
  bin,
  checkQuarantine,
  winState = null,
  cuaClient = undefined,
  message = "",
  title = "",
  allowCuaFallback = false,
}) {
  if (!bin) return { blocked: false, cuaResult: null };
  const checker = typeof checkQuarantine === "function" ? checkQuarantine : inspectMacAppQuarantine;
  const res = checker(bin);
  if (!res?.quarantined) {
    return { blocked: false, cuaResult: null };
  }
  const appBundlePath = res.appBundlePath || extractMacAppBundlePath(bin);
  if (allowCuaFallback && winState && message) {
    await winState.refresh();
    if (winState.get().detected) {
      const cuaResult = await pushViaCua({ engine, message, title, cuaClient });
      return { blocked: true, cuaResult };
    }
  }
  throw createMacQuarantineError({ engine, bin, appBundlePath });
}

export function createBinResolver({
  findBinOverride,
  names = [],
  extraCandidates = [],
  env,
  home,
  allowEverything,
  engine = "",
}) {
  return () => {
    if (typeof findBinOverride === "function") {
      const custom = findBinOverride();
      const onPath = Boolean(custom && names.length && findExecutableOnPath(names, { env }));
      return { path: custom || "", onPath };
    }
    if (!names.length) return { path: "", onPath: true };
    const extra = typeof extraCandidates === "function" ? extraCandidates() : extraCandidates;
    const opts = { env, home };
    const targetEngine = engine || inferEngineFromBinNames(names);
    if (targetEngine) opts.engine = targetEngine;
    if (allowEverything !== undefined) opts.allowEverything = allowEverything;
    return resolveExecutableWithOrigin(names, extra, opts);
  };
}
