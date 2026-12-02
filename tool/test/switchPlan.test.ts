// 計画の組み立て（buildSwitchPlan）が、既存の画面（app/src/App.tsx）と同じ計画を作ることの確認。
// appPlan は app/src/App.tsx の useMemo（mapping と derived）の手順をそのまま写したもの。比べる相手として使う

import { describe, expect, it } from 'vitest';
import type { MigrationPlan } from '../src/core/backup';
import { buildMapping, emptyOverrides, type Overrides } from '../src/core/mapping';
import {
  blockOnLegacy,
  chooseCards,
  legacyIndex,
  planCard,
  planDashboard,
  planLegacy,
  planMetadata,
  planPermissions,
} from '../src/core/plan';
import { buildSwitchPlan, type SwitchSource } from '../src/core/switchPlan';
import type { Card, Dashboard, DatabaseMetadata, LegacyItems, PermissionGraph, PermissionGroup } from '../src/core/types';
import cardsJson from './fixtures/cards_old.json';
import dashboardsJson from './fixtures/dashboards.json';
import groupsJson from './fixtures/groups.json';
import oldMdJson from './fixtures/metadata_old.json';
import newMdJson from './fixtures/metadata_new.json';
import graphJson from './fixtures/permissions_graph.json';

function appPlan(oldSrc: SwitchSource, newMd: DatabaseMetadata, overrides: Overrides, excluded: Set<number>) {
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

// 読み出しのたびに別のものを渡す（関数の中で入力を書き換えていないかも分かるように）
const source = (legacy?: LegacyItems, extraCards: Card[] = []): SwitchSource => ({
  md: structuredClone(oldMdJson) as unknown as DatabaseMetadata,
  cards: [...(structuredClone(cardsJson) as unknown as Card[]), ...extraCards],
  dashboards: structuredClone(dashboardsJson) as unknown as Dashboard[],
  graph: structuredClone(graphJson) as unknown as PermissionGraph,
  groups: structuredClone(groupsJson) as unknown as PermissionGroup[],
  legacy,
});
const newMd = () => structuredClone(newMdJson) as unknown as DatabaseMetadata;

describe('計画の組み立て（App.tsx と同じ計画を作る）', () => {
  it('対応を手で変えず、外す質問もないとき', () => {
    const got = buildSwitchPlan(source(), newMd(), emptyOverrides(), new Set());
    expect(got).toEqual(appPlan(source(), newMd(), emptyOverrides(), new Set()));
    // 比べる意味があることの確認：質問・メタデータ・権限が計画に入り、ダッシュボードも画面に出る
    expect(got.plan.cards.length).toBeGreaterThan(0);
    expect(got.dashboards.length).toBeGreaterThan(0);
    expect(got.plan.meta.length).toBeGreaterThan(0);
    expect(got.plan.permissions.length).toBeGreaterThan(0);
  });

  it('画面で外した質問は、計画の質問に入らず、それを載せたダッシュボードも同じに扱う', () => {
    const all = buildSwitchPlan(source(), newMd(), emptyOverrides(), new Set());
    const off = all.plan.cards[0]!.card.id;
    const got = buildSwitchPlan(source(), newMd(), emptyOverrides(), new Set([off]));
    expect(got).toEqual(appPlan(source(), newMd(), emptyOverrides(), new Set([off])));
    expect(got.plan.cards.map((p) => p.card.id)).not.toContain(off);
    expect(got.cards.map((p) => p.card.id)).toContain(off); // 画面の一覧には残る
  });

  it('対応を手で変えたとき（テーブルを対応させない）', () => {
    const ov: Overrides = { ...emptyOverrides(), tables: { '13': null } };
    expect(buildSwitchPlan(source(), newMd(), ov, new Set())).toEqual(appPlan(source(), newMd(), ov, new Set()));
  });

  it('セグメント・メトリックがあるとき：作れるものは計画に入り、作れないものを使う質問は送らない', () => {
    // orders（10）のセグメントは作れる。zz_dummy（13）は対応させないので、そこのメトリックは作れない
    const legacy = {
      supported: true,
      segments: [{ id: 1, name: '大口の注文', table_id: 10, definition: { 'source-table': 10 } }],
      metrics: [{ id: 2, name: '件数', table_id: 13, definition: { 'source-table': 13, aggregation: [['count']] } }],
    } as unknown as LegacyItems;
    const useMetric = {
      id: 900,
      name: 'メトリックを使う質問',
      database_id: 2,
      table_id: 13,
      query_type: 'query',
      type: 'question',
      collection_id: null,
      dataset_query: { type: 'query', database: 2, query: { 'source-table': 13, aggregation: [['metric', 2]] } },
      visualization_settings: {},
      result_metadata: [],
    } as unknown as Card;
    const ov: Overrides = { ...emptyOverrides(), tables: { '13': null } };
    const got = buildSwitchPlan(source(legacy, [useMetric]), newMd(), ov, new Set());
    expect(got).toEqual(appPlan(source(legacy, [useMetric]), newMd(), ov, new Set()));
    expect(got.plan.legacy?.map((p) => p.old.name)).toEqual(['大口の注文']);
    expect(got.cards.find((p) => p.card.id === 900)?.status).toBe('blocked');
    expect(got.plan.cards.map((p) => p.card.id)).not.toContain(900);
  });

  it('入力を書き換えない', () => {
    const src = source();
    const before = structuredClone(src);
    buildSwitchPlan(src, newMd(), emptyOverrides(), new Set());
    expect(src).toEqual(before);
  });
});
