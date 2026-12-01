// ステップ 3：新データソースのテーブルと列を取り、旧と名前で対応づけて見せる

import { useState } from 'react';
import { fieldLabel, tableLabel, type IdMapping, type Overrides } from '../core/mapping';
import type { DatabaseMetadata } from '../core/types';
import { Badge, Counts, Notice, Tabs, downloadJson, readFileText, stamp } from '../ui';

type Filter = 'problems' | 'all';

const statusBadge = (s: string, typeDiffers = false) =>
  s === 'matched' ? (
    typeDiffers ? <Badge tone="warn">型が違う</Badge> : <Badge tone="ok">対応した</Badge>
  ) : s === 'manual' ? (
    <Badge tone="info">手で決めた</Badge>
  ) : (
    <Badge tone="bad">旧にだけある</Badge>
  );

export function NewSourceView({
  newMd,
  mapping,
  overrides,
  onOverrides,
  onResync,
  busy,
}: {
  newMd: DatabaseMetadata;
  mapping: IdMapping;
  overrides: Overrides;
  onOverrides: (o: Overrides) => void;
  onResync: () => void;
  busy: boolean;
}) {
  const [filter, setFilter] = useState<Filter>('problems');
  const [from, setFrom] = useState(overrides.schemaRename?.from ?? '');
  const [to, setTo] = useState(overrides.schemaRename?.to ?? '');
  const [loadError, setLoadError] = useState('');

  const t = mapping.tableRows;
  const f = mapping.fieldRows;
  const tablesOldOnly = t.filter((r) => !r.new).length;
  const fieldsOldOnly = f.filter((r) => !r.new).length;
  const typeDiffers = f.filter((r) => r.typeDiffers).length;
  const newTablesById = new Map(newMd.tables.map((x) => [x.id, x]));

  const setTable = (oldId: number, v: string) => {
    const tables = { ...overrides.tables };
    if (v === '') delete tables[String(oldId)];
    else tables[String(oldId)] = v === 'none' ? null : Number(v);
    onOverrides({ ...overrides, tables });
  };
  const setField = (oldId: number, v: string) => {
    const fields = { ...overrides.fields };
    if (v === '') delete fields[String(oldId)];
    else fields[String(oldId)] = v === 'none' ? null : Number(v);
    onOverrides({ ...overrides, fields });
  };

  const loadOverrides = async (file: File | undefined) => {
    if (!file) return;
    setLoadError('');
    try {
      const j = JSON.parse(await readFileText(file)) as Overrides;
      if (typeof j !== 'object' || !j || typeof j.tables !== 'object' || typeof j.fields !== 'object') throw new Error();
      onOverrides({ tables: j.tables, fields: j.fields, schemaRename: j.schemaRename ?? null });
    } catch {
      setLoadError('対応の JSON として読めませんでした');
    }
  };

  const tableRows = filter === 'all' ? t : t.filter((r) => r.status !== 'matched');
  const fieldRows = filter === 'all' ? f : f.filter((r) => r.status !== 'matched' || r.typeDiffers);

  return (
    <section>
      <h2>新データソースの取得と対応づけ</h2>
      <p className="lead">
        新データソース「{newMd.name}」（ID {newMd.id}）のテーブルと列を取り、旧とスキーマ名・テーブル名・列名で対応づけました。ここではまだ何も変えていません。
      </p>
      <Counts
        items={[
          ['対応したテーブル', `${t.length - tablesOldOnly} / ${t.length}`],
          ['対応した列', `${f.length - fieldsOldOnly} / ${f.length}`],
          ['旧にだけある列', fieldsOldOnly],
          ['型が違う列', typeDiffers],
          ['新にだけあるテーブル', mapping.newOnlyTables.length],
        ]}
      />
      {(tablesOldOnly > 0 || fieldsOldOnly > 0) && (
        <Notice tone="warn">
          旧にだけあるテーブル・列を使う質問は、書き換えられません。新の名前が変わっているだけなら、下の表で対応する新のテーブル・列を選んでください。
        </Notice>
      )}
      {mapping.newOnlyTables.length > 0 && (
        <Notice tone="info">新にだけあるテーブル：{mapping.newOnlyTables.map(tableLabel).join('、')}（何もしません）</Notice>
      )}

      <div className="actions">
        <button onClick={onResync} disabled={busy}>
          {busy ? '取り直しています…' : '新データソースを同期して取り直す'}
        </button>
        <button onClick={() => downloadJson(`mapping-${mapping.oldDb}-to-${mapping.newDb}-${stamp()}.json`, overrides)}>
          手で決めた対応を JSON で保存
        </button>
        <label className="file">
          手で決めた対応を読み込む
          <input type="file" accept="application/json" onChange={(e) => loadOverrides(e.target.files?.[0])} />
        </label>
      </div>
      {loadError && <Notice tone="bad">{loadError}</Notice>}

      <details className="box">
        <summary>スキーマ名が丸ごと変わる場合</summary>
        <div className="form inline">
          <label>
            旧のスキーマ名
            <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="public" />
          </label>
          <label>
            新のスキーマ名
            <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="sales" />
          </label>
          <button onClick={() => onOverrides({ ...overrides, schemaRename: from && to ? { from, to } : null })}>当てはめる</button>
        </div>
      </details>

      <Tabs
        tabs={[
          ['problems', '確かめるものだけ'],
          ['all', 'すべて'],
        ]}
        value={filter}
        onChange={setFilter}
      />

      <h3>テーブル</h3>
      {tableRows.length === 0 ? (
        <p className="muted">すべてのテーブルが名前で対応しました。</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>旧のテーブル</th>
              <th>旧 ID</th>
              <th>状態</th>
              <th>新のテーブル</th>
              <th>新 ID</th>
            </tr>
          </thead>
          <tbody>
            {tableRows.map((r) => (
              <tr key={r.old.id}>
                <td>{tableLabel(r.old)}</td>
                <td className="num">{r.old.id}</td>
                <td>{statusBadge(r.status)}</td>
                <td>
                  {r.status === 'matched' ? (
                    tableLabel(r.new!)
                  ) : (
                    <select
                      aria-label={`${tableLabel(r.old)} に対応する新のテーブル`}
                      value={overrides.tables[String(r.old.id)] === null ? 'none' : String(overrides.tables[String(r.old.id)] ?? '')}
                      onChange={(e) => setTable(r.old.id, e.target.value)}
                    >
                      <option value="">（名前で対応づける）</option>
                      <option value="none">対応させない</option>
                      {newMd.tables.map((nt) => (
                        <option key={nt.id} value={nt.id}>
                          {tableLabel(nt)}
                        </option>
                      ))}
                    </select>
                  )}
                  {r.candidate && <div className="muted small">候補：{tableLabel(r.candidate)}</div>}
                </td>
                <td className="num">{r.new?.id ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>列</h3>
      {fieldRows.length === 0 ? (
        <p className="muted">すべての列が名前で対応し、型も同じです。</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>旧の列</th>
              <th>旧 ID</th>
              <th>状態</th>
              <th>新の列</th>
              <th>新 ID</th>
              <th>型（旧 → 新）</th>
            </tr>
          </thead>
          <tbody>
            {fieldRows.map((r) => {
              const nt = mapping.tables.has(r.oldTable.id) ? newTablesById.get(mapping.tables.get(r.oldTable.id)!) : undefined;
              const ov = overrides.fields[String(r.old.id)];
              return (
                <tr key={r.old.id}>
                  <td>{fieldLabel(r.oldTable, r.old)}</td>
                  <td className="num">{r.old.id}</td>
                  <td>{statusBadge(r.status, r.typeDiffers)}</td>
                  <td>
                    {r.status === 'matched' ? (
                      r.new!.name
                    ) : nt ? (
                      <select
                        aria-label={`${fieldLabel(r.oldTable, r.old)} に対応する新の列`}
                        value={ov === null ? 'none' : String(ov ?? '')}
                        onChange={(e) => setField(r.old.id, e.target.value)}
                      >
                        <option value="">（名前で対応づける）</option>
                        <option value="none">対応させない</option>
                        {nt.fields.map((nf) => (
                          <option key={nf.id} value={nf.id}>
                            {nf.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="muted">先にテーブルを対応させる</span>
                    )}
                    {r.candidate && <div className="muted small">候補：{r.candidate.name}</div>}
                  </td>
                  <td className="num">{r.new?.id ?? ''}</td>
                  <td>
                    {r.old.base_type?.replace('type/', '')}
                    {r.new && r.new.base_type !== r.old.base_type ? ` → ${r.new.base_type?.replace('type/', '')}` : ''}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
