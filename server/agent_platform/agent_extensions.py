# -*- coding: utf-8 -*-
"""智能体对外能力：技能绑定、行为参数、自由 input、A2A 开关。

设计口径：
- 技能由管理员在后台绑定，第三方通过 ``/v1/skills`` 与 A2A Agent Card 只读。
- 「行为参数」是少量、结构固定的字段，由管理员定义 schema；业务上大量
  自定义字段不逐字段管理，走请求里的自由 ``input`` 对象（有体量上限）。
- 每次外部 run 都把参数、input、技能写成 ``run_contexts`` 快照，便于追溯。
"""

from __future__ import annotations

import json
import os
import re
from typing import Any

import httpx
from fastapi import APIRouter, Body, Depends, Header, HTTPException

from . import store
from .auth import issue_token
from .custom_resources import DATA_DIR as CUSTOM_SKILLS_DIR, _skill_dir

router = APIRouter(prefix="/platform", tags=["agent-extensions"])

INTERNAL_BASE = "http://127.0.0.1:8000"
SKILLS_ROOT = os.path.join(store.BASE_DIR, "skills")

# 自由 input 的硬上限：32 KB / 100 个顶层 key / 4 层嵌套。
MAX_INPUT_BYTES = 32 * 1024
MAX_INPUT_KEYS = 100
MAX_INPUT_DEPTH = 4

_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
_PARAM_TYPES = {"string", "integer", "number", "boolean", "enum"}
_FRONTMATTER_RE = re.compile(r"^---\s*$(.*?)^---\s*$", re.S | re.M)


def _user(x_user_id: str | None = Header(default=None, alias="X-User-ID")) -> str:
    return x_user_id or "default"


def _access(agent_id: str, user: str) -> None:
    # 延迟导入：router 在模块顶部反向依赖本模块，避免循环导入。
    from .router import _require_agent_access

    _require_agent_access(agent_id, user)


def _internal_headers(user_id: str) -> dict[str, str]:
    return {"X-User-ID": user_id, "Authorization": f"Bearer {issue_token(user_id)}"}


# ─── 技能 ──────────────────────────────────────────────────────────────────────


