import { createHash } from "node:crypto";

export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_KEEPALIVE_MS = 25_000;

/**
 * Compute RFC 6455 Sec-WebSocket-Accept response header value.
 */
export function computeWebSocketAccept(wsKey) {
  return createHash("sha1").update(String(wsKey || "").trim() + WS_GUID).digest("base64");
}

/**
 * Encode a single unmasked server-to-client RFC 6455 WebSocket frame.
 */
export function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Manage an upgraded server-side RFC 6455 WebSocket connection over a raw net/tls socket.
 */
export function createServerWsConnection(
  socket,
  initialHead,
  {
    maxMessageBytes = DEFAULT_MAX_WS_MESSAGE_BYTES,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    onText,
    onBinary,
    onPong,
    onClose,
  } = {}
) {
  let buffer = initialHead && initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0);
  let fragChunks = [];
  let fragOpcode = 0;
  let closed = false;
  const maxBytes = Math.max(1024, Number(maxMessageBytes) || DEFAULT_MAX_WS_MESSAGE_BYTES);

  try {
    socket.setNoDelay?.(true);
  } catch {}

  const sendFrame = (opcode, payload) => {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeWsFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  };

  let pingTimer = null;

  const close = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    try {
      const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), "utf8") : Buffer.alloc(0);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      if (reasonBuf.length > 0) reasonBuf.copy(body, 2);
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsFrame(0x8, body));
      }
    } catch {}
    try {
      socket.end();
      socket.destroy();
    } catch {}
    onClose?.();
  };

  if (keepaliveMs > 0) {
    pingTimer = setInterval(() => {
      sendFrame(0x9, Buffer.from("ping"));
    }, keepaliveMs);
    pingTimer.unref?.();
  }

  const processBuffer = () => {
    while (!closed && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(maxBytes)) {
          close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxBytes) {
        close(1009);
        return;
      }

      if ((opcode & 0x08) !== 0 && (!fin || payloadLen > 125)) {
        close(1002);
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = buffer[start + i] ^ mask[i & 3];
        }
      } else {
        buffer.copy(payload, 0, offset, offset + payloadLen);
      }

      buffer = buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x8) {
        close(1000);
        return;
      }
      if (opcode === 0x9) {
        sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        onPong?.(payload);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode) {
          close(1002);
          return;
        }
        if (fin) {
          if (opcode === 0x1) onText?.(payload.toString("utf8"));
          else onBinary?.(payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      } else if (opcode === 0x0 && fragOpcode) {
        fragChunks.push(payload);
        const total = fragChunks.reduce((acc, c) => acc + c.length, 0);
        if (total > maxBytes) {
          close(1009);
          return;
        }
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const doneOpcode = fragOpcode;
          fragChunks = [];
          fragOpcode = 0;
          if (doneOpcode === 0x1) onText?.(full.toString("utf8"));
          else if (doneOpcode === 0x2) onBinary?.(full);
        }
      } else {
        close(1002);
        return;
      }
    }
  };

  socket.on("data", (chunk) => {
    if (closed) return;
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
    processBuffer();
  });
  socket.on("close", () => close(1000));
  socket.on("end", () => close(1000));
  socket.on("error", () => close(1006));

  if (buffer.length > 0) {
    queueMicrotask(() => {
      if (!closed && buffer.length > 0) processBuffer();
    });
  }

  return {
    get closed() {
      return closed;
    },
    sendFrame,
    sendText(text) {
      return sendFrame(0x1, Buffer.from(String(text ?? ""), "utf8"));
    },
    sendJson(obj) {
      return sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
    },
    ping(payload = "") {
      return sendFrame(0x9, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ""), "utf8"));
    },
    close,
  };
}

/**
 * Validate WebSocket Upgrade request headers, complete HTTP 101 handshake, and return connection wrapper.
 */
export function acceptWebSocketUpgrade(req, socket, head, { extraHeaders = {}, ...wsOptions } = {}) {
  const upgradeHdr = String(req.headers.upgrade || "").trim().toLowerCase();
  const wsKey = req.headers["sec-websocket-key"];
  if (!upgradeHdr.includes("websocket") || !wsKey || typeof wsKey !== "string" || !wsKey.trim()) {
    try {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
    return null;
  }

  const accept = computeWebSocketAccept(wsKey);
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v !== undefined && v !== null) {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push("", "");
  try {
    socket.write(lines.join("\r\n"));
  } catch {
    try { socket.destroy(); } catch {}
    return null;
  }

  return createServerWsConnection(socket, head, wsOptions);
}
