// 実行計画（呼び出しの一覧）の形と、実行器がそれをそのとおりに送ることの確認。
// 計画は JSON にして保存・受け渡しできる（Python スクリプトの出力も、段階 3 でこれを元にする）

import { describe, expect, it } from 'vitest';
import { sitePlanOf } from '../src/core/sitePlan';
import { execute, rollback, runPlan } from '../src/api/executor';
import { backupCards, makeBackup, parseBackup, type MigrationPlan } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, counts, entries, ref, resolveRefs, skipReason, type ExecutionPlan, type Ref, type Step, type StepState } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { buildSwitchPlan } from '../src/core/switchPlan';
import type { Card, Dashboard, DatabaseMetadata, Json, JsonObject, LegacyItems, PermissionGraph, PermissionGroup } from '../src/core/types';
import { fakeApi } from './fakeApi';
import cardsJson from './fixtures/cards_old.json';
import dashboardsJson from './fixtures/dashboards.json';
import groupsJson from './fixtures/groups.json';
import oldMdJson from './fixtures/metadata_old.json';
import newMdJson from './fixtures/metadata_new.json';
import graphJson from './fixtures/permissions_graph.json';

const NEW_DB = (newMdJson as { id: number }).id;
const legacy = {
  supported: true,
  segments: [{ id: 1, name: '大口の注文', table_id: 10, definition: { 'source-table': 10 } }],
  metrics: [],
} as unknown as LegacyItems;
const useSegment = {
  id: 900, name: 'セグメントを使う質問', database_id: 2, table_id: 10, query_type: 'query', type: 'question', collection_id: null,
  dataset_query: { type: 'query', database: 2, query: { 'source-table': 10, filter: ['segment', 1] } },
  visualization_settings: {}, result_metadata: [],
} as unknown as Card;

// 試しのデータでは書き換えるダッシュボードが出ないので、セグメントを使う質問を載せたものを 1 つ足す
const dashPlan = {
  dashboard: { id: 77, name: 'ダッシュボード' } as Dashboard,
  changed: 1,
  warnings: [],
  before: { dashcards: [{ id: 1, card_id: 900 }] },
  after: { dashcards: [{ id: 1, card_id: 900 }] },
} as unknown as MigrationPlan['dashboards'][number];

const switchPlan = (): MigrationPlan => {
  const p = buildSwitchPlan(
    {
      md: structuredClone(oldMdJson) as unknown as DatabaseMetadata,
      cards: [...(structuredClone(cardsJson) as unknown as Card[]), useSegment],
      dashboards: structuredClone(dashboardsJson) as unknown as Dashboard[],
      graph: structuredClone(graphJson) as unknown as PermissionGraph,
      groups: structuredClone(groupsJson) as unknown as PermissionGroup[],
      legacy,
    },
    structuredClone(newMdJson) as unknown as DatabaseMetadata,
    emptyOverrides(),
    new Set(),
  ).plan;
  return { ...p, dashboards: [...p.dashboards, dashPlan] };
};

const opts = { onProgress: () => {}, shouldStop: () => false };
const PHASES = ['列とテーブルのメタデータ', 'セグメントとメトリック', '質問', 'ダッシュボード', 'データの権限'];

// 計画のとおりに応答する偽の Metabase（作ったセグメントは 500 番から）
const okApi = (fail: RegExp | null = null) => {
  let next = 500;
  return fakeApi({
    'GET /api/permissions/graph': () => ({ revision: 7, groups: {} }),
    'POST /api/(segment|metric)': () => ({ id: next++ }),
    '(PUT|DELETE) /.*': (m) => {
      if (fail && fail.test(m[0])) throw new Error('断られました');
      return {};
    },
  });
};

