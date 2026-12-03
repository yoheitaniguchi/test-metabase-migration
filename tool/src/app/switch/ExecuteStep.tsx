// 段 5：実行する。書き込む先のサイトを確かめ、書き換える前の記録を保存し、「実行」と打ってから送る。
// 安全策（safety-measures.md）：S1・S2・S3（芯の rerunStop）・S7・S8・S10（芯の stops）・S17、F-6（書き込む先の確かめ・site-uuid の取り直し）
// 送る代わりに、同じ計画を Python スクリプトとして保存することもできる（F-5、#44。scriptModel.ts）

import { useMemo, useRef, useState } from 'react';
import { executeSite, runCards, type Progress } from '../../api/executor';
import type { Metabase } from '../../api/metabase';
import { executorOf, siteInfo } from '../../api/site';
import { makeBackup, type Backup, type ExecutionLog } from '../../core/backup';
import { buildSiteExecutionPlan } from '../../core/execplan';
import type { SitePlan } from '../../core/sitePlan';
import type { Site } from '../../relay/sites';
import { Badge, Notice, downloadJson, downloadText, stamp } from '../../ui/ui';
import { switchScript, switchScriptBlock } from '../scriptModel';
import { useWork } from '../work';
import { currentSite, fileName, liveSiteStop, planTotal, runBlock, saveBlock } from '../switchModel';
import { DryRun, ProgressBar, ResultTables, SiteConfirm } from './parts';

export interface ExecResult {
  backup: Backup; // 書き換える前の記録と、実行の結果
  log: ExecutionLog;
  saved: boolean; // 実行記録を保存したか
}

