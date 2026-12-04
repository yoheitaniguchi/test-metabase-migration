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

## 付け替えの画面（#29）

つないだあと「データソースの付け替え」で、次の 4 段を進みます。書き込みは「実行」と「元に戻す」だけです。

1. **組を選ぶ**：サイトの中の旧→新の組を選びます（複数可。組ごとに計画に入れるかを選べる。R1）。「DB の対応表を保存」で、組と組ごとに手で決めた対応を JSON に保存し、次から読み込めます。対応表は作業用 PC の `work/` に置きます（Q5）。別のサイトの対応表や、ID と名前が今のサイトと合わない対応表は読み込みません
2. **対応づけ**：組ごとに、旧と新のテーブル・列の対応を確かめ、名前が変わったものを手で決めます
3. **内容の確認**：組ごとの書き換える内容と、サイトで 1 回にまとめて送るダッシュボードを出します。組をまたぐ多重割り当てや、同じ計画をすでに実行した記録があれば、ここで止めます
4. **実行**：送る呼び出しの一覧（ドライラン）を出し、書き込む先のサイト（環境区分・サイト名・URL・site-uuid）をサイト名を打って確かめ、書き換える前の記録を保存し、「実行」と打ってから送ります。送る直前に site-uuid を取り直し、つないだときと違えば送りません（F-6）

「元に戻す」は、保存した記録を読み込み、サイト名と「元に戻す」を打ってから送ります。別のサイトで取った記録では戻しません（S12）。元に戻した結果を足した記録も保存し直します。

「サイトにつなぐ」で前の実行記録を読み込むと、つないだ Metabase を記録のサイトと突き合わせ（F-6）、同じ計画をもう一度実行しないように確かめます（S3）。

- 作りは `src/app/switch/`（`SwitchFlow.tsx` が段の切り替え、`PairsStep`・`MappingStep`・`ReviewStep`・`ExecuteStep`・`RollbackView` が各段）と、`src/app/switchModel.ts`（DB の対応表、書き込みの前の確かめの純粋関数。単体テスト `test/switchModel.test.ts`）です
- 対応づけと内容の確認の画面は、`app/src/steps/` の `NewSourceView`・`Review` を移したものです
- 旧画面の安全策が新しい画面のどこにあるかは [safety-measures.md](../docs/tool/safety-measures.md) の「新しい画面での場所」にあります

## データソースの一括登録（#30）

つないだあと「データソースの一括登録」で、定義ファイル（サイトごと。ホスト・ポート・DB 名・ユーザー名だけ。例は `register.example.json`）を読み込みます。つないでいるサイトの登録と突き合わせて「登録する・飛ばす（登録済み）・止める」を一覧で出し、書き込む先のサイト名・パスワード・「登録」を打ってから送ります。パスワードは定義ファイルにも計画にも記録にも入れません。登録したものはこの画面では外しません。

- 作りは `src/core/register.ts`（定義ファイルの確かめ、判定、実行計画、記録）、`src/app/register/RegisterView.tsx`（画面）、`src/app/registerModel.ts`（登録のボタンを押せるまでの順番）です
- 定義ファイルの形、判定、外す手順は [registration.md](../docs/tool/registration.md) にあります

## 構成の出力（#31）

つないだあと左の「構成の出力」で、サイトの構成（データソース、コレクション、質問・モデル、ダッシュボード、セグメント・メトリック、テーブル・列のメタデータ、権限）を読み出して JSON で保存します。書き込みはしません。ユーザー・サイトの設定・パスワードは出さず、権限は 0.48 の旧形式にグループ名だけを添えて出します。毎回変わる項目（更新日時など）は除くので、同じ構成なら同じファイルになります。

- 作りは `src/api/configRead.ts`（読み出し）、`src/core/configExport.ts`（範囲の絞り込み、秘密情報の除去、並べ替え）、`src/app/configExport/ExportView.tsx`（画面）です
- 出す範囲と決めごとは [config-export.md](../docs/tool/config-export.md) にあります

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
- データソースの定義ファイル（形は `register.example.json` を参照）・構成の出力：`work/` に置く
- DB の対応表・実行記録・読み出した構成・出力したスクリプト：`work/` に書き出す
- 代表ダッシュボードの一覧（形は `e2e-dashboards.example.json` を参照）と、E2E のスクリーンショット・結果：`work/` に置く（手順は [post-migration-check.md](../docs/tool/post-migration-check.md) の「代表ダッシュボードの E2E」）
