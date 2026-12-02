// 環境の移行の記録（ID の対応表と、済んだダッシュボード、実行のたびのログと注意）。
// 途中で止めたり、失敗したりしたときは、この記録を読み込んでやり直すと、作ったものを重複して作らない。
// Python の id_map.json（対応表だけ）も読み込める。

import type { Json, JsonObject } from '../types';
import { IdMap, KINDS, isInt, isObj, type Kind } from './idmap';
import { normalizeUrl } from './same';

export const RECORD_FORMAT = 'metabase-migration-record';

export interface RunLog {
  started_at: string;
  finished_at: string | null;
  result: 'done' | 'stopped' | 'failed' | 'running';
  error: string | null;
  log: string[];
  warnings: string[];
}

export interface MigrationRecord {
  source_url: string;
  source_exported_at: string;
  target_url: string;
  target_site_uuid: string;
  db_map: Record<string, number>; // 旧 DB の ID → 新 DB の ID
  id_map: Record<Kind, Record<string, number>>; // Python の id_map.json と同じ形
  dashboards_done: number[]; // Python の dashboards_done.json と同じ
  runs: RunLog[];
}

export class RecordError extends Error {}

export const recordToJson = (r: MigrationRecord) => ({ format: RECORD_FORMAT, ...r });

export const emptyIdMap = () => new IdMap().toJson();

const isIdMap = (j: JsonObject) => KINDS.some((k) => k in j) && Object.keys(j).every((k) => (KINDS as readonly string[]).includes(k) && isObj(j[k]));

function checkIdMap(j: JsonObject): Record<Kind, Record<string, number>> {
  const out = emptyIdMap();
  for (const k of KINDS) {
    const v = j[k];
    if (v === undefined) continue;
    if (!isObj(v)) throw new RecordError(`対応表の ${k} の形が違います`);
    for (const [a, b] of Object.entries(v)) {
      if (!/^\d+$/.test(a) || typeof b !== 'number' || !Number.isInteger(b)) throw new RecordError(`対応表の ${k} に、ID でないものがあります（${a}）`);
      out[k][a] = b;
    }
  }
  return out;
}

function checkDbMap(v: Json | undefined): Record<string, number> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new RecordError('記録の db_map の形が違います');
  for (const [a, b] of Object.entries(v))
    if (!/^\d+$/.test(a) || !isInt(b)) throw new RecordError(`記録の db_map に、ID でないものがあります（${a}）`);
  return v as Record<string, number>;
}

// 読み込む。この画面で保存した記録か、Python の id_map.json
export function recordFromJson(text: string): { record: Partial<MigrationRecord> & Pick<MigrationRecord, 'id_map' | 'dashboards_done' | 'runs'>; python: boolean } {
  let j: Json;
  try {
    j = JSON.parse(text) as Json;
  } catch {
    throw new RecordError('JSON として読めません');
  }
  if (!isObj(j)) throw new RecordError('移行の記録の形ではありません');
  if (j['format'] === RECORD_FORMAT) {
    if (!isObj(j['id_map'])) throw new RecordError('記録に ID の対応表がありません');
    const done = j['dashboards_done'];
    if (done !== undefined && !(Array.isArray(done) && done.every(isInt))) throw new RecordError('記録の dashboards_done の形が違います');
    const dbMap = checkDbMap(j['db_map']);
    return {
      record: {
        source_url: String(j['source_url'] ?? ''),
        source_exported_at: String(j['source_exported_at'] ?? ''),
        target_url: String(j['target_url'] ?? ''),
        target_site_uuid: String(j['target_site_uuid'] ?? ''),
        db_map: dbMap,
        id_map: checkIdMap(j['id_map']),
        dashboards_done: (done as number[] | undefined) ?? [],
        runs: Array.isArray(j['runs']) ? (j['runs'] as unknown as RunLog[]) : [],
      },
      python: false,
    };
  }
  if (isIdMap(j)) return { record: { id_map: checkIdMap(j), dashboards_done: [], runs: [] }, python: true };
  throw new RecordError('この画面で保存した移行の記録か、Python の id_map.json を選んでください');
}

// 記録と、今つないでいる新環境・読み出した旧環境が合っているか。合わないときは、その理由
export function recordMismatch(
  r: Partial<MigrationRecord>,
  now: { targetUrl: string; targetSiteUuid: string; sourceUrl: string; sourceExportedAt: string },
): { block: string | null; warn: string | null } {
  let block: string | null = null;
  if (r.target_site_uuid && now.targetSiteUuid && r.target_site_uuid !== now.targetSiteUuid)
    block = `この記録は別の新環境（${r.target_url || '不明'}）のものです。今つないでいる新環境とは、Metabase に固有の ID が違います。`;
  else if (!r.target_site_uuid && r.target_url && normalizeUrl(r.target_url) !== normalizeUrl(now.targetUrl))
    block = `この記録は別の新環境（${r.target_url}）のものです。`;
  let warn: string | null = null;
  if (r.source_url && normalizeUrl(r.source_url) !== normalizeUrl(now.sourceUrl)) warn = `この記録は、別の旧環境（${r.source_url}）から読み出したものを移したときのものです。`;
  else if (r.source_exported_at && r.source_exported_at !== now.sourceExportedAt)
    warn = `この記録は、別のときに読み出したもの（${r.source_exported_at.slice(0, 19).replace('T', ' ')}）を移したときのものです。読み出し直したあとに増えたものは新しく作り、対応表にあるものは作りません。`;
  return { block, warn };
}
