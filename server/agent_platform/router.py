# -*- coding: utf-8 -*-
"""智能体开发平台的扩展接口。

这些都挂在 AgentScope ``create_app`` 产出的 FastAPI 实例上，前缀统一
``/platform``，另外单独提供一个 OpenAI 兼容的 ``/v1/chat/completions``，
让平台产出的智能体能被外部程序直接调用。
"""

from __future__ import annotations

import asyncio
import csv
import hashlib
import io
import ipaddress
import json
import os
import re
import secrets
import socket
import time
from datetime import datetime, timedelta
from typing import Any, AsyncIterator
from urllib.parse import parse_qs, urlparse

import httpx
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Body,
    Depends,
    Header,
    HTTPException,
    Request,
)
from fastapi.responses import Response, StreamingResponse

from . import agent_extensions, config, orchestration as orch, ratelimit, store
from . import ldap_auth, oidc
from .auth import _require_admin, issue_token

router = APIRouter(prefix="/platform", tags=["platform"])
openai_router = APIRouter(tags=["openai"])

# 内部调用官方路由，走本机回环，避免依赖外部地址配置。
INTERNAL_BASE = "http://127.0.0.1:8000"

ROLES = {"owner", "admin", "developer", "viewer"}


def _user(x_user_id: str | None = Header(default=None, alias="X-User-ID")) -> str:
    return x_user_id or "default"


def _load_json(text: str | None, fallback: Any) -> Any:
    try:
        return json.loads(text) if text else fallback
    except ValueError:
        return fallback


def _blocks_to_text(content: Any) -> str:
    """把 assistant 消息的 content 块拼成纯文本。"""
    if isinstance(content, str):
        return content.strip()
    parts: list[str] = []
    for block in content or []:
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text") or ""))
    return "\n".join(p for p in parts if p).strip()


# ─── 智能体访问控制 ────────────────────────────────────────────────────────────
#
# 每个智能体可选三种可见性：all（所有人）/admins（仅管理员）/owner（仅创建者）。
# 没有配置记录时视为 all，保持旧行为。管理员（账号 is_admin 或成员角色
# owner/admin）始终放行；本地尚未建立账号时，当前用户就是本机所有者。

_ACCESS_LEVELS = {"all", "admins", "owner"}
_PRIVILEGED_ROLES = {"owner", "admin"}


def _is_privileged(user_id: str) -> bool:
    if not user_id:
        return False
    account = store.query_one(
        "SELECT is_admin FROM users WHERE username = ?", (user_id,)
    )
    if account and account.get("is_admin"):
        return True
    member = store.query_one(
        "SELECT role FROM members WHERE user_id = ?", (user_id,)
    )
    if member and member.get("role") in _PRIVILEGED_ROLES:
        return True
    # 引导模式：还没有任何登录账号时，本地操作者就是所有者。
    return not store.query_one("SELECT username FROM users LIMIT 1")


def _access_row(agent_id: str) -> dict[str, Any]:
    row = store.query_one("SELECT * FROM agent_access WHERE agent_id = ?", (agent_id,))
    if row:
        return row
    return {"agent_id": agent_id, "owner_id": "", "visibility": "all", "updated_at": ""}


def can_access_agent(agent_id: str, user_id: str) -> bool:
    """判断某个用户能否看到并调用指定智能体。"""
    if not agent_id:
        return True
    row = _access_row(agent_id)
    visibility = row.get("visibility") or "all"
    if visibility == "all":
        return True
    if _is_privileged(user_id):
        return True
    if visibility == "owner":
        return bool(row.get("owner_id")) and row["owner_id"] == user_id
    return False


def _require_agent_access(agent_id: str, user_id: str) -> None:
    if not can_access_agent(agent_id, user_id):
        raise HTTPException(403, "agent is not accessible to this user")


@router.get("/agents/access")
def list_agent_access() -> dict[str, Any]:
    """所有已配置可见性的智能体；未收录的默认 all。"""
    rows = store.query("SELECT * FROM agent_access ORDER BY agent_id")
    return {"access": {row["agent_id"]: row for row in rows}}


@router.get("/agents/{agent_id}/access")
def get_agent_access(agent_id: str) -> dict[str, Any]:
    return _access_row(agent_id)


@router.put("/agents/{agent_id}/access")
async def save_agent_access(
    agent_id: str, body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    visibility = str(body.get("visibility") or "all").strip().lower()
    if visibility not in _ACCESS_LEVELS:
        raise HTTPException(400, f"visibility must be one of {sorted(_ACCESS_LEVELS)}")
    row = _access_row(agent_id)
    owner_id = str(row.get("owner_id") or body.get("owner_id") or "").strip()
    # 第一次收紧可见性时，把当前用户记为创建者。
    if visibility != "all" and not owner_id:
        owner_id = user
    if not (_is_privileged(user) or (owner_id and owner_id == user)):
        raise HTTPException(403, "only the agent owner or an admin can change visibility")
    store.execute(
        "INSERT INTO agent_access(agent_id, owner_id, visibility, updated_at)"
        " VALUES(?,?,?,?)"
        " ON CONFLICT(agent_id) DO UPDATE SET owner_id = excluded.owner_id,"
        " visibility = excluded.visibility, updated_at = excluded.updated_at",
        (agent_id, owner_id, visibility, store.now()),
    )
    return {"agent_id": agent_id, "owner_id": owner_id, "visibility": visibility}


# ─── 版本 ──────────────────────────────────────────────────────────────────────


@router.get("/agents/{agent_id}/versions")
def list_versions(agent_id: str) -> dict[str, Any]:
    rows = store.query(
        "SELECT * FROM agent_versions WHERE agent_id = ? ORDER BY created_at DESC",
        (agent_id,),
    )
    for row in rows:
        row["config"] = _load_json(row.get("config"), {})

    # 按实验分组返回进化历史，让前端一次能把"哪次实验、什么路径、产了什么版本"全部对上。
    experiments_out: list[dict[str, Any]] = []
    try:
        # 先找基线 Prompt（active 版本 → 最早 snapshot → 空）。
        base_prompt = ""
        for r in rows:
            if r.get("status") == "active" and r.get("system_prompt"):
                base_prompt = str(r["system_prompt"])
                break
        if not base_prompt:
            for r in reversed(rows):
                if r.get("source") != "evolve" and r.get("system_prompt"):
                    base_prompt = str(r["system_prompt"])
                    break

        experiments = store.query(
            "SELECT * FROM evolve_experiments WHERE agent_id = ?"
            " ORDER BY created_at DESC LIMIT 20",
            (agent_id,),
        )
        # 预先用 dict 做 id -> 行 的索引，避免 N+1 查询。
        prompt_versions_by_id: dict[str, dict[str, Any]] = {}
        skill_versions_by_id: dict[str, dict[str, Any]] = {}
        for exp in experiments:
            if exp.get("prompt_version_id") and exp["prompt_version_id"] not in prompt_versions_by_id:
                row = store.query_one(
                    "SELECT id, label, system_prompt, note, score, base_score, pass_rate, status"
                    " FROM agent_versions WHERE id = ?",
                    (exp["prompt_version_id"],),
                )
                if row:
                    # diff 用 experiment 自身四组分数算（candidate 版本的 score/base_score 可能还没更新）。
                    row["diff"] = round(
                        (float(exp.get("prompt_score") or 0) - float(exp.get("baseline_score") or 0)) * 100,
                        1,
                    )
                    row["base_prompt"] = base_prompt
                    prompt_versions_by_id[exp["prompt_version_id"]] = row
            if exp.get("skill_version_id") and exp["skill_version_id"] not in skill_versions_by_id:
                row = store.query_one(
                    "SELECT id, skill_name, markdown, note, score, base_score, status, label"
                    " FROM skill_versions WHERE id = ?",
                    (exp["skill_version_id"],),
                )
                if row:
                    row["diff"] = round(
                        (float(exp.get("skill_score") or 0) - float(exp.get("baseline_score") or 0)) * 100,
                        1,
                    )
                    skill_versions_by_id[exp["skill_version_id"]] = row

        for exp in experiments:
            exp_out = {
                "id": exp["id"],
                "path": exp.get("path") or "auto",
                "status": exp.get("status") or "running",
                "recommendation": exp.get("recommendation") or "",
                "note": exp.get("note") or "",
                "created_at": exp.get("created_at") or "",
                "baseline_score": float(exp.get("baseline_score") or 0),
                "prompt_score": float(exp.get("prompt_score") or 0),
                "skill_score": float(exp.get("skill_score") or 0),
                "combined_score": float(exp.get("combined_score") or 0),
                "attribution": _parse_json_block(exp.get("attribution") or ""),
                "prompt_version": prompt_versions_by_id.get(exp.get("prompt_version_id") or ""),
                "skill_version": skill_versions_by_id.get(exp.get("skill_version_id") or ""),
            }
            experiments_out.append(exp_out)
    except Exception:
        # evolve_experiments 表可能还没迁移出来；这里静默降级，别让版本列表整个挂掉。
        pass

    snapshots = [r for r in rows if r.get("source") != "evolve" and r.get("kind") != "candidate"]
    candidates = [r for r in rows if r.get("kind") == "candidate"]
    return {
        "versions": rows,
        "snapshots": snapshots,
        "candidates": candidates,
        "experiments": experiments_out,
    }


@router.post("/agents/{agent_id}/versions")
def create_version(agent_id: str, body: dict = Body(...), user: str = Depends(_user)) -> dict[str, Any]:
    config = body.get("config")
    if not isinstance(config, dict):
        raise HTTPException(400, "config must be an object")
    version_id = store.new_id("ver")
    now = store.now()
    store.execute(
        "INSERT INTO agent_versions(id, agent_id, label, config, note, created_at, created_by,"
        " system_prompt, kind, status, source, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            version_id,
            agent_id,
            body.get("label") or "未命名版本",
            json.dumps(config, ensure_ascii=False),
            body.get("note") or "",
            now,
            user,
            body.get("system_prompt") or str(config.get("system_prompt") or ""),
            body.get("kind") or "snapshot",
            body.get("status") or "draft",
            body.get("source") or "manual",
            now,
        ),
    )
    return {"id": version_id}


@router.delete("/agents/{agent_id}/versions/{version_id}")
def delete_version(agent_id: str, version_id: str) -> dict[str, str]:
    store.execute(
        "DELETE FROM agent_versions WHERE id = ? AND agent_id = ?", (version_id, agent_id)
    )
    return {"status": "deleted"}


@router.post("/agents/{agent_id}/versions/{version_id}/adopt")
async def adopt_version(
    agent_id: str, version_id: str, user: str = Depends(_user)
) -> dict[str, Any]:
    """采纳某个版本：把它的配置写回智能体，并把状态切换为 active。"""
    row = store.query_one(
        "SELECT * FROM agent_versions WHERE id = ? AND agent_id = ?", (version_id, agent_id)
    )
    if not row:
        raise HTTPException(404, "version not found")
    config = _load_json(row.get("config"), {})
    if not isinstance(config, dict) or not config:
        raise HTTPException(400, "version has no usable config")
    await _patch_agent(agent_id, user, {
        "name": config.get("name") or None,
        "system_prompt": config.get("system_prompt") or "",
        "chat_config": config.get("chat_config") or None,
    })
    now = store.now()
    # 同一智能体只保留一个 active 版本。
    store.execute(
        "UPDATE agent_versions SET status = 'archived', updated_at = ?"
        " WHERE agent_id = ? AND status = 'active' AND id <> ?",
        (now, agent_id, version_id),
    )
    store.execute(
        "UPDATE agent_versions SET status = 'active', updated_at = ? WHERE id = ?",
        (now, version_id),
    )
    return {"status": "adopted", "version_id": version_id}


# ─── 成员与角色 ────────────────────────────────────────────────────────────────


@router.get("/me")
def whoami(user: str = Depends(_user)) -> dict[str, Any]:
    account = store.query_one("SELECT is_admin FROM users WHERE username = ?", (user,))
    is_admin = bool(account and account["is_admin"])
    row = store.query_one("SELECT * FROM members WHERE user_id = ?", (user,))
    if row:
        return {
            "user_id": user,
            "role": row["role"],
            "name": row["name"],
            "known": True,
            "is_admin": is_admin,
        }
    # 本地单用户部署：没人登记过成员时，当前用户就是所有者。
    empty = store.query_one("SELECT COUNT(*) AS n FROM members") or {"n": 0}
    return {
        "user_id": user,
        "role": "owner" if int(empty["n"]) == 0 else "viewer",
        "name": user,
        "known": False,
        "is_admin": is_admin,
    }


@router.get("/members")
def list_members() -> dict[str, Any]:
    return {
        "members": store.query(
            "SELECT m.*,"
            " CASE WHEN u.username IS NULL THEN 0 ELSE 1 END AS has_account,"
            " COALESCE(u.is_admin, 0) AS is_admin"
            " FROM members m LEFT JOIN users u ON u.username = m.user_id"
            " ORDER BY m.created_at ASC"
        )
    }


@router.post("/members")
def create_member(body: dict = Body(...)) -> dict[str, str]:
    user_id = (body.get("user_id") or "").strip()
    if not user_id:
        raise HTTPException(400, "user_id is required")
    role = body.get("role") or "developer"
    if role not in ROLES:
        raise HTTPException(400, f"role must be one of {sorted(ROLES)}")
    if store.query_one("SELECT id FROM members WHERE user_id = ?", (user_id,)):
        raise HTTPException(409, "member already exists")
    member_id = store.new_id("mem")
    store.execute(
        "INSERT INTO members(id, user_id, name, role, created_at) VALUES(?,?,?,?,?)",
        (member_id, user_id, body.get("name") or user_id, role, store.now()),
    )
    return {"id": member_id}


@router.patch("/members/{member_id}")
def update_member(member_id: str, body: dict = Body(...)) -> dict[str, str]:
    row = store.query_one("SELECT * FROM members WHERE id = ?", (member_id,))
    if not row:
        raise HTTPException(404, "member not found")
    role = body.get("role", row["role"])
    if role not in ROLES:
        raise HTTPException(400, f"role must be one of {sorted(ROLES)}")
    store.execute(
        "UPDATE members SET name = ?, role = ? WHERE id = ?",
        (body.get("name", row["name"]), role, member_id),
    )
    return {"status": "updated"}


@router.delete("/members/{member_id}")
def delete_member(member_id: str) -> dict[str, str]:
    store.execute("DELETE FROM members WHERE id = ?", (member_id,))
    return {"status": "deleted"}


# ─── API Key 与 OpenAI 兼容入口 ────────────────────────────────────────────────


