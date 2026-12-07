# -*- coding: utf-8 -*-
"""A2A（Agent-to-Agent）最小子集：Agent Card + message/send + tasks/get/cancel。

只覆盖 M1 需要的同步能力：协议版本固定 0.3，不做流式、push 与出站 A2A。
鉴权复用平台的 API Key（``Authorization: Bearer sk-...``），因此 ``/a2a``
与 ``/.well-known`` 在登录中间件里放行，由本模块自行校验。
"""

from __future__ import annotations

import json
import time
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Request

from . import agent_extensions as ext
from . import store
from .router import (
    _acquire_slot,
    _authenticate,
    _enforce_budget,
    _hit_rate_limit,
    _memory_prefix,
    _record_usage,
    _release_slot,
    _require_agent_access,
    _resolve_session,
    _start_run,
    _wait_for_reply,
    strip_memory_blocks,
)

router = APIRouter(tags=["a2a"])

PROTOCOL_VERSION = "0.3.0"
_TERMINAL = {"completed", "failed", "canceled"}


# ─── Agent Card ────────────────────────────────────────────────────────────────


def _card(agent_id: str, request: Request) -> dict[str, Any]:
    settings = ext.a2a_settings(agent_id)
    if not settings["enabled"]:
        raise HTTPException(404, "A2A is not enabled for this agent")
    base_url = str(request.base_url).rstrip("/")
    skills = [
        {
            "id": item["name"],
            "name": item["display_name"] or item["name"],
            "description": item["description"] or "",
            "tags": ["skill"],
            "examples": [],
        }
        for item in ext.bound_skills(agent_id)
    ]
    card: dict[str, Any] = {
        "name": settings["name"] or agent_id,
        "description": settings["description"]
        or "AgentScope Studio agent exposed over A2A.",
        "url": f"{base_url}/a2a/{agent_id}",
        "version": "1.0.0",
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {
            "streaming": False,
            "pushNotifications": False,
            "stateTransitionHistory": False,
        },
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": skills,
        "securitySchemes": {
            "apiKey": {"type": "http", "scheme": "bearer"}
        },
        "security": [{"apiKey": []}],
        # 非标准扩展：第三方可据此生成调用表单。
        "x-parameters": ext.list_parameters(agent_id),
        "x-input": {
            "enabled": settings["input_enabled"],
            "max_bytes": ext.MAX_INPUT_BYTES,
            "max_keys": ext.MAX_INPUT_KEYS,
            "max_depth": ext.MAX_INPUT_DEPTH,
        },
    }
    return card


@router.get("/a2a/{agent_id}/.well-known/agent-card.json")
def get_card(agent_id: str, request: Request) -> dict[str, Any]:
    return _card(agent_id, request)


@router.get("/a2a/{agent_id}/.well-known/agent.json")
def get_card_alias(agent_id: str, request: Request) -> dict[str, Any]:
    return _card(agent_id, request)


@router.get("/.well-known/agent-card.json")
def get_card_by_query(request: Request, agent_id: str = "") -> dict[str, Any]:
    if not agent_id:
        raise HTTPException(400, "agent_id is required")
    return _card(agent_id, request)


@router.get("/.well-known/agent.json")
def get_card_by_query_alias(request: Request, agent_id: str = "") -> dict[str, Any]:
    return get_card_by_query(request, agent_id)


# ─── JSON-RPC ──────────────────────────────────────────────────────────────────


def _result(request_id: Any, payload: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "result": payload}


def _error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }


def _task_view(row: dict[str, Any]) -> dict[str, Any]:
    artifacts: list[dict[str, Any]] = []
    if row.get("output"):
        artifacts.append(
            {
                "artifactId": f"{row['id']}-out",
                "name": "answer",
                "parts": [{"kind": "text", "text": row["output"]}],
            }
        )
    view: dict[str, Any] = {
        "id": row["id"],
        "contextId": row["context_id"],
        "status": {
            "state": row["status"],
            "timestamp": row["updated_at"],
        },
        "artifacts": artifacts,
        "metadata": {"agent_id": row["agent_id"]},
    }
    if row.get("error"):
        view["status"]["message"] = {
            "role": "agent",
            "parts": [{"kind": "text", "text": row["error"]}],
        }
    return view


def _message_text(message: Any) -> str:
    if not isinstance(message, dict):
        return ""
    parts = message.get("parts") or []
    texts: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        if part.get("kind") not in (None, "text") and part.get("type") not in (
            None,
            "text",
        ):
            continue
        text = part.get("text")
        if text:
            texts.append(str(text))
    if not texts and isinstance(message.get("text"), str):
        texts.append(message["text"])
    return strip_memory_blocks("\n".join(texts).strip())


def _update_task(task_id: str, **fields: Any) -> None:
    assignments = ", ".join(f"{key} = ?" for key in fields)
    store.execute(
        f"UPDATE a2a_tasks SET {assignments}, updated_at = ? WHERE id = ?",
        tuple(fields.values()) + (store.now(), task_id),
    )


def _get_task(task_id: str) -> dict[str, Any] | None:
    return store.query_one("SELECT * FROM a2a_tasks WHERE id = ?", (task_id,))


