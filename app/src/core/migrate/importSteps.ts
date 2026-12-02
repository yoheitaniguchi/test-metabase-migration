// 環境の移行：新環境に登録する中身を組み立てる部分のうち、Metabase を呼ばないもの（Python の import と同じ動き）。
// メタデータの対応づけ、グループの見分け、権限の付け替え、移す前の見積もり。

import type { Json, JsonObject } from '../types';
import type { ExportBundle } from './bundle';
import { IdMap, cardDb, isInt, isObj } from './idmap';

export type DbMap = Map<number, number>; // 旧 DB の ID → 新 DB の ID

// ---------------------------------------------------------------------------
// メタデータ（テーブルと列）
// ---------------------------------------------------------------------------
export const TABLE_KEYS = ['display_name', 'description', 'visibility_type', 'entity_type', 'caveats', 'points_of_interest'];
export const FIELD_KEYS = [
  'display_name',
  'description',
  'semantic_type',
  'visibility_type',
  'has_field_values',
  'settings',
  'coercion_strategy',
  'fk_target_field_id',
  'caveats',
  'points_of_interest',
];

const tablesOf = (md: JsonObject | undefined | null): JsonObject[] =>
  Array.isArray(md?.['tables']) ? (md['tables'] as Json[]).filter(isObj) : [];
const fieldsOf = (t: JsonObject): JsonObject[] => (Array.isArray(t['fields']) ? (t['fields'] as Json[]).filter(isObj) : []);
const schemaOf = (t: JsonObject) => (t['schema'] ?? null) as string | null;

// 列を見分ける鍵：(スキーマ, テーブル名, 入れ子の列の道筋 または 列名)
export function fieldKey(t: JsonObject, f: JsonObject): string {
  const path = Array.isArray(f['nfc_path']) && f['nfc_path'].length > 0 ? f['nfc_path'] : String(f['name']);
  return JSON.stringify([schemaOf(t), t['name'], path]);
}
const tableKey = (t: JsonObject) => JSON.stringify([schemaOf(t), t['name']]);

export interface MetadataMatch {
  oldDb: number;
  newDb: number;
  tables: number; // 旧 DB のテーブルの数
  matchedTables: number;
  missingTables: string[]; // 新 DB にないテーブル（スキーマ.名前）
  missingFields: string[]; // 新 DB にない列（テーブル.列）
}

// 旧と新のテーブル・列を、スキーマと名前で対応づけて、対応表に入れる
export function matchMetadata(oldDb: number, newDb: number, oldMd: JsonObject, newMd: JsonObject, ids: IdMap): MetadataMatch {
  const newTables = new Map(tablesOf(newMd).map((t) => [tableKey(t), t]));
  const newFields = new Map<string, JsonObject>();
  for (const t of tablesOf(newMd)) for (const f of fieldsOf(t)) newFields.set(fieldKey(t, f), f);
  const missingTables: string[] = [];
  const missingFields: string[] = [];
  const old = tablesOf(oldMd);
  for (const t of old) {
    const nt = newTables.get(tableKey(t));
    if (!nt) {
      missingTables.push(`${String(schemaOf(t))}.${String(t['name'])}`);
      // 前の記録に残っている対応（新 DB から消えた、または別の新 DB を選び直した）は外す
      ids.m.table.delete(t['id'] as number);
      for (const f of fieldsOf(t)) ids.m.field.delete(f['id'] as number);
      continue;
    }
    ids.m.table.set(t['id'] as number, nt['id'] as number);
    for (const f of fieldsOf(t)) {
      const nf = newFields.get(fieldKey(t, f));
      if (nf) ids.m.field.set(f['id'] as number, nf['id'] as number);
      else {
        missingFields.push(`${String(t['name'])}.${String(f['name'])}`);
        ids.m.field.delete(f['id'] as number);
      }
    }
  }
  ids.onChange?.();
  return { oldDb, newDb, tables: old.length, matchedTables: old.length - missingTables.length, missingTables, missingFields };
}

