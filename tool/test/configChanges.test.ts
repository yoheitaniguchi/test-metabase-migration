// F-4 の入り口（4-1b、#65）：直した構成の出力から、質問・モデルの変更を作る。
// あわせて、4-2a のレビュー（PR #64）の提案（確かめを読む前に、後に作ったものから戻す、記録の読み込み）を確かめる
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { buildChangeRollbackPlan, parseChangeRecord, type ChangeRecord } from '../src/core/changePlan';
import { configChanges, editedIds, parseConfigExport } from '../src/core/configChanges';
import type { SiteInfo } from '../src/core/backup';

const cardChanges = (x: ConfigExport, live: Map<number, JsonObject | null>, s: SiteInfo) => configChanges(x, { segments: new Map(), metrics: new Map(), collections: new Map(), cards: live, dashboards: new Map() }, s);
const editedCardIds = (x: ConfigExport) => editedIds(x, 'cards');
import { buildConfigExport, type ConfigExport, type RawConfig } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';
import { memApi } from './memApi';
import { opts, SITE } from './planFixture';

const AT = new Date('2026-12-04T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const q = (sql: string): JsonObject => ({ database: 2, type: 'native', native: { query: sql } });
// サイトの質問（毎回変わる項目・人に当たる項目つき。出力では除かれる）
const card = (id: number, name: string, extra: JsonObject = {}): JsonObject => ({
  id,
  name,
  entity_id: `e${id}`,
  archived: false,
  collection_id: null,
  database_id: 2,
  description: null,
  display: 'table',
  visualization_settings: {},
  dataset_query: q(`select ${id}`),
  updated_at: '2026-12-01T00:00:00Z',
  creator_id: 1,
  ...extra,
});
const site = () =>
  memApi(
    {
      objects: new Map<string, JsonObject>([
        ['/api/card/10', card(10, '注文の数')],
        ['/api/card/11', card(11, '注文のモデル', { type: 'model', dataset: true })],
        ['/api/card/12', card(12, '在庫の数')],
      ]),
    },
    { nextId: 900 },
  );
const exportOf = (api: ReturnType<typeof site>): ConfigExport => {
  const raw: RawConfig = {
    version: 'v0.48.5',
    databases: [{ id: 2, name: '旧1' }],
    metadata: {},
    collections: [],
    cards: [...api.state.objects.values()].filter((o) => o['display']),
    dashboards: [],
    segments: [],
    metrics: [],
    groups: [],
    permissionsGraph: { groups: {} },
    collectionGraph: { groups: {} },
  };
  return structuredClone(buildConfigExport(raw, SITE, AT));
};
const cardOf = (x: ConfigExport, id: number) => x.cards.find((c) => c['id'] === id)!;

describe('直した構成の出力から、質問・モデルの変更を作る', () => {
  it('出力に指紋が入り、毎回変わる項目（質問を実行して変わるものを含む）が変わっても指紋は同じ', () => {
    const api = site();
    const a = exportOf(api);
    expect(Object.keys(a.fingerprints.cards)).toEqual(['10', '11', '12']);
    Object.assign(api.state.objects.get('/api/card/10')!, {
      updated_at: '2030-01-01T00:00:00Z',
      last_query_start: '2030-01-01T00:00:00Z',
      last_used_at: '2030-01-01T00:00:00Z',
      average_query_time: 12.5,
      view_count: 7,
    });
    expect(exportOf(api).fingerprints).toEqual(a.fingerprints);
  });

  it('同じ Metabase か確かめられなければ止め、別のサイトの出力では質問を読みに行かない（S12 と同じく止める側に倒す）', async () => {
    const api = site();
    const x = exportOf(api);
    cardOf(x, 10)['description'] = '直した';
    const live = new Map([[10, api.state.objects.get('/api/card/10')!]]);
    // 出力には site-uuid があるのに、いまつないでいる Metabase から取れない（URL は同じ）
    expect(cardChanges(x, live, { ...SITE, uuid: null }).problems[0]).toContain('片方に site-uuid がないので、同じ Metabase か確かめられません');
    // 出力の site-uuid を消した（URL は同じ）
    expect(cardChanges({ ...x, site: { ...x.site, uuid: null } }, live, SITE).problems[0]).toContain('片方に site-uuid がないので');
    expect(cardChanges(x, live, SITE).problems).toEqual([]);
    const noUuid = structuredClone(x) as unknown as { site: JsonObject };
    delete noUuid.site['uuid'];
    expect(() => parseConfigExport(JSON.stringify(noUuid))).toThrow('出力のサイト（site）が欠けているか、形が違います');
    // 別のサイトの出力は、読みに行く前に止める
    await expect(prepareConfigChanges(api, JSON.stringify({ ...x, site: { name: 'other', url: 'http://other.example.com', uuid: 'other-uuid' } }), SITE.name, WHO, AT)).rejects.toThrow('別の Metabase です');
    expect(api.calls.filter((c) => c.startsWith('GET /api/card'))).toEqual([]);
  });

  it('変えられない項目を消した・ない項目を足したものも止める。読むのは、出力にある ID で直したものだけ', () => {
    const api = site();
    const x = exportOf(api);
    delete cardOf(x, 10)['entity_id'];
    cardOf(x, 11)['made_up'] = null;
    x.cards.push({ ...cardOf(x, 12), id: 99 }, { ...cardOf(x, 11) });
    expect(editedCardIds(x)).toEqual([10, 11]);
    const live = new Map([10, 11].map((id) => [id, api.state.objects.get(`/api/card/${id}`)!]));
    expect(cardChanges(x, live, SITE).problems.slice(0, 2)).toEqual([
      '質問の 1 件目：質問 #10（注文の数） の entity_id を消しています。変えるときは、消さずに値を書き換えてください',
      '質問の 2 件目：質問 #11（注文のモデル） の made_up は変えられません',
    ]);
  });

  it('直していない出力からは何も作らず、今の中身も読まない', async () => {
    const api = site();
    const x = exportOf(api);
    expect(editedCardIds(x)).toEqual([]);
    await expect(prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT)).rejects.toThrow('変更が 1 件もありません');
    expect(api.calls.filter((c) => c.startsWith('GET /api/card'))).toEqual([]);
  });

  it('変更・アーカイブ・追加を作り、送ると変わり、元に戻すと前の中身に戻る（追加したものはアーカイブ）', async () => {
    const api = site();
    const first = structuredClone([...api.state.objects]);
    const x = exportOf(api);
    Object.assign(cardOf(x, 10), { dataset_query: q('select 10 from orders_new'), description: '新に向けた' });
    cardOf(x, 11)['archived'] = true;
    // 追加：ある質問を写して id を消したもの（entity_id などの変えられない項目は送らない）
    const copy: JsonObject = { ...cardOf(x, 12), name: '在庫の数（新）' };
    delete copy['id'];
    x.cards.push(copy);
    // 直していない 12 は、サイトで変わっていても送らない（ほかの人の変更を戻さない）
    api.state.objects.get('/api/card/12')!['description'] = 'ほかの人が直した';

    const r = await prepareConfigChanges(api, JSON.stringify(x, null, 2), SITE.name, WHO, AT);
    expect(api.calls.filter((c) => c.startsWith('GET /api/card'))).toEqual(['GET /api/card/10', 'GET /api/card/11']);
    expect(r.changes).toEqual([
      { op: 'update', kind: 'card', id: 10, name: '注文の数', body: { dataset_query: q('select 10 from orders_new'), description: '新に向けた' }, before: { dataset_query: q('select 10'), description: null } },
      { op: 'archive', kind: 'card', id: 11, name: '注文のモデル', before: { archived: false } },
      {
        op: 'create',
        kind: 'card',
        name: '在庫の数（新）',
        body: { visualization_settings: {}, collection_id: null, dataset_query: q('select 12'), description: null, display: 'table', name: '在庫の数（新）' },
      },
    ]);

    const log = await executeChanges(api, r, opts);
    expect(log.items.every((i) => i.ok)).toBe(true);
    expect(api.state.objects.get('/api/card/10')).toMatchObject({ description: '新に向けた', dataset_query: q('select 10 from orders_new') });
    expect(api.state.objects.get('/api/card/11')).toMatchObject({ archived: true });
    expect(api.state.objects.get('/api/card/900')).toMatchObject({ name: '在庫の数（新）', archived: false });
    expect(api.state.objects.get('/api/card/900')).not.toHaveProperty('entity_id');

    const back = await rollbackChanges(api, { ...r, results: log }, opts, SITE.name);
    expect(back.items.every((i) => i.ok)).toBe(true);
    const before = new Map(first);
    expect(api.state.objects.get('/api/card/10')).toEqual(before.get('/api/card/10'));
    expect(api.state.objects.get('/api/card/11')).toEqual(before.get('/api/card/11'));
    expect(api.state.objects.get('/api/card/900')).toMatchObject({ archived: true });
  });

  it('出力のあとにサイトで変わった質問を直していれば止める（出力し直してもらう）', async () => {
    const api = site();
    const x = exportOf(api);
    cardOf(x, 10)['description'] = '直した';
    api.state.objects.get('/api/card/10')!['name'] = '注文の数（改名）';
    await expect(prepareConfigChanges(api, JSON.stringify(x), SITE.name, WHO, AT)).rejects.toThrow('質問 #10（注文の数（改名））は、出力したあとにサイトで変わっています');
  });

  it('別のサイトの出力、変えられない項目、消した項目、アーカイブと変更の同時、知らない ID、重なり、足りない追加を止める', () => {
    const api = site();
    const x = exportOf(api);
    x.site = { name: 'other', url: 'http://other.example.com', uuid: 'other-uuid' };
    cardOf(x, 10)['database_id'] = 3;
    delete cardOf(x, 11)['description'];
    Object.assign(cardOf(x, 12), { archived: true, name: '在庫' });
    x.cards.push({ ...cardOf(x, 12), id: 99 }, { ...cardOf(x, 10) }, { name: '', display: 'table' });
    const live = new Map([10, 11, 12].map((id) => [id, api.state.objects.get(`/api/card/${id}`)!]));
    const { problems, changes } = cardChanges(x, live, SITE);
    expect(changes).toEqual([]);
    expect(problems).toEqual([
      'この出力はサイト「other」（http://other.example.com）で取ったもので、いまつないでいるサイト（test-site-1）とは別の Metabase です（site-uuid が違います）。いまつないでいるサイトで出力したものを直してください',
      '質問の 1 件目：質問 #10（注文の数） の database_id は変えられません',
      '質問の 2 件目：質問 #11（注文のモデル） の description を消しています。変えるときは、消さずに値を書き換えてください',
      '質問の 3 件目：質問 #12（在庫の数）：アーカイブと変更は一緒にできません。どちらかにしてください',
      '質問の 4 件目：質問 #99 はこの出力にありません（ID を書き換えたか、別の出力から写したもの）。追加するときは id を消してください',
      '質問の 5 件目：質問 #10 が 2 回あります',
      '質問の 6 件目：追加する質問に名前（name）がありません',
      '質問の 6 件目（名前なし）：追加する質問に中身（dataset_query）がありません',
    ]);
  });

  it('読めない出力・前の版の出力（指紋なし）・構成の出力でないものは読まない', () => {
    const x = exportOf(site()) as unknown as JsonObject;
    expect(() => parseConfigExport('{"kind": ')).toThrow('JSON として読めません');
    expect(() => parseConfigExport(JSON.stringify({ ...x, kind: 'metabase-source-switch-backup' }))).toThrow('構成の出力（F-3）の JSON ではありません');
    const old = { ...x };
    delete old['fingerprints'];
    expect(() => parseConfigExport(JSON.stringify(old))).toThrow('出力し直してから直してください');
    expect(parseConfigExport(JSON.stringify(x)).cards).toHaveLength(3);
  });
});

