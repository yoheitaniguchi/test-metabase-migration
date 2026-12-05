// 保存した構成の出力を 2 つ比べる（#81）。作業の前後で編集の凍結が守られたかと、元に戻したあとに作業前と同じかを確かめる。
// ファイルを読むだけで、Metabase には何も送らない
import { useState } from 'react';
import type { ConfigExport } from '../../core/configExport';
import { Badge, Counts, Notice, readFileText } from '../../ui/ui';
import { compareExports, parseExportForCompare, shownValue, type ChangedItem } from '../compareModel';

const MAX_ROWS = 30; // 1 件の中で表に出す違いの数（多いときは先頭だけ）
const TONE: Record<ChangedItem['change'], 'ok' | 'bad' | 'warn'> = { 後だけ: 'ok', 前だけ: 'bad', 変わった: 'warn' };
const when = (at: string) => new Date(at).toLocaleString('ja-JP');

type Loaded = { file: string; cfg: ConfigExport } | { file: string; error: string } | null;

function Pick({ label, value, onLoad }: { label: string; value: Loaded; onLoad: (v: Loaded) => void }) {
  return (
    <div>
      <label className="file">
        {label}
        <input
          type="file"
          accept="application/json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = ''; // 同じファイルを読み直せるように
            if (!f) return;
            void readFileText(f).then((t) => {
              try {
                onLoad({ file: f.name, cfg: parseExportForCompare(t) });
              } catch (err) {
                onLoad({ file: f.name, error: err instanceof Error ? err.message : String(err) });
              }
            });
          }}
        />
      </label>{' '}
      {value && 'cfg' in value && (
        <span className="small">
          {value.file}（{value.cfg.site.name}、{when(value.cfg.exportedAt)}）
        </span>
      )}
      {value && 'error' in value && <Notice tone="bad">{value.file} を読めません：{value.error}</Notice>}
    </div>
  );
}

function Item({ it }: { it: ChangedItem }) {
  return (
    <details className="box">
      <summary>
        <Badge tone={TONE[it.change]}>{it.change}</Badge> {it.area}「{it.name}」<span className="muted small">（{it.diffs.length} 項目）</span>
      </summary>
      <table className="grid small">
        <thead>
          <tr>
            <th>項目</th>
            <th>前</th>
            <th>後</th>
          </tr>
        </thead>
        <tbody>
          {it.diffs.slice(0, MAX_ROWS).map((d) => (
            <tr key={d.path}>
              <td>
                <code>{d.path}</code>
              </td>
              <td>
                <code>{shownValue(d.a)}</code>
              </td>
              <td>
                <code>{shownValue(d.b)}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {it.diffs.length > MAX_ROWS && <p className="muted small">ほか {it.diffs.length - MAX_ROWS} 項目</p>}
    </details>
  );
}

export function CompareView() {
  const [first, setFirst] = useState<Loaded>(null);
  const [second, setSecond] = useState<Loaded>(null);
  const r = first && 'cfg' in first && second && 'cfg' in second ? compareExports(first.cfg, second.cfg) : null;
  const count = (c: ChangedItem['change']) => r?.items.filter((i) => i.change === c).length ?? 0;

  return (
    <section>
      <h3>保存した出力を比べる（読むだけ）</h3>
      <p className="muted small">
        保存した構成の出力を 2 つ読み込んで、違いを出します。作業の前と後を比べて、作業のほかに変わったもの（編集の凍結が守られたか）を確かめるときと、元に戻したあとに作業前と同じに戻ったかを確かめるときに使います。ID は名前に置き換えて比べます。Metabase には何も送りません。
      </p>
      <div className="actions">
        <Pick label="1 つ目の出力を読み込む" value={first} onLoad={setFirst} />
        <Pick label="2 つ目の出力を読み込む" value={second} onLoad={setSecond} />
      </div>
      {r && (
        <>
          <p className="small">
            前：{r.before.site}（{when(r.before.at)}）／後：{r.after.site}（{when(r.after.at)}）
            {r.swapped && <span className="muted">。出力した日時の古い方を「前」にしました</span>}
          </p>
          {r.otherSite && <Notice tone="warn">{r.otherSite}</Notice>}
          {r.items.length === 0 ? (
            <Notice tone="ok">違いはありません{r.runOnly.length > 0 ? '（質問を実行しただけで変わる項目のほかは）' : ''}。</Notice>
          ) : (
            <Counts
              items={[
                ['違いのあったもの', r.items.length],
                ['後だけにある', count('後だけ')],
                ['前だけにある', count('前だけ')],
                ['変わった', count('変わった')],
              ]}
            />
          )}
          {r.items.map((it) => (
            <Item key={`${it.area}/${it.name}`} it={it} />
          ))}
          {r.runOnly.length > 0 && (
            <details className="box">
              <summary className="muted">質問を実行しただけで変わる項目（result_metadata）の違い：{r.runOnly.length} 件</summary>
              <p className="muted small">一度も実行されていなかった質問を実行すると、Metabase が結果の列の情報を書き直します。作業による違いではないことが多いので、分けています。</p>
              <ul className="small">
                {r.runOnly.map((d) => (
                  <li key={d.path}>
                    <code>{d.path}</code>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
