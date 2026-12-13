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

export function getOpenClawStateDirs(homeDir, env = process.env) {
  const dirs = [];
  const pushIf = (dir, variant) => {
    if (dir && existsSync(dir) && !dirs.some((d) => d.dir.toLowerCase() === dir.toLowerCase())) {
      dirs.push({ dir, variant });
    }
  };
  if (env?.OPENCLAW_STATE_DIR?.trim()) {
    pushIf(path.resolve(env.OPENCLAW_STATE_DIR.trim()), "openclaw_env");
  }
  if (env?.OPENCLAW_HOME?.trim()) {
    pushIf(path.resolve(env.OPENCLAW_HOME.trim()), "openclaw_env");
  }
  pushIf(path.join(homeDir, ".openclaw"), "openclaw");
  pushIf(path.join(homeDir, ".moltbot"), "moltbot");
  pushIf(path.join(homeDir, ".clawdbot"), "clawdbot");
  return dirs;
}

export function parseOpenClawTranscriptFile(filePath, { withTimeline = false, cwdFallback = "" } = {}) {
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
    let sessionId = path.basename(filePath, ".jsonl");
    let cwd = cwdFallback;
    let title = "";
    let preview = "";
    let model = "";
    let mtimeMs = st.mtimeMs || 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const rawItems = [];

    for (const line of lines) {
      const trimmed = String(line || "").trim();
      if (!trimmed) continue;
      const rec = parseJsonSafe(trimmed);
      if (!rec) continue;
      const tsMs = toEpochMs(rec.timestamp || rec.ts || rec.createdAt, 0);
      if (tsMs > mtimeMs) mtimeMs = tsMs;

      if (rec.type === "session") {
        if (rec.id) sessionId = String(rec.id);
        if (rec.cwd && !cwd) cwd = String(rec.cwd);
        continue;
      }

      const msg = rec.message && typeof rec.message === "object" ? rec.message : rec;
      const role = String(msg.role || rec.role || rec.type || "").toLowerCase();
      if (msg.cwd && !cwd) cwd = String(msg.cwd);
      if (msg.model && !model) model = String(msg.model);
      if (msg.usage) {
        inputTokens += Number(msg.usage.inputTokens || msg.usage.input || 0);
        outputTokens += Number(msg.usage.outputTokens || msg.usage.output || 0);
      }
      const timeStr = tsMs ? new Date(tsMs).toISOString() : "";

      if (role === "user" || role === "human") {
        const txt = sanitizeSensitiveText(extractContentText(msg.content ?? msg.text ?? "")).trim();
        if (txt) {
          if (!title) title = txt;
          preview = txt.replace(/\s+/g, " ").slice(0, 140);
          if (withTimeline) rawItems.push({ kind: "user", text: txt, time: timeStr });
        }
      } else if (role === "tool" || role === "toolresult") {
        if (withTimeline) {
          const outTxt = sanitizeSensitiveText(extractContentText(msg.content ?? msg.output ?? "")).trim();
          rawItems.push({
            kind: "tool",
            ...normalizeToolStep(
              { id: msg.toolCallId || msg.id || "", name: msg.toolName || msg.name || "tool", arguments: {}, output: outTxt, time: timeStr },
              cwd
            ),
          });
        }
      } else if (role === "assistant") {
        const content = msg.content;
        if (typeof content === "string") {
          const txt = sanitizeSensitiveText(content).trim();
          if (txt) {
            preview = txt.replace(/\s+/g, " ").slice(0, 140);
            if (withTimeline) rawItems.push({ kind: "assistant", text: txt, time: timeStr });
          }
        } else if (Array.isArray(content)) {
          for (const blk of content) {
            if (blk?.type === "thinking" && blk.thinking && withTimeline) {
              rawItems.push({ kind: "thinking", text: sanitizeSensitiveText(blk.thinking), time: timeStr });
            } else if ((blk?.type === "text" || blk?.type === "output_text") && blk.text) {
              const txt = sanitizeSensitiveText(blk.text);
              preview = txt.replace(/\s+/g, " ").slice(0, 140);
              if (withTimeline) rawItems.push({ kind: "assistant", text: txt, time: timeStr });
            } else if ((blk?.type === "toolCall" || blk?.type === "tool_use") && blk.name && withTimeline) {
              rawItems.push({
                kind: "tool",
                ...normalizeToolStep(
                  { id: blk.id || "", name: blk.name, arguments: blk.arguments || blk.input || {}, output: "", time: timeStr },
                  cwd
                ),
              });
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
      usage:
        model || inputTokens || outputTokens
          ? { ...(model ? { model } : {}), inputTokens, outputTokens }
          : null,
      timeline: withTimeline ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }) : [],
    };
  };
  return withSummaryCache(`openclaw:${filePath}:${cwdFallback}`, st.mtimeMs || 0, withTimeline, parseCore);
}

/**
 * Shared OpenClaw-compatible session directory scanner used by OpenClaw (`openclaw`/`moltbot`/`clawdbot`)
 * and Claw desktop derivative shells (e.g., `autoclaw`, `qclaw`, `lobsterai`, `easyclaw`).
 */
export function scanOpenClawRootDir(
  rootDir,
  {
    engine = "openclaw",
    label = "OpenClaw",
    variant = "openclaw",
    hostId = "",
    hostLabel = "",
    targetSid = "",
    withTimeline = false,
  } = {}
) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const defaultWorkspace = existsSync(path.join(rootDir, "workspace")) ? path.join(rootDir, "workspace") : "";
  const bySid = new Map();

  const upsert = (sid, patch) => {
    const clean = String(sid || "").trim();
    if (!clean) return;
    const prev = bySid.get(clean) || { sessionId: clean, mtimeMs: 0 };
    bySid.set(clean, {
      ...prev,
      ...patch,
      title: patch.title || prev.title || "",
      preview: patch.preview || prev.preview || "",
      cwd: patch.cwd || prev.cwd || defaultWorkspace,
      mtimeMs: Math.max(prev.mtimeMs || 0, patch.mtimeMs || 0),
    });
  };

  // Check both `<rootDir>/agents/<agentId>/sessions` and direct `<rootDir>/sessions`
  const sessionDirs = [];
  const agentsDir = path.join(rootDir, "agents");
  if (existsSync(agentsDir)) {
    try {
      for (const ag of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!ag.isDirectory()) continue;
        const sDir = path.join(agentsDir, ag.name, "sessions");
        if (existsSync(sDir)) sessionDirs.push({ agentId: ag.name, dir: sDir });
      }
    } catch {}
  }
  const directSessionsDir = path.join(rootDir, "sessions");
  if (existsSync(directSessionsDir)) {
    sessionDirs.push({ agentId: "main", dir: directSessionsDir });
  }

  for (const { agentId, dir: sessDir } of sessionDirs) {
    const indexFile = path.join(sessDir, "sessions.json");
    if (existsSync(indexFile)) {
      const storeMap = parseJsonSafe(readFileSync(indexFile, "utf8"));
      const entries =
        storeMap && typeof storeMap === "object"
          ? Array.isArray(storeMap)
            ? storeMap.map((v, i) => [String(v?.key || v?.sessionKey || i), v])
            : Object.entries(storeMap)
          : [];
      for (const [sessKey, rec] of entries) {
        if (!rec || typeof rec !== "object") continue;
        const sid = String(rec.sessionId || sessKey || "").trim();
        if (!sid) continue;
        const rawFile = String(rec.sessionFile || "").trim();
        let resolvedFile = "";
        if (rawFile) {
          resolvedFile = path.isAbsolute(rawFile) ? rawFile : path.join(sessDir, rawFile);
          if (!existsSync(resolvedFile)) {
            resolvedFile = path.join(sessDir, path.basename(rawFile));
          }
        }
        if (!resolvedFile || !existsSync(resolvedFile)) {
          const fallbackJsonl = path.join(sessDir, `${sid}.jsonl`);
          if (existsSync(fallbackJsonl)) resolvedFile = fallbackJsonl;
        }
        const labelCandidate = rec.label || rec.title || rec.origin?.label || "";
        upsert(sid, {
          sessionKey: sessKey.includes(":") ? sessKey : `agent:${agentId}:${sid}`,
          agentId,
          title: String(labelCandidate || "").trim(),
          cwd: String(rec.cwd || rec.workspaceDir || defaultWorkspace || "").trim(),
          model: String(rec.model || "").trim(),
          mtimeMs: toEpochMs(rec.updatedAt || rec.createdAt, 0),
          transcriptPath: resolvedFile && existsSync(resolvedFile) ? resolvedFile : "",
          sourcePath: resolvedFile && existsSync(resolvedFile) ? resolvedFile : indexFile,
          inputTokens: Number(rec.inputTokens || 0),
          outputTokens: Number(rec.outputTokens || 0),
          totalTokens: Number(rec.totalTokens || 0),
          chatType: String(rec.chatType || "").trim(),
        });
      }
    }

    try {
      for (const f of readdirSync(sessDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = path.join(sessDir, f);
        const sid = f.replace(/\.jsonl$/i, "");
        const st = statSync(full);
        upsert(sid, {
          agentId,
          sessionKey: bySid.get(sid)?.sessionKey || `agent:${agentId}:${sid}`,
          mtimeMs: st.mtimeMs,
          transcriptPath: full,
          sourcePath: full,
          sourceSize: st.size,
        });
      }
    } catch {}
  }

  // Also check SQLite stores inside `<rootDir>` if present
  const sqlite = getSqliteSync();
  if (sqlite?.DatabaseSync) {
    for (const relDb of ["state.db", "sessions.db", path.join("data", "sessions.sqlite")]) {
      const dbPath = path.join(rootDir, relDb);
      if (!existsSync(dbPath)) continue;
      let db = null;
      try {
        const dbSt = statSync(dbPath);
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
        if (!tbl) continue;
        const rows = db.prepare("SELECT * FROM sessions LIMIT 100").all();
        for (const r of rows) {
          const sid = String(r.id || r.session_id || r.session_key || "").trim();
          if (!sid) continue;
          upsert(sid, {
            title: String(r.title || r.label || "").trim(),
            cwd: String(r.cwd || r.workspace || defaultWorkspace || "").trim(),
            mtimeMs: toEpochMs(r.updated_at ?? r.created_at, dbSt.mtimeMs),
            sourcePath: dbPath,
            sourceSize: dbSt.size,
          });
        }
      } catch {
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }
  }

  const out = [];
  for (const item of bySid.values()) {
    if (targetSid && item.sessionId !== targetSid && item.sessionKey !== targetSid) continue;
    let parsed = null;
    if (item.transcriptPath && existsSync(item.transcriptPath)) {
      parsed = parseOpenClawTranscriptFile(item.transcriptPath, {
        withTimeline: Boolean(withTimeline || targetSid),
        cwdFallback: item.cwd,
      });
    }
    const title = summarizeTitle(
      item.title || parsed?.title || parsed?.preview || "",
      `${label} ${item.sessionId.slice(0, 12)}`
    );
    const usage =
      parsed?.usage ||
      (item.model || item.inputTokens || item.outputTokens || item.totalTokens
        ? {
            ...(item.model ? { model: item.model } : {}),
            ...(item.inputTokens ? { inputTokens: item.inputTokens } : {}),
            ...(item.outputTokens ? { outputTokens: item.outputTokens } : {}),
            ...(item.totalTokens ? { totalTokens: item.totalTokens } : {}),
          }
        : null);

    out.push(
      buildSessionSummary({
        engine,
        sessionId: item.sessionId,
        title,
        cwd: parsed?.cwd || item.cwd || defaultWorkspace,
        status: "ready",
        mtimeMs: Math.max(item.mtimeMs || 0, parsed?.mtimeMs || 0) || Date.now(),
        sourcePath: item.transcriptPath || item.sourcePath || rootDir,
        sourceMtimeMs: Math.max(item.mtimeMs || 0, parsed?.mtimeMs || 0) || Date.now(),
        sourceSize: parsed?.size || item.sourceSize || 0,
        preview: parsed?.preview || title,
        usage,
        canReply: true,
        canStop: true,
        timeline: parsed?.timeline || [],
        extra: {
          variant,
          ...(item.sessionKey ? { sessionKey: item.sessionKey } : {}),
          ...(item.agentId ? { clawAgentId: item.agentId } : {}),
          ...(item.chatType ? { chatType: item.chatType } : {}),
          ...(hostId ? { hostId } : {}),
          ...(hostLabel ? { hostLabel } : {}),
        },
      })
    );
  }
  return out.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
}

export function scanOpenClawSessions(homeDir, targetFilter = "", { env = process.env } = {}) {
  const wantSid = String(targetFilter || "").replace(/^(?:openclaw|moltbot|clawdbot):/i, "").trim();
  const dirs = getOpenClawStateDirs(homeDir, env);
  if (dirs.length === 0) return [];
  const all = [];
  for (const d of dirs) {
    all.push(
      ...scanOpenClawRootDir(d.dir, {
        engine: "openclaw",
        label: "OpenClaw",
        variant: d.variant,
        targetSid: wantSid,
        withTimeline: Boolean(wantSid),
      })
    );
  }
  return all.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanOpenClawSessionIds(homeDir, maxItems = 60, { env = process.env } = {}) {
  return scanOpenClawSessions(homeDir, "", { env })
    .slice(0, maxItems)
    .map((s) => ({
      engine: "openclaw",
      sessionId: s.sessionId,
      updatedAt: new Date(s.mtimeMs || Date.now()).toISOString(),
    }));
}

export function loadOpenClawSessionDetail(homeDir, sid, existing = null, { env = process.env } = {}) {
  const cleanSid = String(sid || "").replace(/^(?:openclaw|moltbot|clawdbot):/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  if (existing?.sourcePath && /\.jsonl$/i.test(existing.sourcePath) && existsSync(existing.sourcePath)) {
    const parsed = parseOpenClawTranscriptFile(existing.sourcePath, {
      withTimeline: true,
      cwdFallback: existing.cwd || "",
    });
    if (parsed) {
      return buildSessionSummary({
        ...existing,
        engine: existing.engine || "openclaw",
        sessionId: cleanSid,
        title: summarizeTitle(existing.title || parsed.title || parsed.preview || "", `OpenClaw ${cleanSid.slice(0, 12)}`),
        cwd: parsed.cwd || existing.cwd || "",
        mtimeMs: Math.max(existing.mtimeMs || 0, parsed.mtimeMs || 0),
        sourceMtimeMs: Math.max(existing.sourceMtimeMs || 0, parsed.mtimeMs || 0),
        sourceSize: parsed.size || existing.sourceSize || 0,
        preview: parsed.preview || existing.preview || "",
        usage: parsed.usage || existing.usage || null,
        timeline: parsed.timeline,
      });
    }
  }
  const hits = scanOpenClawSessions(homeDir, cleanSid, { env });
  if (hits.length > 0) return hits[0];
  return existing ? { ...existing } : null;
}
