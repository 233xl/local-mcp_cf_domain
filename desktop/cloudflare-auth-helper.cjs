"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const {
  TUNNEL_SUBDOMAIN_MAX_LENGTH,
  sanitizeCfAuthPrefixInput,
} = require("./tunnel-subdomain.cjs");

const CERT_BEGIN_MARKER = "-----BEGIN ARGO TUNNEL TOKEN-----";
const CERT_END_MARKER = "-----END ARGO TUNNEL TOKEN-----";
const DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DOWNLOADED_CERT_NAME_RE = /^cert(?:\s*\(\d+\)|-\d+)?\.pem$/i;

function normalizeCfAuthZoneName(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .toLowerCase();
}

function normalizeCfAuthHostname(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return { ok: true, hostname: "", error: "" };
  }
  const cleaned = trimmed
    .replace(/^https?:\/\//i, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^\.+|\.+$/g, "")
    .toLowerCase();
  if (!cleaned) {
    return { ok: true, hostname: "", error: "" };
  }
  if (cleaned.length > 253 || !DNS_HOSTNAME_RE.test(cleaned)) {
    return {
      ok: false,
      hostname: cleaned,
      error: "域名格式无效，请填写完整域名（例如 dream.example.com）",
    };
  }
  return { ok: true, hostname: cleaned, error: "" };
}

function deriveCfAuthPrefix(settings = {}, fallbackPrefix = "") {
  const host = String(settings?.cfAuthHostname || "").trim().toLowerCase();
  const zone = normalizeCfAuthZoneName(settings?.cfAuthZoneName);
  if (host && zone) {
    if (host === zone) return "";
    if (host.endsWith(`.${zone}`)) {
      return host.slice(0, -(zone.length + 1));
    }
  }
  if (settings?.cfAuthPrefix !== undefined && settings?.cfAuthPrefix !== null) {
    return String(settings.cfAuthPrefix);
  }
  return String(settings?.defaultCfAuthPrefix || fallbackPrefix || "");
}

function resolveZoneBoundHostname({
  zoneName = "",
  currentHostname = "",
  savedPrefix,
  hasSavedPrefix = false,
  defaultPrefix = "",
} = {}) {
  const cleanZone = normalizeCfAuthZoneName(zoneName);
  const cleanHost = String(currentHostname || "").trim().toLowerCase();
  const cleanPrefix = hasSavedPrefix
    ? sanitizeCfAuthPrefixInput(savedPrefix, { maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH })
    : sanitizeCfAuthPrefixInput(defaultPrefix, { maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH });

  if (!cleanZone) {
    return { hostname: cleanHost, prefix: cleanPrefix };
  }

  // Case 1: User already has a concrete subdomain under this zone (e.g., dream.example.com)
  if (cleanHost && cleanHost.endsWith(`.${cleanZone}`)) {
    const derived = cleanHost.slice(0, -(cleanZone.length + 1));
    if (derived) {
      return { hostname: cleanHost, prefix: derived };
    }
  }

  // Case 2: User previously typed the root domain (e.g., example.com) into manual host
  // while also having a non-empty subdomain prefix (e.g., dream). Combine them instead of
  // discarding the prefix; if prefix was explicitly cleared (""), keep the root domain.
  if (cleanHost === cleanZone) {
    if (hasSavedPrefix && cleanPrefix) {
      return { hostname: `${cleanPrefix}.${cleanZone}`, prefix: cleanPrefix };
    }
    return { hostname: cleanZone, prefix: "" };
  }

  // Case 3: Hostname was empty or belonged to a different zone -> construct from prefix + new zone
  return {
    hostname: cleanPrefix ? `${cleanPrefix}.${cleanZone}` : cleanZone,
    prefix: cleanPrefix,
  };
}

