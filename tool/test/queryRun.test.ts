import { afterEach, describe, expect, it, vi } from 'vitest';
import { Metabase, MetabaseError } from '../src/api/metabase';
import { cardsUsing, checkSync, runCardQuery, runQueries, takeSnapshot, type QueryApi } from '../src/api/queryRun';
import type { JsonObject } from '../src/core/types';

const SITE = { name: 'test-site-1', uuid: 'u-1', url: 'http://localhost:3000' };
const completed = (rows = 3): JsonObject => ({ status: 'completed', row_count: rows, database_id: 2, data: { rows: [], cols: [{ name: 'n', base_type: 'type/Integer' }] } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 偽の Metabase。質問ごとの応答（関数）を決め、同時に走っている数の最大と、渡された待ち時間を記録する
function fakeApi(answer: (path: string, body: object, timeoutMs: number) => Promise<JsonObject>) {
  const log = { running: 0, maxRunning: 0, calls: [] as { path: string; body: object; timeoutMs: number }[] };
  const api: QueryApi = {
    withTimeout: (timeoutMs) => ({
      post: async <T,>(path: string, body: object) => {
        log.calls.push({ path, body, timeoutMs });
        log.running++;
        log.maxRunning = Math.max(log.maxRunning, log.running);
        try {
          return (await answer(path, body, timeoutMs)) as T;
        } finally {
          log.running--;
        }
      },
    }),
  };
  return { api, log };
}
const cards = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, databaseId: 2 }));
const opts = { shouldStop: () => false, onProgress: () => {} };

describe('runCardQuery：質問を 1 件実行する', () => {
  it('1 件ごとの待ち時間で呼び、行数・列を返す', async () => {
    const { api, log } = fakeApi(async () => completed(4));
    const r = await runCardQuery(api, 7, 30000);
    expect(r).toMatchObject({ status: 'completed', rowCount: 4, rowCountExact: true, columns: [{ name: 'n', baseType: 'type/Integer' }] });
    expect(log.calls).toEqual([{ path: '/api/card/7/query', body: {}, timeoutMs: 30000 }]);
  });

  it('2000 行で切られたら、件数を数える問い合わせで数え直す', async () => {
    const { api, log } = fakeApi(async (path): Promise<JsonObject> => (path === '/api/dataset' ? { status: 'completed', data: { rows: [[2500]] } } : { ...completed(2000), data: { rows: [], rows_truncated: 2000, cols: [] } }));
    const r = await runCardQuery(api, 7, 30000, 2);
    expect(r).toMatchObject({ rowCount: 2500, rowCountExact: true });
    expect(log.calls[1]).toEqual({ path: '/api/dataset', body: { database: 2, type: 'query', query: { 'source-table': 'card__7', aggregation: [['count']] } }, timeoutMs: 30000 });
  });

  it('数え直す先は、実行した応答のデータソース（移行後に旧の ID を渡しても、新で数える）', async () => {
    const { api, log } = fakeApi(async (path): Promise<JsonObject> => (path === '/api/dataset' ? { status: 'completed', data: { rows: [[2500]] } } : { ...completed(2000), database_id: 5, data: { rows: [], rows_truncated: 2000, cols: [] } }));
    const r = await runCardQuery(api, 7, 30000, 2);
    expect(r).toMatchObject({ rowCount: 2500, databaseId: 5 });
    expect(log.calls[1]!.body).toMatchObject({ database: 5 });
  });

  it('数え直せなければ「少なくとも 2000 行」のままにする', async () => {
    const { api } = fakeApi(async (path) => {
      if (path === '/api/dataset') throw new MetabaseError('nested queries are disabled', 400);
      return { ...completed(2000), data: { rows: [], rows_truncated: 2000, cols: [] } };
    });
    expect(await runCardQuery(api, 7, 30000, 2)).toMatchObject({ status: 'completed', rowCount: 2000, rowCountExact: false });
  });

  it('時間切れはその質問の結果（timeout）にする。HTTP のエラーは failed にする', async () => {
    const t = fakeApi(async () => {
      throw new MetabaseError('… 応答がないので中断しました', 0, true);
    });
    expect(await runCardQuery(t.api, 7, 30000)).toMatchObject({ status: 'timeout', error: '30 秒で打ち切りました' });
    const f = fakeApi(async () => {
      throw new MetabaseError('Not found.', 404);
    });
    expect(await runCardQuery(f.api, 7, 30000)).toMatchObject({ status: 'failed', error: 'Not found.' });
  });

  it('止めた・つながらない・ログインが切れた・権限がないは、全体を止める（投げる）', async () => {
    for (const status of [0, 401, 403]) {
      const { api } = fakeApi(async () => {
        throw new MetabaseError(`status ${status}`, status);
      });
      await expect(runCardQuery(api, 7, 30000)).rejects.toThrow(`status ${status}`);
    }
  });
});

