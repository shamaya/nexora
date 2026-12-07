# -*- coding: utf-8 -*-
"""鉴权配置统一读取层：数据库（前端设置页）优先，环境变量兜底。

敏感值（OIDC client_secret / LDAP 绑定密码 / 外部 JWT secret）用
Fernet 对称加密后存入 platform_settings，密钥由 ``STUDIO_AUTH_SECRET``
经 SHA-256 派生，因此换 secret 后旧密文无法解密——这是有意的：
轮换主密钥等于作废旧的外部身份配置。
"""

from __future__ import annotations

import base64
import hashlib
import os
from typing import Any

from . import store

# 每个 provider 的字段：DB 键后缀 → (环境变量名, 默认值, 是否敏感)
FIELDS: dict[str, dict[str, tuple[str, str, bool]]] = {
    "oidc": {
        "enabled": ("", "", False),
        "issuer": ("STUDIO_OIDC_ISSUER", "", False),
        "client_id": ("STUDIO_OIDC_CLIENT_ID", "", False),
        "client_secret": ("STUDIO_OIDC_CLIENT_SECRET", "", True),
        "scopes": ("STUDIO_OIDC_SCOPES", "openid profile email", False),
        "redirect_uri": ("STUDIO_OIDC_REDIRECT_URI", "", False),
        "frontend_redirect": ("STUDIO_OIDC_FRONTEND_REDIRECT", "/oidc/callback", False),
    },
    "ldap": {
        "enabled": ("", "", False),
        "url": ("STUDIO_LDAP_URL", "", False),
        "base_dn": ("STUDIO_LDAP_BASE_DN", "", False),
        "bind_template": ("STUDIO_LDAP_BIND_TEMPLATE", "", False),
        "bind_password": ("STUDIO_LDAP_BIND_PASSWORD", "", True),
        "timeout": ("STUDIO_LDAP_TIMEOUT", "5", False),
    },
    "jwt": {
        "enabled": ("", "", False),
        "jwks_url": ("STUDIO_JWT_JWKS_URL", "", False),
        "secret": ("STUDIO_JWT_SECRET", "", True),
        "issuer": ("STUDIO_JWT_ISSUER", "", False),
        "audience": ("STUDIO_JWT_AUDIENCE", "", False),
        "claim": ("STUDIO_JWT_CLAIM", "sub", False),
    },
}


def _db_key(provider: str, name: str) -> str:
    return f"auth.{provider}.{name}"


def _fernet() -> Any:
    from cryptography.fernet import Fernet

    # 懒导入 auth 避免循环依赖（auth 会在模块级 import config）。
    from . import auth

    key = base64.urlsafe_b64encode(hashlib.sha256(auth._secret()).digest())
    return Fernet(key)


def encrypt(value: str) -> str:
    if not value:
        return ""
    return _fernet().encrypt(value.encode()).decode()


def decrypt(value: str) -> str:
    if not value:
        return ""
    try:
        return _fernet().decrypt(value.encode()).decode()
    except Exception:  # noqa: BLE001 - 主密钥已轮换或数据损坏
        return ""


def get(provider: str, name: str) -> str:
    """取值：DB 优先，其次环境变量，最后默认值。"""
    env_name, default, sensitive = FIELDS[provider][name]
    raw = store.get_setting(_db_key(provider, name))
    if raw is not None:
        if sensitive:
            return decrypt(raw)
        return raw
    if env_name:
        return os.environ.get(env_name, default)
    return default


def get_bool(provider: str, name: str) -> bool:
    return str(get(provider, name)).strip().lower() in ("1", "true", "yes", "on")


def _explicit_enabled(provider: str) -> bool | None:
    raw = store.get_setting(_db_key(provider, "enabled"))
    if raw is None:
        return None
    return raw.strip().lower() in ("1", "true", "yes", "on")


def provider_enabled(provider: str) -> bool:
    """启用判定：显式开关优先；未设置时按"必要字段是否齐全"推断。"""
    explicit = _explicit_enabled(provider)
    if explicit is not None:
        if not explicit:
            return False
    if provider == "oidc":
        return bool(get("oidc", "issuer").strip() and get("oidc", "client_id").strip())
    if provider == "ldap":
        if not (get("ldap", "url").strip() and get("ldap", "bind_template").strip()):
            return False
        try:
            import ldap3  # noqa: F401
        except ImportError:
            return False
        return True
    if provider == "jwt":
        return bool(get("jwt", "secret").strip() or get("jwt", "jwks_url").strip())
    return False


def providers_enabled() -> dict[str, bool]:
    return {name: provider_enabled(name) for name in FIELDS}


def _source(provider: str, name: str) -> str:
    return "db" if store.get_setting(_db_key(provider, name)) is not None else "env"


def masked_view() -> dict[str, Any]:
    """给前端的视图：敏感字段只暴露是否已设置，另附每项来源。"""
    out: dict[str, Any] = {}
    for provider, fields in FIELDS.items():
        item: dict[str, Any] = {}
        sources: dict[str, str] = {}
        for name, (_env, _default, sensitive) in fields.items():
            if sensitive:
                item[f"has_{name}"] = bool(get(provider, name))
            elif name != "enabled":
                item[name] = get(provider, name)
            sources[name] = _source(provider, name)
        item["enabled"] = provider_enabled(provider)
        item["source"] = sources
        out[provider] = item
    return out


def save(payload: dict[str, Any]) -> dict[str, Any]:
    """保存前端提交的配置；敏感字段留空=不修改，clear_<name>=true 清除。"""
    for provider, fields in FIELDS.items():
        block = payload.get(provider)
        if not isinstance(block, dict):
            continue
        for name, (_env, _default, sensitive) in fields.items():
            if name == "enabled":
                if "enabled" in block:
                    store.set_setting(
                        _db_key(provider, name), "1" if block.get("enabled") else "0"
                    )
                continue
            if sensitive:
                if block.get(f"clear_{name}"):
                    store.delete_setting(_db_key(provider, name))
                elif str(block.get(name) or "").strip():
                    store.set_setting(
                        _db_key(provider, name), encrypt(str(block[name]).strip())
                    )
                continue
            if name in block:
                store.set_setting(_db_key(provider, name), str(block.get(name) or ""))
    return masked_view()
