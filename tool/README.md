# tool/ - Metabase DB 移行支援ツール

サイトごとに、Metabase のデータソースを旧 DB から新 DB へ付け替える作業を支援する画面です。既存の `app/` を元に、殻（画面・状態管理・中継）を作り直し、芯（`app/src/core/`）を移植して作ります。計画と決定は [docs/tool/](../docs/tool/README.md) にあります。

今は段階 1 です。芯（`src/core/`）は `app/src/core/` から中身を変えずに移しました（#8）。形の変更（計画の組み立て、実行計画、記録の形）は #10〜#13、画面は段階 2 で足します。

計画の組み立ては `src/core/switchPlan.ts` の `buildSwitchPlan` です（#10。`app/src/App.tsx` の画面の中にあった手順を移したもの）。

| 移したもの | 移していないもの |
| --- | --- |
| `core/` の `types`・`mapping`・`remap`・`plan`・`backup`、`core/migrate/` の `bundle`・`inventory`・`idmap`・`record`・`same` | `core/migrate/importSteps.ts`（別の Metabase への登録。付け替えには使わない）、`api/`（実行と通信。#11 で形を変えて移す） |

## 使い方（開発）

必要なもの：Node.js 22 以上

```sh
cd tool
npm ci
npm run dev        # http://localhost:5174
npm run lint
npm run typecheck
npm test
npm run build
```

## リポジトリに入れないもの

本番の接続先や中身が分かるファイルは、作業用 PC だけに置きます（`.gitignore` で除外）。

- サイト定義：`sites.json`（形は `sites.example.json` を参照）
- DB の対応表・実行記録・読み出した構成・出力したスクリプト：`work/` に書き出す
