import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { resolveAccioAccountDirs } from "../../agents/ecosystem-discovery.js";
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

function parseJsoncSafe(raw) {
  const clean = String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  return parseJsonSafe(clean);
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

function readAccioWorkspacesForAccount(accDir) {
  const workspaces = [];
  const wsFile = path.join(accDir, "workspaces", "session_1.json");
  if (existsSync(wsFile)) {
    const parsed = parseJsonSafe(readFileSync(wsFile, "utf8"));
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.workspaces)
        ? parsed.workspaces
        : parsed && typeof parsed === "object"
          ? Object.values(parsed)
          : [];
    for (const item of items) {
      const p = String(item?.path || item?.workspaceDir || item?.cwd || item?.rootPath || "").trim();
      if (p && existsSync(p) && !workspaces.includes(p)) {
        workspaces.push(p);
      }
    }
  }
  return workspaces;
}

export function scanAccioWorkspaces(homeDir) {
  const dirs = [];
  const seen = new Set();
  for (const acc of resolveAccioAccountDirs(homeDir)) {
    for (const p of readAccioWorkspacesForAccount(acc.dir)) {
      const key = process.platform === "win32" ? p.toLowerCase() : p;
      if (!seen.has(key)) {
        seen.add(key);
        dirs.push(p);
      }
    }
    const agentsDir = path.join(acc.dir, "agents");
    if (existsSync(agentsDir)) {
      try {
        for (const ag of readdirSync(agentsDir, { withFileTypes: true })) {
          if (!ag.isDirectory() || ag.name === "sqlite") continue;
          const sessDir = path.join(agentsDir, ag.name, "sessions");
          if (!existsSync(sessDir)) continue;
          for (const f of readdirSync(sessDir)) {
            if (!f.endsWith(".meta.jsonc") && !f.endsWith(".meta.json")) continue;
            const meta = parseJsoncSafe(readFileSync(path.join(sessDir, f), "utf8"));
            const ws = String(meta?.workspaceDir || meta?.cwd || "").trim();
            if (ws && existsSync(ws)) {
              const key = process.platform === "win32" ? ws.toLowerCase() : ws;
              if (!seen.has(key)) {
                seen.add(key);
                dirs.push(ws);
              }
            }
          }
        }
      } catch {}
    }
  }
  return dirs;
}

function normalizeAccioMessageRecord(rec, cwd) {
  if (!rec || typeof rec !== "object") return [];
  const items = [];
  const rawRole = String(rec.role || rec.message?.role || rec.type || "").toLowerCase();
  const ts = rec.ts || rec.createdAt || rec.created_at || rec.timestamp || "";
  const timeStr = ts ? new Date(toEpochMs(ts, Date.now())).toISOString() : "";

  const text = sanitizeSensitiveText(
    extractContentText(rec.content ?? rec.content_text ?? rec.message?.content ?? rec.text ?? "")
  ).trim();

  if (rawRole === "req" || rawRole === "user" || rawRole === "human") {
    if (text) items.push({ kind: "user", text, time: timeStr });
  } else if (rawRole === "tool" || rec.message_type === "tool" || rec.toolName) {
    items.push({
      kind: "tool",
      ...normalizeToolStep(
        {
          id: rec._id || rec.id || rec.toolCallId || "",
          name: rec.name || rec.toolName || "tool",
          arguments: rec.arguments || rec.input || {},
          output: sanitizeSensitiveText(text || extractContentText(rec.output || rec.result || "")),
          time: timeStr,
        },
        cwd
      ),
    });
  } else if (rawRole === "res" || rawRole === "assistant" || rawRole === "agent" || !rawRole) {
    if (rec.reasoning || rec.thinking) {
      items.push({ kind: "thinking", text: sanitizeSensitiveText(String(rec.reasoning || rec.thinking)), time: timeStr });
    }
    const calls = Array.isArray(rec.tool_calls || rec.toolCalls) ? rec.tool_calls || rec.toolCalls : [];
    for (const call of calls) {
      items.push({
        kind: "tool",
        ...normalizeToolStep(
          {
            id: call.id || "",
            name: call.function?.name || call.name || "tool",
            arguments: call.function?.arguments || call.arguments || call.input || {},
            output: "",
            time: timeStr,
          },
          cwd
        ),
      });
    }
    if (text) {
      items.push({ kind: "assistant", text, time: timeStr });
    }
  }
  return items;
}

