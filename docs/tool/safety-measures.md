# 旧画面にあった安全策の一覧

既存の画面（`app/`）にあった安全策を一覧にし、新しい画面（段階 2）でも落とさないための要件にします（K-11 見極め報告 8 章、企画書 F-8・§6）。#15 で作りました。

- 「担う側」は、新しい形でどこがその安全策を受け持つかです。**芯** は `tool/src/core/`・`tool/src/api/` の関数と実行記録、**画面** は段階 2 で作る画面です
- 芯が担うものは、画面からでも、あとで作る Python スクリプト（段階 3）からでも同じように効くようにします。画面は芯の判定を出して、ボタンを押せなくするだけにします
- 「芯の今」は、段階 1 を終えた時点で芯にあるかどうかです。「まだ」のものは段階 2 で入れます
- 段階 2 の付け替えの画面の Issue（[plan.md](plan.md) の 2-2）は、この一覧を要件として参照します。その Issue の完了条件に「safety-measures.md の付け替えの安全策のうち、画面が担う項目がすべて入っている」を入れます
- #15 は、段階 2 の画面の Issue を立ててこの一覧を参照させた時点で閉じます

## 付け替え（データソースの新旧入れ替え）

| # | 安全策 | 旧画面での場所 | 担う側 | 芯の今 |
| --- | --- | --- | --- | --- |
| S1 | 実行の前に「実行」と打って確かめる。打つまで実行のボタンを押せない | `steps/Execute.tsx`（確認の入力） | 画面 | ―（画面だけのもの） |
| S2 | 書き換える前の記録を保存してからでないと実行できない | `steps/Execute.tsx`（`backup` がないと押せない） | 芯と画面。記録は芯の `makeBackup` で作る。保存を済ませるまで実行させないのは画面 | 記録を作る関数はある |
| S3 | 一度実行したら、同じ抽出のまま実行し直せない（古い抽出のまま 2 回送らない）。もう一度付け替えるときは旧データソースを読み直す | `App.tsx`（`executed` で前の段を固める）、`steps/Execute.tsx`（実行のあとは結果だけを出し、実行のボタンを出さない）、`steps/NewSourceView.tsx`・`steps/Review.tsx`（`locked`） | **芯**（実行記録）。画面はそれを出すだけ。K-11 8 章のとおり、芯の実行記録で担う形に移す | ある（#27。記録の計画の指紋 `planId` と `rerunStop`。`buildSiteExecutionPlan` に記録を渡すと作らない） |
| S4 | 実行中・元に戻している最中・読み込みや同期の最中は、ほかの段への移動・最初の画面へ戻る・元に戻すへの移動をできなくする | `App.tsx`（`navLocked = busy \|\| running`。`running` は `steps/Execute.tsx` と `steps/Rollback.tsx` の両方から知らせる） | 画面 | ―（画面だけのもの） |
| S5 | 実行中・元に戻している最中や、実行の記録と結果をまだ保存していないときは、ページを閉じる前に確かめる | `App.tsx`（`beforeunload`） | 画面 | ―（画面だけのもの） |
| S6 | 実行の記録と結果をまだ保存していないときは、最初の画面に戻る前に確かめる。ソースを選び直す画面を開いたときも、結果が消えると知らせる | `App.tsx`（`window.confirm`、ステップ 1 の注意） | 画面。段階 2 では、サイトの切り替えとログアウトの前の確かめ（Q4）に引き継ぐ | ―（画面だけのもの） |
| S7 | 実行中・元に戻している最中に「途中で止める」ことができる。止めたら、あとの呼び出しと送り終えたあとの実行はしない。書き換える前に止めたときは「何も書き換えていない」と出す | `steps/Execute.tsx`・`steps/Rollback.tsx`、`api/execute.ts` | 芯（止める判定）と画面（ボタン） | ある（`runPlan` の `shouldStop`。[execution-plan.md](execution-plan.md)） |
| S8 | 失敗しても自動では戻さない。失敗や途中で止めたときは「元に戻す」を促す | `steps/Execute.tsx`（結果の表） | 芯（`rollbackAdvice`）と画面（出し方） | ある（R2） |
| S9 | 前の段を変えたら、後ろの段の結果を消す（古い計画のまま進めない） | `App.tsx`（`resetFrom`） | 画面 | ―（画面だけのもの） |
| S10 | 書き換えられない質問（`blocked`）は送らない。組をまたぐ多重割り当てがある計画は実行させない | `steps/Review.tsx`（`blocked` の質問は選べない） | 芯 | ある（`buildSwitchPlan` は `blocked` の質問を計画から外す。`buildSiteExecutionPlan` は `stops` があると計画を作らない） |
| S11 | 元に戻す前に「元に戻す」と打って確かめる | `steps/Rollback.tsx` | 画面 | ―（画面だけのもの） |
| S12 | 別の Metabase で取った記録では元に戻せない | `steps/Rollback.tsx`（`otherServer`） | **芯**。記録のサイト（`site.uuid`、なければ `site.url`）とつないでいるサイトを比べる関数を芯に置き、画面はその結果でボタンを押せなくする | ある（#27。`rollbackSiteStop`。`buildRollbackPlan` と実行器の `rollback` は、別のサイトの記録では作らない・送らない） |
| S13 | 管理者でないアカウントでは先へ進めない。元に戻すこともできない | `App.tsx`・`steps/Connect.tsx`（`is_superuser`）、`steps/Rollback.tsx` | 画面（つなぐときの確かめ） | ―（画面だけのもの） |
| S14 | つないだあとは、接続先の入力を変えられない（途中で宛先が変わらない） | `steps/Connect.tsx` | 画面。段階 2 ではサイトの切り替え（2-2）に置き換わる | ―（画面だけのもの） |
| S15 | パスワード・API キーは、つないだらすぐ入力欄から消す。つないだあとの読み込みに失敗したら、そのセッションを閉じる。切断や最初の画面へ戻るときはログアウトする | `steps/Connect.tsx`、`App.tsx` | 画面（認証情報を保持しない。K-3） | ―（画面だけのもの） |
| S16 | 監査用のデータベースは旧・新の候補に出さない。同じデータソースを旧と新の両方に選べない | `steps/SelectSources.tsx`（`is_audit`、片方を選ぶともう片方を外す） | 芯と画面。同じものを旧と新にしないことは、複数の組では芯の `pairStops`（旧と新が同じ）で止める。候補から外すのは画面 | 旧と新が同じ組を止める判定はある（#13）。監査用を外すのは画面 |
| S17 | 書き換えるものが 0 件なら、記録の保存も実行もできない | `steps/Execute.tsx`（`total === 0`） | 画面 | ―（画面だけのもの） |
| S18 | 実行の前に保存した記録（結果を含まない）で元に戻すときは、新のテーブルに作ったセグメント・メトリックは外せないので手で外すよう知らせる | `steps/Rollback.tsx`（`!backup.results`） | 画面（記録に結果があるかは芯の記録の形で分かる） | ―（画面だけのもの） |
| S19 | 確かめた版と違う Metabase につないだら、計画の中身をよく確かめるよう知らせる | `steps/Connect.tsx`（`TESTED_VERSIONS`） | 画面。段階 2 では R5（API キー接続は「未検証」と出す）と併せて出す | ―（画面だけのもの） |

