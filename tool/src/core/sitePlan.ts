// サイト内の複数の旧→新の組を、1 つの計画にまとめる（F-1、R1）。
// 組ごとの計画は buildSwitchPlan で作り、組をまたぐところ（ダッシュボード、多重割り当て、別の組の質問を参照する SQL）をここで合わせる。
// 形の説明は docs/tool/execution-plan.md の「複数の組」。

import type { DbRef, MigrationPlan, PairPlan } from './backup';
import type { Overrides } from './mapping';
import { planDashboard, type CardPlan, type DashboardPlan } from './plan';
import { buildSwitchPlan, type SwitchPlan, type SwitchSource } from './switchPlan';
import type { Dashboard, DatabaseMetadata, Json } from './types';

// 画面で決める、組 1 つ分の入力
export interface SitePairInput {
  oldDb: DbRef;
  newDb: DbRef;
  source: SwitchSource; // 旧データソースから読み出したもの
  newMd: DatabaseMetadata;
  overrides: Overrides;
  excluded: Set<number>; // 画面で外した質問
  include: boolean; // この組を計画に入れるか（R1：組は選べる）
}

// 実行と記録に渡す、サイト全体の計画
export interface SitePlan {
  pairs: PairPlan[]; // 計画に入れた組。plan.dashboards は空（ダッシュボードはサイトでまとめて下に持つ）
  dashboards: DashboardPlan[]; // 全部の組の対応を合わせて 1 回だけ送るもの
  stops: string[]; // 実行できない理由。1 つでもあれば実行計画を作らない
}

export interface SitePlanResult {
  pairs: (SwitchPlan & { oldDb: DbRef; newDb: DbRef; include: boolean })[]; // 計画に入れた組の、画面に出すもの
  dashboards: DashboardPlan[]; // 変えるところか注意があるもの（画面に出す）
  plan: SitePlan; // plan.stops に、実行できない理由（組をまたぐ多重割り当てなど）
}

const dbLabel = (d: DbRef) => `「${d.name}」（${d.id}）`;

// 組をまたぐ割り当ての食い違い。別の旧が同じ新を指す、同じ旧を 2 つの組に入れる、ある組の新が別の組の旧になっている
export function pairStops(pairs: { oldDb: DbRef; newDb: DbRef }[]): string[] {
  const stops: string[] = [];
  const byNew = new Map<number, DbRef[]>();
  const byOld = new Map<number, DbRef[]>();
  for (const p of pairs) {
    byNew.set(p.newDb.id, [...(byNew.get(p.newDb.id) ?? []), p.oldDb]);
    byOld.set(p.oldDb.id, [...(byOld.get(p.oldDb.id) ?? []), p.newDb]);
    if (p.oldDb.id === p.newDb.id) stops.push(`旧と新が同じデータソース ${dbLabel(p.oldDb)} です`);
  }
  for (const p of pairs) {
    const olds = byNew.get(p.newDb.id)!;
    if (olds.length > 1 && olds[0] === p.oldDb)
      stops.push(`新のデータソース ${dbLabel(p.newDb)} に、旧の ${olds.map(dbLabel).join('と')} を割り当てています。1 つの新には 1 つの旧だけを割り当ててください`);
    const news = byOld.get(p.oldDb.id)!;
    if (news.length > 1 && news[0] === p.newDb)
      stops.push(`旧のデータソース ${dbLabel(p.oldDb)} を、${news.map(dbLabel).join('と')} の 2 つ以上に割り当てています`);
    if (byOld.has(p.newDb.id) && p.oldDb.id !== p.newDb.id)
      stops.push(`${dbLabel(p.newDb)} が、ある組では新、別の組では旧になっています。付け替える順番で結果が変わるので、組を分けて実行してください`);
  }
  return [...new Set(stops)];
}

// SQL の {{#123}}（保存した質問を参照する変数）が指す質問の ID
export function sqlCardRefs(q: Json): number[] {
  const out = new Set<number>();
  const walk = (x: Json) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x !== null && typeof x === 'object') {
      if (x['type'] === 'card' && typeof x['card-id'] === 'number') out.add(x['card-id']);
      Object.values(x).forEach(walk);
    }
  };
  const tags = (x: Json): void => {
    if (Array.isArray(x)) x.forEach(tags);
    else if (x !== null && typeof x === 'object')
      for (const [k, v] of Object.entries(x)) {
        if (k === 'template-tags') walk(v);
        else tags(v);
      }
  };
  tags(q);
  return [...out];
}

