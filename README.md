# test-metabase-migration

Metabase（OSS 版）を、旧環境から新環境へ移すための手順書と移行スクリプトです。手順書は 2 つあり、どちらか一方だけを使います。

- **API 方式**（基本）：Metabase API で中身を移します。データベースの中身や Metabase のアプリケーション DB はコピーせず、新環境は新しい DB に接続します
- **内部 DB コピー方式**（API 方式がとれない場合）：Metabase のアプリケーション DB を丸ごと新環境へ移し、データの接続先を新しい DB に付け替えます

## 中身

| ファイル | 内容 |
|---|---|
| [docs/metabase-migration-runbook.md](docs/metabase-migration-runbook.md) | 移行手順書（正本の Markdown） |
| [docs/metabase-migration-runbook.html](docs/metabase-migration-runbook.html) | 説明用の資料（上の Markdown から作った HTML。ブラウザで開くだけで読めます） |
| [docs/metabase-migration-runbook-appdb.md](docs/metabase-migration-runbook-appdb.md) | 別の方法の手順書：内部 DB コピー方式（API 方式がとれない場合に使う。内部 DB を丸ごと移し、接続先を新 DB に付け替える） |
| [docs/metabase-migration-runbook-appdb.html](docs/metabase-migration-runbook-appdb.html) | 上の手順書の HTML |
| [app/](app/README.md) | データソース付け替えアプリ（同じ Metabase の中で、旧データソースを使う質問などを新データソースへ向け直す画面。旧 Metabase の中身を新 Metabase へ移す「環境の移行」〔Python の移行スクリプトと同じ、読み出し・棚卸し・登録・確認〕も画面でできる。React + TypeScript） |
| [scripts/mb_migrate.py](scripts/mb_migrate.py) | 移行スクリプト（export → import → verify、棚卸しの一覧を作る inventory。Python 3 の標準ライブラリだけで動きます） |
| [scripts/build_html.sh](scripts/build_html.sh) | Markdown から HTML を作るスクリプト（pandoc 3.x を使います） |
| docs/assets/ | HTML の見た目（CSS）とひな形 |

## 使い方の要点（API 方式）

```bash
source env.sh                                   # 接続先とログインする管理者（手順書 6.2）
python3 scripts/mb_migrate.py export --run-queries
python3 scripts/mb_migrate.py import --db-map <旧DBのID>:<新DBのID>
python3 scripts/mb_migrate.py verify
```

旧環境の棚卸しには、`export` のあとに `python3 scripts/mb_migrate.py inventory` を実行します。移行対象、質問が使うテーブルとクエリ、フィルターの定義、データソースの定義などの一覧を、Excel で開ける CSV で `export/inventory/` に作ります（手順書 5.1）。

詳しくは手順書を見てください。

## 手順書を直したとき

Markdown を直したら、HTML を作り直してから一緒にコミットします。

```bash
bash scripts/build_html.sh                                          # 全部の手順書
bash scripts/build_html.sh docs/metabase-migration-runbook-appdb.md # 1 つだけ
```

## 動作を確かめた環境

- API 方式（手順書と `scripts/mb_migrate.py`）：Metabase OSS v0.48.5（旧・新とも）、データの DB は PostgreSQL 15
- 架空のデータで、質問（クエリビルダー・SQL・フィールドフィルター・スニペット）、モデル（列の表示名の編集を含む）、モデルを元にした質問、セグメントとメトリック、ダッシュボード（タブ・フィルター・テキストカード・ダッシュボード専用の質問）、テーブルと列のメタデータ、設定、グループ・ユーザー、コレクションとデータの権限が移ることを確かめています
- 新環境ではテーブルと列の ID が旧環境と違う状態にして、ID の付け替えを確かめています
- 内部 DB コピー方式の手順書（appdb）：Metabase OSS v0.48.5、内部 DB は PostgreSQL 15（H2 からの移し替えと暗号化のキーを含む）。はじめは v0.65.7.4・PostgreSQL 16 で確かめています
- データソース付け替えアプリ：Metabase OSS v0.48.5（ログインでつなぐ）と v0.65.7.4（API キーでつなぐ）
