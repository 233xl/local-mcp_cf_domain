export const IOS_EDGE_GUARD_PX = 18;
export const SWIPE_DIR_LOCK_RATIO = 1.8;
export const SWIPE_START_SLOP_PX = 10;
export const SWIPE_COMMIT_DISTANCE_PX = 76;
export const SWIPE_COMMIT_VELOCITY_PX_MS = 0.35;
export const SWIPE_MIN_VELOCITY_DISTANCE_PX = 28;

export const LAYER_TYPES = Object.freeze({
  RIGHT_PANEL: "right-panel",
  TABLET_DRAWER: "tablet-drawer",
  MODAL: "modal",
  MENU: "menu",
});

/**
 * Determine whether a touch X coordinate falls inside the iOS/Android edge system-back hot zone.
 */
export function isPointInIosEdgeHotZone(clientX, viewportWidth, edgePx = IOS_EDGE_GUARD_PX) {
  const x = Number(clientX);
  const vw = Number(viewportWidth);
  const guard = Math.max(0, Number(edgePx) || 0);
  if (!Number.isFinite(x) || !Number.isFinite(vw) || vw <= 0) return true;
  return x <= guard || x >= vw - guard;
}

/**
 * Lock swipe direction strictly when |dx| > 1.8 * |dy| after overcoming touch slop.
 */
export function evaluateSwipeDirectionLock(
  dx,
  dy,
  { slopPx = SWIPE_START_SLOP_PX, ratio = SWIPE_DIR_LOCK_RATIO } = {}
) {
  const x = Number(dx) || 0;
  const y = Number(dy) || 0;
  if (Math.hypot(x, y) < slopPx) return "pending";
  const absDx = Math.abs(x);
  const absDy = Math.abs(y);
  if (absDx > ratio * absDy) {
    return x > 0 ? "right" : "left";
  }
  return "rejected";
}

/**
 * Resolve which spatial 3-column transition a locked horizontal swipe corresponds to.
 */
export function resolveSwipeTransitionMode({
  direction,
  isPhone = false,
  isTablet = false,
  isNarrowDrawer = false,
  mobileDetailOpen = false,
  rightPanelOpen = false,
  tabletDrawerOpen = false,
  hasActiveSession = false,
} = {}) {
  if (direction !== "left" && direction !== "right") return "";
  const canDrawerRight = Boolean(isPhone || isTablet || isNarrowDrawer);

  if (rightPanelOpen && canDrawerRight) {
    return direction === "right" ? "close-right" : "";
  }
  if (tabletDrawerOpen && isTablet) {
    return direction === "left" ? "close-left" : "";
  }
  if (isPhone) {
    if (mobileDetailOpen) {
      return direction === "right" ? "close-detail" : "open-right";
    }
    return direction === "left" && hasActiveSession ? "open-detail" : "";
  }
  if (isTablet) {
    return direction === "right" ? "open-left" : "open-right";
  }
  if (isNarrowDrawer) {
    return direction === "left" ? "open-right" : "";
  }
  return "";
}

/**
 * Decide whether a completed drag meets distance or directional velocity commit threshold.
 */
export function shouldCommitSwipe({
  distancePx,
  containerWidth,
  velocityPxPerMs = 0,
} = {}) {
  const dist = Math.max(0, Number(distancePx) || 0);
  const width = Math.max(1, Number(containerWidth) || 360);
  const vel = Number(velocityPxPerMs) || 0;
  const threshold = Math.min(84, Math.max(56, Math.round(width * 0.25)));
  if (dist >= threshold) return true;
  return dist >= SWIPE_MIN_VELOCITY_DISTANCE_PX && vel >= SWIPE_COMMIT_VELOCITY_PX_MS;
}

const SWIPE_BLOCKED_SELECTOR = [
  "input",
  "textarea",
  "select",
  "option",
  '[contenteditable="true"]',
  '[data-no-swipe="1"]',
  "pre",
  ".md-pre",
  ".md-pre-wrap",
  ".tool-detail-pre",
  ".wb-file-preview-pre",
  "table",
  ".md-table-wrap",
  ".wb-csv-wrap",
  ".wb-code-editor",
  ".wb-code-wrap",
  ".wb-file-editor",
  ".wb-diff-wrap",
  "#shell-output-view",
  ".shell-terminal-wrap",
  ".pane-resizer",
  ".modal-backdrop",
  ".combo-popover",
  ".rtt-popover",
  ".composer-popover",
  ".skill-popover",
].join(", ");

