"use strict";

const { execFileSync, execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const rceditMod = require("rcedit");
const { buildWindowsIcon } = require("./build-ico.cjs");
const { ensureMsiAssets } = require("./build-msi-assets.cjs");
const {
  buildBundledPackageManifest,
  copyPackagedMetaFiles,
  ensureCloudflaredBinary,
  ensureCuaDriverBinaries,
  ensureEverythingBinary,
  ensureReleaseTsfunnelBinary,
  resolveWindowsOpenSsh,
} = require("./release-bins.cjs");

const rcedit = typeof rceditMod === "function" ? rceditMod : rceditMod.rcedit;

const ROOT_DIR = path.resolve(__dirname, "..", "..");
const RELEASE_DIR = path.join(ROOT_DIR, "dist-release");
const DISPLAY_NAME = "本地智控";
const ASCII_NAME = "LocalMCP";
const EXE_NAME = `${ASCII_NAME}.exe`;
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")).version || "0.0.2";

function copyFileChecked(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

const WIX_UNINSTALL_CUSTOM_ACTION =
  '<CustomAction Id="cleanupOnUninstall" Directory="APPLICATIONFOLDER" ExeCommand="powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File &quot;[APPLICATIONFOLDER]resources\\app\\desktop\\win-uninstall-cleanup.ps1&quot;" Execute="immediate" Impersonate="yes" Return="ignore"/>';

const WIX_UNINSTALL_SEQUENCE_ITEM =
  '<Custom Action="cleanupOnUninstall" After="InstallInitialize"><![CDATA[REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE]]></Custom>';

const WIX_CLOSE_APP_CUSTOM_ACTION =
  '<CustomAction Id="closeRunningApp" Directory="APPLICATIONFOLDER" ExeCommand="powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command &quot;$raw=&apos;[APPLICATIONFOLDER]&apos;.Trim(); if(-not $raw -or $raw -match &apos;^\[.*\]$&apos;){$la=[Environment]::GetFolderPath(&apos;LocalApplicationData&apos;); if($la){$raw=Join-Path $la &apos;Programs\LocalMCP&apos;}}; if($raw){$d=$raw.TrimEnd(&apos;\&apos;).ToLowerInvariant()+&apos;\&apos;; foreach($n in @(&apos;LocalMCP&apos;,&apos;cloudflared&apos;,&apos;frpc&apos;,&apos;localmcp-tsfunnel&apos;,&apos;Everything&apos;,&apos;cua-driver&apos;,&apos;node&apos;)){Get-Process -Name $n -ErrorAction SilentlyContinue|ForEach-Object{$p=&apos;&apos;;try{$p=[string]$_.Path}catch{};if($p -and $p.ToLowerInvariant().StartsWith($d)){Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue}}}}; Start-Sleep -Milliseconds 600&quot;" Execute="immediate" Impersonate="yes" Return="ignore"/>';

const WIX_CLOSE_APP_SEQUENCE_ITEM =
  '<Custom Action="closeRunningApp" Before="InstallValidate">1</Custom>';

function xmlAttrEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectWixUninstallCleanup(wxsXml, options = {}) {
  const xml = String(wxsXml || "");
  if (!xml) {
    throw new Error("Empty WiX project XML.");
  }

  let next = xml;

  // 1. Disable Windows Restart Manager FilesInUse dialog & close running instances before InstallValidate
  if (!next.includes('Id="MSIRESTARTMANAGERCONTROL"')) {
    next = next.replace(
      /(<Product\b[^>]*>)/,
      '$1\n    <Property Id="MSIRESTARTMANAGERCONTROL" Value="Disable"/>'
    );
  }

  // 2. Remove previous version files before installing new unversioned assets (prevents stale renderer-dist/index.html)
  if (/<MajorUpgrade\b[^>]*>/.test(next)) {
    next = next.replace(/<MajorUpgrade\b([^>]*)\/>/, (_full, attrs) => {
      let a = String(attrs || "");
      a = a.replace(/\s+Schedule="[^"]*"/g, "").replace(/\s+AllowSameVersionUpgrades="[^"]*"/g, "").replace(/\s+IgnoreRemoveFailure="[^"]*"/g, "");
      return `<MajorUpgrade Schedule="afterInstallInitialize" AllowSameVersionUpgrades="yes" IgnoreRemoveFailure="yes"${a}/>`;
    });
  }

  // 3. Inject uninstall cleanup & pre-validate process closer into InstallExecuteSequence / InstallUISequence
  const hasCleanupAction = next.includes('Id="cleanupOnUninstall"');
  const hasCleanupSeq = next.includes('Action="cleanupOnUninstall"');
  const hasCloseAction = next.includes('Id="closeRunningApp"');
  const hasCloseExecSeq =
    /<InstallExecuteSequence\b[^>]*>[\s\S]*?Action="closeRunningApp"[\s\S]*?<\/InstallExecuteSequence>/.test(next);

  const actionDecls = [];
  if (!hasCleanupAction) actionDecls.push(`    ${WIX_UNINSTALL_CUSTOM_ACTION}`);
  if (!hasCloseAction) actionDecls.push(`    ${WIX_CLOSE_APP_CUSTOM_ACTION}`);

  if (/<InstallExecuteSequence\b[^>]*>/.test(next) && next.includes("</InstallExecuteSequence>")) {
    if (actionDecls.length > 0) {
      next = next.replace(
        /(<InstallExecuteSequence\b[^>]*>)/,
        (_m, g1) => `${actionDecls.join("\n")}\n      ${g1}`
      );
    }
    if (!hasCloseExecSeq) {
      next = next.replace(
        /(<InstallExecuteSequence\b[^>]*>)/,
        (_m, g1) => `${g1}\n          ${WIX_CLOSE_APP_SEQUENCE_ITEM}`
      );
    }
    if (!hasCleanupSeq) {
      next = next.replace(
        "</InstallExecuteSequence>",
        () => `  ${WIX_UNINSTALL_SEQUENCE_ITEM}\n        </InstallExecuteSequence>`
      );
    }
  } else if (next.includes("</Product>")) {
    const snippet = [
      ...actionDecls,
      "    <InstallExecuteSequence>",
      `      ${WIX_CLOSE_APP_SEQUENCE_ITEM}`,
      `      ${WIX_UNINSTALL_SEQUENCE_ITEM}`,
      "    </InstallExecuteSequence>",
      "  </Product>",
    ].join("\n");
    next = next.replace("</Product>", () => snippet);
  } else {
    throw new Error("Unable to locate <InstallExecuteSequence> or </Product> in WiX XML.");
  }

  // 4. Optional branding bitmaps, streamlined 2-step UI, localized font & culture overrides
  if (options.dialogBmpPath && !next.includes('Id="WixUIDialogBmp"')) {
    next = next.replace(
      "</Product>",
      () => `    <WixVariable Id="WixUIDialogBmp" Value="${xmlAttrEscape(options.dialogBmpPath)}"/>\n  </Product>`
    );
  }
  if (options.bannerBmpPath && !next.includes('Id="WixUIBannerBmp"')) {
    next = next.replace(
      "</Product>",
      () => `    <WixVariable Id="WixUIBannerBmp" Value="${xmlAttrEscape(options.bannerBmpPath)}"/>\n  </Product>`
    );
  }

  if (options.streamlineWizard) {
    // Skip redundant InstallScopeDlg & InstallDirDlg for single-user installer while preserving
    // per-user ALLUSERS="" reset + FindRelatedProducts re-evaluation so interactive upgrades detect existing installs:
    // WelcomeDlg -> VerifyReadyDlg -> ProgressDlg -> ExitDialog
    next = next.replace(
      /<Publish Dialog="WelcomeDlg" Control="Next" Event="NewDialog" Value="InstallScopeDlg"([^>]*)>NOT Installed<\/Publish>/,
      [
        '<Publish Dialog="WelcomeDlg" Control="Next" Property="WixAppFolder" Value="WixPerUserFolder" Order="1">NOT Installed</Publish>',
        '        <Publish Dialog="WelcomeDlg" Control="Next" Property="ALLUSERS" Value="{}" Order="1">NOT Installed</Publish>',
        '        <Publish Dialog="WelcomeDlg" Control="Next" Event="DoAction" Value="FindRelatedProducts" Order="1">NOT Installed</Publish>',
        '        <Publish Dialog="WelcomeDlg" Control="Next" Event="NewDialog" Value="VerifyReadyDlg"$1>NOT Installed</Publish>',
      ].join("\n")
    );
    next = next.replace(
      /<Publish Dialog="VerifyReadyDlg" Control="Back" Event="NewDialog" Value="InstallScopeDlg"([^>]*)>NOT Installed<\/Publish>/,
      '<Publish Dialog="VerifyReadyDlg" Control="Back" Event="NewDialog" Value="WelcomeDlg"$1>NOT Installed</Publish>'
    );
    next = next.replace(
      /<Property Id="WIXUI_EXITDIALOGOPTIONALCHECKBOXTEXT" Value="[^"]*"\/>/,
      '<Property Id="WIXUI_EXITDIALOGOPTIONALCHECKBOXTEXT" Value="!(loc.LaunchAppText)"/>'
    );
  }

  if (options.fontFace) {
    const face = xmlAttrEscape(options.fontFace);
    const fontBlock = [
      "    <UI>",
      `      <TextStyle Id="LocalMcpFontBigger" FaceName="${face}" Size="12" Bold="yes"/>`,
      `      <TextStyle Id="LocalMcpFontTitle" FaceName="${face}" Size="10" Bold="yes"/>`,
      "    </UI>",
    ].join("\n");
    if (next.includes('Id="LocalMcpFontBigger"')) {
      next = next.replace(/FaceName="[^"]*"(\s+Size="(?:12|10)")/g, `FaceName="${face}"$1`);
    } else if (next.includes("</Product>")) {
      next = next.replace("</Product>", `${fontBlock}\n  </Product>`);
    }
  }

  if (options.languageId) {
    next = next.replace(
      /(<Product\b[^>]*\bLanguage=")[^"]+(")/,
      `$1${String(options.languageId)}$2`
    );
  }

  if (options.productName) {
    next = next.replace(
      /(<Product\b[^>]*\bName=")[^"]+(")/,
      `$1${xmlAttrEscape(options.productName)}$2`
    );
  }

  return next;
}

function findWixToolsetDir() {
  const cacheRoot = path.join(
    process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local"),
    "electron-builder",
    "Cache"
  );
  if (!fs.existsSync(cacheRoot)) return null;
  const dirs = fs.readdirSync(cacheRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith("wix"));
  for (const d of dirs) {
    const base = path.join(cacheRoot, d.name);
    if (fs.existsSync(path.join(base, "candle.exe")) && fs.existsSync(path.join(base, "light.exe"))) {
      return base;
    }
    for (const sub of fs.readdirSync(base, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const cand = path.join(base, sub.name);
      if (fs.existsSync(path.join(cand, "candle.exe")) && fs.existsSync(path.join(cand, "light.exe"))) {
        return cand;
      }
    }
  }
  return null;
}

function buildAndEmbedLocalizedMsiTransforms({ baseMsiPath, savedWxsPath, appOutDir, cabCacheDir }) {
  const wixDir = findWixToolsetDir();
  if (!wixDir) {
    console.warn("[release] Skipping MSI multilingual transform embedding: WiX cache directory not found.");
    return;
  }
  if (!fs.existsSync(savedWxsPath)) {
    console.warn("[release] Skipping MSI multilingual transform embedding: saved WXS not found.");
    return;
  }

  const workDir = path.join(RELEASE_DIR, "_msi-l10n-work");
  fs.mkdirSync(workDir, { recursive: true });
  const baseWxs = fs.readFileSync(savedWxsPath, "utf8");
  const candleExe = path.join(wixDir, "candle.exe");
  const lightExe = path.join(wixDir, "light.exe");
  const l10nDir = path.join(__dirname, "msi-l10n");

  const locales = [
    {
      lcid: "2052",
      culture: "zh-cn",
      wxl: path.join(l10nDir, "zh-CN.wxl"),
      fontFace: "Microsoft YaHei UI",
      productName: DISPLAY_NAME,
    },
    {
      lcid: "1041",
      culture: "ja-jp",
      wxl: path.join(l10nDir, "ja-JP.wxl"),
      fontFace: "Yu Gothic UI",
      productName: ASCII_NAME,
    },
  ];

  const transformSpecs = [];
  try {
    for (const loc of locales) {
      console.log(`[release] Building localized MSI transform (${loc.culture} / ${loc.lcid})...`);
      const locWxsPath = path.join(workDir, `project-${loc.lcid}.wxs`);
      const locObjPath = path.join(workDir, `project-${loc.lcid}.wixobj`);
      const locMsiPath = path.join(workDir, `loc-${loc.lcid}.msi`);

      const locXml = injectWixUninstallCleanup(baseWxs, {
        languageId: loc.lcid,
        fontFace: loc.fontFace,
        productName: loc.productName,
      });
      fs.writeFileSync(locWxsPath, locXml, "utf8");

      execFileSync(
        candleExe,
        ["-arch", "x64", `-dappDir=${appOutDir}`, "-out", locObjPath, locWxsPath],
        { cwd: workDir, stdio: "inherit", windowsHide: true }
      );
      execFileSync(
        lightExe,
        [
          "-out",
          locMsiPath,
          "-spdb",
          "-sw1076",
          "-sval",
          `-dappDir=${appOutDir}`,
          "-ext",
          "WixUIExtension",
          "-loc",
          loc.wxl,
          `-cultures:${loc.culture}`,
          "-cc",
          cabCacheDir,
          locObjPath,
        ],
        { cwd: workDir, stdio: "inherit", windowsHide: true }
      );
      transformSpecs.push(`${loc.lcid}=${locMsiPath}`);
    }

    const embedScript = path.join(__dirname, "msi-embed-l10n.ps1");
    execFileSync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        embedScript,
        "-BaseMsi",
        baseMsiPath,
        "-TransformsSpec",
        transformSpecs.join(";"),
      ],
      { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true }
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(cabCacheDir, { recursive: true, force: true });
  }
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

async function buildBaseUnpacked(targetDir, { portable, icoPath }) {
  const electronDist = path.join(ROOT_DIR, "node_modules", "electron", "dist");
  const exePath = path.join(targetDir, EXE_NAME);

  const electronExeSrc = path.join(electronDist, "electron.exe");
  const electronInstallScript = path.join(ROOT_DIR, "node_modules", "electron", "install.js");
  if (!fs.existsSync(electronExeSrc) && fs.existsSync(electronInstallScript)) {
    console.log("[release] Electron runtime binary missing; running node_modules/electron/install.js...");
    execFileSync(process.execPath, [electronInstallScript], {
      cwd: ROOT_DIR,
      stdio: "inherit",
      env: process.env,
      windowsHide: true,
    });
  }
  if (!fs.existsSync(electronExeSrc)) {
    throw new Error("Missing electron.exe in node_modules/electron/dist.");
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.cpSync(electronDist, targetDir, { recursive: true });
  const rawElectronExe = path.join(targetDir, "electron.exe");

  await rcedit(rawElectronExe, {
    icon: icoPath,
    "file-version": `${PKG_VERSION}.0`,
    "product-version": `${PKG_VERSION}.0`,
    "version-string": {
      CompanyName: "Tong Li (ssesweb)",
      FileDescription: `${DISPLAY_NAME} (${ASCII_NAME})`,
      ProductName: `${DISPLAY_NAME} (${ASCII_NAME})`,
      InternalName: ASCII_NAME,
      OriginalFilename: EXE_NAME,
    },
  });
  fs.renameSync(rawElectronExe, exePath);

  const defaultAsar = path.join(targetDir, "resources", "default_app.asar");
  if (fs.existsSync(defaultAsar)) {
    fs.rmSync(defaultAsar, { force: true });
  }

  // Prune unused Chromium locale packs (keep zh-CN, zh-TW, en-US, en-GB) and 5MB license dump to offset bundled Cua Driver size.
  const localesDir = path.join(targetDir, "locales");
  if (fs.existsSync(localesDir)) {
    const keepLocales = new Set(["zh-CN.pak", "zh-TW.pak", "en-US.pak", "en-GB.pak"]);
    for (const file of fs.readdirSync(localesDir)) {
      if (!keepLocales.has(file)) {
        fs.rmSync(path.join(localesDir, file), { force: true });
      }
    }
  }
  const chromiumLicenses = path.join(targetDir, "LICENSES.chromium.html");
  if (fs.existsSync(chromiumLicenses)) {
    fs.rmSync(chromiumLicenses, { force: true });
  }

  const appResDir = path.join(targetDir, "resources", "app");
  fs.mkdirSync(path.join(appResDir, "desktop"), { recursive: true });

  const { prodPkg } = buildBundledPackageManifest({ rootDir: ROOT_DIR, productName: DISPLAY_NAME });
  fs.writeFileSync(path.join(appResDir, "package.json"), JSON.stringify(prodPkg, null, 2), "utf8");
  copyPackagedMetaFiles(ROOT_DIR, appResDir);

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
    "desktop/win-uninstall-cleanup.ps1",
  ]) {
    copyFileChecked(path.join(ROOT_DIR, rel), path.join(appResDir, rel));
  }

  fs.cpSync(path.join(ROOT_DIR, "desktop", "renderer-dist"), path.join(appResDir, "desktop", "renderer-dist"), {
    recursive: true,
  });
  fs.cpSync(path.join(ROOT_DIR, "src"), path.join(appResDir, "src"), { recursive: true });

  console.log(`[release] Installing minimal production dependencies into ${appResDir}...`);
  execSync("npm install --omit=dev --prefer-offline --ignore-scripts --no-audit --no-fund", {
    cwd: appResDir,
    stdio: "inherit",
    windowsHide: true,
  });
  const pruned = pruneNodeModules(path.join(appResDir, "node_modules"));
  console.log(`[release] Pruned ${pruned.removedFiles} non-runtime files and ${pruned.removedDirs} dirs from node_modules.`);

  const binDir = path.join(targetDir, "resources", "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const cfSrc = await ensureCloudflaredBinary({ rootDir: ROOT_DIR, platform: "win32", arch: "x64" });
  copyFileChecked(cfSrc, path.join(binDir, "cloudflared.exe"));

  const tsfSrc = await ensureReleaseTsfunnelBinary({ rootDir: ROOT_DIR, platform: "win32", arch: "x64" });
  copyFileChecked(tsfSrc, path.join(binDir, "localmcp-tsfunnel.exe"));

  const sshInfo = resolveWindowsOpenSsh();
  if (sshInfo) {
    copyFileChecked(sshInfo.sshPath, path.join(binDir, "ssh.exe"));
    for (const meta of ["LICENSE.txt", "NOTICE.txt"]) {
      const mSrc = path.join(sshInfo.sshDir, meta);
      if (fs.existsSync(mSrc)) {
        fs.copyFileSync(mSrc, path.join(binDir, `openssh-${meta}`));
      }
    }
  } else {
    console.warn("[release] Warning: Windows System32 OpenSSH ssh.exe not found; runtime will fall back to PATH.");
  }

  const cuaBins = await ensureCuaDriverBinaries({ rootDir: ROOT_DIR, platform: "win32", arch: "x64" });
  for (const item of cuaBins) {
    copyFileChecked(item.full, path.join(binDir, item.name));
  }

  const everythingBin = await ensureEverythingBinary({ rootDir: ROOT_DIR, platform: "win32", arch: "x64" });
  if (everythingBin) {
    copyFileChecked(everythingBin.exePath, path.join(binDir, "Everything.exe"));
    copyFileChecked(everythingBin.licensePath, path.join(binDir, "everything-LICENSE.txt"));
  }

  for (const forbidden of ["GUIDE.md", ".env"]) {
    if (fs.existsSync(path.join(appResDir, forbidden))) {
      throw new Error(`Refusing to package local private file: ${forbidden}`);
    }
  }

  if (portable) {
    fs.writeFileSync(path.join(targetDir, "portable.flag"), "portable=1\n", "utf8");
    fs.mkdirSync(path.join(targetDir, "data"), { recursive: true });
  }
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("Windows release build must run on Windows.");
  }

  const skipSetup = process.argv.includes("--portable-only");

  console.log("[release] Building renderer UI, Web UI bundle, and Windows icon...");
  execSync("npm run desktop:ui", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
  execSync("npm run ui:web", { cwd: ROOT_DIR, stdio: "inherit", windowsHide: true });
  const icoPath = buildWindowsIcon();

  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  const portableDir = path.join(RELEASE_DIR, `${ASCII_NAME}-${PKG_VERSION}-win-x64-portable`);
  const portableZip = path.join(RELEASE_DIR, `${ASCII_NAME}-${PKG_VERSION}-win-x64-portable.zip`);
  await buildBaseUnpacked(portableDir, { portable: true, icoPath });

  if (fs.existsSync(portableZip)) {
    fs.rmSync(portableZip, { force: true });
  }
  console.log(`[release] Creating UTF-8 portable zip: ${portableZip}`);
  let zippedWith7z = false;
  try {
    execFileSync(
      "7z",
      ["a", "-tzip", "-mmt=on", "-mx=5", "-mcu=on", portableZip, path.basename(portableDir)],
      { cwd: RELEASE_DIR, stdio: "inherit", windowsHide: true }
    );
    zippedWith7z = true;
  } catch {
    zippedWith7z = false;
  }
  if (!zippedWith7z) {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:ZIP_SRC, $env:ZIP_DEST, [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)",
      ],
      {
        stdio: "inherit",
        windowsHide: true,
        env: {
          ...process.env,
          ZIP_SRC: portableDir,
          ZIP_DEST: portableZip,
        },
      }
    );
  }

  if (!skipSetup) {
    // Reuse portableDir in place (avoids copying ~435 MB twice) by removing portable markers before NSIS packaging.
    fs.rmSync(path.join(portableDir, "portable.flag"), { force: true });
    fs.rmSync(path.join(portableDir, "data"), { recursive: true, force: true });

    const msiAssets = ensureMsiAssets(path.join(ROOT_DIR, "desktop", ".generated"));
    const msiName = `${ASCII_NAME}-${PKG_VERSION}-win-x64.msi`;
    const msiOutputPath = path.join(RELEASE_DIR, msiName);
    const ebConfigPath = path.join(RELEASE_DIR, "_eb-msi.cjs");
    const savedWxsPath = path.join(RELEASE_DIR, "_msi-project-patched.wxs");
    const cabCacheDir = path.join(RELEASE_DIR, "_msi-cab-cache");
    const enWxlPath = path.join(__dirname, "msi-l10n", "en-US.wxl");
    fs.rmSync(cabCacheDir, { recursive: true, force: true });
    fs.mkdirSync(cabCacheDir, { recursive: true });

    const ebConfig = {
      appId: "dev.localmcp.desktop",
      productName: ASCII_NAME,
      publish: null,
      copyright: "Copyright (c) 2026 Tong Li (ssesweb)",
      directories: {
        output: RELEASE_DIR,
      },
      win: {
        target: [{ target: "msi", arch: ["x64"] }],
        icon: icoPath,
        executableName: ASCII_NAME,
      },
      msi: {
        oneClick: false,
        perMachine: false,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: DISPLAY_NAME,
        runAfterFinish: true,
        warningsAsErrors: false,
        additionalLightArgs: [
          "-loc",
          enWxlPath,
          "-cultures:en-us",
          "-cc",
          cabCacheDir,
        ],
        artifactName: msiName,
      },
    };
    const buildReleaseModulePath = path.join(__dirname, "build-release.cjs");
    const injectOpts = {
      dialogBmpPath: msiAssets.dialogBmpPath,
      bannerBmpPath: msiAssets.bannerBmpPath,
      streamlineWizard: true,
      fontFace: "Segoe UI",
    };
    const ebConfigSource = [
      '"use strict";',
      'const fs = require("node:fs");',
      `const { injectWixUninstallCleanup } = require(${JSON.stringify(buildReleaseModulePath)});`,
      `const baseConfig = ${JSON.stringify(ebConfig, null, 2)};`,
      `const injectOpts = ${JSON.stringify(injectOpts, null, 2)};`,
      `const savedWxsPath = ${JSON.stringify(savedWxsPath)};`,
      "module.exports = {",
      "  ...baseConfig,",
      "  msiProjectCreated: async (wxsPath) => {",
      '    const raw = fs.readFileSync(wxsPath, "utf8");',
      "    const patched = injectWixUninstallCleanup(raw, injectOpts);",
      '    fs.writeFileSync(wxsPath, patched, "utf8");',
      '    fs.writeFileSync(savedWxsPath, patched, "utf8");',
      "  },",
      "};",
      "",
    ].join("\n");
    fs.writeFileSync(ebConfigPath, ebConfigSource, "utf8");

    console.log("[release] Building single-user multilingual Windows MSI installer via electron-builder...");
    const ebBin = path.join(ROOT_DIR, "node_modules", ".bin", "electron-builder.cmd");
    execSync(`"${ebBin}" --win msi --x64 --publish never --prepackaged "${portableDir}" --config "${ebConfigPath}"`, {
      cwd: ROOT_DIR,
      stdio: "inherit",
      windowsHide: true,
    });

    buildAndEmbedLocalizedMsiTransforms({
      baseMsiPath: msiOutputPath,
      savedWxsPath,
      appOutDir: portableDir,
      cabCacheDir,
    });

    // Restore portable markers in portableDir so the unpacked portable folder remains ready to run.
    fs.writeFileSync(path.join(portableDir, "portable.flag"), "portable=1\n", "utf8");
    fs.mkdirSync(path.join(portableDir, "data"), { recursive: true });
    fs.rmSync(ebConfigPath, { force: true });
    fs.rmSync(savedWxsPath, { force: true });
  }

  console.log("[release] Done! Output directory:", RELEASE_DIR);
}

module.exports = {
  injectWixUninstallCleanup,
  pruneNodeModules,
};

if (require.main === module) {
  main().catch((err) => {
    console.error("[release] Failed:", err);
    process.exit(1);
  });
}
