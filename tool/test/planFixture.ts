// 実行計画のテストに使う、付け替えの計画と、付け替える前のサイト（状態を持つ偽の Metabase）。
// doneIf.test.ts（#42）と script.test.ts（#43）で使う
import type { MigrationPlan } from '../src/core/backup';
import { emptyOverrides } from '../src/core/mapping';
import { buildSwitchPlan } from '../src/core/switchPlan';
import type { Card, Dashboard, DatabaseMetadata, JsonObject, LegacyItems, PermissionGraph, PermissionGroup } from '../src/core/types';
import cardsJson from './fixtures/cards_old.json';
import dashboardsJson from './fixtures/dashboards.json';
import groupsJson from './fixtures/groups.json';
import oldMdJson from './fixtures/metadata_old.json';
import newMdJson from './fixtures/metadata_new.json';
import graphJson from './fixtures/permissions_graph.json';
import { memApi } from './memApi';

export const NEW_DB = (newMdJson as { id: number }).id;
export const opts = { onProgress: () => {}, shouldStop: () => false };
export const SITE = { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' };

const legacy = {
  supported: true,
  segments: [{ id: 1, name: '大口の注文', table_id: 10, definition: { 'source-table': 10 }, caveats: '返品を含む' }],
  metrics: [],
} as unknown as LegacyItems;
const useSegment = {
  id: 900, name: 'セグメントを使う質問', database_id: 2, table_id: 10, query_type: 'query', type: 'question', collection_id: null,
  dataset_query: { type: 'query', database: 2, query: { 'source-table': 10, filter: ['segment', 1] } },
  visualization_settings: {}, result_metadata: [],
} as unknown as Card;
export const cards = () => [...(structuredClone(cardsJson) as unknown as Card[]), useSegment];
export const dashPlan = {
  dashboard: { id: 77, name: 'ダッシュボード' } as Dashboard,
  changed: 1,
  warnings: [],
  before: { dashcards: [{ id: 1, card_id: 900, row: 0 }], parameters: [] },
  after: { dashcards: [{ id: 1, card_id: 900, row: 1 }], parameters: [] },
} as unknown as MigrationPlan['dashboards'][number];

export const switchPlan = (): MigrationPlan => {
  const p = buildSwitchPlan(
    {
      md: structuredClone(oldMdJson) as unknown as DatabaseMetadata,
      cards: cards(),
      dashboards: structuredClone(dashboardsJson) as unknown as Dashboard[],
      graph: structuredClone(graphJson) as unknown as PermissionGraph,
      groups: structuredClone(groupsJson) as unknown as PermissionGroup[],
      legacy,
    },
    structuredClone(newMdJson) as unknown as DatabaseMetadata,
    emptyOverrides(),
    new Set(),
  ).plan;
  return { ...p, dashboards: [...p.dashboards, dashPlan] };
};

// 付け替える前のサイト：質問とダッシュボードは書き換える前のまま
export const site = () =>
  memApi({
    objects: new Map<string, JsonObject>([
      ...cards().map((c) => [`/api/card/${c.id}`, c as unknown as JsonObject] as [string, JsonObject]),
      ['/api/dashboard/77', structuredClone(dashPlan.before) as unknown as JsonObject],
    ]),
  });

