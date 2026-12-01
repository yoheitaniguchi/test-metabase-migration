// 旧と新が同じ Metabase かを見分ける。次のどちらかなら同じとみなす（取り違えを防ぐため、広めに止める）
// - URL が同じ（大文字と小文字、localhost と 127.0.0.1、既定のポート、最後の / の違いは同じとみなす）
// - Metabase に固有の ID（site-uuid）が同じ。別の名前で同じ Metabase に届くときも見分けられる。
//   内部 DB をコピーして作った Metabase も同じ ID になるが、この画面で移す先としては使わないので止めてよい

export interface MetabaseIdentity {
  mb: { url: string };
  siteUuid?: string;
}

export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^127\.0\.0\.1$|^\[::1\]$/, 'localhost');
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/, '');
  }
}

export function sameMetabase(a: MetabaseIdentity, b: MetabaseIdentity): boolean {
  if (a.siteUuid && b.siteUuid && a.siteUuid === b.siteUuid) return true;
  return normalizeUrl(a.mb.url) === normalizeUrl(b.mb.url);
}