function reconcileCfAuthSettingsPatch(currentSettings = {}, patch = {}) {
  const out = { ...patch };
  const hasHost = Object.prototype.hasOwnProperty.call(out, "cfAuthHostname") && out.cfAuthHostname !== undefined;
  const hasPrefix = Object.prototype.hasOwnProperty.call(out, "cfAuthPrefix") && out.cfAuthPrefix !== undefined;
  const hasZone = Object.prototype.hasOwnProperty.call(out, "cfAuthZoneName") && out.cfAuthZoneName !== undefined;

  if (hasZone) {
    out.cfAuthZoneName = normalizeCfAuthZoneName(out.cfAuthZoneName);
  }
  const effectiveZone = hasZone
    ? out.cfAuthZoneName
    : normalizeCfAuthZoneName(currentSettings.cfAuthZoneName);

  if (hasHost) {
    const norm = normalizeCfAuthHostname(out.cfAuthHostname);
    if (!norm.ok) {
      throw new Error(norm.error);
    }
    out.cfAuthHostname = norm.hostname;
    if (effectiveZone && !hasPrefix && norm.hostname) {
      if (norm.hostname === effectiveZone) {
        out.cfAuthPrefix = "";
      } else if (norm.hostname.endsWith(`.${effectiveZone}`)) {
        out.cfAuthPrefix = norm.hostname.slice(0, -(effectiveZone.length + 1));
      }
    }
  }

  if (hasPrefix) {
    const rawPrefix = String(out.cfAuthPrefix ?? "").trim();
    const cleanedPrefix = sanitizeCfAuthPrefixInput(rawPrefix, {
      maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
    });
    if (rawPrefix && !cleanedPrefix) {
      throw new Error("子域名前缀仅支持小写字母、数字和连字符（最多 32 位）");
    }
    out.cfAuthPrefix = cleanedPrefix;

    if (!hasHost) {
      if (effectiveZone) {
        out.cfAuthHostname = cleanedPrefix ? `${cleanedPrefix}.${effectiveZone}` : effectiveZone;
      } else {
        // When zone is not resolved yet, if the existing hostname was clearly composed from
        // the previous prefix + a multi-label domain (e.g. oldprefix.example.com), keep it in sync.
        const prevHost = String(currentSettings.cfAuthHostname || "").trim().toLowerCase();
        const prevPrefix = sanitizeCfAuthPrefixInput(currentSettings.cfAuthPrefix, {
          maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH,
        });
        if (prevHost && prevPrefix && prevHost.startsWith(`${prevPrefix}.`)) {
          const restDomain = prevHost.slice(prevPrefix.length + 1);
          if (restDomain.includes(".")) {
            out.cfAuthHostname = cleanedPrefix ? `${cleanedPrefix}.${restDomain}` : restDomain;
          }
        }
      }
    }
  }

  return out;
}

function resolveEffectiveCfHostname(settings = {}, { defaultPrefix = "" } = {}) {
  const host = String(settings?.cfAuthHostname || "").trim().toLowerCase();
  if (host) return host;
  const zone = normalizeCfAuthZoneName(settings?.cfAuthZoneName);
  if (!zone) return "";
  const hasSavedPrefix = settings?.cfAuthPrefix !== undefined && settings?.cfAuthPrefix !== null;
  const prefix = hasSavedPrefix
    ? sanitizeCfAuthPrefixInput(settings.cfAuthPrefix, { maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH })
    : sanitizeCfAuthPrefixInput(defaultPrefix, { maxLength: TUNNEL_SUBDOMAIN_MAX_LENGTH });
  return prefix ? `${prefix}.${zone}` : zone;
}

function hasCompleteCloudflareCertMarkers(rawContent) {
  const text = String(rawContent || "");
  return text.includes(CERT_BEGIN_MARKER) && text.includes(CERT_END_MARKER);
}

function parseCloudflareCertContent(rawContent) {
  const text = String(rawContent || "");
  const m = text.match(/-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/);
  if (!m) return null;
  try {
    const decoded = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ""), "base64").toString("utf8"));
    return {
      zoneID: String(decoded?.zoneID || "").trim(),
      accountID: String(decoded?.accountID || "").trim(),
      apiToken: String(decoded?.apiToken || "").trim(),
    };
  } catch {
    return null;
  }
}

