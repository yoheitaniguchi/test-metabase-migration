import type { SiteInfo } from '../src/core/backup';
import { describe, expect, it } from 'vitest';
import {
  compareSnapshots,
  diffColumns,
  makeSnapshot,
  parseSnapshot,
  readCount,
  readQueryResponse,
  snapshotFileName,
  syncState,
  toRunResult,
  type QueryResult,
  type SnapshotCard,
} from '../src/core/queryCheck';

const SITE: SiteInfo = { name: 'test-site-1', uuid: 'u-1', url: 'http://localhost:3000' };
const cols = (...xs: [string, string][]) => xs.map(([name, baseType]) => ({ name, baseType }));
const done = (rowCount: number, columns = cols(['id', 'type/Integer']), rowCountExact = true): QueryResult => ({ status: 'completed', rowCount, rowCountExact, columns, ms: 5 });
const failed = (error = 'ERROR: relation does not exist'): QueryResult => ({ status: 'failed', rowCount: null, rowCountExact: false, columns: null, error, ms: 5 });
const card = (id: number, result: QueryResult, name = `質問 ${id}`): SnapshotCard => ({ id, name, databaseId: 2, result });
const snap = (stage: '移行前' | '移行後', cards: SnapshotCard[], site = SITE) =>
  makeSnapshot(stage, site, 'v0.48.5', cards, { concurrency: 1, timeoutMs: 120000 }, false, new Date('2026-12-04T00:00:00Z'));

describe('readQueryResponse：/api/card/:id/query の応答を読む（v0.48 の実際の形）', () => {
  it('実行できたときは、行数・列の名前・型を持つ。行の中身は持たない', () => {
    const r = readQueryResponse(
      { status: 'completed', row_count: 3, database_id: 2, data: { rows: [[1], [2], [3]], cols: [{ name: 'n', base_type: 'type/Integer', display_name: 'n' }, { name: 't', base_type: 'type/Text' }] } },
      12,
    );
    expect(r).toEqual({ status: 'completed', rowCount: 3, rowCountExact: true, columns: cols(['n', 'type/Integer'], ['t', 'type/Text']), ms: 12, databaseId: 2 });
  });

  it('失敗は HTTP 202 の status: failed で来る。エラー文を 300 文字までにして持つ', () => {
    const r = readQueryResponse({ status: 'failed', error_type: 'invalid-query', error: 'ERROR: relation "nothing_here" does not exist'.padEnd(400, '.'), row_count: 0 }, 3);
    expect(r.status).toBe('failed');
    expect(r.rowCount).toBeNull();
    expect(r.columns).toBeNull();
    expect(r.error).toHaveLength(300);
    expect(readQueryResponse({ status: 'failed', error: 'x', database_id: 5 }, 1).databaseId).toBe(5);
  });

  it('2000 行で切られたら、行数は正確でない（rows_truncated）', () => {
    const r = readQueryResponse({ status: 'completed', row_count: 2000, data: { rows: [], rows_truncated: 2000, cols: [] } }, 1);
    expect(r.rowCountExact).toBe(false);
    expect(r.rowCount).toBe(2000);
  });

  it('rows_truncated が 0・false なら、切られていない', () => {
    expect(readQueryResponse({ status: 'completed', row_count: 5, data: { rows: [], rows_truncated: 0, cols: [] } }, 1).rowCountExact).toBe(true);
    expect(readQueryResponse({ status: 'completed', row_count: 5, data: { rows: [], rows_truncated: false, cols: [] } }, 1).rowCountExact).toBe(true);
  });

  it('件数を数える問い合わせの応答から行数を読む', () => {
    expect(readCount({ status: 'completed', data: { rows: [[2500]] } })).toBe(2500);
    expect(readCount({ status: 'failed', error: 'x' })).toBeNull();
  });

  it('付け替えの記録の形（RunResult）にする。時間切れは error', () => {
    expect(toRunResult(done(4))).toEqual({ status: 'completed', rowCount: 4 });
    expect(toRunResult({ ...failed(), status: 'timeout', error: '120 秒で打ち切りました' })).toEqual({ status: 'error', rowCount: 0, error: '120 秒で打ち切りました' });
  });
});

