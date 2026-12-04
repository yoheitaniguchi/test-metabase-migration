// 構成の出力（F-3、#31）：K-5 の範囲、秘密情報を含めないこと、権限の形と注記、毎回変わる項目を除くこと、読み出しの中断
import { describe, expect, it } from 'vitest';
import { readConfig, ReadStopped } from '../src/api/configRead';
import { buildConfigExport, canonical, secretProblems, type RawConfig } from '../src/core/configExport';
import type { Json, JsonObject } from '../src/core/types';

// fixtures/v048-export は、v0.48.5 の検証環境（架空のデータ）を読み出したもの
const jsons = import.meta.glob('./fixtures/v048-export/*.json', { eager: true, import: 'default' }) as Record<string, Json>;
const f = (name: string) => structuredClone(jsons[`./fixtures/v048-export/${name}`]) as unknown;
const SITE = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };
const PASS = 'db-pass-777';

const raw = (): RawConfig => {
  const dbs = f('databases.json') as JsonObject[];
  // 読み出したままの応答には、接続設定の秘密の値が入っている（Metabase が伏せた印と、生の値の両方を試す）
  (dbs[1]!['details'] as JsonObject)['password'] = '**MetabasePass**';
  (dbs[1]!['details'] as JsonObject)['tunnel-pass'] = PASS;
  (dbs[1]!['details'] as JsonObject)['additional-options'] = `sslmode=require&password=${PASS}`;
  dbs.push({ id: 13371337, name: 'Internal Metabase Database', engine: 'postgres', is_audit: true, details: {} });
  const cards = (f('cards.json') as JsonObject[]).map((c) => ({ ...c, creator: { email: 'someone@example.com' }, last_query_start: '2026-12-03T00:00:00Z' }));
  const dashboards = f('dashboards.json') as JsonObject[];
  // 個人用コレクション（9）とその下（10）、その中の質問・ダッシュボード、監査用データソースの質問を混ぜる
  const personalCard = { ...cards[0]!, id: 9001, name: '個人の質問', collection_id: 10, collection: { id: 10, name: '花子さんの下書き' } };
  const auditCard = { ...cards[0]!, id: 9002, name: '監査の質問', collection_id: null, database_id: 13371337 };
  const dash = dashboards[0]!;
  const dc0 = (dash['dashcards'] as JsonObject[])[0]!;
  // 系列（series）に、個人用コレクションの質問の写しを載せる
  (dash['dashcards'] as JsonObject[])[0] = { ...dc0, series: [{ ...personalCard }, { id: 7, name: 'x', collection: { name: '花子さんの個人コレクション' } }] };
  const graph = f('permissions_graph.json') as JsonObject;
  for (const g of Object.values(graph['groups'] as JsonObject)) (g as JsonObject)['13371337'] = { data: { native: 'write', schemas: 'all' } };
  const colGraph = f('collection_graph.json') as JsonObject;
  for (const g of Object.values(colGraph['groups'] as JsonObject)) Object.assign(g as JsonObject, { '9': 'write', '10': 'write' });
  return {
    version: 'v0.48.5',
    databases: dbs,
    metadata: {
      '1': f('metadata_db1.json') as JsonObject,
      '2': { ...(f('metadata_db2.json') as JsonObject), details: { password: PASS } },
      '13371337': { id: 13371337, tables: [{ id: 99999, name: 'audit_log', schema: 'public', db_id: 13371337, fields: [] }] },
    },
    collections: [
      ...(f('collections.json') as JsonObject[]),
      { id: 9, name: '花子さんの個人コレクション', personal_owner_id: 5, location: '/' },
      { id: 10, name: '花子さんの下書き', location: '/9/' },
    ],
    cards: [...cards, personalCard, auditCard],
    dashboards: [...dashboards, { ...dashboards[0]!, id: 9003, name: '個人のダッシュボード', collection_id: 9 }],
    segments: f('segments.json') as JsonObject[],
    metrics: f('metrics.json') as JsonObject[],
    groups: (f('groups.json') as JsonObject[]).map((g) => ({ ...g, member_count: 3, members: [{ email: 'member@example.com' }] })),
    permissionsGraph: graph,
    collectionGraph: colGraph,
    skipped: { cards: 2, dashboards: 1 },
  };
};

