// 結合テスト（3-3b、#47）：移行後の確認を、画面と同じ関数で、検証環境の Metabase（v0.48）に対して通す。
// スナップショット → 付け替え（画面の実行器）→ 確認 で違いがないこと。わざと差を作ったとき（新 DB に行を足す）に差として出ること。
// 別のサイトのスナップショットでは確認しないこと（F-6）。
// CI では動かさない。2 サイトの検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// わざと差を作るために、新1 のデータの DB（data-new-1）に psql で 1 行足し、終わりに消す。接続先と管理者は検証環境の架空の値

import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeSite, rollback, runCards } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { cardsUsing, checkSync, takeSnapshot } from '../src/api/queryRun';
import { executorOf, siteInfo } from '../src/api/site';
import { cardsNow, databasesNow, detailText, KIND_LABEL, problemCount, snapshotProblem, sortChecks } from '../src/app/checkModel';
import { makeBackup, parseBackup, type Backup } from '../src/core/backup';
import { emptyOverrides } from '../src/core/mapping';
import { compareSnapshots, parseSnapshot, type CheckReport, type QuerySnapshot } from '../src/core/queryCheck';
import { buildSitePlan } from '../src/core/sitePlan';
import type { Card, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const URL2 = env['MB_TEST_URL_2'] ?? 'http://localhost:3001';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const DB_PASSWORD = env['MB_TEST_DB_PASSWORD'] ?? 'dbpass';
const NEW1_PORT = env['MB_TEST_NEW1_PG_PORT'] ?? '15421'; // docker-compose.yml の data-new-1
const TAG = '[移行後の確認]';
const EXTRA_ID = 900047; // わざと足す行の ID
const opts = { concurrency: 2, timeoutMs: 60000, shouldStop: () => false, onProgress: () => {} };
const runOpts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
let old1 = 0;
let new1 = 0;
let pending: Backup | null = null;

// 新1 のデータの DB に SQL を流す（わざと差を作るため）
const psql = (sql: string) =>
  new Promise<string>((resolve, reject) =>
    execFile('psql', ['-h', '127.0.0.1', '-p', NEW1_PORT, '-U', 'dbuser', '-d', 'data_new_1', '-Atc', sql], { env: { PATH: env['PATH'] ?? '', PGPASSWORD: DB_PASSWORD } }, (e, out, err) =>
      e ? reject(new Error(`psql：${err || e.message}`)) : resolve(out.trim()),
    ),
  );

async function cleanUp() {
  const tagged = (n: string) => [TAG, '[結合]', '[2サイト]', '[スクリプト]', '[突き合わせ]', '[質問の実行]'].some((t) => n.startsWith(t));
  for (const c of await mb.get<Card[]>('/api/card')) if (tagged(c.name) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
}

const table = (r: CheckReport) => [
  '| 区分 | 質問 | 移行前の行数 | 移行後の行数 | 違い |',
  '|---|---|---|---|---|',
  ...sortChecks(r.cards).map((c) => `| ${c.kinds.map((k) => KIND_LABEL[k]).join('・')} | ${c.name} | ${c.before?.rowCount ?? '—'} | ${c.after?.rowCount ?? '—'} | ${detailText(c) || '—'} |`),
];

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await psql(`DELETE FROM orders WHERE id = ${EXTRA_ID}`);
  await cleanUp();
  const dbs = await mb.databases();
  old1 = dbs.find((d) => d.name === '旧1（販売）')!.id;
  new1 = dbs.find((d) => d.name === '新1（販売）')!.id;
  const md = await mb.metadata(old1);
  const orders = md.tables.find((t) => t.schema === 'public' && t.name === 'orders')!;
  const fid = (t: string, f: string) => md.tables.find((x) => x.schema === 'public' && x.name === t)!.fields.find((x) => x.name === f)!.id;
  const post = (name: string, query: JsonObject) =>
    mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: old1, ...query } });
  await post('都道府県ごとの注文数', { type: 'query', query: { 'source-table': orders.id, aggregation: [['count']], breakout: [['field', fid('customers', 'prefecture'), { 'source-field': fid('orders', 'customer_id') }]] } });
  await post('注文の明細', { type: 'native', native: { query: 'SELECT id, quantity FROM orders' } });
  await post('2500 行', { type: 'native', native: { query: 'SELECT n FROM generate_series(1, 2500) AS n' } });
  await post('必須の変数がない SQL', { type: 'native', native: { query: 'SELECT * FROM orders WHERE id = {{id}}', 'template-tags': { id: { id: 'a1b2c3d4-0000-4000-8000-000000000047', name: 'id', 'display-name': 'id', type: 'number', required: true } } } });
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  await psql(`DELETE FROM orders WHERE id = ${EXTRA_ID}`).catch(() => {});
  if (!mb) return;
  if (pending) await rollback(mb, pending, runOpts, 'test-site-1');
  await cleanUp();
  await mb.logout();
});

