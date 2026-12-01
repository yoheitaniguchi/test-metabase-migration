// Metabase API の呼び出し口。API キーは x-api-key で送り、どこにも保存しない。

import type {
  Card,
  Dashboard,
  Database,
  DatabaseMetadata,
  Json,
  PermissionGraph,
  PermissionGroup,
  RunResult,
} from '../core/types';

export class MetabaseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class Metabase {
  readonly url: string;
  private readonly apiKey: string;

  constructor(
    url: string,
    apiKey: string,
    private readonly signal: AbortSignal | null = null,
    private readonly timeoutMs = 10 * 60 * 1000,
  ) {
    this.url = url.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  // 「途中で止める」で、待っている呼び出しも止められるようにしたもの
  withSignal = (signal: AbortSignal) => new Metabase(this.url, this.apiKey, signal, this.timeoutMs);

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
      res = await fetch(this.url + path, {
        method,
        headers: { 'x-api-key': this.apiKey, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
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
        );
      throw new MetabaseError(
        `${this.url} に接続できません。URL が正しいか、Metabase が動いているか、この画面を localhost で開いているかを確かめてください`,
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
      if (res.status === 401) msg = 'API キーが正しくありません';
      throw new MetabaseError(`${method} ${path} が失敗しました（${res.status}）：${msg}`, res.status);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  get = <T>(path: string) => this.call<T>('GET', path);
  put = <T>(path: string, body: Json | object) => this.call<T>('PUT', path, body);
  post = <T>(path: string, body: Json | object) => this.call<T>('POST', path, body);

  currentUser = () =>
    this.get<{ id: number; email: string; common_name?: string; is_superuser: boolean }>('/api/user/current');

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

  runCard = async (id: number): Promise<RunResult> => {
    try {
      const r = await this.post<{ status?: string; row_count?: number; error?: string }>(`/api/card/${id}/query`, {});
      return { status: r.status ?? 'error', rowCount: r.row_count ?? 0, ...(r.error ? { error: String(r.error) } : {}) };
    } catch (e) {
      return { status: 'error', rowCount: 0, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