function hasUsableCloudflareCertFile(certPath) {
  if (!certPath || !fs.existsSync(certPath)) return false;
  try {
    const content = fs.readFileSync(certPath, "utf8");
    return hasCompleteCloudflareCertMarkers(content);
  } catch {
    return false;
  }
}

function readCloudflareCertMetaFromFile(certPath) {
  if (!certPath || !fs.existsSync(certPath)) return null;
  try {
    return parseCloudflareCertContent(fs.readFileSync(certPath, "utf8"));
  } catch {
    return null;
  }
}

function backupCloudflareCert(certPath) {
  if (!certPath || !fs.existsSync(certPath)) return "";
  const backupPath = `${certPath}.localmcp-bak`;
  try {
    fs.rmSync(backupPath, { force: true });
    fs.renameSync(certPath, backupPath);
    return backupPath;
  } catch {
    try {
      fs.copyFileSync(certPath, backupPath);
      fs.unlinkSync(certPath);
      return backupPath;
    } catch {
      return "";
    }
  }
}

function restoreCloudflareCert(certPath, backupPath) {
  if (!certPath || !backupPath || !fs.existsSync(backupPath)) return false;
  try {
    if (fs.existsSync(certPath)) {
      fs.rmSync(backupPath, { force: true });
      return true;
    }
    fs.renameSync(backupPath, certPath);
    return true;
  } catch {
    try {
      fs.copyFileSync(backupPath, certPath);
      fs.rmSync(backupPath, { force: true });
      return true;
    } catch {
      return false;
    }
  }
}

function cleanupCloudflareCertBackup(backupPath) {
  if (!backupPath) return;
  try {
    fs.rmSync(backupPath, { force: true });
  } catch {}
}

function adoptDownloadedCloudflareCert({
  startedAt = 0,
  homeDir = os.homedir(),
  downloadsDir,
  targetCertPath,
} = {}) {
  const certPath = targetCertPath || path.join(homeDir, ".cloudflared", "cert.pem");
  if (fs.existsSync(certPath)) {
    return { adopted: false, exists: true, certPath };
  }
  const dlDir = downloadsDir || path.join(homeDir, "Downloads");
  if (!dlDir || !fs.existsSync(dlDir)) {
    return { adopted: false, exists: false, certPath, reason: "missing" };
  }

  let candidatePaths = [];
  try {
    const entries = fs.readdirSync(dlDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!DOWNLOADED_CERT_NAME_RE.test(entry.name)) continue;
      const fullPath = path.join(dlDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile()) {
          candidatePaths.push({ fullPath, mtimeMs: st.mtimeMs, isPrimary: entry.name.toLowerCase() === "cert.pem" });
        }
      } catch {}
    }
  } catch (err) {
    return { adopted: false, exists: false, certPath, reason: err?.message || "error" };
  }

  if (candidatePaths.length === 0) {
    const primaryPath = path.join(dlDir, "cert.pem");
    if (fs.existsSync(primaryPath)) {
      return { adopted: false, exists: false, certPath, reason: "not_file" };
    }
    return { adopted: false, exists: false, certPath, reason: "missing" };
  }

  // Prefer newest downloaded cert file first (handles browser cert (1).pem duplicates)
  candidatePaths.sort((a, b) => b.mtimeMs - a.mtimeMs || (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0));

  let fallbackReason = "missing";
  for (const cand of candidatePaths) {
    try {
      if (startedAt && cand.mtimeMs < startedAt - 2000) {
        if (fallbackReason === "missing") fallbackReason = "stale";
        continue;
      }
      const content = fs.readFileSync(cand.fullPath, "utf8");
      if (!hasCompleteCloudflareCertMarkers(content)) {
        fallbackReason = "invalid_token";
        continue;
      }
      fs.mkdirSync(path.dirname(certPath), { recursive: true });
      try {
        fs.renameSync(cand.fullPath, certPath);
      } catch {
        fs.copyFileSync(cand.fullPath, certPath);
        try {
          fs.unlinkSync(cand.fullPath);
        } catch {}
      }
      return { adopted: true, exists: true, certPath, sourcePath: cand.fullPath };
    } catch (err) {
      fallbackReason = err?.message || "error";
    }
  }

  return { adopted: false, exists: false, certPath, reason: fallbackReason };
}