describe('移行後の確認（スナップショット → 付け替え → 確認）', () => {
  let before: QuerySnapshot;

  it('付け替えの前にスナップショットを取り、保存して読み戻せる', async () => {
    const site = await siteInfo(mb, 'test-site-1');
    const cards = (await cardsUsing(mb, [old1])).filter((c) => c.name.startsWith(TAG));
    expect(cards).toHaveLength(4);
    before = parseSnapshot(JSON.stringify(await takeSnapshot(mb, '移行前', site, await mb.version(), cards, opts)));
    expect(before.cards.map((c) => c.result.status)).toEqual(['completed', 'completed', 'completed', 'needs-review']); // 必須の変数に値がない SQL は実行せず要確認（3-4）
    expect(snapshotProblem(before, site)).toBeNull();
  });

  it('別のサイトのスナップショットでは確認しない（F-6）', async () => {
    const mb2 = await Metabase.login(URL2, null, EMAIL, PASSWORD);
    try {
      const why = snapshotProblem(before, await siteInfo(mb2, 'test-site-2'));
      expect(why).toContain('別の Metabase なので、確認しません');
      report.push(`別のサイト（test-site-2）で読み込んだとき：「${why}」`, '');
    } finally {
      await mb2.logout();
    }
  });

  it('付け替えたあとの確認で違いがない。新 DB に行を足すと、行数の違いとして出る', async () => {
    // 付け替え（画面の実行器）。旧1 → 新1
    const md = await mb.metadata(new1);
    const sp = buildSitePlan([{ oldDb: { id: old1, name: '旧1（販売）' }, newDb: { id: new1, name: '新1（販売）' }, source: await extractOld(mb, old1, () => {}), newMd: md, overrides: emptyOverrides(), excluded: new Set(), include: true }]).plan;
    expect(sp.stops).toEqual([]);
    const site = await siteInfo(mb, 'test-site-1');
    const backup = makeBackup(sp, site, await executorOf(mb), new Date());
    const ids = sp.pairs.flatMap((p) => p.plan.cards.map((c) => c.card.id));
    const log = await executeSite(mb, sp, await runCards(mb, ids, '書き換える前の実行', runOpts), runOpts, { site, records: [] });
    pending = parseBackup(JSON.stringify({ ...backup, results: log }));
    expect(log.items.filter((i) => !i.ok)).toEqual([]);

    // 確認（画面と同じ順：同期を確かめてから、移行前のスナップショットの質問を実行して比べる）
    const now = await mb.get<JsonObject[]>('/api/card');
    const dbs = databasesNow(before, now);
    expect(dbs).toEqual([new1]);
    expect(await checkSync(mb, dbs)).toEqual({ ready: true, waiting: [] });
    const after = await takeSnapshot(mb, '移行後', site, await mb.version(), cardsNow(before, now), opts);
    expect(after.cards.every((c) => c.databaseId === new1)).toBe(true);
    const r = compareSnapshots(before, after);
    expect(problemCount(r)).toBe(0);
    expect(r.counts).toMatchObject({ same: 3, 'needs-review': 1, 'both-failed': 0, rows: 0, columns: 0, broke: 0 });
    report.push(`## 移行後の確認（${await mb.version()}）`, '', '### スナップショット → 付け替え（旧1 → 新1）→ 確認', '', ...table(r), '');

    // わざと差を作る：新1 の orders に 1 行足す
    await psql(`INSERT INTO orders SELECT ${EXTRA_ID}, customer_id, product_id, quantity, ordered_at FROM orders ORDER BY id LIMIT 1`);
    const r2 = compareSnapshots(before, await takeSnapshot(mb, '移行後', site, await mb.version(), cardsNow(before, now), opts));
    const of = (name: string) => r2.cards.find((c) => c.name === `${TAG} ${name}`)!;
    expect(of('注文の明細').kinds).toEqual(['rows']);
    expect(of('注文の明細').rows).toMatchObject({ diff: 1, exact: true });
    expect(of('都道府県ごとの注文数').kinds).toEqual(['same']); // 足した行は、すでにある都道府県の注文なので、行（都道府県）の数は変わらない
    expect(of('2500 行').kinds).toEqual(['same']);
    expect(problemCount(r2)).toBe(1);
    report.push('### わざと差を作ったとき（新1 の orders に 1 行足す）', '', ...table(r2), '');
    await psql(`DELETE FROM orders WHERE id = ${EXTRA_ID}`);

    // 元に戻す
    const back = await rollback(mb, pending, runOpts, 'test-site-1');
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    pending = null;
  });
});
