// サイト内の複数の組を 1 つの計画にまとめる（F-1、R1・R2）。
// 販売（旧 2 → 新 5）と在庫（旧 3 → 新 6）の 2 組。ダッシュボード 9 は両方の組の質問を載せている

import { describe, expect, it } from 'vitest';
import { makeBackup, parseBackup, rollbackAdvice, type ExecutionLog } from '../src/core/backup';
import { buildRollbackPlan, buildSiteExecutionPlan } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { buildSitePlan, pairStops, sqlCardRefs, type SitePairInput } from '../src/core/sitePlan';
import { buildSwitchPlan } from '../src/core/switchPlan';
import type { Card, Dashboard, DatabaseMetadata, Field, JsonObject, PermissionGraph, Table } from '../src/core/types';

let nextId = 3000;
const fld = (name: string): Field => ({ id: nextId++, name, base_type: 'type/Integer' }) as Field;
const tbl = (name: string, fields: string[]): Table => ({ id: nextId++, schema: 'public', name, fields: fields.map(fld) }) as Table;
const md = (id: number, tables: Table[]): DatabaseMetadata => ({ id, name: `DB${id}`, engine: 'postgres', tables }) as DatabaseMetadata;
const fid = (t: Table, name: string) => t.fields.find((f) => f.name === name)!.id;

// 販売
const oOrders = tbl('orders', ['id', 'quantity', 'prefecture']);
// 旧にだけ説明がある列（新に移すメタデータ）
Object.assign(oOrders.fields[1]!, { description: '注文した数' });
const nOrders = tbl('orders', ['id', 'quantity', 'prefecture']);
// 在庫
const oStock = tbl('stock', ['id', 'city']);
const nStock = tbl('stock', ['id', 'city']);

const card = (id: number, db: number, query: JsonObject, extra: Partial<Card> = {}): Card =>
  ({ id, name: `Q${id}`, database_id: db, type: 'question', dataset_query: { database: db, ...query }, visualization_settings: {}, ...extra }) as Card;

const salesQ = card(10, 2, { type: 'query', query: { 'source-table': oOrders.id, aggregation: [['count']] } });
// 在庫の組の質問 20 を {{#20}} で参照する SQL
const salesSql = card(11, 2, {
  type: 'native',
  native: { query: 'SELECT count(*) FROM {{#20-stock}} s', 'template-tags': { '#20-stock': { id: 'x', name: '#20-stock', 'display-name': 'S', type: 'card', 'card-id': 20 } } },
});
const stockQ = card(20, 3, { type: 'query', query: { 'source-table': oStock.id, aggregation: [['count']] } });

const dashboard = {
  id: 9, name: '販売と在庫', tabs: [],
  parameters: [{ id: 'p', name: '絞り込み', type: 'string/=' }],
  dashcards: [
    { id: 1, card_id: 10, series: [], visualization_settings: {}, parameter_mappings: [{ parameter_id: 'p', card_id: 10, target: ['dimension', ['field', fid(oOrders, 'prefecture'), null]] }] },
    { id: 2, card_id: 20, series: [], visualization_settings: {}, parameter_mappings: [{ parameter_id: 'p', card_id: 20, target: ['dimension', ['field', fid(oStock, 'city'), null]] }] },
  ],
} as unknown as Dashboard;

// 営業チーム（3）は旧の 2 つを見られる。新にはまだ権限がない
const graph = {
  revision: 4,
  groups: { '3': { '2': { 'view-data': 'unrestricted', 'create-queries': 'query-builder' }, '3': { 'view-data': 'unrestricted', 'create-queries': 'query-builder' } } },
} as unknown as PermissionGraph;
const groups = [{ id: 3, name: '営業チーム', magic_group_type: null }];

