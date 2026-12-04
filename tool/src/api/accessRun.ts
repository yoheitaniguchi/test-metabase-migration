// 一般ユーザーでの閲覧確認と、定期送信・警告の参照先の確かめ（F-7、3-5a、#49）。読み取りだけで、送信や設定は変えない。
// 一般ユーザーのパスワードは、画面では入力、結合テストでは環境変数で受け取り、保存しない。
// 決めごとは docs/tool/post-migration-check.md

import { dashboardsWith, dbAccess, judgeDeliveries, missingAccess, switchedPairs, type Access, type DeliveryCheck, type UserCheck } from '../core/accessCheck';
import type { QuerySnapshot } from '../core/queryCheck';
import type { JsonObject } from '../core/types';
import { runCardQuery, type QueryApi, type RunQueriesOptions } from './queryRun';

type Getter = { get<T>(path: string): Promise<T> };
const status = (e: unknown) => (e as { status?: unknown })?.status;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

// 一般ユーザーで読む。権限がない（403）は結果にする。つながらない・ログインが切れた（401）は全体を止める（投げる）
async function tryGet(api: Getter, path: string): Promise<{ access: Access; body: JsonObject | null; error?: string }> {
  try {
    return { access: 'ok', body: await api.get<JsonObject>(path) };
  } catch (e) {
    if (status(e) === 403) return { access: 'denied', body: null };
    if (status(e) === 0 || status(e) === 401) throw e;
    return { access: 'failed', body: null, error: message(e) };
  }
}

// アーカイブしていないダッシュボード（質問とのつなぎを読むため、1 つずつ取る）
export async function allDashboards(admin: Getter): Promise<JsonObject[]> {
  const out: JsonObject[] = [];
  for (const d of (await admin.get<JsonObject[]>('/api/dashboard')).filter((d) => d['archived'] !== true)) out.push(await admin.get<JsonObject>(`/api/dashboard/${String(d['id'])}`));
  return out;
}

// 一般ユーザーで、移行後のスナップショットの質問と、それを載せたダッシュボードを開き、質問を実行する。
// 質問は、管理者で実行できたものだけを、移行前と同じ変数の値で実行する。付け替えた組ごとに、データの権限を旧と比べる
export async function checkAsUser(
  user: QueryApi & Getter,
  email: string,
  before: QuerySnapshot,
  after: QuerySnapshot,
  dashboards: JsonObject[],
  names: Map<number, string>,
  o: RunQueriesOptions,
): Promise<UserCheck> {
  const timeoutMs = o.timeoutMs ?? 2 * 60 * 1000;
  const pairs = switchedPairs(before, after);
  const boards = dashboardsWith(dashboards, new Set(after.cards.map((c) => c.id)));
  const total = after.cards.length + boards.length + pairs.length;
  const out: UserCheck = { user: email, cards: [], databases: [], dashboards: [], stopped: false };
  let done = 0;
  const step = () => o.onProgress(++done, total);
  o.onProgress(0, total);
  // 一般ユーザーに見えるデータソースの一覧（データの権限があるものだけが出る。SQL の権限は native_permissions）
  const r = pairs.length ? await user.get<JsonObject | JsonObject[]>('/api/database') : [];
  const visible = new Map((Array.isArray(r) ? r : Array.isArray(r['data']) ? (r['data'] as JsonObject[]) : []).map((d) => [d['id'], d]));
  for (const p of pairs) {
    const read = (id: number) => dbAccess(id, names.get(id) ?? `データソース ${id}`, visible.get(id) ?? null);
    const [a, b] = [read(p.old), read(p.new)];
    out.databases.push({ old: a, new: b, missing: missingAccess(a, b) });
    step();
  }
  for (const d of boards) {
    if (o.shouldStop()) return { ...out, stopped: true };
    const r = await tryGet(user, `/api/dashboard/${d.id}`);
    out.dashboards.push({ ...d, open: r.access, ...(r.error ? { error: r.error } : {}) });
    step();
  }
  for (const c of after.cards) {
    if (o.shouldStop()) return { ...out, stopped: true };
    const open = await tryGet(user, `/api/card/${c.id}`);
    let run: Access = 'skipped';
    let error = open.error;
    if (open.access === 'ok' && c.result.status === 'completed') {
      try {
        const r = await runCardQuery(user, c.id, timeoutMs, c.databaseId, c.params?.request ?? []);
        run = r.status === 'completed' ? 'ok' : 'failed';
        error = r.error;
      } catch (e) {
        if (status(e) !== 403) throw e;
        run = 'denied';
      }
    }
    out.cards.push({ id: c.id, name: c.name, open: open.access, run, ...(error ? { error } : {}) });
    step();
  }
  return out;
}

// 定期送信と警告を読み、載っている質問のデータソースを確かめる（読むだけ）
export async function checkDeliveries(admin: Getter, before: QuerySnapshot, cards: JsonObject[], names: Map<number, string>): Promise<DeliveryCheck> {
  const [pulses, alerts] = [await admin.get<JsonObject[]>('/api/pulse'), await admin.get<JsonObject[]>('/api/alert')];
  return judgeDeliveries(before, pulses, alerts, cards, (id) => names.get(id));
}
