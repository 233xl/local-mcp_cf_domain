import {
  X509Certificate,
  constants as cryptoConstants,
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";

const DTLS_VERSION_MAJOR = 0xfe;
const DTLS_VERSION_MINOR = 0xfd;

const CONTENT_CHANGE_CIPHER_SPEC = 20;
const CONTENT_ALERT = 21;
const CONTENT_HANDSHAKE = 22;
const CONTENT_APPLICATION_DATA = 23;

const HS_CLIENT_HELLO = 1;
const HS_SERVER_HELLO = 2;
const HS_CERTIFICATE = 11;
const HS_SERVER_KEY_EXCHANGE = 12;
const HS_CERTIFICATE_REQUEST = 13;
const HS_SERVER_HELLO_DONE = 14;
const HS_CERTIFICATE_VERIFY = 15;
const HS_CLIENT_KEY_EXCHANGE = 16;
const HS_FINISHED = 20;

const CIPHER_ECDHE_ECDSA_AES_128_GCM_SHA256 = 0xc02b;
const CURVE_SECP256R1 = 0x0017;
const CURVE_X25519 = 0x001d;

const EXT_SUPPORTED_GROUPS = 0x000a;
const EXT_EC_POINT_FORMATS = 0x000b;
const EXT_SIGNATURE_ALGORITHMS = 0x000d;
const EXT_EXTENDED_MASTER_SECRET = 0x0017;
const EXT_RENEGOTIATION_INFO = 0xff01;

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, items);
}

function derSet(items) {
  return derTag(0x31, items);
}

function derInteger(buf) {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) start += 1;
  let body = buf.subarray(start);
  if ((body[0] & 0x80) !== 0) {
    body = Buffer.concat([Buffer.from([0x00]), body]);
  }
  return derTag(0x02, body);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOid(oidStr) {
  const parts = oidStr.split(".").map((n) => Number(n));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const enc = [val & 0x7f];
    val >>>= 7;
    while (val > 0) {
      enc.unshift((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

export function computeCertFingerprintSha256(certDer) {
  const hex = createHash("sha256").update(certDer).digest("hex").toUpperCase();
  const pairs = [];
  for (let i = 0; i < hex.length; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(":");
}

export function generateSelfSignedDtlsCert({ commonName = "localmcp", validDays = 30 } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });

  const serial = randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 0x01;

  const sigAlg = derSequence([derOid("1.2.840.10045.4.3.2")]);
  const cnRdn = derSequence([
    derSet([
      derSequence([
        derOid("2.5.4.3"),
        derTag(0x0c, Buffer.from(String(commonName || "localmcp"), "utf8")),
      ]),
    ]),
  ]);

  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + Math.max(1, validDays) * 24 * 3600 * 1000);

  const tbs = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))),
    derInteger(serial),
    sigAlg,
    cnRdn,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    cnRdn,
    spkiDer,
  ]);

  const sig = cryptoSign("sha256", tbs, privateKey);
  const certDer = derSequence([tbs, sigAlg, derBitString(sig)]);
  // Self-verify DER structure using Node's built-in X.509 parser.
  new X509Certificate(certDer);

  return {
    certDer,
    privateKey,
    publicKey,
    fingerprintSha256: computeCertFingerprintSha256(certDer),
    createdAt: now,
  };
}

function writeUInt24BE(buf, value, offset) {
  buf[offset] = (value >>> 16) & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = value & 0xff;
}

function readUInt24BE(buf, offset) {
  return (buf[offset] << 16) | (buf[offset + 1] << 8) | buf[offset + 2];
}

function writeUInt48BE(buf, value, offset) {
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  buf.writeUInt16BE(hi & 0xffff, offset);
  buf.writeUInt32BE(lo, offset + 2);
}

function readUInt48BE(buf, offset) {
  const hi = buf.readUInt16BE(offset);
  const lo = buf.readUInt32BE(offset + 2);
  return hi * 0x100000000 + lo;
}

function prfSha256(secret, label, seed, outLen) {
  const labelSeed = Buffer.concat([Buffer.from(label, "ascii"), seed]);
  const chunks = [];
  let total = 0;
  let a = createHmac("sha256", secret).update(labelSeed).digest();
  while (total < outLen) {
    const p = createHmac("sha256", secret).update(Buffer.concat([a, labelSeed])).digest();
    chunks.push(p);
    total += p.length;
    a = createHmac("sha256", secret).update(a).digest();
  }
  return Buffer.concat(chunks).subarray(0, outLen);
}

function buildDtlsRecord(contentType, epoch, seq, payload) {
  const hdr = Buffer.alloc(13);
  hdr[0] = contentType;
  hdr[1] = DTLS_VERSION_MAJOR;
  hdr[2] = DTLS_VERSION_MINOR;
  hdr.writeUInt16BE(epoch & 0xffff, 3);
  writeUInt48BE(hdr, seq, 5);
  hdr.writeUInt16BE(payload.length, 11);
  return Buffer.concat([hdr, payload]);
}

function buildCanonicalHandshake(msgType, msgSeq, body) {
  const hdr = Buffer.alloc(12);
  hdr[0] = msgType;
  writeUInt24BE(hdr, body.length, 1);
  hdr.writeUInt16BE(msgSeq & 0xffff, 4);
  writeUInt24BE(hdr, 0, 6);
  writeUInt24BE(hdr, body.length, 9);
  return Buffer.concat([hdr, body]);
}

