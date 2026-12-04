// 代表ダッシュボードの E2E（F-7・K-6、3-5b、#50）。作業用 PC で、移行前と移行後に 1 回ずつ流す。
// テスト用の一般ユーザーで代表ダッシュボードを開き、エラーの表示がないことと、区画が描画されたことを確かめて、スクリーンショットを残す。
// 移行前と移行後のスクリーンショットは同じ名前の規則で保存し、並べた HTML（compare.html）にまとめる。合否はピクセルでは決めない（K-6）。
// 読むだけで、Metabase の設定は変えない。パスワードは環境変数で受け取り、画面に入れず（API でログインしてクッキーを渡す）、出力にも残さない。
//
// 使い方（tool/ で）：  node e2e/dashboards.ts before   （移行前）
//                       node e2e/dashboards.ts after    （移行後）
// 環境変数：E2E_USER_EMAIL・E2E_USER_PASSWORD（テスト用の一般ユーザー。必須）
//           E2E_LIST（代表ダッシュボードの一覧。既定 work/e2e-dashboards.json。形は e2e-dashboards.example.json）
//           E2E_OUT（出力のフォルダ。既定 work/e2e）、E2E_TIMEOUT_SECONDS（1 画面を待つ秒数。既定 120）
// 終了コード：0 問題なし、1 問題あり（compare.html と result.json を見る）、2 流せなかった（一覧の誤り、ログインできない など）
// 手順は docs/tool/post-migration-check.md の「代表ダッシュボードの E2E」

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { chromium, request, type APIRequestContext, type Page } from 'playwright';
import {
  compareHtml,
  judgeDashcards,
  parseList,
  parseRun,
  runProblems,
  shotPath,
  type ApiDashcard,
  type DashboardResult,
  type DomCard,
  type E2eRun,
  type E2eSite,
  type QueryResponse,
  type Stage,
} from '../src/core/dashboardE2e.ts';

const env = process.env;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Fatal extends Error {}

const VIEWPORT = { width: 1440, height: 900 };

// API でログインする（パスワードは画面に入れない）。管理者では一般ユーザーの確かめにならないので止める
// 一般ユーザーだと確かめられなければ止める（確かめに失敗したときも通さない。#59 のレビュー）。止めるときはセッションを残さない
async function login(site: E2eSite, email: string, password: string): Promise<{ api: APIRequestContext; session: string }> {
  const api = await request.newContext({ baseURL: site.url });
  let session: string | null = null;
  try {
    const r = await api.post('/api/session', { data: { username: email, password } });
    if (!r.ok()) throw new Fatal(`${site.name}：${email} でログインできません（HTTP ${r.status()}）`);
    const id = ((await r.json().catch(() => null)) as Obj | null)?.['id'];
    if (typeof id !== 'string' || id === '') throw new Fatal(`${site.name}：ログインの応答にセッションがありません`);
    session = id;
    const u = await api.get('/api/user/current', { headers: { 'X-Metabase-Session': session } });
    const me = u.ok() ? ((await u.json().catch(() => null)) as Obj | null) : null;
    if (!me || typeof me['is_superuser'] !== 'boolean') throw new Fatal(`${site.name}：${email} が一般ユーザーかを確かめられません（HTTP ${u.status()}）`);
    if (me['is_superuser']) throw new Fatal(`${site.name}：${email} は管理者です。テスト用の一般ユーザーで流してください`);
    return { api, session };
  } catch (e) {
    if (session) await api.delete('/api/session', { headers: { 'X-Metabase-Session': session } }).catch(() => {});
    await api.dispose();
    throw e instanceof Fatal ? e : new Fatal(`${site.name}：ログインできません（${message(e)}）`);
  }
}

// 画面の区画を読む（位置・描画の枠・読み込み中・エラーの表示）
const readDom = (page: Page): Promise<DomCard[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.react-grid-item.DashCard')].map((w) => {
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(w.style.transform);
      const r = w.getBoundingClientRect();
      const card = w.querySelector<HTMLElement>('[data-testid="dashcard"]');
      // v0.48 は、質問のエラーを警告のアイコン、権限がないことを鍵・錠のアイコンで、区画の中に大きく出す
      const icon = [...w.querySelectorAll<SVGElement>('svg.Icon-warning, svg.Icon-key, svg.Icon-lock')].find((s) => Number(s.getAttribute('width')) >= 24);
      const denied = !!icon && !icon.classList.contains('Icon-warning');
      const title = w.querySelector('[data-testid="legend-caption-title"], [data-testid="scalar-title"]')?.textContent ?? '';
      const text = (card?.innerText ?? '').replace(title, '').replace(/\s+/g, ' ').trim();
      return {
        x: m ? Number(m[1]) : r.left,
        y: m ? Number(m[2]) : r.top,
        rendered: !!w.querySelector('[data-testid="visualization-root"]'),
        loading: !!w.querySelector('[data-testid="loading-spinner"], .LoadingSpinner'),
        error: icon ? text.slice(0, 200) || (denied ? '権限がないため表示できない（鍵のアイコン）' : 'エラーの表示（警告のアイコン）') : null,
      };
    }),
  );

