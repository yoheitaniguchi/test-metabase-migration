// データソースの一括登録（F-2）：定義ファイルの確かめ、二重登録の判定、実行計画、パスワードを残さないこと
import { describe, expect, it } from 'vitest';
import { executeRegistration, runPlan } from '../src/api/executor';
import { fillSecrets, maskSecrets, secret } from '../src/core/execplan';
import {
  buildRegistrationPlan,
  DefinitionError,
  makeRegistrationRecord,
  parseDefinitions,
  passwordEnvs,
  planRegistration,
  registeredOf,
  registrationChanged,
} from '../src/core/register';
import type { Database, JsonObject } from '../src/core/types';
import { fakeApi } from './fakeApi';

const opts = { onProgress: () => {}, shouldStop: () => false };
const PASS = 'test-db-pass-9';
const SITE = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };

const file = (databases: unknown[], extra: Record<string, unknown> = {}) => ({ kind: 'metabase-database-definitions', version: 1, site: 'test-site-1', databases, ...extra });
const def = (over: Record<string, unknown> = {}) => ({ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', port: 5432, dbname: 'data_new_4', user: 'dbuser', ...over });
const db = (id: number, name: string, host: string, dbname: string, port: number | string | null = 5432, engine = 'postgres'): Database => ({
  id,
  name,
  engine,
  details: { host, port, dbname, user: 'dbuser' },
});
const site: Database[] = [db(1, 'Sample Database', '', ''), db(5, '新1（販売）', 'data-new-1', 'data_new_1'), db(6, '新2（在庫）', 'DATA-NEW-2', 'data_new_2', null)];

const problems = (j: unknown) => {
  try {
    parseDefinitions(j);
    return [];
  } catch (e) {
    expect(e).toBeInstanceOf(DefinitionError);
    return (e as DefinitionError).problems;
  }
};

describe('定義ファイルを確かめる', () => {
  it('正しいものは、既定（ポート・ssl・passwordEnv）を入れて読む', () => {
    const f = parseDefinitions(file([def({ port: undefined }), def({ name: '新5', host: 'db5', engine: 'mysql', port: undefined, ssl: true, passwordEnv: 'NEW5_PASS' })]));
    expect(f.site).toBe('test-site-1');
    expect(f.databases[0]).toEqual({ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', port: 5432, dbname: 'data_new_4', user: 'dbuser', ssl: false, passwordEnv: 'MB_DB_PASSWORD' });
    expect(f.databases[1]).toMatchObject({ engine: 'mysql', port: 3306, ssl: true, passwordEnv: 'NEW5_PASS' });
  });

  it('パスワードを書いたファイルは読まず、値を知らせる文に出さない（K-3）', () => {
    const p = problems(file([def({ password: PASS }), def({ name: 'x', host: 'h', dbname: 'd', pass: PASS })]));
    expect(p).toHaveLength(2);
    expect(p[0]).toContain('「password」があります。パスワードは定義ファイルに書かず');
    expect(p.join()).not.toContain(PASS);
  });

  it('直すところを全部まとめて知らせる', () => {
    const p = problems(
      file(
        [
          def(),
          def(), // 名前の重なり
          { name: 'a', engine: 'oracle', host: 'u:p@h', port: 0, dbname: '', user: '', ssl: 'yes', passwordEnv: 'lower', extra: 1 },
          def({ name: '別名', host: 'Data-New-4' }), // 同じ接続先（ホストは大文字小文字を区別しない）
          'x',
        ],
        { site: '', other: 1 },
      ),
    );
    expect(p).toEqual([
      '"site" に、登録するサイトの名前（sites.json の name）を書いてください',
      '使わない項目「other」があります。消してください',
      '名前「新4（会計）」が 1 件目と 2 件目にあります',
      '3 件目に使わない項目「extra」があります',
      '3 件目「a」の種類（engine）は "postgres" か "mysql" にしてください',
      '3 件目「a」のホスト（host）には、ホスト名か IP アドレスだけを書いてください（ポート・ユーザー名・パスワードは別の項目）',
      '3 件目「a」のポート（port）は 1〜65535 の数にしてください',
      '3 件目「a」に DB 名（dbname）がありません',
      '3 件目「a」にユーザー名（user）がありません',
      '3 件目「a」の ssl は true か false にしてください',
      '3 件目「a」の passwordEnv は、環境変数の名前（英大文字・数字・_）にしてください',
      '4 件目「別名」は 1 件目と同じ接続先（Data-New-4:5432 / data_new_4）です',
      '5 件目が { "name", "engine", "host", ... } の形ではありません',
    ]);
  });

  it('別の種類のファイル・空の一覧は読まない', () => {
    expect(problems({ kind: 'metabase-db-pairs', version: 1 })[0]).toContain('データソースの定義ファイルではありません');
    expect(problems(file([]))).toEqual(['"databases" に、登録するデータソースを 1 件以上書いてください']);
    expect(problems({ ...file([def()]), version: 2 })[0]).toContain('version は 1');
  });
});

describe('登録済みと突き合わせる', () => {
  const parsed = parseDefinitions(
    file([
      def(), // 登録する
      def({ name: '新1（販売）', host: 'data-new-1', dbname: 'data_new_1' }), // 同じ名前・同じ接続先
      def({ name: '在庫（新）', host: 'data-new-2', dbname: 'data_new_2' }), // 別の名前・同じ接続先（ポートは既定と同じとみなす）
    ]),
  );

  it('登録する・飛ばすを、理由つきで分ける', () => {
    const rp = planRegistration(parsed, 'test-site-1', site);
    expect(rp.stops).toEqual([]);
    expect(rp.rows.map((r) => [r.def.name, r.action, r.reason, r.existing?.id ?? null])).toEqual([
      ['新4（会計）', 'register', '', null],
      ['新1（販売）', 'skip', '同じ名前・同じ接続先で登録済みです（ID 5）', 5],
      ['在庫（新）', 'skip', '同じ接続先が「新2（在庫）」（ID 6）として登録済みです', 6],
    ]);
  });

  it('同じ名前で接続先が違えば止める', () => {
    const f = parseDefinitions(file([def({ name: '新1（販売）', host: 'other-host' })]));
    const rp = planRegistration(f, 'test-site-1', site);
    expect(rp.rows[0]!.action).toBe('stop');
    expect(rp.stops).toEqual(['「新1（販売）」：同じ名前のデータソース（ID 5）が、別の接続先を指しています。名前を変えるか、登録済みのものを確かめてください']);
    expect(() => buildRegistrationPlan(rp)).toThrow('登録できません');
  });

  it('別のサイトの定義ファイルでは登録しない（F-6）', () => {
    const rp = planRegistration(parsed, 'test-site-2', site);
    expect(rp.stops[0]).toContain('この定義ファイルはサイト「test-site-1」のものです。いまつないでいるサイト「test-site-2」には登録しません');
    expect(() => buildRegistrationPlan(rp)).toThrow();
  });

  it('ポートが違えば別の接続先として登録する', () => {
    const f = parseDefinitions(file([def({ name: '新1 の 5433', host: 'data-new-1', dbname: 'data_new_1', port: 5433 })]));
    expect(planRegistration(f, 'test-site-1', site).rows[0]!.action).toBe('register');
  });

  it('送る直前に読み直して、一覧が変わっていれば送らない', () => {
    const shown = planRegistration(parsed, 'test-site-1', site);
    expect(registrationChanged(shown, planRegistration(parsed, 'test-site-1', site))).toBeNull();
    const later = planRegistration(parsed, 'test-site-1', [...site, db(9, '新4（会計）', 'data-new-4', 'data_new_4')]);
    expect(registrationChanged(shown, later)).toContain('一覧を出したあとに変わりました');
  });
});

describe('登録の実行計画と記録', () => {
  const parsed = parseDefinitions(file([def(), def({ name: '新5', host: 'data-new-5', dbname: 'data_new_5', passwordEnv: 'NEW5_PASS' }), def({ name: '新1（販売）', host: 'data-new-1', dbname: 'data_new_1' })]));
  const rp = planRegistration(parsed, 'test-site-1', site);

  it('登録するものだけを POST にし、パスワードは置き場の名前だけを入れる', () => {
    const plan = buildRegistrationPlan(rp);
    expect(plan.purpose).toBe('register');
    expect(plan.steps.map((s) => s.key)).toEqual(['database:新4（会計）', 'database:新5']);
    expect(plan.steps[0]!.request).toEqual({
      method: 'POST',
      path: ['/api/database'],
      body: {
        engine: 'postgres',
        name: '新4（会計）',
        details: { host: 'data-new-4', port: 5432, dbname: 'data_new_4', user: 'dbuser', password: { $secret: 'MB_DB_PASSWORD' }, ssl: false },
        is_full_sync: true,
      },
    });
    expect(passwordEnvs(rp)).toEqual(['MB_DB_PASSWORD', 'NEW5_PASS']);
  });

  it('パスワードは送るときに入れ、なければ送らない', () => {
    expect(fillSecrets({ a: [secret('X')] }, { X: PASS })).toEqual({ a: [PASS] });
    expect(() => fillSecrets(secret('X'), {})).toThrow('パスワード（X）が渡されていないので、送れません');
    expect(() => fillSecrets(secret('X'), { X: '' })).toThrow();
    expect(maskSecrets(`login failed for ${PASS}`, { X: PASS })).toBe('login failed for ****');
  });

  it('送ったものの ID を記録し、記録にも計画にもパスワードを入れない', async () => {
    const sent: unknown[] = [];
    let next = 20;
    const api = {
      ...fakeApi({
        'POST /api/database': (_, body) => {
          sent.push(body);
          const name = body['name'];
          // 2 件目は、Metabase がパスワードを含むエラー文を返したことにする
          if (name === '新5') throw new Error(`接続できません：password ${PASS}-5 is wrong`);
          return { id: next++, name, details: { password: '**MetabasePass**' } };
        },
      }),
      databases: async () => site,
    };
    const { plan, log } = await executeRegistration(api, parsed, 'test-site-1', rp, { MB_DB_PASSWORD: PASS, NEW5_PASS: `${PASS}-5` }, opts);
    expect((sent[0] as { details: JsonObject }).details['password']).toBe(PASS);
    expect(log.items).toEqual([
      { kind: 'データソース', id: 20, name: '新4（会計）', ok: true },
      { kind: 'データソース', id: '-', name: '新5', ok: false, error: '接続できません：password **** is wrong' },
    ]);
    expect(registeredOf(log)).toEqual([{ id: 20, name: '新4（会計）' }]);
    const record = makeRegistrationRecord(plan, SITE, { via: 'session', email: 'admin@example.com' }, log, new Date('2026-12-03T00:00:00Z'));
    expect(record.rows.map((r) => [r.name, r.action, r.existingId])).toEqual([
      ['新4（会計）', 'register', null],
      ['新5', 'register', null],
      ['新1（販売）', 'skip', 5],
    ]);
    const text = JSON.stringify(record) + JSON.stringify(buildRegistrationPlan(rp));
    expect(text).not.toContain(PASS);
  });

  it('読み直した登録が見せた一覧と違えば、何も送らない', async () => {
    const api = { ...fakeApi({}), databases: async () => [...site, db(9, '新4（会計）', 'data-new-4', 'data_new_4')] };
    await expect(executeRegistration(api, parsed, 'test-site-1', rp, { MB_DB_PASSWORD: PASS, NEW5_PASS: PASS }, opts)).rejects.toThrow('一覧を出したあとに変わりました');
    expect(api.calls).toEqual([]);
  });

  it('2 回目は登録済みとして全部飛ばし、何も送らない', async () => {
    const after = [...site, db(20, '新4（会計）', 'data-new-4', 'data_new_4'), db(21, '新5', 'data-new-5', 'data_new_5')];
    const again = planRegistration(parsed, 'test-site-1', after);
    expect(again.rows.map((r) => r.action)).toEqual(['skip', 'skip', 'skip']);
    const api = fakeApi({});
    const log = await runPlan(api, buildRegistrationPlan(again), new Map(), opts, {});
    expect(api.calls).toEqual([]);
    expect(log.items).toEqual([]);
  });
});
