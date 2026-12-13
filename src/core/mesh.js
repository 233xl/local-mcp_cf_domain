import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRuntimeLocale } from "../ui/copy.js";
import { scanAgentEcosystem } from "../agents/ecosystem-discovery.js";
import { TOOL_CATALOG, getMeshTargetMap, resolveCatalogParentDir, resolveCatalogSkillDir } from "./tool-catalog.js";

export const MESH_SKILL_NAME = "localmcp-mesh";
export const MESH_MANAGED_MARKER = "<!-- localmcp-managed: localmcp-mesh -->";

const name = MESH_SKILL_NAME;

function readMeshPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    return String(pkg?.version || "0.2.4").trim() || "0.2.4";
  } catch {
    return "0.2.4";
  }
}

function normalizeLf(text) {
  return String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function sanitizeSkillDescription(raw) {
  const cleaned = String(raw || "")
    .replace(/[<>]/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 1024) return cleaned;
  return cleaned.slice(0, 1021).trimEnd() + "...";
}

function resolveMeshLocalPort(runtimeSummary = null) {
  const raw = Number(runtimeSummary?.localPort || runtimeSummary?.port || 0);
  return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : 20549;
}

function renderOpenAiYaml(runtimeSummary = null) {
  const localPort = resolveMeshLocalPort(runtimeSummary);
  const mcpUrl = `http://127.0.0.1:${localPort}/mcp`;
  return normalizeLf(`interface:
  display_name: "LocalMCP Mesh"
  short_description: "Universal dynamic local MCP connector & multi-agent mesh"
  default_prompt: "Use $localmcp-mesh to list live local MCP tools and execute authorized tasks."

dependencies:
  tools:
    - type: "mcp"
      value: "localmcp"
      description: "LocalMCP streamable HTTP MCP server"
      transport: "streamable_http"
      url: ${JSON.stringify(mcpUrl)}

policy:
  allow_implicit_invocation: true
`);
}

function summarizeRuntimeCapabilities(runtimeSummary = null) {
  const version = String(runtimeSummary?.version || readMeshPackageVersion()).trim() || "0.2.4";
  const localPort = resolveMeshLocalPort(runtimeSummary);
  const platform = String(runtimeSummary?.platform || process.platform).trim().toLowerCase() || process.platform;
  const perms = runtimeSummary?.permissions && typeof runtimeSummary.permissions === "object"
    ? runtimeSummary.permissions
    : {};
  const enabled = {
    writes: perms.ALLOW_WRITES !== false,
    shell: perms.ALLOW_SHELL !== false,
    screenshot: perms.ALLOW_SCREENSHOT !== false,
    open: perms.ALLOW_OPEN !== false,
    gui: perms.ALLOW_GUI !== false,
    applescript: platform === "darwin" && perms.ALLOW_APPLESCRIPT !== false,
    powershell: platform === "win32" && perms.ALLOW_SHELL !== false,
    agents: perms.ALLOW_AGENTS !== false,
  };
  const groups = ["fs", "search"];
  if (enabled.writes) groups.push("write");
  if (enabled.shell) groups.push("shell");
  if (enabled.gui || enabled.screenshot) groups.push("cua");
  if (enabled.open) groups.push("open/proxy");
  if (enabled.agents) groups.push("agents");
  const capTag = runtimeSummary?.permissions ? ` | capabilities: ${groups.join(",")}` : "";

  const searchHint =
    platform === "win32"
      ? { zh: "Everything 毫秒检索", en: "Everything instant search", ja: "Everything 高速検索" }
      : platform === "darwin"
      ? { zh: "Spotlight 毫秒检索", en: "Spotlight instant search", ja: "Spotlight 高速検索" }
      : { zh: "本地文件快速检索", en: "fast file search", ja: "高速ファイル検索" };

  const zhParts = [
    "computer_status",
    `search_files（${searchHint.zh}）`,
    enabled.writes ? "read_file/write_file/edit_file/apply_patch/transfer_file" : "list_directory/read_file",
    "code_diagnostics",
  ];
  if (enabled.shell) {
    const shellNames = ["run_shell", "run_command"];
    if (enabled.powershell) shellNames.push("run_powershell");
    if (enabled.applescript) shellNames.push("run_applescript");
    zhParts.push(shellNames.join("/"));
  }
  if (enabled.gui) zhParts.push("desktop_inspect/desktop_act（Cua 无焦点后台操控）");
  if (enabled.screenshot) zhParts.push("take_screenshot");
  if (enabled.open) zhParts.push("expose_port（端口预览与反向代理）/open_target");
  if (enabled.agents) zhParts.push("agent_project/agent_list/agent_dispatch/agent_notify/agent_result（跨智能体项目与会话协同）");

  const enParts = [
    "computer_status",
    `search_files (${searchHint.en})`,
    enabled.writes ? "read_file/write_file/edit_file/apply_patch/transfer_file" : "list_directory/read_file",
    "code_diagnostics",
  ];
  if (enabled.shell) {
    const shellNames = ["run_shell", "run_command"];
    if (enabled.powershell) shellNames.push("run_powershell");
    if (enabled.applescript) shellNames.push("run_applescript");
    enParts.push(shellNames.join("/"));
  }
  if (enabled.gui) enParts.push("desktop_inspect/desktop_act (background Cua)");
  if (enabled.screenshot) enParts.push("take_screenshot");
  if (enabled.open) enParts.push("expose_port (port preview & proxy)/open_target");
  if (enabled.agents) enParts.push("agent_project/agent_list/agent_dispatch/agent_notify/agent_result (project & session mesh)");

  const jaParts = [
    "computer_status",
    `search_files（${searchHint.ja}）`,
    enabled.writes ? "read_file/write_file/edit_file/apply_patch/transfer_file" : "list_directory/read_file",
    "code_diagnostics",
  ];
  if (enabled.shell) {
    const shellNames = ["run_shell", "run_command"];
    if (enabled.powershell) shellNames.push("run_powershell");
    if (enabled.applescript) shellNames.push("run_applescript");
    jaParts.push(shellNames.join("/"));
  }
  if (enabled.gui) jaParts.push("desktop_inspect/desktop_act（Cua 背景操作）");
  if (enabled.screenshot) jaParts.push("take_screenshot");
  if (enabled.open) jaParts.push("expose_port（ポート公開・プロキシ）/open_target");
  if (enabled.agents) jaParts.push("agent_project/agent_list/agent_dispatch/agent_notify/agent_result（プロジェクト・セッション連携）");

  return {
    version,
    localPort,
    capTag,
    enabled,
    descriptions: {
      zh: sanitizeSkillDescription(
        `内置通用动态本地 MCP 连接器，直连本机 LocalMCP /mcp 端点实时拉取工具列表并调用已授权能力（含 ${zhParts.join("、")}）。当用户需要查看或调用 LocalMCP 工具、毫秒搜文件、读写代码、后台桌面操控、端口透出或跨会话协同发消息/派发任务时触发。`
      ),
      en: sanitizeSkillDescription(
        `Universal dynamic local MCP connector via LocalMCP. Directly connects to the local /mcp endpoint to list live tools and invoke authorized capabilities (${enParts.join(", ")}). Trigger when asked to list/call LocalMCP tools, search files, edit code, control desktop UI, expose local ports, message another session, or delegate subtasks.`
      ),
      ja: sanitizeSkillDescription(
        `汎用ローカル MCP コネクタ内蔵スキル。ローカル LocalMCP /mcp エンドポイントへ直結し、リアルタイムのツール一覧取得と認可済み機能の実行（${jaParts.join("、")}）を行います。ローカルツール実行、高速検索、コード編集、画面操作、ポート公開、別セッション連携時に使用します。`
      ),
    },
  };
}

function renderMeshCommandPrefix(skillDir = "") {
  if (!skillDir) return "node mesh.mjs";
  const scriptPath = path.join(path.resolve(skillDir), "mesh.mjs");
  return `node "${scriptPath}"`;
}

function renderZCodeWatchCommandPrefix(skillDir = "") {
  if (!skillDir) return "node zcode-inbox-watch.mjs";
  const scriptPath = path.join(path.resolve(skillDir), "zcode-inbox-watch.mjs");
  return `node "${scriptPath}"`;
}

function renderMeshWatchCommandPrefix(skillDir = "") {
  if (!skillDir) return "node mesh-inbox-watch.mjs";
  const scriptPath = path.join(path.resolve(skillDir), "mesh-inbox-watch.mjs");
  return `node "${scriptPath}"`;
}

function renderMeshSkillDocs(
  cmd,
  watchCmd = "node zcode-inbox-watch.mjs",
  meshWatchCmd = "node mesh-inbox-watch.mjs",
  runtimeSummary = null
) {
  const { version, capTag, descriptions, enabled } = summarizeRuntimeCapabilities(runtimeSummary);
  return {
    zh: normalizeLf(`---
name: localmcp-mesh
description: ${JSON.stringify(descriptions.zh)}
---
${MESH_MANAGED_MARKER}

# LocalMCP 通用本地 MCP 连接器与本地多智能体协作（localmcp-mesh）

## 核心工作流：先动态拉取实时工具与能力，再精确调用
1. **不要预设固定工具列表**；接入或需要本机能力时，**先通过内置 MCP 连接器执行 \`tools\`** 连接本地 \`/mcp\` 端点获取当前实例实时暴露的全部已授权工具。
2. 不确定陌生或新增工具的精确入参时，先执行 \`${cmd} schema <tool_name>\` 查看完整 \`description\` 与 \`inputSchema\`，再使用 \`${cmd} call <tool_name> '<json_args>'\`（或 \`--arg key=value\`）通用调用。
3. **多智能体协同快捷路由**：每次跨会话协同前**先运行 \`list\` 动态探测**，从 \`engines\` 与 \`discoveredSessions\` 读取实时通道与能力字段（按「原生实时 > 就绪 CLI > 桌面 CUA」优先路由）：
   - \`activationMode\`（细粒度状态枚举）：
     - \`native_live\`：原生实时服务或活会话 \`*_inbox\` 已在线（如 \`agentapi\`、\`dsh_http\`、\`opencode_http\`、\`zcode_inbox\`、\`claude_inbox\`），优先无焦点直发。
     - \`cli_ready\`：CLI 已安装且凭据/模型就绪（\`cliReady: true\`），默认优先调用 CLI 后台执行/续跑，不因桌面窗口开启而抢焦点。
     - \`desktop_ui_ready\`：无可用 CLI 但桌面/目标窗口已打开（\`windowDetected: true\`），走 CUA 前台注入。
     - \`needs_desktop_open\`：仅桌面版已安装（\`desktopInstalled: true\`）且窗口未打开，必须提示用户手动打开对应桌面版。
     - \`needs_cli_login\`：CLI 已安装但尚未登录/配置（\`available: false\`），按 \`nextStep\` 完成登录后调用。
     - \`not_installed\`：CLI 与桌面版均未安装。
   - \`cliInstalled\` / \`cliReady\` / \`desktopInstalled\` / \`desktopRunning\`：区分 CLI 与桌面程序安装/运行事实。
   - \`foregroundPush: true\` / \`queueSupported: true\`：支持前台直推或原生连续排队（\`send\`）。
   - \`supportsPush: false\` 且 \`available: false\`：不要盲目派发；按 \`issue\` / \`nextStep\` 引导前置操作或改走已注册 \`inbox\` / LocalMCP \`/remote/chat\`。

## 连接、身份识别与安全
- 无需 \`cd\`，直接用下方绝对路径命令运行；\`mesh.mjs\` 会自动发现本机 LocalMCP 回环端点（也可通过 \`LOCALMCP_URL\` 显式覆盖），并自动通过 \`X-LocalMCP-Caller\` 与 \`initialize.clientInfo\` 上报当前宿主会话身份。
- 严禁在日志、终端或回复中打印任何 \`secret-key\`。

## 通用 MCP 连接器命令（无需 cd）
1. **探活本机端点与当前调用方身份**：
   \`${cmd} status\`
2. **动态获取实时工具列表**（默认精简输出省上下文，加 \`--full\` 含完整 Schema）：
   \`${cmd} tools [--filter <keyword>] [--full]\`
3. **查看单个工具完整 Schema 与参数要求**：
   \`${cmd} schema <tool_name>\`
4. **通用调用任意已授权 LocalMCP 工具**（支持 JSON 参数串或 \`--arg key=value\` 智能转型）：
   \`${cmd} call <tool_name> ['<json_args>'] [--arg key=value ...]\`

## 多智能体协同快捷命令（无需 cd，完整兼容）
1. **动态探测引擎、项目、会话与实时能力**：
   \`${cmd} list [--engine <name>] [--project <name|path>] [--limit <n>]\` 或 \`${cmd} projects\`
2. **新建/纳管项目并写入各智能体侧边栏**：
   - 新建项目（自动 \`git init\` 并跨引擎注册）：\`${cmd} projects create <name-or-path> [--parent <dir>] [--engines all|a,b] [--no-git]\`
   - 纳管已有项目：\`${cmd} projects register <path> [--engines all|a,b]\`
3. **向已有会话直接连发/追问消息**（支持 \`<engine>:<sessionId>\`、UUID 或已注册 agent）：
   \`${cmd} send <SESSION_OR_TARGET> "<消息>" [--title "<标题>"] [--cwd "<目录>"] [--from <agent>] [--session <sid>] [--reply-to <target>] [--no-as-user]\`
4. **派发新任务或绑定项目创建新会话**（支持不存在目录时 \`--create-project\` 自动建项）：
   \`${cmd} dispatch <TARGET> "<任务指令>" [--project <name|path>] [--create-project] [--no-git] [--new-session] [--engine <e>] [--cwd "<目录>"] [--title "<标题>"] [--wait <sec>] [--from <agent>] [--session <sid>] [--reply-to <target>]\`
5. **查询 / 取消异步任务**：
   - 查状态与输出：\`${cmd} result <TASK_ID> [--cursor <n>]\`
   - 取消执行：\`${cmd} cancel <TASK_ID> ["<原因>"]\`
6. **注册身份与收件箱兜底**：
   - 注册：\`${cmd} register <AGENT_ID> [--engine <e>] [--target-id <id>] [--mode push|inbox] [--workspace "<目录>"] [--role <r>]\`
   - 发送通知：\`${cmd} notify <TO_AGENT> "<消息>" [--from <agent>] [--session <sid>] [--reply-to <target>] [--title "<标题>"] [--task-id <id>]\`
   - 查看收件箱：\`${cmd} inbox <AGENT_ID> [--all]\`${enabled.agents ? `\n\n- 在线工作台深链：\`agent_dispatch\` / \`agent_result\` 会返回无密钥 \`sessionUrl\`，也可以用 \`localmcp_info\` 或 \`list\` 顶层 \`sessionUrlTemplate\` 结合任意会话 \`{ engine, sessionId }\` 拼出预览链接发给用户点击查看。` : ""}

## ZCode / Claude Code 活会话前台唤醒（\`zcode_inbox\` / \`claude_inbox\`）
- ZCode 桌面端与 Claude Code CLI 均不暴露外部控制端口；如需让外部智能体实时唤醒并连续排队到某条运行中的会话，**目标会话需先用后台 Shell（\`run_in_background\`）挂起监听**：
  - ZCode：\`${watchCmd} --session <ZCODE_SESSION_ID>\`
  - Claude Code：\`${meshWatchCmd} --engine claude --session <CLAUDE_SESSION_ID>\`
- 收到一批消息后监听进程会打印 JSON 并退出，触发宿主后台任务完成通知自动开启新一轮；处理完后请重新挂起监听。未挂监听时将自动回退到 CUA / CLI 续跑。
- 注意：通过独立 \`zcode_cli\` 新建的会话**不会实时出现在已打开的 ZCode 桌面端侧边栏**，且独立命令行需先完成 \`zcode login bigmodel\` 登录。

> 同步快照：LocalMCP v${version}${capTag}（权限、语言或版本更新时自动刷新）
`),
    en: normalizeLf(`---
name: localmcp-mesh
description: ${JSON.stringify(descriptions.en)}
---
${MESH_MANAGED_MARKER}

# LocalMCP Universal Local MCP Connector & Multi-Agent Collaboration (localmcp-mesh)

## Core Rule: Introspect First, Route by Live Capability
1. Never assume a fixed list of local tools or coding agents; **always run \`tools\` first** (or \`list\` for multi-agent sessions) to connect to the live local \`/mcp\` endpoint and inspect currently authorized capabilities.
2. Before invoking an unfamiliar or newly added tool, run \`${cmd} schema <tool_name>\` to check its exact \`description\` and \`inputSchema\`, then run \`${cmd} call <tool_name> '<json_args>'\` (or \`--arg key=value\`).
3. Inspect \`engines\` and \`discoveredSessions\` capability fields before choosing a multi-agent route (routing order: \`native_live\` > \`cli_ready\` > \`desktop_ui_ready\`):
   - \`activationMode\`:
     - \`native_live\`: native live RPC or armed \`*_inbox\` online (\`agentapi\`, \`dsh_http\`, \`opencode_http\`, \`zcode_inbox\`, \`claude_inbox\`).
     - \`cli_ready\`: CLI installed with valid credentials/config (\`cliReady: true\`); preferred over CUA so background CLI calls do not steal focus even when a desktop window is open.
     - \`desktop_ui_ready\`: no ready CLI, but desktop/target window is open (\`windowDetected: true\`) for CUA foreground delivery.
     - \`needs_desktop_open\`: desktop app installed (\`desktopInstalled: true\`) with no CLI; user must manually open the desktop app first.
     - \`needs_cli_login\`: CLI installed without login/model config (\`available: false\`); follow \`nextStep\` to sign in.
     - \`not_installed\`: neither CLI nor desktop app is installed.
   - \`cliInstalled\` / \`cliReady\` / \`desktopInstalled\` / \`desktopRunning\`: exact installation and runtime facts per channel.
   - \`foregroundPush: true\` / \`queueSupported: true\`: live foreground delivery or native thread queueing supported via \`send\`.
   - \`supportsPush: false\` and \`available: false\`: follow \`issue\` / \`nextStep\` remediation or route through registered \`inbox\` / LocalMCP \`/remote/chat\`.

## Endpoint Discovery, Caller Identity & Security
- Run directly from any directory without \`cd\`; \`mesh.mjs\` auto-discovers the local loopback endpoint (or \`LOCALMCP_URL\` override) and automatically identifies the caller via \`X-LocalMCP-Caller\` and \`initialize.clientInfo\`.
- Never print or expose any \`secret-key\` in terminal output, logs, or chat replies.

## Universal MCP Connector Commands (no \`cd\` required)
1. **Check local endpoint health & detected caller identity**:
   \`${cmd} status\`
2. **List live tools from local \`/mcp\`** (compact by default; pass \`--full\` for schemas):
   \`${cmd} tools [--filter <keyword>] [--full]\`
3. **Inspect exact schema of a single tool**:
   \`${cmd} schema <tool_name>\`
4. **Invoke any authorized LocalMCP tool**:
   \`${cmd} call <tool_name> ['<json_args>'] [--arg key=value ...]\`

## Multi-Agent Shortcut Commands (no \`cd\` required)
1. **Introspect engines, projects, sessions, and capabilities**:
   \`${cmd} list [--engine <name>] [--project <name|path>] [--limit <n>]\` or \`${cmd} projects\`
2. **Create or register a project across local agent sidebars**:
   - Create (with \`git init\` + multi-engine sync): \`${cmd} projects create <name-or-path> [--parent <dir>] [--engines all|a,b] [--no-git]\`
   - Register existing path: \`${cmd} projects register <path> [--engines all|a,b]\`
3. **Send a follow-up to an existing session** (\`<engine>:<sessionId>\`, UUID, or registered agent):
   \`${cmd} send <SESSION_OR_TARGET> "<message>" [--title "<title>"] [--cwd "<dir>"] [--from <agent>] [--session <sid>] [--reply-to <target>] [--no-as-user]\`
4. **Dispatch a task or create a new project-bound session** (add \`--create-project\` to auto-create missing projects):
   \`${cmd} dispatch <TARGET> "<prompt>" [--project <name|path>] [--create-project] [--no-git] [--new-session] [--engine <e>] [--cwd "<dir>"] [--title "<title>"] [--wait <sec>] [--from <agent>] [--session <sid>] [--reply-to <target>]\`
5. **Check or cancel an async task**:
   - Read receipt: \`${cmd} result <TASK_ID> [--cursor <n>]\`
   - Cancel task: \`${cmd} cancel <TASK_ID> ["<reason>"]\`
6. **Register identity & inbox fallback**:
   - Register: \`${cmd} register <AGENT_ID> [--engine <e>] [--target-id <id>] [--mode push|inbox] [--workspace "<dir>"] [--role <r>]\`
   - Notify: \`${cmd} notify <TO_AGENT> "<message>" [--from <agent>] [--session <sid>] [--reply-to <target>] [--title "<title>"] [--task-id <id>]\`
   - Read inbox: \`${cmd} inbox <AGENT_ID> [--all]\`${enabled.agents ? `\n\n- Remote Workbench live links: \`agent_dispatch\` / \`agent_result\` return a key-free \`sessionUrl\`, or combine \`localmcp_info\` / \`list\` top-level \`sessionUrlTemplate\` with \`{ engine, sessionId }\` to share a direct preview link.` : ""}

## ZCode / Claude Code Live Session Wakeup (\`zcode_inbox\` / \`claude_inbox\`)
- Neither ZCode Desktop nor Claude Code CLI exposes an external local control port. To allow external agents to wake and queue messages into an active session, **the target session must first arm the watcher with background Shell (\`run_in_background\`)**:
  - ZCode: \`${watchCmd} --session <ZCODE_SESSION_ID>\`
  - Claude Code: \`${meshWatchCmd} --engine claude --session <CLAUDE_SESSION_ID>\`
- When messages arrive, the watcher prints them as JSON lines and exits to trigger the host's native background-task completion wakeup. Re-arm the watcher after handling each batch; unarmed sessions fall back to CUA / CLI resume.
- Note: Sessions created via standalone \`zcode_cli\` **do not appear live in an already-open ZCode Desktop sidebar**, and the standalone CLI requires \`zcode login bigmodel\` first.

> Synced snapshot: LocalMCP v${version}${capTag} (auto-refreshed on permission, language, or version changes)
`),
    ja: normalizeLf(`---
name: localmcp-mesh
description: ${JSON.stringify(descriptions.ja)}
---
${MESH_MANAGED_MARKER}

# LocalMCP 汎用ローカル MCP コネクタ＆ローカルマルチエージェント連携（localmcp-mesh）

## 基本方針：先に動的検出し、能力に応じて実行・送信経路を選択
1. 固定のツール一覧を前提にせず、**まず \`tools\` を実行してローカル \`/mcp\` エンドポイントからリアルタイムのツール一覧を動的検出**してください（エージェント連携時は \`list\` も利用可）。
2. 初見または新規追加のツールを呼び出す前に \`${cmd} schema <tool_name>\` で正確な \`description\` と \`inputSchema\` を確認し、\`${cmd} call <tool_name> '<json_args>'\`（または \`--arg key=value\`）で実行します。
3. マルチエージェント連携時は \`engines\` と \`discoveredSessions\` のチャネル・能力フィールドを確認して経路を選択します（優先順：\`native_live\` > \`cli_ready\` > \`desktop_ui_ready\`）：
   - \`activationMode\`：
     - \`native_live\`：ネイティブライブ RPC または監視中 \`*_inbox\` が稼働中（\`agentapi\` / \`dsh_http\` / \`opencode_http\` / \`zcode_inbox\` / \`claude_inbox\`）。
     - \`cli_ready\`：CLI 導入済みかつ認証・設定完了（\`cliReady: true\`）。ウィンドウが開いていてもフォーカスを奪わない CLI 呼び出しを優先します。
     - \`desktop_ui_ready\`：CLI 不可でウィンドウが開いており（\`windowDetected: true\`）、CUA フォアグラウンド送信に対応。
     - \`needs_desktop_open\`：デスクトップ版のみ導入済み（\`desktopInstalled: true\`）で未起動。先に手動でデスクトップ版を開く必要があります。
     - \`needs_cli_login\`：CLI 導入済み・未ログイン/未設定（\`available: false\`）。\`nextStep\` に従ってログインしてください。
     - \`not_installed\`：CLI・デスクトップ版ともに未導入。
   - \`cliInstalled\` / \`cliReady\` / \`desktopInstalled\` / \`desktopRunning\`：チャネル別の導入・稼働状態。
   - \`foregroundPush: true\` / \`queueSupported: true\`：フォアグラウンド送信または連続キュー投入（\`send\`）に対応。
   - \`supportsPush: false\` かつ \`available: false\`：\`issue\` / \`nextStep\` に従って準備するか、登録済み \`inbox\` / LocalMCP \`/remote/chat\` を使用します。

## 接続先・呼び出し元識別・セキュリティ
- \`cd\` 不要で下の絶対パスコマンドをそのまま実行できます。\`mesh.mjs\` はローカルの \`session.env\`（または \`LOCALMCP_URL\`）から自動検出し、\`X-LocalMCP-Caller\` と \`initialize.clientInfo\` で呼び出し元を自動通知します。
- \`secret-key\` をログやチャット応答に絶対に出力しないでください。

## 汎用 MCP コネクタコマンド（\`cd\` 不要）
1. **ローカル接続先ヘルスと検出された呼び出し元 ID を確認**：
   \`${cmd} status\`
2. **ローカル \`/mcp\` からリアルタイムのツール一覧を取得**（既定は軽量要約、\`--full\` でスキーマ付き）：
   \`${cmd} tools [--filter <keyword>] [--full]\`
3. **指定ツールの完全なスキーマを確認**：
   \`${cmd} schema <tool_name>\`
4. **任意の認可済み LocalMCP ツールを汎用実行**：
   \`${cmd} call <tool_name> ['<json_args>'] [--arg key=value ...]\`

## マルチエージェント連携ショートカット（\`cd\` 不要・完全互換）
1. **エンジン・プロジェクト・セッション・能力を動的検出**：
   \`${cmd} list [--engine <name>] [--project <name|path>] [--limit <n>]\` または \`${cmd} projects\`
2. **プロジェクトを新規作成・各エージェントへ一括登録**：
   - 新規作成（\`git init\` ＆全エンジン登録）：\`${cmd} projects create <name-or-path> [--parent <dir>] [--engines all|a,b] [--no-git]\`
   - 既存フォルダを登録：\`${cmd} projects register <path> [--engines all|a,b]\`
3. **既存セッションへ直接送信・連続追問**（\`<engine>:<sessionId>\` / UUID / 登録済み agent）：
   \`${cmd} send <SESSION_OR_TARGET> "<メッセージ>" [--title "<タイトル>"] [--cwd "<ディレクトリ>"] [--from <agent>] [--session <sid>] [--reply-to <target>] [--no-as-user]\`
4. **非同期タスク委譲・指定プロジェクト配下での新規セッション作成**（未作成フォルダは \`--create-project\` で自動作成）：
   \`${cmd} dispatch <TARGET> "<タスク内容>" [--project <name|path>] [--create-project] [--no-git] [--new-session] [--engine <e>] [--cwd "<ディレクトリ>"] [--title "<タイトル>"] [--wait <sec>] [--from <agent>] [--session <sid>] [--reply-to <target>]\`
5. **タスクの確認・キャンセル**：
   - 状態確認：\`${cmd} result <TASK_ID> [--cursor <n>]\`
   - キャンセル：\`${cmd} cancel <TASK_ID> ["<理由>"]\`
6. **エージェント登録と受信箱**：
   - 登録：\`${cmd} register <AGENT_ID> [--engine <e>] [--target-id <id>] [--mode push|inbox] [--workspace "<ディレクトリ>"] [--role <r>]\`
   - 通知送信：\`${cmd} notify <TO_AGENT> "<メッセージ>" [--from <agent>] [--session <sid>] [--reply-to <target>] [--title "<タイトル>"] [--task-id <id>]\`
   - 受信箱確認：\`${cmd} inbox <AGENT_ID> [--all]\`${enabled.agents ? `\n\n- リモートワークベンチ直通リンク：\`agent_dispatch\` / \`agent_result\` がキー不要の \`sessionUrl\` を返却します。任意セッションは \`localmcp_info\` / \`list\` の \`sessionUrlTemplate\` と \`{ engine, sessionId }\` から組み立ててユーザーへ共有できます。` : ""}

## ZCode / Claude Code ライブセッション起動（\`zcode_inbox\` / \`claude_inbox\`）
- ZCode デスクトップおよび Claude Code CLI は外部制御ポートを公開していません。稼働中のセッションを外部からリアルタイム起動・キュー投入するには、**対象セッション内でバックグラウンド Shell（\`run_in_background\`）を使って監視プロセスを待機させてください**：
  - ZCode：\`${watchCmd} --session <ZCODE_SESSION_ID>\`
  - Claude Code：\`${meshWatchCmd} --engine claude --session <CLAUDE_SESSION_ID>\`
- メッセージ到着時に監視プロセスが JSON を出力して終了し、ホストのバックグラウンド完了通知で自動的に次ターンが起動されます。処理後は再度監視を待機させてください。未待機時は CUA / CLI 再開へフォールバックします。
- 注意：独立 \`zcode_cli\` で作成したセッションは**既に開いている ZCode デスクトップのサイドバーにはリアルタイム表示されません**。また独立 CLI の利用には事前の \`zcode login bigmodel\` が必要です。

> 同期スナップショット：LocalMCP v${version}${capTag}（権限・言語・バージョン変更時に自動更新）
`),
  };
}

