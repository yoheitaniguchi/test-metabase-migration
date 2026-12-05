// F-4 の追加・変更・アーカイブ（4-2a、#61）。付け替えと同じく、実行計画（K-7）を唯一の元にする。
// - 変更（ChangeSet）を確かめ、送る前の今の定義を読んで「変更前の記録」（ChangeRecord）を作る。利用者は記録を保存してから送る
// - 記録から、送る計画（purpose: change）と、元に戻す計画（purpose: change-rollback）を作る
// - 削除はしない（企画書 §6 原則 3、4-2）。外すのはアーカイブ（archived: true）、追加したものの元に戻し方もアーカイブ
// 対象は第 1 回の対象リスト（docs/tool/f4-targets.md）。形の説明は docs/tool/execution-plan.md と docs/tool/record-format.md

import { okExecutor, okResults, type ExecutionLog, type Executor, type SiteInfo } from './backup';
import { isRef, ref, type DoneCheck, type ExecutionPlan, type Ref, type Step } from './execplan';
import { fingerprint, rollbackSiteStop, sameSite } from './guards';
import type { ChangeKind, Json, JsonObject } from './types';

export const CHANGE_KINDS: readonly ChangeKind[] = ['card', 'dashboard', 'collection', 'segment', 'metric'];
export type GraphKind = 'permissions' | 'collection-permissions';

const LABEL: Record<ChangeKind | GraphKind, string> = {
  card: '質問',
  dashboard: 'ダッシュボード',
  collection: 'コレクション',
  segment: 'セグメント',
  metric: 'メトリック',
  permissions: 'データの権限',
  'collection-permissions': 'コレクションの権限',
};
const GRAPH_PATH: Record<GraphKind, string> = { permissions: '/api/permissions/graph', 'collection-permissions': '/api/collection/graph' };
// グラフから省かれる値（権限がない）。元に戻すとき、前になかった権限はこの値で外す
const ABSENT: Record<GraphKind, string[]> = { permissions: ['none', 'no'], 'collection-permissions': ['none'] };
const REVOKE: Record<GraphKind, Json> = { permissions: { data: { schemas: 'none', native: 'none' } }, 'collection-permissions': 'none' };

// 質問・ダッシュボード・コレクション・セグメント・メトリックの 1 件
export interface ObjectChange {
  op: 'create' | 'update' | 'archive';
  kind: ChangeKind;
  id?: number; // update・archive の相手
  name: string; // 記録と進み具合に出す名前
  // create：作る中身。update：変える項目だけ。前に作るもの（create）の ID は参照（{ $ref: 'change:<順番>', $path: ['id'] }）で書ける
  body?: JsonObject;
}

// データの権限・コレクションの権限の変更。groups はグループ ID → データソース ID（コレクション ID）→ 値
export interface GraphChange {
  op: 'update';
  kind: GraphKind;
  name: string;
  groups: Record<string, Record<string, Json>>;
}

export type Change = ObjectChange | GraphChange;
const isGraph = (c: Change): c is GraphChange => c.kind === 'permissions' || c.kind === 'collection-permissions';

// 記録に残す 1 件。before は送る前の今の定義（update：変える項目の今の値。archive：{ archived: false }。
// 権限：変えるグループ・相手の今の値。グラフになかった（権限がない）ものは null）
export type RecordedChange = (ObjectChange & { before?: JsonObject }) | (GraphChange & { before: Record<string, Record<string, Json>> });

export interface ChangeRecord {
  kind: 'metabase-change-record';
  version: 1;
  createdAt: string; // 記録を取った（送る前の）日時
  site: SiteInfo;
  executor: Executor;
  changes: RecordedChange[];
  planId: string; // 変更の指紋。同じ変更を同じサイトで 2 回送らない（S3 と同じ考え方）
  results?: ExecutionLog;
  rollback?: ExecutionLog;
}

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const legacy = (k: ChangeKind) => k === 'segment' || k === 'metric';
const keyOf = (i: number) => `change:${i}`;
export const changePath = (c: Change) => (isGraph(c) ? GRAPH_PATH[c.kind] : `/api/${c.kind}/${c.id}`);

