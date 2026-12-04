import { describe, expect, it } from 'vitest';
import { dashboardsWith, dbAccess, deliveryProblems, judgeDeliveries, missingAccess, switchedPairs, userProblems, type UserCheck } from '../src/core/accessCheck';
import { makeSnapshot, type QueryResult, type SnapshotCard } from '../src/core/queryCheck';
import type { JsonObject } from '../src/core/types';

const SITE = { name: 'test-site-1', uuid: 'u-1', url: 'http://localhost:3000' };
const done: QueryResult = { status: 'completed', rowCount: 1, rowCountExact: true, columns: [], ms: 1 };
const card = (id: number, databaseId: number): SnapshotCard => ({ id, name: `質問 ${id}`, databaseId, result: done });
const snap = (stage: '移行前' | '移行後', cards: SnapshotCard[]) => makeSnapshot(stage, SITE, 'v0.48.5', cards, { concurrency: 1, timeoutMs: 1000 }, false, new Date('2026-12-04T00:00:00Z'));
// 旧1(2)→新1(5)、旧2(3)→新2(6)。質問 4 は付け替えていない
const before = snap('移行前', [card(1, 2), card(2, 2), card(3, 3), card(4, 2)]);
const after = snap('移行後', [card(1, 5), card(2, 5), card(3, 6), card(4, 2)]);

describe('一般ユーザーでの確認（3-5a）', () => {
  it('付け替えた組（旧 → 新）は、前後で同じ質問のデータソースが変わったもの', () => expect(switchedPairs(before, after)).toEqual([{ old: 2, new: 5 }, { old: 3, new: 6 }]));

  it('データの権限は一般ユーザーのデータソースの一覧で読む（出なければ権限なし）', () => {
    expect(dbAccess(5, '新1', { id: 5, native_permissions: 'write' })).toEqual({ id: 5, name: '新1', data: true, native: true });
    expect(dbAccess(5, '新1', { id: 5, native_permissions: 'none' })).toMatchObject({ data: true, native: false });
    expect(dbAccess(5, '新1', null)).toMatchObject({ data: false, native: false });
  });

  it('旧で持っていた権限が新でないものを、付け替え漏れとする（旧でもなかった権限は問わない）', () => {
    const a = (data: boolean, native: boolean) => ({ id: 1, name: 'x', data, native });
    expect(missingAccess(a(true, true), a(false, false))).toEqual(['data', 'native']);
    expect(missingAccess(a(true, true), a(true, false))).toEqual(['native']);
    expect(missingAccess(a(false, false), a(false, false))).toEqual([]);
    expect(missingAccess(a(true, false), a(true, true))).toEqual([]);
  });

  it('確認の対象のダッシュボードは、対象の質問を載せた、アーカイブしていないもの', () => {
    const d = (id: number, cards: number[], archived = false): JsonObject => ({ id, name: `D${id}`, archived, dashcards: cards.map((c) => ({ card_id: c })) });
    expect(dashboardsWith([d(9, [1]), d(3, [99]), d(5, [2, 99]), d(7, [1], true)], new Set([1, 2]))).toEqual([{ id: 5, name: 'D5' }, { id: 9, name: 'D9' }]);
  });

  it('管理者では通って一般ユーザーで通らないものを挙げる', () => {
    const u: UserCheck = {
      user: 'viewer@example.com',
      stopped: false,
      cards: [
        { id: 1, name: 'a', open: 'ok', run: 'ok' },
        { id: 2, name: 'b', open: 'denied', run: 'skipped' },
        { id: 3, name: 'c', open: 'ok', run: 'denied' },
        { id: 4, name: 'd', open: 'ok', run: 'failed', error: 'E' },
        { id: 5, name: 'e', open: 'ok', run: 'skipped' }, // 管理者でも通らなかった（要確認など）
      ],
      dashboards: [{ id: 7, name: 'D', open: 'denied' }, { id: 8, name: 'E', open: 'ok' }],
      databases: [{ old: { id: 2, name: '旧1', data: true, native: true }, new: { id: 5, name: '新1', data: false, native: false }, missing: ['data', 'native'] }],
    };
    expect(userProblems(u)).toEqual([
      '質問 #2 b：開けません（コレクションの権限）',
      '質問 #3 c：実行できません（権限がない）',
      '質問 #4 d：管理者では通り、一般ユーザーではエラー（E）',
      'ダッシュボード #7 D：開けません',
      'データソース「新1」：旧「旧1」で持っていたデータの権限（絞り込み・ドリルスルー・編集）とSQL を書く権限がありません（権限の付け替え漏れ）',
    ]);
  });
});

describe('定期送信・警告の参照先（3-5a）', () => {
  const cards: JsonObject[] = [
    { id: 1, name: '質問 1', database_id: 5 },
    { id: 4, name: '質問 4', database_id: 2 },
    { id: 50, name: '別の質問', database_id: 7 },
  ];
  const names = new Map([[2, '旧1'], [5, '新1'], [7, '新3']]);
  const pulses: JsonObject[] = [
    { id: 10, name: '毎朝の販売', cards: [{ id: 1 }, { id: 4 }] },
    { id: 11, name: '人事', cards: [{ id: 50 }] }, // 確認の対象の質問がない
    { id: 12, name: '止めたもの', archived: true, cards: [{ id: 4 }] },
  ];
  const alerts: JsonObject[] = [{ id: 20, card: { id: 1, name: '質問 1' } }, { id: 21, card: { id: 4, name: '質問 4' } }];
  const d = judgeDeliveries(before, pulses, alerts, cards, (id) => names.get(id));

  it('載っている質問が新を向いているか、旧のままかを見る。対象の質問がないもの・アーカイブしたものは除く', () => {
    expect(d.items.map((i) => [i.kind, i.id, i.cards.map((c) => c.state)])).toEqual([
      ['alert', 20, ['new']],
      ['alert', 21, ['old']],
      ['subscription', 10, ['new', 'old']],
    ]);
    expect(d.items[2]!.cards[1]).toEqual({ id: 4, name: '質問 4', databaseId: 2, databaseName: '旧1', state: 'old' });
  });

  it('旧のままのものを挙げる', () =>
    expect(deliveryProblems(d)).toEqual([
      '警告 #21 「質問 4」の警告：質問 #4 質問 4 が旧のデータソース「旧1」を向いたままです',
      '定期送信 #10 毎朝の販売：質問 #4 質問 4 が旧のデータソース「旧1」を向いたままです',
    ]));
});

describe('#58 のレビュー', () => {
  it('開くときのエラー（403 以外）も、通らないものに挙げる', () => {
    const u: UserCheck = {
      user: 'v',
      stopped: false,
      cards: [{ id: 1, name: 'a', open: 'failed', run: 'skipped', error: '500' }],
      dashboards: [{ id: 7, name: 'D', open: 'failed', error: '404' }],
      databases: [],
    };
    expect(userProblems(u)).toEqual(['質問 #1 a：開くときにエラー（500）', 'ダッシュボード #7 D：開くときにエラー（404）']);
  });

  it('いまの質問の一覧にない（アーカイブした・消した）質問は、新ではなく対象外にする', () => {
    const d = judgeDeliveries(before, [{ id: 10, name: 'P', cards: [{ id: 1 }, { id: 2 }] }], [], [{ id: 2, name: '質問 2', database_id: 5 }], () => undefined);
    expect(d.items[0]!.cards.map((c) => [c.id, c.state])).toEqual([[1, 'other'], [2, 'new']]);
  });
});
