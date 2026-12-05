// 画面の骨組み（#28）。サイトを選んでつなぎ、どのサイトにつないでいるかを常に出す（F-6）。
// 付け替えの手順（組の選択・確認・実行）は switch/SwitchFlow.tsx、元に戻すは switch/RollbackView.tsx（#29）。
// データソースの一括登録は register/RegisterView.tsx（#30）、構成の出力は configExport/ExportView.tsx（#31）、設定の変更（F-4）は change/ChangeView.tsx（#66）。
// 安全策（docs/tool/safety-measures.md）のうち、骨組みが担うもの：S4・S5・S6（Q4）・S13・S14・S15・S19、R5 の表示

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Metabase } from '../api/metabase';
import { parseBackup, type Backup, type SiteInfo } from '../core/backup';
import { checkSiteIdentity } from '../core/guards';
import type { Site } from '../relay/sites';
import { Notice, readFileText } from '../ui/ui';
import { connectSite, fetchSites, type Credentials } from './connect';
import { canWork, guardUnload, idleWork, leaveBlock, navLocked, reviewConnection, type Connection, type Work } from './session';
import { emptyRollback, RollbackView, type RollbackState } from './switch/RollbackView';
import { mergeRecords } from './switchModel';
import { SwitchFlow } from './switch/SwitchFlow';
import { RegisterView } from './register/RegisterView';
import { ExportView } from './configExport/ExportView';
import { ChangeView } from './change/ChangeView';
import { CheckView } from './check/CheckView';
import { useWork, WorkContext } from './work';

type View = 'connect' | 'register' | 'switch' | 'check' | 'rollback' | 'export' | 'change';

