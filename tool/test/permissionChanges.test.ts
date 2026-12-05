// F-4 の権限（4-1g、#70）：直した構成の出力から、データの権限・コレクションの権限（0.48 の旧形式）の変更を作って送り、元に戻す。
// 変えられるのはデータの権限の data と、コレクションの権限（read・write・none）だけ。download などは OSS 版では送れない（v0.48.5 は 402）
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { buildChangePlan, type ChangeRecord } from '../src/core/changePlan';
import { configChanges, parseConfigExport, permissionsEdited, type Live } from '../src/core/configChanges';
import { buildConfigExport, type ConfigExport, type RawConfig } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-05T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const FULL = { data: { schemas: 'all', native: 'write' }, download: { schemas: 'full', native: 'full' } };
const site = () =>
  memApi({
    graph: {
      revision: 7,
      groups: {
        '1': { '2': FULL, '3': { download: { schemas: 'full' } } },
        '2': { '2': FULL, '3': FULL },
        '5': { '2': { data: { schemas: 'all' } } },
      },
    },
    collectionGraph: { revision: 4, groups: { '1': { root: 'write', '40': 'write' }, '5': { root: 'read', '40': 'read' } } },
  });
const exportOf = (api: ReturnType<typeof site>): ConfigExport => {
  const raw: RawConfig = {
    version: 'v0.48.5',
    databases: [
      { id: 2, name: '旧1' },
      { id: 3, name: '旧2' },
    ],
    metadata: {},
    collections: [{ id: 40, name: '販売', location: '/', archived: false }],
    cards: [],
    dashboards: [],
    segments: [],
    metrics: [],
    groups: [
      { id: 1, name: 'All Users' },
      { id: 2, name: 'Administrators' },
      { id: 5, name: '営業' },
    ],
    permissionsGraph: structuredClone(api.state.graph),
    collectionGraph: structuredClone(api.state.collectionGraph!),
  };
  return structuredClone(buildConfigExport(raw, SITE, AT));
};
const liveOf = (api: ReturnType<typeof site>): Live => ({
  collections: new Map(),
  cards: new Map(),
  dashboards: new Map(),
  segments: new Map(),
  metrics: new Map(),
  graphs: { data: structuredClone(api.state.graph.groups), collections: structuredClone(api.state.collectionGraph!.groups) },
});

