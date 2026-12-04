// 書き換える前の定義の記録と、実行の前後の比べ方。
// 記録は利用者が JSON で保存し、「元に戻す」で読み込む。実行の結果（results）を足したものが実行記録（F-8）になる。
// 形の説明は docs/tool/record-format.md。

import type { CardBody, CardPlan, DashboardBody, DashboardPlan, LegacyPlan, MetaChange, PermissionChange } from './plan';
import { planIdOf } from './guards';
import type { SitePlan } from './sitePlan';
import type { CreatedKind, JsonObject, RunResult } from './types';

export interface MigrationPlan {
  cards: CardPlan[]; // 書き換える質問（画面で外したものは入れない）
  dashboards: DashboardPlan[];
  meta: MetaChange[];
  permissions: PermissionChange[];
  legacy?: LegacyPlan[]; // 新のテーブルに作るセグメント・メトリック（v0.48 など）
}

export interface DbRef {
  id: number;
  name: string;
}

// 記録を取った Metabase（サイト）。uuid は Metabase の site-uuid（前の形の記録にはないので null）
export interface SiteInfo {
  name: string; // サイト定義（sites.json）の名前
  uuid: string | null;
  url: string;
}

// 実行した人（R3：ログインした作業用管理者のメールアドレス）。
// API キーでつないだときは、Metabase から見た実行者はキーになり、だれが実行したかは記録に残らない（R5）
export type Executor =
  | { via: 'session'; email: string }
  | { via: 'api-key'; label: string } // キーに付けた名前（Metabase がキーのユーザーとして返す名前）
  | { via: 'unknown' }; // 前の形（version 1）の記録

// 旧新の組 1 つ分の、書き換える前の定義
export interface PairBackup {
  oldDb: DbRef;
  newDb: DbRef;
  cards: { id: number; name: string; before: CardBody }[];
  meta: { kind: 'table' | 'field'; id: number; label: string; before: JsonObject }[];
  permissions: { groupId: string; groupName: string; before: JsonObject | null }[];
}

export interface Backup {
  kind: 'metabase-source-switch-backup';
  version: 2;
  createdAt: string; // 記録を取った（書き換える前の）日時
  site: SiteInfo;
  executor: Executor;
  pairs: PairBackup[]; // サイトの中の旧新の組（R1：1 回の実行で全部の組を送る）
  // ダッシュボードはサイトで 1 回だけ送るので、組ではなくサイトに付ける（複数の組の質問を載せていても 1 つ）
  dashboards: { id: number; name: string; before: DashboardBody }[];
  // 計画の指紋（core/guards.ts の planIdOf）。同じ計画を 2 回送らないために使う（S3）。この項目より前に保存した記録にはない
  planId?: string;
  results?: ExecutionLog;
  rollback?: ExecutionLog; // 元に戻した結果（withRollback で足す）。元に戻し終えた記録は、同じ計画の再実行の確かめ（S3）で数えない
  upgradedFrom?: 1; // 前の形の記録を読み込んで、この形に直したもの
}

export interface ExecutionLog {
  // done は、送る前に確かめたらもう済んでいたので送らなかったもの（#42。ok は true）
  items: { kind: string; id: number | string; name: string; ok: boolean; error?: string; done?: true }[];
  runs: CompareRow[];
  total?: number; // 送る予定だった件数
  stopped?: boolean; // 「途中で止める」で止めた
  created?: { kind: CreatedKind; id: number; name: string }[]; // 作ったもの（付け替え：新のテーブルのセグメント・メトリック、F-4：追加したもの）。元に戻すときにアーカイブする
  startedAt?: string;
  finishedAt?: string;
}

