// 環境の移行 ステップ 1：旧環境から読み出す。または、前に保存した JSON・Python で書き出したフォルダを読み込む

import { useRef, useState } from 'react';
import { MetabaseError, type Metabase } from '../../api/metabase';
import { exportOld } from '../../api/migrate/exportOld';
import { BundleError, bundleCounts, bundleFromFiles, bundleFromJson, bundleToJson, type ExportBundle } from '../../core/migrate/bundle';
import type { Json } from '../../core/types';
import { Counts, Notice, downloadJson, stamp } from '../../ui';

const KIND_LABEL: Record<string, string> = { card: '質問・モデル', dashboard: 'ダッシュボード', collection: 'コレクション' };

export function ExportStep({
  mb,
  bundle,
  onBundle,
  onBusy,
}: {
  mb: Metabase | null;
  bundle: ExportBundle | null;
  onBundle: (b: ExportBundle | null, saved: boolean) => void;
  onBusy: (running: boolean) => void;
}) {
  const [runQueries, setRunQueries] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false); // ファイル・フォルダを読み込んでいる
  const stop = useRef<AbortController | null>(null);

  const run = async () => {
    if (!mb) return;
    const ctrl = new AbortController();
    stop.current = ctrl;
    setError('');
    onBusy(true);
    try {
      onBundle(await exportOld(mb.withSignal(ctrl.signal), { runQueries, onProgress: setProgress, signal: ctrl.signal }), false);
    } catch (e) {
      // 止めたときは、読み出しかけたものは使わない（前に読み出したものはそのまま）
      if (ctrl.signal.aborted) setError('読み出しを途中で止めました。読み出しかけたものは使いません。');
      else setError(e instanceof MetabaseError || e instanceof Error ? e.message : String(e));
    } finally {
      stop.current = null;
      setProgress('');
      onBusy(false);
    }
  };

  // この画面で保存した JSON
  const loadJson = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // 同じファイルを直して選び直しても読み込めるように
    if (!file) return;
    setError('');
    setLoading(true);
    try {
      onBundle(bundleFromJson(await file.text()), true);
    } catch (e) {
      setError(e instanceof BundleError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  // Python（mb_migrate.py export）で書き出したフォルダ。中の JSON を全部読む
  const loadFolder = async (input: HTMLInputElement) => {
    const list = input.files ? Array.from(input.files) : [];
    input.value = ''; // 同じフォルダを選び直しても読み込めるように
    if (list.length === 0) return;
    setError('');
    setLoading(true);
    try {
      const files: Record<string, Json> = {};
      for (const f of list) {
        // inventory/ など、下のフォルダのものは読まない
        const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath ?? f.name;
        if (!f.name.endsWith('.json') || rel.split('/').length > 2) continue;
        try {
          files[f.name] = JSON.parse(await f.text()) as Json;
        } catch {
          throw new BundleError(`${f.name} を JSON として読めません`);
        }
      }
      onBundle(bundleFromFiles(files), true);
    } catch (e) {
      setError(e instanceof BundleError ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const save = () => {
    if (!bundle) return;
    downloadJson(`metabase-export-${stamp()}.json`, bundleToJson(bundle));
    onBundle(bundle, true);
  };

  const running = !!progress || loading;

  return (
    <section>
      <h2>旧環境の読み出し</h2>
      <p className="lead">
        旧環境のコレクション・質問・ダッシュボード・グループ・権限などを読み出します（Python の export と同じ中身）。旧環境には何も書き込みません。
      </p>
      <div className="box">
        <div className="form">
          <label className="file">
            <input type="checkbox" checked={runQueries} onChange={(e) => setRunQueries(e.target.checked)} disabled={running} />
            旧環境で全部の質問を実行し、結果の行数を記録する（あとで新環境と比べるため。旧 DB に負荷がかかります）
          </label>
        </div>
        <div className="actions">
          <button className="primary" onClick={run} disabled={!mb || running}>
            {progress ? '読み出しています…' : bundle ? '旧環境から読み出し直す' : '旧環境から読み出す'}
          </button>
          {!!progress && (
            <button onClick={() => stop.current?.abort()}>途中で止める</button>
          )}
          {!mb && <span className="muted small">旧環境につなぐと読み出せます（ステップ 0）</span>}
        </div>
        {progress && <Notice tone="info">{progress}…</Notice>}
      </div>
      <details className="box">
        <summary>前に読み出したものから始める</summary>
        <p className="small muted">旧環境につながなくても、棚卸しの一覧を作れます。</p>
        <div className="actions">
          <label className="file">
            この画面で保存した JSON
            <input type="file" accept=".json,application/json" onChange={(e) => void loadJson(e.currentTarget)} disabled={running} />
          </label>
        </div>
        <div className="actions">
          <label className="file">
            Python（mb_migrate.py export）で書き出したフォルダ
            <input
              type="file"
              multiple
              // フォルダを選べるようにする（React の型にないので、属性として渡す）
              {...({ webkitdirectory: '' } as Record<string, string>)}
              onChange={(e) => void loadFolder(e.currentTarget)}
              disabled={running}
            />
          </label>
        </div>
      </details>
      {error && <Notice tone="bad">{error}</Notice>}
      {bundle && (
        <>
          <h3>読み出した中身</h3>
          <table className="kv">
            <tbody>
              <tr>
                <th>旧環境</th>
                <td>{bundle.meta.source_url}</td>
              </tr>
              <tr>
                <th>Metabase の版</th>
                <td>{bundle.meta.version ?? '（不明）'}</td>
              </tr>
              <tr>
                <th>読み出した日時</th>
                <td>{bundle.meta.exported_at.slice(0, 19).replace('T', ' ')}（UTC）</td>
              </tr>
              <tr>
                <th>旧環境での質問の実行</th>
                <td>{bundle.old_row_counts ? `${Object.keys(bundle.old_row_counts).length} 件の行数を記録` : '記録していません'}</td>
              </tr>
            </tbody>
          </table>
          <Counts items={bundleCounts(bundle)} />
          <div className="actions">
            <button onClick={save}>読み出した中身を JSON で保存</button>
            <span className="small muted">メールアドレスなどを含みます。接続設定のパスワードなどは伏せてあります。</span>
          </div>
          {(bundle.excluded ?? []).length > 0 && (
            <details className="box">
              <summary>移らないもの（{bundle.excluded!.length} 件）</summary>
              <table className="grid">
                <thead>
                  <tr>
                    <th>種類</th>
                    <th>ID</th>
                    <th>名前</th>
                    <th>理由</th>
                  </tr>
                </thead>
                <tbody>
                  {bundle.excluded!.map((x) => (
                    <tr key={`${String(x['kind'])}-${String(x['id'])}`}>
                      <td>{KIND_LABEL[String(x['kind'])] ?? String(x['kind'])}</td>
                      <td className="num">{String(x['id'])}</td>
                      <td>{String(x['name'] ?? '')}</td>
                      <td>{String(x['reason'] ?? '')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </>
      )}
    </section>
  );
}
