// 一般ユーザーでの閲覧確認と、定期送信・警告の参照先の確かめ（F-7、3-5a、#49）。純粋な関数と、結果の形。
// - 一般ユーザー：質問を開けるか・実行できるか、ダッシュボードを開けるか、新データソースのデータの権限が旧と同じか
// - 定期送信（サブスクリプション）・警告（アラート）：載っている質問が、旧のデータソースのまま残っていないか
// 管理者では気づけない、権限の付け替え漏れと、定期送信・警告の参照先の誤りを見つける。読み取りだけで、送信や設定は変えない。
// 決めごとは docs/tool/post-migration-check.md

import type { QuerySnapshot } from './queryCheck';
import type { JsonObject } from './types';

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---- 一般ユーザー ----

export type Access = 'ok' | 'denied' | 'failed' | 'skipped';

export interface UserCardCheck {
  id: number;
  name: string;
  open: Access; // GET /api/card/:id（コレクションの権限）
  run: Access; // 保存した質問の実行（管理者で通ったものだけ実行する。通らなかったものは skipped）
  error?: string;
}

export interface DbAccess {
  id: number;
  name: string;
  data: boolean; // データの権限（絞り込み・ドリルスルー・質問の編集に要る）。一般ユーザーの GET /api/database に出なければ false
  native: boolean; // SQL を書く権限（一覧の native_permissions が write。v0.48 では GET /api/database/:id には出ない）
}

// 付け替えた組ごとの、一般ユーザーのデータの権限。旧で持っていた権限が新でないものを、付け替え漏れとする
export interface UserDbCheck {
  old: DbAccess;
  new: DbAccess;
  missing: ('data' | 'native')[];
}

export interface UserDashboardCheck {
  id: number;
  name: string;
  open: Access;
  error?: string;
}

export interface UserCheck {
  user: string; // メールアドレス（パスワードは持たない）
  cards: UserCardCheck[];
  databases: UserDbCheck[];
  dashboards: UserDashboardCheck[];
  stopped: boolean;
}

// 一般ユーザーの GET /api/database の 1 件から、権限を読む。一覧に出なければ null を渡す
export const dbAccess = (id: number, name: string, r: JsonObject | null): DbAccess => ({ id, name, data: r !== null, native: r?.['native_permissions'] === 'write' });

// 付け替えた組（旧 → 新）：移行前と移行後のスナップショットで、同じ質問のデータソースが変わったもの
export function switchedPairs(before: QuerySnapshot, after: QuerySnapshot): { old: number; new: number }[] {
  const now = new Map(after.cards.map((c) => [c.id, c.databaseId]));
  const pairs = new Map<string, { old: number; new: number }>();
  for (const c of before.cards) {
    const n = now.get(c.id);
    if (c.databaseId !== null && n != null && n !== c.databaseId) pairs.set(`${c.databaseId}:${n}`, { old: c.databaseId, new: n });
  }
  return [...pairs.values()].sort((a, b) => a.old - b.old || a.new - b.new);
}

export const missingAccess = (o: DbAccess, n: DbAccess): UserDbCheck['missing'] => [...(o.data && !n.data ? (['data'] as const) : []), ...(o.native && !n.native ? (['native'] as const) : [])];

// 確認の対象のダッシュボード：スナップショットの質問を載せた、アーカイブしていないもの（GET /api/dashboard/:id の応答）
export function dashboardsWith(dashboards: JsonObject[], cardIds: Set<number>): { id: number; name: string }[] {
  return dashboards
    .filter((d) => d['archived'] !== true)
    .filter((d) => (Array.isArray(d['dashcards']) ? d['dashcards'] : []).some((dc) => isObj(dc) && typeof dc['card_id'] === 'number' && cardIds.has(dc['card_id'])))
    .map((d) => ({ id: Number(d['id']), name: String(d['name'] ?? '') }))
    .sort((a, b) => a.id - b.id);
}

