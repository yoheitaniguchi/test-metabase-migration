// 「何をどう書き換えるか」を、Metabase を変えずに組み立てる（ステップ 4 で画面に出し、ステップ 5 で送る）。

import type { IdMapping } from './mapping';
import { fieldLabel, tableLabel } from './mapping';
import {
  findOldIds,
  legacyKey,
  newContext,
  noLegacy,
  remap,
  remapResultMetadata,
  type LegacyIndex,
  type Missing,
} from './remap';
import {
  isModel,
  type Card,
  type Dashboard,
  type DashboardCard,
  type DatabaseMetadata,
  type Json,
  type JsonObject,
  type LegacyItem,
  type LegacyItems,
  type LegacyKind,
  type PermissionGraph,
} from './types';

// ---------------------------------------------------------------------------
// 質問
// ---------------------------------------------------------------------------

export interface CardBody {
  dataset_query: JsonObject;
  visualization_settings: JsonObject;
  result_metadata?: JsonObject[];
}

export type CardStatus = 'ready' | 'sql-review' | 'blocked';

export interface CardPlan {
  card: Card;
  status: CardStatus;
  reasons: string[]; // 書き換えられない理由、または確かめてほしいこと
  changed: number;
  before: CardBody;
  after: CardBody;
  deps: number[]; // 元にしている質問の ID
  legacy: string[]; // 使っている旧のセグメント・メトリック（legacyKey）。実行のときに新に作ったものへ変える
}

export const cardBody = (c: Card): CardBody => {
  const b: CardBody = {
    dataset_query: c.dataset_query,
    visualization_settings: c.visualization_settings ?? {},
  };
  if (isModel(c) && c.result_metadata) b.result_metadata = c.result_metadata;
  return b;
};

// SQL の質問の SQL の文を取り出す（新しい形 stages[].native、古い形 native.query の両方）
export function nativeSql(q: Json): string[] {
  const out: string[] = [];
  const walk = (x: Json) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x !== null && typeof x === 'object') {
      for (const [k, v] of Object.entries(x)) {
        if (k === 'native' && typeof v === 'string') out.push(v);
        else if (k === 'native' && v !== null && typeof v === 'object' && !Array.isArray(v)) {
          const q2 = (v as JsonObject)['query'];
          if (typeof q2 === 'string') out.push(q2);
          walk(v);
        } else walk(v);
      }
    }
  };
  walk(q);
  return out;
}

