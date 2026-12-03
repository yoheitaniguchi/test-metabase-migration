// 実行計画の「もう済んでいるかの確かめ」（#42、F-5 の冪等）。
// 同じ計画をもう一度送っても、済んでいるものは送らず、結果が同じになることを確かめる

import { describe, expect, it } from 'vitest';
import { execute, rollback, runPlan } from '../src/api/executor';
import { makeBackup, parseBackup, type MigrationPlan } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, contains, doneResult } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { buildRegistrationPlan, parseDefinitions, planRegistration } from '../src/core/register';
import { sitePlanOf } from '../src/core/sitePlan';
import { buildSwitchPlan } from '../src/core/switchPlan';
import type { Card, Dashboard, Database, DatabaseMetadata, JsonObject, LegacyItems, PermissionGraph, PermissionGroup } from '../src/core/types';
import { fakeApi } from './fakeApi';
import cardsJson from './fixtures/cards_old.json';
import dashboardsJson from './fixtures/dashboards.json';
import groupsJson from './fixtures/groups.json';
import oldMdJson from './fixtures/metadata_old.json';
import newMdJson from './fixtures/metadata_new.json';
import graphJson from './fixtures/permissions_graph.json';
import { memApi, writes } from './memApi';

const NEW_DB = (newMdJson as { id: number }).id;
const opts = { onProgress: () => {}, shouldStop: () => false };
const SITE = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };

const legacy = {
  supported: true,
  segments: [{ id: 1, name: '大口の注文', table_id: 10, definition: { 'source-table': 10 }, caveats: '返品を含む' }],
  metrics: [],
} as unknown as LegacyItems;
const useSegment = {
  id: 900, name: 'セグメントを使う質問', database_id: 2, table_id: 10, query_type: 'query', type: 'question', collection_id: null,
  dataset_query: { type: 'query', database: 2, query: { 'source-table': 10, filter: ['segment', 1] } },
  visualization_settings: {}, result_metadata: [],
} as unknown as Card;
const cards = () => [...(structuredClone(cardsJson) as unknown as Card[]), useSegment];
const dashPlan = {
  dashboard: { id: 77, name: 'ダッシュボード' } as Dashboard,
  changed: 1,
  warnings: [],
  before: { dashcards: [{ id: 1, card_id: 900, row: 0 }], parameters: [] },
  after: { dashcards: [{ id: 1, card_id: 900, row: 1 }], parameters: [] },
} as unknown as MigrationPlan['dashboards'][number];

const switchPlan = (): MigrationPlan => {
  const p = buildSwitchPlan(
    {
      md: structuredClone(oldMdJson) as unknown as DatabaseMetadata,
      cards: cards(),
      dashboards: structuredClone(dashboardsJson) as unknown as Dashboard[],
      graph: structuredClone(graphJson) as unknown as PermissionGraph,
      groups: structuredClone(groupsJson) as unknown as PermissionGroup[],
      legacy,
    },
    structuredClone(newMdJson) as unknown as DatabaseMetadata,
    emptyOverrides(),
    new Set(),
  ).plan;
  return { ...p, dashboards: [...p.dashboards, dashPlan] };
};

// 付け替える前のサイト：質問とダッシュボードは書き換える前のまま
const site = () =>
  memApi({
    objects: new Map<string, JsonObject>([
      ...cards().map((c) => [`/api/card/${c.id}`, c as unknown as JsonObject] as [string, JsonObject]),
      ['/api/dashboard/77', structuredClone(dashPlan.before) as unknown as JsonObject],
    ]),
  });

