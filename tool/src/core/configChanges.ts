// F-4 の入り口（4-1b、#65）：構成の出力（F-3）を手で直して読み込み、今の状態との差分から変更の一覧（changePlan.ts の Change）を作る。
// - 直した項目は、出力の指紋（fingerprints）と比べて見分ける。直していない項目は、サイトで変わっていても送らない（ほかの人の変更を戻さない）
// - 直した項目の今の中身が、出力したときと違えば（出力のあとにサイトで変わった）止める。出力し直してから直してもらう
// - 出力から消した項目は、アーカイブにしない（誤って消したものを外さないため）。アーカイブは "archived": true と書く
// 対象は第 1 回の順に足していく。いまはコレクション（collections。入れ子を含む）、質問・モデル（cards）、
// ダッシュボード（dashboards。区画・フィルター・タブを含む）、セグメント・メトリック（segments・metrics。0.48 の旧形式）、
// データの権限・コレクションの権限（permissions。0.48 の旧形式。変更だけ）。
// 形の説明は docs/tool/f4-changes.md

import type { SiteInfo } from './backup';
import { dashboardParts, type Change } from './changePlan';
import { canonical, entryFingerprint, exportedCard, exportedCollection, exportedDashboard, exportedLegacy, type ConfigExport, type PermissionList } from './configExport';
import { ref } from './execplan';
import { fingerprint, sameSite } from './guards';
import type { Json, JsonObject } from './types';

// 質問・モデルで変えられる項目（PUT /api/card/:id で送れるもの）。ほかの項目（ID・データソース・テーブルなど、
// Metabase が決めるもの）は変えられない。埋め込み（enable_embedding など）はサイトの公開設定に当たるので対象外（K-5）
export const CARD_FIELDS = [
  'name',
  'description',
  'display',
  'visualization_settings',
  'dataset_query',
  'collection_id',
  'collection_position',
  'type',
  'dataset',
  'result_metadata',
  'parameters',
  'parameter_mappings',
  'cache_ttl',
] as const;

// ダッシュボードで変えられる項目（PUT /api/dashboard/:id）。区画（dashcards）とタブ（tabs）は、どちらかを変えたら一緒に送る。
// 埋め込み（enable_embedding・embedding_params）は対象外（K-5）。追加（POST）で書けるのは DASHBOARD_CREATE_FIELDS だけ
export const DASHBOARD_FIELDS = [
  'name',
  'description',
  'collection_id',
  'collection_position',
  'parameters',
  'dashcards',
  'tabs',
  'cache_ttl',
  'auto_apply_filters',
  'caveats',
  'points_of_interest',
  'show_in_getting_started',
  'position',
] as const;
// コレクションで変えられる項目。親（入れ子）は出力の location（"/1/2/"）を書き換え、最後の ID を親として parent_id で送る
// （v0.48.5 は PUT の location を無視し、parent_id で動かす）。authority_level（公式のコレクション）は有料版の機能なので対象外
export const COLLECTION_FIELDS = ['name', 'description', 'location'] as const;
export const DEFAULT_COLLECTION_COLOR = '#509EE3';

// セグメント・メトリックで変えられる項目（PUT /api/segment/:id・/api/metric/:id）。変更・アーカイブには理由の文（revision_message）が
// 要るので、ツールが足す（changePlan.ts）。テーブル（table_id）は変えられない（別のテーブルに作るときは追加する）
// how_is_this_calculated はメトリックだけの項目
export const LEGACY_FIELDS = ['name', 'description', 'definition', 'caveats', 'points_of_interest', 'show_in_getting_started', 'how_is_this_calculated'] as const;
const SEGMENT_FIELDS = LEGACY_FIELDS.filter((k) => k !== 'how_is_this_calculated');

// 権限。データの権限で変えられるのは data（native：write / none、schemas：all / none / スキーマ・テーブルごと）だけ。
// download・data-model・details は有料版の機能で、v0.48.5 の OSS 版は送ると 402 を返す。管理者のグループ（ID 2）は Metabase が変えさせない（400）
export const ADMIN_GROUP = '2';
const COLLECTION_PERMS = ['read', 'write', 'none'];

