# 構成の出力（F-3、#31）

つないでいるサイトの構成を、K-5 の範囲で 1 つの JSON に出力します。画面は左の「構成の出力」です。芯は `tool/src/core/configExport.ts`、読み出しは `tool/src/api/configRead.ts` です（旧画面の `app/src/api/migrate/exportOld.ts` を K-5 の範囲に絞って移したもの。秘密の値の除去は `core/migrate/bundle.ts` の `databaseSummary` を使う）。

用途は、棚卸し・差分確認・付け替えの前の記録と、手で直して読み込む F-4 の入り口（[f4-changes.md](f4-changes.md)）に限ります。この出力から元に戻すことはしません（K-5）。元に戻すのは、付け替えの実行記録で行います。

## 出すもの・出さないもの

| 出すもの（K-5） | 読む API | 出し方 |
| --- | --- | --- |
| データソース | `GET /api/database` | 監査用（`is_audit`）は除く。接続設定は秘密の値を除く（下の「秘密情報」） |
| テーブル・列のメタデータ | `GET /api/database/:id/metadata?include_hidden=true` | `tables` にまとめる（`db_id` で引く）。メタデータの中の接続設定は除く |
| コレクション | `GET /api/collection` | 個人用とその下（ゴミ箱・名前空間つきも）は除き、件数だけを `excluded` に残す |
| 質問・モデル | `GET /api/card?f=all`、`GET /api/card/:id` | アーカイブしたもの、個人用コレクションの中のもの、監査用データソースのものは除く。個人用コレクションの中のものは、中身を読まずに数だけ数える |
| ダッシュボード | `GET /api/dashboard/?f=all`、`GET /api/dashboard/:id` | アーカイブしたもの、個人用コレクションの中のものは除く。区画に載せた質問の写し（`dashcards[].card`）は除き、系列（`dashcards[].series`）は質問の ID の配列にする（質問は `cards` にある。写しには対象外のコレクションの質問の定義やコレクション名が入ることがある） |
| セグメント・メトリック | `GET /api/segment`、`GET /api/metric` | アーカイブしたもの、出力するテーブルにないものは除く |
| 権限 | `GET /api/permissions/graph`、`GET /api/collection/graph` | 下の「権限」 |

出さないもの：ユーザー、グループのメンバー、サイトの設定、SQL スニペット、購読・アラート。ユーザーとサイトの設定は読みもしません。グループは、権限に名前を添えるためだけに読みます（`/api/permissions/group`。メンバーの数も出さない）。

## 秘密情報（K-3）

- データソースの接続設定（`details`）から、パスワードなど秘密らしい名前の項目（`pass`・`pwd`・`secret`・`token`・`key`・`cert`・`private`・`credential`・`auth`・`json`・`service-account` を含むもの）を除き、除いた項目の名前だけを `redacted_keys` に残します。文字列の中の `password=…` や `://user:pass@` も `***` に伏せます
- 公開リンクの鍵（`public_uuid`）は出しません
- 保存する前に `secretProblems` で、データソースの接続設定（`databases[].details`）に秘密らしい名前の項目が伏せていない値のまま残っていないか（名前は上と同じ）、文字列に伏せていない `password=…` や `://user:pass@` が残っていないか、Metabase が伏せた印（`**MetabasePass**`）が出力のどこかに残っていないかを確かめ、残っていれば保存しません
- 自動で伏せるのは、データソースの接続設定だけです。SQL の中や、説明（`description`・`caveats`）、テキストの区画などに人が書いた秘密情報は除けません。出力は作業用 PC の `work/` に置き、外へ持ち出さないでください

## 権限（Q6・R6・指摘 12）

`permissions` に、読み出したままの 0.48 の旧形式で出します。

```jsonc
"permissions": {
  "format": "v0.48",
  "groups": [{ "id": 1, "name": "All Users" }],          // グループ名だけ（メンバーは出さない）
  "data": { "1": { "2": { "data": { "native": "write", "schemas": "all" }, "download": { … } } } }, // グループ → データソース
  "collections": { "1": { "root": "write", "3": "read" } }  // グループ → コレクション
}
```

