// 環境の移行 ステップ 4：移行内容の確認（実行する前に、何をいくつ作るか・何を移さないかを見せる）。
// 前の実行の記録を読み込むと、済んでいるものは作らずに続きから実行する

import { useMemo, useState } from 'react';
import type { ExportBundle } from '../../core/migrate/bundle';
import type { IdMap } from '../../core/migrate/idmap';
import { planImport, type DbMap } from '../../core/migrate/importSteps';
import { RecordError, recordFromJson, recordMismatch, type MigrationRecord } from '../../core/migrate/record';
import { Notice } from '../../ui';

export interface LoadedRecord {
  record: Partial<MigrationRecord> & Pick<MigrationRecord, 'id_map' | 'dashboards_done' | 'runs'>;
  python: boolean;
  fileName: string;
}

export function PlanStep({
  bundle,
  dbMap,
  ids,
  dashboardsDone,
  skipUsers,
  skipMetadata,
  onOptions,
  target,
  loaded,
  onLoadRecord,
  onClearRecord,
  disabled,
}: {
  bundle: ExportBundle;
  dbMap: DbMap;
  ids: IdMap;
  dashboardsDone: Set<number>;
  skipUsers: boolean;
  skipMetadata: boolean;
  onOptions: (o: { skipUsers: boolean; skipMetadata: boolean }) => void;
  target: { url: string; siteUuid: string };
  loaded: LoadedRecord | null;
  onLoadRecord: (r: LoadedRecord) => void;
  onClearRecord: () => void;
  disabled: boolean;
}) {
  const [error, setError] = useState('');
  const [warn, setWarn] = useState('');
  const plan = useMemo(
    () => planImport(bundle, dbMap, ids, { skipUsers, dashboardsDone }),
    // ids は中身が変わる（実行で増える）ので、記録を読み込んだときに作り直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bundle, dbMap, ids, skipUsers, dashboardsDone, loaded],
  );
  const started = ids.count('collection') + ids.count('card') + ids.count('dashboard') > 0;

  const load = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setError('');
    setWarn('');
    try {
      const r = recordFromJson(await file.text());
      const m = recordMismatch(r.record, {
        targetUrl: target.url,
        targetSiteUuid: target.siteUuid,
        sourceUrl: bundle.meta.source_url,
        sourceExportedAt: bundle.meta.exported_at,
      });
      if (m.block) {
        setError(`${m.block}読み込みませんでした。`);
        return;
      }
      setWarn(
        [m.warn, r.python ? 'Python の id_map.json です。ダッシュボードの中身は、もう一度登録し直します（重複はしません）。' : null]
          .filter(Boolean)
          .join(' '),
      );
      onLoadRecord({ ...r, fileName: file.name });
    } catch (e) {
      setError(e instanceof RecordError ? e.message : String(e));
    }
  };

  return (
    <section>
      <h2>移行内容の確認</h2>
      <p className="lead">
        実行すると、下の順に新環境へ作ります（Python の import と同じ 9 段階）。旧環境には書き込みません。新環境に既にあるものと同じ名前のグループ・SQL
        スニペット、同じメールアドレスのユーザーは、作らずに対応づけます。
      </p>
      <div className="box">
        <div className="form">
          <label className="file">
            <input type="checkbox" checked={skipMetadata} disabled={disabled} onChange={(e) => onOptions({ skipUsers, skipMetadata: e.target.checked })} />
            テーブル・列のメタデータ（表示名・説明・種類など）は更新しない
          </label>
          <label className="file">
            <input type="checkbox" checked={skipUsers} disabled={disabled} onChange={(e) => onOptions({ skipUsers: e.target.checked, skipMetadata })} />
            ユーザー・グループと権限は移さない
          </label>
        </div>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th>段階</th>
            <th className="num">旧環境</th>
            <th className="num">今回</th>
            <th className="num">済み</th>
            <th>説明</th>
          </tr>
        </thead>
        <tbody>
          {plan.rows.map((r) => (
            <tr key={r.stage}>
              <td>{r.stage}</td>
              <td className="num">{r.total || '―'}</td>
              <td className="num">{r.todo || '―'}</td>
              <td className="num">{r.done || '―'}</td>
              <td className="small">{r.note}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="small muted">
        「今回」は、作るか、既にあるものに対応づける数の見込みです。新環境に対応するテーブル・列・質問がないものは、実行のときに作らずに注意として出します。
      </p>
      {plan.skippedCards.length > 0 && (
        <details className="box">
          <summary>DB を対応づけていないので移さない質問（{plan.skippedCards.reduce((n, x) => n + x.cards.length, 0)} 件）</summary>
          <ul className="small">
            {plan.skippedCards.map((x) => (
              <li key={String(x.db)}>
                {String(bundle.databases.find((d) => d['id'] === x.db)?.['name'] ?? `DB ${String(x.db)}`)}：
                {x.cards.map((c) => `「${String(c['name'])}」`).join('、')}
              </li>
            ))}
          </ul>
        </details>
      )}
      {plan.skippedDashboards.length > 0 && (
        <details className="box">
          <summary>移せる質問がないので移さないダッシュボード（{plan.skippedDashboards.length} 件）</summary>
          <ul className="small">
            {plan.skippedDashboards.map((d) => (
              <li key={String(d['id'])}>{String(d['name'])}</li>
            ))}
          </ul>
        </details>
      )}
      <Notice tone="info">
        移らないもの：ユーザーのパスワード、購読（{bundle.pulses?.length ?? 0} 件）とアラート（{bundle.alerts?.length ?? 0} 件）、個人のコレクションの中身
        {bundle.excluded ? `（移らないものは ${bundle.excluded.length} 件。棚卸しの「移らないもの」の一覧）` : ''}。手順書に沿って、移したあとに設定し直します。
      </Notice>

      <h3>前の実行の続きから</h3>
      <p className="small muted">
        途中で止めたときや失敗したときは、そのとき保存した移行の記録（JSON）を読み込んでから実行します。記録の対応表にあるものは作らないので、重複しません。Python
        の id_map.json も読み込めます。
      </p>
      <div className="actions">
        <label className="file">
          移行の記録
          <input type="file" accept=".json,application/json" onChange={(e) => void load(e.currentTarget)} disabled={disabled} />
        </label>
        {loaded && (
          <button onClick={onClearRecord} disabled={disabled}>
            読み込んだ記録を使わない
          </button>
        )}
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      {loaded && (
        <Notice tone="ok">
          {loaded.fileName} を読み込みました（コレクション {ids.count('collection')}・質問 {ids.count('card')}・ダッシュボード {ids.count('dashboard')} 件が済み）。
        </Notice>
      )}
      {warn && <Notice tone="warn">{warn}</Notice>}
      {!loaded && started && (
        <Notice tone="info">この画面で前に実行した分（コレクション {ids.count('collection')}・質問 {ids.count('card')} 件など）は、作らずに飛ばします。</Notice>
      )}
    </section>
  );
}
