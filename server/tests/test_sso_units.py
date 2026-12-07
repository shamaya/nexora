# -*- coding: utf-8 -*-
"""多鉴权接入的单元测试：自动开通、外部 JWT、OIDC 交换、LDAP 策略。

纯单测：不连库的走 monkeypatch，需要网络的用 httpx.MockTransport。
"""

from __future__ import annotations

import os
from typing import Any

import pytest

os.environ.setdefault("STUDIO_AUTH_SECRET", "test-only-secret")

from agent_platform import auth, oidc, sso, store  # noqa: E402


# ─── 自动开通 ──────────────────────────────────────────────────────────────────


class FakeStore:
    """内存版 store，模拟 users / user_identities 两张表。"""

    def __init__(self) -> None:
        self.users: list[dict[str, Any]] = []
        self.identities: list[dict[str, Any]] = []

    @staticmethod
    def now() -> str:
        import time

        return str(int(time.time()))

    def query_one(self, sql: str, params: tuple = ()) -> dict | None:
        if "FROM user_identities WHERE provider" in sql:
            p, uid = params
            for row in self.identities:
                if row["provider"] == p and row["provider_uid"] == uid:
                    return dict(row)
            return None
        if "FROM users WHERE username" in sql:
            (name,) = params
            for row in self.users:
                if row["username"] == name:
                    return dict(row)
            return None
        if "FROM users LIMIT" in sql:
            return dict(self.users[0]) if self.users else None
        return None

    def execute(self, sql: str, params: tuple = ()) -> None:
        if "INSERT INTO users" in sql:
            name, pw_hash, is_admin, _now = params
            self.users.append(
                {
                    "username": name,
                    "password_hash": pw_hash,
                    "pw_version": 0,
                    "is_admin": is_admin,
                }
            )
        elif "INSERT INTO user_identities" in sql:
            p, uid, name, _now = params
            self.identities.append(
                {"provider": p, "provider_uid": uid, "username": name}
            )


@pytest.fixture
def fake_store(monkeypatch: pytest.MonkeyPatch) -> FakeStore:
    fs = FakeStore()
    monkeypatch.setattr(sso, "store", fs)
    yield fs
    return fs


def test_provision_creates_user_then_idempotent(fake_store: FakeStore) -> None:
    name1, pv1 = sso.provision_external_user("oidc", "uid-1", "alice")
    name2, pv2 = sso.provision_external_user("oidc", "uid-1", "alice")
    assert name1 == name2 == "alice" and pv1 == pv2 == 0
    assert len(fake_store.users) == 1
    # 非引导态：第二个外部用户不提 admin。
    bob, _ = sso.provision_external_user("jwt", "uid-2", "bob")
    assert fake_store.users[0]["is_admin"] == 1  # 引导态首个用户
    assert next(u for u in fake_store.users if u["username"] == bob)["is_admin"] == 0


