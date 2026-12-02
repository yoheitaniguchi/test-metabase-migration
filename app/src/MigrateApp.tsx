// 環境の移行：旧 Metabase の中身を、新 Metabase へ移す（Python の mb_migrate.py と同じことを画面で行う）。
// 接続 → 旧環境の読み出し → 棚卸し → データソースの対応 → 移行内容の確認 → 実行 → 確認。

import { useEffect, useReducer, useRef, useState } from 'react';
import { importNew } from './api/migrate/importNew';
import type { ExportBundle } from './core/migrate/bundle';
import { IdMap } from './core/migrate/idmap';
import type { DbMap } from './core/migrate/importSteps';
import { recordToJson, type MigrationRecord, type RunLog } from './core/migrate/record';
import { NEW_PROXY, OLD_PROXY } from './proxy';
import { sameMetabase, sameTarget } from './core/migrate/same';
import { Connect, type Connection } from './steps/Connect';
import { DbMapStep } from './steps/migrate/DbMapStep';
import { ExportStep } from './steps/migrate/ExportStep';
import { InventoryStep } from './steps/migrate/InventoryStep';
import { PlanStep, type LoadedRecord } from './steps/migrate/PlanStep';
import { RunStep } from './steps/migrate/RunStep';
import { VerifyStep } from './steps/migrate/VerifyStep';
import { Notice, downloadJson, stamp } from './ui';

const STEPS = ['接続', '旧環境の読み出し', '棚卸し', 'データソースの対応', '移行内容の確認', '実行', '確認'] as const;

interface ImportSession {
  ids: IdMap;
  dashboardsDone: Set<number>;
}
const newSession = (): ImportSession => ({ ids: new IdMap(), dashboardsDone: new Set() });

