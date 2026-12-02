// 旧環境の棚卸しの一覧（Python の inventory と同じ 6 つの表）。
// Python で作った CSV と 1 文字も違わないように、文字の組み立て方まで Python に合わせている
// （テストで Python の CSV と突き合わせている）。

import type { Json, JsonObject } from '../types';
import type { ExportBundle } from './bundle';

export interface InventoryTable {
  file: string; // 保存するときのファイル名
  title: string;
  header: string[];
  rows: Json[][];
}

// ---------------------------------------------------------------------------
// Python の書き方に合わせるための小さな道具
// ---------------------------------------------------------------------------
const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
// Python で「偽」になる値（None、False、0、空の文字・配列・辞書）
const truthy = (v: Json | undefined): boolean =>
  !(v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0));
const or = (...vs: (Json | undefined)[]): Json => vs.find((v) => truthy(v)) ?? vs.at(-1) ?? null;
const isInt = (v: Json | undefined): v is number => typeof v === 'number' && Number.isInteger(v);

// json.dumps(v, ensure_ascii=False) と同じ文字にする（区切りは ", " と ": "）
export function pyDumps(v: Json | undefined): string {
  if (v === undefined || v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(', ')}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `${JSON.stringify(k)}: ${pyDumps(x)}`)
    .join(', ')}}`;
}

// f"{v}" と同じ文字にする
export function pyStr(v: Json | undefined): string {
  if (v === undefined || v === null) return 'None';
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number' || typeof v === 'string') return String(v);
  return pyDumps(v);
}

// 画面に出す文字（CSV と同じ形。ただし先頭に ' は付けない）
export function displayText(v: Json | undefined): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? 'はい' : 'いいえ';
  return typeof v === 'object' ? pyDumps(v) : String(v);
}

// Excel で開いたときに値が数式として動かないようにする（Python の excel_safe）。CSV にだけ使う
export function excelSafe(v: Json | undefined): string {
  const s = displayText(v);
  if (v === undefined || v === null || typeof v === 'boolean') return s;
  return ['=', '+', '-', '@', '\t', '\r'].includes(s.slice(0, 1)) ? `'${s}` : s;
}

// Excel が UTF-8 と分かるように先頭に付ける印（見えない文字なので、ソースには番号で書く）
const BOM = String.fromCharCode(0xfeff);

// Python の csv.writer と同じ書き方（必要なときだけ " で囲む、行の終わりは \r\n）。先頭に BOM を付ける
export function toCsv(t: InventoryTable): string {
  const cell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const line = (r: string[]) => r.map(cell).join(',') + '\r\n';
  return BOM + line(t.header) + t.rows.map((r) => line(r.map(excelSafe))).join('');
}

const pyCmp = (a: Json, b: Json): number => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const x = String(a ?? ''),
    y = String(b ?? '');
  return x < y ? -1 : x > y ? 1 : 0;
};
const byKeys =
  <T>(f: (x: T) => Json[]) =>
  (a: T, b: T) => {
    const ka = f(a),
      kb = f(b);
    for (let i = 0; i < ka.length; i++) {
      const c = pyCmp(ka[i] ?? null, kb[i] ?? null);
      if (c !== 0) return c;
    }
    return 0;
  };

// ---------------------------------------------------------------------------
// ID から名前を引く（Python の Catalog）
// ---------------------------------------------------------------------------
const CLAUSE_LABELS: Record<string, string> = {
  filter: '絞り込み',
  breakout: 'グループ化',
  aggregation: '集計',
  'order-by': '並べ替え',
  fields: '表示する列',
  expressions: 'カスタム列',
  joins: '結合',
  condition: '結合の条件',
};
const FILTER_OPS: Record<string, string> = {
  '=': '=',
  '!=': '≠',
  '<': '<',
  '>': '>',
  '<=': '≦',
  '>=': '≧',
  contains: 'を含む',
  'does-not-contain': 'を含まない',
  'starts-with': 'で始まる',
  'ends-with': 'で終わる',
};

