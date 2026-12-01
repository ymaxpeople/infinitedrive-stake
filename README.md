# Infinite Drive ステーキング（infinitedrive-stake）

Infinite Drive（通称 42 チェーン）で、ネイティブトークン **[42]** の **委任・報酬の受け取り・委任解除・バリデータ乗り換え** を 1 画面で行う、スマホ向けの非公式 Web ページです。Keplr / Leap（Cosmos）と MetaMask（EVM）に対応しています。

公開中: **https://infinitedrive-stake.infinitedrive-stake.workers.dev**

新規コントラクトはデプロイしません。チェーン標準のステーキング機能（Cosmos の `x/staking` / `x/distribution`、または EVM のステーキング用プリコンパイル）を、接続したウォレットの署名で呼び出すだけです。このページは秘密鍵やシードフレーズを扱いません。

**公式の Infinite Drive のツールではありません。** 利用は自己責任です。最初は少額で試してください。

> **English summary** — An unofficial, mobile-first staking page for the Infinite Drive chain (`infinite_421018-1`, EVM chainId 421018). Delegate, claim rewards, undelegate and redelegate [42] with Keplr / Leap (Cosmos messages) or MetaMask (staking `0x…0800` / distribution `0x…0801` precompiles). Jailed and inactive validators are clearly badged and require confirmation. It is a static page plus a small Cloudflare Worker: strict CSP (`script-src 'self'` + importmap hash), SRI on every script, self-hosted CosmJS / ethers bundles (no CDN), and a same-origin `/comet-rpc` relay because the public CometBFT RPCs do not send CORS headers. No keys are handled by the page. Not audited; use at your own risk. MIT licensed.

## 機能

- **委任** — 選んだバリデータへ [42] を委任します。
- **報酬の受け取り** — バリデータごと、またはまとめて受け取れます。未受取額は一覧にも表示します。
- **委任解除（アンボンド）** — 解除期間（ライブ照会、現在 21 日）と解除中のエントリを表示します。送信前にシミュレーションして確認ダイアログを出します。
- **バリデータ乗り換え（再委任）** — 解除期間なしで別のバリデータへ移します。乗り換え中のエントリやチェーンの制限（推移的な乗り換え、エントリ上限）を事前にチェックします。
- **ウォレット**
  - Keplr / Leap: Cosmos メッセージ（`MsgDelegate` など）を CosmJS で組み立て、`signDirect` で署名します。公開鍵は `ethsecp256k1` として載せます。
  - MetaMask: チェーン 421018 を追加・切替し、ステーキングプリコンパイル `0x…0800` と報酬用プリコンパイル `0x…0801` を通常のコントラクト呼び出しで使います。
- **バリデータ一覧** — アクティブ / 非アクティブ / **⚠ ジェイル中** のバッジ、手数料、委任量と占有率、検索と絞り込み。ジェイル中・非アクティブのバリデータを選ぶと警告を出し、委任前にもう一度確認します。
- スマホのアプリ内ブラウザ向けのダークテーマ UI（タップしやすいボタン、下に固定した操作ボタン、アドレスの短縮表示とコピー）。

## チェーン情報

