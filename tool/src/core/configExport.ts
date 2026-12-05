// 構成の出力（F-3、計画 2-4）。サイトの構成を K-5 の範囲だけ 1 つの JSON にまとめる。
// 用途は棚卸し・差分確認・付け替えの事前記録に限る。ここから元に戻すことはしない（K-5。元に戻すのは実行記録）。
// 読み出し（api/configRead.ts）から受け取った応答を、ここ（純粋関数）で絞り込み・秘密情報の除去・並べ替えをする。
// 形と決めごと（ID の持ち方、除く項目）は docs/tool/config-export.md。

import type { SiteInfo } from './backup';
import { fingerprint } from './guards';
import { databaseSummary, pickCollections, SECRET_KEY } from './migrate/bundle';
import type { Json, JsonObject } from './types';

// 読み出したままの応答（K-5 の範囲。ユーザー・サイト設定は読まない）
export interface RawConfig {
  version: string;
  databases: JsonObject[]; // GET /api/database
  metadata: Record<string, JsonObject>; // DB の ID → GET /api/database/:id/metadata
  collections: JsonObject[]; // GET /api/collection
  cards: JsonObject[]; // GET /api/card/:id（一覧で絞ったもの）
  dashboards: JsonObject[]; // GET /api/dashboard/:id
  segments: JsonObject[];
  metrics: JsonObject[];
  groups: JsonObject[]; // GET /api/permissions/group（名前だけを使う。R6）
  permissionsGraph: JsonObject; // GET /api/permissions/graph（0.48 の旧形式）
  collectionGraph: JsonObject; // GET /api/collection/graph
  // 対象外のコレクションにあるので、中身を読まなかった質問・ダッシュボードの数（読み出しの段で数える）
  skipped?: { cards: number; dashboards: number };
}

export interface ConfigExport {
  kind: 'metabase-config-export';
  version: 1;
  exportedAt: string;
  site: SiteInfo;
  metabaseVersion: string;
  notes: string[];
  databases: JsonObject[];
  tables: JsonObject[]; // データソースごとのテーブル（列を含む）。table.db_id で引く
  collections: JsonObject[];
  cards: JsonObject[];
  dashboards: JsonObject[];
  segments: JsonObject[];
  metrics: JsonObject[];
  permissions: {
    format: 'v0.48';
    groups: { id: number; name: string }[]; // グループ名だけ（メンバーは出さない。R6）
    data: Record<string, JsonObject>; // グループの ID → データソースの ID → 権限（読み出したまま）
    collections: Record<string, JsonObject>; // グループの ID → コレクションの ID（root を含む）→ read / write / none
  };
  // ID → 出力した中身の指紋（F-4、4-1b）。出力を直して読み込むとき、直した項目（指紋が違う）と、
  // 出力のあとにサイトで変わったもの（今の中身の指紋が違う）を見分けるのに使う。毎回変わる項目は除いた中身なので、同じ構成なら同じ値
  // 権限（permissions）は、グループとデータソース（コレクション）の組ごと（"グループの ID/データソースの ID"）
  fingerprints: Record<FingerprintKind, Record<string, string>> & { permissions: Record<PermissionList, Record<string, string>> };
  // ID → 名前。差分確認（3-2）で、ID が違うものを名前で突き合わせるのに使う
  names: Record<'databases' | 'tables' | 'fields' | 'collections' | 'cards' | 'dashboards' | 'segments' | 'metrics' | 'groups', Record<string, string>>;
  excluded: { collections: number; cards: number; dashboards: number; reason: string };
}

export type FingerprintKind = 'collections' | 'cards' | 'dashboards' | 'segments' | 'metrics';
export const FINGERPRINT_KINDS: readonly FingerprintKind[] = ['collections', 'cards', 'dashboards', 'segments', 'metrics'];
export type PermissionList = 'data' | 'collections';
// 権限の指紋：グループ → 相手 → 値 を、"グループ/相手" → 値の指紋 にする
export const permissionFingerprints = (p: Record<string, JsonObject>): Record<string, string> =>
  Object.fromEntries(Object.entries(p).flatMap(([g, ts]) => Object.entries(ts).map(([t, v]) => [`${g}/${t}`, fingerprint(canonical(v))])));

