# -*- coding: utf-8 -*-
"""外部身份接入的公共逻辑：自动开通 + 外部标准 JWT 验签。

设计原则：外部身份只负责「证明你是谁」，会话仍然签发内部令牌。
自动开通的用户口令哈希是随机值，因此永远无法通过口令登录；管理员
可以随时用重置密码接口把这类账号转成普通口令账号。

外部 JWT 支持 HS256（``STUDIO_JWT_SECRET``）与 RS256（
``STUDIO_JWT_JWKS_URL``，PyJWKClient 进程级缓存，拉取失败做 60 秒
负缓存防止每次请求都打 JWKS 端点）。校验规则：

- ``STUDIO_JWT_ISSUER`` / ``STUDIO_JWT_AUDIENCE`` 配置了才校验；
- 用户名取 ``STUDIO_JWT_CLAIM``（默认 ``sub``）；
- 任何异常一律返回 None，让中间件降级为 401，绝不 500。
"""

from __future__ import annotations

import logging
import secrets
import time
from typing import Any

from . import auth, config, store

logger = logging.getLogger(__name__)

# JWKS 负缓存：拉取失败后一段时间内不再尝试（进程级，重启即清）。
_JWKS_NEGATIVE_TTL = 60.0
_jwks_client: Any = None
_jwks_failed_at: float = 0.0


def provision_external_user(
    provider: str, provider_uid: str, preferred_username: str
) -> tuple[str, int]:
    """返回外部身份对应的本地 (username, pw_version)，必要时自动开通。

    username 冲突时（本地已有同名账号且不是同一外部身份）追加
    ``.{uid前8位}`` 重试。引导态（还没有任何用户）下第一个外部用户
    提为管理员，否则没有人能进管理端。
    """
    row = store.query_one(
        "SELECT username FROM user_identities WHERE provider = ? AND provider_uid = ?",
        (provider, provider_uid),
    )
    if row:
        username = str(row["username"])
        pw = store.query_one(
            "SELECT pw_version FROM users WHERE username = ?", (username,)
        )
        return username, int((pw or {}).get("pw_version") or 0)

    base = (preferred_username or provider_uid).strip() or f"{provider}_user"
    candidate = base
    for tail in ("", f".{provider_uid[:8]}"):
        candidate = base + tail
        if not store.query_one(
            "SELECT username FROM users WHERE username = ?", (candidate,)
        ):
            break

    is_admin = 0 if store.query_one("SELECT username FROM users LIMIT 1") else 1
    store.execute(
        "INSERT INTO users(username, password_hash, pw_version, is_admin, created_at)"
        " VALUES(?,?,0,?,?)",
        (candidate, auth.hash_password(secrets.token_urlsafe(32)), is_admin, store.now()),
    )
    store.execute(
        "INSERT INTO user_identities(provider, provider_uid, username, created_at)"
        " VALUES(?,?,?,?)",
        (provider, provider_uid, candidate, store.now()),
    )
    logger.info("provisioned external user %s via %s", candidate, provider)
    return candidate, 0


def _claim_username(payload: dict[str, Any]) -> str | None:
    claim = config.get("jwt", "claim").strip() or "sub"
    value = payload.get(claim)
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def verify_external_jwt(authorization: str | None) -> str | None:
    """校验外部标准 JWT；成功返回自动开通后的本地用户名，失败返回 None。"""
    if not authorization:
        return None
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    # 标准 JWT 是三段式；内部两段式令牌交给 verify_internal_token。
    if token.count(".") != 2:
        return None

    secret = config.get("jwt", "secret").strip()
    jwks_url = config.get("jwt", "jwks_url").strip()
    if not secret and not jwks_url:
        return None

    global _jwks_client, _jwks_failed_at
    try:
        import jwt

        kwargs: dict[str, Any] = {
            "options": {"require": ["exp"]},
        }
        issuer = config.get("jwt", "issuer").strip()
        audience = config.get("jwt", "audience").strip()
        if issuer:
            kwargs["issuer"] = issuer
        if audience:
            kwargs["audience"] = audience
        if secret:
            payload = jwt.decode(token, secret, algorithms=["HS256"], **kwargs)
        else:
            if not _jwks_client:
                _jwks_client = jwt.PyJWKClient(jwks_url, cache_keys=True)
            if time.time() - _jwks_failed_at < _JWKS_NEGATIVE_TTL:
                return None
            try:
                key = _jwks_client.get_signing_key_from_jwt(token)
            except Exception:  # noqa: BLE001 - JWKS 不可达做负缓存
                _jwks_failed_at = time.time()
                raise
            payload = jwt.decode(
                token, key.key, algorithms=["RS256", "ES256"], **kwargs
            )
    except Exception:  # noqa: BLE001 - 验签失败一律降级 401
        return None

    username = _claim_username(payload)
    if not username:
        return None
    uid = str(payload.get("sub") or username)
    provisioned, _pv = provision_external_user("jwt", uid, username)
    return provisioned
