import { randomBytes } from "node:crypto";

const CHUNK_DATA = 0;
const CHUNK_INIT = 1;
const CHUNK_INIT_ACK = 2;
const CHUNK_SACK = 3;
const CHUNK_HEARTBEAT = 4;
const CHUNK_HEARTBEAT_ACK = 5;
const CHUNK_ABORT = 6;
const CHUNK_SHUTDOWN = 7;
const CHUNK_SHUTDOWN_ACK = 8;
const CHUNK_COOKIE_ECHO = 10;
const CHUNK_COOKIE_ACK = 11;
const CHUNK_SHUTDOWN_COMPLETE = 14;
const CHUNK_FORWARD_TSN = 192;

const PARAM_STATE_COOKIE = 0x0007;
const PARAM_FORWARD_TSN_SUPPORTED = 0xc000;

export const PPID_DCEP = 50;
export const PPID_STRING = 51;
export const PPID_BINARY = 53;
export const PPID_STRING_EMPTY = 56;
export const PPID_BINARY_EMPTY = 57;

const DCEP_DATA_CHANNEL_ACK = 0x02;
const DCEP_DATA_CHANNEL_OPEN = 0x03;

const DEFAULT_A_RWND = 262144;
const MAX_CHUNK_USER_DATA = 1024;
const MAX_REASSEMBLY_BYTES = 2 * 1024 * 1024;

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0x82f63b78 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32c(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32C_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function tsnGt(a, b) {
  return (((a - b) | 0) > 0);
}

function tsnGte(a, b) {
  return (((a - b) | 0) >= 0);
}

function pad4(buf) {
  const rem = buf.length % 4;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(4 - rem)]);
}

function buildChunk(type, flags, valueBuf) {
  const val = Buffer.isBuffer(valueBuf) ? valueBuf : Buffer.alloc(0);
  const len = 4 + val.length;
  const hdr = Buffer.alloc(4);
  hdr[0] = type & 0xff;
  hdr[1] = flags & 0xff;
  hdr.writeUInt16BE(len, 2);
  return pad4(Buffer.concat([hdr, val]));
}

function buildPacket(srcPort, dstPort, verifyTag, chunks) {
  const body = Buffer.concat(chunks);
  const pkt = Buffer.alloc(12 + body.length);
  pkt.writeUInt16BE(srcPort & 0xffff, 0);
  pkt.writeUInt16BE(dstPort & 0xffff, 2);
  pkt.writeUInt32BE(verifyTag >>> 0, 4);
  pkt.writeUInt32BE(0, 8);
  body.copy(pkt, 12);
  const sum = crc32c(pkt);
  // RFC 4960 / RFC 3309: CRC-32C checksum is stored in little-endian byte order!
  pkt.writeUInt32LE(sum >>> 0, 8);
  return pkt;
}

function verifyPacketChecksum(pkt) {
  if (!Buffer.isBuffer(pkt) || pkt.length < 16) return false;
  const declared = pkt.readUInt32LE(8);
  const copy = Buffer.from(pkt);
  copy.writeUInt32LE(0, 8);
  return crc32c(copy) === declared;
}

export class SctpAssociation {
  constructor({
    localPort = 5000,
    remotePort = 5000,
    sendPacket,
    onEstablished = null,
    onChannelOpen = null,
    onMessage = null,
    onClose = null,
  }) {
    this.localPort = localPort;
    this.remotePort = remotePort;
    this.sendPacket = sendPacket;
    this.onEstablished = onEstablished;
    this.onChannelOpen = onChannelOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;

    this.state = "closed";
    this.closed = false;
    this.localTag = (randomBytes(4).readUInt32BE(0) || 1) >>> 0;
    this.remoteTag = 0;
    this.nextTsn = (randomBytes(4).readUInt32BE(0) & 0x3fffffff) >>> 0;
    this.peerCumulativeTsn = 0;
    this.peerTsnInitialized = false;
    this.receivedOutOfOrder = new Set();
    this.peerArwnd = DEFAULT_A_RWND;

    this.cookieSecret = randomBytes(16);
    this.channels = new Map();
    this.sendSeqByStream = new Map();
    this.inflight = new Map();
    this.pendingQueue = [];
    this.reassemblyByStream = new Map();
    this.rtoTimer = null;
    this.rtoMs = 250;
    this.rtoRetries = 0;
  }

