# 記録の形（書き換える前の記録と実行記録）

付け替える前に、書き換えるものの今の定義を JSON で保存します。「元に戻す」は、この記録を読み込んで送り直します。実行の結果（`results`）を足したものが、企画書 F-8 の実行記録になります（サイト・日時・実行者・対象・結果）。#12 で決めました。

- 型と読み込みは `tool/src/core/backup.ts`（`makeBackup`・`parseBackup`）です
- サイトと実行者の読み取りは `tool/src/api/site.ts`（`siteInfo`・`executorOf`）です
- 元に戻す呼び出しの一覧は、この記録から作ります（[execution-plan.md](execution-plan.md) の `buildRollbackPlan`）

## 形（version 2）

```jsonc
{
  "kind": "metabase-source-switch-backup",
  "version": 2,
  "createdAt": "2026-12-03T00:00:00.000Z",   // 記録を取った（書き換える前の）日時
  "site": { "name": "test-site-1", "uuid": "…", "url": "http://localhost:3000" },
  "executor": { "via": "session", "email": "admin@example.com" },
  "pairs": [                                 // サイトの中の旧新の組（R1：1 回の実行で全部の組を送る）
    {
      "oldDb": { "id": 2, "name": "旧1（販売）" },
      "newDb": { "id": 5, "name": "新1（販売）" },
      "cards": [{ "id": 17, "name": "…", "before": { "dataset_query": { … }, "visualization_settings": { … } } }],
      "meta": [{ "kind": "field", "id": 120, "label": "…", "before": { "description": null } }],
      "permissions": [{ "groupId": "3", "groupName": "…", "before": { "data": { … } } }]
    }
  ],
  "dashboards": [{ "id": 9, "name": "…", "before": { "dashcards": [ … ], … } }],
  "planId": "0a1b2c3d4e5f60",                // 計画の指紋（同じ計画を 2 回送らないため）
  "results": {                               // 実行したあとに足す（実行記録）
    "items": [{ "kind": "質問", "id": 17, "name": "…", "ok": true }],
    "runs": [{ "id": 17, "name": "…", "before": { … }, "after": { … }, "same": true }],
    "total": 14, "stopped": false,
    "created": [{ "kind": "segment", "id": 30, "name": "…" }],
    "startedAt": "…", "finishedAt": "…"
  }
}
```

| 項目 | 中身 |
| --- | --- |
| `site` | 記録を取った Metabase。`name` はサイト定義（`sites.json`）の名前、`uuid` は Metabase の site-uuid（同じ Metabase かを見分ける）、`url` は接続先 |
| `executor` | 実行した人（下の「実行者」） |
| `pairs` | 旧新の組ごとの、質問・メタデータ・権限の書き換える前の値。1 つ以上 |
| `dashboards` | ダッシュボードの書き換える前の値。サイトで 1 回だけ送るので、組ではなくサイトに付ける。複数の組の質問を載せていても 1 つ（サイトの計画 `buildSitePlan` のもの） |
| `planId` | 計画の指紋（`core/guards.ts` の `planIdOf`）。`pairs` と `dashboards`（書き換える前の定義）から作るので、同じ抽出から作った計画は同じ指紋になる。同じサイトで、この指紋の計画を 1 件でも送った記録があれば、実行計画を作らない（S3、#27）。#27 より前に保存した記録にはない（ないものとは比べない） |
| `rollback` | 元に戻した結果（`withRollback` で足す。形は `results` と同じ）。失敗なく、途中で止めずに戻し終えた記録は、同じ計画の再実行の確かめ（S3）で数えない。元に戻すと定義が書き換える前に戻り、読み直して作り直した計画が同じ指紋になるため |
| `results` | 実行の結果。送ったものごとの成否（対象と結果）、前後の質問の実行結果、作ったセグメント・メトリック（元に戻すときに外す）、始めた時刻と終えた時刻。送る前に確かめたらもう済んでいたので送らなかったもの（[execution-plan.md](execution-plan.md) の「もう済んでいるかの確かめ」、#42）は、`items` のその行に `"done": true` が付く（`ok` は `true`）。#42 より前の記録にはない |
| `upgradedFrom` | 前の形の記録を読み込んで直したときだけ `1` |

権限の `before` は、書き換える前に権限がなかった項目を「なし」で埋めた値です（書いていない項目は送っても消えないため）。

## 実行者（R3・R5）

