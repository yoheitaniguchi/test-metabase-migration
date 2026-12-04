import { describe, expect, it } from 'vitest';
import {
  compareHtml,
  dashboardProblems,
  judgeDashcards,
  parseList,
  parseRun,
  runProblems,
  shotPath,
  siteSlug,
  type ApiDashcard,
  type DashboardResult,
  type DomCard,
  type E2eRun,
  type QueryResponse,
} from '../src/core/dashboardE2e';

const list = (sites: unknown) => ({ kind: 'metabase-e2e-dashboards', version: 1, sites });

describe('代表ダッシュボードの一覧', () => {
  it('サイトごとの URL と ID を読む。URL の末尾の / を外し、重なった ID はまとめる', () => {
    expect(parseList(list([{ name: 'サイト1', url: 'http://localhost:3000/', dashboards: [3, 1, 3] }]))).toEqual({ sites: [{ name: 'サイト1', url: 'http://localhost:3000', dashboards: [3, 1] }] });
  });

  it('形が違うものは、どこが違うかを言って読まない', () => {
    expect(() => parseList({ kind: 'metabase-database-definitions', version: 1, sites: [] })).toThrow('代表ダッシュボードの一覧ではありません');
    expect(() => parseList(list([]))).toThrow('sites');
    expect(() => parseList(list([{ name: '', url: 'http://a', dashboards: [1] }]))).toThrow('sites[0] に name');
    expect(() => parseList(list([{ name: 'a', url: 'localhost:3000', dashboards: [1] }]))).toThrow('sites[0] の url');
    expect(() => parseList(list([{ name: 'a', url: 'http://a', dashboards: [] }]))).toThrow('sites[0] の dashboards');
    expect(() => parseList(list([{ name: 'a', url: 'http://a', dashboards: [1.5] }]))).toThrow('sites[0] の dashboards');
    expect(() => parseList(list([{ name: 'a', url: 'http://a', dashboards: ['1'] }]))).toThrow('sites[0] の dashboards');
  });

  it('スクリーンショットのフォルダが同じになるサイトの名前は、重なりとして読まない', () => {
    expect(() => parseList(list([{ name: 'サイト 1', url: 'http://a', dashboards: [1] }, { name: 'サイト/1', url: 'http://b', dashboards: [1] }]))).toThrow('重なっています');
  });
});

describe('スクリーンショットの名前の規則', () => {
  it('移行前と移行後で、段階のフォルダだけが違う', () => {
    expect(shotPath('before', 'サイト1', 12)).toBe('before/サイト1/dashboard-12.png');
    expect(shotPath('after', 'サイト1', 12)).toBe('after/サイト1/dashboard-12.png');
    expect(shotPath('after', 'サイト1', 12, 2)).toBe('after/サイト1/dashboard-12-tab2.png');
  });

  it('フォルダ名に使えない文字と空白は _ にする', () => {
    expect(siteSlug(' 本社/販売: A* ')).toBe('本社_販売_A_');
    expect(siteSlug('..x')).toBe('_x');
  });
});

describe('区画の判定', () => {
  const api: ApiDashcard[] = [
    { id: 11, cardId: 1, name: '注文の数', row: 0, col: 0 },
    { id: 12, cardId: 2, name: '月ごとの注文', row: 0, col: 4 },
    { id: 13, cardId: null, name: '', row: 5, col: 0 },
  ];
  const dom = (over: Partial<DomCard>[] = []): DomCard[] =>
    // 画面の並びは位置の順とは限らない（下の区画が先に出ることがある）
    [
      { x: 0, y: 400, rendered: true, loading: false, error: null, ...over[2] },
      { x: 0, y: 0, rendered: true, loading: false, error: null, ...over[0] },
      { x: 300, y: 0, rendered: true, loading: false, error: null, ...over[1] },
    ];
  const done = (...ids: number[]) => new Map<number, QueryResponse>(ids.map((id) => [id, { status: 'completed', error: null }]));

  it('質問の応答が返り、描画されていれば ok。テキストの区画は応答を待たない', () => {
    expect(judgeDashcards(api, dom(), done(11, 12)).map((c) => [c.id, c.state])).toEqual([
      [11, 'ok'],
      [12, 'ok'],
      [13, 'ok'],
    ]);
  });

  it('質問の実行が失敗した区画は、画面によらずエラー。文言の改行はまとめる', () => {
    const q = done(11);
    q.set(12, { status: 'failed', error: 'ERROR: relation "x" does not exist\n  Position: 1' });
    expect(judgeDashcards(api, dom(), q)[1]).toEqual({ id: 12, cardId: 2, name: '月ごとの注文', state: 'error', error: 'ERROR: relation "x" does not exist Position: 1' });
    q.set(12, { status: null, error: 'HTTP 500' });
    expect(judgeDashcards(api, dom(), q)[1]?.error).toBe('HTTP 500');
    q.set(12, { status: 'failed', error: null });
    expect(judgeDashcards(api, dom(), q)[1]?.error).toBe('質問の実行が failed で終わりました');
  });

  it('画面がエラーを出した区画は、位置で突き合わせてエラーにする（権限がない区画は応答がなくてもエラー）', () => {
    const r = judgeDashcards(api, dom([{}, { error: '権限がありません' }]), done(11));
    expect(r.map((c) => [c.id, c.state, c.error])).toEqual([
      [11, 'ok', undefined],
      [12, 'error', '権限がありません'],
      [13, 'ok', undefined],
    ]);
  });

  it('読み込み中・描画の枠がない・応答が返らない・区画が足りないものは、描画されていない', () => {
    expect(judgeDashcards(api, dom([{ loading: true }]), done(11, 12))[0]?.state).toBe('not-rendered');
    expect(judgeDashcards(api, dom([{}, {}, { rendered: false }]), done(11, 12))[2]?.state).toBe('not-rendered');
    expect(judgeDashcards(api, dom(), done(11))[1]?.state).toBe('not-rendered');
    expect(judgeDashcards(api, dom().slice(1), done(11, 12)).map((c) => c.state)).toEqual(['ok', 'ok', 'not-rendered']);
  });

  it('画面の区画が足りないときは、描画されない区画に数の不足を添える（位置の突き合わせがずれうるため）', () => {
    const r = judgeDashcards(api, dom().slice(1), done(11, 12));
    expect(r[2]?.error).toBe('画面に出た区画は 2 件で、ダッシュボードの区画 3 件より少ない');
    expect(dashboardProblems(board({ cards: [r[2]!] }))).toEqual(['サイト1 のダッシュボード #5 販売：区画 #13が時間内に描画されませんでした（画面に出た区画は 2 件で、ダッシュボードの区画 3 件より少ない）']);
    expect(judgeDashcards(api, dom([{ loading: true }]), done(11, 12))[0]?.error).toBeUndefined();
  });
});

