# 環境構築手順（新人向け、#86）

移行支援ツール（`tool/`）を、自分の PC の検証環境で動かすところまでの手順です。上から順に 1 つずつ進め、各手順の「確認ポイント」のとおりになったことを確かめてから次へ進みます。確認ポイントと違ったときは、その手順の「うまくいかないとき」を見ます。

- 対象は検証環境（`metabase-test-env/`）だけです。本番のサイトにはつなぎません
- 検証環境のデータ・アカウント・パスワードは、すべて架空のものです
- 作業用 PC は macOS か Linux を前提にしています。Windows では WSL2（Ubuntu など）の中で同じ手順になります
- 環境を作ったあとは、[動作確認手順](walkthrough.md) で、移行の作業の流れを検証環境で確かめます

## 全体の流れ

| 順 | 手順 | できあがるもの |
| --- | --- | --- |
| 1 | 道具をそろえる | Git・Docker・Node.js・Python が使える |
| 2 | リポジトリを取る | 手元にリポジトリの中身がある |
| 3 | 検証環境を起動する | Metabase が 2 つ（サイト 1・2）と、データ DB が 6 つ動いている |
| 4 | 検証環境の初期設定をする | 管理者・一般ユーザー・データソースが入っている |
| 5 | ツールの準備をする | ツールの部品が入り、テストが通る |
| 6 | サイト定義ファイルを作る | ツールが検証環境の 2 サイトを知っている |
| 7 | ツールを起動する | ブラウザでツールの画面が開く |
| 8 | 検証環境のサイトにつなぐ | ツールから Metabase に管理者でつながる |

## 1. 道具をそろえる

次の道具を入れます。版は、このリポジトリで使っているものに合わせています（Node.js は CI と同じ 22、検証環境の定義は `metabase-test-env/docker-compose.yml`）。

| 道具 | 版 | 使うところ |
| --- | --- | --- |
| Git | 何でもよい | リポジトリを取る |
| Docker（Docker Desktop など）と Docker Compose | Compose v2 以降 | 検証環境（Metabase 0.48.5 と PostgreSQL 14）を動かす |
| Node.js（npm つき） | 22 以上 | ツールを動かす |
| Python | 3 | 検証環境の初期設定（`setup.py`）を流す |

ターミナルで、版を確かめます。

```sh
git --version
docker --version
docker compose version
node --version
python3 --version
```

**確認ポイント**

- どのコマンドも「command not found」にならず、版が出る
- `docker compose version` が `Docker Compose version v2.x.x` 以降（v2 より新しい番号なら可）
- `node --version` が `v22.` 以降で始まる
- `python3 --version` が `Python 3.` で始まる

**うまくいかないとき**

- `docker compose` がない（`docker-compose` しかない）：Compose v1 は使えません。Docker Desktop を新しくするか、Compose v2 を入れます
- Docker のコマンドで「Cannot connect to the Docker daemon」と出る：Docker Desktop を起動します（Linux では Docker のサービスを起動します）

## 2. リポジトリを取る

```sh
git clone https://github.com/yoheitaniguchi/test-metabase-migration.git
cd test-metabase-migration
ls
```

**確認ポイント**

- `ls` に `tool`・`metabase-test-env`・`docs` が出る

以降の手順は、このフォルダ（リポジトリの一番上）を起点にします。

## 3. 検証環境を起動する

検証環境の中身（サービスと接続先、架空のデータ）は [metabase-test-env/README.md](../../metabase-test-env/README.md) にあります。ここでは起動だけをします。

```sh
cd metabase-test-env
docker compose up -d
docker compose ps
```

初回はイメージの取得に数分かかります。

**確認ポイント**

- `docker compose ps` に、次の 10 個のサービスが出て、どれも `Up` になっている。データ DB と内部 DB は、少し待つと `(healthy)` が付く
  - `metabase`・`metabase-2`（サイト 1・2 の Metabase）
  - `metabase-db`・`metabase-db-2`（Metabase の内部 DB）
  - `data-old-1`〜`3`・`data-new-1`〜`3`（移行元・移行先のデータ DB）