const MESH_SCRIPT = `import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function parseEnvMap(filePath) {
  const map = new Map();
  if (!filePath || !fs.existsSync(filePath)) return map;
  try {
    for (const raw of fs.readFileSync(filePath, "utf8").split(/\\r?\\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      map.set(key, val);
    }
  } catch {}
  return map;
}

function redactSecrets(text, secretKey = "") {
  let out = String(text ?? "");
  if (secretKey) {
    out = out.split(secretKey).join("[REDACTED]");
    out = out.split(encodeURIComponent(secretKey)).join("[REDACTED]");
  }
  out = out.replace(/([?&]secret-key=)[^&\\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(x-secret-key\\s*[:=]\\s*)\\S+/gi, "$1[REDACTED]");
  return out;
}

function isPidAliveLocal(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch {
    return false;
  }
}

function probeTcpReachable(urlStr, timeoutMs = 450) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(false);
      return;
    }
    const host = parsed.hostname;
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    if (!isLoopback) {
      resolve(true);
      return;
    }
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const sock = net.createConnection({ host: host === "localhost" ? "127.0.0.1" : host, port });
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function readCliPidTarget(home) {
  try {
    const pidFile = path.join(home, ".local-mcp", "cli.pid.json");
    if (fs.existsSync(pidFile)) {
      const info = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (info && typeof info.url === "string" && info.url && (!info.pid || isPidAliveLocal(info.pid))) {
        return { url: info.url, secretKey: String(info.key || "") };
      }
    }
  } catch {}
  return null;
}

function collectLocalMcpCandidates() {
  if (process.env.LOCALMCP_URL) {
    const raw = process.env.LOCALMCP_URL.trim();
    const parsed = new URL(raw);
    const key = parsed.searchParams.get("secret-key") || process.env.LOCALMCP_SECRET_KEY || "";
    parsed.searchParams.delete("secret-key");
    return [{ url: parsed.toString(), secretKey: key, explicit: true }];
  }
  const home = os.homedir();
  const targets = [];
  const seen = new Set();
  const pushTarget = (t) => {
    if (!t || !t.url || seen.has(t.url)) return;
    seen.add(t.url);
    targets.push(t);
  };

  const envFiles = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    envFiles.push(
      path.join(appData, "local-mcp", ".mcp-artifacts", "quick-session.env"),
      path.join(appData, "local-mcp", "session.env"),
      path.join(appData, "LocalMCP", ".mcp-artifacts", "quick-session.env"),
      path.join(localAppData, "local-mcp", ".mcp-artifacts", "quick-session.env")
    );
  } else if (process.platform === "darwin") {
    const macDir = path.join(home, "Library", "Application Support", "local-mcp");
    envFiles.push(
      path.join(macDir, ".mcp-artifacts", "quick-session.env"),
      path.join(macDir, "session.env")
    );
  } else {
    const linuxDir = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "local-mcp");
    envFiles.push(
      path.join(linuxDir, ".mcp-artifacts", "quick-session.env"),
      path.join(linuxDir, "session.env")
    );
  }
  envFiles.push(path.join(home, ".local-mcp", ".env"), path.resolve(".env"));

  for (const envFile of envFiles) {
    const envMap = parseEnvMap(envFile);
    const port = Number(envMap.get("PORT"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const mcpPath = envMap.get("MCP_PATH") || "/mcp";
    const mode = (envMap.get("CONNECTION_MODE") || "tunnel").toLowerCase();
    const key = mode === "local" ? "" : envMap.get("SECRET_KEY") || "";
    const base = \`http://127.0.0.1:\${port}\${mcpPath.startsWith("/") ? mcpPath : "/" + mcpPath}\`;
    pushTarget({ url: base, secretKey: key });
  }

  pushTarget(readCliPidTarget(home));
  return targets;
}

function findHeadlessCliEntry(home) {
  const envBin = String(process.env.LOCALMCP_CLI_BIN || "").trim();
  if (envBin) {
    if (fs.existsSync(envBin)) {
      return /\\.(?:c|m)?js$/i.test(envBin)
        ? { cmd: process.execPath, prefixArgs: [envBin] }
        : { cmd: envBin, prefixArgs: [] };
    }
    return null;
  }

  const jsCandidates = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const hotActive = path.join(appData, "local-mcp", ".mcp-artifacts", "hot-update", "active.json");
    try {
      if (fs.existsSync(hotActive)) {
        const meta = JSON.parse(fs.readFileSync(hotActive, "utf8"));
        if (meta?.dir) jsCandidates.push(path.join(meta.dir, "bin", "cli.js"));
      }
    } catch {}
    jsCandidates.push(
      path.join(localAppData, "Programs", "LocalMCP", "resources", "app", "bin", "cli.js"),
      path.join(localAppData, "Programs", "LocalMCP", "resources", "app.asar", "bin", "cli.js")
    );
  } else if (process.platform === "darwin") {
    jsCandidates.push("/Applications/LocalMCP.app/Contents/Resources/app/bin/cli.js");
  }
  for (const candidate of jsCandidates) {
    if (candidate && fs.existsSync(candidate)) {
      return { cmd: process.execPath, prefixArgs: [candidate] };
    }
  }

  const binNames = process.platform === "win32"
    ? ["localmcp.cmd", "localmcp-cli.cmd", "localmcp.exe", "localmcp"]
    : ["localmcp", "localmcp-cli"];
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of binNames) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        return { cmd: full, prefixArgs: [] };
      }
    }
  }
  return null;
}

async function tryStartHeadlessDaemon(home, cwdArg) {
  if (process.env.LOCALMCP_NO_AUTOSTART === "1") return null;
  const cli = findHeadlessCliEntry(home);
  if (!cli) return null;
  const rootDir = path.resolve(cwdArg || home || process.cwd());
  const args = [...cli.prefixArgs, "start", "--full-control", "--tunnel", "local", "--daemon", "--root", rootDir];
  const res = spawnSync(cli.cmd, args, {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    shell: process.platform === "win32" && /\\.(?:cmd|bat)$/i.test(cli.cmd),
    env: { ...process.env },
  });
  if (res.status !== 0) {
    const existing = readCliPidTarget(home);
    if (existing && await probeTcpReachable(existing.url)) return existing;
    return null;
  }
  const pidTarget = readCliPidTarget(home);
  if (pidTarget && await probeTcpReachable(pidTarget.url)) return pidTarget;
  const urlMatch = String(res.stdout || "").match(/http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp/);
  if (urlMatch && await probeTcpReachable(urlMatch[0])) {
    return { url: urlMatch[0], secretKey: "" };
  }
  return null;
}

async function discoverLocalMcpTarget(cwdArg = "") {
  const candidates = collectLocalMcpCandidates();
  for (const candidate of candidates) {
    if (candidate.explicit) return candidate;
    if (await probeTcpReachable(candidate.url)) return candidate;
  }
  if (!process.env.LOCALMCP_URL) {
    const started = await tryStartHeadlessDaemon(os.homedir(), cwdArg);
    if (started) return started;
  }
  return null;
}

function tryDirectZCodeInboxFallback(toolName, toolArgs) {
  if (toolName !== "agent_notify" || toolArgs?.action !== "send") return null;
  const rawTo = String(toolArgs.to_agent || "").trim();
  const explicitEngine = String(toolArgs.engine || "").trim().toLowerCase();
  const isZCode = /^zcode:/i.test(rawTo) || explicitEngine === "zcode";
  const isClaude = /^claude:/i.test(rawTo) || explicitEngine === "claude";
  if (!isZCode && !isClaude) return null;
  const engine = isClaude ? "claude" : "zcode";
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const meshSendScript = path.join(baseDir, "mesh-inbox-send.mjs");
  const legacySendScript = path.join(baseDir, "zcode-inbox-send.mjs");
  const sendScript =
    engine === "claude"
      ? fs.existsSync(meshSendScript)
        ? meshSendScript
        : ""
      : fs.existsSync(legacySendScript)
      ? legacySendScript
      : fs.existsSync(meshSendScript)
      ? meshSendScript
      : "";
  if (!sendScript) return null;
  const args = [
    sendScript,
    ...(sendScript === meshSendScript ? ["--engine", engine] : []),
    "--to",
    rawTo,
    "--from",
    String(toolArgs.from_agent || "mesh-direct"),
    "--title",
    String(toolArgs.title || "Agent Notification"),
    "--body",
    String(toolArgs.message || ""),
    "--wait",
    "10",
  ];
  const res = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (res.status === 0) {
    let receipt = {};
    try { receipt = JSON.parse(String(res.stdout || "").trim()); } catch {}
    return {
      ok: true,
      action: "send",
      toAgent: rawTo,
      delivery: "push",
      transport: engine + "_inbox",
      foregroundVisible: true,
      directFallback: true,
      ...receipt,
    };
  }
  return {
    ok: false,
    directFallbackError: String(res.stderr || res.stdout || "").trim() || (path.basename(sendScript) + " exited with " + res.status),
  };
}

function parseArgs(argv) {
  const positionals = [];
  const flags = { argList: [] };
  const boolFlags = new Set([
    "no-as-user",
    "headless",
    "all",
    "no-mark-read",
    "full",
    "new-session",
    "create-project",
    "no-git",
    "git-init",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        const k = token.slice(2, eq);
        const v = token.slice(eq + 1);
        if (k === "arg") flags.argList.push(v);
        else flags[k] = v;
      } else {
        const k = token.slice(2);
        if (boolFlags.has(k)) {
          flags[k] = true;
        } else if (i + 1 < argv.length) {
          const v = argv[++i];
          if (k === "arg") flags.argList.push(v);
          else flags[k] = v;
        } else {
          flags[k] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function parseIntOpt(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(\`Invalid integer for --\${name}: \${value}\`);
  return n;
}

function detectCallerInfo(flags = {}) {
  const explicitFrom = String(flags.from || process.env.LOCALMCP_CALLER || "").trim();
  const explicitSession = String(flags.session || "").trim();
  const envSessionPairs = [
    ["codex", process.env.CODEX_THREAD_ID],
    ["claude", process.env.CLAUDE_SESSION_ID],
    ["antigravity", process.env.ANTIGRAVITY_SESSION_ID],
    ["opencode", process.env.OPENCODE_SESSION_ID],
    ["zcode", process.env.ZCODE_SESSION_ID],
    ["dsh", process.env.DSH_SESSION_ID],
  ];
  let detectedEngine = "";
  let detectedSession = explicitSession;
  for (const [eng, val] of envSessionPairs) {
    const clean = String(val || "").trim();
    if (clean) {
      detectedEngine = eng;
      if (!detectedSession) detectedSession = clean;
      break;
    }
  }
  const cwdBase = path.basename(process.cwd()) || "workspace";
  let id = explicitFrom;
  if (!id) {
    if (detectedEngine && detectedSession) {
      id = \`\${detectedEngine}:\${detectedSession}\`;
    } else if (detectedSession) {
      id = detectedSession;
    } else {
      id = \`localmcp-mesh:\${cwdBase}\`;
    }
  } else if (detectedSession && !id.includes(detectedSession)) {
    id = \`\${id}:\${detectedSession}\`;
  }
  const clientName = explicitFrom || detectedEngine || \`localmcp-mesh/\${cwdBase}\`;
  return {
    id,
    clientName,
    ...(detectedSession ? { sessionId: detectedSession } : {}),
    cwd: cwdBase,
  };
}

function coerceArgValue(rawVal, propSchema) {
  const val = String(rawVal ?? "");
  const schemaType = Array.isArray(propSchema?.type) ? propSchema.type[0] : propSchema?.type;
  if (schemaType === "boolean") {
    if (/^(true|1|yes)$/i.test(val)) return true;
    if (/^(false|0|no)$/i.test(val)) return false;
  }
  if (schemaType === "integer" || schemaType === "number") {
    const num = Number(val);
    if (Number.isFinite(num) && val.trim() !== "") return num;
  }
  if (schemaType === "array" || schemaType === "object") {
    try { return JSON.parse(val); } catch {}
  }
  if (schemaType === "string") {
    return val;
  }
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "null") return null;
  if (/^-?\\d+(?:\\.\\d+)?$/.test(val.trim())) {
    const num = Number(val.trim());
    if (Number.isSafeInteger(num) || val.includes(".")) return num;
  }
  if ((val.startsWith("{") && val.endsWith("}")) || (val.startsWith("[") && val.endsWith("]"))) {
    try { return JSON.parse(val); } catch {}
  }
  return val;
}

function parseCallArguments(rawJsonArg, argList = [], toolSchema = null) {
  let args = {};
  if (rawJsonArg !== undefined && rawJsonArg !== "") {
    let parsed;
    try {
      parsed = JSON.parse(rawJsonArg);
    } catch (err) {
      throw new Error("Invalid JSON arguments for call: " + (err instanceof Error ? err.message : String(err)));
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Tool arguments JSON must be an object.");
    }
    args = { ...parsed };
  }
  const props = toolSchema?.properties && typeof toolSchema.properties === "object" ? toolSchema.properties : {};
  for (const pair of argList) {
    const eq = String(pair).indexOf("=");
    if (eq <= 0) {
      throw new Error(\`Invalid --arg format (expected key=value): \${pair}\`);
    }
    const key = pair.slice(0, eq).trim();
    const rawVal = pair.slice(eq + 1);
    args[key] = coerceArgValue(rawVal, props[key]);
  }
  return args;
}

function buildToolRequest(argv) {
  const action = argv[0];
  const { positionals, flags } = parseArgs(argv.slice(1));
  const [p1, p2, p3] = positionals;

  switch (action) {
    case "status":
      return { mode: "status", flags };
    case "tools":
      return { mode: "tools", flags };
    case "schema": {
      if (!p1) throw new Error("Usage: node mesh.mjs schema <TOOL_NAME>");
      return { mode: "schema", toolName: p1, flags };
    }
    case "call": {
      if (!p1) throw new Error("Usage: node mesh.mjs call <TOOL_NAME> ['<JSON_ARGS>'] [--arg key=value ...]");
      return { mode: "call", toolName: p1, rawJsonArg: p2, flags };
    }
    case "projects": {
      if (p1 === "create" || p1 === "register") {
        if (!p2) {
          throw new Error(
            p1 === "create"
              ? "Usage: node mesh.mjs projects create <NAME_OR_PATH> [--parent <dir>] [--engines all|a,b] [--no-git]"
              : "Usage: node mesh.mjs projects register <PATH> [--engines all|a,b]"
          );
        }
        const args = { action: p1, project: p2 };
        if (flags.parent) args.parent_dir = String(flags.parent);
        if (flags.engines) {
          args.engines = String(flags.engines)
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        }
        if (p1 === "create") args.git_init = !flags["no-git"];
        else if (flags["git-init"]) args.git_init = true;
        if (flags.from) args.from_agent = String(flags.from);
        return { mode: "project_manage", toolName: "agent_project", toolArgs: args, flags };
      }
      if (flags.query) {
        const args = { action: "list", query: String(flags.query) };
        if (flags.engine) args.engine = String(flags.engine);
        if (flags.limit !== undefined) args.limit = parseIntOpt(flags.limit, "limit");
        if (flags.from) args.from_agent = String(flags.from);
        return { mode: "projects", toolName: "agent_project", toolArgs: args, flags };
      }
      const args = { include_sessions: true };
      if (flags.engine) args.engine = String(flags.engine);
      if (flags.project) args.project = String(flags.project);
      if (flags.from) args.from_agent = String(flags.from);
      return { mode: "projects", toolName: "agent_list", toolArgs: args, flags };
    }
    case "list": {
      const args = { include_sessions: true };
      if (flags.engine) args.engine = String(flags.engine);
      if (flags.project) args.project = String(flags.project);
      if (flags.limit !== undefined) args.limit = parseIntOpt(flags.limit, "limit");
      if (flags.from) args.from_agent = String(flags.from);
      return { mode: "legacy_tool", toolName: "agent_list", toolArgs: args, flags };
    }
    case "send": {
      if (!p1 || !p2) {
        throw new Error("Usage: node mesh.mjs send <SESSION_OR_TARGET> <MSG> [--title <t>] [--cwd <dir>] [--from <agent>] [--session <sid>] [--reply-to <target>] [--no-as-user] [--engine <e>]");
      }
      const args = {
        action: "send",
        to_agent: p1,
        message: p2,
        as_user: !flags["no-as-user"],
      };
      if (flags.title) args.title = String(flags.title);
      if (flags.cwd) args.cwd = String(flags.cwd);
      if (flags.from) args.from_agent = String(flags.from);
      if (flags.session) args.from_session = String(flags.session);
      if (flags["reply-to"]) args.reply_to = String(flags["reply-to"]);
      if (flags.engine) args.engine = String(flags.engine);
      return { mode: "legacy_tool", toolName: "agent_notify", toolArgs: args, flags };
    }
    case "dispatch": {
      let targetVal = p1;
      let promptVal = p2;
      if (p1 && !p2 && (flags.project || flags.engine || flags.cwd)) {
        targetVal = flags.engine ? String(flags.engine) : "auto";
        promptVal = p1;
      }
      if (!targetVal || !promptVal) {
        throw new Error("Usage: node mesh.mjs dispatch [<TARGET>] <PROMPT> [--project <name|path>] [--new-session] [--engine <e>] [--cwd <dir>] [--title <t>] [--wait <sec>] [--from <agent>] [--session <sid>] [--reply-to <target>]");
      }
      const args = { target: targetVal, prompt: promptVal };
      if (flags.engine) args.engine = String(flags.engine);
      if (flags.project) args.project = String(flags.project);
      if (flags.cwd) args.cwd = String(flags.cwd);
      if (flags["create-project"]) args.create_project = true;
      if (flags["no-git"]) args.git_init = false;
      if (flags["new-session"]) args.new_session = true;
      if (flags.title) args.title = String(flags.title);
      if (flags.wait !== undefined) args.wait_seconds = parseIntOpt(flags.wait, "wait");
      if (flags.from) args.from_agent = String(flags.from);
      if (flags.session) args.from_session = String(flags.session);
      if (flags["reply-to"]) args.reply_to = String(flags["reply-to"]);
      if (flags["no-as-user"]) args.as_user = false;
      if (flags.headless) args.headless = true;
      return { mode: "legacy_tool", toolName: "agent_dispatch", toolArgs: args, flags };
    }
    case "result": {
      if (!p1) throw new Error("Usage: node mesh.mjs result <TASK_ID> [--cursor <n>]");
      const args = { task_id: p1, action: "get" };
      if (flags.cursor !== undefined) args.output_cursor = parseIntOpt(flags.cursor, "cursor");
      if (flags["max-chars"] !== undefined) args.max_chars = parseIntOpt(flags["max-chars"], "max-chars");
      if (flags.from) args.from_agent = String(flags.from);
      if (flags.session) args.from_session = String(flags.session);
      return { mode: "legacy_tool", toolName: "agent_result", toolArgs: args, flags };
    }
    case "cancel": {
      if (!p1) throw new Error("Usage: node mesh.mjs cancel <TASK_ID> [REASON]");
      const args = { task_id: p1, action: "cancel" };
      if (p2) args.message = p2;
      if (flags.from) args.from_agent = String(flags.from);
      return { mode: "legacy_tool", toolName: "agent_result", toolArgs: args, flags };
    }
    case "register": {
      if (!p1) {
        throw new Error("Usage: node mesh.mjs register <AGENT_ID> [--engine <e>] [--target-id <id>] [--mode push|inbox] [--workspace <dir>] [--role <r>]");
      }
      const args = { agent_id: p1 };
      if (flags.engine) args.engine = String(flags.engine);
      if (flags["target-id"]) args.target_id = String(flags["target-id"]);
      if (flags.mode) args.delivery_mode = String(flags.mode);
      if (flags.workspace) args.workspace = String(flags.workspace);
      if (flags.role) args.role = String(flags.role);
      if (flags.from) args.from_agent = String(flags.from);
      return { mode: "legacy_tool", toolName: "agent_register", toolArgs: args, flags };
    }
    case "notify": {
      if (!p1 || !p2) {
        throw new Error("Usage: node mesh.mjs notify <TO_AGENT> <MSG> [--from <agent>] [--session <sid>] [--reply-to <target>] [--title <t>] [--task-id <id>]");
      }
      const args = { action: "send", to_agent: p1, message: p2 };
      const fromAgent = flags.from || p3;
      if (fromAgent) args.from_agent = String(fromAgent);
      if (flags.session) args.from_session = String(flags.session);
      if (flags["reply-to"]) args.reply_to = String(flags["reply-to"]);
      if (flags.title) args.title = String(flags.title);
      if (flags["task-id"]) args.task_id = String(flags["task-id"]);
      if (flags.engine) args.engine = String(flags.engine);
      if (flags.cwd) args.cwd = String(flags.cwd);
      if (flags["no-as-user"]) args.as_user = false;
      return { mode: "legacy_tool", toolName: "agent_notify", toolArgs: args, flags };
    }
    case "inbox": {
      if (!p1) throw new Error("Usage: node mesh.mjs inbox <AGENT_ID> [--all]");
      const args = { action: "inbox", from_agent: p1 };
      if (flags.all) args.include_read = true;
      if (flags["no-mark-read"]) args.mark_read = false;
      if (flags.limit !== undefined) args.limit = parseIntOpt(flags.limit, "limit");
      return { mode: "legacy_tool", toolName: "agent_notify", toolArgs: args, flags };
    }
    default:
      throw new Error("Use: status | tools | schema | call | projects | list | send | dispatch | result | cancel | register | notify | inbox");
  }
}

function isLoopbackUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function buildRpcHeaders(target, caller, sessionId = "", useAuth = false) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "x-localmcp-caller": caller.id,
  };
  if ((useAuth || !isLoopbackUrl(target.url)) && target.secretKey) {
    headers.authorization = "Bearer " + target.secretKey;
  }
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
  }
  return headers;
}

async function postJsonRpc(target, caller, method, params = {}, sessionId = "") {
  const sendRpc = (useAuth) =>
    fetch(target.url, {
      method: "POST",
      redirect: "error",
      headers: buildRpcHeaders(target, caller, sessionId, useAuth),
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method,
        params,
      }),
    });
  const initialUseAuth = Boolean(target._requireAuth);
  let response = await sendRpc(initialUseAuth);
  if (response.status === 401 && !initialUseAuth && target.secretKey) {
    target._requireAuth = true;
    response = await sendRpc(true);
  }
  if (!response.ok) throw new Error("LocalMCP HTTP " + response.status);
  const nextSessionId = response.headers.get("mcp-session-id") || sessionId;
  const data = await response.json();
  return { data, sessionId: nextSessionId };
}

async function initializeMcpSession(target, caller) {
  try {
    const { data, sessionId } = await postJsonRpc(target, caller, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: {
        name: caller.clientName,
        version: "1.0.0",
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
      },
    });
    if (data?.error) return "";
    return sessionId || "";
  } catch {
    return "";
  }
}

let activeSecret = "";
async function main() {
  try {
    const spec = buildToolRequest(process.argv.slice(2));
    const caller = detectCallerInfo(spec.flags);
    const target = await discoverLocalMcpTarget(spec.toolArgs?.cwd || spec.flags?.cwd || "");
    if (!target) {
      const direct = spec.mode === "legacy_tool" ? tryDirectZCodeInboxFallback(spec.toolName, spec.toolArgs) : null;
      if (direct?.ok) {
        console.log(JSON.stringify(direct, null, 2));
        return;
      }
      const extra = direct?.directFallbackError ? " Direct inbox fallback failed: " + direct.directFallbackError : "";
      const notRunningPayload = {
        ok: false,
        issue: "not_running",
        error: "No running LocalMCP Desktop or headless CLI daemon found and auto-start was unavailable." + extra,
        nextStep:
          "LocalMCP 服务未运行且自动拉起失败。请先启动 LocalMCP 桌面端，或在终端运行无头服务：npx localmcp-cli start --full-control --tunnel local --daemon（或运行本机 localmcp start --full-control --tunnel local --daemon）。",
      };
      console.error(redactSecrets(JSON.stringify(notRunningPayload, null, 2), activeSecret));
      process.exitCode = 1;
      return;
    }
    activeSecret = target.secretKey;

    try {
      if (spec.mode === "status") {
        const healthUrl = new URL("/health", target.url).toString();
        const fetchHealth = (useAuth) => {
          const headers = { "x-localmcp-caller": caller.id };
          if ((useAuth || !isLoopbackUrl(healthUrl)) && target.secretKey) {
            headers.authorization = "Bearer " + target.secretKey;
          }
          return fetch(healthUrl, {
            method: "GET",
            redirect: "error",
            headers,
          });
        };
        let healthRes = await fetchHealth(Boolean(target._requireAuth));
        if (healthRes.status === 401 && !target._requireAuth && target.secretKey) {
          target._requireAuth = true;
          healthRes = await fetchHealth(true);
        }
        if (!healthRes.ok) throw new Error("LocalMCP /health HTTP " + healthRes.status);
        const health = await healthRes.json();
        console.log(redactSecrets(JSON.stringify({ ok: true, endpoint: target.url, caller, health }, null, 2), activeSecret));
        return;
      }

      if (spec.mode === "tools" || spec.mode === "schema") {
        const sessionId = await initializeMcpSession(target, caller);
        const { data } = await postJsonRpc(target, caller, "tools/list", {}, sessionId);
        if (data.error) {
          process.exitCode = 1;
          console.log(redactSecrets(JSON.stringify(data.error, null, 2), activeSecret));
          return;
        }
        const rawTools = Array.isArray(data.result?.tools) ? data.result.tools : [];
        if (spec.mode === "schema") {
          const match = rawTools.find((t) => t.name === spec.toolName);
          if (!match) {
            process.exitCode = 1;
            console.log(
              redactSecrets(
                JSON.stringify(
                  {
                    ok: false,
                    error: "Tool not found: " + spec.toolName,
                    availableTools: rawTools.map((t) => t.name),
                  },
                  null,
                  2
                ),
                activeSecret
              )
            );
            return;
          }
          console.log(
            redactSecrets(
              JSON.stringify(
                {
                  ok: true,
                  endpoint: target.url,
                  name: match.name,
                  description: match.description,
                  inputSchema: match.inputSchema,
                },
                null,
                2
              ),
              activeSecret
            )
          );
          return;
        }

        const kw = String(spec.flags.filter || "").trim().toLowerCase();
        const filtered = kw
          ? rawTools.filter(
              (t) =>
                String(t.name || "").toLowerCase().includes(kw) ||
                String(t.description || "").toLowerCase().includes(kw)
            )
          : rawTools;
        const listOut = spec.flags.full
          ? filtered
          : filtered.map((t) => ({
              name: t.name,
              description: String(t.description || "").replace(/\\s+/g, " ").trim(),
            }));
        console.log(
          redactSecrets(
            JSON.stringify(
              {
                ok: true,
                endpoint: target.url,
                ...(sessionId ? { sessionId } : {}),
                count: listOut.length,
                tools: listOut,
              },
              null,
              2
            ),
            activeSecret
          )
        );
        return;
      }

      if (spec.mode === "call") {
        const sessionId = await initializeMcpSession(target, caller);
        let toolSchema = null;
        if (spec.flags.argList.length > 0) {
          try {
            const listRes = await postJsonRpc(target, caller, "tools/list", {}, sessionId);
            const found = listRes.data?.result?.tools?.find((t) => t.name === spec.toolName);
            if (found?.inputSchema) toolSchema = found.inputSchema;
          } catch {}
        }
        const callArgs = parseCallArguments(spec.rawJsonArg, spec.flags.argList, toolSchema);
        if (spec.flags.from && callArgs.from_agent === undefined) callArgs.from_agent = String(spec.flags.from);
        if (spec.flags.session && callArgs.from_session === undefined) callArgs.from_session = String(spec.flags.session);
        if (spec.flags["reply-to"] && callArgs.reply_to === undefined) callArgs.reply_to = String(spec.flags["reply-to"]);

        const { data } = await postJsonRpc(
          target,
          caller,
          "tools/call",
          { name: spec.toolName, arguments: callArgs },
          sessionId
        );
        if (data.error || data.result?.isError) process.exitCode = 1;
        const output = JSON.stringify(data.error || data.result?.structuredContent || data.result, null, 2);
        console.log(redactSecrets(output, activeSecret));
        return;
      }

      const { data } = await postJsonRpc(target, caller, "tools/call", {
        name: spec.toolName,
        arguments: spec.toolArgs,
      });
      if (data.error || data.result?.isError) process.exitCode = 1;
      const rawPayload = data.error || data.result?.structuredContent || data.result;
      const outputObj =
        spec.mode === "projects" && !data.error && !data.result?.isError
          ? {
              ok: true,
              endpoint: target.url,
              count: Array.isArray(rawPayload?.projects) ? rawPayload.projects.length : 0,
              projects: Array.isArray(rawPayload?.projects) ? rawPayload.projects : [],
              ...(Number.isFinite(rawPayload?.totalCount) ? { totalCount: rawPayload.totalCount } : {}),
              ...(rawPayload?.truncated ? { truncated: true } : {}),
              ...(Array.isArray(rawPayload?.warnings) && rawPayload.warnings.length > 0 ? { warnings: rawPayload.warnings } : {}),
            }
          : rawPayload;
      const output = JSON.stringify(outputObj, null, 2);
      console.log(redactSecrets(output, activeSecret));
    } catch (fetchErr) {
      const fetchMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      if (fetchMsg.startsWith("LocalMCP ")) throw fetchErr;
      if (fetchMsg.startsWith("Invalid ") || fetchMsg.startsWith("Tool arguments ")) throw fetchErr;
      const errPayload = {
        ok: false,
        issue: "not_running",
        error: "Failed to reach LocalMCP endpoint (" + target.url + "): " + fetchMsg,
        nextStep:
          "LocalMCP 本地服务当前不可达。请检查 LocalMCP 桌面端是否正在运行，或在终端执行：npx localmcp-cli start --full-control --tunnel local --daemon。",
      };
      console.error(redactSecrets(JSON.stringify(errPayload, null, 2), activeSecret));
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(redactSecrets(msg, activeSecret));
    process.exitCode = 1;
  }
}
await main();
`;

