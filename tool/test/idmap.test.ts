// 環境の移行の ID 対応表と移行の記録の確認（F-5 の土台）。
// tool/ には芯（core）の部分だけを移す。新環境への登録と確認（api）の確認は app/test/importNew.test.ts に残る

import { describe, expect, it } from 'vitest';
import { IdMap, cardDeps, cardOrder, remap, remapTracked, stripBrokenLinks } from '../src/core/migrate/idmap';
import { RecordError, recordFromJson, recordMismatch } from '../src/core/migrate/record';
import type { Json, JsonObject } from '../src/core/types';

// ---------------------------------------------------------------------------
// ID の付け替え
// ---------------------------------------------------------------------------
describe('ID の付け替え（Python の remap と同じ）', () => {
  const ids = () =>
    new IdMap({
      database: { '2': 3 },
      table: { '10': 110 },
      field: { '5': 105, '6': 106 },
      card: { '1': 201 },
      dashboard: { '7': 307 },
      snippet: { '4': 404 },
      segment: { '8': 508 },
      metric: { '9': 609 },
    });

  it('質問の定義の中の DB・テーブル・列・質問・スニペット・セグメント・メトリックを付け替える', () => {
    const m = ids();
    const q: Json = {
      database: 2,
      type: 'query',
      query: {
        'source-table': 10,
        filter: ['and', ['=', ['field', 5, { 'source-field': 6 }], 'x'], ['segment', 8]],
        aggregation: [['metric', 9]],
        joins: [{ 'source-table': 'card__1', condition: ['=', ['field', { 'base-type': 'type/Integer' }, 6], 1] }],
      },
      native: { 'template-tags': { s: { 'snippet-id': 4 } } },
    };
    expect(remap(q, m, 'x')).toEqual({
      database: 3,
      type: 'query',
      query: {
        'source-table': 110,
        filter: ['and', ['=', ['field', 105, { 'source-field': 106 }], 'x'], ['segment', 508]],
        aggregation: [['metric', 609]],
        joins: [{ 'source-table': 'card__201', condition: ['=', ['field', { 'base-type': 'type/Integer' }, 106], 1] }],
      },
      native: { 'template-tags': { s: { 'snippet-id': 404 } } },
    });
    expect(m.missing).toEqual([]);
  });

  it('表示設定のキーに入った JSON 文字列と、クリックのリンク先も付け替える', () => {
    const v: Json = {
      column_settings: { '["ref",["field",5,null]]': { column_title: '顧客名' } },
      click_behavior: { type: 'link', linkType: 'question', targetId: 1 },
      other: { linkType: 'dashboard', targetId: 7 },
      url: { linkType: 'url', targetId: 99 },
    };
    expect(remap(v, ids(), 'x')).toEqual({
      column_settings: { '["ref",["field",105,null]]': { column_title: '顧客名' } },
      click_behavior: { type: 'link', linkType: 'question', targetId: 201 },
      other: { linkType: 'dashboard', targetId: 307 },
      url: { linkType: 'url', targetId: 99 },
    });
  });

  it('対応がないものは旧 ID のままにせず null にして、見つからなかったことを返す', () => {
    const m = ids();
    const [res, miss] = remapTracked({ 'source-table': 11, filter: ['=', ['field', 77, null], 1] }, m, '質問「A」');
    expect(res).toEqual({ 'source-table': null, filter: ['=', ['field', null, null], 1] });
    expect(miss).toEqual(['table 11', 'field 77']);
    expect(m.warnings[0]).toBe('質問「A」: table 11 の新しい ID が見つかりません');
  });

  it('リンク先がなくなったクリックの動作は外す', () => {
    const m = ids();
    const v = remap({ click_behavior: { linkType: 'question', targetId: 55 }, keep: 1 }, m, 'x');
    expect(stripBrokenLinks(v)).toEqual({ keep: 1 });
  });

  it('元にしている質問が先に作られるように並べる', () => {
    const cards: JsonObject[] = [
      { id: 1, dataset_query: { query: { 'source-table': 'card__3' } } },
      { id: 2, dataset_query: {}, visualization_settings: { click_behavior: { linkType: 'question', targetId: 1 } } },
      { id: 3, dataset_query: { query: { 'source-card': 4 } } },
      { id: 4, dataset_query: {} },
    ];
    expect([...cardDeps(cards[0]!)]).toEqual([3]);
    expect(cardOrder(cards, new Set([1, 2, 3, 4]))).toEqual([4, 3, 1, 2]);
    // 移さない質問（4）は待たない
    expect(cardOrder(cards, new Set([1, 2, 3]))).toEqual([3, 1, 2]);
  });
});

describe('移行の記録', () => {
  it('Python の id_map.json も読める', () => {
    const r = recordFromJson(JSON.stringify({ card: { '1': 2 }, collection: {} }));
    expect(r.python).toBe(true);
    expect(new IdMap(r.record.id_map).m.card.get(1)).toBe(2);
  });
  it('違う形のものは読み込まない', () => {
    expect(() => recordFromJson('{"format":"metabase-migration-export","files":{}}')).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ card: { x: 1 } }))).toThrow(RecordError);
  });
  it('別の新環境の記録は使わない', () => {
    const now = { targetUrl: 'http://new', targetSiteUuid: 'u1', sourceUrl: 'http://old', sourceExportedAt: 't1' };
    expect(recordMismatch({ target_site_uuid: 'u2', target_url: 'http://x' }, now).block).toContain('別の新環境');
    expect(recordMismatch({ target_site_uuid: 'u1', source_url: 'http://old', source_exported_at: 't0' }, now)).toMatchObject({
      block: null,
    });
  });
  it('URL は、最後の / や localhost と 127.0.0.1 の違いを同じとみなして比べる', () => {
    const now = { targetUrl: 'http://localhost:3002', targetSiteUuid: '', sourceUrl: 'http://localhost:3001', sourceExportedAt: 't1' };
    expect(recordMismatch({ target_url: 'http://127.0.0.1:3002/', source_url: 'http://LOCALHOST:3001/' }, now)).toEqual({ block: null, warn: null });
    expect(recordMismatch({ target_url: 'http://localhost:3003' }, now).block).toContain('別の新環境');
  });
  it('db_map と dashboards_done に ID でないものがあれば読み込まない', () => {
    const base = { format: 'metabase-migration-record', id_map: {} };
    expect(recordFromJson(JSON.stringify({ ...base, db_map: { '2': 3 }, dashboards_done: [1] })).record.db_map).toEqual({ '2': 3 });
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: { x: 3 } }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: { '2': '3' } }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, db_map: [] }))).toThrow(RecordError);
    expect(() => recordFromJson(JSON.stringify({ ...base, dashboards_done: [1.5] }))).toThrow(RecordError);
  });
});
