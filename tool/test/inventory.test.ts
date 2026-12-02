// 棚卸しの一覧を、Python（scripts/mb_migrate.py inventory）が作った CSV と突き合わせる。
// fixtures/v048-export は、v0.48.5 の検証環境（架空のデータ）を Python で export したもの。
// inventory/ の CSV は、同じフォルダから Python の inventory で作ったもの。

import { describe, expect, it } from 'vitest';
import { bundleFromFiles, bundleFromJson, bundleToJson, databaseSummary, pickCollections, pickSettings, redactInline } from '../src/core/migrate/bundle';
import { buildInventory, excelSafe, pyDumps, toCsv } from '../src/core/migrate/inventory';
import type { Json, JsonObject } from '../src/core/types';

const jsons = import.meta.glob('./fixtures/v048-export/*.json', { eager: true, import: 'default' }) as Record<string, Json>;
const csvs = import.meta.glob('./fixtures/v048-export/inventory/*.csv', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;
const files = Object.fromEntries(Object.entries(jsons).map(([k, v]) => [k.split('/').at(-1)!, v]));
const bundle = bundleFromFiles(files);

describe('棚卸し：Python の CSV と同じものを作る', () => {
  const tables = buildInventory(bundle);
  for (const t of tables) {
    it(t.file, () => {
      const want = csvs[`./fixtures/v048-export/inventory/${t.file}`];
      expect(want).toBeDefined();
      expect(toCsv(t)).toBe(want);
    });
  }

  it('Sample Database の分は対象外、購読にはダッシュボードの名前が出る', () => {
    const items = tables[0]!.rows;
    const find = (name: string) => items.find((r) => r[2] === name)!;
    expect(find('サンプルの商品')[6]).toBe('対象外');
    expect(find('サンプルだけのダッシュボード')[6]).toBe('対象外');
    expect(find('高い商品')[6]).toBe('対象外');
    expect(find('営業ダッシュボードの購読')[3]).toBe('ダッシュボード「営業ダッシュボード」（1）');
  });
});

describe('Python の書き方に合わせる道具', () => {
  it('json.dumps と同じ区切り', () => {
    expect(pyDumps({ a: [1, 'x', null, true], b: {} })).toBe('{"a": [1, "x", null, true], "b": {}}');
  });
  it('Excel で数式にならないようにする', () => {
    expect(excelSafe('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(excelSafe(false)).toBe('いいえ');
    expect(excelSafe(null)).toBe('');
  });
});

describe('読み出しの道具', () => {
  it('接続設定の秘密の値を伏せる', () => {
    expect(redactInline('jdbc:postgresql://h/db?user=a&sslpassword=abc&password=xyz;token=t1')).toBe(
      'jdbc:postgresql://h/db?user=a&sslpassword=***&password=***;token=***',
    );
    expect(redactInline('postgres://user:s3cr3t@host:5432/db')).toBe('postgres://user:***@host:5432/db');
    expect(redactInline({ 'service-account-json': '{}', nested: { 'auth-token': 'z', host: 'h' } })).toEqual({
      'service-account-json': '***',
      nested: { 'auth-token': '***', host: 'h' },
    });
    const s = databaseSummary({ id: 2, name: 'x', engine: 'postgres', details: { host: 'h', password: 'p', 'additional-options': 'password=q' } });
    expect(s['details']).toEqual({ host: 'h', 'additional-options': 'password=***' });
    expect(s['redacted_keys']).toEqual(['password']);
  });

  it('個人用コレクションとその下は移さない', () => {
    const all: JsonObject[] = [
      { id: 'root', name: 'root' },
      { id: 1, name: 'A', location: '/' },
      { id: 2, name: 'B', location: '/1/' },
      { id: 3, name: '個人', location: '/', personal_owner_id: 1 },
      { id: 4, name: '個人の下', location: '/3/' },
      { id: 5, name: '古い', location: '/', archived: true },
    ];
    const { kept, others } = pickCollections(all);
    expect(kept.map((c) => c['id'])).toEqual([1, 2]);
    expect(others.map((c) => c['id'])).toEqual([3, 5, 4]);
  });

  it('設定は移すものだけ、地図は自分で足したものだけ', () => {
    expect(
      pickSettings([
        { key: 'site-name', value: '架空商事' },
        { key: 'site-url', value: 'https://x' },
        { key: 'custom-geojson', value: { us_states: { builtin: true }, mine: { name: '自分の地図' } } },
      ]),
    ).toEqual({ 'site-name': '架空商事', 'custom-geojson': { mine: { name: '自分の地図' } } });
  });

  it('保存した JSON を読み込み直せる', () => {
    const again = bundleFromJson(JSON.stringify(bundleToJson(bundle)));
    expect(again.cards.length).toBe(bundle.cards.length);
    expect(Object.keys(again.metadata)).toEqual(Object.keys(bundle.metadata));
    expect(() => bundleFromJson('{"format":"x"}')).toThrow();
  });
});
