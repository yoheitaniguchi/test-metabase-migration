# metabase-test-env - 検証環境

Metabase DB 移行支援ツール（`tool/`）を確かめるための検証環境です。Metabase 0.48.5 と PostgreSQL 14 で、2 サイト構成にしています（サイトの切り替えの確認用）。中のデータはすべて架空のものです。

| サービス | 中身 | 作業用 PC からの接続先 |
| --- | --- | --- |
| `metabase` | サイト 1 の Metabase 0.48.5 | http://localhost:3000 |
| `metabase-2` | サイト 2 の Metabase 0.48.5 | http://localhost:3001 |
| `metabase-db`・`metabase-db-2` | 各サイトの Metabase の内部 DB（PostgreSQL 14） | localhost:15400・15401 |
| `data-old-1`〜`3` | 移行元（旧）のデータ DB（PostgreSQL 14） | localhost:15411〜15413 |
| `data-new-1`〜`3` | 移行先（新）のデータ DB（PostgreSQL 14） | localhost:15421〜15423 |

2 サイトは同じ旧 3 つ・新 3 つのデータ DB を参照します。そのため、サイト間でデータソースがずれている場合（K-8）はこの環境では再現できません。そのケースは単体テストの fixture で確かめます。

## 起動と停止

必要なもの：Docker（Compose v2 以降）、Python 3（初期設定のスクリプト用）

```sh
cd metabase-test-env
docker compose up -d          # 起動
python3 setup.py              # 初期設定（下の「初期設定」）
docker compose down           # 停止（データは volume に残る）
docker compose down -v        # 停止してデータも消す（最初からやり直すとき）
```

Docker Hub の回数制限（429 Too Many Requests）でイメージを取得できないときは、取得元をミラーに切り替えます。Claude のクラウド環境ではこちらを使います。

```sh
IMAGE_PREFIX=mirror.gcr.io docker compose up -d
```

Metabase の起動には 1〜2 分かかります。`curl http://localhost:3000/api/health` が `{"status":"ok"}` を返せば起動しています。

## 架空のデータ

データ DB には、初回の起動時に `seed/` の SQL が入ります（volume が空のときだけ）。旧と新には同じものを入れるので、付け替えの前後で質問の行数を比べられます。

| DB | ファイル | テーブル（行数） |
| --- | --- | --- |
| 旧 1・新 1（販売） | `seed/data-1.sql` | `customers`（50）、`products`（20）、`orders`（500）、`order`（3。短い名前の取り違えの確認用） |
| 旧 2・新 2（在庫） | `seed/data-2.sql` | `warehouses`（3）、`inventory.stock`（200。public 以外のスキーマ） |
| 旧 3・新 3（人事） | `seed/data-3.sql` | `departments`（4）、`employees`（80） |

`seed/` を変えたときは `docker compose down -v` で volume を消してから起動し直します。

## 初期設定

`python3 setup.py` で、2 サイトとも次の状態にします。済んでいるものは飛ばすので、何度実行してもかまいません。

- 管理者アカウントを作る（メールアドレス `admin@example.com`、パスワードは `setup.py` の既定値。環境変数 `MB_TEST_ADMIN_EMAIL`・`MB_TEST_ADMIN_PASSWORD` で変えられる）
- 旧 1〜3・新 1〜3 をデータソースとして登録し、同期が終わるまで待つ（Metabase 上の名前は「旧1（販売）」など。ID は 2〜7。ID 1 は Metabase の Sample Database）
- 最後に各サイトの `site_uuid` と、データソースごとの ID とテーブル数を表示する

この管理者アカウントとパスワードは、手元の検証環境だけで使う架空のものです。本番の値は使いません。

Metabase の中からデータ DB につなぐときは、同じ Compose のネットワークの中なので、ホスト名はサービス名（`data-old-1` など）、ポートは 5432 です。ユーザー名とパスワードは `dbuser`・`dbpass` です。

## 2 サイトでの通し（段階 2 の 2-5、#32）

段階 2 の完了条件「2 サイト構成で切り替えて両方を付け替え、元に戻せる。サイトの取り違えを防ぐ確認が書き込みの前に必ず出る」を、結合テスト `tool/integration/twoSites.int.test.ts` で確かめます。サイト 2（`localhost:3001`）は「本番」の扱いにして、取り違えの確かめを本番の側で行います。

```sh
docker compose up -d && python3 setup.py      # 2 サイトとも初期設定まで
cd ../tool
MB_TEST_DB_PASSWORD=dbpass npx vitest run --config vitest.integration.config.ts integration/twoSites.int.test.ts --silent=false
```

`<<<結果` と `結果>>>` のあいだに出る結果を、PR に貼ります。テストは次の順に進みます。

