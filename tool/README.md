# tool/ - Metabase DB 移行支援ツール

サイトごとに、Metabase のデータソースを旧 DB から新 DB へ付け替える作業を支援する画面です。既存の `app/` を元に、殻（画面・状態管理・中継）を作り直し、芯（`app/src/core/`）を移植して作ります。計画と決定は [docs/tool/](../docs/tool/README.md) にあります。

今は段階 1 の骨組みです。芯の移植は #8、画面は段階 2 で足します。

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