const ZCODE_INBOX_WATCH_SCRIPT = fs.readFileSync(
  new URL("../agents/zcode-inbox-watch.mjs", import.meta.url),
  "utf8"
);
const ZCODE_INBOX_SEND_SCRIPT = fs.readFileSync(
  new URL("../agents/zcode-inbox-send.mjs", import.meta.url),
  "utf8"
);
const MESH_INBOX_WATCH_SCRIPT = fs.readFileSync(
  new URL("../agents/mesh-inbox-watch.mjs", import.meta.url),
  "utf8"
);
const MESH_INBOX_SEND_SCRIPT = fs.readFileSync(
  new URL("../agents/mesh-inbox-send.mjs", import.meta.url),
  "utf8"
);

export function buildMeshSkillFiles(localePref = "auto", { skillDir = "", runtimeSummary = null } = {}) {
  const code = resolveRuntimeLocale(localePref);
  const docs = renderMeshSkillDocs(
    renderMeshCommandPrefix(skillDir),
    renderZCodeWatchCommandPrefix(skillDir),
    renderMeshWatchCommandPrefix(skillDir),
    runtimeSummary
  );
  return {
    "SKILL.md": normalizeLf(docs[code] || docs.zh),
    "mesh.mjs": normalizeLf(MESH_SCRIPT),
    "zcode-inbox-watch.mjs": normalizeLf(ZCODE_INBOX_WATCH_SCRIPT),
    "zcode-inbox-send.mjs": normalizeLf(ZCODE_INBOX_SEND_SCRIPT),
    "mesh-inbox-watch.mjs": normalizeLf(MESH_INBOX_WATCH_SCRIPT),
    "mesh-inbox-send.mjs": normalizeLf(MESH_INBOX_SEND_SCRIPT),
    "agents/openai.yaml": renderOpenAiYaml(runtimeSummary),
  };
}

