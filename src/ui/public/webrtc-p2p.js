const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8000;
const DEFAULT_PING_TIMEOUT_MS = 3000;
const DEFAULT_RPC_TIMEOUT_MS = 4500;
const RETRY_DELAYS_MS = [4500, 12000, 28000];

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function normalizeIp(raw) {
  const s = String(raw || "").trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (!s) return "";
  if (s.toLowerCase().startsWith("::ffff:")) return s.slice(7);
  return s;
}

function isPrivateOrLocalIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const [a, b] = ip.split(".").map((n) => Number(n));
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return (
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  );
}

async function readBrowserSelectedPair(pc) {
  if (!pc || typeof pc.getStats !== "function") return null;
  try {
    const stats = await pc.getStats();
    let activePair = null;
    let transportSelectedId = "";
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        transportSelectedId = report.selectedCandidatePairId;
      }
    });
    if (transportSelectedId) {
      activePair = stats.get(transportSelectedId) || null;
    }
    if (!activePair) {
      stats.forEach((report) => {
        if (report.type === "candidate-pair" && (report.nominated || report.state === "succeeded")) {
          if (!activePair || report.nominated) activePair = report;
        }
      });
    }
    if (!activePair) return null;
    const loc = stats.get(activePair.localCandidateId) || null;
    const rem = stats.get(activePair.remoteCandidateId) || null;
    return {
      localType: String(loc?.candidateType || ""),
      remoteType: String(rem?.candidateType || ""),
      localIp: normalizeIp(loc?.address || loc?.ip || ""),
      remoteIp: normalizeIp(rem?.address || rem?.ip || ""),
      rttMs:
        typeof activePair.currentRoundTripTime === "number" && Number.isFinite(activePair.currentRoundTripTime)
          ? Math.max(1, Math.round(activePair.currentRoundTripTime * 1000))
          : null,
    };
  } catch {
    return null;
  }
}

export function resolveFinalRouteKind(serverRouteKind, browserPair, serverPair) {
  const srvKind = serverRouteKind === "lan" ? "lan" : serverRouteKind === "p2p" ? "p2p" : "";
  const remIp = normalizeIp(serverPair?.remoteIp || browserPair?.remoteIp || "");
  const locIp = normalizeIp(serverPair?.localIp || browserPair?.localIp || "");
  if (
    (browserPair?.localType === "srflx" || browserPair?.remoteType === "srflx") &&
    remIp &&
    !isPrivateOrLocalIp(remIp)
  ) {
    return "p2p";
  }
  if (srvKind) return srvKind;
  if (remIp && isPrivateOrLocalIp(remIp) && (!locIp || isPrivateOrLocalIp(locIp))) {
    return "lan";
  }
  return "p2p";
}

