import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// v0.48 などの Metabase は、localhost の画面からの呼び出しを許していない（CORS のヘッダーを返さない）。
// METABASE_URL を付けて起動すると、/metabase-proxy への呼び出しを開発サーバーがその Metabase へ中継する。
// 例：METABASE_URL=https://metabase.example.com npm run dev
// 型のために書く（Node.js の型定義の依存を足さないため）
declare const process: { env: Record<string, string | undefined> };
const target = (process.env['METABASE_URL'] ?? '').replace(/\/+$/, '');
const proxy = target
  ? {
      '/metabase-proxy': {
        target,
        changeOrigin: true,
        rewrite: (p: string) => p.replace(/^\/metabase-proxy/, ''),
      },
    }
  : undefined;

export default defineConfig({
  plugins: [react()],
  define: { __METABASE_PROXY_TARGET__: JSON.stringify(target) },
  // 作業する人の PC でだけ動かす
  server: { host: 'localhost', port: 5173, strictPort: true, proxy },
  preview: { host: 'localhost', port: 4173, strictPort: true, proxy },
  test: { include: ['test/**/*.test.ts'] },
});