type Row = JsonObject;

export class Catalog {
  dbs = new Map<number, Row>();
  tables = new Map<number, Row>(); // db_id を足したもの
  fields = new Map<number, Row>(); // table_id を足したもの
  cards = new Map<number, Row>();
  collections = new Map<number, Row>();
  users = new Map<number, Row>();
  segments = new Map<number, Row>();
  metrics = new Map<number, Row>();

  constructor(b: ExportBundle) {
    for (const d of b.databases) this.dbs.set(d['id'] as number, d);
    for (const dbId of this.dbs.keys()) {
      const md = b.metadata[String(dbId)] ?? { tables: [] };
      for (const t0 of (md['tables'] as Row[] | undefined) ?? []) {
        const t: Row = { ...t0, db_id: dbId };
        this.tables.set(t['id'] as number, t);
        for (const f of (t['fields'] as Row[] | undefined) ?? []) this.fields.set(f['id'] as number, { ...f, table_id: t['id'] ?? null });
      }
    }
    for (const c of b.cards) this.cards.set(c['id'] as number, c);
    for (const c of b.collections) this.collections.set(c['id'] as number, c);
    for (const u of b.users) this.users.set(u['id'] as number, u);
    for (const x of b.segments) this.segments.set(x['id'] as number, x);
    for (const x of b.metrics) this.metrics.set(x['id'] as number, x);
  }

  dbName(id: Json | undefined): string {
    const d = this.dbs.get(id as number);
    return d ? String(d['name']) : truthy(id) ? `DB ${pyStr(id)}` : '';
  }

  tableName(id: Json | undefined): string {
    const t = this.tables.get(id as number);
    if (!t) return `テーブル ${pyStr(id)}`;
    return truthy(t['schema']) ? `${pyStr(t['schema'])}.${pyStr(t['name'])}` : pyStr(t['name']);
  }

  fieldName(id: Json | undefined): string {
    const f = this.fields.get(id as number);
    if (!f) return `列 ${pyStr(id)}`;
    return `${this.tableName(f['table_id'])}.${pyStr(f['name'])}`;
  }

  cardName(id: Json | undefined): string {
    const c = this.cards.get(id as number);
    return c ? `${pyStr(c['name'])}（${pyStr(id)}）` : `カード ${pyStr(id)}`;
  }

  collectionPath(id: Json | undefined): string {
    if (id === undefined || id === null) return '（ルート）';
    const c = this.collections.get(id as number);
    if (!c) return `コレクション ${pyStr(id)}`;
    const parents = String(or(c['location'], '/'))
      .split('/')
      .filter(Boolean)
      .map(Number);
    const names = parents.map((p) => (this.collections.has(p) ? pyStr(this.collections.get(p)!['name']) : String(p)));
    return [...names, pyStr(c['name'])].join(' / ');
  }

  userName(o: Row): string {
    const u = (or(o['creator'], this.users.get(o['creator_id'] as number) ?? null, {}) ?? {}) as Row;
    const full = [u['first_name'], u['last_name']].filter((x) => truthy(x)).map(pyStr).join(' ');
    const v = or(u['common_name'], full, u['email'], '');
    return v === null || v === undefined ? '' : pyStr(v);
  }

  // MBQL の列の参照を、人が読める名前にする
  ref(x: Json | undefined): string {
    if (Array.isArray(x) && x.length > 0) {
      const [k, a, b] = x;
      if (k === 'field' && x.length >= 2) {
        let name = isInt(a) ? this.fieldName(a) : pyStr(a);
        const opts = x.length > 2 && isObj(b) ? b : {};
        if (truthy(opts['temporal-unit'])) name += `（${pyStr(opts['temporal-unit'])}）`;
        if (truthy(opts['join-alias'])) name += `［結合: ${pyStr(opts['join-alias'])}］`;
        return name;
      }
      if (k === 'expression' && x.length >= 2) return `カスタム列「${pyStr(a)}」`;
      if (k === 'segment' && x.length >= 2) {
        const s = this.segments.get(a as number);
        return s ? `セグメント「${pyStr(s['name'])}」` : `セグメント ${pyStr(a)}`;
      }
      if (k === 'metric' && x.length === 2) {
        const m = this.metrics.get(a as number);
        return m ? `メトリック「${pyStr(m['name'])}」` : `メトリック ${pyStr(a)}`;
      }
      if (k === 'aggregation' && x.length >= 2) return `集計 ${pyStr(a)} 番目`;
      if (k === 'template-tag' && x.length >= 2) return `SQL の変数「${pyStr(a)}」`;
      if (k === 'dimension' && x.length >= 2) return this.ref(a);
    }
    return pyDumps(x ?? null);
  }

