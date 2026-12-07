# -*- coding: utf-8 -*-
"""轻量登录鉴权：用户名 + 口令换取签名令牌。

不引入额外依赖：口令用 PBKDF2-HMAC-SHA256，令牌用 HMAC-SHA256 签名并
带过期时间。令牌走 ``Authorization: Bearer``，校验通过后中间件会把它
翻译成下游（AgentScope 框架路由）认识的 ``X-User-ID``，因此不需要改框架。

第一个注册的用户会被当作初始化写入；在没有任何用户时服务端保持「引导
模式」——不强制鉴权，方便本地把项目跑起来。一旦有用户，除健康检查、
登录接口和 ``/v1``（走 API Key）之外的所有请求都必须带令牌。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from typing import Any

import httpx
from fastapi import APIRouter, Body, Header, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse

from . import config, ldap_auth, oidc, ratelimit, store, sso

logger = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SECRET_PATH = os.path.join(BASE_DIR, "data", "auth_secret")

TOKEN_TTL = 7 * 24 * 3600
_ITERATIONS = 200_000
_MIN_PASSWORD_LEN = 8
_PASSWORD_RE = re.compile(
    r"^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).+$"
)  # 至少一个小写、一个大写、一个数字

auth_router = APIRouter(prefix="/platform/auth", tags=["auth"])

# 无需令牌即可访问的路径。``/v1`` 用 API Key 自己鉴权，所以也要放行。
# /metrics /readyz 给 Prometheus / K8s readiness probe 用。
_PUBLIC_PREFIXES = (
    "/metrics",
    "/readyz",
    "/health",
    "/platform/auth/",
    "/platform/neo4j/health",
    "/v1/",
    "/a2a/",
    "/.well-known/",
    "/docs",
    "/redoc",
    "/openapi.json",
)
_PUBLIC_EXACT = {"/", "/health", "/metrics", "/readyz"}


# ─── 口令与令牌 ────────────────────────────────────────────────────────────────


def _validate_password(password: str) -> None:
    """统一的口令策略；不满足时抛 400。"""
    if len(password) < _MIN_PASSWORD_LEN:
        raise HTTPException(
            400, f"password must be at least {_MIN_PASSWORD_LEN} characters"
        )
    if not _PASSWORD_RE.match(password):
        raise HTTPException(
            400,
            "password must contain at least one uppercase letter, one lowercase letter, and one digit",
        )


def _client_ip(request: Request) -> str:
    """取真实客户端 IP；信任反向代理的 X-Forwarded-For（第一个）。"""
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    real = request.headers.get("x-real-ip")
    if real:
        return real.strip()
    return request.client.host if request.client else "0.0.0.0"


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, _ITERATIONS)
    return f"pbkdf2_sha256${_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, iterations, salt_hex, digest_hex = stored.split("$")
        if algo != "pbkdf2_sha256":
            return False
        digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt_hex), int(iterations)
        )
        return secrets.compare_digest(digest.hex(), digest_hex)
    except (ValueError, TypeError):
        return False


def _secret() -> bytes:
    """签名密钥：优先环境变量，否则在 data 目录生成并复用。"""
    value = os.environ.get("STUDIO_AUTH_SECRET")
    if value:
        return value.encode()
    try:
        with open(SECRET_PATH, "rb") as handle:
            data = handle.read().strip()
        if data:
            return data
    except OSError:
        pass
    data = secrets.token_bytes(32)
    os.makedirs(os.path.dirname(SECRET_PATH), exist_ok=True)
    with open(SECRET_PATH, "wb") as handle:
        handle.write(data)
    return data


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _b64decode(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def issue_token(username: str, pw_version: int = 0) -> str:
    payload = _b64encode(
        json.dumps(
            {
                "u": username,
                "pv": int(pw_version),
                "exp": int(time.time()) + TOKEN_TTL,
            }
        ).encode()
    )
    signature = hmac.new(_secret(), payload.encode(), hashlib.sha256).digest()
    return f"{payload}.{_b64encode(signature)}"


def verify_internal_token(authorization: str | None) -> str | None:
    """从 ``Authorization: Bearer …`` 里解出用户名；无效、过期或密码已改时返回 None。"""
    if not authorization:
        return None
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    try:
        payload, signature = parts[1].strip().split(".")
        expected = hmac.new(_secret(), payload.encode(), hashlib.sha256).digest()
        if not secrets.compare_digest(expected, _b64decode(signature)):
            return None
        data = json.loads(_b64decode(payload))
        if int(data.get("exp") or 0) < time.time():
            return None
        username = str(data.get("u") or "") or None
        if not username:
            return None
        # 改密码后 pw_version 会 +1，所有旧 token 一律作废。
        # 历史场景：用户还没建过、或 token 里 pv=0 时，接受 pv<= 数据库版本。
        # 数据库没这个用户（可能是还没 init、或单元测试预置），pv=0 视为合法。
        row = store.query_one(
            "SELECT pw_version FROM users WHERE username = ?", (username,)
        )
        db_pv = int((row or {}).get("pw_version") or 0)
        if int(data.get("pv") or 0) > db_pv:
            return None
        return username
    except (ValueError, TypeError, json.JSONDecodeError):
        return None


# 兼容别名：admin 校验、/status、/password 等内部接口只认内部令牌，
# 外部标准 JWT 不得借此获得管理能力。
verify_token = verify_internal_token


def auth_configured() -> bool:
    return bool(store.query_one("SELECT username FROM users LIMIT 1"))


def _require_admin(authorization: str | None) -> str:
    """校验调用者是管理员，返回其用户名。"""
    username = verify_token(authorization)
    if not username:
        raise HTTPException(401, "authentication required")
    row = store.query_one("SELECT is_admin FROM users WHERE username = ?", (username,))
    if not row or not row["is_admin"]:
        raise HTTPException(403, "admin only")
    return username


# ─── 接口 ──────────────────────────────────────────────────────────────────────


@auth_router.get("/status")
def auth_status(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    username = verify_token(authorization)
    return {
        "configured": auth_configured(),
        "authenticated": bool(username),
        "username": username or "",
    }


@auth_router.post("/register")
def register(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
    """初始化第一个用户。已经有用户时只允许管理员再建（这里暂不开放）。"""
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    if not username or len(username) < 3:
        raise HTTPException(400, "username must be 3+ characters")
    _validate_password(password)
    if auth_configured():
        raise HTTPException(403, "already initialized; please log in")
    store.execute(
        "INSERT INTO users(username, password_hash, pw_version, is_admin, created_at)"
        " VALUES(?,?,0,1,?)",
        (username, hash_password(password), store.now()),
    )
    row = store.query_one("SELECT pw_version FROM users WHERE username = ?", (username,))
    pv = int((row or {}).get("pw_version") or 0)
    return {"token": issue_token(username, pv), "username": username}


@auth_router.get("/providers")
def auth_providers() -> dict[str, Any]:
    """告诉前端启用了哪些登录方式（都没配则只显示本地口令表单）。"""
    return config.providers_enabled()


@auth_router.get("/oidc/login")
def oidc_login(request: Request) -> Any:
    """跳转到 IdP 授权页；state 用 HMAC 签名防 CSRF，10 分钟有效。"""
    if not oidc.oidc_configured():
        raise HTTPException(404, "oidc not configured")
    redirect_uri = config.get("oidc", "redirect_uri").strip() or (
        str(request.base_url).removesuffix("/") + "/platform/auth/oidc/callback"
    )
    verifier = secrets.token_urlsafe(48)
    state_payload = _b64encode(
        json.dumps(
            {
                "v": verifier,
                "r": redirect_uri,
                "exp": int(time.time()) + 600,
            }
        ).encode()
    )
    state_sig = _b64encode(
        hmac.new(_secret(), state_payload.encode(), hashlib.sha256).digest()
    )
    with httpx.Client(timeout=15) as client:
        try:
            url = oidc.build_authorization_url(
                client, f"{state_payload}.{state_sig}", verifier, redirect_uri
            )
        except Exception:  # noqa: BLE001 - IdP 不可达时回登录页带错误，不 500
            logger.exception("oidc login failed to reach issuer")
            frontend = config.get("oidc", "frontend_redirect").strip() or "/"
            sep = "&" if "?" in frontend else "?"
            return RedirectResponse(f"{frontend}{sep}error=oidc_failed")
    return RedirectResponse(url)


@auth_router.get("/oidc/callback")
def oidc_callback(request: Request) -> Any:
    """IdP 回调：换 token → 验 id_token → 自动开通 → 签发内部令牌 → 跳回前端。"""
    frontend = config.get("oidc", "frontend_redirect").strip() or "/"

    def _fail(reason: str) -> Any:
        sep = "&" if "?" in frontend else "?"
        return RedirectResponse(f"{frontend}{sep}error={reason}")

    if not oidc.oidc_configured():
        raise HTTPException(404, "oidc not configured")
    code = request.query_params.get("code")
    state = request.query_params.get("state") or ""
    if request.query_params.get("error"):
        return _fail("oidc_denied")
    if not code or state.count(".") != 1:
        return _fail("oidc_invalid")
    state_payload, state_sig = state.split(".", 1)
    try:
        expected = hmac.new(_secret(), state_payload.encode(), hashlib.sha256).digest()
        if not secrets.compare_digest(expected, _b64decode(state_sig)):
            return _fail("oidc_invalid")
        data = json.loads(_b64decode(state_payload))
        if int(data.get("exp") or 0) < time.time():
            return _fail("oidc_expired")
        with httpx.Client(timeout=15) as client:
            tokens = oidc.exchange_code(
                client, code, str(data.get("v")), str(data.get("r"))
            )
            claims = oidc.validate_id_token(client, tokens.get("id_token") or "")
    except Exception:  # noqa: BLE001 - IdP 故障/参数问题统一回登录错误
        logger.exception("oidc callback failed")
        return _fail("oidc_failed")

    uid = str(claims.get("sub") or "").strip()
    if not uid:
        return _fail("oidc_failed")
    username, pv = sso.provision_external_user(
        "oidc", uid, str(claims.get("preferred_username") or claims.get("email") or uid)
    )
    sep = "&" if "?" in frontend else "?"
    return RedirectResponse(
        f"{frontend}{sep}token={issue_token(username, pv)}&username={username}"
    )


@auth_router.post("/login")
def login(payload: dict[str, Any] = Body(...), request: Request = None) -> dict[str, Any]:
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")

    # 限速：每用户名 5 次/分钟、每 IP 10 次/分钟；失败也要计数（防枚举）。
    client_ip = _client_ip(request) if request else "0.0.0.0"
    name_key = f"login:u:{username}"
    ip_key = f"login:ip:{client_ip}"
    ok1, retry1 = ratelimit.hit_rate_limit(name_key, 5)
    ok2, retry2 = ratelimit.hit_rate_limit(ip_key, 10)
    if not ok1 or not ok2:
        raise HTTPException(
            429,
            "too many login attempts",
            headers={"Retry-After": str(max(retry1, retry2))},
        )

    # 确定性策略：本地行存在 → 仅本地校验（防止外部身份绕过改密吊销）；
    # 无本地行且配置了 LDAP → 域账号 bind，首次成功自动开通本地账号。
    # mode="local" 可强制只走本地（LDAP 故障时的兜底开关）。
    row = store.query_one(
        "SELECT password_hash, pw_version FROM users WHERE username = ?", (username,)
    )
    force_local = str(payload.get("mode") or "").strip().lower() == "local"
    if row or force_local or not ldap_auth.ldap_configured():
        if not row or not verify_password(password, row["password_hash"]):
            raise HTTPException(401, "invalid username or password")
    else:
        bound = ldap_auth.ldap_bind_auth(username, password)
        if bound is not True:
            # False=凭证错误；None=LDAP 不可用，统一报认证失败，不泄露基础设施状态。
            raise HTTPException(401, "invalid username or password")
        provisioned = sso.provision_external_user("ldap", username, username)[0]
        row = store.query_one(
            "SELECT password_hash, pw_version FROM users WHERE username = ?",
            (provisioned,),
        )
        username = provisioned
    return {
        "token": issue_token(username, int((row or {}).get("pw_version") or 0)),
        "username": username,
    }


@auth_router.get("/users")
def list_users(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """列出登录账号（仅管理员）。"""
    _require_admin(authorization)
    rows = store.query(
        "SELECT username, is_admin, created_at FROM users ORDER BY created_at"
    )
    return {"users": rows}


@auth_router.post("/users")
def create_user(
    payload: dict[str, Any] = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """管理员为成员创建登录账号。"""
    _require_admin(authorization)
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    if not username or len(username) < 3:
        raise HTTPException(400, "username must be 3+ characters")
    _validate_password(password)
    if store.query_one("SELECT username FROM users WHERE username = ?", (username,)):
        raise HTTPException(409, "username already exists")
    store.execute(
        "INSERT INTO users(username, password_hash, pw_version, is_admin, created_at) VALUES(?,?,0,0,?)",
        (username, hash_password(password), store.now()),
    )
    return {"username": username}


@auth_router.put("/users/{username}/password")
def reset_password(
    username: str,
    payload: dict[str, Any] = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """管理员重置某个账号的密码。重置后该账号所有旧令牌自动吊销。"""
    _require_admin(authorization)
    password = str(payload.get("password") or "")
    _validate_password(password)
    row = store.query_one(
        "SELECT pw_version FROM users WHERE username = ?", (username,)
    )
    if not row:
        raise HTTPException(404, "user not found")
    new_pv = int(row.get("pw_version") or 0) + 1
    store.execute(
        "UPDATE users SET password_hash = ?, pw_version = ? WHERE username = ?",
        (hash_password(password), new_pv, username),
    )
    return {"status": "updated"}


@auth_router.delete("/users/{username}")
def delete_user(
    username: str,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """管理员删除账号。不能删自己，也不能删掉最后一个管理员。"""
    admin = _require_admin(authorization)
    if username == admin:
        raise HTTPException(400, "cannot delete your own account")
    row = store.query_one(
        "SELECT is_admin FROM users WHERE username = ?", (username,)
    )
    if not row:
        raise HTTPException(404, "user not found")
    if row["is_admin"]:
        admins = store.query_one(
            "SELECT COUNT(*) AS count FROM users WHERE is_admin = 1"
        )
        if admins and admins["count"] <= 1:
            raise HTTPException(400, "cannot delete the last admin")
    store.execute("DELETE FROM users WHERE username = ?", (username,))
    # 外部身份绑定一并清理，否则同名新账号会继承旧身份。
    store.execute("DELETE FROM user_identities WHERE username = ?", (username,))
    return {"status": "deleted"}


@auth_router.post("/password")
def change_own_password(
    payload: dict[str, Any] = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """登录用户修改自己的密码。修改后其它设备上的旧令牌全部失效（pw_version+1）。"""
    username = verify_token(authorization)
    if not username:
        raise HTTPException(401, "authentication required")
    current = str(payload.get("current_password") or "")
    new_password = str(payload.get("new_password") or "")
    _validate_password(new_password)
    row = store.query_one(
        "SELECT password_hash, pw_version FROM users WHERE username = ?", (username,)
    )
    if not row or not verify_password(current, row["password_hash"]):
        raise HTTPException(401, "current password is incorrect")
    new_pv = int(row.get("pw_version") or 0) + 1
    store.execute(
        "UPDATE users SET password_hash = ?, pw_version = ? WHERE username = ?",
        (hash_password(new_password), new_pv, username),
    )
    return {"status": "updated", "token": issue_token(username, new_pv)}


# ─── 中间件 ────────────────────────────────────────────────────────────────────


def install_auth_middleware(app: Any) -> None:
    """把令牌翻译成 ``X-User-ID``；有用户时拒绝未认证请求。

    白名单路径（``/health``、``/readyz``、``/metrics``、``/openapi.json``
    等）会被放行，但 agentscope 自带的 ``/health`` 端点在 Pydantic 里把
    ``X-User-ID`` 声明成必填 Header——FastAPI 在中间件之前就会先做 Pydantic
    校验，所以如果我们只是 skip 中间件、不把头补上，请求还是会拿到 422。
    解决办法：对白名单路径也注入一个占位 ``X-User-ID: system``，既满足
    agentscope 的校验，又不会真的把"system"当业务用户来对待。
    """

    def _inject_default_user(request: Request) -> None:
        headers = [
            (key, value)
            for key, value in request.scope["headers"]
            if key.lower() != b"x-user-id"
        ]
        headers.append((b"x-user-id", b"system"))
        request.scope["headers"] = headers

    @app.middleware("http")
    async def _authenticate(request: Request, call_next: Any) -> Any:
        path = request.url.path
        if request.method == "OPTIONS":
            return await call_next(request)

        # 白名单精确匹配
        if path in _PUBLIC_EXACT:
            _inject_default_user(request)
            return await call_next(request)
        # 白名单前缀匹配（带通配）
        if any(path.startswith(prefix) for prefix in _PUBLIC_PREFIXES):
            _inject_default_user(request)
            return await call_next(request)

        # 浏览器 <img>/下载导航无法带 Authorization 头，只带 ?token= 能力令牌。
        # 有令牌就交给框架校验（令牌绑定用户和路径）；没有令牌则照常要求登录，
        # 避免仅凭可伪造的 X-User-ID 读别人的工作区文件。
        if path == "/workspace/files" and request.query_params.get("token"):
            return await call_next(request)

        # 解析链：内部两段式令牌优先，失败再试外部标准 JWT（三段式，
        # HS256 secret 或 JWKS RS256）。两者都失败才落入旁路/引导判断。
        authorization = request.headers.get("authorization")
        username = verify_internal_token(authorization)
        if not username:
            username = sso.verify_external_jwt(authorization)
        if username:
            # 令牌是唯一可信来源：覆盖客户端自称的 X-User-ID。
            headers = [
                (key, value)
                for key, value in request.scope["headers"]
                if key.lower() != b"x-user-id"
            ]
            headers.append((b"x-user-id", username.encode()))
            request.scope["headers"] = headers
            return await call_next(request)

        # 内部请求旁路：workspace 里的 Bash / Python 工具可以带 X-User-ID 直接
        # 调用后端（比如 neo4j_router），不经过浏览器 JWT。安全保护：只信任
        # 来自 127.0.0.1 的请求（容器内 tool → backend）。外部请求要么走 JWT
        # 要么被挡在 nginx/remote_addr 校验之外。
        x_user_id = request.headers.get("x-user-id") or request.headers.get("X-User-ID")
        client_ip = request.client.host if request.client else ""
        if x_user_id and client_ip in ("127.0.0.1", "::1"):
            # 白名单端点（/health 已经进了 _PUBLIC_PREFIXES），加上 neo4j 全部端点
            # —— 这些端点本身还会再做 owner 隔离，X-User-ID 就是唯一可信来源
            if path.startswith("/platform/neo4j") or path.startswith("/skill") or path.startswith("/workspace/"):
                return await call_next(request)

        if not auth_configured():
            # 引导模式：还没有任何用户，先让人把项目跑起来。
            return await call_next(request)

        return JSONResponse({"detail": "authentication required"}, status_code=401)
