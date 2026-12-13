import "../src/core/require-node24.js";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { computeUiSourceDigest } from "../src/ui/static-assets.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const uiDir = path.join(root, "src", "ui");
const publicDir = path.join(uiDir, "public");
const distDir = path.join(uiDir, "public-dist");

const VIRTUAL_WEB_COPY = "\0lmcp-web-copy";
const VIRTUAL_LAZY_HL = "\0lmcp-lazy-highlight";
const VIRTUAL_ESC_STUB = "\0lmcp-esc-stub";

function loadViteToolchain() {
  const req = createRequire(import.meta.url);
  const vitePath = req.resolve("vite", { paths: [root] });
  const viteReq = createRequire(vitePath);
  const vite = viteReq("vite");
  const { rolldown } = viteReq("rolldown");
  const lightningcss = viteReq("lightningcss");
  return { rolldown, lightningcss, minifyJs: vite.minify };
}

function measureCompressed(buf) {
  const gz = gzipSync(buf, { level: 6 }).length;
  const br = brotliCompressSync(buf, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  }).length;
  return { raw: buf.length, gz, br };
}

function sumStats(list) {
  return list.reduce(
    (acc, item) => ({
      raw: acc.raw + item.raw,
      gz: acc.gz + item.gz,
      br: acc.br + item.br,
    }),
    { raw: 0, gz: 0, br: 0 }
  );
}

function fmtKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function buildTrimmedCopySource() {
  const copyFile = path.join(uiDir, "copy.js");
  const rawSource = fs.readFileSync(copyFile, "utf8");
  const mod = await import(`${pathToFileURL(copyFile).href}?t=${Date.now()}`);
  const webLocales = {};
  for (const [localeCode, localeData] of Object.entries(mod.UI_LOCALES || {})) {
    const trimmed = { ...localeData };
    trimmed.desktop = {
      about: {
        stateLabels: localeData?.desktop?.about?.stateLabels || {},
      },
    };
    webLocales[localeCode] = trimmed;
  }

  const headMarker = "const ZH_COPY =";
  const tailMarker = "export const UI_COPY = UI_LOCALES.zh;";
  const headIdx = rawSource.indexOf(headMarker);
  const tailIdx = rawSource.indexOf(tailMarker);
  if (headIdx < 0 || tailIdx < 0 || tailIdx <= headIdx) {
    throw new Error("Unexpected structure in src/ui/copy.js; cannot slice Web-trimmed UI_LOCALES");
  }

  return [
    rawSource.slice(0, headIdx),
    `export const UI_LOCALES = Object.freeze(${JSON.stringify(webLocales)});\n\n`,
    rawSource.slice(tailIdx),
  ].join("");
}

function createWebResolverPlugin({ trimmedCopySource }) {
  const lazyHighlightCode = [
    'const esc=(v)=>String(v??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll(\'"\',"&quot;").replaceAll("\'","&#39;");',
    "export function highlightCode(codeText, opts) {",
    "  const fn = globalThis.__lmcpHighlightCode;",
    '  if (typeof fn === "function") return fn(codeText, opts);',
    "  globalThis.__lmcpRequestHighlightRefresh?.();",
    "  return esc(codeText);",
    "}",
  ].join("\n");

  return {
    name: "lmcp-web-ui-resolver",
    resolveId(source, importer) {
      if (source === "/assets/workspace-kit.js") {
        return { id: "/assets/workspace-kit.js", external: true };
      }
      if (source === "/assets/copy.js") {
        return VIRTUAL_WEB_COPY;
      }
      if (
        source === "./syntax-highlight.js" &&
        importer &&
        importer.replace(/\\/g, "/").endsWith("/markdown.js")
      ) {
        return VIRTUAL_LAZY_HL;
      }
      if (/^\/assets\/([A-Za-z0-9_./-]+\.js)$/.test(source)) {
        const rel = source.slice("/assets/".length);
        return path.join(publicDir, rel);
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_WEB_COPY) return lazyLoad(trimmedCopySource);
      if (id === VIRTUAL_LAZY_HL) return lazyLoad(lazyHighlightCode);
      return null;
    },
  };
}

