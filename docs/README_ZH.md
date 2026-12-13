<div align="center">

<h1>LocalMCP · 本地智控</h1>

<p><strong>一键连通云端 Gemini / ChatGPT、多引擎智能体编排与远程工作台</strong></p>

<p>免登录加密穿透 · 多引擎跨会话编排 · 五档自适应远程工作台 · Everything / Spotlight 毫秒检索 · Cua 无焦点操控</p>

<p>
  <a href="https://localmcp.net"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="官方网站" /></a>
  <a href="https://github.com/ssesweb/local-mcp/releases/latest"><img src="badges/version.svg" alt="version" /></a>
  <img src="badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub.cn-localmcp-151412?labelColor=dfb053" alt="SkillHub.cn" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="../LICENSE"><img src="badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/ssesweb/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/ssesweb/local-mcp?style=flat&color=dfb053" alt="GitHub Stars" /></a>
</p>

<p>
  <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="README_JA.md">日本語</a> · <a href="https://localmcp.net"><strong>官网 localmcp.net</strong></a>
</p>

<p>
  <a href="https://localmcp.net">官方网站</a> · <a href="https://localmcp.net/llms.txt">AI 文档索引 (<code>llms.txt</code>)</a> · <a href="#下载">立即下载</a> · <a href="#核心能力">核心能力</a> · <a href="#快速使用">快速使用</a> · <a href="#内置工具与技能">内置工具</a> · <a href="https://skillhub.cn/skills/localmcp">SkillHub</a> · <a href="https://clawhub.ai/skills/localmcp">ClawHub</a> · <a href="https://github.com/ssesweb/local-mcp/releases/latest">版本发布</a> · <a href="https://github.com/ssesweb/local-mcp/issues">问题反馈</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-zh.webp" width="820" alt="LocalMCP 一键建立连接并复制地址演示" />
</p>
<p align="center"><sub>Step 01 · 一键建立加密隧道并复制连接地址（连接密钥默认掩码保护）</sub></p>


<br>

## 下载

