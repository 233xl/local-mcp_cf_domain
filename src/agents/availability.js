import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { getAcpInstallHint } from "./acp-registry.js";
import { resolveEcosystemPlatformRoots } from "./ecosystem-discovery.js";
import {
  discoverOpenCodeLocations,
  findHostBundledExecutables,
  inferEngineFromBinNames,
} from "./embedded-runtimes.js";

const PLATFORM = os.platform();
const require = createRequire(import.meta.url);
const authStatusCache = new Map();
const everythingCache = new Map();
const globalBinDirsCache = new Map();
const GLOBAL_BIN_DIRS_TTL_MS = 5000;

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

export const ISSUE_CODES = Object.freeze({
  NOT_INSTALLED: "not_installed",
  NOT_ON_PATH: "not_on_path",
  NOT_LOGGED_IN: "not_logged_in",
  NOT_CONFIGURED: "not_configured",
  NOT_RUNNING: "not_running",
  QUARANTINED: "quarantined",
});

export const ACTIVATION_MODES = Object.freeze({
  NATIVE_LIVE: "native_live",
  CLI_READY: "cli_ready",
  DESKTOP_UI_READY: "desktop_ui_ready",
  NEEDS_DESKTOP_OPEN: "needs_desktop_open",
  NEEDS_CLI_LOGIN: "needs_cli_login",
  NOT_INSTALLED: "not_installed",
});

const OFFICIAL_INSTALL_HINTS = Object.freeze({
  claude:
    "请先安装 Claude Code CLI：npm install -g @anthropic-ai/claude-code（参考官方文档 https://docs.anthropic.com/en/docs/claude-code ）。",
  codex:
    "请先安装 Codex CLI：npm install -g @openai/codex（或安装 Codex 桌面端 https://openai.com/codex ）。",
  gemini: "请先安装 Gemini CLI：npm install -g @google/gemini-cli。",
  opencode: "请先安装 OpenCode：npm install -g opencode-ai（参考 https://opencode.ai ）。",
  zcode:
    '请先安装 ZCode 桌面端（https://zcode.bigmodel.cn ）；安装后内置 CLI 入口通常位于 C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs 或 ~/.zcode/cli-shim/entry.cjs。',
  dsh: "请先安装 DeepSeek Harness（DSH）桌面端，或将其内置 CLI 目录加入 PATH。",
  antigravity: "请先安装并启动 Antigravity 桌面端（或安装 agy CLI）。",
  workbuddy: "请先安装并打开 WorkBuddy / CodeBuddy 桌面端。",
  cursor: "请先安装 Cursor（https://www.cursor.com ）并打开桌面端。",
  windsurf: "请先安装 Windsurf（https://windsurf.com ）并打开桌面端。",
  trae: "请先安装 Trae 桌面端并打开窗口。",
  qoder: "请先安装 Qoder 桌面端并打开窗口。",
  kiro: "请先安装 Kiro 桌面端并打开窗口。",
  kimi: "请先安装 Kimi CLI（如 `npm i -g @moonshot-ai/kimi-code` 或 `curl -LsSf https://code.kimi.com/install.sh | bash`）以启用标准 ACP 调度。",
  "qwen-code": "请先安装 Qwen Code CLI（如 `npm i -g @qwen-code/qwen-code`）以启用标准 ACP 调度。",
  hermes: "请先安装 Hermes Agent（如 `uv tool install hermes-agent` 或配置 `~/.hermes`）以启用标准 `hermes acp` 调度。",
  openclaw: "请先安装 OpenClaw / Moltbot（`npm i -g openclaw`）或启动桌面端/本地 Gateway 以启用兼容调度。",
  moonclaw: "请先安装 MoonClaw / MoonSuite 客户端或启用 `~/.moonsuite/products/moonclaw`。",
  accio: "请先安装并打开阿里 Accio 桌面端（~/.accio）以启用会话与窗口协同。",
  copaw: "请先安装 CoPaw 客户端或 `copaw` CLI（~/.copaw）。",
  "factory-droid": "请先安装 Factory Desktop 或 Factory Droid CLI（droid）。",
  autoclaw: "请先安装 AutoClaw 桌面端。",
  qclaw: "请先安装 QClaw 桌面端。",
  lobsterai: "请先安装 LobsterAI 桌面端。",
  easyclaw: "请先安装 EasyClaw 桌面端。",
  maxclaw: "请先安装 MaxClaw 桌面端。",
  kimiclaw: "请先安装 KimiClaw 桌面端。",
  arkclaw: "请先安装 ArkClaw 桌面端。",
  cherrystudio: "请先安装 Cherry Studio 桌面端。",
  grokbot: "请先安装 Grok Bot 桌面端。",
});

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    return readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

function hasNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function hasCredentialValue(val) {
  if (hasNonEmptyString(val)) return true;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return Boolean(
      val.$wbEncrypted ||
        hasNonEmptyString(val.envelope) ||
        hasCredentialValue(val.accessToken) ||
        hasCredentialValue(val.access_token) ||
        hasCredentialValue(val.token) ||
        hasCredentialValue(val.apiKey) ||
        hasCredentialValue(val.api_key) ||
        hasCredentialValue(val.authToken) ||
        hasCredentialValue(val.refreshToken) ||
        hasCredentialValue(val.refresh_token) ||
        hasCredentialValue(val.key) ||
        hasCredentialValue(val.access)
    );
  }
  return false;
}

