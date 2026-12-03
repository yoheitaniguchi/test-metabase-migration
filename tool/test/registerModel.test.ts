// 登録の画面の決まり（#30）：登録のボタンを押せるまでの順番
import { describe, expect, it } from 'vitest';
import { parseDefinitions, planRegistration } from '../src/core/register';
import type { Site } from '../src/relay/sites';
import { registerBlock } from '../src/app/registerModel';

const site: Site = { name: 'test-site-1', environment: '検証', url: 'http://localhost:3000' };
const defs = (site = 'test-site-1') =>
  parseDefinitions({
    kind: 'metabase-database-definitions',
    version: 1,
    site,
    databases: [
      { name: 'A', engine: 'postgres', host: 'a', dbname: 'a', user: 'u' },
      { name: 'B', engine: 'postgres', host: 'b', dbname: 'b', user: 'u', passwordEnv: 'B_PASS' },
    ],
  });
const ok = { siteTyped: 'test-site-1', passwords: { MB_DB_PASSWORD: 'x', B_PASS: 'y' }, confirm: '登録' };

describe('登録のボタンを押せるまで', () => {
  it('サイト名 → パスワード → 「登録」の順に案内する', () => {
    const rp = planRegistration(defs(), 'test-site-1', []);
    expect(registerBlock(rp, site, { ...ok, siteTyped: 'test-site-2' })).toBe('書き込む先のサイト名「test-site-1」を打ってください');
    expect(registerBlock(rp, site, { ...ok, passwords: { MB_DB_PASSWORD: 'x' } })).toBe('パスワード（B_PASS）を入れてください');
    expect(registerBlock(rp, site, { ...ok, confirm: '実行' })).toBe('確認のため「登録」と打ってください');
    expect(registerBlock(rp, site, ok)).toBeNull();
  });

  it('止める理由があるとき・登録するものがないときは押せない', () => {
    expect(registerBlock(planRegistration(defs('test-site-2'), 'test-site-1', []), site, ok)).toContain('登録できません：この定義ファイルはサイト「test-site-2」のもの');
    const all = [
      { id: 1, name: 'A', engine: 'postgres', details: { host: 'a', port: 5432, dbname: 'a' } },
      { id: 2, name: 'B', engine: 'postgres', details: { host: 'b', dbname: 'b' } },
    ];
    expect(registerBlock(planRegistration(defs(), 'test-site-1', all), site, ok)).toBe('登録するものがありません（全部登録済みです）');
  });
});