function normalizeProxyUrl(raw, defaultScheme = "http") {
  const val = String(raw || "").trim();
  if (!val) return "";
  if (/^(?:https?|socks5h?|socks4a?):\/\//i.test(val)) {
    return val;
  }
  if (/^socks:\/\//i.test(val)) {
    return val.replace(/^socks:\/\//i, "socks5://");
  }
  return `${defaultScheme}://${val}`;
}

function parseWindowsProxyServer(rawProxyServer) {
  const raw = String(rawProxyServer || "").trim();
  if (!raw) return "";
  if (!raw.includes("=")) {
    return normalizeProxyUrl(raw, "http");
  }
  const map = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) map[key] = val;
  }
  if (map.https) return normalizeProxyUrl(map.https, "http");
  if (map.http) return normalizeProxyUrl(map.http, "http");
  if (map.socks) return normalizeProxyUrl(map.socks, "socks5");
  if (map.socks5) return normalizeProxyUrl(map.socks5, "socks5");
  return "";
}

function parseMacScutilProxy(output) {
  const text = String(output || "");
  const getVal = (key) => {
    const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };
  if (getVal("HTTPSEnable") === "1" && getVal("HTTPSProxy") && getVal("HTTPSPort")) {
    return `http://${getVal("HTTPSProxy")}:${getVal("HTTPSPort")}`;
  }
  if (getVal("HTTPEnable") === "1" && getVal("HTTPProxy") && getVal("HTTPPort")) {
    return `http://${getVal("HTTPProxy")}:${getVal("HTTPPort")}`;
  }
  if (getVal("SOCKSEnable") === "1" && getVal("SOCKSProxy") && getVal("SOCKSPort")) {
    return `socks5://${getVal("SOCKSProxy")}:${getVal("SOCKSPort")}`;
  }
  return "";
}

