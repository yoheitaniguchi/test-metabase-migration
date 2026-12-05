// 実行計画の「もう済んでいるかの確かめ」（#42、F-5 の冪等）。
// 同じ計画をもう一度送っても、済んでいるものは送らず、結果が同じになることを確かめる

import { describe, expect, it } from 'vitest';
import { execute, rollback, runPlan } from '../src/api/executor';
import { makeBackup, parseBackup } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, contains, doneResult } from '../src/core/execplan';
import { buildRegistrationPlan, parseDefinitions, planRegistration } from '../src/core/register';
import { sitePlanOf } from '../src/core/sitePlan';
import type { Database, JsonObject } from '../src/core/types';
import { fakeApi } from './fakeApi';
import { memApi, writes } from './memApi';
import { NEW_DB, opts, site, SITE, switchPlan } from './planFixture';

describe('含むかの比べ方', () => {
  const top = { loose: 1 };
  it('いちばん上は書いた項目だけを比べ、Metabase が足した項目（更新日時など）は見ない', () => {
    expect(contains({ a: 1, b: { c: 2 }, updated_at: 'x' }, { a: 1, b: { c: 2 } }, top)).toBe(true);
    expect(contains({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } }, top)).toBe(false);
    expect(contains({ a: 1 }, { a: 1, b: null }, top)).toBe(false); // 書いた項目がなければ済んでいない
    expect(contains({ a: null }, { a: null }, top)).toBe(true);
    expect(contains({ a: '1' }, { a: 1 }, top)).toBe(false);
  });

  it('値そのもの（いちばん上より深いところ）は、余分な項目があれば含まない（レビュー：列の settings・セグメントの定義）', () => {
    // 列の settings を {} に戻すとき、今の値に number_style が残っていれば済んでいない
    expect(contains({ id: 1, settings: { number_style: 'currency' } }, { settings: {} }, top)).toBe(false);
    expect(contains({ id: 1, settings: {} }, { settings: {} }, top)).toBe(true);
    // 定義に余分な filter があるセグメントは、別のもの
    expect(contains({ definition: { 'source-table': 5, filter: ['>', 1, 2] } }, { definition: { 'source-table': 5 } }, top)).toBe(false);
    // loose を深くすれば、その段までは余分な項目を見ない
    expect(contains({ a: { b: 1, extra: 2 } }, { a: { b: 1 } }, { loose: 2 })).toBe(true);
  });

  it('配列は長さをそろえ、id を持つものは id で突き合わせる（並びが変わっても同じ）。id が重なれば順に比べる', () => {
    const two = { loose: 2 };
    expect(contains({ d: [{ id: 2, x: 1, extra: 0 }, { id: 1, x: 0 }] }, { d: [{ id: 1, x: 0 }, { id: 2, x: 1 }] }, two)).toBe(true);
    expect(contains({ d: [{ id: 1, x: 0 }] }, { d: [{ id: 1, x: 0 }, { id: 2, x: 1 }] }, two)).toBe(false);
    expect(contains({ d: [{ id: 1, x: 1 }, { id: 1, x: 0 }] }, { d: [{ id: 1, x: 0 }, { id: 1, x: 1 }] }, two)).toBe(false);
    expect(contains({ q: ['field', 3, null] }, { q: ['field', 3, null] }, top)).toBe(true);
    expect(contains({ q: ['field', null, 3] }, { q: ['field', 3, null] }, top)).toBe(false);
  });

  it('権限は、「なし」の値が応答に出てこなくても入っているとみなす（Metabase はグラフから省く）。送る項目の中身に余分なものがあれば済んでいない', () => {
    const perm = { loose: 4, absent: ['none', 'no'] };
    const graph = { groups: { '3': { '5': { data: { native: 'write', schemas: { public: { '51': 'all', '52': 'all' } } }, download: { schemas: 'full' } } } } };
    expect(contains(graph, { groups: { '3': { '6': { data: { native: 'none', schemas: 'none' } } } } }, perm)).toBe(true);
    expect(contains(graph, { groups: { '4': { '5': { data: { native: 'none', schemas: 'none' }, details: 'no' } } } }, perm)).toBe(true);
    // 送らない項目（download）は見ない
    expect(contains(graph, { groups: { '3': { '5': { data: { native: 'write', schemas: { public: { '51': 'all', '52': 'all' } } } } } } }, perm)).toBe(true);
    // テーブル 52 の権限を外して元に戻すとき、52 が残っていれば済んでいない（レビュー）
    expect(contains(graph, { groups: { '3': { '5': { data: { native: 'write', schemas: { public: { '51': 'all' } } } } } } }, perm)).toBe(false);
    expect(contains(graph, { groups: { '3': { '5': { data: { native: 'none', schemas: 'none' } } } } }, perm)).toBe(false); // 権限が残っている
    // 省かれた値として扱うのは absent を渡したときだけ。空のオブジェクトは省かれた値とみなさない
    expect(contains(graph, { groups: { '3': { '6': { data: { native: 'none', schemas: 'none' } } } } }, { loose: 4 })).toBe(false);
    expect(contains(graph, { groups: { '3': { '6': {} } } }, perm)).toBe(false);
  });

  it('大文字と小文字を区別しない印と、どれかと同じの印（ないときも同じにできる）', () => {
    expect(contains({ host: 'DATA-NEW-1' }, { host: { $ci: 'data-new-1' } }, top)).toBe(true);
    expect(contains({ host: 'data-new-2' }, { host: { $ci: 'data-new-1' } }, top)).toBe(false);
    expect(contains({ port: '5432' }, { port: { $any: [5432, '5432'] } }, top)).toBe(true);
    expect(contains({}, { port: { $any: [5432, null] } }, top)).toBe(true);
    expect(contains({}, { port: { $any: [5432] } }, top)).toBe(false);
  });

  it('順を問わない配列（$set）は要素ごとに別々の要素と突き合わせ、一部だけ比べるオブジェクト（$part）はその段の余分な項目を見ない', () => {
    // 先に当てはまる要素を、ほかに回せるなら回す（{ a: 1 } は 2 つめに回して、{ a: 1, b: 1 } を 1 つめに当てる）
    expect(contains([{ a: 1, b: 1 }, { a: 1 }], { $set: [{ $part: { a: 1 } }, { a: 1, b: 1 }] }, top)).toBe(true);
    expect(contains([{ a: 1 }, { a: 1 }], { $set: [{ a: 1 }, { a: 2 }] }, top)).toBe(false);
    expect(contains([{ a: 1 }], { $set: [{ a: 1 }, { a: 1 }] }, top)).toBe(false);
    expect(contains({ a: 1, v: { x: 1, y: 2 } }, { $part: { v: { x: 1 } } }, top)).toBe(false);
    expect(contains({ a: 1, v: { x: 1 } }, { $part: { v: { x: 1 } } }, top)).toBe(true);
  });

  it('一覧から探すときは、含む最初の要素を結果にする。応答そのものが配列でも探す', () => {
    const check = { path: ['/api/database'], list: ['data'], has: { name: 'b', details: { host: 'h' } }, loose: 2 };
    const b = { id: 2, name: 'b', details: { host: 'h', port: 5432 } };
    expect(doneResult(check, { data: [{ id: 1, name: 'a' }, b] }, check.has)).toEqual({ result: b });
    expect(doneResult(check, [b], check.has)).toEqual({ result: b });
    expect(doneResult(check, { data: [] }, check.has)).toBeNull();
    expect(doneResult(check, { nodata: 1 }, check.has)).toBeNull();
  });
});

