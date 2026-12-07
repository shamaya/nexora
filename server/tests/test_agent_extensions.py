# -*- coding: utf-8 -*-
"""对外能力（参数 schema / 自由 input / 上下文渲染）的纯函数单测。"""

from __future__ import annotations

import asyncio
import importlib
import json
import os

import pytest
from fastapi import HTTPException

from agent_platform import agent_extensions as ext

DEFINITIONS = [
    {
        "name": "tone",
        "type": "enum",
        "required": True,
        "default": None,
        "has_default": False,
        "description": "",
        "enum": ["formal", "casual"],
    },
    {
        "name": "language",
        "type": "string",
        "required": False,
        "default": "zh",
        "has_default": True,
        "description": "",
        "enum": [],
    },
    {
        "name": "retries",
        "type": "integer",
        "required": False,
        "default": None,
        "has_default": False,
        "description": "",
        "enum": [],
    },
]


@pytest.fixture
def definitions(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ext, "list_parameters", lambda agent_id: DEFINITIONS)


def _status(callable_, *args):
    with pytest.raises(HTTPException) as info:
        callable_(*args)
    return info.value.status_code


# ─── 行为参数 ──────────────────────────────────────────────────────────────────


def test_unknown_parameter_is_rejected(definitions: None) -> None:
    with pytest.raises(HTTPException) as info:
        ext.resolve_parameters("a1", {"tone": "formal", "nope": 1})
    assert info.value.status_code == 400
    assert "unknown parameter" in info.value.detail


def test_missing_required_parameter_is_rejected(definitions: None) -> None:
    with pytest.raises(HTTPException) as info:
        ext.resolve_parameters("a1", {})
    assert info.value.status_code == 400
    assert "missing required parameter" in info.value.detail


def test_defaults_fill_optional_parameters(definitions: None) -> None:
    resolved = ext.resolve_parameters("a1", {"tone": "casual"})
    assert resolved == {"tone": "casual", "language": "zh"}


def test_type_and_enum_are_enforced(definitions: None) -> None:
    assert _status(ext.resolve_parameters, "a1", {"tone": "loud"}) == 400
    assert _status(ext.resolve_parameters, "a1", {"tone": "formal", "retries": "3"}) == 400
    assert _status(ext.resolve_parameters, "a1", {"tone": "formal", "retries": True}) == 400
    assert ext.resolve_parameters("a1", {"tone": "formal", "retries": 3})["retries"] == 3


def test_parameters_must_be_object(definitions: None) -> None:
    assert _status(ext.resolve_parameters, "a1", ["formal"]) == 400


# ─── 自由 input ────────────────────────────────────────────────────────────────


def test_input_is_optional_object() -> None:
    assert ext.validate_input(None) == {}
    assert ext.validate_input({"order_id": "A-1"}) == {"order_id": "A-1"}
    assert _status(ext.validate_input, ["A-1"]) == 400


def test_input_top_level_keys_are_capped() -> None:
    payload = {f"k{i}": i for i in range(ext.MAX_INPUT_KEYS + 1)}
    with pytest.raises(HTTPException) as info:
        ext.validate_input(payload)
    assert info.value.status_code == 400
    assert "too many" in info.value.detail


def test_input_depth_is_capped() -> None:
    # 4 层容器是允许的；第 5 层开始拒绝。
    ext.validate_input({"a": {"b": {"c": {"d": 1}}}})
    with pytest.raises(HTTPException) as info:
        ext.validate_input({"a": {"b": {"c": {"d": {"e": 1}}}}})
    assert info.value.status_code == 400
    assert "nested too deeply" in info.value.detail


def test_input_size_returns_413() -> None:
    payload = {"blob": "x" * (ext.MAX_INPUT_BYTES + 1)}
    with pytest.raises(HTTPException) as info:
        ext.validate_input(payload)
    assert info.value.status_code == 413


# ─── 上下文渲染 ────────────────────────────────────────────────────────────────


