// 実行計画を Python スクリプトとして書き出す（#43、F-5）。
// 書き出したスクリプトを、偽の Metabase（HTTP で答える memApi）に対して実際に python3 で流し、
// 画面の実行器（runPlan）と同じ呼び出しを同じ順に送ること、送る前の確かめ（サイト・二重実行・サイト名・パスワード）を確かめる

import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execute, runPlan } from '../src/api/executor';
import { makeBackup, parseBackup, sitePlanId, type ExecutionLog } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, buildSiteExecutionPlan, contains, maskSecrets, type ExecutionPlan } from '../src/core/execplan';
import { rollbackScript, switchScript } from '../src/app/scriptModel';
import { mergeRecords } from '../src/app/switchModel';
import type { Environment, Site } from '../src/relay/sites';
import { buildRegistrationPlan, parseDefinitions, planRegistration } from '../src/core/register';
import { buildScript, scriptLeak, scriptPayload, secretNamesOf } from '../src/core/script';
import { buildChangePlan, buildChangeRollbackPlan, parseChangeRecord, type Change } from '../src/core/changePlan';
import { prepareChanges } from '../src/api/executor';
import { sitePlanOf } from '../src/core/sitePlan';
import type { Json, JsonObject, RunResult } from '../src/core/types';
import { memApi, writes } from './memApi';
import { NEW_DB, opts, site, SITE, switchPlan } from './planFixture';

const SITE_INFO = { ...SITE, environment: '検証' as Environment };
const AT = new Date('2026-12-03T00:00:00Z');

// HTTP で答える偽の Metabase。ログイン・サイトの情報・質問の実行のほかは memApi に渡す
type Mem = ReturnType<typeof memApi>;
let server: Server;
let base = '';
let current: {
  api: Mem;
  uuid: string;
  fail?: (m: string, p: string, b: JsonObject | undefined) => string | null;
  onCall?: (m: string, p: string) => Promise<void> | void; // 呼び出しが届いたとき（Ctrl-C を送るのに使う）
} | null = null;
const sessions: string[] = [];
// API キー（実機の v0.49 以降と同じく x-api-key で渡す）と、そのキーの実行者
const KEYS: Record<string, JsonObject> = {
  'good-key': { id: 9, email: 'api-key-user@example.com', common_name: '移行用キー', is_superuser: true },
  'user-key': { id: 10, email: 'viewer@example.com', common_name: '閲覧用キー', is_superuser: false },
};
const ADMIN = { id: 1, email: 'admin@example.com', common_name: '管理者', is_superuser: true };

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      void (async () => {
        const send = (status: number, body: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(body === undefined ? '' : JSON.stringify(body));
        };
        const m = req.method ?? 'GET';
        const path = req.url ?? '/';
        const body = raw ? (JSON.parse(raw) as JsonObject) : undefined;
        if (m === 'POST' && path === '/api/session') {
          if (body?.['password'] !== 'admin-pass') return send(401, { errors: { password: 'did not match' } });
          sessions.push('s1');
          return send(200, { id: 's1' });
        }
        const key = req.headers['x-api-key'];
        const user = req.headers['x-metabase-session'] === 's1' ? ADMIN : typeof key === 'string' ? KEYS[key] : undefined;
        // 実機（v0.48）と同じく、サイトの情報はつながっていなくても読めるが、site-uuid はつながっているときだけ入る
        if (path === '/api/session/properties') return send(200, user ? { 'site-uuid': current!.uuid } : {});
        if (!user) return send(401, 'Unauthenticated');
        if (m === 'DELETE' && path === '/api/session') {
          sessions.pop();
          return send(204, undefined);
        }
        if (m === 'GET' && path === '/api/user/current') return send(200, user);
        await current!.onCall?.(m, path);
        const q = path.match(/^\/api\/card\/(\d+)\/query$/);
        if (m === 'POST' && q) return send(202, { status: 'completed', row_count: 1 });
        const fail = current!.fail?.(m, path, body);
        if (fail) return send(400, { message: fail });
        try {
          send(200, await current!.api.call(m, path, body));
        } catch (e) {
          send(404, { message: e instanceof Error ? e.message : String(e) });
        }
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mb-script-'));
  dirs.push(d);
  return d;
};

// スクリプトを書き出して python3 で流す
let child: ChildProcess | null = null;
async function runScript(
  plan: ExecutionPlan,
  o: { dir?: string; args?: string[]; env?: Record<string, string | undefined>; planId?: string; before?: Map<number, RunResult>; input?: string; text?: string; environment?: Environment } = {},
) {
  const dir = o.dir ?? tmp();
  const file = join(dir, 'run.py');
  const text = o.text ?? buildScript({ plan, site: { ...SITE_INFO, url: base, environment: o.environment ?? SITE_INFO.environment }, createdAt: AT, ...(o.planId ? { planId: o.planId } : {}), ...(o.before ? { before: o.before } : {}) });
  writeFileSync(file, text);
  const env = Object.fromEntries(
    Object.entries({ PATH: process.env['PATH'] ?? '', MB_USER: 'admin@example.com', MB_PASSWORD: 'admin-pass', ...o.env }).filter((x): x is [string, string] => x[1] !== undefined),
  );
  return new Promise<{ code: number; out: string; err: string; dir: string; record: (JsonObject & { results: ExecutionLog }) | null }>((resolve) => {
    child = execFile('python3', [file, ...(o.args ?? ['--site', SITE.name])], { env, timeout: 30000 }, (error, out, err) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      const rec = readdirSync(dir).filter((f) => f.startsWith('script-result-'));
      const record = rec.length > 0 ? (JSON.parse(readFileSync(join(dir, rec.at(-1)!), 'utf8')) as JsonObject & { results: ExecutionLog }) : null;
      resolve({ code, out, err, dir, record });
    });
    child.stdin!.end(o.input ?? '');
  });
}

