// 結合テスト：画面から保存するのと同じスクリプト（#43・#44、F-5）を、検証環境（metabase-test-env/）で python3 で流す。
// 付け替え・元に戻す・データソースの登録のそれぞれで、
// - 流すと送れる（付け替えは質問の結果が前と同じ）
// - 同じスクリプトをもう一度流すと、送らずに止まる（二重実行の防止）
// - 記録を移してもう一度流すと、済んでいるものを飛ばして結果が同じになる（冪等）
// - 別のサイト（test-site-2）につないで流すと、何も送らない（F-6）
// を確かめる。CI では動かさない。2 サイトの検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// 結果は、終わりに <<<結果 と 結果>>> の間に Markdown で出す（PR に貼る用）。接続先と管理者は検証環境の架空の値

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import { registerScript, rollbackScript, switchScript, type SavedScript } from '../src/app/scriptModel';
import { mergeRecords } from '../src/app/switchModel';
import { backupCards, makeBackup, parseBackup, type Backup, type ExecutionLog } from '../src/core/backup';
import { rollback } from '../src/api/executor';
import { buildSiteExecutionPlan } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { parseDefinitions, planRegistration } from '../src/core/register';
import { buildSitePlan } from '../src/core/sitePlan';
import type { Card, DatabaseMetadata, Json, JsonObject } from '../src/core/types';
import type { Site } from '../src/relay/sites';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const URL2 = env['MB_TEST_URL_2'] ?? 'http://localhost:3001';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const DB_PASSWORD = env['MB_TEST_DB_PASSWORD'] ?? 'dbpass';
const SITE: Site = { name: 'test-site-1', environment: '検証', url: URL };
const TAG = '[スクリプト]';

let mb: Metabase;
const report: string[] = [];
// 付け替えたまま途中で失敗したときは、片付けの前に元に戻す（ほかの結合テストのために、旧 1 を書き換える前に戻しておく）
let pending: Backup | null = null;
// 流したスクリプト・出力・実行記録。パスワード（管理者とデータソース）が入っていないかを、テストの終わりに確かめる
const seen: string[] = [];
function expectNoSecrets() {
  for (const t of seen) {
    expect(t).not.toContain(PASSWORD);
    expect(t).not.toContain(DB_PASSWORD);
  }
  seen.length = 0;
}
const dirs: string[] = [];

type Rec = JsonObject & { results: ExecutionLog };
interface Ran {
  code: number;
  out: string;
  err: string;
  ms: number;
  record: Rec | null;
  recordText: string;
}

// スクリプトをフォルダに置いて流す。記録は同じフォルダに書かれる
function run(dir: string, s: SavedScript, o: { url?: string; env?: Record<string, string> } = {}): Promise<Ran> {
  const file = join(dir, s.name);
  writeFileSync(file, s.text);
  const before = new Set(readdirSync(dir));
  const t = Date.now();
  const args = [file, '--site', SITE.name, ...(o.url ? ['--url', o.url] : [])];
  const e = { PATH: env['PATH'] ?? '', MB_USER: EMAIL, MB_PASSWORD: PASSWORD, ...o.env };
  return new Promise((resolve) => {
    const child = execFile('python3', args, { env: e, timeout: 10 * 60 * 1000 }, (error, out, err) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      const made = readdirSync(dir).filter((f) => f.startsWith('script-result-') && !before.has(f));
      const recordText = made.length > 0 ? readFileSync(join(dir, made[0]!), 'utf8') : '';
      seen.push(s.text, out, err, recordText);
      resolve({ code, out, err, ms: Date.now() - t, record: recordText ? (JSON.parse(recordText) as Rec) : null, recordText });
    });
    child.stdin!.end();
  });
}

const newDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'mb-script-int-'));
  dirs.push(d);
  return d;
};
// 記録を別のフォルダへ移す（もう一度流すとき）
const moveRecords = (dir: string) => {
  mkdirSync(join(dir, 'done'), { recursive: true });
  for (const f of readdirSync(dir).filter((x) => x.startsWith('script-result-'))) renameSync(join(dir, f), join(dir, 'done', f));
};

const summary = (r: Ran) => {
  const items = r.record?.results.items ?? [];
  return `終了コード ${r.code}、送った ${items.length} 件（済んでいた ${items.filter((i) => i.done).length} 件、失敗 ${items.filter((i) => !i.ok).length} 件）、${(r.ms / 1000).toFixed(1)} 秒`;
};
const firstLine = (s: string) => s.trim().split('\n').at(-1) ?? '';

