// 登録の画面（#30）の決まり。画面から切り離した純粋関数にして、単体テストで確かめる

import { passwordEnvs, registeredOf, toRegister, type RegistrationPlan, type RegistrationRecord } from '../core/register';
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

// 登録した直後に権限を外したか（#80）。登録できた データソースごとに、外せた記録（同じ ID のデータの権限の ok）があるかを見る。
// 外せなかったもの（送って失敗した、途中で止めて送っていない）を返す。外さなかった記録（revokedGroups が null）なら null
export function revokeShortfall(record: RegistrationRecord): { id: number; name: string; reason: string }[] | null {
  if (!record.revokedGroups) return null;
  // 管理者のほかにグループがなければ、外すものはない（計画にも権限の呼び出しを入れていない）
  if (record.revokedGroups.length === 0) return [];
  const perms = record.results.items.filter((i) => i.kind === 'データの権限');
  return registeredOf(record.results).flatMap((d) => {
    if (perms.some((i) => i.id === d.id && i.ok)) return [];
    const failed = perms.find((i) => i.id === d.id && !i.ok);
    return [{ ...d, reason: failed?.error ?? '途中で止めたので、権限を外していません' }];
  });
}

// 画面に出す判定の名前
export const actionLabel = { register: '登録する', skip: '飛ばす（登録済み）', stop: '止める' } as const;
