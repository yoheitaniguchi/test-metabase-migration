// 元に戻す：保存した「書き換える前の記録」を読み込み、書き換える前の定義で送り直す

import { useRef, useState } from 'react';
import { rollback, type Progress } from '../api/execute';
import type { Metabase } from '../api/metabase';
import { parseBackup, type Backup, type ExecutionLog } from '../core/backup';
import { Counts, Notice, readFileText } from '../ui';
import { ProgressBar, ResultTables } from './Execute';

export interface RollbackState {
  backup: Backup | null;
  log: ExecutionLog | null;
}

// 読み込んだ記録と結果は App が持つ（画面を移っても消えないように。戻している間は移れない）
export function Rollback({
  mb,
  state,
  onState,
  onRunning,
}: {
  mb: Metabase | null; // 管理者でつないだときだけ渡る
  state: RollbackState;
  onState: (s: RollbackState) => void;
  onRunning: (running: boolean) => void;
}) {
  const { backup, log } = state;
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const stop = useRef<AbortController | null>(null);

  const load = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!file) return;
    setError('');
    setConfirm('');
    try {
      onState({ backup: parseBackup(await readFileText(file)), log: null });
    } catch (e) {
      onState({ backup: null, log: null });
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const run = async () => {
    if (!mb || !backup) return;
    const ctrl = new AbortController();
    stop.current = ctrl;
    setRunning(true);
    onRunning(true);
    setError('');
    try {
      const r = await rollback(mb.withSignal(ctrl.signal), backup, {
        onProgress: setProgress,
        shouldStop: () => ctrl.signal.aborted,
      });
      onState({ backup, log: r });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      stop.current = null;
      setRunning(false);
      onRunning(false);
    }
  };

  const otherServer = backup && mb && backup.metabaseUrl.replace(/\/+$/, '') !== mb.url;

  return (
    <section>
      <h2>元に戻す</h2>
      <p className="lead">ステップ 5 で保存した JSON を読み込み、書き換えた質問・ダッシュボード・メタデータ・権限を、書き換える前の定義に戻します。</p>
      {!mb && <Notice tone="warn">先にステップ 0 で、管理者として Metabase につないでください。</Notice>}
      <label className="file">
        保存した JSON を読み込む
        <input type="file" accept="application/json" disabled={running} onChange={(e) => load(e.target)} />
      </label>
      {error && <Notice tone="bad">{error}</Notice>}
      {backup && !log && (
        <>
          <Notice tone="info">
            {new Date(backup.createdAt).toLocaleString('ja-JP')} に保存した記録です。「{backup.oldDb.name}」から「{backup.newDb.name}」への付け替えを戻します。
          </Notice>
          {!backup.results && (
            <Notice tone="warn">
              実行の結果を含まない記録です（実行の前に保存したもの）。付け替えで新のテーブルにセグメント・メトリックを作った場合、それは外せないので、戻したあとに 管理 &gt; テーブル・メタデータ で外してください。
            </Notice>
          )}
          {(backup.results?.created?.length ?? 0) > 0 && (
            <Notice tone="info">付け替えで新のテーブルに作ったセグメント・メトリック {backup.results?.created?.length} 件も外します（アーカイブ）。</Notice>
          )}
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
              <button className="secondary" onClick={() => stop.current?.abort()}>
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