// 毎回変わる項目・見る人で変わる項目・ほかの項目の写し。どの深さにあっても除く
export const VOLATILE_KEYS = [
  'created_at',
  'updated_at',
  'last-edit-info',
  'last_query_start',
  'last_used_at',
  'last_analyzed',
  'average_query_time',
  'view_count',
  'cache_invalidated_at',
  'initial_sync_status',
  'fingerprint',
  'fingerprint_version',
  'can_write',
  'can-manage',
  'can_upload',
  'dashboard_count',
  'parameter_usage_count',
  'moderation_reviews',
  'metabase_version',
  'param_values',
  'param_fields',
  'schedules',
] as const;

// 人に当たる項目（K-5 の範囲外。ユーザーは出さない）と、公開リンクの鍵
export const PERSONAL_KEYS = ['creator', 'creator_id', 'made_public_by_id', 'personal_owner_id', 'public_uuid'] as const;

const DROP = new Set<string>([...VOLATILE_KEYS, ...PERSONAL_KEYS]);

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// 除く項目を取り、オブジェクトの項目を名前順に並べる（同じ構成なら同じ文字列になる）。
// 配列の並びは変えない（列の並びなど、意味のある並びがあるため）。一覧の並びは buildConfigExport で ID 順にする
export function canonical(v: Json, drop: Set<string> = DROP): Json {
  if (Array.isArray(v)) return v.map((x) => canonical(x, drop));
  if (isObj(v)) {
    const out: JsonObject = {};
    for (const k of Object.keys(v).sort()) if (!drop.has(k)) out[k] = canonical(v[k] as Json, drop);
    return out;
  }
  return v;
}

// ID の順に並べる（一覧の並びを、読み出した順によらず決める）
const byId = <T extends Json>(xs: T[]): T[] => [...xs].sort((a, b) => Number((a as JsonObject)['id']) - Number((b as JsonObject)['id']));

// 項目をいくつか除いたもの
const without = (o: JsonObject, keys: string[]): JsonObject => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

// 質問 1 件を、出力の形にする（GET /api/card/:id の応答から。F-4 で今の中身と比べるときも同じ形にする）
export const exportedCard = (x: JsonObject) => canonical(without(x, ['collection'])) as JsonObject;

// ダッシュボード 1 件を、出力の形にする（GET /api/dashboard/:id の応答から）。区画に載せた質問の写し（card と、系列の series）は
// ID だけにする（質問は cards にある。系列の順は変えない）。写しには、対象外のコレクションの質問の定義やコレクションの名前が入っていることがある
export const exportedDashboard = (d: JsonObject) =>
  canonical({
    ...without(d, ['collection']),
    dashcards: byId(((d['dashcards'] as JsonObject[] | undefined) ?? []).map((dc) => ({ ...without(dc, ['card', 'series']), series: seriesIds(dc['series']) }))),
  }) as JsonObject;

// コレクション 1 件を、出力の形にする。出力は一覧（GET /api/collection）から作るので、1 件を読んだ応答（GET /api/collection/:id）に
// だけある項目（親の ID・祖先の写し）は除く（F-4 で今の中身と比べるとき、同じ形にする）
export const exportedCollection = (x: JsonObject) => canonical(without(x, ['effective_ancestors', 'effective_location', 'parent_id'])) as JsonObject;

// セグメント・メトリック 1 件を、出力の形にする。一覧（GET /api/segment・/api/metric）にだけある項目（定義を文にしたもの
// definition_description、メトリックの database_id）と、テーブルの写し（table）は除く（F-4 で 1 件を読んだ応答と比べるとき、同じ形にする）
export const exportedLegacy = (x: JsonObject) => canonical(without(x, ['table', 'definition_description', 'database_id'])) as JsonObject;

// 出力の 1 件の指紋（出力の形にしたものから取る）
export const entryFingerprint = (x: JsonObject) => fingerprint(canonical(x));

const str = (v: Json | undefined) => (v === null || v === undefined ? '' : String(v));

export const PERMISSION_NOTES = [
  '権限は Metabase 0.48 の旧形式です。データの権限は data の native（SQL を書けるか：write / none）と schemas（データを見られるか：all / none / スキーマ・テーブルごと）で表します。新しい版の形式（view-data・create-queries）とは違います',
  'OSS 版では、download（ダウンロード）・data-model（データモデルの編集）・details（データソースの管理）の権限と、行単位の制限（sandboxed）・block は変えられません（有料版の機能）。読み出したとおりに残していますが、OSS 版の画面と API では変えられない値です',
  '権限にはグループの名前だけを添えています。グループのメンバーは出していません（R6）',
];

