// Metabase v0.48.5 に合わせた点の確認。
// 定義の形は、v0.48.5 の検証環境（架空のデータ）が返したものに合わせている：
// 古い形式の権限（data.native・data.schemas）、magic_group_type のないグループ、モデルの dataset: true、
// テーブルに付くセグメント・メトリック（["segment", 1]、["metric", 1]）。

import { describe, expect, it } from 'vitest';
import { sitePlanOf } from '../src/core/sitePlan';
import { execute, rollback } from '../src/api/executor';
import { Metabase } from '../src/api/metabase';
import { fakeApi } from './fakeApi';
import { makeBackup, parseBackup } from '../src/core/backup';
import { buildMapping, emptyOverrides } from '../src/core/mapping';
import {
  blockOnLegacy,
  cardBody,
  cardDependencies,
  chooseCards,
  legacyIndex,
  planCard,
  planLegacy,
  graphIsOldFormat,
  planPermissions,
} from '../src/core/plan';
import { applyLegacyIds } from '../src/core/remap';
import type { Card, DatabaseMetadata, Field, JsonObject, LegacyItems, PermissionGraph, Table } from '../src/core/types';

let nextId = 2000;
const fld = (name: string): Field => ({ id: nextId++, name, base_type: 'type/Integer' }) as Field;
const tbl = (name: string, fields: string[]): Table => ({ id: nextId++, schema: 'public', name, fields: fields.map(fld) }) as Table;
const md = (id: number, tables: Table[]): DatabaseMetadata => ({ id, name: `DB${id}`, engine: 'postgres', tables }) as DatabaseMetadata;
const fid = (t: Table, name: string) => t.fields.find((f) => f.name === name)!.id;

const oOrders = tbl('orders', ['id', 'quantity']);
const oCust = tbl('customers', ['id', 'prefecture']);
const oProd = tbl('products', ['id']);
const oldMd = md(2, [oOrders, oCust, oProd]);
const nOrders = tbl('orders', ['id', 'quantity']);
const nCust = tbl('customers', ['id', 'prefecture']);
const nProd = tbl('products', ['id']);
const newMd = md(3, [nOrders, nCust, nProd]);
const m = buildMapping(oldMd, newMd, emptyOverrides());

// v0.48.5 の GET /api/permissions/group は magic_group_type を返さない
const groups048 = [
  { id: 2, name: 'Administrators', magic_group_type: null },
  { id: 1, name: 'All Users', magic_group_type: null },
  { id: 3, name: '営業チーム', magic_group_type: null },
];

const card = (id: number, query: JsonObject, extra: Partial<Card> = {}): Card =>
  ({ id, name: `Q${id}`, database_id: 2, dataset_query: { database: 2, type: 'query', query }, ...extra }) as Card;

const segment = { id: 1, name: '大口の注文', table_id: oOrders.id, description: '数量 5 以上', definition: { 'source-table': oOrders.id, filter: ['>=', ['field', fid(oOrders, 'quantity'), null], 5] } };
const metric = { id: 1, name: '総数量', table_id: oOrders.id, definition: { 'source-table': oOrders.id, aggregation: [['sum', ['field', fid(oOrders, 'quantity'), null]]] } };
const legacy: LegacyItems = { supported: true, segments: [segment], metrics: [metric] } as unknown as LegacyItems;

