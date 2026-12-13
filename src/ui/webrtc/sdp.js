export function parseIceCandidateString(raw) {
  const line = String(raw || "").trim().replace(/^a=/, "").replace(/^candidate:/i, "");
  if (!line) return null;
  const parts = line.split(/\s+/);
  if (parts.length < 8) return null;
  const foundation = parts[0];
  const component = Number(parts[1]);
  const protocol = String(parts[2] || "").toLowerCase();
  const priority = Number(parts[3]);
  const ip = parts[4];
  const port = Number(parts[5]);
  if (parts[6] !== "typ") return null;
  const type = String(parts[7] || "").toLowerCase();
  if (!foundation || component !== 1 || protocol !== "udp" || !Number.isFinite(priority) || !ip || !Number.isInteger(port)) {
    return null;
  }
  return {
    foundation,
    component,
    protocol,
    priority,
    ip,
    port,
    type,
  };
}

export function formatIceCandidateString(cand) {
  if (!cand || !cand.ip || !cand.port) return "";
  const foundation = String(cand.foundation || "1");
  const component = Number(cand.component || 1);
  const protocol = String(cand.protocol || "udp").toLowerCase();
  const priority = Math.max(1, Math.floor(Number(cand.priority) || 2122260223));
  const type = String(cand.type || "host").toLowerCase();
  let line = `candidate:${foundation} ${component} ${protocol} ${priority} ${cand.ip} ${cand.port} typ ${type}`;
  if (cand.raddr && cand.rport) {
    line += ` raddr ${cand.raddr} rport ${cand.rport}`;
  }
  line += " generation 0";
  return line;
}

export function parseRemoteSdpOffer(sdpText) {
  const raw = String(sdpText || "");
  if (!raw.trim()) {
    throw new Error("Empty SDP offer");
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let sessionUfrag = "";
  let sessionPwd = "";
  let sessionFingerprint = "";
  let sessionSetup = "";

  let inAppSection = false;
  let foundAppSection = false;
  let mid = "0";
  let iceUfrag = "";
  let icePwd = "";
  let fingerprint = "";
  let setup = "";
  let sctpPort = 5000;
  let maxMessageSize = 262144;
  const candidates = [];

  for (const line of lines) {
    if (line.startsWith("m=")) {
      inAppSection = /^m=application\s+\S+\s+UDP\/DTLS\/SCTP\s+webrtc-datachannel/i.test(line);
      if (inAppSection) foundAppSection = true;
      continue;
    }
    if (!line.startsWith("a=")) continue;
    const attr = line.slice(2);

    if (attr.startsWith("ice-ufrag:")) {
      const val = attr.slice("ice-ufrag:".length).trim();
      if (inAppSection) iceUfrag = val;
      else if (!foundAppSection) sessionUfrag = val;
    } else if (attr.startsWith("ice-pwd:")) {
      const val = attr.slice("ice-pwd:".length).trim();
      if (inAppSection) icePwd = val;
      else if (!foundAppSection) sessionPwd = val;
    } else if (attr.startsWith("fingerprint:")) {
      const m = attr.match(/^fingerprint:sha-256\s+([0-9a-fA-F:]+)$/i);
      if (m) {
        const val = m[1].toUpperCase();
        if (inAppSection) fingerprint = val;
        else if (!foundAppSection) sessionFingerprint = val;
      }
    } else if (attr.startsWith("setup:")) {
      const val = attr.slice("setup:".length).trim().toLowerCase();
      if (inAppSection) setup = val;
      else if (!foundAppSection) sessionSetup = val;
    } else if (inAppSection && attr.startsWith("mid:")) {
      mid = attr.slice("mid:".length).trim() || "0";
    } else if (inAppSection && attr.startsWith("sctp-port:")) {
      const n = Number(attr.slice("sctp-port:".length).trim());
      if (Number.isInteger(n) && n > 0 && n <= 65535) sctpPort = n;
    } else if (inAppSection && attr.startsWith("max-message-size:")) {
      const n = Number(attr.slice("max-message-size:".length).trim());
      if (Number.isInteger(n) && n >= 1024) maxMessageSize = n;
    } else if (inAppSection && attr.startsWith("candidate:")) {
      const parsed = parseIceCandidateString(attr);
      if (parsed) candidates.push(parsed);
    }
  }

  if (!foundAppSection) {
    throw new Error("SDP offer missing webrtc-datachannel media section");
  }

  const finalUfrag = iceUfrag || sessionUfrag;
  const finalPwd = icePwd || sessionPwd;
  const finalFingerprint = fingerprint || sessionFingerprint;
  const finalSetup = setup || sessionSetup || "actpass";

  if (!finalUfrag || !finalPwd) {
    throw new Error("SDP offer missing ICE credentials");
  }
  if (!finalFingerprint) {
    throw new Error("SDP offer missing sha-256 DTLS fingerprint");
  }

  return {
    mid,
    iceUfrag: finalUfrag,
    icePwd: finalPwd,
    fingerprintSha256: finalFingerprint,
    setup: finalSetup,
    sctpPort,
    maxMessageSize,
    candidates,
  };
}

export function buildLocalSdpAnswer({
  sessionId = String(Date.now()),
  mid = "0",
  iceUfrag,
  icePwd,
  fingerprintSha256,
  setup = "passive",
  sctpPort = 5000,
  maxMessageSize = 262144,
  candidates = [],
}) {
  const lines = [
    "v=0",
    `o=- ${sessionId} 2 IN IP4 127.0.0.1`,
    "s=-",
    "t=0 0",
    `a=group:BUNDLE ${mid}`,
    "a=extmap-allow-mixed",
    "a=msid-semantic: WMS",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    `a=ice-ufrag:${iceUfrag}`,
    `a=ice-pwd:${icePwd}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${fingerprintSha256}`,
    `a=setup:${setup}`,
    `a=mid:${mid}`,
    `a=sctp-port:${sctpPort}`,
    `a=max-message-size:${maxMessageSize}`,
  ];
  for (const cand of candidates) {
    const formatted = formatIceCandidateString(cand);
    if (formatted) lines.push(`a=${formatted}`);
  }
  return `${lines.join("\r\n")}\r\n`;
}
