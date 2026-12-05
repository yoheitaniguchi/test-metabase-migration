// F-4 の画面（4-1c、#66）の決まり。画面から切り離した純粋関数にして、単体テストで確かめる。
// 流れは付け替えと同じ：変更の記録を保存（S2）→ サイト名を打つ（F-6）→「変更」と打つ → 送る。同じ変更は 2 回送らない（S3）。
// 元に戻すは、別のサイトの記録では戻さない（S12）。どちらも、送る代わりにスクリプトとして保存できる（K-7・F-5）

import type { ExecutionLog, SiteInfo } from '../core/backup';
import { buildChangePlan, buildChangeRollbackPlan, changeRerunStop, type ChangeRecord, type RecordedChange } from '../core/changePlan';
import { fingerprint, rollbackSiteStop } from '../core/guards';
import { buildScript, scriptFileName } from '../core/script';
import type { Json, JsonObject } from '../core/types';
import type { Site } from '../relay/sites';
import type { SavedScript } from './scriptModel';
import { siteConfirmed } from './switchModel';

export interface ChangeInput {
  saved: boolean; // 変更の記録を保存したか（S2）
  siteTyped: string; // 打ったサイト名（F-6）
  confirm: string; // 打った「変更」（S1）
}

const KIND: Record<string, string> = {
  card: '質問・モデル',
  dashboard: 'ダッシュボード',
  collection: 'コレクション',
  segment: 'セグメント',
  metric: 'メトリック',
  permissions: 'データの権限',
  'collection-permissions': 'コレクションの権限',
};
const OP = { create: '追加', update: '変更', archive: 'アーカイブ' } as const;

// コレクションのアーカイブは、下のコレクションと中のものも一緒にアーカイブされる（v0.48.5）。送る前に一覧で知らせる
export const COLLECTION_ARCHIVE_NOTE = '下のコレクションと、中の質問・ダッシュボードも一緒にアーカイブされます（元に戻すと一緒に戻ります）';

// 画面の一覧の 1 行
export interface ChangeRow {
  op: string;
  kind: string;
  id: number | null;
  name: string;
  fields: string[]; // 変える項目（追加は作る中身の項目、アーカイブは archived）
  before: Json | null; // 変える前（追加は null）
  after: Json; // 変えたあと
  parts?: string; // ダッシュボードの区画・タブの増減（区画・タブを変えるとき）、コレクションのアーカイブの連鎖の知らせ
}

const objs = (v: Json | undefined): JsonObject[] => (Array.isArray(v) ? v.filter((x): x is JsonObject => typeof x === 'object' && x !== null && !Array.isArray(x)) : []);
// ダッシュボードの区画・タブを、作る（負の ID）・消す（前にあって後にない）・変える（同じ ID で中身が違う）に数える
export function dashboardPartsNote(before: JsonObject, after: JsonObject): string | undefined {
  if (!Array.isArray(after['dashcards']) && !Array.isArray(after['tabs'])) return undefined;
  const count = (k: string, label: string) => {
    // タブは並びも中身に入れる（並び替えも「変える」に数える）
    const fp = (x: JsonObject, i: number) => fingerprint(k === 'tabs' ? ({ ...x, position: i } as JsonObject) : x);
    const b = new Map(objs(before[k]).map((x, i) => [x['id'], fp(x, i)]));
    const a = objs(after[k]);
    const made = a.filter((x) => !b.has(x['id'])).length;
    const gone = [...b.keys()].filter((id) => !a.some((x) => x['id'] === id)).length;
    const changed = a.filter((x, i) => b.has(x['id']) && b.get(x['id']) !== fp(x, i)).length;
    return `${label}：作る ${made}・消す ${gone}・変える ${changed}`;
  };
  return `${count('dashcards', '区画')}／${count('tabs', 'タブ')}`;
}

export function changeRows(r: ChangeRecord): ChangeRow[] {
  return r.changes.map((c: RecordedChange) => {
    if ('groups' in c)
      return { op: OP.update, kind: KIND[c.kind]!, id: null, name: c.name, fields: Object.keys(c.groups).map((g) => `グループ ${g}`), before: c.before as Json, after: c.groups as Json };
    const after = c.op === 'archive' ? { archived: true } : (c.body ?? {});
    const parts = c.kind === 'dashboard' && c.op === 'update' ? dashboardPartsNote(c.before ?? {}, after) : c.kind === 'collection' && c.op === 'archive' ? COLLECTION_ARCHIVE_NOTE : undefined;
    return {
      op: OP[c.op],
      kind: KIND[c.kind] ?? c.kind,
      id: c.id ?? null,
      name: c.name,
      fields: Object.keys(after),
      before: c.op === 'create' ? null : ((c.before ?? {}) as Json),
      after,
      ...(parts ? { parts } : {}),
    };
  });
}

// 記録を保存できない理由（同じ変更を送った記録がある。S3）
export const changeSaveBlock = (r: ChangeRecord, history: ChangeRecord[]) => changeRerunStop(r, history);

