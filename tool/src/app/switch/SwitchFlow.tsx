// データソースの付け替えの手順（#29）：組を選ぶ → 対応づけ → 確認 → 実行。
// 芯の buildSitePlan で全部の組を 1 つの計画にまとめ、実行器の executeSite で 1 回で送る（R1）。
// 安全策（safety-measures.md）のうち、ここが担うもの：S9（前の段を変えたら後ろを消す）、S3 の画面側（実行したら前の段を固める）、
// S4（読み込み中・実行中は段を移れない）。実行の段の安全策は ExecuteStep.tsx

import { useEffect, useMemo, useState } from 'react';
import { extractOld, type OldSource } from '../../api/extract';
import type { Metabase } from '../../api/metabase';
import type { Backup } from '../../core/backup';
import { buildMapping } from '../../core/mapping';
import { buildSitePlan, type SitePairInput } from '../../core/sitePlan';
import type { Database, DatabaseMetadata } from '../../core/types';
import type { Site } from '../../relay/sites';
import { Notice, Tabs } from '../../ui/ui';
import { navLocked } from '../session';
import { changeRows as changeRows_, completeRows, currentSite, newRow, rowProblems, saveBlock, type PairRow } from '../switchModel';
import { useWork } from '../work';
import { ExecuteStep, type ExecResult } from './ExecuteStep';
import { MappingStep } from './MappingStep';
import { PairsStep } from './PairsStep';
import { ReviewStep, SiteDashboards } from './ReviewStep';

const STEPS = ['組を選ぶ', '対応づけ', '内容の確認', '実行'] as const;

// 組ごとに読み出したもの。旧・新の ID が行と合うときだけ使う（組を選び直したら読み直す。S9）
interface Read {
  oldId: number;
  newId: number;
  source: OldSource;
  newMd: DatabaseMetadata;
}

