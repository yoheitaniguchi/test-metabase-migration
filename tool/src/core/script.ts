// 実行計画を Python スクリプトとして書き出す（F-5、#43）。
// スクリプトは「計画を埋め込んだデータ（PAYLOAD）」と「計画を送る実行部分（script/runner.py。どの計画でも同じ）」でできている。
// 送り方は画面の実行器（api/executor.ts の runPlan）と同じにしてある。使い方は docs/tool/script.md。
// パスワード・セッション・API キーは入れない（K-3）。パスワードの置き場（{ $secret }）は名前だけが入り、実行時に同じ名前の環境変数から読む

import runner from '../../script/runner.py?raw';
import type { Backup, SiteInfo } from './backup';
import { irreversibleStop, isSecret, type ExecutionPlan } from './execplan';
import type { ChangeRecord } from './changePlan';
import { fingerprint } from './guards';
import type { Environment } from '../relay/sites';
import type { Json, RunResult } from './types';

export interface ScriptPayload {
  kind: 'metabase-script';
  version: 1;
  site: SiteInfo & { environment: Environment }; // 書き込む先。送る前に site-uuid（なければ URL）を確かめる
  purpose: ExecutionPlan['purpose'];
  planId: string; // 計画の指紋。同じ指紋の計画を同じサイトで送った記録があれば、送らない（二重実行の防止）
  createdAt: string; // 計画（スクリプト）を作った日時
  plan: ExecutionPlan;
  // 元に戻すときの「前」：記録にある書き換える前の実行結果（質問の ID → 結果）。画面の rollback と同じく、直前には実行しない
  before?: Record<string, RunResult>;
  // 付け替え・元に戻すの、書き換える前の記録。スクリプトは実行記録の backup に、結果を足して書く（画面の「元に戻す」で読める）
  backup?: Backup | ChangeRecord;
}

export interface ScriptInput {
  plan: ExecutionPlan;
  site: SiteInfo & { environment: Environment };
  // 計画の指紋。付け替えでは記録の planId（sitePlanId）を渡し、画面の記録とそろえる。省くと計画そのものの指紋
  planId?: string;
  createdAt: Date;
  // 元に戻すときの「前」（記録の results.runs[].before）。省くと、元に戻したあとの結果と比べる相手がない
  before?: Map<number, RunResult>;
  // 書き換える前の記録（付け替え・元に戻す・F-4 の変更）。送るなら results を、元に戻すなら rollback を足して実行記録に入れる
  backup?: Backup | ChangeRecord;
}

export const scriptPayload = (i: ScriptInput): ScriptPayload => ({
  kind: 'metabase-script',
  version: 1,
  site: { name: i.site.name, uuid: i.site.uuid, url: i.site.url, environment: i.site.environment },
  purpose: i.plan.purpose,
  planId: i.planId ?? fingerprint(i.plan as unknown as Json),
  createdAt: i.createdAt.toISOString(),
  plan: i.plan,
  ...(i.before && i.before.size > 0 ? { before: Object.fromEntries([...i.before].map(([k, v]) => [String(k), v])) } : {}),
  ...(i.backup ? { backup: i.backup } : {}),
});

// 送る中身に生のパスワードが入っていないか、URL に資格情報が入っていないかを確かめる（K-3）。
// 計画を作る関数はパスワードを置き場（{ $secret }）にするので、ここで見つかるのは呼び出し方の誤り
export function scriptLeak(i: Pick<ScriptInput, 'plan' | 'site'>): string | null {
  try {
    const u = new URL(i.site.url);
    if (u.username || u.password) return 'サイトの URL に、ユーザー名かパスワードが入っています';
  } catch {
    return `サイトの URL が正しくありません：${i.site.url}`;
  }
  const walk = (v: unknown, key: string): string | null => {
    if (isSecret(v)) return null;
    if (typeof v === 'string') return /(^|[-_])(password|pass)$|^api[-_]?key$/i.test(key) && v !== '' ? `送る中身の ${key} に、置き場（$secret）ではない値が入っています` : null;
    if (Array.isArray(v)) return v.map((x) => walk(x, key)).find((x) => x) ?? null;
    if (v !== null && typeof v === 'object') return Object.entries(v).map(([k, x]) => walk(x, k)).find((x) => x) ?? null;
    return null;
  };
  for (const s of i.plan.steps) {
    const m = walk(s.request?.body, '');
    if (m) return m;
  }
  return null;
}

// 計画の中のパスワードの置き場の名前（スクリプトを流す前に設定する環境変数）
export function secretNamesOf(plan: ExecutionPlan): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (isSecret(v)) out.add(v.$secret);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const s of plan.steps) walk(s.request?.body);
  return [...out].sort();
}

const PURPOSE: Record<ExecutionPlan['purpose'], string> = { execute: '付け替え', rollback: '元に戻す', register: 'データソースの登録', change: '変更（F-4）', 'change-rollback': '変更を元に戻す（F-4）' };

// 1 行のコメントに入れても壊れないようにする（改行を消す）
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ');

// スクリプトの中身。PAYLOAD は JSON の文字列を Python の文字列として埋め込み、json.loads で読む
// （JSON の文字列のエスケープは、Python の文字列でもそのまま使える）
export function buildScript(i: ScriptInput): string {
  const irreversible = irreversibleStop(i.plan);
  if (irreversible) throw new Error(`スクリプトに書き出せません：${irreversible}`);
  const leak = scriptLeak(i);
  if (leak) throw new Error(`スクリプトに書き出せません：${leak}`);
  const p = scriptPayload(i);
  const envs = secretNamesOf(p.plan);
  const head = [
    '#!/usr/bin/env python3',
    '# -*- coding: utf-8 -*-',
    `# Metabase DB 移行支援ツールが書き出したスクリプト（${PURPOSE[p.purpose]}）。Metabase に書き込みます。`,
    `# 書き込む先：${oneLine(p.site.environment)}「${oneLine(p.site.name)}」（${oneLine(p.site.url)}）`,
    `# 計画の指紋：${oneLine(p.planId)}　作った日時：${p.createdAt}　呼び出し：${p.plan.steps.length} 件`,
    '#',
    '# 流し方（Python 3.9 以降、標準ライブラリだけで動く。詳しくは docs/tool/script.md）：',
    '#   MB_USER=<作業用管理者のメールアドレス> MB_PASSWORD=<パスワード> python3 <このファイル>',
    ...(envs.length > 0 ? [`#   パスワードの置き場（データソースの登録）：環境変数 ${oneLine(envs.join('・'))} も設定する`] : []),
    '# 送る前に、つないだ Metabase がこのサイトか（site-uuid）を確かめ、サイト名を打ってもらいます。',
    '# 送ったら、このファイルと同じフォルダに実行記録（script-result-…json）を書きます。同じ記録があれば、もう一度は送りません。',
    '# このファイルにパスワードは入っていません。中身（PAYLOAD）は書き換えないでください。',
    '',
    'import json',
    '',
    `PAYLOAD = json.loads(${JSON.stringify(JSON.stringify(p))})`,
    '',
  ];
  return `${head.join('\n')}\n${runner}`;
}

// 保存するときのファイル名
export const scriptFileName = (p: Pick<ScriptPayload, 'purpose' | 'site'>, at: Date) =>
  `metabase-${p.purpose}-${p.site.name.replace(/[^0-9A-Za-z_.-]+/g, '_')}-${at.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')}.py`;
