// 検証用の Metabase（v0.65.7.4、架空のデータ）から取り出した定義で、対応づけと書き換えを確かめる。
// 旧 = 販売DB（ID 2）、新 = 販売DB v2（ID 3）。新では customers.prefecture を pref に名前を変え、v2_only を足してある。

import { describe, expect, it } from 'vitest';
import { sitePlanOf } from '../src/core/sitePlan';
import { compareRuns, makeBackup, parseBackup } from '../src/core/backup';
import { buildMapping, emptyOverrides, type IdMapping } from '../src/core/mapping';
import { chooseCards, planCard, planDashboard, planMetadata, planPermissions } from '../src/core/plan';
import { findOldIds, newContext, remap } from '../src/core/remap';
import type { Card, Dashboard, DatabaseMetadata, Json, PermissionGraph } from '../src/core/types';
import cardsJson from './fixtures/cards_old.json';
import dashboardsJson from './fixtures/dashboards.json';
import groupsJson from './fixtures/groups.json';
import oldMdJson from './fixtures/metadata_old.json';
import newMdJson from './fixtures/metadata_new.json';
import graphJson from './fixtures/permissions_graph.json';

const oldMd = oldMdJson as unknown as DatabaseMetadata;
const newMd = newMdJson as unknown as DatabaseMetadata;
const cards = cardsJson as unknown as Card[];
const dashboards = dashboardsJson as unknown as Dashboard[];
const graph = graphJson as unknown as PermissionGraph;

const field = (md: DatabaseMetadata, table: string, name: string) => {
  const t = md.tables.find((x) => x.name === table);
  const f = t?.fields.find((x) => x.name === name);
  if (!f) throw new Error(`${table}.${name} がありません`);
  return f;
};
const table = (md: DatabaseMetadata, name: string) => {
  const t = md.tables.find((x) => x.name === name);
  if (!t) throw new Error(`${name} がありません`);
  return t;
};
const card = (id: number) => {
  const c = cards.find((x) => x.id === id);
  if (!c) throw new Error(`質問 ${id} がありません`);
  return c;
};

const oldPref = field(oldMd, 'customers', 'prefecture');
const newPref = field(newMd, 'customers', 'pref');

const autoMapping = () => buildMapping(oldMd, newMd, emptyOverrides());
const manualMapping = () => {
  const ov = emptyOverrides();
  ov.fields[String(oldPref.id)] = newPref.id;
  return buildMapping(oldMd, newMd, ov);
};

describe('対応づけ', () => {
  it('テーブルと列を名前で対応づけ、ID は旧と新で違う', () => {
    const m = autoMapping();
    expect(m.oldDb).toBe(2);
    expect(m.newDb).toBe(3);
    expect(m.tables.size).toBe(oldMd.tables.length);
    expect(m.tables.get(table(oldMd, 'orders').id)).toBe(table(newMd, 'orders').id);
    expect(m.tables.get(table(oldMd, 'orders').id)).not.toBe(table(oldMd, 'orders').id);
    expect(m.fields.get(field(oldMd, 'orders', 'quantity').id)).toBe(field(newMd, 'orders', 'quantity').id);
  });

  it('名前が変わった列は「旧にだけある」になり、大文字小文字の候補は出さない', () => {
    const m = autoMapping();
    const row = m.fieldRows.find((r) => r.old.id === oldPref.id);
    expect(row?.status).toBe('old-only');
    expect(row?.new).toBeNull();
    expect(m.fields.has(oldPref.id)).toBe(false);
  });

  it('新にだけあるテーブルを数える', () => {
    const m = autoMapping();
    expect(m.newOnlyTables.map((t) => t.name)).toEqual(['v2_only']);
  });

  it('手で決めた対応を使う', () => {
    const m = manualMapping();
    const row = m.fieldRows.find((r) => r.old.id === oldPref.id);
    expect(row?.status).toBe('manual');
    expect(m.fields.get(oldPref.id)).toBe(newPref.id);
  });

  it('手で「対応させない」と決めたテーブルは対応しない', () => {
    const ov = emptyOverrides();
    ov.tables[String(table(oldMd, 'zz_dummy').id)] = null;
    const m = buildMapping(oldMd, newMd, ov);
    expect(m.tables.has(table(oldMd, 'zz_dummy').id)).toBe(false);
  });

  it('スキーマ名の置き換えで対応づける', () => {
    const renamed: DatabaseMetadata = {
      ...newMd,
      tables: newMd.tables.map((t) => ({ ...t, schema: 'sales' })),
    };
    const none = buildMapping(oldMd, renamed, emptyOverrides());
    expect(none.tables.size).toBe(0);
    const ov = emptyOverrides();
    ov.schemaRename = { from: 'public', to: 'sales' };
    expect(buildMapping(oldMd, renamed, ov).tables.size).toBe(oldMd.tables.length);
  });

  it('大文字小文字だけが違うテーブルは候補として出し、自動では決めない', () => {
    const upper: DatabaseMetadata = {
      ...newMd,
      tables: newMd.tables.map((t) => (t.name === 'orders' ? { ...t, name: 'ORDERS' } : t)),
    };
    const m = buildMapping(oldMd, upper, emptyOverrides());
    const row = m.tableRows.find((r) => r.old.name === 'orders');
    expect(row?.status).toBe('old-only');
    expect(row?.candidate?.name).toBe('ORDERS');
  });
});

