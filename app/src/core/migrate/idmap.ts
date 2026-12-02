// 環境の移行：旧環境の ID と新環境の ID の対応表と、ID の付け替え（Python の mb_migrate.py の IdMap・remap と同じ動き）。
// 対応表は、移行の記録（record.ts）に入れて保存する。やり直すときは、対応表にあるものを作らずに飛ばす（重複して作らない）。

import type { Json, JsonObject } from '../types';

export const KINDS = [
  'database',
  'table',
  'field',
  'group',
  'user',
  'collection',
  'snippet',
  'segment',
  'metric',
  'card',
  'dashboard',
] as const;
export type Kind = (typeof KINDS)[number];

// Python の isinstance(v, int) and not isinstance(v, bool)
export const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
export const isObj = (v: unknown): v is JsonObject => !!v && typeof v === 'object' && !Array.isArray(v);

export class IdMap {
  readonly m: Record<Kind, Map<number, number>>;
  warnings: string[] = [];
  missing: string[] = [];
  // 対応を足したときに呼ぶ（画面で、いつでも記録を保存できるようにするため）
  onChange: (() => void) | null = null;

  constructor(raw: Partial<Record<Kind, Record<string, number>>> = {}) {
    this.m = Object.fromEntries(
      KINDS.map((k) => [k, new Map(Object.entries(raw[k] ?? {}).map(([a, b]) => [Number(a), b] as [number, number]))]),
    ) as Record<Kind, Map<number, number>>;
  }

  // Python の id_map.json と同じ形
  toJson(): Record<Kind, Record<string, number>> {
    return Object.fromEntries(KINDS.map((k) => [k, Object.fromEntries([...this.m[k]].map(([a, b]) => [String(a), b]))])) as Record<
      Kind,
      Record<string, number>
    >;
  }

  // 新しい ID を返す。見つからないときは null を返し、missing に記録する。
  // （旧 ID をそのまま返すと、新環境でたまたま同じ ID の別のものを指してしまうため）
  get(kind: Kind, oldId: number, where = ''): number | null {
    const v = this.m[kind].get(oldId);
    if (v !== undefined) return v;
    this.missing.push(`${kind} ${oldId}`);
    this.warnings.push(`${where}: ${kind} ${oldId} の新しい ID が見つかりません`);
    return null;
  }

  has = (kind: Kind, oldId: number) => this.m[kind].has(oldId);

  set(kind: Kind, oldId: number, newId: number) {
    this.m[kind].set(oldId, newId);
    this.onChange?.();
  }

  count = (kind: Kind) => this.m[kind].size;

  // 新環境に作ったもの（対応づけただけの DB・テーブル・列・グループ・ユーザーは数えない）が 1 つでもあるか
  hasCreated = () => (['collection', 'snippet', 'segment', 'metric', 'card', 'dashboard'] as const).some((k) => this.m[k].size > 0);
}

// 質問の定義や表示設定に含まれる ID を、新環境の ID に付け替える
export function remap(obj: Json | undefined, ids: IdMap, where: string): Json {
  if (obj === undefined) return null;
  if (Array.isArray(obj)) {
    if (obj.length >= 2 && obj[0] === 'field') {
      // 旧形式 ["field", 12, {...}] と新形式 ["field", {...}, 12] の両方に対応
      return obj.map((v, i) => ((i === 1 || i === 2) && isInt(v) ? ids.get('field', v, where) : remap(v, ids, where)));
    }
    if (obj.length === 3 && obj[0] === 'metric' && isInt(obj[2])) {
      // v0.50 以降のメトリック（質問の一種）：["metric", {...}, カードの ID]
      return [obj[0], remap(obj[1], ids, where), ids.get('card', obj[2], where)];
    }
    if (obj.length === 2 && (obj[0] === 'segment' || obj[0] === 'metric') && isInt(obj[1])) {
      // v0.48 のセグメントとメトリック（テーブルに付くもの）：["segment", ID]、["metric", ID]
      return [obj[0], ids.get(obj[0], obj[1], where)];
    }
    if (obj.length >= 2 && obj[0] === 'measure') ids.warnings.push(`${where}: メジャーの参照は自動で移せません。手で作り直してください`);
    return obj.map((v) => remap(v, ids, where));
  }
  if (isObj(obj)) {
    const linkType = obj['linkType'];
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(obj)) {
      let nk = k;
      // 表示設定のキーに '["ref",["field",73,null]]' のような JSON 文字列が入ることがある
      if (k.startsWith('["')) {
        try {
          nk = JSON.stringify(remap(JSON.parse(k) as Json, ids, where));
        } catch {
          nk = k;
        }
      }
      if (k === 'database' && isInt(v)) out[nk] = ids.get('database', v, where);
      else if (k === 'source-table' && isInt(v)) out[nk] = ids.get('table', v, where);
      else if (k === 'source-table' && typeof v === 'string' && v.startsWith('card__'))
        out[nk] = 'card__' + String(ids.get('card', parseInt(v.slice(6), 10), where));
      else if ((k === 'source-card' || k === 'card-id' || k === 'card_id') && isInt(v)) out[nk] = ids.get('card', v, where);
      else if (k === 'snippet-id' && isInt(v)) out[nk] = ids.get('snippet', v, where);
      else if ((k === 'source-field' || k === 'fk-field-id' || k === 'fk_target_field_id') && isInt(v)) out[nk] = ids.get('field', v, where);
      else if (k === 'table_id' && isInt(v)) out[nk] = ids.get('table', v, where);
      else if (k === 'targetId' && isInt(v) && (linkType === 'question' || linkType === 'dashboard'))
        out[nk] = ids.get(linkType === 'question' ? 'card' : 'dashboard', v, where);
      else out[nk] = remap(v, ids, where);
    }
    return out;
  }
  return obj;
}

