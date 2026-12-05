import { describe, expect, it } from 'vitest';
import { comparable, diffConfigs, diffTable, scopeConfig } from '../src/core/configCompare';
import type { ConfigExport } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';

// 同じ中身で、サーバーが振る ID だけが違う 2 サイトの構成を作る。o は ID のずらし幅
function site(o: number, edit: (c: ConfigExport) => void = () => {}): ConfigExport {
  const db = (n: number) => n + o; // データソース
  const t = (n: number) => n + o * 10; // テーブル
  const f = (n: number) => n + o * 100; // 列
  const c = (n: number) => n + o * 1000; // 質問
  const field = (n: number, opt: JsonObject | null = null) => ['field', f(n), opt];
  const cfg: ConfigExport = {
    kind: 'metabase-config-export',
    version: 1,
    exportedAt: '2026-12-03T00:00:00.000Z',
    site: { name: `site-${o}`, url: `http://site-${o}.example.com`, uuid: null } as never,
    metabaseVersion: 'v0.48.5',
    notes: [],
    fingerprints: { collections: {}, cards: {}, dashboards: {}, segments: {}, metrics: {}, permissions: { data: {}, collections: {} } },
    databases: [
      { id: db(1), name: '旧1', engine: 'postgres', details: { host: 'old', dbname: 'o' }, metadata_sync_schedule: `0 ${o} * * * ? *`, cache_field_values_schedule: `0 0 ${o} * * ? *` },
      { id: db(2), name: '新1', engine: 'postgres', details: { host: 'new', dbname: 'n' } },
      { id: db(3), name: 'ほか', engine: 'h2', details: {} },
    ],
    tables: [
      {
        id: t(1), db_id: db(1), schema: 'public', name: 'orders', entity_id: `e-${o}`,
        fields: [
          { id: f(1), name: 'id', table_id: t(1) },
          { id: f(2), name: 'customer_id', table_id: t(1), semantic_type: 'type/FK', fk_target_field_id: f(3) },
        ],
      },
      { id: t(2), db_id: db(1), schema: 'public', name: 'customers', fields: [{ id: f(3), name: 'id', table_id: t(2) }, { id: f(4), name: 'pref', table_id: t(2) }] },
      { id: t(3), db_id: db(3), schema: 'public', name: 'x', fields: [] },
    ],
    collections: [{ id: 7 + o, name: '営業', location: `/${5 + o}/` }],
    cards: [
      {
        id: c(1), name: '[比べる] 都道府県ごと', database_id: db(1), table_id: t(1), collection_id: null,
        dataset_query: { database: db(1), type: 'query', query: { 'source-table': t(1), aggregation: [['count']], breakout: [field(4, { 'source-field': f(2) })], filter: ['segment', 50 + o] } },
        result_metadata: [{ id: f(4), name: 'pref', field_ref: field(4, { 'source-field': f(2) }) }],
        visualization_settings: { column_settings: { [JSON.stringify(['ref', field(4)])]: { column_title: '都道府県' } } },
      },
      {
        id: c(2), name: '[比べる] SQL', database_id: db(1),
        dataset_query: { database: db(1), type: 'native', native: { query: `SELECT * FROM {{#${c(1)}-todofuken}}`, 'template-tags': { [`#${c(1)}-todofuken`]: { id: 'u', name: `#${c(1)}-todofuken`, 'display-name': `#${c(1)}-todofuken`, type: 'card', 'card-id': c(1) } } } },
      },
      { id: c(3), name: '[比べる] 質問の上の質問', database_id: db(1), dataset_query: { database: db(1), type: 'query', query: { 'source-table': `card__${c(1)}` } } },
      { id: c(4), name: '関係ない質問', database_id: db(3), dataset_query: { database: db(3), type: 'query', query: { 'source-table': t(3) } } },
    ],
    dashboards: [
      {
        id: 9 + o, name: '[比べる] ダッシュボード', collection_id: 7 + o,
        // 区画の並びと ID はサイトで違うことがある
        dashcards: (o === 0 ? [0, 1] : [1, 0]).map((i) => ({ id: 100 + i + o, card_id: c(i + 1), row: 0, col: i * 8, series: i === 0 ? [c(3)] : [], parameter_mappings: [{ parameter_id: 'p', card_id: c(i + 1), target: ['dimension', field(4)] }] })),
      },
    ],
    segments: [{ id: 50 + o, name: '[比べる] 大口', table_id: t(1), definition: { 'source-table': t(1), filter: ['>=', field(1), 5] } }],
    metrics: [{ id: 60 + o, name: '[比べる] 件数', table_id: t(1), definition: { 'source-table': t(1), aggregation: [['count']] } }],
    permissions: {
      format: 'v0.48',
      groups: [{ id: 1, name: 'All Users' }, { id: 20 + o, name: '[比べる] 営業' }],
      data: {
        '1': { [String(db(1))]: { data: { schemas: 'all' } }, [String(db(3))]: { data: { schemas: 'all' } } },
        [String(20 + o)]: { [String(db(1))]: { data: { schemas: { public: { [String(t(1))]: 'all', [String(t(2))]: 'none' } } } } },
      },
      collections: { [String(20 + o)]: { root: 'read', [String(7 + o)]: 'write' } },
    },
    names: {
      databases: { [db(1)]: '旧1', [db(2)]: '新1', [db(3)]: 'ほか' },
      tables: { [t(1)]: '旧1/public.orders', [t(2)]: '旧1/public.customers', [t(3)]: 'ほか/public.x' },
      fields: { [f(1)]: '旧1/public.orders.id', [f(2)]: '旧1/public.orders.customer_id', [f(3)]: '旧1/public.customers.id', [f(4)]: '旧1/public.customers.pref' },
      collections: { [5 + o]: '親', [7 + o]: '営業' },
      cards: { [c(1)]: '[比べる] 都道府県ごと', [c(2)]: '[比べる] SQL', [c(3)]: '[比べる] 質問の上の質問', [c(4)]: '関係ない質問' },
      dashboards: { [9 + o]: '[比べる] ダッシュボード' },
      segments: { [50 + o]: '[比べる] 大口' },
      metrics: { [60 + o]: '[比べる] 件数' },
      groups: { '1': 'All Users', [20 + o]: '[比べる] 営業' },
    },
    excluded: { collections: 0, cards: 0, dashboards: 0, reason: '' },
  };
  edit(cfg);
  return cfg;
}

