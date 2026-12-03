// 移行後確認（F-7）の芯（3-3a、#46）：質問の実行結果の形、移行前・移行後のスナップショット、同期の確かめ、比べ方。
// 画面からも API からも切り離した純粋な関数だけを置く。質問を実行するのは api/queryRun.ts。
// 決めごとは docs/tool/post-migration-check.md

import type { SiteInfo } from './backup';
import type { Json, JsonObject, RunResult } from './types';

// v0.48 の /api/card/:id/query は、行を 2000 行までしか返さない（row_count も 2000 になり、data.rows_truncated が付く）
export const ROW_LIMIT = 2000;

export interface ColumnInfo {
  name: string;
  baseType: string; // base_type（type/Integer など）
}

// 質問を 1 回実行した結果。行の中身は持たない
export interface QueryResult {
  status: 'completed' | 'failed' | 'timeout';
  rowCount: number | null; // 実行できなかったときは null
  // 行数が正確か。2000 行で切られたときは、件数を数える問い合わせで数え直す。数え直せなければ false で、rowCount は「少なくともこの行数」
  rowCountExact: boolean;
  columns: ColumnInfo[] | null; // 実行できなかったときは null
  error?: string; // 300 文字まで
  ms: number; // かかった時間
}

const short = (s: string) => s.slice(0, 300);
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// /api/card/:id/query の応答を読む。失敗も HTTP 202 で、status: failed と error で返ってくる
export function readQueryResponse(r: JsonObject, ms: number): QueryResult {
  if (r['status'] !== 'completed') {
    const e = r['error'];
    return { status: 'failed', rowCount: null, rowCountExact: false, columns: null, error: short(typeof e === 'string' ? e : e == null ? `status: ${String(r['status'] ?? 'なし')}` : JSON.stringify(e)), ms };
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
  };
}

// 行が上限で切られたか
export function truncated(r: JsonObject): boolean {
  const data = isObj(r['data']) ? r['data'] : {};
  return data['rows_truncated'] != null || (typeof r['row_count'] === 'number' && r['row_count'] >= ROW_LIMIT);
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
  status: q.status === 'timeout' ? 'error' : q.status,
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
  if (!isObj(site) || typeof site['name'] !== 'string' || typeof site['url'] !== 'string') throw bad('site');
  if (!Array.isArray(j['cards'])) throw bad('cards');
  for (const [i, c] of (j['cards'] as Json[]).entries()) {
    const r = isObj(c) ? c['result'] : null;
    if (!isObj(c) || typeof c['id'] !== 'number' || typeof c['name'] !== 'string' || !isObj(r)) throw bad(`cards[${i}]`);
    if (!['completed', 'failed', 'timeout'].includes(String(r['status']))) throw bad(`cards[${i}].result.status`);
    if (r['status'] === 'completed' && (typeof r['rowCount'] !== 'number' || !Array.isArray(r['columns']))) throw bad(`cards[${i}].result`);
  }
  return j as unknown as QuerySnapshot;
}

// ---- 同期の確かめ ----

// GET /api/database/:id?include=tables の応答から、メタデータの同期が済んでいるかを読む。
// データソースとテーブルの initial_sync_status がすべて complete なら済んでいる。済んでいなければ、確認に入らない
export function syncState(db: JsonObject): { ready: boolean; waiting: string[] } {
  const waiting: string[] = [];
  if (db['initial_sync_status'] !== 'complete') waiting.push(`データソース「${String(db['name'])}」（${String(db['initial_sync_status'] ?? '状態なし')}）`);
  for (const t of Array.isArray(db['tables']) ? (db['tables'] as Json[]).filter(isObj) : [])
    if (t['active'] !== false && t['initial_sync_status'] !== 'complete')
      waiting.push(`テーブル「${t['schema'] ? `${String(t['schema'])}.` : ''}${String(t['name'])}」（${String(t['initial_sync_status'] ?? '状態なし')}）`);
  return { ready: waiting.length === 0, waiting };
}

// ---- 比べる ----

// 区分。1 つの質問に、rows と columns が両方付くことがある
export type CheckKind =
  | 'same' // 違いなし
  | 'rows' // 行数が違う
  | 'columns' // 列の数・名前・型が違う
  | 'broke' // 前は実行できて、後でエラー・時間切れ
  | 'both-failed' // 前も後もエラー・時間切れ（3-4 で「要確認」と分ける）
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
}

