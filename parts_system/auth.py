"""JWT handoff authentication shared by the three browser pages and APIs."""

from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
import os
import threading
import time
from typing import Optional
from urllib.parse import quote, urlencode

import jwt
from fastapi import Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from .model import get_db
from .config import logger


JWT_QUERY_NAME = "t"
JWT_HEADER_NAME = os.getenv("JWT_TOKEN_NAME", "Admin-Token").strip() or "Admin-Token"
JWT_SECRET_KEY = os.getenv("JWT_SECRET_KEY", "").strip()
JWT_ALGORITHM = "HS256"
JWT_TOKEN_EXP_SECONDS = int(os.getenv("JWT_TOKEN_EXP_SECONDS", "432000"))
AUTH_REQUIRED = os.getenv("PARTS_AUTH_REQUIRED", "false").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
SESSION_COOKIE_NAME = os.getenv(
    "PARTS_SESSION_COOKIE_NAME",
    "parts_system_session",
).strip()
SESSION_SECRET_KEY = (
    os.getenv("PARTS_SESSION_SECRET_KEY", "").strip() or JWT_SECRET_KEY
)
SESSION_MAX_MINUTES = max(
    1,
    int(os.getenv("PARTS_SESSION_MAX_MINUTES", "7200")),
)


def _parse_role_ids(environment_name: str, default_value: str) -> set[int]:
    raw_value = os.getenv(environment_name, default_value)
    try:
        return {
            int(item.strip())
            for item in raw_value.split(",")
            if item.strip()
        }
    except ValueError as exc:
        raise RuntimeError(
            f"{environment_name} 必须是逗号分隔的整数角色ID"
        ) from exc


ADMIN_ROLE_IDS = _parse_role_ids("PARTS_ADMIN_ROLE_IDS", "1")
# 销售
SALES_ROLE_IDS = _parse_role_ids("PARTS_SALES_ROLE_IDS", "3,31,32")
# 采购
PURCHASE_ROLE_IDS = _parse_role_ids(
    "PARTS_PURCHASE_ROLE_IDS",
    "4,36,37",
) | {4,36, 37}
INTERNAL_ROLE_IDS = ADMIN_ROLE_IDS | SALES_ROLE_IDS | PURCHASE_ROLE_IDS

PUBLIC_PATHS = {"/favicon.ico", "/api/health"}
PROTECTED_PAGES = {"/", "/goods", "/goods.html", "/goods-sku", "/logs", "/sales", "/bulk", "/sales-multipliers", "/inquiries", "/inquiry-match"}
PROTECTED_SCHEMA_PATHS = {"/docs", "/redoc", "/openapi.json"}

# ========== OA接口跨域配置 ==========
OA_CORS_ORIGIN = os.getenv("OA_CORS_ORIGIN", "*").strip() or "*"
OA_CORS_METHODS = "GET, POST, PUT, DELETE, OPTIONS"
OA_CORS_HEADERS = "Authorization, Content-Type, Admin-Token"

_current_user: ContextVar[Optional[dict]] = ContextVar(
    "parts_system_current_user",
    default=None,
)


class AuthenticationError(Exception):
    def __init__(self, message: str, status_code: int = 401):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def get_current_user() -> Optional[dict]:
    return _current_user.get()


def get_current_user_id() -> Optional[int]:
    user = get_current_user()
    return int(user["id"]) if user and user.get("id") is not None else None


def _is_protected_path(path: str) -> bool:
    if path.startswith("/static/") or path in PUBLIC_PATHS:
        return False
    return (
        path in PROTECTED_PAGES
        or path in PROTECTED_SCHEMA_PATHS
        or path.startswith("/api/")
    )


