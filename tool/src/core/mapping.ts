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

// conflict = 手で決めた対応が、ほかの旧のテーブル・列と同じ新のものを指している（どちらも対応させない）
export type MatchStatus = 'matched' | 'manual' | 'old-only' | 'conflict';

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
  // 同じ新のテーブル・列に、旧の複数のテーブル・列を割り当てたもの
  conflicts: string[];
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

// 同じ新の ID に複数の旧を割り当てたときの扱い。名前で対応したものが 1 つだけならそれを残し、
// 手で決めたほうを外す。それ以外は全部外す（どれが正しいかを決められないため）
function resolveConflicts<R extends { status: MatchStatus }>(
  rows: R[],
  newIdOf: (r: R) => number | null,
  drop: (r: R) => void,
): [number, R[]][] {
  const byNew = new Map<number, R[]>();
  for (const r of rows) {
    const id = newIdOf(r);
    if (id === null) continue;
    byNew.set(id, [...(byNew.get(id) ?? []), r]);
  }
  const groups: [number, R[]][] = [];
  for (const [id, rs] of byNew) {
    if (rs.length < 2) continue;
    const auto = rs.filter((r) => r.status === 'matched');
    const dropped = auto.length === 1 ? rs.filter((r) => r.status !== 'matched') : rs;
    dropped.forEach(drop);
    groups.push([id, rs]);
  }
  return groups;
}

export function buildMapping(oldMd: DatabaseMetadata, newMd: DatabaseMetadata, ov: Overrides): IdMapping {
  const newTablesByKey = new Map<string, Table>();
  const newTablesById = new Map<number, Table>();
  for (const t of newMd.tables) {
    newTablesByKey.set(tableKey(t.schema, t.name), t);
    newTablesById.set(t.id, t);
  }

  const tableRows: TableRow[] = [];
  const fieldRows: FieldRow[] = [];
  const conflicts: string[] = [];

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
  }
  for (const [id, g] of resolveConflicts(tableRows, (r) => r.new?.id ?? null, (r) => {
    r.new = null;
    r.status = 'conflict';
  })) {
    const target = newTablesById.get(id);
    conflicts.push(
      `新のテーブル ${target ? tableLabel(target) : id} に、旧のテーブル ${g.map((r) => tableLabel(r.old)).join('、')} を割り当てています。重ならないように選び直してください`,
    );
  }

  for (const row of tableRows) {
    const { old: ot, new: nt } = row;
    const newFieldsByKey = new Map<string, Field>();
    const newFieldsById = new Map<number, Field>();
    for (const f of nt?.fields ?? []) {
      newFieldsByKey.set(fieldKey(f), f);
      newFieldsById.set(f.id, f);
    }
    const rows: FieldRow[] = [];
    for (const of of ot.fields) {
      let nf: Field | null = null;
      let fstatus: MatchStatus = 'old-only';
      // 手で決めた列は、対応させた新のテーブルの列のときだけ使う（テーブルを選び直した後に残った古い指定は使わない）
      const raw = ov.fields[String(of.id)];
      const fmanual = raw === null || (raw !== undefined && newFieldsById.has(raw)) ? raw : undefined;
      if (fmanual !== undefined) {
        nf = fmanual === null ? null : (newFieldsById.get(fmanual) ?? null);
        fstatus = nf ? 'manual' : 'old-only';
      } else if (nt) {
        nf = newFieldsByKey.get(fieldKey(of)) ?? null;
        fstatus = nf ? 'matched' : 'old-only';
      }
      const fcandidate =
        !nf && fmanual === undefined && nt ? uniqueCaseInsensitive(nt.fields, of.name, (f) => f.name) : null;
      rows.push({ oldTable: ot, old: of, new: nf, status: fstatus, typeDiffers: false, candidate: fcandidate });
    }
    for (const [id, g] of resolveConflicts(rows, (r) => r.new?.id ?? null, (r) => {
      r.new = null;
      r.status = 'conflict';
    })) {
      const target = newFieldsById.get(id);
      conflicts.push(
        `新の列 ${nt && target ? fieldLabel(nt, target) : id} に、旧の列 ${g.map((r) => fieldLabel(r.oldTable, r.old)).join('、')} を割り当てています。重ならないように選び直してください`,
      );
    }
    for (const r of rows) {
      r.typeDiffers = !!r.new && !!r.old.base_type && !!r.new.base_type && r.old.base_type !== r.new.base_type;
      fieldRows.push(r);
    }
  }

  const tables = new Map<number, number>();
  const fields = new Map<number, number>();
  for (const r of tableRows) if (r.new) tables.set(r.old.id, r.new.id);
  for (const r of fieldRows) if (r.new) fields.set(r.old.id, r.new.id);
  const usedNewTables = new Set(tables.values());
  const usedNewFields = new Set(fields.values());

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
    conflicts,
  };
}

// 「手で決めた対応」の JSON を読む。形が違うものは受け付けない
export function parseOverrides(text: string): Overrides {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  const isIdMap = (x: unknown): x is Record<string, number | null> =>
    isRecord(x) &&
    Object.entries(x).every(([k, v]) => /^\d+$/.test(k) && (v === null || (typeof v === 'number' && Number.isInteger(v))));
  if (!isRecord(j) || !isIdMap(j['tables']) || !isIdMap(j['fields'])) {
    throw new Error('対応の JSON の形ではありません（tables と fields に「旧の ID: 新の ID または null」が要ります）');
  }
  const sr = j['schemaRename'];
  if (sr !== undefined && sr !== null && !(isRecord(sr) && typeof sr['from'] === 'string' && typeof sr['to'] === 'string')) {
    throw new Error('schemaRename の形が違います（from と to の文字列が要ります）');
  }
  return {
    tables: j['tables'],
    fields: j['fields'],
    schemaRename: isRecord(sr) ? { from: String(sr['from']), to: String(sr['to']) } : null,
  };
}