describe('書き換え（remap）', () => {
  const m = (): IdMapping => manualMapping();

  it('列の参照の古い形と新しい形、source-field、source-table、database を書き換える', () => {
    const mm = m();
    const qty = field(oldMd, 'orders', 'quantity').id;
    const cust = field(oldMd, 'orders', 'customer_id').id;
    const orders = table(oldMd, 'orders').id;
    const q: Json = {
      database: 2,
      stages: [
        {
          'source-table': orders,
          fields: [['field', qty, null], ['field', { 'source-field': cust }, qty], ['field', 'quantity', { 'base-type': 'type/Integer' }]],
        },
      ],
    };
    const ctx = newContext(mm);
    const out = remap(q, ctx) as { database: number; stages: { 'source-table': number; fields: Json[] }[] };
    expect(out.database).toBe(3);
    expect(out.stages[0]?.['source-table']).toBe(mm.tables.get(orders));
    expect(out.stages[0]?.fields[0]).toEqual(['field', mm.fields.get(qty), null]);
    expect(out.stages[0]?.fields[1]).toEqual(['field', { 'source-field': mm.fields.get(cust) }, mm.fields.get(qty)]);
    expect(out.stages[0]?.fields[2]).toEqual(['field', 'quantity', { 'base-type': 'type/Integer' }]);
    expect(ctx.missing).toEqual([]);
    expect(findOldIds(out as unknown as Json, mm)).toEqual([]);
  });

  it('表示の設定のキーに入った列の参照を書き換える', () => {
    const mm = m();
    const qty = field(oldMd, 'orders', 'quantity').id;
    const vs: Json = { column_settings: { [`["ref",["field",${qty},null]]`]: { column_title: '数量' }, '["name","count"]': {} } };
    const out = remap(vs, newContext(mm)) as { column_settings: Record<string, Json> };
    expect(Object.keys(out.column_settings)).toEqual([`["ref",["field",${mm.fields.get(qty)},null]]`, '["name","count"]']);
  });

  it('ほかのデータソースの ID や、質問の ID には触らない', () => {
    const mm = m();
    const v: Json = { database: 1, 'source-table': 'card__43', 'card-id': 40, x: ['field', 999999, null] };
    const ctx = newContext(mm);
    expect(remap(v, ctx)).toEqual(v);
    expect(ctx.changed).toBe(0);
    expect(ctx.missing).toEqual([]);
  });

  it('対応しない列を見つけたら missing に入れる', () => {
    const ctx = newContext(autoMapping());
    remap(['field', oldPref.id, null], ctx);
    expect(ctx.missing).toEqual([{ kind: 'field', id: oldPref.id }]);
  });

  it('セグメントの参照は警告する', () => {
    const ctx = newContext(m());
    remap({ filter: ['segment', {}, 3] }, ctx);
    expect(ctx.warnings.length).toBe(1);
  });
});

