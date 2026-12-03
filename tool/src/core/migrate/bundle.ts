// 旧環境から読み出した中身（Python の export が書き出すフォルダと同じ中身）。
// Python で書き出したフォルダを読み込めるように、ファイル名と中身の形を Python に合わせる。

import type { Json, JsonObject } from '../types';

export interface ExportMeta {
  exported_at: string;
  source_url: string;
  version: string | null;
}

export interface ExportBundle {
  meta: ExportMeta;
  settings: JsonObject;
  databases: JsonObject[];
  metadata: Record<string, JsonObject>; // DB の ID → GET /api/database/:id/metadata（details は除く）
  groups: JsonObject[];
  users: JsonObject[];
  collections: JsonObject[];
  snippets: JsonObject[];
  segments: JsonObject[];
  metrics: JsonObject[];
  cards: JsonObject[];
  dashboards: JsonObject[];
  excluded: JsonObject[] | null; // 古い版の Python の export にはない
  pulses: JsonObject[] | null;
  alerts: JsonObject[] | null;
  collection_graph: JsonObject | null;
  permissions_graph: JsonObject | null;
  old_row_counts: Record<string, JsonObject> | null; // 旧環境で質問を実行した結果（任意）
}

// アプリで保存する 1 つの JSON の形。Python のフォルダのファイル名 → 中身
export const BUNDLE_FORMAT = 'metabase-migration-export';

// 移す設定（Python の SETTING_KEYS と同じ）
export const SETTING_KEYS = [
  'site-name',
  'site-locale',
  'report-timezone',
  'start-of-week',
  'custom-formatting',
  'humanization-strategy',
  'enable-nested-queries',
  'enable-xrays',
  'enable-public-sharing',
  'custom-geojson',
  'breakout-bins-num',
  'breakout-bin-width',
  'aggregated-query-row-limit',
  'unaggregated-query-row-limit',
  'csv-field-separator',
  'admin-email',
];

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// 設定のうち移すものだけを選ぶ。地図（GeoJSON）は自分で足したものだけ
export function pickSettings(list: { key: string; value?: Json }[]): JsonObject {
  const all = new Map(list.map((s) => [s.key, s.value ?? null]));
  const out: JsonObject = {};
  for (const k of SETTING_KEYS) {
    const v = all.get(k);
    if (v !== undefined && v !== null) out[k] = v;
  }
  const geo = out['custom-geojson'];
  if (isObj(geo)) {
    const custom: JsonObject = {};
    for (const [k, v] of Object.entries(geo)) if (!(isObj(v) && v['builtin'])) custom[k] = v;
    if (Object.keys(custom).length > 0) out['custom-geojson'] = custom;
    else delete out['custom-geojson'];
  }
  return out;
}

// ---------------------------------------------------------------------------
// 接続設定の秘密の値を伏せる（Python の redact_inline・database_summary と同じ）
// ---------------------------------------------------------------------------
export const SECRET_KEY = /pass|pwd|secret|token|key|cert|private|credential|auth|json|service-account/i;
const INLINE_SECRET = /([\w.-]*(?:password|passwd|pwd|secret|token)[\w.-]*\s*=\s*)[^;&\s]*/gi;
const URI_SECRET = /(:\/\/[^:/@\s]*:)[^@/\s]*(@)/g;

export function redactInline(v: Json): Json {
  if (typeof v === 'string') return v.replace(INLINE_SECRET, '$1***').replace(URI_SECRET, '$1***$2');
  if (Array.isArray(v)) return v.map(redactInline);
  if (isObj(v)) {
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? '***' : redactInline(x);
    return out;
  }
  return v;
}

const DB_KEYS = [
  'id',
  'name',
  'engine',
  'description',
  'timezone',
  'is_full_sync',
  'is_on_demand',
  'auto_run_queries',
  'metadata_sync_schedule',
  'cache_field_values_schedule',
  'cache_ttl',
  'refingerprint',
  'dbms_version',
  'is_sample',
  'created_at',
  'updated_at',
];

export function databaseSummary(d: JsonObject): JsonObject {
  const raw = isObj(d['details']) ? d['details'] : {};
  const details: JsonObject = {};
  for (const [k, v] of Object.entries(raw)) if (!SECRET_KEY.test(k)) details[k] = redactInline(v);
  const out: JsonObject = {};
  for (const k of DB_KEYS) if (k in d) out[k] = d[k] ?? null;
  out['details'] = details;
  out['redacted_keys'] = Object.keys(raw)
    .filter((k) => SECRET_KEY.test(k))
    .sort();
  return out;
}

