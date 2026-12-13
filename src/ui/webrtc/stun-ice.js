import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import os from "node:os";

export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_RESPONSE = 0x0101;
export const STUN_BINDING_ERROR = 0x0111;

const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_USERNAME = 0x0006;
const ATTR_MESSAGE_INTEGRITY = 0x0008;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_PRIORITY = 0x0024;
const ATTR_USE_CANDIDATE = 0x0025;
const ATTR_FINGERPRINT = 0x8028;
const ATTR_ICE_CONTROLLED = 0x8029;
const ATTR_ICE_CONTROLLING = 0x802a;
const STUN_FINGERPRINT_XOR = 0x5354554e;

export const DEFAULT_STUN_SERVERS = Object.freeze([
  { host: "stun.l.google.com", port: 19302 },
  { host: "stun.cloudflare.com", port: 3478 },
  { host: "stun.miwifi.com", port: 3478 },
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function normalizeIp(raw) {
  const s = String(raw || "").trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return s;
}

export function isLoopbackIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip === "::1") return true;
  if (net.isIPv4(ip)) {
    return ip.startsWith("127.");
  }
  return false;
}

export function isBenchmarkTunIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip || !net.isIPv4(ip)) return false;
  const parts = ip.split(".").map((n) => Number(n));
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

export function isPrivateLanIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
      return true;
    }
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  }
  return false;
}

export function isGlobalUnicastIpv6(raw) {
  const ip = normalizeIp(raw);
  if (!ip || !net.isIPv6(ip)) return false;
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return false;
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return false;
  }
  if (lower.startsWith("ff")) return false;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return false;
  const firstHex = lower.split(":")[0];
  const firstWord = parseInt(firstHex || "0", 16);
  return Number.isFinite(firstWord) && (firstWord & 0xe000) === 0x2000;
}

export function classifyDirectRoute({ localAddress = "", remoteAddress = "", localType = "host", remoteType = "host" } = {}) {
  const localNorm = normalizeIp(localAddress);
  const remoteNorm = normalizeIp(remoteAddress);
  if (remoteNorm && isGlobalUnicastIpv6(remoteNorm)) {
    return "p2p";
  }
  if (remoteNorm && !isPrivateLanIp(remoteNorm)) {
    return "p2p";
  }
  if (localType === "srflx" || remoteType === "srflx") {
    return remoteNorm && isPrivateLanIp(remoteNorm) ? "lan" : "p2p";
  }
  if (remoteNorm && isPrivateLanIp(remoteNorm) && (!localNorm || isPrivateLanIp(localNorm))) {
    return "lan";
  }
  return "p2p";
}

function ipToBytes(ip) {
  const clean = normalizeIp(ip);
  if (net.isIPv4(clean)) {
    return { family: 0x01, bytes: Buffer.from(clean.split(".").map((n) => Number(n))) };
  }
  if (net.isIPv6(clean)) {
    const parts = clean.split("::");
    let head = parts[0] ? parts[0].split(":").filter(Boolean) : [];
    let tail = parts.length > 1 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
    const expandEmbeddedV4 = (arr) => {
      if (arr.length > 0 && arr[arr.length - 1].includes(".")) {
        const v4 = arr.pop().split(".").map((n) => Number(n));
        if (v4.length === 4) {
          arr.push(((v4[0] << 8) | v4[1]).toString(16));
          arr.push(((v4[2] << 8) | v4[3]).toString(16));
        }
      }
    };
    expandEmbeddedV4(head);
    expandEmbeddedV4(tail);
    const missing = Math.max(0, 8 - head.length - tail.length);
    const full = [...head, ...Array(missing).fill("0"), ...tail].slice(0, 8);
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 8; i += 1) {
      buf.writeUInt16BE(parseInt(full[i] || "0", 16) & 0xffff, i * 2);
    }
    return { family: 0x02, bytes: buf };
  }
  return null;
}