describe('質問の計画', () => {
  it('クエリビルダーの質問は旧の ID が残らずに書き換えられる', () => {
    const mm = autoMapping();
    const p = planCard(card(40), mm, false);
    expect(p.status).toBe('ready');
    expect(p.changed).toBeGreaterThan(0);
    expect(p.after.dataset_query['database']).toBe(3);
    expect(findOldIds(p.after as unknown as Json, mm)).toEqual([]);
  });

  it('モデルは result_metadata の列の ID も書き換える', () => {
    const mm = autoMapping();
    const p = planCard(card(43), mm, false);
    expect(p.status).toBe('ready');
    const ids = (p.after.result_metadata ?? []).map((c) => c['id']);
    expect(ids.every((id) => typeof id !== 'number' || !mm.oldFieldIds.has(id))).toBe(true);
  });

  it('名前が変わった列を使う SQL の質問は、自動では書き換えられない', () => {
    const p = planCard(card(41), autoMapping(), false);
    expect(p.status).toBe('blocked');
    expect(p.reasons.join()).toContain('customers.prefecture');
  });

  it('列を手で対応づけても、SQL の文にその列名があれば手直しが要ると出す', () => {
    const p = planCard(card(41), manualMapping(), false);
    expect(p.status).toBe('sql-review');
    expect(p.reasons.join()).toContain('名前が変わる列');
    expect(findOldIds(p.after as unknown as Json, manualMapping())).toEqual([]);
  });

  it('名前の変わらない SQL の質問は、データソースだけを書き換える', () => {
    const p = planCard(card(42), autoMapping(), false);
    expect(p.status).toBe('ready');
    expect(p.after.dataset_query['database']).toBe(3);
  });

  it('データソースの種類が違うと、SQL の質問は確かめてほしいと出す', () => {
    expect(planCard(card(42), autoMapping(), true).status).toBe('sql-review');
  });

  it('全部の質問で、ready なら旧の ID が残らない', () => {
    const mm = manualMapping();
    for (const c of cards) {
      const p = planCard(c, mm, false);
      if (p.status !== 'blocked') expect(findOldIds(p.after as unknown as Json, mm), c.name).toEqual([]);
    }
  });
});

describe('書き換える質問と順番', () => {
  it('元にしているモデルを先に書き換える（逆だと Metabase がデータソースを旧のままにする）', () => {
    const mm = manualMapping();
    const plans = [card(44), card(43), card(40)].map((c) => planCard(c, mm, false));
    const { chosen } = chooseCards(plans, new Set());
    const order = chosen.map((p) => p.card.id);
    expect(order.indexOf(43)).toBeLessThan(order.indexOf(44));
  });

  it('元にしているモデルを外すと、それを元にした質問も書き換えない', () => {
    const mm = manualMapping();
    const plans = [card(43), card(44)].map((c) => planCard(c, mm, false));
    const { cards: shown, chosen } = chooseCards(plans, new Set([43]));
    expect(chosen.map((p) => p.card.id)).toEqual([]);
    const p44 = shown.find((p) => p.card.id === 44);
    expect(p44?.status).toBe('blocked');
    expect(p44?.reasons.join()).toContain('43');
  });
});

describe('ダッシュボードの計画', () => {
  const d = dashboards[0] as Dashboard;

  it('向け直す質問のフィルターの割り当てだけを書き換える', () => {
    const mm = manualMapping();
    const p = planDashboard(d, mm, new Set([47]));
    const dc47 = p.after.dashcards.find((x) => x['card_id'] === 47);
    expect(JSON.stringify(dc47?.['parameter_mappings'])).toContain(`["field",${newPref.id},null]`);
    const dc41 = p.after.dashcards.find((x) => x['card_id'] === 41);
    expect(dc41).toEqual(p.before.dashcards.find((x) => x['card_id'] === 41));
    expect(p.changed).toBeGreaterThan(0);
  });

  it('割り当ての列が新にない質問のカードは書き換えずに警告する', () => {
    const p = planDashboard(d, autoMapping(), new Set([47]));
    expect(p.warnings.length).toBe(1);
    expect(p.changed).toBe(0);
  });

  it('タブとカードの位置はそのまま送る', () => {
    const p = planDashboard(d, manualMapping(), new Set([47]));
    expect(p.after.dashcards.map((x) => [x['id'], x['row'], x['col']])).toEqual(
      p.before.dashcards.map((x) => [x['id'], x['row'], x['col']]),
    );
    expect(p.after.tabs).toEqual(p.before.tabs);
  });
});

