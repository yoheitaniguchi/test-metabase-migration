// 構成の出力（F-3、#31）の読み出し。K-5 の範囲だけを読む（ユーザー・サイト設定・SQL スニペット・購読は読まない）。
// 旧画面の環境の移行の読み出し（app/src/api/migrate/exportOld.ts）を、K-5 の範囲に絞って移したもの。書き込みはしない。
// 途中で止めたら例外にし、読み出しかけたものは返さない（画面は使わない）

import type { RawConfig } from '../core/configExport';
import { pickCollections } from '../core/migrate/bundle';
import type { JsonObject } from '../core/types';
import { MetabaseError, type Metabase } from './metabase';

// 一覧の API は、版によって配列か { data: [...] } で返る
export const asList = (r: unknown): JsonObject[] => {
  if (r && typeof r === 'object' && !Array.isArray(r) && Array.isArray((r as { data?: unknown }).data)) return (r as { data: JsonObject[] }).data;
  return Array.isArray(r) ? (r as JsonObject[]) : [];
};

export interface ReadOptions {
  onProgress: (text: string) => void;
  shouldStop: () => boolean;
}

export class ReadStopped extends Error {
  constructor() {
    super('読み出しを途中で止めました。読み出しかけたものは使いません');
  }
}

type Reader = Pick<Metabase, 'get' | 'version'>;

// その版にない API（404・405）だけを空として扱う。ほかの失敗は止める（黙って 0 件にしないため）
async function listOrEmpty(mb: Reader, path: string): Promise<JsonObject[]> {
  try {
    return asList(await mb.get<unknown>(path));
  } catch (e) {
    if (e instanceof MetabaseError && (e.status === 404 || e.status === 405)) return [];
    throw e;
  }
}

export async function readConfig(mb: Reader, o: ReadOptions): Promise<RawConfig> {
  const step = (text: string) => {
    if (o.shouldStop()) throw new ReadStopped();
    o.onProgress(text);
  };
  step('版を確かめています');
  const version = await mb.version();

  step('データソースを読んでいます');
  const databases = asList(await mb.get<unknown>('/api/database')).filter((d) => !d['is_audit']);
  const metadata: Record<string, JsonObject> = {};
  for (const [i, d] of databases.entries()) {
    step(`テーブルと列を読んでいます（${i + 1} / ${databases.length}：${String(d['name'])}）`);
    const md = await mb.get<JsonObject>(`/api/database/${String(d['id'])}/metadata?include_hidden=true`);
    delete md['details']; // 接続設定はデータソースの一覧のほうに、秘密の値を除いて残す
    metadata[String(d['id'])] = md;
  }

  step('コレクションを読んでいます');
  const collections = asList(await mb.get<unknown>('/api/collection'));

  // 対象外のコレクション（個人用など）の質問・ダッシュボードは、中身を読まない（数だけ数える）
  const { kept } = pickCollections(collections);
  const colIds = new Set(kept.map((c) => c['id'] as number));
  const inScope = (id: unknown) => id === null || id === undefined || colIds.has(id as number);

  step('セグメントを読んでいます');
  const segments = await listOrEmpty(mb, '/api/segment');
  step('メトリックを読んでいます');
  const metrics = await listOrEmpty(mb, '/api/metric');

  step('質問の一覧を読んでいます');
  const cardAll = asList(await mb.get<unknown>('/api/card?f=all')).filter((c) => !c['archived']);
  const cardList = cardAll.filter((c) => inScope(c['collection_id']));
  const cards: JsonObject[] = [];
  for (const [i, c] of cardList.entries()) {
    step(`質問の定義を読んでいます（${i + 1} / ${cardList.length}）`);
    cards.push(await mb.get<JsonObject>(`/api/card/${String(c['id'])}`));
  }

  step('ダッシュボードの一覧を読んでいます');
  const dashAll = asList(await mb.get<unknown>('/api/dashboard/?f=all')).filter((d) => !d['archived']);
  const dashList = dashAll.filter((d) => inScope(d['collection_id']));
  const dashboards: JsonObject[] = [];
  for (const [i, d] of dashList.entries()) {
    step(`ダッシュボードを読んでいます（${i + 1} / ${dashList.length}）`);
    dashboards.push(await mb.get<JsonObject>(`/api/dashboard/${String(d['id'])}`));
  }

  step('権限のグループを読んでいます');
  // グループは権限に名前を添えるためだけに読む（メンバーは読まない。R6）
  const groups = asList(await mb.get<unknown>('/api/permissions/group'));
  step('データの権限を読んでいます');
  const permissionsGraph = await mb.get<JsonObject>('/api/permissions/graph');
  step('コレクションの権限を読んでいます');
  const collectionGraph = await mb.get<JsonObject>('/api/collection/graph');
  step('読み終えました');

  return {
    version,
    databases,
    metadata,
    collections,
    cards,
    dashboards,
    segments,
    metrics,
    groups,
    permissionsGraph,
    collectionGraph,
    skipped: { cards: cardAll.length - cardList.length, dashboards: dashAll.length - dashList.length },
  };
}
