// F-4 の追加・変更・アーカイブ（4-2a、#61）：変更の確かめ、変更前の記録、送る計画と元に戻す計画、削除を計画に入れない決まり
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareChanges, rollbackChanges, runPlan } from '../src/api/executor';
import {
  buildChangePlan,
  buildChangeRollbackPlan,
  changeProblems,
  makeChangeRecord,
  parseChangeRecord,
  type Change,
  type ChangeRecord,
} from '../src/core/changePlan';
import { irreversibleStop, ref, type ExecutionPlan } from '../src/core/execplan';
import { buildScript } from '../src/core/script';
import type { Json, JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-04T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const q = (sql: string): JsonObject => ({ database: 2, type: 'native', native: { query: sql } });

// 変える相手がそろったサイト（質問 10、ダッシュボード 20、コレクション 30、セグメント 40、権限）
const siteWith = () =>
  memApi(
    {
      objects: new Map<string, JsonObject>([
        ['/api/card/10', { id: 10, name: '注文の数', archived: false, dataset_query: q('select count(*) from orders'), description: null }],
        ['/api/dashboard/20', { id: 20, name: '販売', archived: false, description: '旧' }],
        ['/api/collection/30', { id: 30, name: '作業用', archived: false }],
      ]),
      lists: new Map([['/api/segment', [{ id: 40, name: '大口', table_id: 5, definition: {}, archived: false }]]]),
      graph: { revision: 3, groups: { '5': { '2': { data: { schemas: 'all', native: 'write' } } } } },
      collectionGraph: { revision: 1, groups: { '5': { root: 'read', '12': 'read' } } },
    },
    { nextId: 700 },
  );

const changes = (): Change[] => [
  { op: 'create', kind: 'collection', name: '移行の直し', body: { name: '移行の直し', color: '#509EE3' } },
  { op: 'create', kind: 'card', name: '注文の数（新）', body: { name: '注文の数（新）', display: 'table', visualization_settings: {}, collection_id: ref('change:0', 'id') as unknown as Json, dataset_query: q('select 1') } },
  { op: 'update', kind: 'card', id: 10, name: '注文の数', body: { dataset_query: q('select count(*) from orders_new'), description: '直した' } },
  { op: 'update', kind: 'segment', id: 40, name: '大口', body: { description: '5 個以上' } },
  { op: 'archive', kind: 'dashboard', id: 20, name: '販売' },
  { op: 'update', kind: 'permissions', name: '閲覧者の権限', groups: { '5': { '3': { data: { schemas: 'all', native: 'none' } } } } },
  { op: 'update', kind: 'collection-permissions', name: '閲覧者のコレクション', groups: { '5': { root: 'write' } } },
];

describe('変更の確かめ', () => {
  it('正しい変更には何も言わない', () => {
    expect(changeProblems(changes())).toEqual([]);
  });

  it('削除・対象外・ID の誤り・中身の誤り・参照の誤り・同じ相手への重なりを止める', () => {
    const bad = [
      { op: 'delete', kind: 'card', id: 1, name: 'a' },
      { op: 'update', kind: 'database', id: 1, name: 'b', body: { name: 'x' } },
      { op: 'create', kind: 'card', id: 3, name: 'c', body: { name: 'c' } },
      { op: 'update', kind: 'card', name: 'd', body: { name: 'd' } },
      { op: 'archive', kind: 'card', id: 5, name: 'e', body: { name: 'e' } },
      { op: 'update', kind: 'card', id: 6, name: 'f', body: {} },
      { op: 'update', kind: 'card', id: 7, name: 'g', body: { id: 8 } },
      { op: 'update', kind: 'card', id: 9, name: 'h', body: { archived: true } },
      { op: 'update', kind: 'card', id: 10, name: 'i', body: { collection_id: ref('change:12', 'id') } },
      { op: 'archive', kind: 'card', id: 10, name: 'j' },
      { op: 'update', kind: 'permissions', name: 'k', groups: {} },
    ] as unknown as Change[];
    const p = changeProblems(bad);
    expect(p).toEqual([
      '1 件目（a）：操作は追加（create）・変更（update）・アーカイブ（archive）だけです。削除はできません',
      '2 件目（b）：database は対象ではありません（第 1 回の対象は card・dashboard・collection・segment・metric）',
      '3 件目（c）：追加では ID を書きません（Metabase が振ります）',
      '4 件目（d）：変更・アーカイブには相手の ID が要ります',
      '5 件目（e）：アーカイブでは中身を書きません',
      '6 件目（f）：変える中身がありません',
      '7 件目（g）：中身に id を書けません',
      '8 件目（h）：アーカイブは中身（archived）ではなく、操作 archive で書いてください',
      '9 件目（i）：参照 change:12 は、前にある追加（create）を指していません',
      '10 件目（j）：同じ相手（質問:10）への変更が 2 つあります。1 つにまとめてください',
      '11 件目（k）：変える権限がありません',
    ]);
    expect(changeProblems([])).toEqual(['変更が 1 件もありません']);
  });
});

describe('変更前の記録', () => {
  it('変える項目の今の値、アーカイブ前の状態、権限の今の値（なかったものは null）を残す', async () => {
    const r = await prepareChanges(siteWith(), changes(), SITE.name, WHO, AT);
    expect(r).toMatchObject({ kind: 'metabase-change-record', version: 1, createdAt: AT.toISOString(), site: { name: SITE.name, uuid: 'site-uuid-1' }, executor: WHO });
    expect(r.changes.map((c) => c.before)).toEqual([
      undefined,
      undefined,
      { dataset_query: q('select count(*) from orders'), description: null },
      { description: null },
      { archived: false },
      { '5': { '3': null } },
      { '5': { root: 'read' } },
    ]);
    expect(parseChangeRecord(JSON.stringify(r))).toEqual(JSON.parse(JSON.stringify(r)));
    expect(() => parseChangeRecord('{"kind":"metabase-source-switch-backup"}')).toThrow('F-4 の変更の記録ではありません');
  });

  it('相手を読めない・もうアーカイブされているものは、記録を作らない', () => {
    const cur = new Map<string, JsonObject>([['/api/card/10', { id: 10, archived: true }]]);
    expect(() =>
      makeChangeRecord(
        [
          { op: 'archive', kind: 'card', id: 10, name: 'a' },
          { op: 'update', kind: 'dashboard', id: 99, name: 'b', body: { name: 'x' } },
        ],
        cur,
        SITE,
        WHO,
        AT,
      ),
    ).toThrow('この変更は送れません：1 件目（a）：質問 #10 はもうアーカイブされています／2 件目（b）：ダッシュボード #99 を読めませんでした');
  });
});

describe('送る計画と元に戻す計画', () => {
  it('削除を入れず、追加は作ったものとして記録し、変更・アーカイブ・権限は済んでいるかを確かめる', async () => {
    const r = await prepareChanges(siteWith(), changes(), SITE.name, WHO, AT);
    const plan = buildChangePlan(r);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(plan.purpose).toBe('change');
    expect(irreversibleStop(plan)).toBeNull();
    expect(plan.steps.map((s) => `${s.request!.method} ${s.request!.path.join('')}`)).toEqual([
      'POST /api/collection',
      'POST /api/card',
      'PUT /api/card/10',
      'PUT /api/segment/40',
      'PUT /api/dashboard/20',
      'GET /api/permissions/graph',
      'PUT /api/permissions/graph',
      'GET /api/collection/graph',
      'PUT /api/collection/graph',
    ]);
    expect(plan.steps[0]!.created).toEqual({ kind: 'collection', name: '移行の直し' });
    expect(plan.steps[0]!.doneIf).toBeUndefined(); // 名前が同じ別のものがありうるので、作るものは確かめない
    expect(plan.steps[1]!.skipIf).toEqual([{ on: { 'change:0': '移行の直し' }, message: '参照している追加（{failed}）ができなかったので、送りませんでした' }]);
    expect(plan.steps[3]!.request!.body).toEqual({ description: '5 個以上', revision_message: 'F-4 の変更' }); // セグメントは理由の文が要る
    expect(plan.steps[4]!.request!.body).toEqual({ archived: true });
    expect(plan.steps.filter((s) => s.request!.method === 'PUT').every((s) => s.doneIf)).toBe(true);
  });

  it('送ってから元に戻すと、元の定義に戻る。追加したものはアーカイブ、アーカイブしたものは戻す', async () => {
    const api = siteWith();
    const first = structuredClone({ objects: [...api.state.objects], lists: [...api.state.lists], graph: api.state.graph, cg: api.state.collectionGraph });
    const r = await prepareChanges(api, changes(), SITE.name, WHO, AT);
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok)).toBe(true);
    expect(log.created).toEqual([
      { kind: 'collection', id: 700, name: '移行の直し' },
      { kind: 'card', id: 701, name: '注文の数（新）' },
    ]);
    expect(api.state.objects.get('/api/card/701')).toMatchObject({ collection_id: 700 });
    expect(api.state.objects.get('/api/card/10')).toMatchObject({ description: '直した' });
    expect(api.state.objects.get('/api/dashboard/20')).toMatchObject({ archived: true });
    expect(api.state.graph.groups['5']).toEqual({ '2': { data: { schemas: 'all', native: 'write' } }, '3': { data: { schemas: 'all' } } });
    expect(api.state.collectionGraph!.groups['5']).toEqual({ root: 'write', '12': 'read' });

    const done = { ...r, results: log };
    // 同じ変更はもう一度送らない
    expect(() => buildChangePlan(r, [done])).toThrow('この変更は送れません：この変更は');
    const rp = buildChangeRollbackPlan(done, SITE);
    expect(rp.purpose).toBe('change-rollback');
    expect(irreversibleStop(rp)).toBeNull();
    const back = await rollbackChanges(api, done, opts, SITE.name);
    expect(back.items.every((i) => i.ok)).toBe(true);
    // 前と同じ（作ったものはアーカイブで残る。セグメントには理由の文が残る）
    expect(api.state.objects.get('/api/card/10')).toEqual(new Map(first.objects).get('/api/card/10'));
    expect(api.state.objects.get('/api/dashboard/20')).toEqual(new Map(first.objects).get('/api/dashboard/20'));
    expect(api.state.objects.get('/api/card/701')).toMatchObject({ archived: true });
    expect(api.state.objects.get('/api/collection/700')).toMatchObject({ archived: true });
    expect(api.state.lists.get('/api/segment')![0]).toMatchObject({ description: null });
    expect(api.state.graph.groups).toEqual(first.graph.groups);
    expect(api.state.collectionGraph!.groups).toEqual(first.cg!.groups);
    // 戻し終えたら、同じ変更をもう一度送れる
    expect(() => buildChangePlan(r, [{ ...done, rollback: back }])).not.toThrow();
  });

  it('もう一度送ると、変更・アーカイブ・権限は済んでいるので送らない（アーカイブしたダッシュボードは読めないので送り直す）', async () => {
    const api = siteWith();
    const r = await prepareChanges(api, changes().slice(2), SITE.name, WHO, AT);
    await executeChanges(api, r, opts);
    const calls = api.calls.length;
    const again = await runPlan(api, buildChangePlan(r), new Map(), opts);
    expect(again.items.every((i) => i.ok)).toBe(true);
    expect(again.items.filter((i) => !i.done).map((i) => i.kind)).toEqual(['ダッシュボード']);
    // v0.48.5 はアーカイブ済みのダッシュボードを読むと 404 なので、済んだかを確かめられず、同じものを送り直す
    expect(writes(api.calls.slice(calls))).toEqual(['PUT /api/dashboard/20']);
  });

  it('作れなかった追加を参照する変更は送らない。元に戻すときは、作れなかったものは飛ばす', async () => {
    const api = memApi({ objects: new Map() }, { fail: /^POST \/api\/collection$/ });
    const r = makeChangeRecord(changes().slice(0, 2), new Map(), SITE, WHO, AT);
    const log = await executeChanges(api, r, opts);
    expect(log.items.map((i) => [i.ok, i.error ?? ''])).toEqual([
      [false, '断られました'],
      [false, '参照している追加（移行の直し）ができなかったので、送りませんでした'],
    ]);
    expect(buildChangeRollbackPlan({ ...r, results: log }, SITE).steps).toEqual([]);
  });

  it('別のサイトの記録と、まだ送っていない記録では元に戻さない', () => {
    const r = makeChangeRecord(changes().slice(0, 1), new Map(), SITE, WHO, AT);
    expect(() => buildChangeRollbackPlan(r, SITE)).toThrow('まだ送っていない');
    expect(() => buildChangeRollbackPlan({ ...r, results: { items: [], runs: [] } }, { ...SITE, uuid: 'other' })).toThrow('別の Metabase です');
  });
});

