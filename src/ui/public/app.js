import {
  buildPastedSnippet,
  compressImageFileForUpload,
  extractClipboardFiles,
  MAX_CLIENT_ATTACHMENT_BYTES,
  runWithConcurrency,
  shouldCollapsePastedText,
  UPLOAD_CONCURRENCY,
} from "/assets/composer-attachments.js";
import {
  createMobileHistoryController,
  evaluateSwipeDirectionLock,
  IOS_EDGE_GUARD_PX,
  isPointInIosEdgeHotZone,
  isSwipeBlockedTarget,
  resolveColdDeepLinkTarget,
  resolveNetworkLinkRoute,
  resolveSwipeTransitionMode,
  shouldCommitSwipe,
} from "/assets/mobile-nav-helpers.js";
import {
  formatQuotaResetLocalized,
  getUiCopy,
  isPlaceholderModelName,
  localizePlanType,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  localizeQuotaWindowLabel,
  localizeRuntimeStatusText,
  resolveAgentAvailabilityHint,
  resolveTimelineEmptyHint,
  resolveUiLocale,
} from "/assets/copy.js";
import { escHtml as esc, parseFileLink, renderDiffLines, renderMarkdown } from "/assets/markdown.js";
import { buildEnvSafeReplacement, detectPotentialSecret } from "/assets/secret-env-helpers.js";
import {
  enqueueToastItem,
  markToastLeaving,
  MAX_TOAST_COUNT,
  removeToastItem,
  resolveToastDuration,
  TOAST_EXIT_ANIM_MS,
} from "/assets/toast-queue.js";
import { createBrowserWebRtcP2pClient } from "/assets/webrtc-p2p.js";
import {
  captureTimelineReadingAnchor,
  getReadingAnchor as getStoredReadingAnchor,
  getWorkspaceProjectContext as getStoredWorkspaceProjectContext,
  loadReadingAnchorsMap,
  loadWorkspaceContextsMap,
  resolveWorkspaceContextKey,
  restoreTimelineReadingPosition,
  setReadingAnchor as setStoredReadingAnchor,
  updateWorkspaceProjectContext as updateStoredWorkspaceProjectContext,
} from "/assets/session-context-helpers.js";
import {
  formatAskReplyText,
  renderInboundCollabMarkup,
  renderPendingAskCardMarkup,
  renderProcessGroupMarkup as renderProcessGroupTurnMarkup,
  renderSessionCollabBadge,
  renderTimelineRunningBarMarkup,
  resolveRunningPhaseInfo,
} from "/assets/turn-timeline.js";

let workspaceKitMod = null;
let workspaceKitPromise = null;
let highlightRefreshQueued = false;

function scheduleLazyHighlightRefresh() {
  if (highlightRefreshQueued || workspaceKitMod) return;
  highlightRefreshQueued = true;
  void ensureWorkspaceKit().catch(() => {
    highlightRefreshQueued = false;
  });
}

globalThis.__lmcpRequestHighlightRefresh = scheduleLazyHighlightRefresh;

async function ensureWorkspaceKit() {
  if (workspaceKitMod) return workspaceKitMod;
  if (!workspaceKitPromise) {
    workspaceKitPromise = import("/assets/workspace-kit.js")
      .then((mod) => {
        workspaceKitMod = mod;
        if (typeof mod?.highlightCode === "function") {
          globalThis.__lmcpHighlightCode = mod.highlightCode;
        }
        if (highlightRefreshQueued) {
          highlightRefreshQueued = false;
          let invalidated = false;
          for (const [k, v] of markdownHtmlCache.entries()) {
            if (typeof v === "string" && v.includes('<pre class="md-pre">')) {
              markdownHtmlCache.delete(k);
              invalidated = true;
            }
          }
          if (invalidated && typeof patchLiveRegions === "function" && state.activeDetail) {
            patchLiveRegions({ forceTimeline: true });
          }
        }
        return mod;
      })
      .catch((err) => {
        workspaceKitPromise = null;
        highlightRefreshQueued = false;
        throw err;
      });
  }
  return workspaceKitPromise;
}

function wkDisposeMedia(openFile) {
  workspaceKitMod?.disposeWorkspaceMediaState?.(openFile);
}

function wkEntryIcon(ent) {
  if (workspaceKitMod?.renderWorkspaceEntryIcon) {
    return workspaceKitMod.renderWorkspaceEntryIcon(ent, ICONS);
  }
  return ent?.kind === "dir" ? ICONS.folder : ICONS.fileText;
}

let UI_COPY = getUiCopy(localStorage.getItem("lmcp_ui_lang") || "auto");

const ICON_ATTR = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

const ICONS = {
  terminal: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>`,
  plus: `<svg width="15" height="15" ${ICON_ATTR}><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  monitor: `<svg width="15" height="15" ${ICON_ATTR}><rect width="20" height="14" x="2" y="3" rx="2"></rect><line x1="8" x2="16" y1="21" y2="21"></line><line x1="12" x2="12" y1="17" y2="21"></line></svg>`,
  sun: `<svg width="15" height="15" ${ICON_ATTR}><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path></svg>`,
  moon: `<svg width="15" height="15" ${ICON_ATTR}><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"></path></svg>`,
  back: `<svg width="15" height="15" ${ICON_ATTR}><polyline points="15 18 9 12 15 6"></polyline></svg>`,
  sidebar: `<svg width="15" height="15" ${ICON_ATTR}><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="9" y1="4" x2="9" y2="20"></line></svg>`,
  stop: `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="1.5"></rect></svg>`,
  eraser: `<svg width="14" height="14" ${ICON_ATTR}><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"></path><path d="M22 21H7"></path><path d="m5 11 9 9"></path></svg>`,
  shield: `<svg width="15" height="15" ${ICON_ATTR}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>`,
  logout: `<svg width="15" height="15" ${ICON_ATTR}><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>`,
  close: `<svg width="15" height="15" ${ICON_ATTR}><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
  search: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`,
  chevronRight: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 18 15 12 9 6"></polyline></svg>`,
  arrowDown: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>`,
  copy: `<svg width="13" height="13" ${ICON_ATTR}><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
  think: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`,
  layers: `<svg width="14" height="14" ${ICON_ATTR}><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>`,
  fileRead: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`,
  fileEdit: `<svg width="14" height="14" ${ICON_ATTR}><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>`,
  globe: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`,
  agent: `<svg width="14" height="14" ${ICON_ATTR}><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect></svg>`,
  plan: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
  question: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`,
  tool: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>`,
  chevronDown: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="6 9 12 15 18 9"></polyline></svg>`,
  panelRight: `<svg width="15" height="15" ${ICON_ATTR}><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="15" y1="4" x2="15" y2="20"></line></svg>`,
  folder: `<svg width="14" height="14" ${ICON_ATTR}><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`,
  gitBranch: `<svg width="14" height="14" ${ICON_ATTR}><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path></svg>`,
  download: `<svg width="14" height="14" ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  quote: `<svg width="13" height="13" ${ICON_ATTR}><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"></path><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"></path></svg>`,
  sparkles: `<svg width="13" height="13" ${ICON_ATTR}><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"></path></svg>`,
  target: `<svg width="13" height="13" ${ICON_ATTR}><circle cx="12" cy="12" r="9"></circle><circle cx="12" cy="12" r="5"></circle><circle cx="12" cy="12" r="1"></circle></svg>`,
  refresh: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`,
  arrowUp: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>`,
  trash: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path></svg>`,
  check: `<svg width="12" height="12" ${ICON_ATTR}><polyline points="20 6 9 17 4 12"></polyline></svg>`,
  gauge: `<svg width="15" height="15" ${ICON_ATTR}><path d="M12 14l4-4"></path><path d="M3.34 19a10 10 0 1 1 17.32 0"></path></svg>`,
  cpu: `<svg width="13" height="13" ${ICON_ATTR}><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M15 2v2M9 2v2M15 20v2M9 20v2M2 9h2M2 15h2M20 9h2M20 15h2"></path></svg>`,
  sliders: `<svg width="13" height="13" ${ICON_ATTR}><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>`,
  image: `<svg width="13" height="13" ${ICON_ATTR}><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  eyeOff: `<svg width="13" height="13" ${ICON_ATTR}><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`,
  eye: `<svg width="13" height="13" ${ICON_ATTR}><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`,
  key: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="7.5" cy="15.5" r="5.5"></circle><path d="m21 2-9.6 9.6"></path><path d="m15.5 7.5 3 3L22 7l-3-3"></path></svg>`,
  loader: `<svg width="14" height="14" ${ICON_ATTR}><line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line></svg>`,
  upload: `<svg width="14" height="14" ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>`,
  atSign: `<svg width="14" height="14" ${ICON_ATTR}><circle cx="12" cy="12" r="4"></circle><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"></path></svg>`,
  fileText: `<svg width="13" height="13" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`,
  paperclip: `<svg width="13" height="13" ${ICON_ATTR}><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg>`,
  pause: `<svg width="13" height="13" ${ICON_ATTR}><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`,
  play: `<svg width="13" height="13" ${ICON_ATTR}><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`,
  filePlus: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="12" y1="18" x2="12" y2="12"></line><line x1="9" y1="15" x2="15" y2="15"></line></svg>`,
  folderPlus: `<svg width="14" height="14" ${ICON_ATTR}><path d="M12 10v6"></path><path d="M9 13h6"></path><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path></svg>`,
  checkSquare: `<svg width="14" height="14" ${ICON_ATTR}><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>`,
  moreHorizontal: `<svg width="15" height="15" ${ICON_ATTR}><circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle></svg>`,
  activity: `<svg width="13" height="13" ${ICON_ATTR}><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg>`,
};

const mqPhone = window.matchMedia("(max-width: 639px)");
const mqTablet = window.matchMedia("(min-width: 640px) and (max-width: 959px)");
const mqNarrow = window.matchMedia("(min-width: 960px) and (max-width: 1279px)");
const mqUltrawide = window.matchMedia("(min-width: 1920px)");
const mqShortLandscape = window.matchMedia("(max-height: 540px) and (pointer: coarse)");
const mqDark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
const THEME_ORDER = ["auto", "light", "dark"];
const THEME_STORAGE_KEY = "lmcp_ui_theme";

function normalizeThemeMode(raw) {
  return THEME_ORDER.includes(raw) ? raw : "auto";
}

function readStoredTheme() {
  try {
    return normalizeThemeMode(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

function isPhoneViewport() {
  return mqPhone.matches;
}

function isTabletViewport() {
  return mqTablet.matches;
}

function isDrawerRightViewport() {
  return mqPhone.matches || mqTablet.matches || mqNarrow.matches;
}

const STICKY_BOTTOM_THRESHOLD = 52;
const LEFT_W_STORAGE_KEY = "lmcp_ui_left_w";
const RIGHT_W_STORAGE_KEY = "lmcp_ui_right_w";
const SEAM_MIGRATION_KEY = "lmcp_ui_seam_w_v2";

function readStoredWidth(key) {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

try {
  if (!localStorage.getItem(SEAM_MIGRATION_KEY)) {
    const legacyRight = readStoredWidth(RIGHT_W_STORAGE_KEY);
    if (legacyRight === 403 || legacyRight === 539) {
      localStorage.removeItem(RIGHT_W_STORAGE_KEY);
    }
    localStorage.setItem(SEAM_MIGRATION_KEY, "1");
  }
} catch {}

const MOD_BTN_W = 128;
const MOD_GRID_GAP = 8;
const PANE_RESIZER_W = 8;
const ALIGNED_RIGHT_DEFAULT = MOD_BTN_W * 3 + MOD_GRID_GAP * 2 + 16;

function getPaneTierBounds() {
  const vw = window.innerWidth || 1440;
  if (vw >= 1920) {
    return {
      leftDefault: 360,
      leftMin: 240,
      leftMax: Math.min(520, Math.floor(vw * 0.28)),
      rightDefault: MOD_BTN_W * 3 + MOD_GRID_GAP * 2 + 24,
      rightMin: MOD_BTN_W * 2 + MOD_GRID_GAP + 24,
      rightMax: Math.min(920, Math.floor(vw * 0.44)),
      minCenter: 540,
      rightIsOverlay: false,
    };
  }
  if (vw >= 960 && vw <= 1279) {
    return {
      leftDefault: 300,
      leftMin: 220,
      leftMax: Math.min(360, Math.floor(vw * 0.36)),
      rightDefault: 480,
      rightMin: 320,
      rightMax: Math.min(580, Math.floor(vw * 0.56)),
      minCenter: 460,
      rightIsOverlay: true,
    };
  }
  return {
    leftDefault: 308,
    leftMin: 220,
    leftMax: 440,
    rightDefault: ALIGNED_RIGHT_DEFAULT,
    rightMin: MOD_BTN_W * 2 + MOD_GRID_GAP + 16,
    rightMax: 696,
    minCenter: 480,
    rightIsOverlay: vw < 1280,
  };
}

function getEffectivePaneWidths() {
  const bounds = getPaneTierBounds();
  const vw = window.innerWidth || 1440;
  let left = Math.max(bounds.leftMin, Math.min(bounds.leftMax, state.leftWidth ?? bounds.leftDefault));
  let right = Math.max(bounds.rightMin, Math.min(bounds.rightMax, state.rightWidth ?? bounds.rightDefault));

  if (vw >= 960) {
    const leftActive = !state.pcSidebarCollapsed;
    const rightInline = state.rightPanelOpen && !bounds.rightIsOverlay;
    const resizerBudget = (leftActive ? PANE_RESIZER_W : 0) + (rightInline ? PANE_RESIZER_W : 0);
    const maxCombined = Math.max(220, vw - resizerBudget - bounds.minCenter);

    if (leftActive && rightInline) {
      if (left + right > maxCombined) {
        const minSum = bounds.leftMin + bounds.rightMin;
        if (maxCombined <= minSum) {
          left = bounds.leftMin;
          right = Math.max(bounds.rightMin, maxCombined - left);
        } else {
          const extraAvail = maxCombined - minSum;
          const extraLeft = Math.max(0, left - bounds.leftMin);
          const extraRight = Math.max(0, right - bounds.rightMin);
          const extraSum = extraLeft + extraRight || 1;
          left = Math.round(bounds.leftMin + (extraAvail * extraLeft) / extraSum);
          right = Math.max(bounds.rightMin, maxCombined - left);
        }
      }
    } else if (leftActive) {
      left = Math.max(bounds.leftMin, Math.min(left, maxCombined));
    } else if (rightInline) {
      right = Math.max(bounds.rightMin, Math.min(right, maxCombined));
    }
  }
  return { left, right, bounds };
}

function syncPaneDensityClasses(bodyEl, left, right, bounds) {
  if (!bodyEl) return;
  const vw = window.innerWidth || 1440;
  const isDesktopGrid = vw >= 960;
  const leftCompact = isDesktopGrid && !state.pcSidebarCollapsed && left < 324;
  const leftTight = isDesktopGrid && !state.pcSidebarCollapsed && left < 296;
  const rightInline = isDesktopGrid && state.rightPanelOpen && !bounds?.rightIsOverlay;
  const rightCompact = rightInline && right < 350;
  const usedLeft = isDesktopGrid && !state.pcSidebarCollapsed ? left + PANE_RESIZER_W : 0;
  const usedRight = rightInline ? right + PANE_RESIZER_W : 0;
  const centerW = vw - usedLeft - usedRight;
  const centerCompact = isDesktopGrid && centerW < 560;
  bodyEl.classList.toggle("is-left-compact", leftCompact);
  bodyEl.classList.toggle("is-left-tight", leftTight);
  bodyEl.classList.toggle("is-right-compact", rightCompact);
  bodyEl.classList.toggle("is-center-compact", centerCompact);
}

function applyEffectivePaneWidths() {
  const bodyEl = document.querySelector(".cockpit-body");
  if (!bodyEl) return;
  const { left, right, bounds } = getEffectivePaneWidths();
  bodyEl.style.setProperty("--left-w", `${left}px`);
  bodyEl.style.setProperty("--right-w", `${right}px`);
  syncPaneDensityClasses(bodyEl, left, right, bounds);
}

const PANE_SNAP_BTN_THRESHOLD = 18;
const PANE_SNAP_LANDMARK_THRESHOLD = 14;
const PANE_SNAP_SYMMETRIC_THRESHOLD = 12;

function dedupePaneSnapTargets(rawTargets, minVal, maxVal) {
  const sorted = rawTargets
    .filter((t) => Number.isFinite(t.width) && t.width >= minVal && t.width <= maxVal)
    .sort((a, b) => a.priority - b.priority || a.width - b.width);
  const kept = [];
  for (const item of sorted) {
    if (kept.some((k) => Math.abs(k.width - item.width) < 16)) continue;
    kept.push(item);
  }
  return kept;
}

function collectPaneSnapTargets({ side, vw, bounds, effLeft, effRight, maxLeft, maxRight }) {
  const targets = [];

  if (side === "right") {
    const topbarBtns = Array.from(document.querySelectorAll(".topbar-actions .btn")).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    for (const btn of topbarBtns) {
      const r = btn.getBoundingClientRect();
      // Right-pane starts flush with r.left; 8px resizer fills exact --grid-gap so [工作区] aligns with previous button's right AND [文件] aligns with r.left simultaneously!
      const alignedW = Math.round(vw - r.left);
      targets.push({
        width: alignedW,
        guideX: Math.round(r.left - PANE_RESIZER_W / 2),
        threshold: PANE_SNAP_BTN_THRESHOLD,
        priority: 1,
        kind: "topbar-btn",
      });
    }
    targets.push({
      width: bounds.rightDefault,
      guideX: Math.round(vw - bounds.rightDefault - PANE_RESIZER_W / 2),
      threshold: PANE_SNAP_BTN_THRESHOLD,
      priority: 1,
      kind: "default",
    });
    if (!state.pcSidebarCollapsed) {
      targets.push({
        width: effLeft,
        guideX: Math.round(vw - effLeft - PANE_RESIZER_W / 2),
        threshold: PANE_SNAP_SYMMETRIC_THRESHOLD,
        priority: 2,
        symmetric: true,
        kind: "symmetric",
      });
    }
    return dedupePaneSnapTargets(targets, bounds.rightMin, maxRight);
  }

  // Left pane: snap to topbar brand/code/server landmarks, right-pane symmetry, and tier default
  const brandGroup = document.querySelector(".topbar .brand-group");
  const brandGap = brandGroup ? parseFloat(getComputedStyle(brandGroup).columnGap || getComputedStyle(brandGroup).gap) || 9 : 9;
  const landmarkSelectors = [".topbar .brand-home-link", ".topbar .brand-code", ".topbar .server-name"];
  for (const sel of landmarkSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const gapCenterX = r.right + brandGap / 2;
      targets.push({
        width: Math.round(gapCenterX - PANE_RESIZER_W / 2),
        guideX: Math.round(gapCenterX),
        threshold: PANE_SNAP_LANDMARK_THRESHOLD,
        priority: 1,
        kind: "topbar-landmark",
      });
    }
  }
  if (state.rightPanelOpen && !bounds.rightIsOverlay) {
    targets.push({
      width: effRight,
      guideX: Math.round(effRight + PANE_RESIZER_W / 2),
      threshold: PANE_SNAP_LANDMARK_THRESHOLD,
      priority: 2,
      symmetric: true,
      kind: "symmetric",
    });
  }
  targets.push({
    width: bounds.leftDefault,
    guideX: Math.round(bounds.leftDefault + PANE_RESIZER_W / 2),
    threshold: PANE_SNAP_SYMMETRIC_THRESHOLD,
    priority: 3,
    kind: "default",
  });
  return dedupePaneSnapTargets(targets, bounds.leftMin, maxLeft);
}

function findPaneSnapHit(rawWidth, targets, { bypass = false } = {}) {
  if (bypass || !Array.isArray(targets) || targets.length === 0) return null;
  let best = null;
  let bestDist = Infinity;
  for (const t of targets) {
    const dist = Math.abs(rawWidth - t.width);
    if (dist <= t.threshold && (dist < bestDist || (dist === bestDist && t.priority < best.priority))) {
      best = t;
      bestDist = dist;
    }
  }
  return best;
}

function showPaneSnapGuide(guideX) {
  let el = document.getElementById("pane-snap-guide");
  if (!el) {
    el = document.createElement("div");
    el.id = "pane-snap-guide";
    el.className = "pane-snap-guide";
    el.setAttribute("aria-hidden", "true");
    document.body.appendChild(el);
  }
  el.style.left = `${Math.round(guideX)}px`;
  el.hidden = false;
}

function hidePaneSnapGuide() {
  const el = document.getElementById("pane-snap-guide");
  if (el) el.remove();
}

const MAX_DETAIL_CACHE = 120;
const DEFAULT_DETAIL_LIMIT = 15;
const MAX_MD_CACHE = 800;
const MODEL_PREFS_KEY = "lmcp_ui_model_prefs";
const EFFORT_PREFS_KEY = "lmcp_ui_effort_prefs";
const HIDDEN_SESSIONS_KEY = "lmcp_ui_hidden_sessions";

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function loadHiddenSessionSet() {
  const arr = readJsonStorage(HIDDEN_SESSIONS_KEY, []);
  return new Set(Array.isArray(arr) ? arr.map((x) => String(x || "")).filter(Boolean) : []);
}

const TOGGLED_GROUPS_STORAGE_KEY = "lmcp_ui_toggled_groups";

function normalizeRightTab(raw) {
  return raw === "diff" || raw === "shell" ? raw : "files";
}

function getSafeSessionStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getSafeLocalStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function loadUserToggledGroups() {
  const map = new Map();
  try {
    const raw = sessionStorage.getItem(TOGGLED_GROUPS_STORAGE_KEY);
    if (!raw) return map;
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return map;
    for (const pair of entries.slice(-120)) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && pair[1] && typeof pair[1] === "object") {
        map.set(pair[0], { open: Boolean(pair[1].open), updatedAt: Number(pair[1].updatedAt || 0) });
      }
    }
  } catch {}
  return map;
}

function saveUserToggledGroups(map) {
  try {
    const entries = Array.from(map.entries()).slice(-120);
    sessionStorage.setItem(TOGGLED_GROUPS_STORAGE_KEY, JSON.stringify(entries));
  } catch {}
}

const state = {
  booting: true,
  authenticated: false,
  theme: readStoredTheme(),
  langPref: localStorage.getItem("lmcp_ui_lang") || "",
  serverLanguage: "auto",
  serverName: "",
  deviceId: "",
  connectionMode: "tunnel",
  isLoopback: null,
  allowedRoots: [],
  capabilities: {},
  engines: [],
  modelsByEngine: {},
  projects: [],
  sessions: [],
  stats: null,
  hasMore: false,
  nextOffset: 0,
  listLoading: false,
  listFetching: false,
  loadingMore: false,
  loadingProjectKey: "",
  visibleRecentLimit: 40,
  visibleProjectGroupLimit: 20,
  sessionListScrollTop: 0,
  mobileFilterExpanded: false,
  mobileTopMenuOpen: false,
  rttPopoverOpen: false,
  rttPopoverOrigin: "",
  transportState: "idle",
  transportMode: "ws",
  transportClientId: "",
  netStats: {
    lastRttMs: null,
    avgRttMs: null,
    probeMedianMs: null,
    probing: false,
    consecutiveFailures: 0,
    disconnectedSince: 0,
    showOfflineAlert: false,
    online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
    lastMeasuredAt: 0,
    transportMode: "ws",
    linkRoute: "",
    routeType: "relay",
    p2pActive: false,
    p2pState: "idle",
    p2pUpgradeCount: 0,
    p2pDowngradeCount: 0,
    p2pRpcCount: 0,
    p2pEventCount: 0,
    p2pPeerId: "",
    p2pPair: null,
    wsOpenCount: 0,
    sseOpenCount: 0,
    reconnectCount: 0,
    subscribeCount: 0,
  },
  loadingDetailFor: "",
  showDetailSkeleton: "",
  loadingOlderFor: "",
  olderErrorFor: "",
  olderErrorMsg: "",
  lastOlderLoadAt: 0,
  pagedSessions: new Set(),
  sessionView: localStorage.getItem("lmcp_ui_session_view") || "projects",
  expandedProjects: new Map(), // projectKey -> boolean
  projectItemWindow: new Map(), // projectKey -> visible cap
  anchoredProjectOrder: [],
  listRefreshPaused: false,
  listHovering: false,
  listPointerDown: false,
  listScrollFrozenUntil: 0,
  pendingListPatch: false,
  pendingListSnapshot: null,
  editingSessionId: "",
  editingSessionScope: "",
  editingSessionDraft: "",
  renamingSession: false,
  engineFilters: [],
  projectFilters: [],
  engineFilter: "all",
  projectFilter: "all",
  runningOnly: false,
  searchQuery: "",
  batchMode: false,
  selectedBatchIds: new Set(),
  lastBatchAnchorId: "",
  hiddenSessionIds: loadHiddenSessionSet(),
  selectedId: "",
  pendingRoute: null,
  enteredDetailFromList: false,
  mobileDetailOpen: false,
  tabletDrawerOpen: false,
  pcSidebarCollapsed: false,
  leftWidth: readStoredWidth(LEFT_W_STORAGE_KEY),
  rightWidth: readStoredWidth(RIGHT_W_STORAGE_KEY),
  rightPanelOpen: localStorage.getItem("lmcp_ui_right_open") === "1",
  rightTab: normalizeRightTab(localStorage.getItem("lmcp_ui_right_tab") || "files"),
  openCombo: "",
  openComboFromPlus: false,
  comboQuery: "",
  mentionCwd: "",
  mentionSub: "",
  mentionEntries: [],
  mentionLoading: false,
  mentionError: "",
  skills: [],
  skillsLoaded: false,
  selectedSkillsBySession: new Map(),
  selectedCapabilitiesBySession: new Map(),
  selectedPresetsBySession: new Map(),
  selectedAskOptionsBySession: new Map(),
  attachmentsBySession: new Map(),
  pastedSnippetsBySession: new Map(),
  ringPopoverOpen: false,
  ringPopoverPinned: false,
  modelByEngine: readJsonStorage(MODEL_PREFS_KEY, {}),
  effortByEngine: readJsonStorage(EFFORT_PREFS_KEY, {}),
  modelsAutoRefreshed: false,
  activeDetail: null,
  stickyBottom: true,
  userToggledGroups: loadUserToggledGroups(), // gKey -> { open, updatedAt }
  expandedStepDetails: new Set(), // stepKey
  stepDetailCache: new Map(), // `${sessionId}::${stepId}` -> { loading, error, data }
  expandedCodeBlocks: new Set(), // blockKey
  draftBySession: new Map(),
  sending: false,
  stopping: false,
  filesCwd: "",
  filesSub: "",
  filesProjectKey: "",
  filesEntries: [],
  filesLoading: false,
  filesRefreshingSilent: false,
  filesLastLoadedAt: 0,
  filesError: "",
  filesCreatingKind: "",
  filesCreateDraft: "",
  filesCreateBusy: false,
  filesCreateError: "",
  filesSelectMode: false,
  filesSelectedPaths: new Set(),
  filesLastSelectAnchor: "",
  filesDeleteModal: null,
  openFile: null,
  fileViewMode: "preview",
  openFileHighlight: null,
  pendingRightScroll: null,
  fileEditing: false,
  fileDraft: "",
  fileSaving: false,
  diffCwd: "",
  diffData: null,
  diffLoading: false,
  diffError: "",
  shells: [],
  activeShellId: "",
  shellChunksById: new Map(),
  shellSeqById: new Map(),
  shellHistory: [],
  shellHistoryIdx: -1,
  shellCmdDraft: "",
  shellCursorPos: 0,
  shellComposingText: "",
  shellCompletions: null,
  shellLoading: false,
  quoteText: "",
  showCreateModal: false,
  creating: false,
  createEngine: "",
  createCwd: "",
  createModel: "",
  createEffort: "",
  createPrompt: "",
  showProjectModal: false,
  creatingProject: false,
  projectNameInput: "",
  projectParentDir: "",
  projectGitInit: true,
  showPermsModal: false,
  showQuotaModal: false,
  quotaLoading: false,
  quotaError: "",
  quotaData: null,
  dismissedSecretHashesBySession: new Map(),
  showEnvSecretModal: false,
  envSecretKey: "",
  envSecretValue: "",
  envSecretVisible: false,
  envSecretSaving: false,
  envSecretDetected: null,
  lightboxImage: null,
  updateStatus: null,
  modelsLoading: false,
  uiUpdatePending: false,
  uiUpdateAutoReloading: false,
  toasts: [],
};

const detailCache = new Map();
const markdownHtmlCache = new Map();
const inflightPrefetch = new Set();
const inflightPrefetchPromises = new Map();
const prefetchCooldown = new Map();
const readingAnchorMemMap = loadReadingAnchorsMap(getSafeSessionStorage());
const workspaceContextMemMap = loadWorkspaceContextsMap(getSafeLocalStorage());

let liveWs = null;
let liveSse = null;
let liveMode = "ws";
let liveWebRtcEnabled = true;
let liveWebRtcIceServers = [];
let liveWebRtcUpgradeTimer = null;
let wsSupported = typeof WebSocket === "function";
let wsEverOpened = false;
let wsConsecutiveOpenFailures = 0;
let liveHadConnectedOnce = false;
let liveReconnectAttempts = 0;
let liveReconnectTimer = null;
let liveWatchdogTimer = null;
let livePingTimer = null;
let liveInitialPingTimer = null;
let graceAlertTimer = null;
let liveLastMessageAt = 0;
let liveSubscribed = { sessionId: "", terminalId: "", workspaceCwd: "" };
const pendingWsPings = new Map();
let wsPingSeq = 0;
let sseClientId = "";
let lastFocusSyncAt = 0;
let postSendFallbackTimer = null;
let pendingSelectionDeltaDetail = null;
let listLoadSeq = 0;
let detailLoadSeq = 0;
let detailAbort = null;
let olderAbort = null;
let activePrefetchCtl = null;
let activePrefetchId = "";
let detailSkeletonTimer = null;
let prefetchTimer = null;
let listSentinelObserver = null;
let anchorPersistTimer = null;
let rightScrollPersistTimer = null;
let filterRefreshTimer = null;
let quoteDebounceTimer = null;
let searchDebounceTimer = null;
let ringHoverTimer = null;
let composerDragDepth = 0;

function hashTextFnv1a(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}:${s.length}`;
}

function getDetailCache(sessionId) {
  if (!sessionId || !detailCache.has(sessionId)) return null;
  const entry = detailCache.get(sessionId);
  detailCache.delete(sessionId);
  detailCache.set(sessionId, entry);
  return entry;
}

function putDetailCache(sessionId, patch = {}) {
  if (!sessionId) return null;
  const savedAnchor = getStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId);
  const prev = detailCache.get(sessionId) || {
    session: null,
    scrollTop: savedAnchor?.scrollTop ?? null,
    stickyBottom: savedAnchor ? savedAnchor.stickyBottom !== false : true,
    anchorKey: savedAnchor?.anchorKey || "",
    anchorOffset: savedAnchor?.anchorOffset || 0,
  };
  const next = {
    session: patch.session !== undefined ? patch.session : prev.session,
    scrollTop: patch.scrollTop !== undefined ? patch.scrollTop : prev.scrollTop,
    stickyBottom: patch.stickyBottom !== undefined ? patch.stickyBottom : prev.stickyBottom,
    anchorKey: patch.anchorKey !== undefined ? patch.anchorKey : prev.anchorKey,
    anchorOffset: patch.anchorOffset !== undefined ? patch.anchorOffset : prev.anchorOffset,
  };
  detailCache.delete(sessionId);
  detailCache.set(sessionId, next);
  while (detailCache.size > MAX_DETAIL_CACHE) {
    const oldestKey = detailCache.keys().next().value;
    if (oldestKey) detailCache.delete(oldestKey);
    else break;
  }
  return next;
}

function getSessionReadingAnchor(sessionId) {
  if (!sessionId) return null;
  const stored = getStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId);
  const cached = detailCache.get(sessionId);
  if (cached && (cached.scrollTop !== null || cached.anchorKey || cached.stickyBottom === false)) {
    return {
      scrollTop: Number(cached.scrollTop ?? stored?.scrollTop ?? 0) || 0,
      stickyBottom: cached.stickyBottom !== false,
      anchorKey: cached.anchorKey || stored?.anchorKey || "",
      anchorOffset: Number(cached.anchorOffset ?? stored?.anchorOffset ?? 0) || 0,
    };
  }
  return stored;
}

function persistSessionReadingAnchor(sessionId, anchorPatch = {}) {
  if (!sessionId) return null;
  const saved = setStoredReadingAnchor(getSafeSessionStorage(), readingAnchorMemMap, sessionId, anchorPatch);
  if (saved) {
    putDetailCache(sessionId, {
      scrollTop: saved.scrollTop,
      stickyBottom: saved.stickyBottom,
      anchorKey: saved.anchorKey,
      anchorOffset: saved.anchorOffset,
    });
  }
  return saved;
}

function hasRenderedTimelineItems(tl, sessionId) {
  if (!tl || !sessionId) return false;
  if (state.activeDetail?.id !== sessionId) return false;
  if (!Array.isArray(state.activeDetail.timeline) || state.activeDetail.timeline.length === 0) return false;
  const inner = tl.querySelector(".timeline-inner");
  return Boolean(inner && inner.dataset.sessionId === sessionId);
}

function captureAndPersistActiveTimelineAnchor() {
  const sid = state.selectedId;
  const tl = document.getElementById("timeline-region");
  if (!hasRenderedTimelineItems(tl, sid)) return null;
  const anchor = captureTimelineReadingAnchor(tl, { stickyBottom: state.stickyBottom });
  return persistSessionReadingAnchor(sid, anchor);
}

function renderTurnMarkdownCached(detailId, item) {
  const copyLbl = UI_COPY.session.copyCode || "";
  const seqKey = item?.seq !== undefined && item?.seq !== null ? String(item.seq) : "";
  const key = `${detailId}|${seqKey}|${item?.kind || ""}|${copyLbl}|${hashTextFnv1a(item?.text || "")}`;
  if (markdownHtmlCache.has(key)) {
    const html = markdownHtmlCache.get(key);
    markdownHtmlCache.delete(key);
    markdownHtmlCache.set(key, html);
    return html;
  }
  const html = renderMarkdown(item?.text || "", { copyCodeLabel: copyLbl });
  markdownHtmlCache.set(key, html);
  while (markdownHtmlCache.size > MAX_MD_CACHE) {
    const oldestKey = markdownHtmlCache.keys().next().value;
    if (oldestKey) markdownHtmlCache.delete(oldestKey);
    else break;
  }
  return html;
}

function isAllEnginesSelected() {
  return !Array.isArray(state.engineFilters) || state.engineFilters.length === 0;
}

function isAllProjectsSelected() {
  return !Array.isArray(state.projectFilters) || state.projectFilters.length === 0;
}

function syncLegacyFilterMirrors() {
  state.engineFilter = state.engineFilters.length === 1 ? state.engineFilters[0] : "all";
  state.projectFilter = state.projectFilters.length === 1 ? state.projectFilters[0] : "all";
}

function getSavedModelPref(engine) {
  if (!engine) return "";
  return String(state.modelByEngine?.[engine] || "").trim();
}

function setSavedModelPref(engine, model) {
  if (!engine) return;
  const val = String(model || "").trim();
  const next = { ...(state.modelByEngine || {}) };
  if (val) next[engine] = val;
  else delete next[engine];
  state.modelByEngine = next;
  writeJsonStorage(MODEL_PREFS_KEY, next);
}

function getSavedEffortPref(engine) {
  if (!engine) return "";
  return String(state.effortByEngine?.[engine] || "").trim();
}

function setSavedEffortPref(engine, effort) {
  if (!engine) return;
  const val = String(effort || "").trim();
  const next = { ...(state.effortByEngine || {}) };
  if (val) next[engine] = val;
  else delete next[engine];
  state.effortByEngine = next;
  writeJsonStorage(EFFORT_PREFS_KEY, next);
}

function resolveEngineCatalog(engine) {
  return state.modelsByEngine?.[engine] || null;
}

function resolveModelOptionsForEngine(engine) {
  const cat = resolveEngineCatalog(engine);
  return Array.isArray(cat?.models) ? cat.models : [];
}

const ANTIGRAVITY_PLACEHOLDER_META = {
  MODEL_PLACEHOLDER_M532: { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M535: { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M533: { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M534: { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M427: { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M437: { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M438: { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M525: { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M528: { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M526: { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M527: { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", efforts: ["low", "medium", "high", "xhigh"] },
  MODEL_PLACEHOLDER_M537: { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
  MODEL_PLACEHOLDER_M667: { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", efforts: [] },
  MODEL_PLACEHOLDER_M681: { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)", efforts: [] },
  MODEL_PLACEHOLDER_M400: { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M401: { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M402: { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M403: { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M404: { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)", efforts: ["low", "medium", "high"] },
  MODEL_PLACEHOLDER_M405: { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)", efforts: ["low", "medium", "high"] },
};

function normalizeModelIdForCatalog(engine, modelId) {
  const clean = String(modelId || "").trim();
  if (!clean) return "";
  if (engine === "antigravity") {
    const ph = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()];
    if (ph?.id) return ph.id;
    return clean.replace(/-tiered-/gi, "-");
  }
  return clean;
}

function splitModelFamilyForCatalog(modelId) {
  const clean = String(modelId || "").trim().toLowerCase().replace(/-tiered-/gi, "-");
  const m = clean.match(/^(.*?)-(max|xhigh|high|medium|low|none)$/);
  return m ? { family: m[1], tier: m[2] } : { family: clean, tier: "" };
}

function resolveEffortOptionsForEngine(engine, modelId) {
  const cat = resolveEngineCatalog(engine);
  if (!cat || !cat.supportsEffort) return [];
  const models = resolveModelOptionsForEngine(engine);
  const rawId = String(modelId || "").trim();
  const normId = normalizeModelIdForCatalog(engine, rawId);
  if (normId) {
    const normLow = normId.toLowerCase();
    const matched = models.find((m) => {
      const mNorm = normalizeModelIdForCatalog(engine, m?.id).toLowerCase();
      return m?.id === rawId || m?.id === normId || mNorm === normLow;
    });
    if (matched && Array.isArray(matched.efforts)) {
      return matched.efforts;
    }
    if (engine === "antigravity") {
      const { family } = splitModelFamilyForCatalog(normId);
      const famSibling = models.find(
        (m) => splitModelFamilyForCatalog(normalizeModelIdForCatalog(engine, m?.id)).family === family && Array.isArray(m?.efforts)
      );
      if (famSibling) return famSibling.efforts;
      for (const meta of Object.values(ANTIGRAVITY_PLACEHOLDER_META)) {
        if (splitModelFamilyForCatalog(meta.id).family === family) {
          return meta.efforts;
        }
      }
    }
  }
  return Array.isArray(cat.efforts) ? cat.efforts : [];
}

function effortDisplayLabel(eff, { short = false } = {}) {
  const clean = String(eff || "").trim().toLowerCase();
  if (!clean) return UI_COPY.session.effortDefault || "Default";
  if (short && UI_COPY.session.effortLabelsShort?.[clean]) {
    return UI_COPY.session.effortLabelsShort[clean];
  }
  return UI_COPY.session.effortLabels?.[clean] || clean;
}

function extractEffortFromModelId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  const phLabel = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()]?.label || "";
  if (phLabel) {
    const lm = phLabel.match(/\((max|xhigh|high|medium|low|none)\)$/i);
    return lm ? lm[1].toLowerCase() : "";
  }
  const m = clean.match(/-(max|xhigh|high|medium|low|none)$/i);
  return m ? m[1].toLowerCase() : "";
}

function prettifyModelId(rawId) {
  const clean = String(rawId || "").trim();
  if (!clean) return "";
  const phMapped = ANTIGRAVITY_PLACEHOLDER_META[clean.toUpperCase()]?.label || "";
  if (phMapped) return phMapped;
  const placeholderMatch = clean.match(/^MODEL_PLACEHOLDER_([A-Z0-9_]+)$/i);
  if (placeholderMatch) {
    const presetLabel = UI_COPY.session.modelPresetLabel || "Preset";
    return `${presetLabel} · ${placeholderMatch[1].toUpperCase()}`;
  }
  if (/^MODEL_[A-Z0-9_]+$/i.test(clean)) {
    const stripped = clean
      .replace(/^MODEL_(?:GOOGLE|OPENAI|ANTHROPIC)_/i, "")
      .replace(/^MODEL_/i, "")
      .replace(/(\d+)_(\d+)/g, "$1.$2");
    const words = stripped.split("_").filter(Boolean);
    const upperTokens = new Set(["GPT", "OSS", "AI", "PRO", "MAX"]);
    return words
      .map((w) => {
        const up = w.toUpperCase();
        if (upperTokens.has(up)) return up === "PRO" ? "Pro" : up === "MAX" ? "Max" : up;
        if (/^\d/.test(w)) return w;
        return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      })
      .join(" ");
  }
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(clean) && clean.includes("-")) {
    const normalized = clean.replace(/-tiered-/gi, "-");
    const tokens = normalized.split("-").filter(Boolean);
    const levelTokens = new Set(["low", "medium", "high", "xhigh", "max", "minimal", "turbo", "thinking"]);
    const last = tokens[tokens.length - 1]?.toLowerCase() || "";
    const hasTailLevel = tokens.length > 2 && levelTokens.has(last);
    const mainTokens = hasTailLevel ? tokens.slice(0, -1) : tokens;
    const formatTok = (tok) => {
      const low = tok.toLowerCase();
      if (low === "gpt") return "GPT";
      if (low === "xhigh") return "XHigh";
      if (low === "cli") return "CLI";
      if (/^\d+(\.\d+)?$/.test(tok)) return tok;
      return tok.charAt(0).toUpperCase() + tok.slice(1);
    };
    let head = mainTokens.map(formatTok).join(" ");
    head = head.replace(/^GPT (\d+(?:\.\d+)?)/, "GPT-$1");
    return hasTailLevel ? `${head} (${formatTok(last)})` : head;
  }
  return clean;
}

function modelDisplayLabel(engine, modelId) {
  const clean = String(modelId || "").trim();
  if (!clean) return UI_COPY.session.modelDefault || "Default";
  const models = resolveModelOptionsForEngine(engine);
  const matched = models.find((m) => m.id === clean);
  if (matched) {
    return matched.label && matched.label !== matched.id ? matched.label : prettifyModelId(matched.id);
  }
  const deTiered = clean.replace(/-tiered-/gi, "-");
  if (deTiered !== clean) {
    const matchedNorm = models.find((m) => m.id === deTiered);
    if (matchedNorm) {
      return matchedNorm.label && matchedNorm.label !== matchedNorm.id
        ? matchedNorm.label
        : prettifyModelId(matchedNorm.id);
    }
  }
  return prettifyModelId(clean);
}

function resolveComposerModelState(detail) {
  const eng = detail?.engine || "";
  const cat = resolveEngineCatalog(eng);
  const models = resolveModelOptionsForEngine(eng);
  const savedModel = getSavedModelPref(eng);
  const observedModel = String(detail?.usage?.model || "").trim();
  const catalogDefault = String(cat?.defaultModel || "").trim();
  const activeModelId = savedModel || observedModel || catalogDefault;
  const activeModelLabel = activeModelId
    ? modelDisplayLabel(eng, activeModelId)
    : UI_COPY.session.modelDefault || "Default";
  const efforts = resolveEffortOptionsForEngine(eng, savedModel || activeModelId);
  const showEffort = Boolean(cat?.supportsEffort && efforts.length > 0);
  const rawSavedEff = getSavedEffortPref(eng);
  const curEffort = rawSavedEff && efforts.includes(rawSavedEff) ? rawSavedEff : "";
  const activeNorm = normalizeModelIdForCatalog(eng, activeModelId).toLowerCase();
  const matchedModel = activeNorm
    ? models.find((m) => normalizeModelIdForCatalog(eng, m?.id).toLowerCase() === activeNorm)
    : null;
  const impliedEff = extractEffortFromModelId(activeModelId);
  const validImpliedEff = impliedEff && efforts.includes(impliedEff) ? impliedEff : "";
  const modelDefaultEff =
    matchedModel?.defaultEffort && efforts.includes(matchedModel.defaultEffort) ? matchedModel.defaultEffort : "";
  const catDefaultEff = cat?.defaultEffort && efforts.includes(cat.defaultEffort) ? cat.defaultEffort : "";
  const catalogDefaultEff = validImpliedEff || modelDefaultEff || catDefaultEff;
  const effectiveEffort = showEffort
    ? curEffort || validImpliedEff || catalogDefaultEff
    : "";
  const effortShort = effectiveEffort ? effortDisplayLabel(effectiveEffort, { short: true }) : "";
  const labelAlreadyHasTier = Boolean(validImpliedEff && (!curEffort || curEffort === validImpliedEff) && /\((low|medium|high|xhigh|max|none)\)\s*$/i.test(activeModelLabel));
  const triggerText = effortShort && !labelAlreadyHasTier ? `${activeModelLabel} · ${effortShort}` : activeModelLabel;
  const hasModels = models.length > 0 || Boolean(catalogDefault) || Boolean(observedModel);
  return {
    eng,
    cat,
    models,
    savedModel,
    observedModel,
    catalogDefault,
    activeModelId,
    activeModelLabel,
    efforts,
    showEffort,
    curEffort,
    catalogDefaultEff,
    effectiveEffort,
    effortShort,
    triggerText,
    hasModels,
  };
}

function resolveCreateModelState(engine) {
  const eng = String(engine || "").trim();
  const cat = resolveEngineCatalog(eng);
  const models = resolveModelOptionsForEngine(eng);
  const selectedModel = String(state.createModel || "").trim();
  const catalogDefault = String(cat?.defaultModel || "").trim();
  const normalizedCatalogDefault = catalogDefault ? normalizeModelIdForCatalog(eng, catalogDefault) : "";
  const activeModelId = selectedModel || catalogDefault;
  const efforts = resolveEffortOptionsForEngine(eng, activeModelId);
  const showEffort = Boolean(cat?.supportsEffort && efforts.length > 0);
  const curEffort = state.createEffort && efforts.includes(state.createEffort) ? state.createEffort : "";
  const activeNorm = normalizeModelIdForCatalog(eng, activeModelId).toLowerCase();
  const matchedModel = activeNorm
    ? models.find((m) => normalizeModelIdForCatalog(eng, m?.id).toLowerCase() === activeNorm)
    : null;
  const impliedEff = extractEffortFromModelId(activeModelId);
  const validImpliedEff = impliedEff && efforts.includes(impliedEff) ? impliedEff : "";
  const modelDefaultEff =
    matchedModel?.defaultEffort && efforts.includes(matchedModel.defaultEffort) ? matchedModel.defaultEffort : "";
  const catDefaultEff = cat?.defaultEffort && efforts.includes(cat.defaultEffort) ? cat.defaultEffort : "";
  const catalogDefaultEff = validImpliedEff || modelDefaultEff || catDefaultEff;
  const effectiveEffort = showEffort ? curEffort || catalogDefaultEff : "";
  return {
    eng,
    cat,
    models,
    selectedModel,
    catalogDefault,
    normalizedCatalogDefault,
    activeModelId,
    efforts,
    showEffort,
    curEffort,
    catalogDefaultEff,
    effectiveEffort,
  };
}

function getEngineQuickCapabilities(engine) {
  const w = wbCopy();
  const eng = String(engine || "").toLowerCase();
  const catalog = {
    web_search: { id: "web_search", label: w.capWebSearch || "Web Search", icon: ICONS.globe },
    image_gen: { id: "image_gen", label: w.capImageGen || "Image Gen", icon: ICONS.image },
    code_review: { id: "code_review", label: w.capCodeReview || "Code Review", icon: ICONS.search },
    plan_mode: { id: "plan_mode", label: w.capPlanMode || "Deep Plan", icon: ICONS.plan },
    browser_task: { id: "browser_task", label: w.capBrowserTask || "Browser", icon: ICONS.layers },
  };
  const orderByEngine = {
    codex: ["web_search", "image_gen", "code_review", "plan_mode"],
    antigravity: ["image_gen", "web_search", "browser_task", "plan_mode"],
    claude: ["web_search", "code_review", "plan_mode"],
    dsh: ["web_search", "plan_mode", "code_review"],
    gemini: ["web_search", "code_review", "plan_mode"],
  };
  const keys = orderByEngine[eng] || ["web_search", "plan_mode", "code_review"];
  return keys.map((k) => catalog[k]).filter(Boolean);
}

function getWorkflowPresets() {
  const w = wbCopy();
  return [
    { id: "handoff", slash: "/handoff", label: w.presetHandoff || "Handoff /handoff", icon: ICONS.arrowUp },
    { id: "advisor", slash: "/advisor", label: w.presetAdvisor || "Advisor /advisor", icon: ICONS.search },
    { id: "committee", slash: "/committee", label: w.presetCommittee || "Committee /committee", icon: ICONS.layers },
  ];
}

function resolveComposerPopoverLayout({
  vw,
  cardRect,
  paneRect = null,
  triggerRect = null,
  kind = "",
  alignRight = false,
  safe = 8,
}) {
  const safeVw = Math.max(200, Number(vw) || 390);
  const cardLeft = Number(cardRect?.left) || 0;
  const cardRight = Number.isFinite(Number(cardRect?.right))
    ? Number(cardRect.right)
    : cardLeft + (Number(cardRect?.width) || safeVw);
  const cardTop = Number(cardRect?.top) || 0;

  const hasPane = Boolean(paneRect && Number(paneRect.width) > 40);
  const paneTop = hasPane ? Number(paneRect.top) || 0 : 0;
  const minTop = Math.max(safe, Math.ceil(paneTop) + 6);
  const maxHeight = Math.max(88, Math.min(460, Math.floor(cardTop - 6 - minTop)));

  const vpLeft = safe;
  const vpRight = Math.max(safe, safeVw - safe);
  const rawLeft = hasPane ? Math.max(vpLeft, Math.ceil(paneRect.left) + safe) : vpLeft;
  const rawRight = hasPane ? Math.min(vpRight, Math.floor(paneRect.right) - safe) : vpRight;
  const boundLeft = Math.min(rawLeft, vpRight);
  const boundRight = Math.max(boundLeft, rawRight);
  const availW = Math.max(160, boundRight - boundLeft);

  if (safeVw <= 639) {
    const leftPad = Math.max(0, Math.ceil(boundLeft - cardLeft));
    const rightPad = Math.max(0, Math.ceil(cardRight - boundRight));
    return {
      mode: "mobile",
      maxWidth: availW,
      maxHeight,
      left: leftPad,
      right: rightPad,
      width: null,
      viewportLeft: Math.max(boundLeft, cardLeft + leftPad),
      viewportRight: Math.min(boundRight, cardRight - rightPad),
      boundLeft,
      boundRight,
    };
  }

  const idealW = kind === "plus" ? 248 : kind === "skills" || kind === "mention" ? 392 : 368;
  const targetW = Math.min(idealW, availW);
  const desiredViewportLeft = triggerRect
    ? alignRight
      ? Number(triggerRect.right) - targetW
      : Number(triggerRect.left)
    : alignRight
    ? cardRight - targetW
    : cardLeft;
  const maxViewportLeft = Math.max(boundLeft, boundRight - targetW);
  const clampedViewportLeft = Math.max(boundLeft, Math.min(desiredViewportLeft, maxViewportLeft));

  return {
    mode: "desktop",
    maxWidth: availW,
    maxHeight,
    left: Math.round(clampedViewportLeft - cardLeft),
    right: null,
    width: targetW,
    viewportLeft: clampedViewportLeft,
    viewportRight: clampedViewportLeft + targetW,
    boundLeft,
    boundRight,
  };
}

function positionComposerPopovers() {
  const card = document.getElementById("composer-form");
  const pop = card?.querySelector(
    '[data-combo-popover="composer-model"], [data-combo-popover="skills"], [data-combo-popover="plus"], [data-combo-popover="mention"]'
  );
  if (card && pop) {
    const vw = document.documentElement.clientWidth || window.innerWidth || 390;
    const SAFE = 8;
    pop.style.left = "";
    pop.style.right = "";
    pop.style.width = "";
    const cardRect = card.getBoundingClientRect();
    const detailPane = card.closest(".detail-pane");
    const paneRect = detailPane ? detailPane.getBoundingClientRect() : null;
    const kind = pop.getAttribute("data-combo-popover") || "";
    const triggerSel =
      kind === "skills" || kind === "mention" || kind === "plus"
        ? '[data-action="toggle-combo"][data-combo="plus"]'
        : `[data-action="toggle-combo"][data-combo="${kind}"]`;
    const trigger = card.querySelector(triggerSel);
    const triggerRect = trigger ? trigger.getBoundingClientRect() : null;
    const alignRight = kind === "composer-model" || Boolean(trigger?.closest(".composer-bar-right"));
    const layout = resolveComposerPopoverLayout({
      vw,
      cardRect,
      paneRect,
      triggerRect,
      kind,
      alignRight,
      safe: SAFE,
    });
    pop.style.maxWidth = `${layout.maxWidth}px`;
    pop.style.maxHeight = `${layout.maxHeight}px`;
    if (layout.mode === "mobile") {
      pop.style.left = `${layout.left}px`;
      pop.style.right = `${layout.right}px`;
      pop.style.width = "auto";
    } else {
      pop.style.width = `${layout.width}px`;
      pop.style.right = "auto";
      pop.style.left = `${layout.left}px`;
    }
  }
  positionRingPopover();
}

function positionRingPopover() {
  const wrap = document.getElementById("composer-ring-wrap");
  const pop = wrap?.querySelector(".composer-ring-popover");
  if (!wrap || !pop) return;
  const vw = document.documentElement.clientWidth || window.innerWidth || 390;
  const SAFE = 8;
  const wrapRect = wrap.getBoundingClientRect();
  const detailPane = wrap.closest(".detail-pane");
  const paneRect = detailPane ? detailPane.getBoundingClientRect() : null;
  const hasPane = Boolean(paneRect && paneRect.width > 40);
  const paneTop = hasPane ? paneRect.top : 0;
  const minTop = Math.max(SAFE, Math.ceil(paneTop) + 6);
  const availTop = Math.max(96, Math.min(340, Math.floor(wrapRect.top - 8 - minTop)));
  pop.style.maxHeight = `${availTop}px`;
  const vpLeft = SAFE;
  const vpRight = Math.max(SAFE, vw - SAFE);
  const rawLeft = hasPane ? Math.max(vpLeft, Math.ceil(paneRect.left) + SAFE) : vpLeft;
  const rawRight = hasPane ? Math.min(vpRight, Math.floor(paneRect.right) - SAFE) : vpRight;
  const boundLeft = Math.min(rawLeft, vpRight);
  const boundRight = Math.max(boundLeft, rawRight);
  const availW = Math.max(160, boundRight - boundLeft);
  const targetW = Math.min(288, availW);
  pop.style.maxWidth = `${availW}px`;
  pop.style.width = `${targetW}px`;
  pop.style.right = "auto";
  const desiredLeft = wrapRect.right - targetW;
  const maxLeft = Math.max(boundLeft, boundRight - targetW);
  const clampedLeft = Math.max(boundLeft, Math.min(desiredLeft, maxLeft));
  pop.style.left = `${Math.round(clampedLeft - wrapRect.left)}px`;
}

function resolveDarkFromMode(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  return cur === "dark" || (cur === "auto" && Boolean(mqDark?.matches));
}

function isDarkTheme() {
  return resolveDarkFromMode(state.theme);
}

function nextThemeMode(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  return THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
}

function applyTheme(theme, { persist = true } = {}) {
  const mode = normalizeThemeMode(theme);
  state.theme = mode;
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {}
  }
  const dark = resolveDarkFromMode(mode);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.dataset.themeMode = mode;
  root.style.colorScheme = dark ? "dark" : "light";
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", dark ? "#151412" : "#ffffff");
  }
  return dark;
}

function getThemeMeta(mode = state.theme) {
  const cur = normalizeThemeMode(mode);
  const next = nextThemeMode(cur);
  const copy = UI_COPY.theme || {};
  const labelMap = {
    auto: copy.auto || "Auto",
    light: copy.light || UI_COPY.brand.themeLight || "Zenith",
    dark: copy.dark || UI_COPY.brand.themeDark || "Eclipse",
  };
  const hintMap = {
    auto: copy.autoHint || labelMap.auto,
    light: copy.lightHint || UI_COPY.brand.themeLight || labelMap.light,
    dark: copy.darkHint || UI_COPY.brand.themeDark || labelMap.dark,
  };
  const iconMap = {
    auto: ICONS.monitor,
    light: ICONS.sun,
    dark: ICONS.moon,
  };
  const curHint = hintMap[cur];
  const nextHint = hintMap[next];
  const tipTpl = copy.switchTip || "{current} -> {next}";
  const tooltip = tipTpl.replace("{current}", curHint).replace("{next}", nextHint);
  return {
    cur,
    next,
    icon: iconMap[cur],
    label: labelMap[cur],
    hint: curHint,
    nextHint,
    tooltip,
  };
}

function renderThemeDotsMarkup(curMode, extraClass = "") {
  const dots = THEME_ORDER.map(
    (mode) => `<span class="theme-dot${curMode === mode ? " is-active" : ""}"></span>`
  ).join("");
  return `<span class="theme-dots${extraClass ? ` ${extraClass}` : ""}" aria-hidden="true">${dots}</span>`;
}

function renderThemeToggleButton({ variant = "topbar" } = {}) {
  const meta = getThemeMeta(state.theme);
  const isAuth = variant === "auth";
  const isMenu = variant === "menu";
  if (isMenu) {
    return `<button type="button" class="topbar-more-item" data-action="toggle-theme" data-theme-mode="${esc(meta.cur)}" title="${esc(meta.tooltip)}" aria-label="${esc(meta.tooltip)}"><span class="topbar-more-item-main">${meta.icon}<span>${esc(meta.label)}</span></span>${renderThemeDotsMarkup(meta.cur)}</button>`;
  }
  const cls = isAuth
    ? "btn btn-ghost theme-toggle-btn"
    : "btn btn-icon-mobile theme-toggle-btn desktop-topbar-action";
  const labelHtml = isAuth
    ? `<span>${esc(meta.label)}</span>`
    : `<span class="btn-label-desktop">${esc(meta.label)}</span>`;
  const dotsHtml = renderThemeDotsMarkup(meta.cur, isAuth ? "" : "btn-label-desktop");
  return `<button type="button" class="${cls}" data-action="toggle-theme" data-theme-mode="${esc(meta.cur)}" title="${esc(meta.tooltip)}" aria-label="${esc(meta.tooltip)}">${meta.icon}${labelHtml}${dotsHtml}</button>`;
}

function renderThemeSegmented() {
  const cur = normalizeThemeMode(state.theme);
  const copy = UI_COPY.theme || {};
  const items = [
    ["auto", copy.auto || "Auto"],
    ["light", copy.light || "Zenith"],
    ["dark", copy.dark || "Eclipse"],
  ];
  return `
    <div class="lang-seg" role="group" aria-label="${esc(copy.label || "Appearance")}">
      ${items
        .map(
          ([id, label]) =>
            `<button type="button" class="lang-seg-btn${cur === id ? " is-active" : ""}" data-action="set-theme" data-theme="${id}">${esc(label)}</button>`
        )
        .join("")}
    </div>
  `;
}

function bindThemeSyncEngine() {
  mqDark?.addEventListener("change", () => {
    if (normalizeThemeMode(state.theme) === "auto") {
      applyTheme("auto", { persist: false });
      render();
    }
  });
  window.addEventListener("storage", (ev) => {
    if (ev.key === THEME_STORAGE_KEY) {
      applyTheme(ev.newValue || "auto", { persist: false });
      render();
      return;
    }
    if (ev.key === "lmcp_ui_lang") {
      state.langPref = ev.newValue || "";
      syncLanguage();
      render();
    }
  });
}

function activeLangPref() {
  return state.langPref || state.serverLanguage || "auto";
}

function syncLanguage() {
  const pref = activeLangPref();
  const code = resolveUiLocale(pref);
  UI_COPY = getUiCopy(pref);
  document.documentElement.lang = code === "zh" ? "zh-CN" : code;
  document.title = `${UI_COPY.brand.name} · ${UI_COPY.brand.cockpitTitle}`;
  if (state.uiUpdatePending) renderToasts();
}

function renderLangSegmented() {
  const cur = activeLangPref();
  const items = [
    ["auto", UI_COPY.lang.auto],
    ["zh", UI_COPY.lang.zh],
    ["en", "EN"],
    ["ja", UI_COPY.lang.ja],
  ];
  return `
    <div class="lang-seg" role="group" aria-label="${esc(UI_COPY.lang.label)}">
      ${items
        .map(
          ([id, label]) =>
            `<button type="button" class="lang-seg-btn${cur === id ? " is-active" : ""}" data-action="set-lang" data-lang="${id}">${esc(label)}</button>`
        )
        .join("")}
    </div>
  `;
}

const toastTimers = new Map();

function clearToastTimers(id) {
  const entry = toastTimers.get(id);
  if (!entry) return;
  if (entry.hideTimer) clearTimeout(entry.hideTimer);
  if (entry.removeTimer) clearTimeout(entry.removeTimer);
  toastTimers.delete(id);
}

function dismissToast(id, { immediate = false } = {}) {
  if (!id) return;
  clearToastTimers(id);
  if (immediate) {
    state.toasts = removeToastItem(state.toasts, id);
    renderToasts();
    return;
  }
  const { queue, changed } = markToastLeaving(state.toasts, id);
  if (!changed) return;
  state.toasts = queue;
  renderToasts();
  const removeTimer = setTimeout(() => {
    toastTimers.delete(id);
    state.toasts = removeToastItem(state.toasts, id);
    renderToasts();
  }, TOAST_EXIT_ANIM_MS);
  toastTimers.set(id, { hideTimer: null, removeTimer });
}

function pushToast(message, isError = false, opts = {}) {
  const text = String(message || "").trim();
  if (!text) return "";
  const id = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const maxVisible = Math.max(1, MAX_TOAST_COUNT - (state.uiUpdatePending ? 1 : 0));
  const durationMs =
    Number.isFinite(Number(opts?.durationMs)) && Number(opts.durationMs) > 0
      ? Number(opts.durationMs)
      : resolveToastDuration(Boolean(isError));
  const { queue, evictedIds } = enqueueToastItem(
    state.toasts,
    { id, message: text, isError: Boolean(isError), leaving: false },
    maxVisible
  );
  for (const oldId of evictedIds) {
    clearToastTimers(oldId);
  }
  state.toasts = queue;
  renderToasts();
  const hideTimer = setTimeout(() => {
    dismissToast(id);
  }, durationMs);
  toastTimers.set(id, { hideTimer, removeTimer: null });
  return id;
}

async function copyPlainText(text) {
  const str = String(text || "");
  if (!str) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    return true;
  } catch {
    return false;
  }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 45) return UI_COPY.time.justNow;
  const min = Math.floor(sec / 60);
  if (min < 60) return UI_COPY.time.minutesAgo.replace("{n}", String(min));
  const hr = Math.floor(min / 60);
  if (hr < 24) return UI_COPY.time.hoursAgo.replace("{n}", String(hr));
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function shortPath(p) {
  const str = String(p || "").trim();
  if (!str) return "";
  const parts = str.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return str;
  return `.../${parts.slice(-2).join("/")}`;
}

function engineLabel(engine) {
  return UI_COPY.engines[engine] || engine;
}

function statusLabel(status) {
  return UI_COPY.status[status] || UI_COPY.status.ready;
}

function toolVariantIcon(variant) {
  switch (variant) {
    case "read":
      return ICONS.fileRead;
    case "image":
      return ICONS.image;
    case "edit":
    case "write":
      return ICONS.fileEdit;
    case "bash":
      return ICONS.terminal;
    case "search":
      return ICONS.search;
    case "web":
      return ICONS.globe;
    case "agent":
      return ICONS.agent;
    case "todo":
      return ICONS.plan;
    case "ask":
      return ICONS.question;
    case "thinking":
      return ICONS.think;
    default:
      return ICONS.tool;
  }
}

function toolVerbLabel(variant) {
  return UI_COPY.session.toolVerbs?.[variant] || UI_COPY.session.toolVerbs?.others || "调用";
}

function toolCategoryLabel(variant) {
  return UI_COPY.session.toolCategories?.[variant] || UI_COPY.session.toolCategories?.others || "工具";
}

function nowPerfMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

const NET_ALERT_GRACE_MS = 4500;
const WS_HEARTBEAT_VISIBLE_MS = 25_000;
const WS_HEARTBEAT_HIDDEN_MS = 60_000;
const P2P_HEARTBEAT_VISIBLE_MS = 10_000;
const P2P_HEARTBEAT_HIDDEN_MS = 30_000;
const RECONNECT_BACKOFF_STEPS_MS = [300, 900, 2000, 3500, 5000];

function resolveP2pLinkRouteOverride(p2pRouteKind) {
  const baseRoute = resolveNetworkLinkRoute({
    hostname: typeof window !== "undefined" ? window.location?.hostname || "" : "",
    connectionMode: state.connectionMode,
    isLoopback: state.isLoopback,
    linkRouteOverride: "",
  });
  if (p2pRouteKind === "p2p") return "p2p";
  if (p2pRouteKind === "lan") {
    return baseRoute === "local" ? "local" : "lan";
  }
  return "";
}

const liveP2p = createBrowserWebRtcP2pClient({
  sendSignal(payload) {
    if (!liveWs || liveWs.readyState !== WebSocket.OPEN) return false;
    try {
      liveWs.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  },
  canUpgrade() {
    return Boolean(
      liveWebRtcEnabled &&
        state.authenticated &&
        !document.hidden &&
        liveMode === "ws" &&
        liveWs &&
        liveWs.readyState === WebSocket.OPEN &&
        state.netStats.online !== false
    );
  },
  onStateChange(info) {
    const ns = state.netStats;
    ns.p2pState = info.state || "idle";
    ns.p2pActive = Boolean(info.active);
    ns.routeType = info.active ? (info.routeKind === "lan" ? "lan" : "p2p") : "relay";
    ns.linkRoute = info.active ? resolveP2pLinkRouteOverride(ns.routeType) : "";
    ns.p2pPeerId = info.peerId || "";
    ns.p2pPair = info.pair || null;
    syncNetMetricsSnapshot();
  },
  onActivated({ routeKind, rttMs, pair, peerId }) {
    const ns = state.netStats;
    ns.p2pActive = true;
    ns.p2pState = "open";
    ns.routeType = routeKind === "lan" ? "lan" : "p2p";
    ns.linkRoute = resolveP2pLinkRouteOverride(ns.routeType);
    ns.p2pUpgradeCount += 1;
    ns.p2pPeerId = peerId || "";
    ns.p2pPair = pair || null;
    liveLastMessageAt = Date.now();
    if (Number.isFinite(Number(rttMs))) {
      recordNetworkRtt(rttMs);
    } else {
      patchNetworkStatusPill();
    }
    scheduleLiveHeartbeat();
  },
  onRouteChanged({ routeKind, pair }) {
    const ns = state.netStats;
    if (!ns.p2pActive) return;
    ns.routeType = routeKind === "lan" ? "lan" : "p2p";
    ns.linkRoute = resolveP2pLinkRouteOverride(ns.routeType);
    ns.p2pPair = pair || ns.p2pPair;
    patchNetworkStatusPill();
  },
  onDowngraded() {
    const ns = state.netStats;
    ns.p2pActive = false;
    ns.routeType = "relay";
    ns.linkRoute = "";
    ns.p2pDowngradeCount += 1;
    ns.p2pPeerId = "";
    ns.p2pPair = null;
    patchNetworkStatusPill();
    scheduleLiveHeartbeat();
  },
  onMessage(msg) {
    state.netStats.p2pEventCount += 1;
    void handleLiveServerMessage(msg);
  },
});

function scheduleWebRtcUpgrade(delayMs = 150) {
  clearTimeout(liveWebRtcUpgradeTimer);
  liveWebRtcUpgradeTimer = null;
  if (!liveWebRtcEnabled || !state.authenticated || document.hidden) return;
  if (liveMode !== "ws" || !liveWs || liveWs.readyState !== WebSocket.OPEN) return;
  if (liveP2p.isActive()) return;
  liveWebRtcUpgradeTimer = setTimeout(() => {
    liveWebRtcUpgradeTimer = null;
    if (!liveWebRtcEnabled || !state.authenticated || document.hidden) return;
    if (liveMode !== "ws" || !liveWs || liveWs.readyState !== WebSocket.OPEN) return;
    if (liveP2p.isActive()) return;
    void liveP2p.startUpgrade({ iceServers: liveWebRtcIceServers });
  }, delayMs);
}

function isLiveTransportOpen() {
  if (liveP2p.isActive()) return true;
  if (liveMode === "ws") {
    return Boolean(liveWs && liveWs.readyState === WebSocket.OPEN);
  }
  if (liveMode === "sse") {
    return Boolean(liveSse && liveSse.readyState === 1);
  }
  return false;
}

function shouldShowNetworkAlert() {
  const ns = state.netStats;
  if (ns.online === false) return true;
  return Boolean(ns.showOfflineAlert);
}

function syncNetMetricsSnapshot() {
  try {
    const ns = state.netStats;
    const linkRoute = resolveNetworkLinkRoute({
      hostname: typeof window !== "undefined" ? window.location?.hostname || "" : "",
      connectionMode: state.connectionMode,
      isLoopback: state.isLoopback,
      linkRouteOverride: ns.linkRoute,
    });
    window.__lmcpNetMetrics = {
      mode: liveMode,
      linkRoute,
      routeType: ns.p2pActive ? (ns.routeType === "lan" ? "lan" : "p2p") : "relay",
      p2pActive: Boolean(ns.p2pActive),
      p2pState: ns.p2pState || "idle",
      p2pUpgradeCount: Number(ns.p2pUpgradeCount || 0),
      p2pDowngradeCount: Number(ns.p2pDowngradeCount || 0),
      p2pRpcCount: Number(ns.p2pRpcCount || 0),
      p2pEventCount: Number(ns.p2pEventCount || 0),
      p2pPeerId: ns.p2pPeerId || "",
      p2pPair: ns.p2pPair || null,
      state: state.transportState,
      clientId: state.transportClientId,
      wsOpenCount: Number(ns.wsOpenCount || 0),
      sseOpenCount: Number(ns.sseOpenCount || 0),
      reconnectCount: Number(ns.reconnectCount || 0),
      subscribeCount: Number(ns.subscribeCount || 0),
      lastRttMs: ns.lastRttMs,
      avgRttMs: ns.avgRttMs,
      alertVisible: shouldShowNetworkAlert(),
      subscribed: { ...liveSubscribed },
    };
  } catch {}
}

function clearNetworkGraceAlert({ patch = false } = {}) {
  if (graceAlertTimer) {
    clearTimeout(graceAlertTimer);
    graceAlertTimer = null;
  }
  const ns = state.netStats;
  const changed = Boolean(ns.showOfflineAlert || ns.disconnectedSince || ns.consecutiveFailures);
  ns.disconnectedSince = 0;
  ns.showOfflineAlert = false;
  ns.consecutiveFailures = 0;
  if (patch && changed) {
    patchNetworkStatusPill();
  } else {
    syncNetMetricsSnapshot();
  }
}

function armNetworkGraceAlertTimer() {
  const ns = state.netStats;
  if (!ns.disconnectedSince) {
    ns.disconnectedSince = Date.now();
  }
  if (ns.online === false) {
    ns.showOfflineAlert = true;
    patchNetworkStatusPill();
    return;
  }
  if (ns.showOfflineAlert || graceAlertTimer) return;
  const elapsed = Date.now() - ns.disconnectedSince;
  const waitMs = Math.max(0, NET_ALERT_GRACE_MS - elapsed);
  graceAlertTimer = setTimeout(() => {
    graceAlertTimer = null;
    if (!state.authenticated || document.hidden) return;
    const stillDown =
      state.netStats.online === false ||
      !isLiveTransportOpen() ||
      state.netStats.consecutiveFailures > 0;
    if (stillDown && state.netStats.disconnectedSince > 0) {
      state.netStats.showOfflineAlert = true;
      patchNetworkStatusPill();
    }
  }, waitMs);
}

function recordNetworkRtt(rttMs) {
  const clean = Math.max(1, Math.round(Number(rttMs) || 0));
  const ns = state.netStats;
  ns.lastRttMs = clean;
  ns.avgRttMs = ns.avgRttMs === null ? clean : Math.round(ns.avgRttMs * 0.65 + clean * 0.35);
  ns.online = true;
  ns.lastMeasuredAt = Date.now();
  clearNetworkGraceAlert({ patch: false });
  patchNetworkStatusPill();
}

function recordNetworkFailure() {
  const ns = state.netStats;
  ns.consecutiveFailures = Number(ns.consecutiveFailures || 0) + 1;
  if (!isLiveTransportOpen()) {
    armNetworkGraceAlertTimer();
  }
  patchNetworkStatusPill();
}

function resolveNetworkTelemetryView() {
  const wb = wbCopy();
  const ns = state.netStats;
  const linkRoute = resolveNetworkLinkRoute({
    hostname: typeof window !== "undefined" ? window.location?.hostname || "" : "",
    connectionMode: state.connectionMode,
    isLoopback: state.isLoopback,
    linkRouteOverride: ns.linkRoute,
  });
  const routeLabels = {
    relay: wb.netRouteRelay || "Cloud Relay",
    local: wb.netRouteLocal || "Local Direct",
    lan: wb.netRouteLan || "LAN Direct",
    p2p: wb.netRouteP2p || "P2P Direct",
  };
  const routeLabel = routeLabels[linkRoute] || routeLabels.relay;
  const healthyText = wb.netHealthy || "Connected";
  const alertActive = shouldShowNetworkAlert();

  let tone = "muted";
  let protoLabel = routeLabel;
  let badgeText = `[ ${routeLabel} ]`;
  let statusText = wb.rttPending || "--ms";

  if (ns.probing) {
    tone = "gold";
    statusText = wb.rttProbing || "Probing…";
    badgeText = `[ ${routeLabel} · ${statusText} ]`;
  } else if (ns.online === false) {
    tone = "err";
    statusText = wb.rttOffline || "Offline";
    protoLabel = statusText;
    badgeText = `[ ${statusText} ]`;
  } else if (alertActive) {
    tone = "err";
    statusText = wb.rttReconnecting || "Reconnecting";
    protoLabel = statusText;
    badgeText = `[ ${statusText} ]`;
  } else if (ns.lastRttMs !== null) {
    const ms = ns.lastRttMs;
    tone = ms >= 180 ? "gold" : "ok";
    statusText = (wb.rttGood || "{ms}ms").replace("{ms}", String(ms));
    badgeText = `[ ${routeLabel} · ${statusText} ]`;
  } else if (state.transportState === "open") {
    tone = "ok";
    statusText = healthyText;
    badgeText = `[ ${routeLabel} ]`;
  }

  const connectedCalm = state.transportState === "open" && ns.online !== false && !alertActive;
  return {
    tone,
    linkRoute,
    protoShort: routeLabel,
    protoLabel,
    badgeText,
    statusText,
    alertActive,
    alertLabel: ns.online === false ? wb.rttOffline || "Offline" : wb.rttReconnecting || "Reconnecting",
    title: wb.rttTitle || "Click to inspect link status & probe",
    lastText: ns.lastRttMs !== null ? `${ns.lastRttMs}ms` : connectedCalm ? healthyText : wb.rttPending || "--ms",
    avgText: ns.avgRttMs !== null ? `${ns.avgRttMs}ms` : wb.rttPending || "--ms",
  };
}

function renderLinkRttPopoverMarkup(originKey = "") {
  if (!state.rttPopoverOpen || (originKey && state.rttPopoverOrigin !== originKey)) return "";
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();
  return `
    <div class="combo-popover rtt-popover" id="rtt-popover" data-combo-popover="rtt" data-rtt-origin="${esc(originKey || state.rttPopoverOrigin || "desktop")}">
      <div class="rtt-popover-head">
        <span class="rtt-popover-title">${esc(wb.rttPopoverTitle || "Link Status")}</span>
        <span class="status-pill rtt-pill-badge tone-${esc(view.tone)}">
          <span class="status-dot"></span>
          <span>${esc(view.statusText)}</span>
        </span>
      </div>
      <div class="rtt-popover-rows">
        <div class="rtt-popover-row"><span>${esc(wb.rttModeLabel || "Link Path")}</span><strong data-rtt-field="mode">${esc(view.protoLabel)}</strong></div>
        <div class="rtt-popover-row"><span>${esc(wb.rttLastLabel || "Ping RTT")}</span><strong data-rtt-field="last">${esc(view.lastText)}</strong></div>
        <div class="rtt-popover-row"><span>${esc(wb.rttAvgLabel || "Avg RTT")}</span><strong data-rtt-field="avg">${esc(view.avgText)}</strong></div>
      </div>
      <div class="rtt-popover-foot">
        <button type="button" class="btn btn-ghost btn-compact rtt-popover-probe-btn" data-action="probe-link-rtt" ${ns.probing ? "disabled" : ""}>
          ${ICONS.activity}
          <span>${esc(ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe")}</span>
        </button>
      </div>
    </div>
  `;
}

function renderDesktopNetBadgeMarkup() {
  const view = resolveNetworkTelemetryView();
  return `
    <div class="rtt-wrap desktop-only-rtt" data-rtt-origin="desktop">
      <button
        type="button"
        class="link-rtt-pill is-desktop-bracket tone-${esc(view.tone)}${state.netStats.probing ? " is-probing" : ""}"
        data-action="toggle-rtt-popover"
        title="${esc(view.title)}"
        aria-label="${esc(view.title)}: ${esc(view.badgeText)}"
      >
        <span class="status-dot"></span>
        <span class="link-rtt-text">${esc(view.badgeText)}</span>
      </button>
      ${renderLinkRttPopoverMarkup("desktop")}
    </div>
  `;
}

function renderNetAlertPillMarkup(id, variantClass = "") {
  const view = resolveNetworkTelemetryView();
  const visible = view.alertActive;
  return `
    <span
      id="${esc(id)}"
      class="net-alert-pill ${esc(variantClass)} tone-err${visible ? " is-visible" : ""}"
      role="status"
      aria-live="polite"
      ${visible ? "" : "hidden"}
    ><span class="status-dot"></span><span class="net-alert-text">${visible ? esc(view.alertLabel) : ""}</span></span>
  `;
}

function renderMobileMoreNetCardMarkup() {
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();
  return `
    <div class="topbar-more-net-card" data-net-card="mobile-menu">
      <div class="topbar-more-net-head">
        <span class="topbar-more-net-proto">
          <span class="status-dot tone-${esc(view.tone)}"></span>
          <span data-net-field="proto">${esc(view.protoLabel)}</span>
        </span>
        <button type="button" class="btn btn-ghost btn-compact topbar-more-probe-btn" data-action="probe-link-rtt" ${ns.probing ? "disabled" : ""}>
          ${ICONS.activity}
          <span>${esc(ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe")}</span>
        </button>
      </div>
      <div class="topbar-more-net-metrics">
        <span class="topbar-more-net-metric">${esc(wb.rttLastLabel || "Ping RTT")} <strong data-net-field="last">${esc(view.lastText)}</strong></span>
        <span class="topbar-more-net-metric">${esc(wb.rttAvgLabel || "Avg RTT")} <strong data-net-field="avg">${esc(view.avgText)}</strong></span>
      </div>
    </div>
  `;
}

function patchNetworkStatusPill() {
  syncNetMetricsSnapshot();
  const wb = wbCopy();
  const ns = state.netStats;
  const view = resolveNetworkTelemetryView();

  for (const btn of document.querySelectorAll(".desktop-only-rtt .link-rtt-pill")) {
    btn.className = `link-rtt-pill is-desktop-bracket tone-${view.tone}${ns.probing ? " is-probing" : ""}`;
    btn.title = view.title;
    btn.setAttribute("aria-label", `${view.title}: ${view.badgeText}`);
    const txt = btn.querySelector(".link-rtt-text");
    if (txt && txt.textContent !== view.badgeText) txt.textContent = view.badgeText;
  }

  for (const alertId of ["topbar-net-alert", "detail-net-alert"]) {
    const el = document.getElementById(alertId);
    if (!el) continue;
    el.classList.toggle("is-visible", view.alertActive);
    if (view.alertActive) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
    const txt = el.querySelector(".net-alert-text");
    const nextAlertText = view.alertActive ? view.alertLabel : "";
    if (txt && txt.textContent !== nextAlertText) txt.textContent = nextAlertText;
  }

  const pop = document.getElementById("rtt-popover");
  if (state.rttPopoverOpen && pop) {
    const badge = pop.querySelector(".rtt-pill-badge");
    if (badge) {
      badge.className = `status-pill rtt-pill-badge tone-${view.tone}`;
      const badgeText = badge.querySelector("span:last-child");
      if (badgeText && badgeText.textContent !== view.statusText) badgeText.textContent = view.statusText;
    }
    const modeEl = pop.querySelector('[data-rtt-field="mode"]');
    if (modeEl) modeEl.textContent = view.protoLabel;
    const lastEl = pop.querySelector('[data-rtt-field="last"]');
    if (lastEl) lastEl.textContent = view.lastText;
    const avgEl = pop.querySelector('[data-rtt-field="avg"]');
    if (avgEl) avgEl.textContent = view.avgText;
    const probeBtn = pop.querySelector('[data-action="probe-link-rtt"]');
    if (probeBtn) {
      probeBtn.disabled = Boolean(ns.probing);
      const labelSpan = probeBtn.querySelector("span");
      const nextBtnText = ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe";
      if (labelSpan && labelSpan.textContent !== nextBtnText) labelSpan.textContent = nextBtnText;
    }
  }

  const menuCard = document.querySelector(".topbar-more-net-card");
  if (menuCard) {
    const dot = menuCard.querySelector(".status-dot");
    if (dot) dot.className = `status-dot tone-${view.tone}`;
    const protoEl = menuCard.querySelector('[data-net-field="proto"]');
    if (protoEl) protoEl.textContent = view.protoLabel;
    const lastEl = menuCard.querySelector('[data-net-field="last"]');
    if (lastEl) lastEl.textContent = view.lastText;
    const avgEl = menuCard.querySelector('[data-net-field="avg"]');
    if (avgEl) avgEl.textContent = view.avgText;
    const probeBtn = menuCard.querySelector('[data-action="probe-link-rtt"]');
    if (probeBtn) {
      probeBtn.disabled = Boolean(ns.probing);
      const labelSpan = probeBtn.querySelector("span");
      const nextBtnText = ns.probing ? wb.rttProbing || "Probing…" : wb.rttTestBtn || "Probe";
      if (labelSpan && labelSpan.textContent !== nextBtnText) labelSpan.textContent = nextBtnText;
    }
  }
}

async function measureWsPing(timeoutMs = 3500, { record = true } = {}) {
  const ws = liveWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return null;
  const pingId = ++wsPingSeq;
  const t0 = nowPerfMs();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingWsPings.delete(pingId);
      if (liveWs === ws && !document.hidden && ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(4000, "ping_timeout");
        } catch {}
      }
      resolve(null);
    }, timeoutMs);
    pendingWsPings.set(pingId, { t0, timer, resolve, record: record !== false });
    try {
      ws.send(JSON.stringify({ type: "ping", ts: pingId }));
    } catch {
      clearTimeout(timer);
      pendingWsPings.delete(pingId);
      resolve(null);
    }
  });
}

async function measureHttpPing({ record = true } = {}) {
  const t0 = nowPerfMs();
  try {
    const res = await apiFetch(`/api/ui/ping?t=${Date.now()}`, { trackRtt: false });
    if (res.ok) {
      const rtt = Math.max(1, Math.round(nowPerfMs() - t0));
      if (record) recordNetworkRtt(rtt);
      return rtt;
    }
  } catch {}
  return null;
}

async function measurePreferredLinkPing(timeoutMs = 3500, { record = true } = {}) {
  if (liveP2p.isActive()) {
    const p2pRes = await liveP2p.measurePing(timeoutMs);
    if (p2pRes && Number.isFinite(Number(p2pRes.rttMs))) {
      if (record) recordNetworkRtt(p2pRes.rttMs);
      return p2pRes.rttMs;
    }
  }
  if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
    return measureWsPing(timeoutMs, { record });
  }
  return measureHttpPing({ record });
}

async function measureQuietBaselinePing() {
  if (!state.authenticated || !isLiveTransportOpen()) return null;
  const pingOnce = () => measurePreferredLinkPing(3500, { record: false });
  const first = await pingOnce();
  if (first === null) return null;
  if (first >= 350 && state.authenticated && isLiveTransportOpen()) {
    await new Promise((r) => setTimeout(r, 150));
    if (state.authenticated && isLiveTransportOpen()) {
      const second = await pingOnce();
      if (second !== null) {
        const clean = Math.min(first, second);
        recordNetworkRtt(clean);
        return clean;
      }
    }
  }
  recordNetworkRtt(first);
  return first;
}

function scheduleInitialBaselinePing(delayMs = 450) {
  clearTimeout(liveInitialPingTimer);
  liveInitialPingTimer = setTimeout(() => {
    liveInitialPingTimer = null;
    if (!state.authenticated || !isLiveTransportOpen() || state.netStats.probing) return;
    void measureQuietBaselinePing();
  }, delayMs);
}

async function runActiveLinkProbe() {
  if (state.netStats.probing) return;
  state.netStats.probing = true;
  patchNetworkStatusPill();
  try {
    if (!isLiveTransportOpen() && state.authenticated) {
      startLiveTransport();
    }
    if (!liveP2p.isActive() && liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
      liveP2p.resetRetries();
      scheduleWebRtcUpgrade(50);
    }
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
      const rtt = await measurePreferredLinkPing(3500, { record: false });
      if (rtt !== null) samples.push(rtt);
    }
    if (samples.length > 0) {
      samples.sort((a, b) => a - b);
      const medianMs = samples[Math.floor(samples.length / 2)];
      state.netStats.probeMedianMs = medianMs;
      recordNetworkRtt(medianMs);
    }
  } catch {} finally {
    state.netStats.probing = false;
    patchNetworkStatusPill();
  }
}

function resolveP2pRpcRequest(url, options = {}) {
  if (!liveP2p.isActive() || options.bypassP2p === true || options.signal?.aborted) return null;
  const method = String(options.method || "GET").toUpperCase();
  let parsed;
  try {
    parsed = new URL(url, window.location.origin);
  } catch {
    return null;
  }
  if (parsed.origin !== window.location.origin) return null;
  const p = parsed.pathname;

  if (method === "GET" && p === "/api/ui/ping") {
    return { rpcMethod: "ping", params: {} };
  }
  if (method === "GET" && p === "/api/ui/shell/list") {
    return { rpcMethod: "shell_list", params: {} };
  }
  if (method === "GET" && p === "/api/ui/shell/output") {
    return {
      rpcMethod: "shell_output",
      params: {
        id: parsed.searchParams.get("id") || "",
        since: Number(parsed.searchParams.get("since") || 0),
      },
    };
  }
  if (method === "GET" && p === "/api/ui/sessions") {
    const detail = parsed.searchParams.get("detail") || "";
    if (detail) {
      return {
        rpcMethod: "session_detail",
        params: {
          detail,
          step: parsed.searchParams.get("step") || "",
          before: Number(parsed.searchParams.get("before") || 0) || 0,
          limit: Number(parsed.searchParams.get("limit") || 0) || 0,
          version: parsed.searchParams.get("version") || "",
          includeStepDetails: parsed.searchParams.get("includeStepDetails") === "1",
        },
      };
    }
    return {
      rpcMethod: "sessions_list",
      params: { query: parsed.searchParams.toString() },
    };
  }
  if (method === "POST" && (p === "/api/ui/shell/input" || p === "/api/ui/shell/interrupt" || p === "/api/ui/shell/clear" || p === "/api/ui/shell/complete")) {
    let bodyObj = {};
    if (typeof options.body === "string" && options.body.trim()) {
      try {
        bodyObj = JSON.parse(options.body);
      } catch {
        return null;
      }
    }
    const rpcName =
      p === "/api/ui/shell/input"
        ? "shell_input"
        : p === "/api/ui/shell/interrupt"
        ? "shell_interrupt"
        : p === "/api/ui/shell/clear"
        ? "shell_clear"
        : "shell_complete";
    return { rpcMethod: rpcName, params: bodyObj };
  }
  return null;
}

async function apiFetch(url, options = {}) {
  const t0 = nowPerfMs();
  const p2pRpc = resolveP2pRpcRequest(url, options);
  if (p2pRpc) {
    try {
      const rpcRes = await liveP2p.sendRpc(p2pRpc.rpcMethod, p2pRpc.params, { timeoutMs: 4000 });
      state.netStats.p2pRpcCount += 1;
      syncNetMetricsSnapshot();
      if (options.trackRtt === true) {
        recordNetworkRtt(nowPerfMs() - t0);
      } else {
        state.netStats.online = true;
        if (state.netStats.consecutiveFailures > 0) {
          state.netStats.consecutiveFailures = 0;
          if (isLiveTransportOpen()) {
            clearNetworkGraceAlert({ patch: true });
          }
        }
      }
      return { status: rpcRes.status, ok: rpcRes.ok, data: rpcRes.data ?? {} };
    } catch {
      // Transparent 0ms fallback to HTTP fetch if P2P closes or times out mid-flight.
    }
  }
  let res;
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
  } catch (err) {
    if (err?.name !== "AbortError") {
      recordNetworkFailure();
    }
    throw err;
  }
  if (options.trackRtt === true) {
    recordNetworkRtt(nowPerfMs() - t0);
  } else {
    state.netStats.online = true;
    if (state.netStats.consecutiveFailures > 0) {
      state.netStats.consecutiveFailures = 0;
      if (isLiveTransportOpen()) {
        clearNetworkGraceAlert({ patch: true });
      }
    }
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.authenticated) {
    state.authenticated = false;
    stopLiveTransport();
    window.location.reload();
  }
  return { status: res.status, ok: res.ok, data };
}

function wbCopy() {
  return UI_COPY.workbench || {};
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTokensCompact(n) {
  const num = Number(n) || 0;
  if (num <= 0) return "";
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(num >= 100_000_000_000 ? 0 : 1)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 100000 ? 0 : 1)}k`;
  return String(num);
}

function buildChatBasePath() {
  const devId = String(state.deviceId || "").trim();
  return devId ? `/remote/chat/${encodeURIComponent(devId)}` : "/remote/chat";
}

function canonicalizeChatBaseUrl() {
  const targetBase = buildChatBasePath();
  if (parseRouteFromPathname(window.location.pathname)) return;
  const curState = window.history.state;
  const needsStateInit = !curState || typeof curState !== "object" || (!curState.lmcpList && !curState.lmcpDetail);
  const needsPathFix = Boolean(state.deviceId && window.location.pathname !== targetBase);
  if (!needsStateInit && !needsPathFix) return;
  try {
    const nextState = curState && typeof curState === "object" && (curState.lmcpList || curState.lmcpDetail) ? curState : { lmcpList: true };
    const nextPath = state.deviceId ? targetBase : window.location.pathname;
    window.history.replaceState(nextState, "", nextPath + window.location.search);
  } catch {}
}

function parseRouteFromPathname(pathname) {
  const clean = String(pathname || "").replace(/\/+$/, "");
  let m = clean.match(/^\/remote\/chat\/([^/]+)\/([^/]+)\/session\/([^/]+)$/i);
  if (m) {
    try {
      return {
        deviceId: decodeURIComponent(m[1]),
        engine: decodeURIComponent(m[2]).toLowerCase(),
        sessionId: decodeURIComponent(m[3]),
      };
    } catch {
      return { deviceId: m[1], engine: m[2].toLowerCase(), sessionId: m[3] };
    }
  }
  m = clean.match(/^\/remote\/chat\/([^/]+)\/session\/([^/]+)$/i);
  if (!m) {
    m = clean.match(/^\/remote\/chat\/([^/]+)\/session([^/]+)$/i);
  }
  if (!m) return null;
  try {
    return {
      engine: decodeURIComponent(m[1]).toLowerCase(),
      sessionId: decodeURIComponent(m[2]),
    };
  } catch {
    return { engine: m[1].toLowerCase(), sessionId: m[2] };
  }
}

function buildSessionUrl(session) {
  const defaultBase = buildChatBasePath();
  if (!session?.id) return defaultBase;
  const engine = String(session.engine || "").trim() || "session";
  let rawId = String(session.sessionId || session.id || "").trim();
  const prefix = `${engine}:`;
  if (rawId.startsWith(prefix)) rawId = rawId.slice(prefix.length);
  const base =
    !state.deviceId && session.deviceId ? `/remote/chat/${encodeURIComponent(session.deviceId)}` : defaultBase;
  return `${base}/${encodeURIComponent(engine)}/session/${encodeURIComponent(rawId)}`;
}

function syncSessionUrl(session, { replace = false } = {}) {
  if (!session) return;
  const targetPath = buildSessionUrl(session);
  if (!replace) {
    if (window.history.state?.lmcpList || (isPhoneViewport() && !state.enteredDetailFromList)) {
      state.enteredDetailFromList = true;
    }
  } else if (window.history.state?.lmcpFromList) {
    state.enteredDetailFromList = true;
  }
  mobileHistory.scheduleSync({
    routeOp: {
      type: "navigate",
      sessionId: session.id,
      url: targetPath,
      replace,
    },
  });
}

function isMobileOrTabletLayerViewport() {
  return isPhoneViewport() || isTabletViewport() || isDrawerRightViewport();
}

function hasAnyOpenModal() {
  return Boolean(
    state.showCreateModal ||
      state.showProjectModal ||
      state.showPermsModal ||
      state.showQuotaModal ||
      state.showEnvSecretModal ||
      state.filesDeleteModal ||
      state.lightboxImage
  );
}

function hasAnyOpenMenu() {
  return Boolean(state.mobileTopMenuOpen || state.rttPopoverOpen || state.ringPopoverOpen || state.openCombo);
}

function closeAllTransientMenus({ patch = true } = {}) {
  let changed = false;
  if (state.openCombo) {
    changed = true;
    if (patch) dismissOpenComboInPlace({ skipHistorySync: true });
    else {
      state.openCombo = "";
      state.openComboFromPlus = false;
      state.comboQuery = "";
    }
  }
  if (state.ringPopoverOpen) {
    changed = true;
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    if (patch) patchRingWrapOnly({ skipHistorySync: true });
  }
  if (state.mobileTopMenuOpen) {
    changed = true;
    state.mobileTopMenuOpen = false;
    if (patch) {
      const menuEl = document.querySelector(".topbar-more-popover");
      if (menuEl) menuEl.remove();
      const menuBtn = document.querySelector('[data-action="toggle-topbar-menu"]');
      if (menuBtn) {
        menuBtn.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    }
  }
  if (state.rttPopoverOpen) {
    changed = true;
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
    if (patch) {
      for (const pop of document.querySelectorAll("#rtt-popover")) pop.remove();
    }
  }
  return changed;
}

function closeActiveModal({ patch = true } = {}) {
  if (state.filesDeleteModal?.deleting) return false;
  if (!hasAnyOpenModal()) return false;
  state.showCreateModal = false;
  state.showProjectModal = false;
  state.showPermsModal = false;
  state.showQuotaModal = false;
  state.filesDeleteModal = null;
  state.lightboxImage = null;
  closeEnvSecretModalState();
  if (patch) render({ skipHistorySync: true });
  return true;
}

function closeActiveDrawer({ patch = true } = {}) {
  let changed = false;
  if (state.tabletDrawerOpen) {
    state.tabletDrawerOpen = false;
    changed = true;
  }
  if (state.rightPanelOpen && isDrawerRightViewport()) {
    persistActiveRightWorkspaceState();
    state.rightPanelOpen = false;
    localStorage.setItem("lmcp_ui_right_open", "0");
    changed = true;
  }
  if (changed && patch) {
    patchDrawerClassesOnly({ skipHistorySync: true });
  }
  return changed;
}

function getActiveReturnSession() {
  const sid = String(state.selectedId || "").trim();
  if (!sid || state.hiddenSessionIds.has(sid)) return null;
  if (state.activeDetail && state.activeDetail.id === sid) return state.activeDetail;
  return state.sessions.find((s) => s.id === sid) || null;
}

function renderMobileActiveReturnBarMarkup() {
  const activeSess = getActiveReturnSession();
  if (!activeSess) return "";
  const wb = wbCopy();
  const label = wb.resumeActiveChat || "Resume active chat";
  const title = activeSess.title || UI_COPY.session.untitled;
  const stClass = `status-${esc(activeSess.status || "ready")}`;
  return `
    <button
      type="button"
      id="mobile-active-return-bar"
      class="mobile-active-return-bar"
      data-action="resume-active-session"
      aria-label="${esc(label)}: ${esc(title)}"
    >
      <span class="status-pill ${stClass}" aria-hidden="true"><span class="status-dot"></span></span>
      <span class="mobile-active-return-label">${esc(label)}</span>
      <span class="mobile-active-return-title">${esc(title)}</span>
      <span class="mobile-active-return-arrow" aria-hidden="true">${ICONS.chevronRight}</span>
    </button>
  `;
}

function patchMobileActiveReturnSlot() {
  const slot = document.getElementById("mobile-active-return-slot");
  if (slot) {
    slot.innerHTML = renderMobileActiveReturnBarMarkup();
  }
}

function patchDrawerClassesOnly({ skipHistorySync = false } = {}) {
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (!shell || !bodyEl) {
    render({ skipHistorySync });
    return;
  }
  shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
  shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
  bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("right-panel-open", Boolean(state.rightPanelOpen));
  const backdrop = bodyEl.querySelector(".drawer-backdrop");
  if (backdrop) {
    backdrop.style.removeProperty("--drawer-backdrop-alpha");
  }
  const rightPane = document.getElementById("right-pane-region");
  if (rightPane) {
    if (state.rightPanelOpen && !rightPane.firstElementChild) {
      patchRightPane();
    }
    rightPane.setAttribute("aria-hidden", state.rightPanelOpen ? "false" : "true");
  }
  const wsBtn = document.querySelector('.detail-header-actions [data-action="toggle-right-panel"]');
  if (wsBtn) {
    wsBtn.classList.toggle("btn-gold", Boolean(state.rightPanelOpen));
    const wsLabel = state.rightPanelOpen ? wbCopy().toolsClose || "Close" : wbCopy().toolsBtn || "Workspace";
    wsBtn.title = wsLabel;
    wsBtn.setAttribute("aria-label", wsLabel);
  }
  applyEffectivePaneWidths();
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function patchMasterDetailClassesOnly({ skipHistorySync = false } = {}) {
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (!shell || !bodyEl) {
    render({ skipHistorySync });
    return;
  }
  shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
  shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
  bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  bodyEl.classList.toggle("right-panel-open", Boolean(state.rightPanelOpen));
  patchMobileActiveReturnSlot();
  if (!state.mobileDetailOpen) {
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  }
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function enterBackToListState({ useRender = true } = {}) {
  clearColdDeepLinkRetry();
  state.mobileDetailOpen = false;
  state.loadingDetailFor = "";
  state.showDetailSkeleton = "";
  clearTimeout(detailSkeletonTimer);
  if (detailAbort) {
    try { detailAbort.abort(); } catch {}
  }
  const fromList = Boolean(state.enteredDetailFromList || window.history.state?.lmcpFromList);
  state.enteredDetailFromList = false;
  mobileHistory.scheduleSync({
    routeOp: {
      type: "back-to-list",
      basePath: buildChatBasePath(),
      fromList,
    },
  });
  if (useRender) {
    render({ skipHistorySync: true });
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  } else {
    patchMasterDetailClassesOnly({ skipHistorySync: true });
  }
}

function resumeActiveSession({ usePatchMasterDetail = false } = {}) {
  const activeSess = getActiveReturnSession();
  if (!activeSess) return false;
  const listEl = document.getElementById("session-list-region");
  if (listEl && !state.mobileDetailOpen) {
    state.sessionListScrollTop = listEl.scrollTop || 0;
  }
  state.tabletDrawerOpen = false;
  closeAllTransientMenus({ patch: false });
  state.mobileDetailOpen = true;
  state.enteredDetailFromList = true;
  if (!state.activeDetail || state.activeDetail.id !== activeSess.id) {
    const cached = getDetailCache(activeSess.id);
    state.activeDetail = cached?.session || { ...activeSess, timeline: [] };
  }
  const savedAnchor = getSessionReadingAnchor(activeSess.id);
  state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
  syncSessionUrl(state.activeDetail, { replace: false });
  const detailPane = document.getElementById("detail-pane-region");
  if (usePatchMasterDetail && detailPane && detailPane.querySelector("#detail-header-region")) {
    patchMasterDetailClassesOnly({ skipHistorySync: true });
  } else {
    patchDetailPaneOnly({ skipHistorySync: true });
  }
  syncLiveSubscription();
  void fetchSessionDetail(activeSess.id, { silent: true }).then((res) => {
    if (res && !res.unchanged && !res.aborted && state.selectedId === activeSess.id) {
      patchLiveRegions({ timelineChanged: true });
    }
  });
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  }
  return true;
}

const mobileHistory = createMobileHistoryController({
  getHref: () => `${window.location.pathname}${window.location.search}`,
  getDetailHref: () => {
    if (state.activeDetail) return buildSessionUrl(state.activeDetail);
    if (state.selectedId && state.mobileDetailOpen) {
      const idx = state.selectedId.indexOf(":");
      if (idx > 0) {
        return buildSessionUrl({
          id: state.selectedId,
          engine: state.selectedId.slice(0, idx),
          sessionId: state.selectedId.slice(idx + 1),
        });
      }
      return window.location.pathname;
    }
    return "";
  },
  getPathname: () => window.location.pathname,
  getSnapshot: () => ({
    mobileOrTablet: isMobileOrTabletLayerViewport(),
    phoneViewport: isPhoneViewport(),
    tabletViewport: isTabletViewport(),
    rightDrawerViewport: isDrawerRightViewport(),
    isPhoneDetail: isPhoneViewport() && Boolean(state.mobileDetailOpen),
    mobileDetailOpen: Boolean(state.mobileDetailOpen),
    rightPanelOpen: Boolean(state.rightPanelOpen),
    tabletDrawerOpen: Boolean(state.tabletDrawerOpen),
    hasModal: hasAnyOpenModal(),
    modalLocked: Boolean(state.filesDeleteModal?.deleting),
    hasMenu: hasAnyOpenMenu(),
  }),
  getBaseState: () => {
    const activeId = state.activeDetail?.id || state.selectedId || "";
    if (activeId && (!isPhoneViewport() || state.mobileDetailOpen)) {
      return {
        lmcpDetail: activeId,
        lmcpFromList: Boolean(state.enteredDetailFromList),
      };
    }
    return { lmcpList: true };
  },
  onCloseMenu: () => closeAllTransientMenus({ patch: true }),
  onCloseModal: () => closeActiveModal({ patch: true }),
  onCloseDrawer: () => closeActiveDrawer({ patch: true }),
  onRestoreDrawer: (layer) => {
    if (layer === "right-panel" && isDrawerRightViewport()) {
      state.rightPanelOpen = true;
      localStorage.setItem("lmcp_ui_right_open", "1");
      if (isTabletViewport()) state.tabletDrawerOpen = false;
      patchDrawerClassesOnly({ skipHistorySync: true });
      void syncRightPanelForSession();
      return true;
    }
    if (layer === "tablet-drawer" && isTabletViewport()) {
      state.tabletDrawerOpen = true;
      state.rightPanelOpen = false;
      patchDrawerClassesOnly({ skipHistorySync: true });
      return true;
    }
    return false;
  },
  onRouteBackToList: () => {
    clearColdDeepLinkRetry();
    state.mobileDetailOpen = false;
    state.enteredDetailFromList = false;
    render({ skipHistorySync: true });
    const listEl = document.getElementById("session-list-region");
    if (listEl && state.sessionListScrollTop > 0) {
      listEl.scrollTop = state.sessionListScrollTop;
    }
  },
  onRouteToSession: async (evState, { allowSameSelected = false } = {}) => {
    const parsed = parseRouteFromPathname(window.location.pathname);
    if (!parsed) return false;
    const coldTarget = resolveColdDeepLinkTarget({
      route: parsed,
      sessions: state.sessions,
      canReply: Boolean(state.capabilities?.agents),
      untitledLabel: UI_COPY.session.untitled,
    });
    if (!coldTarget) return false;
    const targetId = coldTarget.targetId;
    if (!allowSameSelected && targetId === state.selectedId) return false;
    captureAndPersistActiveTimelineAnchor();
    persistActiveRightWorkspaceState();
    const savedAnchor = getSessionReadingAnchor(targetId);
    state.selectedId = targetId;
    state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
    state.mobileDetailOpen = true;
    state.enteredDetailFromList = Boolean(evState?.lmcpFromList);
    state.activeDetail = getDetailCache(targetId)?.session || coldTarget.seedSession;
    syncLiveSubscription();
    render({ skipHistorySync: true });
    await fetchSessionDetail(targetId, {
      silent: Boolean(state.activeDetail?.timeline?.length),
      preserveDeepLinkSeed: Boolean(coldTarget.seedSession?._coldDeepLinkPending),
    });
    if (state.selectedId === targetId && state.activeDetail?._coldDeepLinkPending) {
      scheduleColdDeepLinkRetry(targetId);
    }
    render({ skipHistorySync: true });
    if (state.rightPanelOpen) void syncRightPanelForSession();
    return true;
  },
});

function matchSessionForRoute(route, sessions) {
  if (!route || !Array.isArray(sessions) || sessions.length === 0) return null;
  const eng = route.engine;
  const sid = route.sessionId;
  const composite = `${eng}:${sid}`;
  return (
    sessions.find((s) => s.id === composite) ||
    sessions.find((s) => String(s.engine || "").toLowerCase() === eng && s.sessionId === sid) ||
    sessions.find((s) => s.id === sid || s.sessionId === sid) ||
    null
  );
}

function extractUrlSecret() {
  const url = new URL(window.location.href);
  let key = (
    url.searchParams.get("secret-key") ||
    url.searchParams.get("secret_key") ||
    url.searchParams.get("key") ||
    ""
  ).trim();
  let changed = false;
  if (key) {
    url.searchParams.delete("secret-key");
    url.searchParams.delete("secret_key");
    url.searchParams.delete("key");
    changed = true;
  }
  if (!key && url.hash.startsWith("#")) {
    const hashParams = new URLSearchParams(url.hash.slice(1));
    key = (hashParams.get("k") || hashParams.get("secret-key") || hashParams.get("key") || "").trim();
    if (key) {
      url.hash = "";
      changed = true;
    }
  }
  if (changed) {
    window.history.replaceState(null, "", url.pathname + url.search);
  }
  return key;
}

function stripAnsiControls(rawText) {
  return String(rawText || "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r(?!\n)/g, "\n");
}

function buildTerminalVisualLines(chunks) {
  const lines = [];
  let activeStdout = null;

  const applyControlEdits = (target, text) => {
    let buf = target.buf;
    let col = target.col;
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\n") {
        lines.push({ stream: target.stream, data: buf });
        buf = "";
        col = 0;
        i += 1;
        continue;
      }
      if (ch === "\r") {
        col = 0;
        i += 1;
        continue;
      }
      if (ch === "\x08") {
        if (col > 0) col -= 1;
        i += 1;
        continue;
      }
      if (ch === "\x1b") {
        if (text[i + 1] === "]") {
          const bel = text.indexOf("\x07", i + 2);
          const st = text.indexOf("\x1b\\", i + 2);
          const end = bel >= 0 && (st < 0 || bel < st) ? bel + 1 : st >= 0 ? st + 2 : text.length;
          i = end;
          continue;
        }
        if (text[i + 1] === "[") {
          const rest = text.slice(i + 2);
          const m = rest.match(/^([0-9;?]*)([A-Za-z@`])/);
          if (m) {
            const params = m[1];
            const final = m[2];
            if (final === "m") {
              const seq = m[0];
              buf = `${buf.slice(0, col)}\x1b[${seq}${buf.slice(col)}`;
              col += 2 + seq.length;
            } else if (final === "K") {
              const mode = Number(params || 0);
              if (mode === 2) {
                buf = "";
                col = 0;
              } else if (mode === 1) {
                buf = " ".repeat(col) + buf.slice(col);
              } else {
                buf = buf.slice(0, col);
              }
            } else if (final === "G") {
              const targetCol = Math.max(1, Number(params || 1)) - 1;
              col = Math.min(targetCol, buf.length);
            } else if (final === "J" && (params === "2" || params === "3")) {
              lines.length = 0;
              buf = "";
              col = 0;
            }
            i += 2 + m[0].length;
            continue;
          }
        }
      }
      if (col < buf.length && buf[col] === "\x1b") {
        const sgr = buf.slice(col).match(/^\x1b\[[0-9;]*m/);
        if (sgr) {
          col += sgr[0].length;
        }
      }
      if (col >= buf.length) {
        buf += ch;
      } else {
        buf = buf.slice(0, col) + ch + buf.slice(col + 1);
      }
      col += 1;
      i += 1;
    }
    target.buf = buf;
    target.col = col;
  };

  for (const chunk of chunks) {
    const stream = chunk.stream || "stdout";
    if (stream === "input" || stream === "meta") {
      if (activeStdout && activeStdout.buf) {
        lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
      }
      activeStdout = null;
      lines.push({ stream, data: String(chunk.data || "") });
      continue;
    }
    if (!activeStdout || activeStdout.stream !== stream) {
      if (activeStdout && activeStdout.buf) {
        lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
      }
      activeStdout = { stream, buf: "", col: 0 };
    }
    applyControlEdits(activeStdout, String(chunk.data || ""));
  }
  if (activeStdout && activeStdout.buf) {
    lines.push({ stream: activeStdout.stream, data: activeStdout.buf });
  }
  return lines;
}

function ansi256ToCss(idx) {
  const n = Number(idx);
  if (!Number.isInteger(n) || n < 0 || n > 255) return "";
  const base16 = [
    "#2e2b27", "#ef6b6b", "#4ec994", "#dfb053", "#6ca6f5", "#c78ff7", "#5bc9d1", "#e9e4db",
    "#8f8980", "#ff8c8c", "#72e0ae", "#f5cd79", "#8ec0ff", "#dbb0ff", "#80e3eb", "#ffffff",
  ];
  if (n < 16) return base16[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const c = n - 16;
  const levels = [0, 95, 135, 175, 215, 255];
  const r = levels[Math.floor(c / 36)];
  const g = levels[Math.floor((c % 36) / 6)];
  const b = levels[c % 6];
  return `rgb(${r},${g},${b})`;
}

function renderAnsiHtml(rawText) {
  const text = String(rawText || "");
  const re = /\x1b\[([0-9;]*)m/g;
  let out = "";
  let lastIdx = 0;
  let fgClass = "";
  let fgCustom = "";
  let bgClass = "";
  let bgCustom = "";
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;

  const emit = (slice) => {
    if (!slice) return;
    const classes = [];
    const styles = [];
    if (bold) classes.push("ansi-bold");
    if (dim) classes.push("ansi-dim");
    if (italic) classes.push("ansi-italic");
    if (underline) classes.push("ansi-underline");
    if (fgClass) classes.push(`ansi-fg-${fgClass}`);
    if (bgClass) classes.push(`ansi-bg-${bgClass}`);
    if (fgCustom) styles.push(`color:${fgCustom}`);
    if (bgCustom) styles.push(`background-color:${bgCustom}`);
    const safe = esc(slice);
    if (!classes.length && !styles.length) {
      out += safe;
      return;
    }
    const clsAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
    const styleAttr = styles.length ? ` style="${styles.join(";")}"` : "";
    out += `<span${clsAttr}${styleAttr}>${safe}</span>`;
  };

  let m;
  while ((m = re.exec(text)) !== null) {
    emit(text.slice(lastIdx, m.index));
    lastIdx = re.lastIndex;
    const codes = (m[1] || "0").split(";").map((c) => Number(c || 0));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0) {
        fgClass = "";
        fgCustom = "";
        bgClass = "";
        bgCustom = "";
        bold = false;
        dim = false;
        italic = false;
        underline = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 3) {
        italic = true;
      } else if (code === 4) {
        underline = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) {
        italic = false;
      } else if (code === 24) {
        underline = false;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        fgClass = String(code);
        fgCustom = "";
      } else if (code === 39) {
        fgClass = "";
        fgCustom = "";
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        bgClass = String(code);
        bgCustom = "";
      } else if (code === 49) {
        bgClass = "";
        bgCustom = "";
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = codes[i + 1];
        let colorVal = "";
        if (mode === 5 && codes[i + 2] !== undefined) {
          colorVal = ansi256ToCss(codes[i + 2]);
          i += 2;
        } else if (mode === 2 && codes[i + 4] !== undefined) {
          const r = Math.max(0, Math.min(255, Math.floor(codes[i + 2])));
          const g = Math.max(0, Math.min(255, Math.floor(codes[i + 3])));
          const b = Math.max(0, Math.min(255, Math.floor(codes[i + 4])));
          colorVal = `rgb(${r},${g},${b})`;
          i += 4;
        }
        if (colorVal) {
          if (isFg) {
            fgCustom = colorVal;
            fgClass = "";
          } else {
            bgCustom = colorVal;
            bgClass = "";
          }
        }
      }
    }
  }
  emit(text.slice(lastIdx));
  return out;
}

/* Mobile VisualViewport & Outer-Scroll Guard (ported from DSH viewport.ts) */
function bindMobileViewportEngine() {
  const vv = window.visualViewport;
  const inputSelector = 'textarea, input:not([type="checkbox"])';
  let rafId = 0;

  const updateViewportVars = () => {
    const usesVisualVp = isPhoneViewport() || mqShortLandscape.matches;
    if (!usesVisualVp || (vv && vv.scale !== 1)) {
      document.documentElement.style.removeProperty("--app-vh");
      document.documentElement.style.removeProperty("--app-vtop");
      return;
    }
    if (!document.activeElement?.matches(inputSelector)) {
      document.documentElement.style.removeProperty("--app-vh");
      document.documentElement.style.removeProperty("--app-vtop");
      return;
    }
    document.documentElement.style.setProperty("--app-vh", `${vv?.height ?? window.innerHeight}px`);
    document.documentElement.style.setProperty("--app-vtop", `${vv?.offsetTop ?? 0}px`);
    if (state.stickyBottom) {
      scrollTimelineToBottom();
    } else {
      updateScrollBottomPill();
    }
  };

  const scheduleUpdate = () => {
    updateViewportVars();
    applyEffectivePaneWidths();
    positionComposerPopovers();
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      updateViewportVars();
      positionComposerPopovers();
    });
  };

  vv?.addEventListener("resize", scheduleUpdate);
  vv?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  document.addEventListener("focusin", (e) => {
    if (e.target instanceof Element && e.target.matches(inputSelector)) {
      scheduleUpdate();
    }
  });
  document.addEventListener("focusout", () => {
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(updateViewportVars);
  });

  // Prevent mobile page bounce outside scrollable containers
  document.addEventListener(
    "touchmove",
    (event) => {
      if (!isPhoneViewport() || event.touches.length !== 1) return;
      for (
        let el = event.target instanceof Element ? event.target : null;
        el && el !== document.body;
        el = el.parentElement
      ) {
        const st = getComputedStyle(el);
        const canY = /(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight;
        const canX = /(auto|scroll)/.test(st.overflowX) && el.scrollWidth > el.clientWidth;
        if (canY || canX) return;
      }
      event.preventDefault();
    },
    { passive: false }
  );

  // Sync browser Back / Forward and layered mobile/tablet overlay stack
  window.addEventListener("popstate", (ev) => {
    void mobileHistory.handlePopstate(ev);
  });

  mqPhone.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqTablet.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqNarrow.addEventListener("change", () => {
    state.tabletDrawerOpen = false;
    render();
  });
  mqUltrawide.addEventListener("change", () => {
    applyEffectivePaneWidths();
  });
}

let swipeGestureBound = false;

function bindMobileSwipeGestureEngine() {
  if (swipeGestureBound) return;
  swipeGestureBound = true;

  let activeGesture = null;
  let settleTimer = null;
  let settleTransitionClean = null;

  const finalizeSettle = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (typeof settleTransitionClean === "function") {
      const fn = settleTransitionClean;
      settleTransitionClean = null;
      fn();
    }
    const shell = document.getElementById("cockpit-shell");
    const bodyEl = document.getElementById("cockpit-body");
    const detailPane = document.getElementById("detail-pane-region");
    const rightPane = document.getElementById("right-pane-region");
    const sessionPane = document.querySelector(".session-pane");
    const backdrop = bodyEl?.querySelector(".drawer-backdrop");
    shell?.classList.remove("is-swiping-master-detail");
    bodyEl?.classList.remove("is-swiping-master-detail", "is-swiping-drawer");
    if (backdrop) backdrop.style.removeProperty("--drawer-backdrop-alpha");
    for (const el of [detailPane, rightPane, sessionPane]) {
      if (!el) continue;
      el.classList.remove("is-gesture-dragging", "is-gesture-settling");
      el.style.removeProperty("transform");
    }
  };

  document.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) {
        if (activeGesture) {
          activeGesture = null;
          finalizeSettle();
        }
        return;
      }
      if (!isMobileOrTabletLayerViewport()) return;
      if (hasAnyOpenModal() || hasAnyOpenMenu()) return;
      if (state.editingSessionId) return;

      const touch = e.touches[0];
      const startX = Number(touch.clientX);
      const startY = Number(touch.clientY);
      const vw = window.innerWidth || document.documentElement.clientWidth || 390;
      if (isPointInIosEdgeHotZone(startX, vw, IOS_EDGE_GUARD_PX)) return;

      const shell = document.getElementById("cockpit-shell");
      if (isSwipeBlockedTarget(e.target, { rootEl: shell })) return;

      if (settleTimer || settleTransitionClean) {
        finalizeSettle();
      }

      const now = nowPerfMs();
      activeGesture = {
        startX,
        startY,
        startTime: now,
        lock: "pending",
        mode: "",
        lockDx: 0,
        paneWidth: vw,
        samples: [{ x: startX, t: now }],
      };
    },
    { passive: true }
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!activeGesture) return;
      if (e.touches.length !== 1) {
        activeGesture = null;
        finalizeSettle();
        return;
      }
      const touch = e.touches[0];
      const curX = Number(touch.clientX);
      const curY = Number(touch.clientY);
      const dx = curX - activeGesture.startX;
      const dy = curY - activeGesture.startY;
      const now = nowPerfMs();

      if (activeGesture.lock === "pending") {
        const dir = evaluateSwipeDirectionLock(dx, dy);
        if (dir === "pending") return;
        if (dir === "rejected") {
          activeGesture = null;
          return;
        }
        const mode = resolveSwipeTransitionMode({
          direction: dir,
          isPhone: isPhoneViewport(),
          isTablet: isTabletViewport(),
          isNarrowDrawer: mqNarrow.matches,
          mobileDetailOpen: Boolean(state.mobileDetailOpen),
          rightPanelOpen: Boolean(state.rightPanelOpen),
          tabletDrawerOpen: Boolean(state.tabletDrawerOpen),
          hasActiveSession: Boolean(getActiveReturnSession()),
        });
        if (!mode) {
          activeGesture = null;
          return;
        }

        const shell = document.getElementById("cockpit-shell");
        const bodyEl = document.getElementById("cockpit-body");
        const detailPane = document.getElementById("detail-pane-region");
        const rightPane = document.getElementById("right-pane-region");
        const sessionPane = document.querySelector(".session-pane");
        const vw = window.innerWidth || document.documentElement.clientWidth || 390;

        if (mode === "open-right" || mode === "close-right") {
          if (!rightPane) {
            activeGesture = null;
            return;
          }
          if (mode === "open-right" && !rightPane.firstElementChild) {
            patchRightPane();
          }
          const rw = rightPane.getBoundingClientRect().width;
          activeGesture.paneWidth = rw > 20 ? rw : vw;
          rightPane.classList.add("is-gesture-dragging");
          if (!isPhoneViewport()) bodyEl?.classList.add("is-swiping-drawer");
        } else if (mode === "open-left" || mode === "close-left") {
          if (!sessionPane) {
            activeGesture = null;
            return;
          }
          const lw = sessionPane.getBoundingClientRect().width;
          activeGesture.paneWidth = lw > 20 ? lw : Math.min(360, Math.round(vw * 0.84));
          sessionPane.classList.add("is-gesture-dragging");
          bodyEl?.classList.add("is-swiping-drawer");
        } else {
          if (!shell || !bodyEl || !detailPane) {
            activeGesture = null;
            return;
          }
          if (mode === "open-detail" && !detailPane.querySelector("#detail-header-region")) {
            const activeSess = getActiveReturnSession();
            if (activeSess && (!state.activeDetail || state.activeDetail.id !== activeSess.id)) {
              state.activeDetail = getDetailCache(activeSess.id)?.session || { ...activeSess, timeline: [] };
            }
            patchDetailPaneOnly({ skipHistorySync: true });
          }
          patchMobileActiveReturnSlot();
          hideTitleTooltip();
          activeGesture.paneWidth = vw;
          shell.classList.add("is-swiping-master-detail");
          bodyEl.classList.add("is-swiping-master-detail");
          detailPane.classList.add("is-gesture-dragging");
        }

        activeGesture.lock = "horizontal";
        activeGesture.mode = mode;
        activeGesture.lockDx = dx;
      }

      if (activeGesture.lock !== "horizontal") return;
      if (e.cancelable) e.preventDefault();

      activeGesture.samples.push({ x: curX, t: now });
      while (activeGesture.samples.length > 2 && now - activeGesture.samples[0].t > 120) {
        activeGesture.samples.shift();
      }

      const netDx = dx - activeGesture.lockDx;
      const w = activeGesture.paneWidth;
      const bodyEl = document.getElementById("cockpit-body");
      const detailPane = document.getElementById("detail-pane-region");
      const rightPane = document.getElementById("right-pane-region");
      const sessionPane = document.querySelector(".session-pane");
      const backdrop = bodyEl?.querySelector(".drawer-backdrop");

      if (activeGesture.mode === "close-right" && rightPane) {
        const tx = Math.max(0, Math.min(w, netDx));
        rightPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop && !isPhoneViewport()) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.max(0, 1 - tx / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "open-right" && rightPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        const tx = Math.max(0, w - dist);
        rightPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop && !isPhoneViewport()) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.min(1, dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "close-left" && sessionPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        sessionPane.style.transform = `translate3d(${Math.round(-dist)}px, 0, 0)`;
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.max(0, 1 - dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "open-left" && sessionPane) {
        const dist = Math.max(0, Math.min(w, netDx));
        const tx = Math.min(0, -w + dist);
        sessionPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", String(Math.min(1, dist / Math.max(1, w))));
        }
      } else if (activeGesture.mode === "close-detail" && detailPane) {
        const tx = Math.max(0, Math.min(w, netDx));
        detailPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
      } else if (activeGesture.mode === "open-detail" && detailPane) {
        const dist = Math.max(0, Math.min(w, -netDx));
        const tx = Math.max(0, w - dist);
        detailPane.style.transform = `translate3d(${Math.round(tx)}px, 0, 0)`;
      }
    },
    { passive: false }
  );

  const onTouchFinish = (e) => {
    if (!activeGesture) return;
    const g = activeGesture;
    activeGesture = null;
    if (g.lock !== "horizontal") return;

    const endTouch = e.changedTouches?.[0];
    const lastSample = g.samples[g.samples.length - 1] || { x: g.startX, t: g.startTime };
    const endX = endTouch ? Number(endTouch.clientX) : lastSample.x;
    const refSample = g.samples[0] || { x: g.startX, t: g.startTime };
    const netDx = endX - g.startX - g.lockDx;
    const expectsPositive = g.mode === "close-right" || g.mode === "close-detail" || g.mode === "open-left";
    const distancePx = expectsPositive ? Math.max(0, netDx) : Math.max(0, -netDx);
    const dt = Math.max(1, nowPerfMs() - refSample.t);
    const signedDelta = expectsPositive ? endX - refSample.x : refSample.x - endX;
    const velocityPxPerMs = Math.max(0, signedDelta / dt);
    const commit =
      e.type !== "touchcancel" &&
      shouldCommitSwipe({
        distancePx,
        containerWidth: g.paneWidth,
        velocityPxPerMs,
      });

    const rightPane = document.getElementById("right-pane-region");
    const sessionPane = document.querySelector(".session-pane");
    const detailPane = document.getElementById("detail-pane-region");

    if (g.mode === "close-right" || g.mode === "open-right") {
      if (rightPane) {
        rightPane.classList.remove("is-gesture-dragging");
        void rightPane.offsetWidth;
        rightPane.style.removeProperty("transform");
      }
      if (commit) {
        const opening = g.mode === "open-right";
        if (!opening) persistActiveRightWorkspaceState();
        state.rightPanelOpen = opening;
        localStorage.setItem("lmcp_ui_right_open", opening ? "1" : "0");
        if (opening && isTabletViewport()) state.tabletDrawerOpen = false;
        patchDrawerClassesOnly();
        if (opening) void syncRightPanelForSession();
      } else {
        const bodyEl = document.getElementById("cockpit-body");
        const backdrop = bodyEl?.querySelector(".drawer-backdrop");
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", state.rightPanelOpen ? "1" : "0");
        }
      }
      settleTimer = setTimeout(finalizeSettle, 180);
      return;
    }

    if (g.mode === "close-left" || g.mode === "open-left") {
      if (sessionPane) {
        sessionPane.classList.remove("is-gesture-dragging");
        void sessionPane.offsetWidth;
        sessionPane.style.removeProperty("transform");
      }
      if (commit) {
        const opening = g.mode === "open-left";
        state.tabletDrawerOpen = opening;
        if (opening && isTabletViewport()) {
          state.rightPanelOpen = false;
          localStorage.setItem("lmcp_ui_right_open", "0");
        }
        patchDrawerClassesOnly();
      } else {
        const bodyEl = document.getElementById("cockpit-body");
        const backdrop = bodyEl?.querySelector(".drawer-backdrop");
        if (backdrop) {
          backdrop.style.setProperty("--drawer-backdrop-alpha", state.tabletDrawerOpen ? "1" : "0");
        }
      }
      settleTimer = setTimeout(finalizeSettle, 180);
      return;
    }

    if ((g.mode === "close-detail" || g.mode === "open-detail") && detailPane) {
      detailPane.classList.remove("is-gesture-dragging");
      detailPane.classList.add("is-gesture-settling");
      void detailPane.offsetWidth;

      const targetTx =
        (g.mode === "close-detail" && commit) || (g.mode === "open-detail" && !commit)
          ? "translate3d(100%, 0, 0)"
          : "translate3d(0, 0, 0)";
      detailPane.style.transform = targetTx;

      if (commit) {
        if (g.mode === "close-detail") {
          enterBackToListState({ useRender: false });
        } else {
          resumeActiveSession({ usePatchMasterDetail: true });
        }
      }

      const onEnd = (ev) => {
        if (ev.target !== detailPane || ev.propertyName !== "transform") return;
        finalizeSettle();
      };
      settleTransitionClean = () => {
        detailPane.removeEventListener("transitionend", onEnd);
      };
      detailPane.addEventListener("transitionend", onEnd);
      settleTimer = setTimeout(finalizeSettle, 190);
    }
  };

  document.addEventListener("touchend", onTouchFinish, { passive: true });
  document.addEventListener("touchcancel", onTouchFinish, { passive: true });
}

async function bootstrap() {
  applyTheme(state.theme, { persist: false });
  syncLanguage();
  bindThemeSyncEngine();
  bindMobileViewportEngine();
  bindMobileSwipeGestureEngine();
  bindSelectionQuoteEngine();
  bindVisibilitySyncEngine();
  installUiVersionWatcher();

  state.pendingRoute = parseRouteFromPathname(window.location.pathname);
  if (state.pendingRoute?.engine && state.pendingRoute?.sessionId) {
    state.selectedId = `${state.pendingRoute.engine}:${state.pendingRoute.sessionId}`;
    state.mobileDetailOpen = true;
  }

  const urlSecret = extractUrlSecret();
  if (urlSecret) {
    const loginRes = await apiFetch("/api/ui/login", {
      method: "POST",
      body: JSON.stringify({ key: urlSecret }),
    });
    if (!loginRes.ok) {
      state.authenticated = false;
      window.location.reload();
      return;
    }
  }

  const loaded = await loadCockpitData({ initial: true });
  if (!loaded) {
    return;
  }
  state.booting = false;
  render();
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  } else if (!isPhoneViewport()) {
    const prewarmRightKit = () => { void ensureWorkspaceKit().catch(() => {}); };
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(prewarmRightKit, { timeout: 2500 });
    } else {
      setTimeout(prewarmRightKit, 1400);
    }
  }
  if (!state.quotaData) {
    const loadQuotaIdle = () => { void loadQuotaOverview({ refresh: false }); };
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(loadQuotaIdle, { timeout: 2200 });
    } else {
      setTimeout(loadQuotaIdle, 1500);
    }
  }
  scheduleInitialTopPrefetch();
  if (document.documentElement.dataset.pagehideBound !== "1") {
    document.documentElement.dataset.pagehideBound = "1";
    window.addEventListener("pagehide", () => {
      captureAndPersistActiveTimelineAnchor();
      persistActiveRightWorkspaceState();
    });
  }
  startLiveTransport();
}

function scheduleInitialTopPrefetch() {
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(async () => {
    const visible = getFilteredSessions();
    const candidates = visible
      .filter((s) => s && s.id && s.id !== state.selectedId && !getDetailCache(s.id)?.session)
      .slice(0, 2);
    for (const item of candidates) {
      if (state.selectedId && state.loadingDetailFor) break;
      await prefetchSessionDetail(item.id);
    }
  }, 350);
}

function buildSessionListQueryParams({ offset = 0, limit = 0, projectOverride = "" } = {}) {
  const params = new URLSearchParams();
  const effProjects = projectOverride ? [projectOverride] : state.projectFilters;
  const effectiveView =
    state.sessionView === "projects" && effProjects.length === 0 && !state.searchQuery.trim() ? "projects" : "recent";
  params.set("view", projectOverride ? "projects" : effectiveView);
  for (const eng of state.engineFilters) {
    if (eng && eng !== "all") params.append("engine", eng);
  }
  for (const proj of effProjects) {
    if (proj && proj !== "all") params.append("project", proj);
  }
  if (state.runningOnly) params.set("running", "1");
  if (state.searchQuery.trim()) params.set("q", state.searchQuery.trim());
  if (offset > 0) params.set("offset", String(offset));
  if (limit > 0) {
    params.set("limit", String(limit));
  } else if (effectiveView === "recent" && !projectOverride) {
    params.set("limit", state.searchQuery.trim() ? "60" : "30");
  }
  if (!projectOverride && effectiveView === "projects") {
    params.set("perProject", "5");
    params.set("recentDays", "7");
    params.set("ungroupedLimit", "20");
  }
  return params;
}

function mergeSessionRecords(existingList, incomingList, { prepend = false } = {}) {
  const byId = new Map();
  if (prepend) {
    for (const s of incomingList) if (s?.id) byId.set(s.id, s);
    for (const s of existingList) if (s?.id && !byId.has(s.id)) byId.set(s.id, s);
  } else {
    for (const s of existingList) if (s?.id) byId.set(s.id, s);
    for (const s of incomingList) if (s?.id) byId.set(s.id, s);
  }
  return Array.from(byId.values());
}

function syncCreateModelSelection(engine, { resetFromSaved = true } = {}) {
  const eng = engine || state.createEngine;
  if (!eng) {
    state.createModel = "";
    state.createEffort = "";
    return;
  }
  const cat = resolveEngineCatalog(eng);
  const nextModel = resetFromSaved ? getSavedModelPref(eng) : state.createModel;
  const efforts = resolveEffortOptionsForEngine(eng, nextModel || cat?.defaultModel || "");
  let nextEffort = resetFromSaved ? getSavedEffortPref(eng) : state.createEffort;
  if (nextEffort && efforts.length > 0 && !efforts.includes(nextEffort)) {
    nextEffort = "";
  }
  state.createModel = nextModel;
  state.createEffort = nextEffort;
}

async function refreshModelsCatalog({ refresh = false } = {}) {
  state.modelsLoading = true;
  if (state.showCreateModal && state.openCombo === "create-model") {
    const listEl = document.getElementById("combo-list-region");
    if (listEl) listEl.innerHTML = renderComboListMarkup("create-model");
  }
  try {
    const res = await apiFetch(`/api/ui/models${refresh ? "?refresh=1" : ""}`);
    if (res.ok && res.data?.modelsByEngine) {
      state.modelsByEngine = res.data.modelsByEngine;
      if (state.showCreateModal || state.openCombo === "composer-model") {
        if (state.showCreateModal) syncCreateModelSelection(state.createEngine, { resetFromSaved: false });
        render();
      } else if (state.activeDetail) {
        patchLiveRegions();
        const wrap = document.getElementById("composer-form");
        const mBtn = wrap?.querySelector('[data-combo="composer-model"]');
        if (mBtn) {
          const tmp = document.createElement("div");
          tmp.innerHTML = renderComposerModelSelectorsMarkup(state.activeDetail);
          const nextBtn = tmp.querySelector('[data-combo="composer-model"]');
          if (nextBtn) mBtn.outerHTML = nextBtn.outerHTML;
        }
      }
    }
  } finally {
    state.modelsLoading = false;
    if (state.showCreateModal && state.openCombo === "create-model") {
      const listEl = document.getElementById("combo-list-region");
      if (listEl) listEl.innerHTML = renderComboListMarkup("create-model");
    }
  }
}

async function loadQuotaOverview({ refresh = false } = {}) {
  if (state.quotaLoading) return;
  state.quotaLoading = true;
  state.quotaError = "";
  if (state.showQuotaModal) render();
  try {
    const res = await apiFetch(`/api/ui/quota${refresh ? "?refresh=1" : ""}`);
    if (res.ok && Array.isArray(res.data?.engines)) {
      state.quotaData = res.data;
    } else {
      state.quotaError = res.data?.error || UI_COPY.session.quotaUnavailable || "Quota unavailable";
    }
  } catch (err) {
    state.quotaError = err?.message || UI_COPY.session.quotaUnavailable || "Quota unavailable";
  } finally {
    state.quotaLoading = false;
    if (state.showQuotaModal) {
      render();
    } else {
      patchRingWrapOnly();
    }
  }
}

function resolveCreateModalDefaults(explicitProjectPath = "") {
  const launchable = (state.engines || []).filter((e) => e.available);
  const isLaunchable = (eng) => Boolean(eng && launchable.some((e) => e.engine === eng));

  const prefEng = !isAllEnginesSelected() ? state.engineFilters[0] : "";
  if (prefEng && isLaunchable(prefEng)) {
    state.createEngine = prefEng;
  } else if (isLaunchable(state.activeDetail?.engine)) {
    state.createEngine = state.activeDetail.engine;
  } else if (!isLaunchable(state.createEngine)) {
    state.createEngine = launchable[0]?.engine || state.engines[0]?.engine || "codex";
  }

  const pickNonRoot = (list) =>
    (list || []).find((r) => {
      const clean = String(r || "").replace(/[\\/]+$/, "");
      return clean && !/^[a-zA-Z]:$/.test(clean) && clean !== "/";
    });

  const prefProj = !isAllProjectsSelected() ? state.projectFilters[0] : "";
  if (explicitProjectPath && explicitProjectPath !== "all" && explicitProjectPath !== "__ungrouped__") {
    state.createCwd = explicitProjectPath;
  } else if (prefProj && prefProj !== "all" && prefProj !== "__ungrouped__") {
    state.createCwd = prefProj;
  } else if (state.activeDetail?.projectPath || state.activeDetail?.cwd) {
    state.createCwd = state.activeDetail.projectPath || state.activeDetail.cwd;
  } else if (!state.createCwd) {
    const firstAllowedProj = (state.projects || []).find((p) => p.inAllowedRoots) || state.projects?.[0];
    state.createCwd = firstAllowedProj?.path || pickNonRoot(state.allowedRoots) || state.allowedRoots[0] || "";
  }
  syncCreateModelSelection(state.createEngine, { resetFromSaved: true });
}

function mergeDetailPreservingPrefix(prev, incoming) {
  if (!incoming) return prev || null;
  if (!prev || prev.id !== incoming.id) return incoming;
  const prevTurns = Array.isArray(prev.timeline) ? prev.timeline : [];
  const nextTurns = Array.isArray(incoming.timeline) ? incoming.timeline : [];
  const nextOldest = Number(incoming.oldestSeq || 0);
  const prevOldest = Number(prev.oldestSeq || 0);
  if (prevTurns.length > 0 && nextOldest > 1 && prevOldest > 0 && prevOldest < nextOldest) {
    const prefix = prevTurns.filter((t) => Number.isFinite(Number(t.seq)) && Number(t.seq) < nextOldest);
    if (prefix.length > 0) {
      const mergedTimeline = [...prefix, ...nextTurns];
      const effOldest = Number(prefix[0].seq);
      return {
        ...incoming,
        timeline: mergedTimeline,
        oldestSeq: effOldest,
        hasOlder: effOldest > 1,
        olderCount: Math.max(0, effOldest - 1),
      };
    }
  }
  return incoming;
}

async function loadCockpitData({ initial = false, targetId = state.selectedId, keepExtra = false } = {}) {
  const seq = ++listLoadSeq;
  const params = buildSessionListQueryParams();
  let requestedInlineDetailId = "";
  if (initial && state.pendingRoute?.engine && state.pendingRoute?.sessionId) {
    requestedInlineDetailId = `${state.pendingRoute.engine}:${state.pendingRoute.sessionId}`;
  } else if (targetId) {
    requestedInlineDetailId = targetId;
  }
  if (requestedInlineDetailId) {
    params.set("detailId", requestedInlineDetailId);
    params.set("detailLimit", String(DEFAULT_DETAIL_LIMIT));
  } else if (initial && !isPhoneViewport()) {
    params.set("autoDetail", "1");
    params.set("detailLimit", String(DEFAULT_DETAIL_LIMIT));
  }

  const boot = await apiFetch(`/api/ui/bootstrap?${params.toString()}`);
  if (boot.status === 401) {
    state.authenticated = false;
    window.location.reload();
    return false;
  }
  if (!boot.ok || seq !== listLoadSeq) return false;

  state.authenticated = true;
  state.serverName = boot.data.serverName || "";
  if (boot.data.deviceId !== undefined) state.deviceId = boot.data.deviceId || "";
  state.connectionMode = boot.data.connectionMode || "tunnel";
  state.isLoopback = typeof boot.data.isLoopback === "boolean" ? boot.data.isLoopback : null;
  if (typeof boot.data.linkRoute === "string") {
    state.netStats.linkRoute = boot.data.linkRoute;
  }
  if (boot.data.language) {
    state.serverLanguage = boot.data.language;
    syncLanguage();
  }
  if (initial) {
    canonicalizeChatBaseUrl();
  }
  state.allowedRoots = boot.data.allowedRoots || [];
  state.capabilities = boot.data.capabilities || {};
  state.updateStatus = boot.data.updateStatus || null;
  if (boot.data.quota && Array.isArray(boot.data.quota.engines)) {
    state.quotaData = boot.data.quota;
  }
  state.engines = boot.data.engines || [];
  if (boot.data.modelsByEngine && typeof boot.data.modelsByEngine === "object") {
    state.modelsByEngine = boot.data.modelsByEngine;
  }
  const agCat = state.modelsByEngine?.antigravity;
  if (
    !state.modelsAutoRefreshed &&
    agCat &&
    (!Array.isArray(agCat.models) || agCat.models.length === 0 || Boolean(agCat.modelsIncomplete))
  ) {
    state.modelsAutoRefreshed = true;
    void refreshModelsCatalog({ refresh: false });
  }
  state.projects = boot.data.projects || [];
  state.stats = boot.data.stats || null;
  state.hasMore = Boolean(boot.data.hasMore);
  state.nextOffset = Number(boot.data.nextOffset ?? (boot.data.sessions || []).length);

  const incoming = boot.data.sessions || [];
  state.sessions = keepExtra && state.sessions.length > incoming.length
    ? mergeSessionRecords(state.sessions, incoming, { prepend: true })
    : incoming;

  if (!state.createCwd || !state.createEngine) {
    resolveCreateModalDefaults();
  }

  let effectiveTargetId = targetId;
  let coldDeepLinkTarget = null;
  if (initial && state.pendingRoute) {
    const routeRef = state.pendingRoute;
    state.pendingRoute = null;
    coldDeepLinkTarget = resolveColdDeepLinkTarget({
      route: routeRef,
      sessions: state.sessions,
      initialDetail: boot.data?.initialDetail || null,
      canReply: Boolean(state.capabilities?.agents),
      untitledLabel: UI_COPY.session.untitled,
    });
    if (coldDeepLinkTarget) {
      effectiveTargetId = coldDeepLinkTarget.targetId;
      state.selectedId = effectiveTargetId;
      state.mobileDetailOpen = true;
      syncSessionUrl(coldDeepLinkTarget.urlSession, { replace: true });
    }
  }

  if (initial && !effectiveTargetId && isPhoneViewport()) {
    state.rightPanelOpen = false;
  }

  if (initial && !effectiveTargetId && !isPhoneViewport()) {
    const visible = getFilteredSessions();
    if (visible.length > 0) {
      effectiveTargetId = visible[0].id;
      state.selectedId = effectiveTargetId;
      syncSessionUrl(visible[0], { replace: true });
    } else if (isTabletViewport()) {
      state.tabletDrawerOpen = true;
    }
  }

  if (effectiveTargetId) {
    const savedAnchor = getSessionReadingAnchor(effectiveTargetId);
    state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
    const inlined = coldDeepLinkTarget?.initialDetail || boot.data?.initialDetail || null;
    if (inlined && inlined.id === effectiveTargetId) {
      const prev =
        state.activeDetail?.id === effectiveTargetId
          ? state.activeDetail
          : getDetailCache(effectiveTargetId)?.session || null;
      const merged = mergeDetailPreservingPrefix(prev, inlined);
      putDetailCache(effectiveTargetId, { session: merged });
      if (state.selectedId === effectiveTargetId) {
        state.activeDetail = merged;
      }
      clearColdDeepLinkRetry();
    } else {
      if (coldDeepLinkTarget && (!state.activeDetail || state.activeDetail.id !== effectiveTargetId)) {
        state.activeDetail = getDetailCache(effectiveTargetId)?.session || coldDeepLinkTarget.seedSession;
      }
      await fetchSessionDetail(effectiveTargetId, {
        silent: keepExtra,
        preserveDeepLinkSeed: Boolean(coldDeepLinkTarget),
      });
      if (state.selectedId === effectiveTargetId && state.activeDetail?._coldDeepLinkPending) {
        scheduleColdDeepLinkRetry(effectiveTargetId);
      }
    }
  }
  return true;
}

const COLD_DEEPLINK_RETRY_DELAYS_MS = [400, 800, 1200, 1800, 2500, 3500];
let coldDeepLinkRetryTimer = null;
let coldDeepLinkRetryTargetId = "";
let coldDeepLinkRetryAttempt = 0;

function clearColdDeepLinkRetry() {
  if (coldDeepLinkRetryTimer) {
    clearTimeout(coldDeepLinkRetryTimer);
    coldDeepLinkRetryTimer = null;
  }
  coldDeepLinkRetryTargetId = "";
  coldDeepLinkRetryAttempt = 0;
}

function scheduleColdDeepLinkRetry(targetId) {
  if (!targetId) return;
  if (coldDeepLinkRetryTargetId !== targetId) {
    clearColdDeepLinkRetry();
    coldDeepLinkRetryTargetId = targetId;
  }
  if (coldDeepLinkRetryTimer) return;
  if (coldDeepLinkRetryAttempt >= COLD_DEEPLINK_RETRY_DELAYS_MS.length) return;
  const delayMs = COLD_DEEPLINK_RETRY_DELAYS_MS[coldDeepLinkRetryAttempt++];
  coldDeepLinkRetryTimer = setTimeout(async () => {
    coldDeepLinkRetryTimer = null;
    if (
      !state.authenticated ||
      state.selectedId !== targetId ||
      !state.activeDetail ||
      state.activeDetail.id !== targetId ||
      !state.activeDetail._coldDeepLinkPending
    ) {
      clearColdDeepLinkRetry();
      return;
    }
    const res = await fetchSessionDetail(targetId, {
      silent: true,
      forceFresh: true,
      preserveDeepLinkSeed: true,
    });
    if (res?.session && state.selectedId === targetId) {
      clearColdDeepLinkRetry();
      patchLiveRegions({ timelineChanged: true });
      void refreshSessionsSlice({ background: true });
      return;
    }
    if (state.selectedId === targetId && state.activeDetail?._coldDeepLinkPending) {
      scheduleColdDeepLinkRetry(targetId);
    }
  }, delayMs);
}

let listFreezeFlushTimer = null;

function isLeftListAutoFrozen() {
  if (state.editingSessionId || state.renamingSession) return true;
  if (state.openCombo === "engine" || state.openCombo === "project") return true;
  if (state.listPointerDown || state.listHovering) return true;
  if (Date.now() < state.listScrollFrozenUntil) return true;
  try {
    const pane = typeof document !== "undefined" ? document.querySelector(".session-pane") : null;
    if (pane && pane.matches(":hover")) return true;
  } catch {}
  return false;
}

function isLeftListRefreshFrozen() {
  return Boolean(state.listRefreshPaused || isLeftListAutoFrozen());
}

function resetProjectOrderAnchor() {
  state.anchoredProjectOrder = [];
}

function anchorOrderedProjectGroups(rawGroups) {
  const list = Array.isArray(rawGroups) ? rawGroups : [];
  if (list.length === 0) return list;
  if (!Array.isArray(state.anchoredProjectOrder) || state.anchoredProjectOrder.length === 0) {
    state.anchoredProjectOrder = list.map((g) => g.key);
    return list;
  }
  const byKey = new Map(list.map((g) => [g.key, g]));
  const ordered = [];
  const seen = new Set();
  for (const key of state.anchoredProjectOrder) {
    const g = byKey.get(key);
    if (g && !seen.has(key)) {
      seen.add(key);
      ordered.push(g);
    }
  }
  for (const g of list) {
    if (!seen.has(g.key)) {
      seen.add(g.key);
      state.anchoredProjectOrder.push(g.key);
      ordered.push(g);
    }
  }
  return ordered;
}

function patchListPauseButtonOnly() {
  const btn = document.getElementById("list-pause-btn");
  if (!btn) return;
  const paused = Boolean(state.listRefreshPaused);
  const tip = paused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh";
  btn.classList.toggle("is-active", paused);
  btn.title = tip;
  btn.setAttribute("aria-label", tip);
  btn.innerHTML = paused ? ICONS.play : ICONS.pause;
}

function flushPendingListUpdates({ force = false } = {}) {
  if (!force && isLeftListRefreshFrozen()) {
    if (Date.now() < state.listScrollFrozenUntil) {
      scheduleDeferredListFlush(Math.max(80, state.listScrollFrozenUntil - Date.now() + 20));
    }
    return false;
  }
  const snap = state.pendingListSnapshot;
  const hadPending = Boolean(state.pendingListPatch || snap);
  if (snap) {
    state.pendingListSnapshot = null;
    state.sessions = snap.sessions;
    if (Array.isArray(snap.projects)) state.projects = snap.projects;
    if (snap.stats) state.stats = snap.stats;
    state.hasMore = snap.hasMore;
    state.nextOffset = snap.nextOffset;
  }
  if (hadPending) {
    state.pendingListPatch = false;
    patchSessionListOnly({ force: true });
    return true;
  }
  return false;
}

function scheduleDeferredListFlush(delayMs = 150) {
  clearTimeout(listFreezeFlushTimer);
  listFreezeFlushTimer = setTimeout(() => {
    flushPendingListUpdates();
  }, delayMs);
}

function patchLoadingBarsOnly() {
  const listBusy = Boolean(state.listLoading || state.listFetching || state.loadingMore || state.loadingProjectKey);
  const sessPane = document.querySelector(".session-pane");
  if (sessPane) {
    sessPane.classList.toggle("is-top-loading", listBusy);
  }
  const detailBusy = Boolean(state.loadingDetailFor || state.loadingOlderFor || state.filesLoading || state.diffLoading);
  const detailPane = document.getElementById("detail-pane-region");
  if (detailPane) {
    detailPane.classList.toggle("is-top-loading", detailBusy);
  }
}

async function refreshSessionsSlice({ skipPatch = false, background = false } = {}) {
  const seq = ++listLoadSeq;
  const hasAny = state.sessions.length > 0;
  let skelTimer = null;
  if (!background) {
    state.listFetching = true;
    patchLoadingBarsOnly();
  }
  if (!hasAny) {
    skelTimer = setTimeout(() => {
      if (seq === listLoadSeq && state.sessions.length === 0) {
        state.listLoading = true;
        patchSessionListOnly({ force: true });
      }
    }, 80);
  }
  try {
    const params = buildSessionListQueryParams();
    const res = await apiFetch(`/api/ui/sessions?${params.toString()}`);
    if (!res.ok || seq !== listLoadSeq) return;
    state.listLoading = false;
    state.listFetching = false;
    const incoming = {
      sessions: res.data.sessions || [],
      projects: Array.isArray(res.data.projects) ? res.data.projects : null,
      stats: res.data.stats || null,
      hasMore: Boolean(res.data.hasMore),
      nextOffset: Number(res.data.nextOffset ?? (res.data.sessions || []).length),
    };
    if (background && isLeftListRefreshFrozen()) {
      state.pendingListSnapshot = incoming;
      state.pendingListPatch = true;
      return;
    }
    state.pendingListSnapshot = null;
    state.sessions = incoming.sessions;
    if (incoming.projects) state.projects = incoming.projects;
    if (incoming.stats) state.stats = incoming.stats;
    state.hasMore = incoming.hasMore;
    state.nextOffset = incoming.nextOffset;
    if (!skipPatch) patchSessionListOnly({ force: !background });
  } finally {
    clearTimeout(skelTimer);
    if (seq === listLoadSeq) {
      state.listLoading = false;
      state.listFetching = false;
      patchLoadingBarsOnly();
    }
  }
}

async function loadMoreRecentSessions() {
  if (state.loadingMore || !state.hasMore) return;
  state.loadingMore = true;
  patchSessionListOnly({ force: true });
  try {
    const params = buildSessionListQueryParams({ offset: state.nextOffset, limit: 20 });
    const res = await apiFetch(`/api/ui/sessions?${params.toString()}`);
    if (res.ok) {
      const more = res.data.sessions || [];
      state.sessions = mergeSessionRecords(state.sessions, more);
      state.hasMore = Boolean(res.data.hasMore);
      state.nextOffset = Number(res.data.nextOffset ?? state.sessions.length);
      if (res.data.stats) state.stats = res.data.stats;
    }
  } finally {
    state.loadingMore = false;
    patchSessionListOnly({ force: true });
  }
}

async function loadMoreProjectSessions(projectKey, pageSize = 15) {
  if (!projectKey || state.loadingProjectKey === projectKey) return;
  const loadedInProj = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === projectKey);
  state.loadingProjectKey = projectKey;
  patchSessionListOnly({ force: true });
  try {
    const params = buildSessionListQueryParams({
      offset: loadedInProj.length,
      limit: pageSize,
      projectOverride: projectKey,
    });
    const res = await apiFetch(`/api/ui/sessions?${params.toString()}`);
    if (res.ok) {
      const more = res.data.sessions || [];
      state.sessions = mergeSessionRecords(state.sessions, more);
      const grp = state.stats?.projectGroups?.find((g) => g.key === projectKey);
      if (grp) {
        const nextCount = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === projectKey).length;
        grp.loadedCount = nextCount;
        grp.hasMore = nextCount < grp.totalCount;
      }
    }
  } finally {
    state.loadingProjectKey = "";
    patchSessionListOnly({ force: true });
  }
}

function abortOlderLoad() {
  if (olderAbort) {
    try { olderAbort.abort(); } catch {}
    olderAbort = null;
  }
  state.loadingOlderFor = "";
  state.olderErrorFor = "";
  state.olderErrorMsg = "";
}

async function fetchSessionDetail(sessionId, opts = {}) {
  const seq = ++detailLoadSeq;
  const silent = typeof opts === "object" ? Boolean(opts.silent) : false;
  const forceFresh = typeof opts === "object" ? Boolean(opts.forceFresh) : false;
  const limit = typeof opts === "object" && opts.limit > 0 ? opts.limit : DEFAULT_DETAIL_LIMIT;
  if (!sessionId) return { unchanged: false };

  const inflightPrefetchPromise = !forceFresh ? inflightPrefetchPromises.get(sessionId) : null;
  if (inflightPrefetchPromise) {
    if (!silent && !getDetailCache(sessionId)?.session) {
      state.loadingDetailFor = sessionId;
      state.showDetailSkeleton = sessionId;
      patchLoadingBarsOnly();
    }
    try {
      const prefetchedSession = await inflightPrefetchPromise;
      if (seq === detailLoadSeq && prefetchedSession && state.selectedId === sessionId) {
        if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
        if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
        patchLoadingBarsOnly();
        const prev = state.activeDetail?.id === sessionId ? state.activeDetail : null;
        const merged = mergeDetailPreservingPrefix(prev, prefetchedSession);
        putDetailCache(sessionId, { session: merged });
        state.activeDetail = merged;
        return { unchanged: false, session: merged };
      }
    } catch {}
  }

  if (detailAbort) {
    try { detailAbort.abort(); } catch {}
  }
  clearTimeout(detailSkeletonTimer);
  const ctl = new AbortController();
  detailAbort = ctl;

  const cachedEntry = getDetailCache(sessionId);
  const knownVersion = forceFresh
    ? ""
    : (state.activeDetail?.id === sessionId ? state.activeDetail.version : "") ||
      cachedEntry?.session?.version ||
      "";

  if (!silent && !cachedEntry?.session) {
    state.loadingDetailFor = sessionId;
    if (isPhoneViewport() || isTabletViewport()) {
      state.showDetailSkeleton = sessionId;
      const tl = document.getElementById("timeline-region");
      if (tl && state.activeDetail?.id === sessionId && !(state.activeDetail.timeline || []).length) {
        tl.innerHTML = renderTimelineSkeletonMarkup();
      }
    } else {
      detailSkeletonTimer = setTimeout(() => {
        if (state.selectedId === sessionId && state.loadingDetailFor === sessionId && !ctl.signal.aborted) {
          state.showDetailSkeleton = sessionId;
          const tl = document.getElementById("timeline-region");
          if (tl && state.activeDetail?.id === sessionId && !(state.activeDetail.timeline || []).length) {
            tl.innerHTML = renderTimelineSkeletonMarkup();
          }
        }
      }, 80);
    }
    patchLoadingBarsOnly();
  }

  try {
    const qs = new URLSearchParams({ detail: sessionId, limit: String(limit) });
    if (knownVersion) qs.set("version", knownVersion);
    const detail = await apiFetch(`/api/ui/sessions?${qs.toString()}`, {
      signal: ctl.signal,
    });
    if (ctl.signal.aborted || seq !== detailLoadSeq) return { aborted: true };
    clearTimeout(detailSkeletonTimer);
    if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
    if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
    patchLoadingBarsOnly();

    if (detail.ok && detail.data?.unchanged) {
      return { unchanged: true };
    }
    if (detail.ok && detail.data.session) {
      const prev =
        state.activeDetail?.id === sessionId ? state.activeDetail : cachedEntry?.session || null;
      const merged = mergeDetailPreservingPrefix(prev, detail.data.session);
      putDetailCache(sessionId, { session: merged });
      if (state.selectedId === sessionId) {
        state.activeDetail = merged;
        clearColdDeepLinkRetry();
      }
      return { unchanged: false, session: merged };
    }
    const preserveDeepLinkSeed = Boolean(
      (typeof opts === "object" && opts.preserveDeepLinkSeed) ||
        (state.activeDetail?.id === sessionId && state.activeDetail?._coldDeepLinkPending)
    );
    if (!preserveDeepLinkSeed && !state.sessions.some((s) => s.id === sessionId) && state.selectedId === sessionId) {
      state.activeDetail = null;
    }
    return { unchanged: false };
  } catch (err) {
    clearTimeout(detailSkeletonTimer);
    if (state.loadingDetailFor === sessionId) state.loadingDetailFor = "";
    if (state.showDetailSkeleton === sessionId) state.showDetailSkeleton = "";
    patchLoadingBarsOnly();
    if (err?.name === "AbortError") return { aborted: true };
    return { unchanged: false };
  }
}

async function prefetchSessionDetail(sessionId) {
  if (!sessionId || getDetailCache(sessionId)?.session || inflightPrefetch.has(sessionId)) {
    return getDetailCache(sessionId)?.session || null;
  }
  const lastTry = prefetchCooldown.get(sessionId) || 0;
  if (Date.now() - lastTry < 10_000) return null;
  if (activePrefetchCtl && activePrefetchId !== sessionId) {
    try { activePrefetchCtl.abort(); } catch {}
  }
  const ctl = new AbortController();
  activePrefetchCtl = ctl;
  activePrefetchId = sessionId;
  inflightPrefetch.add(sessionId);
  prefetchCooldown.set(sessionId, Date.now());
  const promise = (async () => {
    try {
      const res = await apiFetch(`/api/ui/sessions?detail=${encodeURIComponent(sessionId)}&limit=${DEFAULT_DETAIL_LIMIT}`, {
        signal: ctl.signal,
      });
      if (res.ok && res.data?.session && !getDetailCache(sessionId)?.session) {
        putDetailCache(sessionId, { session: res.data.session });
        return res.data.session;
      }
      return res.ok ? res.data?.session || null : null;
    } catch {
      return null;
    } finally {
      inflightPrefetch.delete(sessionId);
      inflightPrefetchPromises.delete(sessionId);
      if (activePrefetchCtl === ctl) {
        activePrefetchCtl = null;
        activePrefetchId = "";
      }
    }
  })();
  inflightPrefetchPromises.set(sessionId, promise);
  return promise;
}

async function loadOlderTurns(sessionId, { manual = false } = {}) {
  const detail = state.activeDetail;
  if (!detail || detail.id !== sessionId) return;
  if (!detail.hasOlder || Number(detail.oldestSeq || 1) <= 1) return;
  if (state.loadingOlderFor === sessionId) return;

  if (olderAbort) {
    try { olderAbort.abort(); } catch {}
  }
  const ctl = new AbortController();
  olderAbort = ctl;
  const timeoutId = setTimeout(() => {
    try { ctl.abort(new Error("timeout")); } catch {}
  }, 12_000);

  state.loadingOlderFor = sessionId;
  state.olderErrorFor = "";
  state.olderErrorMsg = "";
  state.pagedSessions.add(sessionId);
  state.lastOlderLoadAt = Date.now();
  patchTimelineHistoryBar();

  try {
    const beforeSeq = Number(detail.oldestSeq || 1);
    const qs = new URLSearchParams({
      detail: sessionId,
      before: String(beforeSeq),
      limit: String(DEFAULT_DETAIL_LIMIT),
    });
    const res = await apiFetch(`/api/ui/sessions?${qs.toString()}`, { signal: ctl.signal });
    if (ctl.signal.aborted || state.selectedId !== sessionId || state.activeDetail?.id !== sessionId) {
      return;
    }
    if (!res.ok || !res.data?.session) {
      throw new Error(res.data?.error || UI_COPY.session.retryOlderTurns || "Failed");
    }
    const incoming = res.data.session;
    const rawOlder = Array.isArray(incoming.timeline) ? incoming.timeline : [];
    const existingSeqs = new Set(
      (state.activeDetail.timeline || [])
        .map((t) => Number(t.seq))
        .filter((n) => Number.isFinite(n))
    );
    const uniqueOlder = rawOlder.filter((t) => {
      const sq = Number(t.seq);
      return !Number.isFinite(sq) || !existingSeqs.has(sq);
    });

    const nextOldest = Number(incoming.oldestSeq ?? uniqueOlder[0]?.seq ?? 1);
    const nextHasOlder = Boolean(incoming.hasOlder && nextOldest > 1 && uniqueOlder.length > 0);
    const nextOlderCount = nextHasOlder ? Math.max(0, Number(incoming.olderCount ?? nextOldest - 1)) : 0;

    state.activeDetail = {
      ...state.activeDetail,
      timeline: [...uniqueOlder, ...(state.activeDetail.timeline || [])],
      oldestSeq: nextOldest,
      hasOlder: nextHasOlder,
      hasMore: nextHasOlder,
      olderCount: nextOlderCount,
      partialTail: Boolean(incoming.partialTail),
      totalTurns: Number(incoming.totalTurns || state.activeDetail.totalTurns || 0),
    };
    putDetailCache(sessionId, { session: state.activeDetail });

    const tl = document.getElementById("timeline-region");
    const bar = document.getElementById("timeline-history-bar");
    if (tl && bar) {
      const prevHeight = tl.scrollHeight;
      const prevTop = tl.scrollTop;
      if (uniqueOlder.length > 0) {
        const olderHtml = uniqueOlder
          .map((item, idx) => renderSingleTimelineItemMarkup(sessionId, item, idx))
          .join("");
        bar.insertAdjacentHTML("afterend", olderHtml);
      }
      state.loadingOlderFor = "";
      patchTimelineHistoryBar();
      const inner = tl.querySelector(".timeline-inner");
      if (inner) inner.dataset.oldestSeq = String(nextOldest);
      tl.dataset.renderedSig = computeTimelineSignature(state.activeDetail);
      tl.dataset.turnsSig = computeTurnsSignature(state.activeDetail);
      const delta = tl.scrollHeight - prevHeight;
      const nextTop = manual && delta > 0 ? Math.max(0, prevTop + delta - 12) : prevTop + Math.max(0, delta);
      tl.scrollTop = nextTop;
      if (typeof tl.__setLastTop === "function") tl.__setLastTop(nextTop);
      const savedAnchor = captureTimelineReadingAnchor(tl, { stickyBottom: state.stickyBottom });
      persistSessionReadingAnchor(sessionId, savedAnchor);
    }
  } catch (err) {
    if (ctl.signal.aborted && err?.message !== "timeout") return;
    if (state.selectedId === sessionId) {
      state.olderErrorFor = sessionId;
      state.olderErrorMsg = err?.message || UI_COPY.session.retryOlderTurns || "Failed";
    }
  } finally {
    clearTimeout(timeoutId);
    if (olderAbort === ctl) olderAbort = null;
    if (state.loadingOlderFor === sessionId) {
      state.loadingOlderFor = "";
    }
    if (state.selectedId === sessionId) {
      patchTimelineHistoryBar();
    }
  }
}

async function fetchStepDetail(sessionId, stepId, { force = false } = {}) {
  if (!sessionId || !stepId) return;
  const cacheKey = `${sessionId}::${stepId}`;
  const cur = state.stepDetailCache.get(cacheKey);
  if (!force && (cur?.loading || cur?.data)) return;
  state.stepDetailCache.set(cacheKey, { loading: true, error: "", data: null });
  patchLiveRegions({ forceTimeline: true });
  const res = await apiFetch(
    `/api/ui/sessions?detail=${encodeURIComponent(sessionId)}&step=${encodeURIComponent(stepId)}`
  );
  if (res.ok && res.data?.step) {
    state.stepDetailCache.set(cacheKey, { loading: false, error: "", data: res.data.step });
  } else {
    state.stepDetailCache.set(cacheKey, {
      loading: false,
      error: res.data?.error || UI_COPY.session.detailLoadFailed || "Failed to load",
      data: null,
    });
  }
  patchLiveRegions({ forceTimeline: true });
}

function escapeAttrSelectorValue(val) {
  const str = String(val || "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(str);
  }
  return str.replace(/["\\]/g, "\\$&");
}

function patchDetailPaneOnly({ skipHistorySync = false } = {}) {
  const detailPane = document.getElementById("detail-pane-region");
  if (!detailPane) {
    render({ skipHistorySync });
    return;
  }
  const shell = document.getElementById("cockpit-shell") || document.querySelector(".cockpit-shell");
  if (shell) {
    shell.classList.toggle("is-mobile-detail", Boolean(state.mobileDetailOpen));
    shell.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  }
  const bodyEl = document.getElementById("cockpit-body") || document.querySelector(".cockpit-body");
  if (bodyEl) {
    bodyEl.classList.toggle("mobile-detail-open", Boolean(state.mobileDetailOpen));
    bodyEl.classList.toggle("tablet-drawer-open", Boolean(state.tabletDrawerOpen));
  }
  patchMobileActiveReturnSlot();
  const listEl = document.getElementById("session-list-region");
  if (listEl) {
    for (const item of listEl.querySelectorAll(".session-item.is-selected")) {
      if (item.dataset.id !== state.selectedId) item.classList.remove("is-selected");
    }
    if (state.selectedId) {
      const targetBtn = listEl.querySelector(`.session-item[data-id="${escapeAttrSelectorValue(state.selectedId)}"]`);
      if (targetBtn) targetBtn.classList.add("is-selected");
    }
  }
  detailPane.innerHTML = renderDetailPaneMarkup();
  patchLoadingBarsOnly();
  const timeline = document.getElementById("timeline-region");
  if (timeline) {
    let lastTop = timeline.scrollTop;
    let anchorTimer = null;
    timeline.__setLastTop = (v) => {
      lastTop = v;
    };
    timeline.addEventListener("scroll", () => {
      const curTop = timeline.scrollTop;
      const distBottom = timeline.scrollHeight - curTop - timeline.clientHeight;
      if (curTop < lastTop - 4 && distBottom > STICKY_BOTTOM_THRESHOLD) {
        state.stickyBottom = false;
      } else if (distBottom <= STICKY_BOTTOM_THRESHOLD) {
        state.stickyBottom = true;
      }
      lastTop = curTop;
      updateScrollBottomPill();
      if (curTop <= 140 && state.activeDetail?.hasOlder && state.loadingOlderFor !== state.activeDetail.id) {
        void loadOlderTurns(state.activeDetail.id);
      }
      clearTimeout(anchorTimer);
      anchorTimer = setTimeout(() => {
        captureAndPersistActiveTimelineAnchor();
      }, 140);
    }, { passive: true });
    if (state.activeDetail) {
      const savedAnchor = getSessionReadingAnchor(state.activeDetail.id);
      if (!state.stickyBottom && savedAnchor?.anchorKey) {
        restoreTimelineReadingPosition(timeline, savedAnchor);
      } else {
        timeline.scrollTop = timeline.scrollHeight;
      }
      lastTop = timeline.scrollTop;
      updateScrollBottomPill();
    }
  }
  const composerEl = document.getElementById("composer-input");
  if (composerEl) autoResizeComposer(composerEl);
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

async function selectSessionById(id) {
  if (!id) return;
  clearColdDeepLinkRetry();
  const listEl = document.getElementById("session-list-region");
  if (listEl && !state.mobileDetailOpen) {
    state.sessionListScrollTop = listEl.scrollTop || 0;
  }
  if (state.selectedId && state.selectedId !== id) {
    captureAndPersistActiveTimelineAnchor();
    persistActiveRightWorkspaceState();
  }
  abortOlderLoad();
  clearTimeout(detailSkeletonTimer);
  clearTimeout(postSendFallbackTimer);
  state.loadingDetailFor = "";
  state.showDetailSkeleton = "";

  state.selectedId = id;
  state.tabletDrawerOpen = false;
  state.openCombo = "";
  state.mobileTopMenuOpen = false;
  state.rttPopoverOpen = false;
  state.rttPopoverOrigin = "";
  state.mobileDetailOpen = true;
  if (state.authenticated) {
    syncLiveSubscription();
  }

  const savedAnchor = getSessionReadingAnchor(id);
  const cached = getDetailCache(id);
  if (cached?.session) {
    state.activeDetail = cached.session;
    state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : cached.stickyBottom !== false;
    syncSessionUrl(cached.session);
    patchDetailPaneOnly();
    if (state.rightPanelOpen) void syncRightPanelForSession();
    const res = await fetchSessionDetail(id, { silent: true });
    if (!res?.unchanged && !res?.aborted && state.selectedId === id) {
      patchLiveRegions({ timelineChanged: true });
      if (state.activeDetail) syncSessionUrl(state.activeDetail, { replace: true });
    }
    return;
  }

  state.stickyBottom = savedAnchor ? savedAnchor.stickyBottom !== false : true;
  const summaryMatch = state.sessions.find((s) => s.id === id);
  const optimisticSeed = summaryMatch || {
    id,
    engine: id.includes(":") ? id.split(":")[0] : "",
    title: UI_COPY.session.untitled,
    status: "ready",
    canReply: Boolean(state.capabilities?.agents),
  };
  syncSessionUrl(optimisticSeed);
  state.loadingDetailFor = id;
  state.showDetailSkeleton = id;
  if (!state.activeDetail || state.activeDetail.id !== id || (state.activeDetail.timeline || []).length === 0) {
    state.activeDetail = { ...optimisticSeed, timeline: state.activeDetail?.id === id ? state.activeDetail.timeline || [] : [] };
  }
  patchDetailPaneOnly();

  if (state.rightPanelOpen && summaryMatch) {
    void syncRightPanelForSession();
  }
  const res = await fetchSessionDetail(id);
  if (res?.aborted || state.selectedId !== id) return;
  if (state.activeDetail) syncSessionUrl(state.activeDetail, { replace: true });
  patchDetailPaneOnly();
  if (state.rightPanelOpen) {
    void syncRightPanelForSession();
  }
}

async function openToolFileInRightPanel(filePath) {
  if (!filePath) return;
  state.rightPanelOpen = true;
  localStorage.setItem("lmcp_ui_right_open", "1");
  state.rightTab = "files";
  localStorage.setItem("lmcp_ui_right_tab", "files");
  if (isTabletViewport()) state.tabletDrawerOpen = false;
  if (!state.filesCwd) state.filesCwd = getActiveWorkspaceCwd();
  render();
  await openWorkspaceFile(filePath);
}

async function ensureSkillsLoaded() {
  if (state.skillsLoaded) return;
  const res = await apiFetch("/api/ui/skills");
  if (res.ok) {
    state.skills = Array.isArray(res.data?.skills) ? res.data.skills : [];
    state.skillsLoaded = true;
  }
}

function getActiveWorkspaceCwd() {
  return state.activeDetail?.cwd || state.allowedRoots[0] || "";
}

function getActiveWorkspaceProjectContextKey() {
  const detail = state.activeDetail || state.sessions.find((s) => s.id === state.selectedId) || null;
  const cwd = detail?.cwd || state.allowedRoots[0] || "";
  return resolveWorkspaceContextKey({
    cwd,
    projectKey: detail?.projectKey || "",
    projectName: detail?.projectName || "",
  });
}

function getRightPaneScrollEl() {
  const pane = document.getElementById("right-pane-region");
  if (!pane) return null;
  return pane.querySelector(".wb-file-preview, .wb-md-preview, .wb-csv-wrap, .wb-svg-wrap, .wb-scroll");
}

function persistActiveRightWorkspaceState({ projectKeyOverride = "" } = {}) {
  const projKey = projectKeyOverride || state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  if (!projKey) return null;
  const scrollEl = getRightPaneScrollEl();
  const curScrollTop = scrollEl ? Number(scrollEl.scrollTop || 0) : undefined;
  const curScrollLeft = scrollEl ? Number(scrollEl.scrollLeft || 0) : undefined;
  const existing = getStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey);
  return updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
    cwd: state.filesCwd || getActiveWorkspaceCwd() || existing?.cwd || "",
    filesSub: state.filesSub || "",
    openFilePath: state.openFile?.path || "",
    openFileRelPath: state.openFile?.relPath || "",
    fileViewMode: state.fileViewMode || "preview",
    previewScrollTop: curScrollTop !== undefined ? curScrollTop : existing?.previewScrollTop || 0,
    previewScrollLeft: curScrollLeft !== undefined ? curScrollLeft : existing?.previewScrollLeft || 0,
  });
}

let silentFilesRefreshTimer = null;

function computeWorkspaceEntriesSig(entries) {
  return (entries || [])
    .map((e) => `${e.kind}:${e.name}:${e.size}:${Math.round(e.mtimeMs || 0)}:${e.mediaKind || ""}`)
    .join("|");
}

function resetWorkspaceFileActionStates({ keepSelectMode = false } = {}) {
  state.filesCreatingKind = "";
  state.filesCreateDraft = "";
  state.filesCreateBusy = false;
  state.filesCreateError = "";
  if (!keepSelectMode) {
    state.filesSelectMode = false;
  }
  state.filesSelectedPaths.clear();
  state.filesLastSelectAnchor = "";
}

function setSilentRefreshSpin(active) {
  const btn = document.getElementById("wb-files-refresh-btn");
  if (btn) btn.classList.toggle("is-spinning", Boolean(active || state.filesLoading));
}

async function loadWorkspaceFiles(cwd, sub = "", { preserveScroll = false, silent = false } = {}) {
  if (!cwd) {
    state.filesCwd = "";
    state.filesSub = "";
    state.filesEntries = [];
    state.filesLastLoadedAt = 0;
    state.filesError = wbCopy().filesNoCwd || "No workspace directory";
    resetWorkspaceFileActionStates();
    patchRightPane();
    return;
  }
  const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  const dirChanged = state.filesCwd !== cwd || state.filesSub !== sub;
  if (dirChanged) {
    resetWorkspaceFileActionStates();
  }
  if (!preserveScroll) {
    state.pendingRightScroll = null;
  }
  const prevSig = computeWorkspaceEntriesSig(state.filesEntries);
  const prevErr = state.filesError;
  const prevCwd = state.filesCwd;
  const prevSub = state.filesSub;

  if (silent) {
    state.filesRefreshingSilent = true;
    setSilentRefreshSpin(true);
  } else {
    state.filesLoading = true;
    state.filesError = "";
    state.filesCwd = cwd;
    state.filesSub = sub;
    patchRightPane();
  }

  const params = new URLSearchParams({ cwd });
  if (sub) params.set("sub", sub);
  const res = await apiFetch(`/api/ui/workspace/files?${params.toString()}`);

  if (silent) {
    state.filesRefreshingSilent = false;
    setSilentRefreshSpin(false);
  } else {
    state.filesLoading = false;
  }

  if (res.ok) {
    const nextCwd = res.data.cwd || cwd;
    const nextSub = res.data.relPath || "";
    const nextEntries = Array.isArray(res.data.entries) ? res.data.entries : [];
    state.filesCwd = nextCwd;
    state.filesSub = nextSub;
    state.filesEntries = nextEntries;
    state.filesError = "";
    state.filesLastLoadedAt = Date.now();
    if (state.filesSelectedPaths.size > 0) {
      const validPaths = new Set(nextEntries.map((e) => e.path));
      for (const p of Array.from(state.filesSelectedPaths)) {
        if (!validPaths.has(p)) state.filesSelectedPaths.delete(p);
      }
    }
    if (projKey && !state.openFile) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        cwd: state.filesCwd,
        filesSub: state.filesSub,
        openFilePath: "",
        openFileRelPath: "",
        ...(preserveScroll ? {} : { previewScrollTop: 0, previewScrollLeft: 0 }),
      });
    }
    const nextSig = computeWorkspaceEntriesSig(nextEntries);
    if (!silent || nextSig !== prevSig || prevErr !== "" || nextCwd !== prevCwd || nextSub !== prevSub) {
      patchRightPane();
    }
  } else {
    state.filesEntries = [];
    state.filesError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
    state.filesLastLoadedAt = Date.now();
    patchRightPane();
  }
  if (state.authenticated) {
    syncLiveSubscription();
  }
}

function scheduleSilentFilesRefresh({ force = false, minAgeMs = 3000, delayMs = 250 } = {}) {
  if (
    !state.authenticated ||
    document.hidden ||
    !state.rightPanelOpen ||
    state.rightTab !== "files" ||
    state.openFile ||
    state.filesCreatingKind ||
    state.filesLoading ||
    state.filesRefreshingSilent ||
    state.filesDeleteModal?.deleting
  ) {
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) return;
  if (!force && Date.now() - state.filesLastLoadedAt < minAgeMs) return;
  clearTimeout(silentFilesRefreshTimer);
  silentFilesRefreshTimer = setTimeout(() => {
    silentFilesRefreshTimer = null;
    if (
      !state.authenticated ||
      document.hidden ||
      !state.rightPanelOpen ||
      state.rightTab !== "files" ||
      state.openFile ||
      state.filesCreatingKind ||
      state.filesLoading ||
      state.filesRefreshingSilent
    ) {
      return;
    }
    const activeCwd = state.filesCwd || getActiveWorkspaceCwd();
    if (!activeCwd) return;
    void loadWorkspaceFiles(activeCwd, state.filesSub || "", { preserveScroll: true, silent: true });
  }, delayMs);
}

function focusWorkspaceCreateInput() {
  requestAnimationFrame(() => {
    const inp = document.getElementById("wb-create-input");
    if (inp) {
      inp.focus();
      inp.select();
    }
  });
}

function startWorkspaceCreate(kind) {
  const wb = wbCopy();
  if (!state.capabilities?.writes) {
    pushToast(wb.filesReadOnly || "Read-only", true);
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) {
    pushToast(wb.filesNoCwd || "No workspace directory", true);
    return;
  }
  state.filesSelectMode = false;
  state.filesSelectedPaths.clear();
  state.filesLastSelectAnchor = "";
  state.filesCreatingKind = kind === "dir" ? "dir" : "file";
  state.filesCreateDraft = "";
  state.filesCreateError = "";
  state.filesCreateBusy = false;
  patchRightPane();
  focusWorkspaceCreateInput();
}

async function submitWorkspaceCreate() {
  const wb = wbCopy();
  const kind = state.filesCreatingKind;
  if (!kind || state.filesCreateBusy) return;
  const rawName = String(state.filesCreateDraft || "").trim();
  if (!rawName) {
    state.filesCreateError = wb.filesInvalidName || "Invalid name";
    patchRightPane();
    focusWorkspaceCreateInput();
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  if (!cwd) return;
  state.filesCreateBusy = true;
  state.filesCreateError = "";
  patchRightPane();
  const res = await apiFetch("/api/ui/workspace/create", {
    method: "POST",
    body: JSON.stringify({
      cwd,
      sub: state.filesSub || "",
      kind,
      name: rawName,
    }),
  });
  state.filesCreateBusy = false;
  if (!res.ok) {
    const code = res.data?.code;
    state.filesCreateError =
      code === "ALREADY_EXISTS"
        ? wb.filesAlreadyExists || "Target already exists"
        : code === "INVALID_NAME"
          ? wb.filesInvalidName || "Invalid name"
          : res.data?.error || wb.filesCreateFailed || "Create failed";
    patchRightPane();
    focusWorkspaceCreateInput();
    return;
  }
  const entry = res.data?.entry;
  const displayName = entry?.name || rawName;
  state.filesCreatingKind = "";
  state.filesCreateDraft = "";
  state.filesCreateError = "";
  const toastTpl =
    kind === "dir"
      ? wb.filesCreatedFolderToast || "Folder created: {name}"
      : wb.filesCreatedFileToast || "File created: {name}";
  pushToast(toastTpl.replace("{name}", displayName));
  await loadWorkspaceFiles(cwd, state.filesSub || "", { preserveScroll: true, silent: true });
  if (kind === "file" && entry?.path) {
    await openWorkspaceFile(entry.path, entry.relPath || "", { startEditing: true });
  }
}

function openWorkspaceDeleteConfirm(items) {
  const wb = wbCopy();
  if (!state.capabilities?.writes) {
    pushToast(wb.filesReadOnly || "Read-only", true);
    return;
  }
  const cwd = state.filesCwd || getActiveWorkspaceCwd();
  const cleanItems = (items || []).filter((it) => it && it.path);
  if (!cwd || cleanItems.length === 0) return;
  state.filesDeleteModal = {
    cwd,
    items: cleanItems,
    deleting: false,
  };
  render();
}

async function confirmWorkspaceDelete() {
  const modal = state.filesDeleteModal;
  if (!modal || modal.deleting) return;
  const wb = wbCopy();
  modal.deleting = true;
  render();
  const res = await apiFetch("/api/ui/workspace/delete", {
    method: "POST",
    body: JSON.stringify({
      cwd: modal.cwd,
      paths: modal.items.map((it) => it.path),
    }),
  });
  state.filesDeleteModal = null;
  if (res.ok || (res.data && Array.isArray(res.data.deleted) && res.data.deleted.length > 0)) {
    const deletedList = Array.isArray(res.data?.deleted) ? res.data.deleted : [];
    const failedList = Array.isArray(res.data?.failed) ? res.data.failed : [];
    const deletedPaths = new Set(deletedList.map((d) => d.path));
    for (const p of deletedPaths) {
      state.filesSelectedPaths.delete(p);
    }
    if (state.openFile?.path) {
      const openPath = state.openFile.path;
      const openWasDeleted = Array.from(deletedPaths).some(
        (dp) => openPath === dp || openPath.startsWith(`${dp}/`) || openPath.startsWith(`${dp}\\`)
      );
      if (openWasDeleted) {
        wkDisposeMedia(state.openFile);
        state.openFile = null;
        state.openFileHighlight = null;
        state.fileEditing = false;
        const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
        if (projKey) {
          updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
            openFilePath: "",
            openFileRelPath: "",
            previewScrollTop: 0,
            previewScrollLeft: 0,
          });
        }
      }
    }
    if (state.filesSelectedPaths.size === 0 && failedList.length === 0) {
      state.filesSelectMode = false;
      state.filesLastSelectAnchor = "";
    }
    if (failedList.length > 0) {
      const tpl = wb.filesDeletePartialToast || "Deleted {deleted}, failed {failed}";
      pushToast(
        tpl.replace("{deleted}", String(deletedList.length)).replace("{failed}", String(failedList.length)),
        true
      );
    } else {
      const tpl = wb.filesDeletedToast || "Deleted {count} item(s)";
      pushToast(tpl.replace("{count}", String(deletedList.length)));
    }
    render();
    await loadWorkspaceFiles(modal.cwd, state.filesSub || "", { preserveScroll: true, silent: true });
    if (state.diffCwd && state.diffCwd === modal.cwd) {
      void loadWorkspaceDiff(modal.cwd);
    }
    return;
  }
  pushToast(res.data?.error || wb.filesDeleteFailed || "Delete failed", true);
  render();
}

async function loadMentionFiles(cwd, sub = "") {
  void ensureWorkspaceKit().catch(() => {});
  const targetCwd = cwd || getActiveWorkspaceCwd();
  if (!targetCwd) {
    state.mentionCwd = "";
    state.mentionSub = "";
    state.mentionEntries = [];
    state.mentionError = wbCopy().filesNoCwd || "No workspace directory";
    return;
  }
  state.mentionLoading = true;
  state.mentionError = "";
  state.mentionCwd = targetCwd;
  state.mentionSub = sub;
  const listEl = document.getElementById("combo-list-region");
  if (listEl && state.openCombo === "mention") {
    listEl.innerHTML = renderRightListSkeletonMarkup(4);
  }
  const params = new URLSearchParams({ cwd: targetCwd });
  if (sub) params.set("sub", sub);
  const res = await apiFetch(`/api/ui/workspace/files?${params.toString()}`);
  state.mentionLoading = false;
  if (res.ok) {
    state.mentionCwd = res.data.cwd || targetCwd;
    state.mentionSub = res.data.relPath || "";
    state.mentionEntries = Array.isArray(res.data.entries) ? res.data.entries : [];
    state.mentionError = "";
  } else {
    state.mentionEntries = [];
    state.mentionError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
  }
  if (state.openCombo === "mention") {
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.innerHTML = renderComboListMarkup("mention");
    positionComposerPopovers();
  }
}

function getSessionAttachments(sid) {
  return sid ? state.attachmentsBySession.get(sid) || [] : [];
}

function getSessionSnippets(sid) {
  return sid ? state.pastedSnippetsBySession.get(sid) || [] : [];
}

function hasComposerPayload(sid) {
  if (!sid) return false;
  const draft = String(state.draftBySession.get(sid) || "").trim();
  const skills = state.selectedSkillsBySession.get(sid) || [];
  const caps = state.selectedCapabilitiesBySession.get(sid) || [];
  const atts = getSessionAttachments(sid);
  const snips = getSessionSnippets(sid);
  return Boolean(draft || skills.length > 0 || caps.length > 0 || atts.length > 0 || snips.length > 0);
}

function clearSessionComposerExtras(sid) {
  if (!sid) return;
  const atts = state.attachmentsBySession.get(sid) || [];
  for (const a of atts) {
    if (a?.localPreviewUrl) {
      try { URL.revokeObjectURL(a.localPreviewUrl); } catch {}
    }
  }
  state.attachmentsBySession.delete(sid);
  state.pastedSnippetsBySession.delete(sid);
}

async function handleComposerFiles(fileList, sid) {
  if (!sid || !state.capabilities?.agents || !state.activeDetail?.canReply) return;
  const files = Array.from(fileList || []).filter(Boolean);
  if (files.length === 0) return;
  const existing = [...(state.attachmentsBySession.get(sid) || [])];
  const slots = Math.max(0, 12 - existing.length);
  const batch = files.slice(0, slots);
  if (batch.length === 0) return;

  const sessionCwd = state.activeDetail?.id === sid ? String(state.activeDetail.cwd || "").trim() : "";
  const jobs = batch.map((rawFile, idx) => {
    const localId = `loc_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
    const isImg = String(rawFile.type || "").startsWith("image/");
    const pendingItem = {
      localId,
      id: "",
      name: rawFile.name || "attachment",
      mimeType: rawFile.type || "application/octet-stream",
      size: Number(rawFile.size || 0),
      kind: isImg ? "image" : "file",
      localPreviewUrl: "",
      previewUrl: "",
      compressed: false,
      originalSize: Number(rawFile.size || 0),
      uploading: true,
    };
    return { localId, rawFile, pendingItem };
  });

  state.attachmentsBySession.set(sid, [...existing, ...jobs.map((j) => j.pendingItem)]);
  patchComposerAttachmentTray();
  patchComposerSendButton();

  const updateJobItem = (localId, updater) => {
    const listNow = state.attachmentsBySession.get(sid) || [];
    const next = listNow
      .map((item) => (item.localId === localId ? updater(item) : item))
      .filter(Boolean);
    state.attachmentsBySession.set(sid, next);
    patchComposerAttachmentTray();
    patchComposerSendButton();
  };

  await runWithConcurrency(jobs, UPLOAD_CONCURRENCY, async ({ localId, rawFile }) => {
    let processed;
    try {
      processed = await compressImageFileForUpload(rawFile);
    } catch {
      processed = { file: rawFile, compressed: false, originalSize: rawFile.size, finalSize: rawFile.size };
    }
    const uploadFile = processed.file;
    if (uploadFile.size > MAX_CLIENT_ATTACHMENT_BYTES) {
      updateJobItem(localId, () => null);
      pushToast(wbCopy().uploadTooLarge || "File exceeds 10 MB limit", true);
      return;
    }
    const isImg = String(uploadFile.type || "").startsWith("image/");
    const localPreviewUrl = isImg ? URL.createObjectURL(uploadFile) : "";
    const nextName = uploadFile.name || rawFile.name || "attachment";
    const nextMime = uploadFile.type || "application/octet-stream";

    updateJobItem(localId, (item) => ({
      ...item,
      name: nextName,
      mimeType: nextMime,
      size: uploadFile.size,
      kind: isImg ? "image" : "file",
      localPreviewUrl,
      previewUrl: localPreviewUrl,
      compressed: Boolean(processed.compressed),
      originalSize: processed.originalSize || rawFile.size,
      uploading: true,
    }));

    try {
      const qs = new URLSearchParams({
        sessionId: sid,
        name: nextName,
        mime: nextMime,
      });
      if (sessionCwd) qs.set("cwd", sessionCwd);
      const headers = {
        "Content-Type": nextMime,
        "X-Session-Id": sid,
        "X-Attachment-Name": encodeURIComponent(nextName),
      };
      if (sessionCwd) headers["X-Workspace-Cwd"] = encodeURIComponent(sessionCwd);
      const resp = await fetch(`/api/ui/attachments/upload?${qs.toString()}`, {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: uploadFile,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.ok || !data?.attachment?.id) {
        throw new Error(data?.error || wbCopy().uploadFailed || "Attachment upload failed");
      }
      updateJobItem(localId, (item) => ({
        ...item,
        ...data.attachment,
        localPreviewUrl,
        previewUrl: localPreviewUrl || data.attachment.previewUrl,
        uploading: false,
      }));
    } catch (err) {
      if (localPreviewUrl) {
        try { URL.revokeObjectURL(localPreviewUrl); } catch {}
      }
      updateJobItem(localId, () => null);
      pushToast(err?.message || wbCopy().uploadFailed || "Attachment upload failed", true);
    }
  });
}

function deriveRelativeWorkspacePath(absPath, baseCwd) {
  const full = String(absPath || "").trim();
  const base = String(baseCwd || "").trim().replace(/[\\/]+$/, "");
  if (!full || !base) return "";
  const fullNorm = full.replace(/\\/g, "/");
  const baseNorm = base.replace(/\\/g, "/");
  if (fullNorm.toLowerCase().startsWith(`${baseNorm.toLowerCase()}/`)) {
    return fullNorm.slice(baseNorm.length + 1);
  }
  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function resolveFriendlyFileError(resData) {
  const wb = wbCopy();
  if (resData?.code === "OUTSIDE_ROOTS") {
    return wb.fileOutsideRoots || wb.filesOutsideRoots || "File is outside allowed workspace roots";
  }
  if (resData?.code === "NOT_FOUND") {
    return wb.fileNotFound || "Target file does not exist or was moved";
  }
  return resData?.error || wb.fileOpenFailed || "Failed to open file";
}

function buildSvgDataUri(rawSvg) {
  let svg = String(rawSvg || "").trim();
  if (!svg) return "";
  if (/<svg\b/i.test(svg) && !/\bxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function syncCodeEditorScroll(textarea) {
  if (!textarea) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const gutterEl = editorEl.querySelector(".wb-code-gutter");
  const highlightEl = editorEl.querySelector(".wb-code-highlight");
  if (gutterEl) gutterEl.scrollTop = textarea.scrollTop;
  if (highlightEl) {
    highlightEl.scrollTop = textarea.scrollTop;
    highlightEl.scrollLeft = textarea.scrollLeft;
  }
}

function syncCodeEditorDirtyCrumb() {
  const crumbEl = document.querySelector(".wb-toolbar .wb-path-crumb");
  if (!crumbEl || !state.openFile) return;
  const baseName = state.openFile.relPath || state.openFile.name || "";
  const isDirty = state.fileEditing && state.fileDraft !== String(state.openFile.content || "");
  const nextText = `${baseName}${isDirty ? " *" : ""}`;
  if (crumbEl.textContent !== nextText) {
    crumbEl.textContent = nextText;
  }
}

let codeEditorHighlightTimer = 0;

function applyCodeEditorHighlightNow(textarea) {
  if (!textarea || !textarea.isConnected || !workspaceKitMod) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const value = textarea.value;
  const filePath = state.openFile?.relPath || state.openFile?.name || state.openFile?.path || "";
  const lang = editorEl.dataset.lang || workspaceKitMod.resolveLanguageFromPath(filePath, value);
  const next = workspaceKitMod.renderEditorHighlightHtml(value, { lang, filePath });

  editorEl.classList.toggle("is-plain-fallback", next.degraded);
  editorEl.dataset.highlightMode = next.degraded ? "plain" : "syntax";
  if (next.lang && editorEl.dataset.lang !== next.lang) {
    editorEl.dataset.lang = next.lang;
  }

  const codeEl = editorEl.querySelector(".wb-code-highlight > code");
  if (codeEl) {
    if (next.degraded) {
      if (codeEl.innerHTML !== "") codeEl.innerHTML = "";
    } else {
      codeEl.innerHTML = next.html;
    }
  }
  syncCodeEditorScroll(textarea);
}

function syncCodeEditorPresentation(textarea, { immediate = false } = {}) {
  if (!textarea || !workspaceKitMod) return;
  const editorEl = textarea.closest(".wb-code-editor");
  if (!editorEl) return;
  const lineCount = workspaceKitMod.countCodeLines(textarea.value);
  const gutterEl = editorEl.querySelector(".wb-code-gutter");
  const prevLines = Number(gutterEl?.dataset.lineCount || 0);
  if (gutterEl && prevLines !== lineCount) {
    gutterEl.dataset.lineCount = String(lineCount);
    gutterEl.textContent = workspaceKitMod.buildLineNumbersText(lineCount);
    editorEl.style.setProperty("--wb-gutter-digits", String(workspaceKitMod.getGutterDigitWidth(lineCount)));
  }

  if (codeEditorHighlightTimer) {
    clearTimeout(codeEditorHighlightTimer);
    codeEditorHighlightTimer = 0;
  }
  if (!immediate && lineCount > workspaceKitMod.EDITOR_HIGHLIGHT_DEBOUNCE_LINES) {
    syncCodeEditorScroll(textarea);
    codeEditorHighlightTimer = setTimeout(() => {
      codeEditorHighlightTimer = 0;
      applyCodeEditorHighlightNow(textarea);
    }, workspaceKitMod.EDITOR_HIGHLIGHT_DEBOUNCE_MS);
    return;
  }
  applyCodeEditorHighlightNow(textarea);
}

function scrollHighlightedFileLineIntoView() {
  const target = document.querySelector(".wb-file-preview-pre .wb-code-line.is-target");
  if (target) {
    target.scrollIntoView({ block: "center", inline: "nearest" });
  }
}

async function openWorkspaceFile(
  filePath,
  relPath = "",
  { line = 0, endLine = 0, openRightPanel = false, preferredMode = "", preserveScroll = false, silentOnError = false, startEditing = false } = {}
) {
  wkDisposeMedia(state.openFile);
  if (openRightPanel) {
    const wasOpen = state.rightPanelOpen;
    state.rightTab = "files";
    localStorage.setItem("lmcp_ui_right_tab", "files");
    state.rightPanelOpen = true;
    localStorage.setItem("lmcp_ui_right_open", "1");
    if (isTabletViewport()) state.tabletDrawerOpen = false;
    if (!state.filesCwd) state.filesCwd = getActiveWorkspaceCwd();
    if (!state.filesProjectKey) state.filesProjectKey = getActiveWorkspaceProjectContextKey();
    if (!wasOpen) render();
  }
  if (!preserveScroll) {
    state.pendingRightScroll = null;
  }
  state.filesLoading = true;
  state.fileEditing = false;
  state.fileDraft = "";
  patchRightPane();
  patchLoadingBarsOnly();

  const params = new URLSearchParams({ path: String(filePath || "") });
  const activeCwd = getActiveWorkspaceCwd();
  if (activeCwd) params.set("cwd", activeCwd);
  const [res, wk] = await Promise.all([
    apiFetch(`/api/ui/workspace/file?${params.toString()}`),
    ensureWorkspaceKit(),
  ]);
  state.filesLoading = false;
  patchLoadingBarsOnly();
  const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
  if (res.ok) {
    const routeKind = wk.resolvePreviewRouteKind(res.data.name || filePath, res.data);
    const derivedRel = relPath || deriveRelativeWorkspacePath(res.data.path, activeCwd) || res.data.name;
    const defaultMode = wk.isVisualPreviewRouteKind(routeKind) ? "preview" : "source";
    state.fileViewMode =
      preferredMode === "source" || (preferredMode === "preview" && wk.isVisualPreviewRouteKind(routeKind))
        ? preferredMode
        : defaultMode;
    state.openFileHighlight = line > 0 ? { line, endLine: endLine >= line ? endLine : line } : null;
    state.openFile = { ...res.data, routeKind, relPath: derivedRel };
    state.fileDraft = res.data.kind === "text" ? String(res.data.content || "") : "";
    if (startEditing && res.data.kind === "text" && res.data.editable) {
      state.fileEditing = true;
    }
    if (projKey) {
      state.filesProjectKey = projKey;
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        cwd: activeCwd || state.filesCwd || "",
        filesSub: state.filesSub || "",
        openFilePath: state.openFile.path || String(filePath || ""),
        openFileRelPath: derivedRel || "",
        fileViewMode: state.fileViewMode,
        ...(preserveScroll ? {} : { previewScrollTop: 0, previewScrollLeft: 0 }),
      });
    }
    wk.initWorkspaceMediaPreview(state.openFile, {
      onUpdate: () => patchRightPane(),
    });
  } else {
    if (projKey && silentOnError) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        openFilePath: "",
        openFileRelPath: "",
        previewScrollTop: 0,
        previewScrollLeft: 0,
      });
    }
    if (!silentOnError) {
      pushToast(resolveFriendlyFileError(res.data), true);
    }
    if ((openRightPanel || silentOnError) && !state.openFile && state.filesEntries.length === 0 && activeCwd) {
      void loadWorkspaceFiles(activeCwd, state.filesSub || "");
      return;
    }
  }
  if (state.openFile?.kind !== "image") {
    patchRightPane();
    if (startEditing && state.fileEditing) {
      requestAnimationFrame(() => document.getElementById("file-editor-input")?.focus());
    }
  }
}

async function saveOpenWorkspaceFile() {
  if (!state.openFile || state.openFile.kind !== "text" || state.fileSaving) return;
  state.fileSaving = true;
  patchRightPane();
  const res = await apiFetch("/api/ui/workspace/file", {
    method: "POST",
    body: JSON.stringify({ path: state.openFile.path, content: state.fileDraft }),
  });
  state.fileSaving = false;
  if (res.ok) {
    state.openFile = {
      ...state.openFile,
      content: state.fileDraft,
      size: res.data?.size ?? state.openFile.size,
      mtimeMs: res.data?.mtimeMs ?? state.openFile.mtimeMs,
    };
    state.fileEditing = false;
    state.filesLastLoadedAt = 0;
    pushToast(wbCopy().filesSavedToast || "Saved");
  } else {
    pushToast(res.data?.error || wbCopy().filesSaveFailed || "Save failed", true);
  }
  patchRightPane();
}

async function loadWorkspaceDiff(cwd) {
  if (!cwd) {
    state.diffCwd = "";
    state.diffData = null;
    state.diffError = wbCopy().filesNoCwd || "No workspace directory";
    patchRightPane();
    return;
  }
  state.diffLoading = true;
  state.diffError = "";
  state.diffCwd = cwd;
  patchRightPane();
  const res = await apiFetch(`/api/ui/workspace/diff?cwd=${encodeURIComponent(cwd)}`);
  state.diffLoading = false;
  if (res.ok) {
    state.diffData = res.data;
    state.diffError = "";
  } else {
    state.diffData = null;
    state.diffError = res.data?.error || wbCopy().filesOutsideRoots || "Access denied";
  }
  patchRightPane();
}

async function loadShellList({ autoSelect = true } = {}) {
  const res = await apiFetch("/api/ui/shell/list");
  if (!res.ok) return;
  state.shells = Array.isArray(res.data?.shells) ? res.data.shells : [];
  if (autoSelect && (!state.activeShellId || !state.shells.some((s) => s.id === state.activeShellId))) {
    state.activeShellId = state.shells[0]?.id || "";
  }
  if (state.activeShellId) {
    await fetchShellOutput(state.activeShellId);
  } else {
    patchRightPane();
  }
}

async function fetchShellOutput(shellId, { full = false } = {}) {
  if (!shellId) return;
  const since = full ? 0 : state.shellSeqById.get(shellId) || 0;
  const res = await apiFetch(`/api/ui/shell/output?id=${encodeURIComponent(shellId)}&since=${since}`);
  if (!res.ok) return;
  if (res.data?.shell) {
    const idx = state.shells.findIndex((s) => s.id === shellId);
    if (idx >= 0) state.shells[idx] = res.data.shell;
    else state.shells.push(res.data.shell);
  }
  const incoming = Array.isArray(res.data?.chunks) ? res.data.chunks : [];
  const prev = full || res.data?.truncated ? [] : state.shellChunksById.get(shellId) || [];
  if (incoming.length > 0 || full || res.data?.truncated) {
    const merged = [...prev, ...incoming].slice(-800);
    state.shellChunksById.set(shellId, merged);
  }
  if (Number.isFinite(Number(res.data?.latestSeq))) {
    state.shellSeqById.set(shellId, Number(res.data.latestSeq));
  }
  patchShellViewportOnly();
}

async function openNewShell() {
  if (state.shellLoading) return;
  state.shellLoading = true;
  patchRightPane();
  const cwd = getActiveWorkspaceCwd();
  const res = await apiFetch("/api/ui/shell/open", {
    method: "POST",
    body: JSON.stringify({ cwd }),
  });
  state.shellLoading = false;
  if (res.ok && res.data?.shell) {
    state.shells = [...state.shells.filter((s) => s.id !== res.data.shell.id), res.data.shell];
    state.activeShellId = res.data.shell.id;
    state.shellChunksById.set(res.data.shell.id, []);
    state.shellSeqById.set(res.data.shell.id, 0);
    state.shellCmdDraft = "";
    state.shellCursorPos = 0;
    state.shellComposingText = "";
    state.shellCompletions = null;
    await fetchShellOutput(res.data.shell.id, { full: true });
    patchRightPane();
    focusShellTerminalInput();
  } else {
    pushToast(res.data?.error || wbCopy().shellDisabled || "Failed to open shell", true);
    patchRightPane();
  }
}

function getActiveShell() {
  return state.shells.find((s) => s.id === state.activeShellId) || null;
}

function focusShellTerminalInput({ preventScroll = true } = {}) {
  const inp = document.getElementById("shell-cmd-input");
  if (!inp || inp.disabled) return;
  try {
    inp.focus({ preventScroll });
  } catch {
    inp.focus();
  }
  const len = inp.value.length;
  const pos = Math.max(0, Math.min(len, Number(state.shellCursorPos) || 0));
  if (document.activeElement === inp && typeof inp.setSelectionRange === "function") {
    try {
      inp.setSelectionRange(pos, pos);
    } catch {}
  }
}

function syncShellDraftFromElement(el, { keepCompletions = false } = {}) {
  if (!el) return;
  const nextVal = String(el.value ?? "");
  const nextPos = Math.max(0, Math.min(nextVal.length, Number(el.selectionStart ?? nextVal.length)));
  const textChanged = nextVal !== state.shellCmdDraft;
  state.shellCmdDraft = nextVal;
  state.shellCursorPos = nextPos;
  if (textChanged && !keepCompletions) {
    state.shellCompletions = null;
  }
  patchShellLiveLineOnly();
}

function setShellDraftAndCaret(nextText, nextPos, { keepCompletions = false } = {}) {
  const val = String(nextText ?? "");
  const pos = Math.max(0, Math.min(val.length, Number(nextPos ?? val.length)));
  state.shellCmdDraft = val;
  state.shellCursorPos = pos;
  if (!keepCompletions) {
    state.shellCompletions = null;
  }
  const inp = document.getElementById("shell-cmd-input");
  if (inp) {
    inp.value = val;
    if (typeof inp.setSelectionRange === "function") {
      try {
        inp.setSelectionRange(pos, pos);
      } catch {}
    }
  }
  patchShellLiveLineOnly();
}

function applyShellCompletionCandidate(idx) {
  const comp = state.shellCompletions;
  if (!comp || !Array.isArray(comp.items) || !comp.items[idx]) return;
  const item = comp.items[idx];
  const draft = String(state.shellCmdDraft || "");
  const start = Math.max(0, Math.min(draft.length, comp.replaceStart));
  const end = Math.max(start, Math.min(draft.length, comp.replaceEnd));
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const inserted = String(item.text || "");
  const spacer = !item.isDir && !inserted.endsWith("/") && !inserted.endsWith("\\") && (!after || !after.startsWith(" ")) ? " " : "";
  const nextDraft = `${before}${inserted}${spacer}${after}`;
  const nextCaret = before.length + inserted.length + spacer.length;
  state.shellCompletions = null;
  setShellDraftAndCaret(nextDraft, nextCaret);
  focusShellTerminalInput();
}

async function handleActiveShellTabComplete() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  const comp = state.shellCompletions;
  if (comp && Array.isArray(comp.items) && comp.items.length > 1) {
    const nextIdx = (comp.selectedIndex + 1) % comp.items.length;
    comp.selectedIndex = nextIdx;
    const item = comp.items[nextIdx];
    const draft = String(state.shellCmdDraft || "");
    const before = draft.slice(0, comp.replaceStart);
    const after = draft.slice(comp.replaceEnd);
    const inserted = String(item.text || "");
    const nextDraft = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    comp.replaceEnd = nextCaret;
    setShellDraftAndCaret(nextDraft, nextCaret, { keepCompletions: true });
    return;
  }

  const line = String(state.shellCmdDraft || "");
  const cursor = Math.max(0, Math.min(line.length, Number(state.shellCursorPos) || 0));
  const res = await apiFetch("/api/ui/shell/complete", {
    method: "POST",
    body: JSON.stringify({ id: active.id, line, cursor }),
  });
  if (!res.ok || !res.data) return;
  const candidates = Array.isArray(res.data.candidates) ? res.data.candidates : [];
  const replaceStart = Math.max(0, Number(res.data.replaceStart) || 0);
  const replaceEnd = Math.max(replaceStart, Number(res.data.replaceEnd) || replaceStart);
  if (candidates.length === 0) {
    state.shellCompletions = null;
    patchShellLiveLineOnly();
    pushToast(wbCopy().shellCompleteEmpty || "No completions");
    return;
  }
  if (candidates.length === 1) {
    const single = candidates[0];
    const before = line.slice(0, replaceStart);
    const after = line.slice(replaceEnd);
    const inserted = String(single.text || "");
    const spacer = !single.isDir && !inserted.endsWith("/") && !inserted.endsWith("\\") && (!after || !after.startsWith(" ")) ? " " : "";
    const nextDraft = `${before}${inserted}${spacer}${after}`;
    const nextCaret = before.length + inserted.length + spacer.length;
    state.shellCompletions = null;
    setShellDraftAndCaret(nextDraft, nextCaret);
    return;
  }
  const commonPrefix = String(res.data.commonPrefix || "");
  const currentSlice = line.slice(replaceStart, replaceEnd);
  let nextDraft = line;
  let nextCaret = cursor;
  let nextEnd = replaceEnd;
  if (commonPrefix.length > currentSlice.length) {
    nextDraft = `${line.slice(0, replaceStart)}${commonPrefix}${line.slice(replaceEnd)}`;
    nextCaret = replaceStart + commonPrefix.length;
    nextEnd = nextCaret;
  }
  state.shellCompletions = {
    items: candidates,
    selectedIndex: -1,
    replaceStart,
    replaceEnd: nextEnd,
  };
  setShellDraftAndCaret(nextDraft, nextCaret, { keepCompletions: true });
}

function navigateShellHistory(direction) {
  if (state.shellCompletions?.items?.length) {
    const items = state.shellCompletions.items;
    const cur = state.shellCompletions.selectedIndex;
    const next = direction < 0
      ? (cur <= 0 ? items.length - 1 : cur - 1)
      : (cur >= items.length - 1 ? 0 : cur + 1);
    state.shellCompletions.selectedIndex = next;
    patchShellLiveLineOnly();
    return;
  }
  if (direction < 0 && state.shellHistory.length > 0) {
    state.shellHistoryIdx = Math.min(state.shellHistory.length - 1, state.shellHistoryIdx + 1);
    const val = state.shellHistory[state.shellHistory.length - 1 - state.shellHistoryIdx] || "";
    setShellDraftAndCaret(val, val.length);
    return;
  }
  if (direction > 0) {
    if (state.shellHistoryIdx <= 0) {
      state.shellHistoryIdx = -1;
      setShellDraftAndCaret("", 0);
    } else {
      state.shellHistoryIdx -= 1;
      const val = state.shellHistory[state.shellHistory.length - 1 - state.shellHistoryIdx] || "";
      setShellDraftAndCaret(val, val.length);
    }
  }
}

async function submitActiveShellCommand() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  const comp = state.shellCompletions;
  if (comp && comp.selectedIndex >= 0 && comp.items?.[comp.selectedIndex]) {
    applyShellCompletionCandidate(comp.selectedIndex);
    return;
  }
  const raw = String(state.shellCmdDraft || "");
  const trimmed = raw.trim();
  if (trimmed && state.shellHistory[state.shellHistory.length - 1] !== raw.replace(/\r?\n$/, "")) {
    state.shellHistory.push(raw.replace(/\r?\n$/, ""));
    if (state.shellHistory.length > 80) state.shellHistory.shift();
  }
  state.shellHistoryIdx = -1;
  state.shellCompletions = null;
  state.shellComposingText = "";
  setShellDraftAndCaret("", 0);

  const payload = trimmed
    ? { id: active.id, data: raw.replace(/\r?\n$/, ""), echo: true }
    : { id: active.id, data: "\n", echo: false };
  const res = await apiFetch("/api/ui/shell/input", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    pushToast(res.data?.error || "Shell error", true);
  }
  await fetchShellOutput(active.id);
}

async function interruptActiveShell() {
  if (!state.activeShellId) return;
  state.shellCompletions = null;
  state.shellComposingText = "";
  setShellDraftAndCaret("", 0);
  await apiFetch("/api/ui/shell/interrupt", {
    method: "POST",
    body: JSON.stringify({ id: state.activeShellId }),
  });
  await fetchShellOutput(state.activeShellId);
}

async function sendActiveShellEof() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  state.shellCompletions = null;
  state.shellComposingText = "";
  await apiFetch("/api/ui/shell/input", {
    method: "POST",
    body: JSON.stringify({ id: active.id, data: "", echo: false, signal: "eof" }),
  });
  await fetchShellOutput(active.id);
}

async function clearActiveShell() {
  if (!state.activeShellId) return;
  await apiFetch("/api/ui/shell/clear", {
    method: "POST",
    body: JSON.stringify({ id: state.activeShellId }),
  });
  state.shellChunksById.set(state.activeShellId, []);
  patchShellViewportOnly();
}

async function pasteIntoActiveShell() {
  const active = getActiveShell();
  if (!active || active.status !== "running") return;
  try {
    if (!navigator.clipboard?.readText) throw new Error("Clipboard unavailable");
    const clip = await navigator.clipboard.readText();
    if (!clip) return;
    insertTextAtShellCursor(String(clip));
    focusShellTerminalInput();
  } catch {
    pushToast(wbCopy().shellPasteDenied || "Clipboard unavailable");
    focusShellTerminalInput();
  }
}

function insertTextAtShellCursor(rawInsert) {
  const text = String(rawInsert || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return;
  const draft = String(state.shellCmdDraft || "");
  const pos = Math.max(0, Math.min(draft.length, Number(state.shellCursorPos) || 0));
  if (text.includes("\n")) {
    const firstPart = draft.slice(0, pos) + text;
    const lines = firstPart.split("\n");
    const head = lines.slice(0, -1).join("\n");
    const tail = lines[lines.length - 1] + draft.slice(pos);
    void apiFetch("/api/ui/shell/input", {
      method: "POST",
      body: JSON.stringify({ id: state.activeShellId, data: head, echo: true }),
    }).then(() => fetchShellOutput(state.activeShellId));
    setShellDraftAndCaret(tail, lines[lines.length - 1].length);
    return;
  }
  const nextDraft = draft.slice(0, pos) + text + draft.slice(pos);
  setShellDraftAndCaret(nextDraft, pos + text.length);
}

async function syncRightPanelForSession({ force = false, reloadFiles = false } = {}) {
  if (!state.rightPanelOpen) return;
  void ensureWorkspaceKit()
    .then(() => {
      if (state.rightPanelOpen) patchRightPane();
    })
    .catch(() => {});
  const cwd = getActiveWorkspaceCwd();
  const projKey = getActiveWorkspaceProjectContextKey();
  if (state.rightTab === "files") {
    const sameProject = Boolean(projKey && state.filesProjectKey === projKey);
    const hasLoadedContext = Boolean(state.openFile || state.filesEntries.length > 0 || state.filesCwd);
    if (!reloadFiles && sameProject && hasLoadedContext) {
      if (!state.openFile) {
        scheduleSilentFilesRefresh({ minAgeMs: 3000, delayMs: 60 });
      }
      return;
    }
    if (state.filesProjectKey && state.filesProjectKey !== projKey) {
      persistActiveRightWorkspaceState({ projectKeyOverride: state.filesProjectKey });
    }
    state.filesProjectKey = projKey;
    const saved = projKey
      ? getStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey)
      : null;
    if (!reloadFiles && saved?.openFilePath) {
      state.filesCwd = cwd || saved.cwd || "";
      state.filesSub = saved.filesSub || "";
      state.pendingRightScroll = {
        top: Number(saved.previewScrollTop || 0),
        left: Number(saved.previewScrollLeft || 0),
      };
      await openWorkspaceFile(saved.openFilePath, saved.openFileRelPath || "", {
        preferredMode: saved.fileViewMode || "",
        preserveScroll: true,
        silentOnError: true,
      });
      return;
    }
    wkDisposeMedia(state.openFile);
    state.openFile = null;
    state.openFileHighlight = null;
    state.fileEditing = false;
    state.pendingRightScroll = saved
      ? { top: Number(saved.previewScrollTop || 0), left: Number(saved.previewScrollLeft || 0) }
      : null;
    await loadWorkspaceFiles(cwd, saved?.filesSub || "", { preserveScroll: Boolean(saved) });
  } else if (state.rightTab === "diff") {
    if (force || state.diffCwd !== cwd) {
      await loadWorkspaceDiff(cwd);
    }
  } else if (state.rightTab === "shell") {
    await loadShellList({ autoSelect: true });
    patchRightPane();
  }
}

let syncInflight = null;
let backupPollTimer = null;
let lastListSyncAt = 0;

function hasAnyActiveSession() {
  if (state.activeDetail?.status === "running" || state.activeDetail?.status === "waiting") return true;
  return state.sessions.some((s) => s.status === "running" || s.status === "waiting");
}

function scheduleAdaptiveBackupPoll() {
  clearTimeout(backupPollTimer);
  if (!state.authenticated || document.hidden) return;
  const liveHealthy = isLiveTransportOpen();
  const intervalMs = !liveHealthy ? 3_500 : hasAnyActiveSession() ? 5_000 : 20_000;
  backupPollTimer = setTimeout(() => {
    if (!state.authenticated || document.hidden) return;
    void syncVisibleCockpitState({ reason: isLiveTransportOpen() ? "pulse" : "poll" });
  }, intervalMs);
}

async function syncVisibleCockpitState({ reason = "pulse" } = {}) {
  if (!state.authenticated || document.hidden) return;
  const now = Date.now();
  const liveHealthy = isLiveTransportOpen();
  const hasSelectedTimeline = Boolean(
    !state.selectedId ||
      (state.activeDetail?.id === state.selectedId &&
        Array.isArray(state.activeDetail.timeline) &&
        state.activeDetail.timeline.length > 0)
  );
  if (reason === "pulse" && liveHealthy && !hasAnyActiveSession() && hasSelectedTimeline && now - lastListSyncAt < 18_000) {
    scheduleAdaptiveBackupPoll();
    return;
  }
  if (syncInflight) return syncInflight;

  syncInflight = (async () => {
    lastListSyncAt = Date.now();
    const prevListSig = state.sessions.map((s) => `${s.id}:${s.status}:${s.updatedAt}`).join("|");
    const prevTurnsSig = document.getElementById("timeline-region")?.dataset.turnsSig || "";
    const prevDetailStatus = state.activeDetail?.status || "";

    const forceDetail =
      reason === "resume" || reason === "sse_reconnect" || reason === "sse_watchdog" || reason === "delta_init";
    const listPromise = refreshSessionsSlice({ skipPatch: true, background: true });
    let detailChanged = false;
    if (state.selectedId) {
      const detailRes = await fetchSessionDetail(state.selectedId, { silent: true, forceFresh: forceDetail });
      detailChanged = Boolean(detailRes && !detailRes.unchanged && !detailRes.aborted);
    }
    await listPromise;

    const nextListSig = state.sessions.map((s) => `${s.id}:${s.status}:${s.updatedAt}`).join("|");
    const nextTurnsSig = state.activeDetail ? computeTurnsSignature(state.activeDetail) : "";
    const nextRenderedSig = state.activeDetail ? computeTimelineSignature(state.activeDetail) : "";
    const prevRenderedSig = document.getElementById("timeline-region")?.dataset.renderedSig || "";
    const nextDetailStatus = state.activeDetail?.status || "";
    if (
      detailChanged ||
      nextListSig !== prevListSig ||
      nextDetailStatus !== prevDetailStatus ||
      nextTurnsSig !== prevTurnsSig ||
      nextRenderedSig !== prevRenderedSig
    ) {
      patchLiveRegions({ timelineChanged: detailChanged || nextTurnsSig !== prevTurnsSig });
    }
    const turnJustFinished = prevDetailStatus === "running" && nextDetailStatus !== "running";
    if (reason === "resume" || detailChanged || turnJustFinished) {
      scheduleSilentFilesRefresh({
        force: turnJustFinished,
        minAgeMs: reason === "resume" ? 4000 : 3500,
        delayMs: turnJustFinished ? 500 : 300,
      });
    }
    scheduleAdaptiveBackupPoll();
  })().finally(() => {
    syncInflight = null;
  });

  return syncInflight;
}

const UI_VERSION_POLL_MS = 30_000;
const UI_VERSION_RELOAD_DELAY_MS = 1800;
const UI_VERSION_BUSY_RETRY_MS = 2000;

let uiVersionCheckInflight = false;
let uiVersionReloadTimer = null;
let uiVersionReloading = false;

function resolveClientUiVersion() {
  try {
    const meta = document.querySelector('meta[name="lmcp-ui-version"]')?.getAttribute("content");
    if (meta && /^[0-9a-f]{8,16}$/i.test(meta.trim())) return meta.trim();
  } catch {}
  try {
    const v = new URL(import.meta.url).searchParams.get("v");
    if (v && /^[0-9a-f]{8,16}$/i.test(v.trim())) return v.trim();
  } catch {}
  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

const CLIENT_UI_VERSION = resolveClientUiVersion();

function isUiBusyForReload() {
  if (
    state.sending ||
    state.creating ||
    state.creatingProject ||
    state.authSubmitting ||
    state.fileSaving ||
    state.stopping
  ) {
    return true;
  }
  if (state.fileEditing && state.fileDraft !== String(state.openFile?.content || "")) return true;
  if (String(state.createPrompt || "").trim()) return true;
  if (String(state.projectNameInput || "").trim()) return true;
  for (const draft of state.draftBySession.values()) {
    if (String(draft || "").trim()) return true;
  }
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "TEXTAREA" || active.tagName === "INPUT") &&
    active.id !== "session-search-input" &&
    String(active.value || "").trim()
  ) {
    return true;
  }
  return false;
}

async function fetchLatestUiVersion() {
  const res = await fetch("/assets/version.json", {
    cache: "no-cache",
    credentials: "same-origin",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const v = typeof data?.version === "string" ? data.version.trim() : "";
  return /^[0-9a-f]{8,16}$/i.test(v) ? v : null;
}

function dismissUiUpdateBanner() {
  clearTimeout(uiVersionReloadTimer);
  uiVersionReloadTimer = null;
  if (!state.uiUpdatePending && !state.uiUpdateAutoReloading) return;
  state.uiUpdatePending = false;
  state.uiUpdateAutoReloading = false;
  renderToasts();
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

async function executeScheduledUiReload() {
  uiVersionReloadTimer = null;
  if (uiVersionReloading) return;
  if (isUiBusyForReload()) {
    if (state.uiUpdatePending && state.uiUpdateAutoReloading) {
      state.uiUpdateAutoReloading = false;
      renderToasts();
    }
    uiVersionReloadTimer = setTimeout(() => void executeScheduledUiReload(), UI_VERSION_BUSY_RETRY_MS);
    return;
  }
  try {
    const latest = await fetchLatestUiVersion();
    if (!latest || latest === CLIENT_UI_VERSION) {
      dismissUiUpdateBanner();
      return;
    }
    uiVersionReloading = true;
    window.location.reload();
  } catch {
    if (state.uiUpdatePending) {
      state.uiUpdateAutoReloading = false;
      renderToasts();
    }
  }
}

async function checkUiVersionUpdate(hintVersion = "") {
  if (!CLIENT_UI_VERSION || uiVersionCheckInflight || uiVersionReloading) return;
  if (hintVersion && hintVersion === CLIENT_UI_VERSION) {
    if (state.uiUpdatePending) dismissUiUpdateBanner();
    return;
  }
  uiVersionCheckInflight = true;
  try {
    const latest = await fetchLatestUiVersion();
    if (!latest) return;
    if (latest === CLIENT_UI_VERSION) {
      dismissUiUpdateBanner();
      return;
    }
    const busy = isUiBusyForReload();
    state.uiUpdatePending = true;
    state.uiUpdateAutoReloading = !busy;
    renderToasts();
    if (!uiVersionReloadTimer) {
      uiVersionReloadTimer = setTimeout(
        () => void executeScheduledUiReload(),
        busy ? UI_VERSION_BUSY_RETRY_MS : UI_VERSION_RELOAD_DELAY_MS
      );
    }
  } catch {
    // Transient offline/restart gaps must not trigger a disruptive reload.
  } finally {
    uiVersionCheckInflight = false;
  }
}

function installUiVersionWatcher() {
  if (!CLIENT_UI_VERSION || document.documentElement.dataset.uiVersionBound === "1") return;
  document.documentElement.dataset.uiVersionBound = "1";
  setInterval(() => {
    if (!document.hidden) void checkUiVersionUpdate();
  }, UI_VERSION_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void checkUiVersionUpdate();
  });
  void checkUiVersionUpdate();
}

function bindVisibilitySyncEngine() {
  if (document.documentElement.dataset.visBound === "1") return;
  document.documentElement.dataset.visBound = "1";
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      captureAndPersistActiveTimelineAnchor();
      persistActiveRightWorkspaceState();
      scheduleLiveHeartbeat();
      return;
    }
    if (!state.authenticated) return;
    scheduleLiveHeartbeat();
    if (!isLiveTransportOpen()) {
      startLiveTransport();
    } else {
      scheduleInitialBaselinePing(250);
      if (!liveP2p.isActive() && liveMode === "ws") {
        scheduleWebRtcUpgrade(350);
      }
    }
    void syncVisibleCockpitState({ reason: "resume" });
  });
  window.addEventListener("focus", () => {
    if (!state.authenticated || document.hidden) return;
    const now = Date.now();
    if (now - lastFocusSyncAt < 2000) return;
    lastFocusSyncAt = now;
    if (!isLiveTransportOpen()) {
      startLiveTransport();
    }
    void syncVisibleCockpitState({ reason: "resume" });
  });
  window.addEventListener("online", () => {
    state.netStats.online = true;
    state.netStats.consecutiveFailures = 0;
    if (!state.authenticated) return;
    liveReconnectAttempts = 0;
    liveP2p.resetRetries();
    if (!isLiveTransportOpen()) {
      state.netStats.showOfflineAlert = false;
      patchNetworkStatusPill();
      startLiveTransport();
    } else {
      clearNetworkGraceAlert({ patch: true });
      scheduleInitialBaselinePing(250);
      if (liveP2p.isActive()) {
        void liveP2p.measurePing(1500);
      } else if (liveMode === "ws") {
        scheduleWebRtcUpgrade(600);
      }
    }
    if (!document.hidden) {
      void syncVisibleCockpitState({ reason: "resume" });
    }
  });
  window.addEventListener("offline", () => {
    state.netStats.online = false;
    state.netStats.showOfflineAlert = true;
    if (liveP2p.isActive()) {
      liveP2p.downgrade("browser_offline", { notifyServer: false, scheduleRetry: false });
    }
    patchNetworkStatusPill();
  });
  try {
    const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    netConn?.addEventListener?.("change", () => {
      if (!state.authenticated || state.netStats.online === false) return;
      liveP2p.resetRetries();
      if (liveP2p.isActive()) {
        void liveP2p.measurePing(1500);
      } else if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
        scheduleWebRtcUpgrade(700);
      }
    });
  } catch {}
}

function buildCurrentSubscriptionPayload({ forceCatchup = false } = {}) {
  const sessionId = state.selectedId || "";
  const sinceVersion =
    sessionId && state.activeDetail?.id === sessionId ? String(state.activeDetail.version || "") : "";
  const terminalId = state.activeShellId || "";
  const workspaceCwd = getActiveWorkspaceCwd() || "";
  const sinceShellSeq = terminalId ? Number(state.shellSeqById.get(terminalId) || 0) : undefined;
  return {
    sessionId,
    sinceVersion,
    terminalId,
    workspaceCwd,
    ...(sinceShellSeq !== undefined ? { sinceShellSeq } : {}),
    ...(forceCatchup ? { forceCatchup: true } : {}),
  };
}

function buildWsStreamUrl() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams();
  const sub = buildCurrentSubscriptionPayload();
  if (sub.sessionId) qs.set("sessionId", sub.sessionId);
  if (sub.sinceVersion) qs.set("version", sub.sinceVersion);
  if (sub.terminalId) qs.set("terminalId", sub.terminalId);
  if (sub.workspaceCwd) qs.set("workspaceCwd", sub.workspaceCwd);
  const suffix = qs.toString();
  return `${proto}//${window.location.host}/api/ui/ws${suffix ? `?${suffix}` : ""}`;
}

function buildSseStreamUrl(clientId = "") {
  const qs = new URLSearchParams();
  if (clientId) qs.set("clientId", clientId);
  const sub = buildCurrentSubscriptionPayload();
  if (sub.sessionId) qs.set("sessionId", sub.sessionId);
  if (sub.sinceVersion) qs.set("version", sub.sinceVersion);
  if (sub.terminalId) qs.set("terminalId", sub.terminalId);
  if (sub.workspaceCwd) qs.set("workspaceCwd", sub.workspaceCwd);
  const suffix = qs.toString();
  return suffix ? `/api/ui/stream?${suffix}` : "/api/ui/stream";
}

function applyOptimisticSendState(sid, promptText = "", sendData = null) {
  const cur = state.activeDetail;
  if (!cur || cur.id !== sid) return;
  const eng = String(cur.engine || "").toLowerCase();
  const engMeta = (state.engines || []).find((e) => e.engine === eng);
  const stopMode =
    sendData?.stopMode ||
    (sendData?.remoteStopSupported === true
      ? "hard"
      : sendData?.remoteStopSupported === false
      ? "unsupported"
      : cur.stopMode || engMeta?.stopMode || "unsupported");
  const remoteStopSupported =
    typeof sendData?.remoteStopSupported === "boolean"
      ? sendData.remoteStopSupported
      : stopMode === "hard";
  const canStop =
    typeof sendData?.canStop === "boolean"
      ? sendData.canStop
      : stopMode === "hard" || Number(cur.queuedCount || 0) > 0;
  const prevTimeline = Array.isArray(cur.timeline) ? cur.timeline : [];
  const lastRealSeq = prevTimeline.reduce((acc, it) => (!it?._optimistic && Number(it?.seq) > acc ? Number(it.seq) : acc), 0);
  const cleanPrompt = String(promptText || "").trim();
  const alreadyHasOptimistic =
    cleanPrompt &&
    prevTimeline.length > 0 &&
    prevTimeline[prevTimeline.length - 1]?._optimistic &&
    prevTimeline[prevTimeline.length - 1]?.text === cleanPrompt;
  const nextTimeline =
    cleanPrompt && !alreadyHasOptimistic
      ? [
          ...prevTimeline,
          {
            kind: "user",
            text: cleanPrompt,
            seq: lastRealSeq + 1,
            time: new Date().toISOString(),
            _optimistic: true,
          },
        ]
      : prevTimeline;

  const updated = {
    ...cur,
    status: "running",
    canStop,
    stopMode,
    remoteStopSupported,
    pendingQuestion: null,
    ...(sendData?.taskId ? { activeTaskId: sendData.taskId } : {}),
    ...(sendData?.transport ? { transport: sendData.transport } : {}),
    timeline: nextTimeline,
    totalTurns: Math.max(Number(cur.totalTurns || 0), nextTimeline.length),
  };
  state.selectedAskOptionsBySession.delete(sid);
  state.activeDetail = updated;
  state.stopping = false;
  putDetailCache(sid, { session: updated });

  const listIdx = state.sessions.findIndex((s) => s.id === sid);
  if (listIdx >= 0) {
    state.sessions[listIdx] = {
      ...state.sessions[listIdx],
      status: "running",
      canStop,
      stopMode,
      remoteStopSupported,
      updatedAt: new Date().toISOString(),
    };
  }
  scheduleAdaptiveBackupPoll();
}

function applySessionDelta(delta) {
  if (!delta || !delta.sessionId || delta.sessionId !== state.selectedId) return;
  clearTimeout(postSendFallbackTimer);
  postSendFallbackTimer = null;
  const cur = state.activeDetail;
  if (!cur || cur.id !== delta.sessionId) {
    void syncVisibleCockpitState({ reason: "delta_init" });
    return;
  }

  const tailItems = Array.isArray(delta.tailItems) ? delta.tailItems : [];
  const prevTimeline = (Array.isArray(cur.timeline) ? cur.timeline : []).filter((t) => !t?._optimistic);
  let nextTimeline = prevTimeline;

  if (tailItems.length > 0) {
    const firstTailSeq = Number(tailItems[0]?.seq || 0);
    const prevLastSeq = Number(prevTimeline[prevTimeline.length - 1]?.seq || 0);
    if (firstTailSeq > 0 && prevLastSeq > 0 && firstTailSeq > prevLastSeq + 1) {
      void fetchSessionDetail(delta.sessionId, { silent: true }).then((res) => {
        if (res && !res.unchanged && !res.aborted && state.selectedId === delta.sessionId) {
          patchLiveRegions({ timelineChanged: true });
        }
      });
      return;
    }
    if (firstTailSeq > 0) {
      const prefix = prevTimeline.filter((t) => Number(t?.seq || 0) < firstTailSeq);
      nextTimeline = [...prefix, ...tailItems];
    } else {
      nextTimeline = tailItems;
    }
  } else if (Number(delta.totalTurns || 0) === 0) {
    nextTimeline = [];
  }

  const prevStatus = cur.status;
  const nextStatus = delta.status || cur.status;
  const nextStopMode = delta.stopMode || cur.stopMode || "";
  const nextRemoteStopSupported =
    typeof delta.remoteStopSupported === "boolean"
      ? delta.remoteStopSupported
      : cur.remoteStopSupported;
  const nextCanStop =
    delta.canStop !== undefined
      ? Boolean(delta.canStop)
      : nextStatus === "running" || (nextStatus === "waiting" && cur.engine === "antigravity")
      ? Boolean(cur.canStop)
      : false;
  if (nextStatus !== "running" && nextStatus !== "waiting") {
    state.stopping = false;
  }
  const nextPendingQuestion =
    nextStatus === "waiting"
      ? delta.pendingQuestion !== undefined
        ? delta.pendingQuestion
        : cur.pendingQuestion ?? null
      : null;
  if (!nextPendingQuestion || (cur.pendingQuestion?.stepId || "") !== (nextPendingQuestion?.stepId || "")) {
    state.selectedAskOptionsBySession.delete(delta.sessionId);
  }
  const wasColdDeepLinkPending = Boolean(cur._coldDeepLinkPending);
  const updated = {
    ...cur,
    _coldDeepLinkPending: false,
    status: nextStatus,
    version: delta.version || cur.version,
    canReply: delta.canReply !== undefined ? Boolean(delta.canReply) : cur.canReply,
    canStop: nextCanStop,
    ...(nextStopMode ? { stopMode: nextStopMode } : {}),
    ...(typeof nextRemoteStopSupported === "boolean" ? { remoteStopSupported: nextRemoteStopSupported } : {}),
    pendingPermission: delta.pendingPermission ?? null,
    pendingQuestion: nextPendingQuestion,
    queuedCount: Number(delta.queuedCount ?? cur.queuedCount ?? 0),
    queuedItems: Array.isArray(delta.queuedItems) ? delta.queuedItems : cur.queuedItems || [],
    totalTurns: Number(delta.totalTurns ?? nextTimeline.length),
    oldestSeq: Number(delta.oldestSeq || cur.oldestSeq || nextTimeline[0]?.seq || 0),
    newestSeq: Number(delta.newestSeq || nextTimeline[nextTimeline.length - 1]?.seq || 0),
    hasOlder: delta.hasOlder !== undefined ? Boolean(delta.hasOlder) : cur.hasOlder,
    olderCount: Number(delta.olderCount ?? cur.olderCount ?? 0),
    timeline: nextTimeline,
  };
  state.activeDetail = updated;
  putDetailCache(delta.sessionId, { session: updated });
  if (wasColdDeepLinkPending) {
    clearColdDeepLinkRetry();
    void fetchSessionDetail(delta.sessionId, { silent: true, forceFresh: true }).then((res) => {
      if (res?.session && state.selectedId === delta.sessionId) {
        patchLiveRegions({ timelineChanged: true });
      }
    });
  }

  const listIdx = state.sessions.findIndex((s) => s.id === delta.sessionId);
  if (listIdx >= 0) {
    const existingListSess = state.sessions[listIdx];
    if (
      existingListSess.status !== updated.status ||
      Boolean(existingListSess.canStop) !== Boolean(updated.canStop) ||
      String(existingListSess.stopMode || "") !== String(updated.stopMode || "") ||
      Number(existingListSess.queuedCount || 0) !== Number(updated.queuedCount || 0)
    ) {
      if (state.listRefreshPaused) {
        state.pendingListPatch = true;
      } else {
        state.sessions[listIdx] = {
          ...existingListSess,
          status: updated.status,
          canStop: updated.canStop,
          ...(updated.stopMode ? { stopMode: updated.stopMode } : {}),
          ...(typeof updated.remoteStopSupported === "boolean"
            ? { remoteStopSupported: updated.remoteStopSupported }
            : {}),
          queuedCount: updated.queuedCount,
          pendingPermission: updated.pendingPermission,
        };
        patchSessionListOnly();
      }
    }
  }

  patchLiveRegions({ timelineChanged: true, incremental: true });
  if (prevStatus !== updated.status) {
    scheduleAdaptiveBackupPoll();
  }
}

function clearPendingWsPings() {
  for (const [, entry] of pendingWsPings.entries()) {
    clearTimeout(entry.timer);
    try {
      entry.resolve(null);
    } catch {}
  }
  pendingWsPings.clear();
}

function scheduleLiveHeartbeat() {
  clearTimeout(livePingTimer);
  livePingTimer = null;
  if (!state.authenticated || !isLiveTransportOpen()) return;
  const p2pUp = liveP2p.isActive();
  const intervalMs = p2pUp
    ? (document.hidden ? P2P_HEARTBEAT_HIDDEN_MS : P2P_HEARTBEAT_VISIBLE_MS)
    : (document.hidden ? WS_HEARTBEAT_HIDDEN_MS : WS_HEARTBEAT_VISIBLE_MS);
  livePingTimer = setTimeout(async () => {
    livePingTimer = null;
    if (!state.authenticated || !isLiveTransportOpen()) return;
    if (liveP2p.isActive()) {
      await measurePreferredLinkPing(3000, { record: true });
    } else if (liveMode === "ws") {
      await measureWsPing(5000);
    } else {
      await measureHttpPing();
    }
    scheduleLiveHeartbeat();
  }, intervalMs);
}

function scheduleLiveReconnect() {
  clearTimeout(liveReconnectTimer);
  if (!state.authenticated) return;
  const stepIdx = Math.min(liveReconnectAttempts, RECONNECT_BACKOFF_STEPS_MS.length - 1);
  const delay = RECONNECT_BACKOFF_STEPS_MS[stepIdx];
  liveReconnectAttempts += 1;
  liveReconnectTimer = setTimeout(() => {
    liveReconnectTimer = null;
    if (!state.authenticated) return;
    startLiveTransport();
  }, delay);
}

function startLiveWatchdog() {
  clearInterval(liveWatchdogTimer);
  liveWatchdogTimer = setInterval(() => {
    if (!state.authenticated || document.hidden) return;
    const silentMs = Date.now() - liveLastMessageAt;
    if (liveP2p.isActive() && silentMs > 25_000) {
      void measurePreferredLinkPing(3500, { record: true });
    } else if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN && silentMs > 30_000) {
      void measureWsPing(3500);
    } else if (liveMode === "sse" && liveSse && liveSse.readyState === 1 && silentMs > 32_000) {
      void measureHttpPing().then((rtt) => {
        if (rtt === null && liveMode === "sse") {
          startSseFallback();
          void syncVisibleCockpitState({ reason: "sse_watchdog" });
        }
      });
    }
  }, 10_000);
}

function syncLiveSubscription({ forceCatchup = false } = {}) {
  if (!state.authenticated) return;
  const payload = buildCurrentSubscriptionPayload({ forceCatchup });
  const changed =
    forceCatchup ||
    payload.sessionId !== liveSubscribed.sessionId ||
    payload.terminalId !== liveSubscribed.terminalId ||
    payload.workspaceCwd !== liveSubscribed.workspaceCwd;
  if (!changed) return;

  if (liveP2p.isActive()) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    if (liveP2p.sendJson({ type: "subscribe", ...payload })) {
      return;
    }
  }

  if (liveMode === "ws" && liveWs && liveWs.readyState === WebSocket.OPEN) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    try {
      liveWs.send(JSON.stringify({ type: "subscribe", ...payload }));
    } catch {}
    return;
  }

  if (liveMode === "sse" && liveSse && liveSse.readyState === 1 && state.transportClientId) {
    liveSubscribed = {
      sessionId: payload.sessionId,
      terminalId: payload.terminalId,
      workspaceCwd: payload.workspaceCwd,
    };
    state.netStats.subscribeCount += 1;
    syncNetMetricsSnapshot();
    void fetch("/api/ui/stream/subscribe", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: state.transportClientId, ...payload }),
    })
      .then((res) => {
        if (res.status === 404 && liveMode === "sse") {
          startSseFallback();
        }
      })
      .catch(() => {});
    return;
  }

  if (!liveWs && !liveSse && !liveReconnectTimer) {
    startLiveTransport();
  }
}

async function handleLiveServerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  liveLastMessageAt = Date.now();

  if (
    msg.type === "webrtc_answer" ||
    msg.type === "webrtc_ice" ||
    msg.type === "webrtc_error" ||
    msg.type === "p2p_downgraded"
  ) {
    void liveP2p.handleSignalMessage(msg);
    return;
  }

  if (msg.type === "pong") {
    const entry = msg.ts !== undefined && msg.ts !== null ? pendingWsPings.get(msg.ts) : null;
    if (entry) {
      clearTimeout(entry.timer);
      pendingWsPings.delete(msg.ts);
      const rtt = Math.max(1, Math.round(nowPerfMs() - entry.t0));
      if (entry.record !== false) {
        recordNetworkRtt(rtt);
      }
      entry.resolve(rtt);
    }
    return;
  }

  if (msg.type === "subscribed") {
    liveSubscribed = {
      sessionId: String(msg.sessionId || ""),
      terminalId: String(msg.terminalId || ""),
      workspaceCwd: String(msg.workspaceCwd || ""),
    };
    syncNetMetricsSnapshot();
    return;
  }

  if (document.hidden && msg.type !== "auth_revoked") return;

  if (msg.uiVersion && CLIENT_UI_VERSION && msg.uiVersion !== CLIENT_UI_VERSION) {
    void checkUiVersionUpdate(msg.uiVersion);
  }
  if (msg.type === "connected") {
    if (msg.clientId) state.transportClientId = String(msg.clientId);
    if (msg.transport === "ws" || msg.transport === "sse") {
      liveMode = msg.transport;
      state.transportMode = msg.transport;
      state.netStats.transportMode = msg.transport;
    }
    if (msg.webrtc && typeof msg.webrtc === "object") {
      liveWebRtcEnabled = msg.webrtc.enabled !== false;
      liveWebRtcIceServers = Array.isArray(msg.webrtc.iceServers) ? msg.webrtc.iceServers : [];
    }
    liveSubscribed = {
      sessionId: String(msg.sessionId || ""),
      terminalId: String(msg.terminalId || ""),
      workspaceCwd: String(msg.workspaceCwd || ""),
    };
    liveReconnectAttempts = 0;
    clearNetworkGraceAlert({ patch: true });
    scheduleAdaptiveBackupPoll();
    syncLiveSubscription();
    if (msg.transport === "ws" && liveWebRtcEnabled) {
      liveP2p.resetRetries();
      scheduleWebRtcUpgrade(150);
    }
    if (
      state.selectedId &&
      (!state.activeDetail ||
        state.activeDetail.id !== state.selectedId ||
        state.activeDetail._coldDeepLinkPending)
    ) {
      void syncVisibleCockpitState({ reason: "sse_reconnect" });
    }
    return;
  }
  if (msg.type === "auth_revoked") {
    state.authenticated = false;
    stopLiveTransport();
    window.location.reload();
    return;
  }
  if (msg.type === "session_delta") {
    applySessionDelta(msg);
    return;
  }
  if (msg.type === "shell_output" || msg.type === "shell_exit" || msg.type === "shell_state") {
    if (msg.type === "shell_output" && Array.isArray(msg.chunks) && msg.shellId === state.activeShellId) {
      if (msg.shell) {
        const idx = state.shells.findIndex((s) => s.id === msg.shellId);
        if (idx >= 0) state.shells[idx] = msg.shell;
        else state.shells.push(msg.shell);
      }
      const prev = msg.truncated ? [] : state.shellChunksById.get(msg.shellId) || [];
      const prevSeq = Number(state.shellSeqById.get(msg.shellId) || 0);
      const fresh = msg.chunks.filter((c) => Number(c?.seq || 0) > prevSeq || msg.truncated);
      if (fresh.length > 0 || msg.truncated) {
        state.shellChunksById.set(msg.shellId, [...prev, ...fresh].slice(-800));
      }
      if (Number.isFinite(Number(msg.seq))) {
        state.shellSeqById.set(msg.shellId, Number(msg.seq));
      }
      if (state.rightPanelOpen && state.rightTab === "shell") {
        patchShellViewportOnly();
      }
      return;
    }
    if (state.rightPanelOpen && state.rightTab === "shell") {
      if (msg.type === "shell_state") {
        await loadShellList({ autoSelect: true });
        patchRightPane();
      } else if (msg.shellId && msg.shellId === state.activeShellId) {
        await fetchShellOutput(msg.shellId);
      }
    }
    return;
  }
  const reason = msg.type === "pulse" ? "pulse" : "event";
  await syncVisibleCockpitState({ reason });
}

function closeActiveSocketsOnly() {
  clearPendingWsPings();
  clearTimeout(liveWebRtcUpgradeTimer);
  liveWebRtcUpgradeTimer = null;
  liveP2p.destroy();
  clearTimeout(liveInitialPingTimer);
  liveInitialPingTimer = null;
  clearTimeout(livePingTimer);
  livePingTimer = null;
  if (liveWs) {
    const oldWs = liveWs;
    liveWs = null;
    try {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      oldWs.close(1000);
    } catch {}
  }
  if (liveSse) {
    const oldSse = liveSse;
    liveSse = null;
    try {
      oldSse.onopen = null;
      oldSse.onmessage = null;
      oldSse.onerror = null;
      oldSse.close();
    } catch {}
  }
}

function connectWebSocket() {
  closeActiveSocketsOnly();
  if (!state.authenticated || !wsSupported) {
    startSseFallback();
    return;
  }
  liveMode = "ws";
  state.transportMode = "ws";
  state.netStats.transportMode = "ws";
  state.transportState = liveHadConnectedOnce ? "reconnecting" : "connecting";
  liveLastMessageAt = Date.now();
  let openedThisAttempt = false;

  try {
    const sub = buildCurrentSubscriptionPayload();
    liveSubscribed = {
      sessionId: sub.sessionId,
      terminalId: sub.terminalId,
      workspaceCwd: sub.workspaceCwd,
    };
    const ws = new WebSocket(buildWsStreamUrl());
    liveWs = ws;

    ws.onopen = () => {
      if (liveWs !== ws) return;
      openedThisAttempt = true;
      wsEverOpened = true;
      wsConsecutiveOpenFailures = 0;
      liveLastMessageAt = Date.now();
      state.transportState = "open";
      state.transportMode = "ws";
      state.netStats.transportMode = "ws";
      state.netStats.wsOpenCount += 1;
      const wasReconnect = liveHadConnectedOnce;
      liveHadConnectedOnce = true;
      if (wasReconnect) state.netStats.reconnectCount += 1;
      liveReconnectAttempts = 0;
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
      clearNetworkGraceAlert({ patch: false });
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleInitialBaselinePing(450);
      scheduleLiveHeartbeat();
      syncLiveSubscription();
      if (wasReconnect && !document.hidden) {
        void syncVisibleCockpitState({ reason: "sse_reconnect" });
      }
    };

    ws.onmessage = (ev) => {
      if (liveWs !== ws) return;
      try {
        const msg = JSON.parse(ev.data || "{}");
        void handleLiveServerMessage(msg);
      } catch {}
    };

    const handleWsDown = () => {
      if (liveWs !== ws) return;
      liveWs = null;
      clearTimeout(liveWebRtcUpgradeTimer);
      liveWebRtcUpgradeTimer = null;
      liveP2p.downgrade("ws_down", { notifyServer: false, scheduleRetry: false });
      clearPendingWsPings();
      clearTimeout(livePingTimer);
      livePingTimer = null;

      if (!openedThisAttempt && !wsEverOpened) {
        wsSupported = false;
        startSseFallback();
        return;
      }

      if (!openedThisAttempt) {
        wsConsecutiveOpenFailures += 1;
        if (wsConsecutiveOpenFailures >= 3) {
          startSseFallback();
          return;
        }
      }

      state.transportState = "reconnecting";
      armNetworkGraceAlertTimer();
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleLiveReconnect();
    };

    ws.onerror = () => {
      // Wait for onclose when handshake closes; if still CONNECTING/CLOSED, handleWsDown handles fallback/retry.
    };
    ws.onclose = handleWsDown;
    startLiveWatchdog();
  } catch {
    if (!wsEverOpened) {
      wsSupported = false;
      startSseFallback();
      return;
    }
    armNetworkGraceAlertTimer();
    scheduleLiveReconnect();
  }
  scheduleAdaptiveBackupPoll();
}

function startSseFallback() {
  closeActiveSocketsOnly();
  if (!state.authenticated) return;
  try {
    liveMode = "sse";
    state.transportMode = "sse";
    state.netStats.transportMode = "sse";
    sseClientId = `sse_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    state.transportClientId = sseClientId;
    const sub = buildCurrentSubscriptionPayload();
    liveSubscribed = {
      sessionId: sub.sessionId,
      terminalId: sub.terminalId,
      workspaceCwd: sub.workspaceCwd,
    };
    liveLastMessageAt = Date.now();
    state.transportState = liveHadConnectedOnce ? "reconnecting" : "connecting";
    let sseOpenedThisAttempt = false;
    const src = new EventSource(buildSseStreamUrl(sseClientId), { withCredentials: true });
    liveSse = src;

    src.onopen = () => {
      if (liveSse !== src) return;
      sseOpenedThisAttempt = true;
      liveLastMessageAt = Date.now();
      state.transportState = "open";
      state.transportMode = "sse";
      state.netStats.transportMode = "sse";
      state.netStats.sseOpenCount += 1;
      const wasReconnect = liveHadConnectedOnce;
      liveHadConnectedOnce = true;
      if (wasReconnect) state.netStats.reconnectCount += 1;
      liveReconnectAttempts = 0;
      wsConsecutiveOpenFailures = 0;
      clearTimeout(liveReconnectTimer);
      liveReconnectTimer = null;
      clearNetworkGraceAlert({ patch: false });
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleInitialBaselinePing(450);
      scheduleLiveHeartbeat();
      if (wasReconnect && !document.hidden) {
        void syncVisibleCockpitState({ reason: "sse_reconnect" });
      }
    };

    src.onerror = () => {
      if (liveSse !== src) return;
      try {
        src.close();
      } catch {}
      liveSse = null;
      clearTimeout(livePingTimer);
      livePingTimer = null;
      if (!sseOpenedThisAttempt && wsEverOpened && wsSupported) {
        liveMode = "ws";
        state.transportMode = "ws";
        state.netStats.transportMode = "ws";
      }
      state.transportState = "reconnecting";
      armNetworkGraceAlertTimer();
      patchNetworkStatusPill();
      scheduleAdaptiveBackupPoll();
      scheduleLiveReconnect();
    };

    src.onmessage = (ev) => {
      if (liveSse !== src) return;
      try {
        const msg = JSON.parse(ev.data || "{}");
        void handleLiveServerMessage(msg);
      } catch {}
    };

    startLiveWatchdog();
  } catch {
    armNetworkGraceAlertTimer();
    scheduleLiveReconnect();
  }
  scheduleAdaptiveBackupPoll();
}

function startLiveTransport() {
  if (!state.authenticated) return;
  if (isLiveTransportOpen()) {
    syncLiveSubscription();
    return;
  }
  if (wsSupported && liveMode !== "sse") {
    connectWebSocket();
  } else {
    startSseFallback();
  }
}

function stopLiveTransport() {
  clearTimeout(backupPollTimer);
  backupPollTimer = null;
  clearTimeout(liveReconnectTimer);
  liveReconnectTimer = null;
  clearInterval(liveWatchdogTimer);
  liveWatchdogTimer = null;
  clearTimeout(livePingTimer);
  livePingTimer = null;
  clearTimeout(graceAlertTimer);
  graceAlertTimer = null;
  liveSubscribed = { sessionId: "", terminalId: "", workspaceCwd: "" };
  state.transportClientId = "";
  state.transportState = "idle";
  closeActiveSocketsOnly();
  syncNetMetricsSnapshot();
}

function matchSessionProjectFilter(s, pf) {
  if (pf === "__ungrouped__") return !s.projectKey;
  const pfNorm = String(pf || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sKey = String(s.projectKey || "").toLowerCase();
  const sPath = String(s.projectPath || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sCwd = String(s.cwd || "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const sProj = String(s.projectName || "").toLowerCase();
  return sKey === pfNorm || sPath === pfNorm || sCwd === pfNorm || sProj === pfNorm;
}

function getFilteredSessions({ includeHidden = false } = {}) {
  const qRaw = state.searchQuery.trim().toLowerCase();
  const qTokens = qRaw ? qRaw.split(/\s+/).filter(Boolean) : [];
  const engSet = isAllEnginesSelected() ? null : new Set(state.engineFilters);
  const projList = isAllProjectsSelected() ? null : state.projectFilters;

  return state.sessions.filter((s) => {
    if (!includeHidden && state.hiddenSessionIds.has(s.id)) return false;
    if (state.runningOnly && s.status !== "running") return false;
    if (engSet && !engSet.has(s.engine)) return false;
    if (projList && !projList.some((pf) => matchSessionProjectFilter(s, pf))) return false;
    if (qTokens.length === 0) return true;
    const hay = `${s.title || ""}\n${s.cwd || ""}\n${s.projectName || ""}\n${s.worktreeName || ""}\n${s.preview || ""}\n${s.engine || ""}`.toLowerCase();
    return qTokens.every((t) => hay.includes(t));
  });
}

function getEngineCounts() {
  if (state.stats?.engineCounts) {
    return state.stats.engineCounts;
  }
  const counts = { all: state.sessions.length };
  for (const s of state.sessions) {
    counts[s.engine] = (counts[s.engine] || 0) + 1;
  }
  return counts;
}

function getSessionCountLabel() {
  const visibleCount = getFilteredSessions().length;
  const hasLocalOnlyFilter = state.hiddenSessionIds.size > 0;
  const filteredTotal =
    !hasLocalOnlyFilter && state.stats?.filteredTotal !== undefined
      ? state.stats.filteredTotal
      : visibleCount;
  const totalCount = state.stats?.totalCount !== undefined ? state.stats.totalCount : state.sessions.length;
  return `${filteredTotal}/${totalCount}`;
}

function getCreateProjectOptions() {
  const opts = [];
  const seen = new Set();
  for (const p of state.projects || []) {
    if (!p?.path) continue;
    const norm = String(p.path).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    opts.push({
      path: p.path,
      name: p.name || shortPath(p.path),
      sub: shortPath(p.path),
      sessionCount: p.sessionCount || 0,
      branch: p.branch || "",
    });
  }
  for (const r of state.allowedRoots || []) {
    const clean = String(r || "").replace(/[\\/]+$/, "");
    if (!clean || /^[a-zA-Z]:$/.test(clean) || clean === "/") continue;
    const norm = clean.replaceAll("\\", "/").toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    opts.push({
      path: r,
      name: shortPath(r),
      sub: r,
      sessionCount: 0,
      branch: "",
    });
  }
  if (opts.length === 0 && state.allowedRoots?.[0]) {
    opts.push({ path: state.allowedRoots[0], name: state.allowedRoots[0], sub: "", sessionCount: 0, branch: "" });
  }
  return opts;
}

function getEngineFilterItems() {
  const counts = getEngineCounts();
  const preferredOrder = [
    "all",
    "antigravity",
    "codex",
    "claude",
    "dsh",
    "zcode",
    "opencode",
    "workbuddy",
    "gemini",
    "cursor",
    "kimi",
    "qwen-code",
    "accio",
    "factory-droid",
    "openclaw",
    "hermes",
    "moonclaw",
    "qoder",
    "copaw",
  ];
  const selectedSet = new Set(state.engineFilters);
  const dynamicExtra = Object.keys(counts).filter(
    (eng) => !preferredOrder.includes(eng) && ((counts[eng] || 0) > 0 || selectedSet.has(eng))
  );
  const candidates = [...preferredOrder, ...dynamicExtra];
  const shown = candidates.filter((eng) => eng === "all" || (counts[eng] || 0) > 0 || selectedSet.has(eng));
  const finalList = shown.length > 1 ? shown : ["all", "dsh", "codex", "claude", "antigravity"];
  return finalList.map((eng) => ({
    id: eng,
    label: engineLabel(eng),
    count: counts[eng] || 0,
  }));
}

function renderComboListMarkup(kind) {
  const q = state.comboQuery.trim().toLowerCase();
  if (kind === "engine") {
    const items = getEngineFilterItems().filter(
      (it) => !q || it.label.toLowerCase().includes(q) || it.id.toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const allSel = isAllEnginesSelected();
    const engSet = new Set(state.engineFilters);
    return items
      .map((it) => {
        const checked = it.id === "all" ? allSel : engSet.has(it.id);
        return `
          <button type="button" class="combo-item${checked ? " is-active" : ""}" data-action="filter-engine" data-engine="${esc(it.id)}">
            <div class="combo-item-top">
              <span class="combo-item-left">
                <span class="combo-check">${checked ? ICONS.check : ""}</span>
                <span class="combo-item-name">${esc(it.label)}</span>
              </span>
              <span class="combo-item-meta">${it.count}</span>
            </div>
          </button>
        `;
      })
      .join("");
  }

  if (kind === "project") {
    const totalAll = state.stats?.totalCount ?? state.sessions.length;
    const allItem = {
      path: "all",
      name: UI_COPY.session.allProjects || "All Projects",
      sessionCount: totalAll,
      sub: "",
    };
    const items = [
      allItem,
      ...(state.projects || []).map((p) => ({
        path: p.path,
        name: p.name || shortPath(p.path),
        sessionCount: p.sessionCount || 0,
        sub: shortPath(p.path),
      })),
    ].filter(
      (it) =>
        !q ||
        it.name.toLowerCase().includes(q) ||
        String(it.path || "").toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const allSel = isAllProjectsSelected();
    const projSet = new Set(state.projectFilters);
    return items
      .map((it) => {
        const checked = it.path === "all" ? allSel : projSet.has(it.path);
        return `
          <button type="button" class="combo-item${checked ? " is-active" : ""}" data-action="filter-project" data-project="${esc(it.path)}">
            <div class="combo-item-top">
              <span class="combo-item-left">
                <span class="combo-check">${checked ? ICONS.check : ""}</span>
                <span class="combo-item-name">${esc(it.name)}</span>
              </span>
              ${it.sessionCount > 0 ? `<span class="combo-item-meta">${it.sessionCount}</span>` : ""}
            </div>
            ${it.sub ? `<div class="combo-item-sub" title="${esc(it.path)}">${esc(it.sub)}</div>` : ""}
          </button>
        `;
      })
      .join("");
  }

  if (kind === "create-engine") {
    const launchable = (state.engines || []).filter((e) => e.available);
    const items = launchable.filter(
      (e) => !q || engineLabel(e.engine).toLowerCase().includes(q) || e.engine.toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    return items
      .map(
        (e) => `
          <button type="button" class="combo-item${state.createEngine === e.engine ? " is-active" : ""}" data-action="pick-create-engine" data-engine="${esc(e.engine)}">
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(engineLabel(e.engine))}</span>
              ${e.transport ? `<span class="combo-item-meta">${esc(e.transport)}</span>` : ""}
            </div>
          </button>
        `
      )
      .join("");
  }

  if (kind === "create-project") {
    const items = getCreateProjectOptions().filter(
      (it) =>
        !q ||
        it.name.toLowerCase().includes(q) ||
        String(it.path || "").toLowerCase().includes(q) ||
        String(it.branch || "").toLowerCase().includes(q)
    );
    if (items.length === 0) {
      return `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    return items
      .map(
        (it) => `
          <button type="button" class="combo-item${state.createCwd === it.path ? " is-active" : ""}" data-action="pick-create-cwd" data-path="${esc(it.path)}">
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.name)}</span>
              <span class="combo-item-meta">${it.branch ? esc(it.branch) : it.sessionCount > 0 ? String(it.sessionCount) : ""}</span>
            </div>
            ${it.sub ? `<div class="combo-item-sub" title="${esc(it.path)}">${esc(it.sub)}</div>` : ""}
          </button>
        `
      )
      .join("");
  }

  if (kind === "create-model" || kind === "composer-model") {
    const isCreate = kind === "create-model";
    const engine = isCreate ? state.createEngine : state.activeDetail?.engine || "";
    const curVal = isCreate ? state.createModel : getSavedModelPref(engine);
    const cat = resolveEngineCatalog(engine);
    const models = resolveModelOptionsForEngine(engine);
    const defaultRaw = isCreate
      ? cat?.defaultModel || ""
      : state.activeDetail?.usage?.model || cat?.defaultModel || "";
    const normalizedDefaultId = defaultRaw ? normalizeModelIdForCatalog(engine, defaultRaw) : "";
    const normalizedDefaultLow = normalizedDefaultId.toLowerCase();
    const defaultSub = defaultRaw ? modelDisplayLabel(engine, defaultRaw) : "";
    const baseDefaultLabel = UI_COPY.session.modelDefault || "Default";
    const defaultLabel =
      defaultSub && defaultSub !== baseDefaultLabel ? `${baseDefaultLabel} · ${defaultSub}` : baseDefaultLabel;
    const defaultTag = UI_COPY.session.quotaDefaultTag || "默认";
    const rawQuery = String(state.comboQuery || "").trim();
    const allItems = [
      {
        id: "",
        label: defaultLabel,
        sub: defaultRaw && defaultRaw !== defaultSub ? defaultRaw : "",
        badge: "",
        isDefaultMatch: false,
      },
      ...models.map((m) => {
        const pretty = modelDisplayLabel(engine, m.id);
        const normItemLow = normalizeModelIdForCatalog(engine, m.id).toLowerCase();
        const isEngineDefault = Boolean(
          defaultRaw &&
            (m.id === defaultRaw ||
              (normalizedDefaultId && (m.id === normalizedDefaultId || normItemLow === normalizedDefaultLow)))
        );
        return {
          id: m.id,
          label: pretty,
          sub: m.id !== pretty ? m.id : "",
          badge: isEngineDefault ? defaultTag : "",
          isDefaultMatch: isEngineDefault,
        };
      }),
    ].filter(
      (it) =>
        !q ||
        it.label.toLowerCase().includes(q) ||
        String(it.id || "").toLowerCase().includes(q) ||
        String(it.sub || "").toLowerCase().includes(q)
    );
    const hasExactMatch = Boolean(
      rawQuery &&
        (models.some((m) => String(m.id || "").toLowerCase() === rawQuery.toLowerCase()) ||
          String(defaultRaw || "").toLowerCase() === rawQuery.toLowerCase())
    );
    if (rawQuery && !/\s/.test(rawQuery) && !hasExactMatch) {
      allItems.push({
        id: rawQuery,
        label: String(UI_COPY.session.modelCustomUse || "Use custom model: {model}").replace("{model}", rawQuery),
        sub: rawQuery,
        badge: "",
        isDefaultMatch: false,
      });
    }
    const loadingRow =
      state.modelsLoading && models.length === 0
        ? `<div class="combo-empty">${esc(UI_COPY.session.modelLoading || "Loading models...")}</div>`
        : "";
    if (allItems.length === 0) {
      return loadingRow || `<div class="combo-empty">${esc(wbCopy().noFilterMatch || "No matches")}</div>`;
    }
    const actionName = isCreate ? "pick-create-model" : "pick-composer-model";
    return (
      allItems
        .map(
          (it) => `
          <button type="button" class="combo-item${curVal === it.id ? " is-active" : ""}${!curVal && it.isDefaultMatch ? " is-default-match" : ""}" data-action="${actionName}" data-model="${esc(it.id)}"${it.isDefaultMatch ? ' data-default-model="true"' : ""}>
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.label)}</span>
              ${
                it.badge || curVal === it.id
                  ? `<span class="combo-item-meta">${it.badge ? `<span class="combo-item-badge">${esc(it.badge)}</span>` : ""}${curVal === it.id ? ICONS.check : ""}</span>`
                  : ""
              }
            </div>
            ${it.sub ? `<div class="combo-item-sub">${esc(it.sub)}</div>` : ""}
          </button>
        `
        )
        .join("") + loadingRow
    );
  }

  if (kind === "create-effort") {
    const cs = resolveCreateModelState(state.createEngine);
    const curVal = cs.curEffort;
    const defaultTag = UI_COPY.session.quotaDefaultTag || "默认";
    const baseDefaultLabel = effortDisplayLabel("");
    const defaultEffLabel = cs.catalogDefaultEff
      ? `${baseDefaultLabel} · ${effortDisplayLabel(cs.catalogDefaultEff)}`
      : baseDefaultLabel;
    const items = [
      {
        id: "",
        label: defaultEffLabel,
        sub: cs.catalogDefaultEff || "",
        badge: "",
        isDefaultMatch: false,
      },
      ...cs.efforts.map((eff) => ({
        id: eff,
        label: effortDisplayLabel(eff),
        sub: eff,
        badge: cs.catalogDefaultEff && eff === cs.catalogDefaultEff ? defaultTag : "",
        isDefaultMatch: Boolean(cs.catalogDefaultEff && eff === cs.catalogDefaultEff),
      })),
    ];
    return items
      .map(
        (it) => `
          <button type="button" class="combo-item${curVal === it.id ? " is-active" : ""}${!curVal && it.isDefaultMatch ? " is-default-match" : ""}" data-action="pick-create-effort" data-effort="${esc(it.id)}"${it.isDefaultMatch ? ' data-default-effort="true"' : ""}>
            <div class="combo-item-top">
              <span class="combo-item-name">${esc(it.label)}</span>
              ${
                it.badge || curVal === it.id || (it.sub && it.sub !== it.label)
                  ? `<span class="combo-item-meta">${it.badge ? `<span class="combo-item-badge">${esc(it.badge)}</span>` : ""}${it.sub && it.sub !== it.label ? esc(it.sub) : ""}${curVal === it.id ? ICONS.check : ""}</span>`
                  : ""
              }
            </div>
          </button>
        `
      )
      .join("");
  }

  if (kind === "skills") {
    const sid = state.activeDetail?.id || "";
    const eng = state.activeDetail?.engine || "";
    const pickedSkills = new Set(state.selectedSkillsBySession.get(sid) || []);
    const pickedCaps = new Set(state.selectedCapabilitiesBySession.get(sid) || []);
    const pickedPresets = new Set(state.selectedPresetsBySession.get(sid) || []);
    const presets = getWorkflowPresets().filter(
      (p) => !q || p.label.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || p.slash.toLowerCase().includes(q)
    );
    const caps = getEngineQuickCapabilities(eng).filter(
      (c) => !q || c.label.toLowerCase().includes(q) || c.id.toLowerCase().includes(q)
    );
    const skills = (state.skills || []).filter(
      (s) =>
        !q ||
        String(s.name || "").toLowerCase().includes(q) ||
        String(s.description || "").toLowerCase().includes(q)
    );
    const w = wbCopy();
    const parts = [];
    if (presets.length > 0) {
      parts.push(`
        <div class="composer-popover-section">
          <div class="composer-section-head">
            <span class="composer-section-label">${esc(w.presetsTitle || "Workflow Presets")}</span>
          </div>
          <div class="composer-cap-grid">
            ${presets
              .map(
                (p) => `
                  <button
                    type="button"
                    class="composer-cap-btn${pickedPresets.has(p.id) ? " is-active" : ""}"
                    data-action="toggle-preset-item"
                    data-preset="${esc(p.id)}"
                  >
                    ${p.icon}
                    <span>${esc(p.label)}</span>
                  </button>
                `
              )
              .join("")}
          </div>
        </div>
      `);
    }
    if (caps.length > 0) {
      parts.push(`
        <div class="composer-popover-section">
          <div class="composer-section-head">
            <span class="composer-section-label">${esc(w.capabilitiesTitle || "Quick Capabilities")}</span>
            <span class="composer-section-badge">${esc(engineLabel(eng))}</span>
          </div>
          <div class="composer-cap-grid">
            ${caps
              .map(
                (c) => `
                  <button
                    type="button"
                    class="composer-cap-btn${pickedCaps.has(c.id) ? " is-active" : ""}"
                    data-action="toggle-capability-item"
                    data-cap="${esc(c.id)}"
                  >
                    ${c.icon}
                    <span>${esc(c.label)}</span>
                  </button>
                `
              )
              .join("")}
          </div>
        </div>
      `);
    }
    const skillOverflowHtml =
      skills.length > 80
        ? `<div class="combo-empty" style="padding:6px 10px;font-size:13px;">+${skills.length - 80} more (type to filter)</div>`
        : "";
    const skillRows =
      skills.length > 0
        ? skills
            .slice(0, 80)
            .map(
              (s) => `
                <button type="button" class="combo-item${pickedSkills.has(s.name) ? " is-active" : ""}" data-action="toggle-skill-item" data-skill="${esc(s.name)}">
                  <div class="combo-item-top">
                    <span class="combo-item-name">${s.pinned ? "★ " : ""}/${esc(s.name)}</span>
                    ${pickedSkills.has(s.name) ? `<span class="combo-item-meta">${ICONS.check}</span>` : ""}
                  </div>
                  ${s.description ? `<div class="combo-item-sub">${esc(s.description)}</div>` : ""}
                </button>
              `
            )
            .join("") + skillOverflowHtml
        : `<div class="combo-empty">${esc(w.skillEmpty || "No local skills")}</div>`;
    parts.push(`
      <div class="composer-popover-section">
        <div class="composer-section-head">
          <span class="composer-section-label">${esc(w.skillsSectionTitle || "Local Skills")}</span>
          ${skills.length > 0 ? `<span class="composer-section-badge">${skills.length}</span>` : ""}
        </div>
        <div class="composer-skills-items">${skillRows}</div>
      </div>
    `);
    return parts.join("");
  }

  if (kind === "mention") {
    const w = wbCopy();
    if (state.mentionLoading) {
      return renderRightListSkeletonMarkup(4);
    }
    if (state.mentionError) {
      return `<div class="combo-empty">${esc(state.mentionError)}</div>`;
    }
    const entries = (state.mentionEntries || []).filter(
      (ent) => !q || String(ent.name || "").toLowerCase().includes(q) || String(ent.relPath || "").toLowerCase().includes(q)
    );
    const upHtml = state.mentionSub
      ? `<button type="button" class="combo-item mention-item" data-action="mention-go-up">
          <div class="combo-item-top">
            <span class="combo-item-name">${ICONS.arrowUp} <span>..</span></span>
            <span class="combo-item-meta">${esc(state.mentionSub)}</span>
          </div>
        </button>`
      : "";
    if (entries.length === 0 && !upHtml) {
      return `<div class="combo-empty">${esc(w.mentionEmpty || "No workspace files found")}</div>`;
    }
    const rowsHtml = entries
      .slice(0, 120)
      .map(
        (ent) => `
          <button
            type="button"
            class="combo-item mention-item"
            data-action="${ent.kind === "dir" ? "mention-open-dir" : "pick-mention-file"}"
            data-rel="${esc(ent.relPath)}"
          >
            <div class="combo-item-top">
              <span class="combo-item-name" style="display:inline-flex;align-items:center;gap:6px;">
                <span style="color:${ent.kind === "dir" ? "var(--gold)" : "var(--muted)"};display:inline-flex;">${wkEntryIcon(ent)}</span>
                <span>${esc(ent.name)}</span>
              </span>
              <span class="combo-item-meta">${ent.kind === "dir" ? "/" : esc(formatBytes(ent.size))}</span>
            </div>
          </button>
        `
      )
      .join("");
    const mentionOverflowHtml =
      entries.length > 120
        ? `<div class="combo-empty" style="padding:6px 10px;font-size:13px;">+${entries.length - 120} more (type to filter)</div>`
        : "";
    return `${upHtml}${rowsHtml}${mentionOverflowHtml}`;
  }
  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function getEngineTriggerSummary() {
  const counts = getEngineCounts();
  if (isAllEnginesSelected()) {
    return {
      label: engineLabel("all"),
      count: String(counts.all || 0),
    };
  }
  if (state.engineFilters.length === 1) {
    const eng = state.engineFilters[0];
    return {
      label: engineLabel(eng),
      count: String(counts[eng] || 0),
    };
  }
  const sum = state.engineFilters.reduce((acc, e) => acc + (counts[e] || 0), 0);
  return {
    label: (UI_COPY.session.selectedCount || "{count} selected").replace("{count}", String(state.engineFilters.length)),
    count: String(sum || state.engineFilters.length),
  };
}

function getProjectTriggerSummary() {
  if (isAllProjectsSelected()) {
    return {
      label: UI_COPY.session.allProjects || "All Projects",
      count: String(state.stats?.totalCount ?? state.sessions.length),
    };
  }
  if (state.projectFilters.length === 1) {
    const pf = state.projectFilters[0];
    const obj = (state.projects || []).find((p) => p.path === pf);
    return {
      label: obj?.name || shortPath(pf),
      count: String(obj?.sessionCount || 0),
    };
  }
  return {
    label: (UI_COPY.session.selectedCount || "{count} selected").replace("{count}", String(state.projectFilters.length)),
    count: String(state.projectFilters.length),
  };
}

function renderFilterCombosMarkup() {
  const engTrig = getEngineTriggerSummary();
  const projTrig = getProjectTriggerSummary();
  const engFoot =
    state.engineFilters.length > 0
      ? `<div class="combo-foot"><span class="combo-foot-meta">${esc(engTrig.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="engine">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`
      : "";
  const projFoot =
    state.projectFilters.length > 0
      ? `<div class="combo-foot"><span class="combo-foot-meta">${esc(projTrig.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="project">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`
      : "";

  return `
    <div class="filter-combo-row">
      <div class="combo-wrap" data-combo-root="engine">
        <button
          type="button"
          class="combo-trigger${state.openCombo === "engine" ? " is-open" : ""}"
          data-action="toggle-combo"
          data-combo="engine"
          aria-label="${esc(wbCopy().engineFilterLabel || "Engine")}"
        >
          <span class="combo-trigger-text">
            <span>${esc(engTrig.label)}</span>
            <span class="combo-trigger-count">${esc(engTrig.count)}</span>
          </span>
          <span class="combo-caret">${ICONS.chevronDown}</span>
        </button>
        ${
          state.openCombo === "engine"
            ? `<div class="combo-popover" data-combo-popover="engine">
                <div class="combo-search-wrap">
                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().engineSearchPlaceholder || "Search engine...")}" autocomplete="off" />
                </div>
                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("engine")}</div>
                ${engFoot}
              </div>`
            : ""
        }
      </div>

      <div class="combo-wrap" data-combo-root="project">
        <button
          type="button"
          class="combo-trigger${state.openCombo === "project" ? " is-open" : ""}"
          data-action="toggle-combo"
          data-combo="project"
          aria-label="${esc(UI_COPY.session.projectFilterLabel || "Project")}"
        >
          <span class="combo-trigger-text">
            <span>${esc(projTrig.label)}</span>
            ${Number(projTrig.count) > 0 ? `<span class="combo-trigger-count">${esc(projTrig.count)}</span>` : ""}
          </span>
          <span class="combo-caret">${ICONS.chevronDown}</span>
        </button>
        ${
          state.openCombo === "project"
            ? `<div class="combo-popover combo-popover-right" data-combo-popover="project">
                <div class="combo-search-wrap">
                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().projectSearchPlaceholder || "Search project...")}" autocomplete="off" />
                </div>
                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("project")}</div>
                ${projFoot}
              </div>`
            : ""
        }
      </div>

      ${
        state.capabilities?.agents
          ? `<button type="button" class="btn btn-ghost btn-icon project-add-btn" data-action="open-project-modal" title="${esc(
              UI_COPY.projectModal?.title || "Create Project"
            )}" aria-label="${esc(UI_COPY.projectModal?.button || "New Project")}">${ICONS.plus}</button>`
          : ""
      }
    </div>
  `;
}

function renderSessionItemMarkup(s, { inProjectGroup = false } = {}) {
  const selected = s.id === state.selectedId;
  const checked = state.batchMode && state.selectedBatchIds.has(s.id);
  const stClass = `status-${esc(s.status || "ready")}`;
  const queueBadge = s.queuedCount > 0 ? ` · ${UI_COPY.session.queuedBadge} ${s.queuedCount}` : "";
  const hostBadge = s.hostLabel ? `<span class="worktree-pill" title="${esc(s.hostLabel)}">${esc(s.hostLabel)}</span>` : "";
  const wtBadge = s.worktreeName ? `<span class="worktree-pill" title="${esc(s.cwd || "")}">${esc(s.worktreeName)}</span>` : "";
  const metaLeft = inProjectGroup
    ? s.worktreeName
      ? shortPath(s.cwd)
      : ""
    : s.projectName
    ? s.projectName
    : shortPath(s.cwd);
  const previewText = localizeRuntimeStatusText(s.preview, {
    copy: UI_COPY,
    engine: s.engine,
    engineLabel: engineLabel(s.engine),
  });
  const fullTitle = s.title || UI_COPY.session.untitled;
  const isEditing = state.editingSessionId === s.id && state.editingSessionScope === "sidebar";
  return `
    <div role="button" tabindex="0" class="session-item${selected ? " is-selected" : ""}${checked ? " is-batch-checked" : ""}${inProjectGroup ? " is-in-group" : ""}${isEditing ? " is-editing" : ""}" data-action="select-session" data-id="${esc(s.id)}">
      <div class="session-item-top">
        <span class="session-engine-wrap">
          ${state.batchMode ? `<span class="session-batch-box">${checked ? ICONS.check : ""}</span>` : ""}
          <span class="session-engine">${esc(engineLabel(s.engine))}</span>
          ${hostBadge}
          ${wtBadge}
        </span>
        <span class="session-item-top-right">
          ${
            !state.batchMode && !isEditing
              ? `<button type="button" class="session-inline-action-btn" data-action="start-rename-session" data-scope="sidebar" data-id="${esc(s.id)}" title="${esc(UI_COPY.session.rename)}" aria-label="${esc(UI_COPY.session.rename)}">${ICONS.fileEdit}</button>`
              : ""
          }
          <span class="status-pill ${stClass}">
            <span class="status-dot"></span>
            <span>${esc(statusLabel(s.status))}${esc(queueBadge)}</span>
          </span>
        </span>
      </div>
      ${
        isEditing
          ? `
            <div class="session-rename-box" data-action="noop-rename-box">
              <input type="text" class="session-rename-input" id="session-rename-input" value="${esc(state.editingSessionDraft)}" placeholder="${esc(UI_COPY.session.renamePlaceholder)}" maxlength="200" ${state.renamingSession ? "disabled" : ""} />
              <button type="button" class="session-rename-ok" data-action="commit-rename-session" title="${esc(UI_COPY.session.renameSave)}" aria-label="${esc(UI_COPY.session.renameSave)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.check}</button>
              <button type="button" class="session-rename-cancel" data-action="cancel-rename-session" title="${esc(UI_COPY.session.renameCancel)}" aria-label="${esc(UI_COPY.session.renameCancel)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.close}</button>
            </div>
          `
          : `<div class="session-title" data-full-title="${esc(fullTitle)}" data-original-title="${esc(s.originalTitle || "")}">${esc(fullTitle)}</div>`
      }
      ${previewText ? `<div class="session-preview">${esc(previewText)}</div>` : ""}
      <div class="session-meta-row">
        <span class="session-meta-left">
          ${metaLeft ? `<span class="session-cwd">${esc(metaLeft)}</span>` : ""}
          ${renderSessionCollabBadge(s, { UI_COPY })}
        </span>
        <span class="session-time">${esc(formatRelativeTime(s.updatedAt))}</span>
      </div>
    </div>
  `;
}

function renderSessionListSkeletonMarkup(count = 6) {
  return `
    <div class="skel-session-list">
      ${Array.from({ length: count })
        .map(
          () => `
            <div class="skel-session-card">
              <div style="display:flex;justify-content:space-between;gap:8px;">
                <span class="lmcp-skel" style="width:74px;height:14px;"></span>
                <span class="lmcp-skel" style="width:52px;height:14px;"></span>
              </div>
              <span class="lmcp-skel" style="width:82%;height:16px;"></span>
              <span class="lmcp-skel" style="width:64%;height:13px;"></span>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderSessionListMarkup() {
  if (state.listLoading && state.sessions.length === 0) {
    return renderSessionListSkeletonMarkup(6);
  }
  const totalCount = state.stats?.totalCount ?? state.sessions.length;
  if (totalCount === 0 && state.sessions.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">${esc(UI_COPY.session.emptyTitle)}</div>
      </div>
    `;
  }

  const useProjectSections =
    state.sessionView === "projects" &&
    isAllProjectsSelected() &&
    !state.searchQuery.trim() &&
    Array.isArray(state.stats?.projectGroups) &&
    state.stats.projectGroups.length > 0;

  if (useProjectSections) {
    const filtered = getFilteredSessions();
    const byGroup = new Map();
    for (const s of filtered) {
      const k = s.projectKey || "__ungrouped__";
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(s);
    }

    const hasSubFilter = !isAllEnginesSelected() || state.runningOnly || state.hiddenSessionIds.size > 0;
    const filteredGroups = state.stats.projectGroups.filter((g) => {
      if (g.totalCount <= 0) return false;
      if (hasSubFilter) return (byGroup.get(g.key) || []).length > 0;
      return true;
    });
    if (filteredGroups.length === 0) {
      return `
        <div class="empty-state">
          <div class="empty-title">${esc(UI_COPY.session.noMatchTitle)}</div>
        </div>
      `;
    }
    const allGroups = anchorOrderedProjectGroups(filteredGroups);
    const groupLimit = Math.max(20, Number(state.visibleProjectGroupLimit || 20));
    const groups = allGroups.slice(0, groupLimit);
    const sentinelNeeded = allGroups.length > groups.length;

    const groupHtml = groups
      .map((g) => {
        const items = byGroup.get(g.key) || [];
        const defaultCap = g.isUngrouped ? 20 : 12;
        const projCap = Math.max(defaultCap, Number(state.projectItemWindow?.get(g.key) || defaultCap));
        const visibleItems = items.slice(0, projCap);
        const defaultOpen = visibleItems.length > 0 || g.runningCount > 0;
        const isOpen = state.expandedProjects.has(g.key) ? Boolean(state.expandedProjects.get(g.key)) : defaultOpen;
        const label = g.isUngrouped ? wbCopy().ungroupedProject || "Other Sessions" : g.name || shortPath(g.path);
        const remaining = hasSubFilter
          ? Math.max(0, items.length - visibleItems.length)
          : Math.max(0, Math.max(g.totalCount || 0, items.length) - visibleItems.length);
        const isLoading = state.loadingProjectKey === g.key;
        const remTpl = (wbCopy().remainingCount || "{n} more").replace("{n}", String(remaining));

        return `
          <section class="project-section${isOpen ? " is-open" : ""}">
            <div class="project-section-head">
              <button
                type="button"
                class="project-section-toggle"
                data-action="toggle-project-section"
                data-project-key="${esc(g.key)}"
                title="${esc(g.path || label)}"
              >
                <span class="project-section-chevron">${ICONS.chevronRight}</span>
                <span class="project-section-name">${esc(label)}</span>
                ${g.runningCount > 0 ? `<span class="project-running-dot" title="${esc(UI_COPY.status.running)}"></span>` : ""}
                <span class="project-section-count">${hasSubFilter ? items.length : g.totalCount}</span>
              </button>
              ${
                !g.isUngrouped && state.capabilities?.agents && g.path
                  ? `<button
                      type="button"
                      class="project-section-add"
                      data-action="open-create"
                      data-project-path="${esc(g.path)}"
                      title="${esc(wbCopy().newInProject || "New session in project")}"
                      aria-label="${esc(wbCopy().newInProject || "New session in project")}"
                    >${ICONS.plus}</button>`
                  : ""
              }
            </div>
            ${
              isOpen
                ? `<div class="project-section-body">
                    ${visibleItems.map((s) => renderSessionItemMarkup(s, { inProjectGroup: !g.isUngrouped })).join("")}
                    ${
                      remaining > 0 || isLoading
                        ? `<button
                            type="button"
                            class="session-more-btn"
                            data-action="load-more-project"
                            data-project-key="${esc(g.key)}"
                            ${isLoading ? "disabled" : ""}
                          >${esc(isLoading ? wbCopy().loadingMore || "Loading..." : `${wbCopy().loadMore || "Show more"} · ${remTpl}`)}</button>`
                        : ""
                    }
                  </div>`
                : ""
            }
          </section>
        `;
      })
      .join("");
    return sentinelNeeded
      ? `${groupHtml}<div id="session-list-sentinel" class="session-list-sentinel" aria-hidden="true"></div>`
      : groupHtml;
  }

  const filtered = getFilteredSessions();
  if (filtered.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">${esc(UI_COPY.session.noMatchTitle)}</div>
      </div>
    `;
  }

  const recentLimit = Math.max(40, Number(state.visibleRecentLimit || 40));
  const visibleSlice = filtered.slice(0, recentLimit);
  const windowTruncated = filtered.length > visibleSlice.length;
  const filteredTotal = state.stats?.filteredTotal ?? filtered.length;
  const remaining = Math.max(0, filteredTotal - visibleSlice.length);
  const remTpl = (wbCopy().remainingCount || "{n} more").replace("{n}", String(remaining));
  const moreBtn =
    !windowTruncated && (state.hasMore || state.loadingMore)
      ? `<button type="button" class="session-more-btn" data-action="load-more-recent" ${state.loadingMore ? "disabled" : ""}>${esc(
          state.loadingMore
            ? wbCopy().loadingMore || "Loading..."
            : remaining > 0
            ? `${wbCopy().loadMore || "Show more"} · ${remTpl}`
            : wbCopy().loadMore || "Show more"
        )}</button>`
      : "";
  const sentinel =
    windowTruncated || state.hasMore
      ? `<div id="session-list-sentinel" class="session-list-sentinel" aria-hidden="true"></div>`
      : "";

  return visibleSlice.map((s) => renderSessionItemMarkup(s, { inProjectGroup: false })).join("") + sentinel + moreBtn;
}

function renderProcessGroupMarkup(detailId, group, idx) {
  return renderProcessGroupTurnMarkup(detailId, group, idx, {
    UI_COPY,
    ICONS,
    toolVariantIcon,
    toolVerbLabel,
    formatDurationMs,
    engineLabel,
    userToggledGroups: state.userToggledGroups,
    expandedStepDetails: state.expandedStepDetails,
    stepDetailCache: state.stepDetailCache,
    expandedCodeBlocks: state.expandedCodeBlocks,
    renderAnsiHtml,
  });
}

function renderSingleTimelineItemMarkup(detailId, item, idx = 0) {
  if (!item) return "";
  if (item.kind === "process_group" || item.kind === "tool_group") {
    return renderProcessGroupMarkup(detailId, item, idx);
  }
  if (item.kind === "user") {
    const rel = formatRelativeTime(item.time);
    const inboundHtml = renderInboundCollabMarkup(item.inboundCollab, { UI_COPY, ICONS, engineLabel });
    const sendStatusHtml = item._optimistic
      ? `<span class="turn-optimistic-badge">${esc(wbCopy().sendingStatus || "Sending…")}</span>`
      : "";
    return `
      <article class="turn-user${item.inboundCollab ? " has-inbound-collab" : ""}${item._optimistic ? " is-optimistic" : ""}" data-turn-seq="${esc(item.seq ?? "")}">
        ${inboundHtml}
        <div class="turn-user-bubble">${esc(item.text)}</div>
        <div class="turn-foot">
          ${sendStatusHtml}
          ${rel ? `<span>${esc(rel)}</span>` : ""}
          <button type="button" class="msg-action-btn" data-action="copy-raw" data-copy="${esc(item.text)}">
            ${ICONS.copy}
            <span>${esc(UI_COPY.session.copyText)}</span>
          </button>
        </div>
      </article>
    `;
  }
  const rel = formatRelativeTime(item.time);
  const mdHtml = renderTurnMarkdownCached(detailId, item);
  const mdSig = hashTextFnv1a(mdHtml);
  const itemsLen = state.activeDetail?.id === detailId ? (state.activeDetail.timeline || []).length : 0;
  const isStreamingTail = Boolean(
    state.activeDetail?.id === detailId &&
      state.activeDetail.status === "running" &&
      !item.isStageReply &&
      itemsLen > 0 &&
      idx === itemsLen - 1
  );
  return `
    <article class="turn-assistant${item.isStageReply ? " is-stage" : ""}${isStreamingTail ? " is-streaming" : ""}" data-turn-seq="${esc(item.seq ?? "")}" data-md-sig="${esc(mdSig)}">
      ${mdHtml}
      ${
        !item.isStageReply
          ? `<div class="turn-foot">
              ${rel ? `<span>${esc(rel)}</span>` : ""}
              <button type="button" class="msg-action-btn" data-action="copy-raw" data-copy="${esc(item.text)}">
                ${ICONS.copy}
                <span>${esc(UI_COPY.session.copyText)}</span>
              </button>
            </div>`
          : ""
      }
    </article>
  `;
}

function renderTimelineSkeletonMarkup() {
  return `
    <div class="skel-timeline">
      <div class="skel-turn is-user">
        <span class="lmcp-skel" style="width:46%;height:42px;"></span>
      </div>
      <div class="skel-turn">
        <span class="lmcp-skel" style="width:32%;height:26px;"></span>
        <span class="lmcp-skel" style="width:88%;height:16px;"></span>
        <span class="lmcp-skel" style="width:72%;height:16px;"></span>
      </div>
      <div class="skel-turn is-user">
        <span class="lmcp-skel" style="width:38%;height:38px;"></span>
      </div>
      <div class="skel-turn">
        <span class="lmcp-skel" style="width:80%;height:16px;"></span>
        <span class="lmcp-skel" style="width:65%;height:16px;"></span>
      </div>
    </div>
  `;
}

function renderTimelineHistoryBarContent(detail) {
  if (!detail) return "";
  const hasOlder = Boolean(detail.hasOlder && Number(detail.oldestSeq || 1) > 1);
  const isLoading = state.loadingOlderFor === detail.id;
  const isErr = state.olderErrorFor === detail.id;
  if (hasOlder) {
    const rem = Number(detail.olderCount || 0);
    const nextBatch = rem > 0 ? Math.min(DEFAULT_DETAIL_LIMIT, rem) : DEFAULT_DETAIL_LIMIT;
    let label = "";
    if (isLoading) {
      label = UI_COPY.session.loadingOlderTurns || "Loading older history...";
    } else if (isErr) {
      label = UI_COPY.session.retryOlderTurns || "Failed to load older history · Retry";
    } else if (detail.partialTail || rem <= 0) {
      label = UI_COPY.session.loadEarlierHistory || "Load earlier history";
    } else {
      const base = (UI_COPY.session.loadOlderTurns || "Load {count} older turns").replace("{count}", String(nextBatch));
      label = rem > nextBatch ? `${base} (${rem})` : base;
    }
    return `
      <button type="button" class="timeline-history-btn${isErr ? " is-error" : ""}" data-action="load-older-turns" ${isLoading ? "disabled" : ""}>
        <span class="${isLoading ? "spin-glyph" : ""}" style="display:inline-flex;">${isLoading ? ICONS.loader : ICONS.arrowUp}</span>
        <span>${esc(label)}</span>
      </button>
    `;
  }
  const totalTurns = Number(detail.totalTurns || (detail.timeline || []).length || 0);
  if (state.pagedSessions.has(detail.id) || totalTurns > DEFAULT_DETAIL_LIMIT) {
    const label = (UI_COPY.session.reachedHistoryStart || "Beginning of session · {total} turns").replace(
      "{total}",
      String(totalTurns)
    );
    return `<span class="timeline-history-end">${esc(label)}</span>`;
  }
  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function patchTimelineHistoryBar() {
  const bar = document.getElementById("timeline-history-bar");
  if (!bar || !state.activeDetail) return;
  const html = renderTimelineHistoryBarContent(state.activeDetail);
  bar.innerHTML = html;
  bar.hidden = !html;
}

function computeTurnsSignature(detail) {
  if (!detail) return "";
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  const tailSlice = items.slice(-8);
  const tailParts = tailSlice.map((it) => {
    if (!it) return "";
    const stepsSig = Array.isArray(it.steps)
      ? it.steps
          .map(
            (st) =>
              `${st.stepId || ""}:${st.stepKind || ""}:${st.variant || ""}:${st.name || ""}:${st.status || ""}:${st.hasDetail ? 1 : 0}:${hashTextFnv1a(st.text || st.preview || st.summary || "")}:${hashTextFnv1a(st.outputPreview || "")}`
          )
          .join(",")
      : "";
    return `${it.seq ?? ""}:${it.kind || ""}:${it._optimistic ? 1 : 0}:${it.active ? 1 : 0}:${it.settled ? 1 : 0}:${it.hasFinalOutput ? 1 : 0}:${hashTextFnv1a(it.text || "")}:${hashTextFnv1a(it.latestSummary?.text || "")}:${it.count || 0}:${stepsSig}`;
  });
  return `${detail.id}|${detail.oldestSeq || 0}-${detail.newestSeq || 0}|${items.length}|${detail.hasOlder ? 1 : 0}|${hashTextFnv1a(tailParts.join("|"))}`;
}

function computeTimelineSignature(detail) {
  if (!detail) return "";
  const pq = detail.pendingQuestion;
  const askSig =
    detail.status === "waiting" && pq
      ? `${pq.stepId || ""}:${(pq.questions || []).length}:${(pq.questions?.[0]?.question || "").slice(0, 32)}`
      : "";
  return `${computeTurnsSignature(detail)}|${detail.version || ""}|${detail.status || ""}|${detail.canStop ? 1 : 0}|${askSig}`;
}

function buildAskCardMarkupForDetail(detail) {
  if (!detail || detail.status !== "waiting" || !detail.pendingQuestion?.questions?.length) return "";
  const agentsAllowed = Boolean(state.capabilities?.agents);
  return renderPendingAskCardMarkup(detail, {
    UI_COPY,
    ICONS,
    selectedAskOptions: state.selectedAskOptionsBySession.get(detail.id) || null,
    canReply: Boolean(detail.canReply && agentsAllowed),
    canStop: Boolean(detail.canStop && agentsAllowed),
    sending: state.sending,
    stopping: state.stopping,
  });
}

function renderTimelineMarkup(detail) {
  const items = Array.isArray(detail.timeline) ? detail.timeline : [];
  const askCardHtml = buildAskCardMarkupForDetail(detail);
  if (state.showDetailSkeleton === detail.id && items.length === 0) {
    return renderTimelineSkeletonMarkup();
  }
  if (items.length === 0) {
    if (state.loadingDetailFor === detail.id) {
      return "";
    }
    if (askCardHtml || detail.status === "running") {
      const runningBarHtml = renderTimelineRunningBarMarkup(detail, { UI_COPY });
      return `<div class="timeline-inner" data-session-id="${esc(detail.id)}" data-oldest-seq="${esc(detail.oldestSeq ?? 1)}">${askCardHtml}${runningBarHtml}</div>`;
    }
    const emptyHint = resolveTimelineEmptyHint(detail, {
      copy: UI_COPY,
      engineLabel: engineLabel(detail.engine),
      statusLabel,
    });
    return `
      <div class="empty-state">
        <div class="empty-hint">${esc(emptyHint)}</div>
      </div>
    `;
  }

  const barInner = renderTimelineHistoryBarContent(detail);
  const barHtml = `<div class="timeline-history-bar" id="timeline-history-bar"${barInner ? "" : " hidden"}>${barInner}</div>`;
  const rowsHtml = items.map((item, idx) => renderSingleTimelineItemMarkup(detail.id, item, idx)).join("");
  const runningBarHtml = renderTimelineRunningBarMarkup(detail, { UI_COPY });

  return `<div class="timeline-inner" data-session-id="${esc(detail.id)}" data-oldest-seq="${esc(detail.oldestSeq ?? 1)}">${barHtml}${rowsHtml}${askCardHtml}${runningBarHtml}</div>`;
}

function renderPermissionBannerMarkup(detail) {
  const perm = detail?.pendingPermission;
  if (!perm || !state.capabilities?.agents) return "";
  const opts = Array.isArray(perm.options) ? perm.options : [];
  const locText =
    perm.command ||
    (Array.isArray(perm.locations) && perm.locations.length > 0 ? perm.locations.join(", ") : "");
  const btnHtml = opts
    .map((opt) => {
      const kind = String(opt.kind || "");
      const isAllow = kind.startsWith("allow");
      const isReject = kind.startsWith("reject");
      const cls = isAllow ? "btn btn-gold" : isReject ? "btn btn-danger" : "btn btn-ghost";
      return `<button type="button" class="${cls}" data-action="acp-permission" data-session-id="${esc(detail.id)}" data-task-id="${esc(detail.activeTaskId || "")}" data-request-id="${esc(perm.requestId || "")}" data-option-id="${esc(opt.optionId)}">${esc(opt.name || opt.optionId)}</button>`;
    })
    .join("");
  const cancelBtn = `<button type="button" class="btn btn-ghost" data-action="acp-permission" data-session-id="${esc(detail.id)}" data-task-id="${esc(detail.activeTaskId || "")}" data-request-id="${esc(perm.requestId || "")}" data-cancelled="1">${esc(UI_COPY.session.permissionCancel || "Cancel")}</button>`;

  return `
    <div class="permission-banner">
      <div class="permission-head">
        <span class="permission-tag">${esc(UI_COPY.session.permissionTitle || "Permission Request")}</span>
        ${perm.kind ? `<span class="permission-kind">${esc(perm.kind)}</span>` : ""}
      </div>
      <div class="permission-title">${esc(perm.title || "")}</div>
      ${locText ? `<pre class="permission-meta">${esc(locText)}</pre>` : ""}
      <div class="permission-actions">${btnHtml}${cancelBtn}</div>
    </div>
  `;
}

function findSurfacedQuotaProvider(item) {
  if (item?.activeProvider && typeof item.activeProvider === "object") {
    return item.activeProvider;
  }
  const allProviders = Array.isArray(item?.providers) ? item.providers : [];
  const defaultBucket = allProviders.find(
    (p) => p?.isDefault && p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (defaultBucket) return defaultBucket;
  const defaultLive = allProviders.find((p) => p?.isDefault && p?.quotaStatus === "ok" && p?.quotaText);
  if (defaultLive) return defaultLive;
  const bucketLive = allProviders.filter(
    (p) => p?.quotaStatus === "ok" && Array.isArray(p?.buckets) && p.buckets.length > 0
  );
  if (bucketLive.length === 1) return bucketLive[0];
  if (allProviders.length === 1 && allProviders[0]?.quotaStatus === "ok" && allProviders[0]?.quotaText) {
    return allProviders[0];
  }
  return null;
}

function resolveEngineQuotaSummary(engine, detail) {
  const wb = wbCopy();
  const s = UI_COPY.session || {};
  const eng = String(engine || "").toLowerCase();
  const item = (state.quotaData?.engines || []).find((e) => String(e?.engine || "").toLowerCase() === eng) || null;
  const items = [];
  let primaryPct = null;
  let statusText = "";

  if (item) {
    if (Array.isArray(item.groups) && item.groups.length > 0) {
      for (const grp of item.groups) {
        const grpTitle = String(grp.name || grp.label || grp.id || "").trim();
        for (const b of Array.isArray(grp.buckets) ? grp.buckets : []) {
          const frac = resolveQuotaBucketFraction(b);
          const pct = frac !== null ? Math.round(frac * 100) : null;
          if (pct !== null && (primaryPct === null || pct < primaryPct)) primaryPct = pct;
          items.push({
            label: localizeQuotaBucketLabel(b, UI_COPY, { includeGroup: true, groupName: grpTitle }),
            pct,
            resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
          });
        }
      }
    } else if (Array.isArray(item.buckets) && item.buckets.length > 0) {
      for (const b of item.buckets) {
        const frac = resolveQuotaBucketFraction(b);
        const pct = frac !== null ? Math.round(frac * 100) : null;
        if (primaryPct === null && pct !== null) primaryPct = pct;
        items.push({
          label: localizeQuotaBucketLabel(b, UI_COPY),
          pct,
          resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
        });
      }
    } else if (Array.isArray(item.tiers) && item.tiers.length > 0) {
      for (const t of item.tiers) {
        const frac = resolveQuotaBucketFraction(t);
        const pct = frac !== null ? Math.round(frac * 100) : null;
        if (pct !== null && (primaryPct === null || pct < primaryPct)) primaryPct = pct;
        items.push({
          label: localizeQuotaBucketLabel(t, UI_COPY),
          pct,
          resetText: formatQuotaResetDisplay(t.resetAt || t.resetTime),
        });
      }
    } else {
      const surfaced = findSurfacedQuotaProvider(item);
      if (surfaced && Array.isArray(surfaced.buckets) && surfaced.buckets.length > 0) {
        for (const b of surfaced.buckets) {
          const frac = resolveQuotaBucketFraction(b);
          const pct = frac !== null ? Math.round(frac * 100) : null;
          if (primaryPct === null && pct !== null) primaryPct = pct;
          items.push({
            label: `${surfaced.name || surfaced.id} · ${localizeQuotaBucketLabel(b, UI_COPY)}`,
            pct,
            resetText: formatQuotaResetDisplay(b.resetAt || b.resetTime || b.reset_time),
          });
        }
      } else if (surfaced?.quotaText) {
        statusText = surfaced.name ? `${surfaced.name} · ${surfaced.quotaText}` : surfaced.quotaText;
      } else if (item.credits?.balance !== undefined && item.credits?.balance !== null && String(item.credits.balance).trim()) {
        statusText = `${s.quotaBalance || "Balance"}: ${item.credits.balance}`;
      }
    }

    if (!statusText && items.length === 0) {
      const qStat = item.quotaStatus || item.status || "";
      if (qStat === "logged_in_unexposed") {
        statusText = s.quotaLoggedInUnexposed || "Signed in · No quota API";
      } else if (qStat === "third_party_only") {
        statusText = (s.quotaThirdPartyBadge || "3rd-Party ({count})").replace(
          "{count}",
          String((item.providers || []).length)
        );
      } else if (qStat === "unauthenticated") {
        statusText = s.quotaUnauthenticated || "Not signed in";
      } else if (qStat === "not_exposed") {
        statusText = s.quotaNotExposed || "Not exposed";
      } else if (state.quotaLoading) {
        statusText = wb.ringQuotaLoading || s.quotaRefreshing || "Loading...";
      } else {
        statusText = wb.ringQuotaNoDataHint || s.quotaUnavailable || "No quota data yet — click All Quotas to refresh";
      }
    }
  }

  if (primaryPct === null && detail?.usage?.quotaPct !== undefined && detail?.usage?.quotaPct !== null) {
    const rawPct = Number(detail.usage.quotaPct);
    if (Number.isFinite(rawPct)) {
      primaryPct = Math.max(0, Math.min(100, Math.round(rawPct)));
    }
  }
  if (!statusText && items.length === 0 && detail?.usage?.quotaLabel) {
    statusText = detail.usage.quotaLabel;
  }

  const fallbackText = state.quotaLoading
    ? wb.ringQuotaLoading || s.quotaRefreshing || "Loading..."
    : wb.ringQuotaNoDataHint || s.quotaUnavailable || "No quota data yet — click All Quotas to refresh";

  return {
    pct: primaryPct,
    statusText: statusText || fallbackText,
    items: items.slice(0, 4),
  };
}

function resolveComposerTelemetryState(detail) {
  const u = detail?.usage || {};
  const ctxTokens = Number(u.contextTokens || 0);
  const ctxWindow = Number(u.contextWindow || 0);
  const ctxPct =
    ctxWindow > 0 && ctxTokens >= 0
      ? Math.min(100, Math.max(0, Math.round((ctxTokens / ctxWindow) * 100)))
      : null;
  const quota = resolveEngineQuotaSummary(detail?.engine, detail);
  const primaryPct = ctxPct !== null ? ctxPct : quota.pct;
  let tone = "is-empty";
  if (primaryPct !== null) {
    if ((ctxPct !== null && ctxPct >= 85) || (quota.pct !== null && quota.pct <= 15)) {
      tone = "is-crit";
    } else if ((ctxPct !== null && ctxPct >= 65) || (quota.pct !== null && quota.pct <= 35)) {
      tone = "is-warn";
    } else {
      tone = "is-active";
    }
  }
  return { ctxTokens, ctxWindow, ctxPct, quota, primaryPct, tone };
}

function renderMiniStatusRingSvg(detail) {
  const { ctxPct, quota, primaryPct, tone } = resolveComposerTelemetryState(detail);
  const outerR = 7.2;
  const outerCirc = 2 * Math.PI * outerR;
  const outerPct = primaryPct !== null ? primaryPct : 0;
  const outerOffset = outerCirc * (1 - outerPct / 100);
  const showInner = ctxPct !== null && quota.pct !== null;
  const innerR = 3.8;
  const innerCirc = 2 * Math.PI * innerR;
  const innerOffset = showInner ? innerCirc * (1 - quota.pct / 100) : innerCirc;

  return `
    <svg class="composer-ring-svg ${tone}" width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
      <circle class="composer-ring-track" cx="10" cy="10" r="${outerR}" fill="none" stroke-width="2.2"></circle>
      ${
        primaryPct !== null
          ? `<circle class="composer-ring-fill" cx="10" cy="10" r="${outerR}" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${outerCirc.toFixed(2)}" stroke-dashoffset="${outerOffset.toFixed(2)}" transform="rotate(-90 10 10)"></circle>`
          : ""
      }
      ${
        showInner
          ? `<circle class="composer-ring-track-inner" cx="10" cy="10" r="${innerR}" fill="none" stroke-width="1.8"></circle>
             <circle class="composer-ring-fill-inner" cx="10" cy="10" r="${innerR}" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="${innerCirc.toFixed(2)}" stroke-dashoffset="${innerOffset.toFixed(2)}" transform="rotate(-90 10 10)"></circle>`
          : ""
      }
    </svg>
  `;
}

function renderRingPopoverMarkup(detail) {
  if (!state.ringPopoverOpen || !detail) return "";
  const wb = wbCopy();
  const s = UI_COPY.session || {};
  const { ctxTokens, ctxWindow, ctxPct, quota } = resolveComposerTelemetryState(detail);
  const ctxText =
    ctxTokens > 0
      ? `${formatTokensCompact(ctxTokens)}${ctxWindow > 0 ? ` / ${formatTokensCompact(ctxWindow)}` : ""}`
      : wb.telemetryEmpty || "—";
  const ctxPctText = ctxPct !== null ? `${ctxPct}%` : "";
  const ctxBarCls = ctxPct === null ? "" : ctxPct >= 85 ? " is-crit" : ctxPct >= 65 ? " is-warn" : "";

  const quotaRowsHtml =
    quota.items.length > 0
      ? quota.items
          .map((it) => {
            const fillCls = it.pct === null ? "" : it.pct <= 15 ? " is-crit" : it.pct <= 35 ? " is-warn" : "";
            return `
              <div class="ring-pop-item">
                <div class="ring-pop-row">
                  <span class="ring-pop-k">${esc(it.label)}${it.resetText ? ` · ${esc(it.resetText)}` : ""}</span>
                  <span class="ring-pop-v">${it.pct !== null ? `${it.pct}% ${esc(s.quotaRemaining || "left")}` : "—"}</span>
                </div>
                ${
                  it.pct !== null
                    ? `<div class="ring-pop-track"><div class="ring-pop-fill${fillCls}" style="width:${it.pct}%"></div></div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")
      : `<div class="ring-pop-status">${esc(quota.statusText)}</div>`;

  return `
    <div class="composer-ring-popover" data-ring-popover="1" role="dialog" aria-label="${esc(wb.ringStatusTitle || "Live Status")}">
      <div class="ring-pop-head">
        <span class="ring-pop-title">${esc(wb.ringStatusTitle || "Live Status")}</span>
        <button type="button" class="btn btn-compact" data-action="open-quota">${esc(wb.ringQuotaClickHint || "All Quotas")}</button>
      </div>
      <div class="ring-pop-section">
        <div class="ring-pop-row">
          <span class="ring-pop-k">${esc(wb.ringContextLabel || "Context")}</span>
          <span class="ring-pop-v">${esc(ctxText)}${ctxPctText ? ` (${esc(ctxPctText)})` : ""}</span>
        </div>
        ${
          ctxPct !== null
            ? `<div class="ring-pop-track"><div class="ring-pop-fill${ctxBarCls}" style="width:${ctxPct}%"></div></div>`
            : ""
        }
      </div>
      <div class="ring-pop-section">
        <div class="ring-pop-row">
          <span class="ring-pop-k">${esc(wb.ringQuotaLabel || "Engine Quota")} · ${esc(engineLabel(detail.engine))}</span>
        </div>
        ${quotaRowsHtml}
      </div>
    </div>
  `;
}

function renderComposerRingWrapMarkup(detail) {
  const wb = wbCopy();
  const { ctxTokens, ctxWindow, ctxPct, quota } = resolveComposerTelemetryState(detail);
  const titleParts = [
    `${wb.ringContextLabel || "Context"}: ${ctxTokens > 0 ? `${formatTokensCompact(ctxTokens)}${ctxWindow > 0 ? `/${formatTokensCompact(ctxWindow)}` : ""}${ctxPct !== null ? ` (${ctxPct}%)` : ""}` : "—"}`,
    `${wb.ringQuotaLabel || "Quota"}: ${quota.pct !== null ? `${quota.pct}%` : quota.statusText}`,
  ];
  return `
    <div class="composer-ring-wrap" id="composer-ring-wrap">
      <button
        type="button"
        class="btn btn-icon composer-ring-btn${state.ringPopoverOpen ? " is-active" : ""}"
        data-action="toggle-ring-popover"
        aria-label="${esc(titleParts.join(" · "))}"
        aria-expanded="${state.ringPopoverOpen ? "true" : "false"}"
      >
        ${renderMiniStatusRingSvg(detail)}
      </button>
      ${renderRingPopoverMarkup(detail)}
    </div>
  `;
}

function patchRingWrapOnly({ skipHistorySync = false } = {}) {
  const wrap = document.getElementById("composer-ring-wrap");
  if (!wrap || !state.activeDetail) return;
  wrap.outerHTML = renderComposerRingWrapMarkup(state.activeDetail);
  if (state.ringPopoverOpen) positionRingPopover();
  if (!skipHistorySync) mobileHistory.scheduleSync();
}

function renderComposerChipsMarkup(detail) {
  const sid = detail?.id || "";
  if (!sid) return "";
  const wb = wbCopy();
  const pickedSkills = state.selectedSkillsBySession.get(sid) || [];
  const pickedCaps = state.selectedCapabilitiesBySession.get(sid) || [];
  const pickedPresets = state.selectedPresetsBySession.get(sid) || [];
  const attachments = getSessionAttachments(sid);
  const snippets = getSessionSnippets(sid);
  const capDefs = new Map(getEngineQuickCapabilities(detail.engine).map((c) => [c.id, c]));
  const presetDefs = new Map(getWorkflowPresets().map((p) => [p.id, p]));
  const totalCount = pickedSkills.length + pickedCaps.length + pickedPresets.length + attachments.length + snippets.length;
  if (totalCount === 0) return "";

  const expandedSnip = snippets.find((sn) => sn.expanded) || null;
  return `
    <div class="composer-chips" id="composer-chips-region">
      ${attachments
        .map((att) => {
          const isImg = att.kind === "image" && att.previewUrl;
          const sizeText = att.uploading ? wb.uploadingFile || "Uploading..." : formatBytes(att.size);
          return `
            <span class="composer-chip composer-att-chip${att.uploading ? " is-uploading" : ""}" title="${esc(att.name)} · ${esc(sizeText)}">
              ${
                isImg
                  ? `<img class="composer-att-thumb" src="${esc(att.previewUrl)}" alt="${esc(att.name)}" />`
                  : `<span class="composer-att-icon">${ICONS.paperclip}</span>`
              }
              <span class="composer-att-name">${esc(att.name)}</span>
              <span class="composer-att-meta">${esc(sizeText)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-attachment" data-local-id="${esc(att.localId)}" aria-label="Remove attachment">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${snippets
        .map((sn) => {
          const statStr = String(wb.snippetStats || "{chars} chars · {lines} lines")
            .replace("{chars}", String(sn.charCount))
            .replace("{lines}", String(sn.lineCount));
          return `
            <span class="composer-chip composer-snippet-chip${sn.expanded ? " is-active" : ""}">
              <button type="button" class="composer-chip-toggle" data-action="toggle-snippet-preview" data-snippet-id="${esc(sn.id)}" title="${esc(wb.snippetToggle || "Toggle snippet")}">
                ${ICONS.fileText}
                <span>${esc(wb.snippetLabel || "Snippet")} · ${esc(statStr)}</span>
              </button>
              <button type="button" class="composer-chip-remove" data-action="remove-snippet" data-snippet-id="${esc(sn.id)}" aria-label="Remove snippet">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedPresets
        .map((presetId) => {
          const pre = presetDefs.get(presetId) || { id: presetId, slash: `/${presetId}`, icon: ICONS.layers };
          return `
            <span class="composer-chip is-preset">
              ${pre.icon}
              <span>${esc(pre.slash)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-preset-chip" data-preset="${esc(presetId)}" aria-label="Remove preset">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedCaps
        .map((capId) => {
          const cap = capDefs.get(capId) || { id: capId, label: capId, icon: ICONS.sparkles };
          return `
            <span class="composer-chip is-cap">
              ${cap.icon}
              <span>${esc(cap.label)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-capability-chip" data-cap="${esc(capId)}" aria-label="Remove capability">${ICONS.close}</button>
            </span>
          `;
        })
        .join("")}
      ${pickedSkills
        .map(
          (sk) => `
            <span class="composer-chip">
              <span>/${esc(sk)}</span>
              <button type="button" class="composer-chip-remove" data-action="remove-skill-chip" data-skill="${esc(sk)}" aria-label="Remove skill">${ICONS.close}</button>
            </span>
          `
        )
        .join("")}
    </div>
    ${
      expandedSnip
        ? `<pre class="composer-snippet-preview" id="composer-snippet-preview">${esc(expandedSnip.content)}</pre>`
        : ""
    }
  `;
}

function patchComposerAttachmentTray() {
  const form = document.getElementById("composer-form");
  if (!form || !state.activeDetail) return;
  const oldTray = document.getElementById("composer-chips-region");
  const oldPreview = document.getElementById("composer-snippet-preview");
  if (oldTray) oldTray.remove();
  if (oldPreview) oldPreview.remove();
  const nextHtml = renderComposerChipsMarkup(state.activeDetail);
  const textarea = document.getElementById("composer-input");
  if (nextHtml && textarea) {
    textarea.insertAdjacentHTML("beforebegin", nextHtml);
  }
  const plusBtn = form.querySelector(".composer-plus-btn");
  if (plusBtn) {
    const sid = state.activeDetail.id;
    const hasTools =
      (state.selectedSkillsBySession.get(sid) || []).length > 0 ||
      (state.selectedCapabilitiesBySession.get(sid) || []).length > 0 ||
      (state.selectedPresetsBySession.get(sid) || []).length > 0 ||
      getSessionAttachments(sid).length > 0 ||
      getSessionSnippets(sid).length > 0;
    plusBtn.classList.toggle("is-active", state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills" || hasTools);
    let dot = plusBtn.querySelector(".composer-plus-dot");
    if (hasTools && !dot) {
      plusBtn.insertAdjacentHTML("beforeend", '<span class="composer-plus-dot" aria-hidden="true"></span>');
    } else if (!hasTools && dot) {
      dot.remove();
    }
  }
}

function resolveComposerPlaceholder(detail) {
  if (detail?.status === "running") {
    return detail.engine === "antigravity"
      ? UI_COPY.session.steerPlaceholder || UI_COPY.session.inputPlaceholder
      : UI_COPY.session.queuePlaceholder;
  }
  return UI_COPY.session.inputPlaceholder;
}

function renderQueueBannerMarkup(detail) {
  const queuedItems = Array.isArray(detail?.queuedItems) ? detail.queuedItems : [];
  if (queuedItems.length === 0) return "";
  const summaryText = String(UI_COPY.session.queuedSummary || "{count} queued").replace(
    "{count}",
    String(queuedItems.length)
  );
  const previewLines = queuedItems
    .slice(0, 2)
    .map((it, idx) => {
      const raw = String(it?.prompt || "").replace(/\s+/g, " ").trim();
      const clipped = raw.length > 72 ? `${raw.slice(0, 71)}…` : raw;
      return `<span class="queue-banner-item" title="${esc(raw)}">${queuedItems.length > 1 ? `<span class="queue-banner-idx">${idx + 1}.</span>` : ""}${esc(clipped)}</span>`;
    })
    .join("");
  const extraCount = queuedItems.length > 2 ? `<span class="queue-banner-more">+${queuedItems.length - 2}</span>` : "";
  return `
    <div class="queue-banner">
      <div class="queue-banner-main">
        <span class="queue-banner-badge">${esc(UI_COPY.session.queuedBadge)} · ${queuedItems.length}</span>
        <span class="queue-banner-meta">${esc(summaryText)}</span>
        <div class="queue-banner-previews">${previewLines}${extraCount}</div>
      </div>
      <button type="button" class="btn btn-ghost btn-compact queue-banner-clear" data-action="clear-queue">${esc(UI_COPY.session.clearQueue)}</button>
    </div>
  `;
}

function renderComposerModeHintMarkup(detail) {
  if (!detail || detail.status !== "running") return "";
  const isSteer = detail.engine === "antigravity";
  const text = isSteer
    ? UI_COPY.session.runningSteerHint || "运行中 · 发送将实时追加引导"
    : UI_COPY.session.runningQueueHint || "运行中 · 发送将排队等待本轮结束";
  return `
    <div class="composer-mode-hint${isSteer ? " is-steer" : " is-queue"}" role="status" aria-live="polite">
      <span class="composer-mode-dot" aria-hidden="true"></span>
      <span class="composer-mode-text">${esc(text)}</span>
    </div>
  `;
}

function resolveComposerSecretBannerState(detail) {
  if (!detail || !detail.canReply || !state.capabilities?.agents) return null;
  if (!getActiveWorkspaceCwd()) return null;
  const draft = String(state.draftBySession.get(detail.id) || "");
  const sniff = detectPotentialSecret(draft);
  if (!sniff.detected) return null;
  const secretHash = hashTextFnv1a(sniff.extractedValue);
  const dismissed = state.dismissedSecretHashesBySession.get(detail.id);
  if (dismissed && dismissed.has(secretHash)) return null;
  return { sniff, secretHash };
}

function renderComposerSecretBannerMarkup(detail) {
  const matched = resolveComposerSecretBannerState(detail);
  if (!matched) return "";
  const wb = wbCopy();
  return `
    <div class="composer-secret-banner" role="region" aria-label="${esc(wb.envSecretModalTitle || "Save Secret to .env")}">
      <span class="composer-secret-icon" aria-hidden="true">${ICONS.key}</span>
      <span class="composer-secret-text">${esc(wb.secretSniffPrompt || "Potential secret detected · Save to project .env (keep out of chat)?")}</span>
      <div class="composer-secret-actions">
        <button type="button" class="btn btn-gold btn-compact composer-secret-save-btn" data-action="open-env-secret-from-sniff">${esc(wb.secretSniffSaveBtn || "Save to .env")}</button>
        <button type="button" class="btn btn-ghost btn-compact composer-secret-ignore-btn" data-action="dismiss-env-secret-sniff">${esc(wb.secretSniffIgnoreBtn || "Ignore")}</button>
      </div>
    </div>
  `;
}

function patchComposerSecretBanner() {
  const el = document.getElementById("composer-secret-region");
  if (el && state.activeDetail) {
    el.innerHTML = renderComposerSecretBannerMarkup(state.activeDetail);
  }
}

function closeEnvSecretModalState() {
  state.showEnvSecretModal = false;
  state.envSecretKey = "";
  state.envSecretValue = "";
  state.envSecretVisible = false;
  state.envSecretSaving = false;
  state.envSecretDetected = null;
}

function openEnvSecretModal() {
  const sid = state.activeDetail?.id || "";
  const draft = sid ? String(state.draftBySession.get(sid) || "") : "";
  const sniff = detectPotentialSecret(draft);
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.comboQuery = "";
  state.showCreateModal = false;
  state.showProjectModal = false;
  state.showPermsModal = false;
  state.showQuotaModal = false;
  state.envSecretKey = sniff.detected ? sniff.suggestedKey : "";
  state.envSecretValue = sniff.detected ? sniff.extractedValue : "";
  state.envSecretVisible = false;
  state.envSecretSaving = false;
  state.envSecretDetected = sniff.detected ? sniff : null;
  state.showEnvSecretModal = true;
  render();
  const keyInp = document.getElementById("env-secret-key-input");
  const valInp = document.getElementById("env-secret-value-input");
  if (state.envSecretKey && !state.envSecretValue) {
    valInp?.focus();
  } else {
    keyInp?.focus();
    keyInp?.select?.();
  }
}

function resolveClientStopCapability(detail) {
  if (!detail) return { stopMode: "unsupported", canStop: false, remoteStopSupported: false };
  const status = String(detail.status || "ready");
  const isActive = status === "running" || status === "waiting";
  const queuedCount = Math.max(0, Number(detail.queuedCount || 0));
  const rawMode = String(detail.stopMode || "").trim();
  if (rawMode === "hard") {
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(detail.canStop || isActive || queuedCount > 0),
    };
  }
  if (rawMode === "queue_only") {
    return {
      stopMode: queuedCount > 0 ? "queue_only" : "unsupported",
      remoteStopSupported: false,
      canStop: queuedCount > 0,
    };
  }
  if (rawMode === "unsupported") {
    if (queuedCount > 0) {
      return { stopMode: "queue_only", remoteStopSupported: false, canStop: true };
    }
    return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
  }
  if (detail.canStop || detail.remoteStopSupported) {
    return {
      stopMode: "hard",
      remoteStopSupported: true,
      canStop: Boolean(detail.canStop),
    };
  }
  if (queuedCount > 0) {
    return { stopMode: "queue_only", remoteStopSupported: false, canStop: true };
  }
  return { stopMode: "unsupported", remoteStopSupported: false, canStop: false };
}

function renderComposerStopButtonMarkup(detail) {
  if (!detail) return "";
  const isRunning = detail.status === "running";
  const isStoppable = isRunning || detail.status === "waiting";
  const stopCap = resolveClientStopCapability(detail);
  if (stopCap.stopMode === "hard" && stopCap.canStop && isStoppable) {
    const label = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopShort;
    const title = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stop;
    return `<button type="button" class="btn btn-danger composer-stop-btn" data-action="stop-session" data-stop-mode="hard" ${state.stopping ? "disabled" : ""} title="${esc(title)}" aria-label="${esc(title)}">${ICONS.stop}<span>${esc(label)}</span></button>`;
  }
  if (stopCap.stopMode === "queue_only" && Number(detail.queuedCount || 0) > 0) {
    const label = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnlyShort || UI_COPY.session.stopShort;
    const title = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stop;
    return `<button type="button" class="btn btn-stop-queue composer-stop-btn" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} title="${esc(title)}" aria-label="${esc(title)}">${ICONS.stop}<span>${esc(label)}</span></button>`;
  }
  if (isRunning && stopCap.stopMode === "unsupported") {
    const label = UI_COPY.session.stopUnsupportedShort || "No Stop";
    const title = UI_COPY.session.stopUnsupported || "Remote stop is not supported on this engine";
    return `<button type="button" class="btn btn-stop-unsupported composer-stop-btn" data-stop-mode="unsupported" disabled title="${esc(title)}" aria-label="${esc(title)}">${ICONS.stop}<span>${esc(label)}</span></button>`;
  }
  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function renderComposerSendButtonMarkup(detail) {
  const isRunning = detail?.status === "running";
  const isStoppable = isRunning || detail?.status === "waiting";
  const willQueue = isRunning && detail?.engine !== "antigravity";
  const hasPayload = typeof hasComposerPayload === "function" ? hasComposerPayload(detail?.id) : false;
  const stopCap = resolveClientStopCapability(detail);

  if (state.sending) {
    return `<button type="submit" class="btn btn-gold btn-icon composer-send-btn" disabled title="${esc(UI_COPY.session.sending)}" aria-label="${esc(UI_COPY.session.sending)}"><span class="spin-glyph" style="display:inline-flex;">${ICONS.loader}</span></button>`;
  }
  if (isStoppable && detail?.canStop && !hasPayload) {
    if (stopCap.stopMode === "queue_only" && Number(detail?.queuedCount || 0) > 0) {
      const qTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stopShort;
      return `<button type="button" class="btn btn-icon composer-send-btn is-stop-queue" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} title="${esc(qTitle)}" aria-label="${esc(qTitle)}">${ICONS.stop}</button>`;
    }
    const stopTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopShort || UI_COPY.session.stop;
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop" data-action="stop-session" data-stop-mode="hard" ${state.stopping ? "disabled" : ""} title="${esc(stopTitle)}" aria-label="${esc(stopTitle)}">${ICONS.stop}</button>`;
  }
  if (!hasPayload && stopCap.stopMode === "queue_only" && Number(detail?.queuedCount || 0) > 0) {
    const qTitle = state.stopping ? UI_COPY.session.stopping : UI_COPY.session.stopQueueOnly || UI_COPY.session.stopShort;
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop-queue" data-action="stop-session" data-stop-mode="queue_only" ${state.stopping ? "disabled" : ""} title="${esc(qTitle)}" aria-label="${esc(qTitle)}">${ICONS.stop}</button>`;
  }
  if (!hasPayload && isRunning && stopCap.stopMode === "unsupported") {
    const unsupTitle = UI_COPY.session.stopUnsupported || "Remote stop is not supported on this engine";
    return `<button type="button" class="btn btn-icon composer-send-btn is-stop-unsupported" data-stop-mode="unsupported" disabled title="${esc(unsupTitle)}" aria-label="${esc(unsupTitle)}">${ICONS.stop}</button>`;
  }
  const sendLabel = willQueue ? UI_COPY.session.queueSend : UI_COPY.session.send;
  return `<button type="submit" class="btn btn-gold btn-icon composer-send-btn${willQueue ? " is-queue" : ""}" title="${esc(sendLabel)}" aria-label="${esc(sendLabel)}">${ICONS.arrowUp}</button>`;
}

function renderComposerActionButtonsMarkup(detail) {
  return renderComposerSendButtonMarkup(detail);
}

function patchComposerSendButton() {
  const group = document.getElementById("composer-action-group");
  if (group && state.activeDetail) {
    group.innerHTML = renderComposerActionButtonsMarkup(state.activeDetail);
    return;
  }
  const btn = document.querySelector("#composer-form .composer-send-btn");
  if (!btn || !state.activeDetail) return;
  btn.outerHTML = renderComposerSendButtonMarkup(state.activeDetail);
}

function renderComposerPlusPopoverMarkup(detail) {
  if (state.openCombo !== "plus" || !detail) return "";
  const wb = wbCopy();
  const hasCwd = Boolean(getActiveWorkspaceCwd());
  const sid = detail.id || "";
  const toolsCount =
    (state.selectedSkillsBySession.get(sid) || []).length +
    (state.selectedCapabilitiesBySession.get(sid) || []).length +
    (state.selectedPresetsBySession.get(sid) || []).length;
  return `
    <div class="combo-popover composer-popover plus-popover" data-combo-popover="plus">
      <div class="composer-popover-head">
        <span class="composer-section-label">${esc(wb.plusMenuTitle || "Add Context & Files")}</span>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wb.closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="plus-menu-list">
        <button type="button" class="plus-menu-item" data-action="plus-upload-file">
          <span class="plus-menu-icon">${ICONS.upload}</span>
          <span class="plus-menu-label">${esc(wb.plusUploadFile || "Upload File / Image")}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-mention" ${hasCwd ? "" : "disabled"}>
          <span class="plus-menu-icon">${ICONS.atSign}</span>
          <span class="plus-menu-label">${esc(wb.plusMentionFile || "@ Cite Workspace File")}</span>
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-skills">
          <span class="plus-menu-icon">${ICONS.sparkles}</span>
          <span class="plus-menu-label">${esc(wb.plusSkills || "/ Skills & Capabilities")}</span>
          ${toolsCount > 0 ? `<span class="combo-item-meta">${toolsCount}</span>` : ""}
        </button>
        <button type="button" class="plus-menu-item" data-action="plus-open-env-secret" ${hasCwd ? "" : "disabled"}>
          <span class="plus-menu-icon">${ICONS.key}</span>
          <span class="plus-menu-label">${esc(wb.plusSaveEnvSecret || "Save Secret (.env)")}</span>
        </button>
      </div>
    </div>
  `;
}

function renderComposerMentionPopoverMarkup() {
  if (state.openCombo !== "mention") return "";
  const wb = wbCopy();
  return `
    <div class="combo-popover composer-popover mention-popover" data-combo-popover="mention">
      <div class="composer-popover-head">
        ${
          state.openComboFromPlus
            ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="plus-back-menu" aria-label="${esc(wb.backLabel || "Back")}">${ICONS.back}</button>`
            : ""
        }
        <div class="combo-search-wrap">
          <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wb.mentionSearchPlaceholder || "Search workspace files...")}" autocomplete="off" />
        </div>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wb.closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("mention")}</div>
    </div>
  `;
}

function renderComposerEffortSegmentedMarkup(detail) {
  const ms = resolveComposerModelState(detail);
  if (!ms.showEffort) return "";
  const defaultEffLabel = ms.catalogDefaultEff
    ? `${effortDisplayLabel("")} (${effortDisplayLabel(ms.catalogDefaultEff, { short: true })})`
    : effortDisplayLabel("");
  const segItems = [
    { id: "", label: defaultEffLabel },
    ...ms.efforts.map((eff) => ({ id: eff, label: effortDisplayLabel(eff, { short: true }) })),
  ];
  return `
    <div class="composer-effort-section">
      <div class="composer-section-head">
        <span class="composer-section-label">${esc(UI_COPY.session.effortLabel || "Reasoning")}</span>
        ${ms.effectiveEffort ? `<span class="composer-section-badge">${esc(effortDisplayLabel(ms.effectiveEffort))}</span>` : ""}
      </div>
      <div class="composer-effort-seg" role="group" aria-label="${esc(UI_COPY.session.effortLabel || "Reasoning")}">
        ${segItems
          .map(
            (it) => `
              <button
                type="button"
                class="composer-effort-btn${ms.curEffort === it.id ? " is-active" : ""}"
                data-action="pick-composer-effort"
                data-effort="${esc(it.id)}"
              >${esc(it.label)}</button>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderComposerModelPopoverMarkup(detail) {
  if (state.openCombo !== "composer-model" || !detail?.engine) return "";
  const ms = resolveComposerModelState(detail);
  if (!ms.hasModels && !ms.showEffort) return "";
  return `
    <div class="combo-popover composer-popover" data-combo-popover="composer-model">
      <div class="composer-popover-head">
        <div class="combo-search-wrap">
          <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(UI_COPY.session.modelSearchPlaceholder || "Search model...")}" autocomplete="off" />
        </div>
        <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wbCopy().closePopover || "Close")}">${ICONS.close}</button>
      </div>
      <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("composer-model")}</div>
      ${renderComposerEffortSegmentedMarkup(detail)}
    </div>
  `;
}

function renderComposerModelSelectorsMarkup(detail) {
  if (!detail?.engine) return "";
  const ms = resolveComposerModelState(detail);
  if (!ms.hasModels && !ms.showEffort) return "";
  const isCustom = Boolean(ms.savedModel || ms.curEffort);
  const titleParts = [
    `${UI_COPY.session.modelLabel || "Model"}: ${ms.activeModelLabel}`,
    ms.showEffort && ms.effectiveEffort ? `${UI_COPY.session.effortLabel || "Reasoning"}: ${effortDisplayLabel(ms.effectiveEffort)}` : "",
  ].filter(Boolean);

  return `
    <button
      type="button"
      class="composer-tool-btn composer-model-btn${state.openCombo === "composer-model" || isCustom ? " is-active" : ""}"
      data-action="toggle-combo"
      data-combo="composer-model"
      title="${esc(titleParts.join(" · "))}"
    >
      ${ICONS.cpu}
      <span class="composer-model-btn-text">${esc(ms.triggerText)}</span>
      <span class="composer-btn-caret">${ICONS.chevronDown}</span>
    </button>
  `;
}

function renderRightListSkeletonMarkup(count = 6) {
  return `
    <div class="skel-wb-list">
      ${Array.from({ length: count })
        .map(
          (_, i) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <span class="lmcp-skel" style="width:${52 + ((i * 13) % 34)}%;height:15px;"></span>
              <span class="lmcp-skel" style="width:40px;height:13px;"></span>
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

function renderDetailHeaderInnerMarkup(detail) {
  const rightBtnHtml = `
    <button
      type="button"
      class="btn btn-icon-mobile edge-action-btn${state.rightPanelOpen ? " btn-gold" : ""}"
      data-action="toggle-right-panel"
      title="${esc(state.rightPanelOpen ? wbCopy().toolsClose || "Close" : wbCopy().toolsBtn || "Workspace")}"
      aria-label="${esc(state.rightPanelOpen ? wbCopy().toolsClose || "Close" : wbCopy().toolsBtn || "Workspace")}"
    >
      ${ICONS.panelRight}
      <span class="btn-label-desktop">${esc(wbCopy().toolsBtn || "Workspace")}</span>
    </button>
  `;

  if (!detail) {
    return `
      <div class="detail-header-left">
        <button type="button" class="btn tablet-drawer-btn" data-action="toggle-tablet-drawer">
          ${ICONS.sidebar}
          <span>${esc(UI_COPY.nav.toggleSidebar)}</span>
        </button>
        ${
          state.pcSidebarCollapsed
            ? `<button type="button" class="btn btn-icon pc-collapse-btn" data-action="toggle-pc-sidebar" title="${esc(UI_COPY.nav.expandSidebar)}">${ICONS.sidebar}</button>`
            : ""
        }
      </div>
      <div class="detail-header-actions">${rightBtnHtml}</div>
    `;
  }

  const stClass = `status-${esc(detail.status || "ready")}`;
  const agentsAllowed = Boolean(state.capabilities?.agents);
  const stopBtnHtml = agentsAllowed ? renderComposerStopButtonMarkup(detail) : "";

  return `
    <div class="detail-header-left">
      <button type="button" class="btn btn-icon mobile-back-btn" data-action="back-list" aria-label="${esc(UI_COPY.nav.backToList)}">
        ${ICONS.back}
      </button>
      <button type="button" class="btn tablet-drawer-btn" data-action="toggle-tablet-drawer">
        ${ICONS.sidebar}
        <span>${esc(UI_COPY.nav.toggleSidebar)}</span>
      </button>
      ${
        state.pcSidebarCollapsed
          ? `<button type="button" class="btn btn-icon pc-collapse-btn" data-action="toggle-pc-sidebar" title="${esc(UI_COPY.nav.expandSidebar)}">${ICONS.sidebar}</button>`
          : ""
      }
      <div class="detail-heading-wrap">
        ${
          state.editingSessionId === detail.id && state.editingSessionScope === "header"
            ? `
              <div class="detail-rename-box" data-action="noop-rename-box">
                <input type="text" class="detail-rename-input" id="detail-rename-input" value="${esc(state.editingSessionDraft)}" placeholder="${esc(UI_COPY.session.renamePlaceholder)}" maxlength="200" ${state.renamingSession ? "disabled" : ""} />
                <button type="button" class="session-rename-ok" data-action="commit-rename-session" title="${esc(UI_COPY.session.renameSave)}" aria-label="${esc(UI_COPY.session.renameSave)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.check}</button>
                <button type="button" class="session-rename-cancel" data-action="cancel-rename-session" title="${esc(UI_COPY.session.renameCancel)}" aria-label="${esc(UI_COPY.session.renameCancel)}" ${state.renamingSession ? "disabled" : ""}>${ICONS.close}</button>
              </div>
            `
            : `
              <div class="detail-title-row">
                <h2 class="detail-title" data-full-title="${esc(detail.title || UI_COPY.session.untitled)}" data-original-title="${esc(detail.originalTitle || "")}" data-rename-id="${esc(detail.id)}">${esc(detail.title || UI_COPY.session.untitled)}</h2>
                <div class="detail-title-actions">
                  <button type="button" class="detail-title-btn" data-action="start-rename-session" data-scope="header" data-id="${esc(detail.id)}" title="${esc(UI_COPY.session.rename)}" aria-label="${esc(UI_COPY.session.rename)}">${ICONS.fileEdit}</button>
                  <button type="button" class="detail-title-btn" data-action="copy-session-title" data-id="${esc(detail.id)}" title="${esc(UI_COPY.session.copyTitle)}" aria-label="${esc(UI_COPY.session.copyTitle)}">${ICONS.copy}</button>
                </div>
              </div>
            `
        }
        <div class="detail-sub">
          <span>${esc(engineLabel(detail.engine))}</span>
          <span class="status-pill ${stClass}">
            <span class="status-dot"></span>
            <span>${esc(state.stopping && detail.id === state.activeDetail?.id ? wbCopy().stoppingShort || UI_COPY.session.stopping : statusLabel(detail.status))}</span>
          </span>
          ${detail.cwd ? `<span class="detail-sub-cwd" title="${esc(detail.cwd)}">${esc(shortPath(detail.cwd))}</span>` : ""}
        </div>
      </div>
    </div>
    <div class="detail-header-actions">
      ${renderNetAlertPillMarkup("detail-net-alert", "mobile-detail-net-alert")}
      ${stopBtnHtml}
      ${rightBtnHtml}
      ${
        agentsAllowed
          ? `<button type="button" class="btn btn-icon mobile-only-btn" data-action="open-create" aria-label="${esc(UI_COPY.nav.newSession)}">${ICONS.plus}</button>`
          : ""
      }
    </div>
  `;
}

function renderDetailPaneMarkup() {
  const detail = state.activeDetail;
  const topProgressHtml = '<div class="lmcp-top-progress" aria-hidden="true"></div>';
  if (!detail) {
    const emptyHeaderHtml = renderDetailHeaderInnerMarkup(null);
    return `
      ${topProgressHtml}
      <div class="detail-header" id="detail-header-region" data-header-sig="${esc(hashTextFnv1a(emptyHeaderHtml))}">
        ${emptyHeaderHtml}
      </div>
      <div class="empty-state">
        <div class="empty-hint">${esc(UI_COPY.session.selectHint)}</div>
        ${
          state.capabilities?.agents
            ? `<button type="button" class="btn btn-gold" style="margin-top:8px" data-action="open-create">${ICONS.plus}<span>${esc(UI_COPY.nav.newSession)}</span></button>`
            : ""
        }
      </div>
    `;
  }

  const draft = state.draftBySession.get(detail.id) || "";
  const agentsAllowed = Boolean(state.capabilities?.agents);
  const pickedSkills = state.selectedSkillsBySession.get(detail.id) || [];
  const pickedCaps = state.selectedCapabilitiesBySession.get(detail.id) || [];
  const totalToolsSelected =
    pickedSkills.length +
    pickedCaps.length +
    (state.selectedPresetsBySession.get(detail.id) || []).length +
    getSessionAttachments(detail.id).length +
    getSessionSnippets(detail.id).length;

  let composerHtml = "";
  if (!agentsAllowed) {
    composerHtml = `<div class="readonly-bar">${esc(UI_COPY.session.agentsDisabledHint)}</div>`;
  } else if (!detail.canReply) {
    composerHtml = `<div class="readonly-bar"><span>${esc(UI_COPY.session.readOnlyHint)}</span>${renderComposerStopButtonMarkup(detail)}</div>`;
  } else {
    const placeholder = resolveComposerPlaceholder(detail);
    const chipsHtml = renderComposerChipsMarkup(detail);
    const plusOpen = state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills";
    const skillsPopoverHtml =
      state.openCombo === "skills"
        ? `<div class="combo-popover composer-popover skill-popover" data-combo-popover="skills">
            <div class="composer-popover-head">
              ${
                state.openComboFromPlus
                  ? `<button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="plus-back-menu" aria-label="${esc(wbCopy().backLabel || "Back")}">${ICONS.back}</button>`
                  : ""
              }
              <div class="combo-search-wrap">
                <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().skillSearchPlaceholder || "Search capabilities & skills...")}" autocomplete="off" />
              </div>
              <button type="button" class="btn btn-icon btn-compact composer-popover-close" data-action="close-composer-popover" aria-label="${esc(wbCopy().closePopover || "Close")}">${ICONS.close}</button>
            </div>
            <div class="combo-list composer-popover-list" id="combo-list-region">${renderComboListMarkup("skills")}</div>
          </div>`
        : "";
    composerHtml = `
      <div id="composer-queue-region">${renderQueueBannerMarkup(detail)}</div>
      <div id="composer-mode-region">${renderComposerModeHintMarkup(detail)}</div>
      <div id="composer-secret-region">${renderComposerSecretBannerMarkup(detail)}</div>
      <form id="composer-form" class="composer-card">
        <div class="composer-drop-mask" aria-hidden="true">
          ${ICONS.upload}
          <span>${esc(wbCopy().dropHint || "Drop files or images to attach")}</span>
        </div>
        <input type="file" id="composer-file-input" multiple hidden />
        ${renderComposerPlusPopoverMarkup(detail)}
        ${renderComposerMentionPopoverMarkup()}
        ${skillsPopoverHtml}
        ${renderComposerModelPopoverMarkup(detail)}
        ${chipsHtml}
        <textarea
          id="composer-input"
          class="composer-textarea"
          rows="2"
          placeholder="${esc(placeholder)}"
        >${esc(draft)}</textarea>
        <div class="composer-bar">
          <button
            type="button"
            class="btn btn-icon composer-plus-btn${plusOpen || totalToolsSelected > 0 ? " is-active" : ""}"
            data-action="toggle-combo"
            data-combo="plus"
            title="${esc(wbCopy().plusMenuTitle || "Add Context & Files")}"
            aria-label="${esc(wbCopy().plusMenuTitle || "Add Context & Files")}"
          >
            ${ICONS.plus}
            ${totalToolsSelected > 0 ? '<span class="composer-plus-dot" aria-hidden="true"></span>' : ""}
          </button>
          <div class="composer-bar-spacer"></div>
          <div class="composer-bar-right">
            ${renderComposerRingWrapMarkup(detail)}
            ${renderComposerModelSelectorsMarkup(detail)}
            <div class="composer-action-group" id="composer-action-group">${renderComposerActionButtonsMarkup(detail)}</div>
          </div>
        </div>
      </form>
    `;
  }

  const permissionHtml = renderPermissionBannerMarkup(detail);
  const headerHtml = renderDetailHeaderInnerMarkup(detail);

  return `
    ${topProgressHtml}
    <div class="detail-header" id="detail-header-region" data-header-sig="${esc(hashTextFnv1a(headerHtml))}">
      ${headerHtml}
    </div>
    <div class="timeline-stage">
      <div class="timeline-scroll" id="timeline-region" data-rendered-sig="${esc(computeTimelineSignature(detail))}" data-turns-sig="${esc(computeTurnsSignature(detail))}">
        ${renderTimelineMarkup(detail)}
      </div>
      <button type="button" id="scroll-bottom-pill" class="scroll-bottom-btn" data-action="scroll-bottom" ${state.stickyBottom ? "hidden" : ""}>
        ${ICONS.arrowDown}
        <span>${esc(UI_COPY.nav.scrollToBottom)}</span>
      </button>
    </div>
    <div id="permission-region">${permissionHtml}</div>
    <div class="composer-wrap" id="composer-region">
      ${composerHtml}
    </div>
  `;
}

function renderDelimitedTableMarkup(text, fileName, wb) {
  const wk = workspaceKitMod;
  if (!wk) return renderRightListSkeletonMarkup(4);
  const delimiter = wk.resolveCsvDelimiter(fileName);
  const parsed = wk.parseDelimitedTable(text, delimiter);
  if (!parsed.rows.length || parsed.colCount === 0) {
    return `<div class="empty-state"><div class="empty-hint">${esc(wb.csvEmpty || "Table is empty")}</div></div>`;
  }
  const [headerRow, ...bodyRows] = parsed.rows;
  const metaText = (wb.csvRowsCols || "{rows} rows · {cols} cols")
    .replace("{rows}", String(parsed.totalRows))
    .replace("{cols}", String(parsed.colCount));
  const truncText = parsed.truncated
    ? (wb.csvTruncated || "Showing first {shown} of {total} rows")
        .replace("{shown}", String(parsed.rows.length))
        .replace("{total}", String(parsed.totalRows))
    : "";
  const thead = `<thead><tr>${headerRow
    .map((cell, cIdx) => `<th class="${parsed.numericCols[cIdx] ? "is-num" : ""}">${esc(cell)}</th>`)
    .join("")}</tr></thead>`;
  const tbody = bodyRows.length
    ? `<tbody>${bodyRows
        .map(
          (row) =>
            `<tr>${row
              .map(
                (cell, cIdx) =>
                  `<td class="${parsed.numericCols[cIdx] ? "is-num" : ""}" title="${esc(cell)}">${esc(cell)}</td>`
              )
              .join("")}</tr>`
        )
        .join("")}</tbody>`
    : "";
  return `
    <div class="wb-subbar">
      <span class="wb-file-meta">${esc(metaText)}</span>
      ${truncText ? `<span class="field-hint">${esc(truncText)}</span>` : ""}
    </div>
    <div class="wb-csv-wrap">
      <table class="wb-csv-table">${thead}${tbody}</table>
    </div>
  `;
}

function renderRightFilesMarkup() {
  const wb = wbCopy();
  const wk = workspaceKitMod;
  if (state.openFile) {
    if (!wk) {
      void ensureWorkspaceKit()
        .then(() => {
          if (state.rightPanelOpen) patchRightPane();
        })
        .catch(() => {});
      return renderRightListSkeletonMarkup(6);
    }
    const f = state.openFile;
    const canEdit = f.kind === "text" && f.editable;
    const isDirty = state.fileEditing && state.fileDraft !== String(f.content || "");
    const isMediaView = f.kind === "image" || f.kind === "video" || f.kind === "audio";
    const routeKind = wk.resolvePreviewRouteKind(f.relPath || f.name || f.path, f);
    const visualCapable = f.kind === "text" && wk.isVisualPreviewRouteKind(routeKind);
    const activeMode = !state.fileEditing && visualCapable && state.fileViewMode === "preview" ? "preview" : "source";
    let bodyHtml = "";
    if (f.kind === "text") {
      if (state.fileEditing) {
        const filePath = f.relPath || f.name || f.path;
        const lang = wk.resolveLanguageFromPath(filePath, state.fileDraft);
        bodyHtml = wk.renderCodeEditorMarkup(state.fileDraft, {
          lang,
          filePath,
        }).markup;
      } else if (activeMode === "preview") {
        const text = String(f.content || "");
        if (routeKind === "markdown") {
          bodyHtml = `<div class="wb-md-preview">${renderMarkdown(text, { copyCodeLabel: UI_COPY.session.copyCode })}</div>`;
        } else if (routeKind === "csv") {
          bodyHtml = renderDelimitedTableMarkup(text, f.relPath || f.name || f.path, wb);
        } else if (routeKind === "svg") {
          const hasSvgTag = /<svg\b/i.test(text);
          const svgUri = hasSvgTag ? buildSvgDataUri(text) : "";
          bodyHtml = svgUri
            ? `
              <div class="wb-svg-wrap">
                <img class="wb-svg-img" src="${esc(svgUri)}" alt="${esc(f.name)}" />
                <div class="wb-file-meta">${esc(f.name)} · ${esc(formatBytes(f.size))}</div>
              </div>
            `
            : `<div class="empty-state"><div class="empty-hint">${esc(wb.svgError || "Invalid SVG markup")}</div></div>`;
        } else if (routeKind === "html") {
          const previewSrc = `/api/ui/workspace/html-preview?path=${encodeURIComponent(f.path)}&v=${encodeURIComponent(String(f.mtimeMs || 0))}`;
          bodyHtml = `
            <iframe class="wb-html-iframe" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${esc(previewSrc)}" title="${esc(f.name)}"></iframe>
          `;
        }
      } else {
        const text = String(f.content || "");
        const filePath = f.relPath || f.name || f.path;
        const lang = wk.resolveLanguageFromPath(filePath, text);
        bodyHtml = wk.renderCodePreviewMarkup(text, {
          lang,
          filePath,
          highlightLine: state.openFileHighlight?.line || 0,
          highlightEndLine: state.openFileHighlight?.endLine || 0,
        }).markup;
      }
    } else if (isMediaView) {
      bodyHtml = wk.renderWorkspaceMediaBody(f, { wb, icons: ICONS, formatBytes });
    } else {
      const hint =
        f.reason === "unsupported_media"
          ? wb.filesMediaUnsupportedHint
          : f.reason === "binary"
          ? wb.filesBinaryHint
          : wb.filesLargeHint;
      const formatTag = f.mediaFormat ? `${esc(f.mediaFormat)} · ` : "";
      bodyHtml = `
        <div class="wb-scroll">
          <div class="wb-download-card">
            <div style="font-weight:600;word-break:break-all;">${esc(f.name)}</div>
            <div class="wb-file-meta">${formatTag}${esc(formatBytes(f.size))}</div>
            <div class="field-hint">${esc(hint || "Download to inspect locally")}</div>
            <div>
              <a class="btn btn-gold" href="${esc(f.downloadUrl)}" download="${esc(f.name)}">
                ${ICONS.download}
                <span>${esc(wb.filesDownload || "Download")}</span>
              </a>
            </div>
          </div>
        </div>
      `;
    }

    const modeSwitchHtml =
      visualCapable && !state.fileEditing && wk.supportsSourceEditingToggle(routeKind)
        ? `
          <div class="wb-mode-seg" role="group">
            <button type="button" class="wb-mode-btn${activeMode === "preview" ? " is-active" : ""}" data-action="file-set-mode" data-mode="preview">${esc(wb.modePreview || "Preview")}</button>
            <button type="button" class="wb-mode-btn${activeMode === "source" ? " is-active" : ""}" data-action="file-set-mode" data-mode="source">${esc(wb.modeSource || "Source")}</button>
          </div>
        `
        : "";

    return `
      <div class="wb-toolbar">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;">
          <button type="button" class="btn btn-icon btn-compact" data-action="files-back-list" title="${esc(wb.backLabel || "Back")}" aria-label="${esc(wb.backLabel || "Back")}">${ICONS.back}</button>
          <span class="wb-path-crumb" title="${esc(f.path)}">${esc(f.relPath || f.name)}${isDirty ? " *" : ""}</span>
        </div>
        <div class="wb-toolbar-actions">
          ${modeSwitchHtml}
          ${
            state.activeDetail?.canReply && f.relPath
              ? `<button type="button" class="btn btn-icon btn-compact" data-action="insert-file-ref" data-ref="${esc(f.relPath)}" title="${esc(wb.filesInsertRef || "Cite")}" aria-label="${esc(wb.filesInsertRef || "Cite")}">${ICONS.atSign}</button>`
              : ""
          }
          ${
            f.kind === "text" && !state.fileEditing && canEdit
              ? `<button type="button" class="btn btn-compact" data-action="file-start-edit">${esc(wb.modeEdit || wb.filesEdit || "Edit")}</button>`
              : ""
          }
          ${
            f.kind === "text" && state.fileEditing
              ? `
                <button type="button" class="btn btn-gold btn-compact" data-action="file-save" ${state.fileSaving ? "disabled" : ""}>${esc(state.fileSaving ? wb.filesSaving || "Saving..." : wb.filesSave || "Save")}</button>
                <button type="button" class="btn btn-compact" data-action="file-cancel-edit">${esc(wb.filesCancel || "Cancel")}</button>
              `
              : ""
          }
          ${
            !isMediaView
              ? `<a class="btn btn-icon btn-compact" href="${esc(f.downloadUrl)}" download="${esc(f.name)}" title="${esc(wb.filesDownload || "Download")}" aria-label="${esc(wb.filesDownload || "Download")}">${ICONS.download}</a>`
              : ""
          }
          ${
            state.capabilities?.writes
              ? `<button type="button" class="btn btn-icon btn-compact" data-action="files-delete-open" title="${esc(wb.filesDelete || "Delete")}" aria-label="${esc(wb.filesDelete || "Delete")}">${ICONS.trash}</button>`
              : ""
          }
        </div>
      </div>
      ${f.kind === "text" && !canEdit ? `<div class="wb-subbar"><span class="field-hint">${esc(wb.filesReadOnly || "Read-only")}</span></div>` : ""}
      ${bodyHtml}
    `;
  }

  const crumb = state.filesSub ? `${shortPath(state.filesCwd)}/${state.filesSub}` : shortPath(state.filesCwd) || "—";
  const canWrite = Boolean(state.capabilities?.writes);
  const canCreateHere = canWrite && Boolean(state.filesCwd) && !state.filesError;
  const selectMode = Boolean(state.filesSelectMode);
  const selectedCount = state.filesSelectedPaths.size;
  const hasEntries = state.filesEntries.length > 0;
  const isSpinning = Boolean(state.filesLoading || state.filesRefreshingSilent);
  const readOnlyTitle = wb.filesReadOnly || "Read-only";

  const createRowHtml = state.filesCreatingKind
    ? `
      <div class="wb-create-row">
        <form id="wb-create-form" class="wb-create-form">
          <span class="wb-create-icon">${state.filesCreatingKind === "dir" ? ICONS.folderPlus : ICONS.filePlus}</span>
          <input
            type="text"
            id="wb-create-input"
            class="wb-create-input"
            value="${esc(state.filesCreateDraft)}"
            placeholder="${esc(
              state.filesCreatingKind === "dir"
                ? wb.filesCreateFolderPlaceholder || "Folder name (e.g. a/b)"
                : wb.filesCreateFilePlaceholder || "File name (e.g. a/b.txt)"
            )}"
            autocomplete="off"
            spellcheck="false"
            ${state.filesCreateBusy ? "disabled" : ""}
          />
          <button
            type="submit"
            class="btn btn-gold btn-icon btn-compact"
            title="${esc(wb.filesCreateConfirm || "Create")}"
            aria-label="${esc(wb.filesCreateConfirm || "Create")}"
            ${state.filesCreateBusy ? "disabled" : ""}
          >${ICONS.check}</button>
          <button
            type="button"
            class="btn btn-icon btn-compact"
            data-action="files-cancel-create"
            title="${esc(wb.filesCancel || "Cancel")}"
            aria-label="${esc(wb.filesCancel || "Cancel")}"
            ${state.filesCreateBusy ? "disabled" : ""}
          >${ICONS.close}</button>
        </form>
        ${state.filesCreateError ? `<div class="wb-create-error">${esc(state.filesCreateError)}</div>` : ""}
      </div>
    `
    : "";

  let listHtml = "";
  if (state.filesLoading) {
    listHtml = renderRightListSkeletonMarkup(6);
  } else if (state.filesError) {
    listHtml = `<div class="empty-state"><div class="empty-hint">${esc(state.filesError)}</div></div>`;
  } else if (!hasEntries) {
    listHtml = `
      <div class="empty-state">
        <div class="empty-hint">${esc(wb.filesEmpty || "Empty")}</div>
        ${
          canCreateHere && !state.filesCreatingKind
            ? `
              <div class="wb-empty-actions">
                <button type="button" class="btn btn-compact" data-action="files-start-create-file">
                  ${ICONS.filePlus}
                  <span>${esc(wb.filesNewFile || "New File")}</span>
                </button>
                <button type="button" class="btn btn-compact" data-action="files-start-create-dir">
                  ${ICONS.folderPlus}
                  <span>${esc(wb.filesNewFolder || "New Folder")}</span>
                </button>
              </div>
            `
            : ""
        }
      </div>
    `;
  } else {
    listHtml = `
      <div class="wb-file-list">
        ${state.filesEntries
          .map((ent) => {
            const isSelected = selectMode && state.filesSelectedPaths.has(ent.path);
            const rowAction = selectMode
              ? "files-toggle-select"
              : ent.kind === "dir"
                ? "files-open-dir"
                : "files-open-file";
            return `
              <div class="wb-file-row-wrap${selectMode ? " is-select-mode" : ""}${isSelected ? " is-selected" : ""}">
                <button
                  type="button"
                  class="wb-file-row"
                  data-action="${rowAction}"
                  data-path="${esc(ent.path)}"
                  data-rel="${esc(ent.relPath)}"
                  data-name="${esc(ent.name)}"
                  data-kind="${esc(ent.kind)}"
                >
                  <span class="wb-file-left">
                    ${
                      selectMode
                        ? `<span class="wb-file-check" aria-hidden="true">${isSelected ? ICONS.check : ""}</span>`
                        : ""
                    }
                    <span style="color:${ent.kind === "dir" ? "var(--gold)" : ent.mediaKind ? "var(--gold)" : "var(--muted)"};display:inline-flex;">${wkEntryIcon(ent)}</span>
                    <span class="wb-file-name">${esc(ent.name)}</span>
                  </span>
                  <span class="wb-file-meta">${ent.kind === "dir" ? "/" : esc(formatBytes(ent.size))}</span>
                </button>
                ${
                  !selectMode && canWrite
                    ? `<button
                        type="button"
                        class="wb-file-del-btn"
                        data-action="files-delete-one"
                        data-path="${esc(ent.path)}"
                        data-rel="${esc(ent.relPath)}"
                        data-name="${esc(ent.name)}"
                        data-kind="${esc(ent.kind)}"
                        title="${esc(wb.filesDelete || "Delete")}"
                        aria-label="${esc(wb.filesDelete || "Delete")} ${esc(ent.name)}"
                      >${ICONS.trash}</button>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  const batchBarHtml = selectMode
    ? `
      <div class="wb-batch-bar" id="wb-files-batch-bar">
        <div class="wb-batch-bar-head">
          <span>${esc((wb.filesSelectedCount || "{count} selected").replace("{count}", String(selectedCount)))}</span>
        </div>
        <div class="wb-batch-bar-actions">
          <button type="button" class="btn btn-compact" data-action="files-select-all" ${!hasEntries ? "disabled" : ""}>${esc(wb.filesSelectAll || "Select All")}</button>
          <button type="button" class="btn btn-compact" data-action="files-select-clear" ${selectedCount === 0 ? "disabled" : ""}>${esc(wb.filesSelectClear || "Clear")}</button>
          ${
            state.activeDetail?.canReply
              ? `<button type="button" class="btn btn-compact" data-action="files-batch-cite" ${selectedCount === 0 ? "disabled" : ""}>${esc(wb.filesCiteSelected || "Cite")}</button>`
              : ""
          }
          ${
            canWrite
              ? `<button type="button" class="btn btn-danger btn-compact" data-action="files-delete-selected" ${selectedCount === 0 ? "disabled" : ""}>${esc(
                  (wb.filesDeleteBtn || "Delete ({count})").replace("{count}", String(selectedCount))
                )}</button>`
              : ""
          }
          <button type="button" class="btn btn-compact" data-action="files-toggle-select-mode">${esc(wb.filesSelectDone || "Done")}</button>
        </div>
      </div>
    `
    : "";

  return `
    <div class="wb-toolbar wb-files-toolbar">
      <div class="wb-files-path-group">
        ${
          state.filesSub
            ? `<button type="button" class="btn btn-icon btn-compact" data-action="files-go-up" title="${esc(wb.filesUp || "Up")}" aria-label="${esc(wb.filesUp || "Up")}">${ICONS.arrowUp}</button>`
            : ""
        }
        <span class="wb-path-crumb" title="${esc(state.filesCwd)}">${esc(crumb)}</span>
      </div>
      <div class="wb-toolbar-actions">
        <button
          type="button"
          class="btn btn-icon btn-compact${state.filesCreatingKind === "file" ? " is-active" : ""}"
          data-action="files-start-create-file"
          title="${esc(canWrite ? wb.filesNewFile || "New File" : readOnlyTitle)}"
          aria-label="${esc(wb.filesNewFile || "New File")}"
          ${!canCreateHere ? "disabled" : ""}
        >${ICONS.filePlus}</button>
        <button
          type="button"
          class="btn btn-icon btn-compact${state.filesCreatingKind === "dir" ? " is-active" : ""}"
          data-action="files-start-create-dir"
          title="${esc(canWrite ? wb.filesNewFolder || "New Folder" : readOnlyTitle)}"
          aria-label="${esc(wb.filesNewFolder || "New Folder")}"
          ${!canCreateHere ? "disabled" : ""}
        >${ICONS.folderPlus}</button>
        <button
          type="button"
          class="btn btn-icon btn-compact${selectMode ? " is-active" : ""}"
          data-action="files-toggle-select-mode"
          title="${esc(selectMode ? wb.filesSelectDone || "Done" : wb.filesSelect || "Select")}"
          aria-label="${esc(selectMode ? wb.filesSelectDone || "Done" : wb.filesSelect || "Select")}"
          ${!selectMode && !hasEntries ? "disabled" : ""}
        >${ICONS.checkSquare}</button>
        <button
          type="button"
          id="wb-files-refresh-btn"
          class="btn btn-icon btn-compact wb-refresh-btn${isSpinning ? " is-spinning" : ""}"
          data-action="files-refresh"
          title="${esc(wb.filesRefresh || "Refresh")}"
          aria-label="${esc(wb.filesRefresh || "Refresh")}"
        >${ICONS.refresh}</button>
      </div>
    </div>
    ${createRowHtml}
    <div class="wb-scroll">${listHtml}</div>
    ${batchBarHtml}
  `;
}

function renderRightDiffMarkup() {
  const wb = wbCopy();
  const d = state.diffData;
  let body = "";
  if (state.diffLoading) {
    body = renderRightListSkeletonMarkup(5);
  } else if (state.diffError) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(state.diffError)}</div></div>`;
  } else if (!d || !d.isGit) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(wb.diffNotGit || "Not a Git repo")}</div></div>`;
  } else if ((d.files || []).length === 0 && !d.unstaged && !d.staged) {
    body = `<div class="empty-state"><div class="empty-hint">${esc(wb.diffClean || "Clean")}</div></div>`;
  } else {
    const filesHtml = (d.files || [])
      .map(
        (f) => `
          <button type="button" class="wb-file-row" data-action="diff-open-file" data-rel="${esc(f.path)}">
            <span class="wb-file-left">
              <span class="wb-git-badge">${esc(f.code)}</span>
              <span class="wb-file-name">${esc(f.path)}</span>
            </span>
          </button>
        `
      )
      .join("");
    const truncationNotice =
      d.filesTruncated || d.truncated
        ? `<div class="empty-hint" style="padding:6px 10px;font-size:13px;border-bottom:1px solid var(--border);">${
            d.filesTruncated ? `Showing ${(d.files || []).length} of ${d.totalFiles || (d.files || []).length} changed files. ` : ""
          }${d.truncated ? "Diff output truncated." : ""}</div>`
        : "";
    body = `
      <div class="wb-scroll">
        ${truncationNotice}
        <div class="wb-file-list">${filesHtml}</div>
        ${
          d.staged
            ? `<div class="wb-diff-section">
                <div class="wb-diff-title">${esc(wb.diffStaged || "Staged")}</div>
                <pre class="tool-detail-pre is-diff"><code>${renderDiffLines(d.staged)}</code></pre>
              </div>`
            : ""
        }
        ${
          d.unstaged
            ? `<div class="wb-diff-section">
                <div class="wb-diff-title">${esc(wb.diffUnstaged || "Working Tree")}</div>
                <pre class="tool-detail-pre is-diff"><code>${renderDiffLines(d.unstaged)}</code></pre>
              </div>`
            : ""
        }
      </div>
    `;
  }
  return `
    <div class="wb-toolbar">
      <span class="wb-path-crumb">${esc(shortPath(state.diffCwd || getActiveWorkspaceCwd()) || "Git")}</span>
      <div class="wb-toolbar-actions">
        <button type="button" class="btn btn-icon btn-compact" data-action="diff-refresh" title="${esc(wb.diffRefresh || "Refresh")}" aria-label="${esc(wb.diffRefresh || "Refresh")}">${ICONS.refresh}</button>
      </div>
    </div>
    ${body}
  `;
}

function renderShellOutputMarkup(shellId) {
  const chunks = state.shellChunksById.get(shellId) || [];
  const lines = buildTerminalVisualLines(chunks);
  return lines
    .map((line, idx) => {
      const cls =
        line.stream === "input"
          ? "shell-line-input"
          : line.stream === "stderr"
          ? "shell-line-stderr"
          : line.stream === "meta"
          ? "shell-line-meta"
          : "";
      const html = line.stream === "stdout" || line.stream === "stderr" ? renderAnsiHtml(line.data) : esc(line.data);
      const needsBreak = !line.data.endsWith("\n") && idx < lines.length - 1 ? "\n" : "";
      const body = `${html}${needsBreak}`;
      return cls ? `<span class="${cls}">${body}</span>` : body;
    })
    .join("");
}

function renderShellLiveMirrorHtml(active) {
  if (!active || active.status !== "running") return "";
  const wb = wbCopy();
  const glyph = active.shellName === "PowerShell" ? ">" : "$";
  const promptLabel = `${shortPath(active.cwd)} ${glyph}`;
  const draft = String(state.shellCmdDraft || "");
  const composing = String(state.shellComposingText || "");
  const pos = Math.max(0, Math.min(draft.length, Number(state.shellCursorPos) || 0));
  const before = draft.slice(0, pos);
  const caretRaw = composing ? "" : pos < draft.length ? draft[pos] : " ";
  const caretText = caretRaw === " " ? "\u00a0" : caretRaw;
  const after = composing ? draft.slice(pos) : draft.slice(pos + (pos < draft.length ? 1 : 0));
  const placeholderHtml =
    !draft && !composing
      ? `<span class="shell-live-placeholder">${esc(wb.shellPlaceholder || "")}</span>`
      : "";
  return `<span class="shell-prompt-badge">${esc(promptLabel)}</span><span class="shell-live-command">${esc(before)}${
    composing ? `<span class="shell-composing">${esc(composing)}</span>` : ""
  }<span class="shell-cursor" aria-hidden="true">${esc(caretText)}</span>${esc(after)}${placeholderHtml}</span>`;
}

function renderShellCompletionsMarkup() {
  const comp = state.shellCompletions;
  if (!comp || !Array.isArray(comp.items) || comp.items.length === 0) return "";
  const buttons = comp.items
    .map(
      (item, idx) => `
        <button
          type="button"
          class="shell-complete-item${idx === comp.selectedIndex ? " is-selected" : ""}"
          data-action="shell-apply-completion"
          data-idx="${idx}"
        >${item.isDir ? ICONS.folder : ICONS.terminal}<span>${esc(item.label || item.text)}</span></button>
      `
    )
    .join("");
  return `<div class="shell-complete-menu" id="shell-complete-menu" role="listbox">${buttons}</div>`;
}

function renderRightShellMarkup() {
  const wb = wbCopy();
  if (!state.capabilities?.shell) {
    return `<div class="empty-state"><div class="empty-hint">${esc(wb.shellDisabled || "Shell disabled")}</div></div>`;
  }
  const active = state.shells.find((s) => s.id === state.activeShellId) || null;
  const tabsHtml = state.shells
    .map(
      (s) => `
        <button type="button" class="shell-tab${s.id === state.activeShellId ? " is-active" : ""}" data-action="shell-select" data-shell-id="${esc(s.id)}" title="${esc(`${s.shellName} · ${s.cwd}`)}">
          <span class="status-dot" style="background:${s.status === "running" ? "var(--ok)" : "var(--muted)"}"></span>
          <span>${esc(s.title || s.shellName)}</span>
        </button>
      `
    )
    .join("");

  if (!active) {
    return `
      <div class="shell-tabs-bar">
        <div class="shell-tabs-list">${tabsHtml}</div>
        <button type="button" class="btn btn-gold btn-compact" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
          ${ICONS.plus}
          <span>${esc(wb.shellNew || "New Shell")}</span>
        </button>
      </div>
      <div class="empty-state">
        <button type="button" class="btn btn-gold" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
          ${ICONS.terminal}
          <span>${esc(wb.shellNew || "New Shell")}</span>
        </button>
      </div>
    `;
  }

  const endedBar =
    active.status !== "running"
      ? `
        <div class="shell-status-bar" role="status">
          <span class="shell-status-text">${esc(wb.shellExited || "Exited")} (${esc(String(active.exitCode ?? 0))})</span>
          <button type="button" class="btn btn-gold btn-compact" data-action="shell-new" ${state.shellLoading ? "disabled" : ""}>
            ${ICONS.plus}
            <span>${esc(wb.shellNew || "New Shell")}</span>
          </button>
        </div>
      `
      : "";

  const liveLineHtml =
    active.status === "running"
      ? `
        <div class="shell-live-line" id="shell-live-line">
          <div class="shell-live-mirror" id="shell-live-mirror">${renderShellLiveMirrorHtml(active)}</div>
          <textarea
            id="shell-cmd-input"
            class="shell-tty-input"
            rows="1"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
            spellcheck="false"
            aria-label="${esc(wb.shellAriaLabel || "Interactive terminal")}"
          >${esc(state.shellCmdDraft)}</textarea>
        </div>
      `
      : "";

  const quickKeysHtml =
    active.status === "running"
      ? `
        <div class="shell-quick-keys" id="shell-quick-keys">
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="tab">Tab</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="esc">Esc</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="up" aria-label="Up">↑</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="down" aria-label="Down">↓</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-c">^C</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-d">^D</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="ctrl-l">^L</button>
          <button type="button" class="shell-quick-key" data-action="shell-quick-key" data-key="paste">${esc(wb.shellPaste || "Paste")}</button>
        </div>
      `
      : "";

  return `
    <div class="shell-screen-wrap">
      <div class="shell-tabs-bar">
        <div class="shell-tabs-list">${tabsHtml}</div>
        <span class="shell-cwd-chip" title="${esc(active.cwd)}">${esc(active.shellName)} · ${esc(shortPath(active.cwd))}</span>
        <div class="wb-toolbar-actions">
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-new" title="${esc(wb.shellNew || "New Shell")}" aria-label="${esc(wb.shellNew || "New Shell")}">${ICONS.plus}</button>
          <button type="button" class="btn btn-compact" data-action="shell-interrupt" title="${esc(wb.shellInterrupt || "Ctrl+C")}">^C</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-clear" title="${esc(wb.shellClear || "Clear")}" aria-label="${esc(wb.shellClear || "Clear")}">${ICONS.eraser}</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-copy" title="${esc(wb.shellCopy || "Copy")}" aria-label="${esc(wb.shellCopy || "Copy")}">${ICONS.copy}</button>
          <button type="button" class="btn btn-icon btn-compact" data-action="shell-close" title="${esc(wb.shellClose || "Close")}" aria-label="${esc(wb.shellClose || "Close")}">${ICONS.trash}</button>
        </div>
      </div>
      ${endedBar}
      <div class="shell-viewport" id="shell-output-view" tabindex="0" role="region" aria-label="${esc(wb.shellAriaLabel || "Interactive terminal")}">
        <div class="shell-output-stream" id="shell-output-stream">${renderShellOutputMarkup(active.id)}</div>
        ${liveLineHtml}
      </div>
      <div id="shell-complete-slot">${renderShellCompletionsMarkup()}</div>
      ${quickKeysHtml}
    </div>
  `;
}

function renderRightPaneMarkup() {
  const wb = wbCopy();
  const bodyHtml =
    state.rightTab === "diff"
      ? renderRightDiffMarkup()
      : state.rightTab === "shell"
      ? renderRightShellMarkup()
      : renderRightFilesMarkup();
  return `
    <div class="right-pane-head hg-hatch">
      <div class="right-tabs" role="tablist">
        <button type="button" class="right-tab-btn${state.rightTab === "files" ? " is-active" : ""}" data-action="set-right-tab" data-tab="files">
          ${ICONS.folder}
          <span>${esc(wb.tabFiles || "Files")}</span>
        </button>
        <button type="button" class="right-tab-btn${state.rightTab === "diff" ? " is-active" : ""}" data-action="set-right-tab" data-tab="diff">
          ${ICONS.gitBranch}
          <span>${esc(wb.tabDiff || "Diff")}</span>
        </button>
        <button type="button" class="right-tab-btn${state.rightTab === "shell" ? " is-active" : ""}" data-action="set-right-tab" data-tab="shell">
          ${ICONS.terminal}
          <span>${esc(wb.tabShell || "Shell")}</span>
        </button>
      </div>
      <button type="button" class="btn btn-icon btn-compact" data-action="toggle-right-panel" aria-label="${esc(wb.toolsClose || "Close")}">${ICONS.close}</button>
    </div>
    <div class="right-pane-body">${bodyHtml}</div>
  `;
}

function bindRightPanePostRender() {
  const vp = document.getElementById("shell-output-view");
  if (vp) {
    vp.scrollTop = vp.scrollHeight;
    if (vp.dataset.shellViewportBound !== "1") {
      vp.dataset.shellViewportBound = "1";
      let downX = 0;
      let downY = 0;
      vp.addEventListener("pointerdown", (ev) => {
        downX = ev.clientX || 0;
        downY = ev.clientY || 0;
      });
      vp.addEventListener("click", (ev) => {
        if (ev.target.closest?.("[data-action]")) return;
        const moved = Math.hypot((ev.clientX || 0) - downX, (ev.clientY || 0) - downY);
        const sel = String(window.getSelection?.()?.toString() || "");
        if (moved <= 5 && !sel) {
          focusShellTerminalInput();
        }
      });
      vp.addEventListener("keydown", (ev) => {
        if (ev.target === vp && ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          focusShellTerminalInput();
        }
      });
    }
  }
  const ttyInput = document.getElementById("shell-cmd-input");
  if (ttyInput && ttyInput.dataset.ttyBound !== "1") {
    ttyInput.dataset.ttyBound = "1";
    ttyInput.addEventListener("compositionstart", () => {
      ttyInput.dataset.composing = "1";
    });
    ttyInput.addEventListener("compositionupdate", (ev) => {
      state.shellComposingText = String(ev.data || "");
      patchShellLiveLineOnly();
    });
    ttyInput.addEventListener("compositionend", () => {
      delete ttyInput.dataset.composing;
      state.shellComposingText = "";
      syncShellDraftFromElement(ttyInput);
    });
    ttyInput.addEventListener("paste", (ev) => {
      const clip = ev.clipboardData?.getData("text/plain");
      if (clip && clip.includes("\n")) {
        ev.preventDefault();
        insertTextAtShellCursor(clip);
      } else {
        setTimeout(() => syncShellDraftFromElement(ttyInput), 0);
      }
    });
    ttyInput.addEventListener("keyup", (ev) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) {
        syncShellDraftFromElement(ttyInput, { keepCompletions: true });
      }
    });
  }
  const quickBar = document.getElementById("shell-quick-keys");
  if (quickBar && quickBar.dataset.qkBound !== "1") {
    quickBar.dataset.qkBound = "1";
    quickBar.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
    });
  }
  const svgImg = document.querySelector(".wb-svg-img");
  if (svgImg && svgImg.dataset.errBound !== "1") {
    svgImg.dataset.errBound = "1";
    svgImg.addEventListener("error", () => {
      const wrap = svgImg.closest(".wb-svg-wrap");
      if (wrap) {
        wrap.innerHTML = `<div class="empty-hint">${esc(wbCopy().svgError || "Invalid SVG markup")}</div>`;
      }
    });
  }
  const editorInput = document.getElementById("file-editor-input");
  if (editorInput) {
    const editorEl = editorInput.closest(".wb-code-editor");
    const gutterEl = editorEl?.querySelector(".wb-code-gutter");
    if (gutterEl && !gutterEl.dataset.lineCount && workspaceKitMod) {
      gutterEl.dataset.lineCount = String(workspaceKitMod.countCodeLines(editorInput.value));
    }
    if (editorInput.dataset.editorBound !== "1") {
      editorInput.dataset.editorBound = "1";
      editorInput.addEventListener("scroll", () => {
        syncCodeEditorScroll(editorInput);
      });
      editorInput.addEventListener("compositionstart", () => {
        editorInput.dataset.composing = "1";
      });
      editorInput.addEventListener("compositionend", () => {
        delete editorInput.dataset.composing;
        state.fileDraft = editorInput.value;
        syncCodeEditorPresentation(editorInput, { immediate: true });
        syncCodeEditorDirtyCrumb();
      });
    }
    syncCodeEditorScroll(editorInput);
  }
  if (state.openFileHighlight?.line > 0) {
    scrollHighlightedFileLineIntoView();
  } else if (state.pendingRightScroll && state.rightTab === "files") {
    const scrollEl = getRightPaneScrollEl();
    if (scrollEl) {
      const pending = state.pendingRightScroll;
      state.pendingRightScroll = null;
      scrollEl.scrollTop = Math.max(0, Number(pending.top || 0));
      scrollEl.scrollLeft = Math.max(0, Number(pending.left || 0));
    }
  }
  const rightScrollEl = getRightPaneScrollEl();
  if (rightScrollEl && rightScrollEl.dataset.ctxScrollBound !== "1" && state.rightTab === "files") {
    rightScrollEl.dataset.ctxScrollBound = "1";
    rightScrollEl.addEventListener(
      "scroll",
      () => {
        clearTimeout(rightScrollPersistTimer);
        rightScrollPersistTimer = setTimeout(() => {
          persistActiveRightWorkspaceState();
        }, 100);
      },
      { passive: true }
    );
  }
}

function patchRightPane() {
  if (state.rightTab === "files") {
    const curScroll = getRightPaneScrollEl();
    if (curScroll && !state.pendingRightScroll) {
      persistActiveRightWorkspaceState();
    }
  }
  const pane = document.getElementById("right-pane-region");
  if (!pane) return;
  pane.innerHTML = renderRightPaneMarkup();
  bindRightPanePostRender();
}

function patchShellViewportOnly() {
  const vp = document.getElementById("shell-output-view");
  const streamEl = document.getElementById("shell-output-stream");
  if (!vp || !streamEl || !state.activeShellId) {
    patchRightPane();
    return;
  }
  const nearBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight < 60;
  streamEl.innerHTML = renderShellOutputMarkup(state.activeShellId);
  patchShellLiveLineOnly({ skipScroll: true });
  if (nearBottom) vp.scrollTop = vp.scrollHeight;
}

function patchShellLiveLineOnly({ skipScroll = false } = {}) {
  const active = getActiveShell();
  const mirrorEl = document.getElementById("shell-live-mirror");
  if (mirrorEl && active) {
    mirrorEl.innerHTML = renderShellLiveMirrorHtml(active);
  }
  const compSlot = document.getElementById("shell-complete-slot");
  if (compSlot) {
    compSlot.innerHTML = renderShellCompletionsMarkup();
  }
  if (!skipScroll) {
    const vp = document.getElementById("shell-output-view");
    if (vp) vp.scrollTop = vp.scrollHeight;
  }
}

function autoResizeComposer(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  if (state.openCombo === "composer-model" || state.openCombo === "skills") {
    positionComposerPopovers();
  }
}

function updateScrollBottomPill() {
  const tl = document.getElementById("timeline-region");
  const pill = document.getElementById("scroll-bottom-pill");
  if (!tl || !pill) return;
  const dist = tl.scrollHeight - tl.scrollTop - tl.clientHeight;
  pill.hidden = state.stickyBottom || dist < STICKY_BOTTOM_THRESHOLD;
}

function scrollTimelineToBottom({ persist = true } = {}) {
  const tl = document.getElementById("timeline-region");
  if (!tl) return;
  tl.scrollTop = tl.scrollHeight;
  if (typeof tl.__setLastTop === "function") tl.__setLastTop(tl.scrollTop);
  state.stickyBottom = true;
  const pill = document.getElementById("scroll-bottom-pill");
  if (pill) pill.hidden = true;
  if (persist && state.selectedId) {
    persistSessionReadingAnchor(state.selectedId, {
      scrollTop: tl.scrollTop,
      stickyBottom: true,
      anchorKey: "",
      anchorOffset: 0,
    });
  }
}

function bindTimelineScrollTracker() {
  const tl = document.getElementById("timeline-region");
  if (!tl || tl.dataset.scrollBound === "1") return;
  tl.dataset.scrollBound = "1";
  let lastTop = tl.scrollTop;
  tl.__setLastTop = (v) => {
    lastTop = Number(v) || 0;
  };
  const maybeLoadOlder = (scrolledUp) => {
    const detail = state.activeDetail;
    if (
      scrolledUp &&
      tl.scrollTop <= 160 &&
      detail &&
      detail.id === state.selectedId &&
      detail.hasOlder &&
      Number(detail.oldestSeq || 1) > 1 &&
      state.loadingOlderFor !== detail.id &&
      state.olderErrorFor !== detail.id
    ) {
      void loadOlderTurns(detail.id);
    }
  };
  tl.addEventListener(
    "scroll",
    () => {
      const curTop = tl.scrollTop;
      const dist = tl.scrollHeight - curTop - tl.clientHeight;
      if (dist < STICKY_BOTTOM_THRESHOLD) {
        state.stickyBottom = true;
      } else if (curTop < lastTop - 1) {
        state.stickyBottom = false;
      }
      const scrolledUp = curTop < lastTop - 1;
      lastTop = curTop;
      updateScrollBottomPill();
      if (state.selectedId && hasRenderedTimelineItems(tl, state.selectedId)) {
        const snapshotAnchor = captureTimelineReadingAnchor(tl, { stickyBottom: state.stickyBottom });
        putDetailCache(state.selectedId, snapshotAnchor);
        clearTimeout(anchorPersistTimer);
        anchorPersistTimer = setTimeout(() => {
          captureAndPersistActiveTimelineAnchor();
        }, 120);
      }
      maybeLoadOlder(scrolledUp);
    },
    { passive: true }
  );
  tl.addEventListener(
    "wheel",
    (e) => {
      if (e.deltaY < 0 && tl.scrollTop <= 2) {
        state.stickyBottom = false;
        maybeLoadOlder(true);
      }
    },
    { passive: true }
  );
}

function bindPaneResizers() {
  const bodyEl = document.querySelector(".cockpit-body");
  if (!bodyEl) return;
  applyEffectivePaneWidths();

  for (const handle of bodyEl.querySelectorAll(".pane-resizer")) {
    if (handle.dataset.bound === "1") continue;
    handle.dataset.bound = "1";
    const side = handle.dataset.resizer;

    handle.addEventListener("dblclick", () => {
      if (side === "left") {
        state.leftWidth = null;
        localStorage.removeItem(LEFT_W_STORAGE_KEY);
      } else {
        state.rightWidth = null;
        localStorage.removeItem(RIGHT_W_STORAGE_KEY);
      }
      applyEffectivePaneWidths();
      if (state.openCombo || state.ringPopoverOpen) positionComposerPopovers();
    });

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add("is-dragging");
      const startX = e.clientX;
      const { left: effLeft, right: effRight, bounds } = getEffectivePaneWidths();
      const startW = side === "left" ? effLeft : effRight;
      const vw = window.innerWidth || 1440;

      const maxLeft =
        state.rightPanelOpen && !bounds.rightIsOverlay
          ? Math.max(bounds.leftMin, Math.min(bounds.leftMax, vw - effRight - PANE_RESIZER_W * 2 - bounds.minCenter))
          : Math.max(bounds.leftMin, Math.min(bounds.leftMax, vw - PANE_RESIZER_W - bounds.minCenter));
      const maxRight =
        !state.pcSidebarCollapsed && !bounds.rightIsOverlay
          ? Math.max(bounds.rightMin, Math.min(bounds.rightMax, vw - effLeft - PANE_RESIZER_W * 2 - bounds.minCenter))
          : Math.max(bounds.rightMin, Math.min(bounds.rightMax, vw - PANE_RESIZER_W - bounds.minCenter));
      const snapTargets = collectPaneSnapTargets({ side, vw, bounds, effLeft, effRight, maxLeft, maxRight });
      const oppositeHandle = bodyEl.querySelector(side === "left" ? ".pane-resizer-right" : ".pane-resizer-left");

      const onMove = (ev) => {
        const delta = ev.clientX - startX;
        const rawW =
          side === "left"
            ? Math.max(bounds.leftMin, Math.min(maxLeft, Math.round(startW + delta)))
            : Math.max(bounds.rightMin, Math.min(maxRight, Math.round(startW - delta)));
        const snapHit = findPaneSnapHit(rawW, snapTargets, { bypass: Boolean(ev.altKey) });
        const finalW = snapHit ? snapHit.width : rawW;

        if (side === "left") {
          state.leftWidth = finalW;
          bodyEl.style.setProperty("--left-w", `${state.leftWidth}px`);
          syncPaneDensityClasses(bodyEl, state.leftWidth, effRight, bounds);
        } else {
          state.rightWidth = finalW;
          bodyEl.style.setProperty("--right-w", `${state.rightWidth}px`);
          syncPaneDensityClasses(bodyEl, effLeft, state.rightWidth, bounds);
        }
        handle.classList.toggle("is-snapped", Boolean(snapHit));
        if (oppositeHandle) {
          oppositeHandle.classList.toggle("is-sync-match", Boolean(snapHit?.symmetric));
        }
        if (snapHit) {
          showPaneSnapGuide(snapHit.guideX);
        } else {
          hidePaneSnapGuide();
        }
        if (state.openCombo || state.ringPopoverOpen) positionComposerPopovers();
      };

      const cleanup = (ev) => {
        handle.classList.remove("is-dragging", "is-snapped");
        if (oppositeHandle) oppositeHandle.classList.remove("is-sync-match");
        hidePaneSnapGuide();
        try {
          if (ev?.pointerId != null) handle.releasePointerCapture?.(ev.pointerId);
        } catch {}
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        window.removeEventListener("blur", cleanup);
        if (side === "left" && state.leftWidth !== null) {
          localStorage.setItem(LEFT_W_STORAGE_KEY, String(state.leftWidth));
        }
        if (side === "right" && state.rightWidth !== null) {
          localStorage.setItem(RIGHT_W_STORAGE_KEY, String(state.rightWidth));
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
      window.addEventListener("blur", cleanup);
    });
  }
}

function hideQuotePill() {
  state.quoteText = "";
  const pill = document.getElementById("quote-float-btn");
  if (pill) pill.hidden = true;
}

function updateQuotePillFromSelection() {
  const pill = document.getElementById("quote-float-btn");
  const tl = document.getElementById("timeline-region");
  if (!pill || !tl || !state.activeDetail?.canReply || !state.capabilities?.agents) {
    hideQuotePill();
    return;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideQuotePill();
    return;
  }
  const text = String(sel.toString() || "").trim();
  if (text.length < 2) {
    hideQuotePill();
    return;
  }
  const range = sel.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const hostEl = common.nodeType === 1 ? common : common.parentElement;
  if (!hostEl || !tl.contains(hostEl) || hostEl.closest("button, input, textarea")) {
    hideQuotePill();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    hideQuotePill();
    return;
  }
  state.quoteText = text.slice(0, 1200);
  pill.hidden = false;
  const halfW = Math.max(72, Math.ceil((pill.offsetWidth || 120) / 2) + 10);
  const minTop = isPhoneViewport() ? 58 : 108;
  const left = Math.max(halfW, Math.min(window.innerWidth - halfW, rect.left + rect.width / 2));
  const top = Math.max(minTop, rect.top - 8);
  pill.style.left = `${Math.round(left)}px`;
  pill.style.top = `${Math.round(top)}px`;
}

function bindSelectionQuoteEngine() {
  const schedule = () => {
    clearTimeout(quoteDebounceTimer);
    quoteDebounceTimer = setTimeout(updateQuotePillFromSelection, 90);
  };
  document.addEventListener("mouseup", schedule);
  document.addEventListener("selectionchange", schedule);
}

function appendToComposerDraft(snippet) {
  if (!state.activeDetail) return;
  const sid = state.activeDetail.id;
  const prev = state.draftBySession.get(sid) || "";
  const sep = prev && !prev.endsWith("\n") ? "\n\n" : "";
  const next = `${prev}${sep}${snippet}`;
  state.draftBySession.set(sid, next);
  const input = document.getElementById("composer-input");
  if (input) {
    input.value = next;
    autoResizeComposer(input);
    input.focus();
    input.selectionStart = input.selectionEnd = next.length;
  }
  patchComposerSendButton();
}

function renderBatchBarMarkup() {
  if (!state.batchMode) return "";
  const cnt = state.selectedBatchIds.size;
  const cntText = (UI_COPY.session.batchSelectedCount || "{count} selected").replace("{count}", String(cnt));
  return `
    <div class="batch-action-bar" id="batch-bar-region">
      <div class="batch-bar-head">
        <span>${esc(cntText)}</span>
      </div>
      <div class="batch-bar-actions">
        <button type="button" class="btn btn-compact" data-action="batch-select-all">${esc(UI_COPY.session.batchSelectAll || "Select visible")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-clear" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchClearSel || "Clear")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-copy-links" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchCopyLinks || "Copy Links")}</button>
        <button type="button" class="btn btn-compact" data-action="batch-copy-summary" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchCopySummary || "Copy Summary")}</button>
        <button type="button" class="btn btn-danger btn-compact" data-action="batch-hide" ${cnt === 0 ? "disabled" : ""}>${esc(UI_COPY.session.batchHide || "Hide")}</button>
      </div>
    </div>
  `;
}

function patchSessionListOnly({ force = false } = {}) {
  if (!force && isLeftListRefreshFrozen()) {
    state.pendingListPatch = true;
    return;
  }
  state.pendingListPatch = false;
  const listEl = document.getElementById("session-list-region");
  const countEl = document.getElementById("session-count-region");
  if (listEl) {
    const nextHtml = renderSessionListMarkup();
    const nextSig = hashTextFnv1a(nextHtml);
    if (force || listEl.dataset.listSig !== nextSig) {
      const prevTop = listEl.scrollTop;
      listEl.innerHTML = nextHtml;
      listEl.dataset.listSig = nextSig;
      listEl.scrollTop = prevTop;
      bindSessionListSentinelObserver(listEl);
    }
  }
  if (countEl) {
    const nextCount = getSessionCountLabel();
    if (countEl.textContent !== nextCount) countEl.textContent = nextCount;
  }
  const batchEl = document.getElementById("batch-bar-region");
  if (batchEl && state.batchMode) {
    batchEl.outerHTML = renderBatchBarMarkup();
  }
}

function hasActiveSelectionInside(el) {
  if (!el) return false;
  try {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    return el.contains(range.commonAncestorContainer);
  } catch {
    return false;
  }
}

function htmlToElement(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = String(html || "").trim();
  return tpl.content.firstElementChild;
}

function patchProseChildrenIncremental(curProse, nextProse) {
  const curKids = Array.from(curProse.children);
  const nextKids = Array.from(nextProse.children);
  const minLen = Math.min(curKids.length, nextKids.length);
  for (let i = 0; i < minLen; i += 1) {
    if (curKids[i].outerHTML !== nextKids[i].outerHTML) {
      curKids[i].replaceWith(nextKids[i].cloneNode(true));
    }
  }
  for (let i = minLen; i < nextKids.length; i += 1) {
    curProse.appendChild(nextKids[i].cloneNode(true));
  }
  for (let i = curKids.length - 1; i >= nextKids.length; i -= 1) {
    curKids[i].remove();
  }
}

function patchStepContainerChildren(curContainer, nextContainer) {
  const curByKey = new Map();
  for (const child of Array.from(curContainer.children)) {
    const sk = child.dataset?.stepKey || "";
    if (sk) curByKey.set(sk, child);
  }
  const nextChildren = Array.from(nextContainer.children);
  const keepKeys = new Set(nextChildren.map((c) => c.dataset?.stepKey || "").filter(Boolean));
  for (const child of Array.from(curContainer.children)) {
    const sk = child.dataset?.stepKey || "";
    if (!sk || !keepKeys.has(sk)) {
      child.remove();
    }
  }
  for (let i = 0; i < nextChildren.length; i += 1) {
    const nextStepEl = nextChildren[i];
    const sk = nextStepEl.dataset?.stepKey || "";
    const curStepEl = sk ? curByKey.get(sk) : null;
    if (!curStepEl) {
      const refNode = curContainer.children[i] || null;
      curContainer.insertBefore(nextStepEl, refNode);
    } else if (curStepEl.outerHTML !== nextStepEl.outerHTML && !hasActiveSelectionInside(curStepEl)) {
      curStepEl.replaceWith(nextStepEl);
    }
  }
}

function patchProcessGroupInPlace(existingEl, detailId, item, idx) {
  const nextEl = htmlToElement(renderProcessGroupMarkup(detailId, item, idx));
  if (!nextEl) return;
  existingEl.className = nextEl.className;
  existingEl.dataset.settled = nextEl.dataset.settled || "0";
  existingEl.dataset.groupKey = nextEl.dataset.groupKey || "";

  const curHead = existingEl.querySelector(":scope > .process-header");
  const nextHead = nextEl.querySelector(":scope > .process-header");
  if (curHead && nextHead && curHead.outerHTML !== nextHead.outerHTML) {
    curHead.replaceWith(nextHead);
  }

  const nextStrip = nextEl.querySelector(":scope > .process-collab-strip");
  const curStrip = existingEl.querySelector(":scope > .process-collab-strip");
  if (!nextStrip) {
    if (curStrip) curStrip.remove();
  } else if (!curStrip) {
    const headNow = existingEl.querySelector(":scope > .process-header");
    if (headNow) headNow.insertAdjacentElement("afterend", nextStrip);
    else existingEl.prepend(nextStrip);
  } else {
    patchStepContainerChildren(curStrip, nextStrip);
  }

  const nextSteps = nextEl.querySelector(":scope > .process-steps");
  const curSteps = existingEl.querySelector(":scope > .process-steps");
  if (!nextSteps) {
    if (curSteps) curSteps.remove();
    return;
  }
  if (!curSteps) {
    existingEl.appendChild(nextSteps);
    return;
  }

  patchStepContainerChildren(curSteps, nextSteps);
}

function syncTimelineAskCard(inner, detail) {
  if (!inner) return;
  const curCard = inner.querySelector(":scope > .ask-question-card");
  const nextHtml = buildAskCardMarkupForDetail(detail);
  if (!nextHtml) {
    if (curCard) curCard.remove();
    return;
  }
  const nextCard = htmlToElement(nextHtml);
  if (!nextCard) {
    if (curCard) curCard.remove();
    return;
  }
  if (curCard) {
    if (curCard.outerHTML !== nextCard.outerHTML) {
      curCard.replaceWith(nextCard);
    }
    return;
  }
  const runningBar = inner.querySelector(":scope > .timeline-running-bar");
  inner.insertBefore(nextCard, runningBar || null);
}

function syncTimelineRunningBar(inner, detail) {
  if (!inner) return;
  const curBar = inner.querySelector(":scope > .timeline-running-bar");
  const info = resolveRunningPhaseInfo(detail, { UI_COPY });
  if (!info) {
    if (curBar) curBar.remove();
    return;
  }
  if (!curBar) {
    inner.insertAdjacentHTML("beforeend", renderTimelineRunningBarMarkup(detail, { UI_COPY }));
    return;
  }
  if (
    curBar.dataset.phase !== info.phase ||
    (curBar.dataset.tool || "") !== info.toolName ||
    curBar.querySelector(".timeline-running-label")?.textContent !== info.label
  ) {
    curBar.dataset.phase = info.phase;
    curBar.dataset.tool = info.toolName;
    const labelEl = curBar.querySelector(".timeline-running-label");
    if (labelEl) {
      labelEl.textContent = info.label;
    }
    const toolEl = curBar.querySelector(".timeline-running-tool");
    if (info.toolName) {
      if (toolEl) {
        toolEl.textContent = info.toolName;
      } else {
        const span = document.createElement("span");
        span.className = "timeline-running-tool";
        span.textContent = info.toolName;
        curBar.appendChild(span);
      }
    } else if (toolEl) {
      toolEl.remove();
    }
  }
}

function patchTimelineIncremental(timelineEl, detail, { forceTimeline = false } = {}) {
  const items = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const inner = timelineEl.querySelector(".timeline-inner");
  if (
    forceTimeline ||
    !inner ||
    inner.dataset.sessionId !== detail.id ||
    items.length === 0
  ) {
    const wasSticky = state.stickyBottom;
    const preAnchor =
      !wasSticky && inner && inner.dataset.sessionId === detail.id
        ? captureTimelineReadingAnchor(timelineEl, { stickyBottom: false })
        : !wasSticky
        ? getSessionReadingAnchor(detail.id)
        : null;
    timelineEl.innerHTML = renderTimelineMarkup(detail);
    timelineEl.dataset.renderedSig = computeTimelineSignature(detail);
    timelineEl.dataset.turnsSig = computeTurnsSignature(detail);
    if (wasSticky) {
      timelineEl.scrollTop = timelineEl.scrollHeight;
    } else if (preAnchor) {
      restoreTimelineReadingPosition(timelineEl, preAnchor);
    }
    if (typeof timelineEl.__setLastTop === "function") timelineEl.__setLastTop(timelineEl.scrollTop);
    updateScrollBottomPill();
    return;
  }

  const shouldFollow = Boolean(state.stickyBottom);
  const prePatchAnchor = !shouldFollow ? captureTimelineReadingAnchor(timelineEl, { stickyBottom: false }) : null;

  patchTimelineHistoryBar();
  inner.dataset.oldestSeq = String(detail.oldestSeq ?? 1);

  const existingBySeq = new Map();
  const validSeqs = new Set(items.map((it) => String(it?.seq ?? "")).filter(Boolean));
  for (const child of Array.from(inner.children)) {
    if (
      !child.dataset ||
      child.id === "timeline-history-bar" ||
      child.classList.contains("timeline-running-bar") ||
      child.classList.contains("ask-question-card")
    ) {
      continue;
    }
    const seq = child.dataset.turnSeq || "";
    if (!seq || !validSeqs.has(seq)) {
      child.remove();
    } else {
      existingBySeq.set(seq, child);
    }
  }

  const matchesItemKind = (el, kind) => {
    if (!el) return false;
    if (kind === "user") return el.classList.contains("turn-user");
    if (kind === "assistant") return el.classList.contains("turn-assistant");
    if (kind === "process_group" || kind === "tool_group") return el.classList.contains("process-group");
    return true;
  };

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!item) continue;
    const seqStr = String(item.seq ?? "");
    let existingEl = seqStr ? existingBySeq.get(seqStr) : null;
    const anchorEl = inner.querySelector(":scope > .ask-question-card") || inner.querySelector(":scope > .timeline-running-bar");

    if (existingEl && !matchesItemKind(existingEl, item.kind)) {
      const created = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
      if (created) {
        existingEl.replaceWith(created);
        if (seqStr) existingBySeq.set(seqStr, created);
      } else {
        existingEl.remove();
        if (seqStr) existingBySeq.delete(seqStr);
      }
      continue;
    }

    if (!existingEl) {
      const created = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
      if (created) {
        let insertBeforeEl = anchorEl || null;
        for (let nextIdx = idx + 1; nextIdx < items.length; nextIdx += 1) {
          const nextSeq = String(items[nextIdx]?.seq ?? "");
          const nextNode = nextSeq ? existingBySeq.get(nextSeq) : null;
          if (nextNode && nextNode.parentNode === inner) {
            insertBeforeEl = nextNode;
            break;
          }
        }
        inner.insertBefore(created, insertBeforeEl);
        if (seqStr) existingBySeq.set(seqStr, created);
      }
      continue;
    }

    if (item.kind === "assistant") {
      if (hasActiveSelectionInside(existingEl)) {
        pendingSelectionDeltaDetail = detail;
        continue;
      }
      const isStreamingTail = Boolean(
        detail.status === "running" && !item.isStageReply && idx === items.length - 1
      );
      existingEl.classList.toggle("is-streaming", isStreamingTail);
      existingEl.classList.toggle("is-stage", Boolean(item.isStageReply));

      const nextMdHtml = renderTurnMarkdownCached(detail.id, item);
      const nextSig = String(hashTextFnv1a(nextMdHtml));
      if (existingEl.dataset.mdSig !== nextSig) {
        const scratch = document.createElement("div");
        scratch.innerHTML = nextMdHtml;
        const nextProse = scratch.querySelector(".md-prose");
        const curProse = existingEl.querySelector(".md-prose");
        if (curProse && nextProse) {
          patchProseChildrenIncremental(curProse, nextProse);
        } else {
          const nextArt = htmlToElement(renderSingleTimelineItemMarkup(detail.id, item, idx));
          if (nextArt) existingEl.replaceWith(nextArt);
        }
        const copyBtn = existingEl.querySelector('.turn-foot [data-action="copy-raw"]');
        if (copyBtn) copyBtn.dataset.copy = String(item.text || "");
        existingEl.dataset.mdSig = nextSig;
      }
    } else if (item.kind === "process_group" || item.kind === "tool_group") {
      patchProcessGroupInPlace(existingEl, detail.id, item, idx);
    } else if (item.kind === "user") {
      const bubble = existingEl.querySelector(".turn-user-bubble");
      if (bubble && bubble.textContent !== String(item.text || "") && !hasActiveSelectionInside(existingEl)) {
        bubble.textContent = String(item.text || "");
        const copyBtn = existingEl.querySelector('.turn-foot [data-action="copy-raw"]');
        if (copyBtn) copyBtn.dataset.copy = String(item.text || "");
      }
    }
  }

  syncTimelineAskCard(inner, detail);
  syncTimelineRunningBar(inner, detail);

  timelineEl.dataset.renderedSig = computeTimelineSignature(detail);
  timelineEl.dataset.turnsSig = computeTurnsSignature(detail);

  if (shouldFollow) {
    state.stickyBottom = true;
    const targetTop = timelineEl.scrollHeight;
    if (Math.abs(targetTop - timelineEl.scrollTop - timelineEl.clientHeight) > 24 && typeof timelineEl.scrollTo === "function") {
      timelineEl.scrollTo({ top: targetTop, behavior: "smooth" });
    } else {
      timelineEl.scrollTop = targetTop;
    }
    if (typeof timelineEl.__setLastTop === "function") timelineEl.__setLastTop(targetTop);
    updateScrollBottomPill();
  } else {
    if (prePatchAnchor) {
      restoreTimelineReadingPosition(timelineEl, prePatchAnchor);
      if (typeof timelineEl.__setLastTop === "function") timelineEl.__setLastTop(timelineEl.scrollTop);
    }
    updateScrollBottomPill();
  }
}

if (typeof document !== "undefined" && !document.documentElement.dataset.selDeltaBound) {
  document.documentElement.dataset.selDeltaBound = "1";
  document.addEventListener("selectionchange", () => {
    if (!pendingSelectionDeltaDetail) return;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) {
      const tl = document.getElementById("timeline-region");
      const detail = state.activeDetail;
      pendingSelectionDeltaDetail = null;
      if (tl && detail && tl.querySelector(".timeline-inner")?.dataset.sessionId === detail.id) {
        patchTimelineIncremental(tl, detail);
      }
    }
  });
}

function patchRegionHtmlIfChanged(el, nextHtml) {
  if (!el) return;
  const sig = hashTextFnv1a(nextHtml);
  if (el.dataset.patchSig === sig) return;
  el.innerHTML = nextHtml;
  el.dataset.patchSig = sig;
}

function patchLiveRegions({ timelineChanged = false, forceTimeline = false, forceList = false } = {}) {
  patchSessionListOnly({ force: forceList });
  if (!state.openCombo || state.openCombo === "skills") {
    patchRegionHtmlIfChanged(document.getElementById("filter-combos-region"), renderFilterCombosMarkup());
  }

  const timelineEl = document.getElementById("timeline-region");
  const headerEl = document.getElementById("detail-header-region");
  if (timelineEl && state.activeDetail) {
    const nextSig = computeTimelineSignature(state.activeDetail);
    const nextTurnsSig = computeTurnsSignature(state.activeDetail);
    const prevRenderedSig = timelineEl.dataset.renderedSig || "";
    const prevTurnsSig = timelineEl.dataset.turnsSig || "";
    if (!forceTimeline && !timelineChanged && prevTurnsSig === nextTurnsSig && prevRenderedSig !== nextSig) {
      timelineEl.dataset.renderedSig = nextSig;
      const inner = timelineEl.querySelector(".timeline-inner");
      if (inner) {
        syncTimelineAskCard(inner, state.activeDetail);
        syncTimelineRunningBar(inner, state.activeDetail);
      } else if (state.activeDetail.status === "running" || state.activeDetail.status === "waiting" || prevRenderedSig !== nextSig) {
        patchTimelineIncremental(timelineEl, state.activeDetail, { forceTimeline: true });
      }
    } else if (forceTimeline || timelineChanged || prevRenderedSig !== nextSig) {
      patchTimelineIncremental(timelineEl, state.activeDetail, { forceTimeline });
    }
  }
  if (state.activeDetail) {
    patchRegionHtmlIfChanged(document.getElementById("permission-region"), renderPermissionBannerMarkup(state.activeDetail));
    patchRingWrapOnly();
    patchRegionHtmlIfChanged(document.getElementById("composer-queue-region"), renderQueueBannerMarkup(state.activeDetail));
    patchRegionHtmlIfChanged(document.getElementById("composer-mode-region"), renderComposerModeHintMarkup(state.activeDetail));
    patchRegionHtmlIfChanged(document.getElementById("composer-secret-region"), renderComposerSecretBannerMarkup(state.activeDetail));
  }
  const modelBtnEl = document.querySelector('#composer-form [data-combo="composer-model"]');
  if (modelBtnEl && state.activeDetail && state.openCombo !== "composer-model") {
    const nextSelectorHtml = renderComposerModelSelectorsMarkup(state.activeDetail);
    const nextModelSig = hashTextFnv1a(nextSelectorHtml);
    if (modelBtnEl.dataset.patchSig !== nextModelSig) {
      const tmpModel = document.createElement("div");
      tmpModel.innerHTML = nextSelectorHtml;
      const nextModelBtn = tmpModel.querySelector('[data-combo="composer-model"]');
      if (nextModelBtn) {
        nextModelBtn.dataset.patchSig = nextModelSig;
        modelBtnEl.outerHTML = nextModelBtn.outerHTML;
      }
    }
  }
  if (state.activeDetail?.canReply && !state.sending) {
    const inp = document.getElementById("composer-input");
    if (inp) {
      const nextPh = resolveComposerPlaceholder(state.activeDetail);
      if (inp.placeholder !== nextPh) inp.placeholder = nextPh;
    }
    patchComposerSendButton();
  } else if (state.activeDetail && !state.activeDetail.canReply) {
    const roEl = document.querySelector("#composer-region .readonly-bar");
    if (roEl && state.capabilities?.agents) {
      patchRegionHtmlIfChanged(
        roEl,
        `<span>${esc(UI_COPY.session.readOnlyHint)}</span>${renderComposerStopButtonMarkup(state.activeDetail)}`
      );
    }
  }
  if (headerEl && state.activeDetail) {
    const nextHeaderHtml = renderDetailHeaderInnerMarkup(state.activeDetail);
    const nextHeaderSig = hashTextFnv1a(nextHeaderHtml);
    if (headerEl.dataset.headerSig !== nextHeaderSig) {
      headerEl.innerHTML = nextHeaderHtml;
      headerEl.dataset.headerSig = nextHeaderSig;
    }
  }
}

function renderCreateModelFieldsMarkup() {
  const eng = state.createEngine || "";
  if (!eng) return "";
  const cs = resolveCreateModelState(eng);
  const { cat, models, showEffort } = cs;
  const baseDefaultLabel = UI_COPY.session.modelDefault || "Default";
  const defaultModelDisplay = cat?.defaultModel ? modelDisplayLabel(eng, cat.defaultModel) : "";
  const modelLabel = state.createModel
    ? modelDisplayLabel(eng, state.createModel)
    : state.modelsLoading && models.length === 0 && !defaultModelDisplay
    ? UI_COPY.session.modelLoading || "Loading models..."
    : defaultModelDisplay && defaultModelDisplay !== baseDefaultLabel
    ? `${baseDefaultLabel} · ${defaultModelDisplay}`
    : baseDefaultLabel;
  const effLabel = cs.curEffort
    ? effortDisplayLabel(cs.curEffort)
    : cs.catalogDefaultEff
    ? `${effortDisplayLabel("")} · ${effortDisplayLabel(cs.catalogDefaultEff)}`
    : effortDisplayLabel("");

  return `
    <div class="create-model-grid${showEffort ? "" : " is-single"}">
      <div class="field-group">
        <label class="field-label">${esc(UI_COPY.session.modelLabel || "Model")}</label>
        <div class="combo-wrap is-modal-combo" data-combo-root="create-model">
          <button type="button" class="combo-trigger is-modal-trigger${state.openCombo === "create-model" ? " is-open" : ""}" data-action="toggle-combo" data-combo="create-model">
            <span class="combo-trigger-text"><span>${esc(modelLabel)}</span></span>
            <span class="combo-caret">${ICONS.chevronDown}</span>
          </button>
          ${
            state.openCombo === "create-model"
              ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-model">
                  <div class="create-model-popover-head">
                    <div class="combo-search-wrap">
                      <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(UI_COPY.session.modelSearchPlaceholder || "Search or type model ID...")}" autocomplete="off" />
                    </div>
                    <button type="button" class="btn btn-icon btn-compact create-model-refresh-btn" data-action="refresh-create-models" title="${esc(UI_COPY.session.modelRefresh || "Refresh models")}" aria-label="${esc(UI_COPY.session.modelRefresh || "Refresh models")}" ${state.modelsLoading ? "disabled" : ""}>${ICONS.refresh}</button>
                  </div>
                  <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-model")}</div>
                </div>`
              : ""
          }
        </div>
      </div>
      ${
        showEffort
          ? `<div class="field-group">
              <label class="field-label">${esc(UI_COPY.session.effortLabel || "Reasoning")}</label>
              <div class="combo-wrap is-modal-combo" data-combo-root="create-effort">
                <button type="button" class="combo-trigger is-modal-trigger${state.openCombo === "create-effort" ? " is-open" : ""}" data-action="toggle-combo" data-combo="create-effort">
                  <span class="combo-trigger-text"><span>${esc(effLabel)}</span></span>
                  <span class="combo-caret">${ICONS.chevronDown}</span>
                </button>
                ${
                  state.openCombo === "create-effort"
                    ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-effort">
                        <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-effort")}</div>
                      </div>`
                    : ""
                }
              </div>
            </div>`
          : ""
      }
    </div>
  `;
}

function formatQuotaResetDisplay(rawReset) {
  return formatQuotaResetLocalized(rawReset, UI_COPY);
}

function resolveQuotaBucketFraction(b) {
  if (!b || typeof b !== "object") return null;
  const rawFrac = b.remainingFraction ?? b.remaining_fraction;
  if (rawFrac !== undefined && rawFrac !== null && Number.isFinite(Number(rawFrac))) {
    return Math.max(0, Math.min(1, Number(rawFrac)));
  }
  const rawRemPct = b.remainingPercent ?? b.remainingPct;
  if (rawRemPct !== undefined && rawRemPct !== null && Number.isFinite(Number(rawRemPct))) {
    return Math.max(0, Math.min(1, Number(rawRemPct) / 100));
  }
  const rawUsedPct = b.usedPercent ?? b.usedPct;
  if (rawUsedPct !== undefined && rawUsedPct !== null && Number.isFinite(Number(rawUsedPct))) {
    return Math.max(0, Math.min(1, 1 - Number(rawUsedPct) / 100));
  }
  return null;
}

function renderQuotaBucketBar(label, remainingFraction, resetRaw) {
  const hasVal = remainingFraction !== null && remainingFraction !== undefined && Number.isFinite(Number(remainingFraction));
  const remPct = hasVal ? Math.max(0, Math.min(100, Math.round(Number(remainingFraction) * 100))) : 0;
  const fillCls = !hasVal ? "" : remPct <= 15 ? " is-crit" : remPct <= 35 ? " is-warn" : "";
  const resetStr = formatQuotaResetDisplay(resetRaw);
  const pctLabel = hasVal ? `${remPct}% ${UI_COPY.session.quotaRemaining || "left"}` : "—";
  return `
    <div class="quota-bucket">
      <div class="quota-bucket-meta">
        <span>${esc(label)}${resetStr ? ` · ${esc(UI_COPY.session.quotaResetAt || "Resets")} ${esc(resetStr)}` : ""}</span>
        <span class="quota-bucket-pct">${esc(pctLabel)}</span>
      </div>
      <div class="quota-bar-track"><div class="quota-bar-fill${fillCls}" style="width:${remPct}%"></div></div>
    </div>
  `;
}

function renderQuotaProviderRow(p, s) {
  const isOfficial = p.sourceType === "official";
  const sourceLabel = isOfficial ? s.quotaSourceOfficial || "Official" : s.quotaSourceThirdParty || "3rd-Party";
  const statusLive = p.quotaStatus === "ok" && Boolean(p.quotaText);
  const statusErr = p.quotaStatus === "error";
  const hasBuckets = Array.isArray(p.buckets) && p.buckets.length > 0;
  let statusText = "";
  const liveWord = s.quotaBadgeLive || "LIVE";
  if (statusLive) {
    statusText = hasBuckets
      ? localizePlanType(p.planType, UI_COPY) || liveWord
      : p.quotaText === "Unlimited"
      ? s.quotaUnlimited || "Unlimited"
      : p.quotaText;
  } else if (statusErr) {
    if (p.errorCode === "timeout") {
      statusText = s.quotaProviderProbeTimeout || "Timeout";
    } else if (p.errorCode === "auth_failed" && p.httpStatus) {
      statusText = (s.quotaProviderProbeAuthErr || "Auth failed ({status})").replace("{status}", String(p.httpStatus));
    } else {
      statusText = s.quotaProviderProbeErr || "Probe failed";
    }
  } else {
    statusText = isOfficial
      ? s.quotaProviderSignedInNoQuota || "Signed in · Quota not exposed"
      : s.quotaProviderConfiguredNoQuota || "Configured · Quota not exposed";
  }

  const models = Array.isArray(p.models) ? p.models : [];
  const visibleModels = models.slice(0, 3);
  const extraCount = Math.max(0, (Number(p.modelCount) || models.length) - visibleModels.length);
  const modelsSummary =
    visibleModels.length > 0
      ? `${s.quotaModelsPrefix || "Models"}: ${visibleModels.join(", ")}${extraCount > 0 ? ` (+${extraCount})` : ""}`
      : "";

  const obsParts = [];
  if (p.observedUsage?.totalTokens > 0) {
    obsParts.push(formatTokensCompact(p.observedUsage.totalTokens));
  }
  if (p.observedUsage?.calls > 0) {
    obsParts.push(`${p.observedUsage.calls} ${s.quotaObservedCalls || "calls"}`);
  }
  const obsSummary = obsParts.length > 0 ? `${s.quotaCumulative || "Observed"} ${obsParts.join(" · ")}` : "";

  const metaParts = [p.host || "", modelsSummary, obsSummary].filter(Boolean);
  const providerBuckets =
    Array.isArray(p.buckets) && p.buckets.length > 0
      ? `<div class="quota-provider-buckets">${p.buckets
          .map((b) =>
            renderQuotaBucketBar(
              localizeQuotaBucketLabel(b, UI_COPY),
              resolveQuotaBucketFraction(b),
              b.resetAt || b.resetTime
            )
          )
          .join("")}</div>`
      : "";

  return `
    <div class="quota-provider-item">
      <div class="quota-provider-head">
        <div class="quota-provider-title">
          <span class="quota-source-pill ${isOfficial ? "is-official" : "is-third-party"}">${esc(sourceLabel)}</span>
          <span class="quota-provider-name" title="${esc(p.name || p.id)}">${esc(p.name || p.id)}</span>
          ${p.isDefault ? `<span class="quota-default-pill">${esc(s.quotaDefaultTag || "Default")}</span>` : ""}
        </div>
        <span class="quota-provider-status${statusLive ? " is-live" : statusErr ? " is-err" : ""}">${esc(statusText)}</span>
      </div>
      ${metaParts.length > 0 ? `<div class="quota-provider-meta" title="${esc(metaParts.join(" · "))}">${esc(metaParts.join(" · "))}</div>` : ""}
      ${providerBuckets}
    </div>
  `;
}

function renderQuotaModalMarkup() {
  const s = UI_COPY.session;
  let contentHtml = "";
  if (state.quotaLoading && !state.quotaData) {
    contentHtml = renderRightListSkeletonMarkup(5);
  } else if (state.quotaError && !state.quotaData) {
    contentHtml = `<div class="auth-error">${esc(state.quotaError)}</div>`;
  } else {
    const engines = Array.isArray(state.quotaData?.engines) ? state.quotaData.engines : [];
    const cardsHtml = engines
      .map((item) => {
        const u = item.usageSummary || {};
        const hasQuota = Boolean(item.quotaSupported);
        const liveOk = hasQuota && item.quotaStatus === "ok";
        const allProviders = Array.isArray(item.providers) ? item.providers : [];
        const thirdPartyProviders = allProviders.filter((p) => p.sourceType === "third_party");
        const hasOfficialBuckets = Array.isArray(item.buckets) && item.buckets.length > 0;
        const hasGroups = Array.isArray(item.groups) && item.groups.length > 0;
        const surfaced = !hasOfficialBuckets && !hasGroups ? findSurfacedQuotaProvider(item) : null;
        const surfacedHasBuckets = Boolean(surfaced && Array.isArray(surfaced.buckets) && surfaced.buckets.length > 0);
        const liveWord = s.quotaBadgeLive || "LIVE";
        const officialBalStr =
          item.credits?.balance !== undefined && item.credits?.balance !== null
            ? String(item.credits.balance).trim()
            : "";

        let badgeClass = "";
        let badgeText = s.quotaNotExposed || "Global quota not exposed";
        if (surfacedHasBuckets && surfaced) {
          badgeClass = surfaced.sourceType === "third_party" ? " is-third-party" : " is-live";
          badgeText = surfaced.name ? `${surfaced.name} · ${liveWord}` : liveWord;
        } else if (liveOk) {
          badgeClass = " is-live";
          badgeText = liveWord;
        } else if (surfaced && surfaced.quotaText) {
          badgeClass = surfaced.sourceType === "third_party" ? " is-third-party" : " is-live";
          badgeText = surfaced.name ? `${surfaced.name} · ${liveWord}` : liveWord;
        } else if (item.quotaStatus === "logged_in_unexposed") {
          badgeClass = " is-auth";
          badgeText = s.quotaLoggedInUnexposed || "Signed in · No quota API";
        } else if (item.quotaStatus === "third_party_only") {
          badgeClass = " is-third-party";
          badgeText = (s.quotaThirdPartyBadge || "3rd-Party ({count})").replace(
            "{count}",
            String(thirdPartyProviders.length || allProviders.length)
          );
        } else if (item.quotaStatus === "unauthenticated") {
          badgeClass = " is-unauth";
          badgeText = s.quotaUnauthenticated || "Not signed in";
        } else if (hasQuota) {
          badgeText = s.quotaUnavailable || "Unavailable";
        }

        const localizedPlan = localizePlanType(item.planType || surfaced?.planType || "", UI_COPY);
        const metaLine = [
          localizedPlan ? `${s.quotaPlan || "Plan"}: ${localizedPlan}` : "",
          officialBalStr
            ? /^[¥$€£]/.test(officialBalStr)
              ? `${s.quotaBalance || "Balance"}: ${officialBalStr}`
              : `${s.quotaCredits || "Credits"}: ${officialBalStr}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ");

        let quotaBody = "";
        if (hasGroups) {
          const groupHtml = item.groups
            .map((grp) => {
              const grpTitle = localizeQuotaGroupName(grp.name || grp.label || grp.id || "", UI_COPY);
              const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
              const bars = buckets
                .map((b) =>
                  renderQuotaBucketBar(
                    localizeQuotaBucketLabel(b, UI_COPY),
                    resolveQuotaBucketFraction(b),
                    b.resetAt || b.resetTime
                  )
                )
                .join("");
              return `${grpTitle ? `<div class="quota-group-label">${esc(grpTitle)}</div>` : ""}${bars}`;
            })
            .join("");
          quotaBody = `${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}${groupHtml}`;
        } else if (hasOfficialBuckets) {
          quotaBody = `
            ${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}
            ${item.buckets
              .map((b) =>
                renderQuotaBucketBar(
                  localizeQuotaBucketLabel(b, UI_COPY),
                  resolveQuotaBucketFraction(b),
                  b.resetAt || b.resetTime
                )
              )
              .join("")}
          `;
        } else if (surfacedHasBuckets && surfaced) {
          quotaBody = `
            ${metaLine ? `<div class="field-hint">${esc(metaLine)}</div>` : ""}
            ${surfaced.buckets
              .map((b) =>
                renderQuotaBucketBar(
                  localizeQuotaBucketLabel(b, UI_COPY),
                  resolveQuotaBucketFraction(b),
                  b.resetAt || b.resetTime
                )
              )
              .join("")}
          `;
        } else if (officialBalStr || surfaced?.quotaText) {
          const balParts = [
            metaLine,
            !officialBalStr && surfaced?.quotaText
              ? `${surfaced.name || s.quotaBalance || "Balance"}: ${surfaced.quotaText === "Unlimited" ? s.quotaUnlimited || "Unlimited" : surfaced.quotaText}`
              : "",
          ]
            .filter(Boolean)
            .join(" · ");
          quotaBody = balParts ? `<div class="field-hint">${esc(balParts)}</div>` : "";
        } else if (item.error) {
          quotaBody = `<div class="field-hint">${esc(item.error)}</div>`;
        }

        const displayProviders = hasOfficialBuckets ? thirdPartyProviders : allProviders;
        const providersHtml =
          displayProviders.length > 0
            ? `
              <div class="quota-provider-section">
                ${
                  hasOfficialBuckets
                    ? `<div class="quota-provider-section-label">${esc(s.quotaProvidersTitle || "Providers")}</div>`
                    : ""
                }
                <div class="quota-provider-list">
                  ${displayProviders.map((p) => renderQuotaProviderRow(p, s)).join("")}
                </div>
              </div>
            `
            : "";

        const ctxUsed = u.latestContextTokens > 0 ? formatTokensCompact(u.latestContextTokens) : "";
        const ctxWin = u.contextWindow > 0 ? ` / ${formatTokensCompact(u.contextWindow)}` : "";
        const obsTok = u.totalTokensObserved > 0 ? formatTokensCompact(u.totalTokensObserved) : "";
        const cleanLatestModel = u.latestModel && !isPlaceholderModelName(u.latestModel) ? u.latestModel : "";

        const hostTagText =
          Array.isArray(item.embeddedHosts) && item.embeddedHosts.length > 0
            ? item.embeddedHosts.map((h) => (typeof h === "string" ? h : h?.hostLabel || "")).filter(Boolean).join(", ")
            : String(item.hostLabel || "").trim();
        const hostTag = hostTagText
          ? `<span class="worktree-pill" title="${esc(hostTagText)}">${esc(hostTagText)}</span>`
          : "";

        return `
          <section class="quota-engine-card">
            <div class="quota-engine-head">
              <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
                <span class="quota-engine-name">${esc(engineLabel(item.engine))}</span>
                ${hostTag}
              </span>
              <span class="quota-badge${badgeClass}" title="${esc(badgeText)}">${esc(badgeText)}</span>
            </div>
            ${quotaBody}
            ${providersHtml}
            <div class="quota-usage-kv">
              <span class="quota-usage-k">${esc(s.quotaRecentSessions || "Sessions")}</span>
              <span class="quota-usage-v">${u.sessionCount || 0}</span>
              ${
                cleanLatestModel
                  ? `<span class="quota-usage-k">${esc(s.quotaLatestModel || "Latest Model")}</span><span class="quota-usage-v" title="${esc(cleanLatestModel)}">${esc(modelDisplayLabel(item.engine, cleanLatestModel))}</span>`
                  : ""
              }
              ${
                ctxUsed
                  ? `<span class="quota-usage-k">${esc(s.quotaLatestContext || "Context")}</span><span class="quota-usage-v">${esc(ctxUsed + ctxWin)}</span>`
                  : ""
              }
              ${
                obsTok
                  ? `<span class="quota-usage-k">${esc(s.quotaCumulative || "Observed")}</span><span class="quota-usage-v">${esc(obsTok)}</span>`
                  : ""
              }
            </div>
          </section>
        `;
      })
      .join("");

    contentHtml = `<div class="quota-grid">${cardsHtml}</div>`;
  }

  return `
    <div class="modal-backdrop is-quota-backdrop" data-action="close-modals">
      <div class="modal-card quota-modal-card" data-stop-prop="1">
        <div class="modal-head hg-hatch">
          <div class="modal-head-left">
            <span class="modal-tag">[ ${esc(s.quotaTag || "SYS // QUOTA")} ]</span>
            <h3 class="modal-title">${esc(s.quotaTitle || "Global Engine Quota & Usage")}</h3>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="btn btn-compact" data-action="refresh-quota" ${state.quotaLoading ? "disabled" : ""}>
              ${ICONS.refresh}
              <span>${esc(state.quotaLoading ? s.quotaRefreshing || "Refreshing..." : s.quotaRefresh || "Refresh")}</span>
            </button>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
        </div>
        <div class="modal-body">${contentHtml}</div>
      </div>
    </div>
  `;
}

function renderModalsMarkup() {
  if (state.showCreateModal) {
    const launchable = state.engines.filter((e) => e.available);
    const allEngineHints = state.engines.filter((e) => e.issue && e.nextStep);
    const selectedEngMeta = state.engines.find((e) => e.engine === state.createEngine);
    const visibleHints =
      launchable.length === 0
        ? allEngineHints
        : selectedEngMeta?.issue && selectedEngMeta?.nextStep
        ? [selectedEngMeta]
        : [];
    const issueLabels = UI_COPY.createModal.issueLabels || {};
    const hintsHtml = visibleHints.length
      ? `
        <div class="field-group">
          <label class="field-label">${esc(UI_COPY.createModal.engineHintsTitle || "Engine Setup Hints")}</label>
          <div class="engine-hint-stack">
            ${visibleHints
              .map(
                (e) => `
                  <div class="engine-hint-card">
                    <div class="engine-hint-head">
                      <strong>${esc(engineLabel(e.engine))}</strong>
                      <span class="status-pill">${esc(issueLabels[e.issue] || e.issue)}</span>
                    </div>
                    <div class="engine-hint-body">${esc(resolveAgentAvailabilityHint(e, UI_COPY))}</div>
                  </div>
                `
              )
              .join("")}
          </div>
        </div>
      `
      : "";

    const projOpts = getCreateProjectOptions();
    const curProjOpt = projOpts.find((p) => p.path === state.createCwd);
    const curProjLabel = curProjOpt ? curProjOpt.name : state.createCwd ? shortPath(state.createCwd) : UI_COPY.createModal.cwdLabel;
    const curProjSub = curProjOpt?.sub || (state.createCwd ? shortPath(state.createCwd) : "");

    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(UI_COPY.createModal.tag)} ]</span>
              <h3 class="modal-title">${esc(UI_COPY.createModal.title)}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.createModal.cancel)}">${ICONS.close}</button>
          </div>
          <form id="create-session-form">
            <div class="modal-body">
              ${
                launchable.length === 0
                  ? `<div class="auth-error">${esc(UI_COPY.createModal.noEngineAvailable)}</div>${hintsHtml}`
                  : `
                    <div class="field-group">
                      <label class="field-label">${esc(UI_COPY.createModal.engineLabel)}</label>
                      <div class="combo-wrap is-modal-combo" data-combo-root="create-engine">
                        <button
                          type="button"
                          class="combo-trigger is-modal-trigger${state.openCombo === "create-engine" ? " is-open" : ""}"
                          data-action="toggle-combo"
                          data-combo="create-engine"
                        >
                          <span class="combo-trigger-text">
                            <span>${esc(engineLabel(state.createEngine))}</span>
                            ${selectedEngMeta?.transport ? `<span class="combo-trigger-count">${esc(selectedEngMeta.transport)}</span>` : ""}
                          </span>
                          <span class="combo-caret">${ICONS.chevronDown}</span>
                        </button>
                        ${
                          state.openCombo === "create-engine"
                            ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-engine">
                                <div class="combo-search-wrap">
                                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().selectEnginePlaceholder || "Search engine...")}" autocomplete="off" />
                                </div>
                                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-engine")}</div>
                              </div>`
                            : ""
                        }
                      </div>
                    </div>
                    ${hintsHtml}
                    <div class="field-group">
                      <div class="field-label-row">
                        <label class="field-label">${esc(UI_COPY.createModal.cwdLabel)}</label>
                        <button type="button" class="btn btn-ghost btn-compact" data-action="open-project-modal">${esc(UI_COPY.createModal.newProjectBtn || "+ New Project")}</button>
                      </div>
                      <div class="combo-wrap is-modal-combo" data-combo-root="create-project">
                        <button
                          type="button"
                          class="combo-trigger is-modal-trigger${state.openCombo === "create-project" ? " is-open" : ""}"
                          data-action="toggle-combo"
                          data-combo="create-project"
                          title="${esc(state.createCwd || "")}"
                        >
                          <span class="combo-trigger-text">
                            <span>${esc(curProjLabel)}</span>
                            ${curProjSub && curProjSub !== curProjLabel ? `<span class="combo-trigger-path">${esc(curProjSub)}</span>` : ""}
                          </span>
                          <span class="combo-caret">${ICONS.chevronDown}</span>
                        </button>
                        ${
                          state.openCombo === "create-project"
                            ? `<div class="combo-popover combo-popover-modal" data-combo-popover="create-project">
                                <div class="combo-search-wrap">
                                  <input type="search" id="combo-search-input" class="combo-search-input" value="${esc(state.comboQuery)}" placeholder="${esc(wbCopy().selectProjectPlaceholder || "Search project or path...")}" autocomplete="off" />
                                </div>
                                <div class="combo-list" id="combo-list-region">${renderComboListMarkup("create-project")}</div>
                              </div>`
                            : ""
                        }
                      </div>
                    </div>
                    ${renderCreateModelFieldsMarkup()}
                    <div class="field-group">
                      <label class="field-label" for="create-prompt">${esc(UI_COPY.createModal.promptLabel)}</label>
                      <textarea
                        id="create-prompt"
                        class="field-textarea"
                        rows="4"
                        required
                        placeholder="${esc(UI_COPY.createModal.promptPlaceholder)}"
                      >${esc(state.createPrompt)}</textarea>
                    </div>
                  `
              }
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(UI_COPY.createModal.cancel)}</button>
              <button type="submit" class="btn btn-gold" ${
                launchable.length === 0 || state.creating ? "disabled" : ""
              }>${esc(state.creating ? UI_COPY.createModal.creating : UI_COPY.createModal.submit)}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showProjectModal) {
    const pm = UI_COPY.projectModal || {};
    const parentCandidates = (state.allowedRoots || []).filter((r) => {
      const clean = String(r || "").replace(/[\\/]+$/, "");
      return clean && !/^[a-zA-Z]:$/.test(clean) && clean !== "/";
    });
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(pm.tag || "NEW // PROJECT")} ]</span>
              <h3 class="modal-title">${esc(pm.title || "Create Project")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(pm.cancel || "Cancel")}">${ICONS.close}</button>
          </div>
          <form id="create-project-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="project-name-input">${esc(pm.nameLabel || "Project Name or Path")}</label>
                <input
                  id="project-name-input"
                  type="text"
                  class="field-input"
                  required
                  value="${esc(state.projectNameInput)}"
                  placeholder="${esc(pm.namePlaceholder || "my-new-app")}"
                />
              </div>
              ${
                parentCandidates.length > 0
                  ? `<div class="field-group">
                      <label class="field-label" for="project-parent-select">${esc(pm.parentLabel || "Parent Directory")}</label>
                      <select id="project-parent-select" class="field-select">
                        <option value="">${esc(pm.autoParentOpt || "Auto-select")}</option>
                        ${parentCandidates
                          .map(
                            (r) =>
                              `<option value="${esc(r)}" ${r === state.projectParentDir ? "selected" : ""}>${esc(r)}</option>`
                          )
                          .join("")}
                      </select>
                    </div>`
                  : ""
              }
              <label class="toggle-filter">
                <input type="checkbox" id="project-git-init" ${state.projectGitInit ? "checked" : ""} />
                <span>${esc(pm.gitInitLabel || "git init")}</span>
              </label>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(pm.cancel || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${state.creatingProject ? "disabled" : ""}>${esc(
      state.creatingProject ? pm.creating || "Creating..." : pm.submit || "Create & Sync"
    )}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showQuotaModal) {
    return renderQuotaModalMarkup();
  }

  if (state.showEnvSecretModal) {
    const wb = wbCopy();
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card env-secret-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.envSecretModalTag || "ENV // SECRET")} ]</span>
              <h3 class="modal-title">${esc(wb.envSecretModalTitle || "Save Secret to .env")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(wb.envSecretCancel || "Cancel")}">${ICONS.close}</button>
          </div>
          <form id="env-secret-form">
            <div class="modal-body">
              <div class="field-group">
                <label class="field-label" for="env-secret-key-input">${esc(wb.envSecretKeyLabel || "Variable Name")}</label>
                <input
                  id="env-secret-key-input"
                  type="text"
                  class="field-input env-secret-mono"
                  required
                  autocomplete="off"
                  spellcheck="false"
                  pattern="[A-Za-z_][A-Za-z0-9_]*"
                  value="${esc(state.envSecretKey)}"
                  placeholder="OPENAI_API_KEY"
                />
              </div>
              <div class="field-group">
                <label class="field-label" for="env-secret-value-input">${esc(wb.envSecretValueLabel || "Secret Value")}</label>
                <div class="env-secret-input-wrap">
                  <input
                    id="env-secret-value-input"
                    type="${state.envSecretVisible ? "text" : "password"}"
                    class="field-input env-secret-mono"
                    required
                    autocomplete="new-password"
                    spellcheck="false"
                    value="${esc(state.envSecretValue)}"
                    placeholder="${esc(wb.envSecretValuePlaceholder || "Enter or paste secret value...")}"
                  />
                  <button
                    type="button"
                    class="btn btn-icon btn-compact env-secret-eye-btn"
                    data-action="toggle-env-secret-visibility"
                    aria-label="${esc(state.envSecretVisible ? (wb.envSecretHide || "Hide secret") : (wb.envSecretShow || "Show secret"))}"
                    title="${esc(state.envSecretVisible ? (wb.envSecretHide || "Hide secret") : (wb.envSecretShow || "Show secret"))}"
                  >${state.envSecretVisible ? ICONS.eyeOff : ICONS.eye}</button>
                </div>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="close-modals">${esc(wb.envSecretCancel || "Cancel")}</button>
              <button type="submit" class="btn btn-gold" ${state.envSecretSaving ? "disabled" : ""}>${esc(
      state.envSecretSaving ? wb.envSecretSaving || "Saving..." : wb.envSecretSubmit || "Save to .env"
    )}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (state.showPermsModal) {
    const caps = state.capabilities || {};
    const rows = [
      [UI_COPY.permsModal.writes, caps.writes],
      [UI_COPY.permsModal.shell, caps.shell],
      [UI_COPY.permsModal.screenshot, caps.screenshot],
      [UI_COPY.permsModal.open, caps.open],
      [UI_COPY.permsModal.gui, caps.gui],
      [UI_COPY.permsModal.agents, caps.agents],
    ];
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(UI_COPY.permsModal.tag)} ]</span>
              <h3 class="modal-title">${esc(UI_COPY.permsModal.title)}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div>
              <div class="perm-row is-lang-row">
                <span>${esc(UI_COPY.lang.label)}</span>
                ${renderLangSegmented()}
              </div>
              <div class="perm-row is-lang-row">
                <span>${esc(UI_COPY.theme.label)}</span>
                ${renderThemeSegmented()}
              </div>
              ${rows
                .map(
                  ([label, on]) => `
                    <div class="perm-row">
                      <span>${esc(label)}</span>
                      <span class="perm-state ${on ? "is-on" : "is-off"}">${esc(
                    on ? UI_COPY.permsModal.enabled : UI_COPY.permsModal.disabled
                  )}</span>
                    </div>
                  `
                )
                .join("")}
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals">${esc(UI_COPY.permsModal.close)}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (state.filesDeleteModal) {
    const wb = wbCopy();
    const modal = state.filesDeleteModal;
    const items = modal.items || [];
    const hasDir = items.some((it) => it.kind === "dir");
    const shown = items.slice(0, 8);
    const remain = Math.max(0, items.length - shown.length);
    const hintText =
      items.length === 1
        ? wb.filesDeleteOneHint || "Permanently delete this item:"
        : (wb.filesDeleteManyHint || "Permanently delete {count} selected items:").replace("{count}", String(items.length));
    return `
      <div class="modal-backdrop" data-action="close-modals">
        <div class="modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.filesDeleteModalTag || "FILES // DELETE")} ]</span>
              <h3 class="modal-title">${esc(wb.filesDeleteModalTitle || "Confirm Delete")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(wb.filesCancel || "Cancel")}" ${modal.deleting ? "disabled" : ""}>${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <div class="field-hint">${esc(hintText)}</div>
            <div class="wb-delete-list">
              ${shown
                .map(
                  (it) => `
                    <div class="wb-delete-item" title="${esc(it.relPath || it.path)}">
                      <span style="color:${it.kind === "dir" ? "var(--gold)" : "var(--muted)"};display:inline-flex;flex-shrink:0;">${it.kind === "dir" ? ICONS.folder : ICONS.fileRead}</span>
                      <span class="wb-delete-item-path">${esc(it.relPath || it.name)}${it.kind === "dir" ? "/" : ""}</span>
                    </div>
                  `
                )
                .join("")}
              ${
                remain > 0
                  ? `<div class="wb-delete-item"><span class="field-hint">${esc((wb.filesDeleteMoreCount || "+{count} more...").replace("{count}", String(remain)))}</span></div>`
                  : ""
              }
            </div>
            ${hasDir ? `<div class="wb-delete-warn">${esc(wb.filesDeleteDirWarn || "Includes folder(s); all nested contents will be permanently removed.")}</div>` : ""}
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-modals" ${modal.deleting ? "disabled" : ""}>${esc(wb.filesCancel || "Cancel")}</button>
            <button type="button" class="btn btn-danger" data-action="files-confirm-delete" ${modal.deleting ? "disabled" : ""}>${esc(
      modal.deleting ? wb.filesDeleting || "Deleting..." : wb.filesDelete || "Delete"
    )}</button>
          </div>
        </div>
      </div>
    `;
  }

  if (state.lightboxImage) {
    const wb = wbCopy();
    const img = state.lightboxImage;
    return `
      <div class="modal-backdrop is-lightbox-backdrop" data-action="close-modals">
        <div class="modal-card lightbox-modal-card" data-stop-prop="1">
          <div class="modal-head hg-hatch">
            <div class="modal-head-left">
              <span class="modal-tag">[ ${esc(wb.lightboxTag || "MEDIA // PREVIEW")} ]</span>
              <h3 class="modal-title">${esc(img.alt || wb.lightboxTitle || "Image Preview")}</h3>
            </div>
            <button type="button" class="btn btn-icon btn-compact" data-action="close-modals" aria-label="${esc(UI_COPY.permsModal.close)}">${ICONS.close}</button>
          </div>
          <div class="modal-body lightbox-modal-body">
            <img class="lightbox-img" src="${esc(img.src)}" alt="${esc(img.alt || "")}" />
          </div>
        </div>
      </div>
    `;
  }

  return "";
}

function renderToasts() {
  let stack = document.getElementById("toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toast-stack";
    stack.className = "toast-stack";
    document.body.appendChild(stack);
  }
  const items = [];
  if (state.uiUpdatePending) {
    const uCopy = UI_COPY.uiUpdate || {};
    const text = state.uiUpdateAutoReloading
      ? (uCopy.autoReloading || "UI updated, refreshing")
      : (uCopy.ready || "UI update ready");
    const btnLabel = uCopy.reloadNow || "Refresh now";
    items.push(
      `<div class="toast-item is-update" role="status" aria-live="polite"><span class="toast-dot"></span><span class="toast-msg">${esc(text)}</span><button type="button" class="toast-action-btn" data-action="reload-ui-version">${esc(btnLabel)}</button></div>`
    );
  }
  const maxRegular = Math.max(0, MAX_TOAST_COUNT - (state.uiUpdatePending ? 1 : 0));
  const visibleToasts = state.toasts.slice(-maxRegular);
  for (const t of visibleToasts) {
    items.push(
      `<button type="button" class="toast-item${t.isError ? " is-error" : ""}${t.leaving ? " is-leaving" : ""}" data-action="dismiss-toast" data-toast-id="${esc(t.id)}" role="${t.isError ? "alert" : "status"}" aria-live="${t.isError ? "assertive" : "polite"}"><span class="toast-dot" aria-hidden="true"></span><span class="toast-msg">${esc(t.message)}</span><span class="toast-close" aria-hidden="true">${ICONS.close}</span></button>`
    );
  }
  stack.innerHTML = items.join("");
}

function render({ skipHistorySync = false } = {}) {
  const root = document.getElementById("app");
  if (!root) return;

  if (state.booting) {
    root.innerHTML = `
      <div class="skel-boot-wrap">
        <header class="skel-boot-top">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="lmcp-skel" style="width:26px;height:26px;"></span>
            <span class="lmcp-skel" style="width:140px;height:18px;"></span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="lmcp-skel" style="width:76px;height:30px;"></span>
            <span class="lmcp-skel" style="width:76px;height:30px;"></span>
          </div>
        </header>
        <div class="skel-boot-body">
          <aside class="skel-boot-side">${renderSessionListSkeletonMarkup(6)}</aside>
          <main style="padding:20px;">${renderTimelineSkeletonMarkup()}</main>
        </div>
      </div>
    `;
    return;
  }

  if (!state.authenticated) {
    root.innerHTML = "";
    return;
  }

  const modeCode = isDarkTheme() ? UI_COPY.brand.darkCode : UI_COPY.brand.lightCode;
  const filteredCount = getFilteredSessions().length;
  const bodyClasses = [
    "cockpit-body",
    state.mobileDetailOpen ? "mobile-detail-open" : "",
    state.tabletDrawerOpen ? "tablet-drawer-open" : "",
    state.pcSidebarCollapsed ? "pc-sidebar-collapsed" : "",
    state.rightPanelOpen ? "right-panel-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const wb = wbCopy();
  const activeFilterCount =
    state.engineFilters.length + state.projectFilters.length + (state.batchMode ? 1 : 0) + (state.hiddenSessionIds.size > 0 ? 1 : 0);

  root.innerHTML = `
    <div id="cockpit-shell" class="cockpit-shell${state.mobileDetailOpen ? " is-mobile-detail" : ""}">
      <header class="topbar">
        <div class="brand-group">
          <button
            type="button"
            class="btn btn-icon pc-collapse-btn"
            data-action="toggle-pc-sidebar"
            title="${esc(state.pcSidebarCollapsed ? UI_COPY.nav.expandSidebar : UI_COPY.nav.collapseSidebar)}"
          >${ICONS.sidebar}</button>
          <a class="brand-home-link" href="/" title="${esc(UI_COPY.nav.portalHome || "Service Portal")}" aria-label="${esc(UI_COPY.nav.portalHome || "Service Portal")}">
            <span class="brand-mark">${ICONS.terminal}</span>
            <span class="brand-title">${esc(UI_COPY.brand.name)}<span class="brand-title-suffix"> · ${esc(UI_COPY.brand.cockpitTitle)}</span></span>
          </a>
          <span class="brand-code">// LocalMCP · ${esc(modeCode)}</span>
          ${state.serverName ? `<span class="server-name"${state.deviceId ? ` title="${esc(state.deviceId)}"` : ""}>· ${esc(state.serverName)}</span>` : ""}
          ${(() => {
            const upd = state.updateStatus;
            const info = upd?.updateInfo;
            if (!upd || upd.policy === "disabled") return "";
            if (upd.state !== "available" && upd.state !== "ready_to_restart") return "";
            const stLabel = UI_COPY.desktop?.about?.stateLabels?.[upd.state] || upd.state;
            const tipParts = [
              `v${info?.latestVersion || ""}`,
              info?.summary || "",
              ...(Array.isArray(info?.highlights) ? info.highlights.slice(0, 3) : []),
              upd.activeTaskCount > 0
                ? (UI_COPY.session?.activeTasksHint || "({count} active tasks)").replace(
                    "{count}",
                    String(upd.activeTaskCount)
                  )
                : "",
            ].filter(Boolean);
            return `<a class="brand-code" href="${esc(info?.releaseUrl || "https://github.com/ssesweb/local-mcp/releases/latest")}" target="_blank" rel="noopener noreferrer" title="${esc(tipParts.join("\n"))}" style="color:var(--gold,#dfb053);text-decoration:none;">· v${esc(info?.latestVersion || "")} (${esc(stLabel)})</a>`;
          })()}
          ${renderDesktopNetBadgeMarkup()}
        </div>
        <div class="topbar-actions">
          ${renderNetAlertPillMarkup("topbar-net-alert", "topbar-net-alert")}
          ${
            state.capabilities?.agents
              ? `<button type="button" class="btn btn-gold" data-action="open-create">
                  ${ICONS.plus}
                  <span class="btn-label-desktop">${esc(UI_COPY.nav.newSession)}</span>
                  <span class="mobile-only-btn">${esc(UI_COPY.nav.newSessionShort)}</span>
                </button>`
              : ""
          }
          <button type="button" class="btn btn-icon-mobile desktop-topbar-action" data-action="open-quota" title="${esc(UI_COPY.session.quotaBtn || "Quota")}" aria-label="${esc(UI_COPY.session.quotaBtn || "Quota")}">
            ${ICONS.gauge}
            <span class="btn-label-desktop">${esc(UI_COPY.session.quotaBtn || "Quota")}</span>
          </button>
          <button type="button" class="btn btn-icon-mobile desktop-topbar-action" data-action="open-perms" title="${esc(UI_COPY.nav.permissions)}" aria-label="${esc(UI_COPY.nav.permissions)}">
            ${ICONS.shield}
            <span class="btn-label-desktop">${esc(UI_COPY.nav.permissions)}</span>
          </button>
          ${renderThemeToggleButton({ variant: "topbar" })}
          ${
            state.connectionMode !== "local"
              ? `<button type="button" class="btn btn-icon-mobile edge-action-btn desktop-topbar-action" data-action="logout" title="${esc(UI_COPY.auth.logout)}" aria-label="${esc(UI_COPY.auth.logout)}">
                  ${ICONS.logout}
                  <span class="btn-label-desktop">${esc(UI_COPY.auth.logout)}</span>
                </button>`
              : ""
          }
          <div class="topbar-menu-wrap" data-combo-root="topbar-more">
            <button
              type="button"
              class="btn btn-icon topbar-more-btn${state.mobileTopMenuOpen ? " is-open" : ""}"
              data-action="toggle-topbar-menu"
              title="${esc(wb.moreMenuLabel || "More")}"
              aria-label="${esc(wb.moreMenuLabel || "More")}"
              aria-expanded="${state.mobileTopMenuOpen ? "true" : "false"}"
            >${ICONS.moreHorizontal}</button>
            ${
              state.mobileTopMenuOpen
                ? `<div class="combo-popover topbar-more-popover" role="menu">
                    <button type="button" class="topbar-more-item" data-action="open-quota">
                      <span class="topbar-more-item-main">${ICONS.gauge}<span>${esc(UI_COPY.session.quotaBtn || "Quota")}</span></span>
                    </button>
                    <button type="button" class="topbar-more-item" data-action="open-perms">
                      <span class="topbar-more-item-main">${ICONS.shield}<span>${esc(UI_COPY.nav.permissions)}</span></span>
                    </button>
                    ${renderThemeToggleButton({ variant: "menu" })}
                    <div class="topbar-more-divider"></div>
                    ${renderMobileMoreNetCardMarkup()}
                    ${
                      state.connectionMode !== "local"
                        ? `<div class="topbar-more-divider"></div>
                          <button type="button" class="topbar-more-item is-danger" data-action="logout">
                            <span class="topbar-more-item-main">${ICONS.logout}<span>${esc(UI_COPY.auth.logout)}</span></span>
                          </button>`
                        : ""
                    }
                  </div>`
                : ""
            }
          </div>
        </div>
      </header>

      <div id="cockpit-body" class="${bodyClasses}" style="--left-w:${getEffectivePaneWidths().left}px;--right-w:${getEffectivePaneWidths().right}px;">
        <div class="drawer-backdrop" data-action="close-drawers"></div>
        <aside class="session-pane${state.listLoading || state.listFetching || state.loadingMore || state.loadingProjectKey ? " is-top-loading" : ""}">
          <div class="lmcp-top-progress" aria-hidden="true"></div>
          <div class="pane-kicker hg-hatch">
            <span class="pane-kicker-tag">[ ${esc(UI_COPY.nav.sessionsTag)} ]</span>
            <div class="pane-kicker-right">
              <span id="session-count-region" class="pane-kicker-count">${esc(getSessionCountLabel())}</span>
              <button
                type="button"
                id="list-pause-btn"
                class="pane-kicker-btn pane-kicker-icon-btn${state.listRefreshPaused ? " is-active" : ""}"
                data-action="toggle-list-pause"
                title="${esc(state.listRefreshPaused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh")}"
                aria-label="${esc(state.listRefreshPaused ? UI_COPY.session.resumeRefresh || "Resume refresh" : UI_COPY.session.pauseRefresh || "Pause refresh")}"
              >${state.listRefreshPaused ? ICONS.play : ICONS.pause}</button>
              <button
                type="button"
                class="pane-kicker-btn desktop-only-batch-btn${state.batchMode ? " is-active" : ""}"
                data-action="toggle-batch-mode"
              >${esc(state.batchMode ? UI_COPY.session.batchDone || "Done" : UI_COPY.session.batchSelect || "Select")}</button>
            </div>
          </div>
          <div id="mobile-active-return-slot">${renderMobileActiveReturnBarMarkup()}</div>
          <div class="filter-bar">
            <div class="search-filter-row">
              <div class="search-box">
                <span class="search-icon">${ICONS.search}</span>
                <input
                  type="search"
                  id="session-search-input"
                  class="search-input"
                  value="${esc(state.searchQuery)}"
                  placeholder="${esc(UI_COPY.nav.searchPlaceholder)}"
                  autocomplete="off"
                />
                <button
                  type="button"
                  id="session-search-clear"
                  class="search-clear"
                  data-action="clear-search"
                  aria-label="${esc(UI_COPY.nav.clearSearch)}"
                  ${state.searchQuery ? "" : "hidden"}
                >${ICONS.close}</button>
              </div>
              <button
                type="button"
                class="btn mobile-filter-toggle-btn${state.mobileFilterExpanded || activeFilterCount > 0 ? " is-active" : ""}"
                data-action="toggle-mobile-filters"
                title="${esc(wb.filterToggleLabel || "Filters")}"
                aria-expanded="${state.mobileFilterExpanded ? "true" : "false"}"
              >
                ${ICONS.sliders}
                ${activeFilterCount > 0 ? `<span class="mobile-filter-badge">${activeFilterCount}</span>` : ""}
              </button>
            </div>
            <div class="mobile-filter-drawer${state.mobileFilterExpanded ? " is-open" : ""}" id="mobile-filter-drawer">
              <div id="filter-combos-region">
                ${renderFilterCombosMarkup()}
              </div>
              <div class="mobile-filter-drawer-actions">
                <button
                  type="button"
                  class="pane-kicker-btn${state.batchMode ? " is-active" : ""}"
                  data-action="toggle-batch-mode"
                >${esc(state.batchMode ? UI_COPY.session.batchDone || "Done" : UI_COPY.session.batchSelect || "Select")}</button>
                ${
                  state.hiddenSessionIds.size > 0
                    ? `<button type="button" class="btn btn-ghost restore-hidden-btn" data-action="batch-unhide-all">${esc(
                        (UI_COPY.session.batchUnhideAll || "Restore ({count})").replace("{count}", String(state.hiddenSessionIds.size))
                      )}</button>`
                    : ""
                }
              </div>
            </div>
            <div class="filter-subrow">
              <label class="toggle-filter">
                <input type="checkbox" id="running-only-toggle" ${state.runningOnly ? "checked" : ""} />
                <span class="toggle-filter-label-desktop">${esc(UI_COPY.nav.runningOnly)}</span>
                <span class="toggle-filter-label-mobile">${esc(wb.runningShort || UI_COPY.nav.runningOnly)}</span>
              </label>
              ${
                state.hiddenSessionIds.size > 0
                  ? `<button type="button" class="btn btn-ghost restore-hidden-btn desktop-only-restore-btn" data-action="batch-unhide-all">${esc(
                      (UI_COPY.session.batchUnhideAll || "Restore ({count})").replace("{count}", String(state.hiddenSessionIds.size))
                    )}</button>`
                  : ""
              }
              <div class="view-switch" role="group">
                <button
                  type="button"
                  class="view-switch-btn${state.sessionView === "projects" ? " is-active" : ""}"
                  data-action="set-session-view"
                  data-view="projects"
                >${esc(wbCopy().viewByProject || "Projects")}</button>
                <button
                  type="button"
                  class="view-switch-btn${state.sessionView === "recent" ? " is-active" : ""}"
                  data-action="set-session-view"
                  data-view="recent"
                >${esc(wbCopy().viewByRecent || "Recent")}</button>
              </div>
            </div>
          </div>
          <div class="session-list" id="session-list-region">
            ${renderSessionListMarkup()}
          </div>
          ${renderBatchBarMarkup()}
        </aside>

        <div class="pane-resizer pane-resizer-left" data-resizer="left" role="separator" aria-orientation="vertical"></div>

        <main class="detail-pane hg-stage${state.loadingDetailFor || state.loadingOlderFor || state.filesLoading || state.diffLoading ? " is-top-loading" : ""}" id="detail-pane-region">
          ${renderDetailPaneMarkup()}
        </main>

        <div class="pane-resizer pane-resizer-right" data-resizer="right" role="separator" aria-orientation="vertical"></div>

        <aside class="right-pane" id="right-pane-region">
          ${state.rightPanelOpen ? renderRightPaneMarkup() : ""}
        </aside>
      </div>
    </div>
    <button type="button" id="quote-float-btn" class="quote-float-btn" data-action="quote-selection" hidden>
      ${ICONS.quote}
      <span>${esc(wbCopy().quoteAppend || "Quote")}</span>
    </button>
    ${renderModalsMarkup()}
  `;

  bindTimelineScrollTracker();
  bindPaneResizers();
  const sessPaneEl = document.querySelector(".session-pane");
  if (sessPaneEl && !sessPaneEl.dataset.freezeBound) {
    sessPaneEl.dataset.freezeBound = "1";
    sessPaneEl.addEventListener("pointerenter", () => {
      state.listHovering = true;
    });
    sessPaneEl.addEventListener("pointerleave", () => {
      state.listHovering = false;
      if (!state.listPointerDown && !state.listRefreshPaused) {
        scheduleDeferredListFlush(120);
      }
    });
    sessPaneEl.addEventListener("pointerdown", () => {
      state.listPointerDown = true;
    });
  }
  if (!document.documentElement.dataset.listPointerUpBound) {
    document.documentElement.dataset.listPointerUpBound = "1";
    const clearPointerDown = () => {
      if (!state.listPointerDown) return;
      state.listPointerDown = false;
      if (!isLeftListRefreshFrozen()) {
        scheduleDeferredListFlush(120);
      }
    };
    window.addEventListener("pointerup", clearPointerDown);
    window.addEventListener("pointercancel", clearPointerDown);
  }
  const sessListEl = document.getElementById("session-list-region");
  if (sessListEl && !sessListEl.dataset.scrollBound) {
    sessListEl.dataset.scrollBound = "1";
    let pointerPrefetchState = null;
    sessListEl.addEventListener(
      "pointerdown",
      (ev) => {
        if (state.batchMode) return;
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target || target.closest(".session-inline-action-btn, input, .session-rename-box")) return;
        const rowBtn = target.closest('.session-item[data-action="select-session"]');
        const sid = rowBtn?.dataset?.id || "";
        if (!sid || sid === state.selectedId || getDetailCache(sid)?.session) return;
        const startX = ev.clientX || 0;
        const startY = ev.clientY || 0;
        const timer = setTimeout(() => {
          if (pointerPrefetchState && pointerPrefetchState.id === sid) {
            void prefetchSessionDetail(sid);
          }
        }, 20);
        pointerPrefetchState = { id: sid, startX, startY, timer };
      },
      { passive: true }
    );
    sessListEl.addEventListener(
      "pointermove",
      (ev) => {
        if (!pointerPrefetchState) return;
        const dx = Math.abs((ev.clientX || 0) - pointerPrefetchState.startX);
        const dy = Math.abs((ev.clientY || 0) - pointerPrefetchState.startY);
        if (dx > 10 || dy > 10) {
          clearTimeout(pointerPrefetchState.timer);
          pointerPrefetchState = null;
        }
      },
      { passive: true }
    );
    const clearTouchPrefetch = () => {
      if (!pointerPrefetchState) return;
      clearTimeout(pointerPrefetchState.timer);
      pointerPrefetchState = null;
    };
    sessListEl.addEventListener("pointerup", clearTouchPrefetch, { passive: true });
    sessListEl.addEventListener("pointercancel", clearTouchPrefetch, { passive: true });

    let lastListScrollTop = sessListEl.scrollTop || 0;
    sessListEl.addEventListener(
      "scroll",
      () => {
        const curTop = sessListEl.scrollTop;
        state.sessionListScrollTop = curTop;
        state.listScrollFrozenUntil = Date.now() + 1200;
        scheduleDeferredListFlush(1250);
        if (state.mobileFilterExpanded && curTop > lastListScrollTop + 28 && curTop > 60 && !state.openCombo) {
          state.mobileFilterExpanded = false;
          const drawer = document.getElementById("mobile-filter-drawer");
          if (drawer) drawer.classList.remove("is-open");
          const togBtn = document.querySelector('[data-action="toggle-mobile-filters"]');
          if (togBtn) {
            togBtn.setAttribute("aria-expanded", "false");
            if (activeFilterCount === 0) togBtn.classList.remove("is-active");
          }
        }
        lastListScrollTop = curTop;
        const remainPx = sessListEl.scrollHeight - curTop - sessListEl.clientHeight;
        if (remainPx < 180) {
          advanceSessionListWindow(sessListEl);
        }
      },
      { passive: true }
    );
  }
  if (sessListEl && !state.mobileDetailOpen && state.sessionListScrollTop > 0 && sessListEl.scrollTop === 0) {
    sessListEl.scrollTop = state.sessionListScrollTop;
  }
  bindSessionListSentinelObserver(sessListEl);
  const tl = document.getElementById("timeline-region");
  if (state.stickyBottom) {
    scrollTimelineToBottom({ persist: false });
  } else if (tl) {
    const anchor = getSessionReadingAnchor(state.selectedId);
    if (anchor) {
      restoreTimelineReadingPosition(tl, anchor);
      if (typeof tl.__setLastTop === "function") tl.__setLastTop(tl.scrollTop);
    }
    updateScrollBottomPill();
  }
  const composerEl = document.getElementById("composer-input");
  if (composerEl) autoResizeComposer(composerEl);
  bindRightPanePostRender();
  if (state.openCombo || state.ringPopoverOpen) {
    if (state.openCombo && !isPhoneViewport()) {
      document.getElementById("combo-search-input")?.focus();
    }
    positionComposerPopovers();
  }
  renderToasts();
  if (!skipHistorySync) {
    mobileHistory.scheduleSync();
  }
}

function advanceSessionListWindow(sessListEl) {
  const useProjMode = state.sessionView === "projects" && isAllProjectsSelected() && !state.searchQuery.trim();
  if (useProjMode) {
    const totalGroups = Array.isArray(state.stats?.projectGroups) ? state.stats.projectGroups.length : 0;
    if (state.visibleProjectGroupLimit < totalGroups) {
      state.visibleProjectGroupLimit += 20;
      patchSessionListOnly({ force: true });
      bindSessionListSentinelObserver(sessListEl);
    }
    return;
  }
  const filteredLen = getFilteredSessions().length;
  if (state.visibleRecentLimit < filteredLen) {
    state.visibleRecentLimit += 40;
    patchSessionListOnly({ force: true });
    bindSessionListSentinelObserver(sessListEl);
    return;
  }
  if (state.hasMore && !state.loadingMore) {
    void loadMoreRecentSessions();
  }
}

function bindSessionListSentinelObserver(sessListEl) {
  if (listSentinelObserver) {
    try { listSentinelObserver.disconnect(); } catch {}
    listSentinelObserver = null;
  }
  const sentinel = document.getElementById("session-list-sentinel");
  if (!sessListEl || !sentinel || typeof IntersectionObserver !== "function") return;
  listSentinelObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((ent) => ent.isIntersecting)) {
        advanceSessionListWindow(sessListEl);
      }
    },
    { root: sessListEl, rootMargin: "160px 0px" }
  );
  listSentinelObserver.observe(sentinel);
}

function dismissOpenComboInPlace({ skipHistorySync = false } = {}) {
  if (!state.openCombo) return;
  const closedCombo = state.openCombo;
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.comboQuery = "";
  document.querySelectorAll("[data-combo-popover]").forEach((el) => el.remove());
  document.querySelectorAll(".combo-trigger.is-open").forEach((el) => el.classList.remove("is-open"));
  if ((closedCombo === "engine" || closedCombo === "project") && !isLeftListRefreshFrozen()) {
    scheduleDeferredListFlush(60);
  }
  const sid = state.activeDetail?.id || "";
  const plusBtn = document.querySelector(".composer-plus-btn");
  if (plusBtn) {
    const hasPicked =
      (state.selectedSkillsBySession.get(sid) || []).length > 0 ||
      (state.selectedCapabilitiesBySession.get(sid) || []).length > 0 ||
      (state.selectedPresetsBySession.get(sid) || []).length > 0 ||
      getSessionAttachments(sid).length > 0 ||
      getSessionSnippets(sid).length > 0;
    plusBtn.classList.toggle("is-active", hasPicked);
  }
  const modelBtn = document.querySelector('[data-combo="composer-model"]');
  if (modelBtn && state.activeDetail) {
    const ms = resolveComposerModelState(state.activeDetail);
    modelBtn.classList.toggle("is-active", Boolean(ms.savedModel || ms.curEffort));
  }
  if (!skipHistorySync) mobileHistory.scheduleSync();
}

// Prevent collapsing text selection before quote pill click fires
document.addEventListener("mousedown", (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest("#quote-float-btn")) {
    e.preventDefault();
    return;
  }
  if (
    isPhoneViewport() &&
    e.button === 0 &&
    e.target instanceof HTMLTextAreaElement &&
    e.target.id === "composer-input" &&
    document.activeElement !== e.target
  ) {
    e.preventDefault();
    e.target.focus({ preventScroll: true });
  }
});

document.addEventListener("pointerover", (e) => {
  if (state.batchMode) return;
  const itemEl = e.target instanceof Element ? e.target.closest('[data-action="select-session"]') : null;
  if (!itemEl) return;
  const id = itemEl.dataset.id || "";
  if (!id || id === state.selectedId || getDetailCache(id)?.session) return;
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    void prefetchSessionDetail(id);
  }, 90);
});

document.addEventListener("focusin", (e) => {
  if (state.batchMode) return;
  const itemEl = e.target instanceof Element ? e.target.closest('[data-action="select-session"]') : null;
  if (!itemEl) return;
  const id = itemEl.dataset.id || "";
  if (!id || id === state.selectedId || getDetailCache(id)?.session) return;
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    void prefetchSessionDetail(id);
  }, 90);
});

// Event delegation
document.addEventListener("click", async (e) => {
  const clickTarget = e.target instanceof Element ? e.target : null;
  const rawAnchor = clickTarget?.closest?.("a.md-link");
  if (rawAnchor) {
    const hrefAttr = rawAnchor.getAttribute("href") || "";
    const parsedFile = parseFileLink(hrefAttr);
    if (parsedFile) {
      e.preventDefault();
      await openWorkspaceFile(parsedFile.path, "", {
        line: parsedFile.line || 0,
        endLine: parsedFile.endLine || 0,
        openRightPanel: true,
      });
      return;
    }
  }
  if (
    state.openCombo &&
    !clickTarget?.closest("[data-combo-popover]") &&
    !clickTarget?.closest('[data-action="toggle-combo"]')
  ) {
    dismissOpenComboInPlace();
  }
  if (state.ringPopoverOpen && !clickTarget?.closest("#composer-ring-wrap")) {
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    patchRingWrapOnly();
  }
  if (state.mobileTopMenuOpen && !clickTarget?.closest('[data-combo-root="topbar-more"]')) {
    state.mobileTopMenuOpen = false;
    const menuEl = document.querySelector(".topbar-more-popover");
    if (menuEl) menuEl.remove();
    const menuBtn = document.querySelector('[data-action="toggle-topbar-menu"]');
    if (menuBtn) {
      menuBtn.classList.remove("is-open");
      menuBtn.setAttribute("aria-expanded", "false");
    }
    mobileHistory.scheduleSync();
  }
  if (state.rttPopoverOpen && !clickTarget?.closest(".rtt-wrap")) {
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
    for (const pop of document.querySelectorAll("#rtt-popover")) pop.remove();
    mobileHistory.scheduleSync();
  }
  const previewImgEl =
    !clickTarget?.closest("[data-action], a") &&
    clickTarget?.closest?.("img.md-img, img.composer-att-thumb, .wb-image-checker img");
  if (previewImgEl instanceof HTMLImageElement && (previewImgEl.currentSrc || previewImgEl.src)) {
    state.lightboxImage = {
      src: previewImgEl.currentSrc || previewImgEl.src,
      alt: previewImgEl.alt || "",
    };
    render();
    return;
  }
  const stopProp = e.target.closest("[data-stop-prop]");
  const actionEl = e.target.closest("[data-action]");
  if (!actionEl) return;
  if (
    stopProp &&
    actionEl.dataset.action === "close-modals" &&
    actionEl !== e.target &&
    !actionEl.closest(".modal-head, .modal-foot")
  ) {
    return;
  }

  const action = actionEl.dataset.action;

  if (state.mobileTopMenuOpen && action !== "toggle-topbar-menu" && action !== "probe-link-rtt") {
    state.mobileTopMenuOpen = false;
  }
  if (state.rttPopoverOpen && action !== "toggle-rtt-popover" && action !== "probe-link-rtt") {
    state.rttPopoverOpen = false;
    state.rttPopoverOrigin = "";
  }

  if (action === "toggle-topbar-menu") {
    state.mobileTopMenuOpen = !state.mobileTopMenuOpen;
    render();
    if (
      state.mobileTopMenuOpen &&
      isLiveTransportOpen() &&
      !state.netStats.probing &&
      (state.netStats.lastRttMs === null || Date.now() - Number(state.netStats.lastMeasuredAt || 0) > 10000)
    ) {
      void measureQuietBaselinePing();
    }
    return;
  }

  if (action === "toggle-rtt-popover") {
    const wrap = actionEl.closest("[data-rtt-origin]");
    const originKey = wrap?.dataset?.rttOrigin || "desktop";
    if (state.rttPopoverOpen && state.rttPopoverOrigin === originKey) {
      state.rttPopoverOpen = false;
      state.rttPopoverOrigin = "";
    } else {
      state.rttPopoverOpen = true;
      state.rttPopoverOrigin = originKey;
    }
    render();
    if (state.rttPopoverOpen && !state.netStats.probing && Date.now() - Number(state.netStats.lastMeasuredAt || 0) > 4000) {
      void runActiveLinkProbe();
    }
    return;
  }

  if (action === "probe-link-rtt") {
    await runActiveLinkProbe();
    return;
  }

  if (action === "toggle-mobile-filters") {
    state.mobileFilterExpanded = !state.mobileFilterExpanded;
    const drawer = document.getElementById("mobile-filter-drawer");
    if (drawer) {
      drawer.classList.toggle("is-open", Boolean(state.mobileFilterExpanded));
      actionEl.setAttribute("aria-expanded", state.mobileFilterExpanded ? "true" : "false");
      const hasAny =
        state.engineFilters.length + state.projectFilters.length + (state.batchMode ? 1 : 0) + (state.hiddenSessionIds.size > 0 ? 1 : 0) > 0;
      actionEl.classList.toggle("is-active", Boolean(state.mobileFilterExpanded || hasAny));
    } else {
      render();
    }
    return;
  }

  if (action === "toggle-theme") {
    applyTheme(nextThemeMode(state.theme));
    render();
    return;
  }

  if (action === "set-theme") {
    applyTheme(actionEl.dataset.theme || "auto");
    render();
    return;
  }

  if (action === "set-lang") {
    const next = actionEl.dataset.lang || "auto";
    state.langPref = next;
    localStorage.setItem("lmcp_ui_lang", next);
    syncLanguage();
    render();
    return;
  }

  if (action === "toggle-pc-sidebar") {
    state.pcSidebarCollapsed = !state.pcSidebarCollapsed;
    render();
    return;
  }

  if (action === "toggle-tablet-drawer") {
    state.tabletDrawerOpen = !state.tabletDrawerOpen;
    if (state.tabletDrawerOpen && isTabletViewport()) {
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
    }
    patchDrawerClassesOnly();
    return;
  }

  if (action === "close-drawers") {
    state.tabletDrawerOpen = false;
    if (isDrawerRightViewport()) {
      if (state.rightPanelOpen) persistActiveRightWorkspaceState();
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
    }
    patchDrawerClassesOnly();
    return;
  }

  if (action === "toggle-right-panel") {
    if (state.rightPanelOpen) {
      persistActiveRightWorkspaceState();
    }
    state.rightPanelOpen = !state.rightPanelOpen;
    localStorage.setItem("lmcp_ui_right_open", state.rightPanelOpen ? "1" : "0");
    if (state.rightPanelOpen && isTabletViewport()) state.tabletDrawerOpen = false;
    patchDrawerClassesOnly();
    if (state.rightPanelOpen) {
      await syncRightPanelForSession();
    }
    return;
  }

  if (action === "set-right-tab") {
    const tab = normalizeRightTab(actionEl.dataset.tab || "files");
    if (state.rightTab === "files" && tab !== "files") {
      persistActiveRightWorkspaceState();
    }
    state.rightTab = tab;
    localStorage.setItem("lmcp_ui_right_tab", tab);
    patchRightPane();
    await syncRightPanelForSession();
    syncLiveSubscription();
    if (tab === "shell") {
      focusShellTerminalInput();
    }
    return;
  }

  if (action === "toggle-combo") {
    const combo = actionEl.dataset.combo || "";
    const isPlusGroup = combo === "plus" && (state.openCombo === "plus" || state.openCombo === "mention" || state.openCombo === "skills");
    if (state.openCombo === combo || isPlusGroup) {
      state.openCombo = "";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      render();
      return;
    }
    state.openCombo = combo;
    state.openComboFromPlus = false;
    state.comboQuery = "";
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    if (combo === "skills" && !state.skillsLoaded) {
      await ensureSkillsLoaded();
    }
    if (combo === "composer-model" && state.activeDetail?.engine) {
      const cat = resolveEngineCatalog(state.activeDetail.engine);
      if (
        state.activeDetail.engine === "antigravity" &&
        !state.modelsAutoRefreshed &&
        (!cat?.models || cat.models.length === 0 || Boolean(cat.modelsIncomplete))
      ) {
        state.modelsAutoRefreshed = true;
        void refreshModelsCatalog({ refresh: false });
      }
    }
    render();
    return;
  }

  if (action === "plus-upload-file") {
    dismissOpenComboInPlace();
    const inp = document.getElementById("composer-file-input");
    if (inp) {
      inp.value = "";
      inp.click();
    }
    return;
  }

  if (action === "plus-open-mention") {
    state.openCombo = "mention";
    state.openComboFromPlus = true;
    state.comboQuery = "";
    render();
    await loadMentionFiles(getActiveWorkspaceCwd(), "");
    return;
  }

  if (action === "plus-open-skills") {
    state.openCombo = "skills";
    state.openComboFromPlus = true;
    state.comboQuery = "";
    if (!state.skillsLoaded) await ensureSkillsLoaded();
    render();
    return;
  }

  if (action === "plus-open-env-secret" || action === "open-env-secret-from-sniff") {
    if (!getActiveWorkspaceCwd()) return;
    dismissOpenComboInPlace();
    openEnvSecretModal();
    return;
  }

  if (action === "dismiss-env-secret-sniff") {
    const sid = state.activeDetail?.id;
    if (sid) {
      const matched = resolveComposerSecretBannerState(state.activeDetail);
      if (matched?.secretHash) {
        let set = state.dismissedSecretHashesBySession.get(sid);
        if (!set) {
          set = new Set();
          state.dismissedSecretHashesBySession.set(sid, set);
        }
        set.add(matched.secretHash);
      }
      patchComposerSecretBanner();
    }
    return;
  }

  if (action === "toggle-env-secret-visibility") {
    state.envSecretVisible = !state.envSecretVisible;
    const inp = document.getElementById("env-secret-value-input");
    const wb = wbCopy();
    if (inp) {
      inp.type = state.envSecretVisible ? "text" : "password";
      inp.focus();
    }
    const label = state.envSecretVisible ? wb.envSecretHide || "Hide secret" : wb.envSecretShow || "Show secret";
    actionEl.innerHTML = state.envSecretVisible ? ICONS.eyeOff : ICONS.eye;
    actionEl.setAttribute("aria-label", label);
    actionEl.title = label;
    return;
  }

  if (action === "plus-back-menu") {
    state.openCombo = "plus";
    state.openComboFromPlus = false;
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "mention-open-dir") {
    const rel = actionEl.dataset.rel || "";
    state.comboQuery = "";
    await loadMentionFiles(state.mentionCwd || getActiveWorkspaceCwd(), rel);
    return;
  }

  if (action === "mention-go-up") {
    const parts = String(state.mentionSub || "").split("/").filter(Boolean);
    parts.pop();
    state.comboQuery = "";
    await loadMentionFiles(state.mentionCwd || getActiveWorkspaceCwd(), parts.join("/"));
    return;
  }

  if (action === "pick-mention-file") {
    const rel = actionEl.dataset.rel || "";
    const sid = state.activeDetail?.id || "";
    if (rel && sid) {
      const cur = String(state.draftBySession.get(sid) || "");
      const trimmedTail = cur.replace(/(^|\s)@$/, "$1");
      state.draftBySession.set(sid, trimmedTail);
      appendToComposerDraft(`\`@${rel}\` `);
    }
    dismissOpenComboInPlace();
    return;
  }

  if (action === "remove-attachment") {
    const localId = actionEl.dataset.localId || "";
    const sid = state.activeDetail?.id || "";
    if (!localId || !sid) return;
    const prev = state.attachmentsBySession.get(sid) || [];
    const target = prev.find((a) => a.localId === localId);
    if (target?.localPreviewUrl) {
      try { URL.revokeObjectURL(target.localPreviewUrl); } catch {}
    }
    state.attachmentsBySession.set(sid, prev.filter((a) => a.localId !== localId));
    patchComposerAttachmentTray();
    patchComposerSendButton();
    return;
  }

  if (action === "remove-snippet") {
    const snipId = actionEl.dataset.snippetId || "";
    const sid = state.activeDetail?.id || "";
    if (!snipId || !sid) return;
    const prev = state.pastedSnippetsBySession.get(sid) || [];
    state.pastedSnippetsBySession.set(sid, prev.filter((s) => s.id !== snipId));
    patchComposerAttachmentTray();
    patchComposerSendButton();
    return;
  }

  if (action === "toggle-snippet-preview") {
    const snipId = actionEl.dataset.snippetId || "";
    const sid = state.activeDetail?.id || "";
    if (!snipId || !sid) return;
    const prev = state.pastedSnippetsBySession.get(sid) || [];
    state.pastedSnippetsBySession.set(
      sid,
      prev.map((s) => (s.id === snipId ? { ...s, expanded: !s.expanded } : { ...s, expanded: false }))
    );
    patchComposerAttachmentTray();
    return;
  }

  if (action === "toggle-ring-popover") {
    state.ringPopoverPinned = !state.ringPopoverPinned;
    state.ringPopoverOpen = state.ringPopoverPinned;
    if (state.ringPopoverOpen) {
      dismissOpenComboInPlace();
      if (!state.quotaData && !state.quotaLoading) {
        void loadQuotaOverview({ refresh: false });
      }
    }
    patchRingWrapOnly();
    return;
  }

  if (action === "close-composer-popover") {
    dismissOpenComboInPlace();
    return;
  }

  if (action === "filter-engine" || action === "filter-project") {
    const isEng = action === "filter-engine";
    const val = isEng ? actionEl.dataset.engine || "all" : actionEl.dataset.project || "all";
    const list = isEng ? [...state.engineFilters] : [...state.projectFilters];
    let next = [];
    if (val !== "all") {
      const idx = list.indexOf(val);
      next = idx >= 0 ? list.filter((x) => x !== val) : [...list, val];
    }
    if (isEng) state.engineFilters = next;
    else state.projectFilters = next;
    syncLegacyFilterMirrors();

    const rootCombo = document.querySelector(`[data-combo-root="${isEng ? "engine" : "project"}"]`);
    if (rootCombo) {
      const listEl = rootCombo.querySelector("#combo-list-region");
      if (listEl) listEl.innerHTML = renderComboListMarkup(isEng ? "engine" : "project");
      const trigText = rootCombo.querySelector(".combo-trigger-text");
      const summ = isEng ? getEngineTriggerSummary() : getProjectTriggerSummary();
      if (trigText) {
        trigText.innerHTML = `<span>${esc(summ.label)}</span>${Number(summ.count) > 0 || isEng ? `<span class="combo-trigger-count">${esc(summ.count)}</span>` : ""}`;
      }
      const pop = rootCombo.querySelector("[data-combo-popover]");
      if (pop) {
        const prevFoot = pop.querySelector(".combo-foot");
        if (next.length > 0) {
          const footHtml = `<div class="combo-foot"><span class="combo-foot-meta">${esc(summ.label)}</span><button type="button" class="btn btn-ghost btn-compact" data-action="clear-combo-filter" data-combo="${isEng ? "engine" : "project"}">${esc(UI_COPY.session.clearFilter || "Clear")}</button></div>`;
          if (prevFoot) prevFoot.outerHTML = footHtml;
          else pop.insertAdjacentHTML("beforeend", footHtml);
        } else if (prevFoot) {
          prevFoot.remove();
        }
      }
    }
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    clearTimeout(filterRefreshTimer);
    filterRefreshTimer = setTimeout(() => {
      void refreshSessionsSlice();
    }, 90);
    return;
  }

  if (action === "clear-combo-filter") {
    const kind = actionEl.dataset.combo || "";
    if (kind === "engine") state.engineFilters = [];
    if (kind === "project") state.projectFilters = [];
    syncLegacyFilterMirrors();
    state.openCombo = "";
    state.comboQuery = "";
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    const comboEl = document.getElementById("filter-combos-region");
    if (comboEl) comboEl.innerHTML = renderFilterCombosMarkup();
    await refreshSessionsSlice();
    return;
  }

  if (action === "toggle-list-pause") {
    state.listRefreshPaused = !state.listRefreshPaused;
    patchListPauseButtonOnly();
    if (!state.listRefreshPaused) {
      resetProjectOrderAnchor();
      flushPendingListUpdates({ force: true });
      void refreshSessionsSlice();
    }
    return;
  }

  if (action === "toggle-batch-mode") {
    state.batchMode = !state.batchMode;
    if (!state.batchMode) {
      state.selectedBatchIds.clear();
      state.lastBatchAnchorId = "";
    }
    render();
    return;
  }

  if (action === "batch-select-all") {
    for (const s of getFilteredSessions()) {
      state.selectedBatchIds.add(s.id);
    }
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "batch-clear") {
    state.selectedBatchIds.clear();
    state.lastBatchAnchorId = "";
    patchSessionListOnly({ force: true });
    return;
  }

  if (action === "batch-copy-links" || action === "batch-copy-summary") {
    const picked = state.sessions.filter((s) => state.selectedBatchIds.has(s.id));
    if (picked.length === 0) return;
    const text =
      action === "batch-copy-links"
        ? picked.map((s) => `${window.location.origin}${buildSessionUrl(s)}`).join("\n")
        : picked
            .map(
              (s) =>
                `- [${engineLabel(s.engine)}] ${s.title || UI_COPY.session.untitled}${s.cwd ? ` (${shortPath(s.cwd)})` : ""}\n  ${window.location.origin}${buildSessionUrl(s)}`
            )
            .join("\n");
    const ok = await copyPlainText(text);
    if (ok) {
      pushToast((UI_COPY.session.batchCopiedToast || "Copied {count} sessions").replace("{count}", String(picked.length)));
    }
    return;
  }

  if (action === "batch-hide") {
    const count = state.selectedBatchIds.size;
    if (count === 0) return;
    for (const id of state.selectedBatchIds) {
      state.hiddenSessionIds.add(id);
    }
    writeJsonStorage(HIDDEN_SESSIONS_KEY, Array.from(state.hiddenSessionIds));
    state.selectedBatchIds.clear();
    state.lastBatchAnchorId = "";
    state.batchMode = false;
    pushToast((UI_COPY.session.batchHiddenToast || "Hid {count} sessions").replace("{count}", String(count)));
    render();
    return;
  }

  if (action === "batch-unhide-all") {
    state.hiddenSessionIds.clear();
    writeJsonStorage(HIDDEN_SESSIONS_KEY, []);
    pushToast(UI_COPY.session.batchRestoredToast || "Restored all hidden sessions");
    render();
    return;
  }

  if (action === "load-older-turns") {
    if (state.selectedId) {
      await loadOlderTurns(state.selectedId, { manual: true });
    }
    return;
  }

  if (action === "set-session-view") {
    const nextView = actionEl.dataset.view === "recent" ? "recent" : "projects";
    if (state.sessionView !== nextView) {
      state.sessionView = nextView;
      state.visibleRecentLimit = 40;
      state.visibleProjectGroupLimit = 20;
      state.projectItemWindow.clear();
      localStorage.setItem("lmcp_ui_session_view", nextView);
      resetProjectOrderAnchor();
      for (const b of document.querySelectorAll('[data-action="set-session-view"]')) {
        b.classList.toggle("is-active", b.dataset.view === nextView);
      }
      if (!patchSessionListOnly({ force: true })) {
        render();
      } else {
        bindSessionListSentinelObserver(document.getElementById("session-list-region"));
      }
      void refreshSessionsSlice().then(() => {
        patchSessionListOnly({ force: true });
        bindSessionListSentinelObserver(document.getElementById("session-list-region"));
      });
    }
    return;
  }

  if (action === "toggle-project-section") {
    const key = actionEl.dataset.projectKey || "";
    if (!key) return;
    const grp = state.stats?.projectGroups?.find((g) => g.key === key);
    const loadedItems = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === key);
    const currentlyOpen = state.expandedProjects.has(key)
      ? Boolean(state.expandedProjects.get(key))
      : loadedItems.length > 0 || Boolean(grp?.runningCount);
    const nextOpen = !currentlyOpen;
    state.expandedProjects.set(key, nextOpen);
    patchLiveRegions({ forceList: true });
    if (nextOpen && loadedItems.length === 0 && grp && grp.totalCount > 0) {
      await loadMoreProjectSessions(key, 10);
    }
    return;
  }

  if (action === "load-more-project") {
    const key = actionEl.dataset.projectKey || "";
    if (!key) return;
    const grp = state.stats?.projectGroups?.find((g) => g.key === key);
    const defaultCap = grp?.isUngrouped ? 20 : 12;
    const curCap = Math.max(defaultCap, Number(state.projectItemWindow.get(key) || defaultCap));
    const loadedInProj = state.sessions.filter((s) => (s.projectKey || "__ungrouped__") === key).length;
    state.projectItemWindow.set(key, curCap + 20);
    if (loadedInProj > curCap) {
      patchSessionListOnly({ force: true });
    } else {
      await loadMoreProjectSessions(key, 15);
    }
    return;
  }

  if (action === "load-more-recent") {
    await loadMoreRecentSessions();
    return;
  }

  if (action === "pick-create-engine") {
    state.createEngine = actionEl.dataset.engine || state.createEngine;
    syncCreateModelSelection(state.createEngine, { resetFromSaved: true });
    state.openCombo = "";
    state.comboQuery = "";
    render();
    const cat = resolveEngineCatalog(state.createEngine);
    if (!cat || !Array.isArray(cat.models) || cat.models.length === 0 || cat.modelsIncomplete) {
      void refreshModelsCatalog({ refresh: false });
    }
    return;
  }

  if (action === "refresh-create-models") {
    await refreshModelsCatalog({ refresh: true });
    return;
  }

  if (action === "pick-create-cwd") {
    state.createCwd = actionEl.dataset.path || state.createCwd;
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-create-model") {
    const eng = state.createEngine;
    const nextModel = actionEl.dataset.model || "";
    state.createModel = nextModel;
    setSavedModelPref(eng, nextModel);
    if (eng === "antigravity") {
      state.createEffort = "";
      setSavedEffortPref(eng, "");
    }
    const cat = resolveEngineCatalog(eng);
    const efforts = resolveEffortOptionsForEngine(eng, nextModel || cat?.defaultModel || "");
    if (state.createEffort && !efforts.includes(state.createEffort)) {
      state.createEffort = "";
      setSavedEffortPref(eng, "");
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-create-effort") {
    const eng = state.createEngine;
    const nextEff = actionEl.dataset.effort || "";
    if (eng === "antigravity" && nextEff) {
      const cs = resolveCreateModelState(eng);
      const normId = normalizeModelIdForCatalog(eng, cs.activeModelId);
      const baseId = normId.replace(/-(max|xhigh|high|medium|low|none)$/i, "");
      const sibling = cs.models.find((m) => normalizeModelIdForCatalog(eng, m?.id) === `${baseId}-${nextEff}`);
      if (sibling) {
        state.createModel = sibling.id;
        state.createEffort = "";
        setSavedModelPref(eng, sibling.id);
        setSavedEffortPref(eng, "");
      } else {
        state.createEffort = nextEff;
        setSavedEffortPref(eng, nextEff);
      }
    } else {
      state.createEffort = nextEff;
      setSavedEffortPref(eng, nextEff);
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-composer-model" && state.activeDetail) {
    const eng = state.activeDetail.engine;
    const nextModel = actionEl.dataset.model || "";
    setSavedModelPref(eng, nextModel);
    if (eng === "antigravity") setSavedEffortPref(eng, "");
    const efforts = resolveEffortOptionsForEngine(eng, nextModel);
    const curEff = getSavedEffortPref(eng);
    if (curEff && !efforts.includes(curEff)) {
      setSavedEffortPref(eng, "");
    }
    state.openCombo = "";
    state.comboQuery = "";
    render();
    return;
  }

  if (action === "pick-composer-effort" && state.activeDetail) {
    const eng = state.activeDetail.engine;
    const nextEff = actionEl.dataset.effort || "";
    if (eng === "antigravity" && nextEff) {
      const ms = resolveComposerModelState(state.activeDetail);
      const normId = normalizeModelIdForCatalog(eng, ms.activeModelId);
      const baseId = normId.replace(/-(max|xhigh|high|medium|low|none)$/i, "");
      const sibling = ms.models.find((m) => normalizeModelIdForCatalog(eng, m?.id) === `${baseId}-${nextEff}`);
      if (sibling) {
        setSavedModelPref(eng, sibling.id);
        setSavedEffortPref(eng, "");
      } else {
        setSavedEffortPref(eng, nextEff);
      }
    } else {
      setSavedEffortPref(eng, nextEff);
    }
    const pop = document.querySelector('[data-combo-popover="composer-model"]');
    if (pop) {
      const listEl = pop.querySelector("#combo-list-region");
      if (listEl && eng === "antigravity") {
        const prevTop = listEl.scrollTop;
        listEl.innerHTML = renderComboListMarkup("composer-model");
        listEl.scrollTop = prevTop;
      }
      const effWrap = pop.querySelector(".composer-effort-section");
      if (effWrap) effWrap.outerHTML = renderComposerEffortSegmentedMarkup(state.activeDetail);
      const modelBtn = document.querySelector('#composer-form [data-combo="composer-model"]');
      if (modelBtn) {
        const tmp = document.createElement("div");
        tmp.innerHTML = renderComposerModelSelectorsMarkup(state.activeDetail);
        const nextBtn = tmp.querySelector('[data-combo="composer-model"]');
        if (nextBtn) modelBtn.outerHTML = nextBtn.outerHTML;
      }
      positionComposerPopovers();
    } else {
      render();
    }
    return;
  }

  if (action === "toggle-skill-item") {
    const sk = actionEl.dataset.skill || "";
    const sid = state.activeDetail?.id || "";
    if (!sk || !sid) return;
    const prev = state.selectedSkillsBySession.get(sid) || [];
    const next = prev.includes(sk) ? prev.filter((x) => x !== sk) : [...prev, sk];
    state.selectedSkillsBySession.set(sid, next);
    if (String(state.draftBySession.get(sid) || "").trim() === "/") {
      state.draftBySession.set(sid, "");
    }
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "toggle-capability-item") {
    const capId = actionEl.dataset.cap || "";
    const sid = state.activeDetail?.id || "";
    if (!capId || !sid) return;
    const prev = state.selectedCapabilitiesBySession.get(sid) || [];
    const next = prev.includes(capId) ? prev.filter((x) => x !== capId) : [...prev, capId];
    state.selectedCapabilitiesBySession.set(sid, next);
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "remove-skill-chip") {
    const sk = actionEl.dataset.skill || "";
    const sid = state.activeDetail?.id || "";
    if (!sk || !sid) return;
    const prev = state.selectedSkillsBySession.get(sid) || [];
    state.selectedSkillsBySession.set(sid, prev.filter((x) => x !== sk));
    render();
    return;
  }

  if (action === "remove-capability-chip") {
    const capId = actionEl.dataset.cap || "";
    const sid = state.activeDetail?.id || "";
    if (!capId || !sid) return;
    const prev = state.selectedCapabilitiesBySession.get(sid) || [];
    state.selectedCapabilitiesBySession.set(sid, prev.filter((x) => x !== capId));
    render();
    return;
  }

  if (action === "toggle-preset-item") {
    const presetId = actionEl.dataset.preset || "";
    const sid = state.activeDetail?.id || "";
    if (!presetId || !sid) return;
    const prev = state.selectedPresetsBySession.get(sid) || [];
    const next = prev.includes(presetId) ? prev.filter((x) => x !== presetId) : [...prev, presetId];
    state.selectedPresetsBySession.set(sid, next);
    const listEl = document.getElementById("combo-list-region");
    const prevTop = listEl ? listEl.scrollTop : 0;
    render();
    const nextList = document.getElementById("combo-list-region");
    if (nextList) nextList.scrollTop = prevTop;
    return;
  }

  if (action === "remove-preset-chip") {
    const presetId = actionEl.dataset.preset || "";
    const sid = state.activeDetail?.id || "";
    if (!presetId || !sid) return;
    const prev = state.selectedPresetsBySession.get(sid) || [];
    state.selectedPresetsBySession.set(sid, prev.filter((x) => x !== presetId));
    render();
    return;
  }

  if (action === "quote-selection") {
    const quoted = state.quoteText;
    hideQuotePill();
    try { window.getSelection()?.removeAllRanges?.(); } catch {}
    if (!quoted) return;
    const block = quoted
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    appendToComposerDraft(`${block}\n\n`);
    pushToast(wbCopy().quotedToast || "Quoted");
    return;
  }

  if (action === "files-open-dir") {
    const rel = actionEl.dataset.rel || "";
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), rel);
    return;
  }

  if (action === "files-go-up") {
    const parts = String(state.filesSub || "").split("/").filter(Boolean);
    parts.pop();
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), parts.join("/"));
    return;
  }

  if (action === "files-refresh") {
    await loadWorkspaceFiles(state.filesCwd || getActiveWorkspaceCwd(), state.filesSub, { preserveScroll: true });
    return;
  }

  if (action === "files-start-create-file") {
    startWorkspaceCreate("file");
    return;
  }

  if (action === "files-start-create-dir") {
    startWorkspaceCreate("dir");
    return;
  }

  if (action === "files-cancel-create") {
    state.filesCreatingKind = "";
    state.filesCreateDraft = "";
    state.filesCreateError = "";
    state.filesCreateBusy = false;
    patchRightPane();
    return;
  }

  if (action === "files-toggle-select-mode") {
    state.filesCreatingKind = "";
    state.filesCreateDraft = "";
    state.filesCreateError = "";
    state.filesSelectMode = !state.filesSelectMode;
    state.filesSelectedPaths.clear();
    state.filesLastSelectAnchor = "";
    patchRightPane();
    return;
  }

  if (action === "files-toggle-select") {
    const targetPath = actionEl.dataset.path || "";
    if (!targetPath) return;
    if (e.shiftKey && state.filesLastSelectAnchor && state.filesLastSelectAnchor !== targetPath) {
      const paths = state.filesEntries.map((ent) => ent.path);
      const a = paths.indexOf(state.filesLastSelectAnchor);
      const b = paths.indexOf(targetPath);
      if (a >= 0 && b >= 0) {
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        const shouldSelect = !state.filesSelectedPaths.has(targetPath);
        for (let idx = start; idx <= end; idx += 1) {
          if (shouldSelect) state.filesSelectedPaths.add(paths[idx]);
          else state.filesSelectedPaths.delete(paths[idx]);
        }
        state.filesLastSelectAnchor = targetPath;
        patchRightPane();
        return;
      }
    }
    if (state.filesSelectedPaths.has(targetPath)) {
      state.filesSelectedPaths.delete(targetPath);
    } else {
      state.filesSelectedPaths.add(targetPath);
    }
    state.filesLastSelectAnchor = targetPath;
    patchRightPane();
    return;
  }

  if (action === "files-select-all") {
    for (const ent of state.filesEntries) {
      if (ent?.path) state.filesSelectedPaths.add(ent.path);
    }
    patchRightPane();
    return;
  }

  if (action === "files-select-clear") {
    state.filesSelectedPaths.clear();
    state.filesLastSelectAnchor = "";
    patchRightPane();
    return;
  }

  if (action === "files-batch-cite") {
    const selected = state.filesEntries.filter((ent) => state.filesSelectedPaths.has(ent.path) && ent.relPath);
    if (selected.length > 0) {
      const refs = selected.map((ent) => `\`@${ent.relPath}\``).join(" ");
      appendToComposerDraft(`${refs} `);
      pushToast(wbCopy().quotedToast || "Inserted");
    }
    return;
  }

  if (action === "files-delete-one") {
    const targetPath = actionEl.dataset.path || "";
    const relPath = actionEl.dataset.rel || "";
    const name = actionEl.dataset.name || "";
    const kind = actionEl.dataset.kind === "dir" ? "dir" : "file";
    if (targetPath) {
      openWorkspaceDeleteConfirm([{ path: targetPath, relPath: relPath || name, name: name || relPath, kind }]);
    }
    return;
  }

  if (action === "files-delete-open") {
    const f = state.openFile;
    if (f?.path) {
      openWorkspaceDeleteConfirm([{ path: f.path, relPath: f.relPath || f.name, name: f.name, kind: "file" }]);
    }
    return;
  }

  if (action === "files-delete-selected") {
    const selected = state.filesEntries
      .filter((ent) => state.filesSelectedPaths.has(ent.path))
      .map((ent) => ({ path: ent.path, relPath: ent.relPath || ent.name, name: ent.name, kind: ent.kind }));
    if (selected.length > 0) {
      openWorkspaceDeleteConfirm(selected);
    }
    return;
  }

  if (action === "files-confirm-delete") {
    await confirmWorkspaceDelete();
    return;
  }

  if (action === "open-file-link") {
    const filePath = actionEl.dataset.filePath || "";
    const line = Number(actionEl.dataset.fileLine || 0) || 0;
    const endLine = Number(actionEl.dataset.fileEndLine || 0) || 0;
    if (filePath) {
      await openWorkspaceFile(filePath, "", { line, endLine, openRightPanel: true });
    }
    return;
  }

  if (action === "file-set-mode") {
    const mode = actionEl.dataset.mode === "source" ? "source" : "preview";
    if (state.openFile) {
      state.fileEditing = false;
      state.fileViewMode = mode;
      persistActiveRightWorkspaceState();
      patchRightPane();
    }
    return;
  }

  if (action === "files-open-file") {
    const filePath = actionEl.dataset.path || "";
    const rel = actionEl.dataset.rel || "";
    if (filePath) await openWorkspaceFile(filePath, rel);
    return;
  }

  if (action === "files-back-list") {
    wkDisposeMedia(state.openFile);
    state.openFile = null;
    state.openFileHighlight = null;
    state.pendingRightScroll = null;
    state.fileEditing = false;
    const projKey = state.filesProjectKey || getActiveWorkspaceProjectContextKey();
    if (projKey) {
      updateStoredWorkspaceProjectContext(getSafeLocalStorage(), workspaceContextMemMap, projKey, {
        openFilePath: "",
        openFileRelPath: "",
        previewScrollTop: 0,
        previewScrollLeft: 0,
      });
    }
    if (state.filesEntries.length === 0 && !state.filesLoading) {
      const targetCwd = state.filesCwd || getActiveWorkspaceCwd();
      if (targetCwd) {
        await loadWorkspaceFiles(targetCwd, state.filesSub || "");
        return;
      }
    }
    patchRightPane();
    return;
  }

  if (action === "file-toggle-raw") {
    const wk = await ensureWorkspaceKit();
    wk.toggleImagePreviewChannel(state.openFile, {
      onUpdate: () => patchRightPane(),
    });
    return;
  }

  if (action === "file-start-edit") {
    if (state.openFile?.kind === "text" && state.openFile.editable) {
      state.fileEditing = true;
      state.fileDraft = String(state.openFile.content || "");
      patchRightPane();
      document.getElementById("file-editor-input")?.focus();
    }
    return;
  }

  if (action === "file-cancel-edit") {
    state.fileEditing = false;
    state.fileDraft = String(state.openFile?.content || "");
    patchRightPane();
    return;
  }

  if (action === "file-save") {
    await saveOpenWorkspaceFile();
    return;
  }

  if (action === "insert-file-ref") {
    const ref = actionEl.dataset.ref || "";
    if (ref) {
      appendToComposerDraft(`\`@${ref}\` `);
      pushToast(wbCopy().quotedToast || "Inserted");
    }
    return;
  }

  if (action === "diff-refresh") {
    await loadWorkspaceDiff(getActiveWorkspaceCwd());
    return;
  }

  if (action === "diff-open-file") {
    const rel = actionEl.dataset.rel || "";
    const baseCwd = state.diffCwd || getActiveWorkspaceCwd();
    if (!rel || !baseCwd) return;
    const sep = baseCwd.includes("\\") ? "\\" : "/";
    const fullPath = `${baseCwd.replace(/[\\/]+$/, "")}${sep}${rel.replace(/\//g, sep)}`;
    state.rightTab = "files";
    localStorage.setItem("lmcp_ui_right_tab", "files");
    await openWorkspaceFile(fullPath, rel);
    return;
  }

  if (action === "shell-new") {
    await openNewShell();
    syncLiveSubscription();
    return;
  }

  if (action === "shell-select") {
    const sid = actionEl.dataset.shellId || "";
    if (!sid) return;
    state.activeShellId = sid;
    state.shellCompletions = null;
    syncLiveSubscription();
    await fetchShellOutput(sid, { full: !state.shellChunksById.has(sid) });
    patchRightPane();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-interrupt" && state.activeShellId) {
    await interruptActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-clear" && state.activeShellId) {
    await clearActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-copy" && state.activeShellId) {
    const chunks = state.shellChunksById.get(state.activeShellId) || [];
    const plain = stripAnsiControls(chunks.map((c) => c.data).join(""));
    const ok = await copyPlainText(plain);
    if (ok) pushToast(wbCopy().shellCopied || "Copied");
    return;
  }

  if (action === "shell-apply-completion") {
    const idx = Number(actionEl.dataset.idx);
    if (Number.isInteger(idx)) applyShellCompletionCandidate(idx);
    return;
  }

  if (action === "shell-quick-key") {
    const key = actionEl.dataset.key || "";
    if (key === "tab") await handleActiveShellTabComplete();
    else if (key === "esc") {
      if (state.shellCompletions) {
        state.shellCompletions = null;
        patchShellLiveLineOnly();
      } else {
        setShellDraftAndCaret("", 0);
      }
    } else if (key === "up") navigateShellHistory(-1);
    else if (key === "down") navigateShellHistory(1);
    else if (key === "ctrl-c") await interruptActiveShell();
    else if (key === "ctrl-d") await sendActiveShellEof();
    else if (key === "ctrl-l") await clearActiveShell();
    else if (key === "paste") await pasteIntoActiveShell();
    focusShellTerminalInput();
    return;
  }

  if (action === "shell-close" && state.activeShellId) {
    const closingId = state.activeShellId;
    await apiFetch("/api/ui/shell/close", {
      method: "POST",
      body: JSON.stringify({ id: closingId }),
    });
    state.shellChunksById.delete(closingId);
    state.shellSeqById.delete(closingId);
    state.shellCompletions = null;
    state.shells = state.shells.filter((s) => s.id !== closingId);
    state.activeShellId = state.shells[0]?.id || "";
    syncLiveSubscription();
    patchRightPane();
    return;
  }

  if (action === "clear-search") {
    state.searchQuery = "";
    resetProjectOrderAnchor();
    await refreshSessionsSlice();
    render();
    return;
  }

  if (action === "scroll-bottom") {
    scrollTimelineToBottom();
    return;
  }

  if (action === "dismiss-toast") {
    const tid = actionEl.dataset.toastId || "";
    if (tid) dismissToast(tid);
    return;
  }

  if (action === "reload-ui-version") {
    uiVersionReloading = true;
    window.location.reload();
    return;
  }

  if (action === "copy-raw") {
    const raw = actionEl.dataset.copy || "";
    const ok = await copyPlainText(raw);
    if (ok) pushToast(UI_COPY.session.copiedText);
    return;
  }

  if (action === "logout") {
    await apiFetch("/api/ui/logout", { method: "POST" });
    stopLiveTransport();
    abortOlderLoad();
    detailCache.clear();
    markdownHtmlCache.clear();
    state.batchMode = false;
    state.selectedBatchIds.clear();
    state.authenticated = false;
    state.activeDetail = null;
    window.location.reload();
    return;
  }

  if (action === "noop-rename-box") {
    return;
  }

  if (action === "start-rename-session") {
    const id = actionEl.dataset.id || "";
    const scope = actionEl.dataset.scope || "sidebar";
    if (id) startRenameSession(id, scope);
    return;
  }

  if (action === "commit-rename-session") {
    await commitRenameSession();
    return;
  }

  if (action === "cancel-rename-session") {
    cancelRenameSession();
    return;
  }

  if (action === "copy-session-title") {
    const id = actionEl.dataset.id || "";
    const target =
      (state.activeDetail && state.activeDetail.id === id ? state.activeDetail : null) ||
      state.sessions.find((s) => s.id === id);
    const text = String(target?.title || UI_COPY.session.untitled);
    try {
      await navigator.clipboard.writeText(text);
      pushToast(UI_COPY.session.titleCopied);
    } catch {
      pushToast(text);
    }
    return;
  }

  if (action === "select-session") {
    const id = actionEl.dataset.id || "";
    if (!id) return;
    if (state.batchMode) {
      const visible = getFilteredSessions();
      if (e.shiftKey && state.lastBatchAnchorId) {
        const aIdx = visible.findIndex((s) => s.id === state.lastBatchAnchorId);
        const bIdx = visible.findIndex((s) => s.id === id);
        if (aIdx >= 0 && bIdx >= 0) {
          const [lo, hi] = aIdx <= bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
          for (let i = lo; i <= hi; i++) {
            state.selectedBatchIds.add(visible[i].id);
          }
          state.lastBatchAnchorId = id;
          patchSessionListOnly();
          return;
        }
      }
      if (state.selectedBatchIds.has(id)) state.selectedBatchIds.delete(id);
      else state.selectedBatchIds.add(id);
      state.lastBatchAnchorId = id;
      patchSessionListOnly();
      return;
    }

    await selectSessionById(id);
    return;
  }

  if (action === "jump-session") {
    const targetId = actionEl.dataset.sessionId || "";
    if (targetId) await selectSessionById(targetId);
    return;
  }

  if (action === "open-tool-file") {
    const filePath = actionEl.dataset.path || "";
    if (filePath) await openToolFileInRightPanel(filePath);
    return;
  }

  if (action === "back-list") {
    enterBackToListState({ useRender: true });
    return;
  }

  if (action === "resume-active-session") {
    resumeActiveSession();
    return;
  }

  if (action === "toggle-process") {
    const key = actionEl.dataset.key || "";
    const wrap = actionEl.closest(".process-group");
    const currentlyOpen = wrap ? wrap.classList.contains("is-open") : false;
    state.userToggledGroups.set(key, {
      open: !currentlyOpen,
      updatedAt: Date.now(),
    });
    saveUserToggledGroups(state.userToggledGroups);
    patchLiveRegions({ forceTimeline: true });
    return;
  }

  if (action === "toggle-step") {
    const key = actionEl.dataset.key || "";
    const sessionId = actionEl.dataset.sessionId || state.activeDetail?.id || "";
    const stepId = actionEl.dataset.stepId || "";
    const needsFetch = actionEl.dataset.needsFetch !== "0";
    const willOpen = !state.expandedStepDetails.has(key);
    if (willOpen) state.expandedStepDetails.add(key);
    else state.expandedStepDetails.delete(key);
    patchLiveRegions({ forceTimeline: true });
    if (willOpen && needsFetch && sessionId && stepId) {
      void fetchStepDetail(sessionId, stepId);
    }
    return;
  }

  if (action === "retry-step-detail") {
    const sessionId = actionEl.dataset.sessionId || state.activeDetail?.id || "";
    const stepId = actionEl.dataset.stepId || "";
    if (sessionId && stepId) {
      void fetchStepDetail(sessionId, stepId, { force: true });
    }
    return;
  }

  if (action === "toggle-code-fold") {
    const codeKey = actionEl.dataset.codeKey || "";
    if (!codeKey) return;
    if (state.expandedCodeBlocks.has(codeKey)) state.expandedCodeBlocks.delete(codeKey);
    else state.expandedCodeBlocks.add(codeKey);
    patchLiveRegions({ forceTimeline: true });
    return;
  }

  if (action === "toggle-ask-option" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const qIdx = Number(actionEl.dataset.qIdx);
    const optIdx = Number(actionEl.dataset.optIdx);
    const questions = state.activeDetail.pendingQuestion?.questions;
    if (!sid || !Number.isInteger(qIdx) || !Number.isInteger(optIdx) || !Array.isArray(questions) || !questions[qIdx]) {
      return;
    }
    let sessionSel = state.selectedAskOptionsBySession.get(sid);
    if (!sessionSel) {
      sessionSel = new Map();
      state.selectedAskOptionsBySession.set(sid, sessionSel);
    }
    const q = questions[qIdx];
    const prevSet = sessionSel.get(qIdx) || new Set();
    const nextSet = new Set(prevSet);
    if (q.multiSelect) {
      if (nextSet.has(optIdx)) nextSet.delete(optIdx);
      else nextSet.add(optIdx);
    } else if (nextSet.has(optIdx) && nextSet.size === 1) {
      nextSet.clear();
    } else {
      nextSet.clear();
      nextSet.add(optIdx);
    }
    if (nextSet.size > 0) sessionSel.set(qIdx, nextSet);
    else sessionSel.delete(qIdx);
    const inner = document.querySelector("#timeline-region .timeline-inner");
    if (inner) {
      syncTimelineAskCard(inner, state.activeDetail);
    }
    return;
  }

  if (action === "fill-ask-reply" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const questions = state.activeDetail.pendingQuestion?.questions || [];
    const replyText = formatAskReplyText(questions, state.selectedAskOptionsBySession.get(sid));
    if (replyText) {
      appendToComposerDraft(replyText);
    }
    return;
  }

  if (action === "send-ask-reply" && state.activeDetail) {
    const sid = actionEl.dataset.sessionId || state.activeDetail.id;
    const questions = state.activeDetail.pendingQuestion?.questions || [];
    const replyText = formatAskReplyText(questions, state.selectedAskOptionsBySession.get(sid));
    if (replyText) {
      await sendSessionPrompt(sid, replyText, { includeComposerExtras: false });
    }
    return;
  }

  if (action === "stop-session" && state.activeDetail) {
    const sid = state.activeDetail.id;
    state.stopping = true;
    patchLiveRegions();
    const res = await apiFetch("/api/ui/sessions/stop", {
      method: "POST",
      body: JSON.stringify({ id: sid }),
    });
    state.stopping = false;
    if (res.ok) {
      const data = res.data || {};
      const cleared = Number(data.clearedQueueCount || 0);
      if (data.stopped) {
        pushToast(UI_COPY.session.stoppedToast);
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            status: "ready",
            canStop: false,
            queuedCount: 0,
            queuedItems: [],
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else if (cleared > 0) {
        pushToast(String(UI_COPY.session.stopQueueClearedToast || "Cleared {n} queued message(s)").replace("{n}", String(cleared)));
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            queuedCount: 0,
            queuedItems: [],
            canStop: Boolean(data.remoteStopSupported && state.activeDetail.status === "running"),
            stopMode: data.remoteStopSupported ? "hard" : "unsupported",
            remoteStopSupported: Boolean(data.remoteStopSupported),
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else if (data.remoteStopSupported === false) {
        pushToast(UI_COPY.session.stopUnsupported || UI_COPY.session.stopFailed, true);
        if (state.activeDetail?.id === sid) {
          state.activeDetail = {
            ...state.activeDetail,
            canStop: false,
            stopMode: "unsupported",
            remoteStopSupported: false,
          };
          putDetailCache(sid, { session: state.activeDetail });
        }
      } else {
        pushToast(UI_COPY.session.stoppedToast);
      }
      patchLiveRegions({ timelineChanged: false, forceList: true });
      void fetchSessionDetail(sid, { silent: true, forceFresh: true }).then((dRes) => {
        if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === sid) {
          patchLiveRegions({ timelineChanged: true });
        }
      });
      void refreshSessionsSlice({ background: true });
    } else {
      pushToast(res.data?.error || UI_COPY.session.stopFailed, true);
      patchLiveRegions();
    }
    return;
  }

  if (action === "clear-queue" && state.activeDetail) {
    await apiFetch("/api/ui/sessions/clear-queue", {
      method: "POST",
      body: JSON.stringify({ id: state.activeDetail.id }),
    });
    await loadCockpitData();
    render();
    return;
  }

  if (action === "acp-permission") {
    const res = await apiFetch("/api/ui/sessions/permission", {
      method: "POST",
      body: JSON.stringify({
        id: actionEl.dataset.sessionId || state.activeDetail?.id || "",
        taskId: actionEl.dataset.taskId || "",
        requestId: actionEl.dataset.requestId || "",
        optionId: actionEl.dataset.optionId || "",
        cancelled: actionEl.dataset.cancelled === "1",
      }),
    });
    if (!res.ok) {
      pushToast(res.data?.error || UI_COPY.session.permissionFailed || "Permission failed", true);
    }
    await loadCockpitData();
    render();
    return;
  }

  if (action === "open-create") {
    resolveCreateModalDefaults(actionEl.dataset.projectPath || "");
    state.openCombo = "";
    state.comboQuery = "";
    state.showCreateModal = true;
    state.showProjectModal = false;
    state.showPermsModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    state.tabletDrawerOpen = false;
    render();
    void refreshModelsCatalog({ refresh: false });
    return;
  }

  if (action === "open-project-modal") {
    state.showProjectModal = true;
    state.showCreateModal = false;
    state.showPermsModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    state.tabletDrawerOpen = false;
    render();
    return;
  }

  if (action === "open-perms") {
    state.showPermsModal = true;
    state.showCreateModal = false;
    state.showProjectModal = false;
    state.showQuotaModal = false;
    closeEnvSecretModalState();
    render();
    return;
  }

  if (action === "open-quota") {
    state.openCombo = "";
    state.openComboFromPlus = false;
    state.comboQuery = "";
    state.ringPopoverOpen = false;
    state.ringPopoverPinned = false;
    state.showQuotaModal = true;
    state.showCreateModal = false;
    state.showProjectModal = false;
    state.showPermsModal = false;
    closeEnvSecretModalState();
    render();
    void loadQuotaOverview({ refresh: false });
    return;
  }

  if (action === "refresh-quota") {
    void loadQuotaOverview({ refresh: true });
    return;
  }

  if (action === "close-modals") {
    if (state.filesDeleteModal?.deleting) return;
    state.showCreateModal = false;
    state.showProjectModal = false;
    state.showPermsModal = false;
    state.showQuotaModal = false;
    state.filesDeleteModal = null;
    state.lightboxImage = null;
    closeEnvSecretModalState();
    render();
  }
});

document.addEventListener("change", async (e) => {
  if (e.target.id === "composer-file-input" && state.activeDetail) {
    const files = e.target.files;
    if (files && files.length > 0) {
      await handleComposerFiles(files, state.activeDetail.id);
    }
    e.target.value = "";
  } else if (e.target.id === "running-only-toggle") {
    state.runningOnly = Boolean(e.target.checked);
    state.visibleRecentLimit = 40;
    state.visibleProjectGroupLimit = 20;
    resetProjectOrderAnchor();
    render();
    void refreshSessionsSlice().then(() => {
      patchSessionListOnly({ force: true });
      bindSessionListSentinelObserver(document.getElementById("session-list-region"));
    });
  } else if (e.target.id === "create-engine") {
    state.createEngine = e.target.value;
  } else if (e.target.id === "create-cwd") {
    state.createCwd = e.target.value;
  } else if (e.target.id === "project-parent-select") {
    state.projectParentDir = e.target.value;
  } else if (e.target.id === "project-git-init") {
    state.projectGitInit = Boolean(e.target.checked);
  }
});

document.addEventListener("input", async (e) => {
  if (e.target.id === "composer-input" && state.activeDetail) {
    state.draftBySession.set(state.activeDetail.id, e.target.value);
    autoResizeComposer(e.target);
    patchComposerSendButton();
    patchComposerSecretBanner();
    const caret = e.target.selectionStart ?? e.target.value.length;
    const before = e.target.value.slice(0, caret);
    if (e.target.value === "/" && state.openCombo !== "skills") {
      state.openCombo = "skills";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      if (!state.skillsLoaded) await ensureSkillsLoaded();
      render();
    } else if (/^\/(?:handoff|advisor|committee|han|adv|com)/i.test(e.target.value) && !/\s/.test(e.target.value)) {
      state.comboQuery = e.target.value.slice(1);
      if (state.openCombo !== "skills") {
        state.openCombo = "skills";
        state.openComboFromPlus = false;
        if (!state.skillsLoaded) await ensureSkillsLoaded();
        render();
      } else {
        const listEl = document.getElementById("combo-list-region");
        if (listEl) listEl.innerHTML = renderComboListMarkup("skills");
      }
    } else if (/(?:^|\s)@$/.test(before) && getActiveWorkspaceCwd() && state.openCombo !== "mention") {
      state.openCombo = "mention";
      state.openComboFromPlus = false;
      state.comboQuery = "";
      render();
      await loadMentionFiles(getActiveWorkspaceCwd(), "");
    }
  } else if (e.target.id === "combo-search-input") {
    state.comboQuery = e.target.value;
    const listEl = document.getElementById("combo-list-region");
    if (listEl && state.openCombo) {
      listEl.innerHTML = renderComboListMarkup(state.openCombo);
    }
  } else if (e.target.id === "file-editor-input") {
    state.fileDraft = e.target.value;
    syncCodeEditorPresentation(e.target);
    syncCodeEditorDirtyCrumb();
  } else if (e.target.id === "shell-cmd-input") {
    syncShellDraftFromElement(e.target);
  } else if (e.target.id === "wb-create-input") {
    state.filesCreateDraft = e.target.value;
    if (state.filesCreateError) {
      state.filesCreateError = "";
      const errEl = document.querySelector(".wb-create-error");
      if (errEl) errEl.remove();
    }
  } else if (e.target.id === "create-prompt") {
    state.createPrompt = e.target.value;
  } else if (e.target.id === "project-name-input") {
    state.projectNameInput = e.target.value;
  } else if (e.target.id === "env-secret-key-input") {
    state.envSecretKey = e.target.value;
  } else if (e.target.id === "env-secret-value-input") {
    state.envSecretValue = e.target.value;
  } else if (e.target.id === "session-search-input") {
    state.searchQuery = e.target.value;
    const clearBtn = document.getElementById("session-search-clear");
    if (clearBtn) clearBtn.hidden = !state.searchQuery;
    resetProjectOrderAnchor();
    patchSessionListOnly({ force: true });
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(async () => {
      await refreshSessionsSlice();
      patchSessionListOnly({ force: true });
    }, 150);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229 || e.target?.dataset?.composing === "1") return;
  if (e.target.id === "file-editor-input") {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void saveOpenWorkspaceFile();
      return;
    }
    const wk = workspaceKitMod;
    if (!wk) return;
    if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      const res = wk.applyEditorShiftTabOutdent(ta.value, ta.selectionStart, ta.selectionEnd);
      if (res.value !== ta.value || res.selectionStart !== ta.selectionStart || res.selectionEnd !== ta.selectionEnd) {
        ta.value = res.value;
        ta.selectionStart = res.selectionStart;
        ta.selectionEnd = res.selectionEnd;
        state.fileDraft = ta.value;
        syncCodeEditorPresentation(ta);
        syncCodeEditorDirtyCrumb();
      }
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      const res = wk.applyEditorEnterIndent(ta.value, ta.selectionStart, ta.selectionEnd);
      ta.value = res.value;
      ta.selectionStart = res.selectionStart;
      ta.selectionEnd = res.selectionEnd;
      state.fileDraft = ta.value;
      syncCodeEditorPresentation(ta);
      syncCodeEditorDirtyCrumb();
      return;
    }
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.target;
      let inserted = false;
      try {
        inserted = typeof document.execCommand === "function" && document.execCommand("insertText", false, "  ");
      } catch {
        inserted = false;
      }
      if (!inserted) {
        const res = wk.applyEditorTabIndent(ta.value, ta.selectionStart, ta.selectionEnd);
        ta.value = res.value;
        ta.selectionStart = res.selectionStart;
        ta.selectionEnd = res.selectionEnd;
      }
      state.fileDraft = ta.value;
      syncCodeEditorPresentation(ta);
      syncCodeEditorDirtyCrumb();
      return;
    }
  }
  if (e.target.id === "shell-cmd-input") {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      void handleActiveShellTabComplete();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (state.shellCompletions) {
        state.shellCompletions = null;
        patchShellLiveLineOnly();
      } else {
        setShellDraftAndCaret("", 0);
      }
      return;
    }
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      void submitActiveShellCommand();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      navigateShellHistory(-1);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      navigateShellHistory(1);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const low = e.key.toLowerCase();
      if (low === "c") {
        const sel = String(window.getSelection?.()?.toString() || "");
        if (!sel) {
          e.preventDefault();
          void interruptActiveShell();
        }
        return;
      }
      if (low === "l") {
        e.preventDefault();
        void clearActiveShell();
        return;
      }
      if (low === "d") {
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        if (draft.length === 0) {
          e.preventDefault();
          void sendActiveShellEof();
        } else if (pos < draft.length) {
          e.preventDefault();
          setShellDraftAndCaret(draft.slice(0, pos) + draft.slice(pos + 1), pos);
        }
        return;
      }
      if (low === "u") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        setShellDraftAndCaret(draft.slice(pos), 0);
        return;
      }
      if (low === "k") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        setShellDraftAndCaret(draft.slice(0, pos), pos);
        return;
      }
      if (low === "w") {
        e.preventDefault();
        const draft = String(state.shellCmdDraft || "");
        const pos = Number(state.shellCursorPos) || 0;
        const left = draft.slice(0, pos).replace(/\S+\s*$/, "");
        setShellDraftAndCaret(left + draft.slice(pos), left.length);
        return;
      }
    }
  }
  if (
    e.target.id === "composer-input" &&
    e.key === "Enter" &&
    !e.shiftKey &&
    !isPhoneViewport() &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches
  ) {
    e.preventDefault();
    const form = document.getElementById("composer-form");
    form?.requestSubmit();
  } else if (e.key === "Escape") {
    if (state.ringPopoverOpen) {
      state.ringPopoverOpen = false;
      state.ringPopoverPinned = false;
      patchRingWrapOnly();
    } else if (state.openCombo) {
      dismissOpenComboInPlace();
    } else if (hasAnyOpenModal()) {
      if (state.filesDeleteModal?.deleting) return;
      state.showCreateModal = false;
      state.showProjectModal = false;
      state.showPermsModal = false;
      state.showQuotaModal = false;
      state.filesDeleteModal = null;
      state.lightboxImage = null;
      closeEnvSecretModalState();
      render();
    } else if (state.filesCreatingKind) {
      state.filesCreatingKind = "";
      state.filesCreateDraft = "";
      state.filesCreateError = "";
      state.filesCreateBusy = false;
      patchRightPane();
    } else if (state.filesSelectMode) {
      state.filesSelectMode = false;
      state.filesSelectedPaths.clear();
      state.filesLastSelectAnchor = "";
      patchRightPane();
    } else if (state.batchMode) {
      state.batchMode = false;
      state.selectedBatchIds.clear();
      render();
    } else if (state.tabletDrawerOpen) {
      state.tabletDrawerOpen = false;
      patchDrawerClassesOnly();
    } else if (state.rightPanelOpen && isDrawerRightViewport()) {
      persistActiveRightWorkspaceState();
      state.rightPanelOpen = false;
      localStorage.setItem("lmcp_ui_right_open", "0");
      patchDrawerClassesOnly();
    }
  }
});

async function sendSessionPrompt(sid, promptText, { includeComposerExtras = true } = {}) {
  const detail = state.activeDetail;
  if (!detail || detail.id !== sid || state.sending) return false;
  const prompt = String(promptText || "").trim();
  const atts = includeComposerExtras ? getSessionAttachments(sid) : [];
  const snips = includeComposerExtras ? getSessionSnippets(sid) : [];
  const skills = includeComposerExtras ? [...(state.selectedSkillsBySession.get(sid) || [])] : [];
  const capabilities = includeComposerExtras ? [...(state.selectedCapabilitiesBySession.get(sid) || [])] : [];
  const presets = includeComposerExtras ? [...(state.selectedPresetsBySession.get(sid) || [])] : [];
  if (includeComposerExtras && atts.some((a) => a.uploading)) {
    pushToast(wbCopy().uploadingFile || "Uploading...", false);
    return false;
  }
  if (!prompt && presets.length === 0 && atts.length === 0 && snips.length === 0) return false;
  const eng = detail.engine || "";
  const model = getSavedModelPref(eng);
  const effOpts = resolveEffortOptionsForEngine(eng, model || detail?.usage?.model || resolveEngineCatalog(eng)?.defaultModel || "");
  const rawEffort = getSavedEffortPref(eng);
  const effort = rawEffort && effOpts.includes(rawEffort) ? rawEffort : "";

  const prevDraft = state.draftBySession.get(sid) || "";
  const prevSkills = includeComposerExtras ? [...skills] : null;
  const prevCaps = includeComposerExtras ? [...capabilities] : null;
  const prevPresets = includeComposerExtras ? [...presets] : null;
  const prevAtts = includeComposerExtras ? [...atts] : null;
  const prevSnips = includeComposerExtras ? [...snips] : null;
  const prevDetail = { ...detail, timeline: Array.isArray(detail.timeline) ? [...detail.timeline] : [] };
  const prevVersion = String(detail.version || "");
  const listIdx = state.sessions.findIndex((s) => s.id === sid);
  const prevListRow = listIdx >= 0 ? { ...state.sessions[listIdx] } : null;

  const isRunningOrWaiting = detail.status === "running" || detail.status === "waiting";
  const engMeta = (state.engines || []).find((e) => e.engine === eng);
  const likelyQueue = Boolean(
    isRunningOrWaiting &&
      detail.transport !== "acp" &&
      engMeta?.transport !== "acp" &&
      !(eng !== "antigravity" && (detail.foregroundPush || detail.queueSupported || engMeta?.foregroundPush || engMeta?.queueSupported))
  );
  const optimisticText =
    prompt || (presets.length > 0 ? presets.map((p) => `/${p}`).join(" ") : atts.length > 0 || snips.length > 0 ? "[附件]" : "");

  state.sending = true;
  state.stickyBottom = true;
  persistSessionReadingAnchor(sid, { stickyBottom: true, anchorKey: "", anchorOffset: 0 });
  if (state.openCombo) dismissOpenComboInPlace();
  state.openCombo = "";
  state.openComboFromPlus = false;
  state.ringPopoverOpen = false;
  state.ringPopoverPinned = false;

  if (includeComposerExtras) {
    state.draftBySession.set(sid, "");
    state.selectedSkillsBySession.set(sid, []);
    state.selectedCapabilitiesBySession.set(sid, []);
    state.selectedPresetsBySession.set(sid, []);
    state.attachmentsBySession.set(sid, []);
    state.pastedSnippetsBySession.set(sid, []);
    const inp = document.getElementById("composer-input");
    if (inp) {
      inp.value = "";
      autoResizeComposer(inp);
    }
    patchComposerAttachmentTray();
  }

  if (likelyQueue) {
    state.activeDetail = {
      ...state.activeDetail,
      queuedCount: Number(state.activeDetail.queuedCount || 0) + 1,
    };
    patchLiveRegions({ timelineChanged: false });
  } else {
    applyOptimisticSendState(sid, optimisticText, null);
    patchLiveRegions({ timelineChanged: true });
  }
  patchComposerSendButton();

  const res = await apiFetch("/api/ui/sessions/send", {
    method: "POST",
    body: JSON.stringify({
      id: sid,
      prompt,
      skills,
      capabilities,
      presets,
      model,
      effort,
      attachments: atts.filter((a) => a.id).map((a) => ({ id: a.id })),
      snippets: snips.map((s) => ({ title: s.title, content: s.content })),
    }),
  });
  state.sending = false;
  if (res.ok) {
    if (includeComposerExtras && prevAtts) {
      for (const a of prevAtts) {
        if (a?.localPreviewUrl) {
          try { URL.revokeObjectURL(a.localPreviewUrl); } catch {}
        }
      }
    }
    const ack = res.data || {};
    if (state.activeDetail?.id === sid) {
      if (ack.queued) {
        const cleanTl = (state.activeDetail.timeline || []).filter((t) => !t?._optimistic);
        state.activeDetail = {
          ...state.activeDetail,
          timeline: cleanTl,
          queuedCount: Number(ack.queuedCount || Math.max(1, Number(prevDetail.queuedCount || 0) + 1)),
          ...(ack.stopMode ? { stopMode: ack.stopMode } : {}),
          ...(typeof ack.remoteStopSupported === "boolean" ? { remoteStopSupported: ack.remoteStopSupported } : {}),
          ...(typeof ack.canStop === "boolean" ? { canStop: ack.canStop } : {}),
        };
        putDetailCache(sid, { session: state.activeDetail });
        patchLiveRegions({ timelineChanged: !likelyQueue });
      } else {
        applyOptimisticSendState(sid, optimisticText, ack);
        patchLiveRegions({ timelineChanged: false });
      }
    }
    patchComposerSendButton();

    clearTimeout(postSendFallbackTimer);
    postSendFallbackTimer = setTimeout(() => {
      postSendFallbackTimer = null;
      if (state.selectedId === sid && String(state.activeDetail?.version || "") === prevVersion) {
        void fetchSessionDetail(sid, { silent: true, forceFresh: true }).then((dRes) => {
          if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === sid) {
            patchLiveRegions({ timelineChanged: true });
          }
        });
      }
    }, 1200);
    return true;
  }

  // Clean rollback on failure: restore composer input, attachments, and previous timeline state
  if (includeComposerExtras) {
    state.draftBySession.set(sid, prevDraft);
    if (prevSkills) state.selectedSkillsBySession.set(sid, prevSkills);
    if (prevCaps) state.selectedCapabilitiesBySession.set(sid, prevCaps);
    if (prevPresets) state.selectedPresetsBySession.set(sid, prevPresets);
    if (prevAtts) state.attachmentsBySession.set(sid, prevAtts);
    if (prevSnips) state.pastedSnippetsBySession.set(sid, prevSnips);
    const inp = document.getElementById("composer-input");
    if (inp) {
      inp.value = prevDraft;
      autoResizeComposer(inp);
    }
    patchComposerAttachmentTray();
  }
  if (state.activeDetail?.id === sid) {
    state.activeDetail = prevDetail;
    putDetailCache(sid, { session: prevDetail });
  }
  if (prevListRow && listIdx >= 0 && state.sessions[listIdx]?.id === sid) {
    state.sessions[listIdx] = prevListRow;
  }
  pushToast(res.data?.error || UI_COPY.session.sendFailed, true);
  patchLiveRegions({ timelineChanged: true });
  patchComposerSendButton();
  return false;
}

document.addEventListener("submit", async (e) => {
  if (e.target.id === "wb-create-form") {
    e.preventDefault();
    await submitWorkspaceCreate();
    return;
  }

  if (e.target.id === "composer-form" && state.activeDetail) {
    e.preventDefault();
    const sid = state.activeDetail.id;
    await sendSessionPrompt(sid, state.draftBySession.get(sid) || "", { includeComposerExtras: true });
    return;
  }

  if (e.target.id === "create-project-form") {
    e.preventDefault();
    const projectVal = String(state.projectNameInput || "").trim();
    if (!projectVal || state.creatingProject) return;
    state.creatingProject = true;
    render();
    const res = await apiFetch("/api/ui/projects/create", {
      method: "POST",
      body: JSON.stringify({
        project: projectVal,
        parent_dir: state.projectParentDir || "",
        git_init: Boolean(state.projectGitInit),
      }),
    });
    state.creatingProject = false;
    if (res.ok) {
      const createdPath = res.data?.project?.path || "";
      const createdName = res.data?.project?.name || projectVal;
      const syncedCount = Array.isArray(res.data?.registeredEngines) ? res.data.registeredEngines.length : 0;
      state.showProjectModal = false;
      state.projectNameInput = "";
      if (createdPath) {
        state.projectFilters = [createdPath];
        syncLegacyFilterMirrors();
        state.createCwd = createdPath;
      }
      const pm = UI_COPY.projectModal || {};
      const msg = String(pm.createdToast || "Project ready: {name} ({n} tools synced)")
        .replace(/\{name\}/g, createdName)
        .replace(/\{n\}/g, String(syncedCount));
      pushToast(msg);
      await loadCockpitData({ targetId: state.selectedId });
    } else {
      pushToast(res.data?.error || UI_COPY.projectModal?.createFailed || "Failed to create project", true);
    }
    render();
    return;
  }

  if (e.target.id === "create-session-form") {
    e.preventDefault();
    const prompt = String(state.createPrompt || "").trim();
    if (!prompt || state.creating) return;
    const chosenEngine = state.createEngine;
    const chosenCwd = state.createCwd;
    const chosenModel = String(state.createModel || "").trim();
    const effOpts = resolveEffortOptionsForEngine(chosenEngine, chosenModel || resolveEngineCatalog(chosenEngine)?.defaultModel || "");
    const effort = state.createEffort && effOpts.includes(state.createEffort) ? state.createEffort : "";
    setSavedModelPref(chosenEngine, chosenModel);
    setSavedEffortPref(chosenEngine, effort);

    const prevSessions = state.sessions;
    const prevSelectedId = state.selectedId;
    const prevActiveDetail = state.activeDetail;
    const prevMobileOpen = state.mobileDetailOpen;

    const tempId = `optimistic:${Date.now()}`;
    const optimisticSess = {
      id: tempId,
      engine: chosenEngine,
      cwd: chosenCwd,
      projectPath: chosenCwd,
      projectName: chosenCwd ? String(chosenCwd).split(/[\\/]/).filter(Boolean).pop() || "" : "",
      title: prompt.slice(0, 60),
      preview: prompt.slice(0, 140),
      status: "running",
      canReply: true,
      canStop: false,
      updatedAt: new Date().toISOString(),
      timeline: [
        {
          kind: "user",
          seq: 1,
          text: prompt,
          time: new Date().toISOString(),
          _optimistic: true,
        },
      ],
    };

    state.creating = true;
    state.showCreateModal = false;
    state.createPrompt = "";
    state.sessions = [optimisticSess, ...prevSessions];
    state.selectedId = tempId;
    state.activeDetail = optimisticSess;
    state.stickyBottom = true;
    state.mobileDetailOpen = true;
    state.tabletDrawerOpen = false;
    render();

    let res;
    try {
      res = await apiFetch("/api/ui/sessions/create", {
        method: "POST",
        body: JSON.stringify({
          engine: chosenEngine,
          cwd: chosenCwd,
          newSession: true,
          model: chosenModel,
          effort,
          prompt,
        }),
      });
    } catch (err) {
      res = { ok: false, data: { error: err?.message || UI_COPY.session.createFailed } };
    }
    state.creating = false;
    if (res.ok) {
      if (res.data?.sessionKey) {
        const nextKey = res.data.sessionKey;
        const stillOnTemp = state.selectedId === tempId;
        state.sessions = state.sessions.map((s) => (s.id === tempId ? { ...s, id: nextKey } : s));
        if (stillOnTemp) {
          state.selectedId = nextKey;
          state.stickyBottom = true;
          persistSessionReadingAnchor(nextKey, { stickyBottom: true, anchorKey: "", anchorOffset: 0 });
          if (state.activeDetail?.id === tempId) {
            state.activeDetail = { ...state.activeDetail, id: nextKey };
          }
          syncSessionUrl({ id: nextKey, engine: chosenEngine, sessionId: nextKey.split(":").slice(1).join(":") }, { replace: true });
          const dRes = await fetchSessionDetail(nextKey, { silent: true });
          if (dRes && !dRes.unchanged && !dRes.aborted && state.selectedId === nextKey) {
            patchLiveRegions({ timelineChanged: true });
          }
        }
        void refreshSessionsSlice({ background: true });
        return;
      }
      state.sessions = state.sessions.filter((s) => s.id !== tempId);
      await loadCockpitData({ targetId: prevSelectedId });
      if (state.activeDetail) syncSessionUrl(state.activeDetail);
      render();
      return;
    }

    state.sessions = prevSessions;
    state.selectedId = prevSelectedId;
    state.activeDetail = prevActiveDetail;
    state.mobileDetailOpen = prevMobileOpen;
    state.createPrompt = prompt;
    state.showCreateModal = true;
    pushToast(res.data?.error || UI_COPY.session.createFailed, true);
    render();
    return;
  }

  if (e.target.id === "env-secret-form") {
    e.preventDefault();
    const wb = wbCopy();
    const key = String(state.envSecretKey || "").trim();
    const value = String(state.envSecretValue || "");
    const cwd = getActiveWorkspaceCwd();
    if (!cwd || state.envSecretSaving) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      pushToast(wb.envSecretInvalidKey || "Invalid environment variable name", true);
      document.getElementById("env-secret-key-input")?.focus();
      return;
    }
    if (!value) {
      document.getElementById("env-secret-value-input")?.focus();
      return;
    }

    state.envSecretSaving = true;
    render();
    const res = await apiFetch("/api/ui/workspace/env-secret", {
      method: "POST",
      body: JSON.stringify({ cwd, key, value }),
    });
    state.envSecretSaving = false;

    if (res.ok) {
      const savedKey = res.data?.key || key;
      const envFile = res.data?.envFile || ".env";
      const detectedSnap = state.envSecretDetected;
      const sid = state.activeDetail?.id;
      const wholeTemplate = String(
        wb.envSecretWholePrompt || "Please use {key} from project {file} (saved securely to {file})."
      )
        .replace(/\{key\}/g, savedKey)
        .replace(/\{file\}/g, envFile);
      const inlineTemplate = String(wb.envSecretInlineRef || "{key} (saved to {file})")
        .replace(/\{key\}/g, savedKey)
        .replace(/\{file\}/g, envFile);

      if (sid) {
        const curDraft = String(state.draftBySession.get(sid) || "");
        let match = detectedSnap;
        if (!match || !match.detected) {
          const fresh = detectPotentialSecret(curDraft);
          if (fresh.detected) {
            match = fresh;
          } else if (value && curDraft.includes(value)) {
            const idx = curDraft.indexOf(value);
            match = {
              detected: true,
              suggestedKey: savedKey,
              extractedValue: value,
              matchStart: idx,
              matchEnd: idx + value.length,
            };
          }
        }
        const nextDraft = buildEnvSafeReplacement(curDraft, match, savedKey, envFile, {
          wholeText: wholeTemplate,
          inlineRef: inlineTemplate,
        });
        state.draftBySession.set(sid, nextDraft);
      }

      closeEnvSecretModalState();
      render();
      const inp = document.getElementById("composer-input");
      if (inp) {
        autoResizeComposer(inp);
        inp.focus();
      }
      const baseToast = String(
        res.data?.updated
          ? wb.envSecretUpdatedToast || "Updated .env ({key})"
          : wb.envSecretSavedToast || "Saved to .env ({key})"
      ).replace(/\{key\}/g, savedKey);
      const toastMsg = res.data?.gitignoreUpdated
        ? `${baseToast} · ${wb.envSecretGitignoreNote || "added .env to .gitignore"}`
        : baseToast;
      pushToast(toastMsg);
    } else {
      pushToast(res.data?.error || wb.envSecretSaveFailed || "Failed to save .env", true);
      render();
    }
  }
});

document.addEventListener(
  "error",
  (e) => {
    const target = e.target;
    if (!(target instanceof HTMLMediaElement)) return;
    if (!target.dataset?.mediaPlayer) return;
    if (state.openFile && (state.openFile.kind === "video" || state.openFile.kind === "audio")) {
      state.openFile.mediaState = { ...(state.openFile.mediaState || {}), playbackError: true };
      patchRightPane();
    }
  },
  true
);

document.addEventListener("mouseover", (e) => {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const ringWrap = e.target instanceof Element ? e.target.closest("#composer-ring-wrap") : null;
  if (!ringWrap || !state.activeDetail) return;
  clearTimeout(ringHoverTimer);
  if (!state.ringPopoverOpen) {
    ringHoverTimer = setTimeout(() => {
      if (!state.ringPopoverOpen && state.activeDetail) {
        state.ringPopoverOpen = true;
        if (!state.quotaData && !state.quotaLoading) {
          void loadQuotaOverview({ refresh: false });
        }
        patchRingWrapOnly();
      }
    }, 90);
  }
});

document.addEventListener("mouseout", (e) => {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const ringWrap = e.target instanceof Element ? e.target.closest("#composer-ring-wrap") : null;
  if (!ringWrap) return;
  const nextEl = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (nextEl && ringWrap.contains(nextEl)) return;
  clearTimeout(ringHoverTimer);
  if (state.ringPopoverOpen && !state.ringPopoverPinned) {
    ringHoverTimer = setTimeout(() => {
      if (state.ringPopoverOpen && !state.ringPopoverPinned) {
        state.ringPopoverOpen = false;
        patchRingWrapOnly();
      }
    }, 140);
  }
});

document.addEventListener("paste", (e) => {
  if (e.target?.id !== "composer-input" || !state.activeDetail?.canReply || !state.capabilities?.agents) return;
  const sid = state.activeDetail.id;
  const files = extractClipboardFiles(e.clipboardData);
  const plainText = e.clipboardData?.getData?.("text/plain") || "";
  if (files.length > 0 && !plainText) {
    e.preventDefault();
    void handleComposerFiles(files, sid);
    return;
  }
  if (shouldCollapsePastedText(plainText)) {
    e.preventDefault();
    const list = [...getSessionSnippets(sid)];
    list.push(buildPastedSnippet(plainText, list.length + 1));
    state.pastedSnippetsBySession.set(sid, list);
    patchComposerAttachmentTray();
    patchComposerSendButton();
  }
});

document.addEventListener("dragenter", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card || !e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  composerDragDepth += 1;
  card.classList.add("is-drag-over");
});

document.addEventListener("dragover", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card || !e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  card.classList.add("is-drag-over");
});

document.addEventListener("dragleave", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  if (!card) return;
  const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (rel && card.contains(rel)) return;
  composerDragDepth = Math.max(0, composerDragDepth - 1);
  if (composerDragDepth === 0) {
    card.classList.remove("is-drag-over");
  }
});

document.addEventListener("drop", (e) => {
  const card = e.target instanceof Element ? e.target.closest("#composer-form") : null;
  composerDragDepth = 0;
  document.getElementById("composer-form")?.classList.remove("is-drag-over");
  if (!card || !state.activeDetail?.canReply || !state.capabilities?.agents) return;
  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;
  e.preventDefault();
  void handleComposerFiles(files, state.activeDetail.id);
});

// ---- Session Title Hover Tooltip & Inline Rename ----
let titleTooltipEl = null;
let titleTooltipTimer = null;
let titleTooltipTarget = null;

function hideTitleTooltip() {
  if (titleTooltipTimer) {
    clearTimeout(titleTooltipTimer);
    titleTooltipTimer = null;
  }
  titleTooltipTarget = null;
  if (titleTooltipEl) {
    titleTooltipEl.classList.remove("is-visible");
  }
}

function ensureTitleTooltipEl() {
  if (titleTooltipEl && document.body.contains(titleTooltipEl)) return titleTooltipEl;
  const el = document.createElement("div");
  el.id = "lmcp-title-tooltip";
  el.className = "lmcp-title-tooltip";
  el.setAttribute("role", "tooltip");
  document.body.appendChild(el);
  titleTooltipEl = el;
  return el;
}

function isTitleOverflowing(el) {
  if (!el) return false;
  return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
}

function showTitleTooltipFor(el) {
  if (!el || !document.body.contains(el)) return;
  const full = String(el.dataset.fullTitle || "").trim();
  const orig = String(el.dataset.originalTitle || "").trim();
  const hasOrigDiff = Boolean(orig && orig !== full);
  if (!full || (!isTitleOverflowing(el) && !hasOrigDiff)) return;

  const tip = ensureTitleTooltipEl();
  tip.innerHTML = hasOrigDiff
    ? `<div class="lmcp-title-tooltip-main">${esc(full)}</div><div class="lmcp-title-tooltip-orig">${esc(UI_COPY.session.originalTitlePrefix)}${esc(orig)}</div>`
    : `<div class="lmcp-title-tooltip-main">${esc(full)}</div>`;
  tip.style.left = "-9999px";
  tip.style.top = "-9999px";
  tip.classList.add("is-visible");

  const rect = el.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  const margin = 10;
  let left = rect.left;
  if (left + tipRect.width > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - tipRect.width - margin);
  }
  left = Math.max(margin, left);
  let top = rect.bottom + 8;
  if (top + tipRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - tipRect.height - 8);
  }
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

document.addEventListener("mouseover", (e) => {
  const el = e.target instanceof Element ? e.target.closest(".session-title[data-full-title], .detail-title[data-full-title]") : null;
  if (!el) return;
  if (titleTooltipTarget === el) return;
  hideTitleTooltip();
  titleTooltipTarget = el;
  titleTooltipTimer = setTimeout(() => {
    if (titleTooltipTarget === el) showTitleTooltipFor(el);
  }, 180);
});

document.addEventListener("mouseout", (e) => {
  if (!titleTooltipTarget) return;
  const rel = e.relatedTarget instanceof Element ? e.relatedTarget : null;
  if (rel && titleTooltipTarget.contains(rel)) return;
  if (e.target instanceof Element && titleTooltipTarget.contains(e.target)) {
    hideTitleTooltip();
  }
});

document.addEventListener("scroll", hideTitleTooltip, true);
document.addEventListener("pointerdown", hideTitleTooltip, true);

function findSessionTitleTarget(id) {
  if (state.activeDetail && state.activeDetail.id === id) return state.activeDetail;
  return state.sessions.find((s) => s.id === id) || null;
}

function rerenderRenameRegion(scope) {
  if (scope === "header") {
    const hdr = document.getElementById("detail-header-region");
    if (hdr && state.activeDetail) {
      const next = htmlToElement(renderDetailPanelMarkup());
      const nextHdr = next?.querySelector?.("#detail-header-region") || (next?.id === "detail-header-region" ? next : null);
      if (nextHdr) {
        hdr.replaceWith(nextHdr);
        return;
      }
    }
    render();
    return;
  }
  patchSessionListOnly();
}

function startRenameSession(id, scope = "sidebar") {
  const target = findSessionTitleTarget(id);
  if (!target) return;
  hideTitleTooltip();
  const prevScope = state.editingSessionScope;
  state.editingSessionId = id;
  state.editingSessionScope = scope;
  state.editingSessionDraft = String(target.title || "");
  state.renamingSession = false;
  if (prevScope && prevScope !== scope) rerenderRenameRegion(prevScope);
  rerenderRenameRegion(scope);
  requestAnimationFrame(() => {
    const inputId = scope === "header" ? "detail-rename-input" : "session-rename-input";
    const input = document.getElementById(inputId);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  });
}

function cancelRenameSession() {
  const prevScope = state.editingSessionScope;
  state.editingSessionId = "";
  state.editingSessionScope = "";
  state.editingSessionDraft = "";
  state.renamingSession = false;
  if (prevScope) rerenderRenameRegion(prevScope);
}

async function commitRenameSession() {
  const id = state.editingSessionId;
  const scope = state.editingSessionScope;
  if (!id || state.renamingSession) return;
  const inputId = scope === "header" ? "detail-rename-input" : "session-rename-input";
  const inputEl = document.getElementById(inputId);
  const rawTitle = inputEl instanceof HTMLInputElement ? inputEl.value : state.editingSessionDraft;
  const cleanTitle = String(rawTitle ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);

  const prevSnap = new Map();
  const snapshotObj = (obj) => {
    if (!obj || prevSnap.has(obj)) return;
    prevSnap.set(obj, { title: obj.title, originalTitle: obj.originalTitle, hasCustomTitle: obj.hasCustomTitle });
  };
  const applyRenamePatch = (obj, nextTitle, nextOrig, hasCustom) => {
    if (!obj) return;
    obj.title = nextTitle || obj.originalTitle || obj.title;
    obj.hasCustomTitle = hasCustom;
    if (hasCustom) {
      obj.originalTitle = nextOrig || obj.originalTitle || "";
    } else {
      delete obj.originalTitle;
    }
  };

  for (const s of state.sessions) {
    if (s.id === id) {
      snapshotObj(s);
      applyRenamePatch(s, cleanTitle || s.originalTitle || s.title, s.originalTitle || s.title, Boolean(cleanTitle));
    }
  }
  if (state.activeDetail && state.activeDetail.id === id) {
    snapshotObj(state.activeDetail);
    applyRenamePatch(
      state.activeDetail,
      cleanTitle || state.activeDetail.originalTitle || state.activeDetail.title,
      state.activeDetail.originalTitle || state.activeDetail.title,
      Boolean(cleanTitle)
    );
  }
  const cached = detailCache.get(id);
  if (cached?.session) {
    snapshotObj(cached.session);
    applyRenamePatch(
      cached.session,
      cleanTitle || cached.session.originalTitle || cached.session.title,
      cached.session.originalTitle || cached.session.title,
      Boolean(cleanTitle)
    );
  }

  state.editingSessionId = "";
  state.editingSessionScope = "";
  state.editingSessionDraft = "";
  state.renamingSession = true;
  patchSessionListOnly({ force: true });
  if (state.activeDetail && state.activeDetail.id === id) {
    rerenderRenameRegion("header");
  }

  try {
    const res = await apiFetch("/api/ui/sessions/rename", {
      method: "POST",
      body: JSON.stringify({ id, title: rawTitle }),
    });
    if (!res.ok) {
      throw new Error(res.data?.error || UI_COPY.session.renameFailed || "Rename failed");
    }
    const payload = res.data || {};
    const nextTitle = String(payload.title || "");
    const nextOrig = String(payload.originalTitle || "");
    const hasCustom = Boolean(payload.hasCustomTitle);

    for (const s of state.sessions) {
      if (s.id === id) applyRenamePatch(s, nextTitle, nextOrig, hasCustom);
    }
    if (state.activeDetail && state.activeDetail.id === id) {
      applyRenamePatch(state.activeDetail, nextTitle, nextOrig, hasCustom);
    }
    if (cached?.session) {
      applyRenamePatch(cached.session, nextTitle, nextOrig, hasCustom);
    }

    state.renamingSession = false;
    patchSessionListOnly({ force: true });
    if (state.activeDetail && state.activeDetail.id === id) {
      rerenderRenameRegion("header");
    }
    pushToast(payload.cleared ? UI_COPY.session.renameReset : UI_COPY.session.renameSaved);
    if (!isLeftListRefreshFrozen()) scheduleDeferredListFlush(60);
  } catch (err) {
    for (const [obj, prev] of prevSnap.entries()) {
      obj.title = prev.title;
      obj.hasCustomTitle = prev.hasCustomTitle;
      if (prev.originalTitle !== undefined) obj.originalTitle = prev.originalTitle;
      else delete obj.originalTitle;
    }
    state.renamingSession = false;
    patchSessionListOnly({ force: true });
    if (state.activeDetail && state.activeDetail.id === id) {
      rerenderRenameRegion("header");
    }
    pushToast(`${UI_COPY.session.renameFailed}: ${err?.message || String(err)}`, true);
  }
}

document.addEventListener("dblclick", (e) => {
  const titleEl = e.target instanceof Element ? e.target.closest(".detail-title[data-rename-id]") : null;
  if (!titleEl) return;
  const id = titleEl.dataset.renameId || "";
  if (id) {
    e.preventDefault();
    startRenameSession(id, "header");
  }
});

document.addEventListener("input", (e) => {
  const el = e.target;
  if (el instanceof HTMLInputElement && (el.id === "session-rename-input" || el.id === "detail-rename-input")) {
    state.editingSessionDraft = el.value;
  }
});

document.addEventListener("keydown", (e) => {
  const el = e.target;
  if (el instanceof HTMLInputElement && (el.id === "session-rename-input" || el.id === "detail-rename-input")) {
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commitRenameSession();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelRenameSession();
    }
  }
});

void bootstrap();