  // MBQL の絞り込みの条件を、人が読める文にする
  renderFilter(clause: Json | undefined): string {
    if (!Array.isArray(clause) || clause.length === 0) return pyDumps(clause ?? null);
    const [op, ...args] = clause;
    if (op === 'and' || op === 'or')
      return '(' + args.map((a) => this.renderFilter(a)).join(op === 'and' ? ' かつ ' : ' または ') + ')';
    if (op === 'not' && args.length > 0) return `NOT ${this.renderFilter(args[0])}`;
    if (op === 'segment') return this.ref(clause);
    if (typeof op === 'string' && op in FILTER_OPS && args.length > 0) {
      const shown = args
        .slice(1)
        .filter((a) => !isObj(a))
        .map(pyDumps)
        .join(' / ');
      const word = FILTER_OPS[op]!;
      if (['=', '≠', '<', '>', '≦', '≧'].includes(word)) return `${this.ref(args[0])} ${word} ${shown}`;
      return `${this.ref(args[0])} が ${shown} ${word}`;
    }
    if (op === 'between' && args.length >= 3) return `${this.ref(args[0])} が ${pyStr(args[1])} から ${pyStr(args[2])} まで`;
    if (op === 'is-null' && args.length > 0) return `${this.ref(args[0])} が空`;
    if (op === 'not-null' && args.length > 0) return `${this.ref(args[0])} が空でない`;
    if (op === 'is-empty' && args.length > 0) return `${this.ref(args[0])} が空（空文字を含む）`;
    if (op === 'not-empty' && args.length > 0) return `${this.ref(args[0])} が空でない（空文字を除く）`;
    if (op === 'time-interval' && args.length >= 3) return `${this.ref(args[0])} が ${pyStr(args[1])} ${pyStr(args[2])}（期間）`;
    return pyDumps(clause);
  }
}

export const cardDb = (c: Row): Json => {
  const dq = (or(c['dataset_query'], {}) ?? {}) as Row;
  return or(dq['database'], c['database_id'] ?? null) ?? null;
};

function channelSummary(o: Row): string {
  const out: string[] = [];
  for (const ch of (or(o['channels'], []) as Row[]) ?? []) {
    if ('enabled' in ch && !truthy(ch['enabled'])) continue; // Python の not ch.get("enabled", True) と同じ
    let when = pyStr(or(ch['schedule_type'], ''));
    if (truthy(ch['schedule_day'])) when += ` ${pyStr(ch['schedule_day'])}`;
    if (ch['schedule_hour'] !== undefined && ch['schedule_hour'] !== null) when += ` ${pyStr(ch['schedule_hour'])} 時`;
    const to = ((or(ch['recipients'], []) as Json[]) ?? []).length;
    out.push(`${pyStr(ch['channel_type'])}（${when.trim()}、宛先 ${to} 件）`);
  }
  return out.join(' / ');
}

const cardKind = (c: Row) => (truthy(c['dataset']) || c['type'] === 'model' ? 'モデル' : c['type'] === 'metric' ? 'メトリック（質問）' : '質問');
const queryKind = (c: Row) => (((or(c['dataset_query'], {}) ?? {}) as Row)['type'] === 'native' ? 'SQL' : 'クエリビルダー');

