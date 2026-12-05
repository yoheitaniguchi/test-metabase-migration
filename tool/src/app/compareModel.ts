// 保存した構成の出力を 2 つ比べる（#81）。作業中の編集の凍結が守られたか（作業の前後）と、元に戻したあとに作業前と同じに戻ったかを、
// 作業する人が画面で確かめるためのもの。読むだけで、Metabase には書き込まない。
// 比べ方は 3-2 の突き合わせと同じ（configCompare.ts。ID を名前に置き換え、並びの違いを違いにしない）。
// 質問を実行しただけで Metabase が書き直す項目（result_metadata）の違いは、分けて数える（リハーサル #78 で、実行しただけで違いが出た）

import { comparable, diffConfigs, type ConfigDiff } from '../core/configCompare';
import type { ConfigExport } from '../core/configExport';
import type { Json } from '../core/types';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// 比べるために出力を読む（形が違えば投げる）。指紋（F-4）は要らないので、前の版の出力も読める
export function parseExportForCompare(text: string): ConfigExport {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('JSON として読めません');
  }
  if (!isObj(v) || v['kind'] !== 'metabase-config-export') throw new Error('構成の出力（F-3）の JSON ではありません');
  if (v['version'] !== 1) throw new Error(`この出力の形（version ${String(v['version'])}）は、このツールでは読めません`);
  const lists = ['databases', 'tables', 'collections', 'cards', 'dashboards', 'segments', 'metrics'];
  const missing = lists.filter((k) => !Array.isArray(v[k]));
  const p = v['permissions'];
  if (!isObj(p) || !isObj(p['data']) || !isObj(p['collections'])) missing.push('permissions');
  if (!isObj(v['names'])) missing.push('names');
  if (!isObj(v['site']) || typeof v['exportedAt'] !== 'string') missing.push(...(!isObj(v['site']) ? ['site'] : []), ...(typeof v['exportedAt'] !== 'string' ? ['exportedAt'] : []));
  if (missing.length > 0) throw new Error(`出力の中身が欠けています（${missing.join('・')}）。保存したままのファイルを読み込んでください`);
  return v as unknown as ConfigExport;
}

const AREA: Record<string, string> = {
  databases: 'データソース',
  tables: 'テーブル',
  collections: 'コレクション',
  cards: '質問・モデル',
  dashboards: 'ダッシュボード',
  segments: 'セグメント',
  metrics: 'メトリック',
  'permissions.data': 'データの権限',
  'permissions.collections': 'コレクションの権限',
};

// 違いのあった 1 件（質問 1 つ、グループ 1 つの権限など）
export interface ChangedItem {
  area: string; // 種類（質問・モデル など）
  name: string; // 名前（権限はグループの名前）
  change: '前だけ' | '後だけ' | '変わった';
  diffs: ConfigDiff[]; // その中の違い（項目ごと）
}

export interface ExportComparison {
  before: { site: string; at: string };
  after: { site: string; at: string };
  swapped: boolean; // 読み込んだ順と、出力した日時の順が逆だった（古い方を「前」にした）
  otherSite: string | null; // 別のサイトの出力どうしなら、その知らせ
  items: ChangedItem[]; // result_metadata のほかに違いがあったもの
  runOnly: ConfigDiff[]; // 質問を実行しただけで変わる項目（result_metadata）の違い
}

// 「cards["名前"].dataset_query…」を、種類・名前・残りに分ける
// （名前が英数字だけなら「cards.名前」の形になる。diffConfig の書き方）
const ITEM = /^(permissions\.data|permissions\.collections|[a-z]+)(?:\[("(?:[^"\\]|\\.)*")\]|\.([A-Za-z_][\w-]*))/;
export function itemOf(path: string): { area: string; name: string; rest: string } | null {
  const m = ITEM.exec(path);
  if (!m) return null;
  const name = (m[2] !== undefined ? (JSON.parse(m[2]) as string) : m[3]!).replace(/^groups:/, '');
  return { area: AREA[m[1]!] ?? m[1]!, name, rest: path.slice(m[0].length) };
}

const siteName = (x: ConfigExport) => x.site.name || x.site.url;
const runOnlyPath = (p: string) => /\.result_metadata(\[|\.|$)/.test(p);

// 2 つの出力を比べる。first・second は読み込んだ順。出力した日時の古い方を「前」にする
export function compareExports(first: ConfigExport, second: ConfigExport): ExportComparison {
  const swapped = first.exportedAt > second.exportedAt;
  const [a, b] = swapped ? [second, first] : [first, second];
  const sameUuid = a.site.uuid && b.site.uuid ? a.site.uuid === b.site.uuid : a.site.url === b.site.url;
  const otherSite = sameUuid ? null : `前の出力（${siteName(a)}）と後の出力（${siteName(b)}）は、別のサイトのものです。同じサイトの作業の前後を比べるときは、同じサイトの出力を読み込んでください`;
  const diffs = diffConfigs(comparable(a), comparable(b));
  const runOnly = diffs.filter((d) => runOnlyPath(d.path));
  const byItem = new Map<string, ChangedItem>();
  for (const d of diffs.filter((x) => !runOnlyPath(x.path))) {
    const it = itemOf(d.path);
    const key = it ? `${it.area}\u0000${it.name}` : d.path;
    const cur = byItem.get(key) ?? { area: it?.area ?? 'そのほか', name: it?.name ?? d.path, change: '変わった' as ChangedItem['change'], diffs: [] };
    // 1 件まるごと片方にしかないとき（違いの場所が、その 1 件そのもの）
    if (it && it.rest === '') cur.change = d.a === undefined ? '後だけ' : d.b === undefined ? '前だけ' : '変わった';
    cur.diffs.push(d);
    byItem.set(key, cur);
  }
  return {
    before: { site: siteName(a), at: a.exportedAt },
    after: { site: siteName(b), at: b.exportedAt },
    swapped,
    otherSite,
    items: [...byItem.values()],
    runOnly,
  };
}

// 表に出す値（長いものは切る）
export const shownValue = (v: Json | undefined, max = 160) => {
  if (v === undefined) return '（なし）';
  const s = JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
