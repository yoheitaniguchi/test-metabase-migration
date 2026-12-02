// 環境の移行（新環境への登録と確認）の確認。
// 新環境の代わりに、受け取ったものを覚えて ID を振るだけの Metabase を使う。旧環境の中身は、テスト環境から Python で書き出したもの

import { describe, expect, it } from 'vitest';
import { MetabaseError, type Metabase } from '../src/api/metabase';
import { importNew } from '../src/api/migrate/importNew';
import { verifyNew } from '../src/api/migrate/verifyNew';
import { bundleFromFiles, type ExportBundle } from '../src/core/migrate/bundle';
import { IdMap, cardDeps, cardOrder, remap, remapTracked, stripBrokenLinks } from '../src/core/migrate/idmap';
import {
  dataGraphGroups,
  graphIsNewFormat,
  groupKind,
  matchMetadata,
  metadataUpdates,
  newTablesOf,
  oldFormatPerms,
  planImport,
} from '../src/core/migrate/importSteps';
import { RecordError, recordFromJson, recordMismatch, recordToJson } from '../src/core/migrate/record';
import type { Json, JsonObject } from '../src/core/types';

const raw = import.meta.glob('./fixtures/v048-export/*.json', { eager: true, import: 'default' }) as Record<string, Json>;
const fixture = (): ExportBundle =>
  bundleFromFiles(Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.split('/').pop()!, structuredClone(v)])));

const clone = <T>(x: T): T => structuredClone(x);

// ---------------------------------------------------------------------------
// ID の付け替え
// ---------------------------------------------------------------------------
describe('ID の付け替え（Python の remap と同じ）', () => {
  const ids = () =>
    new IdMap({
      database: { '2': 3 },
      table: { '10': 110 },
      field: { '5': 105, '6': 106 },
      card: { '1': 201 },
      dashboard: { '7': 307 },
      snippet: { '4': 404 },
      segment: { '8': 508 },
      metric: { '9': 609 },
    });

  it('質問の定義の中の DB・テーブル・列・質問・スニペット・セグメント・メトリックを付け替える', () => {
    const m = ids();
    const q: Json = {
      database: 2,
      type: 'query',
      query: {
        'source-table': 10,
        filter: ['and', ['=', ['field', 5, { 'source-field': 6 }], 'x'], ['segment', 8]],
        aggregation: [['metric', 9]],
        joins: [{ 'source-table': 'card__1', condition: ['=', ['field', { 'base-type': 'type/Integer' }, 6], 1] }],
      },
      native: { 'template-tags': { s: { 'snippet-id': 4 } } },
    };
    expect(remap(q, m, 'x')).toEqual({
      database: 3,
      type: 'query',
      query: {
        'source-table': 110,
        filter: ['and', ['=', ['field', 105, { 'source-field': 106 }], 'x'], ['segment', 508]],
        aggregation: [['metric', 609]],
        joins: [{ 'source-table': 'card__201', condition: ['=', ['field', { 'base-type': 'type/Integer' }, 106], 1] }],
      },
      native: { 'template-tags': { s: { 'snippet-id': 404 } } },
    });
    expect(m.missing).toEqual([]);
  });

  it('表示設定のキーに入った JSON 文字列と、クリックのリンク先も付け替える', () => {
    const v: Json = {
      column_settings: { '["ref",["field",5,null]]': { column_title: '顧客名' } },
      click_behavior: { type: 'link', linkType: 'question', targetId: 1 },
      other: { linkType: 'dashboard', targetId: 7 },
      url: { linkType: 'url', targetId: 99 },
    };
    expect(remap(v, ids(), 'x')).toEqual({
      column_settings: { '["ref",["field",105,null]]': { column_title: '顧客名' } },
      click_behavior: { type: 'link', linkType: 'question', targetId: 201 },
      other: { linkType: 'dashboard', targetId: 307 },
      url: { linkType: 'url', targetId: 99 },
    });
  });

  it('対応がないものは旧 ID のままにせず null にして、見つからなかったことを返す', () => {
    const m = ids();
    const [res, miss] = remapTracked({ 'source-table': 11, filter: ['=', ['field', 77, null], 1] }, m, '質問「A」');
    expect(res).toEqual({ 'source-table': null, filter: ['=', ['field', null, null], 1] });
    expect(miss).toEqual(['table 11', 'field 77']);
    expect(m.warnings[0]).toBe('質問「A」: table 11 の新しい ID が見つかりません');
  });

  it('リンク先がなくなったクリックの動作は外す', () => {
    const m = ids();
    const v = remap({ click_behavior: { linkType: 'question', targetId: 55 }, keep: 1 }, m, 'x');
    expect(stripBrokenLinks(v)).toEqual({ keep: 1 });
  });

  it('元にしている質問が先に作られるように並べる', () => {
    const cards: JsonObject[] = [
      { id: 1, dataset_query: { query: { 'source-table': 'card__3' } } },
      { id: 2, dataset_query: {}, visualization_settings: { click_behavior: { linkType: 'question', targetId: 1 } } },
      { id: 3, dataset_query: { query: { 'source-card': 4 } } },
      { id: 4, dataset_query: {} },
    ];
    expect([...cardDeps(cards[0]!)]).toEqual([3]);
    expect(cardOrder(cards, new Set([1, 2, 3, 4]))).toEqual([4, 3, 1, 2]);
    // 移さない質問（4）は待たない
    expect(cardOrder(cards, new Set([1, 2, 3]))).toEqual([3, 1, 2]);
  });
});