  initiate() {
    if (this.closed) return;
    this.state = "cookie-wait";
    const initVal = Buffer.alloc(16);
    initVal.writeUInt32BE(this.localTag, 0);
    initVal.writeUInt32BE(DEFAULT_A_RWND, 4);
    initVal.writeUInt16BE(1024, 8);
    initVal.writeUInt16BE(1024, 10);
    initVal.writeUInt32BE(this.nextTsn, 12);
    const fwdTsnParam = Buffer.from([0xc0, 0x00, 0x00, 0x04]);
    const chunk = buildChunk(CHUNK_INIT, 0, Buffer.concat([initVal, fwdTsnParam]));
    this._sendChunks([chunk], 0);
  }

  openDataChannel(label = "lmcp", { streamId = 0, ordered = true, protocol = "" } = {}) {
    if (this.closed || this.state !== "established") return false;
    const labelBuf = Buffer.from(String(label || ""), "utf8");
    const protoBuf = Buffer.from(String(protocol || ""), "utf8");
    const payload = Buffer.alloc(12 + labelBuf.length + protoBuf.length);
    payload[0] = DCEP_DATA_CHANNEL_OPEN;
    payload[1] = ordered ? 0x00 : 0x80;
    payload.writeUInt16BE(0, 2);
    payload.writeUInt32BE(0, 4);
    payload.writeUInt16BE(labelBuf.length, 8);
    payload.writeUInt16BE(protoBuf.length, 10);
    labelBuf.copy(payload, 12);
    protoBuf.copy(payload, 12 + labelBuf.length);
    this.channels.set(streamId, { streamId, label, protocol, ordered, acked: false });
    return this._enqueueData(streamId, PPID_DCEP, payload, { ordered: true });
  }

  sendString(streamId, text) {
    if (this.closed || this.state !== "established") return false;
    const str = String(text ?? "");
    if (str.length === 0) {
      return this._enqueueData(streamId, PPID_STRING_EMPTY, Buffer.from([0x00]), { ordered: true });
    }
    return this._enqueueData(streamId, PPID_STRING, Buffer.from(str, "utf8"), { ordered: true });
  }

  sendBinary(streamId, buf) {
    if (this.closed || this.state !== "established") return false;
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
    if (data.length === 0) {
      return this._enqueueData(streamId, PPID_BINARY_EMPTY, Buffer.from([0x00]), { ordered: true });
    }
    return this._enqueueData(streamId, PPID_BINARY, data, { ordered: true });
  }

  _sendChunks(chunks, verifyTag = this.remoteTag) {
    if (this.closed || chunks.length === 0) return false;
    const pkt = buildPacket(this.localPort, this.remotePort, verifyTag, chunks);
    return Boolean(this.sendPacket?.(pkt));
  }

  _enqueueData(streamId, ppid, payload, { ordered = true } = {}) {
    const seq = ordered ? ((this.sendSeqByStream.get(streamId) || 0) & 0xffff) : 0;
    if (ordered) {
      this.sendSeqByStream.set(streamId, (seq + 1) & 0xffff);
    }

    const totalFrags = Math.max(1, Math.ceil(payload.length / MAX_CHUNK_USER_DATA));
    for (let idx = 0; idx < totalFrags; idx += 1) {
      const start = idx * MAX_CHUNK_USER_DATA;
      const end = Math.min(payload.length, start + MAX_CHUNK_USER_DATA);
      const slice = payload.subarray(start, end);
      const tsn = this.nextTsn >>> 0;
      this.nextTsn = (this.nextTsn + 1) >>> 0;

      let flags = 0;
      if (!ordered) flags |= 0x04;
      if (idx === 0) flags |= 0x02; // B
      if (idx === totalFrags - 1) flags |= 0x01; // E

      const val = Buffer.alloc(12 + slice.length);
      val.writeUInt32BE(tsn, 0);
      val.writeUInt16BE(streamId & 0xffff, 4);
      val.writeUInt16BE(seq & 0xffff, 6);
      val.writeUInt32BE(ppid >>> 0, 8);
      slice.copy(val, 12);

      const chunk = buildChunk(CHUNK_DATA, flags, val);
      this.pendingQueue.push({ tsn, chunk, bytes: slice.length, gapMisses: 0 });
    }

    this._flushSendQueue();
    return true;
  }