const SCOPE = { databases: ['旧1', '新1'], prefix: '[比べる]' };

describe('comparable：ID を名前に置き換える', () => {
  const a = comparable(site(0));

  it('ID だけが違う 2 サイトは、違いがない（区画の並び・同期の時刻・entity_id も違いにしない）', () => {
    expect(diffConfigs(a, comparable(site(3)))).toEqual([]);
  });

  it('一覧は名前で引け、ID は「種類:名前」になる', () => {
    const card = a.cards['[比べる] 都道府県ごと'] as JsonObject;
    expect(card['id']).toBeUndefined();
    expect(card['database_id']).toBe('databases:旧1');
    const q = (card['dataset_query'] as JsonObject)['query'] as JsonObject;
    expect(q['source-table']).toBe('tables:旧1/public.orders');
    expect(q['breakout']).toEqual([['field', 'fields:旧1/public.customers.pref', { 'source-field': 'fields:旧1/public.orders.customer_id' }]]);
    expect(q['filter']).toEqual(['segment', 'segments:[比べる] 大口 @ 旧1/public.orders']);
    expect((card['result_metadata'] as JsonObject[])[0]!['id']).toBe('fields:旧1/public.customers.pref');
    expect(Object.keys((card['visualization_settings'] as JsonObject)['column_settings'] as JsonObject)).toEqual([JSON.stringify(['ref', ['field', 'fields:旧1/public.customers.pref', null]])]);
  });

  it('{{#N}} の参照・template-tags・card__N を質問の名前にする', () => {
    const native = ((a.cards['[比べる] SQL'] as JsonObject)['dataset_query'] as JsonObject)['native'] as JsonObject;
    expect(native['query']).toBe('SELECT * FROM {{#cards:[比べる] 都道府県ごと-todofuken}}');
    const tags = native['template-tags'] as JsonObject;
    expect(Object.keys(tags)).toEqual(['#cards:[比べる] 都道府県ごと-todofuken']);
    expect(tags['#cards:[比べる] 都道府県ごと-todofuken']).toMatchObject({ name: '#cards:[比べる] 都道府県ごと-todofuken', 'card-id': 'cards:[比べる] 都道府県ごと' });
    const q = ((a.cards['[比べる] 質問の上の質問'] as JsonObject)['dataset_query'] as JsonObject)['query'] as JsonObject;
    expect(q['source-table']).toBe('card__cards:[比べる] 都道府県ごと');
  });

  it('テーブルの列は名前で引け、外部キーの先も名前になる', () => {
    const fields = (a.tables['旧1/public.orders'] as JsonObject)['fields'] as JsonObject;
    expect(Object.keys(fields)).toEqual(['id', 'customer_id']);
    expect((fields['customer_id'] as JsonObject)['fk_target_field_id']).toBe('fields:旧1/public.customers.id');
    expect((a.tables['旧1/public.orders'] as JsonObject)['entity_id']).toBeUndefined();
  });

  it('同期の時刻（サイトごとに乱数で決まる）は比べない', () => {
    expect(a.databases['旧1']).not.toHaveProperty('metadata_sync_schedule');
    expect(a.databases['旧1']).not.toHaveProperty('cache_field_values_schedule');
    expect((a.databases['旧1'] as JsonObject)['details']).toEqual({ host: 'old', dbname: 'o' });
  });

  it('ダッシュボードの区画は置いた場所の順に並べ、series・パラメーターの先も名前になる', () => {
    const dcs = (a.dashboards['[比べる] ダッシュボード'] as JsonObject)['dashcards'] as JsonObject[];
    expect(dcs.map((d) => d['card_id'])).toEqual(['cards:[比べる] 都道府県ごと', 'cards:[比べる] SQL']);
    expect(dcs[0]!['series']).toEqual(['cards:[比べる] 質問の上の質問']);
    expect((dcs[0]!['parameter_mappings'] as JsonObject[])[0]!['target']).toEqual(['dimension', ['field', 'fields:旧1/public.customers.pref', null]]);
  });

  it('権限は グループ → データソース → スキーマ → テーブル を名前にする。コレクションの location も名前にする', () => {
    expect(a.permissions.data['groups:[比べる] 営業']).toEqual({ 'databases:旧1': { data: { schemas: { public: { 'tables:旧1/public.orders': 'all', 'tables:旧1/public.customers': 'none' } } } } });
    expect(a.permissions.collections['groups:[比べる] 営業']).toEqual({ root: 'read', 'collections:営業': 'write' });
    expect((a.collections['営業'] as JsonObject)['location']).toBe('/collections:親/');
  });

  it('出力にない ID は番号のまま残し、違いとして見えるようにする', () => {
    const c = comparable(site(0, (x) => ((x.cards[0]!['table_id'] as number) = 999)));
    expect((c.cards['[比べる] 都道府県ごと'] as JsonObject)['table_id']).toBe('tables:?999');
  });

  it('列の参照の新しい形 ["field", {…}, N] と fk-field-id も置き換える（remap.ts と同じ範囲）', () => {
    const c = comparable(site(0, (x) => {
      x.segments[0]!['definition'] = { 'source-table': x.tables[0]!['id'] as number, filter: ['=', ['field', { 'base-type': 'type/Integer' }, 1], 5], 'fk-field-id': 2 };
    }));
    expect((c.segments['[比べる] 大口 @ 旧1/public.orders'] as JsonObject)['definition']).toEqual({
      'source-table': 'tables:旧1/public.orders',
      filter: ['=', ['field', { 'base-type': 'type/Integer' }, 'fields:旧1/public.orders.id'], 5],
      'fk-field-id': 'fields:旧1/public.orders.customer_id',
    });
  });

  it('#N で始まる名前を質問の参照に置き換えるのは、SQL の template-tags の中だけ', () => {
    const c = comparable(site(0, (x) => {
      x.cards[3]!['name'] = '#1 関係ない質問';
      x.names.cards['4'] = '#1 関係ない質問';
      x.tables[2]!['display_name'] = '#1 x';
    }));
    expect((c.cards['#1 関係ない質問'] as JsonObject)['name']).toBe('#1 関係ない質問');
    expect((c.tables['ほか/public.x'] as JsonObject)['display_name']).toBe('#1 x');
  });

  it('同じ名前のものは「名前 (2)」にして、両方を比べる', () => {
    const c = comparable(site(0, (x) => {
      x.metrics.push({ ...x.metrics[0]!, id: 61 });
      x.names.metrics['61'] = '[比べる] 件数';
    }));
    expect(Object.keys(c.metrics)).toEqual(['[比べる] 件数 @ 旧1/public.orders', '[比べる] 件数 @ 旧1/public.orders (2)']);
  });
});

