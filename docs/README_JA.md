<div align="center">

<h1>LocalMCP</h1>

<p><strong>クラウド版 Gemini・ChatGPT、マルチエンジン協調、リモートワークベンチをひとつにつなぐ</strong></p>

<p>ログイン不要トンネル · マルチエンジンセッション協調 · 5段階レスポンシブ リモートワークベンチ · ミリ秒ファイル検索 · Cua 背景デスクトップ操作</p>

<p>
  <a href="https://localmcp.net"><img src="https://img.shields.io/badge/Website-localmcp.net-dfb053?labelColor=151412" alt="公式サイト" /></a>
  <a href="https://github.com/ssesweb/local-mcp/releases/latest"><img src="badges/version.svg" alt="version" /></a>
  <img src="badges/platform.svg" alt="platform" />
  <a href="https://www.npmjs.com/package/localmcp-cli"><img src="https://img.shields.io/npm/v/localmcp-cli?label=npx%20localmcp-cli" alt="npx localmcp-cli" /></a>
  <a href="https://skillhub.cn/skills/localmcp"><img src="https://img.shields.io/badge/SkillHub-localmcp-151412?labelColor=dfb053" alt="SkillHub" /></a>
  <a href="https://clawhub.ai/skills/localmcp"><img src="https://img.shields.io/badge/ClawHub-localmcp-151412" alt="ClawHub" /></a>
  <a href="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml"><img src="https://github.com/ssesweb/local-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="../LICENSE"><img src="badges/license.svg" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/ssesweb/local-mcp/stargazers"><img src="https://img.shields.io/github/stars/ssesweb/local-mcp?style=flat&color=dfb053" alt="GitHub Stars" /></a>
</p>

<p>
  <a href="../README.md">English</a> · <a href="README_ZH.md">简体中文</a> · <strong>日本語</strong> · <a href="https://localmcp.net"><strong>公式サイト localmcp.net</strong></a>
</p>

<p>
  <a href="https://localmcp.net">公式サイト</a> · <a href="https://localmcp.net/llms.txt">AI ドキュメント索引 (<code>llms.txt</code>)</a> · <a href="#ダウンロード">ダウンロード</a> · <a href="#コア機能">コア機能</a> · <a href="#使い方">使い方</a> · <a href="#内蔵ツールとスキル">内蔵ツール</a> · <a href="https://skillhub.cn/skills/localmcp">SkillHub</a> · <a href="https://clawhub.ai/skills/localmcp">ClawHub</a> · <a href="https://github.com/ssesweb/local-mcp/releases/latest">リリース一覧</a> · <a href="https://github.com/ssesweb/local-mcp/issues">不具合報告</a>
</p>

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step1-ja.webp" width="820" alt="LocalMCP ワンクリック接続と URL コピーのデモ" />
</p>
<p align="center"><sub>Step 01 · ワンクリックでスマートトンネル接続＆URL コピー（シークレットキーは標準でマスク保護）</sub></p>


<br>

## ダウンロード

