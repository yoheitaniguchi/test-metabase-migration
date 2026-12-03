// 書き換える前の記録と実行記録の形（F-8）：旧新の組を複数持つ、サイトと実行者を残す、前の形を読む

import { describe, expect, it } from 'vitest';
import { executorOf, siteInfo } from '../src/api/site';
import { rollback } from '../src/api/executor';
import type { Metabase } from '../src/api/metabase';
import { backupCards, makeBackup, parseBackup, type PairPlan } from '../src/core/backup';
import { buildRollbackPlan } from '../src/core/execplan';
import type { SitePlan } from '../src/core/sitePlan';
import type { CardPlan, DashboardPlan, MetaChange, PermissionChange } from '../src/core/plan';
import type { JsonObject } from '../src/core/types';
import { fakeApi } from './fakeApi';

const site = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };
const executor = { via: 'session' as const, email: 'admin@example.com' };

const cardPlan = (id: number, db: number) =>
  ({ card: { id, name: `Q${id}` }, before: { dataset_query: { database: db }, visualization_settings: {} } }) as unknown as CardPlan;
const dashPlan = (id: number, note: string) =>
  ({ dashboard: { id, name: `D${id}` }, before: { dashcards: [], note } }) as unknown as DashboardPlan;
const meta = (id: number): MetaChange => ({ kind: 'field', newId: id, label: `列 ${id}`, before: { description: null }, after: { description: 'x' } });
const perm = (groupId: string): PermissionChange => ({
  groupId, groupName: `G${groupId}`, before: null, after: { data: { schemas: 'all' } }, restore: { data: { native: 'none', schemas: 'none' } },
});

// 販売（旧 2 → 新 5）と在庫（旧 3 → 新 6）。ダッシュボード 9 は両方の組の質問を載せていて、サイトで 1 つ
const pairList: PairPlan[] = [
  {
    oldDb: { id: 2, name: '旧1（販売）' }, newDb: { id: 5, name: '新1（販売）' },
    plan: { cards: [cardPlan(10, 2)], dashboards: [], meta: [meta(100)], permissions: [perm('3')] },
  },
  {
    oldDb: { id: 3, name: '旧2（在庫）' }, newDb: { id: 6, name: '新2（在庫）' },
    plan: { cards: [cardPlan(20, 3)], dashboards: [], meta: [meta(200)], permissions: [perm('3')] },
  },
];
const pairs: SitePlan = { pairs: pairList, dashboards: [dashPlan(9, '全部の組を合わせたもの')], stops: [] };