describe('スナップショット：保存して読み戻す', () => {
  const s = snap('移行前', [card(12, done(3)), card(5, failed())]);

  it('質問の ID 順に並べ、サイト・日時・実行の設定を持つ。行の中身は持たない', () => {
    expect(s.cards.map((c) => c.id)).toEqual([5, 12]);
    expect(s).toMatchObject({ kind: 'metabase-query-snapshot', version: 1, stage: '移行前', site: SITE, takenAt: '2026-12-04T00:00:00.000Z', options: { concurrency: 1, timeoutMs: 120000 }, stopped: false });
    expect(JSON.stringify(s)).not.toContain('rows');
    expect(snapshotFileName(s)).toBe('snapshot-before-test-site-1-2026-12-04T00-00-00-000Z.json');
  });

  it('JSON にして読み戻すと同じになる', () => {
    expect(parseSnapshot(JSON.stringify(s))).toEqual(s);
  });

  it('形が違うものは、どこが違うかを添えて止める', () => {
    expect(() => parseSnapshot('{')).toThrow('JSON として読めません');
    expect(() => parseSnapshot(JSON.stringify({ ...s, kind: 'metabase-backup' }))).toThrow('kind');
    expect(() => parseSnapshot(JSON.stringify({ ...s, version: 2 }))).toThrow('version 2');
    expect(() => parseSnapshot(JSON.stringify({ ...s, stage: 'before' }))).toThrow('stage');
    const res = (result: object) => JSON.stringify({ ...s, cards: [{ id: 1, name: 'x', result }] });
    expect(() => parseSnapshot(res({ status: 'ok' }))).toThrow('cards[0].result.status');
    // 行数が正確かが無いと、比べるときに行数の差を見逃すので止める
    expect(() => parseSnapshot(res({ status: 'completed', rowCount: 1, columns: [] }))).toThrow('cards[0].result.rowCountExact');
    expect(() => parseSnapshot(res({ status: 'completed', rowCountExact: true, columns: [] }))).toThrow('cards[0].result.rowCount');
    expect(() => parseSnapshot(res({ status: 'completed', rowCount: 1, rowCountExact: true }))).toThrow('cards[0].result.columns');
    expect(() => parseSnapshot(res({ status: 'completed', rowCount: 1, rowCountExact: true, columns: [null] }))).toThrow('cards[0].result.columns[0]');
    expect(() => parseSnapshot(res({ status: 'completed', rowCount: 1, rowCountExact: true, columns: [{ name: 'id' }] }))).toThrow('cards[0].result.columns[0]');
    expect(() => parseSnapshot(JSON.stringify({ ...s, takenAt: 5 }))).toThrow('takenAt');
    expect(() => parseSnapshot(JSON.stringify({ ...s, stopped: 'no' }))).toThrow('stopped');
    expect(() => parseSnapshot(JSON.stringify({ ...s, site: { ...SITE, uuid: 1 } }))).toThrow('site');
  });
});

describe('syncState：新データソースの同期が済んでいるか', () => {
  it('データソースと有効なテーブルがすべて complete なら済んでいる', () => {
    expect(syncState({ name: '新1', initial_sync_status: 'complete', tables: [{ name: 'orders', schema: 'public', initial_sync_status: 'complete' }, { name: 'old', active: false, initial_sync_status: 'incomplete' }] })).toEqual({ ready: true, waiting: [] });
  });

  it('同期中のものがあれば、どれかを挙げて済んでいないとする', () => {
    expect(syncState({ name: '新1', initial_sync_status: 'incomplete', tables: [{ name: 'orders', schema: 'public', initial_sync_status: 'incomplete' }, { name: 'x' }] })).toEqual({
      ready: false,
      waiting: ['データソース「新1」（incomplete）', 'テーブル「新1/public.orders」（incomplete）', 'テーブル「新1/x」（状態なし）'],
    });
  });

  it('テーブルの一覧が応答にないときは、確かめられないので済んでいないとする', () => {
    expect(syncState({ name: '新1', initial_sync_status: 'complete' })).toEqual({ ready: false, waiting: ['データソース「新1」のテーブルの一覧（応答にない）'] });
  });
});

describe('diffColumns：列の違い', () => {
  const a = cols(['id', 'type/Integer'], ['name', 'type/Text'], ['amount', 'type/Decimal']);

  it('同じなら null', () => expect(diffColumns(a, [...a])).toBeNull());

  it('増えた列・減った列・型の違いを挙げる', () => {
    expect(diffColumns(a, cols(['id', 'type/BigInteger'], ['name', 'type/Text'], ['total', 'type/Decimal']))).toEqual({
      added: ['total'],
      removed: ['amount'],
      typeChanged: [{ name: 'id', before: 'type/Integer', after: 'type/BigInteger' }],
      reordered: false,
    });
  });

  describe('同じ名前の列が複数ある質問（JOIN した SQL など）', () => {
    const dup = cols(['id', 'type/Integer'], ['id', 'type/Text']);

    it('まったく同じなら違いなし', () => expect(diffColumns(dup, cols(['id', 'type/Integer'], ['id', 'type/Text']))).toBeNull());

    it('同じ名前の列が減れば、減った列として挙げる', () => {
      expect(diffColumns(cols(['id', 'type/Integer'], ['id', 'type/Integer']), cols(['id', 'type/Integer']))).toEqual({ added: [], removed: ['id (2)'], typeChanged: [], reordered: false });
    });

    it('何番目の列の型が変わったかを挙げる', () => {
      expect(diffColumns(dup, cols(['id', 'type/Integer'], ['id', 'type/Integer']))).toEqual({ added: [], removed: [], typeChanged: [{ name: 'id (2)', before: 'type/Text', after: 'type/Integer' }], reordered: false });
    });
  });

  it('同じ列で並びだけが違えば、並びの違いとする', () => {
    expect(diffColumns(a, [a[1]!, a[0]!, a[2]!])).toEqual({ added: [], removed: [], typeChanged: [], reordered: true });
  });
});