// 管理者では通って、一般ユーザーで通らないもの（1 行ずつの説明）
export function userProblems(u: UserCheck): string[] {
  const out: string[] = [];
  for (const c of u.cards) {
    if (c.open === 'denied') out.push(`質問 #${c.id} ${c.name}：開けません（コレクションの権限）`);
    else if (c.open === 'failed') out.push(`質問 #${c.id} ${c.name}：開くときにエラー（${c.error ?? ''}）`);
    else if (c.run === 'denied') out.push(`質問 #${c.id} ${c.name}：実行できません（権限がない）`);
    else if (c.run === 'failed') out.push(`質問 #${c.id} ${c.name}：管理者では通り、一般ユーザーではエラー（${c.error ?? ''}）`);
  }
  for (const d of u.dashboards) {
    if (d.open === 'denied') out.push(`ダッシュボード #${d.id} ${d.name}：開けません`);
    else if (d.open === 'failed') out.push(`ダッシュボード #${d.id} ${d.name}：開くときにエラー（${d.error ?? ''}）`);
  }
  for (const p of u.databases)
    if (p.missing.length)
      out.push(
        `データソース「${p.new.name}」：旧「${p.old.name}」で持っていた${p.missing.map((m) => (m === 'data' ? 'データの権限（絞り込み・ドリルスルー・編集）' : 'SQL を書く権限')).join('と')}がありません（権限の付け替え漏れ）`,
      );
  return out;
}

// ---- 定期送信・警告 ----

export interface DeliveryCard {
  id: number;
  name: string;
  databaseId: number | null;
  databaseName: string | null;
  state: 'new' | 'old' | 'other'; // new：付け替えた新を向く、old：旧のまま、other：確認の対象外のデータソース
}

export interface DeliveryItem {
  kind: 'subscription' | 'alert';
  id: number;
  name: string;
  cards: DeliveryCard[];
}

export interface DeliveryCheck {
  items: DeliveryItem[]; // 確認の対象の質問を載せたものだけ
}

// GET /api/pulse（定期送信）と GET /api/alert（警告）の応答を、いまの質問の一覧（GET /api/card）と突き合わせる。
// 旧：移行前のスナップショットの質問が使っていたデータソース。旧を向いたままの質問は、付け替えが漏れている
export function judgeDeliveries(before: QuerySnapshot, pulses: JsonObject[], alerts: JsonObject[], cards: JsonObject[], dbName: (id: number) => string | undefined): DeliveryCheck {
  const oldDbs = new Set(before.cards.flatMap((c) => (c.databaseId === null ? [] : [c.databaseId])));
  const inScope = new Set(before.cards.map((c) => c.id));
  const byId = new Map(cards.map((c) => [c['id'], c]));
  const card = (x: JsonObject): DeliveryCard => {
    const id = Number(x['id']);
    const c = byId.get(id);
    const db = c && typeof c['database_id'] === 'number' ? c['database_id'] : null;
    // データソースが分からない（質問をアーカイブした・消した）ものは、新とは言えないので対象外にする（#58 のレビュー）
    const state = db === null ? 'other' : oldDbs.has(db) ? 'old' : inScope.has(id) ? 'new' : 'other';
    return { id, name: String(c?.['name'] ?? x['name'] ?? ''), databaseId: db, databaseName: db === null ? null : (dbName(db) ?? null), state };
  };
  const items: DeliveryItem[] = [];
  for (const p of pulses.filter((p) => p['archived'] !== true)) {
    const cs = (Array.isArray(p['cards']) ? p['cards'] : []).filter(isObj).map(card);
    items.push({ kind: 'subscription', id: Number(p['id']), name: String(p['name'] ?? ''), cards: cs });
  }
  for (const a of alerts.filter((a) => a['archived'] !== true)) {
    const c = isObj(a['card']) ? card(a['card']) : null;
    if (c) items.push({ kind: 'alert', id: Number(a['id']), name: `「${c.name}」の警告`, cards: [c] });
  }
  return { items: items.filter((i) => i.cards.some((c) => c.state !== 'other')).sort((a, b) => a.kind.localeCompare(b.kind) || a.id - b.id) };
}

export function deliveryProblems(d: DeliveryCheck): string[] {
  return d.items.flatMap((i) =>
    i.cards
      .filter((c) => c.state === 'old')
      .map((c) => `${i.kind === 'subscription' ? '定期送信' : '警告'} #${i.id} ${i.name}：質問 #${c.id} ${c.name} が旧のデータソース「${c.databaseName ?? c.databaseId}」を向いたままです`),
  );
}