export const DASHBOARD_CREATE_FIELDS = ['name', 'description', 'collection_id', 'collection_position', 'parameters', 'cache_ttl'] as const;

const isObj = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: Json, b: Json) => fingerprint(a) === fingerprint(b);

// 直した出力を読む（形が違えば投げる）
export function parseConfigExport(text: string): ConfigExport {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません。直したときに、かっこやカンマが崩れていないかを確かめてください');
  }
  if (!isObj(v) || v['kind'] !== 'metabase-config-export') throw new Error('構成の出力（F-3）の JSON ではありません');
  if (v['version'] !== 1) throw new Error(`この出力の形（version ${String(v['version'])}）は、このツールでは読めません`);
  const site = v['site'];
  if (!isObj(site) || typeof site['url'] !== 'string' || typeof site['name'] !== 'string' || !(site['uuid'] === null || typeof site['uuid'] === 'string'))
    throw new Error('出力のサイト（site）が欠けているか、形が違います。出力し直してください');
  if (!Array.isArray(v['databases'])) throw new Error('出力にデータソース（databases）がありません');
  if (!Array.isArray(v['cards'])) throw new Error('出力に質問（cards）がありません');
  if (!Array.isArray(v['dashboards'])) throw new Error('出力にダッシュボード（dashboards）がありません');
  if (!Array.isArray(v['collections'])) throw new Error('出力にコレクション（collections）がありません');
  if (!Array.isArray(v['segments']) || !Array.isArray(v['metrics'])) throw new Error('出力にセグメント・メトリック（segments・metrics）がありません');
  const fps = v['fingerprints'];
  if (!isObj(fps) || !['cards', 'dashboards', 'collections', 'segments', 'metrics'].every((k) => isObj(fps[k])))
    throw new Error('この出力には指紋（fingerprints）がありません。前の版のツールで出力したものなので、出力し直してから直してください');
  const perms = v['permissions'];
  if (!isObj(perms) || !Array.isArray(perms['groups']) || !isObj(perms['data']) || !isObj(perms['collections'])) throw new Error('出力に権限（permissions の groups・data・collections）がありません');
  if (!isObj(fps['permissions']) || !isObj(fps['permissions']['data']) || !isObj(fps['permissions']['collections']))
    throw new Error('この出力には権限の指紋（fingerprints.permissions）がありません。前の版のツールで出力したものなので、出力し直してから直してください');
  return v as unknown as ConfigExport;
}

// 直したものの ID（出力にある ID で、指紋と中身が違うもの）。今の中身を読むのは、これだけでよい（重なりは 1 つに）
export function editedIds(edited: ConfigExport, list: List): number[] {
  const ids = edited[list].flatMap((c) => {
    if (!isObj(c) || !Number.isInteger(c['id'])) return [];
    const fp = edited.fingerprints[list][String(c['id'])];
    return fp !== undefined && entryFingerprint(c) !== fp ? [c['id'] as number] : [];
  });
  return [...new Set(ids)];
}

// 出力を取ったサイトと、いまつないでいるサイトが同じか。書き込むので、確かめられないときは止める側に倒す
// （sameSite は再実行を止めるためのもので、片方に site-uuid がないと URL で同じとみなすので、ここでは使わない）
export function configSiteStop(from: SiteInfo, current: SiteInfo): string | null {
  const head = `この出力は${from.name ? `サイト「${from.name}」` : ''}（${from.url}）で取ったもので、`;
  if (from.uuid && current.uuid)
    return from.uuid === current.uuid ? null : `${head}いまつないでいるサイト（${current.name || current.url}）とは別の Metabase です（site-uuid が違います）`;
  if (from.uuid || current.uuid) return `${head}出力といまつないでいる Metabase（${current.url}）の片方に site-uuid がないので、同じ Metabase か確かめられません`;
  return sameSite(from, current) ? null : `${head}いまつないでいるサイト（${current.name || current.url}）とは別の Metabase です（URL が違います）`;
}

export type List = 'collections' | 'cards' | 'dashboards' | 'segments' | 'metrics';
// 読んだ今の中身（GET /api/collection/:id・/api/card/:id・/api/dashboard/:id の応答。読めない・アーカイブ済みは null）。editedIds のものだけ。
// graphs は今の権限のグラフの groups（GET /api/permissions/graph・/api/collection/graph。権限を直したときだけ読む）
export type Live = Record<List, Map<number, JsonObject | null>> & { graphs?: Record<PermissionList, JsonObject | null> };