def test_render_context_uses_fixed_blocks() -> None:
    text = ext.render_context({"tone": "formal"}, {"order_id": "A-1"})
    assert text.startswith("[任务参数]\n")
    assert "- tone: \"formal\"" in text
    assert "[/任务参数]" in text
    assert "[输入数据]" in text
    assert '"order_id": "A-1"' in text
    assert text.endswith("\n\n")


def test_render_context_empty_when_nothing_provided() -> None:
    assert ext.render_context({}, {}) == ""


def test_render_context_preserves_braces_without_template_eval() -> None:
    text = ext.render_context({}, {"template": "{{ user.name }}"})
    assert "{{ user.name }}" in text
    json.loads(text.split("[输入数据]\n", 1)[1].rsplit("\n[/输入数据]", 1)[0])


# ─── 假存储：只实现技能绑定 / 参数表用到的几条 SQL ────────────────────────────


class FakeStore:
    """用内存表模拟 agent_skill_bindings / agent_parameters 的读写。"""

    def __init__(self) -> None:
        self.skill_bindings: dict[str, dict] = {}
        self.parameters: dict[str, dict] = {}
        self._seq = 0

    def new_id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}_{self._seq}"

    def now(self) -> str:
        return "2026-08-01T00:00:00"

    def _bindings(self, agent_id: str, active: int | None = None) -> list[dict]:
        rows = [
            dict(row)
            for row in self.skill_bindings.values()
            if row["agent_id"] == agent_id
        ]
        if active is not None:
            rows = [row for row in rows if row["active"] == active]
        rows.sort(key=lambda row: row["created_at"])
        return rows

    def query(self, sql: str, params: tuple = ()) -> list[dict]:
        text = " ".join(sql.split())
        if "FROM custom_skills" in text:
            return []
        if "FROM agent_skill_bindings" in text:
            active = 1 if "active = 1" in text else (0 if "active = 0" in text else None)
            return self._bindings(params[0], active)
        if "FROM agent_parameters" in text:
            rows = [
                dict(row)
                for row in self.parameters.values()
                if row["agent_id"] == params[0]
            ]
            rows.sort(key=lambda row: row["created_at"])
            return rows
        raise AssertionError(f"unexpected query: {sql}")

    def query_one(self, sql: str, params: tuple = ()) -> dict | None:
        text = " ".join(sql.split())
        if "MAX(updated_at)" in text:
            rows = self._bindings(params[0])
            return {"rev": max((row["updated_at"] for row in rows), default=None)}
        if "SELECT id FROM agent_skill_bindings" in text:
            for row in self.skill_bindings.values():
                if row["agent_id"] == params[0] and row["skill_name"] == params[1]:
                    return {"id": row["id"]}
            return None
        raise AssertionError(f"unexpected query_one: {sql}")

    def execute(self, sql: str, params: tuple = ()) -> None:
        text = " ".join(sql.split())
        if text.startswith("UPDATE agent_skill_bindings SET active = 0"):
            stamp, agent_id = params
            for row in self.skill_bindings.values():
                if row["agent_id"] == agent_id:
                    row["active"] = 0
                    row["updated_at"] = stamp
            return
        if text.startswith("UPDATE agent_skill_bindings SET skill_path"):
            path, display_name, description, stamp, row_id = params
            self.skill_bindings[row_id].update(
                skill_path=path,
                display_name=display_name,
                description=description,
                active=1,
                updated_at=stamp,
            )
            return
        if text.startswith("INSERT INTO agent_skill_bindings"):
            row_id, agent_id, name, path, display_name, description, created, updated = params
            self.skill_bindings[row_id] = {
                "id": row_id,
                "agent_id": agent_id,
                "skill_name": name,
                "skill_path": path,
                "display_name": display_name,
                "description": description,
                "active": 1,
                "created_at": created,
                "updated_at": updated,
            }
            return
        if text.startswith("DELETE FROM agent_skill_bindings"):
            self.skill_bindings.pop(params[0], None)
            return
        if text.startswith("DELETE FROM agent_parameters"):
            for row_id in [
                key
                for key, row in self.parameters.items()
                if row["agent_id"] == params[0]
            ]:
                self.parameters.pop(row_id)
            return
        if text.startswith("INSERT INTO agent_parameters"):
            (
                row_id,
                agent_id,
                name,
                ptype,
                required,
                default_value,
                description,
                enum_values,
                created,
                updated,
            ) = params
            self.parameters[row_id] = {
                "id": row_id,
                "agent_id": agent_id,
                "name": name,
                "type": ptype,
                "required": required,
                "default_value": default_value,
                "description": description,
                "enum_values": enum_values,
                "created_at": created,
                "updated_at": updated,
            }
            return
        raise AssertionError(f"unexpected execute: {sql}")


