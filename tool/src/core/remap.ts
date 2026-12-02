// 質問の定義・表示の設定・ダッシュボードのフィルターに入っている、旧データソースの ID を新の ID に書き換える。
// 旧データソースの ID だけを書き換え、ほかのデータソースの ID や質問の ID には触らない。

import type { IdMapping } from './mapping';
import type { Json, JsonObject, LegacyKind } from './types';

// テーブルに付くセグメントとメトリック（v0.48 など）の、旧データソースのテーブルに付いたものの ID
export interface LegacyIndex {
  supported: boolean; // この版に /api/segment・/api/metric がある（["metric", 12] はメトリック 12 を指す）
  segments: Set<number>;
  metrics: Set<number>;
}

export const noLegacy: LegacyIndex = { supported: false, segments: new Set(), metrics: new Set() };

export const legacyKey = (kind: LegacyKind, id: number) => `${kind}:${id}`;

export interface Missing {
  kind: 'table' | 'field';
  id: number;
}

export interface RemapContext {
  m: IdMapping;
  legacy: LegacyIndex;
  missing: Missing[];
  warnings: string[];
  changed: number; // 書き換えた ID の数
  legacyUses: Set<string>; // 使っている旧のセグメント・メトリック（legacyKey）。実行のときに新に作ったものの ID に変える
}

export const newContext = (m: IdMapping, legacy: LegacyIndex = noLegacy): RemapContext => ({
  m,
  legacy,
  missing: [],
  warnings: [],
  changed: 0,
  legacyUses: new Set(),
});

const isInt = (v: Json | undefined): v is number => typeof v === 'number' && Number.isInteger(v);

function mapField(id: number, ctx: RemapContext): number {
  const n = ctx.m.fields.get(id);
  if (n !== undefined) {
    if (n !== id) ctx.changed++;
    return n;
  }
  if (ctx.m.oldFieldIds.has(id)) ctx.missing.push({ kind: 'field', id });
  return id;
}

function mapTable(id: number, ctx: RemapContext): number {
  const n = ctx.m.tables.get(id);
  if (n !== undefined) {
    if (n !== id) ctx.changed++;
    return n;
  }
  if (ctx.m.oldTableIds.has(id)) ctx.missing.push({ kind: 'table', id });
  return id;
}

function mapDatabase(id: number, ctx: RemapContext): number {
  if (id === ctx.m.oldDb) {
    ctx.changed++;
    return ctx.m.newDb;
  }
  return id;
}

const FIELD_KEYS = new Set(['source-field', 'fk-field-id', 'fk_target_field_id']);
const TABLE_KEYS = new Set(['source-table', 'table_id']);
const DATABASE_KEYS = new Set(['database', 'database_id']);

export function remap(v: Json, ctx: RemapContext): Json {
  if (Array.isArray(v)) {
    // 列の参照：古い形 ["field", 12, {…}] と新しい形 ["field", {…}, 12] の両方がある
    if (v.length >= 2 && v[0] === 'field') {
      return v.map((x, i) => ((i === 1 || i === 2) && isInt(x) ? mapField(x, ctx) : remap(x, ctx)));
    }
    // テーブルに付くセグメント・メトリック（v0.48 など）：["segment", 3]、["metric", 4]。
    // 新のテーブルに作り直したものの ID に、実行のときに変える（applyLegacyIds）
    if (v.length === 2 && (v[0] === 'segment' || v[0] === 'metric') && isInt(v[1]) && ctx.legacy.supported) {
      const kind: LegacyKind = v[0];
      if ((kind === 'segment' ? ctx.legacy.segments : ctx.legacy.metrics).has(v[1])) ctx.legacyUses.add(legacyKey(kind, v[1]));
      return v;
    }
    if (v.length >= 2 && (v[0] === 'segment' || v[0] === 'measure')) {
      ctx.warnings.push('セグメント／メジャーを使っています。これらは旧データソースのテーブルに付いているので、手で作り直してください');
    }
    return v.map((x) => remap(x, ctx));
  }
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(v)) {
      let key = k;
      // 表示の設定のキーに '["ref",["field",73,null]]' のような JSON の文字列が入る
      if (k.startsWith('["')) {
        try {
          key = JSON.stringify(remap(JSON.parse(k) as Json, ctx));
        } catch {
          key = k;
        }
      }
      if (DATABASE_KEYS.has(k) && isInt(x)) out[key] = mapDatabase(x, ctx);
      else if (TABLE_KEYS.has(k) && isInt(x)) out[key] = mapTable(x, ctx);
      else if (FIELD_KEYS.has(k) && isInt(x)) out[key] = mapField(x, ctx);
      else out[key] = remap(x, ctx);
    }
    return out;
  }
  return v;
}

// モデルの列の情報（result_metadata）。列の "id" は列の ID
export function remapResultMetadata(cols: JsonObject[], ctx: RemapContext): JsonObject[] {
  return cols.map((c) => {
    const out = remap(c, ctx) as JsonObject;
    const id = c['id'];
    if (isInt(id) && (ctx.m.fields.has(id) || ctx.m.oldFieldIds.has(id))) out['id'] = mapField(id, ctx);
    return out;
  });
}

// 書き換えたあとに、旧データソースの ID が残っていないかを調べる（送る前の確認）
export function findOldIds(v: Json, m: IdMapping, path = '$'): string[] {
  const found: string[] = [];
  const walk = (x: Json, p: string) => {
    if (Array.isArray(x)) {
      if (x.length >= 2 && x[0] === 'field') {
        for (const i of [1, 2]) {
          const id = x[i];
          if (isInt(id) && m.oldFieldIds.has(id)) found.push(`${p}[${i}] 列 ${id}`);
        }
      }
      x.forEach((y, i) => walk(y, `${p}[${i}]`));
      return;
    }
    if (x !== null && typeof x === 'object') {
      for (const [k, y] of Object.entries(x)) {
        if (k.startsWith('["')) {
          try {
            walk(JSON.parse(k) as Json, `${p}{key}`);
          } catch {
            /* JSON でないキーはそのまま */
          }
        }
        if (DATABASE_KEYS.has(k) && y === m.oldDb) found.push(`${p}.${k} データソース ${y}`);
        if (TABLE_KEYS.has(k) && isInt(y) && m.oldTableIds.has(y)) found.push(`${p}.${k} テーブル ${y}`);
        if (FIELD_KEYS.has(k) && isInt(y) && m.oldFieldIds.has(y)) found.push(`${p}.${k} 列 ${y}`);
        walk(y, `${p}.${k}`);
      }
    }
  };
  walk(v, path);
  return found;
}

// 実行のときに、旧のセグメント・メトリックの ID を、新のテーブルに作ったものの ID に変える
export function applyLegacyIds(v: Json, ids: Map<string, number>): Json {
  if (Array.isArray(v)) {
    if (v.length === 2 && (v[0] === 'segment' || v[0] === 'metric') && isInt(v[1])) {
      const n = ids.get(legacyKey(v[0], v[1]));
      return n === undefined ? v : [v[0], n];
    }
    return v.map((x) => applyLegacyIds(x, ids));
  }
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(v)) out[k] = applyLegacyIds(x, ids);
    return out;
  }
  return v;
}