def _decode_external_token(token: str) -> dict:
    if not JWT_SECRET_KEY:
        raise AuthenticationError("JWT认证密钥尚未配置", status_code=503)
    normalized_token = str(token or "").strip().strip('"').strip("'")
    if normalized_token.lower().startswith("bearer "):
        normalized_token = normalized_token[7:].strip()
    try:
        claims = jwt.decode(
            normalized_token,
            JWT_SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
            options={"require": ["iat"]},
            leeway=10,
        )
    except jwt.ExpiredSignatureError as exc:
        logger.warning("[JWT解析失败] error=ExpiredSignatureError")
        raise AuthenticationError("登录凭证已过期，请从正式系统重新进入") from exc
    except jwt.ImmatureSignatureError as exc:
        logger.warning("[JWT解析失败] error=ImmatureSignatureError")
        raise AuthenticationError("登录凭证尚未生效，请检查服务器时间") from exc
    except jwt.InvalidTokenError as exc:
        logger.warning(
            f"[JWT解析失败] error={type(exc).__name__} | "
            f"detail={exc} | token_length={len(normalized_token)} | "
            f"token_segments={len(normalized_token.split('.'))}"
        )
        raise AuthenticationError("登录凭证无效，请从正式系统重新进入") from exc

    # 兼容签发方暂未写入标准exp的现状；有exp时PyJWT已自动验证。
    if claims.get("exp") is None:
        try:
            expires_at = int(claims["iat"]) + JWT_TOKEN_EXP_SECONDS
        except (KeyError, TypeError, ValueError) as exc:
            raise AuthenticationError("登录凭证缺少有效的签发时间") from exc
        if time.time() >= expires_at:
            raise AuthenticationError("登录凭证已过期，请从正式系统重新进入")
        claims["_calculated_exp"] = expires_at
    return claims


def _load_internal_user(claims: dict) -> dict:
    data = claims.get("data")
    raw_user_id = data.get("admin_user_id") if isinstance(data, dict) else None
    try:
        user_id = int(raw_user_id)
    except (TypeError, ValueError) as exc:
        raise AuthenticationError("登录凭证中缺少有效的用户ID") from exc

    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            """SELECT id, username, nickname, avatar, role_id, department_id,
                      is_disable, is_delete, delete_time
               FROM yh_admin_user
               WHERE id=%s
               LIMIT 1""",
            (user_id,),
        )
        user = cursor.fetchone()
    finally:
        conn.close()

    if not user:
        raise AuthenticationError("当前用户不属于内部用户", status_code=403)
    if int(user.get("is_disable") or 0) != 0:
        raise AuthenticationError("当前内部账号已被禁用", status_code=403)
    if int(user.get("is_delete") or 0) != 0 or user.get("delete_time") not in {
        None,
        0,
        "0",
    }:
        raise AuthenticationError("当前内部账号已被删除", status_code=403)
    try:
        role_id = int(user.get("role_id"))
    except (TypeError, ValueError) as exc:
        raise AuthenticationError("当前内部账号没有有效角色", status_code=403) from exc
    if role_id not in INTERNAL_ROLE_IDS:
        raise AuthenticationError("当前角色没有进入本系统的权限", status_code=403)
    return user


def _role_group(user: dict) -> str:
    role_id = int(user["role_id"])
    if role_id in ADMIN_ROLE_IDS:
        return "admin"
    if role_id in PURCHASE_ROLE_IDS:
        return "purchase"
    if role_id in SALES_ROLE_IDS:
        return "sales"
    return "unknown"


def _authorize_request(user: Optional[dict], path: str) -> None:
    if user is None:
        return
    role_group = _role_group(user)
    if role_group in {"admin", "purchase"}:
        return
    if role_group == "sales":
        if path in {"/", "/sales", "/bulk"}:
            return
        if path == "/api/sales" or path.startswith("/api/sales/"):
            return
        raise AuthenticationError(
            "销售账号只能访问销售查询与批量询价页面",
            status_code=403,
        )
    raise AuthenticationError("当前角色没有访问权限", status_code=403)


def _session_expiration(_external_claims: dict) -> int:
    """外部Token只用于首次换取会话；本系统会话按独立时长过期。"""
    return int(
        (
            datetime.now(timezone.utc)
            + timedelta(minutes=SESSION_MAX_MINUTES)
        ).timestamp()
    )


