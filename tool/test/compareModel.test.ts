import { describe, expect, it } from 'vitest';
import { compareExports, itemOf, parseExportForCompare, shownValue } from '../src/app/compareModel';
import type { ConfigExport } from '../src/core/configExport';

// 同じサイトの、作業の前後の出力（ID は同じ）。edit で後の出力を変える
function exp(at: string, edit: (c: ConfigExport) => void = () => {}): ConfigExport {
  const cfg = {
    kind: 'metabase-config-export',
    version: 1,
    exportedAt: at,
    site: { name: 'site-a', url: 'http://site-a.example.com', uuid: 'u-a' },
    metabaseVersion: 'v0.48.5',
    notes: [],
    databases: [{ id: 1, name: '旧1', engine: 'postgres', details: { host: 'old' } }],
    tables: [{ id: 10, db_id: 1, schema: 'public', name: 'orders', fields: [{ id: 100, name: 'id', table_id: 10 }] }],
    collections: [{ id: 7, name: '営業', location: '/' }],
    cards: [
      { id: 1000, name: '件数', database_id: 1, collection_id: 7, dataset_query: { database: 1, type: 'query', query: { 'source-table': 10 } }, result_metadata: null },
      { id: 1001, name: 'Sales', database_id: 1, collection_id: 7, dataset_query: { database: 1, type: 'query', query: { 'source-table': 10 } } },
    ],
    dashboards: [],
    segments: [],
    metrics: [],
    permissions: {
      format: 'v0.48',
      groups: [{ id: 1, name: 'All Users' }],
      data: { '1': { '1': { data: { schemas: 'all' } } } },
      collections: { '1': { root: 'read', '7': 'write' } },
    },
    names: {
      databases: { '1': '旧1' },
      tables: { '10': '旧1/public.orders' },
      fields: { '100': '旧1/public.orders.id' },
      collections: { '7': '営業' },
      cards: { '1000': '件数', '1001': 'Sales' },
      dashboards: {},
      segments: {},
      metrics: {},
      groups: { '1': 'All Users' },
    },
    excluded: { collections: 0, cards: 0, dashboards: 0, reason: '' },
  } as unknown as ConfigExport;
  edit(cfg);
  return cfg;
}

const T1 = '2026-12-05T01:00:00.000Z';
const T2 = '2026-12-05T02:00:00.000Z';

describe('parseExportForCompare', () => {
  it('構成の出力を読む（指紋のない前の版の出力も読める）', () => {
    const x = parseExportForCompare(JSON.stringify(exp(T1)));
    expect(x.site.name).toBe('site-a');
  });

  it('JSON でない・構成の出力でない・版が違う・中身が欠けているときは、理由を言って断る', () => {
    expect(() => parseExportForCompare('{')).toThrow('JSON として読めません');
    expect(() => parseExportForCompare(JSON.stringify({ kind: 'metabase-run-result' }))).toThrow('構成の出力（F-3）の JSON ではありません');
    expect(() => parseExportForCompare(JSON.stringify({ ...exp(T1), version: 2 }))).toThrow('version 2');
    const broken = { ...exp(T1), cards: null, permissions: { data: {} } } as Record<string, unknown>;
    delete broken['exportedAt'];
    expect(() => parseExportForCompare(JSON.stringify(broken))).toThrow('出力の中身が欠けています（cards・permissions・exportedAt）');
  });
});

describe('itemOf：違いの場所を、種類・名前・残りに分ける', () => {
  it('名前を括弧で書いた形と、英数字だけの名前の形', () => {
    expect(itemOf('cards["件数"].dataset_query.database')).toEqual({ area: '質問・モデル', name: '件数', rest: '.dataset_query.database' });
    expect(itemOf('cards.Sales.name')).toEqual({ area: '質問・モデル', name: 'Sales', rest: '.name' });
    expect(itemOf('databases["[R] 新1"]')).toEqual({ area: 'データソース', name: '[R] 新1', rest: '' });
  });

  it('権限はグループの名前ごと', () => {
    expect(itemOf('permissions.data["groups:All Users"]["databases:旧1"]')).toEqual({ area: 'データの権限', name: 'All Users', rest: '["databases:旧1"]' });
    expect(itemOf('permissions.collections["groups:営業"]')).toEqual({ area: 'コレクションの権限', name: '営業', rest: '' });
  });

  it('形の分からない場所は null', () => {
    expect(itemOf('')).toBeNull();
  });
});

