// 結合テスト：検証環境（metabase-test-env/）のサイト1 から構成を出力する（F-3、#31）。書き込みはしない。
// 秘密情報（データソースのパスワード）が入っていないこと、続けて 2 回読み出すと同じ中身になること（毎回変わる項目を除いた）を確かめる。
// CI では動かさない。検証環境を起動し、setup.py を済ませてから `npm run test:integration` で動かす。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readConfig } from '../src/api/configRead';
import { Metabase } from '../src/api/metabase';
import { siteInfo } from '../src/api/site';
import { buildConfigExport, secretProblems } from '../src/core/configExport';

const env = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const URL = env['MB_TEST_URL'] ?? 'http://localhost:3000';
const EMAIL = env['MB_TEST_ADMIN_EMAIL'] ?? 'admin@example.com';
const PASSWORD = env['MB_TEST_ADMIN_PASSWORD'] ?? 'test-admin-pass-1';
const SITE = env['MB_TEST_SITE'] ?? 'test-site-1';
// 検証環境のデータソースのパスワード（架空の値）。出力に入っていないことを確かめる
const DB_PASSWORD = env['MB_TEST_DB_PASSWORD'] ?? 'dbpass';
const opts = { onProgress: () => {}, shouldStop: () => false };

let mb: Metabase;
const report: string[] = [];

beforeAll(async () => {
  mb = await Metabase.login(URL, null, EMAIL, PASSWORD);
});

afterAll(async () => {
  if (!mb) return;
  await mb.logout();
  console.log(['<<<結果', ...report, '結果>>>'].join('\n'));
});

describe('構成の出力（検証環境）', () => {
  it('秘密情報を含めず、続けて読み出すと同じ中身になる', async () => {
    const site = await siteInfo(mb, SITE);
    const t0 = Date.now();
    const a = buildConfigExport(await readConfig(mb, opts), site, new Date('2026-12-03T00:00:00Z'));
    const ms = Date.now() - t0;
    const b = buildConfigExport(await readConfig(mb, opts), site, new Date('2026-12-03T00:00:00Z'));
    const text = JSON.stringify(a);
    expect(secretProblems(a, [DB_PASSWORD, PASSWORD])).toEqual([]);
    expect(text).not.toContain(EMAIL);
    expect(JSON.stringify(b)).toBe(text);
    expect(a.databases.length).toBeGreaterThan(0);
    expect(a.permissions.format).toBe('v0.48');

    const bytes = new TextEncoder().encode(text).length;
    report.push(
      `検証環境（${SITE}、Metabase ${a.metabaseVersion}）`,
      '',
      '| 項目 | 件数 |',
      '|---|---|',
      `| データソース | ${a.databases.length} |`,
      `| テーブル | ${a.tables.length} |`,
      `| 列 | ${Object.keys(a.names.fields).length} |`,
      `| コレクション | ${a.collections.length} |`,
      `| 質問・モデル | ${a.cards.length} |`,
      `| ダッシュボード | ${a.dashboards.length} |`,
      `| セグメント・メトリック | ${a.segments.length}・${a.metrics.length} |`,
      `| 権限のグループ | ${a.permissions.groups.length}（${a.permissions.groups.map((g) => g.name).join('、')}） |`,
      `| 出さなかった個人用 | コレクション ${a.excluded.collections}・質問 ${a.excluded.cards}・ダッシュボード ${a.excluded.dashboards} |`,
      '',
      `読み出し ${ms} ms、出力 ${Math.round(bytes / 1024)} KB。`,
      `伏せた接続設定の項目：${[...new Set(a.databases.flatMap((d) => d['redacted_keys'] as string[]))].join('、')}`,
      'データソースのパスワード・管理者のメールアドレスとパスワードが出力に入っていないこと：確かめた',
      '続けて 2 回読み出して、出力が同じ文字列になること（毎回変わる項目を除いた）：確かめた',
    );
  });
});