describe('compareSnapshots：移行前と移行後を比べて区分する', () => {
  const before = snap('移行前', [
    card(1, done(10)),
    card(2, done(10)),
    card(3, done(10, cols(['id', 'type/Integer'], ['pref', 'type/Text']))),
    card(4, done(10)),
    card(5, failed()),
    card(6, failed()),
    card(7, done(10)),
    card(8, done(2000, undefined, false)),
    card(9, done(2000, undefined, false)),
  ]);
  const after = snap('移行後', [
    card(1, done(10)),
    card(2, done(12)),
    card(3, done(9, cols(['id', 'type/BigInteger']))),
    card(4, { ...failed('timeout'), status: 'timeout' }),
    card(5, failed()),
    card(6, done(1)),
    card(8, done(1500)),
    card(9, done(2600)),
    card(10, done(1)),
  ]);
  const r = compareSnapshots(before, after);
  const of = (id: number) => r.cards.find((c) => c.id === id)!;

  it('同じなら same', () => expect(of(1).kinds).toEqual(['same']));

  it('行数の差を出す', () => {
    expect(of(2).kinds).toEqual(['rows']);
    expect(of(2).rows).toEqual({ before: 10, after: 12, diff: 2, exact: true });
  });

  it('行数と列の両方が違えば、両方の区分を付ける', () => {
    expect(of(3).kinds).toEqual(['rows', 'columns']);
    expect(of(3).columns).toEqual({ added: [], removed: ['pref'], typeChanged: [{ name: 'id', before: 'type/Integer', after: 'type/BigInteger' }], reordered: false });
  });

  it('前は通って後でエラー・時間切れは broke。両方エラーは both-failed（3-4 で「要確認」と分ける）。前がエラーで後は通れば fixed', () => {
    expect(of(4).kinds).toEqual(['broke']);
    expect(of(5).kinds).toEqual(['both-failed']);
    expect(of(6).kinds).toEqual(['fixed']);
  });

  it('片方にしかない質問は not-run', () => {
    expect(of(7).kinds).toEqual(['not-run']);
    expect(of(7).after).toBeNull();
    expect(of(10).kinds).toEqual(['not-run']);
  });

  it('正確でない行数（少なくとも 2000 行）は、正確な側がそれより少ないときだけ違いにする', () => {
    expect(of(8).kinds).toEqual(['rows']);
    expect(of(8).rows).toEqual({ before: 2000, after: 1500, diff: -500, exact: false });
    expect(of(9).kinds).toEqual(['same']);
  });

  it('行数の比べ方の残りの場合：前が正確で後が「少なくとも」なら、前の方が少ないときだけ違い。両方「少なくとも」なら比べない', () => {
    const cmp = (a: QueryResult, b: QueryResult) => compareSnapshots(snap('移行前', [card(1, a)]), snap('移行後', [card(1, b)])).cards[0]!;
    expect(cmp(done(1500), done(2000, undefined, false)).rows).toEqual({ before: 1500, after: 2000, diff: 500, exact: false });
    expect(cmp(done(2500), done(2000, undefined, false)).kinds).toEqual(['same']);
    expect(cmp(done(2000, undefined, false), done(2000, undefined, false)).kinds).toEqual(['same']);
  });

  it('区分ごとの件数', () => {
    expect(r.counts).toEqual({ same: 2, rows: 3, columns: 1, broke: 1, 'both-failed': 1, fixed: 1, 'not-run': 2 });
    expect(r.cards.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('移行前・移行後の取り違えと、別のサイトのスナップショットは止める', () => {
    expect(() => compareSnapshots(after, before)).toThrow('移行前のスナップショットと移行後のスナップショット');
    expect(() => compareSnapshots(before, snap('移行後', [], { name: 'test-site-2', uuid: 'u-2', url: 'http://localhost:3001' }))).toThrow('サイトが違います');
    // サイト名が違っても、同じ Metabase（uuid が同じ）なら比べる
    expect(() => compareSnapshots(before, snap('移行後', [], { ...SITE, name: '別名' }))).not.toThrow();
    // uuid がなく URL も空なら、同じサイトとはみなさない（guards.ts の sameSite と同じ基準）
    const noId = { name: 'x', uuid: null, url: '' };
    expect(() => compareSnapshots(snap('移行前', [], noId), snap('移行後', [], noId))).toThrow('サイトが違います');
  });
});