// ---------------------------------------------------------------------------
// 権限
// ---------------------------------------------------------------------------
describe('権限の付け替え', () => {
  it('v0.48 のグループは、決まった ID と名前で見分ける', () => {
    const groups = [
      { id: 1, name: 'All Users' },
      { id: 2, name: 'Administrators' },
      { id: 3, name: '営業部' },
    ];
    expect(groups.map((g) => groupKind(g, groups))).toEqual(['all-internal-users', 'admin', null]);
  });

  it('古い形式のテーブル単位の権限は、新 DB の全テーブルを「なし」で並べてから付け替える', () => {
    const ids = new IdMap({ database: { '2': 3 }, table: { '10': 110 } });
    const newTables = new Map([[JSON.stringify([3, 'public']), [110, 111]]]);
    const r = oldFormatPerms({ data: { schemas: { public: { '10': 'all', '12': 'all' } } } }, ids, 3, newTables);
    expect(r).toEqual({ data: { schemas: { public: { '110': 'all', '111': 'none' } }, native: 'none' } });
    expect(ids.warnings).toEqual(['データの権限: テーブル 12 が新DBにないので、その権限は移していません']);
    expect(oldFormatPerms({}, ids, 3, newTables)).toEqual({ data: { native: 'none', schemas: 'none' } });
  });

  it('新しい形式（v0.50 以降）では、view-data と create-queries のテーブルを付け替え、書いていないテーブルは作れないようにする', () => {
    const ids = new IdMap({ group: { '1': 1, '2': 2, '5': 9 }, database: { '2': 3 }, table: { '10': 110 } });
    const newTables = newTablesOf(3, { tables: [{ id: 110, schema: 'public' }, { id: 111, schema: 'public' }] });
    const old = {
      groups: {
        '5': { '2': { 'view-data': 'unrestricted', 'create-queries': { public: { '10': 'query-builder', '99': 'query-builder' } } } },
        '1': { '2': { 'view-data': 'unrestricted' } },
      },
    };
    const cur = { revision: 4, groups: { '1': { '3': { 'view-data': 'unrestricted', 'create-queries': 'query-builder-and-native' } } } };
    const r = dataGraphGroups(old, cur, ids, newTables, new Set([2]));
    expect(r).toEqual({
      groups: {
        '9': { '3': { 'view-data': 'unrestricted', 'create-queries': { public: { '110': 'query-builder', '111': 'no' } } } },
        '1': { '3': { 'view-data': 'unrestricted', 'create-queries': 'no' } },
      },
    });
    expect(ids.warnings.some((w) => w.includes('テーブル 99'))).toBe(true);
  });
  it('旧と新で権限の形式が違うときは移さない。管理者グループには送らない', () => {
    const ids = new IdMap({ database: { '2': 3 }, group: { '2': 2, '5': 15 } });
    const old = { groups: { '2': { '2': { data: { schemas: 'all' } } }, '5': { '2': { data: { schemas: 'all', native: 'write' } } } } };
    expect(graphIsNewFormat(old)).toBe(false);
    expect(dataGraphGroups(old, { groups: { '1': { '3': { 'view-data': 'unrestricted' } } } }, ids, new Map(), new Set([2]))).toEqual({
      formatMismatch: true,
    });
    expect(dataGraphGroups(old, { groups: { '1': { '3': { data: { schemas: 'all' } } } } }, ids, new Map(), new Set([2]))).toEqual({
      groups: { '15': { '3': { data: { schemas: 'all', native: 'write' } } } },
    });
  });
});

