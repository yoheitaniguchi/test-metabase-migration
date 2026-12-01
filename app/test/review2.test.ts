// PR #2 の 2 回目のレビューで指摘された点の確認。
// 架空の小さな定義を組み立てて、スキーマ名の変更・手での対応・割り当ての重なり・失敗の連鎖などを確かめる。

import { describe, expect, it } from 'vitest';
import { execute } from '../src/api/execute';
import type { Metabase } from '../src/api/metabase';
import { parseBackup } from '../src/core/backup';
import { buildMapping, emptyOverrides, parseOverrides, type Overrides } from '../src/core/mapping';
import { cardDependencies, chooseCards, mentions, planCard, planDashboard, planPermissions } from '../src/core/plan';
import type { Card, Dashboard, DatabaseMetadata, Field, JsonObject, PermissionGraph, Table } from '../src/core/types';

let nextId = 1000;
const fld = (name: string, base_type = 'type/Text'): Field => ({ id: nextId++, name, base_type }) as Field;
const tbl = (schema: string, name: string, fields: string[]): Table =>
  ({ id: nextId++, schema, name, fields: fields.map((f) => fld(f)) }) as Table;
const md = (id: number, tables: Table[]): DatabaseMetadata => ({ id, name: `DB${id}`, engine: 'postgres', tables }) as DatabaseMetadata;
const fid = (t: Table, name: string) => t.fields.find((f) => f.name === name)!.id;

// 旧：public.customers / public.orders / public.order（短い名前）
const oCust = tbl('public', 'customers', ['id', 'name']);
const oOrders = tbl('public', 'orders', ['id', 'customer_id']);
const oOrder = tbl('public', 'order', ['id']);
const oldMd = md(2, [oCust, oOrders, oOrder]);
// 新：スキーマ名が sales に変わる。customers2 は別のテーブル
const nCust = tbl('sales', 'customers', ['id', 'name']);
const nOrders = tbl('sales', 'orders', ['id', 'customer_id']);
const nOrder = tbl('sales', 'order', ['id']);
const nCust2 = tbl('sales', 'customers2', ['id', 'full_name']);
const newMd = md(3, [nCust, nOrders, nOrder, nCust2]);

const renameOv = (): Overrides => ({ ...emptyOverrides(), schemaRename: { from: 'public', to: 'sales' } });
const groups = [
  { id: 1, name: '管理者', magic_group_type: 'admin' },
  { id: 5, name: '営業' },
];