// 別の組の質問を {{#}} で参照する SQL で、参照先の質問を今回書き換えないもの（その組を計画に入れていない、または外した）
function crossPairSql(p: CardPlan, own: number, owner: Map<number, number>, sent: Set<number>, names: string[]): string | null {
  const refs = sqlCardRefs(p.before.dataset_query).filter((id) => {
    const o = owner.get(id);
    return o !== undefined && o !== own && !sent.has(id);
  });
  if (refs.length === 0) return null;
  const where = [...new Set(refs.map((id) => names[owner.get(id)!]!))].join('、');
  return `SQL が、別の組（${where}）の質問 ${refs.join('、')} を {{#}} で参照しています。その質問は今回書き換えないので、付け替えたあとに SQL が通るか確かめてください。なお Metabase 0.48 では、別のデータソースの質問を参照する SQL はもともと通りません（書き換える前から「参照された質問が見つからない」になり、付け替えのせいではありません）`;
}

type DashStep = { m: SwitchPlan['mapping']; ids: Set<number>; oldIds: Set<number> };

// ダッシュボードを、全部の組の対応を順に当てて 1 つにする（後の組が前の組の変更を上書きしないように）。
// 組ごとの対応は、その組の旧データソースの ID にしか触らないので、順に重ねても混ざらない
function planSiteDashboard(d: Dashboard, steps: [DashStep, ...DashStep[]]): DashboardPlan {
  const [head, ...rest] = steps;
  const first = planDashboard(d, head.m, head.ids, head.oldIds);
  let last = first;
  let changed = first.changed;
  const warnings = [...first.warnings];
  for (const s of rest) {
    last = planDashboard({ ...d, ...last.after } as unknown as Dashboard, s.m, s.ids, s.oldIds);
    changed += last.changed;
    warnings.push(...last.warnings);
  }
  return { dashboard: d, changed, warnings: [...new Set(warnings)], before: first.before, after: last.after };
}

export function buildSitePlan(inputs: SitePairInput[]): SitePlanResult {
  const on = inputs.filter((p) => p.include);
  const stops = pairStops(on);
  const names = inputs.map((p) => `旧 ${p.oldDb.name}`);

  const built = on.map((p) => ({ input: p, sp: buildSwitchPlan(p.source, p.newMd, p.overrides, p.excluded) }));

  // 質問 → どの組（inputs の番号）の旧データソースのものか。計画に入れていない組の質問も含める
  const owner = new Map<number, number>();
  inputs.forEach((p, i) => p.source.cards.forEach((c) => owner.set(c.id, i)));
  const sent = new Set(built.flatMap((b) => b.sp.plan.cards.map((c) => c.card.id)));

  const pairs = built.map(({ input, sp }) => {
    const own = inputs.indexOf(input);
    const mark = (c: CardPlan): CardPlan => {
      if (c.status === 'blocked') return c;
      const why = crossPairSql(c, own, owner, sent, names);
      return why ? { ...c, status: 'sql-review', reasons: [...c.reasons, why] } : c;
    };
    const cards = sp.cards.map(mark);
    const byId = new Map(cards.map((c) => [c.card.id, c]));
    const plan: MigrationPlan = { ...sp.plan, cards: sp.plan.cards.map((c) => byId.get(c.card.id)!), dashboards: [] };
    return { ...sp, cards, plan, oldDb: input.oldDb, newDb: input.newDb, include: true };
  });

  // ダッシュボード：どれかの組の旧の質問を載せているものを、全部の組の対応を合わせて 1 つにする
  const all = new Map<number, Dashboard>();
  for (const b of built) for (const d of b.input.source.dashboards) if (!all.has(d.id)) all.set(d.id, d);
  const steps = built.map((b) => ({
    m: b.sp.mapping,
    ids: new Set(b.sp.plan.cards.map((c) => c.card.id)),
    oldIds: new Set(b.input.source.cards.map((c) => c.id)),
  }));
  const [head, ...rest] = steps;
  const dashboards = !head
    ? []
    : [...all.values()].map((d) => planSiteDashboard(d, [head, ...rest])).filter((d) => d.changed > 0 || d.warnings.length > 0);

  return {
    pairs,
    dashboards,
    plan: {
      pairs: pairs.map((p) => ({ oldDb: p.oldDb, newDb: p.newDb, plan: p.plan })),
      dashboards: dashboards.filter((d) => d.changed > 0),
      stops: on.length === 0 ? ['計画に入れる組がありません', ...stops] : stops,
    },
  };
}

// 組 1 つの計画を、サイトの計画の形にする（ダッシュボードはその組のものをそのまま使う）
export const sitePlanOf = (p: PairPlan): SitePlan => ({
  pairs: [{ ...p, plan: { ...p.plan, dashboards: [] } }],
  dashboards: p.plan.dashboards,
  stops: [],
});