// ---------------------------------------------------------------------------
// 新環境の代わり
// ---------------------------------------------------------------------------
interface Call {
  method: string;
  path: string;
  body?: JsonObject;
}

// 旧 DB 2 と同じテーブル・列（ID はずらす）を持つ新 DB 3。列を 1 つだけ欠かせる
function fakeNew(b: ExportBundle, o: { dropField?: string; failCardName?: string; stopAfterPosts?: number; ctrl?: AbortController } = {}) {
  const md = clone(b.metadata['2']!) as JsonObject;
  md['id'] = 3;
  for (const t of md['tables'] as JsonObject[]) {
    t['id'] = (t['id'] as number) + 1000;
    t['db_id'] = 3;
    t['fields'] = (t['fields'] as JsonObject[])
      .filter((f) => `${String(t['name'])}.${String(f['name'])}` !== o.dropField)
      .map((f) => ({ ...f, id: (f['id'] as number) + 5000, table_id: t['id']!, fk_target_field_id: null, display_name: 'x' }));
  }
  const calls: Call[] = [];
  const store: Record<string, Map<number, JsonObject>> = {};
  let next = 500;
  let posts = 0;
  const groups: JsonObject[] = [
    { id: 1, name: 'All Users' },
    { id: 2, name: 'Administrators' },
  ];
  const users: JsonObject[] = [{ id: 1, email: 'admin@example.com', group_ids: [1, 2] }];
  const add = (kind: string, body: JsonObject) => {
    const id = next++;
    (store[kind] ??= new Map()).set(id, { ...body, id });
    return { ...body, id };
  };
  const mb = {
    url: 'http://new',
    get: async (path: string) => {
      calls.push({ method: 'GET', path });
      if (path === '/api/session/properties') return { version: { tag: 'v0.48.5' } };
      if (path.startsWith('/api/database/3/metadata')) return clone(md);
      if (path === '/api/permissions/group') return groups;
      if (path === '/api/user') return { data: users };
      if (path === '/api/native-query-snippet') return [];
      if (path === '/api/collection/graph') return { revision: 4, groups: {} };
      if (path === '/api/permissions/graph') return { revision: 7, groups: { '1': { '3': { data: { schemas: 'all', native: 'write' } } } } };
      const m = /^\/api\/dashboard\/(\d+)$/.exec(path);
      if (m) return store['dashboard']!.get(Number(m[1]));
      throw new MetabaseError(`GET ${path} は用意していません`, 404);
    },
    post: async (path: string, body: JsonObject) => {
      calls.push({ method: 'POST', path, body });
      if (path.endsWith('/query')) return { status: 'completed', row_count: 3 };
      posts++;
      if (o.stopAfterPosts !== undefined && posts > o.stopAfterPosts) {
        o.ctrl?.abort();
        throw new MetabaseError('止めました', 0);
      }
      if (path === '/api/card' && body['name'] === o.failCardName) throw new MetabaseError('POST /api/card が失敗しました（400）', 400);
      if (path === '/api/permissions/group') {
        const g = add('group', body);
        groups.push(g);
        return g;
      }
      if (path === '/api/permissions/membership') return [];
      return add(path.replace('/api/', ''), body);
    },
    put: async (path: string, body: JsonObject) => {
      calls.push({ method: 'PUT', path, body });
      const m = /^\/api\/dashboard\/(\d+)$/.exec(path);
      if (m) Object.assign(store['dashboard']!.get(Number(m[1]))!, body);
      return {};
    },
    withSignal() {
      return this;
    },
  };
  return { mb: mb as unknown as Metabase, calls, store };
}