const REQUIRED_MANAGED_FILENAMES = ["SKILL.md", "mesh.mjs"];
const MANAGED_FILENAMES = [
  "SKILL.md",
  "mesh.mjs",
  "zcode-inbox-watch.mjs",
  "zcode-inbox-send.mjs",
  "mesh-inbox-watch.mjs",
  "mesh-inbox-send.mjs",
];
const MANAGED_SUBDIRS = new Map([["agents", new Set(["openai.yaml"])]]);
const LEGACY_EN_HEADER = "description: Discover local agents, dispatch a requested task and read its receipt through LocalMCP.";

const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const primary = (dir, home) => path.resolve(dir || path.join(home, ".agents", "skills"), name);

function writeManagedMeshFiles(targetDir, renderedFiles, trackCreated = null, overwrite = true) {
  for (const [relKey, value] of Object.entries(renderedFiles)) {
    const file = path.join(targetDir, relKey);
    const parent = path.dirname(file);
    if (parent !== targetDir && !fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      if (trackCreated) trackCreated.push([parent, true]);
    }
    if (!overwrite) {
      fs.writeFileSync(file, value, { encoding: "utf8", flag: "wx" });
      if (trackCreated) trackCreated.push([file, false]);
    } else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== value) {
      fs.writeFileSync(file, value, "utf8");
    }
  }
}

