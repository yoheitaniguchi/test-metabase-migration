import { describe, expect, it } from 'vitest';
import { cardsNow, checkFile, checkFileName, databasesNow, detailText, problemCount, resultSummary, rowsText, snapshotProblem, sortChecks, timeoutSeconds, userCredentials } from '../src/app/checkModel';
import type { SiteInfo } from '../src/core/backup';
import type { JsonObject } from '../src/core/types';
import { compareSnapshots, makeSnapshot, type QueryResult, type SnapshotCard } from '../src/core/queryCheck';

const SITE: SiteInfo = { name: 'test-site-1', uuid: 'u-1', url: 'http://localhost:3000' };
const done = (rowCount: number, rowCountExact = true, columns = [{ name: 'id', baseType: 'type/Integer' }]): QueryResult => ({ status: 'completed', rowCount, rowCountExact, columns, ms: 1 });
const failed = (error: string): QueryResult => ({ status: 'failed', rowCount: null, rowCountExact: false, columns: null, error, ms: 1 });
const card = (id: number, result: QueryResult): SnapshotCard => ({ id, name: `質問 ${id}`, databaseId: 2, result });
const snap = (stage: '移行前' | '移行後', cards: SnapshotCard[], site = SITE, stopped = false) =>
  makeSnapshot(stage, site, 'v0.48.5', cards, { concurrency: 1, timeoutMs: 120000 }, stopped, new Date('2026-12-04T00:00:00Z'));

const before = snap('移行前', [card(1, done(5)), card(2, done(5)), card(3, failed('E1')), card(4, done(5)), card(5, done(2000, false)), card(6, failed('E0'))]);
const after = snap('移行後', [card(1, done(5)), card(2, done(7)), card(3, failed('E2')), card(4, failed('relation "orders" does not exist')), card(5, done(2000, false)), card(6, done(3))]);
const report = compareSnapshots(before, after);

describe('読み込んだスナップショットで確認してよいか（F-6）', () => {
  it('同じサイトの移行前のものなら確認する', () => expect(snapshotProblem(before, SITE)).toBeNull());

  it('別のサイト（別の Metabase）のものなら確認しない', () => {
    expect(snapshotProblem(snap('移行前', [], { name: 'test-site-2', uuid: 'u-2', url: 'http://localhost:3001' }), SITE)).toContain('別の Metabase なので、確認しません');
  });

  it('サイト定義の名前が違っても、同じ Metabase（site-uuid が同じ）なら確認する', () => {
    expect(snapshotProblem(snap('移行前', [], { ...SITE, name: '別名' }), SITE)).toBeNull();
  });

  it('移行後のスナップショットは、移行前のものとして使わない', () => {
    expect(snapshotProblem(after, SITE)).toContain('移行後のスナップショット');
  });
});

describe('結果の一覧', () => {
  it('差があるものを上に並べる（移行後にエラー → 行数 → 移行後に通った → 前も後もエラー → 違いなし）', () => {
    expect(sortChecks(report.cards).map((c) => c.id)).toEqual([4, 2, 6, 3, 1, 5]);
  });

  it('違いがあった質問の数（前も後もエラーは 3-4 で分けるので数えない）', () => {
    expect(problemCount(report)).toBe(2);
  });

  it('行数の出し方：エラー・時間切れ・2000 行以上', () => {
    expect(rowsText(done(5))).toBe('5');
    expect(rowsText(done(2000, false))).toBe('2000 以上');
    expect(rowsText(failed('x'))).toBe('エラー');
    expect(rowsText({ ...failed('x'), status: 'timeout' })).toBe('時間切れ');
    expect(rowsText(null)).toBe('—');
  });

  it('質問ごとの違いの説明', () => {
    const of = (id: number) => detailText(report.cards.find((c) => c.id === id)!);
    expect(of(2)).toBe('行数 5 → 7（+2）');
    expect(of(4)).toBe('移行後：relation "orders" does not exist');
    expect(of(3)).toBe('移行前：E1／移行後：E2');
    expect(of(6)).toBe('移行前：E0');
    expect(of(5)).toBe('2000 行以上（行数は未確定）');
    expect(of(1)).toBe('');
    const cols = compareSnapshots(
      snap('移行前', [card(1, done(1, true, [{ name: 'id', baseType: 'type/Integer' }, { name: 'pref', baseType: 'type/Text' }]))]),
      snap('移行後', [card(1, done(1, true, [{ name: 'id', baseType: 'type/BigInteger' }, { name: 'city', baseType: 'type/Text' }]))]),
    ).cards[0]!;
    expect(detailText(cols)).toBe('増えた列：city／減った列：pref／型：id type/Integer → type/BigInteger');
  });

  it('途中で止めて移行後に実行していない質問', () => {
    const r = compareSnapshots(before, snap('移行後', [card(1, done(5))], SITE, true));
    expect(detailText(r.cards.find((c) => c.id === 2)!)).toBe('移行後に実行していない（途中で止めた）');
  });
});

