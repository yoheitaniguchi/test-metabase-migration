// ステップ 0：Metabase につなぐ

import { useState } from 'react';
import { Metabase } from '../api/metabase';
import { Notice } from '../ui';

export interface Connection {
  mb: Metabase;
  user: { email: string; common_name?: string; is_superuser: boolean };
  version: string;
}

export const TESTED_VERSION = 'v0.65';

export function Connect({ conn, onConnected }: { conn: Connection | null; onConnected: (c: Connection) => void }) {
  const [url, setUrl] = useState(conn?.mb.url ?? 'http://localhost:3000');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      const mb = new Metabase(url.trim(), key.trim());
      const [user, version] = await Promise.all([mb.currentUser(), mb.version()]);
      onConnected({ mb, user, version });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2>Metabase につなぐ</h2>
      <p className="lead">管理者の API キーで、Metabase につなぎます。API キーはこの画面の中だけで使い、どこにも保存しません。</p>
      <div className="form">
        <label>
          Metabase の URL
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://metabase.example.com" />
        </label>
        <label>
          API キー
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" placeholder="mb_..." />
        </label>
        <div>
          <button className="primary" onClick={connect} disabled={busy || !url || !key}>
            {busy ? 'つないでいます…' : 'つなぐ'}
          </button>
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
          {!conn.user.is_superuser && <Notice tone="bad">管理者ではありません。管理者グループの API キーを使ってください。</Notice>}
          {conn.user.is_superuser && !conn.version.startsWith(TESTED_VERSION) && (
            <Notice tone="warn">
              この画面は {TESTED_VERSION} 系で確かめています。版が違うので、ステップ 4 の中身をよく確かめてから実行してください。
            </Notice>
          )}
        </>
      )}
    </section>
  );
}
