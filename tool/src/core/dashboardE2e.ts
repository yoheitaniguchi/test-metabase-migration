// 代表ダッシュボードの E2E（F-7・K-6、3-5b、#50）の、純粋な関数と結果の形。
// - 一覧（サイトごとの代表ダッシュボード。作業用 PC の work/ に置く）を読む
// - スクリーンショットの名前の規則（移行前・移行後で同じ名前）
// - 結果から問題を出し、移行前と移行後を並べた HTML を作る。ピクセル比較での合否判定はしない（K-6）
// ブラウザを動かすのは e2e/dashboards.ts。この中は node の型ストリップでそのまま読めるよう、値の import をしない。
// 決めごとは docs/tool/post-migration-check.md

export type Stage = 'before' | 'after';

export interface E2eSite {
  name: string; // サイトの名前（スクリーンショットのフォルダ名になる）
  url: string; // Metabase の URL
  dashboards: number[]; // 代表ダッシュボードの ID
}

export interface E2eList {
  sites: E2eSite[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// 一覧のファイルを確かめて読む。形が違えば、どこが違うかを日本語で投げる
export function parseList(v: unknown): E2eList {
  if (!isObj(v) || v['kind'] !== 'metabase-e2e-dashboards' || v['version'] !== 1) throw new Error('代表ダッシュボードの一覧ではありません（kind が metabase-e2e-dashboards、version が 1 のファイルを渡してください）');
  if (!Array.isArray(v['sites']) || v['sites'].length === 0) throw new Error('一覧に sites（サイトの並び）がありません');
  const names = new Set<string>();
  const sites = v['sites'].map((s, i): E2eSite => {
    const at = `sites[${i}]`;
    if (!isObj(s)) throw new Error(`${at} の形が違います`);
    const name = s['name'];
    if (typeof name !== 'string' || name.trim() === '') throw new Error(`${at} に name（サイトの名前）がありません`);
    if (names.has(siteSlug(name))) throw new Error(`サイトの名前「${name}」が重なっています（スクリーンショットのフォルダが同じになります）`);
    names.add(siteSlug(name));
    const url = s['url'];
    if (typeof url !== 'string' || !/^https?:\/\/[^/\s]+/.test(url)) throw new Error(`${at} の url が http:// か https:// で始まっていません`);
    const ds = s['dashboards'];
    if (!Array.isArray(ds) || ds.length === 0 || !ds.every((d) => Number.isInteger(d) && (d as number) > 0)) throw new Error(`${at} の dashboards は、ダッシュボードの ID（1 以上の整数）の並びにしてください`);
    return { name, url: url.replace(/\/+$/, ''), dashboards: [...new Set(ds as number[])] };
  });
  return { sites };
}

// フォルダ名に使えない文字を _ にする（Windows でも使える名前）
export const siteSlug = (name: string) => name.trim().replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^\.+/, '_');

// スクリーンショットの名前の規則：<段階>/<サイト>/dashboard-<ID>.png。タブのあるダッシュボードは、タブごとに dashboard-<ID>-tab<何番目>.png。
// 移行前と移行後で、段階のフォルダだけが違う
export const shotPath = (stage: Stage, site: string, dashboardId: number, tab?: number) => `${stage}/${siteSlug(site)}/dashboard-${dashboardId}${tab ? `-tab${tab}` : ''}.png`;

// ---- 画面の読み取り ----

// ダッシュボードの区画（GET /api/dashboard/:id の dashcards のうち、開いたタブにあるもの）
export interface ApiDashcard {
  id: number;
  cardId: number | null;
  name: string;
  row: number;
  col: number;
}

// 画面に出た区画（ブラウザで読んだもの）。位置は区画の左上
export interface DomCard {
  x: number;
  y: number;
  rendered: boolean; // 描画の枠（visualization-root）がある
  loading: boolean; // 読み込み中の表示が残っている
  error: string | null; // エラーの表示（警告・鍵のアイコン）があれば、その区画の文言
}

// 区画の質問の実行（/api/dashboard/:id/dashcard/:dc/card/:c/query の応答）
export interface QueryResponse {
  status: string | null; // completed・failed など。HTTP のエラーは null
  error: string | null;
}

// API の区画と画面の区画を、位置の順（上から、左から）で突き合わせて、区画ごとに判定する。
// 質問の実行が失敗した区画は、画面の表示によらずエラーにする。テキスト・見出しの区画は、描画されていればよい
export function judgeDashcards(api: ApiDashcard[], dom: DomCard[], queries: Map<number, QueryResponse>): DashcardResult[] {
  const a = [...api].sort((p, q) => p.row - q.row || p.col - q.col);
  const d = [...dom].sort((p, q) => p.y - q.y || p.x - q.x);
  // 画面の区画が足りないと、位置の順の突き合わせがずれて、別の区画を「描画されない」と言うことがある。数の不足を添えて切り分けやすくする（#59 のレビュー）
  const short = d.length < a.length ? `画面に出た区画は ${d.length} 件で、ダッシュボードの区画 ${a.length} 件より少ない` : null;
  return a.map((c, i) => {
    const base = { id: c.id, cardId: c.cardId, name: c.name };
    const q = queries.get(c.id);
    if (q && q.status !== 'completed') return { ...base, state: 'error', error: (q.error ?? `質問の実行が ${q.status ?? 'HTTP のエラー'} で終わりました`).replace(/\s+/g, ' ').trim() };
    const el = d[i];
    // 権限がない質問は、実行せずに鍵のアイコンを出すので、応答を待たずにエラーにする
    if (el && el.error !== null) return { ...base, state: 'error', error: el.error };
    if (!el || !el.rendered || el.loading || (c.cardId !== null && !q)) return { ...base, state: 'not-rendered', ...(short ? { error: short } : {}) };
    return { ...base, state: 'ok' };
  });
}

// ---- 結果 ----

export interface DashcardResult {
  id: number; // ダッシュカードの ID
  cardId: number | null; // 載っている質問。テキスト・見出しの区画は null
  name: string;
  state: 'ok' | 'error' | 'not-rendered';
  error?: string;
}

export interface DashboardResult {
  site: string;
  id: number;
  name: string;
  tab?: { position: number; name: string }; // タブのあるダッシュボードは、タブごとに 1 件（何番目かは 1 から）
  open: 'ok' | 'denied' | 'not-found' | 'failed';
  error?: string;
  cards: DashcardResult[];
  shot: string | null; // E2E の出力フォルダからの相対パス
}

export interface E2eRun {
  kind: 'metabase-e2e-result';
  version: 1;
  stage: Stage;
  user: string; // メールアドレス（パスワードは持たない）
  startedAt: string;
  finishedAt: string;
  dashboards: DashboardResult[];
}

export function parseRun(v: unknown): E2eRun {
  if (!isObj(v) || v['kind'] !== 'metabase-e2e-result' || v['version'] !== 1 || !Array.isArray(v['dashboards'])) throw new Error('E2E の結果のファイルではありません');
  return v as unknown as E2eRun;
}

// 1 行ずつの問題の説明
export function dashboardProblems(d: DashboardResult): string[] {
  const at = `${d.site} のダッシュボード #${d.id}${d.name ? ` ${d.name}` : ''}${d.tab ? `（タブ ${d.tab.position}「${d.tab.name}」）` : ''}`;
  if (d.open === 'denied') return [`${at}：一般ユーザーでは開けません（権限がない）`];
  if (d.open === 'not-found') return [`${at}：見つかりません（ID の誤りか、アーカイブ済み）`];
  if (d.open === 'failed') return [`${at}：開くときにエラー（${d.error ?? ''}）`];
  const out: string[] = [];
  if (d.cards.length === 0) out.push(`${at}：区画が 1 つもありません`);
  for (const c of d.cards) {
    const what = `区画 #${c.id}${c.name ? `「${c.name}」` : ''}`;
    if (c.state === 'error') out.push(`${at}：${what}がエラーを表示しています（${c.error ?? ''}）`);
    else if (c.state === 'not-rendered') out.push(`${at}：${what}が時間内に描画されませんでした${c.error ? `（${c.error}）` : ''}`);
  }
  return out;
}

export const runProblems = (r: E2eRun) => r.dashboards.flatMap(dashboardProblems);

// ---- 移行前と移行後を並べた HTML ----

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const cell = (d: DashboardResult | undefined, label: string) => {
  if (!d) return `<td class="none">${esc(label)}は流していません</td>`;
  const problems = dashboardProblems(d);
  const ok = d.cards.filter((c) => c.state === 'ok').length;
  const head = problems.length
    ? `<p class="bad">問題 ${problems.length} 件</p><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`
    : `<p class="ok">エラー表示なし・区画 ${ok} / ${d.cards.length} を描画</p>`;
  const img = d.shot ? `<a href="${esc(d.shot)}"><img src="${esc(d.shot)}" alt="${esc(`${label}：${d.site} #${d.id}`)}" loading="lazy"></a>` : '<p class="none">スクリーンショットなし</p>';
  return `<td>${head}${img}</td>`;
};

const runHead = (r: E2eRun | null, label: string) =>
  r ? `<th>${esc(label)}<br><span class="small">${esc(r.startedAt)}・${esc(r.user)}</span></th>` : `<th>${esc(label)}<br><span class="small">まだ流していません</span></th>`;

// 移行前・移行後の結果（どちらかだけでもよい）から、ダッシュボードごとに 2 列に並べた HTML を作る。
// 画像は相対パスなので、HTML は E2E の出力フォルダ（before/ と after/ の親）に置く
export function compareHtml(before: E2eRun | null, after: E2eRun | null): string {
  const key = (d: DashboardResult) => `${siteSlug(d.site)}\u0000${d.id}\u0000${d.tab?.position ?? 0}`;
  const b = new Map((before?.dashboards ?? []).map((d) => [key(d), d]));
  const a = new Map((after?.dashboards ?? []).map((d) => [key(d), d]));
  const keys = [...new Set([...b.keys(), ...a.keys()])];
  const rows = keys.map((k) => {
    const d = (a.get(k) ?? b.get(k)) as DashboardResult;
    return `<tr><th colspan="2" class="name">${esc(d.site)}・ダッシュボード #${d.id} ${esc(d.name)}${d.tab ? `（タブ ${d.tab.position}「${esc(d.tab.name)}」）` : ''}</th></tr><tr>${cell(b.get(k), '移行前')}${cell(a.get(k), '移行後')}</tr>`;
  });
  const total = (r: E2eRun | null) => (r ? runProblems(r).length : null);
  const summary = [
    ['移行前', total(before)],
    ['移行後', total(after)],
  ]
    .map(([l, n]) => `${l}：${n === null ? 'まだ流していません' : n === 0 ? '問題なし' : `問題 ${n} 件`}`)
    .join('　');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>代表ダッシュボードの見比べ</title>
<style>
body { font-family: system-ui, sans-serif; margin: 16px; color: #222; background: #fff; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th, td { border: 1px solid #ccc; padding: 8px; vertical-align: top; text-align: left; }
th.name { background: #f3f3f3; }
img { max-width: 100%; border: 1px solid #ddd; }
.ok { color: #1a7f37; font-weight: bold; }
.bad { color: #c62828; font-weight: bold; }
.none, .small { color: #777; font-size: 0.9em; }
</style>
</head>
<body>
<h1>代表ダッシュボードの見比べ</h1>
<p>${esc(summary)}</p>
<p class="small">見た目の違いは人が見比べて判断します（ピクセル比較での合否判定はしません）。画像を押すと原寸で開きます。</p>
<table>
<thead><tr>${runHead(before, '移行前')}${runHead(after, '移行後')}</tr></thead>
<tbody>
${rows.join('\n')}
</tbody>
</table>
</body>
</html>
`;
}
