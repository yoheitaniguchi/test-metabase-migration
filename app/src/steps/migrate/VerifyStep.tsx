// 環境の移行 ステップ 6：確認（Python の verify と同じ）。新環境で移した質問を実行し、旧環境で記録した行数と比べる

import { useRef, useState } from 'react';
import type { Metabase } from '../../api/metabase';
import { verifyNew, verifyReport, type CardCheck, type VerifyResult } from '../../api/migrate/verifyNew';
import type { ExportBundle } from '../../core/migrate/bundle';
import type { IdMap } from '../../core/migrate/idmap';
import type { JsonObject } from '../../core/types';
import { Badge, Counts, Notice, downloadJson, stamp } from '../../ui';

const MARK: Record<CardCheck['mark'], [string, 'ok' | 'warn' | 'bad' | 'info']> = {
  ok: ['OK', 'ok'],
  diff: ['行数の差あり', 'warn'],
  'both-failed': ['旧でも失敗', 'info'],
  ng: ['失敗', 'bad'],
};

const runText = (r: JsonObject | null) =>
  !r ? '―' : r['status'] === 'completed' ? `${String(r['row_count'])} 行` : `${String(r['status'])}：${String(r['error'] ?? '').slice(0, 160)}`;

export function VerifyStep({
  mb,
  bundle,
  ids,
  onBusy,
}: {
  mb: Metabase;
  bundle: ExportBundle;
  ids: IdMap;
  onBusy: (b: boolean) => void;
}) {
  const [runQueries, setRunQueries] = useState(true);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [res, setRes] = useState<VerifyResult | null>(null);
  const [only, setOnly] = useState(false);
  const stop = useRef<AbortController | null>(null);

  const run = async () => {
    const ctrl = new AbortController();
    stop.current = ctrl;
    setError('');
    onBusy(true);
    try {
      setRes(await verifyNew(mb.withSignal(ctrl.signal), bundle, ids, { onProgress: setProgress, signal: ctrl.signal, runQueries }));
    } catch (e) {
      setError(ctrl.signal.aborted ? '確認を途中で止めました。' : e instanceof Error ? e.message : String(e));
    } finally {
      stop.current = null;
      setProgress('');
      onBusy(false);
    }
  };

  const cards = res ? (only ? res.cards.filter((c) => c.mark !== 'ok') : res.cards) : [];

  return (
    <section>
      <h2>確認</h2>
      <p className="lead">
        旧環境の数と新環境に作れた数を比べ、移した質問を新環境で実行して、旧環境で記録した行数と比べます（Python の verify と同じ）。新環境には書き込みません。
      </p>
      <div className="box">
        <label className="file">
          <input type="checkbox" checked={runQueries} onChange={(e) => setRunQueries(e.target.checked)} disabled={!!progress} />
          新環境で、移した質問を全部実行する（新 DB に負荷がかかります）
        </label>
        {!bundle.old_row_counts && (
          <p className="small muted">旧環境での行数を記録していないので、比べるのは成功したかどうかだけです（読み出しで「質問を実行し、結果の行数を記録する」を選ぶと比べられます）。</p>
        )}
        <div className="actions">
          <button className="primary" onClick={() => void run()} disabled={!!progress}>
            {progress ? '確かめています…' : res ? 'もう一度確かめる' : '確かめる'}
          </button>
          {!!progress && <button onClick={() => stop.current?.abort()}>途中で止める</button>}
          {res && (
            <button
              onClick={() => downloadJson(`verify_report-${stamp()}.json`, verifyReport(res))}
              disabled={!res.ranQueries}
              title={res.ranQueries ? undefined : '質問を実行して確かめたときだけ保存できます（verify_report.json は質問ごとの結果です）'}
            >
              結果を JSON で保存（verify_report.json と同じ形）
            </button>
          )}
        </div>
        {progress && <Notice tone="info">{progress}…</Notice>}
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {res && (
        <>
          <h3>件数の比較</h3>
          <table className="kv">
            <thead>
              <tr>
                <th></th>
                <th className="num">旧環境</th>
                <th className="num">新環境に作れた数</th>
              </tr>
            </thead>
            <tbody>
              {res.counts.map(([k, a, b]) => (
                <tr key={k}>
                  <th>{k}</th>
                  <td className="num">{a}</td>
                  <td className="num">{b}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!res.ranQueries && <p className="small muted">今回は質問を実行していません。実行して確かめるときは、上の「移した質問を全部実行する」を選んで、もう一度確かめてください。</p>}
          {res.ranQueries && (
            <>
              <h3>質問の実行（新環境）</h3>
              <Counts
                items={[
                  ['成功', res.summary.ok],
                  ['失敗', res.summary.ng],
                  ['旧環境でも失敗', res.summary.bothFailed],
                  ['行数の差', res.summary.diff],
                ]}
              />
              {res.cards.length === 0 ? (
                <Notice tone="info">新環境に移した質問がありません。</Notice>
              ) : res.summary.ng === 0 && res.summary.diff === 0 ? (
                res.summary.bothFailed > 0 ? (
                  <Notice tone="ok">
                    新環境だけで失敗した質問はありません（旧環境でも実行できなかった {res.summary.bothFailed} 件を除く）
                    {bundle.old_row_counts ? '。行数も旧環境と同じです' : ''}。
                  </Notice>
                ) : (
                  <Notice tone="ok">移した質問は、すべて新環境で実行できました{bundle.old_row_counts ? '（行数も旧環境と同じ）' : ''}。</Notice>
                )
              ) : (
                <Notice tone={res.summary.ng ? 'bad' : 'warn'}>
                  {res.summary.ng ? `${res.summary.ng} 件が新環境で実行できませんでした。` : ''}
                  {res.summary.diff ? `${res.summary.diff} 件で行数が旧環境と違います（新 DB のデータが旧と違うのか、移し方の問題かを確かめてください）。` : ''}
                </Notice>
              )}
              <label className="file small">
                <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />
                OK でないものだけ出す
              </label>
              <div className="scroll-x">
                <table className="grid">
                  <thead>
                    <tr>
                      <th>結果</th>
                      <th>名前</th>
                      <th className="num">旧 ID</th>
                      <th className="num">新 ID</th>
                      <th>新環境</th>
                      <th>旧環境</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cards.map((c) => (
                      <tr key={c.old_id}>
                        <td>
                          <Badge tone={MARK[c.mark][1]}>{MARK[c.mark][0]}</Badge>
                        </td>
                        <td>{c.name}</td>
                        <td className="num">{c.old_id}</td>
                        <td className="num">{c.new_id}</td>
                        <td className="cell">{runText(c.new)}</td>
                        <td className="cell">{runText(c.old)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <h3>ダッシュボードのカードの数</h3>
          {res.summary.dashboardsDiff > 0 && (
            <Notice tone="bad">{res.summary.dashboardsDiff} 件のダッシュボードで、カードの数が旧環境と違います（移っていない質問がある、など。実行の注意を確かめてください）。</Notice>
          )}
          <table className="grid">
            <thead>
              <tr>
                <th>結果</th>
                <th>名前</th>
                <th className="num">旧</th>
                <th className="num">新</th>
                <th>新環境で開く</th>
              </tr>
            </thead>
            <tbody>
              {res.dashboards.map((d) => (
                <tr key={d.old_id}>
                  <td>{d.old_cards === d.new_cards ? <Badge tone="ok">OK</Badge> : <Badge tone="bad">差あり</Badge>}</td>
                  <td>{d.name}</td>
                  <td className="num">{d.old_cards}</td>
                  <td className="num">{d.new_cards}</td>
                  <td>
                    <a href={d.url} target="_blank" rel="noreferrer">
                      {d.url}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
