// 移行後の確認の画面（F-7、3-3b、#47）。読み取りだけで、Metabase に書き込まない。
// ① 付け替えの前に、旧データソースを使う質問を実行してスナップショットを取り、保存する
// ② 付け替えのあとに、そのスナップショットを読み込み、同じ質問をもう一度実行して比べる（別のサイトのものなら確認しない。F-6）
// 決めごとは docs/tool/post-migration-check.md

import { useEffect, useRef, useState } from 'react';
import { allDashboards, checkAsUser, checkDeliveries } from '../../api/accessRun';
import { Metabase } from '../../api/metabase';
import { deliveryProblems, userProblems, type DeliveryCheck, type UserCheck } from '../../core/accessCheck';
import { cardsUsing, checkSync, databaseNames, DEFAULT_TIMEOUT_MS, takeSnapshot } from '../../api/queryRun';
import { compareSnapshots, parseSnapshot, snapshotFileName, type CheckReport, type QuerySnapshot } from '../../core/queryCheck';
import type { Database, JsonObject } from '../../core/types';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice, Tabs, downloadJson, readFileText, stamp } from '../../ui/ui';
import { cardsNow, checkFile, userCredentials, checkFileName, databasesNow, detailText, KIND_LABEL, KIND_ORDER, KIND_TONE, resultSummary, rowsText, snapshotProblem, sortChecks, timeoutSeconds } from '../checkModel';
import { ProgressBar } from '../switch/parts';
import { DeliveryResult, UserResult } from './AccessResult';
import { currentSite } from '../switchModel';
import { useWork } from '../work';

type Step = 'before' | 'after';

