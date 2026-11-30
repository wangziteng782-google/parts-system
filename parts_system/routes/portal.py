"""外部门户：账号密码登录 + 只读价格查询。

与内部 /sales 的关系：
  - 共用同一批查询函数（sales.py），所以价格与内部完全一致，不会两套口径。
  - 出口各自序列化：内部走 sales.py 原样输出，门户走 portal_policy 白名单裁剪。
  - 会话完全隔离：独立 cookie、独立 JWT token_type，门户会话拿不进内部页面。
本地（DB_CONFIG 默认值）就是测试库；要连正式库必须显式设 PARTS_DB_HOST 等环境变量。
"""

from datetime import datetime, timezone

from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel

from ..auth import (
    PORTAL_COOKIE_NAME,
    PORTAL_HOME,
    PORTAL_LOGIN_PAGE,
    PORTAL_LOGOUT_API,
    PORTAL_SESSION_MAX_MINUTES,
    AuthenticationError,
    _decode_portal_session,
    _portal_clear_failures,
    _portal_client_ip,
    _portal_login_blocked,
    _portal_note_failure,
    _request_host,
    encode_portal_session,
    load_portal_user_by_username,
)
from ..bootstrap import app, templates
from ..config import logger
from ..model import get_db
from ..portal_policy import (
    PORTAL_CONTACT,
    PORTAL_FEATURES,
    filter_item,
    filter_quote,
    is_valid_mobile,
    normalize_mobile,
)
from ..util.portal_password import verify_password
from .sales import (
    _fetch_parts_products,
    _fetch_parts_variant_quotes,
    _fetch_variant_combinations,
    _record_sales_query,
)


PORTAL_SALES_PAGE = "/portal/sales"
PORTAL_API_PREFIX = "/api/portal"


class PortalLoginRequest(BaseModel):
    username: str
    password: str


# ==================== 页面 ====================

def _render_login(request: Request, error: str = "", next_path: str = "") -> HTMLResponse:
    return templates.TemplateResponse(
        request=request,
        name="portal_login.html",
        context={
            "error_message": error,
            "next_path": next_path or PORTAL_SALES_PAGE,
        },
        status_code=400 if error else 200,
    )


@app.get(PORTAL_LOGIN_PAGE, response_class=HTMLResponse, include_in_schema=False)
async def portal_login_page(request: Request):
    """登录页本身不要求认证；已登录的会被中间件送回门户首页。"""
    next_path = request.query_params.get("next") or PORTAL_SALES_PAGE
    # 只允许跳到门户内部路径，防开放重定向
    if not next_path.startswith("/portal"):
        next_path = PORTAL_SALES_PAGE
    return _render_login(request, next_path=next_path)


@app.get(PORTAL_SALES_PAGE, response_class=HTMLResponse, include_in_schema=False)
async def portal_sales_page(request: Request):
    """门户价格查询页。复用 sales.html，靠 view_mode 裁剪。"""
    user = getattr(request.state, "current_user", None) or {}
    return templates.TemplateResponse(
        request=request,
        name="sales.html",
        context={
            "sales_user_name": user.get("nickname") or user.get("username") or "用户",
            # 门户页不注入 OA token，也不加载 sales-inquiry.js
            "oa_test_token": "",
            "view_mode": "portal",
            "portal_api_base": PORTAL_API_PREFIX,
            "portal_features": PORTAL_FEATURES,
            "portal_logout_api": PORTAL_LOGOUT_API,
            "contact": PORTAL_CONTACT,
        },
    )


# ==================== 登录 / 登出 ====================

