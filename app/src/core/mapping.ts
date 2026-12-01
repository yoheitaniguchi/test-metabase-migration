// 旧データソースと新データソースのテーブル・列を、名前で対応づける。
// ID は旧と新で別々なので使わない（API 方式の移行スクリプト scripts/mb_migrate.py と同じ考え方）。

import type { DatabaseMetadata, Field, Table } from './types';

// 画面で手で決めた対応。値が null なら「対応させない」と決めたもの
export interface Overrides {
  tables: Record<string, number | null>;
  fields: Record<string, number | null>;
  // スキーマ名が丸ごと変わる場合の置き換え（例：public → sales）
  schemaRename?: { from: string; to: string } | null;
}

export const emptyOverrides = (): Overrides => ({ tables: {}, fields: {}, schemaRename: null });

export type MatchStatus = 'matched' | 'manual' | 'old-only';

export interface TableRow {
  old: Table;
  new: Table | null;
  status: MatchStatus;
  // 大文字小文字だけが違うものなど、自動では決めないが候補として出すもの
  candidate: Table | null;
}

export interface FieldRow {
  oldTable: Table;
  old: Field;
  new: Field | null;
  status: MatchStatus;
  typeDiffers: boolean;
  candidate: Field | null;
}

export interface IdMapping {
  oldDb: number;
  newDb: number;
  tables: Map<number, number>;
  fields: Map<number, number>;
  // 旧データソースの ID かどうかの判定に使う（ほかのデータソースの ID には触らない）
  oldTableIds: Set<number>;
  oldFieldIds: Set<number>;
  tableRows: TableRow[];
  fieldRows: FieldRow[];
  newOnlyTables: Table[];
  newOnlyFieldCount: number;
}

const tableKey = (schema: string | null, name: string) => `${schema ?? ''}\u0000${name}`;
const fieldKey = (f: Field) => (f.nfc_path && f.nfc_path.length > 0 ? f.nfc_path.join('\u0000') : f.name);

export const tableLabel = (t: Table) => (t.schema ? `${t.schema}.${t.name}` : t.name);
export const fieldLabel = (t: Table, f: Field) =>
  `${tableLabel(t)}.${f.nfc_path && f.nfc_path.length > 0 ? f.nfc_path.join('.') : f.name}`;

// 大文字小文字を無視して 1 つだけ当たるものを候補にする
function uniqueCaseInsensitive<T>(items: T[], name: string, nameOf: (x: T) => string): T | null {
  const hits = items.filter((x) => nameOf(x).toLowerCase() === name.toLowerCase());
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

export function buildMapping(oldMd: DatabaseMetadata, newMd: DatabaseMetadata, ov: Overrides): IdMapping {
  const newTablesByKey = new Map<string, Table>();
  const newTablesById = new Map<number, Table>();
  for (const t of newMd.tables) {
    newTablesByKey.set(tableKey(t.schema, t.name), t);
    newTablesById.set(t.id, t);
  }
  const newFieldsById = new Map<number, Field>();
  for (const t of newMd.tables) for (const f of t.fields) newFieldsById.set(f.id, f);

  const tables = new Map<number, number>();
  const fields = new Map<number, number>();
  const tableRows: TableRow[] = [];
  const fieldRows: FieldRow[] = [];
  const usedNewTables = new Set<number>();
  const usedNewFields = new Set<number>();

  for (const ot of oldMd.tables) {
    let nt: Table | null = null;
    let status: MatchStatus = 'old-only';
    const manual = ov.tables[String(ot.id)];
    if (manual !== undefined) {
      nt = manual === null ? null : (newTablesById.get(manual) ?? null);
      status = nt ? 'manual' : 'old-only';
    } else {
      const schema =
        ov.schemaRename && ot.schema === ov.schemaRename.from ? ov.schemaRename.to : ot.schema;
      nt = newTablesByKey.get(tableKey(schema, ot.name)) ?? null;
      status = nt ? 'matched' : 'old-only';
    }
    const candidate =
      !nt && manual === undefined
        ? uniqueCaseInsensitive(newMd.tables, ot.name, (t) => t.name)
        : null;
    tableRows.push({ old: ot, new: nt, status, candidate });
    if (nt) {
      tables.set(ot.id, nt.id);
      usedNewTables.add(nt.id);
    }

    const newFieldsByKey = new Map<string, Field>();
    for (const f of nt?.fields ?? []) newFieldsByKey.set(fieldKey(f), f);
    for (const of of ot.fields) {
      let nf: Field | null = null;
      let fstatus: MatchStatus = 'old-only';
      const fmanual = ov.fields[String(of.id)];
      if (fmanual !== undefined) {
        nf = fmanual === null ? null : (newFieldsById.get(fmanual) ?? null);
        fstatus = nf ? 'manual' : 'old-only';
      } else if (nt) {
        nf = newFieldsByKey.get(fieldKey(of)) ?? null;
        fstatus = nf ? 'matched' : 'old-only';
      }
      const fcandidate =
        !nf && fmanual === undefined && nt ? uniqueCaseInsensitive(nt.fields, of.name, (f) => f.name) : null;
      const typeDiffers = !!nf && !!of.base_type && !!nf.base_type && of.base_type !== nf.base_type;
      fieldRows.push({ oldTable: ot, old: of, new: nf, status: fstatus, typeDiffers, candidate: fcandidate });
      if (nf) {
        fields.set(of.id, nf.id);
        usedNewFields.add(nf.id);
      }
    }
  }

  const newOnlyTables = newMd.tables.filter((t) => !usedNewTables.has(t.id));
  let newOnlyFieldCount = 0;
  for (const t of newMd.tables) for (const f of t.fields) if (!usedNewFields.has(f.id)) newOnlyFieldCount++;

  return {
    oldDb: oldMd.id,
    newDb: newMd.id,
    tables,
    fields,
    oldTableIds: new Set(oldMd.tables.map((t) => t.id)),
    oldFieldIds: new Set(oldMd.tables.flatMap((t) => t.fields.map((f) => f.id))),
    tableRows,
    fieldRows,
    newOnlyTables,
    newOnlyFieldCount,
  };
}
