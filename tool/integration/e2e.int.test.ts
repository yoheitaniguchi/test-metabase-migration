// 結合テスト（3-5b、#50）：代表ダッシュボードの E2E（e2e/dashboards.ts）を、検証環境の Metabase（v0.48）に対して、付け替えの前後に流す。
// 1. 移行前（旧1）と、付け替え（画面の実行器。権限も新に移す）のあとで、テスト用の一般ユーザーで開くと、エラーの表示がなく、どの区画も描画される。
//    スクリーンショットは同じ名前の規則で保存され、並べた HTML ができる。パスワードは出力・結果に残らない
// 2. わざと壊した質問（ない表を読む SQL）、一般ユーザーが見られないコレクションの質問を載せた区画、開けないダッシュボードは、問題として出る
// 質問・ダッシュボード・コレクションはこのテストで作り、終わりに元に戻してアーカイブする。一般ユーザーは setup.py で作る（架空のもの）。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// MB_TEST_E2E_OUT を指定すると、スクリーンショットと見比べの HTML をそこに残す（既定は一時フォルダで、終わりに消す）

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeSite, rollback, runCards } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import { makeBackup, parseBackup, type Backup } from '../src/core/backup';
import { parseRun, runProblems, type E2eRun } from '../src/core/dashboardE2e';
import { emptyOverrides } from '../src/core/mapping';
import { buildSitePlan } from '../src/core/sitePlan';
import type { Card, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const USER_EMAIL = env['MB_TEST_USER_EMAIL'] ?? 'viewer@example.com'; // setup.py のテスト用一般ユーザー
const USER_PASSWORD = env['MB_TEST_USER_PASSWORD'] ?? 'test-user-pass-1';
const TAG = '[代表]';
const runOpts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
let old1 = 0;
let new1 = 0;
let pending: Backup | null = null;
let work = '';
const id: Record<string, number> = {};

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.get<JsonObject[]>('/api/dashboard')) if (String(d['name']).startsWith(TAG) && !d['archived']) await mb.put(`/api/dashboard/${String(d['id'])}`, { archived: true });
  for (const c of await mb.get<JsonObject[]>('/api/collection')) if (String(c['name']).startsWith(TAG) && !c['archived']) await mb.put(`/api/collection/${String(c['id'])}`, { archived: true });
}

const native = async (key: string, query: string, display: string, viz: JsonObject = {}, collection: number | null = null) =>
  (id[key] = (await mb.post<Card>('/api/card', { name: `${TAG} ${key}`, display, visualization_settings: viz, collection_id: collection, dataset_query: { database: old1, type: 'native', native: { query } } })).id);