const permFp = (v: Json) => fingerprint(canonical(v));
// 直した権限（グループと相手の組で、指紋と値が違うもの・指紋がない＝足したもの）があるか。あれば今のグラフを読む
export function permissionsEdited(edited: ConfigExport): boolean {
  return (['data', 'collections'] as const).some((list) =>
    Object.entries(edited.permissions[list]).some(([g, ts]) => isObj(ts) && Object.entries(ts).some(([t, v]) => edited.fingerprints.permissions[list][`${g}/${t}`] !== permFp(v as Json))),
  );
}

export interface ConfigChanges {
  changes: Change[];
  problems: string[]; // 直すこと（空なら変更の記録を作れる）
  unchanged: number; // 直していないものの数
}

// 出力の中のコレクション（親を確かめるため）。locations は ID → location（新しく作るものは負の ID）
interface Ctx {
  locations: Map<number, string>;
  temp: Map<number, number>; // 新しく作るコレクションの負の ID → 変更の順番
}

interface Spec {
  kind: 'collection' | 'card' | 'dashboard' | 'segment' | 'metric';
  label: string;
  fields: Set<string>;
  exported: (x: JsonObject) => JsonObject;
  tempIds?: boolean; // 追加に負の ID を書いて、ほかから指せる（コレクション）
  // 追加の中身を確かめて作る（直すことは problems に足す）
  create: (c: JsonObject, at: string, problems: string[], ctx: Ctx) => JsonObject | null;
  // 変更の中身を、送る形にする（ダッシュボードの区画とタブ、コレクションの親）
  update?: (body: JsonObject, c: JsonObject, now: JsonObject, at: string, problems: string[], ctx: Ctx) => void;
}

const pick = (c: JsonObject, keys: Set<string>) => Object.fromEntries(Object.entries(c).filter(([k]) => keys.has(k))) as JsonObject;
const nameOf = (c: JsonObject) => (typeof c['name'] === 'string' ? c['name'] : '');

// セグメント・メトリック。追加には名前・テーブル（table_id）・定義（definition）が要る
const legacySpec = (kind: 'segment' | 'metric', label: string, fields: readonly string[]): Spec => ({
  kind,
  label,
  fields: new Set(fields),
  exported: exportedLegacy,
  create: (c, at, problems) => {
    const n = problems.length;
    const name = nameOf(c) || '名前なし';
    if (!nameOf(c)) problems.push(`${at}：追加する${label}に名前（name）がありません`);
    if (!(Number.isInteger(c['table_id']) && (c['table_id'] as number) > 0)) problems.push(`${at}（${name}）：追加する${label}にテーブル（table_id）がありません`);
    if (!isObj(c['definition'])) problems.push(`${at}（${name}）：追加する${label}に定義（definition）がありません`);
    return problems.length === n ? { ...pick(c, new Set(fields)), table_id: c['table_id']! } : null;
  },
});
const SEGMENT = legacySpec('segment', 'セグメント', SEGMENT_FIELDS);
const METRIC = legacySpec('metric', 'メトリック', LEGACY_FIELDS);

const CARD: Spec = {
  kind: 'card',
  label: '質問',
  fields: new Set(CARD_FIELDS),
  exported: exportedCard,
  // 追加：変えられる項目だけを送る（写してきた entity_id などは送らない）
  create: (c, at, problems) => {
    const body = pick(c, CARD.fields);
    const n = problems.length;
    const name = nameOf(c) || '名前なし';
    if (!nameOf(c)) problems.push(`${at}：追加する質問に名前（name）がありません`);
    if (!isObj(body['dataset_query'])) problems.push(`${at}（${name}）：追加する質問に中身（dataset_query）がありません`);
    if (typeof body['display'] !== 'string') problems.push(`${at}（${name}）：追加する質問に表示の形（display）がありません`);
    return problems.length === n ? { visualization_settings: {}, ...body } : null;
  },
};

