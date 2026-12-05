// 付け替えの画面で共有する部品：結果の表、進み具合、書き込む先のサイトの確かめ、送る呼び出しの一覧（ドライラン）

import type { Progress } from '../../api/executor';
import { rollbackAdvice, type ExecutionLog } from '../../core/backup';
import { counts, isRef, type ExecutionPlan, type Ref } from '../../core/execplan';
import type { Site } from '../../relay/sites';
import { Badge, Counts, Notice } from '../../ui/ui';
import { siteConfirmed } from '../switchModel';

// subject は結果の文の主語（実行は「書き換えた」、元に戻すは「元に戻した」）
// runs は質問を実行して比べた表を出すか（F-4 の変更では質問を実行しないので出さない）
export function ResultTables({
  log,
  advise = true,
  subject = '書き換えた',
  runs = true,
  adviceOf = rollbackAdvice,
}: {
  log: ExecutionLog;
  advise?: boolean;
  subject?: string;
  runs?: boolean;
  adviceOf?: (log: ExecutionLog) => { level: 'strong' | 'check'; message: string } | null; // 元に戻すよう促す文（F-4 は F-4 の文）
}) {
  const failed = log.items.filter((i) => !i.ok);
  const diff = log.runs.filter((r) => !r.same);
  const advice = advise ? adviceOf(log) : null;
  return (
    <>
      <Counts
        items={[
          ['送った件数', log.items.length],
          ['失敗', failed.length],
          ...(runs
            ? ([
                ['実行して比べた質問', log.runs.length],
                ['結果が変わった質問', diff.length],
              ] as [string, number][])
            : []),
        ]}
      />
      {/* 失敗や途中で止めたときは、元に戻すよう強く促す（R2・S8。自動では戻さない） */}
      {advice && <Notice tone={advice.level === 'strong' ? 'bad' : 'warn'}>{advice.message}</Notice>}
      {log.stopped ? (
        <Notice tone="warn">
          途中で止めました。送ったのは {log.items.length}
          {log.total !== undefined ? ` / ${log.total}` : ''} 件です{failed.length > 0 ? `（うち ${failed.length} 件は失敗）` : ''}。
        </Notice>
      ) : failed.length === 0 ? (
        <Notice tone="ok">すべて送れました。</Notice>
      ) : (
        <Notice tone="bad">{failed.length} 件が失敗しました。下の表で内容を確かめてください。</Notice>
      )}
      {log.runs.length > 0 && diff.length === 0 && <Notice tone="ok">{subject}質問は、すべて前と同じ結果（成功かどうかと行数）でした。</Notice>}
      {runs && <h3>質問の実行結果の比べ</h3>}
      {runs && <table className="grid">
        <thead>
          <tr>
            <th>ID</th>
            <th>名前</th>
            <th>前</th>
            <th>後</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {log.runs.map((r) => (
            <tr key={r.id}>
              <td className="num">{r.id}</td>
              <td>{r.name}</td>
              <td>{r.before ? `${r.before.status}・${r.before.rowCount} 行` : '―'}</td>
              <td>
                {r.after ? `${r.after.status}・${r.after.rowCount} 行` : '―'}
                {r.after?.error && <div className="small muted">{r.after.error.slice(0, 200)}</div>}
              </td>
              <td>{r.same ? <Badge tone="ok">同じ</Badge> : <Badge tone="warn">違う</Badge>}</td>
            </tr>
          ))}
        </tbody>
      </table>}
      <h3>送った内容</h3>
      <table className="grid">
        <thead>
          <tr>
            <th>種類</th>
            <th>ID</th>
            <th>名前</th>
            <th>結果</th>
          </tr>
        </thead>
        <tbody>
          {log.items.map((i, n) => (
            <tr key={n}>
              <td>{i.kind}</td>
              <td className="num">{i.id}</td>
              <td>{i.name}</td>
              <td>{i.ok ? i.done ? <Badge tone="info">済んでいた</Badge> : <Badge tone="ok">成功</Badge> : <span className="small">{i.error}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function ProgressBar({ p }: { p: Progress | null }) {
  if (!p) return null;
  const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
  return (
    <div className="progress" role="status">
      <div>
        {p.phase}：{p.done} / {p.total}
      </div>
      <div className="bar">
        <div style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

// 書き込む先のサイトを確かめる（F-6）。環境区分・サイト名・URL を出し、サイト名を打ってもらう
export function SiteConfirm({
  site,
  siteUuid,
  action,
  typed,
  onTyped,
  disabled,
}: {
  site: Site;
  siteUuid: string;
  action: string;
  typed: string;
  onTyped: (s: string) => void;
  disabled: boolean;
}) {
  const ok = siteConfirmed(site, typed);
  return (
    <div className={site.environment === '本番' ? 'confirm-site confirm-prod' : 'confirm-site'}>
      <div className="confirm-head">
        <span className={`env env-${site.environment}`}>{site.environment}</span>
        <strong>{site.name}</strong>
        <span className="muted small">{site.url}</span>
        <span className="muted small">site-uuid：{siteUuid || '（取れませんでした）'}</span>
      </div>
      <div>
        このサイトに{action}。{site.environment === '本番' ? '本番環境です。' : ''}書き込む先が合っていれば、サイト名 <b>{site.name}</b> を打ってください。
      </div>
      <input value={typed} onChange={(e) => onTyped(e.target.value)} aria-label="書き込む先のサイト名" disabled={disabled} />
      {ok && <Badge tone="ok">確かめました</Badge>}
    </div>
  );
}

const pathText = (path: (string | Ref)[]) =>
  path.map((p) => (typeof p === 'string' ? p : `{${p.$ref} の ${p.$path.join('.')}}`)).join('');

// 送る呼び出しの一覧（ドライラン。F-8）。実行計画をそのまま出す（まだ何も送らない）
export function DryRun({ plan }: { plan: ExecutionPlan }) {
  const shown = plan.steps.filter((s) => s.request && (counts(s) || s.item));
  const phases = [...new Set(shown.map((s) => s.phase))];
  return (
    <>
      <Counts items={phases.map((ph) => [ph, shown.filter((s) => s.phase === ph && counts(s)).length] as [string, number])} />
      <details className="box dryrun">
        <summary>
          送る呼び出しを上から順に見る（{shown.length} 件
          {shown.length > shown.filter(counts).length &&
            `。上の件数のほかに、送る直前の権限の読み取りや、作ったあとに付加項目を付ける呼び出し ${shown.length - shown.filter(counts).length} 件を含む`}
          ）
        </summary>
        <table className="grid">
          <thead>
            <tr>
              <th>#</th>
              <th>段</th>
              <th>呼び出し</th>
              <th>対象</th>
              <th>送らない条件</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s, i) => (
              <tr key={s.key}>
                <td className="num">{i + 1}</td>
                <td>{s.phase}</td>
                <td>
                  <code className="small">
                    {s.request!.method} {pathText(s.request!.path)}
                  </code>
                </td>
                <td>{s.item ? `${s.item.name}${isRef(s.item.id) || s.item.id === '-' ? '' : `（${s.item.id}）`}` : ''}</td>
                <td className="small">{(s.skipIf ?? []).length > 0 ? `${[...new Set(s.skipIf!.flatMap((x) => Object.keys(x.on)))].join('、')} が送れなかったとき` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}