describe('4-2a のレビュー（PR #64）の提案', () => {
  it('変更の形が誤っていれば、今の中身を読みに行く前に止める', async () => {
    const api = site();
    await expect(prepareChanges(api, [{ op: 'update', kind: 'card', name: 'x', body: { name: 'y' } }], SITE.name, WHO, AT)).rejects.toThrow('変更・アーカイブには相手の ID が要ります');
    expect(api.calls).toEqual([]);
  });

  it('同じ種類・名前の追加が 2 つあれば、あとに作ったものから戻す', async () => {
    const api = site();
    const body = { name: '同じ名前', display: 'table', visualization_settings: {}, dataset_query: q('select 1') };
    const r = await prepareChanges(
      api,
      [
        { op: 'create', kind: 'card', name: '同じ名前', body },
        { op: 'create', kind: 'card', name: '同じ名前', body: { ...body, description: '2 つめ' } },
      ],
      SITE.name,
      WHO,
      AT,
    );
    const log = await executeChanges(api, r, opts);
    expect(log.created!.map((c) => c.id)).toEqual([900, 901]);
    expect(buildChangeRollbackPlan({ ...r, results: log }, SITE).steps.map((s) => s.item!.id)).toEqual([901, 900]);
  });

  it('変更の記録は、画面で保存したものもスクリプトの実行記録の中のものも読み、形が違えば止める', async () => {
    const api = site();
    const r = await prepareChanges(api, [{ op: 'archive', kind: 'card', id: 10, name: '注文の数' }], SITE.name, WHO, AT);
    const done: ChangeRecord = { ...r, results: await executeChanges(api, r, opts) };
    expect(parseChangeRecord(JSON.stringify(done))).toEqual(done);
    expect(parseChangeRecord(JSON.stringify({ kind: 'metabase-script-result', version: 1, purpose: 'change', backup: done }))).toEqual(done);
    expect(() => parseChangeRecord(JSON.stringify({ kind: 'metabase-script-result', version: 1, purpose: 'register' }))).toThrow('F-4 の変更の記録が入っていません');
    expect(() => parseChangeRecord('{')).toThrow('JSON として読めません');
    expect(() => parseChangeRecord(JSON.stringify({ ...done, site: { name: 'x' } }))).toThrow('形が違います');
    expect(() => parseChangeRecord(JSON.stringify({ ...done, changes: [{ op: 'delete', kind: 'card', id: 10, name: 'x' }] }))).toThrow('形が違います');
    expect(() => parseChangeRecord(JSON.stringify({ ...done, version: 2 }))).toThrow('version 2');
    expect(() => parseChangeRecord(JSON.stringify({ ...done, changes: [{ op: 'update', kind: 'card', id: 10, name: 'x', before: {} }] }))).toThrow('形が違います');
  });
});