describe('権限：スキーマ名が変わる場合（高 #1）', () => {
  it('スキーマ単位の権限は、新のスキーマ名で付ける', () => {
    const m = buildMapping(oldMd, newMd, renameOv());
    const graph = {
      revision: 1,
      groups: {
        '5': {
          '2': {
            'view-data': { public: 'unrestricted' },
            'create-queries': { public: 'query-builder' },
            download: { schemas: { public: 'full' } },
            'data-model': { schemas: { public: 'all' } },
          },
        },
      },
    } as unknown as PermissionGraph;
    const { changes } = planPermissions(graph, m, groups, newMd, { from: 'public', to: 'sales' });
    const a = changes[0]!.after;
    expect(a['view-data']).toEqual({ sales: 'unrestricted' });
    expect(a['create-queries']).toEqual({ sales: 'query-builder' });
    expect(a['download']).toEqual({ schemas: { sales: 'full' } });
    expect(a['data-model']).toEqual({ schemas: { sales: 'all' } });
  });

  it('テーブル単位の権限は新のスキーマの下に並べ、ほかのテーブルを「なし」で埋める', () => {
    const m = buildMapping(oldMd, newMd, renameOv());
    const graph = {
      revision: 1,
      groups: {
        '5': {
          '2': {
            'create-queries': { public: { [oCust.id]: 'query-builder' } },
            download: { schemas: { public: { [oCust.id]: 'full' } } },
          },
        },
      },
    } as unknown as PermissionGraph;
    const { changes } = planPermissions(graph, m, groups, newMd, { from: 'public', to: 'sales' });
    const cq = changes[0]!.after['create-queries'] as Record<string, Record<string, string>>;
    expect(Object.keys(cq)).toEqual(['sales']);
    expect(cq['sales']![nCust.id]).toBe('query-builder');
    expect(Object.keys(cq['sales']!).length).toBe(newMd.tables.length);
    expect(cq['sales']![nCust2.id]).toBe('no');
    const dl = (changes[0]!.after['download'] as JsonObject)['schemas'] as Record<string, Record<string, string>>;
    expect(dl['sales']![nCust.id]).toBe('full');
    expect(dl['sales']![nOrders.id]).toBe('none');
  });

  it('別のスキーマのテーブルへ手で対応させたら、そのテーブルのスキーマの下に付ける', () => {
    const other = tbl('archive', 'old_orders', ['id', 'customer_id']);
    const newMd2 = md(3, [...newMd.tables, other]);
    const ov = renameOv();
    ov.tables[String(oOrders.id)] = other.id;
    const m = buildMapping(oldMd, newMd2, ov);
    const graph = {
      revision: 1,
      groups: { '5': { '2': { 'create-queries': { public: 'query-builder' } } } },
    } as unknown as PermissionGraph;
    const { changes } = planPermissions(graph, m, groups, newMd2, ov.schemaRename ?? null);
    const cq = changes[0]!.after['create-queries'] as Record<string, Record<string, string>>;
    // public の中身が sales と archive に分かれるので、テーブルごとに書く
    expect(cq['archive']![other.id]).toBe('query-builder');
    expect(cq['sales']![nCust.id]).toBe('query-builder');
    expect(cq['sales']![nOrders.id]).toBe('no'); // 対応させていない新のテーブルは「なし」
  });
});

describe('手での列の対応（高 #2）', () => {
  it('対応させた新のテーブルの列でない指定は使わない', () => {
    const ov = emptyOverrides();
    ov.schemaRename = { from: 'public', to: 'sales' };
    // customers を customers2 に向けて name → full_name を決めたあと、customers に戻した
    ov.fields[String(fid(oCust, 'name'))] = fid(nCust2, 'full_name');
    const m = buildMapping(oldMd, newMd, ov);
    expect(m.fields.get(fid(oCust, 'name'))).toBe(fid(nCust, 'name'));
    ov.tables[String(oCust.id)] = nCust2.id;
    const m2 = buildMapping(oldMd, newMd, ov);
    expect(m2.fields.get(fid(oCust, 'name'))).toBe(fid(nCust2, 'full_name'));
  });
});

describe('割り当ての重なり（中 #7）', () => {
  it('手で決めたものが名前で対応したものと重なったら、手で決めたほうを外す', () => {
    const ov = renameOv();
    ov.tables[String(oOrder.id)] = nOrders.id; // orders は名前で nOrders に対応済み
    const m = buildMapping(oldMd, newMd, ov);
    expect(m.tables.get(oOrders.id)).toBe(nOrders.id);
    expect(m.tables.has(oOrder.id)).toBe(false);
    expect(m.tableRows.find((r) => r.old.id === oOrder.id)?.status).toBe('conflict');
    expect(m.conflicts.length).toBe(1);
  });

  it('手で決めたもの同士が重なったら、どちらも外す', () => {
    const ov = renameOv();
    ov.fields[String(fid(oCust, 'id'))] = fid(nCust, 'name');
    ov.fields[String(fid(oCust, 'name'))] = fid(nCust, 'name');
    const m = buildMapping(oldMd, newMd, ov);
    expect(m.fields.has(fid(oCust, 'id'))).toBe(false);
    expect(m.fields.has(fid(oCust, 'name'))).toBe(false);
    expect([...m.fields.values()].filter((v) => v === fid(nCust, 'name')).length).toBe(0);
  });
});

