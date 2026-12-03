// 移行後確認（F-7）の芯（3-3a、#46）：質問の実行結果の形、移行前・移行後のスナップショット、同期の確かめ、比べ方。
// 画面からも API からも切り離した純粋な関数だけを置く。質問を実行するのは api/queryRun.ts。
// 決めごとは docs/tool/post-migration-check.md

import type { SiteInfo } from './backup';
import { sameSite } from './guards';
import { otherDbRefs, type CardRef, type ParamUse } from './queryParams';
import type { Json, JsonObject, RunResult } from './types';

// v0.48 の /api/card/:id/query は、行を 2000 行までしか返さない（row_count も 2000 になり、data.rows_truncated が付く）
export const ROW_LIMIT = 2000;

export interface ColumnInfo {
  name: string;
  baseType: string; // base_type（type/Integer など）
}

// 質問を 1 回実行した結果。行の中身は持たない。
// needs-review：変数の値が決まらないので実行していない（要確認。理由は error。3-4、#48）
export interface QueryResult {
  status: 'completed' | 'failed' | 'timeout' | 'needs-review';
  rowCount: number | null; // 実行できなかったときは null
  // 行数が正確か。2000 行で切られたときは、件数を数える問い合わせで数え直す。数え直せなければ false で、rowCount は「少なくともこの行数」
  rowCountExact: boolean;
  columns: ColumnInfo[] | null; // 実行できなかったときは null
  error?: string; // 300 文字まで
  ms: number; // かかった時間
  databaseId?: number; // 実行したデータソース（応答の database_id。移行後は新を指している）
}

const short = (s: string) => s.slice(0, 300);
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// /api/card/:id/query の応答を読む。失敗も HTTP 202 で、status: failed と error で返ってくる
export function readQueryResponse(r: JsonObject, ms: number): QueryResult {
  if (r['status'] !== 'completed') {
    const e = r['error'];
    return {
      status: 'failed',
      rowCount: null,
      rowCountExact: false,
      columns: null,
      error: short(typeof e === 'string' ? e : e == null ? `status: ${String(r['status'] ?? 'なし')}` : JSON.stringify(e)),
      ms,
      ...(typeof r['database_id'] === 'number' ? { databaseId: r['database_id'] } : {}),
    };
  }
  const data = isObj(r['data']) ? r['data'] : {};
  const cols = Array.isArray(data['cols']) ? (data['cols'] as Json[]).filter(isObj) : [];
  const rows = typeof r['row_count'] === 'number' ? r['row_count'] : Array.isArray(data['rows']) ? data['rows'].length : 0;
  return {
    status: 'completed',
    rowCount: rows,
    rowCountExact: !truncated(r),
    columns: cols.map((c) => ({ name: String(c['name'] ?? ''), baseType: String(c['base_type'] ?? '') })),
    ms,
    ...(typeof r['database_id'] === 'number' ? { databaseId: r['database_id'] } : {}),
  };
}

// 行が上限で切られたか
export function truncated(r: JsonObject): boolean {
  const data = isObj(r['data']) ? r['data'] : {};
  const t = data['rows_truncated'];
  return (typeof t === 'number' ? t > 0 : t === true) || (typeof r['row_count'] === 'number' && r['row_count'] >= ROW_LIMIT);
}

// 件数を数える問い合わせ（{source-table: card__N, aggregation: count}）の応答から、行数を読む。読めなければ null
export function readCount(r: JsonObject): number | null {
  if (r['status'] !== 'completed' || !isObj(r['data'])) return null;
  const rows = r['data']['rows'];
  const v = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : null;
  return typeof v === 'number' ? v : null;
}

// 付け替えの前後の比べ方（backup.ts の compareRuns）が使う形にする
export const toRunResult = (q: QueryResult): RunResult => ({
  status: q.status === 'completed' || q.status === 'failed' ? q.status : 'error',
  rowCount: q.rowCount ?? 0,
  ...(q.error ? { error: q.error } : {}),
});

