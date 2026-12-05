// データソースの一括登録（F-2、計画 2-3）。
// 定義ファイル（サイトごと）を読んで確かめ、つないでいるサイトの登録と突き合わせて「登録する・飛ばす・止める」を決め、
// 登録する分を実行計画（K-7）にする。パスワードは定義ファイルにも計画にも記録にも入れない（K-3）。
// 計画には「パスワードの置き場の名前」（{ $secret: 環境変数の名前 }）だけを入れ、送るときに実行器が実際の値に置き換える。
// 画面では実行時に入力し、スクリプト（段階 3）と結合テストでは同じ名前の環境変数から読む。
// 形の説明は docs/tool/registration.md。

import type { ExecutionLog, Executor, SiteInfo } from './backup';
import type { ExecutionPlan, Step } from './execplan';
import { entries, ref, secret } from './execplan';
import type { Database, Json, PermissionGroup } from './types';

export type Engine = 'postgres' | 'mysql';

// 登録できる種類と、ポートを書かなかったときの既定
export const ENGINES: Record<Engine, { label: string; port: number }> = {
  postgres: { label: 'PostgreSQL', port: 5432 },
  mysql: { label: 'MySQL', port: 3306 },
};

export const DEFAULT_PASSWORD_ENV = 'MB_DB_PASSWORD';

// 定義ファイルの 1 件。パスワードの値は持たない（passwordEnv は置き場の名前だけ）
export interface DbDefinition {
  name: string; // Metabase に出すデータソースの名前
  engine: Engine;
  host: string;
  port: number;
  dbname: string;
  user: string;
  ssl: boolean;
  passwordEnv: string; // パスワードの置き場の名前（環境変数の名前。画面ではこの名前ごとに 1 回入力する）
}

export interface DefinitionFile {
  kind: 'metabase-database-definitions';
  version: 1;
  site: string; // 登録するサイトの名前（サイト定義 sites.json の名前）。1 ファイル 1 サイト（F-6）
  databases: DbDefinition[];
}

