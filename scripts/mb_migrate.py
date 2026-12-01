#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Metabase（OSS 版）のコンテンツを、REST API だけを使って旧環境から新環境へ移すスクリプト。

  export : 旧環境から設定・コレクション・質問・ダッシュボードなどを JSON に書き出す
  import : 書き出した JSON を新環境に登録する（ID の付け替えも行う）
  verify : 新環境に移った件数と、質問が実行できるかを確かめる
  inventory : export の JSON から、旧環境の棚卸しの一覧（CSV）を作る（Metabase には接続しない）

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
import csv
import http.client
import json
import os
import re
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
    save(os.path.join(out, "databases.json"), [database_summary(d) for d in dbs])
    for d in dbs:
        md = mb.get(f"/api/database/{d['id']}/metadata?include_hidden=true")
        md.pop("details", None)  # 接続設定は databases.json に、秘密の値を除いて残す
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

    # 対象外にしたもの（棚卸しの一覧に載せるため）
    personal = {c["id"]: c for c in all_cols if c["id"] not in col_ids}
    excluded = [{"kind": kind, "id": x["id"], "name": x.get("name"), "collection_id": x.get("collection_id"),
                 "collection_name": (personal.get(x.get("collection_id")) or {}).get("name"),
                 "reason": "個人用コレクションなど、移行の対象外のコレクションにある"}
                for kind, items in (("card", skipped), ("dashboard", dskipped)) for x in items]
    excluded += [{"kind": "collection", "id": c["id"], "name": c.get("name"), "collection_id": None,
                  "collection_name": None, "reason": "個人用コレクション、またはその下のコレクション"}
                 for c in personal.values() if not c.get("archived")]
    save(os.path.join(out, "excluded.json"), excluded)

    # ダッシュボードの購読と質問のアラート（自動では移らない。棚卸しの一覧に載せるため）
    for name, path in (("pulses", "/api/pulse"), ("alerts", "/api/alert")):
        try:
            items = [x for x in as_list(mb.get(path)) if not x.get("archived")]
        except RuntimeError:
            items = []
        save(os.path.join(out, f"{name}.json"), items)
    log(f"  購読: {len(load(os.path.join(out, 'pulses.json'), []))} 件 / "
        f"アラート: {len(load(os.path.join(out, 'alerts.json'), []))} 件（手作業で作り直すもの）")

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


# データソースの接続設定のうち、書き出さない項目（パスワード・鍵・トークン・サービスアカウントの JSON など）
SECRET_KEY_PATTERN = re.compile(r"pass|pwd|secret|token|key|cert|private|credential|auth|json|service-account", re.I)
# 文字列の中の秘密の値：password=…（sslpassword= なども）、URI の user:password@
INLINE_SECRET = re.compile(r"(?i)([\w.-]*(?:password|passwd|pwd|secret|token)[\w.-]*\s*=\s*)[^;&\s]*")
URI_SECRET = re.compile(r"(://[^:/@\s]*:)[^@/\s]*(@)")


def redact_inline(v):
    """接続設定の値の中の秘密の値を伏せる。dict や配列の中も見る"""
    if isinstance(v, str):
        return URI_SECRET.sub(r"\1***\2", INLINE_SECRET.sub(r"\1***", v))
    if isinstance(v, dict):
        return {k: ("***" if SECRET_KEY_PATTERN.search(str(k)) else redact_inline(x)) for k, x in v.items()}
    if isinstance(v, list):
        return [redact_inline(x) for x in v]
    return v


def database_summary(d):
    """DB の定義を、パスワードなどの秘密の値を除いて残す"""
    details = {k: redact_inline(v) for k, v in (d.get("details") or {}).items() if not SECRET_KEY_PATTERN.search(k)}
    keys = ["id", "name", "engine", "description", "timezone", "is_full_sync", "is_on_demand",
            "auto_run_queries", "metadata_sync_schedule", "cache_field_values_schedule", "cache_ttl",
            "refingerprint", "dbms_version", "is_sample", "created_at", "updated_at"]
    out = {k: d.get(k) for k in keys if k in d}
    out["details"] = details
    out["redacted_keys"] = sorted(k for k in (d.get("details") or {}) if SECRET_KEY_PATTERN.search(k))
    return out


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