def _hash_key(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


@router.get("/api-keys")
def list_api_keys(
    user: str = Depends(_user),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """列出自己创建的密钥；管理员可看全部。"""
    if _is_privileged(user):
        rows = store.query(
            "SELECT id, name, prefix, user_id, expires_at, created_at,"
            " last_used_at, revoked FROM api_keys ORDER BY created_at DESC"
        )
    else:
        rows = store.query(
            "SELECT id, name, prefix, user_id, expires_at, created_at,"
            " last_used_at, revoked FROM api_keys WHERE user_id = ?"
            " ORDER BY created_at DESC",
            (user,),
        )
    # 把已过期的 key 在返回里标记 revoked=1（不污染数据库，展示友好）。
    now = store.now()
    for row in rows:
        if row.get("expires_at") and row.get("expires_at") < now and not row.get("revoked"):
            row["revoked"] = 1
            row["expired"] = True
    return {"keys": rows}


@router.post("/api-keys")
def create_api_key(
    body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    """创建 API Key。默认 90 天过期（环境变量 API_KEY_TTL_DAYS 可覆盖，0 = 永不过期）。"""
    name = (body.get("name") or "未命名密钥").strip()
    secret = f"sk-{secrets.token_urlsafe(32)}"
    key_id = store.new_id("key")

    ttl_days = int(os.getenv("API_KEY_TTL_DAYS", "90") or 0)
    custom_days = body.get("expires_days")
    if custom_days is not None:
        try:
            ttl_days = max(0, int(custom_days))
        except (TypeError, ValueError):
            raise HTTPException(400, "expires_days must be an integer >= 0")
    expires_at = (
        (datetime.now() + timedelta(days=ttl_days)).strftime("%Y-%m-%dT%H:%M:%S")
        if ttl_days > 0
        else None
    )

    store.execute(
        "INSERT INTO api_keys(id, name, prefix, key_hash, user_id, expires_at, created_at)"
        " VALUES(?,?,?,?,?,?,?)",
        (key_id, name, secret[:11], _hash_key(secret), user, expires_at, store.now()),
    )
    return {
        "id": key_id,
        "name": name,
        "prefix": secret[:11],
        "expires_at": expires_at,
        "secret": secret,
    }


@router.delete("/api-keys/{key_id}")
def revoke_api_key(key_id: str, user: str = Depends(_user)) -> dict[str, str]:
    """吊销密钥：管理员可吊销任何；普通用户只能吊销自己的。"""
    row = store.query_one("SELECT user_id FROM api_keys WHERE id = ?", (key_id,))
    if not row:
        raise HTTPException(404, "api key not found")
    if not (_is_privileged(user) or row["user_id"] == user):
        raise HTTPException(403, "cannot revoke another user's api key")
    store.execute("UPDATE api_keys SET revoked = 1 WHERE id = ?", (key_id,))
    return {"status": "revoked"}


# ─── 价格与预算 ────────────────────────────────────────────────────────────────


@router.get("/prices")
def list_prices() -> dict[str, Any]:
    return {"prices": store.query("SELECT * FROM model_prices ORDER BY model ASC")}


@router.put("/prices")
def save_prices(body: dict = Body(...)) -> dict[str, str]:
    items = body.get("prices") or []
    for item in items:
        model = (item.get("model") or "").strip()
        if not model:
            continue
        store.execute(
            "INSERT INTO model_prices(model, input_per_mtok, output_per_mtok,"
            " cache_read_per_mtok, cache_write_per_mtok, updated_at) VALUES(?,?,?,?,?,?)"
            " ON CONFLICT(model) DO UPDATE SET input_per_mtok = excluded.input_per_mtok,"
            " output_per_mtok = excluded.output_per_mtok,"
            " cache_read_per_mtok = excluded.cache_read_per_mtok,"
            " cache_write_per_mtok = excluded.cache_write_per_mtok,"
            " updated_at = excluded.updated_at",
            (
                model,
                float(item.get("input_per_mtok") or 0),
                float(item.get("output_per_mtok") or 0),
                float(item.get("cache_read_per_mtok") or 0),
                float(item.get("cache_write_per_mtok") or 0),
                store.now(),
            ),
        )
    return {"status": "saved"}


@router.delete("/prices/{model}")
def delete_price(model: str) -> dict[str, str]:
    store.execute("DELETE FROM model_prices WHERE model = ?", (model,))
    return {"status": "deleted"}


@router.get("/budgets")
def list_budgets() -> dict[str, Any]:
    return {"budgets": _budget_status()}


@router.put("/budgets")
def save_budget(body: dict = Body(...)) -> dict[str, str]:
    scope = body.get("scope") or "global"
    target = body.get("target") or "*"
    store.execute(
        "INSERT INTO budgets(id, scope, target, monthly_usd, created_at) VALUES(?,?,?,?,?)"
        " ON CONFLICT(scope, target) DO UPDATE SET monthly_usd = excluded.monthly_usd",
        (store.new_id("bud"), scope, target, float(body.get("monthly_usd") or 0), store.now()),
    )
    return {"status": "saved"}


@router.delete("/budgets/{budget_id}")
def delete_budget(budget_id: str) -> dict[str, str]:
    store.execute("DELETE FROM budgets WHERE id = ?", (budget_id,))
    return {"status": "deleted"}


# ─── 审计 ──────────────────────────────────────────────────────────────────────


def _csv_response(header: list[str], rows: list[list[Any]], filename: str) -> Response:
    """生成带 UTF-8 BOM 的 CSV，Excel 直接双击不会乱码。

    以 ``= + - @`` 开头的单元格会被 Excel 当成公式，用户名列、错误文本
    等可被外部影响，需要前置单引号中和（CSV 公式注入）。
    """

    def safe(cell: Any) -> Any:
        if isinstance(cell, str) and cell[:1] in ("=", "+", "-", "@", "\t", "\r"):
            return "'" + cell
        return cell

    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(header)
    writer.writerows([[safe(cell) for cell in row] for row in rows])
    return Response(
        content="\ufeff" + buffer.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _audit_rows(
    limit: int, method: str = "", keyword: str = "", user_id: str = ""
) -> list[dict[str, Any]]:
    where: list[str] = []
    params: list[Any] = []
    if method:
        where.append("method = ?")
        params.append(method.upper())
    if keyword:
        where.append("path LIKE ?")
        params.append(f"%{keyword}%")
    if user_id:
        where.append("user_id = ?")
        params.append(user_id)
    clause = f" WHERE {' AND '.join(where)}" if where else ""
    params.append(max(1, min(limit, 10000)))
    return store.query(
        f"SELECT * FROM audit_log{clause} ORDER BY created_at DESC LIMIT ?",
        tuple(params),
    )


@router.get("/audit")
def list_audit(limit: int = 200) -> dict[str, Any]:
    return {"entries": _audit_rows(limit)}


@router.get("/audit/export.csv")
def export_audit(
    limit: int = 1000, method: str = "", q: str = "", user: str = Depends(_user)
) -> Response:
    """按当前筛选条件导出审计日志；非管理员只能导出自己的记录。"""
    rows = _audit_rows(
        limit, method, q, "" if _is_privileged(user) else user
    )
    return _csv_response(
        ["time", "user", "method", "path", "status"],
        [
            [
                row.get("created_at") or "",
                row.get("user_id") or "",
                row.get("method") or "",
                row.get("path") or "",
                row.get("status") or 0,
            ]
            for row in rows
        ],
        "audit-log.csv",
    )


# ─── 消息反馈 ──────────────────────────────────────────────────────────────────

# 备注与每日提交上限：反馈是自由文本，放任长度和数量会撑大库、
# 拖慢统计接口。500 条/天对正常用户绰绰有余。
_FEEDBACK_COMMENT_LIMIT = 2000
_FEEDBACK_DAILY_LIMIT = 500


@router.get("/feedback/summary")
def feedback_summary(
    days: int = 30, agent_id: str = "", user: str = Depends(_user)
) -> dict[str, Any]:
    """反馈统计：赞/踩数量、满意度与按智能体分布，附带近期带备注的反馈。

    计数是全局聚合；备注属于自由文本，非管理员只能看到自己的备注。
    """
    days = max(1, min(days, 365))
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() - days * 86400))
    where = "WHERE created_at >= ?"
    params: list[Any] = [since]
    if agent_id:
        where += " AND agent_id = ?"
        params.append(agent_id)
    rows = store.query(
        f"SELECT * FROM message_feedback {where} ORDER BY created_at DESC",
        tuple(params),
    )
    privileged = _is_privileged(user)
    up = sum(1 for row in rows if row["rating"] == "up")
    down = sum(1 for row in rows if row["rating"] == "down")
    by_agent: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row.get("agent_id") or "unknown"
        item = by_agent.setdefault(key, {"agent_id": key, "up": 0, "down": 0, "total": 0})
        item[row["rating"]] = item.get(row["rating"], 0) + 1
        item["total"] += 1
    recent = [
        {
            "message_id": row["message_id"],
            "agent_id": row.get("agent_id") or "",
            "session_id": row.get("session_id") or "",
            "rating": row["rating"],
            "comment": row.get("comment") or "",
            "created_at": row["created_at"],
        }
        for row in rows
        if (row.get("comment") or "").strip()
        and (privileged or row.get("user_id") == user)
    ][:20]
    return {
        "since": since,
        "totals": {
            "total": len(rows),
            "up": up,
            "down": down,
            "satisfaction": round(up / len(rows), 4) if rows else 0.0,
        },
        "by_agent": sorted(by_agent.values(), key=lambda item: item["total"], reverse=True),
        "recent_comments": recent,
    }


@router.get("/feedback/session/{session_id}")
def list_session_feedback(
    session_id: str, user: str = Depends(_user)
) -> dict[str, Any]:
    rows = store.query(
        "SELECT * FROM message_feedback WHERE session_id = ? AND user_id = ?"
        " ORDER BY created_at ASC",
        (session_id, user),
    )
    return {"feedback": rows}


@router.put("/feedback")
def save_feedback(body: dict = Body(...), user: str = Depends(_user)) -> dict[str, Any]:
    message_id = (body.get("message_id") or "").strip()
    rating = (body.get("rating") or "").strip()
    if not message_id or rating not in ("up", "down"):
        raise HTTPException(400, "message_id and rating (up/down) are required")
    session_id = (body.get("session_id") or "").strip()
    agent_id = (body.get("agent_id") or "").strip()
    if not session_id or not agent_id:
        raise HTTPException(400, "agent_id and session_id are required")
    if len(message_id) > 128 or len(session_id) > 128 or len(agent_id) > 128:
        raise HTTPException(400, "message_id, session_id and agent_id must be <= 128 chars")
    comment = (body.get("comment") or "").strip()
    if len(comment) > _FEEDBACK_COMMENT_LIMIT:
        raise HTTPException(
            400, f"comment must be <= {_FEEDBACK_COMMENT_LIMIT} chars"
        )

    existing = store.query_one(
        "SELECT id FROM message_feedback WHERE user_id = ? AND message_id = ?",
        (user, message_id),
    )
    if not existing:
        today = time.strftime("%Y-%m-%dT00:00:00")
        row = store.query_one(
            "SELECT COUNT(*) AS n FROM message_feedback"
            " WHERE user_id = ? AND created_at >= ?",
            (user, today),
        )
        if row and row["n"] >= _FEEDBACK_DAILY_LIMIT:
            raise HTTPException(429, "daily feedback limit reached")

    now = store.now()
    # 幂等 upsert：并发双击时不会撞 UNIQUE 约束，也不会覆盖 created_at。
    store.execute(
        "INSERT INTO message_feedback(id, user_id, agent_id, session_id, message_id,"
        " rating, comment, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)"
        " ON CONFLICT(user_id, message_id) DO UPDATE SET"
        " rating = excluded.rating, comment = excluded.comment,"
        " agent_id = excluded.agent_id, session_id = excluded.session_id,"
        " updated_at = excluded.updated_at",
        (
            store.new_id("fb"),
            user,
            agent_id,
            session_id,
            message_id,
            rating,
            comment,
            now,
            now,
        ),
    )
    return {
        "feedback": store.query_one(
            "SELECT * FROM message_feedback WHERE user_id = ? AND message_id = ?",
            (user, message_id),
        )
    }


@router.delete("/feedback/{message_id}")
def delete_feedback(message_id: str, user: str = Depends(_user)) -> dict[str, str]:
    store.execute(
        "DELETE FROM message_feedback WHERE user_id = ? AND message_id = ?",
        (user, message_id),
    )
    return {"status": "deleted"}


# ─── 用量（服务端聚合） ────────────────────────────────────────────────────────


def _cost_of(row: dict[str, Any], prices: dict[str, dict[str, Any]]) -> float:
    price = prices.get(row.get("model") or "")
    if not price:
        return 0.0
    return (
        row["input_tokens"] * price["input_per_mtok"]
        + row["output_tokens"] * price["output_per_mtok"]
        + row["cache_read"] * price["cache_read_per_mtok"]
        + row["cache_write"] * price["cache_write_per_mtok"]
    ) / 1_000_000


def _month_spend(scope: str, target: str) -> float:
    """按自然月聚合某个预算范围内的花费（USD）。"""
    where = "substr(created_at, 1, 7) = ?"
    params: list[Any] = [time.strftime("%Y-%m")]
    if scope == "agent":
        where += " AND agent_id = ?"
        params.append(target)
    elif scope == "user":
        where += " AND user_id = ?"
        params.append(target)
    rows = store.query(
        "SELECT model, SUM(input_tokens) AS input_tokens,"
        " SUM(output_tokens) AS output_tokens, SUM(cache_read) AS cache_read,"
        " SUM(cache_write) AS cache_write"
        f" FROM usage_events WHERE {where} GROUP BY model",
        tuple(params),
    )
    prices = {row["model"]: row for row in store.query("SELECT * FROM model_prices")}
    return sum(_cost_of(row, prices) for row in rows)


def _budget_status() -> list[dict[str, Any]]:
    """预算列表附带当月已用金额，供设置页展示进度。"""
    budgets = store.query("SELECT * FROM budgets ORDER BY created_at ASC")
    spends: dict[tuple[str, str], float] = {}
    for item in budgets:
        scope = item["scope"]
        target = item["target"]
        key = (scope, target)
        if key not in spends:
            spends[key] = _month_spend(scope, target)
        limit = float(item["monthly_usd"] or 0)
        item["spent_usd"] = round(spends[key], 4)
        item["exceeded"] = bool(limit > 0 and spends[key] >= limit)
    return budgets


def _enforce_budget(user_id: str, agent_id: str) -> None:
    """月度预算已用尽时拒绝外部调用（全局 / 指定智能体 / 指定用户）。"""
    for budget in store.query("SELECT scope, target, monthly_usd FROM budgets"):
        scope = budget["scope"]
        target = budget["target"]
        if scope == "agent" and target != agent_id:
            continue
        if scope == "user" and target != user_id:
            continue
        limit = float(budget["monthly_usd"] or 0)
        if limit <= 0:
            continue
        spent = _month_spend(scope, target)
        if spent >= limit:
            raise HTTPException(
                402,
                f"monthly budget exceeded ({scope} {target}:"
                f" ${spent:.2f} / ${limit:.2f})",
            )


@router.get("/usage/events")
def list_usage_events(limit: int = 100, source: str | None = None) -> dict[str, Any]:
    """最近的模型调用记录（目前由 OpenAI 兼容层写入）。"""
    limit = max(1, min(limit, 500))
    if source:
        rows = store.query(
            "SELECT * FROM usage_events WHERE source = ? ORDER BY created_at DESC LIMIT ?",
            (source, limit),
        )
    else:
        rows = store.query(
            "SELECT * FROM usage_events ORDER BY created_at DESC LIMIT ?", (limit,)
        )
    return {"events": rows}


@router.get("/usage/export.csv")
def export_usage(
    days: int = 7,
    source: str | None = None,
    agent_id: str = "",
    limit: int = 50000,
    user: str = Depends(_user),
) -> Response:
    """按时间窗口/来源/智能体导出调用明细，含按价格表估算的成本。

    行数有上限（默认 5 万），避免一次导出把内存与线程池占满；
    非管理员只能导出自己的调用记录。
    """
    days = max(1, min(days, 365))
    limit = max(1, min(limit, 200000))
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() - days * 86400))
    where = "WHERE created_at >= ?"
    params: list[Any] = [since]
    if source:
        where += " AND source = ?"
        params.append(source)
    if agent_id:
        where += " AND agent_id = ?"
        params.append(agent_id)
    if not _is_privileged(user):
        where += " AND user_id = ?"
        params.append(user)
    params.append(limit)
    rows = store.query(
        "SELECT * FROM usage_events " + where + " ORDER BY created_at DESC LIMIT ?",
        tuple(params),
    )
    prices = {row["model"]: row for row in store.query("SELECT * FROM model_prices")}
    return _csv_response(
        [
            "time",
            "source",
            "model",
            "agent_id",
            "session_id",
            "conversation_id",
            "input_tokens",
            "output_tokens",
            "cache_read",
            "cache_write",
            "latency_ms",
            "first_token_ms",
            "status",
            "error",
            "cost_usd",
        ],
        [
            [
                row.get("created_at") or "",
                row.get("source") or "",
                row.get("model") or "",
                row.get("agent_id") or "",
                row.get("session_id") or "",
                row.get("conversation_id") or "",
                row.get("input_tokens") or 0,
                row.get("output_tokens") or 0,
                row.get("cache_read") or 0,
                row.get("cache_write") or 0,
                row.get("latency_ms") or 0,
                row.get("first_token_ms") or 0,
                row.get("status") or "ok",
                row.get("error") or "",
                round(_cost_of(row, prices), 6),
            ]
            for row in rows
        ],
        "usage-events.csv",
    )


