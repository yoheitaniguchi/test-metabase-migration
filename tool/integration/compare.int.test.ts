// 結合テスト（3-2、#45、K-7）：画面の実行器（runPlan）と、書き出したスクリプトで、同じ操作が同じ効果になるかを突き合わせる。
// 検証環境の 2 サイトに同じ準備をし、サイト 1 は画面の実行器、サイト 2 はスクリプト（python3）で、
// 「2 組の付け替え → 元に戻す → データソースの登録」をする。それぞれのあとに F-3 の構成出力を両サイトから取り、
// ID を名前に置き換えて（core/configCompare.ts）比べる。違いが出たら、どの項目かを一覧で出す。
// 代表的な操作の決め方と比べ方は docs/tool/config-compare.md。
// CI では動かさない。2 サイトの検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// 結果は、終わりに <<<結果 と 結果>>> の間に Markdown で出す（PR に貼る用）。接続先と管理者は検証環境の架空の値

import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/api/configRead';
import { executeRegistration, executeSite, rollback, runCards } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import { registerScript, rollbackScript, switchScript, type SavedScript } from '../src/app/scriptModel';
import { makeBackup, parseBackup, type Backup, type ExecutionLog } from '../src/core/backup';
import { comparable, diffConfigs, diffTable, scopeConfig, type ComparableConfig } from '../src/core/configCompare';
import { buildConfigExport } from '../src/core/configExport';
import { buildSiteExecutionPlan } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { parseDefinitions, planRegistration } from '../src/core/register';
import { buildSitePlan, type SitePairInput, type SitePlan } from '../src/core/sitePlan';
import type { Card, DatabaseMetadata, Json, JsonObject } from '../src/core/types';
import type { Site } from '../src/relay/sites';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const DB_PASSWORD = env['MB_TEST_DB_PASSWORD'] ?? 'dbpass';
// サイト 1 は画面の実行器、サイト 2 はスクリプトで送る。スクリプトの --site を使うので、どちらも検証の扱いにする
const SCREEN: Site = { name: 'test-site-1', environment: '検証', url: env['MB_TEST_URL'] ?? 'http://localhost:3000' };
const SCRIPT: Site = { name: 'test-site-2', environment: '検証', url: env['MB_TEST_URL_2'] ?? 'http://localhost:3001' };
const TAG = '[突き合わせ]';
// ほかの結合テストが残したもの。旧に向いた質問や旧に権限を持つグループが片方のサイトにだけあると、計画が変わるので片付ける
const OTHER_TAGS = [TAG, '[結合]', '[2サイト]', '[スクリプト]'];
const PAIRS: [string, string][] = [
  ['旧1（販売）', '新1（販売）'],
  ['旧2（在庫）', '新2（在庫）'],
];
const SCOPE = { databases: PAIRS.flat(), prefix: TAG };
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
const dirs: string[] = [];

let a: Metabase; // 画面の実行器で送るサイト
let b: Metabase; // スクリプトで送るサイト
const pending: { mb: Metabase; record: Backup }[] = []; // 付け替えたまま失敗したときに、片付けの前に元に戻す
// 準備のあとで 2 サイトの構成が同じだったか。違えば、操作の結果を比べても意味がないので、何も送らずに止める
let sameBefore = false;
const requireSameBefore = () => expect(sameBefore, '準備のあとで 2 サイトの構成が違うので、操作をせずに止めました').toBe(true);

const field = (id: number, o: JsonObject | null = null): Json => ['field', id, o];
const tableOf = (md: DatabaseMetadata, schema: string, name: string) => md.tables.find((x) => x.schema === schema && x.name === name)!;
const fieldOf = (md: DatabaseMetadata, schema: string, table: string, name: string) => tableOf(md, schema, table).fields.find((x) => x.name === name)!.id;
const dbId = async (mb: Metabase, name: string) => {
  const d = (await mb.databases()).find((x) => x.name === name);
  if (!d) throw new Error(`${name} がありません。metabase-test-env/setup.py を実行してください`);
  return d.id;
};

