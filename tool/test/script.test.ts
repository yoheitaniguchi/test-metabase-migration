// 実行計画を Python スクリプトとして書き出す（#43、F-5）。
// 書き出したスクリプトを、偽の Metabase（HTTP で答える memApi）に対して実際に python3 で流し、
// 画面の実行器（runPlan）と同じ呼び出しを同じ順に送ること、送る前の確かめ（サイト・二重実行・サイト名・パスワード）を確かめる

import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execute, runPlan } from '../src/api/executor';
import { makeBackup, parseBackup, sitePlanId, type ExecutionLog } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, contains, maskSecrets, type ExecutionPlan } from '../src/core/execplan';
import { buildRegistrationPlan, parseDefinitions, planRegistration } from '../src/core/register';
import { buildScript, scriptPayload, secretNamesOf } from '../src/core/script';
import { sitePlanOf } from '../src/core/sitePlan';
import type { Json, JsonObject } from '../src/core/types';
import { memApi, writes } from './memApi';
import { NEW_DB, opts, site, SITE, switchPlan } from './planFixture';

const SITE_INFO = { ...SITE, environment: '検証' };
const AT = new Date('2026-12-03T00:00:00Z');

// HTTP で答える偽の Metabase。ログイン・サイトの情報・質問の実行のほかは memApi に渡す
type Mem = ReturnType<typeof memApi>;
let server: Server;
let base = '';
let current: { api: Mem; uuid: string; fail?: (m: string, p: string, b: JsonObject | undefined) => string | null } | null = null;
const sessions: string[] = [];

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
        if (req.headers['x-metabase-session'] !== 's1') return send(401, 'Unauthenticated');
        if (m === 'DELETE' && path === '/api/session') {
          sessions.pop();
          return send(204, undefined);
        }
        if (path === '/api/session/properties') return send(200, { 'site-uuid': current!.uuid });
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
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'mb-script-'));
  dirs.push(d);
  return d;
};

// スクリプトを書き出して python3 で流す
async function runScript(plan: ExecutionPlan, o: { dir?: string; args?: string[]; env?: Record<string, string>; planId?: string; siteInfo?: typeof SITE_INFO } = {}) {
  const dir = o.dir ?? tmp();
  const file = join(dir, 'run.py');
  writeFileSync(file, buildScript({ plan, site: { ...(o.siteInfo ?? SITE_INFO), url: base }, createdAt: AT, ...(o.planId ? { planId: o.planId } : {}) }));
  const env = { PATH: process.env['PATH'] ?? '', MB_USER: 'admin@example.com', MB_PASSWORD: 'admin-pass', ...o.env };
  return new Promise<{ code: number; out: string; err: string; dir: string; record: (JsonObject & { results: ExecutionLog }) | null }>((resolve) => {
    execFile('python3', [file, ...(o.args ?? ['--site', SITE.name])], { env, timeout: 30000 }, (error, out, err) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      const rec = readdirSync(dir).filter((f) => f.startsWith('script-result-'));
      const record = rec.length > 0 ? (JSON.parse(readFileSync(join(dir, rec.at(-1)!), 'utf8')) as JsonObject & { results: ExecutionLog }) : null;
      resolve({ code, out, err, dir, record });
    });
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
    const r = await runScript(rp, { planId: sitePlanId(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan })) });
    expect(r.code).toBe(0);
    expect(sent(current.api)).toEqual(sent(screen));
    expect(r.record!.purpose).toBe('rollback');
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