describe('実行計画に付く確かめ', () => {
  const ep = buildExecutionPlan(switchPlan(), NEW_DB);

  it('送る呼び出しには確かめが付く（権限の revision を取る GET は除く）。JSON にしても残る', () => {
    const sending = ep.steps.filter((s) => s.request && s.request.method !== 'GET');
    expect(sending.length).toBeGreaterThan(0);
    expect(sending.filter((s) => !s.doneIf)).toEqual([]);
    expect(JSON.parse(JSON.stringify(ep))).toEqual(ep);
  });

  it('質問はクエリで、作るセグメントは同じ名前・テーブル・定義でアーカイブされていないもので確かめる', () => {
    const card = ep.steps.find((s) => s.key === 'card:900')!;
    expect(Object.keys(card.doneIf!.has as JsonObject)).toEqual(['dataset_query']);
    // 作ったセグメントの ID は、確かめでも参照のまま（済んでいたら、見つけたものの ID で埋まる）
    expect(JSON.stringify(card.doneIf!.has)).toContain('"$ref":"segment:1"');
    const seg = ep.steps.find((s) => s.key === 'segment:1')!;
    expect(seg.doneIf).toEqual({ path: ['/api/segment'], list: [], has: { name: '大口の注文', table_id: expect.any(Number), definition: expect.anything(), archived: false } });
  });
});