describe('同期を確かめるデータソース', () => {
  it('スナップショットの質問が、いま使っているデータソース（付け替えたあとは新）', () => {
    const cards = [
      { id: 1, database_id: 5 },
      { id: 2, database_id: 6 },
      { id: 3, database_id: 5 },
      { id: 99, database_id: 7 }, // スナップショットにない質問
    ];
    // 4〜6 はいまの一覧にない（消した質問など）ので、スナップショットのデータソース（2）のまま
    expect(databasesNow(before, cards)).toEqual([2, 5, 6]);
    expect(databasesNow(before, [...cards, ...[4, 5, 6].map((id) => ({ id, database_id: 5 }))])).toEqual([5, 6]);
  });

  it('移行後に実行する質問は、いまのデータソースにする（いまの一覧にないものは、スナップショットのまま）', () => {
    const now = cardsNow(before, [{ id: 1, database_id: 5 }, { id: 2, database_id: 6 }]);
    expect(now.slice(0, 3)).toEqual([{ id: 1, name: '質問 1', databaseId: 5 }, { id: 2, name: '質問 2', databaseId: 6 }, { id: 3, name: '質問 3', databaseId: 2 }]);
  });
});

describe('結果のファイル', () => {
  it('比べた結果（差があるものを上に）と移行後のスナップショットを入れる', () => {
    const f = checkFile(report, after, new Date('2026-12-04T01:00:00Z'));
    expect(f).toMatchObject({ kind: 'metabase-post-migration-check', version: 1, checkedAt: '2026-12-04T01:00:00.000Z', after });
    expect(f.report.cards.map((c) => c.id)).toEqual([4, 2, 6, 3, 1, 5]);
    expect(f.report.counts).toEqual(report.counts);
    expect(checkFileName('test-site-1', '20261204-1000')).toBe('check-test-site-1-20261204-1000.json');
  });
});

describe('結果の知らせ（#56 のレビュー）', () => {
  const same = snap('移行後', before.cards);

  it('違いがあれば、その件数', () => expect(resultSummary(report, before, after)).toEqual({ tone: 'bad', text: '2 件の質問で、移行前と違いがあります。上から順に確かめてください。' }));

  it('全件を比べて違いがなければ「違いなし」', () => expect(resultSummary(compareSnapshots(before, same), before, same).tone).toBe('ok'));

  it('移行後を途中で止めて片方だけの質問があれば、「違いなし」と言い切らない', () => {
    const part = snap('移行後', before.cards.slice(0, 2), SITE, true);
    expect(resultSummary(compareSnapshots(before, part), before, part)).toEqual({ tone: 'warn', text: expect.stringContaining('片方でしか実行していない質問が 4 件') });
  });

  it('移行前のスナップショットを途中で止めていれば、片方だけがなくても「違いなし」と言い切らない', () => {
    const b = snap('移行前', before.cards.slice(0, 2), SITE, true);
    const a = snap('移行後', before.cards.slice(0, 2));
    expect(resultSummary(compareSnapshots(b, a), b, a)).toEqual({ tone: 'warn', text: expect.stringContaining('途中で止めたスナップショット') });
  });
});