// 1 つの画面（ダッシュボード、またはそのタブ）を開いて確かめ、スクリーンショットを撮る
async function checkPage(page: Page, url: string, dashcards: ApiDashcard[], timeoutMs: number): Promise<{ dom: DomCard[]; queries: Map<number, QueryResponse> }> {
  const queries = new Map<number, QueryResponse>();
  const onResponse = async (res: import('playwright').Response) => {
    const m = /\/api\/dashboard\/\d+\/dashcard\/(\d+)\/card\/\d+\/query/.exec(res.url());
    if (!m) return;
    const body = (await res.json().catch(() => null)) as Obj | null;
    const error = body ? (body['error'] ?? body['message'] ?? null) : null;
    // 1 つの区画に質問を重ねたとき（series）、先に返った失敗を、あとの成功で消さない（#59 のレビュー）
    const prev = queries.get(Number(m[1]));
    if (prev && prev.status !== 'completed') return;
    queries.set(Number(m[1]), { status: res.ok() && body ? String(body['status'] ?? 'completed') : null, error: error === null ? (res.ok() ? null : `HTTP ${res.status()}`) : String(error).slice(0, 300) });
  };
  page.on('response', onResponse);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const end = Date.now() + timeoutMs;
    let dom: DomCard[] = [];
    // 区画がそろい、どの区画も描画されるかエラーを出す（質問の応答が返り、読み込み中の表示が消える）まで待つ
    while (Date.now() < end) {
      dom = await readDom(page);
      if (dom.length >= dashcards.length && judgeDashcards(dashcards, dom, queries).every((c) => c.state !== 'not-rendered')) break;
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(1000); // グラフの描画の動き（アニメーション）が終わるのを待つ
    return { dom: await readDom(page), queries };
  } finally {
    page.off('response', onResponse);
  }
}

// ダッシュボードは画面の中の枠でスクロールするので、全体が入る高さに広げてから撮る（撮ったら元に戻す）
async function shoot(page: Page, path: string) {
  const size = page.viewportSize() ?? VIEWPORT;
  const bottom = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.react-grid-item.DashCard')].map((e) => e.getBoundingClientRect().bottom)));
  const height = Math.min(Math.max(size.height, Math.ceil(bottom) + 48), 10000);
  try {
    if (height !== size.height) {
      await page.setViewportSize({ width: size.width, height });
      await page.waitForTimeout(1000); // 大きさが変わると、グラフを描き直す
    }
    await page.screenshot({ path });
  } finally {
    await page.setViewportSize(size);
  }
}

async function checkDashboard(page: Page, api: APIRequestContext, session: string, site: E2eSite, id: number, stage: Stage, root: string, timeoutMs: number): Promise<DashboardResult[]> {
  const r = await api.get(`/api/dashboard/${id}`, { headers: { 'X-Metabase-Session': session } });
  const base = { site: site.name, id, name: '', cards: [], shot: null };
  if (r.status() === 403) return [{ ...base, open: 'denied' }];
  if (r.status() === 404) return [{ ...base, open: 'not-found' }];
  if (!r.ok()) return [{ ...base, open: 'failed', error: `HTTP ${r.status()}` }];
  const d = (await r.json()) as Obj;
  if (d['archived'] === true) return [{ ...base, name: String(d['name'] ?? ''), open: 'not-found' }];
  const name = String(d['name'] ?? '');
  const all = (Array.isArray(d['dashcards']) ? d['dashcards'] : []).filter(isObj);
  const tabs = (Array.isArray(d['tabs']) ? d['tabs'] : []).filter(isObj).sort((a, b) => Number(a['position']) - Number(b['position']));
  const pages = tabs.length > 1 ? tabs.map((t, i) => ({ tab: { position: i + 1, name: String(t['name'] ?? '') }, tabId: t['id'] })) : [{ tab: undefined, tabId: undefined }];
  const out2: DashboardResult[] = [];
  for (const p of pages) {
    const dashcards: ApiDashcard[] = all
      .filter((c) => p.tabId === undefined || c['dashboard_tab_id'] === p.tabId)
      .map((c) => {
        const card = isObj(c['card']) ? c['card'] : null;
        const virtual = isObj(c['visualization_settings']) && isObj(c['visualization_settings']['virtual_card']);
        return {
          id: Number(c['id']),
          cardId: typeof c['card_id'] === 'number' ? c['card_id'] : null,
          name: card && !virtual ? String(card['name'] ?? '') : '',
          row: Number(c['row'] ?? 0),
          col: Number(c['col'] ?? 0),
        };
      });
    const shot = shotPath(stage, site.name, id, p.tab?.position);
    try {
      const url = `${site.url}/dashboard/${id}${p.tabId === undefined ? '' : `?tab=${String(p.tabId)}`}`;
      const { dom, queries } = await checkPage(page, url, dashcards, timeoutMs);
      await mkdir(dirname(join(root, shot)), { recursive: true });
      await shoot(page, join(root, shot));
      out2.push({ site: site.name, id, name, ...(p.tab ? { tab: p.tab } : {}), open: 'ok', cards: judgeDashcards(dashcards, dom, queries), shot });
    } catch (e) {
      out2.push({ site: site.name, id, name, ...(p.tab ? { tab: p.tab } : {}), open: 'failed', error: message(e), cards: [], shot: null });
    }
  }
  return out2;
}

