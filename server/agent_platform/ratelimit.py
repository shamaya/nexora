# -*- coding: utf-8 -*-
"""跨进程限流与后台任务队列。

单进程部署时用进程内字典就够，但 ``uvicorn --workers N`` 或多容器部署时，
每个进程各算各的，限流会被放大到 N 倍，后台任务也可能丢失或重复。这里把
两类共享状态统一放到 Redis：

* 固定窗口计数（每分钟请求数）与并发计数（同一 Key 同时在跑的请求数）；
* 后台任务队列（``RPUSH`` / ``BRPOP``），任意进程都能消费。

Redis 不可用时自动退化为进程内实现，本地开发无需依赖 Redis。连接失败后
会冷却一段时间再重试，避免每个请求都去等一次连接超时。
"""

from __future__ import annotations

import json
import os
import threading
import time
from typing import Any

try:  # redis 是可选依赖，缺失时纯进程内运行。
    import redis  # type: ignore
except ImportError:  # pragma: no cover - 环境相关
    redis = None  # type: ignore

_DOWN_COOLDOWN = 30.0
_JOB_PREFIX = "studio:jobs:"

_client: Any = None
_client_lock = threading.Lock()
_retry_at = 0.0

_window_state: dict[str, tuple[int, int]] = {}
_active_state: dict[str, int] = {}
_state_lock = threading.Lock()


def _redis_url() -> str | None:
    url = os.getenv("REDIS_URL")
    if url:
        return url
    host = os.getenv("REDIS_HOST")
    if not host:
        return None
    port = os.getenv("REDIS_PORT", "6379")
    db = os.getenv("REDIS_DB", "0")
    password = os.getenv("REDIS_PASSWORD", "")
    auth = f":{password}@" if password else ""
    return f"redis://{auth}{host}:{port}/{db}"


def _mark_down() -> None:
    global _client, _retry_at
    _client = None
    _retry_at = time.time() + _DOWN_COOLDOWN


def _redis() -> Any:
    """返回可用的 Redis 客户端；未配置或连接失败时返回 None。"""
    global _client, _retry_at
    if redis is None:
        return None
    if _client is not None:
        return _client
    with _client_lock:
        if _client is not None:
            return _client
        if time.time() < _retry_at:
            return None
        url = _redis_url()
        if not url:
            # 没配 Redis：退化为进程内，不必反复判断。
            _retry_at = time.time() + 3600
            return None
        try:
            client = redis.Redis.from_url(
                url,
                decode_responses=True,
                socket_timeout=0.5,
                socket_connect_timeout=0.5,
            )
            client.ping()
            _client = client
            return client
        except Exception:
            _retry_at = time.time() + _DOWN_COOLDOWN
            return None


def available() -> bool:
    return _redis() is not None


# ─── 固定窗口限流 ──────────────────────────────────────────────────────────────


def hit_rate_limit(
    key: str, per_minute: int, window_seconds: int = 60
) -> tuple[bool, int]:
    """记一次调用。返回 ``(是否放行, 建议重试秒数)``。"""
    if per_minute <= 0:
        return True, 0
    now = time.time()
    window = int(now) // window_seconds
    retry_after = int(window_seconds - now % window_seconds) or 1

    client = _redis()
    if client is not None:
        redis_key = f"studio:rl:{key}:{window}"
        try:
            pipe = client.pipeline()
            pipe.incr(redis_key)
            pipe.expire(redis_key, window_seconds + 5)
            count = int(pipe.execute()[0])
            return count <= per_minute, retry_after
        except Exception:
            _mark_down()

    with _state_lock:
        win, count = _window_state.get(key, (window, 0))
        if win != window:
            win, count = window, 0
        if count >= per_minute:
            return False, retry_after
        _window_state[key] = (win, count + 1)
        return True, 0


# ─── 并发计数 ──────────────────────────────────────────────────────────────────


def acquire_concurrency(key: str, limit: int) -> bool:
    """占一个并发槽；超过上限返回 False。"""
    client = _redis()
    if client is not None:
        redis_key = f"studio:cc:{key}"
        try:
            count = int(client.incr(redis_key))
            client.expire(redis_key, 600)
            if count > limit:
                client.decr(redis_key)
                return False
            return True
        except Exception:
            _mark_down()

    with _state_lock:
        count = _active_state.get(key, 0)
        if count >= limit:
            return False
        _active_state[key] = count + 1
        return True


def release_concurrency(key: str) -> None:
    client = _redis()
    if client is not None:
        redis_key = f"studio:cc:{key}"
        try:
            if int(client.decr(redis_key)) <= 0:
                client.delete(redis_key)
            return
        except Exception:
            _mark_down()

    with _state_lock:
        _active_state[key] = max(0, _active_state.get(key, 1) - 1)


# ─── 后台任务队列 ──────────────────────────────────────────────────────────────


def enqueue_job(queue: str, payload: dict[str, Any]) -> bool:
    """把任务放进 Redis 列表。Redis 不可用返回 False，由调用方走本地兜底。"""
    client = _redis()
    if client is None:
        return False
    try:
        client.rpush(_JOB_PREFIX + queue, json.dumps(payload, ensure_ascii=False))
        return True
    except Exception:
        _mark_down()
        return False


def pop_job(queue: str) -> dict[str, Any] | None:
    """非阻塞取一个任务（在线程里调用）。多个进程竞争时只有一方拿到。"""
    client = _redis()
    if client is None:
        return None
    try:
        item = client.lpop(_JOB_PREFIX + queue)
    except Exception:
        _mark_down()
        return None
    if not item:
        return None
    try:
        payload = json.loads(item)
        return payload if isinstance(payload, dict) else None
    except ValueError:
        return None