const run = (mb: Metabase, b: ExportBundle, st = { ids: new IdMap(), dashboardsDone: new Set<number>() }, signal?: AbortSignal) =>
  importNew(mb, b, st, { dbMap: new Map([[2, 3]]), skipMetadata: false, skipUsers: false, onLog: () => {}, signal }).then((r) => ({ r, st }));

const posts = (calls: Call[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);

describe('新環境への登録（9 段階）', () => {
  it('対応づけた DB の質問・ダッシュボードなどを作り、ID を新環境のものに付け替える', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const { r, st } = await run(f.mb, b);
    const movable = b.cards.filter((c) => (c['dataset_query'] as JsonObject)['database'] === 2);
    expect(posts(f.calls, '/api/card')).toHaveLength(movable.length);
    expect(posts(f.calls, '/api/collection')).toHaveLength(b.collections.length);
    // サンプルの DB のテーブルに付くセグメントは移さない
    const db2Tables = new Set((b.metadata['2']!['tables'] as JsonObject[]).map((t) => t['id']));
    expect(posts(f.calls, '/api/segment')).toHaveLength(b.segments.filter((s) => db2Tables.has(s['table_id']!)).length);
    expect(st.ids.count('card')).toBe(movable.length);
    // 新環境の DB・テーブルを指している（旧 ID が残っていない）
    for (const c of posts(f.calls, '/api/card')) {
      const dq = c.body!['dataset_query'] as JsonObject;
      expect(dq['database']).toBe(3);
      const st2 = (dq['query'] as JsonObject | undefined)?.['source-table'];
      if (typeof st2 === 'number') expect(st2).toBeGreaterThan(1000);
    }
    // サンプルの DB を使う質問は移さず、注意に出す
    expect(r.warnings.some((w) => w.startsWith('DB 1 はデータソースの対応にない'))).toBe(true);
    // ダッシュボードの中身まで登録し、権限も送る
    expect(st.dashboardsDone.size).toBe(st.ids.count('dashboard'));
    expect(f.calls.some((c) => c.method === 'PUT' && c.path === '/api/permissions/graph')).toBe(true);
    // セグメントの注意書きは、作ったあとに PUT で付ける
    const seg = b.segments.find((s) => s['caveats']);
    if (seg) expect(f.calls.some((c) => c.method === 'PUT' && c.path.startsWith('/api/segment/') && c.body!['caveats'] === seg['caveats'])).toBe(true);
  });

  it('同じ記録でもう一度実行しても、何も重複して作らない', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const { st } = await run(f.mb, b);
    const before = f.calls.filter((c) => c.method === 'POST').length;
    await run(f.mb, b, st);
    const again = f.calls.filter((c) => c.method === 'POST').slice(before);
    expect(again).toEqual([]);
  });

  it('途中で止めても、記録を使って続きから実行すれば、止めずに実行したときと同じ数だけ作る', async () => {
    const b = fixture();
    const full = fakeNew(b);
    await run(full.mb, b);
    const fullPosts = full.calls.filter((c) => c.method === 'POST' && !c.path.endsWith('/query')).map((c) => c.path);

    const ctrl = new AbortController();
    const f = fakeNew(b, { stopAfterPosts: 4, ctrl });
    const st = { ids: new IdMap(), dashboardsDone: new Set<number>() };
    await expect(run(f.mb, b, st, ctrl.signal)).rejects.toThrow();
    // 記録を JSON にして読み戻してから続ける（画面で保存して読み込むのと同じ）
    const rec = recordFromJson(
      JSON.stringify(
        recordToJson({
          source_url: b.meta.source_url,
          source_exported_at: b.meta.exported_at,
          target_url: 'http://new',
          target_site_uuid: 'u-new',
          db_map: { '2': 3 },
          id_map: st.ids.toJson(),
          dashboards_done: [...st.dashboardsDone],
          runs: [],
        }),
      ),
    );
    const f2 = fakeNew(b);
    // 新環境は同じもの（止める前に作ったものが残っている）として、続きの呼び出しだけを数える
    await run(f2.mb, b, { ids: new IdMap(rec.record.id_map), dashboardsDone: new Set(rec.record.dashboards_done) });
    const done = f.calls.filter((c) => c.method === 'POST').length - 1; // 最後の 1 つは止めたもの
    const resumed = f2.calls.filter((c) => c.method === 'POST' && !c.path.endsWith('/query')).map((c) => c.path);
    expect(done + resumed.length).toBe(fullPosts.length);
  });

  it('作れなかった質問は注意にして続け、その質問を使うダッシュボードのカードは外す', async () => {
    const b = fixture();
    const onDb2 = (id: Json | undefined) => (b.cards.find((c) => c['id'] === id)?.['dataset_query'] as JsonObject | undefined)?.['database'] === 2;
    const dc = b.dashboards.flatMap((d) => d['dashcards'] as JsonObject[]).find((x) => onDb2(x['card_id']))!;
    const name = String(b.cards.find((c) => c['id'] === dc['card_id'])!['name']);
    const f = fakeNew(b, { failCardName: name });
    const { r } = await run(f.mb, b);
    expect(r.warnings.some((w) => w.includes(`「${name}」: 作成に失敗しました`))).toBe(true);
    expect(r.warnings.some((w) => w.includes(`質問 ${String(dc['card_id'])} が移っていないので、ダッシュボードから外しました`))).toBe(true);
  });

  it('新 DB にない列を使う質問は作らない（別の列を指さないように）', async () => {
    const b = fixture();
    const f = fakeNew(b, { dropField: 'customers.prefecture' });
    const { r } = await run(f.mb, b);
    expect(r.warnings.some((w) => w.includes('新環境に対応するものがないため作成しませんでした'))).toBe(true);
    for (const c of posts(f.calls, '/api/card')) expect(JSON.stringify(c.body)).not.toContain('"field",null');
  });

  it('ログインが切れた（401）ときは、注意にせずに止める', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const mb = { ...f.mb, url: 'http://new', withSignal: () => mb } as unknown as Metabase;
    (mb as unknown as { put: unknown }).put = async () => {
      throw new MetabaseError('ログインが切れました', 401);
    };
    await expect(run(mb, b)).rejects.toThrow('ログインが切れました');
  });

  it('移す前の見積もり：メタデータを更新しない設定では、メタデータの行を「今回 0」にする', () => {
    const b = fixture();
    const dbMap = new Map([[2, 3]]);
    const on = planImport(b, dbMap, new IdMap(), { skipUsers: false, dashboardsDone: new Set() }).rows[0]!;
    const off = planImport(b, dbMap, new IdMap(), { skipUsers: false, skipMetadata: true, dashboardsDone: new Set() }).rows[0]!;
    expect(on.todo).toBeGreaterThan(0);
    expect(off).toMatchObject({ total: on.total, todo: 0 });
    expect(off.note).toContain('更新しません');
  });
  it('移す前の見積もり：DB を対応づけていない質問と、移せる質問がないダッシュボードを分けて出す', () => {
    const b = fixture();
    const p = planImport(b, new Map([[2, 3]]), new IdMap(), { skipUsers: false, dashboardsDone: new Set() });
    const cards = p.rows.find((r) => r.stage.includes('質問'))!;
    expect(cards.todo + p.skippedCards.reduce((n, x) => n + x.cards.length, 0)).toBe(b.cards.length);
    expect(p.skippedCards.map((x) => x.db)).toEqual([1]);
  });
});