describe('JSON の読み込み（中 #7）', () => {
  it('対応の JSON：null や形の違うものは受け付けない', () => {
    expect(() => parseOverrides('{"tables":null,"fields":null}')).toThrow();
    expect(() => parseOverrides('{"tables":{"1":"x"},"fields":{}}')).toThrow();
    expect(() => parseOverrides('{"tables":{},"fields":{},"schemaRename":{"from":1}}')).toThrow();
    expect(parseOverrides('{"tables":{"1":2,"3":null},"fields":{}}')).toEqual({
      tables: { '1': 2, '3': null },
      fields: {},
      schemaRename: null,
    });
  });

  it('記録の JSON：中身が欠けたものは受け付けない', () => {
    const base = {
      kind: 'metabase-source-switch-backup',
      version: 1,
      createdAt: '2026-12-01T00:00:00Z',
      metabaseUrl: 'http://localhost:3000',
      oldDb: { id: 2, name: '旧' },
      newDb: { id: 3, name: '新' },
      cards: [],
      dashboards: [],
      meta: [],
      permissions: [],
    };
    expect(parseBackup(JSON.stringify(base)).oldDb.id).toBe(2);
    expect(() => parseBackup(JSON.stringify({ ...base, dashboards: null }))).toThrow();
    expect(() => parseBackup(JSON.stringify({ ...base, newDb: null }))).toThrow();
    expect(() => parseBackup(JSON.stringify({ ...base, cards: [{ id: 1, before: null }] }))).toThrow();
  });
});

const card = (id: number, q: JsonObject, extra: Partial<Card> = {}): Card =>
  ({ id, name: `質問${id}`, type: 'question', database_id: 2, dataset_query: q, visualization_settings: {}, ...extra }) as Card;

describe('SQL の確かめ（中 #8）', () => {
  it('order のような短い名前を ORDER BY や orders と取り違えない', () => {
    expect(mentions('select * from orders order by id', 'order')).toBe(false);
    expect(mentions('select * from public."order"', 'order')).toBe(true);
    expect(mentions('select 都道府県 from t', '都道府県')).toBe(true);
    expect(mentions('select 都道府県名 from t', '都道府県')).toBe(false);
  });

  it('query_type が native でなくても、SQL の文があれば確かめる', () => {
    // 新で order テーブルだけ名前が変わる
    const n2 = md(3, [nCust, nOrders, tbl('sales', 'order_v2', ['id']), nCust2]);
    const ov = renameOv();
    ov.tables[String(oOrder.id)] = n2.tables[2]!.id;
    const m = buildMapping(oldMd, n2, ov);
    const q = { database: 2, 'lib/type': 'mbql/query', stages: [{ 'lib/type': 'mbql.stage/native', native: 'select * from "order"' }, { 'lib/type': 'mbql.stage/mbql' }] };
    const p = planCard(card(1, q as unknown as JsonObject, { query_type: 'query' } as Partial<Card>), m, false);
    expect(p.status).toBe('sql-review');
  });
});

