#!/usr/bin/env python3
"""動作確認手順（docs/tool/walkthrough.md、#86）で使うサンプルを、検証環境のサイト 1 に作る / 片付ける（標準ライブラリだけで動く）。

作るもの（名前はどれも「[練習]」で始まる）：
- コレクション「[練習] 月次の報告」
- 旧 1〜3 を使う質問 3 件（クエリビルダーで外部キーをたどる質問、SQL の質問、クエリビルダーの質問）
- 3 件を載せたダッシュボード「[練習] 月次のダッシュボード」
- 代表ダッシュボードの E2E の一覧 tool/work/e2e-dashboards.json（このダッシュボードだけを載せる。work/ はリポジトリに入らない）

使い方：  python3 sample.py           # 作る（前の [練習] は片付けてから作り直す）
          python3 sample.py --clean   # 片付ける
片付けでは、[練習] の質問・ダッシュボード・コレクションをアーカイブし、動作確認で登録したデータソース
「新1 の管理用 DB」（tool/register.example.json の 4 件目）を消す（検証環境の片付け。ツールの画面では外さない）。
setup.py を済ませてから流す。管理者のメールアドレスとパスワードは setup.py と同じ（環境変数で変えられる）。
"""
import json
import os
import sys

from setup import EMAIL, PASSWORD, call

BASE = "http://localhost:3000"
SITE = "test-site-1"
TAG = "[練習]"
REGISTERED = "新1 の管理用 DB"
E2E_LIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tool", "work", "e2e-dashboards.json")


def clean(session):
    for c in call(BASE, "GET", "/api/card", session=session):
        if c["name"].startswith(TAG) and not c["archived"]:
            call(BASE, "PUT", f"/api/card/{c['id']}", {"archived": True}, session=session)
    for d in call(BASE, "GET", "/api/dashboard", session=session):
        if d["name"].startswith(TAG):
            call(BASE, "PUT", f"/api/dashboard/{d['id']}", {"archived": True}, session=session)
    for c in call(BASE, "GET", "/api/collection", session=session):
        if str(c["name"]).startswith(TAG) and not c.get("archived"):
            call(BASE, "PUT", f"/api/collection/{c['id']}", {"archived": True}, session=session)
    for d in call(BASE, "GET", "/api/database", session=session)["data"]:
        if d["name"] == REGISTERED:
            call(BASE, "DELETE", f"/api/database/{d['id']}", session=session)
            print(f"登録したデータソース「{REGISTERED}」（ID {d['id']}）を消しました")
    print(f"{SITE}: {TAG} の質問・ダッシュボード・コレクションを片付けました")


def make(session):
    dbs = {d["name"]: d["id"] for d in call(BASE, "GET", "/api/database", session=session)["data"]}
    missing = [n for n in ("旧1（販売）", "旧2（在庫）", "旧3（人事）") if n not in dbs]
    if missing:
        sys.exit(f"{'・'.join(missing)} がありません。先に python3 setup.py を流してください")
    md = {n: call(BASE, "GET", f"/api/database/{dbs[n]}/metadata", session=session) for n in ("旧1（販売）", "旧3（人事）")}

    def table(db, name):
        return next(t for t in md[db]["tables"] if t["name"] == name)

    def field(t, name):
        return next(f["id"] for f in t["fields"] if f["name"] == name)

    col = call(BASE, "POST", "/api/collection", {"name": f"{TAG} 月次の報告", "color": "#509EE3"}, session=session)["id"]

    def card(name, db, query):
        body = {"name": f"{TAG} {name}", "display": "table", "visualization_settings": {}, "collection_id": col, "dataset_query": {"database": dbs[db], **query}}
        return call(BASE, "POST", "/api/card", body, session=session)["id"]

    orders, customers, employees = table("旧1（販売）", "orders"), table("旧1（販売）", "customers"), table("旧3（人事）", "employees")
    c1 = card("都道府県ごとの注文数", "旧1（販売）", {"type": "query", "query": {
        "source-table": orders["id"], "aggregation": [["count"]],
        "breakout": [["field", field(customers, "prefecture"), {"source-field": field(orders, "customer_id")}]]}})
    c2 = card("在庫の明細", "旧2（在庫）", {"type": "native", "native": {"query": "SELECT * FROM inventory.stock ORDER BY 1"}})
    c3 = card("部署ごとの人数", "旧3（人事）", {"type": "query", "query": {
        "source-table": employees["id"], "aggregation": [["count"]], "breakout": [["field", field(employees, "department_id"), None]]}})
    dash = call(BASE, "POST", "/api/dashboard", {"name": f"{TAG} 月次のダッシュボード", "collection_id": col}, session=session)["id"]
    cards = [(c1, 0, 0), (c2, 0, 8), (c3, 5, 0)]
    call(BASE, "PUT", f"/api/dashboard/{dash}", {"tabs": [], "dashcards": [
        {"id": -(i + 1), "card_id": c, "row": r, "col": x, "size_x": 8, "size_y": 5, "parameter_mappings": [], "visualization_settings": {}}
        for i, (c, r, x) in enumerate(cards)]}, session=session)

    os.makedirs(os.path.dirname(E2E_LIST), exist_ok=True)
    with open(E2E_LIST, "w", encoding="utf-8") as f:
        json.dump({"kind": "metabase-e2e-dashboards", "version": 1, "sites": [{"name": SITE, "url": BASE, "dashboards": [dash]}]}, f, ensure_ascii=False, indent=2)
    print(f"{SITE}: サンプルを作りました（コレクション ID {col}、質問 ID {c1}・{c2}・{c3}、ダッシュボード ID {dash}）")
    print(f"代表ダッシュボードの一覧を書きました：tool/work/e2e-dashboards.json")


if __name__ == "__main__":
    session = call(BASE, "POST", "/api/session", {"username": EMAIL, "password": PASSWORD})["id"]
    clean(session)
    if "--clean" not in sys.argv[1:]:
        make(session)
