// 画面から「スクリプトとして保存」する決まり（#44）：保存できるまでの順番と、保存するスクリプトの中身
import { describe, expect, it } from 'vitest';
import { registerScript, registerScriptBlock, rollbackScript, rollbackScriptBlock, switchScript, switchScriptBlock } from '../src/app/scriptModel';
import { makeBackup } from '../src/core/backup';
import { buildSiteExecutionPlan } from '../src/core/execplan';
import { parseDefinitions, planRegistration } from '../src/core/register';
import { scriptPayload } from '../src/core/script';
import { sitePlanOf } from '../src/core/sitePlan';
import type { Site } from '../src/relay/sites';
import { NEW_DB, SITE, switchPlan } from './planFixture';

const site: Site = { name: 'test-site-1', environment: '本番', url: 'http://localhost:3000' };
const EXEC = { via: 'session' as const, email: 'admin@example.com' };
const AT = new Date('2026-12-03T00:00:00Z');
const sp = () => sitePlanOf({ oldDb: { id: 2, name: '旧' }, newDb: { id: NEW_DB, name: '新' }, plan: switchPlan() });
// スクリプトの中の PAYLOAD を取り出す
const payloadOf = (text: string) => JSON.parse(JSON.parse(/PAYLOAD = json\.loads\((".*")\)\n/.exec(text)![1]!) as string) as ReturnType<typeof scriptPayload>;

describe('付け替え', () => {
  it('サイト名 → 書き換える前の記録の保存、の順に案内する。「実行」と打つのは要らない', () => {
    const p = sp();
    expect(switchScriptBlock(p, site, SITE, [], { saved: true, siteTyped: 'x' })).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(switchScriptBlock(p, site, SITE, [], { saved: false, siteTyped: 'test-site-1' })).toBe('書き換える前の記録を保存してください');
    expect(switchScriptBlock(p, site, SITE, [], { saved: true, siteTyped: 'test-site-1' })).toBeNull();
  });

  it('同じ計画を実行した記録があれば保存できない（S3）', () => {
    const p = sp();
    const done = { ...makeBackup(p, SITE, EXEC, AT), results: { items: [{ kind: 'card' as const, id: 1, name: 'q', ok: true }], runs: [], total: 1, stopped: false } };
    expect(switchScriptBlock(p, site, SITE, [done], { saved: true, siteTyped: 'test-site-1' })).toContain('実行済み');
  });

  it('計画の指紋は書き換える前の記録と同じ。記録と環境区分を入れ、パスワードは入れない', () => {
    const p = sp();
    const backup = makeBackup(p, SITE, EXEC, AT);
    const s = switchScript(buildSiteExecutionPlan(p), site, SITE, backup, AT);
    expect(s.name).toBe('metabase-execute-test-site-1-20261203T000000.py');
    const pl = payloadOf(s.text);
    expect(pl).toMatchObject({ purpose: 'execute', planId: backup.planId, site: { ...SITE, environment: '本番' } });
    expect(pl.backup).toEqual(backup);
    expect(pl.before).toBeUndefined();
  });
});

describe('元に戻す', () => {
  it('別のサイトの記録、サイト名違いでは保存できない。「元に戻す」と打つのは要らない', () => {
    const b = makeBackup(sp(), SITE, EXEC, AT);
    expect(rollbackScriptBlock(b, site, { ...SITE, uuid: 'other' }, 'test-site-1')).toContain('別');
    expect(rollbackScriptBlock(b, site, SITE, '')).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(rollbackScriptBlock(b, site, SITE, 'test-site-1')).toBeNull();
  });

  it('前は記録にある書き換える前の実行結果。計画の指紋は記録と同じ', () => {
    const b = makeBackup(sp(), SITE, EXEC, AT);
    const run = { status: 'completed' as const, rowCount: 4 };
    const withRuns = { ...b, results: { items: [], runs: [{ id: 5, name: 'q', before: run, after: run, same: true }], total: 0, stopped: false } };
    const pl = payloadOf(rollbackScript(withRuns, site, SITE, AT).text);
    expect(pl).toMatchObject({ purpose: 'rollback', planId: b.planId, before: { '5': run } });
    expect(pl.backup).toEqual(withRuns);
  });
});

describe('データソースの登録', () => {
  const defs = parseDefinitions({
    kind: 'metabase-database-definitions',
    version: 1,
    site: 'test-site-1',
    databases: [{ name: 'A', engine: 'postgres', host: 'a', dbname: 'a', user: 'u', passwordEnv: 'A_PASS' }],
  });

  it('パスワードは入れずに保存できる。サイト名は要る', () => {
    const rp = planRegistration(defs, 'test-site-1', []);
    expect(registerScriptBlock(rp, site, '')).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(registerScriptBlock(rp, site, 'test-site-1')).toBeNull();
    const s = registerScript(rp, site, SITE, AT);
    expect(s.text).toContain('環境変数 A_PASS も設定する');
    expect(payloadOf(s.text).backup).toBeUndefined();
  });

  it('止める理由があるとき・登録するものがないときは保存できない', () => {
    expect(registerScriptBlock(planRegistration({ ...defs, site: 'test-site-2' }, 'test-site-1', []), site, 'test-site-1')).toContain('登録できません');
    const all = [{ id: 1, name: 'A', engine: 'postgres', details: { host: 'a', port: 5432, dbname: 'a' } }];
    expect(registerScriptBlock(planRegistration(defs, 'test-site-1', all), site, 'test-site-1')).toBe('登録するものがありません（全部登録済みです）');
  });
  it('権限を外すのにグループを読めていなければ保存しない（外さないスクリプトにしない。#80）', () => {
    const rp = planRegistration(defs, 'test-site-1', []);
    expect(registerScriptBlock(rp, site, 'test-site-1', { on: true, groups: null })).toContain('権限のグループの一覧を読めていない');
    expect(registerScriptBlock(rp, site, 'test-site-1', { on: false, groups: null })).toBeNull();
    const groups = [{ id: 2, name: 'Administrators' }, { id: 1, name: 'All Users' }];
    expect(registerScriptBlock(rp, site, 'test-site-1', { on: true, groups })).toBeNull();
    const steps = payloadOf(registerScript(rp, site, SITE, AT, groups).text).plan.steps.map((x: { key: string }) => x.key);
    expect(steps).toEqual(['database:A', 'permissions:graph:A', 'permissions:A']);
  });
});
