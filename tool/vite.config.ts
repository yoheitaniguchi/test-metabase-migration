import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// サイトごとの中継（/site/<サイト名>/）は段階 2 の 2-1 で足す
export default defineConfig({
  plugins: [react()],
  // 作業する人の PC でだけ動かす
  server: { host: 'localhost', port: 5174, strictPort: true },
  preview: { host: 'localhost', port: 4174, strictPort: true },
  test: { include: ['test/**/*.test.ts'] },
});
