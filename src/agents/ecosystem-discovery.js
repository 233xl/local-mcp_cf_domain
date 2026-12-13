import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PLATFORM = os.platform();

const IGNORED_SHORTCUT_EXE = /(?:uninstall|unins\d+|update|updater|helper|crashpad|elevate)\.exe$/i;

function hasNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function normalizePathKey(p, platform = PLATFORM) {
  const resolved = path.resolve(String(p || ""));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(String(readFileSync(filePath, "utf8") || "").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function resolveEcosystemPlatformRoots({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
} = {}) {
  const disable = String(env?.LOCAL_MCP_DISABLE_ECOSYSTEM_DISCOVERY || env?.LOCAL_MCP_DISABLE_HOST_DISCOVERY || "") === "1";
  const isCustomHome = normalizePathKey(home, platform) !== normalizePathKey(os.homedir(), platform);
  const useInheritedOsEnv = !isCustomHome || (Boolean(env) && env !== process.env);

  if (disable) {
    return {
      disabled: true,
      home,
      localAppData: "",
      appData: "",
      programFilesRoots: [],
      msixPackagesDirs: [],
      shortcutDirs: [],
      macAppDirs: [],
      linuxAppDirs: [],
      uvToolDirs: [],
      pipBinDirs: [],
    };
  }

  const uniqueDirs = (items) => {
    const out = [];
    const seen = new Set();
    for (const raw of items) {
      if (!hasNonEmptyString(raw)) continue;
      const resolved = path.resolve(raw);
      const key = platform === "win32" ? resolved.toLowerCase() : resolved;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(resolved);
      }
    }
    return out;
  };

  if (platform === "win32") {
    const localAppData =
      useInheritedOsEnv && hasOwn(env, "LOCALAPPDATA")
        ? hasNonEmptyString(env.LOCALAPPDATA)
          ? path.resolve(env.LOCALAPPDATA)
          : ""
        : path.join(home, "AppData", "Local");
    const appData =
      useInheritedOsEnv && hasOwn(env, "APPDATA")
        ? hasNonEmptyString(env.APPDATA)
          ? path.resolve(env.APPDATA)
          : ""
        : path.join(home, "AppData", "Roaming");
    const publicDir = useInheritedOsEnv && hasNonEmptyString(env?.PUBLIC) ? path.resolve(env.PUBLIC) : "";
    const programData = useInheritedOsEnv && hasNonEmptyString(env?.ProgramData) ? path.resolve(env.ProgramData) : "";
    const explicitPf =
      useInheritedOsEnv &&
      (hasOwn(env, "ProgramFiles") ||
        hasOwn(env, "PROGRAMFILES") ||
        hasOwn(env, "ProgramW6432") ||
        hasOwn(env, "ProgramFiles(x86)"));

    const programFilesRoots = uniqueDirs([
      useInheritedOsEnv ? env?.ProgramW6432 : "",
      useInheritedOsEnv ? env?.ProgramFiles : "",
      useInheritedOsEnv ? env?.PROGRAMFILES : "",
      useInheritedOsEnv ? env?.["ProgramFiles(x86)"] : "",
      ...(!isCustomHome && !explicitPf ? ["C:\\Program Files", "C:\\Program Files (x86)"] : []),
    ]);

    const shortcutDirs = uniqueDirs([
      path.join(home, "Desktop"),
      ...(publicDir && !isCustomHome ? [path.join(publicDir, "Desktop")] : []),
      ...(appData ? [path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs")] : []),
      ...(programData && !isCustomHome
        ? [path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs")]
        : []),
    ]);

    const uvToolDirs = uniqueDirs([
      env?.UV_TOOL_DIR,
      appData ? path.join(appData, "uv", "tools") : "",
      localAppData ? path.join(localAppData, "uv", "tools") : "",
      path.join(home, ".local", "share", "uv", "tools"),
    ]);

    const pipBinDirs = uniqueDirs([
      path.join(home, ".local", "bin"),
      env?.UV_TOOL_BIN_DIR,
    ]);
    if (localAppData) {
      const pyRoot = path.join(localAppData, "Programs", "Python");
      if (existsSync(pyRoot)) {
        try {
          for (const d of readdirSync(pyRoot, { withFileTypes: true })) {
            if (d.isDirectory()) pipBinDirs.push(path.join(pyRoot, d.name, "Scripts"));
          }
        } catch {}
      }
    }

    return {
      disabled: false,
      home,
      localAppData,
      appData,
      programFilesRoots,
      msixPackagesDirs: localAppData ? [path.join(localAppData, "Packages")] : [],
      shortcutDirs,
      macAppDirs: [],
      linuxAppDirs: [],
      uvToolDirs,
      pipBinDirs: uniqueDirs(pipBinDirs),
    };
  }

  if (platform === "darwin") {
    const allowSysNpm = String(env?.LOCALMCP_DISABLE_SYSTEM_NPM_PROBE || "") !== "1";
    return {
      disabled: false,
      home,
      localAppData: "",
      appData: path.join(home, "Library", "Application Support"),
      programFilesRoots: [],
      msixPackagesDirs: [],
      shortcutDirs: [],
      macAppDirs: uniqueDirs([...(isCustomHome ? [] : ["/Applications"]), path.join(home, "Applications")]),
      linuxAppDirs: [],
      uvToolDirs: uniqueDirs([
        env?.UV_TOOL_DIR,
        path.join(home, ".local", "share", "uv", "tools"),
        path.join(home, "Library", "Application Support", "uv", "tools"),
      ]),
      pipBinDirs: uniqueDirs([
        path.join(home, ".local", "bin"),
        path.join(home, "Library", "Python", "3.13", "bin"),
        path.join(home, "Library", "Python", "3.12", "bin"),
        path.join(home, "Library", "Python", "3.11", "bin"),
        ...(!isCustomHome && allowSysNpm ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
      ]),
    };
  }

  const xdgDataHome = useInheritedOsEnv && hasNonEmptyString(env?.XDG_DATA_HOME) ? path.resolve(env.XDG_DATA_HOME) : path.join(home, ".local", "share");
  const xdgConfigHome = useInheritedOsEnv && hasNonEmptyString(env?.XDG_CONFIG_HOME) ? path.resolve(env.XDG_CONFIG_HOME) : path.join(home, ".config");
  return {
    disabled: false,
    home,
    localAppData: xdgDataHome,
    appData: xdgConfigHome,
    programFilesRoots: [],
    msixPackagesDirs: [],
    shortcutDirs: uniqueDirs([
      path.join(xdgDataHome, "applications"),
      ...(isCustomHome ? [] : ["/usr/share/applications", "/usr/local/share/applications"]),
    ]),
    macAppDirs: [],
    linuxAppDirs: uniqueDirs([
      ...(isCustomHome ? [] : ["/opt"]),
      path.join(home, ".local", "opt"),
      path.join(home, "Applications"),
    ]),
    uvToolDirs: uniqueDirs([
      env?.UV_TOOL_DIR,
      path.join(xdgDataHome, "uv", "tools"),
      path.join(home, ".local", "share", "uv", "tools"),
    ]),
    pipBinDirs: uniqueDirs([
      env?.UV_TOOL_BIN_DIR,
      path.join(home, ".local", "bin"),
    ]),
  };
}

export const AGENT_ECOSYSTEM_CATALOG = Object.freeze([
  {
    id: "accio",
    engine: "accio",
    label: "Accio",
    vendor: "Alibaba",
    category: "alibaba_agent",
    aliases: ["ali-accio", "alibaba-accio", "accio-desktop", "accio-agent"],
    exeNames: ["Accio.exe", "Accio"],
    appDirNames: ["Accio"],
    dotDirs: [".accio"],
    roamingDirs: ["Accio"],
    macBundles: ["Accio.app"],
    shortcutPatterns: [/^accio$/i],
    skillRelDirs: [".accio/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true, gateway: true },
    windowTitleRegex: "\\bAccio\\b",
    processPatterns: ["^Accio(?:\\.exe)?$"],
    installLink: "https://www.accio.com/",
  },
  {
    id: "qoder",
    engine: "qoder",
    label: "Qoder",
    vendor: "Alibaba",
    category: "alibaba_agent",
    aliases: ["qodercli", "qoder-desktop", "qoder-ide"],
    exeNames: ["Qoder.exe", "qoder.exe", "qodercli.exe", "qodercli", "qoder"],
    appDirNames: ["Qoder", "Qoder CLI"],
    dotDirs: [".qoder"],
    roamingDirs: ["Qoder"],
    macBundles: ["Qoder.app"],
    shortcutPatterns: [/^qoder(?:\s+ide)?$/i],
    skillRelDirs: [".qoder/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bQoder\\b",
    processPatterns: ["^Qoder(?:\\.exe)?$"],
    installLink: "https://qoder.com",
  },
  {
    id: "copaw",
    engine: "copaw",
    label: "CoPaw",
    vendor: "Alibaba AgentScope",
    category: "alibaba_agent",
    aliases: ["copaw-agent", "agentscope-copaw"],
    exeNames: ["CoPaw.exe", "copaw.exe", "copaw"],
    appDirNames: ["CoPaw", "AgentScope\\CoPaw"],
    dotDirs: [".copaw"],
    roamingDirs: ["CoPaw"],
    macBundles: ["CoPaw.app"],
    shortcutPatterns: [/^copaw$/i],
    skillRelDirs: [".copaw/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bCoPaw\\b",
    processPatterns: ["^CoPaw(?:\\.exe)?$"],
    installLink: "https://github.com/agentscope-ai/CoPaw",
  },
  {
    id: "factory-droid",
    engine: "factory-droid",
    label: "Factory Droid",
    vendor: "Factory",
    category: "coding_agent",
    aliases: ["factory", "droid", "factory-desktop"],
    exeNames: ["droid.exe", "droid", "factory-desktop.exe", "Factory.exe"],
    appDirNames: ["Factory"],
    dotDirs: [".factory"],
    roamingDirs: ["Factory"],
    macBundles: ["Factory.app"],
    shortcutPatterns: [/^factory(?:\s+desktop|\s+droid)?$/i],
    skillRelDirs: [".factory/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bFactory\\b",
    processPatterns: ["^factory-desktop(?:\\.exe)?$", "^Factory(?:\\.exe)?$"],
    installLink: "https://factory.ai/product/cli",
  },
  {
    id: "hermes",
    engine: "hermes",
    label: "Hermes Agent",
    vendor: "NousResearch",
    category: "coding_agent",
    aliases: ["hermes-agent", "hermes-acp", "nous-hermes"],
    exeNames: ["hermes-acp.exe", "hermes.exe", "hermes-acp", "hermes"],
    appDirNames: ["Hermes", "Hermes Agent"],
    dotDirs: [".hermes"],
    roamingDirs: ["Hermes"],
    macBundles: ["Hermes.app"],
    shortcutPatterns: [/^hermes(?:\s+agent)?$/i],
    skillRelDirs: [".hermes/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: false, cua: false },
    installLink: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
  },
  {
    id: "openclaw",
    engine: "openclaw",
    label: "OpenClaw",
    vendor: "OpenClaw",
    category: "claw_ecosystem",
    aliases: ["moltbot", "clawdbot", "openclaw-acp", "clawhub"],
    exeNames: ["openclaw.exe", "openclaw", "moltbot.exe", "moltbot", "clawdbot.exe", "clawdbot", "OpenClaw.exe"],
    appDirNames: ["OpenClaw", "Moltbot", "Clawdbot"],
    dotDirs: [".openclaw", ".moltbot", ".clawdbot"],
    roamingDirs: ["OpenClaw", "Moltbot", "Clawdbot", "clawhub"],
    macBundles: ["OpenClaw.app", "Moltbot.app", "Clawdbot.app"],
    shortcutPatterns: [/^(?:openclaw|moltbot|clawdbot)$/i],
    skillRelDirs: [".openclaw/skills", ".openclaw/workspace/skills", ".moltbot/skills", ".clawdbot/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true, gateway: true },
    windowTitleRegex: "\\b(?:OpenClaw|Moltbot|Clawdbot)\\b",
    processPatterns: ["^(?:OpenClaw|Moltbot|Clawdbot)(?:\\.exe)?$"],
    installLink: "https://docs.openclaw.ai/cli/acp",
  },
  {
    id: "moonclaw",
    engine: "moonclaw",
    label: "MoonClaw",
    vendor: "MoonSuite",
    category: "claw_ecosystem",
    aliases: ["moonsuite", "mooncode", "moon-claw"],
    exeNames: ["moonclaw.exe", "moonclaw", "MoonClaw.exe"],
    appDirNames: ["MoonClaw", "MoonSuite"],
    dotDirs: [".moonsuite/products/moonclaw", ".moonclaw"],
    roamingDirs: ["MoonClaw", "MoonSuite"],
    macBundles: ["MoonClaw.app", "MoonSuite.app"],
    shortcutPatterns: [/^moon\s*claw$/i],
    skillRelDirs: [".moonsuite/products/moonclaw/skills", ".moonclaw/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true, gateway: true },
    windowTitleRegex: "\\bMoonClaw\\b",
    processPatterns: ["^MoonClaw(?:\\.exe)?$"],
    installLink: "https://github.com/MoonshotAI/moonclaw",
  },
  {
    id: "autoclaw",
    engine: "autoclaw",
    label: "AutoClaw",
    vendor: "Zhipu AI",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["auto-claw", "zhipu-autoclaw"],
    exeNames: ["AutoClaw.exe", "autoclaw.exe", "autoclaw"],
    appDirNames: ["AutoClaw", "Zhipu\\AutoClaw"],
    dotDirs: [".autoclaw"],
    roamingDirs: ["AutoClaw"],
    macBundles: ["AutoClaw.app"],
    shortcutPatterns: [/^auto\s*claw$/i, /澳龙/],
    skillRelDirs: [".autoclaw/skills", ".autoclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "(?:AutoClaw|澳龙)",
    processPatterns: ["^AutoClaw(?:\\.exe)?$"],
    installLink: "https://autoclaw.zhipuai.cn/",
  },
  {
    id: "qclaw",
    engine: "qclaw",
    label: "QClaw",
    vendor: "Tencent",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["q-claw", "tencent-qclaw"],
    exeNames: ["QClaw.exe", "qclaw.exe", "qclaw"],
    appDirNames: ["QClaw", "Tencent\\QClaw"],
    dotDirs: [".qclaw"],
    roamingDirs: ["QClaw"],
    macBundles: ["QClaw.app"],
    shortcutPatterns: [/^q\s*claw$/i, /腾讯龙虾/],
    skillRelDirs: [".qclaw/skills", ".qclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "(?:QClaw|腾讯龙虾)",
    processPatterns: ["^QClaw(?:\\.exe)?$"],
    installLink: "https://claw.guanjia.qq.com/",
  },
  {
    id: "lobsterai",
    engine: "lobsterai",
    label: "LobsterAI",
    vendor: "Youdao",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["lobster-ai", "youdao-lobsterai"],
    exeNames: ["LobsterAI.exe", "lobsterai.exe", "lobsterai"],
    appDirNames: ["LobsterAI", "Youdao\\LobsterAI"],
    dotDirs: [".lobsterai"],
    roamingDirs: ["LobsterAI"],
    macBundles: ["LobsterAI.app"],
    shortcutPatterns: [/^lobster\s*ai$/i, /有道龙虾/],
    skillRelDirs: [".lobsterai/skills", ".lobsterai/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "(?:LobsterAI|有道龙虾)",
    processPatterns: ["^LobsterAI(?:\\.exe)?$"],
    installLink: "https://lobsterai.youdao.com/",
  },
  {
    id: "easyclaw",
    engine: "easyclaw",
    label: "EasyClaw",
    vendor: "EasyClaw",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["easy-claw"],
    exeNames: ["EasyClaw.exe", "easyclaw.exe", "easyclaw"],
    appDirNames: ["EasyClaw"],
    dotDirs: [".easyclaw"],
    roamingDirs: ["EasyClaw"],
    macBundles: ["EasyClaw.app"],
    shortcutPatterns: [/^easy\s*claw$/i],
    skillRelDirs: [".easyclaw/skills", ".easyclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bEasyClaw\\b",
    processPatterns: ["^EasyClaw(?:\\.exe)?$"],
    installLink: "https://easyclaw.ai/",
  },
  {
    id: "maxclaw",
    engine: "maxclaw",
    label: "MaxClaw",
    vendor: "MiniMax",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["max-claw"],
    exeNames: ["MaxClaw.exe", "maxclaw.exe", "maxclaw"],
    appDirNames: ["MaxClaw"],
    dotDirs: [".maxclaw"],
    roamingDirs: ["MaxClaw"],
    macBundles: ["MaxClaw.app"],
    shortcutPatterns: [/^max\s*claw$/i],
    skillRelDirs: [".maxclaw/skills", ".maxclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bMaxClaw\\b",
    processPatterns: ["^MaxClaw(?:\\.exe)?$"],
    installLink: "https://agent.minimaxi.com/",
  },
  {
    id: "kimiclaw",
    engine: "kimiclaw",
    label: "KimiClaw",
    vendor: "Moonshot AI",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["kimi-claw"],
    exeNames: ["KimiClaw.exe", "kimiclaw.exe", "kimiclaw"],
    appDirNames: ["KimiClaw"],
    dotDirs: [".kimiclaw"],
    roamingDirs: ["KimiClaw"],
    macBundles: ["KimiClaw.app"],
    shortcutPatterns: [/^kimi\s*claw$/i],
    skillRelDirs: [".kimiclaw/skills", ".kimiclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bKimiClaw\\b",
    processPatterns: ["^KimiClaw(?:\\.exe)?$"],
    installLink: "https://www.kimi.com/",
  },
  {
    id: "arkclaw",
    engine: "arkclaw",
    label: "ArkClaw",
    vendor: "Volcengine",
    category: "claw_derivative",
    clawDerivative: true,
    aliases: ["ark-claw"],
    exeNames: ["ArkClaw.exe", "arkclaw.exe", "arkclaw"],
    appDirNames: ["ArkClaw"],
    dotDirs: [".arkclaw"],
    roamingDirs: ["ArkClaw"],
    macBundles: ["ArkClaw.app"],
    shortcutPatterns: [/^ark\s*claw$/i],
    skillRelDirs: [".arkclaw/skills", ".arkclaw/workspace/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bArkClaw\\b",
    processPatterns: ["^ArkClaw(?:\\.exe)?$"],
    installLink: "https://www.volcengine.com/",
  },
  {
    id: "traecli",
    engine: "traecli",
    label: "TRAE",
    vendor: "ByteDance",
    category: "desktop_ide",
    aliases: ["trae-desktop", "trae-solo", "trae-cn"],
    exeNames: ["TRAE SOLO.exe", "TRAE SOLO CN.exe", "TRAE.exe", "Trae.exe", "Trae CN.exe", "traecli.exe", "traecli"],
    appDirNames: ["TRAE SOLO", "TRAE SOLO CN", "Trae", "Trae CN"],
    dotDirs: [".trae", ".trae-cn"],
    roamingDirs: ["TRAE SOLO", "TRAE SOLO CN", "Trae", "Trae CN"],
    macBundles: ["TRAE.app", "TRAE SOLO.app", "Trae.app", "Trae CN.app"],
    shortcutPatterns: [/^trae(?:\s+solo)?(?:\s+cn)?$/i],
    skillRelDirs: [".trae/skills", ".trae-cn/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bTRAE(?:\\s+SOLO)?(?:\\s+CN)?\\b",
    processPatterns: ["^TRAE(?:\\s+SOLO)?(?:\\.exe)?$", "^Trae(?:\\.exe)?$"],
    installLink: "https://docs.trae.cn/",
  },
  {
    id: "cherrystudio",
    engine: "cherrystudio",
    label: "Cherry Studio",
    vendor: "CherryHQ",
    category: "desktop_app",
    aliases: ["cherry-studio"],
    exeNames: ["Cherry Studio.exe", "CherryStudio.exe"],
    appDirNames: ["Cherry Studio", "CherryStudio"],
    dotDirs: [".cherrystudio"],
    roamingDirs: ["CherryStudio", "Cherry Studio"],
    macBundles: ["Cherry Studio.app", "CherryStudio.app"],
    shortcutPatterns: [/^cherry\s*studio$/i],
    skillRelDirs: [".cherrystudio/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bCherry\\s*Studio\\b",
    processPatterns: ["^Cherry\\s*Studio(?:\\.exe)?$"],
    installLink: "https://cherry-ai.com/",
  },
  {
    id: "grokbot",
    engine: "grokbot",
    label: "Grok Bot",
    vendor: "Grok Bot",
    category: "desktop_app",
    aliases: ["grok-bot"],
    exeNames: ["Grok Bot.exe", "grokbot.exe"],
    appDirNames: ["Grok Bot", "GrokBot"],
    dotDirs: [".grokbot"],
    roamingDirs: ["Grok Bot", "GrokBot"],
    macBundles: ["Grok Bot.app"],
    shortcutPatterns: [/^grok\s*bot$/i],
    skillRelDirs: [".grokbot/skills"],
    capabilities: { cli: false, acp: false, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bGrok\\s*Bot\\b",
    processPatterns: ["^Grok\\s*Bot(?:\\.exe)?$"],
    installLink: "https://grok.com/",
  },
  {
    id: "kiro",
    engine: "kiro",
    label: "Kiro",
    vendor: "AWS",
    category: "desktop_ide",
    aliases: ["kiro-cli", "kiro-ide"],
    exeNames: ["Kiro.exe", "kiro-cli.exe", "kiro-cli", "kiro"],
    appDirNames: ["Kiro"],
    dotDirs: [".kiro"],
    roamingDirs: ["Kiro"],
    macBundles: ["Kiro.app"],
    shortcutPatterns: [/^kiro$/i],
    skillRelDirs: [".kiro/skills"],
    capabilities: { cli: true, acp: true, sessions: true, skills: true, desktop: true, cua: true },
    windowTitleRegex: "\\bKiro\\b",
    processPatterns: ["^Kiro(?:\\.exe)?$"],
    installLink: "https://kiro.dev/",
  },
  {
    id: "cline",
    engine: "cline",
    label: "Cline",
    vendor: "Cline",
    category: "coding_agent",
    aliases: ["cline-cli"],
    exeNames: ["cline.exe", "cline"],
    appDirNames: ["Cline"],
    dotDirs: [".cline"],
    roamingDirs: ["Cline"],
    macBundles: ["Cline.app"],
    skillRelDirs: [".cline/skills"],
    capabilities: { cli: true, acp: true, sessions: false, skills: true, desktop: false, cua: false },
    installLink: "https://cline.bot/",
  },
  {
    id: "roo",
    engine: "roo",
    label: "Roo Code",
    vendor: "Roo Code",
    category: "coding_agent",
    aliases: ["roo-code", "roocode"],
    exeNames: ["roo.exe", "roo"],
    appDirNames: ["RooCode", "Roo Code"],
    dotDirs: [".roo"],
    roamingDirs: ["Roo Code"],
    macBundles: ["Roo Code.app"],
    skillRelDirs: [".roo/skills"],
    capabilities: { cli: false, acp: false, sessions: false, skills: true, desktop: false, cua: false },
    installLink: "https://roocode.com/",
  },
  {
    id: "kilo",
    engine: "kilo",
    label: "Kilo Code",
    vendor: "Kilo Code",
    category: "coding_agent",
    aliases: ["kilocode", "kilo-code"],
    exeNames: ["kilo.exe", "kilo"],
    appDirNames: ["Kilo Code"],
    dotDirs: [".kilocode"],
    roamingDirs: ["Kilo Code"],
    macBundles: ["Kilo Code.app"],
    skillRelDirs: [".kilocode/skills"],
    capabilities: { cli: true, acp: true, sessions: false, skills: true, desktop: false, cua: false },
    installLink: "https://kilo.ai/",
  },
  {
    id: "openhands",
    engine: "openhands",
    label: "OpenHands",
    vendor: "All Hands AI",
    category: "coding_agent",
    aliases: ["open-hands", "allhands"],
    exeNames: ["openhands.exe", "openhands"],
    appDirNames: ["OpenHands"],
    dotDirs: [".openhands"],
    roamingDirs: ["OpenHands"],
    macBundles: ["OpenHands.app"],
    skillRelDirs: [".openhands/skills"],
    capabilities: { cli: false, acp: false, sessions: false, skills: true, desktop: false, cua: false },
    installLink: "https://www.all-hands.dev/",
  },
]);

const CATALOG_BY_ID = new Map();
for (const entry of AGENT_ECOSYSTEM_CATALOG) {
  CATALOG_BY_ID.set(entry.id.toLowerCase(), entry);
  CATALOG_BY_ID.set(entry.engine.toLowerCase(), entry);
  for (const alias of entry.aliases || []) {
    CATALOG_BY_ID.set(String(alias).toLowerCase(), entry);
  }
}

export function resolveEcosystemDescriptor(engineOrAlias) {
  const key = String(engineOrAlias || "").trim().toLowerCase();
  return key ? CATALOG_BY_ID.get(key) || null : null;
}

/**
 * Resolve Alibaba Accio account directories under `~/.accio/accounts/<accountId>`.
 */
export function resolveAccioAccountDirs(home = os.homedir()) {
  const accountsRoot = path.join(home, ".accio", "accounts");
  if (!existsSync(accountsRoot)) return [];
  const results = [];
  try {
    for (const d of readdirSync(accountsRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(accountsRoot, d.name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(dir).mtimeMs || 0;
      } catch {}
      results.push({ accountId: d.name, dir, mtimeMs });
    }
  } catch {}
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function resolveAccioPrimarySkillDir(home = os.homedir()) {
  const accounts = resolveAccioAccountDirs(home);
  for (const acc of accounts) {
    const sk = path.join(acc.dir, "skills");
    if (existsSync(sk)) return sk;
  }
  if (accounts.length > 0) {
    return path.join(accounts[0].dir, "skills");
  }
  return path.join(home, ".accio", "skills");
}

/**
 * Extract readable executable or path hints from a Windows `.lnk` or Linux `.desktop` shortcut file
 * without spawning PowerShell or external processes.
 */
export function extractShortcutTargets(filePath, { env = process.env } = {}) {
  if (!filePath || !existsSync(filePath)) return [];
  const ext = path.extname(filePath).toLowerCase();
  const hits = new Set();
  const expandEnv = (raw) =>
    String(raw || "").replace(/%([A-Za-z0-9_()]+)%/g, (_m, k) => {
      const val = env?.[k];
      return typeof val === "string" && val.trim() ? val.trim() : `%${k}%`;
    });

  try {
    const buf = readFileSync(filePath);
    if (ext === ".desktop") {
      const text = buf.toString("utf8");
      const m = text.match(/^\s*Exec\s*=\s*(.+)$/m);
      if (m) {
        const clean = expandEnv(m[1].trim().replace(/^"(.*?)".*$/, "$1").split(/\s+/)[0]);
        if (clean) hits.add(clean);
      }
      return Array.from(hits);
    }

    const ascii = buf.toString("latin1");
    const utf16 = buf.slice(0, Math.min(buf.length, 32768)).toString("utf16le");
    const pathRe = /(?:[A-Za-z]:\\|%[A-Za-z0-9_()]+%\\)[^\x00-\x1f"<>|*?\r\n]{3,260}?\.(?:exe|cmd|bat)/gi;
    for (const chunk of [ascii, utf16]) {
      let m;
      while ((m = pathRe.exec(chunk)) !== null) {
        const expanded = expandEnv(m[0].trim());
        if (!expanded || IGNORED_SHORTCUT_EXE.test(expanded)) continue;
        hits.add(expanded);
      }
    }
  } catch {}
  return Array.from(hits);
}

/**
 * Scan Windows `.lnk` shortcuts and Linux `.desktop` entries cleanly without launching external binaries.
 */
export function scanDesktopShortcuts({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
  roots = null,
  shortcutOverrides = null,
} = {}) {
  const effectiveRoots = roots || resolveEcosystemPlatformRoots({ platform, home, env });
  if (effectiveRoots.disabled) return [];

  if (Array.isArray(shortcutOverrides)) {
    return shortcutOverrides
      .filter((s) => s && (s.name || s.targetPath))
      .map((s) => ({
        name: String(s.name || path.basename(s.targetPath || "", path.extname(s.targetPath || ""))),
        shortcutPath: String(s.shortcutPath || ""),
        targets: s.targetPath ? [String(s.targetPath)] : Array.isArray(s.targets) ? s.targets : [],
      }));
  }

  const results = [];
  const walkShortcutDir = (dir, depth = 0) => {
    if (!dir || depth > 2 || !existsSync(dir)) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkShortcutDir(full, depth + 1);
        continue;
      }
      const ext = path.extname(ent.name).toLowerCase();
      if ((platform === "win32" && ext === ".lnk") || (platform === "linux" && ext === ".desktop")) {
        const baseName = ent.name.slice(0, ent.name.length - ext.length);
        const targets = extractShortcutTargets(full, { env }).filter((p) => !IGNORED_SHORTCUT_EXE.test(p));
        results.push({ name: baseName, shortcutPath: full, targets });
      }
    }
  };

  for (const dir of effectiveRoots.shortcutDirs) {
    walkShortcutDir(dir, 0);
  }
  return results;
}

/**
 * Scan MSIX / Store LocalCache folders (such as Windows `Packages/<Pkg>/LocalCache/Local/<App>`).
 */
export function scanMsixLocalCacheApps({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
  roots = null,
} = {}) {
  const effectiveRoots = roots || resolveEcosystemPlatformRoots({ platform, home, env });
  if (effectiveRoots.disabled || platform !== "win32") return [];
  const apps = [];
  for (const pkgRoot of effectiveRoots.msixPackagesDirs) {
    if (!existsSync(pkgRoot)) continue;
    let pkgs = [];
    try {
      pkgs = readdirSync(pkgRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const pkg of pkgs) {
      if (!pkg.isDirectory()) continue;
      const localBase = path.join(pkgRoot, pkg.name, "LocalCache", "Local");
      if (!existsSync(localBase)) continue;
      try {
        for (const sub of readdirSync(localBase, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          if (/^(?:Microsoft|Temp|Temporary|Packages|Google|D3DSCache|CrashDumps)$/i.test(sub.name)) continue;
          apps.push({
            packageName: pkg.name,
            appName: sub.name,
            dir: path.join(localBase, sub.name),
          });
        }
      } catch {}
    }
  }
  return apps;
}

function findExecutablesInsideAppDir(appDir, exeNames = [], { platform = PLATFORM, maxDepth = 5 } = {}) {
  if (!appDir || !existsSync(appDir)) return [];
  const wantSet = new Set(
    exeNames.map((n) => path.basename(String(n || "")).toLowerCase()).filter(Boolean)
  );
  const found = [];
  const seen = new Set();

  const walk = (dir, depth) => {
    if (depth > maxDepth || !existsSync(dir)) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (
          depth >= 1 &&
          /^(?:node_modules|\.git|locales|swiftshader|vk_swiftshader|cache|logs)$/i.test(ent.name)
        ) {
          continue;
        }
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile() && !ent.isSymbolicLink()) continue;
      const lower = ent.name.toLowerCase();
      const base = path.basename(lower, path.extname(lower));
      if (wantSet.has(lower) || (platform === "win32" && wantSet.has(`${base}.exe`))) {
        if (!IGNORED_SHORTCUT_EXE.test(full) && !seen.has(lower + ":" + full)) {
          seen.add(lower + ":" + full);
          found.push(full);
        }
      }
    }
  };
  walk(appDir, 0);
  // Prefer newer versioned paths (e.g. `app-0.201.0` over `app-0.198.1`, `versions/0.39.2`) and `resources/bin/`
  return found.sort((a, b) => {
    const score = (p) => {
      let s = 0;
      if (/[\\/]resources[\\/]bin[\\/]/i.test(p)) s += 20;
      if (/[\\/]app-\d+/i.test(p)) s += 5;
      if (/[\\/]versions[\\/]/i.test(p)) s += 4;
      return s;
    };
    const diff = score(b) - score(a);
    if (diff !== 0) return diff;
    return b.localeCompare(a, undefined, { numeric: true });
  });
}

function resolveUvToolExecutable(binNames, uvToolDirs = [], platform = PLATFORM) {
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const toolsRoot of uvToolDirs) {
    if (!existsSync(toolsRoot)) continue;
    let pkgDirs = [];
    try {
      pkgDirs = readdirSync(toolsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }
    for (const pkgDir of pkgDirs) {
      const binFolder = path.join(toolsRoot, pkgDir.name, platform === "win32" ? "Scripts" : "bin");
      if (!existsSync(binFolder)) continue;
      for (const base of binNames) {
        for (const ext of exts) {
          const full = path.join(binFolder, base.endsWith(ext) ? base : `${base}${ext}`);
          if (existsSync(full)) return { path: full, source: "uv_tool", packageName: pkgDir.name };
        }
      }
    }
  }
  return null;
}

const CLAW_NAME_HEURISTIC_RE = /(?:claw|openclaw|moltbot|clawdbot|lobster|crab|龙虾|澳龙)/i;

function inspectEmbeddedKernelHints(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return [];
  const kernels = new Set();
  try {
    const files = readdirSync(dirPath, { withFileTypes: true });
    for (const f of files) {
      const low = f.name.toLowerCase();
      if (low === "openclaw.json" || low === "moltbot.json" || low === "clawdbot.json" || low === "openclaw") {
        kernels.add("openclaw");
      } else if (low === "opencode.json" || low === "opencode") {
        kernels.add("opencode");
      } else if (low === "claude.json" || low === ".claude") {
        kernels.add("claude");
      } else if (low === "state.db" && /hermes/i.test(dirPath)) {
        kernels.add("hermes");
      } else if (low === "gateway-worker.js" || low === "im-cli-runtime" || low === "accio-mcp-cli") {
        kernels.add("accio-gateway");
      }
    }
    const asarUnpacked = path.join(dirPath, "resources", "app.asar.unpacked");
    if (existsSync(path.join(dirPath, "resources", "opencode-cli")) || existsSync(path.join(asarUnpacked, "opencode"))) {
      kernels.add("opencode");
    }
    if (existsSync(path.join(dirPath, "resources", "openclaw")) || existsSync(path.join(asarUnpacked, "openclaw"))) {
      kernels.add("openclaw");
    }
  } catch {}
  return Array.from(kernels);
}

const ECOSYSTEM_SCAN_TTL_MS = 5000;
const ecosystemScanCache = new Map();

export function clearEcosystemScanCache() {
  ecosystemScanCache.clear();
}

/**
 * Scan the machine (or a test fixture home/env) for installed desktop AI agents, dotdirs,
 * CLIs, MSIX virtualized apps, uv tools, and heuristic Claw-like wrappers.
 */
export function scanAgentEcosystem({
  platform = PLATFORM,
  home = os.homedir(),
  env = process.env,
  shortcutOverrides = null,
} = {}) {
  const roots = resolveEcosystemPlatformRoots({ platform, home, env });
  const bypassCache =
    Array.isArray(shortcutOverrides) || String(env?.LOCAL_MCP_NO_ECOSYSTEM_CACHE || "") === "1";
  const cacheKey = bypassCache
    ? ""
    : [
        platform,
        normalizePathKey(home, platform),
        roots.disabled ? "1" : "0",
        roots.localAppData || "",
        roots.appData || "",
        (roots.programFilesRoots || []).join(";"),
        (roots.uvToolDirs || []).join(";"),
        (roots.pipBinDirs || []).join(";"),
      ].join("|");

  if (cacheKey) {
    const cached = ecosystemScanCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ECOSYSTEM_SCAN_TTL_MS) {
      return cached.value;
    }
  }

  if (roots.disabled) {
    return {
      platform,
      home,
      agents: [],
      byEngine: new Map(),
      clawShells: [],
      dynamicSkills: [],
      shortcuts: [],
      msixApps: [],
    };
  }

  const shortcuts = scanDesktopShortcuts({ platform, home, env, roots, shortcutOverrides });
  const msixApps = scanMsixLocalCacheApps({ platform, home, env, roots });

  const catalogApps = [];
  const coveredAppDirKeys = new Set();

  const recordAppDir = (dir) => {
    if (dir) coveredAppDirKeys.add(normalizePathKey(dir, platform));
  };

  for (const def of AGENT_ECOSYSTEM_CATALOG) {
    const appDirs = [];
    const executables = [];
    const dataDirs = [];
    const roamingDataDirs = [];
    const skillDirs = [];
    const matchedShortcuts = [];
    const embeddedKernels = new Set();

    const addAppDir = (dir) => {
      if (!dir || !existsSync(dir)) return;
      if (!appDirs.some((d) => normalizePathKey(d, platform) === normalizePathKey(dir, platform))) {
        appDirs.push(dir);
        recordAppDir(dir);
        for (const k of inspectEmbeddedKernelHints(dir)) embeddedKernels.add(k);
        const foundBins = findExecutablesInsideAppDir(dir, def.exeNames || [], { platform });
        for (const b of foundBins) {
          if (!executables.includes(b)) executables.push(b);
        }
      }
    };

    // 1. Standard OS install dirs
    if (platform === "win32") {
      const candidateBases = [
        roots.localAppData ? path.join(roots.localAppData, "Programs") : "",
        roots.localAppData,
        ...roots.programFilesRoots,
      ].filter(Boolean);
      for (const base of candidateBases) {
        for (const rel of def.appDirNames || []) {
          addAppDir(path.join(base, rel));
        }
      }
      // Check MSIX LocalCache/Local redirects (e.g. Factory Desktop under Packages\*\LocalCache\Local\Factory)
      for (const m of msixApps) {
        if ((def.appDirNames || []).some((n) => n.toLowerCase() === m.appName.toLowerCase())) {
          addAppDir(m.dir);
        }
      }
    } else if (platform === "darwin") {
      for (const appRoot of roots.macAppDirs) {
        for (const bundle of def.macBundles || []) {
          addAppDir(path.join(appRoot, bundle));
        }
      }
    } else {
      for (const optRoot of roots.linuxAppDirs) {
        for (const rel of def.appDirNames || []) {
          addAppDir(path.join(optRoot, rel));
        }
      }
    }

    // 2. Shortcuts (Desktop & Start Menu)
    for (const sc of shortcuts) {
      const nameMatches = (def.shortcutPatterns || []).some((re) => re.test(sc.name));
      const targetMatches = (sc.targets || []).some((t) =>
        (def.exeNames || []).some((ex) => path.basename(t).toLowerCase() === ex.toLowerCase()) ||
        (def.appDirNames || []).some((d) => t.toLowerCase().includes(`${path.sep}${d.toLowerCase()}${path.sep}`))
      );
      if (nameMatches || targetMatches) {
        matchedShortcuts.push(sc);
        for (const t of sc.targets || []) {
          if (existsSync(t)) {
            if (!executables.includes(t)) executables.push(t);
            const maybeAppDir = path.dirname(t);
            // If executable sits in appDir/app-x.y.z/resources/bin/foo.exe or appDir/foo.exe, capture parent appDir
            if (/[\\/]resources[\\/]bin$/i.test(maybeAppDir)) {
              addAppDir(path.dirname(path.dirname(path.dirname(maybeAppDir))));
            } else if (/^app-\d/i.test(path.basename(maybeAppDir))) {
              addAppDir(path.dirname(maybeAppDir));
            } else {
              addAppDir(maybeAppDir);
            }
          }
        }
      }
    }

    // 3. Dotdirs & Roaming Data dirs
    for (const rel of def.dotDirs || []) {
      const full = path.join(home, rel);
      if (existsSync(full)) {
        dataDirs.push(full);
        for (const k of inspectEmbeddedKernelHints(full)) embeddedKernels.add(k);
      }
    }
    if (roots.appData) {
      for (const rel of def.roamingDirs || []) {
        const full = path.join(roots.appData, rel);
        if (existsSync(full)) {
          roamingDataDirs.push(full);
          for (const k of inspectEmbeddedKernelHints(full)) embeddedKernels.add(k);
        }
      }
    }

    // 4. uv / pip tool binaries (e.g. hermes / copaw installed via uv tool install)
    const uvHit = resolveUvToolExecutable(def.exeNames || [], roots.uvToolDirs, platform);
    if (uvHit && !executables.includes(uvHit.path)) {
      executables.push(uvHit.path);
    }
    for (const pipDir of roots.pipBinDirs) {
      if (!existsSync(pipDir)) continue;
      for (const name of def.exeNames || []) {
        const full = path.join(pipDir, name);
        if (existsSync(full) && !executables.includes(full)) {
          executables.push(full);
        }
      }
    }

    // 5. Skills directories (including dynamic multi-account Accio skills)
    if (def.engine === "accio") {
      for (const acc of resolveAccioAccountDirs(home)) {
        const sk = path.join(acc.dir, "skills");
        if (existsSync(sk)) skillDirs.push(sk);
      }
    }
    for (const rel of def.skillRelDirs || []) {
      const full = path.join(home, rel);
      if (existsSync(full) && !skillDirs.includes(full)) skillDirs.push(full);
    }

    const installed =
      executables.length > 0 ||
      appDirs.length > 0 ||
      dataDirs.length > 0 ||
      roamingDataDirs.length > 0 ||
      matchedShortcuts.length > 0;

    if (installed) {
      // Pick best CLI vs desktop executable
      const CLI_BASENAMES = new Set(["droid", "hermes", "hermes-acp", "openclaw", "moltbot", "clawdbot", "moonclaw", "qodercli", "copaw", "traecli", "kiro-cli", "cline", "kilo"]);
      const cliExe =
        executables.find((p) => CLI_BASENAMES.has(path.basename(p, path.extname(p)).toLowerCase())) || "";
      const desktopExe =
        executables.find((p) => {
          const base = path.basename(p, path.extname(p)).toLowerCase();
          return !CLI_BASENAMES.has(base) && /\.(?:exe|app)$/i.test(p);
        }) || "";

      catalogApps.push({
        id: def.id,
        engine: def.engine,
        label: def.label,
        vendor: def.vendor,
        category: def.category,
        clawDerivative: Boolean(def.clawDerivative || def.engine === "openclaw" || def.engine === "moonclaw"),
        installed: true,
        executable: cliExe || desktopExe || "",
        cliExecutable: cliExe,
        desktopExecutable: desktopExe,
        executables,
        appDirs,
        dataDirs,
        roamingDataDirs,
        skillDirs,
        shortcuts: matchedShortcuts,
        embeddedKernels: Array.from(embeddedKernels),
        capabilities: { ...def.capabilities },
        installLink: def.installLink || "",
        heuristic: false,
      });
    }
  }

  // 6. Heuristic Claw-like / External Desktop Agent Scanner (scans uncataloged `~/.*claw*`, `Local\Programs\*Claw*`, etc.)
  const heuristicAgents = [];
  const seenEngines = new Set(catalogApps.map((a) => a.engine));
  const seenHeurKeys = new Set();

  const probeHeuristicDir = (dirPath, rawName, kind) => {
    const cleanName = String(rawName || "").replace(/^\./, "").trim();
    if (!cleanName || !CLAW_NAME_HEURISTIC_RE.test(cleanName)) return;
    const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!slug || seenEngines.has(slug) || CATALOG_BY_ID.has(slug) || seenHeurKeys.has(slug)) return;
    // Also skip standard clawhub roaming dir if openclaw catalog item already covered it
    if (slug === "clawhub") return;
    seenHeurKeys.add(slug);

    const kernels = inspectEmbeddedKernelHints(dirPath);
    const skillDirs = [];
    for (const rel of [
      "skills",
      path.join("workspace", "skills"),
      path.join("openclaw", "skills"),
      path.join("openclaw", "workspace", "skills"),
    ]) {
      const sk = path.join(dirPath, rel);
      if (existsSync(sk) && !skillDirs.includes(sk)) skillDirs.push(sk);
    }
    const exeCandidates = kind === "app"
      ? findExecutablesInsideAppDir(dirPath, [`${cleanName}.exe`, `${slug}.exe`, cleanName, slug, "openclaw", "openclaw.exe"], { platform, maxDepth: 3 })
      : [];

    const entry = {
      id: slug,
      engine: slug,
      label: cleanName,
      vendor: "Heuristic",
      category: "claw_derivative",
      clawDerivative: true,
      installed: true,
      executable: exeCandidates[0] || "",
      cliExecutable: "",
      desktopExecutable: exeCandidates[0] || "",
      executables: exeCandidates,
      appDirs: kind === "app" ? [dirPath] : [],
      dataDirs: kind === "dotdir" ? [dirPath] : [],
      roamingDataDirs: kind === "roaming" ? [dirPath] : [],
      skillDirs,
      shortcuts: [],
      embeddedKernels: kernels,
      capabilities: {
        cli: kernels.includes("openclaw") || kernels.includes("opencode"),
        acp: kernels.includes("openclaw") || kernels.includes("opencode"),
        sessions: kernels.includes("openclaw") || existsSync(path.join(dirPath, "agents")) || existsSync(path.join(dirPath, "sessions")),
        skills: skillDirs.length > 0,
        desktop: kind === "app" || exeCandidates.length > 0,
        cua: kind === "app" || exeCandidates.length > 0,
      },
      installLink: "",
      heuristic: true,
    };
    heuristicAgents.push(entry);
  };

  if (existsSync(home)) {
    try {
      for (const ent of readdirSync(home, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.startsWith(".")) continue;
        probeHeuristicDir(path.join(home, ent.name), ent.name, "dotdir");
      }
    } catch {}
  }

  const scanAppContainers = [
    ...(platform === "win32" && roots.localAppData ? [path.join(roots.localAppData, "Programs")] : []),
    ...roots.macAppDirs,
    ...roots.linuxAppDirs,
  ];
  for (const container of scanAppContainers) {
    if (!container || !existsSync(container)) continue;
    try {
      for (const ent of readdirSync(container, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const full = path.join(container, ent.name);
        if (coveredAppDirKeys.has(normalizePathKey(full, platform))) continue;
        probeHeuristicDir(full, ent.name.replace(/\.app$/i, ""), "app");
      }
    } catch {}
  }

  const agents = [...catalogApps, ...heuristicAgents];
  const byEngine = new Map();
  const dynamicSkills = [];
  const seenSkillKeys = new Set();

  for (const agent of agents) {
    byEngine.set(agent.engine, agent);
    for (const sk of agent.skillDirs || []) {
      const key = `${agent.engine}:${normalizePathKey(sk, platform)}`;
      if (!seenSkillKeys.has(key)) {
        seenSkillKeys.add(key);
        dynamicSkills.push({ engine: agent.engine, label: agent.label, dir: sk });
      }
    }
  }

  const result = {
    platform,
    home,
    agents,
    byEngine,
    clawShells: agents.filter((a) => a.clawDerivative),
    dynamicSkills,
    shortcuts,
    msixApps,
  };
  if (cacheKey) {
    ecosystemScanCache.set(cacheKey, { at: Date.now(), value: result });
    if (ecosystemScanCache.size > 16) {
      const oldest = ecosystemScanCache.keys().next().value;
      if (oldest !== undefined) ecosystemScanCache.delete(oldest);
    }
  }
  return result;
}
