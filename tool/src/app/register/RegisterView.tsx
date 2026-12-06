// データソースの一括登録の画面（F-2、#30）。
// 定義ファイルを読み、つないでいるサイトの登録と突き合わせた一覧（登録する・飛ばす・止める）を出してから、
// 書き込む先のサイトを確かめさせ（F-6）、パスワードを入れてもらい（K-3。送ったらすぐ消す）、「登録」と打ってから送る。
// 登録したものは、この画面では外さない（docs/tool/registration.md の「登録したものを外す」）
// 送る代わりに、Python スクリプトとして保存することもできる（F-5、#44）。パスワードはスクリプトを流すときに環境変数で渡す

import { useEffect, useMemo, useRef, useState } from 'react';
import { executeRegistration, type Progress } from '../../api/executor';
import type { Metabase } from '../../api/metabase';
import { executorOf, siteInfo } from '../../api/site';
import {
  ADMIN_GROUP_ID,
  buildRegistrationPlan,
  ENGINES,
  makeRegistrationRecord,
  parseDefinitions,
  passwordEnvs,
  planRegistration,
  registeredOf,
  toRegister,
  type DefinitionFile,
  type RegistrationRecord,
} from '../../core/register';
import type { Database, PermissionGroup } from '../../core/types';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice, downloadJson, downloadText, readFileText, stamp } from '../../ui/ui';
import { registerScript, registerScriptBlock } from '../scriptModel';
import { actionLabel, registerBlock, revokeShortfall } from '../registerModel';
import { currentSite, fileName, liveSiteStop } from '../switchModel';
import { DryRun, ProgressBar, SiteConfirm } from '../switch/parts';
import { useWork } from '../work';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RegisterView({
  mb,
  site,
  siteUuid,
  onUnsaved,
  onRegistered,
}: {
  mb: Metabase;
  site: Site;
  siteUuid: string;
  onUnsaved: (unsaved: boolean) => void;
  onRegistered: () => void; // 登録した（付け替えの画面のデータソースの一覧を読み直す）
}) {
  const { work, setWork } = useWork();
  const [file, setFile] = useState<{ name: string; defs: DefinitionFile } | null>(null);
  const [loadError, setLoadError] = useState<string[]>([]);
  const [dbs, setDbs] = useState<Database[] | null>(null);
  const [groups, setGroups] = useState<PermissionGroup[] | null>(null);
  // 登録した直後に、管理者のほかのグループのデータの権限を外す（#80。既定は外す）
  const [revoke, setRevoke] = useState(true);
  const [siteTyped, setSiteTyped] = useState('');
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<{ record: RegistrationRecord; saved: boolean } | null>(null);
  const [scripted, setScripted] = useState('');
  const stop = useRef<AbortController | null>(null);

  useEffect(() => onUnsaved(!!result && !result.saved), [result, onUnsaved]);

  const rp = useMemo(() => (file && dbs ? planRegistration(file.defs, site.name, dbs) : null), [file, dbs, site.name]);
  const dry = useMemo(() => {
    try {
      return rp ? buildRegistrationPlan(rp, revoke ? groups : null) : null;
    } catch {
      return null;
    }
  }, [rp, revoke, groups]);
  const busy = work.busy !== '' || running;

  // サイトの登録を読む（定義ファイルを読んだときと、「読み直す」で）
  const readDbs = async () => {
    setWork((w) => ({ ...w, busy: 'データソースの一覧の読み込み' }));
    setError('');
    try {
      // 両方そろってから入れる（グループだけ前のものが残ったり、読めないまま進んだりしないように）
      setDbs(null);
      setGroups(null);
      const [d, g] = await Promise.all([mb.databases(), mb.permissionGroups()]);
      setDbs(d);
      setGroups(g);
    } catch (e) {
      setError(`データソースと権限のグループの一覧を読めませんでした：${errText(e)}`);
    } finally {
      setWork((w) => ({ ...w, busy: '' }));
    }
  };

  const load = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!f) return;
    // 前の定義ファイルのために入れたもの（パスワード・サイト名）と、前の知らせは持ち越さない（K-3・F-6）
    setLoadError([]);
    setFile(null);
    setConfirm('');
    setPasswords({});
    setSiteTyped('');
    setScripted('');
    setError('');
    setNotice('');
    try {
      const defs = parseDefinitions(JSON.parse(await readFileText(f)));
      setFile({ name: f.name, defs });
      await readDbs();
    } catch (e) {
      setLoadError(e instanceof SyntaxError ? ['JSON として読めません'] : 'problems' in (e as object) ? (e as { problems: string[] }).problems : [errText(e)]);
    }
  };

  // スクリプトとして保存したら、画面からは送らない（両方で送ると二重になる）
  const block = !rp ? '定義ファイルを読み込んでください' : scripted ? 'スクリプトとして保存したので、画面からは登録しません' : registerBlock(rp, site, { siteTyped, passwords, confirm });
  const scriptBlock = rp ? registerScriptBlock(rp, site, siteTyped, { on: revoke, groups }) : '定義ファイルを読み込んでください';
  const saveScript = () => {
    if (!rp || scriptBlock || scripted) return;
    setError('');
    // スクリプトにはパスワードを入れない。入れてあったものも消す（K-3・S15）
    setPasswords({});
    setConfirm('');
    try {
      const s = registerScript(rp, site, currentSite(site, siteUuid), new Date(), revoke ? groups : null);
      downloadText(s.name, s.text, 'text/x-python');
      setScripted(s.name);
    } catch (e) {
      setError(errText(e));
    }
  };
  const envs = rp ? passwordEnvs(rp) : [];

  const run = async () => {
    if (!file || !rp || block) return;
    // パスワードは送る分だけ取り出して、入力欄からはすぐ消す（K-3・S15）
    const secrets = Object.fromEntries(envs.map((k) => [k, passwords[k] ?? '']));
    setPasswords({});
    setConfirm('');
    const ctrl = new AbortController();
    stop.current = ctrl;
    const amb = mb.withSignal(ctrl.signal);
    setRunning(true);
    setWork((w) => ({ ...w, running: '登録' }));
    setError('');
    setNotice('');
    const o = { onProgress: setProgress, shouldStop: () => ctrl.signal.aborted };
    try {
      // 送る直前に、つないでいる先がつないだときと同じかを確かめる（F-6）
      const live = await siteInfo(amb, site.name);
      const moved = liveSiteStop(site, siteUuid, live.uuid ?? '');
      if (moved) throw new Error(moved);
      // 実行者も送る前に取る（送ったあとの読み取りが失敗して、登録の結果と記録を失わないように。F-8）
      const executor = await executorOf(amb);
      const { plan, log, groups: revoked } = await executeRegistration(amb, file.defs, site.name, rp, secrets, o, revoke);
      if (log.stopped && log.items.length === 0) {
        setNotice('登録する前に止めました。何も登録していません。');
        return;
      }
      const record = makeRegistrationRecord(plan, currentSite(site, siteUuid), executor, log, new Date(), revoked);
      setResult({ record, saved: false });
      onRegistered();
    } catch (e) {
      if (ctrl.signal.aborted) setNotice('登録する前に止めました。何も登録していません。');
      else setError(`${errText(e)}（パスワードは消したので、もう一度入れてください）`);
    } finally {
      stop.current = null;
      setRunning(false);
      setWork((w) => ({ ...w, running: '' }));
    }
  };

  if (result) {
    const log = result.record.results;
    const done = registeredOf(log);
    const failed = log.items.filter((i) => !i.ok && i.kind === 'データソース');
    const revoked = result.record.revokedGroups ?? null;
    const shortfall = revokeShortfall(result.record);
    const itemOf = (name: string) => log.items.find((i) => i.name === name && i.kind === 'データソース');
    return (
      <section>
        <h2>データソースの一括登録</h2>
        <div className="actions">
          <button
            className="primary"
            onClick={() => {
              downloadJson(fileName('register', site, stamp()), result.record);
              setResult({ ...result, saved: true });
            }}
          >
            登録の記録を保存
          </button>
          {result.saved ? <Badge tone="ok">保存しました</Badge> : <Badge tone="warn">まだ保存していません</Badge>}
          <button
            disabled={!result.saved}
            onClick={() => {
              setResult(null);
              setFile(null);
              setDbs(null);
              setGroups(null);
              setSiteTyped('');
            }}
          >
            ほかの定義ファイルで登録する
          </button>
        </div>
        <Counts
          items={[
            ['登録した', done.length],
            ['失敗', failed.length],
            ['飛ばした（登録済み）', result.record.rows.filter((r) => r.action === 'skip').length],
          ]}
        />
        {log.stopped && <Notice tone="warn">途中で止めました。登録していないものがあります。もう一度定義ファイルを読み込むと、登録済みのものは飛ばして続きを登録できます。</Notice>}
        {failed.length > 0 ? (
          <Notice tone="bad">{failed.length} 件を登録できませんでした。接続先やパスワードを確かめて、もう一度定義ファイルを読み込んでください（登録できたものは飛ばします）。</Notice>
        ) : (
          !log.stopped && <Notice tone="ok">登録するものは、すべて登録できました。Metabase がテーブルの読み取り（同期）を始めています。</Notice>
        )}
        {done.length > 0 &&
          (shortfall && shortfall.length > 0 ? (
            <Notice tone="bad">
              次のデータソースは、データの権限を外せていません。全員が見られるおそれがあるので、構成の出力の変更（F-4）でデータの権限を外してください。
              <ul>
                {shortfall.map((s) => (
                  <li key={s.id}>
                    {s.name}（ID {s.id}）：{s.reason}
                  </li>
                ))}
              </ul>
            </Notice>
          ) : revoked ? (
            <Notice tone="info">
              登録したデータソースから、管理者のほかのグループ（{revoked.join('、') || 'なし'}）のデータの権限を外しました。付け替えを送ると、旧と同じ権限が付きます。
            </Notice>
          ) : (
            <Notice tone="warn">登録したデータソースには、Metabase の既定で All Users（全員）のデータの権限が付いています。付け替えを送るまでは、全員が見られます。</Notice>
          ))}
        <table className="grid">
          <thead>
            <tr>
              <th>名前</th>
              <th>接続先</th>
              <th>判定</th>
              <th>結果</th>
            </tr>
          </thead>
          <tbody>
            {result.record.rows.map((r) => {
              const it = itemOf(r.name);
              return (
                <tr key={r.name}>
                  <td>{r.name}</td>
                  <td className="small">{r.target}</td>
                  <td>{actionLabel[r.action]}</td>
                  <td>
                    {r.action === 'skip' ? (
                      <span className="small muted">{r.reason}</span>
                    ) : !it ? (
                      <span className="small muted">送っていません</span>
                    ) : it.ok ? (
                      <Badge tone="ok">登録しました（ID {it.id}）</Badge>
                    ) : (
                      <span className="small">{it.error}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {done.length > 0 && (
          <Notice tone="info">
            登録したデータソース（ID {done.map((d) => d.id).join('、')}）は、このツールでは外しません。外すときは、使っている質問がないことを確かめてから、Metabase の 管理 &gt; データベース で手で削除してください（手順は docs/tool/registration.md）。
          </Notice>
        )}
      </section>
    );
  }

  return (
    <section>
      <h2>データソースの一括登録</h2>
      <p className="lead">
        定義ファイル（サイトごと。ホスト・ポート・DB 名・ユーザー名だけを書いたもの）から、サイト「{site.name}」に新しいデータソースをまとめて登録します。登録済みのもの（同じ名前、または同じ接続先）は登録しません。パスワードはファイルに書かず、ここで入れます。
      </p>
      <div className="actions">
        <label className="file">
          定義ファイルを読み込む
          <input type="file" accept="application/json" disabled={busy} onChange={(e) => void load(e.target)} />
        </label>
        {file && (
          <button disabled={busy} onClick={() => void readDbs()}>
            サイトの登録を読み直す
          </button>
        )}
        {file && <span className="muted small">{file.name}</span>}
      </div>
      <p className="muted small">定義ファイルは作業用 PC の work/ に置き、リポジトリには入れないでください。形は docs/tool/registration.md と、検証環境の例 tool/register.example.json を見てください。</p>
      {loadError.length > 0 && (
        <Notice tone="bad">
          定義ファイルを読み込めませんでした。
          <ul>
            {loadError.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      {rp && (
        <>
          <h3>登録する・飛ばす・止める</h3>
          {rp.stops.length > 0 && (
            <Notice tone="bad">
              止める理由があるので、登録しません。
              <ul>
                {rp.stops.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </Notice>
          )}
          <table className="grid regs">
            <thead>
              <tr>
                <th>名前</th>
                <th>判定</th>
                <th>理由</th>
                <th>種類</th>
                <th>接続先</th>
                <th>ユーザー名</th>
                <th>パスワードの置き場</th>
              </tr>
            </thead>
            <tbody>
              {rp.rows.map((r) => (
                <tr key={r.def.name}>
                  <td>{r.def.name}</td>
                  <td>
                    <Badge tone={r.action === 'register' ? 'info' : r.action === 'skip' ? 'ok' : 'bad'}>{actionLabel[r.action]}</Badge>
                  </td>
                  <td className="small reason">{r.reason}</td>
                  <td className="small">{ENGINES[r.def.engine].label}</td>
                  <td className="small">
                    {r.def.host}:{r.def.port} / {r.def.dbname}
                    {r.def.ssl ? '（SSL）' : ''}
                  </td>
                  <td className="small">{r.def.user}</td>
                  <td className="small">{r.def.passwordEnv}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {toRegister(rp).length > 0 && rp.stops.length === 0 && (
            <label className="box" style={{ display: 'block' }}>
              <input type="checkbox" checked={revoke} disabled={running || !!scripted} onChange={(e) => setRevoke(e.target.checked)} />
              登録した直後に、管理者のほかのグループ（{groups ? groups.filter((g) => g.id !== ADMIN_GROUP_ID).map((g) => g.name).join('、') : '…'}）のデータの権限を外す
              <span className="muted small">
                （Metabase は、登録したデータソースに All Users のデータの権限（SQL を含む）を付けます。外しておくと、付け替えを送るまでと、付け替えを元に戻したあとに、全員が見られることはありません。付け替えを送ると、旧と同じ権限が付きます）
              </span>
            </label>
          )}
          {dry && dry.steps.length > 0 && <DryRun plan={dry} />}
          {toRegister(rp).length > 0 && rp.stops.length === 0 && (
            <ol className="steps-list">
              <li>
                <SiteConfirm site={site} siteUuid={siteUuid} action="データソースを登録します" typed={siteTyped} onTyped={setSiteTyped} disabled={running || !!scripted} />
              </li>
              <li>
                <div>
                  パスワードを入れてください。定義ファイルの passwordEnv ごとに 1 つです。送ったらすぐ消し、どこにも保存しません（記録にも入れません）。下の「スクリプトとして保存」を使うときは、ここでは入れません。
                </div>
                {envs.map((k) => (
                  <label key={k} className="field">
                    <span className="small">{k}</span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={`${k} のパスワード`}
                      value={passwords[k] ?? ''}
                      disabled={running || !!scripted}
                      onChange={(e) => setPasswords((p) => ({ ...p, [k]: e.target.value }))}
                    />
                  </label>
                ))}
              </li>
              <li>
                <div>
                  確認のため、<b>登録</b> と打ってください。
                </div>
                <input value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="登録の確認の入力" disabled={running || !!scripted} />
              </li>
              <li>
                <div>送る直前にサイトの登録を読み直し、上の一覧と変わっていれば送りません。登録中はほかの画面へ移れません。</div>
                <button className="danger" onClick={() => void run()} disabled={!!block || running || busy}>
                  {running ? '登録しています…' : `「${site.name}」に ${toRegister(rp).length} 件を登録する`}
                </button>
                {running && (
                  <button onClick={() => stop.current?.abort()} className="secondary">
                    途中で止める
                  </button>
                )}
                {!running && block && <div className="muted small">{block}</div>}
              </li>
            </ol>
          )}
          {toRegister(rp).length > 0 && rp.stops.length === 0 && (
            <>
              <h3>または、スクリプトとして保存する</h3>
              <p className="small">
                ここで送る代わりに、同じ登録を Python スクリプトとして保存し、ターミナルで流せます（1 は同じく要ります）。パスワードはここでは入れず、流すときに passwordEnv の名前の環境変数で渡します。流し方は docs/tool/script.md にあります。
              </p>
              <div className="actions">
                <button onClick={saveScript} disabled={!!scriptBlock || !!scripted || running || busy}>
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
          {toRegister(rp).length === 0 && rp.stops.length === 0 && <Notice tone="ok">登録するものはありません（全部登録済みです）。</Notice>}
        </>
      )}
      <ProgressBar p={running ? progress : null} />
      {notice && <Notice tone="warn">{notice}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
    </section>
  );
}
