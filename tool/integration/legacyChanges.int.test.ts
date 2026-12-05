// 結合テスト（4-1f、#69）：構成の出力（F-3）を直して読み込み、セグメント・メトリック（0.48 の旧形式）の変更を検証環境の Metabase（v0.48）へ送り、元に戻す。
// 1. 名前・説明・定義の変更とアーカイブ → もう一度送ると済んでいる → 元に戻すと、出力し直した指紋が出力したときと同じに戻る → もう一度戻すと済んでいる
// 2. 追加 → 元に戻すとアーカイブ
// 変更・アーカイブ・元に戻すには、ツールが理由の文（revision_message）を付ける（ないと 400）。
// セグメント・メトリックはこのテストで作り、終わりにアーカイブする。CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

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
const TAG = '[F-4f]';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
const id: Record<string, number> = {};
let table = 0;
const fields: number[] = [];
const pending: ChangeRecord[] = [];

async function cleanUp() {
  for (const k of ['segment', 'metric'])
    for (const x of await mb.get<JsonObject[]>(`/api/${k}`))
      if (String(x['name']).startsWith(TAG) && !x['archived']) await mb.put(`/api/${k}/${String(x['id'])}`, { archived: true, revision_message: '結合テストの片付け' });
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
const notNull = (f: number) => ({ 'source-table': table, filter: ['not-null', ['field', f, null]] });

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const old1 = (await mb.databases()).find((d) => d.name === '旧1（販売）')!.id;
  const md = await mb.get<{ tables: { id: number; fields: { id: number }[] }[] }>(`/api/database/${old1}/metadata`);
  table = md.tables[0]!.id;
  fields.push(...md.tables[0]!.fields.slice(0, 2).map((f) => f.id));
  id['セグメント'] = (await mb.post<JsonObject>('/api/segment', { name: `${TAG} 有効な行`, table_id: table, definition: notNull(fields[0]!) }))['id'] as number;
  id['メトリック'] = (await mb.post<JsonObject>('/api/metric', { name: `${TAG} 行の数`, table_id: table, definition: { 'source-table': table, aggregation: [['count']] } }))['id'] as number;
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  for (const done of pending.reverse()) await rollbackChanges(mb, done, opts, SITE);
  await cleanUp();
  await mb.logout();
});

describe('直した構成の出力から、セグメント・メトリックを変える（v0.48）', () => {
  it('変更・アーカイブ → もう一度送ると済んでいる → 元に戻すと指紋が戻る → もう一度戻すと済んでいる', async () => {
    const x = await exportNow();
    const original = { s: x.fingerprints.segments[String(id['セグメント'])], m: x.fingerprints.metrics[String(id['メトリック'])] };
    expect(original.s && original.m).toBeTruthy();
    Object.assign(x.segments.find((s) => s['id'] === id['セグメント'])!, { name: `${TAG} 有効な行（直した）`, description: 'F-4 で直した', definition: notNull(fields[1]!) });
    x.metrics.find((m) => m['id'] === id['メトリック'])!['archived'] = true;
    const done = await send(JSON.stringify(x, null, 2));
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    expect(await mb.get<JsonObject>(`/api/segment/${id['セグメント']}`)).toMatchObject({ name: `${TAG} 有効な行（直した）`, definition: notNull(fields[1]!) });
    expect((await mb.get<JsonObject>(`/api/metric/${id['メトリック']}`))['archived']).toBe(true);
    report.push(`## セグメント・メトリックの変更を送ったとき（${await mb.version()}）`, '', ...table_('送ると：', done.results!.items));
    const again = await executeChanges(mb, done, opts);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table_('もう一度送ると：', again.items));
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    report.push(...table_('元に戻すと：', back.items));
    const y = await exportNow();
    expect(y.fingerprints.segments[String(id['セグメント'])]).toBe(original.s);
    expect(y.fingerprints.metrics[String(id['メトリック'])]).toBe(original.m);
    report.push('元に戻したあと、出力し直したセグメント・メトリックの指紋が、出力したときと同じに戻りました', '');
    const back2 = await rollbackChanges(mb, done, opts, SITE);
    expect(back2.items.every((i) => i.ok && i.done)).toBe(true);
    report.push(...table_('もう一度戻すと：', back2.items));
  });

  it('追加 → 元に戻すとアーカイブ', async () => {
    const x = await exportNow();
    x.segments.push({ name: `${TAG} 新しいセグメント`, table_id: table, definition: notNull(fields[1]!) });
    x.metrics.push({ name: `${TAG} 新しいメトリック`, table_id: table, definition: { 'source-table': table, aggregation: [['distinct', ['field', fields[0]!, null]]] } });
    const done = await send(JSON.stringify(x));
    expect(done.results!.items.filter((i) => !i.ok)).toEqual([]);
    const made = done.results!.created!;
    expect(made.map((m) => m.kind)).toEqual(['segment', 'metric']);
    report.push(...table_('追加すると：', done.results!.items));
    const back = await undo(done);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    for (const m of made) expect((await mb.get<JsonObject>(`/api/${m.kind}/${m.id}`))['archived']).toBe(true);
    report.push(...table_('元に戻すと：', back.items));
  });
});
