import os from "node:os";
import path from "node:path";
import { resolveAccioPrimarySkillDir } from "../agents/ecosystem-discovery.js";

export const TOOL_CATALOG = Object.freeze([
  {
    id: "agents",
    label: "Agents",
    skillRel: [".agents", "skills"],
    parentRel: [".agents"],
    isPrimaryDefault: true,
    meshTarget: false,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    engine: "antigravity",
    skillRel: [".gemini", "antigravity", "skills"],
    parentRel: [".gemini", "antigravity"],
    meshTarget: true,
  },
  {
    id: "codex",
    label: "Codex",
    engine: "codex",
    skillRel: [".codex", "skills"],
    parentRel: [".codex"],
    meshTarget: true,
  },
  {
    id: "claude",
    label: "Claude Code",
    engine: "claude",
    skillRel: [".claude", "skills"],
    parentRel: [".claude"],
    meshTarget: true,
  },
  {
    id: "cursor",
    label: "Cursor",
    skillRel: [".cursor", "skills"],
    parentRel: [".cursor"],
    meshTarget: true,
  },
  {
    id: "gemini-config",
    label: "Gemini",
    engine: "gemini",
    skillRel: [".gemini", "config", "skills"],
    parentRel: [".gemini"],
    meshTarget: true,
  },
  {
    id: "dsh",
    label: "DSH",
    engine: "dsh",
    skillRel: [".dsh", "skills"],
    parentRel: [".dsh"],
    meshTarget: true,
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    engine: "workbuddy",
    skillRel: [".workbuddy", "skills"],
    parentRel: [".workbuddy"],
    meshTarget: true,
  },
  {
    id: "zcode",
    label: "ZCode",
    engine: "zcode",
    skillRel: [".zcode", "skills"],
    parentRel: [".zcode"],
    meshTarget: true,
  },
  {
    id: "windsurf",
    label: "Windsurf",
    skillRel: [".codeium", "windsurf", "skills"],
    parentRel: [".codeium", "windsurf"],
    meshTarget: true,
  },
  {
    id: "opencode",
    label: "OpenCode",
    engine: "opencode",
    skillRel: [".config", "opencode", "skills"],
    parentRel: [".config", "opencode"],
    meshTarget: true,
  },
  {
    id: "factory",
    label: "Factory Droid",
    engine: "factory-droid",
    skillRel: [".factory", "skills"],
    parentRel: [".factory"],
    meshTarget: true,
  },
  {
    id: "openclaw",
    label: "OpenClaw",
    engine: "openclaw",
    skillRel: [".openclaw", "skills"],
    parentRel: [".openclaw"],
    meshTarget: true,
  },
  {
    id: "moltbot",
    label: "Moltbot",
    engine: "openclaw",
    skillRel: [".moltbot", "skills"],
    parentRel: [".moltbot"],
    meshTarget: true,
  },
  {
    id: "hermes",
    label: "Hermes",
    engine: "hermes",
    skillRel: [".hermes", "skills"],
    parentRel: [".hermes"],
    meshTarget: true,
  },
  {
    id: "moonclaw",
    label: "MoonClaw",
    engine: "moonclaw",
    skillRel: [".moonsuite", "products", "moonclaw", "skills"],
    parentRel: [".moonsuite", "products", "moonclaw"],
    meshTarget: true,
  },
  {
    id: "accio",
    label: "Accio",
    engine: "accio",
    skillRel: [".accio", "skills"],
    parentRel: [".accio"],
    resolveSkillDir: (homedir) => resolveAccioPrimarySkillDir(homedir),
    meshTarget: true,
  },
  {
    id: "qoder",
    label: "Qoder",
    engine: "qoder",
    skillRel: [".qoder", "skills"],
    parentRel: [".qoder"],
    meshTarget: true,
  },
  {
    id: "copaw",
    label: "CoPaw",
    engine: "copaw",
    skillRel: [".copaw", "skills"],
    parentRel: [".copaw"],
    meshTarget: true,
  },
  {
    id: "trae",
    label: "TRAE",
    engine: "traecli",
    skillRel: [".trae", "skills"],
    parentRel: [".trae"],
    meshTarget: true,
  },
  {
    id: "kiro",
    label: "Kiro",
    engine: "kiro",
    skillRel: [".kiro", "skills"],
    parentRel: [".kiro"],
    meshTarget: true,
  },
  {
    id: "cline",
    label: "Cline",
    engine: "cline",
    skillRel: [".cline", "skills"],
    parentRel: [".cline"],
    meshTarget: true,
  },
  {
    id: "roo",
    label: "Roo Code",
    engine: "roo",
    skillRel: [".roo", "skills"],
    parentRel: [".roo"],
    meshTarget: true,
  },
  {
    id: "kilocode",
    label: "Kilo Code",
    engine: "kilo",
    skillRel: [".kilocode", "skills"],
    parentRel: [".kilocode"],
    meshTarget: true,
  },
  {
    id: "openhands",
    label: "OpenHands",
    engine: "openhands",
    skillRel: [".openhands", "skills"],
    parentRel: [".openhands"],
    meshTarget: true,
  },
  {
    id: "continue",
    label: "Continue",
    skillRel: [".continue", "skills"],
    parentRel: [".continue"],
    meshTarget: true,
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    engine: "github-copilot-cli",
    skillRel: [".copilot", "skills"],
    parentRel: [".copilot"],
    meshTarget: true,
  },
  {
    id: "junie",
    label: "Junie",
    engine: "junie",
    skillRel: [".junie", "skills"],
    parentRel: [".junie"],
    meshTarget: true,
  },
]);

export function resolveCatalogSkillDir(entry, homedir = os.homedir()) {
  if (typeof entry.resolveSkillDir === "function") return entry.resolveSkillDir(homedir);
  return path.join(homedir, ...entry.skillRel);
}

export function resolveCatalogParentDir(entry, homedir = os.homedir()) {
  if (typeof entry.resolveParentDir === "function") return entry.resolveParentDir(homedir);
  return path.join(homedir, ...entry.parentRel);
}

export function getMeshTargetMap(homedir = os.homedir()) {
  const map = new Map();
  for (const entry of TOOL_CATALOG) {
    if (entry.meshTarget) {
      map.set(entry.id, resolveCatalogSkillDir(entry, homedir));
    }
  }
  return map;
}
