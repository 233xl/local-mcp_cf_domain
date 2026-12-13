import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  acquireTunnelLease,
  buildFixedTunnelResourceKeys,
  resolveCoordDir,
} = require("../core/instance-coordination.cjs");

function extractTunnelIdFromToken(token) {
  const raw = String(token || "").trim();
  if (!raw) return "";
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    return String(decoded?.t || decoded?.TunnelID || "").trim();
  } catch {
    return "";
  }
}

export const TUNNEL_PROVIDERS = [
  "auto",
  "local",
  "tunnl_gg",
  "localhost_run",
  "cloudflare_quick",
  "cloudflare_auth",
  "frp_custom",
  "tailscale_funnel",
];

function commandExists(cmd) {
  try {
    const res = spawnSync(cmd, ["-V"], { stdio: "ignore", timeout: 3000, windowsHide: true });
    if (!res.error) return true;
  } catch {}
  try {
    const res = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 3000, windowsHide: true });
    if (!res.error) return true;
  } catch {}
  return false;
}

export function hasSshBinary() {
  if (process.platform === "win32" && fs.existsSync("C:\\Windows\\System32\\OpenSSH\\ssh.exe")) return true;
  if (process.platform !== "win32" && fs.existsSync("/usr/bin/ssh")) return true;
  return commandExists(process.platform === "win32" ? "ssh.exe" : "ssh");
}

function resolveSshBinary() {
  if (process.platform === "win32" && fs.existsSync("C:\\Windows\\System32\\OpenSSH\\ssh.exe")) {
    return "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
  }
  if (process.platform !== "win32" && fs.existsSync("/usr/bin/ssh")) return "/usr/bin/ssh";
  return process.platform === "win32" ? "ssh.exe" : "ssh";
}

const EXPLICIT_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(mihomo|clash|meta|sing-?box|wintun)(?:$|[^a-z0-9])/i;
const GENERIC_TUN_ADAPTER_RE = /(?:^|[^a-z0-9])(utun\d*|tun\d*)(?:$|[^a-z0-9])/i;

export function hasActiveTunInterface(interfaces = os.networkInterfaces()) {
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const nonInternal = entries.filter((item) => item && !item.internal && String(item.address || "").trim());
    if (nonInternal.length === 0) continue;
    if (EXPLICIT_TUN_ADAPTER_RE.test(name)) return true;
    if (GENERIC_TUN_ADAPTER_RE.test(name)) {
      const hasFakeIp = nonInternal.some((item) => {
        const addr = String(item.address || "").trim();
        return addr.startsWith("198.18.") || addr.startsWith("198.19.");
      });
      if (hasFakeIp) return true;
    }
  }
  return false;
}

export function buildCleanTunnelEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[key];
  }
  const requiredNoProxy = ["127.0.0.1", "localhost", "::1"];
  const existingRaw = String(env.NO_PROXY || env.no_proxy || "").trim();
  const merged = Array.from(
    new Set([
      ...existingRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      ...requiredNoProxy,
    ])
  ).join(",");
  env.NO_PROXY = merged;
  if (Object.prototype.hasOwnProperty.call(env, "no_proxy")) {
    env.no_proxy = merged;
  }
  return env;
}

export function resolveAutoOrder(config = {}, sshAvailable = hasSshBinary(), tunActive = hasActiveTunInterface()) {
  const order = [];
  if (config.cfToken && config.cfHostname) order.push("cloudflare_auth");
  if (config.tsEnabled || config.tsAuthKey || config.tsStateReady) order.push("tailscale_funnel");
  if (config.frpServer && config.frpDomain) order.push("frp_custom");
  if (sshAvailable) order.push("localhost_run");
  order.push("cloudflare_quick");
  if (sshAvailable && !tunActive) order.push("tunnl_gg");
  return order;
}

function resolveFrpcBinary(homeDir) {
  const ext = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    path.join(homeDir, "bin", `frpc${ext}`),
    "/usr/local/bin/frpc",
    "/usr/bin/frpc",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return `frpc${ext}`;
}

