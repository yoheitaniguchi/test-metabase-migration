// 画面の全体：左にステップの一覧、右にそのステップの中身

import { useMemo, useState } from 'react';
import { extractOld, type OldSource } from './api/extract';
import type { MigrationPlan } from './core/backup';
import { buildMapping, emptyOverrides, type Overrides } from './core/mapping';
import { chooseCards, planCard, planDashboard, planMetadata, planPermissions } from './core/plan';
import type { Database, DatabaseMetadata } from './core/types';
import { Connect, type Connection } from './steps/Connect';
import { Execute } from './steps/Execute';
import { NewSourceView } from './steps/NewSourceView';
import { OldSourceView } from './steps/OldSourceView';
import { Review } from './steps/Review';
import { Rollback } from './steps/Rollback';
import { SelectSources } from './steps/SelectSources';
import { Notice } from './ui';

const STEPS = ['接続', 'ソースの指定', '旧ソースの抽出', '新ソースの取得', '移行内容の確認', '実行'] as const;
type View = number | 'rollback';

export default function App() {
  const [view, setView] = useState<View>(0);
  const [conn, setConn] = useState<Connection | null>(null);
  const [dbs, setDbs] = useState<Database[]>([]);
  const [oldId, setOldId] = useState<number | null>(null);
  const [newId, setNewId] = useState<number | null>(null);
  const [oldSrc, setOldSrc] = useState<OldSource | null>(null);
  const [newMd, setNewMd] = useState<DatabaseMetadata | null>(null);
  const [overrides, setOverrides] = useState<Overrides>(emptyOverrides());
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [executed, setExecuted] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const oldDb = dbs.find((d) => d.id === oldId) ?? null;
  const newDb = dbs.find((d) => d.id === newId) ?? null;

  const mapping = useMemo(
    () => (oldSrc && newMd ? buildMapping(oldSrc.md, newMd, overrides) : null),
    [oldSrc, newMd, overrides],
  );

  const derived = useMemo(() => {
    if (!oldSrc || !newMd || !mapping) return null;
    const enginesDiffer = oldSrc.md.engine !== newMd.engine;
    const { cards, chosen } = chooseCards(
      oldSrc.cards.map((c) => planCard(c, mapping, enginesDiffer)),
      excluded,
    );
    const ids = new Set(chosen.map((p) => p.card.id));
    const dashboards = oldSrc.dashboards.map((d) => planDashboard(d, mapping, ids)).filter((d) => d.changed > 0 || d.warnings.length > 0);
    const meta = planMetadata(oldSrc.md, newMd, mapping);
    const perms = planPermissions(oldSrc.graph, mapping, oldSrc.groups, newMd);
    const plan: MigrationPlan = {
      cards: chosen,
      dashboards: dashboards.filter((d) => d.changed > 0),
      meta: meta.changes,
      permissions: perms.changes,
    };
    return { cards, dashboards, meta, perms, plan };
  }, [oldSrc, newMd, mapping, excluded]);

  // 前のステップを変えたら、後ろのステップの結果を消す
  const resetFrom = (step: number) => {
    if (step <= 2) setOldSrc(null);
    if (step <= 3) {
      setNewMd(null);
      setOverrides(emptyOverrides());
    }
    if (step <= 4) setExcluded(new Set());
    setExecuted(false);
  };

  const guard = async (label: string, f: () => Promise<void>) => {
    setBusy(label);
    setError('');
    try {
      await f();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  const doneUpTo = [!!conn?.user.is_superuser, !!(oldDb && newDb), !!oldSrc, !!newMd, !!derived, executed];
  const canOpen = (i: number) => i === 0 || doneUpTo.slice(0, i).every(Boolean);

  const next = async () => {
    if (typeof view !== 'number' || !conn) return;
    if (view === 0)
      await guard('データソースを読んでいます', async () => {
        setDbs(await conn.mb.databases());
        setView(1);
      });
    else if (view === 1 && oldId !== null)
      await guard('旧データソースを読んでいます', async () => {
        setOldSrc(await extractOld(conn.mb, oldId, setBusy));
        setView(2);
      });
    else if (view === 2 && newId !== null)
      await guard('新データソースを読んでいます', async () => {
        setNewMd(await conn.mb.metadata(newId));
        setView(3);
      });
    else if (view === 3) setView(4);
    else if (view === 4) setView(5);
  };

  const resync = () =>
    guard('新データソースを同期しています', async () => {
      if (!conn || newId === null) return;
      await conn.mb.syncSchema(newId);
      await new Promise((r) => setTimeout(r, 5000));
      setNewMd(await conn.mb.metadata(newId));
    });

  const nextDisabled = !!busy || typeof view !== 'number' || view >= 5 || !doneUpTo[view];

  return (
    <div className="layout">
      <aside>
        <div className="brand">データソース付け替え</div>
        <ol className="nav">
          {STEPS.map((s, i) => (
            <li key={s}>
              <button
                className={view === i ? 'nav-on' : undefined}
                disabled={!canOpen(i) || !!busy}
                onClick={() => setView(i)}
                aria-current={view === i ? 'step' : undefined}
              >
                <span className={doneUpTo[i] ? 'dot dot-done' : 'dot'}>{doneUpTo[i] ? '✓' : i}</span>
                {s}
              </button>
            </li>
          ))}
        </ol>
        <hr />
        <button className={view === 'rollback' ? 'nav-on nav-plain' : 'nav-plain'} onClick={() => setView('rollback')} disabled={!!busy}>
          元に戻す
        </button>
        {oldDb && newDb && (
          <div className="side-note">
            旧：{oldDb.name}（{oldDb.id}）
            <br />
            新：{newDb.name}（{newDb.id}）
          </div>
        )}
      </aside>
      <main>
        {view === 0 && (
          <Connect
            conn={conn}
            onConnected={(c) => {
              setConn(c);
              setDbs([]);
              setOldId(null);
              setNewId(null);
              resetFrom(2);
            }}
          />
        )}
        {view === 1 && (
          <SelectSources
            dbs={dbs}
            oldId={oldId}
            newId={newId}
            onChange={(o, n) => {
              setOldId(o);
              setNewId(n);
              resetFrom(2);
            }}
          />
        )}
        {view === 2 && oldSrc && oldId !== null && <OldSourceView src={oldSrc} oldDbId={oldId} />}
        {view === 3 && newMd && mapping && (
          <NewSourceView
            newMd={newMd}
            mapping={mapping}
            overrides={overrides}
            onOverrides={(o) => {
              setOverrides(o);
              setExcluded(new Set());
              setExecuted(false);
            }}
            onResync={resync}
            busy={!!busy}
          />
        )}
        {view === 4 && derived && (
          <Review
            cards={derived.cards}
            excluded={excluded}
            onToggle={(id) => {
              const s = new Set(excluded);
              if (s.has(id)) s.delete(id);
              else s.add(id);
              setExcluded(s);
            }}
            dashboards={derived.dashboards}
            meta={derived.meta.changes}
            metaWarnings={derived.meta.warnings}
            permissions={derived.perms.changes}
            permissionWarnings={derived.perms.warnings}
          />
        )}
        {view === 5 && derived && conn && oldDb && newDb && (
          <Execute
            mb={conn.mb}
            plan={derived.plan}
            oldDb={{ id: oldDb.id, name: oldDb.name }}
            newDb={{ id: newDb.id, name: newDb.name }}
            onDone={() => setExecuted(true)}
          />
        )}
        {view === 'rollback' && <Rollback mb={conn?.mb ?? null} />}

        {busy && <Notice tone="info">{busy}…</Notice>}
        {error && <Notice tone="bad">{error}</Notice>}
        {typeof view === 'number' && view < 5 && (
          <div className="footer">
            <button className="primary" onClick={next} disabled={nextDisabled}>
              次へ：{STEPS[view + 1]}
            </button>
          </div>
        )}
      </main>
    </div>
  );
}
