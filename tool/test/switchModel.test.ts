// 付け替えの画面の決まり（#29。safety-measures.md の S1・S2・S3・S11・S12・S16・S17・S18、F-6、R1、Q5）
import { describe, expect, it } from 'vitest';
import { makeBackup, parseBackup, withRollback, type Backup, type SiteInfo } from '../src/core/backup';
import type { CardBody } from '../src/core/plan';
import { sitePlanOf, type SitePlan } from '../src/core/sitePlan';
import type { Database } from '../src/core/types';
import type { Site } from '../src/relay/sites';
import {
  changeRows,
  choosableDbs,
  currentSite,
  fileName,
  liveSiteStop,
  mergeRecords,
  newRow,
  pairTableOf,
  parsePairTable,
  planTotal,
  rollbackBlock,
  rollbackNotes,
  rowProblems,
  runBlock,
  saveBlock,
  siteConfirmed,
} from '../src/app/switchModel';

const site: Site = { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' };
const prod: Site = { name: 'test-site-2', environment: '本番', url: 'http://localhost:3001' };
const info: SiteInfo = currentSite(site, 'site-uuid-1');
const executor = { via: 'session' as const, email: 'admin@example.com' };

const dbs: Database[] = [
  { id: 2, name: 'old-a', engine: 'postgres' },
  { id: 3, name: 'old-b', engine: 'postgres' },
  { id: 5, name: 'new-a', engine: 'postgres' },
  { id: 6, name: 'new-b', engine: 'postgres' },
  { id: 13371337, name: 'Internal Metabase Database', engine: 'h2', is_audit: true },
];

const body = (db: number) => ({ database_id: db, dataset_query: { database: db, type: 'query', query: {} } }) as unknown as CardBody;
const sitePlan = (cards = 1): SitePlan =>
  sitePlanOf({
    oldDb: { id: 2, name: 'old-a' },
    newDb: { id: 5, name: 'new-a' },
    plan: {
      cards: Array.from({ length: cards }, (_, i) => ({ card: { id: 10 + i, name: `Q${10 + i}` }, before: body(2), after: body(5), status: 'ready', reasons: [] }) as never),
      dashboards: [],
      meta: [],
      permissions: [],
    },
  });
const executed = (b: Backup): Backup =>
  parseBackup(JSON.stringify({ ...b, results: { items: [{ kind: '質問', id: 10, name: 'Q10', ok: true }], runs: [], finishedAt: '2026-12-03T01:00:05.000Z' } }));

describe('組の選び方（R1・S16）', () => {
  it('監査用のデータソースは候補に出さない', () => {
    expect(choosableDbs(dbs).map((d) => d.id)).toEqual([2, 3, 5, 6]);
  });

  it('旧と新がそろい、食い違いがなければ進める。組は複数選べ、計画に入れない組も持てる', () => {
    expect(rowProblems([newRow({ oldId: 2, newId: 5 }), newRow({ oldId: 3, newId: 6, include: false })], dbs)).toEqual([]);
  });

  it('片方だけの行・候補にないデータソース・旧と新が同じ・多重割り当て・入れる組がないときは止める', () => {
    expect(rowProblems([newRow({ oldId: 2 })], dbs)[0]).toContain('1 行目：旧と新の両方を選んでください');
    expect(rowProblems([newRow({ oldId: 2, newId: 13371337 })], dbs)[0]).toContain('データソース 13371337 は、このサイトの候補にありません');
    expect(rowProblems([newRow({ oldId: 2, newId: 2 })], dbs)).toContain('旧と新が同じデータソース 「old-a」（2） です');
    expect(rowProblems([newRow({ oldId: 2, newId: 5 }), newRow({ oldId: 3, newId: 5 })], dbs).join()).toContain('1 つの新には 1 つの旧だけ');
    // 計画に入れない組は、多重割り当てに数えない
    expect(rowProblems([newRow({ oldId: 2, newId: 5 }), newRow({ oldId: 3, newId: 5, include: false })], dbs)).toEqual([]);
    expect(rowProblems([newRow({ oldId: 2, newId: 5, include: false })], dbs)).toEqual(['計画に入れる組がありません']);
    expect(rowProblems([], dbs)).toEqual(['組を足してください']);
  });
});

describe('前の段を変えたら後ろの段を消す（S9）', () => {
  const ov = { tables: { '20': 50 }, fields: {}, schemaRename: { from: 'public', to: 'sales' } };
  const a = newRow({ oldId: 2, newId: 5, overrides: ov });
  const b = newRow({ oldId: 3, newId: 6 });
  const reads = { [a.key]: 'A', [b.key]: 'B' };
  const ex = { [a.key]: new Set([1]), [b.key]: new Set([2]) };

  it('旧か新を選び直した組は、読み出し・手で決めた対応・外した質問を消す。ほかの組は残す', () => {
    const c = changeRows([a, b], [{ ...a, newId: 6 }, b], reads, ex);
    expect(c.rows[0]!.overrides).toEqual({ tables: {}, fields: {}, schemaRename: null });
    expect(c.reads).toEqual({ [b.key]: 'B' });
    expect(Object.keys(c.excluded)).toEqual([b.key]);
    // 選び直してから元に戻しても、前の読み出しは使わない
    const back = changeRows(c.rows, [{ ...c.rows[0]!, newId: 5 }, b], c.reads, c.excluded);
    expect(back.reads[a.key]).toBeUndefined();
  });

  it('手で決めた対応を変えたら、外した質問だけを消す。読み出しは残す', () => {
    const c = changeRows([a, b], [{ ...a, overrides: { ...ov, schemaRename: null } }, b], reads, ex);
    expect(c.rows[0]!.overrides.schemaRename).toBeNull();
    expect(c.reads).toEqual(reads);
    expect(Object.keys(c.excluded)).toEqual([b.key]);
  });

  it('計画に入れるかだけを変えたら何も消さない。消した行のものは消す', () => {
    expect(changeRows([a, b], [{ ...a, include: false }, b], reads, ex)).toMatchObject({ reads, excluded: ex });
    const c = changeRows([a, b], [b], reads, ex);
    expect(c.reads).toEqual({ [b.key]: 'B' });
    expect(Object.keys(c.excluded)).toEqual([b.key]);
  });
});

describe('DB の対応表（Q5・F-6）', () => {
  const rows = [
    newRow({ oldId: 2, newId: 5, overrides: { tables: { '20': 50 }, fields: { '200': null }, schemaRename: null } }),
    newRow({ oldId: 3, newId: 6, include: false }),
    newRow({ oldId: 3 }), // 片方だけの行は保存しない
  ];

  it('保存して読み込むと、組・計画に入れるか・手で決めた対応が戻る', () => {
    const file = pairTableOf(site, rows, dbs, new Date(0));
    expect(file.site).toBe('test-site-1');
    expect(file.pairs).toHaveLength(2);
    const back = parsePairTable(JSON.stringify(file), site, dbs);
    expect(back.map((r) => [r.oldId, r.newId, r.include])).toEqual([
      [2, 5, true],
      [3, 6, false],
    ]);
    expect(back[0]!.overrides).toEqual({ tables: { '20': 50 }, fields: { '200': null }, schemaRename: null });
    expect(back[0]!.key).not.toBe(rows[0]!.key); // 読み込んだ行は新しい行（前の読み出しを使わない。S9）
  });

  it('別のサイトの対応表は読み込まない', () => {
    const file = pairTableOf(site, rows, dbs, new Date(0));
    expect(() => parsePairTable(JSON.stringify(file), prod, dbs)).toThrow('サイト「test-site-1」のものです。いまつないでいるのはサイト「test-site-2」');
  });

  it('ID がない・ID と名前が合わない（別のサイトの恐れ）・形が違うものは読み込まない', () => {
    const file = pairTableOf(site, rows, dbs, new Date(0));
    const renamed = dbs.map((d) => (d.id === 5 ? { ...d, name: 'other' } : d));
    expect(() => parsePairTable(JSON.stringify(file), site, renamed)).toThrow('対応表では「new-a」、このサイトでは「other」です');
    expect(() => parsePairTable(JSON.stringify(file), site, dbs.filter((d) => d.id !== 6))).toThrow('「new-b」（6）は、このサイトにありません');
    expect(() => parsePairTable('{', site, dbs)).toThrow('JSON として読めません');
    expect(() => parsePairTable(JSON.stringify({ kind: 'x' }), site, dbs)).toThrow('「DB の対応表」ではありません');
    expect(() => parsePairTable(JSON.stringify({ ...file, version: 2 }), site, dbs)).toThrow('version 2');
    expect(() => parsePairTable(JSON.stringify({ ...file, pairs: [] }), site, dbs)).toThrow('組がありません');
    expect(() => parsePairTable(JSON.stringify({ ...file, pairs: [{ ...file.pairs[0], overrides: { tables: 1 } }] }), site, dbs)).toThrow('手で決めた対応');
  });
});

describe('書き込む先のサイトの確かめ（F-6）', () => {
  it('サイト名をそのまま打ったときだけ確かめたことにする', () => {
    expect(siteConfirmed(site, 'test-site-1')).toBe(true);
    expect(siteConfirmed(site, ' test-site-1 ')).toBe(true);
    expect(siteConfirmed(site, 'test-site-2')).toBe(false);
    expect(siteConfirmed(site, '')).toBe(false);
  });

  it('書き込む直前の site-uuid が、つないだときと違えば止める', () => {
    expect(liveSiteStop(site, 'site-uuid-1', 'site-uuid-1')).toBeNull();
    expect(liveSiteStop(site, 'site-uuid-1', 'site-uuid-2')).toContain('つないだときと違います');
    expect(liveSiteStop(site, 'site-uuid-1', '')).toContain('site-uuid-1 → 取れず');
    expect(liveSiteStop(site, '', '')).toBeNull();
    expect(liveSiteStop(site, '', 'site-uuid-1')).toContain('取れず → site-uuid-1');
  });

  it('保存するファイルの名前にサイト名を入れる', () => {
    expect(fileName('before', site, '20261203-0900')).toBe('before-switch-test-site-1-20261203-0900.json');
    expect(fileName('pairs', prod, 'x')).toBe('db-pairs-test-site-2-x.json');
  });
});

describe('実行へ進めるか（S1・S2・S3・S10・S17）', () => {
  const ok = { saved: true, siteTyped: 'test-site-1', confirm: '実行' };

  it('記録を保存し、サイト名と「実行」を打ったら実行できる', () => {
    expect(saveBlock(sitePlan(), info, [])).toBeNull();
    expect(runBlock(sitePlan(), site, info, [], ok)).toBeNull();
  });

  it('記録を保存していない・サイト名が違う・「実行」と打っていないときは実行できない', () => {
    expect(runBlock(sitePlan(), site, info, [], { ...ok, saved: false })).toContain('書き換える前の記録を保存してください');
    // 画面の手順の順に案内する（サイト名 → 記録の保存 → 「実行」）
    expect(runBlock(sitePlan(), site, info, [], { saved: false, siteTyped: '', confirm: '' })).toContain('サイト名「test-site-1」を打ってください');
    expect(runBlock(sitePlan(), site, info, [], { ...ok, siteTyped: 'test-site-2' })).toContain('サイト名「test-site-1」を打ってください');
    expect(runBlock(sitePlan(), site, info, [], { ...ok, confirm: 'じっこう' })).toContain('「実行」と打ってください');
  });

  it('書き換えるものが 0 件・止める理由がある計画は、記録の保存もできない', () => {
    expect(planTotal(sitePlan(0))).toBe(0);
    expect(planTotal(sitePlan(2))).toBe(2);
    expect(saveBlock(sitePlan(0), info, [])).toBe('書き換えるものがありません');
    expect(saveBlock({ ...sitePlan(), stops: ['組をまたぐ多重割り当て'] }, info, [])).toContain('この計画は実行できません：組をまたぐ多重割り当て');
    expect(runBlock(sitePlan(0), site, info, [], ok)).toBe('書き換えるものがありません');
  });

  it('同じ計画を同じサイトで実行した記録があれば、保存も実行もできない。元に戻し終えた記録なら止めない', () => {
    const done = executed(makeBackup(sitePlan(), info, executor, new Date(0)));
    expect(saveBlock(sitePlan(), info, [done])).toContain('実行済みです');
    expect(runBlock(sitePlan(), site, info, [done], ok)).toContain('実行済みです');
    const back = withRollback(done, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: true }], runs: [] });
    expect(saveBlock(sitePlan(), info, [back])).toBeNull();
  });
});

