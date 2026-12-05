# ---------------------------------------------------------------------------
# 実行部分（#43）。ここから下は、どのスクリプトでも同じ。計画は上の PAYLOAD にある。
# 送り方は画面の実行器（tool/src/api/executor.ts の runPlan）と同じにする。形の説明は docs/tool/execution-plan.md、
# 使い方は docs/tool/script.md。Python 3.9 以降の標準ライブラリだけで動く。
# ---------------------------------------------------------------------------

import argparse
import glob
import json
import os
import re
import signal
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

RESULT_KIND = "metabase-script-result"
TIMEOUT = 10 * 60  # 1 回の呼び出しを待つ秒数


class Stop(Exception):
    """途中で止める（Ctrl-C）"""


class Refused(Exception):
    """送る前に止める（サイトが違う、もう送った、環境変数がない）。何も送っていない"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def err_text(e):
    return str(e) if str(e) else e.__class__.__name__


# ---- Metabase の口 ----------------------------------------------------------


class MetabaseError(Exception):
    def __init__(self, message, status=0):
        super().__init__(message)
        self.status = status


class Metabase:
    def __init__(self, url, headers, secrets=None):
        self.url = url.rstrip("/")
        self.headers = headers
        # エラー文から伏せる値（パスワード・API キー・セッション）。名前は何でもよい
        self.secrets = dict(secrets or {})

    def call(self, method, path, body=None):
        try:
            return self._call(method, path, body)
        except MetabaseError as e:
            raise MetabaseError(mask_secrets(str(e), self.secrets), e.status)

    def _call(self, method, path, body=None):
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers = dict(self.headers)
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.url + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
                text = res.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            text = e.read().decode("utf-8", "replace")
            msg = text[:300]
            try:
                j = json.loads(text)
                if isinstance(j, dict):
                    if j.get("message"):
                        msg = j["message"]
                    elif isinstance(j.get("error"), str):
                        msg = j["error"]
                    elif j.get("errors"):
                        msg = json.dumps(j["errors"], ensure_ascii=False)[:300]
            except ValueError:
                pass
            if e.code == 401:
                msg = "ログインが切れたか、API キーが正しくありません"
            raise MetabaseError("{} {} が失敗しました（{}）：{}".format(method, path, e.code, msg), e.code)
        except (urllib.error.URLError, OSError) as e:
            raise MetabaseError("{} {} を送れませんでした（{}）。Metabase に反映されたかは分かりません".format(method, path, err_text(e)))
        try:
            return json.loads(text) if text else None
        except ValueError:
            raise MetabaseError("{} {} の応答が JSON ではありません：{}".format(method, path, text[:300]))

    def run_card(self, card_id):
        try:
            r = self.call("POST", "/api/card/{}/query".format(card_id), {}) or {}
            out = {"status": r.get("status") or "error", "rowCount": r.get("row_count") or 0}
            if r.get("error"):
                out["error"] = str(r["error"])
            return out
        except MetabaseError as e:
            return {"status": "error", "rowCount": 0, "error": str(e)}


def connect(url, secrets):
    """環境変数でつなぐ。MB_API_KEY があれば API キー（v0.49 以降）、なければ MB_USER・MB_PASSWORD でログインする。
    つないだら、だれでつないだか（GET /api/user/current）を読み、管理者でなければ止める（S13）"""
    key = os.environ.get("MB_API_KEY")
    if key:
        mb = Metabase(url, {"x-api-key": key}, dict(secrets, MB_API_KEY=key))
    else:
        user, password = os.environ.get("MB_USER"), os.environ.get("MB_PASSWORD")
        if not user or not password:
            raise Refused("環境変数 MB_USER と MB_PASSWORD（作業用管理者のメールアドレスとパスワード）を設定してください")
        anon = Metabase(url, {}, dict(secrets, MB_PASSWORD=password))
        try:
            r = anon.call("POST", "/api/session", {"username": user, "password": password})
        except MetabaseError as e:
            if e.status in (400, 401):
                raise Refused("ログインできませんでした。MB_USER と MB_PASSWORD を確かめてください（何度も間違えると、しばらくログインできなくなります）")
            raise
        if not isinstance(r, dict) or not r.get("id"):
            raise Refused("ログインの応答にセッション ID がありません")
        mb = Metabase(url, {"X-Metabase-Session": r["id"]}, dict(anon.secrets, session=str(r["id"])))
    try:
        # site-uuid（GET /api/session/properties）は、つながっていなくても読めるので、ここでつながったかを確かめる
        try:
            u = mb.call("GET", "/api/user/current")
        except MetabaseError as e:
            if key and e.status in (401, 403):
                raise Refused("API キーでつなげませんでした。MB_API_KEY を確かめてください")
            raise
        if not isinstance(u, dict) or not u.get("is_superuser"):
            raise Refused("管理者ではありません。管理者グループのアカウントでつないでください")
    except (Refused, MetabaseError):
        logout(mb)
        raise
    if key:
        label = u.get("common_name") or u.get("email") or os.environ.get("MB_API_KEY_LABEL") or "API キー"
        return mb, {"via": "api-key", "label": label}
    return mb, {"via": "session", "email": u.get("email") or os.environ.get("MB_USER")}


def logout(mb):
    if "X-Metabase-Session" in mb.headers:
        try:
            mb.call("DELETE", "/api/session")
        except (MetabaseError, OSError):
            pass  # 期限が来れば消える


# ---- 計画を送るのに使う、送らずに決められる部分（core/execplan.ts と同じ） ----------------


def is_ref(x):
    return isinstance(x, dict) and isinstance(x.get("$ref"), str) and isinstance(x.get("$path"), list)


def is_entries(x):
    return isinstance(x, dict) and len(x) == 1 and isinstance(x.get("$entries"), list)


def is_secret(x):
    return isinstance(x, dict) and len(x) == 1 and isinstance(x.get("$secret"), str)


def resolve_refs(v, results):
    if is_ref(v):
        st = results.get(v["$ref"])
        if not st or not st["ok"]:
            raise ValueError("{} の結果がないので、送れません".format(v["$ref"]))
        x = st["result"]
        for k in v["$path"]:
            if isinstance(x, dict) and k in x:
                x = x[k]
            elif isinstance(x, list) and isinstance(k, int) and 0 <= k < len(x):
                x = x[k]
            else:
                x = None
            if x is None:
                break
        if x is None:
            raise ValueError("{} の結果に {} がありません".format(v["$ref"], ".".join(str(p) for p in v["$path"])))
        return x
    if is_entries(v):
        out = {}
        for k, e in v["$entries"]:
            key = k if isinstance(k, str) else resolve_refs(k, results)
            if isinstance(key, bool) or not isinstance(key, (str, int)):
                raise ValueError("項目名に使える値ではないので、送れません")
            out[str(key)] = resolve_refs(e, results)
        return out
    if isinstance(v, list):
        return [resolve_refs(e, results) for e in v]
    if isinstance(v, dict):
        return {k: resolve_refs(e, results) for k, e in v.items()}
    return v


def resolve_path(path, results):
    out = []
    for p in path:
        if isinstance(p, str):
            out.append(p)
            continue
        v = resolve_refs(p, results)
        if isinstance(v, bool) or not isinstance(v, (str, int, float)):
            raise ValueError("{} の結果の {} が宛先に使える値ではないので、送れません".format(p["$ref"], ".".join(str(x) for x in p["$path"])))
        out.append(str(v))
    return "".join(out)


def fill_secrets(v, secrets):
    if is_secret(v):
        x = secrets.get(v["$secret"])
        if not x:
            raise ValueError("パスワード（{}）が渡されていないので、送れません".format(v["$secret"]))
        return x
    if isinstance(v, list):
        return [fill_secrets(e, secrets) for e in v]
    if isinstance(v, dict):
        return {k: fill_secrets(e, secrets) for k, e in v.items()}
    return v


def secret_names(v, out):
    if is_secret(v):
        out.add(v["$secret"])
    elif isinstance(v, list):
        for e in v:
            secret_names(e, out)
    elif isinstance(v, dict):
        for e in v.values():
            secret_names(e, out)
    return out


def mask_secrets(text, secrets):
    forms = set()
    for x in secrets.values():
        if x:
            forms.update([x, json.dumps(x, ensure_ascii=False)[1:-1], urllib.parse.quote(x, safe="-_.!~*'()")])
    forms = sorted(forms, key=len, reverse=True)
    for x in forms:
        text = text.replace(x, "****")
    for x in forms:
        for n in range(min(len(x) - 1, len(text)), 0, -1):
            if text.endswith(x[:n]):
                text = text[: len(text) - n] + "****"
                break
    return text


def skip_reason(step, results, keys):
    for g in step.get("skipIf") or []:
        failed = [label for k, label in g["on"].items() if k not in keys or (k in results and not results[k]["ok"])]
        if failed:
            return {"message": None if g["message"] is None else g["message"].replace("{failed}", "、".join(failed))}
    return None


def _id_of(x):
    return x.get("id") if isinstance(x, dict) else None


def _is_matcher(x, key):
    return isinstance(x, dict) and len(x) == 1 and key in x


def _only_absent(v, absent):
    if isinstance(v, str):
        return v in absent
    return isinstance(v, dict) and len(v) > 0 and all(_only_absent(x, absent) for x in v.values())


_MISSING = object()


def _same_prim(a, b):
    # JSON の数・文字列・真偽・null を比べる（True と 1、1 と "1" を同じにしない。1 と 1.0 は同じ）
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    return type(a) is type(b) and not isinstance(a, (dict, list)) and a == b


def contains(actual, expected, loose=1, absent=(), depth=0):
    if _is_matcher(expected, "$ci"):
        return isinstance(actual, str) and isinstance(expected["$ci"], str) and actual.lower() == expected["$ci"].lower()
    if _is_matcher(expected, "$any"):
        if not isinstance(expected["$any"], list):
            return False
        if actual is _MISSING:
            return None in expected["$any"]
        return any(_same_prim(x, actual) for x in expected["$any"])
    if _is_matcher(expected, "$set"):
        want = expected["$set"]
        if not isinstance(want, list) or not isinstance(actual, list) or len(actual) != len(want):
            return False
        fits = [[contains(a, e, loose, absent, depth) for a in actual] for e in want]
        owner = [-1] * len(actual)

        def take(i, seen):
            for j in range(len(actual)):
                if fits[i][j] and not seen[j]:
                    seen[j] = True
                    if owner[j] < 0 or take(owner[j], seen):
                        owner[j] = i
                        return True
            return False

        return all(take(i, [False] * len(actual)) for i in range(len(want)))
    if _is_matcher(expected, "$part"):
        want = expected["$part"]
        if not isinstance(want, dict) or not isinstance(actual, dict):
            return False
        return all(contains(actual.get(k, _MISSING), v, loose, absent, depth + 1) for k, v in want.items())
    if actual is _MISSING:
        return len(absent) > 0 and _only_absent(expected, absent)
    if isinstance(expected, list):
        if not isinstance(actual, list) or len(actual) != len(expected):
            return False
        ids = [_id_of(e) for e in expected]
        by_id = len(expected) > 0 and all(isinstance(i, (int, str)) and not isinstance(i, bool) for i in ids) and len(set(ids)) == len(ids)
        if by_id:
            return all(contains(next((a for a in actual if _same_prim(_id_of(a), _id_of(e))), _MISSING), e, loose, absent, depth) for e in expected)
        return all(contains(actual[i], e, loose, absent, depth) for i, e in enumerate(expected))
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return False
        if not all(contains(actual.get(k, _MISSING), v, loose, absent, depth + 1) for k, v in expected.items()):
            return False
        if depth < loose:
            return True
        return all(k in expected or (len(absent) > 0 and _only_absent(v, absent)) for k, v in actual.items())
    return _same_prim(expected, actual)


def done_result(check, res, has):
    loose, absent = check.get("loose", 1), check.get("absent") or []
    if "list" not in check:
        return {"result": res} if contains(res, has, loose, absent) else None
    x = res
    for k in check["list"]:
        if isinstance(x, dict) and k in x:
            x = x[k]
        else:
            x = res if isinstance(res, list) else None
            break
    if not isinstance(x, list):
        return None
    for e in x:
        if contains(e, has, loose, absent):
            return {"result": e}
    return None


def check_done(mb, check, results):
    try:
        res = mb.call("GET", resolve_path(check["path"], results))
        return done_result(check, res, resolve_refs(check["has"], results))
    except (MetabaseError, ValueError) as e:
        return {"unknown": err_text(e)}


def counts(step):
    return step.get("item") is not None and not step.get("quiet")


def created_id(step, res):
    if (step.get("created") or step.get("idFromResult")) and isinstance(res, dict) and isinstance(res.get("id"), int) and not isinstance(res.get("id"), bool):
        return res["id"]
    return None


def run_cards(mb, cards, label, state):
    out = {}
    for i, c in enumerate(cards):
        if state["stop"]:
            break
        print("  {}：{} / {}  {}".format(label, i + 1, len(cards), c["name"]), flush=True)
        out[c["id"]] = mb.run_card(c["id"])
    return out


def compare_runs(cards, before, after):
    rows = []
    for c in cards:
        b, a = before.get(c["id"]), after.get(c["id"])
        same = bool(b) and bool(a) and b["status"] == a["status"] and b["rowCount"] == a["rowCount"]
        rows.append({"id": c["id"], "name": c["name"], "before": b, "after": a, "same": same})
    return rows


def run_plan(mb, plan, before, secrets, state):
    """画面の runPlan と同じ。失敗してもほかは続ける（R2）。state["stop"] が立ったら、次の呼び出しの前で止める"""
    items, created, results = [], [], {}
    keys = set(s["key"] for s in plan["steps"])
    total = len([s for s in plan["steps"] if counts(s)])
    done = 0
    stopped = False
    started = now()
    for s in plan["steps"]:
        if state["stop"]:
            stopped = True
            break
        if counts(s):
            done += 1
            print("  {}：{} / {}".format(s["phase"], done, total), flush=True)
        item = None
        if s.get("item"):
            item = dict(s["item"])
            if is_ref(item["id"]):
                try:
                    v = resolve_refs(item["id"], results)
                    item["id"] = v if isinstance(v, (int, str)) and not isinstance(v, bool) else "-"
                except ValueError:
                    item["id"] = "-"
        skip = skip_reason(s, results, keys)
        if skip:
            results[s["key"]] = {"ok": False}
            if item and skip["message"] is not None:
                items.append(dict(item, ok=False, error=skip["message"]))
            continue
        req = s.get("request")
        if not req:
            p = s.get("preset") or {"ok": False, "error": "送る中身がありません"}
            results[s["key"]] = {"ok": True, "result": p["result"]} if p["ok"] else {"ok": False}
            if item and not s.get("quiet"):
                items.append(dict(item, ok=True) if p["ok"] else dict(item, ok=False, error=p["error"]))
            continue
        already = check_done(mb, s["doneIf"], results) if s.get("doneIf") else None
        if state["stop"]:
            stopped = True
            break
        if already and "unknown" in already and req["method"] == "POST":
            results[s["key"]] = {"ok": False}
            if item:
                items.append(dict(item, ok=False, error="もう作ってあるかを確かめられなかったので、二重に作らないよう送りませんでした（{}）".format(mask_secrets(already["unknown"], secrets))))
            continue
        if already and "result" in already:
            results[s["key"]] = {"ok": True, "result": already["result"]}
            cid = created_id(s, already["result"])
            if s.get("created") and cid is not None:
                created.append({"kind": s["created"]["kind"], "id": cid, "name": s["created"]["name"]})
            if item and not s.get("quiet"):
                row = dict(item)
                if cid is not None:
                    row["id"] = cid
                if s.get("okName"):
                    row["name"] = s["okName"]
                row.update(ok=True, done=True)
                items.append(row)
            continue
        try:
            path = resolve_path(req["path"], results)
            body = fill_secrets(resolve_refs(req["body"], results), secrets) if "body" in req else None
            res = mb.call(req["method"], path, body)
            results[s["key"]] = {"ok": True, "result": res}
            cid = created_id(s, res)
            if s.get("created") and cid is not None:
                created.append({"kind": s["created"]["kind"], "id": cid, "name": s["created"]["name"]})
            if item and not s.get("quiet"):
                row = dict(item)
                if cid is not None:
                    row["id"] = cid
                if s.get("okName"):
                    row["name"] = s["okName"]
                row["ok"] = True
                items.append(row)
        except (MetabaseError, ValueError) as e:
            results[s["key"]] = {"ok": False}
            if item:
                items.append(dict(item, ok=False, error=mask_secrets(err_text(e), secrets)))
    stopped = stopped or state["stop"]
    cards = plan["runAfter"]["cards"]
    after = {} if stopped else run_cards(mb, cards, plan["runAfter"]["label"], state)
    stopped = stopped or state["stop"]
    log = {"items": items, "runs": [] if stopped else compare_runs(cards, before, after), "total": total, "stopped": stopped}
    if created:
        log["created"] = created
    log["startedAt"] = started
    log["finishedAt"] = now()
    return log


# ---- 送る前の確かめと記録 ----------------------------------------------------------


def site_label(site):
    return "{}「{}」（{}）".format(site.get("environment") or "", site["name"], site["url"])


def check_site(mb, site):
    """つないだ Metabase が計画のサイトと同じかを確かめる（F-6・S12）"""
    props = mb.call("GET", "/api/session/properties") or {}
    uuid = props.get("site-uuid") or None
    if site.get("uuid"):
        if not uuid:
            raise Refused("つないだ Metabase の site-uuid が取れないので、計画のサイト {} と同じか確かめられません".format(site_label(site)))
        if uuid != site["uuid"]:
            raise Refused("つないだ Metabase は、計画のサイト {} とは別の Metabase です（site-uuid が違います）".format(site_label(site)))
    elif mb.url.rstrip("/") != site["url"].rstrip("/"):
        raise Refused("つないだ URL（{}）が、計画のサイト {} の URL と違います".format(mb.url, site_label(site)))
    return uuid


def same_site(a, b):
    """同じサイトか（core/guards.ts の sameSite と同じ）。どちらにも site-uuid があれば site-uuid で、なければ URL で決める"""
    if not a.get("url") or not b.get("url"):
        return False
    if a.get("uuid") and b.get("uuid"):
        return a["uuid"] == b["uuid"]
    return a["url"].rstrip("/") == b["url"].rstrip("/")


def check_records_dir(records_dir):
    if not os.path.isdir(records_dir):
        raise Refused("実行記録を置くフォルダ {} がありません".format(records_dir))
    if not os.access(records_dir, os.W_OK):
        raise Refused("実行記録を置くフォルダ {} に書き込めません".format(records_dir))


def previous_runs(records_dir, payload, uuid):
    """同じ計画を同じサイトで、同じ種類（付け替え・元に戻す・登録）で送った記録（二重実行の防止）"""
    found = []
    for path in sorted(glob.glob(os.path.join(records_dir, "*.json"))):
        try:
            with open(path, encoding="utf-8") as f:
                r = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(r, dict) or r.get("kind") != RESULT_KIND or r.get("planId") != payload["planId"] or r.get("purpose") != payload["purpose"]:
            continue
        if same_site(r.get("site") or {}, {"uuid": uuid, "url": payload["site"]["url"]}):
            found.append(path)
    return found


def safe_name(s):
    return re.sub(r"[^0-9A-Za-z_.\-]+", "_", s)


def write_record(records_dir, payload, uuid, executor, log):
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = os.path.join(records_dir, "script-result-{}-{}-{}.json".format(safe_name(payload["site"]["name"]), payload["purpose"], stamp))
    record = {
        "kind": RESULT_KIND,
        "version": 1,
        "createdAt": now(),
        "site": {"name": payload["site"]["name"], "uuid": uuid, "url": payload["site"]["url"]},
        "executor": executor,
        "purpose": payload["purpose"],
        "planId": payload["planId"],
        "planCreatedAt": payload["createdAt"],
        "results": log,
    }
    if payload.get("backup"):
        # 書き換える前の記録に結果を足したもの。画面の「元に戻す」で読み込める（付け替えなら results、元に戻すなら rollback）
        record["backup"] = dict(payload["backup"], **{"rollback" if payload["purpose"] in ("rollback", "change-rollback") else "results": log})
    with open(path, "w", encoding="utf-8") as f:
        json.dump(record, f, ensure_ascii=False, indent=2)
    return path


PURPOSE = {"execute": "付け替え", "rollback": "元に戻す", "register": "データソースの登録", "change": "変更（F-4）", "change-rollback": "変更を元に戻す（F-4）"}


def main(argv=None):
    payload = PAYLOAD
    plan = payload["plan"]
    site = payload["site"]
    ap = argparse.ArgumentParser(description="{}（サイト {}）。Metabase に書き込みます".format(PURPOSE.get(payload["purpose"], payload["purpose"]), site["name"]))
    ap.add_argument("--site", help="書き込む先のサイト名。打つ代わりに渡す（計画のサイト名と同じでなければ送らない。本番のサイトでは使えない）")
    ap.add_argument("--records", help="実行記録を置くフォルダ（既定：このスクリプトと同じフォルダ）")
    ap.add_argument("--url", help="つなぐ URL（既定：環境変数 MB_URL、なければ計画のサイトの URL）")
    a = ap.parse_args(argv)
    records_dir = a.records or os.path.dirname(os.path.abspath(__file__))
    url = a.url or os.environ.get("MB_URL") or site["url"]

    print("書き込む先：{}".format(site_label(site)))
    print("内容：{}（呼び出し {} 件、計画の指紋 {}、計画を作った日時 {}）".format(PURPOSE.get(payload["purpose"], payload["purpose"]), len(plan["steps"]), payload["planId"], payload["createdAt"]))
    names = set()
    for s in plan["steps"]:
        if s.get("request") and "body" in s["request"]:
            secret_names(s["request"]["body"], names)
    # 元に戻せない呼び出し（削除など）が入った計画は、1 件も送らない（core/execplan.ts の irreversibleStop と同じ。4-2）
    bad = [s["key"] for s in plan["steps"] if s.get("request") and s["request"].get("method") not in ("GET", "POST", "PUT")]
    if bad:
        print("止めました：元に戻せない呼び出し（{}）が入っているので、送りません（何も送っていません）".format("、".join(bad)), file=sys.stderr)
        return 2
    missing = sorted(n for n in names if not os.environ.get(n))
    if missing:
        print("止めました：パスワードの環境変数 {} を設定してください（何も送っていません）".format("、".join(missing)), file=sys.stderr)
        return 2
    secrets = {n: os.environ[n] for n in names}
    # エラー文から伏せる値。計画のパスワードに、つなぐときのパスワード・API キー・セッションを足していく
    masked = dict(secrets)
    for n in ("MB_PASSWORD", "MB_API_KEY"):
        if os.environ.get(n):
            masked[n] = os.environ[n]

    mb = None
    state = {"stop": False, "writing": False}
    try:
        if a.site is not None and site.get("environment") != "検証":
            # 履歴や手順書の写しから、打たずに本番へ流せてしまわないように（F-6）。環境区分は「検証」か「本番」。
            # ほかの値（壊れた・書き換えた PAYLOAD）でも止める側に倒す
            raise Refused("本番のサイトでは --site を使えません（検証のサイトでだけ使えます）。流したときにサイト名を打ってください")
        check_records_dir(records_dir)
        mb, executor = connect(url, secrets)
        masked.update(mb.secrets)
        uuid = check_site(mb, site)
        prev = previous_runs(records_dir, payload, uuid)
        if prev:
            raise Refused("この計画は、このサイトでもう送っています（記録：{}）。もう一度送るときは、記録を確かめてから別のフォルダへ移してください".format("、".join(prev)))
        typed = a.site
        if typed is None:
            typed = input("書き込む先のサイト名を打ってください（{}）：".format(site["name"])).strip()
        if typed != site["name"]:
            raise Refused("サイト名が違います（打ったもの：{}）".format(typed))

        def on_sigint(_sig, _frame):
            if state["stop"]:
                raise KeyboardInterrupt
            state["stop"] = True
            print("\n止めます。いま送っている呼び出しが終わったら止めます（もう一度押すと、すぐに止めます）", flush=True)

        signal.signal(signal.SIGINT, on_sigint)
        cards = plan["runAfter"]["cards"]
        if payload["purpose"] == "rollback":
            # 元に戻すときの「前」は、記録にある書き換える前の実行結果（画面の rollback と同じ。直前には実行しない）
            before = {int(k): v for k, v in (payload.get("before") or {}).items()}
        else:
            print("送る前の実行：{} 件".format(len(cards)), flush=True)
            before = run_cards(mb, cards, "前の実行", state)
        state["writing"] = True
        log = run_plan(mb, plan, before, secrets, state)
        if log["stopped"] and len(log["items"]) == 0:
            # まだ何も書き込んでいないので、記録は書かずにやり直せるようにする（画面と同じ）
            print("書き込む前に止めました。何も書き込んでいません", file=sys.stderr)
            return 130
        path = write_record(records_dir, payload, uuid, executor, log)
        failed = [i for i in log["items"] if not i["ok"]]
        skipped = [i for i in log["items"] if i.get("done")]
        differ = [r for r in log["runs"] if not r["same"]]
        print("記録：{}".format(path))
        print("送った {} 件（うち済んでいた {} 件）、失敗 {} 件、結果が変わった質問 {} 件{}".format(len(log["items"]), len(skipped), len(failed), len(differ), "、途中で止めました" if log["stopped"] else ""))
        for i in failed:
            print("  失敗：{} {} {}：{}".format(i["kind"], i["id"], i["name"], i.get("error", "")))
        if log["stopped"]:
            return 130
        return 1 if failed else 0
    except Refused as e:
        print("止めました：{}。何も送っていません".format(e), file=sys.stderr)
        return 2
    except (MetabaseError, EOFError, OSError) as e:
        print("止めました：{}{}".format(mask_secrets(err_text(e), masked), "" if state["writing"] else "。何も送っていません"), file=sys.stderr)
        return 1 if state["writing"] else 2
    except KeyboardInterrupt:
        if not state["writing"]:
            print("\n送る前に止めました。何も送っていません", file=sys.stderr)
        else:
            print("\nすぐに止めました。送っている途中の呼び出しが Metabase に反映されたかは分かりません。実行記録は書いていません。もう一度流すと、済んでいるものを飛ばして続きから送ります", file=sys.stderr)
        return 130
    finally:
        if mb is not None:
            logout(mb)


if __name__ == "__main__":
    sys.exit(main())
