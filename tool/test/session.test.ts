// 画面の状態の決まり（#28。safety-measures.md の S4・S5・S6・S13・S19、Q4、R5、F-6）
import { describe, expect, it } from 'vitest';
import { canWork, guardUnload, idleWork, leaveBlock, navLocked, reviewConnection, type Connection } from '../src/app/session';

const conn = (over: Partial<Connection> = {}): Connection => ({
  site: { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' },
  via: 'session',
  user: { email: 'admin@example.com', common_name: '検証 管理者', is_superuser: true },
  version: 'v0.48.5',
  siteUuid: 'site-uuid-1',
  check: { stops: [], notes: [] },
  ...over,
});

describe('作業の状態', () => {
  it('何もしていなければ、移動・切り替え・閉じるのを止めない', () => {
    expect(navLocked(idleWork)).toBe(false);
    expect(guardUnload(idleWork)).toBe(false);
    expect(leaveBlock(idleWork)).toBeNull();
  });

  it('実行中・元に戻している最中・読み込み中は、ほかの画面へ移れない（S4）', () => {
    expect(navLocked({ ...idleWork, running: '実行' })).toBe(true);
    expect(navLocked({ ...idleWork, running: '元に戻す' })).toBe(true);
    expect(navLocked({ ...idleWork, busy: '旧データソースの読み込み' })).toBe(true);
    expect(navLocked({ ...idleWork, unsaved: true })).toBe(false);
  });

  it('実行中や未保存の実行記録があるときは、閉じる前に確かめる（S5）', () => {
    expect(guardUnload({ ...idleWork, running: '実行' })).toBe(true);
    expect(guardUnload({ ...idleWork, running: '元に戻す' })).toBe(true);
    expect(guardUnload({ ...idleWork, unsaved: true })).toBe(true);
    expect(guardUnload({ ...idleWork, busy: '読み込み' })).toBe(false);
  });

  it('実行中・読み込み中・未保存の実行記録があるときは、サイトの切り替えとログアウトを止める（Q4・S6）', () => {
    expect(leaveBlock({ ...idleWork, running: '実行' })).toContain('実行の最中です');
    expect(leaveBlock({ ...idleWork, running: '元に戻す' })).toContain('元に戻すの最中です');
    expect(leaveBlock({ ...idleWork, busy: '読み込み' })).toContain('読み込みの最中です');
    expect(leaveBlock({ ...idleWork, unsaved: true })).toContain('実行記録をまだ保存していません');
    expect(leaveBlock({ ...idleWork, unsaved: true })).toContain('サイトの切り替えやログアウトをしてください');
  });
});

describe('つないだ先の確かめ', () => {
  it('管理者で、確かめた版で、取り違えがなければ作業できる', () => {
    expect(reviewConnection(conn())).toEqual({ stops: [], warnings: [] });
    expect(canWork(conn())).toBe(true);
    expect(canWork(null)).toBe(false);
  });

  it('管理者でなければ作業へ進めない（S13）', () => {
    const c = conn({ user: { email: 'user@example.com', is_superuser: false } });
    expect(reviewConnection(c).stops).toEqual(['管理者ではありません。管理者グループのアカウントでつないでください']);
    expect(canWork(c)).toBe(false);
  });

  it('確かめた版と違えば注意を出す（S19）。進むことはできる', () => {
    const r = reviewConnection(conn({ version: 'v0.50.1' }));
    expect(r.stops).toEqual([]);
    expect(r.warnings[0]).toContain('この Metabase の版は v0.50.1 です');
    expect(reviewConnection(conn({ version: '' })).warnings[0]).toContain('この Metabase の版が分かりません。');
  });

  it('API キーでつないだら、未検証で、実行者がキーになると知らせる（R5）', () => {
    const r = reviewConnection(conn({ via: 'api-key' }));
    expect(r.warnings[0]).toContain('未検証');
    expect(r.warnings[0]).toContain('実行者はキーになり');
  });

  it('サイトの取り違え（F-6）は作業へ進めない。site-uuid が取れないときは注意だけ', () => {
    const stop = conn({ check: { stops: ['サイト定義の URL が入れ違っていないか確かめてください'], notes: [] } });
    expect(canWork(stop)).toBe(false);
    const note = conn({ siteUuid: '', check: { stops: [], notes: ['site-uuid が取れませんでした'] } });
    expect(reviewConnection(note)).toEqual({ stops: [], warnings: ['site-uuid が取れませんでした'] });
  });
});
