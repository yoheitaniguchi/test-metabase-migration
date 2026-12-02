// 付け替えの計画を組み立てる（1 つの旧→新の組）。
// app/src/App.tsx の useMemo（mapping と derived）にあった手順を、画面から切り離して core に移したもの。
// 中身は同じ手順・同じ順番で呼ぶ。サイト内の複数の組は core/sitePlan.ts の buildSitePlan でまとめる

import type { MigrationPlan } from './backup';
import { buildMapping, type IdMapping, type Overrides } from './mapping';
import {
  blockOnLegacy,
  chooseCards,
  legacyIndex,
  planCard,
  planDashboard,
  planLegacy,
  planMetadata,
  planPermissions,
  type CardPlan,
  type DashboardPlan,
  type LegacyPlan,
} from './plan';
import type { Card, Dashboard, DatabaseMetadata, LegacyItems, PermissionGraph, PermissionGroup } from './types';

// 旧データソースから読み出したもの（app/src/api/extract.ts の OldSource と同じ形）
export interface SwitchSource {
  md: DatabaseMetadata;
  cards: Card[];
  dashboards: Dashboard[]; // 旧データソースの質問を載せているもの
  graph: PermissionGraph;
  groups: PermissionGroup[];
  legacy?: LegacyItems; // テーブルに付くセグメントとメトリック（v0.48 など）
}

export interface SwitchPlan {
  mapping: IdMapping;
  cards: CardPlan[]; // 画面に出す全部の質問（外したもの・送れないものも含む）
  dashboards: DashboardPlan[]; // 変えるところか注意があるもの
  meta: ReturnType<typeof planMetadata>;
  perms: ReturnType<typeof planPermissions>;
  legacy: LegacyPlan[];
  plan: MigrationPlan; // 実行に渡すもの
}

export function buildSwitchPlan(
  oldSrc: SwitchSource,
  newMd: DatabaseMetadata,
  overrides: Overrides,
  excluded: Set<number>,
): SwitchPlan {
  const mapping = buildMapping(oldSrc.md, newMd, overrides);
  const enginesDiffer = oldSrc.md.engine !== newMd.engine;
  const lidx = legacyIndex(oldSrc.legacy, mapping);
  const legacy = planLegacy(oldSrc.legacy, mapping);
  const { cards, chosen } = chooseCards(
    blockOnLegacy(
      oldSrc.cards.map((c) => planCard(c, mapping, enginesDiffer, lidx)),
      legacy,
    ),
    excluded,
  );
  const ids = new Set(chosen.map((p) => p.card.id));
  const oldIds = new Set(oldSrc.cards.map((c) => c.id));
  const dashboards = oldSrc.dashboards
    .map((d) => planDashboard(d, mapping, ids, oldIds))
    .filter((d) => d.changed > 0 || d.warnings.length > 0);
  const meta = planMetadata(oldSrc.md, newMd, mapping);
  const perms = planPermissions(oldSrc.graph, mapping, oldSrc.groups, newMd, overrides.schemaRename ?? null);
  const plan: MigrationPlan = {
    cards: chosen,
    dashboards: dashboards.filter((d) => d.changed > 0),
    meta: meta.changes,
    permissions: perms.changes,
    legacy: legacy.filter((p) => p.body),
  };
  return { mapping, cards, dashboards, meta, perms, legacy, plan };
}