async function ensureCloudflared(homeDir) {
  const ext = process.platform === "win32" ? ".exe" : "";
  const localBin = path.join(homeDir, "bin", `cloudflared${ext}`);
  const candidates = [
    localBin,
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/usr/bin/cloudflared",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  if (commandExists(`cloudflared${ext}`)) return `cloudflared${ext}`;

  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : null;
  if (!arch) throw new Error(`Unsupported architecture for cloudflared: ${process.arch}`);
  let asset = "";
  if (process.platform === "linux") asset = `cloudflared-linux-${arch}`;
  else if (process.platform === "win32") asset = `cloudflared-windows-${arch}.exe`;
  else throw new Error("cloudflared not found; please install cloudflared first");

  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`Failed to download cloudflared (${res.status})`);
  fs.mkdirSync(path.dirname(localBin), { recursive: true, mode: 0o700 });
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${localBin}.tmp`;
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  fs.renameSync(tmp, localBin);
  if (process.platform !== "win32") fs.chmodSync(localBin, 0o755);
  return localBin;
}

const DEFAULT_TSFUNNEL_RELEASE_BASE =
  "https://github.com/ssesweb/local-mcp/releases/latest/download";

export function sanitizeTsHostname(raw = "", deviceId = "") {
  const base = String(raw || "").trim()
    || (deviceId ? `localmcp-${String(deviceId).replace(/_/g, "-")}` : `localmcp-${os.hostname()}`);
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return clean || "localmcp";
}

export function getTsfunnelAssetInfo({ platform = process.platform, arch = process.arch, env = process.env } = {}) {
  const a = arch === "arm64" ? "arm64" : "x64";
  const filename =
    platform === "win32"
      ? `localmcp-tsfunnel-win-${a}.exe`
      : platform === "darwin"
      ? `localmcp-tsfunnel-mac-${a}`
      : `localmcp-tsfunnel-linux-${a}`;
  const exeName = platform === "win32" ? "localmcp-tsfunnel.exe" : "localmcp-tsfunnel";
  const base = String(env.LOCAL_MCP_TSFUNNEL_BASE_URL || DEFAULT_TSFUNNEL_RELEASE_BASE)
    .trim()
    .replace(/\/+$/, "");
  return {
    filename,
    exeName,
    url: String(env.LOCAL_MCP_TSFUNNEL_DOWNLOAD_URL || `${base}/${filename}`).trim(),
    checksumsUrl: String(env.LOCAL_MCP_TSFUNNEL_SUMS_URL || `${base}/SHA256SUMS.txt`).trim(),
  };
}

export async function ensureTsfunnelCli(homeDir, { env = process.env, fetchFn = fetch, onStatus } = {}) {
  const asset = getTsfunnelAssetInfo({ env });
  const envBin = String(env.LOCAL_MCP_TSFUNNEL_BIN || "").trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const localBin = path.join(homeDir, "bin", asset.exeName);
  const managedBin = path.join(homeDir, ".mcp-artifacts", "bin", asset.exeName);
  for (const cand of [localBin, managedBin]) {
    if (fs.existsSync(cand)) return cand;
  }
  if (commandExists(asset.exeName)) return asset.exeName;

  onStatus?.(`Downloading Tailscale Funnel extension (${asset.filename})...`);
  const resp = await fetchFn(asset.url, { redirect: "follow", signal: AbortSignal.timeout(120000) });
  if (!resp.ok) {
    throw new Error(`Failed to download ${asset.filename} (HTTP ${resp.status})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 1024) {
    throw new Error(`Downloaded ${asset.filename} is unexpectedly small (${buf.length} bytes)`);
  }

  let expected = String(env.LOCAL_MCP_TSFUNNEL_SHA256 || "").trim().toLowerCase();
  if (!expected) {
    const sumResp = await fetchFn(asset.checksumsUrl, { redirect: "follow", signal: AbortSignal.timeout(20000) });
    if (!sumResp.ok) {
      throw new Error(`Failed to fetch SHA256SUMS.txt (HTTP ${sumResp.status})`);
    }
    const text = await sumResp.text();
    for (const line of text.split(/\r?\n/)) {
      const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m && path.basename(m[2].trim()) === asset.filename) {
        expected = m[1].toLowerCase();
        break;
      }
    }
    if (!expected) {
      throw new Error(`SHA256SUMS.txt missing entry for ${asset.filename}`);
    }
  }

  const actual = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${asset.filename}: expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`);
  }

  fs.mkdirSync(path.dirname(localBin), { recursive: true, mode: 0o700 });
  const tmp = `${localBin}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf, { mode: 0o755 });
  fs.renameSync(tmp, localBin);
  if (process.platform === "win32") {
    try {
      fs.rmSync(`${localBin}:Zone.Identifier`, { force: true });
    } catch {}
  } else {
    fs.chmodSync(localBin, 0o755);
    if (process.platform === "darwin") {
      try {
        execFileSync("/usr/bin/xattr", ["-d", "com.apple.quarantine", localBin], {
          timeout: 3000,
          stdio: ["ignore", "ignore", "ignore"],
          windowsHide: true,
        });
      } catch {}
    }
  }
  return localBin;
}