def _skill_meta(path: str) -> tuple[str, str]:
    """从 SKILL.md 的 frontmatter 取 (name, description)。"""
    try:
        with open(os.path.join(path, "SKILL.md"), encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return "", ""
    block = _FRONTMATTER_RE.search(text)
    if not block:
        return "", ""
    body = block.group(1)
    name = re.search(r"^name:\s*(.+)$", body, re.M)
    description = re.search(r"^description:\s*(.+)$", body, re.M)
    return (
        name.group(1).strip().strip("'\"") if name else "",
        description.group(1).strip().strip("'\"") if description else "",
    )


def _allowed_path(path: str) -> bool:
    """技能目录必须落在自定义技能目录或内置 skills 目录内。"""
    target = os.path.realpath(path)
    for root in (os.path.realpath(CUSTOM_SKILLS_DIR), os.path.realpath(SKILLS_ROOT)):
        if target == root or target.startswith(root + os.sep):
            return True
    return False


def available_skills(user: str) -> list[dict[str, Any]]:
    """可绑定的技能：用户自定义技能 + 仓库内置 skills。"""
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    rows = store.query(
        "SELECT * FROM custom_skills WHERE user_id = ? ORDER BY updated_at DESC", (user,)
    )
    for row in rows:
        if row["name"] in seen:
            continue
        seen.add(row["name"])
        items.append(
            {
                "name": row["name"],
                "display_name": row["display_name"] or row["name"],
                "description": row["description"] or "",
                "path": _skill_dir(row["id"]),
                "source": "custom",
            }
        )
    if os.path.isdir(SKILLS_ROOT):
        for entry in sorted(os.listdir(SKILLS_ROOT)):
            path = os.path.join(SKILLS_ROOT, entry)
            if not os.path.isfile(os.path.join(path, "SKILL.md")):
                continue
            name, description = _skill_meta(path)
            name = name or entry
            if name in seen:
                continue
            seen.add(name)
            items.append(
                {
                    "name": name,
                    "display_name": name,
                    "description": description,
                    "path": path,
                    "source": "builtin",
                }
            )
    return items


def bound_skills(agent_id: str) -> list[dict[str, Any]]:
    rows = store.query(
        "SELECT * FROM agent_skill_bindings WHERE agent_id = ? AND active = 1"
        " ORDER BY created_at",
        (agent_id,),
    )
    return [
        {
            "id": row["id"],
            "name": row["skill_name"],
            "display_name": row["display_name"] or row["skill_name"],
            "description": row["description"] or "",
            "path": row["skill_path"] or "",
            "updated_at": row["updated_at"],
        }
        for row in rows
    ]


def skills_revision(agent_id: str) -> str:
    """技能绑定的最新更新时间；会话早于它就需要重建，才能重新扫描技能。"""
    row = store.query_one(
        "SELECT MAX(updated_at) AS rev FROM agent_skill_bindings WHERE agent_id = ?",
        (agent_id,),
    )
    return str((row or {}).get("rev") or "")


def _normalize_binding(item: Any) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise HTTPException(400, "each skill binding must be an object")
    name = str(item.get("name") or "").strip()
    path = str(item.get("path") or "").strip()
    if not name or len(name) > 64:
        raise HTTPException(400, "skill name is required (max 64 chars)")
    if not path or not os.path.isdir(path):
        raise HTTPException(400, f"skill path does not exist: {path}")
    if not _allowed_path(path):
        raise HTTPException(400, "skill path is outside the allowed skill directories")
    return {
        "name": name,
        "path": os.path.realpath(path),
        "display_name": str(item.get("display_name") or name),
        "description": str(item.get("description") or ""),
    }


def save_skills(agent_id: str, items: list[Any]) -> list[dict[str, Any]]:
    """全量替换绑定。旧行先软删，等下次运行时从 workspace 移除。"""
    normalized = [_normalize_binding(item) for item in items or []]
    seen: set[str] = set()
    for item in normalized:
        if item["name"] in seen:
            raise HTTPException(400, f"duplicate skill: {item['name']}")
        seen.add(item["name"])
    stamp = store.now()
    store.execute(
        "UPDATE agent_skill_bindings SET active = 0, updated_at = ? WHERE agent_id = ?",
        (stamp, agent_id),
    )
    for item in normalized:
        existing = store.query_one(
            "SELECT id FROM agent_skill_bindings WHERE agent_id = ? AND skill_name = ?",
            (agent_id, item["name"]),
        )
        if existing:
            store.execute(
                "UPDATE agent_skill_bindings SET skill_path = ?, display_name = ?,"
                " description = ?, active = 1, updated_at = ? WHERE id = ?",
                (
                    item["path"],
                    item["display_name"],
                    item["description"],
                    stamp,
                    existing["id"],
                ),
            )
        else:
            store.execute(
                "INSERT INTO agent_skill_bindings(id, agent_id, skill_name, skill_path,"
                " display_name, description, active, created_at, updated_at)"
                " VALUES(?,?,?,?,?,?,1,?,?)",
                (
                    store.new_id("bind"),
                    agent_id,
                    item["name"],
                    item["path"],
                    item["display_name"],
                    item["description"],
                    stamp,
                    stamp,
                ),
            )
    return bound_skills(agent_id)


async def _workspace_session(agent_id: str, user_id: str) -> str:
    """拿一个可用于解析 workspace 的会话；没有就临时建一个。"""
    from .router import _model_config_of

    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=120) as client:
        listed = await client.get(
            "/sessions/", params={"agent_id": agent_id}, headers=headers
        )
        if listed.status_code < 400:
            for view in listed.json().get("sessions") or []:
                session_id = (view.get("session") or {}).get("id")
                if session_id:
                    return str(session_id)
        model_config = await _model_config_of(client, agent_id, headers)
        created = await client.post(
            "/sessions/",
            json={"agent_id": agent_id, "chat_model_config": model_config},
            headers=headers,
        )
        if created.status_code >= 400:
            raise HTTPException(created.status_code, created.text)
        return str(created.json()["session_id"])