function detectSystemProxyUrl({
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
} = {}) {
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    const val = String(env?.[key] || "").trim();
    if (val) return normalizeProxyUrl(val, "http");
  }

  try {
    if (platform === "win32") {
      const out = execFileSyncFn(
        "reg.exe",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        {
          encoding: "utf8",
          timeout: 1500,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const enableMatch = String(out || "").match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
      const enabled = enableMatch ? parseInt(enableMatch[1], enableMatch[1].startsWith("0x") ? 16 : 10) === 1 : false;
      if (!enabled) return "";
      const serverMatch = String(out || "").match(/^\s*ProxyServer\s+REG_SZ\s+(.+)$/im);
      return serverMatch ? parseWindowsProxyServer(serverMatch[1]) : "";
    }
    if (platform === "darwin") {
      const out = execFileSyncFn("/usr/sbin/scutil", ["--proxy"], {
        encoding: "utf8",
        timeout: 1500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return parseMacScutilProxy(out);
    }
  } catch {
    return "";
  }
  return "";
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function isLoopbackUrl(rawUrl) {
  const val = String(rawUrl || "").trim();
  if (!val) return false;
  try {
    const parsed = new URL(val);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isProxyEndpointReachable(proxyUrl, { timeoutMs = 450 } = {}) {
  if (!proxyUrl) return Promise.resolve(false);
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    return Promise.resolve(false);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return Promise.resolve(true);
  }
  const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: parsed.hostname, port });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    sock.setTimeout(Math.max(100, Number(timeoutMs) || 450));
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

async function resolveLiveControlPlaneProxy({
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
  timeoutMs = 450,
} = {}) {
  const candidate = detectSystemProxyUrl({ platform, env, execFileSyncFn });
  if (!candidate) return "";
  const reachable = await isProxyEndpointReachable(candidate, { timeoutMs });
  return reachable ? candidate : "";
}

function buildCloudflareControlPlaneEnv(baseEnv = process.env, { proxyUrl = "", cleanEnvFn = null } = {}) {
  const env = typeof cleanEnvFn === "function" ? cleanEnvFn(baseEnv) : { ...baseEnv };
  if (typeof cleanEnvFn !== "function") {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      delete env[key];
    }
    const existingRaw = String(env.NO_PROXY || env.no_proxy || "").trim();
    const merged = Array.from(
      new Set([
        ...existingRaw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
        "127.0.0.1",
        "localhost",
        "::1",
      ])
    ).join(",");
    env.NO_PROXY = merged;
    if (Object.prototype.hasOwnProperty.call(env, "no_proxy")) {
      env.no_proxy = merged;
    }
  }
  const cleanProxy = String(proxyUrl || "").trim();
  if (cleanProxy) {
    env.HTTPS_PROXY = cleanProxy;
    env.HTTP_PROXY = cleanProxy;
    env.https_proxy = cleanProxy;
    env.http_proxy = cleanProxy;
    if (/^socks/i.test(cleanProxy)) {
      env.ALL_PROXY = cleanProxy;
      env.all_proxy = cleanProxy;
    }
  }
  return env;
}

function normalizeHeadersObject(headersInit, baseHeaders = {}) {
  const out = { ...baseHeaders };
  if (!headersInit) return out;
  if (typeof headersInit.forEach === "function") {
    headersInit.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
  } else if (Array.isArray(headersInit)) {
    for (const entry of headersInit) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out[String(entry[0]).toLowerCase()] = String(entry[1]);
      }
    }
  } else if (typeof headersInit === "object") {
    for (const [key, value] of Object.entries(headersInit)) {
      if (value !== undefined && value !== null) {
        out[String(key).toLowerCase()] = String(value);
      }
    }
  }
  return out;
}

async function normalizeRequestBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), "utf8");
  }
  if (typeof body.arrayBuffer === "function") {
    return Buffer.from(await body.arrayBuffer());
  }
  return Buffer.from(String(body), "utf8");
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