function removeOwnedMeshFiles(targetDir) {
  for (const key of MANAGED_FILENAMES) {
    const fp = path.join(targetDir, key);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  }
  for (const [subName, allowedFiles] of MANAGED_SUBDIRS.entries()) {
    const subDir = path.join(targetDir, subName);
    if (!fs.existsSync(subDir)) continue;
    for (const fileName of allowedFiles) {
      const fp = path.join(subDir, fileName);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
    try {
      fs.rmdirSync(subDir);
    } catch {}
  }
  fs.rmdirSync(targetDir);
}

function owned(dir) {
  const st = stat(dir);
  if (!st?.isDirectory() || st.isSymbolicLink()) return false;
  const skillFile = path.join(dir, "SKILL.md");
  const scriptFile = path.join(dir, "mesh.mjs");
  if (!stat(skillFile)?.isFile() || !stat(scriptFile)?.isFile()) return false;
  try {
    const entries = fs.readdirSync(dir);
    if (!REQUIRED_MANAGED_FILENAMES.every((f) => entries.includes(f))) {
      return false;
    }
    for (const entry of entries) {
      if (MANAGED_FILENAMES.includes(entry)) {
        if (!stat(path.join(dir, entry))?.isFile()) return false;
      } else if (MANAGED_SUBDIRS.has(entry)) {
        const subDir = path.join(dir, entry);
        const subSt = stat(subDir);
        if (!subSt?.isDirectory() || subSt.isSymbolicLink()) return false;
        const allowedSub = MANAGED_SUBDIRS.get(entry);
        const subEntries = fs.readdirSync(subDir);
        if (!subEntries.every((sub) => allowedSub.has(sub) && stat(path.join(subDir, sub))?.isFile())) {
          return false;
        }
      } else {
        return false;
      }
    }
    const md = fs.readFileSync(skillFile, "utf8");
    return md.includes(MESH_MANAGED_MARKER) || md.includes(LEGACY_EN_HEADER);
  } catch {
    return false;
  }
}

function same(a, b) {
  try {
    return path.relative(fs.realpathSync(a), fs.realpathSync(b)) === "";
  } catch {
    return false;
  }
}

export function meshInstalled(dir, home = os.homedir()) {
  const dest = primary(dir, home);
  if (owned(dest)) return true;
  try {
    if (fs.existsSync(dest)) {
      const realDest = fs.realpathSync(dest);
      return owned(realDest);
    }
  } catch {}
  return false;
}

export function installMesh(dir, selection = [], home = os.homedir(), locale = "auto", runtimeSummary = null) {
  const dest = primary(dir, home);
  const targetMap = getMeshTargetMap(home);
  if (selection.some((id) => !targetMap.has(id))) throw Error("Unknown mesh target");
  const created = [];
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!stat(dest)) {
      fs.mkdirSync(dest);
      created.push([dest, true]);
      const realCreated = fs.realpathSync(dest);
      const renderedFiles = buildMeshSkillFiles(locale, { skillDir: realCreated, runtimeSummary });
      writeManagedMeshFiles(dest, renderedFiles, created, false);
    } else if (!meshInstalled(dir, home)) {
      throw Error("目录中已有同名技能: " + dest);
    } else {
      const realExisting = fs.realpathSync(dest);
      const renderedFiles = buildMeshSkillFiles(locale, { skillDir: realExisting, runtimeSummary });
      writeManagedMeshFiles(realExisting, renderedFiles, null, true);
    }
    const realDest = fs.realpathSync(dest);
    for (const id of new Set(selection)) {
      const parent = targetMap.get(id);
      fs.mkdirSync(parent, { recursive: true });
      if (same(parent, path.dirname(realDest))) continue;
      const link = path.join(parent, name);
      if (stat(link)?.isSymbolicLink() && fs.existsSync(link) && same(link, realDest)) continue;
      fs.symlinkSync(realDest, link, process.platform === "win32" ? "junction" : "dir");
      created.push([link, false]);
    }
  } catch (error) {
    for (const [file, directory] of created.reverse()) {
      try {
        if (directory) fs.rmdirSync(file);
        else fs.unlinkSync(file);
      } catch {}
    }
    throw error;
  }
}

