// 構成の出力（F-3）を比べる（3-2、#45）。画面で送ったサイトとスクリプトで送ったサイトのように、
// サーバーが振る ID が違うサイトどうしで、同じ構成になったかを確かめるのに使う（K-7 の裏取り）。
// 決めごと（docs/tool/config-export.md の「ID の持ち方と、除く項目」）：
// - サーバーが振る ID・entity_id・更新日時を除き、ID は names で名前に置き換えてから比べる（更新日時などは出力の段で除いてある）
// - 一覧（データソース・テーブル・列・質問など）は名前で引けるようにし、並びの違いを違いにしない
// 名前の置き換え方と比べ方は docs/tool/config-compare.md

import type { ConfigExport } from './configExport';
import type { Json, JsonObject } from './types';

type Kind = keyof ConfigExport['names'];

// 比べる形。一覧は名前 → 中身。ID は「種類:名前」に置き換えてある
export interface ComparableConfig {
  databases: Record<string, Json>;
  tables: Record<string, Json>; // 「データソース名/スキーマ.テーブル」→ 中身（列は fields に列の名前 → 中身）
  collections: Record<string, Json>;
  cards: Record<string, Json>;
  dashboards: Record<string, Json>;
  segments: Record<string, Json>;
  metrics: Record<string, Json>;
  permissions: { data: Record<string, Json>; collections: Record<string, Json> }; // グループ名 → データソース名・コレクション名 → 権限
}

export interface ConfigDiff {
  path: string; // 違う項目（例：cards["[比べる] 質問"].dataset_query.database）
  a: Json | undefined; // 片方にないときは undefined
  b: Json | undefined;
}

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number | string => (typeof v === 'number' && Number.isInteger(v)) || (typeof v === 'string' && /^\d+$/.test(v));

// ID を持つ項目と、その ID の種類
const ID_KEYS: Record<string, Kind> = {
  database_id: 'databases',
  db_id: 'databases',
  database: 'databases', // dataset_query.database
  table_id: 'tables',
  'source-table': 'tables',
  field_id: 'fields',
  fk_target_field_id: 'fields',
  human_readable_field_id: 'fields',
  fk_field_id: 'fields',
  'fk-field-id': 'fields',
  parent_id: 'fields', // 入れ子の列の親
  'source-field': 'fields',
  card_id: 'cards',
  'card-id': 'cards',
  'source-card': 'cards',
  dashboard_id: 'dashboards',
  collection_id: 'collections',
};
// MBQL の句の先頭と、2 つ目に入る ID の種類（["field", 12, {…}] など）
const CLAUSES: Record<string, Kind> = { field: 'fields', 'field-id': 'fields', segment: 'segments', metric: 'metrics' };
// 中身ではなく、どこかに入れる番号（区画の ID、列の別名の ID など）。比べない。
// 文字列の id（ダッシュボードの parameters[].id、template-tags の id など。画面や Metabase が作るときに振る UUID）も除く。
// フィルターと区画のつながりは、区画の parameter_mappings[].parameter_id で比べる
const DROP_KEYS = new Set(['id', 'entity_id']);
// サーバーがサイトごとにばらばらに決める項目。データソースを登録したときに、同期の時刻を散らすために乱数で決まる。比べない
export const SITE_CHOSEN_KEYS = ['metadata_sync_schedule', 'cache_field_values_schedule'] as const;
const SITE_CHOSEN = new Set<string>(SITE_CHOSEN_KEYS);