function fragmentHandshake(msgType, msgSeq, body, maxFragBytes = 1080) {
  if (body.length === 0) {
    return [buildCanonicalHandshake(msgType, msgSeq, body)];
  }
  const out = [];
  let offset = 0;
  while (offset < body.length) {
    const chunkLen = Math.min(maxFragBytes, body.length - offset);
    const hdr = Buffer.alloc(12);
    hdr[0] = msgType;
    writeUInt24BE(hdr, body.length, 1);
    hdr.writeUInt16BE(msgSeq & 0xffff, 4);
    writeUInt24BE(hdr, offset, 6);
    writeUInt24BE(hdr, chunkLen, 9);
    out.push(Buffer.concat([hdr, body.subarray(offset, offset + chunkLen)]));
    offset += chunkLen;
  }
  return out;
}

function encryptAes128GcmRecord({ contentType, epoch, seq, plaintext, key, iv }) {
  const explicitNonce = Buffer.alloc(8);
  explicitNonce.writeUInt16BE(epoch & 0xffff, 0);
  writeUInt48BE(explicitNonce, seq, 2);

  const nonce = Buffer.concat([iv, explicitNonce]);
  const aad = Buffer.alloc(13);
  aad.writeUInt16BE(epoch & 0xffff, 0);
  writeUInt48BE(aad, seq, 2);
  aad[8] = contentType;
  aad[9] = DTLS_VERSION_MAJOR;
  aad[10] = DTLS_VERSION_MINOR;
  aad.writeUInt16BE(plaintext.length, 11);

  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return buildDtlsRecord(contentType, epoch, seq, Buffer.concat([explicitNonce, encrypted, tag]));
}