const dbId = async (name: string) => {
  const db = (await mb.databases()).find((d) => d.name === name);
  if (!db) throw new Error(`${name} がありません。metabase-test-env/setup.py を実行してください`);
  return db.id;
};
const tableOf = (md: DatabaseMetadata, schema: string, name: string) => md.tables.find((x) => x.schema === schema && x.name === name)!;
const fieldOf = (md: DatabaseMetadata, table: string, name: string) => tableOf(md, 'public', table).fields.find((x) => x.name === name)!.id;
const field = (id: number, opts: JsonObject | null = null): Json => ['field', id, opts];

// 前の回で作ったものを片付ける
async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.dashboards()) if (d.name.startsWith(TAG)) await mb.put(`/api/dashboard/${d.id}`, { archived: true });
  for (const kind of ['segment', 'metric'] as const)
    for (const x of (await mb.legacyItems(kind)).items) if (x.name.startsWith(TAG)) await mb.call('DELETE', `/api/${kind}/${x.id}?revision_message=cleanup`);
  for (const g of await mb.permissionGroups()) if (g.name.startsWith(TAG)) await mb.call('DELETE', `/api/permissions/group/${g.id}`);
  for (const d of await mb.databases()) if (d.name.startsWith(TAG)) await mb.call('DELETE', `/api/database/${d.id}`);
}

// 旧 1（販売）に、セグメント・メトリックを使う質問、SQL、ダッシュボード、テーブルの説明、グループの権限を作る
async function makeFixture(old: number) {
  const md = await mb.metadata(old);
  const orders = tableOf(md, 'public', 'orders').id;
  const qty = fieldOf(md, 'orders', 'quantity');
  const card = (name: string, query: JsonObject) =>
    mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: old, ...query } });
  const seg = await mb.post<{ id: number }>('/api/segment', {
    name: `${TAG} 大口`, table_id: orders, description: '数量 5 以上', definition: { 'source-table': orders, filter: ['>=', field(qty), 5] },
  });
  const met = await mb.post<{ id: number }>('/api/metric', {
    name: `${TAG} 総数量`, table_id: orders, description: '数量の合計', definition: { 'source-table': orders, aggregation: [['sum', field(qty)]] },
  });
  const a = await card('大口の総数量', { type: 'query', query: { 'source-table': orders, aggregation: [['metric', met.id]], filter: ['segment', seg.id] } });
  const b = await card('SQL の注文数', { type: 'native', native: { query: 'SELECT count(*) FROM orders', 'template-tags': {} } });
  const dash = await mb.post<{ id: number }>('/api/dashboard', { name: `${TAG} 販売`, parameters: [] });
  await mb.put(`/api/dashboard/${dash.id}`, {
    dashcards: [{ id: -1, card_id: a.id, row: 0, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {}, parameter_mappings: [] }],
  });
  await mb.put(`/api/table/${orders}`, { description: `${TAG} 注文の明細` });
  const g = await mb.post<{ id: number }>('/api/permissions/group', { name: `${TAG} 営業` });
  const graph = await mb.permissionGraph();
  await mb.putPermissionGraph({ revision: graph.revision, groups: { [String(g.id)]: { [String(old)]: { data: { native: 'write', schemas: 'all' } } } } });
  return [a.id, b.id];
}

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  report.push('## スクリプトの結合テストの結果', '', `Metabase ${await mb.version()}（${URL}。別のサイトは ${URL2}）。${new Date().toISOString()}`, '');
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  if (!mb) return;
  if (pending) await rollback(mb, pending, { onProgress: () => {}, shouldStop: () => false }, SITE.name);
  await cleanUp();
  await mb.logout();
});