## 新しい画面での場所（#29）

付け替えの安全策が、新しい画面（`tool/src/app/`）のどこにあるかです。判定の純粋関数は `switchModel.ts`（単体テスト `tool/test/switchModel.test.ts`）と `session.ts`（`tool/test/session.test.ts`）にあります。

| # | 新しい画面での場所 |
| --- | --- |
| S1 | `switch/ExecuteStep.tsx`（「実行」と打つまで押せない。`runBlock`） |
| S2 | `switch/ExecuteStep.tsx`（書き換える前の記録を保存するまで押せない。`runBlock`） |
| S3 | 芯の `rerunStop` を `saveBlock`・`runBlock` と `executeSite` で使う。画面は実行したら前の段を固め（`SwitchFlow.tsx` の `locked`）、「計画を作り直す」は実行記録を保存してから |
| S4 | `App.tsx`・`switch/SwitchFlow.tsx`（`navLocked`。読み込み中・実行中・元に戻している最中は、画面も段も移れない） |
| S5 | `App.tsx`（`guardUnload`） |
| S6 | `App.tsx`（`leaveBlock`。実行記録・元に戻した記録を保存するまで、サイトの切り替えとログアウトを止める。Q4） |
| S7 | `switch/ExecuteStep.tsx`・`switch/RollbackView.tsx`（「途中で止める」。サイトの確かめの間や、1 件も送る前に止めたら「何も書き換えていません」と出し、結果にせずにやり直せる） |
| S8 | `switch/parts.tsx` の `ResultTables`（芯の `rollbackAdvice` を出す。自動では戻さない） |
| S9 | `switchModel.ts` の `changeRows`（組の旧か新を選び直したら、その組の読み出し・手で決めた対応・外した質問を消す。手で決めた対応を変えたら、その組の外した質問を消す） |
| S10 | 芯の `buildSitePlan` の `stops` を、`saveBlock` と内容の確認の段に出す。`blocked` の質問は選べない（`switch/ReviewStep.tsx`） |
| S11 | `switch/RollbackView.tsx`（「元に戻す」と打つまで押せない。`rollbackBlock`） |
| S12 | 芯の `rollbackSiteStop` を `rollbackBlock` で使い、ボタンを押せなくして理由を出す |
| S13 | `App.tsx`（`canWork`。管理者でなければ付け替えと元に戻すの画面を開けない。保存していない結果があるときだけ、その結果の画面を開ける） |
| S14 | `App.tsx`（つないだあとは宛先の入力を出さない。宛先はサイトの切り替えでだけ変わり、つないでいる間とログアウトの間は切り替えられない） |
| S15 | `App.tsx` の `ConnectPanel`（パスワード・API キーは送ったらすぐ消す）、`connect.ts`（つないだあとの読み込みに失敗したらログアウト）、`App.tsx`（切り替えとログアウトで前のサイトのセッションを破棄） |
| S16 | `switchModel.ts` の `choosableDbs`（監査用を出さない）・`rowProblems`（旧と新が同じ、多重割り当て） |
| S17 | `switchModel.ts` の `saveBlock`（0 件なら記録の保存も実行もできない） |
| S18 | `switchModel.ts` の `rollbackNotes`（結果のない記録で戻すときに知らせる） |
| S19 | `session.ts` の `reviewConnection`（確かめた版と違えば、つないだ先に注意を出す） |
| F-6 | `switch/parts.tsx` の `SiteConfirm`（書き込みの前に環境区分・サイト名・URL・site-uuid を出し、サイト名を打ってもらう）。送る直前に site-uuid を取り直す（`liveSiteStop`）。DB の対応表は別のサイトのものを読み込まない（`parsePairTable`）。データソースの一括登録（#30）の画面 `register/RegisterView.tsx` でも、同じ `SiteConfirm` と `liveSiteStop` を使い、別のサイトの定義ファイルでは登録しない（`planRegistration`） |