async def ensure_agent_skills(agent_id: str, user_id: str) -> list[str]:
    """把绑定的技能装进 agent workspace，并移除已解绑的技能。

    技能在**创建会话时**被扫描进上下文，因此调用方应先执行本函数、再建会话。
    """
    active = store.query(
        "SELECT * FROM agent_skill_bindings WHERE agent_id = ? AND active = 1"
        " ORDER BY created_at",
        (agent_id,),
    )
    stale = store.query(
        "SELECT * FROM agent_skill_bindings WHERE agent_id = ? AND active = 0",
        (agent_id,),
    )
    if not active and not stale:
        return []
    try:
        session_id = await _workspace_session(agent_id, user_id)
    except HTTPException:
        return []
    installed: list[str] = []
    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=120) as client:
        for row in stale:
            try:
                await client.delete(
                    f"/workspace/skill/{row['skill_name']}",
                    params={"agent_id": agent_id, "session_id": session_id},
                    headers=headers,
                )
            except httpx.HTTPError:
                continue
            store.execute(
                "DELETE FROM agent_skill_bindings WHERE id = ?", (row["id"],)
            )
        for row in active:
            path = row["skill_path"] or ""
            if not path or not os.path.isdir(path):
                continue
            try:
                resp = await client.post(
                    "/workspace/skill",
                    params={"agent_id": agent_id, "session_id": session_id},
                    json={"skill_path": path},
                    headers=headers,
                )
            except httpx.HTTPError:
                continue
            if resp.status_code < 400:
                installed.append(row["skill_name"])
    return installed


# ─── 行为参数 ──────────────────────────────────────────────────────────────────


def list_parameters(agent_id: str) -> list[dict[str, Any]]:
    rows = store.query(
        "SELECT * FROM agent_parameters WHERE agent_id = ? ORDER BY created_at",
        (agent_id,),
    )
    items: list[dict[str, Any]] = []
    for row in rows:
        try:
            enum_values = json.loads(row["enum_values"] or "[]")
        except ValueError:
            enum_values = []
        default: Any = None
        has_default = bool(row["default_value"])
        if has_default:
            try:
                default = json.loads(row["default_value"])
            except ValueError:
                default = row["default_value"]
        items.append(
            {
                "name": row["name"],
                "type": row["type"],
                "required": bool(row["required"]),
                "default": default,
                "has_default": has_default,
                "description": row["description"] or "",
                "enum": enum_values,
            }
        )
    return items


def _normalize_parameter(item: Any) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise HTTPException(400, "each parameter definition must be an object")
    name = str(item.get("name") or "").strip()
    if not _NAME_RE.match(name):
        raise HTTPException(400, f"invalid parameter name: {name or '(empty)'}")
    ptype = str(item.get("type") or "string")
    if ptype not in _PARAM_TYPES:
        raise HTTPException(400, f"unsupported parameter type: {ptype}")
    enum_values = item.get("enum") or []
    if ptype == "enum" and (
        not isinstance(enum_values, list) or not enum_values
    ):
        raise HTTPException(400, f"parameter {name} of type enum requires a non-empty enum")
    default = item.get("default")
    has_default = "default" in item and default is not None
    if has_default:
        _check_value_type(name, ptype, default, enum_values)
    return {
        "name": name,
        "type": ptype,
        "required": bool(item.get("required")),
        "default": default,
        "has_default": has_default,
        "description": str(item.get("description") or ""),
        "enum": enum_values if isinstance(enum_values, list) else [],
    }