// 書き込みのうち、計画の呼び出し（ログイン・質問の実行を除く）
const sent = (api: Mem) => api.calls;
const strip = (log: ExecutionLog) => ({ ...log, startedAt: '-', finishedAt: '-' });

describe('書き出したスクリプトの形', () => {
  const plan = buildExecutionPlan(switchPlan(), NEW_DB);

  it('計画をそのまま埋め込み、パスワードの置き場の名前と、流し方を先頭に書く', () => {
    const text = buildScript({ plan, site: SITE_INFO, createdAt: AT });
    expect(text.startsWith('#!/usr/bin/env python3\n')).toBe(true);
    expect(text).toContain('# 書き込む先：検証「test-site-1」（http://localhost:3000）');
    expect(text).toContain('PAYLOAD = json.loads(');
    const p = scriptPayload({ plan, site: SITE_INFO, createdAt: AT });
    expect(p.plan).toEqual(plan);
    expect(p.planId).toMatch(/^[0-9a-f]{14}$/);
    expect(scriptPayload({ plan, site: SITE_INFO, createdAt: AT, planId: 'x' }).planId).toBe('x');
    expect(scriptPayload({ plan, site: SITE_INFO, createdAt: AT, before: new Map([[10, { status: 'completed', rowCount: 3 }]]) }).before).toEqual({
      '10': { status: 'completed', rowCount: 3 },
    });
  });

  it('生のパスワードや、資格情報の入った URL は書き出さない', () => {
    expect(scriptLeak({ plan, site: SITE_INFO })).toBeNull();
    expect(scriptLeak({ plan, site: { ...SITE_INFO, url: 'http://u:p@localhost:3000' } })).toContain('URL');
    const raw: ExecutionPlan = {
      ...plan,
      steps: [{ key: 'db', phase: '登録', request: { method: 'POST', path: ['/api/database'], body: { details: { host: 'h', password: 'raw' } } } } as unknown as ExecutionPlan['steps'][number]],
    };
    expect(() => buildScript({ plan: raw, site: SITE_INFO, createdAt: AT })).toThrow('password');
  });

  it('パスワードは入れず、置き場の名前だけを入れる', () => {
    const file = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: 'test-site-1',
      databases: [{ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser', passwordEnv: 'MB_DB_PASSWORD_4' }],
    });
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    expect(secretNamesOf(plan)).toEqual(['MB_DB_PASSWORD_4']);
    const text = buildScript({ plan, site: SITE_INFO, createdAt: AT });
    expect(text).toContain('環境変数 MB_DB_PASSWORD_4 も設定する');
    expect(text).toContain('{\\"$secret\\":\\"MB_DB_PASSWORD_4\\"}');
  });
});