export function App() {
  const [sites, setSites] = useState<Site[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [conn, setConn] = useState<{ mb: Metabase; info: Connection } | null>(null);
  // 前の記録（読み込んだものと、この作業で実行したもの）。サイトの突き合わせ（F-6）と、同じ計画の再実行の確かめ（S3）に使う。
  // 作業用 PC のファイルなので、サイトを切り替えても残す
  const [records, setRecords] = useState<Backup[]>([]);
  const [recordError, setRecordError] = useState('');
  const [work, setWork] = useState<Work>(idleWork);
  const [unsavedExec, setUnsavedExec] = useState(false);
  const [unsavedReg, setUnsavedReg] = useState(false);
  const [unsavedChange, setUnsavedChange] = useState(false); // F-4 の実行記録をまだ保存していない
  const [unsavedSnap, setUnsavedSnap] = useState(false); // 移行前のスナップショットをまだ保存していない（付け替えたあとでは取り直せない）
  const [dbsVersion, setDbsVersion] = useState(0); // 登録したら増やし、付け替えの画面のデータソースの一覧を読み直す
  const [rb, setRb] = useState<RollbackState>(emptyRollback);
  const [view, setView] = useState<View>('connect');
  const [blockedRaw, setBlocked] = useState('');
  // 選んでいるサイト（つなぎ終えたときに、つなぎ始めたサイトのままかを確かめる。F-6）
  const selectedRef = useRef<string | null>(null);
  const [connId, setConnId] = useState(0); // つなぐたびに増やし、付け替えの画面の状態を作り直す

  // この画面でつないだサイト（取り違えがなかったもの）
  const [seen, setSeen] = useState<SiteInfo[]>([]);
  const known = useMemo<SiteInfo[]>(() => [...records.map((r) => r.site).filter((s) => s.name), ...seen], [records, seen]);
  const addRecords = useCallback((bs: Backup[]) => setRecords((rs) => mergeRecords(rs, bs)), []);
  // 前の記録を読み込んだら、つないでいるサイトをもう一度突き合わせる（F-6）
  const info = useMemo<Connection | null>(
    () => (conn ? { ...conn.info, check: checkSiteIdentity({ name: conn.info.site.name, uuid: conn.info.siteUuid || null, url: conn.info.site.url }, known) } : null),
    [conn, known],
  );
  const effective: Work = { ...work, unsaved: work.unsaved || unsavedExec || unsavedReg || unsavedChange || (!!rb.done && !rb.saved) };

  useEffect(() => {
    fetchSites()
      .then((r) => {
        setSites(r.sites);
        setProblem(r.problem);
      })
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, []);

  // 実行中や、実行記録をまだ保存していないときは、ページを閉じる前に確かめる（S5）
  const unloadGuard = guardUnload(effective) || unsavedSnap;
  useEffect(() => {
    if (!unloadGuard) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unloadGuard]);

  // 止めた理由は、止める理由がなくなったら消す（保存したあとに古い知らせを残さない）
  const blocked = blockedRaw && (leaveBlock(effective) || unsavedSnap) ? blockedRaw : '';

  // サイトを離れる（切り替え・ログアウト）。実行中や未保存の記録があれば止める（Q4・S6）。前のサイトのセッションは破棄する。
  // ログアウトの間は、サイトの一覧と画面の移動を止める（応答が遅いときに、二重に呼んだり作業の画面へ移ったりしない）
  const leave = useCallback(async (): Promise<boolean> => {
    const why =
      leaveBlock(effective) ??
      (unsavedSnap ? '移行前のスナップショットをまだ保存していません。保存してから、サイトの切り替えやログアウトをしてください（付け替えたあとでは取り直せません）' : null);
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
    setUnsavedExec(false);
    setUnsavedReg(false);
    setUnsavedChange(false);
    setUnsavedSnap(false);
    setRb(emptyRollback);
    setView('connect');
    return true;
    // effective は work・unsavedExec・rb から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [work, unsavedExec, unsavedReg, unsavedChange, unsavedSnap, rb, conn]);

  const loadRecords = async (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])];
    input.value = '';
    setRecordError('');
    const ok: Backup[] = [];
    const bad: string[] = [];
    for (const f of files) {
      try {
        ok.push(parseBackup(await readFileText(f)));
      } catch (e) {
        bad.push(`${f.name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    addRecords(ok);
    if (bad.length > 0) setRecordError(`読み込めなかった記録があります：${bad.join(' / ')}`);
  };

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
    setConnId((n) => n + 1);
    // 取り違えなくつないだサイトは、この画面の中の突き合わせにも使う（記録がなくても、2 つのサイト定義が同じ Metabase を指していれば止まる。F-6）
    if (c.info.siteUuid && c.info.check.stops.length === 0) setSeen((xs) => [...xs.filter((x) => x.name !== c.info.site.name), { name: c.info.site.name, uuid: c.info.siteUuid, url: c.info.site.url }]);
  };

  const chosen = sites.find((s) => s.name === selected) ?? null;
  // つないでいるときは、つないだサイトを出す（選んでいるサイトと食い違わないように。F-6）
  const site = conn?.info.site ?? chosen;
  const locked = navLocked(work);
  const ready = canWork(info);
  // 作業の画面を開けるか。止める理由が出ても、保存していない結果があれば、保存できるように開ける
  // 画面ごとに分ける：付け替えは実行記録が、元に戻すは元に戻した記録が未保存のときだけ開ける（ほかの画面から書き込みへ進ませない）
  const openSwitch = ready || unsavedExec;
  const openRegister = ready || unsavedReg;
  const openRollback = ready || (!!rb.done && !rb.saved);
  const openCheck = ready || unsavedSnap;
  const openChange = ready || unsavedChange;
  // 前の記録を読み込んで、つないでいるサイトに止める理由が出たら、作業の画面は出さない（F-6）
  const shown: View =
    (view === 'register' && openRegister) || (view === 'switch' && openSwitch) || (view === 'check' && openCheck) || (view === 'rollback' && openRollback) || (view === 'export' && ready) || (view === 'change' && openChange)
      ? view
      : 'connect';

  return (
    <WorkContext.Provider value={{ work, setWork }}>
      <div className="app">
        <SiteBar site={site} conn={info} />
        <div className="layout">
          <aside>
            <div className="brand">Metabase DB 移行支援ツール</div>
            <ol className="nav">
              <li>
                <button className={shown === 'connect' ? 'nav-on' : undefined} disabled={locked} onClick={() => setView('connect')}>
                  <span className={ready ? 'dot dot-done' : 'dot'}>{ready ? '✓' : 1}</span>
                  サイトにつなぐ
                </button>
              </li>
              <li>
                <button className={shown === 'register' ? 'nav-on' : undefined} disabled={locked || !openRegister} onClick={() => setView('register')}>
                  <span className="dot">2</span>
                  データソースの一括登録
                </button>
              </li>
              <li>
                <button className={shown === 'switch' ? 'nav-on' : undefined} disabled={locked || !openSwitch} onClick={() => setView('switch')}>
                  <span className="dot">3</span>
                  データソースの付け替え
                </button>
              </li>
              <li>
                <button className={shown === 'check' ? 'nav-on' : undefined} disabled={locked || !openCheck} onClick={() => setView('check')}>
                  <span className="dot">4</span>
                  移行後の確認
                </button>
              </li>
            </ol>
            <hr />
            <button className={shown === 'rollback' ? 'nav-on nav-plain' : 'nav-plain'} disabled={locked || !openRollback} onClick={() => setView('rollback')}>
              元に戻す
            </button>
            <button className={shown === 'export' ? 'nav-on nav-plain' : 'nav-plain'} disabled={locked || !ready} onClick={() => setView('export')}>
              構成の出力
            </button>
            <button className={shown === 'change' ? 'nav-on nav-plain' : 'nav-plain'} disabled={locked || !openChange} onClick={() => setView('change')}>
              設定の変更（F-4）
            </button>
            {locked && <div className="side-note">{work.running || work.busy}の最中は、ほかの画面へ移れません。</div>}
          </aside>
          <main>
            <div hidden={shown !== 'connect'}>
              <section>
                <h2>サイトにつなぐ</h2>
                <p className="lead">
                  作業は 1 サイトずつ行います。サイトを選び、管理者のアカウントでつないでください。パスワードと API キーはこの画面の中だけで使い、どこにも保存しません。
                </p>
                {loadError && <Notice tone="bad">{loadError}</Notice>}
                {problem && <Notice tone="bad">{problem}</Notice>}
                {/* つないでいるときは、ログアウトのボタンの近くに出す（2 か所に出さない） */}
                {blocked && !conn && <Notice tone="bad">{blocked}</Notice>}
                <SiteList sites={sites} selected={site?.name ?? null} disabled={locked} onChoose={(n) => void choose(n)} />
                {site && (
                  <ConnectPanel
                    key={site.name}
                    site={site}
                    conn={conn && info ? { mb: conn.mb, info } : null}
                    known={known}
                    disabled={locked}
                    blocked={blocked}
                    onConnected={connected}
                    onLogout={() => void leave()}
                  />
                )}
                <h3>前の実行記録（任意）</h3>
                <p className="muted small">
                  前に保存した実行記録を読み込むと、つないだ Metabase が記録のサイトと同じかを突き合わせ（サイトの取り違えを止める）、同じ計画をもう一度実行しないように確かめます。いま使う記録：{records.length} 件（読み込んだものと、この画面で実行・元に戻したもの）
                </p>
                <label className="file">
                  前の実行記録を読み込む
                  <input type="file" accept="application/json" multiple disabled={locked} onChange={(e) => void loadRecords(e.target)} />
                </label>
                {recordError && <Notice tone="bad">{recordError}</Notice>}
              </section>
            </div>
            {/* 前の記録を読み込んで止める理由が出ても、保存していない結果は消さない（画面は出さないが、状態は持ったままにする） */}
            {conn && site && openRegister && (
              <div hidden={shown !== 'register'}>
                <RegisterView key={connId} mb={conn.mb} site={site} siteUuid={conn.info.siteUuid} onUnsaved={setUnsavedReg} onRegistered={() => setDbsVersion((n) => n + 1)} />
              </div>
            )}
            {conn && site && ready && (
              <div hidden={shown !== 'export'}>
                <ExportView key={connId} mb={conn.mb} site={site} siteUuid={conn.info.siteUuid} />
              </div>
            )}
            {conn && site && openChange && (
              <div hidden={shown !== 'change'}>
                <ChangeView key={connId} mb={conn.mb} site={site} siteUuid={conn.info.siteUuid} onUnsaved={setUnsavedChange} />
              </div>
            )}
            {conn && site && openSwitch && (
                <div hidden={shown !== 'switch'}>
                  <SwitchFlow
                    key={connId}
                    mb={conn.mb}
                    site={site}
                    siteUuid={conn.info.siteUuid}
                    records={records}
                    dbsVersion={dbsVersion}
                    onExecuted={(b) => addRecords([b])}
                    onUnsaved={setUnsavedExec}
                    canRollback={ready}
                    onRollback={(b) => {
                      setRb({ record: b, done: null, saved: false });
                      setView('rollback');
                    }}
                  />
                </div>
            )}
            {conn && site && openCheck && (
              <div hidden={shown !== 'check'}>
                <CheckView key={connId} mb={conn.mb} site={site} siteUuid={conn.info.siteUuid} onUnsaved={setUnsavedSnap} />
              </div>
            )}
            {conn && site && openRollback && (
                <div hidden={shown !== 'rollback'}>
                  <RollbackView
                    key={connId}
                    mb={conn.mb}
                    site={site}
                    siteUuid={conn.info.siteUuid}
                    state={rb}
                    onState={(s) => {
                      setRb(s);
                      if (s.done) addRecords([s.done]);
                    }}
                    onLoaded={(b) => addRecords([b])}
                  />
                </div>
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
        {r.stops.length === 0 && <Notice tone="ok">このサイトで作業できます。「データソースの一括登録」か「データソースの付け替え」へ進んでください。</Notice>}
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