出力の `notes` に、次の注記を入れます。

- 0.48 の旧形式であること（`data` の `native`・`schemas`。新しい版の `view-data`・`create-queries` とは違う）
- OSS 版では、`download`（ダウンロード）・`data-model`（データモデルの編集）・`details`（データソースの管理）の権限と、行単位の制限（sandboxed）・block は変えられないこと（有料版の機能。読み出したとおりに残す）
- グループの名前だけを添え、メンバーは出していないこと

## 指紋（F-4、#65）

`fingerprints` に、コレクション・質問・ダッシュボード・セグメント・メトリックの 1 件ごとに、出力した中身の指紋を入れます（ID → 指紋）。毎回変わる項目を除いた中身から取るので、同じ構成なら同じ値です。出力を直して読み込む F-4 の入り口で、直した項目と、出力のあとにサイトで変わったものを見分けるのに使います（[f4-changes.md](f4-changes.md)）。3-2 の突き合わせでは使いません。

## ID の持ち方と、除く項目（決めたこと）

- **ID は Metabase の ID のまま出します。** 棚卸しや、付け替えの記録・実行記録と突き合わせるのに、同じサイトの ID がそのまま要るためです。そのうえで `names` に、種類ごとに ID と名前の対応を入れます（テーブルは「データソース名/スキーマ.テーブル」、列は「…テーブル.列」）。段階 3 の突き合わせ（3-2）でサイトや作り直しで ID が違うときは、`names` で ID を名前に置き換えてから比べます（置き換え方は [config-compare.md](config-compare.md)）
- **毎回変わる項目は除きます。** 同じ構成なら同じ文字列になるようにし、差分確認でそのまま比べられるようにするためです。除くのは、`created_at`・`updated_at`・`last-edit-info`・`last_query_start`・`last_used_at`・`last_analyzed`・`average_query_time`・`view_count`・`cache_invalidated_at`・`initial_sync_status`・`fingerprint`・`fingerprint_version`・`can_write`・`can-manage`・`can_upload`・`dashboard_count`・`parameter_usage_count`・`moderation_reviews`・`metabase_version`・`param_values`・`param_fields`・`schedules` です（どの深さにあっても除く。一覧は `configExport.ts` の `VOLATILE_KEYS`）。権限の `revision` は、権限のうち `groups` だけを取り出すことで除いています
- **人に当たる項目は除きます**（K-5 でユーザーは範囲外）：`creator`・`creator_id`・`made_public_by_id`・`personal_owner_id`
- **並びを決めます。** オブジェクトの項目は名前順にします。一覧（データソース・テーブル・列・コレクション・質問・ダッシュボードとその区画・セグメント・メトリック・グループ）は ID 順に並べます。そのほかの配列（列の並びを表す `result_metadata`、系列の順など）は並びに意味があるので変えません
- **`entity_id` は残します。** 同じものかを見分ける ID で、同じサイトでは変わりません。3-2 で作り直したものを比べるときは、`id` と同じく比べる対象から除きます
- 読み出した日時（`exportedAt`）とサイト（`site`）は、出力の一番上にだけ入れます。比べるときはこの 2 つを除きます

## 読み出しを止めたとき

「途中で止める」を押すと、次の読み出しの前で止め、読み出しかけたものは使いません（画面には何も出さず、保存もできない）。もう一度はじめから読み出します。

## 確かめ方

- 単体テスト：`tool/test/configExport.test.ts`（K-5 の範囲、秘密情報を含めないこと、権限の形と注記、除く項目と並び、ID と名前の対応、個人用コレクション、読み出す API と中断）
- 結合テスト：`tool/integration/configExport.int.test.ts`（検証環境から出力し、データソースのパスワードと管理者の情報が入っていないこと、続けて 2 回読み出すと同じ文字列になることを確かめる）
