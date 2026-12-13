import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  computeDesiredLayerStack,
  createMobileHistoryController,
  evaluateSwipeDirectionLock,
  IOS_EDGE_GUARD_PX,
  isPointInIosEdgeHotZone,
  isSwipeBlockedTarget,
  resolveSwipeTransitionMode,
  shouldCommitSwipe,
  SWIPE_DIR_LOCK_RATIO,
} from "../../src/ui/public/mobile-nav-helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs = bin === "py" ? ["-3", "-c", "import playwright; print('ok')"] : ["-c", "import playwright; print('ok')"];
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
      try { child.kill(); } catch {}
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

function createFakeHistoryEnvironment(initialUrl = "/remote/chat/dev1", initialState = { lmcpList: true }) {
  const stack = [{ state: initialState, url: initialUrl }];
  let cursor = 0;
  let onPop = null;

  const history = {
    get length() {
      return stack.length;
    },
    get state() {
      return stack[cursor]?.state ?? null;
    },
    pushState(state, _title, url) {
      stack.splice(cursor + 1);
      stack.push({ state: state ? structuredClone(state) : null, url: url || stack[cursor].url });
      cursor = stack.length - 1;
    },
    replaceState(state, _title, url) {
      stack[cursor] = { state: state ? structuredClone(state) : null, url: url || stack[cursor].url };
    },
    go(delta) {
      const nextIdx = cursor + Number(delta || 0);
      if (nextIdx < 0 || nextIdx >= stack.length) return;
      cursor = nextIdx;
      const evState = stack[cursor]?.state ? structuredClone(stack[cursor].state) : null;
      queueMicrotask(() => {
        if (typeof onPop === "function") {
          void onPop({ state: evState });
        }
      });
    },
    back() {
      history.go(-1);
    },
  };

  return {
    history,
    stack,
    getCursor: () => cursor,
    getCurrentUrl: () => stack[cursor]?.url || "",
    setPopListener: (fn) => {
      onPop = fn;
    },
    async triggerUserBack() {
      if (cursor <= 0) return null;
      cursor -= 1;
      const evState = stack[cursor]?.state ? structuredClone(stack[cursor].state) : null;
      return onPop ? await onPop({ state: evState }) : null;
    },
    async flushAsync() {
      await new Promise((r) => setTimeout(r, 15));
    },
  };
}