| 項目 | 値 |
|------|----|
| Cosmos chain ID | `infinite_421018-1` |
| EVM chainId | `421018`（`0x66c9a`） |
| Bech32 | `infinite` / `infinitevaloper` |
| 単位 | 表示 `42`（Improbability）、最小単位 `drop`（1 [42] = 10¹⁸ drop） |
| CometBFT RPC | `https://comet-rpc.infinitedrive.xyz`（予備: `comet-rpc-infinite.mschihuahua.org`、`comet-rpc.infinitepanda.xyz`） |
| EVM JSON-RPC | `https://evm-rpc.infinitedrive.xyz`（予備: `evm-rpc-infinite.mschihuahua.org`、`evm-rpc.infinitepanda.xyz`） |
| ステーキング プリコンパイル | `0x0000000000000000000000000000000000000800` |
| 報酬（distribution）プリコンパイル | `0x0000000000000000000000000000000000000801` |
| Explorer | https://scan.infinitedrive.xyz |
| 出典 | [公式ドキュメント](https://docs.infinitedrive.xyz/en/blockchain/overview/)、[network-data.json](https://assets.infinitedrive.xyz/mainnet/network-data.json) |

`public/network-data.json` は公式 network-data.json の写し、`public/*-precompile-abi.json` は cosmos/evm のプリコンパイル ABI です。

## セキュリティ設計

- **CSP**: `default-src 'none'`、`script-src 'self'` + importmap の sha256 だけ。インラインスクリプト・インラインのイベントハンドラ・外部 CDN・外部フォントは使いません。`connect-src` は自サイトと上の Comet RPC 3 本・EVM RPC 3 本だけです（そのため、それ以外のカスタム RPC はブラウザが拒否します）。`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'none'`、`object-src 'none'`。
- **SRI**: アプリ本体 `app-<hash>.js` は `integrity` 付きで読み込み、CosmJS / ethers の bundle は importmap の `integrity` で固定します。ファイル名は内容のハッシュなので、長期キャッシュ（immutable）しても古いコードは残りません。
- **自前ホストの bundle**: `@cosmjs/*` 0.39.0、`cosmjs-types` 0.11.0、`ethers` 6.13.4（`@noble/*`・`@scure/*` 2.2.0 に固定）を esbuild でまとめて `public/vendor/` に置いています。`package-lock.json` のまま再ビルドすると、コミット済みのファイルとバイト単位で一致します。
  - ethers のエラーメッセージ中の文字列 `"[REDACTED]"` 2 か所だけを `"(hidden)"` に置き換えています（デプロイツールが秘密情報のプレースホルダーと誤認するため。動作は変わりません）。
- **その他のヘッダー**: HSTS（1 年、includeSubDomains）、`X-Frame-Options: DENY`、`Permissions-Policy`、COOP / CORP same-origin、`nosniff`、`Referrer-Policy`。
- **`/comet-rpc` 中継**（`lib/relay.js`）: 公開 CometBFT RPC はこのサイトのドメインに CORS を許可しないため、Worker が同一オリジンで中継します。接続先はコードに固定した 3 本だけで、リクエストから接続先を受け取らず、ルート名も `[A-Za-z0-9_]` だけに限っています（オープンプロキシにはなりません）。GET / POST のみ、本文は 2 MiB まで、`/websocket` は拒否します。
- 送信前の確認: 委任解除と乗り換えは、シミュレーション（Cosmos）または `eth_estimateGas`（MetaMask）を行ってから確認ダイアログを出します。送信中のボタンは二度押しできません。

## 構成

```
public/                 配信する静的ファイル
  index.html            画面（CSS 込み。スクリプトは外部ファイルのみ）
  app-<hash>.js         アプリ本体（ES module）
  vendor/               CosmJS / ethers の自前 bundle（内容ハッシュ名）
  *.json                network-data とプリコンパイル ABI
  _headers              Pages / Static Assets 用の同じセキュリティヘッダー
lib/relay.js            /comet-rpc 中継
worker/index.js         Cloudflare Worker（中継 + 静的ファイル + セキュリティヘッダー）
worker/security-headers.js  CSP などのヘッダー（release.py が生成）
scripts/build_vendor.py CosmJS / ethers の bundle を作り直す
scripts/release.py      アプリのハッシュ名・SRI・importmap・CSP を更新する
wrangler.toml           Workers のデプロイ設定
```

## ビルドとデプロイ

必要なもの: Node.js 20 以上（wrangler 4 は 22 以上）、Python 3。

```bash
npm ci

# アプリ（public/index.html, public/app-*.js）を編集したら必ず実行:
python3 scripts/release.py
#  -> app-<hash>.js の改名、SRI、importmap、CSP（worker/security-headers.js, public/_headers）を更新

# CosmJS / ethers の bundle を作り直すとき（通常は不要）:
python3 scripts/build_vendor.py && python3 scripts/release.py
```

### Cloudflare Workers へデプロイ

```bash
npx wrangler login          # または CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID を環境変数で
npx wrangler dev            # ローカル確認 http://127.0.0.1:8787/
npx wrangler deploy
```

`wrangler.toml` には account ID を入れていません。Workers Static Assets（`[assets]`、`run_worker_first = true`）で `public/` を配信し、Worker がすべての応答にセキュリティヘッダーを付けます。

アセット機能を使わず 1 本のスクリプトとして API でアップロードしたい場合は、`python3 scripts/release.py --bundle` で `.deploy/` に `worker.js` と静的ファイルを埋め込んだテキストモジュール（`a0.txt` …）、`metadata.json` を作れます。公開中のサイトはこの形式で配信しています。

### ローカルで静的ファイルだけ確認する

`/comet-rpc` 中継がないと Comet RPC の照会は CORS で失敗します。画面確認だけなら `python3 -m http.server -d public` でも開けますが、動作確認は `npx wrangler dev` を使ってください。

## 使い方

1. Keplr / Leap / MetaMask の**アプリ内ブラウザ**でページを開き、ウォレットを接続します。
2. バリデータ一覧から委任先をタップします（ジェイル中・非アクティブは赤 / オレンジで表示）。
3. 「委任 / 報酬 / 解除 / 乗り換え」のタブで操作し、ウォレットで内容を確認して署名します。

## 免責

- 非公式ツールであり、監査を受けていません。
- 委任解除した [42] は解除期間（現在 21 日）のあいだ動かせず、報酬も出ません。乗り換えにもチェーン側の制限があります。
- ジェイル中・非アクティブのバリデータに委任しても報酬は出ません。スラッシュの影響を受けることがあります。
- 送信内容は必ずウォレットの画面で確認してください。損失の責任は負いません。税務・投資助言ではありません。

## ライセンス

[MIT](./LICENSE) — Copyright (c) 2026 ymaxpeople