describe('権限：v0.48 の古い形式', () => {
  const graph = {
    revision: 5,
    groups: {
      // 管理者（magic_group_type がないので ID 2 で見分ける）
      '2': { '2': { data: { native: 'write', schemas: 'all' } }, '3': { data: { native: 'write', schemas: 'all' } } },
      // All Users：旧はデータを見られない（data がない）、新は全部見られる
      '1': { '2': { download: { native: 'full', schemas: 'full' } }, '3': { data: { native: 'write', schemas: 'all' } } },
      // 営業チーム：旧はテーブル単位、新は権限なし
      '3': { '2': { data: { schemas: { public: { [String(oOrders.id)]: 'all', [String(oCust.id)]: 'all' } } } } },
    },
  } as unknown as PermissionGraph;

  it('管理者グループは扱わず、ほかのグループは data だけを組み直す', () => {
    const { changes, warnings } = planPermissions(graph, m, groups048, newMd);
    expect(warnings).toEqual([]);
    expect(changes.map((c) => c.groupId).sort()).toEqual(['1', '3']);
    const allUsers = changes.find((c) => c.groupId === '1')!;
    expect(allUsers.after).toEqual({ data: { native: 'none', schemas: 'none' } });
    expect(allUsers.restore).toEqual({ data: { native: 'write', schemas: 'all' } });
    const sales = changes.find((c) => c.groupId === '3')!;
    expect(sales.after).toEqual({
      data: {
        native: 'none',
        schemas: { public: { [String(nOrders.id)]: 'all', [String(nCust.id)]: 'all', [String(nProd.id)]: 'none' } },
      },
    });
    // 新に権限がなかったグループは、元に戻すときに「見られない」にする
    expect(sales.restore).toEqual({ data: { native: 'none', schemas: 'none' } });
  });

  it('ダウンロードやデータモデルの権限は送らない（OSS 版では断られる）', () => {
    const g = {
      revision: 1,
      groups: { '3': { '2': { data: { native: 'write', schemas: 'all' }, download: { schemas: 'full' }, 'data-model': { schemas: 'all' } } } },
    } as unknown as PermissionGraph;
    const { changes } = planPermissions(g, m, groups048, newMd);
    expect(Object.keys(changes[0]!.after)).toEqual(['data']);
    expect(changes[0]!.after).toEqual({ data: { native: 'write', schemas: 'all' } });
  });

  it('新が旧と同じ権限なら、書き換えない', () => {
    const g = {
      revision: 1,
      groups: { '3': { '2': { data: { native: 'write', schemas: 'all' } }, '3': { data: { native: 'write', schemas: 'all' }, download: { schemas: 'full' } } } },
    } as unknown as PermissionGraph;
    expect(planPermissions(g, m, groups048, newMd).changes).toEqual([]);
  });

  it('形式はグラフ全体で決める（v0.50 以降の {} を古い形式と取り違えない）', () => {
    expect(graphIsOldFormat(graph)).toBe(true);
    const newer = {
      revision: 1,
      groups: {
        '1': { '2': {}, '3': { 'view-data': 'unrestricted', 'create-queries': 'query-builder' } },
        '3': { '2': { 'view-data': 'unrestricted', 'create-queries': 'query-builder-and-native' } },
      },
    } as unknown as PermissionGraph;
    expect(graphIsOldFormat(newer)).toBe(false);
    // 旧が {} のグループは、新しい形式として扱う（古い形式の data を送らない）
    const { changes } = planPermissions(newer, m, groups048, newMd);
    expect(changes.every((c) => !('data' in c.after))).toBe(true);
  });

  it('magic_group_type がないときは、ID 2 で名前が Administrators のものだけを管理者とみなす', () => {
    const g = { revision: 1, groups: { '2': { '2': { data: { native: 'write', schemas: 'all' } } } } } as unknown as PermissionGraph;
    expect(planPermissions(g, m, groups048, newMd).changes).toEqual([]);
    const renamed = [{ id: 2, name: '経理', magic_group_type: null }];
    expect(planPermissions(g, m, renamed, newMd).changes.map((c) => c.groupId)).toEqual(['2']);
  });
});

describe('モデル：v0.48 は dataset: true で表す', () => {
  it('列の情報（result_metadata）も書き換える', () => {
    const rm = [{ id: fid(oOrders, 'quantity'), name: 'quantity', source: null, field_ref: ['field', fid(oOrders, 'quantity'), null] }];
    const c = card(5, { 'source-table': oOrders.id }, { dataset: true, type: null, result_metadata: rm as unknown as JsonObject[] });
    expect(cardBody(c).result_metadata).toEqual(rm);
    const p = planCard(c, m, false);
    expect(p.after.result_metadata![0]!['id']).toBe(fid(nOrders, 'quantity'));
    expect(p.after.result_metadata![0]!['field_ref']).toEqual(['field', fid(nOrders, 'quantity'), null]);
  });
});

