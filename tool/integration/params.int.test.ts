// 結合テスト（3-4、#48）：パラメータ付きの質問と、SQL が参照する質問（{{#}}）を、検証環境の Metabase（v0.48）で確かめる。
// 既定値・ダッシュボードの値で実行できること、値が決まらない質問を要確認にすること、
// 参照先が付け替えの対象外のデータソースを向いているもの・別のデータソースを参照して前から通らないもの（#40）を、本当のエラーと見分けること。
// 付け替えは、質問のデータソースを新1 に書き換えて模す（参照先の 1 つだけ旧1 に残す）。作った質問とダッシュボードは終わりにアーカイブする。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。接続先と管理者は検証環境の架空の値

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Metabase } from '../src/api/metabase';
import { cardsUsing, databaseNames, takeSnapshot } from '../src/api/queryRun';
import { siteInfo } from '../src/api/site';
import { cardsNow, detailText, KIND_LABEL, rowsText, sortChecks } from '../src/app/checkModel';
import { compareSnapshots, parseSnapshot, type CheckReport } from '../src/core/queryCheck';
import type { Card, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const TAG = '[パラメータ]';
const opts = { concurrency: 1, timeoutMs: 60000, shouldStop: () => false, onProgress: () => {} };
const report: string[] = [];
let mb: Metabase;
let old1 = 0;
let old2 = 0;
let new1 = 0;
const id: Record<string, number> = {};

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.get<JsonObject[]>('/api/dashboard')) if (String(d['name']).startsWith(TAG) && !d['archived']) await mb.put(`/api/dashboard/${String(d['id'])}`, { archived: true });
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(48000 + n).padStart(12, '0')}`;
const tag = (n: number, name: string, t: JsonObject) => ({ [name]: { id: uuid(n), name, 'display-name': name, ...t } });
const ref = (n: number, cardId: number) => tag(n, `#${cardId}`, { type: 'card', 'card-id': cardId });

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const dbs = await mb.databases();
  old1 = dbs.find((d) => d.name === '旧1（販売）')!.id;
  old2 = dbs.find((d) => d.name === '旧2（在庫）')!.id;
  new1 = dbs.find((d) => d.name === '新1（販売）')!.id;
  const native = async (key: string, query: string, tags: JsonObject = {}, db = old1) =>
    (id[key] = (await mb.post<Card>('/api/card', { name: `${TAG} ${key}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: db, type: 'native', native: { query, 'template-tags': tags } } })).id);
  await native('既定値', 'SELECT count(*) AS n FROM orders WHERE quantity >= {{q}}', tag(1, 'q', { type: 'number', default: '3' }));
  await native('ダッシュボードの値', 'SELECT count(*) AS n FROM customers WHERE prefecture = {{p}}', tag(2, 'p', { type: 'text', required: true }));
  await native('値が決まらない', 'SELECT * FROM orders WHERE id = {{id}}', tag(3, 'id', { type: 'number', required: true }));
  await native('参照先（一緒に付け替える）', 'SELECT id FROM orders');
  await native('参照先（付け替えない）', 'SELECT id FROM orders');
  await native('参照先（旧2）', 'SELECT 1 AS n', {}, old2);
  await native('同じデータソースを参照', `SELECT count(*) AS n FROM {{#${id['参照先（一緒に付け替える）']}}} x`, ref(4, id['参照先（一緒に付け替える）']!));
  await native('付け替えない質問を参照', `SELECT count(*) AS n FROM {{#${id['参照先（付け替えない）']}}} x`, ref(5, id['参照先（付け替えない）']!));
  await native('別のデータソースを参照', `SELECT count(*) AS n FROM {{#${id['参照先（旧2）']}}} x`, ref(6, id['参照先（旧2）']!));
  await native('本当のエラー', 'SELECT * FROM nothing_here');
  // ダッシュボード：フィルター（既定値 東京都）を「ダッシュボードの値」の変数 p につなぐ
  const d = await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 販売`, collection_id: null });
  const card = id['ダッシュボードの値']!;
  await mb.put(`/api/dashboard/${String(d['id'])}`, {
    parameters: [{ id: 'p48', name: '都道府県', slug: 'pref', type: 'string/=', default: ['東京都'] }],
    dashcards: [{ id: -1, card_id: card, row: 0, col: 0, size_x: 4, size_y: 4, parameter_mappings: [{ parameter_id: 'p48', card_id: card, target: ['variable', ['template-tag', 'p']] }] }],
  });
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  await cleanUp();
  await mb.logout();
});

const table = (r: CheckReport) => [
  '| 区分 | 質問 | 移行前 | 移行後 | 説明 |',
  '|---|---|---|---|---|',
  ...sortChecks(r.cards).map((c) => `| ${c.kinds.map((k) => KIND_LABEL[k]).join('・')} | ${c.name.slice(TAG.length + 1)} | ${rowsText(c.before)} | ${rowsText(c.after)} | ${detailText(c).replace(/\s+/g, ' ') || '—'} |`),
];

describe('パラメータ付きの質問と {{#}} の参照先（v0.48）', () => {
  it('値を決めて実行し、要確認・参照先違い・本当のエラーを見分ける', async () => {
    const site = await siteInfo(mb, 'test-site-1');
    const cards = (await cardsUsing(mb, [old1])).filter((c) => c.name.startsWith(TAG));
    const before = parseSnapshot(JSON.stringify(await takeSnapshot(mb, '移行前', site, await mb.version(), cards, opts)));
    const of = (s: typeof before, key: string) => s.cards.find((c) => c.id === id[key])!;
    expect(of(before, '既定値')).toMatchObject({ result: { status: 'completed' }, params: { source: 'default', values: [{ name: 'q', value: '3' }] } });
    expect(of(before, 'ダッシュボードの値')).toMatchObject({ result: { status: 'completed', rowCount: 1 }, params: { source: 'dashboard', dashboard: { name: `${TAG} 販売` }, values: [{ name: 'p', value: ['東京都'] }] } });
    expect(of(before, '値が決まらない').result).toMatchObject({ status: 'needs-review', error: expect.stringContaining('「id」') });
    expect(of(before, '同じデータソースを参照').result.status).toBe('completed');
    expect(of(before, '別のデータソースを参照')).toMatchObject({ result: { status: 'failed' }, refs: [{ id: id['参照先（旧2）'], databaseId: old2, databaseName: '旧2（在庫）' }] });

    // 付け替えを模す：「参照先（付け替えない）」だけ旧1 に残し、ほかは新1 にする
    for (const c of before.cards)
      if (c.id !== id['参照先（付け替えない）']) {
        const card = await mb.get<Card>(`/api/card/${c.id}`);
        await mb.put(`/api/card/${c.id}`, { dataset_query: { ...card.dataset_query, database: new1 } });
      }
    const now = await mb.get<JsonObject[]>('/api/card');
    const names = await databaseNames(mb);
    const after = await takeSnapshot(mb, '移行後', site, await mb.version(), cardsNow(before, now, (x) => names.get(x)), opts);
    const r = compareSnapshots(before, after);
    const check = (key: string) => r.cards.find((c) => c.id === id[key])!;
    expect(check('既定値').kinds).toEqual(['same']);
    expect(check('ダッシュボードの値')).toMatchObject({ kinds: ['same'], params: { source: 'dashboard' } });
    expect(check('値が決まらない').kinds).toEqual(['needs-review']);
    expect(check('同じデータソースを参照').kinds).toEqual(['same']);
    expect(check('付け替えない質問を参照')).toMatchObject({ kinds: ['broke'], cause: 'ref-not-switched', refs: [{ databaseId: old1, databaseName: '旧1（販売）' }] });
    expect(check('別のデータソースを参照')).toMatchObject({ kinds: ['both-failed'], cause: 'ref-other-db' });
    expect(check('本当のエラー').kinds).toEqual(['both-failed']);
    expect(check('本当のエラー').cause).toBeUndefined();
    report.push(`## パラメータ付きの質問と {{#}} の参照先（${await mb.version()}）`, '', ...table(r), '');
  });
});
