# -*- coding: utf-8 -*-
"""pytest 公共夹具。

默认只跑不需要服务的单测；带 ``integration`` 标记的用例需要一个已经运行
在 ``STUDIO_BASE_URL``（默认 http://127.0.0.1:8000）上的后端，以及一对可用
于登录的管理员账号（``STUDIO_TEST_USER`` / ``STUDIO_TEST_PASSWORD``）。
服务不可达或账号不可用时整组跳过，不会让本地门禁误报失败。
"""

from __future__ import annotations

import os
import uuid

import pytest

# 单测不需要真实密钥，避免在仓库 data/ 目录里留下密钥文件。
os.environ.setdefault("STUDIO_AUTH_SECRET", "test-only-secret")

BASE_URL = os.environ.get("STUDIO_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
ADMIN_USER = os.environ.get("STUDIO_TEST_USER", "111")
ADMIN_PASSWORD = os.environ.get("STUDIO_TEST_PASSWORD", "Aa123456")


@pytest.fixture(scope="session")
def api():
    """已登录管理员的 httpx 客户端；后端不可用时跳过整组用例。"""
    httpx = pytest.importorskip("httpx")
    client = httpx.Client(base_url=BASE_URL, timeout=15.0)
    try:
        client.get("/platform/auth/status")
    except Exception:  # noqa: BLE001 - 连接失败一律视为服务未启动
        client.close()
        pytest.skip(f"backend not reachable at {BASE_URL}")
    res = client.post(
        "/platform/auth/login",
        json={"username": ADMIN_USER, "password": ADMIN_PASSWORD},
    )
    if res.status_code != 200:
        client.close()
        pytest.skip("test admin account is not available")
    client.headers.update(
        {
            "Authorization": f"Bearer {res.json()['token']}",
            "X-User-ID": ADMIN_USER,
        }
    )
    yield client
    client.close()


@pytest.fixture
def guest(api):
    """临时非管理员账号，用后自动删除。"""
    name = f"regr_{uuid.uuid4().hex[:10]}"
    res = api.post(
        "/platform/auth/users",
        json={"username": name, "password": "Aa123456"},
    )
    assert res.status_code == 200, res.text
    login = api.post(
        "/platform/auth/login",
        json={"username": name, "password": "Aa123456"},
    )
    assert login.status_code == 200, login.text
    headers = {
        "Authorization": f"Bearer {login.json()['token']}",
        "X-User-ID": name,
    }
    yield {"name": name, "headers": headers}
    api.delete(f"/platform/auth/users/{name}")
