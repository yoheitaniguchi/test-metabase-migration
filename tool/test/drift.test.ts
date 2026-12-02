// サイト間のずれ（K-8）と、サイトごとの棚卸し。
// fixtures/sites は架空のサイトのデータソースの一覧。中身（質問など）は v048-export を共通で使う

import { describe, expect, it } from 'vitest';
import { bundleFromFiles, type ExportBundle } from '../src/core/migrate/bundle';
import { checkDrift, driftTable, siteDatabases, siteInventories, type SiteExport } from '../src/core/migrate/drift';
import { buildInventory, toCsv } from '../src/core/migrate/inventory';
import type { Json, JsonObject } from '../src/core/types';

const jsons = import.meta.glob('./fixtures/v048-export/*.json', { eager: true, import: 'default' }) as Record<string, Json>;
const base = bundleFromFiles(Object.fromEntries(Object.entries(jsons).map(([k, v]) => [k.split('/').at(-1)!, v])));
const siteFiles = import.meta.glob('./fixtures/sites/*.json', { eager: true, import: 'default' }) as Record<
  string,
  { site: string; version: string; databases: JsonObject[] }
>;
const all: SiteExport[] = Object.values(siteFiles)
  .sort((a, b) => (a.site < b.site ? -1 : 1))
  .map((f) => ({ site: f.site, bundle: { ...base, meta: { ...base.meta, version: f.version }, databases: f.databases } as ExportBundle }));
const pick = (...names: string[]) => all.filter((s) => names.includes(s.site));

describe('サイト間のずれ（データソースの種類・数・名前）', () => {
  it('Sample Database は比べない。並び・ID が違っても、名前と種類が同じならそろっている', () => {
    expect(siteDatabases(all[0]!.bundle)).toEqual([
      { name: '在庫DB', engine: 'postgres' },
      { name: '販売DB', engine: 'postgres' },
    ]);
    const r = checkDrift(pick('site-1', 'site-2'));
    expect(r.uniform).toEqual(['site-1', 'site-2']);
    expect(r.individual).toEqual([]);
  });

  it('いちばん多くのサイトが持つ組み合わせを基準にし、ずれたサイトを個別対応に分ける', () => {
    const r = checkDrift(all);
    expect(r.baseline.sites).toEqual(['site-1', 'site-2']);
    expect(r.baseline.tie).toBe(false);
    expect(r.uniform).toEqual(['site-1', 'site-2']);
    expect(r.individual).toEqual([
      {
        site: 'site-3',
        reasons: [
          '基準にある「在庫DB」（postgres）がありません',
          '「販売DB」の種類が違います（このサイト：mysql、基準：postgres）',
          'データソースの数が違います（このサイト：1、基準：2）',
        ],
      },
      { site: 'site-4', reasons: ['基準にない「人事DB」（postgres）があります', 'データソースの数が違います（このサイト：3、基準：2）'] },
    ]);
    expect(r.sites.find((s) => s.site === 'site-3')!.drifts.map((d) => d.kind)).toEqual(['missing', 'engine', 'count']);
  });

  it('同数で割れたときは、先に並んだサイトを基準にし、そのことを残す', () => {
    const r = checkDrift(pick('site-3', 'site-4'));
    expect(r.baseline).toEqual({ sites: ['site-3'], databases: [{ name: '販売DB', engine: 'mysql' }], tie: true });
    expect(r.individual.map((x) => x.site)).toEqual(['site-4']);
  });

  it('同じ名前のデータソースが基準より多いときもずれにする', () => {
    const dup = { ...all[0]!, site: 'site-dup', bundle: { ...all[0]!.bundle, databases: [...all[0]!.bundle.databases, { id: 9, name: '販売DB', engine: 'postgres' }] } };
    const r = checkDrift([...pick('site-1', 'site-2'), dup]);
    expect(r.individual[0]!.reasons[0]).toBe('同じ名前のデータソースが 2 つあります');
  });

  it('一覧は棚卸しと同じ表の形で、CSV にできる', () => {
    const t = driftTable(checkDrift(all));
    expect(t.file).toBe('site_drift.csv');
    expect(t.rows.map((r) => [r[0], r[4]])).toEqual([
      ['site-1', 'まとめて進める（基準）'],
      ['site-2', 'まとめて進める（基準）'],
      ['site-3', '個別対応'],
      ['site-4', '個別対応'],
    ]);
    expect(toCsv(t).split('\r\n')[0]).toContain('サイト');
  });
});

describe('サイトごとの棚卸し', () => {
  it('6 つの一覧をサイトごとに出す。中身は 1 サイトの棚卸しと同じで、ファイル名はサイトのフォルダの下', () => {
    const out = siteInventories(pick('site-1', 'site-4'));
    expect(out.map((x) => x.site)).toEqual(['site-1', 'site-4']);
    for (const x of out) {
      expect(x.tables).toHaveLength(6);
      expect(x.tables.every((t) => t.file.startsWith(`${x.site}/`))).toBe(true);
    }
    const one = buildInventory(pick('site-1')[0]!.bundle);
    expect(out[0]!.tables.map((t) => ({ ...t, file: t.file.replace('site-1/', '') }))).toEqual(one);
  });
});
