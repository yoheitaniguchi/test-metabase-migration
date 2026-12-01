// ステップ 5（実行）と「元に戻す」。1 件ずつ送り、失敗してもほかは続ける。途中で止められる。

import type { Backup, ExecutionLog, MigrationPlan } from '../core/backup';
import { compareRuns } from '../core/backup';
import { cardDependencies } from '../core/plan';
import type { JsonObject, RunResult } from '../core/types';
import type { Metabase } from './metabase';

export interface Progress {
  phase: string;
  done: number;
  total: number;
}

export interface RunOptions {
  onProgress: (p: Progress) => void;
  shouldStop: () => boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runCards(mb: Metabase, ids: number[], phase: string, o: RunOptions) {
  const out = new Map<number, RunResult>();
  for (const [i, id] of ids.entries()) {
    if (o.shouldStop()) break;
    o.onProgress({ phase, done: i, total: ids.length });
    out.set(id, await mb.runCard(id));
  }
  o.onProgress({ phase, done: out.size, total: ids.length });
  return out;
}

export async function execute(
  mb: Metabase,
  plan: MigrationPlan,
  newDbId: number,
  before: Map<number, RunResult>,
  o: RunOptions,
): Promise<ExecutionLog> {
  const items: ExecutionLog['items'] = [];
  const total = plan.cards.length + plan.dashboards.length + plan.meta.length + (plan.permissions.length > 0 ? 1 : 0);
  let done = 0;
  const step = (phase: string) => o.onProgress({ phase, done: done++, total });

  // 先にメタデータ（外部キーなど）を合わせてから、質問を向け直す
  for (const c of plan.meta) {
    if (o.shouldStop()) break;
    step('列とテーブルのメタデータ');
    try {
      if (c.kind === 'table') await mb.putTable(c.newId, c.after);
      else await mb.putField(c.newId, c.after);
      items.push({ kind: c.kind === 'table' ? 'テーブル' : '列', id: c.newId, name: c.label, ok: true });
    } catch (e) {
      items.push({ kind: c.kind === 'table' ? 'テーブル' : '列', id: c.newId, name: c.label, ok: false, error: errText(e) });
    }
  }

  // 書き換えられなかった質問。これを元にしている質問と、これを載せたダッシュボードは送らない
  const failedCards = new Set<number>();
  for (const p of plan.cards) {
    if (o.shouldStop()) break;
    step('質問');
    const badDeps = [...cardDependencies(p.card)].filter((d) => failedCards.has(d));
    if (badDeps.length > 0) {
      failedCards.add(p.card.id);
      items.push({
        kind: '質問', id: p.card.id, name: p.card.name, ok: false,
        error: `元にしている質問 ${badDeps.join('、')} を書き換えられなかったので、送りませんでした`,
      });
      continue;
    }
    try {
      await mb.putCard(p.card.id, p.after);
      items.push({ kind: '質問', id: p.card.id, name: p.card.name, ok: true });
    } catch (e) {
      failedCards.add(p.card.id);
      items.push({ kind: '質問', id: p.card.id, name: p.card.name, ok: false, error: errText(e) });
    }
  }

  for (const p of plan.dashboards) {
    if (o.shouldStop()) break;
    step('ダッシュボード');
    const onIt = p.before.dashcards.flatMap((dc) => [
      dc['card_id'],
      ...(Array.isArray(dc['series']) ? dc['series'].map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? x['id'] : null)) : []),
    ]);
    const bad = [...new Set(onIt.filter((id): id is number => typeof id === 'number' && failedCards.has(id)))];
    if (bad.length > 0) {
      items.push({
        kind: 'ダッシュボード', id: p.dashboard.id, name: p.dashboard.name, ok: false,
        error: `載せている質問 ${bad.join('、')} を書き換えられなかったので、送りませんでした（フィルターが食い違わないように）`,
      });
      continue;
    }
    try {
      await mb.putDashboard(p.dashboard.id, p.after);
      items.push({ kind: 'ダッシュボード', id: p.dashboard.id, name: p.dashboard.name, ok: true });
    } catch (e) {
      items.push({ kind: 'ダッシュボード', id: p.dashboard.id, name: p.dashboard.name, ok: false, error: errText(e) });
    }
  }

  if (plan.permissions.length > 0 && !o.shouldStop()) {
    step('データの権限');
    try {
      const cur = await mb.permissionGraph();
      const groups: Record<string, Record<string, JsonObject>> = {};
      for (const c of plan.permissions) groups[c.groupId] = { [String(newDbId)]: c.after };
      await mb.putPermissionGraph({ revision: cur.revision, groups });
      items.push({ kind: '権限', id: '-', name: `${plan.permissions.length} グループ`, ok: true });
    } catch (e) {
      items.push({ kind: '権限', id: '-', name: `${plan.permissions.length} グループ`, ok: false, error: errText(e) });
    }
  }
  o.onProgress({ phase: '書き換え', done: items.length, total });

  const cards = plan.cards.map((p) => ({ id: p.card.id, name: p.card.name }));
  const after = o.shouldStop() ? new Map<number, RunResult>() : await runCards(mb, cards.map((c) => c.id), '書き換えたあとの実行', o);
  return { items, runs: o.shouldStop() ? [] : compareRuns(cards, before, after), total, stopped: o.shouldStop() };
}