| つなぎ方 | `executor` |
| --- | --- |
| 管理者のメールアドレスとパスワードでログイン | `{ "via": "session", "email": "<ログインした作業用管理者のメールアドレス>" }`（R3） |
| API キー（v0.49 以降） | `{ "via": "api-key", "label": "<キーの名前>" }` |
| 前の形の記録 | `{ "via": "unknown" }` |

**API キーでつないだときの注記（R5）**：Metabase から見た実行者はキー（キーに付いたユーザー）になります。記録に残るのはキーの名前だけで、だれが実行したかは分かりません。だれが実行したかを残したいときは、ログインしてつないでください。API キーでのつなぎ方は v0.49 以降でまだ確かめていません（R5：画面では「未検証」と出す。段階 2）。

## 前の形の記録（version 1）

既存の画面（`app/`）が保存した記録は version 1 です。旧新の組が 1 つで、サイトと実行者がありません。読み込むときに version 2 に直します。

- `pairs` は、記録にあった組 1 つ
- `site` は `{ "name": "", "uuid": null, "url": "<記録の metabaseUrl>" }`。site-uuid が分からないので、元に戻すときは URL で同じ Metabase かを比べる（S12）
- `executor` は `{ "via": "unknown" }`
- `upgradedFrom: 1` を付ける

元に戻す呼び出しは、直す前と同じものになります（単体テストで確かめています）。

知らない版（version 3 など）の記録は、「この記録の形（version 3）は、このツールでは読めません。記録を保存したときの版のツールで元に戻してください」と出して読みません。

## 確かめ方

単体テスト `tool/test/backup.test.ts`（組を複数持つ形、ダッシュボードを 1 つにまとめること、元に戻す呼び出し、欠けた記録、前の形、知らない版、実行者の読み取り）

## 記録を使う前の確かめ（#27）

| 確かめ | 関数 | 止めるとき |
| --- | --- | --- |
| 同じ計画を 2 回送らない（S3） | `rerunStop`（`buildSiteExecutionPlan(sp, { site, records })` と実行器の `executeSite` の中で呼ぶ） | 同じ指紋（`planId`）の計画を、同じサイトで 1 件でも書き換えた記録がある。書き換える前に止めた記録・送ったがすべて失敗した記録・元に戻し終えた記録（`rollback`）は数えない。サイトは、どちらにも `uuid` があれば `uuid` で、なければ `url` で比べる（止める側に倒す） |
| 別のサイトの記録では元に戻さない（S12） | `rollbackSiteStop`（`buildRollbackPlan(b, current)` と実行器の `rollback` の中で呼ぶ） | 記録の `site` と、いまつないでいるサイトが違う。どちらにも `uuid` があれば `uuid` だけで比べる。記録に `uuid` があるのに、いまつないでいる Metabase から取れないときも止める。記録に `uuid` がない（前の形）ときは `url` で比べる（空の URL どうしは同じとみなさない） |
| サイトの取り違え（F-6） | `checkSiteIdentity(site, known)` | ログインのあとに取った site-uuid が、前の記録で別の名前だったサイトのものと同じ、または同じ名前だったサイトのものと違う。site-uuid が取れないときは、前の記録で同じ名前のサイトに site-uuid があれば止め、なければ確かめるよう知らせる |

指紋が見るのは「書き換える前」だけです。対応のし直し（書き換えたあとの値や、新のテーブルに作るセグメント・メトリック）だけを変えた計画は同じ指紋になり、一部の質問を外した計画は違う指紋になります。同じ抽出での実行し直しは、画面が前の段を固めることでも防ぎます（#29）。

確かめ方：単体テスト `tool/test/guards.test.ts`

## DB の対応表（#29）

付け替えの画面の「DB の対応表を保存」で書き出すファイルです。サイトの中の旧→新の組と、組ごとに手で決めた対応を持ちます。本番の DB 名を含むので、作業用 PC の `work/` に置き、リポジトリには入れません（Q5）。

```json
{
  "kind": "metabase-db-pairs",
  "version": 1,
  "site": "test-site-1",
  "savedAt": "2026-12-03T00:00:00.000Z",
  "pairs": [
    {
      "oldDb": { "id": 2, "name": "旧1（販売）" },
      "newDb": { "id": 5, "name": "新1（販売）" },
      "include": true,
      "overrides": { "tables": {}, "fields": {}, "schemaRename": null }
    }
  ]
}
```

