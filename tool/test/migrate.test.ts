// 環境の移行（読むだけの部分）の細かな決まりの確認。
// tool/ には芯（core）の部分だけを移す。旧環境の読み出し（api）の確認は app/test/migrate.test.ts に残る

import { describe, expect, it } from 'vitest';
import { displayText, excelSafe } from '../src/core/migrate/inventory';
import { normalizeUrl, sameMetabase, sameTarget } from '../src/core/migrate/same';

describe('旧と新が同じ Metabase か', () => {
  const c = (url: string, siteUuid = '') => ({ mb: { url }, siteUuid });
  it('URL の書き方の違いは同じとみなす', () => {
    expect(normalizeUrl('HTTP://LocalHost:80/')).toBe(normalizeUrl('http://127.0.0.1'));
    expect(sameMetabase(c('https://mb.example.com/'), c('https://MB.example.com:443'))).toBe(true);
  });
  it('URL が違っても、固有の ID が同じなら同じとみなす', () => {
    expect(sameMetabase(c('http://localhost:3001', 'u1'), c('http://mb-alias:3000', 'u1'))).toBe(true);
    expect(sameMetabase(c('http://localhost:3001', 'u1'), c('http://localhost:3002', 'u2'))).toBe(false);
  });
  it('つなぎ直した先は、固有の ID があれば ID だけで比べる（中継では URL が同じでも別の Metabase がある）', () => {
    expect(sameTarget(c('http://localhost:5173', 'u1'), c('http://localhost:5173', 'u2'))).toBe(false);
    expect(sameTarget(c('http://localhost:5173', 'u1'), c('http://127.0.0.1:5173/', 'u1'))).toBe(true);
    expect(sameTarget(c('http://localhost:3002'), c('http://127.0.0.1:3002/'))).toBe(true);
    expect(sameTarget(c('http://localhost:3002'), c('http://localhost:3003'))).toBe(false);
  });
});

describe('画面の文字と CSV の文字', () => {
  it('画面には先頭に \' を付けない（CSV だけに付ける）', () => {
    expect(displayText('-- 月次の集計\nSELECT 1')).toBe('-- 月次の集計\nSELECT 1');
    expect(excelSafe('-- 月次の集計')).toBe("'-- 月次の集計");
    expect(displayText(-5)).toBe('-5');
    expect(displayText(true)).toBe('はい');
  });
});