// Python の == と同じ比べ方（辞書のキーの順は見ない）
export function same(a: Json | undefined, b: Json | undefined): boolean {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => same(v, b[i]));
  }
  if (isObj(a) || isObj(b)) {
    if (!isObj(a) || !isObj(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => k in b && same(a[k], b[k]));
  }
  return a === b;
}

export interface MetadataUpdate {
  kind: 'table' | 'field';
  id: number; // 新環境の ID
  label: string;
  body: JsonObject;
}

// 旧環境で手を入れたメタデータ（表示名・説明・種類など）のうち、新環境と違うものを集める
export function metadataUpdates(oldMd: JsonObject, newMd: JsonObject, ids: IdMap): MetadataUpdate[] {
  const newTables = new Map(tablesOf(newMd).map((t) => [t['id'] as number, t]));
  const newFields = new Map(tablesOf(newMd).flatMap((t) => fieldsOf(t).map((f) => [f['id'] as number, f] as const)));
  const out: MetadataUpdate[] = [];
  for (const t of tablesOf(oldMd)) {
    if (!ids.has('table', t['id'] as number)) continue;
    const nt = newTables.get(ids.m.table.get(t['id'] as number)!);
    if (!nt) continue; // 対応表にあっても、新 DB に今はない

    const body: JsonObject = {};
    for (const k of TABLE_KEYS) if (k in t && t[k] !== null && !same(t[k], nt[k])) body[k] = t[k]!;
    if (Object.keys(body).length > 0) out.push({ kind: 'table', id: nt['id'] as number, label: String(t['name']), body });
    for (const f of fieldsOf(t)) {
      if (!ids.has('field', f['id'] as number)) continue;
      const nf = newFields.get(ids.m.field.get(f['id'] as number)!);
      if (!nf) continue;
      const fb: JsonObject = {};
      for (const k of FIELD_KEYS) {
        if (!(k in f)) continue;
        let v = f[k]!;
        if (v === null) continue; // 既定値（null）は送らない（版によっては null を受け付けない）
        if (k === 'fk_target_field_id') {
          if (!isInt(v) || !ids.has('field', v)) {
            ids.warnings.push(
              `列 ${String(t['name'])}.${String(f['name'])}: 外部キーの参照先の列が新DBにないので、外部キーの設定は移していません`,
            );
            continue;
          }
          v = ids.m.field.get(v)!;
        }
        if (!same(v, nf[k])) fb[k] = v;
      }
      if (Object.keys(fb).length > 0) out.push({ kind: 'field', id: nf['id'] as number, label: `${String(t['name'])}.${String(f['name'])}`, body: fb });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// グループ
// ---------------------------------------------------------------------------
// 最初からあるグループ（管理者・全員）の ID。新しい版は magic_group_type で示し、
// v0.48 などは magic_group_type を返さないので、決まった ID（管理者 2、全員 1）と名前で見分ける
const FIXED_GROUPS: Record<number, [string, string]> = { 2: ['admin', 'Administrators'], 1: ['all-internal-users', 'All Users'] };

export function groupKind(g: JsonObject, groups: JsonObject[]): string | null {
  if (groups.some((x) => !!x['magic_group_type'])) return (g['magic_group_type'] as string | null | undefined) ?? null;
  const fixed = FIXED_GROUPS[g['id'] as number];
  if (fixed && g['name'] === fixed[1]) return fixed[0];
  return null;
}

export const adminGroupIds = (groups: JsonObject[]) =>
  new Set(groups.filter((g) => groupKind(g, groups) === 'admin').map((g) => g['id'] as number));

// Metabase の内部ユーザーは移さない
export const movableUser = (u: JsonObject) => {
  const email = String(u['email'] ?? '').toLowerCase();
  return !!email && !email.endsWith('@metabase.com');
};

// ---------------------------------------------------------------------------
// 権限
// ---------------------------------------------------------------------------
// コレクションの権限。移したコレクションの分だけ、グループごとに送る
export function collectionGraphBody(old: JsonObject, revision: Json, ids: IdMap, newAdmin: Set<number>): JsonObject | null {
  const oldGroups = isObj(old['groups']) ? old['groups'] : {};
  const groups: JsonObject = {};
  const moved = [...ids.m.collection];
  for (const [gid, newGid] of ids.m.group) {
    if (newAdmin.has(newGid) || !(String(gid) in oldGroups)) continue; // 管理者グループは常に全権限。旧の権限表にないグループは触らない
    const perms = isObj(oldGroups[String(gid)]) ? (oldGroups[String(gid)] as JsonObject) : {};
    // 旧環境の一覧に出てこないコレクションは「権限なし（none）」の意味なので、明示して送る
    const np: JsonObject = {};
    for (const [oldCid, newCid] of moved) np[String(newCid)] = perms[String(oldCid)] ?? 'none';
    if ('root' in perms) np['root'] = perms['root']!;
    groups[String(newGid)] = np;
  }
  return Object.keys(groups).length > 0 ? { revision, groups } : null;
}

// 権限表が v0.50 以降の形式（view-data・create-queries）か。どの値にも data がなければ、新しい形式とみなす
export function graphIsNewFormat(graph: JsonObject | null | undefined): boolean {
  let hasNew = false;
  let hasOld = false;
  const groups = isObj(graph?.['groups']) ? (graph['groups'] as JsonObject) : {};
  for (const dbs of Object.values(groups)) {
    for (const perms of Object.values(isObj(dbs) ? dbs : {})) {
      if (!isObj(perms)) continue;
      hasNew = hasNew || 'view-data' in perms || 'create-queries' in perms;
      hasOld = hasOld || 'data' in perms;
    }
  }
  return hasNew || !hasOld;
}

export type NewTables = Map<string, number[]>; // JSON.stringify([新 DB の ID, スキーマ]) → テーブルの ID
export const newTablesKey = (db: number, schema: Json | undefined) => JSON.stringify([db, schema ?? null]);

export function newTablesOf(newDb: number, md: JsonObject, into: NewTables = new Map()): NewTables {
  for (const t of tablesOf(md)) {
    const k = newTablesKey(newDb, t['schema']);
    into.set(k, [...(into.get(k) ?? []), t['id'] as number]);
  }
  return into;
}

// v0.49 以前の形式のデータの権限を、新DBのテーブル ID に付け替える。
// data = {"native": "write"|"none", "schemas": "all"|"none"|{スキーマ名: "all"|"none"|{テーブル ID: 値}}}。
// data がないグループは「権限なし」。download・data-model・details は OSS 版では変えられない（有償版の機能）ので送らない
export function oldFormatPerms(perms: JsonObject, ids: IdMap, newDb: number, newTables: NewTables): JsonObject {
  const data = perms['data'];
  if (!isObj(data)) return { data: { native: 'none', schemas: 'none' } };
  const nd: JsonObject = { ...data };
  const schemas = data['schemas'];
  if (isObj(schemas)) {
    const ns: JsonObject = {};
    for (const [schema, sv] of Object.entries(schemas)) {
      if (!isObj(sv)) {
        ns[schema] = sv;
        continue;
      }
      // テーブル単位の指定では、書いていないテーブルが「なし」にならないので、新DBの全テーブルを並べる
      const tables: JsonObject = {};
      for (const t of newTables.get(newTablesKey(newDb, schema)) ?? []) tables[String(t)] = 'none';
      for (const [t, tv] of Object.entries(sv)) {
        if (!ids.has('table', Number(t))) {
          ids.warnings.push(`データの権限: テーブル ${t} が新DBにないので、その権限は移していません`);
          continue;
        }
        tables[String(ids.m.table.get(Number(t)))] = tv;
      }
      ns[schema] = tables;
    }
    nd['schemas'] = ns;
  }
  if (!('native' in nd)) nd['native'] = 'none';
  if (!('schemas' in nd)) nd['schemas'] = 'none'; // 書いていないと、新DBに最初から付く「all」が残る
  return { data: nd };
}

// データの権限（移した DB の分だけ）。形式が違う（版が違う）ときは null と注意
export function dataGraphGroups(
  old: JsonObject,
  cur: JsonObject,
  ids: IdMap,
  newTables: NewTables,
  newAdmin: Set<number>,
): { groups: JsonObject } | { formatMismatch: true } {
  const newFormat = graphIsNewFormat(cur);
  if (newFormat !== graphIsNewFormat(old)) return { formatMismatch: true };
  const groups: JsonObject = {};
  const oldGroups = isObj(old['groups']) ? old['groups'] : {};
  for (const [gidS, dbs] of Object.entries(oldGroups)) {
    const gid = Number(gidS);
    if (!ids.has('group', gid)) continue;
    const newDbs: JsonObject = {};
    for (const [dbS, perms0] of Object.entries(isObj(dbs) ? dbs : {})) {
      const dbid = Number(dbS);
      if (!ids.has('database', dbid)) continue;
      const newDb = ids.m.database.get(dbid)!;
      const perms = isObj(perms0) ? perms0 : {};
      if (!newFormat) {
        // v0.49 以前の形式：data（native と schemas）、download、data-model、details
        newDbs[String(newDb)] = oldFormatPerms(perms, ids, newDb, newTables);
        continue;
      }
      const p: JsonObject = {};
      for (const k of ['view-data', 'create-queries']) {
        if (!(k in perms)) continue;
        let v = perms[k]!;
        if (isObj(v)) {
          // スキーマ／テーブル単位の指定
          const nv: JsonObject = {};
          for (const [schema, sv] of Object.entries(v)) {
            if (isObj(sv)) {
              const tables: JsonObject = {};
              // 書いていないテーブルは「なし」にならないので、新DBの全テーブルを「no」で並べる
              if (k === 'create-queries') for (const t of newTables.get(newTablesKey(newDb, schema)) ?? []) tables[String(t)] = 'no';
              for (const [t, tv] of Object.entries(sv)) {
                if (!ids.has('table', Number(t))) {
                  ids.warnings.push(`データの権限: テーブル ${t} が新DBにないので、その権限は移していません`);
                  continue;
                }
                tables[String(ids.m.table.get(Number(t)))] = tv;
              }
              nv[schema] = tables;
            } else nv[schema] = sv;
          }
          v = nv;
        }
        p[k] = v;
      }
      if (!('create-queries' in p)) p['create-queries'] = 'no';
      newDbs[String(newDb)] = p;
    }
    if (Object.keys(newDbs).length > 0) groups[String(ids.m.group.get(gid))] = newDbs;
  }
  // 管理者グループは常に全権限なので送らない
  for (const a of newAdmin) delete groups[String(a)];
  return { groups };
}

// ---------------------------------------------------------------------------
// 移す前の見積もり（画面の「移行内容の確認」）
// ---------------------------------------------------------------------------
export interface PlanRow {
  stage: string;
  total: number; // 旧環境の数
  todo: number; // 今回作る（または対応づける）数
  done: number; // 前の記録で、もう済んでいる数
  note: string;
}

export interface ImportPlan {
  rows: PlanRow[];
  skippedCards: { db: Json; cards: JsonObject[] }[]; // DB を対応づけていないので移さない質問
  skippedDashboards: JsonObject[]; // 移せる質問が 1 つもないダッシュボード
}

export function movableCardIds(b: ExportBundle, dbMap: DbMap): Set<number> {
  return new Set(b.cards.filter((c) => isInt(cardDb(c)) && dbMap.has(cardDb(c) as number)).map((c) => c['id'] as number));
}

// 移せる質問が 1 つもないダッシュボードは、ダッシュボードごと移さない
export function dashboardMovable(d: JsonObject, movable: Set<number>): boolean {
  const cardIds = (Array.isArray(d['dashcards']) ? d['dashcards'] : [])
    .filter(isObj)
    .map((dc) => dc['card_id'])
    .filter((x) => truthyId(x));
  return cardIds.length === 0 || cardIds.some((c) => movable.has(c as number));
}
const truthyId = (x: Json | undefined) => x !== null && x !== undefined && x !== 0;

export function planImport(b: ExportBundle, dbMap: DbMap, ids: IdMap, o: { skipUsers: boolean; skipMetadata?: boolean; dashboardsDone: Set<number> }): ImportPlan {
  const movable = movableCardIds(b, dbMap);
  const row = (stage: string, kind: Parameters<IdMap['has']>[0] | null, items: JsonObject[], note: string, total = items.length): PlanRow => {
    const done = kind ? items.filter((x) => ids.has(kind, x['id'] as number)).length : 0;
    return { stage, total, todo: items.length - done, done, note };
  };
  const users = b.users.filter(movableUser);
  const dashes = b.dashboards.filter((d) => dashboardMovable(d, movable));
  const skippedDashboards = b.dashboards.filter((d) => !dashboardMovable(d, movable));
  const cards = b.cards.filter((c) => movable.has(c['id'] as number));
  const byDb = new Map<string, { db: Json; cards: JsonObject[] }>();
  for (const c of b.cards) {
    if (movable.has(c['id'] as number)) continue;
    const k = JSON.stringify(cardDb(c));
    if (!byDb.has(k)) byDb.set(k, { db: cardDb(c), cards: [] });
    byDb.get(k)!.cards.push(c);
  }
  const tables = [...dbMap.keys()].reduce((n, db) => n + tablesOf(b.metadata[String(db)]).length, 0);
  const settings = Object.keys(b.settings).length;
  const rows: PlanRow[] = [
    o.skipMetadata
      ? { stage: '1. メタデータ', total: tables, todo: 0, done: 0, note: 'テーブルと列の対応づけだけをします。表示名や説明などは更新しません（メタデータを更新しない設定）' }
      : { stage: '1. メタデータ', total: tables, todo: tables, done: 0, note: '対応づけた DB のテーブル・列の表示名や説明などのうち、新環境と違うものを更新します' },
    o.skipUsers
      ? { stage: '2. グループ', total: b.groups.length, todo: 0, done: 0, note: '移しません（ユーザーとグループを移さない設定）' }
      : row('2. グループ', 'group', b.groups, '最初からあるグループと、同じ名前のグループは、作らずに対応づけます'),
    o.skipUsers
      ? { stage: '2. ユーザー', total: users.length, todo: 0, done: 0, note: '移しません（ユーザーとグループを移さない設定）' }
      : row('2. ユーザー', 'user', users, 'パスワードは移りません。同じメールアドレスの人がいれば、グループの所属だけを足します'),
    { stage: '3. 設定', total: settings, todo: settings, done: 0, note: Object.keys(b.settings).join('、') || 'なし' },
    row('4. コレクション', 'collection', b.collections, ''),
    row('5. SQL スニペット', 'snippet', b.snippets, '同じ名前のものがあれば、作らずに対応づけます'),
    row('6. セグメント', 'segment', b.segments, 'テーブル・列が新 DB にないものは作りません'),
    row('6. メトリック', 'metric', b.metrics, 'テーブル・列が新 DB にないものは作りません'),
    row('7. ダッシュボード（枠）', 'dashboard', dashes, skippedDashboards.length ? `移せる質問がない ${skippedDashboards.length} 件は移しません` : ''),
    row('8. 質問・モデル', 'card', cards, cards.length < b.cards.length ? `DB を対応づけていない ${b.cards.length - cards.length} 件は移しません` : ''),
    {
      stage: '9. ダッシュボードの中身',
      total: dashes.length,
      todo: dashes.filter((d) => !o.dashboardsDone.has(d['id'] as number)).length,
      done: dashes.filter((d) => o.dashboardsDone.has(d['id'] as number)).length,
      note: 'カード・タブ・フィルターを登録します',
    },
    {
      stage: '9. 権限',
      total: 0,
      todo: 0,
      done: 0,
      note: o.skipUsers ? '移しません（ユーザーとグループを移さない設定）' : 'コレクションの権限と、対応づけた DB のデータの権限を、グループごとに反映します',
    },
  ];
  return { rows, skippedCards: [...byDb.values()], skippedDashboards };
}