@router.get("/usage/summary")
def usage_summary(days: int = 7, source: str | None = None) -> dict[str, Any]:
    """按时间窗口聚合 token 与成本，供用量页直接展示。"""
    days = max(1, min(days, 365))
    since = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(time.time() - days * 86400))
    where = "WHERE created_at >= ?"
    params: list[Any] = [since]
    if source:
        where += " AND source = ?"
        params.append(source)
    rows = store.query(
        "SELECT agent_id, source, model, input_tokens, output_tokens, cache_read,"
        " cache_write, latency_ms, first_token_ms, status, created_at"
        f" FROM usage_events {where}"
        " ORDER BY created_at DESC",
        tuple(params),
    )
    prices = {row["model"]: row for row in store.query("SELECT * FROM model_prices")}

    totals = {"calls": len(rows), "input": 0, "output": 0, "cache": 0, "cost": 0.0}
    by_agent: dict[str, dict[str, Any]] = {}
    by_day: dict[str, dict[str, Any]] = {}
    by_model: dict[str, dict[str, Any]] = {}

    for row in rows:
        cost = _cost_of(row, prices)
        totals["input"] += row["input_tokens"]
        totals["output"] += row["output_tokens"]
        totals["cache"] += row["cache_read"] + row["cache_write"]
        totals["cost"] += cost

        day = (row.get("created_at") or "")[:10]
        for bucket, key in (
            (by_agent, row.get("agent_id") or "unknown"),
            (by_day, day),
            (by_model, row.get("model") or "unknown"),
        ):
            item = bucket.setdefault(
                key, {"key": key, "calls": 0, "input": 0, "output": 0, "cost": 0.0}
            )
            item["calls"] += 1
            item["input"] += row["input_tokens"]
            item["output"] += row["output_tokens"]
            item["cost"] += cost

    return {
        "since": since,
        "totals": totals,
        "latency": _latency_stats(rows),
        "by_source": _group_usage(rows, prices, "source"),
        "by_agent": sorted(by_agent.values(), key=lambda item: item["cost"], reverse=True),
        "by_day": sorted(by_day.values(), key=lambda item: item["key"]),
        "by_model": sorted(by_model.values(), key=lambda item: item["cost"], reverse=True),
    }


def _percentile(values: list[int], pct: float) -> float:
    if not values:
        return 0.0
    index = min(len(values) - 1, max(0, int(round((pct / 100) * (len(values) - 1)))))
    return float(values[index])


def _latency_stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """调用耗时与错误率。只统计真正有耗时数据的调用（UI 聊天没有）。"""
    latencies = sorted(
        int(row.get("latency_ms") or 0)
        for row in rows
        if int(row.get("latency_ms") or 0) > 0
    )
    firsts = sorted(
        int(row.get("first_token_ms") or 0)
        for row in rows
        if int(row.get("first_token_ms") or 0) > 0
    )
    errors = sum(1 for row in rows if (row.get("status") or "ok") != "ok")
    return {
        "samples": len(latencies),
        "avg": round(sum(latencies) / len(latencies), 1) if latencies else 0.0,
        "p50": _percentile(latencies, 50),
        "p95": _percentile(latencies, 95),
        "first_token_avg": round(sum(firsts) / len(firsts), 1) if firsts else 0.0,
        "errors": errors,
        "error_rate": round(errors / len(rows), 4) if rows else 0.0,
    }


def _group_usage(
    rows: list[dict[str, Any]],
    prices: dict[str, dict[str, Any]],
    field: str,
) -> list[dict[str, Any]]:
    """把用量按任意字段分组，口径与 summary 的其它分组一致。"""
    buckets: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = row.get(field) or "unknown"
        item = buckets.setdefault(
            key, {"key": key, "calls": 0, "input": 0, "output": 0, "cost": 0.0}
        )
        item["calls"] += 1
        item["input"] += row["input_tokens"]
        item["output"] += row["output_tokens"]
        item["cost"] += _cost_of(row, prices)
    return sorted(buckets.values(), key=lambda item: item["calls"], reverse=True)


# ─── 长期记忆 ──────────────────────────────────────────────────────────────────
#
# 按（用户, 智能体）保存事实，agent_id 为空串表示对该用户所有智能体生效。
# 每次对话开始前把记忆作为一段提示拼进用户消息，让模型"记得"这些事。


_MEMORY_CUES = ("记住", "记一下", "记下", "remember")

# 注入的记忆块。历史消息里会一层层嵌套（每轮都把记忆拼进用户消息），
# 所以匹配时用贪婪模式，从第一个开标签一路删到最后一个闭标签。
_MEMORY_BLOCK_RE = r"<long-term-memory>.*</long-term-memory>"


def strip_memory_blocks(text: str) -> str:
    return re.sub(_MEMORY_BLOCK_RE, "", text, flags=re.S).strip()


def _first_text(payload: dict[str, Any]) -> str:
    for block in (payload.get("input") or {}).get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            return str(block.get("text") or "")
    return ""


def _capture_memory_command(user_id: str, agent_id: str, text: str) -> None:
    """用户明确说「记住…」时直接收录为长期记忆，不额外调用模型。"""
    text = strip_memory_blocks(text)
    lowered = text.lower()
    if not any(cue in lowered for cue in _MEMORY_CUES):
        return
    content = text.strip()[:300]
    if not content:
        return
    if _memory_count(user_id, agent_id) >= _memory_limit():
        return
    if store.query_one(
        "SELECT id FROM memories WHERE user_id = ? AND agent_id = ? AND content = ?",
        (user_id, agent_id, content),
    ):
        return
    store.execute(
        "INSERT INTO memories(id, user_id, agent_id, content, created_at)"
        " VALUES(?,?,?,?,?)",
        (store.new_id("mem"), user_id, agent_id, content, store.now()),
    )


def _memory_limit() -> int:
    """每个（用户, 智能体）允许保留的记忆条数上限。"""
    try:
        return max(1, int(os.getenv("STUDIO_MEMORY_LIMIT", "100")))
    except ValueError:
        return 100


def _memory_count(user_id: str, agent_id: str) -> int:
    row = store.query_one(
        "SELECT COUNT(*) AS n FROM memories WHERE user_id = ? AND agent_id = ?",
        (user_id, agent_id),
    )
    return int((row or {}).get("n") or 0)


def _memory_prefix(user_id: str, agent_id: str) -> str:
    rows = store.query(
        "SELECT content FROM memories"
        " WHERE user_id = ? AND (agent_id = ? OR agent_id = '')"
        " ORDER BY created_at DESC LIMIT 20",
        (user_id, agent_id),
    )
    if not rows:
        return ""
    lines = "\n".join(f"- {row['content']}" for row in rows)
    return (
        "<long-term-memory>\n"
        "以下是关于当前用户的长期记忆，请在回答时遵循：\n"
        f"{lines}\n"
        "</long-term-memory>\n\n"
    )


@router.get("/memories")
def list_memories(agent_id: str = "", user: str = Depends(_user)) -> dict[str, Any]:
    if agent_id:
        rows = store.query(
            "SELECT * FROM memories WHERE user_id = ? AND (agent_id = ? OR agent_id = '')"
            " ORDER BY created_at DESC",
            (user, agent_id),
        )
    else:
        rows = store.query(
            "SELECT * FROM memories WHERE user_id = ? ORDER BY created_at DESC", (user,)
        )
    return {"memories": rows, "limit": _memory_limit(), "total": len(rows)}


@router.post("/memories")
def create_memory(body: dict = Body(...), user: str = Depends(_user)) -> dict[str, Any]:
    content = str(body.get("content") or "").strip()
    if not content:
        raise HTTPException(400, "content is required")
    agent_id = str(body.get("agent_id") or "").strip()
    limit = _memory_limit()
    if _memory_count(user, agent_id) >= limit:
        raise HTTPException(409, f"memory limit reached ({limit} per agent)")
    memory_id = store.new_id("mem")
    store.execute(
        "INSERT INTO memories(id, user_id, agent_id, content, created_at)"
        " VALUES(?,?,?,?,?)",
        (memory_id, user, agent_id, content, store.now()),
    )
    return {"id": memory_id}


@router.put("/memories/{memory_id}")
def update_memory(
    memory_id: str, body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    content = str(body.get("content") or "").strip()
    if not content:
        raise HTTPException(400, "content is required")
    row = store.query_one(
        "SELECT id FROM memories WHERE id = ? AND user_id = ?", (memory_id, user)
    )
    if not row:
        raise HTTPException(404, "memory not found")
    store.execute("UPDATE memories SET content = ? WHERE id = ?", (content, memory_id))
    return {"status": "updated"}


@router.delete("/memories/{memory_id}")
def delete_memory(memory_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    row = store.query_one(
        "SELECT id FROM memories WHERE id = ? AND user_id = ?", (memory_id, user)
    )
    if not row:
        raise HTTPException(404, "memory not found")
    store.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
    return {"status": "deleted"}


# ─── 评测 ──────────────────────────────────────────────────────────────────────


@router.get("/evaluations/datasets")
def list_datasets() -> dict[str, Any]:
    rows = store.query(
        "SELECT d.*, (SELECT COUNT(*) FROM eval_cases c WHERE c.dataset_id = d.id) AS case_count"
        " FROM eval_datasets d ORDER BY d.created_at DESC"
    )
    return {"datasets": rows}


@router.post("/evaluations/datasets")
def create_dataset(body: dict = Body(...)) -> dict[str, str]:
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "name is required")
    dataset_id = store.new_id("ds")
    store.execute(
        "INSERT INTO eval_datasets(id, name, description, created_at) VALUES(?,?,?,?)",
        (dataset_id, name, body.get("description") or "", store.now()),
    )
    return {"id": dataset_id}


@router.patch("/evaluations/datasets/{dataset_id}")
def update_dataset(dataset_id: str, body: dict = Body(...)) -> dict[str, str]:
    row = store.query_one("SELECT * FROM eval_datasets WHERE id = ?", (dataset_id,))
    if not row:
        raise HTTPException(404, "dataset not found")
    store.execute(
        "UPDATE eval_datasets SET name = ?, description = ? WHERE id = ?",
        (body.get("name", row["name"]), body.get("description", row["description"]), dataset_id),
    )
    return {"status": "updated"}


@router.delete("/evaluations/datasets/{dataset_id}")
def delete_dataset(dataset_id: str) -> dict[str, str]:
    store.execute("DELETE FROM eval_cases WHERE dataset_id = ?", (dataset_id,))
    store.execute("DELETE FROM eval_datasets WHERE id = ?", (dataset_id,))
    return {"status": "deleted"}


@router.get("/evaluations/datasets/{dataset_id}/cases")
def list_cases(dataset_id: str) -> dict[str, Any]:
    return {
        "cases": store.query(
            "SELECT * FROM eval_cases WHERE dataset_id = ? ORDER BY created_at ASC",
            (dataset_id,),
        )
    }


@router.post("/evaluations/datasets/{dataset_id}/cases")
def create_case(dataset_id: str, body: dict = Body(...)) -> dict[str, str]:
    text = (body.get("input") or "").strip()
    if not text:
        raise HTTPException(400, "input is required")
    case_id = store.new_id("case")
    store.execute(
        "INSERT INTO eval_cases(id, dataset_id, input, expected, grader, created_at)"
        " VALUES(?,?,?,?,?,?)",
        (
            case_id,
            dataset_id,
            text,
            body.get("expected") or "",
            body.get("grader") or "contains",
            store.now(),
        ),
    )
    return {"id": case_id}


@router.delete("/evaluations/cases/{case_id}")
def delete_case(case_id: str) -> dict[str, str]:
    store.execute("DELETE FROM eval_cases WHERE id = ?", (case_id,))
    return {"status": "deleted"}


@router.get("/evaluations/runs")
def list_runs(dataset_id: str | None = None) -> dict[str, Any]:
    if dataset_id:
        rows = store.query(
            "SELECT * FROM eval_runs WHERE dataset_id = ? ORDER BY started_at DESC",
            (dataset_id,),
        )
    else:
        rows = store.query("SELECT * FROM eval_runs ORDER BY started_at DESC LIMIT 100")
    return {"runs": rows}


@router.post("/evaluations/runs")
def create_run(body: dict = Body(...), user: str = Depends(_user)) -> dict[str, Any]:
    dataset_id = body.get("dataset_id")
    agent_id = body.get("agent_id")
    if not dataset_id or not agent_id:
        raise HTTPException(400, "dataset_id and agent_id are required")
    case_count = store.query_one(
        "SELECT COUNT(*) AS n FROM eval_cases WHERE dataset_id = ?", (dataset_id,)
    )
    run_id = store.new_id("run")
    store.execute(
        "INSERT INTO eval_runs(id, dataset_id, agent_id, agent_name, status, total,"
        " started_at, created_by) VALUES(?,?,?,?,?,?,?,?)",
        (
            run_id,
            dataset_id,
            agent_id,
            body.get("agent_name") or "",
            "running",
            int(case_count["n"]) if case_count else 0,
            store.now(),
            user,
        ),
    )
    return {"id": run_id, "total": int(case_count["n"]) if case_count else 0}


@router.post("/evaluations/runs/{run_id}/results")
def add_result(run_id: str, body: dict = Body(...)) -> dict[str, str]:
    store.execute(
        "INSERT INTO eval_results(id, run_id, case_id, input, expected, output,"
        " passed, score, detail, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (
            store.new_id("res"),
            run_id,
            body.get("case_id") or "",
            body.get("input") or "",
            body.get("expected") or "",
            body.get("output") or "",
            1 if body.get("passed") else 0,
            float(body.get("score") or 0),
            body.get("detail") or "",
            store.now(),
        ),
    )
    store.execute(
        "UPDATE eval_runs SET passed = (SELECT COUNT(*) FROM eval_results WHERE run_id = ?"
        " AND passed = 1), failed = (SELECT COUNT(*) FROM eval_results WHERE run_id = ?"
        " AND passed = 0) WHERE id = ?",
        (run_id, run_id, run_id),
    )
    return {"status": "ok"}


@router.patch("/evaluations/runs/{run_id}")
def finish_run(run_id: str, body: dict = Body(...)) -> dict[str, str]:
    store.execute(
        "UPDATE eval_runs SET status = ?, finished_at = ? WHERE id = ?",
        (body.get("status") or "completed", store.now(), run_id),
    )
    return {"status": "updated"}


@router.get("/evaluations/runs/{run_id}/results")
def list_results(run_id: str) -> dict[str, Any]:
    return {
        "results": store.query(
            "SELECT * FROM eval_results WHERE run_id = ? ORDER BY created_at ASC", (run_id,)
        )
    }


# ─── 后台评测执行 ──────────────────────────────────────────────────────────────
#
# 原先评测由前端逐条触发 chat 再回传结果，需要人工盯着。这里把「跑一条用例」
# 抽成后端能力，评测与进化都能在后台自动跑完整个数据集。

_running_eval_runs: set[str] = set()


def _grade(grader: str | None, output: str, expected: str) -> tuple[bool, str]:
    """与前端 applyGrader 保持一致的三类判分。"""
    output = output or ""
    expected = expected or ""
    kind = (grader or "contains").strip().lower()
    if kind == "exact":
        ok = output.strip() == expected.strip()
        return ok, "exact match" if ok else "expected an exact match"
    if kind == "regex":
        try:
            ok = re.search(expected, output) is not None
        except re.error as exc:
            return False, f"invalid regex: {exc}"
        return ok, "regex matched" if ok else "regex not matched"
    ok = expected.strip() == "" or expected in output
    return ok, "contains expected text" if ok else "missing expected text"


async def _get_agent(agent_id: str, user_id: str) -> dict[str, Any]:
    """读取智能体当前配置（官方接口没有单查，只能列出来再挑）。"""
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        resp = await client.get("/agent/", headers=_internal_headers(user_id))
    if resp.status_code >= 400:
        raise HTTPException(resp.status_code, f"读取智能体失败：{resp.text[:300]}")
    for item in resp.json().get("agents") or []:
        if item.get("id") == agent_id:
            return item
    raise HTTPException(404, "agent not found")


async def _patch_agent(agent_id: str, user_id: str, payload: dict[str, Any]) -> None:
    body = {key: value for key, value in payload.items() if value is not None}
    if not body:
        return
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        resp = await client.patch(
            f"/agent/{agent_id}", json=body, headers=_internal_headers(user_id)
        )
    if resp.status_code >= 400:
        raise HTTPException(resp.status_code, f"更新智能体失败：{resp.text[:300]}")


async def _fallback_model_config(user_id: str) -> dict[str, Any]:
    """智能体还没有会话时，用用户的第一份模型凭据兜底建会话。"""
    from .neo4j_router import _load_credentials

    creds = [c for c in await _load_credentials(user_id) if c.get("api_key")]
    if not creds:
        raise HTTPException(
            400, "还没有可用的模型凭据，请先在「设置 → 模型」里添加 API Key"
        )
    creds.sort(key=lambda c: 0 if c["type"] == "deepseek_credential" else 1)
    cred = creds[0]
    model = cred.get("default_model") or (cred["models"][0] if cred["models"] else "")
    model_class = ""
    try:
        from agentscope.credential import CredentialFactory

        cls = CredentialFactory.get_credential_class(cred["type"])
        for card in cls.list_models() if cls else []:
            if str(getattr(card, "name", "")) == model:
                model_class = str(getattr(card, "model_class", "") or "")
                break
    except Exception:  # noqa: BLE001
        pass
    return {
        "type": cred["type"],
        "credential_id": cred["credential_id"],
        "model": model,
        "model_class": model_class,
        "parameters": {},
    }


