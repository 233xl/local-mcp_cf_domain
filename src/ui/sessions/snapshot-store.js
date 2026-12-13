import { scanAgentEcosystem } from "../../agents/ecosystem-discovery.js";
import { discoverAgentProjects } from "../../agents/projects.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import { buildSessionCollaborationContext } from "../collab-nodes.js";
import { annotateSessionsWithProjects } from "../session-index.js";
import { scanAccioSessions } from "./accio.js";
import { scanAntigravitySessions } from "./antigravity.js";
import { scanClaudeSessions } from "./claude.js";
import { scanCodexSessions } from "./codex.js";
import {
  attachReplyCapabilities,
  getTasksGroupedBySession,
  isFallbackSessionTitle,
  mergeCollabSummaries,
  resolveSessionStopCapability,
  resolveSessionTaskCalibration,
} from "./controller-helpers.js";
import { scanDshSessions } from "./dsh.js";
import {
  scanClawShellAndDesktopSessions,
  scanCoPawSessions,
  scanMoonClawSessions,
  scanQoderSessions,
} from "./ecosystem.js";
import { scanFactorySessions } from "./factory.js";
import { scanGeminiSessions } from "./gemini.js";
import { scanHermesSessions } from "./hermes.js";
import { ACTIVE_MTIME_WINDOW_MS, DAY_MS, MAX_SESSIONS_PER_ENGINE, summarizeTitle } from "./io-cache.js";
import { scanOpenClawSessions } from "./openclaw.js";
import { scanOpenCodeSessions } from "./opencode.js";
import { scanWorkBuddySessions } from "./workbuddy.js";
import { scanZCodeSessions } from "./zcode.js";