// クエリビルダーの質問から、使うテーブル・列・元の質問などを集める。[使い方, テーブルID, 列ID, 補足]
function mbqlUsage(cat: Catalog, query: Json): [string, Json, Json, string][] {
  const rows: [string, Json, Json, string][] = [];
  const walk = (o: Json | undefined, label: string) => {
    if (isObj(o)) {
      for (const [k, v] of Object.entries(o)) {
        if (k === 'source-table') {
          if (isInt(v)) rows.push([label === '' ? '元のテーブル' : label, v, null, '']);
          else if (typeof v === 'string' && v.startsWith('card__')) rows.push(['元の質問・モデル', null, null, cat.cardName(Number(v.slice(6)))]);
          continue;
        }
        if (k === 'source-query') {
          walk(v, label);
          continue;
        }
        walk(v, CLAUSE_LABELS[k] ?? label);
      }
    } else if (Array.isArray(o)) {
      if (o.length >= 2 && o[0] === 'field' && isInt(o[1])) {
        const f = cat.fields.get(o[1]);
        rows.push([label || 'その他', f ? (f['table_id'] ?? null) : null, o[1], '']);
        const opts = o.length > 2 && isObj(o[2]) ? o[2] : {};
        const fk = opts['source-field'];
        if (isInt(fk)) {
          const k = cat.fields.get(fk);
          rows.push(['外部キーで結合', k ? (k['table_id'] ?? null) : null, fk, '']);
        }
        return;
      }
      if (o.length === 2 && (o[0] === 'segment' || o[0] === 'metric') && isInt(o[1])) {
        rows.push([label || 'その他', null, null, cat.ref(o)]);
        return;
      }
      for (const v of o) walk(v, label);
    }
  };
  walk(query, '');
  return rows;
}

// SQL の FROM・JOIN の後ろの名前を、その DB のテーブルと突き合わせる（推定）
function sqlTables(cat: Catalog, dbId: Json, sql: string): number[] {
  const found: number[] = [];
  for (const m of sql.matchAll(/\b(?:from|join)\s+((?:"?[\w$]+"?\.)?"?[\w$]+"?)/gi)) {
    const parts = m[1]!.split('.').map((p) => p.replace(/^"+|"+$/g, '').toLowerCase());
    for (const t of cat.tables.values()) {
      if (t['db_id'] !== dbId || String(t['name']).toLowerCase() !== parts.at(-1)) continue;
      if (parts.length === 2 && String(or(t['schema'], '')).toLowerCase() !== parts[0]) continue;
      if (!found.includes(t['id'] as number)) found.push(t['id'] as number);
    }
  }
  return found;
}

const uniq = (xs: string[]) => [...new Set(xs)];