// 送れない理由。null なら送るボタンを押せる。画面の手順（1. 記録の保存 → 2. サイト名 → 3.「変更」）の順に案内する
export function changeRunBlock(r: ChangeRecord, site: Site, history: ChangeRecord[], i: ChangeInput): string | null {
  const again = changeSaveBlock(r, history);
  if (again) return again;
  if (!i.saved) return '変更の記録を保存してください（元に戻すときに使います）';
  if (!siteConfirmed(site, i.siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  if (i.confirm !== '変更') return '確認のため「変更」と打ってください';
  return null;
}

// スクリプトとして保存できない理由。「変更」と打つのは要らない（スクリプトが流すときにサイト名を打たせる）
export const changeScriptBlock = (r: ChangeRecord, site: Site, history: ChangeRecord[], i: Omit<ChangeInput, 'confirm'>) =>
  changeRunBlock(r, site, history, { ...i, confirm: '変更' });

const target = (site: Site, info: SiteInfo) => ({ ...info, environment: site.environment });
const make = (plan: ReturnType<typeof buildChangePlan>, site: Site, info: SiteInfo, r: ChangeRecord, now: Date): SavedScript => {
  const input = { plan, site: target(site, info), planId: r.planId, createdAt: now, backup: r };
  return { name: scriptFileName({ purpose: plan.purpose, site: input.site }, now), text: buildScript(input) };
};

// 変更のスクリプト。計画の指紋は変更の記録と同じ（画面の記録とそろえる）。実行記録には、記録に結果を足したものが入る
export const changeScript = (r: ChangeRecord, site: Site, info: SiteInfo, history: ChangeRecord[], now: Date): SavedScript =>
  make(buildChangePlan(r, history), site, info, r, now);

// 元に戻せない理由（別のサイトの記録 S12、まだ送っていない記録、サイト名、「元に戻す」）
export function changeRollbackBlock(r: ChangeRecord, site: Site, info: SiteInfo, i: { siteTyped: string; confirm: string }): string | null {
  const other = rollbackSiteStop(r, info);
  if (other) return other;
  if (!r.results) return 'この記録はまだ送っていないので、元に戻すものがありません（送ったあとに保存した実行記録を読み込んでください）';
  if (!siteConfirmed(site, i.siteTyped)) return `書き込む先のサイト名「${site.name}」を打ってください`;
  if (i.confirm !== '元に戻す') return '確認のため「元に戻す」と打ってください';
  return null;
}

export const changeRollbackScriptBlock = (r: ChangeRecord, site: Site, info: SiteInfo, siteTyped: string) =>
  changeRollbackBlock(r, site, info, { siteTyped, confirm: '元に戻す' });

export const changeRollbackScript = (r: ChangeRecord, site: Site, info: SiteInfo, now: Date): SavedScript =>
  make(buildChangeRollbackPlan(r, info), site, info, r, now);

// 元に戻す前に出す知らせ：送り切れていない記録（作れなかった追加は戻すものがない）、元に戻したことがある記録
export function changeRollbackNotes(r: ChangeRecord): string[] {
  const out: string[] = [];
  if (r.results && (r.results.stopped || r.results.items.some((i) => !i.ok)))
    out.push('この記録は、途中で止めたか、失敗したものがあります。送れなかった変更も、送る前の値を送り直します（同じ値なので変わりません）。作れなかった追加は、戻すものがありません');
  if (r.rollback) out.push('この記録は、一度元に戻しています。もう一度戻すと、戻し切れなかったものを戻します（戻せたものは、済んでいるので送りません）');
  return out;
}

// 送ったあとに、元に戻すよう促すか（R2：自動では戻さない）。付け替えの促し方と違い、F-4 の変更として書く
export function changeAdvice(log: ExecutionLog): { level: 'strong'; message: string } | null {
  const failed = log.items.filter((i) => !i.ok).length;
  if (failed === 0 && !log.stopped) return null;
  return {
    level: 'strong',
    message: `${log.stopped ? '途中で止めたので、送っていない変更があります。' : ''}${failed > 0 ? `${failed} 件の変更を送れませんでした。` : ''}変更の一部だけがサイトに入っています。下の実行記録を保存し、この画面の「変更を元に戻す」で読み込んで戻してから、原因を直して送り直してください（自動では戻しません）`,
  };
}

// 保存するファイルの名前（サイト名を入れて、取り違えにくくする）
export const changeFileName = (kind: 'before' | 'result' | 'rollback', site: Site, stamp: string) =>
  `${{ before: 'before-change', result: 'change-result', rollback: 'change-rollback-result' }[kind]}-${site.name}-${stamp}.json`;

// 芯の止める理由は「この…は送れません：理由／理由」の形なので、見出しを除いて 1 行ずつに分けて出す
export const problemLines = (e: unknown): string[] => {
  const t = e instanceof Error ? e.message : String(e);
  const m = /^この(?:出力からは|変更は)送れません：(.+)$/s.exec(t);
  return m ? m[1]!.split('／') : [t];
};
