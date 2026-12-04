// 状態を持つ偽の Metabase。送られた PUT・POST・DELETE を覚え、GET でそれを返す。
// 「もう済んでいるかの確かめ」（#42）で、同じ計画をもう一度送ったときに何も送らないことを確かめるのに使う
import type { Api } from '../src/api/executor';
import type { Json, JsonObject, RunResult } from '../src/core/types';

export interface MemState {
  objects: Map<string, JsonObject>; // '/api/card/10' などの宛先 → 中身
  lists: Map<string, JsonObject[]>; // '/api/segment' などの一覧（作ったもの）
  graph: { revision: number; groups: Record<string, Record<string, Json>> };
  collectionGraph?: { revision: number; groups: Record<string, Record<string, Json>> }; // コレクションの権限（F-4）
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
    collectionGraph: init.collectionGraph ?? { revision: 1, groups: {} },
  };
  const calls: string[] = [];
  let next = o.nextId ?? 500;
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    calls.push(`${method} ${path}`);
    if (o.fail?.test(`${method} ${path}`)) throw new Error('断られました');
    const bare = path.split('?')[0]!;
    if (bare === '/api/permissions/graph') {
      if (method === 'GET') return structuredClone(state.graph) as T;
      // 実機と同じく、revision が違えば断り、項目ごとに上書きし、「なし」（none・no）はグラフから省く
      const b = body as { revision: number; groups: Record<string, Record<string, JsonObject>> };
      if (b.revision !== state.graph.revision) throw new Error('権限が読んだあとに変わりました（revision が違います）');
      for (const [g, dbs] of Object.entries(b.groups)) {
        const cur = (state.graph.groups[g] ?? {}) as Record<string, JsonObject>;
        for (const [db, v] of Object.entries(dbs)) {
          const merged = prune({ ...(cur[db] ?? {}), ...v });
          if (merged === undefined) delete cur[db];
          else cur[db] = merged as JsonObject;
        }
        if (Object.keys(cur).length > 0) state.graph.groups[g] = cur;
        else delete state.graph.groups[g];
      }
      state.graph.revision++;
      return structuredClone(state.graph) as T;
    }
    if (bare === '/api/collection/graph') {
      const g = state.collectionGraph!;
      if (method === 'GET') return structuredClone(g) as T;
      const b = body as { revision: number; groups: Record<string, Record<string, Json>> };
      if (b.revision !== g.revision) throw new Error('権限が読んだあとに変わりました（revision が違います）');
      for (const [gid, cs] of Object.entries(b.groups)) {
        const cur = g.groups[gid] ?? {};
        for (const [c, v] of Object.entries(cs)) if (v === 'none') delete cur[c];
        else cur[c] = v;
        g.groups[gid] = cur;
      }
      g.revision++;
      return structuredClone(g) as T;
    }
    // F-4：質問・ダッシュボード・コレクションを作る（/api/<kind>/<id> に置く）
    const made = bare.match(/^\/api\/(card|dashboard|collection)$/);
    if (made && method === 'POST') {
      const x = { ...(body as JsonObject), id: next++, archived: false };
      state.objects.set(`${bare}/${x.id}`, x);
      return structuredClone(x) as T;
    }
    if (bare === '/api/database') {
      const list = state.lists.get(bare) ?? [];
      if (method === 'GET') return { data: structuredClone(list), total: list.length } as T;
      const made = { id: next++, ...(body as JsonObject) };
      state.lists.set(bare, [...list, made]);
      return structuredClone(made) as T;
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

// 権限の「なし」を省く。全部なしなら undefined
function prune(v: Json): Json | undefined {
  if (v === 'none' || v === 'no') return undefined;
  if (!isObj(v)) return v;
  const out: JsonObject = {};
  for (const [k, x] of Object.entries(v)) {
    const p = prune(x);
    if (p !== undefined) out[k] = p;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// 書き込み（GET でないもの）だけ
export const writes = (calls: string[]) => calls.filter((c) => !c.startsWith('GET '));