def _encode_session(user: dict, external_claims: dict) -> tuple[str, int]:
    if not SESSION_SECRET_KEY:
        raise AuthenticationError("会话签名密钥尚未配置", status_code=503)
    now = datetime.now(timezone.utc)
    expires_at = _session_expiration(external_claims)
    payload = {
        "token_type": "parts_system_session",
        "user_id": int(user["id"]),
        "username": user.get("username"),
        "nickname": user.get("nickname"),
        "role_id": user.get("role_id"),
        "department_id": user.get("department_id"),
        "iat": int(now.timestamp()),
        "exp": expires_at,
    }
    return (
        jwt.encode(payload, SESSION_SECRET_KEY, algorithm=JWT_ALGORITHM),
        expires_at,
    )


def _decode_session(token: str) -> dict:
    if not SESSION_SECRET_KEY:
        raise AuthenticationError("会话签名密钥尚未配置", status_code=503)
    try:
        claims = jwt.decode(
            token,
            SESSION_SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
            options={"require": ["exp", "iat", "user_id", "token_type"]},
            leeway=10,
        )
    except jwt.ExpiredSignatureError as exc:
        raise AuthenticationError("登录会话已过期，请从正式系统重新进入") from exc
    except jwt.InvalidTokenError as exc:
        raise AuthenticationError("登录会话无效，请从正式系统重新进入") from exc
    if claims.get("token_type") != "parts_system_session":
        raise AuthenticationError("登录会话类型无效")
    return {
        "id": int(claims["user_id"]),
        "username": claims.get("username"),
        "nickname": claims.get("nickname"),
        "role_id": claims.get("role_id"),
        "department_id": claims.get("department_id"),
    }


