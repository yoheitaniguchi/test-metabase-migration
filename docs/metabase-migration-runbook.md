---
title: Metabase 移行手順書（OSS 版・API 利用）
subtitle: 旧環境から新環境へ、Metabase API でコンテンツを移す
lang: ja
---

# 1. はじめに

## 1.1 この手順書の目的

この手順書は、**Metabase（無償の OSS 版）** を旧環境から新環境へ移すための手順をまとめたものです。
Metabase を初めて触る人でも、上から順に読んで作業すれば、移行を最後まで終えられるように書いています。

## 1.2 この移行の考え方（制約事項）

| 制約 | この手順書での扱い |
|---|---|
| DB の移行は無い | データベースの**中身（データ）はコピーしません**。また、Metabase 自身の設定を保存している「アプリケーション DB」も**コピーしません**。新環境は空の状態から始めます |
| 新 DB に接続する | 新環境の Metabase は、**新しいデータベース（新 DB）** に接続します。旧 DB には接続しません |
| Metabase API を利用する | 質問・ダッシュボード・コレクション・設定などは、**Metabase の REST API** で旧環境から読み出し、新環境に登録し直します |
| OSS 版（無償）を使う | 有償版だけの機能（シリアライズ〔export/import〕機能など）は使いません。この手順書の API はすべて OSS 版で使えます |

> **ポイント**
> 有償版には「シリアライズ」という一括移行の機能がありますが、OSS 版にはありません。
> そこでこの手順書では、API で中身を 1 件ずつ読み出して新環境に作り直す、という方法をとります。
> この作業は数が多く手作業では大変なので、付属のスクリプト `scripts/mb_migrate.py` で自動化しています。

## 1.3 対象の読者

- Metabase を使ったことはあるが、管理や移行はしたことがない人
- コマンドを打つ作業（ターミナル）に少し慣れている人（コマンドは全部コピーして貼り付けられる形で載せています）

## 1.4 この手順書の読み方

