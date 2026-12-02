// 環境の移行：移したあとの確認（Python の verify と同じ）。新環境には書き込まない。
// 件数を比べ、移した質問を新環境で実行して、旧環境で記録した行数と比べ、ダッシュボードのカードの数を比べる。

import type { ExportBundle } from '../../core/migrate/bundle';
import type { IdMap } from '../../core/migrate/idmap';
import type { JsonObject } from '../../core/types';
import { MetabaseError, type Metabase } from '../metabase';

export interface CardCheck {
  old_id: number;
  new_id: number;
  name: string;
  new: JsonObject; // {status, row_count} または {status, error}
  old: JsonObject | null;
  mark: 'ok' | 'diff' | 'both-failed' | 'ng';
}

export interface DashboardCheck {
  old_id: number;
  new_id: number;
  name: string;
  old_cards: number;
  new_cards: number;
  url: string;
}

export interface VerifyResult {
  counts: [string, number, number][]; // [種類, 旧環境の数, 新環境に作れた数]
  cards: CardCheck[];
  dashboards: DashboardCheck[];
  summary: { ok: number; ng: number; bothFailed: number; diff: number; dashboardsDiff: number };
  ranQueries: boolean; // 質問を実行して確かめたか（実行しなかったときは cards が空）
}

// Python の verify_report.json と同じ形（記録として保存する）
export const verifyReport = (r: VerifyResult) =>
  r.cards.map((c) => ({ old_id: c.old_id, new_id: c.new_id, name: c.name, new: c.new, old: c.old }));

// 新環境で質問を実行する（Python の run_card と同じ形）。止めたとき・つながらないとき・ログインが切れたときは止める
// （取り込みと同じ基準。質問ごとの失敗として続けると、全部の質問で同じ失敗を待つことになる）
async function runCard(mb: Metabase, id: number, signal?: AbortSignal): Promise<JsonObject> {
  let r: { status?: string; row_count?: number; error?: unknown };
  try {
    r = await mb.post(`/api/card/${id}/query`, {});
  } catch (e) {
    if (signal?.aborted || (e instanceof MetabaseError && (e.status === 0 || e.status === 401 || e.status === 403))) throw e;
    return { status: 'error', error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
  if (r.status !== 'completed') return { status: r.status || 'error', error: (r.error == null ? 'None' : String(r.error)).slice(0, 300) };
  return { status: 'completed', row_count: r.row_count ?? null };
}

export async function verifyNew(
  mb: Metabase,
  b: ExportBundle,
  ids: IdMap,
  o: { onProgress: (s: string) => void; signal?: AbortSignal; runQueries: boolean },
): Promise<VerifyResult> {
  const step = (s: string) => {
    if (o.signal?.aborted) throw new MetabaseError('確認を途中で止めました', 0);
    o.onProgress(s);
  };
  const counts: [string, number, number][] = [
    ['コレクション', b.collections.length, ids.count('collection')],
    ['質問・モデル等', b.cards.length, ids.count('card')],
    ['ダッシュボード', b.dashboards.length, ids.count('dashboard')],
    ['セグメント', b.segments.length, ids.count('segment')],
    ['メトリック', b.metrics.length, ids.count('metric')],
  ];

  const oldCounts = b.old_row_counts ?? {};
  const cards: CardCheck[] = [];
  const moved = b.cards.filter((c) => ids.has('card', c['id'] as number));
  if (o.runQueries) {
    for (const [i, c] of moved.entries()) {
      step(`新環境で質問を実行しています（${i + 1} / ${moved.length}）`);
      const newId = ids.m.card.get(c['id'] as number)!;
      const r = await runCard(mb, newId, o.signal);
      const old0 = oldCounts[String(c['id'])];
      const old = old0 && Object.keys(old0).length > 0 ? old0 : null;
      let mark: CardCheck['mark'];
      if (r['status'] === 'completed')
        mark = old?.['status'] === 'completed' && old['row_count'] !== r['row_count'] ? 'diff' : 'ok';
      else if (old && old['status'] !== 'completed') mark = 'both-failed'; // 旧環境でも同じく実行できなかった（必須の変数に既定値がない SQL など）
      else mark = 'ng';
      cards.push({ old_id: c['id'] as number, new_id: newId, name: String(c['name']), new: r, old, mark });
    }
  }

  const dashboards: DashboardCheck[] = [];
  const movedD = b.dashboards.filter((d) => ids.has('dashboard', d['id'] as number));
  for (const [i, d] of movedD.entries()) {
    step(`ダッシュボードを確かめています（${i + 1} / ${movedD.length}）`);
    const newId = ids.m.dashboard.get(d['id'] as number)!;
    const nd = await mb.get<JsonObject>(`/api/dashboard/${newId}`);
    const len = (x: unknown) => (Array.isArray(x) ? x.length : 0);
    dashboards.push({
      old_id: d['id'] as number,
      new_id: newId,
      name: String(d['name']),
      old_cards: len(d['dashcards']),
      new_cards: len(nd['dashcards']),
      url: `${mb.url}/dashboard/${newId}`,
    });
  }
  const n = (m: CardCheck['mark']) => cards.filter((c) => c.mark === m).length;
  return {
    counts,
    cards,
    dashboards,
    summary: {
      ok: n('ok') + n('diff'),
      ng: n('ng'),
      bothFailed: n('both-failed'),
      diff: n('diff'),
      dashboardsDiff: dashboards.filter((d) => d.old_cards !== d.new_cards).length,
    },
    ranQueries: o.runQueries,
  };
}
