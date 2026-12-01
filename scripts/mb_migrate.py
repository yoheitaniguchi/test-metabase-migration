#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Metabase（OSS 版）のコンテンツを、REST API だけを使って旧環境から新環境へ移すスクリプト。

  export : 旧環境から設定・コレクション・質問・ダッシュボードなどを JSON に書き出す
  import : 書き出した JSON を新環境に登録する（ID の付け替えも行う）
  verify : 新環境に移った件数と、質問が実行できるかを確かめる

- 旧・新とも Metabase v0.48.5 で動作を確かめています（データソースは PostgreSQL 15）
- Python 3.8 以上の標準ライブラリだけで動きます（pip install は不要です）
- 接続先とログインに使う管理者のメールアドレス・パスワードは、環境変数で渡します
    OLD_MB_URL / OLD_MB_USER / OLD_MB_PASSWORD  … 旧環境（export で使う）
    NEW_MB_URL / NEW_MB_USER / NEW_MB_PASSWORD  … 新環境（import と verify で使う）
  v0.48 には API キーの機能がないので、ログインしてセッションを作ります。終わるとログアウトします
  （API キーがある v0.49 以降では、OLD_MB_API_KEY / NEW_MB_API_KEY でも動きます）
- 詳しい使い方は docs/metabase-migration-runbook.md を見てください
"""

import argparse
import http.client
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

# 移す設定の一覧（値が既定値〔null〕のものは移しません）。
# site-url（サイトの URL）は新旧で変わるので、わざと含めていません。
SETTING_KEYS = [
    "site-name",
    "site-locale",
    "report-timezone",
    "start-of-week",
    "custom-formatting",
    "humanization-strategy",
    "enable-nested-queries",
    "enable-xrays",
    "enable-public-sharing",
    "custom-geojson",
    "breakout-bins-num",
    "breakout-bin-width",
    "aggregated-query-row-limit",
    "unaggregated-query-row-limit",
    "csv-field-separator",
    "admin-email",
]

# テーブルとフィールドのメタデータ（管理 > テーブルのメタデータ）で移す項目
TABLE_KEYS = ["display_name", "description", "visibility_type", "entity_type", "caveats", "points_of_interest"]
FIELD_KEYS = [
    "display_name", "description", "semantic_type", "visibility_type",
    "has_field_values", "settings", "coercion_strategy", "fk_target_field_id",
    "caveats", "points_of_interest",
]


# ---------------------------------------------------------------------------
# API の呼び出し
# ---------------------------------------------------------------------------
_SESSIONS = []  # 終わるときにログアウトするセッション


class Metabase:
    def __init__(self, url, api_key, label, user=None, password=None):
        if not url or not (api_key or (user and password)):
            sys.exit(f"[エラー] {label} の URL か、ログインに使うメールアドレス・パスワードが設定されていません"
                     "（環境変数を確認してください）")
        self.url = url.rstrip("/")
        self.label = label
        self.headers = {"x-api-key": api_key} if api_key else {}
        if not api_key:
            # v0.48 には API キーがないので、管理者のメールアドレスとパスワードでログインしてセッションを作る
            res = self.call("POST", "/api/session", {"username": user, "password": password})
            self.headers = {"X-Metabase-Session": res["id"]}
            _SESSIONS.append(self)

    def logout(self):
        try:
            self.call("DELETE", "/api/session", retry=1)
        except RuntimeError:
            pass  # ログアウトできなくても、セッションは期限が来れば消える

    def call(self, method, path, body=None, retry=None):
        # 作成の POST は、サーバー側で成功したあとに通信が切れると二重に作られるので、やり直さない
        if retry is None:
            retry = 3 if method in ("GET", "PUT") else 1
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.url + path, data=data, method=method)
        for k, v in self.headers.items():
            req.add_header(k, v)
        req.add_header("Content-Type", "application/json")
        for attempt in range(1, retry + 1):
            try:
                with urllib.request.urlopen(req, timeout=300) as res:
                    raw = res.read().decode("utf-8")
                    return json.loads(raw) if raw else None
            except urllib.error.HTTPError as e:
                detail = e.read().decode("utf-8", "replace")[:500]
                if e.code >= 500 and attempt < retry:
                    time.sleep(2 * attempt)
                    continue
                raise RuntimeError(f"{self.label} {method} {path} が失敗しました（HTTP {e.code}）: {detail}")
            except (OSError, http.client.HTTPException) as e:
                # 接続できない・読み取りのタイムアウト・通信が途中で切れた、など
                if attempt < retry:
                    time.sleep(2 * attempt)
                    continue
                reason = getattr(e, "reason", None) or e
                raise RuntimeError(f"{self.label} {method} {path} で通信に失敗しました: {reason}")

    def get(self, path):
        return self.call("GET", path)

    def post(self, path, body):
        return self.call("POST", path, body)

    def put(self, path, body):
        return self.call("PUT", path, body)


def old_mb():
    e = os.environ.get
    return Metabase(e("OLD_MB_URL"), e("OLD_MB_API_KEY"), "旧環境", e("OLD_MB_USER"), e("OLD_MB_PASSWORD"))


def new_mb():
    e = os.environ.get
    return Metabase(e("NEW_MB_URL"), e("NEW_MB_API_KEY"), "新環境", e("NEW_MB_USER"), e("NEW_MB_PASSWORD"))


def save(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)


def load(path, default=None):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def log(msg):
    print(msg, flush=True)


def as_list(res):
    """一覧系 API は、版によって配列か {"data": [...]} で返るので、配列にそろえる"""
    if isinstance(res, dict) and "data" in res:
        return res["data"]
    return res or []


# ---------------------------------------------------------------------------
# export
# ---------------------------------------------------------------------------
def cmd_export(args):
    mb = old_mb()
    out = args.out
    os.makedirs(out, exist_ok=True)
    try:
        os.chmod(out, 0o700)  # メールアドレスなどを含むので、本人だけが読めるようにする
    except OSError:
        pass

    props = mb.get("/api/session/properties")
    version = (props.get("version") or {}).get("tag")
    log(f"旧環境に接続しました（Metabase {version}）")

    meta = {"exported_at": datetime.now(timezone.utc).isoformat(), "source_url": mb.url, "version": version}
    save(os.path.join(out, "meta.json"), meta)

    # 設定
    settings = {s["key"]: s.get("value") for s in mb.get("/api/setting")}
    picked = {k: settings[k] for k in SETTING_KEYS if settings.get(k) is not None}
    # 地図（GeoJSON）は、自分で足したものだけを移す（組み込みの地図は新環境にもある）
    if isinstance(picked.get("custom-geojson"), dict):
        custom = {k: v for k, v in picked["custom-geojson"].items() if not (v or {}).get("builtin")}
        if custom:
            picked["custom-geojson"] = custom
        else:
            picked.pop("custom-geojson")
    save(os.path.join(out, "settings.json"), picked)
    log(f"  設定: {len(picked)} 件")

    # データベースとメタデータ（テーブル・フィールド）
    dbs = [d for d in as_list(mb.get("/api/database")) if not d.get("is_audit")]
    save(os.path.join(out, "databases.json"), [{"id": d["id"], "name": d["name"], "engine": d["engine"]} for d in dbs])
    for d in dbs:
        md = mb.get(f"/api/database/{d['id']}/metadata?include_hidden=true")
        save(os.path.join(out, f"metadata_db{d['id']}.json"), md)
    log(f"  データベース: {len(dbs)} 件（{', '.join(str(d['id']) + ':' + d['name'] for d in dbs)}）")

    # グループとユーザー
    groups = mb.get("/api/permissions/group")
    save(os.path.join(out, "groups.json"), groups)
    users = as_list(mb.get("/api/user"))
    save(os.path.join(out, "users.json"), users)
    log(f"  グループ: {len(groups)} 件 / ユーザー: {len(users)} 件")

    # コレクション（個人用コレクションとその下のサブコレクション、ゴミ箱は除く）
    all_cols = [c for c in mb.get("/api/collection") if isinstance(c.get("id"), int)]
    all_cols.sort(key=lambda c: (c.get("location") or "/").count("/"))
    cols, kept = [], set()
    for c in all_cols:
        if c.get("personal_owner_id") or c.get("is_personal") or c.get("archived") or c.get("type") == "trash":
            continue
        if c.get("namespace"):
            continue
        ancestors = [int(x) for x in (c.get("location") or "/").split("/") if x]
        if any(a not in kept for a in ancestors):
            continue  # 親が対象外（個人用・ゴミ箱など）なら、その下も対象外
        kept.add(c["id"])
        cols.append(c)
    save(os.path.join(out, "collections.json"), cols)
    log(f"  コレクション: {len(cols)} 件")

    # スニペット
    snippets = [s for s in mb.get("/api/native-query-snippet") if not s.get("archived")]
    save(os.path.join(out, "snippets.json"), snippets)
    log(f"  SQL スニペット: {len(snippets)} 件")

    # セグメントとメトリック（v0.48 ではテーブルに付く。v0.50 以降の版では /api/metric がない）
    table_ids = set()
    for d in dbs:
        md = load(os.path.join(out, f"metadata_db{d['id']}.json"))
        table_ids.update(t["id"] for t in md["tables"])
    for kind in ("segment", "metric"):
        try:
            items = as_list(mb.get(f"/api/{kind}"))
        except RuntimeError:
            items = []
        items = [x for x in items if not x.get("archived") and x.get("table_id") in table_ids]
        save(os.path.join(out, f"{kind}s.json"), items)
        log(f"  {'セグメント' if kind == 'segment' else 'メトリック（テーブルに付くもの）'}: {len(items)} 件")

    col_ids = {c["id"] for c in cols}

    def in_scope(collection_id):
        return collection_id is None or collection_id in col_ids

    # 質問・モデル（カード）
    cards, skipped = [], []
    for c in mb.get("/api/card?f=all"):
        if c.get("archived"):
            continue
        if not in_scope(c.get("collection_id")):
            skipped.append(c)
            continue
        cards.append(mb.get(f"/api/card/{c['id']}"))
    save(os.path.join(out, "cards.json"), cards)
    log(f"  質問・モデル: {len(cards)} 件（個人用コレクションなどで対象外: {len(skipped)} 件）")
    for c in skipped:
        log(f"    対象外: カード {c['id']}「{c['name']}」")

    # ダッシュボード
    dashes, dskipped = [], []
    for d in as_list(mb.get("/api/dashboard/?f=all")):
        if d.get("archived"):
            continue
        if not in_scope(d.get("collection_id")):
            dskipped.append(d)
            continue
        dashes.append(mb.get(f"/api/dashboard/{d['id']}"))
    save(os.path.join(out, "dashboards.json"), dashes)
    log(f"  ダッシュボード: {len(dashes)} 件（対象外: {len(dskipped)} 件）")
    for d in dskipped:
        log(f"    対象外: ダッシュボード {d['id']}「{d['name']}」")

    # 権限
    save(os.path.join(out, "collection_graph.json"), mb.get("/api/collection/graph"))
    save(os.path.join(out, "permissions_graph.json"), mb.get("/api/permissions/graph"))
    log("  権限（コレクション・データ）: 書き出しました")

    # 旧環境で質問を実行した結果の行数（任意）
    if args.run_queries:
        counts = {}
        for c in cards:
            counts[str(c["id"])] = run_card(mb, c["id"])
        save(os.path.join(out, "old_row_counts.json"), counts)
        log(f"  旧環境での実行結果の行数: {len(counts)} 件を記録しました")

    log(f"書き出しが終わりました → {out}")


def run_card(mb, card_id):
    try:
        res = mb.post(f"/api/card/{card_id}/query", {})
    except RuntimeError as e:
        return {"status": "error", "error": str(e)[:300]}
    status = res.get("status")
    if status != "completed":
        return {"status": status or "error", "error": str(res.get("error"))[:300]}
    return {"status": "completed", "row_count": res.get("row_count")}


# ---------------------------------------------------------------------------
# ID の付け替え
# ---------------------------------------------------------------------------
class IdMap:
    KINDS = ["database", "table", "field", "group", "user", "collection", "snippet", "segment", "metric",
             "card", "dashboard"]

    def __init__(self, path):
        self.path = path
        raw = load(path, {})
        self.m = {k: {int(a): b for a, b in raw.get(k, {}).items()} for k in self.KINDS}
        self.warnings = []
        self.missing = []

    def save(self):
        save(self.path, {k: {str(a): b for a, b in v.items()} for k, v in self.m.items()})

    def get(self, kind, old_id, where=""):
        """新しい ID を返す。見つからないときは None を返し、missing に記録する。
        （旧 ID をそのまま返すと、新環境でたまたま同じ ID の別のものを指してしまうため）"""
        if old_id in self.m[kind]:
            return self.m[kind][old_id]
        self.missing.append(f"{kind} {old_id}")
        self.warnings.append(f"{where}: {kind} {old_id} の新しい ID が見つかりません")
        return None

    def has(self, kind, old_id):
        return old_id in self.m[kind]

    def set(self, kind, old_id, new_id):
        self.m[kind][old_id] = new_id
        self.save()


def remap(obj, ids, where):
    """質問の定義や表示設定に含まれる ID を、新環境の ID に付け替える"""
    if isinstance(obj, list):
        if len(obj) >= 2 and obj[0] == "field":
            # 旧形式 ["field", 12, {...}] と新形式 ["field", {...}, 12] の両方に対応
            out = []
            for i, v in enumerate(obj):
                if i in (1, 2) and isinstance(v, int) and not isinstance(v, bool):
                    out.append(ids.get("field", v, where))
                else:
                    out.append(remap(v, ids, where))
            return out
        if len(obj) == 3 and obj[0] == "metric" and isinstance(obj[2], int):
            # v0.50 以降のメトリック（質問の一種）：["metric", {...}, カードの ID]
            return [obj[0], remap(obj[1], ids, where), ids.get("card", obj[2], where)]
        if len(obj) == 2 and obj[0] in ("segment", "metric") and isinstance(obj[1], int):
            # v0.48 のセグメントとメトリック（テーブルに付くもの）：["segment", ID]、["metric", ID]
            return [obj[0], ids.get(obj[0], obj[1], where)]
        if len(obj) >= 2 and obj[0] == "measure":
            ids.warnings.append(f"{where}: メジャーの参照は自動で移せません。手で作り直してください")
        return [remap(v, ids, where) for v in obj]

    if isinstance(obj, dict):
        link_type = obj.get("linkType")
        out = {}
        for k, v in obj.items():
            nk = k
            # 表示設定のキーに '["ref",["field",73,null]]' のような JSON 文字列が入ることがある
            if isinstance(k, str) and k.startswith('["'):
                try:
                    nk = json.dumps(remap(json.loads(k), ids, where), ensure_ascii=False, separators=(",", ":"))
                except ValueError:
                    nk = k
            is_int = isinstance(v, int) and not isinstance(v, bool)
            if k == "database" and is_int:
                out[nk] = ids.get("database", v, where)
            elif k == "source-table" and is_int:
                out[nk] = ids.get("table", v, where)
            elif k == "source-table" and isinstance(v, str) and v.startswith("card__"):
                out[nk] = "card__" + str(ids.get("card", int(v[6:]), where))
            elif k in ("source-card", "card-id", "card_id") and is_int:
                out[nk] = ids.get("card", v, where)
            elif k == "snippet-id" and is_int:
                out[nk] = ids.get("snippet", v, where)
            elif k in ("source-field", "fk-field-id", "fk_target_field_id") and is_int:
                out[nk] = ids.get("field", v, where)
            elif k == "table_id" and is_int:
                out[nk] = ids.get("table", v, where)
            elif k == "targetId" and is_int and link_type in ("question", "dashboard"):
                out[nk] = ids.get("card" if link_type == "question" else "dashboard", v, where)
            else:
                out[nk] = remap(v, ids, where)
        return out
    return obj


def strip_broken_links(obj):
    """リンク先が新環境にない「クリック時の動作」を取り除く"""
    if isinstance(obj, list):
        return [strip_broken_links(v) for v in obj]
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k == "click_behavior" and isinstance(v, dict) and "targetId" in v and v.get("targetId") is None:
                continue
            out[k] = strip_broken_links(v)
        return out
    return obj


def remap_tracked(obj, ids, where):
    """remap して、新しい ID が見つからなかったものがあったかも返す"""
    before = len(ids.missing)
    res = remap(obj, ids, where)
    return res, ids.missing[before:]


def remap_result_metadata(cols, ids, where):
    """モデルの列の情報（表示名や説明の編集）を、新環境の ID に付け替えて引き継ぐ"""
    out = []
    for col in cols or []:
        ref = col.get("field_ref")
        # 列の ID か（v0.48 では source が null のことがあるので、field_ref が同じ ID の列を指しているかでも判断する）
        is_field = col.get("source") == "fields" or (
            isinstance(ref, list) and len(ref) >= 2 and ref[0] == "field" and ref[1] == col.get("id"))
        col = remap(col, ids, where)
        if isinstance(col.get("id"), int) and is_field:
            col["id"] = ids.get("field", col["id"], where)
        out.append(col)
    return out


def card_db(card):
    dq = card.get("dataset_query") or {}
    return dq.get("database") or card.get("database_id")


def card_deps(card):
    """このカードが元にしている別のカード（モデルや保存済みの質問）の ID を集める"""
    deps = set()

    def walk(o):
        if isinstance(o, dict):
            for k, v in o.items():
                if k in ("source-card", "card-id") and isinstance(v, int):
                    deps.add(v)
                elif k == "source-table" and isinstance(v, str) and v.startswith("card__"):
                    deps.add(int(v[6:]))
                else:
                    walk(v)
        elif isinstance(o, list):
            if len(o) == 3 and o[0] == "metric" and isinstance(o[2], int):
                deps.add(o[2])
            for v in o:
                walk(v)

    def walk_links(o):
        # 表示設定の「クリックで別の質問へ移動」のリンク先も、先に作る
        if isinstance(o, dict):
            if o.get("linkType") == "question" and isinstance(o.get("targetId"), int):
                deps.add(o["targetId"])
            for v in o.values():
                walk_links(v)
        elif isinstance(o, list):
            for v in o:
                walk_links(v)

    walk(card.get("dataset_query"))
    walk_links(card.get("visualization_settings"))
    deps.discard(card["id"])
    return deps


# ---------------------------------------------------------------------------
# import
# ---------------------------------------------------------------------------
def parse_db_map(text):
    pairs = {}
    for part in (text or "").split(","):
        part = part.strip()
        if not part:
            continue
        a, b = part.split(":")
        pairs[int(a)] = int(b)
    if not pairs:
        sys.exit("[エラー] --db-map を「旧DBのID:新DBのID」の形で指定してください（例: --db-map 2:3）")
    return pairs


def field_key(table, f):
    return (table.get("schema"), table["name"], tuple(f.get("nfc_path") or []) or f["name"])


def build_metadata_maps(src_dir, mb, ids, db_map):
    for old_db, new_db in db_map.items():
        ids.set("database", old_db, new_db)
        old_md = load(os.path.join(src_dir, f"metadata_db{old_db}.json"))
        if old_md is None:
            sys.exit(f"[エラー] 旧DB {old_db} のメタデータがありません。export をやり直してください")
        new_md = mb.get(f"/api/database/{new_db}/metadata?include_hidden=true")
        new_tables = {(t.get("schema"), t["name"]): t for t in new_md["tables"]}
        new_fields = {}
        for t in new_md["tables"]:
            for f in t["fields"]:
                new_fields[field_key(t, f)] = f
        miss_t, miss_f = [], []
        for t in old_md["tables"]:
            nt = new_tables.get((t.get("schema"), t["name"]))
            if not nt:
                miss_t.append(f"{t.get('schema')}.{t['name']}")
                continue
            ids.m["table"][t["id"]] = nt["id"]
            for f in t["fields"]:
                nf = new_fields.get(field_key(t, f))
                if nf:
                    ids.m["field"][f["id"]] = nf["id"]
                else:
                    miss_f.append(f"{t['name']}.{f['name']}")
        ids.save()
        log(f"  DB {old_db} → {new_db}: テーブル {len(old_md['tables']) - len(miss_t)}/{len(old_md['tables'])} 件、"
            f"見つからないフィールド {len(miss_f)} 件")
        for x in miss_t:
            log(f"    [注意] 新DBにテーブルがありません: {x}")
        for x in miss_f:
            log(f"    [注意] 新DBに列がありません: {x}")
        yield old_md, new_md


def apply_metadata(mb, ids, old_md, new_md):
    new_tables = {t["id"]: t for t in new_md["tables"]}
    new_fields = {f["id"]: f for t in new_md["tables"] for f in t["fields"]}
    n_t = n_f = 0
    for t in old_md["tables"]:
        if not ids.has("table", t["id"]):
            continue
        nt = new_tables[ids.m["table"][t["id"]]]
        body = {k: t.get(k) for k in TABLE_KEYS
                if k in t and t.get(k) is not None and t.get(k) != nt.get(k)}
        if body:
            try:
                mb.put(f"/api/table/{nt['id']}", body)
                n_t += 1
            except RuntimeError as e:
                ids.warnings.append(f"テーブル {t['name']} のメタデータを更新できませんでした: {str(e)[:200]}")
        for f in t["fields"]:
            if not ids.has("field", f["id"]):
                continue
            nf = new_fields[ids.m["field"][f["id"]]]
            body = {}
            for k in FIELD_KEYS:
                if k not in f:
                    continue
                v = f.get(k)
                if v is None:
                    continue  # 既定値（null）は送らない（版によっては null を受け付けない）
                if k == "fk_target_field_id":
                    if not ids.has("field", v):
                        ids.warnings.append(f"列 {t['name']}.{f['name']}: 外部キーの参照先の列が新DBにないので、"
                                            "外部キーの設定は移していません")
                        continue
                    v = ids.m["field"][v]
                if v != nf.get(k):
                    body[k] = v
            if body:
                try:
                    mb.put(f"/api/field/{nf['id']}", body)
                    n_f += 1
                except RuntimeError as e:
                    ids.warnings.append(f"列 {t['name']}.{f['name']} のメタデータを更新できませんでした: {str(e)[:200]}")
    log(f"  テーブルのメタデータを {n_t} 件、フィールドのメタデータを {n_f} 件 更新しました")


def import_groups_users(src, mb, ids):
    old_groups = load(os.path.join(src, "groups.json"), [])
    new_groups = mb.get("/api/permissions/group")
    by_magic = {g.get("magic_group_type"): g["id"] for g in new_groups if g.get("magic_group_type")}
    by_name = {g["name"]: g["id"] for g in new_groups}
    created = 0
    for g in old_groups:
        if ids.has("group", g["id"]):
            continue
        if g.get("magic_group_type"):
            if g["magic_group_type"] in by_magic:
                ids.set("group", g["id"], by_magic[g["magic_group_type"]])
            continue
        if g["name"] in by_name:
            ids.set("group", g["id"], by_name[g["name"]])
            continue
        ng = mb.post("/api/permissions/group", {"name": g["name"]})
        ids.set("group", g["id"], ng["id"])
        created += 1
    log(f"  グループ: {created} 件を作成しました（既にあるものは名前で対応づけ）")

    old_users = load(os.path.join(src, "users.json"), [])
    new_users = {u["email"].lower(): u for u in as_list(mb.get("/api/user"))}
    created = added = 0
    for u in old_users:
        if ids.has("user", u["id"]):
            continue
        email = (u.get("email") or "").lower()
        if not email or email.endswith("@metabase.com"):
            continue  # Metabase の内部ユーザーは対象外
        memberships = [{"id": ids.m["group"][gid]} for gid in (u.get("group_ids") or []) if gid in ids.m["group"]]
        if email in new_users:
            # 新環境に既にいるユーザー（最初の管理者など）は、足りないグループ所属だけを足す
            nu = new_users[email]
            have = set(nu.get("group_ids") or [])
            for m in memberships:
                if m["id"] not in have:
                    try:
                        mb.post("/api/permissions/membership", {"group_id": m["id"], "user_id": nu["id"]})
                        added += 1
                    except RuntimeError as e:
                        ids.warnings.append(f"ユーザー {u['email']} をグループ {m['id']} に追加できませんでした: {str(e)[:200]}")
            ids.set("user", u["id"], nu["id"])
            continue
        body = {"first_name": u.get("first_name"), "last_name": u.get("last_name"), "email": u["email"],
                "user_group_memberships": memberships}
        nu = mb.post("/api/user", body)
        ids.set("user", u["id"], nu["id"])
        created += 1
    log(f"  ユーザー: {created} 件を作成しました（パスワードは移りません。手順書の 7 章で設定します）")
    if added:
        log(f"  既にいたユーザーのグループ所属: {added} 件を足しました")


def import_settings(src, mb, ids):
    settings = load(os.path.join(src, "settings.json"), {})
    done = []
    for k, v in settings.items():
        try:
            mb.put(f"/api/setting/{k}", {"value": v})
            done.append(k)
        except RuntimeError as e:
            ids.warnings.append(f"設定 {k} を反映できませんでした（管理画面で確認してください）: {str(e)[:200]}")
    log(f"  設定: {len(done)}/{len(settings)} 件を反映しました（{', '.join(done) or 'なし'}）")


def import_collections(src, mb, ids):
    cols = load(os.path.join(src, "collections.json"), [])
    cols.sort(key=lambda c: (c.get("location") or "/").count("/"))
    created = 0
    for c in cols:
        if ids.has("collection", c["id"]):
            continue
        parent = None
        loc = [x for x in (c.get("location") or "/").split("/") if x]
        if loc:
            parent = ids.get("collection", int(loc[-1]), f"コレクション「{c['name']}」")
        body = {"name": c["name"], "description": c.get("description"), "parent_id": parent}
        nc = mb.post("/api/collection", body)
        ids.set("collection", c["id"], nc["id"])
        created += 1
    log(f"  コレクション: {created} 件を作成しました")


def import_snippets(src, mb, ids):
    snippets = load(os.path.join(src, "snippets.json"), [])
    existing = {s["name"]: s["id"] for s in mb.get("/api/native-query-snippet")}
    created = 0
    for s in snippets:
        if ids.has("snippet", s["id"]):
            continue
        if s["name"] in existing:
            ids.set("snippet", s["id"], existing[s["name"]])
            continue
        ns = mb.post("/api/native-query-snippet",
                     {"name": s["name"], "content": s["content"], "description": s.get("description")})
        ids.set("snippet", s["id"], ns["id"])
        created += 1
    log(f"  SQL スニペット: {created} 件を作成しました")


def import_segments_metrics(src, mb, ids):
    """セグメントとメトリック（v0.48 の、テーブルに付くもの）を、テーブルと列の ID を付け替えて作る"""
    for kind, label in (("segment", "セグメント"), ("metric", "メトリック")):
        items = load(os.path.join(src, f"{kind}s.json"), [])
        created = 0
        for x in items:
            if ids.has(kind, x["id"]):
                continue
            where = f"{label}「{x['name']}」"
            table, miss = remap_tracked({"table_id": x["table_id"]}, ids, where)
            definition, miss2 = remap_tracked(x.get("definition") or {}, ids, where)
            if miss or miss2:
                msg = f"{where}: 新環境に対応するテーブル・列がないため作成しませんでした（{', '.join(sorted(set(miss + miss2)))}）"
                ids.warnings.append(msg)
                log(f"    [対象外] {msg}")
                continue
            body = {"name": x["name"], "description": x.get("description"),
                    "table_id": table["table_id"], "definition": definition}
            for k in ("caveats", "points_of_interest", "how_is_this_calculated", "show_in_getting_started"):
                if x.get(k) is not None:
                    body[k] = x[k]
            try:
                nx = mb.post(f"/api/{kind}", body)
            except RuntimeError as e:
                ids.warnings.append(f"{where}: 作成に失敗しました: {e}")
                log(f"    [失敗] {where}: {e}")
                continue
            ids.set(kind, x["id"], nx["id"])
            created += 1
        log(f"  {label}: {created} 件を作成しました")


def col_id(ids, old, where):
    return None if old is None else ids.get("collection", old, where)


def import_dashboard_shells(src, mb, ids, db_map):
    dashes = load(os.path.join(src, "dashboards.json"), [])
    movable = {c["id"] for c in load(os.path.join(src, "cards.json"), []) if card_db(c) in db_map}
    created = 0
    for d in dashes:
        if ids.has("dashboard", d["id"]):
            continue
        where = f"ダッシュボード「{d['name']}」"
        card_ids = [dc["card_id"] for dc in d.get("dashcards") or [] if dc.get("card_id")]
        if card_ids and not any(c in movable for c in card_ids):
            ids.warnings.append(f"{where}: 移せる質問が 1 つもないので、ダッシュボードごと移していません")
            continue
        body = {"name": d["name"], "description": d.get("description"),
                "collection_id": col_id(ids, d.get("collection_id"), where),
                "collection_position": d.get("collection_position")}
        nd = mb.post("/api/dashboard", body)
        ids.set("dashboard", d["id"], nd["id"])
        created += 1
    log(f"  ダッシュボード（枠だけ）: {created} 件を作成しました")


def import_cards(src, mb, ids, db_map):
    cards = load(os.path.join(src, "cards.json"), [])
    by_id = {c["id"]: c for c in cards}
    # 移せないカード（DB の対応づけがないもの）を先に外す
    todo, skipped = {}, []
    for c in cards:
        if card_db(c) not in db_map:
            skipped.append(c)
        else:
            todo[c["id"]] = c
    # 元にしているカードが先に作られるように並べる
    order, state = [], {}

    def visit(cid):
        if state.get(cid) == 2:
            return
        if state.get(cid) == 1:
            return  # 循環（通常は起きない）
        state[cid] = 1
        for dep in card_deps(by_id[cid]):
            if dep in todo:
                visit(dep)
        state[cid] = 2
        order.append(cid)

    for cid in todo:
        visit(cid)

    created = 0
    for cid in order:
        if ids.has("card", cid):
            continue
        c = todo[cid]
        where = f"カード {cid}「{c['name']}」"
        # v0.48 以前はモデルに type がなく dataset: true で表す
        card_type = c.get("type") or ("model" if c.get("dataset") else "question")
        dq, miss = remap_tracked(c["dataset_query"], ids, where)
        params, miss2 = remap_tracked(c.get("parameters") or [], ids, where)
        if miss or miss2:
            # 対応する列・テーブル・質問が新環境にないまま作ると、別のものを指したり壊れたりするので作らない
            msg = f"{where}: 新環境に対応するものがないため作成しませんでした（{', '.join(sorted(set(miss + miss2)))}）"
            ids.warnings.append(msg)
            log(f"    [対象外] {msg}")
            continue
        body = {
            "name": c["name"],
            "description": c.get("description"),
            "type": card_type,
            "display": c["display"],
            "dataset_query": dq,
            "visualization_settings": strip_broken_links(remap(c.get("visualization_settings") or {}, ids, where)),
            "collection_id": col_id(ids, c.get("collection_id"), where),
            "collection_position": c.get("collection_position"),
            "parameters": params,
            "parameter_mappings": remap(c.get("parameter_mappings") or [], ids, where),
        }
        if c.get("dashboard_id") and ids.has("dashboard", c["dashboard_id"]):
            body["dashboard_id"] = ids.m["dashboard"][c["dashboard_id"]]
        if card_type == "model":
            body["dataset"] = True  # v0.48 はモデルを dataset: true で表す（type は v0.49 以降）
        if card_type == "model" and c.get("result_metadata"):
            body["result_metadata"] = remap_result_metadata(c["result_metadata"], ids, where)
        if c.get("cache_ttl"):
            body["cache_ttl"] = c["cache_ttl"]
        try:
            nc = mb.post("/api/card", body)
        except RuntimeError as e:
            ids.warnings.append(f"{where}: 作成に失敗しました: {e}")
            log(f"    [失敗] {where}: {e}")
            continue
        ids.set("card", cid, nc["id"])
        created += 1
    log(f"  質問・モデル: {created} 件を作成しました")
    by_db = {}
    for c in skipped:
        by_db.setdefault(card_db(c), []).append(c)
    for db, cs in by_db.items():
        names = "、".join(f"「{c['name']}」" for c in cs[:5]) + (" ほか" if len(cs) > 5 else "")
        ids.warnings.append(f"DB {db} は --db-map にないため、その DB を使う質問 {len(cs)} 件は移していません（{names}）")


def import_dashboards(src, mb, ids):
    dashes = load(os.path.join(src, "dashboards.json"), [])
    done_path = os.path.join(os.path.dirname(ids.path), "dashboards_done.json")
    done = set(load(done_path, []))
    n = 0
    for d in dashes:
        if d["id"] in done or not ids.has("dashboard", d["id"]):
            continue
        where = f"ダッシュボード「{d['name']}」"
        new_id = ids.m["dashboard"][d["id"]]
        tab_map = {}
        tabs = []
        for i, t in enumerate(d.get("tabs") or []):
            tab_map[t["id"]] = -(i + 1)
            tabs.append({"id": -(i + 1), "name": t["name"]})
        dashcards = []
        for i, dc in enumerate(d.get("dashcards") or []):
            card_id = dc.get("card_id")
            if card_id is not None and not ids.has("card", card_id):
                ids.warnings.append(f"{where}: 質問 {card_id} が移っていないので、ダッシュボードから外しました")
                continue
            if dc.get("action_id"):
                ids.warnings.append(f"{where}: アクションのボタンは移せません。手で作り直してください")
                continue
            mappings = []
            for pm in dc.get("parameter_mappings") or []:
                npm, miss = remap_tracked(pm, ids, where)
                if miss:
                    ids.warnings.append(f"{where}: フィルター {pm.get('parameter_id')} のつながり先が新環境にないので外しました")
                    continue
                mappings.append(npm)
            series = []
            for sr in dc.get("series") or []:
                if ids.has("card", sr["id"]):
                    series.append({"id": ids.m["card"][sr["id"]]})
                else:
                    ids.warnings.append(f"{where}: 重ねて表示する質問 {sr['id']} が移っていないので外しました")
            item = {
                "id": -(i + 1),
                "card_id": None if card_id is None else ids.m["card"][card_id],
                "row": dc["row"], "col": dc["col"], "size_x": dc["size_x"], "size_y": dc["size_y"],
                "visualization_settings": strip_broken_links(remap(dc.get("visualization_settings") or {}, ids, where)),
                "parameter_mappings": mappings,
                "series": series,
            }
            if dc.get("inline_parameters"):
                item["inline_parameters"] = dc["inline_parameters"]
            if dc.get("dashboard_tab_id") is not None:
                item["dashboard_tab_id"] = tab_map.get(dc["dashboard_tab_id"])
            dashcards.append(item)
        params = []
        for prm in d.get("parameters") or []:
            nprm, miss = remap_tracked(prm, ids, where)
            if miss:
                # 選択肢の元にしていた質問などが移っていない：選択肢の設定だけ外してフィルターは残す
                nprm = remap({k: v for k, v in prm.items() if k not in ("values_source_type", "values_source_config")},
                             ids, where)
                ids.warnings.append(f"{where}: フィルター「{prm.get('name')}」の選択肢の元が新環境にないので、選択肢の設定を外しました")
            params.append(nprm)
        body = {
            "parameters": params,
            "dashcards": dashcards,
            "tabs": tabs,
        }
        for k in ("width", "auto_apply_filters"):
            if d.get(k) is not None:
                body[k] = d[k]
        try:
            mb.put(f"/api/dashboard/{new_id}", body)
        except RuntimeError as e:
            ids.warnings.append(f"{where}: 中身の登録に失敗しました: {e}")
            log(f"    [失敗] {where}: {e}")
            continue
        done.add(d["id"])
        save(done_path, sorted(done))
        n += 1
    log(f"  ダッシュボードの中身（カード・タブ・フィルター）: {n} 件を登録しました")


def import_permissions(src, mb, ids):
    # コレクションの権限
    old = load(os.path.join(src, "collection_graph.json"))
    if old:
        cur = mb.get("/api/collection/graph")
        groups = {}
        moved = list(ids.m["collection"].items())
        new_admin = {g["id"] for g in mb.get("/api/permissions/group") if g.get("magic_group_type") == "admin"}
        for gid, new_gid in ids.m["group"].items():
            if new_gid in new_admin or str(gid) not in old["groups"]:
                continue  # 管理者グループは常に全権限。旧の権限表にないグループは触らない
            perms = old["groups"].get(str(gid), {})
            # 旧環境の一覧に出てこないコレクションは「権限なし（none）」の意味なので、明示して送る
            new_perms = {str(new_cid): perms.get(str(old_cid), "none") for old_cid, new_cid in moved}
            if "root" in perms:
                new_perms["root"] = perms["root"]
            groups[str(new_gid)] = new_perms
        if groups:
            mb.put("/api/collection/graph", {"revision": cur["revision"], "groups": groups})
        log(f"  コレクションの権限: {len(groups)} グループ分を反映しました")

    # データの権限（移した DB の分だけ）
    old = load(os.path.join(src, "permissions_graph.json"))
    if old:
        cur = mb.get("/api/permissions/graph")
        # テーブル単位の権限では、書いていないテーブルが「なし」にならないので、新DBの全テーブルを並べる
        new_tables = {}
        for new_db in ids.m["database"].values():
            for t in mb.get(f"/api/database/{new_db}/metadata?include_hidden=true")["tables"]:
                new_tables.setdefault((new_db, t.get("schema")), []).append(t["id"])
        groups = {}
        for gid, dbs in old["groups"].items():
            gid = int(gid)
            if not ids.has("group", gid):
                continue
            new_dbs = {}
            for dbid, perms in dbs.items():
                dbid = int(dbid)
                if not ids.has("database", dbid):
                    continue
                if "data" in perms or "view-data" not in perms and "create-queries" not in perms:
                    # v0.49 以前の形式：data（native と schemas）、download、data-model、details
                    new_dbs[str(ids.m["database"][dbid])] = old_format_perms(perms, ids, ids.m["database"][dbid],
                                                                              new_tables)
                    continue
                p = {}
                for k in ("view-data", "create-queries"):
                    if k not in perms:
                        continue
                    v = perms[k]
                    if isinstance(v, dict):  # スキーマ／テーブル単位の指定
                        nv = {}
                        for schema, sv in v.items():
                            if isinstance(sv, dict):
                                tables = {}
                                if k == "create-queries":
                                    # 書いていないテーブルは「なし」にならないので、新DBの全テーブルを「no」で並べる
                                    tables = {str(t): "no" for t in new_tables.get((ids.m["database"][dbid], schema), [])}
                                for t, tv in sv.items():
                                    if not ids.has("table", int(t)):
                                        ids.warnings.append(f"データの権限: テーブル {t} が新DBにないので、その権限は移していません")
                                        continue
                                    tables[str(ids.m["table"][int(t)])] = tv
                                nv[schema] = tables
                            else:
                                nv[schema] = sv
                        v = nv
                    p[k] = v
                if "create-queries" not in p:
                    p["create-queries"] = "no"
                new_dbs[str(ids.m["database"][dbid])] = p
            if new_dbs:
                groups[str(ids.m["group"][gid])] = new_dbs
        # 管理者グループは常に全権限なので送らない
        admin = [g["id"] for g in mb.get("/api/permissions/group") if g.get("magic_group_type") == "admin"]
        for a in admin:
            groups.pop(str(a), None)
        if groups:
            mb.put("/api/permissions/graph", {"revision": cur["revision"], "groups": groups})
        log(f"  データの権限: {len(groups)} グループ分を反映しました")


def old_format_perms(perms, ids, new_db, new_tables):
    """v0.49 以前の形式のデータの権限を、新DBのテーブル ID に付け替える。
    data = {"native": "write"|"none", "schemas": "all"|"none"|{スキーマ名: "all"|"none"|{テーブル ID: 値}}}。
    data がないグループは「権限なし」。download・data-model・details は OSS 版では変えられない（有償版の機能）ので送らない"""
    data = perms.get("data")
    if not isinstance(data, dict):
        return {"data": {"native": "none", "schemas": "none"}}
    nd = dict(data)
    schemas = data.get("schemas")
    if isinstance(schemas, dict):
        ns = {}
        for schema, sv in schemas.items():
            if not isinstance(sv, dict):
                ns[schema] = sv
                continue
            # テーブル単位の指定では、書いていないテーブルが「なし」にならないので、新DBの全テーブルを並べる
            tables = {str(t): "none" for t in new_tables.get((new_db, schema), [])}
            for t, tv in sv.items():
                if not ids.has("table", int(t)):
                    ids.warnings.append(f"データの権限: テーブル {t} が新DBにないので、その権限は移していません")
                    continue
                tables[str(ids.m["table"][int(t)])] = tv
            ns[schema] = tables
        nd["schemas"] = ns
    nd.setdefault("native", "none")
    return {"data": nd}


def cmd_import(args):
    mb = new_mb()
    src = args.src
    if not os.path.exists(os.path.join(src, "meta.json")):
        sys.exit(f"[エラー] {src} に export の結果がありません")
    db_map = parse_db_map(args.db_map)
    ids = IdMap(os.path.join(src, "id_map.json"))

    props = mb.get("/api/session/properties")
    log(f"新環境に接続しました（Metabase {(props.get('version') or {}).get('tag')}）")
    log(f"移行元の書き出し: {load(os.path.join(src, 'meta.json'))}")

    log("[1/9] データベースの対応づけとメタデータ")
    for old_md, new_md in build_metadata_maps(src, mb, ids, db_map):
        if not args.skip_metadata:
            apply_metadata(mb, ids, old_md, new_md)
    log("[2/9] グループとユーザー")
    if args.skip_users:
        log("  --skip-users が指定されたので、ユーザーとグループは移しません")
    else:
        import_groups_users(src, mb, ids)
    log("[3/9] 設定")
    import_settings(src, mb, ids)
    log("[4/9] コレクション")
    import_collections(src, mb, ids)
    log("[5/9] SQL スニペット")
    import_snippets(src, mb, ids)
    log("[6/9] セグメントとメトリック")
    import_segments_metrics(src, mb, ids)
    log("[7/9] ダッシュボードの枠")
    import_dashboard_shells(src, mb, ids, db_map)
    log("[8/9] 質問・モデル")
    import_cards(src, mb, ids, db_map)
    log("[9/9] ダッシュボードの中身と権限")
    import_dashboards(src, mb, ids)
    if args.skip_users:
        log("  --skip-users が指定されたので、権限は移しません")
    else:
        import_permissions(src, mb, ids)

    warnings = sorted(set(ids.warnings))
    save(os.path.join(src, "import_warnings.json"), warnings)
    log("")
    log(f"取り込みが終わりました。ID の対応表: {ids.path}")
    if warnings:
        log(f"注意が {len(warnings)} 件あります（{os.path.join(src, 'import_warnings.json')} にも保存）:")
        for w in warnings:
            log(f"  - {w}")
    else:
        log("注意はありません。")


# ---------------------------------------------------------------------------
# verify
# ---------------------------------------------------------------------------
def cmd_verify(args):
    mb = new_mb()
    src = args.src
    ids = IdMap(os.path.join(src, "id_map.json"))
    cards = load(os.path.join(src, "cards.json"), [])
    dashes = load(os.path.join(src, "dashboards.json"), [])
    cols = load(os.path.join(src, "collections.json"), [])
    old_counts = load(os.path.join(src, "old_row_counts.json"), {})

    log("■ 件数の比較（旧環境の書き出し → 新環境に作成できた数）")
    log(f"  コレクション        : {len(cols)} → {len(ids.m['collection'])}")
    log(f"  質問・モデル等      : {len(cards)} → {len(ids.m['card'])}")
    log(f"  ダッシュボード      : {len(dashes)} → {len(ids.m['dashboard'])}")
    for kind, label in (("segment", "セグメント"), ("metric", "メトリック")):
        log(f"  {label:<14}: {len(load(os.path.join(src, f'{kind}s.json'), []))} → {len(ids.m[kind])}")

    log("■ 質問の実行（新環境）")
    ok = ng = diff = both = 0
    report = []
    for c in cards:
        if not ids.has("card", c["id"]):
            continue
        new_id = ids.m["card"][c["id"]]
        r = run_card(mb, new_id)
        old = old_counts.get(str(c["id"]), {})
        line = {"old_id": c["id"], "new_id": new_id, "name": c["name"], "new": r, "old": old or None}
        report.append(line)
        if r["status"] == "completed":
            ok += 1
            mark = "OK  "
            if old.get("status") == "completed" and old.get("row_count") != r.get("row_count"):
                diff += 1
                mark = "差あり"
            log(f"  [{mark}] {c['name']}（新ID {new_id}）行数 {r.get('row_count')}"
                + (f" / 旧 {old.get('row_count')}" if old else ""))
        elif old and old.get("status") != "completed":
            # 旧環境でも同じく実行できなかった（必須の変数に既定値がない SQL など）。移行の失敗ではない
            both += 1
            log(f"  [旧も失敗] {c['name']}（新ID {new_id}）{r.get('error')}")
        else:
            ng += 1
            log(f"  [NG  ] {c['name']}（新ID {new_id}）{r.get('error')}")
    log(f"  結果: 成功 {ok} 件 / 失敗 {ng} 件 / 旧環境でも失敗 {both} 件 / 行数の差 {diff} 件")

    log("■ ダッシュボードのカード数")
    dng = 0
    for d in dashes:
        if not ids.has("dashboard", d["id"]):
            continue
        nd = mb.get(f"/api/dashboard/{ids.m['dashboard'][d['id']]}")
        a, b = len(d.get("dashcards") or []), len(nd.get("dashcards") or [])
        mark = "OK  " if a == b else "差あり"
        if a != b:
            dng += 1
        log(f"  [{mark}] {d['name']}: {a} → {b}  {mb.url}/dashboard/{nd['id']}")
    save(os.path.join(src, "verify_report.json"), report)
    log(f"結果を {os.path.join(src, 'verify_report.json')} に保存しました")
    if ng or dng:
        sys.exit(1)


def main():
    p = argparse.ArgumentParser(description="Metabase（OSS 版）のコンテンツを API で移行するスクリプト")
    sub = p.add_subparsers(dest="command", required=True)

    e = sub.add_parser("export", help="旧環境から JSON に書き出す")
    e.add_argument("--out", default="export", help="書き出し先のフォルダ（既定: export）")
    e.add_argument("--run-queries", action="store_true",
                   help="旧環境で全部の質問を実行し、結果の行数を記録する（確認用。旧DBに負荷がかかります）")
    e.set_defaults(func=cmd_export)

    i = sub.add_parser("import", help="書き出した JSON を新環境に登録する")
    i.add_argument("--in", dest="src", default="export", help="export の書き出し先フォルダ（既定: export）")
    i.add_argument("--db-map", required=True, help="旧DBのIDと新DBのIDの対応。例: 2:3  複数なら 2:3,4:5")
    i.add_argument("--skip-users", action="store_true", help="ユーザー・グループ・権限を移さない")
    i.add_argument("--skip-metadata", action="store_true", help="テーブル・フィールドの表示名などを移さない")
    i.set_defaults(func=cmd_import)

    v = sub.add_parser("verify", help="新環境での件数と質問の実行を確かめる")
    v.add_argument("--in", dest="src", default="export", help="export の書き出し先フォルダ（既定: export）")
    v.set_defaults(func=cmd_verify)

    args = p.parse_args()
    try:
        args.func(args)
    except RuntimeError as err:
        sys.exit(f"[エラー] {err}")
    finally:
        for mb in _SESSIONS:
            mb.logout()


if __name__ == "__main__":
    main()