export function CheckView({ mb, site, siteUuid, onUnsaved }: { mb: Metabase; site: Site; siteUuid: string; onUnsaved: (b: boolean) => void }) {
  const { setWork } = useWork();
  const [step, setStep] = useState<Step>('before');
  const [dbs, setDbs] = useState<Database[]>([]);
  const [chosen, setChosen] = useState<number[]>([]);
  const [concurrency, setConcurrency] = useState(1);
  const [timeoutText, setTimeoutText] = useState(String(DEFAULT_TIMEOUT_MS / 1000)); // 入力中はそのまま持ち、実行するときに 10〜600 秒に収める
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null);
  const [error, setError] = useState('');
  const [taken, setTaken] = useState<QuerySnapshot | null>(null); // この画面で取ったスナップショット
  const [takenSaved, setTakenSaved] = useState(false);
  const [loaded, setLoaded] = useState<QuerySnapshot | null>(null); // 確認に使う移行前のスナップショット
  const [loadError, setLoadError] = useState('');
  const [sync, setSync] = useState<{ ready: boolean; waiting: string[] } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(''); // 同期を確かめられなかった（通信のエラーなど）。もう一度確かめられるようにする
  const [result, setResult] = useState<{ report: CheckReport; after: QuerySnapshot; user: UserCheck | null; deliveries: DeliveryCheck } | null>(null);
  // テスト用の一般ユーザー（K-2）。パスワードは画面のメモリにだけ持ち、保存しない（結果のファイルにも入れない）
  const [userEmail, setUserEmail] = useState('');
  const [userPassword, setUserPassword] = useState('');
  const [resultSaved, setResultSaved] = useState(false);
  // 「途中で止める」は、次の質問を始めないようにするだけ（走っている質問は終わりを待ち、実行できたものを使う）。
  // 走っている呼び出しを中断するのは、画面が消えたとき（つなぎ直しなど）だけ
  const stopRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const unmount = useRef<AbortController | null>(null);
  const info = currentSite(site, siteUuid);
  const running = progress !== null;
  const requestStop = () => {
    stopRef.current = true;
    setStopping(true);
  };

  useEffect(() => () => unmount.current?.abort(), []);
  useEffect(() => {
    mb.databases()
      .then((xs) => setDbs(xs.filter((d) => !d.is_sample && !d.is_audit)))
      .catch((e: unknown) => setError(`データソースの一覧を読めませんでした：${e instanceof Error ? e.message : String(e)}`));
  }, [mb]);
  // 取ったスナップショットを保存していなければ、サイトの切り替えやログアウトを止める（付け替えたあとでは取り直せない）
  useEffect(() => onUnsaved(!!taken && !takenSaved), [taken, takenSaved, onUnsaved]);

  // 質問を実行する。読み取りだけ。途中で止めたら、実行できたものだけを使う
  type RunOpts = { concurrency: number; timeoutMs: number; shouldStop: () => boolean; onProgress: (d: number, t: number) => void; signal: AbortSignal; phase: (p: string) => void };
  const run = async (phase: string, f: (api: Metabase, o: RunOpts) => Promise<void>) => {
    const ctrl = new AbortController();
    unmount.current = ctrl;
    stopRef.current = false;
    setStopping(false);
    setError('');
    setProgress({ phase, done: 0, total: 0 });
    setWork((w) => ({ ...w, busy: phase }));
    const sec = timeoutSeconds(timeoutText);
    setTimeoutText(String(sec));
    try {
      await f(mb.withSignal(ctrl.signal), {
        concurrency,
        timeoutMs: sec * 1000,
        shouldStop: () => stopRef.current || ctrl.signal.aborted,
        onProgress: (done, total) => setProgress((p) => ({ phase: p?.phase ?? phase, done, total })),
        signal: ctrl.signal,
        phase: (p) => setProgress({ phase: p, done: 0, total: 0 }),
      });
    } catch (e) {
      setError(`${phase}できませんでした：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      unmount.current = null;
      stopRef.current = false;
      setStopping(false);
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
    setSyncFailed('');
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
    setSyncFailed('');
    setSyncing(true);
    try {
      setSync(await checkSync(mb, databasesNow(s, await mb.get<JsonObject[]>('/api/card'))));
    } catch (e) {
      setSyncFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncing(false);
    }
  };

  const check = (before: QuerySnapshot) => {
    // 一般ユーザーのパスワードは、押したらすぐ入力欄から消す（S15・K-3）。片方だけ入っていれば、黙って飛ばさずに止める
    const email = userEmail.trim();
    const password = userPassword;
    setUserPassword('');
    return run('移行後の確認', async (api, o) => {
      setResult(null);
      setResultSaved(false);
      const cred = userCredentials(email, password);
      // 一般ユーザーは先にログインして確かめる（パスワードの誤りや管理者の入力を、全質問を実行する前に知らせる）
      const user = cred ? await loginUser(cred) : null;
      try {
        await checkAll(api, o, before, user, email);
      } finally {
        await user?.logout();
      }
    });
  };

  const loginUser = async (cred: { email: string; password: string }) => {
    const user = await Metabase.login(mb.url, mb.base, cred.email, cred.password);
    if ((await user.currentUser()).is_superuser) {
      await user.logout();
      throw new Error(`${cred.email} は管理者です。一般ユーザー（K-2 のテスト用ユーザー）を入れてください`);
    }
    return user;
  };

  const checkAll = async (api: Metabase, o: RunOpts, before: QuerySnapshot, user: Metabase | null, email: string) => {
      const cards = await api.get<JsonObject[]>('/api/card');
      const now = await checkSync(api, databasesNow(before, cards));
      setSync(now);
      if (!now.ready) throw new Error('同期が済んでいないデータソースがあります。済んでから、もう一度確かめてください');
      const names = await databaseNames(api); // 参照先のデータソースの名前。この画面を開いたあとに登録したデータソースも入るように、ここで読む
      const after = await takeSnapshot(api, '移行後', info, await api.version(), cardsNow(before, cards, (id) => names.get(id)), o);
      const deliveries = await checkDeliveries(api, before, await api.get<JsonObject[]>('/api/card'), names);
      const report = compareSnapshots(before, after);
      // 一般ユーザーの確かめが失敗しても、ここまでの結果は残す。途中で止めたときは、一般ユーザーの確かめをしない
      setResult({ report, after, user: null, deliveries });
      if (!user || o.shouldStop()) return;
      o.phase('一般ユーザーでの確認');
      const u = await checkAsUser(user.withSignal(o.signal), email, before, after, await allDashboards(api), names, o);
      setResult({ report, after, user: u, deliveries });
  };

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
        <input type="number" min={10} max={600} aria-label="1 件ごとの待ち時間（秒）" value={timeoutText} disabled={running} onChange={(e) => setTimeoutText(e.target.value)} />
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
            <button className="secondary" disabled={stopping} onClick={requestStop}>
              {stopping ? '止めています…（走っている質問の終わりを待っています）' : '途中で止める'}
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
                ['エラー・時間切れ', taken.cards.filter((c) => c.result.status === 'failed' || c.result.status === 'timeout').length],
                ['要確認', taken.cards.filter((c) => c.result.status === 'needs-review').length],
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
                    {syncing ? (
                      <span className="muted small">確かめています…</span>
                    ) : syncFailed ? (
                      <>
                        <Badge tone="bad">確かめられませんでした</Badge> <span className="small">{syncFailed}</span>
                      </>
                    ) : !sync ? (
                      <span className="muted small">まだ確かめていません</span>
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
            <fieldset className="form">
              <legend>一般ユーザーでも確かめる（任意。K-2 のテスト用ユーザー）</legend>
              <label className="field">
                <span className="small">メールアドレス</span>
                <input type="email" aria-label="一般ユーザーのメールアドレス" autoComplete="off" value={userEmail} disabled={running} onChange={(e) => setUserEmail(e.target.value)} />
              </label>
              <label className="field">
                <span className="small">パスワード（保存しません）</span>
                <input type="password" aria-label="一般ユーザーのパスワード" autoComplete="new-password" value={userPassword} disabled={running} onChange={(e) => setUserPassword(e.target.value)} />
              </label>
            </fieldset>
            <div className="actions">
              {!syncing && (syncFailed || !sync || !sync.ready) ? (
                <button disabled={running} onClick={() => void confirmSync(loaded)}>
                  もう一度確かめる
                </button>
              ) : (
                <button className={result ? undefined : 'primary'} disabled={running || !sync} onClick={() => void check(loaded)}>
                  {result ? 'もう一度確認する' : '確認する'}
                </button>
              )}
              {running && (
                <button className="secondary" disabled={stopping} onClick={requestStop}>
                  {stopping ? '止めています…（走っている質問の終わりを待っています）' : '途中で止める'}
                </button>
              )}
            </div>
            <ProgressBar p={step === 'after' ? progress : null} />
          </>
        )}
        {result && loaded && <Result result={result} before={loaded} saved={resultSaved} onSave={() => {
          downloadJson(checkFileName(site.name, stamp()), checkFile(result.report, result.after, new Date(), { user: result.user, deliveries: result.deliveries }));
          setResultSaved(true);
        }} />}
      </div>
    </section>
  );
}

function Result({ result, before, saved, onSave }: { result: { report: CheckReport; after: QuerySnapshot; user: UserCheck | null; deliveries: DeliveryCheck }; before: QuerySnapshot; saved: boolean; onSave: () => void }) {
  const r = result.report;
  const summary = resultSummary(r, before, result.after);
  const extra = (result.user ? userProblems(result.user).length : 0) + deliveryProblems(result.deliveries).length;
  return (
    <>
      <h3>結果</h3>
      {result.after.stopped && <Notice tone="warn">途中で止めたので、実行していない質問は「片方だけ」になっています。</Notice>}
      {/* 質問の比較で違いがなくても、一般ユーザー・定期送信・警告に直すものがあれば、緑の「違いなし」にしない */}
      <Notice tone={summary.tone === 'ok' && extra > 0 ? 'info' : summary.tone}>{extra > 0 && summary.tone === 'ok' ? `質問の比較では、${summary.text}` : summary.text}</Notice>
      {extra > 0 && <Notice tone="bad">ただし、一般ユーザーでの確認と、定期送信・警告で、直すものが {extra} 件あります（下の「一般ユーザーでの確認」「定期送信・警告」）。</Notice>}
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
      <UserResult u={result.user} />
      <DeliveryResult d={result.deliveries} />
      <p className="muted small">変数のある SQL は、ダッシュボードのフィルターの既定値か、変数の既定値で実行します。値が決まらない質問は実行せず「要確認」にします。保存したファイルは作業用 PC の work/ に置き、リポジトリには入れないでください。</p>
    </>
  );
}