export function uninstallMesh(dir, home = os.homedir()) {
  const dest = primary(dir, home);
  const realDest = fs.existsSync(dest) ? fs.realpathSync(dest) : dest;
  if (!owned(realDest)) {
    throw Error("技能目录内容已变化: " + dest);
  }
  const targetMap = getMeshTargetMap(home);
  for (const parent of targetMap.values()) {
    const link = path.join(parent, name);
    if (stat(link)?.isSymbolicLink() && fs.existsSync(link) && same(link, realDest)) {
      fs.unlinkSync(link);
    }
  }
  removeOwnedMeshFiles(realDest);
}

export function autoSyncMesh(dir = "", home = os.homedir(), detectedEngines = new Set(), locale = "auto", runtimeSummary = null) {
  const dest = primary(dir, home);
  const linkedIds = [];
  const errors = [];
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) {
      const st = stat(dest);
      if (st?.isSymbolicLink()) fs.unlinkSync(dest);
      fs.mkdirSync(dest, { recursive: true });
      const realCreated = fs.realpathSync(dest);
      const renderedFiles = buildMeshSkillFiles(locale, { skillDir: realCreated, runtimeSummary });
      writeManagedMeshFiles(dest, renderedFiles, null, true);
    } else {
      const realExisting = fs.realpathSync(dest);
      if (owned(realExisting)) {
        const renderedFiles = buildMeshSkillFiles(locale, { skillDir: realExisting, runtimeSummary });
        writeManagedMeshFiles(realExisting, renderedFiles, null, true);
      } else {
        return { ok: false, skipped: true, linkedIds };
      }
    }

    const realDest = fs.realpathSync(dest);
    const realDestParent = path.dirname(realDest);

    const recordLinkedId = (id) => {
      if (id && !linkedIds.includes(id)) linkedIds.push(id);
    };

    const syncTargetSkillDir = (skillDir, id, { ensureDir = false, recordErrors = false } = {}) => {
      try {
        if (ensureDir) fs.mkdirSync(skillDir, { recursive: true });
        if (same(skillDir, realDestParent)) {
          recordLinkedId(id);
          return;
        }
        const link = path.join(skillDir, name);
        const linkStat = stat(link);
        if (linkStat?.isSymbolicLink()) {
          if (fs.existsSync(link) && same(link, realDest)) {
            recordLinkedId(id);
            return;
          }
          if (!fs.existsSync(link)) fs.unlinkSync(link);
          else return;
        } else if (linkStat) {
          if (owned(link)) {
            if (linkStat.isDirectory()) {
              const renderedFiles = buildMeshSkillFiles(locale, { skillDir: link, runtimeSummary });
              writeManagedMeshFiles(link, renderedFiles, null, true);
            }
            recordLinkedId(id);
          }
          return;
        }
        fs.symlinkSync(realDest, link, process.platform === "win32" ? "junction" : "dir");
        recordLinkedId(id);
      } catch (err) {
        if (recordErrors) {
          errors.push({ id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    };

    for (const entry of TOOL_CATALOG) {
      if (!entry.meshTarget) continue;
      const parentDir = resolveCatalogParentDir(entry, home);
      const skillDir = resolveCatalogSkillDir(entry, home);
      const isInstalled =
        fs.existsSync(parentDir) ||
        fs.existsSync(skillDir) ||
        Boolean(entry.engine && detectedEngines?.has?.(entry.engine));
      if (!isInstalled) continue;
      syncTargetSkillDir(skillDir, entry.id, { ensureDir: true, recordErrors: true });
    }

    try {
      const coveredDirs = new Set(
        TOOL_CATALOG.map((e) => normalizeDedupKey(resolveCatalogSkillDir(e, home)))
      );
      coveredDirs.add(normalizeDedupKey(realDestParent));
      const eco = scanAgentEcosystem({ home });
      for (const sk of eco.dynamicSkills || []) {
        if (!sk?.dir || !fs.existsSync(sk.dir)) continue;
        const dirKey = normalizeDedupKey(sk.dir);
        if (coveredDirs.has(dirKey)) continue;
        coveredDirs.add(dirKey);
        syncTargetSkillDir(sk.dir, sk.engine, { ensureDir: false, recordErrors: false });
      }
    } catch {}

    return {
      ok: true,
      primarySkillPath: realDest,
      linkedIds,
      ...(errors.length > 0 ? { errors } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      linkedIds,
      error: err instanceof Error ? err.message : String(err),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }
}

export function cleanupOwnedMeshEverywhere(dir = "", home = os.homedir()) {
  const candidateSkillDirs = new Set([
    path.resolve(dir || path.join(home, ".agents", "skills")),
    ...TOOL_CATALOG.map((entry) => resolveCatalogSkillDir(entry, home)),
  ]);
  try {
    const eco = scanAgentEcosystem({ home });
    for (const sk of eco.dynamicSkills || []) {
      if (sk?.dir) candidateSkillDirs.add(path.resolve(sk.dir));
    }
  } catch {}

  const realPrimaryCandidate = (() => {
    const p = primary(dir, home);
    try {
      return fs.existsSync(p) ? fs.realpathSync(p) : p;
    } catch {
      return p;
    }
  })();

  let removed = 0;
  const errors = [];
  for (const skillDir of candidateSkillDirs) {
    const target = path.join(skillDir, name);
    const st = stat(target);
    if (!st) continue;
    try {
      if (st.isSymbolicLink()) {
        const broken = !fs.existsSync(target);
        if (broken || same(target, realPrimaryCandidate) || owned(fs.realpathSync(target))) {
          fs.unlinkSync(target);
          removed += 1;
        }
      }
    } catch (err) {
      errors.push({ path: target, error: err instanceof Error ? err.message : String(err) });
    }
  }

  for (const skillDir of candidateSkillDirs) {
    const target = path.join(skillDir, name);
    const st = stat(target);
    if (!st || st.isSymbolicLink()) continue;
    try {
      if (owned(target)) {
        removeOwnedMeshFiles(target);
        removed += 1;
      }
    } catch (err) {
      errors.push({ path: target, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { removed, ...(errors.length > 0 ? { errors } : {}) };
}

const COMMON_SKILL_REL_DIRS = [
  [".agents", "skills"],
  [".codex", "skills"],
  [".claude", "skills"],
  [".cursor", "skills"],
  [".dsh", "skills"],
  [".gemini", "skills"],
  [".gemini", "config", "skills"],
  [".gemini", "antigravity", "skills"],
  [".windsurf", "skills"],
  [".codeium", "windsurf", "skills"],
  [".zcode", "skills"],
  [".workbuddy", "skills"],
  [".config", "opencode", "skills"],
  [".factory", "skills"],
  [".openclaw", "skills"],
  [".openclaw", "workspace", "skills"],
  [".moltbot", "skills"],
  [".clawdbot", "skills"],
  [".hermes", "skills"],
  [".moonsuite", "products", "moonclaw", "skills"],
  [".accio", "skills"],
  [".qoder", "skills"],
  [".copaw", "skills"],
  [".trae", "skills"],
  [".trae-cn", "skills"],
  [".kiro", "skills"],
  [".cline", "skills"],
  [".roo", "skills"],
  [".kilocode", "skills"],
  [".openhands", "skills"],
  [".continue", "skills"],
  [".copilot", "skills"],
  [".junie", "skills"],
];

const MANAGED_MARKER_PREFIX = "<!-- localmcp-managed:";
const KNOWN_MANAGED_SKILL_NAMES = new Set(["localmcp-mesh", "localmcp-calendar"]);
const LOCALMCP_TARGET_RE = /(?:^|[\\/])(?:localmcp-[^\\/]+|local-mcp|localmcp)(?:[\\/]|$)/i;

function normalizeDedupKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isManagedSkillDir(dirPath) {
  const st = stat(dirPath);
  if (!st?.isDirectory() || st.isSymbolicLink()) return false;
  if (owned(dirPath)) return true;
  const skillFile = path.join(dirPath, "SKILL.md");
  if (!stat(skillFile)?.isFile()) return false;
  try {
    const md = fs.readFileSync(skillFile, "utf8");
    return md.includes(MANAGED_MARKER_PREFIX);
  } catch {
    return false;
  }
}

function isManagedSkillLink(linkPath, entryName) {
  const st = stat(linkPath);
  if (!st?.isSymbolicLink()) return false;
  let rawTarget = "";
  try {
    rawTarget = fs.readlinkSync(linkPath);
  } catch {}
  if (fs.existsSync(linkPath)) {
    try {
      const realTarget = fs.realpathSync(linkPath);
      if (isManagedSkillDir(realTarget)) return true;
      if (LOCALMCP_TARGET_RE.test(realTarget)) {
        const targetMd = path.join(realTarget, "SKILL.md");
        if (!stat(targetMd)?.isFile()) return KNOWN_MANAGED_SKILL_NAMES.has(entryName);
        const md = fs.readFileSync(targetMd, "utf8");
        return md.includes(MANAGED_MARKER_PREFIX) || md.includes(LEGACY_EN_HEADER);
      }
    } catch {}
    return false;
  }
  if (KNOWN_MANAGED_SKILL_NAMES.has(entryName)) return true;
  return Boolean(rawTarget && LOCALMCP_TARGET_RE.test(rawTarget));
}

function removeSymlinkOrJunction(targetPath) {
  try {
    fs.unlinkSync(targetPath);
  } catch {
    fs.rmdirSync(targetPath);
  }
}

export function cleanupAllManagedSkillsEverywhere(primarySkillDir = "", homedir = os.homedir()) {
  const candidateMap = new Map();
  const addDir = (dirPath) => {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    const key = normalizeDedupKey(resolved);
    if (!candidateMap.has(key)) {
      candidateMap.set(key, resolved);
    }
  };

  if (primarySkillDir) {
    addDir(primarySkillDir);
  }
  for (const entry of TOOL_CATALOG) {
    addDir(resolveCatalogSkillDir(entry, homedir));
  }
  for (const rel of COMMON_SKILL_REL_DIRS) {
    addDir(path.join(homedir, ...rel));
  }
  try {
    const eco = scanAgentEcosystem({ home: homedir });
    for (const sk of eco.dynamicSkills || []) {
      if (sk?.dir) addDir(sk.dir);
    }
  } catch {}

  const candidateSkillDirs = Array.from(candidateMap.values());
  const removedPaths = [];
  const errors = [];
  const removedKeys = new Set();
  const recordRemoved = (targetPath) => {
    const key = normalizeDedupKey(targetPath);
    if (!removedKeys.has(key)) {
      removedKeys.add(key);
      removedPaths.push(targetPath);
    }
  };

  for (const skillDir of candidateSkillDirs) {
    let entries = [];
    try {
      if (!fs.existsSync(skillDir)) continue;
      entries = fs.readdirSync(skillDir);
    } catch (err) {
      errors.push({ path: skillDir, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    for (const entryName of entries) {
      const target = path.join(skillDir, entryName);
      try {
        if (isManagedSkillLink(target, entryName)) {
          removeSymlinkOrJunction(target);
          recordRemoved(target);
        }
      } catch (err) {
        errors.push({ path: target, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  for (const skillDir of candidateSkillDirs) {
    let entries = [];
    try {
      if (!fs.existsSync(skillDir)) continue;
      entries = fs.readdirSync(skillDir);
    } catch (err) {
      errors.push({ path: skillDir, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    for (const entryName of entries) {
      const target = path.join(skillDir, entryName);
      try {
        if (isManagedSkillDir(target)) {
          fs.rmSync(target, { recursive: true, force: true });
          recordRemoved(target);
        }
      } catch (err) {
        errors.push({ path: target, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  return {
    removedCount: removedPaths.length,
    removedPaths,
    ...(errors.length > 0 ? { errors } : {}),
  };
}