  _inflightBytes() {
    let sum = 0;
    for (const item of this.inflight.values()) sum += item.bytes;
    return sum;
  }

  _flushSendQueue() {
    if (this.closed || this.state !== "established") return;
    const windowCap = Math.max(MAX_CHUNK_USER_DATA * 4, Math.min(this.peerArwnd, 131072));
    while (this.pendingQueue.length > 0 && this._inflightBytes() < windowCap) {
      const item = this.pendingQueue.shift();
      item.sentAt = Date.now();
      this.inflight.set(item.tsn, item);
      this._sendChunks([item.chunk]);
    }
    this._ensureRtoTimer();
  }

  _ensureRtoTimer() {
    if (this.inflight.size === 0) {
      if (this.rtoTimer) {
        clearTimeout(this.rtoTimer);
        this.rtoTimer = null;
      }
      this.rtoMs = 250;
      this.rtoRetries = 0;
      return;
    }
    if (this.rtoTimer) return;
    this.rtoTimer = setTimeout(() => {
      this.rtoTimer = null;
      if (this.closed || this.inflight.size === 0) return;
      this.rtoRetries += 1;
      if (this.rtoRetries > 6) {
        this.close("sctp_rto_timeout");
        return;
      }
      let resent = 0;
      for (const item of this.inflight.values()) {
        this._sendChunks([item.chunk]);
        resent += 1;
        if (resent >= 8) break;
      }
      this.rtoMs = Math.min(2000, Math.round(this.rtoMs * 1.6));
      this._ensureRtoTimer();
    }, this.rtoMs);
    this.rtoTimer.unref?.();
  }

  handlePacket(pkt) {
    if (this.closed || !Buffer.isBuffer(pkt) || pkt.length < 16) return;
    if (!verifyPacketChecksum(pkt)) return;

    const srcPort = pkt.readUInt16BE(0);
    const dstPort = pkt.readUInt16BE(2);
    const verifyTag = pkt.readUInt32BE(4);
    if (dstPort !== this.localPort) return;
    if (this.remotePort === 0) this.remotePort = srcPort;

    let offset = 12;
    let sawDataChunk = false;
    while (!this.closed && offset + 4 <= pkt.length) {
      const chunkType = pkt[offset];
      const chunkFlags = pkt[offset + 1];
      const chunkLen = pkt.readUInt16BE(offset + 2);
      if (chunkLen < 4 || offset + chunkLen > pkt.length) break;
      const chunkVal = pkt.subarray(offset + 4, offset + chunkLen);
      offset += (chunkLen + 3) & ~3;

      if (chunkType !== CHUNK_INIT && this.state === "established" && verifyTag !== this.localTag) {
        continue;
      }

      if (chunkType === CHUNK_INIT) {
        this._handleInit(chunkVal);
      } else if (chunkType === CHUNK_INIT_ACK) {
        this._handleInitAck(chunkVal);
      } else if (chunkType === CHUNK_COOKIE_ECHO) {
        this._handleCookieEcho(chunkVal);
      } else if (chunkType === CHUNK_COOKIE_ACK) {
        if (this.state !== "established") {
          this.state = "established";
          this.onEstablished?.();
        }
      } else if (chunkType === CHUNK_DATA) {
        sawDataChunk = true;
        this._handleData(chunkFlags, chunkVal);
      } else if (chunkType === CHUNK_SACK) {
        this._handleSack(chunkVal);
      } else if (chunkType === CHUNK_HEARTBEAT) {
        this._sendChunks([buildChunk(CHUNK_HEARTBEAT_ACK, 0, chunkVal)]);
      } else if (chunkType === CHUNK_FORWARD_TSN) {
        if (chunkVal.length >= 4) {
          const newCumTsn = chunkVal.readUInt32BE(0);
          if (!this.peerTsnInitialized || tsnGt(newCumTsn, this.peerCumulativeTsn)) {
            this.peerCumulativeTsn = newCumTsn;
            this.peerTsnInitialized = true;
            for (const t of Array.from(this.receivedOutOfOrder)) {
              if (!tsnGt(t, this.peerCumulativeTsn)) this.receivedOutOfOrder.delete(t);
            }
          }
          sawDataChunk = true;
        }
      } else if (chunkType === CHUNK_SHUTDOWN) {
        this._sendChunks([buildChunk(CHUNK_SHUTDOWN_ACK, 0, Buffer.alloc(0))]);
        this.close("peer_shutdown");
        return;
      } else if (chunkType === CHUNK_SHUTDOWN_ACK) {
        this._sendChunks([buildChunk(CHUNK_SHUTDOWN_COMPLETE, 0, Buffer.alloc(0))]);
        this.close("peer_shutdown_ack");
        return;
      } else if (chunkType === CHUNK_ABORT || chunkType === CHUNK_SHUTDOWN_COMPLETE) {
        this.close("peer_abort");
        return;
      }
    }

    if (sawDataChunk && !this.closed && this.state === "established") {
      this._sendSack();
    }
  }

