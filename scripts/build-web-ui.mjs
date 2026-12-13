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

function loadEsbuild() {
  const req = createRequire(import.meta.url);
  const vitePath = req.resolve("vite", { paths: [root] });
  const viteReq = createRequire(vitePath);
  return viteReq("esbuild");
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
  return {
    name: "lmcp-web-ui-resolver",
    setup(build) {
      build.onResolve({ filter: /^\/assets\/workspace-kit\.js$/ }, () => ({
        path: "/assets/workspace-kit.js",
        external: true,
      }));

      build.onResolve({ filter: /^\/assets\/copy\.js$/ }, () => ({
        path: path.join(uiDir, "copy.js"),
        namespace: "lmcp-web-copy",
      }));

      build.onLoad({ filter: /.*/, namespace: "lmcp-web-copy" }, () => ({
        contents: trimmedCopySource,
        loader: "js",
        resolveDir: uiDir,
      }));

      build.onResolve({ filter: /^\.\/syntax-highlight\.js$/ }, (args) => {
        if (args.importer && args.importer.replace(/\\/g, "/").endsWith("/markdown.js")) {
          return { path: "lmcp-lazy-highlight", namespace: "lmcp-lazy-highlight" };
        }
        return null;
      });

      build.onLoad({ filter: /.*/, namespace: "lmcp-lazy-highlight" }, () => ({
        contents: [
          'const esc=(v)=>String(v??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll(\'"\',"&quot;").replaceAll("\'","&#39;");',
          "export function highlightCode(codeText, opts) {",
          "  const fn = globalThis.__lmcpHighlightCode;",
          '  if (typeof fn === "function") return fn(codeText, opts);',
          "  globalThis.__lmcpRequestHighlightRefresh?.();",
          "  return esc(codeText);",
          "}",
        ].join("\n"),
        loader: "js",
      }));

      build.onResolve({ filter: /^\/assets\/([A-Za-z0-9_./-]+\.js)$/ }, (args) => {
        const rel = args.path.slice("/assets/".length);
        return { path: path.join(publicDir, rel) };
      });
    },
  };
}

function createWorkspaceKitPlugin() {
  return {
    name: "lmcp-workspace-kit-resolver",
    setup(build) {
      build.onResolve({ filter: /^\/assets\/markdown\.js$/ }, () => ({
        path: "lmcp-esc-stub",
        namespace: "lmcp-esc-stub",
      }));

      build.onLoad({ filter: /.*/, namespace: "lmcp-esc-stub" }, () => ({
        contents: [
          "export function escHtml(value) {",
          '  return String(value ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll(\'"\',"&quot;").replaceAll("\'","&#39;");',
          "}",
        ].join("\n"),
        loader: "js",
      }));

      build.onResolve({ filter: /^\/assets\/([A-Za-z0-9_./-]+\.js)$/ }, (args) => {
        const rel = args.path.slice("/assets/".length);
        return { path: path.join(publicDir, rel) };
      });
    },
  };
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
  const esbuild = loadEsbuild();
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

    await esbuild.build({
      entryPoints: [path.join(publicDir, "app.js")],
      outfile: appOut,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      minify: true,
      legalComments: "none",
      plugins: [createWebResolverPlugin({ trimmedCopySource })],
    });

    await esbuild.build({
      entryPoints: [path.join(publicDir, "workspace-kit.js")],
      outfile: kitOut,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      minify: true,
      legalComments: "none",
      plugins: [createWorkspaceKitPlugin()],
    });

    const cssRaw = fs.readFileSync(path.join(publicDir, "styles.css"), "utf8");
    const cssMin = await esbuild.transform(cssRaw, {
      loader: "css",
      minify: true,
      legalComments: "none",
    });
    fs.writeFileSync(cssOut, cssMin.code, "utf8");

    const themeRaw = fs.readFileSync(path.join(publicDir, "theme-init.js"), "utf8");
    const themeMin = await esbuild.transform(themeRaw, {
      loader: "js",
      minify: true,
      target: ["es2022"],
      legalComments: "none",
    });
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
      path.join(publicDir, "secret-env-helpers.js"),
      path.join(publicDir, "toast-queue.js"),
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