describe('スクリプトを流す（python3）', () => {
  it('画面の実行器と同じ呼び出しを同じ順に送り、同じ実行記録を書く', async () => {
    const plan = buildExecutionPlan(switchPlan(), NEW_DB);
    const screen = site();
    const want = await runPlan(screen, JSON.parse(JSON.stringify(plan)) as ExecutionPlan, new Map(), opts);
    current = { api: site(), uuid: SITE.uuid };
    const r = await runScript(plan);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sent(screen).length).toBeGreaterThan(20);
    expect(sent(current.api)).toEqual(sent(screen));
    expect(strip(r.record!.results)).toEqual(strip({ ...want, runs: want.runs.map((x) => ({ ...x, before: { status: 'completed', rowCount: 1 }, same: true })) }));
    expect(r.record).toMatchObject({ kind: 'metabase-script-result', version: 1, purpose: 'execute', site: { name: 'test-site-1', uuid: 'site-uuid-1' }, executor: { via: 'session', email: 'admin@example.com' } });
    expect(sessions).toEqual([]); // 終わったらセッションを消す
  });

  it('同じ計画の記録があれば送らない。記録を移して流すと、済んでいるものを飛ばして結果が同じになる', async () => {
    const plan = buildExecutionPlan(switchPlan(), NEW_DB);
    current = { api: site(), uuid: SITE.uuid };
    const first = await runScript(plan);
    expect(first.code).toBe(0);
    current.api.calls.length = 0;
    const again = await runScript(plan, { dir: first.dir });
    expect(again.code).toBe(2);
    expect(again.err).toContain('この計画は、このサイトでもう送っています');
    expect(current.api.calls).toEqual([]);
    // 記録をよそへ移せば流せる。済んでいるので何も書き込まない
    mkdirSync(join(first.dir, 'done'));
    for (const f of readdirSync(first.dir).filter((x) => x.startsWith('script-result-'))) renameSync(join(first.dir, f), join(first.dir, 'done', f));
    const third = await runScript(plan, { dir: first.dir });
    expect(third.code).toBe(0);
    expect(writes(current.api.calls)).toEqual([]);
    expect(third.record!.results.items.every((i) => i.ok && i.done)).toBe(true);
    expect(third.record!.results.created).toEqual(first.record!.results.created);
  });

  it('別の Metabase（site-uuid が違う）や、違うサイト名では、何も送らない', async () => {
    const plan = buildExecutionPlan(switchPlan(), NEW_DB);
    current = { api: site(), uuid: 'other-uuid' };
    const other = await runScript(plan);
    expect(other.code).toBe(2);
    expect(other.err).toContain('別の Metabase です（site-uuid が違います）');
    expect(current.api.calls).toEqual([]);
    expect(other.record).toBeNull();
    current = { api: site(), uuid: SITE.uuid };
    const typo = await runScript(plan, { args: ['--site', 'test-site-2'] });
    expect(typo.code).toBe(2);
    expect(typo.err).toContain('サイト名が違います');
    expect(current.api.calls).toEqual([]);
    expect(typo.record).toBeNull();
  });

  it('ログインできなければ、何も送らない', async () => {
    current = { api: site(), uuid: SITE.uuid };
    const r = await runScript(buildExecutionPlan(switchPlan(), NEW_DB), { env: { MB_PASSWORD: 'wrong' } });
    expect(r.code).toBe(2);
    expect(r.err).toContain('ログインできませんでした');
    expect(current.api.calls).toEqual([]);
  });

  it('元に戻す計画も、画面の実行器と同じに送る', async () => {
    const plan = switchPlan();
    const api = site();
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    const b = parseBackup(
      JSON.stringify({
        ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan }), SITE, { via: 'session' as const, email: 'admin@example.com' }, AT),
        results: log,
      }),
    );
    const rp = buildRollbackPlan(b, SITE);
    // 同じ状態のサイトを 2 つ用意し、片方は画面の実行器、片方はスクリプトで戻す
    const clone = () => memApi(structuredClone({ objects: api.state.objects, lists: api.state.lists, graph: api.state.graph }), { nextId: 600 });
    const screen = clone();
    await runPlan(screen, rp, new Map(), opts);
    current = { api: clone(), uuid: SITE.uuid };
    // 付け替えと同じ planId を渡す。同じフォルダに付け替えの記録があっても、種類が違うので止めない
    const planId = sitePlanId(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan }));
    const dir = tmp();
    writeFileSync(
      join(dir, 'script-result-test-site-1-execute-20261203-000000.json'),
      JSON.stringify({ kind: 'metabase-script-result', version: 1, site: { name: SITE.name, uuid: SITE.uuid, url: base }, purpose: 'execute', planId }),
    );
    // 「前」は記録にある書き換える前の実行結果。直前には質問を実行しない（画面の rollback と同じ）
    expect(rp.runAfter.cards.length).toBeGreaterThan(0);
    const before = new Map(rp.runAfter.cards.map((c) => [c.id, { status: 'completed', rowCount: 1 } as RunResult]));
    const r = await runScript(rp, { planId, dir, before });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sent(current.api)).toEqual(sent(screen));
    expect(r.record!.purpose).toBe('rollback');
    expect(r.out).not.toContain('前の実行');
    expect(r.record!.results.runs.map((x) => x.same)).toEqual(rp.runAfter.cards.map(() => true));
    // 元に戻すをもう一度流すと、こんどは止める
    const again = await runScript(rp, { planId, dir, before });
    expect(again.code).toBe(2);
    expect(again.err).toContain('この計画は、このサイトでもう送っています');
  });

  it('元に戻せない呼び出し（削除）が入った計画は、Python でも 1 件も送らない（4-2）', async () => {
    const plan = buildExecutionPlan(switchPlan(), NEW_DB);
    const ok = buildScript({ plan, site: { ...SITE_INFO, url: base }, createdAt: AT });
    // 画面の書き出しは止めるので、書き出したあとの PAYLOAD を書き換えたものを流す
    const text = ok.replace('\\"method\\":\\"PUT\\"', '\\"method\\":\\"DELETE\\"');
    expect(text).not.toBe(ok);
    current = { api: site(), uuid: SITE.uuid };
    const r = await runScript(plan, { text });
    expect(r.code).toBe(2);
    expect(r.err).toContain('元に戻せない呼び出し');
    expect(writes(current.api.calls)).toEqual([]);
    expect(r.record).toBeNull();
  });

  it('F-4 の変更と、それを元に戻す計画も、画面の実行器と同じに送り、実行記録に変更の記録を入れる', async () => {
    const objects = () => new Map<string, JsonObject>([['/api/card/10', { id: 10, name: 'a', archived: false, description: null }], ['/api/dashboard/20', { id: 20, name: 'b', archived: false }]]);
    const changes: Change[] = [
      { op: 'create', kind: 'collection', name: '直し', body: { name: '直し', color: '#509EE3' } },
      { op: 'update', kind: 'card', id: 10, name: 'a', body: { description: '直した' } },
      { op: 'archive', kind: 'dashboard', id: 20, name: 'b' },
    ];
    const screen = memApi({ objects: objects() }, { nextId: 800 });
    const rec = await prepareChanges(screen, changes, SITE.name, { via: 'session', email: 'admin@example.com' }, AT);
    const plan = buildChangePlan(rec);
    screen.calls.length = 0; // 記録を作るときに読んだものは除く
    const want = await runPlan(screen, plan, new Map(), opts);
    current = { api: memApi({ objects: objects() }, { nextId: 800 }), uuid: SITE.uuid };
    const text = buildScript({ plan, site: { ...SITE_INFO, url: base }, createdAt: AT, planId: rec.planId, backup: rec });
    const r = await runScript(plan, { text });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(sent(current.api)).toEqual(sent(screen));
    expect(strip(r.record!.results)).toEqual(strip(want));
    expect(r.record!.purpose).toBe('change');
    const back = parseChangeRecord(JSON.stringify(r.record!['backup']));
    expect(back.results!.created).toEqual([{ kind: 'collection', id: 800, name: '直し' }]);
    // スクリプトの記録で元に戻す（スクリプトでも同じ）
    const rp = buildChangeRollbackPlan(back, SITE);
    const r2 = await runScript(rp, { text: buildScript({ plan: rp, site: { ...SITE_INFO, url: base }, createdAt: AT, planId: rec.planId, backup: back }) });
    expect(r2.code).toBe(0);
    expect(r2.record!.purpose).toBe('change-rollback');
    expect((r2.record!['backup'] as JsonObject)['rollback']).toBeTruthy();
    expect(current.api.state.objects.get('/api/card/10')).toMatchObject({ description: null });
    expect(current.api.state.objects.get('/api/dashboard/20')).toMatchObject({ archived: false });
    expect(current.api.state.objects.get('/api/collection/800')).toMatchObject({ archived: true });
  });

  it('F-4 のダッシュボード（区画・タブ）の変更も、Python で送り、もう一度流すと済んでいる。元に戻すと区画を作り直し、もう一度戻すと済んでいる（4-1d）', async () => {
    const dc = (id: number, card: number, tab: number) => ({ id, card_id: card, dashboard_tab_id: tab, row: 0, col: 0, size_x: 4, size_y: 4, parameter_mappings: [], visualization_settings: {}, series: [] });
    const dash = { id: 30, name: 'b', archived: false, tabs: [{ id: 1, name: 'A', position: 0 }, { id: 2, name: 'B', position: 1 }], dashcards: [dc(100, 10, 1), dc(101, 11, 2)] };
    current = { api: memApi({ objects: new Map<string, JsonObject>([['/api/dashboard/30', structuredClone(dash)]]) }, { nextId: 800 }), uuid: SITE.uuid };
    const body = { tabs: [{ id: 1, name: 'A' }, { id: -1, name: 'C' }], dashcards: [dc(100, 10, 1), { ...dc(-1, 12, -1), size_x: 8 }] };
    const rec = await prepareChanges(current.api, [{ op: 'update', kind: 'dashboard', id: 30, name: 'b', body }], SITE.name, { via: 'session', email: 'admin@example.com' }, AT);
    const plan = buildChangePlan(rec);
    const script = (p: ExecutionPlan, backup: JsonObject) => buildScript({ plan: p, site: { ...SITE_INFO, url: base }, createdAt: AT, planId: rec.planId, backup: backup as never });
    const r = await runScript(plan, { text: script(plan, rec as unknown as JsonObject) });
    expect(r.code).toBe(0);
    const tabs = () => (current!.api.state.objects.get('/api/dashboard/30')!['tabs'] as JsonObject[]).map((t) => t['name']);
    expect(tabs()).toEqual(['A', 'C']);
    const again = await runScript(plan, { text: script(plan, rec as unknown as JsonObject) });
    expect(again.record!.results.items.every((i) => i.ok && i.done)).toBe(true);
    const back = parseChangeRecord(JSON.stringify(r.record!['backup']));
    const rp = buildChangeRollbackPlan(back, SITE);
    expect((await runScript(rp, { text: script(rp, back as unknown as JsonObject) })).code).toBe(0);
    expect(tabs()).toEqual(['A', 'B']);
    const cards = current.api.state.objects.get('/api/dashboard/30')!['dashcards'] as JsonObject[];
    expect(cards.map((x) => x['card_id'])).toEqual([10, 11]);
    expect(cards[1]!['id']).not.toBe(101); // 消した区画は別の ID で作り直される
    const back2 = await runScript(rp, { text: script(rp, back as unknown as JsonObject) });
    expect(back2.record!.results.items.every((i) => i.ok && i.done)).toBe(true);
  });

  it('登録：パスワードは環境変数から読み、なければ何も送らない。Metabase のエラー文に入っていても記録と画面では伏せる', async () => {
    const file = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: 'test-site-1',
      databases: [
        { name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser' },
        { name: '新5（物流）', engine: 'postgres', host: 'data-new-5', dbname: 'data_new_5', user: 'dbuser' },
      ],
    });
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    current = { api: memApi(), uuid: SITE.uuid };
    const none = await runScript(plan);
    expect(none.code).toBe(2);
    expect(none.err).toContain('MB_DB_PASSWORD');
    expect(current.api.calls).toEqual([]);

    const pw = 'p@ss"w/rd';
    current = {
      api: memApi(),
      uuid: SITE.uuid,
      fail: (m, _p, b) => (m === 'POST' && b?.['name'] === '新4（会計）' ? `接続できません：password=${pw}` : null),
    };
    const r = await runScript(plan, { env: { MB_DB_PASSWORD: pw } });
    expect(r.code).toBe(1); // 1 件失敗
    const text = JSON.stringify(r.record) + r.out + r.err;
    expect(text).not.toContain(pw);
    expect(r.record!.results.items[0]).toMatchObject({ ok: false, error: expect.stringContaining('password=****') });
    expect(r.record!.results.items[1]).toMatchObject({ ok: true, id: 500 });
    // 送った中身にはパスワードが入っている（Metabase には渡す）
    const db = (current.api.state.lists.get('/api/database') ?? [])[0] as JsonObject;
    expect((db['details'] as JsonObject)['password']).toBe(pw);
  });
  it('登録：登録した直後にデータの権限を外す（#80。項目名に登録した ID を使う $entries を画面と同じに埋める）', async () => {
    const file = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: 'test-site-1',
      databases: [{ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser' }],
    });
    const groups = [
      { id: 2, name: 'Administrators' },
      { id: 1, name: 'All Users' },
    ];
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []), groups);
    current = { api: memApi({ graph: { revision: 1, groups: { '1': { '500': { data: { schemas: 'all', native: 'write' } } } } } }), uuid: SITE.uuid };
    const r = await runScript(plan, { env: { MB_DB_PASSWORD: 'pw' } });
    expect(r.code).toBe(0);
    expect(r.record!.results.items.map((i) => [i.kind, i.id, i.ok])).toEqual([
      ['データソース', 500, true],
      ['データの権限', 500, true],
    ]);
    expect(current.api.state.graph.groups).toEqual({});
  });
});

