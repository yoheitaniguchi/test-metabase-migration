// Metabase API の呼び出し口。
// つなぎ方は 2 つ：管理者のメールアドレスとパスワードでログインしてセッション ID を使う（v0.48 など API キーのない版）か、
// API キーを x-api-key で送る（v0.49 以降）。パスワード・セッション ID・API キーは、どこにも保存しない。
// base は実際に呼び出す先。開発サーバーの中継（PROXY_PATH）を通すときは、url と別になる。

import type {
  Card,
  Dashboard,
  Database,
  DatabaseMetadata,
  Json,
  LegacyItem,
  LegacyKind,
  PermissionGraph,
  PermissionGroup,
  RunResult,
} from '../core/types';
import { toRunResult } from '../core/queryCheck';
import { runCardQuery } from './queryRun';

export class MetabaseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly timedOut = false, // 時間切れで中断した（止めた・つながらないとは分ける）
  ) {
    super(message);
  }
}

export type Auth = { kind: 'api-key'; key: string } | { kind: 'session'; id: string };

const authHeader = (a: Auth): Record<string, string> =>
  a.kind === 'api-key' ? { 'x-api-key': a.key } : { 'X-Metabase-Session': a.id };

export class Metabase {
  readonly url: string; // 画面に出す Metabase の URL（記録にも残す）
  readonly base: string; // 実際に呼び出す先

  constructor(
    url: string,
    readonly auth: Auth,
    base: string | null = null,
    private readonly signal: AbortSignal | null = null,
    private readonly timeoutMs = 10 * 60 * 1000,
  ) {
    this.url = url.replace(/\/+$/, '');
    this.base = (base ?? this.url).replace(/\/+$/, '');
  }

  // 管理者のメールアドレスとパスワードでログインして、セッション ID でつなぐ
  static async login(url: string, base: string | null, email: string, password: string) {
    const anon = new Metabase(url, { kind: 'session', id: '' }, base);
    let r: { id?: string };
    try {
      r = await anon.post<{ id?: string }>('/api/session', { username: email, password });
    } catch (e) {
      if (e instanceof MetabaseError && (e.status === 400 || e.status === 401))
        throw new MetabaseError('ログインできませんでした。メールアドレスとパスワードを確かめてください（何度も間違えると、しばらくログインできなくなります）', e.status);
      throw e;
    }
    if (!r.id) throw new MetabaseError('ログインの応答にセッション ID がありません', 0);
    return new Metabase(url, { kind: 'session', id: r.id }, base);
  }

  // セッションを終わらせる（API キーでつないだときは何もしない）。失敗しても期限が来れば消える
  logout = async () => {
    if (this.auth.kind !== 'session' || !this.auth.id) return;
    try {
      await this.call<unknown>('DELETE', '/api/session');
    } catch {
      /* 何もしない */
    }
  };

  // 「途中で止める」で、待っている呼び出しも止められるようにしたもの
  withSignal = (signal: AbortSignal) => new Metabase(this.url, this.auth, this.base, signal, this.timeoutMs);
  // 呼び出しごとの待ち時間を変えたもの（質問の実行で、1 件ごとに時間を区切る）
  withTimeout = (timeoutMs: number) => new Metabase(this.url, this.auth, this.base, this.signal, timeoutMs);