function parseAccioJsonlTranscript(filePath, { cwd = "", withTimeline = false } = {}) {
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
        lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      } catch {
        return null;
      }
    } else {
      const win = readJsonLinesWindow(filePath, { headBytes: 16384, tailBytes: 32768 });
      lines = win.headLines === win.tailLines ? win.headLines : [...win.headLines, ...win.tailLines];
    }
    const rawItems = [];
    let title = "";
    let preview = "";
    let model = "";
    let mtimeMs = st?.mtimeMs || 0;

    for (const line of lines) {
      const trimmed = String(line || "").trim();
      if (!trimmed) continue;
      const rec = parseJsonSafe(trimmed);
      if (!rec) continue;
      if (rec.model && !model) model = String(rec.model);
      if (rec.currentModelCode && !model) model = String(rec.currentModelCode);
      const tsMs = toEpochMs(rec.ts || rec.createdAt || rec.timestamp, 0);
      if (tsMs > mtimeMs) mtimeMs = tsMs;

      const normalized = normalizeAccioMessageRecord(rec, cwd);
      for (const item of normalized) {
        if (item.kind === "user") {
          if (!title) title = item.text;
          preview = item.text.replace(/\s+/g, " ").slice(0, 140);
        } else if (item.kind === "assistant" && item.text) {
          preview = item.text.replace(/\s+/g, " ").slice(0, 140);
        }
        if (withTimeline) rawItems.push(item);
      }
    }

    return {
      title,
      preview,
      model,
      mtimeMs,
      size: st?.size || 0,
      timeline: withTimeline ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }) : [],
    };
  };
  return withSummaryCache(`accio:${filePath}:${cwd}`, st.mtimeMs || 0, withTimeline, parseCore);
}

