# -*- coding: utf-8 -*-
"""接口回归：反馈、导出、自定义工具与权限边界。

需要本地后端已启动并存在可用管理员账号（见 conftest）。所有数据都带随机
后缀并在用例结束时清理，避免污染开发库。
"""

from __future__ import annotations

import csv
import io
import uuid

import pytest

pytestmark = pytest.mark.integration


def _rows(response) -> list[dict[str, str]]:
    text = response.text
    assert text.startswith("\ufeff"), "CSV 必须带 UTF-8 BOM"
    return list(csv.DictReader(io.StringIO(text.lstrip("\ufeff"))))


def _login(api, username: str, password: str = "Aa123456") -> dict[str, str]:
    res = api.post(
        "/platform/auth/login", json={"username": username, "password": password}
    )
    assert res.status_code == 200, res.text
    return {
        "Authorization": f"Bearer {res.json()['token']}",
        "X-User-ID": username,
    }


@pytest.fixture
def feedback_ctx(api, guest):
    agent_id = f"regr_agent_{uuid.uuid4().hex[:8]}"
    session_id = f"regr_sess_{uuid.uuid4().hex[:8]}"
    message_id = f"regr_msg_{uuid.uuid4().hex[:8]}"
    body = {
        "agent_id": agent_id,
        "session_id": session_id,
        "message_id": message_id,
        "rating": "up",
        "comment": "",
    }
    yield {"body": body, "agent_id": agent_id, "session_id": session_id}
    api.delete(f"/platform/feedback/{message_id}", headers=guest["headers"])


def test_feedback_upsert_and_delete(api, guest, feedback_ctx):
    body = feedback_ctx["body"]
    headers = guest["headers"]

    first = api.put("/platform/feedback", json=body, headers=headers)
    assert first.status_code == 200, first.text
    created = first.json()["feedback"]
    assert created["rating"] == "up"

    second = api.put(
        "/platform/feedback",
        json={**body, "rating": "down", "comment": "回答跑题"},
        headers=headers,
    )
    assert second.status_code == 200, second.text
    updated = second.json()["feedback"]
    assert updated["id"] == created["id"], "同一 (user, message) 应更新而不是新增"
    assert updated["rating"] == "down"
    assert updated["comment"] == "回答跑题"
    assert updated["created_at"] == created["created_at"], "created_at 不应被覆盖"

    listed = api.get(
        f"/platform/feedback/session/{feedback_ctx['session_id']}", headers=headers
    )
    assert listed.status_code == 200
    assert len(listed.json()["feedback"]) == 1

    # 同 session 的其他用户看不到这条反馈
    admin_view = api.get(
        f"/platform/feedback/session/{feedback_ctx['session_id']}"
    ).json()["feedback"]
    assert admin_view == []

    removed = api.delete(
        f"/platform/feedback/{feedback_ctx['body']['message_id']}", headers=headers
    )
    assert removed.status_code == 200
    assert (
        api.get(
            f"/platform/feedback/session/{feedback_ctx['session_id']}", headers=headers
        ).json()["feedback"]
        == []
    )


@pytest.mark.parametrize(
    "patch",
    [
        {"rating": "meh"},
        {"message_id": ""},
        {"session_id": ""},
        {"comment": "x" * 2001},
        {"message_id": "m" * 129},
    ],
)
def test_feedback_validation(api, guest, feedback_ctx, patch):
    res = api.put(
        "/platform/feedback",
        json={**feedback_ctx["body"], **patch},
        headers=guest["headers"],
    )
    assert res.status_code == 400, res.text