describe('runQueries：全質問の実行が新 DB を圧迫しない', () => {
  const slow = () => fakeApi(async () => (await sleep(5), completed()));

  it('既定は 1 件ずつ', async () => {
    const { api, log } = slow();
    const r = await runQueries(api, cards(6), opts);
    expect(r.results.size).toBe(6);
    expect(log.maxRunning).toBe(1);
  });

  it('並列数は 2 まで。3 以上を渡しても 2、0 以下は 1 にする', async () => {
    for (const [given, max] of [[2, 2], [5, 2], [0, 1], [-3, 1]] as const) {
      const { api, log } = slow();
      await runQueries(api, cards(6), { ...opts, concurrency: given });
      expect(log.maxRunning).toBe(max);
    }
  });

  it('1 件ごとの待ち時間を守る（既定は 2 分）', async () => {
    const a = slow();
    await runQueries(a.api, cards(2), opts);
    expect(a.log.calls.map((c) => c.timeoutMs)).toEqual([120000, 120000]);
    const b = slow();
    await runQueries(b.api, cards(2), { ...opts, timeoutMs: 5000 });
    expect(b.log.calls.map((c) => c.timeoutMs)).toEqual([5000, 5000]);
  });

  it('時間切れの質問があっても、残りを続ける', async () => {
    const { api } = fakeApi(async (path) => {
      if (path === '/api/card/2/query') throw new MetabaseError('timeout', 0, true);
      return completed();
    });
    const r = await runQueries(api, cards(3), opts);
    expect([...r.results.values()].map((x) => x.status)).toEqual(['completed', 'timeout', 'completed']);
  });

  it('途中で止めると、次の質問を始めない。実行できたものだけを返す', async () => {
    const { api, log } = slow();
    let n = 0;
    const progress: number[] = [];
    const r = await runQueries(api, cards(10), { concurrency: 2, shouldStop: () => n++ >= 3, onProgress: (d) => progress.push(d) });
    expect(r.stopped).toBe(true);
    expect(r.results.size).toBe(3);
    expect(log.calls).toHaveLength(3);
    expect(progress[0]).toBe(0);
  });

  it('全体を止めるエラーは、走っている質問を待ってから投げ、次を始めない', async () => {
    const { api, log } = fakeApi(async (path) => {
      await sleep(5);
      if (path === '/api/card/2/query') throw new MetabaseError('ログインが切れました', 401);
      return completed();
    });
    await expect(runQueries(api, cards(10), { ...opts, concurrency: 2 })).rejects.toThrow('ログインが切れました');
    expect(log.calls.length).toBeLessThanOrEqual(3);
  });
});

describe('takeSnapshot・checkSync・cardsUsing', () => {
  it('実行した結果をスナップショットにする（止めたときは stopped と、実行できたものだけ）', async () => {
    const { api } = fakeApi(async () => completed(2));
    let n = 0;
    const s = await takeSnapshot(api, '移行前', SITE, 'v0.48.5', [{ id: 3, name: 'b', databaseId: 2 }, { id: 1, name: 'a', databaseId: 2 }], { ...opts, shouldStop: () => n++ >= 1 }, () => new Date('2026-12-04T00:00:00Z'));
    expect(s).toMatchObject({ stage: '移行前', stopped: true, options: { concurrency: 1, timeoutMs: 120000 }, takenAt: '2026-12-04T00:00:00.000Z' });
    expect(s.cards).toEqual([{ id: 3, name: 'b', databaseId: 2, result: expect.objectContaining({ status: 'completed', rowCount: 2 }) }]);
  });

  it('記録するデータソースは、実行したときのもの（移行前のスナップショットの旧の ID を渡しても、移行後は新を記録する）', async () => {
    const { api } = fakeApi(async () => ({ ...completed(2), database_id: 5 }));
    const s = await takeSnapshot(api, '移行後', SITE, 'v0.48.5', [{ id: 1, name: 'a', databaseId: 2 }], opts);
    expect(s.cards[0]).toMatchObject({ databaseId: 5, result: { databaseId: 5 } });
  });

  it('同期が済んでいないデータソースを挙げる', async () => {
    const get = async <T,>(path: string) =>
      (path.startsWith('/api/database/5') ? { name: '新1', initial_sync_status: 'complete', tables: [] } : { name: '新2', initial_sync_status: 'incomplete', tables: [] }) as T;
    expect(await checkSync({ get }, [5, 6])).toEqual({ ready: false, waiting: ['データソース「新2」（incomplete）'] });
  });

  it('確かめる質問は、そのデータソースを使う、アーカイブしていない質問', async () => {
    const get = async <T,>() =>
      [
        { id: 9, name: 'c', database_id: 2, archived: false },
        { id: 4, name: 'a', database_id: 2, archived: false },
        { id: 5, name: 'archived', database_id: 2, archived: true },
        { id: 6, name: 'other', database_id: 3, archived: false },
      ] as T;
    expect(await cardsUsing({ get }, [2])).toEqual([{ id: 4, name: 'a', databaseId: 2 }, { id: 9, name: 'c', databaseId: 2 }]);
  });
});

describe('Metabase の時間切れと途中で止めたときの区別（fetch を差し替えて確かめる）', () => {
  afterEach(() => vi.unstubAllGlobals());
  // 応答を返さず、中断されたら失敗する fetch
  const hang = () =>
    vi.stubGlobal('fetch', (_: string, init: { signal: AbortSignal }) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const mb = new Metabase('http://mb.example.com', { kind: 'session', id: 's' });

  it('withTimeout の時間が過ぎれば timedOut 付きで中断し、runCardQuery はその質問の timeout にする', async () => {
    hang();
    const e = await mb.withTimeout(20).post('/api/card/1/query', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MetabaseError);
    expect((e as MetabaseError).timedOut).toBe(true);
    expect(await runCardQuery(mb, 1, 20)).toMatchObject({ status: 'timeout' });
  });

  it('途中で止めたとき（withSignal）は timedOut が付かず、runCardQuery は全体を止める（投げる）', async () => {
    hang();
    const ctrl = new AbortController();
    const stoppable = mb.withSignal(ctrl.signal);
    setTimeout(() => ctrl.abort(), 10);
    await expect(runCardQuery(stoppable, 1, 60000)).rejects.toMatchObject({ status: 0, timedOut: false });
  });
});
