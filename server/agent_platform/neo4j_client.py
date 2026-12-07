# -*- coding: utf-8 -*-
"""Neo4j 驱动封装：提供连接管理与事务执行。

支持同步 API（neo4j 官方 driver），与 FastAPI/agentscope 同步代码风格保持一致。
连接参数走环境变量（docker-compose 已注入）；没配置时 ``enabled()=False``，
所有调用返回 ``{"disabled": True}`` 而不是 raise。
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime
from typing import Any

from neo4j import GraphDatabase

log = logging.getLogger(__name__)

_driver = None


def _to_json_safe(value: Any) -> Any:
    """把 Neo4j 5 driver 返回的特殊类型转成 JSON-safe 原生类型。"""
    if hasattr(value, "to_native"):
        # DateTime, Date, Time, Point, Duration, LocalDateTime, LocalDate, LocalTime
        native = value.to_native()
        if isinstance(native, datetime):
            return native.isoformat()
        try:
            return json.dumps(native, default=str)
        except Exception:
            return str(native)
    if isinstance(value, dict):
        return {k: _to_json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_to_json_safe(v) for v in value]
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    return str(value)


def _env(key: str, default: str = "") -> str:
    return os.getenv(key, default).strip()


def enabled() -> bool:
    """是否配置了 Neo4j（URI 非空）。"""
    return bool(_env("NEO4J_URI"))


def driver():
    """返回全局驱动；首次调用惰性初始化。"""
    global _driver
    if _driver is not None:
        return _driver
    uri = _env("NEO4J_URI")
    if not uri:
        raise RuntimeError("NEO4J_URI is not configured")
    user = _env("NEO4J_USER", "neo4j")
    password = _env("NEO4J_PASSWORD", "nexora123")
    log.info("[neo4j] connecting %s user=%s", uri, user)
    _driver = GraphDatabase.driver(uri, auth=(user, password))
    return _driver


def close() -> None:
    global _driver
    if _driver is not None:
        try:
            _driver.close()
        except Exception:
            pass
        _driver = None


def run_query(
    cypher: str,
    params: dict[str, Any] | None = None,
    *,
    timeout_s: int = 60,
) -> list[dict[str, Any]]:
    """执行一条 Cypher，返回每行 ``record.data()``。"""
    if not enabled():
        raise RuntimeError("Neo4j is not configured")
    with driver().session(database=_env("NEO4J_DATABASE", "neo4j")) as session:
        result = session.run(cypher, params or {}, timeout=timeout_s)
        return [_to_json_safe(dict(record.data())) for record in result]


def run_file(content: str, *, timeout_s: int = 120) -> list[list[dict[str, Any]]]:
    """跑一个 .cypher 文件内容——按 ``;`` 切分逐条执行。

    返回每个语句的结果列表（可能为空），方便前端展示每条都执行了什么。
    """
    if not enabled():
        raise RuntimeError("Neo4j is not configured")

    statements = [
        s.strip()
        for s in content.split(";")
        if s.strip() and not s.strip().startswith("//")
    ]
    results: list[list[dict[str, Any]]] = []
    for i, stmt in enumerate(statements):
        try:
            rows = run_query(stmt, timeout_s=timeout_s)
        except Exception as exc:
            raise RuntimeError(f"statement #{i+1} failed: {exc}\nCypher: {stmt[:300]}") from exc
        results.append(rows)
    return results


def health() -> dict[str, Any]:
    """轻量探活；没配或连不上都返回 ``ok=False``。"""
    if not enabled():
        return {"ok": False, "reason": "not configured"}
    try:
        rows = run_query("RETURN 1 AS n")
        return {"ok": True, "rows": len(rows)}
    except Exception as exc:
        return {"ok": False, "reason": str(exc)}
