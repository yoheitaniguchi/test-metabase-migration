import { describe, expect, it } from 'vitest';
import { cardRefs, otherDbRefs, paramText, planParams, refText, valueTags } from '../src/core/queryParams';
import type { JsonObject } from '../src/core/types';

const sql = (id: number, query: string, tags: Record<string, JsonObject>, db = 2): JsonObject => ({
  id,
  name: `質問 ${id}`,
  database_id: db,
  dataset_query: { database: db, type: 'native', native: { query, 'template-tags': Object.fromEntries(Object.entries(tags).map(([k, t]) => [k, { name: k, 'display-name': k, ...t }])) } },
});
const dash = (id: number, cardId: number, params: JsonObject[], mappings: [string, string, string][], extra: JsonObject = {}): JsonObject => ({
  id,
  name: `ダッシュボード ${id}`,
  parameters: params,
  dashcards: [{ card_id: cardId, parameter_mappings: mappings.map(([pid, kind, tag]) => ({ parameter_id: pid, card_id: cardId, target: [kind, ['template-tag', tag]] })) }],
  ...extra,
});

describe('valueTags：値を入れる変数', () => {
  it('種類・必須・既定値と、[[ ]] の内側にだけあるかを読む。{{#}} と snippet は含めない', () => {
    const c = sql(1, 'SELECT * FROM {{#7}} x WHERE a = {{a}} [[AND b = {{ b }}]] {{snip}}', {
      a: { type: 'number', required: true },
      b: { type: 'text', default: 'x' },
      '#7': { type: 'card', 'card-id': 7 },
      snip: { type: 'snippet' },
    });
    expect(valueTags(c)).toEqual([
      { name: 'a', type: 'number', required: true, default: null, optional: false },
      { name: 'b', type: 'text', required: false, default: 'x', optional: true },
    ]);
  });

  it('GUI の質問には変数がない', () => expect(valueTags({ id: 1, dataset_query: { type: 'query', query: {} } })).toEqual([]));
});

describe('planParams：変数に入れる値の決め方', () => {
  it('変数がなければ、そのまま実行する', () => expect(planParams(sql(1, 'SELECT 1', {}), [])).toEqual({ params: null, needsReview: null }));

  it('既定値があれば既定値で実行する（値は Metabase が入れるので渡さない）', () => {
    expect(planParams(sql(1, 'SELECT {{q}}', { q: { type: 'number', default: '3' } }), [])).toEqual({
      params: { source: 'default', values: [{ name: 'q', value: '3', from: 'default' }], request: [] },
      needsReview: null,
    });
  });

  it('ダッシュボードのフィルターに既定値があれば、その値で実行し、どのダッシュボードかを残す', () => {
    const c = sql(1, 'SELECT {{p}}, {{q}}', { p: { type: 'text', required: true }, q: { type: 'number', default: '3' } });
    const d = dash(20, 1, [{ id: 'f1', type: 'string/=', default: ['東京都'] }], [['f1', 'variable', 'p']]);
    expect(planParams(c, [d])).toEqual({
      params: {
        source: 'dashboard',
        dashboard: { id: 20, name: 'ダッシュボード 20' },
        values: [{ name: 'p', value: ['東京都'], from: 'dashboard' }, { name: 'q', value: '3', from: 'default' }],
        request: [{ id: 'f1', type: 'string/=', target: ['variable', ['template-tag', 'p']], value: ['東京都'] }],
      },
      needsReview: null,
    });
  });

  it('ダッシュボードは、アーカイブしたものと既定値のないフィルターを除き、ID の小さいものを使う', () => {
    const c = sql(1, 'SELECT {{p}}', { p: { type: 'text', required: true } });
    const ds = [
      dash(30, 1, [{ id: 'f', type: 'string/=', default: ['C'] }], [['f', 'variable', 'p']]),
      dash(10, 1, [{ id: 'f', type: 'string/=', default: ['A'] }], [['f', 'variable', 'p']], { archived: true }),
      dash(15, 1, [{ id: 'f', type: 'string/=', default: null }], [['f', 'variable', 'p']]),
      dash(25, 2, [{ id: 'f', type: 'string/=', default: ['別の質問'] }], [['f', 'variable', 'p']]),
      dash(20, 1, [{ id: 'f', type: 'string/=', default: ['B'] }], [['f', 'dimension', 'p']]),
    ];
    expect(planParams(c, ds).params).toMatchObject({ dashboard: { id: 20 }, values: [{ name: 'p', value: ['B'] }] });
  });

  it('必須で値が決まらなければ、実行せず要確認にする', () => {
    expect(planParams(sql(1, 'SELECT {{q}}', { q: { type: 'number', required: true } }), [])).toEqual({ params: null, needsReview: expect.stringContaining('「q」（必須で') });
  });

  it('必須でなくても、[[ ]] の外にあって値が決まらなければ要確認にする', () => {
    expect(planParams(sql(1, 'SELECT * FROM t WHERE a >= {{q}}', { q: { type: 'number' } }), []).needsReview).toContain('「q」（[[ ]] の外にあり');
  });

  it('[[ ]] の内側にだけある変数と、フィールドフィルターは、値なしで実行できる', () => {
    expect(planParams(sql(1, 'SELECT * FROM t WHERE 1=1 [[AND a >= {{q}}]]', { q: { type: 'number' } }), [])).toEqual({ params: null, needsReview: null });
    expect(planParams(sql(1, 'SELECT * FROM t WHERE {{f}}', { f: { type: 'dimension', dimension: ['field', 1, null] } }), [])).toEqual({ params: null, needsReview: null });
  });

  it('フィールドフィルターでも、必須で値がなければ要確認', () => {
    expect(planParams(sql(1, 'SELECT * FROM t WHERE {{f}}', { f: { type: 'dimension', required: true } }), []).needsReview).toContain('「f」');
  });
});