@app.post(f"{PORTAL_API_PREFIX}/login")
async def portal_login(request: Request, payload: PortalLoginRequest):
    # 登录标识是手机号：去掉空格/横线/+86 再查，避免用户照着号码原样输入却登不进去
    username = normalize_mobile(payload.username)
    password = payload.password or ""
    ip = _portal_client_ip(request)

    if not username or not password:
        return JSONResponse(
            status_code=400,
            content={"detail": "请输入手机号和密码"},
        )
    if not is_valid_mobile(username):
        # 不暴露账号是否存在，只说格式不对
        return JSONResponse(status_code=400, content={"detail": "请输入 11 位手机号"})
    if _portal_login_blocked(username, ip):
        logger.warning("[门户登录] 已锁定 | username=%s | ip=%s", username, ip)
        return JSONResponse(
            status_code=429,
            content={"detail": "密码错误次数过多，请 15 分钟后再试"},
        )

    row = load_portal_user_by_username(username)
    # 账号不存在和密码错误给同一句提示，不给枚举账号的机会
    if not row or not verify_password(password, row.get("password_hash")):
        _portal_note_failure(username, ip)
        logger.warning("[门户登录] 失败 | username=%s | ip=%s", username, ip)
        return JSONResponse(status_code=401, content={"detail": "手机号或密码错误"})
    if int(row.get("is_active") or 0) != 1:
        logger.warning("[门户登录] 账号停用 | username=%s | ip=%s", username, ip)
        return JSONResponse(status_code=403, content={"detail": "账号已停用，请联系管理员"})

    _portal_clear_failures(username, ip)
    try:
        token, expires_at = encode_portal_session(int(row["id"]))
    except AuthenticationError as exc:
        # 没配 JWT_SECRET_KEY / PARTS_SESSION_SECRET_KEY 时不能签发会话，
        # 这属于部署问题，要明确告诉用户而不是抛 500
        logger.error("[门户登录] 会话密钥未配置 | error=%s", exc.message)
        return JSONResponse(status_code=503, content={"detail": "系统未正确配置，请联系管理员"})

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE portal_users SET last_login_at=%s, last_login_ip=%s WHERE id=%s",
            (datetime.now(), ip, int(row["id"])),
        )
        conn.commit()
    except Exception as exc:  # 记录登录时间失败不该挡登录
        logger.warning("[门户登录] 写登录记录失败 | error=%s", exc)
        conn.rollback()
    finally:
        conn.close()

    logger.info(
        "[门户登录] 成功 | user_id=%s | username=%s | ip=%s",
        row["id"], username, ip,
    )
    response = JSONResponse(content={"redirect": PORTAL_SALES_PAGE})
    response.set_cookie(
        key=PORTAL_COOKIE_NAME,
        value=token,
        max_age=PORTAL_SESSION_MAX_MINUTES * 60,
        # 和内部会话一致用 tz-aware，别用已废弃的 utcfromtimestamp
        expires=datetime.fromtimestamp(expires_at, tz=timezone.utc),
        path="/",
        secure=_is_https(request),
        httponly=True,
        samesite="lax",
    )
    return response


@app.post(PORTAL_LOGOUT_API)
async def portal_logout():
    response = JSONResponse(content={"redirect": PORTAL_LOGIN_PAGE})
    response.delete_cookie(PORTAL_COOKIE_NAME, path="/")
    return response


def _is_https(request: Request) -> bool:
    forwarded = request.headers.get("x-forwarded-proto", "")
    return request.url.scheme == "https" or forwarded.split(",")[0].strip() == "https"


# ==================== 查询接口（白名单裁剪后输出） ====================

@app.get(f"{PORTAL_API_PREFIX}/products")
async def portal_products(
    keyword: str = "",
    sort: str = "default",
    page: int = 1,
    page_size: int = 20,
):
    """门户商品查询：查询层与内部共用，输出按白名单裁剪。"""
    page = max(1, page)
    page_size = min(48, max(1, page_size))
    keyword = keyword.strip()[:100]
    if sort not in {"default", "updated_desc", "price_asc", "price_desc"}:
        raise HTTPException(status_code=400, detail="无效的排序方式")

    parts_total, parts_items = _fetch_parts_products(keyword, sort, page * page_size)
    part_ids = [item["id"] for item in parts_items]
    combos = _fetch_variant_combinations(part_ids)
    for item in parts_items:
        item["variant_combinations"] = combos.get(item["id"], [])

    offset = (page - 1) * page_size
    page_items = [
        filter_item(item)
        for item in parts_items[offset:offset + page_size]
    ]
    # 和内部同一套规则：有关键词才记，翻页不记。source 区分门户，避免与内部 user_id 混淆
    if keyword:
        _record_sales_query(keyword, has_result=parts_total > 0, source="portal")
    return {
        "items": page_items,
        "total": parts_total,
        "parts_total": parts_total,
        "inquiry_total": 0,
        "oa_available": True,
        "page": page,
        "page_size": page_size,
    }


@app.get(f"{PORTAL_API_PREFIX}/parts/{{part_id}}/variant-quotes")
async def portal_variant_quotes(part_id: int):
    """门户 SKU 报价：去掉供应商、采购运费、税率、加价系数。"""
    if part_id <= 0:
        raise HTTPException(status_code=400, detail="无效的配件 ID")
    data = _fetch_parts_variant_quotes(part_id)
    return {
        # multiplier 是销售加价系数，属于成本侧信息，门户一律不返回
        "multiplier": None,
        "items": [filter_quote(item) for item in data.get("items", [])],
    }


@app.get(f"{PORTAL_API_PREFIX}/me")
async def portal_me(request: Request):
    """前端用来判断登录状态是否符合预期，也方便排查。"""
    user = getattr(request.state, "current_user", None) or {}
    return {
        "username": user.get("username"),
        "display_name": user.get("nickname"),
        "host": _request_host(request),
        "features": PORTAL_FEATURES,
    }