describe('同じ計画をもう一度送る', () => {
  it('みな済んでいれば何も書き込まず、記録には「済んでいた」と、作ったものを同じ ID で残す', async () => {
    const api = site();
    const first = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(first.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(first.created).toEqual([{ kind: 'segment', id: 500, name: '大口の注文' }]);
    api.calls.length = 0;
    const again = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual([]);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    expect(again.items.length).toBe(first.items.length);
    expect(again.created).toEqual(first.created);
    expect(api.state.lists.get('/api/segment')).toHaveLength(1); // 二重に作らない
  });

  it('途中で失敗したものだけを、もう一度送る', async () => {
    const api = site();
    const failing = memApi({ objects: api.state.objects, lists: api.state.lists, graph: api.state.graph }, { fail: /^PUT \/api\/card\/900$/ });
    const first = await execute(failing, switchPlan(), NEW_DB, new Map(), opts);
    expect(first.items.filter((i) => !i.ok).map((i) => i.id)).toEqual([900, 77]); // 載せたダッシュボードも送らない
    const again = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual(['PUT /api/card/900', 'PUT /api/dashboard/77']);
    expect(again.items.filter((i) => !i.done).map((i) => i.id)).toEqual([900, 77]);
    expect(again.items.every((i) => i.ok)).toBe(true);
  });

  it('権限がもう入っていれば、権限は送らない', async () => {
    const plan = { ...switchPlan(), cards: [], dashboards: [], meta: [], legacy: [] };
    const api = site();
    await execute(api, plan, NEW_DB, new Map(), opts);
    api.calls.length = 0;
    const again = await execute(api, plan, NEW_DB, new Map(), opts);
    expect(api.calls).toEqual(['GET /api/permissions/graph', 'GET /api/permissions/graph']);
    expect(again.items).toEqual([{ kind: '権限', id: '-', name: expect.any(String), ok: true, done: true }]);
  });

  it('今の状態を読めなければ、済んでいないとみなして送る', async () => {
    const plan = { ...switchPlan(), dashboards: [], meta: [], legacy: [], permissions: [], cards: switchPlan().cards.slice(0, 1) };
    const api = fakeApi({ 'PUT /api/card/\\d+': () => ({}) });
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toHaveLength(1);
    expect(log.items[0]).not.toHaveProperty('done');
  });
});

describe('元に戻すを、もう一度送る', () => {
  it('みな戻っていれば何も書き込まない（作ったものはアーカイブ済み）', async () => {
    const api = site();
    const plan = switchPlan();
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    const b = parseBackup(
      JSON.stringify({
        ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan }), SITE, { via: 'session' as const, email: 'admin@example.com' }, new Date(0)),
        results: log,
      }),
    );
    const first = await rollback(api, b, opts);
    expect(first.items.every((i) => i.ok && !i.done)).toBe(true);
    expect(api.state.lists.get('/api/segment')![0]!['archived']).toBe(true);
    api.calls.length = 0;
    const again = await rollback(api, b, opts);
    expect(writes(api.calls)).toEqual([]);
    expect(again.items.every((i) => i.ok && i.done)).toBe(true);
    expect(buildRollbackPlan(b, SITE).steps.filter((s) => s.phase === 'セグメントとメトリック').every((s) => s.doneIf)).toBe(true);
  });
});

