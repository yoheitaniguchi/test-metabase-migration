// 実行計画：Metabase に送る呼び出しの一覧（K-7）。
// 画面の実行と、あとで作る Python スクリプトの出力（段階 3）は、どちらもこの一覧を元にする。
// 送る順番、依存先が失敗したときの送信止め、セグメント・メトリックの ID の差し込みは、ここ（純粋関数）で決める。
// 実行器（api/executor.ts）は、一覧を上から送り、参照を結果で埋め、止める条件を当てはめるだけにする。
// 形の説明は docs/tool/execution-plan.md。

import type { Backup, MigrationPlan, SiteInfo } from './backup';
import { backupCards, sitePlanId } from './backup';
import { rerunStop, rollbackSiteStop } from './guards';
import { sitePlanOf, type SitePlan } from './sitePlan';
import { cardDependencies, legacyLabel, orderByDependencies } from './plan';
import { legacyKey } from './remap';
import type { CreatedKind, Json, JsonObject } from './types';

// 前の呼び出しの結果を参照する値。実行のときに、その呼び出しの応答の path の位置にある値に置き換える
export interface Ref {
  $ref: string; // 呼び出しの key
  $path: (string | number)[];
}

// 削除（DELETE）は計画に入れない。元に戻せないため（企画書 §6 原則 3、4-2）。外すときはアーカイブ（PUT archived: true）にする
export type Method = 'GET' | 'POST' | 'PUT';
export const METHODS: readonly string[] = ['GET', 'POST', 'PUT'];

export interface StepRequest {
  method: Method;
  path: (string | Ref)[]; // つなげて 1 本の文字列にする
  body?: Json; // Ref を含んでよい
}

export interface LogItem {
  kind: string;
  id: number | string | Ref; // Ref のときは、埋めた値を記録に出す（埋められなければ '-'）
  name: string;
}

export interface Step {
  key: string; // 一覧の中で重ならない名前（card:10、segment:1、segment:1:extra、permissions:graph など）
  phase: string; // 進み具合に出す名前
  // 実行の記録に残す 1 行。null なら残さない
  item: LogItem | null;
  okName?: string; // うまくいったときに item.name の代わりに出す名前
  quiet?: true; // 送って失敗したときだけ記録に残し、進み具合にも数えない
  request: StepRequest | null; // null なら送らない（preset の結果をそのまま使う）
  preset?: { ok: true; result: Json } | { ok: false; error: string };
  // 止める条件。on の呼び出しのどれかが、送ったが失敗した・止められた・一覧にないときは送らない。
  // message の {failed} は、当てはまったものの名前（on の値）を「、」でつないだものに置き換える。message が null なら記録に残さない
  skipIf?: { on: Record<string, string>; message: string | null }[];
  // うまくいったら、作ったものとして記録する（元に戻すときに外す）。ID は応答の id
  created?: { kind: CreatedKind; name: string };
  idFromResult?: true; // うまくいったら、記録の ID を応答の id にする（登録したデータソースなど）
  // もう済んでいるかの確かめ（F-5 の冪等、#42）。送る前に今の状態を読み、済んでいれば送らずに「済んでいた」とする
  doneIf?: DoneCheck;
}

// 送る前に GET で今の状態を読み、has の中身がもう入っていれば「済んでいる」とする。
// list があれば、応答のその位置の配列から has を含む最初の要素を探す（作るもの：同じ名前のものがもうあるか）。
// 済んでいたら、読んだもの（list なら見つけた要素）をその呼び出しの結果にする（あとの参照 $ref と、記録の ID に使う）。
// 「含む」は、has に書いた項目だけを比べる（Metabase が足す項目は見ない）。id を持つものの配列は、id で突き合わせる
export interface DoneCheck {
  path: (string | Ref)[]; // GET の宛先
  list?: (string | number)[]; // 応答の中の配列の位置。[] なら応答そのものが配列
  has: Json; // Ref を含んでよい
  // Metabase が応答から省く値（権限の 'none'・'no'。権限がないグループ・データソースは、グラフに出てこない）。
  // has の項目が応答になくても、その下の値がみなこれなら「入っている」とみなす
  absent?: string[];
  // 根から何段目までは、応答にある余分な項目を見ないか（省くと 1：応答のいちばん上だけ。比べ方は contains）
  loose?: number;
}