// 実行のあとに、元に戻すよう促すか（R2：自動では戻さない）。
// 失敗が 1 件でもある、または途中で止めたときは、強く促す。送れたが前後で行数が違う質問があるときは、確かめるよう促す
export function rollbackAdvice(log: ExecutionLog): { level: 'strong' | 'check'; message: string } | null {
  const failed = log.items.filter((i) => !i.ok).length;
  if (failed > 0 || log.stopped)
    return {
      level: 'strong',
      message: `${log.stopped ? '途中で止めたので、送っていないものがあります。' : ''}${failed > 0 ? `${failed} 件を書き換えられませんでした。` : ''}サイトの中で、新に向いたものと旧のままのものが混ざっています。保存した記録で「元に戻す」を行ってから、原因を直して実行し直してください（自動では戻しません）`,
    };
  const differ = log.runs.filter((r) => !r.same);
  if (differ.length > 0)
    return {
      level: 'check',
      message: `書き換える前と後で、結果が違う質問が ${differ.length} 件あります（${differ.map((r) => r.id).join('、')}）。中身を確かめ、おかしければ「元に戻す」を行ってください`,
    };
  return null;
}

// 組 1 つ分の計画
export interface PairPlan {
  oldDb: DbRef;
  newDb: DbRef;
  plan: MigrationPlan;
}

// 記録の中身（組ごとの旧新と、書き換える前の定義）。ダッシュボードはサイトで 1 回
function backupBody(sp: SitePlan): Pick<Backup, 'pairs' | 'dashboards'> {
  return {
    pairs: sp.pairs.map(({ oldDb, newDb, plan }) => ({
      oldDb,
      newDb,
      cards: plan.cards.map((p) => ({ id: p.card.id, name: p.card.name, before: p.before })),
      meta: plan.meta.map((c) => ({ kind: c.kind, id: c.newId, label: c.label, before: c.before })),
      permissions: plan.permissions.map((c) => ({ groupId: c.groupId, groupName: c.groupName, before: c.restore })),
    })),
    dashboards: sp.dashboards.map((p) => ({ id: p.dashboard.id, name: p.dashboard.name, before: p.before })),
  };
}

// サイトの計画の指紋（S3）。記録の planId と同じもの
export const sitePlanId = (sp: SitePlan) => planIdOf(backupBody(sp));

// サイトの計画（core/sitePlan.ts）から、書き換える前の記録を作る
export function makeBackup(sp: SitePlan, site: SiteInfo, executor: Executor, now: Date): Backup {
  const body = backupBody(sp);
  return {
    kind: 'metabase-source-switch-backup',
    version: 2,
    createdAt: now.toISOString(),
    site,
    executor,
    ...body,
    planId: planIdOf(body),
  };
}

// 元に戻した結果を記録に足す。画面はこれを保存し直す（同じ計画を作り直して実行できるようにするため）
export const withRollback = (b: Backup, log: ExecutionLog): Backup => ({ ...b, rollback: log });

// 記録の中の、全部の組の質問
export const backupCards = (b: Backup) => b.pairs.flatMap((p) => p.cards);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isDb = (x: unknown) => isObj(x) && typeof x['id'] === 'number' && typeof x['name'] === 'string';
const listOf = (x: unknown, ok: (e: Record<string, unknown>) => boolean) => Array.isArray(x) && x.every((e) => isObj(e) && ok(e));
const okCards = (x: unknown) => listOf(x, (e) => typeof e['id'] === 'number' && isObj(e['before']) && isObj(e['before']['dataset_query']));
const okDashboards = (x: unknown) => listOf(x, (e) => typeof e['id'] === 'number' && isObj(e['before']) && Array.isArray(e['before']['dashcards']));
const okMeta = (x: unknown) => listOf(x, (e) => (e['kind'] === 'table' || e['kind'] === 'field') && typeof e['id'] === 'number' && isObj(e['before']));
const okPerms = (x: unknown) => listOf(x, (e) => typeof e['groupId'] === 'string' && (e['before'] === null || isObj(e['before'])));
// 実行記録の形。created に入ってよい種類は、付け替えではセグメント・メトリックだけ（F-4 の記録は changePlan.ts から種類を渡す）
export const okResults = (r: unknown, kinds: readonly string[] = ['segment', 'metric']) =>
  r === undefined ||
  (isObj(r) &&
    Array.isArray(r['items']) &&
    Array.isArray(r['runs']) &&
    (r['created'] === undefined || listOf(r['created'], (e) => kinds.includes(String(e['kind'])) && typeof e['id'] === 'number')));