function collectAccioAccountSessions(acc, { withTimeline = false } = {}) {
  const bySid = new Map();
  const sqlite = getSqliteSync();
  const defaultWorkspaces = readAccioWorkspacesForAccount(acc.dir);
  const defaultCwd = defaultWorkspaces[0] || "";

  const upsert = (sid, patch) => {
    const cleanSid = String(sid || "").trim();
    if (!cleanSid) return;
    const prev = bySid.get(cleanSid) || {
      sessionId: cleanSid,
      accountId: acc.accountId,
      title: "",
      preview: "",
      cwd: defaultCwd,
      agentId: "",
      model: "",
      mtimeMs: 0,
      sourcePath: "",
      sourceMtimeMs: 0,
      sourceSize: 0,
      transcriptPath: "",
      sqliteSessionKey: "",
      sqliteDbPath: "",
      timeline: [],
    };
    bySid.set(cleanSid, {
      ...prev,
      ...patch,
      title: patch.title || prev.title,
      preview: patch.preview || prev.preview,
      cwd: patch.cwd || prev.cwd,
      model: patch.model || prev.model,
      mtimeMs: Math.max(prev.mtimeMs || 0, patch.mtimeMs || 0),
      sourcePath: patch.sourcePath || prev.sourcePath,
      sourceMtimeMs: Math.max(prev.sourceMtimeMs || 0, patch.sourceMtimeMs || 0),
      sourceSize: patch.sourceSize || prev.sourceSize,
      transcriptPath: patch.transcriptPath || prev.transcriptPath,
      sqliteSessionKey: patch.sqliteSessionKey || prev.sqliteSessionKey,
      sqliteDbPath: patch.sqliteDbPath || prev.sqliteDbPath,
      timeline: patch.timeline?.length ? patch.timeline : prev.timeline,
    });
  };

  // 1. DM CID-*.json + CID-*.message_1.jsonl
  const dmDir = path.join(acc.dir, "conversations", "dm");
  if (existsSync(dmDir)) {
    try {
      for (const name of readdirSync(dmDir)) {
        if (name.endsWith(".json")) {
          const metaPath = path.join(dmDir, name);
          const meta = parseJsonSafe(readFileSync(metaPath, "utf8"));
          const sid = String(meta?.id || name.replace(/\.json$/i, "")).trim();
          const st = statSync(metaPath);
          const msgFile = path.join(dmDir, `${sid}.message_1.jsonl`);
          upsert(sid, {
            title: String(meta?.name || "").trim(),
            agentId: String(meta?.agentId || "").trim(),
            model: String(meta?.sessionModel || "").trim(),
            mtimeMs: toEpochMs(meta?.updatedAt || meta?.createdAt, st.mtimeMs),
            sourcePath: existsSync(msgFile) ? msgFile : metaPath,
            sourceMtimeMs: existsSync(msgFile) ? statSync(msgFile).mtimeMs : st.mtimeMs,
            sourceSize: existsSync(msgFile) ? statSync(msgFile).size : st.size,
            transcriptPath: existsSync(msgFile) ? msgFile : "",
          });
        } else if (name.endsWith(".message_1.jsonl")) {
          const full = path.join(dmDir, name);
          const sid = name.replace(/\.message_\d+\.jsonl$/i, "");
          const st = statSync(full);
          upsert(sid, {
            mtimeMs: st.mtimeMs,
            sourcePath: full,
            sourceMtimeMs: st.mtimeMs,
            sourceSize: st.size,
            transcriptPath: full,
          });
        }
      }
    } catch {}
  }

  // 2. conversations/conv-index.db
  const convDbPath = path.join(acc.dir, "conversations", "conv-index.db");
  if (existsSync(convDbPath) && sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(convDbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT conversation_id, chat_type, agent_id, title, created_at, updated_at, last_user_message_at, record_json FROM conversations WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?"
        )
        .all(MAX_SESSIONS_PER_ENGINE);
      for (const r of rows) {
        const sid = String(r.conversation_id || "").trim();
        if (!sid) continue;
        const rec = parseJsonSafe(r.record_json);
        const recModel = String(rec?.sessionModel || rec?.model || "").trim();
        const upd = toEpochMs(r.updated_at || r.last_user_message_at || r.created_at, 0);
        upsert(sid, {
          title: String(r.title || rec?.name || "").trim(),
          agentId: String(r.agent_id || "").trim(),
          model: recModel,
          mtimeMs: upd,
          sourcePath: bySid.get(sid)?.transcriptPath || convDbPath,
          sourceMtimeMs: upd,
        });
      }
    } catch {
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  // 3. agents/*/sessions/*.messages.jsonl + .meta.jsonc
  const agentsDir = path.join(acc.dir, "agents");
  if (existsSync(agentsDir)) {
    try {
      for (const ag of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!ag.isDirectory() || ag.name === "sqlite") continue;
        const sessDir = path.join(agentsDir, ag.name, "sessions");
        if (!existsSync(sessDir)) continue;
        for (const f of readdirSync(sessDir)) {
          if (!f.endsWith(".messages.jsonl")) continue;
          const full = path.join(sessDir, f);
          const baseStem = f.replace(/\.messages\.jsonl$/i, "");
          const metaPath = existsSync(path.join(sessDir, `${baseStem}.meta.jsonc`))
            ? path.join(sessDir, `${baseStem}.meta.jsonc`)
            : existsSync(path.join(sessDir, `${baseStem}.meta.json`))
              ? path.join(sessDir, `${baseStem}.meta.json`)
              : "";
          const meta = metaPath ? parseJsoncSafe(readFileSync(metaPath, "utf8")) : null;
          const sid = String(meta?.sessionId || baseStem).trim();
          const st = statSync(full);
          upsert(sid, {
            agentId: ag.name,
            cwd: String(meta?.workspaceDir || meta?.cwd || "").trim() || defaultCwd,
            model: String(meta?.currentModelCode || "").trim(),
            mtimeMs: toEpochMs(meta?.updatedAt, st.mtimeMs),
            sourcePath: full,
            sourceMtimeMs: st.mtimeMs,
            sourceSize: st.size,
            transcriptPath: full,
          });
        }
      }
    } catch {}
  }

  // 4. agents/sqlite/index.db
  const agDbPath = path.join(agentsDir, "sqlite", "index.db");
  if (existsSync(agDbPath) && sqlite?.DatabaseSync) {
    let db = null;
    try {
      db = new sqlite.DatabaseSync(agDbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT session_key, agent_id, title, created_at, updated_at, message_count FROM sessions ORDER BY updated_at DESC LIMIT ?"
        )
        .all(MAX_SESSIONS_PER_ENGINE);
      for (const r of rows) {
        const key = String(r.session_key || "").trim();
        if (!key) continue;
        // Prefer matching CID suffix if session_key encodes `<agentId>_<cid>` or bare key
        const cidMatch = key.match(/(CID-[A-Za-z0-9-]+)$/);
        const sid = cidMatch ? cidMatch[1] : key;
        const upd = toEpochMs(r.updated_at || r.created_at, 0);
        upsert(sid, {
          title: String(r.title || "").trim(),
          agentId: String(r.agent_id || "").trim(),
          mtimeMs: upd,
          sourcePath: bySid.get(sid)?.transcriptPath || agDbPath,
          sourceMtimeMs: upd,
          sqliteSessionKey: key,
          sqliteDbPath: agDbPath,
        });
      }
    } catch {
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  const out = [];
  for (const item of bySid.values()) {
    if (withTimeline && item.transcriptPath && existsSync(item.transcriptPath)) {
      const parsed = parseAccioJsonlTranscript(item.transcriptPath, { cwd: item.cwd, withTimeline: true });
      if (parsed) {
        if (!item.title && parsed.title) item.title = parsed.title;
        if (!item.preview && parsed.preview) item.preview = parsed.preview;
        if (!item.model && parsed.model) item.model = parsed.model;
        if (parsed.mtimeMs > item.mtimeMs) item.mtimeMs = parsed.mtimeMs;
        item.timeline = parsed.timeline;
      }
    } else if (item.transcriptPath && existsSync(item.transcriptPath)) {
      const parsed = parseAccioJsonlTranscript(item.transcriptPath, { cwd: item.cwd, withTimeline: false });
      if (parsed) {
        if (!item.title && parsed.title) item.title = parsed.title;
        if (!item.preview && parsed.preview) item.preview = parsed.preview;
        if (!item.model && parsed.model) item.model = parsed.model;
        if (parsed.mtimeMs > item.mtimeMs) item.mtimeMs = parsed.mtimeMs;
      }
    }
    if (withTimeline && item.timeline.length === 0 && item.sqliteDbPath && item.sqliteSessionKey && sqlite?.DatabaseSync) {
      let db = null;
      try {
        db = new sqlite.DatabaseSync(item.sqliteDbPath, { readOnly: true });
        const msgs = db
          .prepare(
            "SELECT id, role, message_type, content_text, created_at FROM messages WHERE session_key = ? ORDER BY created_at ASC LIMIT 400"
          )
          .all(item.sqliteSessionKey);
        const rawItems = [];
        for (const m of msgs) {
          for (const it of normalizeAccioMessageRecord(m, item.cwd)) {
            rawItems.push(it);
          }
        }
        item.timeline = foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd: item.cwd });
      } catch {
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }

    const title = summarizeTitle(
      item.title || item.preview || "",
      `Accio ${item.sessionId.slice(0, 12)}`
    );
    out.push(
      buildSessionSummary({
        engine: "accio",
        sessionId: item.sessionId,
        title,
        cwd: item.cwd,
        status: "ready",
        mtimeMs: item.mtimeMs || Date.now(),
        sourcePath: item.sourcePath,
        sourceMtimeMs: item.sourceMtimeMs || item.mtimeMs || Date.now(),
        sourceSize: item.sourceSize || 0,
        preview: item.preview || title,
        usage: item.model ? { model: item.model } : null,
        canReply: false,
        canStop: false,
        timeline: item.timeline,
        extra: {
          accountId: acc.accountId,
          ...(item.agentId ? { accioAgentId: item.agentId } : {}),
          ...(item.sqliteSessionKey ? { sqliteSessionKey: item.sqliteSessionKey } : {}),
          ...(item.sqliteDbPath ? { sqliteDbPath: item.sqliteDbPath } : {}),
          hostId: "accio",
          hostLabel: "Accio",
        },
      })
    );
  }
  return out;
}

export function scanAccioSessions(homeDir, targetFilter = "") {
  const accounts = resolveAccioAccountDirs(homeDir);
  if (accounts.length === 0) return [];
  const wantSid = String(targetFilter || "").replace(/^accio:/i, "").trim();
  const all = [];
  for (const acc of accounts) {
    for (const s of collectAccioAccountSessions(acc, { withTimeline: Boolean(wantSid) })) {
      if (wantSid && s.sessionId !== wantSid) continue;
      all.push(s);
    }
  }
  return all.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanAccioSessionIds(homeDir, maxItems = 60) {
  return scanAccioSessions(homeDir)
    .slice(0, maxItems)
    .map((s) => ({
      engine: "accio",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function loadAccioSessionDetail(homeDir, sid, existing = null) {
  const cleanSid = String(sid || "").replace(/^accio:/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  for (const acc of resolveAccioAccountDirs(homeDir)) {
    const items = collectAccioAccountSessions(acc, { withTimeline: true });
    const hit = items.find((s) => s.sessionId === cleanSid);
    if (hit) return hit;
  }
  return existing ? { ...existing } : null;
}