export interface ExecutionPlan {
  kind: 'metabase-execution-plan';
  version: 1;
  purpose: 'execute' | 'rollback' | 'register' | 'change' | 'change-rollback';
  doneLabel: string; // 送り終えたときの進み具合の名前
  steps: Step[];
  // 送り終えたあとに実行して、前と比べる質問
  runAfter: { label: string; cards: { id: number; name: string }[] };
}

export const ref = (key: string, ...path: (string | number)[]): Ref => ({ $ref: key, $path: path });

// パスワードの置き場。計画・記録には名前（環境変数の名前）だけを入れ、送るときに実行器が値に置き換える（K-3）
export type Secret = { $secret: string };
export const secret = (name: string): Secret => ({ $secret: name });
export const isSecret = (x: unknown): x is Secret =>
  typeof x === 'object' && x !== null && !Array.isArray(x) && typeof (x as Secret).$secret === 'string' && Object.keys(x).length === 1;

// 計画の中のパスワードの置き場を、渡された値に置き換える。値がなければ例外（空のパスワードで送らない）
export function fillSecrets(v: Json, secrets: Record<string, string>): Json {
  if (isSecret(v)) {
    const x = Object.hasOwn(secrets, v.$secret) ? secrets[v.$secret] : undefined;
    if (!x) throw new Error(`パスワード（${v.$secret}）が渡されていないので、送れません`);
    return x;
  }
  if (Array.isArray(v)) return v.map((e) => fillSecrets(e, secrets));
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const [k, e] of Object.entries(v)) out[k] = fillSecrets(e, secrets);
    return out;
  }
  return v;
}

// 知らせる文や記録に、パスワードの値が混ざらないようにする（Metabase のエラー文に入っていても伏せる）。
// そのままの値のほか、JSON の文字列にしたもの（" や \ がエスケープされる）と URL エンコードしたものも伏せる。
// エラー文は Metabase の口（api/metabase.ts）で切り詰めてあるので、末尾が値の先頭の一部で終わっていれば、それも伏せる
export function maskSecrets(text: string, secrets: Record<string, string>): string {
  const forms = [
    ...new Set(Object.values(secrets).flatMap((x) => (x.length > 0 ? [x, JSON.stringify(x).slice(1, -1), encodeURIComponent(x)] : []))),
  ].sort((a, b) => b.length - a.length);
  let t = forms.reduce((s, x) => s.split(x).join('****'), text);
  for (const x of forms)
    for (let n = Math.min(x.length - 1, t.length); n >= 1; n--)
      if (t.endsWith(x.slice(0, n))) {
        t = `${t.slice(0, t.length - n)}****`;
        break;
      }
  return t;
}

export const isRef = (x: unknown): x is Ref =>
  typeof x === 'object' && x !== null && !Array.isArray(x) && typeof (x as Ref).$ref === 'string' && Array.isArray((x as Ref).$path);

// 項目名に前の呼び出しの結果を使うオブジェクト（#80。権限のグラフは、登録したデータソースの ID が項目名になる）。
// 実行のときに、[項目名, 値] の組からオブジェクトを作る。項目名は文字列か参照（埋めた値は文字列か数）
export interface Entries {
  $entries: [string | Ref, Json][];
}
export const entries = (list: [string | Ref, Json][]): Json => ({ $entries: list }) as unknown as Json;
export const isEntries = (x: unknown): x is Entries =>
  typeof x === 'object' && x !== null && !Array.isArray(x) && Object.keys(x).length === 1 && Array.isArray((x as Entries).$entries);

