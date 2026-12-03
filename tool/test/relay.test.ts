// サイト定義の確かめと、中継の宛先の振り分け（2-1）
import { describe, expect, it } from 'vitest';
import example from '../sites.example.json';
import { parseSites, routeOf, siteBase, SitesError, targetUrl } from '../src/relay/sites';

const sites = parseSites(example);

describe('サイト定義', () => {
  it('例のファイル（検証環境の 2 サイト）を読める', () => {
    expect(sites).toEqual([
      { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' },
      { name: 'test-site-2', environment: '検証', url: 'http://localhost:3001' },
    ]);
  });

  it('URL の末尾の / は除く。パスのある URL も使える', () => {
    expect(parseSites({ sites: [{ name: 'a', environment: '本番', url: 'https://mb.example.com/metabase/' }] })[0]!.url).toBe(
      'https://mb.example.com/metabase',
    );
  });

  it('直すところを全部まとめて知らせる', () => {
    const bad = {
      sites: [
        { name: 'a', environment: '検証', url: 'http://localhost:3000' },
        { name: 'a', environment: '検証', url: 'http://localhost:3001' },
        { name: 'b/c', environment: 'テスト', url: 'ftp://example.com' },
        { name: '', environment: '本番', url: 'not a url' },
        { name: 'd', environment: '本番', url: 'https://user:pass@example.com' },
        { name: 'e', environment: '本番', url: 'https://example.com/?x=1' },
        'f',
      ],
    };
    let e: unknown;
    try {
      parseSites(bad);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(SitesError);
    expect((e as SitesError).problems).toEqual([
      '「a」が 2 回あります',
      '「b/c」の名前に使えない文字（/ \\ ? # %）があります',
      '「b/c」の環境区分（environment）は「検証」か「本番」にしてください',
      '「b/c」の URL は http か https にしてください',
      '4 番目のサイトに名前（name）がありません',
      '4 番目のサイトの URL（url）が正しくありません',
      '「d」の URL に、ユーザー名やパスワードを書かないでください',
      '「e」の URL に、? や # のあとを書かないでください',
      '7 番目のサイトが { "name", "environment", "url" } の形ではありません',
    ]);
  });

  it('サイトの配列がない・空のときも止める', () => {
    expect(() => parseSites({})).toThrow('"sites"');
    expect(() => parseSites({ sites: [] })).toThrow('1 つもありません');
  });
});

describe('中継の宛先の振り分け', () => {
  it('/site/<サイト名>/ のあとを、そのサイトの Metabase へ中継する', () => {
    const r = routeOf(sites, '/site/test-site-2/api/user/current?x=1');
    expect(r).toEqual({ ok: true, site: sites[1], path: '/api/user/current?x=1' });
    if (r?.ok) expect(targetUrl(r.site, r.path)).toBe('http://localhost:3001/api/user/current?x=1');
  });

  it('画面から呼ぶ先は siteBase で作る。名前は符号化して戻す', () => {
    const jp = parseSites({ sites: [{ name: '大阪 サイト', environment: '本番', url: 'https://osaka.example.com' }] });
    expect(siteBase('大阪 サイト')).toBe('/site/%E5%A4%A7%E9%98%AA%20%E3%82%B5%E3%82%A4%E3%83%88');
    expect(routeOf(jp, `${siteBase('大阪 サイト')}/api/session`)).toMatchObject({ ok: true, path: '/api/session' });
    expect(routeOf(jp, siteBase('大阪 サイト'))).toMatchObject({ ok: true, path: '/' });
  });

  it('定義にないサイトには中継しない', () => {
    expect(routeOf(sites, '/site/other/api/session')).toEqual({ ok: false, status: 404, error: '「other」はサイト定義にないので、中継しません' });
    expect(routeOf(sites, '/site/%E0%A4%A/api')).toMatchObject({ ok: false, status: 400 });
  });

  it('宛先はサイトの URL につなぐだけで、別のホストには向かない', () => {
    const r = routeOf(sites, '/site/test-site-1//evil.example.com/api');
    expect(r?.ok && targetUrl(r.site, r.path)).toBe('http://localhost:3000//evil.example.com/api');
    expect(new URL(r?.ok ? targetUrl(r.site, r.path) : '').host).toBe('localhost:3000');
  });

  it('/site/ で始まらないものは扱わない（開発サーバーのほかの処理に回す）', () => {
    expect(routeOf(sites, '/src/main.tsx')).toBeNull();
    expect(routeOf(sites, '/sites')).toBeNull();
  });
});
