import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getEngineModelCatalog, getEngineModelCatalogSync, normalizeEffortToken } from "../../agents/model-catalog.js";
import { isPlaceholderModelName } from "../copy.js";
import { isPidAlive, killProcessTree } from "../../agents/process-utils.js";
import { normalizeProjectPathKey } from "../../agents/projects.js";
import { createQuotaService } from "../engine-quota.js";
import { hydrateDshEntryIfNeeded, paginateSessionsIndex } from "../session-index.js";
import { createStepDetailStore } from "../step-details.js";
import { openUiDb } from "../ui-db.js";
import {
  attachReplyCapabilities,
  formatEngineViews,
  resolveSessionStopCapability,
  resolveSourceFingerprint,
  stripInternalSession,
} from "./controller-helpers.js";
import { createDetailLoader } from "./detail-loader.js";
import { summarizeTitle } from "./io-cache.js";
import { createSnapshotStore } from "./snapshot-store.js";

export function createSessionController({ config, agentHub, homeDir = os.homedir(), dbPath, env = process.env, fetchFn } = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(50);

  const resolvedDbPath =
    dbPath !== undefined
      ? dbPath
      : process.env.LOCALMCP_UI_DB_PATH !== undefined
      ? process.env.LOCALMCP_UI_DB_PATH
      : path.join(homeDir, ".local-mcp", "ui-cache.sqlite");
  const uiDb = resolvedDbPath ? openUiDb(resolvedDbPath) : null;
  const stepDetailStore = createStepDetailStore({ dbPath: resolvedDbPath });
  const customTitlesPath = resolvedDbPath ? path.join(path.dirname(resolvedDbPath), "session-titles.json") : "";
  const customTitles = new Map();
  if (customTitlesPath && existsSync(customTitlesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(customTitlesPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const clean = String(v || "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
          if (k && clean) customTitles.set(k, clean);
        }
      }
    } catch {
      // ignore corrupted custom titles file
    }
  }

  function persistCustomTitles() {
    if (!customTitlesPath) return;
    try {
      mkdirSync(path.dirname(customTitlesPath), { recursive: true });
      const obj = Object.fromEntries(customTitles.entries());
      writeFileSync(customTitlesPath, JSON.stringify(obj, null, 2), "utf8");
    } catch {
      // non-fatal persistence error
    }
  }

  function applyCustomTitle(session) {
    if (!session || !session.id) return session;
    const custom = customTitles.get(session.id);
    if (!custom) return session;
    return {
      ...session,
      originalTitle: session.originalTitle || session.title || "",
      title: custom,
      hasCustomTitle: true,
    };
  }

  function renameSession(id, rawTitle) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Missing session id");
    const cleanTitle = String(rawTitle ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
    if (cleanTitle) {
      customTitles.set(cleanId, cleanTitle);
    } else {
      customTitles.delete(cleanId);
    }
    persistCustomTitles();
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    const originalTitle = existing?.originalTitle || existing?.title || "";
    const effectiveTitle = cleanTitle || originalTitle;
    events.emit("change", { kind: "session-renamed", id: cleanId, title: effectiveTitle });
    return {
      ok: true,
      id: cleanId,
      title: effectiveTitle,
      originalTitle,
      hasCustomTitle: Boolean(cleanTitle),
      cleared: !cleanTitle,
    };
  }

  // Map<sessionFullId, Array<{ id, prompt, model, effort, mode, createdAt }>>
  const followUpQueues = new Map();
  const discoveredCollabHints = new Map();
  let draining = false;
  let closed = false;
  let ownsQuotaService = false;
  const taskReconcileCooldown = new Map();
  const taskReconcileInflight = new Set();

  function scheduleTaskInspectReconcile(task, { reason = "", markDone = false, markCancelled = false, markFailed = false, summary = "" } = {}) {
    if (closed || !task?.taskId) return;
    if (markDone || markCancelled || markFailed) {
      const patch = markDone
        ? {
            status: "completed",
            pid: null,
            statusMessage: reason || "Completed from session log",
            result: { summary: summary || "Completed", sessionId: task.sessionId || "" },
          }
        : markFailed
        ? {
            status: "failed",
            pid: null,
            statusMessage: reason || "Background process exited",
            error: { code: -32000, message: reason || "Background process exited." },
          }
        : {
            status: "cancelled",
            pid: null,
            statusMessage: reason || "Superseded by newer session task",
          };
      try {
        agentHub.store.updateTask(task.taskId, patch);
      } catch {}
      return;
    }

    if (typeof agentHub._refreshTask !== "function") return;
    const now = Date.now();
    const lastAt = taskReconcileCooldown.get(task.taskId) || 0;
    if (taskReconcileInflight.has(task.taskId) || now - lastAt < 12_000 || taskReconcileInflight.size >= 3) {
      return;
    }
    taskReconcileCooldown.set(task.taskId, now);
    taskReconcileInflight.add(task.taskId);
    const tmr = setTimeout(() => {
      if (closed) {
        taskReconcileInflight.delete(task.taskId);
        return;
      }
      void Promise.resolve(agentHub._refreshTask(task.taskId))
        .catch(() => {})
        .finally(() => {
          taskReconcileInflight.delete(task.taskId);
        });
    }, 0);
    tmr.unref?.();
  }

  const snapshotStore = createSnapshotStore({
    config,
    agentHub,
    homeDir,
    uiDb,
    followUpQueues,
    discoveredCollabHints,
    events,
    scheduleTaskInspectReconcile,
    isClosed: () => closed,
  });

  const detailLoader = createDetailLoader({
    agentHub,
    homeDir,
    uiDb,
    stepDetailStore,
    followUpQueues,
    discoveredCollabHints,
    snapshotStore,
    scheduleTaskInspectReconcile,
  });

  const emitChange = (payload = { type: "sessions_updated" }) => {
    snapshotStore.invalidateSnapshot({
      includeProjects: payload?.type === "projects_updated" || payload?.type === "session_created",
    });
    events.emit("change", { ...payload, time: new Date().toISOString() });
  };

  const onHubChange = (ev) => {
    emitChange(ev || { type: "sessions_updated" });
  };
  agentHub?.events?.on?.("change", onHubChange);

  function collectAll({
    engineFilter = "",
    engineFilters = null,
    runningOnly = false,
    projectFilter = "",
    projectFilters = null,
    q = "",
    view = "legacy",
    offset = 0,
    limit = 0,
    perProject = 5,
    recentDays = 7,
    ungroupedLimit = 20,
    detailId = "",
    force = false,
  } = {}) {
    const snap = snapshotStore.getSnapshot({ force });
    const projectsRaw = snapshotStore.getCachedProjects(snap.sortedList, { force });

    const paged =
      uiDb && uiDb.countSessions() > 0
        ? uiDb.querySessions(projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
          })
        : paginateSessionsIndex(snap.sortedList, projectsRaw, {
            engineFilter,
            engineFilters,
            runningOnly,
            projectFilter,
            projectFilters,
            q,
            view,
            offset,
            limit,
            perProject,
            recentDays,
            ungroupedLimit,
          });

    const sessions = paged.sessions.map((s) => {
      const live = snap.byKey.get(s.id);
      const item = live
        ? {
            ...s,
            status: live.status || s.status,
            queuedCount: (followUpQueues.get(s.id) || []).length,
            canReply: live.canReply,
            canStop: live.canStop,
            ...(live.stopMode ? { stopMode: live.stopMode } : {}),
            ...(typeof live.remoteStopSupported === "boolean"
              ? { remoteStopSupported: live.remoteStopSupported }
              : {}),
            activeTaskId: live.activeTaskId || s.activeTaskId,
            pendingPermission: live.pendingPermission ?? s.pendingPermission ?? null,
            pendingQuestion: (live.status || s.status) === "waiting" ? live.pendingQuestion ?? s.pendingQuestion ?? null : null,
          }
        : {
            ...s,
            queuedCount: (followUpQueues.get(s.id) || []).length,
          };
      if (item.engine === "dsh" && item._dshMeta && !item._dshMeta.hydrated) {
        hydrateDshEntryIfNeeded(item);
      }
      if (detailId && item.id === detailId) {
        const loaded = detailLoader.loadSingleSessionDetail(detailId, snap);
        if (loaded.session) return applyCustomTitle(loaded.session);
      }
      return applyCustomTitle(stripInternalSession(item));
    });

    const groupCountByKey = new Map();
    for (const g of paged.stats?.projectGroups || []) {
      if (g.key && !g.isUngrouped) groupCountByKey.set(g.key, g.totalCount);
    }
    const projects = projectsRaw.map((p) => {
      const k = normalizeProjectPathKey(p.path);
      const exact = groupCountByKey.get(k);
      return exact !== undefined ? { ...p, sessionCount: exact } : p;
    });

    const stats = snap.truncatedEngines?.length
      ? { ...(paged.stats || {}), truncatedEngines: snap.truncatedEngines }
      : paged.stats;
    return {
      projects,
      sessions,
      engines: formatEngineViews(snap.probes),
      stats,
      ...(snap.truncatedEngines?.length ? { truncatedEngines: snap.truncatedEngines } : {}),
      totalMatching: paged.totalMatching,
      offset: paged.offset,
      hasMore: paged.hasMore,
      nextOffset: paged.nextOffset,
    };
  }

  function resolveSessionTarget(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return { session: null, engines: [] };
    const snap = snapshotStore.getSnapshot();
    let session = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!session && agentHub?.store?.listTasks) {
      const recentTasks = agentHub.store.listTasks({ limit: 80 });
      const matched = recentTasks.find((t) => {
        if (!t) return false;
        const tKey = String(t.targetAgent || (t.engine && t.sessionId ? `${t.engine}:${t.sessionId}` : "")).trim();
        return tKey === cleanId || (t.engine && t.sessionId && `${t.engine}:${t.sessionId}` === cleanId);
      });
      if (matched) {
        const probeForEngine = snap.probeMap?.get?.(matched.engine);
        session = {
          id: cleanId,
          sessionId: String(matched.sessionId || matched.taskId || "").trim(),
          engine: String(matched.engine || "").trim(),
          cwd: String(matched.cwd || ""),
          transport: String(matched.transport || probeForEngine?.transport || ""),
          status: "ready",
          activeTaskId: "",
          acpSupported: Boolean(probeForEngine?.acpSupported || matched.transport === "acp"),
        };
      }
    }
    if (session) {
      session = { ...session };
      attachReplyCapabilities([session], snap.probeMap, snap.registered);
      session = applyCustomTitle(stripInternalSession(session));
    }
    return { session, engines: formatEngineViews(snap.probes) };
  }

  async function dispatchFollowUpNow(session, prompt, { model = "", effort = "", mode = "" } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }

    const cwd = session.cwd
      ? await config.resolveAllowedPath(session.cwd, { mustExist: true }).catch(() => config.state.allowedRoots[0] || config.state.cwd)
      : config.state.allowedRoots[0] || config.state.cwd;

    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const cleanMode = String(mode || "").trim();

    if (session.registeredAgentId) {
      const res = await agentHub.dispatchTask({
        target: session.registeredAgentId,
        prompt: cleanPrompt,
        cwd,
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        from_agent: "web-ui",
      });
      const t = res?.task || {};
      const stopCap = resolveSessionStopCapability({
        engine: t.engine || session.engine,
        status: "running",
        transport: res?.transport || t.transport || session.transport || "",
        activeTask: t,
        probe: agentHub.providers.get(t.engine || session.engine)?.probe?.() || null,
        hasAlivePid: Boolean(t.pid && isPidAlive(t.pid)),
        isLiveAcp: Boolean(t.taskId && agentHub.acpManager?.hasTask?.(t.taskId)),
      });
      emitChange({ type: "session_dispatched", sessionId: session.id, taskId: t.taskId });
      return {
        ...res,
        ...(t.taskId ? { taskId: t.taskId } : {}),
        stopMode: stopCap.stopMode,
        remoteStopSupported: stopCap.remoteStopSupported,
        canStop: stopCap.canStop,
      };
    }

    const provider = agentHub.providers.get(session.engine);
    const probe = provider?.probe();
    const isAcpSession = Boolean(
      session.transport === "acp" ||
        probe?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(session.sessionId) ||
        (session.engine === "antigravity" && !probe?.running && probe?.acpSupported)
    );
    if (isAcpSession) {
      const res = await agentHub.dispatchTask({
        target: `${session.engine}:${session.sessionId}`,
        engine: session.engine,
        prompt: cleanPrompt,
        cwd,
        profile: "acp",
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(cleanMode ? { mode: cleanMode } : {}),
        from_agent: "web-ui",
      });
      emitChange({ type: "session_dispatched", sessionId: session.id, taskId: res?.task?.taskId, transport: "acp" });
      return {
        ...res,
        ...(res?.task?.taskId ? { taskId: res.task.taskId } : {}),
        transport: "acp",
        stopMode: "hard",
        remoteStopSupported: true,
        canStop: true,
      };
    }
    if (!provider || !probe?.available || typeof provider.pushMessage !== "function") {
      throw new Error(probe?.nextStep || "当前工具不支持直接继续对话");
    }

    const initialStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: session.transport || probe?.transport || "",
      probe,
    });
    const initialBaselineMtimeMs = Number(session.sourceMtimeMs || session.mtimeMs || 0);
    const task = agentHub.store.createTask({
      engine: session.engine,
      targetAgent: `${session.engine}:${session.sessionId.slice(0, 8)}`,
      fromAgent: "web-ui",
      sessionId: session.sessionId,
      title: summarizeTitle(cleanPrompt, session.title),
      prompt: cleanPrompt,
      cwd,
      remoteStopSupported: initialStopCap.remoteStopSupported,
      dispatchedAtMs: Date.now(),
      ...(initialBaselineMtimeMs > 0 ? { baselineMtimeMs: initialBaselineMtimeMs } : {}),
    });

    const pushRes = await agentHub.pushTask(provider, task, {
      targetId: session.sessionId,
      title: "远程工作台追问",
      message: cleanPrompt,
      cwd,
      model: cleanModel,
      effort: cleanEffort,
      asUser: true,
      taskId: task.taskId,
      store: agentHub.store,
    });
    const latestTask = agentHub.store.getTask?.(task.taskId) || task;
    const effectiveTransport = pushRes?.transport || latestTask.transport || session.transport || probe?.transport || "";
    const finalStopCap = resolveSessionStopCapability({
      engine: session.engine,
      status: "running",
      transport: effectiveTransport,
      activeTask: {
        ...latestTask,
        transport: effectiveTransport,
        ...(typeof pushRes?.remoteStopSupported === "boolean"
          ? { remoteStopSupported: pushRes.remoteStopSupported }
          : {}),
      },
      probe,
      hasAlivePid: Boolean((pushRes?.pid || latestTask.pid) && isPidAlive(pushRes?.pid || latestTask.pid)),
      isLiveAcp: Boolean(agentHub.acpManager?.hasTask?.(task.taskId)),
    });
    if (pushRes?.pid || latestTask.remoteStopSupported !== finalStopCap.remoteStopSupported) {
      agentHub.store.updateTask(task.taskId, {
        ...(pushRes?.pid ? { pid: pushRes.pid } : {}),
        remoteStopSupported: finalStopCap.remoteStopSupported,
      });
    }
    emitChange({
      type: "session_dispatched",
      sessionId: session.id,
      taskId: task.taskId,
      transport: effectiveTransport || undefined,
      foregroundVisible: pushRes?.foregroundVisible,
    });
    return {
      ok: true,
      queued: Boolean(pushRes?.queued),
      taskId: task.taskId,
      stopMode: finalStopCap.stopMode,
      remoteStopSupported: finalStopCap.remoteStopSupported,
      canStop: finalStopCap.canStop,
      ...(effectiveTransport ? { transport: effectiveTransport } : {}),
      ...(typeof pushRes?.foregroundVisible === "boolean" ? { foregroundVisible: pushRes.foregroundVisible } : {}),
    };
  }

  async function drainQueues() {
    if (draining || followUpQueues.size === 0) return;
    draining = true;
    try {
      const snap = snapshotStore.getSnapshot({ force: true });
      for (const [id, queue] of followUpQueues.entries()) {
        if (!queue.length) {
          followUpQueues.delete(id);
          continue;
        }
        const cur = snap.byKey.get(id) || uiDb?.getSession(id);
        if (!cur) {
          followUpQueues.delete(id);
          continue;
        }
        if (cur.status !== "running") {
          const nextItem = queue.shift();
          if (!queue.length) followUpQueues.delete(id);
          try {
            await dispatchFollowUpNow(cur, nextItem.prompt, {
              model: nextItem.model || "",
              effort: nextItem.effort || "",
              mode: nextItem.mode || "",
            });
          } catch {
            // Leave remaining items untouched if dispatch fails
          }
        }
      }
    } finally {
      draining = false;
    }
  }

  const queueTimer = setInterval(() => {
    void drainQueues();
  }, 2500);
  queueTimer.unref?.();

  async function createProject({
    project = "",
    name = "",
    path: explicitPath = "",
    parent_dir = "",
    git_init = true,
    engines,
  } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const result = await agentHub.manageProject(
      {
        action: "create",
        project,
        name,
        path: explicitPath,
        parent_dir,
        git_init: git_init !== false,
        ...(Array.isArray(engines) ? { engines } : {}),
      },
      { caller: { id: "web-ui" } }
    );
    emitChange({ type: "projects_updated", path: result.project?.path || "" });
    return result;
  }

  async function createNewSession({
    engine,
    project = "",
    cwd = "",
    createProject: shouldCreateProject = false,
    gitInit = true,
    prompt,
    newSession = true,
    model = "",
    effort = "",
    mode = "",
  }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入任务内容");
    const cleanProj = String(project || "").trim();
    const resolvedCwd =
      cleanProj || shouldCreateProject
        ? undefined
        : await config.resolveAllowedPath(cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
    const cleanModel = String(model || "").trim();
    const cleanEffort = normalizeEffortToken(effort);
    const cleanMode = String(mode || "").trim();
    const res = await agentHub.dispatchTask({
      engine: String(engine || "auto").trim(),
      prompt: cleanPrompt,
      ...(cleanProj ? { project: cleanProj } : {}),
      ...(resolvedCwd ? { cwd: resolvedCwd } : cwd ? { cwd } : {}),
      ...(shouldCreateProject ? { create_project: true, git_init: gitInit !== false } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
      new_session: newSession !== false,
      title: summarizeTitle(cleanPrompt, "新建会话"),
      from_agent: "web-ui",
    });
    const task = res.task || {};
    const newId = task.sessionId ? `${task.engine}:${task.sessionId}` : `task:${task.taskId}`;
    emitChange({ type: "session_created", sessionId: newId });
    return { ok: true, sessionKey: newId, task };
  }

  async function sendToSession({ id, prompt, model = "", effort = "", mode = "", forceQueue = false }) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw new Error("请输入内容");
    const { session, engines } = resolveSessionTarget(id);
    if (!session) throw new Error("未找到对应会话");
    const engineMeta = engines.find((e) => e.engine === session.engine);
    const isAcpSession = Boolean(
      session.transport === "acp" ||
        engineMeta?.transport === "acp" ||
        agentHub.acpManager?.hasSession?.(session.sessionId)
    );
    const supportsLiveConcurrentPush = Boolean(
      isAcpSession || (session.engine !== "antigravity" && (engineMeta?.foregroundPush || engineMeta?.queueSupported))
    );

    if (forceQueue || ((session.status === "running" || session.status === "waiting") && !supportsLiveConcurrentPush)) {
      const list = followUpQueues.get(id) || [];
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        prompt: cleanPrompt,
        model: String(model || "").trim(),
        effort: normalizeEffortToken(effort),
        mode: String(mode || "").trim(),
        createdAt: new Date().toISOString(),
      };
      list.push(entry);
      followUpQueues.set(id, list);
      const queuedStopCap = resolveSessionStopCapability({
        engine: session.engine,
        status: session.status,
        transport: session.transport || engineMeta?.transport || "",
        activeTask: session.activeTaskId ? agentHub.store.getTask?.(session.activeTaskId) || null : null,
        probe: engineMeta,
        hasAlivePid: Boolean(session.pid && isPidAlive(session.pid)),
        isLiveAcp: isAcpSession,
        queuedCount: list.length,
      });
      emitChange({ type: "session_queued", sessionId: id });
      return {
        ok: true,
        queued: true,
        queuedCount: list.length,
        stopMode: queuedStopCap.stopMode,
        remoteStopSupported: queuedStopCap.remoteStopSupported,
        canStop: queuedStopCap.canStop,
      };
    }

    return dispatchFollowUpNow(session, cleanPrompt, { model, effort, mode });
  }

  function clearQueue(id) {
    followUpQueues.delete(id);
    emitChange({ type: "queue_cleared", sessionId: id });
    return { ok: true };
  }

  async function stopSession({ id }) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    const clearedQueueCount = (followUpQueues.get(id) || []).length;
    followUpQueues.delete(id);
    const { session } = resolveSessionTarget(id);
    if (!session) throw new Error("未找到对应会话");

    if (session.activeTaskId) {
      const res = await agentHub.getOrUpdateResult({
        task_id: session.activeTaskId,
        action: "cancel",
        message: "Stopped from Web UI",
      });
      const remoteStopSupported = Boolean(res?.remoteStopSupported || res?.processKilled);
      const stopped = Boolean(res?.processKilled || (remoteStopSupported && res?.task?.status === "cancelled"));
      const stopMode = stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        detail: res.task?.statusMessage || "",
      };
    }

    if (session.pid && isPidAlive(session.pid)) {
      const killed = await killProcessTree(session.pid);
      emitChange({ type: "session_stopped", sessionId: id });
      return {
        ok: true,
        stopped: killed,
        stopMode: "hard",
        remoteStopSupported: true,
        clearedQueueCount,
      };
    }

    const provider = agentHub?.providers?.get?.(session.engine);
    if (provider && typeof provider.cancel === "function" && session.sessionId) {
      const cancelTask = {
        sessionId: session.sessionId,
        engine: session.engine,
        ...(session.transport
          ? { transport: session.transport }
          : session.engine === "dsh"
          ? { transport: "dsh_http" }
          : {}),
      };
      const cancelRes = await provider.cancel(cancelTask, "Stopped from Web UI");
      const stopped = Boolean(cancelRes?.processKilled || cancelRes?.cancelled || cancelRes?.stopped);
      const remoteStopSupported =
        cancelRes?.remoteStopSupported !== undefined ? Boolean(cancelRes.remoteStopSupported) : stopped;
      const stopMode =
        stopped || remoteStopSupported ? "hard" : clearedQueueCount > 0 ? "queue_only" : "unsupported";
      if (stopped || clearedQueueCount > 0) {
        emitChange({ type: stopped ? "session_stopped" : "queue_cleared", sessionId: id });
      }
      return {
        ok: true,
        stopped,
        stopMode,
        remoteStopSupported,
        clearedQueueCount,
        ...(cancelRes?.transport ? { transport: cancelRes.transport } : {}),
      };
    }

    if (clearedQueueCount > 0) {
      emitChange({ type: "queue_cleared", sessionId: id });
    }
    return {
      ok: true,
      stopped: false,
      stopMode: clearedQueueCount > 0 ? "queue_only" : "unsupported",
      remoteStopSupported: false,
      clearedQueueCount,
    };
  }

  async function respondToPermission({ id = "", taskId = "", requestId = "", optionId = "", allow, cancelled = false } = {}) {
    if (!config.state.allowAgents) {
      throw new Error("电脑端已关闭「智能体调度」权限");
    }
    let resolvedTaskId = String(taskId || "").trim();
    let resolvedSessionId = "";
    if (id) {
      const { session: found } = resolveSessionTarget(id);
      if (found) {
        if (!resolvedTaskId && found.activeTaskId) resolvedTaskId = found.activeTaskId;
        if (found.sessionId) resolvedSessionId = found.sessionId;
      }
    }
    const res = await agentHub.respondToAcpPermission({
      taskId: resolvedTaskId,
      sessionId: resolvedSessionId,
      requestId,
      optionId,
      allow,
      cancelled: Boolean(cancelled),
    });
    if (!res.ok) {
      throw new Error(res.error || "未找到待审批的 ACP 权限请求");
    }
    emitChange({ type: "session_permission_resolved", sessionId: id || resolvedSessionId, taskId: res.taskId });
    return res;
  }

  function buildQuotaUsageSummaryMap() {
    const snap = snapshotStore.getSnapshot();
    const usageSummaryMap = uiDb ? uiDb.getEngineUsageSummary() : new Map();
    if (!uiDb) {
      for (const s of snap.sortedList) {
        let acc = usageSummaryMap.get(s.engine);
        if (!acc) {
          acc = {
            engine: s.engine,
            sessionCount: 0,
            sessionsWithUsage: 0,
            latestModel: "",
            latestContextTokens: 0,
            contextWindow: 0,
            totalTokensObserved: 0,
            latestUpdatedAt: s.updatedAt || "",
          };
          usageSummaryMap.set(s.engine, acc);
        }
        acc.sessionCount += 1;
        if (s.usage) {
          acc.sessionsWithUsage += 1;
          if (!acc.latestModel && s.usage.model && !isPlaceholderModelName(s.usage.model)) {
            acc.latestModel = s.usage.model;
          }
          if (!acc.latestContextTokens && s.usage.contextTokens) acc.latestContextTokens = s.usage.contextTokens;
          if (!acc.contextWindow && s.usage.contextWindow) acc.contextWindow = s.usage.contextWindow;
          acc.totalTokensObserved += Number(s.usage.totalTokens || s.usage.contextTokens || 0);
        }
      }
    }
    return { snap, usageSummaryMap };
  }

  function resolveSharedQuotaService() {
    const shared = agentHub?.quotaService;
    if (shared && !fetchFn) {
      shared.setProviders({
        getProbes: () => (typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
        getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
        getCodexSnapshotUsage: () =>
          snapshotStore.getSnapshot().sortedList.find((s) => s.engine === "codex" && s.usage?.rateLimits)?.usage || null,
      });
      return shared;
    }
    ownsQuotaService = true;
    return createQuotaService({
      homeDir,
      env,
      fetchFn,
      getProbes: () => (agentHub && typeof agentHub.probeEngines === "function" ? agentHub.probeEngines() : snapshotStore.getSnapshot().probes),
      getUsageSummaryMap: () => buildQuotaUsageSummaryMap().usageSummaryMap,
      getCodexSnapshotUsage: () =>
        snapshotStore.getSnapshot().sortedList.find((s) => s.engine === "codex" && s.usage?.rateLimits)?.usage || null,
      autoStart: true,
    });
  }

  const quotaService = resolveSharedQuotaService();

  async function getQuotaOverview({ refresh = false, forceRefresh = false } = {}) {
    return await quotaService.getOverview({ refresh: Boolean(refresh || forceRefresh) });
  }

  function getQuotaCached() {
    return quotaService.getCachedOverview();
  }

  function getEffectiveCatalogEnv() {
    const cfgEnv = config?.state?.defaultModelEnv;
    if (cfgEnv && typeof cfgEnv === "object" && Object.keys(cfgEnv).length > 0) {
      return { ...(env || {}), ...cfgEnv };
    }
    return env;
  }

  function getModelsCatalogSync() {
    const snap = snapshotStore.getSnapshot();
    return getEngineModelCatalogSync({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
    });
  }

  async function getModelsCatalog({ refresh = false } = {}) {
    const snap = snapshotStore.getSnapshot();
    return await getEngineModelCatalog({
      homeDir,
      env: getEffectiveCatalogEnv(),
      probes: snap.probes,
      acpManager: agentHub.acpManager,
      force: refresh,
    });
  }

  const statsTimer = setInterval(() => {
    try {
      if (snapshotStore.hasSnapshotCache()) {
        snapshotStore.scheduleBackgroundSync();
      }
    } catch {}
  }, 15_000);
  statsTimer.unref?.();

  function close() {
    closed = true;
    clearInterval(queueTimer);
    clearInterval(statsTimer);
    if (ownsQuotaService) {
      quotaService.close();
    }
    snapshotStore.stopBackgroundSync();
    stepDetailStore.close();
    agentHub?.events?.off?.("change", onHubChange);
    uiDb?.close?.();
  }

  function getKnownWorkspaces() {
    const out = new Set();
    for (const r of Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : []) {
      const clean = String(r || "").trim();
      if (clean) out.add(path.resolve(clean));
    }
    try {
      const snap = snapshotStore.getSnapshot();
      for (const s of snap.sortedList || []) {
        const c = String(s?.cwd || "").trim();
        if (c) out.add(path.resolve(c));
      }
    } catch {}
    return Array.from(out);
  }

  function getSessionSourceInfo(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    if (!existing) return null;
    const colonIdx = cleanId.indexOf(":");
    const engine = existing.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = existing.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    const fp = resolveSourceFingerprint(homeDir, engine, sid, existing);
    return {
      id: cleanId,
      engine,
      sessionId: sid,
      status: existing.status || "ready",
      activeTaskId: existing.activeTaskId || "",
      cwd: existing.cwd || "",
      sourcePath: fp.sourcePath || "",
      mtimeMs: fp.mtimeMs || 0,
      size: fp.size || 0,
    };
  }

  return {
    events,
    uiDb,
    hasActiveSessions: snapshotStore.hasActiveSessions,
    listSessions: (opts) => collectAll(opts),
    getSessionDetail: (id, opts = {}) => {
      const snap = snapshotStore.getSnapshot();
      const res = detailLoader.loadSingleSessionDetail(id, snap, opts);
      if (res.unchanged) {
        return { unchanged: true, version: res.version, id: res.id, engines: formatEngineViews(snap.probes) };
      }
      return { unchanged: false, session: applyCustomTitle(res.session), engines: formatEngineViews(snap.probes) };
    },
    getSessionStepDetail: detailLoader.getSessionStepDetail,
    resolveSessionTarget,
    getKnownWorkspaces,
    getSessionSourceInfo,
    getQuotaOverview,
    getQuotaCached,
    getModelsCatalog,
    getModelsCatalogSync,
    createProject,
    createNewSession,
    sendToSession,
    renameSession,
    clearQueue,
    stopSession,
    respondToPermission,
    close,
  };
}
