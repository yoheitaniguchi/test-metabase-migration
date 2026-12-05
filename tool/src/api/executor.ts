// 実行器：実行計画（core/execplan.ts）の呼び出しを上から 1 件ずつ送る。
// 失敗してもほかは続け、止める条件に当てはまるものは送らない。途中で止められる。
// 送る順番や止める条件は計画の側で決まっているので、ここでは決めない。

import type { Backup, ExecutionLog, Executor, MigrationPlan, SiteInfo } from '../core/backup';
import { compareRuns } from '../core/backup';
import type { DoneCheck, ExecutionPlan, Ref, Step, StepState } from '../core/execplan';
import { buildExecutionPlan, buildRollbackPlan, buildSiteExecutionPlan, counts, doneResult, fillSecrets, irreversibleStop, isRef, maskSecrets, resolvePath, resolveRefs, skipReason } from '../core/execplan';
import { buildChangePlan, buildChangeRollbackPlan, changePath, changeProblems, makeChangeRecord, type Change, type ChangeRecord } from '../core/changePlan';
import { configChanges, configSiteStop, editedIds, parseConfigExport, permissionsEdited, type Live } from '../core/configChanges';
import type { SitePlan } from '../core/sitePlan';
import { buildRegistrationPlan, planRegistration, registrationChanged, type DefinitionFile, type RegistrationPlan } from '../core/register';
import type { Json, JsonObject, PermissionGroup, RunResult } from '../core/types';
import type { Metabase } from './metabase';
import { siteInfo } from './site';

export interface Progress {
  phase: string;
  done: number;
  total: number;
}

export interface RunOptions {
  onProgress: (p: Progress) => void;
  shouldStop: () => boolean;
}

// 実行器が使う Metabase の口（テストでは偽物に差し替える）
export type Api = Pick<Metabase, 'call' | 'runCard'>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runCards(mb: Api, ids: number[], phase: string, o: RunOptions) {
  const out = new Map<number, RunResult>();
  for (const [i, id] of ids.entries()) {
    if (o.shouldStop()) break;
    o.onProgress({ phase, done: i, total: ids.length });
    out.set(id, await mb.runCard(id));
  }
  o.onProgress({ phase, done: out.size, total: ids.length });
  return out;
}

