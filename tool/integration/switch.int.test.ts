// 結合テスト：検証環境（metabase-test-env/）で、実行計画を送って付け替え、元に戻す。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// 結果（質問ごとの行数、エラーの有無、所要時間）は、終わりに <<<結果 と 結果>>> の間に Markdown で出す（PR に貼る用）。
// 接続先と管理者は検証環境の架空の値。環境変数 MB_TEST_URL・MB_TEST_ADMIN_EMAIL・MB_TEST_ADMIN_PASSWORD で変えられる。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSitePlan, type SitePairInput } from '../src/core/sitePlan';
import { executeSite, rollback, runCards } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { backupCards, makeBackup, parseBackup, rollbackAdvice, type ExecutionLog } from '../src/core/backup';
import { executorOf, siteInfo } from '../src/api/site';
import { buildRollbackPlan, buildSiteExecutionPlan } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import type { Card, DatabaseMetadata, Json, JsonObject } from '../src/core/types';

// Node の型を入れずに環境変数を読む
const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const TAG = '[結合]';
const opts = { onProgress: () => {}, shouldStop: () => false };

let mb: Metabase;
const report: string[] = [];

const dbId = async (name: string) => {
  const db = (await mb.databases()).find((d) => d.name === name);
  if (!db) throw new Error(`${name} がありません。metabase-test-env/setup.py を実行してください`);
  return db.id;
};
const tableOf = (md: DatabaseMetadata, schema: string, name: string) => {
  const t = md.tables.find((x) => x.schema === schema && x.name === name);
  if (!t) throw new Error(`${schema}.${name} がありません`);
  return t;
};
const fieldOf = (md: DatabaseMetadata, schema: string, table: string, name: string) => {
  const f = tableOf(md, schema, table).fields.find((x) => x.name === name);
  if (!f) throw new Error(`${table}.${name} がありません`);
  return f.id;
};
const field = (id: number, opts: JsonObject | null = null): Json => ['field', id, opts];

async function newCard(name: string, db: number, query: JsonObject, extra: JsonObject = {}) {
  return mb.post<Card>('/api/card', {
    name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null,
    dataset_query: { database: db, ...query }, ...extra,
  });
}

// 前の回で作ったものを片付ける（質問・ダッシュボードはアーカイブ、セグメント・メトリックもアーカイブ）
async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.dashboards()) if (d.name.startsWith(TAG)) await mb.put(`/api/dashboard/${d.id}`, { archived: true });
  for (const kind of ['segment', 'metric'] as const)
    for (const x of (await mb.legacyItems(kind)).items)
      if (x.name.startsWith(TAG)) await mb.call('DELETE', `/api/${kind}/${x.id}?revision_message=cleanup`);
}