# 最初からあるグループ（管理者・全員）の ID。新しい版は magic_group_type で示し、
# v0.48 などは magic_group_type を返さないので、決まった ID（管理者 2、全員 1）と名前で見分ける
FIXED_GROUPS = {2: ("admin", "Administrators"), 1: ("all-internal-users", "All Users")}


def group_kind(g, groups):
    """グループが最初からあるもの（admin / all-internal-users）なら、その種類を返す"""
    if any(x.get("magic_group_type") for x in groups):
        return g.get("magic_group_type")
    fixed = FIXED_GROUPS.get(g.get("id"))
    if fixed and g.get("name") == fixed[1]:
        return fixed[0]
    return None


def admin_group_ids(groups):
    return {g["id"] for g in groups if group_kind(g, groups) == "admin"}


def import_groups_users(src, mb, ids):
    old_groups = load(os.path.join(src, "groups.json"), [])
    new_groups = mb.get("/api/permissions/group")
    by_magic = {group_kind(g, new_groups): g["id"] for g in new_groups if group_kind(g, new_groups)}
    by_name = {g["name"]: g["id"] for g in new_groups}
    created = 0
    for g in old_groups:
        if ids.has("group", g["id"]):
            continue
        kind = group_kind(g, old_groups)
        if kind:
            if kind in by_magic:
                ids.set("group", g["id"], by_magic[kind])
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
            try:
                nx = mb.post(f"/api/{kind}", body)
            except RuntimeError as e:
                ids.warnings.append(f"{where}: 作成に失敗しました: {e}")
                log(f"    [失敗] {where}: {e}")
                continue
            ids.set(kind, x["id"], nx["id"])
            created += 1
            # 作るとき（POST）には、注意書きなどの付加項目は保存されない（v0.48.5 で確認）。作ったあとに PUT で付ける
            extra = {k: x[k] for k in LEGACY_EXTRA_KEYS if x.get(k) not in (None, False)}
            if extra:
                try:
                    mb.put(f"/api/{kind}/{nx['id']}", dict(extra, revision_message="移行で付加項目を設定"))
                except RuntimeError as e:
                    ids.warnings.append(f"{where}: 注意書きなどの付加項目を設定できませんでした: {str(e)[:200]}")
        log(f"  {label}: {created} 件を作成しました")


# セグメント・メトリックの付加項目（作ったあとに PUT で付ける）
LEGACY_EXTRA_KEYS = ["caveats", "points_of_interest", "how_is_this_calculated", "show_in_getting_started"]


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
        new_admin = admin_group_ids(mb.get("/api/permissions/group"))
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
        # 形式（v0.49 以前は data、v0.50 以降は view-data・create-queries）は、新環境の権限表全体で決める。
        # DB ごとの値で決めると、権限のない DB（{}）を古い形式と取り違える
        new_format = graph_is_new_format(cur)
        old_new_format = graph_is_new_format(old)
        if new_format != old_new_format:
            msg = ("データの権限: 旧環境と新環境で権限の形式が違う（版が違う）ので、データの権限は移していません。"
                   "管理 → 権限 で設定してください")
            ids.warnings.append(msg)
            log(f"  {msg}")
            return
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
                if not new_format:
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
        for a in admin_group_ids(mb.get("/api/permissions/group")):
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
    nd.setdefault("schemas", "none")  # 書いていないと、新DBに最初から付く「all」が残る
    return {"data": nd}


def graph_is_new_format(graph):
    """権限表が v0.50 以降の形式（view-data・create-queries）か。どの値にも data がなければ、新しい形式とみなす"""
    has_new = has_old = False
    for dbs in (graph or {}).get("groups", {}).values():
        for perms in (dbs or {}).values():
            if not isinstance(perms, dict):
                continue
            has_new = has_new or "view-data" in perms or "create-queries" in perms
            has_old = has_old or "data" in perms
    return has_new or not has_old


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


