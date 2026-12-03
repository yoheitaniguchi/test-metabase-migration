// サイトにつなぐ（#28。safety-measures.md の S15、F-6）
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Metabase } from '../src/api/metabase';
import { connectSite } from '../src/app/connect';
import type { Site } from '../src/relay/sites';

const site: Site = { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' };
const user = { id: 1, email: 'admin@example.com', common_name: '検証 管理者', is_superuser: true };

// ログインのあとに使う口だけを持つ、偽の Metabase
const fakeMb = (over: Partial<Record<'currentUser' | 'version' | 'siteUuid', () => Promise<unknown>>> = {}) => {
  const mb = {
    currentUser: async () => user,
    version: async () => 'v0.48.5',
    siteUuid: async () => 'site-uuid-1',
    logout: vi.fn(async () => {}),
    ...over,
  };
  vi.spyOn(Metabase, 'login').mockResolvedValue(mb as unknown as Metabase);
  return mb;
};

afterEach(() => vi.restoreAllMocks());

describe('サイトにつなぐ', () => {
  it('つないだ人・版・site-uuid を取り、前の記録と突き合わせる（F-6）', async () => {
    fakeMb();
    const r = await connectSite(site, { via: 'session', email: ' admin@example.com ', password: 'p' }, [
      { name: 'test-site-2', uuid: 'site-uuid-1', url: 'http://localhost:3001' },
    ]);
    expect(Metabase.login).toHaveBeenCalledWith('http://localhost:3000', '/site/test-site-1', 'admin@example.com', 'p');
    expect(r.conn).toMatchObject({ site, via: 'session', version: 'v0.48.5', siteUuid: 'site-uuid-1' });
    expect(r.conn.check.stops[0]).toContain('前の記録ではサイト「test-site-2」でした');
  });

  it('site-uuid が取れなくても、つなぐことはできる（注意を出す）', async () => {
    fakeMb({ siteUuid: async () => Promise.reject(new Error('x')) });
    const r = await connectSite(site, { via: 'session', email: 'admin@example.com', password: 'p' }, []);
    expect(r.conn.siteUuid).toBe('');
    expect(r.conn.check.notes[0]).toContain('site-uuid が取れませんでした');
  });

  it('つないだあとの読み込みに失敗したら、そのセッションを閉じる（S15）', async () => {
    const a = fakeMb({ currentUser: async () => Promise.reject(new Error('読めない')) });
    await expect(connectSite(site, { via: 'session', email: 'admin@example.com', password: 'p' }, [])).rejects.toThrow('読めない');
    expect(a.logout).toHaveBeenCalledTimes(1);
    const b = fakeMb({ version: async () => Promise.reject(new Error('版が読めない')) });
    await expect(connectSite(site, { via: 'session', email: 'admin@example.com', password: 'p' }, [])).rejects.toThrow('版が読めない');
    expect(b.logout).toHaveBeenCalledTimes(1);
  });
});
