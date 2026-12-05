// 結合テスト（4-1g、#70）：構成の出力（F-3）を直して読み込み、データの権限・コレクションの権限（0.48 の旧形式）の変更を検証環境の Metabase（v0.48）へ送り、元に戻す。
// 1. データの権限（SQL を外す、権限のないデータソースに足す）とコレクションの権限（read → write）を送る → もう一度送ると済んでいる
//    → 元に戻すと、出力し直した権限が出力したときと同じに戻る → もう一度戻すと済んでいる
// 2. OSS 版で変えられない download を直すと、送る前に止まる（v0.48.5 は送ると 402）
// グループは setup.py の「検証の閲覧者」を使い、コレクションはこのテストで作って終わりにアーカイブする。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/api/configRead';
import { executeChanges, prepareConfigChanges, rollbackChanges } from '../src/api/executor';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import type { ChangeRecord } from '../src/core/changePlan';
import { buildConfigExport } from '../src/core/configExport';
import type { JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const SITE = 'test-site-1';
const TAG = '[F-4g]';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
let group = '';
let col = '';
const db: Record<string, string> = {};
const pending: ChangeRecord[] = [];

async function cleanUp() {
  for (const c of await mb.get<JsonObject[]>('/api/collection')) if (String(c['name']).startsWith(TAG) && !c['archived']) await mb.put(`/api/collection/${String(c['id'])}`, { archived: true });
}
const exportNow = async () => buildConfigExport(await readConfig(mb, opts), await siteInfo(mb, SITE), new Date());
const send = async (text: string) => {
  const r = await prepareConfigChanges(mb, text, SITE, await executorOf(mb), new Date());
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
const table_ = (title: string, items: Item[]) => [
  title,
  '',
  '| 種類 | ID | 名前 | 結果 |',
  '|---|---|---|---|',
  ...items.map((i) => `| ${i.kind} | ${String(i.id)} | ${i.name} | ${i.ok ? (i.done ? '済んでいた（送らない）' : 'できた') : `失敗：${i.error ?? ''}`} |`),
  '',
];
const graphOf = async (path: string) => (await mb.get<JsonObject>(path))['groups'] as Record<string, Record<string, unknown>>;

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  group = String((await mb.get<JsonObject[]>('/api/permissions/group')).find((g) => g['name'] === '検証の閲覧者')!['id']);
  const dbs = await mb.databases();
  db['旧1'] = String(dbs.find((d) => d.name === '旧1（販売）')!.id);
  db['新3'] = String(dbs.find((d) => d.name === '新3（人事）')!.id);
  col = String((await mb.post<JsonObject>('/api/collection', { name: `${TAG} 権限の確かめ`, color: '#509EE3' }))['id']);
  // 作ったコレクションを、検証の閲覧者は読めるだけにしておく
  const cg = await mb.get<JsonObject>('/api/collection/graph');
  await mb.put('/api/collection/graph', { revision: cg['revision']!, groups: { [group]: { [col]: 'read' } } });
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  for (const done of pending.reverse()) await rollbackChanges(mb, done, opts, SITE);
  await cleanUp();
  await mb.logout();
});

describe('直した構成の出力から、権限を変える（v0.48）', () => {
  it('データの権限・コレクションの権限 → もう一度送ると済んでいる → 元に戻すと出力したときに戻る → もう一度戻すと済んでいる', async () => {
    const x = await exportNow();
    const original = structuredClone(x.permissions);
    const old1 = x.permissions.data[group]![db['旧1']!] as JsonObject;
    expect(old1['data']).toEqual({ schemas: 'all', native: 'write' });
    expect(x.permissions.data[group]![db['新3']!]).toBeUndefined();
    old1['data'] = { schemas: 'all', native: 'none' };
    x.permissions.data[group]![db['新3']!] = { data: { schemas: 'all' } };
    x.permissions.collections[group]![col] = 'write';
    const done = await send(JSON.stringify(x, null, 2));
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    const data = await graphOf('/api/permissions/graph');
    expect(data[group]![db['旧1']!]).toEqual({ data: { schemas: 'all' } });
    expect(data[group]![db['新3']!]).toEqual({ data: { schemas: 'all' } });
    expect((await graphOf('/api/collection/graph'))[group]![col]).toBe('write');
    report.push(`## 権限の変更を送ったとき（${await mb.version()}）`, '', ...table_('送ると：', done.results!.items));
    const again = await executeChanges(mb, done, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table_('もう一度送ると：', again.items));
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    report.push(...table_('元に戻すと：', back.items));
    const y = await exportNow();
    expect(y.permissions.data[group]).toEqual(original.data[group]);
    expect(y.permissions.collections[group]![col]).toBe('read');
    report.push('元に戻したあと、出力し直した「検証の閲覧者」の権限が、出力したときと同じに戻りました', '');
    const back2 = await rollbackChanges(mb, done, opts, SITE);
    expect(back2.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table_('もう一度戻すと：', back2.items));
  });

  it('download を直すと、送る前に止まる（OSS 版では送れない）', async () => {
    const x = await exportNow();
    const all = x.permissions.data['1']![db['旧1']!] as JsonObject;
    all['download'] = { schemas: 'none' };
    await expect(prepareConfigChanges(mb, JSON.stringify(x), SITE, await executorOf(mb), new Date())).rejects.toThrow('download は OSS 版では変えられません');
    report.push('download を直すと：送る前に止まりました（OSS 版では送れない）', '');
  });
});
