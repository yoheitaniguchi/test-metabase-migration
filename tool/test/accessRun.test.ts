import { describe, expect, it } from 'vitest';
import { checkAsUser, checkDeliveries } from '../src/api/accessRun';
import { MetabaseError } from '../src/api/metabase';
import { makeSnapshot, type QueryResult, type SnapshotCard } from '../src/core/queryCheck';
import type { JsonObject } from '../src/core/types';

const SITE = { name: 'test-site-1', uuid: 'u-1', url: 'http://localhost:3000' };
const done: QueryResult = { status: 'completed', rowCount: 1, rowCountExact: true, columns: [], ms: 1 };
const review: QueryResult = { status: 'needs-review', rowCount: null, rowCountExact: false, columns: null, error: 'x', ms: 0 };
const card = (id: number, databaseId: number, result = done): SnapshotCard => ({ id, name: `質問 ${id}`, databaseId, result });
const snap = (stage: '移行前' | '移行後', cards: SnapshotCard[]) => makeSnapshot(stage, SITE, 'v0.48.5', cards, { concurrency: 1, timeoutMs: 1000 }, false, new Date('2026-12-04T00:00:00Z'));
const before = snap('移行前', [card(1, 2), card(2, 2), card(3, 2, review)]);
const after = snap('移行後', [card(1, 5), card(2, 5), card(3, 5, review)]);
const opts = { shouldStop: () => false, onProgress: () => {} };
const denied = (): never => {
  throw new MetabaseError('権限がありません', 403);
};

// 偽の一般ユーザー。GET と質問の実行の応答を決め、呼ばれたものを記録する
function fakeUser(get: Record<string, JsonObject | (() => never)>, run: Record<number, JsonObject | (() => never)>) {
  const calls: string[] = [];
  const answer = (v: JsonObject | (() => never) | undefined) => (typeof v === 'function' ? v() : (v ?? {}));
  return {
    calls,
    api: {
      get: async <T,>(path: string) => {
        calls.push(`GET ${path}`);
        return answer(get[path]) as T;
      },
      withTimeout: () => ({
        post: async <T,>(path: string) => {
          calls.push(`POST ${path}`);
          return answer(run[Number(path.split('/')[3])]) as T;
        },
      }),
    },
  };
}

describe('checkAsUser：一般ユーザーで開いて実行する', () => {
  const dashboards: JsonObject[] = [{ id: 9, name: 'D', dashcards: [{ card_id: 1 }] }];
  const names = new Map([[2, '旧1'], [5, '新1']]);

  it('権限がない（403）は結果にし、管理者で通らなかった質問は実行しない', async () => {
    const { api, calls } = fakeUser(
      { '/api/database': { data: [{ id: 2, native_permissions: 'write' }, { id: 7, native_permissions: 'write' }] }, '/api/dashboard/9': denied, '/api/card/2': denied },
      { 1: { status: 'completed', row_count: 1, data: { cols: [] } } },
    );
    const u = await checkAsUser(api, 'viewer@example.com', before, after, dashboards, names, opts);
    expect(u.databases).toEqual([{ old: { id: 2, name: '旧1', data: true, native: true }, new: { id: 5, name: '新1', data: false, native: false }, missing: ['data', 'native'] }]);
    expect(u.dashboards).toEqual([{ id: 9, name: 'D', open: 'denied' }]);
    expect(u.cards.map((c) => [c.id, c.open, c.run])).toEqual([[1, 'ok', 'ok'], [2, 'denied', 'skipped'], [3, 'ok', 'skipped']]);
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual(['POST /api/card/1/query']);
  });

  it('実行して 403 なら「権限がない」、失敗の応答なら「エラー」', async () => {
    const { api } = fakeUser({}, { 1: denied, 2: { status: 'failed', error: 'E' } });
    const u = await checkAsUser(api, 'v', before, after, [], names, opts);
    expect(u.cards.slice(0, 2).map((c) => [c.run, c.error])).toEqual([['denied', undefined], ['failed', 'E']]);
  });

  it('ログインが切れた（401）・つながらないときは、全体を止める', async () => {
    const { api } = fakeUser({ '/api/card/1': () => { throw new MetabaseError('x', 401); } }, {});
    await expect(checkAsUser(api, 'v', before, after, [], names, opts)).rejects.toThrow('x');
  });

  it('途中で止めると、確かめたものだけを返す', async () => {
    const { api } = fakeUser({}, {});
    let n = 0;
    const u = await checkAsUser(api, 'v', before, after, [], names, { ...opts, shouldStop: () => n++ >= 1 });
    expect(u).toMatchObject({ stopped: true });
    expect(u.cards).toHaveLength(1);
  });
});

it('checkDeliveries：定期送信と警告を読むだけ（GET だけを呼ぶ）', async () => {
  const paths: string[] = [];
  const res: Record<string, unknown> = { '/api/pulse': [{ id: 10, name: 'P', cards: [{ id: 1 }] }], '/api/alert': [] };
  const get = async <T,>(p: string) => {
    paths.push(p);
    return res[p] as T;
  };
  const d = await checkDeliveries({ get }, before, [{ id: 1, name: '質問 1', database_id: 2 }], new Map([[2, '旧1']]));
  expect(d.items[0]).toMatchObject({ kind: 'subscription', cards: [{ id: 1, state: 'old', databaseName: '旧1' }] });
  expect(paths).toEqual(['/api/pulse', '/api/alert']);
});
