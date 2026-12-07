# -*- coding: utf-8 -*-
"""OIDC（OpenID Connect）授权码流程。

所有函数显式接收 ``httpx.Client``，生产代码传真实客户端，测试注入
``httpx.MockTransport``，无需真实 IdP。

环境变量：

- ``STUDIO_OIDC_ISSUER``：如 https://idp.example.com（配了即视为启用）；
- ``STUDIO_OIDC_CLIENT_ID`` / ``STUDIO_OIDC_CLIENT_SECRET``；
- ``STUDIO_OIDC_SCOPES``：默认 ``openid profile email``；
- ``STUDIO_OIDC_REDIRECT_URI``：默认由请求的 base_url 推导
  （反向代理场景必须显式配置，否则回调会落到容器内部地址）；
- ``STUDIO_OIDC_FRONTEND_REDIRECT``：登录成功后带 token 跳回的前端页面；
- ``STUDIO_OIDC_PKCE``：默认开启，设为 0 关闭（IdP 不支持时）。
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import time
from typing import Any
from urllib.parse import urlencode

from . import config

logger = logging.getLogger(__name__)

_DISCOVERY_CACHE: dict[str, Any] = {}
_DISCOVERY_TTL = 3600.0


def _issuer() -> str:
    return config.get("oidc", "issuer").strip().rstrip("/")


def _scopes() -> str:
    return config.get("oidc", "scopes").strip()


def oidc_configured() -> bool:
    return config.provider_enabled("oidc")


def pkce_enabled() -> bool:
    return os.environ.get("STUDIO_OIDC_PKCE", "1").strip() not in ("0", "false", "no")


def discovery(client: Any) -> dict[str, Any]:
    """读取并缓存 IdP 的 /.well-known/openid-configuration。"""
    issuer = _issuer()
    cached = _DISCOVERY_CACHE.get(issuer)
    if cached and cached[0] > time.time():
        return cached[1]
    res = client.get(f"{issuer}/.well-known/openid-configuration")
    res.raise_for_status()
    doc = res.json()
    _DISCOVERY_CACHE[issuer] = (time.time() + _DISCOVERY_TTL, doc)
    return doc


def build_authorization_url(
    client: Any, state: str, verifier: str, redirect_uri: str
) -> str:
    """拼授权端点 URL；PKCE S256 默认开启。"""
    params: dict[str, str] = {
        "response_type": "code",
        "client_id": config.get("oidc", "client_id").strip(),
        "redirect_uri": redirect_uri,
        "scope": _scopes(),
        "state": state,
    }
    if pkce_enabled():
        digest = hashlib.sha256(verifier.encode()).digest()
        params["code_challenge"] = base64.urlsafe_b64encode(digest).decode().rstrip("=")
        params["code_challenge_method"] = "S256"
    endpoint = discovery(client).get("authorization_endpoint") or f"{_issuer()}/authorize"
    return f"{endpoint}?{urlencode(params)}"


def exchange_code(
    client: Any, code: str, verifier: str, redirect_uri: str
) -> dict[str, Any]:
    """授权码换 token；失败抛异常由调用方转成登录错误。"""
    endpoint = discovery(client)["token_endpoint"]
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": config.get("oidc", "client_id").strip(),
        "client_secret": config.get("oidc", "client_secret").strip(),
    }
    if pkce_enabled():
        form["code_verifier"] = verifier
    res = client.post(endpoint, data=form)
    res.raise_for_status()
    return res.json()


def validate_id_token(client: Any, id_token: str) -> dict[str, Any]:
    """校验 id_token（RS256 走 jwks_uri，兜底 client_secret HS256）。"""
    import jwt

    doc = discovery(client)
    kwargs: dict[str, Any] = {
        "audience": config.get("oidc", "client_id").strip(),
        "issuer": _issuer(),
        "options": {"require": ["exp", "iss", "aud"]},
    }
    try:
        header = jwt.get_unverified_header(id_token)
        if header.get("alg") in ("RS256", "ES256"):
            jwks_client = jwt.PyJWKClient(doc["jwks_uri"], cache_keys=True)
            key = jwks_client.get_signing_key_from_jwt(id_token)
            return jwt.decode(id_token, key.key, algorithms=[header["alg"]], **kwargs)
    except jwt.PyJWTError:
        raise
    secret = config.get("oidc", "client_secret").strip()
    if not secret:
        raise ValueError("id_token signed with unexpected algorithm")
    return jwt.decode(id_token, secret, algorithms=["HS256"], **kwargs)
