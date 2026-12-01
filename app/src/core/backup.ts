// 書き換える前の定義の記録と、実行の前後の比べ方。
// 記録は利用者が JSON で保存し、「元に戻す」で読み込む。

import type { CardBody, CardPlan, DashboardBody, DashboardPlan, MetaChange, PermissionChange } from './plan';
import type { JsonObject, RunResult } from './types';

export interface MigrationPlan {
  cards: CardPlan[]; // 書き換える質問（画面で外したものは入れない）
  dashboards: DashboardPlan[];
  meta: MetaChange[];
  permissions: PermissionChange[];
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
  const b = j as Partial<Backup>;
  if (b?.kind !== 'metabase-source-switch-backup' || b.version !== 1 || !Array.isArray(b.cards)) {
    throw new Error('この画面で保存した「書き換える前の記録」ではありません');
  }
  return b as Backup;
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