function lazyLoad(code) {
  return { code, moduleType: "js" };
}

function createWorkspaceKitPlugin() {
  const escStubCode = [
    "export function escHtml(value) {",
    '  return String(value ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll(\'"\',"&quot;").replaceAll("\'","&#39;");',
    "}",
  ].join("\n");

  return {
    name: "lmcp-workspace-kit-resolver",
    resolveId(source) {
      if (source === "/assets/markdown.js") {
        return VIRTUAL_ESC_STUB;
      }
      if (/^\/assets\/([A-Za-z0-9_./-]+\.js)$/.test(source)) {
        const rel = source.slice("/assets/".length);
        return path.join(publicDir, rel);
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_ESC_STUB) return lazyLoad(escStubCode);
      return null;
    },
  };
}

async function bundleSingleEntry(rolldown, { input, external = [], plugins = [] }) {
  const bundle = await rolldown({
    input,
    external,
    plugins,
    platform: "browser",
  });
  try {
    const { output } = await bundle.generate({
      format: "es",
      minify: true,
      comments: false,
      codeSplitting: false,
    });
    const entry = output.find((chunk) => chunk.type === "chunk" && chunk.isEntry);
    if (!entry) {
      throw new Error(`No entry chunk produced for ${input}`);
    }
    return entry.code;
  } finally {
    await bundle.close();
  }
}