> **公式サイト**：[https://localmcp.net](https://localmcp.net) · **AI ドキュメント索引**：[https://localmcp.net/llms.txt](https://localmcp.net/llms.txt)（AI エージェント・LLM 向け）

### デスクトップ版（ランタイム・トンネル・検索エンジン同梱）

| OS | 種類 | 直接ダウンロード（常に最新版） |
| :--- | :--- | :--- |
| Windows x64 | インストーラー版（MSI サイレント更新対応） | [LocalMCP-win-x64.msi](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64.msi) |
| Windows x64 | ポータブル版（ZIP） | [LocalMCP-win-x64-portable.zip](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-win-x64-portable.zip) |
| macOS Apple Silicon | ディスクイメージ（DMG） | [LocalMCP-mac-arm64.dmg](https://github.com/ssesweb/local-mcp/releases/latest/download/LocalMCP-mac-arm64.dmg) |

> 過去版 / `SHA256SUMS.txt`：[GitHub Releases](https://github.com/ssesweb/local-mcp/releases/latest) · macOS 未署名：`システム設定 > プライバシーとセキュリティ > このまま開く`

- **Agent 自動導入**：[AGENT_SETUP.md](AGENT_SETUP.md)（導入 > 起動 > FRP 設定）

```text
https://raw.githubusercontent.com/ssesweb/local-mcp/main/docs/AGENT_SETUP.md を読み込み、この端末（または指定の Linux ホスト）へ LocalMCP を自動導入・起動してください
```

- **CLI（Node >= 24）**：[CLI_JA.md](CLI_JA.md)（`npm i -g localmcp-cli` > `localmcp` > `status / ui / stop`）

<br>

## 使い方

> 製品概要と最新ダウンロードは公式サイト [https://localmcp.net](https://localmcp.net) を参照してください。AI アシスタントには [https://localmcp.net/llms.txt](https://localmcp.net/llms.txt) を読み込ませると構造化ドキュメント索引を利用できます。

### 1. 起動して URL をコピー

`アプリ起動 > 中央リング > URL コピー` · モバイル：`ワークベンチ > QR 読取`

### 2. クラウド AI に連携

<details open>
<summary><strong>Gemini</strong>（カスタマイズ > URL 貼付 > 連携確定）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-gemini-ja.webp" width="820" alt="Gemini Web での LocalMCP 連携デモ" />
</p>
</details>

<details>
<summary><strong>ChatGPT</strong>（プラグイン > カスタム MCP 追加 > 認証なし）</summary>
<br>
<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step2-chatgpt-ja.webp" width="820" alt="ChatGPT Web での LocalMCP 連携デモ" />
</p>
</details>

### 3. チャットでリアルタイム操作

`@LocalMCP 入力 > 状態確認 / ファイル検索 / コマンド実行`（閉じるとトレイ常駐）

<p align="center">
  <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/demos/step3-live-ja.webp" width="820" alt="Gemini チャットで @LocalMCP を実行するデモ" />
</p>

<details>
<summary><strong>活用のポイント（URL の秘密保持 · ウィンドウを閉じて省メモリ常駐 · 固定 URL · AGENTS.md と常用スキル固定）</strong></summary>
<br>

- **接続 URL は自分専用に保管**：標準の一時暗号化 URL は切断すると失効し許可フォルダのみを公開しますが、`secret-key` を含む URL は端末の鍵と同等です。第三者へ共有せず、万一漏洩した際は「ランダム」でキーを更新すれば旧 URL を即座に無効化できます。
- **ウィンドウを閉じて省メモリ常駐**：接続中に右上の `×` を閉じても切断されず、UI メモリを自動解放してシステムトレイで軽量動作を続けます。
- **専用 URL を固定して再登録不要に**：Cloudflare ドメイン連携、または「設定 → カスタム FRP」の Agent 自動設定指示を使えば、再起動後も同じ URL で接続できます。
- **標準ルールと常用スキルを優先同期**：`05 ガイド` で `AGENTS.md` を関連付け、`06 スキル` で最大 10 個の常用スキルをピン留めすると、接続時にクラウド AI へ優先共有されます。

</details>

<br>

## コア機能

### マルチエンジン・クロスセッション協調
**Antigravity**、**Codex**、**Claude Code**、**ZCode**、**OpenCode**、**DSH**、**WorkBuddy** などローカルの多様な AI コーディングセッションを単一コントロールプレーンで統合検出・制御します。
- **セッション間のタスク指示と結果回収**：`agent_dispatch` で別エンジンやワークスペースへ作業を委譲し、`agent_result` / `agent_notify` で構造化された完了結果と通知を受け取れます。
- **グローバルクォータ＆稼働監視**：各エンジンの利用可否、認証状態、リアルタイムのクォータ残量を一覧で把握できます。

### リモートワークベンチ
スマートフォン・タブレット・デスクトップ向けの 5 段階レスポンシブ Web ワークベンチ（`/remote/chat`）。ローカル環境からも暗号化トンネル経由でもシームレスに操作できます。
- **ミリ秒セッション検索＆ファイル編集**：横断的なセッション高速検索に加え、ブラウザ上でファイル閲覧・編集が可能です。
- **メディアストリーミング＆Web ターミナル**：WebP 画像最適化プレビュー、HTTP `206` レンジ対応の動画・音声ストリーミング、対話型オンラインターミナルを標準搭載。
- **モバイルワンタップ接続**：デスクトップ版の「ワークベンチ」から QR コードを読み取るだけで、認証済みのリモートワークベンチへ即座にアクセスできます。

<br>

## 内蔵ツールとスキル

OS に応じて必要なツールのみを自動公開し、`GUIDE.md` ルールと多言語ローカルスキル（`~/.agents` / `~/.codex` / `~/.claude` / `~/.cursor` / `~/.dsh`）を自動同期します。

<details>
<summary><strong>内蔵ツール・スキル一覧を見る</strong></summary>

<br>

| カテゴリ | ツール / スキル | 説明 |
| :--- | :--- | :--- |
| ファイル・検索 | `list_directory` | 許可フォルダ内の一覧を取得 |
| ファイル・検索 | `read_file` | ファイル内容を読み取り |
| ファイル・検索 | `write_file` | ファイルの新規作成・上書き |
| ファイル・検索 | `edit_file` | 指定箇所の部分置換 |
| ファイル・検索 | `apply_patch` | 複数ファイルへのパッチ適用 |
| ファイル・検索 | `transfer_file` | 端末間のファイル転送 |
| ファイル・検索 | `search_files` | Windows Everything IPC / macOS Spotlight による高速検索 |
| シェル・中継 | `computer_status` | 端末状態と稼働情報の取得 |
| シェル・中継 | `code_diagnostics` | コード診断・エラー情報の取得 |
| シェル・中継 | `run_shell` / `run_powershell` / `run_command` | 制御付きコマンド実行 |
| シェル・中継 | `expose_port` | SSH 不要のローカルポート＆逆中継プレビュー |
| シェル・中継 | `localmcp_info` | メタデータ・利用統計・診断報告・熱再読込・サイレント更新 |
| 背景操作 | `desktop_inspect` | フォーカスを奪わずに UI ツリーを読み取り |
| 背景操作 | `desktop_act` | 背景クリック・入力およびポインタ補完 |
| 背景操作 | `take_screenshot` | 画面・ウィンドウのスクリーンショット取得 |
| 背景操作 | `open_target` | ローカルファイル・アプリ・URL を開く |
| 背景操作 | `run_applescript` | macOS ネイティブ AppleScript 操作 |
| マルチエージェント | `agent_list` / `agent_project` / `agent_register` | セッション検出・プロジェクト作成・エージェント登録 |
| マルチエージェント | `agent_dispatch` / `agent_result` / `agent_notify` | セッション間指示・プレビューURL・結果取得・通知 |
| スキルパック | `localmcp-mesh` | マルチエージェント協調スキルパック |
| スキルパック | `localmcp-calendar` | ローカル予定・リマインダースキルパック（Windows + macOS） |

</details>

<br>

## コミュニティ

- **X (Twitter)**: [@sses_alain](https://x.com/sses_alain) — 最新アップデート・フィードバック
- **GitHub Issues**: [github.com/ssesweb/local-mcp/issues](https://github.com/ssesweb/local-mcp/issues) — 不具合報告・機能要望
- **LINUX DO**: [linux.do](https://linux.do) — 開発者・AI ビルダー向けのコミュニティ

<details>
<summary>WeChat グループ（LocalMCP）＆ QQ グループ（<code>801123215</code>）QR コード</summary>
<br>
<table>
  <tr>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-group-qr.webp" width="156" alt="LocalMCP WeChat Group QR" /><br />
      <sub>WeChat グループ (LocalMCP)</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/qq-group-qr.webp" width="156" alt="LocalMCP QQ Group QR (801123215)" /><br />
      <sub>QQ グループ (801123215)</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/ssesweb/local-mcp/assets/community/wechat-qr.webp" width="156" alt="Author WeChat QR (Quiet_Phoenix)" /><br />
      <sub>開発者 WeChat (Quiet_Phoenix)</sub>
    </td>
  </tr>
</table>
</details>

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

## ライセンスと連絡先

`secret-key` を含む接続 URL は端末の操作権限に直結するため、ご自身の信頼できるクライアントのみで使用してください。

本プロジェクトは [Apache License 2.0](../LICENSE) の下で公開されています（Copyright © 2026 Tong Li / [@ssesweb](https://github.com/ssesweb)）。ライセンス第 4(d) 項に従い、再配布および派生物には [NOTICE](../NOTICE) 帰属ファイルを保持してください。同梱バイナリおよび依存ライブラリの表記は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

**Tong Li（QuietPhoenix）** による個人設計・メンテナンスです。**AI / Agent エンジニアリング関連の採用・チーム参画**や技術相談は、X [@sses_alain](https://x.com/sses_alain)、`tongfeng5861#foxmail.com`（`#` を `@` に置換）、または [www.quietphoenix.top](https://www.quietphoenix.top) までお気軽にご連絡ください。