export const EXPORT_NOTES = [
  'この出力は棚卸し・差分確認・付け替えの事前記録のためのものです。ここから元に戻すことはできません（K-5）。元に戻すのは実行記録（付け替えの「元に戻す」）で行います',
  '秘密情報（データソースのパスワードなど）は含めていません。伏せた接続設定の項目の名前は databases[].redacted_keys にあります',
  'fingerprints は、この出力を手で直して読み込むとき（F-4）に、直した項目と出力のあとにサイトで変わったものを見分けるための指紋です。書き換えないでください（docs/tool/f4-changes.md）',
  '毎回変わる項目（作成・更新日時、同期の状態、見る人で変わる項目など）と、人に当たる項目（作成者など）は除いています。ID は Metabase の ID のままで、names に ID と名前の対応を入れています（docs/tool/config-export.md）',
  ...PERMISSION_NOTES,
];

// 読み出したものから、出力を作る
export function buildConfigExport(raw: RawConfig, site: SiteInfo, now: Date): ConfigExport {
  const auditIds = new Set(raw.databases.filter((d) => d['is_audit']).map((d) => d['id']));
  const dbs = raw.databases.filter((d) => !d['is_audit']);
  const dbIds = new Set(dbs.map((d) => String(d['id'])));
  const dbName = new Map(dbs.map((d) => [String(d['id']), str(d['name'])]));

  // テーブルと列（接続設定 details はメタデータからは除く。データソースの一覧に、秘密の値を除いて残す）
  const tables: JsonObject[] = [];
  for (const [id, md] of Object.entries(raw.metadata)) {
    if (!dbIds.has(id)) continue;
    for (const t of (md['tables'] as JsonObject[] | undefined) ?? [])
      tables.push({ ...without(t, ['segments', 'metrics', 'db']), fields: byId((t['fields'] as JsonObject[] | undefined) ?? []) });
  }
  const tableIds = new Set(tables.map((t) => t['id']));

  const { kept, others } = pickCollections(raw.collections);
  const colIds = new Set(kept.map((c) => c['id'] as number));
  const inScope = (id: Json | undefined) => id === null || id === undefined || colIds.has(id as number);
  // 監査用データソースの質問も出さない（データソース・テーブルを出さないので、参照先がなくなる）
  const cards = raw.cards.filter((c) => !c['archived'] && inScope(c['collection_id']) && !auditIds.has(c['database_id'] ?? null));
  const dashboards = raw.dashboards.filter((d) => !d['archived'] && inScope(d['collection_id']));
  const legacy = (xs: JsonObject[]) => xs.filter((x) => !x['archived'] && tableIds.has(x['table_id'] ?? null));

  const groups = raw.groups.filter((g) => typeof g['id'] === 'number').map((g) => ({ id: g['id'] as number, name: str(g['name']) }));
  // 権限は、出力するデータソース・コレクションの分だけ（監査用・個人用は除く）
  const dataGraph = isObj(raw.permissionsGraph['groups']) ? raw.permissionsGraph['groups'] : {};
  const colGraph = isObj(raw.collectionGraph['groups']) ? raw.collectionGraph['groups'] : {};
  const data: Record<string, JsonObject> = {};
  for (const [g, perDb] of Object.entries(dataGraph))
    if (isObj(perDb)) data[g] = Object.fromEntries(Object.entries(perDb).filter(([d]) => dbIds.has(d)));
  const colPerms: Record<string, JsonObject> = {};
  for (const [g, perCol] of Object.entries(colGraph))
    if (isObj(perCol)) colPerms[g] = Object.fromEntries(Object.entries(perCol).filter(([c]) => c === 'root' || colIds.has(Number(c))));

  const names: ConfigExport['names'] = {
    databases: Object.fromEntries(dbName),
    tables: {},
    fields: {},
    collections: Object.fromEntries(kept.map((c) => [String(c['id']), str(c['name'])])),
    cards: Object.fromEntries(cards.map((c) => [String(c['id']), str(c['name'])])),
    dashboards: Object.fromEntries(dashboards.map((d) => [String(d['id']), str(d['name'])])),
    segments: Object.fromEntries(legacy(raw.segments).map((x) => [String(x['id']), str(x['name'])])),
    metrics: Object.fromEntries(legacy(raw.metrics).map((x) => [String(x['id']), str(x['name'])])),
    groups: Object.fromEntries(groups.map((g) => [String(g.id), g.name])),
  };
  for (const t of tables) {
    const tn = `${dbName.get(str(t['db_id'])) ?? str(t['db_id'])}/${t['schema'] ? `${str(t['schema'])}.` : ''}${str(t['name'])}`;
    names.tables[str(t['id'])] = tn;
    for (const f of (t['fields'] as JsonObject[] | undefined) ?? []) names.fields[str(f['id'])] = `${tn}.${str(f['name'])}`;
  }

  const c = <T extends Json>(v: T) => canonical(v) as T;
  const out: ConfigExport = {
    kind: 'metabase-config-export',
    version: 1,
    exportedAt: now.toISOString(),
    site,
    metabaseVersion: raw.version,
    notes: EXPORT_NOTES,
    // 接続設定は秘密の値を除く（bundle.ts の databaseSummary：パスワードなどの項目を除き、文字列の中の password=… も伏せる）
    databases: c(byId(dbs.map((d) => without(databaseSummary(d), ['tables'])))),
    tables: c(byId(tables)),
    collections: byId(kept.map(exportedCollection)),
    cards: byId(cards.map(exportedCard)),
    dashboards: byId(dashboards.map(exportedDashboard)),
    segments: byId(legacy(raw.segments).map(exportedLegacy)),
    metrics: byId(legacy(raw.metrics).map(exportedLegacy)),
    fingerprints: { collections: {}, cards: {}, dashboards: {}, segments: {}, metrics: {}, permissions: { data: {}, collections: {} } },
    permissions: { format: 'v0.48', groups: byId(groups as unknown as JsonObject[]) as unknown as { id: number; name: string }[], data: c(data), collections: c(colPerms) },
    names,
    excluded: {
      collections: others.filter((x) => !x['archived']).length,
      cards: raw.cards.filter((x) => !x['archived'] && !cards.includes(x)).length + (raw.skipped?.cards ?? 0),
      dashboards: raw.dashboards.filter((x) => !x['archived'] && !inScope(x['collection_id'])).length + (raw.skipped?.dashboards ?? 0),
      reason: '個人用コレクションなど対象外のコレクション（ゴミ箱・名前空間つきを含む）とその中身、監査用データソースの質問（人に当たるもの・範囲外のものは出さない）',
    },
  };
  for (const k of FINGERPRINT_KINDS) out.fingerprints[k] = Object.fromEntries(out[k].map((x) => [String(x['id']), entryFingerprint(x)]));
  out.fingerprints.permissions = { data: permissionFingerprints(out.permissions.data), collections: permissionFingerprints(out.permissions.collections) };
  return out;
}

