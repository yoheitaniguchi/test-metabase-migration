// 状態を持つ偽の Metabase。送られた PUT・POST・DELETE を覚え、GET でそれを返す。
// 「もう済んでいるかの確かめ」（#42）で、同じ計画をもう一度送ったときに何も送らないことを確かめるのに使う
import type { Api } from '../src/api/executor';
import type { Json, JsonObject, RunResult } from '../src/core/types';

export interface MemState {
  objects: Map<string, JsonObject>; // '/api/card/10' などの宛先 → 中身
  lists: Map<string, JsonObject[]>; // '/api/segment' などの一覧（作ったもの）
  graph: { revision: number; groups: Record<string, Record<string, Json>> };
}

const isObj = (x: unknown): x is JsonObject => typeof x === 'object' && x !== null && !Array.isArray(x);

export function memApi(
  init: Partial<MemState> = {},
  o: { fail?: RegExp; nextId?: number } = {},
): Api & { calls: string[]; state: MemState; url: string; siteUuid: () => Promise<string> } {
  const state: MemState = {
    objects: init.objects ?? new Map(),
    lists: init.lists ?? new Map(),
    graph: init.graph ?? { revision: 1, groups: {} },
  };
  const calls: string[] = [];
  let next = o.nextId ?? 500;
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push(`${method} ${path}`);
    if (o.fail?.test(`${method} ${path}`)) throw new Error('断られました');
    const bare = path.split('?')[0]!;
    if (bare === '/api/permissions/graph') {
      if (method === 'GET') return structuredClone(state.graph) as T;
      const b = body as { groups: Record<string, Record<string, Json>> };
      for (const [g, dbs] of Object.entries(b.groups)) state.graph.groups[g] = { ...(state.graph.groups[g] ?? {}), ...dbs };
      state.graph.revision++;
      return structuredClone(state.graph) as T;
    }
    if (bare === '/api/database') {
      const list = state.lists.get(bare) ?? [];
      if (method === 'GET') return { data: structuredClone(list), total: list.length } as T;
      const made = { id: next++, ...(body as JsonObject) };
      state.lists.set(bare, [...list, made]);
      return made as T;
    }
    const m = bare.match(/^\/api\/(segment|metric)(?:\/(\d+))?$/);
    if (m) {
      const list = state.lists.get(`/api/${m[1]}`) ?? [];
      const one = m[2] ? list.find((x) => x['id'] === Number(m[2])) : undefined;
      if (method === 'GET') return structuredClone(m[2] ? (one ?? (() => { throw new Error('ありません'); })()) : list) as T;
      if (method === 'POST') {
        const made = { id: next++, ...(body as JsonObject), archived: false };
        state.lists.set(`/api/${m[1]}`, [...list, made]);
        return structuredClone(made) as T;
      }
      if (!one) throw new Error('ありません');
      if (method === 'DELETE') one['archived'] = true;
      else Object.assign(one, body as JsonObject);
      return structuredClone(one) as T;
    }
    if (method === 'GET') {
      const x = state.objects.get(bare);
      if (!x) throw new Error(`ありません：${bare}`);
      return structuredClone(x) as T;
    }
    if (method === 'PUT') {
      const x = { ...(state.objects.get(bare) ?? {}), ...(isObj(body) ? structuredClone(body) : {}) };
      state.objects.set(bare, x);
      return structuredClone(x) as T;
    }
    throw new Error(`想定していない呼び出し：${method} ${path}`);
  };
  return {
    calls,
    state,
    url: 'http://localhost:3000',
    siteUuid: async () => 'site-uuid-1',
    call,
    runCard: async (): Promise<RunResult> => ({ status: 'completed', rowCount: 1 }),
  } as Api & { calls: string[]; state: MemState; url: string; siteUuid: () => Promise<string> };
}

// 書き込み（GET でないもの）だけ
export const writes = (calls: string[]) => calls.filter((c) => !c.startsWith('GET '));
