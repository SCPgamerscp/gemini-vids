# Gemini × Google Vids — HTTPS MCP Server & Auto-Edit Studio

[GTAI-1/vids-mcp](https://github.com/GTAI-1/vids-mcp) を **HTTPS Streamable HTTP MCP サーバー（Google Connected Apps OAuth 2.1 完全準拠）** と **Webダッシュボード** でラップし、**ローカルPC不要**で **Gemini Webアプリ / スマホ版Geminiアプリ** から Google Vids の自動編集を行えるようにするプロジェクトです。

## 主な特徴

- **HTTPS URL タイプの MCP サーバー (`/mcp`)**
  - Gemini Webアプリ・スマホアプリの「カスタムアプリを追加（Connected Apps）」標準仕様である **Streamable HTTP + OAuth 2.1（PKCE S256 / Dynamic Client Registration / Persistent Refresh Token / RFC 7009 Revoke）** に完全準拠。
  - DCR（URL入力のみ）に加え、ダッシュボードから **Gemini 用 Client ID / Client Secret を手動発行**するフォールバックやトークン失効・クライアント削除にも対応。
  - Google 公式ガイド準拠の **MCP ツールアノテーション**（参照系に `readOnlyHint: true`、枠消費・編集系に `destructiveHint: true` / `openWorldHint: true`）を全ツールに付与。
- **ローカル環境なしでWebから完結**
  - `Dockerfile` 内に **Chromium + FFmpeg + Xvfb + noVNC + `cloudflared` + `GTAI-1/vids-mcp`（自動クローン＆ビルド）** をすべて同梱。
  - **GitHub Codespaces / Render / Railway / Fly.io** のいずれかからブラウザだけで起動でき、ダッシュボード内の **リモートChrome画面（noVNC）** からスマホ・ブラウザのまま Google アカウントにログインできます。
- **外部公開・OAuth 2.1 自己診断 & リアルタイム受信ログ**
  - ダッシュボードからワンタップで Cookie なしの外部到達性（Codespaces の Private ポート検知含む）・`HEAD /mcp` 401 チャレンジ・`/.well-known/*` Discovery を検証でき、Gemini からの受信リクエスト履歴もリアルタイムに確認できます。
  - Codespaces のプロキシ干渉を避けたい場合は、ダッシュボードから **1クリックで Cloudflare HTTPS トンネル（`https://*.trycloudflare.com/mcp`）** を起動可能（同じ標準 HTTPS Streamable HTTP MCP のまま接続できます）。
- **承認制の自動編集ワークフロー（枠消費前に確認）**
  1. Gemini が `vids_status` / `vids_plan` でログイン状態と月間AI枠を確認
  2. `vids_propose_edit_plan` で構成案・台本・消費枠見積もり・編集ステップを登録（この時点ではAI枠を消費しません）
  3. ユーザーが Gemini チャットで「OK」と返すか、Webダッシュボードで **「承認して自動編集を開始」** をタップ
  4. `vids_approve_and_execute_plan` が複数ステップ（クリップ生成 → `vids_wait` 自動待機 → アバター/ナレーション → ワイプ配置/BGMダッキング → 字幕 → MP4書き出し）を一気通貫で自動実行
- **動画テンプレート / プリセット（5種類）**
  - ワイプ付き解説動画 (16:9) / ショート動画 (9:16) / プロダクト紹介動画 / シネマティック連続カット / 省枠ナレーション解説。

---

## アーキテクチャ

```mermaid
flowchart LR
  G["Gemini アプリ\n(Web / スマホ)"] -- "HTTPS POST/HEAD /mcp\n(OAuth 2.1 + Streamable HTTP)" --> S["gemini-vids サーバー\n(Express + OAuth 2.1 + 自己診断 + オーケストレーター)"]
  U["スマホ / PC ブラウザ"] -- "HTTPS Web Dashboard\n& /vnc リモートログイン" --> S
  S -- "MCP stdio ブリッジ" --> V["GTAI-1/vids-mcp"]
  V -- "Playwright CDP" --> C["クラウド内 Chromium\n(Xvfb + noVNC)"]
  C -- "自動操作" --> GV["Google Vids"]
```

---

## ローカル環境なしでWebから起動する方法

### 方法 A: GitHub Codespaces（ブラウザだけで即起動）

1. GitHub のこのリポジトリ画面で **Code → Codespaces → Create codespace on main** をクリック。
2. 起動後、**ポート `8080` の公開設定（Visibility）を必ず `Public` に変更**してください（VS Code 下部の **Ports タブ → 8080 を右クリック → Port Visibility → Public**、またはダッシュボードの **「ポート 8080 を Public に設定」** ボタン）。
3. 発行された `https://<codespace>-8080.app.github.dev` を開きます（デフォルトの `ADMIN_PASSCODE` は `gemini-vids`）。
4. ダッシュボードの **「通常 URL を自己診断」** を押し、全項目が ✅ になっていることを確認してください。
   - もし Codespaces のプロキシ干渉が起きる場合は、同じ画面の **「Cloudflare HTTPS トンネルを起動」** を押すと、`https://*.trycloudflare.com/mcp` の標準 HTTPS MCP URL が即座に発行されます。
5. 既存の Codespace を最新コードへ更新する場合は、ターミナルで以下を実行するだけで再ビルド不要で最新反映できます：
   ```bash
   git pull origin main
   npm run codespace:start
   ```

### 方法 B: Render（常時稼働・永続ディスク対応）

1. このリポジトリを自分の GitHub にフォークまたは選択し、[Render](https://render.com/) で **New → Blueprint** を選びます。
2. リポジトリ内の `render.yaml` が自動認識されます。
3. 自動生成された環境変数 `ADMIN_PASSCODE` を確認（または任意のパスコードに変更）してデプロイします。

### 方法 C: Railway / Fly.io

- **Railway**: New Project → Deploy from GitHub repo（`railway.json` と `Dockerfile` を自動検出）。環境変数 `ADMIN_PASSCODE` を設定し、`/data` に Volume をマウントします。
- **Fly.io**:
  ```bash
  fly launch --no-deploy
  fly volumes create gemini_vids_data --region nrt --size 10
  fly secrets set ADMIN_PASSCODE="あなたの安全なパスコード"
  fly deploy
  ```

---

## セットアップ & Geminiアプリへの接続手順

### ステップ 1: Webダッシュボードから Google Vids にログイン

1. デプロイした URL（`https://<your-host>/`）をスマホまたはPCのブラウザで開き、`ADMIN_PASSCODE` でログインします。
2. **「1. 接続 & ログイン」** タブで **「Chromeを起動」** → **「リモートブラウザを開く」** を押します。
3. 画面内に表示されたクラウド上の Chrome で Google アカウントにログインし、Google Vids が開けることを確認します（セッションは `/data/chrome-profile` に保存されます）。
4. **「Vids状態を確認」** を押してログイン済みになっていることを確認します。

### ステップ 2: Geminiアプリに HTTPS MCP URL を登録

1. ダッシュボード上部で **「自己診断」** がすべて ✅ であることを確認し、**HTTPS MCP URL**（例: `https://<your-host>/mcp` または Cloudflare トンネル URL `https://*.trycloudflare.com/mcp`）をコピーします。
2. PCまたはスマホのブラウザで **[gemini.google.com](https://gemini.google.com)** を開きます。
3. 左メニューの **設定 → 連携アプリ（Connected Apps）**（または **カスタマイズ → コネクタ**）を開き、カスタムアプリの **「カスタムアプリを追加（+ Custom）」** を選択します。
4. コピーした `https://<your-host>/mcp` を貼り付けて「次へ」を押します（OAuth 2.1 Dynamic Client Registration により自動設定されます）。
   - 詳細設定で手動クライアントを使いたい場合は、ダッシュボードの **「OAuth 2.1 クライアント管理」** から発行した `Client ID` / `Client Secret` を入力してください。
5. 認可画面が表示されたら `ADMIN_PASSCODE` を入力して **「接続を許可」** を押します。
6. 一度接続すれば、**スマホ版 Gemini アプリ** からもそのまま利用できます！

---

## トラブルシューティング

### 「この MCP サーバーでは、Gemini がサポートしていない認証方法が使用されています。Gemini では、サーバー接続に標準の OAuth が必要です。」と出る場合

1. **GitHub Codespaces のポート 8080 が Private のままになっている（最も多い原因）**
   - 自分のブラウザは GitHub にログイン済みなのでダッシュボードが開けますが、Gemini のサーバーからアクセスすると GitHub のログイン画面へリダイレクト（`302`）されてこのエラーになります。
   - **対処**: ダッシュボードの **「外部公開 & OAuth 2.1 自己診断」** を押してください。Private 判定が出たら Ports タブで `8080` を **Public** に切り替えるか、**「Cloudflare HTTPS トンネルを起動」** で発行される `https://*.trycloudflare.com/mcp` を Gemini へ登録してください。
2. **`AUTH_MODE` が `oauth` 以外になっている**
   - Gemini アプリは標準 OAuth 2.1 が必須です。環境変数 `AUTH_MODE=oauth` を確認してください。
3. **URL 末尾に `/mcp` が抜けている**
   - ルート URL（`https://<host>/`）ではなく、必ず `https://<host>/mcp` を登録してください。
4. **Gemini から実際にリクエストが届いているか確認したい**
   - ダッシュボード **「3. ログ & スクショ」→「OAuth / MCP 受信リクエストログ」** を開いた状態で Gemini の「次へ」を押すと、`HEAD /mcp (401)` → `GET /.well-known/oauth-protected-resource/mcp (200)` → `GET /.well-known/oauth-authorization-server (200)` → `POST /oauth/register (201)` の流れをリアルタイムで追跡できます。

---

## 追加されているオーケストレーション用 MCP ツール

`GTAI-1/vids-mcp` の全ツール（`vids_status`, `vids_plan`, `vids_generate_clip`, `vids_extend_clip`, `vids_avatar`, `vids_voiceover`, `vids_music`, `vids_corner_presenter`, `vids_captions`, `vids_export` 等）に加え、以下のツールを提供します。

| ツール名 | 役割 |
|---|---|
| `vids_list_templates` | 5種類の動画テンプレート／プリセットと消費枠目安を取得 |
| `vids_propose_edit_plan` | AI枠を消費せずに編集プラン・台本・実行ステップを承認待ちで登録 |
| `vids_approve_and_execute_plan` | ユーザー承認後にプランの全ステップを自動実行（`vids_wait` 自動待機＆スクショ撮影付き） |
| `vids_get_edit_plan_status` | 実行中プランのリアルタイム進捗・スクショ・書き出しMP4リンクを取得 |
| `vids_cancel_edit_plan` | 承認待ち／実行中プランをキャンセル |
| `vids_dashboard_info` | ダッシュボードURL・リモートChromeログインURL・直近の出力ファイルを取得 |

---

## 環境変数

| 変数名 | デフォルト | 説明 |
|---|---|---|
| `PORT` | `8080` | 待ち受けポート |
| `PUBLIC_BASE_URL` | 自動検出 | 外部公開 HTTPS URL（リバースプロキシ配下で明示したい場合に指定） |
| `AUTH_MODE` | `oauth` | `oauth`（Gemini必須 OAuth 2.1 + DCR）/ `token`（Bearerトークン）/ `none`（ローカルテスト用） |
| `ADMIN_PASSCODE` | `gemini-vids` | OAuth認可画面・Webダッシュボードのログインパスコード（必ず変更してください） |
| `MCP_API_TOKEN` | (空) | `AUTH_MODE=token` 時の静的トークン（`oauth` モードでも併用可） |
| `DATA_DIR` | `./data` | Chromeプロファイル・OAuth情報・プラン・スクショ・書き出し動画の保存先 |
| `VIDS_MCP_DIR` | `./vendor/vids-mcp` | `GTAI-1/vids-mcp` の配置先（未存在時は自動クローン＆ビルド） |
| `AUTO_SETUP_VIDS_MCP` | `true` | 起動時に `vids-mcp` が無ければ自動セットアップする |
| `ENABLE_CLOUDFLARE_TUNNEL` | `false` | `true` にすると起動時に Cloudflare HTTPS トンネルを自動起動 |
| `CLOUDFLARE_TUNNEL_TOKEN` | (空) | 固定ドメインの Cloudflare Named Tunnel を使う場合のトークン |
| `CLOUDFLARE_TUNNEL_URL` | (空) | Named Tunnel の公開ベース URL（例: `https://vids-mcp.example.com`） |

---

## ローカル開発・テストコマンド

```bash
npm run setup        # 依存インストール + GTAI-1/vids-mcp 自動クローン&ビルド + 本体のビルド
npm run dev          # 開発サーバー起動 (http://localhost:8080)
npm test             # OAuth 2.1 + Streamable HTTP MCP + 診断 + 承認プランの自動テスト
```

## 注意事項

- 本プロジェクトは [GTAI-1/vids-mcp](https://github.com/GTAI-1/vids-mcp) を利用して Google Vids の Web UI を操作します。Google 側の仕様変更により一部ボタン操作が動かなくなる場合は `npm run setup:vids -- --update` で最新の `vids-mcp` に更新してください。
- Google アカウントの利用規約および生成AI動画のAIラベル表記ガイドラインに従ってご利用ください。
