// F-4 のダッシュボード（4-1d、#67）：直した構成の出力から、区画・フィルター・タブを含むダッシュボードの変更を作って送り、元に戻す。
// 偽の Metabase（memApi）は v0.48.5 と同じく、ない ID の区画・タブを新しい ID で作り、アーカイブ済みのダッシュボードを読むと 404 を返す
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { buildChangePlan, dashboardHas, type ChangeRecord } from '../src/core/changePlan';
import { configChanges, editedIds } from '../src/core/configChanges';
import { buildConfigExport, type ConfigExport, type RawConfig } from '../src/core/configExport';
import { contains } from '../src/core/execplan';
import type { JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-05T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const q = (sql: string): JsonObject => ({ database: 2, type: 'native', native: { query: sql } });
const card = (id: number, name: string): JsonObject => ({ id, name, archived: false, collection_id: null, display: 'table', visualization_settings: {}, dataset_query: q(`select ${id}`) });
// 区画（GET の応答の形：載せた質問の写し card と、系列の質問の定義 series、Metabase が足す項目つき）
const dc = (id: number, cardId: number, tab: number, extra: JsonObject = {}): JsonObject => ({
  id,
  card_id: cardId,
  dashboard_tab_id: tab,
  dashboard_id: 30,
  row: 0,
  col: 0,
  size_x: 4,
  size_y: 4,
  parameter_mappings: [{ parameter_id: 'p1', card_id: cardId, target: ['dimension', ['field', 1, null]] }],
  visualization_settings: {},
  series: [],
  card: card(cardId, `質問 ${cardId}`),
  entity_id: `e${id}`,
  created_at: '2026-12-01T00:00:00Z',
  ...extra,
});
const dashboard = (): JsonObject => ({
  id: 30,
  name: '販売',
  archived: false,
  collection_id: null,
  description: null,
  parameters: [{ id: 'p1', name: '地域', slug: 'region', type: 'string/=' }],
  tabs: [
    { id: 1, name: '概要', position: 0, dashboard_id: 30 },
    { id: 2, name: '明細', position: 1, dashboard_id: 30 },
  ],
  dashcards: [dc(100, 10, 1, { series: [card(11, '質問 11')] }), dc(101, 11, 2, { row: 4 })],
});
const site = () =>
  memApi(
    {
      objects: new Map<string, JsonObject>([
        ['/api/card/10', card(10, '注文の数')],
        ['/api/card/11', card(11, '注文の額')],
        ['/api/card/12', card(12, '在庫の数')],
        ['/api/dashboard/30', dashboard()],
        ['/api/dashboard/31', { id: 31, name: '在庫', archived: false, collection_id: null, parameters: [], tabs: [], dashcards: [] }],
      ]),
    },
    { nextId: 900 },
  );
const exportOf = (api: ReturnType<typeof site>): ConfigExport => {
  const objs = [...api.state.objects.values()];
  const raw: RawConfig = {
    version: 'v0.48.5',
    databases: [{ id: 2, name: '旧1' }],
    metadata: {},
    collections: [],
    cards: objs.filter((o) => o['display']),
    dashboards: objs.filter((o) => o['dashcards']),
    segments: [],
    metrics: [],
    groups: [],
    permissionsGraph: { groups: {} },
    collectionGraph: { groups: {} },
  };
  return structuredClone(buildConfigExport(raw, SITE, AT));
};
const dashOf = (x: ConfigExport, id: number) => x.dashboards.find((d) => d['id'] === id)!;
const cardsOf = (d: JsonObject) => d['dashcards'] as JsonObject[];
// 区画を ID によらず比べる形（質問・タブの名前・位置・つなぎ）
const shape = (d: JsonObject) => {
  const tabs = new Map(((d['tabs'] as JsonObject[]) ?? []).map((t) => [t['id'], t['name']]));
  return {
    tabs: ((d['tabs'] as JsonObject[]) ?? []).map((t) => t['name']),
    dashcards: cardsOf(d)
      .map((x) => ({ card: x['card_id'], tab: tabs.get(x['dashboard_tab_id']) ?? null, row: x['row'], maps: x['parameter_mappings'], series: ((x['series'] as JsonObject[]) ?? []).map((s) => s['id']) }))
      .sort((a, b) => Number(a.card) - Number(b.card)),
    parameters: d['parameters'],
  };
};

// 質問 10 の区画を質問 12 に差し替えてフィルターをつなぎ直し、「明細」タブとその区画を消し、新しいタブ「在庫」に区画を足し、フィルターの名前を変える
const edit = (x: ConfigExport) => {
  const d = dashOf(x, 30);
  d['parameters'] = [{ id: 'p1', name: '地域（販売）', slug: 'region', type: 'string/=' }];
  d['tabs'] = [{ ...(d['tabs'] as JsonObject[])[0]!, name: '概要' }, { id: -1, name: '在庫' }];
  const first = cardsOf(d)[0]!;
  d['dashcards'] = [
    { ...first, card_id: 12, parameter_mappings: [{ parameter_id: 'p1', card_id: 12, target: ['dimension', ['field', 1, null]] }] },
    { card_id: 11, dashboard_tab_id: -1, row: 0, col: 0, size_x: 6, size_y: 3, parameter_mappings: [], visualization_settings: {}, series: [] },
  ];
};

describe('直した構成の出力から、ダッシュボードの変更を作る', () => {
  it('区画・フィルター・タブの変更は、区画とタブを一緒に送る形にする（新しいものには負の ID、系列は質問の ID だけ）', async () => {
    const api = site();
    const x = exportOf(api);
    edit(x);
    expect(editedIds(x, 'dashboards')).toEqual([30]);
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes).toHaveLength(1);
    const c = r.changes[0]!;
    expect(c).toMatchObject({ op: 'update', kind: 'dashboard', id: 30, name: '販売' });
    const body = (c as { body: JsonObject }).body;
    expect(Object.keys(body).sort()).toEqual(['dashcards', 'parameters', 'tabs']);
    expect(body['tabs']).toEqual([
      { id: 1, name: '概要' },
      { id: -1, name: '在庫' },
    ]);
    // 質問を差し替えた区画は、新しい区画として作り直す（v0.48.5 は、いまある区画の card_id を変えない）
    expect(cardsOf(body).map((d) => [d['id'], d['card_id'], d['dashboard_tab_id'], d['series']])).toEqual([
      [-1, 12, 1, [{ id: 11 }]],
      [-2, 11, -1, []],
    ]);
    // 送る前の記録も同じ形（載せた質問の定義そのものは残さない）
    const before = (c as { before: JsonObject }).before;
    expect(before['tabs']).toEqual([
      { id: 1, name: '概要' },
      { id: 2, name: '明細' },
    ]);
    expect(cardsOf(before).map((d) => [d['id'], d['series'], 'card' in d, 'entity_id' in d])).toEqual([
      [100, [{ id: 11 }], false, false],
      [101, [], false, false],
    ]);
  });

  it('送る → もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる（区画の ID が振り直されても中身で確かめる）', async () => {
    const api = site();
    const orig = shape(dashboard());
    const x = exportOf(api);
    edit(x);
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok && !i.done)).toBe(true);
    const sent = api.state.objects.get('/api/dashboard/30')!;
    expect(shape(sent)).toEqual({
      tabs: ['概要', '在庫'],
      dashcards: [
        { card: 11, tab: '在庫', row: 0, maps: [], series: [] },
        { card: 12, tab: '概要', row: 0, maps: [{ parameter_id: 'p1', card_id: 12, target: ['dimension', ['field', 1, null]] }], series: [11] },
      ],
      parameters: [{ id: 'p1', name: '地域（販売）', slug: 'region', type: 'string/=' }],
    });
    expect(cardsOf(sent).map((d) => d['id'])).toEqual([901, 902]);

    let n = api.calls.length;
    const again = await executeChanges(api, r, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);

    const done: ChangeRecord = { ...r, results: log };
    const back = await rollbackChanges(api, done, opts, SITE.name);
    expect(back.items.every((i) => i.ok && !i.done)).toBe(true);
    const restored = api.state.objects.get('/api/dashboard/30')!;
    expect(shape(restored)).toEqual(orig);
    // 消した「明細」タブと区画は、別の ID で作り直される
    expect((restored['tabs'] as JsonObject[]).map((t) => t['id'])).not.toContain(2);

    n = api.calls.length;
    const back2 = await rollbackChanges(api, done, opts, SITE.name);
    expect(back2.items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
  });

  it('名前だけの変更・アーカイブ・追加（区画なし）を作り、アーカイブしたダッシュボードは読めないので止める', async () => {
    const api = site();
    const x = exportOf(api);
    dashOf(x, 30)['name'] = '販売（直した）';
    dashOf(x, 31)['archived'] = true;
    x.dashboards.push({ name: '新しいダッシュボード', description: 'F-4 で追加', dashcards: [], tabs: [], entity_id: 'copied' });
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes.map((c) => [c.op, 'id' in c ? c.id : null, 'body' in c ? c.body : null])).toEqual([
      ['update', 30, { name: '販売（直した）' }],
      ['archive', 31, null],
      ['create', null, { name: '新しいダッシュボード', description: 'F-4 で追加' }],
    ]);
    await executeChanges(api, r, opts);
    // アーカイブしたあとに、同じ出力から別の変更を作ろうとすると、読めない（404）ので止める
    const y = exportOf(site());
    dashOf(y, 31)['description'] = '直した';
    await expect(prepareConfigChanges(api, JSON.stringify(y), SITE.name, WHO, AT)).rejects.toThrow('ダッシュボード #31（在庫）をサイトで読めません');
  });

  it('ない区画・タブの ID、タブにない dashboard_tab_id、重なり、区画のある追加を止める', () => {
    const api = site();
    const x = exportOf(api);
    const d = dashOf(x, 30);
    d['tabs'] = [...(d['tabs'] as JsonObject[]), { id: 9, name: '写した' }, { id: -1, name: '' }];
    d['dashcards'] = [...cardsOf(d), { ...cardsOf(d)[0]!, id: 555 }, { ...cardsOf(d)[1]!, id: -2, dashboard_tab_id: -7 }, { ...cardsOf(d)[1]! }];
    x.dashboards.push({ name: '新しい', dashcards: [{ card_id: 10 }] });
    const live = { segments: new Map(), metrics: new Map(), collections: new Map(), cards: new Map(), dashboards: new Map([[30, api.state.objects.get('/api/dashboard/30')!]]) };
    const { problems, changes } = configChanges(x, live, SITE);
    expect(changes).toEqual([]);
    const at = 'ダッシュボードの 1 件目：ダッシュボード #30（販売）：';
    expect(problems).toEqual([
      `${at}タブ 9 はいまありません。新しく足すときは id を消すか、負の数にしてください`,
      `${at}区画 555 はいまありません。新しく足すときは id を消すか、負の数にしてください`,
      `${at}区画 101 が 2 回あります`,
      `${at}タブの 4 件目に名前（name）がありません`,
      `${at}区画の 4 件目の dashboard_tab_id（-7）が、タブ（tabs）にありません。新しいタブに載せるときは、タブに負の id を書いて、それを指してください`,
      'ダッシュボードの 3 件目（新しい）：追加するダッシュボードには区画（dashcards）とタブ（tabs）を書けません。追加して出力し直してから足してください',
    ]);
  });
});