function decryptAes128GcmRecord({ contentType, epoch, seq, payload, key, iv }) {
  if (payload.length < 24) {
    throw new Error("DTLS GCM record too short");
  }
  const explicitNonce = payload.subarray(0, 8);
  const ciphertext = payload.subarray(8, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);

  const nonce = Buffer.concat([iv, explicitNonce]);
  const aad = Buffer.alloc(13);
  aad.writeUInt16BE(epoch & 0xffff, 0);
  writeUInt48BE(aad, seq, 2);
  aad[8] = contentType;
  aad[9] = DTLS_VERSION_MAJOR;
  aad[10] = DTLS_VERSION_MINOR;
  aad.writeUInt16BE(ciphertext.length, 11);

  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function deriveKeys({ preMasterSecret, clientRandom, serverRandom, useEms, sessionHash }) {
  const masterSecret = useEms
    ? prfSha256(preMasterSecret, "extended master secret", sessionHash, 48)
    : prfSha256(preMasterSecret, "master secret", Buffer.concat([clientRandom, serverRandom]), 48);
  const keyBlock = prfSha256(masterSecret, "key expansion", Buffer.concat([serverRandom, clientRandom]), 40);
  return {
    masterSecret,
    clientWriteKey: keyBlock.subarray(0, 16),
    serverWriteKey: keyBlock.subarray(16, 32),
    clientWriteIV: keyBlock.subarray(32, 36),
    serverWriteIV: keyBlock.subarray(36, 40),
  };
}

function verifyTls12Signature(sigAlg, transcript, publicKey, signature) {
  if (sigAlg === 0x0403) {
    return cryptoVerify("sha256", transcript, publicKey, signature);
  }
  if (sigAlg === 0x0503) {
    return cryptoVerify("sha384", transcript, publicKey, signature);
  }
  if (sigAlg === 0x0603) {
    return cryptoVerify("sha512", transcript, publicKey, signature);
  }
  if (sigAlg === 0x0401) {
    return cryptoVerify("sha256", transcript, publicKey, signature);
  }
  if (sigAlg === 0x0501) {
    return cryptoVerify("sha384", transcript, publicKey, signature);
  }
  if (sigAlg === 0x0804) {
    return cryptoVerify(
      "sha256",
      transcript,
      {
        key: publicKey,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
      },
      signature
    );
  }
  if (sigAlg === 0x0805) {
    return cryptoVerify(
      "sha384",
      transcript,
      {
        key: publicKey,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
      },
      signature
    );
  }
  if (sigAlg === 0x0806) {
    return cryptoVerify(
      "sha512",
      transcript,
      {
        key: publicKey,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
      },
      signature
    );
  }
  return false;
}

class HandshakeReassembler {
  constructor() {
    this.entries = new Map();
  }

  push(recordPayload) {
    const completed = [];
    let offset = 0;
    while (offset + 12 <= recordPayload.length) {
      const msgType = recordPayload[offset];
      const totalLen = readUInt24BE(recordPayload, offset + 1);
      const msgSeq = recordPayload.readUInt16BE(offset + 4);
      const fragOffset = readUInt24BE(recordPayload, offset + 6);
      const fragLen = readUInt24BE(recordPayload, offset + 9);
      offset += 12;
      if (offset + fragLen > recordPayload.length) break;
      const fragData = recordPayload.subarray(offset, offset + fragLen);
      offset += fragLen;

      if (fragOffset === 0 && fragLen === totalLen) {
        const canonical = buildCanonicalHandshake(msgType, msgSeq, Buffer.from(fragData));
        completed.push({ msgType, msgSeq, body: Buffer.from(fragData), canonical });
        continue;
      }

      if (totalLen > 65536 || fragOffset + fragLen > totalLen) continue;
      let entry = this.entries.get(msgSeq);
      if (!entry || entry.totalLen !== totalLen || entry.msgType !== msgType) {
        entry = {
          msgType,
          msgSeq,
          totalLen,
          buf: Buffer.alloc(totalLen),
          seen: new Uint8Array(totalLen),
          receivedBytes: 0,
        };
        this.entries.set(msgSeq, entry);
      }
      fragData.copy(entry.buf, fragOffset);
      for (let i = fragOffset; i < fragOffset + fragLen; i += 1) {
        if (entry.seen[i] === 0) {
          entry.seen[i] = 1;
          entry.receivedBytes += 1;
        }
      }
      if (entry.receivedBytes >= entry.totalLen) {
        this.entries.delete(msgSeq);
        const canonical = buildCanonicalHandshake(entry.msgType, entry.msgSeq, entry.buf);
        completed.push({ msgType: entry.msgType, msgSeq: entry.msgSeq, body: entry.buf, canonical });
      }
    }
    return completed;
  }

  clear() {
    this.entries.clear();
  }
}

function parseExtensions(buf, offset) {
  const exts = new Map();
  if (offset + 2 > buf.length) return exts;
  const totalLen = buf.readUInt16BE(offset);
  let pos = offset + 2;
  const end = Math.min(buf.length, pos + totalLen);
  while (pos + 4 <= end) {
    const extType = buf.readUInt16BE(pos);
    const extLen = buf.readUInt16BE(pos + 2);
    pos += 4;
    if (pos + extLen > end) break;
    exts.set(extType, buf.subarray(pos, pos + extLen));
    pos += extLen;
  }
  return exts;
}

function encodeExtension(type, dataBuf) {
  const hdr = Buffer.alloc(4);
  hdr.writeUInt16BE(type, 0);
  hdr.writeUInt16BE(dataBuf.length, 2);
  return Buffer.concat([hdr, dataBuf]);
}

export class DtlsServerSession {
  constructor({
    cert,
    expectedRemoteFingerprint,
    sendPacket,
    onConnected = null,
    onData = null,
    onClose = null,
    onError = null,
  }) {
    this.cert = cert;
    this.expectedRemoteFingerprint = String(expectedRemoteFingerprint || "").trim().toUpperCase();
    this.sendPacket = sendPacket;
    this.onConnected = onConnected;
    this.onData = onData;
    this.onClose = onClose;
    this.onError = onError;

    this.state = "waiting_client_hello";
    this.closed = false;
    this.readEpoch = 0;
    this.writeEpoch = 0;
    this.writeSeqByEpoch = new Map([[0, 0], [1, 0]]);
    this.reassembler = new HandshakeReassembler();
    this.processedClientSeqs = new Set();

    this.clientRandom = null;
    this.serverRandom = randomBytes(32);
    this.useEms = false;
    this.useRenegotiationInfo = false;
    this.useEcPointFormats = false;
    this.selectedCurve = CURVE_SECP256R1;
    this.ecdh = null;
    this.x25519KeyPair = null;

    this.transcript = [];
    this.flight2Packets = [];
    this.flight4Packets = [];
    this.retransmitTimer = null;
    this.retransmitCount = 0;

    this.clientCert = null;
    this.keys = null;
    this.sessionHashForEms = null;
    this.transcriptBeforeCertVerify = null;
    this.gotClientCert = false;
    this.gotClientKeyExchange = false;
    this.gotCertVerify = false;
    this.gotClientCcs = false;

    this.maxReadSeqEpoch1 = -1;
    this.replayWindowEpoch1 = 0n;
  }

  _nextWriteSeq(epoch) {
    const seq = this.writeSeqByEpoch.get(epoch) || 0;
    this.writeSeqByEpoch.set(epoch, seq + 1);
    return seq;
  }

  _sendRaw(buf) {
    if (this.closed) return false;
    return Boolean(this.sendPacket?.(buf));
  }

  _checkReplayEpoch1(seq) {
    if (seq > this.maxReadSeqEpoch1) return true;
    const diff = this.maxReadSeqEpoch1 - seq;
    if (diff >= 64) return false;
    return ((this.replayWindowEpoch1 >> BigInt(diff)) & 1n) === 0n;
  }

  _markReplayEpoch1(seq) {
    if (seq > this.maxReadSeqEpoch1) {
      const shift = seq - this.maxReadSeqEpoch1;
      if (shift >= 64) this.replayWindowEpoch1 = 1n;
      else this.replayWindowEpoch1 = ((this.replayWindowEpoch1 << BigInt(shift)) | 1n) & ((1n << 64n) - 1n);
      this.maxReadSeqEpoch1 = seq;
    } else {
      const diff = this.maxReadSeqEpoch1 - seq;
      if (diff < 64) this.replayWindowEpoch1 |= 1n << BigInt(diff);
    }
  }

  _scheduleFlight2Retransmit() {
    if (this.retransmitTimer) clearTimeout(this.retransmitTimer);
    if (this.closed || this.state !== "waiting_flight3") return;
    const delayMs = Math.min(2400, 350 * Math.pow(2, this.retransmitCount));
    this.retransmitTimer = setTimeout(() => {
      this.retransmitTimer = null;
      if (this.closed || this.state !== "waiting_flight3") return;
      this.retransmitCount += 1;
      if (this.retransmitCount > 6) {
        this._fail(new Error("DTLS handshake timeout"));
        return;
      }
      for (const pkt of this.flight2Packets) {
        this._sendRaw(pkt);
      }
      this._scheduleFlight2Retransmit();
    }, delayMs);
    this.retransmitTimer.unref?.();
  }

  _stopRetransmit() {
    if (this.retransmitTimer) {
      clearTimeout(this.retransmitTimer);
      this.retransmitTimer = null;
    }
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = true;
    this._stopRetransmit();
    this.reassembler.clear();
    this.onError?.(err);
    this.onClose?.("dtls_error");
  }

  handlePacket(buf) {
    if (this.closed || !Buffer.isBuffer(buf) || buf.length < 13) return;
    let offset = 0;
    while (!this.closed && offset + 13 <= buf.length) {
      const contentType = buf[offset];
      const verMajor = buf[offset + 1];
      const verMinor = buf[offset + 2];
      const epoch = buf.readUInt16BE(offset + 3);
      const seq = readUInt48BE(buf, offset + 5);
      const len = buf.readUInt16BE(offset + 11);
      offset += 13;
      if (offset + len > buf.length) break;
      const payload = buf.subarray(offset, offset + len);
      offset += len;

      if (verMajor !== DTLS_VERSION_MAJOR || (verMinor !== DTLS_VERSION_MINOR && verMinor !== 0xff)) {
        continue;
      }

      if (epoch === 1) {
        if (!this.keys || !this.gotClientCcs) continue;
        if (!this._checkReplayEpoch1(seq)) continue;
        let plain;
        try {
          plain = decryptAes128GcmRecord({
            contentType,
            epoch,
            seq,
            payload,
            key: this.keys.clientWriteKey,
            iv: this.keys.clientWriteIV,
          });
        } catch {
          continue;
        }
        this._markReplayEpoch1(seq);
        this._handleDecryptedRecord(contentType, epoch, plain);
      } else if (epoch === 0) {
        this._handleDecryptedRecord(contentType, 0, payload);
      }
    }
  }

  _handleDecryptedRecord(contentType, epoch, payload) {
    if (contentType === CONTENT_APPLICATION_DATA) {
      if (this.state === "connected" && epoch === 1) {
        this.onData?.(payload);
      }
      return;
    }
    if (contentType === CONTENT_ALERT) {
      if (payload.length >= 2) {
        const level = payload[0];
        const desc = payload[1];
        if (desc === 0 || level === 2) {
          this.close("peer_alert");
        }
      }
      return;
    }
    if (contentType === CONTENT_CHANGE_CIPHER_SPEC) {
      if (payload.length >= 1 && payload[0] === 0x01) {
        this.gotClientCcs = true;
        this.readEpoch = 1;
      }
      return;
    }
    if (contentType === CONTENT_HANDSHAKE) {
      const msgs = this.reassembler.push(payload);
      for (const msg of msgs) {
        this._handleHandshakeMessage(msg, epoch);
      }
    }
  }

  _handleHandshakeMessage(msg, epoch) {
    if (this.closed) return;

    if (msg.msgType === HS_CLIENT_HELLO && epoch === 0) {
      if (this.state === "waiting_flight3") {
        for (const pkt of this.flight2Packets) this._sendRaw(pkt);
        return;
      }
      if (this.state !== "waiting_client_hello") return;
      this._processClientHello(msg);
      return;
    }

    if (this.state === "connected" && msg.msgType === HS_FINISHED && epoch === 1) {
      for (const pkt of this.flight4Packets) this._sendRaw(pkt);
      return;
    }

    if (this.state !== "waiting_flight3") return;
    if (this.processedClientSeqs.has(msg.msgSeq)) return;

    if (msg.msgType === HS_CERTIFICATE && epoch === 0) {
      this.processedClientSeqs.add(msg.msgSeq);
      this._processClientCertificate(msg);
      return;
    }
    if (msg.msgType === HS_CLIENT_KEY_EXCHANGE && epoch === 0) {
      this.processedClientSeqs.add(msg.msgSeq);
      this._processClientKeyExchange(msg);
      return;
    }
    if (msg.msgType === HS_CERTIFICATE_VERIFY && epoch === 0) {
      this.processedClientSeqs.add(msg.msgSeq);
      this._processCertificateVerify(msg);
      return;
    }
    if (msg.msgType === HS_FINISHED && epoch === 1) {
      this.processedClientSeqs.add(msg.msgSeq);
      this._processClientFinished(msg);
    }
  }

  _processClientHello(msg) {
    const body = msg.body;
    if (body.length < 38) {
      this._fail(new Error("Malformed DTLS ClientHello"));
      return;
    }
    let pos = 0;
    pos += 2; // client_version
    this.clientRandom = Buffer.from(body.subarray(pos, pos + 32));
    pos += 32;
    const sessIdLen = body[pos++];
    pos += sessIdLen;
    if (pos >= body.length) return this._fail(new Error("Truncated ClientHello cookie"));
    const cookieLen = body[pos++];
    pos += cookieLen;
    if (pos + 2 > body.length) return this._fail(new Error("Truncated ClientHello ciphers"));
    const cipherLen = body.readUInt16BE(pos);
    pos += 2;
    const ciphers = new Set();
    for (let i = 0; i + 1 < cipherLen && pos + i + 1 < body.length; i += 2) {
      ciphers.add(body.readUInt16BE(pos + i));
    }
    pos += cipherLen;
    if (!ciphers.has(CIPHER_ECDHE_ECDSA_AES_128_GCM_SHA256)) {
      this._fail(new Error("Client does not offer TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"));
      return;
    }
    if (pos >= body.length) return this._fail(new Error("Truncated ClientHello compression"));
    const compLen = body[pos++];
    pos += compLen;

    const exts = parseExtensions(body, pos);
    this.useEms = exts.has(EXT_EXTENDED_MASTER_SECRET);
    this.useRenegotiationInfo = exts.has(EXT_RENEGOTIATION_INFO) || ciphers.has(0x00ff);
    this.useEcPointFormats = exts.has(EXT_EC_POINT_FORMATS);

    let supportsX25519 = false;
    let supportsP256 = false;
    const groupsExt = exts.get(EXT_SUPPORTED_GROUPS);
    if (groupsExt && groupsExt.length >= 2) {
      const gLen = groupsExt.readUInt16BE(0);
      for (let i = 2; i + 1 < Math.min(groupsExt.length, 2 + gLen); i += 2) {
        const g = groupsExt.readUInt16BE(i);
        if (g === CURVE_X25519) supportsX25519 = true;
        if (g === CURVE_SECP256R1) supportsP256 = true;
      }
    }
    this.selectedCurve = supportsX25519 ? CURVE_X25519 : supportsP256 ? CURVE_SECP256R1 : CURVE_SECP256R1;

    this.processedClientSeqs.add(msg.msgSeq);
    this.transcript.push(msg.canonical);
    this._sendFlight2();
  }

  _sendFlight2() {
    const shExts = [];
    if (this.useRenegotiationInfo) {
      shExts.push(encodeExtension(EXT_RENEGOTIATION_INFO, Buffer.from([0x00])));
    }
    if (this.useEms) {
      shExts.push(encodeExtension(EXT_EXTENDED_MASTER_SECRET, Buffer.alloc(0)));
    }
    if (this.useEcPointFormats) {
      shExts.push(encodeExtension(EXT_EC_POINT_FORMATS, Buffer.from([0x01, 0x00])));
    }
    const shExtPayload = Buffer.concat(shExts);
    const shExtBlock = shExtPayload.length > 0
      ? Buffer.concat([Buffer.from([(shExtPayload.length >>> 8) & 0xff, shExtPayload.length & 0xff]), shExtPayload])
      : Buffer.alloc(0);

    const serverHelloBody = Buffer.concat([
      Buffer.from([DTLS_VERSION_MAJOR, DTLS_VERSION_MINOR]),
      this.serverRandom,
      Buffer.from([0x00]), // session_id len 0
      Buffer.from([(CIPHER_ECDHE_ECDSA_AES_128_GCM_SHA256 >>> 8) & 0xff, CIPHER_ECDHE_ECDSA_AES_128_GCM_SHA256 & 0xff]),
      Buffer.from([0x00]), // compression null
      shExtBlock,
    ]);

    const certDer = this.cert.certDer;
    const certLen3 = Buffer.alloc(3);
    writeUInt24BE(certLen3, certDer.length, 0);
    const certListLen3 = Buffer.alloc(3);
    writeUInt24BE(certListLen3, certDer.length + 3, 0);
    const certBody = Buffer.concat([certListLen3, certLen3, certDer]);

    let pubKeyRaw;
    if (this.selectedCurve === CURVE_X25519) {
      this.x25519KeyPair = generateKeyPairSync("x25519");
      const spki = this.x25519KeyPair.publicKey.export({ type: "spki", format: "der" });
      pubKeyRaw = spki.subarray(spki.length - 32);
    } else {
      this.ecdh = createECDH("prime256v1");
      this.ecdh.generateKeys();
      pubKeyRaw = this.ecdh.getPublicKey();
    }

    const ecParams = Buffer.concat([
      Buffer.from([0x03, (this.selectedCurve >>> 8) & 0xff, this.selectedCurve & 0xff, pubKeyRaw.length]),
      pubKeyRaw,
    ]);
    const sigData = Buffer.concat([this.clientRandom, this.serverRandom, ecParams]);
    const sigBytes = cryptoSign("sha256", sigData, this.cert.privateKey);
    const sigHdr = Buffer.alloc(4);
    sigHdr[0] = 0x04; // SHA256
    sigHdr[1] = 0x03; // ECDSA
    sigHdr.writeUInt16BE(sigBytes.length, 2);
    const skeBody = Buffer.concat([ecParams, sigHdr, sigBytes]);

    const certReqBody = Buffer.from([
      0x02, 0x01, 0x40, // cert_types: rsa_sign(1), ecdsa_sign(64)
      0x00, 0x0c, // 6 signature algorithms
      0x04, 0x03,
      0x05, 0x03,
      0x04, 0x01,
      0x05, 0x01,
      0x08, 0x04,
      0x08, 0x05,
      0x00, 0x00, // empty CA list
    ]);

    const shdBody = Buffer.alloc(0);

    const flightMsgs = [
      { type: HS_SERVER_HELLO, seq: 0, body: serverHelloBody },
      { type: HS_CERTIFICATE, seq: 1, body: certBody },
      { type: HS_SERVER_KEY_EXCHANGE, seq: 2, body: skeBody },
      { type: HS_CERTIFICATE_REQUEST, seq: 3, body: certReqBody },
      { type: HS_SERVER_HELLO_DONE, seq: 4, body: shdBody },
    ];

    this.flight2Packets = [];
    for (const m of flightMsgs) {
      this.transcript.push(buildCanonicalHandshake(m.type, m.seq, m.body));
      const frags = fragmentHandshake(m.type, m.seq, m.body, 1080);
      for (const frag of frags) {
        const pkt = buildDtlsRecord(CONTENT_HANDSHAKE, 0, this._nextWriteSeq(0), frag);
        this.flight2Packets.push(pkt);
        this._sendRaw(pkt);
      }
    }

    this.state = "waiting_flight3";
    this.retransmitCount = 0;
    this._scheduleFlight2Retransmit();
  }

  _processClientCertificate(msg) {
    const body = msg.body;
    if (body.length < 6) {
      this._fail(new Error("Client sent empty DTLS certificate"));
      return;
    }
    const listLen = readUInt24BE(body, 0);
    if (listLen < 3 || 3 + listLen > body.length) {
      this._fail(new Error("Malformed client certificate list"));
      return;
    }
    const certLen = readUInt24BE(body, 3);
    if (certLen <= 0 || 6 + certLen > body.length) {
      this._fail(new Error("Malformed client leaf certificate"));
      return;
    }
    const leafDer = body.subarray(6, 6 + certLen);
    const actualFp = computeCertFingerprintSha256(leafDer);
    if (this.expectedRemoteFingerprint && actualFp !== this.expectedRemoteFingerprint) {
      this._fail(new Error("DTLS client certificate fingerprint mismatch"));
      return;
    }
    try {
      this.clientCert = new X509Certificate(leafDer);
    } catch (err) {
      this._fail(new Error(`Invalid client X.509 certificate: ${err.message}`));
      return;
    }
    this.gotClientCert = true;
    this.transcript.push(msg.canonical);
  }

  _processClientKeyExchange(msg) {
    const body = msg.body;
    if (body.length < 2) {
      this._fail(new Error("Malformed ClientKeyExchange"));
      return;
    }
    const keyLen = body[0];
    if (1 + keyLen > body.length) {
      this._fail(new Error("Truncated ClientKeyExchange public key"));
      return;
    }
    const clientPubRaw = body.subarray(1, 1 + keyLen);
    let preMasterSecret;
    try {
      if (this.selectedCurve === CURVE_X25519) {
        if (clientPubRaw.length !== 32) {
          throw new Error("Invalid X25519 public key length");
        }
        const peerPubKey = createPublicKey({
          key: Buffer.concat([X25519_SPKI_PREFIX, clientPubRaw]),
          format: "der",
          type: "spki",
        });
        preMasterSecret = diffieHellman({
          privateKey: this.x25519KeyPair.privateKey,
          publicKey: peerPubKey,
        });
      } else {
        preMasterSecret = this.ecdh.computeSecret(clientPubRaw);
      }
    } catch (err) {
      this._fail(new Error(`ECDHE key agreement failed: ${err.message}`));
      return;
    }

    this.transcript.push(msg.canonical);
    this.transcriptBeforeCertVerify = Buffer.concat(this.transcript);
    this.sessionHashForEms = createHash("sha256").update(this.transcriptBeforeCertVerify).digest();
    this.keys = deriveKeys({
      preMasterSecret,
      clientRandom: this.clientRandom,
      serverRandom: this.serverRandom,
      useEms: this.useEms,
      sessionHash: this.sessionHashForEms,
    });
    this.gotClientKeyExchange = true;
  }

  _processCertificateVerify(msg) {
    if (!this.clientCert || !this.transcriptBeforeCertVerify) {
      this._fail(new Error("CertificateVerify received before ClientCertificate/ClientKeyExchange"));
      return;
    }
    const body = msg.body;
    if (body.length < 4) {
      this._fail(new Error("Malformed CertificateVerify"));
      return;
    }
    const sigAlg = body.readUInt16BE(0);
    const sigLen = body.readUInt16BE(2);
    if (4 + sigLen > body.length) {
      this._fail(new Error("Truncated CertificateVerify signature"));
      return;
    }
    const sig = body.subarray(4, 4 + sigLen);
    let ok = false;
    try {
      ok = verifyTls12Signature(sigAlg, this.transcriptBeforeCertVerify, this.clientCert.publicKey, sig);
    } catch {
      ok = false;
    }
    if (!ok) {
      this._fail(new Error("DTLS CertificateVerify signature verification failed"));
      return;
    }
    this.gotCertVerify = true;
    this.transcript.push(msg.canonical);
  }

  _processClientFinished(msg) {
    if (!this.keys || !this.gotClientCert || !this.gotClientKeyExchange || !this.gotCertVerify) {
      this._fail(new Error("DTLS Finished received before required client authentication"));
      return;
    }
    if (msg.body.length !== 12) {
      this._fail(new Error("Malformed client Finished verify_data"));
      return;
    }
    const transcriptHash = createHash("sha256").update(Buffer.concat(this.transcript)).digest();
    const expectedVerifyData = prfSha256(this.keys.masterSecret, "client finished", transcriptHash, 12);
    if (!timingSafeEqual(msg.body, expectedVerifyData)) {
      this._fail(new Error("DTLS client Finished verify_data mismatch"));
      return;
    }
    this.transcript.push(msg.canonical);
    this._stopRetransmit();
    this._sendFlight4();
  }

  _sendFlight4() {
    const ccsRecord = buildDtlsRecord(CONTENT_CHANGE_CIPHER_SPEC, 0, this._nextWriteSeq(0), Buffer.from([0x01]));
    this.writeEpoch = 1;

    const fullHash = createHash("sha256").update(Buffer.concat(this.transcript)).digest();
    const serverVerifyData = prfSha256(this.keys.masterSecret, "server finished", fullHash, 12);
    const finishedMsg = buildCanonicalHandshake(HS_FINISHED, 5, serverVerifyData);
    const encFinished = encryptAes128GcmRecord({
      contentType: CONTENT_HANDSHAKE,
      epoch: 1,
      seq: this._nextWriteSeq(1),
      plaintext: finishedMsg,
      key: this.keys.serverWriteKey,
      iv: this.keys.serverWriteIV,
    });

    this.flight4Packets = [ccsRecord, encFinished];
    this._sendRaw(ccsRecord);
    this._sendRaw(encFinished);

    this.state = "connected";
    this.onConnected?.();
  }

  sendApplicationData(buf) {
    if (this.closed || this.state !== "connected" || !this.keys) return false;
    const plain = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
    const pkt = encryptAes128GcmRecord({
      contentType: CONTENT_APPLICATION_DATA,
      epoch: 1,
      seq: this._nextWriteSeq(1),
      plaintext: plain,
      key: this.keys.serverWriteKey,
      iv: this.keys.serverWriteIV,
    });
    return this._sendRaw(pkt);
  }

  close(reason = "closed") {
    if (this.closed) return;
    if (this.state === "connected" && this.keys) {
      try {
        const alertPkt = encryptAes128GcmRecord({
          contentType: CONTENT_ALERT,
          epoch: 1,
          seq: this._nextWriteSeq(1),
          plaintext: Buffer.from([0x01, 0x00]),
          key: this.keys.serverWriteKey,
          iv: this.keys.serverWriteIV,
        });
        this._sendRaw(alertPkt);
      } catch {}
    }
    this.closed = true;
    this._stopRetransmit();
    this.reassembler.clear();
    this.onClose?.(reason);
  }
}

export class DtlsClientSession {
  constructor({
    cert,
    expectedRemoteFingerprint,
    sendPacket,
    onConnected = null,
    onData = null,
    onClose = null,
    onError = null,
  }) {
    this.cert = cert;
    this.expectedRemoteFingerprint = String(expectedRemoteFingerprint || "").trim().toUpperCase();
    this.sendPacket = sendPacket;
    this.onConnected = onConnected;
    this.onData = onData;
    this.onClose = onClose;
    this.onError = onError;

    this.state = "idle";
    this.closed = false;
    this.writeEpoch = 0;
    this.writeSeqByEpoch = new Map([[0, 0], [1, 0]]);
    this.reassembler = new HandshakeReassembler();
    this.processedServerSeqs = new Set();

    this.clientRandom = randomBytes(32);
    this.serverRandom = null;
    this.useEms = false;
    this.serverCurve = CURVE_SECP256R1;
    this.serverPubKeyRaw = null;
    this.serverCert = null;
    this.transcript = [];
    this.keys = null;
    this.gotServerCcs = false;
  }

  _nextWriteSeq(epoch) {
    const seq = this.writeSeqByEpoch.get(epoch) || 0;
    this.writeSeqByEpoch.set(epoch, seq + 1);
    return seq;
  }

  start() {
    if (this.closed || this.state !== "idle") return;
    const exts = Buffer.concat([
      encodeExtension(EXT_RENEGOTIATION_INFO, Buffer.from([0x00])),
      encodeExtension(EXT_EXTENDED_MASTER_SECRET, Buffer.alloc(0)),
      encodeExtension(EXT_SUPPORTED_GROUPS, Buffer.from([0x00, 0x04, 0x00, 0x1d, 0x00, 0x17])),
      encodeExtension(EXT_EC_POINT_FORMATS, Buffer.from([0x01, 0x00])),
      encodeExtension(EXT_SIGNATURE_ALGORITHMS, Buffer.from([0x00, 0x04, 0x04, 0x03, 0x04, 0x01])),
    ]);
    const body = Buffer.concat([
      Buffer.from([DTLS_VERSION_MAJOR, DTLS_VERSION_MINOR]),
      this.clientRandom,
      Buffer.from([0x00]), // session_id
      Buffer.from([0x00]), // cookie
      Buffer.from([0x00, 0x02, 0xc0, 0x2b]), // cipher suite
      Buffer.from([0x01, 0x00]), // compression
      Buffer.from([(exts.length >>> 8) & 0xff, exts.length & 0xff]),
      exts,
    ]);
    const canonical = buildCanonicalHandshake(HS_CLIENT_HELLO, 0, body);
    this.transcript.push(canonical);
    this.state = "waiting_flight2";
    const pkt = buildDtlsRecord(CONTENT_HANDSHAKE, 0, this._nextWriteSeq(0), canonical);
    this.sendPacket?.(pkt);
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = true;
    this.reassembler.clear();
    this.onError?.(err);
    this.onClose?.("dtls_client_error");
  }

  handlePacket(buf) {
    if (this.closed || !Buffer.isBuffer(buf) || buf.length < 13) return;
    let offset = 0;
    while (!this.closed && offset + 13 <= buf.length) {
      const contentType = buf[offset];
      const epoch = buf.readUInt16BE(offset + 3);
      const seq = readUInt48BE(buf, offset + 5);
      const len = buf.readUInt16BE(offset + 11);
      offset += 13;
      if (offset + len > buf.length) break;
      const payload = buf.subarray(offset, offset + len);
      offset += len;

      if (epoch === 1) {
        if (!this.keys || !this.gotServerCcs) continue;
        let plain;
        try {
          plain = decryptAes128GcmRecord({
            contentType,
            epoch,
            seq,
            payload,
            key: this.keys.serverWriteKey,
            iv: this.keys.serverWriteIV,
          });
        } catch {
          continue;
        }
        if (contentType === CONTENT_APPLICATION_DATA && this.state === "connected") {
          this.onData?.(plain);
        } else if (contentType === CONTENT_HANDSHAKE) {
          for (const m of this.reassembler.push(plain)) this._handleHandshake(m, 1);
        } else if (contentType === CONTENT_ALERT) {
          this.close("peer_alert");
        }
      } else if (epoch === 0) {
        if (contentType === CONTENT_CHANGE_CIPHER_SPEC) {
          this.gotServerCcs = true;
        } else if (contentType === CONTENT_HANDSHAKE) {
          for (const m of this.reassembler.push(payload)) this._handleHandshake(m, 0);
        }
      }
    }
  }

  _handleHandshake(msg, epoch) {
    if (this.processedServerSeqs.has(msg.msgSeq)) return;
    this.processedServerSeqs.add(msg.msgSeq);

    if (msg.msgType === HS_SERVER_HELLO && epoch === 0) {
      this.serverRandom = Buffer.from(msg.body.subarray(2, 34));
      const sidLen = msg.body[34];
      const exts = parseExtensions(msg.body, 35 + sidLen + 3);
      this.useEms = exts.has(EXT_EXTENDED_MASTER_SECRET);
      this.transcript.push(msg.canonical);
      return;
    }
    if (msg.msgType === HS_CERTIFICATE && epoch === 0) {
      const certLen = readUInt24BE(msg.body, 3);
      const leafDer = msg.body.subarray(6, 6 + certLen);
      const fp = computeCertFingerprintSha256(leafDer);
      if (this.expectedRemoteFingerprint && fp !== this.expectedRemoteFingerprint) {
        this._fail(new Error("Server DTLS certificate fingerprint mismatch"));
        return;
      }
      this.serverCert = new X509Certificate(leafDer);
      this.transcript.push(msg.canonical);
      return;
    }
    if (msg.msgType === HS_SERVER_KEY_EXCHANGE && epoch === 0) {
      this.serverCurve = msg.body.readUInt16BE(1);
      const pubLen = msg.body[3];
      this.serverPubKeyRaw = Buffer.from(msg.body.subarray(4, 4 + pubLen));
      this.transcript.push(msg.canonical);
      return;
    }
    if (msg.msgType === HS_CERTIFICATE_REQUEST && epoch === 0) {
      this.transcript.push(msg.canonical);
      return;
    }
    if (msg.msgType === HS_SERVER_HELLO_DONE && epoch === 0) {
      this.transcript.push(msg.canonical);
      this._sendFlight3();
      return;
    }
    if (msg.msgType === HS_FINISHED && epoch === 1) {
      const hash = createHash("sha256").update(Buffer.concat(this.transcript)).digest();
      const expected = prfSha256(this.keys.masterSecret, "server finished", hash, 12);
      if (!timingSafeEqual(msg.body, expected)) {
        this._fail(new Error("Server Finished verify_data mismatch"));
        return;
      }
      this.state = "connected";
      this.onConnected?.();
    }
  }

  _sendFlight3() {
    const certDer = this.cert.certDer;
    const cLen = Buffer.alloc(3);
    writeUInt24BE(cLen, certDer.length, 0);
    const listLen = Buffer.alloc(3);
    writeUInt24BE(listLen, certDer.length + 3, 0);
    const certMsg = buildCanonicalHandshake(HS_CERTIFICATE, 1, Buffer.concat([listLen, cLen, certDer]));

    let clientPubRaw;
    let preMasterSecret;
    if (this.serverCurve === CURVE_X25519) {
      const kp = generateKeyPairSync("x25519");
      const spki = kp.publicKey.export({ type: "spki", format: "der" });
      clientPubRaw = spki.subarray(spki.length - 32);
      const srvPub = createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, this.serverPubKeyRaw]),
        format: "der",
        type: "spki",
      });
      preMasterSecret = diffieHellman({ privateKey: kp.privateKey, publicKey: srvPub });
    } else {
      const ecdh = createECDH("prime256v1");
      ecdh.generateKeys();
      clientPubRaw = ecdh.getPublicKey();
      preMasterSecret = ecdh.computeSecret(this.serverPubKeyRaw);
    }
    const ckeMsg = buildCanonicalHandshake(HS_CLIENT_KEY_EXCHANGE, 2, Buffer.concat([Buffer.from([clientPubRaw.length]), clientPubRaw]));

    this.transcript.push(certMsg, ckeMsg);
    const preCvTranscript = Buffer.concat(this.transcript);
    const sessionHash = createHash("sha256").update(preCvTranscript).digest();
    this.keys = deriveKeys({
      preMasterSecret,
      clientRandom: this.clientRandom,
      serverRandom: this.serverRandom,
      useEms: this.useEms,
      sessionHash,
    });

    const cvSig = cryptoSign("sha256", preCvTranscript, this.cert.privateKey);
    const cvHdr = Buffer.alloc(4);
    cvHdr[0] = 0x04;
    cvHdr[1] = 0x03;
    cvHdr.writeUInt16BE(cvSig.length, 2);
    const cvMsg = buildCanonicalHandshake(HS_CERTIFICATE_VERIFY, 3, Buffer.concat([cvHdr, cvSig]));
    this.transcript.push(cvMsg);

    const finHash = createHash("sha256").update(Buffer.concat(this.transcript)).digest();
    const verifyData = prfSha256(this.keys.masterSecret, "client finished", finHash, 12);
    const finMsg = buildCanonicalHandshake(HS_FINISHED, 4, verifyData);
    this.transcript.push(finMsg);

    this.sendPacket?.(buildDtlsRecord(CONTENT_HANDSHAKE, 0, this._nextWriteSeq(0), certMsg));
    this.sendPacket?.(buildDtlsRecord(CONTENT_HANDSHAKE, 0, this._nextWriteSeq(0), ckeMsg));
    this.sendPacket?.(buildDtlsRecord(CONTENT_HANDSHAKE, 0, this._nextWriteSeq(0), cvMsg));
    this.sendPacket?.(buildDtlsRecord(CONTENT_CHANGE_CIPHER_SPEC, 0, this._nextWriteSeq(0), Buffer.from([0x01])));
    this.writeEpoch = 1;
    this.sendPacket?.(
      encryptAes128GcmRecord({
        contentType: CONTENT_HANDSHAKE,
        epoch: 1,
        seq: this._nextWriteSeq(1),
        plaintext: finMsg,
        key: this.keys.clientWriteKey,
        iv: this.keys.clientWriteIV,
      })
    );
    this.state = "waiting_flight4";
  }

  sendApplicationData(buf) {
    if (this.closed || this.state !== "connected" || !this.keys) return false;
    const plain = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
    const pkt = encryptAes128GcmRecord({
      contentType: CONTENT_APPLICATION_DATA,
      epoch: 1,
      seq: this._nextWriteSeq(1),
      plaintext: plain,
      key: this.keys.clientWriteKey,
      iv: this.keys.clientWriteIV,
    });
    return Boolean(this.sendPacket?.(pkt));
  }

  close(reason = "closed") {
    if (this.closed) return;
    this.closed = true;
    this.reassembler.clear();
    this.onClose?.(reason);
  }
}
