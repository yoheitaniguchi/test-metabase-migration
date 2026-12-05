// F-4 の画面（4-1c、#66）の決まり：送れるまでの順番、同じ変更の二重送信、スクリプトの中身、元に戻すの止め方、一覧の行
import { describe, expect, it } from 'vitest';
import { executeChanges, prepareChanges, rollbackChanges } from '../src/api/executor';
import {
  COLLECTION_ARCHIVE_NOTE,
  changeAdvice,
  changeFileName,
  changeRollbackBlock,
  changeRollbackNotes,
  changeRollbackScript,
  changeRollbackScriptBlock,
  changeRows,
  changeRunBlock,
  changeScript,
  changeScriptBlock,
  dashboardPartsNote,
  problemLines,
} from '../src/app/changeModel';
import type { ChangeRecord } from '../src/core/changePlan';
import { scriptPayload } from '../src/core/script';
import type { JsonObject } from '../src/core/types';
import type { Site } from '../src/relay/sites';
import { memApi } from './memApi';
import { opts, SITE } from './planFixture';

const site: Site = { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' };
const AT = new Date('2026-12-05T00:00:00Z');
const WHO = { via: 'session' as const, email: 'admin@example.com' };
const q = (sql: string): JsonObject => ({ database: 2, type: 'native', native: { query: sql } });
const api = () =>
  memApi({
    objects: new Map<string, JsonObject>([
      ['/api/card/10', { id: 10, name: '注文の数', archived: false, description: null, dataset_query: q('select 1') }],
      ['/api/card/11', { id: 11, name: '注文のモデル', archived: false }],
    ]),
  });
const recordOf = (a = api()) =>
  prepareChanges(
    a,
    [
      { op: 'update', kind: 'card', id: 10, name: '注文の数', body: { description: '直した' } },
      { op: 'archive', kind: 'card', id: 11, name: '注文のモデル' },
      { op: 'create', kind: 'card', name: '新しい質問', body: { name: '新しい質問', display: 'table', visualization_settings: {}, dataset_query: q('select 2') } },
    ],
    SITE.name,
    WHO,
    AT,
  );
const payloadOf = (text: string) => JSON.parse(JSON.parse(/PAYLOAD = json\.loads\((".*")\)\n/.exec(text)![1]!) as string) as ReturnType<typeof scriptPayload>;
const ok = { saved: true, siteTyped: 'test-site-1', confirm: '変更' };

describe('変更を送る', () => {
  it('記録の保存 → サイト名 → 「変更」の順に案内する', async () => {
    const r = await recordOf();
    expect(changeRunBlock(r, site, [], { ...ok, saved: false, siteTyped: 'x', confirm: '' })).toBe('変更の記録を保存してください（元に戻すときに使います）');
    expect(changeRunBlock(r, site, [], { ...ok, siteTyped: 'x', confirm: '' })).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(changeRunBlock(r, site, [], { ...ok, confirm: '実行' })).toBe('確認のため「変更」と打ってください');
    expect(changeRunBlock(r, site, [], ok)).toBeNull();
    // スクリプトは「変更」と打たなくてよい
    expect(changeScriptBlock(r, site, [], { saved: true, siteTyped: 'test-site-1' })).toBeNull();
    expect(changeScriptBlock(r, site, [], { saved: false, siteTyped: 'test-site-1' })).toContain('変更の記録を保存');
  });

  it('同じ変更を送った記録があれば、送れず、スクリプトにもできない。元に戻し終えていれば送れる（S3）', async () => {
    const a = api();
    const r = await recordOf(a);
    const done: ChangeRecord = { ...r, results: await executeChanges(a, r, opts) };
    expect(changeRunBlock(r, site, [done], ok)).toContain('送り済みです');
    expect(changeScriptBlock(r, site, [done], ok)).toContain('送り済みです');
    const back = await rollbackChanges(a, done, opts, SITE.name);
    expect(changeRunBlock(r, site, [{ ...done, rollback: back }], ok)).toBeNull();
  });

  it('スクリプトは、変更の記録と同じ指紋で、記録と環境区分を入れる', async () => {
    const r = await recordOf();
    const s = changeScript(r, site, SITE, [], AT);
    expect(s.name).toBe('metabase-change-test-site-1-20261205T000000.py');
    const p = payloadOf(s.text);
    expect(p).toMatchObject({ purpose: 'change', planId: r.planId, site: { ...SITE, environment: '検証' } });
    expect(p.backup).toEqual(r);
    expect(p.plan.steps.map((x) => x.request!.method)).toEqual(['PUT', 'PUT', 'POST']);
  });

  it('一覧の行：操作・種類・ID・変える項目・前と後', async () => {
    const rows = changeRows(await recordOf());
    expect(rows.map((r) => [r.op, r.kind, r.id, r.fields])).toEqual([
      ['変更', '質問・モデル', 10, ['description']],
      ['アーカイブ', '質問・モデル', 11, ['archived']],
      ['追加', '質問・モデル', null, ['name', 'display', 'visualization_settings', 'dataset_query']],
    ]);
    expect(rows[0]).toMatchObject({ before: { description: null }, after: { description: '直した' } });
    expect(rows[2]!.before).toBeNull();
  });

  it('保存するファイル名にサイト名を入れる', () => {
    expect(changeFileName('before', site, '20261205-0600')).toBe('before-change-test-site-1-20261205-0600.json');
    expect(changeFileName('result', site, 'x')).toBe('change-result-test-site-1-x.json');
    expect(changeFileName('rollback', site, 'x')).toBe('change-rollback-result-test-site-1-x.json');
  });
});

describe('変更を元に戻す', () => {
  it('別のサイトの記録・まだ送っていない記録では戻さず、サイト名 → 「元に戻す」の順に案内する（S12）', async () => {
    const a = api();
    const r = await recordOf(a);
    const i = { siteTyped: 'test-site-1', confirm: '元に戻す' };
    expect(changeRollbackBlock(r, site, SITE, i)).toContain('まだ送っていない');
    const done: ChangeRecord = { ...r, results: await executeChanges(a, r, opts) };
    expect(changeRollbackBlock(done, site, { ...SITE, uuid: 'other-uuid' }, i)).toContain('別の Metabase です');
    expect(changeRollbackBlock(done, site, SITE, { ...i, siteTyped: '' })).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(changeRollbackBlock(done, site, SITE, { ...i, confirm: '' })).toBe('確認のため「元に戻す」と打ってください');
    expect(changeRollbackBlock(done, site, SITE, i)).toBeNull();
    expect(changeRollbackScriptBlock(done, site, SITE, 'test-site-1')).toBeNull();
  });

  it('元に戻すスクリプトは、変更の記録と同じ指紋で、作ったものをアーカイブする計画になる', async () => {
    const a = api();
    const r = await recordOf(a);
    const done: ChangeRecord = { ...r, results: await executeChanges(a, r, opts) };
    const p = payloadOf(changeRollbackScript(done, site, SITE, AT).text);
    expect(p).toMatchObject({ purpose: 'change-rollback', planId: r.planId });
    expect(p.plan.steps.map((x) => [x.request!.method, x.request!.path[0]])).toEqual([
      ['PUT', `/api/card/${done.results!.created![0]!.id}`],
      ['PUT', '/api/card/11'],
      ['PUT', '/api/card/10'],
    ]);
  });

  it('途中で止めた・失敗した記録、元に戻したことがある記録には知らせを出す', async () => {
    const a = api();
    const r = await recordOf(a);
    const done: ChangeRecord = { ...r, results: await executeChanges(a, r, opts) };
    expect(changeRollbackNotes(done)).toEqual([]);
    expect(changeRollbackNotes({ ...done, results: { ...done.results!, stopped: true } })[0]).toContain('途中で止めたか');
    expect(changeRollbackNotes({ ...done, rollback: done.results! })[0]).toContain('一度元に戻しています');
  });
});

describe('止める理由の出し方', () => {
  it('見出しを除いて 1 行ずつにする。ほかの失敗はそのまま出す', () => {
    expect(problemLines(new Error('この出力からは送れません：質問の 1 件目：a／質問の 2 件目：b'))).toEqual(['質問の 1 件目：a', '質問の 2 件目：b']);
    expect(problemLines(new Error('この変更は送れません：変更が 1 件もありません'))).toEqual(['変更が 1 件もありません']);
    expect(problemLines(new Error('JSON として読めません'))).toEqual(['JSON として読めません']);
  });
});

describe('ダッシュボードの区画・タブの増減と、送ったあとの促し（4-1d）', () => {
  it('区画・タブを、作る（負の ID）・消す・変えるに数える。区画・タブを変えないときは出さない', () => {
    const before = { dashcards: [{ id: 1, row: 0 }, { id: 2, row: 0 }], tabs: [{ id: 5, name: 'A' }] };
    const after = { dashcards: [{ id: 1, row: 4 }, { id: -1, row: 0 }, { id: -2, row: 0 }], tabs: [{ id: 5, name: 'A' }, { id: -1, name: 'B' }] };
    expect(dashboardPartsNote(before, after)).toBe('区画：作る 2・消す 1・変える 1／タブ：作る 1・消す 0・変える 0');
    expect(dashboardPartsNote({ name: 'a' }, { name: 'b' })).toBeUndefined();
    // タブの並び替えも「変える」に数える
    const tabs = [{ id: 5, name: 'A' }, { id: 6, name: 'B' }];
    expect(dashboardPartsNote({ dashcards: [], tabs }, { dashcards: [], tabs: [tabs[1]!, tabs[0]!] })).toBe('区画：作る 0・消す 0・変える 0／タブ：作る 0・消す 0・変える 2');
  });

  it('失敗・途中で止めたときは、この画面の「変更を元に戻す」を強く促す。すべて送れたら促さない', async () => {
    const a = api();
    const r = await recordOf(a);
    const log = await executeChanges(a, r, opts);
    expect(changeAdvice(log)).toBeNull();
    const bad = changeAdvice({ ...log, items: [{ ...log.items[0]!, ok: false }] })!;
    expect(bad.level).toBe('strong');
    expect(bad.message).toContain('1 件の変更を送れませんでした');
    expect(bad.message).toContain('この画面の「変更を元に戻す」');
    expect(changeAdvice({ ...log, stopped: true })!.message).toContain('途中で止めた');
  });
});

describe('コレクションのアーカイブの知らせ（4-1e、PR #74 のレビュー）', () => {
  it('コレクションのアーカイブの行に、下と中も一緒にアーカイブされることを出す。質問のアーカイブには出さない', async () => {
    const a = memApi({
      objects: new Map<string, JsonObject>([
        ['/api/collection/40', { id: 40, name: '販売', archived: false }],
        ['/api/card/11', { id: 11, name: '注文のモデル', archived: false }],
      ]),
    });
    const r = await prepareChanges(
      a,
      [
        { op: 'archive', kind: 'collection', id: 40, name: '販売' },
        { op: 'archive', kind: 'card', id: 11, name: '注文のモデル' },
      ],
      SITE.name,
      WHO,
      AT,
    );
    const rows = changeRows(r);
    expect(rows[0]).toMatchObject({ op: 'アーカイブ', kind: 'コレクション', parts: COLLECTION_ARCHIVE_NOTE });
    expect(COLLECTION_ARCHIVE_NOTE).toContain('下のコレクションと、中の質問・ダッシュボードも一緒にアーカイブ');
    expect(rows[1]!.parts).toBeUndefined();
  });
});