// location（"/1/2/"）から親の ID を取る（"/" は一番上で null）。形が違う・知らない親・自分か自分の下なら止める
function parentOf(loc: Json | undefined, self: number | null, at: string, problems: string[], ctx: Ctx): number | null | undefined {
  if (typeof loc !== 'string' || !/^\/(?:-?\d+\/)*$/.test(loc)) return void problems.push(`${at}：location は "/" か "/1/2/" の形で書いてください`);
  const ids = loc.split('/').filter(Boolean).map(Number);
  const parent = ids.at(-1) ?? null;
  if (parent === null) return null;
  if (!ctx.locations.has(parent)) return void problems.push(`${at}：親のコレクション ${parent} が、この出力にありません（新しく作るものは、負の id を書いて先に足してください）`);
  const chain = [...String(ctx.locations.get(parent)).split('/').filter(Boolean).map(Number), parent];
  if (self !== null && chain.includes(self)) return void problems.push(`${at}：自分か自分の下のコレクション（${parent}）には動かせません`);
  return parent;
}

const COLLECTION: Spec = {
  kind: 'collection',
  label: 'コレクション',
  fields: new Set(COLLECTION_FIELDS),
  exported: exportedCollection,
  tempIds: true,
  create: (c, at, problems, ctx) => {
    const n = problems.length;
    if (!nameOf(c)) problems.push(`${at}：追加するコレクションに名前（name）がありません`);
    const parent = c['location'] === undefined ? null : parentOf(c['location'], typeof c['id'] === 'number' ? c['id'] : null, at, problems, ctx);
    if (problems.length > n) return null;
    return { name: nameOf(c), ...(typeof c['description'] === 'string' ? { description: c['description'] } : {}), color: typeof c['color'] === 'string' ? c['color'] : DEFAULT_COLLECTION_COLOR, ...(parent !== null && parent !== undefined ? { parent_id: parent } : {}) };
  },
  update: (body, c, _now, at, problems, ctx) => {
    if (!('location' in body)) return;
    delete body['location'];
    const parent = parentOf(c['location'], c['id'] as number, at, problems, ctx);
    if (parent !== undefined) body['parent_id'] = parent;
  },
};

const DASHBOARD: Spec = {
  kind: 'dashboard',
  label: 'ダッシュボード',
  fields: new Set(DASHBOARD_FIELDS),
  exported: exportedDashboard,
  // 追加：区画とタブは、作ったあとでないと載せられない（POST では送れない）
  create: (c, at, problems) => {
    const n = problems.length;
    if (!nameOf(c)) problems.push(`${at}：追加するダッシュボードに名前（name）がありません`);
    if ([c['dashcards'], c['tabs']].some((v) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)))
      problems.push(`${at}（${nameOf(c) || '名前なし'}）：追加するダッシュボードには区画（dashcards）とタブ（tabs）を書けません。追加して出力し直してから足してください`);
    return problems.length === n ? pick(c, new Set(DASHBOARD_CREATE_FIELDS)) : null;
  },
  update: (body, c, now, at, problems) => {
    if (!('dashcards' in body) && !('tabs' in body)) return;
    // 壊れた値（配列でない、オブジェクトでない要素）は、黙って空にせず止める（誤って全部の区画を外さないため）
    const broken = (['dashcards', 'tabs'] as const).filter((k) => !Array.isArray(c[k]) || !(c[k] as Json[]).every(isObj));
    if (broken.length > 0) return void problems.push(`${at}：${broken.join('・')} は、オブジェクトの配列で書いてください（外すときは要素を消す。全部外すときは []）`);
    const parts = dashboardParts({ dashcards: c['dashcards'] ?? [], tabs: c['tabs'] ?? [] });
    const cur = dashboardParts(now);
    // v0.48.5 は、いまある区画の質問（card_id）を PUT で変えない（黙って前のまま）。質問を差し替えた区画は、
    // 新しい区画として作り直す（前の区画は消える。元に戻すときは前の区画を作り直す）
    const was = new Map(cur.dashcards.map((x) => [x['id'], x['card_id'] ?? null]));
    for (const x of parts.dashcards) if (was.has(x['id']) && was.get(x['id']) !== (x['card_id'] ?? null)) delete x['id'];
    const n = problems.length;
    partProblems(parts, cur, at, problems);
    if (problems.length > n) return;
    body['dashcards'] = parts.dashcards;
    body['tabs'] = parts.tabs;
  },
};