describe('元に戻せない呼び出しを止める（4-2）', () => {
  const withDelete = (): ExecutionPlan => ({
    kind: 'metabase-execution-plan',
    version: 1,
    purpose: 'change',
    doneLabel: '変更',
    steps: [
      { key: 'a', phase: '変更', item: { kind: '質問', id: 1, name: 'a' }, request: { method: 'PUT', path: ['/api/card/1'], body: { name: 'x' } } },
      { key: 'b', phase: '変更', item: { kind: '質問', id: 2, name: 'b' }, request: { method: 'DELETE' as 'PUT', path: ['/api/card/2'] } },
    ],
    runAfter: { label: '', cards: [] },
  });

  it('削除が入った計画は、実行器も 1 件も送らず、スクリプトにも書き出さない', async () => {
    expect(irreversibleStop(withDelete())).toBe('この計画には元に戻せない呼び出し（DELETE b）が入っているので、送りません。外すときはアーカイブにしてください');
    const api = memApi({ objects: new Map([['/api/card/1', { id: 1 }]]) });
    await expect(runPlan(api, withDelete(), new Map(), opts)).rejects.toThrow('元に戻せない呼び出し');
    expect(api.calls).toEqual([]);
    expect(() => buildScript({ plan: withDelete(), site: { ...SITE, environment: '検証' }, createdAt: AT })).toThrow('スクリプトに書き出せません：この計画には元に戻せない呼び出し');
  });

  it('F-4 の記録も、スクリプトに書き出せる（記録を実行記録に入れる）', async () => {
    const r: ChangeRecord = await prepareChanges(siteWith(), changes(), SITE.name, WHO, AT);
    const text = buildScript({ plan: buildChangePlan(r), site: { ...SITE, environment: '検証' }, createdAt: AT, backup: r });
    expect(text).toContain('（変更（F-4））');
    expect(text).toContain('metabase-change-record');
  });
});
