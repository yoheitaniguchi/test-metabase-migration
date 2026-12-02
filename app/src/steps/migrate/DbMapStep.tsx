// 環境の移行 ステップ 3：データソースの対応（旧環境の DB を、新環境のどの DB に移すか）。
// 選ぶと、新環境のテーブルと列を読んで、スキーマと名前で対応づけられるかを見せる（Python の import の 1 段目と同じ対応づけ）

import { useEffect, useRef, useState } from 'react';
import type { Metabase } from '../../api/metabase';
import type { ExportBundle } from '../../core/migrate/bundle';
import { IdMap, cardDb } from '../../core/migrate/idmap';
import { matchMetadata, type DbMap, type MetadataMatch } from '../../core/migrate/importSteps';
import type { Database, JsonObject } from '../../core/types';
import { Badge, Notice } from '../../ui';

// 名前とエンジンが同じ DB が 1 つだけなら、それを選んでおく
export function guessDbMap(b: ExportBundle, newDbs: Database[]): DbMap {
  const m: DbMap = new Map();
  for (const d of b.databases) {
    const hit = newDbs.filter((n) => n.name === d['name'] && n.engine === d['engine']);
    if (hit.length === 1) m.set(d['id'] as number, hit[0]!.id);
  }
  return m;
}

export function DbMapStep({
  mb,
  bundle,
  dbMap,
  onChange,
}: {
  mb: Metabase;
  bundle: ExportBundle;
  dbMap: DbMap;
  onChange: (m: DbMap) => void;
}) {
  const [newDbs, setNewDbs] = useState<Database[] | null>(null);
  const [error, setError] = useState('');
  const [matches, setMatches] = useState<Record<string, MetadataMatch | string>>({});
  const [dropped, setDropped] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    mb.databases()
      .then((list) => {
        if (!alive) return;
        const dbs = list.filter((d) => !d.is_audit);
        setNewDbs(dbs);
        // 記録から読み込んだ対応に、新環境にない DB があれば外す（画面では「移さない」に見えるのに、残ったままになるため）
        const have = new Set(dbs.map((d) => d.id));
        const gone = [...dbMap].filter(([, n]) => !have.has(n));
        if (gone.length > 0) setDropped(gone.map(([o, n]) => `旧 DB ${o} → 新 DB ${n}`));
        const kept = new Map([...dbMap].filter(([, n]) => have.has(n)));
        if (kept.size === 0) onChange(guessDbMap(bundle, dbs));
        else if (gone.length > 0) onChange(kept);
      })
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
    // 新環境の DB の一覧は、この画面を開いたときに 1 回だけ読む
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mb]);

  // 選んだ組ごとに、テーブルと列が対応づけられるかを確かめる（書き込みはしない）。結果が来るまでは「確かめています」
  const requested = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    // 新環境の DB の一覧を読んでから（記録にあった、新環境にない DB は確かめない）
    if (!newDbs) return;
    const have = new Set(newDbs.map((d) => d.id));
    for (const [oldDb, newDb] of dbMap) {
      if (!have.has(newDb)) continue;
      const key = `${oldDb}:${newDb}`;
      if (requested.current.has(key)) continue;
      requested.current.add(key);
      const oldMd = bundle.metadata[String(oldDb)];
      mb.get<JsonObject>(`/api/database/${newDb}/metadata?include_hidden=true`)
        .then((newMd) => {
          const r = oldMd ? matchMetadata(oldDb, newDb, oldMd, newMd, new IdMap()) : '旧 DB のテーブルと列が、読み出した中身にありません';
          if (mounted.current) setMatches((m) => ({ ...m, [key]: r }));
        })
        .catch((e: unknown) => {
          if (mounted.current) setMatches((m) => ({ ...m, [key]: e instanceof Error ? e.message : String(e) }));
        });
    }
  }, [dbMap, mb, bundle, newDbs]);

  const cardsOf = (id: number) => bundle.cards.filter((c) => cardDb(c) === id).length;
  const set = (oldId: number, v: string) => {
    const m = new Map(dbMap);
    if (v === '') m.delete(oldId);
    else m.set(oldId, Number(v));
    onChange(m);
  };
  const dupTargets = [...dbMap.values()].filter((v, i, a) => a.indexOf(v) !== i);

  return (
    <section>
      <h2>データソースの対応</h2>
      <p className="lead">
        旧環境のデータソース（DB）ごとに、新環境のどの DB へ移すかを選びます。名前とエンジンが同じ DB は、はじめから選んであります。選ばなかった DB
        を使う質問は移しません。新環境の DB は、先に管理画面で登録しておきます（手順書）。
      </p>
      {error && <Notice tone="bad">{error}</Notice>}
      {dropped.length > 0 && (
        <Notice tone="warn">記録にあった DB の対応のうち、新環境にない DB への対応を外しました（{dropped.join('、')}）。移し先を選び直してください。</Notice>
      )}
      {!newDbs && !error && <Notice tone="info">新環境のデータソースを読んでいます…</Notice>}
      {newDbs && (
        <table className="grid">
          <thead>
            <tr>
              <th>旧環境の DB</th>
              <th className="num">使う質問</th>
              <th>新環境の DB</th>
              <th>テーブルと列の対応</th>
            </tr>
          </thead>
          <tbody>
            {bundle.databases.map((d) => {
              const id = d['id'] as number;
              const sel = dbMap.get(id);
              const m = sel === undefined ? undefined : matches[`${id}:${sel}`];
              return (
                <tr key={id}>
                  <td>
                    {String(d['name'])}
                    <div className="small muted">
                      ID {id}・{String(d['engine'])}
                    </div>
                  </td>
                  <td className="num">{cardsOf(id)}</td>
                  <td>
                    <select aria-label={`${String(d['name'])} の移し先`} value={sel ?? ''} onChange={(e) => set(id, e.target.value)}>
                      <option value="">移さない</option>
                      {newDbs.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}（ID {n.id}・{n.engine}）
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {sel === undefined ? (
                      <span className="muted small">―</span>
                    ) : m === undefined ? (
                      <span className="muted small">確かめています…</span>
                    ) : typeof m === 'string' ? (
                      <Badge tone="bad">{m}</Badge>
                    ) : (
                      <MatchCell m={m} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {dupTargets.length > 0 && (
        <Notice tone="warn">複数の旧 DB を、同じ新 DB へ移すようにしています。意図したものか確かめてください。</Notice>
      )}
      {newDbs && dbMap.size === 0 && <Notice tone="warn">移す DB を 1 つ以上選んでください。</Notice>}
    </section>
  );
}

function MatchCell({ m }: { m: MetadataMatch }) {
  const ok = m.missingTables.length === 0 && m.missingFields.length === 0;
  return (
    <div>
      <Badge tone={ok ? 'ok' : 'warn'}>
        テーブル {m.matchedTables}/{m.tables}
        {m.missingFields.length > 0 ? `・見つからない列 ${m.missingFields.length}` : ''}
      </Badge>
      {!ok && (
        <details>
          <summary className="small">新 DB にないもの</summary>
          <ul className="small">
            {m.missingTables.map((x) => (
              <li key={`t-${x}`}>テーブル {x}</li>
            ))}
            {m.missingFields.map((x) => (
              <li key={`f-${x}`}>列 {x}</li>
            ))}
          </ul>
          <div className="small muted">これらを使う質問・セグメントなどは作りません（移行の確認で、注意として出ます）。</div>
        </details>
      )}
    </div>
  );
}
