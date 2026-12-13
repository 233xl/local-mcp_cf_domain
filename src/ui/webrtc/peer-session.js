import { randomBytes, randomUUID } from "node:crypto";
import { DtlsServerSession, generateSelfSignedDtlsCert } from "./dtls.js";
import { SctpAssociation } from "./sctp.js";
import { buildLocalSdpAnswer, formatIceCandidateString, parseIceCandidateString, parseRemoteSdpOffer } from "./sdp.js";
import { DEFAULT_STUN_SERVERS, IceAgent } from "./stun-ice.js";

const CERT_MAX_AGE_MS = 15 * 24 * 3600 * 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 12_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;

export const DEFAULT_BROWSER_ICE_SERVERS = Object.freeze([
  { urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
]);

function randomIceToken(byteLen) {
  return randomBytes(byteLen).toString("base64url").replace(/[^A-Za-z0-9]/g, "a");
}

export class WebRtcDataChannelPeer {
  constructor({
    peerId = randomUUID(),
    clientId = "",
    cert,
    stunServers = DEFAULT_STUN_SERVERS,
    enableIpv6 = true,
    enableStun = true,
    stunTimeoutMs = 1500,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    onLocalCandidate = null,
    onOpen = null,
    onMessage = null,
    onRouteChange = null,
    onClose = null,
  }) {
    this.peerId = peerId;
    this.clientId = String(clientId || "");
    this.cert = cert;
    this.stunServers = stunServers;
    this.enableIpv6 = enableIpv6;
    this.enableStun = enableStun;
    this.stunTimeoutMs = stunTimeoutMs;
    this.handshakeTimeoutMs = Math.max(1000, Number(handshakeTimeoutMs) || DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(5000, Number(idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS);

    this.onLocalCandidate = onLocalCandidate;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onRouteChange = onRouteChange;
    this.onClose = onClose;

    this.localUfrag = randomIceToken(6);
    this.localPwd = randomIceToken(20);
    this.state = "new";
    this.closed = false;
    this.channelStreamId = null;
    this.channelLabel = "";
    this.routeKind = "p2p";
    this.pairInfo = null;
    this.bytesSent = 0;
    this.bytesReceived = 0;
    this.lastActivityAt = Date.now();
    this.createdAt = Date.now();

    this.ice = null;
    this.dtls = null;
    this.sctp = null;
    this.handshakeTimer = null;
    this.idleTimer = null;
  }

  async acceptOffer(sdpOffer) {
    if (this.closed) {
      throw new Error("Peer already closed");
    }
    const parsed = parseRemoteSdpOffer(sdpOffer);
    this.state = "connecting";

    this.ice = new IceAgent({
      localUfrag: this.localUfrag,
      localPwd: this.localPwd,
      remoteUfrag: parsed.iceUfrag,
      remotePwd: parsed.icePwd,
      stunServers: this.stunServers,
      enableIpv6: this.enableIpv6,
      enableStun: this.enableStun,
      stunTimeoutMs: this.stunTimeoutMs,
      onCandidate: (cand) => {
        if (this.closed) return;
        const line = formatIceCandidateString(cand);
        if (line) {
          this.onLocalCandidate?.({ peerId: this.peerId, candidate: line, raw: cand });
        }
      },
      onSelected: (pairInfo) => {
        if (this.closed || !pairInfo) return;
        const prevRoute = this.routeKind;
        this.pairInfo = pairInfo;
        this.routeKind = pairInfo.routeKind || "p2p";
        if (this.state === "open" && prevRoute !== this.routeKind) {
          this.onRouteChange?.(this.getPairSummary());
        }
      },
      onDtlsPacket: (pkt) => {
        if (this.closed) return;
        this.lastActivityAt = Date.now();
        this.dtls?.handlePacket(pkt);
      },
    });

    this.dtls = new DtlsServerSession({
      cert: this.cert,
      expectedRemoteFingerprint: parsed.fingerprintSha256,
      sendPacket: (pkt) => this.ice?.sendDtlsPacket(pkt) ?? false,
      onConnected: () => {
        if (this.closed) return;
        this.lastActivityAt = Date.now();
      },
      onData: (plain) => {
        if (this.closed) return;
        this.lastActivityAt = Date.now();
        this.sctp?.handlePacket(plain);
      },
      onClose: (reason) => {
        this.close(reason || "dtls_closed");
      },
      onError: () => {
        this.close("dtls_error");
      },
    });

    this.sctp = new SctpAssociation({
      localPort: parsed.sctpPort || 5000,
      remotePort: parsed.sctpPort || 5000,
      sendPacket: (pkt) => this.dtls?.sendApplicationData(pkt) ?? false,
      onChannelOpen: (ch) => {
        if (this.closed) return;
        if (this.channelStreamId === null) {
          this.channelStreamId = ch.streamId;
          this.channelLabel = ch.label || "lmcp";
          this.state = "open";
          this._clearHandshakeTimer();
          this._armIdleWatchdog();
          const selected = this.ice?.getSelectedPairInfo();
          if (selected) {
            this.pairInfo = selected;
            this.routeKind = selected.routeKind || "p2p";
          }
          this.onOpen?.({
            peerId: this.peerId,
            streamId: this.channelStreamId,
            label: this.channelLabel,
            routeKind: this.routeKind,
            pair: this.getPairSummary(),
          });
        }
      },
      onMessage: ({ streamId, data, isBinary }) => {
        if (this.closed) return;
        this.lastActivityAt = Date.now();
        if (this.channelStreamId === null) {
          this.channelStreamId = streamId;
          this.state = "open";
          this._clearHandshakeTimer();
          this._armIdleWatchdog();
        }
        const byteLen = isBinary ? data.length : Buffer.byteLength(String(data || ""), "utf8");
        this.bytesReceived += byteLen;
        this.onMessage?.({ peerId: this.peerId, streamId, data, isBinary });
      },
      onClose: (reason) => {
        this.close(reason || "sctp_closed");
      },
    });

    const localCandidates = await this.ice.start();
    for (const c of parsed.candidates) {
      this.ice.addRemoteCandidate(c);
    }

    this._armHandshakeTimer();

    const answerSdp = buildLocalSdpAnswer({
      sessionId: String(Date.now()),
      mid: parsed.mid || "0",
      iceUfrag: this.localUfrag,
      icePwd: this.localPwd,
      fingerprintSha256: this.cert.fingerprintSha256,
      setup: "passive",
      sctpPort: parsed.sctpPort || 5000,
      maxMessageSize: Math.min(262144, parsed.maxMessageSize || 262144),
      candidates: localCandidates,
    });

    return {
      peerId: this.peerId,
      sdp: answerSdp,
      candidates: localCandidates.map((c) => formatIceCandidateString(c)).filter(Boolean),
    };
  }

  addRemoteCandidate(candidateStr) {
    if (this.closed || !this.ice) return false;
    const parsed = typeof candidateStr === "string" ? parseIceCandidateString(candidateStr) : candidateStr;
    if (!parsed) return false;
    this.ice.addRemoteCandidate(parsed);
    return true;
  }

  isOpen() {
    return !this.closed && this.state === "open" && this.channelStreamId !== null;
  }

  sendText(text) {
    if (!this.isOpen() || !this.sctp) return false;
    const str = String(text ?? "");
    const ok = this.sctp.sendString(this.channelStreamId, str);
    if (ok) {
      this.bytesSent += Buffer.byteLength(str, "utf8");
    }
    return ok;
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  getPairSummary() {
    const info = this.ice?.getSelectedPairInfo() || this.pairInfo;
    if (!info) {
      return {
        routeKind: this.routeKind,
        localType: "host",
        remoteType: "host",
        localIp: "",
        remoteIp: "",
        family: 4,
      };
    }
    return {
      routeKind: info.routeKind || this.routeKind,
      localType: info.localType || "host",
      remoteType: info.remoteType || "host",
      localIp: info.localIp || "",
      remoteIp: info.remoteIp || "",
      family: info.family || 4,
    };
  }

  _armHandshakeTimer() {
    this._clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (!this.closed && this.state !== "open") {
        this.close("handshake_timeout");
      }
    }, this.handshakeTimeoutMs);
    this.handshakeTimer.unref?.();
  }

  _clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  _armIdleWatchdog() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    const checkEvery = Math.max(2000, Math.min(10_000, Math.floor(this.idleTimeoutMs / 3)));
    this.idleTimer = setInterval(() => {
      if (this.closed) return;
      if (Date.now() - this.lastActivityAt >= this.idleTimeoutMs) {
        this.close("idle_timeout");
      }
    }, checkEvery);
    this.idleTimer.unref?.();
  }

  close(reason = "closed") {
    if (this.closed) return;
    this.closed = true;
    this.state = "closed";
    this._clearHandshakeTimer();
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    try {
      this.sctp?.close(reason);
    } catch {}
    try {
      this.dtls?.close(reason);
    } catch {}
    try {
      this.ice?.close({ immediate: reason === "server_shutdown" });
    } catch {}
    this.sctp = null;
    this.dtls = null;
    this.ice = null;
    this.onClose?.(reason);
  }
}

export class WebRtcPeerManager {
  constructor({
    maxPeersPerClient = 2,
    maxTotalPeers = 32,
    stunServers = DEFAULT_STUN_SERVERS,
    enableIpv6 = true,
    enableStun = true,
    stunTimeoutMs = 1500,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  } = {}) {
    this.maxPeersPerClient = Math.max(1, Number(maxPeersPerClient) || 2);
    this.maxTotalPeers = Math.max(1, Number(maxTotalPeers) || 32);
    this.stunServers = stunServers;
    this.enableIpv6 = enableIpv6;
    this.enableStun = enableStun;
    this.stunTimeoutMs = stunTimeoutMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;

    this.cert = null;
    this.peers = new Map();
    this.peersByClient = new Map();
  }

  _getCert() {
    if (!this.cert || Date.now() - this.cert.createdAt > CERT_MAX_AGE_MS) {
      this.cert = generateSelfSignedDtlsCert({ commonName: "localmcp", validDays: 30 });
    }
    return this.cert;
  }

  createPeer({
    clientId,
    replaceExisting = true,
    onLocalCandidate = null,
    onOpen = null,
    onMessage = null,
    onRouteChange = null,
    onClose = null,
  } = {}) {
    const cid = String(clientId || "").trim() || randomUUID();
    const existingSet = this.peersByClient.get(cid);
    if (replaceExisting && existingSet && existingSet.size >= this.maxPeersPerClient) {
      const oldest = existingSet.values().next().value;
      if (oldest) {
        this.closePeer(oldest.peerId, "replaced");
      }
    }
    const currentClientSet = this.peersByClient.get(cid);
    if (currentClientSet && currentClientSet.size >= this.maxPeersPerClient) {
      const err = new Error("Too many concurrent WebRTC connections for this session");
      err.statusCode = 429;
      throw err;
    }
    if (this.peers.size >= this.maxTotalPeers) {
      const err = new Error("Server WebRTC peer limit reached");
      err.statusCode = 429;
      throw err;
    }

    const peer = new WebRtcDataChannelPeer({
      clientId: cid,
      cert: this._getCert(),
      stunServers: this.stunServers,
      enableIpv6: this.enableIpv6,
      enableStun: this.enableStun,
      stunTimeoutMs: this.stunTimeoutMs,
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      idleTimeoutMs: this.idleTimeoutMs,
      onLocalCandidate,
      onOpen,
      onMessage,
      onRouteChange,
      onClose: (reason) => {
        this._unregisterPeer(peer);
        onClose?.(reason, peer);
      },
    });

    this.peers.set(peer.peerId, peer);
    let set = this.peersByClient.get(cid);
    if (!set) {
      set = new Set();
      this.peersByClient.set(cid, set);
    }
    set.add(peer);
    return peer;
  }

  _unregisterPeer(peer) {
    if (!peer) return;
    this.peers.delete(peer.peerId);
    const set = this.peersByClient.get(peer.clientId);
    if (set) {
      set.delete(peer);
      if (set.size === 0) {
        this.peersByClient.delete(peer.clientId);
      }
    }
  }

  getPeer(peerId) {
    return this.peers.get(String(peerId || "").trim()) || null;
  }

  closePeer(peerId, reason = "closed") {
    const peer = this.getPeer(peerId);
    if (!peer) return false;
    peer.close(reason);
    return true;
  }

  closeClientPeers(clientId, reason = "client_closed") {
    const set = this.peersByClient.get(String(clientId || "").trim());
    if (!set) return;
    for (const peer of Array.from(set)) {
      peer.close(reason);
    }
  }

  getActiveCount() {
    return this.peers.size;
  }

  getOpenCount() {
    let n = 0;
    for (const p of this.peers.values()) {
      if (p.isOpen()) n += 1;
    }
    return n;
  }

  closeAll(reason = "server_shutdown") {
    for (const peer of Array.from(this.peers.values())) {
      peer.close(reason);
    }
    this.peers.clear();
    this.peersByClient.clear();
  }
}