// actual が expected の中身を含むか（#42）。
// - オブジェクト：expected に書いた項目を比べる。根から loose 段目までは、actual にある余分な項目を見ない（Metabase が足す
//   更新日時などのため）。それより深いところ（質問のクエリ、列の settings、セグメントの定義、権限の中身など値そのもの）は、
//   actual に余分な項目があれば含まない（ただし値が absent だけでできている項目は、ないのと同じとみなす）
// - 配列：長さをそろえる。要素がみな id を持つオブジェクトで id が重ならなければ id で突き合わせ、そうでなければ順に比べる。
//   配列は段を数えない（要素は配列と同じ段）
// - 比べ方の印：{ "$ci": "…" } は大文字と小文字を区別しない文字列、{ "$any": [ … ] } はどれかと同じ（null を入れると、ないときも同じ）、
//   { "$set": [ … ] } は順を問わない配列（長さをそろえ、要素ごとに別々の要素と突き合わせる。ダッシュボードの区画・タブ）、
//   { "$part": { … } } は書いた項目だけを比べるオブジェクト（その段の余分な項目を見ない。区画に Metabase が足す項目のため）
// - absent：Metabase が応答から省く値（権限の 'none'・'no'）。expected の項目が actual になくても、その値がみな absent なら含むとみなす
export interface ContainsOptions {
  loose: number;
  absent?: string[];
}

export function contains(actual: Json | undefined, expected: Json, o: ContainsOptions = { loose: 1 }, depth = 0): boolean {
  const absent = o.absent ?? [];
  if (isMatcher(expected, '$ci')) {
    const want = expected['$ci'];
    return typeof actual === 'string' && typeof want === 'string' && actual.toLowerCase() === want.toLowerCase();
  }
  if (isMatcher(expected, '$any')) {
    const any = expected['$any'];
    return Array.isArray(any) && any.some((x) => (actual === undefined ? x === null : x === actual));
  }
  if (isMatcher(expected, '$set')) {
    const want = expected['$set'];
    if (!Array.isArray(want) || !Array.isArray(actual) || actual.length !== want.length) return false;
    // 二部マッチング：要素ごとに、まだ使っていない（か、ほかに回せる）要素を探す
    const fits = want.map((e) => actual.map((a) => contains(a, e, o, depth)));
    const owner = actual.map(() => -1);
    const take = (i: number, seen: boolean[]): boolean =>
      actual.some((_, j) => {
        if (!fits[i]![j] || seen[j]) return false;
        seen[j] = true;
        if (owner[j]! >= 0 && !take(owner[j]!, seen)) return false;
        owner[j] = i;
        return true;
      });
    return want.every((_, i) => take(i, actual.map(() => false)));
  }
  if (isMatcher(expected, '$part')) {
    const want = expected['$part'];
    if (want === null || typeof want !== 'object' || Array.isArray(want)) return false;
    if (actual === undefined || actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return Object.entries(want).every(([k, v]) => contains(Object.hasOwn(actual, k) ? actual[k] : undefined, v, o, depth + 1));
  }
  if (actual === undefined) return absent.length > 0 && onlyAbsent(expected, absent);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const idOf = (x: Json | undefined) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x['id'] : undefined);
    const ids = expected.map(idOf);
    const byId = expected.length > 0 && ids.every((x) => typeof x === 'number' || typeof x === 'string') && new Set(ids).size === ids.length;
    if (byId) return expected.every((e) => contains(actual.find((a) => idOf(a) === idOf(e)), e, o, depth));
    return expected.every((e, i) => contains(actual[i], e, o, depth));
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    const mine = Object.entries(expected as JsonObject).every(([k, v]) => contains(Object.hasOwn(actual, k) ? (actual as JsonObject)[k] : undefined, v, o, depth + 1));
    if (!mine) return false;
    if (depth < o.loose) return true;
    return Object.entries(actual).every(([k, v]) => Object.hasOwn(expected, k) || (absent.length > 0 && onlyAbsent(v, absent)));
  }
  return actual === expected;
}

const isMatcher = (x: Json, key: '$ci' | '$any' | '$set' | '$part'): x is JsonObject =>
  x !== null && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 1 && Object.hasOwn(x, key);