function bytesToIp(family, bytes) {
  if (family === 0x01 && bytes.length === 4) {
    return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
  }
  if (family === 0x02 && bytes.length === 16) {
    const groups = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push(bytes.readUInt16BE(i).toString(16));
    }
    return groups.join(":");
  }
  return "";
}

function encodeAttr(type, valueBuf) {
  const val = Buffer.isBuffer(valueBuf) ? valueBuf : Buffer.from(valueBuf || "");
  const padLen = (4 - (val.length % 4)) % 4;
  const out = Buffer.alloc(4 + val.length + padLen);
  out.writeUInt16BE(type, 0);
  out.writeUInt16BE(val.length, 2);
  val.copy(out, 4);
  return out;
}

function encodeXorMappedAddress(address, port, transactionId) {
  const parsed = ipToBytes(address);
  if (!parsed) return null;
  const cookieBuf = Buffer.alloc(4);
  cookieBuf.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  const xorPort = (Number(port) & 0xffff) ^ (STUN_MAGIC_COOKIE >>> 16);
  const xored = Buffer.alloc(parsed.bytes.length);
  if (parsed.family === 0x01) {
    for (let i = 0; i < 4; i += 1) {
      xored[i] = parsed.bytes[i] ^ cookieBuf[i];
    }
  } else {
    const mask = Buffer.concat([cookieBuf, transactionId]);
    for (let i = 0; i < 16; i += 1) {
      xored[i] = parsed.bytes[i] ^ mask[i];
    }
  }
  const body = Buffer.alloc(4 + xored.length);
  body[0] = 0x00;
  body[1] = parsed.family;
  body.writeUInt16BE(xorPort, 2);
  xored.copy(body, 4);
  return encodeAttr(ATTR_XOR_MAPPED_ADDRESS, body);
}

function decodeAddressAttr(val, transactionId, xor = true) {
  if (!val || val.length < 8) return null;
  const family = val[1];
  const rawPort = val.readUInt16BE(2);
  const port = xor ? (rawPort ^ (STUN_MAGIC_COOKIE >>> 16)) : rawPort;
  if (family === 0x01 && val.length >= 8) {
    const rawIp = Buffer.from(val.subarray(4, 8));
    if (xor) {
      const cookieBuf = Buffer.alloc(4);
      cookieBuf.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
      for (let i = 0; i < 4; i += 1) rawIp[i] ^= cookieBuf[i];
    }
    return { family: 4, address: bytesToIp(0x01, rawIp), port };
  }
  if (family === 0x02 && val.length >= 20) {
    const rawIp = Buffer.from(val.subarray(4, 20));
    if (xor) {
      const cookieBuf = Buffer.alloc(4);
      cookieBuf.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
      const mask = Buffer.concat([cookieBuf, transactionId]);
      for (let i = 0; i < 16; i += 1) rawIp[i] ^= mask[i];
    }
    return { family: 6, address: bytesToIp(0x02, rawIp), port };
  }
  return null;
}

export function isStunPacket(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 20 &&
    (buf[0] & 0xc0) === 0x00 &&
    buf.readUInt32BE(4) === STUN_MAGIC_COOKIE
  );
}