  _handleInit(val) {
    if (val.length < 16) return;
    const peerInitTag = val.readUInt32BE(0);
    const peerArwnd = val.readUInt32BE(4);
    const peerInitTsn = val.readUInt32BE(12);
    if (peerInitTag === 0) return;

    this.remoteTag = peerInitTag;
    this.peerArwnd = Math.max(16384, peerArwnd);
    this.peerCumulativeTsn = (peerInitTsn - 1) >>> 0;
    this.peerTsnInitialized = true;
    this.receivedOutOfOrder.clear();

    const ackFixed = Buffer.alloc(16);
    ackFixed.writeUInt32BE(this.localTag, 0);
    ackFixed.writeUInt32BE(DEFAULT_A_RWND, 4);
    ackFixed.writeUInt16BE(1024, 8);
    ackFixed.writeUInt16BE(1024, 10);
    ackFixed.writeUInt32BE(this.nextTsn, 12);

    const cookiePayload = Buffer.alloc(16);
    cookiePayload.writeUInt32BE(this.localTag, 0);
    cookiePayload.writeUInt32BE(this.remoteTag, 4);
    cookiePayload.writeUInt32BE(peerInitTsn, 8);
    this.cookieSecret.copy(cookiePayload, 12, 0, 4);

    const cookieParamHdr = Buffer.alloc(4);
    cookieParamHdr.writeUInt16BE(PARAM_STATE_COOKIE, 0);
    cookieParamHdr.writeUInt16BE(4 + cookiePayload.length, 2);
    const cookieParam = pad4(Buffer.concat([cookieParamHdr, cookiePayload]));
    const fwdTsnParam = Buffer.from([0xc0, 0x00, 0x00, 0x04]);

    const initAck = buildChunk(CHUNK_INIT_ACK, 0, Buffer.concat([ackFixed, cookieParam, fwdTsnParam]));
    this._sendChunks([initAck], this.remoteTag);
  }

  _handleInitAck(val) {
    if (val.length < 16) return;
    this.remoteTag = val.readUInt32BE(0);
    this.peerArwnd = Math.max(16384, val.readUInt32BE(4));
    const peerInitTsn = val.readUInt32BE(12);
    this.peerCumulativeTsn = (peerInitTsn - 1) >>> 0;
    this.peerTsnInitialized = true;

    let cookie = null;
    let pos = 16;
    while (pos + 4 <= val.length) {
      const pType = val.readUInt16BE(pos);
      const pLen = val.readUInt16BE(pos + 2);
      if (pLen < 4 || pos + pLen > val.length) break;
      if (pType === PARAM_STATE_COOKIE) {
        cookie = val.subarray(pos + 4, pos + pLen);
        break;
      }
      pos += (pLen + 3) & ~3;
    }
    if (!cookie) return;
    this.state = "cookie-echoed";
    this._sendChunks([buildChunk(CHUNK_COOKIE_ECHO, 0, cookie)], this.remoteTag);
  }

  _handleCookieEcho(val) {
    if (val.length < 16) return;
    const tagL = val.readUInt32BE(0);
    const tagR = val.readUInt32BE(4);
    if (tagL !== this.localTag || tagR !== this.remoteTag) return;
    const wasEstablished = this.state === "established";
    this.state = "established";
    this._sendChunks([buildChunk(CHUNK_COOKIE_ACK, 0, Buffer.alloc(0))], this.remoteTag);
    if (!wasEstablished) {
      this.onEstablished?.();
    }
  }