// 値がみな、省かれる値（absent）だけでできているか。空のオブジェクトは含めない
const onlyAbsent = (v: Json, absent: string[]): boolean =>
  typeof v === 'string'
    ? absent.includes(v)
    : v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0 && Object.values(v as JsonObject).every((x) => onlyAbsent(x, absent));

const optsOf = (check: DoneCheck): ContainsOptions => ({ loose: check.loose ?? 1, absent: check.absent ?? [] });

// 読んだ状態が、確かめの has を含むか。含めば、その呼び出しの結果にするもの（list なら見つけた要素）を返す。has は参照を埋めたもの。
// list の位置に配列がなく、応答そのものが配列なら、それを使う（GET /api/database は版によって { data: [...] } か配列）
export function doneResult(check: DoneCheck, res: Json, has: Json): { result: Json } | null {
  if (!check.list) return contains(res, has, optsOf(check)) ? { result: res } : null;
  let x: Json = res;
  for (const k of check.list) {
    if (x === null || typeof x !== 'object' || !Object.hasOwn(x, k)) {
      x = Array.isArray(res) ? res : null;
      break;
    }
    x = (x as Record<string, Json>)[k as string] ?? null;
  }
  if (!Array.isArray(x)) return null;
  const hit = x.find((e) => contains(e, has, optsOf(check)));
  return hit === undefined ? null : { result: hit };
}

// 呼び出しごとの確かめを作る
const hasOf = (o: JsonObject, keys: string[]): JsonObject => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]!]));
const sameAs = (path: (string | Ref)[], has: Json, loose = 1): DoneCheck => ({ path, has, ...(loose !== 1 ? { loose } : {}) });

// 進み具合に数える呼び出しか（記録に残し、quiet でないもの）
export const counts = (s: Step) => s.item !== null && !s.quiet;

const cardKey = (id: number) => `card:${id}`;
const dashboardKey = (id: number) => `dashboard:${id}`;
const metaKey = (kind: 'table' | 'field', id: number) => `${kind}:${id}`;
const metaLabel = (kind: 'table' | 'field') => (kind === 'table' ? 'テーブル' : '列');

// 質問の中の ["segment", 1]・["metric", 1] を、新のテーブルに作ったものの ID（参照）か、もうあるものの ID に変える
function legacyRefs(v: Json, ids: Map<string, Json>): Json {
  if (Array.isArray(v)) {
    if (v.length === 2 && (v[0] === 'segment' || v[0] === 'metric') && typeof v[1] === 'number' && Number.isInteger(v[1])) {
      const n = ids.get(legacyKey(v[0], v[1]));
      return n === undefined ? v : [v[0], n];
    }
    return v.map((x) => legacyRefs(x, ids));
  }
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(v)) out[k] = legacyRefs(x, ids);
    return out;
  }
  return v;
}

// 権限は、全部のグループ・データソースをまとめて 1 回で送る
const permissionSteps = (count: number, groups: { groupId: string; dbId: number; value: JsonObject }[]): Step[] => {
  const item = { kind: '権限', id: '-', name: `${count} グループ` };
  const body: Record<string, JsonObject> = {};
  for (const g of groups) body[g.groupId] = { ...(body[g.groupId] ?? {}), [String(g.dbId)]: g.value };
  return [
    // 権限の revision は、送る直前に取る
    { key: 'permissions:graph', phase: 'データの権限', item, quiet: true, request: { method: 'GET', path: ['/api/permissions/graph'] } },
    {
      key: 'permissions',
      phase: 'データの権限',
      item,
      request: {
        method: 'PUT',
        path: ['/api/permissions/graph'],
        body: { revision: ref('permissions:graph', 'revision') as unknown as Json, groups: body },
      },
      // 権限をもう一度読み、送る値がもう入っていれば済んでいる。グループ・データソースの下の項目（data・download など）は
      // 送らなかったものが残るので見ず、送る項目（data など）の中身は余分なものがあれば済んでいない
      doneIf: { path: ['/api/permissions/graph'], has: { groups: body }, absent: ['none', 'no'], loose: 4 },
      skipIf: [{ on: { 'permissions:graph': '' }, message: null }],
    },
  ];
};

