// サイト間のずれの確かめ（K-8）。サイトごとの読み出し（ExportBundle）から、データソースの種類・数・名前がそろっているかを一覧にし、
// ずれたサイトを個別対応に分ける。棚卸し（6 つの一覧）もサイトごとに出す。
// 基準は、いちばん多くのサイトが持つデータソースの組み合わせ（同数なら先に並んだサイトのものを仮の基準にする）。人が基準のサイトを選ぶこともできる。

import type { Json, JsonObject } from '../types';
import type { ExportBundle } from './bundle';
import { buildInventory, type InventoryTable } from './inventory';

export interface SiteExport {
  site: string; // サイト定義（sites.json）の名前
  bundle: ExportBundle;
}

export interface SiteDb {
  name: string;
  engine: string;
}

export type DriftKind = 'missing' | 'extra' | 'engine' | 'duplicate' | 'count';

export interface Drift {
  kind: DriftKind;
  name: string; // データソースの名前（数のずれは空）
  detail: string;
}

export interface SiteDrift {
  site: string;
  version: string | null; // Metabase の版
  databases: SiteDb[]; // 比べる対象（Sample Database は除く）
  drifts: Drift[];
}

export interface DriftReport {
  // 基準にした組み合わせと、それを持つサイト。tie：いちばん多い組み合わせが同数で割れた。
  // candidates：同数で割れたときの候補（組み合わせごとに先に並んだサイト）。chosen：基準のサイトを人が指定した
  baseline: { sites: string[]; databases: SiteDb[]; tie: boolean; candidates: string[]; chosen: boolean };
  sites: SiteDrift[];
  uniform: string[]; // 基準とそろっているサイト（まとめて進める）
  individual: { site: string; reasons: string[] }[]; // ずれたサイト（個別対応）
}

export interface DriftOptions {
  baselineSite?: string; // 基準にするサイト（同数で割れたときなど、人が選んだもの）。指定がなければ、いちばん多くのサイトが持つ組み合わせ
}

const isSample = (d: JsonObject) => d['is_sample'] === true;
const str = (v: Json | undefined) => (typeof v === 'string' ? v : '');
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// 比べるデータソース（Sample Database は移さないので除く）。名前の順に並べる
export function siteDatabases(b: ExportBundle): SiteDb[] {
  return b.databases
    .filter((d) => !isSample(d))
    .map((d) => ({ name: str(d['name']), engine: str(d['engine']) }))
    .sort((a, b2) => cmp(a.name, b2.name) || cmp(a.engine, b2.engine));
}

const signature = (dbs: SiteDb[]) => JSON.stringify(dbs.map((d) => [d.name, d.engine]));
const uniq = (xs: string[]) => [...new Set(xs)].sort(cmp);

// 基準と比べたずれ。名前ごとに、種類の違い（engine）と数の違い（duplicate・missing）を分けて見る。
// count はデータソースの総数の違いで、ほかのずれ（内訳）と併せて出る要約
function driftsOf(dbs: SiteDb[], base: SiteDb[]): Drift[] {
  const out: Drift[] = [];
  const count = (list: SiteDb[]) => {
    const m = new Map<string, string[]>();
    for (const d of list) m.set(d.name, [...(m.get(d.name) ?? []), d.engine]);
    return m;
  };
  const mine = count(dbs);
  const theirs = count(base);
  for (const [name, engines] of mine) {
    const n = theirs.get(name)?.length ?? 0;
    if (engines.length > 1 && n < engines.length)
      out.push({ kind: 'duplicate', name, detail: `同じ名前のデータソース「${name}」が ${engines.length} つあります（基準：${n}）` });
  }
  for (const [name, engines] of theirs) {
    const have = mine.get(name);
    if (!have) {
      out.push({ kind: 'missing', name, detail: `基準にある「${name}」（${uniq(engines).join('、')}）がありません` });
      continue;
    }
    const a = uniq(have);
    const b = uniq(engines);
    if (a.join() !== b.join())
      out.push({ kind: 'engine', name, detail: `「${name}」の種類が違います（このサイト：${a.join('、')}、基準：${b.join('、')}）` });
    if (have.length < engines.length)
      out.push({ kind: 'missing', name, detail: `「${name}」が基準より少ないです（このサイト：${have.length}、基準：${engines.length}）` });
  }
  for (const [name, engines] of mine)
    if (!theirs.has(name)) out.push({ kind: 'extra', name, detail: `基準にない「${name}」（${uniq(engines).join('、')}）があります` });
  if (dbs.length !== base.length) out.push({ kind: 'count', name: '', detail: `データソースの数が違います（このサイト：${dbs.length}、基準：${base.length}）` });
  return out;
}