describe('スクリプトを流す：つなぎ方と止め方', () => {
  const plan = () => buildExecutionPlan(switchPlan(), NEW_DB);
  const noUser = { MB_USER: undefined, MB_PASSWORD: undefined };

  it('API キーでつなぐ。実行者はキーの名前。キーがエラー文に入っていても伏せる', async () => {
    current = { api: site(), uuid: SITE.uuid, fail: (m, p) => (m === 'PUT' && p.startsWith('/api/card/') ? 'キー good-key では断ります' : null) };
    const r = await runScript(plan(), { env: { ...noUser, MB_API_KEY: 'good-key' } });
    expect(r.code).toBe(1);
    expect(r.record).toMatchObject({ executor: { via: 'api-key', label: '移行用キー' } });
    expect(JSON.stringify(r.record) + r.out + r.err).not.toContain('good-key');
    expect(JSON.stringify(r.record)).toContain('キー **** では断ります');
  });

  it('API キーが違う、管理者でない、MB_USER がないときは、何も送らない', async () => {
    for (const [env, msg] of [
      [{ ...noUser, MB_API_KEY: 'bad-key' }, 'API キーでつなげませんでした'],
      [{ ...noUser, MB_API_KEY: 'user-key' }, '管理者ではありません'],
      [noUser, 'MB_USER と MB_PASSWORD'],
    ] as const) {
      current = { api: site(), uuid: SITE.uuid };
      const r = await runScript(plan(), { env });
      expect(r.code).toBe(2);
      expect(r.err).toContain(msg);
      expect(current.api.calls).toEqual([]);
      expect(r.record).toBeNull();
    }
  });

  it('記録のフォルダがなければ、何も送らない', async () => {
    current = { api: site(), uuid: SITE.uuid };
    const r = await runScript(plan(), { args: ['--site', SITE.name, '--records', join(tmp(), 'nothing')] });
    expect(r.code).toBe(2);
    expect(r.err).toContain('実行記録を置くフォルダ');
    expect(current.api.calls).toEqual([]);
  });

  it('サイト名を打ってもらう。違う名前や、何も打たずに終えたときは送らない', async () => {
    for (const [input, code] of [
      ['test-site-2\n', 2],
      ['', 2],
      [`${SITE.name}\n`, 0],
    ] as const) {
      current = { api: site(), uuid: SITE.uuid };
      const r = await runScript(plan(), { args: [], input });
      expect(r.code).toBe(code);
      if (code === 2) {
        expect(r.err).toContain('何も送っていません');
        expect(current.api.calls).toEqual([]);
      }
    }
  });

  it('Ctrl-C：送っている途中なら、いまの呼び出しが終わったところで止め、そこまでの記録を書く', async () => {
    let sent1 = false;
    current = {
      api: site(),
      uuid: SITE.uuid,
      onCall: async (m) => {
        if (m !== 'PUT' || sent1) return;
        sent1 = true;
        child!.kill('SIGINT');
        await new Promise((r) => setTimeout(r, 300));
      },
    };
    const r = await runScript(plan());
    expect(r.code).toBe(130);
    expect(r.record!.results.stopped).toBe(true);
    expect(r.record!.results.items.length).toBeGreaterThan(0);
    expect(r.record!.results.items.length).toBeLessThan(r.record!.results.total ?? 0);
    expect(writes(current.api.calls)).toHaveLength(1);
    expect(sessions).toEqual([]);
  });

  it('Ctrl-C：書き込む前なら、記録を書かない（もう一度流せる）', async () => {
    let sent1 = false;
    current = {
      api: site(),
      uuid: SITE.uuid,
      onCall: async (_m, p) => {
        if (!p.endsWith('/query') || sent1) return;
        sent1 = true;
        child!.kill('SIGINT');
        await new Promise((r) => setTimeout(r, 300));
      },
    };
    const r = await runScript(plan());
    expect(r.code).toBe(130);
    expect(r.err).toContain('書き込む前に止めました');
    expect(r.record).toBeNull();
    expect(writes(current.api.calls)).toEqual([]);
    expect(sessions).toEqual([]);
  });
});