describe('元に戻せるか（S11・S12・S18）', () => {
  const rec = executed(makeBackup(sitePlan(), info, executor, new Date(0)));
  const ok = { siteTyped: 'test-site-1', confirm: '元に戻す' };

  it('同じサイトで、サイト名と「元に戻す」を打てば戻せる', () => {
    expect(rollbackBlock(rec, site, info, ok)).toBeNull();
    expect(rollbackBlock(rec, site, info, { ...ok, confirm: '' })).toContain('「元に戻す」と打ってください');
    expect(rollbackBlock(rec, site, info, { ...ok, siteTyped: '' })).toContain('サイト名「test-site-1」を打ってください');
  });

  it('別のサイトの記録・site-uuid が取れないサイトでは戻さない', () => {
    expect(rollbackBlock(rec, prod, currentSite(prod, 'site-uuid-2'), { ...ok, siteTyped: 'test-site-2' })).toContain('元に戻しません');
    expect(rollbackBlock(rec, site, currentSite(site, ''), ok)).toContain('site-uuid が取れない');
  });

  it('結果のない記録ではセグメント・メトリックを手で外すよう知らせ、元に戻したことのある記録はそう知らせる', () => {
    const before = makeBackup(sitePlan(), info, executor, new Date(0));
    expect(rollbackNotes(before)[0]!.text).toContain('外せないので');
    expect(rollbackNotes(rec)).toEqual([]);
    const created = parseBackup(JSON.stringify({ ...rec, results: { ...rec.results, created: [{ kind: 'segment', id: 7, name: 's' }] } }));
    expect(rollbackNotes(created)[0]!.text).toContain('セグメント・メトリック 1 件も外します');
    const back = withRollback(rec, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: false, error: 'x' }], runs: [], finishedAt: 'T' });
    expect(rollbackNotes(back).at(-1)!.text).toContain('T に元に戻しています（途中で止めたか、失敗がありました）');
    const v1 = parseBackup(
      JSON.stringify({ kind: 'metabase-source-switch-backup', version: 1, createdAt: 'T', metabaseUrl: site.url, oldDb: { id: 2, name: 'a' }, newDb: { id: 5, name: 'b' }, cards: [], dashboards: [], meta: [], permissions: [], results: { items: [], runs: [] } }),
    );
    expect(rollbackNotes(v1).map((n) => n.text)).toContain('前の形（version 1）の記録です。サイトは URL で確かめます。');
  });
});

