import { existsSync, watch } from "node:fs";
import path from "node:path";

import { SQLITE_FILE_RE, statSourceFingerprint } from "./sessions/controller-helpers.js";
import { DEFAULT_DETAIL_PAGE_LIMIT, readByteSlice } from "./sessions/io-cache.js";

const APPEND_TAIL_RE = /\.(?:jsonl|log|txt)$/i;

function hashStrFnv1a(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}:${s.length}`;
}

export function computeSessionDeltaSignature(session) {
  if (!session) return "";
  const timeline = Array.isArray(session.timeline) ? session.timeline : [];
  const tail = timeline.slice(-6);
  const tailSig = tail
    .map((it) => {
      if (!it) return "";
      const stepsSig = Array.isArray(it.steps)
        ? it.steps
            .map(
              (st) =>
                `${st.stepId || ""}:${st.stepKind || ""}:${st.status || ""}:${st.hasDetail ? 1 : 0}:${hashStrFnv1a(st.summary || st.target || "")}:${hashStrFnv1a(st.text || st.preview || "")}:${hashStrFnv1a(st.outputPreview || "")}`
            )
            .join(",")
        : "";
      const txt = String(it.text || "");
      const latestTxt = it.latestSummary?.text || "";
      return `${it.seq ?? ""}:${it.kind || ""}:${it.active ? 1 : 0}:${it.settled ? 1 : 0}:${it.hasFinalOutput ? 1 : 0}:${hashStrFnv1a(txt)}:${hashStrFnv1a(latestTxt)}:${stepsSig}`;
    })
    .join("|");
  const permId = session.pendingPermission?.requestId || "";
  const askSig = session.pendingQuestion
    ? `${session.pendingQuestion.stepId || ""}:${(session.pendingQuestion.questions || []).length}:${(session.pendingQuestion.questions?.[0]?.question || "").slice(0, 24)}`
    : "";
  return `${session.version || ""}|${session.status || ""}|${session.canStop ? 1 : 0}|${session.stopMode || ""}|${permId}|${askSig}|${session.queuedCount || 0}|${session.totalTurns || 0}|${session.oldestSeq || 0}-${session.newestSeq || 0}|${tailSig}`;
}

export function buildSessionDeltaEvent(session, reason = "delta") {
  const timeline = Array.isArray(session?.timeline) ? session.timeline : [];
  const tailItems = timeline.slice(-6);
  return {
    type: "session_delta",
    sessionId: session.id,
    version: session.version || "",
    status: session.status || "ready",
    canReply: Boolean(session.canReply),
    canStop: Boolean(session.canStop),
    ...(session.stopMode ? { stopMode: session.stopMode } : {}),
    ...(typeof session.remoteStopSupported === "boolean"
      ? { remoteStopSupported: session.remoteStopSupported }
      : {}),
    pendingPermission: session.pendingPermission || null,
    pendingQuestion: session.pendingQuestion || null,
    queuedCount: Number(session.queuedCount || 0),
    queuedItems: Array.isArray(session.queuedItems) ? session.queuedItems : [],
    totalTurns: Number(session.totalTurns || timeline.length),
    oldestSeq: Number(session.oldestSeq || (timeline[0]?.seq ?? 0)),
    newestSeq: Number(session.newestSeq || (timeline[timeline.length - 1]?.seq ?? 0)),
    hasOlder: Boolean(session.hasOlder),
    hasMore: Boolean(session.hasMore ?? session.hasOlder),
    olderCount: Number(session.olderCount || 0),
    ...(session.partialTail ? { partialTail: true } : {}),
    tailItems,
    reason,
    time: new Date().toISOString(),
  };
}

export function createSessionStreamManager({
  sessionCtl,
  pollIntervalMs = 250,
  idlePollIntervalMs = 900,
} = {}) {
  const watchers = new Map();
  const resToSession = new Map();
  let closed = false;

  function clearWatcherTimers(w) {
    if (w.pollTimer) {
      clearTimeout(w.pollTimer);
      w.pollTimer = null;
    }
    if (w.debounceTimer) {
      clearTimeout(w.debounceTimer);
      w.debounceTimer = null;
    }
  }

  function closeFsWatcher(w) {
    if (w.fsWatcher) {
      try {
        w.fsWatcher.close();
      } catch {}
      w.fsWatcher = null;
    }
    w.watchedPath = "";
  }

  function bindFsWatcher(w, sourcePath) {
    const cleanPath = String(sourcePath || "").trim();
    if (cleanPath === w.watchedPath && w.fsWatcher) return;
    closeFsWatcher(w);
    if (!cleanPath || closed) return;

    const isSqlite = SQLITE_FILE_RE.test(cleanPath);
    const parentDir = path.dirname(cleanPath);
    const baseName = path.basename(cleanPath);
    const sqliteNames = isSqlite ? new Set([baseName, `${baseName}-wal`, `${baseName}-shm`]) : null;
    const fp = statSourceFingerprint(cleanPath);
    const targetToWatch = isSqlite
      ? existsSync(parentDir)
        ? parentDir
        : existsSync(cleanPath)
        ? cleanPath
        : ""
      : fp.exists
      ? cleanPath
      : existsSync(parentDir)
      ? parentDir
      : "";
    if (!targetToWatch) return;

    try {
      const watcher = watch(targetToWatch, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        if (filename) {
          const fname = String(filename);
          if (sqliteNames) {
            if (!sqliteNames.has(fname)) return;
          } else if (!fp.isDirectory && targetToWatch !== cleanPath && fname !== baseName) {
            return;
          }
        }
        w.lastActivityAt = Date.now();
        scheduleImmediateCheck(w, { forceBypassCache: true, reason: "fs_watch" });
      });
      watcher.on("error", () => {});
      w.fsWatcher = watcher;
      w.watchedPath = cleanPath;
    } catch {
      // Ignore platforms/files where fs.watch is unavailable; adaptive stat+tail polling handles it.
    }
  }

  function deliverEventToSubscriber(sub, eventObj, cachedSsePayload = "") {
    if (!sub) return false;
    if (typeof sub.sendEvent === "function") {
      return sub.sendEvent(eventObj) !== false;
    }
    const payload = cachedSsePayload || `data: ${JSON.stringify(eventObj)}\n\n`;
    sub.write(payload);
    return true;
  }

  function writeDeltaToSubscribers(w, eventObj) {
    let cachedSsePayload = "";
    for (const sub of Array.from(w.subscribers)) {
      try {
        if (typeof sub?.sendEvent !== "function" && !cachedSsePayload) {
          cachedSsePayload = `data: ${JSON.stringify(eventObj)}\n\n`;
        }
        if (!deliverEventToSubscriber(sub, eventObj, cachedSsePayload)) {
          unsubscribe(sub);
        }
      } catch {
        unsubscribe(sub);
      }
    }
  }

  function scheduleNextPoll(w, isHot) {
    if (closed || w.subscribers.size === 0) return;
    if (w.pollTimer) clearTimeout(w.pollTimer);
    const delay = isHot ? pollIntervalMs : idlePollIntervalMs;
    w.pollTimer = setTimeout(() => {
      w.pollTimer = null;
      void evaluateWatcher(w, { forceBypassCache: false, reason: "tail_poll" });
    }, delay);
    w.pollTimer.unref?.();
  }

  function scheduleImmediateCheck(w, { forceBypassCache = false, reason = "event" } = {}) {
    if (closed || w.subscribers.size === 0) return;
    if (forceBypassCache) w.pendingForceBypass = true;
    w.pendingReason = reason;
    if (w.debounceTimer) return;
    w.debounceTimer = setTimeout(() => {
      w.debounceTimer = null;
      const force = Boolean(w.pendingForceBypass);
      const why = w.pendingReason || reason;
      w.pendingForceBypass = false;
      w.pendingReason = "";
      void evaluateWatcher(w, { forceBypassCache: force, reason: why });
    }, 20);
    w.debounceTimer.unref?.();
  }

  async function evaluateWatcher(w, { forceBypassCache = false, reason = "poll", targetRes = null } = {}) {
    if (closed || w.subscribers.size === 0) return;
    if (w.checking) {
      w.recheckQueued = w.recheckQueued || forceBypassCache;
      return;
    }
    w.checking = true;
    let isHot = false;
    try {
      const sourceInfo = sessionCtl.getSessionSourceInfo?.(w.sessionId) || null;
      const sourcePath = sourceInfo?.sourcePath || "";
      if (sourcePath) {
        bindFsWatcher(w, sourcePath);
      }

      let fileChanged = false;
      let isSqliteSource = false;
      let isDirSource = false;
      if (sourcePath) {
        const st = statSourceFingerprint(sourcePath);
        isSqliteSource = Boolean(st.isSqlite);
        isDirSource = Boolean(st.isDirectory);
        if (st.exists) {
          if (st.size !== w.lastSize || Math.abs(st.mtimeMs - w.lastMtimeMs) > 0.5) {
            if (!st.isSqlite && !st.isDirectory && APPEND_TAIL_RE.test(sourcePath)) {
              if (st.size < w.lastOffset) {
                w.lastOffset = 0;
              }
              if (st.size > w.lastOffset) {
                const slice = readByteSlice(sourcePath, w.lastOffset, st.size - w.lastOffset);
                if (slice.text) {
                  fileChanged = true;
                }
                w.lastOffset = slice.size || st.size;
              } else {
                fileChanged = true;
              }
            } else {
              fileChanged = true;
            }
            w.lastSize = st.size;
            w.lastMtimeMs = st.mtimeMs;
            w.lastActivityAt = Date.now();
          }
        }
      }

      const now = Date.now();
      const activeStatus = sourceInfo?.status === "running" || sourceInfo?.status === "waiting";
      isHot = Boolean(activeStatus || sourceInfo?.activeTaskId || now - w.lastActivityAt < 15_000);

      // Periodic lightweight detail recheck catches external desktop writes, newly materialized files,
      // and directory-backed/HTTP engines even when single-file stat does not change.
      const periodicIntervalMs =
        !sourcePath || isDirSource || activeStatus ? 2000 : isSqliteSource ? 3000 : 5000;
      const periodicDue = now - (w.lastDetailCheckAt || 0) >= periodicIntervalMs;

      const shouldQueryDetail = Boolean(
        fileChanged ||
          forceBypassCache ||
          !w.lastSentSig ||
          targetRes ||
          sourceInfo?.activeTaskId ||
          periodicDue
      );
      if (shouldQueryDetail) {
        w.lastDetailCheckAt = now;
        const bypass = Boolean(fileChanged || forceBypassCache || isDirSource);
        const detailRes = sessionCtl.getSessionDetail(w.sessionId, {
          limit: DEFAULT_DETAIL_PAGE_LIMIT,
          bypassTurnCache: bypass,
          version: bypass || targetRes ? "" : w.lastVersion,
        });
        const session = detailRes?.session;
        if (session) {
          isHot = Boolean(
            isHot || session.status === "running" || session.status === "waiting" || session.activeTaskId
          );
          const nextSig = computeSessionDeltaSignature(session);
          w.lastVersion = session.version || w.lastVersion;
          if (targetRes) {
            w.lastSentSig = nextSig;
            const ev = buildSessionDeltaEvent(session, reason);
            try {
              if (!deliverEventToSubscriber(targetRes, ev)) {
                unsubscribe(targetRes);
              }
            } catch {
              unsubscribe(targetRes);
            }
          } else if (nextSig !== w.lastSentSig) {
            w.lastSentSig = nextSig;
            const ev = buildSessionDeltaEvent(session, reason);
            writeDeltaToSubscribers(w, ev);
          }
        }
      }
    } catch (err) {
      // Keep watcher alive across transient parse/IO races while another process writes.
      if (err?.code && err.code !== "ENOENT") {
        console.warn(`[SessionStream] Watcher poll error for ${w.sessionId}:`, err.message || String(err));
      }
    } finally {
      w.checking = false;
      if (!closed && w.subscribers.size > 0) {
        if (w.recheckQueued) {
          const queuedForce = Boolean(w.recheckQueued);
          w.recheckQueued = false;
          scheduleImmediateCheck(w, { forceBypassCache: queuedForce, reason: "queued" });
        } else {
          scheduleNextPoll(w, isHot);
        }
      }
    }
  }

  function subscribe(res, rawSessionId, { sinceVersion = "" } = {}) {
    const cleanId = String(rawSessionId || "").trim();
    if (!cleanId || closed) return;
    unsubscribe(res);

    let w = watchers.get(cleanId);
    if (!w) {
      w = {
        sessionId: cleanId,
        subscribers: new Set(),
        fsWatcher: null,
        watchedPath: "",
        lastOffset: 0,
        lastSize: 0,
        lastMtimeMs: 0,
        lastVersion: "",
        lastSentSig: "",
        lastActivityAt: Date.now(),
        lastDetailCheckAt: 0,
        pollTimer: null,
        debounceTimer: null,
        checking: false,
        recheckQueued: false,
        pendingForceBypass: false,
        pendingReason: "",
      };
      watchers.set(cleanId, w);
    }

    const isFirstSub = w.subscribers.size === 0;
    w.subscribers.add(res);
    resToSession.set(res, cleanId);

    if (isFirstSub) {
      try {
        const sourceInfo = sessionCtl.getSessionSourceInfo?.(cleanId);
        if (sourceInfo?.sourcePath) {
          const st = statSourceFingerprint(sourceInfo.sourcePath);
          if (st.exists) {
            w.lastSize = st.size;
            w.lastMtimeMs = st.mtimeMs;
            w.lastOffset = st.size;
          }
          bindFsWatcher(w, sourceInfo.sourcePath);
        }
        const initialRes = sessionCtl.getSessionDetail(cleanId, { limit: DEFAULT_DETAIL_PAGE_LIMIT });
        w.lastDetailCheckAt = Date.now();
        if (initialRes?.session) {
          w.lastVersion = initialRes.session.version || "";
          w.lastSentSig = computeSessionDeltaSignature(initialRes.session);
          if (!sinceVersion || (w.lastVersion && sinceVersion !== w.lastVersion)) {
            const ev = buildSessionDeltaEvent(initialRes.session, "catchup");
            try {
              deliverEventToSubscriber(res, ev);
            } catch {}
          }
        }
      } catch (err) {
        console.warn(`[SessionStream] Initial subscribe setup failed for ${cleanId}:`, err instanceof Error ? err.message : String(err));
      }
      scheduleNextPoll(w, true);
    } else if (!sinceVersion || (w.lastVersion && sinceVersion !== w.lastVersion)) {
      void evaluateWatcher(w, { forceBypassCache: false, reason: "catchup", targetRes: res });
    }
  }

  function unsubscribe(res) {
    const cleanId = resToSession.get(res);
    if (!cleanId) return;
    resToSession.delete(res);
    const w = watchers.get(cleanId);
    if (!w) return;
    w.subscribers.delete(res);
    if (w.subscribers.size === 0) {
      clearWatcherTimers(w);
      closeFsWatcher(w);
      watchers.delete(cleanId);
    }
  }

  function refreshSession(rawSessionId, { reason = "immediate", forceBypassCache = true } = {}) {
    if (closed) return;
    const cleanId = String(rawSessionId || "").trim();
    if (!cleanId) return;
    const w = watchers.get(cleanId);
    if (!w || w.subscribers.size === 0) return;
    w.lastActivityAt = Date.now();
    if (w.debounceTimer) {
      clearTimeout(w.debounceTimer);
      w.debounceTimer = null;
    }
    w.pendingForceBypass = false;
    w.pendingReason = "";
    void evaluateWatcher(w, { forceBypassCache: Boolean(forceBypassCache), reason });
  }

  function notifyEvent(ev) {
    if (closed || watchers.size === 0 || !ev) return;
    const evSid = String(ev.sessionId || "").trim();
    const isTaskChunk = ev.type === "task_output_chunk" || ev.type === "acp_update";
    const isUrgent = Boolean(ev.immediate || ev.type === "session_dispatched" || ev.type === "session_stopped");
    if (evSid && watchers.has(evSid)) {
      if (isUrgent) {
        refreshSession(evSid, { reason: ev.type || "event", forceBypassCache: true });
        return;
      }
      const w = watchers.get(evSid);
      w.lastActivityAt = Date.now();
      scheduleImmediateCheck(w, { forceBypassCache: true, reason: ev.type || "event" });
      return;
    }
    if (!evSid || ev.type === "sessions_updated") {
      for (const w of watchers.values()) {
        if (isTaskChunk || ev.type === "sessions_updated") {
          scheduleImmediateCheck(w, { forceBypassCache: isTaskChunk, reason: ev.type || "event" });
        }
      }
    }
  }

  function getWatcherCount() {
    return watchers.size;
  }

  function close() {
    closed = true;
    for (const w of watchers.values()) {
      clearWatcherTimers(w);
      closeFsWatcher(w);
      w.subscribers.clear();
    }
    watchers.clear();
    resToSession.clear();
  }

  return {
    subscribe,
    unsubscribe,
    notifyEvent,
    refreshSession,
    getWatcherCount,
    close,
  };
}
