// ステップ 5：実行する（書き換える前の記録を保存してから）

import { useRef, useState } from 'react';
import { execute, runCards, type Progress } from '../api/execute';
import type { Metabase } from '../api/metabase';
import { makeBackup, type Backup, type ExecutionLog, type MigrationPlan } from '../core/backup';
import { Badge, Counts, Notice, downloadJson, stamp } from '../ui';

export function ResultTables({ log }: { log: ExecutionLog }) {
  const failed = log.items.filter((i) => !i.ok);
  const diff = log.runs.filter((r) => !r.same);
  return (
    <>
      <Counts
        items={[
          ['送った件数', log.items.length],
          ['失敗', failed.length],
          ['実行して比べた質問', log.runs.length],
          ['結果が変わった質問', diff.length],
        ]}
      />
      {failed.length === 0 ? <Notice tone="ok">すべて送れました。</Notice> : <Notice tone="bad">{failed.length} 件が失敗しました。下の表で内容を確かめてください。</Notice>}
      {log.runs.length > 0 &&
        (diff.length === 0 ? (
          <Notice tone="ok">書き換えた質問は、すべて前と同じ結果（成功かどうかと行数）でした。</Notice>
        ) : (
          <Notice tone="warn">{diff.length} 件の質問で結果が変わりました。新データソースのデータが旧と違うのか、書き換えの問題かを確かめてください。</Notice>
        ))}
      <h3>質問の実行結果の比べ</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>ID</th>
            <th>名前</th>
            <th>前</th>
            <th>後</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {log.runs.map((r) => (
            <tr key={r.id}>
              <td className="num">{r.id}</td>
              <td>{r.name}</td>
              <td>{r.before ? `${r.before.status}・${r.before.rowCount} 行` : '―'}</td>
              <td>
                {r.after ? `${r.after.status}・${r.after.rowCount} 行` : '―'}
                {r.after?.error && <div className="small muted">{r.after.error.slice(0, 200)}</div>}
              </td>
              <td>{r.same ? <Badge tone="ok">同じ</Badge> : <Badge tone="warn">違う</Badge>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>送った内容</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>種類</th>
            <th>ID</th>
            <th>名前</th>
            <th>結果</th>
          </tr>
        </thead>
        <tbody>
          {log.items.map((i, n) => (
            <tr key={n}>
              <td>{i.kind}</td>
              <td className="num">{i.id}</td>
              <td>{i.name}</td>
              <td>{i.ok ? <Badge tone="ok">成功</Badge> : <span className="small">{i.error}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function ProgressBar({ p }: { p: Progress | null }) {
  if (!p) return null;
  const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
  return (
    <div className="progress" role="status">
      <div>
        {p.phase}：{p.done} / {p.total}
      </div>
      <div className="bar">
        <div style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Execute({
  mb,
  plan,
  oldDb,
  newDb,
  onDone,
}: {
  mb: Metabase;
  plan: MigrationPlan;
  oldDb: { id: number; name: string };
  newDb: { id: number; name: string };
  onDone: () => void;
}) {
  const [backup, setBackup] = useState<Backup | null>(null);
  const [confirm, setConfirm] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [log, setLog] = useState<ExecutionLog | null>(null);
  const [error, setError] = useState('');
  const stop = useRef(false);

  const total = plan.cards.length + plan.dashboards.length + plan.meta.length + plan.permissions.length;
  const save = () => {
    const b = makeBackup(plan, mb.url, oldDb, newDb, new Date());
    downloadJson(`before-switch-${oldDb.id}-to-${newDb.id}-${stamp()}.json`, b);
    setBackup(b);
  };

  const run = async () => {
    if (!backup) return;
    setRunning(true);
    setError('');
    stop.current = false;
    const o = { onProgress: setProgress, shouldStop: () => stop.current };
    try {
      const ids = plan.cards.map((p) => p.card.id);
      const before = await runCards(mb, ids, '書き換える前の実行', o);
      const result = await execute(mb, plan, newDb.id, before, o);
      setLog(result);
      const withResults: Backup = { ...backup, results: result };
      setBackup(withResults);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <section>
      <h2>実行</h2>
      {!log && (
        <>
          <p className="lead">
            「{oldDb.name}」を使っている質問・ダッシュボード・メタデータ・権限を、「{newDb.name}」へ向け直します。旧データソースの登録は消しません。
          </p>
          <Counts
            items={[
              ['質問', plan.cards.length],
              ['ダッシュボード', plan.dashboards.length],
              ['メタデータ', plan.meta.length],
              ['権限のグループ', plan.permissions.length],
            ]}
          />
          <ol className="steps-list">
            <li>
              <div>書き換える前の定義を JSON で保存します。「元に戻す」で使うので、なくさないでください。</div>
              <button onClick={save} disabled={running || total === 0}>
                書き換える前の記録を保存
              </button>
              {backup && <Badge tone="ok">保存しました</Badge>}
            </li>
            <li>
              <div>
                確認のため、<b>実行</b> と入力してください。
              </div>
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="確認の入力" disabled={!backup || running} />
            </li>
            <li>
              <div>書き換える前に対象の質問を実行して結果を記録し、書き換えたあとにもう一度実行して比べます。</div>
              <button className="danger" onClick={run} disabled={!backup || confirm !== '実行' || running || total === 0}>
                {running ? '実行しています…' : '実行する'}
              </button>
              {running && (
                <button onClick={() => (stop.current = true)} className="secondary">
                  途中で止める
                </button>
              )}
            </li>
          </ol>
          {total === 0 && <Notice tone="info">書き換えるものがありません。</Notice>}
        </>
      )}
      <ProgressBar p={running ? progress : null} />
      {error && <Notice tone="bad">{error}</Notice>}
      {log && backup && (
        <>
          <div className="actions">
            <button className="primary" onClick={() => downloadJson(`switch-result-${oldDb.id}-to-${newDb.id}-${stamp()}.json`, backup)}>
              記録と結果を JSON で保存（元に戻すときに使う）
            </button>
          </div>
          <ResultTables log={log} />
        </>
      )}
    </section>
  );
}