describe('画面から保存したスクリプト（#44）', () => {
  const pair = () => sitePlanOf({ oldDb: { id: 2, name: '旧' }, newDb: { id: NEW_DB, name: '新' }, plan: switchPlan() });
  const SCREEN_SITE = (): Site => ({ name: SITE.name, environment: '検証', url: base });
  const info = () => ({ ...SITE, url: base });
  const EXEC = { via: 'session' as const, email: 'admin@example.com' };

  it('付け替えの実行記録に、書き換える前の記録と結果が入り、画面の「元に戻す」と同じ計画の確かめ（S3）で読める', async () => {
    const sp = pair();
    const backup = makeBackup(sp, info(), EXEC, AT);
    const plan = buildSiteExecutionPlan(sp, { site: info(), records: [] });
    const s = switchScript(plan, SCREEN_SITE(), info(), backup, AT);
    expect(s.name).toBe('metabase-execute-test-site-1-20261203T000000.py');
    current = { api: site(), uuid: SITE.uuid };
    const r = await runScript(plan, { text: s.text });
    expect(r.code).toBe(0);
    expect(r.record!['planId']).toBe(backup.planId);
    // 実行記録をそのまま読み込める。中身は書き換える前の記録に結果を足したもの
    const loaded = parseBackup(JSON.stringify(r.record));
    expect(loaded).toEqual({ ...backup, results: r.record!.results });
    expect(() => buildSiteExecutionPlan(sp, { site: info(), records: [loaded] })).toThrow('実行済み');

    // その記録から、元に戻すスクリプトを作って流す。前は記録にある書き換える前の実行結果
    const back = rollbackScript(loaded, SCREEN_SITE(), info(), AT);
    const rb = await runScript(buildRollbackPlan(loaded, info()), { text: back.text, dir: r.dir });
    expect(rb.err).toBe('');
    expect(rb.code).toBe(0);
    expect(rb.out).not.toContain('前の実行');
    const undone = parseBackup(JSON.stringify(rb.record));
    expect(undone.rollback).toEqual(rb.record!.results);
    expect(undone.rollback!.runs.every((x) => x.same)).toBe(true);
    // 元に戻し終えた記録を読み込めば（画面と同じく、同じ記録は先へ進んだものに置き換える）、同じ計画をもう一度送れる（S3）
    expect(() => buildSiteExecutionPlan(sp, { site: info(), records: mergeRecords([loaded], [undone]) })).not.toThrow();
  });

  it('登録のスクリプトの記録は、元に戻すには読めない', () => {
    expect(() => parseBackup(JSON.stringify({ kind: 'metabase-script-result', version: 1, purpose: 'register', results: { items: [], runs: [] } }))).toThrow('付け替えの記録が入っていません');
  });

  it('本番のサイトでは --site を使えない（打ってもらう）', async () => {
    current = { api: site(), uuid: SITE.uuid };
    const plan = buildExecutionPlan(switchPlan(), NEW_DB);
    const r = await runScript(plan, { environment: '本番' });
    expect(r.code).toBe(2);
    expect(r.err).toContain('本番のサイトでは --site を使えません');
    expect(current.api.calls).toEqual([]);
    const typed = await runScript(plan, { environment: '本番', args: [], input: `${SITE.name}\n` });
    expect(typed.code).toBe(0);
    // 環境区分が検証でも本番でもない（PAYLOAD を書き換えたなど）ときも、止める側に倒す
    const odd = await runScript(plan, { environment: 'その他' as Environment });
    expect(odd.code).toBe(2);
    expect(odd.err).toContain('--site を使えません');
  });
});

