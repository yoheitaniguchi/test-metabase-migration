// ステップ 2：旧データソースから、移行に要る情報を抽出して見せる

import { useState } from 'react';
import type { OldSource } from '../api/extract';
import { tableLabel } from '../core/mapping';
import { isModel, type Card } from '../core/types';
import { Counts, Tabs, downloadJson, stamp } from '../ui';

type Tab = 'tables' | 'cards' | 'dashboards' | 'permissions';

const kindLabel = (c: Card) =>
  isModel(c) ? 'モデル' : c.type === 'metric' ? 'メトリック' : c.query_type === 'native' ? 'SQL' : 'クエリビルダー';

export function OldSourceView({ src, oldDbId }: { src: OldSource; oldDbId: number }) {
  const [tab, setTab] = useState<Tab>('tables');
  const fieldCount = src.md.tables.reduce((n, t) => n + t.fields.length, 0);
  const tableIds = new Set(src.md.tables.map((t) => t.id));
  const groupNames = new Map(src.groups.map((g) => [String(g.id), g.name]));
  const perms = Object.entries(src.graph.groups).flatMap(([gid, dbs]) => {
    const p = dbs[String(oldDbId)];
    return p ? [{ gid, name: groupNames.get(gid) ?? gid, p }] : [];
  });

  return (
    <section>
      <h2>旧データソースの抽出</h2>
      <p className="lead">
        旧データソース「{src.md.name}」（ID {src.md.id}）を使っているものを集めました。ここではまだ何も変えていません。
      </p>
      <Counts
        items={[
          ['テーブル', src.md.tables.length],
          ['列', fieldCount],
          ['質問とモデル', src.cards.length],
          ['ダッシュボード', src.dashboards.length],
          ['権限のあるグループ', perms.length],
          ...(src.legacy?.supported
            ? ([
                ['セグメント', src.legacy.segments.filter((x) => tableIds.has(x.table_id)).length],
                ['メトリック', src.legacy.metrics.filter((x) => tableIds.has(x.table_id)).length],
              ] as [string, number][])
            : []),
        ]}
      />
      <div className="actions">
        <button onClick={() => downloadJson(`old-source-${src.md.id}-${stamp()}.json`, src)}>抽出した内容を JSON で保存</button>
      </div>
      <Tabs
        tabs={[
          ['tables', 'テーブルと列'],
          ['cards', '質問とモデル'],
          ['dashboards', 'ダッシュボード'],
          ['permissions', '権限'],
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'tables' && (
        <table className="grid">
          <thead>
            <tr>
              <th>テーブル</th>
              <th>テーブル ID</th>
              <th>列</th>
              <th>列 ID</th>
              <th>表示名</th>
              <th>意味の種類</th>
            </tr>
          </thead>
          <tbody>
            {src.md.tables.flatMap((t) =>
              t.fields.map((f, i) => (
                <tr key={f.id}>
                  <td>{i === 0 ? tableLabel(t) : ''}</td>
                  <td className="num">{i === 0 ? t.id : ''}</td>
                  <td>{f.name}</td>
                  <td className="num">{f.id}</td>
                  <td>{f.display_name}</td>
                  <td>{f.semantic_type ?? ''}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}
      {tab === 'cards' && (
        <table className="grid">
          <thead>
            <tr>
              <th>ID</th>
              <th>名前</th>
              <th>種類</th>
              <th>テーブル ID</th>
            </tr>
          </thead>
          <tbody>
            {src.cards.map((c) => (
              <tr key={c.id}>
                <td className="num">{c.id}</td>
                <td>{c.name}</td>
                <td>{kindLabel(c)}</td>
                <td className="num">{c.table_id ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'dashboards' && (
        <table className="grid">
          <thead>
            <tr>
              <th>ID</th>
              <th>名前</th>
              <th>カードの数</th>
              <th>フィルターの数</th>
            </tr>
          </thead>
          <tbody>
            {src.dashboards.map((d) => (
              <tr key={d.id}>
                <td className="num">{d.id}</td>
                <td>{d.name}</td>
                <td className="num">{d.dashcards?.length ?? 0}</td>
                <td className="num">{d.parameters?.length ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'permissions' && (
        <table className="grid">
          <thead>
            <tr>
              <th>グループ</th>
              <th>旧データソースへの権限</th>
            </tr>
          </thead>
          <tbody>
            {perms.map((x) => (
              <tr key={x.gid}>
                <td>{x.name}</td>
                <td>
                  <code className="small">{JSON.stringify(x.p)}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