describe('cardRefs：SQL が参照する質問', () => {
  const cards = [sql(1, 'SELECT * FROM {{#7}} a JOIN {{#8}} b ON true JOIN {{#99}} c ON true', { '#7': { type: 'card', 'card-id': 7 }, '#8': { type: 'card', 'card-id': 8 }, '#99': { type: 'card', 'card-id': 99 } }), { id: 7, name: '同じDB', database_id: 2 }, { id: 8, name: '別のDB', database_id: 3 }];
  const names = new Map([[2, '旧1'], [3, '旧2']]);
  const refs = cardRefs(cards[0]!, cards, (id) => names.get(id));

  it('参照先の質問と、そのデータソースを出す。見つからない参照先も挙げる', () => {
    expect(refs).toEqual([
      { id: 7, name: '同じDB', databaseId: 2, databaseName: '旧1' },
      { id: 8, name: '別のDB', databaseId: 3, databaseName: '旧2' },
      { id: 99, name: null, databaseId: null, databaseName: null },
    ]);
    expect(refs.map(refText)).toEqual(['#7 同じDB（旧1）', '#8 別のDB（旧2）', '#99 （見つからない）']);
  });

  it('質問と別のデータソースを向いている参照先', () => {
    expect(otherDbRefs(2, refs).map((r) => r.id)).toEqual([8]);
    expect(otherDbRefs(null, refs)).toEqual([]);
  });
});

it('どの値で実行したかの説明', () => {
  expect(paramText({ source: 'default', values: [{ name: 'q', value: '3', from: 'default' }], request: [] })).toBe('既定値で実行（q=3）');
  expect(paramText({ source: 'dashboard', dashboard: { id: 1, name: '販売' }, values: [{ name: 'p', value: ['東京都'], from: 'dashboard' }], request: [] })).toBe('ダッシュボード「販売」の値で実行（p=["東京都"]）');
});

describe('#57 のレビュー', () => {
  it('既定値が空の文字列なら、既定値なしとみなす（必須なら要確認）', () => {
    expect(planParams(sql(1, 'SELECT {{q}}', { q: { type: 'text', required: true, default: '' } }), []).needsReview).toContain('「q」');
    expect(planParams(sql(1, 'SELECT {{p}}', { p: { type: 'text', required: true } }), [dash(20, 1, [{ id: 'f', type: 'string/=', default: '' }], [['f', 'variable', 'p']])]).needsReview).toContain('「p」');
  });

  it('1 つのダッシュカードに質問を重ねたときは、この質問へのつなぎだけを使う', () => {
    const d: JsonObject = {
      id: 20,
      name: '重ねた',
      parameters: [{ id: 'fa', type: 'string/=', default: ['別の質問の値'] }, { id: 'fb', type: 'string/=', default: ['この質問の値'] }],
      dashcards: [{ card_id: 1, parameter_mappings: [
        { parameter_id: 'fa', card_id: 2, target: ['variable', ['template-tag', 'p']] },
        { parameter_id: 'fb', card_id: 1, target: ['variable', ['template-tag', 'p']] },
      ] }],
    };
    expect(planParams(sql(1, 'SELECT {{p}}', { p: { type: 'text', required: true } }), [d]).params?.values).toEqual([{ name: 'p', value: ['この質問の値'], from: 'dashboard' }]);
  });
});