describe('移したあとの確認', () => {
  it('移した質問を新環境で実行して、旧環境の行数と比べる', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const { st } = await run(f.mb, b);
    const v = await verifyNew(f.mb, b, st.ids, { onProgress: () => {}, runQueries: true });
    expect(v.cards).toHaveLength(st.ids.count('card'));
    // 新環境の代わりは 3 行を返すので、旧で 3 行でなかった質問は「差あり」
    const diff = v.cards.filter((c) => c.old?.['status'] === 'completed' && c.old['row_count'] !== 3);
    expect(v.summary.diff).toBe(diff.length);
    expect(v.summary.dashboardsDiff).toBe(0);
    expect(v.ranQueries).toBe(true);
  });
  it('質問を実行しないときは、実行しなかったことを結果に残す', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const { st } = await run(f.mb, b);
    const v = await verifyNew(f.mb, b, st.ids, { onProgress: () => {}, runQueries: false });
    expect(v).toMatchObject({ ranQueries: false, cards: [] });
  });
  it('新環境につながらないときは、質問ごとの失敗にせずに止める', async () => {
    const b = fixture();
    const f = fakeNew(b);
    const { st } = await run(f.mb, b);
    const down = new Proxy(f.mb, {
      get: (t, k) =>
        k === 'post' ? () => Promise.reject(new MetabaseError('つながりません', 0)) : (t as unknown as Record<string | symbol, unknown>)[k],
    });
    await expect(verifyNew(down, b, st.ids, { onProgress: () => {}, runQueries: true })).rejects.toThrow('つながりません');
  });
});

