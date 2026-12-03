// 元に戻す：保存した実行記録（または書き換える前の記録）を読み込み、書き換える前の定義で送り直す。
// 安全策（safety-measures.md）：S7・S11・S12（芯の rollbackSiteStop）・S13（管理者でつないだときだけ開ける）・S18、F-6（書き込む先の確かめ）
// スクリプトで付け替えた実行記録（script-result-…json）も読める。送る代わりに、Python スクリプトとして保存することもできる（F-5、#44）

import { useRef, useState } from 'react';
import { rollback, type Progress } from '../../api/executor';
import type { Metabase } from '../../api/metabase';
import { siteInfo } from '../../api/site';
import { backupCards, parseBackup, withRollback, type Backup } from '../../core/backup';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice, downloadJson, downloadText, readFileText, stamp } from '../../ui/ui';
import { rollbackScript, rollbackScriptBlock } from '../scriptModel';
import { useWork } from '../work';
import { rollbackSiteStop } from '../../core/guards';
import { currentSite, fileName, liveSiteStop, rollbackBlock, rollbackNotes } from '../switchModel';
import { ProgressBar, ResultTables, SiteConfirm } from './parts';

export interface RollbackState {
  record: Backup | null; // 読み込んだ記録
  done: Backup | null; // 元に戻した結果を足した記録（保存し直す）
  saved: boolean;
}

export const emptyRollback: RollbackState = { record: null, done: null, saved: false };