const SHELL_SCROLL_CONTAINERS = new Set([
  "cockpit-shell",
  "cockpit-body",
  "session-pane",
  "detail-pane",
  "right-pane",
  "timeline-scroll",
  "session-list",
  "wb-scroll",
]);

function hasShellContainerClass(el) {
  if (!el?.classList) return false;
  for (const cls of SHELL_SCROLL_CONTAINERS) {
    if (el.classList.contains(cls)) return true;
  }
  return false;
}

/**
 * Check whether a touch target sits inside a code block, table, editor, input, or horizontally scrollable container.
 */
export function isSwipeBlockedTarget(
  target,
  {
    rootEl = null,
    getStyle = typeof getComputedStyle === "function" ? getComputedStyle : null,
    getSelectionText = typeof window !== "undefined" ? () => window.getSelection?.()?.toString() || "" : () => "",
  } = {}
) {
  if (String(getSelectionText() || "").trim().length > 0) return true;
  if (!target || typeof target !== "object") return false;
  if (typeof target.closest === "function" && target.closest(SWIPE_BLOCKED_SELECTOR)) {
    return true;
  }

  let cur = target;
  while (cur && cur !== rootEl && cur.tagName !== "BODY" && cur.tagName !== "HTML") {
    const tag = String(cur.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "PRE" || tag === "TABLE") {
      return true;
    }
    if (!hasShellContainerClass(cur)) {
      const sw = Number(cur.scrollWidth || 0);
      const cw = Number(cur.clientWidth || 0);
      if (sw > cw + 2 && cw > 0) {
        const overflowX = getStyle ? String(getStyle(cur)?.overflowX || "") : String(cur.style?.overflowX || "");
        if (/(auto|scroll)/i.test(overflowX)) {
          return true;
        }
      }
    }
    cur = cur.parentElement || null;
  }
  return false;
}

/**
 * Compute desired synthetic history layer stack ordered from lowest drawer to highest menu.
 */
export function computeDesiredLayerStack({
  mobileOrTablet = false,
  rightDrawerViewport = false,
  tabletViewport = false,
  rightPanelOpen = false,
  tabletDrawerOpen = false,
  hasModal = false,
  hasMenu = false,
} = {}) {
  const stack = [];
  if (rightDrawerViewport && rightPanelOpen) {
    stack.push(LAYER_TYPES.RIGHT_PANEL);
  } else if (tabletViewport && tabletDrawerOpen) {
    stack.push(LAYER_TYPES.TABLET_DRAWER);
  }
  if (mobileOrTablet) {
    if (hasModal) stack.push(LAYER_TYPES.MODAL);
    if (hasMenu) stack.push(LAYER_TYPES.MENU);
  }
  return stack;
}

function buildLayerHistoryState(baseState, stack, epoch) {
  const base = baseState && typeof baseState === "object" ? { ...baseState } : {};
  const topLayer = stack.length > 0 ? stack[stack.length - 1] : "";
  if (!topLayer) {
    delete base.lmcpLayer;
    delete base.lmcpLayerStack;
    delete base.lmcpLayerDepth;
    delete base.lmcpLayerEpoch;
    return base;
  }
  return {
    ...base,
    lmcpLayer: topLayer,
    lmcpLayerStack: [...stack],
    lmcpLayerDepth: stack.length,
    lmcpLayerEpoch: epoch,
  };
}

