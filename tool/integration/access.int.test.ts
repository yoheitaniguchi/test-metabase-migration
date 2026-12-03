// 結合テスト（3-5a、#49）：テスト用の一般ユーザーでの閲覧確認と、定期送信・警告の参照先の確かめを、検証環境の Metabase（v0.48）で通す。
// 1. 付け替え（画面の実行器。権限も新に移す）のあとは、一般ユーザーでも管理者と同じように開けて実行でき、定期送信・警告も新を向く
// 2. 権限を付け替えずに質問だけを新にしたとき（質問のデータソースを書き換えて模す）、一般ユーザーのデータの権限の付け替え漏れが出る。
//    警告に載せた質問を 1 つ旧に残すと、旧のままとして出る
// 一般ユーザー・グループ・権限は setup.py で作る（架空のもの）。パスワードは環境変数で受け取り、保存しない。
// 定期送信・警告は、このテストの中で作り、終わりにアーカイブする（送信はしない。宛先は example.com）。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allDashboards, checkAsUser, checkDeliveries } from '../src/api/accessRun';
import { executeSite, rollback, runCards } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { cardsUsing, databaseNames, takeSnapshot } from '../src/api/queryRun';
import { executorOf, siteInfo } from '../src/api/site';
import { cardsNow } from '../src/app/checkModel';
import { deliveryProblems, userProblems, type DeliveryCheck, type UserCheck } from '../src/core/accessCheck';
import { makeBackup, parseBackup, type Backup } from '../src/core/backup';
import { emptyOverrides } from '../src/core/mapping';
import { parseSnapshot, type QuerySnapshot } from '../src/core/queryCheck';
import { buildSitePlan } from '../src/core/sitePlan';
import type { Card, JsonObject } from '../src/core/types';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const USER_EMAIL = env['MB_TEST_USER_EMAIL'] ?? 'viewer@example.com'; // setup.py のテスト用一般ユーザー
const USER_PASSWORD = env['MB_TEST_USER_PASSWORD'] ?? 'test-user-pass-1';
const TAG = '[一般ユーザー]';
const opts = { concurrency: 1, timeoutMs: 60000, shouldStop: () => false, onProgress: () => {} };
const runOpts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];
let mb: Metabase;
let old1 = 0;
let new1 = 0;
let pending: Backup | null = null;
const id: Record<string, number> = {};

async function cleanUp() {
  for (const p of await mb.get<JsonObject[]>('/api/pulse')) if (String(p['name']).startsWith(TAG)) await mb.put(`/api/pulse/${String(p['id'])}`, { archived: true });
  for (const a of await mb.get<JsonObject[]>('/api/alert')) {
    const c = a['card'] as JsonObject | null;
    if (c && String(c['name']).startsWith(TAG)) await mb.put(`/api/alert/${String(a['id'])}`, { archived: true });
  }
  for (const c of await mb.get<Card[]>('/api/card')) if (c.name.startsWith(TAG) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.get<JsonObject[]>('/api/dashboard')) if (String(d['name']).startsWith(TAG) && !d['archived']) await mb.put(`/api/dashboard/${String(d['id'])}`, { archived: true });
}