export function buildStunMessage({
  type,
  transactionId = randomBytes(12),
  attributes = [],
  integrityKey = "",
  includeFingerprint = true,
}) {
  const bodyParts = attributes.filter(Boolean);
  let bodyLen = bodyParts.reduce((acc, b) => acc + b.length, 0);

  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(bodyLen, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(header, 8, 0, 12);

  let msg = Buffer.concat([header, ...bodyParts]);

  if (integrityKey) {
    const lenWithIntegrity = bodyLen + 24;
    msg.writeUInt16BE(lenWithIntegrity, 2);
    const hmac = createHmac("sha1", Buffer.from(String(integrityKey), "utf8")).update(msg).digest();
    msg = Buffer.concat([msg, encodeAttr(ATTR_MESSAGE_INTEGRITY, hmac)]);
    bodyLen = lenWithIntegrity;
  }

  if (includeFingerprint) {
    const lenWithFp = bodyLen + 8;
    msg.writeUInt16BE(lenWithFp, 2);
    const fpVal = (crc32(msg) ^ STUN_FINGERPRINT_XOR) >>> 0;
    const fpBuf = Buffer.alloc(4);
    fpBuf.writeUInt32BE(fpVal, 0);
    msg = Buffer.concat([msg, encodeAttr(ATTR_FINGERPRINT, fpBuf)]);
  }

  return msg;
}

export function parseStunMessage(buf) {
  if (!isStunPacket(buf)) return null;
  const type = buf.readUInt16BE(0);
  const declaredLen = buf.readUInt16BE(2);
  if (declaredLen % 4 !== 0 || 20 + declaredLen > buf.length) return null;
  const transactionId = Buffer.from(buf.subarray(8, 20));
  const attrs = new Map();
  let integrityOffset = -1;
  let fingerprintOffset = -1;

  let offset = 20;
  const end = 20 + declaredLen;
  while (offset + 4 <= end) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    const valStart = offset + 4;
    const valEnd = valStart + attrLen;
    if (valEnd > end) return null;
    if (attrType === ATTR_MESSAGE_INTEGRITY) integrityOffset = offset;
    if (attrType === ATTR_FINGERPRINT) fingerprintOffset = offset;
    attrs.set(attrType, buf.subarray(valStart, valEnd));
    offset = valEnd + ((4 - (attrLen % 4)) % 4);
  }

  const usernameBuf = attrs.get(ATTR_USERNAME);
  const xorMapped = attrs.has(ATTR_XOR_MAPPED_ADDRESS)
    ? decodeAddressAttr(attrs.get(ATTR_XOR_MAPPED_ADDRESS), transactionId, true)
    : attrs.has(ATTR_MAPPED_ADDRESS)
    ? decodeAddressAttr(attrs.get(ATTR_MAPPED_ADDRESS), transactionId, false)
    : null;

  return {
    type,
    transactionId,
    transactionKey: transactionId.toString("hex"),
    username: usernameBuf ? usernameBuf.toString("utf8") : "",
    hasUseCandidate: attrs.has(ATTR_USE_CANDIDATE),
    hasIntegrity: integrityOffset >= 0,
    hasFingerprint: fingerprintOffset >= 0,
    integrityOffset,
    fingerprintOffset,
    xorMapped,
    raw: buf.subarray(0, end),
    attrs,
  };
}

export function verifyStunFingerprint(parsed) {
  if (!parsed || parsed.fingerprintOffset < 20) return false;
  const fpAttr = parsed.attrs.get(ATTR_FINGERPRINT);
  if (!fpAttr || fpAttr.length !== 4) return false;
  const expected = fpAttr.readUInt32BE(0);
  const slice = Buffer.from(parsed.raw.subarray(0, parsed.fingerprintOffset));
  slice.writeUInt16BE(parsed.fingerprintOffset - 20 + 8, 2);
  const actual = (crc32(slice) ^ STUN_FINGERPRINT_XOR) >>> 0;
  return actual === expected;
}

export function verifyStunMessageIntegrity(parsed, key) {
  if (!parsed || parsed.integrityOffset < 20 || !key) return false;
  const miAttr = parsed.attrs.get(ATTR_MESSAGE_INTEGRITY);
  if (!miAttr || miAttr.length !== 20) return false;
  const slice = Buffer.from(parsed.raw.subarray(0, parsed.integrityOffset));
  slice.writeUInt16BE(parsed.integrityOffset - 20 + 24, 2);
  const expected = createHmac("sha1", Buffer.from(String(key), "utf8")).update(slice).digest();
  return timingSafeEqual(miAttr, expected);
}

