// 付け替えの画面の決まり（#29）。画面から切り離した純粋関数にして、単体テストで確かめる。
// - DB の対応表（サイトの中の旧→新の組と、組ごとの手で決めた対応）の保存と読み込み（R1・Q5）
// - 書き込みの前に対象のサイトを確かめる（F-6・F-8）
// - 実行・元に戻すへ進めるかの判定（safety-measures.md の S1・S2・S3・S11・S12・S16・S17・S18）

import type { Backup, DbRef } from '../core/backup';
import { sitePlanId } from '../core/backup';
import { rerunStop, rollbackSiteStop, sameSite } from '../core/guards';
import { emptyOverrides, parseOverrides, type Overrides } from '../core/mapping';
import { pairStops, type SitePlan } from '../core/sitePlan';
import type { Database } from '../core/types';
import type { SiteInfo } from '../core/backup';
import type { Site } from '../relay/sites';

// ---------------------------------------------------------------------------
// 組（DB の対応表の 1 行）
// ---------------------------------------------------------------------------

export interface PairRow {
  key: string; // 画面の中で行を見分ける名前（読み出した中身をこの名前で持つ）
  oldId: number | null;
  newId: number | null;
  include: boolean; // 計画に入れるか（R1：組は選べる）
  overrides: Overrides; // この組で手で決めた対応（テーブル・列・スキーマ名）
}

let seq = 0;
export const newRow = (over: Partial<PairRow> = {}): PairRow => ({
  key: `pair-${++seq}`,
  oldId: null,
  newId: null,
  include: true,
  overrides: emptyOverrides(),
  ...over,
});

// 旧・新の候補に出すデータソース。監査用は出さない（S16）
export const choosableDbs = (dbs: Database[]) => dbs.filter((d) => !d.is_audit);

const dbRef = (d: Database): DbRef => ({ id: d.id, name: d.name });

// 旧と新の両方を選んだ組
export const completeRows = (rows: PairRow[]) => rows.filter((r) => r.oldId !== null && r.newId !== null);

// 組の選び方の食い違い。1 つでもあれば、読み出しへ進めない
export function rowProblems(rows: PairRow[], dbs: Database[]): string[] {
  const problems: string[] = [];
  const byId = new Map(choosableDbs(dbs).map((d) => [d.id, d]));
  rows.forEach((r, i) => {
    const at = `${i + 1} 行目`;
    if (r.oldId === null || r.newId === null) problems.push(`${at}：旧と新の両方を選んでください（使わない行は消してください）`);
    for (const id of [r.oldId, r.newId]) if (id !== null && !byId.has(id)) problems.push(`${at}：データソース ${id} は、このサイトの候補にありません`);
  });
  const on = completeRows(rows)
    .filter((r) => r.include)
    .flatMap((r) => {
      const o = byId.get(r.oldId!);
      const n = byId.get(r.newId!);
      return o && n ? [{ oldDb: dbRef(o), newDb: dbRef(n) }] : [];
    });
  // 旧と新が同じ、組をまたぐ多重割り当て（S16・S10）
  problems.push(...pairStops(on));
  if (completeRows(rows).length > 0 && completeRows(rows).every((r) => !r.include)) problems.push('計画に入れる組がありません');
  if (rows.length === 0) problems.push('組を足してください');
  return [...new Set(problems)];
}

// 前の段を変えたら、後ろの段の結果を消す（S9）。reads・excluded は、行の key ごとの読み出しと外した質問。
// - 組の旧か新を選び直したら、その組の読み出し・手で決めた対応・外した質問を消す（前のデータソース向けの対応を残さない）
// - 手で決めた対応を変えたら、その組の外した質問を消す。消した行の読み出しと外した質問も消す
export function changeRows<R, E>(rows: PairRow[], next: PairRow[], reads: Record<string, R>, excluded: Record<string, E>) {
  const before = new Map(rows.map((r) => [r.key, r]));
  const ex = { ...excluded };
  const rd = { ...reads };
  const out = next.map((r) => {
    const b = before.get(r.key);
    if (!b) return r;
    if (b.oldId !== r.oldId || b.newId !== r.newId) {
      delete ex[r.key];
      delete rd[r.key];
      return r.overrides === b.overrides ? { ...r, overrides: emptyOverrides() } : r;
    }
    if (b.overrides !== r.overrides) delete ex[r.key];
    return r;
  });
  const keys = new Set(out.map((r) => r.key));
  for (const k of Object.keys(rd)) if (!keys.has(k)) delete rd[k];
  for (const k of Object.keys(ex)) if (!keys.has(k)) delete ex[k];
  return { rows: out, reads: rd, excluded: ex };
}

// ---------------------------------------------------------------------------
// DB の対応表のファイル（作業用 PC にだけ置く。Q5）
// ---------------------------------------------------------------------------

