#!/usr/bin/env python3
"""検証環境の 2 サイトを、作業を始められる状態にする（標準ライブラリだけで動く）。

- 各サイトの Metabase の初期設定（管理者アカウントの作成）
- 旧 1〜3・新 1〜3 の 6 つのデータ DB をデータソースとして登録し、同期が終わるまで待つ
- テスト用の一般ユーザー（K-2）と、そのグループ「検証の閲覧者」を作る。データの権限は旧 1〜3 だけに付け、
  All Users からは旧 1〜3・新 1〜3 の権限を外す（付け替えで権限を新に移さないと、一般ユーザーでは開けないようにするため。3-5a、#49）
- 済んでいるものは飛ばすので、何度実行してもよい

使い方：  python3 setup.py
環境変数：MB_TEST_ADMIN_EMAIL（既定 admin@example.com）、MB_TEST_ADMIN_PASSWORD（既定は下の値）、
          MB_TEST_USER_EMAIL（既定 viewer@example.com）、MB_TEST_USER_PASSWORD（既定は下の値）
この値は手元の検証環境だけで使う架空のもの。本番の値は使わない。
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

SITES = [("test-site-1", "http://localhost:3000"), ("test-site-2", "http://localhost:3001")]
EMAIL = os.environ.get("MB_TEST_ADMIN_EMAIL", "admin@example.com")
PASSWORD = os.environ.get("MB_TEST_ADMIN_PASSWORD", "test-admin-pass-1")
USER_EMAIL = os.environ.get("MB_TEST_USER_EMAIL", "viewer@example.com")
USER_PASSWORD = os.environ.get("MB_TEST_USER_PASSWORD", "test-user-pass-1")
GROUP = "検証の閲覧者"
# (Metabase での名前, ホスト名, DB 名, テーブル数)
DATABASES = [
    ("旧1（販売）", "data-old-1", "data_old_1", 4),
    ("旧2（在庫）", "data-old-2", "data_old_2", 2),
    ("旧3（人事）", "data-old-3", "data_old_3", 2),
    ("新1（販売）", "data-new-1", "data_new_1", 4),
    ("新2（在庫）", "data-new-2", "data_new_2", 2),
    ("新3（人事）", "data-new-3", "data_new_3", 2),
]


def call(base, method, path, body=None, session=None):
    req = urllib.request.Request(base + path, method=method)
    req.add_header("Content-Type", "application/json")
    if session:
        req.add_header("X-Metabase-Session", session)
    data = json.dumps(body).encode() if body is not None else None
    with urllib.request.urlopen(req, data, timeout=60) as r:
        text = r.read().decode()
        return json.loads(text) if text else None


def wait_healthy(base, timeout=600):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if call(base, "GET", "/api/health").get("status") == "ok":
                return
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            pass
        time.sleep(5)
    sys.exit(f"{base} が起動しません")


def setup_site(name, base):
    wait_healthy(base)
    props = call(base, "GET", "/api/session/properties")
    if props.get("setup-token") and not props.get("has-user-setup"):
        call(base, "POST", "/api/setup", {
            "token": props["setup-token"],
            "user": {"email": EMAIL, "password": PASSWORD, "first_name": "検証", "last_name": "管理者", "site_name": name},
            "prefs": {"site_name": name, "site_locale": "ja", "allow_tracking": False},
        })
        print(f"{name}: 管理者アカウントを作りました")
    session = call(base, "POST", "/api/session", {"username": EMAIL, "password": PASSWORD})["id"]
    try:
        register_and_wait(name, base, session)
    finally:
        # 途中で失敗してもセッションを残さない
        call(base, "DELETE", "/api/session", session=session)


def register_and_wait(name, base, session):
    existing = {d["name"]: d["id"] for d in call(base, "GET", "/api/database", session=session)["data"]}
    for db_name, host, dbname, _ in DATABASES:
        if db_name in existing:
            continue
        call(base, "POST", "/api/database", {
            "engine": "postgres",
            "name": db_name,
            "details": {"host": host, "port": 5432, "dbname": dbname, "user": "dbuser", "password": "dbpass", "ssl": False},
            "is_full_sync": True,
        }, session=session)
        print(f"{name}: {db_name} を登録しました")
    # 同期が終わる（テーブルの数がそろい、列まで読み終わる）まで待つ
    end = time.time() + 300
    while True:
        dbs = {d["name"]: d["id"] for d in call(base, "GET", "/api/database", session=session)["data"]}
        counts = {}
        for db_name, _, _, n in DATABASES:
            md = call(base, "GET", f"/api/database/{dbs[db_name]}/metadata", session=session)
            tables = md.get("tables", [])
            # テーブルの数がそろい、どのテーブルも列まで同期が済んでいること
            counts[db_name] = (len(tables), n, all(t.get("fields") for t in tables))
        if all(got >= want and fields for got, want, fields in counts.values()):
            break
        if time.time() > end:
            sys.exit(f"{name}: 同期が終わりません {counts}")
        time.sleep(5)
    uuid = call(base, "GET", "/api/session/properties", session=session).get("site-uuid") or "-"
    setup_viewer(name, base, session, dbs)
    print(f"{name}: 準備できました（{base}、site_uuid {uuid}）")
    for db_name, _, _, _ in DATABASES:
        print(f"  {db_name}: id {dbs[db_name]}、テーブル {counts[db_name][0]}")



def setup_viewer(name, base, session, dbs):
    """テスト用の一般ユーザーとグループを作る。権限はグループを作ったときにだけ付ける（付け替えの結合テストが動かした権限を、やり直しで戻さないため）"""
    groups = {g["name"]: g["id"] for g in call(base, "GET", "/api/permissions/group", session=session)}
    if GROUP not in groups:
        gid = call(base, "POST", "/api/permissions/group", {"name": GROUP}, session=session)["id"]
        graph = call(base, "GET", "/api/permissions/graph", session=session)
        none = {"data": {"schemas": "none", "native": "none"}}
        full = {"data": {"schemas": "all", "native": "write"}}
        all_users = [g["id"] for g in call(base, "GET", "/api/permissions/group", session=session) if g["name"] == "All Users"][0]
        groups_body = {
            str(all_users): {str(dbs[n]): none for n, _, _, _ in DATABASES},
            str(gid): {**{str(dbs[n]): full for n, _, _, _ in DATABASES if n.startswith("旧")}, **{str(dbs[n]): none for n, _, _, _ in DATABASES if n.startswith("新")}},
        }
        call(base, "PUT", "/api/permissions/graph", {"revision": graph["revision"], "groups": groups_body}, session=session)
        coll = call(base, "GET", "/api/collection/graph", session=session)
        call(base, "PUT", "/api/collection/graph", {"revision": coll["revision"], "groups": {str(gid): {"root": "read"}}}, session=session)
        groups[GROUP] = gid
        print(f"{name}: グループ「{GROUP}」を作り、旧 1〜3 の権限を付けました（All Users からは外しました）")
    users = {u["email"]: u["id"] for u in call(base, "GET", "/api/user", session=session)["data"]}
    if USER_EMAIL not in users:
        uid = call(base, "POST", "/api/user", {"first_name": "検証", "last_name": "閲覧者", "email": USER_EMAIL, "password": USER_PASSWORD}, session=session)["id"]
        call(base, "POST", "/api/permissions/membership", {"group_id": groups[GROUP], "user_id": uid}, session=session)
        print(f"{name}: テスト用の一般ユーザー {USER_EMAIL} を作りました")


if __name__ == "__main__":
    for site_name, url in SITES:
        setup_site(site_name, url)