describe('移行の記録', () => {
  it('Python の id_map.json も読める', () => {
    const r = recordFromJson(JSON.stringify({ card: { '1': 2 }, collection: {} }));
    expect(r.python).toBe(true);
    expect(new IdMap(r.record.id_map).m.card.get(1)).toBe(2);
  });
  it('違う形のものは読み込まない', () => {
    expect(() => recordFromJson('{"format":"metabase-migration-export","files":{}}')).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ card: { x: 1 } }))).toThrow(RecordError);
  });
  it('別の新環境の記録は使わない', () => {
    const now = { targetUrl: 'http://new', targetSiteUuid: 'u1', sourceUrl: 'http://old', sourceExportedAt: 't1' };
    expect(recordMismatch({ target_site_uuid: 'u2', target_url: 'http://x' }, now).block).toContain('別の新環境');
    expect(recordMismatch({ target_site_uuid: 'u1', source_url: 'http://old', source_exported_at: 't0' }, now)).toMatchObject({
      block: null,
    });
  });
  it('URL は、最後の / や localhost と 127.0.0.1 の違いを同じとみなして比べる', () => {
    const now = { targetUrl: 'http://localhost:3002', targetSiteUuid: '', sourceUrl: 'http://localhost:3001', sourceExportedAt: 't1' };
    expect(recordMismatch({ target_url: 'http://127.0.0.1:3002/', source_url: 'http://LOCALHOST:3001/' }, now)).toEqual({ block: null, warn: null });
    expect(recordMismatch({ target_url: 'http://localhost:3003' }, now).block).toContain('別の新環境');
  });
  it('db_map と dashboards_done に ID でないものがあれば読み込まない', () => {
    const base = { format: 'metabase-migration-record', id_map: {} };
    expect(recordFromJson(JSON.stringify({ ...base, db_map: { '2': 3 }, dashboards_done: [1] })).record.db_map).toEqual({ '2': 3 });
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: { x: 3 } }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: { '2': '3' } }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: [] }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, dashboards_done: [1.5] }))).toThrow(RecordError);
  });
});

describe('メタデータ', () => {
  const md = (tables: [number, string, [number, string][]][]): JsonObject => ({
    tables: tables.map(([id, name, fields]) => ({
      id,
      name,
      schema: 'public',
      display_name: name,
      fields: fields.map(([fid, fname]) => ({ id: fid, name: fname, display_name: fname })),
    })),
  });
  it('記録にある対応の先が新 DB から消えていても、止まらずに飛ばす', () => {
    const oldMd = md([[10, 'orders', [[5, 'id'], [6, 'total']]]]);
    (oldMd['tables'] as JsonObject[])[0]!['display_name'] = '注文';
    // 前の実行で対応づけた先（110・105・106）が、新 DB にはもうない
    const ids = new IdMap({ table: { '10': 110 }, field: { '5': 105, '6': 106 } });
    expect(metadataUpdates(oldMd, md([[120, 'orders', [[125, 'id']]]]), ids)).toEqual([]);
  });
  it('新 DB にないテーブルと列は、前の記録の対応を外す', () => {
    const oldMd = md([
      [10, 'orders', [[5, 'id'], [6, 'total']]],
      [11, 'gone', [[7, 'x']]],
    ]);
    const ids = new IdMap({ table: { '10': 110, '11': 111 }, field: { '5': 105, '6': 106, '7': 107 } });
    const r = matchMetadata(2, 3, oldMd, md([[120, 'orders', [[125, 'id']]]]), ids);
    expect(r).toMatchObject({ matchedTables: 1, missingTables: ['public.gone'], missingFields: ['orders.total'] });
    expect(ids.toJson().table).toEqual({ '10': 120 });
    expect(ids.toJson().field).toEqual({ '5': 125 });
  });
});