export function ExecuteStep({
  mb,
  site,
  siteUuid,
  sp,
  records,
  result,
  scripted,
  onScripted,
  onResult,
  canRollback,
  onRollback,
}: {
  mb: Metabase;
  site: Site;
  siteUuid: string; // つないだときに取った site-uuid
  sp: SitePlan;
  records: Backup[]; // この作業で実行した記録と、読み込んだ記録（S3）
  result: ExecResult | null;
  scripted: string; // スクリプトとして保存したファイル名（SwitchFlow が持つ。段を行き来しても消えない）
  onScripted: (name: string) => void;
  onResult: (r: ExecResult) => void;
  canRollback: boolean;
  onRollback: (b: Backup) => void;
}) {
  const { setWork } = useWork();
  const [backup, setBackup] = useState<Backup | null>(null);
  const [siteTyped, setSiteTyped] = useState('');
  const [confirm, setConfirm] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stop = useRef<AbortController | null>(null);

  const info = currentSite(site, siteUuid);
  const total = planTotal(sp);
  const cantSave = saveBlock(sp, info, records);
  // スクリプトとして保存したら、画面からは送らない（両方で送ると二重になる）
  const block = scripted ? 'スクリプトとして保存したので、画面からは実行しません' : runBlock(sp, site, info, records, { saved: !!backup, siteTyped, confirm });
  const scriptBlock = switchScriptBlock(sp, site, info, records, { saved: !!backup, siteTyped });
  const dry = useMemo(() => {
    try {
      return { plan: buildSiteExecutionPlan(sp, { site: info, records }), error: '' };
    } catch (e) {
      return { plan: null, error: e instanceof Error ? e.message : String(e) };
    }
    // info は site と siteUuid から決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp, records, site, siteUuid]);

  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const b = makeBackup(sp, info, await executorOf(mb), new Date());
      downloadJson(fileName('before', site, stamp()), b);
      setBackup(b);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveScript = () => {
    if (!backup || !dry.plan || scriptBlock || scripted) return;
    setError('');
    try {
      const s = switchScript(dry.plan, site, info, backup, new Date());
      downloadText(s.name, s.text, 'text/x-python');
      onScripted(s.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const run = async () => {
    if (!backup || block) return;
    const ctrl = new AbortController();
    stop.current = ctrl;
    const amb = mb.withSignal(ctrl.signal);
    setRunning(true);
    setWork((w) => ({ ...w, running: '実行' }));
    setError('');
    setNotice('');
    const o = { onProgress: setProgress, shouldStop: () => ctrl.signal.aborted };
    try {
      // 送る直前に、つないでいる先がつないだときと同じかを確かめる（F-6）
      const live = await siteInfo(amb, site.name);
      const moved = liveSiteStop(site, siteUuid, live.uuid ?? '');
      if (moved) throw new Error(moved);
      const ids = sp.pairs.flatMap((p) => p.plan.cards.map((c) => c.card.id));
      const before = await runCards(amb, ids, '書き換える前の実行', o);
      if (ctrl.signal.aborted) {
        // まだ何も書き換えていないので、記録は残さずにやり直せるようにする（S7）
        setNotice('書き換える前に止めました。何も書き換えていません。');
        return;
      }
      const log = await executeSite(amb, sp, before, o, { site: info, records });
      if (log.stopped && log.items.length === 0) {
        setNotice('書き換える前に止めました。何も書き換えていません。');
        return;
      }
      onResult({ backup: { ...backup, results: log }, log, saved: false });
    } catch (e) {
      // サイトを確かめている間や、書き換える前の実行の間に止めたときは、何も書き換えていない
      if (ctrl.signal.aborted) setNotice('書き換える前に止めました。何も書き換えていません。');
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      stop.current = null;
      setRunning(false);
      setWork((w) => ({ ...w, running: '' }));
    }
  };

  if (result) {
    return (
      <section>
        <h2>実行</h2>
        <div className="actions">
          <button
            className="primary"
            onClick={() => {
              downloadJson(fileName('result', site, stamp()), result.backup);
              onResult({ ...result, saved: true });
            }}
          >
            実行記録を保存（元に戻すときに使う）
          </button>
          {result.saved ? <Badge tone="ok">保存しました</Badge> : <Badge tone="warn">まだ保存していません</Badge>}
          <button disabled={!canRollback} onClick={() => onRollback(result.backup)}>
            この記録で元に戻す
          </button>
        </div>
        <Notice tone="info">
          この計画での付け替えは済みました。同じ計画のまま実行し直すことはできません。もう一度付け替えるときは、「計画を作り直す」で旧データソースを読み直してください。
        </Notice>
        <ResultTables log={result.log} />
      </section>
    );
  }

  return (
    <section>
      <h2>実行</h2>
      <p className="lead">
        計画に入れた {sp.pairs.length} 組の質問・ダッシュボード・メタデータ・権限を、まとめて 1 回で新へ向け直します。旧データソースの登録は消しません。
      </p>
      <ul className="small">
        {sp.pairs.map((p) => (
          <li key={`${p.oldDb.id}-${p.newDb.id}`}>
            旧「{p.oldDb.name}」（{p.oldDb.id}） → 新「{p.newDb.name}」（{p.newDb.id}）
          </li>
        ))}
      </ul>
      {cantSave && <Notice tone="bad">{cantSave}</Notice>}
      {dry.plan && <DryRun plan={dry.plan} />}
      <ol className="steps-list">
        <li>
          <SiteConfirm site={site} siteUuid={siteUuid} action="書き込みます" typed={siteTyped} onTyped={setSiteTyped} disabled={running || !!scripted} />
        </li>
        <li>
          <div>書き換える前の定義を JSON で保存します。「元に戻す」で使うので、なくさないでください。</div>
          <button onClick={() => void save()} disabled={running || saving || !!cantSave || total === 0 || !!scripted}>
            書き換える前の記録を保存
          </button>
          {backup && <Badge tone="ok">保存しました</Badge>}
        </li>
        <li>
          <div>
            確認のため、<b>実行</b> と打ってください。
          </div>
          <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="確認の入力" disabled={!backup || running || !!scripted} />
        </li>
        <li>
          <div>書き換える前に対象の質問を実行して結果を記録し、書き換えたあとにもう一度実行して比べます。実行中はほかの画面へ移れません。</div>
          <button className="danger" onClick={() => void run()} disabled={!!block || running}>
            {running ? '実行しています…' : `「${site.name}」で実行する`}
          </button>
          {running && (
            <button onClick={() => stop.current?.abort()} className="secondary">
              途中で止める
            </button>
          )}
          {!running && block && !cantSave && <div className="muted small">{block}</div>}
        </li>
      </ol>
      <h3>または、スクリプトとして保存する</h3>
      <p className="small">
        ここで送る代わりに、同じ計画を Python スクリプトとして保存し、ターミナルで流せます（1 と 2 は同じく要ります）。流し方は docs/tool/script.md にあります。流したあとの実行記録（script-result-…json）は、「元に戻す」でそのまま読み込めます。
      </p>
      <div className="actions">
        <button onClick={saveScript} disabled={!!scriptBlock || !!scripted || running || !dry.plan}>
          スクリプトとして保存
        </button>
        {scripted && <Badge tone="ok">保存しました</Badge>}
        {scripted && (
          <span className="muted small" style={{ overflowWrap: 'anywhere' }}>
            {scripted}
          </span>
        )}
      </div>
      {!running && !scripted && scriptBlock && !cantSave && <div className="muted small">{scriptBlock}</div>}
      <ProgressBar p={running ? progress : null} />
      {notice && <Notice tone="warn">{notice}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
    </section>
  );
}