const text = (row: number, t: string) => ({
  card_id: null,
  row,
  col: 0,
  size_x: 12,
  size_y: 1,
  visualization_settings: { virtual_card: { name: null, display: 'text', visualization_settings: {}, dataset_query: {}, archived: false }, text: t },
});

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const dbs = await mb.databases();
  old1 = dbs.find((d) => d.name === '旧1（販売）')!.id;
  new1 = dbs.find((d) => d.name === '新1（販売）')!.id;
  // 代表ダッシュボード：数値・折れ線・棒・表・テキストの区画。2 つめはタブ付き
  await native('注文の数', 'SELECT count(*) AS n FROM orders', 'scalar');
  await native('月ごとの注文', "SELECT date_trunc('month', ordered_at) AS m, count(*) AS n FROM orders GROUP BY 1 ORDER BY 1", 'line', { 'graph.dimensions': ['m'], 'graph.metrics': ['n'] });
  await native('都道府県ごとの顧客', 'SELECT prefecture, count(*) AS n FROM customers GROUP BY 1 ORDER BY 1', 'bar', { 'graph.dimensions': ['prefecture'], 'graph.metrics': ['n'] });
  await native('商品の一覧', 'SELECT id, name, category, price FROM products ORDER BY id', 'table');
  id['販売'] = Number((await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 販売`, collection_id: null }))['id']);
  await mb.put(`/api/dashboard/${id['販売']}`, {
    dashcards: [
      { id: -1, ...text(0, '販売の代表ダッシュボード（検証環境）') },
      { id: -2, card_id: id['注文の数'], row: 1, col: 0, size_x: 4, size_y: 3 },
      { id: -3, card_id: id['月ごとの注文'], row: 1, col: 4, size_x: 8, size_y: 5 },
      { id: -4, card_id: id['都道府県ごとの顧客'], row: 4, col: 0, size_x: 4, size_y: 5 },
      { id: -5, card_id: id['商品の一覧'], row: 6, col: 4, size_x: 8, size_y: 5 },
    ],
  });
  id['タブ'] = Number((await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 販売（タブ）`, collection_id: null }))['id']);
  await mb.put(`/api/dashboard/${id['タブ']}`, {
    tabs: [
      { id: -1, name: '注文' },
      { id: -2, name: '顧客' },
    ],
    dashcards: [
      { id: -1, card_id: id['月ごとの注文'], dashboard_tab_id: -1, row: 0, col: 0, size_x: 8, size_y: 5 },
      { id: -2, card_id: id['都道府県ごとの顧客'], dashboard_tab_id: -2, row: 0, col: 0, size_x: 6, size_y: 5 },
    ],
  });
  work = env['MB_TEST_E2E_OUT'] ?? (await mkdtemp(join(tmpdir(), 'e2e-')));
  await writeFile(
    join(work, 'list.json'),
    JSON.stringify({ kind: 'metabase-e2e-dashboards', version: 1, sites: [{ name: 'test-site-1', url: URL, dashboards: [id['販売'], id['タブ']] }] }),
  );
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  if (pending) await rollback(mb, pending, runOpts, 'test-site-1');
  await cleanUp();
  await mb.logout();
  if (work && !env['MB_TEST_E2E_OUT']) await rm(work, { recursive: true, force: true });
});

// E2E を作業用 PC と同じく、node で流す（パスワードは環境変数で渡す）
function e2e(stage: 'before' | 'after', out: string, list = join(work, 'list.json')): Promise<{ code: number; stdout: string; stderr: string; run: E2eRun }> {
  return new Promise((resolve, reject) => {
    execFile(
      'node',
      ['e2e/dashboards.ts', stage],
      { env: { ...env, E2E_LIST: list, E2E_OUT: out, E2E_USER_EMAIL: USER_EMAIL, E2E_USER_PASSWORD: USER_PASSWORD, E2E_TIMEOUT_SECONDS: '60' }, timeout: 5 * 60 * 1000 },
      (err, stdout, stderr) => {
        const code = err ? Number((err as { code?: unknown }).code ?? -1) : 0;
        readFile(join(out, stage, 'result.json'), 'utf8')
          .then((t) => resolve({ code, stdout, stderr, run: parseRun(JSON.parse(t)) }))
          .catch(() => reject(new Error(`E2E が結果を残しませんでした（${code}）：${stderr || stdout}`)));
      },
    );
  });
}

const lines = (r: E2eRun) => [
  '| ダッシュボード | 開く | 区画 |',
  '|---|---|---|',
  ...r.dashboards.map((d) => `| #${d.id} ${d.name}${d.tab ? `（タブ ${d.tab.position}「${d.tab.name}」）` : ''} | ${d.open} | ${d.cards.map((c) => `${c.name || `#${c.id}`}：${c.state}`).join('、') || '—'} |`),
  '',
  ...runProblems(r).map((p) => `- ${p}`),
  '',
];

// 出力のフォルダの中身（パスワードが残っていないことを確かめる）
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) out.push(...(e.isDirectory() ? await files(join(dir, e.name)) : [join(dir, e.name)]));
  return out;
}

