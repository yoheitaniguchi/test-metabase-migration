// 質問の実行（3-3a、#46）。付け替えの前後の実行（Metabase.runCard）と、移行後確認（F-7）の全質問の実行は、ここの runCardQuery を通す。
// 新 DB を圧迫しないように、1 件ごとに時間を区切り、同時に流すのは 1〜2 件にする。途中で止められる。
// 決めごとは docs/tool/post-migration-check.md

import { makeSnapshot, readCount, readQueryResponse, syncState, truncated, type QueryResult, type QuerySnapshot, type SnapshotCard, type Stage } from '../core/queryCheck';
import type { SiteInfo } from '../core/backup';
import type { JsonObject } from '../core/types';

// 質問の実行に使う呼び出し口（Metabase の一部。テストでは偽物を渡す）
export interface QueryApi {
  withTimeout(timeoutMs: number): { post<T>(path: string, body: object): Promise<T> };
}

export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
export const MAX_CONCURRENCY = 2;

// 質問ごとの失敗にせず、全体を止めるエラー：止めた、つながらない、ログインが切れた・権限がない。
// 質問ごとの失敗として続けると、残りの全部の質問で同じ失敗を待つことになるため（旧画面の verifyNew と同じ基準）
function fatal(e: unknown): boolean {
  const x = e as { status?: unknown; timedOut?: unknown };
  return !(x?.timedOut === true) && (x?.status === 0 || x?.status === 401 || x?.status === 403);
}
const timedOut = (e: unknown) => (e as { timedOut?: unknown })?.timedOut === true;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

// databaseId は、応答に database_id がないときだけ数え直しに使う。
// 質問を 1 件実行する。行が上限（2000 行）で切られたら、件数を数える問い合わせで数え直す（数え直しも同じ時間で区切る）。
// 時間切れは、その質問の結果（timeout）にする。全体を止めるエラーは投げる
export async function runCardQuery(api: QueryApi, id: number, timeoutMs: number, databaseId: number | null = null): Promise<QueryResult> {
  const mb = api.withTimeout(timeoutMs);
  const t0 = Date.now();
  let r: JsonObject;
  try {
    r = await mb.post<JsonObject>(`/api/card/${id}/query`, {});
  } catch (e) {
    if (fatal(e)) throw e;
    const ms = Date.now() - t0;
    if (timedOut(e)) return { status: 'timeout', rowCount: null, rowCountExact: false, columns: null, error: `${Math.round(timeoutMs / 1000)} 秒で打ち切りました`, ms };
    return { status: 'failed', rowCount: null, rowCountExact: false, columns: null, error: message(e), ms };
  }
  const q = readQueryResponse(r, Date.now() - t0);
  if (q.status !== 'completed' || !truncated(r)) return q;
  // 数え直す先は、実行した応答の database_id を先に使う。移行後に移行前のスナップショットの質問を渡すと、引数の databaseId は旧のままのため
  const db = q.databaseId ?? databaseId;
  if (db === null) return q;
  try {
    const n = readCount(await mb.post<JsonObject>('/api/dataset', { database: db, type: 'query', query: { 'source-table': `card__${id}`, aggregation: [['count']] } }));
    return n === null ? { ...q, ms: Date.now() - t0 } : { ...q, rowCount: n, rowCountExact: true, ms: Date.now() - t0 };
  } catch (e) {
    if (fatal(e)) throw e;
    return { ...q, ms: Date.now() - t0 }; // 数え直せなければ「少なくとも 2000 行」のまま
  }
}

export interface RunQueriesOptions {
  concurrency?: number; // 同時に流す数。1〜2 に収める（既定 1）
  timeoutMs?: number; // 1 件ごとの待ち時間（既定 2 分）
  shouldStop: () => boolean; // 次の質問を始める前に見る
  onProgress: (done: number, total: number) => void;
}

// 質問を順に実行する。止めたときは、始めた質問の終わりを待ってから返す（stopped: true、実行できたものだけ）
export async function runQueries(
  api: QueryApi,
  cards: { id: number; databaseId: number | null }[],
  o: RunQueriesOptions,
): Promise<{ results: Map<number, QueryResult>; stopped: boolean }> {
  const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(o.concurrency ?? 1)));
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const results = new Map<number, QueryResult>();
  let next = 0;
  let stopped = false;
  let failure: unknown = null;
  o.onProgress(0, cards.length);
  const worker = async () => {
    while (next < cards.length && failure === null) {
      if (o.shouldStop()) {
        stopped = true;
        return;
      }
      const c = cards[next++]!;
      try {
        results.set(c.id, await runCardQuery(api, c.id, timeoutMs, c.databaseId));
      } catch (e) {
        failure ??= e;
        return;
      }
      o.onProgress(results.size, cards.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cards.length) }, worker));
  if (failure !== null) throw failure;
  return { results, stopped };
}

// スナップショットを取る。cards は実行する質問（移行前は旧を使う質問、移行後は移行前のスナップショットにある質問）
export async function takeSnapshot(
  api: QueryApi,
  stage: Stage,
  site: SiteInfo,
  metabaseVersion: string,
  cards: { id: number; name: string; databaseId: number | null }[],
  o: RunQueriesOptions,
  now: () => Date = () => new Date(),
): Promise<QuerySnapshot> {
  const { results, stopped } = await runQueries(api, cards, o);
  // 記録するデータソースは、実行したときのもの（応答の database_id）。移行後は新を指す
  const done: SnapshotCard[] = cards
    .filter((c) => results.has(c.id))
    .map((c) => {
      const result = results.get(c.id)!;
      return { ...c, databaseId: result.databaseId ?? c.databaseId, result };
    });
  return makeSnapshot(stage, site, metabaseVersion, done, { concurrency: Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(o.concurrency ?? 1))), timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS }, stopped, now());
}

// 新データソースのメタデータの同期が済んでいるか。済んでいないものがあれば、確認に入らない（同期の途中の結果で比べないため）
export async function checkSync(mb: { get<T>(path: string): Promise<T> }, databaseIds: number[]) {
  const waiting: string[] = [];
  for (const id of databaseIds) waiting.push(...syncState(await mb.get<JsonObject>(`/api/database/${id}?include=tables`)).waiting);
  return { ready: waiting.length === 0, waiting };
}

// 確かめる質問：databaseIds のデータソースを使う、アーカイブしていない質問（モデルを含む）
export async function cardsUsing(mb: { get<T>(path: string): Promise<T> }, databaseIds: number[]) {
  const ids = new Set(databaseIds);
  return (await mb.get<JsonObject[]>('/api/card'))
    .filter((c) => !c['archived'] && typeof c['database_id'] === 'number' && ids.has(c['database_id']))
    .map((c) => ({ id: c['id'] as number, name: String(c['name']), databaseId: c['database_id'] as number }))
    .sort((a, b) => a.id - b.id);
}
