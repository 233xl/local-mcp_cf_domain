import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../src/agents/hub.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createAuthService } from "../src/core/auth.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createUiRouter } from "../src/ui/api.js";
import { rewriteJsImportsWithVersion } from "../src/ui/static-assets.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REAL_UI_DIR = path.join(REPO_ROOT, "src", "ui");
const REAL_PUBLIC_DIR = path.join(REAL_UI_DIR, "public");

async function startTempUiServer(t) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "lmcp-ui-cache-"));
  const homeDir = path.join(tmpRoot, "home");
  const allowedRoot = path.join(tmpRoot, "workspace");
  const uiDir = path.join(tmpRoot, "ui");
  const publicDir = path.join(uiDir, "public");

  await cp(REAL_PUBLIC_DIR, publicDir, { recursive: true });
  await cp(path.join(REAL_UI_DIR, "copy.js"), path.join(uiDir, "copy.js"));

  const config = createRuntimeConfig({
    cwd: allowedRoot,
    env: {
      SECRET_KEY: "ui-cache-bust-test-secret",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: allowedRoot,
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      ALLOW_AGENTS: "0",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir,
    defaultCwd: allowedRoot,
    getAllowedRoots: () => config.state.allowedRoots,
    resolveAllowedCwd: async (c, opts = {}) =>
      config.resolveAllowedPath(c || allowedRoot, { mustExist: opts.mustExist !== false }),
    audit: (entry) => audit.record(entry),
    providers: new Map(),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir,
    publicDir,
    uiDir,
  });
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await router.handle(req, res, url);
    if (!handled) res.writeHead(404).end("Not Found");
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));

  t.after(async () => {
    router.close();
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  return {
    origin: `http://127.0.0.1:${srv.address().port}`,
    uiDir,
    publicDir,
  };
}

test("index.html and /assets/version.json return versioned asset URLs, revalidation headers, CDN no-store, and 304 ETag", async (t) => {
  const { origin } = await startTempUiServer(t);

  const verRes = await fetch(`${origin}/assets/version.json`);
  assert.equal(verRes.status, 200);
  assert.equal(verRes.headers.get("cache-control"), "no-cache, must-revalidate");
  assert.equal(verRes.headers.get("cdn-cache-control"), "no-store");
  assert.equal(verRes.headers.get("cloudflare-cdn-cache-control"), "no-store");
  const verEtag = verRes.headers.get("etag");
  assert.ok(verEtag);
  const { version } = await verRes.json();
  assert.match(version, /^[0-9a-f]{10}$/);

  const ver304 = await fetch(`${origin}/assets/version.json`, {
    headers: { "If-None-Match": verEtag },
  });
  assert.equal(ver304.status, 304);
  assert.equal(ver304.headers.get("cdn-cache-control"), "no-store");

  for (const legacyPath of ["/ui", "/ui/", "/ui/index.html", "/ui/app.js", "/ui/version.json", "/ui/codex/session/demo-id"]) {
    const legacyRes = await fetch(`${origin}${legacyPath}`);
    assert.equal(legacyRes.status, 404, `Legacy route ${legacyPath} should not be served`);
  }

  const portalRes = await fetch(`${origin}/`, { headers: { Accept: "text/html" } });
  assert.equal(portalRes.status, 200);
  const portalHtml = await portalRes.text();
  assert.ok(portalHtml.includes(`href="/assets/icon.svg?v=${version}"`));
  assert.ok(portalHtml.includes(`href="/assets/fonts/chakra-petch-600.woff2?v=${version}"`));
  assert.doesNotMatch(portalHtml, /["'(]\/ui\//);

  for (const entryPath of [
    "/remote/chat",
    "/remote/chat/",
    "/remote/chat/codex/session/demo-id",
    "/remote/chat/win_demo/codex/session/demo-id",
  ]) {
    const res = await fetch(`${origin}${entryPath}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-cache, must-revalidate");
    assert.equal(res.headers.get("pragma"), "no-cache");
    assert.equal(res.headers.get("cdn-cache-control"), "no-store");
    assert.equal(res.headers.get("cloudflare-cdn-cache-control"), "no-store");
    const htmlEtag = res.headers.get("etag");
    assert.ok(htmlEtag);

    const html = await res.text();
    assert.ok(html.includes(`<meta name="lmcp-ui-version" content="${version}" />`));
    assert.ok(html.includes(`src="/assets/theme-init.js?v=${version}"`));
    assert.ok(html.includes(`href="/assets/styles.css?v=${version}"`));
    assert.ok(html.includes(`src="/assets/app.js?v=${version}"`));
    assert.ok(html.includes(`href="/assets/manifest.json?v=${version}"`));
    assert.ok(html.includes(`href="/assets/icon.svg?v=${version}"`));
    assert.ok(html.includes(`href="/assets/fonts/chakra-petch-600.woff2?v=${version}"`));

    const html304 = await fetch(`${origin}${entryPath}`, {
      headers: { "If-None-Match": htmlEtag },
    });
    assert.equal(html304.status, 304);
  }
});

test("ES module submodule imports, manifest, and CSS font URLs carry synchronized ?v=<hash>", async (t) => {
  const { origin } = await startTempUiServer(t);
  const { version } = await (await fetch(`${origin}/assets/version.json`)).json();

  const appRes = await fetch(`${origin}/assets/app.js?v=${version}`);
  assert.equal(appRes.status, 200);
  const appJs = await appRes.text();
  assert.ok(appJs.includes(`from "/assets/copy.js?v=${version}"`));
  assert.ok(appJs.includes(`from "/assets/markdown.js?v=${version}"`));
  assert.ok(appJs.includes(`from "/assets/secret-env-helpers.js?v=${version}"`));
  assert.ok(appJs.includes(`from "/assets/turn-timeline.js?v=${version}"`));
  assert.ok(appJs.includes(`import("/assets/workspace-kit.js?v=${version}")`));

  const kitJs = await (await fetch(`${origin}/assets/workspace-kit.js?v=${version}`)).text();
  assert.ok(kitJs.includes(`from "/assets/media-preview.js?v=${version}"`));
  assert.ok(kitJs.includes(`from "/assets/preview-routing.js?v=${version}"`));
  assert.ok(kitJs.includes(`from "/assets/syntax-highlight.js?v=${version}"`));
  assert.ok(kitJs.includes(`from "/assets/code-editor-helpers.js?v=${version}"`));

  const editorHelpersJs = await (await fetch(`${origin}/assets/code-editor-helpers.js?v=${version}`)).text();
  assert.ok(editorHelpersJs.includes(`from "/assets/syntax-highlight.js?v=${version}"`));

  const mdJs = await (await fetch(`${origin}/assets/markdown.js?v=${version}`)).text();
  assert.ok(mdJs.includes(`from "./markdown-parser.js?v=${version}"`));
  assert.ok(mdJs.includes(`from "./syntax-highlight.js?v=${version}"`));

  const mediaJs = await (await fetch(`${origin}/assets/media-preview.js?v=${version}`)).text();
  assert.ok(mediaJs.includes(`from "/assets/markdown.js?v=${version}"`));

  const timelineJs = await (await fetch(`${origin}/assets/turn-timeline.js?v=${version}`)).text();
  assert.ok(timelineJs.includes(`from "/assets/markdown.js?v=${version}"`));

  const manifestText = await (await fetch(`${origin}/assets/manifest.json?v=${version}`)).text();
  assert.ok(manifestText.includes(`"/assets/icon.svg?v=${version}"`));

  const css = await (await fetch(`${origin}/assets/styles.css?v=${version}`)).text();
  assert.ok(css.includes(`url("/assets/fonts/chakra-petch-500.woff2?v=${version}")`));
  assert.ok(css.includes(`url("/assets/fonts/chakra-petch-600.woff2?v=${version}")`));
  assert.ok(css.includes(`url("/assets/fonts/chakra-petch-700.woff2?v=${version}")`));

  const rewrittenDynamic = rewriteJsImportsWithVersion(
    `import "./side-effect.js";\nconst m = await import("./lazy.js");\nconst u = await import("/assets/other.js");\nconst b = await import(\`/assets/oxc.js\`);`,
    "deadbeef01"
  );
  assert.ok(rewrittenDynamic.includes('import "./side-effect.js?v=deadbeef01"'));
  assert.ok(rewrittenDynamic.includes('import("./lazy.js?v=deadbeef01")'));
  assert.ok(rewrittenDynamic.includes('import("/assets/other.js?v=deadbeef01")'));
  assert.ok(rewrittenDynamic.includes('import(`/assets/oxc.js?v=deadbeef01`)'));
});

test("matched ?v=<hash> returns browser + CDN immutable cache, while unversioned or stale ?v= returns revalidation headers", async (t) => {
  const { origin } = await startTempUiServer(t);
  const { version } = await (await fetch(`${origin}/assets/version.json`)).json();

  for (const assetPath of [
    "/assets/app.js",
    "/assets/styles.css",
    "/assets/markdown.js",
    "/assets/secret-env-helpers.js",
    "/assets/copy.js",
    "/assets/fonts/chakra-petch-600.woff2",
  ]) {
    const immRes = await fetch(`${origin}${assetPath}?v=${version}`);
    assert.equal(immRes.status, 200);
    assert.equal(immRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(immRes.headers.get("cdn-cache-control"), "public, max-age=31536000, immutable");
    assert.equal(immRes.headers.get("cloudflare-cdn-cache-control"), "public, max-age=31536000, immutable");
    const etag = immRes.headers.get("etag");
    assert.ok(etag);
    await immRes.arrayBuffer();

    const imm304 = await fetch(`${origin}${assetPath}?v=${version}`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(imm304.status, 304);
    assert.equal(imm304.headers.get("cache-control"), "public, max-age=31536000, immutable");

    const unverRes = await fetch(`${origin}${assetPath}`);
    assert.equal(unverRes.status, 200);
    assert.equal(unverRes.headers.get("cache-control"), "no-cache, must-revalidate");
    assert.equal(unverRes.headers.get("cdn-cache-control"), "no-store");
    assert.equal(unverRes.headers.get("cloudflare-cdn-cache-control"), "no-store");
    assert.equal(unverRes.headers.get("etag"), etag);
    await unverRes.arrayBuffer();

    const staleRes = await fetch(`${origin}${assetPath}?v=0000000000`);
    assert.equal(staleRes.status, 200);
    assert.equal(staleRes.headers.get("cache-control"), "no-cache, must-revalidate");
    assert.equal(staleRes.headers.get("cdn-cache-control"), "no-store");
    assert.equal(staleRes.headers.get("cloudflare-cdn-cache-control"), "no-store");
    assert.equal(staleRes.headers.get("etag"), etag);
    await staleRes.arrayBuffer();
  }
});

test("modifying static assets or copy.js on disk immediately updates version hash, HTML, JS imports, and served content", async (t) => {
  const { origin, publicDir, uiDir } = await startTempUiServer(t);
  const v1 = (await (await fetch(`${origin}/assets/version.json`)).json()).version;

  // 1. Modify a submodule (markdown.js) on disk
  const mdPath = path.join(publicDir, "markdown.js");
  const mdOrig = await readFile(mdPath, "utf8");
  await writeFile(mdPath, `${mdOrig}\nexport const __CACHE_BUST_MARKER__ = "v2-md";\n`, "utf8");

  const v2 = (await (await fetch(`${origin}/assets/version.json`)).json()).version;
  assert.notEqual(v2, v1);

  const html2 = await (await fetch(`${origin}/remote/chat`)).text();
  assert.ok(html2.includes(`src="/assets/app.js?v=${v2}"`));

  const app2 = await (await fetch(`${origin}/assets/app.js?v=${v2}`)).text();
  assert.ok(app2.includes(`from "/assets/markdown.js?v=${v2}"`));

  const md2 = await (await fetch(`${origin}/assets/markdown.js?v=${v2}`)).text();
  assert.ok(md2.includes('__CACHE_BUST_MARKER__ = "v2-md"'));

  // Old ?v=v1 URL must no longer receive immutable header (downgraded to revalidation)
  const oldV1Res = await fetch(`${origin}/assets/markdown.js?v=${v1}`);
  assert.equal(oldV1Res.status, 200);
  assert.equal(oldV1Res.headers.get("cache-control"), "no-cache, must-revalidate");
  assert.equal(oldV1Res.headers.get("cdn-cache-control"), "no-store");
  assert.ok((await oldV1Res.text()).includes('__CACHE_BUST_MARKER__ = "v2-md"'));

  // 2. Modify copy.js on disk (previously cached forever in createUiRouter memory)
  const copyPath = path.join(uiDir, "copy.js");
  const copyOrig = await readFile(copyPath, "utf8");
  await writeFile(copyPath, `${copyOrig}\nexport const __COPY_CACHE_MARKER__ = "v3-copy";\n`, "utf8");

  const v3 = (await (await fetch(`${origin}/assets/version.json`)).json()).version;
  assert.notEqual(v3, v2);
  const copy3 = await (await fetch(`${origin}/assets/copy.js?v=${v3}`)).text();
  assert.ok(copy3.includes('__COPY_CACHE_MARKER__ = "v3-copy"'));
});
