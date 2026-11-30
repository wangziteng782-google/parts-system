"""门户功能全量回归：登录/字段白名单/会话隔离/域名隔离/内部回归/价格一致性。

用法：python jobs/selftest_portal.py
只连本地测试库，发现指向正式库会直接退出。不启浏览器、不启新服务、不装新依赖。
"""
import asyncio
import json
import os
import sys
from pathlib import Path

# 脚本在 jobs/ 下，包在上一级
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("JWT_SECRET_KEY", "selftest-only-secret-key-0123456789")
os.environ["PARTS_PORTAL_HOSTS"] = "portal.test.local"

from parts_system.config import DB_CONFIG

if DB_CONFIG["host"] not in {"localhost", "127.0.0.1"}:
    print(f"拒绝执行：DB host={DB_CONFIG['host']}")
    sys.exit(2)

from parts_system.application import app
from parts_system.model import get_db
from parts_system.model.migration import ensure_portal_users_table
from parts_system.portal_policy import PORTAL_QUOTE_FIELDS
from parts_system.util.portal_password import hash_password

U, P = "13800009999", "Selftest!2026"  # 门户用手机号登录，username 列存的就是手机号
PORTAL_HOST, INTERNAL_HOST, LOCAL = "portal.test.local", "cpwh.yitikeji.com", "127.0.0.1"
PRICE_KEYS = ["display_price", "display_price_min", "display_price_max", "display_type",
              "no_tax_price", "special_price", "general_price",
              "has_any_price", "has_nonzero_price"]
QUOTE_KEYS = ["no_tax_price", "special_invoice_price", "general_invoice_price",
              "special_invoice_available", "general_invoice_available"]


async def _call(method, path, body=None, cookies=None, host=LOCAL):
    query = ""
    if "?" in path:
        path, query = path.split("?", 1)
    raw = [(b"host", host.encode())]
    if cookies:
        raw.append((b"cookie", "; ".join(f"{k}={v}" for k, v in cookies.items()).encode()))
    payload = b""
    if body is not None:
        payload = json.dumps(body).encode()
        raw += [(b"content-type", b"application/json"),
                (b"content-length", str(len(payload)).encode())]
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
             "method": method, "scheme": "https", "path": path, "raw_path": path.encode(),
             "query_string": query.encode(), "root_path": "", "headers": raw,
             "client": ("127.0.0.1", 1), "server": (host, 443)}
    st = {"sent": False}

    async def receive():
        if st["sent"]:
            return {"type": "http.disconnect"}
        st["sent"] = True
        return {"type": "http.request", "body": payload, "more_body": False}

    chunks, start = [], {}

    async def send(m):
        if m["type"] == "http.response.start":
            start["status"], start["headers"] = m["status"], m.get("headers", [])
        elif m["type"] == "http.response.body":
            chunks.append(m.get("body", b""))

    await app(scope, receive, send)
    return (start.get("status", 0),
            {k.decode().lower(): v.decode() for k, v in start.get("headers", [])},
            b"".join(chunks))


def call(*a, **kw):
    return asyncio.run(_call(*a, **kw))


def to_json(body):
    return json.loads(body.decode("utf-8", "replace"))


fails = []


def check(name, ok, detail=""):
    print(("  OK   " if ok else "  FAIL ") + name + ("" if ok else f"  <- {detail}"))
    if not ok:
        fails.append(name)


def section(title):
    print(f"\n--- {title} ---")


conn = get_db()
ensure_portal_users_table(conn)
cur = conn.cursor()
cur.execute("DELETE FROM portal_users WHERE username=%s", (U,))
cur.execute("INSERT INTO portal_users (username, display_name, password_hash, is_active) "
            "VALUES (%s,%s,%s,1)", (U, "全量自检", hash_password(P)))
conn.commit()
conn.close()

