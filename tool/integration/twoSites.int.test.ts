// 結合テスト（K-12、#32）：検証環境（metabase-test-env/）の 2 サイトを切り替えながら、それぞれのサイトで
// 「登録（#30）→ 付け替え → 元に戻す」を通す。段階 2 の完了条件「2 サイト構成で切り替えて両方を付け替え、元に戻せる。
// サイトの取り違えを防ぐ確認が書き込みの前に必ず出る」を確かめる。
// あわせて、段階 1 で単体テスト止まりだったもの（複数の DB をまとめた権限の 1 回の PUT、組をまたぐ {{#}} 参照の SQL）と、
// PR #21 のレビューの提案（JSON にして読み戻した実行計画を送る、付け替え直後の新のメトリックの注意）を実機で確かめる。
//
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす（手順は metabase-test-env/README.md）。
// 登録するデータソースは、登録済みの 新1・新2 と同じ DB を、コンテナ名（mb-test-new-1 など）で指したもの。
// 接続先（ホスト）が違うので、ツールの判定では別のデータソースとして登録される（同じ中身の新 DB を、ツールで登録したことにする）。
// 終わったら、このテストで作ったもの（質問などはアーカイブ、登録したデータソースは削除）を片付ける。登録したものを消すのはテストの片付けで、ツールでは外さない

import { afterAll, describe, expect, it } from 'vitest';
import { executeRegistration, rollback, runCards, runPlan } from '../src/api/executor';
import { extractOld } from '../src/api/extract';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import { runBlock } from '../src/app/switchModel';
import { backupCards, makeBackup, parseBackup, type Backup, type SiteInfo } from '../src/core/backup';
import { buildSiteExecutionPlan, type ExecutionPlan } from '../src/core/execplan';
import { checkSiteIdentity } from '../src/core/guards';
import { emptyOverrides } from '../src/core/mapping';
import { buildRegistrationPlan, parseDefinitions, planRegistration } from '../src/core/register';
import { buildSitePlan, type SitePairInput } from '../src/core/sitePlan';
import type { Card, DatabaseMetadata, Json, JsonObject } from '../src/core/types';
import type { Site } from '../src/relay/sites';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const DB_PASSWORD_ENV = 'MB_TEST_DB_PASSWORD';
const DB_PASSWORD = env[DB_PASSWORD_ENV] ?? 'dbpass';
// サイト定義（sites.example.json と同じ。2 つ目は「本番」の扱いにして、取り違えの確かめを本番の側で行う）
const SITES: Site[] = [
  { name: 'test-site-1', environment: '検証', url: env['MB_TEST_URL'] ?? 'http://localhost:3000' },
  { name: 'test-site-2', environment: '本番', url: env['MB_TEST_URL_2'] ?? 'http://localhost:3001' },
];
const TAG = '[2サイト]';
const OTHER_TAGS = [TAG, '[結合]']; // ほかの結合テストが残したもの（旧に向いた質問）も、計画に入らないよう片付ける
const opts = { onProgress: () => {}, shouldStop: () => false };
const report: string[] = [];

const field = (id: number, o: JsonObject | null = null): Json => ['field', id, o];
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
const dbId = async (mb: Metabase, name: string) => {
  const d = (await mb.databases()).find((x) => x.name === name);
  if (!d) throw new Error(`${name} がありません。metabase-test-env/setup.py を実行してください`);
  return d.id;
};

// このテストとほかの結合テストが作ったものを片付ける
async function cleanUp(mb: Metabase) {
  const tagged = (name: string) => OTHER_TAGS.some((t) => name.startsWith(t));
  for (const c of await mb.get<Card[]>('/api/card')) if (tagged(c.name) && !c.archived) await mb.put(`/api/card/${c.id}`, { archived: true });
  for (const d of await mb.dashboards()) if (tagged(d.name)) await mb.put(`/api/dashboard/${d.id}`, { archived: true });
  for (const kind of ['segment', 'metric'] as const)
    for (const x of (await mb.legacyItems(kind)).items) if (tagged(x.name)) await mb.call('DELETE', `/api/${kind}/${x.id}?revision_message=cleanup`);
  for (const d of await mb.databases()) if (d.name.startsWith(TAG)) await mb.call('DELETE', `/api/database/${d.id}`);
  // 権限のグループも消す（残すと、旧に権限を持つグループが増え、switch.int.test.ts の権限の確かめが変わる）
  for (const g of await mb.permissionGroups()) if (g.name.startsWith(TAG)) await mb.call('DELETE', `/api/permissions/group/${g.id}`);
}

