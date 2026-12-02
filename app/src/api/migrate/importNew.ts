// 環境の移行：読み出した旧環境の中身を、新 Metabase に登録する（Python の import と同じ 9 段階）。
// 作ったものは ID の対応表（IdMap）に入れる。対応表にあるものは作らずに飛ばすので、
// 途中で止めたり失敗したりしても、同じ対応表でやり直せば、重複して作らない。

import type { ExportBundle } from '../../core/migrate/bundle';
import { IdMap, cardDb, cardOrder, isInt, isObj, remap, remapResultMetadata, remapTracked, stripBrokenLinks } from '../../core/migrate/idmap';
import {
  adminGroupIds,
  collectionGraphBody,
  dashboardMovable,
  dataGraphGroups,
  groupKind,
  matchMetadata,
  metadataUpdates,
  movableCardIds,
  movableUser,
  newTablesOf,
  type DbMap,
  type MetadataMatch,
} from '../../core/migrate/importSteps';
import type { Json, JsonObject } from '../../core/types';
import { MetabaseError, type Metabase } from '../metabase';
import { asList } from './exportOld';

export interface ImportState {
  ids: IdMap;
  dashboardsDone: Set<number>; // 中身（カード・タブ・フィルター）まで登録したダッシュボード（旧 ID）
}

export interface ImportOptions {
  dbMap: DbMap;
  skipMetadata: boolean;
  skipUsers: boolean;
  onLog: (line: string) => void;
  onStage?: (stage: number, label: string) => void;
  onChange?: () => void; // 対応表や済んだダッシュボードが増えたとき（記録を最新にするため）
  signal?: AbortSignal;
}

export interface ImportResult {
  warnings: string[]; // 重複を除いて並べたもの（Python の import_warnings.json と同じ）
  metadata: MetadataMatch[];
}

export const STAGES = [
  'データベースの対応づけとメタデータ',
  'グループとユーザー',
  '設定',
  'コレクション',
  'SQL スニペット',
  'セグメントとメトリック',
  'ダッシュボードの枠',
  '質問・モデル',
  'ダッシュボードの中身と権限',
];

// セグメント・メトリックの付加項目（作ったあとに PUT で付ける）
const LEGACY_EXTRA_KEYS = ['caveats', 'points_of_interest', 'how_is_this_calculated', 'show_in_getting_started'];

const short = (e: unknown, n = 200) => (e instanceof Error ? e.message : String(e)).slice(0, n);
const arr = (v: Json | undefined): JsonObject[] => (Array.isArray(v) ? v.filter(isObj) : []);