function cleanBaseHistoryState(raw) {
  if (!raw || typeof raw !== "object") return {};
  const next = { ...raw };
  delete next.lmcpLayer;
  delete next.lmcpLayerStack;
  delete next.lmcpLayerDepth;
  delete next.lmcpLayerEpoch;
  return next;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isLoopbackHostname(rawHost = "") {
  const host = String(rawHost || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  return false;
}

export function isLanPrivateHostname(rawHost = "") {
  const host = String(rawHost || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host || isLoopbackHostname(host)) return false;
  if (host.endsWith(".local") || host.endsWith(".lan")) return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map((n) => Number(n));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function resolveNetworkLinkRoute({
  hostname = "",
  connectionMode = "",
  isLoopback = null,
  linkRouteOverride = "",
} = {}) {
  const override = String(linkRouteOverride || "").trim().toLowerCase();
  if (override === "p2p" || override === "local" || override === "lan" || override === "relay") {
    return override;
  }
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (host) {
    if (isLoopbackHostname(host)) {
      return isLoopback === false ? "relay" : "local";
    }
    if (isLanPrivateHostname(host)) {
      return isLoopback === false && String(connectionMode || "").toLowerCase() === "relay" ? "relay" : "lan";
    }
    return "relay";
  }
  if (isLoopback === true || String(connectionMode || "").toLowerCase() === "local") {
    return "local";
  }
  return "relay";
}

export function resolveColdDeepLinkTarget({
  route = null,
  sessions = [],
  initialDetail = null,
  canReply = false,
  untitledLabel = "New session",
} = {}) {
  if (!route || !route.engine || !route.sessionId) return null;
  const eng = String(route.engine).trim().toLowerCase();
  const sid = String(route.sessionId).trim();
  if (!eng || !sid) return null;
  const composite = `${eng}:${sid}`;
  const list = Array.isArray(sessions) ? sessions : [];
  const matched =
    list.find((s) => s?.id === composite) ||
    list.find((s) => String(s?.engine || "").toLowerCase() === eng && s?.sessionId === sid) ||
    list.find((s) => s?.id === sid || s?.sessionId === sid) ||
    null;
  const targetId = matched?.id || composite;
  const initialMatches =
    initialDetail &&
    (initialDetail.id === targetId ||
      initialDetail.id === composite ||
      (String(initialDetail.engine || "").toLowerCase() === eng && initialDetail.sessionId === sid))
      ? initialDetail
      : null;
  const effectiveId = initialMatches?.id || targetId;
  const urlSession = matched ||
    initialMatches || {
      id: effectiveId,
      engine: eng,
      sessionId: sid,
      ...(route.deviceId ? { deviceId: route.deviceId } : {}),
    };
  const seedSession = matched
    ? { ...matched, timeline: [] }
    : {
        id: effectiveId,
        engine: eng,
        sessionId: sid,
        ...(route.deviceId ? { deviceId: route.deviceId } : {}),
        title: untitledLabel,
        status: "running",
        canReply: Boolean(canReply),
        timeline: [],
        _coldDeepLinkPending: true,
      };
  return {
    targetId: effectiveId,
    matched,
    initialDetail: initialMatches,
    urlSession,
    seedSession,
    mobileDetailOpen: true,
    needsDirectFetch: !initialMatches,
  };
}

/**
 * Manage synthetic history entries for mobile/tablet layers with re-entrancy lock and coalesced sync.
 */
export function createMobileHistoryController({
  history = typeof window !== "undefined" ? window.history : null,
  getHref = () => (typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : "/remote/chat"),
  getDetailHref = null,
  getPathname = () => (typeof window !== "undefined" ? window.location.pathname : "/remote/chat"),
  getSnapshot = () => ({}),
  getBaseState = () => ({}),
  onCloseMenu = () => false,
  onCloseModal = () => false,
  onCloseDrawer = () => false,
  onRestoreDrawer = () => false,
  onRouteBackToList = () => {},
  onRouteToSession = async () => false,
  epoch = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
  popWaitTimeoutMs = 220,
} = {}) {
  let committedStack = [];
  let suppressedPopCount = 0;
  let popTimeoutId = null;
  let microtaskScheduled = false;
  let pendingRouteOp = null;
  let afterPopReplace = null;
  let queuedSyncAfterPop = false;

  function clearPopWatchdog() {
    if (popTimeoutId !== null) {
      clearTimeout(popTimeoutId);
      popTimeoutId = null;
    }
  }

  function armPopWatchdog() {
    clearPopWatchdog();
    popTimeoutId = setTimeout(() => {
      popTimeoutId = null;
      if (suppressedPopCount > 0) {
        suppressedPopCount = 0;
        const postOp = afterPopReplace;
        afterPopReplace = null;
        if (typeof postOp === "function") postOp();
        if (queuedSyncAfterPop) {
          queuedSyncAfterPop = false;
          flushSyncNow();
        }
      }
    }, popWaitTimeoutMs);
  }

  function getCurrentHrefUrl() {
    return String(getHref() || "/remote/chat");
  }

  function pushDesiredStack(desiredStack, baseState, href) {
    for (let i = committedStack.length; i < desiredStack.length; i += 1) {
      const subStack = desiredStack.slice(0, i + 1);
      try {
        history.pushState(buildLayerHistoryState(baseState, subStack, epoch), "", href);
      } catch {}
    }
    committedStack = [...desiredStack];
  }

  function applyLayerDelta(desiredStack, baseState) {
    if (!history) return;
    const href = getCurrentHrefUrl();
    if (arraysEqual(committedStack, desiredStack)) return;

    if (committedStack.length === desiredStack.length) {
      try {
        history.replaceState(buildLayerHistoryState(baseState, desiredStack, epoch), "", href);
      } catch {}
      committedStack = [...desiredStack];
      return;
    }

    if (committedStack.length < desiredStack.length) {
      const prefixMatches = committedStack.every((layer, idx) => desiredStack[idx] === layer);
      if (!prefixMatches && committedStack.length > 0) {
        const replacedPrefix = desiredStack.slice(0, committedStack.length);
        try {
          history.replaceState(buildLayerHistoryState(baseState, replacedPrefix, epoch), "", href);
        } catch {}
        committedStack = replacedPrefix;
      }
      pushDesiredStack(desiredStack, baseState, href);
      return;
    }

    const delta = committedStack.length - desiredStack.length;
    const targetPrefixMatches = desiredStack.every((layer, idx) => committedStack[idx] === layer);
    committedStack = [...desiredStack];
    suppressedPopCount += 1;
    if (!targetPrefixMatches && desiredStack.length > 0) {
      afterPopReplace = () => {
        try {
          history.replaceState(buildLayerHistoryState(getBaseState(), desiredStack, epoch), "", getCurrentHrefUrl());
        } catch {}
      };
    } else {
      afterPopReplace = null;
    }
    armPopWatchdog();
    try {
      history.go(-delta);
    } catch {
      suppressedPopCount = Math.max(0, suppressedPopCount - 1);
      clearPopWatchdog();
      afterPopReplace = null;
    }
  }

  function flushSyncNow() {
    microtaskScheduled = false;
    if (!history) return;
    if (suppressedPopCount > 0) {
      queuedSyncAfterPop = true;
      return;
    }

    const snap = getSnapshot() || {};
    const desiredStack = computeDesiredLayerStack(snap);
    const baseState = cleanBaseHistoryState(getBaseState());
    const routeOp = pendingRouteOp;
    pendingRouteOp = null;

    if (routeOp?.type === "navigate") {
      const targetPath = String(routeOp.url || "");
      const curPath = String(getPathname() || "");
      const curHist = cleanBaseHistoryState(history.state);
      const fromList = Boolean(curHist?.lmcpList) && !routeOp.replace;
      const nextRouteState = {
        lmcpDetail: routeOp.sessionId,
        lmcpFromList: routeOp.replace ? Boolean(curHist?.lmcpFromList) : fromList,
      };

      if (committedStack.length === 0) {
        const needsStateStamp =
          Boolean(routeOp.replace) &&
          (curHist?.lmcpDetail !== routeOp.sessionId || Boolean(curHist?.lmcpFromList) !== nextRouteState.lmcpFromList);
        if (targetPath && (curPath !== targetPath || needsStateStamp)) {
          const fn = routeOp.replace ? history.replaceState : history.pushState;
          try {
            fn.call(history, nextRouteState, "", targetPath);
          } catch {}
        }
        pushDesiredStack(desiredStack, nextRouteState, targetPath || getCurrentHrefUrl());
        return;
      }

      if (committedStack.length === 1) {
        if (targetPath && curPath !== targetPath) {
          try {
            history.replaceState(nextRouteState, "", targetPath);
          } catch {}
          committedStack = [];
          pushDesiredStack(desiredStack, nextRouteState, targetPath);
          return;
        }
        applyLayerDelta(desiredStack, nextRouteState);
        return;
      }

      const dropCount = committedStack.length - 1;
      committedStack = committedStack.slice(0, 1);
      suppressedPopCount += 1;
      pendingRouteOp = routeOp;
      queuedSyncAfterPop = true;
      armPopWatchdog();
      try {
        history.go(-dropCount);
      } catch {
        suppressedPopCount = Math.max(0, suppressedPopCount - 1);
        clearPopWatchdog();
      }
      return;
    }

    if (routeOp?.type === "back-to-list") {
      const basePath = String(routeOp.basePath || "/remote/chat");
      const curPath = String(getPathname() || "");
      const curHist = cleanBaseHistoryState(history.state);
      const fromList = Boolean(routeOp.fromList ?? curHist?.lmcpFromList);

      if (fromList) {
        const totalSteps = committedStack.length + 1;
        committedStack = [];
        suppressedPopCount += 1;
        afterPopReplace = null;
        armPopWatchdog();
        try {
          history.go(-totalSteps);
        } catch {
          suppressedPopCount = Math.max(0, suppressedPopCount - 1);
          clearPopWatchdog();
        }
        return;
      }

      if (committedStack.length > 0) {
        const dropCount = committedStack.length;
        committedStack = [];
        suppressedPopCount += 1;
        afterPopReplace = () => {
          if (String(getPathname() || "") !== basePath) {
            try {
              history.replaceState({ lmcpList: true }, "", basePath);
            } catch {}
          }
        };
        armPopWatchdog();
        try {
          history.go(-dropCount);
        } catch {
          suppressedPopCount = Math.max(0, suppressedPopCount - 1);
          clearPopWatchdog();
          afterPopReplace = null;
        }
        return;
      }

      if (curPath !== basePath) {
        try {
          history.replaceState({ lmcpList: true }, "", basePath);
        } catch {}
      }
      return;
    }

    applyLayerDelta(desiredStack, baseState);
  }

  function scheduleSync({ routeOp = null, immediate = false } = {}) {
    if (routeOp) {
      pendingRouteOp = routeOp;
    }
    if (immediate) {
      flushSyncNow();
      return;
    }
    if (microtaskScheduled) return;
    microtaskScheduled = true;
    queueMicrotask(() => {
      if (microtaskScheduled) {
        flushSyncNow();
      }
    });
  }

  function restoreSyntheticLayersAbovePop(evState, keepStack) {
    if (!history) return;
    const base = cleanBaseHistoryState(getBaseState());
    const snap = getSnapshot() || {};
    const detailHref = typeof getDetailHref === "function" ? String(getDetailHref() || "") : "";
    const targetHref = (snap.isPhoneDetail && detailHref) || getCurrentHrefUrl();

    if (snap.isPhoneDetail && !evState?.lmcpDetail) {
      try {
        history.pushState(base, "", targetHref);
      } catch {}
    }
    committedStack = [];
    pushDesiredStack(keepStack, base, targetHref);
  }

  async function handlePopstate(ev) {
    if (suppressedPopCount > 0) {
      suppressedPopCount -= 1;
      if (suppressedPopCount === 0) {
        clearPopWatchdog();
        const postOp = afterPopReplace;
        afterPopReplace = null;
        if (typeof postOp === "function") postOp();
        if (queuedSyncAfterPop) {
          queuedSyncAfterPop = false;
          flushSyncNow();
        }
      }
      return { handled: "suppressed" };
    }

    const snap = getSnapshot() || {};
    const evState = ev?.state && typeof ev.state === "object" ? ev.state : null;
    const isCurrentEpoch = Boolean(evState && evState.lmcpLayerEpoch === epoch && Array.isArray(evState.lmcpLayerStack));
    const targetStack = isCurrentEpoch ? [...evState.lmcpLayerStack] : [];

    // Guard non-cancellable active file deletion modal
    if (snap.modalLocked && snap.hasModal) {
      const keep = computeDesiredLayerStack(snap);
      restoreSyntheticLayersAbovePop(evState, keep);
      return { handled: "locked" };
    }

    // Priority 1a: top-level transient menus / popovers
    if (snap.hasMenu && !targetStack.includes(LAYER_TYPES.MENU)) {
      onCloseMenu();
      const afterSnap = getSnapshot() || {};
      const nextDesired = computeDesiredLayerStack(afterSnap);
      if (!isCurrentEpoch && (nextDesired.length > 0 || (afterSnap.isPhoneDetail && !evState?.lmcpDetail))) {
        restoreSyntheticLayersAbovePop(evState, nextDesired);
      } else {
        committedStack = targetStack.filter((l) => nextDesired.includes(l));
        if (!arraysEqual(committedStack, nextDesired)) {
          scheduleSync();
        }
      }
      return { handled: "closed-menu" };
    }

    // Priority 1b: modals & image lightbox
    if (snap.hasModal && !targetStack.includes(LAYER_TYPES.MODAL)) {
      onCloseModal();
      const afterSnap = getSnapshot() || {};
      const nextDesired = computeDesiredLayerStack(afterSnap);
      if (!isCurrentEpoch && (nextDesired.length > 0 || (afterSnap.isPhoneDetail && !evState?.lmcpDetail))) {
        restoreSyntheticLayersAbovePop(evState, nextDesired);
      } else {
        committedStack = targetStack.filter((l) => nextDesired.includes(l));
        if (!arraysEqual(committedStack, nextDesired)) {
          scheduleSync();
        }
      }
      return { handled: "closed-modal" };
    }

    // Priority 2: sidebars / drawers (rightPanelOpen / tabletDrawerOpen)
    const hasDrawer =
      (snap.rightDrawerViewport && snap.rightPanelOpen) || (snap.tabletViewport && snap.tabletDrawerOpen);
    const targetHasDrawer =
      targetStack.includes(LAYER_TYPES.RIGHT_PANEL) || targetStack.includes(LAYER_TYPES.TABLET_DRAWER);
    if (hasDrawer && !targetHasDrawer) {
      onCloseDrawer();
      const afterSnap = getSnapshot() || {};
      const nextDesired = computeDesiredLayerStack(afterSnap);
      if (!isCurrentEpoch && afterSnap.isPhoneDetail && !evState?.lmcpDetail) {
        restoreSyntheticLayersAbovePop(evState, nextDesired);
      } else {
        committedStack = targetStack.filter((l) => nextDesired.includes(l));
      }
      return { handled: "closed-drawer" };
    }

    // Browser Forward into a drawer layer
    if (!hasDrawer && isCurrentEpoch && targetHasDrawer) {
      const targetDrawer = targetStack.find(
        (l) => l === LAYER_TYPES.RIGHT_PANEL || l === LAYER_TYPES.TABLET_DRAWER
      );
      if (targetDrawer && onRestoreDrawer(targetDrawer)) {
        committedStack = [...targetStack];
        return { handled: "restored-drawer" };
      }
    }

    // Browser Forward into an unrecoverable stale modal/menu -> clean stale marker
    if (isCurrentEpoch && !hasDrawer && !snap.hasModal && !snap.hasMenu && targetStack.length > 0) {
      committedStack = [];
      try {
        history.replaceState(cleanBaseHistoryState(evState), "", getCurrentHrefUrl());
      } catch {}
      return { handled: "cleaned-stale-layer" };
    }

    committedStack = [];

    // Priority 3: route navigation between detail sessions or back to session list
    const routeChanged = await onRouteToSession(evState);
    if (routeChanged) {
      return { handled: "route-session" };
    }

    if (snap.phoneViewport && snap.mobileDetailOpen && !evState?.lmcpDetail) {
      onRouteBackToList();
      return { handled: "closed-detail" };
    }

    if (snap.phoneViewport && !snap.mobileDetailOpen && evState?.lmcpDetail) {
      const reopened = await onRouteToSession(evState, { allowSameSelected: true });
      if (reopened) return { handled: "reopened-detail" };
    }

    return { handled: "noop" };
  }

  return {
    epoch,
    scheduleSync,
    flushSyncNow,
    handlePopstate,
    getCommittedStack: () => [...committedStack],
    getSuppressedPopCount: () => suppressedPopCount,
  };
}