- `site` はサイト定義の名前です。いまつないでいるサイトと違えば読み込みません
- 組の `id` が今のサイトにない、または `name` が今のサイトの名前と違うときも読み込みません（別のサイトの対応表を取り違えて読むのを防ぐ。F-6）
- `include` は計画に入れるか（R1）、`overrides` は組ごとに手で決めた対応（形は「手で決めた対応を JSON で保存」と同じ）です

確かめ方：単体テスト `tool/test/switchModel.test.ts`


## 登録の記録（#30）

データソースの一括登録（F-2）の記録は、付け替えの記録とは別の形（`kind: "metabase-database-registration"`）です。形とパスワードを入れないことは [registration.md](registration.md) の「登録の記録」にあります。登録した直後にデータの権限を外したときは、外したグループの名前を `revokedGroups` に残します（#80。この項目のない前の記録は、外していないものとして読みます）。実行の結果（`results`）は、上の実行記録と同じ形です。

## F-4 の変更の記録（#61）

F-4 の変更（[execution-plan.md](execution-plan.md) の「F-4 の変更」）の記録は、付け替えの記録とは別の形（`kind: "metabase-change-record"`）です。送る前に今の定義を読んで作り、保存してから送ります（付け替えの S2 と同じ）。元に戻すときは、この記録の `before` と `results.created` を使います。

```jsonc
{
  "kind": "metabase-change-record",
  "version": 1,
  "createdAt": "2026-12-04T00:00:00.000Z",   // 記録を取った（送る前の）日時
  "site": { "name": "test-site-1", "uuid": "…", "url": "http://localhost:3000" },
  "executor": { "via": "session", "email": "admin@example.com" },
  "changes": [
    { "op": "create", "kind": "collection", "name": "移行の直し", "body": { "name": "移行の直し", "color": "#509EE3" } },
    { "op": "update", "kind": "card", "id": 17, "name": "注文の数", "body": { "description": "直した" }, "before": { "description": null } },
    { "op": "archive", "kind": "dashboard", "id": 20, "name": "古いダッシュボード", "before": { "archived": false } },
    { "op": "update", "kind": "permissions", "name": "閲覧者：新2", "groups": { "5": { "2": { "data": { "schemas": "all" } } } }, "before": { "5": { "2": null } } }
  ],
  "planId": "0a1b2c3d4e5f60",                // 変更の指紋（同じ変更を 2 回送らないため）
  "results": { /* 送ったあとに足す。上の実行記録と同じ形。追加したものは created に入る */ },
  "rollback": { /* 元に戻したあとに足す。同じ形 */ }
}
```

- `before` は、変更なら変える項目の今の値、アーカイブなら `{ "archived": false }`、権限なら変えるグループ・相手の今の値（権限がなく、グラフに出てこなかったものは `null`）です。データの権限は、送る種類（`data`）の分だけを残します（送らない `download` などを、元に戻すときに送らないため。OSS 版は送ると 402。#70）
- 実行記録の `created` の `kind` は、付け替えで作るもの（`segment`・`metric`）に加えて、`card`・`dashboard`・`collection` も入ります
- 変える相手が読めない、もうアーカイブされている、同じ相手を 2 回変える、などのときは、記録を作らずに止めます。変更の形の誤り（ID がないなど）は、今の定義を読みに行く前に止めます
- 記録を読み込むときは、画面で保存したものも、スクリプトの実行記録（下）の `backup` に入ったものも読みます。形が違えば止めます
- 同じ種類・同じ名前の追加が 2 つあるときは、あとの変更から戻すので、あとに作ったものからアーカイブします

## スクリプトの実行記録（#43）

書き出したスクリプト（F-5）で送ったときの記録は `kind: "metabase-script-result"` です。形と、二重実行の防止での使い方は [script.md](script.md) の「実行記録」にあります。実行の結果（`results`）は、上の実行記録と同じ形です。

付け替え・元に戻すのスクリプトの記録には、`backup` に上の形の記録（version 2）が入ります。付け替えなら `results`、元に戻すなら `rollback` を足したものです。「元に戻す」の画面と「サイトにつなぐ」の「前の実行記録を読み込む」でスクリプトの記録を読み込むと、この `backup` を読みます（#44）。`backup.executor` は書き換える前の記録を取った人、外側の `executor` はスクリプトを流した人です。
