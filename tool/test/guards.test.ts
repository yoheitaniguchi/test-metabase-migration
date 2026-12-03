// 書き込みの前の止める判定（safety-measures.md の S3・S12、F-6）
import { describe, expect, it } from 'vitest';
import { rollback } from '../src/api/executor';
import { makeBackup, parseBackup, sitePlanId, type Backup, type SiteInfo } from '../src/core/backup';
import { buildRollbackPlan, buildSiteExecutionPlan } from '../src/core/execplan';
import { checkSiteIdentity, planIdOf, rerunStop, rollbackSiteStop, sameSite } from '../src/core/guards';
import { sitePlanOf } from '../src/core/sitePlan';
import type { CardBody } from '../src/core/plan';
import { fakeApi } from './fakeApi';

const site1: SiteInfo = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };
const site2: SiteInfo = { name: 'test-site-2', uuid: 'site-uuid-2', url: 'http://localhost:3001' };
const executor = { via: 'session' as const, email: 'admin@example.com' };
const opts = { onProgress: () => {}, shouldStop: () => false };

const body = (db: number) => ({ database_id: db, dataset_query: { database: db, type: 'query', query: {} } }) as unknown as CardBody;
// 質問 10 を旧 2 → 新 5 に向け直す計画。before は書き換える前の定義
const sitePlan = (beforeDb = 2) =>
  sitePlanOf({
    oldDb: { id: 2, name: '旧' },
    newDb: { id: 5, name: '新' },
    plan: {
      cards: [{ card: { id: 10, name: 'Q10' }, before: body(beforeDb), after: body(5), status: 'ready', reasons: [] } as never],
      dashboards: [],
      meta: [],
      permissions: [],
    },
  });
// 実行したあとの記録（書き換えを 1 件送った）
const executed = (b: Backup, items = [{ kind: '質問', id: 10, name: 'Q10', ok: true }]): Backup =>
  parseBackup(JSON.stringify({ ...b, results: { items, runs: [], startedAt: '2026-12-03T01:00:00.000Z', finishedAt: '2026-12-03T01:00:05.000Z' } }));

describe('S3：同じ計画を 2 回送らない', () => {
  it('計画の指紋は、同じ抽出なら同じ。書き換える前の定義が変われば違う。キーの順には左右されない', () => {
    expect(sitePlanId(sitePlan())).toBe(sitePlanId(sitePlan()));
    expect(sitePlanId(sitePlan())).not.toBe(sitePlanId(sitePlan(5)));
    expect(planIdOf({ pairs: [], dashboards: [{ id: 1, name: 'a', before: { b: 1, a: 2 } as never }] })).toBe(
      planIdOf({ pairs: [], dashboards: [{ id: 1, name: 'a', before: { a: 2, b: 1 } as never }] }),
    );
  });

  it('記録に指紋を残し、保存して読み込んでも残る', () => {
    const b = parseBackup(JSON.stringify(makeBackup(sitePlan(), site1, executor, new Date(0))));
    expect(b.planId).toBe(sitePlanId(sitePlan()));
    expect(() => parseBackup(JSON.stringify({ ...b, planId: 1 }))).toThrow('記録の中身が欠けているか');
  });

  it('同じサイトで送った記録があれば、実行計画を作らない', () => {
    const sp = sitePlan();
    const done = executed(makeBackup(sp, site1, executor, new Date(0)));
    expect(rerunStop(sitePlanId(sp), site1, [done])).toContain('2026-12-03T01:00:05.000Z にサイト「test-site-1」で実行済みです');
    expect(() => buildSiteExecutionPlan(sp, { site: site1, records: [done] })).toThrow('同じ抽出のまま実行し直すことはできません');
  });

  it('送る前に止めた記録・別のサイトの記録・作り直した計画・指紋のない記録では止めない', () => {
    const sp = sitePlan();
    const b = makeBackup(sp, site1, executor, new Date(0));
    const id = sitePlanId(sp);
    expect(rerunStop(id, site1, [executed(b, [])])).toBeNull(); // 書き換える前に止めた
    expect(rerunStop(id, site1, [executed({ ...b, results: undefined } as Backup, [])])).toBeNull();
    expect(rerunStop(id, site2, [executed(b)])).toBeNull(); // 別のサイト
    expect(rerunStop(sitePlanId(sitePlan(5)), site1, [executed(b)])).toBeNull(); // 読み直して作り直した
    expect(rerunStop(id, site1, [executed({ ...b, planId: undefined })])).toBeNull(); // 前の形の記録
    expect(buildSiteExecutionPlan(sp, { site: site1, records: [] }).steps.map((s) => s.key)).toEqual(['card:10']);
  });

  it('失敗が混ざった実行も、送ったので止める（元に戻してから作り直す）', () => {
    const sp = sitePlan();
    const b = executed(makeBackup(sp, site1, executor, new Date(0)), [{ kind: '質問', id: 10, name: 'Q10', ok: false }]);
    expect(rerunStop(sitePlanId(sp), site1, [b])).not.toBeNull();
  });
});