export function RollbackView({
  mb,
  site,
  siteUuid,
  state,
  onState,
  onLoaded,
}: {
  mb: Metabase;
  site: Site;
  siteUuid: string;
  state: RollbackState;
  onState: (s: RollbackState) => void;
  onLoaded: (b: Backup) => void; // 読み込んだ記録を、同じ計画の再実行の確かめ（S3）とサイトの突き合わせ（F-6）にも使う
}) {
  const { setWork } = useWork();
  const { record, done } = state;
  const [error, setError] = useState('');
  const [siteTyped, setSiteTyped] = useState('');
  const [confirm, setConfirm] = useState('');
  const [notice, setNotice] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const stop = useRef<AbortController | null>(null);

  // 記録が替わったら（読み込み、実行の結果の「この記録で元に戻す」）、打った確かめと知らせを消す（F-6・S11。別の記録で打ち直させる）
  const [scripted, setScripted] = useState('');
  const [shownRecord, setShownRecord] = useState(record);
  if (record !== shownRecord) {
    setShownRecord(record);
    setScripted('');
    setSiteTyped('');
    setConfirm('');
    setError('');
    setNotice('');
  }

  const info = currentSite(site, siteUuid);
  // 別のサイトの記録（S12）。打つ欄も使えなくし、記録の説明のすぐ下に理由を出す
  const otherSite = record ? rollbackSiteStop(record, info) : null;
  // スクリプトとして保存したら、画面からは送らない（両方で送ると二重になる）
  const block = !record ? null : scripted ? 'スクリプトとして保存したので、画面からは元に戻しません' : rollbackBlock(record, site, info, { siteTyped, confirm });
  const scriptBlock = record ? rollbackScriptBlock(record, site, info, siteTyped) : null;

  const saveScript = () => {
    if (!record || scriptBlock || scripted) return;
    setError('');
    try {
      const s = rollbackScript(record, site, info, new Date());
      downloadText(s.name, s.text, 'text/x-python');
      setScripted(s.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const load = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!file) return;
    setError('');
    try {
      const b = parseBackup(await readFileText(file));
      onLoaded(b);
      onState({ record: b, done: null, saved: false });
    } catch (e) {
      onState(emptyRollback);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const run = async () => {
    if (!record || block) return;
    const ctrl = new AbortController();
    stop.current = ctrl;
    const amb = mb.withSignal(ctrl.signal);
    setRunning(true);
    setWork((w) => ({ ...w, running: '元に戻す' }));
    setError('');
    setNotice('');
    const nothing = '書き換える前に止めました。何も書き換えていません。';
    try {
      const live = await siteInfo(amb, site.name);
      const moved = liveSiteStop(site, siteUuid, live.uuid ?? '');
      if (moved) throw new Error(moved);
      const log = await rollback(amb, record, { onProgress: setProgress, shouldStop: () => ctrl.signal.aborted }, site.name);
      // 1 件も送る前に止めたときは、何も変えていないので、結果にせずにやり直せるようにする（S7）
      if (log.stopped && log.items.length === 0) {
        setNotice(nothing);
        return;
      }
      onState({ record, done: withRollback(record, log), saved: false });
    } catch (e) {
      // サイトを確かめている間に止めたときも、何も送っていない
      if (ctrl.signal.aborted) setNotice(nothing);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      stop.current = null;
      setRunning(false);
      setWork((w) => ({ ...w, running: '' }));
    }
  };

  return (
    <section>
      <h2>元に戻す</h2>
      <p className="lead">
        実行のときに保存した記録を読み込み、書き換えた質問・ダッシュボード・メタデータ・権限を、書き換える前の定義に戻します。別のサイトで取った記録では戻せません。
      </p>
      {!done && (
        <label className="file">
          保存した記録を読み込む
          <input type="file" accept="application/json" disabled={running} onChange={(e) => void load(e.target)} />
        </label>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      {record && !done && (
        <>
          <Notice tone="info">
            {new Date(record.createdAt).toLocaleString('ja-JP')} に{record.site.name ? `サイト「${record.site.name}」` : record.site.url}で取った記録です。
            {record.pairs.map((p) => `「${p.oldDb.name}」→「${p.newDb.name}」`).join('、')} の付け替えを戻します。
          </Notice>
          {otherSite && <Notice tone="bad">{otherSite}</Notice>}
          {rollbackNotes(record).map((n) => (
            <Notice key={n.text} tone={n.tone}>
              {n.text}
            </Notice>
          ))}
          <Counts
            items={[
              ['組', record.pairs.length],
              ['質問', backupCards(record).length],
              ['ダッシュボード', record.dashboards.length],
              ['メタデータ', record.pairs.reduce((n, p) => n + p.meta.length, 0)],
              ['権限のグループ', record.pairs.reduce((n, p) => n + p.permissions.length, 0)],
            ]}
          />
          <ol className="steps-list">
            <li>
              <SiteConfirm site={site} siteUuid={siteUuid} action="書き換える前の定義を送り直します" typed={siteTyped} onTyped={setSiteTyped} disabled={running || !!otherSite || !!scripted} />
            </li>
            <li>
              <div>
                確認のため、<b>元に戻す</b> と打ってください。
              </div>
              <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="元に戻す確認の入力" disabled={running || !!otherSite || !!scripted} />
            </li>
            <li>
              <button className="danger" disabled={!!block || running} onClick={() => void run()}>
                {running ? '戻しています…' : `「${site.name}」で元に戻す`}
              </button>
              {running && (
                <button className="secondary" onClick={() => stop.current?.abort()}>
                  途中で止める
                </button>
              )}
              {!running && block && !otherSite && <div className="muted small">{block}</div>}
            </li>
          </ol>
          <h3>または、スクリプトとして保存する</h3>
          <p className="small">ここで送る代わりに、元に戻す計画を Python スクリプトとして保存し、ターミナルで流せます（1 は同じく要ります）。流し方は docs/tool/script.md にあります。</p>
          <div className="actions">
            <button onClick={saveScript} disabled={!!scriptBlock || !!scripted || running}>
              スクリプトとして保存
            </button>
            {scripted && <Badge tone="ok">保存しました</Badge>}
            {scripted && (
              <span className="muted small" style={{ overflowWrap: 'anywhere' }}>
                {scripted}
              </span>
            )}
          </div>
          {!running && !scripted && scriptBlock && !otherSite && <div className="muted small">{scriptBlock}</div>}
        </>
      )}
      <ProgressBar p={running ? progress : null} />
      {notice && <Notice tone="warn">{notice}</Notice>}
      {done?.rollback && (
        <>
          <div className="actions">
            <button
              className="primary"
              onClick={() => {
                downloadJson(fileName('rollback', site, stamp()), done);
                onState({ ...state, saved: true });
              }}
            >
              元に戻した記録を保存
            </button>
            {state.saved ? <Badge tone="ok">保存しました</Badge> : <Badge tone="warn">まだ保存していません</Badge>}
            <button disabled={!state.saved} onClick={() => onState(emptyRollback)}>
              別の記録を読み込む
            </button>
          </div>
          <Notice tone="info">
            元に戻した結果を足した記録です。同じ抽出から作った計画をもう一度実行できるかの確かめに使うので、保存しておいてください。
          </Notice>
          <ResultTables log={done.rollback} advise={false} subject="元に戻した" />
          {(done.rollback.stopped || done.rollback.items.some((i) => !i.ok)) && (
            <Notice tone="bad">戻し切れていないものがあります。この記録を保存し、原因を直してから、読み込み直してもう一度元に戻してください。</Notice>
          )}
        </>
      )}
    </section>
  );
}