// ---------------------------------------------------------------------------
// 6 つの表を作る
// ---------------------------------------------------------------------------
export function buildInventory(b: ExportBundle): InventoryTable[] {
  const cat = new Catalog(b);
  const dashes = b.dashboards;
  const sampleDbs = new Set([...cat.dbs.values()].filter((d) => truthy(d['is_sample'])).map((d) => d['id'] as number));
  const dcsOf = (d: Row) => ((or(d['dashcards'], d['ordered_cards'] ?? null, []) as Row[]) ?? []);
  const cardsSorted = [...cat.cards.values()].sort((a, b2) => (a['id'] as number) - (b2['id'] as number));

  // 質問ごとに、載っているダッシュボード
  const onDash = new Map<number, string[]>();
  for (const d of dashes)
    for (const dc of dcsOf(d)) {
      if (!isInt(dc['card_id'])) continue;
      const names = onDash.get(dc['card_id']) ?? [];
      onDash.set(dc['card_id'], names);
      if (!names.includes(String(d['name']))) names.push(String(d['name']));
    }

  // ---- 01 移行対象の一覧
  const items: Json[][] = [];
  for (const c of cat.collections.values()) {
    const parents = String(or(c['location'], '/'))
      .split('/')
      .filter(Boolean)
      .map(Number);
    items.push(['コレクション', c['id'] ?? null, c['name'] ?? null, cat.collectionPath(parents.length ? parents.at(-1)! : null), '', '', '自動', '']);
  }
  for (const c of cardsSorted) {
    const out = sampleDbs.has(cardDb(c) as number);
    items.push([
      cardKind(c),
      c['id'] ?? null,
      c['name'] ?? null,
      cat.collectionPath(c['collection_id']),
      cat.userName(c),
      c['updated_at'] ?? null,
      out ? '対象外' : '自動',
      out ? 'Sample Database を使うので移らない' : '',
    ]);
  }
  for (const d of dashes) {
    const dcs = dcsOf(d);
    const ids = dcs.map((dc) => dc['card_id']).filter(isInt);
    const onSample = ids.filter((i) => cat.cards.has(i) && sampleDbs.has(cardDb(cat.cards.get(i)!) as number));
    let auto = '自動',
      note = `カード ${dcs.length} 枚`;
    if (ids.length > 0 && onSample.length === ids.length) {
      auto = '対象外';
      note = `カード ${dcs.length} 枚。Sample Database の質問しかないので移らない`;
    } else if (onSample.length > 0) note += `（うち Sample Database の質問 ${onSample.length} 枚は移らない）`;
    items.push(['ダッシュボード', d['id'] ?? null, d['name'] ?? null, cat.collectionPath(d['collection_id']), cat.userName(d), d['updated_at'] ?? null, auto, note]);
  }
  for (const [kind, objs] of [
    ['セグメント', cat.segments],
    ['メトリック', cat.metrics],
  ] as const)
    for (const x of objs.values()) {
      const onSample = sampleDbs.has(cat.tables.get(x['table_id'] as number)?.['db_id'] as number);
      items.push([
        kind,
        x['id'] ?? null,
        x['name'] ?? null,
        `テーブル ${cat.tableName(x['table_id'])}`,
        cat.userName(x),
        x['updated_at'] ?? null,
        onSample ? '対象外' : '自動',
        onSample ? 'Sample Database のテーブルに付いているので移らない' : '',
      ]);
    }
  for (const s of b.snippets) items.push(['SQL スニペット', s['id'] ?? null, s['name'] ?? null, '', cat.userName(s), s['updated_at'] ?? null, '自動', '']);
  for (const g of b.groups)
    items.push([
      'グループ',
      g['id'] ?? null,
      g['name'] ?? null,
      '',
      '',
      '',
      (g['id'] as number) > 2 ? '自動' : '（最初からある）',
      g['member_count'] !== undefined && g['member_count'] !== null ? `${pyStr(g['member_count'])} 人` : '',
    ]);
  for (const u of cat.users.values())
    items.push(['ユーザー', u['id'] ?? null, or(u['common_name'], u['email'] ?? null), '', '', u['last_login'] ?? null, '自動（パスワードは移らない）', u['email'] ?? null]);
  for (const db of cat.dbs.values())
    items.push([
      'データソース',
      db['id'] ?? null,
      db['name'] ?? null,
      '',
      '',
      db['updated_at'] ?? null,
      truthy(db['is_sample']) ? '対象外' : '手作業（新 DB を登録）',
      db['engine'] ?? null,
    ]);
  items.push(['設定', '', `${Object.keys(b.settings).length} 項目`, '', '', '', '自動', Object.keys(b.settings).join(', ')]);
  if (b.pulses === null) items.push(['購読', '', '（この export には入っていません）', '', '', '', '手作業', '']);
  const dashNames = new Map(dashes.map((d) => [d['id'] as number, d['name'] ?? null]));
  for (const p of b.pulses ?? []) {
    const did = p['dashboard_id'];
    const where = truthy(did) ? `ダッシュボード「${pyStr(dashNames.has(did as number) ? dashNames.get(did as number) : did)}」（${pyStr(did)}）` : '';
    items.push(['ダッシュボードの購読', p['id'] ?? null, p['name'] ?? null, where, cat.userName(p), p['updated_at'] ?? null, '手作業（7 章で作り直す）', channelSummary(p)]);
  }
  for (const a of b.alerts ?? []) {
    const card = ((or(a['card'], {}) ?? {}) as Row);
    items.push([
      '質問のアラート',
      a['id'] ?? null,
      or(card['name'], a['name'] ?? null),
      truthy(card['id']) ? cat.cardName(card['id']) : '',
      cat.userName(a),
      a['updated_at'] ?? null,
      '手作業（7 章で作り直す）',
      channelSummary(a),
    ]);
  }
  const KIND_LABEL: Record<string, string> = { card: '質問・モデル', dashboard: 'ダッシュボード', collection: 'コレクション' };
  for (const x of b.excluded ?? [])
    items.push([KIND_LABEL[String(x['kind'])] ?? x['kind'] ?? null, x['id'] ?? null, x['name'] ?? null, or(x['collection_name'], ''), '', '', '対象外', x['reason'] ?? null]);

  // ---- 02 質問ごとのテーブルとクエリ / 03 質問が使う列
  const cardRows: Json[][] = [];
  const fieldRows: Json[][] = [];
  for (const c of cardsSorted) {
    const dq = ((or(c['dataset_query'], {}) ?? {}) as Row);
    const dbId = cardDb(c);
    let tables: string[] = [];
    const columns: string[] = [];
    let others: string[] = [];
    let definition: string;
    const fieldRow = (tableName: string, f: Row | undefined, how: string) =>
      fieldRows.push([c['id'] ?? null, c['name'] ?? null, cat.dbName(dbId), tableName, f?.['name'] ?? '', f?.['display_name'] ?? '', how]);
    if (dq['type'] === 'native') {
      const native = ((or(dq['native'], {}) ?? {}) as Row);
      const sql = String(or(native['query'], ''));
      for (const tid of sqlTables(cat, dbId, sql)) {
        tables.push(cat.tableName(tid));
        fieldRows.push([c['id'] ?? null, c['name'] ?? null, cat.dbName(dbId), cat.tableName(tid), '', '', 'SQL の FROM・JOIN（推定）']);
      }
      for (const tag of Object.values(((or(native['template-tags'], {}) ?? {}) as Record<string, Row>))) {
        if (tag['type'] === 'dimension' && Array.isArray(tag['dimension'])) {
          const r = tag['dimension'];
          const fid = r.length >= 2 && isInt(r[1]) ? r[1] : null;
          const f = fid !== null ? cat.fields.get(fid) : undefined;
          if (!columns.includes(cat.ref(r))) columns.push(cat.ref(r));
          if (f && !tables.includes(cat.tableName(f['table_id']))) tables.push(cat.tableName(f['table_id']));
          fieldRow(f ? cat.tableName(f['table_id']) : '', f, `SQL の変数「${pyStr(tag['name'])}」`);
        } else if (tag['type'] === 'snippet') others.push(`スニペット「${pyStr(tag['snippet-name'])}」`);
        else if (tag['type'] === 'card') others.push(`元の質問 ${cat.cardName(tag['card-id'])}`);
      }
      tables = uniq(tables);
      definition = sql;
    } else {
      for (const [label, tid, fid, note] of mbqlUsage(cat, dq['query'] ?? null)) {
        if (note) {
          others.push(`${label}: ${note}`);
          continue;
        }
        if (tid !== null && !tables.includes(cat.tableName(tid))) tables.push(cat.tableName(tid));
        const f = fid !== null ? cat.fields.get(fid as number) : undefined;
        if (fid !== null && !columns.includes(cat.ref(['field', fid, null]))) columns.push(cat.ref(['field', fid, null]));
        fieldRows.push([c['id'] ?? null, c['name'] ?? null, cat.dbName(dbId), tid !== null ? cat.tableName(tid) : '', f?.['name'] ?? '', f?.['display_name'] ?? '', label]);
      }
      definition = pyDumps(or(dq['query'], {}));
    }
    others = uniq(others);
    cardRows.push([
      c['id'] ?? null,
      c['name'] ?? null,
      cardKind(c),
      cat.collectionPath(c['collection_id']),
      cat.dbName(dbId),
      queryKind(c),
      tables.join('\n'),
      columns.join('\n'),
      others.join('\n'),
      (onDash.get(c['id'] as number) ?? []).join('\n'),
      c['display'] ?? null,
      definition,
    ]);
  }
  fieldRows.sort(byKeys((r) => [r[0] ?? null, r[3] ?? null, r[4] ?? null]));

  // ---- 04 フィルターの定義
  const flt: Json[][] = [];
  for (const d of dashes) {
    const dcs = dcsOf(d);
    for (const p of ((or(d['parameters'], []) as Row[]) ?? [])) {
      const maps = dcs.flatMap((dc) => ((or(dc['parameter_mappings'], []) as Row[]) ?? []).filter((m) => m['parameter_id'] === p['id']).map((m) => [dc, m] as const));
      const base: Json[] = [
        'ダッシュボードのフィルター',
        `${pyStr(d['name'])}（${pyStr(d['id'])}）`,
        p['name'] ?? null,
        p['type'] ?? null,
        p['default'] ?? null,
        truthy(p['required']) ? '必須' : '',
      ];
      if (maps.length === 0) flt.push([...base, '', '（どの質問にもつながっていない）']);
      for (const [dc, m] of maps) flt.push([...base, cat.cardName(or(m['card_id'], dc['card_id'] ?? null)), cat.ref(m['target'] ?? null)]);
    }
  }
  for (const c of cardsSorted) {
    const dq = ((or(c['dataset_query'], {}) ?? {}) as Row);
    const where = `${pyStr(c['name'])}（${pyStr(c['id'])}）`;
    if (dq['type'] === 'native') {
      const native = ((or(dq['native'], {}) ?? {}) as Row);
      for (const tag of Object.values(((or(native['template-tags'], {}) ?? {}) as Record<string, Row>))) {
        if (tag['type'] === 'snippet' || tag['type'] === 'card') continue;
        const dim = tag['dimension'];
        const target = tag['type'] === 'dimension' && Array.isArray(dim) ? cat.ref(dim) : '';
        flt.push([
          'SQL の変数',
          where,
          `${pyStr(tag['display-name'])}（${pyStr(tag['name'])}）`,
          or(tag['widget-type'], tag['type'] ?? null),
          tag['default'] ?? null,
          truthy(tag['required']) ? '必須' : '',
          target,
          '',
        ]);
      }
    } else {
      const walkFilters = (q: Json | undefined) => {
        if (!isObj(q)) return;
        if (truthy(q['source-query'])) walkFilters(q['source-query']);
        if (truthy(q['filter'])) flt.push(['質問の絞り込み', where, '', '', '', '', cat.renderFilter(q['filter']), pyDumps(q['filter'])]);
      };
      walkFilters(dq['query']);
    }
  }
  for (const s of cat.segments.values()) {
    const f = ((or(s['definition'], {}) ?? {}) as Row)['filter'];
    flt.push([
      'セグメント',
      `テーブル ${cat.tableName(s['table_id'])}`,
      s['name'] ?? null,
      '',
      '',
      '',
      truthy(f) ? cat.renderFilter(f) : '',
      pyDumps(s['definition'] ?? null),
    ]);
  }

  // ---- 05 データソースの定義 / 06 データソースのテーブルと列
  const dbRows: Json[][] = [];
  for (const db of cat.dbs.values()) {
    const det = ((or(db['details'], {}) ?? {}) as Row);
    const tabs = [...cat.tables.values()].filter((t) => t['db_id'] === db['id']);
    const nFields = tabs.reduce((n, t) => n + ((t['fields'] as Json[] | undefined) ?? []).length, 0);
    const ver = ((or(db['dbms_version'], {}) ?? {}) as Row)['version'] ?? null;
    dbRows.push([
      db['id'] ?? null,
      db['name'] ?? null,
      db['engine'] ?? null,
      ver,
      det['host'] ?? null,
      det['port'] ?? null,
      or(det['dbname'], det['db'] ?? null),
      det['user'] ?? null,
      det['ssl'] ?? null,
      det['schema-filters-type'] ?? null,
      det['schema-filters-patterns'] ?? null,
      det['tunnel-enabled'] ?? null,
      det['additional-options'] ?? null,
      db['timezone'] ?? null,
      db['auto_run_queries'] ?? null,
      db['is_full_sync'] ?? null,
      db['is_on_demand'] ?? null,
      db['metadata_sync_schedule'] ?? null,
      db['cache_field_values_schedule'] ?? null,
      tabs.length,
      nFields,
      truthy(db['is_sample']) ? 'はい' : '',
      pyDumps(det),
    ]);
  }
  const colRows: Json[][] = [];
  const tablesSorted = [...cat.tables.values()].sort(byKeys((t) => [t['db_id'] ?? null, or(t['schema'], ''), t['name'] ?? null]));
  for (const t of tablesSorted) {
    const fields = [...((t['fields'] as Row[] | undefined) ?? [])].sort(
      byKeys((f) => [f['position'] === undefined || f['position'] === null ? 1 : 0, or(f['position'], 0)]),
    );
    for (const f of fields) {
      const fk = truthy(f['fk_target_field_id']) ? cat.fieldName(f['fk_target_field_id']) : '';
      colRows.push([
        cat.dbName(t['db_id']),
        t['schema'] ?? null,
        t['name'] ?? null,
        t['display_name'] ?? null,
        or(t['visibility_type'], ''),
        f['name'] ?? null,
        f['display_name'] ?? null,
        f['base_type'] ?? null,
        f['semantic_type'] ?? null,
        fk,
        f['visibility_type'] ?? null,
        f['description'] ?? null,
      ]);
    }
  }

  return [
    { file: '01_移行対象の一覧.csv', title: '移行対象の一覧', header: ['種類', 'ID', '名前', '場所', '作成者', '最終更新', '移行の扱い', '補足'], rows: items },
    {
      file: '02_質問のテーブルとクエリ.csv',
      title: '質問のテーブルとクエリ',
      header: ['ID', '名前', '種類', 'コレクション', 'データソース', '作り方', '使うテーブル', '使う列', '元の質問・セグメントなど', '載っているダッシュボード', '表示の形', 'クエリ（SQL の本文か、クエリビルダーの定義）'],
      rows: cardRows,
    },
    { file: '03_質問が使う列.csv', title: '質問が使う列', header: ['質問のID', '質問の名前', 'データソース', 'テーブル', '列', '列の表示名', '使い方'], rows: fieldRows },
    {
      file: '04_フィルターの定義.csv',
      title: 'フィルターの定義',
      header: ['種類', '場所', '名前', 'フィルターの型', '既定値', '必須', 'つながる質問／条件', '対象の列／元の定義'],
      rows: flt,
    },
    {
      file: '05_データソースの定義.csv',
      title: 'データソースの定義',
      header: [
        'ID',
        '名前',
        '種類',
        'DB の版',
        'ホスト',
        'ポート',
        'DB 名',
        '接続ユーザー',
        'SSL',
        'スキーマの絞り込み',
        '絞り込むスキーマ',
        'SSH トンネル',
        '追加の接続オプション',
        'タイムゾーン',
        '質問を自動で実行',
        '全部を同期',
        '選んだときだけ値を読む',
        '同期の予定（cron）',
        '値の読み込みの予定（cron）',
        'テーブル数',
        '列数',
        'Sample Database',
        '接続設定（パスワードなどを除く）',
      ],
      rows: dbRows,
    },
    {
      file: '06_データソースのテーブルと列.csv',
      title: 'データソースのテーブルと列',
      header: ['データソース', 'スキーマ', 'テーブル', 'テーブルの表示名', 'テーブルの表示', '列', '列の表示名', '型', '意味の型', '外部キーの参照先', '列の表示', '列の説明'],
      rows: colRows,
    },
  ];
}