def test_provision_bootstrap_first_user_is_admin(
    fake_store: FakeStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    # auth_configured() 查询真实 store；引导态 = 真实库无用户 → 这里直接
    # patch 掉 store.query_one 让第一条查询返回 None。
    monkeypatch.setattr(sso.store, "query_one", fake_store.query_one)
    name, _ = sso.provision_external_user("oidc", "uid-1", "first")
    assert name == "first"
    assert fake_store.users[0]["is_admin"] == 1


def test_provision_renames_on_username_conflict(fake_store: FakeStore) -> None:
    fake_store.users.append(
        {
            "username": "alice",
            "password_hash": "x",
            "pw_version": 0,
            "is_admin": 0,
        }
    )
    name, _ = sso.provision_external_user("oidc", "abcdef123456", "alice")
    assert name == "alice.abcdef12"


# ─── 外部标准 JWT ─────────────────────────────────────────────────────────────


def _hs256_token(secret: str, claims: dict[str, Any]) -> str:
    import jwt

    return jwt.encode(claims, secret, algorithm="HS256")


def test_external_jwt_rejected_without_config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STUDIO_JWT_SECRET", raising=False)
    monkeypatch.delenv("STUDIO_JWT_JWKS_URL", raising=False)
    token = _hs256_token("k", {"sub": "u", "exp": 9999999999})
    assert sso.verify_external_jwt(f"Bearer {token}") is None


def test_external_jwt_two_segment_token_ignored(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("STUDIO_JWT_SECRET", "k")
    internal = auth.issue_token("someone", 0)
    # 内部两段式令牌不归外部 JWT 校验管（由 verify_internal_token 负责）。
    assert sso.verify_external_jwt(f"Bearer {internal}") is None


def test_external_jwt_hs256_provisions(
    monkeypatch: pytest.MonkeyPatch, fake_store: FakeStore
) -> None:
    monkeypatch.setenv("STUDIO_JWT_SECRET", "k")
    monkeypatch.setattr(sso.store, "query_one", fake_store.query_one)
    monkeypatch.setattr(sso.store, "execute", fake_store.execute)
    token = _hs256_token("k", {"sub": "carol", "exp": 9999999999})
    got = sso.verify_external_jwt(f"Bearer {token}")
    assert got == "carol"
    assert any(i["provider"] == "jwt" for i in fake_store.identities)


def test_external_jwt_expired_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUDIO_JWT_SECRET", "k")
    token = _hs256_token("k", {"sub": "u", "exp": 1})
    assert sso.verify_external_jwt(f"Bearer {token}") is None


def test_external_jwt_garbage_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUDIO_JWT_SECRET", "k")
    assert sso.verify_external_jwt("Bearer a.b.c") is None
    assert sso.verify_external_jwt(None) is None
    assert sso.verify_external_jwt("Basic abc") is None


# ─── OIDC（MockTransport，无真实 IdP）────────────────────────────────────────


def _mock_idp(monkeypatch: pytest.MonkeyPatch) -> Any:
    import httpx
    import jwt as pyjwt

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/.well-known/openid-configuration"):
            return httpx.Response(
                200,
                json={
                    "authorization_endpoint": "https://idp.test/authorize",
                    "token_endpoint": "https://idp.test/token",
                    "jwks_uri": "https://idp.test/jwks",
                },
            )
        if url == "https://idp.test/token":
            form = request.read().decode()
            assert "grant_type=authorization_code" in form
            assert "code_verifier=" in form  # PKCE 开启
            id_token = pyjwt.encode(
                {
                    "sub": "oidc-uid-1",
                    "preferred_username": "dave",
                    "exp": 9999999999,
                    "iss": "https://idp.test",
                    "aud": "client-1",
                },
                "idp-secret",
                algorithm="HS256",
            )
            return httpx.Response(
                200, json={"access_token": "at", "id_token": id_token}
            )
        return httpx.Response(404, json={})

    monkeypatch.setenv("STUDIO_OIDC_ISSUER", "https://idp.test")
    monkeypatch.setenv("STUDIO_OIDC_CLIENT_ID", "client-1")
    monkeypatch.setenv("STUDIO_OIDC_CLIENT_SECRET", "idp-secret")
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_oidc_discovery_and_authorization_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    oidc._DISCOVERY_CACHE.clear()
    client = _mock_idp(monkeypatch)
    url = oidc.build_authorization_url(client, "state-1", "verifier-1", "https://app/cb")
    assert url.startswith("https://idp.test/authorize?")
    assert "code_challenge_method=S256" in url
    assert "client_id=client-1" in url


def test_oidc_exchange_and_validate_id_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    oidc._DISCOVERY_CACHE.clear()
    client = _mock_idp(monkeypatch)
    tokens = oidc.exchange_code(client, "code-1", "verifier-1", "https://app/cb")
    claims = oidc.validate_id_token(client, tokens["id_token"])
    assert claims["sub"] == "oidc-uid-1"
    assert claims["preferred_username"] == "dave"


def test_oidc_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STUDIO_OIDC_ISSUER", raising=False)
    assert oidc.oidc_configured() is False


# ─── LDAP ─────────────────────────────────────────────────────────────────────


def test_ldap_not_configured_without_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STUDIO_LDAP_URL", raising=False)
    from agent_platform import ldap_auth

    assert ldap_auth.ldap_configured() is False
    assert ldap_auth.ldap_bind_auth("u", "p") is None


def test_ldap_missing_dependency_degrades(monkeypatch: pytest.MonkeyPatch) -> None:
    from agent_platform import ldap_auth

    monkeypatch.setenv("STUDIO_LDAP_URL", "ldap://x")
    monkeypatch.setenv("STUDIO_LDAP_BIND_TEMPLATE", "uid={username},dc=x")
    real_import = __builtins__.__import__ if hasattr(__builtins__, "__import__") else __import__

    def block(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "ldap3":
            raise ImportError("blocked")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr("builtins.__import__", block)
    assert ldap_auth.ldap_configured() is False
    assert ldap_auth.ldap_bind_auth("u", "p") is None


@pytest.mark.skipif(
    not os.environ.get("STUDIO_TEST_LDAP_URL"), reason="no LDAP server configured"
)
def test_ldap_real_bind() -> None:
    """配置真实 LDAP 后才跑：STUDIO_TEST_LDAP_URL/USER/PASSWORD。"""
    from agent_platform import ldap_auth

    os.environ.setdefault("STUDIO_LDAP_URL", os.environ["STUDIO_TEST_LDAP_URL"])
    os.environ.setdefault(
        "STUDIO_LDAP_BIND_TEMPLATE",
        os.environ.get("STUDIO_TEST_LDAP_TEMPLATE", "uid={username},dc=test"),
    )
    assert (
        ldap_auth.ldap_bind_auth(
            os.environ["STUDIO_TEST_LDAP_USER"], os.environ["STUDIO_TEST_LDAP_PASSWORD"]
        )
        is True
    )