describe('含むかの比べ方', () => {
  it('書いた項目だけを比べ、Metabase が足した項目は見ない', () => {
    expect(contains({ a: 1, b: { c: 2, d: 3 }, updated_at: 'x' }, { a: 1, b: { c: 2 } })).toBe(true);
    expect(contains({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } })).toBe(false);
    expect(contains({ a: 1 }, { a: 1, b: null })).toBe(false); // 書いた項目がなければ済んでいない
    expect(contains({ a: null }, { a: null })).toBe(true);
    expect(contains({ a: '1' }, { a: 1 })).toBe(false);
  });

  it('配列は長さをそろえ、id を持つものは id で突き合わせる（並びが変わっても同じ）', () => {
    expect(contains([{ id: 2, x: 1, extra: 0 }, { id: 1, x: 0 }], [{ id: 1, x: 0 }, { id: 2, x: 1 }])).toBe(true);
    expect(contains([{ id: 1, x: 0 }], [{ id: 1, x: 0 }, { id: 2, x: 1 }])).toBe(false);
    expect(contains(['field', 3, null], ['field', 3, null])).toBe(true);
    expect(contains(['field', null, 3], ['field', 3, null])).toBe(false);
  });

  it('権限は、「なし」の値が応答に出てこなくても入っているとみなす（Metabase はグラフから省く）', () => {
    const graph = { groups: { '3': { '5': { data: { native: 'write', schemas: 'all' } } } } };
    const absent = ['none', 'no'];
    expect(contains(graph, { groups: { '3': { '6': { data: { native: 'none', schemas: 'none' } } } } }, absent)).toBe(true);
    expect(contains(graph, { groups: { '4': { '5': { data: { native: 'none', schemas: 'none' }, details: 'no' } } } }, absent)).toBe(true);
    expect(contains(graph, { groups: { '3': { '6': { data: { native: 'write', schemas: 'all' } } } } }, absent)).toBe(false);
    expect(contains(graph, { groups: { '3': { '5': { data: { native: 'none', schemas: 'none' } } } } }, absent)).toBe(false); // 権限が残っている
    expect(contains(graph, { groups: { '3': { '6': { data: { native: 'none', schemas: 'none' } } } } })).toBe(false); // absent を渡さなければ省いたとはみなさない
  });

  it('一覧から探すときは、含む最初の要素を結果にする', () => {
    const check = { path: ['/api/database'], list: ['data'], has: { name: 'b', details: { host: 'h' } } };
    expect(doneResult(check, { data: [{ id: 1, name: 'a' }, { id: 2, name: 'b', details: { host: 'h', port: 5432 } }] }, check.has)).toEqual({
      result: { id: 2, name: 'b', details: { host: 'h', port: 5432 } },
    });
    expect(doneResult(check, { data: [] }, check.has)).toBeNull();
    expect(doneResult(check, { nodata: 1 }, check.has)).toBeNull();
  });
});

describe('実行計画に付く確かめ', () => {
  const ep = buildExecutionPlan(switchPlan(), NEW_DB);

  it('送る呼び出しには確かめが付く（権限の revision を取る GET は除く）。JSON にしても残る', () => {
    const sending = ep.steps.filter((s) => s.request && s.request.method !== 'GET');
    expect(sending.length).toBeGreaterThan(0);
    expect(sending.filter((s) => !s.doneIf)).toEqual([]);
    expect(JSON.parse(JSON.stringify(ep))).toEqual(ep);
  });

  it('質問はクエリで、作るセグメントは同じ名前・テーブル・定義でアーカイブされていないもので確かめる', () => {
    const card = ep.steps.find((s) => s.key === 'card:900')!;
    expect(Object.keys(card.doneIf!.has as JsonObject)).toEqual(['dataset_query']);
    // 作ったセグメントの ID は、確かめでも参照のまま（済んでいたら、見つけたものの ID で埋まる）
    expect(JSON.stringify(card.doneIf!.has)).toContain('"$ref":"segment:1"');
    const seg = ep.steps.find((s) => s.key === 'segment:1')!;
    expect(seg.doneIf).toEqual({ path: ['/api/segment'], list: [], has: { name: '大口の注文', table_id: expect.any(Number), definition: expect.anything(), archived: false } });
  });
});

