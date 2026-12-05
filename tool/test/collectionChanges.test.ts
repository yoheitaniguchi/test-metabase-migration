// F-4 のコレクション（4-1e、#68）：直した構成の出力から、コレクションの変更（名前・説明・親の付け替え）・アーカイブ・追加を作って送り、元に戻す。
// 追加したコレクションは、負の id を書いて、質問・ダッシュボード（collection_id）や下のコレクション（location）から指せる
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { buildChangePlan, type ChangeRecord } from '../src/core/changePlan';
import { configChanges } from '../src/core/configChanges';
import { buildConfigExport, type ConfigExport, type RawConfig } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-05T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
// GET /api/collection/:id の形（親の ID・祖先の写しつき。出力には入らない）
const col = (id: number, name: string, location: string): JsonObject => {
  const parent = location.split('/').filter(Boolean).map(Number).at(-1) ?? null;
  return { id, name, location, parent_id: parent, effective_location: location, effective_ancestors: [], archived: false, description: null, slug: name, namespace: null, personal_owner_id: null, can_write: true, entity_id: `c${id}` };
};
const card = (id: number, name: string, collection: number | null): JsonObject => ({
  id,
  name,
  archived: false,
  collection_id: collection,
  display: 'table',
  visualization_settings: {},
  dataset_query: { database: 2, type: 'native', native: { query: `select ${id}` } },
});
const site = () =>
  memApi(
    {
      objects: new Map<string, JsonObject>([
        ['/api/collection/40', col(40, '販売', '/')],
        ['/api/collection/41', col(41, '月次', '/40/')],
        ['/api/collection/42', col(42, '在庫', '/')],
        ['/api/card/10', card(10, '注文の数', 40)],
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
    collections: objs.filter((o) => 'location' in o),
    cards: objs.filter((o) => o['display']),
    dashboards: [],
    segments: [],
    metrics: [],
    groups: [],
    permissionsGraph: { groups: {} },
    collectionGraph: { groups: {} },
  };
  return structuredClone(buildConfigExport(raw, SITE, AT));
};
const colOf = (x: ConfigExport, id: number) => x.collections.find((c) => c['id'] === id)!;
const at = (api: ReturnType<typeof site>, path: string) => api.state.objects.get(path)!;

describe('直した構成の出力から、コレクションの変更を作る', () => {
  it('出力の形は一覧と同じ（親の ID・祖先の写しは入れない）ので、読んだ 1 件と比べても変わっていないとみなす', () => {
    const x = exportOf(site());
    expect(Object.keys(colOf(x, 41))).not.toContain('parent_id');
    expect(Object.keys(colOf(x, 41))).not.toContain('effective_location');
    expect(colOf(x, 41)['location']).toBe('/40/');
  });

  it('名前・説明の変更と、親の付け替え（location の最後の ID を parent_id で送る）→ もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる', async () => {
    const api = site();
    const x = exportOf(api);
    Object.assign(colOf(x, 42), { name: '在庫（直した）', description: '移行で直した' });
    colOf(x, 41)['location'] = '/'; // 一番上へ
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes.map((c) => [c.op, 'id' in c ? c.id : null, 'body' in c ? c.body : null])).toEqual([
      ['update', 41, { parent_id: null }],
      ['update', 42, { name: '在庫（直した）', description: '移行で直した' }],
    ]);
    expect(r.changes.map((c) => ('before' in c ? c.before : null))).toEqual([{ parent_id: 40 }, { name: '在庫', description: null }]);
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(at(api, '/api/collection/41')['parent_id']).toBeNull();
    let n = api.calls.length;
    expect((await executeChanges(api, r, opts)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
    const done: ChangeRecord = { ...r, results: log };
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && !i.done)).toBe(true);
    expect(at(api, '/api/collection/41')['parent_id']).toBe(40);
    expect(at(api, '/api/collection/42')).toMatchObject({ name: '在庫', description: null });
    n = api.calls.length;
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
  });

  it('追加したコレクションを負の id で指し、その中へコレクション・質問を追加し、いまある質問を動かす。元に戻すと、動かした質問を戻し、作ったものをアーカイブする', async () => {
    const api = site();
    const x = exportOf(api);
    x.collections.push({ id: -1, name: '移行の作業用', location: '/40/' }, { id: -2, name: '作業用の下', description: '下', location: '/-1/' });
    x.cards.push({ name: '新しい質問', display: 'table', collection_id: -2, dataset_query: { database: 2, type: 'native', native: { query: 'select 2' } } });
    x.cards.find((c) => c['id'] === 10)!['collection_id'] = -1;
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes.map((c) => [c.op, c.kind, 'body' in c ? c.body : null])).toEqual([
      ['create', 'collection', { name: '移行の作業用', color: '#509EE3', parent_id: 40 }],
      ['create', 'collection', { name: '作業用の下', description: '下', color: '#509EE3', parent_id: { $ref: 'change:0', $path: ['id'] } }],
      ['update', 'card', { collection_id: { $ref: 'change:0', $path: ['id'] } }],
      ['create', 'card', expect.objectContaining({ collection_id: { $ref: 'change:1', $path: ['id'] } })],
    ]);
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok)).toBe(true);
    expect(log.created).toEqual([
      { kind: 'collection', id: 900, name: '移行の作業用' },
      { kind: 'collection', id: 901, name: '作業用の下' },
      { kind: 'card', id: 902, name: '新しい質問' },
    ]);
    expect(at(api, '/api/collection/901')['parent_id']).toBe(900);
    expect(at(api, '/api/card/10')['collection_id']).toBe(900);
    expect(at(api, '/api/card/902')['collection_id']).toBe(901);
    await rollbackChanges(api, { ...r, results: log }, opts, SITE.name);
    expect(at(api, '/api/card/10')['collection_id']).toBe(40);
    for (const id of [900, 901]) expect(at(api, `/api/collection/${id}`)['archived']).toBe(true);
    expect(at(api, '/api/card/902')['archived']).toBe(true);
  });

  it('アーカイブを送り、元に戻す。アーカイブしたコレクションは、もう一度送ると済んでいる', async () => {
    const api = site();
    const x = exportOf(api);
    colOf(x, 42)['archived'] = true;
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    const log = await executeChanges(api, r, opts);
    expect(at(api, '/api/collection/42')['archived']).toBe(true);
    expect((await executeChanges(api, r, opts)).items.every((i) => i.done)).toBe(true);
    await rollbackChanges(api, { ...r, results: log }, opts, SITE.name);
    expect(at(api, '/api/collection/42')['archived']).toBe(false);
  });

  it('location の形の誤り、知らない親、自分か自分の下への移動、知らない負の id、重なった負の id、名前のない追加を止める', () => {
    const api = site();
    const x = exportOf(api);
    colOf(x, 40)['location'] = '/41/'; // 自分の下へ
    colOf(x, 42)['location'] = '40'; // 形の誤り
    colOf(x, 41)['location'] = '/77/'; // 知らない親
    x.collections.push({ id: -1, name: 'a' }, { id: -1, name: 'b' }, { name: '' });
    x.cards.find((c) => c['id'] === 10)!['collection_id'] = -9;
    const live = { segments: new Map(), metrics: new Map(), collections: new Map([40, 41, 42].map((id) => [id, at(api, `/api/collection/${id}`)])), cards: new Map([[10, at(api, '/api/card/10')]]), dashboards: new Map() };
    const { problems } = configChanges(x, live, SITE);
    // 新しく作るもの（負の id）を先に見る
    expect(problems).toEqual([
      'コレクションの 5 件目：新しく作るコレクションの id -1 が 2 回あります',
      'コレクションの 1 件目：コレクション #40（販売）：自分か自分の下のコレクション（41）には動かせません',
      'コレクションの 2 件目：コレクション #41（月次）：親のコレクション 77 が、この出力にありません（新しく作るものは、負の id を書いて先に足してください）',
      'コレクションの 3 件目：コレクション #42（在庫）：location は "/" か "/1/2/" の形で書いてください',
      'コレクションの 6 件目：追加するコレクションに名前（name）がありません',
      '注文の数：collection_id の -9 は、新しく作るコレクションの id にありません（先に、負の id を書いたコレクションを足してください）',
    ]);
  });

  it('2 件以上を互いの下へ動かす輪を止める（PR #74 のレビュー）。小数・負の id（新しく作るもの以外）も止める', () => {
    const api = site();
    const live = { segments: new Map(), metrics: new Map(), collections: new Map([40, 41, 42].map((id) => [id, at(api, `/api/collection/${id}`)])), cards: new Map(), dashboards: new Map() };
    const x = exportOf(api);
    colOf(x, 40)['location'] = '/42/';
    colOf(x, 42)['location'] = '/40/';
    expect(configChanges(x, live, SITE).problems).toEqual([
      'コレクション #40（販売）：親の付け替えで、コレクションの輪（40 → 42 → 40）ができます。互いの下へは動かせません',
      'コレクション #42（在庫）：親の付け替えで、コレクションの輪（42 → 40 → 42）ができます。互いの下へは動かせません',
    ]);
    // 3 件の輪（41 は 40 の下。40 → 42 の下、42 → 41 の下）
    const y = exportOf(api);
    colOf(y, 40)['location'] = '/42/';
    colOf(y, 42)['location'] = '/40/41/';
    expect(configChanges(y, live, SITE).problems[0]).toContain('（40 → 42 → 41 → 40）');
    // 輪にならない付け替えは通る
    const z = exportOf(api);
    colOf(z, 41)['location'] = '/42/';
    colOf(z, 40)['location'] = '/42/';
    expect(configChanges(z, live, SITE).problems).toEqual([]);
    const w = exportOf(api);
    colOf(w, 42)['id'] = 42.5;
    w.collections.push({ id: -1.5, name: 'a' });
    expect(configChanges(w, live, SITE).problems.slice(0, 2)).toEqual([
      'コレクションの 3 件目（在庫）：ID（id）は整数で書いてください',
      'コレクションの 4 件目（a）：ID（id）は整数で書いてください',
    ]);
  });

  it('いまあるコレクションを、あとに足した新しいコレクション（負の id）の下へ動かせる（新しく作るものを先に作る。PR #74 のレビューの提案）', async () => {
    const api = site();
    const x = exportOf(api);
    colOf(x, 42)['location'] = '/-1/';
    x.collections.push({ id: -1, name: '作業用', location: '/40/' });
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes.map((c) => [c.op, 'id' in c ? c.id : null, 'body' in c ? c.body : null])).toEqual([
      ['create', null, { name: '作業用', color: '#509EE3', parent_id: 40 }],
      ['update', 42, { parent_id: { $ref: 'change:0', $path: ['id'] } }],
    ]);
    const log = await executeChanges(api, r, opts);
    expect(at(api, '/api/collection/42')['parent_id']).toBe(900);
    await rollbackChanges(api, { ...r, results: log }, opts, SITE.name);
    expect(at(api, '/api/collection/42')['parent_id']).toBeNull();
    expect(at(api, '/api/collection/900')['archived']).toBe(true);
  });

  it('送る計画は、コレクションを先に作り、参照で中へ作る（作れなければ、中へ作るものは送らない）', async () => {
    const api = site();
    const x = exportOf(api);
    x.collections.push({ id: -1, name: '作業用' });
    x.cards.push({ name: '中の質問', display: 'table', collection_id: -1, dataset_query: { database: 2, type: 'native', native: { query: 'select 3' } } });
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    const steps = buildChangePlan(r).steps;
    expect(steps.map((s) => s.request!.path[0])).toEqual(['/api/collection', '/api/card']);
    expect(steps[1]!.skipIf).toEqual([{ on: { 'change:0': '作業用' }, message: '参照している追加（{failed}）ができなかったので、送りませんでした' }]);
  });
});
