// 移行後の確認の画面（F-7、3-3b、#47）の決まり。画面から切り離して単体テストで固定する。
// 芯（比べ方・スナップショットの形）は core/queryCheck.ts、質問の実行は api/queryRun.ts

import type { SiteInfo } from '../core/backup';
import { sameSite } from '../core/guards';
import type { CardToRun } from '../api/queryRun';
import type { DeliveryCheck, UserCheck } from '../core/accessCheck';
import { cardRefs, paramText, refText, type CardRef } from '../core/queryParams';
import { ROW_LIMIT, type CardCheck, type CheckKind, type CheckReport, type QueryResult, type QuerySnapshot } from '../core/queryCheck';
import type { JsonObject } from '../core/types';

// 区分の名前と、結果の一覧に並べる順（差があるものを上に）
export const KIND_ORDER: CheckKind[] = ['broke', 'columns', 'rows', 'not-run', 'needs-review', 'fixed', 'both-failed', 'same'];
export const KIND_LABEL: Record<CheckKind, string> = {
  broke: '移行後にエラー',
  columns: '列が違う',
  rows: '行数が違う',
  'not-run': '片方だけ',
  'needs-review': '要確認',
  fixed: '移行後に通った',
  'both-failed': '前も後もエラー',
  same: '違いなし',
};
export const KIND_TONE: Record<CheckKind, 'bad' | 'warn' | 'info' | 'ok'> = {
  broke: 'bad',
  columns: 'bad',
  rows: 'bad',
  'not-run': 'warn',
  'needs-review': 'warn',
  fixed: 'info',
  'both-failed': 'warn',
  same: 'ok',
};