const input = (which: 'sales' | 'stock', over: Partial<SitePairInput> = {}): SitePairInput =>
  which === 'sales'
    ? {
        oldDb: { id: 2, name: '旧1（販売）' }, newDb: { id: 5, name: '新1（販売）' },
        source: { md: md(2, [oOrders]), cards: [salesQ, salesSql], dashboards: [dashboard], graph, groups },
        newMd: md(5, [nOrders]), overrides: emptyOverrides(), excluded: new Set(), include: true, ...over,
      }
    : {
        oldDb: { id: 3, name: '旧2（在庫）' }, newDb: { id: 6, name: '新2（在庫）' },
        source: { md: md(3, [oStock]), cards: [stockQ], dashboards: [dashboard], graph, groups },
        newMd: md(6, [nStock]), overrides: emptyOverrides(), excluded: new Set(), include: true, ...over,
      };

const targets = (d: { after: { dashcards: JsonObject[] } }) => d.after.dashcards.map((dc) => (dc['parameter_mappings'] as JsonObject[])[0]!['target']);

describe('サイト内の全部の組を 1 つの計画にまとめる（R1）', () => {
  it('全部の組の質問・メタデータ・権限が 1 つの計画に入る', () => {
    const r = buildSitePlan([input('sales'), input('stock')]);
    expect(r.plan.stops).toEqual([]);
    expect(r.plan.pairs.map((p) => [p.oldDb.id, p.newDb.id, p.plan.cards.map((c) => c.card.id)])).toEqual([
      [2, 5, [10, 11]],
      [3, 6, [20]],
    ]);
    expect(r.plan.pairs[0]!.plan.meta.map((c) => [c.newId, c.after])).toEqual([[fid(nOrders, 'quantity'), { description: '注文した数' }]]);
    const ep = buildSiteExecutionPlan(r.plan);
    expect(ep.steps.filter((s) => s.phase === '列とテーブルのメタデータ').map((s) => s.key)).toEqual([`field:${fid(nOrders, 'quantity')}`]);
    // 質問は組をまたいでも依存の順（11 は {{#20}} で在庫の 20 を参照する）。20 を送れなければ 11 も送らない
    expect(ep.steps.filter((s) => s.phase === '質問').map((s) => s.key)).toEqual(['card:10', 'card:20', 'card:11']);
    expect(ep.steps.find((s) => s.key === 'card:11')!.skipIf).toEqual([
      { on: { 'card:20': '20' }, message: '元にしている質問 {failed} を書き換えられなかったので、送りませんでした' },
    ]);
    // 権限は 1 回でまとめて送る（営業チームの 新 5・新 6）
    const put = ep.steps.find((s) => s.key === 'permissions')!;
    expect(Object.keys(((put.request!.body as JsonObject)['groups'] as JsonObject)['3'] as JsonObject).sort()).toEqual(['5', '6']);
    expect(put.item!.name).toBe('1 グループ');
  });

  it('計画に入れる組を選べる。入れない組の質問は送らない', () => {
    const r = buildSitePlan([input('sales'), input('stock', { include: false })]);
    expect(r.plan.pairs.map((p) => p.oldDb.id)).toEqual([2]);
    const ep = buildSiteExecutionPlan(r.plan);
    expect(ep.steps.some((s) => s.key === 'card:20')).toBe(false);
  });

  it('組を 1 つも入れなければ、実行計画を作らない', () => {
    const r = buildSitePlan([input('sales', { include: false })]);
    expect(r.plan.stops).toEqual(['計画に入れる組がありません']);
    expect(() => buildSiteExecutionPlan(r.plan)).toThrow('この計画は実行できません');
  });
});

