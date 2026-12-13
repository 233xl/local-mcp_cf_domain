import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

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

function buildSyntheticSessions(count, repo) {
  const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const ts = new Date(baseMs - (i + 10) * 60_000).toISOString();
    out.push({
      id: `antigravity:99990000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      sessionId: `99990000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      engine: i % 2 === 0 ? "antigravity" : "codex",
      title: `LoadBench Session #${i + 1}`,
      preview: `Synthetic bench session item ${i + 1}`,
      cwd: repo,
      projectKey: "bench-repo",
      projectPath: repo,
      projectName: "bench-repo",
      status: "ready",
      updatedAt: ts,
      mtimeMs: baseMs - (i + 10) * 60_000,
      canReply: true,
      canStop: false,
      totalTurns: 2,
    });
  }
  return out;
}

test("Mobile 550ms weak-network optimistic UX, instant tap open, RTT pill, 1561-session windowing & bundle gate", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    t.skip("Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-mobile-weak-net-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "bench-repo");
  mkdirSync(repo, { recursive: true });

  const sid1 = "aaaa1111-1111-4111-8111-111111111111";
  const sid2 = "bbbb2222-2222-4222-8222-222222222222";
  const sid3 = "cccc3333-3333-4333-8333-333333333333";

  const writeTranscript = (sid, userPrompt, assistantText, mtimeOffsetSec) => {
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const tPath = path.join(logDir, "transcript.jsonl");
    writeFileSync(
      tPath,
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: userPrompt }),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: assistantText }),
      ].join("\n") + "\n",
      "utf8"
    );
    const ts = new Date(Date.now() - mtimeOffsetSec * 1000);
    return { tPath, ts };
  };

  writeTranscript(sid1, "Session One Prompt", "Session One Reply", 10);
  writeTranscript(sid3, "Session Three Prompt", "Session Three Reply", 20);
  writeTranscript(sid2, "Session Two WeakNet Prompt", "Session Two Code Reply\n```js\nconst fast = true;\n```", 30);

  const secret = "weak-net-mobile-secret-2026";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "MobileWeakNetHost",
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
  const backendSrv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  backendSrv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => backendSrv.listen(0, "127.0.0.1", r));
  const backendPort = backendSrv.address().port;
  const backendOrigin = `http://127.0.0.1:${backendPort}`;

  const syntheticTail = buildSyntheticSessions(1558, repo);

  // Latency-injecting proxy wrapping backendSrv cleanly:
  // Adds 550ms artificial RTT to /api/ui/sessions* and /api/ui/ping and expands session list to 1561 total.
  const proxySrv = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const isSlowApi =
        u.pathname === "/api/ui/sessions" ||
        u.pathname === "/api/ui/bootstrap" ||
        u.pathname === "/api/ui/ping";
      const isListQuery =
        ((u.pathname === "/api/ui/sessions" && !u.searchParams.has("detail")) ||
          u.pathname === "/api/ui/bootstrap") &&
        req.method === "GET";

      if (isSlowApi) {
        await delay(550);
      }

      const fwdHeaders = { ...req.headers };
      delete fwdHeaders.host;
      if (isListQuery) {
        delete fwdHeaders["accept-encoding"];
      }
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const upRes = await fetch(`${backendOrigin}${req.url}`, {
        method: req.method,
        headers: fwdHeaders,
        body: bodyBuf,
      });

      const outHeaders = {};
      for (const [k, v] of upRes.headers.entries()) {
        const lk = k.toLowerCase();
        if (lk === "transfer-encoding" || lk === "content-length" || lk === "content-encoding" || lk === "set-cookie") {
          continue;
        }
        outHeaders[k] = v;
      }
      const cookies = upRes.headers.getSetCookie?.() || [];
      if (cookies.length > 0) {
        outHeaders["set-cookie"] = cookies;
      }

      if (isListQuery && upRes.ok) {
        const data = await upRes.json();
        const baseList = Array.isArray(data.sessions) ? data.sessions : [];
        const byId = new Map(baseList.map((s) => [s.id, s]));
        const s1 = byId.get(`antigravity:${sid1}`);
        const s2 = byId.get(`antigravity:${sid2}`);
        const s3 = byId.get(`antigravity:${sid3}`);
        // Place sid2 at index 3 (visible first screen, NOT idle top-2 prefetched)
        const baseProjKey = s1?.projectKey || data.stats?.projectGroups?.[0]?.key || "bench-repo";
        const baseProjPath = s1?.projectPath || repo;
        const patchedTail = syntheticTail.map((item) => ({
          ...item,
          projectKey: baseProjKey,
          projectPath: baseProjPath,
        }));
        const orderedHead = [s1, s3, patchedTail[0], s2].filter(Boolean);
        const fullList = [...orderedHead, ...patchedTail.slice(1)];
        const prevStats = data.stats || {};
        const groups = Array.isArray(prevStats.projectGroups) ? [...prevStats.projectGroups] : [];
        if (groups.length > 0) {
          groups[0] = {
            ...groups[0],
            totalCount: fullList.length,
            recentCount: fullList.length,
            loadedCount: fullList.length,
            hasMore: false,
          };
        }
        const payload = {
          ...data,
          sessions: fullList,
          totalMatching: fullList.length,
          hasMore: false,
          nextOffset: fullList.length,
          stats: {
            ...prevStats,
            totalCount: fullList.length,
            filteredTotal: fullList.length,
            projectGroups: groups,
          },
        };
        const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
        outHeaders["content-type"] = "application/json; charset=utf-8";
        outHeaders["content-length"] = String(jsonBuf.length);
        res.writeHead(upRes.status, outHeaders);
        res.end(jsonBuf);
        return;
      }

      const rawBuf = Buffer.from(await upRes.arrayBuffer());
      outHeaders["content-length"] = String(rawBuf.length);
      res.writeHead(upRes.status, outHeaders);
      res.end(rawBuf);
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" }).end(String(err?.message || err));
    }
  });

  await new Promise((r) => proxySrv.listen(0, "127.0.0.1", r));
  proxySrv.on("upgrade", (req, socket, head) => {
    const upstream = net.connect(backendPort, "127.0.0.1", () => {
      const origHost = String(req.headers.host || "").trim();
      const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (name.toLowerCase() === "host") continue;
        lines.push(`${name}: ${value}`);
      }
      if (origHost) lines.push(`X-Forwarded-Host: ${origHost}`);
      lines.push(`Host: 127.0.0.1:${backendPort}`, "", "");
      upstream.write(lines.join("\r\n"));
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const drop = () => {
      try { upstream.destroy(); } catch {}
      try { socket.destroy(); } catch {}
    };
    upstream.on("error", drop);
    socket.on("error", drop);
  });
  t.after(async () => {
    proxySrv.closeAllConnections?.();
    await new Promise((r) => proxySrv.close(r));
    router.close();
    await hub.close();
    backendSrv.closeAllConnections?.();
    await new Promise((r) => backendSrv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${proxySrv.address().port}`;
  const versionRes = await fetch(`${origin}/assets/version.json`);
  const versionMeta = await versionRes.json();
  assert.equal(versionMeta.bundled, true, `Expected bundled=true when public-dist is fresh, got ${JSON.stringify(versionMeta)}`);

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const htmlRes = await fetch(`${origin}/remote/chat`, {
    headers: { cookie: cookiePair },
  });
  const htmlText = await htmlRes.text();
  assert.ok(htmlText.includes(`<link rel="modulepreload" href="/assets/app.js?v=${versionMeta.version}"`));
  assert.equal(htmlText.includes("copy.js"), false, "Bundled HTML must omit raw copy.js modulepreload waterfall");

  const pyScript = `
import sys, time
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
sid2_full = sys.argv[3]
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

    ctx = browser.new_context(viewport={"width": 390, "height": 844})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

    page.goto(origin + "/remote/chat", wait_until="domcontentloaded")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_session_view', 'recent'); }")
    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.wait_for_selector(f'.session-item[data-id="{sid2_full}"]', timeout=10000)

    # 1. Verify slim Calm topbar + default collapsed filters + windowed DOM (<=40 out of 1561)
    #    Even under 550ms/600ms list API latency, mobile topbar MUST have zero RTT/weak-net pills!
    list_state = page.evaluate("""() => {
        const items = document.querySelectorAll('.session-item').length;
        const sentinel = Boolean(document.getElementById('session-list-sentinel'));
        const brand = document.querySelector('.brand-title');
        const drawer = document.getElementById('mobile-filter-drawer');
        const visiblePills = Array.from(document.querySelectorAll('.link-rtt-pill, .net-alert-pill, .desktop-only-rtt')).filter(el => {
            const st = getComputedStyle(el);
            return st.display !== 'none' && el.getBoundingClientRect().width > 0;
        }).length;
        const topbarText = (document.querySelector('.topbar')?.innerText || '').trim();
        return {
            items,
            sentinel,
            brandClipped: brand ? brand.scrollWidth > brand.clientWidth + 1 : true,
            drawerHidden: drawer ? getComputedStyle(drawer).display === 'none' : false,
            visiblePills,
            hasWeakText: topbarText.includes('弱网') || topbarText.includes('ms'),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
        };
    }""")
    assert 4 <= list_state["items"] <= 40, f"Expected DOM window <=40 items for 1561 sessions, got {list_state}"
    assert list_state["sentinel"], f"Expected intersection sentinel for windowed list: {list_state}"
    assert not list_state["brandClipped"], f"Mobile brand title clipped: {list_state}"
    assert list_state["drawerHidden"], f"Mobile filter drawer should start collapsed: {list_state}"
    assert list_state["overflow"] <= 1, f"Horizontal overflow on mobile list: {list_state}"
    assert list_state["visiblePills"] == 0, f"Mobile topbar must not show permanent RTT/weak-net pills: {list_state}"
    assert not list_state["hasWeakText"], f"Mobile topbar must not show latency or weak-net text: {list_state}"

    # 2. Measure optimistic tap transition latency on uncached session (must open <50ms despite 550ms RTT)
    tap_metrics = page.evaluate("""(targetId) => {
        return new Promise((resolve) => {
            const el = document.querySelector('.session-item[data-id="' + targetId + '"]');
            const start = performance.now();
            el.click();
            requestAnimationFrame(() => {
                const elapsed = performance.now() - start;
                const shell = document.getElementById('cockpit-shell');
                resolve({
                    elapsedMs: Math.round(elapsed * 100) / 100,
                    isMobileDetail: shell ? shell.classList.contains('is-mobile-detail') : false,
                    hasTitle: Boolean(document.querySelector('#detail-header-region .detail-title')),
                    hasComposer: Boolean(document.getElementById('composer-input')),
                    hasSkeleton: Boolean(document.querySelector('#timeline-region .skel-timeline')),
                });
            });
        });
    }""", sid2_full)
    assert tap_metrics["isMobileDetail"], f"Expected synchronous mobile detail transition: {tap_metrics}"
    assert tap_metrics["hasTitle"] and tap_metrics["hasComposer"], f"Missing optimistic header/composer: {tap_metrics}"
    assert tap_metrics["hasSkeleton"], f"Expected immediate skeleton during 550ms RTT fetch: {tap_metrics}"
    assert tap_metrics["elapsedMs"] < 50, f"Optimistic tap took {tap_metrics['elapsedMs']}ms (expected <50ms)"

    # Wait for real transcript + lazy workspace-kit syntax highlight upgrade
    page.wait_for_selector('#timeline-region .turn-assistant', timeout=10000)
    page.wait_for_selector('#timeline-region .md-pre .sh-kw, #timeline-region .md-pre span[class^="sh-"]', timeout=10000)
    hl_count = page.evaluate("() => document.querySelectorAll('#timeline-region .md-pre .sh-kw, #timeline-region .md-pre span[class^=sh-]').length")
    assert hl_count >= 1, f"Expected lazy workspace-kit syntax highlighting to hydrate code block, got hl_count={hl_count}"

    # 3. Back to list & immediately re-tap the SAME session (regression for back-list re-entry & <30ms cached open)
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_timeout(40)
    assert not page.evaluate("() => document.getElementById('cockpit-shell').classList.contains('is-mobile-detail')")

    retap_metrics = page.evaluate("""(targetId) => {
        return new Promise((resolve) => {
            const el = document.querySelector('.session-item[data-id="' + targetId + '"]');
            const start = performance.now();
            el.click();
            requestAnimationFrame(() => {
                const elapsed = performance.now() - start;
                const shell = document.getElementById('cockpit-shell');
                resolve({
                    elapsedMs: Math.round(elapsed * 100) / 100,
                    isMobileDetail: shell ? shell.classList.contains('is-mobile-detail') : false,
                    assistantCount: document.querySelectorAll('#timeline-region .turn-assistant').length,
                });
            });
        });
    }""", sid2_full)
    assert retap_metrics["isMobileDetail"] and retap_metrics["assistantCount"] >= 1, f"Back-list re-tap failed: {retap_metrics}"
    assert retap_metrics["elapsedMs"] < 30, f"Cached re-tap took {retap_metrics['elapsedMs']}ms (expected <30ms)"

    # 4. Return to list, open ... menu diagnostic card and run manual active 3-sample probe, then test optimistic view switch
    page.click('#detail-header-region [data-action="back-list"]')
    page.wait_for_timeout(40)
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')
    page.wait_for_selector('.topbar-more-popover .topbar-more-net-card', timeout=3000)
    pop_bounds = page.evaluate("""() => {
        const pops = document.querySelectorAll('.topbar-more-popover');
        const pop = pops[0];
        const card = pop?.querySelector('.topbar-more-net-card');
        const protoEl = card?.querySelector('.topbar-more-net-proto');
        const protoLabelEl = card?.querySelector('[data-net-field="proto"]');
        const probeBtn = card?.querySelector('[data-action="probe-link-rtt"]');
        const quotaBtn = pop?.querySelector('[data-action="open-quota"]');
        const themeBtn = pop?.querySelector('[data-action="toggle-theme"]');
        const logoutBtn = pop?.querySelector('[data-action="logout"]');
        const follows = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        const r = pop?.getBoundingClientRect();
        return {
            count: pops.length,
            hasCard: Boolean(card),
            hasGoldProbe: Boolean(probeBtn && probeBtn.classList.contains('btn-gold')),
            orderOk: follows(quotaBtn, card) && follows(themeBtn, card) && (!logoutBtn || follows(card, logoutBtn)),
            protoText: protoLabelEl?.textContent?.trim() || '',
            lastText: card?.querySelector('[data-net-field="last"]')?.textContent?.trim() || '',
            avgText: card?.querySelector('[data-net-field="avg"]')?.textContent?.trim() || '',
            protoClipped: protoEl ? protoEl.scrollWidth > protoEl.clientWidth + 1 : true,
            labelClipped: protoLabelEl ? protoLabelEl.scrollWidth > protoLabelEl.clientWidth + 1 : true,
            cardClipped: card ? card.scrollWidth > card.clientWidth + 1 : true,
            popClipped: pop ? pop.scrollWidth > pop.clientWidth + 1 : true,
            left: r?.left ?? -1,
            right: r?.right ?? 9999,
            vw: window.innerWidth,
        };
    }""")
    assert pop_bounds["count"] == 1 and pop_bounds["hasCard"], f"Expected single ... menu with net card, got {pop_bounds}"
    assert not pop_bounds["hasGoldProbe"] and pop_bounds["orderOk"], f"Menu hierarchy/quiet CTA violation: {pop_bounds}"
    assert pop_bounds["protoText"] == "WebSocket 直连", f"Expected full concise ZH label, got {pop_bounds}"
    assert not (pop_bounds["protoClipped"] or pop_bounds["labelClipped"] or pop_bounds["cardClipped"] or pop_bounds["popClipped"]), f"Menu clipped: {pop_bounds}"
    assert 0 <= pop_bounds["left"] and pop_bounds["right"] <= pop_bounds["vw"], f"More menu out of bounds: {pop_bounds}"
    page.wait_for_selector('.topbar-more-net-card [data-action="probe-link-rtt"]:not([disabled])', timeout=4000)
    page.click('.topbar-more-net-card [data-action="probe-link-rtt"]')
    # Menu must remain open during and after active probe; RTT reflects fast WS link (<200ms) despite 550ms list API delay
    page.wait_for_function("""() => {
        const card = document.querySelector('.topbar-more-net-card');
        if (!card) return false;
        const btn = card.querySelector('[data-action="probe-link-rtt"]');
        const last = card.querySelector('[data-net-field="last"]')?.textContent || '';
        return Boolean(btn && !btn.disabled && last.endsWith('ms') && !last.startsWith('--'));
    }""", timeout=6000)
    probed_last = page.evaluate("""() => document.querySelector('.topbar-more-net-card [data-net-field="last"]')?.textContent?.trim() || ''""")
    probed_ms = int(probed_last[:-2]) if probed_last.endswith("ms") else 9999
    assert probed_ms < 200, f"Expected true WS link RTT <200ms unaffected by 550ms list API, got {probed_last}"
    page.click('.topbar-actions [data-action="toggle-topbar-menu"]')

    view_switch = page.evaluate("""() => {
        return new Promise((resolve) => {
            const btn = document.querySelector('[data-action="set-session-view"][data-view="projects"]');
            const start = performance.now();
            btn.click();
            requestAnimationFrame(() => {
                const freshBtn = document.querySelector('[data-action="set-session-view"][data-view="projects"]');
                resolve({
                    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
                    isActive: Boolean(freshBtn && freshBtn.classList.contains('is-active')),
                    domItems: document.querySelectorAll('.session-item').length,
                });
            });
        });
    }""")
    assert view_switch["isActive"] and view_switch["elapsedMs"] < 50, f"Optimistic view switch failed: {view_switch}"
    assert view_switch["domItems"] <= 24, f"Expected project group DOM cap <=24, got {view_switch}"
    page.wait_for_timeout(650)
    final_overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
    assert final_overflow <= 1, f"Final horizontal overflow: {final_overflow}"
    assert not errors, f"Console/page errors: {errors}"
    print(f"WEAK_NET_OK items={list_state['items']} tapMs={tap_metrics['elapsedMs']} retapMs={retap_metrics['elapsedMs']} viewMs={view_switch['elapsedMs']} probed='{probed_last}'")
    browser.close()
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, `antigravity:${sid2}`], 60000);
  assert.equal(pyRes.status, 0, `Weak-network Playwright test failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  if (pyRes.stdout.includes("NO_BROWSER")) {
    t.skip("No Chromium/Edge/Chrome browser binary available for Playwright");
    return;
  }
  assert.match(pyRes.stdout, /WEAK_NET_OK /);
  console.log(`  [weak-net] ${pyRes.stdout.trim()}`);
});
