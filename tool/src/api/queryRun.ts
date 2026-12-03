// 質問の実行（3-3a、#46）。付け替えの前後の実行（Metabase.runCard）と、移行後確認（F-7）の全質問の実行は、ここの runCardQuery を通す。
// 新 DB を圧迫しないように、1 件ごとに時間を区切り、同時に流すのは 1〜2 件にする。途中で止められる。
// 決めごとは docs/tool/post-migration-check.md

import { makeSnapshot, readCount, readQueryResponse, syncState, truncated, type QueryResult, type QuerySnapshot, type SnapshotCard, type Stage } from '../core/queryCheck';
import type { SiteInfo } from '../core/backup';
import { cardRefs, empty, planParams, valueTags, type CardRef, type ParamUse } from '../core/queryParams';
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

// databaseId は、応答に database_id がないときだけ数え直しに使う。parameters は変数に入れる値（3-4。なければ渡さない）。
// 質問を 1 件実行する。行が上限（2000 行）で切られたら、件数を数える問い合わせで数え直す（数え直しも同じ時間で区切る）。
// 時間切れは、その質問の結果（timeout）にする。全体を止めるエラーは投げる
export async function runCardQuery(api: QueryApi, id: number, timeoutMs: number, databaseId: number | null = null, parameters: JsonObject[] = []): Promise<QueryResult> {
  const mb = api.withTimeout(timeoutMs);
  const t0 = Date.now();
  let r: JsonObject;
  try {
    r = await mb.post<JsonObject>(`/api/card/${id}/query`, parameters.length > 0 ? { parameters } : {});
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
  // 変数に値を渡して実行した質問は数え直さない。数え直しの問い合わせ（card__N）には値を渡せず、絞り込む前の行数を数えてしまうため。
  // 「少なくとも 2000 行」のままにする（#57 のレビュー）
  if (db === null || parameters.length > 0) return q;
  try {
    const n = readCount(await mb.post<JsonObject>('/api/dataset', { database: db, type: 'query', query: { 'source-table': `card__${id}`, aggregation: [['count']] } }));
    return n === null ? { ...q, ms: Date.now() - t0 } : { ...q, rowCount: n, rowCountExact: true, ms: Date.now() - t0 };
  } catch (e) {
    if (fatal(e)) throw e;
    return { ...q, ms: Date.now() - t0 }; // 数え直せなければ「少なくとも 2000 行」のまま
  }
}

// 実行する質問。params は変数に入れる値、needsReview は値が決まらず実行しない理由（3-4）
export interface CardToRun {
  id: number;
  name: string;
  databaseId: number | null;
  params?: ParamUse | null;
  needsReview?: string | null;
  refs?: CardRef[];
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
  cards: Omit<CardToRun, 'name'>[],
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
        results.set(
          c.id,
          c.needsReview
            ? { status: 'needs-review', rowCount: null, rowCountExact: false, columns: null, error: c.needsReview, ms: 0 }
            : await runCardQuery(api, c.id, timeoutMs, c.databaseId, c.params?.request ?? []),
        );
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
  cards: CardToRun[],
  o: RunQueriesOptions,
  now: () => Date = () => new Date(),
): Promise<QuerySnapshot> {
  const { results, stopped } = await runQueries(api, cards, o);
  // 記録するデータソースは、実行したときのもの（応答の database_id）。移行後は新を指す
  const done: SnapshotCard[] = cards
    .filter((c) => results.has(c.id))
    .map((c) => {
      const result = results.get(c.id)!;
      return {
        id: c.id,
        name: c.name,
        databaseId: result.databaseId ?? c.databaseId,
        result,
        ...(c.params ? { params: c.params } : {}),
        ...(c.refs?.length ? { refs: c.refs } : {}),
      };
    });
  return makeSnapshot(stage, site, metabaseVersion, done, { concurrency: Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(o.concurrency ?? 1))), timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS }, stopped, now());
}

// 新データソースのメタデータの同期が済んでいるか。済んでいないものがあれば、確認に入らない（同期の途中の結果で比べないため）
export async function checkSync(mb: { get<T>(path: string): Promise<T> }, databaseIds: number[]) {
  const waiting: string[] = [];
  for (const id of databaseIds) waiting.push(...syncState(await mb.get<JsonObject>(`/api/database/${id}?include=tables`)).waiting);
  return { ready: waiting.length === 0, waiting };
}

// 確かめる質問：databaseIds のデータソースを使う、アーカイブしていない質問（モデルを含む）。
// 変数のある SQL の質問は、入れる値を決める（決まらなければ要確認）。SQL が参照する質問（{{#12}}）とそのデータソースも添える（3-4）
export async function cardsUsing(mb: { get<T>(path: string): Promise<T> }, databaseIds: number[]): Promise<CardToRun[]> {
  const ids = new Set(databaseIds);
  const all = await mb.get<JsonObject[]>('/api/card');
  const cards = all.filter((c) => !c['archived'] && typeof c['database_id'] === 'number' && ids.has(c['database_id'])).sort((a, b) => Number(a['id']) - Number(b['id']));
  const dashboards = cards.some((c) => valueTags(c).length > 0) ? await dashboardsWithDefaults(mb) : [];
  const names = cards.some((c) => cardRefs(c, all, () => undefined).length > 0) ? await databaseNames(mb) : new Map<number, string>();
  return cards.map((c) => {
    const plan = planParams(c, dashboards);
    const refs = cardRefs(c, all, (id) => names.get(id));
    return {
      id: c['id'] as number,
      name: String(c['name']),
      databaseId: c['database_id'] as number,
      ...(plan.params ? { params: plan.params } : {}),
      ...(plan.needsReview ? { needsReview: plan.needsReview } : {}),
      ...(refs.length ? { refs } : {}),
    };
  });
}

// フィルターに既定値のある、アーカイブしていないダッシュボード（質問とフィルターのつなぎ方を読むため、1 つずつ取る）
async function dashboardsWithDefaults(mb: { get<T>(path: string): Promise<T> }): Promise<JsonObject[]> {
  const hasDefault = (d: JsonObject) => Array.isArray(d['parameters']) && d['parameters'].some((p) => typeof p === 'object' && p !== null && !Array.isArray(p) && !empty(p['default']));
  const list = (await mb.get<JsonObject[]>('/api/dashboard')).filter((d) => d['archived'] !== true && hasDefault(d));
  const out: JsonObject[] = [];
  for (const d of list) out.push(await mb.get<JsonObject>(`/api/dashboard/${String(d['id'])}`));
  return out;
}

export async function databaseNames(mb: { get<T>(path: string): Promise<T> }): Promise<Map<number, string>> {
  const r = await mb.get<JsonObject | JsonObject[]>('/api/database');
  const list = Array.isArray(r) ? r : Array.isArray(r['data']) ? (r['data'] as JsonObject[]) : [];
  return new Map(list.map((d) => [d['id'] as number, String(d['name'])]));
}
