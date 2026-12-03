// パラメータ付きの質問と、SQL の参照先（{{#}}）（3-4、#48）。移行後確認（F-7）の誤検出を減らすための純粋な関数。
// - 変数のある SQL の質問は、ダッシュボードの設定値か、変数の既定値で実行する。どちらで実行したかを結果に残す
// - 値が決まらない質問（必須で既定値がない、など）は実行せず「要確認」にする
// - SQL が参照する質問（{{#12}}）と、そのデータソースを出す。別のデータソースの質問を参照する SQL は、v0.48 ではもともと通らない（#40）
// 決めごとは docs/tool/post-migration-check.md

import type { Json, JsonObject } from './types';

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// 値を入れる変数の種類。card（{{#12}}）と snippet は値を取らない
const VALUE_TAGS = new Set(['text', 'number', 'date', 'dimension']);

export interface ValueTag {
  name: string;
  type: string; // text・number・date・dimension（フィールドフィルター）
  required: boolean;
  default: Json; // 既定値。なければ null
  optional: boolean; // SQL の中で [[ ]] の内側にだけある（値がなければ、その部分ごと外れる）
}

const templateTags = (card: JsonObject): JsonObject => {
  const q = card['dataset_query'];
  const native = isObj(q) && q['type'] === 'native' && isObj(q['native']) ? q['native'] : null;
  return native && isObj(native['template-tags']) ? native['template-tags'] : {};
};

const sqlOf = (card: JsonObject): string => {
  const q = card['dataset_query'];
  return isObj(q) && isObj(q['native']) && typeof q['native']['query'] === 'string' ? q['native']['query'] : '';
};

// 値がないとみなすもの：なし・null・空の配列・空の文字列（UI で既定値を入れて消すと "" が残ることがある）
export const empty = (v: Json | undefined) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// SQL の質問の、値を入れる変数
export function valueTags(card: JsonObject): ValueTag[] {
  const outside = sqlOf(card).replace(/\[\[[\s\S]*?\]\]/g, ''); // [[ ]] の外側だけ
  return Object.entries(templateTags(card))
    .filter(([, t]) => isObj(t) && VALUE_TAGS.has(String(t['type'])))
    .map(([key, t]) => {
      const tag = t as JsonObject;
      const name = typeof tag['name'] === 'string' ? tag['name'] : key;
      const d = tag['default'];
      return {
        name,
        type: String(tag['type']),
        required: tag['required'] === true,
        default: empty(d) ? null : (d as Json),
        optional: !new RegExp(`\\{\\{\\s*${escape(name)}\\s*\\}\\}`).test(outside),
      };
    });
}

// どの値で実行したか
export interface ParamUse {
  source: 'dashboard' | 'default'; // ダッシュボードの設定値を 1 つでも使ったら dashboard
  dashboard?: { id: number; name: string };
  values: { name: string; value: Json; from: 'dashboard' | 'default' }[];
  request: JsonObject[]; // /api/card/:id/query に渡す parameters（既定値は Metabase が自分で入れるので渡さない）
}

export interface ParamPlan {
  params: ParamUse | null; // 値を入れる変数がなければ null
  needsReview: string | null; // 値が決まらず、実行しないときの理由
}