describe('PR #73 のレビューの提案', () => {
  it('区画・タブが配列でない・オブジェクトでない要素があれば、空として扱わずに止める。id 0 も止める', () => {
    const api = site();
    const live = { segments: new Map(), metrics: new Map(), collections: new Map(), cards: new Map(), dashboards: new Map([[30, api.state.objects.get('/api/dashboard/30')!]]) };
    const x = exportOf(api);
    dashOf(x, 30)['dashcards'] = [null];
    dashOf(x, 30)['tabs'] = 'bad';
    expect(configChanges(x, live, SITE).problems).toEqual(['ダッシュボードの 1 件目：ダッシュボード #30（販売）：dashcards・tabs は、オブジェクトの配列で書いてください（外すときは要素を消す。全部外すときは []）']);
    const y = exportOf(api);
    (dashOf(y, 30)['tabs'] as JsonObject[])[1]!['id'] = 0;
    expect(configChanges(y, live, SITE).problems[0]).toContain('タブ 0 はいまありません');
    const z = exportOf(api);
    z.dashboards.push({ name: '新しい', tabs: 'bad' });
    expect(configChanges(z, live, SITE).problems[0]).toContain('区画（dashcards）とタブ（tabs）を書けません');
  });
});

describe('ダッシュボードの「済んでいるか」の確かめ', () => {
  const body = { dashcards: [{ id: 100, card_id: 12, dashboard_tab_id: 1, row: 0, visualization_settings: { 'card.title': 'A' }, series: [{ id: 11 }] }], tabs: [{ id: 1, name: '概要' }] };
  const live = { tabs: [{ id: 1, name: '概要', position: 0, entity_id: 'x' }], dashcards: [{ ...body.dashcards[0]!, series: [card(11, 's')], card: card(12, 'c'), entity_id: 'e' }] };
  const ok = (actual: JsonObject, b: JsonObject = body) => contains(actual, dashboardHas(b), { loose: 1 });

  it('区画に Metabase が足す項目（載せた質問の写し・系列の定義など）は見ない', () => {
    expect(ok(live)).toBe(true);
  });

  it('区画を別のタブに移した・表示の設定を消した・系列を変えた・タブの並びを変えたことは見分ける', () => {
    const one = live.dashcards[0]!;
    expect(ok({ ...live, dashcards: [{ ...one, dashboard_tab_id: 2 }] })).toBe(false);
    expect(ok({ ...live, dashcards: [{ ...one, visualization_settings: { 'card.title': 'A', extra: 1 } }] })).toBe(false);
    expect(ok({ ...live, dashcards: [{ ...one, series: [] }] })).toBe(false);
    const two = { tabs: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], dashcards: [] };
    expect(ok({ tabs: [{ id: 2, name: 'B', position: 0 }, { id: 1, name: 'A', position: 1 }], dashcards: [] }, two)).toBe(false);
    expect(ok({ tabs: [{ id: 1, name: 'A', position: 0 }, { id: 2, name: 'B', position: 1 }], dashcards: [] }, two)).toBe(true);
  });

  it('送る計画のダッシュボードの確かめは、新しい区画・タブ（負の ID）の ID を見ない', () => {
    const r = {
      kind: 'metabase-change-record',
      version: 1,
      createdAt: AT.toISOString(),
      site: SITE,
      executor: WHO,
      planId: 'x',
      changes: [{ op: 'update', kind: 'dashboard', id: 30, name: '販売', body: { dashcards: [{ id: -1, card_id: 10, dashboard_tab_id: -1, series: [] }], tabs: [{ id: -1, name: '新' }] }, before: {} }],
    } as ChangeRecord;
    const has = buildChangePlan(r).steps[0]!.doneIf!.has as JsonObject;
    expect(has['tabs']).toEqual({ $set: [{ $part: { name: '新', position: 0 } }] });
    expect(has['dashcards']).toEqual({ $set: [{ $part: { card_id: 10, series: [] } }] });
  });
});
