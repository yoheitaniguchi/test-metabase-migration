// 移行後の確認の結果のうち、一般ユーザーでの確認と、定期送信・警告の確かめ（3-5a、#49）

import { deliveryProblems, userProblems, type Access, type DeliveryCheck, type UserCheck } from '../../core/accessCheck';
import { Badge, Notice } from '../../ui/ui';

const ACCESS: Record<Access, [string, 'ok' | 'bad' | 'warn' | 'info']> = {
  ok: ['できる', 'ok'],
  denied: ['権限がない', 'bad'],
  failed: ['エラー', 'bad'],
  skipped: ['—', 'info'],
};
const AccessBadge = ({ a }: { a: Access }) => (a === 'skipped' ? <span className="muted small">—</span> : <Badge tone={ACCESS[a][1]}>{ACCESS[a][0]}</Badge>);

export function UserResult({ u }: { u: UserCheck | null }) {
  if (!u) return (
    <>
      <h3>一般ユーザーでの確認</h3>
      <p className="muted small">一般ユーザーのメールアドレスとパスワードを入れて確認すると、管理者では通って一般ユーザーで通らないもの（権限の付け替え漏れなど）を出します。</p>
    </>
  );
  const problems = userProblems(u);
  return (
    <>
      <h3>一般ユーザーでの確認（{u.user}）</h3>
      {u.stopped && <Notice tone="warn">途中で止めたので、確かめていない質問・ダッシュボードがあります。</Notice>}
      {problems.length > 0 ? (
        <Notice tone="bad">
          管理者では通って、一般ユーザーで通らないものが {problems.length} 件あります。
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      ) : (
        <Notice tone={u.stopped ? 'warn' : 'ok'}>確かめた質問・ダッシュボード・データソースは、一般ユーザーでも管理者と同じように開けて実行できました。</Notice>
      )}
      <div className="scroll-x">
        <table className="grid">
          <thead>
            <tr>
              <th>種類</th>
              <th>ID</th>
              <th>名前</th>
              <th>開ける</th>
              <th>実行・データの権限</th>
            </tr>
          </thead>
          <tbody>
            {u.databases.map((d) => (
              <tr key={`db-${d.old.id}-${d.new.id}`}>
                <td>データソース</td>
                <td className="num">{d.new.id}</td>
                <td>
                  {d.old.name} → {d.new.name}
                </td>
                <td className="muted small">—</td>
                <td className="small">
                  {d.missing.length ? <Badge tone="bad">付け替え漏れ</Badge> : <Badge tone="ok">旧と同じ</Badge>} データ：{d.old.data ? 'あり' : 'なし'} → {d.new.data ? 'あり' : 'なし'}、SQL：{d.old.native ? 'あり' : 'なし'} → {d.new.native ? 'あり' : 'なし'}
                </td>
              </tr>
            ))}
            {u.dashboards.map((d) => (
              <tr key={`d-${d.id}`}>
                <td>ダッシュボード</td>
                <td className="num">{d.id}</td>
                <td>{d.name}</td>
                <td>
                  <AccessBadge a={d.open} />
                </td>
                <td className="small">{d.error ?? '—'}</td>
              </tr>
            ))}
            {u.cards.map((c) => (
              <tr key={`c-${c.id}`}>
                <td>質問</td>
                <td className="num">{c.id}</td>
                <td>{c.name}</td>
                <td>
                  <AccessBadge a={c.open} />
                </td>
                <td className="small">
                  <AccessBadge a={c.run} /> {c.error ?? ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function DeliveryResult({ d }: { d: DeliveryCheck }) {
  const problems = deliveryProblems(d);
  return (
    <>
      <h3>定期送信・警告</h3>
      {d.items.length === 0 ? (
        <p className="muted small">確認した質問を載せた定期送信・警告はありません。</p>
      ) : problems.length > 0 ? (
        <Notice tone="bad">
          旧のデータソースを向いたままの質問が載った定期送信・警告が {problems.length} 件あります。
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      ) : (
        <Notice tone="ok">定期送信・警告に載っている質問は、すべて新のデータソースを向いています。</Notice>
      )}
      {d.items.length > 0 && (
        <div className="scroll-x">
          <table className="grid">
            <thead>
              <tr>
                <th>種類</th>
                <th>ID</th>
                <th>名前</th>
                <th>載っている質問とデータソース</th>
              </tr>
            </thead>
            <tbody>
              {d.items.map((i) => (
                <tr key={`${i.kind}-${i.id}`}>
                  <td>{i.kind === 'subscription' ? '定期送信' : '警告'}</td>
                  <td className="num">{i.id}</td>
                  <td>{i.name}</td>
                  <td className="small">
                    {i.cards.map((c, k) => (
                      <div key={`${c.id}-${k}`}>
                        <Badge tone={c.state === 'old' ? 'bad' : c.state === 'new' ? 'ok' : 'info'}>{c.state === 'old' ? '旧のまま' : c.state === 'new' ? '新' : '対象外'}</Badge> #{c.id} {c.name}（{c.databaseName ?? c.databaseId ?? '—'}）
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">定期送信・警告は読むだけで、送信や設定は変えません。</p>
    </>
  );
}