// 変数の値の決め方。
// 1. この質問を載せたダッシュボード（アーカイブしたものを除き、ID の小さい順）のうち、この質問の変数につないだフィルターに既定値があるもの。
//    最初に見つかった 1 つのダッシュボードの値を使う
// 2. ダッシュボードから値が来ない変数は、変数の既定値
// 3. どちらもないとき：フィールドフィルターと、[[ ]] の内側にだけある変数は、値なしで実行できる。
//    それ以外（必須、または [[ ]] の外にある）は値が決まらないので、実行せず「要確認」にする
// dashboards は GET /api/dashboard/:id の応答（dashcards と parameters を持つ）
export function planParams(card: JsonObject, dashboards: JsonObject[]): ParamPlan {
  const tags = valueTags(card);
  if (tags.length === 0) return { params: null, needsReview: null };
  const names = new Set(tags.map((t) => t.name));
  // ダッシュボードから来る値：変数の名前 → parameters に渡すもの
  let from: { id: number; name: string; values: Map<string, JsonObject> } | null = null;
  for (const d of [...dashboards].filter((d) => d['archived'] !== true).sort((a, b) => Number(a['id']) - Number(b['id']))) {
    const params = new Map((Array.isArray(d['parameters']) ? d['parameters'] : []).filter(isObj).map((p) => [p['id'], p]));
    const values = new Map<string, JsonObject>();
    for (const dc of (Array.isArray(d['dashcards']) ? d['dashcards'] : Array.isArray(d['ordered_cards']) ? d['ordered_cards'] : []).filter(isObj)) {
      if (dc['card_id'] !== card['id']) continue;
      for (const m of (Array.isArray(dc['parameter_mappings']) ? dc['parameter_mappings'] : []).filter(isObj)) {
        const target = m['target'];
        const tag = Array.isArray(target) && Array.isArray(target[1]) && target[1][0] === 'template-tag' ? String(target[1][1]) : null;
        const p = params.get(m['parameter_id'] ?? null);
        const v = p?.['default'];
        // 1 つのダッシュカードに質問を重ねたとき（series）は、つなぎ先の質問が違うことがある
        if (m['card_id'] != null && m['card_id'] !== card['id']) continue;
        if (!tag || !names.has(tag) || !p || empty(v) || values.has(tag)) continue;
        values.set(tag, { id: p['id'] ?? null, type: p['type'] ?? null, target: target ?? null, value: v as Json });
      }
    }
    if (values.size > 0) {
      from = { id: Number(d['id']), name: String(d['name'] ?? ''), values };
      break;
    }
  }
  const values: ParamUse['values'] = [];
  const missing: string[] = [];
  for (const t of tags) {
    const dv = from?.values.get(t.name);
    if (dv) values.push({ name: t.name, value: dv['value'] ?? null, from: 'dashboard' });
    else if (t.default !== null) values.push({ name: t.name, value: t.default, from: 'default' });
    else if (t.required) missing.push(`「${t.name}」（必須で、既定値もダッシュボードの値もない）`);
    else if (t.type !== 'dimension' && !t.optional) missing.push(`「${t.name}」（[[ ]] の外にあり、既定値もダッシュボードの値もない）`);
  }
  if (missing.length > 0) return { params: null, needsReview: `変数の値が決まらないので実行していません：${missing.join('、')}` };
  if (values.length === 0) return { params: null, needsReview: null };
  const usesDashboard = values.some((v) => v.from === 'dashboard');
  return {
    params: {
      source: usesDashboard ? 'dashboard' : 'default',
      ...(usesDashboard && from ? { dashboard: { id: from.id, name: from.name } } : {}),
      values,
      request: usesDashboard && from ? [...from.values.values()] : [],
    },
    needsReview: null,
  };
}

// SQL が参照する質問（{{#12}}）
export interface CardRef {
  id: number;
  name: string | null; // 参照先が見つからなければ null
  databaseId: number | null;
  databaseName: string | null;
}

export function cardRefs(card: JsonObject, cards: JsonObject[], dbName: (id: number) => string | undefined): CardRef[] {
  const byId = new Map(cards.map((c) => [c['id'], c]));
  const ids = Object.values(templateTags(card))
    .filter((t): t is JsonObject => isObj(t) && t['type'] === 'card' && typeof t['card-id'] === 'number')
    .map((t) => t['card-id'] as number);
  return [...new Set(ids)].sort((a, b) => a - b).map((id) => {
    const c = byId.get(id);
    const db = c && typeof c['database_id'] === 'number' ? c['database_id'] : null;
    return { id, name: c ? String(c['name'] ?? '') : null, databaseId: db, databaseName: db === null ? null : (dbName(db) ?? null) };
  });
}

// 参照先のうち、質問と別のデータソースを向いているもの
export const otherDbRefs = (databaseId: number | null, refs: CardRef[] | undefined): CardRef[] =>
  databaseId === null ? [] : (refs ?? []).filter((r) => r.databaseId !== null && r.databaseId !== databaseId);

export const refText = (r: CardRef) => `#${r.id} ${r.name ?? '（見つからない）'}${r.databaseId === null ? '' : `（${r.databaseName ?? `データソース ${r.databaseId}`}）`}`;

export const paramText = (p: ParamUse) =>
  `${p.source === 'dashboard' ? `ダッシュボード「${p.dashboard?.name ?? ''}」の値` : '既定値'}で実行（${p.values.map((v) => `${v.name}=${typeof v.value === 'string' ? v.value : JSON.stringify(v.value)}`).join('、')}）`;