async function fetchViaHttpProxy(input, init = {}, { proxyUrl = "", maxRedirects = 5 } = {}) {
  const cleanProxy = String(proxyUrl || "").trim();
  if (!/^https?:\/\//i.test(cleanProxy)) {
    throw new Error(`Unsupported HTTP proxy URL: ${cleanProxy}`);
  }
  const isRequestObj = typeof Request !== "undefined" && input instanceof Request;
  let currentUrl = isRequestObj ? input.url : input instanceof URL ? input.href : String(input || "");
  let method = String(init?.method || (isRequestObj ? input.method : "GET") || "GET").toUpperCase();
  const baseHeaders = isRequestObj ? normalizeHeadersObject(input.headers) : {};
  const headers = normalizeHeadersObject(init?.headers, baseHeaders);
  let bodyBuf =
    init?.body !== undefined
      ? await normalizeRequestBodyBuffer(init.body)
      : isRequestObj && input.body
      ? Buffer.from(await input.arrayBuffer())
      : null;
  const signal = init?.signal || (isRequestObj ? input.signal : null);
  const redirectMode = String(init?.redirect || "follow").toLowerCase();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const res = await new Promise((resolve, reject) => {
      const parsedTarget = new URL(currentUrl);
      const parsedProxy = new URL(cleanProxy);
      const isHttpsTarget = parsedTarget.protocol === "https:";
      const targetPort = Number(parsedTarget.port) || (isHttpsTarget ? 443 : 80);
      const proxyPort = Number(parsedProxy.port) || (parsedProxy.protocol === "https:" ? 443 : 80);
      const proxyAuth =
        parsedProxy.username || parsedProxy.password
          ? `Basic ${Buffer.from(
              `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`
            ).toString("base64")}`
          : "";

      let settled = false;
      let connectReq = null;
      let innerReq = null;
      let tlsSocket = null;
      let activeRes = null;
      let streamController = null;

      const destroyAll = () => {
        try { activeRes?.destroy(); } catch {}
        try { innerReq?.destroy(); } catch {}
        try { connectReq?.destroy(); } catch {}
        try { tlsSocket?.destroy(); } catch {}
      };

      const onAbort = () => {
        const abortErr = createAbortError(signal?.reason);
        destroyAll();
        if (!settled) {
          settled = true;
          reject(abortErr);
        } else if (streamController) {
          try {
            streamController.error(abortErr);
          } catch {}
          streamController = null;
        }
      };

      const cleanupAbort = () => {
        if (signal) {
          try {
            signal.removeEventListener("abort", onAbort);
          } catch {}
        }
      };

      if (signal) {
        if (signal.aborted) {
          reject(createAbortError(signal.reason));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        destroyAll();
        reject(err);
      };

      const reqHeaders = {
        ...headers,
        host: parsedTarget.host,
      };
      if (bodyBuf && reqHeaders["content-length"] === undefined) {
        reqHeaders["content-length"] = String(bodyBuf.length);
      }

      const handleResponse = (apiRes) => {
        activeRes = apiRes;
        const status = Number(apiRes.statusCode) || 0;
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(apiRes.headers || {})) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, String(item));
          } else {
            resHeaders.set(k, String(v));
          }
        }

        const isRedirect = [301, 302, 303, 307, 308].includes(status) && Boolean(resHeaders.get("location"));
        if (isRedirect && redirectMode === "follow" && hop < maxRedirects) {
          settled = true;
          cleanupAbort();
          try { apiRes.resume(); } catch {}
          resolve({ __redirectLocation: resHeaders.get("location"), __status: status });
          return;
        }

        const noBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
        if (noBody) {
          settled = true;
          cleanupAbort();
          try { apiRes.resume(); } catch {}
          resolve(
            new Response(null, {
              status,
              statusText: apiRes.statusMessage || "",
              headers: resHeaders,
            })
          );
          return;
        }

        const stream = new ReadableStream({
          start(controller) {
            streamController = controller;
            apiRes.on("data", (chunk) => {
              try {
                controller.enqueue(new Uint8Array(chunk));
              } catch {}
            });
            apiRes.once("end", () => {
              streamController = null;
              cleanupAbort();
              try {
                controller.close();
              } catch {}
            });
            apiRes.once("close", () => {
              streamController = null;
              cleanupAbort();
            });
            apiRes.once("error", (err) => {
              streamController = null;
              cleanupAbort();
              try {
                controller.error(err);
              } catch {}
            });
          },
          cancel() {
            streamController = null;
            cleanupAbort();
            destroyAll();
          },
        });

        settled = true;
        resolve(
          new Response(stream, {
            status,
            statusText: apiRes.statusMessage || "",
            headers: resHeaders,
          })
        );
      };

      const proxyMod = parsedProxy.protocol === "https:" ? https : http;
      if (isHttpsTarget) {
        const connectHeaders = {
          Host: `${parsedTarget.hostname}:${targetPort}`,
        };
        if (proxyAuth) {
          connectHeaders["Proxy-Authorization"] = proxyAuth;
        }
        connectReq = proxyMod.request({
          host: parsedProxy.hostname,
          port: proxyPort,
          method: "CONNECT",
          path: `${parsedTarget.hostname}:${targetPort}`,
          headers: connectHeaders,
        });
        connectReq.once("error", fail);
        connectReq.once("connect", (proxyRes, socket) => {
          if (proxyRes.statusCode !== 200) {
            socket.destroy();
            fail(new Error(`Proxy CONNECT failed (${proxyRes.statusCode})`));
            return;
          }
          tlsSocket = tls.connect({
            socket,
            servername: parsedTarget.hostname,
          });
          tlsSocket.once("error", fail);
          innerReq = https.request(
            {
              hostname: parsedTarget.hostname,
              port: targetPort,
              path: `${parsedTarget.pathname}${parsedTarget.search}`,
              method,
              headers: reqHeaders,
              createConnection: () => tlsSocket,
            },
            handleResponse
          );
          innerReq.once("error", fail);
          if (bodyBuf && bodyBuf.length > 0) {
            innerReq.write(bodyBuf);
          }
          innerReq.end();
        });
        connectReq.end();
      } else {
        if (proxyAuth) {
          reqHeaders["proxy-authorization"] = proxyAuth;
        }
        innerReq = proxyMod.request(
          {
            host: parsedProxy.hostname,
            port: proxyPort,
            method,
            path: parsedTarget.href,
            headers: reqHeaders,
          },
          handleResponse
        );
        innerReq.once("error", fail);
        if (bodyBuf && bodyBuf.length > 0) {
          innerReq.write(bodyBuf);
        }
        innerReq.end();
      }
    });

    if (res && res.__redirectLocation) {
      currentUrl = new URL(res.__redirectLocation, currentUrl).href;
      if (res.__status === 303 || ((res.__status === 301 || res.__status === 302) && method === "POST")) {
        method = "GET";
        bodyBuf = null;
        delete headers["content-length"];
        delete headers["content-type"];
      }
      continue;
    }
    return res;
  }

  throw new Error(`Too many redirects via proxy (${maxRedirects})`);
}