describe('複数の組の質問が載ったダッシュボード', () => {
  it('全部の組の対応を合わせて 1 回だけ送る（後の組が前の組の変更を上書きしない）', () => {
    const r = buildSitePlan([input('sales'), input('stock')]);
    expect(r.plan.dashboards).toHaveLength(1);
    expect(targets(r.plan.dashboards[0]!)).toEqual([
      ['dimension', ['field', fid(nOrders, 'prefecture'), null]],
      ['dimension', ['field', fid(nStock, 'city'), null]],
    ]);
    // 組ごとに作ると、在庫の組のダッシュボードは販売の割り当てを旧のまま持つ。それを後で送ると、販売の変更を上書きしてしまう
    const stockOnly = buildSwitchPlan(input('stock').source, md(6, [nStock]), emptyOverrides(), new Set()).plan.dashboards[0]!;
    expect(targets(stockOnly)[0]).toEqual(['dimension', ['field', fid(oOrders, 'prefecture'), null]]);
    // 実行計画でも 1 回だけ。どちらの組の質問を送れなくても、このダッシュボードは送らない
    const ep = buildSiteExecutionPlan(r.plan);
    const dash = ep.steps.filter((s) => s.phase === 'ダッシュボード');
    expect(dash.map((s) => s.key)).toEqual(['dashboard:9']);
    expect(Object.keys(dash[0]!.skipIf![0]!.on).sort()).toEqual(['card:10', 'card:20']);
    // 書き換える前の値は、組を当てる前のもの
    expect(r.plan.dashboards[0]!.before.dashcards).toEqual(dashboard.dashcards);
  });

  it('片方の組だけなら、その組の割り当てだけを書き換える', () => {
    const r = buildSitePlan([input('sales'), input('stock', { include: false })]);
    expect(targets(r.plan.dashboards[0]!)).toEqual([
      ['dimension', ['field', fid(nOrders, 'prefecture'), null]],
      ['dimension', ['field', fid(oStock, 'city'), null]],
    ]);
  });
});

describe('注意だけのダッシュボード', () => {
  it('書き換えるところがなく注意だけあるものは、画面には出すが送る計画には入れない', () => {
    // 新の orders に prefecture がないので、販売の割り当ては書き換えられない（注意だけ）。在庫の組は入れない
    const r = buildSitePlan([input('sales', { newMd: md(5, [tbl('orders', ['id', 'quantity'])]) }), input('stock', { include: false })]);
    expect(r.dashboards).toHaveLength(1);
    expect(r.dashboards[0]!.changed).toBe(0);
    expect(r.dashboards[0]!.warnings[0]).toContain('新データソースにない列があります');
    expect(r.plan.dashboards).toEqual([]);
  });
});

describe('組をまたぐ多重割り当て', () => {
  const db = (id: number) => ({ id, name: `DB${id}` });

  it('別の旧が同じ新を指すときは止めて知らせる', () => {
    const r = buildSitePlan([input('sales'), input('stock', { newDb: { id: 5, name: '新1（販売）' } })]);
    expect(r.plan.stops).toEqual(['新のデータソース 「新1（販売）」（5） に、旧の 「旧1（販売）」（2）と「旧2（在庫）」（3） を割り当てています。1 つの新には 1 つの旧だけを割り当ててください']);
    expect(() => buildSiteExecutionPlan(r.plan)).toThrow('この計画は実行できません');
  });

  it('同じ旧を 2 つの組に入れる、ある組の新が別の組の旧になる、旧と新が同じ、も止める', () => {
    expect(pairStops([{ oldDb: db(2), newDb: db(5) }, { oldDb: db(2), newDb: db(6) }])[0]).toContain('2 つ以上に割り当てています');
    expect(pairStops([{ oldDb: db(2), newDb: db(5) }, { oldDb: db(5), newDb: db(6) }])[0]).toContain('ある組では新、別の組では旧');
    expect(pairStops([{ oldDb: db(2), newDb: db(2) }])[0]).toContain('旧と新が同じ');
    expect(pairStops([{ oldDb: db(2), newDb: db(5) }, { oldDb: db(3), newDb: db(6) }])).toEqual([]);
    // 同じ理由は 1 回だけ（同じ DbRef を 2 つの組に渡したとき、複数の組の新が別の組の旧になるとき）
    const same = db(5);
    expect(pairStops([{ oldDb: db(2), newDb: same }, { oldDb: db(3), newDb: same }])).toHaveLength(1);
    expect(pairStops([{ oldDb: db(2), newDb: db(5) }, { oldDb: db(3), newDb: db(5) }, { oldDb: db(5), newDb: db(6) }]).filter((x) => x.includes('ある組では新'))).toHaveLength(1);
  });

  it('計画に入れない組は、割り当ての確かめに含めない', () => {
    const r = buildSitePlan([input('sales'), input('stock', { newDb: { id: 5, name: '新1（販売）' }, include: false })]);
    expect(r.plan.stops).toEqual([]);
  });
});

