// ステップ 2・3：Metabase から読むだけの処理

import type { Card, Dashboard, DatabaseMetadata, LegacyItems, PermissionGraph, PermissionGroup } from '../core/types';
import type { Metabase } from './metabase';

export interface OldSource {
  md: DatabaseMetadata;
  cards: Card[];
  dashboards: Dashboard[]; // 旧データソースの質問を載せているもの
  graph: PermissionGraph;
  groups: PermissionGroup[];
  // テーブルに付くセグメントとメトリック（v0.48 など）。全部のテーブルのもの（新のテーブルに同じものがあるかを見るため）
  legacy?: LegacyItems;
}

export async function extractOld(
  mb: Metabase,
  dbId: number,
  onProgress: (text: string) => void,
): Promise<OldSource> {
  onProgress('テーブルと列を読んでいます');
  const md = await mb.metadata(dbId);
  onProgress('質問の一覧を読んでいます');
  const list = await mb.cardsOfDatabase(dbId);
  const cards: Card[] = [];
  for (const [i, c] of list.entries()) {
    onProgress(`質問の定義を読んでいます（${i + 1} / ${list.length}）`);
    cards.push(await mb.card(c.id));
  }
  const ids = new Set(cards.map((c) => c.id));
  onProgress('ダッシュボードを読んでいます');
  const dlist = await mb.dashboards();
  const dashboards: Dashboard[] = [];
  for (const [i, d] of dlist.entries()) {
    onProgress(`ダッシュボードを読んでいます（${i + 1} / ${dlist.length}）`);
    const full = await mb.dashboard(d.id);
    const uses = (full.dashcards ?? []).some(
      (dc) => (dc.card_id !== null && ids.has(dc.card_id)) || (dc.series ?? []).some((s) => ids.has(s.id)),
    );
    if (uses) dashboards.push(full);
  }
  onProgress('権限を読んでいます');
  const [graph, groups] = await Promise.all([mb.permissionGraph(), mb.permissionGroups()]);
  onProgress('セグメントとメトリックを読んでいます');
  const [seg, met] = await Promise.all([mb.legacyItems('segment'), mb.legacyItems('metric')]);
  const legacy: LegacyItems = { supported: seg.supported && met.supported, segments: seg.items, metrics: met.items };
  return { md, cards, dashboards, graph, groups, legacy };
}