export function comparable(cfg: ConfigExport): ComparableConfig {
  // セグメント・メトリックは、付いているテーブルの名前を添える。付け替えでは旧のテーブルのものを残したまま、
  // 新のテーブルに同じ名前で作り直すので、名前だけでは旧のものと新のものを見分けられない
  const legacyNames = (xs: JsonObject[], plain: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(plain).map(([id, n]) => {
        const t = xs.find((x) => String(x['id']) === id)?.['table_id'];
        return [id, `${n} @ ${t === undefined || t === null ? '?' : (cfg.names.tables[String(t as number)] ?? `?${String(t as number)}`)}`];
      }),
    );
  const names = { ...cfg.names, segments: legacyNames(cfg.segments, cfg.names.segments), metrics: legacyNames(cfg.metrics, cfg.names.metrics) };
  const ref = (kind: Kind, id: number | string) => {
    const n = names[kind][String(id)];
    // 出力にない ID（対象外のもの、消したもの）は、番号のまま残して違いとして見えるようにする
    return n === undefined ? `${kind}:?${String(id)}` : `${kind}:${n}`;
  };
  // {{#12-name}} のような質問の参照（SQL の中の {{#12…}}、template-tags の名前の先頭の #12）
  const cardRef = (s: string) => s.replace(/^#(\d+)/, (_, id: string) => `#${ref('cards', id)}`);
  const sqlRefs = (s: string) => s.replace(/\{\{\s*#(\d+)/g, (_, id: string) => `{{#${ref('cards', id)}`);
  // 列の表示の設定の名前は JSON の文字列（'["ref",["field",12,null]]'）になっていることがある
  const key = (k: string) => {
    if (k.startsWith('[') || k.startsWith('{')) {
      try {
        return JSON.stringify(walk(JSON.parse(k) as Json, ''));
      } catch {
        return k;
      }
    }
    return cardRef(k);
  };

  const walk = (v: Json, parent: string): Json => {
    if (Array.isArray(v)) {
      const head = v[0];
      if (typeof head === 'string' && CLAUSES[head] && isId(v[1])) return [head, ref(CLAUSES[head]!, v[1]), ...v.slice(2).map((x) => walk(x, ''))];
      // 列の参照の新しい形 ["field", {…}, 12]（remap.ts と同じく、2 つ目の位置の ID も置き換える）
      if (head === 'field' && v.length >= 3 && isObj(v[1]) && isId(v[2])) return [head, walk(v[1], ''), ref('fields', v[2]), ...v.slice(3).map((x) => walk(x, ''))];
      // 結果の列（result_metadata）の id は列の ID
      if (parent === 'result_metadata') return v.map((x) => (isObj(x) ? walkObj(x, '', { id: 'fields' }) : walk(x, '')));
      if (parent === 'series') return v.map((x) => (isId(x) ? ref('cards', x) : walk(x, '')));
      return v.map((x) => walk(x, ''));
    }
    if (isObj(v)) return walkObj(v, parent);
    return v;
  };
  // tag：SQL の template-tags の中の 1 つ（name・display-name の先頭の #N を質問の名前にするのは、ここだけ）
  const walkObj = (o: JsonObject, _parent: string, extra: Record<string, Kind> = {}, tag = false): JsonObject => {
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(o)) {
      if (SITE_CHOSEN.has(k)) continue;
      const kind = extra[k] ?? ID_KEYS[k];
      if (kind && isId(x)) out[key(k)] = ref(kind, x);
      else if (k === 'source-table' && typeof x === 'string' && /^card__\d+$/.test(x)) out[k] = `card__${ref('cards', x.slice(6))}`;
      else if (DROP_KEYS.has(k) && (isId(x) || typeof x === 'string')) continue;
      else if (k === 'location' && typeof x === 'string') out[k] = x.split('/').map((p) => (isId(p) ? ref('collections', p) : p)).join('/');
      else if (typeof x === 'string' && k === 'query') out[k] = sqlRefs(x);
      else if (tag && typeof x === 'string' && (k === 'name' || k === 'display-name')) out[k] = cardRef(x);
      else if (k === 'template-tags' && isObj(x)) out[k] = Object.fromEntries(Object.entries(x).map(([n, t]) => [key(n), isObj(t) ? walkObj(t, '', {}, true) : walk(t as Json, '')]));
      else out[key(k)] = walk(x as Json, k);
    }
    return out;
  };

  // 一覧を「名前 → 中身」にする。同じ名前があれば、2 つ目から「名前 (2)」にする（並びは ID の順）
  const byName = (kind: Kind, xs: JsonObject[], body: (x: JsonObject) => Json = (x) => walk(x, '')) => {
    const out: Record<string, Json> = {};
    for (const x of xs) {
      const base = names[kind][String(x['id'])] ?? `?${String(x['id'])}`;
      let n = base;
      for (let i = 2; n in out; i++) n = `${base} (${i})`;
      out[n] = body(x);
    }
    return out;
  };
  const table = (t: JsonObject): Json => {
    const { fields, ...rest } = t;
    const fs: Record<string, Json> = {};
    for (const f of (fields as JsonObject[] | undefined) ?? []) fs[String(f['name'])] = walk(f, '');
    return { ...(walk(rest, '') as JsonObject), fields: fs };
  };
  // 区画は ID ではなく、置いた場所（行・列）と質問の名前の順に並べる
  const dashboard = (d: JsonObject): Json => {
    const w = walk(d, '') as JsonObject;
    const dcs = Array.isArray(w['dashcards']) ? [...(w['dashcards'] as JsonObject[])] : [];
    const order = (x: JsonObject) => [Number(x['row'] ?? 0), Number(x['col'] ?? 0), String(x['card_id'] ?? '')] as const;
    dcs.sort((a, b) => {
      const [p, q] = [order(a), order(b)];
      return p[0] - q[0] || p[1] - q[1] || p[2].localeCompare(q[2]);
    });
    return { ...w, dashcards: dcs };
  };
  // 権限：グループ → データソース（→ スキーマ → テーブル）→ 権限
  const perms = (g: Record<string, JsonObject>, inner: Kind) => {
    const out: Record<string, Json> = {};
    for (const [gid, per] of Object.entries(g)) {
      const o: JsonObject = {};
      for (const [id, p] of Object.entries(per)) o[id === 'root' ? 'root' : ref(inner, id)] = tablesIn(p as Json);
      out[ref('groups', gid)] = o;
    }
    return out;
  };
  // 権限の schemas の下の、テーブルの ID の名前
  const tablesIn = (p: Json, depth = 0): Json => {
    if (!isObj(p)) return p;
    const o: JsonObject = {};
    for (const [k, x] of Object.entries(p)) o[depth >= 2 && isId(k) ? ref('tables', k) : k] = tablesIn(x as Json, k === 'schemas' || depth >= 1 ? depth + 1 : 0);
    return o;
  };

  return {
    databases: byName('databases', cfg.databases),
    tables: byName('tables', cfg.tables, table),
    collections: byName('collections', cfg.collections),
    cards: byName('cards', cfg.cards),
    dashboards: byName('dashboards', cfg.dashboards, dashboard),
    segments: byName('segments', cfg.segments),
    metrics: byName('metrics', cfg.metrics),
    permissions: { data: perms(cfg.permissions.data, 'databases'), collections: perms(cfg.permissions.collections, 'collections') },
  };
}

// 比べる範囲を絞る。残すのは、databases に名前を挙げたデータソースと名前が prefix で始まるデータソース（とそのテーブル）、
// 名前が prefix で始まる質問・ダッシュボード・セグメント・メトリック、それらのデータソースへのデータの権限（どのグループのものも）。
// コレクションとその権限は比べない（付け替えで変えないため）
export function scopeConfig(c: ComparableConfig, s: { databases: string[]; prefix: string }): ComparableConfig {
  const db = (name: string) => s.databases.includes(name) || name.startsWith(s.prefix);
  const pick = (xs: Record<string, Json>, ok: (n: string) => boolean) => Object.fromEntries(Object.entries(xs).filter(([n]) => ok(n)));
  const tagged = (n: string) => n.startsWith(s.prefix);
  const data: Record<string, Json> = {};
  for (const [g, per] of Object.entries(c.permissions.data)) {
    const kept = pick(per as Record<string, Json>, (n) => db(n.replace(/^databases:/, '')));
    if (Object.keys(kept).length > 0) data[g] = kept;
  }
  return {
    databases: pick(c.databases, db),
    tables: pick(c.tables, (n) => db(n.slice(0, n.indexOf('/')))),
    collections: {},
    cards: pick(c.cards, tagged),
    dashboards: pick(c.dashboards, tagged),
    segments: pick(c.segments, tagged),
    metrics: pick(c.metrics, tagged),
    permissions: { data, collections: {} },
  };
}

// 2 つの構成の違いの一覧。オブジェクトは項目ごと、配列は位置ごとに比べる（長さが違えば、足りない側を undefined にする）
export function diffConfig(a: Json | undefined, b: Json | undefined, path = ''): ConfigDiff[] {
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: ConfigDiff[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) out.push(...diffConfig(a[i], b[i], `${path}[${i}]`));
    return out;
  }
  if (isObj(a) && isObj(b)) {
    const out: ConfigDiff[] = [];
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort())
      out.push(...diffConfig(a[k], b[k], /^[A-Za-z_][\w-]*$/.test(k) ? (path ? `${path}.${k}` : k) : `${path}[${JSON.stringify(k)}]`));
    return out;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [{ path, a, b }];
}

// 比べられる形にした 2 サイトの構成の違い
export const diffConfigs = (a: ComparableConfig, b: ComparableConfig): ConfigDiff[] => diffConfig(a as unknown as Json, b as unknown as Json);

// 違いを Markdown の表にする（PR に貼る用）。多いときは先頭 limit 件
export function diffTable(diffs: ConfigDiff[], labels: [string, string], limit = 50): string[] {
  if (diffs.length === 0) return ['違いはありません'];
  const cell = (v: Json | undefined) => (v === undefined ? '（なし）' : `\`${JSON.stringify(v).slice(0, 120).replace(/\|/g, '\\|')}\``);
  return [
    `| 項目 | ${labels[0]} | ${labels[1]} |`,
    '|---|---|---|',
    ...diffs.slice(0, limit).map((d) => `| \`${d.path.replace(/\|/g, '\\|')}\` | ${cell(d.a)} | ${cell(d.b)} |`),
    ...(diffs.length > limit ? [`（ほか ${diffs.length - limit} 件）`] : []),
  ];
}