async function cleanUp(mb: Metabase) {
  const tagged = (name: string) => OTHER_TAGS.some((t) => name.startsWith(t));
  for (const c of await mb.get<Card[]>('/api/card')) if (tagged(c.name) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.dashboards()) if (tagged(d.name)) await mb.put(`/api/dashboard/${d.id}`, { archived: true });
  for (const kind of ['segment', 'metric'] as const)
    for (const x of (await mb.legacyItems(kind)).items) if (tagged(x.name)) await mb.call('DELETE', `/api/${kind}/${x.id}?revision_message=cleanup`);
  for (const g of await mb.permissionGroups()) if (tagged(g.name)) await mb.call('DELETE', `/api/permissions/group/${g.id}`);
  for (const d of await mb.databases()) if (d.name.startsWith(TAG)) await mb.call('DELETE', `/api/database/${d.id}`);
}

// 同じ準備：2 組に、セグメント・メトリック、それを使う質問、外部キーをたどる質問、組をまたぐ {{#}} 参照の SQL、
// 両方の組の質問を載せたフィルター付きのダッシュボード、テーブル・列の説明（新へ移すメタデータ）、グループの権限を作る。
// 作る順は同じでも、サイトごとに ID は違う（サイト 2 には、ほかの結合テストが先に作ったものがある）
async function prepare(mb: Metabase) {
  const [old1, old2] = [await dbId(mb, '旧1（販売）'), await dbId(mb, '旧2（在庫）')];
  const [md1, md2] = [await mb.metadata(old1), await mb.metadata(old2)];
  const post = (name: string, db: number, query: JsonObject, extra: JsonObject = {}) =>
    mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: db, ...query }, ...extra });
  const orders = tableOf(md1, 'public', 'orders').id;
  const qty = fieldOf(md1, 'public', 'orders', 'quantity');
  const custId = fieldOf(md1, 'public', 'orders', 'customer_id');
  const pref = fieldOf(md1, 'public', 'customers', 'prefecture');
  const stock = tableOf(md2, 'inventory', 'stock').id;
  const wh = fieldOf(md2, 'inventory', 'stock', 'warehouse_id');
  const city = fieldOf(md2, 'public', 'warehouses', 'city');
  const seg = await mb.post<{ id: number }>('/api/segment', { name: `${TAG} 大口の注文`, table_id: orders, definition: { 'source-table': orders, filter: ['>=', field(qty), 5] } });
  const met = await mb.post<{ id: number }>('/api/metric', { name: `${TAG} 総数量`, table_id: orders, definition: { 'source-table': orders, aggregation: [['sum', field(qty)]] } });
  await mb.put(`/api/metric/${met.id}`, { caveats: '返品を含む', revision_message: '突き合わせの準備' });
  const byPref = await post('都道府県ごとの注文数', old1, { type: 'query', query: { 'source-table': orders, aggregation: [['count']], breakout: [field(pref, { 'source-field': custId })] } });
  await post('大口の注文の総数量', old1, { type: 'query', query: { 'source-table': orders, aggregation: [['metric', met.id]], filter: ['segment', seg.id] } });
  const byCity = await post('倉庫の都市ごとの在庫数', old2, { type: 'query', query: { 'source-table': stock, aggregation: [['count']], breakout: [field(city, { 'source-field': wh })] } });
  const tag = `#${byCity.id}-zai-ko`;
  await post('在庫の質問を参照する SQL', old1, {
    type: 'native',
    native: { query: `SELECT count(*) FROM {{${tag}}} AS s`, 'template-tags': { [tag]: { id: '6b1f3a2e-0000-4000-8000-0000000000bb', name: tag, 'display-name': tag, type: 'card', 'card-id': byCity.id } } },
  });
  const dash = await mb.post<{ id: number }>('/api/dashboard', { name: `${TAG} 販売と在庫`, parameters: [] });
  await mb.put(`/api/dashboard/${dash.id}`, {
    parameters: [{ id: 'p-place', name: '場所', slug: 'place', type: 'string/=' }],
    dashcards: [
      { id: -1, card_id: byPref.id, row: 0, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-place', card_id: byPref.id, target: ['dimension', field(pref, { 'source-field': custId })] }] },
      { id: -2, card_id: byCity.id, row: 0, col: 8, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-place', card_id: byCity.id, target: ['dimension', field(city, { 'source-field': wh })] }] },
    ],
  });
  // 新へ移すメタデータ。ほかの結合テストが旧に残した説明も、ここで両サイト同じ値にそろえる
  await mb.put(`/api/table/${orders}`, { description: `${TAG} 注文の明細` });
  await mb.put(`/api/field/${qty}`, { description: `${TAG} 注文した数`, semantic_type: 'type/Quantity' });
  const g = await mb.post<{ id: number }>('/api/permissions/group', { name: `${TAG} 営業と倉庫` });
  const graph = await mb.permissionGraph();
  await mb.putPermissionGraph({
    revision: graph.revision,
    groups: { [String(g.id)]: { [String(old1)]: { data: { native: 'write', schemas: 'all' } }, [String(old2)]: { data: { schemas: 'all' } } } },
  });
}

// 2 組の計画（画面で作るのと同じ）
async function sitePlan(mb: Metabase): Promise<SitePlan> {
  const inputs: SitePairInput[] = [];
  for (const [o, n] of PAIRS) {
    const [oldId, newId] = [await dbId(mb, o), await dbId(mb, n)];
    inputs.push({ oldDb: { id: oldId, name: o }, newDb: { id: newId, name: n }, source: await extractOld(mb, oldId, () => {}), newMd: await mb.metadata(newId), overrides: emptyOverrides(), excluded: new Set(), include: true });
  }
  const sp = buildSitePlan(inputs).plan;
  expect(sp.stops).toEqual([]);
  return sp;
}

const config = async (mb: Metabase): Promise<ComparableConfig> =>
  scopeConfig(comparable(buildConfigExport(await readConfig(mb, opts), await siteInfo(mb, ''), new Date(0))), SCOPE);
const count = (c: ComparableConfig) =>
  `データソース ${Object.keys(c.databases).length}・テーブル ${Object.keys(c.tables).length}・質問 ${Object.keys(c.cards).length}・ダッシュボード ${Object.keys(c.dashboards).length}・セグメント ${Object.keys(c.segments).length}・メトリック ${Object.keys(c.metrics).length}・権限のグループ ${Object.keys(c.permissions.data).length}`;

// 両サイトの構成を比べ、結果を報告に足す。登録の直後は同期で中身が変わっていくので、そろうまで少し待って読み直す
async function compare(title: string, tries = 1) {
  let ca = await config(a);
  let diffs = diffConfigs(ca, await config(b));
  for (let i = 1; i < tries && diffs.length > 0; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    ca = await config(a);
    diffs = diffConfigs(ca, await config(b));
  }
  report.push(`### ${title}`, '', `比べたもの：${count(ca)}`, '', ...diffTable(diffs, ['画面の実行器（サイト 1）', 'スクリプト（サイト 2）']), '');
  return diffs;
}

// スクリプトを流す（サイト 2）
function runPython(s: SavedScript, extraEnv: Record<string, string> = {}): Promise<{ code: number; err: string; record: (JsonObject & { results: ExecutionLog }) | null; text: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mb-compare-'));
  dirs.push(dir);
  const file = join(dir, s.name);
  writeFileSync(file, s.text);
  const e = { PATH: env['PATH'] ?? '', MB_USER: EMAIL, MB_PASSWORD: PASSWORD, ...extraEnv };
  return new Promise((resolve) => {
    const child = execFile('python3', [file, '--site', SCRIPT.name], { env: e, timeout: 10 * 60 * 1000 }, (error, _out, err) => {
      const rec = readdirSync(dir).find((f) => f.startsWith('script-result-'));
      const text = rec ? readFileSync(join(dir, rec), 'utf8') : '';
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, err, record: text ? (JSON.parse(text) as never) : null, text });
    });
    child.stdin!.end();
  });
}

