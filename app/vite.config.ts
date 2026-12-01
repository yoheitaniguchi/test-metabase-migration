import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // 作業する人の PC でだけ動かす（Metabase は localhost からの呼び出しを許している）
  server: { host: 'localhost', port: 5173, strictPort: true },
  preview: { host: 'localhost', port: 4173, strictPort: true },
  test: { include: ['test/**/*.test.ts'] },
});