test("Swipe gesture guards enforce 18px iOS edge zone, 1.8x directional lock, blocked code/table targets & 3-column resolver", () => {
  assert.equal(IOS_EDGE_GUARD_PX, 18);
  assert.equal(SWIPE_DIR_LOCK_RATIO, 1.8);

  // iOS Safari 18px left & right edge hot-zone guard
  assert.equal(isPointInIosEdgeHotZone(0, 390), true);
  assert.equal(isPointInIosEdgeHotZone(18, 390), true);
  assert.equal(isPointInIosEdgeHotZone(19, 390), false);
  assert.equal(isPointInIosEdgeHotZone(371, 390), false);
  assert.equal(isPointInIosEdgeHotZone(372, 390), true);
  assert.equal(isPointInIosEdgeHotZone(389, 390), true);

  // Direction lock |dx| > 1.8 * |dy|
  assert.equal(evaluateSwipeDirectionLock(6, 2), "pending");
  assert.equal(evaluateSwipeDirectionLock(18, 10), "rejected");
  assert.equal(evaluateSwipeDirectionLock(19, 10), "right");
  assert.equal(evaluateSwipeDirectionLock(-19, 10), "left");
  assert.equal(evaluateSwipeDirectionLock(15, 25), "rejected");

  // 3-column spatial transition resolver across Phone & Tablet
  assert.equal(
    resolveSwipeTransitionMode({ direction: "right", isPhone: true, mobileDetailOpen: true }),
    "close-detail"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isPhone: true, mobileDetailOpen: true }),
    "open-right"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "right", isPhone: true, mobileDetailOpen: true, rightPanelOpen: true }),
    "close-right"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isPhone: true, mobileDetailOpen: true, rightPanelOpen: true }),
    ""
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isPhone: true, mobileDetailOpen: false, hasActiveSession: true }),
    "open-detail"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isPhone: true, mobileDetailOpen: false, hasActiveSession: false }),
    ""
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "right", isTablet: true, tabletDrawerOpen: false, rightPanelOpen: false }),
    "open-left"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isTablet: true, tabletDrawerOpen: true }),
    "close-left"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "left", isTablet: true, tabletDrawerOpen: false, rightPanelOpen: false }),
    "open-right"
  );
  assert.equal(
    resolveSwipeTransitionMode({ direction: "right", isTablet: true, rightPanelOpen: true }),
    "close-right"
  );

  // Commit distance vs directional velocity
  assert.equal(shouldCommitSwipe({ distancePx: 40, containerWidth: 390, velocityPxPerMs: 0.1 }), false);
  assert.equal(shouldCommitSwipe({ distancePx: 88, containerWidth: 390, velocityPxPerMs: 0.1 }), true);
  assert.equal(shouldCommitSwipe({ distancePx: 42, containerWidth: 390, velocityPxPerMs: 0.45 }), true);

  // Blocked element checks (<pre>, <table>, editor, textarea, horizontal scroller, active selection)
  const makeNode = (tag, extra = {}) => ({
    tagName: tag,
    classList: { contains: (c) => (extra.classes || []).includes(c) },
    closest: (sel) => {
      if (extra.matchesClosest) return extra.matchesClosest(sel);
      return null;
    },
    parentElement: extra.parentElement || null,
    scrollWidth: extra.scrollWidth ?? 100,
    clientWidth: extra.clientWidth ?? 100,
    style: extra.style || {},
  });

  const preChild = makeNode("SPAN", {
    matchesClosest: (sel) => (sel.includes("pre") ? preChild : null),
  });
  const tableChild = makeNode("TD", {
    parentElement: makeNode("TABLE"),
  });
  const editorNode = makeNode("TEXTAREA");
  const horizScroller = makeNode("DIV", {
    scrollWidth: 640,
    clientWidth: 320,
    style: { overflowX: "auto" },
  });
  const normalTimelineCard = makeNode("DIV", {
    classes: ["timeline-scroll"],
    scrollWidth: 360,
    clientWidth: 360,
  });

  assert.equal(isSwipeBlockedTarget(preChild), true);
  assert.equal(isSwipeBlockedTarget(tableChild), true);
  assert.equal(isSwipeBlockedTarget(editorNode), true);
  assert.equal(isSwipeBlockedTarget(horizScroller), true);
  assert.equal(isSwipeBlockedTarget(normalTimelineCard), false);
  assert.equal(isSwipeBlockedTarget(normalTimelineCard, { getSelectionText: () => "selected text" }), true);
});

