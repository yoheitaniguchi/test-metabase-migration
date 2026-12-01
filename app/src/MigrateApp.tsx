// 環境の移行：旧 Metabase の中身を、新 Metabase へ移す（Python の mb_migrate.py と同じことを画面で行う）。
// 今は読むだけの部分（接続・読み出し・棚卸し）。新環境への登録と確認は次の段階で足す。

import { useEffect, useState } from 'react';
import type { ExportBundle } from './core/migrate/bundle';
import { NEW_PROXY, OLD_PROXY } from './proxy';
import { sameMetabase } from './core/migrate/same';
import { Connect, type Connection } from './steps/Connect';
import { ExportStep } from './steps/migrate/ExportStep';
import { InventoryStep } from './steps/migrate/InventoryStep';
import { Notice } from './ui';

const STEPS = ['接続', '旧環境の読み出し', '棚卸し'] as const;
const LATER = ['データソースの対応', '移行内容の確認', '実行', '確認'];

export default function MigrateApp({ onHome }: { onHome: () => void }) {
  const [view, setView] = useState(0);
  const [oldConn, setOldConn] = useState<Connection | null>(null);
  const [newConn, setNewConn] = useState<Connection | null>(null);
  const [bundle, setBundle] = useState<ExportBundle | null>(null);
  const [saved, setSaved] = useState(true);
  const [running, setRunning] = useState(false);

  // 読み出した中身をまだ保存していないときは、ページを閉じる前に確かめる
  const unsaved = running || (!!bundle && !saved);
  useEffect(() => {
    if (!unsaved) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unsaved]);

  // 旧と新が同じ Metabase なら、旧につながっていても使わない（取り違えを防ぐ）
  const sameUrl = !!oldConn && !!newConn && sameMetabase(oldConn, newConn);
  const oldOk = !!oldConn?.user.is_superuser && !sameUrl;
  // 旧につながっているか、前に読み出したものを読み込めば先へ進める
  const doneUpTo = [!sameUrl && (oldOk || !!bundle), !!bundle, !!bundle];
  const canOpen = (i: number) => i === 0 || (!sameUrl && (i === 1 || doneUpTo.slice(0, i).every(Boolean)));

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
                onClick={() => setView(i)}
                aria-current={view === i ? 'step' : undefined}
              >
                <span className={doneUpTo[i] ? 'dot dot-done' : 'dot'}>{doneUpTo[i] ? '✓' : i}</span>
                {s}
              </button>
            </li>
          ))}
          {LATER.map((s, i) => (
            <li key={s}>
              <button disabled title="次の段階で作ります">
                <span className="dot">{STEPS.length + i}</span>
                {s}
              </button>
            </li>
          ))}
        </ol>
        <div className="side-note">3〜6 は次の段階で作ります。</div>
        <hr />
        <button
          className="nav-plain"
          disabled={running}
          onClick={() => {
            if (unsaved && !window.confirm('読み出した中身をまだ保存していません。最初の画面に戻ると消えます。戻りますか？')) return;
            void oldConn?.mb.logout();
            void newConn?.mb.logout();
            onHome();
          }}
        >
          最初の画面へ
        </button>
        {(oldConn || bundle) && (
          <div className="side-note">
            旧：{oldConn?.mb.url ?? bundle?.meta.source_url}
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
              どちらも管理者のアカウントでつなぎます。パスワードはこの画面の中だけで使い、どこにも保存しません。今の段階で使うのは旧環境だけです（新環境は、次の段階で作る登録と確認で使います）。
            </p>
            {sameUrl && <Notice tone="bad">旧と新が同じ Metabase です（URL か、Metabase に固有の ID が同じ）。取り違えを防ぐため、別の Metabase につなぎ直すまで先へ進めません。</Notice>}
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
                  onConnected={setNewConn}
                  onDisconnect={() => setNewConn(null)}
                  proxy={NEW_PROXY}
                  title="新環境"
                  lead="移行先の Metabase。次の段階で、ここに登録します。"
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
            onBundle={(b, s) => {
              setBundle(b);
              setSaved(s);
            }}
            onBusy={setRunning}
          />
        )}
        {view === 2 && bundle && <InventoryStep bundle={bundle} />}
        {view < STEPS.length - 1 && (
          <div className="footer">
            <button className="primary" onClick={() => setView(view + 1)} disabled={running || !doneUpTo[view] || (view === 0 && sameUrl)}>
              次へ：{STEPS[view + 1]}
            </button>
            {view === 0 && !oldOk && !bundle && (
              <span className="small muted">
                {' '}
                旧環境につなぐと進めます。前に読み出したものから始めるときは、左の「旧環境の読み出し」を開いてください。
              </span>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
