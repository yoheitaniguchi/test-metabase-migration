// 結合テスト（3-3a、#46）：質問の実行とスナップショットを、検証環境の Metabase（v0.48）の実際の応答で確かめる。
// 2000 行を超える質問（行が切られるので数え直す）、失敗する質問、同期の確かめ、同じものを 2 回取って比べると違いがないこと。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。接続先と管理者は検証環境の架空の値

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Metabase } from '../src/api/metabase';
import { cardsUsing, checkSync, takeSnapshot } from '../src/api/queryRun';
import { siteInfo } from '../src/api/site';
import { compareSnapshots, parseSnapshot } from '../src/core/queryCheck';
import type { Card } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const TAG = '[質問の実行]';
const report: string[] = [];
let mb: Metabase;
let old1 = 0;

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
}

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  old1 = (await mb.databases()).find((d) => d.name === '旧1（販売）')!.id;
  const native = (name: string, query: string) =>
    mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: old1, type: 'native', native: { query } } });
  await native('2500 行', 'SELECT n, n::text AS t FROM generate_series(1, 2500) AS n');
  await native('失敗する', 'SELECT * FROM nothing_here');
  await native('注文', 'SELECT id, quantity FROM orders');
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  await cleanUp();
  await mb.logout();
});

describe('質問の実行とスナップショット（v0.48 の実際の応答）', () => {
  it('同期が済んでいることを確かめ、旧1 を使う質問を実行してスナップショットを取る', async () => {
    expect(await checkSync(mb, [old1])).toEqual({ ready: true, waiting: [] });
    const cards = (await cardsUsing(mb, [old1])).filter((c) => c.name.startsWith(TAG));
    expect(cards).toHaveLength(3);
    const site = await siteInfo(mb, 'test-site-1');
    const opts = { concurrency: 2, timeoutMs: 60000, shouldStop: () => false, onProgress: () => {} };
    const before = parseSnapshot(JSON.stringify(await takeSnapshot(mb, '移行前', site, await mb.version(), cards, opts)));
    const by = (name: string) => before.cards.find((c) => c.name === `${TAG} ${name}`)!.result;
    // 2000 行で切られるので、件数を数える問い合わせで数え直す
    expect(by('2500 行')).toMatchObject({ status: 'completed', rowCount: 2500, rowCountExact: true, columns: [{ name: 'n', baseType: 'type/Integer' }, { name: 't', baseType: 'type/Text' }] });
    expect(by('失敗する')).toMatchObject({ status: 'failed', rowCount: null });
    expect(by('失敗する').error).toContain('nothing_here');
    expect(by('注文')).toMatchObject({ status: 'completed', rowCountExact: true });

    // 何も変えずにもう一度取って比べると、違いがない（失敗する質問は両方エラー）
    const after = await takeSnapshot(mb, '移行後', site, await mb.version(), cards, opts);
    const r = compareSnapshots(before, after);
    expect(r.counts).toMatchObject({ same: 2, 'both-failed': 1, rows: 0, columns: 0, broke: 0 });
    report.push(
      `## 質問の実行（${await mb.version()}）`,
      '',
      '| 質問 | 状態 | 行数 | 正確か | 列 | かかった時間 |',
      '|---|---|---|---|---|---|',
      ...before.cards.map((c) => `| ${c.name} | ${c.result.status} | ${c.result.rowCount ?? '—'} | ${c.result.rowCountExact ? 'はい' : 'いいえ'} | ${(c.result.columns ?? []).map((x) => `${x.name}:${x.baseType}`).join(', ') || '—'} | ${c.result.ms} ms |`),
      '',
      `同じものをもう一度取って比べた区分：${JSON.stringify(r.counts)}`,
    );
  });
});
