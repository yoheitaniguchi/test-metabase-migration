// サイト定義（sites.json）と、中継の宛先の振り分け（K-1、2-1）。
// 画面からは /site/<サイト名>/... を呼び、開発サーバーがそのサイトの Metabase へ中継する。
// 定義にない宛先へは中継しない。ここは純粋関数だけにし、開発サーバー（relay/plugin.ts）と画面の両方から使う

export type Environment = '検証' | '本番';

export interface Site {
  name: string; // サイトの名前（画面に出す。中継の path に使う）
  environment: Environment; // 環境区分（F-6。画面に常に出す）
  url: string; // Metabase の URL（末尾の / は除く）
}

export const ENVIRONMENTS: readonly Environment[] = ['検証', '本番'];

// 画面がサイトの一覧を受け取る先（開発サーバーが返す）
export const SITES_PATH = '/relay/sites';
// サイトごとの中継の入口
export const SITE_PREFIX = '/site/';

// 画面から呼ぶ先（Metabase の base）。例：/site/test-site-1
export const siteBase = (name: string) => `${SITE_PREFIX}${encodeURIComponent(name)}`;

export class SitesError extends Error {
  constructor(readonly problems: string[]) {
    super(`サイト定義に直すところがあります：${problems.join(' / ')}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// サイト定義の中身を確かめて、使う形にする。直すところがあれば、全部まとめて SitesError で知らせる
export function parseSites(json: unknown): Site[] {
  const problems: string[] = [];
  const list = isObject(json) ? json['sites'] : undefined;
  if (!Array.isArray(list)) throw new SitesError(['"sites" に、サイトの配列を書いてください']);
  const out: Site[] = [];
  const seen = new Set<string>(); // 名前の重なり（ほかの項目に直すところがあっても見る）
  list.forEach((s, i) => {
    const at = `${i + 1} 番目のサイト`;
    if (!isObject(s)) {
      problems.push(`${at}が { "name", "environment", "url" } の形ではありません`);
      return;
    }
    const name = typeof s['name'] === 'string' ? s['name'].trim() : '';
    const environment = s['environment'];
    const raw = typeof s['url'] === 'string' ? s['url'].trim() : '';
    const where = name ? `「${name}」` : at;
    if (!name) problems.push(`${at}に名前（name）がありません`);
    else if (name === '.' || name === '..') problems.push(`${where}は名前に使えません（. と .. は使えない）`);
    else if (/[/\\?#%]/.test(name)) problems.push(`${where}の名前に使えない文字（/ \\ ? # %）があります`);
    if (!ENVIRONMENTS.includes(environment as Environment))
      problems.push(`${where}の環境区分（environment）は「${ENVIRONMENTS.join('」か「')}」にしてください`);
    let url = '';
    try {
      const u = new URL(raw);
      const bad: string[] = [];
      if (u.protocol !== 'http:' && u.protocol !== 'https:') bad.push(`${where}の URL は http か https にしてください`);
      if (u.username || u.password) bad.push(`${where}の URL に、ユーザー名やパスワードを書かないでください`);
      // 空の ? や # も入力の誤りとして知らせる（URL として読むと消えるため、元の文字で見る）
      if (raw.includes('?') || raw.includes('#')) bad.push(`${where}の URL に、? や # を書かないでください`);
      problems.push(...bad);
      if (bad.length === 0) url = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    } catch {
      problems.push(`${where}の URL（url）が正しくありません`);
    }
    if (name && seen.has(name)) problems.push(`「${name}」が 2 回あります`);
    if (name) seen.add(name);
    if (name && url && ENVIRONMENTS.includes(environment as Environment)) out.push({ name, environment: environment as Environment, url });
  });
  if (problems.length > 0) throw new SitesError(problems);
  if (out.length === 0) throw new SitesError(['サイトが 1 つもありません']);
  return out;
}

export type Route = { ok: true; site: Site; path: string } | { ok: false; status: 400 | 404; error: string };

// /site/<サイト名>/<Metabase の path> を、中継する先に振り分ける。定義にないサイトは中継しない
export function routeOf(sites: Site[], requestUrl: string): Route | null {
  if (!requestUrl.startsWith(SITE_PREFIX)) return null;
  const rest = requestUrl.slice(SITE_PREFIX.length);
  const cut = rest.search(/[/?]/);
  const encoded = cut < 0 ? rest : rest.slice(0, cut);
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    return { ok: false, status: 400, error: 'サイトの名前が正しくありません' };
  }
  const site = sites.find((s) => s.name === name);
  if (!site) return { ok: false, status: 404, error: `「${name}」はサイト定義にないので、中継しません` };
  const tail = cut < 0 ? '' : rest.slice(cut);
  const path = tail.startsWith('/') ? tail : `/${tail}`;
  // サイトの URL にパスがあるとき、.. などでその外へ抜けないようにする（\ と、符号化を戻すと . か .. になる区切りは断る）
  const q = path.indexOf('?');
  const pathname = q < 0 ? path : path.slice(0, q);
  if (pathname.includes('\\') || /%5c/i.test(pathname)) return { ok: false, status: 400, error: '宛先のパスに \\ は使えません' };
  for (const seg of pathname.split('/')) {
    let d: string;
    try {
      d = decodeURIComponent(seg);
    } catch {
      return { ok: false, status: 400, error: '宛先のパスが正しくありません' };
    }
    if (d === '.' || d === '..') return { ok: false, status: 400, error: '宛先のパスに . や .. は使えません' };
  }
  return { ok: true, site, path };
}

// 中継する先が、サイトの URL（同じ origin で、パスがその下）に収まっているか。振り分けのあとにもう一度確かめる
export function withinSite(site: Site, target: URL): boolean {
  const base = new URL(site.url);
  if (target.origin !== base.origin) return false;
  const prefix = base.pathname.replace(/\/+$/, '');
  return prefix === '' || target.pathname === prefix || target.pathname.startsWith(`${prefix}/`);
}

// 中継する先の URL。サイトの URL の後ろにつなぐだけにする（URL として解決しないので、別のホストには向かない）
export const targetUrl = (site: Site, path: string) => `${site.url}${path}`;
