import { randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { computeWebSocketAccept, createServerWsConnection } from "./ws-server.js";

const MAX_TUNNELS = 8;
const DEFAULT_TTL_MINUTES = 30;
const MAX_TTL_MINUTES = 120;
const MAX_RELAY_BODY_BYTES = 10 * 1024 * 1024;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const RELAY_REQUEST_TIMEOUT_MS = 30_000;
const RELAY_POLL_TIMEOUT_MS = 25_000;
const RELAY_POLL_GRACE_MS = 10_000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parsePreviewPath(pathname) {
  if (!pathname || !pathname.startsWith("/p/")) return null;
  const rest = pathname.slice(3);
  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) {
    return rest ? { token: rest, subpath: "", needsTrailingSlash: true } : null;
  }
  const token = rest.slice(0, slashIdx);
  if (!token) return null;
  return { token, subpath: rest.slice(slashIdx) || "/", needsTrailingSlash: false };
}

function parseRelayPath(pathname) {
  if (!pathname || !pathname.startsWith("/r/")) return null;
  const rest = pathname.slice(3);
  const token = rest.replace(/\/+$/, "");
  if (!token || token.includes("/")) return null;
  return { token };
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function rewriteLocation(location, token, port) {
  if (!location || typeof location !== "string") return location;
  const prefix = `/p/${token}`;
  if (location.startsWith(prefix + "/") || location === prefix) return location;
  if (location.startsWith("/") && !location.startsWith("//")) {
    return prefix + location;
  }
  if (port) {
    try {
      const u = new URL(location);
      if ((u.hostname === "127.0.0.1" || u.hostname === "localhost") && Number(u.port || 80) === port) {
        return `${prefix}${u.pathname}${u.search}${u.hash}`;
      }
    } catch {}
  }
  return location;
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function createPortProxy({ config }) {
  const tunnels = new Map();

  function isReverseConnected(entry) {
    if (entry.relay && !entry.relay.closed) return true;
    if (entry.pollWaiters && entry.pollWaiters.length > 0) return true;
    if (entry.lastPollAtMs && Date.now() - entry.lastPollAtMs <= RELAY_POLL_GRACE_MS) return true;
    return false;
  }

  function teardownRelay(entry, reason = "Reverse tunnel closed.") {
    if (entry.pending) {
      for (const [, waiter] of entry.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
      entry.pending.clear();
    }
    if (entry.pollWaiters) {
      while (entry.pollWaiters.length > 0) {
        const w = entry.pollWaiters.shift();
        clearTimeout(w.timer);
        try {
          if (!w.res.headersSent) {
            w.res.writeHead(410, { "content-type": "application/json; charset=utf-8" });
            w.res.end(JSON.stringify({ ok: false, error: reason }));
          }
        } catch {}
      }
    }
    if (entry.requestQueue) {
      entry.requestQueue.length = 0;
    }
    if (entry.relay) {
      const ws = entry.relay;
      entry.relay = null;
      ws.close(1000);
    }
    if (entry.sockets) {
      for (const closeSocket of entry.sockets) {
        try { closeSocket(); } catch {}
      }
      entry.sockets.clear();
    }
    if (entry.activeHttp) {
      for (const abortHttp of entry.activeHttp) {
        try { abortHttp(); } catch {}
      }
      entry.activeHttp.clear();
    }
  }

  function revokeStaleSecretTunnels() {
    if (config?.state?.connectionMode === "local") return;
    const currentSecret = String(config?.state?.secretKey || "");
    for (const [token, entry] of tunnels.entries()) {
      if (entry.secretKey !== currentSecret) {
        teardownRelay(entry, "Connector secret key rotated.");
        tunnels.delete(token);
      }
    }
  }

  config?.onSecretRotated?.(() => revokeStaleSecretTunnels());

  const pruneExpired = (now = Date.now()) => {
    revokeStaleSecretTunnels();
    for (const [token, entry] of tunnels) {
      if (entry.expiresAtMs <= now) {
        teardownRelay(entry, "Reverse tunnel expired.");
        tunnels.delete(token);
      }
    }
  };

  const cleanupTimer = setInterval(() => pruneExpired(), 30_000);
  cleanupTimer.unref?.();

  function resolveOrigin() {
    if (config.state.connectionMode !== "local" && config.state.publicMcpUrl) {
      try {
        return new URL(config.state.publicMcpUrl).origin;
      } catch {}
    }
    return `http://127.0.0.1:${config.state.port}`;
  }

  function resolveWsOrigin() {
    const origin = resolveOrigin();
    if (origin.startsWith("https://")) return "wss://" + origin.slice(8);
    if (origin.startsWith("http://")) return "ws://" + origin.slice(7);
    return origin;
  }

  function formatEntry(entry, { includeSecret = false } = {}) {
    const origin = resolveOrigin();
    const base = {
      token: entry.token,
      mode: entry.mode,
      label: entry.label,
      pathPrefix: `/p/${entry.token}/`,
      url: `${origin}/p/${entry.token}/`,
      createdAt: new Date(entry.createdAtMs).toISOString(),
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
      ttlMinutes: entry.ttlMinutes,
    };
    if (entry.mode === "reverse") {
      base.connected = isReverseConnected(entry);
      if (includeSecret) {
        base.relayUrl = `${resolveWsOrigin()}/r/${entry.token}?key=${encodeURIComponent(entry.relayKey)}`;
        base.relayHttpUrl = `${origin}/r/${entry.token}?key=${encodeURIComponent(entry.relayKey)}`;
        base.relayKey = entry.relayKey;
      }
    } else {
      base.port = entry.port;
      base.localTarget = `http://127.0.0.1:${entry.port}`;
    }
    return base;
  }

  function open({ port, mode = "local", ttlMinutes = DEFAULT_TTL_MINUTES, label = "" } = {}) {
    pruneExpired();
    const cleanMode = String(mode || "local").trim().toLowerCase();
    if (cleanMode !== "local" && cleanMode !== "reverse") {
      throw new Error("mode must be 'local' or 'reverse'.");
    }
    const cleanTtl = Math.max(1, Math.min(MAX_TTL_MINUTES, Math.round(Number(ttlMinutes) || DEFAULT_TTL_MINUTES)));
    const cleanLabel = String(label || "").trim().slice(0, 60);
    const now = Date.now();

    if (cleanMode === "reverse") {
      if (tunnels.size >= MAX_TUNNELS) {
        throw new Error(`Maximum ${MAX_TUNNELS} concurrent port tunnels reached. Close an existing tunnel first.`);
      }
      const token = randomBytes(12).toString("base64url");
      const relayKey = randomBytes(18).toString("base64url");
      const entry = {
        token,
        mode: "reverse",
        port: null,
        relayKey,
        label: cleanLabel,
        ttlMinutes: cleanTtl,
        createdAtMs: now,
        expiresAtMs: now + cleanTtl * 60_000,
        relay: null,
        pollWaiters: [],
        requestQueue: [],
        lastPollAtMs: 0,
        pending: new Map(),
        reqSeq: 0,
        secretKey: String(config?.state?.secretKey || ""),
        sockets: new Set(),
        activeHttp: new Set(),
      };
      tunnels.set(token, entry);
      return { ...formatEntry(entry, { includeSecret: true }), reused: false, activeCount: tunnels.size };
    }

    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error("Port must be an integer between 1 and 65535.");
    }
    if (p === Number(config.state.port)) {
      throw new Error("Refusing to proxy LocalMCP's own control port.");
    }

    // Reuse existing active local tunnel for the same port if present, refreshing TTL
    for (const entry of tunnels.values()) {
      if (entry.mode === "local" && entry.port === p) {
        entry.ttlMinutes = cleanTtl;
        entry.expiresAtMs = now + cleanTtl * 60_000;
        entry.secretKey = String(config?.state?.secretKey || "");
        if (cleanLabel) entry.label = cleanLabel;
        return { ...formatEntry(entry), reused: true, activeCount: tunnels.size };
      }
    }

    if (tunnels.size >= MAX_TUNNELS) {
      throw new Error(`Maximum ${MAX_TUNNELS} concurrent port tunnels reached. Close an existing tunnel first.`);
    }

    const token = randomBytes(12).toString("base64url");
    const entry = {
      token,
      mode: "local",
      port: p,
      label: cleanLabel,
      ttlMinutes: cleanTtl,
      createdAtMs: now,
      expiresAtMs: now + cleanTtl * 60_000,
      secretKey: String(config?.state?.secretKey || ""),
      sockets: new Set(),
      activeHttp: new Set(),
    };
    tunnels.set(token, entry);
    return { ...formatEntry(entry), reused: false, activeCount: tunnels.size };
  }

  function list() {
    pruneExpired();
    return Array.from(tunnels.values(), (entry) => formatEntry(entry));
  }

  function close({ token, port } = {}) {
    pruneExpired();
    const removed = [];
    if (token) {
      const cleanToken = String(token).trim();
      const entry = tunnels.get(cleanToken);
      if (entry) {
        teardownRelay(entry);
        tunnels.delete(cleanToken);
        removed.push(formatEntry(entry));
      }
    } else if (port !== undefined) {
      const p = Number(port);
      for (const [k, entry] of tunnels) {
        if (entry.mode === "local" && entry.port === p) {
          teardownRelay(entry);
          tunnels.delete(k);
          removed.push(formatEntry(entry));
        }
      }
    } else {
      for (const [k, entry] of tunnels) {
        teardownRelay(entry);
        tunnels.delete(k);
        removed.push(formatEntry(entry));
      }
    }
    return { removedCount: removed.length, removed, activeCount: tunnels.size };
  }

  function lookup(token) {
    pruneExpired();
    if (!token) return null;
    const entry = tunnels.get(token);
    if (!entry || entry.expiresAtMs <= Date.now()) {
      if (entry) teardownRelay(entry, "Reverse tunnel expired.");
      tunnels.delete(token);
      return null;
    }
    return entry;
  }

  function dispatchReverseRequest(entry, reqMsg) {
    if (entry.relay && !entry.relay.closed) {
      return entry.relay.sendJson(reqMsg);
    }
    while (entry.pollWaiters && entry.pollWaiters.length > 0) {
      const waiter = entry.pollWaiters.shift();
      clearTimeout(waiter.timer);
      if (!waiter.res.headersSent && !waiter.res.writableEnded) {
        const body = JSON.stringify(reqMsg);
        waiter.res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        waiter.res.end(body);
        entry.lastPollAtMs = Date.now();
        return true;
      }
    }
    if (entry.lastPollAtMs && Date.now() - entry.lastPollAtMs <= RELAY_POLL_GRACE_MS) {
      entry.requestQueue.push(reqMsg);
      return true;
    }
    return false;
  }

  function handleRelayControlHttp(req, res, url, token) {
    const entry = lookup(token);
    if (!entry || entry.mode !== "reverse") {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Reverse tunnel not found or expired." }));
      return true;
    }
    const providedKey = url.searchParams.get("key") || String(req.headers["x-relay-key"] || "");
    if (!safeEqual(providedKey, entry.relayKey)) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Invalid relay key." }));
      return true;
    }

    if (req.method === "GET") {
      entry.lastPollAtMs = Date.now();
      if (entry.requestQueue.length > 0) {
        const nextReq = entry.requestQueue.shift();
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(nextReq));
        return true;
      }
      const waiter = { res, timer: null };
      const cleanup = () => {
        clearTimeout(waiter.timer);
        const idx = entry.pollWaiters.indexOf(waiter);
        if (idx !== -1) entry.pollWaiters.splice(idx, 1);
      };
      waiter.timer = setTimeout(() => {
        cleanup();
        entry.lastPollAtMs = Date.now();
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(204, { "cache-control": "no-store" });
          res.end();
        }
      }, RELAY_POLL_TIMEOUT_MS);
      waiter.timer.unref?.();
      req.on("close", cleanup);
      entry.pollWaiters.push(waiter);
      return true;
    }

    if (req.method === "POST") {
      entry.lastPollAtMs = Date.now();
      readRequestBody(req, MAX_WS_MESSAGE_BYTES)
        .then((buf) => {
          const msg = JSON.parse(buf.toString("utf8"));
          if (msg && msg.type === "http_res" && msg.id != null) {
            const waiter = entry.pending.get(String(msg.id));
            if (waiter) {
              clearTimeout(waiter.timer);
              entry.pending.delete(String(msg.id));
              waiter.resolve(msg);
            }
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end('{"ok":true}');
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
      return true;
    }

    res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
    res.end('{"ok":false,"error":"Method not allowed"}');
    return true;
  }

  function handleReverseHttp(entry, req, res, parsed, url) {
    if (!isReverseConnected(entry)) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow" });
      res.end("Reverse tunnel client is not connected.");
      return true;
    }

    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === "host" || lower === "x-secret-key") continue;
      fwdHeaders[lower] = v;
    }
    fwdHeaders["x-forwarded-prefix"] = `/p/${entry.token}`;

    readRequestBody(req, MAX_RELAY_BODY_BYTES)
      .then((bodyBuf) => {
        if (!isReverseConnected(entry)) {
          throw new Error("Reverse tunnel client disconnected.");
        }
        const id = String(++entry.reqSeq);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            entry.pending.delete(id);
            reject(new Error("Reverse tunnel upstream timeout."));
          }, RELAY_REQUEST_TIMEOUT_MS);
          timer.unref?.();
          entry.pending.set(id, { resolve, reject, timer });

          const sent = dispatchReverseRequest(entry, {
            type: "http_req",
            id,
            method: req.method || "GET",
            path: `${parsed.subpath}${url.search}`,
            headers: fwdHeaders,
            bodyBase64: bodyBuf.length > 0 ? bodyBuf.toString("base64") : "",
          });
          if (!sent) {
            clearTimeout(timer);
            entry.pending.delete(id);
            reject(new Error("Failed to send request to reverse tunnel client."));
          }
        });
      })
      .then((msg) => {
        const resHeaders = {};
        if (msg.headers && typeof msg.headers === "object") {
          for (const [k, v] of Object.entries(msg.headers)) {
            const lower = k.toLowerCase();
            if (HOP_BY_HOP.has(lower) || lower === "content-length") continue;
            resHeaders[lower] = v;
          }
        }
        if (typeof resHeaders.location === "string") {
          resHeaders.location = rewriteLocation(resHeaders.location, entry.token, null);
        }
        const body = msg.bodyBase64 ? Buffer.from(String(msg.bodyBase64), "base64") : Buffer.alloc(0);
        resHeaders["content-length"] = String(body.length);
        resHeaders["x-robots-tag"] = "noindex, nofollow";
        res.writeHead(Number(msg.status) || 200, resHeaders);
        res.end(body);
      })
      .catch((err) => {
        if (!res.headersSent) {
          const status = err.message === "Request body too large" ? 413 : 502;
          res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow" });
          res.end(`Reverse tunnel error: ${err.message}`);
        } else {
          res.end();
        }
      });

    return true;
  }

  function handleHttp(req, res, url) {
    const relayParsed = parseRelayPath(url.pathname);
    if (relayParsed) {
      return handleRelayControlHttp(req, res, url, relayParsed.token);
    }

    const parsed = parsePreviewPath(url.pathname);
    if (!parsed) return false;

    const entry = lookup(parsed.token);
    if (!entry) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow" });
      res.end("Preview tunnel not found or expired.");
      return true;
    }

    if (parsed.needsTrailingSlash) {
      res.writeHead(302, {
        location: `/p/${entry.token}/${url.search}`,
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      });
      res.end();
      return true;
    }

    if (entry.mode === "reverse") {
      return handleReverseHttp(entry, req, res, parsed, url);
    }

    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower === "host" || lower === "x-secret-key") continue;
      fwdHeaders[k] = v;
    }
    fwdHeaders.host = `127.0.0.1:${entry.port}`;
    fwdHeaders["x-forwarded-prefix"] = `/p/${entry.token}`;

    const upstreamReq = httpRequest(
      {
        hostname: "127.0.0.1",
        port: entry.port,
        method: req.method,
        path: `${parsed.subpath}${url.search}`,
        headers: fwdHeaders,
      },
      (upstreamRes) => {
        const resHeaders = { ...upstreamRes.headers };
        for (const key of Object.keys(resHeaders)) {
          if (HOP_BY_HOP.has(key.toLowerCase())) delete resHeaders[key];
        }
        if (typeof resHeaders.location === "string") {
          resHeaders.location = rewriteLocation(resHeaders.location, entry.token, entry.port);
        }
        resHeaders["x-robots-tag"] = "noindex, nofollow";
        res.writeHead(upstreamRes.statusCode || 502, resHeaders);
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow" });
        res.end(`Upstream 127.0.0.1:${entry.port} unreachable: ${err.code || err.message}`);
      } else {
        res.end();
      }
    });

    const abortHttp = () => {
      try { upstreamReq.destroy(); } catch {}
      try { if (!res.writableEnded) res.destroy(); } catch {}
    };
    entry.activeHttp?.add(abortHttp);
    res.on("close", () => entry.activeHttp?.delete(abortHttp));
    req.on("aborted", () => upstreamReq.destroy());
    req.pipe(upstreamReq);
    return true;
  }

  function handleReverseUpgrade(req, socket, head, url, token) {
    const entry = lookup(token);
    if (!entry || entry.mode !== "reverse") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const providedKey = url.searchParams.get("key") || String(req.headers["x-relay-key"] || "");
    if (!safeEqual(providedKey, entry.relayKey)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const wsKey = req.headers["sec-websocket-key"];
    if (!wsKey || typeof wsKey !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = computeWebSocketAccept(wsKey);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    if (entry.relay) {
      const oldRelay = entry.relay;
      entry.relay = null;
      oldRelay.close(1000);
    }

    const ws = createServerWsConnection(socket, head, {
      onText(text) {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg && msg.type === "http_res" && msg.id != null) {
          const waiter = entry.pending.get(String(msg.id));
          if (waiter) {
            clearTimeout(waiter.timer);
            entry.pending.delete(String(msg.id));
            waiter.resolve(msg);
          }
        }
      },
      onClose() {
        if (entry.relay === ws) {
          entry.relay = null;
          for (const [, waiter] of entry.pending) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error("Reverse tunnel client disconnected."));
          }
          entry.pending.clear();
        }
      },
    });
    entry.relay = ws;
    ws.sendJson({ type: "ready", token: entry.token, pathPrefix: `/p/${entry.token}/` });
  }

  function handleUpgrade(req, socket, head) {
    const url = new URL(req.url || "/", "http://localhost");
    const relayParsed = parseRelayPath(url.pathname);
    if (relayParsed) {
      handleReverseUpgrade(req, socket, head, url, relayParsed.token);
      return;
    }

    const parsed = parsePreviewPath(url.pathname);
    if (!parsed) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const entry = lookup(parsed.token);
    if (!entry || entry.mode !== "local") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const targetPath = `${parsed.subpath || "/"}${url.search}`;
    const upstream = netConnect(entry.port, "127.0.0.1", () => {
      const lines = [`${req.method || "GET"} ${targetPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (lower === "host" || lower === "x-secret-key") continue;
        lines.push(`${name}: ${value}`);
      }
      lines.push(`Host: 127.0.0.1:${entry.port}`);
      lines.push("", "");
      upstream.write(lines.join("\r\n"));
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    const teardown = () => {
      entry.sockets?.delete(teardown);
      try { upstream.destroy(); } catch {}
      try { socket.destroy(); } catch {}
    };
    entry.sockets?.add(teardown);
    upstream.on("close", () => entry.sockets?.delete(teardown));
    socket.on("close", () => entry.sockets?.delete(teardown));
    upstream.on("error", () => {
      try { socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); } catch {}
      teardown();
    });
    socket.on("error", teardown);
  }

  function dispose() {
    clearInterval(cleanupTimer);
    for (const entry of tunnels.values()) {
      teardownRelay(entry, "Server shutting down.");
    }
    tunnels.clear();
  }

  return {
    open,
    list,
    close,
    lookup,
    handleHttp,
    handleUpgrade,
    dispose,
  };
}