describe('同じ計画をもう一度送る', () => {
  it('みな済んでいれば何も書き込まず、記録には「済んでいた」と、作ったものを同じ ID で残す', async () => {
    const api = site();
    const first = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(first.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(first.created).toEqual([{ kind: 'segment', id: 500, name: '大口の注文' }]);
    api.calls.length = 0;
    const again = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual([]);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    expect(again.items.length).toBe(first.items.length);
    expect(again.created).toEqual(first.created);
    expect(api.state.lists.get('/api/segment')).toHaveLength(1); // 二重に作らない
  });

  it('途中で失敗したものだけを、もう一度送る', async () => {
    const api = site();
    const failing = memApi({ objects: api.state.objects, lists: api.state.lists, graph: api.state.graph }, { fail: /^PUT \/api\/card\/900$/ });
    const first = await execute(failing, switchPlan(), NEW_DB, new Map(), opts);
    expect(first.items.filter((i) => !i.ok).map((i) => i.id)).toEqual([900, 77]); // 載せたダッシュボードも送らない
    const again = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual(['PUT /api/card/900', 'PUT /api/dashboard/77']);
    expect(again.items.filter((i) => !i.done).map((i) => i.id)).toEqual([900, 77]);
    expect(again.items.every((i) => i.ok)).toBe(true);
  });

  it('権限がもう入っていれば、権限は送らない', async () => {
    const plan = { ...switchPlan(), cards: [], dashboards: [], meta: [], legacy: [] };
    const api = site();
    await execute(api, plan, NEW_DB, new Map(), opts);
    api.calls.length = 0;
    const again = await execute(api, plan, NEW_DB, new Map(), opts);
    expect(api.calls).toEqual(['GET /api/permissions/graph', 'GET /api/permissions/graph']);
    expect(again.items).toEqual([{ kind: '権限', id: '-', name: expect.any(String), ok: true, done: true }]);
  });

  it('今の状態を読めなければ、済んでいないとみなして送る', async () => {
    const plan = { ...switchPlan(), dashboards: [], meta: [], legacy: [], permissions: [], cards: switchPlan().cards.slice(0, 1) };
    const api = fakeApi({ 'PUT /api/card/\\d+': () => ({}) });
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toHaveLength(1);
    expect(log.items[0]).not.toHaveProperty('done');
  });
});

describe('元に戻すを、もう一度送る', () => {
  it('みな戻っていれば何も書き込まない（作ったものはアーカイブ済み）', async () => {
    const api = site();
    const plan = switchPlan();
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    const b = parseBackup(
      JSON.stringify({
        ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan }), SITE, { via: 'session' as const, email: 'admin@example.com' }, new Date(0)),
        results: log,
      }),
    );
    const first = await rollback(api, b, opts);
    expect(first.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(api.state.lists.get('/api/segment')![0]!['archived']).toBe(true);
    api.calls.length = 0;
    const again = await rollback(api, b, opts);
    expect(writes(api.calls)).toEqual([]);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    expect(buildRollbackPlan(b, SITE).steps.filter((s) => s.request?.method === 'DELETE').every((s) => s.doneIf)).toBe(true);
  });
});

describe('データソースの登録を、もう一度送る', () => {
  const file = parseDefinitions({
    kind: 'metabase-database-definitions',
    version: 1,
    site: 'test-site-1',
    databases: [{ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser' }],
  });

  it('同じ名前・同じ接続先が登録済みなら送らず、その ID を記録に残す', async () => {
    const api = memApi();
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    const first = await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(first.items).toEqual([{ kind: 'データソース', id: 500, name: '新4（会計）', ok: true }]);
    api.calls.length = 0;
    // 一覧を出したあとに登録された（前に送ったスクリプトが登録した）場合も、同じ計画を送って二重に登録しない
    const again = await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(writes(api.calls)).toEqual([]);
    expect(again.items).toEqual([{ kind: 'データソース', id: 500, name: '新4（会計）', ok: true, done: true }]);
    expect((api.state.lists.get('/api/database') as unknown as Database[]).length).toBe(1);
  });

  it('同じ名前でも接続先が違えば、済んでいない', async () => {
    const api = memApi({ lists: new Map([['/api/database', [{ id: 9, name: '新4（会計）', engine: 'postgres', details: { host: 'other', port: 5432, dbname: 'data_new_4' } }]]]) });
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(writes(api.calls)).toEqual(['POST /api/database']);
  });
});
