import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const DEFAULT_CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; frame-src 'self'";

const COMPRESSIBLE_CONTENT_TYPE_RE = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg\+xml)/i;
const MIN_COMPRESS_BYTES = 512;

export function negotiateContentEncoding(acceptEncodingHeader, entry) {
  if (!entry?.compressible) return null;
  const raw = String(acceptEncodingHeader || "").toLowerCase();
  if (!raw) return null;
  const tokens = raw.split(",").map((part) => {
    const [encPart, ...params] = part.trim().split(";");
    const enc = encPart.trim();
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    return { enc, q: Number.isFinite(q) ? q : 1 };
  });
  const qualityFor = (name) => {
    const exact = tokens.find((t) => t.enc === name);
    if (exact) return exact.q;
    const wildcard = tokens.find((t) => t.enc === "*");
    return wildcard ? wildcard.q : 0;
  };
  const brQ = entry.br ? qualityFor("br") : 0;
  const gzQ = entry.gzip ? qualityFor("gzip") : 0;
  if (brQ > 0 && brQ >= gzQ) return "br";
  if (gzQ > 0) return "gzip";
  return null;
}

function buildCompressedVariants(content, contentType) {
  const compressible =
    COMPRESSIBLE_CONTENT_TYPE_RE.test(String(contentType || "")) && content.length >= MIN_COMPRESS_BYTES;
  if (!compressible) {
    return { compressible: false, br: null, gzip: null };
  }
  let br = null;
  let gzip = null;
  try {
    const out = brotliCompressSync(content, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    if (out.length < content.length) br = out;
  } catch {}
  try {
    const out = gzipSync(content, { level: 6 });
    if (out.length < content.length) gzip = out;
  } catch {}
  return { compressible: Boolean(br || gzip), br, gzip };
}

export const UI_STATIC_ASSET_DEFS = Object.freeze([
  { routePath: "/remote/chat", relFile: "index.html", root: "public", contentType: "text/html; charset=utf-8", kind: "html" },
  { routePath: "/assets/styles.css", relFile: "styles.css", root: "public", contentType: "text/css; charset=utf-8", kind: "css" },
  { routePath: "/assets/theme-init.js", relFile: "theme-init.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/app.js", relFile: "app.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/markdown.js", relFile: "markdown.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/media-preview.js", relFile: "media-preview.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/markdown-parser.js", relFile: "markdown-parser.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/preview-routing.js", relFile: "preview-routing.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/syntax-highlight.js", relFile: "syntax-highlight.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/code-editor-helpers.js", relFile: "code-editor-helpers.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/secret-env-helpers.js", relFile: "secret-env-helpers.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/turn-timeline.js", relFile: "turn-timeline.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/session-context-helpers.js", relFile: "session-context-helpers.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/composer-attachments.js", relFile: "composer-attachments.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/mobile-nav-helpers.js", relFile: "mobile-nav-helpers.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/toast-queue.js", relFile: "toast-queue.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/webrtc-p2p.js", relFile: "webrtc-p2p.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/workspace-kit.js", relFile: "workspace-kit.js", root: "public", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/copy.js", relFile: "copy.js", root: "ui", contentType: "application/javascript; charset=utf-8", kind: "js" },
  { routePath: "/assets/manifest.json", relFile: "manifest.json", root: "public", contentType: "application/manifest+json; charset=utf-8", kind: "manifest" },
  { routePath: "/assets/icon.svg", relFile: "icon.svg", root: "public", contentType: "image/svg+xml; charset=utf-8", kind: "binary" },
  { routePath: "/assets/favicon.png", relFile: "favicon.png", root: "public", contentType: "image/png", kind: "binary" },
  { routePath: "/assets/favicon.ico", relFile: "favicon.ico", root: "public", contentType: "image/x-icon", kind: "binary" },
  { routePath: "/assets/fonts/chakra-petch-500.woff2", relFile: "fonts/chakra-petch-500.woff2", root: "public", contentType: "font/woff2", kind: "binary" },
  { routePath: "/assets/fonts/chakra-petch-600.woff2", relFile: "fonts/chakra-petch-600.woff2", root: "public", contentType: "font/woff2", kind: "binary" },
  { routePath: "/assets/fonts/chakra-petch-700.woff2", relFile: "fonts/chakra-petch-700.woff2", root: "public", contentType: "font/woff2", kind: "binary" },
]);

function computeStrongEtag(buf) {
  return `"${createHash("sha256").update(buf).digest("hex").slice(0, 16)}"`;
}

export function matchesIfNoneMatch(headerVal, etag) {
  if (!headerVal || !etag) return false;
  const raw = String(headerVal).trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const normalizedTarget = String(etag).replace(/^W\//i, "");
  for (const part of raw.split(",")) {
    const candidate = part.trim().replace(/^W\//i, "");
    if (candidate && candidate === normalizedTarget) return true;
  }
  return false;
}

export function rewriteHtmlWithVersion(html, version) {
  let out = String(html || "").replace(
    /\b(src|href)=(["'])(\/assets\/[^"'?#]+)\2/g,
    (_, attr, quote, assetPath) => `${attr}=${quote}${assetPath}?v=${version}${quote}`
  );
  const metaTag = `<meta name="lmcp-ui-version" content="${version}" />`;
  if (/<meta\s+name=["']lmcp-ui-version["'][^>]*>/i.test(out)) {
    out = out.replace(/<meta\s+name=["']lmcp-ui-version["'][^>]*>/i, metaTag);
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `  ${metaTag}\n</head>`);
  }
  return out;
}

export function rewriteJsImportsWithVersion(source, version) {
  let out = String(source || "");
  out = out.replace(
    /(\bfrom\s*["'])((?:\/assets\/|\.\/)[A-Za-z0-9_./-]+\.js)(["'])/g,
    (_, prefix, spec, quote) => `${prefix}${spec}?v=${version}${quote}`
  );
  out = out.replace(
    /((?:^|[;\r\n])\s*import\s*["'])((?:\/assets\/|\.\/)[A-Za-z0-9_./-]+\.js)(["'])/g,
    (_, prefix, spec, quote) => `${prefix}${spec}?v=${version}${quote}`
  );
  out = out.replace(
    /(\bimport\s*\(\s*)(["'`])((?:\/assets\/|\.\/)[A-Za-z0-9_./-]+\.js)\2(\s*\))/g,
    (_, prefix, quote, spec, suffix) => `${prefix}${quote}${spec}?v=${version}${quote}${suffix}`
  );
  return out;
}

export function rewriteCssUrlsWithVersion(css, version) {
  return String(css || "").replace(
    /\burl\(\s*(["']?)(\/assets\/[^"')?#]+)\1\s*\)/g,
    (_, quote, assetPath) => {
      const q = quote || '"';
      return `url(${q}${assetPath}?v=${version}${q})`;
    }
  );
}

export function rewriteManifestWithVersion(rawJson, version) {
  return String(rawJson || "").replace(
    /"(\/assets\/icon\.svg)"/g,
    `"/assets/icon.svg?v=${version}"`
  );
}

function buildRewrittenContent(def, rawBuf, version) {
  if (def.kind === "html") {
    return Buffer.from(rewriteHtmlWithVersion(rawBuf.toString("utf8"), version), "utf8");
  }
  if (def.kind === "js") {
    return Buffer.from(rewriteJsImportsWithVersion(rawBuf.toString("utf8"), version), "utf8");
  }
  if (def.kind === "css") {
    return Buffer.from(rewriteCssUrlsWithVersion(rawBuf.toString("utf8"), version), "utf8");
  }
  if (def.kind === "manifest") {
    return Buffer.from(rewriteManifestWithVersion(rawBuf.toString("utf8"), version), "utf8");
  }
  return rawBuf;
}

export function computeUiSourceDigest({ publicDir, uiDir }) {
  const hasher = createHash("sha256");
  for (const def of UI_STATIC_ASSET_DEFS) {
    if (def.kind === "binary") continue;
    const full = path.join(def.root === "ui" ? uiDir : publicDir, def.relFile);
    hasher.update(def.relFile);
    hasher.update("\0");
    try {
      hasher.update(readFileSync(full));
    } catch {
      hasher.update("missing");
    }
    hasher.update("\0");
  }
  return hasher.digest("hex").slice(0, 16);
}

function resolveBundledDistState({ publicDir, publicDistDir, uiDir }) {
  if (!publicDistDir || process.env.LMCP_DISABLE_WEB_BUNDLE === "1") {
    return { active: false, extraDefs: [], distMetaSig: "off" };
  }
  const metaPath = path.join(publicDistDir, ".build-meta.json");
  if (!existsSync(metaPath)) {
    return { active: false, extraDefs: [], distMetaSig: "nometa" };
  }
  try {
    const metaStat = statSync(metaPath, { bigint: true });
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    const expectedDigest = String(meta?.sourceDigest || "");
    if (!expectedDigest) {
      return { active: false, extraDefs: [], distMetaSig: "empty" };
    }
    const extraFiles = Array.isArray(meta?.extraFiles) ? meta.extraFiles : [];
    const extraDefs = extraFiles
      .map((rel) => String(rel || "").replace(/\\/g, "/").replace(/^\/+/, ""))
      .filter((rel) => /^[A-Za-z0-9_./-]+\.(?:js|css)$/.test(rel) && !rel.includes(".."))
      .map((rel) => ({
        routePath: `/assets/${rel}`,
        relFile: rel,
        root: "public-dist",
        contentType: rel.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8",
        kind: rel.endsWith(".css") ? "css" : "js",
      }));
    return {
      active: true,
      expectedDigest,
      extraDefs,
      distMetaSig: `${metaStat.size}:${metaStat.mtimeNs}`,
    };
  } catch {
    return { active: false, extraDefs: [], distMetaSig: "err" };
  }
}

export function createUiStaticAssets({ publicDir, publicDistDir = "", uiDir }) {
  const baseDefs = UI_STATIC_ASSET_DEFS.map((def) => ({
    ...def,
    sourceFullPath: path.join(def.root === "ui" ? uiDir : publicDir, def.relFile),
  }));

  let cachedSnapshot = null;
  let cachedDigest = null;

  function computeSnapshot() {
    const srcStatParts = [];
    for (const def of baseDefs) {
      try {
        const st = statSync(def.sourceFullPath, { bigint: true });
        if (!st.isFile()) {
          srcStatParts.push(`${def.relFile}:missing`);
          continue;
        }
        srcStatParts.push(`${def.relFile}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
      } catch {
        srcStatParts.push(`${def.relFile}:missing`);
      }
    }
    const sourceStatSig = srcStatParts.join("|");
    const distInfo = resolveBundledDistState({ publicDir, publicDistDir, uiDir });

    let useDist = false;
    if (distInfo.active) {
      if (!cachedDigest || cachedDigest.sourceStatSig !== sourceStatSig) {
        cachedDigest = {
          sourceStatSig,
          digest: computeUiSourceDigest({ publicDir, uiDir }),
        };
      }
      useDist = cachedDigest.digest === distInfo.expectedDigest;
    }

    const activeDefs = useDist
      ? [
          ...baseDefs.map((def) => {
            if (publicDistDir && def.kind !== "binary" && existsSync(path.join(publicDistDir, def.relFile))) {
              return { ...def, fullPath: path.join(publicDistDir, def.relFile) };
            }
            return { ...def, fullPath: def.sourceFullPath };
          }),
          ...distInfo.extraDefs.map((def) => ({
            ...def,
            fullPath: path.join(publicDistDir, def.relFile),
          })),
        ]
      : baseDefs.map((def) => ({ ...def, fullPath: def.sourceFullPath }));

    const statSigParts = [useDist ? `dist:${distInfo.distMetaSig}` : "raw"];
    const available = [];

    for (const def of activeDefs) {
      try {
        const st = statSync(def.fullPath, { bigint: true });
        if (!st.isFile()) {
          statSigParts.push(`${def.relFile}:missing`);
          continue;
        }
        statSigParts.push(`${def.relFile}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
        available.push(def);
      } catch {
        statSigParts.push(`${def.relFile}:missing`);
      }
    }

    const signature = statSigParts.join("|");
    if (cachedSnapshot && cachedSnapshot.signature === signature) {
      return cachedSnapshot;
    }

    const globalHasher = createHash("sha256");
    globalHasher.update(useDist ? "dist\0" : "raw\0");
    const rawEntries = [];

    for (const def of available) {
      try {
        const rawBuf = readFileSync(def.fullPath);
        globalHasher.update(def.relFile);
        globalHasher.update("\0");
        globalHasher.update(rawBuf);
        globalHasher.update("\0");
        rawEntries.push({ def, rawBuf });
      } catch {
        // Ignore transient read race; next request will re-stat cleanly.
      }
    }

    const version = globalHasher.digest("hex").slice(0, 10);
    const entries = new Map();
    const defByRel = new Map();
    const routeToRel = new Map();

    for (const { def, rawBuf } of rawEntries) {
      const content = buildRewrittenContent(def, rawBuf, version);
      const variants = buildCompressedVariants(content, def.contentType);
      entries.set(def.relFile, {
        content,
        contentType: def.contentType,
        etag: computeStrongEtag(content),
        ...variants,
      });
      defByRel.set(def.relFile, def);
      if (def.routePath && def.kind !== "html") {
        routeToRel.set(def.routePath, def.relFile);
      }
    }

    const versionJson = Buffer.from(JSON.stringify({ version, bundled: useDist }), "utf8");
    const versionEntry = {
      content: versionJson,
      contentType: "application/json; charset=utf-8",
      etag: computeStrongEtag(versionJson),
      compressible: false,
      br: null,
      gzip: null,
    };

    cachedSnapshot = {
      signature,
      version,
      bundled: useDist,
      entries,
      defByRel,
      routeToRel,
      versionEntry,
    };
    return cachedSnapshot;
  }

  function buildCacheHeaders({ tier, etag }) {
    if (tier === "immutable") {
      return {
        "Cache-Control": "public, max-age=31536000, immutable",
        "CDN-Cache-Control": "public, max-age=31536000, immutable",
        "Cloudflare-CDN-Cache-Control": "public, max-age=31536000, immutable",
        ETag: etag,
      };
    }
    return {
      "Cache-Control": "no-cache, must-revalidate",
      Pragma: "no-cache",
      "CDN-Cache-Control": "no-store",
      "Cloudflare-CDN-Cache-Control": "no-store",
      ETag: etag,
    };
  }

  function sendEntry(req, res, entry, { tier, securityHeaders, extraHeaders = null, includeCsp }) {
    const cacheHeaders = buildCacheHeaders({ tier, etag: entry.etag });
    const baseHeaders = {
      ...securityHeaders,
      ...cacheHeaders,
      ...(extraHeaders || {}),
      ...(entry.compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(includeCsp ? { "Content-Security-Policy": DEFAULT_CSP } : {}),
    };

    if (matchesIfNoneMatch(req.headers?.["if-none-match"], entry.etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    const encoding = negotiateContentEncoding(req.headers?.["accept-encoding"], entry);
    const body = encoding === "br" ? entry.br : encoding === "gzip" ? entry.gzip : entry.content;

    res.writeHead(200, {
      ...baseHeaders,
      "Content-Type": entry.contentType,
      ...(encoding ? { "Content-Encoding": encoding } : {}),
      "Content-Length": String(body.length),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(body);
  }

  function serveAsset(req, res, url, relFile, { securityHeaders, extraHeaders = null }) {
    const snapshot = computeSnapshot();
    const entry = snapshot.entries.get(relFile);
    if (!entry) {
      res.writeHead(404, securityHeaders).end("Not Found");
      return;
    }
    const def = snapshot.defByRel.get(relFile);
    const reqVersion = url?.searchParams?.get("v") || "";
    const isHtmlEntry = def?.kind === "html";
    const tier = !isHtmlEntry && reqVersion && reqVersion === snapshot.version ? "immutable" : "revalidate";
    sendEntry(req, res, entry, { tier, securityHeaders, extraHeaders, includeCsp: true });
  }

  function resolveRoute(pathname) {
    return computeSnapshot().routeToRel.get(pathname) || "";
  }

  function serveVersionManifest(req, res, { securityHeaders }) {
    const snapshot = computeSnapshot();
    sendEntry(req, res, snapshot.versionEntry, {
      tier: "revalidate",
      securityHeaders,
      includeCsp: false,
    });
  }

  function getVersion() {
    return computeSnapshot().version;
  }

  return {
    getVersion,
    resolveRoute,
    serveAsset,
    serveVersionManifest,
  };
}
