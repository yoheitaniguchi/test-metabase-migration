// 画面の骨組み（#28）。サイトを選んでつなぎ、どのサイトにつないでいるかを常に出す（F-6）。
// 付け替えの手順（組の選択・確認・実行・元に戻す）は #29 でここに載せる。
// 安全策（docs/tool/safety-measures.md）のうち、骨組みが担うもの：S4・S5・S6（Q4）・S13・S14・S15・S19、R5 の表示

import { createContext, useCallback, useContext, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { Metabase } from '../api/metabase';
import type { SiteInfo } from '../core/backup';
import type { Site } from '../relay/sites';
import { Notice } from '../ui/ui';
import { connectSite, fetchSites, type Credentials } from './connect';
import { canWork, guardUnload, idleWork, leaveBlock, navLocked, reviewConnection, type Connection, type Work } from './session';

// 書き込みの作業の状態を、各画面から知らせる（実行中・未保存など）
export const WorkContext = createContext<{ work: Work; setWork: Dispatch<SetStateAction<Work>> }>({ work: idleWork, setWork: () => {} });
export const useWork = () => useContext(WorkContext);

type View = 'connect' | 'switch';

export function App() {
  const [sites, setSites] = useState<Site[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [conn, setConn] = useState<{ mb: Metabase; info: Connection } | null>(null);
  // 前の記録にあるサイト（site-uuid の突き合わせ。記録の読み込みは #29 で足す）
  const [known] = useState<SiteInfo[]>([]);
  const [work, setWork] = useState<Work>(idleWork);
  const [view, setView] = useState<View>('connect');
  const [blockedRaw, setBlocked] = useState('');
  // 選んでいるサイト（つなぎ終えたときに、つなぎ始めたサイトのままかを確かめる。F-6）
  const selectedRef = useRef<string | null>(null);

  useEffect(() => {
    fetchSites()
      .then((r) => {
        setSites(r.sites);
        setProblem(r.problem);
      })
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, []);

  // 実行中や、実行記録をまだ保存していないときは、ページを閉じる前に確かめる（S5）
  const unloadGuard = guardUnload(work);
  useEffect(() => {
    if (!unloadGuard) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unloadGuard]);

  // 止めた理由は、止める理由がなくなったら消す（保存したあとに古い知らせを残さない）
  const blocked = blockedRaw && leaveBlock(work) ? blockedRaw : '';

  // サイトを離れる（切り替え・ログアウト）。実行中や未保存の記録があれば止める（Q4・S6）。前のサイトのセッションは破棄する。
  // ログアウトの間は、サイトの一覧と画面の移動を止める（応答が遅いときに、二重に呼んだり作業の画面へ移ったりしない）
  const leave = useCallback(async (): Promise<boolean> => {
    const why = leaveBlock(work);
    if (why) {
      setBlocked(why);
      return false;
    }
    setBlocked('');
    if (conn) {
      setWork((w) => ({ ...w, busy: 'ログアウト' }));
      await conn.mb.logout().catch(() => {});
      setWork((w) => ({ ...w, busy: '' }));
    }
    setConn(null);
    setView('connect');
    return true;
  }, [work, conn]);

  const choose = async (name: string) => {
    if (name === selected) return;
    if (await leave()) {
      selectedRef.current = name;
      setSelected(name);
    }
  };

  // つなぎ終えたとき、つなぎ始めたサイトをまだ選んでいなければ、そのセッションは使わずに閉じる（F-6）
  const connected = (c: { mb: Metabase; info: Connection }) => {
    if (c.info.site.name !== selectedRef.current) {
      void c.mb.logout().catch(() => {});
      return;
    }
    setConn(c);
  };

  const chosen = sites.find((s) => s.name === selected) ?? null;
  // つないでいるときは、つないだサイトを出す（選んでいるサイトと食い違わないように。F-6）
  const site = conn?.info.site ?? chosen;
  const locked = navLocked(work);
  const ready = canWork(conn?.info ?? null);

  return (
    <WorkContext.Provider value={{ work, setWork }}>
      <div className="app">
        <SiteBar site={site} conn={conn?.info ?? null} />
        <div className="layout">
          <aside>
            <div className="brand">Metabase DB 移行支援ツール</div>
            <ol className="nav">
              <li>
                <button className={view === 'connect' ? 'nav-on' : undefined} disabled={locked} onClick={() => setView('connect')}>
                  <span className={ready ? 'dot dot-done' : 'dot'}>{ready ? '✓' : 1}</span>
                  サイトにつなぐ
                </button>
              </li>
              <li>
                <button className={view === 'switch' ? 'nav-on' : undefined} disabled={locked || !ready} onClick={() => setView('switch')}>
                  <span className="dot">2</span>
                  データソースの付け替え
                </button>
              </li>
            </ol>
            {locked && <div className="side-note">{work.running || work.busy}の最中は、ほかの画面へ移れません。</div>}
          </aside>
          <main>
            {view === 'connect' ? (
              <section>
                <h2>サイトにつなぐ</h2>
                <p className="lead">
                  作業は 1 サイトずつ行います。サイトを選び、管理者のアカウントでつないでください。パスワードと API キーはこの画面の中だけで使い、どこにも保存しません。
                </p>
                {loadError && <Notice tone="bad">{loadError}</Notice>}
                {problem && <Notice tone="bad">{problem}</Notice>}
                {blocked && <Notice tone="bad">{blocked}</Notice>}
                <SiteList sites={sites} selected={site?.name ?? null} disabled={locked} onChoose={(n) => void choose(n)} />
                {site && (
                  <ConnectPanel
                    key={site.name}
                    site={site}
                    conn={conn}
                    known={known}
                    disabled={locked}
                    blocked={blocked}
                    onConnected={connected}
                    onLogout={() => void leave()}
                  />
                )}
              </section>
            ) : (
              <section>
                <h2>データソースの付け替え</h2>
                <Notice tone="info">付け替えの手順の画面は、次の作業（#29）で載せます。</Notice>
              </section>
            )}
          </main>
        </div>
      </div>
    </WorkContext.Provider>
  );
}

// どの画面でも、上に環境区分とサイト名を出す（F-6）
export function SiteBar({ site, conn }: { site: Site | null; conn: Connection | null }) {
  if (!site)
    return (
      <header className="sitebar sitebar-none" role="banner">
        サイトを選んでいません
      </header>
    );
  return (
    <header className={site.environment === '本番' ? 'sitebar sitebar-prod' : 'sitebar'} role="banner" aria-label="つないでいるサイト">
      <span className={`env env-${site.environment}`}>{site.environment}</span>
      <span className="sitebar-name">{site.name}</span>
      <span className="muted small">{site.url}</span>
      <span className="muted small">
        {conn ? `つないでいます：${conn.user.email}${conn.via === 'api-key' ? '（API キー・未検証）' : ''}` : 'まだつないでいません'}
      </span>
    </header>
  );
}

function SiteList({ sites, selected, disabled, onChoose }: { sites: Site[]; selected: string | null; disabled: boolean; onChoose: (name: string) => void }) {
  if (sites.length === 0) return null;
  return (
    <div className="site-list" role="group" aria-label="サイト">
      {sites.map((s) => (
        <button key={s.name} className="site-choice" aria-pressed={s.name === selected} disabled={disabled} onClick={() => onChoose(s.name)}>
          <span className={`env env-${s.environment}`}>{s.environment}</span>
          <strong>{s.name}</strong>
          <span className="site-url">{s.url}</span>
        </button>
      ))}
    </div>
  );
}

function ConnectPanel({
  site,
  conn,
  known,
  disabled,
  blocked,
  onConnected,
  onLogout,
}: {
  site: Site;
  conn: { mb: Metabase; info: Connection } | null;
  known: SiteInfo[];
  disabled: boolean;
  blocked: string; // ログアウトを止めた理由（ボタンの近くにも出す）
  onConnected: (c: { mb: Metabase; info: Connection }) => void;
  onLogout: () => void;
}) {
  const { setWork } = useWork();
  const live = useRef(true); // この画面を閉じたあとにつなぎ終えたら、そのセッションは閉じる
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [via, setVia] = useState<Credentials['via']>('session');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = via === 'session' ? !!email && !!password : !!key;

  const connect = async () => {
    if (busy || !ready || disabled) return;
    setBusy(true);
    // つないでいる間は、サイトの一覧と画面の移動を止める（つなぎ終える前にサイトを切り替えない。F-6）
    setWork((w) => ({ ...w, busy: 'サイトへの接続' }));
    setError('');
    const cred: Credentials = via === 'session' ? { via, email, password } : { via, key };
    // 認証情報は、送ったらすぐ入力欄から消す（S15）
    setPassword('');
    setKey('');
    try {
      const r = await connectSite(site, cred, known);
      if (live.current) onConnected({ mb: r.mb, info: r.conn });
      else void r.mb.logout().catch(() => {});
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWork((w) => ({ ...w, busy: '' }));
      if (live.current) setBusy(false);
    }
  };

  if (conn) {
    const r = reviewConnection(conn.info);
    return (
      <>
        <h3>つないだ先</h3>
        <table className="kv">
          <tbody>
            <tr>
              <th>サイト</th>
              <td>
                {site.name}（{site.environment}）
              </td>
            </tr>
            <tr>
              <th>つないだ人</th>
              <td>
                {conn.info.user.common_name} （{conn.info.user.email}）{conn.info.via === 'api-key' ? '・API キー' : ''}
              </td>
            </tr>
            <tr>
              <th>管理者か</th>
              <td>{conn.info.user.is_superuser ? 'はい' : 'いいえ'}</td>
            </tr>
            <tr>
              <th>Metabase の版</th>
              <td>{conn.info.version}</td>
            </tr>
            <tr>
              <th>site-uuid</th>
              <td>{conn.info.siteUuid || '（取れませんでした）'}</td>
            </tr>
          </tbody>
        </table>
        {r.stops.map((s) => (
          <Notice key={s} tone="bad">
            {s}
          </Notice>
        ))}
        {r.warnings.map((s) => (
          <Notice key={s} tone="warn">
            {s}
          </Notice>
        ))}
        {r.stops.length === 0 && <Notice tone="ok">このサイトで作業できます。「データソースの付け替え」へ進んでください。</Notice>}
        {blocked && <Notice tone="bad">{blocked}</Notice>}
        <div className="actions">
          <button onClick={onLogout} disabled={disabled}>
            {conn.info.via === 'session' ? 'ログアウトする' : '切断する'}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <h3>「{site.name}」につなぐ</h3>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        <fieldset className="radio-row">
          <legend>つなぎ方</legend>
          <label>
            <input type="radio" name="via" checked={via === 'session'} onChange={() => setVia('session')} />
            メールアドレスとパスワード
          </label>
          <label>
            <input type="radio" name="via" checked={via === 'api-key'} onChange={() => setVia('api-key')} />
            API キー（v0.49 以降。未検証）
          </label>
        </fieldset>
        {via === 'session' ? (
          <>
            <label>
              管理者のメールアドレス
              <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" />
            </label>
            <label>
              パスワード
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>
          </>
        ) : (
          <label>
            API キー
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" placeholder="mb_..." />
          </label>
        )}
        <div>
          <button type="submit" className="primary" disabled={busy || !ready || disabled}>
            {busy ? 'つないでいます…' : 'つなぐ'}
          </button>
        </div>
      </form>
      {error && <Notice tone="bad">{error}</Notice>}
    </>
  );
}
