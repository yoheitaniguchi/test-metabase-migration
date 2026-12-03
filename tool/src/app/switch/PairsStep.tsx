// 段 1：サイトの中の旧→新の組を選ぶ（R1）。DB の対応表は、作業用 PC に保存して読み込める（Q5）

import { useState } from 'react';
import type { Database } from '../../core/types';
import type { Site } from '../../relay/sites';
import { Notice, downloadJson, readFileText, stamp } from '../../ui/ui';
import { choosableDbs, completeRows, fileName, newRow, pairTableOf, parsePairTable, rowProblems, type PairRow } from '../switchModel';

export function PairsStep({
  site,
  dbs,
  rows,
  locked,
  onRows,
}: {
  site: Site;
  dbs: Database[];
  rows: PairRow[];
  locked: boolean; // 実行したあとは変えられない（S3）
  onRows: (rows: PairRow[]) => void;
}) {
  const [loadError, setLoadError] = useState('');
  const choices = choosableDbs(dbs);
  const problems = rowProblems(rows, dbs);
  const where = (d: Database) => [d.details?.host, d.details?.dbname ?? d.details?.db].filter(Boolean).join(' / ');
  const label = (d: Database) => `${d.name}（${d.id}・${d.engine}${where(d) ? `・${where(d)}` : ''}）`;

  const set = (key: string, over: Partial<PairRow>) => onRows(rows.map((r) => (r.key === key ? { ...r, ...over } : r)));

  const load = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!file) return;
    setLoadError('');
    try {
      onRows(parsePairTable(await readFileText(file), site, dbs));
    } catch (e) {
      setLoadError(`対応表を読み込めませんでした：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <section>
      <h2>旧と新の組を選ぶ</h2>
      <p className="lead">
        サイト「{site.name}」に登録されているデータソースから、今使っている「旧」と向け直す先の「新」を組にして選びます。組は複数選べ、計画に入れた組をまとめて 1 回で実行します。監査用のデータソースは出しません。
      </p>
      {locked && <Notice tone="info">この組で実行しました。組を変えるときは、「計画を作り直す」から旧データソースを読み直してください。</Notice>}
      <table className="grid pairs">
        <thead>
          <tr>
            <th>計画に入れる</th>
            <th>旧</th>
            <th>新</th>
            <th>種類</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const o = choices.find((d) => d.id === r.oldId);
            const n = choices.find((d) => d.id === r.newId);
            return (
              <tr key={r.key}>
                <td className="center">
                  <input type="checkbox" aria-label={`${i + 1} 行目を計画に入れる`} checked={r.include} disabled={locked} onChange={() => set(r.key, { include: !r.include })} />
                </td>
                <td>
                  <select aria-label={`${i + 1} 行目の旧`} value={r.oldId ?? ''} disabled={locked} onChange={(e) => set(r.key, { oldId: e.target.value ? Number(e.target.value) : null })}>
                    <option value="">（選ぶ）</option>
                    {choices.map((d) => (
                      <option key={d.id} value={d.id} disabled={d.id === r.newId}>
                        {label(d)}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <select aria-label={`${i + 1} 行目の新`} value={r.newId ?? ''} disabled={locked} onChange={(e) => set(r.key, { newId: e.target.value ? Number(e.target.value) : null })}>
                    <option value="">（選ぶ）</option>
                    {choices.map((d) => (
                      <option key={d.id} value={d.id} disabled={d.id === r.oldId}>
                        {label(d)}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="small">{o && n ? (o.engine === n.engine ? o.engine : `${o.engine} → ${n.engine}（SQL を確かめる）`) : ''}</td>
                <td>
                  <button className="link" disabled={locked} onClick={() => onRows(rows.filter((x) => x.key !== r.key))}>
                    消す
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="actions">
        <button disabled={locked} onClick={() => onRows([...rows, newRow()])}>
          組を足す
        </button>
        <button disabled={completeRows(rows).length === 0} onClick={() => downloadJson(fileName('pairs', site, stamp()), pairTableOf(site, rows, dbs, new Date()))}>
          DB の対応表を保存
        </button>
        <label className="file">
          DB の対応表を読み込む
          <input type="file" accept="application/json" disabled={locked} onChange={(e) => void load(e.target)} />
        </label>
      </div>
      <p className="muted small">
        DB の対応表には、組と、組ごとに手で決めたテーブル・列の対応が入ります。本番の情報を含むので、作業用 PC の work/ に置き、リポジトリには入れないでください。別のサイトの対応表は読み込みません。
      </p>
      {loadError && <Notice tone="bad">{loadError}</Notice>}
      {/* 選び始めてから出す（開いたばかりの空の行では出さない） */}
      {rows.some((r) => r.oldId !== null || r.newId !== null) &&
        problems.map((p) => (
          <Notice key={p} tone="bad">
            {p}
          </Notice>
        ))}
    </section>
  );
}
