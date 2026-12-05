// 結合テスト：検証環境（metabase-test-env/）のサイト1 に、定義ファイルからデータソースを一括登録する（F-2、#30）。
// 1 回目は登録し、2 回目は登録済みとして何も送らないこと。パスワードは環境変数から渡し、計画にも記録にも残らないこと。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。
// 登録するのは、検証環境の新 DB のサーバーにある管理用の DB（postgres）。登録済みの 新1〜3 とは別の接続先になる。
// 終わったら、このテストで登録したものだけを消す（テストの片付け。ツールの画面では外さない）

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeRegistration, runPlan } from '../src/api/executor';
import { Metabase } from '../src/api/metabase';
import { executorOf, siteInfo } from '../src/api/site';
import { buildRegistrationPlan, makeRegistrationRecord, parseDefinitions, planRegistration, registeredOf } from '../src/core/register';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const SITE = env['MB_TEST_SITE'] ?? 'test-site-1';
// データソースのパスワードは、定義ファイルの passwordEnv に書いた名前の環境変数から読む（K-3）。既定は検証環境の架空の値
const DB_PASSWORD_ENV = 'MB_TEST_DB_PASSWORD';
const DB_PASSWORD = env[DB_PASSWORD_ENV] ?? 'dbpass';
const TAG = '[結合]';
const opts = { onProgress: () => {}, shouldStop: () => false };

const definitions = {
  kind: 'metabase-database-definitions',
  version: 1,
  site: SITE,
  databases: [
    { name: `${TAG} 新1 の管理用 DB`, engine: 'postgres', host: 'data-new-1', port: 5432, dbname: 'postgres', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
    { name: `${TAG} 新2 の管理用 DB`, engine: 'postgres', host: 'data-new-2', dbname: 'postgres', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
    // 登録済みのもの：同じ名前・同じ接続先と、別の名前・同じ接続先
    { name: '新1（販売）', engine: 'postgres', host: 'data-new-1', port: 5432, dbname: 'data_new_1', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
    { name: `${TAG} 新3 の別名`, engine: 'postgres', host: 'data-new-3', port: 5432, dbname: 'data_new_3', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV },
  ],
};

let mb: Metabase;
const report: string[] = [];

// このテストで登録したもの（名前が [結合] で始まるもの）を消す
async function cleanUp() {
  for (const d of await mb.databases()) if (d.name.startsWith(TAG)) await mb.call('DELETE', `/api/database/${d.id}`);
}

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
  await cleanUp();
});

afterAll(async () => {
  if (!mb) return;
  await cleanUp();
  await mb.logout();
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
});

describe('定義ファイルからの一括登録（検証環境）', () => {
  it('1 回目は登録し、2 回目は何も登録しない。パスワードは残らない', async () => {
    const file = parseDefinitions(definitions);
    const secrets = { [DB_PASSWORD_ENV]: DB_PASSWORD };

    // 1 回目
    const t0 = Date.now();
    const shown = planRegistration(file, SITE, await mb.databases());
    expect(shown.stops).toEqual([]);
    expect(shown.rows.map((r) => r.action)).toEqual(['register', 'register', 'skip', 'skip']);
    const { plan, log } = await executeRegistration(mb, file, SITE, shown, secrets, opts);
    const ms1 = Date.now() - t0;
    expect(log.items.every((i) => i.ok)).toBe(true);
    const done = registeredOf(log);
    expect(done.map((d) => d.name)).toEqual([`${TAG} 新1 の管理用 DB`, `${TAG} 新2 の管理用 DB`]);
    const now = await mb.databases();
    for (const d of done) expect(now.find((x) => x.id === d.id)?.details).toMatchObject({ dbname: 'postgres', user: 'dbuser' });

    const record = makeRegistrationRecord(plan, await siteInfo(mb, SITE), await executorOf(mb), log, new Date());
    const saved = JSON.stringify(record) + JSON.stringify(buildRegistrationPlan(shown));
    expect(saved).not.toContain(DB_PASSWORD);

    // 2 回目：全部登録済みとして飛ばし、何も送らない
    const t1 = Date.now();
    const again = planRegistration(file, SITE, await mb.databases());
    expect(again.rows.map((r) => r.action)).toEqual(['skip', 'skip', 'skip', 'skip']);
    const plan2 = buildRegistrationPlan(again);
    expect(plan2.steps).toEqual([]);
    const log2 = await runPlan(mb, plan2, new Map(), opts, secrets);
    const ms2 = Date.now() - t1;
    expect(log2.items).toEqual([]);
    expect((await mb.databases()).filter((d) => d.name.startsWith(TAG))).toHaveLength(2);

    report.push(
      `検証環境（${SITE}、Metabase ${await mb.version()}）`,
      '',
      '| 回 | 名前 | 判定 | 結果 |',
      '|---|---|---|---|',
      ...shown.rows.map((r) => {
        const it = log.items.find((i) => i.name === r.def.name);
        return `| 1 回目 | ${r.def.name} | ${r.action} | ${r.action === 'skip' ? r.reason : it?.ok ? `登録した（ID ${it.id}）` : (it?.error ?? '送っていない')} |`;
      }),
      ...again.rows.map((r) => `| 2 回目 | ${r.def.name} | ${r.action} | ${r.reason} |`),
      '',
      `1 回目：送った ${log.items.length} 件・失敗 ${log.items.filter((i) => !i.ok).length} 件（${ms1} ms）。2 回目：送った ${log2.items.length} 件（${ms2} ms）`,
      `計画と記録にパスワードの値が入っていないこと：確かめた`,
    );
  });

  it('登録した直後に、管理者のほかのグループのデータの権限を外す（#80）', async () => {
    const name = `${TAG} 新3 の管理用 DB（権限を外す）`;
    const file = parseDefinitions({ ...definitions, databases: [{ name, engine: 'postgres', host: 'data-new-3', dbname: 'postgres', user: 'dbuser', passwordEnv: DB_PASSWORD_ENV }] });
    const shown = planRegistration(file, SITE, await mb.databases());
    const { log, groups } = await executeRegistration(mb, file, SITE, shown, { [DB_PASSWORD_ENV]: DB_PASSWORD }, opts, true);
    expect(log.items.every((i) => i.ok)).toBe(true);
    const [d] = registeredOf(log);
    const graph = await mb.call<{ groups: Record<string, Record<string, { data?: unknown }>> }>('GET', '/api/permissions/graph');
    const access = Object.entries(graph.groups)
      .filter(([, dbs]) => dbs[String(d!.id)]?.data !== undefined)
      .map(([g]) => groups!.find((x) => String(x.id) === g)?.name ?? g);
    // 残るのは管理者だけ（Metabase が既定で付ける All Users の権限は外した）
    expect(access).toEqual(['Administrators']);
    report.push(`登録した直後に権限を外す：「${name}」（ID ${d!.id}）。データの権限が残ったグループ：${access.join('、')}（外したグループ：${groups!.filter((g) => g.id !== 2).map((g) => g.name).join('、')}）`);
  });

  it('別のサイトの定義ファイルでは登録しない（F-6）', async () => {
    const file = parseDefinitions({ ...definitions, site: 'test-site-2' });
    const rp = planRegistration(file, SITE, await mb.databases());
    expect(rp.stops[0]).toContain('この定義ファイルはサイト「test-site-2」のものです');
    expect(() => buildRegistrationPlan(rp)).toThrow('登録できません');
    report.push(`別のサイト（test-site-2）の定義ファイル：止めた（${rp.stops[0]}）`);
  });
});
