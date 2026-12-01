import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// v0.48 などの Metabase は、localhost の画面からの呼び出しを許していない（CORS のヘッダーを返さない）。
// 次の環境変数を付けて起動すると、画面と同じ場所への呼び出しを開発サーバーがその Metabase へ中継する。
//   METABASE_URL      → /metabase-proxy（データソースの付け替え）
//   OLD_METABASE_URL  → /metabase-old（環境の移行の旧環境）
//   NEW_METABASE_URL  → /metabase-new（環境の移行の新環境）
// 例：OLD_METABASE_URL=https://metabase-old.example.com NEW_METABASE_URL=https://metabase-new.example.com npm run dev
// 型のために書く（Node.js の型定義の依存を足さないため）
declare const process: { env: Record<string, string | undefined> };
const env = (k: string) => (process.env[k] ?? '').replace(/\/+$/, '');
const targets = { '/metabase-proxy': env('METABASE_URL'), '/metabase-old': env('OLD_METABASE_URL'), '/metabase-new': env('NEW_METABASE_URL') };
const entries = Object.entries(targets).filter(([, t]) => t);
const proxy =
  entries.length > 0
    ? Object.fromEntries(
        entries.map(([path, target]) => [
          path,
          { target, changeOrigin: true, rewrite: (p: string) => p.slice(path.length) || '/' },
        ]),
      )
    : undefined;

export default defineConfig({
  plugins: [react()],
  define: {
    __METABASE_PROXY_TARGET__: JSON.stringify(targets['/metabase-proxy']),
    __OLD_METABASE_PROXY_TARGET__: JSON.stringify(targets['/metabase-old']),
    __NEW_METABASE_PROXY_TARGET__: JSON.stringify(targets['/metabase-new']),
  },
  // 作業する人の PC でだけ動かす
  server: { host: 'localhost', port: 5173, strictPort: true, proxy },
  preview: { host: 'localhost', port: 4173, strictPort: true, proxy },
  test: { include: ['test/**/*.test.ts'] },
});
