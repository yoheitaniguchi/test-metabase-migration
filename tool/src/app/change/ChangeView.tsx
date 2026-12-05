// F-4 の画面（4-1c、#66）：構成の出力を直して読み込み、変更を確かめてから送る。保存した変更の記録から元に戻す。
// 流れは付け替えと同じ：変更の記録を保存（S2）→ サイト名を打つ（F-6）→「変更」と打つ → 送る → 実行記録を保存（S5）。
// 同じ変更は 2 回送らない（S3。この画面で送った記録と、読み込んだ前の記録で確かめる）。別のサイトの記録では戻さない（S12）。
// 送る代わりに、同じ計画を Python スクリプトとして保存できる（K-7・F-5）。使い方は docs/tool/f4-changes.md

import { useEffect, useMemo, useRef, useState } from 'react';
import { executeChanges, prepareConfigChanges, rollbackChanges, type Progress } from '../../api/executor';
import type { Metabase } from '../../api/metabase';
import { executorOf, siteInfo } from '../../api/site';
import { buildChangePlan, parseChangeRecord, type ChangeRecord } from '../../core/changePlan';
import { rollbackSiteStop } from '../../core/guards';
import type { Site } from '../../relay/sites';
import { Badge, JsonDiff, Notice, Tabs, downloadJson, downloadText, readFileText, stamp } from '../../ui/ui';
import {
  COLLECTION_ARCHIVE_NOTE,
  changeAdvice,
  changeFileName,
  problemLines,
  changeRollbackBlock,
  changeRollbackNotes,
  changeRollbackScript,
  changeRollbackScriptBlock,
  changeRows,
  changeRunBlock,
  changeSaveBlock,
  changeScript,
  changeScriptBlock,
} from '../changeModel';
import type { SavedScript } from '../scriptModel';
import { currentSite, liveSiteStop } from '../switchModel';
import { DryRun, ProgressBar, ResultTables, SiteConfirm } from '../switch/parts';
import { useWork } from '../work';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Mode = 'send' | 'rollback';

