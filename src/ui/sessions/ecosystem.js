import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  AGENT_ECOSYSTEM_CATALOG,
  resolveEcosystemPlatformRoots,
  scanAgentEcosystem,
} from "../../agents/ecosystem-discovery.js";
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
import { parseOpenClawTranscriptFile, scanOpenClawRootDir } from "./openclaw.js";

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

// ============================================================================
// 1. MoonClaw (`~/.moonsuite/products/moonclaw` + `~/.moonclaw`)
// ============================================================================

function getMoonClawRoots(homeDir, env = process.env) {
  const dirs = [];
  const pushIf = (p) => {
    if (p && existsSync(p) && !dirs.includes(p)) dirs.push(p);
  };
  if (env?.MOONSUITE_HOME?.trim()) {
    pushIf(path.join(path.resolve(env.MOONSUITE_HOME.trim()), "products", "moonclaw"));
    pushIf(path.resolve(env.MOONSUITE_HOME.trim()));
  }
  if (env?.MOONS_HOME?.trim()) {
    pushIf(path.join(path.resolve(env.MOONS_HOME.trim()), "products", "moonclaw"));
  }
  pushIf(path.join(homeDir, ".moonsuite", "products", "moonclaw"));
  pushIf(path.join(homeDir, ".moonclaw"));
  return dirs;
}

function parseMoonClawJournal(journalPath, { cwdFallback = "", withTimeline = false } = {}) {
  let raw = "";
  let st = null;
  try {
    st = statSync(journalPath);
    raw = readFileSync(journalPath, "utf8");
  } catch {
    return null;
  }
  let cwd = cwdFallback;
  let title = "";
  let preview = "";
  let mtimeMs = st.mtimeMs || 0;
  const rawItems = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec = parseJsonSafe(trimmed);
    if (!rec) continue;
    const tsMs = toEpochMs(rec.timestamp || rec.ts || rec.createdAt, 0);
    if (tsMs > mtimeMs) mtimeMs = tsMs;
    if (rec.cwd && !cwd) cwd = String(rec.cwd);
    const timeStr = tsMs ? new Date(tsMs).toISOString() : "";

    const role = String(rec.role || rec.kind || rec.type || "").toLowerCase();
    const content = sanitizeSensitiveText(extractContentText(rec.content ?? rec.text ?? rec.message ?? "")).trim();
    if (role === "user" || role === "human" || role === "user_message") {
      if (content) {
        if (!title) title = content;
        preview = content.replace(/\s+/g, " ").slice(0, 140);
        if (withTimeline) rawItems.push({ kind: "user", text: content, time: timeStr });
      }
    } else if (role === "tool" || role === "tool_call" || rec.toolName) {
      if (withTimeline) {
        rawItems.push({
          kind: "tool",
          ...normalizeToolStep(
            { id: rec.id || "", name: rec.toolName || rec.name || "tool", arguments: rec.arguments || rec.input || {}, output: content, time: timeStr },
            cwd
          ),
        });
      }
    } else if (role === "assistant" || role === "assistant_message" || role === "response") {
      if (content) {
        preview = content.replace(/\s+/g, " ").slice(0, 140);
        if (withTimeline) rawItems.push({ kind: "assistant", text: content, time: timeStr });
      }
    }
  }

  return {
    cwd,
    title,
    preview,
    mtimeMs,
    size: st.size || 0,
    timeline: withTimeline ? foldTimelineItems(rawItems, { maxItems: 0, sessionStatus: "ready", cwd }) : [],
  };
}