export function buildIceBindingRequest({
  remoteUfrag,
  localUfrag,
  remotePwd,
  priority = 1853824767,
  tieBreaker = randomBytes(8),
  controlling = false,
  useCandidate = false,
  transactionId = randomBytes(12),
}) {
  const prioBuf = Buffer.alloc(4);
  prioBuf.writeUInt32BE(priority >>> 0, 0);
  const attributes = [
    encodeAttr(ATTR_USERNAME, Buffer.from(`${remoteUfrag}:${localUfrag}`, "utf8")),
    encodeAttr(ATTR_PRIORITY, prioBuf),
    encodeAttr(controlling ? ATTR_ICE_CONTROLLING : ATTR_ICE_CONTROLLED, tieBreaker),
  ];
  if (useCandidate) {
    attributes.push(encodeAttr(ATTR_USE_CANDIDATE, Buffer.alloc(0)));
  }
  return {
    transactionId,
    transactionKey: transactionId.toString("hex"),
    packet: buildStunMessage({
      type: STUN_BINDING_REQUEST,
      transactionId,
      attributes,
      integrityKey: remotePwd,
      includeFingerprint: true,
    }),
  };
}

export function buildIceBindingSuccess({ transactionId, remoteAddress, remotePort, localPwd }) {
  const xorAttr = encodeXorMappedAddress(remoteAddress, remotePort, transactionId);
  return buildStunMessage({
    type: STUN_BINDING_RESPONSE,
    transactionId,
    attributes: xorAttr ? [xorAttr] : [],
    integrityKey: localPwd,
    includeFingerprint: true,
  });
}

export function computeIceCandidatePriority(type, localPref = 65535, componentId = 1) {
  const typePref = type === "host" ? 126 : type === "prflx" ? 110 : type === "srflx" ? 100 : 0;
  return (((typePref & 0xff) << 24) + ((localPref & 0xffff) << 8) + (256 - (componentId & 0xff))) >>> 0;
}

export function gatherLocalHostCandidates({ udp4Port = 0, udp6Port = 0, includeLoopback = true } = {}) {
  const ifaces = os.networkInterfaces();
  const v4Rfc1918 = [];
  const v4Other = [];
  const v4LinkLocal = [];
  const v6Global = [];
  const v6Ula = [];
  const seen = new Set();

  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const isLikelyVirtualTun = /(?:^|\b)(?:utun|tun|tap|clash|mihomo|meta|wintun|docker|vethernet|wsl|hyper-v|vmware|vbox)/i.test(
      String(ifaceName || "")
    );
    for (const info of entries) {
      if (!info || info.internal || !info.address) continue;
      const ip = normalizeIp(info.address);
      if (!ip || seen.has(ip)) continue;
      if (info.family === "IPv4" || info.family === 4) {
        if (!udp4Port || !net.isIPv4(ip)) continue;
        if (isBenchmarkTunIp(ip)) continue;
        seen.add(ip);
        if (ip.startsWith("169.254.")) {
          v4LinkLocal.push(ip);
        } else if (isPrivateLanIp(ip) && !isLikelyVirtualTun) {
          v4Rfc1918.push(ip);
        } else {
          v4Other.push(ip);
        }
      } else if (info.family === "IPv6" || info.family === 6) {
        if (!udp6Port || !net.isIPv6(ip)) continue;
        if (isGlobalUnicastIpv6(ip)) {
          seen.add(ip);
          v6Global.push(ip);
        } else if (ip.toLowerCase().startsWith("fd") || ip.toLowerCase().startsWith("fc")) {
          seen.add(ip);
          v6Ula.push(ip);
        }
      }
    }
  }

  const out = [];
  let localPref = 65535;
  let foundationSeq = 1;
  const pushCand = (ip, port, family, prefBoost = 0) => {
    const pref = Math.max(1, localPref - prefBoost);
    localPref = Math.max(10, localPref - 16);
    out.push({
      foundation: String(foundationSeq++),
      component: 1,
      protocol: "udp",
      priority: computeIceCandidatePriority("host", pref, 1),
      ip,
      port,
      type: "host",
      family,
    });
  };

  for (const ip of v4Rfc1918.slice(0, 6)) {
    pushCand(ip, udp4Port, 4);
  }
  for (const ip of v6Global.slice(0, 4)) {
    pushCand(ip, udp6Port, 6);
  }
  for (const ip of v4Other.slice(0, 4)) {
    pushCand(ip, udp4Port, 4, 120);
  }
  if (v4Rfc1918.length === 0 && v4Other.length === 0) {
    for (const ip of v4LinkLocal.slice(0, 2)) {
      pushCand(ip, udp4Port, 4, 240);
    }
  }
  for (const ip of v6Ula.slice(0, 2)) {
    pushCand(ip, udp6Port, 6, 300);
  }
  if (includeLoopback && udp4Port > 0) {
    pushCand("127.0.0.1", udp4Port, 4, 1000);
  }
  return out;
}