export function ChangeView({ mb, site, siteUuid, onUnsaved }: { mb: Metabase; site: Site; siteUuid: string; onUnsaved: (unsaved: boolean) => void }) {
  const { work, setWork } = useWork();
  const [mode, setMode] = useState<Mode>('send');
  // 同じ変更を 2 回送らないための記録（この画面で送ったもの・戻したもの、読み込んだ前の記録）
  const [history, setHistory] = useState<ChangeRecord[]>([]);
  // 送る
  const [record, setRecord] = useState<ChangeRecord | null>(null);
  const [fileLabel, setFileLabel] = useState('');
  const [saved, setSaved] = useState(false);
  const [siteTyped, setSiteTyped] = useState('');
  const [confirm, setConfirm] = useState('');
  const [scripted, setScripted] = useState('');
  const [done, setDone] = useState<{ record: ChangeRecord; saved: boolean; kind: 'result' | 'rollback' } | null>(null);
  // 元に戻す
  const [rbRecord, setRbRecord] = useState<ChangeRecord | null>(null);
  const [rbTyped, setRbTyped] = useState('');
  const [rbConfirm, setRbConfirm] = useState('');
  const [rbScripted, setRbScripted] = useState('');
  // 共通
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(() => onUnsaved(!!done && !done.saved), [done, onUnsaved]);

  const info = currentSite(site, siteUuid);
  const busy = work.busy !== '' || running;
  const rows = useMemo(() => (record ? changeRows(record) : []), [record]);
  const dry = useMemo(() => {
    try {
      return record ? buildChangePlan(record, history) : null;
    } catch {
      return null;
    }
  }, [record, history]);
  const saveBlocked = record ? changeSaveBlock(record, history) : null;
  const block = !record ? null : scripted ? 'スクリプトとして保存したので、画面からは送りません' : changeRunBlock(record, site, history, { saved, siteTyped, confirm });
  const scriptBlock = record ? changeScriptBlock(record, site, history, { saved, siteTyped }) : null;
  const otherSite = rbRecord ? rollbackSiteStop(rbRecord, info) : null;
  const rbBlock = !rbRecord ? null : rbScripted ? 'スクリプトとして保存したので、画面からは元に戻しません' : changeRollbackBlock(rbRecord, site, info, { siteTyped: rbTyped, confirm: rbConfirm });
  const rbScriptBlock = rbRecord ? changeRollbackScriptBlock(rbRecord, site, info, rbTyped) : null;

  const reset = () => {
    setProblems([]);
    setError('');
    setNotice('');
  };
  const addHistory = (r: ChangeRecord) => setHistory((h) => [...h.filter((x) => !(x.createdAt === r.createdAt && x.planId === r.planId)), r]);

  // 直した構成の出力を読み込み、今の中身と比べて変更の記録を作る
  const loadExport = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!f) return;
    reset();
    setRecord(null);
    setSaved(false);
    setSiteTyped('');
    setConfirm('');
    setScripted('');
    setWork((w) => ({ ...w, busy: '変更の読み込み' }));
    try {
      const text = await readFileText(f);
      const r = await prepareConfigChanges(mb, text, site.name, await executorOf(mb), new Date());
      setRecord(r);
      setFileLabel(f.name);
    } catch (e) {
      setProblems(problemLines(e));
    } finally {
      setWork((w) => ({ ...w, busy: '' }));
    }
  };

  // 前の変更の記録（S3 の確かめに使う）。元に戻すの画面で読み込んだものも足す
  const loadHistory = async (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])];
    input.value = '';
    const bad: string[] = [];
    for (const f of files) {
      try {
        addHistory(parseChangeRecord(await readFileText(f)));
      } catch (e) {
        bad.push(`${f.name}：${errText(e)}`);
      }
    }
    setError(bad.length > 0 ? `読み込めなかった記録があります：${bad.join(' / ')}` : '');
  };

  const loadRollback = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    reset();
    setRbTyped('');
    setRbConfirm('');
    setRbScripted('');
    try {
      const r = parseChangeRecord(await readFileText(f));
      setRbRecord(r);
      addHistory(r);
    } catch (e) {
      setRbRecord(null);
      setError(errText(e));
    }
  };

  // スクリプトを作れないとき（計画を作る確かめで止まったなど）は、画面に理由を出す
  const save = (make: () => SavedScript, mark: (n: string) => void) => {
    try {
      const s = make();
      downloadText(s.name, s.text, 'text/x-python');
      mark(s.name);
    } catch (e) {
      setError(errText(e));
    }
  };

  // 送る・元に戻す（どちらも、送る直前につないでいる先がつないだときと同じかを確かめる。F-6）
  const run = async (kind: 'result' | 'rollback') => {
    const r = kind === 'result' ? record : rbRecord;
    if (!r || (kind === 'result' ? block : rbBlock)) return;
    const ctrl = new AbortController();
    stop.current = ctrl;
    const amb = mb.withSignal(ctrl.signal);
    setRunning(true);
    setWork((w) => ({ ...w, running: kind === 'result' ? '変更' : '元に戻す' }));
    reset();
    if (kind === 'result') setConfirm('');
    else setRbConfirm('');
    const nothing = '送る前に止めました。何も変えていません。';
    try {
      const live = await siteInfo(amb, site.name);
      const moved = liveSiteStop(site, siteUuid, live.uuid ?? '');
      if (moved) throw new Error(moved);
      const o = { onProgress: setProgress, shouldStop: () => ctrl.signal.aborted };
      const log = kind === 'result' ? await executeChanges(amb, r, o, history) : await rollbackChanges(amb, r, o, site.name);
      if (log.stopped && log.items.length === 0) {
        setNotice(nothing);
        return;
      }
      const next = kind === 'result' ? { ...r, results: log } : { ...r, rollback: log };
      addHistory(next);
      setDone({ record: next, saved: false, kind });
    } catch (e) {
      if (ctrl.signal.aborted) setNotice(nothing);
      else setError(errText(e));
    } finally {
      stop.current = null;
      setRunning(false);
      setWork((w) => ({ ...w, running: '' }));
    }
  };

  // 送った・元に戻した結果。保存するまで、ほかの変更へは進めない（S5）
  if (done) {
    const log = done.kind === 'result' ? done.record.results! : done.record.rollback!;
    return (
      <section>
        <h2>設定の変更（F-4）</h2>
        <div className="actions">
          <button
            className="primary"
            onClick={() => {
              downloadJson(changeFileName(done.kind, site, stamp()), done.record);
              setDone({ ...done, saved: true });
            }}
          >
            {done.kind === 'result' ? '変更の実行記録を保存' : '元に戻した記録を保存'}
          </button>
          {done.saved ? <Badge tone="ok">保存しました</Badge> : <Badge tone="warn">まだ保存していません</Badge>}
          <button
            disabled={!done.saved}
            onClick={() => {
              setDone(null);
              setRecord(null);
              setRbRecord(null);
              setSaved(false);
              setSiteTyped('');
              setRbTyped('');
            }}
          >
            ほかの変更をする
          </button>
        </div>
        <Notice tone="info">
          {done.kind === 'result'
            ? '送った結果を足した変更の記録です。元に戻すときは、この記録を、この画面の「変更を元に戻す」で読み込みます。保存しておいてください。'
            : '元に戻した結果を足した変更の記録です。同じ変更をもう一度送れるかの確かめに使うので、保存しておいてください。'}
        </Notice>
        <ResultTables log={log} runs={false} advise={done.kind === 'result'} adviceOf={changeAdvice} subject={done.kind === 'result' ? '変えた' : '元に戻した'} />
      </section>
    );
  }

  return (
    <section>
      <h2>設定の変更（F-4）</h2>
      <p className="lead">
        「構成の出力」で保存した JSON を手で直して読み込むと、直したところだけを、サイト「{site.name}」への追加・変更・アーカイブにします。削除はしません。送る前の値を記録に残し、その記録から元に戻せます。
      </p>
      <Tabs
        tabs={[
          ['send', '変更を送る'],
          ['rollback', '変更を元に戻す'],
        ]}
        value={mode}
        onChange={(m) => {
          if (!running) setMode(m);
        }}
      />
      {mode === 'send' && (
        <>
          <div className="actions">
            <label className="file">
              直した構成の出力を読み込む
              <input type="file" accept="application/json" disabled={busy} onChange={(e) => void loadExport(e.target)} />
            </label>
            {record && <span className="muted small">{fileLabel}</span>}
          </div>
          <p className="muted small">
            直し方：項目の値を書き換える（変更）、"archived": true にする（アーカイブ）、id を書かずに足す（追加）。出力から消しても何もしません。いまはコレクション（collections。親は location で動かす。追加するコレクションに負の id を書くと、ほかから collection_id や location で指せる）、質問・モデル（cards）、ダッシュボード（dashboards。区画 dashcards・フィルター parameters・タブ tabs を含む）、セグメント・メトリック（segments・metrics）、データの権限・コレクションの権限（permissions の data・collections。変更だけ）が対象です。詳しくは docs/tool/f4-changes.md を見てください。
          </p>
          {problems.length > 0 && (
            <Notice tone="bad">
              この出力からは送れません。
              <ul>
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </Notice>
          )}
          {record && (
            <>
              <h3>送る変更</h3>
              <table className="grid">
                <thead>
                  <tr>
                    <th>操作</th>
                    <th>種類</th>
                    <th>ID</th>
                    <th>名前</th>
                    <th>変える項目</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={i}>
                      <td>
                        <Badge tone={r.op === 'アーカイブ' ? 'warn' : 'info'}>{r.op}</Badge>
                      </td>
                      <td>{r.kind}</td>
                      <td className="num">{r.id ?? (r.op === '追加' ? '（新しく振る）' : '—')}</td>
                      <td>{r.name}</td>
                      <td className="small" style={{ overflowWrap: 'anywhere' }}>
                        {r.fields.join('、')}
                        {r.parts && <div className="muted">{r.parts}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.some((r) => r.parts === COLLECTION_ARCHIVE_NOTE) && (
                <Notice tone="warn">コレクションをアーカイブします。{COLLECTION_ARCHIVE_NOTE}。中身を確かめてから送ってください。</Notice>
              )}
              {rows.map((r, i) => (
                <details key={i} className="box">
                  <summary>
                    {r.op}：{r.kind}「{r.name}」{r.id !== null ? `（${r.id}）` : ''}
                    {r.before === null ? 'の作る中身' : 'の前と後'}
                  </summary>
                  {r.before === null ? <pre>{JSON.stringify(r.after, null, 2)}</pre> : <JsonDiff before={r.before} after={r.after} />}
                </details>
              ))}
              {/* 件数は送る呼び出しの一覧（DryRun）が段ごとに出す */}
              {dry && <DryRun plan={dry} />}
              {saveBlocked && <Notice tone="bad">{saveBlocked}</Notice>}
              {!saveBlocked && (
                <ol className="steps-list">
                  <li>
                    <div>送る前の値を残した「変更の記録」を保存してください。元に戻すときに使います。</div>
                    <div className="actions">
                      <button
                        className="primary"
                        disabled={running || !!scripted}
                        onClick={() => {
                          downloadJson(changeFileName('before', site, stamp()), record);
                          setSaved(true);
                        }}
                      >
                        変更の記録を保存
                      </button>
                      {saved ? <Badge tone="ok">保存しました</Badge> : <Badge tone="warn">まだ保存していません</Badge>}
                    </div>
                  </li>
                  <li>
                    <SiteConfirm site={site} siteUuid={siteUuid} action="上の変更を送ります" typed={siteTyped} onTyped={setSiteTyped} disabled={running || !!scripted} />
                  </li>
                  <li>
                    <div>
                      確認のため、<b>変更</b> と打ってください。
                    </div>
                    <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="変更の確認の入力" disabled={running || !!scripted} />
                  </li>
                  <li>
                    <button className="danger" disabled={!!block || busy} onClick={() => void run('result')}>
                      {running ? '送っています…' : `「${site.name}」に ${rows.length} 件の変更を送る`}
                    </button>
                    {running && (
                      <button className="secondary" onClick={() => stop.current?.abort()}>
                        途中で止める
                      </button>
                    )}
                    {!running && block && <div className="muted small">{block}</div>}
                  </li>
                </ol>
              )}
              {!saveBlocked && (
                <>
                  <h3>または、スクリプトとして保存する</h3>
                  <p className="small">ここで送る代わりに、同じ変更を Python スクリプトとして保存し、ターミナルで流せます（1・2 は同じく要ります）。流し方は docs/tool/script.md にあります。</p>
                  <div className="actions">
                    <button onClick={() => record && !scriptBlock && save(() => changeScript(record, site, info, history, new Date()), setScripted)} disabled={!!scriptBlock || !!scripted || busy}>
                      スクリプトとして保存
                    </button>
                    {scripted && <Badge tone="ok">保存しました</Badge>}
                    {scripted && (
                      <span className="muted small" style={{ overflowWrap: 'anywhere' }}>
                        {scripted}
                      </span>
                    )}
                  </div>
                  {!running && !scripted && scriptBlock && <div className="muted small">{scriptBlock}</div>}
                </>
              )}
            </>
          )}
          <h3>前の変更の記録（任意）</h3>
          <p className="muted small">前に送った変更の実行記録を読み込むと、同じ変更をもう一度送らないように確かめます。いま使う記録：{history.length} 件（読み込んだものと、この画面で送った・元に戻したもの）</p>
          <label className="file">
            前の変更の記録を読み込む
            <input type="file" accept="application/json" multiple disabled={busy} onChange={(e) => void loadHistory(e.target)} />
          </label>
        </>
      )}
      {mode === 'rollback' && (
        <>
          <p className="small">送ったときに保存した「変更の実行記録」（スクリプトで送ったときの実行記録も）を読み込み、追加したものはアーカイブ、変更は前の値、アーカイブは戻します。別のサイトの記録では戻しません。</p>
          <label className="file">
            変更の実行記録を読み込む
            <input type="file" accept="application/json" disabled={busy} onChange={(e) => void loadRollback(e.target)} />
          </label>
          {rbRecord && (
            <>
              <Notice tone="info">
                {new Date(rbRecord.createdAt).toLocaleString('ja-JP')} に{rbRecord.site.name ? `サイト「${rbRecord.site.name}」` : rbRecord.site.url}で取った変更の記録です（{rbRecord.changes.length} 件）。
              </Notice>
              {otherSite && <Notice tone="bad">{otherSite}</Notice>}
              {changeRollbackNotes(rbRecord).map((n) => (
                <Notice key={n} tone="warn">
                  {n}
                </Notice>
              ))}
              <ol className="steps-list">
                <li>
                  <SiteConfirm site={site} siteUuid={siteUuid} action="変更前の定義を送り直します（追加したものはアーカイブします）" typed={rbTyped} onTyped={setRbTyped} disabled={running || !!otherSite || !!rbScripted} />
                </li>
                <li>
                  <div>
                    確認のため、<b>元に戻す</b> と打ってください。
                  </div>
                  <input value={rbConfirm} onChange={(e) => setRbConfirm(e.target.value)} aria-label="元に戻す確認の入力" disabled={running || !!otherSite || !!rbScripted} />
                </li>
                <li>
                  <button className="danger" disabled={!!rbBlock || busy} onClick={() => void run('rollback')}>
                    {running ? '戻しています…' : `「${site.name}」で元に戻す`}
                  </button>
                  {running && (
                    <button className="secondary" onClick={() => stop.current?.abort()}>
                      途中で止める
                    </button>
                  )}
                  {!running && rbBlock && !otherSite && <div className="muted small">{rbBlock}</div>}
                </li>
              </ol>
              <h3>または、スクリプトとして保存する</h3>
              <div className="actions">
                <button onClick={() => rbRecord && !rbScriptBlock && save(() => changeRollbackScript(rbRecord, site, info, new Date()), setRbScripted)} disabled={!!rbScriptBlock || !!rbScripted || busy}>
                  スクリプトとして保存
                </button>
                {rbScripted && <Badge tone="ok">保存しました</Badge>}
                {rbScripted && (
                  <span className="muted small" style={{ overflowWrap: 'anywhere' }}>
                    {rbScripted}
                  </span>
                )}
              </div>
              {!running && !rbScripted && rbScriptBlock && !otherSite && <div className="muted small">{rbScriptBlock}</div>}
            </>
          )}
        </>
      )}
      <ProgressBar p={running ? progress : null} />
      {notice && <Notice tone="warn">{notice}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
    </section>
  );
}