describe('S12：別のサイトの記録では元に戻さない', () => {
  const b = executed(makeBackup(sitePlan(), site1, executor, new Date(0)));

  it('site-uuid があれば site-uuid で見分ける（中継を通すと URL では見分けられないことがあるため）', () => {
    expect(sameSite(site1, { ...site1, url: 'http://127.0.0.1:3000/' })).toBe(true);
    expect(sameSite(site1, { ...site1, uuid: 'other' })).toBe(false);
    expect(rollbackSiteStop(b, { ...site2, url: site1.url })).toContain('site-uuid が違います');
    expect(rollbackSiteStop(b, site1)).toBeNull();
  });

  it('site-uuid がない記録（前の形）は URL で見分ける', () => {
    const v1 = { ...b, site: { name: '', uuid: null, url: 'http://localhost:3000' } };
    expect(rollbackSiteStop(v1, site1)).toBeNull();
    expect(rollbackSiteStop(v1, site2)).toContain('URL が違います');
  });

  it('元に戻す計画を作らず、実行器も送らない', async () => {
    expect(() => buildRollbackPlan(b, site2)).toThrow('元に戻しません');
    expect(buildRollbackPlan(b, site1).steps.map((s) => s.key)).toEqual(['card:10']);
    const api = { ...fakeApi({}), siteUuid: async () => 'site-uuid-2' };
    await expect(rollback(api, b, opts)).rejects.toThrow('別の Metabase です');
    expect(api.calls).toEqual([]);
  });
});

describe('F-6：サイトの取り違えを止める', () => {
  it('前の記録と合っていれば止めない', () => {
    expect(checkSiteIdentity(site1, [site1, site2])).toEqual({ stops: [], notes: [] });
    expect(checkSiteIdentity(site1, [])).toEqual({ stops: [], notes: [] });
  });

  it('前の記録で別の名前だった Metabase につないだら止める（サイト定義の URL の入れ違い）', () => {
    const r = checkSiteIdentity({ ...site1, uuid: 'site-uuid-2' }, [site1, site2]);
    expect(r.stops).toEqual([
      'サイト「test-site-1」の前の記録とは別の Metabase です（site-uuid が違います）。サイト定義の URL が正しいか確かめてください',
      'いまつないだ Metabase は、前の記録ではサイト「test-site-2」でした（site-uuid が同じ）。サイト「test-site-1」としてつないでいるので、サイト定義の URL が入れ違っていないか確かめてください',
    ]);
  });

  it('同じ記録が何度あっても、理由は 1 回だけ出す', () => {
    expect(checkSiteIdentity({ ...site1, uuid: 'x' }, [site1, site1]).stops).toHaveLength(1);
  });

  it('site-uuid が取れないときは止めず、確かめるよう知らせる。site-uuid のない記録とは比べない', () => {
    const r = checkSiteIdentity({ ...site1, uuid: null }, [site2]);
    expect(r.stops).toEqual([]);
    expect(r.notes[0]).toContain('site-uuid が取れませんでした');
    expect(checkSiteIdentity(site1, [{ name: 'test-site-2', uuid: null, url: site1.url }])).toEqual({ stops: [], notes: [] });
  });
});
