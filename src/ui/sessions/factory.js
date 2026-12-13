import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { sanitizeSensitiveText } from "../../agents/store.js";
import {
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractContentText,
  foldTimelineItems,
  getSqliteSync,
  normalizeToolStep,
  readJsonLinesWindow,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || "").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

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

function collectFactoryJsonlFiles(sessionsRoot, depth = 0, out = []) {
  if (!existsSync(sessionsRoot) || depth > 2) return out;
  let entries = [];
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(sessionsRoot, ent.name);
    if (ent.isDirectory()) {
      collectFactoryJsonlFiles(full, depth + 1, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const st = statSync(full);
        out.push({ full, name: ent.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

function parseFactoryJsonl(filePath, { withTimeline = false, cwdFallback = "" } = {}) {
  let st = null;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  const parseCore = () => {
    let lines = [];
    if (withTimeline) {
      try {
        lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim());
      } catch {
        return null;
      }
    } else {
      const win = readJsonLinesWindow(filePath, { headBytes: 16384, tailBytes: 32768 });
      lines = win.headLines === win.tailLines ? win.headLines : [...win.headLines, ...win.tailLines];
    }

    let sessionId = path.basename(filePath, ".jsonl");
    let cwd = cwdFallback;
    let title = "";
    let preview = "";
    let model = "";
    let mtimeMs = st.mtimeMs || 0;
    const rawItems = [];

    for (const line of lines) {
      const trimmed = String(line || "").trim();
      if (!trimmed) continue;
      const rec = parseJsonSafe(trimmed);
      if (!rec) continue;
      const tsMs = toEpochMs(rec.timestamp || rec.ts, 0);
      if (tsMs > mtimeMs) mtimeMs = tsMs;

      if (rec.type === "session_start") {
        if (rec.id) sessionId = String(rec.id);
        if (rec.cwd && !cwd) cwd = String(rec.cwd);
        const t = String(rec.sessionTitle || rec.title || "").trim();
        if (t && !/^New Session$/i.test(t)) title = t;
      } else if (rec.type === "message" && rec.message) {
        const msg = rec.message;
        const role = String(msg.role || "").toLowerCase();
        if (msg.modelId || msg.model) model = String(msg.modelId || msg.model);
        const timeStr = tsMs ? new Date(tsMs).toISOString() : "";

        if (role === "user") {
          const txt = sanitizeSensitiveText(extractContentText(msg.content)).trim();
          if (txt) {
            if (!title) title = txt;
            preview = txt.replace(/\s+/g, " ").slice(0, 140);
            if (withTimeline) rawItems.push({ kind: "user", text: txt, time: timeStr });
          }
        } else if (role === "assistant") {
          const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [];
          for (const blk of blocks) {
            if (blk?.type === "thinking" && blk.thinking && withTimeline) {
              rawItems.push({ kind: "thinking", text: sanitizeSensitiveText(blk.thinking), time: timeStr });
            } else if (blk?.type === "text" && blk.text) {
              const txt = sanitizeSensitiveText(blk.text);
              preview = txt.replace(/\s+/g, " ").slice(0, 140);
              if (withTimeline) rawItems.push({ kind: "assistant", text: txt, time: timeStr });
            } else if ((blk?.type === "tool_use" || blk?.type === "toolCall") && blk.name && withTimeline) {
              rawItems.push({
                kind: "tool",
                ...normalizeToolStep(
                  { id: blk.id || "", name: blk.name, arguments: blk.input || blk.arguments || {}, output: "", time: timeStr },
                  cwd
                ),
              });
            } else if (blk?.type === "tool_result" && withTimeline) {
              const outTxt = sanitizeSensitiveText(extractContentText(blk.content ?? blk.output ?? "")).trim();
              if (outTxt) {
                rawItems.push({
                  kind: "tool",
                  ...normalizeToolStep(
                    { id: blk.tool_use_id || blk.id || "", name: "tool_result", arguments: {}, output: outTxt, time: timeStr },
                    cwd
                  ),
                });
              }
            }
          }
        }
      }
    }

    return {
      sessionId,
      cwd,
      title,
      preview,
      model,
      mtimeMs,
      size: st.size || 0,
      sourcePath: filePath,
      timeline: withTimeline ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }) : [],
    };
  };
  return withSummaryCache(`factory:${filePath}:${cwdFallback}`, st.mtimeMs, withTimeline, parseCore);
}

export function scanFactoryWorkspaces(homeDir) {
  const dirs = [];
  const seen = new Set();
  const addCwd = (cwd) => {
    const clean = String(cwd || "").trim();
    if (!clean || !existsSync(clean)) return;
    const key = process.platform === "win32" ? clean.toLowerCase() : clean;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(clean);
    }
  };

  const dbPath = path.join(homeDir, ".factory", "cache", "session-index", "index.db");
  const sqlite = getSqliteSync();
  if (existsSync(dbPath) && sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare("SELECT DISTINCT cwd FROM sessions WHERE archived_at IS NULL AND cwd IS NOT NULL").all();
      for (const r of rows) addCwd(r.cwd);
    } catch {
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }
  return dirs;
}

export function scanFactorySessions(homeDir, targetFilter = "") {
  const facRoot = path.join(homeDir, ".factory");
  if (!existsSync(facRoot)) return [];
  const wantSid = String(targetFilter || "").replace(/^factory-droid:|^droid:|^factory:/i, "").trim();

  const jsonlFiles = collectFactoryJsonlFiles(path.join(facRoot, "sessions"));
  const fileBySid = new Map();
  for (const f of jsonlFiles) {
    const sid = f.name.replace(/\.jsonl$/i, "");
    fileBySid.set(sid, f);
  }

  const bySid = new Map();
  const dbPath = path.join(facRoot, "cache", "session-index", "index.db");
  const sqlite = getSqliteSync();
  if (existsSync(dbPath) && sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT session_id, project_key, cwd, title, archived_at, first_event_at, last_event_at, messages_count FROM sessions WHERE archived_at IS NULL ORDER BY last_event_at DESC LIMIT ?"
        )
        .all(MAX_SESSIONS_PER_ENGINE);
      for (const r of rows) {
        const sid = String(r.session_id || "").trim();
        if (!sid) continue;
        if (wantSid && sid !== wantSid) continue;
        const fileEntry = fileBySid.get(sid);
        const mtimeMs = Math.max(
          toEpochMs(r.last_event_at || r.first_event_at, 0),
          fileEntry?.mtimeMs || 0
        );
        const rawTitle = String(r.title || "").trim();
        bySid.set(sid, {
          sessionId: sid,
          cwd: String(r.cwd || "").trim(),
          title: /^New Session$/i.test(rawTitle) ? "" : rawTitle,
          mtimeMs,
          fileEntry,
          messagesCount: Number(r.messages_count || 0),
        });
      }
    } catch {
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  for (const f of jsonlFiles) {
    const sid = f.name.replace(/\.jsonl$/i, "");
    if (wantSid && sid !== wantSid) continue;
    if (!bySid.has(sid)) {
      bySid.set(sid, {
        sessionId: sid,
        cwd: "",
        title: "",
        mtimeMs: f.mtimeMs,
        fileEntry: f,
        messagesCount: 0,
      });
    }
  }

  const ordered = Array.from(bySid.values())
    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
    .slice(0, MAX_SESSIONS_PER_ENGINE);

  const out = [];
  for (const entry of ordered) {
    let parsed = null;
    if (entry.fileEntry && existsSync(entry.fileEntry.full)) {
      parsed = parseFactoryJsonl(entry.fileEntry.full, {
        withTimeline: Boolean(wantSid),
        cwdFallback: entry.cwd,
      });
    }
    const sid = parsed?.sessionId || entry.sessionId;
    const cwd = parsed?.cwd || entry.cwd || "";
    const title = summarizeTitle(
      entry.title || parsed?.title || parsed?.preview || "",
      cwd ? `${path.basename(cwd)} · ${sid.slice(0, 8)}` : `Factory ${sid.slice(0, 8)}`
    );
    out.push(
      buildSessionSummary({
        engine: "factory-droid",
        sessionId: sid,
        title,
        cwd,
        status: "ready",
        mtimeMs: Math.max(entry.mtimeMs || 0, parsed?.mtimeMs || 0) || Date.now(),
        sourcePath: entry.fileEntry?.full || dbPath,
        sourceMtimeMs: entry.fileEntry?.mtimeMs || entry.mtimeMs || Date.now(),
        sourceSize: parsed?.size || entry.fileEntry?.size || 0,
        preview: parsed?.preview || title,
        usage: parsed?.model ? { model: parsed.model } : null,
        canReply: true,
        canStop: true,
        timeline: parsed?.timeline || [],
        extra: {
          ...(entry.messagesCount ? { messagesCount: entry.messagesCount } : {}),
        },
      })
    );
  }
  return out;
}

export function scanFactorySessionIds(homeDir, maxItems = 60) {
  return scanFactorySessions(homeDir)
    .slice(0, maxItems)
    .map((s) => ({
      engine: "factory-droid",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function loadFactorySessionDetail(homeDir, sid, existing = null) {
  const cleanSid = String(sid || "").replace(/^factory-droid:|^droid:|^factory:/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  const knownFile =
    existing?.sourcePath && /\.jsonl$/i.test(existing.sourcePath) && existsSync(existing.sourcePath)
      ? existing.sourcePath
      : "";
  const filePath =
    knownFile ||
    collectFactoryJsonlFiles(path.join(homeDir, ".factory", "sessions")).find(
      (f) => f.name.replace(/\.jsonl$/i, "") === cleanSid
    )?.full ||
    "";
  if (filePath) {
    const parsed = parseFactoryJsonl(filePath, { withTimeline: true, cwdFallback: existing?.cwd || "" });
    if (parsed) {
      return buildSessionSummary({
        engine: "factory-droid",
        sessionId: parsed.sessionId || cleanSid,
        title: summarizeTitle(existing?.title || parsed.title || parsed.preview || "", `Factory ${cleanSid.slice(0, 8)}`),
        cwd: parsed.cwd || existing?.cwd || "",
        status: "ready",
        mtimeMs: parsed.mtimeMs || existing?.mtimeMs || Date.now(),
        sourcePath: filePath,
        sourceMtimeMs: parsed.mtimeMs || existing?.sourceMtimeMs || Date.now(),
        sourceSize: parsed.size || 0,
        preview: parsed.preview || existing?.preview || "",
        usage: parsed.model ? { model: parsed.model } : existing?.usage || null,
        canReply: true,
        canStop: true,
        timeline: parsed.timeline,
      });
    }
  }
  return existing ? { ...existing } : null;
}