export function scanMoonClawRootDir(
  rootDir,
  { engine = "moonclaw", label = "MoonClaw", targetSid = "", withTimeline = false } = {}
) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const results = [];

  // mooncode/sessions/<id>/session.json + journal.jsonl
  const sessionsBase = path.join(rootDir, "mooncode", "sessions");
  if (existsSync(sessionsBase)) {
    try {
      for (const ent of readdirSync(sessionsBase, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sid = ent.name;
        if (targetSid && sid !== targetSid) continue;
        const sessDir = path.join(sessionsBase, sid);
        const snapPath = path.join(sessDir, "session.json");
        const journalPath = path.join(sessDir, "journal.jsonl");
        const snap = existsSync(snapPath) ? parseJsonSafe(readFileSync(snapPath, "utf8")) : null;
        const parsed = existsSync(journalPath)
          ? parseMoonClawJournal(journalPath, {
              cwdFallback: String(snap?.cwd || snap?.workspaceDir || "").trim(),
              withTimeline,
            })
          : null;
        const st = existsSync(journalPath)
          ? statSync(journalPath)
          : existsSync(snapPath)
            ? statSync(snapPath)
            : null;
        const cwd = parsed?.cwd || String(snap?.cwd || snap?.workspaceDir || "").trim();
        const title = summarizeTitle(
          snap?.title || parsed?.title || parsed?.preview || "",
          `${label} ${sid.slice(0, 12)}`
        );
        const mtimeMs = Math.max(
          toEpochMs(snap?.updatedAt || snap?.createdAt, 0),
          parsed?.mtimeMs || 0,
          st?.mtimeMs || 0
        ) || Date.now();
        results.push(
          buildSessionSummary({
            engine,
            sessionId: sid,
            title,
            cwd,
            status: "ready",
            mtimeMs,
            sourcePath: existsSync(journalPath) ? journalPath : snapPath,
            sourceMtimeMs: mtimeMs,
            sourceSize: parsed?.size || st?.size || 0,
            preview: parsed?.preview || title,
            canReply: true,
            canStop: true,
            timeline: parsed?.timeline || [],
            extra: {
              source: "mooncode_journal",
            },
          })
        );
      }
    } catch {}
  }

  // jobs/<runId>/ directories (MoonClaw gateway jobs)
  const jobsBase = path.join(rootDir, "jobs");
  if (existsSync(jobsBase)) {
    try {
      for (const ent of readdirSync(jobsBase, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const runId = ent.name;
        if (targetSid && runId !== targetSid) continue;
        const jobDir = path.join(jobsBase, runId);
        const metaFile = path.join(jobDir, "job.json");
        const meta = existsSync(metaFile) ? parseJsonSafe(readFileSync(metaFile, "utf8")) : null;
        const st = statSync(existsSync(metaFile) ? metaFile : jobDir);
        const mtimeMs = toEpochMs(meta?.updatedAt || meta?.createdAt, st.mtimeMs);
        results.push(
          buildSessionSummary({
            engine,
            sessionId: runId,
            title: summarizeTitle(meta?.title || meta?.prompt || "", `${label} Job ${runId.slice(0, 10)}`),
            cwd: String(meta?.cwd || meta?.workspace || "").trim(),
            status: /running|working/i.test(String(meta?.status || "")) ? "running" : "ready",
            mtimeMs,
            sourcePath: existsSync(metaFile) ? metaFile : jobDir,
            sourceMtimeMs: mtimeMs,
            sourceSize: st.size || 0,
            preview: summarizeTitle(meta?.prompt || meta?.result || "", `${label} Job ${runId}`),
            canReply: true,
            canStop: false,
            extra: { source: "moonclaw_job" },
          })
        );
      }
    } catch {}
  }

  // Also absorb OpenClaw-formatted sessions inside moonclaw if present
  results.push(
    ...scanOpenClawRootDir(rootDir, {
      engine,
      label,
      variant: "moonclaw",
      targetSid,
      withTimeline,
    })
  );

  return results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function scanMoonClawSessions(homeDir, targetFilter = "", { env = process.env } = {}) {
  const wantSid = String(targetFilter || "").replace(/^(?:moonclaw|moonsuite|mooncode):/i, "").trim();
  const out = [];
  for (const root of getMoonClawRoots(homeDir, env)) {
    out.push(...scanMoonClawRootDir(root, { engine: "moonclaw", label: "MoonClaw", targetSid: wantSid, withTimeline: Boolean(wantSid) }));
  }
  return out.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function loadMoonClawSessionDetail(homeDir, sid, existing = null, { env = process.env } = {}) {
  const cleanSid = String(sid || "").replace(/^(?:moonclaw|moonsuite|mooncode):/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  if (existing?.sourcePath && /journal\.jsonl$/i.test(existing.sourcePath) && existsSync(existing.sourcePath)) {
    const parsed = parseMoonClawJournal(existing.sourcePath, { cwdFallback: existing.cwd || "", withTimeline: true });
    if (parsed) {
      return buildSessionSummary({
        ...existing,
        engine: existing.engine || "moonclaw",
        sessionId: cleanSid,
        cwd: parsed.cwd || existing.cwd || "",
        mtimeMs: Math.max(existing.mtimeMs || 0, parsed.mtimeMs || 0),
        sourceMtimeMs: Math.max(existing.sourceMtimeMs || 0, parsed.mtimeMs || 0),
        sourceSize: parsed.size || existing.sourceSize || 0,
        preview: parsed.preview || existing.preview || "",
        timeline: parsed.timeline,
      });
    }
  }
  const hits = scanMoonClawSessions(homeDir, cleanSid, { env });
  return hits[0] || (existing ? { ...existing } : null);
}

// ============================================================================
// 2. Qoder (`~/.qoder/projects/<projKey>/<sid>.jsonl`)
// ============================================================================

export function scanQoderSessions(homeDir, targetFilter = "") {
  const projRoot = path.join(homeDir, ".qoder", "projects");
  if (!existsSync(projRoot)) return [];
  const wantSid = String(targetFilter || "").replace(/^qoder(?:cli)?:/i, "").trim();
  const files = [];
  try {
    for (const proj of readdirSync(projRoot, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const pDir = path.join(projRoot, proj.name);
      for (const f of readdirSync(pDir)) {
        if (!f.endsWith(".jsonl")) continue;
        const sid = f.replace(/\.jsonl$/i, "");
        if (wantSid && sid !== wantSid) continue;
        const full = path.join(pDir, f);
        try {
          const st = statSync(full);
          files.push({ sid, full, st });
        } catch {}
      }
    }
  } catch {
    return [];
  }

  return files
    .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
    .slice(0, MAX_SESSIONS_PER_ENGINE)
    .map(({ sid, full, st }) => {
      const parsed = parseOpenClawTranscriptFile(full, { withTimeline: Boolean(wantSid) });
      const title = summarizeTitle(parsed?.title || parsed?.preview || "", `Qoder ${sid.slice(0, 12)}`);
      return buildSessionSummary({
        engine: "qoder",
        sessionId: parsed?.sessionId || sid,
        title,
        cwd: parsed?.cwd || "",
        status: "ready",
        mtimeMs: Math.max(st.mtimeMs, parsed?.mtimeMs || 0),
        sourcePath: full,
        sourceMtimeMs: st.mtimeMs,
        sourceSize: st.size,
        preview: parsed?.preview || title,
        usage: parsed?.usage || null,
        canReply: true,
        canStop: true,
        timeline: parsed?.timeline || [],
      });
    });
}

export function loadQoderSessionDetail(homeDir, sid, existing = null) {
  const cleanSid = String(sid || "").replace(/^qoder(?:cli)?:/i, "").trim();
  if (!cleanSid) return existing ? { ...existing } : null;
  if (existing?.sourcePath && existsSync(existing.sourcePath)) {
    const parsed = parseOpenClawTranscriptFile(existing.sourcePath, { withTimeline: true, cwdFallback: existing.cwd || "" });
    if (parsed) {
      return buildSessionSummary({
        ...existing,
        engine: "qoder",
        sessionId: cleanSid,
        cwd: parsed.cwd || existing.cwd || "",
        mtimeMs: Math.max(existing.mtimeMs || 0, parsed.mtimeMs || 0),
        sourceSize: parsed.size || existing.sourceSize || 0,
        preview: parsed.preview || existing.preview || "",
        usage: parsed.usage || existing.usage || null,
        timeline: parsed.timeline,
      });
    }
  }
  return scanQoderSessions(homeDir, cleanSid)[0] || (existing ? { ...existing } : null);
}

// ============================================================================
// 3. CoPaw (`~/.copaw/`)
// ============================================================================

export function scanCoPawSessions(homeDir, targetFilter = "") {
  const copawRoot = path.join(homeDir, ".copaw");
  if (!existsSync(copawRoot)) return [];
  const wantSid = String(targetFilter || "").replace(/^copaw:/i, "").trim();
  const results = [];

  for (const sub of ["sessions", "chats", "jobs"]) {
    const dir = path.join(copawRoot, sub);
    if (!existsSync(dir)) continue;
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isFile() && /\.(?:jsonl|json)$/i.test(ent.name)) {
          const full = path.join(dir, ent.name);
          const sid = ent.name.replace(/\.(?:jsonl|json)$/i, "");
          if (wantSid && sid !== wantSid) continue;
          const st = statSync(full);
          const parsed = ent.name.endsWith(".jsonl")
            ? parseOpenClawTranscriptFile(full, { withTimeline: Boolean(wantSid) })
            : null;
          const jsonObj = !parsed && ent.name.endsWith(".json") ? parseJsonSafe(readFileSync(full, "utf8")) : null;
          const title = summarizeTitle(
            parsed?.title || jsonObj?.title || jsonObj?.name || "",
            `CoPaw ${sid.slice(0, 12)}`
          );
          results.push(
            buildSessionSummary({
              engine: "copaw",
              sessionId: parsed?.sessionId || String(jsonObj?.sessionId || jsonObj?.id || sid),
              title,
              cwd: parsed?.cwd || String(jsonObj?.cwd || jsonObj?.workspace || "").trim(),
              status: "ready",
              mtimeMs: Math.max(st.mtimeMs, parsed?.mtimeMs || 0),
              sourcePath: full,
              sourceMtimeMs: st.mtimeMs,
              sourceSize: st.size,
              preview: parsed?.preview || title,
              usage: parsed?.usage || null,
              canReply: true,
              canStop: true,
              timeline: parsed?.timeline || [],
            })
          );
        }
      }
    } catch {}
  }

  return results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0)).slice(0, MAX_SESSIONS_PER_ENGINE);
}