// ---- スナップショット ----

export type Stage = '移行前' | '移行後';

export interface SnapshotCard {
  id: number;
  name: string;
  databaseId: number | null; // 実行したときの質問のデータソース（移行後は新を指している）
  result: QueryResult;
  params?: ParamUse; // 変数に入れた値と、どこから取ったか（3-4）。移行後も同じ値で実行する
  refs?: CardRef[]; // SQL が参照する質問（{{#12}}）と、実行したときのそのデータソース（3-4）
}

export interface QuerySnapshot {
  kind: 'metabase-query-snapshot';
  version: 1;
  stage: Stage;
  site: SiteInfo;
  metabaseVersion: string;
  takenAt: string; // 取り終えた日時
  options: { concurrency: number; timeoutMs: number };
  stopped: boolean; // 途中で止めたか（止めたときは、実行できたものだけが cards に入る）
  cards: SnapshotCard[];
}

export function makeSnapshot(
  stage: Stage,
  site: SiteInfo,
  metabaseVersion: string,
  cards: SnapshotCard[],
  options: QuerySnapshot['options'],
  stopped: boolean,
  now: Date,
): QuerySnapshot {
  return { kind: 'metabase-query-snapshot', version: 1, stage, site, metabaseVersion, takenAt: now.toISOString(), options, stopped, cards: [...cards].sort((a, b) => a.id - b.id) };
}

export const snapshotFileName = (s: QuerySnapshot) => `snapshot-${s.stage === '移行前' ? 'before' : 'after'}-${s.site.name}-${s.takenAt.replace(/[:.]/g, '-')}.json`;

// 保存したスナップショットを読み戻す。形が違えば、どこが違うかを添えて止める
export function parseSnapshot(text: string): QuerySnapshot {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('スナップショットのファイルが JSON として読めません');
  }
  const bad = (what: string) => new Error(`スナップショットの形が違います（${what}）`);
  if (!isObj(j) || j['kind'] !== 'metabase-query-snapshot') throw bad('kind が metabase-query-snapshot ではない');
  if (j['version'] !== 1) throw bad(`version ${String(j['version'])} は読めない`);
  if (j['stage'] !== '移行前' && j['stage'] !== '移行後') throw bad('stage');
  const site = j['site'];
  if (!isObj(site) || typeof site['name'] !== 'string' || typeof site['url'] !== 'string' || !(site['uuid'] === null || typeof site['uuid'] === 'string')) throw bad('site');
  if (typeof j['takenAt'] !== 'string' || Number.isNaN(Date.parse(j['takenAt']))) throw bad('takenAt');
  if (typeof j['stopped'] !== 'boolean') throw bad('stopped');
  if (!Array.isArray(j['cards'])) throw bad('cards');
  for (const [i, c] of (j['cards'] as Json[]).entries()) {
    const at = `cards[${i}]`;
    const r = isObj(c) ? c['result'] : null;
    if (!isObj(c) || typeof c['id'] !== 'number' || typeof c['name'] !== 'string' || !isObj(r)) throw bad(at);
    if (!['completed', 'failed', 'timeout', 'needs-review'].includes(String(r['status']))) throw bad(`${at}.result.status`);
    if (typeof r['rowCountExact'] !== 'boolean') throw bad(`${at}.result.rowCountExact`);
    if (r['status'] === 'completed') {
      if (typeof r['rowCount'] !== 'number') throw bad(`${at}.result.rowCount`);
      if (!Array.isArray(r['columns'])) throw bad(`${at}.result.columns`);
      for (const [k, col] of r['columns'].entries())
        if (!isObj(col) || typeof col['name'] !== 'string' || typeof col['baseType'] !== 'string') throw bad(`${at}.result.columns[${k}]`);
    }
  }
  return j as unknown as QuerySnapshot;
}

// ---- 同期の確かめ ----