const board = (over: Partial<DashboardResult> = {}): DashboardResult => ({
  site: 'サイト1',
  id: 5,
  name: '販売',
  open: 'ok',
  cards: [{ id: 11, cardId: 1, name: '注文の数', state: 'ok' }],
  shot: 'before/サイト1/dashboard-5.png',
  ...over,
});

describe('問題の説明', () => {
  it('開けない・見つからない・エラー・区画がない・区画のエラーと描画されないものを出す', () => {
    expect(dashboardProblems(board())).toEqual([]);
    expect(dashboardProblems(board({ open: 'denied', cards: [] }))).toEqual(['サイト1 のダッシュボード #5 販売：一般ユーザーでは開けません（権限がない）']);
    expect(dashboardProblems(board({ name: '', open: 'not-found', cards: [] }))).toEqual(['サイト1 のダッシュボード #5：見つかりません（ID の誤りか、アーカイブ済み）']);
    expect(dashboardProblems(board({ open: 'failed', error: 'timeout', cards: [] }))).toEqual(['サイト1 のダッシュボード #5 販売：開くときにエラー（timeout）']);
    expect(dashboardProblems(board({ cards: [] }))).toEqual(['サイト1 のダッシュボード #5 販売：区画が 1 つもありません']);
    expect(
      dashboardProblems(
        board({
          tab: { position: 2, name: '在庫' },
          cards: [
            { id: 11, cardId: 1, name: '注文の数', state: 'error', error: 'x' },
            { id: 12, cardId: 2, name: '', state: 'not-rendered' },
          ],
        }),
      ),
    ).toEqual([
      'サイト1 のダッシュボード #5 販売（タブ 2「在庫」）：区画 #11「注文の数」がエラーを表示しています（x）',
      'サイト1 のダッシュボード #5 販売（タブ 2「在庫」）：区画 #12が時間内に描画されませんでした',
    ]);
  });
});

const run = (stage: 'before' | 'after', dashboards: DashboardResult[]): E2eRun => ({
  kind: 'metabase-e2e-result',
  version: 1,
  stage,
  user: 'viewer@example.com',
  startedAt: '2026-12-04T00:00:00.000Z',
  finishedAt: '2026-12-04T00:01:00.000Z',
  dashboards,
});

describe('移行前と移行後を並べた HTML', () => {
  it('ダッシュボードごとに、移行前と移行後のスクリーンショットと判定を並べる', () => {
    const before = run('before', [board()]);
    const after = run('after', [board({ shot: 'after/サイト1/dashboard-5.png', cards: [{ id: 11, cardId: 1, name: '注文の数', state: 'error', error: 'エラー' }] })]);
    const html = compareHtml(before, after);
    expect(html).toContain('<img src="before/サイト1/dashboard-5.png"');
    expect(html).toContain('<img src="after/サイト1/dashboard-5.png"');
    expect(html).toContain('移行前：問題なし　移行後：問題 1 件');
    expect(html).toContain('エラー表示なし・区画 1 / 1 を描画');
    expect(html.match(/<tr><th colspan="2"/g)).toHaveLength(1);
  });

  it('片方だけでも作れる。片方にしかないダッシュボード・タブは、もう片方を「流していません」とする', () => {
    const html = compareHtml(run('before', [board(), board({ id: 6, tab: { position: 1, name: 'A' } }), board({ id: 6, tab: { position: 2, name: 'B' } })]), null);
    expect(html).toContain('移行後：まだ流していません');
    expect(html.match(/移行後は流していません/g)).toHaveLength(3);
    expect(html).toContain('（タブ 2「B」）');
  });

  it('名前やエラーの文言は HTML として差し込まない', () => {
    const html = compareHtml(run('before', [board({ name: '<script>x</script>', cards: [{ id: 1, cardId: 1, name: '"a"', state: 'error', error: '<b>' }] })]), null);
    expect(html).not.toContain('<script>x');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&quot;a&quot;');
    expect(html).toContain('&lt;b&gt;');
  });

  it('結果のファイルを読み、問題を数える。別のファイルは読まない', () => {
    const r = run('after', [board({ open: 'denied', cards: [] }), board({ id: 7 })]);
    expect(parseRun(JSON.parse(JSON.stringify(r)))).toEqual(r);
    expect(runProblems(r)).toHaveLength(1);
    expect(() => parseRun({ kind: 'metabase-query-snapshot' })).toThrow('E2E の結果のファイルではありません');
  });
});
