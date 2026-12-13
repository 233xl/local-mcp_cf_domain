import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SUB_13PX_RE = /font-size:\s*(?:1[0-2](?:\.\d+)?|[0-9](?:\.\d+)?)\s*px/gi;
const ANY_PX_RADIUS_RE = /border-radius:\s*([0-9]+(?:\.[0-9]+)?)\s*px/gi;

function findOversizedPxRadii(cssText) {
  const hits = [];
  for (const m of String(cssText || "").matchAll(ANY_PX_RADIUS_RE)) {
    const val = Number(m[1]);
    if (val > 3 && val !== 999 && val !== 9999) {
      hits.push(m[0]);
    }
  }
  return hits;
}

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

test("Web UI gate enforces modular 64px grid tokens, >=13px font floor, <=3px border-radius, and Lucide icons", () => {
  const cssSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "styles.css"), "utf8");
  const appSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  const portalSrc = readFileSync(path.join(REPO_ROOT, "src", "core", "portal-page.js"), "utf8");
  const authSrc = readFileSync(path.join(REPO_ROOT, "src", "core", "auth-page.js"), "utf8");

  for (const [label, content] of [
    ["src/ui/public/styles.css", cssSrc],
    ["src/ui/public/app.js", appSrc],
    ["src/core/portal-page.js", portalSrc],
    ["src/core/auth-page.js", authSrc],
  ]) {
    const smallFonts = content.match(SUB_13PX_RE);
    assert.equal(smallFonts, null, `${label} must not contain font-size < 13px (found: ${smallFonts})`);
    const largeRadii = findOversizedPxRadii(content);
    assert.equal(largeRadii.length, 0, `${label} must not contain border-radius > 3px (found: ${largeRadii})`);
  }

  // Legacy arbitrary button widths must remain retired
  assert.equal(cssSrc.includes("--edge-action-w"), false, "Deprecated --edge-action-w must stay removed");
  for (const forbiddenWidth of ["width: 88px", "width: 112px", "width: 138px"]) {
    assert.equal(cssSrc.includes(forbiddenWidth), false, `Forbidden non-modular ${forbiddenWidth} in styles.css`);
  }

  // Modular tokens & right-pane bilateral alignment default formula must stay intact
  assert.match(cssSrc, /--btn-mod-w:\s*128px;/);
  assert.match(cssSrc, /--btn-icon-mod-w:\s*32px;/);
  assert.match(cssSrc, /--grid-gap:\s*8px;/);
  assert.match(cssSrc, /--pane-resizer-w:\s*8px;/);
  assert.match(cssSrc, /--right-pane-default-w:\s*calc\(var\(--btn-mod-w\)\s*\*\s*3\s*\+\s*var\(--grid-gap\)\s*\*\s*2\s*\+\s*var\(--edge-x\)\);/);

  // No raw ASCII >_ badge in auth-page
  assert.equal(authSrc.includes("&gt;_"), false, "auth-page.js must use Lucide SVG instead of ASCII >_");
  assert.equal(portalSrc.includes("js-slot-desc"), false, "portal-page.js reserved slot must omit redundant desc prose");

  // Portal & auth pages must enforce U = 64px modular widths and uniform 32px topbar control height
  for (const [label, src] of [
    ["src/core/portal-page.js", portalSrc],
    ["src/core/auth-page.js", authSrc],
  ]) {
    assert.match(src, /--grid-unit:\s*64px;/, `${label} missing --grid-unit: 64px`);
    assert.match(src, /--btn-h:\s*32px;/, `${label} missing --btn-h: 32px`);
    assert.match(src, /--btn-mod-w:\s*128px;/, `${label} missing --btn-mod-w: 128px`);
    assert.match(src, /width:\s*calc\(var\(--grid-unit\)\s*\*\s*4\);/, `${label} .lang-seg must use 4U width`);
  }
  assert.match(authSrc, /width:\s*calc\(var\(--grid-unit\)\s*\*\s*3\);/, "auth-page.js oauth 3-lang seg must use 3U width");

  // Verify JS pane bounds math across desktop/ultrawide/tablet tiers
  const fnMatch = appSrc.match(/const MOD_BTN_W =[\s\S]*?function getPaneTierBounds\(\)[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Expected MOD_BTN_W + getPaneTierBounds in app.js");
  const evalBounds = new Function(
    "window",
    `${fnMatch[0]}; return getPaneTierBounds();`
  );
  assert.equal(evalBounds({ innerWidth: 1440 }).rightDefault, 416);
  assert.equal(evalBounds({ innerWidth: 2560 }).rightDefault, 424);
  assert.equal(evalBounds({ innerWidth: 1180 }).rightIsOverlay, true);
});