// 組 1 つの計画から、送る呼び出しの一覧を作る
export const buildExecutionPlan = (plan: MigrationPlan, newDbId: number): ExecutionPlan =>
  buildSiteExecutionPlan(sitePlanOf({ oldDb: { id: 0, name: '' }, newDb: { id: newDbId, name: '' }, plan }));

// サイトの計画（全部の組）から、送る呼び出しの一覧を作る。順番は メタデータ → セグメント・メトリック → 質問 → ダッシュボード → 権限。
// どの段も全部の組をまとめて並べる（質問は組をまたいでも依存の順。ダッシュボードはサイトで 1 回。権限は 1 回でまとめて送る）。
// history を渡すと、同じ計画を同じサイトですでに送った記録があるときは作らない（S3。画面と実行器は必ず渡す）
export function buildSiteExecutionPlan(sp: SitePlan, history?: { site: SiteInfo; records: Backup[] }): ExecutionPlan {
  if (sp.stops.length > 0) throw new Error(`この計画は実行できません：${sp.stops.join('／')}`);
  const again = history ? rerunStop(sitePlanId(sp), history.site, history.records) : null;
  if (again) throw new Error(`この計画は実行できません：${again}`);
  const steps: Step[] = [];
  const plan = {
    meta: sp.pairs.flatMap((p) => p.plan.meta),
    legacy: sp.pairs.flatMap((p) => p.plan.legacy ?? []),
    cards: sp.pairs.flatMap((p) => p.plan.cards),
    dashboards: sp.dashboards,
  };
  const perms = sp.pairs.flatMap((p) => p.plan.permissions.map((c) => ({ groupId: c.groupId, dbId: p.newDb.id, value: c.after })));

  // 先にメタデータ（外部キーなど）を合わせてから、質問を向け直す
  for (const c of plan.meta) {
    steps.push({
      key: metaKey(c.kind, c.newId),
      phase: '列とテーブルのメタデータ',
      item: { kind: metaLabel(c.kind), id: c.newId, name: c.label },
      request: { method: 'PUT', path: [`/api/${c.kind}/${c.newId}`], body: c.after },
      doneIf: sameAs([`/api/${c.kind}/${c.newId}`], c.after),
    });
  }

  // テーブルに付くセグメント・メトリック（v0.48 など）を、新のテーブルに作る。旧の key → 新の ID（参照か数）
  const legacyIds = new Map<string, Json>();
  for (const p of plan.legacy) {
    const key = legacyKey(p.kind, p.old.id);
    const kind = legacyLabel(p.kind);
    if (!p.body) {
      steps.push({
        key,
        phase: 'セグメントとメトリック',
        item: { kind, id: p.old.id, name: p.old.name },
        request: null,
        preset: { ok: false, error: p.reasons.join('。') || '新のテーブルに作れません' },
      });
      continue;
    }
    if (p.existingId !== null) {
      legacyIds.set(key, p.existingId);
      steps.push({
        key,
        phase: 'セグメントとメトリック',
        item: { kind, id: p.existingId, name: `${p.old.name}（新のテーブルにあるものを使いました）` },
        request: null,
        preset: { ok: true, result: { id: p.existingId } },
      });
      continue;
    }
    legacyIds.set(key, ref(key, 'id') as unknown as Json);
    steps.push({
      key,
      phase: 'セグメントとメトリック',
      item: { kind, id: p.old.id, name: p.old.name },
      request: { method: 'POST', path: [`/api/${p.kind}`], body: p.body },
      created: { kind: p.kind, name: p.old.name },
      // 同じ名前・同じテーブル・同じ定義のものがアーカイブされずにあれば、前に送ったときに作ったものとみなして使う
      doneIf: { path: [`/api/${p.kind}`], list: [], has: { ...hasOf(p.body, ['name', 'table_id', 'definition']), archived: false } },
    });
    if (p.extra) {
      // v0.48 の POST は付加項目を捨てるので、作ったあとに PUT で付ける。付けられなくても、本体は質問の書き換えに使う
      steps.push({
        key: `${key}:extra`,
        phase: 'セグメントとメトリック',
        item: { kind, id: ref(key, 'id'), name: `${p.old.name}（注意や計算方法などの付加項目）` },
        quiet: true,
        request: {
          method: 'PUT',
          path: [`/api/${p.kind}/`, ref(key, 'id')],
          body: { ...p.extra, revision_message: '移行で付加項目を設定' },
        },
        doneIf: sameAs([`/api/${p.kind}/`, ref(key, 'id')], p.extra),
        skipIf: [{ on: { [key]: key }, message: null }],
      });
    }
  }

  // 書き換えられなかった質問。これを元にしている質問と、これを載せたダッシュボードは送らない
  const inPlan = new Set(plan.cards.map((p) => p.card.id));
  // 元にする質問を先に送る（止める条件は、まだ送っていないものでは止めないため。並んでいれば順は変わらない）
  for (const p of orderByDependencies(plan.cards)) {
    const deps = (p.deps ?? [...cardDependencies(p.card)]).filter((d) => inPlan.has(d));
    const legacyOn = Object.fromEntries((p.legacy ?? []).map((k) => [k, k]));
    const body = legacyIds.size > 0 ? legacyRefs(p.after as unknown as JsonObject, legacyIds) : (p.after as unknown as Json);
    steps.push({
      key: cardKey(p.card.id),
      phase: '質問',
      item: { kind: '質問', id: p.card.id, name: p.card.name },
      request: { method: 'PUT', path: [`/api/card/${p.card.id}`], body },
      // 質問はクエリ（dataset_query）がもう書き換えたあとの値なら済んでいる
      doneIf: sameAs([`/api/card/${p.card.id}`], hasOf(body as JsonObject, ['dataset_query'])),
      skipIf: [
        ...(Object.keys(legacyOn).length > 0
          ? [{ on: legacyOn, message: '使っているセグメント・メトリック（{failed}）を新のテーブルに作れなかったので、送りませんでした' }]
          : []),
        ...(deps.length > 0
          ? [{ on: Object.fromEntries(deps.map((d) => [cardKey(d), String(d)])), message: '元にしている質問 {failed} を書き換えられなかったので、送りませんでした' }]
          : []),
      ],
    });
  }

  for (const p of plan.dashboards) {
    const onIt = p.before.dashcards.flatMap((dc) => [
      dc['card_id'],
      ...(Array.isArray(dc['series']) ? dc['series'].map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? x['id'] : null)) : []),
    ]);
    const cards = [...new Set(onIt.filter((id): id is number => typeof id === 'number' && inPlan.has(id)))];
    steps.push({
      key: dashboardKey(p.dashboard.id),
      phase: 'ダッシュボード',
      item: { kind: 'ダッシュボード', id: p.dashboard.id, name: p.dashboard.name },
      request: { method: 'PUT', path: [`/api/dashboard/${p.dashboard.id}`], body: p.after as unknown as Json },
      // 区画とフィルターは id で突き合わせ、区画に Metabase が足す項目（card・作った日時など）は見ない
      doneIf: sameAs([`/api/dashboard/${p.dashboard.id}`], hasOf(p.after as unknown as JsonObject, ['dashcards', 'parameters']), 2),
      skipIf:
        cards.length > 0
          ? [
              {
                on: Object.fromEntries(cards.map((d) => [cardKey(d), String(d)])),
                message: '載せている質問 {failed} を書き換えられなかったので、送りませんでした（フィルターが食い違わないように）',
              },
            ]
          : [],
    });
  }

  if (perms.length > 0) steps.push(...permissionSteps(new Set(perms.map((p) => p.groupId)).size, perms));

  return {
    kind: 'metabase-execution-plan',
    version: 1,
    purpose: 'execute',
    doneLabel: '書き換え',
    steps: steps.map(dropEmpty),
    runAfter: { label: '書き換えたあとの実行', cards: plan.cards.map((p) => ({ id: p.card.id, name: p.card.name })) },
  };
}