describe('compareExports', () => {
  it('同じ出力どうしは、違いがない', () => {
    const r = compareExports(exp(T1), exp(T2));
    expect(r.items).toEqual([]);
    expect(r.runOnly).toEqual([]);
    expect(r.otherSite).toBeNull();
    expect(r.swapped).toBe(false);
  });

  it('違いを 1 件ごとにまとめ、片方だけのものと変わったものを分ける', () => {
    const after = exp(T2, (c) => {
      c.cards[0]!['name'] = '件数';
      (c.cards[0]!['dataset_query'] as { query: Record<string, unknown> }).query['limit'] = 10;
      c.cards[0]!['description'] = 'メモ';
      c.cards.splice(1, 1); // Sales を消した
      c.databases.push({ id: 2, name: '[R] 新1', engine: 'postgres', details: { host: 'new' } });
      c.names.databases['2'] = '[R] 新1';
      (c.permissions.data['1'] as Record<string, unknown>)['2'] = { data: { schemas: 'all', native: 'write' } };
    });
    const r = compareExports(exp(T1), after);
    expect(r.items.map((i) => [i.area, i.name, i.change, i.diffs.length])).toEqual([
      ['質問・モデル', 'Sales', '前だけ', 1],
      ['質問・モデル', '件数', '変わった', 2],
      ['データソース', '[R] 新1', '後だけ', 1],
      ['データの権限', 'All Users', '変わった', 1],
    ]);
  });

  it('質問を実行しただけで変わる result_metadata は、分けて数える', () => {
    const after = exp(T2, (c) => {
      c.cards[0]!['result_metadata'] = [{ name: 'count', base_type: 'type/Integer' }];
    });
    const r = compareExports(exp(T1), after);
    expect(r.items).toEqual([]);
    expect(r.runOnly.map((d) => d.path)).toEqual(['cards["件数"].result_metadata']);
  });

  it('読み込んだ順が逆なら、出力した日時の古い方を「前」にする', () => {
    const later = exp(T2, (c) => c.cards.splice(1, 1));
    const r = compareExports(later, exp(T1));
    expect(r.swapped).toBe(true);
    expect(r.before.at).toBe(T1);
    expect(r.items.map((i) => [i.name, i.change])).toEqual([['Sales', '前だけ']]);
  });

  it('別のサイトの出力どうしなら知らせる（uuid がなければ URL で比べる）', () => {
    const other = exp(T2, (c) => {
      c.site = { name: 'site-b', url: 'http://site-b.example.com', uuid: 'u-b' };
    });
    expect(compareExports(exp(T1), other).otherSite).toContain('別のサイト');
    const noUuid = (url: string) => (c: ConfigExport) => {
      c.site = { name: 'x', url, uuid: null };
    };
    expect(compareExports(exp(T1, noUuid('http://a.example.com')), exp(T2, noUuid('http://a.example.com'))).otherSite).toBeNull();
    expect(compareExports(exp(T1, noUuid('http://a.example.com')), exp(T2, noUuid('http://b.example.com'))).otherSite).not.toBeNull();
  });
});

describe('shownValue', () => {
  it('ないものは（なし）、長いものは切る', () => {
    expect(shownValue(undefined)).toBe('（なし）');
    expect(shownValue({ a: 1 })).toBe('{"a":1}');
    expect(shownValue('x'.repeat(200), 10)).toBe(`"${'x'.repeat(9)}…`);
  });
});