const channel = { channel_type: 'email', enabled: true, recipients: [{ email: 'someone@example.com' }], schedule_type: 'daily', schedule_hour: 8, schedule_day: null, schedule_frame: null };

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
  const dbs = await mb.databases();
  old1 = dbs.find((d) => d.name === '旧1（販売）')!.id;
  new1 = dbs.find((d) => d.name === '新1（販売）')!.id;
  const native = async (key: string, query: string) =>
    (id[key] = (await mb.post<Card>('/api/card', { name: `${TAG} ${key}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: old1, type: 'native', native: { query } } })).id);
  await native('注文の数', 'SELECT count(*) AS n FROM orders');
  await native('顧客の一覧', 'SELECT id, prefecture FROM customers');
  await native('警告を付けた質問', 'SELECT id FROM orders WHERE quantity >= 5');
  const d = await mb.post<JsonObject>('/api/dashboard', { name: `${TAG} 販売`, collection_id: null });
  id['ダッシュボード'] = Number(d['id']);
  await mb.put(`/api/dashboard/${id['ダッシュボード']}`, {
    dashcards: [{ id: -1, card_id: id['注文の数'], row: 0, col: 0, size_x: 4, size_y: 4 }, { id: -2, card_id: id['顧客の一覧'], row: 0, col: 4, size_x: 4, size_y: 4 }],
  });
  const dcs = (await mb.get<JsonObject>(`/api/dashboard/${id['ダッシュボード']}`))['dashcards'] as JsonObject[];
  // 定期送信（ダッシュボードのサブスクリプション）と警告。作るだけで、送信はしない
  await mb.post('/api/pulse', {
    name: `${TAG} 毎朝の販売`,
    dashboard_id: id['ダッシュボード'],
    cards: dcs.map((dc) => ({ id: dc['card_id'], include_csv: false, include_xls: false, dashboard_card_id: dc['id'] })),
    channels: [channel],
    skip_if_empty: false,
  });
  await mb.post('/api/alert', { card: { id: id['警告を付けた質問'], include_csv: false, include_xls: false }, alert_condition: 'rows', alert_first_only: false, alert_above_goal: null, channels: [channel] });
});

afterAll(async () => {
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
  if (!mb) return;
  if (pending) await rollback(mb, pending, runOpts, 'test-site-1');
  await cleanUp();
  await mb.logout();
});

// 一般ユーザーでログインして確かめ、終わったらログアウトする
async function asUser(before: QuerySnapshot, after: QuerySnapshot): Promise<UserCheck> {
  const user = await Metabase.login(URL, null, USER_EMAIL, USER_PASSWORD);
  try {
    expect((await user.currentUser()).is_superuser).toBe(false);
    return await checkAsUser(user, USER_EMAIL, before, after, await allDashboards(mb), await databaseNames(mb), opts);
  } finally {
    await user.logout();
  }
}

const lines = (u: UserCheck, d: DeliveryCheck) => [
  '| 種類 | 名前 | 一般ユーザー |',
  '|---|---|---|',
  ...u.databases.map((x) => `| データソース | ${x.old.name} → ${x.new.name} | データ ${x.old.data ? 'あり' : 'なし'} → ${x.new.data ? 'あり' : 'なし'}、SQL ${x.old.native ? 'あり' : 'なし'} → ${x.new.native ? 'あり' : 'なし'} |`),
  ...u.dashboards.map((x) => `| ダッシュボード | ${x.name} | 開く：${x.open} |`),
  ...u.cards.map((x) => `| 質問 | ${x.name} | 開く：${x.open}、実行：${x.run} |`),
  ...d.items.map((i) => `| ${i.kind === 'subscription' ? '定期送信' : '警告'} | ${i.name} | ${i.cards.map((c) => `${c.name}（${c.databaseName}、${c.state}）`).join('、')} |`),
  '',
  '直すもの：',
  ...[...userProblems(u), ...deliveryProblems(d)].map((p) => `- ${p}`),
  '',
];

describe('一般ユーザーでの閲覧確認と、定期送信・警告の参照先（v0.48）', () => {
  let before: QuerySnapshot;

  it('付け替え（権限も新に移す）のあとは、一般ユーザーでも通り、定期送信・警告も新を向く', async () => {
    const site = await siteInfo(mb, 'test-site-1');
    before = parseSnapshot(JSON.stringify(await takeSnapshot(mb, '移行前', site, await mb.version(), (await cardsUsing(mb, [old1])).filter((c) => c.name.startsWith(TAG)), opts)));
    const sp = buildSitePlan([{ oldDb: { id: old1, name: '旧1（販売）' }, newDb: { id: new1, name: '新1（販売）' }, source: await extractOld(mb, old1, () => {}), newMd: await mb.metadata(new1), overrides: emptyOverrides(), excluded: new Set(), include: true }]).plan;
    const backup = makeBackup(sp, site, await executorOf(mb), new Date());
    const ids = sp.pairs.flatMap((p) => p.plan.cards.map((c) => c.card.id));
    const log = await executeSite(mb, sp, await runCards(mb, ids, '書き換える前の実行', runOpts), runOpts, { site, records: [] });
    pending = parseBackup(JSON.stringify({ ...backup, results: log }));
    expect(log.items.filter((i) => !i.ok)).toEqual([]);

    const now = await mb.get<JsonObject[]>('/api/card');
    const names = await databaseNames(mb);
    const after = await takeSnapshot(mb, '移行後', site, await mb.version(), cardsNow(before, now, (x) => names.get(x)), opts);
    const u = await asUser(before, after);
    const d = await checkDeliveries(mb, before, now, names);
    expect(u.databases).toMatchObject([{ old: { id: old1, data: true }, new: { id: new1, data: true }, missing: [] }]);
    expect(u.dashboards).toEqual([{ id: id['ダッシュボード'], name: `${TAG} 販売`, open: 'ok' }]);
    expect(u.cards.every((c) => c.open === 'ok' && c.run === 'ok')).toBe(true);
    expect(d.items.map((i) => [i.kind, i.cards.map((c) => c.state)])).toEqual([['alert', ['new']], ['subscription', ['new', 'new']]]);
    expect([...userProblems(u), ...deliveryProblems(d)]).toEqual([]);
    report.push(`## 一般ユーザーと定期送信・警告（${await mb.version()}）`, '', '### 付け替え（権限も新に移す）のあと', '', ...lines(u, d));

    const back = await rollback(mb, pending, runOpts, 'test-site-1');
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    pending = null;
  });

  it('権限を付け替えずにおくと、一般ユーザーで通らないことが出る。警告の質問を旧に残すと、旧のままと出る', async () => {
    // 元に戻したあと、一般ユーザーは新1 のデータの権限を持たない（setup.py の状態）
    const user = await Metabase.login(URL, null, USER_EMAIL, USER_PASSWORD);
    await expect(user.get(`/api/database/${new1}`)).rejects.toMatchObject({ status: 403 });
    await user.logout();
    // 質問だけを新1 にする（権限は移さない）。警告を付けた質問は旧1 に残す
    for (const key of ['注文の数', '顧客の一覧']) {
      const c = await mb.get<Card>(`/api/card/${id[key]}`);
      await mb.put(`/api/card/${id[key]}`, { dataset_query: { ...c.dataset_query, database: new1 } });
    }
    const site = await siteInfo(mb, 'test-site-1');
    const now = await mb.get<JsonObject[]>('/api/card');
    const names = await databaseNames(mb);
    const after = await takeSnapshot(mb, '移行後', site, await mb.version(), cardsNow(before, now, (x) => names.get(x)), opts);
    const u = await asUser(before, after);
    const d = await checkDeliveries(mb, before, now, names);
    expect(u.databases).toMatchObject([{ old: { id: old1, data: true, native: true }, new: { id: new1, data: false, native: false }, missing: ['data', 'native'] }]);
    // 保存した質問を見るのに要るのはコレクションの権限なので、質問は開けて実行できる。データの権限がないので、絞り込みや編集ができない
    expect(u.cards.every((c) => c.open === 'ok' && c.run === 'ok')).toBe(true);
    expect(userProblems(u)).toEqual([`データソース「新1（販売）」：旧「旧1（販売）」で持っていたデータの権限（絞り込み・ドリルスルー・編集）とSQL を書く権限がありません（権限の付け替え漏れ）`]);
    expect(d.items.map((i) => [i.kind, i.cards.map((c) => c.state)])).toEqual([['alert', ['old']], ['subscription', ['new', 'new']]]);
    expect(deliveryProblems(d)).toHaveLength(1);
    report.push('### 権限を付け替えず、警告の質問を旧に残したとき', '', ...lines(u, d));
  });
});
