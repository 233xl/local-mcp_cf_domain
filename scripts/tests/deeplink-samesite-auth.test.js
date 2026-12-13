import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import {
  analyzeAuthInput,
  extractCredentialFromInput,
  extractSessionDeepLinkTarget,
  getAuthSessionLinkHint,
  renderAuthPageHtml,
  sanitizeSessionRedirectPath,
} from "../../src/core/auth-page.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { UI_LOCALES } from "../../src/ui/copy.js";
import {
  createMobileHistoryController,
  isLanPrivateHostname,
  isLoopbackHostname,
  resolveColdDeepLinkTarget,
  resolveNetworkLinkRoute,
} from "../../src/ui/public/mobile-nav-helpers.js";

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py"
        ? ["-3", "-c", "import playwright; print('ok')"]
        : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonAsync(bin, args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function startTestUiServer(t, { secret = "deeplink-samesite-secret-2026", publicMcpUrl = "" } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lmcp-deeplink-samesite-"));
  const home = path.join(dir, "home");
  const workspace = path.join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const config = createRuntimeConfig({
    cwd: workspace,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      MCP_SERVER_NAME: "DeepLink-Test-Host",
      LOCAL_CONTROL_ROOTS: workspace,
      ...(publicMcpUrl ? { PUBLIC_MCP_URL: publicMcpUrl } : {}),
    },
  });
  config.state.deviceId = "dev-mobile-1";
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: workspace,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || workspace, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(dir, "ui.db"),
    imgCacheDir: path.join(dir, "img-cache"),
    attachmentsDir: path.join(dir, "attachments"),
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await uiRouter.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  srv.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!uiRouter.handleUpgrade(req, socket, head, url)) {
      socket.destroy();
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try {
      uiRouter.close();
    } catch {}
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const port = srv.address().port;
  return {
    dir,
    home,
    workspace,
    secret,
    port,
    origin: `http://127.0.0.1:${port}`,
    config,
    uiRouter,
  };
}