async function fetchJsonViaOptionalProxy(
  url,
  { headers = {}, timeoutMs = 8000, proxyUrl = "", fetchFn = globalThis.fetch } = {}
) {
  const cleanProxy = String(proxyUrl || "").trim();
  const isHttpProxy = /^https?:\/\//i.test(cleanProxy);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let directErr = null;
  try {
    const res = await fetchFn(url, {
      signal: ctrl.signal,
      headers,
    });
    let json = null;
    let text = "";
    if (typeof res.json === "function") {
      try {
        json = await res.json();
      } catch {}
    } else if (typeof res.text === "function") {
      text = await res.text();
      try {
        json = JSON.parse(text);
      } catch {}
    }
    return {
      ok: Boolean(res.ok),
      status: Number(res.status) || (res.ok ? 200 : 0),
      json,
      text,
      usedProxy: false,
    };
  } catch (err) {
    directErr = err;
  } finally {
    clearTimeout(timer);
  }
  if (isHttpProxy) {
    const proxyRes = await fetchViaHttpProxy(
      url,
      { headers, signal: AbortSignal.timeout(timeoutMs) },
      { proxyUrl: cleanProxy }
    );
    const text = await proxyRes.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return {
      ok: proxyRes.ok,
      status: proxyRes.status,
      json,
      text,
      usedProxy: true,
    };
  }
  throw directErr;
}