async function readRun(path: string): Promise<E2eRun | null> {
  try {
    return parseRun(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const stage = process.argv[2];
  if (stage !== 'before' && stage !== 'after') throw new Fatal('段階を before（移行前）か after（移行後）で指定してください。例：node e2e/dashboards.ts before');
  const email = env['E2E_USER_EMAIL'];
  const password = env['E2E_USER_PASSWORD'];
  if (!email || !password) throw new Fatal('環境変数 E2E_USER_EMAIL と E2E_USER_PASSWORD（テスト用の一般ユーザー）を設定してください');
  const listPath = resolve(env['E2E_LIST'] ?? 'work/e2e-dashboards.json');
  const out = resolve(env['E2E_OUT'] ?? 'work/e2e');
  const seconds = Number(env['E2E_TIMEOUT_SECONDS'] ?? 120);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Fatal('E2E_TIMEOUT_SECONDS は 0 より大きい秒数にしてください');
  const timeoutMs = seconds * 1000;
  let list;
  try {
    list = parseList(JSON.parse(await readFile(listPath, 'utf8')));
  } catch (e) {
    throw new Fatal(`代表ダッシュボードの一覧を読めません（${listPath}）：${message(e)}`);
  }
  // いったん作業用のフォルダに撮り、最後まで流せたときだけ、前に流した同じ段階の結果と入れ替える。
  // 流せなかった（ログインできない・管理者 など）ときに、取り直せない移行前の結果を消さないため（#59 のレビュー）
  const staging = join(out, '.staging');
  await rm(staging, { recursive: true, force: true });
  const run: E2eRun = { kind: 'metabase-e2e-result', version: 1, stage, user: email, startedAt: new Date().toISOString(), finishedAt: '', dashboards: [] };
  const browser = await chromium.launch();
  try {
    for (const site of list.sites) {
      const { api, session } = await login(site, email, password);
      const context = await browser.newContext({ viewport: VIEWPORT, locale: 'ja-JP' });
      try {
        await context.addCookies([{ name: 'metabase.SESSION', value: session, url: site.url }]);
        const page = await context.newPage();
        for (const id of site.dashboards) {
          for (const r of await checkDashboard(page, api, session, site, id, stage, staging, timeoutMs)) {
            run.dashboards.push(r);
            console.log(`${r.site} #${r.id}${r.tab ? ` タブ ${r.tab.position}` : ''} ${r.name}：${r.open === 'ok' ? `区画 ${r.cards.filter((c) => c.state === 'ok').length} / ${r.cards.length}` : r.open}`);
          }
        }
      } finally {
        await context.close();
        await api.delete('/api/session', { headers: { 'X-Metabase-Session': session } }).catch(() => {});
        await api.dispose();
      }
    }
  } catch (e) {
    await rm(staging, { recursive: true, force: true });
    throw e;
  } finally {
    await browser.close();
  }
  run.finishedAt = new Date().toISOString();
  await mkdir(join(staging, stage), { recursive: true });
  await writeFile(join(staging, stage, 'result.json'), `${JSON.stringify(run, null, 2)}\n`);
  await rm(join(out, stage), { recursive: true, force: true });
  await rename(join(staging, stage), join(out, stage));
  await rm(staging, { recursive: true, force: true });
  const before = stage === 'before' ? run : await readRun(join(out, 'before', 'result.json'));
  const after = stage === 'after' ? run : await readRun(join(out, 'after', 'result.json'));
  await writeFile(join(out, 'compare.html'), compareHtml(before, after));
  const problems = runProblems(run);
  console.log(problems.length ? [`問題が ${problems.length} 件あります：`, ...problems.map((p) => `- ${p}`)].join('\n') : 'エラーの表示はなく、すべての区画が描画されました');
  console.log(`見比べ：${join(out, 'compare.html')}`);
  return problems.length ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Fatal ? e.message : `止まりました：${message(e)}`);
    process.exit(2);
  },
);
