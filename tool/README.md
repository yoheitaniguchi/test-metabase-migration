# tool/ - Metabase DB 移行支援ツール

サイトごとに、Metabase のデータソースを旧 DB から新 DB へ付け替える作業を支援する画面です。既存の `app/` を元に、殻（画面・状態管理・中継）を作り直し、芯（`app/src/core/`）を移植して作ります。計画と決定は [docs/tool/](../docs/tool/README.md) にあります。

段階 1 は済み、今は段階 2 です。芯（`src/core/`）は `app/src/core/` から中身を変えずに移しました（#8）。形の変更（計画の組み立て、実行計画、記録の形）は #10〜#13、画面は段階 2 で足します。

計画の組み立ては `src/core/switchPlan.ts` の `buildSwitchPlan` です（#10。`app/src/App.tsx` の画面の中にあった手順を移したもの）。

実行は、計画から Metabase に送る呼び出しの一覧（実行計画）を `src/core/execplan.ts` で作り、`src/api/executor.ts` の実行器で送ります（#11）。形は [docs/tool/execution-plan.md](../docs/tool/execution-plan.md) にあります。

書き換える前の記録と実行記録は、旧新の組を複数持ち、サイトと実行者を残す形です（#12。`src/core/backup.ts`、`src/api/site.ts`）。形は [docs/tool/record-format.md](../docs/tool/record-format.md) にあります。

サイトの中の複数の組は、`src/core/sitePlan.ts` の `buildSitePlan` で 1 つの計画にまとめ、1 回で送ります（#13、R1）。

サイト間のずれ（データソースの種類・数・名前）の確かめと、サイトごとの棚卸しは `src/core/migrate/drift.ts` です（#14、K-8）。説明は [docs/tool/site-drift.md](../docs/tool/site-drift.md) にあります。

| 移したもの | 移していないもの |
| --- | --- |
| `core/` の `types`・`mapping`・`remap`・`plan`・`backup`、`core/migrate/` の `bundle`・`inventory`・`idmap`・`record`・`same`、`api/` の `metabase`・`extract`（#11） | `core/migrate/importSteps.ts`（別の Metabase への登録。付け替えには使わない）、`api/execute.ts`（#11 で実行計画と実行器 `api/executor.ts` に作り直した） |

## 使い方（開発）

必要なもの：Node.js 22 以上

```sh
cd tool
npm ci
cp sites.example.json sites.json   # サイト定義（作業用 PC だけに置く）
npm run dev        # http://localhost:5174
npm run lint
npm run typecheck
npm test
npm run build
```

結合テスト（検証環境 `metabase-test-env/` を起動し、`setup.py` を済ませてから。CI では動かさない）：

```sh
npm run test:integration -- --silent=false
```

## 画面（#28）

`npm run dev` で開くと、サイトの一覧からサイトを選び、管理者のアカウントでつなぎます。どの画面でも、上に環境区分（検証／本番。本番は赤）とサイト名を出します（F-6）。

- 作りは `src/app/`（`App.tsx` が画面、`session.ts` が状態の決まり、`connect.ts` がつなぎ方）と `src/ui/`（部品と見た目。`app/` から移したもの）です
- サイトを切り替えると、前のサイトのセッションはログアウトして破棄します。実行中や、実行記録をまだ保存していないときは、切り替えとログアウトを止めます（Q4）
- 旧画面の安全策のうち、骨組みが担うもの（S4・S5・S6・S13・S14・S15・S19、R5 の「未検証」）は [safety-measures.md](../docs/tool/safety-measures.md) のとおりです

## 中継（サイトごとの宛先）

v0.48 の Metabase は localhost の画面からの呼び出しを許していないので、開発サーバーが中継します（K-1、#26）。

- 開発サーバーは起動時にサイト定義（`sites.json`。場所は環境変数 `SITES_FILE` で変えられる）を読みます。形は `sites.example.json` のとおりで、サイトごとに名前・環境区分（`検証` か `本番`）・URL を書きます
- 画面は `/site/<サイト名>/api/...` を呼び、開発サーバーがそのサイトの Metabase へ中継します。サイト定義にない宛先には中継しません（404）。サイトの URL の外へ抜ける `..` や `\` を含むパスも中継しません（400）
- 画面は `GET /relay/sites` でサイトの一覧を受け取ります
- セッションは画面がサイトごとにメモリ上だけで持ちます。中継はセッションを持たず、クッキーも通しません
- サイト定義を変えたら、開発サーバーを起動し直します。既定の `sites.json` がないときは空の一覧で起動し、`SITES_FILE` に指定したファイルがない・読めない・中身が正しくないときは起動しません

作りは `relay/plugin.ts`（Vite のプラグイン）と `src/relay/sites.ts`（サイト定義の確かめと振り分けの純粋関数）です。

## リポジトリに入れないもの

本番の接続先や中身が分かるファイルは、作業用 PC だけに置きます（`.gitignore` で除外）。

- サイト定義：`sites.json`（形は `sites.example.json` を参照）
- DB の対応表・実行記録・読み出した構成・出力したスクリプト：`work/` に書き出す