describe('メタデータと権限の計画', () => {
  it('旧で付けた意味の種類や外部キーを、新の ID にして移す', () => {
    const mm = autoMapping();
    const { changes } = planMetadata(oldMd, newMd, mm);
    for (const c of changes) {
      const fk = c.after['fk_target_field_id'];
      if (typeof fk === 'number') expect(mm.oldFieldIds.has(fk)).toBe(false);
    }
  });

  it('同じ値なら送らない', () => {
    const { changes } = planMetadata(oldMd, oldMd, buildMapping(oldMd, oldMd, emptyOverrides()));
    expect(changes).toEqual([]);
  });

  it('テーブルごとの権限を新のテーブル ID にし、ほかのテーブルは「no」で埋める', () => {
    const mm = autoMapping();
    const { changes } = planPermissions(graph, mm, groupsJson, newMd);
    const g5 = changes.find((c) => c.groupId === '5');
    const cq = g5?.after['create-queries'] as Record<string, Record<string, string>>;
    const pub = cq['public'] ?? {};
    expect(Object.keys(pub).length).toBe(newMd.tables.length);
    expect(Object.keys(pub).every((id) => !mm.oldTableIds.has(Number(id)))).toBe(true);
    expect(Object.values(pub).filter((v) => v === 'query-builder').length).toBe(2);
  });

  it('元に戻すときは、今は書いていない項目を「なし」で埋める', () => {
    const { changes } = planPermissions(graph, autoMapping(), groupsJson, newMd);
    const g5 = changes.find((c) => c.groupId === '5');
    expect(g5?.before?.['create-queries']).toBeUndefined();
    expect(g5?.restore['create-queries']).toBe('no');
    expect(g5?.restore['view-data']).toBe('unrestricted');
  });

  it('管理者のグループは扱わない', () => {
    const { changes } = planPermissions(graph, autoMapping(), groupsJson, newMd);
    const admin = groupsJson.filter((g) => g.magic_group_type === 'admin').map((g) => String(g.id));
    expect(changes.some((c) => admin.includes(c.groupId))).toBe(false);
  });
});

describe('記録と比べ方', () => {
  it('記録を JSON にして読み戻せる', () => {
    const mm = autoMapping();
    const plan = { cards: [planCard(card(40), mm, false)], dashboards: [], meta: [], permissions: [] };
    const b = makeBackup(sitePlanOf({ oldDb: { id: 2, name: '旧' }, newDb: { id: 3, name: '新' }, plan: plan }), { name: 'test-site-1', uuid: 'site-uuid-1', url: 'http://localhost:3000' }, { via: 'session' as const, email: 'admin@example.com' }, new Date(0));
    const back = parseBackup(JSON.stringify(b));
    expect(back.pairs[0]?.cards[0]?.before.dataset_query['database']).toBe(2);
    expect(back.site.uuid).toBe('site-uuid-1');
    expect(back.executor).toEqual({ via: 'session', email: 'admin@example.com' });
  });

  it('ほかの JSON は読み込まない', () => {
    expect(() => parseBackup('{"a":1}')).toThrow();
    expect(() => parseBackup('not json')).toThrow();
  });

  it('結果と行数が同じなら同じとみなす', () => {
    const rows = compareRuns(
      [{ id: 1, name: 'a' }, { id: 2, name: 'b' }],
      new Map([[1, { status: 'completed', rowCount: 3 }], [2, { status: 'completed', rowCount: 3 }]]),
      new Map([[1, { status: 'completed', rowCount: 3 }], [2, { status: 'failed', rowCount: 0 }]]),
    );
    expect(rows.map((r) => r.same)).toEqual([true, false]);
  });
});