async def _create_eval_session(agent_id: str, user_id: str) -> str:
    """建一个评测会话；智能体没有历史会话时用凭据兜底。"""
    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        try:
            config = await _model_config_of(client, agent_id, headers)
        except HTTPException:
            config = await _fallback_model_config(user_id)
        created = await client.post(
            "/sessions/",
            json={"agent_id": agent_id, "chat_model_config": config},
            headers=headers,
        )
    if created.status_code >= 400:
        raise HTTPException(created.status_code, created.text)
    return created.json()["session_id"]


def _skill_dir_name(path: str) -> str:
    """从 SKILL.md 的 frontmatter 里取技能名，用于评测后卸载。"""
    try:
        with open(os.path.join(path, "SKILL.md"), encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return ""
    block = re.search(r"^---\s*$(.*?)^---\s*$", text, re.S | re.M)
    if not block:
        return ""
    name = re.search(r"^name:\s*(.+)$", block.group(1), re.M)
    return name.group(1).strip().strip("'\"") if name else ""


async def _install_workspace_skills(
    agent_id: str, user_id: str, skill_paths: list[str]
) -> list[tuple[str, str]]:
    """把技能目录装进 agent 的 workspace 分区。

    workspace 的技能在**创建会话时**被扫描进上下文，所以必须先装技能、
    再建用例会话。返回 (技能名, 句柄会话) 供评测结束后卸载。
    """
    if not skill_paths:
        return []
    headers = _internal_headers(user_id)
    control = await _create_eval_session(agent_id, user_id)
    installed: list[tuple[str, str]] = []
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=120) as client:
        for path in skill_paths:
            resp = await client.post(
                "/workspace/skill",
                params={"agent_id": agent_id, "session_id": control},
                json={"skill_path": path},
                headers=headers,
            )
            if resp.status_code >= 400:
                raise HTTPException(
                    resp.status_code, f"安装技能失败：{resp.text[:200]}"
                )
            name = _skill_dir_name(path)
            if name:
                installed.append((name, control))
    return installed


async def _remove_workspace_skills(
    agent_id: str, user_id: str, installed: list[tuple[str, str]]
) -> None:
    if not installed:
        return
    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        for name, session_id in installed:
            try:
                await client.delete(
                    f"/workspace/skill/{name}",
                    params={"agent_id": agent_id, "session_id": session_id},
                    headers=headers,
                )
            except httpx.HTTPError:
                pass


async def _run_agent_once(user_id: str, agent_id: str, text: str) -> str:
    """用独立会话跑一轮，返回最终回答。"""
    session_id = await _create_eval_session(agent_id, user_id)
    _cursor, baseline = await _start_run(agent_id, session_id, user_id, text)
    answer, _usage, _message_id = await _wait_for_reply(
        agent_id, session_id, user_id, baseline
    )
    return answer


async def _execute_eval_run(run_id: str, skill_paths: list[str] | None = None) -> None:
    """逐条执行评测集，写 eval_results 并维护 run 状态与计数。

    ``skill_paths`` 非空时，先把这些技能装进 agent 的 workspace，再逐条跑；
    跑完自动卸载，避免污染后续评测。
    """
    run = store.query_one("SELECT * FROM eval_runs WHERE id = ?", (run_id,))
    if not run:
        return
    if run_id in _running_eval_runs:
        return
    _running_eval_runs.add(run_id)
    installed: list[tuple[str, str]] = []
    try:
        if skill_paths:
            installed = await _install_workspace_skills(
                run["agent_id"], run.get("created_by") or "admin", skill_paths
            )
        cases = store.query(
            "SELECT * FROM eval_cases WHERE dataset_id = ? ORDER BY created_at ASC",
            (run["dataset_id"],),
        )
        user_id = run.get("created_by") or "admin"
        store.execute("DELETE FROM eval_results WHERE run_id = ?", (run_id,))
        store.execute(
            "UPDATE eval_runs SET status = 'running', total = ?, passed = 0, failed = 0,"
            " finished_at = NULL WHERE id = ?",
            (len(cases), run_id),
        )
        passed = failed = 0
        for case in cases:
            current = store.query_one("SELECT status FROM eval_runs WHERE id = ?", (run_id,))
            if current and current.get("status") == "cancelled":
                return
            output = ""
            ok = False
            detail = ""
            try:
                output = await asyncio.wait_for(
                    _run_agent_once(user_id, run["agent_id"], case["input"]),
                    timeout=180,
                )
                ok, detail = _grade(case.get("grader"), output, case.get("expected"))
            except asyncio.TimeoutError:
                detail = "run timed out"
            except Exception as exc:  # noqa: BLE001
                detail = f"run failed: {exc}"
            store.execute(
                "INSERT INTO eval_results(id, run_id, case_id, input, expected, output,"
                " passed, score, detail, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (
                    store.new_id("res"),
                    run_id,
                    case["id"],
                    case["input"],
                    case.get("expected") or "",
                    output,
                    1 if ok else 0,
                    1.0 if ok else 0.0,
                    detail,
                    store.now(),
                ),
            )
            if ok:
                passed += 1
            else:
                failed += 1
            store.execute(
                "UPDATE eval_runs SET passed = ?, failed = ? WHERE id = ?",
                (passed, failed, run_id),
            )
        store.execute(
            "UPDATE eval_runs SET status = 'completed', finished_at = ? WHERE id = ?",
            (store.now(), run_id),
        )
    finally:
        await _remove_workspace_skills(
            run["agent_id"], run.get("created_by") or "admin", installed
        )
        _running_eval_runs.discard(run_id)


@router.post("/evaluations/runs/{run_id}/execute")
async def execute_run(
    run_id: str, background: BackgroundTasks, user: str = Depends(_user)
) -> dict[str, Any]:
    """后台自动跑完整评测集。"""
    run = store.query_one("SELECT * FROM eval_runs WHERE id = ?", (run_id,))
    if not run:
        raise HTTPException(404, "run not found")
    _require_agent_access(run["agent_id"], user)
    if run_id in _running_eval_runs:
        raise HTTPException(409, "run is already running")
    background.add_task(_execute_eval_run, run_id)
    return {"status": "started", "run_id": run_id}


# ─── 智能体自我进化（L1：Prompt） ──────────────────────────────────────────────
#
# 反思失败样本 → 生成候选 Prompt → 基线/候选各跑一轮评测 → 用分数决定是否采纳。
# 候选版本带分数与状态，采纳（/versions/{id}/adopt）后才真正覆盖线上配置。

_EVOLVE_PROMPT = """你是提示词优化专家。下面是一个智能体的当前系统提示词，以及它最近的评测失败样例和用户负反馈。
请在不改变任务目标的前提下改写系统提示词，让智能体更稳定地满足期望。可以补充约束、输出格式、边界处理，但不要杜撰无关能力。
只输出 JSON：{"prompt": "改写后的完整系统提示词", "reason": "一句话说明改动"}
"""


