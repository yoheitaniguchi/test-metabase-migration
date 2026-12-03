// 段 3：組ごとに、新データソースのテーブルと列を旧と名前で対応づけて見せる（app/src/steps/NewSourceView.tsx から移したもの）

import { useState } from 'react';
import { fieldLabel, parseOverrides, tableLabel, type IdMapping, type Overrides } from '../../core/mapping';
import type { DatabaseMetadata } from '../../core/types';
import { Badge, Counts, Notice, Tabs, downloadJson, readFileText, stamp } from '../../ui/ui';

type Filter = 'problems' | 'all';

const statusBadge = (s: string, typeDiffers = false) =>
  s === 'matched' ? (
    typeDiffers ? <Badge tone="warn">型が違う</Badge> : <Badge tone="ok">対応した</Badge>
  ) : s === 'manual' ? (
    <Badge tone="info">手で決めた</Badge>
  ) : s === 'conflict' ? (
    <Badge tone="bad">割り当てが重なる</Badge>
  ) : (
    <Badge tone="bad">旧にだけある</Badge>
  );

export function MappingStep({
  newMd,
  mapping,
  overrides,
  onOverrides,
  onResync,
  busy,
  locked,
}: {
  newMd: DatabaseMetadata;
  mapping: IdMapping;
  overrides: Overrides;
  onOverrides: (o: Overrides) => void;
  onResync: () => void;
  busy: boolean;
  locked: boolean; // 実行したあとは変えられない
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
    // テーブルを選び直したら、そのテーブルの列について手で決めた対応は消す（前のテーブルの列を指したままにしない）
    const fields = { ...overrides.fields };
    const oldTable = mapping.tableRows.find((r) => r.old.id === oldId)?.old;
    for (const of of oldTable?.fields ?? []) delete fields[String(of.id)];
    onOverrides({ ...overrides, tables, fields });
  };
  const setField = (oldId: number, v: string) => {
    const fields = { ...overrides.fields };
    if (v === '') delete fields[String(oldId)];
    else fields[String(oldId)] = v === 'none' ? null : Number(v);
    onOverrides({ ...overrides, fields });
  };

  const loadOverrides = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = ''; // 同じファイルを直して読み直しても読み込めるように
    if (!file) return;
    setLoadError('');
    try {
      const o = parseOverrides(await readFileText(file));
      setFrom(o.schemaRename?.from ?? '');
      setTo(o.schemaRename?.to ?? '');
      onOverrides(o);
    } catch (e) {
      setLoadError(`対応の JSON として読めませんでした：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const tableRows = filter === 'all' ? t : t.filter((r) => r.status !== 'matched');
  const fieldRows = filter === 'all' ? f : f.filter((r) => r.status !== 'matched' || r.typeDiffers);

  return (
    <section>
      <p className="lead">
        新データソース「{newMd.name}」（ID {newMd.id}）のテーブルと列を、旧とスキーマ名・テーブル名・列名で対応づけました。ここではまだ何も変えていません。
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
      {locked && <Notice tone="info">この対応で実行しました。対応を変えるときは、「計画を作り直す」から旧データソースを読み直してください。</Notice>}
      {mapping.conflicts.map((c) => (
        <Notice key={c} tone="bad">
          {c}
        </Notice>
      ))}
      {mapping.newOnlyTables.length > 0 && (
        <Notice tone="info">新にだけあるテーブル：{mapping.newOnlyTables.map(tableLabel).join('、')}（何もしません）</Notice>
      )}

      <div className="actions">
        <button onClick={onResync} disabled={busy || locked}>
          {busy ? '取り直しています…' : '新データソースを同期して取り直す'}
        </button>
        <button onClick={() => downloadJson(`mapping-${mapping.oldDb}-to-${mapping.newDb}-${stamp()}.json`, overrides)}>
          この組の手で決めた対応を JSON で保存
        </button>
        <label className="file">
          手で決めた対応を読み込む
          <input type="file" accept="application/json" disabled={locked} onChange={(e) => loadOverrides(e.target)} />
        </label>
      </div>
      {loadError && <Notice tone="bad">{loadError}</Notice>}

      <details className="box">
        <summary>スキーマ名が丸ごと変わる場合</summary>
        <div className="form inline">
          <label>
            旧のスキーマ名
            <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="public" disabled={locked} />
          </label>
          <label>
            新のスキーマ名
            <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="sales" disabled={locked} />
          </label>
          <button disabled={locked} onClick={() => onOverrides({ ...overrides, schemaRename: from && to ? { from, to } : null })}>
            当てはめる
          </button>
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
      {filter === 'all' && <p className="muted small">「すべて」では、名前で対応したテーブル・列も選び直せます。</p>}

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
                  {r.status === 'matched' && filter !== 'all' ? (
                    tableLabel(r.new!)
                  ) : (
                    <select
                      disabled={locked}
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
                    {r.status === 'matched' && filter !== 'all' ? (
                      r.new!.name
                    ) : nt ? (
                      <select
                        disabled={locked}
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
