// 環境の移行 ステップ 2：棚卸しの一覧（Python の inventory と同じ 6 つの表）。CSV で保存できる

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ExportBundle } from '../../core/migrate/bundle';
import { buildInventory, displayText, toCsv, type InventoryTable } from '../../core/migrate/inventory';
import { Counts, Notice, Tabs, downloadText } from '../../ui';

const SHOWN = 300; // 画面に出す行の上限（全部は CSV で）

const saveCsv = (t: InventoryTable) => downloadText(t.file, toCsv(t), 'text/csv;charset=utf-8');

export function InventoryStep({ bundle }: { bundle: ExportBundle }) {
  const tables = useMemo(() => buildInventory(bundle), [bundle]);
  const [tab, setTab] = useState('0');
  const [filter, setFilter] = useState('');
  const t = tables[Number(tab)]!;
  const q = filter.trim().toLowerCase();
  const rows = q ? t.rows.filter((r) => r.some((v) => displayText(v).toLowerCase().includes(q))) : t.rows;

  const [saving, setSaving] = useState(false);
  // 保存の途中でほかの画面へ移ったら、残りは保存しない
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const saveAll = async () => {
    setSaving(true);
    try {
      for (const x of tables) {
        if (!alive.current) return;
        saveCsv(x);
        // 続けて保存すると、ブラウザによっては 2 つめ以降を止めるので、少し間をあける
        await new Promise((r) => setTimeout(r, 400));
      }
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  return (
    <section>
      <h2>棚卸し</h2>
      <p className="lead">
        Python の inventory と同じ 6 つの一覧です。CSV は Excel でそのまま開けます（文字化けせず、値が数式として動かない形）。
      </p>
      <Counts items={tables.map((x, i) => [`${String(i + 1).padStart(2, '0')} ${x.title}`, x.rows.length])} />
      <div className="actions">
        <button className="primary" onClick={() => void saveAll()} disabled={saving}>
          {saving ? '保存しています…' : '6 つの CSV をまとめて保存'}
        </button>
        <span className="small muted">作成者の名前やメールアドレスを含みます。扱いに気をつけてください。</span>
      </div>
      {(bundle.pulses === null || bundle.alerts === null || bundle.excluded === null) && (
        <Notice tone="warn">
          古い版の Python で書き出したものなので、購読・アラートと、移らないものが一覧に入っていません。今の版で書き出し直すと入ります。
        </Notice>
      )}
      <Tabs tabs={tables.map((x, i) => [String(i), `${String(i + 1).padStart(2, '0')} ${x.title}`] as [string, string])} value={tab} onChange={setTab} />
      <div className="form inline">
        <label>
          絞り込み
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="名前・テーブル名など" />
        </label>
        <button onClick={() => saveCsv(t)}>この一覧を CSV で保存（{t.file}）</button>
      </div>
      <p className="small muted">
        {rows.length} 行{rows.length > SHOWN ? `（画面には先頭の ${SHOWN} 行だけを出しています。全部は CSV で）` : ''}
      </p>
      <div className="scroll-x">
        <table className="grid">
          <thead>
            <tr>
              {t.header.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, SHOWN).map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j} className="cell">
                    {displayText(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