# ---------------------------------------------------------------------------
# inventory（旧環境の棚卸し。export の JSON だけを読み、Metabase には接続しない）
# ---------------------------------------------------------------------------
# 質問の中で、列がどこに使われているかの呼び名
CLAUSE_LABELS = {
    "filter": "絞り込み", "breakout": "グループ化", "aggregation": "集計", "order-by": "並べ替え",
    "fields": "表示する列", "expressions": "カスタム列", "joins": "結合", "condition": "結合の条件",
}
FILTER_OPS = {
    "=": "=", "!=": "≠", "<": "<", ">": ">", "<=": "≦", ">=": "≧",
    "contains": "を含む", "does-not-contain": "を含まない", "starts-with": "で始まる", "ends-with": "で終わる",
}


class Catalog:
    """export した DB・テーブル・列・カードの ID から、名前を引く"""

    def __init__(self, src):
        self.dbs = {d["id"]: d for d in load(os.path.join(src, "databases.json"), [])}
        self.tables, self.fields = {}, {}
        for db_id in self.dbs:
            md = load(os.path.join(src, f"metadata_db{db_id}.json"), {"tables": []})
            for t in md.get("tables", []):
                t = dict(t, db_id=db_id)
                self.tables[t["id"]] = t
                for f in t.get("fields", []):
                    self.fields[f["id"]] = dict(f, table_id=t["id"])
        self.cards = {c["id"]: c for c in load(os.path.join(src, "cards.json"), [])}
        self.collections = {c["id"]: c for c in load(os.path.join(src, "collections.json"), [])}
        self.users = {u["id"]: u for u in load(os.path.join(src, "users.json"), [])}
        self.segments = {x["id"]: x for x in load(os.path.join(src, "segments.json"), [])}
        self.metrics = {x["id"]: x for x in load(os.path.join(src, "metrics.json"), [])}

    def db_name(self, db_id):
        d = self.dbs.get(db_id)
        return d["name"] if d else (f"DB {db_id}" if db_id else "")

    def table_name(self, table_id):
        t = self.tables.get(table_id)
        if not t:
            return f"テーブル {table_id}"
        return f"{t['schema']}.{t['name']}" if t.get("schema") else t["name"]

    def field_name(self, field_id):
        f = self.fields.get(field_id)
        if not f:
            return f"列 {field_id}"
        return f"{self.table_name(f['table_id'])}.{f['name']}"

    def card_name(self, card_id):
        c = self.cards.get(card_id)
        return f"{c['name']}（{card_id}）" if c else f"カード {card_id}"

    def collection_path(self, collection_id):
        if collection_id is None:
            return "（ルート）"
        c = self.collections.get(collection_id)
        if not c:
            return f"コレクション {collection_id}"
        parents = [int(x) for x in (c.get("location") or "/").split("/") if x]
        names = [self.collections[p]["name"] if p in self.collections else str(p) for p in parents]
        return " / ".join(names + [c["name"]])

    def user_name(self, obj):
        u = obj.get("creator") or self.users.get(obj.get("creator_id")) or {}
        return u.get("common_name") or " ".join(x for x in (u.get("first_name"), u.get("last_name")) if x) \
            or u.get("email") or ""

    def ref(self, x):
        """MBQL の列の参照（["field", id, opts] など）を、人が読める名前にする"""
        if isinstance(x, list) and x:
            if x[0] == "field" and len(x) >= 2:
                name = self.field_name(x[1]) if isinstance(x[1], int) else str(x[1])
                opts = x[2] if len(x) > 2 and isinstance(x[2], dict) else {}
                if opts.get("temporal-unit"):
                    name += f"（{opts['temporal-unit']}）"
                if opts.get("join-alias"):
                    name += f"［結合: {opts['join-alias']}］"
                return name
            if x[0] == "expression" and len(x) >= 2:
                return f"カスタム列「{x[1]}」"
            if x[0] == "segment" and len(x) >= 2:
                s = self.segments.get(x[1])
                return f"セグメント「{s['name']}」" if s else f"セグメント {x[1]}"
            if x[0] == "metric" and len(x) == 2:
                m = self.metrics.get(x[1])
                return f"メトリック「{m['name']}」" if m else f"メトリック {x[1]}"
            if x[0] == "aggregation" and len(x) >= 2:
                return f"集計 {x[1]} 番目"
            if x[0] == "template-tag" and len(x) >= 2:
                return f"SQL の変数「{x[1]}」"
            if x[0] == "dimension" and len(x) >= 2:
                return self.ref(x[1])
        return json.dumps(x, ensure_ascii=False)

    def render_filter(self, clause):
        """MBQL の絞り込みの条件を、人が読める文にする（知らない形は JSON のまま）"""
        if not isinstance(clause, list) or not clause:
            return json.dumps(clause, ensure_ascii=False)
        op, args = clause[0], clause[1:]
        if op in ("and", "or"):
            joiner = " かつ " if op == "and" else " または "
            return "(" + joiner.join(self.render_filter(a) for a in args) + ")"
        if op == "not" and args:
            return f"NOT {self.render_filter(args[0])}"
        if op == "segment":
            return self.ref(clause)
        if op in FILTER_OPS and args:
            values = [a for a in args[1:] if not isinstance(a, dict)]
            shown = " / ".join(json.dumps(v, ensure_ascii=False) for v in values)
            word = FILTER_OPS[op]
            if word in ("=", "≠", "<", ">", "≦", "≧"):
                return f"{self.ref(args[0])} {word} {shown}"
            return f"{self.ref(args[0])} が {shown} {word}"
        if op == "between" and len(args) >= 3:
            return f"{self.ref(args[0])} が {args[1]} から {args[2]} まで"
        if op == "is-null" and args:
            return f"{self.ref(args[0])} が空"
        if op == "not-null" and args:
            return f"{self.ref(args[0])} が空でない"
        if op == "is-empty" and args:
            return f"{self.ref(args[0])} が空（空文字を含む）"
        if op == "not-empty" and args:
            return f"{self.ref(args[0])} が空でない（空文字を除く）"
        if op == "time-interval" and len(args) >= 3:
            return f"{self.ref(args[0])} が {args[1]} {args[2]}（期間）"
        return json.dumps(clause, ensure_ascii=False)


