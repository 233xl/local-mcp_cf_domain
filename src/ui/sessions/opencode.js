import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  buildOpenCodeLocationEnv,
  discoverOpenCodeLocations,
} from "../../agents/embedded-runtimes.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  foldTimelineItems,
  normalizeToolStep,
  stripInjectedXml,
  summarizeTitle,
} from "./io-cache.js";

const PLATFORM = os.platform();
const require = createRequire(import.meta.url);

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

function parseJsonSafe(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseOpenCodeModelName(raw) {
  if (!raw) return "";
  if (typeof raw === "object") {
    return String(raw.modelID || raw.id || raw.model?.modelID || raw.model?.id || "").trim();
  }
  const s = String(raw).trim();
  if (!s) return "";
  if (s.startsWith("{")) {
    const obj = parseJsonSafe(s);
    if (obj && typeof obj === "object") {
      return String(obj.modelID || obj.id || obj.model?.modelID || obj.model?.id || "").trim();
    }
  }
  return s;
}

function normalizeOpenCodeDirectory(directory, projectWorktree = "", rawPath = "") {
  const candidates = [directory, projectWorktree, rawPath];
  for (const cand of candidates) {
    const clean = String(cand || "").trim();
    if (!clean) continue;
    if (PLATFORM === "win32" && (clean === "/" || clean === "global")) continue;
    if (clean === "global") continue;
    return clean;
  }
  return "";
}

function normalizeIsoTime(rawTs) {
  const n = Number(rawTs);
  if (!Number.isFinite(n) || n <= 0) return "";
  try {
    return new Date(n).toISOString();
  } catch {
    return "";
  }
}

function resolveLegacyStorageFromMeta(homeDir, sessionId, existingMeta, env) {
  const metaStorage = existingMeta?._openCodeMeta?.storageRoot;
  if (metaStorage && existsSync(metaStorage)) return metaStorage;

  const src = String(existingMeta?.sourcePath || "").trim();
  if (src && !src.toLowerCase().endsWith(".db")) {
    const sepMsg = `${path.sep}message${path.sep}`;
    const idx = src.indexOf(sepMsg);
    if (idx > 0) return src.slice(0, idx);
    const sepSes = `${path.sep}session${path.sep}`;
    const sIdx = src.indexOf(sepSes);
    if (sIdx > 0) return src.slice(0, sIdx);
  }

  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  for (const loc of locations) {
    if (!loc.storageDir) continue;
    if (existsSync(path.join(loc.storageDir, "message", sessionId))) {
      return loc.storageDir;
    }
  }
  return locations[0]?.storageDir || path.join(homeDir, ".local", "share", "opencode", "storage");
}

function findLocationForDbPath(homeDir, dbPath, env) {
  if (!dbPath) return null;
  const target = path.resolve(dbPath);
  const normTarget = PLATFORM === "win32" ? target.toLowerCase() : target;
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  return (
    locations.find((loc) => {
      if (!loc.dbPath) return false;
      const p = path.resolve(loc.dbPath);
      return (PLATFORM === "win32" ? p.toLowerCase() : p) === normTarget;
    }) || null
  );
}

function loadLegacyJsonSessionDetail(storageRoot, sessionId, existingMeta = null, { collabCtx = null } = {}) {
  const msgDir = path.join(storageRoot, "message", sessionId);
  const cwd = existingMeta?.cwd || "";
  const title = existingMeta?.title || `OpenCode ${sessionId.slice(0, 8)}`;
  const mtimeMs = existingMeta?.mtimeMs || 0;
  let preview = "";
  let model = parseOpenCodeModelName(existingMeta?.usage?.model || "");
  let contextTokens = Number(existingMeta?.usage?.contextTokens || 0);
  const rawItems = [];

  let parseWarnings = 0;
  if (existsSync(msgDir)) {
    try {
      const msgFiles = readdirSync(msgDir)
        .filter((x) => x.endsWith(".json"))
        .map((x) => {
          try {
            return JSON.parse(readFileSync(path.join(msgDir, x), "utf8"));
          } catch {
            parseWarnings += 1;
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => (Number(a.time?.created) || 0) - (Number(b.time?.created) || 0));
      for (const msg of msgFiles) {
        if (msg.modelID || msg.model?.modelID || msg.model?.id) {
          model = parseOpenCodeModelName(msg.modelID || msg.model);
        }
        const tokIn = Number(msg.tokens?.input || 0) + Number(msg.tokens?.cache?.read || 0);
        if (tokIn > 0) contextTokens = tokIn;
        const role = msg.role === "user" ? "user" : "assistant";
        const t = msg.time?.created ? normalizeIsoTime(msg.time.created) : "";
        const partDir = path.join(storageRoot, "part", String(msg.id || ""));
        if (!existsSync(partDir)) continue;
        let partNames = [];
        try {
          partNames = readdirSync(partDir).filter((x) => x.endsWith(".json"));
        } catch {
          parseWarnings += 1;
          continue;
        }
        const parts = partNames
          .map((x) => {
            try {
              return JSON.parse(readFileSync(path.join(partDir, x), "utf8"));
            } catch {
              parseWarnings += 1;
              return null;
            }
          })
          .filter(Boolean);
        for (const part of parts) {
          if (part.synthetic === true) continue;
          if (part.type === "text" && part.text) {
            const clean = stripInjectedXml(part.text);
            if (clean) {
              preview = clean.replace(/\s+/g, " ").slice(0, 140);
              rawItems.push({ kind: role, text: clean, time: t });
            }
          } else if (part.type === "reasoning" && part.text) {
            rawItems.push({ kind: "thinking", text: part.text, time: t });
          } else if (part.type === "tool" && part.tool) {
            rawItems.push({
              kind: "tool",
              ...normalizeToolStep(
                {
                  id: part.callID || part.id || "",
                  name: part.tool,
                  arguments: part.state?.input || {},
                  output: part.state?.output || part.state?.error || "",
                  isError: part.state?.status === "error",
                  time: t,
                },
                cwd
              ),
            });
          }
        }
      }
    } catch (err) {
      parseWarnings += 1;
      console.error(`[OpenCode] Failed reading ${msgDir}:`, err instanceof Error ? err.message : String(err));
    }
  }

  const usage =
    model || contextTokens > 0
      ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
      : existingMeta?.usage;
  return {
    ...(existingMeta || {}),
    id: `opencode:${sessionId}`,
    sessionId,
    engine: "opencode",
    title,
    cwd,
    ...(cwd ? { projectName: path.basename(cwd) } : {}),
    status: existingMeta?.status || "ready",
    updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : new Date().toISOString(),
    mtimeMs,
    sourcePath: msgDir,
    sourceMtimeMs: mtimeMs,
    preview: preview || existingMeta?.preview || "",
    ...(usage ? { usage } : {}),
    ...(parseWarnings > 0 ? { parseWarnings } : {}),
    canReply: false,
    canStop: false,
    timeline: foldTimelineItems(rawItems, {
      maxItems: 0,
      sessionStatus: "ready",
      cwd,
      collabCtx,
      currentSessionId: `opencode:${sessionId}`,
    }),
  };
}

function queryDbSessionRow(db, sessionId) {
  try {
    return db
      .prepare(
        `SELECT s.id, s.project_id, s.directory, s.path, s.title, s.model,
                s.time_created, s.time_updated, s.tokens_input, s.tokens_cache_read,
                p.worktree AS project_worktree
         FROM session s
         LEFT JOIN project p ON p.id = s.project_id
         WHERE s.id = ?
         LIMIT 1`
      )
      .get(sessionId);
  } catch {
    try {
      return db
        .prepare(
          `SELECT id, project_id, directory, path, title, model,
                  time_created, time_updated, tokens_input, tokens_cache_read
           FROM session
           WHERE id = ?
           LIMIT 1`
        )
        .get(sessionId);
    } catch {
      return null;
    }
  }
}

function loadSqliteSessionDetail(dbPath, location, sessionId, existingMeta = null, { collabCtx = null } = {}) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db = null;
  let parseWarnings = 0;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const sessionRow = queryDbSessionRow(db, sessionId);
    let msgRows = [];
    try {
      msgRows = db
        .prepare(
          `SELECT id, session_id, time_created, time_updated, data
           FROM message
           WHERE session_id = ?
           ORDER BY COALESCE(time_created, 0) ASC, id ASC`
        )
        .all(sessionId);
    } catch {
      msgRows = [];
    }

    if (!sessionRow && msgRows.length === 0) return null;

    let partRows = [];
    try {
      partRows = db
        .prepare(
          `SELECT id, message_id, session_id, time_created, time_updated, data
           FROM part
           WHERE session_id = ?
           ORDER BY COALESCE(time_created, 0) ASC, id ASC`
        )
        .all(sessionId);
    } catch {
      partRows = [];
    }

    const partsByMsgId = new Map();
    for (const pRow of partRows) {
      const mId = String(pRow.message_id || "");
      if (!mId) continue;
      let arr = partsByMsgId.get(mId);
      if (!arr) {
        arr = [];
        partsByMsgId.set(mId, arr);
      }
      arr.push(pRow);
    }

    const cwd =
      existingMeta?.cwd ||
      normalizeOpenCodeDirectory(sessionRow?.directory, sessionRow?.project_worktree, sessionRow?.path);
    const title = summarizeTitle(
      existingMeta?.title || sessionRow?.title || "",
      `OpenCode ${sessionId.slice(0, 8)}`
    );
    let mtimeMs =
      Number(sessionRow?.time_updated) ||
      Number(sessionRow?.time_created) ||
      Number(existingMeta?.mtimeMs) ||
      0;
    let model =
      parseOpenCodeModelName(sessionRow?.model) ||
      parseOpenCodeModelName(existingMeta?.usage?.model || "");
    let contextTokens =
      Number(sessionRow?.tokens_input || 0) + Number(sessionRow?.tokens_cache_read || 0) ||
      Number(existingMeta?.usage?.contextTokens || 0);
    let preview = "";
    const rawItems = [];

    for (const mRow of msgRows) {
      const msgUpdated = Number(mRow.time_updated) || Number(mRow.time_created) || 0;
      if (msgUpdated > mtimeMs) mtimeMs = msgUpdated;

      const msgData = parseJsonSafe(mRow.data);
      if (!msgData) {
        parseWarnings += 1;
        continue;
      }
      if (msgData.modelID || msgData.model?.modelID || msgData.model?.id) {
        const parsedModel = parseOpenCodeModelName(msgData.modelID || msgData.model);
        if (parsedModel) model = parsedModel;
      }
      const tokIn = Number(msgData.tokens?.input || 0) + Number(msgData.tokens?.cache?.read || 0);
      if (tokIn > 0) contextTokens = tokIn;

      const role = msgData.role === "user" ? "user" : "assistant";
      const t = normalizeIsoTime(msgData.time?.created || mRow.time_created || msgRowTimestampFallback(mRow));
      const parts = partsByMsgId.get(String(mRow.id || "")) || [];

      for (const pRow of parts) {
        const part = parseJsonSafe(pRow.data);
        if (!part) {
          parseWarnings += 1;
          continue;
        }
        if (part.synthetic === true) continue;
        if (part.type === "text" && part.text) {
          const clean = stripInjectedXml(part.text);
          if (clean) {
            preview = clean.replace(/\s+/g, " ").slice(0, 140);
            rawItems.push({ kind: role, text: clean, time: t });
          }
        } else if (part.type === "reasoning" && part.text) {
          rawItems.push({ kind: "thinking", text: part.text, time: t });
        } else if (part.type === "tool" && part.tool) {
          rawItems.push({
            kind: "tool",
            ...normalizeToolStep(
              {
                id: part.callID || part.id || pRow.id || "",
                name: part.tool,
                arguments: part.state?.input || {},
                output: part.state?.output || part.state?.error || "",
                isError: part.state?.status === "error",
                time: t,
              },
              cwd
            ),
          });
        }
      }
    }

    if (!mtimeMs) {
      try {
        mtimeMs = statSync(dbPath).mtimeMs;
      } catch {}
    }

    const hostId = existingMeta?.hostId || location?.hostId || "";
    const hostLabel = existingMeta?.hostLabel || location?.hostLabel || "";
    const usage =
      model || contextTokens > 0
        ? { ...(model ? { model } : {}), ...(contextTokens > 0 ? { contextTokens } : {}) }
        : existingMeta?.usage;

    return {
      ...(existingMeta || {}),
      id: `opencode:${sessionId}`,
      sessionId,
      engine: "opencode",
      title,
      cwd,
      ...(cwd ? { projectName: path.basename(cwd) } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      status: existingMeta?.status || "ready",
      updatedAt: mtimeMs ? new Date(mtimeMs).toISOString() : new Date().toISOString(),
      mtimeMs,
      sourcePath: dbPath,
      sourceMtimeMs: mtimeMs,
      sourceSize: msgRows.length,
      preview: preview || existingMeta?.preview || "",
      ...(usage ? { usage } : {}),
      ...(parseWarnings > 0 ? { parseWarnings } : {}),
      canReply: false,
      canStop: false,
      timeline: foldTimelineItems(rawItems, {
        maxItems: 0,
        sessionStatus: "ready",
        cwd,
        collabCtx,
        currentSessionId: `opencode:${sessionId}`,
      }),
    };
  } catch (err) {
    console.error(`[OpenCode] Failed reading sqlite ${dbPath}:`, err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function msgRowTimestampFallback(mRow) {
  return Number(mRow?.time_updated) || Number(mRow?.time_created) || 0;
}

export function loadOpenCodeSessionDetail(homeDir, sessionId, existingMeta = null, { collabCtx = null, env = process.env } = {}) {
  const sid = String(sessionId || "").trim();
  const metaDbPath =
    existingMeta?._openCodeMeta?.dbPath ||
    (String(existingMeta?.sourcePath || "").toLowerCase().endsWith(".db") ? existingMeta.sourcePath : "");

  if (metaDbPath && existsSync(metaDbPath)) {
    const loc = findLocationForDbPath(homeDir, metaDbPath, env);
    const loaded = loadSqliteSessionDetail(metaDbPath, loc, sid, existingMeta, { collabCtx });
    if (loaded) return loaded;
  }

  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  for (const loc of locations) {
    if (!loc.hasDb || !loc.dbPath) continue;
    const loaded = loadSqliteSessionDetail(loc.dbPath, loc, sid, existingMeta, { collabCtx });
    if (loaded) return loaded;
  }

  const storageRoot = resolveLegacyStorageFromMeta(homeDir, sid, existingMeta, env);
  return loadLegacyJsonSessionDetail(storageRoot, sid, existingMeta, { collabCtx });
}

function scanDbSessionsForLocation(loc, limit = MAX_SESSIONS_PER_ENGINE) {
  if (!loc?.hasDb || !loc.dbPath || !existsSync(loc.dbPath)) return [];
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return [];

  let db = null;
  try {
    let dbMtimeMs = 0;
    try {
      dbMtimeMs = statSync(loc.dbPath).mtimeMs;
    } catch {}
    db = new sqlite.DatabaseSync(loc.dbPath, { readOnly: true });
    let rows = [];
    try {
      rows = db
        .prepare(
          `SELECT s.id, s.project_id, s.directory, s.path, s.title, s.model,
                  s.time_created, s.time_updated, s.tokens_input, s.tokens_cache_read,
                  p.worktree AS project_worktree,
                  (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_count
           FROM session s
           LEFT JOIN project p ON p.id = s.project_id
           WHERE s.time_archived IS NULL OR s.time_archived = 0
           ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC
           LIMIT ?`
        )
        .all(limit);
    } catch {
      rows = db
        .prepare(
          `SELECT id, project_id, directory, path, title, model,
                  time_created, time_updated, tokens_input, tokens_cache_read
           FROM session
           WHERE time_archived IS NULL OR time_archived = 0
           ORDER BY COALESCE(time_updated, time_created, 0) DESC
           LIMIT ?`
        )
        .all(limit);
    }
    return rows
      .map((row) => {
        const sid = String(row.id || "").trim();
        if (!sid) return null;
        const mtimeMs = Number(row.time_updated) || Number(row.time_created) || dbMtimeMs || Date.now();
        const model = parseOpenCodeModelName(row.model);
        const contextTokens = Number(row.tokens_input || 0) + Number(row.tokens_cache_read || 0);
        return {
          sid,
          kind: "sqlite",
          dbPath: loc.dbPath,
          storageRoot: loc.storageDir,
          full: loc.dbPath,
          size: Number(row.msg_count || 0),
          title: summarizeTitle(row.title || "", `OpenCode ${sid.slice(0, 8)}`),
          cwd: normalizeOpenCodeDirectory(row.directory, row.project_worktree, row.path),
          mtimeMs,
          model,
          contextTokens,
          location: loc,
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function scanLegacyJsonSessionsForLocation(loc) {
  const storageRoot = loc?.storageDir || "";
  const sessionRoot = storageRoot ? path.join(storageRoot, "session") : "";
  if (!sessionRoot || !existsSync(sessionRoot)) return [];
  const items = [];
  try {
    for (const proj of readdirSync(sessionRoot)) {
      const pDir = path.join(sessionRoot, proj);
      let st;
      try {
        st = statSync(pDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      for (const f of readdirSync(pDir)) {
        if (!f.endsWith(".json")) continue;
        const full = path.join(pDir, f);
        try {
          const fst = statSync(full);
          const data = JSON.parse(readFileSync(full, "utf8"));
          const sid = String(data.id || f.replace(/\.json$/i, ""));
          items.push({
            sid,
            kind: "json",
            dbPath: "",
            storageRoot,
            full,
            size: fst.size,
            title: summarizeTitle(data.title || "", `OpenCode ${sid.slice(0, 8)}`),
            cwd: normalizeOpenCodeDirectory(data.directory),
            mtimeMs: Number(data.time?.updated) || fst.mtimeMs,
            model: parseOpenCodeModelName(data.model),
            contextTokens: 0,
            location: loc,
          });
        } catch {}
      }
    }
  } catch {}
  return items;
}

export function scanOpenCodeSessions(homeDir, detailTargetId = "", { collabCtx = null, env = process.env } = {}) {
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  const bySid = new Map();

  for (const loc of locations) {
    const found = [
      ...scanDbSessionsForLocation(loc, MAX_SESSIONS_PER_ENGINE),
      ...scanLegacyJsonSessionsForLocation(loc),
    ];
    for (const item of found) {
      const prev = bySid.get(item.sid);
      if (
        !prev ||
        item.mtimeMs > prev.mtimeMs ||
        (item.mtimeMs === prev.mtimeMs && !prev.location?.hostId && item.location?.hostId)
      ) {
        bySid.set(item.sid, item);
      }
    }
  }

  return Array.from(bySid.values())
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SESSIONS_PER_ENGINE)
    .map((item) => {
      const fullId = `opencode:${item.sid}`;
      const loc = item.location || {};
      const usage =
        item.model || item.contextTokens > 0
          ? { ...(item.model ? { model: item.model } : {}), ...(item.contextTokens > 0 ? { contextTokens: item.contextTokens } : {}) }
          : undefined;
      const base = buildSessionSummary({
        engine: "opencode",
        sessionId: item.sid,
        title: item.title,
        cwd: item.cwd,
        status: "ready",
        mtimeMs: item.mtimeMs,
        sourcePath: item.full,
        sourceMtimeMs: item.mtimeMs,
        sourceSize: item.size,
        ...(usage ? { usage } : {}),
        preview: "",
        canReply: false,
        canStop: false,
      });
      if (loc.hostId) base.hostId = loc.hostId;
      if (loc.hostLabel) base.hostLabel = loc.hostLabel;
      base._openCodeMeta = {
        kind: item.kind,
        dbPath: item.dbPath || "",
        storageRoot: item.storageRoot || "",
        dataDir: loc.opencodeDataDir || "",
        configDir: loc.opencodeConfigDir || "",
        hostId: loc.hostId || "",
        hostLabel: loc.hostLabel || "",
        bundledBin: loc.bundledBin || "",
      };
      if (detailTargetId === fullId) {
        return loadOpenCodeSessionDetail(homeDir, item.sid, base, { collabCtx, env });
      }
      return base;
    });
}

export function scanOpenCodeSessionIds(homeDir, maxItems, { env = process.env } = {}) {
  const limit = Math.max(1, Math.min(Number(maxItems) || 200, 500));
  const locations = discoverOpenCodeLocations({ home: homeDir, env });
  const bySid = new Map();

  for (const loc of locations) {
    const items = [
      ...scanDbSessionsForLocation(loc, limit),
      ...scanLegacyJsonSessionsForLocation(loc),
    ];
    for (const item of items) {
      const prev = bySid.get(item.sid);
      if (!prev || item.mtimeMs > prev.mtimeMs) {
        bySid.set(item.sid, item);
      }
    }
  }

  return Array.from(bySid.values())
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((item) => ({
      engine: "opencode",
      sessionId: item.sid,
      updatedAt: new Date(item.mtimeMs).toISOString(),
    }));
}

/**
 * Resolve provenance (cwd, binary, XDG env overrides, host metadata) for a specific OpenCode session ID.
 */
export function findOpenCodeSessionContext(homeDir, sessionId, { env = process.env, platform = PLATFORM } = {}) {
  const sid = String(sessionId || "").trim();
  if (!homeDir || !sid) return null;

  const locations = discoverOpenCodeLocations({ platform, home: homeDir, env });
  const sqlite = getSqliteSync();

  for (const loc of locations) {
    if (loc.hasDb && loc.dbPath && existsSync(loc.dbPath) && sqlite?.DatabaseSync) {
      let db = null;
      try {
        db = new sqlite.DatabaseSync(loc.dbPath, { readOnly: true });
        const row = queryDbSessionRow(db, sid);
        if (row) {
          return {
            found: true,
            sessionId: sid,
            cwd: normalizeOpenCodeDirectory(row.directory, row.project_worktree, row.path),
            kind: "sqlite",
            dbPath: loc.dbPath,
            storageDir: loc.storageDir,
            dataDir: loc.opencodeDataDir,
            configDir: loc.opencodeConfigDir,
            hostId: loc.hostId || "",
            hostLabel: loc.hostLabel || "",
            bin: loc.bundledBin || "",
            env: buildOpenCodeLocationEnv(loc, env),
            location: loc,
          };
        }
      } catch {
      } finally {
        if (db) {
          try {
            db.close();
          } catch {}
        }
      }
    }

    const legacyItems = scanLegacyJsonSessionsForLocation(loc);
    const hit = legacyItems.find((x) => x.sid === sid);
    if (hit) {
      return {
        found: true,
        sessionId: sid,
        cwd: hit.cwd || "",
        kind: "json",
        dbPath: "",
        storageDir: loc.storageDir,
        dataDir: loc.opencodeDataDir,
        configDir: loc.opencodeConfigDir,
        hostId: loc.hostId || "",
        hostLabel: loc.hostLabel || "",
        bin: loc.bundledBin || "",
        env: buildOpenCodeLocationEnv(loc, env),
        location: loc,
      };
    }
  }

  return null;
}