describe('代表ダッシュボードの E2E（v0.48）', () => {
  it('移行前と付け替えのあとで、エラーの表示がなく、どの区画も描画される。スクリーンショットを並べた HTML ができる', async () => {
    const out = join(work, 'out');
    const before = await e2e('before', out);
    expect(before.code).toBe(0);
    expect(runProblems(before.run)).toEqual([]);
    expect(before.run.dashboards.map((d) => [d.id, d.tab?.position ?? null, d.open, d.cards.map((c) => c.state)])).toEqual([
      [id['販売'], null, 'ok', ['ok', 'ok', 'ok', 'ok', 'ok']],
      [id['タブ'], 1, 'ok', ['ok']],
      [id['タブ'], 2, 'ok', ['ok']],
    ]);
    report.push('## 代表ダッシュボードの E2E（v0.48）', '', '### 移行前（旧1）', '', ...lines(before.run));

    // 付け替え（権限も新に移す）
    const site = await siteInfo(mb, 'test-site-1');
    const sp = buildSitePlan([{ oldDb: { id: old1, name: '旧1（販売）' }, newDb: { id: new1, name: '新1（販売）' }, source: await extractOld(mb, old1, () => {}), newMd: await mb.metadata(new1), overrides: emptyOverrides(), excluded: new Set(), include: true }]).plan;
    const backup = makeBackup(sp, site, await executorOf(mb), new Date());
    const ids = sp.pairs.flatMap((p) => p.plan.cards.map((c) => c.card.id));
    const log = await executeSite(mb, sp, await runCards(mb, ids, '書き換える前の実行', runOpts), runOpts, { site, records: [] });
    pending = parseBackup(JSON.stringify({ ...backup, results: log }));
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    expect((await mb.get<Card>(`/api/card/${id['注文の数']}`)).database_id).toBe(new1);

    const after = await e2e('after', out);
    expect(after.code).toBe(0);
    expect(runProblems(after.run)).toEqual([]);
    expect(after.run.dashboards.map((d) => d.shot)).toEqual(before.run.dashboards.map((d) => d.shot?.replace(/^before\//, 'after/')));
    report.push('### 付け替え（新1、権限も移す）のあと', '', ...lines(after.run));

    const html = await readFile(join(out, 'compare.html'), 'utf8');
    expect(html).toContain('移行前：問題なし　移行後：問題なし');
    for (const d of after.run.dashboards) expect(html).toContain(`<img src="${d.shot ?? ''}"`);
    expect((await files(out)).map((f) => f.slice(out.length + 1)).sort()).toEqual(
      [
        'compare.html',
        'before/result.json',
        'after/result.json',
        ...['before', 'after'].flatMap((s) => [`${s}/test-site-1/dashboard-${id['販売']}.png`, `${s}/test-site-1/dashboard-${id['タブ']}-tab1.png`, `${s}/test-site-1/dashboard-${id['タブ']}-tab2.png`]),
      ].sort(),
    );
    // パスワードは出力にも、結果・HTML にも残らない
    for (const t of [before.stdout, before.stderr, after.stdout, after.stderr, html, await readFile(join(out, 'after', 'result.json'), 'utf8')]) expect(t).not.toContain(USER_PASSWORD);
  });

  it('壊れた質問・見られない質問の区画と、開けないダッシュボードは、問題として出る', async () => {
    // 一般ユーザーが見られないコレクション（All Users と閲覧者のグループから外す）
    const col = Number((await mb.post<JsonObject>('/api/collection', { name: `${TAG} 見られない`, color: '#509EE3' }))['id']);
    const graph = await mb.get<JsonObject>('/api/collection/graph');
    const groups = await mb.get<JsonObject[]>('/api/permissions/group');
    const gid = (n: string) => String(groups.find((g) => g['name'] === n)!['id']);
    await mb.put('/api/collection/graph', { revision: graph['revision'], groups: { [gid('All Users')]: { [col]: 'none' }, [gid('検証の閲覧者')]: { [col]: 'none' } } });
    await native('壊れた質問', 'SELECT * FROM no_such_table', 'table');
    await native('見られない質問', 'SELECT 1 AS x', 'table', {}, col);
    const dash = await mb.get<JsonObject>(`/api/dashboard/${id['販売']}`);
    const keep = (dash['dashcards'] as JsonObject[]).map((d) => ({ id: d['id'], card_id: d['card_id'], row: d['row'], col: d['col'], size_x: d['size_x'], size_y: d['size_y'], visualization_settings: d['visualization_settings'] }));
    await mb.put(`/api/dashboard/${id['販売']}`, {
      dashcards: [...keep, { id: -1, card_id: id['壊れた質問'], row: 11, col: 0, size_x: 6, size_y: 4 }, { id: -2, card_id: id['見られない質問'], row: 11, col: 6, size_x: 6, size_y: 4 }],
    });
    id['見られないダッシュボード'] = Number((await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 見られないダッシュボード`, collection_id: col }))['id']);
    const list = join(work, 'list-bad.json');
    await writeFile(list, JSON.stringify({ kind: 'metabase-e2e-dashboards', version: 1, sites: [{ name: 'test-site-1', url: URL, dashboards: [id['販売'], id['見られないダッシュボード'], 999999] }] }));

    const r = await e2e('after', join(work, 'out-bad'), list);
    expect(r.code).toBe(1);
    const board = r.run.dashboards.find((d) => d.id === id['販売'])!;
    expect(board.cards.map((c) => c.state)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'error', 'error']);
    expect(board.cards[5]!.error).toContain('no_such_table');
    expect(r.run.dashboards.slice(1).map((d) => [d.id, d.open])).toEqual([
      [id['見られないダッシュボード'], 'denied'],
      [999999, 'not-found'],
    ]);
    expect(runProblems(r.run)).toHaveLength(4);
    expect(r.stdout).toContain('問題が 4 件あります');
    report.push('### わざと壊した・見られなくしたとき', '', ...lines(r.run));
  });

  it('管理者のアカウントや、誤った待ち時間では流さない。流せなかったときは、前に撮った結果を消さない', async () => {
    const out = join(work, 'out'); // 1 つめのテストで撮った移行前・移行後が残っている
    const kept = await readFile(join(out, 'before', 'result.json'), 'utf8');
    const shots = (await files(join(out, 'before'))).sort();
    const run = (vars: Record<string, string>) =>
      new Promise<{ code: number; out: string }>((resolve) =>
        execFile('node', ['e2e/dashboards.ts', 'before'], { env: { ...env, E2E_LIST: join(work, 'list.json'), E2E_OUT: out, ...vars } }, (err, stdout, stderr) =>
          resolve({ code: err ? Number((err as { code?: unknown }).code) : 0, out: stdout + stderr }),
        ),
      );
    const admin = await run({ E2E_USER_EMAIL: EMAIL, E2E_USER_PASSWORD: PASSWORD });
    expect(admin.code).toBe(2);
    expect(admin.out).toContain('は管理者です');
    expect(admin.out).not.toContain(PASSWORD);
    const wrong = await run({ E2E_USER_EMAIL: USER_EMAIL, E2E_USER_PASSWORD: 'wrong-password-1' });
    expect(wrong.code).toBe(2);
    expect(wrong.out).toContain('でログインできません');
    const timeout = await run({ E2E_USER_EMAIL: USER_EMAIL, E2E_USER_PASSWORD: USER_PASSWORD, E2E_TIMEOUT_SECONDS: 'abc' });
    expect(timeout.code).toBe(2);
    expect(timeout.out).toContain('E2E_TIMEOUT_SECONDS');
    // 流せなかった 3 回のあとも、移行前の結果とスクリーンショットはそのまま残り、作業用のフォルダも残らない
    expect(await readFile(join(out, 'before', 'result.json'), 'utf8')).toBe(kept);
    expect((await files(join(out, 'before'))).sort()).toEqual(shots);
    expect((await readdir(out)).sort()).toEqual(['after', 'before', 'compare.html']);
  });
});