describe('記録の形（version 2）', () => {
  it('旧新の組を複数持ち、サイトと実行者を残す。JSON にして読み戻せる', () => {
    const b = makeBackup(pairs, site, executor, new Date(0));
    const back = parseBackup(JSON.stringify(b));
    expect(back).toEqual(b);
    expect(back.version).toBe(2);
    expect(back.site).toEqual(site);
    expect(back.executor).toEqual(executor);
    expect(back.pairs.map((p) => [p.oldDb.id, p.newDb.id, p.cards.map((c) => c.id)])).toEqual([
      [2, 5, [10]],
      [3, 6, [20]],
    ]);
    expect(backupCards(back).map((c) => c.id)).toEqual([10, 20]);
  });

  it('ダッシュボードはサイトで 1 回だけ持つ（組をまたいで載せていても 1 つ）', () => {
    const b = makeBackup(pairs, site, executor, new Date(0));
    expect(b.dashboards).toEqual([{ id: 9, name: 'D9', before: { dashcards: [], note: '全部の組を合わせたもの' } }]);
  });

  it('元に戻すときは、全部の組を戻す。権限は 1 回でまとめて送る', () => {
    const rp = buildRollbackPlan(makeBackup(pairs, site, executor, new Date(0)), site);
    expect(rp.steps.map((s) => s.key)).toEqual(['card:10', 'card:20', 'dashboard:9', 'field:100', 'field:200', 'permissions:graph', 'permissions']);
    const body = rp.steps.at(-1)!.request!.body as JsonObject;
    expect(body['groups']).toEqual({ '3': { '5': { data: { native: 'none', schemas: 'none' } }, '6': { data: { native: 'none', schemas: 'none' } } } });
    expect(rp.steps.at(-1)!.item!.name).toBe('1 グループ');
  });

  it('実行記録には、始めた時刻と終えた時刻が入る', async () => {
    const b = makeBackup(pairs, site, executor, new Date(0));
    const log = await rollback(fakeApi({ 'GET /api/permissions/graph': () => ({ revision: 1 }), '(PUT) /.*': () => ({}) }), b, {
      onProgress: () => {},
      shouldStop: () => false,
    });
    expect(log.items.every((i) => i.ok)).toBe(true);
    expect(Date.parse(log.startedAt!)).not.toBeNaN();
    expect(Date.parse(log.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(log.startedAt!));
  });

  it('欠けたものは受け付けない', () => {
    const b = JSON.parse(JSON.stringify(makeBackup(pairs, site, executor, new Date(0)))) as Record<string, unknown>;
    const bad = (x: Record<string, unknown>) => () => parseBackup(JSON.stringify({ ...b, ...x }));
    expect(bad({ site: null })).toThrow('記録の中身が欠けているか');
    expect(bad({ site: { name: 'a', url: 'b' } })).toThrow(); // uuid がない
    expect(bad({ executor: { via: 'session' } })).toThrow(); // メールアドレスがない
    expect(bad({ pairs: [] })).toThrow();
    expect(bad({ pairs: [{ oldDb: { id: 2, name: 'a' }, cards: [], meta: [], permissions: [] }] })).toThrow();
  });

  it('API キーでつないだときは、実行者としてキーの名前を残す', () => {
    const b = makeBackup(pairs, site, { via: 'api-key', label: '移行用のキー' }, new Date(0));
    expect(parseBackup(JSON.stringify(b)).executor).toEqual({ via: 'api-key', label: '移行用のキー' });
  });
});

describe('前の形の記録', () => {
  const v1 = {
    kind: 'metabase-source-switch-backup',
    version: 1,
    createdAt: '2026-12-01T00:00:00Z',
    metabaseUrl: 'http://localhost:3000',
    oldDb: { id: 2, name: '旧' },
    newDb: { id: 3, name: '新' },
    cards: [{ id: 10, name: 'Q10', before: { dataset_query: { database: 2 }, visualization_settings: {} } }],
    dashboards: [],
    meta: [],
    permissions: [{ groupId: '3', groupName: 'G3', before: { data: { schemas: 'none' } } }],
    results: { items: [], runs: [], created: [{ kind: 'segment', id: 30, name: 'S' }] },
  };

  it('version 1 は組 1 つの形に直して読み、サイトの名前・site-uuid と実行者は分からないと残す', () => {
    const b = parseBackup(JSON.stringify(v1));
    expect(b.version).toBe(2);
    expect(b.upgradedFrom).toBe(1);
    expect(b.site).toEqual({ name: '', uuid: null, url: 'http://localhost:3000' });
    expect(b.executor).toEqual({ via: 'unknown' });
    expect(b.pairs).toEqual([{ oldDb: v1.oldDb, newDb: v1.newDb, cards: v1.cards, meta: [], permissions: v1.permissions }]);
    // 元に戻す呼び出しも、前と同じものになる
    expect(buildRollbackPlan(b, b.site).steps.map((s) => s.key)).toEqual(['card:10', 'archive:segment:30', 'permissions:graph', 'permissions']);
  });

  it('知らない版の記録は、読めないとはっきり出す', () => {
    expect(() => parseBackup(JSON.stringify({ ...v1, version: 3 }))).toThrow('この記録の形（version 3）は、このツールでは読めません');
    expect(() => parseBackup(JSON.stringify({ ...v1, kind: 'other' }))).toThrow('この画面で保存した「書き換える前の記録」ではありません');
  });
});

describe('サイトと実行者の読み取り', () => {
  const user = { id: 1, email: 'admin@example.com', common_name: '管理者', is_superuser: true };

  it('ログインしてつないだときは、管理者のメールアドレス（R3）', async () => {
    const mb = { auth: { kind: 'session', id: 's' }, currentUser: async () => user } as unknown as Metabase;
    expect(await executorOf(mb)).toEqual({ via: 'session', email: 'admin@example.com' });
  });

  it('API キーでつないだときは、キーの名前（R5）', async () => {
    const mb = { auth: { kind: 'api-key', key: 'k' }, currentUser: async () => ({ ...user, common_name: '移行用のキー' }) } as unknown as Metabase;
    expect(await executorOf(mb)).toEqual({ via: 'api-key', label: '移行用のキー' });
  });

  it('サイトは、サイト定義の名前と site-uuid と URL', async () => {
    const mb = { url: 'http://localhost:3000', siteUuid: async () => 'site-uuid-1' } as unknown as Metabase;
    expect(await siteInfo(mb, 'test-site-1')).toEqual(site);
    const noUuid = { url: 'http://localhost:3000', siteUuid: async () => '' } as unknown as Metabase;
    expect((await siteInfo(noUuid, 'test-site-1')).uuid).toBeNull();
  });
});