describe('データソースの登録を、もう一度送る', () => {
  const file = parseDefinitions({
    kind: 'metabase-database-definitions',
    version: 1,
    site: 'test-site-1',
    databases: [{ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser' }],
  });

  it('同じ名前・同じ接続先が登録済みなら送らず、その ID を記録に残す', async () => {
    const api = memApi();
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    const first = await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(first.items).toEqual([{ kind: 'データソース', id: 500, name: '新4（会計）', ok: true }]);
    api.calls.length = 0;
    // 一覧を出したあとに登録された（前に送ったスクリプトが登録した）場合も、同じ計画を送って二重に登録しない
    const again = await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(writes(api.calls)).toEqual([]);
    expect(again.items).toEqual([{ kind: 'データソース', id: 500, name: '新4（会計）', ok: true, done: true }]);
    expect((api.state.lists.get('/api/database') as unknown as Database[]).length).toBe(1);
  });

  it('同じ名前でも接続先が違えば、済んでいない', async () => {
    const api = memApi({ lists: new Map([['/api/database', [{ id: 9, name: '新4（会計）', engine: 'postgres', details: { host: 'other', port: 5432, dbname: 'data_new_4' } }]]]) });
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
    expect(writes(api.calls)).toEqual(['POST /api/database']);
  });
});

describe('レビューで足した場合', () => {
  const segOnly = () => ({ ...switchPlan(), cards: [], dashboards: [], meta: [], permissions: [] });
  const segBody = () => buildExecutionPlan(switchPlan(), NEW_DB).steps.find((s) => s.key === 'segment:1')!.request!.body as JsonObject;

  it('同じ名前・同じ定義でもアーカイブしたセグメントは使わず、新しく作る', async () => {
    const api = memApi({ lists: new Map([['/api/segment', [{ id: 300, ...segBody(), archived: true }]]]) });
    const log = await execute(api, segOnly(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toContain('POST /api/segment');
    expect(log.created).toEqual([{ kind: 'segment', id: 500, name: '大口の注文' }]);
  });

  it('同じ名前・同じテーブルでも定義に余分な条件があるセグメントは別のものとして、新しく作る（誤って使わず、記録にも入れない）', async () => {
    const b = segBody();
    const other = { id: 300, ...b, definition: { ...(b['definition'] as JsonObject), filter: ['>', ['field', 1, null], 5] }, archived: false };
    const api = memApi({ lists: new Map([['/api/segment', [other]]]) });
    const log = await execute(api, segOnly(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toContain('POST /api/segment');
    expect(log.created?.map((c) => c.id)).toEqual([500]);
  });

  it('セグメントは作ってあるが付加項目がまだなら、付加項目の PUT だけを、見つけたものの ID に送る', async () => {
    const api = memApi({ lists: new Map([['/api/segment', [{ id: 300, ...segBody(), archived: false }]]]) });
    const log = await execute(api, segOnly(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual(['PUT /api/segment/300']);
    expect(log.items.find((i) => i.kind === 'セグメント')).toMatchObject({ id: 300, ok: true, done: true });
    expect(api.state.lists.get('/api/segment')![0]!['caveats']).toBe('返品を含む');
  });

  it('作る呼び出し（POST）は、もう作ってあるかを読めなければ送らない（二重に作らない）', async () => {
    const api = fakeApi({
      'GET /api/segment': () => {
        throw new Error('一時的に使えません');
      },
      'POST /api/segment': () => ({ id: 1 }),
    });
    const log = await execute(api, segOnly(), NEW_DB, new Map(), opts);
    expect(writes(api.calls)).toEqual([]);
    expect(log.items[0]).toMatchObject({ kind: 'セグメント', ok: false });
    expect(log.items[0]!.error).toContain('二重に作らないよう送りませんでした（一時的に使えません）');
  });

  it('確かめの GET のあいだに「途中で止める」を押されたら、送らずに止める', async () => {
    let stop = false;
    const api = site();
    const call = api.call;
    api.call = (async (m: string, p: string, b?: JsonObject) => {
      if (m === 'GET' && p.startsWith('/api/card/')) stop = true;
      return call(m, p, b);
    }) as typeof api.call;
    const plan = { ...switchPlan(), dashboards: [], meta: [], legacy: [], permissions: [] };
    const log = await execute(api, plan, NEW_DB, new Map(), { onProgress: () => {}, shouldStop: () => stop });
    expect(log.stopped).toBe(true);
    expect(writes(api.calls)).toEqual([]);
    expect(log.items).toEqual([]);
  });

  it('列の settings を空に戻すとき、今の値に設定が残っていれば送る', async () => {
    const plan = switchPlan();
    const meta = { kind: 'field' as const, newId: 4321, label: '列', before: { settings: {} }, after: { settings: { number_style: 'currency' } } };
    const p = { ...plan, cards: [], dashboards: [], legacy: [], permissions: [], meta: [meta] };
    const api = memApi();
    const log = await execute(api, p, NEW_DB, new Map(), opts);
    const b = parseBackup(
      JSON.stringify({
        ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan: p }), SITE, { via: 'session' as const, email: 'admin@example.com' }, new Date(0)),
        results: log,
      }),
    );
    api.calls.length = 0;
    await rollback(api, b, opts);
    expect(writes(api.calls)).toEqual(['PUT /api/field/4321']);
  });

  it('記録は "done" があってもなくても読める', () => {
    const b = makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan: switchPlan() }), SITE, { via: 'session' as const, email: 'admin@example.com' }, new Date(0));
    const item = { kind: '質問', id: 1, name: 'q', ok: true };
    expect(parseBackup(JSON.stringify({ ...b, results: { items: [{ ...item, done: true }], runs: [] } })).results!.items[0]).toEqual({ ...item, done: true });
    expect(parseBackup(JSON.stringify({ ...b, results: { items: [item], runs: [] } })).results!.items[0]).toEqual(item);
  });

  it('登録の確かめは、ホストの大文字と小文字、文字列のポート、既定のポートの省略を同じとみなす', async () => {
    const file = parseDefinitions({
      kind: 'metabase-database-definitions',
      version: 1,
      site: 'test-site-1',
      databases: [{ name: '新4（会計）', engine: 'postgres', host: 'data-new-4', dbname: 'data_new_4', user: 'dbuser' }],
    });
    const plan = buildRegistrationPlan(planRegistration(file, 'test-site-1', []));
    for (const details of [{ host: 'DATA-NEW-4', port: '5432', dbname: 'data_new_4' }, { host: 'data-new-4', dbname: 'data_new_4' }] as JsonObject[]) {
      const api = memApi({ lists: new Map([['/api/database', [{ id: 9, name: '新4（会計）', engine: 'postgres', details: { ...details, user: 'dbuser', password: '**MetabasePass**' } }]]]) });
      const log = await runPlan(api, plan, new Map(), opts, { MB_DB_PASSWORD: 'p' });
      expect(writes(api.calls)).toEqual([]);
      expect(log.items[0]).toMatchObject({ id: 9, done: true });
    }
  });
});