describe('構成の出力', () => {
  const out = buildConfigExport(raw(), SITE, new Date('2026-12-03T00:00:00Z'));
  const text = JSON.stringify(out);

  it('K-5 の範囲だけを出す（ユーザー・設定・スニペット・購読は出さない）', () => {
    expect(Object.keys(out).sort()).toEqual(
      ['cards', 'collections', 'dashboards', 'databases', 'excluded', 'exportedAt', 'fingerprints', 'kind', 'metabaseVersion', 'metrics', 'names', 'notes', 'permissions', 'segments', 'site', 'tables', 'version'].sort(),
    );
    expect(out.databases.map((d) => d['name'])).not.toContain('Internal Metabase Database');
    expect(out.cards.length).toBeGreaterThan(0);
    expect(out.tables.length).toBeGreaterThan(0);
    expect(text).not.toContain('someone@example.com');
    expect(text).not.toContain('member@example.com');
    expect(text).not.toContain('花子');
    expect(out.cards.map((c) => c['id'])).not.toContain(9001);
    expect(out.cards.map((c) => c['id'])).not.toContain(9002);
    expect(out.dashboards.map((d) => d['id'])).not.toContain(9003);
    expect(out.tables.map((t) => t['id'])).not.toContain(99999);
    expect(Object.values(out.permissions.data).every((x) => !('13371337' in x))).toBe(true);
    expect(Object.keys(out.permissions.data).length).toBeGreaterThan(0);
  });

  it('区画の写し（card・series）は ID だけにし、系列の順は変えない', () => {
    const dc = (out.dashboards.find((d) => d['id'] === raw().dashboards[0]!['id'])!['dashcards'] as JsonObject[]).find((x) => (x['series'] as number[]).length > 0)!;
    expect(dc['series']).toEqual([9001, 7]);
    expect('card' in dc).toBe(false);
  });

  it('秘密情報を含めない（K-3）', () => {
    expect(text).not.toContain(PASS);
    expect(secretProblems(out, [PASS])).toEqual([]);
    const d = out.databases.find((x) => (x['redacted_keys'] as string[]).includes('tunnel-pass'))!;
    expect(d['redacted_keys']).toEqual(expect.arrayContaining(['password', 'tunnel-pass']));
    expect((d['details'] as JsonObject)['additional-options']).toBe('sslmode=require&password=***');
    // 確かめの関数そのものが、残っていれば見つけること
    const bad = structuredClone(out);
    (bad.databases[0]!['details'] as JsonObject)['password'] = PASS;
    expect(secretProblems(bad, [PASS])).toEqual(['$.databases[0].details.password に秘密らしい項目が残っています', '渡された秘密の値が出力に入っています']);
  });

  it('保存前の確かめ：伏せた値は通し、伏せていない値・印は止め、接続設定のほかは見ない', () => {
    const at = (details: JsonObject, extra: (o: typeof out) => void = () => {}) => {
      const x = structuredClone(out);
      x.databases[0]!['details'] = details;
      extra(x);
      return secretProblems(x);
    };
    expect(at({ host: 'h', nested: { 'api-key': '***' }, 'additional-options': 'password=***&ssl=1', uri: 'postgres://u:***@h/d' })).toEqual([]);
    expect(at({ nested: { 'service-account-json': '{...}' } })).toEqual(['$.databases[0].details.nested.service-account-json に秘密らしい項目が残っています']);
    expect(at({ 'additional-options': 'ssl=1&password=abc' })).toEqual(['$.databases[0].details.additional-options に伏せていない認証情報が残っています']);
    expect(at({ uri: 'postgres://u:abc@h/d' })).toEqual(['$.databases[0].details.uri に伏せていない認証情報が残っています']);
    expect(at({ host: '**MetabasePass**' })).toEqual(['Metabase が伏せたパスワードの印（**MetabasePass**）が残っています']);
    // 質問の表示設定などに details という項目があっても、接続設定ではないので止めない
    expect(at({ host: 'h' }, (x) => (x.cards[0]!['visualization_settings'] = { details: { token: 'abc' } }))).toEqual([]);
  });

  it('権限は 0.48 の旧形式で、グループ名だけを添え、注記を付ける（Q6・R6・指摘 12）', () => {
    expect(out.permissions.format).toBe('v0.48');
    expect(out.permissions.groups.every((g) => Object.keys(g).sort().join() === 'id,name')).toBe(true);
    const anyDb = Object.values(out.permissions.data).flatMap((x) => Object.values(x))[0] as JsonObject;
    expect(Object.keys(anyDb['data'] as JsonObject).sort()).toEqual(expect.arrayContaining(['native', 'schemas']));
    expect(Object.values(out.permissions.data).every((x) => !('13371337' in x))).toBe(true);
    expect(out.notes.join()).toContain('0.48 の旧形式');
    expect(out.notes.join()).toContain('OSS 版では');
    expect(out.notes.join()).toContain('ここから元に戻すことはできません');
  });

  it('毎回変わる項目と人に当たる項目を除き、並びを決める（同じ構成なら同じ文字列）', () => {
    for (const k of ['"updated_at"', '"created_at"', '"last_query_start"', '"creator"', '"creator_id"', '"fingerprint"', '"can_write"', '"public_uuid"', '"last-edit-info"'])
      expect(text).not.toContain(k);
    const ids = out.cards.map((c) => c['id'] as number);
    // 列の並び（result_metadata）など、一覧のほかの配列の並びは変えない
    const card = raw().cards.find((x) => Array.isArray(x['result_metadata']) && (x['result_metadata'] as JsonObject[]).length > 1)!;
    expect((out.cards.find((x) => x['id'] === card['id'])!['result_metadata'] as JsonObject[]).map((m) => m['name'])).toEqual((card['result_metadata'] as JsonObject[]).map((m) => m['name']));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    const shuffled = raw();
    shuffled.cards.reverse();
    shuffled.cards = shuffled.cards.map((c) => ({ ...c, updated_at: '2030-01-01T00:00:00Z' }));
    expect(JSON.stringify({ ...buildConfigExport(shuffled, SITE, new Date('2026-12-03T00:00:00Z')) })).toBe(text);
    expect(JSON.stringify(canonical({ b: 1, a: { updated_at: 'x', z: [{ id: 2 }, { id: 1 }] } }))).toBe('{"a":{"z":[{"id":2},{"id":1}]},"b":1}');
  });

  it('ID はそのまま出し、names に ID と名前の対応を入れる', () => {
    const c = out.cards[0]!;
    expect(out.names.cards[String(c['id'])]).toBe(c['name']);
    const t = out.tables[0]!;
    expect(out.names.tables[String(t['id'])]).toMatch(/\//);
    const fid = String(((t['fields'] as JsonObject[])[0]!)['id']);
    expect(out.names.fields[fid]).toContain(String(t['name']));
  });

  it('個人用コレクションとその中身は出さず、件数だけを残す。個人用でないコレクションは出す', () => {
    expect(out.collections.map((c) => c['id'])).toEqual([2, 3]);
    expect(Object.keys(out.names.collections)).toEqual(['2', '3']);
    for (const perCol of Object.values(out.permissions.collections)) {
      expect(Object.keys(perCol).sort()).toEqual(expect.arrayContaining(['root']));
      expect(Object.keys(perCol).filter((k) => k === '9' || k === '10')).toEqual([]);
    }
    expect(Object.values(out.permissions.collections).some((x) => '2' in x && '3' in x)).toBe(true);
    // コレクション 9・10、質問 9001（個人用）と 9002（監査用）と読まなかった 2 件、ダッシュボード 9003 と読まなかった 1 件
    expect(out.excluded).toMatchObject({ collections: 2, cards: 4, dashboards: 2 });
  });
});

describe('読み出し', () => {
  const fake = (stopAt = Infinity) => {
    const paths: string[] = [];
    let n = 0;
    return {
      paths,
      shouldStop: () => n >= stopAt,
      mb: {
        version: async () => 'v0.48.5',
        get: async <T,>(path: string): Promise<T> => {
          paths.push(path);
          n++;
          if (path === '/api/database') return { data: [{ id: 2, name: '旧1', engine: 'postgres', details: {} }, { id: 9, name: 'audit', is_audit: true }] } as T;
          if (path.startsWith('/api/database/2/metadata')) return { id: 2, tables: [], details: { password: 'x' } } as T;
          if (path === '/api/card?f=all') return [{ id: 1 }, { id: 2, archived: true }, { id: 3, collection_id: 9 }] as T;
          if (path === '/api/dashboard/?f=all') return [{ id: 5 }, { id: 6, collection_id: 9 }] as T;
          if (path === '/api/collection') return [{ id: 9, name: '個人', personal_owner_id: 1, location: '/' }] as T;
          if (path.includes('graph')) return { groups: {} } as T;
          if (path.startsWith('/api/card/') || path.startsWith('/api/dashboard/')) return { id: Number(path.split('/').pop()) } as T;
          return [] as T;
        },
      },
    };
  };

  it('K-5 の範囲だけを読む（ユーザー・設定は読まない）', async () => {
    const x = fake();
    const r = await readConfig(x.mb, { onProgress: () => {}, shouldStop: x.shouldStop });
    expect(x.paths.some((p) => p.startsWith('/api/user') || p.startsWith('/api/setting') || p.includes('snippet') || p.includes('pulse'))).toBe(false);
    expect(r.metadata['2']).toEqual({ id: 2, tables: [] });
    expect(r.cards.map((c) => c['id'])).toEqual([1]);
    // 個人用コレクションの質問・ダッシュボードは中身を読まず、数だけ数える
    expect(x.paths).not.toContain('/api/card/3');
    expect(x.paths).not.toContain('/api/dashboard/6');
    expect(r.skipped).toEqual({ cards: 1, dashboards: 1 });
  });

  it('途中で止めたら例外にし、読み出しかけたものは返さない', async () => {
    const x = fake(3);
    await expect(readConfig(x.mb, { onProgress: () => {}, shouldStop: x.shouldStop })).rejects.toBeInstanceOf(ReadStopped);
  });
});