// ============================================================================
// 4. Unified Claw Desktop Shells & Heuristic Ecosystem Scanner
// ============================================================================

export function scanClawShellAndDesktopSessions(homeDir, engineName, { env = process.env, targetSid = "", withTimeline = false } = {}) {
  const cleanEng = String(engineName || "").toLowerCase().trim();
  if (!cleanEng) return [];
  const eco = scanAgentEcosystem({ home: homeDir, env });
  const descriptor = eco.byEngine.get(cleanEng);
  const catalogEntry = AGENT_ECOSYSTEM_CATALOG.find((e) => e.engine === cleanEng);
  const label = descriptor?.label || catalogEntry?.label || cleanEng;

  const rootDirs = [];
  if (descriptor) {
    rootDirs.push(...(descriptor.dataDirs || []), ...(descriptor.roamingDataDirs || []));
  }
  const roots = resolveEcosystemPlatformRoots({ home: homeDir, env });
  if (catalogEntry) {
    for (const rel of catalogEntry.dotDirs || []) {
      const full = path.join(homeDir, rel);
      if (existsSync(full) && !rootDirs.includes(full)) rootDirs.push(full);
    }
    if (roots.appData) {
      for (const rel of catalogEntry.roamingDirs || []) {
        const full = path.join(roots.appData, rel);
        if (existsSync(full) && !rootDirs.includes(full)) rootDirs.push(full);
      }
    }
  }
  if (rootDirs.length === 0) return [];

  const collected = [];
  for (const dir of rootDirs) {
    const hasOpenClawLayout =
      existsSync(path.join(dir, "agents")) ||
      existsSync(path.join(dir, "state.db")) ||
      existsSync(path.join(dir, "sessions.db"));
    if (hasOpenClawLayout) {
      // 1. OpenClaw-compatible store inside the desktop/Claw shell
      collected.push(
        ...scanOpenClawRootDir(dir, {
          engine: cleanEng,
          label,
          variant: cleanEng,
          hostId: cleanEng,
          hostLabel: label,
          targetSid,
          withTimeline,
        })
      );
    }
    // 2. MoonClaw-compatible store
    if (existsSync(path.join(dir, "mooncode", "sessions"))) {
      collected.push(...scanMoonClawRootDir(dir, { engine: cleanEng, label, targetSid, withTimeline }));
    }
    // 3. Flat `sessions/*.jsonl` directory inside dotdir
    const flatSessions = path.join(dir, "sessions");
    if (existsSync(flatSessions)) {
      try {
        for (const f of readdirSync(flatSessions)) {
          if (!f.endsWith(".jsonl")) continue;
          const sid = f.replace(/\.jsonl$/i, "");
          if (targetSid && sid !== targetSid) continue;
          if (collected.some((s) => s.sessionId === sid)) continue;
          const full = path.join(flatSessions, f);
          const parsed = parseOpenClawTranscriptFile(full, { withTimeline });
          if (parsed) {
            collected.push(
              buildSessionSummary({
                engine: cleanEng,
                sessionId: parsed.sessionId || sid,
                title: summarizeTitle(parsed.title || parsed.preview || "", `${label} ${sid.slice(0, 12)}`),
                cwd: parsed.cwd || "",
                status: "ready",
                mtimeMs: parsed.mtimeMs,
                sourcePath: full,
                sourceMtimeMs: parsed.mtimeMs,
                sourceSize: parsed.size,
                preview: parsed.preview || parsed.title || label,
                usage: parsed.usage || null,
                canReply: true,
                canStop: false,
                timeline: parsed.timeline || [],
                extra: { hostId: cleanEng, hostLabel: label },
              })
            );
          }
        }
      } catch {}
    }
  }

  // Deduplicate by sessionId
  const seen = new Set();
  const deduped = [];
  for (const item of collected.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))) {
    if (!seen.has(item.sessionId)) {
      seen.add(item.sessionId);
      deduped.push(item);
    }
  }
  return deduped.slice(0, MAX_SESSIONS_PER_ENGINE);
}