export interface CheckReport {
  site: SiteInfo;
  before: { takenAt: string; stopped: boolean };
  after: { takenAt: string; stopped: boolean };
  cards: CardCheck[];
  counts: Record<CheckKind, number>;
}

const ok = (r: QueryResult | null) => r?.status === 'completed';

export function diffColumns(a: ColumnInfo[], b: ColumnInfo[]): ColumnDiff | null {
  const bn = new Map(b.map((c) => [c.name, c.baseType]));
  const an = new Map(a.map((c) => [c.name, c.baseType]));
  const added = b.filter((c) => !an.has(c.name)).map((c) => c.name);
  const removed = a.filter((c) => !bn.has(c.name)).map((c) => c.name);
  const typeChanged = a.filter((c) => bn.has(c.name) && bn.get(c.name) !== c.baseType).map((c) => ({ name: c.name, before: c.baseType, after: bn.get(c.name)! }));
  const reordered = added.length === 0 && removed.length === 0 && a.length === b.length && a.some((c, i) => c.name !== b[i]!.name);
  return added.length || removed.length || typeChanged.length || reordered ? { added, removed, typeChanged, reordered } : null;
}

// 行数を比べる。正確でない行数は「少なくともこの行数」なので、正確な側がそれより少ないときだけ違いにする（両方正確でなければ比べられない）
function diffRows(a: QueryResult, b: QueryResult): CardCheck['rows'] | null {
  const [x, y] = [a.rowCount ?? 0, b.rowCount ?? 0];
  const exact = a.rowCountExact && b.rowCountExact;
  const differs = exact ? x !== y : a.rowCountExact ? x < y : b.rowCountExact ? y < x : false;
  return differs ? { before: x, after: y, diff: y - x, exact } : null;
}

export function sameSnapshotSite(a: SiteInfo, b: SiteInfo) {
  return a.uuid && b.uuid ? a.uuid === b.uuid : a.url.replace(/\/+$/, '') === b.url.replace(/\/+$/, '');
}

// 移行前と移行後のスナップショットを、質問の ID で突き合わせる（付け替えは同じサイトの中で質問を書き換えるので、ID は変わらない）
export function compareSnapshots(before: QuerySnapshot, after: QuerySnapshot): CheckReport {
  if (before.stage !== '移行前' || after.stage !== '移行後') throw new Error('移行前のスナップショットと移行後のスナップショットを渡してください');
  if (!sameSnapshotSite(before.site, after.site))
    throw new Error(`サイトが違います（移行前：${before.site.name}、移行後：${after.site.name}）。同じサイトのスナップショットどうしで比べます`);
  const a = new Map(before.cards.map((c) => [c.id, c]));
  const b = new Map(after.cards.map((c) => [c.id, c]));
  const cards: CardCheck[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y)) {
    const [p, q] = [a.get(id) ?? null, b.get(id) ?? null];
    const check: CardCheck = { id, name: (q ?? p)!.name, kinds: [], before: p?.result ?? null, after: q?.result ?? null };
    if (!p || !q) check.kinds.push('not-run');
    else if (ok(p.result) && ok(q.result)) {
      const rows = diffRows(p.result, q.result);
      const columns = diffColumns(p.result.columns ?? [], q.result.columns ?? []);
      if (rows) check.rows = rows;
      if (columns) check.columns = columns;
      check.kinds.push(...(rows ? (['rows'] as const) : []), ...(columns ? (['columns'] as const) : []));
      if (check.kinds.length === 0) check.kinds.push('same');
    } else if (ok(p.result)) check.kinds.push('broke');
    else if (ok(q.result)) check.kinds.push('fixed');
    else check.kinds.push('both-failed');
    cards.push(check);
  }
  const counts = { same: 0, rows: 0, columns: 0, broke: 0, 'both-failed': 0, fixed: 0, 'not-run': 0 } as Record<CheckKind, number>;
  for (const c of cards) for (const k of c.kinds) counts[k]++;
  return { site: after.site, before: { takenAt: before.takenAt, stopped: before.stopped }, after: { takenAt: after.takenAt, stopped: after.stopped }, cards, counts };
}