  async call<T>(method: string, path: string, body?: Json | object): Promise<T> {
    if (this.signal?.aborted) throw new MetabaseError(`${method} ${path} は止めたので送っていません`, 0);
    // 止めたとき、または時間がかかりすぎたときに中断する
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.timeoutMs);
    const onAbort = () => ctrl.abort();
    this.signal?.addEventListener('abort', onAbort);
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: {
          ...(this.auth.kind === 'session' && !this.auth.id ? {} : authHeader(this.auth)),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // Metabase がログインで返すクッキーは使わない（送らず、受け取らない）。
        // 旧と新の 2 台に中継でつなぐと、同じ場所（localhost）のクッキーが上書きされ、もう一方の呼び出しが 401 になるため
        credentials: 'omit',
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch {
      if (ctrl.signal.aborted)
        throw new MetabaseError(
          timedOut
            ? `${method} ${path} は ${Math.round(this.timeoutMs / 60000)} 分たっても応答がないので中断しました（Metabase 側で反映されたかは分かりません）`
            : `${method} ${path} は途中で止めました（Metabase 側で反映されたかは分かりません）`,
          0,
          timedOut,
        );
      throw new MetabaseError(
        this.base !== this.url
          ? `${this.url} に接続できません。開発サーバー（npm run dev）が動いているか、サイト定義（sites.json）の URL が正しいか、Metabase が動いているかを確かめてください`
          : `${this.url} に接続できません。URL が正しいか、Metabase が動いているかを確かめてください。v0.48 は localhost からの呼び出しを許していないので、開発サーバーの中継（/site/<サイト名>）を通してつなぎます（README）`,
        0,
      );
    } finally {
      clearTimeout(timer);
      this.signal?.removeEventListener('abort', onAbort);
    }
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { message?: string; error?: unknown; errors?: unknown };
        if (j.message) msg = j.message;
        else if (typeof j.error === 'string') msg = j.error;
        else if (j.errors) msg = JSON.stringify(j.errors).slice(0, 300);
      } catch {
        /* JSON でない応答はそのまま出す */
      }
      if (res.status === 401)
        msg = this.auth.kind === 'api-key' ? 'API キーが正しくありません' : 'ログインが切れました。「サイトにつなぐ」でつなぎ直してください';
      throw new MetabaseError(`${method} ${path} が失敗しました（${res.status}）：${msg}`, res.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  get = <T>(path: string) => this.call<T>('GET', path);
  put = <T>(path: string, body: Json | object) => this.call<T>('PUT', path, body);
  post = <T>(path: string, body: Json | object) => this.call<T>('POST', path, body);

  currentUser = () =>
    this.get<{ id: number; email: string; common_name?: string; is_superuser: boolean }>('/api/user/current');

  // この Metabase に固有の ID（site-uuid）。旧と新が同じ Metabase かを見分けるのに使う
  siteUuid = async () => {
    const p = await this.get<{ 'site-uuid'?: string }>('/api/session/properties');
    return p['site-uuid'] ?? '';
  };

  version = async () => {
    const p = await this.get<{ version?: { tag?: string } }>('/api/session/properties');
    return p.version?.tag ?? '';
  };

  databases = async () => {
    const r = await this.get<{ data: Database[] } | Database[]>('/api/database');
    return Array.isArray(r) ? r : r.data;
  };

  metadata = (dbId: number) => this.get<DatabaseMetadata>(`/api/database/${dbId}/metadata?include_hidden=true`);

  syncSchema = (dbId: number) => this.post<unknown>(`/api/database/${dbId}/sync_schema`, {});

  // データソースを使う質問の一覧（中身は 1 件ずつ取り直す）
  cardsOfDatabase = async (dbId: number) => {
    const list = await this.get<Card[]>(`/api/card?f=database&model_id=${dbId}`);
    return list.filter((c) => !c.archived && c.database_id === dbId);
  };

  card = (id: number) => this.get<Card>(`/api/card/${id}`);
  putCard = (id: number, body: object) => this.put<Card>(`/api/card/${id}`, body);

  dashboards = async () => {
    const list = await this.get<Dashboard[]>('/api/dashboard/');
    return list.filter((d) => !d.archived);
  };

  dashboard = (id: number) => this.get<Dashboard>(`/api/dashboard/${id}`);
  putDashboard = (id: number, body: object) => this.put<Dashboard>(`/api/dashboard/${id}`, body);

  putTable = (id: number, body: object) => this.put<unknown>(`/api/table/${id}`, body);
  putField = (id: number, body: object) => this.put<unknown>(`/api/field/${id}`, body);

  permissionGraph = () => this.get<PermissionGraph>('/api/permissions/graph');
  putPermissionGraph = (body: object) => this.put<PermissionGraph>('/api/permissions/graph', body);
  permissionGroups = () => this.get<PermissionGroup[]>('/api/permissions/group');

  // テーブルに付くセグメントとメトリック（v0.48 など）。API がない版では supported: false
  legacyItems = async (kind: LegacyKind): Promise<{ supported: boolean; items: LegacyItem[] }> => {
    try {
      const items = await this.get<LegacyItem[]>(`/api/${kind}`);
      return { supported: true, items: (items ?? []).filter((x) => !x.archived) };
    } catch (e) {
      if (e instanceof MetabaseError && e.status === 404) return { supported: false, items: [] };
      throw e;
    }
  };

  createLegacy = (kind: LegacyKind, body: object) => this.post<LegacyItem>(`/api/${kind}`, body);
  // 作ったあとに付加項目を付ける。理由の文（revision_message）が要る
  updateLegacy = (kind: LegacyKind, id: number, body: object) =>
    this.put<LegacyItem>(`/api/${kind}/${id}`, { ...body, revision_message: '移行で付加項目を設定' });
  // v0.48 では消さずに「アーカイブ」になる。理由の文（revision_message）が要る
  archiveLegacy = (kind: LegacyKind, id: number) =>
    this.call<unknown>('DELETE', `/api/${kind}/${id}?revision_message=${encodeURIComponent('付け替えを元に戻した')}`);

  // 付け替えの前後の実行（executor.ts の runCards）。質問の実行は api/queryRun.ts の runCardQuery に 1 つにまとめてある。
  // つながらない・ログインが切れたなどで実行できなかったときも、ここでは質問ごとのエラーとして返す（付け替えの記録に残す）
  runCard = async (id: number): Promise<RunResult> => {
    try {
      return toRunResult(await runCardQuery(this, id, this.timeoutMs));
    } catch (e) {
      return { status: 'error', rowCount: 0, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
