// 環境の移行（読むだけの部分）の細かな決まりの確認

import { describe, expect, it } from 'vitest';
import { Metabase, MetabaseError } from '../src/api/metabase';
import { exportOld } from '../src/api/migrate/exportOld';
import { displayText, excelSafe } from '../src/core/migrate/inventory';
import { normalizeUrl, sameMetabase, sameTarget } from '../src/core/migrate/same';

// 決まった応答を返す Metabase の代わり。fail に書いた API は、その番号で失敗する
const fakeMb = (fail: Record<string, number> = {}) =>
  ({
    url: 'http://old',
    version: async () => 'v0.48.5',
    runCard: async () => ({ status: 'completed', rowCount: 1 }),
    get: async (path: string) => {
      if (path in fail) throw new MetabaseError(`${path} が失敗しました`, fail[path]!);
      if (path === '/api/setting') return [{ key: 'site-name', value: '架空商事' }];
      if (path === '/api/database') return { data: [{ id: 2, name: '販売DB', engine: 'postgres', details: { password: 'x' } }] };
      if (path.startsWith('/api/database/2/metadata')) return { id: 2, tables: [{ id: 10, name: 'orders', fields: [] }] };
      if (path === '/api/card?f=all') return { data: [{ id: 1, name: 'Q', collection_id: null }] };
      if (path === '/api/card/1') return { id: 1, name: 'Q', collection_id: null };
      if (path === '/api/collection/graph' || path === '/api/permissions/graph') return { revision: 1, groups: {} };
      return [];
    },
  }) as unknown as Metabase;

const opts = { runQueries: false, onProgress: () => {} };

describe('旧環境の読み出し：エラーの扱い', () => {
  it('その版にない API（404）は 0 件として続ける。{ data: [...] } の形の一覧も読める', async () => {
    const b = await exportOld(fakeMb({ '/api/segment': 404, '/api/metric': 405 }), opts);
    expect(b.segments).toEqual([]);
    expect(b.cards.map((c) => c['id'])).toEqual([1]);
    expect(b.databases[0]!['details']).toEqual({});
  });

  for (const status of [401, 403, 429]) {
    it(`${status} は黙って 0 件にせず止める`, async () => {
      await expect(exportOld(fakeMb({ '/api/native-query-snippet': status }), opts)).rejects.toThrow('失敗しました');
    });
  }
});

describe('旧と新が同じ Metabase か', () => {
  const c = (url: string, siteUuid = '') => ({ mb: { url }, siteUuid });
  it('URL の書き方の違いは同じとみなす', () => {
    expect(normalizeUrl('HTTP://LocalHost:80/')).toBe(normalizeUrl('http://127.0.0.1'));
    expect(sameMetabase(c('https://mb.example.com/'), c('https://MB.example.com:443'))).toBe(true);
  });
  it('URL が違っても、固有の ID が同じなら同じとみなす', () => {
    expect(sameMetabase(c('http://localhost:3001', 'u1'), c('http://mb-alias:3000', 'u1'))).toBe(true);
    expect(sameMetabase(c('http://localhost:3001', 'u1'), c('http://localhost:3002', 'u2'))).toBe(false);
  });
  it('つなぎ直した先は、固有の ID があれば ID だけで比べる（中継では URL が同じでも別の Metabase がある）', () => {
    expect(sameTarget(c('http://localhost:5173', 'u1'), c('http://localhost:5173', 'u2'))).toBe(false);
    expect(sameTarget(c('http://localhost:5173', 'u1'), c('http://127.0.0.1:5173/', 'u1'))).toBe(true);
    expect(sameTarget(c('http://localhost:3002'), c('http://127.0.0.1:3002/'))).toBe(true);
    expect(sameTarget(c('http://localhost:3002'), c('http://localhost:3003'))).toBe(false);
  });
});

describe('画面の文字と CSV の文字', () => {
  it('画面には先頭に \' を付けない（CSV だけに付ける）', () => {
    expect(displayText('-- 月次の集計\nSELECT 1')).toBe('-- 月次の集計\nSELECT 1');
    expect(excelSafe('-- 月次の集計')).toBe("'-- 月次の集計");
    expect(displayText(-5)).toBe('-5');
    expect(displayText(true)).toBe('はい');
  });
});

describe('旧環境の読み出し：途中で止める', () => {
  it('止めたら、残りの質問を実行せずに止まる', async () => {
    const ctrl = new AbortController();
    let runs = 0;
    const mb = fakeMb();
    (mb as unknown as { post: () => Promise<unknown> }).post = async () => {
      runs++;
      ctrl.abort();
      throw new MetabaseError('止めたので送っていません', 0);
    };
    (mb as unknown as { get: (p: string) => Promise<unknown> }).get = ((orig) => async (p: string) =>
      p === '/api/card?f=all' ? [{ id: 1 }, { id: 2 }, { id: 3 }] : p.startsWith('/api/card/') ? { id: Number(p.slice(10)) } : orig(p))(mb.get);
    await expect(exportOld(mb, { runQueries: true, onProgress: () => {}, signal: ctrl.signal })).rejects.toThrow('止めた');
    expect(runs).toBe(1);
  });
});

describe('旧環境の読み出し：本物の呼び出し口で（fetch を差し替え）', () => {
  const run = async (queryStatus: number) => {
    const seen: { url: string; credentials?: string }[] = [];
    const routes: Record<string, unknown> = {
      '/api/session/properties': { version: { tag: 'v0.48.5' } },
      '/api/setting': [],
      '/api/database': { data: [{ id: 2, name: '販売DB', engine: 'postgres', details: { host: 'h', password: 'p' } }] },
      '/api/database/2/metadata?include_hidden=true': { id: 2, details: { password: 'p' }, tables: [] },
      '/api/card?f=all': [{ id: 1, collection_id: null }, { id: 2, collection_id: null }],
      '/api/card/1': { id: 1, name: 'Q1' },
      '/api/card/2': { id: 2, name: 'Q2' },
      '/api/collection/graph': { revision: 1, groups: {} },
      '/api/permissions/graph': { revision: 1, groups: {} },
    };
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = url.replace('http://old', '');
      seen.push({ url: path, credentials: init.credentials });
      if (path.endsWith('/query')) {
        if (queryStatus !== 200) return new Response('Unauthenticated', { status: queryStatus });
        return new Response(JSON.stringify(path.includes('/2/') ? { status: 'failed', error: '変数がない' } : { status: 'completed', row_count: 3 }));
      }
      return new Response(JSON.stringify(path in routes ? routes[path] : []));
    }) as typeof fetch;
    try {
      const mb = new Metabase('http://old', { kind: 'session', id: 's' });
      return { result: await exportOld(mb, { runQueries: true, onProgress: () => {} }), seen };
    } finally {
      globalThis.fetch = orig;
    }
  };

  it('クッキーを使わず、接続設定の秘密を残さず、質問の行数を Python と同じ形で記録する', async () => {
    const { result, seen } = await run(200);
    expect(seen.every((s) => s.credentials === 'omit')).toBe(true);
    expect(result.metadata['2']).not.toHaveProperty('details');
    expect(result.databases[0]!['details']).toEqual({ host: 'h' });
    expect(result.old_row_counts).toEqual({ '1': { status: 'completed', row_count: 3 }, '2': { status: 'failed', error: '変数がない' } });
  });

  it('質問の実行中にログインが切れたら、残りを送らずに止める', async () => {
    await expect(run(401)).rejects.toThrow('401');
  });
});