// 出力に秘密情報が残っていないかを確かめる（保存する前の関門。テストでも使う）。
// - データソースの接続設定（databases[].details）に、秘密らしい名前の項目が伏せていない値のまま残っていないか（名前は bundle.ts と同じ）
// - 接続設定の文字列に、伏せていない password=… や ://user:pass@ が残っていないか
// - Metabase が伏せたパスワードの印（**MetabasePass**）や、渡された値（パスワードなど）がどこかに入っていないか
const UNMASKED_INLINE = /[\w.-]*(?:password|passwd|pwd|secret|token)[\w.-]*\s*=\s*(?!\*\*\*(?:[;&\s]|$))[^;&\s]+/i;
const UNMASKED_URI = /:\/\/[^:/@\s]*:(?!\*\*\*@)[^@/\s]+@/;
export function secretProblems(out: ConfigExport, known: string[] = []): string[] {
  const problems: string[] = [];
  const walk = (v: Json, path: string) => {
    if (typeof v === 'string') {
      if (UNMASKED_INLINE.test(v) || UNMASKED_URI.test(v)) problems.push(`${path} に伏せていない認証情報が残っています`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObj(v))
      for (const [k, x] of Object.entries(v)) {
        if (SECRET_KEY.test(k) && x !== '***') problems.push(`${path}.${k} に秘密らしい項目が残っています`);
        else walk(x as Json, `${path}.${k}`);
      }
  };
  out.databases.forEach((d, i) => walk((d['details'] ?? null) as Json, `$.databases[${i}].details`));
  const text = JSON.stringify(out);
  for (const s of known) if (s && text.includes(s)) problems.push('渡された秘密の値が出力に入っています');
  if (text.includes('**MetabasePass**')) problems.push('Metabase が伏せたパスワードの印（**MetabasePass**）が残っています');
  return problems;
}

// 系列（series）の質問を ID だけにする。並びは変えない
function seriesIds(v: Json | undefined): number[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => (typeof x === 'number' ? [x] : isObj(x) && typeof x['id'] === 'number' ? [x['id']] : []));
}