const isObj = (v: Json | undefined): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// SQL の文に、その名前が語として出てくるか（order が ORDER BY に当たるような部分一致はしない。日本語の名前も扱う）
// ORDER BY などの決まった語は、order のような名前のテーブルと取り違えないように先に除く
export const mentions = (sql: string, name: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(name.toLowerCase())}($|[^\\p{L}\\p{N}_])`, 'u').test(
    sql.toLowerCase().replace(/\b(order|group|partition)\s+by\b/g, ' '),
  );

const describeMissing =(ms: Missing[], m: IdMapping): string[] => {
  const labels = new Set<string>();
  for (const x of ms) {
    if (x.kind === 'table') {
      const row = m.tableRows.find((r) => r.old.id === x.id);
      labels.add(`新データソースに対応するテーブルがありません：${row ? tableLabel(row.old) : x.id}`);
    } else {
      const row = m.fieldRows.find((r) => r.old.id === x.id);
      labels.add(`新データソースに対応する列がありません：${row ? fieldLabel(row.oldTable, row.old) : x.id}`);
    }
  }
  return [...labels];
};

export function planCard(card: Card, m: IdMapping, enginesDiffer: boolean, legacy: LegacyIndex = noLegacy): CardPlan {
  const before = cardBody(card);
  const ctx = newContext(m, legacy);
  const after: CardBody = {
    dataset_query: remap(before.dataset_query, ctx) as JsonObject,
    visualization_settings: remap(before.visualization_settings, ctx) as JsonObject,
  };
  if (before.result_metadata) after.result_metadata = remapResultMetadata(before.result_metadata, ctx);

  const reasons = [...describeMissing(ctx.missing, m), ...new Set(ctx.warnings)];
  let status: CardStatus = reasons.length > 0 ? 'blocked' : 'ready';

  if (status === 'ready') {
    const left = findOldIds(after as unknown as Json, m);
    if (left.length > 0) {
      status = 'blocked';
      reasons.push(`書き換えたあとも旧データソースの ID が残ります：${left.slice(0, 3).join('、')}`);
    }
  }

  // SQL の上に質問を重ねたものや SQL のモデルも拾うため、query_type ではなく SQL の文があるかで決める
  const sqlTexts = nativeSql(before.dataset_query);
  if (status === 'ready' && sqlTexts.length > 0) {
    const sql = sqlTexts.join('\n').toLowerCase();
    const renamed = m.tableRows.filter((r) => !r.new || r.new.name !== r.old.name || r.new.schema !== r.old.schema);
    const hits = renamed.filter((r) => mentions(sql, r.old.name));
    const renamedFields = m.fieldRows.filter((r) => !r.new || r.new.name !== r.old.name);
    const fieldHits = renamedFields.filter((r) => mentions(sql, r.old.name));
    if (enginesDiffer) reasons.push('データソースの種類が違います。SQL の書き方が新でも通るか確かめてください');
    if (hits.length > 0)
      reasons.push(`SQL の文に、名前が変わるテーブルが出てきます：${hits.map((r) => tableLabel(r.old)).join('、')}（SQL の文は書き換えません）`);
    if (fieldHits.length > 0)
      reasons.push(`SQL の文に、名前が変わる列が出てきます：${fieldHits.map((r) => fieldLabel(r.oldTable, r.old)).join('、')}（SQL の文は書き換えません）`);
    if (reasons.length > 0) status = 'sql-review';
  }

  const deps = [...cardDependencies(card, legacy.supported)];
  return { card, status, reasons, changed: ctx.changed, before, after, deps, legacy: [...ctx.legacyUses] };
}

// この質問が元にしている別の質問（モデル・メトリック・保存済みの質問）の ID。
// legacyMetrics = テーブルに付くメトリックのある版（v0.48 など）。そこでは ["metric", 12] は質問ではなくメトリック 12 を指す
export function cardDependencies(card: Card, legacyMetrics = false): Set<number> {
  const deps = new Set<number>();
  const walk = (x: Json) => {
    if (Array.isArray(x)) {
      // メトリックの参照：["metric", {…}, 12]（新しい形）と ["metric", 12]（古い形）
      if (x[0] === 'metric' && !(legacyMetrics && x.length === 2))
        for (const i of [1, 2]) if (typeof x[i] === 'number' && Number.isInteger(x[i])) deps.add(x[i] as number);
      x.forEach(walk);
    } else if (x !== null && typeof x === 'object') {
      for (const [k, v] of Object.entries(x)) {
        if ((k === 'source-card' || k === 'card-id' || k === 'card_id') && typeof v === 'number') deps.add(v);
        else if (k === 'source-table' && typeof v === 'string' && v.startsWith('card__')) deps.add(Number(v.slice(6)));
        else walk(v);
      }
    }
  };
  walk(card.dataset_query);
  deps.delete(card.id);
  return deps;
}

// 元にしている質問を先に書き換える順に並べる。
// Metabase は質問を保存するときに、元の質問のデータソースを見るので、逆の順だと旧のままになる（実機で確認）
export function orderByDependencies<T extends { card: Card; deps?: number[] }>(plans: T[]): T[] {
  const byId = new Map(plans.map((p) => [p.card.id, p]));
  const out: T[] = [];
  const state = new Map<number, 'visiting' | 'done'>();
  const visit = (p: T) => {
    const s = state.get(p.card.id);
    if (s === 'done' || s === 'visiting') return; // 循環は来た順のまま
    state.set(p.card.id, 'visiting');
    for (const d of p.deps ?? cardDependencies(p.card)) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    state.set(p.card.id, 'done');
    out.push(p);
  };
  plans.forEach(visit);
  return out;
}

// 書き換える質問を決める。元にしている旧データソースの質問を書き換えない場合は、その質問も書き換えない
// （データソースが食い違って動かなくなるため）。戻り値の cards は画面に出す全部、chosen は書き換える順に並べたもの
export function chooseCards(plans: CardPlan[], excluded: Set<number>): { cards: CardPlan[]; chosen: CardPlan[] } {
  const oldIds = new Set(plans.map((p) => p.card.id));
  const cards = plans.map((p) => ({ ...p, reasons: [...p.reasons] }));
  const isOn = (p: CardPlan) => p.status !== 'blocked' && !excluded.has(p.card.id);
  let changed = true;
  while (changed) {
    changed = false;
    const on = new Set(cards.filter(isOn).map((p) => p.card.id));
    for (const p of cards) {
      if (!isOn(p)) continue;
      const off = (p.deps ?? [...cardDependencies(p.card)]).filter((d) => oldIds.has(d) && !on.has(d));
      if (off.length > 0) {
        p.status = 'blocked';
        p.reasons.push(`元にしている質問 ${off.join('、')} を書き換えないので、この質問も書き換えません`);
        changed = true;
      }
    }
  }
  return { cards, chosen: orderByDependencies(cards.filter(isOn)) };
}

// ---------------------------------------------------------------------------
// ダッシュボード
// ---------------------------------------------------------------------------

export interface DashboardBody {
  parameters: JsonObject[];
  tabs: { id: number; name: string }[];
  dashcards: JsonObject[];
}

export interface DashboardPlan {
  dashboard: Dashboard;
  changed: number;
  warnings: string[];
  before: DashboardBody;
  after: DashboardBody;
}

const DASHCARD_KEYS: (keyof DashboardCard)[] = [
  'id', 'card_id', 'row', 'col', 'size_x', 'size_y', 'dashboard_tab_id',
  'parameter_mappings', 'visualization_settings', 'series', 'inline_parameters', 'action_id',
];

export function dashcardBody(dc: DashboardCard): JsonObject {
  const out: JsonObject = {};
  for (const k of DASHCARD_KEYS) {
    const v = dc[k];
    if (v === undefined) continue;
    if (k === 'series') out[k] = (dc.series ?? []).map((s) => ({ id: s.id }));
    else out[k] = v as Json;
  }
  return out;
}

export const dashboardBody = (d: Dashboard): DashboardBody => ({
  parameters: d.parameters ?? [],
  tabs: (d.tabs ?? []).map((t) => ({ id: t.id, name: t.name })),
  dashcards: (d.dashcards ?? []).map(dashcardBody),
});

// cardIds = 新データソースへ向け直す（または向け直した）質問。oldCardIds = 旧データソースの質問の全部。
// フィルターの割り当て（parameter_mappings）は、割り当て先の質問（card_id）が向け直すものだけを書き換える
export function planDashboard(
  d: Dashboard,
  m: IdMapping,
  cardIds: Set<number>,
  oldCardIds: Set<number> = new Set(),
): DashboardPlan {
  const before = dashboardBody(d);
  const warnings: string[] = [];
  let changed = 0;
  // フィルターごとに、書き換える質問と書き換えない旧データソースの質問のどちらに付いているか
  const paramOnNew = new Set<string>();
  const paramOnOld = new Set<string>();

  const dashcards = before.dashcards.map((dc) => {
    const mainId = typeof dc['card_id'] === 'number' ? dc['card_id'] : null;
    const seriesIds = (Array.isArray(dc['series']) ? dc['series'] : []).flatMap((x) =>
      isObj(x) && typeof x['id'] === 'number' ? [x['id']] : [],
    );
    const mainOn = mainId !== null && cardIds.has(mainId);
    const pms = Array.isArray(dc['parameter_mappings']) ? dc['parameter_mappings'] : [];

    for (const pm of pms) {
      if (!isObj(pm) || typeof pm['card_id'] !== 'number') continue;
      const pid = String(pm['parameter_id'] ?? '');
      if (cardIds.has(pm['card_id'])) paramOnNew.add(pid);
      else if (oldCardIds.has(pm['card_id'])) paramOnOld.add(pid);
    }
    if (!mainOn && !seriesIds.some((id) => cardIds.has(id))) return dc;

    if (mainOn) {
      const off = seriesIds.filter((id) => oldCardIds.has(id) && !cardIds.has(id));
      if (off.length > 0)
        warnings.push(`質問 ${mainId} のカードに重ねている質問 ${off.join('、')} は書き換えないので、データソースが混ざります`);
    }

    const ctx = newContext(m);
    const newPms = pms.map((pm) => (isObj(pm) && typeof pm['card_id'] === 'number' && cardIds.has(pm['card_id']) ? remap(pm, ctx) : pm));
    // 表示の設定は主の質問の列を指すので、主の質問を書き換えるときだけ書き換える
    const vs = mainOn ? remap(dc['visualization_settings'] ?? {}, ctx) : (dc['visualization_settings'] ?? {});
    if (ctx.missing.length > 0) {
      warnings.push(`質問 ${mainId} のカードのフィルターの割り当てに、新データソースにない列があります。このカードは書き換えません`);
      return dc;
    }
    changed += ctx.changed;
    const out: JsonObject = { ...dc, parameter_mappings: newPms };
    if (dc['visualization_settings'] !== undefined || mainOn) out['visualization_settings'] = vs;
    return out;
  });

  // ダッシュボードのフィルターの設定（選択肢の出どころなど）は、書き換える質問が載っているときだけ書き換える
  const touches = before.dashcards.some((dc) => {
    const ids = [dc['card_id'], ...(Array.isArray(dc['series']) ? dc['series'].map((x) => (isObj(x) ? x['id'] : null)) : [])];
    return ids.some((id) => typeof id === 'number' && cardIds.has(id));
  });
  const parameters = !touches
    ? before.parameters
    : before.parameters.map((p) => {
        const pid = String(p['id'] ?? '');
        if (paramOnNew.has(pid) && paramOnOld.has(pid))
          warnings.push(`フィルター「${String(p['name'] ?? pid)}」は、書き換える質問と書き換えない旧データソースの質問の両方に付いています。付け替えたあとに動きを確かめてください`);
        const ctx = newContext(m);
        const np = remap(p, ctx) as JsonObject;
        if (ctx.missing.length > 0) {
          warnings.push(`フィルター「${String(p['name'] ?? p['id'])}」の設定に、新データソースにない列があります。このフィルターは書き換えません`);
          return p;
        }
        changed += ctx.changed;
        return np;
      });

  return { dashboard: d, changed, warnings, before, after: { ...before, dashcards, parameters } };
}

// ---------------------------------------------------------------------------
// テーブルと列のメタデータ（表示名・説明・意味の種類・外部キーなど）
// ---------------------------------------------------------------------------

export const TABLE_META_KEYS = ['display_name', 'description', 'visibility_type', 'entity_type', 'caveats', 'points_of_interest'];
export const FIELD_META_KEYS = [
  'display_name', 'description', 'semantic_type', 'visibility_type', 'has_field_values',
  'settings', 'coercion_strategy', 'fk_target_field_id', 'caveats', 'points_of_interest',
];

export interface MetaChange {
  kind: 'table' | 'field';
  newId: number;
  label: string;
  before: JsonObject; // 新データソースの今の値（元に戻すときに使う）
  after: JsonObject; // 送る値
}

const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function planMetadata(oldMd: DatabaseMetadata, newMd: DatabaseMetadata, m: IdMapping) {
  const changes: MetaChange[] = [];
  const warnings: string[] = [];
  const newTables = new Map(newMd.tables.map((t) => [t.id, t]));
  const newFields = new Map(newMd.tables.flatMap((t) => t.fields.map((f) => [f.id, f] as const)));

  for (const ot of oldMd.tables) {
    const nid = m.tables.get(ot.id);
    const nt = nid === undefined ? undefined : newTables.get(nid);
    if (!nt) continue;
    const after: JsonObject = {};
    const before: JsonObject = {};
    for (const k of TABLE_META_KEYS) {
      const v = ot[k] as Json | undefined;
      if (v === undefined || v === null) continue;
      if (!same(v, nt[k] as Json | undefined)) {
        after[k] = v;
        before[k] = (nt[k] as Json | undefined) ?? null;
      }
    }
    if (Object.keys(after).length > 0) changes.push({ kind: 'table', newId: nt.id, label: tableLabel(nt), before, after });

    for (const of of ot.fields) {
      const nfid = m.fields.get(of.id);
      const nf = nfid === undefined ? undefined : newFields.get(nfid);
      if (!nf) continue;
      const fa: JsonObject = {};
      const fb: JsonObject = {};
      for (const k of FIELD_META_KEYS) {
        let v = of[k] as Json | undefined;
        if (v === undefined || v === null) continue;
        if (k === 'fk_target_field_id' && typeof v === 'number') {
          const t = m.fields.get(v);
          if (t === undefined) {
            warnings.push(`列 ${fieldLabel(ot, of)}：外部キーの参照先の列が新データソースにないので、外部キーの設定は移しません`);
            continue;
          }
          v = t;
        }
        if (!same(v, nf[k] as Json | undefined)) {
          fa[k] = v;
          fb[k] = (nf[k] as Json | undefined) ?? null;
        }
      }
      if (Object.keys(fa).length > 0) changes.push({ kind: 'field', newId: nf.id, label: fieldLabel(nt, nf), before: fb, after: fa });
    }
  }
  return { changes, warnings };
}

// ---------------------------------------------------------------------------
// テーブルに付くセグメントとメトリック（v0.48 など）
// ---------------------------------------------------------------------------

export interface LegacyPlan {
  kind: LegacyKind;
  old: LegacyItem;
  body: JsonObject | null; // 新のテーブルに作るときに送る値。作れないときは null
  extra?: JsonObject | null; // 作ったあとに PUT で付ける項目（v0.48 の POST は受け取っても捨てるため）
  existingId: number | null; // 同じ名前・同じ定義のものが新のテーブルにもうあれば、その ID（作らずに使う）
  reasons: string[];
}

export const legacyLabel = (k: LegacyKind) => (k === 'segment' ? 'セグメント' : 'メトリック');

export const legacyIndex = (items: LegacyItems | undefined, m: IdMapping): LegacyIndex =>
  !items?.supported
    ? noLegacy
    : {
        supported: true,
        segments: new Set(items.segments.filter((x) => m.oldTableIds.has(x.table_id)).map((x) => x.id)),
        metrics: new Set(items.metrics.filter((x) => m.oldTableIds.has(x.table_id)).map((x) => x.id)),
      };

// 作ったあとに PUT で付ける項目。v0.48.5 の POST /api/segment・/api/metric はこれらを受け取っても保存しない（実機で確認）
const LEGACY_EXTRA_KEYS = ['caveats', 'points_of_interest', 'how_is_this_calculated', 'show_in_getting_started'];

// 旧データソースのテーブルに付いたセグメント・メトリックを、対応する新のテーブルに作る計画。
// 新のテーブルに同じ名前・同じ定義のものがもうあれば、作らずにそれを使う（やり直したときに二重に作らないように）
export function planLegacy(items: LegacyItems | undefined, m: IdMapping): LegacyPlan[] {
  if (!items?.supported) return [];
  const out: LegacyPlan[] = [];
  for (const kind of ['segment', 'metric'] as const) {
    const all = kind === 'segment' ? items.segments : items.metrics;
    for (const x of all) {
      if (!m.oldTableIds.has(x.table_id)) continue;
      const newTable = m.tables.get(x.table_id);
      if (newTable === undefined) {
        out.push({ kind, old: x, body: null, existingId: null, reasons: ['付いているテーブルが、新データソースにありません'] });
        continue;
      }
      const ctx = newContext(m);
      const definition = remap(x.definition, ctx) as JsonObject;
      const reasons = describeMissing(ctx.missing, m);
      if (reasons.length > 0) {
        out.push({ kind, old: x, body: null, existingId: null, reasons });
        continue;
      }
      const body: JsonObject = { name: x.name, table_id: newTable, definition };
      const src = x as unknown as JsonObject;
      if (src['description'] !== undefined && src['description'] !== null) body['description'] = src['description'];
      const extra: JsonObject = {};
      for (const k of LEGACY_EXTRA_KEYS) {
        const v = src[k];
        if (v !== undefined && v !== null && v !== false) extra[k] = v; // 既定の値（空・false）は付けなくてよい
      }
      const existing = all.find(
        (y) => y.table_id === newTable && y.name === x.name && JSON.stringify(y.definition) === JSON.stringify(definition),
      );
      out.push({ kind, old: x, body, extra: Object.keys(extra).length > 0 ? extra : null, existingId: existing?.id ?? null, reasons: [] });
    }
  }
  return out;
}

// 作れないセグメント・メトリックを使う質問は、書き換えない
export function blockOnLegacy(cards: CardPlan[], legacy: LegacyPlan[]): CardPlan[] {
  const bad = new Map(legacy.filter((p) => !p.body).map((p) => [legacyKey(p.kind, p.old.id), p]));
  return cards.map((c) => {
    const hits = c.legacy.flatMap((k) => (bad.has(k) ? [bad.get(k)!] : []));
    if (hits.length === 0 || c.status === 'blocked') return c;
    return {
      ...c,
      status: 'blocked',
      reasons: [...c.reasons, ...hits.map((h) => `${legacyLabel(h.kind)}「${h.old.name}」を新のテーブルに作れないので、書き換えません`)],
    };
  });
}

// ---------------------------------------------------------------------------
// データの権限
// ---------------------------------------------------------------------------

export interface PermissionChange {
  groupId: string;
  groupName: string;
  before: JsonObject | null; // 新データソースの今の権限
  after: JsonObject;
  // 元に戻すときに送る値。今は書いていない項目を「なし」で埋める
  // （書いていない項目は送っても消えず、付けた権限が残るため。実機で確認）
  restore: JsonObject;
}

const NO_ACCESS: JsonObject = {
  'create-queries': 'no',
  download: { schemas: 'none' },
  'data-model': { schemas: 'none' },
  details: 'no',
  transforms: 'no',
};

// スキーマ単位の権限で、書いていないテーブルを埋める値（「なし」）。view-data は埋めない。
// data は古い形式（v0.48 など）の data.schemas
const TABLE_NONE: Record<string, string> = { 'create-queries': 'no', download: 'none', 'data-model': 'none', data: 'none' };

// 古い形式（v0.48 など）で「データを見られない」
const OLD_NO_DATA: JsonObject = { data: { native: 'none', schemas: 'none' } };

// 権限のグラフ全体が古い形式か。1 件ずつでは決められない：古い形式ではデータを見られないグループに data がなく、
// 新しい形式（v0.50 以降）でも中身が {} のことがあるため。グラフのどこかに data があれば古い形式、
// view-data か create-queries があれば新しい形式とみなす
export function graphIsOldFormat(graph: PermissionGraph): boolean {
  let hasOld = false;
  for (const dbs of Object.values(graph.groups ?? {}))
    for (const perm of Object.values(dbs ?? {})) {
      if (!isObj(perm)) continue;
      if ('view-data' in perm || 'create-queries' in perm) return false;
      if ('data' in perm) hasOld = true;
    }
  return hasOld;
}

// 古い形式の権限を組み直す。OSS 版で変えられるのはデータの権限（data）だけなので、data だけを送る
// （ダウンロードなどの権限を送ると、有償版だけの機能なので断られる。実機で確認）
function remapOldPerm(
  perm: JsonObject,
  m: IdMapping,
  newMd: DatabaseMetadata,
  schemaRename: { from: string; to: string } | null,
  warnings: string[],
): JsonObject {
  const data = perm['data'];
  if (!isObj(data)) return OLD_NO_DATA;
  const schemas = data['schemas'];
  const out: JsonObject = { native: data['native'] ?? 'none' };
  if (isObj(schemas)) {
    const remapped = remapSchemaPerm(schemas, 'data', m, newMd, schemaRename, warnings);
    out['schemas'] = Object.keys(remapped).length > 0 ? remapped : 'none';
  } else out['schemas'] = schemas ?? 'none';
  return { data: out };
}

// { スキーマ名: 値 または { テーブル ID: 値 } } の形の権限を、新のテーブルの実際のスキーマで組み直す。
// スキーマ名の置き換えや、別のスキーマのテーブルへの手での対応があっても、新のスキーマ名で並ぶようにする
function remapSchemaPerm(
  obj: JsonObject,
  key: string,
  m: IdMapping,
  newMd: DatabaseMetadata,
  schemaRename: { from: string; to: string } | null,
  warnings: string[],
): JsonObject {
  const newById = new Map(newMd.tables.map((t) => [t.id, t]));
  const newSchemas = new Set(newMd.tables.map((t) => t.schema ?? ''));
  const schemaOf = (oldTableId: number) => {
    const nid = m.tables.get(oldTableId);
    const nt = nid === undefined ? undefined : newById.get(nid);
    return nt ? { id: nt.id, schema: nt.schema ?? '' } : null;
  };
  const oldBySchema = new Map<string, number[]>();
  for (const r of m.tableRows) {
    const sname = r.old.schema ?? '';
    oldBySchema.set(sname, [...(oldBySchema.get(sname) ?? []), r.old.id]);
  }

  // 新のスキーマごとに、テーブルへの値と「スキーマ丸ごと」の値を集める
  const perSchema = new Map<string, { tables: Map<number, Json>; whole: Set<string>; explicit: boolean }>();
  const slot = (sname: string) => {
    let x = perSchema.get(sname);
    if (!x) perSchema.set(sname, (x = { tables: new Map(), whole: new Set(), explicit: false }));
    return x;
  };

  for (const [os, v] of Object.entries(obj)) {
    const oldIds = oldBySchema.get(os) ?? [];
    if (!isObj(v)) {
      const mapped = oldIds.map(schemaOf).filter((x): x is { id: number; schema: string } => x !== null);
      const targets = new Set(mapped.map((x) => x.schema));
      if (targets.size === 0) {
        // 対応したテーブルがないスキーマは、名前の置き換えだけをして残す（新にそのスキーマがあるときだけ）
        const renamed = schemaRename && os === schemaRename.from ? schemaRename.to : os;
        if (newSchemas.has(renamed)) slot(renamed).whole.add(JSON.stringify(v));
        continue;
      }
      for (const x of mapped) {
        const sl = slot(x.schema);
        sl.tables.set(x.id, v);
        if (targets.size === 1) sl.whole.add(JSON.stringify(v));
        else sl.explicit = true; // 新では複数のスキーマに分かれるので、テーブルごとに書く
      }
      continue;
    }
    for (const [tid, tv] of Object.entries(v)) {
      if (!/^\d+$/.test(tid) || !m.oldTableIds.has(Number(tid))) continue;
      const x = schemaOf(Number(tid));
      if (!x) {
        warnings.push(`テーブル ${tid} は新データソースにないので、その権限は移しません`);
        continue;
      }
      const sl = slot(x.schema);
      sl.tables.set(x.id, tv);
      sl.explicit = true;
    }
  }

  const out: JsonObject = {};
  const none = TABLE_NONE[key];
  for (const [sname, sl] of perSchema) {
    if (!sl.explicit && sl.whole.size === 1) {
      out[sname] = JSON.parse([...sl.whole][0]!) as Json;
      continue;
    }
    if (sl.whole.size > 0 && sl.tables.size === 0) {
      warnings.push(`スキーマ ${sname} の権限の値が複数あるので、移しません。管理 > 権限 で確かめてください`);
      continue;
    }
    const tables: JsonObject = {};
    if (none !== undefined) for (const t of newMd.tables) if ((t.schema ?? '') === sname) tables[String(t.id)] = none;
    for (const [id, tv] of sl.tables) tables[String(id)] = tv;
    out[sname] = tables;
  }
  return out;
}

function remapPerm(
  perm: JsonObject,
  m: IdMapping,
  newMd: DatabaseMetadata,
  schemaRename: { from: string; to: string } | null,
  warnings: string[],
): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(perm)) {
    if ((k === 'view-data' || k === 'create-queries') && isObj(v)) {
      out[k] = remapSchemaPerm(v, k, m, newMd, schemaRename, warnings);
    } else if ((k === 'download' || k === 'data-model') && isObj(v) && isObj(v['schemas'])) {
      out[k] = { ...v, schemas: remapSchemaPerm(v['schemas'], k, m, newMd, schemaRename, warnings) };
    } else out[k] = v;
  }
  return out;
}

export function planPermissions(
  graph: PermissionGraph,
  m: IdMapping,
  groups: { id: number; name: string; magic_group_type?: string | null }[],
  newMd: DatabaseMetadata,
  schemaRename: { from: string; to: string } | null = null,
) {
  const changes: PermissionChange[] = [];
  const warnings: string[] = [];
  // 管理者グループ。v0.48 などは magic_group_type を返さないので、そのときは決まった ID（2）と名前で見分ける
  const hasMagic = groups.some((g) => !!g.magic_group_type);
  const admin = new Set(
    groups
      .filter((g) => (hasMagic ? g.magic_group_type === 'admin' : g.id === 2 && g.name === 'Administrators'))
      .map((g) => String(g.id)),
  );
  const oldFormat = graphIsOldFormat(graph);
  const names = new Map(groups.map((g) => [String(g.id), g.name]));

  for (const [gid, dbs] of Object.entries(graph.groups)) {
    if (admin.has(gid)) continue; // 管理者は常に全部の権限
    const oldPerm = dbs[String(m.oldDb)];
    if (!oldPerm) continue;
    const before = dbs[String(m.newDb)] ?? null;
    if (oldFormat) {
      const after = remapOldPerm(oldPerm, m, newMd, schemaRename, warnings);
      const restore: JsonObject = before && isObj(before['data']) ? { data: before['data'] } : OLD_NO_DATA;
      const cur: Json = before && isObj(before['data']) ? before['data'] : OLD_NO_DATA['data']!;
      if (!same(cur, after['data'])) changes.push({ groupId: gid, groupName: names.get(gid) ?? gid, before, after, restore });
      continue;
    }
    const after = remapPerm(oldPerm, m, newMd, schemaRename, warnings);
    const restore: JsonObject = { ...(before ?? {}) };
    for (const k of Object.keys(after)) {
      const none = NO_ACCESS[k];
      if (!(k in restore) && none !== undefined) restore[k] = none;
    }
    if (!same(before, after)) changes.push({ groupId: gid, groupName: names.get(gid) ?? gid, before, after, restore });
  }
  return { changes, warnings: [...new Set(warnings)] };
}