def _error_response(request: Request, error: AuthenticationError):
    if request.url.path.startswith("/api/"):
        return JSONResponse(
            status_code=error.status_code,
            content={"detail": error.message},
        )
    return HTMLResponse(
        status_code=error.status_code,
        content=f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>访问失败</title>
<style>
body{{margin:0;background:#f5f7fa;font-family:Arial,"Microsoft YaHei",sans-serif}}
.box{{max-width:520px;margin:14vh auto;padding:34px;background:#fff;border-radius:12px;
box-shadow:0 8px 28px rgba(15,23,42,.1);text-align:center}}
h1{{font-size:20px;color:#1f2937}}p{{color:#64748b;line-height:1.8}}
</style></head><body><div class="box"><h1>暂时无法访问</h1>
<p>{error.message}</p><p>请返回公司正式系统并重新打开该页面。</p>
</div></body></html>""",
    )


def _clean_redirect_url(request: Request) -> str:
    clean_query = [
        (key, value)
        for key, value in request.query_params.multi_items()
        if key.lower() != JWT_QUERY_NAME
    ]
    return request.url.path + (f"?{urlencode(clean_query)}" if clean_query else "")


def _is_secure_request(request: Request) -> bool:
    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    return request.url.scheme == "https" or forwarded_proto.split(",")[0].strip() == "https"


def _build_cors_headers(origin: str) -> dict:
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": OA_CORS_METHODS,
        "Access-Control-Allow-Headers": OA_CORS_HEADERS,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Max-Age": "600",
    }


# ==================== 外部门户（/portal）账号密码登录 ====================
# 与 OA 那套完全隔离：不复用 oa_token，不接受 ?t=，也不回写 OA cookie。
# 两套 session 用不同的 cookie 名和 token_type，互相不能拿去冒充。

PORTAL_COOKIE_NAME = os.getenv("PARTS_PORTAL_COOKIE_NAME", "parts_portal_session").strip()
PORTAL_LOGIN_PAGE = "/portal/login"
PORTAL_LOGIN_API = "/api/portal/login"
PORTAL_LOGOUT_API = "/api/portal/logout"
PORTAL_HOME = "/portal"
PORTAL_PUBLIC_PATHS = {PORTAL_LOGIN_PAGE, PORTAL_LOGIN_API, PORTAL_LOGOUT_API}
# 门户域名下还允许访问的静态资源（登录页图标等），其余 /static/ 也放行
PORTAL_PUBLIC_ASSETS = {"/favicon.ico"}
# 门户专用域名，逗号分隔，如 sales.yitikeji.com。
# 留空则不启用域名拦截，只按 /portal 路径区分（本地开发用）。
def _normalize_host(host: str) -> str:
    """归一化域名：去端口、去开头的 www.，方便带不带 www 都能命中门户白名单。"""
    return host.split(",")[0].strip().lower().split(":")[0].removeprefix("www.")


PORTAL_HOSTS = {
    _normalize_host(item)
    for item in os.getenv("PARTS_PORTAL_HOSTS", "").split(",")
    if item.strip()
}


def _request_host(request: Request) -> str:
    """取真实访问的域名；优先看反代传来的 Host，兼容带端口写法。"""
    host = (
        request.headers.get("x-forwarded-host")
        or request.headers.get("host")
        or ""
    )
    return _normalize_host(host)


def _is_portal_host(request: Request) -> bool:
    if not PORTAL_HOSTS:
        return False
    return _request_host(request) in PORTAL_HOSTS
PORTAL_SESSION_MAX_MINUTES = max(
    1,
    int(os.getenv("PARTS_PORTAL_SESSION_MAX_MINUTES", "480")),
)
# 登录失败节流：同一 用户名+IP 15 分钟内错 5 次就锁住，防外面拿这个页面暴力试密码
PORTAL_MAX_FAILURES = 5
PORTAL_LOCK_SECONDS = 900
_portal_login_failures: dict[tuple[str, str], list] = {}
_portal_login_lock = threading.Lock()


def _is_portal_path(path: str) -> bool:
    return (
        path == PORTAL_HOME
        or path.startswith(PORTAL_HOME + "/")
        or path == "/api/portal"
        or path.startswith("/api/portal/")
    )


def _portal_client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "")[:64]


def _portal_login_blocked(username: str, ip: str) -> bool:
    key = (username, ip)
    now = time.time()
    with _portal_login_lock:
        stamps = [t for t in _portal_login_failures.get(key, []) if now - t < PORTAL_LOCK_SECONDS]
        if stamps:
            _portal_login_failures[key] = stamps
        else:
            _portal_login_failures.pop(key, None)
        return len(stamps) >= PORTAL_MAX_FAILURES


def _portal_note_failure(username: str, ip: str) -> None:
    key = (username, ip)
    now = time.time()
    with _portal_login_lock:
        stamps = [t for t in _portal_login_failures.get(key, []) if now - t < PORTAL_LOCK_SECONDS]
        stamps.append(now)
        _portal_login_failures[key] = stamps


def _portal_clear_failures(username: str, ip: str) -> None:
    with _portal_login_lock:
        _portal_login_failures.pop((username, ip), None)


def load_portal_user_by_username(username: str) -> Optional[dict]:
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            """SELECT id, username, display_name, password_hash, is_active
               FROM portal_users WHERE username=%s LIMIT 1""",
            (username,),
        )
        return cursor.fetchone()
    finally:
        conn.close()


def load_portal_user_by_id(user_id: int) -> Optional[dict]:
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            """SELECT id, username, display_name, is_active
               FROM portal_users WHERE id=%s LIMIT 1""",
            (user_id,),
        )
        return cursor.fetchone()
    finally:
        conn.close()


def _portal_user_payload(row: dict) -> dict:
    """统一成和内部用户同形状的 dict，页面模板不用分两套取值。"""
    return {
        "id": int(row["id"]),
        "username": row.get("username"),
        "nickname": row.get("display_name") or row.get("username"),
        "role_id": None,
        "department_id": None,
        "is_portal": True,
    }


def encode_portal_session(user_id: int) -> tuple[str, int]:
    if not SESSION_SECRET_KEY:
        raise AuthenticationError("会话签名密钥尚未配置", status_code=503)
    now = datetime.now(timezone.utc)
    expires_at = int((now + timedelta(minutes=PORTAL_SESSION_MAX_MINUTES)).timestamp())
    token = jwt.encode(
        {
            "token_type": "parts_portal_session",
            "user_id": int(user_id),
            "iat": int(now.timestamp()),
            "exp": expires_at,
        },
        SESSION_SECRET_KEY,
        algorithm=JWT_ALGORITHM,
    )
    return token, expires_at


def _decode_portal_session(token: str) -> int:
    if not SESSION_SECRET_KEY:
        raise AuthenticationError("会话签名密钥尚未配置", status_code=503)
    try:
        claims = jwt.decode(
            token,
            SESSION_SECRET_KEY,
            algorithms=[JWT_ALGORITHM],
            options={"require": ["exp", "iat", "user_id", "token_type"]},
            leeway=10,
        )
    except jwt.ExpiredSignatureError as exc:
        raise AuthenticationError("登录已过期，请重新登录") from exc
    except jwt.InvalidTokenError as exc:
        raise AuthenticationError("登录状态无效，请重新登录") from exc
    if claims.get("token_type") != "parts_portal_session":
        raise AuthenticationError("登录状态类型无效，请重新登录")
    return int(claims["user_id"])


def _portal_login_redirect(request: Request) -> RedirectResponse:
    next_path = request.url.path
    if request.url.query:
        next_path += "?" + request.url.query
    return RedirectResponse(
        url=f"{PORTAL_LOGIN_PAGE}?next={quote(next_path, safe='')}",
        status_code=303,
    )


async def _portal_authentication(request: Request, call_next):
    """门户分支：只认门户 cookie，缺了就跳登录页。"""
    path = request.url.path
    is_api = path.startswith("/api/")
    session_token = request.cookies.get(PORTAL_COOKIE_NAME)

    if path in PORTAL_PUBLIC_PATHS:
        # 已登录还去开登录页，直接送回门户首页
        if path == PORTAL_LOGIN_PAGE and session_token:
            try:
                load_portal_user_by_id(_decode_portal_session(session_token))
                return RedirectResponse(url=PORTAL_HOME, status_code=303)
            except (AuthenticationError, Exception):
                pass
        return await call_next(request)

    user = None
    error = None
    if not session_token:
        error = AuthenticationError("缺少登录凭证，请先登录")
    else:
        try:
            row = load_portal_user_by_id(_decode_portal_session(session_token))
            if not row:
                raise AuthenticationError("账号不存在，请重新登录")
            if int(row.get("is_active") or 0) != 1:
                raise AuthenticationError("账号已停用，请联系管理员", status_code=403)
            user = _portal_user_payload(row)
        except AuthenticationError as exc:
            error = exc

    if error is not None:
        logger.warning(
            "[门户认证失败] path=%s | status=%s | reason=%s",
            path, error.status_code, error.message,
        )
        if is_api:
            response = JSONResponse(
                status_code=error.status_code,
                content={"detail": error.message, "portal_login": True},
            )
        else:
            response = _portal_login_redirect(request)
        if session_token:
            response.delete_cookie(PORTAL_COOKIE_NAME, path="/")
        return response

    if path == PORTAL_HOME:
        # 登录后进统一入口，省得用户记具体页面
        return RedirectResponse(url="/portal/sales", status_code=303)

    request.state.current_user = user
    context_token = _current_user.set(user)
    try:
        return await call_next(request)
    finally:
        _current_user.reset(context_token)


async def authentication_middleware(request: Request, call_next):
    path = request.url.path
    is_oa = path.startswith("/api/oa/")

    # OA接口跨域：预检请求直接返回，不进入认证逻辑
    if is_oa and request.method == "OPTIONS":
        return JSONResponse(
            status_code=200,
            content={"detail": "ok"},
            headers=_build_cors_headers(OA_CORS_ORIGIN),
        )

    # 门户域名：只放行 /portal 与静态资源，其它一律拒绝。
    # 这样即使有人在门户域名下手敲 /goods、/sales、/logs 也进不去内部功能。
    if _is_portal_host(request) and not _is_portal_path(path):
        if path.startswith("/static/") or path in PORTAL_PUBLIC_ASSETS:
            return await call_next(request)
        # 门户域名根路径直接送进门户入口（未登录会再跳登录页），
        # 不走内部首页的 /goods 跳转，也不该回 403。
        if path == "/":
            return RedirectResponse(url=PORTAL_HOME, status_code=303)
        logger.warning("[门户域名拦截] host=%s | path=%s", _request_host(request), path)
        return JSONResponse(
            status_code=403,
            content={"detail": "当前域名只提供价格查询服务"},
        )

    if _is_portal_path(path):
        # 反向限制：配置了门户域名后，/portal 与 /api/portal 只允许门户域名访问，
        # 内部域名（如 cpwh.yitikeji.com）进来直接拒绝，避免两套入口混用。
        if PORTAL_HOSTS and not _is_portal_host(request):
            logger.warning("[门户路径拒绝] host=%s | path=%s", _request_host(request), path)
            return JSONResponse(
                status_code=403,
                content={"detail": "当前域名不提供门户服务"},
            )
        return await _portal_authentication(request, call_next)

    if not _is_protected_path(path):
        response = await call_next(request)
        if is_oa:
            for key, value in _build_cors_headers(OA_CORS_ORIGIN).items():
                response.headers[key] = value
        return response

    external_token = (
        request.query_params.get(JWT_QUERY_NAME)
        or request.headers.get(JWT_HEADER_NAME)
    )
    session_token = request.cookies.get(SESSION_COOKIE_NAME)
    session_to_set = None
    session_expires_at = None

    try:
        if external_token:
            external_claims = _decode_external_token(external_token)
            user = _load_internal_user(external_claims)
            logger.info(
                f"[认证通过] user_id={user.get('id')} | "
                f"role_id={user.get('role_id')} | role_group={_role_group(user)} | "
                f"path={path} | source=external_token"
            )
            session_to_set, session_expires_at = _encode_session(
                user,
                external_claims,
            )
        elif session_token:
            user = _decode_session(session_token)
        elif AUTH_REQUIRED:
            raise AuthenticationError("缺少登录凭证，请从正式系统进入")
        else:
            user = None
        _authorize_request(user, path)
    except AuthenticationError as error:
        logger.warning(
            f"[认证失败] path={path} | status={error.status_code} | "
            f"reason={error.message}"
        )
        response = _error_response(request, error)
        if session_token and error.status_code == 401:
            response.delete_cookie(SESSION_COOKIE_NAME, path="/")
        if is_oa:
            for key, value in _build_cors_headers(OA_CORS_ORIGIN).items():
                response.headers[key] = value
        return response

    if user and path == "/":
        destination = "/sales" if _role_group(user) == "sales" else "/goods"
        response = RedirectResponse(url=destination, status_code=303)
    elif external_token and path in PROTECTED_PAGES:
        response = RedirectResponse(
            url=_clean_redirect_url(request),
            status_code=303,
        )
    else:
        request.state.current_user = user
        context_token = _current_user.set(user)
        try:
            response = await call_next(request)
        finally:
            _current_user.reset(context_token)

    if session_to_set and session_expires_at:
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=session_to_set,
            max_age=max(1, session_expires_at - int(time.time())),
            expires=datetime.fromtimestamp(
                session_expires_at,
                tz=timezone.utc,
            ),
            path="/",
            secure=_is_secure_request(request),
            httponly=True,
            samesite="lax",
        )
    # OA token 写入非 httponly cookie，供前端直连 OA 接口使用
    if external_token:
        response.set_cookie(
            key="oa_token",
            value=external_token,
            max_age=max(1, session_expires_at - int(time.time())),
            expires=datetime.fromtimestamp(
                session_expires_at,
                tz=timezone.utc,
            ),
            path="/",
            secure=_is_secure_request(request),
            httponly=False,
            samesite="lax",
        )
    if is_oa:
        for key, value in _build_cors_headers(OA_CORS_ORIGIN).items():
            response.headers[key] = value
    return response