export function checkDrift(sites: SiteExport[], opts: DriftOptions = {}): DriftReport {
  const each = sites.map((s) => ({ site: s.site, version: s.bundle.meta.version, databases: siteDatabases(s.bundle) }));
  // 組み合わせごとのサイト。並びは先に出てきた順（同数で割れたときは、先に並んだサイトのものが前）
  const groups = new Map<string, string[]>();
  for (const s of each) groups.set(signature(s.databases), [...(groups.get(signature(s.databases)) ?? []), s.site]);
  const ranked = [...groups.values()].sort((a, b) => b.length - a.length);
  const top = ranked.filter((g) => g.length === ranked[0]!.length);
  const tie = top.length > 1;
  const candidates = tie ? top.map((g) => g[0]!) : [];

  let baseSites = ranked[0] ?? [];
  if (opts.baselineSite !== undefined) {
    const chosen = each.find((s) => s.site === opts.baselineSite);
    if (!chosen) throw new Error(`基準に指定したサイト「${opts.baselineSite}」が、比べるサイトの中にありません`);
    baseSites = groups.get(signature(chosen.databases))!;
  }
  const base = each.find((s) => s.site === baseSites[0])?.databases ?? [];

  const out: SiteDrift[] = each.map((s) => ({ ...s, drifts: driftsOf(s.databases, base) }));
  return {
    baseline: { sites: baseSites, databases: base, tie, candidates, chosen: opts.baselineSite !== undefined },
    sites: out,
    uniform: out.filter((s) => s.drifts.length === 0).map((s) => s.site),
    individual: out.filter((s) => s.drifts.length > 0).map((s) => ({ site: s.site, reasons: s.drifts.map((d) => d.detail) })),
  };
}

// 「扱い」の列。同数で割れて、人が基準を選んでいないときは、仮の基準だと分かるようにする
function handling(r: DriftReport, s: SiteDrift): string {
  if (s.drifts.length > 0) return '個別対応';
  if (r.baseline.chosen) return 'まとめて進める（指定した基準）';
  return r.baseline.tie ? 'まとめて進める（仮の基準：同数で割れたので確かめる）' : 'まとめて進める（基準）';
}

// ずれの一覧（棚卸しと同じ表の形。CSV にできる）
export function driftTable(r: DriftReport): InventoryTable {
  return {
    file: 'site_drift.csv',
    title: 'サイト間のずれ（データソースの種類・数・名前）',
    header: ['サイト', 'Metabase の版', 'データソースの数', 'データソース（名前：種類）', '扱い', 'ずれ'],
    rows: r.sites.map((s) => [
      s.site,
      s.version,
      s.databases.length,
      s.databases.map((d) => `${d.name}：${d.engine}`).join(' / '),
      handling(r, s),
      s.drifts.map((d) => d.detail).join(' / '),
    ]),
  };
}

// 棚卸し（6 つの一覧）をサイトごとに出す。ファイル名はサイトの名前のフォルダの下にする
export function siteInventories(sites: SiteExport[]): { site: string; tables: InventoryTable[] }[] {
  return sites.map((s) => ({ site: s.site, tables: buildInventory(s.bundle).map((t) => ({ ...t, file: `${s.site}/${t.file}` })) }));
}
