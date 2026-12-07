# -*- coding: utf-8 -*-
"""前端可配置多鉴权的单元测试：加密入库、掩码视图、DB 优先、接口鉴权。

用内存 FakeStore 替换 ``platform_settings`` 读写，不触碰真实数据库；
接口层用 ``TestClient`` + patch ``_require_admin`` 验证 403/400 分支。
"""

from __future__ import annotations

import importlib
import os
from typing import Any

import pytest

os.environ.setdefault("STUDIO_AUTH_SECRET", "test-only-secret")

from agent_platform import config  # noqa: E402

# 注意：包 __init__ 把 APIRouter 以 ``router`` 名字导出，会遮蔽同名子模块，
# 所以这里用 importlib 取真正的模块对象，才能 monkeypatch 模块内的函数。
router_mod = importlib.import_module("agent_platform.router")


class FakeSettingsStore:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def get_setting(self, key: str) -> str | None:
        return self.data.get(key)

    def set_setting(self, key: str, value: str) -> None:
        self.data[key] = value

    def delete_setting(self, key: str) -> None:
        self.data.pop(key, None)


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeSettingsStore:
    fs = FakeSettingsStore()
    for name in ("get_setting", "set_setting", "delete_setting"):
        monkeypatch.setattr(config.store, name, getattr(fs, name))
    for env in tuple(os.environ):
        if env.startswith(("STUDIO_OIDC_", "STUDIO_LDAP_", "STUDIO_JWT_")):
            monkeypatch.delenv(env, raising=False)
    return fs


# ─── 加密与掩码 ────────────────────────────────────────────────────────────────


def test_secret_is_encrypted_and_never_echoed(fake: FakeSettingsStore) -> None:
    config.save({"oidc": {"client_secret": "top-secret"}})
    raw = fake.data["auth.oidc.client_secret"]
    assert raw != "top-secret"
    assert raw.startswith("gAAAA")  # Fernet token 前缀
    assert config.get("oidc", "client_secret") == "top-secret"

    view = config.masked_view()
    assert view["oidc"]["has_client_secret"] is True
    assert "client_secret" not in view["oidc"]
    assert "top-secret" not in str(view)


def test_blank_secret_keeps_existing(fake: FakeSettingsStore) -> None:
    config.save({"jwt": {"secret": "abc"}})
    config.save({"jwt": {"secret": ""}})
    assert config.get("jwt", "secret") == "abc"


def test_clear_secret_removes_value(fake: FakeSettingsStore) -> None:
    config.save({"ldap": {"bind_password": "pw"}})
    assert config.get("ldap", "bind_password") == "pw"
    config.save({"ldap": {"clear_bind_password": True}})
    assert config.get("ldap", "bind_password") == ""
    assert config.masked_view()["ldap"]["has_bind_password"] is False


# ─── 优先级与启用推断 ──────────────────────────────────────────────────────────


def test_db_overrides_env(fake: FakeSettingsStore, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUDIO_OIDC_ISSUER", "https://env.example")
    assert config.get("oidc", "issuer") == "https://env.example"
    assert config.masked_view()["oidc"]["source"]["issuer"] == "env"

    config.save({"oidc": {"issuer": "https://db.example"}})
    assert config.get("oidc", "issuer") == "https://db.example"
    assert config.masked_view()["oidc"]["source"]["issuer"] == "db"


def test_enabled_inference_and_explicit_switch(fake: FakeSettingsStore) -> None:
    assert config.provider_enabled("oidc") is False
    config.save({"oidc": {"issuer": "https://idp", "client_id": "cid"}})
    assert config.provider_enabled("oidc") is True
    # 显式关掉后即便字段齐全也视为停用
    config.save({"oidc": {"enabled": False}})
    assert config.provider_enabled("oidc") is False
    config.save({"oidc": {"enabled": True}})
    assert config.provider_enabled("oidc") is True


# ─── 接口层 ────────────────────────────────────────────────────────────────────


def _client(monkeypatch: pytest.MonkeyPatch) -> Any:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(router_mod.router)
    monkeypatch.setattr(router_mod, "_require_admin", lambda authorization: "admin")
    return TestClient(app)


def test_endpoints_require_admin(
    fake: FakeSettingsStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import HTTPException

    client = _client(monkeypatch)

    def deny(_authorization: str | None) -> str:
        raise HTTPException(403, "admin only")

    monkeypatch.setattr(router_mod, "_require_admin", deny)
    assert client.get("/platform/settings/auth").status_code == 403
    assert (
        client.put("/platform/settings/auth", json={"oidc": {"issuer": "x"}}).status_code
        == 403
    )
    assert (
        client.post("/platform/settings/auth/test", json={"provider": "oidc"}).status_code
        == 403
    )


def test_get_and_put_roundtrip(
    fake: FakeSettingsStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _client(monkeypatch)
    res = client.get("/platform/settings/auth")
    assert res.status_code == 200
    body = res.json()
    assert body["oidc"]["has_client_secret"] is False

    saved = client.put(
        "/platform/settings/auth",
        json={"oidc": {"enabled": True, "issuer": "https://idp", "client_id": "cid", "client_secret": "s"}},
    )
    assert saved.status_code == 200
    assert saved.json()["oidc"]["has_client_secret"] is True
    assert fake.data["auth.oidc.client_secret"] != "s"


def test_test_endpoint_validates_provider(
    fake: FakeSettingsStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _client(monkeypatch)
    assert (
        client.post("/platform/settings/auth/test", json={"provider": "nope"}).status_code
        == 400
    )
    # 未配置 issuer 时返回可读的失败信息，而不是 500
    res = client.post("/platform/settings/auth/test", json={"provider": "oidc"})
    assert res.status_code == 200
    assert res.json()["ok"] is False
