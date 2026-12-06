// 画面から「スクリプトとして保存」する（F-5、#44）。画面で作った実行計画を、その場で送る代わりに Python スクリプトにする。
// 保存の前には、画面の実行と同じ確かめ（サイト名・書き換える前の記録の保存など。F-6・S2・S3）を求める。
// 画面から切り離した純粋関数にして、単体テストで確かめる。スクリプトの形と流し方は docs/tool/script.md

import type { Backup, SiteInfo } from '../core/backup';
import { buildRollbackPlan, type ExecutionPlan } from '../core/execplan';
import { fingerprint } from '../core/guards';
import { buildRegistrationPlan, toRegister, type RegistrationPlan } from '../core/register';
import { buildScript, scriptFileName, type ScriptInput } from '../core/script';
import type { SitePlan } from '../core/sitePlan';
import type { Json, PermissionGroup, RunResult } from '../core/types';
import type { Site } from '../relay/sites';
import { rollbackBlock, runBlock, siteConfirmed } from './switchModel';

export interface SavedScript {
  name: string; // 保存するファイル名
  text: string;
}

const make = (i: ScriptInput, now: Date): SavedScript => ({ name: scriptFileName({ purpose: i.plan.purpose, site: i.site }, now), text: buildScript(i) });
const target = (site: Site, info: SiteInfo) => ({ ...info, environment: site.environment });

// 付け替え：保存できない理由。画面の実行と同じ（サイト名・書き換える前の記録の保存・同じ計画の再実行）。「実行」と打つのは要らない（スクリプトが流すときにサイト名を打たせる）
export const switchScriptBlock = (sp: SitePlan, site: Site, info: SiteInfo, records: Backup[], i: { saved: boolean; siteTyped: string }) =>
  runBlock(sp, site, info, records, { ...i, confirm: '実行' });

// 付け替えのスクリプト。planId は書き換える前の記録と同じ（画面の記録とそろえる）。実行記録には、記録に結果を足したものが入る
export const switchScript = (plan: ExecutionPlan, site: Site, info: SiteInfo, backup: Backup, now: Date): SavedScript =>
  make({ plan, site: target(site, info), ...(backup.planId ? { planId: backup.planId } : {}), createdAt: now, backup }, now);

// 元に戻す：保存できない理由（別のサイトの記録、サイト名）
export const rollbackScriptBlock = (record: Backup, site: Site, info: SiteInfo, siteTyped: string) =>
  rollbackBlock(record, site, info, { siteTyped, confirm: '元に戻す' });

// 元に戻すのスクリプト。「前」は記録にある書き換える前の実行結果（画面の rollback と同じ）
export function rollbackScript(record: Backup, site: Site, info: SiteInfo, now: Date): SavedScript {
  const before = new Map<number, RunResult>((record.results?.runs ?? []).flatMap((r) => (r.before ? [[r.id, r.before] as const] : [])));
  // 書き換える前の記録の planId がない（前の形の）ときは、記録の指紋で同じ記録を見分ける
  const planId = record.planId ?? fingerprint(record as unknown as Json);
  return make({ plan: buildRollbackPlan(record, info), site: target(site, info), planId, createdAt: now, before, backup: record }, now);
}

// データソースの登録：保存できない理由。パスワードは画面では入れない（流すときに環境変数で渡す。K-3）
// revoke（登録した直後に権限を外す。#80）を選んだのにグループを読めていなければ、外さないスクリプトになるので保存しない
export function registerScriptBlock(rp: RegistrationPlan, site: Site, siteTyped: string, revoke: { on: boolean; groups: PermissionGroup[] | null } = { on: false, groups: null }): string | null {
  if (rp.stops.length > 0) return `登録できません：${rp.stops.join('／')}`;
  if (toRegister(rp).length === 0) return '登録するものがありません（全部登録済みです）';
  if (revoke.on && !revoke.groups) return '権限のグループの一覧を読めていないので、権限を外すスクリプトを作れません。「サイトの登録を読み直す」を押してください';
  if (!siteConfirmed(site, siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  return null;
}

// groups を渡すと、登録した直後に、そのグループ（管理者のほか）のデータの権限を外す（#80）。グループは保存するときに読んだもの
export const registerScript = (rp: RegistrationPlan, site: Site, info: SiteInfo, now: Date, groups: PermissionGroup[] | null = null): SavedScript =>
  make({ plan: buildRegistrationPlan(rp, groups), site: target(site, info), createdAt: now }, now);
