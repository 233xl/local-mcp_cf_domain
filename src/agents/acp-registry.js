import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACP_PROTOCOL_VERSION, createAcpClient } from "./acp-client.js";
import { findNvmAndNpmGlobalDirs, resolveExecutableWithOrigin } from "./availability.js";
import { resolveEcosystemPlatformRoots, scanAgentEcosystem } from "./ecosystem-discovery.js";
import { buildOpenCodeLocationEnv, discoverOpenCodeLocations } from "./embedded-runtimes.js";

const PLATFORM = os.platform();

/**
 * Standard ACP Agent catalog aligned with the official ACP Registry
 * (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)
 * and official CLI flags.
 */
export const ACP_AGENT_CATALOG = Object.freeze([
  {
    engine: "antigravity",
    registryId: "antigravity-acp",
    label: "Antigravity",
    binNames: ["agy"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["ag", "antigravity-acp"],
    coreEngine: true,
    installLink: "https://antigravity.google/",
    extraPaths({ home, env, platform }) {
      const localAppData = env?.LOCALAPPDATA || path.join(home, "AppData", "Local");
      return [
        env?.AGY_BIN || "",
        ...(platform === "win32"
          ? [path.join(localAppData, "agy", "bin", "agy.exe")]
          : [path.join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
      ];
    },
  },
  {
    engine: "gemini",
    registryId: "gemini",
    label: "Gemini CLI",
    binNames: ["gemini"],
    npmPackages: ["@google/gemini-cli"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["gemini-cli"],
    coreEngine: true,
    installLink: "https://github.com/google-gemini/gemini-cli",
  },
  {
    engine: "cursor",
    registryId: "cursor",
    label: "Cursor",
    binNames: ["cursor-agent"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["cursor-agent"],
    coreEngine: true,
    installLink: "https://cursor.com/docs/cli/acp",
  },
  {
    engine: "opencode",
    registryId: "opencode",
    label: "OpenCode",
    binNames: ["opencode"],
    npmPackages: ["opencode-ai"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["opencode-v2"],
    coreEngine: true,
    installLink: "https://opencode.ai/",
    extraPaths({ home, platform }) {
      return [
        path.join(home, ".opencode", "bin", platform === "win32" ? "opencode.exe" : "opencode"),
        ...(platform === "darwin" ? ["/Applications/OpenCode.app/Contents/Resources/bin/opencode"] : []),
      ];
    },
  },
  {
    engine: "workbuddy",
    registryId: "codebuddy-code",
    label: "WorkBuddy",
    binNames: ["codebuddy", "cbc"],
    npmPackages: ["@tencent-ai/codebuddy-code"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["codebuddy", "codebuddy-code", "cbc"],
    coreEngine: true,
    installLink: "https://www.codebuddy.ai/cli/",
  },
  {
    engine: "claude",
    registryId: "claude-acp",
    label: "Claude Code",
    binNames: ["claude-agent-acp"],
    npmPackages: ["@agentclientprotocol/claude-agent-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["claude-acp", "claude-agent-acp"],
    coreEngine: true,
    installLink: "https://github.com/zed-industries/claude-agent-acp",
  },
  {
    engine: "codex",
    registryId: "codex-acp",
    label: "Codex",
    binNames: ["codex-acp"],
    npmPackages: ["@agentclientprotocol/codex-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["codex-acp"],
    coreEngine: true,
    installLink: "https://github.com/zed-industries/codex-acp",
  },
  {
    engine: "kimi",
    registryId: "kimi",
    label: "Kimi",
    binNames: ["kimi", "kimi-code"],
    npmPackages: ["@moonshot-ai/kimi-code"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["kimi-code"],
    coreEngine: true,
    installLink: "https://www.kimi.com/coding/docs/en/kimi-cli.html",
  },
  {
    engine: "qwen-code",
    registryId: "qwen-code",
    label: "Qwen Code",
    binNames: ["qwen-code", "qwen"],
    npmPackages: ["@qwen-code/qwen-code"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["qwen", "qwen_code"],
    coreEngine: true,
    installLink: "https://qwenlm.github.io/qwen-code-docs/en/users/overview",
  },
  {
    engine: "pi",
    registryId: "pi",
    label: "Pi",
    binNames: ["pi-acp"],
    npmPackages: ["pi-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["pi-acp", "pi-coding-agent"],
    coreEngine: true,
    installLink: "https://shittycodingagent.ai/",
  },
  {
    engine: "omp",
    registryId: "omp",
    label: "Oh My Pi",
    binNames: ["omp"],
    npmPackages: ["@oh-my-pi/pi-coding-agent", "omp"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["oh-my-pi"],
    coreEngine: false,
    installLink: "https://github.com/can1357/oh-my-pi",
  },
  {
    engine: "auggie",
    registryId: "auggie",
    label: "Auggie CLI",
    binNames: ["auggie"],
    npmPackages: ["@augmentcode/auggie"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    env: Object.freeze({ AUGMENT_DISABLE_AUTO_UPDATE: "1" }),
    installLink: "https://www.augmentcode.com/",
  },
  {
    engine: "cline",
    registryId: "cline",
    label: "Cline",
    binNames: ["cline"],
    npmPackages: ["cline"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://cline.bot/",
  },
  {
    engine: "github-copilot-cli",
    registryId: "github-copilot-cli",
    label: "GitHub Copilot",
    binNames: ["copilot"],
    npmPackages: ["@github/copilot"],
    acpArgs: ["--acp", "--stdio"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["copilot"],
    coreEngine: false,
    installLink: "https://github.com/github/copilot-cli",
  },
  {
    engine: "qoder",
    registryId: "qoder",
    label: "Qoder CLI",
    binNames: ["qodercli", "qoder"],
    npmPackages: ["@qoder-ai/qodercli"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["qodercli"],
    coreEngine: false,
    installLink: "https://qoder.com",
    extraPaths({ home, env, platform }) {
      const candidates = [
        path.join(home, ".qoder", "bin", platform === "win32" ? "qodercli.exe" : "qodercli"),
        path.join(home, ".qoder", "local", "qodercli"),
      ];
      try {
        const eco = scanAgentEcosystem({ platform, home, env });
        const hit = eco.byEngine.get("qoder");
        if (hit?.cliExecutable) candidates.push(hit.cliExecutable);
      } catch {}
      return candidates;
    },
  },
  {
    engine: "copaw",
    registryId: "copaw",
    label: "CoPaw",
    binNames: ["copaw"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["copaw-agent", "agentscope-copaw"],
    coreEngine: false,
    installLink: "https://github.com/agentscope-ai/CoPaw",
    extraPaths({ home, env, platform }) {
      const candidates = [path.join(home, ".copaw", "bin", platform === "win32" ? "copaw.exe" : "copaw")];
      try {
        const roots = resolveEcosystemPlatformRoots({ platform, home, env });
        for (const p of [...roots.uvToolDirs, ...roots.pipBinDirs]) {
          candidates.push(path.join(p, "copaw", platform === "win32" ? "Scripts" : "bin", platform === "win32" ? "copaw.exe" : "copaw"));
          candidates.push(path.join(p, platform === "win32" ? "copaw.exe" : "copaw"));
        }
      } catch {}
      return candidates;
    },
  },
  {
    engine: "kiro",
    registryId: "kiro",
    label: "Kiro CLI",
    binNames: ["kiro-cli"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["kiro-cli"],
    coreEngine: false,
    installLink: "https://kiro.dev/cli/",
  },
  {
    engine: "goose",
    registryId: "goose",
    label: "Goose",
    binNames: ["goose"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://block.github.io/goose/",
  },
  {
    engine: "agoragentic-acp",
    registryId: "agoragentic-acp",
    label: "Agoragentic",
    binNames: ["agoragentic-mcp"],
    npmPackages: ["agoragentic-mcp"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["agoragentic"],
    coreEngine: false,
    installLink: "https://agoragentic.com",
  },
  {
    engine: "amp-acp",
    registryId: "amp-acp",
    label: "Amp",
    binNames: ["amp-acp"],
    npmPackages: ["amp-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["amp"],
    coreEngine: false,
    installLink: "https://github.com/tao12345666333/amp-acp",
  },
  {
    engine: "autohand",
    registryId: "autohand",
    label: "Autohand Code",
    binNames: ["autohand-acp"],
    npmPackages: ["@autohandai/autohand-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["autohand-acp"],
    coreEngine: false,
    installLink: "https://www.autohand.ai/cli/",
  },
  {
    engine: "codewhale",
    registryId: "codewhale",
    label: "CodeWhale",
    binNames: ["codewhale"],
    acpArgs: ["serve", "--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://codewhale.net/",
  },
  {
    engine: "cortex-code",
    registryId: "cortex-code",
    label: "Cortex Code",
    binNames: ["cortex"],
    acpArgs: ["acp", "serve"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["cortex"],
    coreEngine: false,
    installLink: "https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli",
  },
  {
    engine: "corust-agent",
    registryId: "corust-agent",
    label: "Corust Agent",
    binNames: ["corust-agent-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["corust"],
    coreEngine: false,
    installLink: "https://github.com/Corust-ai/corust-agent-release/releases",
  },
  {
    engine: "crow-cli",
    registryId: "crow-cli",
    label: "crow-cli",
    binNames: ["crow-cli"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["crow"],
    coreEngine: false,
    installLink: "https://crow-ai.dev/",
  },
  {
    engine: "deepagents",
    registryId: "deepagents",
    label: "DeepAgents",
    binNames: ["deepagents-acp"],
    npmPackages: ["deepagents-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://docs.langchain.com/oss/javascript/deepagents/overview",
  },
  {
    engine: "devin",
    registryId: "devin",
    label: "Devin CLI",
    binNames: ["devin"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["devin-cli"],
    coreEngine: false,
    installLink: "https://cli.devin.ai/docs",
  },
  {
    engine: "dimcode",
    registryId: "dimcode",
    label: "DimCode",
    binNames: ["dimcode"],
    npmPackages: ["dimcode"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://dimcode.dev/docs/acp.html",
  },
  {
    engine: "dirac",
    registryId: "dirac",
    label: "Dirac",
    binNames: ["dirac-cli", "dirac"],
    npmPackages: ["dirac-cli"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["dirac-cli"],
    coreEngine: false,
    installLink: "https://dirac.run",
  },
  {
    engine: "factory-droid",
    registryId: "factory-droid",
    label: "Factory Droid",
    binNames: ["droid"],
    npmPackages: ["droid"],
    acpArgs: ["exec", "--output-format", "acp-daemon"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["droid", "factory", "factory-desktop"],
    coreEngine: false,
    env: Object.freeze({
      DROID_DISABLE_AUTO_UPDATE: "true",
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
    }),
    params: Object.freeze({ supportsMcpServers: false }),
    installLink: "https://factory.ai/product/cli",
    extraPaths({ home, env, platform }) {
      const candidates = [
        env?.FACTORY_DROID_BIN || "",
        path.join(home, ".factory", "bin", platform === "win32" ? "droid.exe" : "droid"),
      ];
      try {
        const eco = scanAgentEcosystem({ platform, home, env });
        const hit = eco.byEngine.get("factory-droid");
        if (hit) {
          for (const exe of hit.executables || []) {
            if (/^droid(?:\.exe)?$/i.test(path.basename(exe))) {
              candidates.push(exe);
            }
          }
        }
      } catch {}
      return candidates;
    },
  },
  {
    engine: "fast-agent",
    registryId: "fast-agent",
    label: "fast-agent",
    binNames: ["fast-agent-acp"],
    acpArgs: ["-x"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://fast-agent.ai/acp/",
  },
  {
    engine: "fx",
    registryId: "fx",
    label: "fx",
    binNames: ["fx"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://fx.sh/docs/getting-started/installation",
  },
  {
    engine: "gjc",
    registryId: "gjc",
    label: "Gajae Code",
    binNames: ["gjc"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["gajae-code"],
    coreEngine: false,
    env: Object.freeze({ GJC_ACP_PERMISSION_MODE: "prompt" }),
    installLink: "https://gajae-code.com",
  },
  {
    engine: "glm-acp-agent",
    registryId: "glm-acp-agent",
    label: "GLM Agent",
    binNames: ["glm-acp-agent"],
    npmPackages: ["glm-acp-agent"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["glm-agent"],
    coreEngine: false,
    installLink: "https://github.com/stefandevo/glm-acp-agent",
  },
  {
    engine: "grok",
    registryId: "grok",
    label: "Grok",
    binNames: ["grok"],
    acpArgs: ["agent", "stdio"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["grok-cli"],
    coreEngine: false,
    installLink: "https://docs.x.ai/build/overview",
  },
  {
    engine: "hermes",
    registryId: "hermes",
    label: "Hermes Agent",
    binNames: ["hermes-acp", "hermes"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["hermes-agent", "hermes-acp", "nous-hermes"],
    coreEngine: false,
    installLink: "https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
    resolveAcpArgs({ bin }) {
      const base = path.basename(String(bin || ""), path.extname(String(bin || ""))).toLowerCase();
      if (base === "hermes-acp") return [];
      if (base === "uvx") return ["--from", "hermes-agent", "hermes", "acp"];
      return ["acp"];
    },
    extraPaths({ home, env, platform }) {
      const candidates = [
        env?.HERMES_BIN || "",
        path.join(home, ".hermes", "bin", platform === "win32" ? "hermes-acp.exe" : "hermes-acp"),
        path.join(home, ".hermes", "bin", platform === "win32" ? "hermes.exe" : "hermes"),
        path.join(home, ".local", "bin", platform === "win32" ? "hermes-acp.exe" : "hermes-acp"),
        path.join(home, ".local", "bin", platform === "win32" ? "hermes.exe" : "hermes"),
      ];
      try {
        const roots = resolveEcosystemPlatformRoots({ platform, home, env });
        const binFolder = platform === "win32" ? "Scripts" : "bin";
        for (const toolsRoot of roots.uvToolDirs) {
          for (const pkgName of ["hermes-agent", "hermes"]) {
            for (const exe of platform === "win32" ? ["hermes-acp.exe", "hermes.exe"] : ["hermes-acp", "hermes"]) {
              candidates.push(path.join(toolsRoot, pkgName, binFolder, exe));
            }
          }
        }
        for (const pipDir of roots.pipBinDirs) {
          for (const exe of platform === "win32" ? ["hermes-acp.exe", "hermes.exe"] : ["hermes-acp", "hermes"]) {
            candidates.push(path.join(pipDir, exe));
          }
        }
      } catch {}
      return candidates;
    },
    fallbackResolve({ env, home, platform }) {
      const hasHermesHome =
        existsSync(path.join(home, ".hermes")) ||
        resolveEcosystemPlatformRoots({ platform, home, env }).uvToolDirs.some((d) =>
          existsSync(path.join(d, "hermes-agent"))
        );
      if (!hasHermesHome) return null;
      const uvxHit = resolveExecutableWithOrigin(["uvx"], [], { env, home, platform });
      if (uvxHit?.path) {
        return { path: uvxHit.path, onPath: uvxHit.onPath, source: "uvx_fallback" };
      }
      return null;
    },
  },
  {
    engine: "openclaw",
    registryId: "openclaw",
    label: "OpenClaw",
    binNames: ["openclaw", "moltbot", "clawdbot"],
    npmPackages: ["openclaw", "moltbot", "clawdbot"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["moltbot", "clawdbot", "openclaw-acp"],
    coreEngine: false,
    env: Object.freeze({
      OPENCLAW_NO_UPDATE_CHECK: "1",
    }),
    installLink: "https://docs.openclaw.ai/cli/acp",
    extraPaths({ home, env, platform }) {
      const candidates = [
        env?.OPENCLAW_BIN || "",
        path.join(home, ".openclaw", "bin", platform === "win32" ? "openclaw.exe" : "openclaw"),
        path.join(home, ".moltbot", "bin", platform === "win32" ? "moltbot.exe" : "moltbot"),
        path.join(home, ".clawdbot", "bin", platform === "win32" ? "clawdbot.exe" : "clawdbot"),
      ];
      try {
        const eco = scanAgentEcosystem({ platform, home, env });
        const oc = eco.byEngine.get("openclaw");
        if (oc) candidates.push(...(oc.executables || []));
      } catch {}
      return candidates;
    },
  },
  {
    engine: "moonclaw",
    registryId: "moonclaw",
    label: "MoonClaw",
    binNames: ["moonclaw"],
    npmPackages: ["moonclaw"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["moonsuite", "mooncode", "moonclaw-cli"],
    coreEngine: false,
    installLink: "https://github.com/MoonshotAI/moonclaw",
    extraPaths({ home, env, platform }) {
      const candidates = [
        env?.MOONCLAW_BIN || "",
        path.join(home, ".moonsuite", "bin", platform === "win32" ? "moonclaw.exe" : "moonclaw"),
        path.join(home, ".moonsuite", "products", "moonclaw", "bin", platform === "win32" ? "moonclaw.exe" : "moonclaw"),
      ];
      try {
        const eco = scanAgentEcosystem({ platform, home, env });
        const mc = eco.byEngine.get("moonclaw");
        if (mc) candidates.push(...(mc.executables || []));
      } catch {}
      return candidates;
    },
  },
  {
    engine: "hoplite",
    registryId: "hoplite",
    label: "Hoplite",
    binNames: ["hoplite"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://hoplite.sh/docs/cli#install",
  },
  {
    engine: "junie",
    registryId: "junie",
    label: "Junie",
    binNames: ["junie"],
    acpArgs: ["--acp", "true"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://junie.jetbrains.com/docs/junie-cli-acp.html",
  },
  {
    engine: "kilo",
    registryId: "kilo",
    label: "Kilo",
    binNames: ["kilo"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["kilo-code", "kilocode"],
    coreEngine: false,
    installLink: "https://kilo.ai/docs/code-with-ai/platforms/cli",
  },
  {
    engine: "minimax-code",
    registryId: "minimax-code",
    label: "MiniMax Code",
    binNames: ["mcode"],
    npmPackages: ["@minimax-ai/code"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["mcode"],
    coreEngine: false,
    installLink: "https://agent.minimax.io",
  },
  {
    engine: "minion-code",
    registryId: "minion-code",
    label: "Minion Code",
    binNames: ["minion-code"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://github.com/femto/minion-code",
  },
  {
    engine: "mistral-vibe",
    registryId: "mistral-vibe",
    label: "Mistral Vibe",
    binNames: ["vibe-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["vibe-acp", "vibe"],
    coreEngine: false,
    installLink: "https://github.com/mistralai/mistral-vibe",
  },
  {
    engine: "nova",
    registryId: "nova",
    label: "Nova",
    binNames: ["nova"],
    npmPackages: ["@compass-ai/nova"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://www.compassap.ai/portfolio/nova.html",
  },
  {
    engine: "poolside",
    registryId: "poolside",
    label: "Poolside",
    binNames: ["pool"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["pool"],
    coreEngine: false,
    installLink: "https://docs.poolside.ai/cli/pool",
  },
  {
    engine: "sigit",
    registryId: "sigit",
    label: "siGit Code",
    binNames: ["sigit"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://github.com/getsigit/sigit",
  },
  {
    engine: "stakpak",
    registryId: "stakpak",
    label: "Stakpak",
    binNames: ["stakpak"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    installLink: "https://stakpak.dev/",
  },
  {
    engine: "traecli",
    registryId: "traecli",
    label: "TRAE CLI",
    binNames: ["traecli"],
    acpArgs: ["acp", "serve"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["trae", "trae-cli"],
    coreEngine: false,
    installLink: "https://docs.trae.cn/cli_get-started-with-trae-cli",
  },
  {
    engine: "vtcode",
    registryId: "vtcode",
    label: "VT Code",
    binNames: ["vtcode"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
    env: Object.freeze({
      VT_ACP_ENABLED: "1",
      VT_ACP_ZED_ENABLED: "1",
    }),
    installLink: "https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md",
  },
]);

const CATALOG_BY_KEY = new Map();
for (const def of ACP_AGENT_CATALOG) {
  CATALOG_BY_KEY.set(def.engine.toLowerCase(), def);
  CATALOG_BY_KEY.set(def.registryId.toLowerCase(), def);
  for (const alias of def.aliases || []) {
    CATALOG_BY_KEY.set(String(alias).toLowerCase(), def);
  }
}

/**
 * Look up an ACP agent definition by canonical engine name, registry ID, or alias.
 */
export function resolveAcpAgentDefinition(engineOrId) {
  const key = String(engineOrId || "").trim().toLowerCase();
  if (!key) return null;
  return CATALOG_BY_KEY.get(key) || null;
}

/**
 * Return a Map of all lowercase ACP engine names, registry IDs, and aliases to canonical engine IDs.
 */
export function getAcpAgentAliasMap() {
  const aliases = new Map();
  for (const def of ACP_AGENT_CATALOG) {
    aliases.set(def.engine.toLowerCase(), def.engine);
    aliases.set(def.registryId.toLowerCase(), def.engine);
    for (const alias of def.aliases || []) {
      const clean = String(alias || "").trim().toLowerCase();
      if (clean && !aliases.has(clean)) aliases.set(clean, def.engine);
    }
  }
  return aliases;
}

/**
 * Build a localized installation hint for any cataloged ACP engine.
 */
export function getAcpInstallHint(engineOrDef, locale = "zh") {
  const def = typeof engineOrDef === "string" ? resolveAcpAgentDefinition(engineOrDef) : engineOrDef;
  if (!def) return "";
  const label = def.label || def.engine;
  const npmPkg = Array.isArray(def.npmPackages) && def.npmPackages[0] ? def.npmPackages[0] : "";
  const link = def.installLink || "";
  const cmdHint = npmPkg ? `npm install -g ${npmPkg}` : def.binNames?.[0] ? `${def.binNames[0]}` : "";
  const lang = String(locale || "zh").slice(0, 2).toLowerCase();
  if (lang === "en") {
    const suffix = npmPkg ? `: ${cmdHint}` : "";
    return `Install ${label} CLI${suffix}${link ? ` (${link})` : ""} and rescan.`;
  }
  if (lang === "ja") {
    const suffix = npmPkg ? `（${cmdHint}）` : "";
    return `${label} をインストール${suffix}${link ? `（${link}）` : ""}して再スキャンしてください。`;
  }
  const suffix = npmPkg ? `：${cmdHint}` : "";
  return `请先安装 ${label}${suffix}${link ? `（参考 ${link}）` : ""}后重试，再刷新状态。`;
}

function findNpmPackageBinEntry(pkgNames = [], { env = process.env, home = os.homedir(), platform = PLATFORM } = {}) {
  if (!Array.isArray(pkgNames) || pkgNames.length === 0) return "";
  const baseDirs = findNvmAndNpmGlobalDirs({ env, home, platform });
  const candidateRoots = [];
  for (const dir of baseDirs) {
    candidateRoots.push(path.join(dir, "node_modules"));
    candidateRoots.push(path.join(path.dirname(dir), "lib", "node_modules"));
  }
  for (const root of candidateRoots) {
    if (!existsSync(root)) continue;
    for (const pkgName of pkgNames) {
      const pkgDir = path.join(root, pkgName);
      const pkgPath = path.join(pkgDir, "package.json");
      if (!existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const rel = typeof pkg.bin === "string" ? pkg.bin : Object.values(pkg.bin || {})[0];
        if (rel) {
          const entry = path.resolve(pkgDir, rel);
          if (existsSync(entry)) return entry;
        }
      } catch {}
    }
  }
  return "";
}

function formatAcpCommandString(bin, acpArgs = []) {
  if (!bin) return "";
  const needsNodePrefix = /\.(?:cjs|mjs|js)$/i.test(bin);
  const parts = needsNodePrefix ? ["node", bin, ...acpArgs] : [bin, ...acpArgs];
  return parts
    .map((part) => (/\s/.test(part) ? `"${part}"` : part))
    .join(" ");
}

/**
 * Detect whether a specific ACP agent binary/package is installed locally.
 * Pure filesystem/PATH check (never spawns child processes).
 */
export function detectAcpAgent(
  engineOrDef,
  {
    env = process.env,
    home = os.homedir(),
    platform = PLATFORM,
    executableOverride = "",
    allowEverything = false,
  } = {}
) {
  const def = typeof engineOrDef === "string" ? resolveAcpAgentDefinition(engineOrDef) : engineOrDef;
  if (!def) {
    return {
      engine: String(engineOrDef || ""),
      registryId: "",
      label: String(engineOrDef || ""),
      acpSupported: false,
      acpCommand: "",
      acpBin: "",
      acpArgs: [],
      protocolVersion: null,
      onPath: false,
      source: "none",
    };
  }

  let resolvedBin = "";
  let onPath = false;
  let source = "none";
  let hostId = "";
  let hostLabel = "";

  const override = String(executableOverride || "").trim();
  if (override && existsSync(override)) {
    const base = path.basename(override, path.extname(override)).toLowerCase();
    const matchesDef = (def.binNames || []).some((b) => b.toLowerCase() === base);
    if (matchesDef) {
      resolvedBin = override;
      onPath = true;
      source = "override";
    }
  }

  if (!resolvedBin) {
    const extras = typeof def.extraPaths === "function" ? def.extraPaths({ home, env, platform }) : [];
    const hit = resolveExecutableWithOrigin(def.binNames || [], extras, {
      env,
      home,
      platform,
      allowEverything,
      engine: def.engine,
    });
    if (hit.path) {
      resolvedBin = hit.path;
      onPath = Boolean(hit.onPath);
      source = hit.source || "path";
      hostId = hit.hostId || "";
      hostLabel = hit.hostLabel || "";
    }
  }

  if (!resolvedBin && Array.isArray(def.npmPackages) && def.npmPackages.length > 0) {
    const pkgEntry = findNpmPackageBinEntry(def.npmPackages, { env, home, platform });
    if (pkgEntry) {
      resolvedBin = pkgEntry;
      onPath = false;
      source = "npm_package";
    }
  }

  if (!resolvedBin && typeof def.fallbackResolve === "function") {
    const fb = def.fallbackResolve({ env, home, platform });
    if (fb?.path && existsSync(fb.path)) {
      resolvedBin = fb.path;
      onPath = Boolean(fb.onPath);
      source = fb.source || "fallback";
    }
  }

  let extraHostEnv = null;
  if (def.engine === "opencode" && source === "host_bundled" && hostId) {
    const locs = discoverOpenCodeLocations({ platform, home, env });
    const hostLoc = locs.find((l) => l.hostId === hostId) || locs.find((l) => l.kind === "host_bundled");
    if (hostLoc) {
      const built = buildOpenCodeLocationEnv(hostLoc, env);
      if (Object.keys(built).length > 0) extraHostEnv = built;
    }
  }

  const acpSupported = Boolean(resolvedBin);
  const resolvedArgs =
    typeof def.resolveAcpArgs === "function"
      ? def.resolveAcpArgs({ bin: resolvedBin, source, acpArgs: def.acpArgs, home, env, platform })
      : def.acpArgs;
  const acpArgs = Array.isArray(resolvedArgs) ? [...resolvedArgs] : [];
  const mergedEnv =
    def.env || extraHostEnv
      ? { ...(def.env || {}), ...(extraHostEnv || {}) }
      : null;
  return {
    engine: def.engine,
    registryId: def.registryId,
    label: def.label || def.engine,
    acpSupported,
    acpCommand: acpSupported ? formatAcpCommandString(resolvedBin, acpArgs) : "",
    acpBin: resolvedBin,
    acpArgs,
    protocolVersion: acpSupported ? def.protocolVersion || ACP_PROTOCOL_VERSION : null,
    onPath,
    source,
    ...(hostId ? { hostId } : {}),
    ...(hostLabel ? { hostLabel } : {}),
    ...(source === "host_bundled" ? { bundledInHost: true } : {}),
    ...(mergedEnv ? { env: mergedEnv } : {}),
    ...(def.params ? { params: { ...def.params } } : {}),
    ...(def.installLink ? { installLink: def.installLink } : {}),
  };
}

/**
 * Detect all locally installed (and core) ACP-capable agents.
 */
export function detectAllAcpAgents(options = {}) {
  const results = [];
  for (const def of ACP_AGENT_CATALOG) {
    const info = detectAcpAgent(def, options);
    if (def.coreEngine || info.acpSupported) {
      results.push({ ...info, coreEngine: Boolean(def.coreEngine) });
    }
  }
  return results;
}

/**
 * Attach standard ACP capability metadata onto a provider probe record.
 */
export function enrichProbeWithAcp(probe, options = {}) {
  if (!probe || typeof probe !== "object") return probe;
  if (typeof probe.acpSupported === "boolean" && probe.acpCommand !== undefined && probe.protocolVersion !== undefined) {
    return probe;
  }
  const detected = detectAcpAgent(probe.engine, {
    ...options,
    executableOverride: options.executableOverride || probe.executable || "",
  });
  return {
    ...probe,
    acpSupported: Boolean(detected.acpSupported),
    acpCommand: detected.acpCommand || "",
    protocolVersion: detected.acpSupported ? detected.protocolVersion : null,
    ...(detected.registryId ? { acpRegistryId: detected.registryId } : {}),
  };
}

/**
 * Perform an explicit live ACP `initialize` handshake against an agent for diagnostics.
 */
export async function probeAcpHandshake(
  engineOrDef,
  { cwd = process.cwd(), env = process.env, home = os.homedir(), timeoutMs = 8000 } = {}
) {
  const info = detectAcpAgent(engineOrDef, { env, home });
  if (!info.acpSupported || !info.acpBin) {
    return {
      ok: false,
      engine: info.engine,
      acpSupported: false,
      error: `ACP binary for '${info.engine}' not found.`,
    };
  }
  const client = createAcpClient({
    command: info.acpBin,
    args: info.acpArgs,
    cwd,
    env,
    requestTimeoutMs: timeoutMs,
  });
  try {
    await client.start();
    const init = await client.initialize({ timeoutMs });
    return {
      ok: true,
      engine: info.engine,
      registryId: info.registryId,
      acpSupported: true,
      acpCommand: info.acpCommand,
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo,
      agentCapabilities: init.agentCapabilities,
      authMethods: init.authMethods,
    };
  } finally {
    await client.close();
  }
}
