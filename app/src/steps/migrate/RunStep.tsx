// 環境の移行 ステップ 5：実行（新環境に登録する）。進み具合とログを見せ、終わったら移行の記録を保存する

import { useEffect, useRef, useState } from 'react';
import { STAGES } from '../../api/migrate/importNew';
import type { RunLog } from '../../core/migrate/record';
import { Counts, Notice } from '../../ui';

export function RunStep({
  canRun,
  running,
  stopping,
  stage,
  current,
  lastRun,
  counts,
  onRun,
  onStop,
  onSaveRecord,
  recordSaved,
}: {
  canRun: boolean;
  running: boolean;
  stopping: boolean;
  stage: number; // 1〜9、0 はまだ
  current: RunLog | null; // 実行中のログ
  lastRun: RunLog | null;
  counts: [string, number][];
  onRun: () => void;
  onStop: () => void;
  onSaveRecord: () => void;
  recordSaved: boolean;
}) {
  const [agree, setAgree] = useState(false);
  const logBox = useRef<HTMLPreElement>(null);
  const run = current ?? lastRun;
  const lines = run?.log.length ?? 0;
  // ログが増えたら、いちばん下を見せる
  useEffect(() => {
    if (logBox.current) logBox.current.scrollTop = logBox.current.scrollHeight;
  }, [lines]);

  return (
    <section>
      <h2>実行</h2>
      <p className="lead">
        新環境に、旧環境の中身を作ります。作ったものは移行の記録（ID の対応表）に入り、終わったとき・止めたときに記録の JSON を保存します。止めたあとや失敗したあとは、もう一度「実行」を押すと、済んだものを飛ばして続きから作ります。
      </p>
      <div className="box">
        <label className="file">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={running} />
          新環境に書き込みます。新環境の内部 DB のバックアップを取ってあります（手順書）
        </label>
        <div className="actions">
          <button className="primary" onClick={onRun} disabled={!canRun || !agree || running}>
            {running ? '実行しています…' : lastRun ? '続きから実行する' : '実行する'}
          </button>
          {running && (
            <button onClick={onStop} disabled={stopping}>
              {stopping ? '止めています（今の登録が終わるのを待っています）…' : '途中で止める'}
            </button>
          )}
          <button onClick={onSaveRecord} disabled={running || !lastRun}>
            移行の記録を保存{recordSaved || !lastRun ? '' : '（まだ保存していません）'}
          </button>
        </div>
      </div>

      {(running || run) && (
        <>
          <ol className="stages">
            {STAGES.map((s, i) => {
              const n = i + 1;
              const state = running ? (n < stage ? 'done' : n === stage ? 'now' : '') : run?.result === 'done' ? 'done' : n < stage ? 'done' : n === stage ? 'stopped' : '';
              return (
                <li key={s} className={state ? `stage-${state}` : undefined}>
                  {n}. {s}
                </li>
              );
            })}
          </ol>
          {!running && run && <RunResult run={run} />}
          <Counts items={counts} />
          <h3>ログ</h3>
          <pre className="log" ref={logBox}>
            {run?.log.join('\n')}
          </pre>
          {!running && run && run.warnings.length > 0 && (
            <>
              <h3>注意（{run.warnings.length} 件）</h3>
              <ul className="small warnings">
                {run.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

function RunResult({ run }: { run: RunLog }) {
  if (run.result === 'done')
    return (
      <Notice tone={run.warnings.length ? 'warn' : 'ok'}>
        最後まで実行しました{run.warnings.length ? `。注意が ${run.warnings.length} 件あります（下の一覧）` : '。注意はありません'}。次の「確認」で、新環境の質問を実行して確かめます。
      </Notice>
    );
  if (run.result === 'stopped') return <Notice tone="warn">途中で止めました。「続きから実行する」で、済んだものを飛ばして続けられます。</Notice>;
  return (
    <Notice tone="bad">
      途中で失敗しました：{run.error}
      <br />
      原因を直してから「続きから実行する」を押すと、済んだものを飛ばして続けます。
    </Notice>
  );
}
