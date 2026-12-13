import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractContentText,
  foldTimelineItems,
  getSqliteSync,
  normalizeToolStep,
  summarizeTitle,
} from "./io-cache.js";

function toEpochMs(val, fallback = 0) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 1e12 ? Math.round(val * 1000) : Math.round(val);
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return fallback;
}

function getHermesStateDbPaths(homeDir) {
  const paths = [];
  const rootDb = path.join(homeDir, ".hermes", "state.db");
  if (existsSync(rootDb)) paths.push({ dbPath: rootDb, profile: "default" });
  const profilesDir = path.join(homeDir, ".hermes", "profiles");
  if (existsSync(profilesDir)) {
    try {
      for (const ent of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const pDb = path.join(profilesDir, ent.name, "state.db");
        if (existsSync(pDb)) paths.push({ dbPath: pDb, profile: ent.name });
      }
    } catch {}
  }
  return paths;
}

function getTableColumns(db, tableName) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return new Set(cols.map((c) => String(c.name || "").toLowerCase()));
  } catch {
    return new Set();
  }
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || ""));
  } catch {
    return null;
  }
}

function loadMessagesForHermesSession(db, sessionId, cwd) {
  const msgCols = getTableColumns(db, "messages");
  if (msgCols.size === 0 || !msgCols.has("session_id")) return { timeline: [], preview: "" };
  const orderCol = msgCols.has("timestamp")
    ? "timestamp ASC, id ASC"
    : msgCols.has("created_at")
      ? "created_at ASC, id ASC"
      : msgCols.has("id")
        ? "id ASC"
        : "rowid ASC";
  let rows = [];
  try {
    rows = db
      .prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY ${orderCol} LIMIT 600`)
      .all(sessionId);
  } catch {
    return { timeline: [], preview: "" };
  }
  const rawItems = [];
  let preview = "";

  for (const r of rows) {
    const role = String(r.role || "").toLowerCase();
    const tsMs = toEpochMs(r.timestamp ?? r.created_at, 0);
    const timeStr = tsMs ? new Date(tsMs).toISOString() : "";
    const contentText = sanitizeSensitiveText(extractContentText(r.content ?? "")).trim();
    const reasoning = sanitizeSensitiveText(String(r.reasoning || "")).trim();

    if (role === "user") {
      if (contentText) {
        preview = contentText.replace(/\s+/g, " ").slice(0, 140);
        rawItems.push({ kind: "user", text: contentText, time: timeStr });
      }
    } else if (role === "tool") {
      rawItems.push({
        kind: "tool",
        ...normalizeToolStep(
          {
            id: r.tool_call_id || r.id || "",
            name: r.tool_name || "tool",
            arguments: {},
            output: contentText,
            time: timeStr,
          },
          cwd
        ),
      });
    } else if (role === "assistant") {
      if (reasoning) rawItems.push({ kind: "thinking", text: reasoning, time: timeStr });
      const calls = typeof r.tool_calls === "string" ? parseJsonSafe(r.tool_calls) : Array.isArray(r.tool_calls) ? r.tool_calls : [];
      if (Array.isArray(calls)) {
        for (const c of calls) {
          rawItems.push({
            kind: "tool",
            ...normalizeToolStep(
              {
                id: c.id || "",
                name: c.function?.name || c.name || "tool",
                arguments: c.function?.arguments || c.arguments || {},
                output: "",
                time: timeStr,
              },
              cwd
            ),
          });
        }
      }
      if (contentText) {
        preview = contentText.replace(/\s+/g, " ").slice(0, 140);
        rawItems.push({ kind: "assistant", text: contentText, time: timeStr });
      }
    }
  }

  return {
    preview,
    timeline: foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }),
  };
}

function queryHermesDb(entry, { wantSid = "", withTimeline = false } = {}) {
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync || !existsSync(entry.dbPath)) return [];
  let db = null;
  let dbStat = null;
  try {
    dbStat = statSync(entry.dbPath);
    db = new sqlite.DatabaseSync(entry.dbPath, { readOnly: true });
    const cols = getTableColumns(db, "sessions");
    if (cols.size === 0 || !cols.has("id")) return [];

    const orderCol = cols.has("started_at")
      ? "started_at DESC"
      : cols.has("updated_at")
        ? "updated_at DESC"
        : cols.has("created_at")
          ? "created_at DESC"
          : "rowid DESC";

    const rows = wantSid
      ? db.prepare("SELECT * FROM sessions WHERE id = ? LIMIT 1").all(wantSid)
      : db.prepare(`SELECT * FROM sessions ORDER BY ${orderCol} LIMIT ?`).all(MAX_SESSIONS_PER_ENGINE);

    const results = [];
    for (const r of rows) {
      const sid = String(r.id || "").trim();
      if (!sid) continue;
      const cwd = String(r.cwd || r.workspace || r.working_dir || "").trim();
      const updatedMs = toEpochMs(
        r.ended_at ?? r.updated_at ?? r.started_at ?? r.created_at,
        dbStat?.mtimeMs || Date.now()
      );
      const model = String(r.model || "").trim();
      const usage =
        model || r.input_tokens || r.output_tokens || r.cache_read_tokens
          ? {
              ...(model ? { model } : {}),
              inputTokens: Number(r.input_tokens || 0),
              outputTokens: Number(r.output_tokens || 0),
              cachedInputTokens: Number(r.cache_read_tokens || 0),
              reasoningOutputTokens: Number(r.reasoning_tokens || 0),
            }
          : null;

      let preview = "";
      let timeline = [];
      if (withTimeline) {
        const loaded = loadMessagesForHermesSession(db, sid, cwd);
        timeline = loaded.timeline;
        preview = loaded.preview;
      } else {
        try {
          const msgCols = getTableColumns(db, "messages");
          if (msgCols.has("session_id") && msgCols.has("content")) {
            const firstUser = db
              .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'user' LIMIT 1")
              .get(sid);
            if (firstUser?.content) {
              preview = sanitizeSensitiveText(extractContentText(firstUser.content)).replace(/\s+/g, " ").slice(0, 140);
            }
          }
        } catch {}
      }

      const title = summarizeTitle(
        r.title || preview || "",
        `Hermes ${sid.slice(0, 12)}`
      );
      results.push(
        buildSessionSummary({
          engine: "hermes",
          sessionId: sid,
          title,
          cwd,
          status: r.ended_at || r.end_reason ? "ready" : "ready",
          mtimeMs: updatedMs,
          sourcePath: entry.dbPath,
          sourceMtimeMs: Math.max(updatedMs, dbStat?.mtimeMs || 0),
          sourceSize: dbStat?.size || 0,
          preview: preview || title,
          usage,
          canReply: true,
          canStop: true,
          timeline,
          extra: {
            profile: entry.profile,
            ...(r.source ? { hermesSource: String(r.source) } : {}),
            ...(r.parent_session_id ? { parentSessionId: String(r.parent_session_id) } : {}),
          },
        })
      );
    }
    return results;
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

export function scanHermesSessions(homeDir, targetFilter = "") {
  const wantSid = String(targetFilter || "").replace(/^hermes(?:-agent|-acp)?:/i, "").trim();
  const dbs = getHermesStateDbPaths(homeDir);
  if (dbs.length === 0) return [];
  const all = [];
  for (const d of dbs) {
    all.push(...queryHermesDb(d, { wantSid, withTimeline: Boolean(wantSid) }));
  }
  return all.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanHermesSessionIds(homeDir, maxItems = 60) {
  return scanHermesSessions(homeDir)
    .slice(0, maxItems)
    .map((s) => ({
      engine: "hermes",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function loadHermesSessionDetail(homeDir, sid, existing = null) {
  const cleanSid = String(sid || "").replace(/^hermes(?:-agent|-acp)?:/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  for (const d of getHermesStateDbPaths(homeDir)) {
    const items = queryHermesDb(d, { wantSid: cleanSid, withTimeline: true });
    if (items.length > 0) return items[0];
  }
  return existing ? { ...existing } : null;
}