def save_parameters(agent_id: str, items: list[Any]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items or []:
        item = _normalize_parameter(raw)
        if item["name"] in seen:
            raise HTTPException(400, f"duplicate parameter: {item['name']}")
        seen.add(item["name"])
        normalized.append(item)
    stamp = store.now()
    store.execute("DELETE FROM agent_parameters WHERE agent_id = ?", (agent_id,))
    for item in normalized:
        store.execute(
            "INSERT INTO agent_parameters(id, agent_id, name, type, required,"
            " default_value, description, enum_values, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                store.new_id("param"),
                agent_id,
                item["name"],
                item["type"],
                1 if item["required"] else 0,
                json.dumps(item["default"], ensure_ascii=False)
                if item["has_default"]
                else "",
                item["description"],
                json.dumps(item["enum"], ensure_ascii=False),
                stamp,
                stamp,
            ),
        )
    return list_parameters(agent_id)


def _check_value_type(name: str, ptype: str, value: Any, enum: list[Any]) -> Any:
    if ptype == "string":
        if not isinstance(value, str):
            raise HTTPException(400, f'parameter "{name}" must be a string')
    elif ptype == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            raise HTTPException(400, f'parameter "{name}" must be an integer')
    elif ptype == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise HTTPException(400, f'parameter "{name}" must be a number')
    elif ptype == "boolean":
        if not isinstance(value, bool):
            raise HTTPException(400, f'parameter "{name}" must be a boolean')
    elif ptype == "enum":
        if value not in enum:
            joined = ", ".join(str(v) for v in enum)
            raise HTTPException(
                400, f'parameter "{name}" must be one of: {joined}'
            )
    return value


def resolve_parameters(agent_id: str, provided: Any) -> dict[str, Any]:
    """按定义校验并补齐默认值；未知字段与必填缺失都返回可读 400。"""
    definitions = list_parameters(agent_id)
    if provided is None:
        provided = {}
    if not isinstance(provided, dict):
        raise HTTPException(400, "parameters must be a JSON object")
    known = {item["name"]: item for item in definitions}
    unknown = [key for key in provided if key not in known]
    if unknown:
        raise HTTPException(
            400, "unknown parameter(s): " + ", ".join(sorted(unknown))
        )
    resolved: dict[str, Any] = {}
    for item in definitions:
        name = item["name"]
        if name in provided:
            resolved[name] = _check_value_type(
                name, item["type"], provided[name], item["enum"]
            )
        elif item["required"]:
            raise HTTPException(400, f'missing required parameter: "{name}"')
        elif item["has_default"]:
            resolved[name] = item["default"]
    return resolved


# ─── 自由 input ────────────────────────────────────────────────────────────────


def _check_depth(node: Any, depth: int) -> None:
    # 只统计容器层级，标量不额外加一层。
    if not isinstance(node, (dict, list)):
        return
    if depth > MAX_INPUT_DEPTH:
        raise HTTPException(
            400, f"input is nested too deeply (max {MAX_INPUT_DEPTH} levels)"
        )
    if isinstance(node, dict):
        for value in node.values():
            _check_depth(value, depth + 1)
    else:
        for value in node:
            _check_depth(value, depth + 1)


def validate_input(value: Any) -> dict[str, Any]:
    """input 是自由对象，但仍有体量上限，避免被当成文件传输通道。"""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise HTTPException(400, "input must be a JSON object")
    if len(value) > MAX_INPUT_KEYS:
        raise HTTPException(
            400, f"input has too many top-level keys (max {MAX_INPUT_KEYS})"
        )
    _check_depth(value, 1)
    size = len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    if size > MAX_INPUT_BYTES:
        raise HTTPException(
            413, f"input is too large ({size} bytes, max {MAX_INPUT_BYTES})"
        )
    return value


def render_context(parameters: dict[str, Any], input_data: dict[str, Any]) -> str:
    """把参数与 input 渲染成注入用户消息前的上下文块（不做模板求值）。"""
    blocks: list[str] = []
    if parameters:
        lines = "\n".join(
            f"- {key}: {json.dumps(value, ensure_ascii=False)}"
            for key, value in parameters.items()
        )
        blocks.append("[任务参数]\n" + lines + "\n[/任务参数]")
    if input_data:
        blocks.append(
            "[输入数据]\n"
            + json.dumps(input_data, ensure_ascii=False, indent=2)
            + "\n[/输入数据]"
        )
    if not blocks:
        return ""
    return "\n\n".join(blocks) + "\n\n"