// 区画とタブを確かめ、新しいもの（ID なし）に負の ID を振る（Metabase は負の ID を新しいものとして作る）。
// 正の ID は、いまある区画・タブのものに限る（ない ID を書くと、Metabase は別の ID で作るので、済んだかを確かめられない）
function partProblems(p: { dashcards: JsonObject[]; tabs: JsonObject[] }, now: { dashcards: JsonObject[]; tabs: JsonObject[] }, at: string, problems: string[]) {
  const label = { dashcards: '区画', tabs: 'タブ' } as const;
  for (const k of ['tabs', 'dashcards'] as const) {
    const have = new Set(now[k].map((x) => x['id']));
    const seen = new Set<Json>();
    const used = p[k].flatMap((x) => (typeof x['id'] === 'number' && x['id'] < 0 ? [x['id']] : []));
    let next = Math.min(0, ...used) - 1;
    p[k].forEach((x, i) => {
      if (x['id'] === null || x['id'] === undefined) x['id'] = next--;
      const id = x['id'];
      if (!Number.isInteger(id)) return void problems.push(`${at}：${label[k]}の ${i + 1} 件目の id は整数で書いてください`);
      if ((id as number) >= 0 && !have.has(id)) problems.push(`${at}：${label[k]} ${String(id)} はいまありません。新しく足すときは id を消すか、負の数にしてください`);
      if (seen.has(id)) problems.push(`${at}：${label[k]} ${String(id)} が 2 回あります`);
      seen.add(id);
    });
  }
  const tabs = new Set(p.tabs.map((t) => t['id']));
  p.tabs.forEach((t, i) => {
    if (typeof t['name'] !== 'string' || t['name'] === '') problems.push(`${at}：タブの ${i + 1} 件目に名前（name）がありません`);
  });
  p.dashcards.forEach((dc, i) => {
    const tab = dc['dashboard_tab_id'] ?? null;
    if (tabs.size > 0 ? !tabs.has(tab) : tab !== null)
      problems.push(`${at}：区画の ${i + 1} 件目の dashboard_tab_id（${String(tab)}）が、タブ（tabs）にありません${tabs.size > 0 ? '。新しいタブに載せるときは、タブに負の id を書いて、それを指してください' : ''}`);
    if (!(dc['card_id'] === null || dc['card_id'] === undefined || Number.isInteger(dc['card_id']))) problems.push(`${at}：区画の ${i + 1} 件目の card_id は質問の ID（整数）で書いてください`);
  });
}

// 直した出力と、いまのサイトの中身から、変更の一覧を作る。site はいまつないでいるサイト
export function configChanges(edited: ConfigExport, live: Live, site: SiteInfo): ConfigChanges {
  const problems: string[] = [];
  const changes: Change[] = [];
  let unchanged = 0;
  const other = configSiteStop(edited.site, site);
  if (other) problems.push(`${other}。いまつないでいるサイトで出力したものを直してください`);
  const ctx: Ctx = {
    // 親子のつながりは、いまの location で見る（直したコレクションは読んだ今の中身、新しく作るものは書いた location）
    locations: new Map(
      edited.collections.flatMap((c) => {
        if (!isObj(c) || typeof c['id'] !== 'number') return [];
        const loc = live.collections.get(c['id'])?.['location'] ?? c['location'];
        return [[c['id'], typeof loc === 'string' ? loc : '/'] as [number, string]];
      }),
    ),
    temp: new Map(),
  };
  // コレクションを先に作る（質問・ダッシュボード・下のコレクションが、作ったコレクションを指せるように）
  for (const [list, spec] of [
    ['collections', COLLECTION],
    ['cards', CARD],
    ['dashboards', DASHBOARD],
    ['segments', SEGMENT],
    ['metrics', METRIC],
  ] as const)
    unchanged += entryChanges(spec, edited[list], edited.fingerprints[list], live[list], changes, problems, ctx);
  problems.push(...cycleProblems(changes, ctx));
  permissionChanges(edited, live, changes, problems);
  // 新しく作るコレクションを指す負の ID（collection_id・parent_id）を、その追加の結果の ID への参照にする
  changes.forEach((ch, i) => {
    if (!('body' in ch) || !ch.body) return;
    for (const k of ['collection_id', 'parent_id']) {
      const v = ch.body[k];
      if (typeof v !== 'number' || v >= 0) continue;
      const j = ctx.temp.get(v);
      if (j === undefined || j >= i) problems.push(`${ch.name}：${k} の ${v} は、新しく作るコレクションの id にありません（先に、負の id を書いたコレクションを足してください）`);
      else ch.body[k] = ref(`change:${j}`, 'id') as unknown as Json;
    }
  });
  return { changes, problems, unchanged };
}

