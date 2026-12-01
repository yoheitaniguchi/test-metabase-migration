// ステップ 4：何をどう書き換えるかを見せる（まだ何も変えない）

import { useState } from 'react';
import { legacyLabel, type CardPlan, type DashboardPlan, type LegacyPlan, type MetaChange, type PermissionChange } from '../core/plan';
import { Badge, Counts, JsonDiff, Notice, Tabs } from '../ui';

type Tab = 'cards' | 'dashboards' | 'meta' | 'permissions' | 'legacy';

const statusBadge = (p: CardPlan) =>
  p.status === 'ready' ? (
    <Badge tone="ok">書き換えられる</Badge>
  ) : p.status === 'sql-review' ? (
    <Badge tone="warn">SQL を確かめる</Badge>
  ) : (
    <Badge tone="bad">書き換えられない</Badge>
  );

export function Review({
  cards,
  excluded,
  onToggle,
  dashboards,
  meta,
  metaWarnings,
  permissions,
  permissionWarnings,
  legacy,
  locked,
}: {
  cards: CardPlan[];
  excluded: Set<number>;
  onToggle: (id: number) => void;
  dashboards: DashboardPlan[];
  meta: MetaChange[];
  metaWarnings: string[];
  permissions: PermissionChange[];
  permissionWarnings: string[];
  legacy: LegacyPlan[]; // テーブルに付くセグメント・メトリック（v0.48 など）
  locked: boolean; // 実行したあとは変えられない
}) {
  const [tab, setTab] = useState<Tab>('cards');
  const [open, setOpen] = useState<string | null>(null);
  const ready = cards.filter((p) => p.status !== 'blocked');
  const blocked = cards.filter((p) => p.status === 'blocked');
  const included = ready.filter((p) => !excluded.has(p.card.id));
  const dashWarnings = dashboards.flatMap((d) => d.warnings.map((w) => `${d.dashboard.name}：${w}`));

  return (
    <section>
      <h2>移行内容の確認</h2>
      <p className="lead">次のステップで、ここに出ている内容を書き換えます。ここではまだ何も変えていません。</p>
      {locked && <Notice tone="info">この内容で実行しました。対象を変えるときは、「ソースの指定」から旧データソースを読み直してください。</Notice>}
      <Counts
        items={[
          ['書き換える質問', included.length],
          ['書き換えられない質問', blocked.length],
          ['外した質問', ready.length - included.length],
          ['ダッシュボード', dashboards.length],
          ['メタデータ', meta.length],
          ['権限のグループ', permissions.length],
          ...(legacy.length > 0 ? ([['セグメント・メトリック', legacy.length]] as [string, number][]) : []),
        ]}
      />
      {blocked.length > 0 && (
        <Notice tone="warn">
          書き換えられない質問が {blocked.length} 件あります。そのままにすると、旧データソースを見続けます。ステップ 3 で対応を決めるか、移行のあとに画面で直してください。
        </Notice>
      )}
      {cards.some((p) => p.status === 'sql-review') && (
        <Notice tone="warn">「SQL を確かめる」の質問は、データソースだけを新に変えます。SQL の文は変えないので、移行のあとに結果を確かめてください。</Notice>
      )}

      <Tabs
        tabs={[
          ['cards', `質問（${cards.length}）`],
          ['dashboards', `ダッシュボード（${dashboards.length}）`],
          ['meta', `メタデータ（${meta.length}）`],
          ['permissions', `権限（${permissions.length}）`],
          ...(legacy.length > 0 ? ([['legacy', `セグメント・メトリック（${legacy.length}）`]] as [Tab, string][]) : []),
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === 'cards' && (
        <table className="grid">
          <thead>
            <tr>
              <th>書き換える</th>
              <th>ID</th>
              <th>名前</th>
              <th>状態</th>
              <th>書き換える ID の数</th>
              <th>理由・確かめること</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {cards.flatMap((p) => {
              const key = `c${p.card.id}`;
              const rows = [
                <tr key={key}>
                  <td className="center">
                    <input
                      type="checkbox"
                      aria-label={`${p.card.name} を書き換える`}
                      disabled={p.status === 'blocked' || locked}
                      checked={p.status !== 'blocked' && !excluded.has(p.card.id)}
                      onChange={() => onToggle(p.card.id)}
                    />
                  </td>
                  <td className="num">{p.card.id}</td>
                  <td>{p.card.name}</td>
                  <td>{statusBadge(p)}</td>
                  <td className="num">{p.changed}</td>
                  <td className="small">{p.reasons.join(' / ')}</td>
                  <td>
                    <button className="link" onClick={() => setOpen(open === key ? null : key)}>
                      {open === key ? '閉じる' : '前後を見る'}
                    </button>
                  </td>
                </tr>,
              ];
              if (open === key)
                rows.push(
                  <tr key={`${key}-d`}>
                    <td colSpan={7}>
                      <JsonDiff before={p.before} after={p.after} />
                    </td>
                  </tr>,
                );
              return rows;
            })}
          </tbody>
        </table>
      )}

      {tab === 'dashboards' && (
        <>
          {dashWarnings.map((w) => (
            <Notice key={w} tone="warn">
              {w}
            </Notice>
          ))}
          {dashboards.length === 0 ? (
            <p className="muted">書き換えるダッシュボードはありません。</p>
          ) : (
            <table className="grid">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>名前</th>
                  <th>書き換える ID の数</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {dashboards.flatMap((d) => {
                  const key = `d${d.dashboard.id}`;
                  const rows = [
                    <tr key={key}>
                      <td className="num">{d.dashboard.id}</td>
                      <td>{d.dashboard.name}</td>
                      <td className="num">{d.changed}</td>
                      <td>
                        <button className="link" onClick={() => setOpen(open === key ? null : key)}>
                          {open === key ? '閉じる' : '前後を見る'}
                        </button>
                      </td>
                    </tr>,
                  ];
                  if (open === key)
                    rows.push(
                      <tr key={`${key}-d`}>
                        <td colSpan={4}>
                          <JsonDiff before={d.before} after={d.after} />
                        </td>
                      </tr>,
                    );
                  return rows;
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === 'meta' && (
        <>
          {metaWarnings.map((w) => (
            <Notice key={w} tone="warn">
              {w}
            </Notice>
          ))}
          <p className="muted">旧の列に付けた表示名・意味の種類・外部キーなどを、新の列にも付けます。</p>
          <table className="grid">
            <thead>
              <tr>
                <th>新のテーブル・列</th>
                <th>新 ID</th>
                <th>今の値</th>
                <th>付ける値</th>
              </tr>
            </thead>
            <tbody>
              {meta.map((c) => (
                <tr key={`${c.kind}${c.newId}`}>
                  <td>{c.label}</td>
                  <td className="num">{c.newId}</td>
                  <td>
                    <code className="small">{JSON.stringify(c.before)}</code>
                  </td>
                  <td>
                    <code className="small">{JSON.stringify(c.after)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {tab === 'permissions' && (
        <>
          {permissionWarnings.map((w) => (
            <Notice key={w} tone="warn">
              {w}
            </Notice>
          ))}
          <p className="muted">旧データソースにグループごとに付けた権限を、新データソースにも同じように付けます（管理者グループは常に全部の権限なので扱いません）。</p>
          <table className="grid">
            <thead>
              <tr>
                <th>グループ</th>
                <th>新データソースの今の権限</th>
                <th>付ける権限</th>
              </tr>
            </thead>
            <tbody>
              {permissions.map((c) => (
                <tr key={c.groupId}>
                  <td>{c.groupName}</td>
                  <td>
                    <code className="small">{JSON.stringify(c.before)}</code>
                  </td>
                  <td>
                    <code className="small">{JSON.stringify(c.after)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {tab === 'legacy' && (
        <>
          <p className="muted">
            旧データソースのテーブルに付いたセグメント・メトリックを、対応する新のテーブルに作ります。旧のものは消しません。書き換える質問は、新に作ったものを使うように変えます。
          </p>
          <table className="grid">
            <thead>
              <tr>
                <th>種類</th>
                <th>旧 ID</th>
                <th>名前</th>
                <th>すること</th>
                <th>新のテーブル ID</th>
                <th>理由</th>
              </tr>
            </thead>
            <tbody>
              {legacy.map((p) => (
                <tr key={`${p.kind}${p.old.id}`}>
                  <td>{legacyLabel(p.kind)}</td>
                  <td className="num">{p.old.id}</td>
                  <td>{p.old.name}</td>
                  <td>
                    {!p.body ? (
                      <Badge tone="bad">作れない</Badge>
                    ) : p.existingId !== null ? (
                      <Badge tone="ok">新にあるもの（{p.existingId}）を使う</Badge>
                    ) : (
                      <Badge tone="ok">新のテーブルに作る</Badge>
                    )}
                  </td>
                  <td className="num">{p.body ? String(p.body['table_id']) : ''}</td>
                  <td className="small">{p.reasons.join(' / ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