// 書き換える前の記録から、元に戻す呼び出しの一覧を作る。順番は 質問 → ダッシュボード → メタデータ → 作ったものを外す → 権限。
// 組が複数あるときは、組の順に並べる（質問・メタデータ・権限）。
// current はいまつないでいるサイト。記録を取ったサイトと違えば作らない（S12）
export function buildRollbackPlan(b: Backup, current: SiteInfo): ExecutionPlan {
  const other = rollbackSiteStop(b, current);
  if (other) throw new Error(other);
  const steps: Step[] = [];
  const cards = backupCards(b);
  for (const c of cards)
    steps.push({
      key: cardKey(c.id),
      phase: '質問',
      item: { kind: '質問', id: c.id, name: c.name },
      request: { method: 'PUT', path: [`/api/card/${c.id}`], body: c.before as unknown as Json },
      doneIf: sameAs([`/api/card/${c.id}`], hasOf(c.before as unknown as JsonObject, ['dataset_query'])),
    });
  for (const d of b.dashboards)
    steps.push({
      key: dashboardKey(d.id),
      phase: 'ダッシュボード',
      item: { kind: 'ダッシュボード', id: d.id, name: d.name },
      request: { method: 'PUT', path: [`/api/dashboard/${d.id}`], body: d.before as unknown as Json },
      doneIf: sameAs([`/api/dashboard/${d.id}`], hasOf(d.before as unknown as JsonObject, ['dashcards', 'parameters']), 2),
    });
  for (const x of b.pairs.flatMap((p) => p.meta))
    steps.push({
      key: metaKey(x.kind, x.id),
      phase: '列とテーブルのメタデータ',
      item: { kind: metaLabel(x.kind), id: x.id, name: x.label },
      request: { method: 'PUT', path: [`/api/${x.kind}/${x.id}`], body: x.before },
      doneIf: sameAs([`/api/${x.kind}/${x.id}`], x.before),
    });
  // 付け替えで新のテーブルに作ったセグメント・メトリックを外す（質問を戻したあとなので、もう使われていない）。
  // 戻せなかった質問が 1 件でもあれば、それが使っているかもしれないので外さない
  const cardsOn = Object.fromEntries(cards.map((c) => [cardKey(c.id), String(c.id)]));
  for (const c of (b.results?.created ?? []).flatMap((x) => (x.kind === 'segment' || x.kind === 'metric' ? [{ ...x, kind: x.kind }] : [])))
    steps.push({
      key: `archive:${legacyKey(c.kind, c.id)}`,
      phase: 'セグメントとメトリック',
      item: { kind: legacyLabel(c.kind), id: c.id, name: c.name },
      okName: `${c.name}（アーカイブしました）`,
      // 削除ではなくアーカイブにする（4-2。v0.48 の DELETE もアーカイブになるが、計画には DELETE を入れない）。理由の文（revision_message）が要る
      request: { method: 'PUT', path: [`/api/${c.kind}/${c.id}`], body: { archived: true, revision_message: '付け替えを元に戻した' } },
      doneIf: sameAs([`/api/${c.kind}/${c.id}`], { archived: true }),
      skipIf:
        cards.length > 0
          ? [
              {
                on: cardsOn,
                message: '戻せなかった質問がこれを使っているかもしれないので、外しませんでした。質問を直してから、管理 > テーブル・メタデータ で外してください',
              },
            ]
          : [],
    });
  const perms = b.pairs.flatMap((pair) =>
    pair.permissions.flatMap((p) => (p.before !== null ? [{ groupId: p.groupId, dbId: pair.newDb.id, value: p.before }] : [])),
  );
  if (perms.length > 0) steps.push(...permissionSteps(new Set(perms.map((p) => p.groupId)).size, perms));

  return {
    kind: 'metabase-execution-plan',
    version: 1,
    purpose: 'rollback',
    doneLabel: '元に戻す',
    steps: steps.map(dropEmpty),
    runAfter: { label: '元に戻したあとの実行', cards: cards.map((c) => ({ id: c.id, name: c.name })) },
  };
}

