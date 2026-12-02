// 結合テスト（integration/）だけを動かす設定。検証環境（metabase-test-env/）が要るので、CI では動かさない
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['integration/**/*.int.test.ts'], testTimeout: 10 * 60 * 1000, hookTimeout: 5 * 60 * 1000, fileParallelism: false },
});