describe('直した構成の出力から、権限を変える', () => {
  it('出力に、グループと相手の組ごとの指紋が入る。直さなければ読まない', () => {
    const x = exportOf(site());
    expect(Object.keys(x.fingerprints.permissions.data).sort()).toEqual(['1/2', '1/3', '2/2', '2/3', '5/2']);
    expect(Object.keys(x.fingerprints.permissions.collections).sort()).toEqual(['1/40', '1/root', '5/40', '5/root']);
    expect(permissionsEdited(x)).toBe(false);
    // キーの順が変わっても、直したことにはしない
    x.permissions.data['1']!['2'] = { download: FULL.download, data: { native: 'write', schemas: 'all' } };
    expect(permissionsEdited(x)).toBe(false);
    const old = structuredClone(x) as unknown as JsonObject;
    delete (old['fingerprints'] as JsonObject)['permissions'];
    expect(() => parseConfigExport(JSON.stringify(old))).toThrow('権限の指紋');
    delete old['databases'];
    expect(() => parseConfigExport(JSON.stringify(old))).toThrow('出力にデータソース（databases）がありません');
  });

  it('data とコレクションの権限を送る（download は送らない）→ もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる', async () => {
    const api = site();
    const x = exportOf(api);
    (x.permissions.data['1']!['2'] as JsonObject)['data'] = { schemas: 'all', native: 'none' }; // SQL を書けなくする
    x.permissions.data['5']!['3'] = { data: { schemas: 'all', native: 'write' } }; // 足す（いまは権限なし）
    x.permissions.collections['5']!['40'] = 'write';
    x.permissions.collections['1']!['root'] = 'none';
    const r = await prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT);
    expect(r.changes).toEqual([
      {
        op: 'update',
        kind: 'permissions',
        name: 'データの権限（All Users・営業）',
        groups: { '1': { '2': { data: { schemas: 'all', native: 'none' } } }, '5': { '3': { data: { schemas: 'all', native: 'write' } } } },
        // 送る前は、送る種類（data）の分だけ残す。前になかったものは null（元に戻すときは外す）
        before: { '1': { '2': { data: { schemas: 'all', native: 'write' } } }, '5': { '3': null } },
      },
      { op: 'update', kind: 'collection-permissions', name: 'コレクションの権限（All Users・営業）', groups: { '1': { root: 'none' }, '5': { '40': 'write' } }, before: { '1': { root: 'write' }, '5': { '40': 'read' } } },
    ]);
    expect(JSON.stringify(buildChangePlan(r).steps.map((s) => s.request!.body ?? null))).not.toContain('download');
    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(api.state.graph.groups['1']!['2']).toEqual({ data: { schemas: 'all' }, download: FULL.download });
    expect(api.state.graph.groups['5']!['3']).toEqual({ data: { schemas: 'all', native: 'write' } });
    expect(api.state.collectionGraph!.groups['5']!['40']).toBe('write');
    let n = api.calls.length;
    expect((await executeChanges(api, r, opts)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);

    const done: ChangeRecord = { ...r, results: log };
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && !i.done)).toBe(true);
    expect(api.state.graph.groups['1']!['2']).toEqual(FULL);
    expect(api.state.graph.groups['5']!['3']).toBeUndefined();
    expect(api.state.collectionGraph!.groups).toMatchObject({ '1': { root: 'write' }, '5': { '40': 'read' } });
    n = api.calls.length;
    expect((await rollbackChanges(api, done, opts, SITE.name)).items.every((i) => i.ok && i.done)).toBe(true);
    expect(writes(api.calls.slice(n))).toEqual([]);
  });

  it('OSS 版で変えられない権限、管理者のグループ、出力にない相手、出力のあとに変わったもの、形の違う値を止める', () => {
    const api = site();
    const x = exportOf(api);
    (x.permissions.data['1']!['2'] as JsonObject)['download'] = { schemas: 'none' };
    x.permissions.data['1']!['3'] = {};
    (x.permissions.data['2']!['2'] as JsonObject)['data'] = { schemas: 'none' };
    x.permissions.data['5']!['2'] = { data: { schemas: 'block' } };
    x.permissions.data['5']!['9'] = { data: { schemas: 'all' } };
    x.permissions.collections['5']!['root'] = 'curate';
    x.permissions.collections['5']!['41'] = 'read';
    x.permissions.collections['1']!['40'] = 'read';
    const live = liveOf(api);
    (live.graphs!.collections!['1'] as JsonObject)['40'] = 'read'; // 出力のあとに、サイトで read にされた
    expect(configChanges(x, live, SITE).problems).toEqual([
      'データの権限のグループ 1（All Users）・データソース 2：download は OSS 版では変えられません（変えられるのは data だけ。ほかは出力のままにしてください）',
      'データの権限のグループ 1（All Users）・データソース 3：download は OSS 版では変えられません（変えられるのは data だけ。ほかは出力のままにしてください）',
      'データの権限のグループ 2（Administrators）・データソース 2：管理者のグループの権限は変えられません',
      'データの権限のグループ 5（営業）・データソース 2：block は有料版の機能なので、OSS 版では書けません',
      'データの権限のグループ 5（営業）・データソース 9：データソース 9 はこの出力にありません',
      'コレクションの権限のグループ 1（All Users）・コレクション 40：出力したあとにサイトで変わっています。出力し直してから直してください',
      'コレクションの権限のグループ 5（営業）・コレクション 41：コレクション 41 はこの出力にありません（新しく作るコレクションの権限は、作って出力し直してから直してください）',
      'コレクションの権限のグループ 5（営業）・コレクション root：コレクションの権限は read・write・none のどれかで書いてください',
    ]);
  });

  it('data を消す、SQL だけ書ける、data に余分な項目、グラフを読めないときを止める。出力から消した組は外さない', () => {
    const api = site();
    const x = exportOf(api);
    x.permissions.data['1']!['2'] = { download: FULL.download };
    x.permissions.data['5']!['2'] = { data: { schemas: 'none', native: 'write' } };
    x.permissions.data['5']!['3'] = { data: { schemas: 'all', view: 'x' } };
    x.permissions.data['1']!['3'] = { download: { schemas: 'full' }, data: { schemas: { public: { '11': 'all', '12': 'sandboxed' }, inventory: 'block', other: 'none' } } };
    delete x.permissions.collections['5'];
    x.permissions.collections['1']!['40'] = 'read';
    const live = liveOf(api);
    expect(configChanges(x, { ...live, graphs: { data: live.graphs!.data, collections: null } }, SITE).problems).toEqual([
      'データの権限のグループ 1（All Users）・データソース 2：data を消しています。外すときは、消さずに "data": { "schemas": "none", "native": "none" } と書いてください',
      'データの権限のグループ 1（All Users）・データソース 3：スキーマ・テーブルごとの値は all か none で書いてください（public.12・inventory。行単位の制限などは有料版の機能）',
      'データの権限のグループ 5（営業）・データソース 2：SQL を書ける（native が write）ときは、schemas を all にしてください',
      'データの権限のグループ 5（営業）・データソース 3：data に書けるのは schemas と native だけです（view）',
      'コレクションの権限のグループ 1（All Users）・コレクション 40：今のコレクションの権限を読めませんでした',
    ]);
  });
});