// GET /api/database/:id?include=tables の応答から、メタデータの同期が済んでいるかを読む。
// データソースとテーブルの initial_sync_status がすべて complete なら済んでいる。済んでいなければ、確認に入らない
export function syncState(db: JsonObject): { ready: boolean; waiting: string[] } {
  const waiting: string[] = [];
  if (db['initial_sync_status'] !== 'complete') waiting.push(`データソース「${String(db['name'])}」（${String(db['initial_sync_status'] ?? '状態なし')}）`);
  // テーブルの一覧がなければ（?include=tables を付けていない応答など）、確かめられないので済んでいないとする
  if (!Array.isArray(db['tables'])) waiting.push(`データソース「${String(db['name'])}」のテーブルの一覧（応答にない）`);
  for (const t of Array.isArray(db['tables']) ? (db['tables'] as Json[]).filter(isObj) : [])
    if (t['active'] !== false && t['initial_sync_status'] !== 'complete')
      waiting.push(`テーブル「${String(db['name'])}/${t['schema'] ? `${String(t['schema'])}.` : ''}${String(t['name'])}」（${String(t['initial_sync_status'] ?? '状態なし')}）`);
  return { ready: waiting.length === 0, waiting };
}

// ---- 比べる ----

// 区分。1 つの質問に、rows と columns が両方付くことがある
export type CheckKind =
  | 'same' // 違いなし
  | 'rows' // 行数が違う
  | 'columns' // 列の数・名前・型が違う
  | 'broke' // 前は実行できて、後でエラー・時間切れ
  | 'both-failed' // 前も後もエラー・時間切れ
  | 'needs-review' // 変数の値が決まらないので実行していない（3-4）
  | 'fixed' // 前はエラーで、後は実行できた
  | 'not-run'; // 片方で実行していない（途中で止めた、移行の前後で質問が増えた・消えた）

export interface ColumnDiff {
  added: string[]; // 後にだけある列
  removed: string[]; // 前にだけある列
  typeChanged: { name: string; before: string; after: string }[];
  reordered: boolean; // 同じ列で並びだけが違う
}

export interface CardCheck {
  id: number;
  name: string;
  kinds: CheckKind[];
  before: QueryResult | null;
  after: QueryResult | null;
  rows?: { before: number; after: number; diff: number; exact: boolean }; // exact：両方とも正確な行数
  columns?: ColumnDiff;
  params?: ParamUse; // 変数に入れた値（移行前と移行後で同じ）
  refs?: CardRef[]; // SQL が参照する質問（移行後。なければ移行前）
  // エラーの原因が参照先にありそうなもの（3-4）。
  // ref-other-db：移行前から別のデータソースの質問を参照していて、v0.48 ではもともと通らない（#40）
  // ref-not-switched：移行後に、参照先の質問が付け替えの対象外のデータソースを向いている
  cause?: 'ref-other-db' | 'ref-not-switched';
}

export interface CheckReport {
  site: SiteInfo;
  before: { takenAt: string; stopped: boolean };
  after: { takenAt: string; stopped: boolean };
  cards: CardCheck[];
  counts: Record<CheckKind, number>;
}

const ok = (r: QueryResult | null) => r?.status === 'completed';

// 同じ名前の列が複数ある質問（JOIN した SQL など）があるので、列は「名前と、その名前の何番目か」で突き合わせる。
// 2 つ目からは「id (2)」のように番号を添えて挙げる
const keyed = (cs: ColumnInfo[]) => {
  const seen = new Map<string, number>();
  return cs.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1;
    seen.set(c.name, n);
    return { key: n === 1 ? c.name : `${c.name} (${n})`, baseType: c.baseType };
  });
};

