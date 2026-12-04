// F-4 の入り口（4-1b、#65）：構成の出力（F-3）を手で直して読み込み、今の状態との差分から変更の一覧（changePlan.ts の Change）を作る。
// - 直した項目は、出力の指紋（fingerprints）と比べて見分ける。直していない項目は、サイトで変わっていても送らない（ほかの人の変更を戻さない）
// - 直した項目の今の中身が、出力したときと違えば（出力のあとにサイトで変わった）止める。出力し直してから直してもらう
// - 出力から消した項目は、アーカイブにしない（誤って消したものを外さないため）。アーカイブは "archived": true と書く
// 対象は第 1 回の順に足していく。いまは質問・モデル（cards）。形の説明は docs/tool/f4-changes.md

import type { SiteInfo } from './backup';
import type { Change } from './changePlan';
import { entryFingerprint, exportedCard, type ConfigExport } from './configExport';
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
const FIELDS = new Set<string>(CARD_FIELDS);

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
  if (!Array.isArray(v['cards'])) throw new Error('出力に質問（cards）がありません');
  if (!isObj(v['fingerprints']) || !isObj(v['fingerprints']['cards']))
    throw new Error('この出力には指紋（fingerprints）がありません。前の版のツールで出力したものなので、出力し直してから直してください');
  return v as unknown as ConfigExport;
}

// 直した質問の ID（出力にある ID で、指紋と中身が違うもの）。今の中身を読むのは、これだけでよい（重なりは 1 つに）
export function editedCardIds(edited: ConfigExport): number[] {
  const ids = edited.cards.flatMap((c) => {
    if (!isObj(c) || !Number.isInteger(c['id'])) return [];
    const fp = edited.fingerprints.cards[String(c['id'])];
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

export interface ConfigChanges {
  changes: Change[];
  problems: string[]; // 直すこと（空なら変更の記録を作れる）
  unchanged: number; // 直していない質問の数
}

// 直した出力と、いまのサイトの中身から、変更の一覧を作る。
// live は editedCardIds の質問の今の中身（GET /api/card/:id の応答。読めない・アーカイブ済みは null）。site はいまつないでいるサイト
export function cardChanges(edited: ConfigExport, live: Map<number, JsonObject | null>, site: SiteInfo): ConfigChanges {
  const problems: string[] = [];
  const changes: Change[] = [];
  let unchanged = 0;
  const other = configSiteStop(edited.site, site);
  if (other) problems.push(`${other}。いまつないでいるサイトで出力したものを直してください`);
  const seen = new Set<number>();
  edited.cards.forEach((c, i) => {
    const at = `質問の ${i + 1} 件目`;
    if (!isObj(c)) return void problems.push(`${at}：形が違います`);
    const name = typeof c['name'] === 'string' ? c['name'] : '';
    // 追加：ID を書かない。変えられる項目だけを送る（写してきた entity_id などは送らない）
    if (c['id'] === undefined || c['id'] === null) {
      const body = Object.fromEntries(Object.entries(c).filter(([k]) => FIELDS.has(k))) as JsonObject;
      const n = problems.length;
      if (c['archived'] === true) problems.push(`${at}（${name || '名前なし'}）：追加するものに archived は書けません`);
      if (!name) problems.push(`${at}：追加する質問に名前（name）がありません`);
      if (!isObj(body['dataset_query'])) problems.push(`${at}（${name || '名前なし'}）：追加する質問に中身（dataset_query）がありません`);
      if (typeof body['display'] !== 'string') problems.push(`${at}（${name || '名前なし'}）：追加する質問に表示の形（display）がありません`);
      if (problems.length === n) changes.push({ op: 'create', kind: 'card', name, body: { visualization_settings: {}, ...body } });
      return;
    }
    const id = c['id'];
    if (typeof id !== 'number') return void problems.push(`${at}（${name}）：ID（id）は数で書いてください`);
    if (seen.has(id)) return void problems.push(`${at}：質問 #${id} が 2 回あります`);
    seen.add(id);
    const fp = edited.fingerprints.cards[String(id)];
    if (fp === undefined) return void problems.push(`${at}：質問 #${id} はこの出力にありません（ID を書き換えたか、別の出力から写したもの）。追加するときは id を消してください`);
    if (entryFingerprint(c) === fp) return void unchanged++;
    const now = live.get(id);
    if (!now || now['archived'] === true) return void problems.push(`${at}：質問 #${id}（${name}）をサイトで読めません（アーカイブされたか、なくなった）`);
    const orig = exportedCard(now);
    if (entryFingerprint(orig) !== fp) return void problems.push(`${at}：質問 #${id}（${String(orig['name'])}）は、出力したあとにサイトで変わっています。出力し直してから直してください`);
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
      else if (FIELDS.has(k)) body[k] = c[k] as Json;
      else fixed.push(k);
    }
    const label = `${at}：質問 #${id}（${String(orig['name'])}）`;
    if (fixed.length > 0) problems.push(`${label} の ${fixed.join('・')} は変えられません`);
    if (removed.length > 0) problems.push(`${label} の ${removed.join('・')} を消しています。変えるときは、消さずに値を書き換えてください`);
    const both = archive && Object.keys(body).length > 0;
    if (both) problems.push(`${label}：アーカイブと変更は一緒にできません。どちらかにしてください`);
    if (fixed.length > 0 || removed.length > 0 || both) return;
    if (archive) changes.push({ op: 'archive', kind: 'card', id, name: String(orig['name']) });
    else if (Object.keys(body).length > 0) changes.push({ op: 'update', kind: 'card', id, name: String(orig['name']), body });
  });
  return { changes, problems, unchanged };
}
