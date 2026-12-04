// 結合テスト（4-1b、#65）：構成の出力（F-3）を直して読み込み、質問・モデルの変更を検証環境の Metabase（v0.48）へ送り、元に戻す。
// 1. 出力したあとに質問を実行しても、「出力のあとに変わった」とはみなさない（指紋は毎回変わる項目を除いた中身）
// 2. 直した出力から変更・アーカイブ・追加を作って送り、元に戻すと、出力し直したときの指紋が出力したときと同じに戻る
// 3. 出力したあとにサイトで変わった質問を直していれば止める
// 質問はこのテストで作り、終わりにアーカイブする。CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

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
const TAG = '[F-4b]';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
const id: Record<string, number> = {};
let done: ChangeRecord | null = null;
let undone = false;

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
}
const exportNow = async () => buildConfigExport(await readConfig(mb, opts), await siteInfo(mb, SITE), new Date());
const cardOf = (x: ConfigExport, cardId: number) => x.cards.find((c) => c['id'] === cardId)!;

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const old1 = (await mb.databases()).find((d) => d.name === '旧1（販売）')!.id;
  const native = (sql: string) => ({ database: old1, type: 'native', native: { query: sql } });
  const make = async (name: string, extra: JsonObject = {}) =>
    (await mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: native('SELECT count(*) FROM orders'), ...extra })).id;
  id['質問'] = await make('注文の数');
  id['モデル'] = await make('注文のモデル', { type: 'model', dataset: true, dataset_query: native('SELECT * FROM orders') });
  id['写す元'] = await make('在庫の数');
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  if (done && !undone) await rollbackChanges(mb, done, opts, SITE);
  await cleanUp();
  await mb.logout();
});

describe('直した構成の出力から、質問・モデルを変える（v0.48）', () => {
  it('変更・アーカイブ・追加を送り、元に戻すと出力したときの中身に戻る', async () => {
    const x = await exportNow();
    const original = structuredClone(x.fingerprints.cards);
    // 出力のあとに質問を実行しても、変わったとはみなさない
    await mb.post(`/api/card/${id['質問']}/query`, {});

    const q = cardOf(x, id['質問']!);
    q['description'] = 'F-4 で直した';
    (q['dataset_query'] as { native: { query: string } }).native.query = 'SELECT count(*) AS n FROM orders WHERE quantity > 0';
    cardOf(x, id['モデル']!)['archived'] = true;
    const copy: JsonObject = { ...cardOf(x, id['写す元']!), name: `${TAG} 在庫の数（写し）` };
    delete copy['id'];
    x.cards.push(copy);

    const r = await prepareConfigChanges(mb, JSON.stringify(x, null, 2), SITE, await executorOf(mb), new Date());
    expect(r.changes.map((c) => [c.op, 'id' in c ? (c.id ?? null) : null])).toEqual([
      ['update', id['質問']],
      ['archive', id['モデル']],
      ['create', null],
    ]);
    const log = await executeChanges(mb, r, opts);
    done = { ...r, results: log };
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    const made = log.created![0]!.id;
    const card = await mb.get<JsonObject>(`/api/card/${id['質問']}`);
    expect(card['description']).toBe('F-4 で直した');
    expect((await mb.get<JsonObject>(`/api/card/${id['モデル']}`))['archived']).toBe(true);
    expect(await mb.get<JsonObject>(`/api/card/${made}`)).toMatchObject({ name: `${TAG} 在庫の数（写し）`, archived: false });
    report.push(`## 直した構成の出力から送ったとき（${await mb.version()}）`, '', '| 種類 | ID | 名前 | 結果 |', '|---|---|---|---|', ...log.items.map((i) => `| ${i.kind} | ${i.id} | ${i.name} | ${i.ok ? 'できた' : `失敗：${i.error ?? ''}`} |`), '');

    const back = await rollbackChanges(mb, done, opts, SITE);
    undone = true;
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    // 出力し直すと、直した質問・アーカイブしたモデルは出力したときと同じ中身に戻る。追加したものはアーカイブで出力に出ない
    const y = await exportNow();
    for (const k of ['質問', 'モデル', '写す元']) expect(y.fingerprints.cards[String(id[k])]).toBe(original[String(id[k])]);
    expect(y.fingerprints.cards[String(made)]).toBeUndefined();
    report.push('元に戻したあと、出力し直した質問・モデルの指紋が、出力したときと同じに戻りました', '');
  });

  it('出力したあとにサイトで変わった質問を直していれば止める', async () => {
    const x = await exportNow();
    await mb.put(`/api/card/${id['質問']}`, { description: 'ほかの人が直した' });
    cardOf(x, id['質問']!)['name'] = `${TAG} 注文の数（直し）`;
    await expect(prepareConfigChanges(mb, JSON.stringify(x), SITE, await executorOf(mb), new Date())).rejects.toThrow('出力したあとにサイトで変わっています');
    await mb.put(`/api/card/${id['質問']}`, { description: null });
  });
});
