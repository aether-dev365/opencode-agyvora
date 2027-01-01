# Agyvora

**Beyond Agent Boundaries.**

[English](../../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

Agyvora は Antigravity と OpenCode をつなぎ、同じチャットでモデル選択、ファイル操作、タスクの委任を可能にします。

[OpenCode V2](https://opencode.ai/docs/) · [Antigravity CLI](https://antigravity.google/docs/getting-started/) · [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Google](https://antigravity.google/terms/) · [SECURITY.md](../SECURITY.md) · [MIT License](../../LICENSE)

**ご利用前に：** Google の認定を受けていない独立したプロジェクトです。MIT はプラグインにのみ適用されます。Google の規約、組織の契約、選択したモデルの条件をご確認ください。公式ランタイムを変更せず、サポートされたインターフェースを使ってください。第三者ソフトでの契約認証情報の直接利用、ランタイムの改変や迂回、外部推論基盤やモデルプロキシへの転用、個人契約の共有・集約・転売は禁止です。やり取りは記録され、人が確認する場合があります。機密情報を送信せず、権限、操作、料金を管理してください。

## 仕組み

```mermaid
flowchart TD
  Start(["OpenCode で依頼を送信"]) --> Plugin["Agyvora ローカルプラグイン"]
  Plugin -->|ACP| CLI["公式 AGY CLI"]
  CLI -->|モデルに依頼| Cloud["Google サービスと選択したモデル"]
  CLI -->|MCP ツール要求| Gate{"OpenCode が許可？"}
  Gate -->|許可| Run["ローカルで実行"]
  Gate -->|拒否| Stop["拒否を通知"]
  Cloud --> Reply["AGY が結果を処理"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode に応答と変更を表示"])
```

サーバー側でホストと CLI を検証し、モデルを検出して標準入出力で ACP メッセージを交換します。AGY が認証とエージェントの判断を担当します。プラグインはプロジェクトと接続ごとにセッションを管理し、応答、差分、権限要求を端末に表示してキャンセルを伝えます。セッション専用 MCP ブリッジは OpenCode の権限に従い、AGY 固有の操作には別の制御があります。Build は自動編集できます。Plan はサンドボックスではありません。履歴の再送やモデル変更で添付ファイルやツール結果が送られることがあります。

## 動作環境

Node.js 22.13.0 以上、OpenCode V2、公式 AGY が必要です。配布版では npm インストール、Python、グローバル TypeScript、別途の Bun は不要です。

| コンポーネント | 最小 | 復旧用 |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode には `session.context` と `session.form`（`create`、`get`、`cancel`）が必要です。いずれかがない場合は、表の復旧用バージョンを使用してください。

同一メジャーの互換性のある安定版を使えます。画像、分岐、コンテキスト表示はホストに依存します。非互換版や ACP v1 の接続失敗時は停止します。自動更新は行いません。

対象は macOS arm64、Linux x64、Windows x64 です。macOS は既知のハッシュ、Google の署名と公証、または手動のハッシュ指定を使用します。Linux と Windows は手動指定が必須で、編集には OpenCode を使います。ACP の直接書き込みは macOS のみです。Windows はローカル名前付きパイプを使います。ネットワーク共有とデバイスパスは使えません。WSL は独立した Linux 環境です。

Plan では OpenCode ブリッジは読み取り、検索、読み取り専用のコード照会と許可された Git 照会だけを許可し、コマンド、編集、委任、未知のツールを拒否します。AGY 本体と他のサービスには別の制御があります。イベントが途絶えた場合は `/reload` で会話とメニューを復旧します。

## インストール

### 推奨：コマンド一つでインストール（OpenCode 2.7.0）

npm の発行者と [GitHub リリース](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) の照合結果を確認し、公式 npm レジストリを使います。

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode がグローバル設定に追加します。手動ダウンロードは不要です。独自に確認するには、実行前に `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` とリリースの SHA-512 を照合し、欠落や不一致があれば中止します。

1. 公式 AGY を検証して `agy` でログインし（下記の手順 2–3）、信頼できる空のプロジェクトで `/reload`、`/agy-doctor` を実行します。
2. `/connect` → **AGY Agent** → `/models`。既定の `confirmProject` は `false` で、追加確認なしで情報が送信されます。確認するには接続前に手順 4 の例で既存の項目を置き換えます。

Google による保存・人手の確認や、切り替え先への履歴・添付・ツール結果の送信があり得ます。機密情報を除き、両方の権限を確認してください。Build は自動編集が可能で、Plan はサンドボックスではありません。委任で追加の利用枠を消費する場合があります。

### 別の方法：設定または手動インストール

コマンドで導入済みなら手順 1 を省き、重複登録を避けます。

**npm の直接リンク** · [ダウンロード](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**npm コマンド**：空のディレクトリで実行するか、GitHub Release から同じファイルを取得します。

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub**：[リリース](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) から直接取得でき、npm は不要です。**npm**：[発行者](https://www.npmjs.com/package/opencode-agyvora) を確認し、リリースに照合済みと表示されるまで待ちます。どちらのアーカイブも SHA-256 を [検証ファイル](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256) と照合し、不一致なら中止します。

macOS: `shasum -a 256` · Linux: `sha256sum` · PowerShell: `Get-FileHash -Algorithm SHA256`

**npm**：手順 4 の固定バージョンを OpenCode が再取得します。検証した公開レジストリを使ってください。グローバルインストールは不要です。**手動**：検証済みのファイルを直接使うには `tar -xzf opencode-agyvora-1.0.0.tgz` で展開します。

2. `agy` でログインし、OpenCode サービスの実行環境で確認します。

`node -v` · `opencode --version` · `agy --version` · `agy acp --help`

3. `command -v agy` または `Get-Command agy.exe` で場所を調べます。[公式 AGY アーカイブ](https://github.com/google-antigravity/antigravity-cli/releases)を上流の SHA-256 と照合してから展開し、検証済み実行ファイルのハッシュを計算します。サービス起動前に設定してください。

```sh
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

Linux では `sha256sum` も使えます。`AGYVORA_PATH` は絶対パスです。未指定ならユーザーの `.local/bin` と PATH 内の絶対ディレクトリを検索します。`AGYVORA_NODE` は補助処理用の信頼できる Node の絶対パスです。`AGYVORA_SHA256` は16進64桁で、不一致なら停止します。更新後は再検証し、信頼設定をプロジェクトに保存しないでください。

4. `opencode.jsonc` の既存の `plugins` に次の項目を追加します。手動の場合のみパッケージ指定を展開した `package` の絶対パス（例：`C:/Tools/Agyvora/package`）に置き換えます。二重登録しないでください。

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "en", "confirmProject": true }
    }
  ]
}
```

5. 信頼できる空のプロジェクトで `/reload`、`/agy` を実行します。`/connect` で **AGY Agent**、`/models` でモデル、`/variants` で推論強度を選びます。`/sessions` で再開できます。実際の依頼は利用枠を消費する場合があり、Esc では完了した操作を取り消せません。

## 端末コマンド

| コマンド | 内容 |
| --- | --- |
| `/agy` | ヘルプ。`/agy-help` も使え、`/help` はそのままです |
| `/agy-status` | AGY の選択状態を表示。ログイン確認なし |
| `/agy-doctor` | ホストのバージョンと手動確認手順 |
| `/agy-usage` | 明示的に `agy usage --json` で残量を取得。キャッシュを使う場合があり、モデル呼び出しなし |
| `/agy-about` | ライセンスと利用条件 |

## 設定と動作

| 項目 | 初期値 | 内容 |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` は簡体字中国語、その他は英語 |
| `confirmProject` | `false` | プロジェクト共有前に確認（推奨） |
| `append` | `""` | AGY の指示に追記 |
| `agents` | `{}` | OpenCode の役割を検証済み AGY 役割に対応付け |
| `defaultCustomizations` | `false` | CLI の標準カスタマイズを有効化 |
| `compactHost` | `false` | 最上位の Build と Plan で軽量な役割を使用 |
| `compactHostScope` | `project` | テンプレートの場所は `project` または `user` |
| `childIdleMs` | `15000` | 子セッションの待機時間（1000–300000 ミリ秒） |

時間設定（ミリ秒）：`sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`, `queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs`, `cancelTimeoutMs`。例：`"modelCacheMs": 300000, "queryTimeoutMs": 20000`。不正な値では起動できません。安全制限は緩和できません。

`compactHost` は `node host-profile.mjs` の出力を確認し、そのまま UTF-8、LF でプロジェクトの `.agents/agents/opencode-host-v1.md` またはホームの `.gemini/config/agents/opencode-host-v1.md` に保存します。明示的な役割指定が優先されます。テンプレートやブリッジがない場合は無効にします。任意の `opencode-hook.mjs` は PreToolUse でホストツールに誘導します。自動では導入されません。

`/fork` は安全で対応している場合にネイティブ分岐を使い、それ以外は表示履歴の一部で新規セッションを開始します。実験的な Orchestrator は必要なモデルと強度がある場合に限られ、リモートの実行モデルは検証できません。

別のチャットが連携先の AGY 会話を引き継ぐと、自動再開時に現在のチャットの表示履歴から新しい会話を開始します。会話が使用中の場合は再開を中止します。`requestTimeoutMs` はプロジェクトのストレージ操作ごとの待ち時間にも適用されます。書き込みが終わるまで、そのワークスペース内の処理順序は維持されます。

## 更新・よくある質問

データがある場合、フッターにキャッシュヒット率が表示されます。表示が消えたら端末の幅を広げてください。
チャットを別のワークスペースに移動すると、以前のコンテキスト使用量とキャッシュヒット率の表示が消えます。

`plugin add` がない場合は上の設定例を使います。会話が見つからない場合は `/new` で開始します。
`queryTimeoutMs` には CLI の検証待ち時間も含まれます。モデル取得がタイムアウトしたら、サービス環境で `agy models` を確認してから再試行します。

コマンドがない場合はルートディレクトリとバージョンを確認し `/reload` を実行します。接続や残量の問題はサービス環境、ログイン、署名、ハッシュ、`agy models` と JSON 対応を確認します。両方の権限とフックも確認してください。開発用 Markdown コマンドとは別です。

更新やロールバックは npm の固定バージョンまたは手動で検証したディレクトリを変更し、再読込します。削除時は登録を外して再読込し、手動導入したディレクトリや役割、フックのみ削除します。ログインと履歴は残ります。

## 開発

`npm run docs:sync` で関連文書の更新漏れを確認します。

保守担当者は `npm run upstream` でリポジトリの対象バージョンと GitHub 上の OpenCode、AGY の最新安定版を比較できます。スクリプトは配布されず、利用者のデータ収集や自動更新も行いません。

ソースの docs/CONTRIBUTING.md、docs/configuration.md、docs/architecture.md を参照してください。開発依存関係、検査、テスト、配布物の検証の順に実行し、必要に応じて書式、型、カバレッジ、監査、レビューのコマンドを使います。

`npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run pack:check`

`npm run format` · `npm run format:check` · `npm run lint` · `npm run typecheck` · `npm run docs:check` · `npm run coverage` · `npm run audit:dev`

`npm run ready` · `npm run review` · `npm run verify`
