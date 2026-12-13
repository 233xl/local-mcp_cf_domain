// Shared standard authentication page template for both OAuth (/oauth/authorize)
// and Remote Web Workbench (/ & /remote/chat/* unauthenticated gate).

export function htmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractEmbeddedCredential(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return "";
  if (
    /^https?:\/\//i.test(trimmed) ||
    /(?:^|[?&#])(?:secret-key|secret_key|key|k)=/i.test(trimmed) ||
    trimmed.includes("secret-key=")
  ) {
    try {
      const parsed = new URL(
        /^https?:\/\//i.test(trimmed) ? trimmed : `https://local.invalid/${trimmed.replace(/^\/+/, "")}`
      );
      const fromQuery =
        parsed.searchParams.get("secret-key") ||
        parsed.searchParams.get("secret_key") ||
        parsed.searchParams.get("key");
      if (fromQuery && fromQuery.trim()) return fromQuery.trim();
      const hashBody = parsed.hash.replace(/^#/, "");
      if (hashBody) {
        const hashParams = new URLSearchParams(hashBody);
        const fromHash =
          hashParams.get("k") ||
          hashParams.get("secret-key") ||
          hashParams.get("key");
        if (fromHash && fromHash.trim()) return fromHash.trim();
      }
    } catch {
      const m = trimmed.match(/(?:^|[?&#])(?:secret-key|secret_key|key|k)=([^&#\s]+)/i);
      if (m && m[1]) {
        try {
          return decodeURIComponent(m[1]).trim();
        } catch {
          return m[1].trim();
        }
      }
    }
  }
  return "";
}

export function sanitizeSessionRedirectPath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed || /[\r\n\0\\]/.test(trimmed) || trimmed.startsWith("//")) return "";
  try {
    const parsed = new URL(trimmed, "https://local.invalid");
    if (parsed.origin !== "https://local.invalid") return "";
    if (!/^\/remote\/chat(?:\/|$)/i.test(parsed.pathname) || parsed.pathname.startsWith("//")) return "";
    parsed.searchParams.delete("secret-key");
    parsed.searchParams.delete("secret_key");
    parsed.searchParams.delete("key");
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "";
  }
}

export function extractSessionDeepLinkTarget(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return "";
  let candidate = "";
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed.split(/\s+/)[0];
  } else if (/^\/remote\/chat(?:\/|[?#]|$)/i.test(trimmed)) {
    candidate = trimmed.split(/\s+/)[0];
  } else {
    const embeddedUrl = trimmed.match(/https?:\/\/[^\s"'<>]+\/remote\/chat(?:\/[^\s"'<>]*)?/i);
    if (embeddedUrl && embeddedUrl[0]) {
      candidate = embeddedUrl[0].replace(/[),.;!?]+$/, "");
    }
  }
  if (!candidate) return "";
  try {
    const parsed = /^https?:\/\//i.test(candidate)
      ? new URL(candidate)
      : new URL(candidate, "https://local.invalid");
    return sanitizeSessionRedirectPath(`${parsed.pathname}${parsed.search}`);
  } catch {
    return "";
  }
}

export function analyzeAuthInput(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return { kind: "empty", key: "", targetPath: "" };
  const embeddedKey = extractEmbeddedCredential(trimmed);
  const targetPath = extractSessionDeepLinkTarget(trimmed);
  if (embeddedKey) {
    return { kind: "credential_url", key: embeddedKey, targetPath };
  }
  if (targetPath) {
    return { kind: "session_link_without_key", key: "", targetPath };
  }
  return { kind: "credential", key: trimmed, targetPath: "" };
}

export function extractCredentialFromInput(rawInput) {
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) return "";
  return extractEmbeddedCredential(trimmed) || trimmed;
}

const OAUTH_I18N = {
  zh: {
    pageTitle: "连接授权 · 本地智控 LocalMCP",
    brand: "本地智控 · LocalMCP",
    headingTpl: "授权 {client} 连接本机",
    descKeyTpl: "即将接入「{server}」，两步完成本机授权：",
    descPinTpl: "即将接入「{server}」。请输入本机「本地智控」客户端中配置的独立控制授权码。",
    fieldKeyLabel: "连接密钥",
    fieldPinLabel: "控制授权码",
    placeholderKey: "粘贴连接密钥或带 secret-key 的完整链接",
    placeholderPin: "输入独立控制授权码",
    showBtn: "显示",
    hideBtn: "隐藏",
    pasteBtn: "粘贴",
    submitBtn: "确认授权",
    submittingBtn: "授权中...",
    errorKey: "连接密钥不匹配，请打开本机「本地智控」客户端核对当前密钥后重试。",
    errorPin: "控制授权码不匹配，请核对本机设置后重试。",
    targetLabel: "目标设备",
    deviceIdLabel: "设备 ID",
    step1Pre: "打开本地智控「01 接入」，点击",
    step1Chip: "复制连接地址",
    step2Text: "回到此页点击下方「粘贴」并确认授权",
  },
  en: {
    pageTitle: "Authorize Connection · LocalMCP",
    brand: "LocalMCP",
    headingTpl: "Authorize {client}",
    descKeyTpl: "Connecting to \"{server}\" — complete in two quick steps:",
    descPinTpl: "Connecting to \"{server}\". Enter the Control PIN configured in your LocalMCP desktop app.",
    fieldKeyLabel: "Connection key",
    fieldPinLabel: "Control PIN",
    placeholderKey: "Paste connection key or full MCP URL",
    placeholderPin: "Enter Control PIN",
    showBtn: "Show",
    hideBtn: "Hide",
    pasteBtn: "Paste",
    submitBtn: "Authorize connection",
    submittingBtn: "Authorizing...",
    errorKey: "Incorrect connection key. Check the active key in your LocalMCP desktop app and try again.",
    errorPin: "Incorrect Control PIN. Verify your LocalMCP settings and try again.",
    targetLabel: "Target host",
    deviceIdLabel: "Device ID",
    step1Pre: "Open LocalMCP \"01 Connect\" and click",
    step1Chip: "Copy Connector URL",
    step2Text: "Return here, click Paste below, and authorize",
  },
  ja: {
    pageTitle: "接続の許可 · LocalMCP",
    brand: "LocalMCP · 本地智控",
    headingTpl: "{client} の接続を許可",
    descKeyTpl: "「{server}」へ接続します（2 ステップで完了）：",
    descPinTpl: "「{server}」へ接続します。LocalMCP に設定された制御 PIN を入力してください。",
    fieldKeyLabel: "接続キー",
    fieldPinLabel: "制御 PIN",
    placeholderKey: "接続キーまたは MCP URL を貼り付け",
    placeholderPin: "制御 PIN を入力",
    showBtn: "表示",
    hideBtn: "隠す",
    pasteBtn: "貼付",
    submitBtn: "認証して接続",
    submittingBtn: "認証中...",
    errorKey: "接続キーが一致しません。LocalMCP アプリで現在のキーを確認して再試行してください。",
    errorPin: "制御 PIN が一致しません。設定を確認して再試行してください。",
    targetLabel: "接続先ホスト",
    deviceIdLabel: "デバイス ID",
    step1Pre: "LocalMCP の「01 接続」を開き、クリック：",
    step1Chip: "接続URLをコピー",
    step2Text: "下の「貼付」を押して認証を完了",
  },
};

const UI_I18N = {
  zh: {
    pageTitle: "本地智控 · 远程工作台",
    brand: "本地智控 · 远程工作台",
    headingTpl: "验证访问密钥",
    descKeyTpl: "即将接入「{server}」，两步完成工作台验证：",
    descPinTpl: "即将接入「{server}」，请输入访问密钥。",
    fieldKeyLabel: "访问密钥",
    fieldPinLabel: "访问密钥",
    placeholderKey: "粘贴连接密钥或带 secret-key 的完整链接",
    placeholderPin: "粘贴连接密钥或带 secret-key 的完整链接",
    showBtn: "显示",
    hideBtn: "隐藏",
    pasteBtn: "粘贴",
    submitBtn: "进入工作台",
    submittingBtn: "验证中...",
    errorKey: "密钥不正确，请核对后重试",
    errorPin: "密钥不正确，请核对后重试",
    sessionLinkHint: "已识别目标会话链接（该链接不含密钥），请粘贴桌面端『复制连接地址』或纯访问密钥以继续跳转",
    targetLabel: "目标设备",
    deviceIdLabel: "设备 ID",
    step1Pre: "打开本地智控「01 接入」，点击",
    step1Chip: "复制连接地址",
    step2Text: "回到此页点击下方「粘贴」并进入工作台",
    langAuto: "自动",
    themeAuto: "自动",
    themeLight: "极昼·浅",
    themeDark: "曜黑·暗",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "自动（跟随系统）",
    themeLightHint: "极昼 · 浅 (ZENITH)",
    themeDarkHint: "曜黑 · 暗 (ECLIPSE)",
    themeSwitchTip: "外观：{current}，点击切换至{next}",
  },
  en: {
    pageTitle: "LocalMCP · Remote Cockpit",
    brand: "LocalMCP · Remote Cockpit",
    headingTpl: "Verify Access Key",
    descKeyTpl: "Connecting to \"{server}\" — complete in two quick steps:",
    descPinTpl: "Connecting to \"{server}\". Enter your access key.",
    fieldKeyLabel: "Secret key",
    fieldPinLabel: "Secret key",
    placeholderKey: "Paste connection key or full URL with secret-key",
    placeholderPin: "Paste connection key or full URL with secret-key",
    showBtn: "Show",
    hideBtn: "Hide",
    pasteBtn: "Paste",
    submitBtn: "Enter Cockpit",
    submittingBtn: "Verifying...",
    errorKey: "Invalid secret key, please check and try again",
    errorPin: "Invalid secret key, please check and try again",
    sessionLinkHint: "Session link detected (no access key included). Paste \"Copy Connector URL\" from LocalMCP desktop or your access key to continue.",
    targetLabel: "Target host",
    deviceIdLabel: "Device ID",
    step1Pre: "Open LocalMCP \"01 Connect\" and click",
    step1Chip: "Copy Connector URL",
    step2Text: "Return here, click Paste below, and open Cockpit",
    langAuto: "Auto",
    themeAuto: "Auto",
    themeLight: "Zenith",
    themeDark: "Eclipse",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "Auto (System)",
    themeLightHint: "Zenith · Light",
    themeDarkHint: "Eclipse · Dark",
    themeSwitchTip: "Theme: {current}, click to switch to {next}",
  },
  ja: {
    pageTitle: "LocalMCP · リモート作業台",
    brand: "LocalMCP · リモート作業台",
    headingTpl: "アクセスキーを確認",
    descKeyTpl: "「{server}」へ接続します（2 ステップで完了）：",
    descPinTpl: "「{server}」へ接続します。アクセスキーを入力してください。",
    fieldKeyLabel: "アクセスキー",
    fieldPinLabel: "アクセスキー",
    placeholderKey: "接続キーまたは secret-key 付き URL を貼り付け",
    placeholderPin: "接続キーまたは secret-key 付き URL を貼り付け",
    showBtn: "表示",
    hideBtn: "隠す",
    pasteBtn: "貼付",
    submitBtn: "作業台に入る",
    submittingBtn: "確認中...",
    errorKey: "アクセスキーが正しくありません。確認して再試行してください",
    errorPin: "アクセスキーが正しくありません。確認して再試行してください",
    sessionLinkHint: "セッションリンクを検出しました（キー未含）。デスクトップの「接続URLをコピー」またはアクセスキーを貼り付けて続行してください。",
    targetLabel: "接続先ホスト",
    deviceIdLabel: "デバイス ID",
    step1Pre: "LocalMCP の「01 接続」を開き、クリック：",
    step1Chip: "接続URLをコピー",
    step2Text: "下の「貼付」を押して作業台を開く",
    langAuto: "自動",
    themeAuto: "自動",
    themeLight: "白昼·明",
    themeDark: "曜黒·暗",
    themeLightCode: "ZENITH",
    themeDarkCode: "ECLIPSE",
    themeAutoHint: "自動（システム連動）",
    themeLightHint: "白昼 · 明 (ZENITH)",
    themeDarkHint: "曜黒 · 暗 (ECLIPSE)",
    themeSwitchTip: "外観: {current}（クリックで{next}へ切替）",
  },
};

export function getAuthSessionLinkHint(lang = "zh") {
  const dict = UI_I18N[lang] || UI_I18N.zh;
  return dict.sessionLinkHint;
}

export function detectAuthPageLanguage(req, explicitLang, uiLanguage) {
  const norm = (v) => {
    const s = String(v || "").trim().toLowerCase();
    if (!s || s === "auto") return "";
    if (s.startsWith("zh")) return "zh";
    if (s.startsWith("ja")) return "ja";
    if (s.startsWith("en")) return "en";
    return "";
  };
  const fromQuery = norm(explicitLang);
  if (fromQuery) return { lang: fromQuery, hasExplicit: true };

  const accept = String(req?.headers?.["accept-language"] || "");
  if (accept) {
    const parts = accept.split(",").map((p) => p.split(";")[0].trim());
    for (const part of parts) {
      const hit = norm(part);
      if (hit) return { lang: hit, hasExplicit: false };
    }
  }
  const fromConfig = norm(uiLanguage);
  if (fromConfig) return { lang: fromConfig, hasExplicit: false };
  return { lang: "zh", hasExplicit: false };
}

export function renderAuthPageHtml({
  mode = "oauth",
  lang = "zh",
  langPref = "auto",
  hasExplicitLang = false,
  usePin = false,
  hasError = false,
  errorMessage = "",
  clientName = "MCP Client",
  serverName = "LocalMCP",
  hostDisplay = "",
  deviceId = "",
  hiddenFields = {},
  formAction = "/oauth/authorize",
}) {
  const isUi = mode === "ui";
  const dict = isUi ? UI_I18N : OAUTH_I18N;
  const resolvedLang = dict[lang] ? lang : "zh";
  const t = dict[resolvedLang];
  const heading = t.headingTpl.replace("{client}", clientName);
  const desc = (usePin ? t.descPinTpl : t.descKeyTpl).replace("{server}", serverName);
  const fieldLabel = usePin ? t.fieldPinLabel : t.fieldKeyLabel;
  const placeholder = usePin ? t.placeholderPin : t.placeholderKey;
  const errText = errorMessage || (usePin ? t.errorPin : t.errorKey);
  const effectiveHostDisplay = hostDisplay || (isUi ? serverName || "LocalMCP" : "");

  const hiddenInputs = Object.entries(hiddenFields)
    .map(([k, v]) => `<input type="hidden" name="${htmlEscape(k)}" value="${htmlEscape(v)}" />`)
    .join("\n      ");

  const i18nPayload = JSON.stringify({
    zh: dict.zh,
    en: dict.en,
    ja: dict.ja,
  }).replaceAll("</", "<\\/");

  const normalizedPref = ["auto", "zh", "en", "ja"].includes(String(langPref || "").toLowerCase())
    ? String(langPref || "").toLowerCase()
    : "auto";

  const metaPayload = JSON.stringify({
    mode: isUi ? "ui" : "oauth",
    lang: resolvedLang,
    langPref: isUi ? normalizedPref : resolvedLang,
    hasExplicitLang: Boolean(hasExplicitLang),
    usePin: Boolean(usePin),
    hasError: Boolean(hasError),
    clientName: String(clientName || "MCP Client"),
    serverName: String(serverName || "LocalMCP"),
  }).replaceAll("</", "<\\/");

  const uiHeadThemeInit = isUi
    ? `<meta name="theme-color" content="#151412" />
  <script>
    (function () {
      try {
        var raw = localStorage.getItem("lmcp_ui_theme");
        var mode = raw === "auto" || raw === "light" || raw === "dark" ? raw : "auto";
        var mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
        var isDark = mode === "dark" || (mode === "auto" && Boolean(mq && mq.matches));
        var root = document.documentElement;
        root.classList.toggle("dark", isDark);
        root.dataset.themeMode = mode;
        root.style.colorScheme = isDark ? "dark" : "light";
        var meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute("content", isDark ? "#151412" : "#ffffff");
      } catch (e) {}
    })();
  </script>`
    : "";

  const topbarRightHtml = isUi
    ? `<button type="button" class="theme-btn" id="js-theme-btn" data-theme-mode="auto" title="${htmlEscape(t.themeAutoHint)}" aria-label="${htmlEscape(t.themeAutoHint)}">
            <span class="theme-icon" id="js-theme-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>
            </span>
            <span id="js-theme-label">${htmlEscape(t.themeAuto)}</span>
            <span class="theme-dots" id="js-theme-dots" aria-hidden="true">
              <span class="theme-dot is-active"></span><span class="theme-dot"></span><span class="theme-dot"></span>
            </span>
          </button>`
    : `<div class="lang-seg is-tri" role="radiogroup" aria-label="Language">
          <button type="button" class="lang-opt" role="radio" data-lang="zh" aria-checked="${resolvedLang === "zh" ? "true" : "false"}">中文</button>
          <button type="button" class="lang-opt" role="radio" data-lang="en" aria-checked="${resolvedLang === "en" ? "true" : "false"}">EN</button>
          <button type="button" class="lang-opt" role="radio" data-lang="ja" aria-checked="${resolvedLang === "ja" ? "true" : "false"}">日本語</button>
        </div>`;

  const subbarHtml = isUi
    ? `<div class="subbar">
        <span class="subbar-code" id="js-theme-code">// ${htmlEscape(t.themeLightCode)}</span>
        <div class="lang-seg" role="radiogroup" aria-label="Language">
          <button type="button" class="lang-opt" role="radio" data-lang="auto" aria-checked="${normalizedPref === "auto" ? "true" : "false"}"><span id="js-lang-auto">${htmlEscape(t.langAuto)}</span></button>
          <button type="button" class="lang-opt" role="radio" data-lang="zh" aria-checked="${normalizedPref === "zh" ? "true" : "false"}">中文</button>
          <button type="button" class="lang-opt" role="radio" data-lang="en" aria-checked="${normalizedPref === "en" ? "true" : "false"}">EN</button>
          <button type="button" class="lang-opt" role="radio" data-lang="ja" aria-checked="${normalizedPref === "ja" ? "true" : "false"}">日本語</button>
        </div>
      </div>`
    : "";

  const formAttrs = isUi
    ? `method="POST" action="/api/ui/login" id="js-auth-form"`
    : `method="POST" action="${htmlEscape(formAction)}" id="js-auth-form"`;

  return `<!doctype html>
<html lang="${htmlEscape(resolvedLang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="referrer" content="no-referrer" />
  <title>${htmlEscape(t.pageTitle)}</title>
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" href="/favicon.png" type="image/png" sizes="192x192" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  ${uiHeadThemeInit}
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f4f1;
      --surface: #ffffff;
      --fg: #161513;
      --muted-fg: #666159;
      --muted-bg: #eeece6;
      --border: rgba(22, 21, 19, 0.13);
      --input-border: rgba(22, 21, 19, 0.24);
      --accent: #e0ac42;
      --accent-ink: #16130d;
      --primary-bg: #161513;
      --primary-fg: #f8f7f4;
      --dot-inactive: rgba(22, 21, 19, 0.22);
      --err: #d13838;
      --err-bg: rgba(209, 56, 56, 0.07);
      --grid-line: rgba(22, 21, 19, 0.028);
      --hatch-line: rgba(22, 21, 19, 0.045);
      --shadow: 0 10px 28px -14px rgba(22, 21, 19, 0.12);
      --grid-unit: 64px;
      --grid-gap: 8px;
      --btn-h: 32px;
      --btn-mod-w: 128px;
      --font-sans: "Segoe UI Variable", "Segoe UI", "PingFang SC", "Hiragino Sans", "Microsoft YaHei UI", system-ui, sans-serif;
      --font-mono: "Cascadia Mono", "SFMono-Regular", "Consolas", monospace;
    }
    html.dark {
      color-scheme: dark;
      --bg: #111110;
      --surface: #191815;
      --fg: #f2efe9;
      --muted-fg: #9e988e;
      --muted-bg: #23211d;
      --border: rgba(242, 239, 233, 0.11);
      --input-border: rgba(242, 239, 233, 0.18);
      --accent: #dfb053;
      --accent-ink: #16130d;
      --primary-bg: #dfb053;
      --primary-fg: #16130d;
      --dot-inactive: rgba(242, 239, 233, 0.22);
      --err: #e55353;
      --err-bg: rgba(229, 83, 83, 0.12);
      --grid-line: rgba(242, 239, 233, 0.022);
      --hatch-line: rgba(242, 239, 233, 0.04);
      --shadow: 0 14px 34px -14px rgba(0, 0, 0, 0.72);
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme-mode="light"]) {
        color-scheme: dark;
        --bg: #111110;
        --surface: #191815;
        --fg: #f2efe9;
        --muted-fg: #9e988e;
        --muted-bg: #23211d;
        --border: rgba(242, 239, 233, 0.11);
        --input-border: rgba(242, 239, 233, 0.18);
        --accent: #dfb053;
        --accent-ink: #16130d;
        --primary-bg: #dfb053;
        --primary-fg: #16130d;
        --dot-inactive: rgba(242, 239, 233, 0.22);
        --err: #e55353;
        --err-bg: rgba(229, 83, 83, 0.12);
        --grid-line: rgba(242, 239, 233, 0.022);
        --hatch-line: rgba(242, 239, 233, 0.04);
        --shadow: 0 14px 34px -14px rgba(0, 0, 0, 0.72);
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      font-family: var(--font-sans);
      background-color: var(--bg);
      background-image:
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 24px 24px;
      color: var(--fg);
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: calc(24px + env(safe-area-inset-top, 0px)) 16px calc(24px + env(safe-area-inset-bottom, 0px));
    }
    .sheet {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-top: 2px solid var(--accent);
      border-radius: 3px;
      box-shadow: var(--shadow);
      overflow: hidden;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 20px;
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      font-size: 13.5px;
      font-weight: 600;
      color: var(--fg);
    }
    .brand span:last-child {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .brand-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 20px;
      height: 20px;
      border-radius: 2px;
      background: var(--accent);
      color: var(--accent-ink);
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 700;
      line-height: 1;
    }
    .subbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 20px;
      border-bottom: 1px solid var(--border);
      background-color: var(--muted-bg);
      background-image: repeating-linear-gradient(
        -45deg,
        transparent 0,
        transparent 6px,
        var(--hatch-line) 6px,
        var(--hatch-line) 7px
      );
    }
    .subbar-code {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.04em;
      color: var(--muted-fg);
      white-space: nowrap;
    }
    .theme-btn {
      appearance: none;
      width: var(--btn-mod-w);
      height: var(--btn-h);
      padding: 0 8px;
      border: 1px solid var(--border);
      border-radius: 2px;
      background: var(--muted-bg);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .theme-btn:hover {
      border-color: var(--accent);
    }
    .theme-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--muted-fg);
    }
    .theme-icon svg {
      width: 14px;
      height: 14px;
    }
    .theme-dots {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .theme-dot {
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--dot-inactive);
    }
    .theme-dot.is-active {
      background: var(--accent);
    }
    .lang-seg {
      display: inline-grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      width: calc(var(--grid-unit) * 4);
      height: var(--btn-h);
      border: 1px solid var(--border);
      border-radius: 2px;
      overflow: hidden;
      background: var(--muted-bg);
      flex-shrink: 0;
    }
    .lang-seg.is-tri {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      width: calc(var(--grid-unit) * 3);
    }
    .lang-opt {
      appearance: none;
      border: 0;
      height: 100%;
      background: transparent;
      color: var(--muted-fg);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1;
      padding: 0 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms cubic-bezier(0.22, 1, 0.36, 1), color 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .lang-opt + .lang-opt {
      border-left: 1px solid var(--border);
    }
    .lang-opt[aria-checked="true"] {
      background: var(--surface);
      color: var(--fg);
      font-weight: 600;
    }
    .body {
      padding: 22px 20px 20px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.3;
      color: var(--fg);
    }
    .desc {
      margin: 0 0 16px;
      font-size: 14px;
      line-height: 1.55;
      color: var(--muted-fg);
    }
    .host-meta {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 0 14px;
      margin-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .host-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
    }
    .host-label {
      color: var(--muted-fg);
      flex-shrink: 0;
    }
    .host-val {
      font-family: var(--font-mono);
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    label.field-label {
      display: block;
      margin-bottom: 7px;
      font-size: 14px;
      font-weight: 600;
      color: var(--fg);
    }
    .input-row {
      display: flex;
      align-items: stretch;
      gap: 8px;
    }
    .input-group {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
    }
    input.key-input {
      width: 100%;
      height: 38px;
      padding: 0 38px 0 11px;
      border: 1px solid var(--input-border);
      border-radius: 2px;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-mono);
      font-size: 14px;
      outline: none;
      transition: border-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    input.key-input::placeholder {
      font-family: var(--font-sans);
      color: var(--muted-fg);
      opacity: 0.78;
    }
    input.key-input:focus {
      border-color: var(--accent);
    }
    input.key-input[aria-invalid="true"] {
      border-color: var(--err);
    }
    .eye-btn {
      position: absolute;
      right: 4px;
      width: 30px;
      height: 30px;
      padding: 0;
      border: 0;
      border-radius: 2px;
      background: transparent;
      color: var(--muted-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: color 120ms ease, background-color 120ms ease;
    }
    .eye-btn:hover {
      color: var(--fg);
      background: var(--muted-bg);
    }
    .paste-btn {
      width: var(--btn-mod-w);
      height: 38px;
      padding: 0 12px;
      border: 1px solid var(--input-border);
      border-radius: 2px;
      background: var(--surface);
      color: var(--fg);
      font-family: var(--font-sans);
      font-size: 13.5px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      white-space: nowrap;
      flex-shrink: 0;
      cursor: pointer;
      transition: border-color 120ms ease, background-color 120ms ease, transform 80ms ease;
    }
    .paste-btn:hover {
      border-color: var(--accent);
      background: var(--muted-bg);
    }
    .paste-btn:active {
      transform: translateY(1px);
    }
    .paste-btn svg,
    .eye-btn svg {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }
    .err-box {
      margin-top: 10px;
      padding: 9px 11px;
      border-left: 2px solid var(--err);
      border-radius: 2px;
      background: var(--err-bg);
      color: var(--err);
      font-size: 13px;
      line-height: 1.45;
    }
    .err-box.is-info {
      border-left-color: var(--accent);
      background: rgba(224, 172, 66, 0.12);
      color: var(--fg);
    }
    .err-box[hidden] {
      display: none;
    }
    .submit-btn {
      margin-top: 18px;
      width: 100%;
      height: 38px;
      border: 1px solid rgba(22, 21, 19, 0.14);
      border-radius: 2px;
      background: var(--primary-bg);
      color: var(--primary-fg);
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 140ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .submit-btn:hover:not(:disabled) {
      opacity: 0.92;
    }
    .submit-btn:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
    .step-list {
      margin: 0 0 16px;
      padding: 10px 0 10px 12px;
      border-left: 2px solid var(--accent);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .step-item {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--muted-fg);
    }
    .step-num {
      font-family: var(--font-mono);
      font-size: 13px;
      font-weight: 700;
      color: var(--fg);
      opacity: 0.72;
    }
    .step-chip {
      display: inline-flex;
      align-items: center;
      padding: 1px 8px;
      border-radius: 2px;
      background: var(--accent);
      color: var(--accent-ink);
      font-size: 13px;
      font-weight: 700;
      line-height: 1.5;
      animation: step-chip-pulse 3.2s ease-in-out infinite;
    }
    @keyframes step-chip-pulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(224, 172, 66, 0); }
      50% { box-shadow: 0 0 0 3px rgba(224, 172, 66, 0.28); }
    }
    @media (prefers-reduced-motion: reduce) {
      .step-chip { animation: none; }
    }
    @media (max-width: 440px) {
      .wrap { padding: calc(14px + env(safe-area-inset-top, 0px)) 10px calc(14px + env(safe-area-inset-bottom, 0px)); }
      .topbar, .subbar { padding-left: 14px; padding-right: 14px; }
      .subbar { flex-wrap: wrap; row-gap: 8px; }
      .subbar .lang-seg { width: 100%; }
      .body { padding: 18px 14px 16px; }
      input.key-input { font-size: 16px; }
    }
  </style>
</head>
<body>
  <main class="wrap">
    <section class="sheet">
      <header class="topbar">
        <span class="brand">
          <span class="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" style="width:13px;height:13px;"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>
          </span>
          <span id="js-brand">${htmlEscape(t.brand)}</span>
        </span>
        ${topbarRightHtml}
      </header>
      ${subbarHtml}
      <div class="body">
        <h1 id="js-heading">${htmlEscape(heading)}</h1>
        <p class="desc" id="js-desc">${htmlEscape(desc)}</p>
        ${!usePin ? `<div class="step-list">
          <div class="step-item">
            <span class="step-num">01</span>
            <span id="js-step1-pre">${htmlEscape(t.step1Pre)}</span>
            <span class="step-chip" id="js-step1-chip">${htmlEscape(t.step1Chip)}</span>
          </div>
          <div class="step-item">
            <span class="step-num">02</span>
            <span id="js-step2-text">${htmlEscape(t.step2Text)}</span>
          </div>
        </div>` : ""}
        ${effectiveHostDisplay || deviceId ? `<div class="host-meta">${effectiveHostDisplay ? `<div class="host-row"><span class="host-label" id="js-host-label">${htmlEscape(t.targetLabel)}</span><span class="host-val">${htmlEscape(effectiveHostDisplay)}</span></div>` : ""}${deviceId ? `<div class="host-row"><span class="host-label" id="js-device-id-label">${htmlEscape(t.deviceIdLabel)}</span><span class="host-val" id="js-device-id-val">${htmlEscape(deviceId)}</span></div>` : ""}</div>` : ""}
        <form ${formAttrs}>
      ${hiddenInputs}
          <input type="hidden" name="lang" id="js-lang-input" value="${htmlEscape(resolvedLang)}" />
          <label class="field-label" for="js-pin-input" id="js-field-label">${htmlEscape(fieldLabel)}</label>
          <div class="input-row">
            <div class="input-group">
              <input
                id="js-pin-input"
                class="key-input"
                type="password"
                name="pin"
                required
                autofocus
                autocomplete="off"
                spellcheck="false"
                aria-invalid="${hasError ? "true" : "false"}"
                placeholder="${htmlEscape(placeholder)}"
              />
              <button
                type="button"
                class="eye-btn"
                id="js-reveal-btn"
                aria-label="${htmlEscape(t.showBtn)}"
                title="${htmlEscape(t.showBtn)}"
              >
                <svg id="js-eye-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/>
                  <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/>
                  <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/>
                  <line x1="2" x2="22" y1="2" y2="22"/>
                </svg>
              </button>
            </div>
            <button type="button" class="paste-btn" id="js-paste-btn">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect width="8" height="4" x="8" y="2" rx="1" ry="1"/>
                <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
              </svg>
              <span id="js-paste-text">${htmlEscape(t.pasteBtn)}</span>
            </button>
          </div>
          <div class="err-box" role="alert" id="js-err-box"${hasError ? "" : " hidden"}>${hasError ? htmlEscape(errText) : ""}</div>
          <button type="submit" class="submit-btn" id="js-submit-btn">${htmlEscape(t.submitBtn)}</button>
        </form>
      </div>
    </section>
  </main>
  <script>
    (function () {
      var I18N = ${i18nPayload};
      var META = ${metaPayload};
      var isUi = META.mode === "ui";
      var input = document.getElementById("js-pin-input");
      var revealBtn = document.getElementById("js-reveal-btn");
      var langInput = document.getElementById("js-lang-input");
      var errBox = document.getElementById("js-err-box");
      var submitBtn = document.getElementById("js-submit-btn");
      var revealed = false;
      var submitting = false;
      var customErrText = "";
      var noticeKind = META.hasError ? "error" : "";
      var REDIRECT_STORAGE_KEY = "lmcp_auth_next_path";
      var pendingRedirectTarget = "";

      function sanitizeRedirectPath(rawPath) {
        var s = String(rawPath || "").trim();
        if (!s || /[\\r\\n\\0\\\\]/.test(s) || s.indexOf("//") === 0) return "";
        try {
          var u = new URL(s, "https://local.invalid");
          if (u.origin !== "https://local.invalid") return "";
          if (!/^\\/remote\\/chat(?:\\/|$)/i.test(u.pathname) || u.pathname.indexOf("//") === 0) return "";
          u.searchParams.delete("secret-key");
          u.searchParams.delete("secret_key");
          u.searchParams.delete("key");
          return u.pathname + u.search;
        } catch (_) {
          return "";
        }
      }

      function savePendingRedirect(path) {
        var safe = sanitizeRedirectPath(path);
        if (!safe) return "";
        pendingRedirectTarget = safe;
        try { sessionStorage.setItem(REDIRECT_STORAGE_KEY, safe); } catch (_) {}
        return safe;
      }

      function readPendingRedirect() {
        if (pendingRedirectTarget) return sanitizeRedirectPath(pendingRedirectTarget);
        try {
          return sanitizeRedirectPath(sessionStorage.getItem(REDIRECT_STORAGE_KEY) || "");
        } catch (_) {
          return "";
        }
      }

      function clearPendingRedirect() {
        pendingRedirectTarget = "";
        try { sessionStorage.removeItem(REDIRECT_STORAGE_KEY); } catch (_) {}
      }

      function extractSessionLinkPath(val) {
        var s = String(val || "").trim();
        if (!s) return "";
        var candidate = "";
        if (/^https?:\\/\\//i.test(s)) {
          candidate = s.split(/\\s+/)[0];
        } else if (/^\\/remote\\/chat(?:\\/|[?#]|$)/i.test(s)) {
          candidate = s.split(/\\s+/)[0];
        } else {
          var m = s.match(/https?:\\/\\/[^\\s"'<>]+\\/remote\\/chat(?:\\/[^\\s"'<>]*)?/i);
          if (m && m[0]) candidate = m[0].replace(/[),.;!?]+$/, "");
        }
        if (!candidate) return "";
        try {
          var u = /^https?:\\/\\//i.test(candidate) ? new URL(candidate) : new URL(candidate, "https://local.invalid");
          return sanitizeRedirectPath(u.pathname + u.search);
        } catch (_) {
          return "";
        }
      }

      function extractEmbeddedKey(val) {
        var s = String(val || "").trim();
        if (!s) return "";
        if (/^https?:\\/\\//i.test(s) || /(?:^|[?&#])(?:secret-key|secret_key|key|k)=/i.test(s) || s.indexOf("secret-key=") !== -1) {
          try {
            var u = new URL(/^https?:\\/\\//i.test(s) ? s : "https://local.invalid/" + s.replace(/^\\/+/, ""));
            var qk = u.searchParams.get("secret-key") || u.searchParams.get("secret_key") || u.searchParams.get("key");
            if (qk && qk.trim()) return qk.trim();
            if (u.hash && u.hash.charAt(0) === "#") {
              var hp = new URLSearchParams(u.hash.slice(1));
              var hk = hp.get("k") || hp.get("secret-key") || hp.get("key");
              if (hk && hk.trim()) return hk.trim();
            }
          } catch (_) {
            var m = s.match(/(?:^|[?&#])(?:secret-key|secret_key|key|k)=([^&#\\s]+)/i);
            if (m && m[1]) {
              try { return decodeURIComponent(m[1]).trim(); } catch (__) { return m[1].trim(); }
            }
          }
        }
        return "";
      }

      function extractKey(val) {
        var s = String(val || "").trim();
        if (!s) return s;
        return extractEmbeddedKey(s) || s;
      }

      function detectNavigatorLang() {
        if (typeof navigator !== "undefined" && navigator.language) {
          var nav = String(navigator.language).toLowerCase();
          if (nav.indexOf("zh") === 0) return "zh";
          if (nav.indexOf("ja") === 0) return "ja";
          if (nav.indexOf("en") === 0) return "en";
        }
        return "";
      }

      var THEME_ORDER = ["auto", "light", "dark"];
      var THEME_ICONS = {
        auto: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
        light: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
        dark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'
      };

      function readThemeMode() {
        try {
          var v = localStorage.getItem("lmcp_ui_theme");
          if (v === "auto" || v === "light" || v === "dark") return v;
        } catch (_) {}
        return "auto";
      }

      var mqDark = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
      var currentThemeMode = isUi ? readThemeMode() : "auto";

      function syncThemeUi() {
        if (!isUi) return;
        var mode = currentThemeMode;
        var isDark = mode === "dark" || (mode === "auto" && Boolean(mqDark && mqDark.matches));
        var root = document.documentElement;
        root.classList.toggle("dark", isDark);
        root.dataset.themeMode = mode;
        root.style.colorScheme = isDark ? "dark" : "light";
        var metaTheme = document.querySelector('meta[name="theme-color"]');
        if (metaTheme) metaTheme.setAttribute("content", isDark ? "#151412" : "#ffffff");

        var d = I18N[META.lang] || I18N.zh;
        var code = isDark ? (d.themeDarkCode || "ECLIPSE") : (d.themeLightCode || "ZENITH");
        var codeEl = document.getElementById("js-theme-code");
        if (codeEl) codeEl.textContent = "// " + code;

        var themeBtn = document.getElementById("js-theme-btn");
        if (themeBtn) {
          themeBtn.setAttribute("data-theme-mode", mode);
          var labels = { auto: d.themeAuto || "Auto", light: d.themeLight || "Zenith", dark: d.themeDark || "Eclipse" };
          var hints = { auto: d.themeAutoHint || labels.auto, light: d.themeLightHint || labels.light, dark: d.themeDarkHint || labels.dark };
          var next = THEME_ORDER[(THEME_ORDER.indexOf(mode) + 1) % THEME_ORDER.length];
          var tip = (d.themeSwitchTip || "{current} -> {next}").replace("{current}", hints[mode]).replace("{next}", hints[next]);
          themeBtn.setAttribute("title", tip);
          themeBtn.setAttribute("aria-label", tip);
          var lblEl = document.getElementById("js-theme-label");
          if (lblEl) lblEl.textContent = labels[mode];
          var iconEl = document.getElementById("js-theme-icon");
          if (iconEl) iconEl.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
          var dotsWrap = document.getElementById("js-theme-dots");
          if (dotsWrap) {
            var dots = dotsWrap.querySelectorAll(".theme-dot");
            for (var i = 0; i < dots.length; i++) {
              dots[i].classList.toggle("is-active", THEME_ORDER[i] === mode);
            }
          }
        }
      }

      function applyLang(nextPref) {
        var pref = String(nextPref || "").toLowerCase();
        if (isUi && pref === "auto") {
          META.langPref = "auto";
          var detected = detectNavigatorLang();
          META.lang = I18N[detected] ? detected : (I18N[META.lang] ? META.lang : "zh");
        } else {
          if (!I18N[pref]) return;
          META.lang = pref;
          META.langPref = isUi ? pref : pref;
        }
        var d = I18N[META.lang] || I18N.zh;
        document.documentElement.lang = META.lang === "zh" ? "zh-CN" : META.lang;
        document.title = d.pageTitle;
        if (langInput) langInput.value = META.lang;
        var brandEl = document.getElementById("js-brand");
        if (brandEl) brandEl.textContent = d.brand;
        var hEl = document.getElementById("js-heading");
        if (hEl) hEl.textContent = d.headingTpl.replace("{client}", META.clientName);
        var descEl = document.getElementById("js-desc");
        if (descEl) descEl.textContent = (META.usePin ? d.descPinTpl : d.descKeyTpl).replace("{server}", META.serverName);
        var hostLbl = document.getElementById("js-host-label");
        if (hostLbl) hostLbl.textContent = d.targetLabel;
        var devLbl = document.getElementById("js-device-id-label");
        if (devLbl) devLbl.textContent = d.deviceIdLabel;
        var fLbl = document.getElementById("js-field-label");
        if (fLbl) fLbl.textContent = META.usePin ? d.fieldPinLabel : d.fieldKeyLabel;
        if (input) input.placeholder = META.usePin ? d.placeholderPin : d.placeholderKey;
        var pasteTxt = document.getElementById("js-paste-text");
        if (pasteTxt) pasteTxt.textContent = d.pasteBtn;
        if (revealBtn) {
          var eyeLbl = revealed ? d.hideBtn : d.showBtn;
          revealBtn.setAttribute("aria-label", eyeLbl);
          revealBtn.setAttribute("title", eyeLbl);
        }
        if (errBox && !errBox.hidden) {
          if (noticeKind === "session_link") {
            errBox.textContent = d.sessionLinkHint || customErrText || "";
          } else {
            errBox.textContent = customErrText || (META.usePin ? d.errorPin : d.errorKey);
          }
        }
        if (submitBtn) {
          submitBtn.textContent = submitting ? (d.submittingBtn || d.submitBtn) : d.submitBtn;
        }
        var s1Pre = document.getElementById("js-step1-pre");
        if (s1Pre) s1Pre.textContent = d.step1Pre;
        var s1Chip = document.getElementById("js-step1-chip");
        if (s1Chip) s1Chip.textContent = d.step1Chip;
        var s2Txt = document.getElementById("js-step2-text");
        if (s2Txt) s2Txt.textContent = d.step2Text;
        var langAutoEl = document.getElementById("js-lang-auto");
        if (langAutoEl && d.langAuto) langAutoEl.textContent = d.langAuto;
        var activeBtnVal = isUi ? META.langPref : META.lang;
        var btns = document.querySelectorAll(".lang-opt");
        for (var i = 0; i < btns.length; i++) {
          btns[i].setAttribute("aria-checked", btns[i].getAttribute("data-lang") === activeBtnVal ? "true" : "false");
        }
        syncThemeUi();
      }

      var btns = document.querySelectorAll(".lang-opt");
      for (var i = 0; i < btns.length; i++) {
        btns[i].addEventListener("click", function () {
          var val = this.getAttribute("data-lang");
          if (isUi) {
            try { localStorage.setItem("lmcp_ui_lang", val); } catch (_) {}
          }
          applyLang(val);
        });
      }

      if (isUi) {
        var storedLang = "";
        try { storedLang = localStorage.getItem("lmcp_ui_lang") || ""; } catch (_) {}
        if (!META.hasExplicitLang && storedLang && (storedLang === "auto" || I18N[storedLang])) {
          applyLang(storedLang);
        } else if (!META.hasExplicitLang && META.langPref === "auto") {
          applyLang("auto");
        } else {
          syncThemeUi();
        }
        var themeBtn = document.getElementById("js-theme-btn");
        if (themeBtn) {
          themeBtn.addEventListener("click", function () {
            currentThemeMode = THEME_ORDER[(THEME_ORDER.indexOf(currentThemeMode) + 1) % THEME_ORDER.length];
            try { localStorage.setItem("lmcp_ui_theme", currentThemeMode); } catch (_) {}
            syncThemeUi();
          });
        }
        if (mqDark && mqDark.addEventListener) {
          mqDark.addEventListener("change", function () {
            if (currentThemeMode === "auto") syncThemeUi();
          });
        }
        window.addEventListener("storage", function (ev) {
          if (ev.key === "lmcp_ui_theme") {
            currentThemeMode = readThemeMode();
            syncThemeUi();
          } else if (ev.key === "lmcp_ui_lang") {
            applyLang(ev.newValue || META.langPref || "auto");
          }
        });
      } else if (!META.hasExplicitLang) {
        var detected = detectNavigatorLang();
        if (detected && detected !== META.lang) applyLang(detected);
      }

      var EYE_ON_SVG = '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>';
      var EYE_OFF_SVG = '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>';
      if (revealBtn && input) {
        revealBtn.addEventListener("click", function () {
          revealed = !revealed;
          input.type = revealed ? "text" : "password";
          var d = I18N[META.lang] || I18N.zh;
          var eyeLbl = revealed ? d.hideBtn : d.showBtn;
          revealBtn.setAttribute("aria-label", eyeLbl);
          revealBtn.setAttribute("title", eyeLbl);
          var eyeIcon = document.getElementById("js-eye-icon");
          if (eyeIcon) eyeIcon.innerHTML = revealed ? EYE_ON_SVG : EYE_OFF_SVG;
          input.focus();
        });
      }

      var pasteBtn = document.getElementById("js-paste-btn");
      function looksLikeSecret(raw) {
        var s = String(raw || "").trim();
        if (!s) return false;
        if (s.indexOf("secret-key=") !== -1 || /(?:^|[?&#])(?:secret_key|key|k)=/i.test(s)) return true;
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
      }
      function showUiInfo(msg, kind) {
        var d = I18N[META.lang] || I18N.zh;
        noticeKind = kind || "info";
        customErrText = msg || (kind === "session_link" ? d.sessionLinkHint || "" : "");
        if (errBox) {
          errBox.classList.add("is-info");
          errBox.setAttribute("role", "status");
          errBox.textContent = customErrText;
          errBox.hidden = !customErrText;
        }
        if (input) input.setAttribute("aria-invalid", "false");
      }

      function handleKeylessSessionLink(targetPath) {
        savePendingRedirect(targetPath);
        if (input) {
          input.value = "";
          input.focus();
        }
        var d = I18N[META.lang] || I18N.zh;
        showUiInfo(d.sessionLinkHint || "", "session_link");
      }

      function readFromClipboard(autoMode) {
        if (!input || !navigator.clipboard || !navigator.clipboard.readText) {
          if (!autoMode && input) input.focus();
          return;
        }
        navigator.clipboard.readText().then(function (txt) {
          var raw = String(txt || "").trim();
          if (!raw) return;
          if (autoMode && !looksLikeSecret(raw)) return;
          if (isUi && !autoMode) {
            var embeddedKey = extractEmbeddedKey(raw);
            var linkPath = extractSessionLinkPath(raw);
            if (!embeddedKey && linkPath) {
              handleKeylessSessionLink(linkPath);
              return;
            }
            if (embeddedKey && linkPath) {
              savePendingRedirect(linkPath);
            }
          }
          var clean = extractKey(raw);
          if (clean) {
            input.value = clean;
            input.focus();
          }
        }).catch(function () {
          if (!autoMode && input) input.focus();
        });
      }
      if (pasteBtn) {
        pasteBtn.addEventListener("click", function () {
          readFromClipboard(false);
        });
      }
      if (input && !input.value && navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: "clipboard-read" }).then(function (st) {
          if (st && st.state === "granted" && !input.value) {
            readFromClipboard(true);
          }
        }).catch(function () {});
      }

      if (input) {
        input.addEventListener("paste", function () {
          setTimeout(function () {
            var rawVal = String(input.value || "").trim();
            if (isUi) {
              var embeddedKey = extractEmbeddedKey(rawVal);
              var linkPath = extractSessionLinkPath(rawVal);
              if (!embeddedKey && linkPath) {
                handleKeylessSessionLink(linkPath);
                return;
              }
              if (embeddedKey && linkPath) {
                savePendingRedirect(linkPath);
              }
            }
            var clean = extractKey(rawVal);
            if (clean && clean !== input.value) input.value = clean;
          }, 0);
        });
      }

      function showUiError(msg) {
        var d = I18N[META.lang] || I18N.zh;
        noticeKind = "error";
        customErrText = msg || "";
        if (errBox) {
          errBox.classList.remove("is-info");
          errBox.setAttribute("role", "alert");
          errBox.textContent = customErrText || d.errorKey;
          errBox.hidden = false;
        }
        if (input) input.setAttribute("aria-invalid", "true");
      }

      function clearUiError() {
        noticeKind = "";
        customErrText = "";
        if (errBox) {
          errBox.classList.remove("is-info");
          errBox.setAttribute("role", "alert");
          errBox.textContent = "";
          errBox.hidden = true;
        }
        if (input) input.setAttribute("aria-invalid", "false");
      }

      function completeUiLoginRedirect() {
        var target = sanitizeRedirectPath(pendingRedirectTarget || readPendingRedirect());
        clearPendingRedirect();
        var currentRel = window.location.pathname + window.location.search;
        if (target && target !== currentRel) {
          window.location.replace(target);
          return;
        }
        window.location.reload();
      }

      function submitUiLogin(cleanKey) {
        if (submitting || !cleanKey) return;
        submitting = true;
        clearUiError();
        var d = I18N[META.lang] || I18N.zh;
        if (submitBtn) {
          submitBtn.disabled = true;
          submitBtn.textContent = d.submittingBtn || d.submitBtn;
        }
        fetch("/api/ui/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: cleanKey }),
        }).then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            return { ok: res.ok, data: data };
          });
        }).then(function (result) {
          if (result.ok) {
            completeUiLoginRedirect();
            return;
          }
          submitting = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = (I18N[META.lang] || I18N.zh).submitBtn;
          }
          if (result.data && result.data.code === "SESSION_LINK_WITHOUT_KEY") {
            if (result.data.redirectPath) savePendingRedirect(result.data.redirectPath);
            if (input) {
              input.value = "";
              input.focus();
            }
            showUiInfo(result.data.error || ((I18N[META.lang] || I18N.zh).sessionLinkHint || ""), "session_link");
            return;
          }
          showUiError(result.data && result.data.error ? result.data.error : "");
          if (input) input.focus();
        }).catch(function () {
          submitting = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = (I18N[META.lang] || I18N.zh).submitBtn;
          }
          showUiError("");
        });
      }

      function extractAndCleanUrlSecret() {
        try {
          var url = new URL(window.location.href);
          var key = (
            url.searchParams.get("secret-key") ||
            url.searchParams.get("secret_key") ||
            url.searchParams.get("key") ||
            ""
          ).trim();
          var changed = false;
          if (key) {
            url.searchParams.delete("secret-key");
            url.searchParams.delete("secret_key");
            url.searchParams.delete("key");
            changed = true;
          }
          if (!key && url.hash && url.hash.charAt(0) === "#") {
            var hashParams = new URLSearchParams(url.hash.slice(1));
            key = (hashParams.get("k") || hashParams.get("secret-key") || hashParams.get("key") || "").trim();
            if (key) {
              url.hash = "";
              changed = true;
            }
          }
          if (changed && window.history && window.history.replaceState) {
            window.history.replaceState(null, "", url.pathname + url.search);
          }
          return key;
        } catch (_) {
          return "";
        }
      }

      var form = document.getElementById("js-auth-form");
      if (form && input) {
        form.addEventListener("submit", function (e) {
          var rawVal = String(input.value || "").trim();
          if (isUi) {
            e.preventDefault();
            var embeddedKey = extractEmbeddedKey(rawVal);
            var linkPath = extractSessionLinkPath(rawVal);
            if (!embeddedKey && linkPath) {
              handleKeylessSessionLink(linkPath);
              return;
            }
            if (embeddedKey && linkPath) {
              savePendingRedirect(linkPath);
            }
            var cleanUi = embeddedKey || extractKey(rawVal);
            if (cleanUi) input.value = cleanUi;
            if (!cleanUi) {
              input.focus();
              return;
            }
            submitUiLogin(cleanUi);
            return;
          }
          var clean = extractKey(rawVal);
          if (clean) input.value = clean;
        });
      }

      if (isUi) {
        if (/^\\/remote\\/chat\\/.+/i.test(window.location.pathname)) {
          clearPendingRedirect();
        }
        var urlSecret = extractAndCleanUrlSecret();
        if (urlSecret && input) {
          input.value = urlSecret;
          submitUiLogin(urlSecret);
        }
      }
    })();
  </script>
</body>
</html>`;
}
