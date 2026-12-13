import { foldTimelineItems } from "./sessions/io-cache.js";
import { scanAccioSessionIds, scanAccioSessions } from "./sessions/accio.js";
import { scanAntigravitySessionIds, scanAntigravitySessions } from "./sessions/antigravity.js";
import { scanClaudeSessionIds, scanClaudeSessions } from "./sessions/claude.js";
import { scanCodexSessionIds, scanCodexSessions } from "./sessions/codex.js";
import { scanDshSessionIds, scanDshSessions } from "./sessions/dsh.js";
import {
  scanClawShellAndDesktopSessions,
  scanCoPawSessions,
  scanMoonClawSessions,
  scanQoderSessions,
} from "./sessions/ecosystem.js";
import { scanFactorySessionIds, scanFactorySessions } from "./sessions/factory.js";
import { scanGeminiSessionIds, scanGeminiSessions } from "./sessions/gemini.js";
import { scanHermesSessionIds, scanHermesSessions } from "./sessions/hermes.js";
import { scanOpenClawSessionIds, scanOpenClawSessions } from "./sessions/openclaw.js";
import { scanOpenCodeSessionIds, scanOpenCodeSessions } from "./sessions/opencode.js";
import { scanPiSessionIds, scanPiSessions } from "./sessions/pi.js";
import { scanWorkBuddySessionIds, scanWorkBuddySessions } from "./sessions/workbuddy.js";
import { scanZCodeSessionIds, scanZCodeSessions } from "./sessions/zcode.js";
import { createSessionController } from "./sessions/controller.js";

export {
  foldTimelineItems,
  scanAccioSessions,
  scanAntigravitySessions,
  scanCodexSessions,
  scanClaudeSessions,
  scanCoPawSessions,
  scanDshSessions,
  scanFactorySessions,
  scanHermesSessions,
  scanMoonClawSessions,
  scanOpenClawSessions,
  scanOpenCodeSessions,
  scanPiSessions,
  scanQoderSessions,
  scanWorkBuddySessions,
  scanGeminiSessions,
  scanZCodeSessions,
  scanClawShellAndDesktopSessions,
  createSessionController,
};

const SESSION_ID_SCANNERS = {
  antigravity: scanAntigravitySessionIds,
  codex: scanCodexSessionIds,
  claude: scanClaudeSessionIds,
  dsh: scanDshSessionIds,
  opencode: scanOpenCodeSessionIds,
  pi: scanPiSessionIds,
  zcode: scanZCodeSessionIds,
  workbuddy: scanWorkBuddySessionIds,
  gemini: scanGeminiSessionIds,
  accio: scanAccioSessionIds,
  "factory-droid": scanFactorySessionIds,
  hermes: scanHermesSessionIds,
  openclaw: scanOpenClawSessionIds,
};

export function scanSessionIdsByEngine(engine, homeDir, { limit = 200 } = {}) {
  const cleanEngine = String(engine || "").trim().toLowerCase();
  const maxItems = Math.max(1, Math.min(Number(limit) || 200, 500));
  if (!cleanEngine || !homeDir) return [];
  const scanner = SESSION_ID_SCANNERS[cleanEngine];
  if (scanner) return scanner(homeDir, maxItems);
  if (cleanEngine === "moonclaw") {
    return scanMoonClawSessions(homeDir).slice(0, maxItems).map((s) => ({
      engine: "moonclaw",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
  }
  if (cleanEngine === "qoder") {
    return scanQoderSessions(homeDir).slice(0, maxItems).map((s) => ({
      engine: "qoder",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
  }
  if (cleanEngine === "copaw") {
    return scanCoPawSessions(homeDir).slice(0, maxItems).map((s) => ({
      engine: "copaw",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
  }
  return scanClawShellAndDesktopSessions(homeDir, cleanEngine)
    .slice(0, maxItems)
    .map((s) => ({
      engine: cleanEngine,
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}