test("Mobile history stack controller enforces strict 4-tier pop priority, manual close cleanup & re-entrancy lock", async () => {
  const env = createFakeHistoryEnvironment("/remote/chat/dev1", { lmcpList: true });
  const ui = {
    mobileOrTablet: true,
    phoneViewport: true,
    tabletViewport: false,
    rightDrawerViewport: true,
    mobileDetailOpen: false,
    rightPanelOpen: false,
    tabletDrawerOpen: false,
    hasModal: false,
    hasMenu: false,
    selectedId: "",
  };

  const ctrl = createMobileHistoryController({
    history: env.history,
    getHref: () => env.getCurrentUrl(),
    getDetailHref: () => "/remote/chat/dev1/codex/session/s1",
    getPathname: () => env.getCurrentUrl(),
    getSnapshot: () => ({
      ...ui,
      isPhoneDetail: ui.phoneViewport && ui.mobileDetailOpen,
    }),
    getBaseState: () =>
      ui.mobileDetailOpen
        ? { lmcpDetail: ui.selectedId, lmcpFromList: true }
        : { lmcpList: true },
    onCloseMenu: () => {
      ui.hasMenu = false;
      return true;
    },
    onCloseModal: () => {
      ui.hasModal = false;
      return true;
    },
    onCloseDrawer: () => {
      ui.rightPanelOpen = false;
      ui.tabletDrawerOpen = false;
      return true;
    },
    onRouteBackToList: () => {
      ui.mobileDetailOpen = false;
    },
  });
  env.setPopListener((ev) => ctrl.handlePopstate(ev));

  assert.deepEqual(
    computeDesiredLayerStack({
      mobileOrTablet: true,
      rightDrawerViewport: true,
      rightPanelOpen: true,
      hasModal: true,
      hasMenu: true,
    }),
    ["right-panel", "modal", "menu"]
  );

  // 1. Navigate list -> detail
  ui.selectedId = "codex:s1";
  ui.mobileDetailOpen = true;
  ctrl.scheduleSync({
    immediate: true,
    routeOp: { type: "navigate", sessionId: "codex:s1", url: "/remote/chat/dev1/codex/session/s1", replace: false },
  });
  assert.equal(env.getCursor(), 1);
  assert.equal(env.getCurrentUrl(), "/remote/chat/dev1/codex/session/s1");

  // 2. Open rightPanel -> modal -> menu (3 synthetic layers)
  ui.rightPanelOpen = true;
  ctrl.scheduleSync({ immediate: true });
  ui.hasModal = true;
  ctrl.scheduleSync({ immediate: true });
  ui.hasMenu = true;
  ctrl.scheduleSync({ immediate: true });
  assert.deepEqual(ctrl.getCommittedStack(), ["right-panel", "modal", "menu"]);
  assert.equal(env.getCursor(), 4);

  // 3. Back #1 -> closes menu only
  let res = await env.triggerUserBack();
  assert.equal(res.handled, "closed-menu");
  assert.equal(ui.hasMenu, false);
  assert.equal(ui.hasModal, true);
  assert.equal(ui.rightPanelOpen, true);
  assert.equal(ui.mobileDetailOpen, true);

  // 4. Back #2 -> closes modal only (rightPanel stays open)
  res = await env.triggerUserBack();
  assert.equal(res.handled, "closed-modal");
  assert.equal(ui.hasModal, false);
  assert.equal(ui.rightPanelOpen, true);
  assert.equal(ui.mobileDetailOpen, true);

  // 5. Back #3 -> closes rightPanel & stays smoothly on chat detail
  res = await env.triggerUserBack();
  assert.equal(res.handled, "closed-drawer");
  assert.equal(ui.rightPanelOpen, false);
  assert.equal(ui.mobileDetailOpen, true);
  assert.equal(env.getCurrentUrl(), "/remote/chat/dev1/codex/session/s1");

  // 6. Back #4 -> returns to session list
  res = await env.triggerUserBack();
  assert.equal(res.handled, "closed-detail");
  assert.equal(ui.mobileDetailOpen, false);
  assert.equal(env.getCurrentUrl(), "/remote/chat/dev1");

  // 7. Manual close cleanup + re-entrancy lock: open detail -> open rightPanel -> close via X -> single Back returns to list!
  ui.mobileDetailOpen = true;
  ctrl.scheduleSync({
    immediate: true,
    routeOp: { type: "navigate", sessionId: "codex:s1", url: "/remote/chat/dev1/codex/session/s1", replace: false },
  });
  ui.rightPanelOpen = true;
  ctrl.scheduleSync({ immediate: true });
  assert.equal(env.getCursor(), 2);

  // Manual close via X
  ui.rightPanelOpen = false;
  ctrl.scheduleSync({ immediate: true });
  await env.flushAsync();
  assert.equal(ctrl.getSuppressedPopCount(), 0);
  assert.equal(ui.mobileDetailOpen, true);
  assert.equal(env.getCursor(), 1);

  // Next single user Back must immediately exit detail to list!
  res = await env.triggerUserBack();
  assert.equal(res.handled, "closed-detail");
  assert.equal(ui.mobileDetailOpen, false);
  assert.equal(env.getCursor(), 0);
  assert.equal(env.getCurrentUrl(), "/remote/chat/dev1");
});