describe('質問の依存（高 #5）', () => {
  it('メトリックの参照と card_id も依存として拾う', () => {
    const q = { stages: [{ aggregation: [['metric', { 'lib/uuid': 'x' }, 77]], joins: [{ card_id: 78 }] }] };
    expect([...cardDependencies(card(1, q as unknown as JsonObject))].sort()).toEqual([77, 78]);
    expect([...cardDependencies(card(2, { query: { aggregation: [['metric', 79]] } } as unknown as JsonObject))]).toEqual([79]);
  });

  it('元にした質問の書き換えに失敗したら、それに依存する質問とそれを載せたダッシュボードは送らない', async () => {
    const m = buildMapping(oldMd, newMd, renameOv());
    const base = card(10, { database: 2, stages: [{ 'source-table': oCust.id }] } as unknown as JsonObject, { type: 'model' } as Partial<Card>);
    const dep = card(11, { database: 2, stages: [{ 'source-card': 10 }] } as unknown as JsonObject);
    const { chosen } = chooseCards([planCard(base, m, false), planCard(dep, m, false)], new Set());
    const dash = {
      id: 9, name: 'D', parameters: [], tabs: [],
      dashcards: [{ id: 1, card_id: 11, parameter_mappings: [], series: [] }],
    } as unknown as Dashboard;
    const dplan = planDashboard(dash, m, new Set([10, 11]), new Set([10, 11]));
    const puts: string[] = [];
    const fake = {
      putCard: async (id: number) => {
        puts.push(`card ${id}`);
        if (id === 10) throw new Error('保存できません');
      },
      putDashboard: async (id: number) => void puts.push(`dash ${id}`),
      runCard: async () => ({ status: 'completed', rowCount: 1 }),
    } as unknown as Metabase;
    const log = await execute(fake, { cards: chosen, dashboards: [dplan], meta: [], permissions: [] }, 3, new Map(), {
      onProgress: () => {},
      shouldStop: () => false,
    });
    expect(puts).toEqual(['card 10']);
    expect(log.items.map((i) => [i.id, i.ok])).toEqual([[10, false], [11, false], [9, false]]);
    expect(log.stopped).toBe(false);
  });

  it('止めたら stopped が立ち、あとの実行はしない', async () => {
    const m = buildMapping(oldMd, newMd, renameOv());
    const plans = [10, 11].map((id) => planCard(card(id, { database: 2, stages: [{ 'source-table': oCust.id }] } as unknown as JsonObject), m, false));
    let stop = false;
    let runs = 0;
    const fake = {
      putCard: async () => {
        stop = true; // 1 件送ったところで止める
      },
      runCard: async () => {
        runs++;
        return { status: 'completed', rowCount: 1 };
      },
    } as unknown as Metabase;
    const log = await execute(fake, { cards: plans, dashboards: [], meta: [], permissions: [] }, 3, new Map(), {
      onProgress: () => {},
      shouldStop: () => stop,
    });
    expect(log.stopped).toBe(true);
    expect(log.items.length).toBe(1);
    expect(log.total).toBe(2);
    expect(runs).toBe(0);
  });
});

describe('ダッシュボードの割り当て（高 #4）', () => {
  const m = buildMapping(oldMd, newMd, renameOv());
  const target = (id: number) => ['dimension', ['field', id, null], { 'stage-number': 0 }];
  const dash = (): Dashboard =>
    ({
      id: 1,
      name: 'D',
      tabs: [],
      parameters: [{ id: 'p1', name: '顧客', values_source_config: { value_field: ['field', fid(oCust, 'name'), null] } }],
      dashcards: [
        {
          id: 1,
          card_id: 20,
          series: [{ id: 21 }],
          parameter_mappings: [
            { parameter_id: 'p1', card_id: 20, target: target(fid(oCust, 'name')) },
            { parameter_id: 'p1', card_id: 21, target: target(fid(oCust, 'name')) },
          ],
        },
      ],
    }) as unknown as Dashboard;

  it('割り当ては、割り当て先の質問が向け直すものだけを書き換える', () => {
    const p = planDashboard(dash(), m, new Set([20]), new Set([20, 21]));
    const pms = p.after.dashcards[0]!['parameter_mappings'] as JsonObject[];
    expect(JSON.stringify(pms[0])).toContain(`["field",${fid(nCust, 'name')},null]`);
    expect(JSON.stringify(pms[1])).toContain(`["field",${fid(oCust, 'name')},null]`);
    expect(p.warnings.some((w) => w.includes('重ねている質問 21'))).toBe(true);
    expect(p.warnings.some((w) => w.includes('両方に付いています'))).toBe(true);
  });

  it('重ね表示の質問だけを向け直すときも、その割り当てを書き換える', () => {
    const p = planDashboard(dash(), m, new Set([21]), new Set([20, 21]));
    const pms = p.after.dashcards[0]!['parameter_mappings'] as JsonObject[];
    expect(JSON.stringify(pms[0])).toContain(`["field",${fid(oCust, 'name')},null]`);
    expect(JSON.stringify(pms[1])).toContain(`["field",${fid(nCust, 'name')},null]`);
  });

  it('向け直す質問が載っていなければ、フィルターの設定も書き換えない', () => {
    const p = planDashboard(dash(), m, new Set(), new Set([20, 21]));
    expect(p.changed).toBe(0);
    expect(p.after.parameters).toEqual(p.before.parameters);
  });
});