// 空の止める条件は書かない（JSON を読みやすくする）
const dropEmpty = (s: Step): Step => {
  if (s.skipIf && s.skipIf.length === 0) delete s.skipIf;
  return s;
};

// ---------------------------------------------------------------------------
// 実行器が使う、送らずに決められる部分（純粋関数）
// ---------------------------------------------------------------------------

export type StepState = { ok: true; result: Json } | { ok: false };

// 参照を、前の呼び出しの結果で埋める。埋められなければ例外
export function resolveRefs(v: Json | Ref, results: Map<string, StepState>): Json {
  if (isRef(v)) {
    const st = results.get(v.$ref);
    if (!st?.ok) throw new Error(`${v.$ref} の結果がないので、送れません`);
    let x: Json = st.result;
    for (const k of v.$path) {
      if (x === null || typeof x !== 'object') throw new Error(`${v.$ref} の結果に ${v.$path.join('.')} がありません`);
      // 応答そのものの項目だけを見る（toString などを拾わない）
      x = Object.hasOwn(x, k) ? ((x as Record<string, Json>)[k as string] ?? null) : null;
    }
    if (x === null) throw new Error(`${v.$ref} の結果に ${v.$path.join('.')} がありません`);
    return x;
  }
  if (isEntries(v)) {
    const out: JsonObject = {};
    for (const [k, e] of v.$entries) {
      const key = typeof k === 'string' ? k : resolveRefs(k, results);
      // 数は整数だけ（runner.py と同じ）
      if (typeof key !== 'string' && !(typeof key === 'number' && Number.isInteger(key))) throw new Error('項目名に使える値ではないので、送れません');
      out[String(key)] = resolveRefs(e, results);
    }
    return out;
  }
  if (Array.isArray(v)) return v.map((e) => resolveRefs(e, results));
  if (v !== null && typeof v === 'object') {
    const out: JsonObject = {};
    for (const [k, e] of Object.entries(v)) out[k] = resolveRefs(e, results);
    return out;
  }
  return v;
}

