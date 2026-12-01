// 書き換える前の定義の記録と、実行の前後の比べ方。
// 記録は利用者が JSON で保存し、「元に戻す」で読み込む。

import type { CardBody, CardPlan, DashboardBody, DashboardPlan, LegacyPlan, MetaChange, PermissionChange } from './plan';
import type { JsonObject, LegacyKind, RunResult } from './types';

export interface MigrationPlan {
  cards: CardPlan[]; // 書き換える質問（画面で外したものは入れない）
  dashboards: DashboardPlan[];
  meta: MetaChange[];
  permissions: PermissionChange[];
  legacy?: LegacyPlan[]; // 新のテーブルに作るセグメント・メトリック（v0.48 など）
}

export interface Backup {
  kind: 'metabase-source-switch-backup';
  version: 1;
  createdAt: string;
  metabaseUrl: string;
  oldDb: { id: number; name: string };
  newDb: { id: number; name: string };
  cards: { id: number; name: string; before: CardBody }[];
  dashboards: { id: number; name: string; before: DashboardBody }[];
  meta: { kind: 'table' | 'field'; id: number; label: string; before: JsonObject }[];
  permissions: { groupId: string; groupName: string; before: JsonObject | null }[];
  results?: ExecutionLog;
}

export interface ExecutionLog {
  items: { kind: string; id: number | string; name: string; ok: boolean; error?: string }[];
  runs: CompareRow[];
  total?: number; // 送る予定だった件数
  stopped?: boolean; // 「途中で止める」で止めた
  created?: { kind: LegacyKind; id: number; name: string }[]; // 新のテーブルに作ったセグメント・メトリック（元に戻すときに外す）
}

export function makeBackup(
  plan: MigrationPlan,
  metabaseUrl: string,
  oldDb: { id: number; name: string },
  newDb: { id: number; name: string },
  now: Date,
): Backup {
  return {
    kind: 'metabase-source-switch-backup',
    version: 1,
    createdAt: now.toISOString(),
    metabaseUrl,
    oldDb,
    newDb,
    cards: plan.cards.map((p) => ({ id: p.card.id, name: p.card.name, before: p.before })),
    dashboards: plan.dashboards.map((p) => ({ id: p.dashboard.id, name: p.dashboard.name, before: p.before })),
    meta: plan.meta.map((c) => ({ kind: c.kind, id: c.newId, label: c.label, before: c.before })),
    permissions: plan.permissions.map((c) => ({ groupId: c.groupId, groupName: c.groupName, before: c.restore })),
  };
}

export function parseBackup(text: string): Backup {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  const isDb = (x: unknown) => isObj(x) && typeof x['id'] === 'number' && typeof x['name'] === 'string';
  const listOf = (x: unknown, ok: (e: Record<string, unknown>) => boolean) => Array.isArray(x) && x.every((e) => isObj(e) && ok(e));
  if (!isObj(j) || j['kind'] !== 'metabase-source-switch-backup' || j['version'] !== 1) {
    throw new Error('この画面で保存した「書き換える前の記録」ではありません');
  }
  const ok =
    typeof j['metabaseUrl'] === 'string' &&
    typeof j['createdAt'] === 'string' &&
    isDb(j['oldDb']) &&
    isDb(j['newDb']) &&
    listOf(j['cards'], (e) => typeof e['id'] === 'number' && isObj(e['before']) && isObj(e['before']['dataset_query'])) &&
    listOf(j['dashboards'], (e) => typeof e['id'] === 'number' && isObj(e['before']) && Array.isArray(e['before']['dashcards'])) &&
    listOf(j['meta'], (e) => (e['kind'] === 'table' || e['kind'] === 'field') && typeof e['id'] === 'number' && isObj(e['before'])) &&
    listOf(j['permissions'], (e) => typeof e['groupId'] === 'string' && (e['before'] === null || isObj(e['before']))) &&
    (j['results'] === undefined ||
      (isObj(j['results']) &&
        Array.isArray(j['results']['items']) &&
        Array.isArray(j['results']['runs']) &&
        (j['results']['created'] === undefined ||
          listOf(j['results']['created'], (e) => (e['kind'] === 'segment' || e['kind'] === 'metric') && typeof e['id'] === 'number'))));
  if (!ok) throw new Error('記録の中身が欠けているか、形が違います。保存したままの JSON を読み込んでください');
  return j as unknown as Backup;
}

// ---------------------------------------------------------------------------
// 実行の前後の比べ方
// ---------------------------------------------------------------------------

export interface CompareRow {
  id: number;
  name: string;
  before: RunResult | null;
  after: RunResult | null;
  same: boolean;
}

export function compareRuns(
  cards: { id: number; name: string }[],
  before: Map<number, RunResult>,
  after: Map<number, RunResult>,
): CompareRow[] {
  return cards.map((c) => {
    const b = before.get(c.id) ?? null;
    const a = after.get(c.id) ?? null;
    const same = !!b && !!a && b.status === a.status && b.rowCount === a.rowCount;
    return { id: c.id, name: c.name, before: b, after: a, same };
  });
}