function rawWebSocketUpgrade(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("WebSocket upgrade timed out"));
    }, 5000);
    sock.on("connect", () => {
      const wsKey = randomBytes(16).toString("base64");
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
      ];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`);
      }
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const sep = buf.indexOf("\r\n\r\n");
      if (sep >= 0) {
        clearTimeout(timer);
        const headText = buf.slice(0, sep);
        const statusMatch = headText.match(/^HTTP\/1\.1\s+(\d{3})/);
        sock.destroy();
        resolve({
          statusCode: statusMatch ? Number(statusMatch[1]) : 0,
          headText,
        });
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

test("UI session cookie uses SameSite=Lax, auto-upgrades on authenticated HTML GET, and hardens CSRF on mutations & WS upgrade", async (t) => {
  const { port, origin, secret } = await startTestUiServer(t);

  // 1. Login issues SameSite=Lax (HTTP & HTTPS forwarded)
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /^lmcp_ui_sess=/);
  assert.match(setCookie, /;\s*HttpOnly\b/i);
  assert.match(setCookie, /;\s*Path=\//i);
  assert.match(setCookie, /;\s*SameSite=Lax\b/i);
  assert.doesNotMatch(setCookie, /;\s*SameSite=Strict\b/i);
  const cookiePair = setCookie.split(";", 1)[0];

  const httpsLoginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://mcp-4060-29bh.localmcp.net",
      "x-forwarded-host": "mcp-4060-29bh.localmcp.net",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(httpsLoginRes.status, 200);
  const httpsCookie = httpsLoginRes.headers.get("set-cookie") || "";
  assert.match(httpsCookie, /;\s*SameSite=Lax\b/i);
  assert.match(httpsCookie, /;\s*Secure\b/i);

  // 2. Top-level HTML GET (both / and /remote/chat deep-link, including 304) smoothly refreshes SameSite=Lax cookie
  const deepPath = "/remote/chat/dev-mobile-1/codex/session/s-fresh-001";
  const topNavRes = await fetch(`${origin}${deepPath}`, {
    headers: {
      cookie: cookiePair,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  });
  assert.equal(topNavRes.status, 200);
  const refreshedCookie = topNavRes.headers.get("set-cookie") || "";
  assert.match(refreshedCookie, /;\s*SameSite=Lax\b/i);
  assert.doesNotMatch(refreshedCookie, /;\s*SameSite=Strict\b/i);
  const html = await topNavRes.text();
  assert.ok(html.includes("/assets/app.js"), "Authenticated cross-site top-level GET must render workbench shell");
  assert.ok(!html.includes('id="js-auth-form"'));

  const etag = topNavRes.headers.get("etag");
  assert.ok(etag);
  const nav304 = await fetch(`${origin}${deepPath}`, {
    headers: {
      cookie: cookiePair,
      "if-none-match": etag,
    },
  });
  assert.equal(nav304.status, 304);
  assert.match(nav304.headers.get("set-cookie") || "", /;\s*SameSite=Lax\b/i);

  const portalRes = await fetch(`${origin}/`, {
    headers: {
      cookie: cookiePair,
      accept: "text/html",
    },
  });
  assert.equal(portalRes.status, 200);
  assert.match(portalRes.headers.get("set-cookie") || "", /;\s*SameSite=Lax\b/i);

  // 3. Logout clears cookie with SameSite=Lax
  const logoutRes = await fetch(`${origin}/api/ui/logout`, {
    method: "POST",
    headers: {
      cookie: cookiePair,
      origin,
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(logoutRes.status, 200);
  const clearCookie = logoutRes.headers.get("set-cookie") || "";
  assert.match(clearCookie, /Max-Age=0/i);
  assert.match(clearCookie, /;\s*SameSite=Lax\b/i);
  assert.doesNotMatch(clearCookie, /;\s*SameSite=Strict\b/i);

  // 4. CSRF / Origin / Sec-Fetch-Site / Referer rejection on POST / PUT / PATCH / DELETE /api/ui/*
  const csrfCases = [
    { name: "foreign Origin POST", method: "POST", headers: { origin: "https://evil.example" } },
    { name: "null Origin POST", method: "POST", headers: { origin: "null" } },
    { name: "cross-site Sec-Fetch-Site without Origin POST", method: "POST", headers: { "sec-fetch-site": "cross-site" } },
    { name: "same-site sibling subdomain Sec-Fetch-Site POST", method: "POST", headers: { "sec-fetch-site": "same-site" } },
    { name: "none Sec-Fetch-Site POST", method: "POST", headers: { "sec-fetch-site": "none" } },
    { name: "foreign Referer without Origin POST", method: "POST", headers: { referer: "https://evil.example/form.html" } },
    {
      name: "HTTP->HTTPS downgrade Origin POST",
      method: "POST",
      headers: {
        origin: "http://mcp-4060-29bh.localmcp.net",
        "x-forwarded-host": "mcp-4060-29bh.localmcp.net",
        "x-forwarded-proto": "https",
        "sec-fetch-site": "same-origin",
      },
    },
    { name: "foreign Origin PUT", method: "PUT", headers: { origin: "https://evil.example" } },
    { name: "cross-site PATCH", method: "PATCH", headers: { "sec-fetch-site": "cross-site" } },
    { name: "cross-site DELETE", method: "DELETE", headers: { "sec-fetch-site": "cross-site" } },
  ];
  for (const tc of csrfCases) {
    const res = await fetch(`${origin}/api/ui/sessions/rename`, {
      method: tc.method,
      headers: {
        cookie: cookiePair,
        "content-type": "application/json",
        ...tc.headers,
      },
      body: JSON.stringify({ id: "codex:abc", title: "pwned" }),
    });
    assert.equal(res.status, 403, `Expected 403 for ${tc.name}, got ${res.status}`);
  }

  // 5. WebSocket /api/ui/ws Upgrade rejects cross-site / sibling-site / foreign Origin / null Origin, allows same-origin
  const wsRejectedCases = [
    { name: "foreign Origin", headers: { Cookie: cookiePair, Origin: "https://evil.example" } },
    { name: "null Origin", headers: { Cookie: cookiePair, Origin: "null" } },
    { name: "cross-site Sec-Fetch-Site", headers: { Cookie: cookiePair, "Sec-Fetch-Site": "cross-site" } },
    { name: "same-site Sec-Fetch-Site", headers: { Cookie: cookiePair, "Sec-Fetch-Site": "same-site" } },
    { name: "foreign Referer", headers: { Cookie: cookiePair, Referer: "https://evil.example/ws" } },
  ];
  for (const tc of wsRejectedCases) {
    const up = await rawWebSocketUpgrade(port, "/api/ui/ws", tc.headers);
    assert.equal(up.statusCode, 403, `Expected 403 WS upgrade for ${tc.name}, got ${up.statusCode}`);
  }

  const wsAllowed = await rawWebSocketUpgrade(port, "/api/ui/ws", {
    Cookie: cookiePair,
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
  });
  assert.equal(wsAllowed.statusCode, 101, `Expected 101 WS upgrade for same-origin, got ${wsAllowed.statusCode}`);
});

test("Auth page analyzes keyless session deep-links cleanly, avoids wrong-password 401 trap, and keeps redirect safe", async (t) => {
  // 1. Pure helpers
  const keyless = analyzeAuthInput(
    "https://mcp-4060-29bh.localmcp.net/remote/chat/win-4060/codex/session/abc-123"
  );
  assert.deepEqual(keyless, {
    kind: "session_link_without_key",
    key: "",
    targetPath: "/remote/chat/win-4060/codex/session/abc-123",
  });

  const relKeyless = analyzeAuthInput("/remote/chat/codex/session/abc-123");
  assert.deepEqual(relKeyless, {
    kind: "session_link_without_key",
    key: "",
    targetPath: "/remote/chat/codex/session/abc-123",
  });

  const shareSnippet = analyzeAuthInput(
    "打开对话：https://mcp-4060-29bh.localmcp.net/remote/chat/win-4060/codex/session/abc-123"
  );
  assert.deepEqual(shareSnippet, {
    kind: "session_link_without_key",
    key: "",
    targetPath: "/remote/chat/win-4060/codex/session/abc-123",
  });

  const withQueryKey = analyzeAuthInput(
    "https://mcp-4060-29bh.localmcp.net/remote/chat/win-4060/codex/session/abc-123?secret-key=my-secret-99"
  );
  assert.deepEqual(withQueryKey, {
    kind: "credential_url",
    key: "my-secret-99",
    targetPath: "/remote/chat/win-4060/codex/session/abc-123",
  });

  const withHashKey = analyzeAuthInput(
    "https://mcp-4060-29bh.localmcp.net/remote/chat/win-4060/codex/session/abc-123#k=hash-secret-88"
  );
  assert.deepEqual(withHashKey, {
    kind: "credential_url",
    key: "hash-secret-88",
    targetPath: "/remote/chat/win-4060/codex/session/abc-123",
  });

  const connectorUrl = analyzeAuthInput(
    "https://mcp-4060-29bh.localmcp.net/mcp?secret-key=mcp-secret-77"
  );
  assert.deepEqual(connectorUrl, {
    kind: "credential_url",
    key: "mcp-secret-77",
    targetPath: "",
  });

  assert.equal(extractCredentialFromInput("plain-key-123"), "plain-key-123");
  assert.equal(
    extractSessionDeepLinkTarget("https://evil.example/not-chat"),
    ""
  );
  assert.equal(sanitizeSessionRedirectPath("//evil.example/remote/chat/x"), "");
  assert.equal(sanitizeSessionRedirectPath("/remote/chat/x\r\nSet-Cookie: a=1"), "");
  assert.equal(sanitizeSessionRedirectPath("/remote/chat/dev1?secret-key=leak&foo=1"), "/remote/chat/dev1?foo=1");

  // 2. Rendered auth page inline script parses without syntax error and embeds exact zh/en/ja hints
  const uiHtml = renderAuthPageHtml({
    mode: "ui",
    lang: "zh",
    serverName: "TestHost",
    hostDisplay: "TestHost",
    deviceId: "dev-mobile-1",
  });
  assert.ok(uiHtml.includes(getAuthSessionLinkHint("zh")));
  assert.ok(uiHtml.includes("err-box.is-info"));
  const scriptMatches = Array.from(uiHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert.ok(scriptMatches.length >= 1);
  for (const m of scriptMatches) {
    assert.doesNotThrow(() => new Function(m[1]), "Inline script in auth-page.js must be valid JS");
  }

  // 3. Server-side /api/ui/login fallback returns SESSION_LINK_WITHOUT_KEY without authenticating
  const { origin } = await startTestUiServer(t);
  const res = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept-language": "zh-CN,zh;q=0.9",
      origin,
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({
      key: "https://mcp-4060-29bh.localmcp.net/remote/chat/dev-mobile-1/codex/session/brand-new-99",
    }),
  });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.code, "SESSION_LINK_WITHOUT_KEY");
  assert.equal(data.redirectPath, "/remote/chat/dev-mobile-1/codex/session/brand-new-99");
  assert.equal(data.error, getAuthSessionLinkHint("zh"));
});

test("Cold-start deep-link helper locks mobileDetailOpen for uncached brand-new sessions and stamps lmcpDetail history state", async () => {
  const cold = resolveColdDeepLinkTarget({
    route: { deviceId: "dev-mobile-1", engine: "codex", sessionId: "brand-new-ms-1" },
    sessions: [{ id: "claude:other-1", engine: "claude", sessionId: "other-1" }],
    initialDetail: null,
    canReply: true,
    untitledLabel: "新会话",
  });
  assert.ok(cold);
  assert.equal(cold.targetId, "codex:brand-new-ms-1");
  assert.equal(cold.mobileDetailOpen, true);
  assert.equal(cold.needsDirectFetch, true);
  assert.equal(cold.matched, null);
  assert.equal(cold.seedSession._coldDeepLinkPending, true);
  assert.equal(cold.seedSession.id, "codex:brand-new-ms-1");
  assert.equal(cold.seedSession.deviceId, "dev-mobile-1");

  // History controller stamps lmcpDetail even when curPath === targetPath on cold start
  const deepUrl = "/remote/chat/dev-mobile-1/codex/session/brand-new-ms-1";
  const stack = [{ state: null, url: deepUrl }];
  let cursor = 0;
  let onPop = null;
  let backToListCount = 0;
  const fakeHistory = {
    get state() {
      return stack[cursor]?.state ?? null;
    },
    pushState(st, _t, url) {
      stack.splice(cursor + 1);
      stack.push({ state: st ? structuredClone(st) : null, url: url || stack[cursor].url });
      cursor = stack.length - 1;
    },
    replaceState(st, _t, url) {
      stack[cursor] = { state: st ? structuredClone(st) : null, url: url || stack[cursor].url };
    },
    go(delta) {
      const next = cursor + Number(delta || 0);
      if (next < 0 || next >= stack.length) return;
      cursor = next;
      const evState = stack[cursor]?.state ? structuredClone(stack[cursor].state) : null;
      queueMicrotask(() => {
        if (onPop) void onPop({ state: evState });
      });
    },
  };
  const ui = {
    mobileOrTablet: true,
    phoneViewport: true,
    tabletViewport: false,
    rightDrawerViewport: true,
    mobileDetailOpen: true,
    rightPanelOpen: false,
    tabletDrawerOpen: false,
    hasModal: false,
    hasMenu: false,
  };
  const ctrl = createMobileHistoryController({
    history: fakeHistory,
    getHref: () => stack[cursor].url,
    getDetailHref: () => deepUrl,
    getPathname: () => stack[cursor].url,
    getSnapshot: () => ({ ...ui, isPhoneDetail: ui.phoneViewport && ui.mobileDetailOpen }),
    getBaseState: () => ({ lmcpDetail: "codex:brand-new-ms-1", lmcpFromList: false }),
    onCloseMenu: () => {
      ui.hasMenu = false;
      return true;
    },
    onRouteBackToList: () => {
      backToListCount += 1;
      ui.mobileDetailOpen = false;
    },
  });
  onPop = (ev) => ctrl.handlePopstate(ev);

  ctrl.scheduleSync({
    immediate: true,
    routeOp: {
      type: "navigate",
      sessionId: "codex:brand-new-ms-1",
      url: deepUrl,
      replace: true,
    },
  });

  assert.equal(stack.length, 1);
  assert.equal(stack[0].url, deepUrl);
  assert.equal(stack[0].state?.lmcpDetail, "codex:brand-new-ms-1");
  assert.equal(stack[0].state?.lmcpFromList, false);

  // Opening and backing out of a menu on a cold-start deep link must NOT kick user back to list
  ui.hasMenu = true;
  ctrl.scheduleSync({ immediate: true });
  assert.equal(stack.length, 2);
  cursor = 0;
  const popRes = await ctrl.handlePopstate({ state: structuredClone(stack[0].state) });
  assert.equal(popRes.handled, "closed-menu");
  assert.equal(backToListCount, 0);
  assert.equal(ui.mobileDetailOpen, true);
  assert.equal(stack[0].url, deepUrl);
});

test("Real mobile browser E2E: keyless link paste hint, SameSite=Lax cookie, and cold-start new session deep-link lock", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python Playwright not available in this environment");
    return;
  }
  const { dir, home, workspace, origin, secret } = await startTestUiServer(t);
  const newSid = "11111111-2222-4333-8444-555555555555";
  const deepPath = `/remote/chat/dev-mobile-1/codex/session/${newSid}`;
  const deepUrl = `${origin}${deepPath}`;

  // Prepare a delayed Codex session file path that the script will materialize AFTER cold-start opens
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "13");
  mkdirSync(codexDir, { recursive: true });
  const codexFile = path.join(codexDir, `rollout-2026-12-13T17-00-00-${newSid}.jsonl`);

  const pyScript = path.join(dir, "e2e_deeplink_samesite.py");
  writeFileSync(
    pyScript,
    `
import json
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
deep_path = sys.argv[2]
deep_url = sys.argv[3]
secret = sys.argv[4]
codex_file = Path(sys.argv[5])
workspace = sys.argv[6]
new_sid = sys.argv[7]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, locale="zh-CN")
    page = ctx.new_page()

    login_calls = []
    page.on("request", lambda req: login_calls.append(req.url) if "/api/ui/login" in req.url else None)

    # Scenario 1: Unauthenticated on /, paste keyless session link -> gentle hint, ZERO login POST, then valid key -> lands on deep link
    page.goto(origin + "/", wait_until="domcontentloaded")
    page.wait_for_selector("#js-pin-input")
    page.fill("#js-pin-input", deep_url)
    page.click("#js-submit-btn")
    page.wait_for_timeout(150)

    err_box = page.locator("#js-err-box")
    assert err_box.is_visible(), "Expected gentle hint banner to be visible"
    assert "is-info" in (err_box.get_attribute("class") or ""), "Expected info notice style, not red error"
    hint_text = err_box.inner_text()
    assert "已识别目标会话链接" in hint_text, f"Unexpected hint: {hint_text}"
    assert page.input_value("#js-pin-input") == "", "Expected input to clear after keyless link detection"
    assert page.locator("#js-pin-input").get_attribute("aria-invalid") == "false"
    assert len(login_calls) == 0, f"Must not submit keyless session link to /api/ui/login, saw: {login_calls}"

    # Now paste connector URL with valid secret -> must navigate straight to the stored deep-link session!
    page.fill("#js-pin-input", f"{origin}/mcp?secret-key={secret}")
    page.click("#js-submit-btn")
    page.wait_for_selector("#cockpit-shell", timeout=15000)

    assert page.evaluate("() => window.location.pathname") == deep_path, f"Expected redirect to {deep_path}, got {page.evaluate('() => window.location.pathname')}"
    shell_cls = page.locator("#cockpit-shell").get_attribute("class") or ""
    assert "is-mobile-detail" in shell_cls, f"Expected mobile detail locked open on cold-start new session, got: {shell_cls}"

    # Verify browser stored cookie as SameSite=Lax
    cookies = ctx.cookies()
    sess_cookies = [c for c in cookies if c["name"] == "lmcp_ui_sess"]
    assert len(sess_cookies) == 1, f"Expected 1 lmcp_ui_sess cookie, got {cookies}"
    assert sess_cookies[0].get("sameSite") == "Lax", f"Expected SameSite=Lax, got {sess_cookies[0]}"

    # Verify history state stamped lmcpDetail
    hist_detail = page.evaluate("() => window.history.state && window.history.state.lmcpDetail")
    assert hist_detail == f"codex:{new_sid}", f"Expected history.state.lmcpDetail=codex:{new_sid}, got {hist_detail}"

    # Now materialize the newly dispatched session file on disk AFTER cold-start opened!
    lines = [
        json.dumps({
            "timestamp": "2026-12-13T09:00:00.000Z",
            "type": "session_meta",
            "payload": {"id": new_sid, "cwd": workspace, "timestamp": "2026-12-13T09:00:00.000Z"}
        }),
        json.dumps({
            "timestamp": "2026-12-13T09:00:01.000Z",
            "type": "response_item",
            "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Cold-start brand-new session message"}]}
        }),
        json.dumps({
            "timestamp": "2026-12-13T09:00:02.000Z",
            "type": "response_item",
            "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Live deep-link hydration succeeded"}]}
        }),
    ]
    codex_file.write_text("\\n".join(lines) + "\\n", encoding="utf-8")

    # Wait for cold-start catch-up retry / live stream to hydrate the timeline without leaving mobile detail!
    page.wait_for_function(
        "() => document.body.innerText.includes('Live deep-link hydration succeeded')",
        timeout=12000,
    )
    assert page.evaluate("() => window.location.pathname") == deep_path
    assert "is-mobile-detail" in (page.locator("#cockpit-shell").get_attribute("class") or "")

    # Scenario 2: Fresh unauthenticated mobile context (with X-Forwarded-For simulating Cloudflare relay) visits deep-link URL directly
    ctx2 = browser.new_context(
        viewport={"width": 390, "height": 844},
        locale="zh-CN",
        extra_http_headers={"X-Forwarded-For": "203.0.113.99"},
    )
    page2 = ctx2.new_page()
    page2.goto(deep_url, wait_until="domcontentloaded")
    page2.wait_for_selector("#js-pin-input")
    page2.fill("#js-pin-input", secret)
    page2.click("#js-submit-btn")
    page2.wait_for_selector("#cockpit-shell", timeout=15000)
    page2.wait_for_function(
        "() => document.body.innerText.includes('Live deep-link hydration succeeded')",
        timeout=12000,
    )
    assert page2.evaluate("() => window.location.pathname") == deep_path
    assert "is-mobile-detail" in (page2.locator("#cockpit-shell").get_attribute("class") or "")

    # Return to mobile list view, open ... menu on relayed session -> shows 云端中转 before WebRTC upgrade or 局域网直连/P2P 直连 once real P2P DataChannel upgrades (never 本机直连/WebSocket/SSE)
    page2.click('.mobile-back-btn')
    page2.wait_for_selector('.topbar-actions [data-action="toggle-topbar-menu"]', state="visible", timeout=3000)
    page2.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page2.wait_for_selector('.topbar-more-net-card [data-net-field="proto"]', timeout=3000)
    relay_state = page2.evaluate("""() => ({
        label: (document.querySelector('.topbar-more-net-card [data-net-field="proto"]')?.textContent || '').trim(),
        p2pActive: Boolean(window.__lmcpNetMetrics?.p2pActive),
    })""")
    relay_label = relay_state["label"]
    if relay_state["p2pActive"]:
        assert relay_label in ("局域网直连", "P2P 直连"), f"Expected P2P upgraded label when p2pActive=true, got: {relay_state}"
    else:
        assert relay_label == "云端中转", f"Expected 云端中转 for relayed session, got: {relay_state}"
    assert "本机直连" not in relay_label and "WebSocket" not in relay_label and "WebRTC" not in relay_label and "SSE" not in relay_label

    ctx2.close()
    ctx.close()
    browser.close()