def channel_summary(obj):
    """購読・アラートの送り先と予定を短く書く"""
    out = []
    for ch in obj.get("channels") or []:
        if not ch.get("enabled", True):
            continue
        when = ch.get("schedule_type") or ""
        if ch.get("schedule_day"):
            when += f" {ch['schedule_day']}"
        if ch.get("schedule_hour") is not None:
            when += f" {ch['schedule_hour']} 時"
        to = len(ch.get("recipients") or [])
        out.append(f"{ch.get('channel_type')}（{when.strip()}、宛先 {to} 件）")
    return " / ".join(out)


def card_kind(card):
    if card.get("dataset") or card.get("type") == "model":
        return "モデル"
    if card.get("type") == "metric":
        return "メトリック（質問）"
    return "質問"


def query_kind(card):
    return "SQL" if (card.get("dataset_query") or {}).get("type") == "native" else "クエリビルダー"


def mbql_usage(catalog, query):
    """クエリビルダーの質問から、使うテーブル・列・元の質問などを集める。
    戻り値は (使い方, テーブルID, 列ID, 補足) の並び"""
    rows = []

    def walk(o, label):
        if isinstance(o, dict):
            for k, v in o.items():
                if k == "source-table":
                    if isinstance(v, int):
                        rows.append(("元のテーブル" if label == "" else label, v, None, ""))
                    elif isinstance(v, str) and v.startswith("card__"):
                        rows.append(("元の質問・モデル", None, None, catalog.card_name(int(v[6:]))))
                    continue
                if k == "source-query":
                    walk(v, label)
                    continue
                walk(v, CLAUSE_LABELS.get(k, label))
        elif isinstance(o, list):
            if len(o) >= 2 and o[0] == "field" and isinstance(o[1], int):
                f = catalog.fields.get(o[1])
                rows.append((label or "その他", f["table_id"] if f else None, o[1], ""))
                opts = o[2] if len(o) > 2 and isinstance(o[2], dict) else {}
                fk = opts.get("source-field")
                if isinstance(fk, int):
                    # 外部キーをたどって別のテーブルの列を使っている（暗黙の結合）
                    k = catalog.fields.get(fk)
                    rows.append(("外部キーで結合", k["table_id"] if k else None, fk, ""))
                return
            if len(o) == 2 and o[0] in ("segment", "metric") and isinstance(o[1], int):
                rows.append((label or "その他", None, None, catalog.ref(o)))
                return
            for v in o:
                walk(v, label)

    walk(query, "")
    return rows