// 登録したデータソースの同期（テーブルと列）が、旧と同じ数まで済むのを待つ
async function waitSynced(mb: Metabase, id: number, like: number) {
  const want = (await mb.metadata(like)).tables.length;
  const end = Date.now() + 5 * 60 * 1000;
  for (;;) {
    const md = await mb.metadata(id);
    if (md.tables.length >= want && md.tables.every((t) => t.fields.length > 0)) return md;
    if (Date.now() > end) throw new Error(`データソース ${id} の同期が終わりません`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const NEW1 = `${TAG} 新1（販売）`;
const NEW2 = `${TAG} 新2（在庫）`;
// reversed を true にすると、新2 → 新1 の順に登録する。真っさらな検証環境では両サイトの ID の振り方が同じ（旧・新が 2〜7）なので、
// サイト 2 では順番を入れ替えて、同じ名前のデータソースの ID をサイトごとに違わせる（ID がサイトごとに違う前提をテスト自身で作る）
const definitionsFor = (site: string, reversed = false) => {
  const dbs = [
    { name: NEW1, engine: 'postgres', host: 'mb-test-new-1', port: 5432, dbname: 'data_new_1', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
    { name: NEW2, engine: 'postgres', host: 'mb-test-new-2', port: 5432, dbname: 'data_new_2', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
  ];
  return { kind: 'metabase-database-definitions', version: 1, site, databases: reversed ? dbs.reverse() : dbs };
};

// サイトの中に、付け替える質問などを作る。ID はサイトごとに違う
async function makeContent(mb: Metabase, old1: number, old2: number) {
  const post = (name: string, db: number, query: JsonObject, extra: JsonObject = {}) =>
    mb.post<Card>('/api/card', { name: `${TAG} ${name}`, display: 'table', visualization_settings: {}, collection_id: null, dataset_query: { database: db, ...query }, ...extra });
  const [md1, md2] = [await mb.metadata(old1), await mb.metadata(old2)];
  const orders = tableOf(md1, 'public', 'orders').id;
  const qty = fieldOf(md1, 'public', 'orders', 'quantity');
  const pref = fieldOf(md1, 'public', 'customers', 'prefecture');
  const custId = fieldOf(md1, 'public', 'orders', 'customer_id');
  // セグメントとメトリック（メトリックには注意 caveats を付ける。v0.48 の POST は捨てるので PUT で付ける）
  const seg = await mb.post<{ id: number }>('/api/segment', { name: `${TAG} 大口の注文`, table_id: orders, definition: { 'source-table': orders, filter: ['>=', field(qty), 5] } });
  const met = await mb.post<{ id: number }>('/api/metric', { name: `${TAG} 総数量`, table_id: orders, definition: { 'source-table': orders, aggregation: [['sum', field(qty)]] } });
  await mb.put(`/api/metric/${met.id}`, { caveats: '返品を含む', revision_message: '結合テストの準備' });
  const byPref = await post('都道府県ごとの注文数', old1, { type: 'query', query: { 'source-table': orders, aggregation: [['count']], breakout: [field(pref, { 'source-field': custId })] } });
  const legacyQ = await post('大口の注文の総数量', old1, { type: 'query', query: { 'source-table': orders, aggregation: [['metric', met.id]], filter: ['segment', seg.id] } });
  const stock = await post('SQL の在庫の行数', old2, { type: 'native', native: { query: 'SELECT count(*) AS n FROM inventory.stock', 'template-tags': {} } });
  const stockTable = tableOf(md2, 'inventory', 'stock').id;
  const stockQ = await post('在庫の行数', old2, { type: 'query', query: { 'source-table': stockTable, aggregation: [['count']] } });
  // 組をまたぐ {{#}} 参照：販売（組 1）の SQL が、在庫（組 2）の質問を参照する
  const crossTag = `#${stockQ.id}-zai-ko`;
  const cross = await post('在庫の質問を参照する SQL', old1, {
    type: 'native',
    native: {
      query: `SELECT count(*) AS n FROM {{${crossTag}}} AS s`,
      'template-tags': { [crossTag]: { id: '6b1f3a2e-0000-4000-8000-0000000000aa', name: crossTag, 'display-name': crossTag, type: 'card', 'card-id': stockQ.id } },
    },
  });
  // 同じ組の {{#}} 参照：在庫の SQL が、在庫の質問を参照する（付け替えたあとも通ること）
  const sameTag = `#${stockQ.id}-zai-ko-2`;
  const same = await post('在庫の質問を参照する在庫の SQL', old2, {
    type: 'native',
    native: {
      query: `SELECT count(*) AS n FROM {{${sameTag}}} AS s`,
      'template-tags': { [sameTag]: { id: '6b1f3a2e-0000-4000-8000-0000000000bb', name: sameTag, 'display-name': sameTag, type: 'card', 'card-id': stockQ.id } },
    },
  });
  // 販売と在庫の両方の旧を見られるグループ（権限は 2 つの DB をまとめて 1 回の PUT で送る）
  const gname = `${TAG} 営業と在庫`;
  const g = (await mb.permissionGroups()).find((x) => x.name === gname) ?? (await mb.post<{ id: number }>('/api/permissions/group', { name: gname }));
  const graph = await mb.permissionGraph();
  const view = { data: { native: 'write', schemas: 'all' } };
  await mb.putPermissionGraph({ revision: graph.revision, groups: { [String(g.id)]: { [String(old1)]: view, [String(old2)]: view } } });
  const dash = await mb.post<{ id: number }>('/api/dashboard', { name: `${TAG} 販売と在庫`, parameters: [] });
  await mb.put(`/api/dashboard/${dash.id}`, {
    dashcards: [
      { id: -1, card_id: byPref.id, row: 0, col: 0, size_x: 8, size_y: 4, series: [], visualization_settings: {}, parameter_mappings: [] },
      { id: -2, card_id: stock.id, row: 0, col: 8, size_x: 8, size_y: 4, series: [], visualization_settings: {}, parameter_mappings: [] },
    ],
  });
  return { cards: [byPref, legacyQ, stock, stockQ, cross, same].map((c) => c.id), cross: cross.id, same: same.id, stockQ: stockQ.id, groupId: String((g as { id: number }).id), metricName: `${TAG} 総数量` };
}

interface SiteRun {
  site: Site;
  info: SiteInfo;
  registered: readonly { id: number; name: string }[];
  saved: Backup; // 付け替えの実行記録（JSON にして読み戻したもの）
  cards: number[];
}

// 1 つのサイトで、登録 → 付け替え → 元に戻す
async function runSite(site: Site, other: SiteRun | null): Promise<SiteRun> {
  const mb = await Metabase.login(site.url, null, EMAIL, PASSWORD);
  try {
    await cleanUp(mb);
    const info = await siteInfo(mb, site.name);
    report.push(`### ${site.name}（${site.environment}、${site.url}、Metabase ${await mb.version()}）`, '');

    // 取り違えの確かめ（F-6）：前のサイトの記録と同じ Metabase なら止まる。別のサイトなので止まらない
    if (other) {
      expect(info.uuid).not.toBe(other.info.uuid);
      expect(checkSiteIdentity(info, [other.info]).stops).toEqual([]);
      // サイト定義の URL が入れ違って、前のサイトの Metabase につないでいたら止まる
      expect(checkSiteIdentity({ ...info, uuid: other.info.uuid }, [other.info]).stops[0]).toContain(`前の記録ではサイト「${other.site.name}」でした`);
      // 前のサイトの記録では元に戻さない（S12）。何も送らずに止まる
      await expect(rollback(mb, other.saved, opts, site.name)).rejects.toThrow('site-uuid が違います');
      // 前のサイトの定義ファイルでは登録しない（判定で止め、計画も作らない）
      const wrong = planRegistration(parseDefinitions(definitionsFor(other.site.name)), site.name, await mb.databases());
      expect(wrong.stops[0]).toContain(`サイト「${other.site.name}」のものです`);
      expect(() => buildRegistrationPlan(wrong)).toThrow('登録できません');
      report.push(`- 前のサイト（${other.site.name}）の記録で元に戻す・前のサイトの定義ファイルで登録する：どちらも止まった。site-uuid の入れ違いも止まった`);
    }

    // 1. 登録（#30）
    const file = parseDefinitions(definitionsFor(site.name, other !== null));
    const shown = planRegistration(file, site.name, await mb.databases());
    expect(shown.rows.map((r) => r.action)).toEqual(['register', 'register']);
    const reg = await executeRegistration(mb, file, site.name, shown, { [DB_PASSWORD_ENV]: DB_PASSWORD }, opts);
    expect(reg.log.items.every((i) => i.ok)).toBe(true);
    // 登録の順番はサイトで違うので、名前で引く
    const byName = (name: string) => {
      const i = reg.log.items.find((x) => x.name === name);
      if (!i) throw new Error(`${name} を登録していません`);
      return { id: i.id as number, name };
    };
    const registered = [byName(NEW1), byName(NEW2)] as const;
    expect(planRegistration(file, site.name, await mb.databases()).rows.map((r) => r.action)).toEqual(['skip', 'skip']);
    expect(buildRegistrationPlan(planRegistration(file, site.name, await mb.databases())).steps).toEqual([]);
    // 一覧を出したときの計画をそのままもう一度送っても、登録済みのものは送らず、同じ ID を記録に残す（#42）
    const regAgain = await runPlan(mb, buildRegistrationPlan(shown), new Map(), opts, { [DB_PASSWORD_ENV]: DB_PASSWORD });
    expect(regAgain.items.map((i) => [i.id, i.done])).toEqual(reg.log.items.map((i) => [i.id, true]));
    const [old1, old2] = [await dbId(mb, '旧1（販売）'), await dbId(mb, '旧2（在庫）')];
    const [new1, new2] = [registered[0].id, registered[1].id];
    const [newMd1, newMd2] = [await waitSynced(mb, new1, old1), await waitSynced(mb, new2, old2)];
    report.push(`- 登録：${registered.map((r) => `${r.name}（ID ${r.id}）`).join('、')}。2 回目は何も登録しない`);

    // 2. 付け替え
    const made = await makeContent(mb, old1, old2);
    const inputs: SitePairInput[] = [
      { oldDb: { id: old1, name: '旧1（販売）' }, newDb: registered[0], source: await extractOld(mb, old1, () => {}), newMd: newMd1, overrides: emptyOverrides(), excluded: new Set(), include: true },
      { oldDb: { id: old2, name: '旧2（在庫）' }, newDb: registered[1], source: await extractOld(mb, old2, () => {}), newMd: newMd2, overrides: emptyOverrides(), excluded: new Set(), include: true },
    ];
    const sp = buildSitePlan(inputs).plan;
    expect(sp.stops).toEqual([]);
    const cards = sp.pairs.flatMap((p) => p.plan.cards);
    expect(cards.map((c) => c.card.id).sort((a, b) => a - b)).toEqual([...made.cards].sort((a, b) => a - b));
    // 対応づけがサイトの中に閉じている：書き換えたあとの質問が指す DB・テーブル・列は、このサイトの、その組の新のものだけ
    const newMds = new Map([[new1, newMd1], [new2, newMd2]]);
    for (const p of sp.pairs) {
      const md = newMds.get(p.newDb.id)!;
      const tables = new Set(md.tables.map((t) => t.id));
      const fields = new Set(md.tables.flatMap((t) => t.fields.map((f) => f.id)));
      for (const c of p.plan.cards) {
        expect((c.after as unknown as { dataset_query: { database: number } }).dataset_query.database).toBe(p.newDb.id);
        const q = JSON.stringify(c.after.dataset_query);
        for (const m of q.matchAll(/"source-table":(\d+)/g)) expect(tables.has(Number(m[1]))).toBe(true);
        for (const m of q.matchAll(/\["field",(\d+)/g)) expect(fields.has(Number(m[1]))).toBe(true);
        for (const m of q.matchAll(/"source-field":(\d+)/g)) expect(fields.has(Number(m[1]))).toBe(true);
      }
    }
    // 同じ名前のデータソースでも、サイトごとに ID が違う
    if (other) for (const [i, r] of registered.entries()) expect(r.id).not.toBe(other.registered[i]!.id);

    // 書き込みの前の確かめ（F-6）：サイト名を打たなければ実行できない。別のサイトの名前では実行できない
    const backup = makeBackup(sp, info, await executorOf(mb), new Date());
    const otherName = SITES.find((s) => s.name !== site.name)!.name;
    expect(runBlock(sp, site, info, [], { saved: true, siteTyped: '', confirm: '実行' })).toBe(`書き込む先のサイト名「${site.name}」を打ってください`);
    expect(runBlock(sp, site, info, [], { saved: true, siteTyped: otherName, confirm: '実行' })).toBe(`書き込む先のサイト名「${site.name}」を打ってください`);
    expect(runBlock(sp, site, info, [], { saved: true, siteTyped: site.name, confirm: '実行' })).toBeNull();

    // 実行計画を JSON にして読み戻してから送る（PR #21 の提案。スクリプト出力と同じく、計画は JSON だけで送れる）
    const ep = JSON.parse(JSON.stringify(buildSiteExecutionPlan(sp, { site: info, records: [] }))) as ExecutionPlan;
    // 権限は、2 つの新 DB の分をまとめて 1 回の PUT で送る（段階 1 では単体テスト止まり）
    const permSteps = ep.steps.filter((s) => s.request?.method === 'PUT' && s.request.path.join('') === '/api/permissions/graph');
    expect(permSteps).toHaveLength(1);
    const body = permSteps[0]!.request!.body as { groups: Record<string, Record<string, Json>> };
    expect(Object.keys(body.groups[made.groupId] ?? {}).sort()).toEqual([String(new1), String(new2)].sort());
    // 組をまたぐ {{#}}：参照先（在庫の質問）を先に送り、送れなければ参照する SQL も送らない
    const order = ep.steps.map((s) => s.key);
    expect(order.indexOf(`card:${made.stockQ}`)).toBeLessThan(order.indexOf(`card:${made.cross}`));
    expect(JSON.stringify(ep.steps.find((s) => s.key === `card:${made.cross}`)!.skipIf)).toContain(`card:${made.stockQ}`);

    const ids = cards.map((c) => c.card.id);
    const before = await runCards(mb, ids, '書き換える前の実行', opts);
    let t = Date.now();
    const log = await runPlan(mb, ep, before, opts);
    const msRun = Date.now() - t;
    expect(log.items.filter((i) => !i.ok)).toEqual([]);
    expect(log.runs.every((r) => r.same)).toBe(true);
    for (const p of sp.pairs) for (const c of p.plan.cards) expect((await mb.card(c.card.id)).database_id).toBe(p.newDb.id);
    const g = (await mb.permissionGraph()).groups as Record<string, Record<string, JsonObject>>;
    expect(g[made.groupId]?.[String(new1)]?.['data']).toEqual({ native: 'write', schemas: 'all' });
    expect(g[made.groupId]?.[String(new2)]?.['data']).toEqual({ native: 'write', schemas: 'all' });
    // 付け替えの直後に、新のテーブルに作ったメトリックに注意（caveats）が保存されている（PR #21 の提案）
    const newMetric = (await mb.legacyItems('metric')).items.find((x) => x.name === made.metricName && log.created?.some((c) => c.kind === 'metric' && c.id === x.id));
    expect(newMetric).toBeTruthy();
    expect((await mb.get<{ caveats: string | null; table_id: number }>(`/api/metric/${newMetric!.id}`)).caveats).toBe('返品を含む');
    // 組をまたぐ {{#}}：0.48 では、別の DB の質問を参照する SQL は書き換える前から通らない（「参照された質問が見つからない」）。
    // 付け替えても通らないまま（結果は前と同じ）で、ツールが壊したのではないことを確かめる。同じ組の {{#}} は前後とも通る
    const crossRun = log.runs.find((r) => r.id === made.cross)!;
    const sameRun = log.runs.find((r) => r.id === made.same)!;
    expect(crossRun.before?.status).toBe('failed');
    expect(crossRun.same).toBe(true);
    expect(sameRun.before?.status).toBe('completed');
    expect(sameRun.after?.status).toBe('completed');
    expect(sameRun.after?.rowCount).toBe(sameRun.before?.rowCount);
    // 同じ計画をもう一度送っても、みな「済んでいた」で何も書き込まない（#42。実機で読み戻した値と送った値が同じに比べられること）
    const again = await runPlan(mb, ep, before, opts);
    expect(again.items.filter((i) => !(i.ok && i.done))).toEqual([]);
    expect(again.created).toEqual(log.created);
    report.push(
      `- 付け替え：組 2、質問 ${cards.length}、呼び出し ${ep.steps.length} 件（JSON にして読み戻した計画を送った）。失敗 0 件、前後の結果は全部同じ（${(msRun / 1000).toFixed(1)} 秒）`,
      `- 権限：2 つの新 DB の分を 1 回の PUT で送り、両方に反映された`,
      `- 組をまたぐ {{#}} の SQL（販売の質問 ${made.cross} が在庫の質問 ${made.stockQ} を参照）：参照先のあとに送った。0.48 では書き換える前から通らず（${crossRun.before?.status}）、付け替えたあとも同じ（${crossRun.after?.status}）`,
      `- 同じ組の {{#}} の SQL（質問 ${made.same}）：前 ${sameRun.before?.status}・${sameRun.before?.rowCount} 行、後 ${sameRun.after?.status}・${sameRun.after?.rowCount} 行`,
      `- 新のテーブルに作ったメトリック（ID ${newMetric!.id}）に注意「返品を含む」が保存されていた`,
      `- 同じ計画をもう一度送る：${again.items.length} 件とも「済んでいた」で、何も書き込まなかった（#42）`,
    );

    // 3. 元に戻す（記録を JSON にして読み戻してから）
    const saved = parseBackup(JSON.stringify({ ...backup, results: log }));
    t = Date.now();
    const back = await rollback(mb, saved, opts, site.name);
    expect(back.items.filter((i) => !i.ok)).toEqual([]);
    expect(back.runs.every((r) => r.same)).toBe(true);
    for (const c of backupCards(saved)) expect((await mb.card(c.id)).dataset_query).toEqual(c.before.dataset_query);
    for (const c of log.created ?? []) expect((await mb.get<{ archived: boolean }>(`/api/${c.kind}/${c.id}`)).archived).toBe(true);
    // もう一度送ると、みな「済んでいた」になる。ただし、テーブルの entity_type を null に戻したものは、Metabase が既定の値
    // （entity/GenericTable）に置き換えるので「済んでいない」になり、もう一度送る（送っても結果は同じ）
    const backAgain = await rollback(mb, saved, opts, site.name);
    const nullType = new Set(saved.pairs.flatMap((p) => p.meta).filter((x) => x.kind === 'table' && x.before['entity_type'] === null).map((x) => x.id));
    const resent = backAgain.items.filter((i) => !i.done);
    expect(resent.filter((i) => !(i.ok && i.kind === 'テーブル' && nullType.has(i.id as number)))).toEqual([]);
    report.push(
      `- 元に戻すをもう一度送る：${backAgain.items.length} 件のうち ${backAgain.items.length - resent.length} 件が「済んでいた」。` +
        `残る ${resent.length} 件は、entity_type を null に戻したテーブル（Metabase が既定の値に置き換えるので、もう一度送った。結果は同じ）（#42）`,
    );
    report.push(`- 元に戻す：失敗 0 件、前後の結果は全部同じ。質問の定義は書き換える前と同じ、作ったセグメント・メトリックはアーカイブ（${((Date.now() - t) / 1000).toFixed(1)} 秒）`, '');
    return { site, info, registered, saved, cards: made.cards };
  } finally {
    await mb.logout().catch(() => {});
  }
}

const runs: SiteRun[] = [];

describe('2 サイトでの登録 → 付け替え → 元に戻す（K-12）', () => {
  afterAll(async () => {
    // テストの片付け（作ったものをアーカイブし、登録したデータソースを消す）
    for (const site of SITES) {
      const mb = await Metabase.login(site.url, null, EMAIL, PASSWORD).catch(() => null);
      if (!mb) continue;
      await cleanUp(mb).catch(() => {});
      await mb.logout().catch(() => {});
    }
    console.log(['<<<結果', '## 2 サイトの結合テスト', '', ...report, '結果>>>'].join('\n'));
  });

  it(`サイト 1（${SITES[0]!.name}）で通す`, async () => {
    runs.push(await runSite(SITES[0]!, null));
  });

  it(`サイト 2（${SITES[1]!.name}）に切り替えて通す。前のサイトの記録と定義ファイルでは書き込まない`, async () => {
    expect(runs).toHaveLength(1);
    runs.push(await runSite(SITES[1]!, runs[0]!));
  });

  it('サイト 1 に戻り、サイト 2 の記録では元に戻さない', async () => {
    expect(runs).toHaveLength(2);
    const mb = await Metabase.login(SITES[0]!.url, null, EMAIL, PASSWORD);
    try {
      const before = await Promise.all(runs[0]!.cards.map(async (id) => (await mb.card(id)).dataset_query));
      await expect(rollback(mb, runs[1]!.saved, opts, SITES[0]!.name)).rejects.toThrow('site-uuid が違います');
      // 何も書き換えていない
      expect(await Promise.all(runs[0]!.cards.map(async (id) => (await mb.card(id)).dataset_query))).toEqual(before);
      report.push(`### ${SITES[0]!.name} に戻って`, '', `- ${SITES[1]!.name} の記録で元に戻す：止まった（何も書き換えていない）`, '');
    } finally {
      await mb.logout().catch(() => {});
    }
  });
});