// 旧 1（販売）：クエリビルダー、セグメント・メトリック、SQL、フィールドフィルター付きの SQL、モデル、モデルを元にした質問、ダッシュボード
async function makeSales(old: number) {
  const md = await mb.metadata(old);
  const orders = tableOf(md, 'public', 'orders').id;
  const qty = fieldOf(md, 'public', 'orders', 'quantity');
  const custId = fieldOf(md, 'public', 'orders', 'customer_id');
  const pref = fieldOf(md, 'public', 'customers', 'prefecture');
  const seg = await mb.post<{ id: number }>('/api/segment', {
    name: `${TAG} 大口の注文`, table_id: orders, description: '数量 5 以上',
    definition: { 'source-table': orders, filter: ['>=', field(qty), 5] },
  });
  const met = await mb.post<{ id: number }>('/api/metric', {
    name: `${TAG} 総数量`, table_id: orders, description: '数量の合計',
    definition: { 'source-table': orders, aggregation: [['sum', field(qty)]] },
  });
  // v0.48 の POST は caveats を捨てるので、付け替えのときと同じく PUT で付けておく
  await mb.put(`/api/metric/${met.id}`, { caveats: '返品を含む', revision_message: '結合テストの準備' });
  // 新に移すメタデータ（テーブルと列の説明）と、旧 1 だけを見られるグループの権限
  await mb.put(`/api/table/${orders}`, { description: `${TAG} 注文の明細` });
  await mb.put(`/api/field/${qty}`, { description: `${TAG} 注文した数`, semantic_type: 'type/Quantity' });
  const name = `${TAG} 営業チーム`;
  const g = (await mb.permissionGroups()).find((x) => x.name === name) ?? (await mb.post<{ id: number }>('/api/permissions/group', { name }));
  const graph = await mb.permissionGraph();
  await mb.putPermissionGraph({ revision: graph.revision, groups: { [String(g.id)]: { [String(old)]: { data: { native: 'write', schemas: 'all' } } } } });
  const byPref = await newCard('都道府県ごとの注文数', old, {
    type: 'query', query: { 'source-table': orders, aggregation: [['count']], breakout: [field(pref, { 'source-field': custId })] },
  });
  const legacyQ = await newCard('大口の注文の総数量', old, {
    type: 'query', query: { 'source-table': orders, aggregation: [['metric', met.id]], filter: ['segment', seg.id] },
  });
  const sql = await newCard('SQL の注文数', old, { type: 'native', native: { query: 'SELECT count(*) FROM orders', 'template-tags': {} } });
  const ff = await newCard('フィールドフィルター付きの SQL', old, {
    type: 'native',
    native: {
      query: 'SELECT count(*) FROM customers WHERE {{pref}}',
      'template-tags': {
        pref: { id: '6b1f3a2e-0000-4000-8000-000000000001', name: 'pref', 'display-name': '都道府県', type: 'dimension', dimension: field(pref), 'widget-type': 'string/=' },
      },
    },
  });
  const model = await newCard('注文のモデル', old, { type: 'query', query: { 'source-table': orders } }, { dataset: true });
  const onModel = await newCard('モデルを元にした質問', old, { type: 'query', query: { 'source-table': `card__${model.id}`, aggregation: [['count']] } });
  const dash = await mb.post<{ id: number }>('/api/dashboard', { name: `${TAG} 販売`, parameters: [] });
  await mb.put(`/api/dashboard/${dash.id}`, {
    parameters: [{ id: 'p-pref', name: '都道府県', slug: 'pref', type: 'string/=' }],
    dashcards: [
      { id: -1, card_id: byPref.id, row: 0, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-pref', card_id: byPref.id, target: ['dimension', field(pref, { 'source-field': custId })] }] },
      { id: -2, card_id: ff.id, row: 0, col: 8, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-pref', card_id: ff.id, target: ['dimension', ['template-tag', 'pref']] }] },
      { id: -3, card_id: legacyQ.id, row: 4, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {}, parameter_mappings: [] },
    ],
  });
  return [byPref, legacyQ, sql, ff, model, onModel].map((c) => c.id);
}

// 旧 2（在庫）：スキーマ（inventory）のあるテーブルと、外部キーでの結合
async function makeStock(old: number) {
  const md = await mb.metadata(old);
  const stock = tableOf(md, 'inventory', 'stock').id;
  const qty = fieldOf(md, 'inventory', 'stock', 'quantity');
  const wh = fieldOf(md, 'inventory', 'stock', 'warehouse_id');
  const city = fieldOf(md, 'public', 'warehouses', 'city');
  const a = await newCard('倉庫の都市ごとの在庫数', old, {
    type: 'query', query: { 'source-table': stock, aggregation: [['sum', field(qty)]], breakout: [field(city, { 'source-field': wh })] },
  });
  const b = await newCard('SQL の在庫の行数', old, { type: 'native', native: { query: 'SELECT count(*) FROM inventory.stock', 'template-tags': {} } });
  return [a.id, b.id];
}

const fmtRun = (r: { status: string; rowCount: number; error?: string } | null) => (r ? `${r.status}・${r.rowCount} 行${r.error ? `（${r.error.slice(0, 60)}）` : ''}` : '-');

function writeLog(title: string, log: ExecutionLog, ms: number) {
  report.push(`#### ${title}（${(ms / 1000).toFixed(1)} 秒）`, '');
  report.push(`記録：${log.items.length} 件（失敗 ${log.items.filter((i) => !i.ok).length} 件）、止めた：${log.stopped ? 'はい' : 'いいえ'}`, '');
  for (const i of log.items.filter((x) => !x.ok)) report.push(`- 失敗：${i.kind} ${i.id} ${i.name}：${i.error ?? ''}`);
  report.push('| 質問 | 前 | 後 | 同じ |', '|---|---|---|---|');
  for (const r of log.runs) report.push(`| ${r.id} ${r.name} | ${fmtRun(r.before)} | ${fmtRun(r.after)} | ${r.same ? '○' : '×'} |`);
  report.push('');
}

// 旧→新の組（1 つ以上）を、サイトの 1 つの計画にまとめて付け替え、元に戻す（R1）
async function switchAndBack(names: [string, string][], made: number[]) {
  const inputs: SitePairInput[] = [];
  for (const [oldName, newName] of names) {
    const [oldId, newId] = [await dbId(oldName), await dbId(newName)];
    inputs.push({
      oldDb: { id: oldId, name: oldName }, newDb: { id: newId, name: newName },
      source: await extractOld(mb, oldId, () => {}), newMd: await mb.metadata(newId),
      overrides: emptyOverrides(), excluded: new Set(), include: true,
    });
  }
  const site = buildSitePlan(inputs);
  const sp = site.plan;
  expect(sp.stops).toEqual([]);
  const cards = sp.pairs.flatMap((p) => p.plan.cards);
  const meta = sp.pairs.flatMap((p) => p.plan.meta);
  const perms = sp.pairs.flatMap((p) => p.plan.permissions.map((c) => ({ ...c, newDb: p.newDb.id })));
  // 作った質問はすべて書き換えられる（止めるものがない）こと
  expect(cards.map((p) => p.card.id).sort()).toEqual([...made].sort());
  const backup = makeBackup(sp, await siteInfo(mb, 'test-site-1'), await executorOf(mb), new Date());
  // 記録に、サイト（site-uuid）と実行者（ログインした管理者のメールアドレス）が残る（F-8、R3）
  expect(backup.executor).toEqual({ via: 'session', email: EMAIL });
  expect(backup.site.uuid).toMatch(/^[0-9a-f-]{36}$/);
  const ids = cards.map((p) => p.card.id);
  const before = await runCards(mb, ids, '書き換える前の実行', opts);
  // 新のメタデータと権限の、書き換える前の値（元に戻したあとに比べる）
  const metaNow = async () => {
    const byId = new Map<string, JsonObject>();
    for (const p of sp.pairs) {
      const md = await mb.metadata(p.newDb.id);
      for (const t of md.tables) {
        byId.set(`table:${t.id}`, t as unknown as JsonObject);
        for (const f of t.fields) byId.set(`field:${f.id}`, f as unknown as JsonObject);
      }
    }
    return meta.map((c) => Object.fromEntries(Object.keys(c.after).map((k) => [k, byId.get(`${c.kind}:${c.newId}`)?.[k] ?? null])));
  };
  const permsNow = async () => {
    const g = (await mb.permissionGraph()).groups as Record<string, Record<string, Json>>;
    return perms.map((c) => g[c.groupId]?.[String(c.newDb)] ?? null);
  };
  const metaBefore = await metaNow();
  const permsBefore = await permsNow();
  const ep = buildSiteExecutionPlan(sp);
  report.push(
    `### ${names.map(([o, n]) => `${o} → ${n}`).join('、')}`,
    '',
    `計画：組 ${sp.pairs.length}、質問 ${cards.length}、ダッシュボード ${sp.dashboards.length}、メタデータ ${meta.length}、権限 ${new Set(perms.map((p) => p.groupId)).size} グループ、セグメント・メトリック ${sp.pairs.flatMap((p) => p.plan.legacy ?? []).length}。呼び出し ${ep.steps.length} 件`,
    '',
  );

  let t = Date.now();
  const log = await executeSite(mb, sp, before, opts, { site: backup.site, records: [] });
  writeLog('付け替え', log, Date.now() - t);
  expect(log.items.filter((i) => !i.ok)).toEqual([]);
  expect(rollbackAdvice(log)).toBeNull();
  expect(log.runs.every((r) => r.same && r.after?.status === 'completed')).toBe(true);
  for (const p of sp.pairs) for (const c of p.plan.cards) expect((await mb.card(c.card.id)).database_id).toBe(p.newDb.id);
  expect(await metaNow()).toEqual(meta.map((c) => c.after));
  expect(await permsNow()).toEqual(perms.map((c) => c.after));
  // ダッシュボードは、全部の組の対応を合わせた値になっている（後の組が前の組の変更を上書きしていない）
  for (const d of sp.dashboards) {
    const now = await mb.dashboard(d.dashboard.id);
    expect(pick(now.dashcards as never)).toEqual(pick(d.after.dashcards as never));
  }

  // 記録を JSON にして読み込み直してから元に戻す（画面で保存・読み込みするのと同じ）
  const saved = parseBackup(JSON.stringify({ ...backup, results: log }));
  // 同じ計画は、このサイトでもう送ったので作れない（S3）
  expect(() => buildSiteExecutionPlan(sp, { site: backup.site, records: [saved] })).toThrow('実行済み');
  const rp = buildRollbackPlan(saved, saved.site);
  t = Date.now();
  const back = await rollback(mb, saved, opts);
  writeLog(`元に戻す（呼び出し ${rp.steps.length} 件）`, back, Date.now() - t);
  expect(back.items.filter((i) => !i.ok)).toEqual([]);
  expect(back.runs.every((r) => r.same && r.after?.status === 'completed')).toBe(true);
  // 定義が書き換える前と同じ
  for (const c of backupCards(saved)) expect((await mb.card(c.id)).dataset_query).toEqual(c.before.dataset_query);
  for (const d of saved.dashboards) {
    const now = await mb.dashboard(d.id);
    expect(pick(now.dashcards as never)).toEqual(pick(d.before.dashcards as never));
  }
  expect(await metaNow()).toEqual(metaBefore);
  // 権限は「なし」で埋めて送る（restore）。Metabase は「なし」を項目なしとして返すので、書き換える前と同じになる
  expect(await permsNow()).toEqual(permsBefore);
  // 付け替えで作ったセグメント・メトリックはアーカイブされた
  for (const c of log.created ?? []) expect((await mb.get<{ archived: boolean }>(`/api/${c.kind}/${c.id}`)).archived).toBe(true);
  return { sp, log, back };
}

// 載せた順は応答で変わるので、質問の ID で並べて比べる
const pick = (x: { card_id?: unknown; parameter_mappings?: unknown }[]) =>
  x.map((dc) => [dc.card_id, dc.parameter_mappings]).sort((a, b) => Number(a[0]) - Number(b[0]));

// 販売と在庫の両方の質問を載せたダッシュボード。1 つのフィルターを、それぞれの組の列に割り当てる
async function makeShared(sales: number, stock: number, salesCard: number, stockCard: number) {
  const [smd, kmd] = [await mb.metadata(sales), await mb.metadata(stock)];
  const pref = fieldOf(smd, 'public', 'customers', 'prefecture');
  const city = fieldOf(kmd, 'public', 'warehouses', 'city');
  const dash = await mb.post<{ id: number }>('/api/dashboard', { name: `${TAG} 販売と在庫`, parameters: [] });
  await mb.put(`/api/dashboard/${dash.id}`, {
    parameters: [{ id: 'p-place', name: '場所', slug: 'place', type: 'string/=' }],
    dashcards: [
      { id: -1, card_id: salesCard, row: 0, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-place', card_id: salesCard, target: ['dimension', field(pref, { 'source-field': fieldOf(smd, 'public', 'orders', 'customer_id') })] }] },
      { id: -2, card_id: stockCard, row: 0, col: 8, size_x: 8, size_y: 4, series: [], visualization_settings: {},
        parameter_mappings: [{ parameter_id: 'p-place', card_id: stockCard, target: ['dimension', field(city, { 'source-field': fieldOf(kmd, 'inventory', 'stock', 'warehouse_id') })] }] },
    ],
  });
  return dash.id;
}

const made: number[] = [];

describe('検証環境での結合テスト（実行と元に戻す）', () => {
  beforeAll(async () => {
    mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
    await cleanUp();
    const v = await mb.version();
    report.push(`## 結合テストの結果`, '', `Metabase ${v}（${URL}）、データの DB は PostgreSQL 14。${new Date().toISOString()}`, '');
  });
  afterAll(async () => {
    console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
    await mb?.logout();
  });

  it('旧 1（販売）→ 新 1：セグメント・メトリックを作って ID を差し込み、元に戻すと外す', async () => {
    made.push(...(await makeSales(await dbId('旧1（販売）'))));
    const { sp, log } = await switchAndBack([['旧1（販売）', '新1（販売）']], made);
    expect(sp.dashboards.length).toBe(1);
    expect(sp.pairs[0]!.plan.meta.length).toBe(2);
    // setup.py のテスト用一般ユーザーのグループ（検証の閲覧者、3-5a）も旧 1 の権限を持つので、一緒に移す
    expect(sp.pairs[0]!.plan.permissions.map((p) => p.groupName).sort()).toEqual([`${TAG} 営業チーム`, '検証の閲覧者'].sort());
    expect(log.created?.map((c) => c.kind).sort()).toEqual(['metric', 'segment']);
  });

  it('旧 2（在庫）→ 新 2：スキーマのあるテーブル', async () => {
    const stock = await makeStock(await dbId('旧2（在庫）'));
    await switchAndBack([['旧2（在庫）', '新2（在庫）']], stock);
    made.push(...stock);
  });

  it('2 組を 1 つの計画で：両方の組の質問を載せたダッシュボードは、全部の組の対応を合わせて 1 回だけ送る', async () => {
    const [sales, stock] = [await dbId('旧1（販売）'), await dbId('旧2（在庫）')];
    const dash = await makeShared(sales, stock, made[0]!, made.at(-2)!);
    const { sp } = await switchAndBack([['旧1（販売）', '新1（販売）'], ['旧2（在庫）', '新2（在庫）']], made);
    expect(sp.pairs.length).toBe(2);
    expect(sp.dashboards.map((d) => d.dashboard.id)).toContain(dash);
    expect(buildSiteExecutionPlan(sp).steps.filter((s) => s.key === `dashboard:${dash}`)).toHaveLength(1);
  });
});
