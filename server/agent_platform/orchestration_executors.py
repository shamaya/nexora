# -*- coding: utf-8 -*-
"""编排引擎的真实 executor（依赖 router 基建与 httpx）。

与 ``orchestration.py`` 分离，避免引擎核心引入网络 / 数据库依赖。
``router.py`` 在触发运行时调用 :func:`build_executors` 注入。
"""

from __future__ import annotations

import json
import os
from typing import Any

import httpx

from agent_platform import orchestration as orch
from agent_platform.orchestration import ExecutionResult, OrchestrationNode, RuntimeContext

# 允许 {{env.X}} 暴露的环境变量前缀；默认不放行任何变量，命中前缀才可见。
_ENV_PREFIXES = ("STUDIO_", "PLATFORM_")


def build_env() -> dict[str, str]:
    """收集白名单前缀的环境变量，供 {{env.X}} 渲染。"""
    return {
        key: value
        for key, value in os.environ.items()
        if any(key.startswith(prefix) for prefix in _ENV_PREFIXES)
    }


async def _exec_agent(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    # 延迟导入，避免与 router 的循环依赖（router 懒加载本模块）。
    from agent_platform.router import (
        _create_eval_session,
        _record_usage,
        _start_run,
        _wait_for_reply,
    )

    user_id = getattr(ctx, "user_id", "") or ""
    run_id = getattr(ctx, "run_id", "") or ""
    agent_id = str(node.config.get("agent_id") or "").strip()
    if not agent_id:
        raise orch.GraphError("agent 节点缺少 agent_id")
    prompt = ctx.render(node.config.get("prompt", ""))

    session_id = await _create_eval_session(agent_id, user_id)
    _cursor, baseline = await _start_run(agent_id, session_id, user_id, prompt)
    answer, usage, message_id = await _wait_for_reply(agent_id, session_id, user_id, baseline)

    try:
        _record_usage(
            user_id=user_id,
            agent_id=agent_id,
            session_id=session_id,
            conversation_id=run_id or "orchestration",
            model=str(node.config.get("model") or ""),
            usage=usage or {},
            message_id=message_id,
            source="orchestration",
        )
    except Exception:  # noqa: BLE001 - 记账失败不影响节点结果
        pass

    return ExecutionResult(
        output=answer,
        usage=usage,
        agent_id=agent_id,
        session_id=session_id,
    )


async def _exec_http(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    from agent_platform.router import _tool_url_problem

    url = str(ctx.render(node.config.get("url", ""))).strip()
    if not url:
        raise orch.GraphError("http 节点缺少 url")
    problem = _tool_url_problem(url)
    if problem:
        raise orch.GraphError(f"SSRF 拦截: {problem}")

    method = str(ctx.render(node.config.get("method") or "GET") or "GET").upper()
    headers = ctx.render_value(node.config.get("headers") or {})
    if not isinstance(headers, dict):
        headers = {}
    body = ctx.render_value(node.config.get("body"))
    content = None
    if body is not None and body != "":
        content = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)

    async with httpx.AsyncClient(timeout=30.0) as client:
        response = await client.request(method, url, headers=headers, content=content)

    try:
        parsed: Any = response.json()
    except ValueError:
        parsed = response.text
    output = {"status": response.status_code, "body": parsed, "url": url}

    fail_on_error = bool(node.config.get("fail_on_error", True))
    if response.status_code >= 400 and fail_on_error:
        raise orch.GraphError(f"HTTP {response.status_code}: {str(parsed)[:200]}")
    return ExecutionResult(output=output)


def build_executors(user_id: str, *, run_id: str = "") -> dict[str, Any]:
    """构造一次运行用的 executor 字典（纯 executor + agent + http）。"""
    executors = dict(orch.default_executors_pure())
    executors["agent"] = _exec_agent
    executors["http"] = _exec_http

    # 把 user_id / run_id 透传给 agent executor（ctx 上的属性）。
    def wrap(executor):
        async def wrapped(node, ctx):
            ctx.user_id = user_id
            ctx.run_id = run_id
            return await executor(node, ctx)

        return wrapped

    return {name: wrap(fn) for name, fn in executors.items()}
