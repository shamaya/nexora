# -*- coding: utf-8 -*-
"""可观测性：Prometheus 指标 + 健康检查 + 结构化日志。

设计目标：
  - 纯 Python，无新运行时依赖（prometheus-client 作为 pip 依赖）；
  - 横切面接入：middleware 统一采集，不污染业务代码；
  - 指标用 ``studio_`` 前缀，和节点上其它 prometheus exporter 不冲突；
  - 健康检查覆盖 PG / Redis / MinIO 三个子状态，Pod Ready 判定唯一来源。
"""

from __future__ import annotations

import json
import logging
import os
import time
import urllib.request
from typing import Any

import redis as _redis
from fastapi import FastAPI
from fastapi.requests import Request
from fastapi.responses import JSONResponse, Response
from prometheus_client import (
    CONTENT_TYPE_LATEST,
    REGISTRY,
    Counter,
    Gauge,
    Histogram,
    generate_latest,
)

from . import store

# ── Prometheus 指标 ───────────────────────────────────────────────────────────

# 服务启动到现在的请求数（method x path_template x status）
REQUESTS_TOTAL = Counter(
    "studio_requests_total",
    "Total HTTP requests handled by the server",
    ["method", "path", "status"],
)

# 毫秒级直方图；buckets 覆盖典型 API 响应时间
REQUEST_DURATION_MS = Histogram(
    "studio_request_duration_ms",
    "HTTP request latency in milliseconds",
    ["method", "path"],
    buckets=(5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000),
)

# 正在处理的请求数（活跃请求 gauge）
REQUESTS_IN_FLIGHT = Gauge(
    "studio_requests_in_flight",
    "Number of HTTP requests currently being handled",
)

# 组件子健康：1=ok / 0=down
COMPONENT_UP = Gauge(
    "studio_component_up",
    "Per-component health (1=ok, 0=down). Labels: name",
    ["name"],
)


# ── Prometheus middleware ──────────────────────────────────────────────────────


def install_observability_middleware(app: FastAPI) -> None:
    """挂上请求计数 + 延迟直方图 + 活跃请求 gauge。

    顺序上要在最外层（最后注册），这样连鉴权/ACL 拒绝的请求也会被计数；
    只跳过 ``/metrics`` 本身（避免自观测递归），``/readyz`` 会正常采集。
    """

    @app.middleware("http")
    async def _observe(request: Request, call_next: Any) -> Response:
        path = request.url.path
        if path == "/metrics":
            return await call_next(request)

        REQUESTS_IN_FLIGHT.inc()
        start_ns = time.perf_counter_ns()
        response: Response | None = None
        try:
            response = await call_next(request)
        finally:
            REQUESTS_IN_FLIGHT.dec()
            duration_ms = (time.perf_counter_ns() - start_ns) / 1_000_000.0
            safe_path = (path or "/")[:120]
            # 未捕获异常时 response 仍为 None，按 500 计入指标，
            # 否则 UnboundLocalError 会盖掉真正的异常。
            status_code = str(response.status_code) if response is not None else "500"
            REQUESTS_TOTAL.labels(
                method=request.method,
                path=safe_path,
                status=status_code,
            ).inc()
            REQUEST_DURATION_MS.labels(
                method=request.method,
                path=safe_path,
            ).observe(duration_ms)

        response.headers["X-Latency-Ms"] = f"{duration_ms:.2f}"
        return response


# ── /metrics 端点 ─────────────────────────────────────────────────────────────


async def metrics_endpoint(_request: Request) -> Response:
    """暴露所有指标的文本抓取格式。"""
    data = generate_latest(REGISTRY)
    return Response(
        data,
        status_code=200,
        media_type=CONTENT_TYPE_LATEST,
    )


# ── /health 端点 ──────────────────────────────────────────────────────────────


def _check_pg() -> bool:
    try:
        with store._get_pool().connection() as conn:
            conn.execute("SELECT 1")
        return True
    except Exception:  # noqa: BLE001
        return False


def _check_redis() -> bool:
    try:
        host = os.getenv("REDIS_HOST", "127.0.0.1")
        port = int(os.getenv("REDIS_PORT", "8379") or "0")
        password = os.getenv("REDIS_PASSWORD") or None
        r = _redis.Redis(host=host, port=port, password=password, socket_timeout=2)
        return bool(r.ping())
    except Exception:  # noqa: BLE001
        return False


def _check_minio() -> bool:
    try:
        url = os.getenv("S3_ENDPOINT_URL", "http://127.0.0.1:9000")
        req = urllib.request.Request(
            f"{url.rstrip('/')}/minio/health/live", method="GET"
        )
        with urllib.request.urlopen(req, timeout=2) as resp:
            return resp.status == 200
    except Exception:  # noqa: BLE001
        return False


def _check_components() -> dict[str, dict[str, Any]]:
    """逐个检查依赖组件，同时把结果写进 ``studio_component_up`` Gauge。"""
    checkers: dict[str, Any] = {
        "postgres": _check_pg,
        "redis": _check_redis,
    }
    if os.getenv("STUDIO_BLOB_STORE", "local").lower() == "s3":
        checkers["minio"] = _check_minio

    components: dict[str, dict[str, Any]] = {}
    for name, checker in checkers.items():
        try:
            ok = bool(checker())
        except Exception:  # noqa: BLE001
            ok = False
        COMPONENT_UP.labels(name=name).set(1 if ok else 0)
        components[name] = {"status": "up" if ok else "down"}
    return components


async def health_endpoint(_request: Request) -> JSONResponse:
    components = _check_components()
    all_ok = all(c["status"] == "up" for c in components.values())
    return JSONResponse(
        {
            "status": "ok" if all_ok else "degraded",
            "components": components,
        },
        status_code=200 if all_ok else 503,
    )


# ── 结构化日志：把 uvicorn / 业务 logger 统一成 JSON ─────────────────────────


def setup_json_logging() -> None:
    """给 ``root`` 和 ``uvicorn`` 装一个 JSON handler。

    不引入新依赖，用 ``logging.Formatter`` 拼一个极简 JSON（字段固定，
    消费方可以直接交给 Loki / Datadog / Fluentd 解析）。
    """

    class JsonFormatter(logging.Formatter):
        def format(self, record: logging.LogRecord) -> str:
            data: dict[str, Any] = {
                "timestamp": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
                "level": record.levelname,
                "logger": record.name,
                "module": record.module,
                "message": record.getMessage(),
            }
            if record.exc_info:
                data["exception"] = self.formatException(record.exc_info)
            return json.dumps(data, ensure_ascii=False)

    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())

    root = logging.getLogger()
    if not root.handlers:
        root.addHandler(handler)
    root.setLevel(os.getenv("STUDIO_LOG_LEVEL", "INFO"))

    for name in ("uvicorn.access", "uvicorn.error", "agentscope"):
        logger = logging.getLogger(name)
        if not logger.handlers:
            logger.addHandler(handler)