describe('diffConfigs：違いを見つける', () => {
  const a = comparable(site(0));

  it('質問の先のデータソースが違えば、その項目を挙げる', () => {
    const b = comparable(site(3, (x) => {
      const card = x.cards[0]!;
      card['database_id'] = 5; // 新1
      (card['dataset_query'] as JsonObject)['database'] = 5;
    }));
    expect(diffConfigs(a, b)).toEqual([
      { path: 'cards["[比べる] 都道府県ごと"].database_id', a: 'databases:旧1', b: 'databases:新1' },
      { path: 'cards["[比べる] 都道府県ごと"].dataset_query.database', a: 'databases:旧1', b: 'databases:新1' },
    ]);
  });

  it('旧と新のテーブルに同じ名前のセグメントがあっても、質問がどちらを使っているかの違いを挙げる', () => {
    // 付け替えのあと：旧のテーブルのセグメントを残したまま、新のテーブルに同じ名前で作り直した状態
    const after = (o: number, useNew: boolean) =>
      site(o, (x) => {
        x.tables.push({ id: 90 + o, db_id: 2 + o, schema: 'public', name: 'orders', fields: [] });
        x.names.tables[String(90 + o)] = '新1/public.orders';
        x.segments.push({ id: 70 + o, name: '[比べる] 大口', table_id: 90 + o, definition: { 'source-table': 90 + o } });
        x.names.segments[String(70 + o)] = '[比べる] 大口';
        if (useNew) (((x.cards[0]!['dataset_query'] as JsonObject)['query'] as JsonObject)['filter'] as unknown[])[1] = 70 + o;
      });
    const n = comparable(after(0, true));
    expect(Object.keys(n.segments)).toEqual(['[比べる] 大口 @ 旧1/public.orders', '[比べる] 大口 @ 新1/public.orders']);
    expect(diffConfigs(n, comparable(after(3, true)))).toEqual([]);
    expect(diffConfigs(n, comparable(after(3, false)))).toEqual([
      { path: 'cards["[比べる] 都道府県ごと"].dataset_query.query.filter[1]', a: 'segments:[比べる] 大口 @ 新1/public.orders', b: 'segments:[比べる] 大口 @ 旧1/public.orders' },
    ]);
  });

  it('片方にしかないもの・説明の違い・権限の違いを挙げる', () => {
    const b = comparable(site(3, (x) => {
      x.segments = [];
      x.tables[0]!['description'] = '注文';
      (x.permissions.data['23']!['4'] as JsonObject)['data'] = { schemas: 'all' };
    }));
    const paths = diffConfigs(a, b).map((d) => d.path);
    expect(paths).toContain('segments["[比べる] 大口 @ 旧1/public.orders"]');
    expect(paths).toContain('tables["旧1/public.orders"].description');
    expect(paths).toContain('permissions.data["groups:[比べる] 営業"]["databases:旧1"].data.schemas');
  });

  it('配列の長さが違えば、足りない側を（なし）として挙げる', () => {
    const b = comparable(site(3, (x) => (((x.metrics[0]!['definition'] as JsonObject)['aggregation'] as unknown[]).push(['sum', ['field', 301, null]]))));
    expect(diffConfigs(a, b)).toEqual([{ path: 'metrics["[比べる] 件数 @ 旧1/public.orders"].definition.aggregation[1]', a: undefined, b: ['sum', ['field', 'fields:旧1/public.orders.id', null]] }]);
  });
});