// ---------------------------------------------------------------------------
// 移すコレクションを選ぶ（個人用とその下、アーカイブ、ゴミ箱、名前空間つきは除く）
// ---------------------------------------------------------------------------
export function pickCollections(all: JsonObject[]): { kept: JsonObject[]; others: JsonObject[] } {
  const depth = (c: JsonObject) => (String(c['location'] ?? '/').match(/\//g) ?? []).length;
  const sorted = all.filter((c) => typeof c['id'] === 'number').sort((a, b) => depth(a) - depth(b));
  const kept: JsonObject[] = [];
  const ids = new Set<number>();
  for (const c of sorted) {
    if (c['personal_owner_id'] || c['is_personal'] || c['archived'] || c['type'] === 'trash') continue;
    if (c['namespace']) continue;
    const ancestors = String(c['location'] ?? '/')
      .split('/')
      .filter(Boolean)
      .map(Number);
    if (ancestors.some((a) => !ids.has(a))) continue; // 親が対象外なら、その下も対象外
    ids.add(c['id'] as number);
    kept.push(c);
  }
  return { kept, others: sorted.filter((c) => !ids.has(c['id'] as number)) };
}

// 対象外にしたもの（棚卸しの一覧に載せる）。Python の excluded.json と同じ形
export function excludedItems(
  skippedCards: JsonObject[],
  skippedDashboards: JsonObject[],
  otherCollections: JsonObject[],
): JsonObject[] {
  const personal = new Map(otherCollections.map((c) => [c['id'] as number, c]));
  const reason = '個人用コレクションなど、移行の対象外のコレクションにある';
  const one = (kind: string, x: JsonObject): JsonObject => ({
    kind,
    id: x['id'] ?? null,
    name: x['name'] ?? null,
    collection_id: x['collection_id'] ?? null,
    collection_name: (personal.get(x['collection_id'] as number)?.['name'] as Json) ?? null,
    reason,
  });
  return [
    ...skippedCards.map((x) => one('card', x)),
    ...skippedDashboards.map((x) => one('dashboard', x)),
    ...otherCollections
      .filter((c) => !c['archived'])
      .map((c) => ({
        kind: 'collection',
        id: c['id'] ?? null,
        name: c['name'] ?? null,
        collection_id: null,
        collection_name: null,
        reason: '個人用コレクション、またはその下のコレクション',
      })),
  ];
}

// ---------------------------------------------------------------------------
// 保存と読み込み
// ---------------------------------------------------------------------------

// Python のフォルダのファイル名 → 中身
export function bundleToFiles(b: ExportBundle): Record<string, Json> {
  const files: Record<string, Json> = {
    'meta.json': b.meta as unknown as Json,
    'settings.json': b.settings,
    'databases.json': b.databases,
    'groups.json': b.groups,
    'users.json': b.users,
    'collections.json': b.collections,
    'snippets.json': b.snippets,
    'segments.json': b.segments,
    'metrics.json': b.metrics,
    'cards.json': b.cards,
    'dashboards.json': b.dashboards,
  };
  for (const [id, md] of Object.entries(b.metadata)) files[`metadata_db${id}.json`] = md;
  if (b.excluded) files['excluded.json'] = b.excluded;
  if (b.pulses) files['pulses.json'] = b.pulses;
  if (b.alerts) files['alerts.json'] = b.alerts;
  if (b.collection_graph) files['collection_graph.json'] = b.collection_graph;
  if (b.permissions_graph) files['permissions_graph.json'] = b.permissions_graph;
  if (b.old_row_counts) files['old_row_counts.json'] = b.old_row_counts as unknown as Json;
  return files;
}

export class BundleError extends Error {}

// ファイル名 → 中身 から組み立てる。Python で書き出したフォルダ（の中の JSON）もこれで読む
export function bundleFromFiles(files: Record<string, Json>): ExportBundle {
  const meta = files['meta.json'];
  if (!isObj(meta)) throw new BundleError('meta.json がありません。旧環境から書き出したフォルダか、この画面で保存した JSON を選んでください');
  const list = (name: string, required = true): JsonObject[] | null => {
    const v = files[name];
    if (v === undefined) {
      if (required) throw new BundleError(`${name} がありません`);
      return null;
    }
    if (!Array.isArray(v)) throw new BundleError(`${name} の形が違います（配列ではありません）`);
    return v.filter(isObj);
  };
  const obj = (name: string): JsonObject | null => (isObj(files[name]) ? (files[name] as JsonObject) : null);
  const databases = list('databases.json')!;
  const metadata: Record<string, JsonObject> = {};
  for (const d of databases) {
    const md = files[`metadata_db${String(d['id'])}.json`];
    if (isObj(md)) metadata[String(d['id'])] = md;
  }
  return {
    meta: {
      exported_at: String(meta['exported_at'] ?? ''),
      source_url: String(meta['source_url'] ?? ''),
      version: typeof meta['version'] === 'string' ? meta['version'] : null,
    },
    settings: obj('settings.json') ?? {},
    databases,
    metadata,
    groups: list('groups.json')!,
    users: list('users.json')!,
    collections: list('collections.json')!,
    snippets: list('snippets.json', false) ?? [],
    segments: list('segments.json', false) ?? [],
    metrics: list('metrics.json', false) ?? [],
    cards: list('cards.json')!,
    dashboards: list('dashboards.json')!,
    excluded: list('excluded.json', false),
    pulses: list('pulses.json', false),
    alerts: list('alerts.json', false),
    collection_graph: obj('collection_graph.json'),
    permissions_graph: obj('permissions_graph.json'),
    old_row_counts: obj('old_row_counts.json') as Record<string, JsonObject> | null,
  };
}

// この画面で保存する 1 つの JSON
export const bundleToJson = (b: ExportBundle) => ({ format: BUNDLE_FORMAT, files: bundleToFiles(b) });

export function bundleFromJson(text: string): ExportBundle {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new BundleError('JSON として読めません');
  }
  if (!isObj(j) || j['format'] !== BUNDLE_FORMAT || !isObj(j['files']))
    throw new BundleError('この画面で保存した、旧環境の読み出しの JSON ではありません');
  return bundleFromFiles(j['files']);
}

// 件数のまとめ（画面に出す）
export function bundleCounts(b: ExportBundle): [string, number][] {
  return [
    ['データソース', b.databases.length],
    ['コレクション', b.collections.length],
    ['質問・モデル', b.cards.length],
    ['ダッシュボード', b.dashboards.length],
    ['セグメント', b.segments.length],
    ['メトリック', b.metrics.length],
    ['SQL スニペット', b.snippets.length],
    ['グループ', b.groups.length],
    ['ユーザー', b.users.length],
    ['購読', b.pulses?.length ?? 0],
    ['アラート', b.alerts?.length ?? 0],
    ['対象外', b.excluded?.length ?? 0],
  ];
}