describe('別の組の質問を {{#}} で参照する SQL', () => {
  const sql11 = (r: ReturnType<typeof buildSitePlan>) => r.pairs[0]!.cards.find((c) => c.card.id === 11)!;

  it('{{#20}} の参照を拾う', () => {
    expect(sqlCardRefs(salesSql.dataset_query)).toEqual([20]);
    expect(sqlCardRefs(salesQ.dataset_query)).toEqual([]);
  });

  it('両方の組を入れるときは、そのまま送る', () => {
    expect(sql11(buildSitePlan([input('sales'), input('stock')])).status).toBe('ready');
  });

  it('参照先の組を入れないときは「SQL を確かめる」に出す（送る計画には残す）', () => {
    const r = buildSitePlan([input('sales'), input('stock', { include: false })]);
    const c = sql11(r);
    expect(c.status).toBe('sql-review');
    expect(c.reasons.at(-1)).toBe('SQL が、別の組（旧 旧2（在庫））の質問 20 を {{#}} で参照しています。その質問は今回書き換えないので、付け替えたあとに SQL が通るか確かめてください。なお Metabase 0.48 では、別のデータソースの質問を参照する SQL はもともと通りません（書き換える前から「参照された質問が見つからない」になり、付け替えのせいではありません）');
    expect(r.plan.pairs[0]!.plan.cards.find((x) => x.card.id === 11)!.status).toBe('sql-review');
  });

  it('参照先の組を入れても、参照先の質問を外したときは「SQL を確かめる」に出す', () => {
    expect(sql11(buildSitePlan([input('sales'), input('stock', { excluded: new Set([20]) })])).status).toBe('sql-review');
  });
});

describe('記録と元に戻す', () => {
  it('全部の組を 1 つの記録にし、元に戻すときも全部の組を戻す', () => {
    const r = buildSitePlan([input('sales'), input('stock')]);
    const b = parseBackup(JSON.stringify(makeBackup(r.plan, { name: 's', uuid: 'u', url: 'http://localhost:3000' }, { via: 'session', email: 'admin@example.com' }, new Date(0))));
    expect(b.pairs.map((p) => p.newDb.id)).toEqual([5, 6]);
    expect(b.dashboards.map((d) => d.id)).toEqual([9]);
    const keys = buildRollbackPlan(b, b.site).steps.map((s) => s.key);
    expect(keys.filter((k) => k.startsWith('card:')).sort()).toEqual(['card:10', 'card:11', 'card:20']);
    expect(keys.filter((k) => k.startsWith('dashboard:'))).toEqual(['dashboard:9']);
  });
});

describe('失敗したら「元に戻す」を強く促す（R2）', () => {
  const log = (x: Partial<ExecutionLog>): ExecutionLog => ({ items: [{ kind: '質問', id: 1, name: 'Q1', ok: true }], runs: [], ...x });

  it('1 件でも失敗があれば強く促す（自動では戻さない）', () => {
    const a = rollbackAdvice(log({ items: [{ kind: '質問', id: 1, name: 'Q1', ok: true }, { kind: '質問', id: 2, name: 'Q2', ok: false, error: 'x' }] }));
    expect(a?.level).toBe('strong');
    expect(a?.message).toContain('1 件を書き換えられませんでした');
    expect(a?.message).toContain('「元に戻す」');
  });

  it('途中で止めたときも強く促す', () => {
    expect(rollbackAdvice(log({ stopped: true }))?.level).toBe('strong');
  });

  it('みな送れて前後の結果が同じなら促さない。結果が違う質問があれば確かめるよう促す', () => {
    const row = (same: boolean) => ({ id: 1, name: 'Q1', before: null, after: null, same });
    expect(rollbackAdvice(log({ runs: [row(true)] }))).toBeNull();
    expect(rollbackAdvice(log({ runs: [row(false)] }))?.level).toBe('check');
  });
});