export class IceAgent {
  constructor({
    localUfrag,
    localPwd,
    remoteUfrag = "",
    remotePwd = "",
    stunServers = DEFAULT_STUN_SERVERS,
    enableIpv6 = true,
    enableStun = true,
    stunTimeoutMs = 1500,
    onCandidate = null,
    onSelected = null,
    onDtlsPacket = null,
  }) {
    this.localUfrag = localUfrag;
    this.localPwd = localPwd;
    this.remoteUfrag = remoteUfrag;
    this.remotePwd = remotePwd;
    this.stunServers = Array.isArray(stunServers) ? stunServers : [];
    this.enableIpv6 = enableIpv6 !== false;
    this.enableStun = enableStun !== false && this.stunServers.length > 0;
    this.stunTimeoutMs = Math.max(250, Number(stunTimeoutMs) || 1500);
    this.onCandidate = onCandidate;
    this.onSelected = onSelected;
    this.onDtlsPacket = onDtlsPacket;

    this.udp4 = null;
    this.udp6 = null;
    this.udp4Port = 0;
    this.udp6Port = 0;
    this.localCandidates = [];
    this.localPrimaryIpv4 = "";
    this.localPrimaryIpv6 = "";
    this.srflxCandidate = null;
    this.remoteCandidates = new Map();
    this.pendingStunProbes = new Map();
    this.outgoingChecks = new Map();
    this.tieBreaker = randomBytes(8);
    this.selectedEndpoint = null;
    this.checkTimer = null;
    this.stunTimer = null;
    this.closed = false;
  }