> **官方网站**：[https://localmcp.net](https://localmcp.net) · **AI 文档索引**：[https://localmcp.net/llms.txt](https://localmcp.net/llms.txt)（供 AI Agent 与大模型直读）

### 桌面端（内置完整运行环境、隧道与索引组件，下载即用）

| 平台 | 类型 | 直接下载（始终最新） |
| :--- | :--- | :--- |
| Windows x64 | 安装版（MSI 一键静默安装与升级） | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | 绿色便携版（解压即用） | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon | 安装镜像（DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |

> 历史版本 / `SHA256SUMS.txt`：[GitHub Releases](https://github.com/ssesweb/local-mcp/releases/latest) · macOS 未签名：`系统设置 > 隐私与安全性 > 仍要打开`

- **Agent 自动安装**：[AGENT_SETUP.md](AGENT_SETUP.md)（自动安装 > 启动 > FRP 配置）

```text
阅读 https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md 并为当前设备（或指定 Linux 主机）自动安装与启动 LocalMCP
```

- **命令行（Node >= 24）**：[CLI_ZH.md](CLI_ZH.md)（`npm i -g localmcp-cli` > `localmcp` > `status / ui / stop`）

<br>

## 快速使用

> 完整产品介绍与最新下载见官网 [https://localmcp.net](https://localmcp.net)；也可让 AI 助手直读 [https://localmcp.net/llms.txt](https://localmcp.net/llms.txt) 获取结构化文档索引。

### 1. 启动并复制地址

`打开应用 > 点击圆环 > 复制连接地址` · 手机远程：`工作台 > 扫码`

### 2. 接入云端 AI

<details open>
<summary><strong>Gemini</strong>（自定义 > 粘贴地址 > 确认关联）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-zh.webp" width="820" alt="Gemini 网页版接入 LocalMCP 演示" />
</p>
</details>

<details>
<summary><strong>ChatGPT</strong>（插件 > 添加自定义 MCP > 无需身份验证）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-zh.webp" width="820" alt="ChatGPT 网页版接入 LocalMCP 演示" />
</p>
</details>

### 3. 对话中实时调用

`输入 @LocalMCP > 读取状态 / 检索文件 / 执行命令`（关闭窗口自动托盘常驻）

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-zh.webp" width="820" alt="Gemini 对话中 @LocalMCP 实时调用本机演示" />
</p>

<details>
<summary><strong>实用须知（连接密钥安全 · 关窗省内存 · 固定专属网址 · 预设指令与置顶技能）</strong></summary>
<br>

- **连接地址只给自己用**：默认分配随机临时加密地址（断开即失效）且仅开放已勾选的文件夹；带 `secret-key` 的地址等同本机钥匙，请勿发给他人或群聊，点「随机」换新密钥即可让旧链接立即作废。
- **直接关窗口不断连、更省内存**：连上后点击右上角 `×` 只是收进系统托盘轻量运行，会自动释放前端界面内存并保持连接在线。
- **绑定专属网址免重填**：绑定 Cloudflare 域名，或在「通用设置 → 自定义 FRP」一键复制提示词交给本地 AI Agent 自动部署后，重启电脑网址也不变，网页 AI 绑一次长期有效。
- **预设默认规矩与常用技能**：在 `05 引导` 关联全局 `AGENTS.md`，在 `06 技能` 将最多 10 个常用技能点图钉置顶，云端 AI 每次连上都会自动优先读取。

</details>

<br>

## 核心能力

### 多引擎跨会话编排
统一纳管本机 **Antigravity**、**Codex**、**Claude Code**、**ZCode**、**OpenCode**、**DSH**、**WorkBuddy** 等多引擎会话，在同一控制面完成发现、调度与协作。
- **跨会话派活与结果回执**：通过 `agent_dispatch` 向不同引擎或工作区指派任务，并由 `agent_result` / `agent_notify` 回收结构化结果与状态通知。
- **全局额度与可用性观测**：集中呈现各引擎的就绪状态、鉴权健康度与实时配额消耗，跨工具协同更从容。

### 远程工作台
针对手机、平板与桌面端五档断点自适应设计的网页控制台（`/remote/chat`），本机直连或经加密隧道均可随时接管。
- **毫秒级会话检索与文件协作**：跨引擎会话毫秒过滤，支持工程目录浏览、在线文件预览与轻量编辑。
- **多媒体流式预览与在线终端**：内置 WebP 图像自适应转码、音视频 HTTP `206` 分片流式播放，以及可交互在线终端。
- **移动端一键接入**：在桌面端「工作台」扫码即可携带鉴权直达远程工作台，随时随地查看进度或下发指令。

<br>

## 内置工具与技能

按运行平台自动精简暴露，同时注入 `GUIDE.md` 规则与本机技能索引（同步 `~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`，随语言切换中/英/日文档）。

<details>
<summary><strong>查看全部内置工具与技能清单</strong></summary>

<br>

| 类别 | 工具 / 技能 | 说明 |
| :--- | :--- | :--- |
| 文件与检索 | `list_directory` | 列出授权目录文件 |
| 文件与检索 | `read_file` | 读取文件内容 |
| 文件与检索 | `write_file` | 创建或覆盖写入文件 |
| 文件与检索 | `edit_file` | 按片段精准替换文本 |
| 文件与检索 | `apply_patch` | 应用多文件补丁 |
| 文件与检索 | `transfer_file` | 跨端传输文件 |
| 文件与检索 | `search_files` | Windows Everything IPC / macOS Spotlight 毫秒检索 |
| 终端与端口 | `computer_status` | 查看本机系统与运行状态 |
| 终端与端口 | `code_diagnostics` | 获取代码诊断与报错信息 |
| 终端与端口 | `run_shell` / `run_powershell` / `run_command` | 受控执行终端命令 |
| 终端与端口 | `expose_port` | 免 SSH 复用当前隧道透出本地端口或反向预览 |
| 终端与端口 | `localmcp_info` | 信息自检、调用统计、脱敏上报、原地重载与静默升级 |
| 无焦点操控 | `desktop_inspect` | 后台读取无障碍 UI 树（不抢焦点） |
| 无焦点操控 | `desktop_act` | 后台点按 / 输入与键鼠兜底 |
| 无焦点操控 | `take_screenshot` | 截取屏幕或窗口画面 |
| 无焦点操控 | `open_target` | 打开本地文件、应用或 URL |
| 无焦点操控 | `run_applescript` | macOS 原生 AppleScript 控制 |
| 多智能体 | `agent_list` / `agent_project` / `agent_register` | 发现智能体、跨引擎建项纳管与注册身份 |
| 多智能体 | `agent_dispatch` / `agent_result` / `agent_notify` | 跨会话派发任务、预览深链、取回执与通知 |
| 内置技能包 | `localmcp-mesh` | 多智能体协同技能包 |
| 内置技能包 | `localmcp-calendar` | Windows / macOS 本地日程提醒技能包 |

</details>

<br>

## 关于与联系

由 **Tong Li（QuietPhoenix）** 独立设计与维护。工具本体持续开源；如需 MCP / Agent 工具链定制开发、企业私有化接入、桌面与浏览器自动化方案，或有技术交流与团队机会，欢迎联系：

- **微信交流群**：下方扫码直接进群（如遇群满或二维码过期，请加微信 `Quiet_Phoenix` 备注 `LocalMCP` 拉群）
- **QQ 交流群**：`801123215`
- **作者微信**：`Quiet_Phoenix`（备注 `LocalMCP` 拉群 / 合作交流）
- **X (Twitter)**：[@sses_alain](https://x.com/sses_alain)
- **邮箱**：`tongfeng5861#foxmail.com`（请将 `#` 替换为 `@`）
- **个人博客**：[www.quietphoenix.top](https://www.quietphoenix.top)
- **GitHub**：[@ssesweb](https://github.com/ssesweb)
- **友链社区**：[LINUX DO](https://linux.do) — 新的理想型开发者社区

<table>
  <tr>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="160" alt="LocalMCP 微信交流群二维码" /><br />
      <sub>微信交流群（LocalMCP）</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="160" alt="本地智控 QQ 交流群二维码 (801123215)" /><br />
      <sub>QQ 交流群（801123215）</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="160" alt="作者微信二维码 (Quiet_Phoenix，备注 LocalMCP 拉群)" /><br />
      <sub>作者微信（满员/过期兜底）</sub>
    </td>
  </tr>
</table>

<br>

## Star History

<a href="https://www.star-history.com/#ssesweb/local-mcp&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=ssesweb/local-mcp&type=Date" />
 </picture>
</a>

<br>

## 安全与许可

带 `secret-key` 的连接地址等同本机控制权限，仅限本人可信客户端使用。

本项目采用 [Apache License 2.0](../LICENSE) 开源（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)）。根据协议第 4(d) 条，任何分发或衍生作品均需保留根目录 [NOTICE](../NOTICE) 署名文件；内置二进制与第三方依赖声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

欢迎技术交流、企业集成合作与 **AI / Agent 工程方向全职团队机会**，可直接通过上方邮箱或微信联系作者。