// 親を付け替えたあとのつながりに、輪（A の下に B、B の下に A）ができないか。parentOf は 1 件ずつ今のつながりで見るので、
// 2 件以上を互いの下へ動かす輪は、ここで変更後のつながりを作って見る（送ると、途中で Metabase に断られて半端になるため）
function cycleProblems(changes: Change[], ctx: Ctx): string[] {
  const parent = new Map<number, number | null>();
  for (const [id, loc] of ctx.locations) parent.set(id, loc.split('/').filter(Boolean).map(Number).at(-1) ?? null);
  const temps = new Map([...ctx.temp].map(([t, j]) => [j, t]));
  const names = new Map<number, string>();
  changes.forEach((ch, j) => {
    if (ch.kind !== 'collection' || !('body' in ch) || !ch.body || !('parent_id' in ch.body)) return;
    const id = ch.op === 'create' ? temps.get(j) : ch.id;
    if (id === undefined) return;
    const p = ch.body['parent_id'];
    parent.set(id, typeof p === 'number' ? p : null);
    names.set(id, ch.name);
  });
  const out: string[] = [];
  for (const [id, name] of names) {
    const seen = new Set<number>([id]);
    for (let p = parent.get(id) ?? null; p !== null; p = parent.get(p) ?? null) {
      if (!seen.has(p)) {
        seen.add(p);
        continue;
      }
      if (p === id) out.push(`コレクション #${id}（${name}）：親の付け替えで、コレクションの輪（${[...seen].join(' → ')} → ${id}）ができます。互いの下へは動かせません`);
      break;
    }
  }
  return out;
}