export async function importNew(mb: Metabase, b: ExportBundle, st: ImportState, o: ImportOptions): Promise<ImportResult> {
  const ids = st.ids;
  ids.warnings = [];
  ids.missing = [];
  ids.onChange = o.onChange ?? null;
  const log = o.onLog;
  const check = () => {
    if (o.signal?.aborted) throw new MetabaseError('途中で止めました', 0);
  };
  // Python で RuntimeError を受け止めて注意にしているところ。止めたとき・ログインが切れたときは、続けずに止める
  const soft = (e: unknown): string => {
    if (o.signal?.aborted || !(e instanceof MetabaseError) || e.status === 0 || e.status === 401) throw e;
    return short(e);
  };
  const stage = (i: number) => {
    check();
    o.onStage?.(i, STAGES[i - 1]!);
    log(`[${i}/9] ${STAGES[i - 1]}`);
  };

  const props = await mb.get<{ version?: { tag?: string } }>('/api/session/properties');
  log(`新環境に接続しました（Metabase ${props.version?.tag ?? '不明'}）`);
  log(`移行元の書き出し: ${b.meta.source_url}（${b.meta.exported_at}）`);

  // 1. データベースの対応づけとメタデータ ------------------------------------------
  stage(1);
  const metadata: MetadataMatch[] = [];
  const newMds = new Map<number, JsonObject>();
  for (const [oldDb, newDb] of o.dbMap) {
    check();
    ids.set('database', oldDb, newDb);
    const oldMd = b.metadata[String(oldDb)];
    if (!oldMd) throw new MetabaseError(`旧DB ${oldDb} のメタデータがありません。旧環境の読み出しをやり直してください`, 0);
    const newMd = await mb.get<JsonObject>(`/api/database/${newDb}/metadata?include_hidden=true`);
    newMds.set(newDb, newMd);
    const m = matchMetadata(oldDb, newDb, oldMd, newMd, ids);
    metadata.push(m);
    log(`  DB ${oldDb} → ${newDb}: テーブル ${m.matchedTables}/${m.tables} 件、見つからないフィールド ${m.missingFields.length} 件`);
    for (const x of m.missingTables) log(`    [注意] 新DBにテーブルがありません: ${x}`);
    for (const x of m.missingFields) log(`    [注意] 新DBに列がありません: ${x}`);
    if (o.skipMetadata) continue;
    let nT = 0;
    let nF = 0;
    for (const u of metadataUpdates(oldMd, newMd, ids)) {
      check();
      try {
        await mb.put(`/api/${u.kind}/${u.id}`, u.body);
        if (u.kind === 'table') nT++;
        else nF++;
      } catch (e) {
        ids.warnings.push(`${u.kind === 'table' ? 'テーブル' : '列'} ${u.label} のメタデータを更新できませんでした: ${soft(e)}`);
      }
    }
    log(`  テーブルのメタデータを ${nT} 件、フィールドのメタデータを ${nF} 件 更新しました`);
  }

  // 2. グループとユーザー --------------------------------------------------------
  stage(2);
  if (o.skipUsers) log('  ユーザーとグループを移さない設定なので、移しません');
  else {
    const newGroups = asList(await mb.get<unknown>('/api/permissions/group'));
    const byMagic = new Map<string, number>();
    for (const g of newGroups) {
      const k = groupKind(g, newGroups);
      if (k) byMagic.set(k, g['id'] as number);
    }
    const byName = new Map(newGroups.map((g) => [g['name'], g['id'] as number]));
    let created = 0;
    for (const g of b.groups) {
      check();
      const gid = g['id'] as number;
      if (ids.has('group', gid)) continue;
      const kind = groupKind(g, b.groups);
      if (kind) {
        if (byMagic.has(kind)) ids.set('group', gid, byMagic.get(kind)!);
        continue;
      }
      if (byName.has(g['name'])) {
        ids.set('group', gid, byName.get(g['name'])!);
        continue;
      }
      const ng = await mb.post<JsonObject>('/api/permissions/group', { name: g['name'] });
      ids.set('group', gid, ng['id'] as number);
      created++;
    }
    log(`  グループ: ${created} 件を作成しました（既にあるものは名前で対応づけ）`);

    const newUsers = new Map(asList(await mb.get<unknown>('/api/user')).map((u) => [String(u['email']).toLowerCase(), u]));
    created = 0;
    let added = 0;
    for (const u of b.users) {
      check();
      const uid = u['id'] as number;
      if (ids.has('user', uid) || !movableUser(u)) continue;
      const email = String(u['email']).toLowerCase();
      const memberships = (Array.isArray(u['group_ids']) ? u['group_ids'] : [])
        .filter((gid): gid is number => isInt(gid) && ids.m.group.has(gid))
        .map((gid) => ({ id: ids.m.group.get(gid)! }));
      const nu = newUsers.get(email);
      if (nu) {
        // 新環境に既にいるユーザー（最初の管理者など）は、足りないグループ所属だけを足す
        const have = new Set(Array.isArray(nu['group_ids']) ? nu['group_ids'] : []);
        for (const m of memberships) {
          if (have.has(m.id)) continue;
          try {
            await mb.post('/api/permissions/membership', { group_id: m.id, user_id: nu['id'] });
            added++;
          } catch (e) {
            ids.warnings.push(`ユーザー ${String(u['email'])} をグループ ${m.id} に追加できませんでした: ${soft(e)}`);
          }
        }
        ids.set('user', uid, nu['id'] as number);
        continue;
      }
      const created1 = await mb.post<JsonObject>('/api/user', {
        first_name: u['first_name'] ?? null,
        last_name: u['last_name'] ?? null,
        email: u['email'],
        user_group_memberships: memberships,
      });
      ids.set('user', uid, created1['id'] as number);
      created++;
    }
    log(`  ユーザー: ${created} 件を作成しました（パスワードは移りません。手順書の 7 章で設定します）`);
    if (added) log(`  既にいたユーザーのグループ所属: ${added} 件を足しました`);
  }

  // 3. 設定 ----------------------------------------------------------------------
  stage(3);
  const done: string[] = [];
  for (const [k, v] of Object.entries(b.settings)) {
    check();
    try {
      await mb.put(`/api/setting/${k}`, { value: v });
      done.push(k);
    } catch (e) {
      ids.warnings.push(`設定 ${k} を反映できませんでした（管理画面で確認してください）: ${soft(e)}`);
    }
  }
  log(`  設定: ${done.length}/${Object.keys(b.settings).length} 件を反映しました（${done.join(', ') || 'なし'}）`);

  // 4. コレクション（親が先になるよう、深さの順に） -----------------------------------
  stage(4);
  const depth = (c: JsonObject) => (String(c['location'] || '/').match(/\//g) ?? []).length;
  const cols = [...b.collections].sort((a, c) => depth(a) - depth(c)); // 安定な並べ替え（Python の sort と同じ）
  let created = 0;
  for (const c of cols) {
    check();
    if (ids.has('collection', c['id'] as number)) continue;
    const loc = String(c['location'] || '/')
      .split('/')
      .filter(Boolean);
    const parent = loc.length > 0 ? ids.get('collection', parseInt(loc[loc.length - 1]!, 10), `コレクション「${String(c['name'])}」`) : null;
    const nc = await mb.post<JsonObject>('/api/collection', { name: c['name'], description: c['description'] ?? null, parent_id: parent });
    ids.set('collection', c['id'] as number, nc['id'] as number);
    created++;
  }
  log(`  コレクション: ${created} 件を作成しました`);

  // 5. SQL スニペット ---------------------------------------------------------------
  stage(5);
  const existing = new Map(asList(await mb.get<unknown>('/api/native-query-snippet')).map((s) => [s['name'], s['id'] as number]));
  created = 0;
  for (const s of b.snippets) {
    check();
    const sid = s['id'] as number;
    if (ids.has('snippet', sid)) continue;
    if (existing.has(s['name'])) {
      ids.set('snippet', sid, existing.get(s['name'])!);
      continue;
    }
    const ns = await mb.post<JsonObject>('/api/native-query-snippet', {
      name: s['name'],
      content: s['content'],
      description: s['description'] ?? null,
    });
    ids.set('snippet', sid, ns['id'] as number);
    created++;
  }
  log(`  SQL スニペット: ${created} 件を作成しました`);

  // 6. セグメントとメトリック（v0.48 の、テーブルに付くもの） ----------------------------
  stage(6);
  for (const [kind, label, items] of [
    ['segment', 'セグメント', b.segments],
    ['metric', 'メトリック', b.metrics],
  ] as const) {
    created = 0;
    for (const x of items) {
      check();
      const xid = x['id'] as number;
      if (ids.has(kind, xid)) continue;
      const where = `${label}「${String(x['name'])}」`;
      const [table, miss] = remapTracked({ table_id: x['table_id'] ?? null }, ids, where);
      const [definition, miss2] = remapTracked(x['definition'] || {}, ids, where);
      if (miss.length || miss2.length) {
        const msg = `${where}: 新環境に対応するテーブル・列がないため作成しませんでした（${[...new Set([...miss, ...miss2])].sort().join(', ')}）`;
        ids.warnings.push(msg);
        log(`    [対象外] ${msg}`);
        continue;
      }
      let nx: JsonObject;
      try {
        nx = await mb.post<JsonObject>(`/api/${kind}`, {
          name: x['name'],
          description: x['description'] ?? null,
          table_id: (table as JsonObject)['table_id'],
          definition,
        });
      } catch (e) {
        const m = short(e, 1000);
        soft(e);
        ids.warnings.push(`${where}: 作成に失敗しました: ${m}`);
        log(`    [失敗] ${where}: ${m}`);
        continue;
      }
      ids.set(kind, xid, nx['id'] as number);
      created++;
      // 作るとき（POST）には、注意書きなどの付加項目は保存されない（v0.48.5 で確認）。作ったあとに PUT で付ける
      const extra: JsonObject = {};
      for (const k of LEGACY_EXTRA_KEYS) if (x[k] !== undefined && x[k] !== null && x[k] !== false) extra[k] = x[k]!;
      if (Object.keys(extra).length > 0) {
        try {
          await mb.put(`/api/${kind}/${String(nx['id'])}`, { ...extra, revision_message: '移行で付加項目を設定' });
        } catch (e) {
          ids.warnings.push(`${where}: 注意書きなどの付加項目を設定できませんでした: ${soft(e)}`);
        }
      }
    }
    log(`  ${label}: ${created} 件を作成しました`);
  }

  const colId = (old: Json | undefined, where: string) => (old === null || old === undefined ? null : ids.get('collection', old as number, where));
  const movable = movableCardIds(b, o.dbMap);

  // 7. ダッシュボードの枠 -------------------------------------------------------------
  stage(7);
  created = 0;
  for (const d of b.dashboards) {
    check();
    const did = d['id'] as number;
    if (ids.has('dashboard', did)) continue;
    const where = `ダッシュボード「${String(d['name'])}」`;
    if (!dashboardMovable(d, movable)) {
      ids.warnings.push(`${where}: 移せる質問が 1 つもないので、ダッシュボードごと移していません`);
      continue;
    }
    const nd = await mb.post<JsonObject>('/api/dashboard', {
      name: d['name'],
      description: d['description'] ?? null,
      collection_id: colId(d['collection_id'], where),
      collection_position: d['collection_position'] ?? null,
    });
    ids.set('dashboard', did, nd['id'] as number);
    created++;
  }
  log(`  ダッシュボード（枠だけ）: ${created} 件を作成しました`);

  // 8. 質問・モデル（元にしているカードが先） ----------------------------------------------
  stage(8);
  const byId = new Map(b.cards.map((c) => [c['id'] as number, c]));
  created = 0;
  for (const cid of cardOrder(b.cards, movable)) {
    check();
    if (ids.has('card', cid)) continue;
    const c = byId.get(cid)!;
    const where = `カード ${cid}「${String(c['name'])}」`;
    // v0.48 以前はモデルに type がなく dataset: true で表す
    const cardType = (c['type'] as string | undefined) || (c['dataset'] ? 'model' : 'question');
    const [dq, miss] = remapTracked(c['dataset_query'], ids, where);
    const [params, miss2] = remapTracked(c['parameters'] || [], ids, where);
    if (miss.length || miss2.length) {
      // 対応する列・テーブル・質問が新環境にないまま作ると、別のものを指したり壊れたりするので作らない
      const msg = `${where}: 新環境に対応するものがないため作成しませんでした（${[...new Set([...miss, ...miss2])].sort().join(', ')}）`;
      ids.warnings.push(msg);
      log(`    [対象外] ${msg}`);
      continue;
    }
    const body: JsonObject = {
      name: c['name']!,
      description: c['description'] ?? null,
      type: cardType,
      display: c['display']!,
      dataset_query: dq,
      visualization_settings: stripBrokenLinks(remap(c['visualization_settings'] || {}, ids, where)),
      collection_id: colId(c['collection_id'], where),
      collection_position: c['collection_position'] ?? null,
      parameters: params,
      parameter_mappings: remap(c['parameter_mappings'] || [], ids, where),
    };
    const dashId = c['dashboard_id'];
    if (dashId && ids.has('dashboard', dashId as number)) body['dashboard_id'] = ids.m.dashboard.get(dashId as number)!;
    if (cardType === 'model') body['dataset'] = true; // v0.48 はモデルを dataset: true で表す（type は v0.49 以降）
    if (cardType === 'model' && Array.isArray(c['result_metadata']) && c['result_metadata'].length > 0)
      body['result_metadata'] = remapResultMetadata(c['result_metadata'], ids, where);
    if (c['cache_ttl']) body['cache_ttl'] = c['cache_ttl'];
    let nc: JsonObject;
    try {
      nc = await mb.post<JsonObject>('/api/card', body);
    } catch (e) {
      const m = short(e, 1000);
      soft(e);
      ids.warnings.push(`${where}: 作成に失敗しました: ${m}`);
      log(`    [失敗] ${where}: ${m}`);
      continue;
    }
    ids.set('card', cid, nc['id'] as number);
    created++;
  }
  log(`  質問・モデル: ${created} 件を作成しました`);
  const skippedByDb = new Map<string, JsonObject[]>();
  for (const c of b.cards) {
    if (movable.has(c['id'] as number)) continue;
    const k = String(cardDb(c));
    skippedByDb.set(k, [...(skippedByDb.get(k) ?? []), c]);
  }
  for (const [db, cs] of skippedByDb) {
    const names = cs
      .slice(0, 5)
      .map((c) => `「${String(c['name'])}」`)
      .join('、');
    ids.warnings.push(`DB ${db} はデータソースの対応にないため、その DB を使う質問 ${cs.length} 件は移していません（${names}${cs.length > 5 ? ' ほか' : ''}）`);
  }

  // 9. ダッシュボードの中身と権限 --------------------------------------------------------
  stage(9);
  let n = 0;
  for (const d of b.dashboards) {
    check();
    const did = d['id'] as number;
    if (st.dashboardsDone.has(did) || !ids.has('dashboard', did)) continue;
    const where = `ダッシュボード「${String(d['name'])}」`;
    const newId = ids.m.dashboard.get(did)!;
    const tabMap = new Map<Json, number>();
    const tabs: JsonObject[] = [];
    arr(d['tabs']).forEach((t, i) => {
      tabMap.set(t['id']!, -(i + 1));
      tabs.push({ id: -(i + 1), name: t['name']! });
    });
    const dashcards: JsonObject[] = [];
    arr(d['dashcards']).forEach((dc, i) => {
      const cardId = dc['card_id'] ?? null;
      if (cardId !== null && !ids.has('card', cardId as number)) {
        ids.warnings.push(`${where}: 質問 ${String(cardId)} が移っていないので、ダッシュボードから外しました`);
        return;
      }
      if (dc['action_id']) {
        ids.warnings.push(`${where}: アクションのボタンは移せません。手で作り直してください`);
        return;
      }
      const mappings: Json[] = [];
      for (const pm of arr(dc['parameter_mappings'])) {
        const [npm, miss] = remapTracked(pm, ids, where);
        if (miss.length) {
          ids.warnings.push(`${where}: フィルター ${String(pm['parameter_id'] ?? 'None')} のつながり先が新環境にないので外しました`);
          continue;
        }
        mappings.push(npm);
      }
      const series: JsonObject[] = [];
      for (const sr of arr(dc['series'])) {
        if (ids.has('card', sr['id'] as number)) series.push({ id: ids.m.card.get(sr['id'] as number)! });
        else ids.warnings.push(`${where}: 重ねて表示する質問 ${String(sr['id'])} が移っていないので外しました`);
      }
      const item: JsonObject = {
        id: -(i + 1),
        card_id: cardId === null ? null : ids.m.card.get(cardId as number)!,
        row: dc['row']!,
        col: dc['col']!,
        size_x: dc['size_x']!,
        size_y: dc['size_y']!,
        visualization_settings: stripBrokenLinks(remap(dc['visualization_settings'] || {}, ids, where)),
        parameter_mappings: mappings,
        series,
      };
      if (Array.isArray(dc['inline_parameters']) ? dc['inline_parameters'].length > 0 : !!dc['inline_parameters'])
        item['inline_parameters'] = dc['inline_parameters']!;
      if (dc['dashboard_tab_id'] !== null && dc['dashboard_tab_id'] !== undefined) item['dashboard_tab_id'] = tabMap.get(dc['dashboard_tab_id']) ?? null;
      dashcards.push(item);
    });
    const params: Json[] = [];
    for (const prm of arr(d['parameters'])) {
      const [mapped, miss] = remapTracked(prm, ids, where);
      let nprm = mapped;
      if (miss.length) {
        // 選択肢の元にしていた質問などが移っていない：選択肢の設定だけ外してフィルターは残す
        const rest = Object.fromEntries(Object.entries(prm).filter(([k]) => k !== 'values_source_type' && k !== 'values_source_config'));
        nprm = remap(rest, ids, where);
        ids.warnings.push(`${where}: フィルター「${String(prm['name'] ?? 'None')}」の選択肢の元が新環境にないので、選択肢の設定を外しました`);
      }
      params.push(nprm);
    }
    const body: JsonObject = { parameters: params, dashcards, tabs };
    for (const k of ['width', 'auto_apply_filters']) if (d[k] !== null && d[k] !== undefined) body[k] = d[k]!;
    try {
      await mb.put(`/api/dashboard/${newId}`, body);
    } catch (e) {
      const m = short(e, 1000);
      soft(e);
      ids.warnings.push(`${where}: 中身の登録に失敗しました: ${m}`);
      log(`    [失敗] ${where}: ${m}`);
      continue;
    }
    st.dashboardsDone.add(did);
    o.onChange?.();
    n++;
  }
  log(`  ダッシュボードの中身（カード・タブ・フィルター）: ${n} 件を登録しました`);

  if (o.skipUsers) log('  ユーザーとグループを移さない設定なので、権限は移しません');
  else await importPermissions(mb, b, ids, newMds, log, check);

  return { warnings: [...new Set(ids.warnings)].sort(), metadata };
}

async function importPermissions(
  mb: Metabase,
  b: ExportBundle,
  ids: IdMap,
  newMds: Map<number, JsonObject>,
  log: (s: string) => void,
  check: () => void,
) {
  const hasColl = !!b.collection_graph && Object.keys(b.collection_graph).length > 0;
  const hasData = !!b.permissions_graph && Object.keys(b.permissions_graph).length > 0;
  if (!hasColl && !hasData) return;
  check();
  // 新環境の管理者グループ（コレクションとデータの権限で同じものを使う）
  const newAdmin = adminGroupIds(asList(await mb.get<unknown>('/api/permissions/group')));
  // コレクションの権限
  if (b.collection_graph && hasColl) {
    check();
    const cur = await mb.get<JsonObject>('/api/collection/graph');
    const body = collectionGraphBody(b.collection_graph, cur['revision'] ?? null, ids, newAdmin);
    if (body) await mb.put('/api/collection/graph', body);
    log(`  コレクションの権限: ${body ? Object.keys(body['groups'] as JsonObject).length : 0} グループ分を反映しました`);
  }
  // データの権限（移した DB の分だけ）
  if (b.permissions_graph && hasData) {
    check();
    const cur = await mb.get<JsonObject>('/api/permissions/graph');
    // テーブル単位の権限では、書いていないテーブルが「なし」にならないので、新DBの全テーブルを並べる
    const newTables = new Map<string, number[]>();
    for (const newDb of new Set(ids.m.database.values())) {
      const md = newMds.get(newDb) ?? (await mb.get<JsonObject>(`/api/database/${newDb}/metadata?include_hidden=true`));
      newTablesOf(newDb, md, newTables);
    }
    const r = dataGraphGroups(b.permissions_graph, cur, ids, newTables, newAdmin);
    if ('formatMismatch' in r) {
      const msg =
        'データの権限: 旧環境と新環境で権限の形式が違う（版が違う）ので、データの権限は移していません。管理 → 権限 で設定してください';
      ids.warnings.push(msg);
      log(`  ${msg}`);
      return;
    }
    const n = Object.keys(r.groups).length;
    if (n) await mb.put('/api/permissions/graph', { revision: cur['revision'] ?? null, groups: r.groups });
    log(`  データの権限: ${n} グループ分を反映しました`);
  }
}
