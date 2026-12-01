---
title: Metabase 移行手順書（内部 DB コピー方式）
subtitle: Metabase の内部 DB をそのまま新環境へ移し、接続先を新 DB に付け替える
lang: ja
---

# 1. はじめに

## 1.1 この手順書の目的

この手順書は、**Metabase（無償の OSS 版）** を旧環境から新環境へ移すための、もう 1 つの方法をまとめたものです。
Metabase を初めて触る人でも、上から順に読んで作業すれば、移行を最後まで終えられるように書いています。

> **API 方式の手順書との関係**
> このリポジトリには、Metabase API で中身を 1 件ずつ移す「API 方式」の手順書（`docs/metabase-migration-runbook.md`）があります。移行は API 方式で行うのが基本です。
> この手順書は、API 方式がとれない場合に使う**別の方法**です。2 つの手順書は、どちらか一方だけを使います。

## 1.2 この方式の考え方

Metabase は、作った質問・ダッシュボード・ユーザー・設定を、**内部 DB**（アプリケーション DB）という専用のデータベースに保存しています。
この方式では、旧環境の内部 DB を**丸ごとコピー**して新環境の Metabase につなぎ、そのあとで、分析するデータの**接続先だけを新 DB に付け替え**ます。

| 項目 | この手順書での扱い |
|---|---|
| Metabase の内部 DB | 旧から新へ**丸ごとコピーします** |
| 分析するデータ（DB の中身） | **コピーしません**。新 DB に用意済みであることが前提です |
| 新 DB への接続 | 新環境で、DB の接続先を新 DB に付け替えます（画面または Metabase API） |
| Metabase API | 接続先の付け替え、同期、確認に使います |
| OSS 版（無償） | 有償版だけの機能は使いません |

## 1.3 API 方式との違い

| 比べる点 | 内部 DB コピー方式（この手順書） | API 方式 |
|---|---|---|
| 移るもの | **すべて**（パスワード、購読、アラート、メールの設定、個人用コレクション、履歴も） | 質問・ダッシュボードなど。パスワードや購読は手作業 |
| ユーザーのパスワード | **そのまま使える** | 再設定が必要 |
| テーブルや列の ID | **変わらない**（名前が同じなら） | 新しい ID に付け替える |
| 必要な権限 | 旧・新の**内部 DB を直接操作する権限**（バックアップと復元） | 旧・新の Metabase の管理者だけ |
| 旧環境を止める時間 | **必要**（コピーを取る間、30 分〜） | 編集を止めるお願いだけで済む |
| 新環境のバージョン | 旧と**同じか新しい**こと（必須） | 旧と同じか新しいことを推奨 |

## 1.4 対象の読者

- Metabase を使ったことはあるが、管理や移行はしたことがない人
- コマンドを打つ作業（ターミナル）に少し慣れている人（コマンドは全部コピーして貼り付けられる形で載せています）
- 内部 DB のバックアップと復元は、**DB の管理者と一緒に**作業することを勧めます

## 1.5 この手順書の読み方