// 1 つの一覧（質問・ダッシュボード）の変更を作る。直していないものの数を返す
function entryChanges(spec: Spec, entries: Json[], fps: Record<string, string>, live: Map<number, JsonObject | null>, changes: Change[], problems: string[], ctx: Ctx): number {
  const { kind, label: L, fields } = spec;
  const seen = new Set<number>();
  let unchanged = 0;
  // 新しく作るもの（負の ID）を先に作る（いまあるコレクションを、あとに足した新しいコレクションの下へ動かせるように）。件目は書いた順のまま
  const isTemp = (c: Json) => !!spec.tempIds && isObj(c) && Number.isInteger(c['id']) && (c['id'] as number) < 0;
  const order = [...entries.keys()].sort((a, b) => Number(isTemp(entries[b]!)) - Number(isTemp(entries[a]!)) || a - b);
  order.forEach((i) => {
    const c = entries[i]!;
    const at = `${L}の ${i + 1} 件目`;
    if (!isObj(c)) return void problems.push(`${at}：形が違います`);
    const name = nameOf(c);
    // 追加：ID を書かない（コレクションは、ほかから指すために負の ID を書ける）
    const temp = isTemp(c) ? (c['id'] as number) : null;
    if (c['id'] === undefined || c['id'] === null || temp !== null) {
      if (c['archived'] === true) return void problems.push(`${at}（${name || '名前なし'}）：追加するものに archived は書けません`);
      if (temp !== null && ctx.temp.has(temp)) return void problems.push(`${at}：新しく作る${L}の id ${temp} が 2 回あります`);
      const body = spec.create(c, at, problems, ctx);
      if (body) {
        if (temp !== null) ctx.temp.set(temp, changes.length);
        changes.push({ op: 'create', kind, name, body });
      }
      return;
    }
    if (!Number.isInteger(c['id'])) return void problems.push(`${at}（${name}）：ID（id）は整数で書いてください`);
    const id = c['id'] as number;
    if (id < 0) return void problems.push(`${at}（${name}）：負の ID は、新しく作るコレクションにだけ書けます`);
    if (seen.has(id)) return void problems.push(`${at}：${L} #${id} が 2 回あります`);
    seen.add(id);
    const fp = fps[String(id)];
    if (fp === undefined) return void problems.push(`${at}：${L} #${id} はこの出力にありません（ID を書き換えたか、別の出力から写したもの）。追加するときは id を消してください`);
    if (entryFingerprint(c) === fp) return void unchanged++;
    const now = live.get(id);
    // v0.48.5 は、アーカイブ済みのダッシュボードを読むと 404 を返す（読めないのと同じに扱う）
    if (!now || now['archived'] === true) return void problems.push(`${at}：${L} #${id}（${name}）をサイトで読めません（アーカイブされたか、なくなった）`);
    const orig = spec.exported(now);
    if (entryFingerprint(orig) !== fp) return void problems.push(`${at}：${L} #${id}（${String(orig['name'])}）は、出力したあとにサイトで変わっています。出力し直してから直してください`);
    const body: JsonObject = {};
    const fixed: string[] = [];
    const removed: string[] = [];
    let archive = false;
    for (const k of new Set([...Object.keys(c), ...Object.keys(orig)])) {
      // 項目を消した・足したものも、違いとして扱う（変えられない項目なら止める）
      if (!(k in c)) {
        removed.push(k);
        continue;
      }
      if (k in orig && same(c[k] as Json, orig[k] as Json)) continue;
      if (k === 'archived' && c[k] === true) archive = true;
      else if (fields.has(k)) body[k] = c[k] as Json;
      else fixed.push(k);
    }
    const label = `${at}：${L} #${id}（${String(orig['name'])}）`;
    if (fixed.length > 0) problems.push(`${label} の ${fixed.join('・')} は変えられません`);
    if (removed.length > 0) problems.push(`${label} の ${removed.join('・')} を消しています。変えるときは、消さずに値を書き換えてください`);
    const both = archive && Object.keys(body).length > 0;
    if (both) problems.push(`${label}：アーカイブと変更は一緒にできません。どちらかにしてください`);
    if (fixed.length > 0 || removed.length > 0 || both) return;
    const n = problems.length;
    if (!archive) spec.update?.(body, c, now, label, problems, ctx);
    if (problems.length > n) return;
    if (archive) changes.push({ op: 'archive', kind, id, name: String(orig['name']) });
    else if (Object.keys(body).length > 0) changes.push({ op: 'update', kind, id, name: String(orig['name']), body });
  });
  return unchanged;
}

// データの権限の data の値を確かめる（OSS 版で送れる形か）
function dataProblem(d: Json | undefined): string | null {
  if (!isObj(d)) return 'data は { "schemas": …, "native": … } の形で書いてください（外すときは "schemas": "none", "native": "none"）';
  const extra = Object.keys(d).filter((k) => k !== 'schemas' && k !== 'native');
  if (extra.length > 0) return `data に書けるのは schemas と native だけです（${extra.join('・')}）`;
  const schemas = d['schemas'];
  if (!(schemas === 'all' || schemas === 'none' || isObj(schemas)))
    return schemas === 'block' ? 'block は有料版の機能なので、OSS 版では書けません' : 'schemas は all・none か、スキーマ・テーブルごとの形で書いてください';
  // スキーマ・テーブルごと：{ "スキーマ": "all" | "none" | { "テーブルの ID": "all" | "none" } }。行単位の制限（sandboxed など）は有料版の機能
  if (isObj(schemas)) {
    const bad = Object.entries(schemas).flatMap(([sc, v]) =>
      v === 'all' || v === 'none' ? [] : isObj(v) ? Object.entries(v).flatMap(([t, x]) => (x === 'all' || x === 'none' ? [] : [`${sc}.${t}`])) : [sc],
    );
    if (bad.length > 0) return `スキーマ・テーブルごとの値は all か none で書いてください（${bad.join('・')}。行単位の制限などは有料版の機能）`;
  }
  if (!(d['native'] === undefined || d['native'] === 'write' || d['native'] === 'none')) return 'native は write か none で書いてください';
  if (d['native'] === 'write' && schemas !== 'all') return 'SQL を書ける（native が write）ときは、schemas を all にしてください';
  return null;
}

