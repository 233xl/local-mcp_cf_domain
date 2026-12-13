import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import {
  analyzeAuthInput,
  detectAuthPageLanguage,
  getAuthSessionLinkHint,
  renderAuthPageHtml,
} from "../core/auth-page.js";
import { discoverLocalSkills } from "../core/context-discovery.js";
import { isPathInside } from "../core/config.js";
import { renderPortalPageHtml } from "../core/portal-page.js";
import { corsHeaders } from "../core/protocol.js";
import { getUnifiedUpdateStatus, recordUiActivityForMcp } from "../core/updater-client.js";
import { acceptWebSocketUpgrade } from "../core/ws-server.js";
import {
  createAttachmentStore,
  isSafeInlinePreviewMime,
  MAX_ATTACHMENT_BYTES,
} from "./attachments.js";
import {
  buildWorkflowPresetInstruction,
  parseSlashPresetCommand,
} from "../agents/workflow-presets.js";
import { getUiCopy } from "./copy.js";
import {
  AMBIGUOUS_MPEG_TS_EXTS,
  MAGIC_SNIFF_BYTES,
  sniffWorkspaceFile,
} from "./file-sniff.js";
import {
  classifyWorkspaceMedia,
  createImagePreviewCache,
  handleWorkspaceMediaRequest,
  resolveWorkspaceMediaDescriptor,
} from "./media-preview.js";
import { renderQrSvg } from "./qr.js";
import { createSessionStreamManager } from "./session-stream.js";
import { createSessionController } from "./sessions.js";
import { DEFAULT_DETAIL_PAGE_LIMIT } from "./sessions/io-cache.js";
import { createShellManager } from "./shell-manager.js";
import { createUiStaticAssets, UI_STATIC_ASSET_DEFS } from "./static-assets.js";
import { DEFAULT_BROWSER_ICE_SERVERS, WebRtcPeerManager } from "./webrtc/peer-session.js";
import { parseSessionFilterValues } from "./ui-db.js";

const UI_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(UI_DIR, "public");
const PUBLIC_DIST_DIR = path.join(UI_DIR, "public-dist");
const COOKIE_NAME = "lmcp_ui_sess";
const COOKIE_TTL_SECONDS = 30 * 24 * 3600;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_DIFF_CHARS = 160 * 1024;
const MAX_ENV_SECRET_VALUE_BYTES = 32 * 1024;
const ENV_SECRET_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GZIP_MIN_BYTES = 2048;

function mergeVaryHeader(existingVary, token) {
  const raw = String(existingVary || "").trim();
  if (!raw) return token;
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) return raw;
  return `${raw}, ${token}`;
}

export function sendJson(res, statusCode, payload, extraHeaders = {}, req = res?.req) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const acceptEnc = String(req?.headers?.["accept-encoding"] || "");
  const headers = {
    ...corsHeaders(),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  };
  if (req?.method !== "HEAD" && jsonBuf.length > GZIP_MIN_BYTES && /\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(jsonBuf, { level: 6 });
    const varyKey = Object.keys(headers).find((k) => k.toLowerCase() === "vary") || "Vary";
    headers[varyKey] = mergeVaryHeader(headers[varyKey], "Accept-Encoding");
    headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = String(gz.length);
    res.writeHead(statusCode, headers);
    res.end(gz);
    return;
  }
  headers["Content-Length"] = String(jsonBuf.length);
  res.writeHead(statusCode, headers);
  res.end(jsonBuf);
}

function formatEnvSecretValue(value) {
  const raw = String(value ?? "");
  if (raw === "" || /[\s#"\\'\r\n$`]/.test(raw)) {
    const escaped = raw
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return `"${escaped}"`;
  }
  return raw;
}

function upsertDotEnvText(existingText, key, formattedValue) {
  const raw = String(existingText ?? "");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  if (!raw) {
    return { content: `${key}=${formattedValue}\n`, updated: false };
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const nextLines = [];
  let updated = false;
  for (const line of lines) {
    const m = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=.*)$/.exec(line);
    if (m && m[2] === key) {
      if (!updated) {
        const prefix = m[1].trimStart().startsWith("export") ? m[1] : "";
        nextLines.push(`${prefix}${key}=${formattedValue}`);
        updated = true;
      }
      continue;
    }
    nextLines.push(line);
  }
  if (!updated) {
    nextLines.push(`${key}=${formattedValue}`);
  }
  return {
    content: `${nextLines.join(eol)}${eol}`,
    updated,
  };
}

async function ensureGitignoreHasDotEnv(resolvedCwd) {
  const gitStat = await lstat(path.join(resolvedCwd, ".git")).catch(() => null);
  if (!gitStat) return false;

  const gitignorePath = path.join(resolvedCwd, ".gitignore");
  const giStat = await lstat(gitignorePath).catch(() => null);
  let existing = "";
  if (giStat) {
    if (giStat.isSymbolicLink()) {
      const realGi = await realpath(gitignorePath).catch(() => "");
      if (!realGi || !isPathInside(resolvedCwd, realGi)) {
        throw new Error("Symlink .gitignore target is outside workspace.");
      }
    }
    if (giStat.isDirectory()) return false;
    existing = await readFile(gitignorePath, "utf8");
  }

  let ignored = false;
  for (const rawLine of existing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^(?:\/)?\.env\*?$/.test(line) || /^\*\.env$/.test(line)) {
      ignored = true;
    } else if (/^!(?:\/)?\.env\*?$/.test(line)) {
      ignored = false;
    }
  }
  if (ignored) return false;

  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  lines.push(".env");
  await writeFile(gitignorePath, `${lines.join(eol)}${eol}`, "utf8");
  return true;
}

function runGitReadOnly(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      }
    );
  });
}

function safeEqualStr(a, b) {
  const left = Buffer.from(String(a ?? ""), "utf8");
  const right = Buffer.from(String(b ?? ""), "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== "string" || !header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

async function readJsonBody(req, maxBytes = 65536) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new RangeError("Request payload too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function clientIp(req) {
  const fwd = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || String(req.socket?.remoteAddress || "unknown");
}

function isSecureRequest(req, config) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  if (String(config.state.publicMcpUrl || "").startsWith("https://")) return true;
  return false;
}

const SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-cache",
};

const MAX_WORKSPACE_DELETE_BATCH = 200;

function normalizePathForCompare(rawPath) {
  let clean = path.resolve(String(rawPath || ""));
  const root = path.parse(clean).root;
  while (clean.length > root.length && (clean.endsWith("/") || clean.endsWith("\\"))) {
    clean = clean.slice(0, -1);
  }
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

async function resolveNormalizedComparePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  try {
    return normalizePathForCompare(await realpath(resolved));
  } catch {
    const parent = path.dirname(resolved);
    try {
      const realParent = await realpath(parent);
      return normalizePathForCompare(path.join(realParent, path.basename(resolved)));
    } catch {
      return normalizePathForCompare(resolved);
    }
  }
}

function isSameOrSubPath(parentNorm, childNorm) {
  if (!parentNorm || !childNorm) return false;
  if (parentNorm === childNorm) return true;
  const rel = path.relative(parentNorm, childNorm);
  return Boolean(rel && rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function validateWorkspaceEntryRelName(rawName, kind) {
  if (typeof rawName !== "string") {
    return { ok: false, error: "Invalid name" };
  }
  let cleaned = rawName.trim().replace(/\\/g, "/");
  if (kind === "dir") {
    cleaned = cleaned.replace(/\/+$/, "");
  }
  if (!cleaned || cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned) || /[\x00-\x1f]/.test(cleaned)) {
    return { ok: false, error: "Invalid name or path" };
  }
  const segments = cleaned.split("/");
  if (segments.length === 0 || segments.length > 24) {
    return { ok: false, error: "Invalid path depth" };
  }
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.length > 255) {
      return { ok: false, error: "Invalid path segment" };
    }
    if (seg === ".env" || seg.startsWith(".env.")) {
      return { ok: false, error: "Managing .env files here is not allowed" };
    }
    if (process.platform === "win32" && /[<>:"|?*]/.test(seg)) {
      return { ok: false, error: "Name contains characters not allowed on Windows" };
    }
  }
  return { ok: true, relPath: segments.join("/"), segments };
}

async function assertSafeWorkspaceDeleteTarget(targetPath, rootDir, config) {
  const rootNorm = await resolveNormalizedComparePath(rootDir);
  const targetNorm = normalizePathForCompare(targetPath);
  const parsedRoot = normalizePathForCompare(path.parse(targetNorm).root);
  if (targetNorm === parsedRoot) {
    throw new Error("Refusing to delete filesystem root.");
  }
  const homeNorm = await resolveNormalizedComparePath(os.homedir());
  if (targetNorm === homeNorm) {
    throw new Error("Refusing to delete user home directory.");
  }
  if (targetNorm === rootNorm) {
    throw new Error("Refusing to delete workspace root directory.");
  }
  if (!isSameOrSubPath(rootNorm, targetNorm)) {
    throw new Error("Target escapes workspace root.");
  }
  const roots = Array.isArray(config?.state?.allowedRoots) ? config.state.allowedRoots : [];
  for (const r of roots) {
    const allowedNorm = await resolveNormalizedComparePath(r);
    if (targetNorm === allowedNorm) {
      throw new Error("Refusing to delete authorized root directory.");
    }
  }
  const baseName = path.basename(targetPath);
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    throw new Error("Refusing to delete .env file via workspace explorer.");
  }
  return targetNorm;
}

function buildSessionListQuery(searchParams) {
  const engineFilters = parseSessionFilterValues(searchParams.getAll("engine"), { splitComma: true });
  const projectFilters = parseSessionFilterValues(searchParams.getAll("project"), { splitComma: false });
  return {
    engineFilter: engineFilters[0] || "all",
    engineFilters,
    runningOnly: searchParams.get("running") === "1",
    projectFilter: projectFilters[0] || "all",
    projectFilters,
    q: searchParams.get("q") || "",
    view: searchParams.get("view") || "legacy",
    offset: Number(searchParams.get("offset") || 0) || 0,
    limit: Number(searchParams.get("limit") || 0) || 0,
    perProject: Number(searchParams.get("perProject") || 5) || 5,
    recentDays: Number(searchParams.get("recentDays") || 7) || 7,
    ungroupedLimit: Number(searchParams.get("ungroupedLimit") || 20) || 20,
    detailId: String(searchParams.get("detailId") || "").trim(),
  };
}

