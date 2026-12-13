"use strict";

const { execFileSync, execSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  ensureCloudflaredBinary,
  ensureCuaDriverBinaries,
  ensureReleaseTsfunnelBinary,
} = require("./release-bins.cjs");
const { createMacDmgBackgroundPng, createMacDmgInstallHelperHtml } = require("./dmg-guide-gen.cjs");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const RELEASE_DIR = path.join(ROOT_DIR, "dist-release");
const DISPLAY_NAME = "本地智控";
const ASCII_NAME = "LocalMCP";
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version || "0.0.2";

function copyFileChecked(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function pruneNodeModules(modulesDir) {
  if (!fs.existsSync(modulesDir)) return { removedFiles: 0, removedDirs: 0 };
  const dropDirNames = new Set(["test", "tests", "__tests__", "docs", ".github", "example", "examples"]);
  const keepLegalRe = /^(?:license|notice)(?:[.\-_].*)?$/i;
  const dropFileRe = /(?:\.d\.[cm]?ts|\.map)$/i;
  const dropDocFileRe = /^(?:readme|changelog|history)(?:[.\-_].*)?$/i;
  let removedFiles = 0;
  let removedDirs = 0;

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dropDirNames.has(entry.name.toLowerCase())) {
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs += 1;
        } else {
          walk(full);
        }
      } else if (entry.isFile()) {
        if (keepLegalRe.test(entry.name)) continue;
        if (dropFileRe.test(entry.name) || dropDocFileRe.test(entry.name)) {
          fs.rmSync(full, { force: true });
          removedFiles += 1;
        }
      }
    }
  };
  walk(modulesDir);
  return { removedFiles, removedDirs };
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("macOS release build must run on macOS.");
  }

  console.log("[mac-release] Building renderer UI and Web UI bundle...");
  execSync("npm run desktop:ui", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
  execSync("npm run ui:web", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const stageDir = path.join(RELEASE_DIR, "_mac-stage");
  const binDir = path.join(RELEASE_DIR, "_mac-extra-bin");
  const iconPng = path.join(RELEASE_DIR, "_mac-icon-512.png");
  const dmgBgPng = path.join(RELEASE_DIR, "_mac-dmg-bg.png");
  const helperHtmlPath = path.join(RELEASE_DIR, "_mac-install-helper.html");
  const ebConfigPath = path.join(RELEASE_DIR, "_eb-mac.cjs");

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "desktop"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  try {
    const { prodPkg } = buildBundledPackageManifest({ rootDir: ROOT_DIR, productName: ASCII_NAME });
    fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(prodPkg, null, 2), "utf8");
    copyPackagedMetaFiles(ROOT_DIR, stageDir);

    for (const rel of [
      "desktop/main.cjs",
      "desktop/device-icon.cjs",
      "desktop/mac-menu.cjs",
      "desktop/hot-updater.cjs",
      "desktop/migration.cjs",
      "desktop/perf-profile.cjs",
      "desktop/preload.cjs",
      "desktop/runtime-manager.cjs",
      "desktop/tunnel-subdomain.cjs",
      "desktop/cloudflare-auth-helper.cjs",
      "desktop/frp-helper.cjs",
      "desktop/tsfunnel-helper.cjs",
      "desktop/icon-gen.cjs",
    ]) {
      copyFileChecked(path.join(ROOT_DIR, rel), path.join(stageDir, rel));
    }

    fs.cpSync(path.join(ROOT_DIR, "desktop", "renderer-dist"), path.join(stageDir, "desktop", "renderer-dist"), {
      recursive: true,
    });
    fs.cpSync(path.join(ROOT_DIR, "src"), path.join(stageDir, "src"), { recursive: true });

    for (const forbidden of ["GUIDE.md", ".env"]) {
      if (fs.existsSync(path.join(stageDir, forbidden))) {
        throw new Error(`Refusing to package local private file: ${forbidden}`);
      }
    }

    console.log("[mac-release] Installing minimal production dependencies...");
    execSync("npm install --omit=dev --ignore-scripts --no-audit --no-fund", {
      cwd: stageDir,
      stdio: "inherit",
      windowsHide: true,
    });
    const pruned = pruneNodeModules(path.join(stageDir, "node_modules"));
    console.log(`[mac-release] Pruned ${pruned.removedFiles} non-runtime files and ${pruned.removedDirs} dirs from node_modules.`);

    const cfSrc = await ensureCloudflaredBinary({ rootDir: ROOT_DIR, platform: "darwin", arch: "arm64" });
    copyFileChecked(cfSrc, path.join(binDir, "cloudflared"));
    fs.chmodSync(path.join(binDir, "cloudflared"), 0o755);

    const tsfSrc = await ensureReleaseTsfunnelBinary({ rootDir: ROOT_DIR, platform: "darwin", arch: "arm64" });
    copyFileChecked(tsfSrc, path.join(binDir, "localmcp-tsfunnel"));
    fs.chmodSync(path.join(binDir, "localmcp-tsfunnel"), 0o755);

    const cuaBins = await ensureCuaDriverBinaries({ rootDir: ROOT_DIR, platform: "darwin", arch: "arm64" });
    for (const item of cuaBins) {
      copyFileChecked(item.full, path.join(binDir, item.name));
      fs.chmodSync(path.join(binDir, item.name), 0o755);
    }

    const { createAppIconPng } = require("../icon-gen.cjs");
    fs.writeFileSync(iconPng, createAppIconPng(512, null));
    const swiftBgScript = path.join(__dirname, "render-dmg-bg-mac.swift");
    let renderedSwiftBg = false;
    if (fs.existsSync(swiftBgScript)) {
      const swiftRes = spawnSync("swift", [swiftBgScript, dmgBgPng], { stdio: "pipe", windowsHide: true });
      if (swiftRes.status === 0 && fs.existsSync(dmgBgPng)) {
        renderedSwiftBg = true;
      }
    }
    if (!renderedSwiftBg) {
      fs.writeFileSync(dmgBgPng, createMacDmgBackgroundPng({ width: 540, height: 420 }));
    }
    fs.writeFileSync(helperHtmlPath, createMacDmgInstallHelperHtml({ version: PKG_VERSION }), "utf8");

    const ebConfig = {
      appId: "dev.localmcp.desktop",
      productName: ASCII_NAME,
      publish: null,
      asar: false,
      directories: {
        app: stageDir,
        output: RELEASE_DIR,
      },
      electronLanguages: ["en", "zh_CN", "zh_TW", "ja"],
      extraResources: [{ from: binDir, to: "bin", filter: ["cloudflared", "cua-driver", "localmcp-tsfunnel"] }],
      dmg: {
        title: `${ASCII_NAME} v${PKG_VERSION}`,
        background: dmgBgPng,
        window: { width: 540, height: 462 },
        iconSize: 80,
        contents: [
          { x: 145, y: 118, type: "file" },
          { x: 395, y: 118, type: "link", path: "/Applications" },
          { x: 440, y: 300, type: "file", path: helperHtmlPath, name: "Install Helper · 安装助手.html" },
        ],
      },
      mac: {
        category: "public.app-category.developer-tools",
        icon: iconPng,
        identity: null,
        extendInfo: {
          LSHasLocalizedDisplayName: true,
        },
        target: [{ target: "dmg", arch: ["arm64"] }],
        artifactName: `${ASCII_NAME}-${PKG_VERSION}-mac-\${arch}.\${ext}`,
      },
    };
    const ebConfigSource = [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const baseConfig = ${JSON.stringify(ebConfig, null, 2)};`,
      "module.exports = {",
      "  ...baseConfig,",
      "  afterPack: async (context) => {",
      '    const appName = `${context.packager.appInfo.productFilename}.app`;',
      '    const resDir = path.join(context.appOutDir, appName, "Contents", "Resources");',
      "    if (!fs.existsSync(resDir)) return;",
      "    const lprojMap = {",
      `      zh_CN: ${JSON.stringify(DISPLAY_NAME)},`,
      `      zh_TW: ${JSON.stringify(DISPLAY_NAME)},`,
      `      en: ${JSON.stringify(ASCII_NAME)},`,
      `      ja: ${JSON.stringify(ASCII_NAME)},`,
      "    };",
      "    for (const [locale, label] of Object.entries(lprojMap)) {",
      '      const dir = path.join(resDir, `${locale}.lproj`);',
      "      fs.mkdirSync(dir, { recursive: true });",
      '      const body = `CFBundleDisplayName = "${label}";\\nCFBundleName = "${label}";\\n`;',
      '      fs.writeFileSync(path.join(dir, "InfoPlist.strings"), body, "utf8");',
      "    }",
      "  },",
      "};",
      "",
    ].join("\n");
    fs.writeFileSync(ebConfigPath, ebConfigSource, "utf8");

    console.log("[mac-release] Packaging arm64 DMG via electron-builder...");
    const ebBin = path.join(ROOT_DIR, "node_modules", ".bin", "electron-builder");
    execFileSync(ebBin, ["--mac", "--arm64", "--publish", "never", "--config", ebConfigPath], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      windowsHide: true,
      env: {
        ...process.env,
        CSC_IDENTITY_AUTO_DISCOVERY: "false",
      },
    });

    const macOutDir = path.join(RELEASE_DIR, "mac-arm64");
    const appEntry = fs
      .readdirSync(macOutDir, { withFileTypes: true })
      .find((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
    if (!appEntry) {
      throw new Error(`Built .app bundle not found inside ${macOutDir}`);
    }
    const appBundlePath = path.join(macOutDir, appEntry.name);
    const macZipPath = path.join(RELEASE_DIR, `${ASCII_NAME}-${PKG_VERSION}-mac-arm64.zip`);
    fs.rmSync(macZipPath, { force: true });
    console.log(`[mac-release] Packaging silent-update archive: ${macZipPath}`);
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appBundlePath, macZipPath], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      windowsHide: true,
    });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(ebConfigPath, { force: true });
    fs.rmSync(iconPng, { force: true });
    fs.rmSync(dmgBgPng, { force: true });
    fs.rmSync(helperHtmlPath, { force: true });
  }
  console.log("[mac-release] Done! Output directory:", RELEASE_DIR);
}

main().catch((err) => {
  console.error("[mac-release] Failed:", err);
  process.exit(1);
});