- Metabase は起動に 1〜2 分かかります。次のコマンドが 2 つとも `{"status":"ok"}` を返せば起動しています（返らないうちは、少し待ってからもう一度）

```sh
curl http://localhost:3000/api/health
curl http://localhost:3001/api/health
```

**うまくいかないとき**

- イメージの取得で `429 Too Many Requests` と出る：Docker Hub の回数制限です。`IMAGE_PREFIX=mirror.gcr.io docker compose up -d` で取得元を切り替えます（[metabase-test-env/README.md](../../metabase-test-env/README.md) の「起動と停止」）
- `port is already allocated` と出る：3000・3001・15400 番台のポートを、ほかのものが使っています。そのプログラムを止めてから起動し直します
- 何分待っても `{"status":"ok"}` にならない：`docker compose logs metabase` で Metabase のログを見ます

## 4. 検証環境の初期設定をする

`metabase-test-env` のフォルダのまま、初期設定のスクリプトを流します。管理者アカウント、テスト用の一般ユーザーとそのグループ、データソース（旧 1〜3・新 1〜3）を、2 サイトとも作ります（中身は [metabase-test-env/README.md](../../metabase-test-env/README.md) の「初期設定」）。何度流してもかまいません。

```sh
python3 setup.py
```

データソースの同期を待つので、初回は 1〜2 分かかります。

**確認ポイント**

- 最後に、2 サイトそれぞれについて次の形で出る（`site_uuid` の値は環境ごとに違う）

```text
test-site-1: 準備できました（http://localhost:3000、site_uuid ……）
  旧1（販売）: id 2、テーブル 4
  旧2（在庫）: id 3、テーブル 2
  旧3（人事）: id 4、テーブル 2
  新1（販売）: id 5、テーブル 4
  新2（在庫）: id 6、テーブル 2
  新3（人事）: id 7、テーブル 2
test-site-2: 準備できました（http://localhost:3001、site_uuid ……）
  （同じ 6 行）
```

- ブラウザで `http://localhost:3000` を開き、管理者（メールアドレス `admin@example.com`、パスワードは `metabase-test-env/setup.py` の `PASSWORD` の既定値）でログインでき、Metabase のホーム画面が出る（画面は日本語）

**うまくいかないとき**

- 途中でエラーになる：Metabase がまだ起動しきっていないことがあります。手順 3 の `{"status":"ok"}` を確かめてから、もう一度流します
- 最初からやり直したい：`docker compose down -v` でデータごと消してから、手順 3 に戻ります（検証環境の中身がすべて消えます）

## 5. ツールの準備をする

リポジトリの一番上に戻り、`tool` のフォルダでツールの部品を入れます。

```sh
cd ../tool
npm ci
npm test
```

**確認ポイント**

- `npm ci` がエラーなく終わり、`tool/node_modules` ができる
- `npm test` の最後に `Test Files  … passed`・`Tests  … passed` と出て、`failed` がない（件数は版によって変わる）

**うまくいかないとき**

- `npm ci` や `npm test` が構文のエラーで止まる：Node.js が古いことがあります。手順 1 の `node --version` が 22 以上かを確かめます
- テストが落ちる：手元で中身を変えていないかを `git status` で確かめます。変えていなければ、落ちたテストの名前を添えて相談します

## 6. サイト定義ファイルを作る

ツールが、つなぐ先のサイト（名前・環境区分・URL）を知るためのファイルです。検証環境の 2 サイトを書いた例 `tool/sites.example.json` を写して使います（形と決めごとは [tool/README.md](../../tool/README.md) の「中継」の節）。

```sh
cp sites.example.json sites.json
cat sites.json
```

**確認ポイント**