def _parse_json_block(text: str) -> dict[str, Any]:
    """从模型回复里解析 JSON（容忍 ```json 代码块与前后说明）。"""
    text = (text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else {}
    except ValueError:
        match = re.search(r"\{.*\}", text, re.S)
        if not match:
            return {}
        try:
            data = json.loads(match.group(0))
            return data if isinstance(data, dict) else {}
        except ValueError:
            return {}


async def _call_llm(
    user_id: str,
    messages: list[dict[str, Any]],
    credential_id: str | None = None,
    model: str | None = None,
) -> str:
    """用用户自己的模型凭据做一次补全（进化反思用）。"""
    from .neo4j_router import _pick_chat_credential

    cred = await _pick_chat_credential(user_id, credential_id)
    base_url = cred["base_url"]
    if not base_url:
        raise HTTPException(400, "模型凭据缺少 base_url，无法调用")
    model_name = (model or "").strip() or cred.get("default_model") or (
        cred["models"][0] if cred["models"] else "deepseek-chat"
    )
    payload = {
        "model": model_name,
        "messages": messages,
        "temperature": 0.2,
        "stream": False,
    }
    try:
        async with httpx.AsyncClient(timeout=180) as http:
            resp = await http.post(
                base_url.rstrip("/") + "/chat/completions",
                headers={
                    "Authorization": f"Bearer {cred['api_key']}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"调用模型失败：{exc}") from exc
    if resp.status_code >= 400:
        raise HTTPException(502, f"模型返回 {resp.status_code}：{resp.text[:300]}")
    return (
        ((resp.json().get("choices") or [{}])[0].get("message") or {}).get("content")
        or ""
    ).strip()


def _create_eval_run_row(
    dataset_id: str, agent_id: str, agent_name: str, user_id: str
) -> str:
    count = store.query_one(
        "SELECT COUNT(*) AS n FROM eval_cases WHERE dataset_id = ?", (dataset_id,)
    )
    run_id = store.new_id("run")
    store.execute(
        "INSERT INTO eval_runs(id, dataset_id, agent_id, agent_name, status, total,"
        " started_at, created_by) VALUES(?,?,?,?,?,?,?,?)",
        (
            run_id,
            dataset_id,
            agent_id,
            agent_name,
            "queued",
            int(count["n"]) if count else 0,
            store.now(),
            user_id,
        ),
    )
    return run_id


def _run_pass_rate(run_id: str) -> float:
    row = store.query_one(
        "SELECT COUNT(*) AS total, COALESCE(SUM(passed), 0) AS passed"
        " FROM eval_results WHERE run_id = ?",
        (run_id,),
    )
    total = int(row["total"]) if row else 0
    passed = int(row["passed"]) if row else 0
    return round(passed / total, 4) if total else 0.0


async def _evolve_evaluate(
    version_id: str,
    agent_id: str,
    user_id: str,
    baseline_run_id: str,
    candidate_run_id: str,
    candidate_config: dict[str, Any],
    original_prompt: str,
) -> None:
    """后台跑基线 / 候选两轮，把分数写回候选版本。"""
    try:
        await _execute_eval_run(baseline_run_id)
        base_rate = _run_pass_rate(baseline_run_id)
        await _patch_agent(
            agent_id, user_id, {"system_prompt": candidate_config.get("system_prompt") or ""}
        )
        try:
            await _execute_eval_run(candidate_run_id)
        finally:
            await _patch_agent(agent_id, user_id, {"system_prompt": original_prompt})
        rate = _run_pass_rate(candidate_run_id)
        store.execute(
            "UPDATE agent_versions SET base_score = ?, score = ?, pass_rate = ?,"
            " eval_run_id = ?, status = 'draft', updated_at = ? WHERE id = ?",
            (base_rate, rate, rate, candidate_run_id, store.now(), version_id),
        )
    except Exception as exc:  # noqa: BLE001
        store.execute(
            "UPDATE agent_versions SET status = 'failed', note = ?, updated_at = ?"
            " WHERE id = ?",
            (f"评测失败：{exc}", store.now(), version_id),
        )


@router.post("/agents/{agent_id}/evolve")
async def evolve_agent(
    agent_id: str,
    background: BackgroundTasks,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    """反思失败样本，生成候选 Prompt，并在后台跑基线/候选对比。"""
    dataset_id = str(body.get("dataset_id") or "").strip()
    if not dataset_id:
        raise HTTPException(400, "dataset_id is required")
    if not store.query_one("SELECT id FROM eval_datasets WHERE id = ?", (dataset_id,)):
        raise HTTPException(404, "dataset not found")
    count = store.query_one(
        "SELECT COUNT(*) AS n FROM eval_cases WHERE dataset_id = ?", (dataset_id,)
    )
    total = int(count["n"]) if count else 0
    if total == 0:
        raise HTTPException(400, "该评测集还没有用例")

    _require_agent_access(agent_id, user)
    agent = await _get_agent(agent_id, user)
    data = agent.get("data") or {}
    current_prompt = str(data.get("system_prompt") or "")
    agent_name = str(data.get("name") or "")
    current_config = {
        "name": agent_name,
        "system_prompt": current_prompt,
        "chat_config": data.get("chat_config") or {},
    }

    failures = store.query(
        "SELECT r.input, r.expected, r.output FROM eval_results r"
        " JOIN eval_runs e ON e.id = r.run_id"
        " WHERE e.agent_id = ? AND r.passed = 0"
        " ORDER BY r.created_at DESC LIMIT 10",
        (agent_id,),
    )
    dislikes = store.query(
        "SELECT comment FROM message_feedback WHERE agent_id = ? AND rating = 'down'"
        " AND comment <> '' ORDER BY created_at DESC LIMIT 10",
        (agent_id,),
    )
    if not failures and not dislikes:
        raise HTTPException(
            400, "还没有可供反思的失败样例或负反馈，先跑一次评测或积累点踩反馈"
        )

    parts = [_EVOLVE_PROMPT, "\n【当前系统提示词】\n" + (current_prompt or "（空）")]
    if failures:
        lines = []
        for index, item in enumerate(failures, 1):
            lines.append(
                f"{index}. 输入：{item['input']}\n   期望：{item['expected'] or '（无）'}"
                f"\n   实际：{(item['output'] or '')[:400]}"
            )
        parts.append("\n【评测失败样例】\n" + "\n".join(lines))
    if dislikes:
        parts.append(
            "\n【用户负反馈】\n"
            + "\n".join(f"- {row['comment']}" for row in dislikes)
        )

    content = await _call_llm(
        user,
        [{"role": "user", "content": "\n".join(parts)}],
        credential_id=body.get("credential_id"),
        model=body.get("model"),
    )
    parsed = _parse_json_block(content)
    new_prompt = str(parsed.get("prompt") or "").strip()
    if not new_prompt:
        raise HTTPException(502, "模型没有给出可用的提示词，请重试或更换模型")
    reason = str(parsed.get("reason") or "").strip()

    candidate_config = dict(current_config)
    candidate_config["system_prompt"] = new_prompt
    version_id = store.new_id("ver")
    now = store.now()
    store.execute(
        "INSERT INTO agent_versions(id, agent_id, label, config, note, created_at,"
        " created_by, system_prompt, kind, status, source, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            version_id,
            agent_id,
            f"进化候选 {now[:16].replace('T', ' ')}",
            json.dumps(candidate_config, ensure_ascii=False),
            reason,
            now,
            user,
            new_prompt,
            "candidate",
            "evaluating",
            "evolve",
            now,
        ),
    )

    baseline_run_id = _create_eval_run_row(dataset_id, agent_id, agent_name, user)
    candidate_run_id = _create_eval_run_row(dataset_id, agent_id, agent_name, user)
    background.add_task(
        _evolve_evaluate,
        version_id,
        agent_id,
        user,
        baseline_run_id,
        candidate_run_id,
        candidate_config,
        current_prompt,
    )
    return {
        "version_id": version_id,
        "system_prompt": new_prompt,
        "reason": reason,
        "baseline_run_id": baseline_run_id,
        "candidate_run_id": candidate_run_id,
        "total": total,
    }


# ─── 自定义 HTTP 工具 ──────────────────────────────────────────────────────────

_LOCAL_HOST_SUFFIXES = (".localhost", ".local", ".internal")
_PRIVATE_PORTS = {22, 23, 25, 465, 587, 3306, 5432, 5433, 6379, 9000, 9001}
_META_IPS = {"169.254.169.254", "fe80::ff:fe00:5"}


def _is_risk_ip(ip_str: str) -> bool:
    try:
        address = ipaddress.ip_address(ip_str)
    except ValueError:
        return True  # 非法 IP 一律拦截
    if str(address) in _META_IPS:
        return True
    return bool(
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_multicast
        or address.is_unspecified
    )


def _resolve_hostnames(host: str) -> list[str]:
    """DNS 解析：防 DNS 重绑定。解析后再检查每个 IP。"""
    try:
        infos = socket.getaddrinfo(host, None)
    except (socket.gaierror, socket.herror):
        return []
    ips: list[str] = []
    for info in infos:
        sockaddr = info[4]
        ips.append(sockaddr[0])
    return ips


def _tool_url_problem(url: str) -> str | None:
    """返回 URL 的风险说明；普通用户不允许指向本机/内网/云元数据（SSRF）。"""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return "url must start with http:// or https://"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return "url must include a host"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    if port in _PRIVATE_PORTS:
        return f"port {port} is blocked (services, databases, metadata)"

    is_ip = re.match(r"^\d+\.\d+\.\d+\.\d+$", host) or ":" in host
    if is_ip and _is_risk_ip(host):
        return "url must not target a private or local address"

    # 域名：DNS 解析后再检查每个 IP（防 DNS 重绑定）
    if not is_ip:
        if host == "localhost" or host.endswith(_LOCAL_HOST_SUFFIXES):
            return "url must not target a local address"
        for resolved in _resolve_hostnames(host):
            if _is_risk_ip(resolved):
                return "url must not resolve to a private or local address"
    return None


def _check_tool_url(url: str, user: str) -> None:
    """管理员可以使用内网工具；普通用户仅允许公网地址。"""
    if _is_privileged(user):
        return
    problem = _tool_url_problem(url)
    if problem:
        raise HTTPException(400, problem)


def _require_json_object(value: Any, field: str) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise HTTPException(400, f"{field} must be a JSON object")
    return value


def _sanitize_headers(raw: str | None) -> dict[str, Any]:
    """把 headers 里的 Authorization / 类似密钥字段替换成 ***。"""
    data = _load_json(raw, {})
    if not isinstance(data, dict):
        return {}
    sanitized: dict[str, Any] = {}
    for key, value in data.items():
        k = str(key).lower()
        if k in ("authorization", "x-api-key", "api-key", "secret", "token", "password"):
            sanitized[key] = "***"
        else:
            sanitized[key] = value
    return sanitized


@router.get("/tools")
def list_tools() -> dict[str, Any]:
    rows = store.query("SELECT * FROM tool_defs ORDER BY created_at DESC")
    for row in rows:
        row["headers"] = _sanitize_headers(row.get("headers"))
        row["input_schema"] = _load_json(row.get("input_schema"), {})
    return {"tools": rows}


@router.post("/tools")
def create_tool(
    body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, str]:
    name = (body.get("name") or "").strip()
    url = (body.get("url") or "").strip()
    if not name or not url:
        raise HTTPException(400, "name and url are required")
    _check_tool_url(url, user)
    headers = _require_json_object(body.get("headers"), "headers")
    schema = _require_json_object(body.get("input_schema"), "input_schema")
    tool_id = store.new_id("tool")
    store.execute(
        "INSERT INTO tool_defs(id, name, description, method, url, headers, input_schema,"
        " created_at) VALUES(?,?,?,?,?,?,?,?)",
        (
            tool_id,
            name,
            body.get("description") or "",
            (body.get("method") or "GET").upper(),
            url,
            json.dumps(headers, ensure_ascii=False),
            json.dumps(schema, ensure_ascii=False),
            store.now(),
        ),
    )
    return {"id": tool_id}


@router.put("/tools/{tool_id}")
def update_tool(
    tool_id: str, body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, str]:
    row = store.query_one("SELECT * FROM tool_defs WHERE id = ?", (tool_id,))
    if not row:
        raise HTTPException(404, "tool not found")
    name = (body.get("name") or row["name"]).strip()
    url = (body.get("url") or row["url"]).strip()
    if not name or not url:
        raise HTTPException(400, "name and url are required")
    _check_tool_url(url, user)
    headers = _require_json_object(
        body["headers"] if "headers" in body else _load_json(row["headers"], {}),
        "headers",
    )
    schema = _require_json_object(
        body["input_schema"]
        if "input_schema" in body
        else _load_json(row["input_schema"], {}),
        "input_schema",
    )
    store.execute(
        "UPDATE tool_defs SET name = ?, description = ?, method = ?, url = ?,"
        " headers = ?, input_schema = ? WHERE id = ?",
        (
            name,
            body.get("description") if "description" in body else row["description"],
            (body.get("method") or row["method"] or "GET").upper(),
            url,
            json.dumps(headers, ensure_ascii=False),
            json.dumps(schema, ensure_ascii=False),
            tool_id,
        ),
    )
    return {"id": tool_id}


@router.delete("/tools/{tool_id}")
def delete_tool(tool_id: str) -> dict[str, str]:
    store.execute("DELETE FROM tool_defs WHERE id = ?", (tool_id,))
    return {"status": "deleted"}


def _record_tool_call(tool_id: str, status: int, latency_ms: int) -> None:
    store.execute(
        "UPDATE tool_defs SET call_count = call_count + 1, last_called_at = ?,"
        " last_status = ?, latency_ms = ? WHERE id = ?",
        (store.now(), status, latency_ms, tool_id),
    )


@router.post("/tools/{tool_id}/test")
async def test_tool(
    tool_id: str, body: dict = Body(default={}), user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.query_one("SELECT * FROM tool_defs WHERE id = ?", (tool_id,))
    if not row:
        raise HTTPException(404, "tool not found")
    _check_tool_url(row["url"], user)
    method = (row.get("method") or "GET").upper()
    headers = _load_json(row.get("headers"), {})
    args = body.get("args") or {}
    started = time.time()
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            if method in ("GET", "DELETE"):
                response = await client.request(method, row["url"], params=args, headers=headers)
            else:
                response = await client.request(method, row["url"], json=args, headers=headers)
    except httpx.HTTPError as exc:
        _record_tool_call(tool_id, 0, int((time.time() - started) * 1000))
        raise HTTPException(502, f"request failed: {exc}") from exc
    elapsed_ms = int(response.elapsed.total_seconds() * 1000)
    _record_tool_call(tool_id, response.status_code, elapsed_ms)
    return {
        "status": response.status_code,
        "body": response.text[:4000],
        "elapsed_ms": elapsed_ms,
    }


# ─── 模板市场 ──────────────────────────────────────────────────────────────────


@router.get("/templates")
def list_templates() -> dict[str, Any]:
    rows = store.query("SELECT * FROM templates ORDER BY created_at DESC")
    for row in rows:
        row["payload"] = _load_json(row.get("payload"), {})
    return {"templates": rows}


def _validate_payload_graph(payload: Any) -> None:
    """payload 含 graph 时做编排图校验，非法则 400。"""
    if not isinstance(payload, dict):
        return
    graph_data = payload.get("graph")
    if not graph_data:
        return
    graph = orch.OrchestrationGraph.from_dict(graph_data)
    errors = orch.validate_graph(graph)
    if errors:
        raise HTTPException(400, "; ".join(errors))


@router.post("/templates")
def create_template(body: dict = Body(...)) -> dict[str, str]:
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "name is required")
    _validate_payload_graph(body.get("payload"))
    template_id = store.new_id("tpl")
    store.execute(
        "INSERT INTO templates(id, name, kind, description, payload, created_at)"
        " VALUES(?,?,?,?,?,?)",
        (
            template_id,
            name,
            body.get("kind") or "agent",
            body.get("description") or "",
            json.dumps(body.get("payload") or {}, ensure_ascii=False),
            store.now(),
        ),
    )
    return {"id": template_id}


@router.put("/templates/{template_id}")
def update_template(template_id: str, body: dict = Body(...)) -> dict[str, str]:
    """更新模板（团队编排的编辑能力）。kind 不可改，payload 支持部分覆盖。"""
    row = store.query_one("SELECT * FROM templates WHERE id = ?", (template_id,))
    if not row:
        raise HTTPException(404, "template not found")
    name = str(body.get("name") or row.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "name is required")
    payload = body.get("payload")
    if not isinstance(payload, dict):
        payload = _load_json(row.get("payload"), {})
    _validate_payload_graph(payload)
    store.execute(
        "UPDATE templates SET name = ?, description = ?, payload = ? WHERE id = ?",
        (
            name,
            body.get("description", row.get("description") or ""),
            json.dumps(payload, ensure_ascii=False),
            template_id,
        ),
    )
    return {"id": template_id}


@router.delete("/templates/{template_id}")
def delete_template(template_id: str) -> dict[str, str]:
    store.execute("DELETE FROM templates WHERE id = ?", (template_id,))
    return {"status": "deleted"}


# ─── 可视化来源管理（MCP / 技能中心的聚合来源） ───────────────────────────────
#
# 管理员在这里配置远程清单地址，CustomMCPHub / CustomSkillHub 每次调用时
# 读库并逐个拉取清单，把结果聚合进对应中心的来源列表。所有接口仅管理员可用。

_SOURCE_KINDS = {"mcp", "skill"}
_SOURCE_NAME_RE = re.compile(r"^[a-z0-9_-]{1,64}$")


def _check_source_url(url: str, user: str) -> None:
    """来源地址必须是合法的 http(s)；管理员可指向内网。"""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not (parsed.hostname or "").strip():
        raise HTTPException(400, "url must be a valid http:// or https:// URL")
    _check_tool_url(url, user)


def _source_headers(value: Any) -> dict[str, str]:
    """校验 headers 必须是「字符串 → 字符串」的对象。"""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise HTTPException(400, "headers must be a JSON object")
    headers: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or not isinstance(item, str):
            raise HTTPException(400, "headers keys and values must be strings")
        headers[key] = item
    return headers


def _source_out(row: dict[str, Any]) -> dict[str, Any]:
    headers = _load_json(row.get("headers"), {})
    return {
        "id": row["id"],
        "kind": row["kind"],
        "name": row["name"],
        "display_name": row["display_name"],
        "url": row["url"],
        "headers": headers if isinstance(headers, dict) else {},
        "enabled": bool(row.get("enabled")),
        "created_by": row.get("created_by") or "",
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _valid_source_kind(kind: Any) -> str:
    value = str(kind or "").strip()
    if value not in _SOURCE_KINDS:
        raise HTTPException(400, "kind must be 'mcp' or 'skill'")
    return value


@router.get("/sources")
def list_sources(
    kind: str | None = None,
    authorization: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    """列出管理员配置的来源；``kind`` 可选，用于按中心过滤。"""
    _require_admin(authorization)
    if kind is None:
        rows = store.query("SELECT * FROM resource_sources ORDER BY kind, name")
    else:
        rows = store.query(
            "SELECT * FROM resource_sources WHERE kind = ? ORDER BY name",
            (_valid_source_kind(kind),),
        )
    return [_source_out(row) for row in rows]


@router.post("/sources", status_code=201)
def create_source(
    body: dict = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """新增一个来源。"""
    user = _require_admin(authorization)
    kind = _valid_source_kind(body.get("kind"))

    name = str(body.get("name") or "").strip()
    if not _SOURCE_NAME_RE.fullmatch(name):
        raise HTTPException(400, "name must match [a-z0-9_-]{1,64}")

    display_name = str(body.get("display_name") or "").strip()
    if not display_name:
        raise HTTPException(400, "display_name is required")

    url = str(body.get("url") or "").strip()
    _check_source_url(url, user)

    headers = _source_headers(body.get("headers"))
    enabled = body.get("enabled", True)
    if not isinstance(enabled, bool):
        raise HTTPException(400, "enabled must be a boolean")

    if store.query_one(
        "SELECT id FROM resource_sources WHERE kind = ? AND name = ?",
        (kind, name),
    ):
        raise HTTPException(409, "source name already exists for this kind")

    source_id = store.new_id("src")
    timestamp = store.now()
    try:
        store.execute(
            "INSERT INTO resource_sources(id, kind, name, display_name, url,"
            " headers, enabled, created_by, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                source_id,
                kind,
                name,
                display_name,
                url,
                json.dumps(headers, ensure_ascii=False),
                1 if enabled else 0,
                user,
                timestamp,
                timestamp,
            ),
        )
    except store.IntegrityError as exc:
        raise HTTPException(409, "source name already exists for this kind") from exc

    row = store.query_one(
        "SELECT * FROM resource_sources WHERE id = ?", (source_id,)
    )
    return _source_out(row)


@router.patch("/sources/{source_id}")
def update_source(
    source_id: str,
    body: dict = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """修改来源的展示名、地址、请求头或启用状态。"""
    user = _require_admin(authorization)
    row = store.query_one(
        "SELECT * FROM resource_sources WHERE id = ?", (source_id,)
    )
    if not row:
        raise HTTPException(404, "source not found")

    display_name = row["display_name"]
    if "display_name" in body:
        display_name = str(body.get("display_name") or "").strip()
        if not display_name:
            raise HTTPException(400, "display_name is required")

    url = row["url"]
    if "url" in body:
        url = str(body.get("url") or "").strip()
        _check_source_url(url, user)

    headers = _load_json(row.get("headers"), {})
    if "headers" in body:
        headers = _source_headers(body.get("headers"))

    enabled = bool(row.get("enabled"))
    if "enabled" in body:
        enabled = body.get("enabled")
        if not isinstance(enabled, bool):
            raise HTTPException(400, "enabled must be a boolean")

    store.execute(
        "UPDATE resource_sources SET display_name = ?, url = ?, headers = ?,"
        " enabled = ?, updated_at = ? WHERE id = ?",
        (
            display_name,
            url,
            json.dumps(headers, ensure_ascii=False),
            1 if enabled else 0,
            store.now(),
            source_id,
        ),
    )
    updated = store.query_one(
        "SELECT * FROM resource_sources WHERE id = ?", (source_id,)
    )
    return _source_out(updated)


@router.delete("/sources/{source_id}", status_code=204)
def delete_source(
    source_id: str,
    authorization: str | None = Header(default=None),
) -> Response:
    """删除来源。"""
    _require_admin(authorization)
    if not store.query_one(
        "SELECT id FROM resource_sources WHERE id = ?", (source_id,)
    ):
        raise HTTPException(404, "source not found")
    store.execute("DELETE FROM resource_sources WHERE id = ?", (source_id,))
    return Response(status_code=204)


# ─── OpenAI 兼容入口 ───────────────────────────────────────────────────────────


def _authenticate(authorization: str | None) -> dict[str, Any]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "missing bearer token")
    secret = authorization.split(" ", 1)[1].strip()
    row = store.query_one(
        "SELECT * FROM api_keys WHERE key_hash = ? AND revoked = 0", (_hash_key(secret),)
    )
    if not row:
        raise HTTPException(401, "invalid api key")
    if row.get("expires_at") and row["expires_at"] < store.now():
        raise HTTPException(401, "api key expired")
    store.execute("UPDATE api_keys SET last_used_at = ? WHERE id = ?", (store.now(), row["id"]))
    return row


# ─── 限流：保护后端不被外部客户端打满 ─────────────────────────────────────────
#
# 固定窗口计数 + 并发上限，按 API Key 维度。计数放在 Redis 里，多进程
# （uvicorn --workers）部署时各进程共享同一份计数；Redis 不可用时自动退化
# 为进程内计数。阈值优先读 platform_settings（设置页可改），其次读环境变量：
#   OPENAI_RATE_LIMIT_PER_MIN（每分钟请求数，0 表示关闭）
#   OPENAI_MAX_CONCURRENCY（同一 Key 的并发运行数）


def _setting_value(key: str) -> str | None:
    row = store.query_one("SELECT value FROM platform_settings WHERE key = ?", (key,))
    return row["value"] if row else None


def _setting_int(key: str, env_name: str, default: int) -> int:
    """数据库里的设置优先，其次是环境变量，最后是内置默认值。"""
    raw = _setting_value(key)
    if raw is None:
        raw = os.getenv(env_name)
    try:
        return int(raw) if raw is not None else default
    except (TypeError, ValueError):
        return default


def _setting_set(key: str, value: str) -> None:
    store.execute(
        "INSERT INTO platform_settings(key, value, updated_at) VALUES(?,?,?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value,"
        " updated_at = excluded.updated_at",
        (key, value, store.now()),
    )


def _openai_limits() -> tuple[int, int]:
    per_minute = _setting_int("openai_rate_limit_per_min", "OPENAI_RATE_LIMIT_PER_MIN", 60)
    concurrency = _setting_int("openai_max_concurrency", "OPENAI_MAX_CONCURRENCY", 4)
    return max(0, per_minute), max(1, concurrency)


@router.get("/settings/rate-limit")
def get_rate_limit() -> dict[str, Any]:
    per_minute, concurrency = _openai_limits()
    return {"per_minute": per_minute, "max_concurrency": concurrency}


@router.put("/settings/rate-limit")
def save_rate_limit(body: dict = Body(...)) -> dict[str, Any]:
    try:
        per_minute = int(body.get("per_minute", 60))
        concurrency = int(body.get("max_concurrency", 4))
    except (TypeError, ValueError):
        raise HTTPException(400, "per_minute and max_concurrency must be integers")
    if per_minute < 0 or concurrency < 1:
        raise HTTPException(400, "per_minute >= 0 and max_concurrency >= 1")
    _setting_set("openai_rate_limit_per_min", str(per_minute))
    _setting_set("openai_max_concurrency", str(concurrency))
    return {"per_minute": per_minute, "max_concurrency": concurrency}


@router.get("/settings/auth")
def get_auth_settings(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """登录与鉴权配置（敏感值只回是否已设置）。"""
    _require_admin(authorization)
    return config.masked_view()


@router.put("/settings/auth")
def save_auth_settings(
    body: dict = Body(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """保存登录与鉴权配置，保存即生效（无需重启）。"""
    _require_admin(authorization)
    return config.save(body)


@router.post("/settings/auth/test")
def test_auth_settings(
    body: dict = Body(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """测试连接：OIDC 拉 discovery、LDAP 探测连接、JWT 拉 JWKS。"""
    _require_admin(authorization)
    provider = str((body or {}).get("provider") or "").strip()
    if provider not in config.FIELDS:
        raise HTTPException(400, "provider must be oidc, ldap or jwt")
    try:
        if provider == "oidc":
            issuer = config.get("oidc", "issuer").strip()
            if not issuer:
                return {"ok": False, "message": "issuer 未配置"}
            with httpx.Client(timeout=15) as client:
                doc = oidc.discovery(client)
            return {
                "ok": True,
                "message": f"discovery ok: {doc.get('issuer') or doc.get('authorization_endpoint')}",
            }
        if provider == "jwt":
            url = config.get("jwt", "jwks_url").strip()
            if not url:
                return {"ok": False, "message": "jwks_url / secret 均未配置"}
            with httpx.Client(timeout=15) as client:
                res = client.get(url)
            if res.status_code >= 400:
                return {"ok": False, "message": f"JWKS HTTP {res.status_code}"}
            keys = (res.json() or {}).get("keys")
            if not isinstance(keys, list) or not keys:
                return {"ok": False, "message": "JWKS 中没有公钥"}
            return {"ok": True, "message": f"JWKS ok: {len(keys)} key(s)"}
        # LDAP：探测 LDAP 服务器可达性（未配置返回 None）
        ok = ldap_auth.probe()
        if ok is None:
            return {"ok": False, "message": "LDAP 未配置或 ldap3 不可用"}
        return {"ok": True, "message": "LDAP 连接成功"}
    except Exception as exc:  # noqa: BLE001 - 测试接口需要把失败原因回给前端
        return {"ok": False, "message": str(exc)[:300]}


def _hit_rate_limit(key_id: str) -> None:
    per_minute, _ = _openai_limits()
    allowed, retry_after = ratelimit.hit_rate_limit(key_id, per_minute)
    if not allowed:
        raise HTTPException(
            429,
            "rate limit exceeded; retry in a minute",
            headers={"Retry-After": str(retry_after)},
        )


def _acquire_slot(key_id: str) -> None:
    _, concurrency = _openai_limits()
    if not ratelimit.acquire_concurrency(key_id, concurrency):
        raise HTTPException(
            429, "too many concurrent requests", headers={"Retry-After": "5"}
        )


def _release_slot(key_id: str) -> None:
    ratelimit.release_concurrency(key_id)


# ─── 多智能体协同：团队模板启动 ────────────────────────────────────────────────
#
# 框架（agentscope.app）在装配会话工具时会为非 worker 会话挂上 TeamCreate /
# AgentInvite / AgentCreate / TeamSay / TeamDelete，团队由 leader 在对话里自行创建。
# 这里负责把「团队模板」变成一次真实的团队会话：建会话 + 注入一段开机指令，
# 让 leader 立刻建队，并把成员名单与协作策略写进指令里。

_TEAM_STRATEGY_HINT = {
    "sequential": "成员按顺序接力：上一步的产出作为下一步的输入。",
    "parallel": "成员并行处理互不依赖的子任务，最后由你汇总。",
    "router": "先判断任务类型，只把任务交给最合适的那一个成员。",
}


@router.post("/teams/{template_id}/launch")
async def launch_team(template_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    """把团队模板启动成一次真实的团队会话，返回 leader 与新建的会话 id。"""
    row = store.query_one("SELECT * FROM templates WHERE id = ?", (template_id,))
    if not row or row.get("kind") != "team":
        raise HTTPException(404, "team template not found")
    payload = _load_json(row.get("payload"), {})
    if not isinstance(payload, dict):
        raise HTTPException(400, "team template has no usable payload")
    leader_id = str(payload.get("leader_agent_id") or "")
    if not leader_id:
        raise HTTPException(400, "team template has no leader")
    _require_agent_access(leader_id, user)

    member_ids = [str(m) for m in (payload.get("member_ids") or []) if m]
    strategy = str(payload.get("strategy") or "")

    # AgentInvite 的 target 形如「名称@agent_id 前 8 位」，这里按同一格式拼名单。
    names: dict[str, str] = {}
    headers = _internal_headers(user)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        listed = await client.get("/agent/", headers=headers)
        if listed.status_code < 400:
            for item in listed.json().get("agents") or []:
                data = item.get("data") or {}
                names[str(item.get("id"))] = str(data.get("name") or item.get("id"))

    lines = [f"- {names.get(mid, mid)}@{mid[:8]}" for mid in member_ids]
    member_block = "\n".join(lines) if lines else "- （没有预设成员，按任务需要创建）"
    strategy_hint = _TEAM_STRATEGY_HINT.get(strategy, "根据任务需要选择串行或并行。")

    bootstrap = (
        f"【团队协作模式已开启】\n"
        f"团队名称：{row.get('name') or '协作团队'}\n"
        f"团队目标：{row.get('description') or '与用户协作完成任务'}\n"
        f"预设成员：\n{member_block}\n"
        f"协作策略：{strategy_hint}\n\n"
        "请立刻完成第 1 步，不要向用户提问：\n"
        "1. 调用 TeamCreate，name 用团队名称，description 用团队目标；\n"
        "2. 只回复一句「团队已就绪，请下达任务」，然后等待用户的具体任务；\n"
        "3. 收到任务后，用 AgentInvite 把子任务分派给预设成员（target 从工具枚举里"
        "选名单中对应的「名称@handle」，prompt 写清子任务、约束和交付物）；"
        "若没有合适成员，用 AgentCreate 新建；\n"
        "4. 汇总成员结果后交给用户。"
    )

    session_id = await _create_eval_session(leader_id, user)
    await _start_run(leader_id, session_id, user, bootstrap)
    return {"leader_agent_id": leader_id, "session_id": session_id}


# ─── 自定义编排运行 ────────────────────────────────────────────────────────────

# 后台执行任务与取消标记：进程内单例，重启后未完成 run 由启动修复扫表置 failed。
_run_tasks: dict[str, asyncio.Task] = {}
_cancelled_runs: set[str] = set()


def _run_topo_order(graph_data: dict[str, Any]) -> list[str]:
    try:
        return [nid for layer in orch.topo_sort(orch.OrchestrationGraph.from_dict(graph_data)) for nid in layer]
    except orch.GraphError:
        return []


async def _execute_run(
    run_id: str, template_id: str, graph: orch.OrchestrationGraph, input_data: dict[str, Any], user: str
) -> None:
    """后台执行一次编排，边跑边落库。"""
    from agent_platform.orchestration_executors import build_env, build_executors

    executors = build_executors(user, run_id=run_id)

    def is_cancelled() -> bool:
        return run_id in _cancelled_runs

    def on_event(record: orch.NodeRunRecord) -> None:
        store.upsert_team_node_run(
            run_id,
            record.node_id,
            {
                "type": record.type,
                "label": record.label,
                "status": record.status,
                "input": json.dumps(record.input, ensure_ascii=False),
                "output": json.dumps(record.output, ensure_ascii=False),
                "error": record.error,
                "warning": record.warning,
                "agent_id": record.agent_id,
                "session_id": record.session_id,
                "usage": json.dumps(record.usage or {}, ensure_ascii=False),
                "started_at": record.started_at,
                "finished_at": record.finished_at,
            },
        )

    try:
        result = await orch.run_graph(
            graph,
            input_data,
            executors,
            env=build_env(),
            is_cancelled=is_cancelled,
            on_event=on_event,
        )
        status = "cancelled" if run_id in _cancelled_runs else result.status
        store.finish_team_run(run_id, status, result.output, result.error)
    except Exception as exc:  # noqa: BLE001 - 整图异常 → 运行 failed，不拖垮进程
        store.finish_team_run(run_id, "failed", "", str(exc)[:1000])
    finally:
        _run_tasks.pop(run_id, None)
        _cancelled_runs.discard(run_id)


def _check_agent_access_for_graph(graph: orch.OrchestrationGraph, user: str) -> None:
    for node in graph.nodes:
        if node.type == "agent":
            agent_id = str(node.config.get("agent_id") or "").strip()
            if agent_id:
                _require_agent_access(agent_id, user)


@router.post("/teams/{template_id}/run")
async def run_team(
    template_id: str, body: dict = Body(default=None), user: str = Depends(_user)
) -> dict[str, Any]:
    """触发一次编排运行，立即返回 run_id，实际执行在后台进行。"""
    row = store.query_one("SELECT * FROM templates WHERE id = ?", (template_id,))
    if not row or row.get("kind") != "team":
        raise HTTPException(404, "team template not found")
    payload = _load_json(row.get("payload"), {})
    graph_data = payload.get("graph") if isinstance(payload, dict) else None
    if not graph_data or str(payload.get("mode") or "") != "orchestration":
        raise HTTPException(400, "该模板不是编排模式（需要 payload.graph 且 mode=orchestration）")
    graph = orch.OrchestrationGraph.from_dict(graph_data)
    errors = orch.validate_graph(graph)
    if errors:
        raise HTTPException(400, "; ".join(errors))
    _check_agent_access_for_graph(graph, user)

    input_data = (body or {}).get("input") if isinstance(body, dict) else None
    if not isinstance(input_data, dict):
        input_data = {}
    run_id = store.new_id("run")
    store.create_team_run(
        run_id,
        template_id,
        user,
        json.dumps(graph.to_dict(), ensure_ascii=False),
        json.dumps(input_data, ensure_ascii=False),
    )
    store.init_team_node_runs(run_id, [(n.id, n.type, n.label or n.id) for n in graph.nodes])
    task = asyncio.create_task(_execute_run(run_id, template_id, graph, input_data, user))
    _run_tasks[run_id] = task
    return {"run_id": run_id}


@router.get("/runs/{run_id}")
def get_run(run_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    row = store.get_team_run(run_id)
    if not row:
        raise HTTPException(404, "run not found")
    graph = store.get_team_run_graph(run_id)
    order = _run_topo_order(graph)
    nodes = store.list_team_node_runs(run_id)
    node_map = {n["node_id"]: n for n in nodes}
    ordered = [node_map[nid] for nid in order if nid in node_map]
    seen = {n["node_id"] for n in ordered}
    ordered += [n for n in nodes if n["node_id"] not in seen]
    for node in ordered:
        node["input"] = _load_json(node.get("input"), node.get("input"))
        node["output"] = _load_json(node.get("output"), node.get("output"))
        node["usage"] = _load_json(node.get("usage"), {})
    row["input"] = _load_json(row.get("input"), {})
    row["output"] = _load_json(row.get("output"), row.get("output"))
    row["graph"] = graph
    return {"run": row, "nodes": ordered, "order": order}


@router.get("/teams/{template_id}/runs")
def list_team_runs(template_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    rows = store.list_team_runs(template_id)
    for row in rows:
        row["output"] = _load_json(row.get("output"), row.get("output"))
    return {"runs": rows}


@router.post("/runs/{run_id}/chat")
async def chat_run(
    run_id: str, body: dict = Body(default=None), user: str = Depends(_user)
) -> dict[str, Any]:
    """基于某次运行中智能体节点的会话继续对话（多轮）。"""
    row = store.get_team_run(run_id)
    if not row:
        raise HTTPException(404, "run not found")
    payload = body or {}
    message = str(payload.get("message") or "").strip()
    if not message:
        raise HTTPException(400, "message 不能为空")

    nodes = store.list_team_node_runs(run_id)
    wanted = str(payload.get("node_id") or "").strip()
    candidates = [
        node
        for node in nodes
        if node.get("type") == "agent"
        and node.get("agent_id")
        and node.get("session_id")
    ]
    if wanted:
        candidates = [node for node in candidates if node.get("node_id") == wanted]
    if not candidates:
        raise HTTPException(400, "该运行没有可续聊的智能体节点")
    node = candidates[-1]
    agent_id = str(node["agent_id"])
    session_id = str(node["session_id"])
    _require_agent_access(agent_id, user)

    _cursor, baseline = await _start_run(agent_id, session_id, user, message)
    answer, usage, message_id = await _wait_for_reply(agent_id, session_id, user, baseline)
    try:
        _record_usage(
            user_id=user,
            agent_id=agent_id,
            session_id=session_id,
            conversation_id=run_id,
            model="",
            usage=usage or {},
            message_id=message_id,
            source="orchestration-chat",
        )
    except Exception:  # noqa: BLE001 - 记账失败不影响对话
        pass
    return {
        "reply": answer,
        "node_id": node["node_id"],
        "agent_id": agent_id,
        "session_id": session_id,
        "usage": usage or {},
    }


@router.post("/runs/{run_id}/rerun")
async def rerun_run(
    run_id: str, body: dict = Body(default=None), user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.get_team_run(run_id)
    if not row:
        raise HTTPException(404, "run not found")
    graph = orch.OrchestrationGraph.from_dict(store.get_team_run_graph(run_id))
    if not graph.nodes:
        raise HTTPException(400, "run 没有可重跑的图")
    errors = orch.validate_graph(graph)
    if errors:
        raise HTTPException(400, "; ".join(errors))
    _check_agent_access_for_graph(graph, user)

    override = (body or {}).get("input") if isinstance(body, dict) else None
    input_data = override if isinstance(override, dict) else _load_json(row.get("input"), {})
    new_id = store.new_id("run")
    store.create_team_run(
        new_id,
        row["template_id"],
        user,
        json.dumps(graph.to_dict(), ensure_ascii=False),
        json.dumps(input_data, ensure_ascii=False),
    )
    store.init_team_node_runs(new_id, [(n.id, n.type, n.label or n.id) for n in graph.nodes])
    task = asyncio.create_task(
        _execute_run(new_id, row["template_id"], graph, input_data, user)
    )
    _run_tasks[new_id] = task
    return {"run_id": new_id}


@router.post("/runs/{run_id}/cancel")
def cancel_run(run_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    row = store.get_team_run(run_id)
    if not row:
        raise HTTPException(404, "run not found")
    if row.get("status") in ("completed", "failed", "cancelled"):
        return {"status": row["status"], "cancelled": False}
    _cancelled_runs.add(run_id)
    return {"status": "cancelling", "cancelled": True}


# ─── OpenAI 兼容层 ─────────────────────────────────────────────────────────────
#
# 把「智能体」当成一个模型来用：任何 OpenAI SDK 客户端都能直接接。
# 相比最初实现，这里补了三件事：
#   1. ``stream: true`` 走 SSE 增量，首字延迟从「整轮跑完」降到一个 token；
#   2. ``conversation_id`` 复用同一个 session，多轮请求能带上历史；
#   3. 每次调用的 token 用量写入 ``usage_events``，用量页可按服务端数据统计。


def _internal_headers(user_id: str) -> dict[str, str]:
    """服务端内部调用框架接口同样要过鉴权，这里按用户签发一个令牌。"""
    return {"X-User-ID": user_id, "Authorization": f"Bearer {issue_token(user_id)}"}


async def _model_config_of(
    client: httpx.AsyncClient,
    agent_id: str,
    headers: dict[str, str],
) -> dict[str, Any]:
    """取该 agent 最近一次会话使用的模型配置（新会话必须带上它）。"""
    listed = await client.get("/sessions/", params={"agent_id": agent_id}, headers=headers)
    if listed.status_code < 400:
        for view in listed.json().get("sessions") or []:
            config = (view.get("session") or {}).get("config") or {}
            if config.get("chat_model_config"):
                return config["chat_model_config"]
    raise HTTPException(400, "agent has no model config; open it in the UI chat first")


async def _create_session(
    client: httpx.AsyncClient,
    agent_id: str,
    headers: dict[str, str],
) -> tuple[str, str]:
    """建一个会话，返回 ``(session_id, model)``。"""
    model_config = await _model_config_of(client, agent_id, headers)
    created = await client.post(
        "/sessions/",
        json={"agent_id": agent_id, "chat_model_config": model_config},
        headers=headers,
    )
    if created.status_code >= 400:
        raise HTTPException(created.status_code, created.text)
    return created.json()["session_id"], str(model_config.get("model") or "")


async def _resolve_session(
    agent_id: str,
    user_id: str,
    conversation_id: str | None,
    revision: str = "",
) -> tuple[str, str, str]:
    """按 ``conversation_id`` 复用会话，返回 ``(session_id, conversation_id, model)``。

    ``revision`` 非空时，会话必须晚于该时间才复用：技能绑定变更后旧会话
    里没有新技能，需要重建会话让它重新扫描 workspace。
    """
    conv_id = (conversation_id or "").strip()
    if conv_id:
        row = store.query_one(
            "SELECT * FROM conversations WHERE id = ? AND user_id = ? AND agent_id = ?",
            (conv_id, user_id, agent_id),
        )
        if row and (not revision or (row.get("created_at") or "") >= revision):
            store.execute(
                "UPDATE conversations SET last_used_at = ? WHERE id = ?",
                (store.now(), conv_id),
            )
            return row["session_id"], conv_id, row.get("model") or ""

    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        session_id, model = await _create_session(
            client, agent_id, _internal_headers(user_id)
        )

    conv_id = conv_id or store.new_id("conv")
    store.execute(
        "INSERT INTO conversations"
        "(id, user_id, agent_id, session_id, model, created_at, last_used_at)"
        " VALUES(?,?,?,?,?,?,?)"
        " ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id,"
        " model = excluded.model, last_used_at = excluded.last_used_at",
        (conv_id, user_id, agent_id, session_id, model, store.now(), store.now()),
    )
    return session_id, conv_id, model


async def _start_run(
    agent_id: str,
    session_id: str,
    user_id: str,
    text: str,
) -> tuple[str | None, set[str]]:
    """触发一轮运行，返回 ``(事件游标, 已完成 assistant 回复的 id 集合)``。

    游标用于 SSE 续传，避免重放触发之前的历史事件；id 集合用于在复用
    会话时区分「这次的新回复」和上一轮的旧回复。
    """
    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=60) as client:
        cursor: str | None = None
        baseline: set[str] = set()
        try:
            history = await client.get(
                f"/sessions/{session_id}/messages",
                params={"agent_id": agent_id, "limit": 200},
                headers=headers,
            )
            if history.status_code < 400:
                data = history.json()
                cursor = data.get("event_cursor")
                baseline = {
                    message["id"]
                    for message in data.get("messages") or []
                    if message.get("role") == "assistant"
                }
        except httpx.HTTPError:
            pass

        triggered = await client.post(
            "/chat/",
            json={
                "agent_id": agent_id,
                "session_id": session_id,
                "input": {
                    "name": "user",
                    "role": "user",
                    "content": [{"type": "text", "text": text}],
                },
            },
            headers=headers,
        )
        if triggered.status_code >= 400:
            raise HTTPException(triggered.status_code, triggered.text)
        return cursor, baseline


def _last_user_text(messages: list[Any]) -> str:
    """取最后一条 user 消息的纯文本。"""
    for message in reversed(messages or []):
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            return content.strip()
        return "\n".join(
            str(part.get("text") or "")
            for part in content or []
            if isinstance(part, dict)
        ).strip()
    return ""


def _record_usage(
    *,
    user_id: str,
    agent_id: str,
    session_id: str,
    conversation_id: str,
    model: str,
    usage: dict[str, int],
    message_id: str = "",
    source: str = "openai",
    latency_ms: int = 0,
    first_token_ms: int = 0,
    status: str = "ok",
    error: str = "",
) -> None:
    # 失败的调用可能没有 token 用量，但仍要落库，错误率才有数据。
    if status == "ok" and not (usage.get("input") or usage.get("output")):
        return
    try:
        store.execute(
            "INSERT INTO usage_events"
            "(id, user_id, agent_id, session_id, conversation_id, message_id,"
            " source, model, input_tokens, output_tokens, cache_read, cache_write,"
            " latency_ms, first_token_ms, status, error, created_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                store.new_id("use"),
                user_id,
                agent_id,
                session_id,
                conversation_id,
                message_id,
                source,
                model,
                int(usage.get("input") or 0),
                int(usage.get("output") or 0),
                int(usage.get("cache_read") or 0),
                int(usage.get("cache_write") or 0),
                max(0, int(latency_ms)),
                max(0, int(first_token_ms)),
                status,
                error[:500],
                store.now(),
            ),
        )
    except store.IntegrityError:
        # 同一条回复已经记过账（OpenAI 层与 /chat/ 监听器可能同时看到它）。
        pass


async def _wait_for_reply(
    agent_id: str,
    session_id: str,
    user_id: str,
    baseline: set[str],
) -> tuple[str, dict[str, int], str]:
    """轮询直到本次运行产出新的 assistant 回复。"""
    headers = _internal_headers(user_id)
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=600) as client:
        deadline = time.time() + 300
        while time.time() < deadline:
            await asyncio.sleep(1.0)
            response = await client.get(
                f"/sessions/{session_id}/messages",
                params={"agent_id": agent_id, "limit": 50},
                headers=headers,
            )
            if response.status_code >= 400:
                continue
            for message in reversed(response.json().get("messages") or []):
                if message.get("role") != "assistant":
                    continue
                if message.get("id") in baseline or not message.get("finished_at"):
                    continue
                answer = _blocks_to_text(message.get("content"))
                if not answer:
                    continue
                usage = message.get("usage") or {}
                return answer, {
                    "input": int(usage.get("input_tokens") or 0),
                    "output": int(usage.get("output_tokens") or 0),
                    "cache_read": int(usage.get("cache_input_tokens") or 0),
                    "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
                }, str(message.get("id") or "")
    raise HTTPException(504, "agent run timed out")


def _chunk(
    completion_id: str,
    created: int,
    model: str,
    delta: dict[str, Any],
    finish_reason: str | None = None,
    choices: bool = True,
) -> dict[str, Any]:
    """一个 OpenAI 流式分片。"""
    return {
        "id": completion_id,
        "object": "chat.completion.chunk",
        "created": created,
        "model": model,
        "choices": (
            [{"index": 0, "delta": delta, "finish_reason": finish_reason}]
            if choices
            else []
        ),
    }


# 上游 SSE 长时间无输出时产出的心跳哨兵。
_STREAM_IDLE = "\x00keep-alive\x00"


async def _aiter_lines_with_keepalive(
    response: httpx.Response, timeout: float = 15.0
) -> AsyncIterator[str]:
    """读取上游 SSE 行，空闲超过 ``timeout`` 秒时先产出心跳哨兵。

    直接在 ``aiter_lines`` 上套 ``wait_for`` 会把取消信号打进生成器、中断
    读取；这里改用一个持续读取的 pump 任务 + 队列，超时只影响消费端，
    上游连接始终连续。
    """
    queue: asyncio.Queue[Any] = asyncio.Queue()
    stop = object()

    async def pump() -> None:
        try:
            async for raw in response.aiter_lines():
                await queue.put(raw)
        except Exception as exc:  # noqa: BLE001
            await queue.put(exc)
        finally:
            await queue.put(stop)

    task = asyncio.create_task(pump())
    try:
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=timeout)
            except asyncio.TimeoutError:
                yield _STREAM_IDLE
                continue
            if item is stop:
                return
            if isinstance(item, Exception):
                raise item
            yield item
    finally:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass


async def _stream_chunks(
    *,
    agent_id: str,
    session_id: str,
    user_id: str,
    conversation_id: str,
    cursor: str | None,
    completion_id: str,
    created: int,
    include_usage: bool,
    model_name: str,
    key_id: str,
    started_at: float,
) -> AsyncIterator[str]:
    """把 AgentScope 的事件流翻译成 OpenAI 的 chat.completion.chunk。"""
    headers = _internal_headers(user_id)
    params: dict[str, Any] = {"agent_id": agent_id}
    if cursor:
        params["after"] = cursor

    usage = {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}
    reply_id: str | None = None
    started = False
    finish_reason = "stop"
    first_token_ms = 0
    error_text = ""

    def frame(payload: dict[str, Any]) -> str:
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"

    try:
        async with httpx.AsyncClient(
            base_url=INTERNAL_BASE,
            timeout=httpx.Timeout(600, connect=10),
        ) as client:
            async with client.stream(
                "GET",
                f"/sessions/{session_id}/stream",
                params=params,
                headers=headers,
            ) as response:
                if response.status_code >= 400:
                    error_text = f"stream failed: {response.status_code}"
                    yield frame(
                        {"error": {"message": error_text}}
                    )
                    return

                async for line in _aiter_lines_with_keepalive(response):
                    if line == _STREAM_IDLE:
                        # 上游安静超过 15s：发注释帧保活，客户端与代理都不会判死。
                        yield ": keep-alive\n\n"
                        continue
                    if not line:
                        continue
                    if line.startswith(":"):
                        # 上游心跳：透传成注释帧，避免中间代理判定连接空闲。
                        yield ": keep-alive\n\n"
                        continue
                    if not line.startswith("data: "):
                        continue
                    try:
                        event = json.loads(line[6:].strip())
                    except ValueError:
                        continue

                    event_type = event.get("type")
                    if event_type == "REPLY_START":
                        if event.get("role") != "assistant":
                            continue
                        reply_id = event.get("reply_id")
                        if not started:
                            started = True
                            yield frame(
                                _chunk(
                                    completion_id,
                                    created,
                                    agent_id,
                                    {"role": "assistant", "content": ""},
                                )
                            )
                    elif event_type == "MODEL_CALL_START":
                        model_name = str(event.get("model_name") or model_name)
                    elif event_type == "MODEL_CALL_END":
                        usage["input"] += int(event.get("input_tokens") or 0)
                        usage["output"] += int(event.get("output_tokens") or 0)
                        usage["cache_read"] += int(event.get("cache_input_tokens") or 0)
                        usage["cache_write"] += int(
                            event.get("cache_creation_input_tokens") or 0
                        )
                    elif event_type == "TEXT_BLOCK_DELTA":
                        if reply_id and event.get("reply_id") != reply_id:
                            continue
                        piece = event.get("delta") or ""
                        if piece:
                            if first_token_ms == 0:
                                first_token_ms = int(
                                    (time.monotonic() - started_at) * 1000
                                )
                            yield frame(
                                _chunk(
                                    completion_id,
                                    created,
                                    agent_id,
                                    {"content": piece},
                                )
                            )
                    elif event_type == "REPLY_END":
                        if reply_id and event.get("reply_id") != reply_id:
                            continue
                        if str(event.get("finished_reason") or "") in (
                            "exceed_max_iters",
                            "exceeded_max_iters",
                        ):
                            finish_reason = "length"
                        break
    except Exception as exc:  # noqa: BLE001
        error_text = str(exc)
        raise
    finally:
        # 中途断开也要把已经产生的用量记下来，否则这部分成本不可见。
        _record_usage(
            user_id=user_id,
            agent_id=agent_id,
            session_id=session_id,
            conversation_id=conversation_id,
            model=model_name,
            usage=usage,
            message_id=reply_id or "",
            latency_ms=int((time.monotonic() - started_at) * 1000),
            first_token_ms=first_token_ms,
            status="error" if error_text else "ok",
            error=error_text,
        )
        # 流结束/断开都释放并发槽，避免 Key 永久占满。
        _release_slot(key_id)

    yield frame(_chunk(completion_id, created, agent_id, {}, finish_reason=finish_reason))

    if include_usage:
        yield frame(
            {
                "id": completion_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": agent_id,
                "choices": [],
                "usage": {
                    "prompt_tokens": usage["input"],
                    "completion_tokens": usage["output"],
                    "total_tokens": usage["input"] + usage["output"],
                    "prompt_tokens_details": {"cached_tokens": usage["cache_read"]},
                },
            }
        )

    yield "data: [DONE]\n\n"


@openai_router.get("/v1/models")
async def openai_models(
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """把用户可见的智能体列成「模型」，方便第三方先发现再调用。"""
    key = _authenticate(authorization)
    user_id = str(key["user_id"])
    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=30) as client:
        resp = await client.get("/agent/", headers=_internal_headers(user_id))
    agents = resp.json().get("agents") if resp.status_code < 400 else []
    data: list[dict[str, Any]] = []
    for item in agents or []:
        agent_id = str(item.get("id") or "")
        if not agent_id or not can_access_agent(agent_id, user_id):
            continue
        info = item.get("data") or {}
        data.append(
            {
                "id": agent_id,
                "object": "model",
                "created": 0,
                "owned_by": item.get("user_id") or user_id,
                "name": info.get("name") or agent_id,
            }
        )
    return {"object": "list", "data": data}


@openai_router.get("/v1/skills")
def openai_skills(
    agent_id: str = "",
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """智能体绑定的技能目录（只读），供第三方发现能力边界。"""
    key = _authenticate(authorization)
    if not agent_id:
        raise HTTPException(400, "agent_id is required")
    _require_agent_access(agent_id, str(key["user_id"]))
    return {
        "object": "list",
        "data": [
            {
                "id": item["name"],
                "object": "skill",
                "name": item["display_name"] or item["name"],
                "description": item["description"] or "",
            }
            for item in agent_extensions.bound_skills(agent_id)
        ],
    }


@openai_router.post("/v1/chat/completions")
async def openai_chat_completions(
    request: Request,
    authorization: str | None = Header(default=None),
) -> Any:
    """OpenAI 兼容入口：把 agent 当成模型调用，支持流式与多轮。"""
    request_started = time.monotonic()
    key = _authenticate(authorization)
    key_id = str(key.get("id") or key.get("user_id") or "anonymous")
    _hit_rate_limit(key_id)
    payload = await request.json()
    agent_id = str(payload.get("model") or "").strip()
    if not agent_id:
        raise HTTPException(400, "model (agent id) is required")

    user_text = strip_memory_blocks(_last_user_text(payload.get("messages") or []))
    if not user_text:
        raise HTTPException(400, "a user message is required")

    user_id = key["user_id"]
    # 先过访问控制：不可见的智能体连会话都不创建。
    _require_agent_access(agent_id, user_id)
    # 预算用尽时直接拒绝，不再创建会话或调用模型。
    _enforce_budget(user_id, agent_id)
    # 行为参数按管理员定义的 schema 校验；业务字段走自由 input。
    parameters = agent_extensions.resolve_parameters(
        agent_id, payload.get("parameters")
    )
    input_data = agent_extensions.validate_input(payload.get("input"))
    conversation_id = payload.get("conversation_id") or (
        payload.get("metadata") or {}
    ).get("conversation_id")
    stream = bool(payload.get("stream"))
    include_usage = bool((payload.get("stream_options") or {}).get("include_usage"))

    _acquire_slot(key_id)
    try:
        _capture_memory_command(user_id, agent_id, user_text)
        skills = await agent_extensions.ensure_agent_skills(agent_id, user_id)
        revision = agent_extensions.skills_revision(agent_id)
        session_id, conversation_id, model_name = await _resolve_session(
            agent_id, user_id, conversation_id, revision=revision
        )
        agent_extensions.record_run_context(
            agent_id=agent_id,
            user_id=user_id,
            session_id=session_id,
            conversation_id=conversation_id,
            source="openai",
            parameters=parameters,
            input_data=input_data,
            skills=skills,
        )
        cursor, baseline = await _start_run(
            agent_id,
            session_id,
            user_id,
            agent_extensions.render_context(parameters, input_data)
            + _memory_prefix(user_id, agent_id)
            + user_text,
        )
    except Exception:
        _release_slot(key_id)
        raise

    completion_id = f"chatcmpl-{secrets.token_hex(8)}"
    created = int(time.time())

    if stream:
        return StreamingResponse(
            _stream_chunks(
                agent_id=agent_id,
                session_id=session_id,
                user_id=user_id,
                conversation_id=conversation_id,
                cursor=cursor,
                completion_id=completion_id,
                created=created,
                include_usage=include_usage,
                model_name=model_name,
                key_id=key_id,
                started_at=request_started,
            ),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    try:
        answer, usage, message_id = await _wait_for_reply(
            agent_id, session_id, user_id, baseline
        )
    except Exception as exc:  # noqa: BLE001
        _record_usage(
            user_id=user_id,
            agent_id=agent_id,
            session_id=session_id,
            conversation_id=conversation_id,
            model=model_name,
            usage={},
            latency_ms=int((time.monotonic() - request_started) * 1000),
            status="error",
            error=str(exc),
        )
        raise
    finally:
        _release_slot(key_id)
    _record_usage(
        user_id=user_id,
        agent_id=agent_id,
        session_id=session_id,
        conversation_id=conversation_id,
        model=model_name,
        usage=usage,
        message_id=message_id,
        latency_ms=int((time.monotonic() - request_started) * 1000),
    )
    return {
        "id": completion_id,
        "object": "chat.completion",
        "created": created,
        "model": agent_id,
        "conversation_id": conversation_id,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": answer},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": usage["input"],
            "completion_tokens": usage["output"],
            "total_tokens": usage["input"] + usage["output"],
        },
    }


def install_audit_middleware(app: Any) -> None:
    """把每一次写操作记进审计表；密钥相关路径不记，避免泄漏。"""

    @app.middleware("http")
    async def _audit(request: Request, call_next: Any) -> Any:
        response = await call_next(request)
        try:
            path = request.url.path
            # 敏感路径整段不记（含 Bearer 令牌、口令、API Key 创建/吊销）。
            if request.method in ("POST", "PATCH", "PUT", "DELETE") and not path.startswith(
                (
                    "/platform/audit",
                    "/platform/api-keys",
                    "/platform/auth/login",
                    "/platform/auth/register",
                    # 来源配置的 body 可能带 token 类 header，整段不记。
                    "/platform/sources",
                    "/v1/",
                )
            ):
                store.execute(
                    "INSERT INTO audit_log(id, user_id, method, path, status, created_at)"
                    " VALUES(?,?,?,?,?,?)",
                    (
                        store.new_id("aud"),
                        request.headers.get("X-User-ID", ""),
                        request.method,
                        path[:200],
                        response.status_code,
                        store.now(),
                    ),
                )
        except Exception:  # 审计失败不能影响主流程
            pass
        return response


# ─── 长期记忆注入（UI 聊天） ───────────────────────────────────────────────────
#
# UI 聊天走的是框架自带的 /chat/，没法在端点里改消息，所以在 ASGI 层重写请求体：
# 读出完整 body、把记忆前缀拼进第一个文本块，再把新的 http.request 消息交下游。
# 不用 BaseHTTPMiddleware 是因为它的 call_next 会忽略传入的 request（只复用
# 已缓存的 body），改了也不会生效。


class MemoryInjectingMiddleware:
    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if (
            scope["type"] != "http"
            or scope.get("method") != "POST"
            or scope.get("path", "").rstrip("/") != "/chat"
        ):
            await self.app(scope, receive, send)
            return

        chunks: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                await self.app(scope, receive, send)
                return
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)

        new_body = body
        try:
            payload = json.loads(body)
            header_map = {key: value for key, value in scope.get("headers") or []}
            user_id = header_map.get(b"x-user-id", b"default").decode() or "default"
            agent_id = str(payload.get("agent_id") or "")
            # 先清掉可能已存在的记忆块，保证重复注入不会层层嵌套。
            original_text = strip_memory_blocks(_first_text(payload))
            if original_text:
                # 收录用户这句里显式的「记住…」，再算本次注入的前缀。
                _capture_memory_command(user_id, agent_id, original_text)
            prefix = _memory_prefix(user_id, agent_id)
            if prefix and original_text:
                for block in (payload.get("input") or {}).get("content") or []:
                    if isinstance(block, dict) and block.get("type") == "text":
                        block["text"] = prefix + original_text
                        break
                new_body = json.dumps(payload, ensure_ascii=False).encode()
        except (ValueError, AttributeError):
            new_body = body

        if new_body is not body:
            headers = [
                (key, value)
                for key, value in scope.get("headers") or []
                if key.lower() != b"content-length"
            ]
            headers.append((b"content-length", str(len(new_body)).encode()))
            scope["headers"] = headers

        replayed = False

        async def replay() -> dict[str, Any]:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": new_body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


def install_memory_middleware(app: Any) -> None:
    app.add_middleware(MemoryInjectingMiddleware)


# ─── 智能体访问控制（框架路由入口） ────────────────────────────────────────────
#
# /v1 在端点里校验；UI 走的 /sessions 与 /chat 属于框架路由，只能在 ASGI
# 层拦。``/sessions`` 的 agent_id 在查询串里，``/chat`` 的 agent_id 在 JSON
# body 里，因此后者需要读完 body 再回放给下游。


async def _send_json(send: Any, status: int, payload: dict[str, Any]) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json; charset=utf-8"),
                (b"content-length", str(len(body)).encode()),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


class AgentAccessMiddleware:
    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        # CORS 预检不带 Authorization / X-User-ID，必须放行，否则非 all 的
        # 智能体连正常的跨域请求都发不出去。
        if scope["type"] != "http" or scope.get("method") == "OPTIONS":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        method = scope.get("method", "GET")
        header_map = {key.lower(): value for key, value in scope.get("headers") or []}
        user_id = header_map.get(b"x-user-id", b"").decode() or "default"

        if path.startswith("/sessions"):
            query = parse_qs(scope.get("query_string", b"").decode())
            agent_id = (query.get("agent_id") or [""])[0]
            if agent_id and not can_access_agent(agent_id, user_id):
                await _send_json(
                    send, 403, {"detail": "agent is not accessible to this user"}
                )
                return
            await self.app(scope, receive, send)
            return

        if method != "POST" or path.rstrip("/") != "/chat":
            await self.app(scope, receive, send)
            return

        chunks: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)

        agent_id = ""
        try:
            agent_id = str(json.loads(body).get("agent_id") or "")
        except (ValueError, AttributeError):
            pass
        if agent_id and not can_access_agent(agent_id, user_id):
            await _send_json(
                send, 403, {"detail": "agent is not accessible to this user"}
            )
            return

        replayed = False

        async def replay() -> dict[str, Any]:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


def install_agent_access_middleware(app: Any) -> None:
    app.add_middleware(AgentAccessMiddleware)


# ─── UI 聊天的用量记账 ─────────────────────────────────────────────────────────
#
# 官方 /chat/ 是「触发即返回、结果走 SSE」，触发点拿不到最终回复，所以
# 这里在请求完成后异步跟踪该会话，等 assistant 回复落盘再写 usage_events。
# 同一条回复若已被 OpenAI 兼容层记过账，由 (session_id, message_id) 唯一
# 索引兜底，不会重复。

_BACKGROUND_TASKS: set[asyncio.Task] = set()

# 后台任务的 Redis 队列名。多进程部署时由各进程的 worker 竞争消费。
_USAGE_QUEUE = "usage-watch"
_JOB_TTL = 300


def _spawn(coro: Any) -> None:
    task = asyncio.create_task(coro)
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)


_EXTRACT_PROMPT = (
    "你是记忆抽取器。阅读下面这轮对话，提取关于用户的、值得长期记住的事实或偏好"
    "（如身份、技术栈、沟通偏好、长期目标）。\n"
    "要求：\n"
    "1. 只输出 JSON 字符串数组，不要解释，不要代码块；没有可记的就输出 [];\n"
    "2. 每条一句话，使用与对话相同的语言；\n"
    "3. 不要包含一次性任务细节，不要编造。\n\n"
    "对话：\n{conversation}"
)


def _message_text(message: dict[str, Any]) -> str:
    parts = [
        str(block.get("text") or "")
        for block in message.get("content") or []
        if isinstance(block, dict) and block.get("type") == "text"
    ]
    text = "\n".join(parts).strip()
    # 去掉我们自己注入的记忆前缀（可能是嵌套的多层），避免把旧记忆再抽一遍。
    return strip_memory_blocks(text)


def _parse_facts(text: str) -> list[str]:
    cleaned = text.strip()
    if "```" in cleaned:
        parts = cleaned.split("```")
        if len(parts) >= 3:
            cleaned = parts[1]
    cleaned = cleaned.strip()
    if cleaned.lower().startswith("json"):
        cleaned = cleaned[4:].strip()
    try:
        data = json.loads(cleaned)
        if isinstance(data, list):
            return [
                str(item).strip()
                for item in data
                if str(item).strip() and "<long-term-memory>" not in str(item)
            ][:5]
    except ValueError:
        pass
    facts: list[str] = []
    for line in cleaned.splitlines():
        candidate = line.strip().lstrip("-*0123456789. ").strip()
        if (
            candidate
            and len(candidate) <= 120
            and "<long-term-memory>" not in candidate
            and "以下是关于当前用户的长期记忆" not in candidate
        ):
            facts.append(candidate)
    return facts[:5]


async def _extract_memories(
    agent_id: str,
    session_id: str,
    user_id: str,
    headers: dict[str, str],
    client: httpx.AsyncClient,
) -> None:
    """用会话自己的模型从最近一轮对话里抽取长期记忆（尽力而为）。"""
    if os.getenv("STUDIO_AUTO_MEMORY", "1").lower() not in ("1", "true", "yes"):
        return
    try:
        existing = store.query(
            "SELECT content FROM memories WHERE user_id = ? AND agent_id IN ('', ?)",
            (user_id, agent_id),
        )
        limit = _memory_limit()
        if len(existing) >= min(20, limit):
            return

        config: dict[str, Any] | None = None
        listed = await client.get(
            "/sessions/", params={"agent_id": agent_id}, headers=headers
        )
        if listed.status_code < 400:
            for view in listed.json().get("sessions") or []:
                session = view.get("session") or {}
                if session.get("id") == session_id:
                    config = (session.get("config") or {}).get("chat_model_config")
                    break
        if not config:
            return

        credentials = await client.get("/credential/", headers=headers)
        if credentials.status_code >= 400:
            return
        record = next(
            (
                item
                for item in credentials.json().get("credentials") or []
                if item.get("id") == config.get("credential_id")
            ),
            None,
        )
        credential = (record or {}).get("data") or {}
        api_key = credential.get("api_key")
        base_url = credential.get("base_url")
        if not api_key or not base_url:
            return

        history = await client.get(
            f"/sessions/{session_id}/messages",
            params={"agent_id": agent_id, "limit": 6},
            headers=headers,
        )
        if history.status_code >= 400:
            return
        lines: list[str] = []
        for message in history.json().get("messages") or []:
            role = message.get("role")
            if role not in ("user", "assistant"):
                continue
            text = _message_text(message)
            if text:
                speaker = "用户" if role == "user" else "助手"
                lines.append(f"{speaker}：{text[:800]}")
        if not lines:
            return

        async with httpx.AsyncClient(timeout=60) as model_client:
            response = await model_client.post(
                base_url.rstrip("/") + "/chat/completions",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": config.get("model"),
                    "messages": [
                        {
                            "role": "user",
                            "content": _EXTRACT_PROMPT.format(
                                conversation="\n".join(lines[-4:])
                            ),
                        }
                    ],
                    "temperature": 0,
                },
            )
        if response.status_code >= 400:
            return
        content = (
            ((response.json().get("choices") or [{}])[0].get("message") or {}).get(
                "content"
            )
            or ""
        )
        known = {str(row["content"]) for row in existing}
        for fact in _parse_facts(content):
            if len(known) >= limit:
                break
            if fact in known:
                continue
            store.execute(
                "INSERT INTO memories(id, user_id, agent_id, content, created_at)"
                " VALUES(?,?,?,?,?)",
                (store.new_id("mem"), user_id, agent_id, fact, store.now()),
            )
            known.add(fact)
    except (httpx.HTTPError, ValueError, TypeError):
        # 抽取是后台尽力而为的附加能力，失败不影响主流程。
        return


async def _watch_session_usage(
    agent_id: str, session_id: str, user_id: str, authorization: str = ""
) -> None:
    """轮询一个会话，直到这一轮回复落盘并记账。"""
    # OpenAI 兼容层的会话由它自己记账，这里跳过，避免同一次调用出现
    # 两条来源不同的记录。
    if store.query_one(
        "SELECT id FROM conversations WHERE session_id = ?", (session_id,)
    ):
        return

    headers = {"X-User-ID": user_id}
    if authorization:
        # 鉴权开启后，内部轮询同样要带令牌。
        headers["Authorization"] = authorization
    deadline = time.time() + 900
    model = ""

    async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=30) as client:
        # 会话用的模型，仅用于成本口径。
        try:
            listed = await client.get(
                "/sessions/", params={"agent_id": agent_id}, headers=headers
            )
            if listed.status_code < 400:
                for view in listed.json().get("sessions") or []:
                    session = view.get("session") or {}
                    if session.get("id") != session_id:
                        continue
                    config = session.get("config") or {}
                    model = str(
                        (config.get("chat_model_config") or {}).get("model") or ""
                    )
                    break
        except httpx.HTTPError:
            pass

        # 先抓一次基线：历史回复不计入本次运行。
        baseline: set[str] = set()
        try:
            history = await client.get(
                f"/sessions/{session_id}/messages",
                params={"agent_id": agent_id, "limit": 50},
                headers=headers,
            )
            if history.status_code < 400:
                baseline = {
                    str(message.get("id") or "")
                    for message in history.json().get("messages") or []
                    if message.get("role") == "assistant" and message.get("finished_at")
                }
        except httpx.HTTPError:
            pass

        seen: set[str] = set()
        while time.time() < deadline:
            await asyncio.sleep(2.0)
            try:
                response = await client.get(
                    f"/sessions/{session_id}/messages",
                    params={"agent_id": agent_id, "limit": 50},
                    headers=headers,
                )
            except httpx.HTTPError:
                continue
            if response.status_code >= 400:
                continue

            for message in response.json().get("messages") or []:
                if message.get("role") != "assistant" or not message.get("finished_at"):
                    continue
                message_id = str(message.get("id") or "")
                if not message_id or message_id in baseline or message_id in seen:
                    continue
                usage = message.get("usage") or {}
                if not (usage.get("input_tokens") or usage.get("output_tokens")):
                    continue
                seen.add(message_id)
                _record_usage(
                    user_id=user_id,
                    agent_id=agent_id,
                    session_id=session_id,
                    conversation_id="",
                    model=model,
                    usage={
                        "input": int(usage.get("input_tokens") or 0),
                        "output": int(usage.get("output_tokens") or 0),
                        "cache_read": int(usage.get("cache_input_tokens") or 0),
                        "cache_write": int(usage.get("cache_creation_input_tokens") or 0),
                    },
                    message_id=message_id,
                    source="chat",
                )

            if not seen:
                continue
            # 已有新回复：会话空闲即认为本轮结束。
            try:
                listed = await client.get(
                    "/sessions/", params={"agent_id": agent_id}, headers=headers
                )
                if listed.status_code >= 400:
                    continue
                status = next(
                    (
                        view.get("status")
                        for view in listed.json().get("sessions") or []
                        if (view.get("session") or {}).get("id") == session_id
                    ),
                    None,
                )
                if status in ("idle", None):
                    # 这一轮结束：顺手用会话模型提炼长期记忆。
                    await _extract_memories(
                        agent_id, session_id, user_id, headers, client
                    )
                    return
            except httpx.HTTPError:
                continue


def _enqueue_usage_watch(agent_id: str, session_id: str, user_id: str) -> None:
    """把「盯这个会话」的任务交给 Redis；不可用时退回本进程。"""
    payload = {
        "agent_id": agent_id,
        "session_id": session_id,
        "user_id": user_id,
        "created_at": int(time.time()),
    }
    if ratelimit.enqueue_job(_USAGE_QUEUE, payload):
        return
    _spawn(
        _watch_session_usage(
            agent_id, session_id, user_id, f"Bearer {issue_token(user_id)}"
        )
    )


def _start_usage_worker() -> None:
    """启动后台任务消费者。每个进程一个，任务在进程间竞争分配。"""
    async def _loop() -> None:
        while True:
            job = await asyncio.to_thread(ratelimit.pop_job, _USAGE_QUEUE)
            if not job:
                await asyncio.sleep(1.0)
                continue
            agent_id = str(job.get("agent_id") or "")
            session_id = str(job.get("session_id") or "")
            user_id = str(job.get("user_id") or "")
            created_at = int(job.get("created_at") or 0)
            if not (agent_id and session_id):
                continue
            # 服务重启后队列里可能残留很旧的会话，直接丢弃。
            if created_at and time.time() - created_at > _JOB_TTL:
                continue
            _spawn(
                _watch_session_usage(
                    agent_id, session_id, user_id, f"Bearer {issue_token(user_id)}"
                )
            )

    _spawn(_loop())


_worker_started = False


def _ensure_usage_worker() -> None:
    """首个请求进来时（事件循环已就绪）再拉起消费者。

    FastAPI 版本间没有稳定的 add_event_handler，因此用惰性启动代替
    startup 事件；``_spawn`` 要求当前有运行中的事件循环。
    """
    global _worker_started
    if _worker_started:
        return
    if ratelimit.available():
        _start_usage_worker()
        _worker_started = True


def install_usage_watcher(app: Any) -> None:
    """监听 POST /chat/，为 UI 聊天补上服务端用量记账。

    Starlette 会缓存中间件读过的请求体并回放给下游路由，因此这里读取
    body 不会影响 /chat/ 本身。
    """

    @app.middleware("http")
    async def _observe_chat(request: Request, call_next: Any) -> Any:
        _ensure_usage_worker()
        body = b""
        if request.method == "POST" and request.url.path.rstrip("/") == "/chat":
            try:
                body = await request.body()
            except Exception:
                body = b""
        response = await call_next(request)
        if body and response.status_code < 400:
            try:
                payload = json.loads(body)
                agent_id = str(payload.get("agent_id") or "")
                session_id = str(payload.get("session_id") or "")
                if agent_id and session_id:
                    _enqueue_usage_watch(
                        agent_id,
                        session_id,
                        request.headers.get("X-User-ID") or "default",
                    )
            except Exception:
                pass
        return response