export function createUiRouter({
  config,
  auth,
  audit,
  agentHub,
  homeDir,
  dbPath,
  imgCacheDir,
  attachmentsDir,
  publicDir = PUBLIC_DIR,
  publicDistDir,
  uiDir = UI_DIR,
  webrtc = {},
}) {
  const loginFailures = new Map();
  const sseClients = new Map();
  const wsClients = new Map();
  const wsClientsById = new Map();
  const sseClientsById = new Map();
  const browserIceServers = Array.isArray(webrtc?.browserIceServers)
    ? webrtc.browserIceServers
    : webrtc?.enableStun === false
    ? []
    : DEFAULT_BROWSER_ICE_SERVERS;
  const webrtcMgr = new WebRtcPeerManager({
    maxPeersPerClient: webrtc?.maxPeersPerClient ?? 2,
    maxTotalPeers: webrtc?.maxTotalPeers ?? 32,
    stunServers: webrtc?.stunServers,
    enableIpv6: webrtc?.enableIpv6 ?? true,
    enableStun: webrtc?.enableStun ?? true,
    stunTimeoutMs: webrtc?.stunTimeoutMs ?? 1500,
    handshakeTimeoutMs: webrtc?.handshakeTimeoutMs ?? 12_000,
    idleTimeoutMs: webrtc?.idleTimeoutMs ?? 45_000,
  });
  const sessionCtl = createSessionController({ config, agentHub, homeDir, dbPath });
  const sessionStream = createSessionStreamManager({ sessionCtl });
  const shellMgr = createShellManager({ config });
  const imgCache = createImagePreviewCache({ homeDir, cacheDir: imgCacheDir });
  const resolvedDistDir =
    publicDistDir !== undefined
      ? publicDistDir
      : path.resolve(publicDir) === path.resolve(PUBLIC_DIR)
      ? PUBLIC_DIST_DIR
      : "";
  const staticAssets = createUiStaticAssets({ publicDir, publicDistDir: resolvedDistDir, uiDir });
  const attachmentStore = createAttachmentStore({
    homeDir,
    attachmentsDir,
    getWorkspaceDirs: () => sessionCtl.getKnownWorkspaces?.() || config.state?.allowedRoots || [],
  });

  async function resolveUploadWorkspaceDir({ sessionId = "", clientCwd = "" } = {}) {
    const cleanSessionId = String(sessionId || "").trim();
    const cleanClientCwd = String(clientCwd || "").trim();
    let session = null;
    if (cleanSessionId) {
      try {
        session = sessionCtl.resolveSessionTarget?.(cleanSessionId)?.session || null;
      } catch {
        session = null;
      }
    }
    const candidate = session?.cwd ? String(session.cwd).trim() : cleanClientCwd;
    if (!candidate) return "";
    try {
      const resolved = await config.resolveAllowedPath(candidate, { mustExist: true, accessMode: "write" });
      const resolvedReal = await realpath(resolved).catch(() => path.resolve(resolved));
      const roots = Array.isArray(config.state?.allowedRoots) ? config.state.allowedRoots : [];
      if (roots.length > 0) {
        const realRoots = await Promise.all(roots.map((r) => realpath(r).catch(() => path.resolve(r))));
        if (!realRoots.some((r) => isPathInside(r, resolvedReal))) {
          return "";
        }
      }
      const st = await stat(resolvedReal).catch(() => null);
      if (!st || !st.isDirectory()) return "";
      return resolvedReal;
    } catch {
      return "";
    }
  }
  let lastSeenSecretKey = String(config.state.secretKey || "");

  function normalizeLiveClientId(rawId) {
    const clean = String(rawId || "").trim();
    return /^[A-Za-z0-9_-]{8,96}$/.test(clean) ? clean : randomUUID();
  }

  function detachP2pFromMeta(meta, { closePeer = false, reason = "downgraded", notifyWs = false } = {}) {
    if (!meta) return;
    const oldPeer = meta.p2pPeer;
    const wasP2p = meta.activeTransport === "p2p" || Boolean(oldPeer);
    meta.activeTransport = meta.kind;
    meta.p2pPeer = null;
    meta.p2pRouteKind = "";
    if (closePeer && oldPeer) {
      try {
        oldPeer.close(reason);
      } catch {}
    }
    if (notifyWs && wasP2p && meta.kind === "ws" && meta.transport && !meta.transport.closed) {
      try {
        meta.transport.sendJson({
          type: "p2p_downgraded",
          reason,
          peerId: oldPeer?.peerId || "",
          time: new Date().toISOString(),
        });
      } catch {}
    }
  }

  function cleanupLiveClient(meta) {
    if (!meta) return;
    sessionStream.unsubscribe(meta);
    detachP2pFromMeta(meta, { closePeer: true, reason: "client_closed", notifyWs: false });
    if (meta.id) {
      webrtcMgr.closeClientPeers(meta.id, "client_closed");
    }
    if (meta.kind === "ws") {
      wsClients.delete(meta.transport);
      if (meta.id && wsClientsById.get(meta.id) === meta) {
        wsClientsById.delete(meta.id);
      }
      return;
    }
    sseClients.delete(meta.transport);
    if (meta.id && sseClientsById.get(meta.id) === meta) {
      sseClientsById.delete(meta.id);
    }
  }

  function sendToLiveClient(meta, eventObj, prebuiltSsePayload = "", prebuiltJson = "") {
    if (!meta) return false;
    if (meta.activeTransport === "p2p" && meta.p2pPeer) {
      if (meta.p2pPeer.isOpen()) {
        const text = prebuiltJson || JSON.stringify(eventObj);
        if (meta.p2pPeer.sendText(text)) {
          return true;
        }
      }
      // 0ms seamless downgrade to relay transport without dropping the event.
      detachP2pFromMeta(meta, { closePeer: true, reason: "p2p_send_failed", notifyWs: true });
    }
    if (meta.kind === "ws") {
      const ws = meta.transport;
      if (!ws || ws.closed) {
        cleanupLiveClient(meta);
        return false;
      }
      const ok = prebuiltJson ? ws.sendText(prebuiltJson) : ws.sendJson(eventObj);
      if (!ok) {
        cleanupLiveClient(meta);
        return false;
      }
      return true;
    }
    const res = meta.transport;
    if (!res || res.writableEnded || res.destroyed) {
      cleanupLiveClient(meta);
      return false;
    }
    try {
      const payload = prebuiltSsePayload || `data: ${prebuiltJson || JSON.stringify(eventObj)}\n\n`;
      res.write(payload);
      return true;
    } catch {
      cleanupLiveClient(meta);
      return false;
    }
  }

  function createLiveClientMeta({ kind, transport, clientId, sessionId = "", terminalId = "", workspaceCwd = "" }) {
    const meta = {
      id: clientId,
      kind,
      activeTransport: kind,
      transport,
      p2pPeer: null,
      p2pRouteKind: "",
      secretKey: String(config.state.secretKey || ""),
      connectionMode: config.state.connectionMode,
      sessionId: String(sessionId || "").trim(),
      terminalId: String(terminalId || "").trim(),
      workspaceCwd: String(workspaceCwd || "").trim(),
      sendEvent(eventObj) {
        return sendToLiveClient(meta, eventObj);
      },
    };
    return meta;
  }

  function applyClientSubscription(meta, rawParams = {}) {
    if (!meta || !rawParams || typeof rawParams !== "object") {
      return { sessionId: "", terminalId: "", workspaceCwd: "" };
    }
    const prevSessionId = meta.sessionId;
    const hasSession = "sessionId" in rawParams;
    const hasTerminal = "terminalId" in rawParams;
    const hasWorkspace = "workspaceCwd" in rawParams;
    const sinceVersion = String(rawParams.sinceVersion ?? rawParams.version ?? "").trim();

    if (hasSession) {
      meta.sessionId = String(rawParams.sessionId || "").trim();
    }
    if (hasTerminal) {
      meta.terminalId = String(rawParams.terminalId || "").trim();
    }
    if (hasWorkspace) {
      meta.workspaceCwd = String(rawParams.workspaceCwd || "").trim();
    }

    if (hasSession && (meta.sessionId !== prevSessionId || rawParams.forceCatchup)) {
      if (meta.sessionId) {
        sessionStream.subscribe(meta, meta.sessionId, { sinceVersion });
      } else {
        sessionStream.unsubscribe(meta);
      }
    }

    if (hasTerminal && meta.terminalId && rawParams.sinceShellSeq !== undefined) {
      try {
        const shellData = shellMgr.readOutput(meta.terminalId, Number(rawParams.sinceShellSeq || 0));
        if (shellData && ((Array.isArray(shellData.chunks) && shellData.chunks.length > 0) || shellData.truncated)) {
          sendToLiveClient(meta, {
            type: "shell_output",
            shellId: meta.terminalId,
            seq: Number(shellData.latestSeq || 0),
            status: shellData.shell?.status || "running",
            chunks: shellData.chunks,
            shell: shellData.shell,
            truncated: Boolean(shellData.truncated),
          });
        }
      } catch {}
    }

    return {
      sessionId: meta.sessionId,
      terminalId: meta.terminalId,
      workspaceCwd: meta.workspaceCwd,
    };
  }

  function syncSecretRotationState() {
    const activeSecret = String(config.state.secretKey || "");
    if (activeSecret !== lastSeenSecretKey) {
      lastSeenSecretKey = activeSecret;
      loginFailures.clear();
      revokeStaleLiveClients();
    }
  }

  function revokeStaleLiveClients() {
    if (sseClients.size === 0 && wsClients.size === 0 && webrtcMgr.getActiveCount() === 0) return;
    if (config.state.connectionMode === "local") return;
    const activeSecret = String(config.state.secretKey || "");
    const revokedPayload = { type: "auth_revoked", time: new Date().toISOString() };
    const revokedJson = JSON.stringify(revokedPayload);
    const revokedSse = `data: ${revokedJson}\n\n`;
    for (const [clientRes, meta] of Array.from(sseClients.entries())) {
      if (meta.secretKey !== activeSecret) {
        cleanupLiveClient(meta);
        try {
          clientRes.write(revokedSse);
        } catch {}
        try {
          clientRes.end();
        } catch {}
      }
    }
    for (const [ws, meta] of Array.from(wsClients.entries())) {
      if (meta.secretKey !== activeSecret) {
        if (meta.p2pPeer?.isOpen()) {
          try {
            meta.p2pPeer.sendText(revokedJson);
          } catch {}
        }
        cleanupLiveClient(meta);
        try {
          ws.sendText(revokedJson);
        } catch {}
        try {
          ws.close(1008, "auth_revoked");
        } catch {}
      }
    }
    for (const peer of Array.from(webrtcMgr.peers.values())) {
      if (peer._secretKey && peer._secretKey !== activeSecret) {
        try {
          if (peer.isOpen()) peer.sendText(revokedJson);
        } catch {}
        peer.close("auth_revoked");
      }
    }
  }

  config?.onSecretRotated?.(() => {
    lastSeenSecretKey = String(config.state.secretKey || "");
    loginFailures.clear();
    revokeStaleLiveClients();
  });

  function requestCopy(req) {
    const acceptLang = String(req.headers["accept-language"] || "").split(",")[0].trim();
    return getUiCopy(config.state.uiLanguage || "auto", acceptLang);
  }

  function signSessionToken(expiresAtMs) {
    const payload = String(expiresAtMs);
    const sig = createHmac("sha256", `lmcp-ui-session-v2:${config.state.secretKey}`)
      .update(payload)
      .digest("base64url");
    return `${payload}.${sig}`;
  }

  function verifySessionCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies[COOKIE_NAME];
    if (!raw || !raw.includes(".")) return false;
    const [expStr, sig] = raw.split(".", 2);
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = createHmac("sha256", `lmcp-ui-session-v2:${config.state.secretKey}`)
      .update(expStr)
      .digest("base64url");
    return safeEqualStr(sig, expected);
  }

  function buildSessionCookie(req, token) {
    const secureAttr = isSecureRequest(req, config) ? "; Secure" : "";
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${COOKIE_TTL_SECONDS}; SameSite=Lax${secureAttr}`;
  }

  function buildClearSessionCookie(req) {
    const secureAttr = isSecureRequest(req, config) ? "; Secure" : "";
    return `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secureAttr}`;
  }

  function buildTopLevelCookieUpgradeHeaders(req, url) {
    if (req.method !== "GET" || !config.state.secretKey) return null;
    const shouldRefresh =
      verifySessionCookie(req) ||
      (config.state.connectionMode !== "local" && auth.hasValidSecretKey(req, url));
    if (!shouldRefresh) return null;
    const token = signSessionToken(Date.now() + COOKIE_TTL_SECONDS * 1000);
    return { "Set-Cookie": buildSessionCookie(req, token) };
  }

  function isUiAuthenticated(req, url) {
    if (config.state.connectionMode === "local" && auth.isDirectLoopback(req)) return true;
    if (auth.hasValidSecretKey(req, url)) return true;
    return verifySessionCookie(req);
  }

  function isAllowedOriginUrl(rawUrl, req) {
    const str = String(rawUrl || "").trim();
    if (!str || str.toLowerCase() === "null") return false;
    try {
      const parsed = new URL(str);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
      const originHost = parsed.host.toLowerCase();
      const fwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
      const reqHost = String(req.headers.host || "").trim().toLowerCase();
      const fwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      if (config.state.publicMcpUrl) {
        try {
          if (new URL(config.state.publicMcpUrl).origin.toLowerCase() === parsed.origin.toLowerCase()) {
            return true;
          }
        } catch {}
      }
      if (originHost && fwdHost && originHost === fwdHost) {
        if (fwdProto === "https" && parsed.protocol !== "https:") return false;
        return true;
      }
      if (originHost && reqHost && originHost === reqHost) {
        if (!fwdHost && fwdProto === "https" && parsed.protocol !== "https:") return false;
        return true;
      }
    } catch {}
    return false;
  }

  function checkSameOriginRequest(req) {
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin") {
      return false;
    }
    if (req.headers.origin !== undefined) {
      return isAllowedOriginUrl(req.headers.origin, req);
    }
    if (req.headers.referer !== undefined && String(req.headers.referer || "").trim()) {
      return isAllowedOriginUrl(req.headers.referer, req);
    }
    return true;
  }

  function checkSameOriginMutation(req) {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
    return checkSameOriginRequest(req);
  }

  async function executeLiveRpc(method, rawParams = {}) {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    if (method === "ping") {
      return { status: 200, ok: true, data: { ok: true, t: Date.now() } };
    }
    if (method === "shell_list") {
      return { status: 200, ok: true, data: { ok: true, shells: shellMgr.listShells() } };
    }
    if (method === "shell_output") {
      try {
        const id = String(params.id || "").trim();
        const since = Number(params.since || 0);
        const data = shellMgr.readOutput(id, since);
        return { status: 200, ok: true, data: { ok: true, ...data } };
      } catch (err) {
        return { status: 404, ok: false, data: { ok: false, error: err.message || "Shell not found" } };
      }
    }
    if (method === "shell_input") {
      try {
        const shell = shellMgr.sendInput(params.id, params.data, {
          echo: params.echo !== false,
          signal: params.signal ? String(params.signal) : "",
        });
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to send input" } };
      }
    }
    if (method === "shell_complete") {
      try {
        const result = await shellMgr.completeInput(params.id, params.line, params.cursor);
        return { status: 200, ok: true, data: result };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to complete shell input" } };
      }
    }
    if (method === "shell_interrupt") {
      try {
        const shell = shellMgr.interruptShell(params.id);
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to interrupt shell" } };
      }
    }
    if (method === "shell_clear") {
      try {
        const shell = shellMgr.clearBuffer(params.id);
        return { status: 200, ok: true, data: { ok: true, shell } };
      } catch (err) {
        return { status: 400, ok: false, data: { ok: false, error: err.message || "Failed to clear shell" } };
      }
    }
    if (method === "sessions_list") {
      const qs = new URLSearchParams();
      if (typeof params.query === "string") {
        const parsedQs = new URLSearchParams(params.query.replace(/^\?/, ""));
        for (const [k, v] of parsedQs.entries()) qs.append(k, v);
      } else {
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null || v === "") continue;
          if (Array.isArray(v)) {
            for (const item of v) qs.append(k, String(item));
          } else {
            qs.set(k, String(v));
          }
        }
      }
      const listing = sessionCtl.listSessions(buildSessionListQuery(qs));
      return { status: 200, ok: true, data: { ok: true, ...listing } };
    }
    if (method === "session_detail") {
      const detailId = String(params.detail || params.id || "").trim();
      if (!detailId) {
        return { status: 400, ok: false, data: { ok: false, error: "Missing detail id" } };
      }
      const stepId = String(params.step || "").trim();
      if (stepId) {
        const stepDetail = sessionCtl.getSessionStepDetail(detailId, stepId);
        if (!stepDetail) {
          return { status: 404, ok: false, data: { ok: false, error: "Step detail not found" } };
        }
        return { status: 200, ok: true, data: { ok: true, ...stepDetail } };
      }
      const before = Number(params.before || 0) || 0;
      const rawLimit = Number(params.limit || 0);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_DETAIL_PAGE_LIMIT;
      const version = String(params.version || "");
      const includeStepDetails = params.includeStepDetails === true || params.includeStepDetails === "1";
      const detail = sessionCtl.getSessionDetail(detailId, { before, limit, version, includeStepDetails });
      return { status: 200, ok: true, data: { ok: true, ...detail } };
    }
    return { status: 404, ok: false, data: { ok: false, error: "Unsupported RPC method" } };
  }

  function handleLiveProtocolMessage(meta, msg, { via = "ws", peer = null } = {}) {
    if (!msg || typeof msg !== "object") return;
    syncSecretRotationState();
    const activeSecret = String(config.state.secretKey || "");
    if (config.state.connectionMode !== "local") {
      const boundSecret = meta ? meta.secretKey : peer?._secretKey || "";
      if (boundSecret && boundSecret !== activeSecret) {
        if (peer) peer.close("auth_revoked");
        if (meta) cleanupLiveClient(meta);
        return;
      }
    }

    const reply = (payload) => {
      if (via === "p2p" && peer) {
        return peer.sendJson(payload);
      }
      if (meta?.kind === "ws" && meta.transport && !meta.transport.closed) {
        return meta.transport.sendJson(payload);
      }
      return false;
    };

    if (msg.type === "ping") {
      if (via === "p2p" && peer && meta && peer.isOpen()) {
        if (meta.p2pPeer && meta.p2pPeer !== peer) {
          try {
            meta.p2pPeer.close("superseded");
          } catch {}
        }
        meta.p2pPeer = peer;
        meta.p2pRouteKind = peer.routeKind || "p2p";
        meta.activeTransport = "p2p";
      }
      reply({
        type: "pong",
        ts: msg.ts ?? null,
        serverTime: Date.now(),
        transport: via,
        ...(via === "p2p" && peer ? { routeKind: peer.routeKind, pair: peer.getPairSummary() } : {}),
      });
      return;
    }

    if (msg.type === "subscribe" && meta) {
      const nextSub = applyClientSubscription(meta, msg);
      reply({
        type: "subscribed",
        ...nextSub,
        transport: meta.activeTransport || via,
        time: new Date().toISOString(),
      });
      return;
    }

    if (msg.type === "unsubscribe" && meta) {
      const nextSub = applyClientSubscription(meta, { sessionId: "", terminalId: "", workspaceCwd: "" });
      reply({
        type: "subscribed",
        ...nextSub,
        transport: meta.activeTransport || via,
        time: new Date().toISOString(),
      });
      return;
    }

    if (msg.type === "rpc") {
      const reqId = msg.reqId ?? null;
      const method = String(msg.method || "").trim();
      void executeLiveRpc(method, msg.params).then((rpcRes) => {
        reply({
          type: "rpc_res",
          reqId,
          status: rpcRes.status,
          ok: rpcRes.ok,
          data: rpcRes.data,
        });
      });
    }
  }

  function createBoundWebRtcPeer({ meta = null, clientId = "", secretKey = String(config.state.secretKey || "") }) {
    const resolvedClientId = meta?.id || normalizeLiveClientId(clientId);
    const peer = webrtcMgr.createPeer({
      clientId: resolvedClientId,
      replaceExisting: true,
      onLocalCandidate: ({ peerId, candidate }) => {
        if (meta?.kind === "ws" && meta.transport && !meta.transport.closed) {
          meta.transport.sendJson({ type: "webrtc_ice", peerId, candidate });
        }
      },
      onRouteChange: (pair) => {
        if (!meta || meta.p2pPeer !== peer) return;
        meta.p2pRouteKind = pair?.routeKind || "p2p";
        if (peer.isOpen()) {
          peer.sendJson({ type: "p2p_route", routeKind: meta.p2pRouteKind, pair });
        }
      },
      onMessage: ({ data, isBinary }) => {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(String(data || ""));
        } catch {
          return;
        }
        handleLiveProtocolMessage(meta, msg, { via: "p2p", peer });
      },
      onClose: (reason) => {
        if (meta && meta.p2pPeer === peer) {
          detachP2pFromMeta(meta, { closePeer: false, reason: reason || "p2p_closed", notifyWs: true });
        }
      },
    });
    peer._secretKey = secretKey;
    return peer;
  }

  function broadcastLiveEvent(event) {
    revokeStaleLiveClients();
    if (sseClients.size === 0 && wsClients.size === 0) return;
    const json = JSON.stringify(event);
    const sseData = `data: ${json}\n\n`;
    const isShellTargetEvent =
      (event?.type === "shell_output" || event?.type === "shell_exit") && Boolean(event?.shellId);

    for (const meta of Array.from(wsClients.values())) {
      if (isShellTargetEvent && meta.terminalId && meta.terminalId !== event.shellId) continue;
      sendToLiveClient(meta, event, sseData, json);
    }
    for (const meta of Array.from(sseClients.values())) {
      if (isShellTargetEvent && meta.terminalId && meta.terminalId !== event.shellId) continue;
      sendToLiveClient(meta, event, sseData, json);
    }
  }

  sessionCtl.events.on("change", (ev) => {
    if (ev?.type !== "task_output_chunk" && ev?.type !== "acp_update") {
      broadcastLiveEvent(ev);
    }
    sessionStream.notifyEvent(ev);
  });
  shellMgr.events.on("change", (ev) => broadcastLiveEvent(ev));

  function listEnabledSkills() {
    const res = discoverLocalSkills({
      homedir: homeDir || os.homedir(),
      primarySkillDir: config.state.primarySkillDir || "",
      disabledSkills: config.state.disabledSkills || [],
      pinnedSkills: config.state.pinnedSkills || [],
      maxSkillsPreview: 200,
      useCache: true,
    });
    const list = Array.isArray(res?.skills) ? res.skills : [];
    const seen = new Set();
    const out = [];
    for (const s of list) {
      if (!s?.name || seen.has(s.name)) continue;
      seen.add(s.name);
      out.push({
        name: s.name,
        description: s.description || "",
        path: s.path || "",
        sourceLabel: s.sourceLabel || "",
        pinned: Boolean(s.pinned),
      });
    }
    return out;
  }

  const QUICK_CAPABILITY_PROMPTS = {
    web_search: "Web Search: Use built-in web search / online lookup to verify up-to-date information before answering.",
    image_gen: "Image Generation: Use your built-in image generation / visual creation capability to produce the requested image.",
    code_review: "Code Review: Perform a thorough review focusing on correctness, edge cases, regressions, and security.",
    plan_mode: "Deep Plan: Analyze requirements and outline a clear, step-by-step execution plan before making changes.",
    browser_task: "Browser Automation: Use the browser capability to inspect or interact with the live web page directly.",
  };

  function buildEnhancedPrompt({ prompt, skills, capabilities, presets = [], goalMode, attachments = [], snippets = [] }) {
    const parsedSlash = parseSlashPresetCommand(prompt);
    const basePrompt = parsedSlash.matched ? parsedSlash.remainingPrompt : String(prompt || "").trim();
    const cleanAttachments = Array.isArray(attachments) ? attachments.filter((a) => a && a.path) : [];
    const cleanSnippets = Array.isArray(snippets)
      ? snippets
          .map((s, idx) => ({
            title: String(s?.title || `Snippet ${idx + 1}`).trim(),
            content: String(s?.content || "").trim(),
          }))
          .filter((s) => s.content)
          .slice(0, 8)
      : [];
    const combinedPresets = [
      ...(Array.isArray(presets) ? presets : []),
      ...(parsedSlash.matched && parsedSlash.presetId ? [parsedSlash.presetId] : []),
    ];
    if (!basePrompt && combinedPresets.length === 0 && cleanAttachments.length === 0 && cleanSnippets.length === 0) return "";
    const parts = [];
    const presetBlock = buildWorkflowPresetInstruction({
      presets: combinedPresets,
      profileArg: parsedSlash.profileArg,
      forwardedSkills: parsedSlash.forwardedSkills,
    });
    if (presetBlock) {
      parts.push(presetBlock);
    }
    if (goalMode) {
      parts.push(
        "[GOAL MODE]\nWork continuously toward the user's goal: plan, implement, verify with real checks, fix blockers on your own, and summarize concrete verified results before stopping."
      );
    }
    if (Array.isArray(capabilities) && capabilities.length > 0) {
      const capLines = [];
      const seenCap = new Set();
      for (const rawCap of capabilities.slice(0, 6)) {
        const key = String(rawCap || "").trim().toLowerCase();
        if (!key || seenCap.has(key)) continue;
        seenCap.add(key);
        const line = QUICK_CAPABILITY_PROMPTS[key];
        if (line) capLines.push(`- ${line}`);
      }
      if (capLines.length > 0) {
        parts.push(`[QUICK CAPABILITIES]\nPrioritize the following requested platform capabilities:\n${capLines.join("\n")}`);
      }
    }
    if (Array.isArray(skills) && skills.length > 0) {
      const available = listEnabledSkills();
      const byName = new Map(available.map((s) => [s.name.toLowerCase(), s]));
      const refs = [];
      for (const rawName of skills.slice(0, 8)) {
        const key = String(rawName || "").trim().toLowerCase();
        const found = byName.get(key);
        if (found) {
          refs.push(`- ${found.name} (${found.path})${found.description ? `: ${found.description}` : ""}`);
        }
      }
      if (refs.length > 0) {
        parts.push(`[SKILL REFERENCES]\nRead and follow the referenced SKILL.md instructions before acting:\n${refs.join("\n")}`);
      }
    }
    if (cleanAttachments.length > 0) {
      const attLines = cleanAttachments.map((a) => {
        const cleanPath = String(a.path || "").trim().replace(/^["'`]+|["'`]+$/g, "");
        const kb = a.size ? `${Math.max(0.1, a.size / 1024).toFixed(1)} KB` : "";
        const meta = [a.mimeType || a.kind, kb].filter(Boolean).join(", ");
        const rel = a.relativePath ? ` [${a.relativePath}]` : "";
        return `- ${a.name}${meta ? ` (${meta})` : ""}${rel}\n  ${cleanPath}`;
      });
      parts.push(
        `[ATTACHED FILES]\nInspect or read the following attached files/images using read_file at their exact paths:\n${attLines.join("\n")}`
      );
    }
    if (cleanSnippets.length > 0) {
      for (const sn of cleanSnippets) {
        parts.push(`[PASTED SNIPPET: ${sn.title}]\n${sn.content}`);
      }
    }
    if (basePrompt) parts.push(basePrompt);
    return parts.join("\n\n");
  }

  // Adaptive lightweight pulse: 1.5s while any session is active, 6s when all sessions are idle.
  // Also emit SSE comment keepalive ticks so reverse proxies / tunnels never drop quiet connections.
  let idlePulseTicks = 0;
  let keepaliveTicks = 0;
  const pulseTimer = setInterval(() => {
    if (sseClients.size === 0 && wsClients.size === 0) return;
    const active = Boolean(sessionCtl.hasActiveSessions?.());
    keepaliveTicks += 1;
    if (!active) {
      idlePulseTicks += 1;
      if (idlePulseTicks < 4) {
        if (keepaliveTicks >= 10) {
          keepaliveTicks = 0;
          for (const [res, meta] of Array.from(sseClients.entries())) {
            try {
              res.write(": keepalive\n\n");
            } catch {
              cleanupLiveClient(meta);
            }
          }
        }
        return;
      }
    }
    idlePulseTicks = 0;
    keepaliveTicks = 0;
    broadcastLiveEvent({
      type: "pulse",
      active,
      uiVersion: staticAssets.getVersion(),
      time: new Date().toISOString(),
    });
  }, 1500);
  pulseTimer.unref?.();

  const STATIC_ROUTE_FILES = new Map(
    UI_STATIC_ASSET_DEFS.filter((def) => def.kind !== "html").map((def) => [def.routePath, def.relFile])
  );

  function sendSsrHtml(req, res, html, extraHeaders = null) {
    const buf = Buffer.from(html, "utf8");
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...(extraHeaders || {}),
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(buf.length),
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "CDN-Cache-Control": "no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    res.end(buf);
    return true;
  }

  function renderUnauthPage(req, url) {
    const explicitLang = url?.searchParams?.get("lang") || "";
    const { lang, hasExplicit } = detectAuthPageLanguage(
      req,
      explicitLang,
      config.state.uiLanguage || "auto"
    );
    let hostDisplay = "";
    try {
      hostDisplay = new URL(auth.publicOrigin(req)).host;
    } catch {}
    return renderAuthPageHtml({
      mode: "ui",
      lang,
      langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
      hasExplicitLang: hasExplicit,
      usePin: false,
      hasError: false,
      serverName: config.state.serverName || "LocalMCP",
      hostDisplay: config.state.serverName || hostDisplay || "LocalMCP",
      deviceId: config.state.deviceId || "",
    });
  }

  async function handle(req, res, url) {
    if (res && !res.req) {
      try { res.req = req; } catch {}
    }
    syncSecretRotationState();
    const pathname = url.pathname;

    // 1. Root portal (GET /), Remote Chat shell (/remote/chat), and static assets (/assets/*)
    if (req.method === "GET" || req.method === "HEAD") {
      if (pathname === "/") {
        const accept = String(req.headers.accept || "");
        if (!/(?:text\/html|application\/xhtml\+xml)/i.test(accept)) {
          return false;
        }
        if (!isUiAuthenticated(req, url)) {
          return sendSsrHtml(req, res, renderUnauthPage(req, url));
        }
        const explicitLang = url?.searchParams?.get("lang") || "";
        const { lang, hasExplicit } = detectAuthPageLanguage(
          req,
          explicitLang,
          config.state.uiLanguage || "auto"
        );
        recordUiActivityForMcp({ config, consumeJustUpdated: true });
        const upgradeCookieHeaders = buildTopLevelCookieUpgradeHeaders(req, url);
        return sendSsrHtml(
          req,
          res,
          renderPortalPageHtml({
            lang,
            langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
            hasExplicitLang: hasExplicit,
            serverName: config.state.serverName || "LocalMCP",
            deviceId: config.state.deviceId || "",
            platform: config.state.platform || process.platform,
            version: config.state.version || "",
            connectionMode: config.state.connectionMode || "tunnel",
            assetVersion: staticAssets.getVersion(),
          }),
          upgradeCookieHeaders
        );
      }
      if (pathname === "/assets/version.json") {
        staticAssets.serveVersionManifest(req, res, { securityHeaders: SECURITY_HEADERS });
        return true;
      }
      const mappedRelFile = STATIC_ROUTE_FILES.get(pathname) || staticAssets.resolveRoute?.(pathname);
      if (mappedRelFile) {
        staticAssets.serveAsset(req, res, url, mappedRelFile, { securityHeaders: SECURITY_HEADERS });
        return true;
      }
      const isRemoteChatHtmlRoute =
        pathname === "/remote/chat" ||
        pathname === "/remote/chat/" ||
        (pathname.startsWith("/remote/chat/") && !/\.(?:js|css|map|svg|png|ico|json|woff2)$/i.test(pathname));
      if (isRemoteChatHtmlRoute) {
        if (!isUiAuthenticated(req, url)) {
          return sendSsrHtml(req, res, renderUnauthPage(req, url));
        }
        recordUiActivityForMcp({ config, consumeJustUpdated: true });
        const upgradeCookieHeaders = buildTopLevelCookieUpgradeHeaders(req, url);
        staticAssets.serveAsset(req, res, url, "index.html", {
          securityHeaders: SECURITY_HEADERS,
          extraHeaders: upgradeCookieHeaders,
        });
        return true;
      }
    }

    if (!pathname.startsWith("/api/ui/")) return false;

    if (!checkSameOriginMutation(req)) {
      sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
      return true;
    }

    // 2. Auth endpoints
    if (req.method === "POST" && pathname === "/api/ui/login") {
      const copy = requestCopy(req);
      const ip = clientIp(req);
      const now = Date.now();
      const bucket = loginFailures.get(ip);
      if (bucket && bucket.resetAt > now && bucket.count >= LOGIN_MAX_FAILURES) {
        sendJson(
          res,
          429,
          { ok: false, error: copy.auth.rateLimited, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) },
          SECURITY_HEADERS
        );
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request payload" }, SECURITY_HEADERS);
        return true;
      }

      const analyzedInput = analyzeAuthInput(body.key || body.url || "");
      const providedKey = analyzedInput.key;
      const valid =
        (config.state.connectionMode === "local" && auth.isDirectLoopback(req)) ||
        (Boolean(providedKey) && Boolean(config.state.secretKey) && safeEqualStr(providedKey, config.state.secretKey));

      if (!valid) {
        if (analyzedInput.kind === "session_link_without_key") {
          const { lang } = detectAuthPageLanguage(req, "", config.state.uiLanguage || "auto");
          sendJson(
            res,
            401,
            {
              ok: false,
              code: "SESSION_LINK_WITHOUT_KEY",
              redirectPath: analyzedInput.targetPath,
              error: getAuthSessionLinkHint(lang),
            },
            SECURITY_HEADERS
          );
          return true;
        }
        const nextCount = bucket && bucket.resetAt > now ? bucket.count + 1 : 1;
        loginFailures.set(ip, { count: nextCount, resetAt: now + LOGIN_WINDOW_MS });
        sendJson(res, 401, { ok: false, error: copy.auth.invalidKey }, SECURITY_HEADERS);
        return true;
      }

      loginFailures.delete(ip);
      const token = signSessionToken(now + COOKIE_TTL_SECONDS * 1000);
      const cookie = buildSessionCookie(req, token);
      sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Set-Cookie": cookie });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/logout") {
      const cookie = buildClearSessionCookie(req);
      sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Set-Cookie": cookie });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/session-check") {
      sendJson(
        res,
        200,
        {
          ok: true,
          authenticated: isUiAuthenticated(req, url),
          connectionMode: config.state.connectionMode,
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
          language: config.state.uiLanguage || "auto",
        },
        SECURITY_HEADERS
      );
      return true;
    }

    // All endpoints below require authenticated UI session
    if (!isUiAuthenticated(req, url)) {
      sendJson(res, 401, { ok: false, error: requestCopy(req).auth.sessionExpired }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/ping") {
      sendJson(
        res,
        200,
        { ok: true, t: Date.now() },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" },
        req
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/bootstrap") {
      const listQuery = buildSessionListQuery(url.searchParams);
      const listing = sessionCtl.listSessions({ ...listQuery, detailId: "" });
      const updateStatus = getUnifiedUpdateStatus({ config, agentHub });
      const explicitDetailId = String(url.searchParams.get("detailId") || "").trim();
      const autoDetail = url.searchParams.get("autoDetail") === "1";
      const detailLimit = Math.max(1, Math.min(200, Number(url.searchParams.get("detailLimit") || 30) || 30));
      let initialDetail = null;
      const targetDetailId = explicitDetailId || (autoDetail ? listing.sessions?.[0]?.id || "" : "");
      if (targetDetailId) {
        try {
          const dRes = sessionCtl.getSessionDetail(targetDetailId, { limit: detailLimit });
          if (dRes?.session) initialDetail = dRes.session;
        } catch {}
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          serverName: config.state.serverName,
          deviceId: config.state.deviceId || "",
          version: config.state.version,
          connectionMode: config.state.connectionMode,
          language: config.state.uiLanguage || "auto",
          isLoopback: auth.isDirectLoopback(req),
          allowedRoots: config.state.allowedRoots,
          capabilities: config.getCapabilities(),
          updateStatus,
          engines: listing.engines,
          modelsByEngine: sessionCtl.getModelsCatalogSync(),
          quota: sessionCtl.getQuotaCached?.() || null,
          projects: listing.projects || [],
          sessions: listing.sessions,
          ...(initialDetail ? { initialDetail } : {}),
          stats: listing.stats || null,
          totalMatching: listing.totalMatching ?? listing.sessions.length,
          offset: listing.offset ?? 0,
          hasMore: Boolean(listing.hasMore),
          nextOffset: listing.nextOffset ?? listing.sessions.length,
        },
        SECURITY_HEADERS
      );
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/update-status") {
      const updateStatus = getUnifiedUpdateStatus({ config, agentHub });
      sendJson(res, 200, { ok: true, ...updateStatus }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/models") {
      try {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const modelsByEngine = await sessionCtl.getModelsCatalog({ refresh });
        sendJson(res, 200, { ok: true, modelsByEngine }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "Failed to load models" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/quota") {
      try {
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const quota = await sessionCtl.getQuotaOverview({ refresh });
        sendJson(res, 200, { ok: true, ...quota }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message || "Failed to load quota" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/sessions") {
      const detailId = String(url.searchParams.get("detail") || "").trim();
      if (detailId) {
        const stepId = String(url.searchParams.get("step") || "").trim();
        if (stepId) {
          const stepDetail = sessionCtl.getSessionStepDetail(detailId, stepId);
          if (!stepDetail) {
            sendJson(res, 404, { ok: false, error: "Step detail not found" }, SECURITY_HEADERS);
            return true;
          }
          sendJson(res, 200, { ok: true, ...stepDetail }, SECURITY_HEADERS);
          return true;
        }
        const before = Number(url.searchParams.get("before") || 0) || 0;
        const rawLimit = Number(url.searchParams.get("limit") || 0);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_DETAIL_PAGE_LIMIT;
        const version = String(url.searchParams.get("version") || "");
        const includeStepDetails = url.searchParams.get("includeStepDetails") === "1";
        const detail = sessionCtl.getSessionDetail(detailId, { before, limit, version, includeStepDetails });
        sendJson(res, 200, { ok: true, ...detail }, SECURITY_HEADERS);
        return true;
      }
      const listing = sessionCtl.listSessions(buildSessionListQuery(url.searchParams));
      sendJson(res, 200, { ok: true, ...listing }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/projects") {
      const engineFilters = parseSessionFilterValues(url.searchParams.getAll("engine"), { splitComma: true });
      const listing = sessionCtl.listSessions({
        engineFilter: engineFilters[0] || "all",
        engineFilters,
      });
      const projects = listing.projects || [];
      sendJson(res, 200, { ok: true, count: projects.length, projects }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/projects/create") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.createProject({
          project: body.project || body.name || "",
          name: body.name || "",
          path: body.path || "",
          parent_dir: body.parent_dir || body.parentDir || "",
          git_init: body.git_init !== undefined ? Boolean(body.git_init) : body.gitInit !== false,
          engines: Array.isArray(body.engines) ? body.engines : undefined,
        });
        await audit.record({ tool: "ui_project_create", project: result.project?.name || "", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "创建失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/attachments/upload") {
      try {
        if (!config.getCapabilities().agents) {
          sendJson(res, 403, { ok: false, error: "Agent dispatch is disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const ctype = String(req.headers["content-type"] || "").toLowerCase();
        let sessionId = String(url.searchParams.get("sessionId") || req.headers["x-session-id"] || "").trim();
        let clientCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!clientCwd && req.headers["x-workspace-cwd"]) {
          try {
            clientCwd = decodeURIComponent(String(req.headers["x-workspace-cwd"])).trim();
          } catch {
            clientCwd = String(req.headers["x-workspace-cwd"]).trim();
          }
        }
        let fileName = String(url.searchParams.get("name") || "").trim();
        if (!fileName && req.headers["x-attachment-name"]) {
          try {
            fileName = decodeURIComponent(String(req.headers["x-attachment-name"]));
          } catch {
            fileName = String(req.headers["x-attachment-name"]);
          }
        }
        let mimeType = String(url.searchParams.get("mime") || ctype || "application/octet-stream").split(";")[0].trim();
        let saved;
        if (ctype.includes("application/json")) {
          const body = await readJsonBody(req, Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 8192);
          sessionId = String(body.sessionId || sessionId || "").trim();
          clientCwd = String(body.cwd || clientCwd || "").trim();
          fileName = String(body.name || fileName || "").trim();
          mimeType = String(body.mimeType || mimeType || "application/octet-stream").trim();
          const b64 = String(body.dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
          if (!b64) {
            sendJson(res, 400, { ok: false, error: "Missing attachment content" }, SECURITY_HEADERS);
            return true;
          }
          const workspaceDir = await resolveUploadWorkspaceDir({ sessionId, clientCwd });
          saved = await attachmentStore.saveAttachment({
            sessionId,
            workspaceDir,
            name: fileName,
            mimeType,
            buffer: Buffer.from(b64, "base64"),
          });
        } else {
          const workspaceDir = await resolveUploadWorkspaceDir({ sessionId, clientCwd });
          const contentLength = Number(req.headers["content-length"] || 0);
          saved = await attachmentStore.saveAttachmentStream({
            sessionId,
            workspaceDir,
            name: fileName,
            mimeType,
            stream: req,
            contentLength,
          });
        }
        await audit.record({
          tool: "ui_attachment_upload",
          name: saved.name,
          size: saved.size,
          workspaceDir: saved.workspaceDir || undefined,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(res, 200, { ok: true, attachment: saved }, SECURITY_HEADERS);
      } catch (err) {
        const status = err?.statusCode === 413 || err instanceof RangeError ? 413 : err?.statusCode === 403 ? 403 : 400;
        if (status === 413) {
          try { req.resume(); } catch {}
        }
        sendJson(res, status, { ok: false, error: err?.message || "Attachment upload failed" }, SECURITY_HEADERS);
      }
      return true;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/api/ui/attachments/file") {
      try {
        const id = String(url.searchParams.get("id") || "").trim();
        const rec = await attachmentStore.getAttachment(id);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: "Attachment not found" }, SECURITY_HEADERS);
          return true;
        }
        const st = await stat(rec.path);
        const inlineSafe = isSafeInlinePreviewMime(rec.mimeType);
        const headers = {
          ...SECURITY_HEADERS,
          "Cache-Control": "private, max-age=3600",
          "Content-Length": String(st.size),
          "Content-Type": inlineSafe ? rec.mimeType : "application/octet-stream",
          ...(inlineSafe
            ? {}
            : { "Content-Disposition": `attachment; filename="${encodeURIComponent(rec.name)}"` }),
        };
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        createReadStream(rec.path).pipe(res);
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err?.message || "Attachment unavailable" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/create") {
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const verifiedAttachments = await attachmentStore.resolveAttachments(body.attachments);
        const prompt = buildEnhancedPrompt({
          prompt: body.prompt,
          skills: body.skills,
          capabilities: body.capabilities,
          presets: body.presets,
          goalMode: Boolean(body.goalMode),
          attachments: verifiedAttachments,
          snippets: body.snippets,
        });
        const created = await sessionCtl.createNewSession({
          engine: body.engine,
          project: body.project,
          cwd: body.cwd,
          createProject: Boolean(body.createProject ?? body.create_project),
          gitInit: body.gitInit !== false && body.git_init !== false,
          newSession: body.newSession,
          model: body.model ? String(body.model).trim() : "",
          effort: body.effort ? String(body.effort).trim() : "",
          mode: body.mode ? String(body.mode).trim() : "",
          prompt,
        });
        await audit.record({ tool: "ui_session_create", engine: body.engine || "auto", ok: true, authKind: "ui-session" });
        sendJson(res, 200, created, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "创建失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/send") {
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const verifiedAttachments = await attachmentStore.resolveAttachments(body.attachments);
        const prompt = buildEnhancedPrompt({
          prompt: body.prompt,
          skills: body.skills,
          capabilities: body.capabilities,
          presets: body.presets,
          goalMode: Boolean(body.goalMode),
          attachments: verifiedAttachments,
          snippets: body.snippets,
        });
        const result = await sessionCtl.sendToSession({
          id: String(body.id || ""),
          prompt,
          model: body.model ? String(body.model).trim() : "",
          effort: body.effort ? String(body.effort).trim() : "",
          mode: body.mode ? String(body.mode).trim() : "",
          forceQueue: Boolean(body.queue),
        });
        sendJson(res, 200, result, SECURITY_HEADERS);
        void Promise.resolve(
          audit.record({ tool: "ui_session_send", ok: true, queued: Boolean(result.queued), authKind: "ui-session" })
        ).catch(() => {});
        const targetId = String(body.id || "");
        setImmediate(() => {
          try {
            sessionStream.refreshSession?.(targetId, {
              reason: result?.queued ? "session_queued" : "session_dispatched",
            });
          } catch {}
        });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "发送失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/stop") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.stopSession({ id: String(body.id || "") });
        await audit.record({ tool: "ui_session_stop", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "停止失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/permission") {
      try {
        const body = await readJsonBody(req);
        const result = await sessionCtl.respondToPermission({
          id: String(body.id || ""),
          taskId: String(body.taskId || ""),
          requestId: String(body.requestId || ""),
          optionId: String(body.optionId || ""),
          allow: typeof body.allow === "boolean" ? body.allow : undefined,
          cancelled: Boolean(body.cancelled),
        });
        await audit.record({ tool: "ui_session_permission", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "审批失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/clear-queue") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.clearQueue(String(body.id || ""));
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "清空失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/sessions/rename") {
      try {
        const body = await readJsonBody(req);
        const result = sessionCtl.renameSession(String(body.id || ""), body.title);
        await audit.record({ tool: "ui_session_rename", ok: true, authKind: "ui-session" });
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "重命名失败" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/skills") {
      const skills = listEnabledSkills();
      sendJson(res, 200, { ok: true, count: skills.length, skills }, SECURITY_HEADERS);
      return true;
    }

    // 3. Workspace files preview, edit, download & git diff
    if (req.method === "GET" && pathname === "/api/ui/workspace/files") {
      try {
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        const rawSub = String(url.searchParams.get("sub") || "").trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
        const targetDir = rawSub
          ? await config.resolveAllowedPath(path.resolve(rootDir, rawSub), { mustExist: true, accessMode: "read" })
          : rootDir;
        if (!isPathInside(rootDir, targetDir)) {
          sendJson(res, 403, { ok: false, error: "Subpath escapes project root" }, SECURITY_HEADERS);
          return true;
        }
        const dirents = await readdir(targetDir, { withFileTypes: true });
        const entries = [];
        for (const d of dirents) {
          if (d.name === ".env" || d.name.startsWith(".env.")) continue;
          const full = path.join(targetDir, d.name);
          const rel = path.relative(rootDir, full).replace(/\\/g, "/");
          let size = 0;
          let mtimeMs = 0;
          try {
            const st = await stat(full);
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {}
          const isDir = d.isDirectory();
          entries.push({
            name: d.name,
            path: full,
            relPath: rel,
            kind: isDir ? "dir" : "file",
            size,
            mtimeMs,
          });
        }
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        });
        const totalEntries = entries.length;
        const visibleEntries = entries.slice(0, 500);
        await Promise.all(
          visibleEntries.map(async (ent) => {
            if (ent.kind !== "file") return;
            const extMedia = classifyWorkspaceMedia(ent.name);
            const needSniff =
              (AMBIGUOUS_MPEG_TS_EXTS.has(extMedia.ext) && ent.size >= 189) ||
              extMedia.category !== "other";
            if (!needSniff) return;
            try {
              const sniff = await sniffWorkspaceFile(ent.path, {
                size: ent.size,
                maxBytes: MAGIC_SNIFF_BYTES,
              });
              if (
                sniff.category === "image" ||
                sniff.category === "video" ||
                sniff.category === "audio" ||
                sniff.category === "unsupported_media"
              ) {
                ent.mediaKind = sniff.category;
              }
            } catch {
              if (extMedia.category !== "other") {
                ent.mediaKind = extMedia.category;
              }
            }
          })
        );
        const relPath = path.relative(rootDir, targetDir).replace(/\\/g, "/");
        sendJson(
          res,
          200,
          {
            ok: true,
            cwd: rootDir,
            currentDir: targetDir,
            relPath,
            entries: visibleEntries,
            totalEntries,
            truncated: totalEntries > visibleEntries.length,
            writable: Boolean(config.getCapabilities().writes),
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to list files" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/file") {
      try {
        const rawPath = String(url.searchParams.get("path") || "").trim();
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Missing path" }, SECURITY_HEADERS);
          return true;
        }
        let targetInput = rawPath;
        if (rawCwd && !path.isAbsolute(rawPath)) {
          const baseDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
          targetInput = path.resolve(baseDir, rawPath);
        }
        const realPath = await config.resolveAllowedPath(targetInput, { mustExist: true, accessMode: "read" });
        const st = await stat(realPath);
        if (!st.isFile()) {
          sendJson(res, 400, { ok: false, error: "Target is not a file" }, SECURITY_HEADERS);
          return true;
        }
        const name = path.basename(realPath);
        const ext = path.extname(realPath).toLowerCase();
        const { descriptor: mediaDesc, sniff } = await resolveWorkspaceMediaDescriptor({
          realPath,
          name,
          st,
          maxTextPreviewBytes: MAX_TEXT_PREVIEW_BYTES,
        });
        if (mediaDesc) {
          sendJson(res, 200, mediaDesc, SECURITY_HEADERS);
          return true;
        }
        const downloadUrl = `/api/ui/workspace/file-raw?path=${encodeURIComponent(realPath)}&mode=raw&download=1`;

        if (st.size > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(
            res,
            200,
            {
              ok: true,
              kind: "download",
              reason: "too_large",
              name,
              path: realPath,
              size: st.size,
              mtimeMs: st.mtimeMs,
              downloadUrl,
            },
            SECURITY_HEADERS
          );
          return true;
        }

        const rawBuf = readFileSync(realPath);
        if (rawBuf.includes(0x00)) {
          sendJson(
            res,
            200,
            {
              ok: true,
              kind: "download",
              reason: "binary",
              name,
              path: realPath,
              size: st.size,
              mtimeMs: st.mtimeMs,
              downloadUrl,
            },
            SECURITY_HEADERS
          );
          return true;
        }

        let content;
        if (sniff.encoding === "gb18030") {
          try {
            content = new TextDecoder("gb18030").decode(rawBuf);
          } catch {
            content = rawBuf.toString("utf8");
          }
        } else {
          content = rawBuf.toString("utf8");
        }
        const routeKind = sniff.isSvgText
          ? "svg"
          : ext === ".svg" || sniff.downgradedFrom || AMBIGUOUS_MPEG_TS_EXTS.has(ext)
            ? "text"
            : undefined;
        sendJson(
          res,
          200,
          {
            ok: true,
            kind: "text",
            ...(routeKind ? { routeKind } : {}),
            name,
            path: realPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
            content,
            editable: Boolean(config.getCapabilities().writes),
            downloadUrl,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        const msg = err?.message || "Failed to read file";
        if (err?.code === "ENOENT") {
          sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: msg }, SECURITY_HEADERS);
        } else if (/outside LOCAL_CONTROL_ROOTS|Private runtime path/i.test(msg)) {
          sendJson(res, 403, { ok: false, code: "OUTSIDE_ROOTS", error: msg }, SECURITY_HEADERS);
        } else {
          sendJson(res, 403, { ok: false, error: msg }, SECURITY_HEADERS);
        }
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/html-preview") {
      try {
        const rawPath = String(url.searchParams.get("path") || "").trim();
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Missing path" }, SECURITY_HEADERS);
          return true;
        }
        const realPath = await config.resolveAllowedPath(rawPath, { mustExist: true, accessMode: "read" });
        const st = await stat(realPath);
        if (!st.isFile()) {
          sendJson(res, 400, { ok: false, error: "Target is not a file" }, SECURITY_HEADERS);
          return true;
        }
        const ext = path.extname(realPath).toLowerCase();
        if (ext !== ".html" && ext !== ".htm") {
          sendJson(res, 400, { ok: false, error: "Only HTML files are supported" }, SECURITY_HEADERS);
          return true;
        }
        if (st.size > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "HTML file exceeds preview size limit" }, SECURITY_HEADERS);
          return true;
        }
        const htmlContent = readFileSync(realPath, "utf8");
        res.writeHead(200, {
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "SAMEORIGIN",
          "Cache-Control": "no-store",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline' data:; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;",
        });
        res.end(htmlContent);
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err?.message || "Failed to preview HTML" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/file") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        const body = await readJsonBody(req, MAX_TEXT_PREVIEW_BYTES + 16384);
        const rawPath = String(body.path || "").trim();
        if (!rawPath || typeof body.content !== "string") {
          sendJson(res, 400, { ok: false, error: "Missing path or content" }, SECURITY_HEADERS);
          return true;
        }
        const byteLen = Buffer.byteLength(body.content, "utf8");
        if (byteLen > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "File content exceeds 512 KB edit limit." }, SECURITY_HEADERS);
          return true;
        }
        const realPath = await config.resolveAllowedPath(rawPath, { mustExist: false, accessMode: "write" });
        await writeFile(realPath, body.content, "utf8");
        const st = await stat(realPath);
        await audit.record({ tool: "ui_file_write", path: realPath, bytes: byteLen, ok: true, authKind: "ui-session" });
        sendJson(
          res,
          200,
          { ok: true, path: realPath, size: st.size, mtimeMs: st.mtimeMs },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to save file" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/create") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, MAX_TEXT_PREVIEW_BYTES + 16384);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        const rawSub = String(body.sub || "").trim();
        const kind = body.kind === "dir" ? "dir" : body.kind === "file" ? "file" : "";
        if (!rawCwd || !kind) {
          sendJson(res, 400, { ok: false, error: "Missing cwd or valid kind (file|dir)" }, SECURITY_HEADERS);
          return true;
        }
        const nameCheck = validateWorkspaceEntryRelName(body.name, kind);
        if (!nameCheck.ok) {
          sendJson(res, 400, { ok: false, code: "INVALID_NAME", error: nameCheck.error }, SECURITY_HEADERS);
          return true;
        }
        const content = kind === "file" && typeof body.content === "string" ? body.content : "";
        if (kind === "file" && Buffer.byteLength(content, "utf8") > MAX_TEXT_PREVIEW_BYTES) {
          sendJson(res, 413, { ok: false, error: "Initial file content exceeds 512 KB limit." }, SECURITY_HEADERS);
          return true;
        }

        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const baseDir = rawSub
          ? await config.resolveAllowedPath(path.resolve(rootDir, rawSub), { mustExist: true, accessMode: "write" })
          : rootDir;
        if (!isPathInside(rootDir, baseDir)) {
          sendJson(res, 403, { ok: false, error: "Subpath escapes project root" }, SECURITY_HEADERS);
          return true;
        }
        const baseStat = await stat(baseDir);
        if (!baseStat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Parent path is not a directory" }, SECURITY_HEADERS);
          return true;
        }

        const candidate = path.resolve(baseDir, nameCheck.relPath);
        if (!isPathInside(baseDir, candidate) || !isPathInside(rootDir, candidate)) {
          sendJson(res, 403, { ok: false, error: "Target escapes workspace directory" }, SECURITY_HEADERS);
          return true;
        }
        const targetPath = await config.resolveAllowedPath(candidate, { mustExist: false, accessMode: "write" });
        if (!isPathInside(rootDir, targetPath) || normalizePathForCompare(targetPath) === normalizePathForCompare(rootDir)) {
          sendJson(res, 403, { ok: false, error: "Target escapes project root" }, SECURITY_HEADERS);
          return true;
        }

        const existingStat = await lstat(targetPath).catch(() => null);
        if (existingStat) {
          sendJson(res, 409, { ok: false, code: "ALREADY_EXISTS", error: "Target already exists" }, SECURITY_HEADERS);
          return true;
        }

        if (kind === "dir") {
          await mkdir(targetPath, { recursive: true });
        } else {
          await mkdir(path.dirname(targetPath), { recursive: true });
          await writeFile(targetPath, content, { encoding: "utf8", flag: "wx" });
        }
        const st = await stat(targetPath);
        const relPath = path.relative(rootDir, targetPath).replace(/\\/g, "/");
        await audit.record({
          tool: kind === "dir" ? "ui_dir_create" : "ui_file_create",
          path: targetPath,
          ok: true,
          authKind: "ui-session",
        });
        sendJson(
          res,
          201,
          {
            ok: true,
            entry: {
              name: path.basename(targetPath),
              path: targetPath,
              relPath,
              kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
            },
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        if (err?.code === "EEXIST") {
          sendJson(res, 409, { ok: false, code: "ALREADY_EXISTS", error: "Target already exists" }, SECURITY_HEADERS);
        } else {
          sendJson(res, 403, { ok: false, error: err?.message || "Failed to create entry" }, SECURITY_HEADERS);
        }
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/delete") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, 131072);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        const rawList = Array.isArray(body.paths)
          ? body.paths
          : typeof body.path === "string" && body.path.trim()
            ? [body.path]
            : [];
        if (!rawCwd || rawList.length === 0) {
          sendJson(res, 400, { ok: false, error: "Missing cwd or paths" }, SECURITY_HEADERS);
          return true;
        }
        if (rawList.length > MAX_WORKSPACE_DELETE_BATCH) {
          sendJson(
            res,
            400,
            { ok: false, error: `Cannot delete more than ${MAX_WORKSPACE_DELETE_BATCH} items in one request.` },
            SECURITY_HEADERS
          );
          return true;
        }

        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const validated = [];
        const seenNorm = new Set();
        for (const item of rawList) {
          const rawItem = String(item || "").trim();
          if (!rawItem) continue;
          const candidate = path.isAbsolute(rawItem) ? path.resolve(rawItem) : path.resolve(rootDir, rawItem);
          const linkStat = await lstat(candidate).catch(() => null);
          let resolvedTarget = "";
          if (linkStat?.isSymbolicLink()) {
            const realParent = await config.resolveAllowedPath(path.dirname(candidate), {
              mustExist: true,
              accessMode: "write",
            });
            resolvedTarget = path.join(realParent, path.basename(candidate));
            config.assertPublicPath(resolvedTarget);
          } else {
            resolvedTarget = await config.resolveAllowedPath(candidate, {
              mustExist: true,
              accessMode: "write",
            });
          }
          const targetNorm = await assertSafeWorkspaceDeleteTarget(resolvedTarget, rootDir, config);
          if (seenNorm.has(targetNorm)) continue;
          seenNorm.add(targetNorm);
          validated.push({
            path: resolvedTarget,
            norm: targetNorm,
            relPath: path.relative(rootDir, resolvedTarget).replace(/\\/g, "/"),
          });
        }

        // Prune descendants when an ancestor directory is also selected in the same batch.
        validated.sort((a, b) => a.norm.length - b.norm.length);
        const toDelete = [];
        for (const entry of validated) {
          if (toDelete.some((parent) => isSameOrSubPath(parent.norm, entry.norm))) continue;
          toDelete.push(entry);
        }

        const deleted = [];
        const failed = [];
        for (const entry of toDelete) {
          try {
            await rm(entry.path, { recursive: true, force: false });
            deleted.push({ path: entry.path, relPath: entry.relPath });
          } catch (delErr) {
            failed.push({
              path: entry.path,
              relPath: entry.relPath,
              error: delErr?.message || "Failed to delete",
            });
          }
        }

        await audit.record({
          tool: "ui_workspace_delete",
          cwd: rootDir,
          count: deleted.length,
          failedCount: failed.length,
          ok: failed.length === 0,
          authKind: "ui-session",
        });

        sendJson(
          res,
          200,
          {
            ok: failed.length === 0,
            deleted,
            failed,
            deletedCount: deleted.length,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        const status = err?.code === "ENOENT" ? 404 : 403;
        sendJson(res, status, { ok: false, error: err?.message || "Failed to delete target" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/workspace/env-secret") {
      try {
        if (!config.getCapabilities().writes) {
          sendJson(res, 403, { ok: false, error: "File writes are disabled in LocalMCP permissions." }, SECURITY_HEADERS);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req, 65536);
        } catch (parseErr) {
          const status = parseErr instanceof RangeError ? 413 : 400;
          sendJson(res, status, { ok: false, error: parseErr?.message || "Invalid JSON body" }, SECURITY_HEADERS);
          return true;
        }
        const rawCwd = String(body.cwd || "").trim();
        const rawKey = String(body.key || "").trim();
        const rawValue = body.value;
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        if (body.envFile !== undefined && String(body.envFile).trim() !== ".env") {
          sendJson(res, 400, { ok: false, error: "Only root .env is allowed" }, SECURITY_HEADERS);
          return true;
        }
        if (!ENV_SECRET_KEY_RE.test(rawKey)) {
          sendJson(res, 400, { ok: false, error: "Invalid environment variable name" }, SECURITY_HEADERS);
          return true;
        }
        if (typeof rawValue !== "string" || rawValue.length === 0) {
          sendJson(res, 400, { ok: false, error: "Secret value is required" }, SECURITY_HEADERS);
          return true;
        }
        if (Buffer.byteLength(rawValue, "utf8") > MAX_ENV_SECRET_VALUE_BYTES) {
          sendJson(res, 413, { ok: false, error: "Secret value exceeds 32 KB limit" }, SECURITY_HEADERS);
          return true;
        }

        const resolvedCwd = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "write" });
        const cwdStat = await stat(resolvedCwd);
        if (!cwdStat.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Workspace cwd must be a directory" }, SECURITY_HEADERS);
          return true;
        }

        const envPath = path.join(resolvedCwd, ".env");
        if (path.dirname(envPath) !== resolvedCwd || path.basename(envPath) !== ".env") {
          sendJson(res, 403, { ok: false, error: "Invalid .env target path" }, SECURITY_HEADERS);
          return true;
        }

        let existingEnv = "";
        const envStat = await lstat(envPath).catch(() => null);
        if (envStat) {
          if (envStat.isSymbolicLink()) {
            const realEnv = await realpath(envPath).catch(() => "");
            if (!realEnv || !isPathInside(resolvedCwd, realEnv)) {
              sendJson(res, 403, { ok: false, error: "Symlink .env target is outside workspace" }, SECURITY_HEADERS);
              return true;
            }
          }
          if (envStat.isDirectory()) {
            sendJson(res, 400, { ok: false, error: "Target .env is a directory" }, SECURITY_HEADERS);
            return true;
          }
          existingEnv = await readFile(envPath, "utf8");
        }

        const formatted = formatEnvSecretValue(rawValue);
        const nextEnv = upsertDotEnvText(existingEnv, rawKey, formatted);
        await writeFile(envPath, nextEnv.content, { encoding: "utf8", mode: 0o600 });
        await chmod(envPath, 0o600).catch(() => {});

        const gitignoreUpdated = await ensureGitignoreHasDotEnv(resolvedCwd);
        await audit.record({
          tool: "ui_env_secret_write",
          cwd: resolvedCwd,
          key: rawKey,
          updated: nextEnv.updated,
          gitignoreUpdated,
          ok: true,
          authKind: "ui-session",
        });

        sendJson(
          res,
          200,
          {
            ok: true,
            key: rawKey,
            envFile: ".env",
            updated: nextEnv.updated,
            gitignoreUpdated,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err?.message || "Failed to save .env secret" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/api/ui/workspace/file-raw" || pathname === "/api/ui/workspace/download")
    ) {
      return handleWorkspaceMediaRequest(req, res, url, {
        config,
        cache: imgCache,
        securityHeaders: SECURITY_HEADERS,
        sendJson,
      });
    }

    if (req.method === "GET" && pathname === "/api/ui/workspace/diff") {
      try {
        const rawCwd = String(url.searchParams.get("cwd") || "").trim();
        if (!rawCwd) {
          sendJson(res, 400, { ok: false, error: "Missing cwd" }, SECURITY_HEADERS);
          return true;
        }
        const rootDir = await config.resolveAllowedPath(rawCwd, { mustExist: true, accessMode: "read" });
        const check = await runGitReadOnly(rootDir, ["rev-parse", "--is-inside-work-tree"]);
        if (!check.ok || check.stdout.trim() !== "true") {
          sendJson(res, 200, { ok: true, isGit: false, files: [], unstaged: "", staged: "" }, SECURITY_HEADERS);
          return true;
        }
        const [statusRes, unstagedRes, stagedRes] = await Promise.all([
          runGitReadOnly(rootDir, ["status", "--porcelain=v1", "-uall"]),
          runGitReadOnly(rootDir, ["diff", "--no-color"]),
          runGitReadOnly(rootDir, ["diff", "--cached", "--no-color"]),
        ]);
        const allStatusLines = statusRes.stdout
          .split(/\r?\n/)
          .filter((l) => l.length >= 4);
        const files = allStatusLines
          .slice(0, 200)
          .map((line) => ({
            code: line.slice(0, 2).trim() || "M",
            path: line.slice(3).trim(),
          }));
        const filesTruncated = allStatusLines.length > files.length;
        sendJson(
          res,
          200,
          {
            ok: true,
            isGit: true,
            cwd: rootDir,
            files,
            totalFiles: allStatusLines.length,
            filesTruncated,
            unstaged: unstagedRes.stdout.slice(0, MAX_DIFF_CHARS),
            staged: stagedRes.stdout.slice(0, MAX_DIFF_CHARS),
            truncated: unstagedRes.stdout.length > MAX_DIFF_CHARS || stagedRes.stdout.length > MAX_DIFF_CHARS,
          },
          SECURITY_HEADERS
        );
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to read git diff" }, SECURITY_HEADERS);
      }
      return true;
    }

    // 4. Persistent keep-alive Shell endpoints
    if (req.method === "GET" && pathname === "/api/ui/shell/list") {
      sendJson(res, 200, { ok: true, shells: shellMgr.listShells() }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/open") {
      try {
        const body = await readJsonBody(req);
        const shell = await shellMgr.openShell({ cwd: body.cwd || "", title: body.title || "" });
        await audit.record({ tool: "ui_shell_open", cwd: shell.cwd, ok: true, authKind: "ui-session" });
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 403, { ok: false, error: err.message || "Failed to open shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/shell/output") {
      try {
        const id = String(url.searchParams.get("id") || "").trim();
        const since = Number(url.searchParams.get("since") || 0);
        const data = shellMgr.readOutput(id, since);
        sendJson(res, 200, { ok: true, ...data }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err.message || "Shell not found" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/input") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.sendInput(body.id, body.data, {
          echo: body.echo !== false,
          signal: body.signal ? String(body.signal) : "",
        });
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to send input" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/complete") {
      try {
        const body = await readJsonBody(req);
        const result = await shellMgr.completeInput(body.id, body.line, body.cursor);
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to complete shell input" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/interrupt") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.interruptShell(body.id);
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to interrupt shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/clear") {
      try {
        const body = await readJsonBody(req);
        const shell = shellMgr.clearBuffer(body.id);
        sendJson(res, 200, { ok: true, shell }, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to clear shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/shell/close") {
      try {
        const body = await readJsonBody(req);
        const result = shellMgr.closeShell(body.id);
        sendJson(res, 200, result, SECURITY_HEADERS);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message || "Failed to close shell" }, SECURITY_HEADERS);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/qr") {
      const origin = auth.publicOrigin(req);
      const isLocal = config.state.connectionMode === "local";
      const devId = String(config.state.deviceId || "").trim();
      const chatBase = devId ? `${origin}/remote/chat/${encodeURIComponent(devId)}` : `${origin}/remote/chat`;
      const uiUrl = isLocal
        ? chatBase
        : `${chatBase}#k=${encodeURIComponent(config.state.secretKey)}`;
      const svg = renderQrSvg(uiUrl, { size: 220 });
      sendJson(res, 200, { ok: true, url: uiUrl, isLocal, svg }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/stream") {
      const subscribedSessionId = String(url.searchParams.get("sessionId") || "").trim();
      const subscribedTerminalId = String(url.searchParams.get("terminalId") || "").trim();
      const subscribedWorkspaceCwd = String(url.searchParams.get("workspaceCwd") || "").trim();
      const sinceVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceVersion") || "").trim();
      const clientId = normalizeLiveClientId(url.searchParams.get("clientId"));

      const prevDup = sseClientsById.get(clientId);
      if (prevDup) {
        cleanupLiveClient(prevDup);
        try {
          prevDup.transport.end();
        } catch {}
      }

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Pragma: "no-cache",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      res.flushHeaders?.();
      res.write(
        `data: ${JSON.stringify({
          type: "connected",
          transport: "sse",
          clientId,
          sessionId: subscribedSessionId || undefined,
          ...(subscribedTerminalId ? { terminalId: subscribedTerminalId } : {}),
          ...(subscribedWorkspaceCwd ? { workspaceCwd: subscribedWorkspaceCwd } : {}),
          uiVersion: staticAssets.getVersion(),
          time: new Date().toISOString(),
        })}\n\n`
      );
      const meta = createLiveClientMeta({
        kind: "sse",
        transport: res,
        clientId,
        sessionId: subscribedSessionId,
        terminalId: subscribedTerminalId,
        workspaceCwd: subscribedWorkspaceCwd,
      });
      sseClients.set(res, meta);
      sseClientsById.set(clientId, meta);
      if (subscribedSessionId) {
        sessionStream.subscribe(meta, subscribedSessionId, { sinceVersion });
      }
      const onClose = () => cleanupLiveClient(meta);
      req.on("close", onClose);
      res.on("close", onClose);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/webrtc/signal") {
      if (!checkSameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, error: "Invalid origin" }, SECURITY_HEADERS);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, 128 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid signaling payload" }, SECURITY_HEADERS);
        return true;
      }
      const action = String(body.action || "offer").trim().toLowerCase();
      const rawClientId = String(body.clientId || "").trim();
      const linkedMeta = rawClientId ? wsClientsById.get(rawClientId) || sseClientsById.get(rawClientId) || null : null;

      if (action === "offer") {
        const sdp = String(body.sdp || "");
        if (!sdp.trim()) {
          sendJson(res, 400, { ok: false, error: "Missing SDP offer" }, SECURITY_HEADERS);
          return true;
        }
        let peer;
        try {
          peer = createBoundWebRtcPeer({
            meta: linkedMeta,
            clientId: linkedMeta?.id || rawClientId,
            secretKey: String(config.state.secretKey || ""),
          });
          const ans = await peer.acceptOffer(sdp);
          sendJson(
            res,
            200,
            {
              ok: true,
              peerId: ans.peerId,
              clientId: peer.clientId,
              sdp: ans.sdp,
              candidates: ans.candidates,
              iceServers: browserIceServers,
            },
            { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
          );
        } catch (err) {
          if (peer) {
            try {
              peer.close("offer_failed");
            } catch {}
          }
          const code = Number(err?.statusCode) === 429 ? 429 : 400;
          sendJson(res, code, { ok: false, error: err?.message || "Failed to negotiate WebRTC offer" }, SECURITY_HEADERS);
        }
        return true;
      }

      if (action === "candidate") {
        const peerId = String(body.peerId || "").trim();
        const candidate = String(body.candidate || "").trim();
        const peer = webrtcMgr.getPeer(peerId);
        if (!peer || (rawClientId && peer.clientId !== rawClientId)) {
          sendJson(res, 404, { ok: false, error: "WebRTC peer not found" }, SECURITY_HEADERS);
          return true;
        }
        if (candidate) {
          peer.addRemoteCandidate(candidate);
        }
        sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return true;
      }

      if (action === "close") {
        const peerId = String(body.peerId || "").trim();
        const peer = webrtcMgr.getPeer(peerId);
        if (peer && (!rawClientId || peer.clientId === rawClientId)) {
          if (linkedMeta && linkedMeta.p2pPeer === peer) {
            detachP2pFromMeta(linkedMeta, { closePeer: true, reason: "client_signal_close", notifyWs: false });
          } else {
            peer.close("client_signal_close");
          }
        }
        sendJson(res, 200, { ok: true }, { ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return true;
      }

      sendJson(res, 400, { ok: false, error: "Unsupported signaling action" }, SECURITY_HEADERS);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/stream/subscribe") {
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid request payload" }, SECURITY_HEADERS);
        return true;
      }
      const clientId = String(body.clientId || "").trim();
      const meta = clientId ? sseClientsById.get(clientId) : null;
      if (!meta) {
        sendJson(res, 404, { ok: false, error: "Stream client not found" }, SECURITY_HEADERS);
        return true;
      }
      const nextSub = applyClientSubscription(meta, body);
      sendJson(
        res,
        200,
        { ok: true, clientId: meta.id, ...nextSub },
        { ...SECURITY_HEADERS, "Cache-Control": "no-store" }
      );
      return true;
    }

    sendJson(res, 404, { ok: false, error: "Not Found" }, SECURITY_HEADERS);
    return true;
  }

  function handleUpgrade(req, socket, head, parsedUrl = null) {
    let url = parsedUrl;
    if (!url) {
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        try {
          socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return true;
      }
    }
    if (url.pathname !== "/api/ui/ws") return false;

    syncSecretRotationState();
    if (!checkSameOriginRequest(req)) {
      try {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
      } catch {}
      return true;
    }
    if (!isUiAuthenticated(req, url)) {
      try {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n{"ok":false,"error":"Unauthorized"}'
        );
        socket.destroy();
      } catch {}
      return true;
    }

    const subscribedSessionId = String(url.searchParams.get("sessionId") || "").trim();
    const subscribedTerminalId = String(url.searchParams.get("terminalId") || "").trim();
    const subscribedWorkspaceCwd = String(url.searchParams.get("workspaceCwd") || "").trim();
    const sinceVersion = String(url.searchParams.get("version") || url.searchParams.get("sinceVersion") || "").trim();
    const clientId = normalizeLiveClientId(url.searchParams.get("clientId"));

    const meta = createLiveClientMeta({
      kind: "ws",
      transport: null,
      clientId,
      sessionId: subscribedSessionId,
      terminalId: subscribedTerminalId,
      workspaceCwd: subscribedWorkspaceCwd,
    });

    const ws = acceptWebSocketUpgrade(req, socket, head, {
      maxMessageBytes: 1024 * 1024,
      keepaliveMs: 25_000,
      extraHeaders: { ...SECURITY_HEADERS },
      onText(text) {
        syncSecretRotationState();
        if (ws.closed) return;
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "webrtc_offer") {
          const sdp = String(msg.sdp || "");
          const attemptId = String(msg.attemptId || "");
          if (!sdp.trim()) return;
          let peer = null;
          try {
            peer = createBoundWebRtcPeer({
              meta,
              clientId: meta.id,
              secretKey: meta.secretKey,
            });
          } catch (err) {
            ws.sendJson({
              type: "webrtc_error",
              attemptId,
              error: err?.message || "WebRTC limit reached",
            });
            return;
          }
          void peer
            .acceptOffer(sdp)
            .then((ans) => {
              if (ws.closed) {
                peer.close("ws_closed_during_offer");
                return;
              }
              ws.sendJson({
                type: "webrtc_answer",
                peerId: ans.peerId,
                attemptId,
                sdp: ans.sdp,
                iceServers: browserIceServers,
              });
            })
            .catch((err) => {
              peer.close("offer_failed");
              if (!ws.closed) {
                ws.sendJson({
                  type: "webrtc_error",
                  attemptId,
                  error: err?.message || "Invalid SDP offer",
                });
              }
            });
          return;
        }
        if (msg.type === "webrtc_ice") {
          const peerId = String(msg.peerId || "").trim();
          const peer = peerId ? webrtcMgr.getPeer(peerId) : null;
          if (peer && peer.clientId === meta.id && msg.candidate) {
            peer.addRemoteCandidate(String(msg.candidate));
          }
          return;
        }
        if (msg.type === "webrtc_close") {
          const peerId = String(msg.peerId || "").trim();
          const peer = peerId ? webrtcMgr.getPeer(peerId) : meta.p2pPeer;
          if (peer && peer.clientId === meta.id) {
            if (meta.p2pPeer === peer) {
              detachP2pFromMeta(meta, { closePeer: true, reason: "client_ws_close", notifyWs: false });
            } else {
              peer.close("client_ws_close");
            }
          }
          return;
        }
        handleLiveProtocolMessage(meta, msg, { via: "ws" });
      },
      onClose() {
        cleanupLiveClient(meta);
      },
    });
    if (!ws) return true;

    meta.transport = ws;
    wsClients.set(ws, meta);
    wsClientsById.set(clientId, meta);
    ws.sendJson({
      type: "connected",
      transport: "ws",
      clientId,
      webrtc: {
        enabled: true,
        iceServers: browserIceServers,
      },
      ...(subscribedSessionId ? { sessionId: subscribedSessionId } : {}),
      ...(subscribedTerminalId ? { terminalId: subscribedTerminalId } : {}),
      ...(subscribedWorkspaceCwd ? { workspaceCwd: subscribedWorkspaceCwd } : {}),
      uiVersion: staticAssets.getVersion(),
      time: new Date().toISOString(),
    });
    if (subscribedSessionId) {
      sessionStream.subscribe(meta, subscribedSessionId, { sinceVersion });
    }
    return true;
  }

  function close() {
    clearInterval(pulseTimer);
    sessionStream.close();
    shellMgr.closeAll();
    sessionCtl.close();
    webrtcMgr.closeAll("server_shutdown");
    for (const [ws] of Array.from(wsClients.entries())) {
      try {
        ws.close(1001, "server_shutdown");
      } catch {}
    }
    wsClients.clear();
    wsClientsById.clear();
    for (const [res] of Array.from(sseClients.entries())) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    sseClientsById.clear();
  }

  return {
    handle,
    handleUpgrade,
    close,
    sessionCtl,
    shellMgr,
    webrtcMgr,
    getAssetVersion: () => staticAssets.getVersion(),
    getLiveClientCounts: () => ({
      ws: wsClients.size,
      sse: sseClients.size,
      webrtc: webrtcMgr.getActiveCount(),
      webrtcOpen: webrtcMgr.getOpenCount(),
    }),
  };
}