## 環境の移行（新環境への登録）は持ち込まない

`tool/` には移行モードの画面を持ち込みません（R4。F-3・F-7 の部品だけを移し、`app/` は残す）。そのため、移行の画面に固有の安全策は、段階 2 の要件にはしません。`app/` を使う間は、`app/` の中で効いています。

参考に、どれがあったかと、`tool/` での扱いを並べておきます。付け替えと同じ形のもの（閉じる前の確かめ、実行中の移動の禁止、途中で止める）は上の表に含めています。

| 旧画面の安全策 | 旧画面での場所 | `tool/` での扱い |
| --- | --- | --- |
| 旧と新が同じ Metabase なら使わない（`sameUrl`） | `MigrateApp.tsx` | 持ち込まない。`tool/` は 1 つのサイトの中で作業し、F-3・F-7 は同じサイトから読み出して比べるため、そのままでは当てはまらない。判定の関数（`core/migrate/same.ts` の `sameMetabase`・`sameTarget`）は芯に移してあり、S12 と F-6 のサイトの突き合わせに使う |
| 読み出したものを、読み出した元の Metabase へ移そうとしたら止める（`bundleIsNew`） | `MigrateApp.tsx` | 持ち込まない（同上） |
| 移行の記録（ID の対応表）を読み込んで続きから実行し、作ったものをもう一度作らない | `MigrateApp.tsx`、`steps/migrate/PlanStep.tsx` | 持ち込まない。対応表の関数は芯に移してある（`core/migrate`） |
| 別の新環境で取った移行記録は読み込まない | `steps/migrate/PlanStep.tsx`（`recordMismatch`） | 持ち込まない。関数は芯に移してある（`core/migrate/record.ts`） |
| 別の新環境へつなぎ直したら、対応表と状態を消す | `MigrateApp.tsx`（`sameTarget`） | 持ち込まない |
| 読み込んだ記録を使わずにはじめから実行するときは確かめる | `MigrateApp.tsx`（`window.confirm`） | 持ち込まない |
| 移行の内容の確認を見るまで、実行へ進めない | `MigrateApp.tsx`（`planSeen`） | 持ち込まない |
| 実行の前に、書き込むことに同意する印を付ける | `steps/migrate/RunStep.tsx`（`agree`） | 持ち込まない |
| 終わったとき・止めたとき・失敗したときに、記録を保存する | `MigrateApp.tsx` | 持ち込まない |
| 読み出しを途中で止めたら、読み出しかけたものは使わない | `steps/migrate/ExportStep.tsx` | F-3 の構成の出力（#31）で同じようにした（`api/configRead.ts` は止めたら例外にし、`configExport/ExportView.tsx` は何も出さない） |

## 段階 2 で新しく足すもの

旧画面にはなく、企画書と決定で新しく求めているものです。この一覧の外ですが、段階 2 の Issue を立てるときに抜けないよう並べておきます。

| 安全策 | 根拠 | 扱う作業 |
| --- | --- | --- |
| サイト定義にない宛先には中継しない | K-1、K-11 見極め報告 5 章 | plan.md 2-1（中継の作り替え） |
| ログインのあとに site-uuid を取り、前回の記録と突き合わせてサイトの取り違えを止める | F-6 | 判定は芯（#27 の `checkSiteIdentity`）。画面での出し方は 2-2（#28） |
| サイトを切り替えたら前のサイトのセッションを破棄し、未保存の実行記録があれば切り替えを止める | Q4 | 2-2（画面） |
| 環境区分（検証／本番）とサイト名を常に出し、書き込みの前に対象のサイトを確かめる | F-6・F-8 | 2-2（画面） |
| API キーでつないだときは「未検証」と出し、実行者がキーになることを知らせる | R5 | 2-2（画面） |
| 定義ファイルからの登録で、登録済みのものを二重に登録しない | F-2 | 2-3（#30。`core/register.ts` の `planRegistration`。別のサイトの定義ファイル・同じ名前で接続先が違うものは止める。送る直前に読み直す。[registration.md](registration.md)） |
