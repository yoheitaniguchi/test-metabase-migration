// ステップ 1：旧と新のデータソースを選ぶ

import type { Database } from '../core/types';
import { Notice } from '../ui';

export function SelectSources({
  dbs,
  oldId,
  newId,
  onChange,
}: {
  dbs: Database[];
  oldId: number | null;
  newId: number | null;
  onChange: (oldId: number | null, newId: number | null) => void;
}) {
  const choices = dbs.filter((d) => !d.is_audit);
  const oldDb = choices.find((d) => d.id === oldId);
  const newDb = choices.find((d) => d.id === newId);
  const where = (d: Database) => d.details?.dbname ?? d.details?.db ?? '';

  return (
    <section>
      <h2>旧と新のデータソースを選ぶ</h2>
      <p className="lead">この Metabase に登録されているデータソースです。今使っている方を「旧」、向け直す先を「新」に選びます。</p>
      <table className="grid">
        <thead>
          <tr>
            <th>ID</th>
            <th>名前</th>
            <th>種類</th>
            <th>ホスト</th>
            <th>DB 名</th>
            <th>旧</th>
            <th>新</th>
          </tr>
        </thead>
        <tbody>
          {choices.map((d) => (
            <tr key={d.id} className={d.id === oldId ? 'row-old' : d.id === newId ? 'row-new' : undefined}>
              <td className="num">{d.id}</td>
              <td>{d.name}</td>
              <td>{d.engine}</td>
              <td>{d.details?.host ?? ''}</td>
              <td>{where(d)}</td>
              <td className="center">
                <input type="radio" name="old" aria-label={`${d.name} を旧にする`} checked={d.id === oldId} onChange={() => onChange(d.id, newId === d.id ? null : newId)} />
              </td>
              <td className="center">
                <input type="radio" name="new" aria-label={`${d.name} を新にする`} checked={d.id === newId} onChange={() => onChange(oldId === d.id ? null : oldId, d.id)} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {oldDb && newDb && (
        <Notice tone="info">
          旧：<b>{oldDb.name}</b>（ID {oldDb.id}） → 新：<b>{newDb.name}</b>（ID {newDb.id}）
        </Notice>
      )}
      {oldDb && newDb && oldDb.engine !== newDb.engine && (
        <Notice tone="warn">
          データソースの種類が違います（{oldDb.engine} → {newDb.engine}）。SQL の質問は、SQL の書き方が新でも通るか、あとで確かめる必要があります。
        </Notice>
      )}
    </section>
  );
}