const summary = (log: ExecutionLog) => `送った ${log.items.length} 件（失敗 ${log.items.filter((i) => !i.ok).length} 件）、作ったもの ${log.created?.length ?? 0} 件`;

beforeAll(async () => {
  a = await Metabase.login(SCREEN.url, null, EMAIL, PASSWORD);
  b = await Metabase.login(SCRIPT.url, null, EMAIL, PASSWORD);
  for (const mb of [a, b]) {
    await cleanUp(mb);
    await prepare(mb);
  }
  report.push('## 画面実行とスクリプト実行の突き合わせ', '', `Metabase ${await a.version()}。サイト 1（${SCREEN.url}）は画面の実行器、サイト 2（${SCRIPT.url}）はスクリプトで送る。${new Date().toISOString()}`, '');
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  for (const p of pending) await rollback(p.mb, p.record, opts, '');
  for (const mb of [a, b]) {
    if (!mb) continue;
    await cleanUp(mb);
    await mb.logout();
  }
});

describe('画面の実行器とスクリプトで、同じ操作が同じ構成になる', () => {
  it('同じ準備をした 2 サイトは、構成が同じ（突き合わせの前提）', async () => {
    expect(await compare('準備のあと（前提）')).toEqual([]);
    sameBefore = true;
  });

  it('2 組の付け替え → 元に戻す', async () => {
    requireSameBefore();
    // サイト 1：画面の実行器
    const spA = await sitePlan(a);
    const infoA = await siteInfo(a, SCREEN.name);
    const backupA = makeBackup(spA, infoA, await executorOf(a), new Date());
    const ids = spA.pairs.flatMap((p) => p.plan.cards.map((c) => c.card.id));
    const logA = await executeSite(a, spA, await runCards(a, ids, '書き換える前の実行', opts), opts, { site: infoA, records: [] });
    const recA = parseBackup(JSON.stringify({ ...backupA, results: logA }));
    pending.push({ mb: a, record: recA });
    // サイト 2：書き出したスクリプト（画面から保存するのと同じ作り方）
    const spB = await sitePlan(b);
    const infoB = await siteInfo(b, SCRIPT.name);
    const backupB = makeBackup(spB, infoB, await executorOf(b), new Date());
    const ranB = await runPython(switchScript(buildSiteExecutionPlan(spB, { site: infoB, records: [] }), SCRIPT, infoB, backupB, new Date()));
    expect(ranB.err).toBe('');
    expect(ranB.code).toBe(0);
    const recB = parseBackup(ranB.text);
    pending.push({ mb: b, record: recB });
    expect(logA.items.filter((i) => !i.ok)).toEqual([]);
    report.push(`付け替え：サイト 1 は ${summary(logA)}。サイト 2 は ${summary(ranB.record!.results)}`, '');
    expect(ranB.record!.results.items.length).toBe(logA.items.length);
    expect(await compare('2 組の付け替えのあと')).toEqual([]);

    // 元に戻す
    const backA = await rollback(a, recA, opts, SCREEN.name);
    pending.splice(0, 1);
    const backB = await runPython(rollbackScript(recB, SCRIPT, infoB, new Date()));
    expect(backB.code).toBe(0);
    pending.splice(0, 1);
    expect(backA.items.filter((i) => !i.ok)).toEqual([]);
    report.push(`元に戻す：サイト 1 は ${summary(backA)}。サイト 2 は ${summary(backB.record!.results)}`, '');
    expect(await compare('元に戻したあと')).toEqual([]);
  });

  it('データソースの登録', async () => {
    requireSameBefore();
    const defs = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: 'x',
      databases: [{ name: `${TAG} 新1 の管理用 DB`, engine: 'postgres', host: 'data-new-1', port: 5432, dbname: 'postgres', user: 'dbuser', passwordEnv: 'MB_TEST_DB_PASSWORD' }],
    });
    const secrets = { MB_TEST_DB_PASSWORD: DB_PASSWORD };
    const rpA = planRegistration({ ...defs, site: SCREEN.name }, SCREEN.name, await a.databases());
    const { log } = await executeRegistration(a, { ...defs, site: SCREEN.name }, SCREEN.name, rpA, secrets, opts);
    const rpB = planRegistration({ ...defs, site: SCRIPT.name }, SCRIPT.name, await b.databases());
    const ranB = await runPython(registerScript(rpB, SCRIPT, await siteInfo(b, SCRIPT.name), new Date()), secrets);
    expect(ranB.code).toBe(0);
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    report.push(`登録：サイト 1 は ${summary(log)}。サイト 2 は ${summary(ranB.record!.results)}`, '');
    // 登録で変わるのはデータソースの項目（接続先・設定）。登録した DB（data-new-1 の postgres）には利用者のテーブルが無いので、
    // テーブルは増えない。登録の直後は同期で DB の版などが入っていくので、そろうまで少し待って読み直す
    expect(await compare('データソースの登録のあと', 10)).toEqual([]);
  });
});
