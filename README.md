# Gemini × Google Vids — HTTPS MCP Server & Auto-Edit Studio

[GTAI-1/vids-mcp](https://github.com/GTAI-1/vids-mcp) を **HTTPS Streamable HTTP MCP サーバー（OAuth 2.1 + PKCE + DCR 対応）** と **Webダッシュボード** でラップし、**ローカルPC不要**で **Gemini Webアプリ / スマホ版Geminiアプリ** から Google Vids の自動編集を行えるようにするプロジェクトです。

## 主な特徴

- **HTTPS URL タイプの MCP サーバー (`/mcp`)**
  - Gemini Webアプリ・スマホアプリの「カスタムアプリを追加（Connected Apps）」標準仕様である **Streamable HTTP + OAuth 2.1（PKCE / Dynamic Client Registration）** に完全対応。
  - テスト用に `AUTH_MODE=token`（静的Bearerトークン）や `AUTH_MODE=none`（認証なし）への切り替えも可能。
- **ローカル環境なしでWebから完結**
  - `Dockerfile` 内に **Chromium + FFmpeg + Xvfb + noVNC + `GTAI-1/vids-mcp`（自動クローン＆ビルド）** をすべて同梱。
  - **Render / Railway / Fly.io / GitHub Codespaces** のいずれかからブラウザだけでデプロイでき、ダッシュボード内の **リモートChrome画面（noVNC）** からスマホ・ブラウザのまま Google アカウントにログインできます。
- **承認制の自動編集ワークフロー（枠消費前に確認）**
  1. Gemini が `vids_status` / `vids_plan` でログイン状態と月間AI枠を確認
  2. `vids_propose_edit_plan` で構成案・台本・消費枠見積もり・編集ステップを登録（この時点ではAI枠を消費しません）
  3. ユーザーが Gemini チャットで「OK」と返すか、Webダッシュボードで **「承認して自動編集を開始」** をタップ
  4. `vids_approve_and_execute_plan` が複数ステップ（クリップ生成 → `vids_wait` 自動待機 → アバター/ナレーション → ワイプ配置/BGMダッキング → 字幕 → MP4書き出し）を一気通貫で自動実行
- **リアルタイム可視化ダッシュボード (`/`)**
  - SSE によるツール実行ログのリアルタイム表示、ステップ進行バー、Vids 編集画面のスクリーンショット自動収集＆ワンタップ撮影、書き出し MP4/GIF ダウンロード。
- **動画テンプレート / プリセット（5種類）**
  - ワイプ付き解説動画 (16:9) / ショート動画 (9:16) / プロダクト紹介動画 / シネマティック連続カット / 省枠ナレーション解説。ワンタップで Gemini 用プロンプトをコピーできます。

---

## アーキテクチャ

```mermaid
flowchart LR
  G["Gemini アプリ\n(Web / スマホ)"] -- "HTTPS POST /mcp\n(OAuth 2.1 + Streamable HTTP)" --> S["gemini-vids サーバー\n(Express + OAuth + オーケストレーター)"]
  U["スマホ / PC ブラウザ"] -- "HTTPS Web Dashboard\n& /vnc リモートログイン" --> S
  S -- "MCP stdio ブリッジ" --> V["GTAI-1/vids-mcp"]
  V -- "Playwright CDP" --> C["クラウド内 Chromium\n(Xvfb + noVNC)"]
  C -- "自動操作" --> GV["Google Vids"]
```

---

## ローカル環境なしでWebから起動する方法

以下のいずれかを選ぶだけで HTTPS URL が発行され、手元にPCがなくても動かせます。

### 方法 A: Render（おすすめ・永続ディスク対応）

1. このリポジトリを自分の GitHub にフォークまたは選択し、[Render](https://render.com/) で **New → Blueprint** を選びます。
2. リポジトリ内の `render.yaml` が自動認識されます。
3. 自動生成された環境変数 `ADMIN_PASSCODE` の値を確認（または任意のパスコードに変更）してデプロイします。
4. 発行された `https://<your-app>.onrender.com` をブラウザで開きます。

### 方法 B: Railway / Fly.io

- **Railway**: New Project → Deploy from GitHub repo（`railway.json` と `Dockerfile` を自動検出）。環境変数 `ADMIN_PASSCODE` を設定し、`/data` に Volume をマウントします。
- **Fly.io**:
  ```bash
  fly launch --no-deploy
  fly volumes create gemini_vids_data --region nrt --size 10
  fly secrets set ADMIN_PASSCODE="あなたの安全なパスコード"
  fly deploy
  ```

### 方法 C: GitHub Codespaces（ブラウザだけで即起動）

1. GitHub のこのリポジトリ画面で **Code → Codespaces → Create codespace on main** をクリック。
2. 起動後、ポート `8080` の公開設定（Visibility）を **Public** に変更すると `https://<codespace>-8080.app.github.dev` が発行されます。
3. デフォルトの `ADMIN_PASSCODE` は `gemini-vids` です（環境変数で変更推奨）。

---

## セットアップ & Geminiアプリへの接続手順

### ステップ 1: Webダッシュボードから Google Vids にログイン

1. デプロイした URL（`https://<your-host>/`）をスマホまたはPCのブラウザで開き、`ADMIN_PASSCODE` でログインします。
2. **「1. 接続 & ログイン」** タブで **「Chromeを起動」** → **「リモートブラウザを開く」** を押します。
3. 画面内に表示されたクラウド上の Chrome で Google アカウントにログインし、Google Vids が開けることを確認します（セッションは `/data/chrome-profile` に保存されます）。
4. **「Vids状態を確認」** を押してログイン済みになっていることを確認します。

### ステップ 2: Geminiアプリに HTTPS MCP URL を登録

1. ダッシュボード上部から **HTTPS MCP URL**（例: `https://<your-host>/mcp`）をコピーします。
2. PCまたはスマホのブラウザで **[gemini.google.com](https://gemini.google.com)** を開きます。
3. 左メニューの **設定（Settings） → 連携アプリ（Connected Apps）** を開き、カスタムアプリの **「カスタムアプリを追加（Add a custom app）」** を選択します。
4. コピーした `https://<your-host>/mcp` を貼り付けて「次へ」を押します（OAuth 2.1 Dynamic Client Registration により自動設定されます）。
5. 認可画面が表示されたら `ADMIN_PASSCODE` を入力して **「接続を許可」** を押します。
6. 一度接続すれば、**スマホ版 Gemini アプリ** からもそのまま利用できます！

---

## Gemini での使い方（自動編集の例）

Gemini のチャットで以下のように話しかけるだけです（ダッシュボードの「4. テンプレート」タブからプロンプトを1タップコピーすることもできます）。

> Google Vids で「ワイプ付き解説動画」テンプレートを使って、テーマは「AIエージェントの仕組み」で約30秒の動画を作りたいです。まず私のVidsプラン枠を確認して、構成と編集プランを提案してください。私が承認するまで動画生成は実行しないでください。

Gemini がプランを提案して `vids_propose_edit_plan` を登録すると、チャット上とダッシュボードの **「2. 編集プラン承認」** に表示されます。内容と消費枠を確認して「OK、進めて」と返信（またはダッシュボードの承認ボタンをタップ）すると、クリップ生成・編集・字幕・MP4書き出しまで自動実行されます。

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
| `AUTH_MODE` | `oauth` | `oauth`（Gemini推奨 OAuth 2.1 + DCR）/ `token`（Bearerトークン）/ `none`（テスト用） |
| `ADMIN_PASSCODE` | `gemini-vids` | OAuth認可画面・Webダッシュボードのログインパスコード（必ず変更してください） |
| `MCP_API_TOKEN` | (空) | `AUTH_MODE=token` 時の静的トークン（`oauth` モードでも併用可） |
| `DATA_DIR` | `./data` | Chromeプロファイル・OAuth情報・プラン・スクショ・書き出し動画の保存先 |
| `VIDS_MCP_DIR` | `./vendor/vids-mcp` | `GTAI-1/vids-mcp` の配置先（未存在時は自動クローン＆ビルド） |
| `AUTO_SETUP_VIDS_MCP` | `true` | 起動時に `vids-mcp` が無ければ自動セットアップする |

---

## ローカル開発・テストコマンド

```bash
npm run setup        # 依存インストール + GTAI-1/vids-mcp 自動クローン&ビルド + 本体のビルド
npm run dev          # 開発サーバー起動 (http://localhost:8080)
npm test             # OAuth 2.1 + Streamable HTTP MCP + 承認プランの自動テスト
```

## 注意事項

- 本プロジェクトは [GTAI-1/vids-mcp](https://github.com/GTAI-1/vids-mcp) を利用して Google Vids の Web UI を操作します。Google 側の仕様変更により一部ボタン操作が動かなくなる場合は `npm run setup:vids -- --update` で最新の `vids-mcp` に更新してください。
- Google アカウントの利用規約および生成AI動画のAIラベル表記ガイドラインに従ってご利用ください。
