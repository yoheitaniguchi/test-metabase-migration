// 実行器のテストに使う、偽の Metabase。「メソッド パス」に当てる正規表現ごとに応答を決める
import type { Api } from '../src/api/executor';
import type { JsonObject, RunResult } from '../src/core/types';

type Handler = (m: RegExpMatchArray, body: JsonObject) => unknown;

// url・siteUuid は、テストの記録のサイト（test-site-1）と同じにしてある（元に戻すときにサイトを確かめるため）
export function fakeApi(
  routes: Record<string, Handler>,
  runCard?: (id: number) => Promise<RunResult>,
): Api & { calls: string[]; url: string; siteUuid: () => Promise<string> } {
  const calls: string[] = [];
  return {
    calls,
    url: 'http://localhost:3000',
    siteUuid: async () => 'site-uuid-1',
    call: async <T,>(method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`);
      for (const [pat, f] of Object.entries(routes)) {
        const hit = `${method} ${path}`.match(new RegExp(`^${pat}$`));
        if (hit) return (await f(hit, body as JsonObject)) as T;
      }
      // 作る呼び出しの「もう作ってあるか」の確かめ（#42）は、決めていなければ何もないサイトとして答える
      if (method === 'GET' && /^\/api\/(segment|metric)$/.test(path)) return [] as T;
      if (method === 'GET' && path === '/api/database') return { data: [] } as T;
      throw new Error(`想定していない呼び出し：${method} ${path}`);
    },
    runCard: runCard ?? (async () => ({ status: 'completed', rowCount: 1 })),
  } as Api & { calls: string[]; url: string; siteUuid: () => Promise<string> };
}