  _handleData(flags, val) {
    if (val.length < 12) return;
    const tsn = val.readUInt32BE(0);
    const streamId = val.readUInt16BE(4);
    const streamSeq = val.readUInt16BE(6);
    const ppid = val.readUInt32BE(8);
    const userData = val.subarray(12);

    if (!this.peerTsnInitialized) {
      this.peerCumulativeTsn = (tsn - 1) >>> 0;
      this.peerTsnInitialized = true;
    }

    if (!tsnGt(tsn, this.peerCumulativeTsn) || this.receivedOutOfOrder.has(tsn)) {
      return;
    }

    if (tsn === ((this.peerCumulativeTsn + 1) >>> 0)) {
      this.peerCumulativeTsn = tsn;
      while (this.receivedOutOfOrder.has((this.peerCumulativeTsn + 1) >>> 0)) {
        this.peerCumulativeTsn = (this.peerCumulativeTsn + 1) >>> 0;
        this.receivedOutOfOrder.delete(this.peerCumulativeTsn);
      }
    } else {
      this.receivedOutOfOrder.add(tsn);
    }

    const isBegin = (flags & 0x02) !== 0;
    const isEnd = (flags & 0x01) !== 0;

    if (isBegin && isEnd) {
      this._deliverUserMessage(streamId, ppid, userData);
      return;
    }

    let bucket = this.reassemblyByStream.get(streamId);
    if (!bucket) {
      bucket = { chunksByTsn: new Map(), totalBytes: 0 };
      this.reassemblyByStream.set(streamId, bucket);
    }
    if (bucket.totalBytes + userData.length > MAX_REASSEMBLY_BYTES) {
      this.reassemblyByStream.delete(streamId);
      return;
    }
    bucket.chunksByTsn.set(tsn, {
      tsn,
      streamSeq,
      ppid,
      isBegin,
      isEnd,
      data: Buffer.from(userData),
    });
    bucket.totalBytes += userData.length;
    this._tryReassembleStream(streamId, bucket);
  }

  _tryReassembleStream(streamId, bucket) {
    const beginEntries = Array.from(bucket.chunksByTsn.values())
      .filter((c) => c.isBegin)
      .sort((a, b) => (a.tsn - b.tsn) | 0);

    for (const startEntry of beginEntries) {
      const parts = [startEntry.data];
      const usedTsns = [startEntry.tsn];
      let curTsn = startEntry.tsn;
      let complete = startEntry.isEnd;

      while (!complete) {
        curTsn = (curTsn + 1) >>> 0;
        const nextEntry = bucket.chunksByTsn.get(curTsn);
        if (!nextEntry) break;
        parts.push(nextEntry.data);
        usedTsns.push(curTsn);
        if (nextEntry.isEnd) {
          complete = true;
          break;
        }
      }

      if (complete) {
        for (const u of usedTsns) {
          const item = bucket.chunksByTsn.get(u);
          if (item) bucket.totalBytes = Math.max(0, bucket.totalBytes - item.data.length);
          bucket.chunksByTsn.delete(u);
        }
        if (bucket.chunksByTsn.size === 0) {
          this.reassemblyByStream.delete(streamId);
        }
        this._deliverUserMessage(streamId, startEntry.ppid, Buffer.concat(parts));
      }
    }
  }

  _deliverUserMessage(streamId, ppid, payload) {
    if (ppid === PPID_DCEP) {
      this._handleDcep(streamId, payload);
      return;
    }
    if (ppid === PPID_STRING) {
      this.onMessage?.({ streamId, data: payload.toString("utf8"), isBinary: false });
      return;
    }
    if (ppid === PPID_STRING_EMPTY) {
      this.onMessage?.({ streamId, data: "", isBinary: false });
      return;
    }
    if (ppid === PPID_BINARY) {
      this.onMessage?.({ streamId, data: Buffer.from(payload), isBinary: true });
      return;
    }
    if (ppid === PPID_BINARY_EMPTY) {
      this.onMessage?.({ streamId, data: Buffer.alloc(0), isBinary: true });
    }
  }