print("E2E_OK")
`,
    "utf8"
  );

  const run = await runPythonAsync(
    pyBin,
    [pyScript, origin, deepPath, deepUrl, secret, codexFile, workspace, newSid],
    90000
  );
  assert.equal(run.status, 0, `Playwright E2E failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  assert.ok(run.stdout.includes("E2E_OK"), run.stdout);
});

test("Network link-route resolver replaces WebSocket/SSE jargon with accurate trilingual physical path labels (relay/local/lan/p2p)", () => {
  // 1. Public tunnel / domain hostnames always classify as cloud relay (never "direct")
  assert.equal(resolveNetworkLinkRoute({ hostname: "mcp-4060-29bh.localmcp.net", connectionMode: "tunnel" }), "relay");
  assert.equal(resolveNetworkLinkRoute({ hostname: "random-word.trycloudflare.com", connectionMode: "tunnel" }), "relay");
  assert.equal(resolveNetworkLinkRoute({ hostname: "demo.tunnl.gg", connectionMode: "tunnel" }), "relay");
  assert.equal(resolveNetworkLinkRoute({ hostname: "172.32.0.1", connectionMode: "tunnel" }), "relay");
  assert.equal(resolveNetworkLinkRoute({ hostname: "8.8.8.8", connectionMode: "tunnel" }), "relay");
  assert.equal(resolveNetworkLinkRoute({ hostname: "127.0.0.1", connectionMode: "tunnel", isLoopback: false }), "relay");

  // 2. Local loopback hostnames classify as local direct
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(resolveNetworkLinkRoute({ hostname: "localhost", connectionMode: "tunnel", isLoopback: true }), "local");
  assert.equal(resolveNetworkLinkRoute({ hostname: "127.0.0.1", connectionMode: "local", isLoopback: true }), "local");

  // 3. Private LAN IP / mDNS hostnames classify as LAN direct
  for (const host of ["192.168.1.25", "10.0.0.5", "172.16.0.1", "172.31.255.254", "169.254.10.2", "[fe80::1]", "[fd12::1]", "macbook.local", "devbox.lan"]) {
    assert.equal(isLanPrivateHostname(host), true, `Expected ${host} to be LAN private`);
    assert.equal(resolveNetworkLinkRoute({ hostname: host, connectionMode: "tunnel" }), "lan");
  }

  // 4. Reserved P2P enum classifies as p2p direct
  assert.equal(
    resolveNetworkLinkRoute({ hostname: "mcp-4060-29bh.localmcp.net", connectionMode: "tunnel", linkRouteOverride: "p2p" }),
    "p2p"
  );

  // 5. Trilingual copy defines accurate human-readable labels with zero WebSocket/SSE jargon
  assert.equal(UI_LOCALES.zh.workbench.netRouteRelay, "云端中转");
  assert.equal(UI_LOCALES.zh.workbench.netRouteLocal, "本机直连");
  assert.equal(UI_LOCALES.zh.workbench.netRouteLan, "局域网直连");
  assert.equal(UI_LOCALES.zh.workbench.netRouteP2p, "P2P 直连");
  assert.equal(UI_LOCALES.zh.workbench.rttReconnecting, "重连中");

  assert.equal(UI_LOCALES.en.workbench.netRouteRelay, "Cloud Relay");
  assert.equal(UI_LOCALES.en.workbench.netRouteLocal, "Local Direct");
  assert.equal(UI_LOCALES.en.workbench.netRouteLan, "LAN Direct");
  assert.equal(UI_LOCALES.en.workbench.netRouteP2p, "P2P Direct");

  assert.equal(UI_LOCALES.ja.workbench.netRouteRelay, "クラウド中継");
  assert.equal(UI_LOCALES.ja.workbench.netRouteLocal, "ローカル直結");
  assert.equal(UI_LOCALES.ja.workbench.netRouteLan, "LAN 直結");
  assert.equal(UI_LOCALES.ja.workbench.netRouteP2p, "P2P 直結");

  for (const locale of ["zh", "en", "ja"]) {
    const wb = UI_LOCALES[locale].workbench;
    assert.equal(wb.netProtoWs, undefined);
    assert.equal(wb.netProtoSse, undefined);
    assert.equal(wb.netProtoShortWs, undefined);
    assert.equal(wb.netProtoShortSse, undefined);
  }
});