export function SwitchFlow({
  mb,
  site,
  siteUuid,
  records,
  dbsVersion,
  onExecuted,
  onUnsaved,
  canRollback,
  onRollback,
}: {
  mb: Metabase;
  site: Site;
  siteUuid: string;
  records: Backup[];
  dbsVersion: number; // 増えたら、データソースの一覧を読み直す（一括登録で登録したあと）
  onExecuted: (b: Backup) => void; // 実行した記録（同じ計画の再実行の確かめに足す。S3）
  onUnsaved: (unsaved: boolean) => void;
  canRollback: boolean; // 元に戻すの画面を開けるか（サイトの取り違えなどで止める理由があるときは開けない）
  onRollback: (b: Backup) => void;
}) {
  const { work, setWork } = useWork();
  const [step, setStep] = useState(0);
  const [dbs, setDbs] = useState<Database[]>([]);
  const [rows, setRows] = useState<PairRow[]>(() => [newRow()]);
  const [reads, setReads] = useState<Record<string, Read>>({});
  const [excluded, setExcluded] = useState<Record<string, Set<number>>>({});
  const [tab, setTab] = useState('');
  const [result, setResult] = useState<ExecResult | null>(null);
  // スクリプトとして保存したファイル名（#44）。段を行き来しても消えないよう、ここに置く。保存したら、この計画は画面からは送らない
  const [scripted, setScripted] = useState('');
  const [error, setError] = useState('');

  const guard = async (label: string, f: () => Promise<void>) => {
    setWork((w) => ({ ...w, busy: label }));
    setError('');
    try {
      await f();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWork((w) => ({ ...w, busy: '' }));
    }
  };

  // つないだサイトのデータソースの一覧（つなぐたびと、一括登録で登録したあと）
  useEffect(() => {
    let live = true;
    mb.databases()
      .then((d) => live && setDbs(d))
      .catch((e: unknown) => live && setError(`データソースの一覧を読めませんでした：${e instanceof Error ? e.message : String(e)}`));
    return () => {
      live = false;
    };
  }, [mb, dbsVersion]);

  useEffect(() => onUnsaved(!!result && !result.saved), [result, onUnsaved]);

  const locked = !!result || !!scripted; // 実行した、またはスクリプトとして保存したら前の段を固める（S3 の画面側）
  const readOf = (r: PairRow) => {
    const x = reads[r.key];
    return x && x.oldId === r.oldId && x.newId === r.newId ? x : null;
  };
  const complete = completeRows(rows);
  const problems = rowProblems(rows, dbs);
  const allRead = complete.length > 0 && complete.every((r) => readOf(r));
  const dbName = (id: number) => dbs.find((d) => d.id === id)?.name ?? String(id);

  const mappings = useMemo(() => {
    const out: Record<string, ReturnType<typeof buildMapping>> = {};
    for (const r of complete) {
      const x = readOf(r);
      if (x) out[r.key] = buildMapping(x.source.md, x.newMd, r.overrides);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, reads]);

  const built = useMemo(() => {
    if (!allRead) return null;
    const inputs: SitePairInput[] = complete.map((r) => {
      const x = readOf(r)!;
      return {
        oldDb: { id: x.oldId, name: dbName(x.oldId) },
        newDb: { id: x.newId, name: dbName(x.newId) },
        source: x.source,
        newMd: x.newMd,
        overrides: r.overrides,
        excluded: excluded[r.key] ?? new Set(),
        include: r.include,
      };
    });
    return buildSitePlan(inputs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, reads, excluded, allRead, dbs]);

  const info = currentSite(site, siteUuid);
  const planOk = !!built && !saveBlock(built.plan, info, records);
  // 実行したあとは、確認の段の止める理由（実行済み）が出ても、実行の段（結果）は開ける
  const doneUpTo = [rows.length > 0 && problems.length === 0, allRead && problems.length === 0, planOk || !!result, !!result];
  const canOpen = (i: number) => i === 0 || doneUpTo.slice(0, i).every(Boolean);
  const nav = navLocked(work);

  // 前の段を変えたら、後ろの段の結果を消す（S9）。
  // - 組の旧か新を選び直したら、その組の読み出し・手で決めた対応・外した質問を消す（前のデータソース向けの対応を残さない）
  // - 手で決めた対応を変えたら、その組の外した質問を消す
  const changeRows = (next: PairRow[]) => {
    if (locked) return;
    const c = changeRows_(rows, next, reads, excluded);
    setExcluded(c.excluded);
    setReads(c.reads);
    setRows(c.rows);
  };

  const read = () =>
    guard('旧と新のデータソースの読み込み', async () => {
      const next = { ...reads };
      for (const [i, r] of complete.entries()) {
        if (readOf(r)) continue;
        const at = `組 ${i + 1}/${complete.length}`;
        const source = await extractOld(mb, r.oldId!, (t) => setWork((w) => ({ ...w, busy: `${at}：${t}` })));
        setWork((w) => ({ ...w, busy: `${at}：新データソースを読んでいます` }));
        const newMd = await mb.metadata(r.newId!);
        next[r.key] = { oldId: r.oldId!, newId: r.newId!, source, newMd };
      }
      setReads(next);
      setTab(complete[0]?.key ?? '');
      setStep(1);
    });

  const resync = (r: PairRow) =>
    guard('新データソースの同期', async () => {
      await mb.syncSchema(r.newId!);
      await new Promise((ok) => setTimeout(ok, 5000));
      const newMd = await mb.metadata(r.newId!);
      setReads((x) => ({ ...x, [r.key]: { ...x[r.key]!, newMd } }));
      setExcluded((x) => ({ ...x, [r.key]: new Set() }));
    });

  // 実行したあとに、旧データソースを読み直して計画を作り直す（実行記録を保存してから）
  const restart = () => {
    setResult(null);
    setScripted('');
    setReads({});
    setExcluded({});
    setStep(0);
  };

  const next = () => {
    if (step === 0) void read();
    else setStep(step + 1);
  };

  const pairTabs = complete.filter((r) => readOf(r));
  const current = pairTabs.find((r) => r.key === tab) ?? pairTabs[0];
  const pairName = (r: PairRow) => `${dbName(r.oldId!)} → ${dbName(r.newId!)}${r.include ? '' : '（入れない）'}`;
  const builtPair = (r: PairRow) => (r.include ? built?.pairs.find((p) => p.oldDb.id === r.oldId && p.newDb.id === r.newId) : undefined);

  return (
    <div>
      <ol className="stepper" aria-label="付け替えの段">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button className={step === i ? 'tab tab-on' : 'tab'} disabled={nav || !canOpen(i)} onClick={() => setStep(i)} aria-current={step === i ? 'step' : undefined}>
              {doneUpTo[i] ? '✓ ' : `${i + 1}. `}
              {s}
            </button>
          </li>
        ))}
      </ol>
      {(result || scripted) && (
        <div className="actions">
          <button onClick={restart} disabled={(!!result && !result.saved) || nav}>
            計画を作り直す（旧データソースを読み直す）
          </button>
          {result && !result.saved && <span className="muted small">実行記録を保存してから作り直せます</span>}
        </div>
      )}

      {step === 0 && <PairsStep site={site} dbs={dbs} rows={rows} locked={locked || nav} onRows={changeRows} />}

      {step === 1 && current && (
        <section>
          <h2>対応づけ</h2>
          <Tabs tabs={pairTabs.map((r) => [r.key, pairName(r)] as [string, string])} value={current.key} onChange={setTab} />
          <MappingStep
            key={current.key}
            newMd={readOf(current)!.newMd}
            mapping={mappings[current.key]!}
            overrides={current.overrides}
            onOverrides={(o) => changeRows(rows.map((r) => (r.key === current.key ? { ...r, overrides: o } : r)))}
            onResync={() => void resync(current)}
            busy={nav}
            locked={locked}
          />
        </section>
      )}

      {step === 2 && built && (
        <section>
          <h2>内容の確認</h2>
          <p className="lead">次の「実行」で、ここに出ている内容をまとめて書き換えます。ここではまだ何も変えていません。組ごとに計画に入れるかを選べます。</p>
          {locked && (
            <Notice tone="info">
              この内容で{result ? '実行しました' : 'スクリプトとして保存しました'}。対象を変えるときは、「計画を作り直す」から旧データソースを読み直してください。
            </Notice>
          )}
          {built.plan.stops.map((s) => (
            <Notice key={s} tone="bad">
              {s}
            </Notice>
          ))}
          {(() => {
            const why = saveBlock(built.plan, info, records);
            return why && !built.plan.stops.length ? <Notice tone="bad">{why}</Notice> : null;
          })()}
          <table className="grid">
            <thead>
              <tr>
                <th>計画に入れる</th>
                <th>組</th>
                <th>書き換える質問</th>
                <th>書き換えられない質問</th>
              </tr>
            </thead>
            <tbody>
              {pairTabs.map((r) => {
                const p = builtPair(r);
                return (
                  <tr key={r.key}>
                    <td className="center">
                      <input
                        type="checkbox"
                        aria-label={`${pairName(r)} を計画に入れる`}
                        checked={r.include}
                        disabled={locked}
                        onChange={() => changeRows(rows.map((x) => (x.key === r.key ? { ...x, include: !x.include } : x)))}
                      />
                    </td>
                    <td>{pairName(r)}</td>
                    <td className="num">{p ? p.plan.cards.length : '―'}</td>
                    <td className="num">{p ? p.cards.filter((c) => c.status === 'blocked').length : '―'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <Tabs
            tabs={[...pairTabs.filter((r) => builtPair(r)).map((r) => [r.key, pairName(r)] as [string, string]), ['site-dashboards', `ダッシュボード（${built.dashboards.length}）`]]}
            value={tab === 'site-dashboards' || pairTabs.some((r) => r.key === tab && builtPair(r)) ? tab : (pairTabs.find((r) => builtPair(r))?.key ?? 'site-dashboards')}
            onChange={setTab}
          />
          {(() => {
            const r = pairTabs.find((x) => x.key === tab && builtPair(x)) ?? (tab === 'site-dashboards' ? undefined : pairTabs.find((x) => builtPair(x)));
            if (!r) return <SiteDashboards dashboards={built.dashboards} />;
            const p = builtPair(r)!;
            const ex = excluded[r.key] ?? new Set<number>();
            return (
              <ReviewStep
                key={r.key}
                cards={p.cards}
                excluded={ex}
                locked={locked}
                onToggle={(id) => {
                  if (locked) return;
                  const s = new Set(ex);
                  if (s.has(id)) s.delete(id);
                  else s.add(id);
                  setExcluded({ ...excluded, [r.key]: s });
                }}
                meta={p.meta.changes}
                metaWarnings={p.meta.warnings}
                permissions={p.perms.changes}
                permissionWarnings={p.perms.warnings}
                legacy={p.legacy}
              />
            );
          })()}
        </section>
      )}

      {step === 3 && built && (
        <ExecuteStep
          mb={mb}
          site={site}
          siteUuid={siteUuid}
          sp={built.plan}
          records={records}
          result={result}
          scripted={scripted}
          onScripted={setScripted}
          onResult={(r) => {
            if (!result) onExecuted(r.backup);
            setResult(r);
          }}
          canRollback={canRollback}
          onRollback={onRollback}
        />
      )}

      {work.busy && <Notice tone="info">{work.busy}…</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {step < 3 && (
        <div className="footer">
          <button className="primary" onClick={next} disabled={nav || !doneUpTo[step]}>
            {step === 0 ? (allRead ? '次へ：対応づけ' : '旧と新を読み出して、次へ：対応づけ') : `次へ：${STEPS[step + 1]}`}
          </button>
        </div>
      )}
    </div>
  );
}