function waitForUrl(child, regex, timeoutMs, providerName) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let lastLine = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`${providerName} timed out${lastLine ? `: ${lastLine}` : ""}`));
    }, timeoutMs);

    const onChunk = (buf) => {
      const text = buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) lastLine = trimmed.slice(0, 160);
        const match = trimmed.match(regex);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(match[0].replace(/\/+$/, ""));
        }
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${providerName} exited (${code ?? "signal"})${lastLine ? `: ${lastLine}` : ""}`));
    });
  });
}

export const LOCALHOST_RUN_URL_RE = /https:\/\/(?!(?:admin|www|docs)\.)[a-z0-9.-]+\.(?:lhr\.life|localhost\.run)\b/i;

async function startSingleProvider(provider, config, port, homeDir) {
  const tunnelEnv = buildCleanTunnelEnv();
  const knownHostsOpt =
    process.platform === "win32" ? "UserKnownHostsFile=NUL" : "UserKnownHostsFile=/dev/null";

  if (provider === "tunnl_gg") {
    const child = spawn(
      resolveSshBinary(),
      [
        "-o", "StrictHostKeyChecking=no",
        "-o", knownHostsOpt,
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ServerAliveInterval=30",
        "-R", `80:127.0.0.1:${port}`,
        "proxy.tunnl.gg",
      ],
      { env: tunnelEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const origin = await waitForUrl(child, /https:\/\/[a-z0-9.-]+\.tunnl\.gg/i, 20000, "tunnl_gg");
    return { origin, provider, stop: () => { try { child.kill(); } catch {} } };
  }

  if (provider === "localhost_run") {
    const child = spawn(
      resolveSshBinary(),
      [
        "-p", "2222",
        "-o", "StrictHostKeyChecking=no",
        "-o", knownHostsOpt,
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ServerAliveInterval=30",
        "-R", `80:127.0.0.1:${port}`,
        "nokey@localhost.run",
      ],
      { env: tunnelEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const origin = await waitForUrl(
      child,
      LOCALHOST_RUN_URL_RE,
      20000,
      "localhost_run",
    );
    return { origin, provider, stop: () => { try { child.kill(); } catch {} } };
  }

  if (provider === "cloudflare_quick") {
    const bin = await ensureCloudflared(homeDir);
    const child = spawn(
      bin,
      ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"],
      { env: tunnelEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const origin = await waitForUrl(child, /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i, 30000, "cloudflare_quick");
    return { origin, provider, stop: () => { try { child.kill(); } catch {} } };
  }

  if (provider === "cloudflare_auth") {
    if (!config.cfToken || !config.cfHostname) {
      throw new Error("cloudflare_auth requires --cf-token and --cf-hostname");
    }
    const host = String(config.cfHostname).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const cfTunnelId = extractTunnelIdFromToken(config.cfToken);
    const coordDir = config.coordDir || resolveCoordDir();
    const resMeta = buildFixedTunnelResourceKeys({
      provider,
      hostname: host,
      cfTunnelId,
    });
    const leaseRes = acquireTunnelLease({
      coordDir,
      provider,
      displayTarget: resMeta.displayTarget,
      keys: resMeta.keys,
      owner: {
        pid: process.pid,
        instanceId: config.instanceId || "cli",
        deviceId: config.deviceId || "",
        dataDir: homeDir,
        port,
        mode: "cli",
      },
    });
    if (!leaseRes.ok) throw leaseRes.error;
    const lease = leaseRes.lease;
    try {
      const bin = await ensureCloudflared(homeDir);
      const child = spawn(
        bin,
        ["tunnel", "run", "--no-autoupdate", "--token", config.cfToken],
        { env: tunnelEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      lease.renew({ childPid: child.pid, port });
      child.once("exit", () => lease.release());
      await waitForUrl(child, /Registered tunnel connection/i, 25000, "cloudflare_auth");
      return {
        origin: `https://${host}`,
        provider,
        stop: () => {
          try { child.kill(); } catch {}
          lease.release();
        },
      };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  if (provider === "frp_custom") {
    if (!config.frpServer || !config.frpDomain) {
      throw new Error("frp_custom requires --frp-server and --frp-domain");
    }
    const serverPort = Number(config.frpPort) || 7000;
    const domain = String(config.frpDomain).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const coordDir = config.coordDir || resolveCoordDir();
    const resMeta = buildFixedTunnelResourceKeys({
      provider,
      frpServerAddr: config.frpServer,
      frpServerPort: serverPort,
      frpProxyType: "http",
      frpCustomDomain: domain,
      frpPublicUrl: `https://${domain}`,
    });
    const leaseRes = acquireTunnelLease({
      coordDir,
      provider,
      displayTarget: resMeta.displayTarget,
      keys: resMeta.keys,
      owner: {
        pid: process.pid,
        instanceId: config.instanceId || "cli",
        deviceId: config.deviceId || "",
        dataDir: homeDir,
        port,
        mode: "cli",
      },
    });
    if (!leaseRes.ok) throw leaseRes.error;
    const lease = leaseRes.lease;
    try {
      const bin = resolveFrpcBinary(homeDir);
      const cfgFile = path.join(homeDir, "cli-frpc.toml");
      const toml = [
        `serverAddr = ${JSON.stringify(String(config.frpServer))}`,
        `serverPort = ${serverPort}`,
        config.frpToken ? `auth.method = "token"\nauth.token = ${JSON.stringify(String(config.frpToken))}` : "",
        "[[proxies]]",
        'name = "localmcp-cli"',
        'type = "http"',
        'localIP = "127.0.0.1"',
        `localPort = ${port}`,
        `customDomains = [${JSON.stringify(domain)}]`,
      ].filter(Boolean).join("\n") + "\n";
      fs.writeFileSync(cfgFile, toml, { mode: 0o600 });
      const child = spawn(bin, ["-c", cfgFile], { env: tunnelEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      lease.renew({ childPid: child.pid, port });
      child.once("exit", () => lease.release());
      await waitForUrl(child, /start proxy success/i, 20000, "frp_custom");
      return {
        origin: `https://${domain}`,
        provider,
        stop: () => {
          try { child.kill(); } catch {}
          lease.release();
        },
      };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  if (provider === "tailscale_funnel") {
    const onStatus = typeof config.onStatus === "function" ? config.onStatus : (msg) => console.error(msg);
    const stateDir = path.join(homeDir, "tsfunnel-state");
    const hostname = sanitizeTsHostname(config.tsHostname, config.deviceId);
    const coordDir = config.coordDir || resolveCoordDir();
    const resMeta = buildFixedTunnelResourceKeys({
      provider,
      tsHostname: hostname,
      tsStateDir: stateDir,
    });
    const leaseRes = acquireTunnelLease({
      coordDir,
      provider,
      displayTarget: resMeta.displayTarget,
      keys: resMeta.keys,
      owner: {
        pid: process.pid,
        instanceId: config.instanceId || "cli",
        deviceId: config.deviceId || "",
        dataDir: homeDir,
        port,
        mode: "cli",
      },
    });
    if (!leaseRes.ok) throw leaseRes.error;
    const lease = leaseRes.lease;
    try {
      const bin = await ensureTsfunnelCli(homeDir, { onStatus });
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tsEnv = { ...tunnelEnv };
      if (config.tsAuthKey) {
        tsEnv.TS_AUTHKEY = String(config.tsAuthKey).trim();
      }
      const child = spawn(
        bin,
        ["--hostname", hostname, "--state-dir", stateDir, "--target", `http://127.0.0.1:${port}`, "--retry-interval", "3s"],
        { env: tsEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      );
      lease.renew({ childPid: child.pid, port });
      child.once("exit", () => lease.release());
      const origin = await new Promise((resolve, reject) => {
        let settled = false;
        let lastStage = "";
        let lastAuthUrl = "";
        let startupTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill(); } catch {}
          reject(new Error("tailscale_funnel startup timed out"));
        }, 30000);
        const clearStartup = () => {
          if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
          }
        };
        let buf = "";
        child.stdout?.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || "";
          for (const raw of lines) {
            const line = raw.trim();
            if (!line.startsWith("{")) continue;
            let ev = null;
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev?.event === "auth_url" && ev.url) {
              clearStartup();
              if (ev.url !== lastAuthUrl) {
                lastAuthUrl = ev.url;
                onStatus(`Tailscale login required: ${ev.url}`);
              }
            } else if (ev?.event === "error") {
              if (ev.code === "https_disabled") {
                clearStartup();
                if (lastStage !== "https_disabled") {
                  lastStage = "https_disabled";
                  onStatus("Enable MagicDNS & HTTPS: https://login.tailscale.com/admin/dns (auto-checking every 3s...)");
                }
              } else if (ev.code === "funnel_disabled") {
                clearStartup();
                if (lastStage !== "funnel_disabled") {
                  lastStage = "funnel_disabled";
                  onStatus("Enable Funnel: https://login.tailscale.com/f/funnel (auto-checking every 3s...)");
                }
              } else if (!settled) {
                settled = true;
                clearStartup();
                try { child.kill(); } catch {}
                reject(new Error(ev.message || "tailscale_funnel failed"));
              }
            } else if (ev?.event === "ready" && ev.url && !settled) {
              settled = true;
              clearStartup();
              resolve(String(ev.url).replace(/\/+$/, ""));
            }
          }
        });
        child.once("error", (err) => {
          if (settled) return;
          settled = true;
          clearStartup();
          reject(err);
        });
        child.once("exit", (code) => {
          if (settled) return;
          settled = true;
          clearStartup();
          reject(new Error(`tailscale_funnel exited (${code ?? "signal"})`));
        });
      });
      const probeDeadline = Date.now() + 75000;
      let lastWarmStage = "";
      while (Date.now() < probeDeadline) {
        try {
          const res = await fetch(`${origin}/health`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
          await res.body?.cancel?.().catch(() => {});
          if (res.status >= 200 && res.status < 300) break;
        } catch (err) {
          const msg = String(err?.cause?.message || err?.message || "");
          const stage = /ENOTFOUND|EAI_AGAIN|NXDOMAIN|getaddrinfo/i.test(msg) ? "dns" : "cert";
          if (stage !== lastWarmStage) {
            lastWarmStage = stage;
            onStatus(stage === "dns" ? "Provisioning public domain..." : "Provisioning HTTPS certificate (15-30s)...");
          }
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      return {
        origin,
        provider,
        stop: () => {
          try { child.kill(); } catch {}
          lease.release();
        },
      };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  throw new Error(`Unsupported tunnel provider: ${provider}`);
}

export async function startTunnel(config, port, homeDir) {
  const provider = config.tunnel || "auto";
  const onStatus = typeof config.onStatus === "function" ? config.onStatus : (msg) => console.error(msg);
  if (provider !== "auto") {
    try {
      return await startSingleProvider(provider, config, port, homeDir);
    } catch (err) {
      if (err?.isTunnelLeaseConflict && config.allowConflictFallback !== false) {
        onStatus(err.message);
        if (config.quickFallback !== false) {
          try {
            const quick = await startSingleProvider("cloudflare_quick", config, port, homeDir);
            return { ...quick, downgradedFrom: provider, conflict: err.conflict || null };
          } catch {}
        }
        return {
          origin: `http://127.0.0.1:${port}`,
          provider: "local",
          downgradedFrom: provider,
          conflict: err.conflict || null,
          stop: () => {},
        };
      }
      throw err;
    }
  }
  const order = resolveAutoOrder(config);
  let lastError;
  for (const candidate of order) {
    try {
      return await startSingleProvider(candidate, config, port, homeDir);
    } catch (err) {
      if (err?.isTunnelLeaseConflict) {
        onStatus(err.message);
      }
      lastError = err;
    }
  }
  throw lastError || new Error("All tunnel providers failed");
}