describe('scopeConfig：比べる範囲を絞る', () => {
  const s = scopeConfig(comparable(site(0)), SCOPE);

  it('挙げたデータソースとそのテーブル、印の付いた質問・ダッシュボード・セグメント・メトリックだけを残す', () => {
    expect(Object.keys(s.databases)).toEqual(['旧1', '新1']);
    expect(Object.keys(s.tables)).toEqual(['旧1/public.orders', '旧1/public.customers']);
    expect(Object.keys(s.cards)).not.toContain('関係ない質問');
    expect(Object.keys(s.cards)).toHaveLength(3);
    expect(Object.keys(s.dashboards)).toEqual(['[比べる] ダッシュボード']);
    expect(s.collections).toEqual({});
  });

  it('権限は挙げたデータソースの分だけ残し、コレクションの権限は比べない', () => {
    expect(s.permissions.data['groups:All Users']).toEqual({ 'databases:旧1': { data: { schemas: 'all' } } });
    expect(s.permissions.collections).toEqual({});
  });

  it('範囲の外の違いは挙げない', () => {
    const b = scopeConfig(comparable(site(3, (x) => (x.cards[3]!['description'] = '変えた'))), SCOPE);
    expect(diffConfigs(s, b)).toEqual([]);
  });
});

describe('diffTable：PR に貼る表', () => {
  it('違いがなければそう書き、あれば 1 行ずつ表にする（| は逃がし、多いときは先頭だけ）', () => {
    expect(diffTable([], ['A', 'B'])).toEqual(['違いはありません']);
    const lines = diffTable([{ path: 'x|y', a: 'a|b', b: undefined }, { path: 'z', a: 1, b: 2 }], ['画面', 'スクリプト'], 1);
    expect(lines).toEqual(['| 項目 | 画面 | スクリプト |', '|---|---|---|', '| `x\\|y` | `"a\\|b"` | （なし） |', '（ほか 1 件）']);
  });
});