  async start() {
    if (this.closed) return [];
    this.udp4 = dgram.createSocket("udp4");
    this.udp4.on("error", () => {});
    this.udp4.on("message", (msg, rinfo) => this._handleUdpPacket(msg, rinfo, 4, this.udp4));
    await new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      this.udp4.once("error", onErr);
      this.udp4.bind(0, "0.0.0.0", () => {
        this.udp4?.off("error", onErr);
        resolve();
      });
    });
    this.udp4Port = this.udp4.address().port;
    this.udp4.unref?.();

    if (this.enableIpv6) {
      try {
        const sock6 = dgram.createSocket({ type: "udp6", ipv6Only: true });
        sock6.on("error", () => {});
        sock6.on("message", (msg, rinfo) => this._handleUdpPacket(msg, rinfo, 6, sock6));
        await new Promise((resolve, reject) => {
          const onErr = (err) => reject(err);
          sock6.once("error", onErr);
          sock6.bind(0, "::", () => {
            sock6.off("error", onErr);
            resolve();
          });
        });
        this.udp6 = sock6;
        this.udp6Port = sock6.address().port;
        this.udp6.unref?.();
      } catch {
        try {
          this.udp6?.close();
        } catch {}
        this.udp6 = null;
        this.udp6Port = 0;
      }
    }

    this.localCandidates = gatherLocalHostCandidates({
      udp4Port: this.udp4Port,
      udp6Port: this.udp6Port,
      includeLoopback: true,
    });
    this.localPrimaryIpv4 =
      this.localCandidates.find((c) => c.family === 4 && !isLoopbackIp(c.ip))?.ip ||
      this.localCandidates.find((c) => c.family === 4)?.ip ||
      "127.0.0.1";
    this.localPrimaryIpv6 = this.localCandidates.find((c) => c.family === 6)?.ip || "";

    if (this.enableStun) {
      void this._startStunGathering();
    }
    this._startCheckPacer();
    return this.localCandidates;
  }

  setRemoteCredentials(remoteUfrag, remotePwd) {
    this.remoteUfrag = String(remoteUfrag || "").trim();
    this.remotePwd = String(remotePwd || "").trim();
  }

  addRemoteCandidate(cand) {
    if (this.closed || !cand || !cand.ip || !cand.port) return;
    if (String(cand.protocol || "udp").toLowerCase() !== "udp") return;
    const rawIp = normalizeIp(cand.ip);
    const port = Number(cand.port);
    if (!rawIp || !Number.isInteger(port) || port <= 0 || port > 65535) return;
    if (rawIp.endsWith(".local")) {
      return;
    }
    const family = net.isIPv4(rawIp) ? 4 : net.isIPv6(rawIp) ? 6 : 0;
    if (!family) return;
    if (family === 6 && !this.udp6) return;

    const key = `${family}:${rawIp}:${port}`;
    const existing = this.remoteCandidates.get(key);
    if (existing) {
      if (cand.type && existing.type === "prflx") existing.type = cand.type;
      return;
    }
    const entry = {
      key,
      ip: rawIp,
      port,
      family,
      type: String(cand.type || "host").toLowerCase(),
      attempts: 0,
      succeeded: false,
      lastSentAt: 0,
    };
    this.remoteCandidates.set(key, entry);
    this._sendCheckToRemote(entry);
  }

  sendDtlsPacket(buf) {
    if (this.closed || !this.selectedEndpoint || !Buffer.isBuffer(buf)) return false;
    const { socket, address, port } = this.selectedEndpoint;
    if (!socket) return false;
    try {
      socket.send(buf, port, address);
      return true;
    } catch {
      return false;
    }
  }

  getSelectedPairInfo() {
    if (!this.selectedEndpoint) return null;
    const ep = this.selectedEndpoint;
    return {
      routeKind: ep.routeKind,
      localIp: ep.localIp,
      localPort: ep.family === 6 ? this.udp6Port : this.udp4Port,
      localType: ep.localType,
      remoteIp: ep.address,
      remotePort: ep.port,
      remoteType: ep.remoteType,
      family: ep.family,
    };
  }

  async _startStunGathering() {
    if (this.closed || !this.udp4 || this.stunServers.length === 0) return;
    const targets = [];
    for (const srv of this.stunServers.slice(0, 3)) {
      if (this.closed || this.srflxCandidate) return;
      const host = String(srv?.host || "").trim();
      const port = Number(srv?.port || 3478);
      if (!host || !Number.isInteger(port) || port <= 0) continue;
      if (net.isIPv4(host)) {
        targets.push({ address: host, port });
      } else {
        try {
          const res = await dns.promises.lookup(host, { family: 4 });
          if (res?.address) targets.push({ address: res.address, port });
        } catch {}
      }
    }
    if (this.closed || this.srflxCandidate || targets.length === 0) return;
    for (const t of targets) {
      const txn = randomBytes(12);
      const txnKey = txn.toString("hex");
      this.pendingStunProbes.set(txnKey, { createdAt: Date.now() });
      const pkt = buildStunMessage({
        type: STUN_BINDING_REQUEST,
        transactionId: txn,
        includeFingerprint: false,
      });
      try {
        this.udp4.send(pkt, t.port, t.address);
      } catch {}
    }
    this.stunTimer = setTimeout(() => {
      this.pendingStunProbes.clear();
      this.stunTimer = null;
    }, this.stunTimeoutMs);
    this.stunTimer.unref?.();
  }

  _startCheckPacer() {
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      for (const entry of this.remoteCandidates.values()) {
        if (entry.succeeded || entry.attempts >= 8) continue;
        const waitMs = Math.min(800, 120 * Math.pow(1.6, entry.attempts));
        if (now - entry.lastSentAt >= waitMs) {
          this._sendCheckToRemote(entry);
        }
      }
    }, 90);
    this.checkTimer.unref?.();
  }

  _sendCheckToRemote(entry) {
    if (this.closed || !this.remoteUfrag || !this.remotePwd) return;
    const sock = entry.family === 6 ? this.udp6 : this.udp4;
    if (!sock) return;
    entry.attempts += 1;
    entry.lastSentAt = Date.now();
    const { transactionKey, packet } = buildIceBindingRequest({
      remoteUfrag: this.remoteUfrag,
      localUfrag: this.localUfrag,
      remotePwd: this.remotePwd,
      tieBreaker: this.tieBreaker,
      controlling: false,
      useCandidate: false,
    });
    this.outgoingChecks.set(transactionKey, {
      entryKey: entry.key,
      sentAt: Date.now(),
    });
    if (this.outgoingChecks.size > 128) {
      const oldest = this.outgoingChecks.keys().next().value;
      if (oldest) this.outgoingChecks.delete(oldest);
    }
    try {
      sock.send(packet, entry.port, entry.ip);
    } catch {}
  }

  _selectEndpoint({ address, port, family, socket, remoteType = "prflx", nominated = false }) {
    const cleanRemote = normalizeIp(address);
    const localIp = family === 6
      ? (this.localPrimaryIpv6 || "::1")
      : (isLoopbackIp(cleanRemote) ? "127.0.0.1" : this.localPrimaryIpv4);
    const localType =
      family === 4 && !isPrivateLanIp(cleanRemote) && this.srflxCandidate ? "srflx" : "host";
    const routeKind = classifyDirectRoute({
      localAddress: localIp,
      remoteAddress: cleanRemote,
      localType,
      remoteType,
    });
    const prev = this.selectedEndpoint;
    const changed =
      !prev ||
      prev.address !== cleanRemote ||
      prev.port !== port ||
      prev.family !== family ||
      (nominated && !prev.nominated);

    if (!prev || nominated || !prev.nominated || (prev.routeKind !== "lan" && routeKind === "lan")) {
      this.selectedEndpoint = {
        address: cleanRemote,
        port,
        family,
        socket,
        localIp,
        localType,
        remoteType,
        routeKind,
        nominated: Boolean(nominated || prev?.nominated),
      };
      if (changed) {
        this.onSelected?.(this.getSelectedPairInfo());
      }
    }
  }

  _handleUdpPacket(msg, rinfo, family, socket) {
    if (this.closed || !msg || msg.length === 0) return;
    const b0 = msg[0];

    if (b0 <= 3 && isStunPacket(msg)) {
      const parsed = parseStunMessage(msg);
      if (!parsed) return;

      if (parsed.type === STUN_BINDING_RESPONSE) {
        if (this.pendingStunProbes.has(parsed.transactionKey)) {
          this.pendingStunProbes.delete(parsed.transactionKey);
          if (!this.srflxCandidate && parsed.xorMapped?.address && parsed.xorMapped?.port) {
            const mappedIp = normalizeIp(parsed.xorMapped.address);
            if (mappedIp && net.isIPv4(mappedIp) && !isPrivateLanIp(mappedIp)) {
              const cand = {
                foundation: "srflx1",
                component: 1,
                protocol: "udp",
                priority: computeIceCandidatePriority("srflx", 65535, 1),
                ip: mappedIp,
                port: parsed.xorMapped.port,
                type: "srflx",
                raddr: "0.0.0.0",
                rport: this.udp4Port,
                family: 4,
              };
              this.srflxCandidate = cand;
              this.localCandidates.push(cand);
              this.onCandidate?.(cand);
            }
          }
          return;
        }

        const outCheck = this.outgoingChecks.get(parsed.transactionKey);
        if (outCheck) {
          this.outgoingChecks.delete(parsed.transactionKey);
          const entry = this.remoteCandidates.get(outCheck.entryKey);
          if (entry) {
            entry.succeeded = true;
            this._selectEndpoint({
              address: entry.ip,
              port: entry.port,
              family: entry.family,
              socket,
              remoteType: entry.type,
              nominated: false,
            });
          }
        }
        return;
      }

      if (parsed.type === STUN_BINDING_REQUEST) {
        if (!parsed.username || !parsed.username.startsWith(`${this.localUfrag}:`)) return;
        if (parsed.hasIntegrity && !verifyStunMessageIntegrity(parsed, this.localPwd)) return;
        if (parsed.hasFingerprint && !verifyStunFingerprint(parsed)) return;

        const cleanRemote = normalizeIp(rinfo.address);
        const resp = buildIceBindingSuccess({
          transactionId: parsed.transactionId,
          remoteAddress: cleanRemote,
          remotePort: rinfo.port,
          localPwd: this.localPwd,
        });
        try {
          socket.send(resp, rinfo.port, rinfo.address);
        } catch {}

        const key = `${family}:${cleanRemote}:${rinfo.port}`;
        let entry = this.remoteCandidates.get(key);
        if (!entry) {
          entry = {
            key,
            ip: cleanRemote,
            port: rinfo.port,
            family,
            type: "prflx",
            attempts: 0,
            succeeded: false,
            lastSentAt: 0,
          };
          this.remoteCandidates.set(key, entry);
          this._sendCheckToRemote(entry);
        }

        this._selectEndpoint({
          address: cleanRemote,
          port: rinfo.port,
          family,
          socket,
          remoteType: entry.type,
          nominated: parsed.hasUseCandidate,
        });
      }
      return;
    }

    if (b0 >= 20 && b0 <= 63) {
      const cleanRemote = normalizeIp(rinfo.address);
      const key = `${family}:${cleanRemote}:${rinfo.port}`;
      const known = this.remoteCandidates.get(key);
      if (!this.selectedEndpoint && known) {
        this._selectEndpoint({
          address: cleanRemote,
          port: rinfo.port,
          family,
          socket,
          remoteType: known.type,
          nominated: false,
        });
      } else if (
        this.selectedEndpoint &&
        known &&
        (this.selectedEndpoint.address !== cleanRemote || this.selectedEndpoint.port !== rinfo.port)
      ) {
        this._selectEndpoint({
          address: cleanRemote,
          port: rinfo.port,
          family,
          socket,
          remoteType: known.type,
          nominated: true,
        });
      }
      this.onDtlsPacket?.(msg, { address: cleanRemote, port: rinfo.port, family });
    }
  }

  close({ immediate = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    if (this.stunTimer) {
      clearTimeout(this.stunTimer);
      this.stunTimer = null;
    }
    this.pendingStunProbes.clear();
    this.outgoingChecks.clear();
    this.remoteCandidates.clear();
    const s4 = this.udp4;
    const s6 = this.udp6;
    this.udp4 = null;
    this.udp6 = null;
    this.selectedEndpoint = null;
    const finalize = () => {
      if (s4) {
        try {
          s4.close();
        } catch {}
      }
      if (s6) {
        try {
          s6.close();
        } catch {}
      }
    };
    if (immediate) {
      finalize();
    } else {
      if (s4) s4.removeAllListeners("message");
      if (s6) s6.removeAllListeners("message");
      const t = setTimeout(finalize, 15);
      t.unref?.();
    }
  }
}