describe('前の記録をまとめる', () => {
  it('同じ記録は 1 つにし、先へ進んだもの（元に戻した > 実行した > 実行の前）を残す', () => {
    const before = makeBackup(sitePlan(), info, executor, new Date(0));
    const done = executed(before);
    const back = withRollback(done, { items: [], runs: [] });
    expect(mergeRecords([before], [done])).toEqual([done]);
    expect(mergeRecords([done], [before])).toEqual([done]);
    expect(mergeRecords([done], [back])).toEqual([back]);
    const other = makeBackup(sitePlan(2), info, executor, new Date(1));
    expect(mergeRecords([done], [other])).toHaveLength(2);
  });

  it('元に戻し終えた記録は、失敗・途中で止めた元に戻すの記録で置き換えない（S3 で止め続けないように）', () => {
    const done = executed(makeBackup(sitePlan(), info, executor, new Date(0)));
    const failed = withRollback(done, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: false, error: 'x' }], runs: [] });
    const full = withRollback(done, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: true }], runs: [] });
    expect(mergeRecords([full], [failed])).toEqual([full]);
    expect(mergeRecords([failed], [full])).toEqual([full]);
    expect(saveBlock(sitePlan(), info, mergeRecords([full], [failed]))).toBeNull();
  });

  it('書き換える前の記録から元に戻した記録で置き換えても、実行の結果は残す（S3 で止め続ける）', () => {
    const before = makeBackup(sitePlan(), info, executor, new Date(0));
    const done = executed(before);
    const failedFromBefore = withRollback(before, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: false, error: 'x' }], runs: [] });
    const merged = mergeRecords([done], [failedFromBefore]);
    expect(merged[0]!.results).toEqual(done.results);
    expect(merged[0]!.rollback).toEqual(failedFromBefore.rollback);
    expect(saveBlock(sitePlan(), info, merged)).toContain('実行済みです');
    // 戻し終えれば、作り直した計画を実行できる
    const fullFromBefore = withRollback(before, { items: [{ kind: '質問', id: 10, name: 'Q10', ok: true }], runs: [] });
    expect(saveBlock(sitePlan(), info, mergeRecords(merged, [fullFromBefore]))).toBeNull();
  });

  it('サイトは芯と同じ見分け方で比べる（URL の末尾の / や中継の違いでは別の記録にしない）', () => {
    const done = executed(makeBackup(sitePlan(), info, executor, new Date(0)));
    const moved = { ...done, site: { ...done.site, url: 'http://localhost:3000/' } };
    const full = withRollback(moved, { items: [], runs: [] });
    expect(mergeRecords([done], [full])).toEqual([full]);
    expect(currentSite({ ...site, url: 'http://localhost:3000/' }, 'u').url).toBe('http://localhost:3000');
  });
});
