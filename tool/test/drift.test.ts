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
    expect(r.baseline).toEqual({
      sites: ['site-3'],
      databases: [{ name: '販売DB', engine: 'mysql' }],
      tie: true,
      candidates: ['site-3', 'site-4'],
      chosen: false,
    });
    expect(r.individual.map((x) => x.site)).toEqual(['site-4']);
    // CSV だけを見ても、仮の基準だと分かる
    expect(driftTable(r).rows.map((x) => x[4])).toEqual(['まとめて進める（仮の基準：同数で割れたので確かめる）', '個別対応']);
  });

  it('2 対 2 で割れたときも、候補を全部残す', () => {
    const r = checkDrift(pick('site-1', 'site-3', 'site-2', 'site-4').concat({ ...pick('site-3')[0]!, site: 'site-3b' }));
    expect(r.baseline.tie).toBe(true);
    expect(r.baseline.sites).toEqual(['site-1', 'site-2']);
    expect(r.baseline.candidates).toEqual(['site-1', 'site-3']);
  });

  it('人が選んだサイトを基準にできる。同じ組み合わせのサイトも基準に入る', () => {
    const r = checkDrift(all, { baselineSite: 'site-4' });
    expect(r.baseline).toMatchObject({ sites: ['site-4'], chosen: true, tie: false });
    expect(r.uniform).toEqual(['site-4']);
    expect(r.individual.find((x) => x.site === 'site-1')!.reasons).toEqual([
      '基準にある「人事DB」（postgres）がありません',
      'データソースの数が違います（このサイト：2、基準：3）',
    ]);
    expect(driftTable(r).rows.find((x) => x[0] === 'site-4')![4]).toBe('まとめて進める（指定した基準）');
    expect(checkDrift(all, { baselineSite: 'site-2' }).baseline.sites).toEqual(['site-1', 'site-2']);
    expect(() => checkDrift(all, { baselineSite: 'site-9' })).toThrow('site-9');
  });

  it('サイトがないときは、基準もずれもない', () => {
    expect(checkDrift([])).toEqual({
      baseline: { sites: [], databases: [], tie: false, candidates: [], chosen: false },
      sites: [],
      uniform: [],
      individual: [],
    });
  });

  const withDbs = (site: string, extra: JsonObject[]) => ({
    ...all[0]!,
    site,
    bundle: { ...all[0]!.bundle, databases: [...all[0]!.bundle.databases, ...extra] },
  });

  it('同じ名前のデータソースが基準より多いときは duplicate。種類が同じなら種類のずれにはしない', () => {
    const r = checkDrift([...pick('site-1', 'site-2'), withDbs('site-dup', [{ id: 9, name: '販売DB', engine: 'postgres' }])]);
    expect(r.sites[2]!.drifts.map((d) => d.kind)).toEqual(['duplicate', 'count']);
    expect(r.individual[0]!.reasons).toEqual([
      '同じ名前のデータソース「販売DB」が 2 つあります（基準：1）',
      'データソースの数が違います（このサイト：3、基準：2）',
    ]);
  });

  it('基準に同じ名前が 2 つあり、このサイトに 1 つしかないときは、足りない（missing）にする', () => {
    const two = [{ id: 9, name: '販売DB', engine: 'postgres' }];
    const r = checkDrift([withDbs('site-a', two), withDbs('site-b', two), pick('site-1')[0]!]);
    expect(r.baseline.sites).toEqual(['site-a', 'site-b']);
    expect(r.individual).toEqual([
      {
        site: 'site-1',
        reasons: ['「販売DB」が基準より少ないです（このサイト：1、基準：2）', 'データソースの数が違います（このサイト：2、基準：3）'],
      },
    ]);
  });

  it('同じ名前が重なり、種類も違うときは、両方を出す', () => {
    const r = checkDrift([...pick('site-1', 'site-2'), withDbs('site-mix', [{ id: 9, name: '販売DB', engine: 'mysql' }])]);
    expect(r.sites[2]!.drifts.map((d) => [d.kind, d.detail])).toEqual([
      ['duplicate', '同じ名前のデータソース「販売DB」が 2 つあります（基準：1）'],
      ['engine', '「販売DB」の種類が違います（このサイト：mysql、postgres、基準：postgres）'],
      ['count', 'データソースの数が違います（このサイト：3、基準：2）'],
    ]);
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
    expect(t.rows[2]).toEqual([
      'site-3',
      t.rows[2]![1],
      1,
      '販売DB：mysql',
      '個別対応',
      '基準にある「在庫DB」（postgres）がありません / 「販売DB」の種類が違います（このサイト：mysql、基準：postgres） / データソースの数が違います（このサイト：1、基準：2）',
    ]);
    expect(t.rows[0]!.slice(2, 4)).toEqual([2, '在庫DB：postgres / 販売DB：postgres']);
    expect(t.rows[0]![5]).toBe('');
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