export function diffColumns(a: ColumnInfo[], b: ColumnInfo[]): ColumnDiff | null {
  const [ka, kb] = [keyed(a), keyed(b)];
  const [an, bn] = [new Map(ka.map((c) => [c.key, c.baseType])), new Map(kb.map((c) => [c.key, c.baseType]))];
  const added = kb.filter((c) => !an.has(c.key)).map((c) => c.key);
  const removed = ka.filter((c) => !bn.has(c.key)).map((c) => c.key);
  const typeChanged = ka.filter((c) => bn.has(c.key) && bn.get(c.key) !== c.baseType).map((c) => ({ name: c.key, before: c.baseType, after: bn.get(c.key)! }));
  const reordered = added.length === 0 && removed.length === 0 && ka.some((c, i) => c.key !== kb[i]!.key);
  return added.length || removed.length || typeChanged.length || reordered ? { added, removed, typeChanged, reordered } : null;
}

// 行数を比べる。正確でない行数は「少なくともこの行数」なので、正確な側がそれより少ないときだけ違いにする（両方正確でなければ比べられない）
function diffRows(a: QueryResult, b: QueryResult): CardCheck['rows'] | null {
  const [x, y] = [a.rowCount ?? 0, b.rowCount ?? 0];
  const exact = a.rowCountExact && b.rowCountExact;
  const differs = exact ? x !== y : a.rowCountExact ? x < y : b.rowCountExact ? y < x : false;
  return differs ? { before: x, after: y, diff: y - x, exact } : null;
}

// 移行前と移行後のスナップショットを、質問の ID で突き合わせる（付け替えは同じサイトの中で質問を書き換えるので、ID は変わらない）
export function compareSnapshots(before: QuerySnapshot, after: QuerySnapshot): CheckReport {
  if (before.stage !== '移行前' || after.stage !== '移行後') throw new Error('移行前のスナップショットと移行後のスナップショットを渡してください');
  if (!sameSite(before.site, after.site))
    throw new Error(`サイトが違います（移行前：${before.site.name}、移行後：${after.site.name}）。同じサイトのスナップショットどうしで比べます`);
  const a = new Map(before.cards.map((c) => [c.id, c]));
  const b = new Map(after.cards.map((c) => [c.id, c]));
  const cards: CardCheck[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y)) {
    const [p, q] = [a.get(id) ?? null, b.get(id) ?? null];
    const check: CardCheck = { id, name: (q ?? p)!.name, kinds: [], before: p?.result ?? null, after: q?.result ?? null };
    const params = p?.params ?? q?.params;
    const refs = q?.refs ?? p?.refs;
    if (params) check.params = params;
    if (refs?.length) check.refs = refs;
    if (p?.result.status === 'needs-review' || q?.result.status === 'needs-review') check.kinds.push('needs-review');
    else if (!p || !q) check.kinds.push('not-run');
    else if (ok(p.result) && ok(q.result)) {
      const rows = diffRows(p.result, q.result);
      const columns = diffColumns(p.result.columns ?? [], q.result.columns ?? []);
      if (rows) check.rows = rows;
      if (columns) check.columns = columns;
      check.kinds.push(...(rows ? (['rows'] as const) : []), ...(columns ? (['columns'] as const) : []));
      if (check.kinds.length === 0) check.kinds.push('same');
    } else if (ok(p.result)) {
      check.kinds.push('broke');
      if (otherDbRefs(q.databaseId, q.refs).length > 0 && otherDbRefs(p.databaseId, p.refs).length === 0) check.cause = 'ref-not-switched';
    } else if (ok(q.result)) check.kinds.push('fixed');
    else {
      check.kinds.push('both-failed');
      if (otherDbRefs(p.databaseId, p.refs).length > 0) check.cause = 'ref-other-db';
    }
    cards.push(check);
  }
  const counts = { same: 0, rows: 0, columns: 0, broke: 0, 'both-failed': 0, 'needs-review': 0, fixed: 0, 'not-run': 0 } as Record<CheckKind, number>;
  for (const c of cards) for (const k of c.kinds) counts[k]++;
  return { site: after.site, before: { takenAt: before.takenAt, stopped: before.stopped }, after: { takenAt: after.takenAt, stopped: after.stopped }, cards, counts };
}