# ─── run 追溯 ──────────────────────────────────────────────────────────────────


def record_run_context(
    *,
    agent_id: str,
    user_id: str,
    session_id: str,
    conversation_id: str,
    source: str,
    parameters: dict[str, Any],
    input_data: dict[str, Any],
    skills: list[str],
) -> None:
    store.execute(
        "INSERT INTO run_contexts(id, agent_id, user_id, session_id,"
        " conversation_id, source, parameters, input, skills, created_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?)",
        (
            store.new_id("run"),
            agent_id,
            user_id,
            session_id,
            conversation_id,
            source,
            json.dumps(parameters, ensure_ascii=False),
            json.dumps(input_data, ensure_ascii=False),
            json.dumps(skills, ensure_ascii=False),
            store.now(),
        ),
    )


# ─── A2A 设置 ──────────────────────────────────────────────────────────────────


def a2a_settings(agent_id: str) -> dict[str, Any]:
    row = store.query_one(
        "SELECT * FROM agent_a2a_settings WHERE agent_id = ?", (agent_id,)
    )
    if not row:
        return {
            "enabled": False,
            "name": "",
            "description": "",
            "input_enabled": True,
        }
    return {
        "enabled": bool(row["enabled"]),
        "name": row["name"] or "",
        "description": row["description"] or "",
        "input_enabled": bool(row["input_enabled"]),
    }


def save_a2a_settings(agent_id: str, body: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise HTTPException(400, "body must be an object")
    current = a2a_settings(agent_id)
    enabled = bool(body.get("enabled", current["enabled"]))
    name = str(body.get("name", current["name"]) or "")
    description = str(body.get("description", current["description"]) or "")
    input_enabled = bool(body.get("input_enabled", current["input_enabled"]))
    store.execute(
        "INSERT INTO agent_a2a_settings(agent_id, enabled, name, description,"
        " input_enabled, updated_at) VALUES(?,?,?,?,?,?)"
        " ON CONFLICT(agent_id) DO UPDATE SET enabled = excluded.enabled,"
        " name = excluded.name, description = excluded.description,"
        " input_enabled = excluded.input_enabled, updated_at = excluded.updated_at",
        (
            agent_id,
            1 if enabled else 0,
            name,
            description,
            1 if input_enabled else 0,
            store.now(),
        ),
    )
    return a2a_settings(agent_id)


# ─── 后台管理接口 ──────────────────────────────────────────────────────────────


def external_view(agent_id: str, user: str) -> dict[str, Any]:
    return {
        "agent_id": agent_id,
        "skills": bound_skills(agent_id),
        "available_skills": available_skills(user),
        "parameters": list_parameters(agent_id),
        "a2a": a2a_settings(agent_id),
        "input": {
            "max_bytes": MAX_INPUT_BYTES,
            "max_keys": MAX_INPUT_KEYS,
            "max_depth": MAX_INPUT_DEPTH,
        },
    }


@router.get("/agents/{agent_id}/external")
def get_external(agent_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    _access(agent_id, user)
    return external_view(agent_id, user)


@router.put("/agents/{agent_id}/skills")
def put_skills(
    agent_id: str,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    _access(agent_id, user)
    skills = body.get("skills")
    if not isinstance(skills, list):
        raise HTTPException(400, "skills must be a list")
    return {"skills": save_skills(agent_id, skills)}


@router.put("/agents/{agent_id}/parameters")
def put_parameters(
    agent_id: str,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    _access(agent_id, user)
    parameters = body.get("parameters")
    if not isinstance(parameters, list):
        raise HTTPException(400, "parameters must be a list")
    return {"parameters": save_parameters(agent_id, parameters)}


@router.put("/agents/{agent_id}/a2a")
def put_a2a(
    agent_id: str,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    _access(agent_id, user)
    return {"a2a": save_a2a_settings(agent_id, body)}