@pytest.fixture
def fake_store(monkeypatch: pytest.MonkeyPatch) -> FakeStore:
    fake = FakeStore()
    for name in ("query", "query_one", "execute", "new_id", "now"):
        monkeypatch.setattr(ext.store, name, getattr(fake, name))
    return fake


@pytest.fixture
def skills_dir(tmp_path, monkeypatch: pytest.MonkeyPatch):
    """两个合法技能目录，并把自定义技能根目录指到临时目录。"""
    monkeypatch.setattr(ext, "CUSTOM_SKILLS_DIR", str(tmp_path))
    dirs = []
    for name in ("skill-a", "skill-b"):
        path = tmp_path / name
        path.mkdir()
        (path / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: {name} desc\n---\n",
            encoding="utf-8",
        )
        dirs.append(path)
    return dirs


# ─── 技能绑定 ──────────────────────────────────────────────────────────────────


def test_save_skills_binds_and_soft_deletes(
    fake_store: FakeStore, skills_dir
) -> None:
    skill_a, skill_b = skills_dir
    assert ext.save_skills("a1", [{"name": "skill-a", "path": str(skill_a)}]) == [
        {
            "id": "bind_1",
            "name": "skill-a",
            "display_name": "skill-a",
            "description": "",
            "path": os.path.realpath(str(skill_a)),
            "updated_at": fake_store.now(),
        }
    ]

    bound = ext.save_skills("a1", [{"name": "skill-b", "path": str(skill_b)}])
    assert [item["name"] for item in bound] == ["skill-b"]
    # 旧绑定只软删，等下次运行时从 workspace 移除。
    stale = fake_store._bindings("a1", active=0)
    assert [row["skill_name"] for row in stale] == ["skill-a"]
    assert ext.skills_revision("a1") == fake_store.now()


def test_save_skills_rejects_paths_outside_skill_roots(
    fake_store: FakeStore, skills_dir, tmp_path
) -> None:
    outside = tmp_path.parent / "outside-skill"
    outside.mkdir(exist_ok=True)
    with pytest.raises(HTTPException) as info:
        ext.save_skills("a1", [{"name": "evil", "path": str(outside)}])
    assert info.value.status_code == 400
    assert "outside the allowed skill directories" in info.value.detail


def test_save_skills_rejects_missing_dir_and_duplicates(
    fake_store: FakeStore, skills_dir, tmp_path
) -> None:
    skill_a, _ = skills_dir
    assert _status(ext.save_skills, "a1", [{"name": "x", "path": str(tmp_path / "nope")}]) == 400
    assert (
        _status(
            ext.save_skills,
            "a1",
            [
                {"name": "skill-a", "path": str(skill_a)},
                {"name": "skill-a", "path": str(skill_a)},
            ],
        )
        == 400
    )


