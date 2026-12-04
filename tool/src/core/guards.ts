// 書き込みの前の止める判定（safety-measures.md の S3・S12、F-6）。
// 旧画面では画面が担っていたものを芯に置き、画面からでも、あとで作る Python スクリプト（段階 3）からでも同じように効かせる。
// - S3：同じ計画（同じ抽出から作った計画）を 2 回送らない
// - S12：別のサイトで取った記録では元に戻さない
// - F-6：ログインした Metabase の site-uuid を、サイト定義の名前と前の記録に突き合わせ、サイトの取り違えを止める

import type { Backup, SiteInfo } from './backup';
import { sameTarget } from './migrate/same';
import type { Json } from './types';

// ---------------------------------------------------------------------------
// 計画の指紋（S3）
// ---------------------------------------------------------------------------

// キーの順に並べ直した JSON（同じ中身なら同じ文字列になる）
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

// 53 ビットの指紋（cyrb53）。見分けるためのもので、改ざんを防ぐものではない
function cyrb53(s: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

// 計画の指紋。書き換える前の記録の中身（組ごとの旧新と、書き換える前の定義）から作る。
// 同じ抽出から作った計画は同じ指紋になり、旧データソースを読み直して作り直した計画（書き換えたあとの定義が前になる）は違う指紋になる。
// 境界：見るのは「書き換える前」だけ。対応のし直し（書き換えたあとの値や、新のテーブルに作るセグメント・メトリック）だけを変えた計画は同じ指紋になり、
// 一部の質問を外した計画は違う指紋になる。同じ抽出での実行し直しは、画面が前の段を固めることでも防ぐ（#29）。
// 元に戻すと定義が書き換える前に戻るので、読み直して作り直した計画も同じ指紋になる。そのため、元に戻し終えた記録は比べない（rerunStop）
// 任意の JSON の指紋（項目の並びによらない）。スクリプトの計画の指紋などに使う（#43）
export const fingerprint = (v: Json): string => cyrb53(canonical(v));

export const planIdOf = (b: Pick<Backup, 'pairs' | 'dashboards'>): string =>
  cyrb53(canonical({ pairs: b.pairs, dashboards: b.dashboards } as unknown as Json));

// ---------------------------------------------------------------------------
// サイトの見分け方
// ---------------------------------------------------------------------------

const identity = (s: Pick<SiteInfo, 'url' | 'uuid'>) => ({ mb: { url: s.url }, ...(s.uuid ? { siteUuid: s.uuid } : {}) });

// 同じサイトか。どちらにも site-uuid があれば site-uuid だけで決め、なければ URL で決める（core/migrate/same.ts の sameTarget）。
// S3（再実行を止める）で使う。止める側に倒すため、片方に site-uuid がなければ URL で同じとみなす
export const sameSite = (a: Pick<SiteInfo, 'url' | 'uuid'>, b: Pick<SiteInfo, 'url' | 'uuid'>) =>
  !!a.url && !!b.url && sameTarget(identity(a), identity(b));

const siteLabel = (s: SiteInfo) => (s.name ? `サイト「${s.name}」` : s.url || '名前の分からないサイト');

// 書き換えを 1 件でも済ませた記録か。書き換える前に止めた記録や、送ったがすべて失敗した記録は、何も変えていないので数えない
const wrote = (b: Backup) => (b.results?.items ?? []).some((i) => i.ok);

// 元に戻し終えた記録か（失敗なく、途中で止めずに戻した）
const rolledBack = (b: Backup) => !!b.rollback && !b.rollback.stopped && b.rollback.items.every((i) => i.ok);

// ---------------------------------------------------------------------------
// S3：同じ計画を 2 回送らない
// ---------------------------------------------------------------------------

// 同じ計画を、同じサイトですでに送った記録があれば、止める理由を返す。
// history は、この作業の中で実行した記録と、読み込んだ記録（前の形の記録は指紋がないので比べない）
// 元に戻し終えた記録（rollback が付いたもの）は、サイトが書き換える前に戻っているので数えない
export function rerunStop(planId: string, site: SiteInfo, history: Backup[]): string | null {
  const done = history.find((b) => b.planId === planId && wrote(b) && !rolledBack(b) && sameSite(b.site, site));
  if (!done) return null;
  const when = done.results?.finishedAt ?? done.createdAt;
  return `この計画は ${when} に${siteLabel(done.site)}で実行済みです。同じ抽出のまま実行し直すことはできません。もう一度付け替えるときは、旧データソースを読み直して計画を作り直してください`;
}

// ---------------------------------------------------------------------------
// S12：別のサイトの記録では元に戻さない
// ---------------------------------------------------------------------------

// 元に戻すのは書き込みなので、確かめられないときは止める側に倒す。
// - 記録に site-uuid があるのに、いまつないでいる Metabase から取れない：止める（中継を通すと、別の Metabase でも URL が同じになりうる）
// - 記録に site-uuid がない（前の形）：URL で比べる
export function rollbackSiteStop(b: Pick<Backup, 'site'>, current: SiteInfo): string | null {
  const head = `この記録は${siteLabel(b.site)}（${b.site.url}）で取ったもので、`;
  if (b.site.uuid && !current.uuid)
    return `${head}いまつないでいる Metabase（${current.url}）の site-uuid が取れないので、同じ Metabase か確かめられません。元に戻しません`;
  if (b.site.uuid && current.uuid) {
    if (b.site.uuid === current.uuid) return null;
    return `${head}いまつないでいる${siteLabel(current)}（${current.url}）とは別の Metabase です（site-uuid が違います）。元に戻しません`;
  }
  if (sameSite(b.site, current)) return null;
  return `${head}いまつないでいる${siteLabel(current)}（${current.url}）とは別の Metabase です（URL が違います）。元に戻しません`;
}

// ---------------------------------------------------------------------------
// F-6：サイトの取り違えを止める
// ---------------------------------------------------------------------------

export interface SiteCheck {
  stops: string[]; // 書き込みを止める理由
  notes: string[]; // 止めないが、画面に出す注意
}

// ログインした Metabase（site は、サイト定義の名前・URL と、ログインのあとに取った site-uuid）を、前の記録のサイトと突き合わせる。
// - 前の記録で別の名前だったサイトと同じ site-uuid：サイト定義の URL が入れ違っている恐れ
// - 前の記録で同じ名前だったサイトと違う site-uuid：サイト定義の URL が別の Metabase を指している恐れ
// site.name はサイト定義の名前（空でない）。
// site-uuid が取れないとき、前の記録で同じ名前のサイトに site-uuid があれば止める（突き合わせが効かなくなるため）。なければ注意だけ出す
export function checkSiteIdentity(site: SiteInfo, known: SiteInfo[]): SiteCheck {
  const stops = new Set<string>();
  const notes: string[] = [];
  if (!site.uuid) {
    if (site.name && known.some((k) => k.name === site.name && k.uuid))
      return {
        stops: [`${siteLabel(site)}の site-uuid が取れませんでした。前の記録では取れていたので、つないだ先が違う恐れがあります。サイト定義の URL と中継を確かめてください`],
        notes,
      };
    notes.push(`${siteLabel(site)}の site-uuid が取れませんでした。前の記録との突き合わせができないので、つないだ先を画面で確かめてください`);
    return { stops: [], notes };
  }
  if (!site.name) return { stops: ['サイトの名前がありません'], notes };
  for (const k of known) {
    if (!k.uuid) continue;
    if (k.uuid === site.uuid && k.name && k.name !== site.name)
      stops.add(
        `いまつないだ Metabase は、前の記録ではサイト「${k.name}」でした（site-uuid が同じ）。${siteLabel(site)}としてつないでいるので、サイト定義の URL が入れ違っていないか確かめてください`,
      );
    if (k.name && k.name === site.name && k.uuid !== site.uuid)
      stops.add(`${siteLabel(site)}の前の記録とは別の Metabase です（site-uuid が違います）。サイト定義の URL が正しいか確かめてください`);
  }
  return { stops: [...stops], notes };
}