// body の中の参照（{ $ref }）の相手
function refsIn(v: unknown, out = new Set<string>()): Set<string> {
  if (isRef(v)) out.add(v.$ref);
  else if (Array.isArray(v)) v.forEach((x) => refsIn(x, out));
  else if (isObj(v)) Object.values(v).forEach((x) => refsIn(x, out));
  return out;
}

// 変更の一覧を確かめる。直すことを 1 行ずつ返す（空なら作れる）
export function changeProblems(changes: Change[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (changes.length === 0) out.push('変更が 1 件もありません');
  changes.forEach((c, i) => {
    const at = `${i + 1} 件目（${c.name || '名前なし'}）`;
    if (isGraph(c)) {
      if (c.op !== 'update') out.push(`${at}：権限は変更（update）だけです`);
      if (!isObj(c.groups) || Object.values(c.groups).every((g) => !isObj(g) || Object.keys(g).length === 0)) out.push(`${at}：変える権限がありません`);
    } else {
      if (!CHANGE_KINDS.includes(c.kind)) out.push(`${at}：${String(c.kind)} は対象ではありません（第 1 回の対象は ${CHANGE_KINDS.join('・')}）`);
      if (!['create', 'update', 'archive'].includes(c.op)) return void out.push(`${at}：操作は追加（create）・変更（update）・アーカイブ（archive）だけです。削除はできません`);
      if (c.op === 'create' && c.id !== undefined) out.push(`${at}：追加では ID を書きません（Metabase が振ります）`);
      if (c.op !== 'create' && !(Number.isInteger(c.id) && (c.id as number) > 0)) out.push(`${at}：変更・アーカイブには相手の ID が要ります`);
      if (c.op === 'archive' && c.body !== undefined) out.push(`${at}：アーカイブでは中身を書きません`);
      if (c.op !== 'archive' && (!isObj(c.body) || Object.keys(c.body).length === 0)) out.push(`${at}：${c.op === 'create' ? '作る' : '変える'}中身がありません`);
      if (isObj(c.body) && 'id' in c.body) out.push(`${at}：中身に id を書けません`);
      if (isObj(c.body) && 'archived' in c.body) out.push(`${at}：アーカイブは中身（archived）ではなく、操作 archive で書いてください`);
      for (const r of refsIn(c.body)) {
        const j = /^change:(\d+)$/.exec(r) ? Number(r.slice(7)) : -1;
        const t = changes[j];
        if (!(j >= 0 && j < i && t && !isGraph(t) && t.op === 'create')) out.push(`${at}：参照 ${r} は、前にある追加（create）を指していません`);
      }
    }
    const target = !isGraph(c) && c.op !== 'create' ? `${c.kind}:${c.id}` : null;
    if (target && seen.has(target)) out.push(`${at}：同じ相手（${target.replace(/^[a-z]+/, (k) => LABEL[k as ChangeKind])}）への変更が 2 つあります。1 つにまとめてください`);
    if (target) seen.add(target);
  });
  return out;
}

// 変更の記録を作る。current は送る前に読んだ今の定義（changePath の宛先 → 応答）。
// 相手がない・アーカイブ済みなど、送っても意図どおりにならないものは止める
export function makeChangeRecord(changes: Change[], current: Map<string, JsonObject>, site: SiteInfo, executor: Executor, now: Date): ChangeRecord {
  const problems = changeProblems(changes);
  const recorded: RecordedChange[] = changes.map((c, i) => {
    const at = `${i + 1} 件目（${c.name || '名前なし'}）`;
    if (c.op === 'create' && !isGraph(c)) return { ...c };
    const now = current.get(changePath(c));
    if (!now) {
      problems.push(`${at}：${isGraph(c) ? LABEL[c.kind] : `${LABEL[c.kind]} #${c.id}`} を読めませんでした`);
      return { ...c, before: {} } as RecordedChange;
    }
    if (isGraph(c)) {
      const groups = isObj(now['groups']) ? now['groups'] : {};
      const before: Record<string, Record<string, Json>> = {};
      for (const [g, ts] of Object.entries(c.groups)) {
        const cur = isObj(groups[g]) ? groups[g] : {};
        // データの権限は、送る種類（data など）の分だけを残す。送らない種類（download など、OSS 版では送ると 402）を元に戻すときに送らないため
        before[g] = Object.fromEntries(Object.entries(ts).map(([t, v]) => [t, c.kind === 'permissions' && isObj(v) ? sameKinds(cur[t], v) : (cur[t] ?? null)]));
      }
      return { ...c, before };
    }
    if (now['archived'] === true) problems.push(`${at}：${LABEL[c.kind]} #${c.id} はもうアーカイブされています`);
    // ダッシュボードの区画とタブは、送る形にして残す（区画に載せた質問の定義そのものは残さない）
    const cur = c.kind === 'dashboard' ? { ...now, ...dashboardParts(now) } : now;
    const before = c.op === 'archive' ? { archived: false } : Object.fromEntries(Object.keys(c.body ?? {}).map((k) => [k, cur[k] ?? null]));
    return { ...c, before };
  });
  if (problems.length > 0) throw new Error(`この変更は送れません：${problems.join('／')}`);
  return { kind: 'metabase-change-record', version: 1, createdAt: now.toISOString(), site, executor, changes: recorded, planId: changePlanId(changes) };
}

// 今の値から、送る値と同じ種類だけを取る（どれもなければ null。元に戻すときは外す）
function sameKinds(cur: Json | undefined, sent: JsonObject): Json {
  if (!isObj(cur)) return null;
  const kept = Object.fromEntries(Object.keys(sent).flatMap((k) => (cur[k] !== undefined ? [[k, cur[k]!]] : [])));
  return Object.keys(kept).length > 0 ? kept : null;
}

// ダッシュボードの区画で送る項目（PUT /api/dashboard/:id）。ほかの項目（entity_id・dashboard_id など）は Metabase が決める
export const DASHCARD_FIELDS = ['id', 'card_id', 'dashboard_tab_id', 'row', 'col', 'size_x', 'size_y', 'parameter_mappings', 'visualization_settings', 'series', 'action_id'];

const objs = (v: unknown): JsonObject[] => (Array.isArray(v) ? v.filter(isObj) : []);
// 系列（series）は質問の ID だけにする（GET の応答は質問の定義そのもの、構成の出力は ID の並び）
const seriesRefs = (v: unknown): JsonObject[] =>
  (Array.isArray(v) ? v : []).flatMap((x) => (typeof x === 'number' ? [{ id: x }] : isObj(x) && typeof x['id'] === 'number' ? [{ id: x['id'] }] : []));

// ダッシュボードの区画とタブを、送る形にする。v0.48.5 は、区画だけを送るとタブを消そうとして失敗し（500）、
// タブだけを送ると何もしないので、区画とタブはいつも一緒に送る。タブは並びの順に、ID と名前だけ
export function dashboardParts(x: JsonObject): { dashcards: JsonObject[]; tabs: JsonObject[] } {
  return {
    dashcards: objs(x['dashcards']).map((dc) => ({
      ...Object.fromEntries(DASHCARD_FIELDS.filter((k) => k !== 'series' && dc[k] !== undefined).map((k) => [k, dc[k]!])),
      series: seriesRefs(dc['series']) as Json,
    })),
    tabs: objs(x['tabs']).map((t) => ({ id: t['id'] ?? null, name: t['name'] ?? null })),
  };
}

// ダッシュボードの「済んでいるか」の確かめ。区画とタブは順を問わず中身で突き合わせ、区画に Metabase が足す項目は見ない。
// 新しく作る（負の ID）・作り直される（keep にない）区画とタブは、Metabase が ID を振り直すので ID を見ない
type Keep = { dashcards: (id: Json | undefined) => boolean; tabs: (id: Json | undefined) => boolean };
const positive = (id: Json | undefined) => typeof id === 'number' && id > 0;
export function dashboardHas(body: JsonObject, keep: Keep = { dashcards: positive, tabs: positive }): JsonObject {
  const out: JsonObject = { ...body };
  if (Array.isArray(body['tabs']))
    out['tabs'] = { $set: objs(body['tabs']).map((t, i) => ({ $part: { ...(keep.tabs(t['id']) ? { id: t['id']! } : {}), name: t['name'] ?? null, position: i } })) };
  if (Array.isArray(body['dashcards']))
    out['dashcards'] = {
      $set: objs(body['dashcards']).map((dc) => {
        const part: JsonObject = Object.fromEntries(Object.entries(dc).filter(([k]) => !['id', 'dashboard_tab_id', 'series'].includes(k)));
        if (keep.dashcards(dc['id'])) part['id'] = dc['id']!;
        const tab = dc['dashboard_tab_id'] ?? null;
        if (tab === null || keep.tabs(tab)) part['dashboard_tab_id'] = tab;
        part['series'] = seriesRefs(dc['series']).map((x) => ({ $part: x }));
        return { $part: part };
      }),
    };
  return out;
}
// 元に戻すとき：変更で消した区画・タブ（変更の中身にない ID）は、Metabase が作り直して ID が変わる
const keptBy = (body: JsonObject): Keep => {
  const ids = (k: string) => new Set(objs(body[k]).map((x) => x['id']));
  const dc = ids('dashcards');
  const tabs = ids('tabs');
  return { dashcards: (id) => positive(id) && (!Array.isArray(body['dashcards']) || dc.has(id)), tabs: (id) => positive(id) && (!Array.isArray(body['tabs']) || tabs.has(id)) };
};
const checkOf = (k: ChangeKind, body: JsonObject, keep?: Keep) => (k === 'dashboard' ? dashboardHas(body, keep) : body);

export const changePlanId = (changes: Change[]) => fingerprint({ changes } as unknown as Json);

const okChange = (c: unknown) =>
  isObj(c) &&
  typeof c['name'] === 'string' &&
  (c['kind'] === 'permissions' || c['kind'] === 'collection-permissions'
    ? c['op'] === 'update' && isObj(c['groups']) && isObj(c['before'])
    : CHANGE_KINDS.includes(c['kind'] as ChangeKind) &&
      (c['op'] === 'create'
        ? isObj(c['body'])
        : (c['op'] === 'archive' || (c['op'] === 'update' && isObj(c['body']))) && typeof c['id'] === 'number' && isObj(c['before'])));

// 保存した記録を読む（形が違えば投げる）。スクリプトの実行記録（#43）は、中の backup（変更の記録に結果を足したもの）を読む
export function parseChangeRecord(text: string): ChangeRecord {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  if (isObj(v) && v['kind'] === 'metabase-script-result') {
    if (!isObj(v['backup']) || v['backup']['kind'] !== 'metabase-change-record') throw new Error('スクリプトの実行記録ですが、F-4 の変更の記録が入っていません');
    v = v['backup'];
  }
  if (!isObj(v) || v['kind'] !== 'metabase-change-record') throw new Error('F-4 の変更の記録ではありません');
  if (v['version'] !== 1) throw new Error(`この記録の形（version ${String(v['version'])}）は、このツールでは読めません`);
  const site = v['site'];
  const ok =
    typeof v['createdAt'] === 'string' &&
    isObj(site) &&
    typeof site['name'] === 'string' &&
    typeof site['url'] === 'string' &&
    (site['uuid'] === null || typeof site['uuid'] === 'string') &&
    okExecutor(v['executor']) &&
    Array.isArray(v['changes']) &&
    v['changes'].length > 0 &&
    v['changes'].every(okChange) &&
    typeof v['planId'] === 'string' &&
    okResults(v['results'], CHANGE_KINDS) &&
    okResults(v['rollback'], CHANGE_KINDS);
  if (!ok) throw new Error('記録の中身が欠けているか、形が違います。保存したままの JSON を読み込んでください');
  return v as unknown as ChangeRecord;
}

const wrote = (r: ChangeRecord) => (r.results?.items ?? []).some((i) => i.ok);
const rolledBack = (r: ChangeRecord) => !!r.rollback && !r.rollback.stopped && r.rollback.items.every((i) => i.ok);

// 同じ変更を同じサイトで送った記録があれば、送らない理由（元に戻し終えたものは数えない）
export function changeRerunStop(r: ChangeRecord, history: ChangeRecord[]): string | null {
  const done = history.find((h) => h.planId === r.planId && wrote(h) && !rolledBack(h) && sameSite(h.site, r.site));
  return done ? `この変更は ${done.results?.finishedAt ?? done.createdAt} に送り済みです。もう一度送るときは、今の状態を読み直して変更を作り直してください` : null;
}

const has = (path: (string | Ref)[], v: Json, loose = 1): DoneCheck => ({ path, has: v, ...(loose !== 1 ? { loose } : {}) });
// セグメント・メトリックの変更には、理由の文（revision_message）が要る
const withReason = (k: ChangeKind, body: JsonObject, reason: string): JsonObject => (legacy(k) ? { ...body, revision_message: reason } : body);

// 権限：送る直前に revision を読み、まとめて 1 回で送る
function graphSteps(key: string, kind: GraphKind, name: string, groups: Record<string, Record<string, Json>>): Step[] {
  const item = { kind: LABEL[kind], id: '-', name };
  return [
    { key: `${key}:graph`, phase: LABEL[kind], item, quiet: true, request: { method: 'GET', path: [GRAPH_PATH[kind]] } },
    {
      key,
      phase: LABEL[kind],
      item,
      request: { method: 'PUT', path: [GRAPH_PATH[kind]], body: { revision: ref(`${key}:graph`, 'revision') as unknown as Json, groups } },
      doneIf: { path: [GRAPH_PATH[kind]], has: { groups }, absent: ABSENT[kind], loose: kind === 'permissions' ? 4 : 3 },
      skipIf: [{ on: { [`${key}:graph`]: '' }, message: null }],
    },
  ];
}

// 記録から、送る計画を作る。history（このサイトの変更の記録）に同じ変更を送ったものがあれば作らない
export function buildChangePlan(r: ChangeRecord, history: ChangeRecord[] = []): ExecutionPlan {
  const again = changeRerunStop(r, history);
  if (again) throw new Error(`この変更は送れません：${again}`);
  const steps: Step[] = [];
  r.changes.forEach((c, i) => {
    const key = keyOf(i);
    if (isGraph(c)) return void steps.push(...graphSteps(key, c.kind, c.name, c.groups));
    // 前の追加が失敗したら、それを参照する変更は送らない
    const on = Object.fromEntries([...refsIn(c.body)].map((k) => [k, r.changes[Number(k.slice(7))]?.name ?? k]));
    const skipIf = Object.keys(on).length > 0 ? [{ on, message: '参照している追加（{failed}）ができなかったので、送りませんでした' }] : undefined;
    const item = { kind: LABEL[c.kind], id: c.id ?? '-', name: c.name };
    const path = `/api/${c.kind}${c.op === 'create' ? '' : `/${c.id}`}`;
    if (c.op === 'create')
      // 作るものは、名前が同じでも別のものがありうるので「済んでいるか」は確かめない（二重に送るのは、記録の指紋で止める）
      steps.push({ key, phase: '追加', item, okName: c.name, request: { method: 'POST', path: [path], body: c.body ?? {} }, created: { kind: c.kind, name: c.name }, ...(skipIf ? { skipIf } : {}) });
    else if (c.op === 'update')
      steps.push({ key, phase: '変更', item, request: { method: 'PUT', path: [path], body: withReason(c.kind, c.body ?? {}, 'F-4 の変更') }, doneIf: has([path], checkOf(c.kind, c.body ?? {})), ...(skipIf ? { skipIf } : {}) });
    else
      // v0.48.5 はアーカイブ済みのダッシュボードを GET すると 404 を返すので、済んでいるかを確かめられず、もう一度送る（PUT なので送っても同じ）
      steps.push({ key, phase: 'アーカイブ', item, okName: `${c.name}（アーカイブしました）`, request: { method: 'PUT', path: [path], body: withReason(c.kind, { archived: true }, 'F-4 のアーカイブ') }, doneIf: has([path], { archived: true }) });
  });
  return { kind: 'metabase-execution-plan', version: 1, purpose: 'change', doneLabel: '変更', steps, runAfter: { label: '', cards: [] } };
}

// 記録から、元に戻す計画を作る。あとの変更から順に戻す。追加したものはアーカイブ、変更は前の値、アーカイブは戻す。
// current はいまつないでいるサイト。記録を取ったサイトと違えば作らない（S12）
export function buildChangeRollbackPlan(r: ChangeRecord, current: SiteInfo): ExecutionPlan {
  const other = rollbackSiteStop(r, current);
  if (other) throw new Error(other);
  if (!r.results) throw new Error('この記録はまだ送っていないので、元に戻すものがありません');
  // 作ったもの：種類と名前で突き合わせる。あとの変更から戻すので、あとに作ったものから引き当てる
  const made = [...(r.results.created ?? [])];
  const steps: Step[] = [];
  [...r.changes.entries()].reverse().forEach(([i, c]) => {
    const key = `undo:${i}`;
    if (isGraph(c)) {
      const groups = Object.fromEntries(Object.entries(c.before).map(([g, ts]) => [g, Object.fromEntries(Object.entries(ts).map(([t, v]) => [t, v ?? REVOKE[c.kind]]))]));
      return void steps.push(...graphSteps(key, c.kind, `${c.name}（元に戻す）`, groups));
    }
    if (c.op === 'create') {
      const at = made.findLastIndex((m) => m.kind === c.kind && m.name === c.name);
      if (at < 0) return; // 作れなかったもの
      const id = made.splice(at, 1)[0]!.id;
      const path = `/api/${c.kind}/${id}`;
      return void steps.push({
        key,
        phase: '追加したもののアーカイブ',
        item: { kind: LABEL[c.kind], id, name: c.name },
        okName: `${c.name}（アーカイブしました）`,
        request: { method: 'PUT', path: [path], body: withReason(c.kind, { archived: true }, 'F-4 の変更を元に戻した') },
        doneIf: has([path], { archived: true }),
      });
    }
    const path = `/api/${c.kind}/${c.id}`;
    const body = c.before ?? {};
    steps.push({
      key,
      phase: c.op === 'archive' ? 'アーカイブから戻す' : '変更を戻す',
      item: { kind: LABEL[c.kind], id: c.id ?? '-', name: c.name },
      request: { method: 'PUT', path: [path], body: withReason(c.kind, body, 'F-4 の変更を元に戻した') },
      doneIf: has([path], checkOf(c.kind, body, keptBy(c.body ?? {}))),
    });
  });
  return { kind: 'metabase-execution-plan', version: 1, purpose: 'change-rollback', doneLabel: '元に戻す', steps, runAfter: { label: '', cards: [] } };
}