export function createSnapshotStore({
  config,
  agentHub,
  homeDir,
  uiDb,
  followUpQueues,
  discoveredCollabHints,
  events,
  scheduleTaskInspectReconcile,
  isClosed,
}) {
  let snapshotCache = null;
  let projectsCache = null;
  let bgSyncTimer = null;
  let bgSyncRunning = false;

  function invalidateSnapshot({ includeProjects = false } = {}) {
    snapshotCache = null;
    if (includeProjects) projectsCache = null;
  }

  function getCachedProjects(sessionsList, { force = false } = {}) {
    const roots = Array.isArray(config.state.allowedRoots) ? config.state.allowedRoots : [];
    const rootsSig = roots.join("|");
    const now = Date.now();
    if (!force && projectsCache && projectsCache.rootsSig === rootsSig && now - projectsCache.at < 15_000) {
      return projectsCache.projects;
    }
    const projects = discoverAgentProjects({
      homeDir,
      allowedRoots: roots,
      sessions: sessionsList,
      registryDir: agentHub.store?.baseDir || "",
    });
    projectsCache = { at: now, rootsSig, projects };
    return projects;
  }

  function isActiveTaskStatus(status) {
    return status === "running" || status === "waiting";
  }

  function hasSessionDiskBacking(s) {
    return Boolean(
      s &&
        (s.sourcePath ||
          s.rolloutPath ||
          s._dshMeta?.zstdFile ||
          s.transport === "acp" ||
          s.source === "codex_sqlite" ||
          s.source === "workbuddy_sqlite" ||
          Number(s.totalTurns || 0) > 0)
    );
  }

  function pruneEmptyVirtualShells(byKey) {
    const prunedIds = [];
    for (const [id, session] of byKey.entries()) {
      if (!hasSessionDiskBacking(session) && !isActiveTaskStatus(session?.status)) {
        byKey.delete(id);
        prunedIds.push(id);
      }
    }
    return prunedIds;
  }

  function applyTasksOverlay(byKey, probeMap) {
    const grouped = getTasksGroupedBySession(agentHub);
    const touched = [];
    const nowMs = Date.now();

    for (const [key, tasksForKey] of grouped.entries()) {
      const existing = byKey.get(key);
      const auth = resolveSessionTaskCalibration(
        agentHub,
        scheduleTaskInspectReconcile,
        tasksForKey,
        probeMap.get(tasksForKey[0]?.engine),
        existing,
        nowMs
      );
      if (!auth) continue;
      const { authTask, effStatus, canStop, stopMode, remoteStopSupported, pendingPermission, taskUpdatedMs } = auth;

      if (existing) {
        existing.activeTaskId = authTask.taskId;
        if (authTask.transport) existing.transport = authTask.transport;
        existing.status = effStatus;
        existing.pendingPermission = pendingPermission;
        if (effStatus !== "waiting") {
          existing.pendingQuestion = null;
        }
        existing.canStop = canStop;
        existing.stopMode = stopMode;
        existing.remoteStopSupported = remoteStopSupported;
        if (
          (effStatus === "running" || effStatus === "waiting" || (authTask.status === "completed" && taskUpdatedMs > (existing.mtimeMs || 0))) &&
          taskUpdatedMs > (existing.mtimeMs || 0)
        ) {
          existing.mtimeMs = taskUpdatedMs;
          existing.updatedAt = new Date(taskUpdatedMs).toISOString();
        }
        if (!existing.cwd && authTask.cwd) existing.cwd = authTask.cwd;
        if (
          authTask.title &&
          !authTask.title.startsWith("Task ") &&
          (!existing.title || isFallbackSessionTitle(existing.title))
        ) {
          existing.title = authTask.title;
        }
        touched.push(existing);
      } else if (isActiveTaskStatus(effStatus) || authTask.transport === "acp") {
        const ts = taskUpdatedMs || Date.now();
        const outPreview = sanitizeSensitiveText(authTask.result?.summary || authTask.statusMessage || "").slice(0, 140);
        const probeForEngine = probeMap.get(authTask.engine);
        const sid = authTask.sessionId || "";
        const item = {
          id: key,
          sessionId: sid || authTask.taskId,
          activeTaskId: authTask.taskId,
          engine: authTask.engine || "custom",
          title: summarizeTitle(
            authTask.title && !authTask.title.startsWith("Task ") ? authTask.title : authTask.prompt,
            `任务 ${authTask.taskId.slice(0, 8)}`
          ),
          cwd: authTask.cwd || "",
          status: effStatus,
          transport: authTask.transport || probeForEngine?.transport || "",
          acpSupported: Boolean(probeForEngine?.acpSupported || authTask.transport === "acp"),
          updatedAt: new Date(ts).toISOString(),
          mtimeMs: ts,
          preview: outPreview,
          pendingPermission,
          canReply: Boolean(
            sid &&
              (probeForEngine?.available || probeForEngine?.acpSupported || authTask.transport === "acp")
          ),
          canStop,
          stopMode,
          remoteStopSupported,
        };
        byKey.set(key, item);
        touched.push(item);
      }
    }

    for (const [id, session] of byKey.entries()) {
      const qCount = (followUpQueues.get(id) || []).length;
      session.queuedCount = qCount;
      if (!grouped.has(id)) {
        if (session.status === "running" || session.status === "waiting") {
          const ageMs = nowMs - (Number(session.sourceMtimeMs || session.mtimeMs || 0) || 0);
          const maxWin = session.engine === "workbuddy" ? 15 * 60_000 : session.status === "waiting" ? DAY_MS : ACTIVE_MTIME_WINDOW_MS;
          if (ageMs >= maxWin || session._logTerminalDone) {
            session.status = "ready";
            session.pendingPermission = null;
            session.pendingQuestion = null;
            touched.push(session);
          }
        }
        const stopCap = resolveSessionStopCapability({
          engine: session.engine,
          status: session.status,
          transport: session.transport || "",
          activeTask: null,
          probe: probeMap.get(session.engine),
          hasAlivePid: false,
          isLiveAcp: Boolean(session.transport === "acp" && agentHub.acpManager?.hasSession?.(session.sessionId)),
          queuedCount: qCount,
        });
        session.canStop = stopCap.canStop;
        session.stopMode = stopCap.stopMode;
        session.remoteStopSupported = stopCap.remoteStopSupported;
      } else if (qCount > 0 && !session.canStop) {
        session.canStop = true;
        if (!session.stopMode || session.stopMode === "unsupported") {
          session.stopMode = "queue_only";
        }
      }
    }
    return touched;
  }

  function applyCollabSummariesToList(sortedList, registered) {
    const tasks = agentHub.store.listTasks({ limit: 120 }).reverse();
    const collabCtx = buildSessionCollaborationContext({
      sessions: sortedList,
      tasks,
      registered,
    });
    for (const s of sortedList) {
      const hubCollab = collabCtx.collabSummaryBySession.get(s.id) || null;
      const hintCollab = discoveredCollabHints.get(s.id) || null;
      const mergedCollab = mergeCollabSummaries(hubCollab, hintCollab);
      if (mergedCollab) s.collabSummary = mergedCollab;
    }
    return collabCtx;
  }

  function scanDiskSessionsSnapshot({ forceProjects = false } = {}) {
    const disabledList = (Array.isArray(config.state.disabledSessionEngines) ? config.state.disabledSessionEngines : [])
      .map((e) => String(e || "").trim().toLowerCase())
      .filter(Boolean)
      .sort();
    const disabledSig = disabledList.join(",");
    const disabledSet = new Set(disabledList);
    const now = Date.now();
    const probes = agentHub.probeEngines().filter((p) => !disabledSet.has(String(p.engine || "").toLowerCase()));
    const probeMap = new Map(probes.map((p) => [p.engine, p]));
    const registered = agentHub.store.listRegistered({});

    const engineBuckets = [
      ["antigravity", disabledSet.has("antigravity") ? [] : scanAntigravitySessions(homeDir, "")],
      ["codex", disabledSet.has("codex") ? [] : scanCodexSessions(homeDir, "")],
      ["claude", disabledSet.has("claude") ? [] : scanClaudeSessions(homeDir, "")],
      ["dsh", disabledSet.has("dsh") ? [] : scanDshSessions(homeDir, "")],
      ["opencode", disabledSet.has("opencode") ? [] : scanOpenCodeSessions(homeDir, "", { env: agentHub?.env })],
      ["zcode", disabledSet.has("zcode") ? [] : scanZCodeSessions(homeDir, "")],
      ["workbuddy", disabledSet.has("workbuddy") ? [] : scanWorkBuddySessions(homeDir)],
      ["gemini", disabledSet.has("gemini") ? [] : scanGeminiSessions(homeDir)],
      ["accio", disabledSet.has("accio") ? [] : scanAccioSessions(homeDir, "")],
      ["factory-droid", disabledSet.has("factory-droid") ? [] : scanFactorySessions(homeDir, "")],
      ["hermes", disabledSet.has("hermes") ? [] : scanHermesSessions(homeDir, "")],
      ["openclaw", disabledSet.has("openclaw") ? [] : scanOpenClawSessions(homeDir, "", { env: agentHub?.env })],
      ["moonclaw", disabledSet.has("moonclaw") ? [] : scanMoonClawSessions(homeDir, "", { env: agentHub?.env })],
      ["qoder", disabledSet.has("qoder") ? [] : scanQoderSessions(homeDir, "")],
      ["copaw", disabledSet.has("copaw") ? [] : scanCoPawSessions(homeDir, "")],
    ];
    const coveredBucketEngines = new Set(engineBuckets.map(([eng]) => eng));
    try {
      const ecoScan = scanAgentEcosystem({ home: homeDir, env: agentHub?.env });
      for (const ag of ecoScan.agents) {
        if (coveredBucketEngines.has(ag.engine) || disabledSet.has(ag.engine)) continue;
        coveredBucketEngines.add(ag.engine);
        const list = scanClawShellAndDesktopSessions(homeDir, ag.engine, { env: agentHub?.env });
        if (list.length > 0) engineBuckets.push([ag.engine, list]);
      }
    } catch {}
    const truncatedEngines = engineBuckets
      .filter(([, list]) => list.length >= MAX_SESSIONS_PER_ENGINE)
      .map(([eng]) => eng);

    const rawList = [
      ...engineBuckets.flatMap(([, list]) => list),
      ...(agentHub.acpManager?.listKnownSessions?.() || []).filter(
        (s) => !disabledSet.has(String(s.engine || "").toLowerCase())
      ),
    ];

    attachReplyCapabilities(rawList, probeMap, registered);

    const byKey = new Map();
    for (const s of rawList) {
      if (s?.id && !byKey.has(s.id)) byKey.set(s.id, s);
    }

    applyTasksOverlay(byKey, probeMap);
    pruneEmptyVirtualShells(byKey);

    const sortedList = Array.from(byKey.values())
      .filter((s) => !disabledSet.has(String(s.engine || "").toLowerCase()))
      .filter((s) => hasSessionDiskBacking(s) || isActiveTaskStatus(s.status))
      .sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (b.status === "running" && a.status !== "running") return 1;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      });

    const collabCtx = applyCollabSummariesToList(sortedList, registered);
    const projectsRaw = getCachedProjects(sortedList, { force: forceProjects });
    if (uiDb) {
      const annotated = annotateSessionsWithProjects(sortedList, projectsRaw);
      const prevFingerprints = uiDb.getSourceFingerprints();
      let changed = prevFingerprints.size !== annotated.length;
      if (!changed) {
        for (const s of annotated) {
          const prev = prevFingerprints.get(s.id);
          if (
            !prev ||
            Math.abs((Number(s.sourceMtimeMs ?? s.mtimeMs) || 0) - prev.sourceMtimeMs) > 0.5 ||
            (Number(s.sourceSize ?? s._dshMeta?.size) || 0) !== prev.sourceSize ||
            Math.abs((Number(s.mtimeMs) || 0) - prev.mtimeMs) > 0.5
          ) {
            changed = true;
            break;
          }
        }
      }
      uiDb.upsertSessions(annotated, { pruneIds: true });
      for (let i = 0; i < sortedList.length; i += 1) {
        if (annotated[i]) {
          sortedList[i].projectKey = annotated[i].projectKey;
          sortedList[i].projectPath = annotated[i].projectPath;
          if (annotated[i].projectName) sortedList[i].projectName = annotated[i].projectName;
          if (annotated[i].isWorktree) sortedList[i].isWorktree = true;
          if (annotated[i].worktreeName) sortedList[i].worktreeName = annotated[i].worktreeName;
        }
      }
      snapshotCache = {
        at: Date.now(),
        disabledSig,
        disabledSet,
        probes,
        probeMap,
        registered,
        byKey,
        sortedList,
        collabCtx,
        truncatedEngines,
        changedDuringSync: changed,
      };
      return snapshotCache;
    }

    snapshotCache = {
      at: Date.now(),
      disabledSig,
      disabledSet,
      probes,
      probeMap,
      registered,
      byKey,
      sortedList,
      collabCtx,
      truncatedEngines,
      changedDuringSync: true,
    };
    return snapshotCache;
  }

  function scheduleBackgroundSync() {
    if (isClosed() || !uiDb || bgSyncRunning || bgSyncTimer) return;
    bgSyncTimer = setTimeout(() => {
      bgSyncTimer = null;
      if (isClosed() || bgSyncRunning) return;
      bgSyncRunning = true;
      try {
        const res = scanDiskSessionsSnapshot({ forceProjects: false });
        if (res?.changedDuringSync) {
          events.emit("change", { type: "sessions_updated", source: "background_sync", time: new Date().toISOString() });
        }
      } catch {
      } finally {
        bgSyncRunning = false;
      }
    }, 15);
    bgSyncTimer.unref?.();
  }

  function getSnapshot({ force = false } = {}) {
    const disabledList = (Array.isArray(config.state.disabledSessionEngines) ? config.state.disabledSessionEngines : [])
      .map((e) => String(e || "").trim().toLowerCase())
      .filter(Boolean)
      .sort();
    const disabledSig = disabledList.join(",");
    const now = Date.now();

    if (!force && snapshotCache && snapshotCache.disabledSig === disabledSig && now - snapshotCache.at < 3000) {
      for (const [id, session] of snapshotCache.byKey.entries()) {
        session.queuedCount = (followUpQueues.get(id) || []).length;
      }
      return snapshotCache;
    }

    if (!force && !snapshotCache && uiDb && uiDb.countSessions() > 0) {
      const disabledSet = new Set(disabledList);
      const probes = agentHub.probeEngines().filter((p) => !disabledSet.has(String(p.engine || "").toLowerCase()));
      const probeMap = new Map(probes.map((p) => [p.engine, p]));
      const registered = agentHub.store.listRegistered({});
      const cachedRows = uiDb.getAllSessions().filter((s) => !disabledSet.has(String(s.engine || "").toLowerCase()));

      attachReplyCapabilities(cachedRows, probeMap, registered);
      const byKey = new Map();
      const staleCachedIds = [];
      for (const s of cachedRows) {
        if (!s?.id || byKey.has(s.id)) continue;
        if (!hasSessionDiskBacking(s) && !isActiveTaskStatus(s.status)) {
          staleCachedIds.push(s.id);
          continue;
        }
        byKey.set(s.id, s);
      }
      const knownAcpList = (agentHub.acpManager?.listKnownSessions?.() || []).filter(
        (s) => !disabledSet.has(String(s.engine || "").toLowerCase())
      );
      if (knownAcpList.length > 0) {
        attachReplyCapabilities(knownAcpList, probeMap, registered);
        for (const ks of knownAcpList) {
          if (!ks?.id) continue;
          const ksStatus = ks.status === "running" || ks.status === "waiting" ? ks.status : "ready";
          const cur = byKey.get(ks.id);
          if (cur) {
            cur.status = ksStatus;
            cur.transport = ks.transport || cur.transport;
            cur.acpSupported = true;
            if (ksStatus !== "waiting") cur.pendingPermission = null;
          } else {
            byKey.set(ks.id, { ...ks, status: ksStatus });
          }
        }
      }
      const touchedTasks = applyTasksOverlay(byKey, probeMap);
      const prunedOverlayIds = pruneEmptyVirtualShells(byKey);
      const allPrunedIds = [...staleCachedIds, ...prunedOverlayIds];
      const sortedList = Array.from(byKey.values()).sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (b.status === "running" && a.status !== "running") return 1;
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      });
      const collabCtx = applyCollabSummariesToList(sortedList, registered);
      if (allPrunedIds.length > 0) {
        uiDb.deleteSessions?.(allPrunedIds);
      }
      if (touchedTasks.length > 0) {
        const projectsForTouched = getCachedProjects(cachedRows);
        uiDb.upsertSessions(annotateSessionsWithProjects(touchedTasks, projectsForTouched), { pruneIds: false });
      }
      snapshotCache = {
        at: Date.now(),
        disabledSig,
        disabledSet,
        probes,
        probeMap,
        registered,
        byKey,
        sortedList,
        collabCtx,
        fromColdCache: true,
      };
      scheduleBackgroundSync();
      return snapshotCache;
    }

    return scanDiskSessionsSnapshot({ forceProjects: force });
  }

  function hasSnapshotCache() {
    return Boolean(snapshotCache);
  }

  function hasActiveSessions() {
    if (!snapshotCache) {
      for (const t of agentHub.store.listTasks({ limit: 40 })) {
        if (t.status === "working" || t.status === "input_required") return true;
      }
      return false;
    }
    return Boolean(snapshotCache.sortedList?.some((s) => s.status === "running" || s.status === "waiting"));
  }

  function stopBackgroundSync() {
    if (bgSyncTimer) {
      clearTimeout(bgSyncTimer);
      bgSyncTimer = null;
    }
  }

  return {
    invalidateSnapshot,
    getCachedProjects,
    getSnapshot,
    scheduleBackgroundSync,
    hasSnapshotCache,
    hasActiveSessions,
    stopBackgroundSync,
  };
}