export class DefinitionError extends Error {
  constructor(readonly problems: string[]) {
    super(`定義ファイルに直すところがあります：${problems.join(' / ')}`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ENTRY_KEYS = ['name', 'engine', 'host', 'port', 'dbname', 'user', 'ssl', 'passwordEnv'];
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
// パスワードらしい項目。値を画面や知らせに出さないよう、名前だけで止める
const SECRET_KEY = /pass|secret|token|key/i;

// 定義ファイルの中身を確かめて、使う形にする。直すところがあれば、全部まとめて DefinitionError で知らせる。
// 知らせる文には、ファイルにある値をそのまま出さない（誤ってパスワードを書いていても画面に出さない）。
// 名前とサイト名、形を確かめ終えた接続先（ホスト・ポート・DB 名。接続先の重なりを知らせるとき）だけは出す
export function parseDefinitions(json: unknown): DefinitionFile {
  const problems: string[] = [];
  if (!isObject(json) || json['kind'] !== 'metabase-database-definitions')
    throw new DefinitionError(['データソースの定義ファイルではありません（kind が "metabase-database-definitions" ではない）']);
  if (json['version'] !== 1) throw new DefinitionError(['この形（version）の定義ファイルは読めません。version は 1 にしてください']);
  const site = typeof json['site'] === 'string' ? json['site'].trim() : '';
  if (!site) problems.push('"site" に、登録するサイトの名前（sites.json の name）を書いてください');
  for (const k of Object.keys(json))
    if (!['kind', 'version', 'site', 'databases', '_comment'].includes(k)) problems.push(`使わない項目「${k}」があります。消してください`);
  const list = json['databases'];
  if (!Array.isArray(list) || list.length === 0) {
    problems.push('"databases" に、登録するデータソースを 1 件以上書いてください');
    throw new DefinitionError(problems);
  }

  const out: DbDefinition[] = [];
  const names = new Map<string, number>();
  const targets = new Map<string, number>();
  list.forEach((e, i) => {
    const at = `${i + 1} 件目`;
    if (!isObject(e)) {
      problems.push(`${at}が { "name", "engine", "host", ... } の形ではありません`);
      return;
    }
    const bad: string[] = [];
    for (const k of Object.keys(e)) {
      if (ENTRY_KEYS.includes(k)) continue;
      // パスワードは定義ファイルに書かない（K-3）。値は出さない
      if (SECRET_KEY.test(k)) bad.push(`${at}に「${k}」があります。パスワードは定義ファイルに書かず、実行時に入力するか環境変数で渡してください（passwordEnv に環境変数の名前を書く）`);
      else bad.push(`${at}に使わない項目「${k}」があります`);
    }
    const str = (k: string) => (typeof e[k] === 'string' ? (e[k] as string).trim() : '');
    const name = str('name');
    const where = name ? `${at}「${name}」` : at;
    if (!name) bad.push(`${at}に名前（name）がありません`);
    const engine = e['engine'];
    if (!(typeof engine === 'string' && Object.hasOwn(ENGINES, engine)))
      bad.push(`${where}の種類（engine）は ${Object.keys(ENGINES).map((x) => `"${x}"`).join(' か ')} にしてください`);
    const host = str('host');
    if (!host) bad.push(`${where}にホスト（host）がありません`);
    else if (/[\s/@:]/.test(host)) bad.push(`${where}のホスト（host）には、ホスト名か IP アドレスだけを書いてください（ポート・ユーザー名・パスワードは別の項目）`);
    const rawPort = e['port'];
    const port = rawPort === undefined ? (typeof engine === 'string' && Object.hasOwn(ENGINES, engine) ? ENGINES[engine as Engine].port : 0) : rawPort === 0 ? -1 : rawPort;
    // 種類が誤りでポートを書いていないときは、種類の知らせだけにする（既定のポートが決まらないため）
    if (port !== 0 && !(typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535)) bad.push(`${where}のポート（port）は 1〜65535 の数にしてください`);
    const dbname = str('dbname');
    if (!dbname) bad.push(`${where}に DB 名（dbname）がありません`);
    const user = str('user');
    if (!user) bad.push(`${where}にユーザー名（user）がありません`);
    const ssl = e['ssl'] === undefined ? false : e['ssl'];
    if (typeof ssl !== 'boolean') bad.push(`${where}の ssl は true か false にしてください`);
    const passwordEnv = e['passwordEnv'] === undefined ? DEFAULT_PASSWORD_ENV : str('passwordEnv');
    if (!ENV_NAME.test(passwordEnv)) bad.push(`${where}の passwordEnv は、環境変数の名前（英大文字・数字・_）にしてください`);

    if (name) {
      if (names.has(name)) bad.push(`名前「${name}」が ${names.get(name)} 件目と ${i + 1} 件目にあります`);
      else names.set(name, i + 1);
    }
    problems.push(...bad);
    if (bad.length > 0) return;
    const def: DbDefinition = { name, engine: engine as Engine, host, port: port as number, dbname, user, ssl: ssl as boolean, passwordEnv };
    const t = targetKey(def.engine, def.host, def.port, def.dbname);
    if (targets.has(t)) problems.push(`${where}は ${targets.get(t)} 件目と同じ接続先（${targetLabel(def)}）です`);
    else targets.set(t, i + 1);
    out.push(def);
  });
  if (problems.length > 0) throw new DefinitionError(problems);
  return { kind: 'metabase-database-definitions', version: 1, site, databases: out };
}

// 接続先（種類・ホスト・ポート・DB 名）。ホストは大文字と小文字を区別しない
const targetKey = (engine: string, host: string, port: number, dbname: string) => JSON.stringify([engine, host.toLowerCase(), port, dbname]);
export const targetLabel = (d: Pick<DbDefinition, 'host' | 'port' | 'dbname'>) => `${d.host}:${d.port} / ${d.dbname}`;

// 登録済みのデータソースの接続先。読めないもの（ほかの種類、details がないもの）は null
function existingTarget(d: Database): string | null {
  if (!Object.hasOwn(ENGINES, d.engine)) return null;
  const x = d.details ?? null;
  const host = typeof x?.host === 'string' ? x.host.trim() : '';
  const dbname = typeof x?.dbname === 'string' ? x.dbname.trim() : '';
  if (!host || !dbname) return null;
  const raw = x?.port;
  const port = raw === undefined || raw === null || raw === '' ? ENGINES[d.engine as Engine].port : Number(raw);
  return Number.isInteger(port) ? targetKey(d.engine, host, port, dbname) : null;
}

export type Action = 'register' | 'skip' | 'stop';

export interface RegistrationRow {
  def: DbDefinition;
  action: Action;
  reason: string; // 飛ばす・止める理由（登録するものは空）
  existing: { id: number; name: string } | null; // 突き合わせで当たった登録済みのもの
}

export interface RegistrationPlan {
  site: string; // 定義ファイルのサイト名
  rows: RegistrationRow[];
  stops: string[]; // 1 つでもあれば登録しない（定義ファイルのサイト違い、同じ名前で接続先が違う、など）
}

// 定義ファイルを、つないでいるサイトの登録と突き合わせる。
// 同じ名前で同じ接続先 → 飛ばす。別の名前で同じ接続先 → 飛ばす（二重に登録しない）。
// 同じ名前で接続先が違う（または読めない） → 止める（取り違えのおそれ。名前を変えるか、登録済みのものを確かめる）
export function planRegistration(file: DefinitionFile, siteName: string, databases: Database[]): RegistrationPlan {
  // 別のサイトの定義ファイルなら、突き合わせずに全部止める（本番のサイトに「登録する」と出さない。F-6）
  if (file.site !== siteName)
    return {
      site: file.site,
      rows: file.databases.map((def) => ({ def, action: 'stop', reason: `サイト「${file.site}」の定義ファイルなので、登録しません`, existing: null })),
      stops: [`この定義ファイルはサイト「${file.site}」のものです。いまつないでいるサイト「${siteName}」には登録しません（サイトをまたいだ登録はしない。F-6）`],
    };
  const rows = file.databases.map((def): RegistrationRow => {
    const t = targetKey(def.engine, def.host, def.port, def.dbname);
    const byName = databases.find((d) => d.name.trim() === def.name) ?? null;
    const byTarget = databases.find((d) => existingTarget(d) === t) ?? null;
    const ref = (d: Database) => ({ id: d.id, name: d.name });
    // 同じ名前のものが同じ接続先を指していれば、それを登録済みとみなす（同じ接続先のものがほかにもあっても）
    if (byName && existingTarget(byName) === t)
      return { def, action: 'skip', reason: `同じ名前・同じ接続先で登録済みです（ID ${byName.id}）${settingsNote(def, byName)}`, existing: ref(byName) };
    if (byName)
      return {
        def,
        action: 'stop',
        reason: `同じ名前のデータソース（ID ${byName.id}）が、別の接続先を指しています${byTarget ? `（この接続先は「${byTarget.name}」ID ${byTarget.id} として登録済み）` : ''}。名前を変えるか、登録済みのものを確かめてください`,
        existing: ref(byName),
      };
    if (byTarget)
      return { def, action: 'skip', reason: `同じ接続先が「${byTarget.name}」（ID ${byTarget.id}）として登録済みです${settingsNote(def, byTarget)}`, existing: ref(byTarget) };
    return { def, action: 'register', reason: '', existing: null };
  });
  const stops = rows.filter((r) => r.action === 'stop').map((r) => `「${r.def.name}」：${r.reason}`);
  return { site: file.site, rows, stops };
}

// 飛ばすときに、登録済みのもののユーザー名・ssl が定義ファイルと違えば知らせる（同じ接続先かの判定には使わない）
function settingsNote(def: DbDefinition, d: Database): string {
  const x = d.details ?? null;
  const diff = [
    ...(typeof x?.user === 'string' && x.user !== def.user ? ['ユーザー名'] : []),
    ...(typeof x?.ssl === 'boolean' && x.ssl !== def.ssl ? ['ssl'] : []),
  ];
  return diff.length > 0 ? `。登録済みのものは${diff.join('と')}が定義ファイルと違います（要るなら Metabase で直してください）` : '';
}

export const toRegister = (rp: RegistrationPlan) => rp.rows.filter((r) => r.action === 'register');

// 外すのは、管理者のほかのグループ（Metabase が管理者の権限を変えさせない）
export const ADMIN_GROUP_ID = 2;
export const revocableGroups = (groups: PermissionGroup[]) => groups.filter((g) => g.id !== ADMIN_GROUP_ID);

// 登録したデータソースから外すデータの権限（#80）。v0.48.5 は、登録したデータソースに All Users のデータの権限（SQL を含む）を
// 既定で付けるので、登録した直後に、管理者のほかの全グループのデータの権限を「なし」にする。付け替えを送ると旧と同じ権限に直る
const NO_DATA = { data: { schemas: 'none', native: 'none' } };
function revokeSteps(def: DbDefinition, groups: PermissionGroup[]): Step[] {
  const reg = `database:${def.name}`;
  const graph = `permissions:graph:${def.name}`;
  const body = Object.fromEntries(revocableGroups(groups).map((g) => [String(g.id), entries([[ref(reg, 'id'), NO_DATA]])]));
  const item = { kind: 'データの権限', id: ref(reg, 'id'), name: `${def.name}（管理者のほかのデータの権限を外す）` };
  const skipIf = [{ on: { [reg]: def.name }, message: '「{failed}」を登録できなかったので、権限は外しません' }];
  return [
    // 権限の revision は、送る直前に取る
    { key: graph, phase: 'データの権限を外す', item, quiet: true, request: { method: 'GET', path: ['/api/permissions/graph'] }, skipIf: [{ ...skipIf[0]!, message: null }] },
    {
      key: `permissions:${def.name}`,
      phase: 'データの権限を外す',
      item,
      request: { method: 'PUT', path: ['/api/permissions/graph'], body: { revision: ref(graph, 'revision') as unknown as Json, groups: body } },
      // もう外れていれば済んでいる（Metabase は「なし」の権限をグラフから省く）
      doneIf: { path: ['/api/permissions/graph'], has: { groups: body }, absent: ['none', 'no'], loose: 4 },
      skipIf: [...skipIf, { on: { [graph]: '' }, message: null }],
    },
  ];
}

// 登録の実行計画。止める理由があれば作らない。パスワードは { $secret: passwordEnv } の置き場だけを入れる。
// revoke にグループを渡すと、登録した直後に、そのデータソースから管理者のほかのデータの権限を外す（#80）
export function buildRegistrationPlan(rp: RegistrationPlan, revoke: PermissionGroup[] | null = null): ExecutionPlan {
  if (rp.stops.length > 0) throw new Error(`登録できません：${rp.stops.join('／')}`);
  const steps: Step[] = toRegister(rp).flatMap(({ def }): Step[] => [{
    key: `database:${def.name}`,
    phase: 'データソースの登録',
    item: { kind: 'データソース', id: '-', name: def.name },
    idFromResult: true,
    request: {
      method: 'POST',
      path: ['/api/database'],
      body: {
        engine: def.engine,
        name: def.name,
        details: { host: def.host, port: def.port, dbname: def.dbname, user: def.user, password: secret(def.passwordEnv), ssl: def.ssl } as unknown as Json,
        is_full_sync: true,
      },
    },
    // 同じ名前・同じ接続先のものがもう登録されていれば済んでいる（前に送ったときに登録したもの）
    // 比べ方は existingTarget と同じ：ホストは大文字と小文字を区別せず、ポートは文字列でも、既定のポートなら書いていなくても同じ
    doneIf: {
      path: ['/api/database'],
      list: ['data'],
      loose: 2,
      has: {
        name: def.name,
        engine: def.engine,
        details: {
          host: { $ci: def.host },
          port: { $any: [def.port, String(def.port), ...(def.port === ENGINES[def.engine].port ? [null, ''] : [])] },
          dbname: def.dbname,
        },
      },
    },
  }, ...(revoke && revocableGroups(revoke).length > 0 ? revokeSteps(def, revoke) : [])]);
  return { kind: 'metabase-execution-plan', version: 1, purpose: 'register', doneLabel: '登録', steps, runAfter: { label: '', cards: [] } };
}

// 送るときに要るパスワードの置き場の名前（画面はこの名前ごとに入力欄を出す）
export const passwordEnvs = (rp: RegistrationPlan) => [...new Set(toRegister(rp).map((r) => r.def.passwordEnv))];

// 送る直前に読み直した登録で作り直した計画が、画面で見せたものと同じか（同じものを登録する）。違えば理由
export function registrationChanged(shown: RegistrationPlan, now: RegistrationPlan): string | null {
  const key = (rp: RegistrationPlan) => rp.rows.map((r) => `${r.def.name}:${r.action}:${r.existing?.id ?? ''}`).join('\n');
  if (now.stops.length > 0) return `読み直したら、登録できない理由が出ました：${now.stops.join('／')}`;
  if (key(shown) !== key(now)) return 'サイトの登録が、一覧を出したあとに変わりました。読み直して、一覧を確かめてから登録してください';
  return null;
}

// 登録の記録（F-8）。パスワードは入れない
export interface RegistrationRecord {
  kind: 'metabase-database-registration';
  version: 1;
  createdAt: string;
  site: SiteInfo;
  executor: Executor;
  rows: { name: string; engine: Engine; target: string; user: string; passwordEnv: string; action: Action; reason: string; existingId: number | null }[];
  // 登録した直後にデータの権限を外したグループの名前（#80）。外さなかったときは null（この項目がない前の記録も同じ）
  revokedGroups?: string[] | null;
  results: ExecutionLog;
}

export function makeRegistrationRecord(
  rp: RegistrationPlan,
  site: SiteInfo,
  executor: Executor,
  results: ExecutionLog,
  now: Date,
  revoke: PermissionGroup[] | null = null,
): RegistrationRecord {
  return {
    kind: 'metabase-database-registration',
    version: 1,
    createdAt: now.toISOString(),
    site,
    executor,
    rows: rp.rows.map((r) => ({
      name: r.def.name,
      engine: r.def.engine,
      target: targetLabel(r.def),
      user: r.def.user,
      passwordEnv: r.def.passwordEnv,
      action: r.action,
      reason: r.reason,
      existingId: r.existing?.id ?? null,
    })),
    revokedGroups: revoke ? revocableGroups(revoke).map((g) => g.name) : null,
    results,
  };
}

// 登録したデータソース（記録の結果から。ID が取れたもの）
export const registeredOf = (log: ExecutionLog) =>
  log.items.filter((i) => i.ok && i.kind === 'データソース' && typeof i.id === 'number').map((i) => ({ id: i.id as number, name: i.name }));
