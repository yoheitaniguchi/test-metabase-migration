// 結合テスト（4-1e、#68）：構成の出力（F-3）を直して読み込み、コレクションの変更を検証環境の Metabase（v0.48）へ送り、元に戻す。
// 1. 名前・説明の変更と親の付け替え（一番上へ）を送る → もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる
// 2. 追加したコレクション（負の id）の中へ、コレクションと質問を追加し、いまある質問を動かす → 元に戻す（動かした質問を戻し、作ったものをアーカイブ）
// 3. アーカイブ（下のコレクションと中の質問も一緒にアーカイブされる）→ もう一度送ると済んでいる → 元に戻すと、下と中も戻る
// コレクションと質問はこのテストで作り、終わりにアーカイブする。CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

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
const TAG = '[F-4e]';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
const id: Record<string, number> = {};
const pending: ChangeRecord[] = [];

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const c of await mb.get<JsonObject[]>('/api/collection')) if (String(c['name']).startsWith(TAG) && !c['archived']) await mb.put(`/api/collection/${String(c['id'])}`, { archived: true });
}
const exportNow = async () => buildConfigExport(await readConfig(mb, opts), await siteInfo(mb, SITE), new Date());
const colOf = (x: ConfigExport, k: string) => x.collections.find((c) => c['id'] === id[k])!;
const colNow = (k: string) => mb.get<JsonObject>(`/api/collection/${id[k]}`);
const cardNow = (cid: number) => mb.get<JsonObject>(`/api/card/${cid}`);
const send = async (x: ConfigExport) => {
  const r = await prepareConfigChanges(mb, JSON.stringify(x, null, 2), SITE, await executorOf(mb), new Date());
  const done = { ...r, results: await executeChanges(mb, r, opts) };
  pending.push(done);
  return done;
};
const undo = async (done: ChangeRecord) => {
  const back = await rollbackChanges(mb, done, opts, SITE);
  pending.splice(pending.indexOf(done), 1);
  return back;
};
type Item = { kind: string; id: unknown; name: string; ok: boolean; done?: boolean; error?: string };
const table = (title: string, items: Item[]) => [
  title,
  '',
  '| 種類 | ID | 名前 | 結果 |',
  '|---|---|---|---|',
  ...items.map((i) => `| ${i.kind} | ${String(i.id)} | ${i.name} | ${i.ok ? (i.done ? '済んでいた（送らない）' : 'できた') : `失敗：${i.error ?? ''}`} |`),
  '',
];

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const make = async (name: string, parent: number | null = null) => (await mb.post<JsonObject>('/api/collection', { name: `${TAG} ${name}`, color: '#509EE3', parent_id: parent }))['id'] as number;
  id['販売'] = await make('販売');
  id['月次'] = await make('月次', id['販売']);
  id['在庫'] = await make('在庫');
  const old1 = (await mb.databases()).find((d) => d.name === '旧1（販売）')!.id;
  const card = async (name: string, collection: number) =>
    (await mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: collection, dataset_query: { database: old1, type: 'native', native: { query: 'SELECT 1' } } })).id;
  id['注文の数'] = await card('注文の数', id['販売']);
  id['月次の質問'] = await card('月次の質問', id['月次']);
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  for (const done of pending.reverse()) await rollbackChanges(mb, done, opts, SITE);
  await cleanUp();
  await mb.logout();
});

describe('直した構成の出力から、コレクションを変える（v0.48）', () => {
  it('名前・説明の変更と親の付け替え → もう一度送ると済んでいる → 元に戻す → もう一度戻すと済んでいる', async () => {
    const x = await exportNow();
    const original = structuredClone(x.fingerprints.collections);
    Object.assign(colOf(x, '在庫'), { name: `${TAG} 在庫（直した）`, description: 'F-4 で直した' });
    colOf(x, '月次')['location'] = '/';
    const done = await send(x);
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    expect(await colNow('月次')).toMatchObject({ location: '/', parent_id: null });
    expect(await colNow('在庫')).toMatchObject({ name: `${TAG} 在庫（直した）`, description: 'F-4 で直した' });
    report.push(`## コレクションの変更を送ったとき（${await mb.version()}）`, '', ...table('送ると：', done.results!.items));
    const again = await executeChanges(mb, done, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table('もう一度送ると：', again.items));
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect(await colNow('月次')).toMatchObject({ location: `/${id['販売']}/`, parent_id: id['販売'] });
    report.push(...table('元に戻すと：', back.items));
    const back2 = await rollbackChanges(mb, done, opts, SITE);
    expect(back2.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table('もう一度戻すと：', back2.items));
    const y = await exportNow();
    for (const k of ['販売', '月次', '在庫']) expect(y.fingerprints.collections[String(id[k])]).toBe(original[String(id[k])]);
    report.push('元に戻したあと、出力し直したコレクションの指紋が、出力したときと同じに戻りました', '');
  });

  it('追加したコレクションの中へ追加し、いまある質問を動かす → 元に戻す', async () => {
    const x = await exportNow();
    x.collections.push({ id: -1, name: `${TAG} 移行の作業用`, location: `/${id['販売']}/` }, { id: -2, name: `${TAG} 作業用の下`, location: '/-1/' });
    const copy: JsonObject = { ...x.cards.find((c) => c['id'] === id['注文の数'])!, name: `${TAG} 作業用の質問`, collection_id: -2 };
    delete copy['id'];
    x.cards.push(copy);
    x.cards.find((c) => c['id'] === id['注文の数'])!['collection_id'] = -1;
    const done = await send(x);
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    const [work, under, made] = done.results!.created!.map((c) => c.id);
    expect(await mb.get<JsonObject>(`/api/collection/${work}`)).toMatchObject({ location: `/${id['販売']}/` });
    expect(await mb.get<JsonObject>(`/api/collection/${under}`)).toMatchObject({ location: `/${id['販売']}/${work}/` });
    expect(await cardNow(id['注文の数']!)).toMatchObject({ collection_id: work });
    expect(await cardNow(made!)).toMatchObject({ collection_id: under });
    report.push(...table('追加したコレクションの中へ追加すると：', done.results!.items));
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect(await cardNow(id['注文の数']!)).toMatchObject({ collection_id: id['販売'], archived: false });
    for (const c of [work, under]) expect(await mb.get<JsonObject>(`/api/collection/${c}`)).toMatchObject({ archived: true });
    expect(await cardNow(made!)).toMatchObject({ archived: true });
    report.push(...table('元に戻すと：', back.items));
  });

  it('アーカイブ（下と中も一緒にアーカイブされる）→ もう一度送ると済んでいる → 元に戻すと下と中も戻る', async () => {
    const x = await exportNow();
    colOf(x, '販売')['archived'] = true;
    const done = await send(x);
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    expect(await colNow('月次')).toMatchObject({ archived: true });
    expect(await cardNow(id['月次の質問']!)).toMatchObject({ archived: true });
    const again = await executeChanges(mb, done, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect(await colNow('月次')).toMatchObject({ archived: false });
    expect(await cardNow(id['月次の質問']!)).toMatchObject({ archived: false });
    report.push(...table('アーカイブを送ると（下のコレクションと中の質問も一緒にアーカイブされ、元に戻すと戻る）：', done.results!.items));
  });
});
