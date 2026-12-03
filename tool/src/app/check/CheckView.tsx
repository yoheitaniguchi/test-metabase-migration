// 移行後の確認の画面（F-7、3-3b、#47）。読み取りだけで、Metabase に書き込まない。
// ① 付け替えの前に、旧データソースを使う質問を実行してスナップショットを取り、保存する
// ② 付け替えのあとに、そのスナップショットを読み込み、同じ質問をもう一度実行して比べる（別のサイトのものなら確認しない。F-6）
// 決めごとは docs/tool/post-migration-check.md

import { useEffect, useRef, useState } from 'react';
import type { Metabase } from '../../api/metabase';
import { cardsUsing, checkSync, DEFAULT_TIMEOUT_MS, takeSnapshot } from '../../api/queryRun';
import { compareSnapshots, parseSnapshot, snapshotFileName, type CheckReport, type QuerySnapshot } from '../../core/queryCheck';
import type { Database, JsonObject } from '../../core/types';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice, Tabs, downloadJson, readFileText, stamp } from '../../ui/ui';
import { cardsNow, checkFile, checkFileName, databasesNow, detailText, KIND_LABEL, KIND_ORDER, KIND_TONE, problemCount, rowsText, snapshotProblem, sortChecks } from '../checkModel';
import { ProgressBar } from '../switch/parts';
import { currentSite } from '../switchModel';
import { useWork } from '../work';

type Step = 'before' | 'after';

