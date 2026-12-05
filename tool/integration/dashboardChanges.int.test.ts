// 結合テスト（4-1d、#67）：構成の出力（F-3）を直して読み込み、区画・フィルター・タブを含むダッシュボードの変更を検証環境の Metabase（v0.48）へ送り、元に戻す。
// 1. 質問の差し替えとフィルターのつなぎ直し、タブと区画の削除・追加、フィルターの名前の変更を送る → もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる
//    （元に戻すと、消したタブと区画は Metabase が別の ID で作り直すので、中身で確かめる）
// 2. アーカイブ → もう一度送ると送り直す（v0.48.5 はアーカイブ済みのダッシュボードを読むと 404）→ 元に戻す
// 質問とダッシュボードはこのテストで作り、終わりにアーカイブする。CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/api/configRead';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import type { ChangeRecord } from '../src/core/changePlan';
import { buildConfigExport, type ConfigExport } from '../src/core/configExport';
import type { Card, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const SITE = 'test-site-1';
const TAG = '[F-4d]';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
const id: Record<string, number> = {};
const pending: ChangeRecord[] = [];

async function cleanUp() {
  for (const d of await mb.get<JsonObject[]>('/api/dashboard')) if (String(d['name']).startsWith(TAG)) await mb.put(`/api/dashboard/${String(d['id'])}`, { archived: true });
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
}
const exportNow = async () => buildConfigExport(await readConfig(mb, opts), await siteInfo(mb, SITE), new Date());
const dashOf = (x: ConfigExport) => x.dashboards.find((d) => d['id'] === id['ダッシュボード'])!;
const cardsOf = (d: JsonObject) => d['dashcards'] as JsonObject[];
const mapping = (cardId: number) => ({ parameter_id: 'p1', card_id: cardId, target: ['variable', ['template-tag', 'region']] });
// ID によらない形（タブの名前と並び、区画の質問・タブ・位置・つなぎ・系列、フィルター）
const shape = (d: JsonObject) => {
  const tabs = new Map((d['tabs'] as JsonObject[]).map((t) => [t['id'], t['name']]));
  return {
    tabs: (d['tabs'] as JsonObject[]).map((t) => t['name']),
    dashcards: cardsOf(d)
      .map((x) => ({
        card: x['card_id'],
        tab: tabs.get(x['dashboard_tab_id']) ?? null,
        at: [x['row'], x['col'], x['size_x'], x['size_y']],
        maps: x['parameter_mappings'],
        series: ((x['series'] as JsonObject[]) ?? []).map((s) => s['id']),
      }))
      .sort((a, b) => Number(a.card) - Number(b.card)),
    parameters: d['parameters'],
  };
};
const dashboardNow = async () => mb.get<JsonObject>(`/api/dashboard/${id['ダッシュボード']}`);
const send = async (x: ConfigExport) => {
  const r = await prepareConfigChanges(mb, JSON.stringify(x, null, 2), SITE, await executorOf(mb), new Date());
  const log = await executeChanges(mb, r, opts);
  const done = { ...r, results: log };
  pending.push(done);
  return done;
};
const undo = async (done: ChangeRecord) => {
  const back = await rollbackChanges(mb, done, opts, SITE);
  pending.splice(pending.indexOf(done), 1);
  return back;
};
const row = (i: { kind: string; id: Json; name: string; ok: boolean; done?: boolean; error?: string }) =>
  `| ${i.kind} | ${String(i.id)} | ${i.name} | ${i.ok ? (i.done ? '済んでいた（送らない）' : 'できた') : `失敗：${i.error ?? ''}`} |`;
type Json = JsonObject[string];

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const old1 = (await mb.databases()).find((d) => d.name === '旧1（販売）')!.id;
  const make = async (name: string) =>
    (
      await mb.post<Card>('/api/card', {
        name: `${TAG} ${name}`,
        display: 'table',
        visualization_settings: {},
        collection_id: null,
        dataset_query: {
          database: old1,
          type: 'native',
          native: { query: 'SELECT count(*) FROM orders [[WHERE region = {{region}}]]', 'template-tags': { region: { id: 'r1', name: 'region', 'display-name': '地域', type: 'text' } } },
        },
      })
    ).id;
  id['注文の数'] = await make('注文の数');
  id['注文の額'] = await make('注文の額');
  id['在庫の数'] = await make('在庫の数');
  id['ダッシュボード'] = (await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 販売`, collection_id: null })).id as number;
  await mb.put(`/api/dashboard/${id['ダッシュボード']}`, {
    parameters: [{ id: 'p1', name: '地域', slug: 'region', type: 'string/=', sectionId: 'string' }],
    tabs: [
      { id: -1, name: '概要' },
      { id: -2, name: '明細' },
    ],
    dashcards: [
      { id: -1, card_id: id['注文の数'], dashboard_tab_id: -1, row: 0, col: 0, size_x: 6, size_y: 4, parameter_mappings: [mapping(id['注文の数']!)], series: [{ id: id['注文の額'] }], visualization_settings: {} },
      { id: -2, card_id: id['注文の額'], dashboard_tab_id: -2, row: 0, col: 0, size_x: 6, size_y: 4, parameter_mappings: [mapping(id['注文の額']!)], visualization_settings: {} },
    ],
  });
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  for (const done of pending.reverse()) await rollbackChanges(mb, done, opts, SITE);
  await cleanUp();
  await mb.logout();
});

describe('直した構成の出力から、ダッシュボード（区画・フィルター・タブ）を変える（v0.48）', () => {
  it('送る → もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる', async () => {
    const orig = shape(await dashboardNow());
    const x = await exportNow();
    const d = dashOf(x);
    d['parameters'] = [{ id: 'p1', name: '地域（販売）', slug: 'region', type: 'string/=', sectionId: 'string' }];
    const [first] = cardsOf(d);
    d['tabs'] = [(d['tabs'] as JsonObject[])[0]!, { id: -1, name: '在庫' }];
    d['dashcards'] = [
      { ...first!, card_id: id['在庫の数']!, parameter_mappings: [mapping(id['在庫の数']!)] },
      { card_id: id['注文の額']!, dashboard_tab_id: -1, row: 0, col: 0, size_x: 8, size_y: 3, parameter_mappings: [], visualization_settings: {}, series: [] },
    ];
    const done = await send(x);
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    expect(shape(await dashboardNow())).toEqual({
      tabs: [(orig.tabs as Json[])[0], '在庫'],
      dashcards: [
        { card: id['注文の額'], tab: '在庫', at: [0, 0, 8, 3], maps: [], series: [] },
        { card: id['在庫の数'], tab: '概要', at: [0, 0, 6, 4], maps: [mapping(id['在庫の数']!)], series: [id['注文の額']] },
      ],
      parameters: d['parameters'],
    });
    report.push(`## ダッシュボードの変更を送ったとき（${await mb.version()}）`, '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...done.results!.items.map(row), '');

    const again = await executeChanges(mb, done, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    report.push('もう一度送ると：', '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...again.items.map(row), '');

    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    const restored = await dashboardNow();
    expect(shape(restored)).toEqual(orig);
    report.push('元に戻すと：', '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...back.items.map(row), '');
    report.push(
      `元に戻したあとのタブの ID：${(restored['tabs'] as JsonObject[]).map((t) => `${String(t['name'])}=${String(t['id'])}`).join('、')}（消したタブと区画は別の ID で作り直され、中身は送る前と同じ）`,
      '',
    );

    const back2 = await rollbackChanges(mb, done, opts, SITE);
    expect(back2.items.every((i) => i.ok && i.done)).toBe(true);
    report.push('もう一度戻すと：', '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...back2.items.map(row), '');
  });

  it('アーカイブ → もう一度送ると送り直す（アーカイブ済みは読めない）→ 元に戻す', async () => {
    const x = await exportNow();
    dashOf(x)['archived'] = true;
    const done = await send(x);
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    await expect(dashboardNow()).rejects.toThrow();
    const again = await executeChanges(mb, done, opts);
    expect(again.items.map((i) => [i.ok, !!i.done])).toEqual([[true, false]]);
    report.push('アーカイブをもう一度送ると：', '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...again.items.map(row), '');
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect((await dashboardNow())['archived']).toBe(false);
  });
});