// 宛先をつなげる。参照の値が文字列か数でなければ（オブジェクトなど）、壊れた宛先に送らないよう例外にする
export const resolvePath = (path: (string | Ref)[], results: Map<string, StepState>) =>
  path
    .map((p) => {
      if (typeof p === 'string') return p;
      const v = resolveRefs(p, results);
      if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`${p.$ref} の結果の ${p.$path.join('.')} が宛先に使える値ではないので、送れません`);
      return String(v);
    })
    .join('');

// 止める条件に当てはまるか。当てはまれば、記録に残す文（null なら残さない）を返す。
// 「失敗した」は、送ったが失敗した・止められた・一覧にないもの。まだ送っていない（一覧のあとのほうにある）ものでは止めない
export function skipReason(s: Step, results: Map<string, StepState>, keys: Set<string>): { message: string | null } | null {
  for (const g of s.skipIf ?? []) {
    const failed = Object.entries(g.on)
      .filter(([k]) => !keys.has(k) || results.get(k)?.ok === false)
      .map(([, label]) => label);
    if (failed.length > 0) return { message: g.message === null ? null : g.message.replace('{failed}', failed.join('、')) };
  }
  return null;
}

// 元に戻せない呼び出し（削除など、GET・POST・PUT のほか）が計画に入っていないか（4-2）。入っていれば、送らない理由を返す。
// 計画を作る関数は入れないが、読み込んだ計画（スクリプトの PAYLOAD など）も送る前に必ず確かめる
export function irreversibleStop(plan: ExecutionPlan): string | null {
  const bad = plan.steps.filter((s) => s.request && !METHODS.includes(s.request.method));
  return bad.length === 0
    ? null
    : `この計画には元に戻せない呼び出し（${bad.map((s) => `${s.request!.method} ${s.key}`).join('、')}）が入っているので、送りません。外すときはアーカイブにしてください`;
}
