// 開発サーバーの中継（vite.config.ts）。METABASE_URL を付けて起動したときだけ使う。
// v0.48 などの Metabase は、ほかの場所（localhost の画面）からの呼び出しを許していないので、
// 画面と同じ場所（localhost:5173）の PROXY_PATH に送り、開発サーバーが Metabase へ中継する。

declare const __METABASE_PROXY_TARGET__: string;

export const PROXY_PATH = '/metabase-proxy';
export const PROXY_TARGET: string =
  typeof __METABASE_PROXY_TARGET__ === 'string' ? __METABASE_PROXY_TARGET__.replace(/\/+$/, '') : '';
