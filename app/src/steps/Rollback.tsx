// 元に戻す：保存した「書き換える前の記録」を読み込み、書き換える前の定義で送り直す

import { useRef, useState } from 'react';
import { rollback, type Progress } from '../api/execute';
import type { Metabase } from '../api/metabase';
import { parseBackup, type Backup, type ExecutionLog } from '../core/backup';
import { Counts, Notice, readFileText } from '../ui';
import { ProgressBar, ResultTables } from './Execute';

export function Rollback({ mb }: { mb: Metabase | null }) {
  const [backup, setBackup] = useState<Backup | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [log, setLog] = useState<ExecutionLog | null>(null);
  const stop = useRef(false);

  const load = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setLog(null);
    try {
      setBackup(parseBackup(await readFileText(file)));
    } catch (e) {
      setBackup(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const run = async () => {
    if (!mb || !backup) return;
    setRunning(true);
    stop.current = false;
    try {
      setLog(await rollback(mb, backup, { onProgress: setProgress, shouldStop: () => stop.current }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  const otherServer = backup && mb && backup.metabaseUrl.replace(/\/+$/, '') !== mb.url;

  return (
    <section>
      <h2>元に戻す</h2>
      <p className="lead">ステップ 5 で保存した JSON を読み込み、書き換えた質問・ダッシュボード・メタデータ・権限を、書き換える前の定義に戻します。</p>
      {!mb && <Notice tone="warn">先にステップ 0 で Metabase につないでください。</Notice>}
      <label className="file">
        保存した JSON を読み込む
        <input type="file" accept="application/json" onChange={(e) => load(e.target.files?.[0])} />
      </label>
      {error && <Notice tone="bad">{error}</Notice>}
      {backup && !log && (
        <>
          <Notice tone="info">
            {new Date(backup.createdAt).toLocaleString('ja-JP')} に保存した記録です。「{backup.oldDb.name}」から「{backup.newDb.name}」への付け替えを戻します。
          </Notice>
          {otherServer && <Notice tone="bad">この記録は別の Metabase（{backup.metabaseUrl}）のものです。つないでいる Metabase を確かめてください。</Notice>}
          <Counts
            items={[
              ['質問', backup.cards.length],
              ['ダッシュボード', backup.dashboards.length],
              ['メタデータ', backup.meta.length],
              ['権限のグループ', backup.permissions.length],
            ]}
          />
          <div className="form inline">
            <label>
              確認のため <b>元に戻す</b> と入力
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={running} />
            </label>
            <button className="danger" disabled={!mb || confirm !== '元に戻す' || running || !!otherServer} onClick={run}>
              {running ? '戻しています…' : '元に戻す'}
            </button>
            {running && (
              <button className="secondary" onClick={() => (stop.current = true)}>
                途中で止める
              </button>
            )}
          </div>
        </>
      )}
      <ProgressBar p={running ? progress : null} />
      {log && <ResultTables log={log} />}
    </section>
  );
}