- `このような枠` の中は、そのまま入力する文字やコマンドです
- `<旧環境のURL>` のように `< >` で囲んだ部分は、**自分の環境の値に置き換えて**入力します
- 「**確認**」と書いた所では、表示が手順書と同じかを必ず確かめてから次へ進みます
- 「**管理**」は Metabase の管理画面のことです。画面右上の四角が並んだアイコンを押し、メニューの「管理」で開きます。「管理 → データベース」は、管理画面の上のメニューの「データベース」を押す、という意味です
- 用語が分からないときは、[付録 A 用語集](#付録-a-用語集) を見てください

# 2. 移行の全体像

## 2.1 何をどこへ移すか

```
  旧 Metabase ──(1) API で読み出す──▶ 作業用 PC ──(2) API で登録する──▶ 新 Metabase
      │                              （移行スクリプト）                        │
    接続                                                                     接続
      ▼                                                                       ▼
    旧 DB  ※移行の作業では使わない                          新 DB  ※データは用意済み
```

作業用 PC で移行スクリプトを動かし、**旧 Metabase から読み出す（export）→ 新 Metabase に登録する（import）→ 結果を確かめる（verify）** の 3 段階で移します。

## 2.2 移るもの・移らないもの

| 種類 | 移るか | 補足 |
|---|---|---|
| コレクション（フォルダ） | ○ 自動 | 入れ子の構造もそのまま移ります |
| 質問（クエリビルダー・SQL） | ○ 自動 | テーブルや列の ID は、新 DB の ID に自動で付け替えます |
| モデル・メトリクス | ○ 自動 | モデルで編集した列の表示名・説明も移ります |
| ダッシュボード | ○ 自動 | カードの配置、タブ、フィルター、テキストカードも移ります |
| SQL スニペット | ○ 自動 | |
| テーブル・列のメタデータ | ○ 自動 | 管理画面「テーブルメタデータ」で付けた表示名・説明・型など |
| 一般の設定 | ○ 自動 | サイト名、言語、タイムゾーン、週の始まりなど（「サイトの URL」は移しません） |
| グループ・ユーザー | ○ 自動 | **パスワードは移りません**（7 章で設定します） |
| 権限（コレクション・データ） | ○ 自動 | 移した DB とコレクションの分だけ |
| 新 DB への接続設定 | △ 手順で登録 | 6 章の手順で新環境に登録します（パスワードは API で読み出せないため） |
| メール・Slack の設定 | × 手作業 | パスワードやトークンを含むため、7 章で手入力します |
| ダッシュボードの購読・アラート | × 手作業 | 送り先の設定に依存するため、7 章で作り直します |
| 個人用コレクションの中身 | × 対象外 | 個人用コレクションの下に作ったサブコレクションも対象外です。必要なものは、事前に共有のコレクションへ移しておきます（5 章） |
| アクション、セグメント、タイムライン、ドキュメント | × 手作業 | 使っている場合だけ、7 章で作り直します |
| 閲覧履歴、ブックマーク、作成者の情報 | × 移りません | 新環境で作った項目の作成者は「API キーの名前」になります |
| データ（DB の中身） | × 対象外 | 新 DB に用意済みであることが前提です（3 章） |

## 2.3 作業の流れと目安の時間

| 順番 | 作業 | 章 | 目安 |
|---|---|---|---|
| 1 | 前提条件を確かめる | 3 章 | 30 分 |
| 2 | 作業用 PC を用意する | 4 章 | 30 分 |
| 3 | 事前準備（棚卸し、API キー作成、新 DB の登録） | 5 章 | 1 時間 |
| 4 | 移行を実行する（export → import） | 6 章 | 15〜30 分 |
| 5 | 手作業の項目を仕上げる | 7 章 | 30 分〜 |
| 6 | 移行後の確認 | 8 章 | 1 時間 |
| 7 | 切り替えと後片付け | 9 章 | 30 分 |

※ 時間は質問やダッシュボードが数百件までの場合の目安です。

# 3. 前提条件

作業を始める前に、次の項目を**すべて**確かめてください。1 つでも満たしていないものがあれば、先にそれを整えます。

## 3.1 環境についての前提

| # | 前提条件 | 確かめ方 |
|---|---|---|
| P-1 | 旧環境の Metabase が動いていて、ブラウザで開ける | `<旧環境のURL>` を開いてログインできる |
| P-2 | 新環境の Metabase（OSS 版）がインストール済みで、最初の管理者アカウントを作ってある | `<新環境のURL>` を開いてログインできる（まだなら [付録 B](#付録-b-新環境の構築例docker) を参照） |
| P-3 | 新環境は**まっさら**（質問やダッシュボードをまだ作っていない） | 新環境の「私たちのアナリティクス」に自分で作ったものがない |
| P-4 | 新環境のバージョンは、旧環境と**同じか新しい** | 両方で 11.2 のコマンドを実行して比べる。この手順書は **v0.65.7.4** で動作を確かめています |
| P-5 | 旧環境は **v0.50 以上**（推奨） | v0.49 以下でも動きますが、データの権限は手作業になります（10 章） |
| P-6 | 新 DB に、旧 DB と**同じスキーマ名・テーブル名・列名**でデータが入っている | 新 DB の管理者に確認する（11.9 のコマンドで旧・新を比べられます）。スキーマ名（PostgreSQL の `public` など）も含めて名前で対応づけるため、名前が違うテーブル・列を使う質問は移せません |
| P-7 | 新環境の Metabase サーバーから新 DB へ接続できる（ネットワーク・ファイアウォール） | 5.5 の接続確認で分かります |
| P-8 | 新 DB の接続情報（ホスト、ポート、DB 名、ユーザー名、パスワード）が分かっている | 新 DB の管理者から受け取る |

## 3.2 人と権限についての前提

| # | 前提条件 |
|---|---|
| P-9 | 作業する人が、旧環境と新環境の両方で**管理者（Administrators グループ）**である |
| P-10 | 移行の作業日と、旧環境で編集を止める時間（凍結の時間）を、利用者に知らせてある |
| P-11 | 困ったときの相談先（新 DB の管理者、サーバーの管理者）が決まっている |

## 3.3 守ること

- 旧環境は**読み出すだけ**です。この手順で旧環境の中身が変わることはありません。うまくいかないときは、旧環境を使い続ければ元どおりです
- API キーと DB のパスワードは、**人に見せたり、ファイルに書いて共有したりしない**でください
- 移行スクリプトが作る `export` フォルダには、ユーザーのメールアドレスなどが入ります。作業が終わったら削除します（9 章）

# 4. 作業環境

## 4.1 作業の場所の全体図

```
  旧 Metabase ◀── HTTPS（API）── 作業用 PC ── HTTPS（API）──▶ 新 Metabase ── DB 接続 ──▶ 新 DB
                                 ・Python 3
                                 ・curl / jq
                                 ・移行スクリプト
```

- **作業用 PC**：移行スクリプトを動かすパソコンです。旧と新の両方の Metabase に、ブラウザでアクセスできる場所にあることが条件です
- 作業用 PC から**新 DB へ直接つなぐ必要はありません**。新 DB につなぐのは、新環境の Metabase サーバーです

## 4.2 作業用 PC に必要なもの

| ソフト | 使う目的 | 必須か | 確認のコマンド |
|---|---|---|---|
| ブラウザ（Chrome、Edge など） | 画面での設定と確認 | 必須 | ― |
| ターミナル（Mac・Linux は標準のもの、Windows は WSL か Git Bash） | コマンドを打つ | 必須 | ― |
| Python 3.8 以上 | 移行スクリプトを動かす | 必須 | `python3 --version` |
| curl | API サンプルを試す | 必須 | `curl --version` |
| jq | API の結果を見やすくする | あると便利 | `jq --version` |

> **Windows の人へ**
> この手順書のコマンドは、Mac や Linux と同じ「bash」という形式で書いています。
> Windows では **WSL（Ubuntu）** を入れて、その中で作業するのがいちばん確実です。
> PowerShell では `curl` の書き方が違うため、そのままでは動きません。

インストールされていないときの入れ方の例：

```bash
# Mac（Homebrew を使う場合）
brew install python jq

# Ubuntu（WSL を含む）
sudo apt update && sudo apt install -y python3 curl jq
```

移行スクリプトは Python の**標準の機能だけ**で動きます。`pip install` で追加のものを入れる必要はありません。

## 4.3 作業フォルダの形

作業用 PC に、次の形でフォルダを作ります（6.1 で作ります）。

```
metabase-migration/          … 作業フォルダ
├── mb_migrate.py            … 移行スクリプト（このリポジトリの scripts/ から取得）
├── env.sh                   … 接続先と API キーを書くファイル（人に渡さない）
└── export/                  … export の結果（スクリプトが自動で作る）
    ├── meta.json            … いつ・どこから読み出したか
    ├── cards.json           … 質問・モデル・メトリクス
    ├── dashboards.json      … ダッシュボード
    ├── collections.json     … コレクション
    ├── id_map.json          … 旧 ID → 新 ID の対応表（import が作る）
    ├── import_warnings.json … import の注意の一覧（import が作る）
    └── verify_report.json   … 確認の結果（verify が作る）
```

## 4.4 使う値の一覧（作業の前に書き出しておく）

作業中に何度も使う値です。下の表を自分の環境の値で埋めておくと、作業がスムーズです（[付録 C 作業記録シート](#付録-c-作業記録シート) にも同じ表があります）。

| 値 | 例 | 自分の値 |
|---|---|---|
| 旧環境の URL | `https://metabase-old.example.com` | |
| 新環境の URL | `https://metabase-new.example.com` | |
| 旧環境の API キー | `mb_xxxxxxxx…`（5.3 で作る） | （書かずに env.sh にだけ入れる） |
| 新環境の API キー | `mb_yyyyyyyy…`（5.3 で作る） | （書かずに env.sh にだけ入れる） |
| 旧 DB の ID（旧 Metabase の中の番号） | `2`（5.4 で調べる） | |
| 新 DB の ID（新 Metabase の中の番号） | `2`（5.5 で調べる） | |
| 新 DB のホスト・ポート・DB 名・ユーザー名 | `db-new.example.com` / `5432` / `sales` / `metabase_ro` | |

# 5. 事前準備

## 5.1 旧環境の棚卸し

移す量と、手作業で移すものを先に把握します。旧環境に管理者でログインして、次を確かめます。

1. **個人用コレクション**：個人用コレクションの中身は移りません。みんなで使う質問やダッシュボードが入っていたら、持ち主に頼んで共有のコレクションへ移してもらいます
2. **ゴミ箱**：ゴミ箱の中のものは移りません。必要なものは元に戻しておきます
3. **購読・アラート**：ダッシュボードの購読（定期メール）と質問のアラートの一覧を控えます（11.10 のコマンドで一覧を出せます）。7 章で作り直します
4. **メール・Slack の設定**：管理 → 設定 → 「メール」「Slack」の画面を見て、設定値を控えます（パスワードは新しく受け取ります）
5. **接続している DB**：管理 → データベース で、旧環境がつないでいる DB の一覧を見ます。この手順書では、その DB に対応する**新 DB** に付け替えて移します

> **ポイント**：Metabase に最初から入っている「Sample Database」を使った質問は、移行の対象外として自動で外れます（6.5 で注意として表示されます）。

## 5.2 旧環境の編集を止める（凍結）

移行の作業中に旧環境で質問が作られると、その質問は移りません。作業の開始前に利用者へ「この時間からは旧環境で新しく作ったり直したりしないでください」と案内します。

## 5.3 API キーを作る（旧・新の両方）

API キーは、スクリプトが Metabase にログインするための「合鍵」です。**旧環境と新環境のそれぞれで 1 つずつ**作ります。

1. 管理者でログインし、画面右上の四角が並んだアイコンを押して、メニューの「**管理**」を開きます（画面の左上に「Metabase 管理」と表示されます）。以降、この画面を「管理」と書きます
2. 「**設定**」→ 左の一覧の「**認証**」→「**API キー**」を開きます
3. 「**API キーを作成**」を押します
4. キー名に `migration`、グループに **Administrators** を選んで作成します
5. 表示されたキー（`mb_` で始まる文字列）を**その場でコピー**します。この画面を閉じると二度と表示されません

> **注意**：グループは必ず **Administrators** にしてください。ほかのグループでは、設定や権限を読み書きできず、移行が途中で止まります。
> API キーは v0.49 から使えます。旧環境が v0.48 以下で API キーの画面がない場合は、10.3 の方法を使います。

## 5.4 旧 DB の ID を調べる

Metabase は、つないでいる DB に番号（ID）を付けて管理しています。旧環境で、移す DB の ID を調べます。

1. 旧環境で 管理 → **データベース** を開きます
2. 移す DB の名前を押します
3. ブラウザのアドレス欄の末尾の数字が ID です（例：`…/admin/databases/2` なら ID は **2**）

API で調べることもできます（11.5）。

## 5.5 新環境に新 DB を登録する

新環境の Metabase に、新 DB への接続を登録します。**画面**か **API** のどちらかで行います。

### 画面で登録する場合

1. 新環境で 管理 → **データベース** → 「**データベースを追加**」を押します
2. データベースの種類（PostgreSQL、MySQL など）を選びます
3. 表示名を入れます。**旧環境と同じ表示名**にしておくと、利用者が迷いません
4. ホスト、ポート、データベース名、ユーザー名、パスワードを入れて「保存」を押します
5. 一覧に戻ったら、追加した DB を押し、アドレス欄の末尾の数字（**新 DB の ID**）を控えます

### API で登録する場合

11.6（接続の確認）と 11.7（登録）のコマンドを使います。登録の結果に表示される `"id"` が**新 DB の ID**です。

### 確認

- 管理 → **テーブルメタデータ** で新 DB を選び、テーブルの一覧が表示されること
- テーブルが出てこないときは、DB の画面の「**データベーススキーマを同期**」を押して、1〜2 分待ちます（API なら 11.8）

> **ポイント**：テーブルや列が読み込まれる（同期される）前に移行を始めると、「列が見つからない」という注意がたくさん出ます。必ず同期の完了を確かめてから次へ進みます。

# 6. 移行手順

ここからが移行の本番です。**作業用 PC のターミナル**で、上から順に実行します。

## 6.1 作業フォルダとスクリプトを用意する

```bash
mkdir -p ~/metabase-migration
cd ~/metabase-migration
curl -fsSL -o mb_migrate.py \
  https://raw.githubusercontent.com/yoheitaniguchi/test-metabase-migration/main/scripts/mb_migrate.py
python3 mb_migrate.py --help
```

**確認**：`export`、`import`、`verify` の 3 つが表示されれば成功です。

> インターネットからダウンロードできない環境では、このリポジトリの `scripts/mb_migrate.py` をコピーして、作業フォルダに置いてください。

## 6.2 接続先と API キーを設定する

作業フォルダに `env.sh` というファイルを作り、次の内容を書きます。`< >` の部分を自分の値に置き換えます。

```bash
cat > env.sh <<'EOF'
export OLD_MB_URL="<旧環境のURL>"          # 例: https://metabase-old.example.com
export OLD_MB_API_KEY="<旧環境のAPIキー>"   # mb_ で始まる文字列
export NEW_MB_URL="<新環境のURL>"          # 例: https://metabase-new.example.com
export NEW_MB_API_KEY="<新環境のAPIキー>"
EOF
chmod 600 env.sh
```

作ったら、ターミナルに読み込みます。**ターミナルを開き直したときは、毎回この 1 行を実行**します。

```bash
source ~/metabase-migration/env.sh
```

> URL の最後に `/` は付けません。`https://metabase-old.example.com/` ではなく `https://metabase-old.example.com` と書きます。

## 6.3 両方の環境につながるか確かめる

```bash
curl -s "$OLD_MB_URL/api/health"; echo
curl -s "$NEW_MB_URL/api/health"; echo
curl -s -H "x-api-key: $OLD_MB_API_KEY" "$OLD_MB_URL/api/user/current" | jq '{email, is_superuser}'
curl -s -H "x-api-key: $NEW_MB_API_KEY" "$NEW_MB_URL/api/user/current" | jq '{email, is_superuser}'
```

**確認**：

- 1 行目と 2 行目が `{"status":"ok"}` であること
- 3 行目と 4 行目の `is_superuser` が `true` であること（API キーが管理者の権限を持っている）。`email` は `api-key-user-…@api-key.invalid` のような API キー用の名前になりますが、問題ありません

`Unauthenticated` と出たら API キーの貼り付け間違い、`is_superuser` が `false` なら API キーのグループ違いです（5.3 をやり直します）。

## 6.4 旧環境から読み出す（export）

```bash
cd ~/metabase-migration
python3 mb_migrate.py export --run-queries
```

- `--run-queries` を付けると、旧環境で全部の質問を 1 回ずつ実行し、結果の行数を記録します。あとで新環境の結果と比べるのに使います。質問が多い場合や、旧 DB に負荷をかけたくない場合は外してもかまいません

**確認**：最後に `書き出しが終わりました → export` と表示されること。途中の件数が、5.1 の棚卸しで見た数と大きく違わないこと。

表示の例：

```
旧環境に接続しました（Metabase v0.65.7.4）
  設定: 5 件
  データベース: 2 件（1:Sample Database, 2:販売DB）
  グループ: 3 件 / ユーザー: 2 件
  コレクション: 3 件
  SQL スニペット: 1 件
  質問・モデル・メトリクス: 44 件（個人用コレクションなどで対象外: 0 件）
  ダッシュボード: 2 件（対象外: 0 件）
  権限（コレクション・データ）: 書き出しました
  旧環境での実行結果の行数: 44 件を記録しました
書き出しが終わりました → export
```

## 6.5 新環境に登録する（import）

`--db-map` に「**旧 DB の ID:新 DB の ID**」を指定します（5.4 と 5.5 で控えた番号）。

```bash
python3 mb_migrate.py import --db-map <旧DBのID>:<新DBのID>
```

例：旧 DB の ID が 2、新 DB の ID が 2 なら `--db-map 2:2`。DB が複数ある場合は `--db-map 2:2,3:4` のようにカンマでつなぎます。

スクリプトは次の 8 段階で進みます。

| 段階 | やっていること |
|---|---|
| 1/8 | 旧 DB と新 DB のテーブル・列を名前で対応づけ、表示名などのメタデータを写す |
| 2/8 | グループとユーザーを作る（同じ名前・メールのものがあればそれを使う） |
| 3/8 | 一般の設定を写す |
| 4/8 | コレクションを、親から順に作る |
| 5/8 | SQL スニペットを作る |
| 6/8 | ダッシュボードの「枠」を作る |
| 7/8 | 質問・モデル・メトリクスを、元にしている質問が先になる順で作る |
| 8/8 | ダッシュボードにカード・タブ・フィルターを並べ、権限を写す |

**確認**：

- 最後に `取り込みが終わりました` と表示されること
- `[1/8]` の所で「見つからないフィールド 0 件」になっていること。0 でないときは、表示されたテーブル・列が新 DB にあるか、新 DB の管理者に確かめます
- 最後の「注意」の一覧を読み、7 章で手作業にするものを控えます

よく出る注意と意味：

| 注意の文 | 意味と対応 |
|---|---|
| `DB 1 は --db-map にないため、その DB を使う質問 N 件は移していません` | Sample Database など、対応づけていない DB の質問です。不要なら対応は要りません |
| `移せる質問が 1 つもないので、ダッシュボードごと移していません` | 上と同じ理由で、中身が全部対象外のダッシュボードです |
| `新環境に対応するものがないため作成しませんでした（field 123）` | 新 DB に同じ名前の列（またはテーブル）がないため、その質問は作っていません。別のものを指したまま作られるのを防ぐためです。P-6 を確かめ、新 DB を直してから import をもう一度実行するか、新環境で質問を作り直します |
| `フィルター … のつながり先が新環境にないので外しました` | ダッシュボードのフィルターとカードのつながりを外しました。ダッシュボードを編集してつなぎ直します |
| `外部キーの参照先の列が新DBにないので…` | テーブルメタデータの外部キーの設定を移していません。必要なら 管理 → テーブルメタデータ で設定します |
| `セグメント／メジャーの参照は自動で移せません` | 7 章で手作業にします |

> **途中で止まったら**：原因（10 章）を直してから、**同じコマンドをもう一度**実行してください。
> スクリプトは `export/id_map.json` に作ったものを記録しているので、作成済みのものは飛ばして続きから進みます（二重にはできません）。

## 6.6 新環境で質問が動くか確かめる（verify）

```bash
python3 mb_migrate.py verify
```

新環境で、移した全部の質問を 1 回ずつ実行し、結果を表示します。

**確認**：

- 「質問の実行」の結果が `失敗 0 件` であること
- `[旧も失敗]` と出た質問は、旧環境でも同じく実行できなかったもの（例：既定値のない必須の変数がある SQL の質問）です。移行の失敗ではないので、新環境の画面で変数に値を入れて動くかを確かめます。export で `--run-queries` を付けていないと区別できず `[NG]` になります
- `--run-queries` を付けて export した場合、`行数の差 0 件` であること。差があるときは、新 DB のデータが旧 DB と同じかを確かめます（データの更新の時期の違いなら問題ありません）
- 「ダッシュボードのカード数」がすべて `OK` であること

表示の例：

```
■ 件数の比較（旧環境の書き出し → 新環境に作成できた数）
  コレクション        : 3 → 3
  質問・モデル等      : 44 → 5
  ダッシュボード      : 2 → 1
■ 質問の実行（新環境）
  [OK  ] カテゴリ別注文数（新ID 40）行数 2 / 旧 2
  [OK  ] 都道府県別の顧客（SQL）（新ID 44）行数 3 / 旧 3
  結果: 成功 5 件 / 失敗 0 件 / 旧環境でも失敗 0 件 / 行数の差 0 件
■ ダッシュボードのカード数
  [OK  ] 営業ダッシュボード: 4 → 4  https://metabase-new.example.com/dashboard/2
```

（この例では、Sample Database を使う 39 件の質問と 1 件のダッシュボードが対象外のため、件数が少なくなっています）

# 7. 手作業で仕上げる項目

スクリプトで移せないものを、新環境の画面で設定します。

## 7.1 ユーザーのパスワード

パスワードは安全のため API で読み出せないので、移りません。次のどちらかで設定します。

- **メールを設定済みの場合**：管理 → **ユーザー** で各ユーザーの「…」→「パスワードをリセット」を押すと、本人にメールが届きます
- **メールを設定していない場合**：同じ画面で仮のパスワードを発行して、本人に安全な方法で伝えます。API で設定する方法は 11.12 にあります

本人には、初回ログイン後にパスワードを変えてもらいます。

## 7.2 メールと Slack

管理 → 設定 → **メール**／**Slack** に、5.1 で控えた値を入れます。パスワードやトークンは、担当者から新しく受け取ります。

## 7.3 ダッシュボードの購読と質問のアラート

5.1 で控えた一覧を見ながら、新環境のダッシュボード・質問の画面で作り直します（7.2 が終わってから行います）。

## 7.4 そのほか（使っている場合だけ）

| 項目 | 場所 |
|---|---|
| セグメント・メジャー | 管理 → テーブルメタデータ |
| アクション（ボタン） | モデルの画面 → アクション |
| タイムラインとイベント | コレクションの画面 → タイムライン |
| ドキュメント | 旧環境で内容を確認して作り直す |
| サイトの URL | 管理 → 設定 → 一般 の「**サイト URL**」に**新環境の URL** を入れる（メールのリンクに使われます）。11.13 の API でも設定できます |
| 不要な空のコレクション | 対象外の質問しか入っていなかったコレクションは、中身を確かめてからゴミ箱へ |

# 8. 移行後の確認手順

6.6 の verify はスクリプトによる確認です。ここでは**人の目**で確認します。確認した項目には ✓ を付け、[付録 C](#付録-c-作業記録シート) に記録します。

## 8.1 管理者による確認

| # | 確認する項目 | 確かめ方 | 期待する結果 |
|---|---|---|---|
| C-1 | 新環境が動いている | `curl -s "$NEW_MB_URL/api/health"` | `{"status":"ok"}` |
| C-2 | 新 DB につながっている | 管理 → データベース | 新 DB の状態が「有効」 |
| C-3 | 旧 DB につながっていない | 管理 → データベース | 旧 DB が一覧にない |
| C-4 | コレクションの構造 | 「私たちのアナリティクス」を旧・新で並べて見る | 同じ名前・同じ入れ子 |
| C-5 | 主要なダッシュボード | よく使うダッシュボードを旧・新で並べて開く | グラフの形と数字が同じ（データが同じ場合） |
| C-6 | フィルター | ダッシュボードのフィルターで値を選ぶ | 旧環境と同じ絞り込み結果 |
| C-7 | タブ | タブのあるダッシュボードで各タブを開く | 旧と同じカードが並ぶ |
| C-8 | SQL の質問 | SQL の質問を開いて実行 | エラーにならない |
| C-9 | モデル | モデルを開いて列の表示名を見る | 旧で編集した表示名になっている |
| C-10 | 設定 | 管理 → 設定 → 一般・ローカライズ | サイト名・言語・タイムゾーンが旧と同じ |
| C-11 | ユーザーとグループ | 管理 → ユーザー、グループ | 人数とグループの所属が旧と同じ |
| C-12 | 権限 | 管理 → 権限 の「データ」「コレクション」 | 旧と同じ設定 |
| C-13 | 手作業の項目 | 7 章の項目 | すべて設定済み |

API で件数を比べたいときは、11.9 と 11.11 のコマンドを旧・新の両方に実行して、数を比べます。

## 8.2 利用者による確認

管理者の確認が終わったら、各部署の代表の人に新環境で次を試してもらいます。

1. 自分のアカウントでログインできる
2. いつも見ているダッシュボードが開ける
3. 見えてはいけないコレクションが見えない（権限が正しい）
4. 質問を新しく作って保存できる

## 8.3 合格の基準

次をすべて満たしたら、移行は完了です。

- verify の結果が「失敗 0 件」で、ダッシュボードのカード数がすべて `OK`
- 8.1 の C-1〜C-13 がすべて期待どおり
- 8.2 で利用者から問題の報告がない（問題があれば 10 章で直す）

# 9. 切り替えと後片付け

1. **利用者への案内**：新環境の URL と、7.1 のパスワードの扱いを知らせます
2. **旧環境の扱い**：すぐには止めず、しばらく（例：2 週間）残して、見比べられるようにします。その間は旧環境で編集しないよう案内します
3. **API キーの削除**：旧・新の両方で、管理 → 設定 → 認証 → API キー から `migration` を削除します（新環境で今後も API を使う場合は、用途ごとに新しいキーを作ります）
4. **作業ファイルの削除**：作業用 PC の `export` フォルダと `env.sh` を削除します

```bash
rm -rf ~/metabase-migration/export ~/metabase-migration/env.sh
```

5. **旧環境の停止**：期間が過ぎて問題がなければ、旧環境を止めます

# 10. うまくいかないとき

## 10.1 よくあるエラーと対応

| 表示 | 原因 | 対応 |
|---|---|---|
| `[エラー] 旧環境 の URL か API キーが設定されていません` | `env.sh` を読み込んでいない | `source ~/metabase-migration/env.sh` を実行する |
| `HTTP 401` / `Unauthenticated` | API キーが違う・削除された | 5.3 で作り直して `env.sh` を直す |
| `HTTP 403` | API キーのグループが Administrators でない | 5.3 で Administrators のキーを作り直す |
| `接続できません` | URL の間違い、ネットワーク・VPN | ブラウザで同じ URL を開けるか確かめる |
| `旧DB N のメタデータがありません` | `--db-map` の旧 DB の ID が違う | 5.4 で ID を確かめる |
| `新DBにテーブルがありません` | 新 DB の同期がまだ、またはテーブル名が違う | 5.5 の同期をやり直す。名前の違いは新 DB の管理者に確認 |
| verify で `[NG]` が出る | 新 DB の列・権限・SQL の書き方の違い、必須の変数がある SQL など | 表示されたエラー文を読み、新環境の画面でその質問を開いて直す。「値を選択する必要があります」のような文なら、必須の変数に値を入れずに実行しただけなので、画面で値を入れて動けば問題ありません |
| `通信に失敗しました` が途中で出る | 重い質問の実行がタイムアウトした、通信が切れた | 同じコマンドをもう一度実行する（import は続きから進みます） |
| ダッシュボードのフィルターが効かない | フィルターがつながる列が新 DB にない | ダッシュボードを編集し、フィルターの対応づけをやり直す |

## 10.2 やり直したいとき

- **途中で止まった**：原因を直して、同じ `import` コマンドをもう一度実行します（続きから進みます）
- **最初からやり直したい**：新環境の「まっさらな状態」に戻す必要があります。新環境を作り直す（アプリケーション DB を空にして Metabase を立ち上げ直す）のがいちばん確実です。そのあと 5.3（新環境の API キー）、5.5（新 DB の登録）からやり直し、`export/id_map.json` と `export/dashboards_done.json` を削除してから 6.5 を実行します
- 旧環境は何も変わっていないので、旧環境に影響はありません

## 10.3 旧環境に API キーの画面がない（v0.48 以下）

`env.sh` の `OLD_MB_API_KEY` の行の代わりに、管理者のメールアドレスとパスワードを書きます。

```bash
export OLD_MB_USER="<旧環境の管理者のメールアドレス>"
export OLD_MB_PASSWORD="<旧環境の管理者のパスワード>"
```

また、v0.49 以下ではデータの権限の形式が違うため、自動では移りません。import の最後に注意が出るので、新環境の 管理 → 権限 で手作業で設定します。

# 11. API サンプル集（コピペ用）

移行で使う API を、そのままコピーして使える形でまとめました。スクリプトの中でも同じ API を使っています。

## 11.0 準備（最初に 1 回）

対象の環境を変数に入れます。**旧環境を操作するときと新環境を操作するときで、ここだけを入れ替え**ます。

```bash
# 旧環境を操作する場合
export MB_URL="$OLD_MB_URL"; export MB_API_KEY="$OLD_MB_API_KEY"

# 新環境を操作する場合
export MB_URL="$NEW_MB_URL"; export MB_API_KEY="$NEW_MB_API_KEY"
```

以降のサンプルは、すべて `$MB_URL` と `$MB_API_KEY` を使います。`| jq` は結果を見やすくするためのものなので、jq がなければ外してもかまいません。

**API キーの代わりにログインして使う場合**（11.3 でセッション ID を取ったとき）は、各コマンドの `-H "x-api-key: $MB_API_KEY"` を `-H "X-Metabase-Session: $MB_SESSION"` に置き換えます。

## 11.1 動いているか確かめる

```bash
curl -s "$MB_URL/api/health"
```

結果：`{"status":"ok"}`

## 11.2 バージョンを確かめる

```bash
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/session/properties" | jq '.version'
```

結果の例：`{"date": "2026-11-27", "tag": "v0.65.7.4", "hash": "615478e"}`

## 11.3 ログインしてセッション ID を取る／ログアウトする

```bash
# ログイン（結果の "id" がセッション ID）
export MB_SESSION=$(curl -s -X POST "$MB_URL/api/session" \
  -H "Content-Type: application/json" \
  -d '{"username": "<メールアドレス>", "password": "<パスワード>"}' | jq -r '.id')
echo "$MB_SESSION"

# ログアウト（使い終わったら）
curl -s -X DELETE "$MB_URL/api/session" -H "X-Metabase-Session: $MB_SESSION"
```

## 11.4 API キーを作る

画面で作れない事情があるときに使います。11.3 でログインしたセッションが必要です。`group_id` の `2` は Administrators グループです。

```bash
curl -s -X POST "$MB_URL/api/api-key" \
  -H "X-Metabase-Session: $MB_SESSION" \
  -H "Content-Type: application/json" \
  -d '{"name": "migration", "group_id": 2}' | jq '{name, unmasked_key}'
```

`unmasked_key` がキーです。この時だけ表示されます。

## 11.5 接続している DB の一覧（DB の ID を調べる）

```bash
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/database" \
  | jq '.data[] | {id, name, engine}'
```

## 11.6 新 DB に接続できるか試す（登録はしない）

```bash
curl -s -X POST "$MB_URL/api/database/validate" \
  -H "x-api-key: $MB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "details": {
      "engine": "postgres",
      "details": {
        "host": "<新DBのホスト>",
        "port": 5432,
        "dbname": "<新DBのDB名>",
        "user": "<新DBのユーザー名>",
        "password": "<新DBのパスワード>",
        "ssl": true
      }
    }
  }' | jq '{valid, message}'
```

`"valid": true` なら接続できます。`false` のときは `message` に理由が出ます。

## 11.7 新 DB を登録する

PostgreSQL の例です。

```bash
curl -s -X POST "$MB_URL/api/database" \
  -H "x-api-key: $MB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "engine": "postgres",
    "name": "<表示名（旧環境と同じ名前を推奨）>",
    "details": {
      "host": "<新DBのホスト>",
      "port": 5432,
      "dbname": "<新DBのDB名>",
      "user": "<新DBのユーザー名>",
      "password": "<新DBのパスワード>",
      "ssl": true
    }
  }' | jq '{id, name, engine}'
```

MySQL の場合は、`"engine": "mysql"`、`"port": 3306` にします。結果の `id` が新 DB の ID です。

## 11.8 DB のテーブル・列を読み込み直す（同期）

```bash
# テーブルと列の読み込み（スキーマの同期）
curl -s -X POST -H "x-api-key: $MB_API_KEY" "$MB_URL/api/database/<DBのID>/sync_schema"

# フィルターの候補値の読み込み直し
curl -s -X POST -H "x-api-key: $MB_API_KEY" "$MB_URL/api/database/<DBのID>/rescan_values"
```

結果は `{"status":"ok"}`。実際の読み込みは裏で続くので、1〜2 分待ってから 11.9 で確かめます。

## 11.9 DB のテーブルと列の一覧

```bash
curl -s -H "x-api-key: $MB_API_KEY" \
  "$MB_URL/api/database/<DBのID>/metadata?include_hidden=true" \
  | jq '.tables[] | {id, schema, name, columns: [.fields[].name]}'
```

旧・新で実行して、テーブル名・列名が同じかを比べられます。

## 11.10 移行前の棚卸し（件数と一覧）

```bash
# コレクションの一覧（個人用を除く）
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/collection" \
  | jq '[.[] | select(.personal_owner_id == null and (.id|type) == "number")] | map({id, name, location})'

# 質問・モデル・メトリクスの件数（種類ごと）
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/card?f=all" \
  | jq 'group_by(.type) | map({type: .[0].type, count: length})'

# ダッシュボードの一覧
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/dashboard/?f=all" \
  | jq 'map({id, name, collection_id})'

# ダッシュボードの購読の一覧（7.3 で作り直す）
# ※ /api/pulse と /api/alert は、v0.54 以降は新しい /api/notification に置き換わりつつあり、
#   将来の版でなくなる予定です。動かないときは管理画面で一覧を確かめてください
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/pulse" \
  | jq 'map({id, name, dashboard_id})'

# 質問のアラートの件数（7.3 で作り直す）
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/alert" | jq 'length'
```

## 11.11 コレクション・質問・ダッシュボードの中身を見る

```bash
# コレクションの中身
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/collection/<コレクションのID>/items" \
  | jq '.data[] | {model, id, name}'

# 質問の定義（dataset_query がクエリの中身）
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/card/<質問のID>" \
  | jq '{id, name, type, display, collection_id, dataset_query}'

# ダッシュボードのカード・タブ・フィルター
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/dashboard/<ダッシュボードのID>" \
  | jq '{name, parameters, tabs: [.tabs[].name], cards: [.dashcards[] | {card_id, row, col}]}'

# 名前で探す（日本語は --data-urlencode で渡す）
curl -s -G -H "x-api-key: $MB_API_KEY" "$MB_URL/api/search" --data-urlencode "q=営業" \
  | jq '.data[] | {model, id, name}'
```

## 11.12 ユーザー・グループ

```bash
# グループの一覧
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/permissions/group" | jq 'map({id, name})'

# グループを作る
curl -s -X POST "$MB_URL/api/permissions/group" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "営業チーム"}' | jq '{id, name}'

# ユーザーの一覧
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/user" | jq '.data[] | {id, email, group_ids}'

# ユーザーを作る（user_group_memberships の 1 は All Users）
curl -s -X POST "$MB_URL/api/user" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"first_name": "花子", "last_name": "架空", "email": "hanako@example.com",
       "user_group_memberships": [{"id": 1}, {"id": <グループのID>}]}' | jq '{id, email}'

# ユーザーに仮のパスワードを設定する（7.1）
curl -s -X PUT "$MB_URL/api/user/<ユーザーのID>/password" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"password": "<仮のパスワード>"}' -w "%{http_code}\n"
```

パスワード設定の結果が `204` なら成功です。

## 11.13 設定を見る・変える

```bash
# 主な設定の値を見る
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/setting" \
  | jq 'map(select(.key | IN("site-name","site-url","site-locale","report-timezone","start-of-week"))) | map({key, value})'

# 1 つ変える（例：サイトの URL を新環境の URL にする）
curl -s -X PUT "$MB_URL/api/setting/site-url" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"value": "<新環境のURL>"}' -w "%{http_code}\n"

# まとめて変える
curl -s -X PUT "$MB_URL/api/setting" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"report-timezone": "Asia/Tokyo", "start-of-week": "monday"}' -w "%{http_code}\n"
```

結果が `204` なら成功です。

## 11.14 コレクション・質問・ダッシュボードを作る

スクリプトが中で行っていることを、1 件ずつ手で行う例です。少しだけ直したいときに使います。

```bash
# コレクションを作る（parent_id を省くと一番上に作る）
curl -s -X POST "$MB_URL/api/collection" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "営業部", "description": "営業部の分析", "parent_id": null}' | jq '{id, name}'

# SQL の質問を作る（database は新 DB の ID）
curl -s -X POST "$MB_URL/api/card" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "注文の件数（SQL）",
    "type": "question",
    "display": "scalar",
    "collection_id": <コレクションのID>,
    "visualization_settings": {},
    "dataset_query": {
      "type": "native",
      "database": <新DBのID>,
      "native": {"query": "SELECT count(*) FROM orders"}
    }
  }' | jq '{id, name}'

# 質問を実行する（結果の行数を見る）
curl -s -X POST "$MB_URL/api/card/<質問のID>/query" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" -d '{}' \
  | jq '{status, row_count, rows: .data.rows[:5]}'

# ダッシュボードを作る
curl -s -X POST "$MB_URL/api/dashboard" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "営業ダッシュボード", "collection_id": <コレクションのID>}' | jq '{id, name}'

# ダッシュボードに質問を置く（id は新しく置くカードなので負の数にする）
curl -s -X PUT "$MB_URL/api/dashboard/<ダッシュボードのID>" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "dashcards": [
      {"id": -1, "card_id": <質問のID>, "row": 0, "col": 0, "size_x": 12, "size_y": 6,
       "parameter_mappings": [], "visualization_settings": {}}
    ]
  }' | jq '{name, cards: [.dashcards[] | {id, card_id}]}'
```

> **注意**：ダッシュボードの `PUT` は、送った `dashcards` で**全部を置き換え**ます。すでにカードがあるダッシュボードに足すときは、先に 11.11 で今のカードを取り出し、それに足した一覧を送ります。

## 11.15 権限を見る・変える

```bash
# コレクションの権限（write=編集、read=閲覧、none=なし）
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/collection/graph" | jq '.'

# データの権限
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/permissions/graph" | jq '.groups'

# コレクションの権限を変える（revision は直前に取得した値を入れる）
REV=$(curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/collection/graph" | jq '.revision')
curl -s -X PUT "$MB_URL/api/collection/graph" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d "{\"revision\": $REV, \"groups\": {\"<グループのID>\": {\"<コレクションのID>\": \"write\"}}}" | jq '.groups'
```

## 11.16 SQL スニペット

```bash
# 一覧
curl -s -H "x-api-key: $MB_API_KEY" "$MB_URL/api/native-query-snippet" | jq 'map({id, name, content})'

# 作る
curl -s -X POST "$MB_URL/api/native-query-snippet" \
  -H "x-api-key: $MB_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "有効な注文", "content": "quantity > 0"}' | jq '{id, name}'
```

## 11.17 移行スクリプトのコマンド（まとめ）

```bash
source ~/metabase-migration/env.sh
cd ~/metabase-migration
python3 mb_migrate.py export --run-queries          # 旧 → JSON
python3 mb_migrate.py import --db-map <旧DBのID>:<新DBのID>   # JSON → 新
python3 mb_migrate.py verify                        # 新環境で確認
```

| オプション | 意味 |
|---|---|
| `export --out <フォルダ>` | 書き出し先を変える（既定は `export`） |
| `export --run-queries` | 旧環境で質問を実行し、行数を記録する |
| `import --db-map 2:3,4:5` | 旧 DB と新 DB の ID の対応（必須） |
| `import --skip-users` | ユーザー・グループ・権限を移さない |
| `import --skip-metadata` | テーブル・列の表示名などを移さない |
| `import --in <フォルダ>` / `verify --in <フォルダ>` | export の書き出し先を指定する |

# 付録 A 用語集

| 用語 | 意味 |
|---|---|
| Metabase | データベースの中身をグラフや表で見られるようにする、ブラウザで使う分析ツール |
| OSS 版 | 無償で使える Metabase。有償版（Pro / Enterprise）より機能が少ない |
| アプリケーション DB | Metabase 自身の設定や、作った質問・ダッシュボードを保存しているデータベース。分析するデータとは別 |
| 旧 DB ／ 新 DB | 分析するデータが入っているデータベース。旧環境は旧 DB、新環境は新 DB につなぐ |
| API | プログラムから Metabase を操作する窓口。この手順書では REST API（URL に HTTP で命令を送る形式）を使う |
| API キー | API を使うときに、誰が操作しているかを示す合鍵。`mb_` で始まる |
| コレクション | 質問やダッシュボードを入れるフォルダ |
| 質問（カード） | 保存したクエリとその見せ方。API では「card」と呼ぶ |
| モデル | 質問の一種で、ほかの質問の元データとして使うために整えたもの |
| メトリクス | 「売上合計」のように、決まった集計を名前を付けて保存したもの |
| ダッシュボード | 質問を並べて 1 画面で見られるようにしたもの |
| スニペット | SQL の中で使い回す部品 |
| ID | Metabase が中身に付ける番号。旧と新で番号が変わるので、スクリプトが付け替える |
| 同期 | Metabase が DB のテーブルと列の一覧を読み込むこと |
| export ／ import ／ verify | この手順書のスクリプトの 3 つの段階（読み出し／登録／確認） |

# 付録 B 新環境の構築例（Docker）

P-2 の新環境がまだない場合の、最小の構築例です。本番では、サーバーの管理者と相談して、HTTPS やバックアップの設定を加えてください。

```bash
# 新環境のアプリケーション DB（PostgreSQL）と Metabase OSS を立ち上げる例
docker network create metabase-net

docker run -d --name metabase-appdb --network metabase-net \
  -e POSTGRES_USER=metabase -e POSTGRES_PASSWORD=<アプリDBのパスワード> -e POSTGRES_DB=metabaseappdb \
  -v metabase-appdb-data:/var/lib/postgresql/data \
  postgres:16

docker run -d --name metabase --network metabase-net -p 3000:3000 \
  -e MB_DB_TYPE=postgres -e MB_DB_HOST=metabase-appdb -e MB_DB_PORT=5432 \
  -e MB_DB_DBNAME=metabaseappdb -e MB_DB_USER=metabase -e MB_DB_PASS=<アプリDBのパスワード> \
  metabase/metabase:v0.65.7.4
```

- `metabase/metabase` が **OSS 版**のイメージです（有償版は `metabase/metabase-enterprise`）
- 起動後 1〜2 分して `http://<サーバー>:3000` を開くと、最初の管理者アカウントを作る画面が出ます
- 旧環境と同じバージョンにそろえたい場合は、`v0.65.7.4` の部分を旧環境のバージョンに変えます

# 付録 C 作業記録シート

コピーして使ってください。

```
■ 作業日時       ：　　　　年　　月　　日　　：　　〜　　：
■ 作業者         ：
■ 旧環境 URL / 版：　　　　　　　　　　　　　 / v
■ 新環境 URL / 版：　　　　　　　　　　　　　 / v
■ DB の対応       ：旧 DB ID（　　）→ 新 DB ID（　　）

[ ] 3章  前提条件 P-1〜P-11 を確認した
[ ] 5.1  棚卸し（コレクション　件 / 質問　件 / ダッシュボード　件 / 購読　件）
[ ] 5.2  旧環境の凍結を案内した
[ ] 5.3  API キーを作った（旧・新）
[ ] 5.5  新 DB を登録し、同期を確認した
[ ] 6.4  export 完了
[ ] 6.5  import 完了（注意　件 → 対応済み）
[ ] 6.6  verify：成功　件 / 失敗　件 / 行数の差　件
[ ] 7章  手作業の項目（パスワード / メール / Slack / 購読 / アラート / サイトの URL / その他）
[ ] 8.1  C-1〜C-13 を確認した
[ ] 8.2  利用者の確認（部署：　　　　　　　　）
[ ] 9章  案内・API キー削除・作業ファイル削除
■ 気づいたこと・残った課題：
```
