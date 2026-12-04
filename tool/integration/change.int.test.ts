// 結合テスト（4-2a、#61）：F-4 の追加・変更・アーカイブを、検証環境の Metabase（v0.48）で送り、元に戻す。
// 第 1 回の対象（docs/tool/f4-targets.md）：質問・モデル、ダッシュボード、コレクション、セグメント・メトリック、データの権限・コレクションの権限。
// 1. 送ると意図どおりに変わり、もう一度送ると、変更・アーカイブ・権限は済んでいるので送らない
// 2. 元に戻すと、変えた項目・アーカイブ・権限が前の値に戻り、追加したものはアーカイブになる（削除はしない）
// 質問などはこのテストで作り、終わりにアーカイブする。権限は setup.py のグループ「検証の閲覧者」を使い、終わりに元に戻す。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeChanges, prepareChanges, rollbackChanges, runPlan } from '../src/api/executor';
import { Metabase } from '../src/api/metabase';
import { executorOf } from '../src/api/site';
import { buildChangePlan, type Change, type ChangeRecord } from '../src/core/changePlan';
import { ref, type ExecutionPlan } from '../src/core/execplan';
import type { ExecutionLog } from '../src/core/backup';
import type { Card, DatabaseMetadata, Json, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const TAG = '[F-4]';
const GROUP = '検証の閲覧者';
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
const id: Record<string, number> = {};
let old1 = 0;
let new2 = 0;
let group = '';
let done: ChangeRecord | null = null;
let undone = false;

async function cleanUp() {
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.get<JsonObject[]>('/api/dashboard')) if (String(d['name']).startsWith(TAG) && !d['archived']) await mb.put(`/api/dashboard/${String(d['id'])}`, { archived: true });
  for (const c of await mb.get<JsonObject[]>('/api/collection')) if (String(c['name']).startsWith(TAG) && !c['archived']) await mb.put(`/api/collection/${String(c['id'])}`, { archived: true });
  for (const kind of ['segment', 'metric'] as const)
    for (const x of (await mb.legacyItems(kind)).items) if (x.name.startsWith(TAG)) await mb.put(`/api/${kind}/${x.id}`, { archived: true, revision_message: 'cleanup' });
}

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const dbs = await mb.databases();
  old1 = dbs.find((d) => d.name === '旧1（販売）')!.id;
  new2 = dbs.find((d) => d.name === '新2（在庫）')!.id;
  group = String((await mb.get<JsonObject[]>('/api/permissions/group')).find((g) => g['name'] === GROUP)!['id']);
  const md = await mb.get<DatabaseMetadata>(`/api/database/${old1}/metadata`);
  const orders = md.tables.find((t) => t.name === 'orders')!;
  const quantity = orders.fields.find((f) => f.name === 'quantity')!.id;
  const native = (sql: string) => ({ database: old1, type: 'native', native: { query: sql } });
  id['質問'] = (await mb.post<Card>('/api/card', { name: `${TAG} 注文の数`, display: 'scalar', visualization_settings: {}, collection_id: null, dataset_query: native('SELECT count(*) FROM orders') })).id;
  id['モデル'] = (await mb.post<Card>('/api/card', { name: `${TAG} 注文のモデル`, type: 'model', dataset: true, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: native('SELECT * FROM orders') })).id;
  id['ダッシュボード'] = Number((await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 古いダッシュボード`, collection_id: null }))['id']);
  id['コレクション'] = Number((await mb.post<JsonObject>('/api/collection', { name: `${TAG} 古い置き場`, color: '#509EE3' }))['id']);
  id['セグメント'] = Number((await mb.post<JsonObject>('/api/segment', { name: `${TAG} 大口`, table_id: orders.id, definition: { 'source-table': orders.id, filter: ['>', ['field', quantity, null], 3] } }))['id']);
  id['メトリック'] = Number((await mb.post<JsonObject>('/api/metric', { name: `${TAG} 注文数`, table_id: orders.id, definition: { 'source-table': orders.id, aggregation: [['count']] } }))['id']);
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  if (done && !undone) await rollbackChanges(mb, done, opts, 'test-site-1');
  await cleanUp();
  await mb.logout();
});

const changes = (): Change[] => [
  { op: 'create', kind: 'collection', name: `${TAG} 移行の直し`, body: { name: `${TAG} 移行の直し`, color: '#509EE3' } },
  {
    op: 'create',
    kind: 'card',
    name: `${TAG} 注文の数（直し）`,
    body: { name: `${TAG} 注文の数（直し）`, display: 'scalar', visualization_settings: {}, collection_id: ref('change:0', 'id') as unknown as Json, dataset_query: { database: old1, type: 'native', native: { query: 'SELECT count(*) AS n FROM orders' } } },
  },
  { op: 'update', kind: 'card', id: id['質問'], name: `${TAG} 注文の数`, body: { description: 'F-4 で直した', dataset_query: { database: old1, type: 'native', native: { query: 'SELECT count(*) AS n FROM orders WHERE quantity > 0' } } } },
  { op: 'update', kind: 'card', id: id['モデル'], name: `${TAG} 注文のモデル`, body: { name: `${TAG} 注文のモデル（直し）` } },
  { op: 'archive', kind: 'dashboard', id: id['ダッシュボード'], name: `${TAG} 古いダッシュボード` },
  { op: 'update', kind: 'collection', id: id['コレクション'], name: `${TAG} 古い置き場`, body: { description: '使わない' } },
  { op: 'update', kind: 'segment', id: id['セグメント'], name: `${TAG} 大口`, body: { description: '5 個以上' } },
  { op: 'archive', kind: 'metric', id: id['メトリック'], name: `${TAG} 注文数` },
  { op: 'update', kind: 'permissions', name: `${GROUP}：新2 のデータ`, groups: { [group]: { [String(new2)]: { data: { schemas: 'all', native: 'write' } } } } },
  { op: 'update', kind: 'collection-permissions', name: `${GROUP}：古い置き場`, groups: { [group]: { [String(id['コレクション'])]: 'write' } } },
];

// v0.48.5 は、アーカイブしたダッシュボードを GET すると 404（error_code: archived）を返す。アーカイブの一覧で確かめる
async function dashboardArchived(dashboardId: number) {
  const archived = await mb.get<JsonObject[]>('/api/dashboard/?f=archived');
  return archived.some((d) => d['id'] === dashboardId);
}

// 確かめる項目の今の値
async function snapshot() {
  const card = await mb.get<JsonObject>(`/api/card/${id['質問']}`);
  const model = await mb.get<JsonObject>(`/api/card/${id['モデル']}`);
  const perms = await mb.get<JsonObject>('/api/permissions/graph');
  const colls = await mb.get<JsonObject>('/api/collection/graph');
  const g = (x: JsonObject) => ((x['groups'] as Record<string, JsonObject>)[group] ?? {}) as JsonObject;
  return {
    card: { description: card['description'] ?? null, sql: (card['dataset_query'] as { native: { query: string } }).native.query },
    model: model['name'],
    dashboard: await dashboardArchived(id['ダッシュボード']!),
    collection: (await mb.get<JsonObject>(`/api/collection/${id['コレクション']}`))['description'] ?? null,
    segment: (await mb.get<JsonObject>(`/api/segment/${id['セグメント']}`))['description'] ?? null,
    metric: (await mb.get<JsonObject>(`/api/metric/${id['メトリック']}`))['archived'],
    perm: g(perms)[String(new2)] ?? null,
    coll: g(colls)[String(id['コレクション'])] ?? null,
  };
}

const lines = (title: string, log: ExecutionLog) => [
  `### ${title}`,
  '',
  '| 種類 | ID | 名前 | 結果 |',
  '|---|---|---|---|',
  ...log.items.map((i) => `| ${i.kind} | ${i.id} | ${i.name} | ${i.ok ? (i.done ? '済んでいた' : 'できた') : `失敗：${i.error ?? ''}`} |`),
  '',
];

describe('F-4 の追加・変更・アーカイブと元に戻す（v0.48）', () => {
  it('送ると意図どおりに変わり、もう一度送ると済んでいるので送らない。元に戻すと前の値に戻り、追加したものはアーカイブになる', async () => {
    const before = await snapshot();
    const r = await prepareChanges(mb, changes(), 'test-site-1', await executorOf(mb), new Date());
    const plan = buildChangePlan(r);
    expect(plan.steps.every((s) => s.request?.method !== ('DELETE' as string))).toBe(true);
    const log = await executeChanges(mb, r, opts);
    done = { ...r, results: log };
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    const made = Object.fromEntries((log.created ?? []).map((c) => [c.kind, c.id]));
    const after = await snapshot();
    expect(after).toEqual({
      card: { description: 'F-4 で直した', sql: 'SELECT count(*) AS n FROM orders WHERE quantity > 0' },
      model: `${TAG} 注文のモデル（直し）`,
      dashboard: true,
      collection: '使わない',
      segment: '5 個以上',
      metric: true,
      perm: { data: { schemas: 'all', native: 'write' } },
      coll: 'write',
    });
    expect((await mb.get<JsonObject>(`/api/card/${made['card']}`))['collection_id']).toBe(made['collection']);
    report.push(`## F-4 の追加・変更・アーカイブ（${await mb.version()}）`, '', ...lines('送ったとき', log));

    // もう一度送ると（記録の指紋で止めずに、同じ計画をそのまま送る）、追加のほかは済んでいるので送らない。
    // ただしダッシュボードのアーカイブは、v0.48.5 ではアーカイブ済みを GET で読めない（404）ので確かめられず、もう一度送る（送っても同じ）
    const again = await runPlan(mb, JSON.parse(JSON.stringify({ ...plan, steps: plan.steps.filter((s) => !s.created && !s.key.startsWith('change:1')) })) as ExecutionPlan, new Map(), opts);
    expect(again.items.every((i) => i.ok)).toBe(true);
    report.push(...lines('もう一度送ったとき（追加を除く）', again));
    expect(again.items.filter((i) => !i.done).map((i) => i.id)).toEqual([id['ダッシュボード']]);
    expect(await dashboardArchived(id['ダッシュボード']!)).toBe(true);
    report.push(...lines('もう一度送ったとき（追加を除く）', again));
    // 記録があれば、同じ変更は作らない
    expect(() => buildChangePlan(r, [done!])).toThrow('送り済みです');

    const back = await rollbackChanges(mb, done, opts, 'test-site-1');
    undone = true;
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect((await mb.get<JsonObject>(`/api/card/${made['card']}`))['archived']).toBe(true);
    expect((await mb.get<JsonObject>(`/api/collection/${made['collection']}`))['archived']).toBe(true);
    report.push(...lines('元に戻したとき', back));
  });
});
