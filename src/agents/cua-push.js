import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { getCuaClient, isCuaDriverAvailable } from "../tools/desktop-cua.js";

const PLATFORM = os.platform();
const WINDOW_CACHE_TTL_MS = 4000;
const INPUT_ELEMENT_QUERY = "chat|prompt|message|ask|input|reply|composer|edit|textarea|document|发送|提问|输入|对话|追问";

export const DESKTOP_WINDOW_SPECS = Object.freeze({
  antigravity: {
    appPatterns: [/^antigravity$/i, /antigravity/i],
    titlePatterns: [/antigravity/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
  codex: {
    appPatterns: [/^codex$/i, /^chatgpt$/i, /openai\.codex/i],
    titlePatterns: [/\bcodex\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  claude: {
    appPatterns: [/^claude$/i],
    titlePatterns: [/\bclaude\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  cursor: {
    appPatterns: [/^cursor$/i],
    titlePatterns: [/\bcursor\b/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
  windsurf: {
    appPatterns: [/^windsurf$/i],
    titlePatterns: [/\bwindsurf\b/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
  zcode: {
    appPatterns: [/^zcode$/i],
    titlePatterns: [/\bzcode\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  workbuddy: {
    appPatterns: [/^workbuddy$/i, /^codebuddy$/i],
    titlePatterns: [/workbuddy|codebuddy/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  dsh: {
    appPatterns: [/deepseek\s*harness/i, /^dsh$/i],
    titlePatterns: [/deepseek\s*harness/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  opencode: {
    appPatterns: [/^opencode$/i],
    titlePatterns: [/\bopencode\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  gemini: {
    appPatterns: [/^gemini$/i],
    titlePatterns: [/^google gemini(?:\s*[-—|]|$)/i, /^gemini\s*[-—|]/i, /gemini\.google\.com/i],
    allowBrowserTitleMatch: true,
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  accio: {
    appPatterns: [/^accio$/i],
    titlePatterns: [/\baccio\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  qoder: {
    appPatterns: [/^qoder$/i],
    titlePatterns: [/\bqoder\b/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
  copaw: {
    appPatterns: [/^copaw$/i],
    titlePatterns: [/\bcopaw\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  "factory-droid": {
    appPatterns: [/^factory(?:-desktop|\s+desktop)?$/i, /^droid$/i],
    titlePatterns: [/\bfactory\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  openclaw: {
    appPatterns: [/^openclaw$/i, /^moltbot$/i, /^clawdbot$/i],
    titlePatterns: [/\b(?:openclaw|moltbot|clawdbot)\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  moonclaw: {
    appPatterns: [/^moonclaw$/i, /^moonsuite$/i],
    titlePatterns: [/\b(?:moonclaw|moonsuite)\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  autoclaw: {
    appPatterns: [/^autoclaw$/i],
    titlePatterns: [/(?:autoclaw|澳龙)/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  qclaw: {
    appPatterns: [/^qclaw$/i],
    titlePatterns: [/(?:qclaw|腾讯龙虾)/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  lobsterai: {
    appPatterns: [/^lobsterai$/i],
    titlePatterns: [/(?:lobsterai|有道龙虾)/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  easyclaw: {
    appPatterns: [/^easyclaw$/i],
    titlePatterns: [/\beasyclaw\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  maxclaw: {
    appPatterns: [/^maxclaw$/i],
    titlePatterns: [/\bmaxclaw\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  kimiclaw: {
    appPatterns: [/^kimiclaw$/i],
    titlePatterns: [/\bkimiclaw\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  arkclaw: {
    appPatterns: [/^arkclaw$/i],
    titlePatterns: [/\barkclaw\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [],
  },
  traecli: {
    appPatterns: [/^trae(?:\s+solo)?(?:\s+cn)?$/i],
    titlePatterns: [/\btrae(?:\s+solo)?(?:\s+cn)?\b/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
  cherrystudio: {
    appPatterns: [/^cherry\s*studio$/i],
    titlePatterns: [/\bcherry\s*studio\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  grokbot: {
    appPatterns: [/^grok\s*bot$/i],
    titlePatterns: [/\bgrok\s*bot\b/i],
    projectWindowed: false,
    chatHotkeys: [],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "n"] : ["ctrl", "n"]],
  },
  kiro: {
    appPatterns: [/^kiro$/i],
    titlePatterns: [/\bkiro\b/i],
    projectWindowed: true,
    chatHotkeys: [PLATFORM === "darwin" ? ["cmd", "l"] : ["ctrl", "l"]],
    newChatHotkeys: [PLATFORM === "darwin" ? ["cmd", "shift", "l"] : ["ctrl", "shift", "l"]],
  },
});

const BROWSER_APP_RE = /^(?:google\s*chrome|chrome|msedge|microsoft\s*edge|edge|firefox|safari|arc|brave|opera|vivaldi)$/i;
const IDE_OR_TERMINAL_APP_RE = /^(?:code|visual studio code|cursor|windsurf|antigravity|zcode|windowsterminal|windows terminal|powershell|pwsh|cmd|terminal|iterm2?|warp|wezterm|alacritty)$/i;

export function isBrowserAppWindow(win) {
  const appName = String(win?.app_name || win?.app || "").trim();
  return Boolean(appName && BROWSER_APP_RE.test(appName));
}

let cachedWindowsSnapshot = { at: 0, client: null, windows: [] };
let inflightWindowsKey = null;
let inflightWindowsPromise = null;

function extractPayloadFromCuaResult(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.structuredContent && typeof raw.structuredContent === "object") {
    return raw.structuredContent;
  }
  const text = Array.isArray(raw.content)
    ? raw.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n").trim()
    : "";
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function isBackgroundUnavailableError(rawOrErr) {
  const msg =
    rawOrErr instanceof Error
      ? rawOrErr.message
      : Array.isArray(rawOrErr?.content)
      ? rawOrErr.content.map((c) => c?.text || "").join(" ")
      : JSON.stringify(rawOrErr || "");
  return /background_unavailable|cannot deliver in background|postmessage.*drop|requires foreground/i.test(msg);
}

function parseWindowRecords(raw) {
  const sc = extractPayloadFromCuaResult(raw);
  if (Array.isArray(sc?.windows)) return sc.windows;
  if (Array.isArray(sc)) return sc;
  const text = Array.isArray(raw?.content)
    ? raw.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    : "";
  const parsed = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/window_id[=:]\s*(\d+).*?pid[=:]\s*(\d+)/i);
    if (m) {
      parsed.push({
        window_id: Number(m[1]),
        pid: Number(m[2]),
        app_name: line,
        title: line,
        is_on_screen: true,
        minimized: false,
      });
    }
  }
  return parsed;
}

export async function listAllDesktopWindows({ cuaClient, force = false } = {}) {
  const now = Date.now();
  const client = cuaClient || (isCuaDriverAvailable() ? getCuaClient() : null);
  if (!client) {
    cachedWindowsSnapshot = { at: now, client: null, windows: [] };
    return [];
  }
  if (
    !force &&
    cachedWindowsSnapshot.client === client &&
    cachedWindowsSnapshot.at > 0 &&
    now - cachedWindowsSnapshot.at < WINDOW_CACHE_TTL_MS
  ) {
    return cachedWindowsSnapshot.windows;
  }
  if (!force && inflightWindowsPromise && inflightWindowsKey === client) {
    return await inflightWindowsPromise;
  }
  const run = (async () => {
    try {
      const raw = await client.callTool("list_windows", { on_screen_only: false }, 5000);
      if (raw?.isError) return [];
      const windows = parseWindowRecords(raw);
      cachedWindowsSnapshot = { at: Date.now(), client, windows };
      return windows;
    } catch {
      return [];
    } finally {
      if (inflightWindowsPromise === run) {
        inflightWindowsPromise = null;
        inflightWindowsKey = null;
      }
    }
  })();
  inflightWindowsKey = client;
  inflightWindowsPromise = run;
  return await run;
}

export function extractProjectBasename(cwd) {
  const raw = String(cwd || "").trim();
  if (!raw) return "";
  try {
    return path.basename(path.resolve(raw));
  } catch {
    return path.basename(raw);
  }
}

function windowMatchesProjectTitle(win, projectName) {
  if (!projectName) return false;
  const title = String(win?.title || "").trim();
  if (!title) return false;
  const escaped = projectName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`(?:^|[\\s\\-—|/:\\\\(\\[\\]])${escaped}(?:$|[\\s\\-—|/:\\\\)\\]\\]])`, "i");
  if (tokenRe.test(title)) return true;
  if (projectName.length >= 3 && title.toLowerCase().includes(projectName.toLowerCase())) return true;
  return false;
}

export function launchProjectIdeWindow({ executable = "", cwd = "" } = {}) {
  const exe = String(executable || "").trim();
  const dir = String(cwd || "").trim();
  if (!exe || !dir) return false;
  try {
    const useShell = PLATFORM === "win32" && /\.(?:cmd|bat)$/i.test(exe);
    const child = spawn(exe, [path.resolve(dir)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      ...(useShell ? { shell: true } : {}),
    });
    child.unref?.();
    return Boolean(child?.pid || true);
  } catch {
    return false;
  }
}

export function matchDesktopWindow(engine, windows = [], { cwd = "", strictProjectWindow } = {}) {
  const cleanEng = String(engine || "").toLowerCase().trim();
  const escaped = cleanEng.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const spec =
    DESKTOP_WINDOW_SPECS[cleanEng] ||
    (cleanEng
      ? {
          appPatterns: [new RegExp(escaped, "i")],
          titlePatterns: [new RegExp(`\\b${escaped}\\b`, "i")],
          projectWindowed: false,
          chatHotkeys: [],
          newChatHotkeys: [],
        }
      : null);
  if (!spec || !Array.isArray(windows) || windows.length === 0) return null;
  const matches = windows.filter((w) => {
    const appName = String(w?.app_name || w?.app || "").trim();
    const title = String(w?.title || "").trim();
    const bounds = w?.bounds || {};
    const area = (Number(bounds.width) || 0) * (Number(bounds.height) || 0);
    if (bounds.width !== undefined && area > 0 && area < 40_000) return false;
    const appMatch = spec.appPatterns.some((re) => re.test(appName));
    if (appMatch) return true;
    if (IDE_OR_TERMINAL_APP_RE.test(appName)) return false;
    if (BROWSER_APP_RE.test(appName) && !spec.allowBrowserTitleMatch) return false;
    return spec.titlePatterns.some((re) => re.test(title));
  });
  if (matches.length === 0) return null;

  const projectName = extractProjectBasename(cwd);
  const enforceProject = strictProjectWindow !== undefined ? Boolean(strictProjectWindow) : Boolean(projectName && spec.projectWindowed);
  if (projectName) {
    const projectMatches = matches.filter((w) => windowMatchesProjectTitle(w, projectName));
    if (projectMatches.length > 0) {
      projectMatches.sort((a, b) => {
        const aScore = (a.is_on_screen ? 1000 : 0) + (a.minimized ? -500 : 0) + (Number(a.z_index) || 0);
        const bScore = (b.is_on_screen ? 1000 : 0) + (b.minimized ? -500 : 0) + (Number(b.z_index) || 0);
        return bScore - aScore;
      });
      return projectMatches[0];
    }
    if (enforceProject && spec.projectWindowed) {
      return null;
    }
  }

  matches.sort((a, b) => {
    const aScore = (a.is_on_screen ? 1000 : 0) + (a.minimized ? -500 : 0) + (Number(a.z_index) || 0);
    const bScore = (b.is_on_screen ? 1000 : 0) + (b.minimized ? -500 : 0) + (Number(b.z_index) || 0);
    return bScore - aScore;
  });
  return matches[0];
}

function scoreInputElement(el, windowHeight = 800) {
  const role = String(el?.role || el?.control_type || "").toLowerCase();
  const label = String(el?.name || el?.title || el?.label || el?.placeholder || el?.automation_id || "").trim();
  const actions = Array.isArray(el?.actions) ? el.actions.map((a) => String(a).toLowerCase()) : [];
  const frame = el?.frame || {};
  const width = Number(frame.width) || 0;
  const height = Number(frame.height) || 0;

  const isEditableRole =
    /edit|document|textarea|textbox|combobox|axtextarea|axtextfield/.test(role) ||
    actions.includes("setvalue");
  if (!isEditableRole) return -1;
  if ((width > 0 && width < 48) || (height > 0 && height < 14)) return -1;
  if (/search|filter|find|address|url|branch|commit|搜索|查找|筛选|过滤/i.test(label) && !/chat|ask|prompt|对话|提问/i.test(label)) {
    return 1;
  }

  let score = 20;
  if (/ask|chat|prompt|message|reply|follow.?up|composer|type|send|instruction|anything|对话|提问|追问|发送|输入|消息|指令/i.test(label)) {
    score += 60;
  }
  if (/textarea|document|edit/.test(role)) score += 10;
  if (windowHeight > 0 && Number(frame.y) > windowHeight * 0.45) {
    score += 20;
  }
  if (width >= 200) score += 10;
  return score;
}

function pickBestInputElement(elements = [], windowBounds = {}) {
  const h = Number(windowBounds?.height) || 800;
  let best = null;
  let bestScore = -1;
  for (const el of elements) {
    const score = scoreInputElement(el, h);
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return bestScore > 0 ? best : null;
}

function pickSendButtonElement(elements = []) {
  return (
    elements.find((el) => {
      const role = String(el?.role || el?.control_type || "").toLowerCase();
      const label = String(el?.name || el?.title || el?.label || "").trim();
      return /button|axbutton/.test(role) && /^(send|submit|发送|提交)$/i.test(label);
    }) || null
  );
}

async function callWithBackgroundFallback(client, toolName, baseArgs, timeoutMs = 10_000) {
  const first = await client.callTool(toolName, { ...baseArgs, delivery_mode: "background" }, timeoutMs);
  if (!first?.isError) return first;
  if (!isBackgroundUnavailableError(first)) {
    const errText = Array.isArray(first?.content) ? first.content.map((c) => c?.text || "").join(" ") : "CUA action failed";
    throw new Error(errText || `CUA ${toolName} failed`);
  }
  const second = await client.callTool(toolName, { ...baseArgs, delivery_mode: "foreground" }, timeoutMs);
  if (second?.isError) {
    const errText = Array.isArray(second?.content) ? second.content.map((c) => c?.text || "").join(" ") : "CUA foreground fallback failed";
    throw new Error(errText || `CUA ${toolName} foreground failed`);
  }
  return second;
}

async function readWindowElements(client, win, query) {
  const raw = await client.callTool(
    "get_window_state",
    {
      pid: win.pid,
      window_id: win.window_id,
      tree_format: "elements",
      include_screenshot: false,
      max_elements: 400,
      timeout_ms: 3500,
      ...(query ? { query } : {}),
    },
    10_000
  );
  if (raw?.isError) return { elements: [], revision: undefined };
  const sc = extractPayloadFromCuaResult(raw) || {};
  return {
    elements: Array.isArray(sc.elements) ? sc.elements : [],
    revision: typeof sc.ui_tree_revision === "number" ? sc.ui_tree_revision : undefined,
  };
}

export async function pushViaCua({
  engine,
  message,
  title = "",
  cwd = "",
  strictProjectWindow,
  newSession = false,
  cuaClient,
  launchApp,
  openWindowWaitMs = 5000,
} = {}) {
  const cleanEngine = String(engine || "").toLowerCase();
  const payloadText = String(message || "").trim();
  if (!payloadText) throw new Error("Message is required for desktop foreground injection.");
  if (!cuaClient && !isCuaDriverAvailable()) {
    throw new Error("Cua Driver binary not found for desktop foreground injection.");
  }

  const client = cuaClient || getCuaClient();
  const spec = DESKTOP_WINDOW_SPECS[cleanEngine];
  const enforceProject =
    strictProjectWindow !== undefined ? Boolean(strictProjectWindow && spec?.projectWindowed) : Boolean(cwd && spec?.projectWindowed);
  let windows = await listAllDesktopWindows({ cuaClient: client, force: true });
  let win = matchDesktopWindow(cleanEngine, windows, { cwd, strictProjectWindow: enforceProject });

  if (!win && cwd && enforceProject && typeof launchApp === "function") {
    const launched = await launchApp(cwd);
    if (launched) {
      const deadline = Date.now() + Math.max(300, Number(openWindowWaitMs) || 5000);
      while (Date.now() < deadline && !win) {
        await new Promise((r) => setTimeout(r, 300));
        windows = await listAllDesktopWindows({ cuaClient: client, force: true });
        win = matchDesktopWindow(cleanEngine, windows, { cwd, strictProjectWindow: enforceProject });
      }
    }
  }

  if (!win) {
    const proj = extractProjectBasename(cwd);
    if (proj && enforceProject) {
      throw new Error(`No running desktop window found for '${cleanEngine}' matching project '${proj}'.`);
    }
    throw new Error(`No running desktop window found for '${cleanEngine}'.`);
  }

  if (newSession && (spec?.newChatHotkeys?.length || spec?.chatHotkeys?.length)) {
    const openKeys = spec.newChatHotkeys?.[0] || spec.chatHotkeys?.[0];
    await callWithBackgroundFallback(client, "hotkey", {
      pid: win.pid,
      window_id: win.window_id,
      keys: openKeys,
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
  }

  let state = await readWindowElements(client, win, INPUT_ELEMENT_QUERY);
  let inputEl = pickBestInputElement(state.elements, win.bounds);

  if (!inputEl) {
    state = await readWindowElements(client, win, "");
    inputEl = pickBestInputElement(state.elements, win.bounds);
  }

  if (!inputEl && spec?.chatHotkeys?.length) {
    await callWithBackgroundFallback(client, "hotkey", {
      pid: win.pid,
      window_id: win.window_id,
      keys: spec.chatHotkeys[0],
    });
    await new Promise((r) => setTimeout(r, 250));
    state = await readWindowElements(client, win, INPUT_ELEMENT_QUERY);
    inputEl = pickBestInputElement(state.elements, win.bounds);
  }

  const useAsciiTyping = /^[\x20-\x7e]+$/.test(payloadText) && !payloadText.includes("\n");
  const targetRef = inputEl?.element_token
    ? {
        element_token: inputEl.element_token,
        ...(state.revision !== undefined ? { ui_tree_revision: state.revision } : {}),
      }
    : {
        pid: win.pid,
        window_id: win.window_id,
        x: Math.max(40, Math.round((Number(win.bounds?.width) || 960) * 0.65)),
        y: Math.max(40, Math.round((Number(win.bounds?.height) || 720) - 68)),
      };

  await callWithBackgroundFallback(client, "click", targetRef);

  if (useAsciiTyping) {
    await callWithBackgroundFallback(client, "type_text", {
      pid: win.pid,
      window_id: win.window_id,
      text: payloadText,
      literal: true,
    });
  } else {
    let previousClipboard = "";
    try {
      const prevRaw = await client.callTool("clipboard_read", { include_text: true }, 3000);
      const prevSc = extractPayloadFromCuaResult(prevRaw);
      if (typeof prevSc?.text === "string") previousClipboard = prevSc.text;
    } catch {}

    await client.callTool("clipboard_write", { text: payloadText }, 4000);
    await callWithBackgroundFallback(client, "hotkey", {
      pid: win.pid,
      window_id: win.window_id,
      keys: [PLATFORM === "darwin" ? "cmd" : "ctrl", "v"],
    });

    if (previousClipboard) {
      setTimeout(() => {
        client.callTool("clipboard_write", { text: previousClipboard }, 3000).catch(() => {});
      }, 200).unref?.();
    }
  }

  const sendBtn = pickSendButtonElement(state.elements);
  if (sendBtn?.element_token) {
    await callWithBackgroundFallback(client, "click", {
      element_token: sendBtn.element_token,
    }).catch(async () => {
      await callWithBackgroundFallback(client, "press_key", {
        pid: win.pid,
        window_id: win.window_id,
        key: "return",
      });
    });
  } else {
    await callWithBackgroundFallback(client, "press_key", {
      pid: win.pid,
      window_id: win.window_id,
      key: "return",
    });
  }

  const label = win.app_name || cleanEngine;
  const winTitle = win.title ? ` (${win.title})` : "";
  return {
    delivered: true,
    transport: "cua_ui",
    foregroundVisible: true,
    pid: win.pid,
    windowId: win.window_id,
    output: `Injected${title ? ` [${title}]` : ""} into ${label} foreground window${winTitle}`,
  };
}