def test_available_skills_reads_builtin_frontmatter(
    fake_store: FakeStore, tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    builtin = tmp_path / "builtin"
    entry = builtin / "x"
    entry.mkdir(parents=True)
    (entry / "SKILL.md").write_text(
        "---\nname: x-skill\ndescription: X desc\n---\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(ext, "SKILLS_ROOT", str(builtin))

    items = ext.available_skills("u1")
    assert items == [
        {
            "name": "x-skill",
            "display_name": "x-skill",
            "description": "X desc",
            "path": str(entry),
            "source": "builtin",
        }
    ]


def test_ensure_agent_skills_installs_active_and_removes_stale(
    fake_store: FakeStore, skills_dir, monkeypatch: pytest.MonkeyPatch
) -> None:
    skill_a, skill_b = skills_dir
    ext.save_skills("a1", [{"name": "skill-a", "path": str(skill_a)}])
    ext.save_skills("a1", [{"name": "skill-b", "path": str(skill_b)}])

    calls: list[tuple[str, str, dict]] = []

    class FakeResponse:
        status_code = 200

    class FakeClient:
        instances: list["FakeClient"] = []

        def __init__(self, *args, **kwargs) -> None:
            FakeClient.instances.append(self)

        async def __aenter__(self) -> "FakeClient":
            return self

        async def __aexit__(self, *exc) -> bool:
            return False

        async def post(self, url: str, **kwargs) -> FakeResponse:
            calls.append(("POST", url, kwargs))
            return FakeResponse()

        async def delete(self, url: str, **kwargs) -> FakeResponse:
            calls.append(("DELETE", url, kwargs))
            return FakeResponse()

    monkeypatch.setattr(ext.httpx, "AsyncClient", FakeClient)

    async def fake_session(agent_id: str, user_id: str) -> str:
        return "sess-1"

    monkeypatch.setattr(ext, "_workspace_session", fake_session)

    installed = asyncio.run(ext.ensure_agent_skills("a1", "u1"))
    assert installed == ["skill-b"]

    deletes = [call for call in calls if call[0] == "DELETE"]
    posts = [call for call in calls if call[0] == "POST"]
    assert deletes[0][1].endswith("/workspace/skill/skill-a")
    assert posts[0][2]["json"]["skill_path"] == os.path.realpath(str(skill_b))

    remaining = fake_store._bindings("a1")
    assert [row["skill_name"] for row in remaining] == ["skill-b"]
    assert remaining[0]["active"] == 1


def test_ensure_agent_skills_skips_workspace_when_nothing_bound(
    fake_store: FakeStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    class FakeClient:
        instances: list["FakeClient"] = []

        def __init__(self, *args, **kwargs) -> None:
            FakeClient.instances.append(self)

    monkeypatch.setattr(ext.httpx, "AsyncClient", FakeClient)

    assert asyncio.run(ext.ensure_agent_skills("a1", "u1")) == []
    assert FakeClient.instances == []


# ─── 参数持久化与 resolve ──────────────────────────────────────────────────────


def test_save_parameters_roundtrip_and_defaults(fake_store: FakeStore) -> None:
    saved = ext.save_parameters(
        "a1",
        [
            {"name": "tone", "type": "enum", "required": True, "enum": ["formal", "casual"]},
            {"name": "language", "type": "string", "default": "zh", "description": "语言"},
            {"name": "retries", "type": "integer", "default": 2},
            {"name": "ratio", "type": "number", "default": 0.5},
            {"name": "flag", "type": "boolean", "default": False},
        ],
    )
    assert [item["name"] for item in saved] == [
        "tone",
        "language",
        "retries",
        "ratio",
        "flag",
    ]
    by_name = {item["name"]: item for item in saved}
    assert by_name["tone"]["required"] is True
    assert by_name["language"]["default"] == "zh"
    assert by_name["retries"]["default"] == 2
    assert by_name["ratio"]["default"] == 0.5
    assert by_name["flag"]["default"] is False

    resolved = ext.resolve_parameters("a1", {"tone": "formal"})
    assert resolved == {
        "tone": "formal",
        "language": "zh",
        "retries": 2,
        "ratio": 0.5,
        "flag": False,
    }


def test_save_parameters_validation_keeps_previous_definitions(
    fake_store: FakeStore,
) -> None:
    ext.save_parameters("a1", [{"name": "tone", "type": "string"}])

    assert _status(ext.save_parameters, "a1", [{"name": "1bad"}]) == 400
    assert _status(ext.save_parameters, "a1", [{"name": "x", "type": "date"}]) == 400
    assert _status(ext.save_parameters, "a1", [{"name": "e", "type": "enum"}]) == 400
    assert (
        _status(
            ext.save_parameters,
            "a1",
            [{"name": "x"}, {"name": "x"}],
        )
        == 400
    )
    assert (
        _status(
            ext.save_parameters,
            "a1",
            [{"name": "i", "type": "integer", "default": "3"}],
        )
        == 400
    )

    # 校验失败不应清掉已有定义。
    assert [item["name"] for item in ext.list_parameters("a1")] == ["tone"]


# ─── /v1/chat/completions 注入 ────────────────────────────────────────────────


def _chat_client(monkeypatch: pytest.MonkeyPatch, resolver, captured: dict):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    router_mod = importlib.import_module("agent_platform.router")

    monkeypatch.setattr(
        router_mod, "_authenticate", lambda authorization: {"id": "k1", "user_id": "u1"}
    )
    monkeypatch.setattr(router_mod, "_hit_rate_limit", lambda key_id: None)
    monkeypatch.setattr(router_mod, "_enforce_budget", lambda user_id, agent_id: None)
    monkeypatch.setattr(router_mod, "_require_agent_access", lambda agent_id, user_id: None)
    monkeypatch.setattr(router_mod, "_capture_memory_command", lambda *args, **kwargs: None)
    monkeypatch.setattr(router_mod, "_memory_prefix", lambda user_id, agent_id: "MEM\n")
    monkeypatch.setattr(router_mod, "_acquire_slot", lambda key_id: None)
    monkeypatch.setattr(router_mod, "_release_slot", lambda key_id: None)
    monkeypatch.setattr(router_mod, "_record_usage", lambda **kwargs: None)

    monkeypatch.setattr(ext, "resolve_parameters", resolver)

    async def fake_ensure(agent_id: str, user_id: str) -> list[str]:
        return ["skill-a"]

    async def fake_resolve(agent_id, user_id, conversation_id, revision=""):
        captured["revision"] = revision
        return "sess-1", "conv-1", "model-x"

    async def fake_start(agent_id, session_id, user_id, text):
        captured["text"] = text
        return None, set()

    async def fake_wait(agent_id, session_id, user_id, baseline):
        return "ok", {"input": 1, "output": 1}, "msg-1"

    monkeypatch.setattr(ext, "ensure_agent_skills", fake_ensure)
    monkeypatch.setattr(ext, "skills_revision", lambda agent_id: "rev-1")
    monkeypatch.setattr(ext, "record_run_context", lambda **kwargs: captured.update(kwargs))
    monkeypatch.setattr(router_mod, "_resolve_session", fake_resolve)
    monkeypatch.setattr(router_mod, "_start_run", fake_start)
    monkeypatch.setattr(router_mod, "_wait_for_reply", fake_wait)

    app = FastAPI()
    app.include_router(router_mod.openai_router)
    return TestClient(app)


def test_chat_completions_injects_parameters_and_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict = {}
    client = _chat_client(
        monkeypatch,
        lambda agent_id, provided: {"tone": provided["tone"]},
        captured,
    )

    res = client.post(
        "/v1/chat/completions",
        json={
            "model": "a1",
            "messages": [{"role": "user", "content": "hi"}],
            "parameters": {"tone": "formal"},
            "input": {"order_id": "A-1"},
        },
    )
    assert res.status_code == 200, res.text
    assert res.json()["choices"][0]["message"]["content"] == "ok"

    expected = (
        "[任务参数]\n- tone: \"formal\"\n[/任务参数]\n\n"
        "[输入数据]\n{\n  \"order_id\": \"A-1\"\n}\n[/输入数据]\n\n"
        "MEM\nhi"
    )
    assert captured["text"] == expected
    assert captured["parameters"] == {"tone": "formal"}
    assert captured["input_data"] == {"order_id": "A-1"}
    assert captured["skills"] == ["skill-a"]
    assert captured["source"] == "openai"
    assert captured["revision"] == "rev-1"


def test_chat_completions_without_parameters_keeps_old_behavior(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict = {}
    client = _chat_client(monkeypatch, lambda agent_id, provided: {}, captured)

    res = client.post(
        "/v1/chat/completions",
        json={"model": "a1", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert res.status_code == 200, res.text
    assert captured["text"] == "MEM\nhi"
    assert captured["parameters"] == {}
    assert captured["input_data"] == {}