function minifyHtmlEntry(rawHtml) {
  return String(rawHtml || "")
    .replace(
      /\s*<link\s+rel=["']modulepreload["']\s+href=["']\/assets\/(?:copy|markdown|turn-timeline|session-context-helpers)\.js["']\s*\/?>\r?\n?/gi,
      ""
    )
    .replace(/>\s+</g, "><")
    .trim();
}

export async function buildWebUi({ silent = false } = {}) {
  const { rolldown, lightningcss, minifyJs } = loadViteToolchain();
  const trimmedCopySource = await buildTrimmedCopySource();

  const stageDir = `${distDir}.staging-${process.pid}`;
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    const appOut = path.join(stageDir, "app.js");
    const kitOut = path.join(stageDir, "workspace-kit.js");
    const cssOut = path.join(stageDir, "styles.css");
    const themeOut = path.join(stageDir, "theme-init.js");
    const htmlOut = path.join(stageDir, "index.html");

    const appCode = await bundleSingleEntry(rolldown, {
      input: path.join(publicDir, "app.js"),
      external: ["/assets/workspace-kit.js"],
      plugins: [createWebResolverPlugin({ trimmedCopySource })],
    });
    fs.writeFileSync(appOut, appCode, "utf8");

    const kitCode = await bundleSingleEntry(rolldown, {
      input: path.join(publicDir, "workspace-kit.js"),
      plugins: [createWorkspaceKitPlugin()],
    });
    fs.writeFileSync(kitOut, kitCode, "utf8");

    const cssRaw = fs.readFileSync(path.join(publicDir, "styles.css"));
    const cssMin = lightningcss.transform({
      filename: "styles.css",
      code: cssRaw,
      minify: true,
    });
    fs.writeFileSync(cssOut, cssMin.code);

    const themeRaw = fs.readFileSync(path.join(publicDir, "theme-init.js"), "utf8");
    const themeMin = await minifyJs("theme-init.js", themeRaw);
    if (Array.isArray(themeMin?.errors) && themeMin.errors.length > 0) {
      throw new Error(`Failed minifying theme-init.js: ${themeMin.errors.map((e) => e.message || e).join("; ")}`);
    }
    fs.writeFileSync(themeOut, themeMin.code, "utf8");

    const htmlRaw = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
    const htmlMin = minifyHtmlEntry(htmlRaw);
    fs.writeFileSync(htmlOut, htmlMin, "utf8");

    const sourceDigest = computeUiSourceDigest({ publicDir, uiDir });
    const meta = {
      sourceDigest,
      builtAt: new Date().toISOString(),
      extraFiles: [],
    };
    fs.writeFileSync(path.join(stageDir, ".build-meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");

    fs.rmSync(distDir, { recursive: true, force: true });
    fs.renameSync(stageDir, distDir);

    const beforeInitialFiles = [
      path.join(publicDir, "index.html"),
      path.join(publicDir, "theme-init.js"),
      path.join(publicDir, "styles.css"),
      path.join(publicDir, "app.js"),
      path.join(uiDir, "copy.js"),
      path.join(publicDir, "markdown.js"),
      path.join(publicDir, "markdown-parser.js"),
      path.join(publicDir, "syntax-highlight.js"),
      path.join(publicDir, "turn-timeline.js"),
      path.join(publicDir, "session-context-helpers.js"),
      path.join(publicDir, "composer-attachments.js"),
      path.join(publicDir, "mobile-nav-helpers.js"),
      path.join(publicDir, "secret-env-helpers.js"),
      path.join(publicDir, "toast-queue.js"),
      path.join(publicDir, "webrtc-p2p.js"),
    ];
    const beforeLazyFiles = [
      path.join(publicDir, "workspace-kit.js"),
      path.join(publicDir, "media-preview.js"),
      path.join(publicDir, "code-editor-helpers.js"),
      path.join(publicDir, "preview-routing.js"),
    ];

    const beforeInitialStats = sumStats(beforeInitialFiles.map((f) => measureCompressed(fs.readFileSync(f))));
    const beforeTotalStats = sumStats([...beforeInitialFiles, ...beforeLazyFiles].map((f) => measureCompressed(fs.readFileSync(f))));

    const afterApp = measureCompressed(fs.readFileSync(path.join(distDir, "app.js")));
    const afterKit = measureCompressed(fs.readFileSync(path.join(distDir, "workspace-kit.js")));
    const afterCss = measureCompressed(fs.readFileSync(path.join(distDir, "styles.css")));
    const afterTheme = measureCompressed(fs.readFileSync(path.join(distDir, "theme-init.js")));
    const afterHtml = measureCompressed(fs.readFileSync(path.join(distDir, "index.html")));
    const afterInitialStats = sumStats([afterHtml, afterTheme, afterCss, afterApp]);
    const afterTotalStats = sumStats([afterHtml, afterTheme, afterCss, afterApp, afterKit]);

    if (!silent) {
      console.log(`Built ${path.relative(root, distDir)} (digest=${sourceDigest}):`);
      console.log(
        `  Initial shell (before): raw=${fmtKb(beforeInitialStats.raw)}, gzip=${fmtKb(beforeInitialStats.gz)}, br=${fmtKb(beforeInitialStats.br)} (${beforeInitialFiles.length} requests)`
      );
      console.log(
        `  Initial shell (after) : raw=${fmtKb(afterInitialStats.raw)}, gzip=${fmtKb(afterInitialStats.gz)}, br=${fmtKb(afterInitialStats.br)} (4 requests: html+theme+css+app.js)`
      );
      console.log(
        `  Lazy workspace-kit.js : raw=${fmtKb(afterKit.raw)}, gzip=${fmtKb(afterKit.gz)}, br=${fmtKb(afterKit.br)}`
      );
      console.log(
        `  Total Web payload     : ${fmtKb(beforeTotalStats.raw)} -> ${fmtKb(afterTotalStats.raw)} raw | ${fmtKb(beforeTotalStats.br)} -> ${fmtKb(afterTotalStats.br)} br`
      );
    }

    return {
      sourceDigest,
      beforeInitialStats,
      afterInitialStats,
      afterKit,
      beforeTotalStats,
      afterTotalStats,
    };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await buildWebUi();
}