function redactCloudflareAuthText(raw) {
  return String(raw || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(https?:\/\/login\.cloudflareaccess\.org\/[^\s"'<>]+)/gi, "https://login.cloudflareaccess.org/[REDACTED]")
    .replace(/([?&](?:token|callback|aud)=)[^\s&"'<>]+/gi, "$1[REDACTED]");
}

function isCloudflareNetworkResetOrProxyError(text) {
  return /wsarecv|wsasend|connection reset|forcibly closed|proxyconnect|eof|i\/o timeout|tls handshake timeout|dial tcp|no such host|unexpected eof/i.test(
    String(text || "")
  );
}

function formatCloudflareAuthError(rawOutput, { usedProxy = false, proxyUrl = "" } = {}) {
  const redacted = redactCloudflareAuthText(rawOutput);
  const lines = redacted
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^Please open the following URL/i.test(l) &&
        !/^https:\/\/dash\.cloudflare\.com\//i.test(l) &&
        !/^Leave cloudflared running/i.test(l) &&
        !/^If the browser failed to open/i.test(l)
    );
  const lastMeaningful = lines[lines.length - 1] || "";

  if (/existing certificate/i.test(redacted)) {
    return "检测到已存在 Cloudflare 授权证书，请点击「重新授权域名」切换域名";
  }
  if (/proxyconnect/i.test(redacted)) {
    return `Cloudflare 授权连接代理失败（${proxyUrl || "系统代理"}），请检查代理软件状态后重试`;
  }
  if (/wsarecv|connection reset|forcibly closed|tls handshake timeout|i\/o timeout|eof/i.test(redacted)) {
    return usedProxy
      ? "连接 Cloudflare 授权服务中断（已尝试系统代理），请确认代理可访问 dash.cloudflare.com 后重试"
      : "连接 Cloudflare 授权服务被中断，当前网络可能无法直连 Cloudflare，请开启系统代理后重试";
  }
  if (lastMeaningful) {
    return lastMeaningful.slice(0, 180);
  }
  return "Cloudflare 浏览器授权未完成";
}

function classifyCloudflareDnsRouteError(rawErr, { hostname = "", zoneName = "" } = {}) {
  const msg = String(
    typeof rawErr === "string"
      ? rawErr
      : `${rawErr?.stderr || ""}\n${rawErr?.stdout || ""}\n${rawErr?.message || ""}`
  ).trim();
  const lower = msg.toLowerCase();

  // Benign: record already exists and points to this tunnel (or harmless overwrite notice)
  if (
    /already exists.*points to|cname.*already exists|record.*already points to/i.test(msg) &&
    !/failed to add route/i.test(msg)
  ) {
    return { benign: true, message: "" };
  }
  // Sometimes older cloudflared returns exit != 0 with "already exists" even when CNAME already points to the tunnel
  if (
    /an a, aaaa, or cname record with that host already exists/i.test(msg) &&
    !/not in zone|does not match|unauthorized|forbidden/i.test(msg)
  ) {
    return {
      benign: false,
      message: `域名 ${hostname || ""} 已存在冲突的 DNS 记录，请在 Cloudflare 后台清理同名记录或换一个子域名前缀`,
    };
  }
  if (
    /not in zone|does not belong|zone.*does not match|no matching zone|invalid hostname|code\s*[=:]?\s*1004\b/i.test(
      msg
    )
  ) {
    return {
      benign: false,
      message: `绑定域名 ${hostname || ""} 不属于当前已授权的 Cloudflare 域名${zoneName ? `（${zoneName}）` : ""}，请重新授权对应域名或修改主机名`,
    };
  }
  if (/unauthorized|forbidden|authentication error|invalid origin cert|code\s*[=:]?\s*10000\b|\b403\b/i.test(lower)) {
    return {
      benign: false,
      message: `Cloudflare 授权凭证无权操作 ${hostname || ""} 的 DNS 记录，请重新授权域名`,
    };
  }
  if (isCloudflareNetworkResetOrProxyError(msg)) {
    return {
      benign: false,
      message: `Cloudflare DNS 绑定网络异常（${hostname || ""}），请检查网络或系统代理后重试`,
    };
  }
  const cleanLine =
    redactCloudflareAuthText(msg)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-1)[0] || "未知错误";
  return {
    benign: false,
    message: `Cloudflare DNS 绑定失败（${hostname || ""}）: ${cleanLine.slice(0, 140)}`,
  };
}

module.exports = {
  CERT_BEGIN_MARKER,
  CERT_END_MARKER,
  normalizeCfAuthZoneName,
  normalizeCfAuthHostname,
  deriveCfAuthPrefix,
  resolveZoneBoundHostname,
  reconcileCfAuthSettingsPatch,
  resolveEffectiveCfHostname,
  hasCompleteCloudflareCertMarkers,
  parseCloudflareCertContent,
  hasUsableCloudflareCertFile,
  readCloudflareCertMetaFromFile,
  backupCloudflareCert,
  restoreCloudflareCert,
  cleanupCloudflareCertBackup,
  adoptDownloadedCloudflareCert,
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseMacScutilProxy,
  detectSystemProxyUrl,
  isLoopbackUrl,
  isProxyEndpointReachable,
  resolveLiveControlPlaneProxy,
  buildCloudflareControlPlaneEnv,
  fetchViaHttpProxy,
  fetchJsonViaOptionalProxy,
  redactCloudflareAuthText,
  isCloudflareNetworkResetOrProxyError,
  formatCloudflareAuthError,
  classifyCloudflareDnsRouteError,
};