1. サイト 1 で、新 1・新 2 と同じ DB をコンテナ名（`mb-test-new-1` など）で指したデータソースを、定義ファイルから登録する（#30）。2 回目は何も登録しないことも確かめる
2. 旧 1・旧 2 を使う質問（クエリビルダー、セグメント・メトリックを使う質問、SQL、同じ組と組をまたぐ `{{#}}` 参照の SQL）、注意（caveats）つきのメトリック、旧 1・旧 2 の両方に権限を持つグループ、ダッシュボードを作る
3. 2 組をまとめて付け替える。実行計画は JSON にして読み戻してから送る。書き換えたあとの質問が、このサイトの新の DB・テーブル・列だけを指すこと（対応づけがサイトの中に閉じていること）、権限が 1 回の PUT で 2 つの新 DB に入ること、新のテーブルに作ったメトリックに注意が保存されていることを確かめる
4. 実行記録を JSON にして読み戻し、元に戻す。質問の定義が書き換える前と同じになり、作ったセグメント・メトリックがアーカイブされることを確かめる
5. サイト 2 に切り替える。書き込む前に、サイト 1 の実行記録では元に戻せないこと（S12）、サイト 1 の定義ファイルでは登録できないこと、site-uuid が入れ違っていれば止まること、サイト名を打たなければ（別のサイトの名前では）実行できないこと（F-6）を確かめてから、1〜4 を同じように通す
6. サイト 1 に戻り、サイト 2 の実行記録では元に戻せないこと（何も書き換えないこと）を確かめる

終わったら、テストで作ったもの（名前が `[2サイト]` で始まるもの）をアーカイブし、登録したデータソースを消します（ツールでは登録したものを外さないので、テストの片付けとして API で消す）。

0.48 では、別のデータソースの質問を `{{#}}` で参照する SQL は、書き換える前から通りません（「参照された質問が見つからない」）。ツールは参照先を先に送り、付け替えたあとも結果が前と同じ（通らないまま）であることを確かめます。

## PostgreSQL 14 での再検証（K-12）

既存のテストと fixture（`tool/test/fixtures/v048-export/`）は、データの DB が PostgreSQL 15 の環境で作ったものです（K-11 見極め報告 6 章）。単体テストは DB の版に左右されませんが、Metabase が PostgreSQL から読み取るものと、実際の実行結果は版で変わる可能性があります。そこで、次の 4 つを PostgreSQL 14 のこの環境で確かめ直します。

再検証そのものは、実行の部分ができたあとの Issue（#11・#13 の結合テストと、段階 2 の 2-5）で行います。ここでは範囲と手順を決めておきます。2 の付け替えと元に戻すは、上の「2 サイトでの通し」で 2 サイトとも確かめます。

### 1. メタデータ同期の結果

名前でテーブルと列を対応づけ、型を比べる処理（`core/mapping.ts`）の前提を確かめます。

1. 初期設定のあと、各データソースの `GET /api/database/<id>/metadata` を保存する
2. テーブル名・スキーマ名・列名・`database_type`・`base_type`・`semantic_type` を、旧と新で比べる。同じ SQL から作ったので、すべて一致するはず
3. PostgreSQL 15 で取った fixture（`metadata_db2.json`。`販売DB`、engine は postgres）と、型の書き方（例：`int4`・`text`・`timestamp`）が変わっていないかを比べる。`metadata_db1.json` は Metabase の Sample Database（H2）なので比べない
4. 違いがあれば、名前での対応づけや型の比較に影響するかを Issue に書く

### 2. 付け替え後の質問の実行と元に戻す

1. サイト 1 で、旧 1・旧 2 を使う質問を作る（クエリビルダー、SQL、フィールドフィルター付きの SQL、モデル、モデルを元にした質問、ダッシュボード）
2. ツールで旧→新に付け替え、すべての質問を実行して、エラーがないことと、行数が付け替え前と同じことを確かめる
3. ツールで元に戻し、もう一度実行して、行数と定義が付け替え前と同じことを確かめる
4. 結果（質問ごとの行数、エラーの有無、所要時間）を PR に貼る

### 3. 読み出しと確認（F-3・F-7）

1. 付け替えの前後で、構成の読み出し（`exportOld` に当たる処理）を行う
2. 確認（`verifyNew` に当たる処理）で、質問の実行と行数の比較が通ることを確かめる
3. 読み出した中に接続設定の秘密（パスワード）が残っていないことを確かめる

### 4. fixture の取り直し

1. この環境で `scripts/mb_migrate.py export --run-queries` を実行し、続けて `scripts/mb_migrate.py inventory` を実行して、`v048-export` と同じ形の出力（`old_row_counts.json` と `inventory/` を含む）を取る
2. 既存の fixture と比べ、ID や日時など毎回変わる項目を除いて、形と中身に差がないかを確かめる
3. 差がなければ既存の fixture をそのまま使う。差があれば、取り直した fixture に入れ替える Issue を立てる（架空のデータであることを確かめてから入れる）

## 注意

- この環境は作業用 PC（または Claude のクラウド環境）の中だけで動かします。ポートは 127.0.0.1 にだけ開くので、ほかの PC からはつなげません
- 本番の Metabase や DB の値を、この環境の設定や `seed/` に書かないでください（公開リポジトリです）
