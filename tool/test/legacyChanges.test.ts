// F-4 のセグメント・メトリック（4-1f、#69）：直した構成の出力から、セグメント・メトリック（0.48 の旧形式）の変更・アーカイブ・追加を作って送り、元に戻す。
// 変更・アーカイブ・元に戻すには、理由の文（revision_message）を付ける（v0.48.5 は、ないと 400）
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { buildChangePlan, buildChangeRollbackPlan, type ChangeRecord } from '../src/core/changePlan';
import { configChanges } from '../src/core/configChanges';
import { buildConfigExport, type ConfigExport, type RawConfig } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-05T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const filter = (f: number) => ({ 'source-table': 10, filter: ['not-null', ['field', f, null]] });
// GET /api/segment/:id の形（一覧には、定義を文にした definition_description と、メトリックの database_id も入る）
const seg = (id: number, name: string): JsonObject => ({ id, name, table_id: 10, archived: false, description: null, caveats: null, definition: filter(74), entity_id: `s${id}`, creator_id: 1 });
const met = (id: number, name: string): JsonObject => ({ id, name, table_id: 10, archived: false, description: null, how_is_this_calculated: null, definition: { 'source-table': 10, aggregation: [['count']] }, entity_id: `m${id}` });
const site = () =>
  memApi(
    {
      lists: new Map<string, JsonObject[]>([
        ['/api/segment', [seg(20, '有効な顧客')]],
        ['/api/metric', [met(30, '顧客の数'), met(31, '古い数')]],
      ]),
    },
    { nextId: 900 },
  );
// 出力は一覧から作る（一覧にだけある項目つき）
const exportOf = (api: ReturnType<typeof site>): ConfigExport => {
  const listed = (k: string, extra: JsonObject) => (api.state.lists.get(k) ?? []).map((x) => ({ ...x, ...extra, definition_description: '定義の文', table: { id: 10, name: 'customers' } }));
  const raw: RawConfig = {
    version: 'v0.48.5',
    databases: [{ id: 2, name: '旧1' }],
    metadata: { '2': { id: 2, tables: [{ id: 10, name: 'customers', db_id: 2, fields: [{ id: 74, name: 'id' }] }] } as unknown as JsonObject },
    collections: [],
    cards: [],
    dashboards: [],
    segments: listed('/api/segment', {}),
    metrics: listed('/api/metric', { database_id: 2 }),
    groups: [],
    permissionsGraph: { groups: {} },
    collectionGraph: { groups: {} },
  };
  return structuredClone(buildConfigExport(raw, SITE, AT));
};
const one = (api: ReturnType<typeof site>, k: string, id: number) => api.state.lists.get(`/api/${k}`)!.find((x) => x['id'] === id)!;

describe('直した構成の出力から、セグメント・メトリックを変える', () => {
  it('出力の形から、一覧にだけある項目（definition_description・database_id・table）を除く', () => {
    const x = exportOf(site());
    expect(x.segments).toHaveLength(1);
    for (const k of ['definition_description', 'database_id', 'table']) expect(Object.keys(x.metrics[0]!)).not.toContain(k);
  });

  it('名前・定義の変更とアーカイブを送る（理由の文を付ける）→ もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる', async () => {
    const api = site();
    const x = exportOf(api);
    Object.assign(x.segments[0]!, { name: '有効な顧客（直した）', definition: filter(75) });
    x.metrics.find((m) => m['id'] === 31)!['archived'] = true;
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes.map((c) => [c.op, c.kind, 'id' in c ? c.id : null])).toEqual([
      ['update', 'segment', 20],
      ['archive', 'metric', 31],
    ]);
    expect(buildChangePlan(r).steps.map((s) => (s.request!.body as JsonObject)['revision_message'])).toEqual(['F-4 の変更', 'F-4 のアーカイブ']);
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(one(api, 'segment', 20)).toMatchObject({ name: '有効な顧客（直した）', definition: filter(75) });
    expect(one(api, 'metric', 31)['archived']).toBe(true);
    let n = api.calls.length;
    expect((await executeChanges(api, r, opts)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
    const done: ChangeRecord = { ...r, results: log };
    expect(buildChangeRollbackPlan(done, SITE).steps.map((s) => (s.request!.body as JsonObject)['revision_message'])).toEqual(['F-4 の変更を元に戻した', 'F-4 の変更を元に戻した']);
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && !i.done)).toBe(true);
    expect(one(api, 'segment', 20)).toMatchObject({ name: '有効な顧客', definition: filter(74) });
    expect(one(api, 'metric', 31)['archived']).toBe(false);
    n = api.calls.length;
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
  });

  it('追加は名前・テーブル・定義を送り、元に戻すとアーカイブする', async () => {
    const api = site();
    const x = exportOf(api);
    x.segments.push({ ...x.segments[0]!, id: null, name: '新しいセグメント', entity_id: 'copied' });
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes).toEqual([{ op: 'create', kind: 'segment', name: '新しいセグメント', body: { name: '新しいセグメント', description: null, caveats: null, definition: filter(74), table_id: 10 } }]);
    const log = await executeChanges(api, r, opts);
    expect(log.created).toEqual([{ kind: 'segment', id: 900, name: '新しいセグメント' }]);
    await rollbackChanges(api, { ...r, results: log }, opts, SITE.name);
    expect(one(api, 'segment', 900)).toMatchObject({ archived: true, revision_message: 'F-4 の変更を元に戻した' });
  });

  it('テーブルの付け替え、足りない追加、アーカイブ済みのものの変更、セグメントの how_is_this_calculated を止める', () => {
    const api = site();
    const x = exportOf(api);
    Object.assign(x.segments[0]!, { table_id: 11, how_is_this_calculated: '数える' });
    x.metrics.push({ name: '定義なし', table_id: 10 }, { name: 'テーブルなし', definition: {} }, { name: 'テーブル 0', table_id: 0, definition: {} });
    x.segments.push({ name: '計算の説明つき', table_id: 10, definition: {}, how_is_this_calculated: 'x' });
    x.metrics.find((m) => m['id'] === 30)!['name'] = 'x';
    const live = {
      collections: new Map(),
      cards: new Map(),
      dashboards: new Map(),
      segments: new Map([[20, one(api, 'segment', 20)]]),
      metrics: new Map([[30, { ...one(api, 'metric', 30), archived: true }]]),
    };
    expect(configChanges(x, live, SITE).problems).toEqual([
      'セグメントの 1 件目：セグメント #20（有効な顧客） の table_id・how_is_this_calculated は変えられません',
      'メトリックの 1 件目：メトリック #30（x）をサイトで読めません（アーカイブされたか、なくなった）',
      'メトリックの 3 件目（定義なし）：追加するメトリックに定義（definition）がありません',
      'メトリックの 4 件目（テーブルなし）：追加するメトリックにテーブル（table_id）がありません',
      'メトリックの 5 件目（テーブル 0）：追加するメトリックにテーブル（table_id）がありません',
    ]);
    // how_is_this_calculated はメトリックだけの項目なので、セグメントの追加では送らない
    expect(configChanges(x, live, SITE).changes.find((c) => c.name === '計算の説明つき')).toMatchObject({ body: { name: '計算の説明つき', table_id: 10, definition: {} } });
    expect(JSON.stringify(configChanges(x, live, SITE).changes)).not.toContain('how_is_this_calculated');
  });
});