// 計画を送り、送り終えたら質問を実行して before と比べる。
// secrets は計画の中のパスワードの置き場（{ $secret }）に入れる値。メモリの上だけで使い、記録には入れない（K-3）
export async function runPlan(
  mb: Api,
  plan: ExecutionPlan,
  before: Map<number, RunResult>,
  o: RunOptions,
  secrets: Record<string, string> = {},
): Promise<ExecutionLog> {
  // 元に戻せない呼び出し（削除）が入った計画は、1 件も送らない（4-2）
  const irreversible = irreversibleStop(plan);
  if (irreversible) throw new Error(irreversible);
  const items: ExecutionLog['items'] = [];
  const created: NonNullable<ExecutionLog['created']> = [];
  const results = new Map<string, StepState>();
  const keys = new Set(plan.steps.map((s) => s.key));
  const total = plan.steps.filter(counts).length;
  let done = 0;
  let stopped = false;
  const startedAt = new Date().toISOString();

  for (const s of plan.steps) {
    if (o.shouldStop()) {
      stopped = true;
      break;
    }
    if (counts(s)) o.onProgress({ phase: s.phase, done: done++, total });
    const item = s.item ? { ...s.item, id: isRef(s.item.id) ? resolveIdOr(s.item.id, results, '-') : s.item.id } : null;
    const skip = skipReason(s, results, keys);
    if (skip) {
      results.set(s.key, { ok: false });
      if (item && skip.message !== null) items.push({ ...item, ok: false, error: skip.message });
      continue;
    }
    if (!s.request) {
      const p = s.preset ?? { ok: false as const, error: '送る中身がありません' };
      results.set(s.key, p.ok ? { ok: true, result: p.result } : { ok: false });
      if (item && !s.quiet) items.push(p.ok ? { ...item, ok: true } : { ...item, ok: false, error: p.error });
      continue;
    }
    // もう済んでいれば送らない（#42。画面からでもスクリプトからでも同じに確かめる）。確かめられなければ送る
    const already = s.doneIf ? await checkDone(mb, s.doneIf, results) : null;
    // 確かめの GET のあいだに「途中で止める」を押されていたら、送らずに止める
    if (o.shouldStop()) {
      stopped = true;
      break;
    }
    // 作る呼び出し（POST）は、もう一度送ると二重に作るので、今の状態を読めなければ送らない（PUT は送っても同じになる）
    if (already && 'unknown' in already && s.request.method === 'POST') {
      results.set(s.key, { ok: false });
      if (item) items.push({ ...item, ok: false, error: `もう作ってあるかを確かめられなかったので、二重に作らないよう送りませんでした（${maskSecrets(already.unknown, secrets)}）` });
      continue;
    }
    if (already && 'result' in already) {
      results.set(s.key, { ok: true, result: already.result });
      const id = idOf(s, already.result);
      if (s.created && id !== null) created.push({ kind: s.created.kind, id, name: s.created.name });
      if (item && !s.quiet) items.push({ ...item, ...(id !== null ? { id } : {}), ...(s.okName ? { name: s.okName } : {}), ok: true, done: true });
      continue;
    }
    try {
      const path = resolvePath(s.request.path, results);
      const body = s.request.body === undefined ? undefined : fillSecrets(resolveRefs(s.request.body, results), secrets);
      const res = (await mb.call<Json>(s.request.method, path, body)) ?? null;
      results.set(s.key, { ok: true, result: res });
      const id = idOf(s, res);
      if (s.created && id !== null) created.push({ kind: s.created.kind, id, name: s.created.name });
      if (item && !s.quiet) items.push({ ...item, ...(id !== null ? { id } : {}), ...(s.okName ? { name: s.okName } : {}), ok: true });
    } catch (e) {
      results.set(s.key, { ok: false });
      if (item) items.push({ ...item, ok: false, error: maskSecrets(errText(e), secrets) });
    }
  }
  stopped = stopped || o.shouldStop();
  o.onProgress({ phase: plan.doneLabel, done: items.length, total });

  const cards = plan.runAfter.cards;
  const after = stopped ? new Map<number, RunResult>() : await runCards(mb, cards.map((c) => c.id), plan.runAfter.label, o);
  stopped = stopped || o.shouldStop();
  return {
    items,
    runs: stopped ? [] : compareRuns(cards, before, after),
    total,
    stopped,
    ...(created.length > 0 ? { created } : {}),
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

// 作ったもの・登録したものの ID（応答の id）
const idOf = (s: Step, res: Json): number | null =>
  (s.created || s.idFromResult) && res && typeof res === 'object' && !Array.isArray(res) && typeof res['id'] === 'number' ? res['id'] : null;

// もう済んでいるかを確かめる。済んでいれば、その呼び出しの結果にするものを返す。済んでいなければ null。
// 読めない・参照が埋まらないときは { unknown: 理由 }
async function checkDone(mb: Api, check: DoneCheck, results: Map<string, StepState>): Promise<{ result: Json } | { unknown: string } | null> {
  try {
    const res = (await mb.call<Json>('GET', resolvePath(check.path, results))) ?? null;
    return doneResult(check, res, resolveRefs(check.has, results));
  } catch (e) {
    return { unknown: errText(e) };
  }
}

// 呼び出し先の ID が参照のとき（付加項目の PUT など）、記録には埋めた ID を出す
const resolveIdOr = (r: Ref, results: Map<string, StepState>, fallback: number | string) => {
  try {
    const v = resolveRefs(r, results);
    return typeof v === 'number' || typeof v === 'string' ? v : fallback;
  } catch {
    return fallback;
  }
};

// サイトの計画（全部の組）を 1 回で送る（R1）。history は、同じ計画を 2 回送らないための記録（S3）
export const executeSite = async (
  mb: Api,
  sp: SitePlan,
  before: Map<number, RunResult>,
  o: RunOptions,
  history: { site: SiteInfo; records: Backup[] },
) => {
  // 作れないとき（止める理由、実行済み）は、送る前に失敗として返す
  const plan = buildSiteExecutionPlan(sp, history);
  return runPlan(mb, plan, before, o);
};

export const execute = (mb: Api, plan: MigrationPlan, newDbId: number, before: Map<number, RunResult>, o: RunOptions) =>
  runPlan(mb, buildExecutionPlan(plan, newDbId), before, o);

// 元に戻す。前と比べる相手は、記録にある書き換える前の実行結果。
// いまつないでいるサイト（site-uuid と URL）を取り、記録を取ったサイトと違えば送らない（S12）。
// siteName は、いまつないでいるサイトの名前（サイト定義の名前。知らせる文に使う）
export async function rollback(mb: Api & Pick<Metabase, 'url' | 'siteUuid'>, b: Backup, o: RunOptions, siteName = '') {
  const current = await siteInfo(mb, siteName);
  return runPlan(mb, buildRollbackPlan(b, current), new Map((b.results?.runs ?? []).flatMap((r) => (r.before ? [[r.id, r.before] as const] : []))), o);
}

// データソースを登録する（F-2）。送る直前にサイトの登録を読み直し、画面で見せた一覧と同じときだけ送る。
// 作り直した計画（読み直した登録で決めたもの）と結果を返す。secrets はパスワードの置き場の値（記録には入れない）
// revoke が true なら、登録した直後に、管理者のほかの全グループのデータの権限を外す（#80）。グループは送る直前に読む
export async function executeRegistration(
  mb: Api & Pick<Metabase, 'databases'>,
  file: DefinitionFile,
  siteName: string,
  shown: RegistrationPlan,
  secrets: Record<string, string>,
  o: RunOptions,
  revoke = false,
): Promise<{ plan: RegistrationPlan; log: ExecutionLog; groups: PermissionGroup[] | null }> {
  const plan = planRegistration(file, siteName, await mb.databases());
  const changed = registrationChanged(shown, plan);
  if (changed) throw new Error(changed);
  const groups = revoke ? await mb.call<PermissionGroup[]>('GET', '/api/permissions/group') : null;
  return { plan, log: await runPlan(mb, buildRegistrationPlan(plan, groups), new Map(), o, secrets), groups };
}

// F-4（4-2a）：変える相手の今の定義を読み、変更前の記録を作る。利用者は記録を保存してから送る（付け替えと同じ）
export async function prepareChanges(mb: Api & Pick<Metabase, 'url' | 'siteUuid'>, changes: Change[], siteName: string, executor: Executor, now: Date): Promise<ChangeRecord> {
  // 形の誤り（ID がないなど）は、読みに行く前に止める
  const problems = changeProblems(changes);
  if (problems.length > 0) throw new Error(`この変更は送れません：${problems.join('／')}`);
  const current = new Map<string, JsonObject>();
  for (const c of changes) {
    if (c.op === 'create') continue;
    const path = changePath(c);
    if (current.has(path)) continue;
    try {
      current.set(path, await mb.call<JsonObject>('GET', path));
    } catch {
      // 読めなかったものは、記録を作るときに止める
    }
  }
  return makeChangeRecord(changes, current, await siteInfo(mb, siteName), executor, now);
}

// F-4 の入り口（4-1b）：直した構成の出力を読み、今の状態との差分から変更の記録を作る。
// 直した質問だけ今の中身を読み、その中身を変更前の記録にも使う（比べたものと記録するものを同じにする）
export async function prepareConfigChanges(mb: Api & Pick<Metabase, 'url' | 'siteUuid'>, text: string, siteName: string, executor: Executor, now: Date): Promise<ChangeRecord> {
  const edited = parseConfigExport(text);
  const site = await siteInfo(mb, siteName);
  // 別のサイトの出力なら、そのサイトの質問を読みに行く前に止める
  const other = configSiteStop(edited.site, site);
  if (other) throw new Error(`この出力からは送れません：${other}。いまつないでいるサイトで出力したものを直してください`);
  // 直したものだけを読む。読めないもの（v0.48.5 のアーカイブ済みダッシュボードは 404）は null
  const live: Live = { collections: new Map(), cards: new Map(), dashboards: new Map(), segments: new Map(), metrics: new Map() };
  const current = new Map<string, JsonObject>();
  for (const [list, kind] of [
    ['collections', 'collection'],
    ['cards', 'card'],
    ['dashboards', 'dashboard'],
    ['segments', 'segment'],
    ['metrics', 'metric'],
  ] as const)
    for (const id of editedIds(edited, list)) {
      const x = await mb.call<JsonObject>('GET', `/api/${kind}/${id}`).catch(() => null);
      live[list].set(id, x);
      if (x) current.set(`/api/${kind}/${id}`, x);
    }
  // 権限を直したときは、今のグラフを読む（記録の「送る前」にも使う）
  if (permissionsEdited(edited)) {
    live.graphs = { data: null, collections: null };
    for (const [list, path] of [
      ['data', '/api/permissions/graph'],
      ['collections', '/api/collection/graph'],
    ] as const) {
      const g = await mb.call<JsonObject>('GET', path).catch(() => null);
      if (g) current.set(path, g);
      live.graphs[list] = g && typeof g['groups'] === 'object' && g['groups'] !== null ? (g['groups'] as JsonObject) : null;
    }
  }
  const { changes, problems } = configChanges(edited, live, site);
  if (problems.length > 0) throw new Error(`この出力からは送れません：${problems.join('／')}`);
  return makeChangeRecord(changes, current, site, executor, now);
}

// F-4：記録の変更を送る。history は、このサイトで送った変更の記録（同じ変更を 2 回送らない）
export const executeChanges = (mb: Api, r: ChangeRecord, o: RunOptions, history: ChangeRecord[] = []) => runPlan(mb, buildChangePlan(r, history), new Map(), o);

// F-4：記録の変更を元に戻す。いまつないでいるサイトが記録と違えば送らない（S12）
export async function rollbackChanges(mb: Api & Pick<Metabase, 'url' | 'siteUuid'>, r: ChangeRecord, o: RunOptions, siteName = '') {
  return runPlan(mb, buildChangeRollbackPlan(r, await siteInfo(mb, siteName)), new Map(), o);
}