// 権限の変更を作る。グループと相手（データソース・コレクション）の組ごとに、出力の指紋と比べて直したものだけを、
// データの権限・コレクションの権限それぞれ 1 件の変更にまとめる（送る直前に revision を読んで 1 回で送る。changePlan.ts）。
// 出力から消した組は外さない（外すときは none と書く）。グループの追加・削除は対象外（K-5）
function permissionChanges(edited: ConfigExport, live: Live, changes: Change[], problems: string[]) {
  const groupNames = new Map(edited.permissions.groups.map((g) => [String(g.id), String(g.name)]));
  const lists = [
    ['data', 'permissions', 'データの権限', 'データソース', new Set(edited.databases.map((d) => String(d['id'])))],
    ['collections', 'collection-permissions', 'コレクションの権限', 'コレクション', new Set(['root', ...edited.collections.flatMap((c) => (isObj(c) && typeof c['id'] === 'number' && c['id'] > 0 ? [String(c['id'])] : []))])],
  ] as const;
  for (const [list, kind, label, target, known] of lists) {
    const fps = edited.fingerprints.permissions[list];
    const graph = live.graphs?.[list];
    const groups: Record<string, Record<string, Json>> = {};
    for (const [g, ts] of Object.entries(edited.permissions[list])) {
      const gl = `${label}のグループ ${g}（${groupNames.get(g) ?? '名前なし'}）`;
      if (!isObj(ts)) {
        problems.push(`${gl}：形が違います`);
        continue;
      }
      for (const [t, v] of Object.entries(ts)) {
        const fp = fps[`${g}/${t}`];
        if (fp === permFp(v as Json)) continue;
        const at = `${gl}・${target} ${t}`;
        if (!groupNames.has(g)) {
          problems.push(`${at}：グループ ${g} はこの出力にありません（グループの追加は対象外です）`);
          continue;
        }
        if (g === ADMIN_GROUP) {
          problems.push(`${at}：管理者のグループの権限は変えられません`);
          continue;
        }
        if (!known.has(t)) {
          problems.push(`${at}：${target} ${t} はこの出力にありません${list === 'collections' ? '（新しく作るコレクションの権限は、作って出力し直してから直してください）' : ''}`);
          continue;
        }
        if (!graph) {
          problems.push(`${at}：今の${label}を読めませんでした`);
          continue;
        }
        const now = isObj(graph[g]) ? (graph[g] as JsonObject)[t] : undefined;
        if (fp === undefined ? now !== undefined : now === undefined || permFp(now) !== fp) {
          problems.push(`${at}：出力したあとにサイトで変わっています。出力し直してから直してください`);
          continue;
        }
        if (list === 'collections') {
          if (typeof v !== 'string' || !COLLECTION_PERMS.includes(v)) problems.push(`${at}：コレクションの権限は read・write・none のどれかで書いてください`);
          else (groups[g] ??= {})[t] = v;
          continue;
        }
        if (!isObj(v)) {
          problems.push(`${at}：データの権限は { "data": { "schemas": …, "native": … } } の形で書いてください`);
          continue;
        }
        const before = isObj(now) ? now : {};
        const others = [...new Set([...Object.keys(v), ...Object.keys(before)])].filter((k) => k !== 'data' && !(k in v && k in before && same(v[k] as Json, before[k] as Json)));
        if (others.length > 0) {
          problems.push(`${at}：${others.join('・')} は OSS 版では変えられません（変えられるのは data だけ。ほかは出力のままにしてください）`);
          continue;
        }
        if (!('data' in v)) {
          problems.push(`${at}：data を消しています。外すときは、消さずに "data": { "schemas": "none", "native": "none" } と書いてください`);
          continue;
        }
        const bad = dataProblem(v['data']);
        if (bad) problems.push(`${at}：${bad}`);
        else (groups[g] ??= {})[t] = { data: v['data']! };
      }
    }
    const names = Object.keys(groups).map((g) => groupNames.get(g) ?? g);
    if (names.length > 0) changes.push({ op: 'update', kind, name: `${label}（${names.join('・')}）`, groups });
  }
}
