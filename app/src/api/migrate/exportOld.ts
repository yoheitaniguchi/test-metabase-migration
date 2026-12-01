// 環境の移行：旧 Metabase から中身を読み出す（Python の export と同じ中身）。旧環境には書き込まない。
// 「質問を実行して行数を数える」を選んだときだけ、旧環境で質問を実行する（確認用。旧 DB に負荷がかかる）。

import {
  databaseSummary,
  excludedItems,
  pickCollections,
  pickSettings,
  type ExportBundle,
} from '../../core/migrate/bundle';
import type { Json, JsonObject } from '../../core/types';
import { MetabaseError, type Metabase } from '../metabase';

// 一覧の API は、版によって配列か { data: [...] } で返る
export const asList = (r: unknown): JsonObject[] => {
  if (r && typeof r === 'object' && !Array.isArray(r) && Array.isArray((r as { data?: unknown }).data))
    return (r as { data: JsonObject[] }).data;
  return Array.isArray(r) ? (r as JsonObject[]) : [];
};

// その版にない API（404・405）だけを空として扱う。
// ログインが切れた（401）・権限がない（403）・混んでいる（429）などは止める（黙って 0 件にしないため）
async function listOrEmpty(mb: Metabase, path: string): Promise<JsonObject[]> {
  try {
    return asList(await mb.get<unknown>(path));
  } catch (e) {
    if (e instanceof MetabaseError && (e.status === 404 || e.status === 405)) return [];
    throw e;
  }
}

// 旧環境で質問を 1 つ実行して、行数を数える（Python の run_card と同じ形で記録する）。
// 質問そのものの失敗は記録して続けるが、ログイン切れ・権限がない・止めたときは、残りを送り続けないよう止める
async function runCard(mb: Metabase, id: number, signal?: AbortSignal): Promise<JsonObject> {
  let r: { status?: string; row_count?: number; error?: Json };
  try {
    r = await mb.post(`/api/card/${id}/query`, {});
  } catch (e) {
    if (signal?.aborted || (e instanceof MetabaseError && (e.status === 401 || e.status === 403))) throw e;
    return { status: 'error', error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
  if (r.status !== 'completed')
    return { status: r.status || 'error', error: (r.error === undefined || r.error === null ? 'None' : String(r.error)).slice(0, 300) };
  return { status: 'completed', row_count: r.row_count ?? null };
}

export interface ExportOptions {
  runQueries: boolean;
  onProgress: (text: string) => void;
  signal?: AbortSignal; // 「途中で止める」。質問の実行は失敗しても続ける作りなので、ここで見て止める
  now?: () => Date;
}

export async function exportOld(mb: Metabase, o: ExportOptions): Promise<ExportBundle> {
  const step = (text: string) => {
    if (o.signal?.aborted) throw new MetabaseError('読み出しを途中で止めました', 0);
    o.onProgress(text);
  };
  step('版を確かめています');
  const version = await mb.version();

  step('設定を読んでいます');
  const settings = pickSettings(await mb.get<{ key: string; value?: Json }[]>('/api/setting'));

  step('データソースを読んでいます');
  const dbs = asList(await mb.get<unknown>('/api/database')).filter((d) => !d['is_audit']);
  const metadata: Record<string, JsonObject> = {};
  for (const [i, d] of dbs.entries()) {
    step(`テーブルと列を読んでいます（${i + 1} / ${dbs.length}：${String(d['name'])}）`);
    const md = await mb.get<JsonObject>(`/api/database/${String(d['id'])}/metadata?include_hidden=true`);
    delete md['details']; // 接続設定は databases に、秘密の値を除いて残す
    metadata[String(d['id'])] = md;
  }

  step('グループとユーザーを読んでいます');
  const groups = asList(await mb.get<unknown>('/api/permissions/group'));
  const users = asList(await mb.get<unknown>('/api/user'));

  step('コレクションを読んでいます');
  const { kept: collections, others } = pickCollections(asList(await mb.get<unknown>('/api/collection')));
  const colIds = new Set(collections.map((c) => c['id'] as number));
  const inScope = (id: Json | undefined) => id === null || id === undefined || colIds.has(id as number);

  step('SQL スニペットを読んでいます');
  const snippets = (await listOrEmpty(mb, '/api/native-query-snippet')).filter((s) => !s['archived']);

  step('セグメントとメトリックを読んでいます');
  const tableIds = new Set(Object.values(metadata).flatMap((md) => ((md['tables'] as JsonObject[] | undefined) ?? []).map((t) => t['id'])));
  const legacy = async (kind: string) =>
    (await listOrEmpty(mb, `/api/${kind}`)).filter((x) => !x['archived'] && tableIds.has(x['table_id'] ?? null));
  const segments = await legacy('segment');
  const metrics = await legacy('metric');

  step('質問の一覧を読んでいます');
  const cards: JsonObject[] = [];
  const skippedCards: JsonObject[] = [];
  const cardList = asList(await mb.get<unknown>('/api/card?f=all')).filter((c) => !c['archived']);
  for (const [i, c] of cardList.entries()) {
    if (!inScope(c['collection_id'])) {
      skippedCards.push(c);
      continue;
    }
    step(`質問の定義を読んでいます（${i + 1} / ${cardList.length}）`);
    cards.push(await mb.get<JsonObject>(`/api/card/${String(c['id'])}`));
  }

  step('ダッシュボードの一覧を読んでいます');
  const dashboards: JsonObject[] = [];
  const skippedDashboards: JsonObject[] = [];
  const dashList = asList(await mb.get<unknown>('/api/dashboard/?f=all')).filter((d) => !d['archived']);
  for (const [i, d] of dashList.entries()) {
    if (!inScope(d['collection_id'])) {
      skippedDashboards.push(d);
      continue;
    }
    step(`ダッシュボードを読んでいます（${i + 1} / ${dashList.length}）`);
    dashboards.push(await mb.get<JsonObject>(`/api/dashboard/${String(d['id'])}`));
  }

  step('購読とアラートを読んでいます');
  const pulses = (await listOrEmpty(mb, '/api/pulse')).filter((x) => !x['archived']);
  const alerts = (await listOrEmpty(mb, '/api/alert')).filter((x) => !x['archived']);

  step('権限を読んでいます');
  const collectionGraph = await mb.get<JsonObject>('/api/collection/graph');
  const permissionsGraph = await mb.get<JsonObject>('/api/permissions/graph');

  let oldRowCounts: Record<string, JsonObject> | null = null;
  if (o.runQueries) {
    oldRowCounts = {};
    for (const [i, c] of cards.entries()) {
      step(`旧環境で質問を実行しています（${i + 1} / ${cards.length}）`);
      oldRowCounts[String(c['id'])] = await runCard(mb, c['id'] as number, o.signal);
    }
  }

  return {
    meta: { exported_at: (o.now ?? (() => new Date()))().toISOString(), source_url: mb.url, version: version || null },
    settings,
    databases: dbs.map(databaseSummary),
    metadata,
    groups,
    users,
    collections,
    snippets,
    segments,
    metrics,
    cards,
    dashboards,
    excluded: excludedItems(skippedCards, skippedDashboards, others),
    pulses,
    alerts,
    collection_graph: collectionGraph,
    permissions_graph: permissionsGraph,
    old_row_counts: oldRowCounts,
  };
}
