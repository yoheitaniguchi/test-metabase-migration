// ステップ 0：Metabase につなぐ

import { useId, useState } from 'react';
import { Metabase } from '../api/metabase';
import { SWITCH_PROXY, type Proxy } from '../proxy';
import { Notice } from '../ui';

export interface Connection {
  mb: Metabase;
  user: { email: string; common_name?: string; is_superuser: boolean };
  version: string;
  siteUuid: string; // この Metabase に固有の ID（取れなければ空）
}

// 確かめた版。v0.48.5（ログインでつなぐ）と v0.65.7.4（API キーでつなぐ）
export const TESTED_VERSIONS = ['v0.48.5', 'v0.65'];

type Method = 'password' | 'api-key';

export function Connect({
  conn,
  onConnected,
  onDisconnect,
  proxy = SWITCH_PROXY,
  title = 'Metabase につなぐ',
  lead = '管理者のアカウントで Metabase につなぎます。パスワードと API キーはこの画面の中だけで使い、どこにも保存しません。',
  headingLevel = 2,
}: {
  conn: Connection | null;
  onConnected: (c: Connection) => void;
  onDisconnect: () => void;
  proxy?: Proxy;
  title?: string;
  lead?: string;
  headingLevel?: 2 | 3;
}) {
  const PROXY_TARGET = proxy.target;
  const radioName = useId(); // 1 画面に 2 つ並ぶので、ラジオボタンの組を分ける
  const [url, setUrl] = useState(PROXY_TARGET || conn?.mb.url || 'http://localhost:3000');
  const [method, setMethod] = useState<Method>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 中継を使うときは、呼び出し先を画面と同じ場所にする（URL は中継の先に決まる）
  const target = (PROXY_TARGET || url).trim();
  const base = PROXY_TARGET ? proxy.path : null;
  const ready = !!target && (method === 'password' ? !!email && !!password : !!key);

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      const mb =
        method === 'password'
          ? await Metabase.login(target, base, email.trim(), password)
          : new Metabase(target, { kind: 'api-key', key: key.trim() }, base);
      setPassword('');
      setKey('');
      try {
        const [user, version, siteUuid] = await Promise.all([mb.currentUser(), mb.version(), mb.siteUuid().catch(() => '')]);
        onConnected({ mb, user, version, siteUuid });
      } catch (e) {
        await mb.logout();
        throw e;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (conn) await conn.mb.logout();
    onDisconnect();
  };

  const tested = conn ? TESTED_VERSIONS.some((v) => conn.version.startsWith(v)) : true;

  return (
    <section>
      {headingLevel === 2 ? <h2>{title}</h2> : <h3>{title}</h3>}
      <p className="lead">{lead}</p>
      {PROXY_TARGET ? (
        <Notice tone="info">
          開発サーバーの中継を通して {PROXY_TARGET} につなぎます（起動したときの {proxy.envName}）。別の Metabase につなぐときは、{proxy.envName} を変えて起動し直してください。
        </Notice>
      ) : (
        <Notice tone="info">
          v0.48 などの Metabase は、この画面（localhost）からの呼び出しを許していません。つながらないときは、{proxy.envName} を付けて開発サーバーを起動し直してください（README）。
        </Notice>
      )}
      <div className="form">
        <label>
          Metabase の URL
          <input
            value={target}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://metabase.example.com"
            disabled={!!PROXY_TARGET || !!conn}
          />
        </label>
        <fieldset className="radio-row" disabled={!!conn}>
          <legend>つなぎ方</legend>
          <label>
            <input type="radio" name={radioName} checked={method === 'password'} onChange={() => setMethod('password')} />
            メールアドレスとパスワード（v0.48 など、API キーのない版）
          </label>
          <label>
            <input type="radio" name={radioName} checked={method === 'api-key'} onChange={() => setMethod('api-key')} />
            API キー（v0.49 以降）
          </label>
        </fieldset>
        {method === 'password' ? (
          <>
            <label>
              管理者のメールアドレス
              <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" disabled={!!conn} />
            </label>
            <label>
              パスワード
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                disabled={!!conn}
              />
            </label>
          </>
        ) : (
          <label>
            API キー
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" placeholder="mb_..." disabled={!!conn} />
          </label>
        )}
        <div>
          {conn ? (
            <button onClick={disconnect}>{conn.mb.auth.kind === 'session' ? 'ログアウトする' : '切断する'}</button>
          ) : (
            <button className="primary" onClick={connect} disabled={busy || !ready}>
              {busy ? 'つないでいます…' : 'つなぐ'}
            </button>
          )}
        </div>
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {conn && (
        <>
          <table className="kv">
            <tbody>
              <tr>
                <th>つないだ人</th>
                <td>
                  {conn.user.common_name} （{conn.user.email}）
                </td>
              </tr>
              <tr>
                <th>管理者か</th>
                <td>{conn.user.is_superuser ? 'はい' : 'いいえ'}</td>
              </tr>
              <tr>
                <th>Metabase の版</th>
                <td>{conn.version}</td>
              </tr>
            </tbody>
          </table>
          {!conn.user.is_superuser && <Notice tone="bad">管理者ではありません。管理者グループのアカウント（または API キー）でつないでください。</Notice>}
          {conn.user.is_superuser && !tested && (
            <Notice tone="warn">
              この画面は {TESTED_VERSIONS.join('・')} で確かめています。版が違うので、ステップ 4 の中身をよく確かめてから実行してください。
            </Notice>
          )}
        </>
      )}
    </section>
  );
}