describe('Python の実行部分は、TypeScript と同じに比べる', () => {
  // 比べ方（contains）と、パスワードの伏せ方（maskSecrets）を、同じ例で両方に当てる
  const cases: { actual: Json; expected: Json; loose: number; absent?: string[] }[] = [
    { actual: { a: 1, b: { c: 2 }, x: 0 }, expected: { a: 1, b: { c: 2 } }, loose: 1 },
    { actual: { a: 1, b: { c: 2, d: 3 } }, expected: { b: { c: 2 } }, loose: 1 },
    { actual: { a: 1, b: { c: 2, d: 3 } }, expected: { b: { c: 2 } }, loose: 2 },
    { actual: { s: {} }, expected: { s: {} }, loose: 1 },
    { actual: { s: { n: 'currency' } }, expected: { s: {} }, loose: 1 },
    { actual: { d: [{ id: 2, x: 1 }, { id: 1, x: 0 }] }, expected: { d: [{ id: 1, x: 0 }, { id: 2, x: 1 }] }, loose: 2 },
    { actual: { d: [{ id: 1, x: 1 }, { id: 1, x: 0 }] }, expected: { d: [{ id: 1, x: 0 }, { id: 1, x: 1 }] }, loose: 2 },
    { actual: { q: ['field', 3, null] }, expected: { q: ['field', 3, null] }, loose: 1 },
    { actual: { a: true }, expected: { a: 1 }, loose: 1 },
    { actual: { a: '1' }, expected: { a: 1 }, loose: 1 },
    { actual: { a: 1.0 }, expected: { a: 1 }, loose: 1 },
    { actual: { a: null }, expected: { a: null }, loose: 1 },
    { actual: {}, expected: { a: null }, loose: 1 },
    { actual: { h: 'DATA-1' }, expected: { h: { $ci: 'data-1' } }, loose: 1 },
    { actual: { p: '5432' }, expected: { p: { $any: [5432, '5432'] } }, loose: 1 },
    { actual: {}, expected: { p: { $any: [5432, null] } }, loose: 1 },
    { actual: { p: null }, expected: { p: { $any: [5432, null] } }, loose: 1 },
    { actual: { p: 1 }, expected: { p: { $any: [5432, null] } }, loose: 1 },
    { actual: { p: 5 }, expected: { p: { $any: 5 } }, loose: 1 },
    { actual: { d: [{ id: true }] }, expected: { d: [{ id: 1 }] }, loose: 2 },
    { actual: { d: [{ a: 2, x: 0 }, { a: 1 }] }, expected: { d: { $set: [{ $part: { a: 1 } }, { $part: { a: 2 } }] } }, loose: 1 },
    { actual: { d: [{ a: 1, b: 1 }, { a: 1 }] }, expected: { d: { $set: [{ $part: { a: 1 } }, { a: 1, b: 1 }] } }, loose: 1 },
    { actual: { d: [{ a: 1 }, { a: 1 }] }, expected: { d: { $set: [{ a: 1 }, { a: 2 }] } }, loose: 1 },
    { actual: { d: [{ a: 1 }] }, expected: { d: { $set: [] } }, loose: 1 },
    { actual: {}, expected: { d: { $set: [] } }, loose: 1 },
    { actual: { d: { a: 1, v: { x: 1, y: 2 } } }, expected: { d: { $part: { v: { x: 1 } } } }, loose: 1 },
    { actual: { d: [1] }, expected: { d: { $part: {} } }, loose: 1 },
    { actual: { g: { '3': { '5': { data: { native: 'write' }, download: 'x' } } } }, expected: { g: { '3': { '6': { data: { native: 'none' } } } } }, loose: 3, absent: ['none', 'no'] },
    { actual: { g: { '3': { '5': { data: { native: 'write' } } } } }, expected: { g: { '3': { '5': { data: { native: 'none' } } } } }, loose: 3, absent: ['none', 'no'] },
    { actual: { g: { '3': { '5': { data: { native: 'write', schemas: 'none' } } } } }, expected: { g: { '3': { '5': { data: { native: 'write' } } } } }, loose: 3, absent: ['none', 'no'] },
    { actual: { g: { '3': {} } }, expected: { g: { '3': { '6': {} } } }, loose: 3, absent: ['none', 'no'] },
  ];
  const secrets: Record<string, string>[] = [{ x: 'p@ss"w/rd' }, { x: 'abc', y: 'abcdef' }, { x: 'é&?' }];
  const texts = ['失敗：password=p@ss"w/rd と p@ss\\"w/rd と p%40ss%22w%2Frd', '途中で切れた abcd', 'x=%C3%A9%26%3F と abc'];

  it('同じ例で同じ答えになる', async () => {
    const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(__dirname, '..', 'script'))})
import runner
d = json.load(sys.stdin)
print(json.dumps({
  "contains": [runner.contains(c["actual"], c["expected"], c["loose"], c.get("absent") or []) for c in d["cases"]],
  "mask": [[runner.mask_secrets(t, s) for t in d["texts"]] for s in d["secrets"]],
}, ensure_ascii=False))
`;
    const got = await new Promise<{ contains: boolean[]; mask: string[][] }>((resolve, reject) => {
      const p = execFile('python3', ['-c', py], (e, out, err) => (e ? reject(new Error(err)) : resolve(JSON.parse(out) as { contains: boolean[]; mask: string[][] })));
      p.stdin!.end(JSON.stringify({ cases, secrets, texts }));
    });
    expect(got.contains).toEqual(cases.map((c) => contains(c.actual, c.expected, { loose: c.loose, absent: c.absent ?? [] })));
    expect(got.mask).toEqual(secrets.map((s) => texts.map((t) => maskSecrets(t, s))));
  });
});