describe('1 件ごとの待ち時間の入力（#56 のレビュー）', () => {
  it('10〜600 秒に収め、数でなければ既定の 120 秒', () => {
    expect(timeoutSeconds('30')).toBe(30);
    expect(timeoutSeconds('3')).toBe(10);
    expect(timeoutSeconds('9999')).toBe(600);
    expect(timeoutSeconds('45.6')).toBe(46);
    expect(timeoutSeconds('')).toBe(120);
    expect(timeoutSeconds('abc')).toBe(120);
  });
});

describe('パラメータ付き・要確認・参照先の出し方（3-4、#48）', () => {
  const params = { source: 'default' as const, values: [{ name: 'q', value: '3', from: 'default' as const }], request: [] };
  const review: QueryResult = { status: 'needs-review', rowCount: null, rowCountExact: false, columns: null, error: '変数の値が決まらないので実行していません：「q」', ms: 0 };
  const b = snap('移行前', [{ ...card(1, done(5)), params }, card(2, review), { ...card(3, done(5)), refs: [{ id: 9, name: '参照先', databaseId: 2, databaseName: '旧1' }] }]);

  it('移行後も同じ値で実行し、要確認だった質問は実行しない。参照先は、いまの参照先とデータソースにする', () => {
    const now: JsonObject[] = [
      { id: 1, database_id: 5 },
      { id: 2, database_id: 5 },
      { id: 3, database_id: 5, dataset_query: { type: 'native', native: { query: 'SELECT * FROM {{#9}}', 'template-tags': { '#9': { type: 'card', 'card-id': 9 } } } } },
      { id: 9, name: '参照先', database_id: 2 },
    ];
    expect(cardsNow(b, now, (id) => ({ 2: '旧1', 5: '新1' })[id])).toEqual([
      { id: 1, name: '質問 1', databaseId: 5, params },
      { id: 2, name: '質問 2', databaseId: 5, needsReview: review.error },
      { id: 3, name: '質問 3', databaseId: 5, refs: [{ id: 9, name: '参照先', databaseId: 2, databaseName: '旧1' }] },
    ]);
  });

  it('一覧の説明：どの値で実行したか、要確認の理由、エラーの参照先と原因', () => {
    const a = snap('移行後', [
      { ...card(1, done(5)), params },
      card(2, review),
      { ...card(3, failed('参照された質問#9は見つかりませんでした。')), databaseId: 5, refs: [{ id: 9, name: '参照先', databaseId: 2, databaseName: '旧1' }] },
    ]);
    const r = compareSnapshots(b, a);
    const of = (id: number) => detailText(r.cards.find((c) => c.id === id)!);
    expect(of(1)).toBe('既定値で実行（q=3）');
    expect(of(2)).toBe('変数の値が決まらないので実行していません：「q」');
    expect(of(3)).toBe('参照先の質問が、付け替えの対象外のデータソースを向いています／移行後：参照された質問#9は見つかりませんでした。／参照先：#9 参照先（旧1）');
    expect(rowsText(review)).toBe('要確認');
    expect(sortChecks(r.cards).map((c) => c.id)).toEqual([3, 2, 1]);
    expect(resultSummary(compareSnapshots(b, snap('移行後', [{ ...card(1, done(5)), params }, card(2, review), card(3, done(5))])), b, a)).toEqual({
      tone: 'warn',
      text: expect.stringContaining('要確認）が 1 件'),
    });
  });
});

describe('一般ユーザーのメールアドレスとパスワード（#58 のレビュー）', () => {
  it('両方なければ確かめない。片方だけなら黙って飛ばさずに止める', () => {
    expect(userCredentials('', '')).toBeNull();
    expect(userCredentials('viewer@example.com', 'p')).toEqual({ email: 'viewer@example.com', password: 'p' });
    expect(() => userCredentials('viewer@example.com', '')).toThrow('パスワードを入れてください');
    expect(() => userCredentials('', 'p')).toThrow('メールアドレスを入れてください');
  });
});