export async function rollback(mb: Metabase, b: Backup, o: RunOptions): Promise<ExecutionLog> {
  const items: ExecutionLog['items'] = [];
  const total = b.cards.length + b.dashboards.length + b.meta.length + (b.permissions.length > 0 ? 1 : 0);
  let done = 0;
  const step = (phase: string) => o.onProgress({ phase, done: done++, total });

  for (const c of b.cards) {
    if (o.shouldStop()) break;
    step('質問');
    try {
      await mb.putCard(c.id, c.before);
      items.push({ kind: '質問', id: c.id, name: c.name, ok: true });
    } catch (e) {
      items.push({ kind: '質問', id: c.id, name: c.name, ok: false, error: errText(e) });
    }
  }
  for (const d of b.dashboards) {
    if (o.shouldStop()) break;
    step('ダッシュボード');
    try {
      await mb.putDashboard(d.id, d.before);
      items.push({ kind: 'ダッシュボード', id: d.id, name: d.name, ok: true });
    } catch (e) {
      items.push({ kind: 'ダッシュボード', id: d.id, name: d.name, ok: false, error: errText(e) });
    }
  }
  for (const m of b.meta) {
    if (o.shouldStop()) break;
    step('列とテーブルのメタデータ');
    try {
      if (m.kind === 'table') await mb.putTable(m.id, m.before);
      else await mb.putField(m.id, m.before);
      items.push({ kind: m.kind === 'table' ? 'テーブル' : '列', id: m.id, name: m.label, ok: true });
    } catch (e) {
      items.push({ kind: m.kind === 'table' ? 'テーブル' : '列', id: m.id, name: m.label, ok: false, error: errText(e) });
    }
  }
  const perms = b.permissions.filter((p) => p.before !== null);
  if (perms.length > 0 && !o.shouldStop()) {
    step('データの権限');
    try {
      const cur = await mb.permissionGraph();
      const groups: Record<string, Record<string, JsonObject>> = {};
      for (const p of perms) groups[p.groupId] = { [String(b.newDb.id)]: p.before as JsonObject };
      await mb.putPermissionGraph({ revision: cur.revision, groups });
      items.push({ kind: '権限', id: '-', name: `${perms.length} グループ`, ok: true });
    } catch (e) {
      items.push({ kind: '権限', id: '-', name: `${perms.length} グループ`, ok: false, error: errText(e) });
    }
  }
  o.onProgress({ phase: '元に戻す', done: items.length, total });

  const cards = b.cards.map((c) => ({ id: c.id, name: c.name }));
  if (o.shouldStop()) return { items, runs: [], total, stopped: true };
  const after = await runCards(mb, cards.map((c) => c.id), '元に戻したあとの実行', o);
  const beforeRuns = new Map((b.results?.runs ?? []).flatMap((r) => (r.before ? [[r.id, r.before] as const] : [])));
  return { items, runs: o.shouldStop() ? [] : compareRuns(cards, beforeRuns, after), total, stopped: o.shouldStop() };
}