async def _run_task(
    *,
    agent_id: str,
    user_id: str,
    text: str,
    context_id: str,
    parameters: Any,
    input_data: Any,
) -> tuple[str, str]:
    """执行一轮，返回 ``(回答, context_id)``。"""
    resolved = ext.resolve_parameters(agent_id, parameters)
    input_obj = ext.validate_input(input_data)
    skills = await ext.ensure_agent_skills(agent_id, user_id)
    revision = ext.skills_revision(agent_id)
    session_id, conversation_id, model = await _resolve_session(
        agent_id, user_id, context_id, revision=revision
    )
    ext.record_run_context(
        agent_id=agent_id,
        user_id=user_id,
        session_id=session_id,
        conversation_id=conversation_id,
        source="a2a",
        parameters=resolved,
        input_data=input_obj,
        skills=skills,
    )
    started = time.monotonic()
    cursor, baseline = await _start_run(
        agent_id,
        session_id,
        user_id,
        ext.render_context(resolved, input_obj)
        + _memory_prefix(user_id, agent_id)
        + text,
    )
    answer, usage, message_id = await _wait_for_reply(
        agent_id, session_id, user_id, baseline
    )
    _record_usage(
        user_id=user_id,
        agent_id=agent_id,
        session_id=session_id,
        conversation_id=conversation_id,
        model=model,
        usage=usage,
        message_id=message_id,
        source="a2a",
        latency_ms=int((time.monotonic() - started) * 1000),
    )
    _ = cursor
    return answer, conversation_id


async def _handle_send(
    agent_id: str,
    user_id: str,
    request_id: Any,
    params: dict[str, Any],
) -> dict[str, Any]:
    text = _message_text(params.get("message"))
    if not text:
        return _error(request_id, -32602, "message with text parts is required")
    settings = ext.a2a_settings(agent_id)
    if not settings["enabled"]:
        return _error(request_id, -32601, "A2A is not enabled for this agent")
    if not settings["input_enabled"] and params.get("input") is not None:
        return _error(request_id, -32602, "input is disabled for this agent")

    context_id = str(
        params.get("contextId")
        or (params.get("message") or {}).get("contextId")
        or store.new_id("ctx")
    )
    task_id = store.new_id("task")
    stamp = store.now()
    store.execute(
        "INSERT INTO a2a_tasks(id, agent_id, user_id, context_id, status, input,"
        " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
        (task_id, agent_id, user_id, context_id, "working", text, stamp, stamp),
    )

    try:
        answer, context_id = await _run_task(
            agent_id=agent_id,
            user_id=user_id,
            text=text,
            context_id=context_id,
            parameters=params.get("parameters"),
            input_data=params.get("input"),
        )
    except HTTPException as exc:
        _update_task(task_id, status="failed", error=str(exc.detail))
        return _error(request_id, -32602, str(exc.detail))
    except Exception as exc:  # noqa: BLE001 - 任务失败要落库并回传
        _update_task(task_id, status="failed", error=str(exc))
        return _error(request_id, -32603, str(exc))
    _update_task(task_id, status="completed", output=answer, context_id=context_id)
    row = _get_task(task_id) or {}
    return _result(request_id, _task_view(row))


def _handle_get(agent_id: str, user_id: str, request_id: Any, params: dict) -> dict:
    task_id = str(params.get("id") or "")
    row = _get_task(task_id)
    if not row or row["agent_id"] != agent_id or row["user_id"] != user_id:
        return _error(request_id, -32001, "task not found")
    return _result(request_id, _task_view(row))


def _handle_cancel(agent_id: str, user_id: str, request_id: Any, params: dict) -> dict:
    task_id = str(params.get("id") or "")
    row = _get_task(task_id)
    if not row or row["agent_id"] != agent_id or row["user_id"] != user_id:
        return _error(request_id, -32001, "task not found")
    if row["status"] not in _TERMINAL:
        _update_task(task_id, status="canceled")
        row = _get_task(task_id) or row
    return _result(request_id, _task_view(row))


@router.post("/a2a/{agent_id}")
async def a2a_endpoint(
    agent_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
) -> Any:
    key = _authenticate(authorization)
    user_id = str(key["user_id"])
    key_id = str(key.get("id") or user_id)
    _require_agent_access(agent_id, user_id)
    _hit_rate_limit(key_id)
    _enforce_budget(user_id, agent_id)

    try:
        body = await request.json()
    except ValueError:
        return _error(None, -32700, "parse error")
    if not isinstance(body, dict):
        return _error(None, -32600, "invalid request")
    request_id = body.get("id")
    method = str(body.get("method") or "")
    params = body.get("params") or {}
    if not isinstance(params, dict):
        return _error(request_id, -32602, "params must be an object")

    if method == "message/send":
        _acquire_slot(key_id)
        try:
            return await _handle_send(agent_id, user_id, request_id, params)
        finally:
            _release_slot(key_id)
    if method == "tasks/get":
        return _handle_get(agent_id, user_id, request_id, params)
    if method == "tasks/cancel":
        return _handle_cancel(agent_id, user_id, request_id, params)
    return _error(request_id, -32601, f"method not found: {method}")