test("Web Console Playwright 7-viewport x 3-locale alignment, overflow, computed font >=13px, and modal gate", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-ui-layout-gate-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "eeee1111-2222-4333-8444-ffffffffffff";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Verify modular Web UI alignment" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
        tool_calls: [
          {
            id: "tc_layout_wait_1",
            name: "ask_question",
            args: { questions: JSON.stringify([{ question: "Continue layout verification?", is_multi_select: false, options: ["Yes"] }]) },
          },
        ],
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "ui-layout-gate-secret-98765";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "LayoutGateHost",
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
          probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }),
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
  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${agSid}`;

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") || "";
  const cookiePair = setCookie.split(";", 1)[0];
  assert.ok(cookiePair.includes("="), `Missing session cookie: ${setCookie}`);

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
session_url = sys.argv[2]
cookie_pair = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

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

    def inspect_common(page, label, check_radius=True):
        res = page.evaluate("""({checkRadius}) => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
            const badRadii = [];
            const circularClasses = ['status-dot', 'theme-dot', 'tool-sep', 'composer-mode-dot', 'composer-plus-dot', 'project-running-dot', 'timeline-running-dot', 'ask-card-dot', 'toast-dot'];
            for (const el of document.querySelectorAll('*')) {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const hasDirectText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasDirectText) {
                    const fs = parseFloat(st.fontSize);
                    if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
                }
                const isCircleDot = circularClasses.some((c) => el.classList.contains(c)) || (el.classList.contains('ask-opt-indicator') && !el.classList.contains('is-multi'));
                if (checkRadius && !isCircleDot && String(st.borderTopLeftRadius || '').endsWith('px')) {
                    const rad = parseFloat(st.borderTopLeftRadius || '0');
                    if (rad > 3.1) {
                        badRadii.push([el.tagName, el.className, rad]);
                    }
                }
            }
            return { overflow, smallFonts, badRadii };
        }""", {"checkRadius": check_radius})
        assert res["overflow"] <= 1, f"{label}: horizontal overflow {res['overflow']}px"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts: {res['smallFonts'][:5]}"
        assert len(res["badRadii"]) == 0, f"{label}: border-radius > 3px: {res['badRadii'][:5]}"

    # 1. Check Unauthenticated Auth Page + Authenticated Portal Page
    anon_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    anon_page = anon_ctx.new_page()
    anon_errs = []
    anon_page.on("pageerror", lambda e: anon_errs.append(str(e)))
    anon_page.goto(origin + "/", wait_until="networkidle")
    inspect_common(anon_page, "auth-1440")
    auth_ctrl = anon_page.evaluate("""() => {
        const grab = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { w: r.width, h: r.height, clipped: el.scrollWidth > el.clientWidth + 1 };
        };
        return { theme: grab('#js-theme-btn'), lang: grab('.lang-seg') };
    }""")
    assert auth_ctrl["theme"] and abs(auth_ctrl["theme"]["w"] - 128) <= 1 and abs(auth_ctrl["theme"]["h"] - 32) <= 1, f"auth-1440 theme: {auth_ctrl['theme']}"
    assert auth_ctrl["lang"] and abs(auth_ctrl["lang"]["w"] - 256) <= 1 and abs(auth_ctrl["lang"]["h"] - 32) <= 1, f"auth-1440 lang: {auth_ctrl['lang']}"
    assert not auth_ctrl["theme"]["clipped"] and not auth_ctrl["lang"]["clipped"], f"auth-1440 clipped: {auth_ctrl}"
    anon_page.set_viewport_size({"width": 375, "height": 812})
    inspect_common(anon_page, "auth-375")
    assert not anon_errs, f"auth-1440 errors: {anon_errs}"
    anon_ctx.close()

    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(origin + "/", wait_until="networkidle")
    inspect_common(page, "portal-1440")
    for plang in ("zh", "en", "ja"):
        page.click(f'.lang-opt[data-lang="{plang}"]')
        page.wait_for_timeout(40)
        pctrl = page.evaluate("""() => {
            const grab = (sel) => {
                const el = document.querySelector(sel);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { w: r.width, h: r.height, clipped: el.scrollWidth > el.clientWidth + 1 };
            };
            return { lang: grab('.lang-seg'), theme: grab('#js-theme-btn'), logout: grab('#js-logout-btn') };
        }""")
        assert pctrl["lang"] and abs(pctrl["lang"]["w"] - 256) <= 1 and abs(pctrl["lang"]["h"] - 32) <= 1, f"portal-1440 {plang} lang: {pctrl['lang']}"
        assert pctrl["theme"] and abs(pctrl["theme"]["w"] - 128) <= 1 and abs(pctrl["theme"]["h"] - 32) <= 1, f"portal-1440 {plang} theme: {pctrl['theme']}"
        assert pctrl["logout"] and abs(pctrl["logout"]["w"] - 128) <= 1 and abs(pctrl["logout"]["h"] - 32) <= 1, f"portal-1440 {plang} logout: {pctrl['logout']}"
        assert not pctrl["lang"]["clipped"] and not pctrl["theme"]["clipped"] and not pctrl["logout"]["clipped"], f"portal-1440 {plang} clipped: {pctrl}"
    page.set_viewport_size({"width": 375, "height": 812})
    inspect_common(page, "portal-375")
    pctrl_mob = page.evaluate("""() => {
        const h = (sel) => {
            const el = document.querySelector(sel);
            return el ? el.getBoundingClientRect().height : null;
        };
        return { lang: h('.lang-seg'), theme: h('#js-theme-btn'), logout: h('#js-logout-btn') };
    }""")
    for k, hv in pctrl_mob.items():
        assert hv is not None and abs(hv - 32) <= 1, f"portal-375 {k} height={hv} != 32"

    # 2. Desktop alignment checks across 1440x900 & 2560x1080 and 3 locales (zh, en, ja)
    for lang in ("zh", "en", "ja"):
        for vw, vh in ((1440, 900), (2560, 1080), (1180, 820), (1024, 768)):
            page.set_viewport_size({"width": vw, "height": vh})
            page.goto(session_url, wait_until="networkidle")
            page.evaluate("""(lang) => {
                localStorage.setItem('lmcp_ui_lang', lang);
                localStorage.removeItem('lmcp_ui_right_w');
                localStorage.setItem('lmcp_ui_right_open', '1');
            }""", lang)
            page.reload(wait_until="networkidle")
            page.wait_for_selector('#detail-header-region [data-action="stop-session"]', timeout=10000)

            inspect_common(page, f"chat-{lang}-{vw}x{vh}")

            # Ensure no clipping on topbar/detail header buttons
            btns = page.evaluate("""() => {
                const grab = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return {
                        left: r.left,
                        right: r.right,
                        width: r.width,
                        height: r.height,
                        clipped: el.scrollWidth > el.clientWidth + 1,
                        text: el.textContent.trim(),
                    };
                };
                return {
                    newBtn: grab('.topbar-actions [data-action="open-create"]'),
                    quotaBtn: grab('.topbar-actions [data-action="open-quota"]'),
                    permsBtn: grab('.topbar-actions [data-action="open-perms"]'),
                    themeBtn: grab('.topbar-actions [data-action="toggle-theme"]'),
                    logoutBtn: grab('.topbar-actions [data-action="logout"]'),
                    stopBtn: grab('.detail-header-actions [data-action="stop-session"]'),
                    wsBtn: grab('.detail-header-actions [data-action="toggle-right-panel"]'),
                };
            }""")
            for k, b in btns.items():
                assert b is not None, f"{lang} {vw}x{vh}: missing {k}"
                assert abs(b["width"] - 128) <= 1, f"{lang} {vw}x{vh} {k} width={b['width']} != 128"
                assert abs(b["height"] - 32) <= 1, f"{lang} {vw}x{vh} {k} height={b['height']} != 32"
                assert not b["clipped"], f"{lang} {vw}x{vh} {k} clipped ({b['text']})"

            if vw >= 1280:
                # Expanded right pane: Stop aligns under New Session, Workspace aligns under Quota
                for prop in ("left", "right"):
                    assert abs(btns["stopBtn"][prop] - btns["newBtn"][prop]) <= 1, (
                        f"{lang} {vw}x{vh} open stop vs new {prop}: {btns['stopBtn'][prop]} vs {btns['newBtn'][prop]}"
                    )
                    assert abs(btns["wsBtn"][prop] - btns["quotaBtn"][prop]) <= 1, (
                        f"{lang} {vw}x{vh} open ws vs quota {prop}: {btns['wsBtn'][prop]} vs {btns['quotaBtn'][prop]}"
                    )

            # Collapse right drawer and assert right-edge alignment: Workspace under Logout, Stop under Theme
            close_sel = '.detail-header-actions [data-action="toggle-right-panel"]' if vw >= 1280 else '#right-pane-region [data-action="toggle-right-panel"]'
            page.click(close_sel)
            page.wait_for_timeout(180)
            btns_closed = page.evaluate("""() => {
                const grab = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return { left: r.left, right: r.right };
                };
                return {
                    themeBtn: grab('.topbar-actions [data-action="toggle-theme"]'),
                    logoutBtn: grab('.topbar-actions [data-action="logout"]'),
                    stopBtn: grab('.detail-header-actions [data-action="stop-session"]'),
                    wsBtn: grab('.detail-header-actions [data-action="toggle-right-panel"]'),
                };
            }""")
            for prop in ("left", "right"):
                assert abs(btns_closed["wsBtn"][prop] - btns_closed["logoutBtn"][prop]) <= 1, (
                    f"{lang} {vw}x{vh} closed ws vs logout {prop}: {btns_closed['wsBtn'][prop]} vs {btns_closed['logoutBtn'][prop]}"
                )
                assert abs(btns_closed["stopBtn"][prop] - btns_closed["themeBtn"][prop]) <= 1, (
                    f"{lang} {vw}x{vh} closed stop vs theme {prop}: {btns_closed['stopBtn'][prop]} vs {btns_closed['themeBtn'][prop]}"
                )

    # 3. Inspect open modals (create, quota, perms) + Calm Network UI on desktop & mobile
    page.set_viewport_size({"width": 1440, "height": 900})
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector("#detail-header-region", timeout=10000)
    desk_net = page.evaluate("""() => {
        const badge = document.querySelector('.desktop-only-rtt .link-rtt-pill');
        const alertVisible = Array.from(document.querySelectorAll('.net-alert-pill')).filter(el => getComputedStyle(el).display !== 'none').length;
        return {
            badgeVisible: Boolean(badge && getComputedStyle(badge).display !== 'none' && badge.getBoundingClientRect().width > 0),
            badgeText: badge ? badge.textContent.trim() : '',
            alertVisible,
        };
    }""")
    assert desk_net["badgeVisible"] and desk_net["badgeText"].startswith("["), f"1440x900 desktop bracket net badge expected: {desk_net}"
    assert desk_net["alertVisible"] == 0, f"1440x900 should have 0 alert pills when online: {desk_net}"
    page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')
    page.wait_for_selector('#rtt-popover', timeout=3000)
    inspect_common(page, "rtt-popover-1440x900")
    page.click('.desktop-only-rtt [data-action="toggle-rtt-popover"]')

    for act in ("open-create", "open-quota", "open-perms"):
        page.click(f'.topbar-actions [data-action="{act}"]')
        page.wait_for_selector(".modal-card", timeout=5000)
        inspect_common(page, f"modal-{act}-1440x900")
        page.click('.modal-head [data-action="close-modals"]')
        page.wait_for_timeout(80)

    page.set_viewport_size({"width": 375, "height": 812})
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('#detail-header-region [data-action="open-create"]', timeout=10000)
    page.click('#detail-header-region [data-action="open-create"]')
    page.wait_for_selector(".modal-card", timeout=5000)
    inspect_common(page, "modal-open-create-375x812")
    page.click('.modal-head [data-action="close-modals"]')
    page.wait_for_timeout(80)
    page.click('#detail-header-region [data-action="back-list"]')
    mob_list_state = page.evaluate("""() => {
        const brand = document.querySelector('.brand-title');
        const drawer = document.getElementById('mobile-filter-drawer');
        const visibleRttPills = Array.from(document.querySelectorAll('.link-rtt-pill, .net-alert-pill, .desktop-only-rtt')).filter(el => {
            const st = getComputedStyle(el);
            return st.display !== 'none' && el.getBoundingClientRect().width > 0;
        }).length;
        return {
            brandClipped: brand ? brand.scrollWidth > brand.clientWidth + 1 : true,
            drawerHidden: drawer ? getComputedStyle(drawer).display === 'none' : false,
            visibleRttPills,
        };
    }""")
    assert not mob_list_state["brandClipped"], f"375x812 brand-title clipped: {mob_list_state}"
    assert mob_list_state["drawerHidden"], f"375x812 filter drawer should be collapsed by default: {mob_list_state}"
    assert mob_list_state["visibleRttPills"] == 0, f"375x812 topbar must show zero permanent RTT/weak-net pills when online: {mob_list_state}"
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_selector('.topbar-more-popover .topbar-more-net-card', timeout=3000)
    inspect_common(page, "topbar-menu-net-card-375x812")
    menu_audit = page.evaluate("""() => {
        const pop = document.querySelector('.topbar-more-popover');
        const card = pop?.querySelector('.topbar-more-net-card');
        const quotaBtn = pop?.querySelector('[data-action="open-quota"]');
        const permsBtn = pop?.querySelector('[data-action="open-perms"]');
        const themeBtn = pop?.querySelector('[data-action="toggle-theme"]');
        const logoutBtn = pop?.querySelector('[data-action="logout"]');
        const probeBtn = card?.querySelector('[data-action="probe-link-rtt"]');
        const protoEl = card?.querySelector('[data-net-field="proto"]');
        const follows = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        const probeBg = probeBtn ? getComputedStyle(probeBtn).backgroundColor : '';
        return {
            hasGoldProbe: Boolean(probeBtn && probeBtn.classList.contains('btn-gold')),
            probeBg,
            orderOk: follows(quotaBtn, card) && follows(permsBtn, card) && follows(themeBtn, card) && (!logoutBtn || follows(card, logoutBtn)),
            protoClipped: protoEl ? protoEl.scrollWidth > protoEl.clientWidth + 1 : true,
            cardClipped: card ? card.scrollWidth > card.clientWidth + 1 : true,
            popClipped: pop ? pop.scrollWidth > pop.clientWidth + 1 : true,
        };
    }""")
    assert not menu_audit["hasGoldProbe"], f"375x812 probe button must not use bright gold primary class: {menu_audit}"
    assert menu_audit["probeBg"] in ("rgba(0, 0, 0, 0)", "transparent"), f"375x812 probe button should have quiet transparent fill: {menu_audit}"
    assert menu_audit["orderOk"], f"375x812 telemetry strip must sit below regular actions and above logout: {menu_audit}"
    assert not menu_audit["protoClipped"] and not menu_audit["cardClipped"] and not menu_audit["popClipped"], f"375x812 ... menu clipped: {menu_audit}"
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_timeout(40)
    for act in ("open-quota", "open-perms"):
        page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
        page.wait_for_selector('.topbar-more-popover', timeout=3000)
        inspect_common(page, f"topbar-menu-{act}-375x812")
        page.click(f'.topbar-more-popover [data-action="{act}"]')
        page.wait_for_selector(".modal-card", timeout=5000)
        inspect_common(page, f"modal-{act}-375x812")
        page.click('.modal-head [data-action="close-modals"]')
        page.wait_for_timeout(80)

    # 4. Tablet / landscape-short / mobile viewports across 3 locales (desktop badge strictly hidden <960px)
    for lang in ("zh", "en", "ja"):
        page.evaluate("(l) => { localStorage.setItem('lmcp_ui_lang', l); localStorage.setItem('lmcp_ui_right_open', '0'); }", lang)
        for vw, vh in ((768, 1024), (812, 375), (375, 812)):
            page.set_viewport_size({"width": vw, "height": vh})
            page.goto(session_url, wait_until="networkidle")
            page.wait_for_selector("#detail-header-region", timeout=10000)
            desk_leak = page.evaluate("""() => {
                const d = document.querySelector('.desktop-only-rtt');
                return d ? (getComputedStyle(d).display !== 'none' || d.getBoundingClientRect().width > 0) : false;
            }""")
            assert not desk_leak, f"{lang} {vw}x{vh}: desktop-only-rtt must never leak below 960px"
            inspect_common(page, f"responsive-{lang}-{vw}x{vh}")

    # 5. Left pane pause-refresh button width (32px) & hover-freeze DOM preservation
    page.set_viewport_size({"width": 1440, "height": 900})
    page.evaluate("() => localStorage.setItem('lmcp_ui_lang', 'zh')")
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector("#list-pause-btn", timeout=10000)
    pause_box = page.locator("#list-pause-btn").bounding_box()
    assert pause_box is not None and abs(pause_box["width"] - 32) <= 1, f"pause btn width={pause_box}"
    assert not page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")
    page.click("#list-pause-btn")
    page.wait_for_timeout(80)
    assert page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")
    page.click("#list-pause-btn")
    page.wait_for_timeout(80)
    assert not page.locator("#list-pause-btn").evaluate("el => el.classList.contains('is-active')")

    # Mark first child node inside session list, hover pane, and verify scroll preserves without wiping node
    page.evaluate("() => { const n = document.querySelector('#session-list-region > *'); if (n) n.dataset.keepAlive = '1'; }")
    pane_box = page.locator(".session-pane").bounding_box()
    assert pane_box is not None
    page.mouse.move(pane_box["x"] + 80, pane_box["y"] + 200)
    page.wait_for_timeout(120)
    kept = page.evaluate("() => document.querySelector('#session-list-region > *')?.dataset?.keepAlive")
    assert kept == "1", f"Left pane node should stay intact under hover freeze, got {kept}"
    page.mouse.move(800, 400)

    # 6. Interactive Terminal Canvas refactor: direct focus, streaming, history, Tab completion, Ctrl+L, & mobile quick-keys
    page.set_viewport_size({"width": 1440, "height": 900})
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '1'); }")
    page.goto(session_url, wait_until="networkidle")
    page.wait_for_selector('[data-action="set-right-tab"][data-tab="shell"]', timeout=10000)
    page.click('[data-action="set-right-tab"][data-tab="shell"]')
    page.wait_for_selector('[data-action="shell-new"]', timeout=5000)
    page.click('[data-action="shell-new"]')
    page.wait_for_selector('#shell-output-view .shell-cursor', timeout=10000)

    assert page.locator('#shell-input-form').count() == 0, "Legacy bottom shell-input-form must be removed"
    inspect_common(page, "shell-desktop-1440x900")
    qk_desktop_hidden = page.evaluate("() => getComputedStyle(document.querySelector('#shell-quick-keys')).display === 'none'")
    assert qk_desktop_hidden, "Quick-key bar should stay hidden on desktop fine-pointer viewport"

    page.click('#shell-output-view')
    page.keyboard.type('echo LMCP_CANVAS_E2E_77')
    page.keyboard.press('Enter')
    page.wait_for_function("() => (document.querySelector('#shell-output-stream')?.textContent || '').includes('LMCP_CANVAS_E2E_77')", timeout=10000)

    page.keyboard.press('ArrowUp')
    page.wait_for_timeout(80)
    recalled = page.evaluate("() => document.querySelector('#shell-live-mirror')?.textContent || ''")
    assert 'LMCP_CANVAS_E2E_77' in recalled, f"ArrowUp history recall expected command, got {recalled!r}"
    page.keyboard.press('Escape')
    page.wait_for_timeout(60)
    assert (page.evaluate("() => document.querySelector('#shell-cmd-input')?.value || ''") == '')

    # Tab command completion inside canvas
    page.keyboard.type('gi')
    page.keyboard.press('Tab')
    page.wait_for_function("() => (document.querySelector('#shell-cmd-input')?.value || '').startsWith('git')", timeout=5000)
    page.keyboard.press('Escape')

    # Ctrl+L clears viewport buffer
    page.keyboard.press('Control+l')
    page.wait_for_function("() => (document.querySelector('#shell-output-stream')?.textContent || '').trim() === ''", timeout=5000)

    # Mobile & landscape viewports: verify quick-keys visible, >= 32px height, zero overflow
    for vw, vh in ((375, 812), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        inspect_common(page, f"shell-mobile-{vw}x{vh}")
        qk_info = page.evaluate("""() => {
            const bar = document.querySelector('#shell-quick-keys');
            if (!bar) return null;
            const st = getComputedStyle(bar);
            const btns = Array.from(bar.querySelectorAll('.shell-quick-key')).map(b => {
                const r = b.getBoundingClientRect();
                return { text: b.textContent.trim(), h: r.height, fs: parseFloat(getComputedStyle(b).fontSize) };
            });
            return { display: st.display, btns };
        }""")
        assert qk_info and qk_info["display"] != "none", f"{vw}x{vh}: quick-keys should be visible"
        assert len(qk_info["btns"]) >= 7, f"{vw}x{vh}: expected quick keys, got {qk_info['btns']}"
        for b in qk_info["btns"]:
            assert b["h"] >= 31.5, f"{vw}x{vh} quick-key {b['text']} height={b['h']} < 32"
            assert b["fs"] >= 12.9, f"{vw}x{vh} quick-key {b['text']} font={b['fs']} < 13"
        page.click('.shell-quick-key[data-key="up"]')
        page.wait_for_timeout(60)
        assert 'LMCP_CANVAS_E2E_77' in (page.evaluate("() => document.querySelector('#shell-live-mirror')?.textContent || ''"))

    page.click('[data-action="shell-close"]')
    page.wait_for_timeout(150)

    assert len(errors) == 0, f"Browser console/page errors: {errors}"
    browser.close()
    print("PLAYWRIGHT_LAYOUT_GATE_OK")
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, sessionUrl, cookiePair], 90000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    t.skip("Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Playwright layout gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("PLAYWRIGHT_LAYOUT_GATE_OK"));
});