  _handleDcep(streamId, payload) {
    if (!payload || payload.length === 0) return;
    const msgType = payload[0];
    if (msgType === DCEP_DATA_CHANNEL_OPEN && payload.length >= 12) {
      const channelType = payload[1];
      const labelLen = payload.readUInt16BE(8);
      const protoLen = payload.readUInt16BE(10);
      if (12 + labelLen + protoLen > payload.length) return;
      const label = payload.subarray(12, 12 + labelLen).toString("utf8");
      const protocol = payload.subarray(12 + labelLen, 12 + labelLen + protoLen).toString("utf8");
      const ordered = (channelType & 0x80) === 0;
      this.channels.set(streamId, { streamId, label, protocol, ordered, acked: true });
      this._enqueueData(streamId, PPID_DCEP, Buffer.from([DCEP_DATA_CHANNEL_ACK]), { ordered: true });
      this.onChannelOpen?.({ streamId, label, protocol, ordered });
      return;
    }
    if (msgType === DCEP_DATA_CHANNEL_ACK) {
      const ch = this.channels.get(streamId) || { streamId, label: "", protocol: "", ordered: true };
      ch.acked = true;
      this.channels.set(streamId, ch);
      this.onChannelOpen?.(ch);
    }
  }

  _sendSack() {
    const sortedGaps = Array.from(this.receivedOutOfOrder)
      .filter((t) => tsnGt(t, this.peerCumulativeTsn))
      .sort((a, b) => (a - b) | 0);

    const blocks = [];
    for (const t of sortedGaps) {
      const offset = (t - this.peerCumulativeTsn) >>> 0;
      if (offset <= 0 || offset > 0xffff) continue;
      const last = blocks[blocks.length - 1];
      if (last && offset === last.end + 1) {
        last.end = offset;
      } else {
        blocks.push({ start: offset, end: offset });
      }
      if (blocks.length >= 32) break;
    }

    const val = Buffer.alloc(12 + blocks.length * 4);
    val.writeUInt32BE(this.peerCumulativeTsn >>> 0, 0);
    val.writeUInt32BE(DEFAULT_A_RWND, 4);
    val.writeUInt16BE(blocks.length, 8);
    val.writeUInt16BE(0, 10);
    for (let i = 0; i < blocks.length; i += 1) {
      val.writeUInt16BE(blocks[i].start, 12 + i * 4);
      val.writeUInt16BE(blocks[i].end, 14 + i * 4);
    }
    this._sendChunks([buildChunk(CHUNK_SACK, 0, val)]);
  }

  _handleSack(val) {
    if (val.length < 12) return;
    const cumAck = val.readUInt32BE(0);
    this.peerArwnd = Math.max(16384, val.readUInt32BE(4));
    const numGaps = val.readUInt16BE(8);

    const gapAcked = new Set();
    let highestGapTsn = cumAck;
    for (let i = 0; i < numGaps && 12 + i * 4 + 4 <= val.length; i += 1) {
      const start = val.readUInt16BE(12 + i * 4);
      const end = val.readUInt16BE(14 + i * 4);
      for (let off = start; off <= end; off += 1) {
        const t = (cumAck + off) >>> 0;
        gapAcked.add(t);
        if (tsnGt(t, highestGapTsn)) highestGapTsn = t;
      }
    }

    let ackedAny = false;
    for (const [tsn, item] of Array.from(this.inflight.entries())) {
      if (tsnGte(cumAck, tsn) || gapAcked.has(tsn)) {
        this.inflight.delete(tsn);
        ackedAny = true;
      } else if (numGaps > 0 && tsnGt(highestGapTsn, tsn)) {
        item.gapMisses = (item.gapMisses || 0) + 1;
        if (item.gapMisses === 3) {
          item.gapMisses = 0;
          this._sendChunks([item.chunk]);
        }
      }
    }

    if (ackedAny) {
      this.rtoMs = 250;
      this.rtoRetries = 0;
    }
    this._flushSendQueue();
  }

  close(reason = "closed") {
    if (this.closed) return;
    const wasEstablished = this.state === "established";
    this.closed = true;
    this.state = "closed";
    if (this.rtoTimer) {
      clearTimeout(this.rtoTimer);
      this.rtoTimer = null;
    }
    if (wasEstablished && reason !== "peer_abort" && reason !== "peer_shutdown") {
      try {
        const pkt = buildPacket(this.localPort, this.remotePort, this.remoteTag, [
          buildChunk(CHUNK_ABORT, 0, Buffer.alloc(0)),
        ]);
        this.sendPacket?.(pkt);
      } catch {}
    }
    this.inflight.clear();
    this.pendingQueue = [];
    this.reassemblyByStream.clear();
    this.receivedOutOfOrder.clear();
    this.onClose?.(reason);
  }
}