export function createBrowserWebRtcP2pClient({
  sendSignal,
  canUpgrade = () => true,
  onActivated = null,
  onRouteChanged = null,
  onDowngraded = null,
  onMessage = null,
  onStateChange = null,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
} = {}) {
  let pc = null;
  let dc = null;
  let active = false;
  let state = "idle";
  let peerId = "";
  let attemptSeq = 0;
  let activeAttemptId = "";
  let routeKind = "relay";
  let pairSummary = null;
  let retryAttempt = 0;
  let lastIceServers = [];
  let pendingLocalCandidates = [];
  let pendingRemoteCandidates = [];
  let remoteDescriptionSet = false;
  let handshakeTimer = null;
  let retryTimer = null;
  let disconnectProbeTimer = null;
  let pingSeq = 0;
  let rpcSeq = 0;
  const pendingPings = new Map();
  const pendingRpcs = new Map();

  function setState(nextState) {
    if (state === nextState) return;
    state = nextState;
    onStateChange?.({ state, active, routeKind, peerId, pair: pairSummary });
  }

  function clearTimers() {
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
    clearTimeout(disconnectProbeTimer);
    disconnectProbeTimer = null;
  }

  function clearRetryTimer() {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function rejectPendingRequests(reason) {
    for (const [, entry] of pendingPings.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.resolve(null);
      } catch {}
    }
    pendingPings.clear();

    const err = new Error(`P2P unavailable: ${reason}`);
    err.code = "P2P_UNAVAILABLE";
    for (const [, entry] of pendingRpcs.entries()) {
      clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch {}
    }
    pendingRpcs.clear();
  }

  function closePeerObjects({ notifyServer = false } = {}) {
    const oldPeerId = peerId;
    const oldDc = dc;
    const oldPc = pc;
    dc = null;
    pc = null;
    peerId = "";
    activeAttemptId = "";
    remoteDescriptionSet = false;
    pendingLocalCandidates = [];
    pendingRemoteCandidates = [];
    clearTimers();

    if (oldDc) {
      try {
        oldDc.onopen = null;
        oldDc.onmessage = null;
        oldDc.onerror = null;
        oldDc.onclose = null;
        if (oldDc.readyState === "open" || oldDc.readyState === "connecting") {
          oldDc.close();
        }
      } catch {}
    }
    if (oldPc) {
      try {
        oldPc.onicecandidate = null;
        oldPc.oniceconnectionstatechange = null;
        oldPc.onconnectionstatechange = null;
        oldPc.close();
      } catch {}
    }
    if (notifyServer && oldPeerId) {
      try {
        sendSignal?.({ type: "webrtc_close", peerId: oldPeerId });
      } catch {}
    }
  }

  function scheduleQuietRetry() {
    clearRetryTimer();
    if (retryAttempt >= RETRY_DELAYS_MS.length) return;
    const waitMs = RETRY_DELAYS_MS[retryAttempt];
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (active || pc || !canUpgrade()) return;
      void startUpgrade({ iceServers: lastIceServers, isRetry: true });
    }, waitMs);
  }

  function downgrade(reason = "closed", { notifyServer = true, scheduleRetry = true } = {}) {
    const wasActive = active;
    active = false;
    routeKind = "relay";
    pairSummary = null;
    rejectPendingRequests(reason);
    closePeerObjects({ notifyServer });
    setState(reason === "handshake_timeout" || reason === "ice_failed" ? "failed" : "closed");
    if (wasActive) {
      onDowngraded?.({ reason });
    }
    if (scheduleRetry && canUpgrade()) {
      scheduleQuietRetry();
    }
  }

  function isActive() {
    return Boolean(active && dc && dc.readyState === "open");
  }

  function sendJson(obj) {
    if (!dc || dc.readyState !== "open") return false;
    try {
      dc.send(JSON.stringify(obj));
      return true;
    } catch {
      downgrade("send_failed", { notifyServer: true, scheduleRetry: true });
      return false;
    }
  }

  function measurePing(timeoutMs = DEFAULT_PING_TIMEOUT_MS, { probe = "", allowUnverified = false } = {}) {
    if (!dc || dc.readyState !== "open") return Promise.resolve(null);
    if (!allowUnverified && !active) return Promise.resolve(null);
    const ts = ++pingSeq;
    const t0 = nowMs();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingPings.delete(ts);
        if (active && !allowUnverified) {
          downgrade("ping_timeout", { notifyServer: true, scheduleRetry: true });
        }
        resolve(null);
      }, timeoutMs);
      pendingPings.set(ts, { t0, timer, resolve });
      try {
        dc.send(JSON.stringify({ type: "ping", ts, ...(probe ? { probe } : {}) }));
      } catch {
        clearTimeout(timer);
        pendingPings.delete(ts);
        if (active) downgrade("ping_send_failed", { notifyServer: true, scheduleRetry: true });
        resolve(null);
      }
    });
  }

  function sendRpc(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
    if (!isActive()) {
      const err = new Error("P2P channel not active");
      err.code = "P2P_UNAVAILABLE";
      return Promise.reject(err);
    }
    const reqId = `r${++rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(reqId);
        const err = new Error("P2P RPC timeout");
        err.code = "P2P_TIMEOUT";
        reject(err);
      }, timeoutMs);
      pendingRpcs.set(reqId, { timer, resolve, reject });
      if (!sendJson({ type: "rpc", reqId, method, params })) {
        clearTimeout(timer);
        pendingRpcs.delete(reqId);
        const err = new Error("P2P send failed");
        err.code = "P2P_UNAVAILABLE";
        reject(err);
      }
    });
  }

  async function verifyAndActivate(myAttemptId, myDc, myPc) {
    const t0 = nowMs();
    const pong = await measurePing(Math.min(3500, handshakeTimeoutMs), {
      probe: "p2p_verify",
      allowUnverified: true,
    });
    if (activeAttemptId !== myAttemptId || dc !== myDc || pc !== myPc) return;
    if (!pong || typeof pong !== "object") {
      downgrade("verify_ping_timeout", { notifyServer: true, scheduleRetry: false });
      return;
    }
    const browserPair = await readBrowserSelectedPair(myPc);
    if (activeAttemptId !== myAttemptId || dc !== myDc || pc !== myPc) return;
    const finalRoute = resolveFinalRouteKind(pong.routeKind, browserPair, pong.pair);
    const mergedPair = {
      localType: pong.pair?.localType || browserPair?.localType || "host",
      remoteType: pong.pair?.remoteType || browserPair?.remoteType || "host",
      localIp: pong.pair?.localIp || browserPair?.localIp || "",
      remoteIp: pong.pair?.remoteIp || browserPair?.remoteIp || "",
    };
    const rttMs = Math.max(1, Math.round(pong.rttMs || nowMs() - t0));
    clearTimers();
    active = true;
    retryAttempt = 0;
    routeKind = finalRoute;
    pairSummary = mergedPair;
    setState("open");
    onActivated?.({ routeKind: finalRoute, rttMs, pair: mergedPair, peerId });
  }

  async function startUpgrade({ iceServers = [], isRetry = false } = {}) {
    if (typeof RTCPeerConnection !== "function") return false;
    if (!canUpgrade()) return false;
    if (active || pc) return false;
    if (!isRetry) {
      clearRetryTimer();
    }
    lastIceServers = Array.isArray(iceServers) ? iceServers : [];
    const myAttemptId = `p2p_${++attemptSeq}_${Date.now().toString(36)}`;
    activeAttemptId = myAttemptId;
    pendingLocalCandidates = [];
    pendingRemoteCandidates = [];
    remoteDescriptionSet = false;
    setState("connecting");

    let myPc;
    let myDc;
    try {
      myPc = new RTCPeerConnection({ iceServers: lastIceServers });
      myDc = myPc.createDataChannel("lmcp", { ordered: true });
    } catch {
      closePeerObjects({ notifyServer: false });
      setState("failed");
      return false;
    }

    pc = myPc;
    dc = myDc;

    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (activeAttemptId !== myAttemptId || active) return;
      downgrade("handshake_timeout", { notifyServer: true, scheduleRetry: false });
    }, handshakeTimeoutMs);

    myPc.onicecandidate = (ev) => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const cand = ev?.candidate?.candidate;
      if (!cand) return;
      if (peerId) {
        try {
          sendSignal?.({ type: "webrtc_ice", peerId, candidate: cand });
        } catch {}
      } else {
        pendingLocalCandidates.push(cand);
      }
    };

    myPc.oniceconnectionstatechange = () => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const st = myPc.iceConnectionState;
      if (st === "failed" || st === "closed") {
        downgrade(`ice_${st}`, { notifyServer: true, scheduleRetry: true });
      } else if (st === "disconnected" && active) {
        clearTimeout(disconnectProbeTimer);
        disconnectProbeTimer = setTimeout(() => {
          disconnectProbeTimer = null;
          if (pc !== myPc || !active) return;
          void measurePing(1500).then((res) => {
            if (!res && pc === myPc && active) {
              downgrade("ice_disconnected", { notifyServer: true, scheduleRetry: true });
            }
          });
        }, 350);
      } else if ((st === "connected" || st === "completed") && disconnectProbeTimer) {
        clearTimeout(disconnectProbeTimer);
        disconnectProbeTimer = null;
      }
    };

    myPc.onconnectionstatechange = () => {
      if (pc !== myPc || activeAttemptId !== myAttemptId) return;
      const st = myPc.connectionState;
      if (st === "failed" || st === "closed") {
        downgrade(`conn_${st}`, { notifyServer: true, scheduleRetry: true });
      }
    };

    myDc.onopen = () => {
      if (dc !== myDc || activeAttemptId !== myAttemptId) return;
      void verifyAndActivate(myAttemptId, myDc, myPc);
    };

    myDc.onmessage = (ev) => {
      if (dc !== myDc) return;
      let msg;
      try {
        msg = JSON.parse(String(ev.data || ""));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "pong") {
        const entry = msg.ts !== undefined && msg.ts !== null ? pendingPings.get(msg.ts) : null;
        if (entry) {
          clearTimeout(entry.timer);
          pendingPings.delete(msg.ts);
          const rttMs = Math.max(1, Math.round(nowMs() - entry.t0));
          entry.resolve({ rttMs, routeKind: msg.routeKind || "", pair: msg.pair || null });
        }
        return;
      }

      if (msg.type === "rpc_res") {
        const entry = msg.reqId ? pendingRpcs.get(msg.reqId) : null;
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpcs.delete(msg.reqId);
          entry.resolve({
            status: Number(msg.status || 200),
            ok: Boolean(msg.ok),
            data: msg.data ?? {},
          });
        }
        return;
      }

      if (msg.type === "p2p_route" && active) {
        const nextKind = msg.routeKind === "lan" ? "lan" : "p2p";
        routeKind = nextKind;
        if (msg.pair) pairSummary = msg.pair;
        onRouteChanged?.({ routeKind: nextKind, pair: pairSummary });
        return;
      }

      if (active) {
        onMessage?.(msg);
      }
    };

    myDc.onerror = () => {
      if (dc !== myDc) return;
      if (active) {
        downgrade("dc_error", { notifyServer: true, scheduleRetry: true });
      }
    };

    myDc.onclose = () => {
      if (dc !== myDc) return;
      downgrade("dc_closed", { notifyServer: true, scheduleRetry: true });
    };

    try {
      const offer = await myPc.createOffer();
      if (pc !== myPc || activeAttemptId !== myAttemptId) return false;
      await myPc.setLocalDescription(offer);
      if (pc !== myPc || activeAttemptId !== myAttemptId) return false;
      const sent = sendSignal?.({
        type: "webrtc_offer",
        attemptId: myAttemptId,
        sdp: offer.sdp,
      });
      if (sent === false) {
        downgrade("signal_send_failed", { notifyServer: false, scheduleRetry: false });
        return false;
      }
      return true;
    } catch {
      downgrade("offer_failed", { notifyServer: false, scheduleRetry: false });
      return false;
    }
  }

  async function handleSignalMessage(msg) {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "webrtc_answer") {
      if (!pc || (msg.attemptId && msg.attemptId !== activeAttemptId)) return true;
      peerId = String(msg.peerId || "").trim();
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: String(msg.sdp || "") });
        remoteDescriptionSet = true;
        if (pendingLocalCandidates.length > 0 && peerId) {
          const toFlush = pendingLocalCandidates.splice(0);
          for (const cand of toFlush) {
            try {
              sendSignal?.({ type: "webrtc_ice", peerId, candidate: cand });
            } catch {}
          }
        }
        if (pendingRemoteCandidates.length > 0 && pc) {
          const remoteToFlush = pendingRemoteCandidates.splice(0);
          for (const cand of remoteToFlush) {
            try {
              await pc.addIceCandidate({ candidate: cand, sdpMid: "0", sdpMLineIndex: 0 });
            } catch {}
          }
        }
      } catch {
        downgrade("answer_failed", { notifyServer: true, scheduleRetry: false });
      }
      return true;
    }

    if (msg.type === "webrtc_ice") {
      if (!pc || (peerId && msg.peerId && msg.peerId !== peerId)) return true;
      const cand = String(msg.candidate || "").trim();
      if (!cand) return true;
      if (!remoteDescriptionSet) {
        pendingRemoteCandidates.push(cand);
      } else {
        try {
          await pc.addIceCandidate({ candidate: cand, sdpMid: "0", sdpMLineIndex: 0 });
        } catch {}
      }
      return true;
    }

    if (msg.type === "webrtc_error") {
      if (msg.attemptId && msg.attemptId !== activeAttemptId) return true;
      downgrade("server_signal_error", { notifyServer: false, scheduleRetry: false });
      return true;
    }

    if (msg.type === "p2p_downgraded") {
      if (active || (peerId && msg.peerId === peerId)) {
        downgrade(msg.reason || "server_downgraded", { notifyServer: false, scheduleRetry: true });
      }
      return true;
    }
    return false;
  }

  function resetRetries() {
    retryAttempt = 0;
    clearRetryTimer();
  }

  function destroy() {
    clearRetryTimer();
    downgrade("destroyed", { notifyServer: true, scheduleRetry: false });
    setState("idle");
  }

  return {
    startUpgrade,
    handleSignalMessage,
    isActive,
    sendJson,
    sendRpc,
    measurePing,
    downgrade,
    resetRetries,
    destroy,
    getStatus: () => ({
      active,
      state,
      routeKind,
      peerId,
      pair: pairSummary,
    }),
  };
}