function resolveUserPath(rawPath, home = os.homedir()) {
  const trimmed = String(rawPath || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function findExecutableOnPath(baseNames, { env = process.env, platform = PLATFORM } = {}) {
  const rawPath = String(env?.PATH || env?.Path || "");
  if (!rawPath) return "";
  const dirs = rawPath
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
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

export function findNvmAndNpmGlobalDirs({ env = process.env, home = os.homedir(), platform = PLATFORM } = {}) {
  const cacheKey = [
    platform,
    path.resolve(String(home || "")),
    String(env?.LOCALAPPDATA || ""),
    String(env?.APPDATA || ""),
    String(env?.NVM_SYMLINK || ""),
    String(env?.NVM_HOME || ""),
    String(env?.NPM_CONFIG_PREFIX || ""),
    String(env?.PNPM_HOME || ""),
    String(env?.VOLTA_HOME || ""),
    String(env?.UV_TOOL_DIR || ""),
    String(env?.LOCALMCP_DISABLE_SYSTEM_NPM_PROBE || ""),
  ].join("|");
  const cachedDirs = globalBinDirsCache.get(cacheKey);
  if (cachedDirs && Date.now() - cachedDirs.at < GLOBAL_BIN_DIRS_TTL_MS) {
    return cachedDirs.dirs;
  }

  const dirs = [];
  const pushIf = (p) => {
    if (p && !dirs.includes(p)) dirs.push(p);
  };
  pushIf(env?.NVM_SYMLINK);
  pushIf(env?.NVM_HOME);
  pushIf(env?.NPM_CONFIG_PREFIX);
  pushIf(env?.FNM_MULTISHELL_PATH);
  pushIf(env?.PNPM_HOME);
  if (env?.VOLTA_HOME) pushIf(path.join(env.VOLTA_HOME, "bin"));

  const localAppData = env?.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const appData = env?.APPDATA || path.join(home, "AppData", "Roaming");

  if (platform === "win32") {
    pushIf(path.join(appData, "npm"));
    pushIf(path.join(localAppData, "Author Software", "nvm", ".nodejs"));
    const nvmInstalls = path.join(localAppData, "Author Software", "nvm", "installs");
    if (existsSync(nvmInstalls)) {
      try {
        const versions = readdirSync(nvmInstalls, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort((a, b) => b.localeCompare(a));
        for (const v of versions) pushIf(path.join(nvmInstalls, v));
      } catch {}
    }
    const roamingNvm = path.join(appData, "nvm");
    if (existsSync(roamingNvm)) {
      try {
        const versions = readdirSync(roamingNvm, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^v?\d/i.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => b.localeCompare(a));
        for (const v of versions) pushIf(path.join(roamingNvm, v));
      } catch {}
    }
    pushIf(path.join(localAppData, "Volta", "bin"));
    pushIf(path.join(localAppData, "pnpm"));
  } else {
    pushIf(path.join(home, ".npm-global", "bin"));
    if (String(env?.LOCALMCP_DISABLE_SYSTEM_NPM_PROBE || "") !== "1") {
      pushIf("/opt/homebrew/bin");
      pushIf("/usr/local/bin");
    }
    const nvmDir = env?.NVM_DIR || path.join(home, ".nvm");
    const nvmVersions = path.join(nvmDir, "versions", "node");
    if (existsSync(nvmVersions)) {
      try {
        const versions = readdirSync(nvmVersions, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort((a, b) => b.localeCompare(a));
        for (const v of versions) pushIf(path.join(nvmVersions, v, "bin"));
      } catch {}
    }
  }
  pushIf(path.join(home, ".local", "bin"));
  pushIf(path.join(home, ".cargo", "bin"));
  const ecoRoots = resolveEcosystemPlatformRoots({ env, home, platform });
  for (const p of ecoRoots.pipBinDirs || []) pushIf(p);
  for (const toolsRoot of ecoRoots.uvToolDirs || []) {
    if (!existsSync(toolsRoot)) continue;
    try {
      for (const pkg of readdirSync(toolsRoot, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        pushIf(path.join(toolsRoot, pkg.name, platform === "win32" ? "Scripts" : "bin"));
      }
    } catch {}
  }
  const filtered = dirs.filter((d) => existsSync(d));
  globalBinDirsCache.set(cacheKey, { at: Date.now(), dirs: filtered });
  if (globalBinDirsCache.size > 24) {
    const oldest = globalBinDirsCache.keys().next().value;
    if (oldest !== undefined) globalBinDirsCache.delete(oldest);
  }
  return filtered;
}

export function findExecutableViaEverything(
  filename,
  { env = process.env, home = os.homedir(), platform = PLATFORM, execSyncFn = execFileSync } = {}
) {
  if (platform !== "win32" || !filename) return "";
  if (String(env?.LOCALMCP_DISABLE_EVERYTHING_PROBE || "") === "1") return "";
  const cacheKey = `${filename}:${String(env?.LOCALMCP_EVERYTHING_SEARCH_SCRIPT || "")}`;
  const cached = everythingCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;

  const scriptPath =
    String(env?.LOCALMCP_EVERYTHING_SEARCH_SCRIPT || "").trim() ||
    path.join(home, ".codex", "skills", "everything-search", "scripts", "search.py");
  if (!existsSync(scriptPath)) {
    everythingCache.set(cacheKey, { at: Date.now(), value: "" });
    return "";
  }
  let found = "";
  try {
    const out = execSyncFn("python", [scriptPath, filename, "--limit", "5"], {
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = String(out || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && existsSync(l));
    found = lines.find((l) => path.basename(l).toLowerCase() === filename.toLowerCase()) || lines[0] || "";
  } catch {
    found = "";
  }
  everythingCache.set(cacheKey, { at: Date.now(), value: found });
  return found;
}

export function resolveExecutableWithOrigin(
  baseNames,
  extraCandidates = [],
  { env = process.env, home = os.homedir(), platform = PLATFORM, allowEverything = false, execSyncFn, engine = "" } = {}
) {
  const onPath = findExecutableOnPath(baseNames, { env, platform });
  if (onPath) return { path: onPath, onPath: true, source: "path" };

  for (const cand of extraCandidates) {
    if (cand && existsSync(cand)) return { path: cand, onPath: false, source: "known_dir" };
  }

  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const fallbackDirs = findNvmAndNpmGlobalDirs({ env, home, platform });
  for (const dir of fallbackDirs) {
    for (const base of baseNames) {
      for (const ext of exts) {
        const full = path.join(dir, base.endsWith(ext) ? base : `${base}${ext}`);
        if (existsSync(full)) return { path: full, onPath: false, source: "nvm_npm" };
      }
    }
  }

  const targetEngine = engine || inferEngineFromBinNames(baseNames);
  const bundledHits = findHostBundledExecutables(baseNames, {
    engine: targetEngine,
    platform,
    home,
    env,
  });
  if (bundledHits.length > 0) {
    const hit = bundledHits[0];
    return {
      path: hit.path,
      onPath: false,
      source: hit.source || "host_bundled",
      ...(hit.hostId ? { hostId: hit.hostId } : {}),
      ...(hit.hostLabel ? { hostLabel: hit.hostLabel } : {}),
      ...(hit.appDir ? { appDir: hit.appDir } : {}),
    };
  }

  if (allowEverything && baseNames.length > 0) {
    const targetName = platform === "win32" ? `${baseNames[0]}.exe` : baseNames[0];
    const ev = findExecutableViaEverything(targetName, { env, home, platform, execSyncFn });
    if (ev) return { path: ev, onPath: false, source: "everything" };
  }

  return { path: "", onPath: false, source: "none" };
}

function hasZCodeV2CredentialEntry(key, val) {
  const k = String(key || "").trim();
  if (!k) return false;
  if (/^zcodefeedbackclientid$/i.test(k) || /^oauth:active_provider$/i.test(k)) {
    return false;
  }
  if (/^oauth:[^:]+:(access_token|refresh_token|token)$/i.test(k)) {
    return hasCredentialValue(val);
  }
  if (/^(account-provider:|project-key-location:|bot:[^:]+:credential|zcodejwttoken)/i.test(k)) {
    return hasCredentialValue(val);
  }
  if (val && typeof val === "object") {
    return hasCredentialValue(val);
  }
  return false;
}

function inspectZCodeV2Dir({
  dir,
  providerConfigPathOverride = "",
  credentialsPathOverride = "",
} = {}) {
  const providerConfigPath = providerConfigPathOverride || path.join(dir, "provider_config.json");
  const credentialsPath = credentialsPathOverride || path.join(dir, "credentials.json");
  const configJsonPath = path.join(dir, "config.json");
  const settingJsonPath = path.join(dir, "setting.json");

  let foundAnyFile = false;
  let hasCred = false;
  let hasModel = false;

  const cfg = existsSync(providerConfigPath) ? readJsonSafe(providerConfigPath) : null;
  if (cfg && typeof cfg === "object") {
    foundAnyFile = true;
    const root = cfg.config && typeof cfg.config === "object" ? cfg.config : cfg;
    const disabledProviderIds = new Set();

    const providerRules = Array.isArray(root.providerConfigRules?.providerRules)
      ? root.providerConfigRules.providerRules
      : [];
    for (const rule of providerRules) {
      if (!rule || typeof rule !== "object") continue;
      if (rule.enabled === false) {
        if (rule.providerId) disabledProviderIds.add(rule.providerId);
        continue;
      }
      if (
        hasCredentialValue(rule.config?.access) ||
        hasCredentialValue(rule.config) ||
        hasCredentialValue(rule)
      ) {
        hasCred = true;
      }
    }

    const legacyProviders =
      cfg.providers && typeof cfg.providers === "object" ? Object.values(cfg.providers) : [];
    if (
      legacyProviders.some(
        (p) =>
          p &&
          typeof p === "object" &&
          p.enabled !== false &&
          Boolean(
            hasNonEmptyString(p.apiKey) ||
              hasNonEmptyString(p.api_key) ||
              hasNonEmptyString(p.token) ||
              hasNonEmptyString(p.accessToken) ||
              hasNonEmptyString(p.authToken) ||
              p.loggedIn
          )
      )
    ) {
      hasCred = true;
    }

    const sel = root.defaultModelSelection || cfg.defaultModelSelection;
    if (
      Boolean(
        sel?.providerId ||
          sel?.provider ||
          sel?.modelId ||
          sel?.model ||
          cfg.defaultModel ||
          cfg.model
      )
    ) {
      hasModel = true;
    }

    if (!hasModel) {
      const modelRules = [
        ...(Array.isArray(root.modelConfigRules?.providerModelRules)
          ? root.modelConfigRules.providerModelRules
          : []),
        ...(Array.isArray(root.modelConfigRules?.manualProviderModelRules)
          ? root.modelConfigRules.manualProviderModelRules
          : []),
      ];
      if (
        modelRules.some(
          (m) =>
            m &&
            typeof m === "object" &&
            m.enabled !== false &&
            m.config?.enabled !== false &&
            (!m.providerId || !disabledProviderIds.has(m.providerId))
        )
      ) {
        hasModel = true;
      }
    }
  }

  const creds = existsSync(credentialsPath) ? readJsonSafe(credentialsPath) : null;
  if (creds && typeof creds === "object") {
    foundAnyFile = true;
    if (Object.entries(creds).some(([k, v]) => hasZCodeV2CredentialEntry(k, v))) {
      hasCred = true;
    }
  }

  const v2Config = existsSync(configJsonPath) ? readJsonSafe(configJsonPath) : null;
  if (v2Config && typeof v2Config === "object") {
    foundAnyFile = true;
    const providerEntries =
      v2Config.provider && typeof v2Config.provider === "object" ? Object.entries(v2Config.provider) : [];
    for (const [providerKey, p] of providerEntries) {
      if (!p || typeof p !== "object" || p.enabled === false) continue;
      const rawKey = p.options?.apiKey || p.options?.api_key || p.apiKey || "";
      if (hasNonEmptyString(rawKey)) {
        hasCred = true;
        if (
          (p.models && typeof p.models === "object" && Object.keys(p.models).length > 0) ||
          (/^builtin:(?:bigmodel|zai)-coding-plan$/i.test(providerKey) && !String(rawKey).trim().startsWith("enc:"))
        ) {
          hasModel = true;
        }
      }
    }
  }

  const setting = existsSync(settingJsonPath) ? readJsonSafe(settingJsonPath) : null;
  if (!hasModel && hasCred && setting && typeof setting === "object") {
    const familyKeys = setting.modelProviderFamilySelectedKeys;
    if (familyKeys && typeof familyKeys === "object" && Object.keys(familyKeys).length > 0) {
      hasModel = true;
    }
  }

  return { foundAnyFile, hasCred, hasModel };
}

function inspectZCodeLegacyCliDir(dir) {
  const providerConfigPath = path.join(dir, "provider_config.json");
  const authPath = path.join(dir, "auth.json");
  let foundAnyFile = false;
  let hasCred = false;
  let hasModel = false;

  const cfg = existsSync(providerConfigPath) ? readJsonSafe(providerConfigPath) : null;
  if (cfg && typeof cfg === "object") {
    foundAnyFile = true;
    if (
      Boolean(
        cfg.defaultModelSelection?.provider ||
          cfg.defaultModelSelection?.providerId ||
          cfg.defaultModelSelection?.model ||
          cfg.defaultModelSelection?.modelId ||
          cfg.defaultModel ||
          cfg.model
      )
    ) {
      hasModel = true;
    }
    const providers = cfg.providers && typeof cfg.providers === "object" ? Object.values(cfg.providers) : [];
    if (
      providers.some(
        (p) =>
          p &&
          typeof p === "object" &&
          p.enabled !== false &&
          Boolean(
            hasNonEmptyString(p.apiKey) ||
              hasNonEmptyString(p.api_key) ||
              hasNonEmptyString(p.token) ||
              hasNonEmptyString(p.accessToken) ||
              hasNonEmptyString(p.authToken) ||
              p.loggedIn
          )
      )
    ) {
      hasCred = true;
    }
  }

  const authData = existsSync(authPath) ? readJsonSafe(authPath) : null;
  if (authData && typeof authData === "object") {
    foundAnyFile = true;
    if (Object.values(authData).some((v) => hasCredentialValue(v))) {
      hasCred = true;
    }
  }

  return { foundAnyFile, hasCred, hasModel };
}

export function inspectZCodeCliAuth({ home = os.homedir(), env = process.env } = {}) {
  if (
    hasNonEmptyString(env?.ZHIPU_API_KEY) ||
    hasNonEmptyString(env?.GLM_API_KEY) ||
    hasNonEmptyString(env?.BIGMODEL_API_KEY)
  ) {
    return { configured: true, loggedIn: true, reason: "env_api_key" };
  }

  const baseDir = env?.ZCODE_DATA_BASE_DIR?.trim() ? resolveUserPath(env.ZCODE_DATA_BASE_DIR, home) : home;
  const v2OverrideCfg = env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim()
    ? resolveUserPath(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, home)
    : "";
  const v2OverrideCred = env?.ZCODE_CREDENTIALS_FILE?.trim()
    ? resolveUserPath(env.ZCODE_CREDENTIALS_FILE, home)
    : "";

  const v2Res = inspectZCodeV2Dir({
    dir: path.join(baseDir, ".zcode", "v2"),
    providerConfigPathOverride: v2OverrideCfg,
    credentialsPathOverride: v2OverrideCred,
  });

  let foundAnyFile = v2Res.foundAnyFile;
  let hasCred = v2Res.hasCred;
  let hasModel = v2Res.hasModel;

  if (!hasCred || !hasModel) {
    const runnerRes = inspectZCodeV2Dir({
      dir: path.join(baseDir, ".zcode", "runner-home", ".zcode", "v2"),
    });
    foundAnyFile = foundAnyFile || runnerRes.foundAnyFile;
    hasCred = hasCred || runnerRes.hasCred;
    hasModel = hasModel || runnerRes.hasModel;
  }

  if (!hasCred || !hasModel) {
    const cliRes = inspectZCodeLegacyCliDir(path.join(baseDir, ".zcode", "cli"));
    foundAnyFile = foundAnyFile || cliRes.foundAnyFile;
    hasCred = hasCred || cliRes.hasCred;
    hasModel = hasModel || cliRes.hasModel;
  }

  if (!foundAnyFile) {
    return { configured: false, loggedIn: false, reason: "missing_provider_config" };
  }
  if (!hasCred) {
    return { configured: hasModel, loggedIn: false, reason: "missing_credentials" };
  }
  if (!hasModel) {
    return { configured: false, loggedIn: true, reason: "missing_default_model" };
  }
  return { configured: true, loggedIn: true, reason: "ok" };
}

function skipInlineWs(src, pos) {
  while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
  return pos;
}

function skipWsAndComments(src, pos) {
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos += 1;
    } else if (ch === "#") {
      while (pos < src.length && src[pos] !== "\n") pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function skipToLineEnd(src, pos) {
  while (pos < src.length && src[pos] !== "\n") pos += 1;
  return pos;
}

function consumeTomlLineEnding(src, pos) {
  if (src[pos] === "\r" && src[pos + 1] === "\n") return pos + 2;
  if (src[pos] === "\n") return pos + 1;
  return pos;
}

function decodeTomlEscape(src, pos, multiline = false) {
  if (pos >= src.length) return { ok: false, pos };
  const esc = src[pos];
  if (multiline && (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")) {
    let p = skipInlineWs(src, pos);
    if (src[p] === "\r" || src[p] === "\n") {
      while (p < src.length && (src[p] === " " || src[p] === "\t" || src[p] === "\r" || src[p] === "\n")) p += 1;
      return { ok: true, value: "", pos: p };
    }
  }
  const simple = { '"': '"', "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", e: "\x1b" };
  if (esc in simple) return { ok: true, value: simple[esc], pos: pos + 1 };
  if (esc === "u" || esc === "U") {
    const len = esc === "u" ? 4 : 8;
    const hex = src.slice(pos + 1, pos + 1 + len);
    if (hex.length === len && /^[0-9a-fA-F]+$/.test(hex)) {
      const cp = Number.parseInt(hex, 16);
      if (cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return { ok: true, value: String.fromCodePoint(cp), pos: pos + 1 + len };
      }
    }
  }
  return { ok: false, pos: pos + 1 };
}

function readTomlBasicString(src, pos, allowMultiline = true) {
  if (allowMultiline && src.startsWith('"""', pos)) {
    let p = consumeTomlLineEnding(src, pos + 3);
    let out = "";
    let ok = true;
    while (p < src.length) {
      if (src.startsWith('"""', p)) {
        let quotes = 0;
        while (src[p + quotes] === '"' && quotes < 5) quotes += 1;
        out += '"'.repeat(quotes - 3);
        return { ok, value: out, pos: p + quotes };
      }
      if (src[p] === "\\") {
        const d = decodeTomlEscape(src, p + 1, true);
        if (!d.ok) ok = false;
        else out += d.value;
        p = d.pos;
      } else {
        out += src[p];
        p += 1;
      }
    }
    return { ok: false, value: out, pos: p };
  }
  let p = pos + 1;
  let out = "";
  let ok = true;
  while (p < src.length) {
    const ch = src[p];
    if (ch === '"') return { ok, value: out, pos: p + 1 };
    if (ch === "\r" || ch === "\n") return { ok: false, value: out, pos: p };
    if (ch === "\\") {
      const d = decodeTomlEscape(src, p + 1, false);
      if (!d.ok) ok = false;
      else out += d.value;
      p = d.pos;
    } else {
      out += ch;
      p += 1;
    }
  }
  return { ok: false, value: out, pos: p };
}

function readTomlLiteralString(src, pos, allowMultiline = true) {
  if (allowMultiline && src.startsWith("'''", pos)) {
    let p = consumeTomlLineEnding(src, pos + 3);
    let out = "";
    while (p < src.length) {
      if (src.startsWith("'''", p)) {
        let quotes = 0;
        while (src[p + quotes] === "'" && quotes < 5) quotes += 1;
        out += "'".repeat(quotes - 3);
        return { ok: true, value: out, pos: p + quotes };
      }
      out += src[p];
      p += 1;
    }
    return { ok: false, value: out, pos: p };
  }
  let p = pos + 1;
  let out = "";
  while (p < src.length) {
    const ch = src[p];
    if (ch === "'") return { ok: true, value: out, pos: p + 1 };
    if (ch === "\r" || ch === "\n") return { ok: false, value: out, pos: p };
    out += ch;
    p += 1;
  }
  return { ok: false, value: out, pos: p };
}

function readTomlKeyPath(src, pos) {
  const parts = [];
  let p = skipInlineWs(src, pos);
  while (p < src.length) {
    let seg = null;
    if (src[p] === '"' && !src.startsWith('"""', p)) {
      seg = readTomlBasicString(src, p, false);
    } else if (src[p] === "'" && !src.startsWith("'''", p)) {
      seg = readTomlLiteralString(src, p, false);
    } else {
      const start = p;
      while (p < src.length && /[A-Za-z0-9_-]/.test(src[p])) p += 1;
      if (p > start) seg = { ok: true, value: src.slice(start, p), pos: p };
    }
    if (!seg || !seg.ok) return { ok: false, parts, pos: seg ? seg.pos : p };
    parts.push(seg.value);
    p = skipInlineWs(src, seg.pos);
    if (src[p] !== ".") break;
    p = skipInlineWs(src, p + 1);
  }
  return { ok: parts.length > 0, parts, pos: p };
}

function skipTomlArray(src, pos) {
  let p = pos + 1;
  let depth = 1;
  while (p < src.length && depth > 0) {
    const ch = src[p];
    if (ch === "#") {
      p = skipToLineEnd(src, p);
    } else if (ch === '"') {
      p = readTomlBasicString(src, p, true).pos;
    } else if (ch === "'") {
      p = readTomlLiteralString(src, p, true).pos;
    } else if (ch === "[") {
      depth += 1;
      p += 1;
    } else if (ch === "]") {
      depth -= 1;
      p += 1;
    } else {
      p += 1;
    }
  }
  return p;
}

function parseTomlValue(src, pos, ensureSection, targetPath) {
  let p = skipInlineWs(src, pos);
  const ch = src[p];
  if (ch === '"') {
    const str = readTomlBasicString(src, p, true);
    return { kind: str.ok ? "string" : "invalid", value: str.value, pos: str.pos };
  }
  if (ch === "'") {
    const str = readTomlLiteralString(src, p, true);
    return { kind: str.ok ? "string" : "invalid", value: str.value, pos: str.pos };
  }
  if (ch === "[") {
    return { kind: "other", pos: skipTomlArray(src, p) };
  }
  if (ch === "{") {
    p = skipWsAndComments(src, p + 1);
    while (p < src.length && src[p] !== "}") {
      const keyRes = readTomlKeyPath(src, p);
      if (!keyRes.ok) {
        p = skipToLineEnd(src, keyRes.pos);
        break;
      }
      p = skipInlineWs(src, keyRes.pos);
      if (src[p] !== "=") {
        p = skipToLineEnd(src, p);
        break;
      }
      const subPath = targetPath ? [...targetPath, ...keyRes.parts.slice(0, -1)] : null;
      const leaf = keyRes.parts[keyRes.parts.length - 1];
      const val = parseTomlValue(src, p + 1, ensureSection, subPath ? [...subPath, leaf] : null);
      if (subPath && val.kind === "string") {
        ensureSection(subPath).set(leaf, val.value);
      } else if (subPath && val.kind === "other") {
        ensureSection(subPath).delete(leaf);
      }
      p = skipWsAndComments(src, val.pos);
      if (src[p] === ",") {
        p = skipWsAndComments(src, p + 1);
        continue;
      }
      if (src[p] === "}") break;
      p = skipToLineEnd(src, p);
      break;
    }
    return { kind: "table", pos: src[p] === "}" ? p + 1 : p };
  }
  while (p < src.length && !/[\r\n#,\}\]]/.test(src[p])) p += 1;
  return { kind: "other", pos: p };
}

// Read only scalar strings needed for Codex auth; never execute config or the CLI.
function readCodexProviderConfig(codexHome) {
  const sections = new Map([["[]", new Map()]]);
  const ensureSection = (parts) => {
    const key = JSON.stringify(parts);
    let map = sections.get(key);
    if (!map) {
      map = new Map();
      sections.set(key, map);
    }
    return map;
  };
  try {
    const src = readTextSafe(path.join(codexHome, "config.toml"));
    let currentPath = [];
    let pos = 0;
    while (pos < src.length) {
      pos = skipWsAndComments(src, pos);
      if (pos >= src.length) break;
      const startPos = pos;
      if (src[pos] === "[") {
        const isArray = src[pos + 1] === "[";
        const keyRes = readTomlKeyPath(src, pos + (isArray ? 2 : 1));
        let p = skipInlineWs(src, keyRes.pos);
        const closed = isArray ? src.startsWith("]]", p) : src[p] === "]";
        if (closed) p += isArray ? 2 : 1;
        p = skipInlineWs(src, p);
        const atLineEnd = p >= src.length || src[p] === "\r" || src[p] === "\n" || src[p] === "#";
        if (keyRes.ok && closed && atLineEnd) {
          currentPath = isArray ? null : keyRes.parts;
          if (!isArray) ensureSection(currentPath);
          pos = skipToLineEnd(src, p);
        } else {
          // Skip malformed headers safely without tainting preceding/following sections.
          currentPath = null;
          pos = skipToLineEnd(src, p);
        }
        continue;
      }
      const keyRes = readTomlKeyPath(src, pos);
      const eqPos = skipInlineWs(src, keyRes.pos);
      if (!keyRes.ok || src[eqPos] !== "=") {
        pos = skipToLineEnd(src, Math.max(pos + 1, eqPos));
        continue;
      }
      const prefix = keyRes.parts.slice(0, -1);
      const leaf = keyRes.parts[keyRes.parts.length - 1];
      const targetPath = currentPath === null ? null : [...currentPath, ...prefix];
      const val = parseTomlValue(src, eqPos + 1, ensureSection, targetPath ? [...targetPath, leaf] : null);
      const afterVal = skipInlineWs(src, val.pos);
      const valAtLineEnd = afterVal >= src.length || src[afterVal] === "\r" || src[afterVal] === "\n" || src[afterVal] === "#";
      if (targetPath && valAtLineEnd) {
        if (val.kind === "string") {
          ensureSection(targetPath).set(leaf, val.value);
        } else if (val.kind === "other") {
          ensureSection(targetPath).delete(leaf);
        }
      }
      pos = skipToLineEnd(src, afterVal);
      if (pos === startPos) pos += 1;
    }
    const root = sections.get("[]");
    const profileName = root.get("profile");
    const profile = typeof profileName === "string" ? sections.get(JSON.stringify(["profiles", profileName])) : null;
    const provider = profile?.get("model_provider") ?? root.get("model_provider");
    return typeof provider === "string" && provider ? sections.get(JSON.stringify(["model_providers", provider])) || null : null;
  } catch {
    return null;
  }
}

export function inspectCodexAuth({ home = os.homedir(), env = process.env } = {}) {
  if (hasNonEmptyString(env?.OPENAI_API_KEY) || hasNonEmptyString(env?.CODEX_API_KEY)) {
    return { loggedIn: true, reason: "env_api_key" };
  }
  const codexHome = env?.CODEX_HOME?.trim()
    ? resolveUserPath(env.CODEX_HOME, home)
    : path.join(home, ".codex");
  const authPath = path.join(codexHome, "auth.json");
  const auth = existsSync(authPath) ? readJsonSafe(authPath) : null;
  if (auth && typeof auth === "object") {
    if (
      hasNonEmptyString(auth.OPENAI_API_KEY) ||
      hasNonEmptyString(auth.CODEX_API_KEY) ||
      hasNonEmptyString(auth.apiKey) ||
      hasNonEmptyString(auth.token) ||
      hasNonEmptyString(auth.accessToken) ||
      hasNonEmptyString(auth.tokens?.access_token) ||
      hasNonEmptyString(auth.tokens?.refresh_token) ||
      hasNonEmptyString(auth.tokens?.id_token)
    ) {
      return { loggedIn: true, reason: "auth_json" };
    }
  }
  const provider = readCodexProviderConfig(codexHome);
  if (hasNonEmptyString(provider?.get("experimental_bearer_token"))) {
    return { loggedIn: true, reason: "provider_bearer_token" };
  }
  const envKey = provider?.get("env_key");
  if (hasNonEmptyString(envKey) && hasNonEmptyString(env?.[envKey])) {
    return { loggedIn: true, reason: "provider_env_key" };
  }
  return { loggedIn: false, reason: "no_credentials" };
}

const DSH_KNOWN_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "OPENCODE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "AI_GATEWAY_API_KEY",
  "HF_TOKEN",
];

function stripYamlScalarQuotes(rawValue) {
  const s = String(rawValue || "").trim();
  if (!s || s === "null" || s === "~" || s === "{}" || s === "[]") return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  const commentIdx = s.indexOf(" #");
  const cleaned = (commentIdx !== -1 ? s.slice(0, commentIdx) : s).trim();
  if (!cleaned || cleaned === "null" || cleaned === "~") return "";
  return cleaned;
}

function collectDshProfileEnvNames(resolvedDshHome) {
  const names = new Set(DSH_KNOWN_ENV_KEYS);
  for (const prof of ["headless", "desktop", "web"]) {
    const patchPath = path.join(resolvedDshHome, "profiles", prof, "cordis.patch.yml");
    const raw = existsSync(patchPath) ? readTextSafe(patchPath) : "";
    if (!raw) continue;
    const re = /^\s*apiKeyEnv\s*:\s*(.+)$/gm;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const envName = stripYamlScalarQuotes(m[1]);
      if (envName && /^[A-Z0-9_]+$/i.test(envName)) {
        names.add(envName);
      }
    }
  }
  return Array.from(names);
}

function parseDotEnvHasAnyKey(dotenvPath, allowedKeys) {
  const raw = existsSync(dotenvPath) ? readTextSafe(dotenvPath) : "";
  if (!raw) return false;
  const allowSet = new Set(allowedKeys);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, "");
    const val = stripYamlScalarQuotes(trimmed.slice(eq + 1));
    if (val && (allowSet.has(key) || /_(?:API_KEY|TOKEN)$/i.test(key))) {
      return true;
    }
  }
  return false;
}

export function inspectDshAuth({ home = os.homedir(), env = process.env, dshHome } = {}) {
  const resolvedDshHome = dshHome
    ? resolveUserPath(dshHome, home)
    : env?.DSH_HOME?.trim()
    ? resolveUserPath(env.DSH_HOME, home)
    : path.join(home, ".dsh");

  const candidateEnvKeys = collectDshProfileEnvNames(resolvedDshHome);
  for (const k of candidateEnvKeys) {
    if (hasNonEmptyString(env?.[k])) {
      return { loggedIn: true, reason: "env_api_key" };
    }
  }

  const credsYamlPath = path.join(resolvedDshHome, ".credentials.yaml");
  const rawYaml = existsSync(credsYamlPath) ? readTextSafe(credsYamlPath) : "";
  if (rawYaml) {
    const envNameSet = new Set(candidateEnvKeys);
    let inDeepseekAccount = false;
    let accountIndent = 0;
    for (const rawLine of rawYaml.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = rawLine.length - rawLine.trimStart().length;

      if (inDeepseekAccount && indent <= accountIndent) {
        inDeepseekAccount = false;
      }

      const m = trimmed.match(/^(['"]?)([^:'"]+)\1\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[2].trim();
      const val = stripYamlScalarQuotes(m[3]);

      if (/^deepseek-account(?:-platform)?\/default$/i.test(key)) {
        inDeepseekAccount = true;
        accountIndent = indent;
        continue;
      }
      if (inDeepseekAccount && key === "token" && val) {
        return { loggedIn: true, reason: "credentials_yaml_account" };
      }
      if (val && (envNameSet.has(key) || /^[A-Z0-9_]+_(?:API_KEY|TOKEN)$/.test(key))) {
        return { loggedIn: true, reason: "credentials_yaml_key" };
      }
    }
  }

  if (parseDotEnvHasAnyKey(path.join(resolvedDshHome, ".env"), candidateEnvKeys)) {
    return { loggedIn: true, reason: "dotenv_file" };
  }

  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectPiAuth({ home = os.homedir(), env = process.env } = {}) {
  const envKeys = [
    "PI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "GROQ_API_KEY",
    "DEEPSEEK_API_KEY",
    "MISTRAL_API_KEY",
    "XAI_API_KEY",
  ];
  for (const k of envKeys) {
    if (hasNonEmptyString(env?.[k])) {
      return { loggedIn: true, reason: `env:${k}` };
    }
  }
  const piDir = path.join(home, ".pi");
  for (const rel of [
    ["agent", "auth.json"],
    ["auth.json"],
    ["agent", "models.json"],
    ["agent", "settings.json"],
  ]) {
    const parsed = readJsonSafe(path.join(piDir, ...rel));
    if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
      if (rel[rel.length - 1] === "auth.json") {
        if (Object.values(parsed).some((v) => hasCredentialValue(v))) {
          return { loggedIn: true, reason: rel.join("/") };
        }
      } else if (parsed.providers && typeof parsed.providers === "object" && Object.keys(parsed.providers).length > 0) {
        return { loggedIn: true, reason: rel.join("/") };
      } else if (hasNonEmptyString(parsed.defaultProvider) || hasNonEmptyString(parsed.defaultModel)) {
        return { loggedIn: true, reason: rel.join("/") };
      }
    }
  }
  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectWorkBuddyAuth({ home = os.homedir(), env = process.env, platform = PLATFORM } = {}) {
  if (hasNonEmptyString(env?.CODEBUDDY_AUTH_TOKEN)) {
    return { loggedIn: true, reason: "env_auth_token" };
  }
  const apiKeyDisabled = String(env?.CODEBUDDY_API_KEY_DISABLED || "") === "1";
  if (!apiKeyDisabled && (hasNonEmptyString(env?.CODEBUDDY_API_KEY) || hasNonEmptyString(env?.WORKBUDDY_API_KEY))) {
    return { loggedIn: true, reason: "env_api_key" };
  }

  const helperDisabled = String(env?.CODEBUDDY_API_KEY_HELPER_DISABLED || "") === "1";
  for (const dirName of [".codebuddy", ".workbuddy"]) {
    const settings = readJsonSafe(path.join(home, dirName, "settings.json"));
    if (!settings || typeof settings !== "object") continue;
    if (!helperDisabled && hasNonEmptyString(settings.apiKeyHelper)) {
      return { loggedIn: true, reason: "settings_api_key_helper" };
    }
    if (
      hasNonEmptyString(settings.env?.CODEBUDDY_AUTH_TOKEN) ||
      (!apiKeyDisabled &&
        (hasNonEmptyString(settings.env?.CODEBUDDY_API_KEY) ||
          hasNonEmptyString(settings.env?.WORKBUDDY_API_KEY)))
    ) {
      return { loggedIn: true, reason: "settings_env" };
    }
  }

  const extBaseCandidates = [];
  if (platform === "win32") {
    if (hasNonEmptyString(env?.LOCALAPPDATA)) {
      extBaseCandidates.push(path.join(env.LOCALAPPDATA, "CodeBuddyExtension"));
    }
    extBaseCandidates.push(path.join(home, "AppData", "Local", "CodeBuddyExtension"));
  } else if (platform === "darwin") {
    extBaseCandidates.push(path.join(home, "Library", "Application Support", "CodeBuddyExtension"));
  } else {
    if (hasNonEmptyString(env?.XDG_DATA_HOME)) {
      extBaseCandidates.push(path.join(env.XDG_DATA_HOME, "CodeBuddyExtension"));
    }
    extBaseCandidates.push(path.join(home, ".local", "share", "CodeBuddyExtension"));
  }

  const seenDirs = new Set();
  for (const base of extBaseCandidates) {
    if (!base) continue;
    const authDir = path.join(base, "Data", "Public", "auth");
    if (seenDirs.has(authDir) || !existsSync(authDir)) continue;
    seenDirs.add(authDir);
    let files = [];
    try {
      const entries = readdirSync(authDir).filter((n) => n.endsWith(".info"));
      const preferred = ["Tencent-Cloud.coding-copilot.info", "workbuddy-desktop.info"];
      files = [
        ...preferred.filter((p) => entries.includes(p)),
        ...entries.filter((e) => !preferred.includes(e)),
      ];
    } catch {
      files = [];
    }
    for (const fname of files) {
      const infoPath = path.join(authDir, fname);
      if (existsSync(`${infoPath}.logged-out`)) continue;
      const data = readJsonSafe(infoPath);
      if (!data || typeof data !== "object") continue;
      if (
        hasCredentialValue(data.auth?.accessToken) ||
        hasCredentialValue(data.auth?.token) ||
        hasCredentialValue(data.auth?.refreshToken) ||
        (hasNonEmptyString(data.account?.uid) && Array.isArray(data.accounts) && data.accounts.length > 0)
      ) {
        return { loggedIn: true, reason: "extension_auth_info" };
      }
    }
  }

  for (const dirName of [".codebuddy", ".workbuddy"]) {
    const authData = readJsonSafe(path.join(home, dirName, "auth.json"));
    if (authData && typeof authData === "object" && Object.values(authData).some((v) => hasCredentialValue(v))) {
      return { loggedIn: true, reason: "auth_json" };
    }
  }

  return { loggedIn: false, reason: "no_credentials" };
}

const OPENCODE_ENV_KEYS = [
  "OPENCODE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZHIPU_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "AZURE_OPENAI_API_KEY",
];

function inspectOpenCodeDbAccount(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return false;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return false;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    for (const sql of [
      "SELECT 1 AS ok FROM control_account WHERE active = 1 LIMIT 1",
      "SELECT 1 AS ok FROM account LIMIT 1",
      "SELECT 1 AS ok FROM credential LIMIT 1",
    ]) {
      try {
        const row = db.prepare(sql).get();
        if (row) return true;
      } catch {}
    }
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return false;
}

export function inspectOpenCodeAuth({ home = os.homedir(), env = process.env, platform = PLATFORM } = {}) {
  for (const key of OPENCODE_ENV_KEYS) {
    if (hasNonEmptyString(env?.[key])) {
      return { loggedIn: true, reason: "env_api_key" };
    }
  }

  const locations = discoverOpenCodeLocations({ platform, home, env });
  for (const loc of locations) {
    if (!loc.authPath || !existsSync(loc.authPath)) continue;
    const authData = readJsonSafe(loc.authPath);
    if (authData && typeof authData === "object" && Object.values(authData).some((v) => hasCredentialValue(v))) {
      return { loggedIn: true, reason: "auth_json", ...(loc.hostId ? { hostId: loc.hostId } : {}) };
    }
  }

  const cfgCandidates = [];
  if (env?.OPENCODE_CONFIG?.trim()) {
    cfgCandidates.push({ path: resolveUserPath(env.OPENCODE_CONFIG, home), hostId: "" });
  }
  for (const loc of locations) {
    for (const p of loc.configPaths || []) {
      cfgCandidates.push({ path: p, hostId: loc.hostId || "" });
    }
  }
  for (const cfgItem of cfgCandidates) {
    if (!existsSync(cfgItem.path)) continue;
    const cfg = readJsonSafe(cfgItem.path);
    if (cfg && typeof cfg === "object" && cfg.provider && typeof cfg.provider === "object") {
      const hasInlineKey = Object.values(cfg.provider).some(
        (p) => p && typeof p === "object" && (hasNonEmptyString(p.options?.apiKey) || hasNonEmptyString(p.apiKey))
      );
      if (hasInlineKey) {
        return { loggedIn: true, reason: "opencode_config", ...(cfgItem.hostId ? { hostId: cfgItem.hostId } : {}) };
      }
    }
  }

  for (const loc of locations) {
    if (loc.hasDb && inspectOpenCodeDbAccount(loc.dbPath)) {
      return { loggedIn: true, reason: "opencode_db_account", ...(loc.hostId ? { hostId: loc.hostId } : {}) };
    }
  }

  for (const loc of locations) {
    if (loc.hostLoggedIn) {
      return {
        loggedIn: true,
        reason: loc.hostAuthReason || "host_hub_config",
        ...(loc.hostId ? { hostId: loc.hostId } : {}),
      };
    }
  }

  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectGeminiAuth({ home = os.homedir(), env = process.env } = {}) {
  if (
    hasNonEmptyString(env?.GEMINI_API_KEY) ||
    hasNonEmptyString(env?.GOOGLE_API_KEY) ||
    hasNonEmptyString(env?.GOOGLE_APPLICATION_CREDENTIALS) ||
    (String(env?.GOOGLE_GENAI_USE_VERTEXAI || "").toLowerCase() === "true" &&
      hasNonEmptyString(env?.GOOGLE_CLOUD_PROJECT))
  ) {
    return { loggedIn: true, reason: "env_api_key" };
  }

  const geminiDir = path.join(home, ".gemini");
  const oauthCreds = readJsonSafe(path.join(geminiDir, "oauth_creds.json"));
  if (
    oauthCreds &&
    typeof oauthCreds === "object" &&
    (hasNonEmptyString(oauthCreds.access_token) ||
      hasNonEmptyString(oauthCreds.refresh_token) ||
      hasNonEmptyString(oauthCreds.id_token))
  ) {
    return { loggedIn: true, reason: "oauth_creds" };
  }

  const accounts = readJsonSafe(path.join(geminiDir, "google_accounts.json"));
  if (accounts && typeof accounts === "object" && hasNonEmptyString(accounts.active)) {
    return { loggedIn: true, reason: "google_accounts" };
  }

  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectClaudeAuth({
  bin = "",
  home = os.homedir(),
  env = process.env,
  authStatusFn,
  skipLiveAuthCommand = false,
} = {}) {
  if (env?.ANTHROPIC_API_KEY || env?.ANTHROPIC_AUTH_TOKEN) {
    return { loggedIn: true, reason: "env_api_key" };
  }
  const settingsPath = path.join(home, ".claude", "settings.json");
  const settings = existsSync(settingsPath) ? readJsonSafe(settingsPath) : null;
  if (
    settings?.env?.ANTHROPIC_API_KEY ||
    settings?.env?.ANTHROPIC_AUTH_TOKEN ||
    settings?.apiKeyHelper
  ) {
    return { loggedIn: true, reason: "settings_json" };
  }
  const credsPath = path.join(home, ".claude", ".credentials.json");
  const creds = existsSync(credsPath) ? readJsonSafe(credsPath) : null;
  if (creds && typeof creds === "object" && Object.keys(creds).length > 0) {
    return { loggedIn: true, reason: "credentials_file" };
  }

  if (typeof authStatusFn === "function") {
    try {
      const res = authStatusFn(bin);
      if (res && typeof res === "object") {
        return { loggedIn: Boolean(res.loggedIn), reason: res.loggedIn ? "auth_status" : "not_logged_in" };
      }
    } catch {
      return { loggedIn: false, reason: "auth_status_error" };
    }
  }

  if (!bin || skipLiveAuthCommand) {
    return { loggedIn: false, reason: "no_credentials" };
  }

  const cached = authStatusCache.get(bin);
  if (cached && Date.now() - cached.at < 15_000) return cached.value;

  let result = { loggedIn: false, reason: "auth_status_unknown" };
  try {
    const out = execFileSync(bin, ["auth", "status"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const parsed = JSON.parse(String(out || "").trim());
    result = { loggedIn: Boolean(parsed?.loggedIn), reason: parsed?.loggedIn ? "auth_status" : "not_logged_in" };
  } catch {
    result = { loggedIn: false, reason: "auth_status_failed" };
  }
  authStatusCache.set(bin, { at: Date.now(), value: result });
  return result;
}

export function inspectHermesAuth({ home = os.homedir(), env = process.env } = {}) {
  const hermesDir = path.join(home, ".hermes");
  if (hasNonEmptyString(env?.OPENROUTER_API_KEY) || hasNonEmptyString(env?.OPENAI_API_KEY) || hasNonEmptyString(env?.ANTHROPIC_API_KEY)) {
    return { loggedIn: true, reason: "env_api_key" };
  }
  if (parseDotEnvHasAnyKey(path.join(hermesDir, ".env"), ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "HERMES_API_KEY"])) {
    return { loggedIn: true, reason: "hermes_dotenv" };
  }
  const authJson = readJsonSafe(path.join(hermesDir, "auth.json"));
  if (authJson && typeof authJson === "object" && Object.values(authJson).some((v) => hasCredentialValue(v))) {
    return { loggedIn: true, reason: "auth_json" };
  }
  if (existsSync(path.join(hermesDir, "config.yaml")) || existsSync(path.join(hermesDir, "state.db"))) {
    return { loggedIn: true, reason: "hermes_configured" };
  }
  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectOpenClawAuth({ home = os.homedir(), env = process.env } = {}) {
  if (hasNonEmptyString(env?.OPENCLAW_GATEWAY_TOKEN) || hasNonEmptyString(env?.OPENCLAW_API_KEY)) {
    return { loggedIn: true, reason: "env_token" };
  }
  for (const rel of [".openclaw", ".moltbot", ".clawdbot"]) {
    const base = path.join(home, rel);
    if (!existsSync(base)) continue;
    for (const cfgName of ["openclaw.json", "moltbot.json", "clawdbot.json"]) {
      const cfg = readJsonSafe(path.join(base, cfgName));
      if (cfg && typeof cfg === "object" && Object.keys(cfg).length > 0) {
        return { loggedIn: true, reason: cfgName };
      }
    }
    if (existsSync(path.join(base, "agents"))) {
      return { loggedIn: true, reason: "openclaw_agents_store" };
    }
  }
  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectFactoryAuth({ home = os.homedir(), env = process.env } = {}) {
  if (hasNonEmptyString(env?.FACTORY_API_KEY) || hasNonEmptyString(env?.DROID_API_KEY)) {
    return { loggedIn: true, reason: "env_api_key" };
  }
  const facDir = path.join(home, ".factory");
  for (const rel of ["auth.v2.keyring", "auth.json", "settings.json"]) {
    if (existsSync(path.join(facDir, rel))) {
      return { loggedIn: true, reason: rel };
    }
  }
  return { loggedIn: false, reason: "no_credentials" };
}

export function inspectAccioAuth({ home = os.homedir() } = {}) {
  const accRoot = path.join(home, ".accio", "accounts");
  if (!existsSync(accRoot)) return { loggedIn: false, reason: "no_accounts" };
  try {
    const dirs = readdirSync(accRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (dirs.length > 0) return { loggedIn: true, reason: "accio_account_dir" };
  } catch {}
  return { loggedIn: false, reason: "no_accounts" };
}

const LIVE_NATIVE_TRANSPORTS = new Set([
  "agentapi",
  "antigravity_agentapi",
  "dsh_http",
  "opencode_http",
  "zcode_inbox",
  "claude_inbox",
  "ecosystem_inbox",
  "accio_gateway",
  "openclaw_gateway",
  "moonclaw_gateway",
]);

const LIVE_NON_CLI_TRANSPORTS = new Set([
  ...LIVE_NATIVE_TRANSPORTS,
  "cua_ui",
]);

const BLOCKING_ISSUES = new Set([
  ISSUE_CODES.NOT_INSTALLED,
  ISSUE_CODES.NOT_LOGGED_IN,
  ISSUE_CODES.NOT_CONFIGURED,
  ISSUE_CODES.NOT_RUNNING,
  ISSUE_CODES.QUARANTINED,
]);

const DESKTOP_OPEN_LABELS = Object.freeze({
  antigravity: "Antigravity",
  codex: "Codex",
  claude: "Claude",
  dsh: "DeepSeek Harness（DSH）",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
  cursor: "Cursor",
  windsurf: "Windsurf",
  opencode: "OpenCode",
  gemini: "Gemini",
  kimi: "Kimi",
  "qwen-code": "Qwen Code",
  accio: "Accio",
  qoder: "Qoder",
  copaw: "CoPaw",
  "factory-droid": "Factory",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  moonclaw: "MoonClaw",
  autoclaw: "AutoClaw",
  qclaw: "QClaw",
  lobsterai: "LobsterAI",
  easyclaw: "EasyClaw",
  maxclaw: "MaxClaw",
  kimiclaw: "KimiClaw",
  arkclaw: "ArkClaw",
  traecli: "TRAE",
  cherrystudio: "Cherry Studio",
  grokbot: "Grok Bot",
  kiro: "Kiro",
});

export function isBlockingAvailabilityIssue(issue) {
  return Boolean(issue && BLOCKING_ISSUES.has(issue));
}

export function resolveActivationMode(probe, issue) {
  if (probe?.available) {
    if (LIVE_NATIVE_TRANSPORTS.has(probe.transport)) {
      return ACTIVATION_MODES.NATIVE_LIVE;
    }
    if (probe.transport === "cua_ui") {
      return ACTIVATION_MODES.DESKTOP_UI_READY;
    }
    return ACTIVATION_MODES.CLI_READY;
  }
  if (!probe?.installed || issue === ISSUE_CODES.NOT_INSTALLED) {
    return ACTIVATION_MODES.NOT_INSTALLED;
  }
  if (issue === ISSUE_CODES.NOT_LOGGED_IN || issue === ISSUE_CODES.NOT_CONFIGURED) {
    return ACTIVATION_MODES.NEEDS_CLI_LOGIN;
  }
  if (probe?.desktopInstalled || issue === ISSUE_CODES.NOT_RUNNING) {
    return ACTIVATION_MODES.NEEDS_DESKTOP_OPEN;
  }
  return ACTIVATION_MODES.NOT_INSTALLED;
}

export function applyAvailabilityToProbe(baseProbe, availability) {
  const isCliTransport = /^(?:acp$|.+_(?:cli|exec|queue|exec_resume|app_server|rpc)$)/i.test(
    String(baseProbe?.transport || "")
  );
  const merged = {
    ...baseProbe,
    cliInstalled:
      baseProbe?.cliInstalled !== undefined
        ? Boolean(baseProbe.cliInstalled)
        : Boolean(baseProbe?.executable && isCliTransport),
    cliReady:
      baseProbe?.cliReady !== undefined
        ? Boolean(baseProbe.cliReady)
        : Boolean(baseProbe?.available && isCliTransport),
    desktopInstalled:
      baseProbe?.desktopInstalled !== undefined
        ? Boolean(baseProbe.desktopInstalled)
        : Boolean(baseProbe?.windowDetected || baseProbe?.running),
    desktopRunning:
      baseProbe?.desktopRunning !== undefined
        ? Boolean(baseProbe.desktopRunning)
        : Boolean(baseProbe?.windowDetected || baseProbe?.running),
    issue: availability?.issue ?? null,
    nextStep: availability?.nextStep || "",
  };
  if (isBlockingAvailabilityIssue(merged.issue)) {
    merged.available = false;
    merged.supportsPush = false;
    merged.foregroundPush = false;
    merged.queueSupported = false;
  }
  merged.activationMode = resolveActivationMode(merged, merged.issue);
  return merged;
}

function buildDesktopOpenHint(engine, extraHint = "") {
  const label = DESKTOP_OPEN_LABELS[String(engine || "").toLowerCase()] || engine;
  return extraHint
    ? `${label} 桌面版已安装但未运行，请手动打开 ${label} 桌面版（${extraHint}）。`
    : `${label} 桌面版已安装但未运行，请手动打开 ${label} 桌面版以启用界面调度。`;
}

function buildNotOnPathHint(engine, bin, hostLabel = "") {
  if (hostLabel) {
    return {
      issue: ISSUE_CODES.NOT_ON_PATH,
      nextStep: `已定位宿主「${hostLabel}」内置的 ${engine} 可执行文件（${bin}），当前不在系统 PATH 中（LocalMCP 已自动按宿主路径与隔离环境调用）。`,
    };
  }
  return {
    issue: ISSUE_CODES.NOT_ON_PATH,
    nextStep: `已定位 ${engine} 可执行文件（${bin}），但不在当前 PATH 中（LocalMCP 已自动按完整路径调用）；如需在终端直接运行，请将 "${path.dirname(bin)}" 加入系统 PATH。`,
  };
}

export function evaluateEngineAvailability(
  probe,
  {
    onPath = true,
    cliEntry = "",
    home = os.homedir(),
    env = process.env,
    dshHome = "",
    platform = PLATFORM,
    zcodeAuth,
    claudeAuth,
    codexAuth,
    dshAuth,
    workbuddyAuth,
    opencodeAuth,
    geminiAuth,
    piAuth,
    skipLiveAuthCommand = false,
  } = {}
) {
  const engine = String(probe?.engine || "").toLowerCase();
  if (!probe?.installed && !probe?.available) {
    return {
      issue: ISSUE_CODES.NOT_INSTALLED,
      nextStep:
        OFFICIAL_INSTALL_HINTS[engine] ||
        getAcpInstallHint(engine, "zh") ||
        `请先安装 ${probe?.engine || "目标智能体"} 后重试，再运行 list 刷新状态。`,
    };
  }

  if (LIVE_NON_CLI_TRANSPORTS.has(probe?.transport) && (probe?.available || probe?.windowDetected || probe?.running)) {
    return { issue: null, nextStep: "" };
  }

  if (engine === "zcode") {
    const entry = cliEntry || (probe.executable && /\.cjs$/i.test(probe.executable) ? probe.executable : "");
    if (entry) {
      const auth = zcodeAuth || inspectZCodeCliAuth({ home, env });
      if (!auth.loggedIn) {
        return {
          issue: ISSUE_CODES.NOT_LOGGED_IN,
          nextStep: `ZCode CLI 尚未登录，请先运行：node "${entry}" login bigmodel（或手动打开 ZCode 桌面版；zcode 默认不在 PATH 中，如需在终端直接运行 zcode，可自行在 PATH 目录新建 zcode.cmd 转发到该入口）。`,
        };
      }
      if (!auth.configured) {
        return {
          issue: ISSUE_CODES.NOT_CONFIGURED,
          nextStep: `ZCode CLI 尚未配置默认模型（provider_config.json 缺少 defaultModelSelection），请先运行：node "${entry}" login bigmodel 完成模型与凭据配置。`,
        };
      }
      if (!onPath) {
        return {
          issue: ISSUE_CODES.NOT_ON_PATH,
          nextStep: `已定位 ZCode CLI 入口：node "${entry}"（当前不在 PATH 中，LocalMCP 会直接按绝对路径调用；如需在终端直接运行 zcode，可自行在 PATH 目录新建 zcode.cmd 转发到该文件）。`,
        };
      }
      return { issue: null, nextStep: "" };
    }
    if (!probe.available) {
      return {
        issue: ISSUE_CODES.NOT_RUNNING,
        nextStep: buildDesktopOpenHint("zcode", "或在会话内启动 zcode-inbox-watch.mjs 监听"),
      };
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "claude") {
    const bin = cliEntry || probe.executable || "";
    if ((bin && !/Claude\.app|claude\.exe$/i.test(path.basename(bin))) || (bin && probe.transport === "claude_cli")) {
      const auth =
        claudeAuth ||
        inspectClaudeAuth({
          bin,
          home,
          env,
          skipLiveAuthCommand,
        });
      if (!auth.loggedIn) {
        const loginCmd = onPath ? "claude login" : `"${bin}" login`;
        return {
          issue: ISSUE_CODES.NOT_LOGGED_IN,
          nextStep: `Claude Code CLI 尚未登录，请先运行 ${loginCmd} 或配置环境变量 ANTHROPIC_API_KEY。`,
        };
      }
      if (!onPath) {
        return probe.hostLabel
          ? buildNotOnPathHint(probe.engine, bin, probe.hostLabel)
          : {
              issue: ISSUE_CODES.NOT_ON_PATH,
              nextStep: `已找到 Claude Code 可执行文件（${bin}），但不在当前 PATH 中（LocalMCP 已自动按完整路径调用）；如需在终端直接使用，请将目录 "${path.dirname(bin)}" 加入系统 PATH。`,
            };
      }
      return { issue: null, nextStep: "" };
    }
    if (!probe.available) {
      return {
        issue: ISSUE_CODES.NOT_RUNNING,
        nextStep: buildDesktopOpenHint("claude", "或安装 Claude Code CLI：npm install -g @anthropic-ai/claude-code"),
      };
    }
    return { issue: null, nextStep: "" };
  }

  const bin = cliEntry || probe.executable || "";
  if (engine === "codex" && bin && /^codex_/i.test(String(probe?.transport || ""))) {
    const auth = codexAuth || inspectCodexAuth({ home, env });
    if (!auth.loggedIn) {
      const loginCmd = onPath ? "codex login" : `"${bin}" login`;
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep: `Codex CLI 尚未登录，请先运行 ${loginCmd}（或配置环境变量 OPENAI_API_KEY / CODEX_API_KEY，或在 ~/.codex/config.toml 中配置自定义 Provider）。`,
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "dsh" && bin && probe?.transport === "dsh_cli") {
    const auth = dshAuth || inspectDshAuth({ home, env, dshHome });
    if (!auth.loggedIn) {
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep:
          "DSH CLI 尚未配置模型凭据，请先打开 DeepSeek Harness 桌面端完成登录，或配置 ~/.dsh/.credentials.yaml / 环境变量 DEEPSEEK_API_KEY。",
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "workbuddy" && bin && probe?.transport === "codebuddy_cli") {
    const auth = workbuddyAuth || inspectWorkBuddyAuth({ home, env, platform });
    if (!auth.loggedIn) {
      const loginCmd = onPath ? "codebuddy login" : `"${bin}" login`;
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep: `WorkBuddy / CodeBuddy CLI 尚未登录，请先运行 ${loginCmd}（或配置环境变量 CODEBUDDY_API_KEY / CODEBUDDY_AUTH_TOKEN）。`,
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "opencode" && bin && probe?.transport === "opencode_cli") {
    const auth = opencodeAuth || inspectOpenCodeAuth({ home, env, platform });
    if (!auth.loggedIn) {
      const loginCmd = onPath ? "opencode auth login" : `"${bin}" auth login`;
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep: `OpenCode CLI 尚未配置模型凭据，请先运行 ${loginCmd}（或配置环境变量 OPENCODE_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY）。`,
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "gemini" && bin && probe?.transport === "gemini_cli") {
    const auth = geminiAuth || inspectGeminiAuth({ home, env });
    if (!auth.loggedIn) {
      const loginCmd = onPath ? "gemini" : `"${bin}"`;
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep: `Gemini CLI 尚未登录，请先交互运行 ${loginCmd} 完成登录，或配置环境变量 GEMINI_API_KEY。`,
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (engine === "pi" && bin && /^pi_/i.test(String(probe?.transport || ""))) {
    const auth = piAuth || inspectPiAuth({ home, env });
    if (!auth.loggedIn) {
      return {
        issue: ISSUE_CODES.NOT_LOGGED_IN,
        nextStep: "Pi CLI 尚未配置模型凭据，请运行 pi /login 或配置 ~/.pi/agent/auth.json 或对应 API Key。",
      };
    }
    if (onPath === false) {
      return buildNotOnPathHint(probe.engine, bin, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (probe.available) {
    if (probe.executable && onPath === false && !LIVE_NON_CLI_TRANSPORTS.has(probe.transport)) {
      return buildNotOnPathHint(probe.engine, probe.executable, probe.hostLabel || "");
    }
    return { issue: null, nextStep: "" };
  }

  if (probe.transport === "acp") {
    return {
      issue: ISSUE_CODES.NOT_INSTALLED,
      nextStep:
        OFFICIAL_INSTALL_HINTS[engine] ||
        getAcpInstallHint(engine, "zh") ||
        `请先安装 ${probe?.engine || "目标智能体"} 后重试，再运行 list 刷新状态。`,
    };
  }

  return {
    issue: ISSUE_CODES.NOT_RUNNING,
    nextStep: buildDesktopOpenHint(probe.engine),
  };
}

export function createStructuredError(message, { engine = "", issue = null, nextStep = "", candidates = null } = {}) {
  const err = new Error(message);
  if (engine) err.engine = engine;
  if (issue) err.issue = issue;
  if (nextStep) err.nextStep = nextStep;
  if (Array.isArray(candidates) && candidates.length > 0) err.candidates = candidates;
  return err;
}