- `sites.json` に `test-site-1`（`http://localhost:3000`）と `test-site-2`（`http://localhost:3001`）があり、環境区分がどちらも `検証`
- `git status` に `sites.json` が出ない（`.gitignore` で除いてあり、リポジトリには入らない）

`sites.json` は作業用 PC だけに置くファイルです。検証環境のほかの値を書いたり、リポジトリに入れたりしません。

## 7. ツールを起動する

```sh
npm run dev
```

**確認ポイント**

- ターミナルに `[中継] サイト定義を読みました：test-site-1（検証）、test-site-2（検証）` と、`Local:   http://localhost:5174/` が出る
- ブラウザで `http://localhost:5174` を開くと、「サイトにつなぐ」の画面に `test-site-1` と `test-site-2` が「検証」の印つきで並ぶ

![サイトの一覧](images/setup/1-sites.png)

**うまくいかないとき**

- `Port 5174 is already in use` と出る：前に起動したツールが残っています。そのターミナルで `Ctrl+C` を押して止めてから、起動し直します
- サイトが 1 つも出ない：`sites.json` がない、または `tool` のフォルダの外で起動しています。手順 6 を確かめます
- 起動の途中で止まり、サイト定義の誤りが出る：`sites.json` の中身（JSON の形、`environment` が `検証` か `本番`、URL）を直します。サイト定義を変えたら、ツールを起動し直します

ツールを止めるときは、起動したターミナルで `Ctrl+C` を押します。

## 8. 検証環境のサイトにつなぐ

画面で `test-site-1` を選び、管理者のメールアドレス（`admin@example.com`）とパスワード（手順 4 と同じもの）を入れて「つなぐ」を押します。

**確認ポイント**

- 上の帯に「検証」と `test-site-1`、`http://localhost:3000` が出る
- 「つないだ先」の表が、次のとおりになっている
  - サイト：`test-site-1（検証）`
  - つないだ人：`検証 管理者 （admin@example.com）`
  - 管理者か：`はい`
  - Metabase の版：`v0.48.5`
  - site-uuid：手順 4 で出た `test-site-1` の `site_uuid` と同じ値
- 緑の欄に「このサイトで作業できます」と出る

![つないだところ](images/setup/3-connected.png)

続けて「ログアウトする」を押し、`test-site-2` でも同じようにつなげることを確かめます（上の帯と表が `test-site-2`・`http://localhost:3001` になる）。

**うまくいかないとき**

- 「ログインできませんでした。メールアドレスとパスワードを確かめてください」と出る：メールアドレスとパスワードを確かめます。何度も間違えると、しばらくログインできなくなります。手順 3 の `{"status":"ok"}` も確かめます
- 「管理者か」が「いいえ」で、「管理者ではありません。管理者グループのアカウントでつないでください」と出る：一般ユーザー（`viewer@example.com`）でつないでいます。「ログアウトする」を押して、管理者でつなぎ直します

ここまでできたら、環境構築は終わりです。続けて [動作確認手順](walkthrough.md) に進みます。

## 片付けと、次に使うとき

| したいこと | すること |
| --- | --- |
| ツールを止める | 起動したターミナルで `Ctrl+C` |
| 検証環境を止める（データは残す） | `cd metabase-test-env && docker compose down` |
| 次に使う | `docker compose up -d` で起動し、`{"status":"ok"}` を待ってから `python3 setup.py`（済んでいるものは飛ばす）。ツールは `cd tool && npm run dev` |
| 検証環境を最初からやり直す | `docker compose down -v`（データも消える）のあと、手順 3 から |

## 関連する文書

- [walkthrough.md](walkthrough.md)：動作確認手順（環境構築のあと、移行の作業の流れを検証環境で通す）
- [tool/README.md](../../tool/README.md)：ツールの作りと、開発のコマンド（lint・typecheck・build・結合テスト）
- [metabase-test-env/README.md](../../metabase-test-env/README.md)：検証環境のサービス・架空のデータ・初期設定の中身
- [runbook.md](runbook.md)：本番で移行するときの手順書
