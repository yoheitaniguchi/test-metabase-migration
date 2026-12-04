// 画面の状態の決まり（#28）。画面から切り離した純粋関数にして、単体テストで確かめる。
// - サイトの切り替えとログアウトは、実行中・未保存の実行記録があるときは止める（Q4、safety-measures.md S6）
// - 実行中・元に戻している最中・読み込み中は、ほかの画面へ移れない（S4）
// - 実行中や未保存の実行記録があるときは、ページを閉じる前に確かめる（S5）
// - つないだ先の確かめ：管理者でなければ先へ進めない（S13）、確かめた版と違えば注意（S19）、API キーは未検証（R5）、サイトの取り違え（F-6）

import type { SiteCheck } from '../core/guards';
import type { Site } from '../relay/sites';

// 確かめた版（対象は v0.48.5 だけ）
export const TESTED_VERSIONS = ['v0.48.5'];

// 書き込みの作業の状態。付け替えの画面（#29）などが知らせる
export interface Work {
  running: '' | '実行' | '元に戻す' | '登録' | '変更'; // 実行中・元に戻している最中
  busy: string; // 読み込み中など（画面に出す名前）
  unsaved: boolean; // 実行記録をまだ保存していない
}

export const idleWork: Work = { running: '', busy: '', unsaved: false };

// ほかの画面へ移れない（S4）
export const navLocked = (w: Work) => w.running !== '' || w.busy !== '';

// ページを閉じる前に確かめる（S5）
export const guardUnload = (w: Work) => w.running !== '' || w.unsaved;

// サイトの切り替え・ログアウトを止める理由（Q4・S6）
export function leaveBlock(w: Work): string | null {
  if (w.running) return `${w.running}の最中です。終わるか止めてから、サイトの切り替えやログアウトをしてください`;
  if (w.busy) return `${w.busy}の最中です。終わってから、サイトの切り替えやログアウトをしてください`;
  if (w.unsaved) return '実行記録をまだ保存していません。保存してから、サイトの切り替えやログアウトをしてください（切り替えると消えます）';
  return null;
}

export interface ConnectedUser {
  email: string;
  common_name?: string;
  is_superuser: boolean;
}

export interface Connection {
  site: Site;
  via: 'session' | 'api-key';
  user: ConnectedUser;
  version: string;
  siteUuid: string; // 取れなければ空
  check: SiteCheck; // 前の記録との突き合わせ（F-6）
}

export interface ConnectionReview {
  stops: string[]; // 書き込みの作業へ進めない理由
  warnings: string[]; // 進めるが、画面に出す注意
}

// つないだ先を確かめる。stops が 1 つでもあれば、付け替えなどの作業へ進めない
export function reviewConnection(c: Connection): ConnectionReview {
  const stops = [...c.check.stops];
  const warnings = [...c.check.notes];
  if (!c.user.is_superuser) stops.unshift('管理者ではありません。管理者グループのアカウントでつないでください');
  if (!TESTED_VERSIONS.some((v) => c.version.startsWith(v)))
    warnings.push(
      `このツールは ${TESTED_VERSIONS.join('・')} で確かめています。${c.version ? `この Metabase の版は ${c.version} です。` : 'この Metabase の版が分かりません。'}計画の中身をよく確かめてから実行してください`,
    );
  if (c.via === 'api-key')
    warnings.push(
      'API キーでのつなぎ方は、まだ確かめていません（未検証。v0.49 以降の機能）。API キーでつなぐと、実行記録に残る実行者はキーになり、だれが実行したかは残りません（R5）',
    );
  return { stops, warnings };
}

// 作業へ進めるか（つないでいて、止める理由がない）
export const canWork = (c: Connection | null) => !!c && reviewConnection(c).stops.length === 0;