describe('書き出したスクリプトを検証環境で流す', () => {
  it('付け替えと元に戻す：送れる、二重実行で止まる、記録を移すと済んでいるものを飛ばす、別のサイトでは送らない', async () => {
    const [oldName, newName] = ['旧1（販売）', '新1（販売）'];
    const [oldId, newId] = [await dbId(oldName), await dbId(newName)];
    const made = await makeFixture(oldId);
    const sp = buildSitePlan([
      {
        oldDb: { id: oldId, name: oldName }, newDb: { id: newId, name: newName },
        source: await extractOld(mb, oldId, () => {}), newMd: await mb.metadata(newId),
        overrides: emptyOverrides(), excluded: new Set(), include: true,
      },
    ]).plan;
    expect(sp.stops).toEqual([]);
    const info = await siteInfo(mb, SITE.name);
    const backup = makeBackup(sp, info, await executorOf(mb), new Date());
    const plan = buildSiteExecutionPlan(sp, { site: info, records: [] });
    const dir = newDir();
    report.push(`### 付け替え（${oldName} → ${newName}）`, '', `計画：質問 ${backupCards(backup).length}、ダッシュボード ${backup.dashboards.length}、呼び出し ${plan.steps.length} 件`, '');
    const rows: string[] = ['| 流し方 | 結果 |', '|---|---|'];

    // 1. 流す
    const first = await run(dir, switchScript(plan, SITE, info, backup, new Date()));
    // 付け替えたあとで失敗しても、片付けの前に元に戻す
    if (first.recordText) pending = parseBackup(first.recordText);
    expect(first.err).toBe('');
    expect(first.code).toBe(0);
    const log = first.record!.results;
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    expect(log.runs.every((r) => r.same && r.after?.status === 'completed')).toBe(true);
    for (const id of made) expect((await mb.card(id)).database_id).toBe(newId);
    // ほかの結合テストが残した質問も旧 1 にあるので、このテストで作ったものだけを見る
    expect(log.created?.filter((c) => c.name.startsWith(TAG)).map((c) => c.kind).sort()).toEqual(['metric', 'segment']);
    rows.push(`| 1 回目 | ${summary(first)}。質問の結果が前と同じ：${log.runs.filter((r) => r.same).length} / ${log.runs.length} |`);

    // 2. 同じスクリプトをもう一度：送らずに止まる
    const again = await run(dir, switchScript(plan, SITE, info, backup, new Date()));
    expect(again.code).toBe(2);
    expect(again.err).toContain('この計画は、このサイトでもう送っています');
    expect(again.record).toBeNull();
    rows.push(`| 同じフォルダでもう一度 | 終了コード ${again.code}：${firstLine(again.err)} |`);

    // 3. 記録を移してもう一度：済んでいるものを飛ばし、作ったセグメント・メトリックも同じもの
    moveRecords(dir);
    const third = await run(dir, switchScript(plan, SITE, info, backup, new Date()));
    expect(third.code).toBe(0);
    // 送らずに済ませるもの（新のテーブルにもうあるセグメント・メトリックを使う。preset）は、確かめもしないので done が付かない
    const preset = new Set(plan.steps.filter((x) => !x.request && x.item).map((x) => x.item!.name));
    expect(third.record!.results.items.filter((i) => !i.ok || (!i.done && !preset.has(i.name)))).toEqual([]);
    expect(third.record!.results.created).toEqual(log.created);
    rows.push(`| 記録を移してもう一度 | ${summary(third)} |`);

    // 4. 別のサイトにつないで流す：何も送らない
    const other = await run(newDir(), switchScript(plan, SITE, info, backup, new Date()), { url: URL2 });
    expect(other.code).toBe(2);
    expect(other.err).toContain('site-uuid が違います');
    expect(other.record).toBeNull();
    rows.push(`| 別のサイト（${URL2}）で | 終了コード ${other.code}：${firstLine(other.err)} |`);

    // 5. 実行記録を画面と同じに読み込み（parseBackup）、元に戻すスクリプトを作って流す
    const loaded = parseBackup(first.recordText);
    expect(() => buildSiteExecutionPlan(sp, { site: info, records: [loaded] })).toThrow('実行済み');
    const backDir = newDir();
    // 元に戻すも、別のサイトにつないで流すと何も送らない
    const backOther = await run(newDir(), rollbackScript(loaded, SITE, info, new Date()), { url: URL2 });
    expect(backOther.code).toBe(2);
    expect(backOther.err).toContain('site-uuid が違います');
    expect(backOther.record).toBeNull();
    const back = await run(backDir, rollbackScript(loaded, SITE, info, new Date()));
    expect(back.err).toBe('');
    expect(back.code).toBe(0);
    expect(back.out).not.toContain('前の実行');
    const blog = back.record!.results;
    pending = null;
    expect(blog.items.filter((i) => !i.ok)).toEqual([]);
    expect(blog.runs.every((r) => r.same && r.after?.status === 'completed')).toBe(true);
    for (const c of backupCards(loaded)) expect((await mb.card(c.id)).dataset_query).toEqual(c.before.dataset_query);
    for (const c of log.created ?? []) expect((await mb.get<{ archived: boolean }>(`/api/${c.kind}/${c.id}`)).archived).toBe(true);
    rows.push(`| 元に戻すを別のサイト（${URL2}）で | 終了コード ${backOther.code}：${firstLine(backOther.err)} |`);
    rows.push(`| 元に戻す | ${summary(back)}。質問の結果が書き換える前と同じ：${blog.runs.filter((r) => r.same).length} / ${blog.runs.length} |`);

    const backAgain = await run(backDir, rollbackScript(loaded, SITE, info, new Date()));
    expect(backAgain.code).toBe(2);
    expect(backAgain.record).toBeNull();
    rows.push(`| 元に戻すを同じフォルダでもう一度 | 終了コード ${backAgain.code}：${firstLine(backAgain.err)} |`);
    moveRecords(backDir);
    const backThird = await run(backDir, rollbackScript(loaded, SITE, info, new Date()));
    expect(backThird.code).toBe(0);
    expect(backThird.record!.results.items.every((i) => i.ok)).toBe(true);
    // テーブルの entity_type を null に戻すと Metabase が値を入れ直すので、そこだけは送り直すことがある（execution-plan.md）
    const resent = backThird.record!.results.items.filter((i) => !i.done);
    expect(resent.every((i) => i.kind === 'table')).toBe(true);
    rows.push(`| 元に戻すを、記録を移してもう一度 | ${summary(backThird)}${resent.length > 0 ? `（送り直したもの：${resent.map((i) => `${i.kind} ${i.id}`).join('、')}）` : ''} |`);

    // 元に戻した記録も画面で読める。読み込めば同じ計画をもう一度送れる（S3）
    const undone = parseBackup(back.recordText);
    expect(undone.rollback?.items.length).toBe(blog.items.length);
    expect(() => buildSiteExecutionPlan(sp, { site: info, records: mergeRecords([loaded], [undone]) })).not.toThrow();
    expectNoSecrets();
    report.push(...rows, '', 'スクリプト・出力・実行記録に、管理者のパスワードが入っていないこと：確かめた', '');
  });

  it('データソースの登録：パスワードは環境変数から。二重実行で止まり、記録を移すと全部済んでいた。別のサイトでは送らない', async () => {
    const file = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: SITE.name,
      databases: [{ name: `${TAG} 新1 の管理用 DB`, engine: 'postgres', host: 'data-new-1', port: 5432, dbname: 'postgres', user: 'dbuser', passwordEnv: 'MB_TEST_DB_PASSWORD' }],
    });
    const info = await siteInfo(mb, SITE.name);
    const rp = planRegistration(file, SITE.name, await mb.databases());
    const s = registerScript(rp, SITE, info, new Date());
    expect(s.text).not.toContain(DB_PASSWORD);
    const dir = newDir();
    const rows: string[] = ['### データソースの登録', '', '| 流し方 | 結果 |', '|---|---|'];
    const pw = { MB_TEST_DB_PASSWORD: DB_PASSWORD };

    const none = await run(dir, s);
    expect(none.code).toBe(2);
    expect(none.err).toContain('MB_TEST_DB_PASSWORD');
    expect(none.record).toBeNull();
    rows.push(`| パスワードの環境変数なし | 終了コード ${none.code}：${firstLine(none.err)} |`);

    const first = await run(dir, s, { env: pw });
    expect(first.code).toBe(0);
    expect(first.recordText).not.toContain(DB_PASSWORD);
    const id = first.record!.results.items[0]!.id;
    expect((await mb.databases()).find((d) => d.id === id)?.details).toMatchObject({ host: 'data-new-1', dbname: 'postgres', user: 'dbuser' });
    rows.push(`| 1 回目 | ${summary(first)}（ID ${id}） |`);

    const again = await run(dir, s, { env: pw });
    expect(again.code).toBe(2);
    expect(again.record).toBeNull();
    rows.push(`| 同じフォルダでもう一度 | 終了コード ${again.code}：${firstLine(again.err)} |`);

    moveRecords(dir);
    const third = await run(dir, s, { env: pw });
    expect(third.code).toBe(0);
    expect(third.record!.results.items).toMatchObject([{ ok: true, done: true, id }]);
    expect((await mb.databases()).filter((d) => d.name.startsWith(TAG))).toHaveLength(1);
    rows.push(`| 記録を移してもう一度 | ${summary(third)} |`);

    const other = await run(newDir(), s, { url: URL2, env: pw });
    expect(other.code).toBe(2);
    expect(other.err).toContain('site-uuid が違います');
    expect(other.record).toBeNull();
    rows.push(`| 別のサイト（${URL2}）で | 終了コード ${other.code}：${firstLine(other.err)} |`);
    expectNoSecrets();
    report.push(...rows, '', 'スクリプト・出力・実行記録（すべての回）に、管理者とデータソースのパスワードが入っていないこと：確かめた', '');
  });
});