export function loadEcosystemSessionDetail(homeDir, engine, sid, existing = null, { env = process.env } = {}) {
  const cleanEng = String(engine || "").toLowerCase().trim();
  const cleanSid = String(sid || "").trim();
  if (!cleanEng || !cleanSid) return existing ? { ...existing } : null;

  if (existing?.sourcePath && /\.jsonl$/i.test(existing.sourcePath) && existsSync(existing.sourcePath)) {
    const parsed = parseOpenClawTranscriptFile(existing.sourcePath, {
      withTimeline: true,
      cwdFallback: existing.cwd || "",
    });
    if (parsed) {
      return buildSessionSummary({
        ...existing,
        engine: cleanEng,
        sessionId: cleanSid,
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

  if (cleanEng === "moonclaw") return loadMoonClawSessionDetail(homeDir, cleanSid, existing, { env });
  if (cleanEng === "qoder") return loadQoderSessionDetail(homeDir, cleanSid, existing);
  if (cleanEng === "copaw") return scanCoPawSessions(homeDir, cleanSid)[0] || (existing ? { ...existing } : null);

  const hits = scanClawShellAndDesktopSessions(homeDir, cleanEng, { env, targetSid: cleanSid, withTimeline: true });
  return hits[0] || (existing ? { ...existing } : null);
}