test("Mobile & Tablet Playwright E2E verifies Android Back layering, manual close lock, 3-column spatial swipes & anti-false-trigger guards", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-nav-e2e-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "demo-repo");
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, "README.md"), "# Mobile Nav Demo\n\nLine 2\n", "utf8");

  const sid1 = "11111111-1111-4111-8111-111111111111";
  const sid2 = "22222222-2222-4222-8222-222222222222";

  const secret = "mobile-nav-gesture-e2e-secret";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "MobileNavHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        {
          probe: () => ({
            engine: "antigravity",
            installed: true,
            available: true,
            running: true,
            supportsPush: true,
            foregroundPush: true,
          }),
        },
      ],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  for (const [sid, prompt, reply] of [
    [
      sid1,
      "Inspect code and table formatting",
      [
        "Here is a wide code block and wide table:",
        "",
        "```javascript",
        "const veryLongVariableNameForHorizontalScrollingVerification = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';",
        "```",
        "",
        "| ColumnAlpha | ColumnBeta | ColumnGamma | ColumnDelta | ColumnEpsilon |",
        "| --- | --- | --- | --- | --- |",
        "| alpha_long_value_1234567890 | beta_long_value_1234567890 | gamma_long_value_1234567890 | delta_long_value_1234567890 | epsilon_long_value_1234567890 |",
        "",
        `![LocalMCP Icon](${origin}/assets/icon.svg)`,
      ].join("\n"),
    ],
    [sid2, "Second session prompt", "Second session reply ready."],
  ]) {
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: prompt }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: reply }),
      ].join("\n") + "\n",
      "utf8"
    );
  }
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const pyScript = `
import sys, time
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
sid1_full = sys.argv[3]
sid2_full = sys.argv[4]
ck_name, ck_val = cookie_pair.split("=", 1)

def touch_swipe(cdp, x1, y1, x2, y2, steps=10):
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchStart",
        "touchPoints": [{"x": round(x1), "y": round(y1), "id": 1}]
    })
    for i in range(1, steps + 1):
        t = i / steps
        cx = x1 + (x2 - x1) * t
        cy = y1 + (y2 - y1) * t
        cdp.send("Input.dispatchTouchEvent", {
            "type": "touchMove",
            "touchPoints": [{"x": round(cx), "y": round(cy), "id": 1}]
        })
        time.sleep(0.012)
    cdp.send("Input.dispatchTouchEvent", {
        "type": "touchEnd",
        "touchPoints": []
    })

with sync_playwright() as p:
    browser = None
    for ch in ("msedge", "chrome", None):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    # ---- PART A: PHONE (390x844) ----
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_session_view', 'recent'); localStorage.setItem('lmcp_ui_right_open', '0'); }")
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector(f'.session-item[data-id="{sid1_full}"]', timeout=10000)

    # 1. Enter session detail -> open right panel -> open create modal -> strict 3-layer history.back()
    page.click(f'.session-item[data-id="{sid1_full}"]')
    page.wait_for_selector('#timeline-region .md-pre', timeout=10000)
    page.wait_for_selector('#timeline-region .md-table-wrap', timeout=10000)
    page.wait_for_timeout(40)

    page.click('.detail-header-actions [data-action="toggle-right-panel"]')
    page.wait_for_selector('#right-pane-region [data-tab="files"]', timeout=5000)
    page.wait_for_timeout(50)
    assert page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')")

    # Open modal over right panel (or create modal triggered cleanly)
    page.locator('#detail-header-region [data-action="open-create"]').evaluate('el => el.click()')
    page.wait_for_selector('.modal-card', timeout=5000)
    page.wait_for_timeout(50)

    # Back #1: must close modal ONLY, right panel remains open
    page.evaluate("() => history.back()")
    page.wait_for_timeout(80)
    st1 = page.evaluate("""() => ({
        modal: Boolean(document.querySelector('.modal-card')),
        rightOpen: document.getElementById('cockpit-body').classList.contains('right-panel-open'),
        detailOpen: document.getElementById('cockpit-shell').classList.contains('is-mobile-detail'),
    })""")
    assert not st1["modal"] and st1["rightOpen"] and st1["detailOpen"], f"Back #1 expected modal closed only: {st1}"

    # Back #2: must close right panel ONLY, smoothly returning to active detail page
    page.evaluate("() => history.back()")
    page.wait_for_timeout(220)
    st2 = page.evaluate("""() => ({
        rightOpen: document.getElementById('cockpit-body').classList.contains('right-panel-open'),
        detailOpen: document.getElementById('cockpit-shell').classList.contains('is-mobile-detail'),
        hasTimeline: Boolean(document.getElementById('timeline-region')),
    })""")
    assert not st2["rightOpen"] and st2["detailOpen"] and st2["hasTimeline"], f"Back #2 expected right panel closed & stay in detail: {st2}"

    # Back #3: no overlay/drawer open -> returns to session list + shows active return bar
    page.evaluate("() => history.back()")
    page.wait_for_timeout(100)
    st3 = page.evaluate("""() => ({
        detailOpen: document.getElementById('cockpit-shell').classList.contains('is-mobile-detail'),
        returnBarVisible: Boolean(document.getElementById('mobile-active-return-bar') && getComputedStyle(document.getElementById('mobile-active-return-bar')).display !== 'none'),
    })""")
    assert not st3["detailOpen"] and st3["returnBarVisible"], f"Back #3 expected return to list with active return bar: {st3}"

    # 2. Manual X close cleanup + re-entrancy lock: re-enter via return bar -> open right panel -> click X -> single history.back() returns to list
    page.click('#mobile-active-return-bar')
    page.wait_for_timeout(60)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')")
    page.click('.detail-header-actions [data-action="toggle-right-panel"]')
    page.wait_for_timeout(200)
    assert page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')")
    page.click('#right-pane-region [data-action="toggle-right-panel"]')
    page.wait_for_timeout(200)
    assert not page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')")
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')")

    # Single Back must now IMMEDIATELY exit detail back to list!
    page.evaluate("() => history.back()")
    page.wait_for_timeout(100)
    assert not page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Expected single Back after manual close to return to list"

    # 3. Left swipe on list with active session returns straight to chat detail
    touch_swipe(cdp, 310, 320, 120, 324)
    page.wait_for_timeout(240)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Left swipe on list should re-open active chat"

    # 4. Anti-false-trigger guards inside chat detail
    # 4a. iOS 18px left edge hot-zone (startX = 10)
    touch_swipe(cdp, 10, 320, 180, 322)
    page.wait_for_timeout(220)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "18px left edge swipe must not hijack system back"

    # 4b. iOS 18px right edge hot-zone (startX = 382)
    touch_swipe(cdp, 382, 320, 210, 322)
    page.wait_for_timeout(220)
    assert not page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "18px right edge swipe must not open right panel"

    # 4c. Vertical / diagonal scroll (dy=70, dx=25)
    touch_swipe(cdp, 150, 320, 175, 390)
    page.wait_for_timeout(220)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Diagonal/vertical swipe must be rejected"

    # 4d. Swipe starting inside <pre> code block
    pre_box = page.locator('#timeline-region .md-pre').first.bounding_box()
    assert pre_box is not None
    touch_swipe(cdp, pre_box["x"] + 40, pre_box["y"] + 16, pre_box["x"] + 210, pre_box["y"] + 18)
    page.wait_for_timeout(220)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Swipe inside <pre> must not trigger navigation"

    # 4e. Swipe starting inside <table>
    tbl_box = page.locator('#timeline-region .md-table-wrap').first.bounding_box()
    assert tbl_box is not None
    touch_swipe(cdp, tbl_box["x"] + 40, tbl_box["y"] + 16, tbl_box["x"] + 210, tbl_box["y"] + 18)
    page.wait_for_timeout(220)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Swipe inside <table> must not trigger navigation"

    # 4f. Swipe starting inside composer <textarea>
    ta_box = page.locator('#composer-input').bounding_box()
    assert ta_box is not None
    touch_swipe(cdp, ta_box["x"] + 40, ta_box["y"] + 12, ta_box["x"] + 200, ta_box["y"] + 12)
    page.wait_for_timeout(220)
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Swipe inside textarea must not trigger navigation"

    # 5. Spatial 3-column swipes on Phone Detail:
    # 5a. Swipe left -> opens right workspace panel
    touch_swipe(cdp, 310, 160, 120, 164)
    page.wait_for_timeout(240)
    assert page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Left swipe in detail should open right panel"

    # 5b. Swipe right on right panel -> closes right workspace panel back to detail
    touch_swipe(cdp, 60, 28, 250, 30)
    page.wait_for_timeout(240)
    assert not page.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Right swipe in right panel should close it"
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Closing right panel must keep detail view open"

    # 5b2. Click inline image -> opens lightbox modal -> Back closes lightbox while preserving detail
    page.click('#timeline-region .md-img')
    page.wait_for_selector('.lightbox-modal-card', timeout=4000)
    page.evaluate("() => history.back()")
    page.wait_for_timeout(120)
    assert not page.evaluate("() => Boolean(document.querySelector('.lightbox-modal-card'))"), "Back should close image lightbox"
    assert page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Closing lightbox must stay on chat detail"

    # 5c. Swipe right on detail -> exits to session list
    touch_swipe(cdp, 60, 160, 260, 164)
    page.wait_for_timeout(260)
    assert not page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')"), "Right swipe in detail should return to list"

    phone_overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert phone_overflow <= 1, f"Phone overflow {phone_overflow}px"
    ctx.close()

    # ---- PART B: TABLET (768x1024) ----
    tctx = browser.new_context(viewport={"width": 768, "height": 1024}, has_touch=True, is_mobile=True)
    tctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    tpage = tctx.new_page()
    tcdp = tctx.new_cdp_session(tpage)
    tpage.on("pageerror", lambda e: errors.append(str(e)))
    tpage.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    tpage.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    tpage.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '0'); }")
    tpage.goto(origin + "/remote/chat", wait_until="networkidle")
    tpage.wait_for_selector('#detail-header-region', timeout=10000)

    # Swipe right -> opens tabletDrawerOpen
    touch_swipe(tcdp, 80, 260, 300, 264)
    tpage.wait_for_timeout(240)
    assert tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('tablet-drawer-open')"), "Right swipe on tablet should open left drawer"

    # Android Back -> closes tabletDrawerOpen
    tpage.evaluate("() => history.back()")
    tpage.wait_for_timeout(220)
    assert not tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('tablet-drawer-open')"), "Back should close tablet drawer"

    # Open via button -> swipe left closes tabletDrawerOpen
    tpage.click('#detail-header-region [data-action="toggle-tablet-drawer"]')
    tpage.wait_for_timeout(220)
    assert tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('tablet-drawer-open')")
    touch_swipe(tcdp, 260, 300, 70, 304)
    tpage.wait_for_timeout(240)
    assert not tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('tablet-drawer-open')"), "Left swipe should close tablet drawer"

    # Swipe left from chat -> opens rightPanelOpen, then swipe right closes it
    touch_swipe(tcdp, 680, 260, 460, 264)
    tpage.wait_for_timeout(240)
    assert tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Left swipe on tablet should open right panel"
    touch_swipe(tcdp, 460, 260, 680, 264)
    tpage.wait_for_timeout(240)
    assert not tpage.evaluate("() => document.getElementById('cockpit-body').classList.contains('right-panel-open')"), "Right swipe on tablet should close right panel"

    # Tap session inside tabletDrawerOpen switches session cleanly without async popstate clobber
    tpage.click('#detail-header-region [data-action="toggle-tablet-drawer"]')
    tpage.wait_for_timeout(220)
    tpage.click(f'.session-item[data-id="{sid2_full}"]')
    tpage.wait_for_timeout(240)
    switched = tpage.evaluate("""() => ({
        drawerOpen: document.getElementById('cockpit-body').classList.contains('tablet-drawer-open'),
        url: window.location.pathname,
    })""")
    assert not switched["drawerOpen"] and sid2_full.split(":")[1] in switched["url"], f"Tablet drawer session switch failed: {switched}"

    tablet_overflow = tpage.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert tablet_overflow <= 1, f"Tablet overflow {tablet_overflow}px"
    assert not errors, f"Console/page errors: {errors}"
    print("MOBILE_BACK_SWIPE_E2E_OK")
    tctx.close()
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, `antigravity:${sid1}`, `antigravity:${sid2}`], 75000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.equal(pyRes.status, 0, `Mobile back & swipe E2E failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.match(pyRes.stdout, /MOBILE_BACK_SWIPE_E2E_OK/);
});
