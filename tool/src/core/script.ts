// 実行計画を Python スクリプトとして書き出す（F-5、#43）。
// スクリプトは「計画を埋め込んだデータ（PAYLOAD）」と「計画を送る実行部分（script/runner.py。どの計画でも同じ）」でできている。
// 送り方は画面の実行器（api/executor.ts の runPlan）と同じにしてある。使い方は docs/tool/script.md。
// パスワード・セッション・API キーは入れない（K-3）。パスワードの置き場（{ $secret }）は名前だけが入り、実行時に同じ名前の環境変数から読む

import runner from '../../script/runner.py?raw';
import type { SiteInfo } from './backup';
import { isSecret, type ExecutionPlan } from './execplan';
import { fingerprint } from './guards';
import type { Json } from './types';

export interface ScriptPayload {
  kind: 'metabase-script';
  version: 1;
  site: SiteInfo & { environment: string }; // 書き込む先。送る前に site-uuid（なければ URL）を確かめる
  purpose: ExecutionPlan['purpose'];
  planId: string; // 計画の指紋。同じ指紋の計画を同じサイトで送った記録があれば、送らない（二重実行の防止）
  createdAt: string; // 計画（スクリプト）を作った日時
  plan: ExecutionPlan;
}

export interface ScriptInput {
  plan: ExecutionPlan;
  site: SiteInfo & { environment: string };
  // 計画の指紋。付け替えでは記録の planId（sitePlanId）を渡し、画面の記録とそろえる。省くと計画そのものの指紋
  planId?: string;
  createdAt: Date;
}

export const scriptPayload = (i: ScriptInput): ScriptPayload => ({
  kind: 'metabase-script',
  version: 1,
  site: { name: i.site.name, uuid: i.site.uuid, url: i.site.url, environment: i.site.environment },
  purpose: i.plan.purpose,
  planId: i.planId ?? fingerprint(i.plan as unknown as Json),
  createdAt: i.createdAt.toISOString(),
  plan: i.plan,
});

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

const PURPOSE: Record<ExecutionPlan['purpose'], string> = { execute: '付け替え', rollback: '元に戻す', register: 'データソースの登録' };

// 1 行のコメントに入れても壊れないようにする（改行を消す）
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ');

// スクリプトの中身。PAYLOAD は JSON の文字列を Python の文字列として埋め込み、json.loads で読む
// （JSON の文字列のエスケープは、Python の文字列でもそのまま使える）
export function buildScript(i: ScriptInput): string {
  const p = scriptPayload(i);
  const envs = secretNamesOf(p.plan);
  const head = [
    '#!/usr/bin/env python3',
    '# -*- coding: utf-8 -*-',
    `# Metabase DB 移行支援ツールが書き出したスクリプト（${PURPOSE[p.purpose]}）。Metabase に書き込みます。`,
    `# 書き込む先：${oneLine(p.site.environment)}「${oneLine(p.site.name)}」（${oneLine(p.site.url)}）`,
    `# 計画の指紋：${p.planId}　作った日時：${p.createdAt}　呼び出し：${p.plan.steps.length} 件`,
    '#',
    '# 流し方（Python 3.9 以降、標準ライブラリだけで動く。詳しくは docs/tool/script.md）：',
    '#   MB_USER=<作業用管理者のメールアドレス> MB_PASSWORD=<パスワード> python3 <このファイル>',
    ...(envs.length > 0 ? [`#   パスワードの置き場（データソースの登録）：環境変数 ${envs.join('・')} も設定する`] : []),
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