describe('テーブルに付くセグメント・メトリック（v0.48）', () => {
  const lidx = legacyIndex(legacy, m);
  const q = card(2, { 'source-table': oOrders.id, aggregation: [['metric', 1]], filter: ['segment', 1] });

  it('["metric", 1] は質問ではなくメトリックを指すので、質問の依存にしない', () => {
    expect([...cardDependencies(q, true)]).toEqual([]);
    expect([...cardDependencies(q)]).toEqual([1]); // 新しい版（メトリックは質問）
    const p = planCard(q, m, false, lidx);
    expect(p.status).toBe('ready');
    expect(p.deps).toEqual([]);
    expect(p.legacy.sort()).toEqual(['metric:1', 'segment:1']);
    // 質問 1 を外しても、この質問は止まらない
    const { chosen } = chooseCards([p, planCard(card(1, { 'source-table': oCust.id }), m, false, lidx)], new Set([1]));
    expect(chosen.map((x) => x.card.id)).toEqual([2]);
  });

  it('新のテーブルに、列の ID を付け替えて作る計画を立てる', () => {
    const plans = planLegacy(legacy, m);
    expect(plans).toHaveLength(2);
    const s = plans.find((p) => p.kind === 'segment')!;
    expect(s.existingId).toBeNull();
    expect(s.body).toEqual({
      name: '大口の注文',
      table_id: nOrders.id,
      description: '数量 5 以上',
      definition: { 'source-table': nOrders.id, filter: ['>=', ['field', fid(nOrders, 'quantity'), null], 5] },
    });
  });

  it('新のテーブルに同じものがもうあれば、作らずにそれを使う', () => {
    const again: LegacyItems = {
      ...legacy,
      segments: [...legacy.segments, { ...segment, id: 7, table_id: nOrders.id, definition: { 'source-table': nOrders.id, filter: ['>=', ['field', fid(nOrders, 'quantity'), null], 5] } }],
    } as LegacyItems;
    const s = planLegacy(again, m).find((p) => p.kind === 'segment' && p.old.id === 1)!;
    expect(s.existingId).toBe(7);
  });

  it('付いているテーブルが新にないものは作らず、それを使う質問も書き換えない', () => {
    const m2 = buildMapping(oldMd, md(3, [nCust, nProd]), emptyOverrides());
    const plans = planLegacy(legacy, m2);
    expect(plans.every((p) => p.body === null)).toBe(true);
    const [c] = blockOnLegacy([planCard(q, m2, false, legacyIndex(legacy, m2))], plans);
    expect(c!.status).toBe('blocked');
  });

  it('実行のときに、作ったものの ID に変えて送る。元に戻すときは、質問を戻してから外す', async () => {
    const plans = planLegacy(legacy, m);
    const cardPlan = planCard(q, m, false, lidx);
    const calls: string[] = [];
    const sent: JsonObject[] = [];
    let next = 30;
    const fake = fakeApi({
      'POST /api/(segment|metric)': (m, body) => {
        calls.push(`create ${m[1]} ${String(body['table_id'])}`);
        return { id: next++ };
      },
      'PUT /api/(segment|metric)/(\\d+)': (m, body) => void calls.push(`${body['archived'] === true ? 'archive' : 'put'} ${m[1]} ${m[2]}`),
      'PUT /api/card/(\\d+)': (m, body) => {
        calls.push(`card ${m[1]}`);
        sent.push(body);
      },
    });
    const plan = { cards: [cardPlan], dashboards: [], meta: [], permissions: [], legacy: plans };
    const o = { onProgress: () => {}, shouldStop: () => false };
    const log = await execute(fake, plan, 3, new Map(), o);
    expect(calls).toEqual([`create segment ${nOrders.id}`, `create metric ${nOrders.id}`, 'card 2']);
    const sq = (sent[0]!['dataset_query'] as JsonObject)['query'] as JsonObject;
    expect(sq['filter']).toEqual(['segment', 30]);
    expect(sq['aggregation']).toEqual([['metric', 31]]);
    expect(log.created).toEqual([
      { kind: 'segment', id: 30, name: '大口の注文' },
      { kind: 'metric', id: 31, name: '総数量' },
    ]);

    // 記録と結果を JSON にして読み込み直し、元に戻す
    const b = parseBackup(JSON.stringify({ ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: 3, name: 'b' }, plan: plan }), { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' }, { via: 'session' as const, email: 'admin@example.com' }, new Date(0)), results: log }));
    calls.length = 0;
    await rollback(fake, b, o);
    expect(calls).toEqual(['card 2', 'archive segment 30', 'archive metric 31']);
  });

  it('注意書きなどの付加項目は、作ったあとに PUT で付ける（v0.48 の POST は捨てる）', async () => {
    const withExtra: LegacyItems = {
      ...legacy,
      segments: [{ ...segment, caveats: '返品を含む', points_of_interest: null, show_in_getting_started: false }],
      metrics: [],
    } as unknown as LegacyItems;
    const [s] = planLegacy(withExtra, m);
    expect(s!.body).not.toHaveProperty('caveats');
    expect(s!.extra).toEqual({ caveats: '返品を含む' });
    const calls: string[] = [];
    const fake = fakeApi({
      'POST /api/segment': () => ({ id: 40 }),
      'PUT /api/(segment|metric)/(\\d+)': (m, body) => {
        const { revision_message: msg, ...rest } = body;
        expect(msg).toBe('移行で付加項目を設定');
        calls.push(`${m[1]} ${m[2]} ${JSON.stringify(rest)}`);
      },
    });
    const plan = { cards: [], dashboards: [], meta: [], permissions: [], legacy: [s!] };
    const log = await execute(fake, plan, 3, new Map(), { onProgress: () => {}, shouldStop: () => false });
    expect(calls).toEqual(['segment 40 {"caveats":"返品を含む"}']);
    expect(log.items.every((i) => i.ok)).toBe(true);
  });

  it('付加項目を付けられなくても、作ったものは使う', async () => {
    const withExtra: LegacyItems = { ...legacy, segments: [{ ...segment, caveats: '返品を含む' }], metrics: [] } as unknown as LegacyItems;
    const plans = planLegacy(withExtra, m);
    const sent: JsonObject[] = [];
    const fake = fakeApi({
      'POST /api/segment': () => ({ id: 41 }),
      'PUT /api/segment/41': () => {
        throw new Error('断られました');
      },
      'PUT /api/card/\\d+': (_m, body) => void sent.push(body),
    });
    const c = planCard(card(5, { 'source-table': oOrders.id, filter: ['segment', 1] }), m, false, legacyIndex(withExtra, m));
    const plan = { cards: [c], dashboards: [], meta: [], permissions: [], legacy: plans };
    const log = await execute(fake, plan, 3, new Map(), { onProgress: () => {}, shouldStop: () => false });
    expect(log.items.filter((i) => !i.ok).map((i) => i.name)).toEqual(['大口の注文（注意や計算方法などの付加項目）']);
    expect(((sent[0]!['dataset_query'] as JsonObject)['query'] as JsonObject)['filter']).toEqual(['segment', 41]);
  });

  it('作れなかったセグメント・メトリックを使う質問は送らない', async () => {
    const fake = fakeApi({
      'POST /api/(segment|metric)': () => {
        throw new Error('作れません');
      },
      'PUT /api/card/\\d+': () => {
        throw new Error('送ってはいけない');
      },
    });
    const plan = { cards: [planCard(q, m, false, lidx)], dashboards: [], meta: [], permissions: [], legacy: planLegacy(legacy, m) };
    const log = await execute(fake, plan, 3, new Map(), { onProgress: () => {}, shouldStop: () => false });
    expect(log.items.map((i) => [i.kind, i.ok])).toEqual([
      ['セグメント', false],
      ['メトリック', false],
      ['質問', false],
    ]);
  });

  it('ID の置き換えは、対応のあるものだけ', () => {
    const ids = new Map([['segment:1', 9]]);
    expect(applyLegacyIds({ a: ['segment', 1], b: ['segment', 2], c: ['metric', 1] }, ids)).toEqual({
      a: ['segment', 9],
      b: ['segment', 2],
      c: ['metric', 1],
    });
  });

  it('新しい版（API がない）では、これまでどおり手で作り直すよう知らせる', () => {
    const p = planCard(card(3, { 'source-table': oOrders.id, filter: ['segment', 1] }), m, false);
    expect(p.status).toBe('blocked');
    expect(p.legacy).toEqual([]);
  });
});

describe('つなぎ方：v0.48 はログインしてセッション ID で呼ぶ', () => {
  it('ログインし、X-Metabase-Session を付けて中継の先へ送り、終わったらログアウトする', async () => {
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string> });
      const body = url.endsWith('/api/session') && init.method === 'POST' ? '{"id":"sess-1"}' : url.endsWith('/api/session') ? '' : '{"email":"a@example.com","is_superuser":true}';
      return new Response(body, { status: init.method === 'DELETE' ? 204 : 200 });
    }) as typeof fetch;
    try {
      const mb = await Metabase.login('https://mb.example.com', '/metabase-proxy', 'a@example.com', 'pw');
      expect(mb.url).toBe('https://mb.example.com');
      await mb.currentUser();
      await mb.logout();
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST /metabase-proxy/api/session',
      'GET /metabase-proxy/api/user/current',
      'DELETE /metabase-proxy/api/session',
    ]);
    expect(seen[0]!.headers['X-Metabase-Session']).toBeUndefined();
    expect(seen[1]!.headers['X-Metabase-Session']).toBe('sess-1');
    expect(seen[1]!.headers['x-api-key']).toBeUndefined();
  });

  it('ログインに失敗したら、分かる言葉で知らせる', async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response('{"errors":{"password":"did not match"}}', { status: 401 })) as unknown as typeof fetch;
    try {
      await expect(Metabase.login('https://mb.example.com', null, 'a@example.com', 'x')).rejects.toThrow('ログインできませんでした');
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('API キーのない版では /api/segment があり、新しい版では 404 なので supported: false', async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response('Not found', { status: 404 })) as unknown as typeof fetch;
    try {
      const mb = new Metabase('https://mb.example.com', { kind: 'api-key', key: 'k' });
      expect(await mb.legacyItems('segment')).toEqual({ supported: false, items: [] });
    } finally {
      globalThis.fetch = orig;
    }
  });
});
