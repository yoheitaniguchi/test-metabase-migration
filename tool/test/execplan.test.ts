// 実行計画（呼び出しの一覧）の形と、実行器がそれをそのとおりに送ることの確認。
// 計画は JSON にして保存・受け渡しできる（Python スクリプトの出力も、段階 3 でこれを元にする）

import { describe, expect, it } from 'vitest';
import { execute, rollback, runPlan } from '../src/api/executor';
import { makeBackup, parseBackup, type MigrationPlan } from '../src/core/backup';
import { buildExecutionPlan, buildRollbackPlan, counts, type ExecutionPlan } from '../src/core/execplan';
import { emptyOverrides } from '../src/core/mapping';
import { buildSwitchPlan } from '../src/core/switchPlan';
import type { Card, Dashboard, DatabaseMetadata, JsonObject, LegacyItems, PermissionGraph, PermissionGroup } from '../src/core/types';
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
    expect(sent.map((s) => s.path)).toEqual(ep.steps.filter((s) => s.request).map((s) => `${s.request!.method} ${s.request!.path.join('')}`));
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
});

describe('元に戻す計画', () => {
  const plan = switchPlan();
  const backupWith = async () => {
    const log = await execute(okApi(), plan, NEW_DB, new Map(), opts);
    return parseBackup(JSON.stringify({ ...makeBackup(plan, 'http://mb.example.com', { id: 2, name: 'a' }, { id: NEW_DB, name: 'b' }, new Date(0)), results: log }));
  };

  it('質問 → ダッシュボード → メタデータ → 作ったものを外す → 権限 の順', async () => {
    const rp: ExecutionPlan = buildRollbackPlan(await backupWith());
    expect(JSON.parse(JSON.stringify(rp))).toEqual(rp);
    const phases = [...new Set(rp.steps.map((s) => s.phase))];
    expect(phases).toEqual(['質問', 'ダッシュボード', '列とテーブルのメタデータ', 'セグメントとメトリック', 'データの権限']);
    expect(rp.steps.find((s) => s.phase === 'セグメントとメトリック')!.request!.method).toBe('DELETE');
  });

  it('戻せなかった質問があれば、作ったセグメントは外さない', async () => {
    const b = await backupWith();
    const api = okApi(/\/api\/card\/900$/);
    const log = await rollback(api, b, opts);
    expect(api.calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    const seg = log.items.find((i) => i.kind === 'セグメント')!;
    expect(seg.ok).toBe(false);
    expect(seg.error).toContain('外しませんでした');
  });

  it('質問を送れなかったら、それを載せたダッシュボードも送らない', async () => {
    const api = okApi(/\/api\/card\/900$/);
    const log = await execute(api, switchPlan(), NEW_DB, new Map(), opts);
    expect(api.calls).not.toContain('PUT /api/dashboard/77');
    expect(log.items.find((i) => i.id === 77)?.error).toBe('載せている質問 900 を書き換えられなかったので、送りませんでした（フィルターが食い違わないように）');
  });

  it('みな戻せたら外し、記録の前の実行結果と比べる', async () => {
    const b = await backupWith();
    const api = okApi();
    const log = await rollback(api, b, opts);
    expect(api.calls).toContain('DELETE /api/segment/500?revision_message=%E4%BB%98%E3%81%91%E6%9B%BF%E3%81%88%E3%82%92%E5%85%83%E3%81%AB%E6%88%BB%E3%81%97%E3%81%9F');
    expect(log.items.find((i) => i.kind === 'セグメント')).toEqual({ kind: 'セグメント', id: 500, name: '大口の注文（アーカイブしました）', ok: true });
    expect(log.items.every((i) => i.ok)).toBe(true);
  });
});
