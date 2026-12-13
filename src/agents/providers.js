import os from "node:os";
import path from "node:path";

import { ACP_AGENT_CATALOG, detectAcpAgent } from "./acp-registry.js";
import { createAcpProvider } from "./acp-runner.js";
import { isPidAlive, killProcessTree } from "./process-utils.js";
import {
  createMacQuarantineError,
  extractMacAppBundlePath,
  findBundledAppExecutable,
  findBundledClaudeCandidates,
  findBundledCodexCandidates,
  findBundledDshCandidates,
  findBundledZCodeCandidates,
  inspectMacAppQuarantine,
  isUuid,
} from "./providers/bin-resolve.js";
import {
  buildAgentApiEnv,
  readAntigravityDefaultPlanModel,
} from "./providers/antigravity-transcript.js";
import { createAntigravityAdapter } from "./providers/antigravity.js";
import { createClaudeAdapter } from "./providers/claude.js";
import { createCodexAdapter } from "./providers/codex.js";
import { createDesktopIdeAdapter, discoveryProvider } from "./providers/desktop-ide.js";
import {
  createDshAdapter,
  mintDshAuthCookie,
  readDshBrowserSessionSecret,
} from "./providers/dsh.js";
import { createGeminiCliAdapter } from "./providers/gemini.js";
import { createOpenCodeAdapter } from "./providers/opencode.js";
import { createPiAdapter } from "./providers/pi.js";
import { createWorkBuddyAdapter } from "./providers/workbuddy.js";
import { createZCodeAdapter } from "./providers/zcode.js";
import { createEcosystemAppAdapter, registerEcosystemProviders } from "./providers/ecosystem.js";

export {
  isPidAlive,
  killProcessTree,
  isUuid,
  findBundledCodexCandidates,
  findBundledClaudeCandidates,
  findBundledZCodeCandidates,
  findBundledDshCandidates,
  findBundledAppExecutable,
  extractMacAppBundlePath,
  inspectMacAppQuarantine,
  createMacQuarantineError,
  readAntigravityDefaultPlanModel,
  buildAgentApiEnv,
  createAntigravityAdapter,
  createCodexAdapter,
  createClaudeAdapter,
  createGeminiCliAdapter,
  createOpenCodeAdapter,
  createPiAdapter,
  readDshBrowserSessionSecret,
  mintDshAuthCookie,
  createDshAdapter,
  createWorkBuddyAdapter,
  createZCodeAdapter,
  createDesktopIdeAdapter,
  createEcosystemAppAdapter,
  discoveryProvider,
};

export function createDefaultProviders(options = {}) {
  const home = options.homeDir || os.homedir();
  const list = [
    createAntigravityAdapter(options),
    createCodexAdapter(options),
    createClaudeAdapter(options),
    createGeminiCliAdapter(options),
    createOpenCodeAdapter(options),
    createPiAdapter(options),
    createDshAdapter(options),
    createWorkBuddyAdapter(options),
    createZCodeAdapter(options),
    createDesktopIdeAdapter({
      engine: "cursor",
      label: "Cursor",
      dataDir: path.join(home, ".cursor"),
      cliNames: ["cursor-agent"],
      cuaClient: options.cuaClient,
      checkQuarantine: options.checkQuarantine,
      homeDir: options.homeDir,
      env: options.env,
    }),
    createDesktopIdeAdapter({
      engine: "windsurf",
      label: "Windsurf",
      dataDir: path.join(home, ".codeium", "windsurf"),
      cliNames: [],
      cuaClient: options.cuaClient,
      checkQuarantine: options.checkQuarantine,
      homeDir: options.homeDir,
      env: options.env,
    }),
  ];
  const map = new Map(list.map((p) => [p.name, p]));
  const acpEnv = options.env || process.env;
  const acpManager = options.acpManager || null;
  registerEcosystemProviders(map, {
    env: acpEnv,
    homeDir: home,
    acpManager,
    cuaClient: options.cuaClient,
  });
  return map;
}