def sql_tables(catalog, db_id, sql):
    """SQL の FROM・JOIN の後ろの名前を、その DB のテーブルと突き合わせる（推定）"""
    names = re.findall(r'(?i)\b(?:from|join)\s+((?:"?[\w$]+"?\.)?"?[\w$]+"?)', sql or "")
    found = []
    for n in names:
        parts = [p.strip('"').lower() for p in n.split(".")]
        for t in catalog.tables.values():
            if t["db_id"] != db_id or t["name"].lower() != parts[-1]:
                continue
            if len(parts) == 2 and (t.get("schema") or "").lower() != parts[0]:
                continue
            if t["id"] not in found:
                found.append(t["id"])
    return found


def excel_safe(v):
    """CSV を Excel で開いたときに、値が数式として動かないようにする"""
    if v is None:
        return ""
    if isinstance(v, bool):
        return "はい" if v else "いいえ"
    if isinstance(v, (dict, list)):
        v = json.dumps(v, ensure_ascii=False)
    v = str(v)
    if v[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + v
    return v


def write_csv(path, header, rows):
    # Excel で文字化けしないよう、BOM つきの UTF-8 で書く
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        for r in rows:
            w.writerow([excel_safe(x) for x in r])


def cmd_inventory(args):
    src = args.src
    if not os.path.exists(os.path.join(src, "meta.json")):
        sys.exit(f"[エラー] {src}/meta.json がありません。先に export を実行してください")
    out = args.out or os.path.join(src, "inventory")
    os.makedirs(out, exist_ok=True)
    try:
        os.chmod(out, 0o700)  # 作成者の名前などを含むので、本人だけが読めるようにする
    except OSError:
        pass
    cat = Catalog(src)
    meta = load(os.path.join(src, "meta.json"), {})
    dashes = load(os.path.join(src, "dashboards.json"), [])
    snippets = load(os.path.join(src, "snippets.json"), [])
    groups = load(os.path.join(src, "groups.json"), [])
    pulses = load(os.path.join(src, "pulses.json"))
    alerts = load(os.path.join(src, "alerts.json"))
    excluded = load(os.path.join(src, "excluded.json"))
    settings = load(os.path.join(src, "settings.json"), {})
    sample_dbs = {i for i, d in cat.dbs.items() if d.get("is_sample")}

    # 質問ごとに、載っているダッシュボード
    on_dash = {}
    for d in dashes:
        for dc in d.get("dashcards") or d.get("ordered_cards") or []:
            if not isinstance(dc.get("card_id"), int):
                continue
            names = on_dash.setdefault(dc["card_id"], [])
            if d["name"] not in names:
                names.append(d["name"])  # 同じ質問が複数のタブに載っていても 1 回だけ

    # ---- 01 移行対象の一覧
    items = []
    for c in cat.collections.values():
        parents = [int(x) for x in (c.get("location") or "/").split("/") if x]
        items.append(["コレクション", c["id"], c["name"], cat.collection_path(parents[-1] if parents else None),
                      "", "", "自動", ""])
    for c in sorted(cat.cards.values(), key=lambda x: x["id"]):
        auto = "対象外" if card_db(c) in sample_dbs else "自動"
        note = "Sample Database を使うので移らない" if auto == "対象外" else ""
        items.append([card_kind(c), c["id"], c["name"], cat.collection_path(c.get("collection_id")),
                      cat.user_name(c), c.get("updated_at"), auto, note])
    for d in dashes:
        dcs = d.get("dashcards") or d.get("ordered_cards") or []
        card_ids = [dc["card_id"] for dc in dcs if isinstance(dc.get("card_id"), int)]
        on_sample = [i for i in card_ids if i in cat.cards and card_db(cat.cards[i]) in sample_dbs]
        auto, note = "自動", f"カード {len(dcs)} 枚"
        if card_ids and len(on_sample) == len(card_ids):
            auto, note = "対象外", f"カード {len(dcs)} 枚。Sample Database の質問しかないので移らない"
        elif on_sample:
            note += f"（うち Sample Database の質問 {len(on_sample)} 枚は移らない）"
        items.append(["ダッシュボード", d["id"], d["name"], cat.collection_path(d.get("collection_id")),
                      cat.user_name(d), d.get("updated_at"), auto, note])
    for kind, objs in (("セグメント", cat.segments), ("メトリック", cat.metrics)):
        for x in objs.values():
            on_sample = (cat.tables.get(x.get("table_id")) or {}).get("db_id") in sample_dbs
            items.append([kind, x["id"], x["name"], f"テーブル {cat.table_name(x.get('table_id'))}",
                          cat.user_name(x), x.get("updated_at"), "対象外" if on_sample else "自動",
                          "Sample Database のテーブルに付いているので移らない" if on_sample else ""])
    for s in snippets:
        items.append(["SQL スニペット", s["id"], s["name"], "", cat.user_name(s), s.get("updated_at"), "自動", ""])
    for g in groups:
        items.append(["グループ", g["id"], g["name"], "", "", "", "自動" if g["id"] > 2 else "（最初からある）",
                      f"{g.get('member_count', '')} 人" if g.get("member_count") is not None else ""])
    for u in cat.users.values():
        items.append(["ユーザー", u["id"], u.get("common_name") or u.get("email"), "", "", u.get("last_login"),
                      "自動（パスワードは移らない）", u.get("email")])
    for db in cat.dbs.values():
        items.append(["データソース", db["id"], db["name"], "", "", db.get("updated_at"),
                      "対象外" if db.get("is_sample") else "手作業（新 DB を登録）", db.get("engine")])
    items.append(["設定", "", f"{len(settings)} 項目", "", "", "", "自動", ", ".join(settings)])
    if pulses is None:
        items.append(["購読", "", "（この export には入っていません）", "", "", "", "手作業", ""])
    dash_names = {d["id"]: d["name"] for d in dashes}
    for p in pulses or []:
        did = p.get("dashboard_id")
        where = f"ダッシュボード「{dash_names.get(did, did)}」（{did}）" if did else ""
        items.append(["ダッシュボードの購読", p["id"], p.get("name"), where, cat.user_name(p), p.get("updated_at"),
                      "手作業（7 章で作り直す）", channel_summary(p)])
    for a in alerts or []:
        card = a.get("card") or {}
        items.append(["質問のアラート", a["id"], card.get("name") or a.get("name"),
                      cat.card_name(card["id"]) if card.get("id") else "", cat.user_name(a),
                      a.get("updated_at"), "手作業（7 章で作り直す）", channel_summary(a)])
    for x in excluded or []:
        label = {"card": "質問・モデル", "dashboard": "ダッシュボード", "collection": "コレクション"}.get(x["kind"], x["kind"])
        items.append([label, x["id"], x.get("name"), x.get("collection_name") or "", "", "", "対象外", x.get("reason")])
    write_csv(os.path.join(out, "01_移行対象の一覧.csv"),
              ["種類", "ID", "名前", "場所", "作成者", "最終更新", "移行の扱い", "補足"], items)

    # ---- 02 質問ごとのテーブルとクエリ / 03 質問が使う列
    card_rows, field_rows = [], []
    for c in sorted(cat.cards.values(), key=lambda x: x["id"]):
        dq = c.get("dataset_query") or {}
        db_id = card_db(c)
        tables, columns, others = [], [], []
        if dq.get("type") == "native":
            native = dq.get("native") or {}
            sql = native.get("query") or ""
            for tid in sql_tables(cat, db_id, sql):
                tables.append(cat.table_name(tid))
                field_rows.append([c["id"], c["name"], cat.db_name(db_id), cat.table_name(tid), "", "",
                                   "SQL の FROM・JOIN（推定）"])
            for tag in (native.get("template-tags") or {}).values():
                if tag.get("type") == "dimension" and isinstance(tag.get("dimension"), list):
                    ref = tag["dimension"]
                    fid = ref[1] if len(ref) >= 2 and isinstance(ref[1], int) else None
                    f = cat.fields.get(fid) or {}
                    if cat.ref(ref) not in columns:
                        columns.append(cat.ref(ref))
                    if f and cat.table_name(f["table_id"]) not in tables:
                        tables.append(cat.table_name(f["table_id"]))  # SQL の文から拾えなかったテーブルを補う
                    field_rows.append([c["id"], c["name"], cat.db_name(db_id),
                                       cat.table_name(f.get("table_id")) if f else "", f.get("name", ""),
                                       f.get("display_name", ""), f"SQL の変数「{tag.get('name')}」"])
                elif tag.get("type") == "snippet":
                    others.append(f"スニペット「{tag.get('snippet-name')}」")
                elif tag.get("type") == "card":
                    others.append(f"元の質問 {cat.card_name(tag.get('card-id'))}")
            tables = list(dict.fromkeys(tables))
            definition = sql
        else:
            for label, tid, fid, note in mbql_usage(cat, dq.get("query") or {}):
                if note:
                    others.append(f"{label}: {note}")
                    continue
                if tid is not None and cat.table_name(tid) not in tables:
                    tables.append(cat.table_name(tid))
                f = cat.fields.get(fid) or {}
                if fid is not None and cat.ref(["field", fid, None]) not in columns:
                    columns.append(cat.ref(["field", fid, None]))
                field_rows.append([c["id"], c["name"], cat.db_name(db_id),
                                   cat.table_name(tid) if tid is not None else "", f.get("name", ""),
                                   f.get("display_name", ""), label])
            definition = json.dumps(dq.get("query") or {}, ensure_ascii=False)
        others = list(dict.fromkeys(others))
        card_rows.append([c["id"], c["name"], card_kind(c), cat.collection_path(c.get("collection_id")),
                          cat.db_name(db_id), query_kind(c), "\n".join(tables), "\n".join(columns),
                          "\n".join(others), "\n".join(on_dash.get(c["id"], [])), c.get("display"), definition])
    write_csv(os.path.join(out, "02_質問のテーブルとクエリ.csv"),
              ["ID", "名前", "種類", "コレクション", "データソース", "作り方", "使うテーブル", "使う列",
               "元の質問・セグメントなど", "載っているダッシュボード", "表示の形", "クエリ（SQL の本文か、クエリビルダーの定義）"],
              card_rows)
    field_rows.sort(key=lambda r: (r[0], r[3], r[4]))
    write_csv(os.path.join(out, "03_質問が使う列.csv"),
              ["質問のID", "質問の名前", "データソース", "テーブル", "列", "列の表示名", "使い方"], field_rows)

    # ---- 04 フィルターの定義
    flt = []
    cards_by_id = cat.cards
    for d in dashes:
        dcs = d.get("dashcards") or d.get("ordered_cards") or []
        for p in d.get("parameters") or []:
            maps = [(dc, m) for dc in dcs for m in (dc.get("parameter_mappings") or []) if m.get("parameter_id") == p["id"]]
            base = ["ダッシュボードのフィルター", f"{d['name']}（{d['id']}）", p.get("name"), p.get("type"),
                    p.get("default"), "必須" if p.get("required") else ""]
            if not maps:
                flt.append(base + ["", "（どの質問にもつながっていない）"])
            for dc, m in maps:
                cid = m.get("card_id") or dc.get("card_id")
                flt.append(base + [cat.card_name(cid), cat.ref(m.get("target"))])
    for c in sorted(cards_by_id.values(), key=lambda x: x["id"]):
        dq = c.get("dataset_query") or {}
        where = f"{c['name']}（{c['id']}）"
        if dq.get("type") == "native":
            for tag in ((dq.get("native") or {}).get("template-tags") or {}).values():
                if tag.get("type") in ("snippet", "card"):
                    continue
                dim = tag.get("dimension")
                target = cat.ref(dim) if tag.get("type") == "dimension" and isinstance(dim, list) else ""
                kind = tag.get("widget-type") or tag.get("type")
                flt.append(["SQL の変数", where, f"{tag.get('display-name')}（{tag.get('name')}）", kind,
                            tag.get("default"), "必須" if tag.get("required") else "", target, ""])
        else:
            def walk_filters(q):
                if not isinstance(q, dict):
                    return
                if q.get("source-query"):
                    walk_filters(q["source-query"])
                if q.get("filter"):
                    flt.append(["質問の絞り込み", where, "", "", "", "", cat.render_filter(q["filter"]),
                                json.dumps(q["filter"], ensure_ascii=False)])
            walk_filters(dq.get("query"))
    for s in cat.segments.values():
        f = (s.get("definition") or {}).get("filter")
        flt.append(["セグメント", f"テーブル {cat.table_name(s.get('table_id'))}", s["name"], "", "", "",
                    cat.render_filter(f) if f else "", json.dumps(s.get("definition"), ensure_ascii=False)])
    write_csv(os.path.join(out, "04_フィルターの定義.csv"),
              ["種類", "場所", "名前", "フィルターの型", "既定値", "必須", "つながる質問／条件", "対象の列／元の定義"], flt)

    # ---- 05 データソースの定義 / 06 データソースのテーブルと列
    dbrows = []
    for db in cat.dbs.values():
        det = db.get("details") or {}
        tabs = [t for t in cat.tables.values() if t["db_id"] == db["id"]]
        nfields = sum(len(t.get("fields", [])) for t in tabs)
        ver = (db.get("dbms_version") or {}).get("version")
        dbrows.append([db["id"], db["name"], db.get("engine"), ver, det.get("host"), det.get("port"),
                       det.get("dbname") or det.get("db"), det.get("user"), det.get("ssl"),
                       det.get("schema-filters-type"), det.get("schema-filters-patterns"),
                       det.get("tunnel-enabled"), det.get("additional-options"), db.get("timezone"),
                       db.get("auto_run_queries"), db.get("is_full_sync"), db.get("is_on_demand"),
                       db.get("metadata_sync_schedule"), db.get("cache_field_values_schedule"),
                       len(tabs), nfields, "はい" if db.get("is_sample") else "",
                       json.dumps(det, ensure_ascii=False)])
    write_csv(os.path.join(out, "05_データソースの定義.csv"),
              ["ID", "名前", "種類", "DB の版", "ホスト", "ポート", "DB 名", "接続ユーザー", "SSL",
               "スキーマの絞り込み", "絞り込むスキーマ", "SSH トンネル", "追加の接続オプション", "タイムゾーン",
               "質問を自動で実行", "全部を同期", "選んだときだけ値を読む", "同期の予定（cron）", "値の読み込みの予定（cron）",
               "テーブル数", "列数", "Sample Database", "接続設定（パスワードなどを除く）"], dbrows)
    colrows = []
    for t in sorted(cat.tables.values(), key=lambda t: (t["db_id"], t.get("schema") or "", t["name"])):
        for f in sorted(t.get("fields", []), key=lambda f: (f.get("position") is None, f.get("position") or 0)):
            fk = cat.field_name(f["fk_target_field_id"]) if f.get("fk_target_field_id") else ""
            colrows.append([cat.db_name(t["db_id"]), t.get("schema"), t["name"], t.get("display_name"),
                            t.get("visibility_type") or "", f["name"], f.get("display_name"), f.get("base_type"),
                            f.get("semantic_type"), fk, f.get("visibility_type"), f.get("description")])
    write_csv(os.path.join(out, "06_データソースのテーブルと列.csv"),
              ["データソース", "スキーマ", "テーブル", "テーブルの表示名", "テーブルの表示", "列", "列の表示名",
               "型", "意味の型", "外部キーの参照先", "列の表示", "列の説明"], colrows)

    log(f"棚卸しの一覧を作りました（{meta.get('source_url', '')}、Metabase {meta.get('version', '')}、"
        f"{(meta.get('exported_at') or '')[:19]} に書き出したもの）")
    log(f"  01 移行対象の一覧            : {len(items)} 行")
    log(f"  02 質問のテーブルとクエリ    : {len(card_rows)} 行")
    log(f"  03 質問が使う列              : {len(field_rows)} 行")
    log(f"  04 フィルターの定義          : {len(flt)} 行")
    log(f"  05 データソースの定義        : {len(dbrows)} 行")
    log(f"  06 データソースのテーブルと列: {len(colrows)} 行")
    if pulses is None or excluded is None:
        log("  注意：この export は古い版のスクリプトで作られたため、購読・アラートと対象外のものが一覧に入っていません。"
            "export をやり直すと入ります")
    log(f"保存先 → {out}")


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

    n = sub.add_parser("inventory", help="export の JSON から、旧環境の棚卸しの一覧（CSV）を作る")
    n.add_argument("--in", dest="src", default="export", help="export の書き出し先フォルダ（既定: export）")
    n.add_argument("--out", default=None, help="一覧の保存先（既定: <export のフォルダ>/inventory）")
    n.set_defaults(func=cmd_inventory)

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
