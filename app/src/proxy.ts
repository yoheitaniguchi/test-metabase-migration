// 開発サーバーの中継（vite.config.ts）。環境変数を付けて起動したときだけ使う。
// v0.48 などの Metabase は、ほかの場所（localhost の画面）からの呼び出しを許していないので、
// 画面と同じ場所（localhost:5173）の path に送り、開発サーバーが Metabase へ中継する。

declare const __METABASE_PROXY_TARGET__: string;
declare const __OLD_METABASE_PROXY_TARGET__: string;
declare const __NEW_METABASE_PROXY_TARGET__: string;

export interface Proxy {
  path: string; // 画面から呼ぶ先
  target: string; // 中継の先（空なら中継しない）
  envName: string; // 起動するときの環境変数の名前
}

const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\/+$/, '') : '');

// データソースの付け替え
export const PROXY_PATH = '/metabase-proxy';
export const PROXY_TARGET: string = typeof __METABASE_PROXY_TARGET__ === 'string' ? clean(__METABASE_PROXY_TARGET__) : '';
export const SWITCH_PROXY: Proxy = { path: PROXY_PATH, target: PROXY_TARGET, envName: 'METABASE_URL' };

// 環境の移行（旧・新）
export const OLD_PROXY: Proxy = {
  path: '/metabase-old',
  target: typeof __OLD_METABASE_PROXY_TARGET__ === 'string' ? clean(__OLD_METABASE_PROXY_TARGET__) : '',
  envName: 'OLD_METABASE_URL',
};
export const NEW_PROXY: Proxy = {
  path: '/metabase-new',
  target: typeof __NEW_METABASE_PROXY_TARGET__ === 'string' ? clean(__NEW_METABASE_PROXY_TARGET__) : '',
  envName: 'NEW_METABASE_URL',
};
