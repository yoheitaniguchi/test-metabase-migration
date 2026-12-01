// 「何をどう書き換えるか」を、Metabase を変えずに組み立てる（ステップ 4 で画面に出し、ステップ 5 で送る）。

import type { IdMapping } from './mapping';
import { fieldLabel, tableLabel } from './mapping';
import { findOldIds, newContext, remap, remapResultMetadata, type Missing } from './remap';
import type {
  Card,
  Dashboard,
  DashboardCard,
  DatabaseMetadata,
  Json,
  JsonObject,
  PermissionGraph,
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
}

export const cardBody = (c: Card): CardBody => {
  const b: CardBody = {
    dataset_query: c.dataset_query,
    visualization_settings: c.visualization_settings ?? {},
  };
  if (c.type === 'model' && c.result_metadata) b.result_metadata = c.result_metadata;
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

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

export function planCard(card: Card, m: IdMapping, enginesDiffer: boolean): CardPlan {
  const before = cardBody(card);
  const ctx = newContext(m);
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

  if (status === 'ready' && card.query_type === 'native') {
    const sql = nativeSql(before.dataset_query).join('\n').toLowerCase();
    const renamed = m.tableRows.filter((r) => !r.new || r.new.name !== r.old.name || r.new.schema !== r.old.schema);
    const hits = renamed.filter((r) => sql.includes(r.old.name.toLowerCase()));
    const renamedFields = m.fieldRows.filter((r) => !r.new || r.new.name !== r.old.name);
    const fieldHits = renamedFields.filter((r) => new RegExp(`\\b${escapeRe(r.old.name.toLowerCase())}\\b`).test(sql));
    if (enginesDiffer) reasons.push('データソースの種類が違います。SQL の書き方が新でも通るか確かめてください');
    if (hits.length > 0)
      reasons.push(`SQL の文に、名前が変わるテーブルが出てきます：${hits.map((r) => tableLabel(r.old)).join('、')}（SQL の文は書き換えません）`);
    if (fieldHits.length > 0)
      reasons.push(`SQL の文に、名前が変わる列が出てきます：${fieldHits.map((r) => fieldLabel(r.oldTable, r.old)).join('、')}（SQL の文は書き換えません）`);
    if (reasons.length > 0) status = 'sql-review';
  }

  return { card, status, reasons, changed: ctx.changed, before, after };
}

// この質問が元にしている別の質問（モデルや保存済みの質問）の ID
export function cardDependencies(card: Card): Set<number> {
  const deps = new Set<number>();
  const walk = (x: Json) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x !== null && typeof x === 'object') {
      for (const [k, v] of Object.entries(x)) {
        if ((k === 'source-card' || k === 'card-id') && typeof v === 'number') deps.add(v);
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
export function orderByDependencies<T extends { card: Card }>(plans: T[]): T[] {
  const byId = new Map(plans.map((p) => [p.card.id, p]));
  const out: T[] = [];
  const state = new Map<number, 'visiting' | 'done'>();
  const visit = (p: T) => {
    const s = state.get(p.card.id);
    if (s === 'done' || s === 'visiting') return; // 循環は来た順のまま
    state.set(p.card.id, 'visiting');
    for (const d of cardDependencies(p.card)) {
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
      const off = [...cardDependencies(p.card)].filter((d) => oldIds.has(d) && !on.has(d));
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

// cardIds = 新データソースへ向け直す（または向け直した）質問。その質問に付いたフィルターだけを書き換える
export function planDashboard(d: Dashboard, m: IdMapping, cardIds: Set<number>): DashboardPlan {
  const before = dashboardBody(d);
  const warnings: string[] = [];
  let changed = 0;

  const dashcards = before.dashcards.map((dc) => {
    const cardId = dc['card_id'];
    if (typeof cardId !== 'number' || !cardIds.has(cardId)) return dc;
    const ctx = newContext(m);
    const pm = remap(dc['parameter_mappings'] ?? [], ctx);
    const vs = remap(dc['visualization_settings'] ?? {}, ctx);
    if (ctx.missing.length > 0) {
      warnings.push(`質問 ${cardId} のフィルターの割り当てに、新データソースにない列があります。この質問のカードは書き換えません`);
      return dc;
    }
    changed += ctx.changed;
    return { ...dc, parameter_mappings: pm, visualization_settings: vs };
  });

  const parameters = before.parameters.map((p) => {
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

function remapPerm(v: Json, m: IdMapping, warnings: string[]): Json {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  const out: JsonObject = {};
  for (const [k, x] of Object.entries(v)) {
    if (/^\d+$/.test(k) && m.oldTableIds.has(Number(k))) {
      const n = m.tables.get(Number(k));
      if (n === undefined) {
        warnings.push(`テーブル ${k} は新データソースにないので、その権限は移しません`);
        continue;
      }
      out[String(n)] = remapPerm(x, m, warnings);
    } else out[k] = remapPerm(x, m, warnings);
  }
  return out;
}

export function planPermissions(
  graph: PermissionGraph,
  m: IdMapping,
  groups: { id: number; name: string; magic_group_type?: string | null }[],
  newMd: DatabaseMetadata,
) {
  const changes: PermissionChange[] = [];
  const warnings: string[] = [];
  const admin = new Set(groups.filter((g) => g.magic_group_type === 'admin').map((g) => String(g.id)));
  const names = new Map(groups.map((g) => [String(g.id), g.name]));

  for (const [gid, dbs] of Object.entries(graph.groups)) {
    if (admin.has(gid)) continue; // 管理者は常に全部の権限
    const oldPerm = dbs[String(m.oldDb)];
    if (!oldPerm) continue;
    if ('data' in oldPerm) {
      warnings.push('データの権限が古い版の形式です。管理 > 権限 で手で設定してください');
      continue;
    }
    const after = remapPerm(oldPerm, m, warnings) as JsonObject;
    // テーブルごとの「クエリの作成」では、書いていないテーブルが「なし」にならないので、全テーブルを並べる
    const cq = after['create-queries'];
    if (cq && typeof cq === 'object' && !Array.isArray(cq)) {
      const filled: JsonObject = {};
      for (const [schema, sv] of Object.entries(cq)) {
        if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
          const tables: JsonObject = {};
          for (const t of newMd.tables.filter((t) => (t.schema ?? '') === schema)) tables[String(t.id)] = 'no';
          Object.assign(tables, sv);
          filled[schema] = tables;
        } else filled[schema] = sv;
      }
      after['create-queries'] = filled;
    }
    const before = dbs[String(m.newDb)] ?? null;
    const restore: JsonObject = { ...(before ?? {}) };
    for (const k of Object.keys(after)) {
      const none = NO_ACCESS[k];
      if (!(k in restore) && none !== undefined) restore[k] = none;
    }
    if (!same(before, after)) changes.push({ groupId: gid, groupName: names.get(gid) ?? gid, before, after, restore });
  }
  return { changes, warnings: [...new Set(warnings)] };
}
