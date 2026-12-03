import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { siteRelay } from './relay/plugin.ts';

// v0.48 の Metabase は、localhost の画面からの呼び出しを許していない（CORS のヘッダーを返さない）。
// 開発サーバーがサイト定義（sites.json。場所は環境変数 SITES_FILE で変えられる）を読み、
// 画面からの /site/<サイト名>/... をそのサイトの Metabase へ中継する（relay/plugin.ts、2-1）
export default defineConfig({
  plugins: [react(), siteRelay()],
  // 作業する人の PC でだけ動かす
  server: { host: 'localhost', port: 5174, strictPort: true },
  preview: { host: 'localhost', port: 4174, strictPort: true },
  test: { include: ['test/**/*.test.ts'] },
});
