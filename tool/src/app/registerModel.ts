// 登録の画面（#30）の決まり。画面から切り離した純粋関数にして、単体テストで確かめる

import { passwordEnvs, toRegister, type RegistrationPlan } from '../core/register';
import type { Site } from '../relay/sites';
import { siteConfirmed } from './switchModel';

export interface RegisterInput {
  siteTyped: string; // 打ったサイト名（F-6）
  passwords: Record<string, string>; // パスワードの置き場ごとの入力（K-3。送ったらすぐ消す）
  confirm: string; // 打った「登録」
}

// 登録できない理由。null なら登録のボタンを押せる。
// 画面の手順（1. サイト名 → 2. パスワード → 3.「登録」）の順に案内する
export function registerBlock(rp: RegistrationPlan, site: Site, i: RegisterInput): string | null {
  if (rp.stops.length > 0) return `登録できません：${rp.stops.join('／')}`;
  if (toRegister(rp).length === 0) return '登録するものがありません（全部登録済みです）';
  if (!siteConfirmed(site, i.siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  const missing = passwordEnvs(rp).filter((k) => !i.passwords[k]);
  if (missing.length > 0) return `パスワード（${missing.join('、')}）を入れてください`;
  if (i.confirm !== '登録') return '確認のため「登録」と打ってください';
  return null;
}

// 画面に出す判定の名前
export const actionLabel = { register: '登録する', skip: '飛ばす（登録済み）', stop: '止める' } as const;