describe('実行計画の形', () => {
  const plan = switchPlan();
  const ep = buildExecutionPlan(plan, NEW_DB);

  it('JSON にして読み戻しても同じ（関数や Map を含まない）', () => {
    expect(JSON.parse(JSON.stringify(ep))).toEqual(ep);
    expect(new Set(ep.steps.map((s) => s.key)).size).toBe(ep.steps.length);
  });

  it('送る順番は メタデータ → セグメント・メトリック → 質問 → ダッシュボード → 権限', () => {
    const order = ep.steps.map((s) => PHASES.indexOf(s.phase));
    expect(order.every((x) => x >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(new Set(order).size).toBe(PHASES.length); // どの段も入っている
  });

  it('進み具合に数える件数は、これまでの画面と同じ（質問・ダッシュボード・メタデータ・セグメント・権限は 1 回）', () => {
    const want = plan.cards.length + plan.dashboards.length + plan.meta.length + (plan.legacy?.length ?? 0) + 1;
    expect(ep.steps.filter(counts).length).toBe(want);
  });

  it('作るセグメントの ID は「作る呼び出しの結果」を参照し、それを使う質問は作れなかったら送らない', () => {
    const c = ep.steps.find((s) => s.key === 'card:900')!;
    const q = ((c.request!.body as JsonObject)['dataset_query'] as JsonObject)['query'] as JsonObject;
    expect(q['filter']).toEqual(['segment', { $ref: 'segment:1', $path: ['id'] }]);
    expect(c.skipIf?.[0]?.on).toEqual({ 'segment:1': 'segment:1' });
  });

  it('権限の revision は、直前の GET の結果を参照する', () => {
    const [get, put] = ep.steps.slice(-2);
    expect(get!.request).toEqual({ method: 'GET', path: ['/api/permissions/graph'] });
    const body = put!.request!.body as JsonObject;
    expect(body['revision']).toEqual({ $ref: 'permissions:graph', $path: ['revision'] });
    expect(Object.values(body['groups'] as JsonObject).every((g) => Object.keys(g as JsonObject).join() === String(NEW_DB))).toBe(true);
  });
});

describe('実行器', () => {
  it('計画の順に送り、参照を前の結果で埋める', async () => {
    const plan = switchPlan();
    const api = okApi();
    const sent: { path: string; body: JsonObject | undefined }[] = [];
    const call = api.call;
    api.call = (async (m: string, p: string, b?: JsonObject) => {
      sent.push({ path: `${m} ${p}`, body: b });
      return call(m, p, b);
    }) as typeof api.call;
    const ep = buildExecutionPlan(plan, NEW_DB);
    const log = await runPlan(api, ep, new Map(), opts);
    // もう済んでいるかの確かめ（GET）のあとに、本体を送る（#42）。偽の Metabase の状態はどれも「まだ」
    const path = (p: (string | Ref)[]) => p.map((x) => (typeof x === 'string' ? x : '500')).join('');
    expect(sent.map((s) => s.path)).toEqual(
      ep.steps
        .filter((s) => s.request)
        .flatMap((s) => [...(s.doneIf ? [`GET ${path(s.doneIf.path)}`] : []), `${s.request!.method} ${path(s.request!.path)}`]),
    );
    expect(log.items.every((i) => i.ok)).toBe(true);
    expect(log.items.length).toBe(log.total);
    expect(log.created).toEqual([{ kind: 'segment', id: 500, name: '大口の注文' }]);
    const card900 = sent.find((s) => s.path === 'PUT /api/card/900')!.body as JsonObject;
    expect(((card900['dataset_query'] as JsonObject)['query'] as JsonObject)['filter']).toEqual(['segment', 500]);
    expect((sent.at(-1)!.body as JsonObject)['revision']).toBe(7);
  });

  it('権限の GET に失敗したら、権限の 1 行に失敗を残し、PUT は送らない', async () => {
    const api = fakeApi({
      'GET /api/permissions/graph': () => {
        throw new Error('取れません');
      },
    });
    const plan = { ...switchPlan(), cards: [], dashboards: [], meta: [], legacy: [] };
    const log = await execute(api, plan, NEW_DB, new Map(), opts);
    expect(api.calls).toEqual(['GET /api/permissions/graph']);
    expect(log.items).toEqual([{ kind: '権限', id: '-', name: `${plan.permissions.length} グループ`, ok: false, error: '取れません' }]);
  });

  it('作れないセグメント（本体なし）は送らず、理由を残す', async () => {
    const plan: MigrationPlan = {
      cards: [], dashboards: [], meta: [], permissions: [],
      legacy: [{ kind: 'segment', old: { id: 3, name: 'S' } as never, body: null, existingId: null, reasons: ['テーブルがありません'] }],
    };
    const log = await execute(fakeApi({}), plan, NEW_DB, new Map(), opts);
    expect(log.items).toEqual([{ kind: 'セグメント', id: 3, name: 'S', ok: false, error: 'テーブルがありません' }]);
  });
  it('質問を送れなかったら、それを載せたダッシュボードも送らない', async () => {
    const api = okApi(/\/api\/card\/900$/);
    const log = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(api.calls).not.toContain('PUT /api/dashboard/77');
    expect(log.items.find((i) => i.id === 77)?.error).toBe('載せている質問 900 を書き換えられなかったので、送りませんでした（フィルターが食い違わないように）');
  });
});

describe('元に戻す計画', () => {
  const plan = switchPlan();
  const backupWith = async () => {
    // 書き換える前の実行結果（記録に残り、元に戻したあとに比べる相手になる）
    const before = new Map(plan.cards.map((p) => [p.card.id, { status: 'completed', rowCount: p.card.id === 900 ? 3 : 1 }]));
    const log = await execute(okApi(), plan, NEW_DB, before, opts);
    return parseBackup(JSON.stringify({ ...makeBackup(sitePlanOf({ oldDb: { id: 2, name: 'a' }, newDb: { id: NEW_DB, name: 'b' }, plan: plan }), { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' }, { via: 'session' as const, email: 'admin@example.com' }, new Date(0)), results: log }));
  };

  it('質問 → ダッシュボード → メタデータ → 作ったものを外す → 権限 の順', async () => {
    const b = await backupWith();
    const rp: ExecutionPlan = buildRollbackPlan(b, b.site);
    expect(JSON.parse(JSON.stringify(rp))).toEqual(rp);
    const phases = [...new Set(rp.steps.map((s) => s.phase))];
    expect(phases).toEqual(['質問', 'ダッシュボード', '列とテーブルのメタデータ', 'セグメントとメトリック', 'データの権限']);
    // 削除ではなくアーカイブ（4-2）
    expect(rp.steps.find((s) => s.phase === 'セグメントとメトリック')!.request).toEqual({ method: 'PUT', path: ['/api/segment/500'], body: { archived: true, revision_message: '付け替えを元に戻した' } });
    expect(rp.steps.every((s) => s.request?.method !== ('DELETE' as string))).toBe(true);
  });

  it('戻せなかった質問があれば、作ったセグメントは外さない', async () => {
    const b = await backupWith();
    const api = okApi(/\/api\/card\/900$/);
    const log = await rollback(api, b, opts);
    expect(api.calls.some((c) => c.startsWith('PUT /api/segment'))).toBe(false);
    const seg = log.items.find((i) => i.kind === 'セグメント')!;
    expect(seg.ok).toBe(false);
    expect(seg.error).toContain('外しませんでした');
  });

  it('みな戻せたら外し、記録の前の実行結果と比べる', async () => {
    const b = await backupWith();
    const api = okApi();
    const log = await rollback(api, b, opts);
    expect(api.calls).toContain('PUT /api/segment/500');
    expect(log.items.find((i) => i.kind === 'セグメント')).toEqual({ kind: 'セグメント', id: 500, name: '大口の注文（アーカイブしました）', ok: true });
    expect(log.items.every((i) => i.ok)).toBe(true);
    // 前は記録の実行結果、後は元に戻したあとの実行結果（偽の Metabase はどれも 1 行を返す）
    const row = log.runs.find((r) => r.id === 900)!;
    expect(row.before).toEqual({ status: 'completed', rowCount: 3 });
    expect(row.after).toEqual({ status: 'completed', rowCount: 1 });
    expect(row.same).toBe(false);
    expect(log.runs.filter((r) => r.id !== 900).every((r) => r.same)).toBe(true);
    expect(log.runs.length).toBe(backupCards(b).length);
  });
});

describe('参照と止める条件', () => {
  const step = (key: string, extra: Partial<Step> = {}): Step => ({
    key, phase: '質問', item: { kind: '質問', id: key, name: key }, request: { method: 'PUT', path: [`/api/${key}`], body: {} }, ...extra,
  });
  const plan = (steps: Step[]): ExecutionPlan => ({
    kind: 'metabase-execution-plan', version: 1, purpose: 'execute', doneLabel: '書き換え', steps, runAfter: { label: '', cards: [] },
  });

  it('参照先が失敗していたら、送らずに失敗として残す', async () => {
    const api = fakeApi({
      'POST /api/segment': () => {
        throw new Error('作れません');
      },
    });
    const log = await runPlan(
      api,
      plan([
        step('segment:1', { request: { method: 'POST', path: ['/api/segment'], body: {} } }),
        step('extra', { request: { method: 'PUT', path: ['/api/segment/', ref('segment:1', 'id')], body: {} } }),
      ]),
      new Map(),
      opts,
    );
    expect(api.calls).toEqual(['POST /api/segment']);
    expect(log.items.map((i) => [i.id, i.ok, i.error])).toEqual([
      ['segment:1', false, '作れません'],
      ['extra', false, 'segment:1 の結果がないので、送れません'],
    ]);
  });

  it('応答に参照する項目がない（null・プロトタイプの項目を含む）、または宛先に使えない値なら、送らない', async () => {
    const api = fakeApi({ 'POST /api/segment': () => ({ id: null, obj: { a: 1 } }) });
    const log = await runPlan(
      api,
      plan([
        step('segment:1', { request: { method: 'POST', path: ['/api/segment'], body: {} } }),
        step('a', { request: { method: 'PUT', path: ['/api/x/', ref('segment:1', 'id')], body: {} } }),
        step('b', { request: { method: 'PUT', path: ['/api/x/', ref('segment:1', 'toString')], body: {} } }),
        step('c', { request: { method: 'PUT', path: ['/api/x/', ref('segment:1', 'obj')], body: {} } }),
        step('d', { request: { method: 'PUT', path: ['/api/x'], body: { v: ref('segment:1', 'missing') as unknown as Json } } }),
      ]),
      new Map(),
      opts,
    );
    expect(api.calls).toEqual(['POST /api/segment']);
    expect(log.items.map((i) => [i.id, i.ok])).toEqual([['segment:1', true], ['a', false], ['b', false], ['c', false], ['d', false]]);
    expect(log.items.find((i) => i.id === 'c')!.error).toContain('宛先に使える値ではない');
  });

  it('一覧にない key では止め、一覧のあとのほうにある（まだ送っていない）key では止めない', () => {
    const keys = new Set(['card:1', 'card:2']);
    const results = new Map<string, StepState>();
    const s = (on: Record<string, string>) => step('card:1', { skipIf: [{ on, message: '{failed} がだめ' }] });
    expect(skipReason(s({ 'card:9': '9' }), results, keys)).toEqual({ message: '9 がだめ' });
    expect(skipReason(s({ 'card:2': '2' }), results, keys)).toBeNull();
    results.set('card:2', { ok: false });
    expect(skipReason(s({ 'card:2': '2' }), results, keys)).toEqual({ message: '2 がだめ' });
    results.set('card:2', { ok: true, result: {} });
    expect(skipReason(s({ 'card:2': '2' }), results, keys)).toBeNull();
  });

  it('質問が依存の順に並んでいなくても、元にする質問を先に送る', () => {
    const p = switchPlan();
    const ordered = buildExecutionPlan(p, NEW_DB).steps.map((s) => s.key);
    const reversed = buildExecutionPlan({ ...p, cards: [...p.cards].reverse() }, NEW_DB).steps.map((s) => s.key);
    const pos = (keys: string[], k: string) => keys.indexOf(k);
    for (const c of p.cards)
      for (const d of c.deps.filter((d) => p.cards.some((x) => x.card.id === d)))
        expect(pos(reversed, `card:${d}`)).toBeLessThan(pos(reversed, `card:${c.card.id}`));
    expect(p.cards.some((c) => c.deps.length > 0)).toBe(true); // 確かめる意味があること
    expect(ordered.length).toBe(reversed.length);
  });
});

describe('$entries：項目名に前の呼び出しの結果を使う（#80）', () => {
  const results = new Map<string, StepState>([['db', { ok: true, result: { id: 500, name: 'x', o: { a: 1 } } }]]);
  it('項目名の参照を埋めてオブジェクトにする（入れ子の参照も埋める）', () => {
    const v = entries([
      [ref('db', 'id'), { data: ref('db', 'name') as unknown as Json }],
      ['1', 'all'],
    ]);
    expect(resolveRefs({ g: v }, results)).toEqual({ g: { '500': { data: 'x' }, '1': 'all' } });
  });
  it('項目名に使えない値や、結果がないときは送らない', () => {
    expect(() => resolveRefs(entries([[ref('db', 'o'), 1]]), results)).toThrow('項目名に使える値ではない');
    const frac = new Map<string, StepState>([['db', { ok: true, result: { id: 1.5 } }]]);
    expect(() => resolveRefs(entries([[ref('db', 'id'), 1]]), frac)).toThrow('項目名に使える値ではない');
    expect(() => resolveRefs(entries([[ref('none', 'id'), 1]]), results)).toThrow('none の結果がないので');
  });
});