// remap して、新しい ID が見つからなかったものがあったかも返す
export function remapTracked(obj: Json | undefined, ids: IdMap, where: string): [Json, string[]] {
  const before = ids.missing.length;
  const res = remap(obj, ids, where);
  return [res, ids.missing.slice(before)];
}

// リンク先が新環境にない「クリック時の動作」を取り除く
export function stripBrokenLinks(obj: Json): Json {
  if (Array.isArray(obj)) return obj.map(stripBrokenLinks);
  if (isObj(obj)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'click_behavior' && isObj(v) && 'targetId' in v && v['targetId'] === null) continue;
      out[k] = stripBrokenLinks(v);
    }
    return out;
  }
  return obj;
}

// モデルの列の情報（表示名や説明の編集）を、新環境の ID に付け替えて引き継ぐ
export function remapResultMetadata(cols: Json | undefined, ids: IdMap, where: string): JsonObject[] {
  const out: JsonObject[] = [];
  for (const col0 of Array.isArray(cols) ? cols : []) {
    if (!isObj(col0)) continue;
    const ref = col0['field_ref'];
    // 列の ID か（v0.48 では source が null のことがあるので、field_ref が同じ ID の列を指しているかでも判断する）
    const isField =
      col0['source'] === 'fields' || (Array.isArray(ref) && ref.length >= 2 && ref[0] === 'field' && ref[1] === col0['id']);
    const col = remap(col0, ids, where) as JsonObject;
    if (isInt(col['id']) && isField) col['id'] = ids.get('field', col['id'], where);
    out.push(col);
  }
  return out;
}

// Python の `a or b`（0・空文字・null・空の配列などは偽）
const truthy = (v: Json | undefined) =>
  !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0));

export function cardDb(card: JsonObject): Json {
  const dq = isObj(card['dataset_query']) ? card['dataset_query'] : {};
  const a = dq['database'];
  return truthy(a) ? a! : (card['database_id'] ?? null);
}

// このカードが元にしている別のカード（モデルや保存済みの質問）の ID を集める
export function cardDeps(card: JsonObject): Set<number> {
  const deps = new Set<number>();
  const walk = (o: Json | undefined) => {
    if (isObj(o)) {
      for (const [k, v] of Object.entries(o)) {
        if ((k === 'source-card' || k === 'card-id') && isInt(v)) deps.add(v);
        else if (k === 'source-table' && typeof v === 'string' && v.startsWith('card__')) deps.add(parseInt(v.slice(6), 10));
        else walk(v);
      }
    } else if (Array.isArray(o)) {
      if (o.length === 3 && o[0] === 'metric' && isInt(o[2])) deps.add(o[2]);
      o.forEach(walk);
    }
  };
  // 表示設定の「クリックで別の質問へ移動」のリンク先も、先に作る
  const walkLinks = (o: Json | undefined) => {
    if (isObj(o)) {
      if (o['linkType'] === 'question' && isInt(o['targetId'])) deps.add(o['targetId']);
      Object.values(o).forEach(walkLinks);
    } else if (Array.isArray(o)) o.forEach(walkLinks);
  };
  walk(card['dataset_query']);
  walkLinks(card['visualization_settings']);
  deps.delete(card['id'] as number);
  return deps;
}

// 元にしているカードが先に作られるように並べる（移すカードだけ）
export function cardOrder(cards: JsonObject[], todo: Set<number>): number[] {
  const byId = new Map(cards.map((c) => [c['id'] as number, c]));
  const order: number[] = [];
  const state = new Map<number, 1 | 2>();
  const visit = (cid: number) => {
    if (state.has(cid)) return; // 2：済み、1：循環（通常は起きない）
    state.set(cid, 1);
    // Python の set は小さな整数を小さい順に返すので、同じ順に作るよう並べる
    for (const dep of [...cardDeps(byId.get(cid)!)].sort((a, b) => a - b)) if (todo.has(dep)) visit(dep);
    state.set(cid, 2);
    order.push(cid);
  };
  for (const c of cards) if (todo.has(c['id'] as number)) visit(c['id'] as number);
  return order;
}