try:
    section("门户登录与页面")
    st, hd, _ = call("GET", "/portal/sales")
    check("未登录跳登录页", st == 303 and "/portal/login" in hd.get("location", ""),
          f"{st} {hd.get('location')}")
    check("登录页 200", call("GET", "/portal/login")[0] == 200)

    st, _, b = call("POST", "/api/portal/login", {"username": U, "password": "bad"})
    check("错误密码 401", st == 401, st)
    st, _, b = call("POST", "/api/portal/login", {"username": "13900001111", "password": "x"})
    check("未注册手机号提示一致", to_json(b).get("detail") == "手机号或密码错误", b[:60])
    st, _, b = call("POST", "/api/portal/login", {"username": "123", "password": "x"})
    check("非手机号 400", st == 400, st)

    st, hd, b = call("POST", "/api/portal/login", {"username": U, "password": P})
    check("登录成功 200", st == 200, b[:80])
    sc = hd.get("set-cookie", "")
    check("cookie HttpOnly+Secure+SameSite",
          all(x in sc.lower() for x in ("httponly", "secure", "samesite=lax")), sc[:110])
    cookies = {}
    for piece in sc.split(","):
        pk = piece.strip().split(";")[0]
        if pk.startswith("parts_portal_session="):
            cookies = {"parts_portal_session": pk.split("=", 1)[1]}

    st, _, b = call("GET", "/portal/sales", cookies=cookies)
    html = b.decode("utf-8", "replace")
    check("门户页 200", st == 200, st)
    check("无询价入口", "salesDetailInquiryButton" not in html)
    check("无反馈弹窗", "salesFeedbackOverlay" not in html)
    check("不加载 sales-inquiry.js", "sales-inquiry.js" not in html)
    check("view-mode=portal", 'data-view-mode="portal"' in html)
    check("api-base 指门户", 'data-api-base="/api/portal"' in html)
    check("详情页无退出按钮", 'sales-detail-actions' not in html)
    check("顶栏有退出按钮", 'id="portalLogoutButton"' in html)
    check("退出按钮在名称右边", html.find('salesUserName') < html.find('portalLogoutButton'))
    check("退出接口地址已配置", 'data-logout-api="/api/portal/logout"' in html)

    section("字段白名单")
    st, _, b = call("GET", "/api/portal/products?keyword=&page=1&page_size=20", cookies=cookies)
    d = to_json(b)
    items = d["items"]
    print(f"       total={d['total']} items={len(items)}")
    check("无 updater/filler", not (set(items[0]) & {"updater", "filler"}),
          set(items[0]) & {"updater", "filler"})
    check("有 variant_combinations", "variant_combinations" in items[0], sorted(items[0]))
    withc = [i for i in items if i.get("variant_combinations")]
    check("规格组合有内容", len(withc) > 0, len(withc))
    if withc:
        ck = set(withc[0]["variant_combinations"][0])
        check("规格组合字段安全",
              not (ck & {"supplier", "purchase_shipping", "invoice_company", "tax_rate"}), ck)

    q = to_json(call("GET", f"/api/portal/parts/{items[0]['id']}/variant-quotes",
                     cookies=cookies)[2])
    check("multiplier 为 None", q.get("multiplier") is None, q.get("multiplier"))
    if q.get("items"):
        qk = set(q["items"][0])
        bad = qk & {"supplier", "purchase_shipping", "invoice_company",
                    "tax_rate", "update_time", "is_external_visible"}
        check("报价无成本侧字段", not bad, bad)
        check("报价保留发货地", "shipping_origin" in qk, sorted(qk))

    section("会话隔离")
    from parts_system.auth import _decode_portal_session, _decode_session
    tok = cookies.get("parts_portal_session", "")
    try:
        _decode_session(tok)
        check("门户 token 内部不认", False, "解析成功")
    except Exception:
        check("门户 token 内部不认", True)
    import jwt as _jwt
    from parts_system.auth import JWT_ALGORITHM, SESSION_SECRET_KEY
    fake = _jwt.encode({"token_type": "parts_system_session", "user_id": 1,
                        "iat": 1700000000, "exp": 9999999999},
                       SESSION_SECRET_KEY, algorithm=JWT_ALGORITHM)
    try:
        _decode_portal_session(fake)
        check("内部 token 门户不认", False, "解析成功")
    except Exception:
        check("内部 token 门户不认", True)

    section("域名隔离")
    check("门户域名封 /sales", call("GET", "/sales", host=PORTAL_HOST)[0] == 403)
    check("门户域名封 /goods", call("GET", "/goods", host=PORTAL_HOST)[0] == 403)
    check("门户域名封 /api/sales", call("GET", "/api/sales/products", host=PORTAL_HOST)[0] == 403)
    check("门户域名封 /docs", call("GET", "/docs", host=PORTAL_HOST)[0] == 403)
    check("门户域名通 /portal/login", call("GET", "/portal/login", host=PORTAL_HOST)[0] == 200)
    check("门户域名通静态", call("GET", "/static/css/portal.css", host=PORTAL_HOST)[0] == 200)
    check("内部域名 /sales 正常", call("GET", "/sales", host=INTERNAL_HOST)[0] == 200)
    check("内部域名 /goods 正常", call("GET", "/goods", host=INTERNAL_HOST)[0] == 200)

    section("内部回归")
    st, _, b = call("GET", "/sales", host=LOCAL)
    ih = b.decode("utf-8", "replace")
    check("内部 /sales 200", st == 200, st)
    check("内部有询价入口", "salesDetailInquiryButton" in ih)
    check("内部有反馈弹窗", "salesFeedbackOverlay" in ih)
    check("内部加载 sales-inquiry.js", "sales-inquiry.js" in ih)
    check("内部 view-mode=internal", 'data-view-mode="internal"' in ih)
    check("内部无门户退出", "portalLogoutButton" not in ih)

    section("价格一致性")
    ins = to_json(call("GET", "/api/sales/products?keyword=&page=1&page_size=60", host=LOCAL)[2])
    por = to_json(call("GET", "/api/portal/products?keyword=&page=1&page_size=60",
                       cookies=cookies)[2])
    check("total 一致", ins["total"] == por["total"], f"{ins['total']} vs {por['total']}")
    imap = {i["id"]: i for i in ins["items"]}
    pmap = {i["id"]: i for i in por["items"]}
    check("商品集合一致", set(imap) == set(pmap), set(imap) ^ set(pmap))
    diffs = sum(1 for pid in set(imap) & set(pmap) for k in PRICE_KEYS
                if imap[pid].get(k) != pmap[pid].get(k))
    check("商品价格零差异", diffs == 0, f"{diffs} 处")
    check("内部仍是超集", set(imap[next(iter(imap))]) >= set(pmap[next(iter(pmap))]))

    checked = qdiffs = 0
    for pid in list(imap)[:120]:
        ii = to_json(call("GET", f"/api/sales/parts/{pid}/variant-quotes", host=LOCAL)[2])["items"]
        pi = to_json(call("GET", f"/api/portal/parts/{pid}/variant-quotes",
                          cookies=cookies)[2])["items"]
        if len(ii) != len(pi):
            qdiffs += 1
        else:
            for a, b2 in zip(ii, pi):
                if a.get("variant_group_id") != b2.get("variant_group_id"):
                    qdiffs += 1
                    break
                qdiffs += sum(1 for k in QUOTE_KEYS if a.get(k) != b2.get(k))
        checked += 1
        if checked >= 12 and qdiffs == 0:
            break
    print(f"       比对 {checked} 个商品规格报价")
    check("报价零差异", qdiffs == 0, f"{qdiffs} 处")

    section("登出")
    st, hd, _ = call("POST", "/api/portal/logout", cookies=cookies)
    sc = hd.get("set-cookie", "")
    check("登出清 cookie", 'parts_portal_session=""' in sc and "max-age=0" in sc.lower(), sc[:100])
    st, _, b = call("GET", "/api/portal/products?keyword=&page=1&page_size=1")
    check("未登录返回 portal_login", st == 401 and to_json(b).get("portal_login") is True, st)
finally:
    conn = get_db()
    cur = conn.cursor()
    cur.execute("DELETE FROM portal_users WHERE username=%s", (U,))
    conn.commit()
    conn.close()

print()
if fails:
    print(f"失败 {len(fails)} 项:")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("全量回归全部通过")

