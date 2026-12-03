// サイトにつなぐ（#28）。開発サーバーの中継（/site/<サイト名>）を通してログインし、つないだ人・版・site-uuid を取る。
// セッションは返す Metabase のメモリ上だけで持つ（K-3）。つないだあとの読み込みに失敗したら、そのセッションは閉じる（S15）

import { Metabase } from '../api/metabase';
import { checkSiteIdentity } from '../core/guards';
import type { SiteInfo } from '../core/backup';
import { siteBase, SITES_PATH, type Site } from '../relay/sites';
import type { Connection } from './session';

export type Credentials = { via: 'session'; email: string; password: string } | { via: 'api-key'; key: string };

// 開発サーバーからサイトの一覧を受け取る
export async function fetchSites(): Promise<{ sites: Site[]; problem: string | null }> {
  const r = await fetch(SITES_PATH, { credentials: 'omit' });
  if (!r.ok) throw new Error(`サイトの一覧を受け取れませんでした（${r.status}）。開発サーバー（npm run dev）で開いているか確かめてください`);
  return (await r.json()) as { sites: Site[]; problem: string | null };
}

// known は、前の記録にあるサイト（site-uuid の突き合わせに使う。F-6）
export async function connectSite(site: Site, cred: Credentials, known: SiteInfo[]): Promise<{ mb: Metabase; conn: Connection }> {
  const base = siteBase(site.name);
  const mb =
    cred.via === 'session'
      ? await Metabase.login(site.url, base, cred.email.trim(), cred.password)
      : new Metabase(site.url, { kind: 'api-key', key: cred.key.trim() }, base);
  try {
    const [user, version, siteUuid] = await Promise.all([mb.currentUser(), mb.version(), mb.siteUuid().catch(() => '')]);
    const check = checkSiteIdentity({ name: site.name, uuid: siteUuid || null, url: site.url }, known);
    return { mb, conn: { site, via: cred.via, user, version, siteUuid, check } };
  } catch (e) {
    await mb.logout().catch(() => {});
    throw e;
  }
}