- `このような枠` の中は、そのまま入力する文字やコマンドです
- `<旧環境のURL>` のように `< >` で囲んだ部分は、**自分の環境の値に置き換えて**入力します
- 「**確認**」と書いた所では、表示が手順書と同じかを必ず確かめてから次へ進みます
- 「**管理**」は Metabase の管理画面のことです。画面右上の歯車のアイコンを押し、メニューの「管理者設定」で開きます
- 用語が分からないときは、[付録 A 用語集](#付録-a-用語集) を見てください

# 2. 移行の全体像

## 2.1 何をどこへ移すか

```
  旧 Metabase ──▶ 旧の内部 DB ──(1) バックアップ──▶ バックアップファイル
                                                        │
                                                   (2) 復元
                                                        ▼
  新 Metabase ──▶ 新の内部 DB（中身は旧と同じ）
      │
   (3) 接続先を付け替え（画面または API）
      ▼
    新 DB  ※データは用意済み。付け替えたあとは旧 DB にはつながない
```

1. 旧 Metabase を止めて、旧の内部 DB のバックアップを取ります
2. バックアップを新の内部 DB に復元し、新 Metabase をそこにつないで起動します
3. 新 Metabase の中で、データの接続先を旧 DB から新 DB に付け替えます

> **起動してから付け替えるまでの間に注意**：(2) で起動した直後の新 Metabase は、接続先・サイト URL・購読の設定が**旧のまま**です。この間に旧 DB を読みに行ったり、購読メールを送ったりしないよう、6.5 の手順で備えます。

## 2.2 実機で確かめたこと

この手順は、Metabase OSS **v0.48.5**（内部 DB は **PostgreSQL 15**）で、架空のデータを使って確かめています（はじめは v0.65.7.4・PostgreSQL 16 で確かめ、v0.48.5 で確かめ直しました）。

- 接続先を新 DB に付け替えて同期したあとも、**テーブルと列の ID は旧と同じ**でした。Metabase の同期は、スキーマ名・テーブル名・列名で既存の情報に対応づけるためです
- 質問（クエリビルダー、SQL、モデル、モデルを元にした質問）とダッシュボードのフィルターが、そのまま動きました。新 DB だけに入れた行が結果に出ることで、新 DB を見ていることも確かめています
- ユーザーは**旧のパスワードのまま**ログインできました。グループと権限もそのまま残りました
- 内部 DB が H2 の場合も、`load-from-h2` で PostgreSQL に移してから起動できました。暗号化のキー（`MB_ENCRYPTION_SECRET_KEY`）を使っている H2 でも、同じキーを渡せば移せて、DB の接続情報も読めました
- `pg_dump` と `pg_restore` は、PostgreSQL 16 のクライアントで、PostgreSQL 15 の内部 DB に対して使えました
- API で接続先の一部（ホストなど）だけを送っても、追加の接続オプションやスキーマの絞り込みの設定は残りました。ただし版によって動きが違う可能性があるため、この手順書では今の設定を取り出して必要な所だけ変える方法をとります（6.7）

## 2.3 作業の流れと目安の時間

| 順番 | 作業 | 章 | 目安 | 旧環境 |
|---|---|---|---|---|
| 1 | 前提条件を確かめる | 3 章 | 30 分 | 動いている |
| 2 | 作業環境を用意する | 4 章 | 30 分 | 動いている |
| 3 | 事前準備（棚卸し、記録、案内） | 5 章 | 1 時間 | 動いている |
| 4 | 旧を止めてバックアップ、新へ復元 | 6.1〜6.4 | 30 分〜 | **止める** |
| 5 | 新を起動し、接続先の付け替えと設定の変更 | 6.5〜6.9 | 30 分 | 止めたまま |
| 6 | 移行後の確認 | 8 章 | 1 時間 | 止めたまま |
| 7 | 切り替えと後片付け | 9 章 | 30 分 | 止めたまま |

※ バックアップと復元の時間は、内部 DB の大きさで変わります（質問やダッシュボードが数百件なら数分です）。

# 3. 前提条件

作業を始める前に、次の項目を**すべて**確かめてください。1 つでも満たしていないものがあれば、先にそれを整えます。

## 3.1 環境についての前提

| # | 前提条件 | 確かめ方 |
|---|---|---|
| P-1 | 旧環境の Metabase が動いていて、管理者でログインできる | `<旧環境のURL>` を開いてログインできる |
| P-2 | 旧の**内部 DB の種類**が分かっている（PostgreSQL、MySQL、H2 のどれか） | 5.2 で調べる |
| P-3 | 旧の内部 DB の**バックアップを取る権限**がある（PostgreSQL なら `pg_dump`、MySQL なら `mysqldump` が使えるユーザー。H2 ならファイルをコピーできる） | DB の管理者に確認する |
| P-4 | 新環境用の**内部 DB**（空のデータベース）が用意されていて、復元する権限がある。種類は PostgreSQL を勧める | DB の管理者に確認する |
| P-5 | 新環境の Metabase を、**旧と同じバージョン**で起動できる（新しい版にする場合も、まず同じ版で移してから上げることを勧める） | 5.2 で旧のバージョンを調べる |
| P-6 | 旧で `MB_ENCRYPTION_SECRET_KEY` を設定している場合、**その値が分かっている** | 5.2 で調べる。値がないと新環境が正しく動かない（10 章） |
| P-7 | 新 DB に、旧 DB と**同じスキーマ名・テーブル名・列名**でデータが入っている | 新 DB の管理者に確認する（違う場合は 7 章） |
| P-8 | 新環境の Metabase サーバーから新 DB へ接続できる | 6.7 の接続の確認で分かる |
| P-9 | 新 DB の接続情報（ホスト、ポート、DB 名、ユーザー名、パスワード）が分かっている。付け替える DB が複数ある場合は、その全部 | 新 DB の管理者から受け取る |

## 3.2 人と時間についての前提

| # | 前提条件 |
|---|---|
| P-10 | 作業する人が、旧環境の Metabase の**管理者**である |
| P-11 | **旧環境を止める時間**（30 分〜数時間）を決めて、利用者に知らせてある |
| P-12 | 困ったときの相談先（内部 DB の管理者、新 DB の管理者、サーバーの管理者）が決まっている |

## 3.3 守ること

- **旧の内部 DB は読むだけ**です。バックアップを取るだけで、旧の内部 DB の中身は変えません。うまくいかないときは、旧環境を起動し直せば元どおりです（9.3）
- **旧と新を同時に動かさない**でください。中身が同じなので、購読メールやアラートが二重に送られます。新環境を起動する前に、旧環境が止まっていることを必ず確かめます
- バックアップファイルには、ユーザーの情報や DB の接続情報が入っています。**人に渡さない**でください。作業が終わったら、保管の決まりに従って保管または削除します
- パスワードと暗号化のキーは、**コマンドに直接書かない**でください（シェルの履歴に残ります）。この手順書では、聞かれたときに入力するか、自分だけが読めるファイル（5.1）から読み込みます
- 新環境の Metabase を起動すると、内部 DB は自動でその版の形に更新されます。**更新後は古い版では開けません**。復元前のバックアップファイルは必ず残します

# 4. 作業環境

## 4.1 作業の場所の全体図

```
  旧 Metabase サーバー ──▶ 旧の内部 DB ─┐
                                        │ (1) バックアップ（作業用 PC または DB サーバーで実行）
  作業用 PC ・psql / pg_dump ◀──────────┘
            ・curl / jq      ──(2) 復元──▶ 新の内部 DB ◀── 新 Metabase サーバー ──▶ 新 DB
            ・ブラウザ       ──(3) API（HTTPS）────────────────▶ 新 Metabase
```

- **作業用 PC**：コマンドを打つパソコンです。旧・新の内部 DB と、新 Metabase に接続できる場所にあることが条件です。DB サーバーに直接ログインして作業してもかまいません
- **新 Metabase サーバー**：新しく Metabase を動かすサーバーです。起動の設定（環境変数）を変えられる必要があります

## 4.2 作業用 PC に必要なもの

| ソフト | 使う目的 | 必須か | 確認のコマンド |
|---|---|---|---|
| ブラウザ | 画面での確認 | 必須 | ― |
| ターミナル（Windows は WSL を推奨） | コマンドを打つ | 必須 | ― |
| PostgreSQL のクライアント（`psql`、`pg_dump`、`pg_restore`） | 内部 DB のバックアップと復元（PostgreSQL の場合） | 内部 DB が PostgreSQL なら必須 | `pg_dump --version` |
| MySQL のクライアント（`mysqldump`、`mysql`） | 同上（MySQL の場合） | 内部 DB が MySQL なら必須 | `mysqldump --version` |
| curl | API を呼ぶ | 必須 | `curl --version` |
| jq | API の結果を見やすくする | 必須 | `jq --version` |

`pg_dump` と `pg_restore` の版は、旧・新の内部 DB の PostgreSQL のうち**新しいほうと同じか、それより新しい**ものを使います（`pg_restore` は、自分より新しい `pg_dump` で作ったファイルを読めません）。

インストールの例（Ubuntu / WSL）：

```bash
sudo apt update && sudo apt install -y postgresql-client curl jq
```

## 4.3 作業フォルダの形

```
metabase-appdb-migration/        … 作業フォルダ（自分だけが読める設定にする）
├── env.sh                       … 接続先の情報（パスワードは書かない）
├── new-metabase.env             … 新 Metabase の起動の設定（パスワードとキーを含む。人に渡さない）
├── run_all_cards.sh             … 全部の質問を実行するスクリプト（5.4 で作る）
├── backup/
│   └── metabase_old.dump        … 旧の内部 DB のバックアップ（6.3 で作る）
│                                   （MySQL は metabase_old.sql、H2 は metabase.db/ フォルダ）
├── before_tables_<DBのID>.tsv   … 付け替え前のテーブルと列の ID（6.6 で、DB ごとに作る）
├── after_tables_<DBのID>.tsv    … 付け替え後のテーブルと列の ID（6.8 で、DB ごとに作る）
├── old_results.tsv              … 旧環境での全質問の実行結果（5.4 で作る）
└── new_results.tsv              … 新環境での全質問の実行結果（8.2 で作る）
```

## 4.4 使う値の一覧（作業の前に書き出しておく）

| 値 | 例 | 自分の値 |
|---|---|---|
| 旧環境の URL | `https://metabase-old.example.com` | |
| 新環境の URL | `https://metabase-new.example.com` | |
| 旧環境の Metabase のバージョン | `v0.48.5`（5.2 で調べる） | |
| 作業に使う Metabase の管理者のメールアドレス | `admin@example.com`（パスワードは書かない） | |
| 旧の内部 DB の種類・ホスト・ポート・DB 名・ユーザー名 | PostgreSQL / `appdb-old.example.com` / `5432` / `metabase` / `metabase` | |
| 新の内部 DB の種類・ホスト・ポート・DB 名・ユーザー名 | PostgreSQL / `appdb-new.example.com` / `5432` / `metabase` / `metabase` | |
| `MB_ENCRYPTION_SECRET_KEY` | 旧と同じ値（5.2 で調べる） | （書かずに安全な場所に保管） |
| 付け替える DB の ID（Metabase の中の番号）。**複数あれば全部** | `2`、`3`（5.3 で調べる） | |
| それぞれの新 DB のホスト・ポート・DB 名・ユーザー名 | `db-new.example.com` / `5432` / `sales` / `metabase_ro` | |

ポートの番号は、PostgreSQL なら普通は `5432`、MySQL なら `3306` です。

# 5. 事前準備

旧環境が**動いている間**に行います。

## 5.1 作業フォルダと接続情報

**(1) 作業フォルダ**

作業フォルダを、**自分だけが読める**設定で作ります（バックアップファイルを置くため）。

```bash
mkdir -p ~/metabase-appdb-migration/backup
chmod 700 ~/metabase-appdb-migration
cd ~/metabase-appdb-migration
```

**(2) 接続先の情報（`env.sh`）**

`env.sh` に接続先を書きます。`< >` の部分を自分の値に置き換えます。内部 DB が **MySQL の場合は、ポートを `3306` に**変えます。

```bash
cd ~/metabase-appdb-migration
cat > env.sh <<'EOF'
export OLD_MB_URL="<旧環境のURL>"
export NEW_MB_URL="<新環境のURL>"
export MB_USER="<Metabaseの管理者のメールアドレス>"   # 内部 DB をコピーするので、新環境でも同じアカウントで入れる
export OLD_APPDB_HOST="<旧の内部DBのホスト>"
export OLD_APPDB_PORT="5432"              # MySQL なら 3306
export OLD_APPDB_NAME="<旧の内部DBのDB名>"
export OLD_APPDB_USER="<旧の内部DBのユーザー名>"
export NEW_APPDB_HOST="<新の内部DBのホスト>"
export NEW_APPDB_PORT="5432"              # MySQL なら 3306
export NEW_APPDB_NAME="<新の内部DBのDB名>"
export NEW_APPDB_USER="<新の内部DBのユーザー名>"
EOF
cat >> env.sh <<'EOF'

# Metabase にログインして、セッション ID を MB_SESSION に入れる（パスワードはその場で入力する）
# 使い方: mb_login <MetabaseのURL>
mb_login() {
  local pw
  read -rsp "Metabase の管理者のパスワード: " pw; echo
  MB_SESSION=$(jq -n --arg u "$MB_USER" --arg p "$pw" '{username: $u, password: $p}' \
    | curl -s -X POST "$1/api/session" -H "Content-Type: application/json" -d @- | jq -r '.id // empty')
  export MB_SESSION
  if [ -n "$MB_SESSION" ]; then echo "ログインしました"; else echo "ログインできませんでした。URL・メールアドレス・パスワードを確かめてください"; fi
}
EOF
chmod 600 env.sh
source ~/metabase-appdb-migration/env.sh
```

v0.48 には API キーの機能がないので、Metabase の API は**管理者のメールアドレスとパスワードでログイン**して使います。`mb_login` を実行するとパスワードを聞かれ、ログインできると、API を呼ぶための**セッション ID**（`MB_SESSION`）が入ります。パスワードはファイルにもシェルの履歴にも残りません。
DB のパスワードも `env.sh` に書かず、コマンドの実行時に聞かれたら入力します。

> **ログインに使うアカウント**：Metabase の「管理者」グループのアカウントで、**メールアドレスとパスワードでログインできる**ものを使います（Google サインインや LDAP だけでログインしているアカウントは使えません）。

> **ターミナルを開き直したときは**、毎回 `source ~/metabase-appdb-migration/env.sh` を実行し、`mb_login` でログインし直します。セッション ID は 14 日（Metabase の既定）で切れます。API が `Unauthenticated` や `401` を返したら、ログインし直します。

**(3) 新 Metabase の起動の設定（`new-metabase.env`）**

新 Metabase の起動（6.5）と、H2 からの移し替え（6.4.3）で読み込むファイルです。パスワードと暗号化のキーを含むので、コマンドに直接書かず、**テキストエディタで**作ります（例：`nano new-metabase.env`）。中身は次のとおりです。値は `"` で囲まずに書きます。

```
MB_DB_TYPE=postgres
MB_DB_HOST=<新の内部DBのホスト>
MB_DB_PORT=5432
MB_DB_DBNAME=<新の内部DBのDB名>
MB_DB_USER=<新の内部DBのユーザー名>
MB_DB_PASS=<新の内部DBのパスワード>
MB_ENCRYPTION_SECRET_KEY=<旧と同じ値。旧で使っていなければこの行を消す>
MB_SITE_URL=<新環境のURL。旧で MB_SITE_URL を使っていなければこの行を消す>
```

- 新の内部 DB が MySQL の場合は、`MB_DB_TYPE=mysql`、`MB_DB_PORT=3306` にします
- 5.2 で見つけた、旧のそのほかの `MB_` で始まる設定のうち、新環境でも要るものを書き足します

保存したら、自分だけが読めるようにします。

```bash
chmod 600 ~/metabase-appdb-migration/new-metabase.env
```

## 5.2 旧環境の情報を調べる

**(1) バージョン**

旧環境にログインしてから、版を調べます。

```bash
mb_login "$OLD_MB_URL"
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$OLD_MB_URL/api/session/properties" | jq -r '.version.tag'
```

表示された版（例：`v0.48.5`）を、4.4 の表に書きます。新環境はこの版で起動します。何も表示されないときは、URL を確かめ、`mb_login` でログインし直します。

**(2) 内部 DB の種類と、暗号化のキー**

旧 Metabase の起動の設定（環境変数）を、サーバーの管理者と一緒に確かめます。Docker で動かしている場合の例：

```bash
docker inspect <旧Metabaseのコンテナ名> --format '{{range .Config.Env}}{{println .}}{{end}}' | grep '^MB_'
```

| 環境変数 | 意味 |
|---|---|
| `MB_DB_TYPE` | 内部 DB の種類。`postgres` か `mysql`。**ない場合は H2**（Metabase に組み込みの DB） |
| `MB_DB_HOST`、`MB_DB_PORT`、`MB_DB_DBNAME`、`MB_DB_USER` | 内部 DB の場所 |
| `MB_DB_FILE` | H2 の場合のファイルの場所（ない場合は、Metabase を起動したフォルダの `metabase.db`） |
| `MB_ENCRYPTION_SECRET_KEY` | 保存した接続情報などを暗号化するキー。**ある場合は、値を控える** |
| `MB_SITE_URL` | サイトの URL。**ある場合は、新環境では新しい URL にする**（環境変数で決めた値は、画面や API では変えられないため） |
| そのほかの `MB_` で始まるもの | そのほかの設定。新環境でも要るか確かめ、`new-metabase.env` に書き足す |

> **注意**：`MB_ENCRYPTION_SECRET_KEY` がある場合、新環境でも**同じ値**を設定しないと、新環境が起動しません（10 章）。

**(3) 購読とアラートが動く時間**

新環境を起動してから接続先を付け替えるまでの間に、購読メールやアラートが動かないよう、動く時間を調べておきます。旧環境の画面で、主なダッシュボードの購読（ダッシュボード右上の封筒のアイコン）と、質問のアラート（質問の右上のベルのアイコン）の送る時間を見ます。6.5〜6.9 は、これらが動かない時間に行います。

## 5.3 付け替える DB の ID を調べる

```bash
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$OLD_MB_URL/api/database" \
  | jq '.data[] | {id, name, engine, host: .details.host, dbname: .details.dbname}'
```

旧 DB を指している行の `id` を、4.4 の表に書きます（例：`2`）。

- 旧 DB を指している DB が**複数ある**場合は、その**全部**の ID を書きます。6.6〜6.8 は DB ごとに繰り返します。1 つでも付け替え忘れると、その DB は旧 DB を見続けます
- `Sample Database`（Metabase に付いている見本のデータ）は付け替えません

## 5.4 旧環境での結果を記録する

移行後に新環境と比べるため、旧環境で**全部の質問を 1 回ずつ実行**し、結果を記録します。質問が多い場合は時間がかかり、旧 DB に負荷がかかります。利用の少ない時間に行います。

まず、実行用のスクリプトを作ります（8.2 でも使います）。

```bash
cd ~/metabase-appdb-migration
cat > run_all_cards.sh <<'EOF'
#!/usr/bin/env bash
# 全部の質問を 1 回ずつ実行し、「ID、結果、行数、名前」を 1 行ずつ出す。
# 使い方: bash run_all_cards.sh <MetabaseのURL> > 結果のファイル.tsv
set -uo pipefail
url="$1"
list=$(curl -sf --max-time 60 -H "X-Metabase-Session: $MB_SESSION" "$url/api/card?f=all") \
  || { echo "質問の一覧を取れませんでした。URL を確かめ、mb_login でログインし直してください" >&2; exit 1; }
echo "$list" \
  | jq -r '.[] | select(.archived | not) | "\(.id)\t\(.name | gsub("[\t\r\n]+"; " "))"' \
  | while IFS=$'\t' read -r id name; do
      r=$(curl -s --max-time 120 -X POST -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" \
            -d '{}' "$url/api/card/$id/query" \
          | jq -r '"\(.status // "error")\t\(.row_count // 0)"' 2>/dev/null)
      [ -n "$r" ] || r=$'error\t0'
      printf '%s\t%s\t%s\n' "$id" "$r" "$name"
    done | LC_ALL=C sort -n
EOF
```

旧環境で実行します。

```bash
cd ~/metabase-appdb-migration
bash run_all_cards.sh "$OLD_MB_URL" > old_results.tsv && wc -l < old_results.tsv
```

**確認**：エラーが出ずに、質問の数（0 より大きい数）が表示されること。`質問の一覧を取れませんでした` と出た場合は、URL を確かめ、`mb_login "$OLD_MB_URL"` でログインし直してからやり直します。

`old_results.tsv` には「質問の ID、結果（`completed` なら成功）、行数、名前」が 1 行ずつ入ります。

> `failed` や `error` になる質問がある場合、移行の前から動いていない質問か、時間がかかりすぎた質問です。必須の変数に既定値がない SQL の質問もここで `failed` になります。8.2 では、旧と新で同じ結果かどうかを比べます。

## 5.5 利用者への案内

旧環境を止める日時と、止める時間を利用者に知らせます。
「移行後も、今のパスワードのままログインできます」「新しい URL は `<新環境のURL>` です」と添えると、問い合わせが減ります。

# 6. 移行手順

ここからが移行の本番です。上から順に実行します。

## 6.1 旧環境を止める

旧 Metabase を止めます。Docker で動かしている場合の例：

```bash
docker stop <旧Metabaseのコンテナ名>
```

**確認**：ブラウザで `<旧環境のURL>` が開けなくなったこと。

> 止めずにバックアップを取ると、取っている最中の変更が混ざり、中身が食い違うことがあります。必ず止めてから取ります。

## 6.2 旧の内部 DB の種類で、次の手順を選ぶ

| 旧の内部 DB | 6.3（バックアップ）と 6.4（復元）で見る節 |
|---|---|
| PostgreSQL | 6.3.1 と 6.4.1 |
| MySQL / MariaDB | 6.3.2 と 6.4.2 |
| H2（組み込み） | 6.3.3 と 6.4.3（H2 から PostgreSQL へ移す） |

## 6.3 旧の内部 DB のバックアップを取る

### 6.3.1 PostgreSQL の場合

```bash
cd ~/metabase-appdb-migration
pg_dump -h "$OLD_APPDB_HOST" -p "$OLD_APPDB_PORT" -U "$OLD_APPDB_USER" \
  -Fc --no-owner --no-acl -f backup/metabase_old.dump "$OLD_APPDB_NAME"
ls -lh backup/metabase_old.dump
```

パスワードを聞かれたら、旧の内部 DB のパスワードを入力します。
**確認**：`backup/metabase_old.dump` ができていて、大きさが 0 でないこと。

### 6.3.2 MySQL / MariaDB の場合

```bash
cd ~/metabase-appdb-migration
mysqldump -h "$OLD_APPDB_HOST" -P "$OLD_APPDB_PORT" -u "$OLD_APPDB_USER" -p \
  --single-transaction --routines --default-character-set=utf8mb4 \
  "$OLD_APPDB_NAME" > backup/metabase_old.sql
ls -lh backup/metabase_old.sql
tail -1 backup/metabase_old.sql
```

パスワードを聞かれたら、旧の内部 DB のパスワードを入力します。
**確認**：`backup/metabase_old.sql` の大きさが 0 でなく、最後の行が `-- Dump completed` で始まること（途中で止まっていない印です）。

> **クラウドの DB（Amazon RDS、Cloud SQL など）の場合**：権限の都合でエラーになるときは、`mysqldump` に `--no-tablespaces` を足します。MySQL で GTID を使っている場合は、`--set-gtid-purged=OFF` も足します（MariaDB にはこのオプションはありません）。

### 6.3.3 H2 の場合

H2 は 1 つのファイル（`〜.mv.db`）です。旧 Metabase を止めた状態で、そのファイルを `backup/metabase.db/metabase.db.mv.db` という名前でコピーします。

ファイルの場所は、5.2 で調べた `MB_DB_FILE` で決まります。

| `MB_DB_FILE` | ファイルの場所 |
|---|---|
| ない | Metabase を起動したフォルダの `metabase.db.mv.db`（公式の Docker イメージなら `/metabase.db/metabase.db.mv.db`） |
| ある（例：`/metabase-data/metabase.db`） | その値の後ろに `.mv.db` を付けたもの（例：`/metabase-data/metabase.db.mv.db`） |

Docker で動かしている場合の例です。

```bash
cd ~/metabase-appdb-migration
mkdir -p backup/metabase.db
# MB_DB_FILE がない場合
docker cp <旧Metabaseのコンテナ名>:/metabase.db/metabase.db.mv.db backup/metabase.db/metabase.db.mv.db
# MB_DB_FILE がある場合（<MB_DB_FILEの値> は 5.2 で調べた値）
# docker cp <旧Metabaseのコンテナ名>:<MB_DB_FILEの値>.mv.db backup/metabase.db/metabase.db.mv.db
ls -lh backup/metabase.db/
```

H2 のファイルを、サーバーのフォルダをコンテナに割り当てて（ボリュームで）置いている場合は、`docker cp` の代わりに、サーバー側のそのフォルダから `.mv.db` のファイルを直接コピーしてもかまいません。

**確認**：`backup/metabase.db/metabase.db.mv.db` があり、大きさが 0 でないこと。

## 6.4 新の内部 DB に復元する

新の内部 DB は、**空の**データベースに復元します。

### 6.4.1 PostgreSQL の場合

```bash
cd ~/metabase-appdb-migration
pg_restore -h "$NEW_APPDB_HOST" -p "$NEW_APPDB_PORT" -U "$NEW_APPDB_USER" \
  --no-owner --no-acl -d "$NEW_APPDB_NAME" backup/metabase_old.dump
psql -h "$NEW_APPDB_HOST" -p "$NEW_APPDB_PORT" -U "$NEW_APPDB_USER" -d "$NEW_APPDB_NAME" \
  -c "select count(*) as questions from report_card" -c "select count(*) as users from core_user"
```

**確認**：エラーが出ずに終わり、最後の 2 つの数（質問の数、ユーザーの数）が 0 でないこと。旧の内部 DB の数と比べるときは 11.15 の SQL を使います。

### 6.4.2 MySQL / MariaDB の場合

新の内部 DB（空のデータベース）は、文字コードを **utf8mb4** にして作ってあることが必要です。DB の管理者に、次の形で作ってもらいます（すでにある場合は、同じ設定か確かめてもらいます）。

```sql
CREATE DATABASE <新の内部DBのDB名> CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

復元して、件数を確かめます。

```bash
cd ~/metabase-appdb-migration
mysql -h "$NEW_APPDB_HOST" -P "$NEW_APPDB_PORT" -u "$NEW_APPDB_USER" -p \
  --default-character-set=utf8mb4 "$NEW_APPDB_NAME" < backup/metabase_old.sql
mysql -h "$NEW_APPDB_HOST" -P "$NEW_APPDB_PORT" -u "$NEW_APPDB_USER" -p "$NEW_APPDB_NAME" \
  -e "select count(*) as questions from report_card; select count(*) as users from core_user;"
```

**確認**：エラーが出ずに終わり、最後の 2 つの数（質問の数、ユーザーの数）が 0 でないこと。

### 6.4.3 H2 の場合（H2 から PostgreSQL へ移す）

H2 は本番での利用が勧められていないので、この機会に PostgreSQL へ移します。Metabase に付いている `load-from-h2` という機能を使います（OSS 版でも使えます）。
新の内部 DB（空の PostgreSQL）と、5.1 (3) の `new-metabase.env` を用意したうえで、**旧と同じ版**の Metabase のイメージで次を実行します。

```bash
cd ~/metabase-appdb-migration
docker run --rm \
  -v "$PWD/backup:/backup" \
  --env-file new-metabase.env \
  --entrypoint java \
  metabase/metabase:<旧と同じ版> \
  -jar /app/metabase.jar load-from-h2 /backup/metabase.db/metabase.db
```

- 最後の引数は、ファイル名から `.mv.db` を除いたものを指定します
- `--entrypoint java` は必ず付けます（付けないと、`Invalid database name: "/"` というエラーで止まることを確かめています）

**確認**：出力の最後のほうに `[OK]` が並び、エラーで止まっていないこと。続けて、件数を確かめます。

```bash
psql -h "$NEW_APPDB_HOST" -p "$NEW_APPDB_PORT" -U "$NEW_APPDB_USER" -d "$NEW_APPDB_NAME" \
  -c "select count(*) as questions from report_card" -c "select count(*) as users from core_user"
```

**確認**：2 つの数（質問の数、ユーザーの数）が 0 でないこと。

## 6.5 新環境の Metabase を起動する

### 6.5.1 起動の前に

起動した直後の新 Metabase は、DB の接続先・サイト URL・購読とアラートの設定が**旧のまま**です。次のどちらかで備えます。

| 方法 | やること |
|---|---|
| **A（勧める）** | 新 Metabase のサーバーから**旧 DB へつながらない**状態にしておく（ネットワークの設定。サーバーの管理者に頼む）。新から旧 DB を読みに行くことがなくなる |
| B | A ができない場合は、5.2 (3) で調べた購読とアラートが**動かない時間**に起動し、6.5〜6.9 を**間を空けずに続けて**行う |

どちらの場合も、次を確かめてから起動します。

- 旧環境が止まっていること（購読メールの二重送信を防ぐため）
- 旧で `MB_SITE_URL` を使っていた場合、`new-metabase.env` の `MB_SITE_URL` が**新環境の URL**になっていること。旧の URL のままだと、メールのリンクが旧を指し、6.9 の API でも変えられません

### 6.5.2 起動する

新 Metabase を、次の設定で起動します。

- **旧と同じ版**（5.2 で調べた版）
- 内部 DB は、6.4 で復元した**新の内部 DB**
- `MB_ENCRYPTION_SECRET_KEY` は、**旧と同じ値**（旧で使っていなければ設定しない）

これらは 5.1 (3) の `new-metabase.env` に書いてあります。Docker の場合の例です。

```bash
cd ~/metabase-appdb-migration
docker run -d --name metabase-new -p 3000:3000 \
  --env-file new-metabase.env \
  metabase/metabase:<旧と同じ版>
```

起動には 1〜3 分かかります。次のコマンドで、`起動しました` と出るまで待ちます。

```bash
until curl -s "$NEW_MB_URL/api/health" | grep -q '"ok"'; do echo "起動を待っています…"; sleep 10; done; echo "起動しました"
```

## 6.6 新環境につながるか確かめ、付け替え前の ID を記録する

内部 DB をコピーしたので、**旧環境の管理者のメールアドレスとパスワードがそのまま使えます**。新環境にログインし直してから確かめます。

```bash
cd ~/metabase-appdb-migration
mb_login "$NEW_MB_URL"
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/user/current" | jq '{email, is_superuser}'
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/session/properties" | jq -r '.version.tag'
```

**確認**：`is_superuser` が `true` で、版が旧と同じであること。

付け替える前の、テーブルと列の ID を記録します。最初の行の `DB_ID=` には、5.3 で調べた番号を入れます。**付け替える DB が複数ある場合は、DB ごとに `DB_ID=` を変えて繰り返します**（ファイルは DB ごとに分かれます）。

```bash
cd ~/metabase-appdb-migration
DB_ID=<DBのID>
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/metadata?include_hidden=true" \
  | jq -r '.tables[] | .schema as $s | .name as $t | .id as $tid | .fields[] | "\($s).\($t)\t\($tid)\t\(.name)\t\(.id)"' \
  | LC_ALL=C sort > before_tables_$DB_ID.tsv
wc -l < before_tables_$DB_ID.tsv
```

**確認**：表示された数（列の数）が 0 でないこと。0 の場合は、DB の ID・URL を確かめ、`mb_login "$NEW_MB_URL"` でログインし直してからやり直します（空のまま進むと、6.8 で差が見つからず、正しく比べられません）。

## 6.7 DB の接続先を新 DB に付け替える

**画面**か **API** のどちらかで行います。画面で行うと、今の設定（追加の接続オプション、スキーマの絞り込み、SSL、SSH トンネルなど）を見ながら、変える所だけを書き換えられるので、**画面を勧めます**。付け替える DB が複数ある場合は、DB ごとに行います。

> **注意**：付け替えは、DB を**削除して追加し直すのではなく**、今の DB の接続先を**書き換える**ことで行います。Metabase で DB を削除すると、その DB を使う質問やダッシュボードのカードも一緒に消えます。

### 画面で行う場合

1. 新環境で 管理 → **データベース** を開き、付け替える DB の名前を押します。接続の設定の画面が開きます
2. 「ホスト」「ポート」「データベース名」「ユーザー名」「パスワード」を**新 DB の値**に書き換えます。そのほかの項目（Schemas〔スキーマの絞り込み〕、安全な接続〔SSL〕、SSH トンネル、「高度なオプションを表示する」の中の追加の接続オプションなど）は、新 DB でも同じでよいか確かめ、必要なら直します
3. 「**変更を保存**」を押します（新 DB につながらない場合は、ここでエラーが出て保存されません）
4. 同じ画面の右側の「**今すぐデータベーススキーマと同期する**」を押し、続けて「**今すぐフィールド値を再スキャンする**」を押します

> 同じ画面の下の「危険な項目」にある「このデータベースを削除する」は**押さない**でください（下の注意）。

### API で行う場合

今の設定をファイルに取り出し、**変える所だけを書き換えて**送ります。こうすると、追加の接続オプションなどがそのまま残ります。

**(1) 今の設定を取り出す**

```bash
cd ~/metabase-appdb-migration
DB_ID=<DBのID>
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID" \
  | jq '{engine, details}' > db_${DB_ID}_before.json
jq . db_${DB_ID}_before.json
```

**確認**：`engine`（`postgres` など）と、今の接続先（旧 DB）が表示されること。パスワードは `**MetabasePass**` と隠して表示されます。ほかの項目（`ssl`、`additional-options`、`schema-filters-type` など）が新 DB でも同じでよいか、ここで確かめます。

**(2) 新 DB の値に書き換える**

新 DB のパスワードは、画面に出さずに入力します（`read` で聞かれたら入力して Enter）。

```bash
cd ~/metabase-appdb-migration
read -rsp "新 DB のパスワード: " NEW_DB_PASS; echo
jq --arg host "<新DBのホスト>" --argjson port <新DBのポート> --arg dbname "<新DBのDB名>" \
   --arg user "<新DBのユーザー名>" --arg password "$NEW_DB_PASS" \
   '.details += {host: $host, port: $port, dbname: $dbname, user: $user, password: $password}' \
   db_${DB_ID}_before.json > db_${DB_ID}_new.json
chmod 600 db_${DB_ID}_new.json
jq '.details | del(.password)' db_${DB_ID}_new.json
```

**確認**：最後に表示された内容で、ホスト・ポート・DB 名・ユーザー名が新 DB の値になっていて、ほかの項目が (1) と同じであること。SSL など、ほかにも変える項目がある場合は、`'.details += {…}'` の `{ }` の中に足します（例：`ssl: true`）。

**(3) 新 DB に接続できるか試す（何も変えません）**

```bash
cd ~/metabase-appdb-migration
jq '{details: {engine, details}}' db_${DB_ID}_new.json \
  | curl -s -X POST "$NEW_MB_URL/api/database/validate" \
      -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d @- \
  | jq '{valid, message}'
```

**確認**：`"valid": true` と表示されること。`false` の場合は、`message` に理由（パスワードが違う、など）が出ます。(2) からやり直します。

**(4) 付け替えて、同期する**

```bash
cd ~/metabase-appdb-migration
jq '{details}' db_${DB_ID}_new.json \
  | curl -sf -X PUT "$NEW_MB_URL/api/database/$DB_ID" \
      -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d @- \
  | jq '{id, name, host: .details.host, dbname: .details.dbname}'
curl -sf -X POST -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/sync_schema"; echo
curl -sf -X POST -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/rescan_values"; echo
rm -f db_${DB_ID}_new.json; unset NEW_DB_PASS
```

**確認**：最初の結果の `host` と `dbname` が新 DB の値になっていること。同期の結果が `{"status":"ok"}` であること。最後の行で、パスワードを含むファイルを消しています。

## 6.8 ID が変わっていないか確かめる

同期は裏で動くので、すぐには終わりません。**2〜3 分待ってから**、付け替えたあとのテーブルと列の ID を記録し、付け替える前と比べます。DB ごとに `DB_ID=` を変えて繰り返します。

```bash
cd ~/metabase-appdb-migration
DB_ID=<DBのID>
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/metadata?include_hidden=true" \
  | jq -r '.tables[] | .schema as $s | .name as $t | .id as $tid | .fields[] | "\($s).\($t)\t\($tid)\t\(.name)\t\(.id)"' \
  | LC_ALL=C sort > after_tables_$DB_ID.tsv
wc -l < before_tables_$DB_ID.tsv; wc -l < after_tables_$DB_ID.tsv
LC_ALL=C comm -23 before_tables_$DB_ID.tsv after_tables_$DB_ID.tsv
```

**確認**：

- 最初の 2 つの数（付け替え前と後の列の数）が、どちらも 0 でないこと
- 最後のコマンドが**何も表示しない**こと。付け替える前にあったテーブルと列が、すべて同じ ID で残っているという意味です

何か表示された場合や、付け替え後の数が 0 の場合：

- テーブルが多い DB では、同期にもっと時間がかかります。さらに数分待って、上のコマンドをやり直します。何度やっても表示が変わらなければ、同期は終わっています
- 終わっても表示が残る場合は、そのテーブルや列が新 DB にないか、名前が違います。7 章を見てください
- 新 DB だけにあるテーブルや列は、新しい ID で増えます。これは問題ありません（`LC_ALL=C comm -13 before_tables_$DB_ID.tsv after_tables_$DB_ID.tsv` で見られます）

## 6.9 新環境の URL に合わせた設定

内部 DB をコピーしたので、設定は旧のままです。新環境の URL に関わる設定を直します。
`new-metabase.env` に `MB_SITE_URL` を書いた場合は、すでに新環境の URL になっているので、次のコマンドは不要です（実行しても `204` が返るだけで、値は変わりません。実機で確かめています）。

```bash
curl -s -X PUT "$NEW_MB_URL/api/setting/site-url" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" \
  -d "{\"value\": \"$NEW_MB_URL\"}" -w "%{http_code}\n"
```

結果が `204` なら成功です。あわせて、次の項目を画面で確かめます。

| 項目 | 場所 | 確かめること |
|---|---|---|
| サイト URL | 管理 → 設定 → 一般 | 新環境の URL になっている |
| メール（SMTP） | 管理 → 設定 → メール | 新環境のサーバーから送れるか（「テストメールを送信」） |
| Slack | 管理 → 設定 → Slack | 設定が残っている |
| SSO（Google サインイン、LDAP） | 管理 → 設定 → 認証 | Google サインインを使っている場合、Google Cloud の側で、許可する URL（承認済みの JavaScript 生成元）に新環境の URL を足す。LDAP は、新環境のサーバーから LDAP サーバーにつながるか確かめる |
| 埋め込み・公開リンク | 管理 → 設定 → 埋め込み／公開共有 | 使っている場合、リンク先の URL を新しいものに案内する |

# 7. テーブルや列の名前が違う場合（ID の再設定）

6.8 で表示が出た場合や、新 DB でスキーマ名・テーブル名・列名が変わる場合、DB の種類が変わる場合（MySQL から PostgreSQL へ、など）の扱いです。

## 7.1 何が起きるか

- 名前が変わったテーブルや列は、Metabase には「別のもの」に見えます。新しい ID で追加され、元の ID のものは「なくなった」扱いになります
- その結果、元の ID を使っている質問は、エラーになるか、結果が空になります
- SQL で書いた質問は、ID ではなく SQL の文の中のテーブル名と列名で動くので、名前が変わると SQL の文が動かなくなります

## 7.2 対応の方法

| 状況 | 対応 |
|---|---|
| 名前の違うテーブル・列が少ない（数件） | 新環境の画面で、その質問を開いて直して保存する。クエリビルダーの質問は、テーブルや列を選び直す。SQL の質問は、SQL の文の中の名前を書き換え、変数（フィールドフィルター）の割り当ても選び直す |
| 名前の違うものが多い、または DB の種類が変わる | この方式はやめて、**API 方式の手順書**で移行することを勧める。API 方式の移行スクリプトは、テーブルと列を名前で対応づけて ID を付け替えるので、名前の対応を決めれば同じ仕組みが使えるが、そのための追加の作業が要る |

質問を API で直す場合は、質問の定義を取り出し、ID を書き換えて送り直します。

```bash
# 1. 質問の定義を取り出す
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/card/<質問のID>" \
  | jq '{dataset_query, visualization_settings}' > card_<質問のID>.json

# 2. card_<質問のID>.json の中の、古い ID と名前を書き換える（下の表を参照）

# 3. 書き換えた定義を送る
curl -sf -X PUT "$NEW_MB_URL/api/card/<質問のID>" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" \
  -d @card_<質問のID>.json | jq '{id, name}'

# 4. 実行して確かめる
curl -s -X POST "$NEW_MB_URL/api/card/<質問のID>/query" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d '{}' \
  | jq '{status, row_count, error}'
```

2 で書き換える所は、次のとおりです。新しい ID は、6.8 で作った `after_tables_<DBのID>.tsv` で調べます。1 か所でも残ると、その部分が動きません。

| 書き換える所 | 見た目の例 | 書き換えるもの |
|---|---|---|
| テーブルの ID | `"source-table": 10` | テーブルの ID |
| 列の ID（古い形） | `["field", 123, {…}]`、`["field", 123, null]` | 2 番目の数 |
| 列の ID（新しい形） | `["field", {…}, 123]` | 最後の数 |
| 列の ID（つながった表の列） | `"source-field": 123`、`"fk-field-id": 123` | 数 |
| 表示の設定の中の列 | `visualization_settings` の `"column_settings"` のキー（例：`"[\"ref\",[\"field\",123,null]]"`） | キーの文字の中の数 |
| SQL の質問の文 | `"native": {"query": "select … from 旧テーブル名"}` | SQL の文の中のテーブル名・列名 |
| SQL の質問の変数（フィールドフィルター） | `"template-tags"` の中の `"dimension": ["field", 123, null]` | 列の ID |

> **新 DB を別の DB として追加して移す場合の注意**：DB の種類が変わるなどで、6.7 の付け替えではなく、新 DB を Metabase に**別の DB として追加**し、質問をそちらに向け直す場合は、向け直し終わるまで**旧 DB の登録を削除しない**でください。削除すると、旧 DB を使っている質問も一緒に消えます。

# 8. 移行後の確認手順

## 8.1 管理者による確認

| # | 確認する項目 | 確かめ方 | 期待する結果 |
|---|---|---|---|
| C-1 | 新環境が動いている | `curl -s "$NEW_MB_URL/api/health"` | `{"status":"ok"}` |
| C-2 | 版が旧と同じ | 6.6 のコマンド | 5.2 で調べた版 |
| C-3 | **全部の** DB が新 DB につながっている | 5.3 のコマンドを `$NEW_MB_URL` で実行 | `Sample Database` 以外のすべての DB で、`host` と `dbname` が新 DB の値。旧 DB を指す DB が 1 つも残っていない |
| C-4 | テーブルと列の ID が変わっていない | 付け替えた DB ごとに、6.8 の `comm -23` | どの DB でも何も表示されない |
| C-5 | 全部の質問が旧と同じ結果 | 8.2 | 差が出ない（新 DB のデータが旧と同じ場合） |
| C-6 | 旧のパスワードでログインできる | 自分のアカウントでログイン | ログインできる |
| C-7 | 主要なダッシュボード | よく使うダッシュボードを開き、フィルターも試す | 表示され、絞り込みができる |
| C-8 | 購読とアラート | 管理 → 設定 → メールでテスト送信、主要な購読の送り先を確認 | テストメールが届く |
| C-9 | サイト URL | 管理 → 設定 → 一般 | 新環境の URL |
| C-10 | 旧環境が止まっている | `<旧環境のURL>` を開く | 開けない |

## 8.2 全部の質問を実行して、旧と比べる

5.4 で作ったスクリプトを、新環境に対して実行します。

```bash
cd ~/metabase-appdb-migration
bash run_all_cards.sh "$NEW_MB_URL" > new_results.tsv
wc -l < old_results.tsv; wc -l < new_results.tsv
if [ -s old_results.tsv ] && [ -s new_results.tsv ]; then
  diff old_results.tsv new_results.tsv && echo "旧と新で、全部の質問の結果が同じです"
else
  echo "結果のファイルが空です。5.4 と 8.2 のコマンドをやり直してください"
fi
```

**確認**：

- 最初の 2 つの数（旧と新の質問の数）が、どちらも 0 でなく、同じであること
- `旧と新で、全部の質問の結果が同じです` と表示されること

差が出た場合：

- 差が出た行は `<`（旧）と `>`（新）で表示されます
- 行数だけが違う場合は、新 DB のデータが旧 DB と違う（データの更新の時期が違う）ためのことが多いです。新 DB の管理者に確かめます
- `completed` が `failed` や `error` に変わった場合は、その質問を新環境の画面で開き、エラーの内容を確かめます（10 章）

## 8.3 利用者による確認

各部署の代表の人に、新環境で次を試してもらいます。

1. **今のパスワードのまま**ログインできる
2. いつも見ているダッシュボードが開ける
3. 個人用コレクションの中身が残っている
4. 質問を新しく作って保存できる

## 8.4 合格の基準

- 8.1 の C-1〜C-10 がすべて期待どおり
- 8.2 で差が出ない、または差の理由が分かっている
- 8.3 で利用者から問題の報告がない

# 9. 切り替えと後片付け

## 9.1 切り替え

1. 利用者に、新環境の URL を案内します（旧と同じ URL で新環境を動かす場合は、DNS やロードバランサーの向き先を新環境に変えます）
2. 旧環境は**止めたまま**にします

## 9.2 後片付け

1. **ログアウト**：作業に使ったセッションを終わらせます。`204` が返れば終わりです

```bash
curl -s -X DELETE "$NEW_MB_URL/api/session" -H "X-Metabase-Session: $MB_SESSION" -w "%{http_code}\n"; unset MB_SESSION
```

2. **バックアップファイル**：すぐには消さず、決めた期間（例：1 か月）保管します。保管の場所は、関係者だけが読める場所にします
3. **作業ファイル**：パスワードやキーを含むファイルを削除します

```bash
rm -f ~/metabase-appdb-migration/env.sh ~/metabase-appdb-migration/new-metabase.env ~/metabase-appdb-migration/db_*.json
```

4. **旧環境**：期間が過ぎて問題がなければ、旧 Metabase と旧の内部 DB を片付けます

## 9.3 元に戻すとき（切り戻し）

旧の内部 DB はバックアップを取っただけで、中身は変えていません。問題があって元に戻すときは、次のとおりにします。

1. **新環境を止めます**（二重送信を防ぐため、必ず先に止めます）。例：`docker stop metabase-new`
2. 9.1 で **DNS やロードバランサーの向き先を変えた場合は、旧環境に戻します**
3. 旧環境を起動します（例：`docker start <旧Metabaseのコンテナ名>`）
4. `curl -s "$OLD_MB_URL/api/health"` が `{"status":"ok"}` になることを確かめます
5. 利用者に、旧環境に戻したことを案内します

> 新環境を動かしていた間に新環境で作ったものは、旧環境には戻りません。

# 10. うまくいかないとき

| 表示・症状 | 原因 | 対応 |
|---|---|---|
| 新環境の画面や API が `HTTP ERROR 500`（`Error parsing Setting` など）になり、ログに `Could not decrypt encrypted field! Have you forgot to set MB_ENCRYPTION_SECRET_KEY?` が出る | 旧で暗号化のキーを使っているのに、新で設定していない（v0.48.5 では、起動はしても設定を読めずに動かないことを確かめています。新しい版では `Database is encrypted but the MB_ENCRYPTION_SECRET_KEY environment variable was NOT set` と出て起動しません） | 5.2 で控えた値を `new-metabase.env` の `MB_ENCRYPTION_SECRET_KEY` に設定して起動し直す（実機で確かめています） |
| 上と同じ表示で、キーは設定している | キーの値が旧と違う | 旧と同じ値にする |
| 新環境が起動せず、内部 DB の版が新しすぎるという内容のエラー | 新環境の Metabase が旧より古い版 | 旧と同じか新しい版で起動する |
| 起動がずっと終わらず、ログに `migration lock` などの、内部 DB の更新の鍵の待ちが出る | 前回の起動が途中で止まり、そのときの Metabase がまだ動いている。または鍵が残っている | まず、ほかに新 Metabase が動いていないか確かめて止める。内部 DB が **PostgreSQL** の場合は、動いている Metabase を全部止めれば鍵は自動で外れる（`migrate release-locks` は PostgreSQL では使えないことを確かめています）。**MySQL / H2** の場合は、Metabase を止めてから、下の「鍵を外すコマンド」を実行して起動し直す |
| `pg_restore` でエラー（`already exists` など） | 新の内部 DB が空でない | 新の内部 DB を作り直して、空の状態から復元する |
| `pg_restore` で `unsupported version` | `pg_restore` が、`pg_dump` より古い | 4.2 のとおり、新しい版のクライアントを使う |
| `load-from-h2` で `Invalid database name: "/"` | `--entrypoint java` を付けていない | 6.4.3 のコマンドのとおりに付ける |
| `load-from-h2` で、コピー先が空でないというエラー | 新の内部 DB が空でない | 空のデータベースを作り直す |
| `mysqldump` で `Access denied; you need (at least one of) the PROCESS privilege` | クラウドの DB で、権限が足りない | `--no-tablespaces` を足す（6.3.2） |
| 6.7 の確認で `"valid": false` | 新 DB のホスト・ポート・パスワードなどが違う、またはサーバーからつながらない | `message` の内容を新 DB の管理者と確かめる |
| 6.8 で ID の差が表示される | 同期がまだ終わっていない、または新 DB でテーブル名・列名が違う | 数分待ってやり直す。変わらなければ 7 章 |
| 6.9 のコマンドで `204` が返るのに、サイト URL が変わらない | `MB_SITE_URL` を環境変数で決めている | `new-metabase.env` の `MB_SITE_URL` を新環境の URL にして、新 Metabase を起動し直す |
| 8.2 で `failed` や `error` が増えた | 新 DB に列がない、権限がない、SQL の書き方の違い、時間がかかりすぎ、など | その質問を画面で開き、エラーの内容を新 DB の管理者と確かめる |
| 購読メールが二重に届く | 旧と新が同時に動いている | どちらかを止める（3.3） |
| 新環境のメールのリンクが旧の URL を指す | サイト URL が旧のまま | 6.9 |

鍵を外すコマンド（MySQL / H2 の場合。Metabase を止めてから実行する）：

```bash
cd ~/metabase-appdb-migration
docker run --rm --env-file new-metabase.env --entrypoint java \
  metabase/metabase:<新環境と同じ版> \
  -jar /app/metabase.jar migrate release-locks
```

# 11. API サンプル集（コピペ用）

この手順書で使う API をまとめました。`$NEW_MB_URL` は 5.1 の `env.sh` で設定したもの、`$MB_SESSION` は `mb_login "$NEW_MB_URL"` で入るセッション ID です。旧環境に対して実行する場合は、`$NEW_MB_URL` を `$OLD_MB_URL` に変え、`mb_login "$OLD_MB_URL"` でログインし直します。

`curl` の `-f` は、エラーのとき（ログインが切れた、など）に結果を出さずに失敗させるためのものです。何も表示されないときは、URL を確かめ、ログインし直します。

## 11.0 ログインする／ログアウトする

```bash
# ログイン（5.1 の env.sh の mb_login。パスワードを聞かれる）
mb_login "$NEW_MB_URL"

# ログアウト（使い終わったら。204 が返る）
curl -s -X DELETE "$NEW_MB_URL/api/session" -H "X-Metabase-Session: $MB_SESSION" -w "%{http_code}\n"
```

## 11.1 動いているか・版を確かめる

```bash
curl -s "$NEW_MB_URL/api/health"
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/session/properties" | jq '.version'
```

## 11.2 自分が管理者か確かめる

```bash
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/user/current" | jq '{email, is_superuser}'
```

## 11.3 DB の一覧と接続先

```bash
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database" \
  | jq '.data[] | {id, name, engine, host: .details.host, dbname: .details.dbname}'
```

## 11.4 DB の今の接続の設定を取り出す

```bash
DB_ID=<DBのID>
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID" \
  | jq '{engine, details}' > db_${DB_ID}_before.json
jq . db_${DB_ID}_before.json
```

## 11.5 接続先を書き換えた設定を作る

パスワードは画面に出さずに入力します。ポートは PostgreSQL なら普通は `5432`、MySQL なら `3306` です。

```bash
read -rsp "新 DB のパスワード: " NEW_DB_PASS; echo
jq --arg host "<新DBのホスト>" --argjson port <新DBのポート> --arg dbname "<新DBのDB名>" \
   --arg user "<新DBのユーザー名>" --arg password "$NEW_DB_PASS" \
   '.details += {host: $host, port: $port, dbname: $dbname, user: $user, password: $password}' \
   db_${DB_ID}_before.json > db_${DB_ID}_new.json
chmod 600 db_${DB_ID}_new.json
```

## 11.6 新 DB に接続できるか試す（何も変えない）

```bash
jq '{details: {engine, details}}' db_${DB_ID}_new.json \
  | curl -s -X POST "$NEW_MB_URL/api/database/validate" \
      -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d @- \
  | jq '{valid, message}'
```

## 11.7 DB の接続先を付け替える

```bash
jq '{details}' db_${DB_ID}_new.json \
  | curl -sf -X PUT "$NEW_MB_URL/api/database/$DB_ID" \
      -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d @- \
  | jq '{id, name, host: .details.host, dbname: .details.dbname}'
rm -f db_${DB_ID}_new.json; unset NEW_DB_PASS
```

## 11.8 同期と、フィルターの候補値の読み込み直し

```bash
curl -sf -X POST -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/sync_schema"; echo
curl -sf -X POST -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/rescan_values"; echo
```

どちらも裏で動くので、`{"status":"ok"}` が返ってきても、終わるまでには数分かかります。

## 11.9 テーブルと列の ID の一覧

```bash
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/database/$DB_ID/metadata?include_hidden=true" \
  | jq -r '.tables[] | .schema as $s | .name as $t | .id as $tid | .fields[] | "\($s).\($t)\t\($tid)\t\(.name)\t\(.id)"' \
  | LC_ALL=C sort
```

左から「スキーマ.テーブル、テーブルの ID、列名、列の ID」です。

## 11.10 質問を 1 つ実行する

```bash
curl -s -X POST "$NEW_MB_URL/api/card/<質問のID>/query" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" -d '{}' \
  | jq '{status, row_count, error, rows: .data.rows[:5]}'
```

## 11.11 全部の質問を実行して一覧にする

5.4 で作った `run_all_cards.sh` を使います。

```bash
cd ~/metabase-appdb-migration
bash run_all_cards.sh "$NEW_MB_URL"
```

## 11.12 質問の定義を見る・直す

```bash
# 見る
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/card/<質問のID>" \
  | jq '{id, name, database_id, table_id, dataset_query}'

# 直す（ファイルに書いた定義を送る）
curl -sf -X PUT "$NEW_MB_URL/api/card/<質問のID>" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" \
  -d @card_<質問のID>.json | jq '{id, name}'
```

## 11.13 設定を見る・変える

```bash
# 主な設定を見る
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/setting" \
  | jq 'map(select(.key | IN("site-name","site-url","site-locale","report-timezone"))) | map({key, value})'

# サイト URL を変える（MB_SITE_URL を環境変数で決めている場合は、204 が返っても変わらない）
curl -s -X PUT "$NEW_MB_URL/api/setting/site-url" \
  -H "X-Metabase-Session: $MB_SESSION" -H "Content-Type: application/json" \
  -d '{"value": "<新環境のURL>"}' -w "%{http_code}\n"
```

## 11.14 ユーザーとグループの一覧（移ったかの確認）

```bash
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/user" | jq '.data[] | {id, email, group_ids}'
curl -sf -H "X-Metabase-Session: $MB_SESSION" "$NEW_MB_URL/api/permissions/group" | jq 'map({id, name})'
```

## 11.15 内部 DB の件数を直接見る（PostgreSQL）

API ではなく SQL で、復元が終わったかを確かめるときに使います。

```bash
psql -h "$NEW_APPDB_HOST" -p "$NEW_APPDB_PORT" -U "$NEW_APPDB_USER" -d "$NEW_APPDB_NAME" \
  -c "select 'questions' as kind, count(*) from report_card
      union all select 'dashboards', count(*) from report_dashboard
      union all select 'collections', count(*) from collection
      union all select 'users', count(*) from core_user"
```

旧の内部 DB にも同じ SQL を実行して、数が同じことを確かめられます。

# 付録 A 用語集

| 用語 | 意味 |
|---|---|
| Metabase | データベースの中身をグラフや表で見られるようにする、ブラウザで使う分析ツール |
| OSS 版 | 無償で使える Metabase |
| 内部 DB（アプリケーション DB） | Metabase 自身の設定や、作った質問・ダッシュボード・ユーザーを保存しているデータベース。分析するデータとは別 |
| H2 | Metabase に組み込みのデータベース。何も設定しないとこれが使われる。本番での利用は勧められていない |
| 旧 DB ／ 新 DB | 分析するデータが入っているデータベース |
| バックアップ／復元 | データベースの中身をファイルに書き出す／ファイルから書き戻すこと |
| `pg_dump` ／ `pg_restore` | PostgreSQL のバックアップ／復元のコマンド |
| `load-from-h2` | Metabase に付いている、H2 の内部 DB を PostgreSQL などに移す機能 |
| `MB_ENCRYPTION_SECRET_KEY` | 内部 DB に保存する接続情報などを暗号化するためのキー |
| `MB_SITE_URL` | Metabase のサイトの URL を環境変数で決めるもの。決めると画面や API では変えられない |
| API | プログラムから Metabase を操作する窓口 |
| セッション ID | 管理者のメールアドレスとパスワードでログインすると発行される通行証。API を呼ぶときに `X-Metabase-Session` ヘッダーで送る（v0.48 には API キーがないため） |
| 同期 | Metabase が DB のテーブルと列の一覧を読み込むこと |
| ID | Metabase がテーブルや列、質問に付ける番号 |
| 切り戻し | 問題があったときに、旧環境に戻すこと |

# 付録 B 作業記録シート

```
■ 作業日時       ：　　　　年　　月　　日　　：　　〜　　：
■ 作業者         ：
■ 旧環境 URL / 版：　　　　　　　　　　　　　 / v
■ 新環境 URL / 版：　　　　　　　　　　　　　 / v
■ 内部 DB        ：旧（種類　　　　）→ 新（種類　　　　）
■ 付け替えた DB  ：ID（　　）　旧 DB（　　　　　）→ 新 DB（　　　　　）
                   ID（　　）　旧 DB（　　　　　）→ 新 DB（　　　　　）

[ ] 3章  前提条件 P-1〜P-12 を確認した（暗号化のキー：あり / なし、MB_SITE_URL：あり / なし）
[ ] 5.2  購読とアラートの時間を調べた
[ ] 5.4  旧環境の結果を記録した（質問　　件）
[ ] 5.5  利用者に停止の案内をした
[ ] 6.1  旧環境を止めた（　　：　　）
[ ] 6.3  バックアップを取った（ファイル名・大きさ：　　　　　　　）
[ ] 6.4  新の内部 DB に復元し、件数を確かめた
[ ] 6.5  新から旧 DB へつながらないようにした（A）／ 動かない時間に続けて行った（B）
[ ] 6.5  新環境を起動した（　　：　　）
[ ] 6.7  全部の DB の接続先を新 DB に付け替え、同期した
[ ] 6.8  全部の DB で ID の差がないことを確かめた
[ ] 6.9  サイト URL などを直した
[ ] 8.1  C-1〜C-10 を確認した
[ ] 8.2  全質問の結果を比べた（差　　件 → 理由：　　　　　）
[ ] 8.3  利用者の確認（部署：　　　　　　　　）
[ ] 9章  切り替え・ログアウト・作業ファイルの削除・バックアップの保管
■ 気づいたこと・残った課題：
```