def test_feedback_summary_hides_other_users_comments(api, guest, feedback_ctx):
    agent_id = feedback_ctx["agent_id"]
    guest_message = feedback_ctx["body"]["message_id"]
    admin_message = f"regr_admin_{uuid.uuid4().hex[:8]}"
    base = {
        "agent_id": agent_id,
        "session_id": feedback_ctx["session_id"],
        "rating": "down",
    }
    try:
        assert (
            api.put(
                "/platform/feedback",
                json={**base, "message_id": guest_message, "comment": "GUEST_NOTE"},
                headers=guest["headers"],
            ).status_code
            == 200
        )
        assert (
            api.put(
                "/platform/feedback",
                json={**base, "message_id": admin_message, "comment": "ADMIN_ONLY_NOTE"},
            ).status_code
            == 200
        )

        scope = {"agent_id": agent_id}
        admin_comments = {
            item["comment"]
            for item in api.get("/platform/feedback/summary", params=scope).json()[
                "recent_comments"
            ]
        }
        assert admin_comments == {"GUEST_NOTE", "ADMIN_ONLY_NOTE"}

        guest_summary = api.get(
            "/platform/feedback/summary", params=scope, headers=guest["headers"]
        ).json()
        assert guest_summary["totals"]["total"] == 2, "聚合计数对所有人可见"
        assert [item["comment"] for item in guest_summary["recent_comments"]] == [
            "GUEST_NOTE"
        ], "非管理员只能看到自己的备注"
    finally:
        api.delete(f"/platform/feedback/{admin_message}")


def test_audit_export_is_scoped_and_escaped(api):
    name = f"=regr_{uuid.uuid4().hex[:8]}"
    created = api.post(
        "/platform/auth/users", json={"username": name, "password": "Aa123456"}
    )
    assert created.status_code == 200, created.text
    headers = _login(api, name)
    try:
        # 审计只记录写操作，这里制造一条属于该用户的记录。
        res = api.put(
            "/platform/feedback",
            json={
                "agent_id": "regr_agent_csv",
                "session_id": "regr_sess_csv",
                "message_id": f"regr_csv_{uuid.uuid4().hex[:8]}",
                "rating": "up",
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text

        scoped = api.get(
            "/platform/audit/export.csv",
            params={"limit": 500, "method": "PUT", "q": "/platform/feedback"},
            headers=headers,
        )
        assert scoped.status_code == 200
        rows = _rows(scoped)
        assert rows, "应至少导出一条本人的审计记录"
        # 用户名以 = 开头，CSV 里会被中和成 '=...，两种形式都算本人记录。
        assert all(row["user"] in (name, "'" + name) for row in rows), (
            "非管理员只能导出自己的记录"
        )

        admin = api.get(
            "/platform/audit/export.csv",
            params={"limit": 500, "q": "/platform/feedback"},
        )
        assert admin.status_code == 200
        assert any(row["user"] == "'" + name for row in _rows(admin)), (
            "以 = 开头的用户名必须被单引号中和"
        )
    finally:
        api.delete(f"/platform/auth/users/{name}")


def test_usage_export_limits_rows(api, guest):
    admin = api.get("/platform/usage/export.csv", params={"days": 7, "limit": 1})
    assert admin.status_code == 200
    assert len(_rows(admin)) <= 1

    scoped = api.get(
        "/platform/usage/export.csv", params={"days": 7}, headers=guest["headers"]
    )
    assert scoped.status_code == 200


@pytest.fixture
def tool_ctx(api):
    created: list[str] = []

    def make(payload: dict) -> str:
        res = api.post("/platform/tools", json=payload)
        assert res.status_code == 200, res.text
        created.append(res.json()["id"])
        return created[-1]

    yield make
    for tool_id in created:
        api.delete(f"/platform/tools/{tool_id}")


def test_tool_ssrf_and_stats(api, guest, tool_ctx):
    private = {
        "name": "regr-private",
        "description": "temp",
        "method": "GET",
        "url": "http://127.0.0.1:8000/docs",
    }
    denied = api.post("/platform/tools", json=private, headers=guest["headers"])
    assert denied.status_code == 400, denied.text

    tool_id = tool_ctx(private)

    bad_headers = api.put(
        f"/platform/tools/{tool_id}", json={"headers": "not-an-object"}
    )
    assert bad_headers.status_code == 400

    blocked_test = api.post(
        f"/platform/tools/{tool_id}/test", json={"args": {}}, headers=guest["headers"]
    )
    assert blocked_test.status_code == 400, "普通用户不能测试内网工具"

    tested = api.post(f"/platform/tools/{tool_id}/test", json={"args": {}})
    assert tested.status_code == 200 and tested.json()["status"] == 200, tested.text

    row = next(
        item for item in api.get("/platform/tools").json()["tools"] if item["id"] == tool_id
    )
    assert row["call_count"] == 1
    assert row["last_status"] == 200
    assert row["last_called_at"]