export const okExecutor = (x: unknown) =>
  isObj(x) &&
  ((x['via'] === 'session' && typeof x['email'] === 'string') || (x['via'] === 'api-key' && typeof x['label'] === 'string') || x['via'] === 'unknown');

const BROKEN = '記録の中身が欠けているか、形が違います。保存したままの JSON を読み込んでください';

// 記録を読み込む。前の形（version 1：旧新の組が 1 つ、サイトと実行者なし）は、この形に直して読む
export function parseBackup(text: string): Backup {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  // スクリプト（#43・#44）の実行記録は、中の backup（書き換える前の記録に結果を足したもの）を読む
  if (isObj(j) && j['kind'] === 'metabase-script-result') {
    if (!isObj(j['backup'])) throw new Error('スクリプトの実行記録ですが、付け替えの記録が入っていません（データソースの登録の記録は、元に戻すには使えません）');
    j = j['backup'];
  }
  if (!isObj(j) || j['kind'] !== 'metabase-source-switch-backup') {
    throw new Error('この画面で保存した「書き換える前の記録」ではありません');
  }
  if (j['version'] === 1) return upgradeV1(j);
  if (j['version'] !== 2) {
    throw new Error(`この記録の形（version ${String(j['version'])}）は、このツールでは読めません。記録を保存したときの版のツールで元に戻してください`);
  }
  const site = j['site'];
  const ok =
    typeof j['createdAt'] === 'string' &&
    isObj(site) &&
    typeof site['name'] === 'string' &&
    typeof site['url'] === 'string' &&
    (site['uuid'] === null || typeof site['uuid'] === 'string') &&
    okExecutor(j['executor']) &&
    Array.isArray(j['pairs']) &&
    j['pairs'].length > 0 &&
    listOf(j['pairs'], (p) => isDb(p['oldDb']) && isDb(p['newDb']) && okCards(p['cards']) && okMeta(p['meta']) && okPerms(p['permissions'])) &&
    okDashboards(j['dashboards']) &&
    (j['planId'] === undefined || typeof j['planId'] === 'string') &&
    okResults(j['results']) &&
    okResults(j['rollback']);
  if (!ok) throw new Error(BROKEN);
  return j as unknown as Backup;
}

function upgradeV1(j: Record<string, unknown>): Backup {
  const ok =
    typeof j['metabaseUrl'] === 'string' &&
    typeof j['createdAt'] === 'string' &&
    isDb(j['oldDb']) &&
    isDb(j['newDb']) &&
    okCards(j['cards']) &&
    okDashboards(j['dashboards']) &&
    okMeta(j['meta']) &&
    okPerms(j['permissions']) &&
    okResults(j['results']);
  if (!ok) throw new Error(BROKEN);
  const v1 = j as unknown as {
    createdAt: string;
    metabaseUrl: string;
    oldDb: DbRef;
    newDb: DbRef;
    cards: PairBackup['cards'];
    dashboards: Backup['dashboards'];
    meta: PairBackup['meta'];
    permissions: PairBackup['permissions'];
    results?: ExecutionLog;
  };
  return {
    kind: 'metabase-source-switch-backup',
    version: 2,
    createdAt: v1.createdAt,
    site: { name: '', uuid: null, url: v1.metabaseUrl },
    executor: { via: 'unknown' },
    pairs: [{ oldDb: v1.oldDb, newDb: v1.newDb, cards: v1.cards, meta: v1.meta, permissions: v1.permissions }],
    dashboards: v1.dashboards,
    ...(v1.results ? { results: v1.results } : {}),
    upgradedFrom: 1,
  };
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