export function CheckView({ mb, site, siteUuid, onUnsaved }: { mb: Metabase; site: Site; siteUuid: string; onUnsaved: (b: boolean) => void }) {
  const { setWork } = useWork();
  const [step, setStep] = useState<Step>('before');
  const [dbs, setDbs] = useState<Database[]>([]);
  const [chosen, setChosen] = useState<number[]>([]);
  const [concurrency, setConcurrency] = useState(1);
  const [timeoutSec, setTimeoutSec] = useState(DEFAULT_TIMEOUT_MS / 1000);
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [error, setError] = useState('');
  const [taken, setTaken] = useState<QuerySnapshot | null>(null); // この画面で取ったスナップショット
  const [takenSaved, setTakenSaved] = useState(false);
  const [loaded, setLoaded] = useState<QuerySnapshot | null>(null); // 確認に使う移行前のスナップショット
  const [loadError, setLoadError] = useState('');
  const [sync, setSync] = useState<{ ready: boolean; waiting: string[] } | null>(null);
  const [result, setResult] = useState<{ report: CheckReport; after: QuerySnapshot } | null>(null);
  const [resultSaved, setResultSaved] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const info = currentSite(site, siteUuid);
  const running = progress !== null;

  useEffect(() => () => stop.current?.abort(), []);
  useEffect(() => {
    mb.databases()
      .then((xs) => setDbs(xs.filter((d) => !d.is_sample && !d.is_audit)))
      .catch((e: unknown) => setError(`データソースの一覧を読めませんでした：${e instanceof Error ? e.message : String(e)}`));
  }, [mb]);
  // 取ったスナップショットを保存していなければ、サイトの切り替えやログアウトを止める（付け替えたあとでは取り直せない）
  useEffect(() => onUnsaved(!!taken && !takenSaved), [taken, takenSaved, onUnsaved]);

  // 質問を実行する。読み取りだけ。途中で止めたら、実行できたものだけを使う
  const run = async (phase: string, f: (api: Metabase, o: { concurrency: number; timeoutMs: number; shouldStop: () => boolean; onProgress: (d: number, t: number) => void }) => Promise<void>) => {
    const ctrl = new AbortController();
    stop.current = ctrl;
    setError('');
    setProgress({ phase, done: 0, total: 0 });
    setWork((w) => ({ ...w, busy: phase }));
    try {
      await f(mb.withSignal(ctrl.signal), {
        concurrency,
        timeoutMs: timeoutSec * 1000,
        shouldStop: () => ctrl.signal.aborted,
        onProgress: (done, total) => setProgress({ phase, done, total }),
      });
    } catch (e) {
      setError(ctrl.signal.aborted ? '途中で止めました。' : `${phase}できませんでした：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      stop.current = null;
      setProgress(null);
      setWork((w) => ({ ...w, busy: '' }));
    }
  };

  const snapshot = () =>
    run('移行前のスナップショット', async (api, o) => {
      setTaken(null);
      setTakenSaved(false);
      const cards = await cardsUsing(api, chosen);
      setTaken(await takeSnapshot(api, '移行前', info, await api.version(), cards, o));
    });

  const load = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = '';
    setLoadError('');
    setLoaded(null);
    setSync(null);
    setResult(null);
    if (!f) return;
    try {
      const s = parseSnapshot(await readFileText(f));
      const why = snapshotProblem(s, info);
      if (why) setLoadError(why);
      else {
        setLoaded(s);
        void confirmSync(s);
      }
    } catch (e) {
      setLoadError(`${f.name}：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // 同期を確かめる。スナップショットの質問が、いま使っているデータソース（付け替えたあとは新）について見る
  const confirmSync = async (s: QuerySnapshot) => {
    setSync(null);
    setError('');
    try {
      setSync(await checkSync(mb, databasesNow(s, await mb.get<JsonObject[]>('/api/card'))));
    } catch (e) {
      setError(`同期を確かめられませんでした：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const check = (before: QuerySnapshot) =>
    run('移行後の確認', async (api, o) => {
      setResult(null);
      setResultSaved(false);
      const cards = await api.get<JsonObject[]>('/api/card');
      const now = await checkSync(api, databasesNow(before, cards));
      setSync(now);
      if (!now.ready) throw new Error('同期が済んでいないデータソースがあります。済んでから、もう一度確かめてください');
      const after = await takeSnapshot(api, '移行後', info, await api.version(), cardsNow(before, cards), o);
      setResult({ report: compareSnapshots(before, after), after });
    });

  const usable = dbs.filter((d) => chosen.includes(d.id));
  const options = (
    <div className="form">
      <label className="field">
        <span className="small">同時に流す数（新 DB を圧迫しないよう 1〜2）</span>
        <select aria-label="同時に流す数" value={concurrency} disabled={running} onChange={(e) => setConcurrency(Number(e.target.value))}>
          <option value={1}>1 件ずつ</option>
          <option value={2}>2 件ずつ</option>
        </select>
      </label>
      <label className="field">
        <span className="small">1 件ごとの待ち時間（秒）</span>
        <input type="number" min={10} max={600} aria-label="1 件ごとの待ち時間（秒）" value={timeoutSec} disabled={running} onChange={(e) => setTimeoutSec(Math.min(600, Math.max(10, Number(e.target.value) || 120)))} />
      </label>
    </div>
  );

  return (
    <section>
      <h2>移行後の確認</h2>
      <p className="lead">
        付け替えの前に全質問の結果（行数・列の名前と型・エラー）をスナップショットとして取り、付け替えのあとにもう一度実行して比べます。読み取りだけで、Metabase には書き込みません。行の中身は保存しません。
      </p>
      <Tabs<Step>
        tabs={[
          ['before', '① 付け替えの前：スナップショットを取る'],
          ['after', '② 付け替えのあと：確認する'],
        ]}
        value={step}
        onChange={(s) => !running && setStep(s)}
      />
      {error && <Notice tone="bad">{error}</Notice>}

      <div hidden={step !== 'before'}>
        <p>付け替える旧データソースを選んでください。そのデータソースを使う質問（アーカイブしたものを除く）を、すべて実行します。</p>
        <fieldset className="radio-row">
          <legend>旧データソース</legend>
          {dbs.map((d) => (
            <label key={d.id}>
              <input type="checkbox" checked={chosen.includes(d.id)} disabled={running} onChange={() => setChosen((c) => (c.includes(d.id) ? c.filter((x) => x !== d.id) : [...c, d.id]))} />
              {d.name}
            </label>
          ))}
        </fieldset>
        {options}
        <div className="actions">
          <button className={taken ? undefined : 'primary'} disabled={running || usable.length === 0} onClick={() => void snapshot()}>
            {taken ? 'もう一度取る' : 'スナップショットを取る'}
          </button>
          {running && (
            <button className="secondary" onClick={() => stop.current?.abort()}>
              途中で止める
            </button>
          )}
        </div>
        <ProgressBar p={step === 'before' ? progress : null} />
        {taken && (
          <>
            {taken.stopped && <Notice tone="warn">途中で止めたので、実行できた {taken.cards.length} 件だけのスナップショットです。確認もこの質問だけになります。</Notice>}
            <Counts
              items={[
                ['質問', taken.cards.length],
                ['実行できた', taken.cards.filter((c) => c.result.status === 'completed').length],
                ['エラー・時間切れ', taken.cards.filter((c) => c.result.status !== 'completed').length],
              ]}
            />
            <div className="actions">
              <button
                className="primary"
                onClick={() => {
                  downloadJson(snapshotFileName(taken), taken);
                  setTakenSaved(true);
                }}
              >
                スナップショットを保存
              </button>
              {takenSaved && <Badge tone="ok">保存しました</Badge>}
              <button className="secondary" disabled={running} onClick={() => {
                setLoaded(taken);
                setLoadError('');
                setResult(null);
                setStep('after');
                void confirmSync(taken);
              }}>
                このスナップショットで確認へ進む
              </button>
            </div>
            <p className="muted small">保存したら、付け替えの画面で付け替えてから、② で確認してください。付け替えたあとでは、移行前の結果を取り直せません。</p>
          </>
        )}
      </div>

      <div hidden={step !== 'after'}>
        <p>付け替えの前に保存したスナップショットを読み込んでください。同じ質問をもう一度実行して比べます。</p>
        <label className="file">
          移行前のスナップショットを読み込む
          <input type="file" accept="application/json" disabled={running} onChange={(e) => void load(e.target)} />
        </label>
        {loadError && <Notice tone="bad">{loadError}</Notice>}
        {loaded && (
          <>
            <table className="kv">
              <tbody>
                <tr>
                  <th>スナップショット</th>
                  <td>
                    サイト「{loaded.site.name}」・{new Date(loaded.takenAt).toLocaleString('ja-JP')}・質問 {loaded.cards.length} 件{loaded.stopped ? '（途中で止めたもの）' : ''}
                  </td>
                </tr>
                <tr>
                  <th>同期</th>
                  <td>
                    {!sync ? (
                      <span className="muted small">確かめています…</span>
                    ) : sync.ready ? (
                      <Badge tone="ok">済んでいます</Badge>
                    ) : (
                      <>
                        <Badge tone="warn">済んでいません</Badge> <span className="small">{sync.waiting.join('、')}</span>
                      </>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
            {sync && !sync.ready && <Notice tone="warn">同期が済んでいないデータソースがあるので、まだ確認しません。しばらく待ってから、もう一度確かめてください。</Notice>}
            {options}
            <div className="actions">
              {sync && !sync.ready ? (
                <button disabled={running} onClick={() => void confirmSync(loaded)}>
                  もう一度確かめる
                </button>
              ) : (
                <button className={result ? undefined : 'primary'} disabled={running || !sync} onClick={() => void check(loaded)}>
                  {result ? 'もう一度確認する' : '確認する'}
                </button>
              )}
              {running && (
                <button className="secondary" onClick={() => stop.current?.abort()}>
                  途中で止める
                </button>
              )}
            </div>
            <ProgressBar p={step === 'after' ? progress : null} />
          </>
        )}
        {result && loaded && <Result result={result} saved={resultSaved} onSave={() => {
          downloadJson(checkFileName(site.name, stamp()), checkFile(result.report, result.after, new Date()));
          setResultSaved(true);
        }} />}
      </div>
    </section>
  );
}

function Result({ result, saved, onSave }: { result: { report: CheckReport; after: QuerySnapshot }; saved: boolean; onSave: () => void }) {
  const r = result.report;
  const n = problemCount(r);
  return (
    <>
      <h3>結果</h3>
      {result.after.stopped && <Notice tone="warn">途中で止めたので、実行していない質問は「片方だけ」になっています。</Notice>}
      {n === 0 ? <Notice tone="ok">行数・列・エラーに、移行前との違いはありませんでした。</Notice> : <Notice tone="bad">{n} 件の質問で、移行前と違いがあります。上から順に確かめてください。</Notice>}
      <Counts items={KIND_ORDER.map((k) => [KIND_LABEL[k], r.counts[k]] as [string, number])} />
      <div className="actions">
        <button className="primary" onClick={onSave}>
          結果を保存
        </button>
        {saved && <Badge tone="ok">保存しました</Badge>}
      </div>
      <div className="scroll-x">
        <table className="grid checks">
          <thead>
            <tr>
              <th>区分</th>
              <th>ID</th>
              <th>質問</th>
              <th className="num">移行前の行数</th>
              <th className="num">移行後の行数</th>
              <th>違い</th>
            </tr>
          </thead>
          <tbody>
            {sortChecks(r.cards).map((c) => (
              <tr key={c.id}>
                <td>
                  {c.kinds.map((k) => (
                    <Badge key={k} tone={KIND_TONE[k]}>
                      {KIND_LABEL[k]}
                    </Badge>
                  ))}
                </td>
                <td className="num">{c.id}</td>
                <td>{c.name}</td>
                <td className="num">{rowsText(c.before)}</td>
                <td className="num">{rowsText(c.after)}</td>
                <td className="small">{detailText(c)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">前も後もエラーの質問（必須の変数に既定値がない SQL など）は、パラメータ付き質問の「要確認」と一緒に 3-4 で分けて扱います。保存したファイルは作業用 PC の work/ に置き、リポジトリには入れないでください。</p>
    </>
  );
}
