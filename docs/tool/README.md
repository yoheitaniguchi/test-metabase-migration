# docs/tool

Metabase DB 移行支援ツール（`tool/`）の計画と記録を置く場所です。

| 文書 | 中身 |
| --- | --- |
| [setup.md](setup.md) | 環境構築手順（新人向け。道具、検証環境の起動と初期設定、ツールの起動、サイト定義、つなぐまで。各手順に確認ポイント） |
| [walkthrough.md](walkthrough.md) | 動作確認手順（新人向け。検証環境で、つなぐ・スナップショット・構成の出力・E2E・登録・付け替え・移行後の確認・元に戻す・戻したあとの比べを通す。各手順に期待する結果と確かめ方） |
| [plan.md](plan.md) | 実装計画（段階 1〜5 の作業と完了条件） |
| [k11-assessment.md](k11-assessment.md) | K-11 見極め報告（既存アプリの殻と芯の線引き、移植の可否） |
| [operations.md](operations.md) | 1-2 運用の細部（フォルダ構成、Issue・PR・CI・レビューの決まり） |
| [decisions.md](decisions.md) | 決定の記録（Q2〜Q6、R1〜R7、D1〜D6） |
| [execution-plan.md](execution-plan.md) | 実行計画（Metabase に送る呼び出しの一覧）の形 |
| [record-format.md](record-format.md) | 記録の形（書き換える前の記録と実行記録） |
| [script.md](script.md) | スクリプトの書き出し（F-5。流し方、送る前の確かめ、実行記録） |
| [site-drift.md](site-drift.md) | サイト間のずれの確かめと、サイトごとの棚卸し（K-8） |
| [registration.md](registration.md) | データソースの一括登録（定義ファイルの形、判定、パスワードの扱い、外す手順） |
| [config-export.md](config-export.md) | 構成の出力（出す範囲、秘密情報、権限の形、ID の持ち方と除く項目、保存した出力を 2 つ比べる） |
| [config-compare.md](config-compare.md) | 画面実行とスクリプト実行の突き合わせ（代表的な操作、ID を名前に置き換えて比べる決めごと） |
| [post-migration-check.md](post-migration-check.md) | 移行後確認（F-7。画面の使い方、質問の実行の決まり、スナップショットの形、同期の確かめ、比べ方と区分） |
| [f4-targets.md](f4-targets.md) | F-4 の対象リストと対象外リスト（K-4。v0.48.5 で確かめた可否、回ごとの確定の記録） |
| [f4-changes.md](f4-changes.md) | F-4 の入り口：構成の出力を直して読み込み、変更を作る（直し方、止める場合） |
| [runbook.md](runbook.md) | 移行の手順書（5-1。1 サイトずつの手順、保存するもの、続けるか戻すかの判断、切り戻し、リハーサルの記録） |
| [safety-measures.md](safety-measures.md) | 旧画面にあった安全策の一覧と、新しい形で芯と画面のどちらが担うか（F-8） |

## 企画書の所在

企画書（「Metabase DB 移行支援ツール 企画書」）の正本は、このリポジトリには置きません。正本はムーが手元で管理しています（D1）。

- 企画書の内容を確かめたいときや、変えたいときは、ムーに問い合わせる
- 実装の中で企画書と食い違うことが分かったら、ラベル `企画書の変更案` を付けた Issue に変更案を書く。正本への反映はムーが行う

## このリポジトリに書かないもの

このリポジトリは公開されています。本番の接続先（ホスト名・URL・DB 名）、メールアドレス、パスワードや API キー、社内の情報は、文書にも Issue・PR にも書きません。例を書くときは検証環境の値か架空の値を使います。