export default function MigrateApp({ onHome }: { onHome: () => void }) {
  const [view, setView] = useState(0);
  const [oldConn, setOldConn] = useState<Connection | null>(null);
  const [newConn, setNewConn] = useState<Connection | null>(null);
  const [bundle, setBundle] = useState<ExportBundle | null>(null);
  const [saved, setSaved] = useState(true);
  const [running, setRunning] = useState(false);
  // 新環境への登録
  const [dbMap, setDbMap] = useState<DbMap>(new Map());
  const [opts, setOpts] = useState({ skipUsers: false, skipMetadata: false });
  const [session, setSession] = useState<ImportSession>(newSession);
  const [loaded, setLoaded] = useState<LoadedRecord | null>(null);
  const [planSeen, setPlanSeen] = useState(false);
  const [runs, setRuns] = useState<RunLog[]>([]);
  const [current, setCurrent] = useState<RunLog | null>(null);
  const [stage, setStage] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [recordSaved, setRecordSaved] = useState(true);
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const stopRun = useRef<AbortController | null>(null);

  // 読み出した中身や移行の記録をまだ保存していないときは、ページを閉じる前に確かめる
  const unsaved = running || (!!bundle && !saved) || !recordSaved;
  useEffect(() => {
    if (!unsaved) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unsaved]);

  // 旧と新が同じ Metabase なら、旧につながっていても使わない（取り違えを防ぐ）
  const sameUrl = !!oldConn && !!newConn && sameMetabase(oldConn, newConn);
  const oldOk = !!oldConn?.user.is_superuser && !sameUrl;
  // 読み出したものを、読み出した元の Metabase へ移そうとしていないか（ファイルから読み込んだときは URL で見る）
  const bundleIsNew = !!bundle && !!newConn && sameMetabase({ mb: { url: bundle.meta.source_url } }, newConn);
  const newOk = !!newConn?.user.is_superuser && !sameUrl && !bundleIsNew;
  const ran = runs.length > 0 || session.ids.hasCreated();
  const doneUpTo = [
    !sameUrl && (oldOk || !!bundle),
    !!bundle,
    !!bundle,
    !!bundle && newOk && dbMap.size > 0,
    !!bundle && newOk && dbMap.size > 0 && planSeen,
    runs[runs.length - 1]?.result === 'done',
    false,
  ];
  const canOpen = (i: number) => {
    if (i === 0) return true;
    if (sameUrl) return false;
    if (i === 1) return true;
    if (i <= 2) return !!bundle;
    if (!bundle || !newOk) return false;
    if (i === 3) return true;
    if (i === 4) return dbMap.size > 0;
    if (i === 5) return dbMap.size > 0 && planSeen;
    return ran;
  };
  // 移行内容の確認を見てから、実行へ進める
  const go = (i: number) => {
    setView(i);
    if (i === 4) setPlanSeen(true);
  };

  // 移行の状態（対応表・DB の対応・実行の記録）を、はじめの状態に戻す。別の新環境につなぎ直したときに使う
  const resetImport = () => {
    setSession(newSession());
    setDbMap(new Map());
    setRuns([]);
    setLoaded(null);
    setPlanSeen(false);
    setCurrent(null);
    setStage(0);
    setRecordSaved(true);
  };
  // 別の新環境につないだら、前の新環境の対応表や DB の対応は使わない。
  // 同じ新環境にログインし直したとき（ログインが切れたときなど）は、そのまま続けられるように残す
  // （記録は実行のたびに保存しているので、ここで消えても困らない。実行中は、この画面には戻れない）
  const lastNew = useRef<Connection | null>(null);
  const connectNew = (c: Connection) => {
    if (lastNew.current && !sameTarget(lastNew.current, c)) resetImport();
    lastNew.current = c;
    setNewConn(c);
  };
  // 読み出し直した・別のファイルを読み込んだときは、DB の対応を、今の中身にある旧 DB の分だけ残し、移行内容の確認を見直してもらう
  const changeBundle = (b: ExportBundle | null, s: boolean) => {
    if (b !== bundle) {
      const oldDbs = new Set((b?.databases ?? []).map((d) => d['id'] as number));
      setDbMap((m) => new Map([...m].filter(([a]) => oldDbs.has(a))));
      setPlanSeen(false);
    }
    setBundle(b);
    setSaved(s);
  };

  const buildRecord = (rs: RunLog[]): MigrationRecord => ({
    source_url: bundle?.meta.source_url ?? '',
    source_exported_at: bundle?.meta.exported_at ?? '',
    target_url: newConn?.mb.url ?? '',
    target_site_uuid: newConn?.siteUuid ?? '',
    db_map: Object.fromEntries([...dbMap].map(([a, b]) => [String(a), b])),
    id_map: session.ids.toJson(),
    dashboards_done: [...session.dashboardsDone].sort((a, b) => a - b),
    runs: rs,
  });
  const saveRecord = (rs = runs) => {
    downloadJson(`metabase-migration-record-${stamp()}.json`, recordToJson(buildRecord(rs)));
    setRecordSaved(true);
  };

  const startRun = async () => {
    if (!newConn || !bundle) return;
    const ctrl = new AbortController();
    stopRun.current = ctrl;
    const run: RunLog = { started_at: new Date().toISOString(), finished_at: null, result: 'running', error: null, log: [], warnings: [] };
    setCurrent(run);
    setStage(0);
    setStopping(false);
    setRunning(true);
    setRecordSaved(false);
    const log = (l: string) => {
      run.log.push(l);
      bump();
    };
    try {
      // 送っている途中の登録は止めない（止めると、Metabase 側で作られたのに記録に残らず、やり直しで重複するため）。
      // 「途中で止める」は、今の登録が終わってから、次へ進む前に止める
      const r = await importNew(newConn.mb, bundle, session, {
        dbMap,
        skipMetadata: opts.skipMetadata,
        skipUsers: opts.skipUsers,
        onLog: log,
        onStage: (i) => setStage(i),
        onChange: bump,
        signal: ctrl.signal,
      });
      run.result = 'done';
      run.warnings = r.warnings;
      log('');
      log('取り込みが終わりました。');
      log(r.warnings.length ? `注意が ${r.warnings.length} 件あります（下の一覧）。` : '注意はありません。');
    } catch (e) {
      run.result = ctrl.signal.aborted ? 'stopped' : 'failed';
      run.error = e instanceof Error ? e.message : String(e);
      run.warnings = [...new Set(session.ids.warnings)].sort();
      log(run.result === 'stopped' ? '途中で止めました。' : `[エラー] ${run.error}`);
    } finally {
      run.finished_at = new Date().toISOString();
      const rs = [...runs, run];
      setRuns(rs);
      setCurrent(null);
      setRunning(false);
      stopRun.current = null;
      // 止めたとき・失敗したときも、作ったところまでの記録を残す（やり直しで重複させないため）
      saveRecord(rs);
    }
  };

  const loadRecord = (r: LoadedRecord) => {
    setSession({ ids: new IdMap(r.record.id_map), dashboardsDone: new Set(r.record.dashboards_done) });
    setRuns(r.record.runs);
    if (r.record.db_map && Object.keys(r.record.db_map).length > 0)
      setDbMap(new Map(Object.entries(r.record.db_map).map(([a, b]) => [Number(a), b])));
    setLoaded(r);
    setStage(0);
    setRecordSaved(true);
  };
  const clearRecord = () => {
    if (!window.confirm('読み込んだ記録を使わずに、はじめから実行しますか？（新環境に既に作ったものは、もう一度作られます）')) return;
    setSession(newSession());
    setRuns([]);
    setLoaded(null);
    setStage(0);
  };

  return (
    <div className="layout">
      <aside>
        <div className="brand">環境の移行</div>
        <ol className="nav">
          {STEPS.map((s, i) => (
            <li key={s}>
              <button
                className={view === i ? 'nav-on' : undefined}
                disabled={!canOpen(i) || running}
                onClick={() => go(i)}
                aria-current={view === i ? 'step' : undefined}
              >
                <span className={doneUpTo[i] ? 'dot dot-done' : 'dot'}>{doneUpTo[i] ? '✓' : i}</span>
                {s}
              </button>
            </li>
          ))}
        </ol>
        <hr />
        <button
          className="nav-plain"
          disabled={running}
          onClick={() => {
            if (unsaved && !window.confirm('読み出した中身か移行の記録を、まだ保存していません。最初の画面に戻ると消えます。戻りますか？')) return;
            void oldConn?.mb.logout();
            void newConn?.mb.logout();
            onHome();
          }}
        >
          最初の画面へ
        </button>
        {(oldConn || bundle || newConn) && (
          <div className="side-note">
            {(oldConn || bundle) && <>旧：{oldConn?.mb.url ?? bundle?.meta.source_url}</>}
            {newConn && (
              <>
                <br />
                新：{newConn.mb.url}
              </>
            )}
          </div>
        )}
      </aside>
      <main>
        {view === 0 && (
          <section>
            <h2>旧環境と新環境につなぐ</h2>
            <p className="lead">
              どちらも管理者のアカウントでつなぎます。パスワードはこの画面の中だけで使い、どこにも保存しません。旧環境は読み出しに（読むだけ）、新環境はデータソースの対応から先で使います。
            </p>
            {sameUrl && <Notice tone="bad">旧と新が同じ Metabase です（URL か、Metabase に固有の ID が同じ）。取り違えを防ぐため、別の Metabase につなぎ直すまで先へ進めません。</Notice>}
            {bundleIsNew && (
              <Notice tone="bad">新環境が、読み出した中身の元（{bundle!.meta.source_url}）と同じ Metabase です。移す先には、別の Metabase につないでください。</Notice>
            )}
            {newConn && !newConn.user.is_superuser && <Notice tone="bad">新環境には管理者のアカウントでつないでください。</Notice>}
            <div className="two-col">
              <div className="box">
                <Connect
                  conn={oldConn}
                  onConnected={setOldConn}
                  onDisconnect={() => setOldConn(null)}
                  proxy={OLD_PROXY}
                  title="旧環境"
                  lead="移行元の Metabase。読むだけで、書き込みません。"
                  headingLevel={3}
                />
              </div>
              <div className="box">
                <Connect
                  conn={newConn}
                  onConnected={connectNew}
                  onDisconnect={() => setNewConn(null)}
                  proxy={NEW_PROXY}
                  title="新環境"
                  lead="移行先の Metabase。ここに作ります。"
                  headingLevel={3}
                />
              </div>
            </div>
          </section>
        )}
        {view === 1 && (
          <ExportStep
            mb={oldOk ? oldConn!.mb : null}
            bundle={bundle}
            onBundle={changeBundle}
            onBusy={setRunning}
          />
        )}
        {view === 2 && bundle && <InventoryStep bundle={bundle} />}
        {view === 3 && bundle && newOk && <DbMapStep mb={newConn!.mb} bundle={bundle} dbMap={dbMap} onChange={setDbMap} />}
        {view === 4 && bundle && newOk && (
          <PlanStep
            bundle={bundle}
            dbMap={dbMap}
            ids={session.ids}
            dashboardsDone={session.dashboardsDone}
            skipUsers={opts.skipUsers}
            skipMetadata={opts.skipMetadata}
            onOptions={setOpts}
            target={{ url: newConn!.mb.url, siteUuid: newConn!.siteUuid }}
            loaded={loaded}
            onLoadRecord={loadRecord}
            onClearRecord={clearRecord}
            disabled={running}
          />
        )}
        {view === 5 && (
          <RunStep
            canRun={!!bundle && newOk && dbMap.size > 0}
            running={running}
            stage={stage}
            current={current}
            lastRun={runs[runs.length - 1] ?? null}
            counts={[
              ['コレクション', session.ids.count('collection')],
              ['質問・モデル', session.ids.count('card')],
              ['ダッシュボード', session.ids.count('dashboard')],
              ['中身まで登録したダッシュボード', session.dashboardsDone.size],
              ['セグメント', session.ids.count('segment')],
              ['メトリック', session.ids.count('metric')],
              ['グループ', session.ids.count('group')],
              ['ユーザー', session.ids.count('user')],
            ]}
            onRun={() => void startRun()}
            stopping={stopping}
            onStop={() => {
              setStopping(true);
              stopRun.current?.abort();
            }}
            onSaveRecord={() => saveRecord()}
            recordSaved={recordSaved}
          />
        )}
        {view === 6 && bundle && newOk && <VerifyStep mb={newConn!.mb} bundle={bundle} ids={session.ids} onBusy={setRunning} />}
        {view < STEPS.length - 1 && (
          <div className="footer">
            <button className="primary" onClick={() => go(view + 1)} disabled={running || !canOpen(view + 1) || (view === 0 && !doneUpTo[0])}>
              次へ：{STEPS[view + 1]}
            </button>
            {view === 0 && !oldOk && !bundle && (
              <span className="small muted">
                {' '}
                旧環境につなぐと進めます。前に読み出したものから始めるときは、左の「旧環境の読み出し」を開いてください。
              </span>
            )}
            {view === 2 && !newOk && <span className="small muted"> 新環境に管理者でつなぐと（ステップ 0）、先へ進めます。</span>}
          </div>
        )}
      </main>
    </div>
  );
}
