// サイト間のずれの確かめ（K-8）。サイトごとの読み出し（ExportBundle）から、データソースの種類・数・名前がそろっているかを一覧にし、
// ずれたサイトを個別対応に分ける。棚卸し（6 つの一覧）もサイトごとに出す。
// 基準は、いちばん多くのサイトが持つデータソースの組み合わせ（同数なら先に並んだサイトのもの）。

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
  baseline: { sites: string[]; databases: SiteDb[]; tie: boolean }; // 基準にした組み合わせと、それを持つサイト
  sites: SiteDrift[];
  uniform: string[]; // 基準とそろっているサイト（まとめて進める）
  individual: { site: string; reasons: string[] }[]; // ずれたサイト（個別対応）
}

const isSample = (d: JsonObject) => d['is_sample'] === true;
const str = (v: Json | undefined) => (typeof v === 'string' ? v : '');

// 比べるデータソース（Sample Database は移さないので除く）。名前の順に並べる
export function siteDatabases(b: ExportBundle): SiteDb[] {
  return b.databases
    .filter((d) => !isSample(d))
    .map((d) => ({ name: str(d['name']), engine: str(d['engine']) }))
    .sort((a, b2) => (a.name < b2.name ? -1 : a.name > b2.name ? 1 : a.engine < b2.engine ? -1 : a.engine > b2.engine ? 1 : 0));
}

const signature = (dbs: SiteDb[]) => JSON.stringify(dbs.map((d) => [d.name, d.engine]));

// 基準と比べたずれ
function driftsOf(dbs: SiteDb[], base: SiteDb[]): Drift[] {
  const out: Drift[] = [];
  const count = (list: SiteDb[]) => {
    const m = new Map<string, string[]>();
    for (const d of list) m.set(d.name, [...(m.get(d.name) ?? []), d.engine]);
    return m;
  };
  const mine = count(dbs);
  const theirs = count(base);
  for (const [name, engines] of mine)
    if (engines.length > 1 && (theirs.get(name)?.length ?? 0) < engines.length)
      out.push({ kind: 'duplicate', name, detail: `同じ名前のデータソースが ${engines.length} つあります` });
  for (const [name, engines] of theirs) {
    const have = mine.get(name);
    if (!have) out.push({ kind: 'missing', name, detail: `基準にある「${name}」（${engines.join('、')}）がありません` });
    else if ([...have].sort().join() !== [...engines].sort().join())
      out.push({ kind: 'engine', name, detail: `「${name}」の種類が違います（このサイト：${have.join('、')}、基準：${engines.join('、')}）` });
  }
  for (const [name, engines] of mine)
    if (!theirs.has(name)) out.push({ kind: 'extra', name, detail: `基準にない「${name}」（${engines.join('、')}）があります` });
  if (dbs.length !== base.length) out.push({ kind: 'count', name: '', detail: `データソースの数が違います（このサイト：${dbs.length}、基準：${base.length}）` });
  return out;
}

export function checkDrift(sites: SiteExport[]): DriftReport {
  const each = sites.map((s) => ({ site: s.site, version: s.bundle.meta.version, databases: siteDatabases(s.bundle) }));
  // いちばん多くのサイトが持つ組み合わせ。同数なら先に並んだサイトのもの
  const groups = new Map<string, string[]>();
  for (const s of each) groups.set(signature(s.databases), [...(groups.get(signature(s.databases)) ?? []), s.site]);
  const ranked = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const top = ranked[0];
  const baseSites = top?.[1] ?? [];
  const base = each.find((s) => s.site === baseSites[0])?.databases ?? [];
  const tie = ranked.length > 1 && ranked[1]![1].length === baseSites.length;

  const out: SiteDrift[] = each.map((s) => ({ ...s, drifts: driftsOf(s.databases, base) }));
  return {
    baseline: { sites: baseSites, databases: base, tie },
    sites: out,
    uniform: out.filter((s) => s.drifts.length === 0).map((s) => s.site),
    individual: out.filter((s) => s.drifts.length > 0).map((s) => ({ site: s.site, reasons: s.drifts.map((d) => d.detail) })),
  };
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
      s.drifts.length === 0 ? (r.baseline.sites.includes(s.site) ? 'まとめて進める（基準）' : 'まとめて進める') : '個別対応',
      s.drifts.map((d) => d.detail).join(' / '),
    ]),
  };
}

// 棚卸し（6 つの一覧）をサイトごとに出す。ファイル名はサイトの名前のフォルダの下にする
export function siteInventories(sites: SiteExport[]): { site: string; tables: InventoryTable[] }[] {
  return sites.map((s) => ({ site: s.site, tables: buildInventory(s.bundle).map((t) => ({ ...t, file: `${s.site}/${t.file}` })) }));
}