// 差があるものを上に。同じ区分の中は質問の ID の順
export function sortChecks(cards: CardCheck[]): CardCheck[] {
  const rank = (c: CardCheck) => Math.min(...c.kinds.map((k) => KIND_ORDER.indexOf(k)));
  return [...cards].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

// 確かめて違いがあった（直す・見る必要がある）質問の数。前も後もエラーと要確認（変数の値が決まらない）は、移行による違いではないので数えない
export const problemCount = (r: CheckReport) => r.cards.filter((c) => c.kinds.some((k) => k === 'broke' || k === 'columns' || k === 'rows')).length;

// 読み込んだスナップショットで確認してよいか。止める理由を返す（なければ null）。
// 別のサイトのもの（F-6）、移行後のもの、途中で止めたもの（止めた場合は、実行できた質問だけで確かめることを知らせる）
export function snapshotProblem(s: QuerySnapshot, site: SiteInfo): string | null {
  if (s.stage !== '移行前') return 'これは移行後のスナップショットです。付け替えの前に取ったスナップショットを読み込んでください';
  if (!sameSite(s.site, site))
    return `このスナップショットはサイト「${s.site.name}」（${s.site.url}）のものです。いまつないでいるサイト「${site.name}」とは別の Metabase なので、確認しません（F-6）`;
  return null;
}

// 移行後に実行する質問：移行前のスナップショットの質問を、いまのデータソース（付け替えたあとは新）にしたもの。
// cards は GET /api/card の応答。実行に失敗した質問は応答にデータソースが入らないことがあるので、記録するデータソースもここで決める。
// 変数には移行前と同じ値を入れ、移行前に要確認だった質問は実行しない（前後を同じ条件で比べる）。
// SQL が参照する質問は、いまの参照先とそのデータソースにする（3-4）
export function cardsNow(s: QuerySnapshot, cards: JsonObject[], dbName: (id: number) => string | undefined = () => undefined): CardToRun[] {
  const now = new Map(cards.filter((c) => typeof c['database_id'] === 'number').map((c) => [c['id'] as number, c['database_id'] as number]));
  const card = new Map(cards.map((c) => [c['id'] as number, c]));
  return s.cards.map((c) => {
    const cur = card.get(c.id);
    const refs: CardRef[] = cur ? cardRefs(cur, cards, dbName) : (c.refs ?? []);
    return {
      id: c.id,
      name: c.name,
      databaseId: now.get(c.id) ?? c.databaseId,
      ...(c.params ? { params: c.params } : {}),
      ...(c.result.status === 'needs-review' ? { needsReview: c.result.error ?? '変数の値が決まらない' } : {}),
      ...(refs.length ? { refs } : {}),
    };
  });
}

// 同期を確かめるデータソース：スナップショットにある質問が、いま使っているデータソース
export const databasesNow = (s: QuerySnapshot, cards: JsonObject[]): number[] =>
  [...new Set(cardsNow(s, cards).flatMap((c) => (c.databaseId === null ? [] : [c.databaseId])))].sort((a, b) => a - b);

// 行数の出し方。正確でない（2000 行で切られて数え直せなかった）ときは「2000 行以上」
export const rowsText = (r: QueryResult | null) =>
  !r ? '—' : r.status === 'needs-review' ? '要確認' : r.status !== 'completed' ? (r.status === 'timeout' ? '時間切れ' : 'エラー') : r.rowCountExact ? `${r.rowCount}` : `${ROW_LIMIT} 以上`;

// 質問ごとの違いの説明（1 行）
export function detailText(c: CardCheck): string {
  const parts: string[] = [];
  if (c.rows) parts.push(`行数 ${c.rows.before} → ${c.rows.after}（${c.rows.diff > 0 ? '+' : ''}${c.rows.diff}${c.rows.exact ? '' : '。2000 行以上の側は数え直せなかった'}）`);
  if (c.columns) {
    const x = c.columns;
    if (x.added.length) parts.push(`増えた列：${x.added.join('、')}`);
    if (x.removed.length) parts.push(`減った列：${x.removed.join('、')}`);
    for (const t of x.typeChanged) parts.push(`型：${t.name} ${t.before} → ${t.after}`);
    if (x.reordered) parts.push('列の並びが違う');
  }
  if (c.kinds.includes('needs-review')) parts.push(c.before?.error ?? c.after?.error ?? '');
  if (c.cause === 'ref-not-switched') parts.push('参照先の質問が、付け替えの対象外のデータソースを向いています');
  if (c.cause === 'ref-other-db') parts.push('別のデータソースの質問を参照しているので、移行前から通りません（v0.48 の制約、#40）');
  if (c.kinds.includes('broke')) parts.push(`移行後：${c.after?.error ?? ''}`);
  if (c.kinds.includes('both-failed')) parts.push(`移行前：${c.before?.error ?? ''}／移行後：${c.after?.error ?? ''}`);
  // エラーになった質問は、SQL の参照先（{{#}}）をあわせて出す
  if (c.refs?.length && c.kinds.some((k) => k === 'broke' || k === 'both-failed')) parts.push(`参照先：${c.refs.map(refText).join('、')}`);
  if (c.kinds.includes('fixed')) parts.push(`移行前：${c.before?.error ?? ''}`);
  if (c.kinds.includes('not-run')) parts.push(c.before ? '移行後に実行していない（途中で止めた）' : '移行前のスナップショットにない');
  if (c.kinds.includes('same') && (!c.before?.rowCountExact || !c.after?.rowCountExact)) parts.push('2000 行以上（行数は未確定）');
  if (c.params) parts.push(paramText(c.params));
  return parts.join('／');
}

// 結果のファイル。比べた結果と、移行後のスナップショットを入れる（移行前のスナップショットは別に保存してある）。
// 一般ユーザーでの確認（確かめたときだけ。パスワードは入れない）と、定期送信・警告の確かめも入れる（3-5a）
export interface CheckFile {
  kind: 'metabase-post-migration-check';
  version: 1;
  checkedAt: string;
  report: CheckReport;
  after: QuerySnapshot;
  user?: UserCheck;
  deliveries?: DeliveryCheck;
}

export const checkFile = (report: CheckReport, after: QuerySnapshot, now: Date, extra: { user?: UserCheck | null; deliveries?: DeliveryCheck | null } = {}): CheckFile => ({
  kind: 'metabase-post-migration-check',
  version: 1,
  checkedAt: now.toISOString(),
  report: { ...report, cards: sortChecks(report.cards) },
  after,
  ...(extra.user ? { user: extra.user } : {}),
  ...(extra.deliveries ? { deliveries: extra.deliveries } : {}),
});

export const checkFileName = (site: string, at: string) => `check-${site}-${at}.json`;

/** 結果のいちばん上に出す知らせ。片方だけの質問や、途中で止めたスナップショットがあれば、「違いなし」とは言い切らない（#56 のレビュー） */
export function resultSummary(report: CheckReport, before: QuerySnapshot, after: QuerySnapshot): { tone: 'bad' | 'warn' | 'ok'; text: string } {
  const n = problemCount(report);
  if (n > 0) return { tone: 'bad', text: `${n} 件の質問で、移行前と違いがあります。上から順に確かめてください。` };
  const notRun = report.counts['not-run'];
  if (notRun > 0) return { tone: 'warn', text: `実行できた質問には、移行前との違いはありませんでした。ただし、片方でしか実行していない質問が ${notRun} 件あります（全件は確かめていません）。` };
  const review = report.counts['needs-review'];
  if (review > 0) return { tone: 'warn', text: `実行できた質問には、移行前との違いはありませんでした。ただし、変数の値が決まらず実行していない質問（要確認）が ${review} 件あります。手で確かめてください。` };
  if (before.stopped || after.stopped)
    return { tone: 'warn', text: '実行できた質問には、移行前との違いはありませんでした。ただし、途中で止めたスナップショットなので、全件は確かめていません。' };
  return { tone: 'ok', text: '行数・列・エラーに、移行前との違いはありませんでした。' };
}

/** 一般ユーザーのメールアドレスとパスワード。両方なければ一般ユーザーの確かめはしない（null）。片方だけなら、黙って飛ばさずに止める（#58 のレビュー） */
export function userCredentials(email: string, password: string): { email: string; password: string } | null {
  if (!email && !password) return null;
  if (!email) throw new Error('一般ユーザーのメールアドレスを入れてください（一般ユーザーで確かめないときは、パスワードも空にしてください）');
  if (!password) throw new Error('一般ユーザーのパスワードを入れてください。パスワードは確認を始めるたびに入力欄から消すので、もう一度確認するときも入れ直してください');
  return { email, password };
}

/** 1 件ごとの待ち時間の入力（秒）。入力中は丸めず、実行するときに 10〜600 秒に収める。数でなければ既定（120 秒） */
export function timeoutSeconds(text: string): number {
  const v = Math.round(Number(text));
  if (text.trim() === '' || !Number.isFinite(v)) return 120;
  return Math.min(600, Math.max(10, v));
}