export interface PairTableFile {
  kind: 'metabase-db-pairs';
  version: 1;
  site: string; // サイト定義の名前。別のサイトでは読み込まない
  savedAt: string;
  pairs: { oldDb: DbRef; newDb: DbRef; include: boolean; overrides: Overrides }[];
}

export function pairTableOf(site: Site, rows: PairRow[], dbs: Database[], now: Date): PairTableFile {
  const byId = new Map(dbs.map((d) => [d.id, d]));
  return {
    kind: 'metabase-db-pairs',
    version: 1,
    site: site.name,
    savedAt: now.toISOString(),
    pairs: completeRows(rows).flatMap((r) => {
      const o = byId.get(r.oldId!);
      const n = byId.get(r.newId!);
      return o && n ? [{ oldDb: dbRef(o), newDb: dbRef(n), include: r.include, overrides: r.overrides }] : [];
    }),
  };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isDb = (x: unknown): x is DbRef => isObj(x) && typeof x['id'] === 'number' && typeof x['name'] === 'string';

// DB の対応表を読み込む。別のサイトの対応表や、ID と名前が今のサイトと合わないものは読み込まない（サイトの取り違えを防ぐ。F-6）
export function parsePairTable(text: string, site: Site, dbs: Database[]): PairRow[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  if (!isObj(j) || j['kind'] !== 'metabase-db-pairs') throw new Error('この画面で保存した「DB の対応表」ではありません');
  if (j['version'] !== 1) throw new Error(`この対応表の形（version ${String(j['version'])}）は読めません`);
  if (j['site'] !== site.name)
    throw new Error(`この対応表はサイト「${String(j['site'])}」のものです。いまつないでいるのはサイト「${site.name}」なので読み込みません`);
  const pairs = j['pairs'];
  if (!Array.isArray(pairs) || pairs.length === 0) throw new Error('対応表に組がありません');
  const byId = new Map(choosableDbs(dbs).map((d) => [d.id, d]));
  const problems: string[] = [];
  const rows = pairs.map((p, i) => {
    const at = `${i + 1} 番目の組`;
    if (!isObj(p) || !isDb(p['oldDb']) || !isDb(p['newDb'])) {
      problems.push(`${at}の形が違います`);
      return null;
    }
    for (const [side, d] of [
      ['旧', p['oldDb']],
      ['新', p['newDb']],
    ] as const) {
      const now = byId.get(d.id);
      if (!now) problems.push(`${at}の${side}「${d.name}」（${d.id}）は、このサイトにありません`);
      else if (now.name !== d.name)
        problems.push(`${at}の${side}（${d.id}）は、対応表では「${d.name}」、このサイトでは「${now.name}」です。別のサイトの対応表ではないか確かめてください`);
    }
    let overrides = emptyOverrides();
    if (p['overrides'] !== undefined) {
      try {
        overrides = parseOverrides(JSON.stringify(p['overrides']));
      } catch (e) {
        problems.push(`${at}の手で決めた対応：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return newRow({ oldId: p['oldDb'].id, newId: p['newDb'].id, include: p['include'] !== false, overrides });
  });
  if (problems.length > 0) throw new Error(problems.join(' / '));
  return rows.filter((r): r is PairRow => r !== null);
}

// ---------------------------------------------------------------------------
// 書き込みの前の確かめ
// ---------------------------------------------------------------------------

// いまつないでいるサイト（記録に残すもの・突き合わせに使うもの）
export const currentSite = (site: Site, siteUuid: string): SiteInfo => ({ name: site.name, uuid: siteUuid || null, url: site.url.replace(/\/+$/, '') });

// 書き込む先のサイトを確かめたか。サイト名をそのまま打ってもらう（F-6）
export const siteConfirmed = (site: Site, typed: string) => typed.trim() === site.name;

// 書き込む直前に取り直した site-uuid が、つないだときと同じか（途中で宛先が変わっていないか。F-6）
export function liveSiteStop(site: Site, atConnect: string, live: string): string | null {
  if (atConnect && live === atConnect) return null;
  if (!atConnect && !live) return null; // どちらも取れない（突き合わせができないことは、つないだときに知らせている）
  return `サイト「${site.name}」の site-uuid が、つないだときと違います（${atConnect || '取れず'} → ${live || '取れず'}）。書き込みません。つなぎ直して確かめてください`;
}

// 書き換えるものの件数（S17：0 件なら記録の保存も実行もできない）
export const planTotal = (sp: SitePlan) =>
  sp.pairs.reduce((n, p) => n + p.plan.cards.length + p.plan.meta.length + p.plan.permissions.length + (p.plan.legacy?.length ?? 0), 0) +
  sp.dashboards.length;

// 記録を保存できない理由（S2 の前段。S3・S10・S17）
export function saveBlock(sp: SitePlan, site: SiteInfo, records: Backup[]): string | null {
  if (sp.stops.length > 0) return `この計画は実行できません：${sp.stops.join('／')}`;
  const again = rerunStop(sitePlanId(sp), site, records);
  if (again) return again;
  if (planTotal(sp) === 0) return '書き換えるものがありません';
  return null;
}

export interface RunInput {
  saved: boolean; // 書き換える前の記録を保存したか（S2）
  siteTyped: string; // 打ったサイト名（F-6）
  confirm: string; // 打った「実行」（S1）
}

// 実行できない理由。null なら実行のボタンを押せる
export function runBlock(sp: SitePlan, site: Site, info: SiteInfo, records: Backup[], i: RunInput): string | null {
  const s = saveBlock(sp, info, records);
  if (s) return s;
  // 画面の手順（1. サイト名 → 2. 記録の保存 → 3.「実行」）の順に案内する
  if (!siteConfirmed(site, i.siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  if (!i.saved) return '書き換える前の記録を保存してください';
  if (i.confirm !== '実行') return '確認のため「実行」と打ってください';
  return null;
}

// 元に戻せない理由（S11・S12）
export function rollbackBlock(b: Backup, site: Site, info: SiteInfo, i: { siteTyped: string; confirm: string }): string | null {
  const other = rollbackSiteStop(b, info);
  if (other) return other;
  if (!siteConfirmed(site, i.siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  if (i.confirm !== '元に戻す') return '確認のため「元に戻す」と打ってください';
  return null;
}

// 元に戻す前に出す知らせ（S18 など）
export function rollbackNotes(b: Backup): { tone: 'warn' | 'info'; text: string }[] {
  const out: { tone: 'warn' | 'info'; text: string }[] = [];
  if (!b.results)
    out.push({
      tone: 'warn',
      text: '実行の結果を含まない記録です（実行の前に保存したもの）。付け替えで新のテーブルにセグメント・メトリックを作った場合、それは外せないので、戻したあとに 管理 > テーブル・メタデータ で外してください。',
    });
  const created = b.results?.created?.length ?? 0;
  if (created > 0) out.push({ tone: 'info', text: `付け替えで新のテーブルに作ったセグメント・メトリック ${created} 件も外します（アーカイブ）。` });
  if (b.rollback)
    out.push({
      tone: 'warn',
      text: `この記録では、${b.rollback.finishedAt ?? ''} に元に戻しています${b.rollback.stopped || b.rollback.items.some((x) => !x.ok) ? '（途中で止めたか、失敗がありました）' : ''}。もう一度戻すと、書き換える前の定義をもう一度送ります。`,
    });
  if (b.upgradedFrom === 1) out.push({ tone: 'info', text: '前の形（version 1）の記録です。サイトは URL で確かめます。' });
  return out;
}

// 保存するファイルの名前（サイト名を入れて、取り違えにくくする）
export const fileName = (kind: 'before' | 'result' | 'rollback' | 'pairs' | 'register', site: Site, stamp: string) =>
  `${{ before: 'before-switch', result: 'switch-result', rollback: 'rollback-result', pairs: 'db-pairs', register: 'register-result' }[kind]}-${site.name}-${stamp}.json`;

// 前の記録を足す。同じ記録（同じ時に同じサイトで取ったもの）は 1 つにし、先へ進んだものを残す：
// 元に戻し終えた（3） > 元に戻したが失敗・途中で止めた（2） > 実行した（1） > 実行の前（0）。同じ段なら後から足したもの。
// 元に戻し終えた記録で置き換えないと、同じ計画の再実行の確かめ（S3）が、元に戻す前の記録で止め続けてしまう
const stage = (b: Backup) =>
  b.rollback ? (!b.rollback.stopped && b.rollback.items.every((i) => i.ok) ? 3 : 2) : b.results ? 1 : 0;
// サイトは芯と同じ見分け方（site-uuid を先に、なければ URL。core/guards.ts の sameSite）
const sameRecord = (a: Backup, b: Backup) => a.createdAt === b.createdAt && a.planId === b.planId && sameSite(a.site, b.site);
export function mergeRecords(rs: Backup[], add: Backup[]): Backup[] {
  let out = [...rs];
  for (const b of add) {
    const i = out.findIndex((r) => sameRecord(r, b));
    if (i < 0) out = [...out, b];
    else {
      const old = out[i]!;
      // 実行の結果は残す（書き換える前の記録から元に戻した記録には results がない。消すと S3 で「書き換えた」と分からなくなる）
      const keep = (x: Backup, y: Backup): Backup => (x.results || !y.results ? x : { ...x, results: y.results });
      const next = stage(b) >= stage(old) ? keep(b, old) : keep(old, b);
      out = out.map((r, n) => (n === i ? next : r));
    }
  }
  return out;
}
