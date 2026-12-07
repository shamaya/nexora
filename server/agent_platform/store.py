# -*- coding: utf-8 -*-
"""平台元数据存储（PostgreSQL）。

AgentScope 的 storage 只负责 agent / session / message，像版本快照、
API Key、成员、价格、预算、评测这些「平台态」数据没有归属，因此单独
建一组表，避免侵入官方 schema。

连接串来自 ``DATABASE_URL``，默认值与仓库根目录 ``docker-compose.yml``
里的 PostgreSQL 服务一致。查询层保留 SQLite 风格的 ``?`` 占位符，统一在
进库前翻译成 ``%s``，这样路由层的几十条 SQL 不必逐个改写。
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# 本地文件（自定义 Skill 目录等）仍落盘，与数据库无关。
DATA_DIR = os.getenv("PLATFORM_DATA_DIR", os.path.join(BASE_DIR, "data"))
DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://studio:studio@127.0.0.1:15433/studio"
)
POOL_SIZE = int(os.getenv("DB_POOL_SIZE", "10"))

# 路由层捕获「唯一约束冲突」用；替代原先的 sqlite3.IntegrityError。
IntegrityError = psycopg.IntegrityError

_SCHEMA = """
-- 智能体配置版本：手工快照与「自我进化」候选共用一张表。
-- kind=snapshot 是用户手动保存的快照；kind=candidate 是进化产出的候选，
-- 带评测分数与状态，采纳后才覆盖线上配置。
CREATE TABLE IF NOT EXISTS agent_versions (
    id            TEXT PRIMARY KEY,
    agent_id      TEXT NOT NULL,
    label         TEXT NOT NULL,
    config        TEXT NOT NULL,
    note          TEXT DEFAULT '',
    created_at    TEXT NOT NULL,
    created_by    TEXT DEFAULT '',
    system_prompt TEXT DEFAULT '',
    kind          TEXT NOT NULL DEFAULT 'snapshot',
    status        TEXT NOT NULL DEFAULT 'draft',
    source        TEXT NOT NULL DEFAULT 'manual',
    base_score    REAL NOT NULL DEFAULT 0,
    score         REAL NOT NULL DEFAULT 0,
    pass_rate     REAL NOT NULL DEFAULT 0,
    eval_run_id   TEXT DEFAULT '',
    updated_at    TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_versions_agent ON agent_versions(agent_id, created_at DESC);

-- 技能版本：技能进化产出的候选，独立于 agent_versions。
-- markdown 是完整的 SKILL.md；resource_id 指向 custom_skills 里的落盘记录。
CREATE TABLE IF NOT EXISTS skill_versions (
    id          TEXT PRIMARY KEY,
    skill_name  TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    version     INTEGER NOT NULL DEFAULT 1,
    label       TEXT NOT NULL DEFAULT '',
    markdown    TEXT NOT NULL,
    resource_id TEXT DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'draft',
    base_score  REAL NOT NULL DEFAULT 0,
    score       REAL NOT NULL DEFAULT 0,
    eval_run_id TEXT DEFAULT '',
    note        TEXT DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_name
    ON skill_versions(user_id, skill_name, version DESC);

-- 组合进化实验：一次跑「基线 / 只改 Prompt / 只加技能 / 两者都上」四组对比。
CREATE TABLE IF NOT EXISTS evolve_experiments (
    id                 TEXT PRIMARY KEY,
    agent_id           TEXT NOT NULL,
    dataset_id         TEXT NOT NULL,
    user_id            TEXT NOT NULL,
    path               TEXT NOT NULL DEFAULT 'auto',
    status             TEXT NOT NULL DEFAULT 'running',
    attribution        TEXT DEFAULT '',
    prompt_version_id  TEXT DEFAULT '',
    skill_version_id   TEXT DEFAULT '',
    baseline_run_id    TEXT DEFAULT '',
    prompt_run_id      TEXT DEFAULT '',
    skill_run_id       TEXT DEFAULT '',
    combined_run_id    TEXT DEFAULT '',
    baseline_score     REAL NOT NULL DEFAULT 0,
    prompt_score       REAL NOT NULL DEFAULT 0,
    skill_score        REAL NOT NULL DEFAULT 0,
    combined_score     REAL NOT NULL DEFAULT 0,
    recommendation     TEXT DEFAULT '',
    note               TEXT DEFAULT '',
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experiments_agent
    ON evolve_experiments(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS members (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL UNIQUE,
    name        TEXT DEFAULT '',
    role        TEXT NOT NULL DEFAULT 'developer',
    created_at  TEXT NOT NULL
);

-- 智能体访问控制：visibility 为 all（所有人）/admins（仅管理员）/owner（仅创建者）。
-- 没有记录时一律视为 all，保持旧行为。
CREATE TABLE IF NOT EXISTS agent_access (
    agent_id   TEXT PRIMARY KEY,
    owner_id   TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'all',
    updated_at TEXT NOT NULL
);

-- 用户级自定义 MCP：配置完整保存在 config（MCPClient JSON），不依赖 Hub。
CREATE TABLE IF NOT EXISTS custom_mcps (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    name         TEXT NOT NULL,
    display_name TEXT DEFAULT '',
    description  TEXT DEFAULT '',
    config       TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE(user_id, name)
);

-- 用户级自定义 Skill：文本直接存 markdown；文件夹/ZIP 存到
-- data/custom-skills/<id>/，dir_path 记录该相对目录。
CREATE TABLE IF NOT EXISTS custom_skills (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    name         TEXT NOT NULL,
    display_name TEXT DEFAULT '',
    description  TEXT DEFAULT '',
    kind         TEXT NOT NULL DEFAULT 'text',
    markdown     TEXT DEFAULT '',
    file_count   INTEGER NOT NULL DEFAULT 0,
    dir_path     TEXT DEFAULT '',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE(user_id, name)
);

CREATE TABLE IF NOT EXISTS api_keys (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    prefix       TEXT NOT NULL,
    key_hash     TEXT NOT NULL UNIQUE,
    user_id      TEXT NOT NULL,
    expires_at   TEXT,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS model_prices (
    model                TEXT PRIMARY KEY,
    input_per_mtok       REAL NOT NULL DEFAULT 0,
    output_per_mtok      REAL NOT NULL DEFAULT 0,
    cache_read_per_mtok  REAL NOT NULL DEFAULT 0,
    cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
    id           TEXT PRIMARY KEY,
    scope        TEXT NOT NULL,
    target       TEXT NOT NULL,
    monthly_usd  REAL NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    UNIQUE(scope, target)
);

CREATE TABLE IF NOT EXISTS audit_log (
    id          TEXT PRIMARY KEY,
    user_id     TEXT DEFAULT '',
    method      TEXT NOT NULL,
    path        TEXT NOT NULL,
    status      INTEGER DEFAULT 0,
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);

CREATE TABLE IF NOT EXISTS eval_datasets (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_cases (
    id          TEXT PRIMARY KEY,
    dataset_id  TEXT NOT NULL,
    input       TEXT NOT NULL,
    expected    TEXT DEFAULT '',
    grader      TEXT NOT NULL DEFAULT 'contains',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cases_dataset ON eval_cases(dataset_id);

CREATE TABLE IF NOT EXISTS eval_runs (
    id          TEXT PRIMARY KEY,
    dataset_id  TEXT NOT NULL,
    agent_id    TEXT NOT NULL,
    agent_name  TEXT DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'running',
    total       INTEGER NOT NULL DEFAULT 0,
    passed      INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    created_by  TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS eval_results (
    id          TEXT PRIMARY KEY,
    run_id      TEXT NOT NULL,
    case_id     TEXT NOT NULL,
    input       TEXT DEFAULT '',
    expected    TEXT DEFAULT '',
    output      TEXT DEFAULT '',
    passed      INTEGER NOT NULL DEFAULT 0,
    score       REAL NOT NULL DEFAULT 0,
    detail      TEXT DEFAULT '',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_run ON eval_results(run_id);

CREATE TABLE IF NOT EXISTS tool_defs (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    description    TEXT DEFAULT '',
    method         TEXT NOT NULL DEFAULT 'GET',
    url            TEXT NOT NULL,
    headers        TEXT DEFAULT '{}',
    input_schema   TEXT DEFAULT '{}',
    call_count     INTEGER NOT NULL DEFAULT 0,
    last_called_at TEXT,
    last_status    INTEGER NOT NULL DEFAULT 0,
    latency_ms     INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL
);

-- 消息反馈：每个用户对每条消息最多一条评价（赞/踩 + 可选备注）。
CREATE TABLE IF NOT EXISTS message_feedback (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    agent_id   TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL,
    rating     TEXT NOT NULL,
    comment    TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON message_feedback(session_id);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON message_feedback(created_at DESC);

CREATE TABLE IF NOT EXISTS templates (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'agent',
    description TEXT DEFAULT '',
    payload     TEXT NOT NULL,
    created_at  TEXT NOT NULL
);

-- 自定义编排运行：一次 run 对应一张图的一次执行。
-- status: running / completed / failed / cancelled。
CREATE TABLE IF NOT EXISTS team_runs (
    id          TEXT PRIMARY KEY,
    template_id TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'running',
    input       TEXT DEFAULT '',
    output      TEXT DEFAULT '',
    error       TEXT DEFAULT '',
    graph       TEXT DEFAULT '',
    started_at  TEXT NOT NULL,
    finished_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_team_runs_template
    ON team_runs(template_id, started_at DESC);

-- 编排运行的逐节点记录：每个节点一行，含输入/输出/错误/耗时。
-- status: pending / running / completed / failed / skipped。
CREATE TABLE IF NOT EXISTS team_node_runs (
    id          TEXT PRIMARY KEY,
    run_id      TEXT NOT NULL,
    node_id     TEXT NOT NULL,
    type        TEXT DEFAULT '',
    label       TEXT DEFAULT '',
    agent_id    TEXT DEFAULT '',
    session_id  TEXT DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'pending',
    input       TEXT DEFAULT '',
    output      TEXT DEFAULT '',
    error       TEXT DEFAULT '',
    usage       TEXT DEFAULT '',
    warning     TEXT DEFAULT '',
    started_at  TEXT DEFAULT '',
    finished_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_node_runs_run ON team_node_runs(run_id);

-- OpenAI 兼容层的「对话」映射：同一个 conversation_id 复用同一个 session，
-- 这样多轮请求能带上历史，而不是每调一次就新建一个会话。
CREATE TABLE IF NOT EXISTS conversations (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    model        TEXT DEFAULT '',
    created_at   TEXT NOT NULL,
    last_used_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_lookup ON conversations(user_id, agent_id, last_used_at DESC);

-- 一次模型调用的 token 用量。由 OpenAI 兼容层在请求结束时写入，
-- 用量页可以据此按服务端数据统计，不必再逐会话拉消息。
CREATE TABLE IF NOT EXISTS usage_events (
    id              TEXT PRIMARY KEY,
    user_id         TEXT DEFAULT '',
    agent_id        TEXT NOT NULL,
    session_id      TEXT DEFAULT '',
    conversation_id TEXT DEFAULT '',
    message_id      TEXT DEFAULT '',
    source          TEXT NOT NULL DEFAULT 'openai',
    model           TEXT DEFAULT '',
    input_tokens    INTEGER NOT NULL DEFAULT 0,
    output_tokens   INTEGER NOT NULL DEFAULT 0,
    cache_read      INTEGER NOT NULL DEFAULT 0,
    cache_write     INTEGER NOT NULL DEFAULT 0,
    latency_ms      INTEGER NOT NULL DEFAULT 0,
    first_token_ms  INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'ok',
    error           TEXT DEFAULT '',
    created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_agent ON usage_events(agent_id, created_at DESC);

-- 登录用户：口令只存 PBKDF2 摘要。第一个注册的用户是管理员。
CREATE TABLE IF NOT EXISTS users (
    username      TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    pw_version    INTEGER NOT NULL DEFAULT 0,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
);

-- 外部身份绑定：一个本地用户可绑定多个外部身份（oidc / ldap / jwt）。
-- password_hash 为随机值的自动开通用户也靠这张表记住"我是谁"。
CREATE TABLE IF NOT EXISTS user_identities (
    provider     TEXT NOT NULL,
    provider_uid TEXT NOT NULL,
    username     TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    UNIQUE(provider, provider_uid)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_identity_provider_username
    ON user_identities(provider, username);

-- 平台级可调参数（目前用于 OpenAI 兼容层的限流阈值），键值对存储，
-- 修改后即时生效，不必改环境变量或重启进程。
CREATE TABLE IF NOT EXISTS platform_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 长期记忆：按（用户, 智能体）保存，agent_id 为空串表示对该用户所有智能体生效。
CREATE TABLE IF NOT EXISTS memories (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    agent_id   TEXT NOT NULL DEFAULT '',
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(user_id, agent_id);

-- MCP / 技能中心的自定义来源（可视化来源管理）。kind 为 mcp 或 skill，
-- 聚合 Hub 每次调用时读取启用中的来源并拉取其远程清单。
CREATE TABLE IF NOT EXISTS resource_sources (
    id           TEXT PRIMARY KEY,
    kind         TEXT NOT NULL,
    name         TEXT NOT NULL,
    display_name TEXT NOT NULL,
    url          TEXT NOT NULL,
    headers      TEXT NOT NULL DEFAULT '{}',
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_by   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS resource_sources_kind_name
    ON resource_sources(kind, name);

-- 智能体绑定的技能：由管理员在后台配置，第三方只能通过目录/卡片读取。
-- active=0 表示已解绑（等待下次运行时从 workspace 移除后物理删除）。
CREATE TABLE IF NOT EXISTS agent_skill_bindings (
    id           TEXT PRIMARY KEY,
    agent_id     TEXT NOT NULL,
    skill_name   TEXT NOT NULL,
    skill_path   TEXT NOT NULL DEFAULT '',
    display_name TEXT DEFAULT '',
    description  TEXT DEFAULT '',
    active       INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE(agent_id, skill_name)
);
CREATE INDEX IF NOT EXISTS idx_skill_bindings_agent
    ON agent_skill_bindings(agent_id, active);

-- 智能体的「行为参数」定义：数量少、由管理员维护 schema。
-- 业务字段不在这里，走请求里的自由 input 对象。
CREATE TABLE IF NOT EXISTS agent_parameters (
    id            TEXT PRIMARY KEY,
    agent_id      TEXT NOT NULL,
    name          TEXT NOT NULL,
    type          TEXT NOT NULL DEFAULT 'string',
    required      INTEGER NOT NULL DEFAULT 0,
    default_value TEXT DEFAULT '',
    description   TEXT DEFAULT '',
    enum_values   TEXT DEFAULT '[]',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    UNIQUE(agent_id, name)
);

-- 对外协议开关：A2A 是否启用、卡片展示名/描述、是否接受 input。
CREATE TABLE IF NOT EXISTS agent_a2a_settings (
    agent_id      TEXT PRIMARY KEY,
    enabled       INTEGER NOT NULL DEFAULT 0,
    name          TEXT DEFAULT '',
    description   TEXT DEFAULT '',
    input_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at    TEXT NOT NULL
);

-- 每次外部 run 的参数与技能快照，用于追溯「这轮用了什么」。
CREATE TABLE IF NOT EXISTS run_contexts (
    id              TEXT PRIMARY KEY,
    agent_id        TEXT NOT NULL,
    user_id         TEXT DEFAULT '',
    session_id      TEXT DEFAULT '',
    conversation_id TEXT DEFAULT '',
    source          TEXT NOT NULL DEFAULT 'openai',
    parameters      TEXT DEFAULT '{}',
    input           TEXT DEFAULT '',
    skills          TEXT DEFAULT '[]',
    created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_contexts_agent
    ON run_contexts(agent_id, created_at DESC);

-- A2A 任务：message/send 创建，tasks/get 查询，tasks/cancel 取消。
CREATE TABLE IF NOT EXISTS a2a_tasks (
    id         TEXT PRIMARY KEY,
    agent_id   TEXT NOT NULL,
    user_id    TEXT DEFAULT '',
    context_id TEXT DEFAULT '',
    status     TEXT NOT NULL DEFAULT 'submitted',
    input      TEXT DEFAULT '',
    output     TEXT DEFAULT '',
    error      TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_agent
    ON a2a_tasks(agent_id, created_at DESC);
"""


def now() -> str:
    """本地时间 ISO 字符串，足够前端排序与展示。"""
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


_pool: ConnectionPool | None = None
_pool_lock = threading.Lock()


def _get_pool() -> ConnectionPool:
    """惰性建池：import store 不触发任何数据库连接。"""
    global _pool
    if _pool is not None:
        return _pool
    with _pool_lock:
        if _pool is None:
            pool = ConnectionPool(
                os.getenv("DATABASE_URL", DATABASE_URL),
                min_size=1,
                max_size=POOL_SIZE,
                timeout=10,
                open=False,
                kwargs={"row_factory": dict_row},
            )
            pool.open()
            _pool = pool
    return _pool


def _sql(sql: str) -> str:
    """把调用方的 ``?`` 占位符翻译成 psycopg 的 ``%s``。"""
    return sql.replace("?", "%s")


def _params(params: tuple[Any, ...] | list[Any] | None) -> tuple[Any, ...] | None:
    # 空参数传 None，psycopg 才会按「无参数」走简单协议（DDL 可多语句）。
    return tuple(params) if params else None


def init_db() -> None:
    """建表 + 幂等补列，可重复执行。"""
    with _get_pool().connection() as conn:
        conn.execute(_SCHEMA)
        # 历史库的增量列：新库由 _SCHEMA 直接建好，老库在这里补齐。
        for table, column, ddl in (
            ("usage_events", "message_id", "TEXT DEFAULT ''"),
            ("usage_events", "latency_ms", "INTEGER NOT NULL DEFAULT 0"),
            ("usage_events", "first_token_ms", "INTEGER NOT NULL DEFAULT 0"),
            ("usage_events", "status", "TEXT NOT NULL DEFAULT 'ok'"),
            ("usage_events", "error", "TEXT DEFAULT ''"),
            ("tool_defs", "call_count", "INTEGER NOT NULL DEFAULT 0"),
            ("tool_defs", "last_called_at", "TEXT"),
            ("tool_defs", "last_status", "INTEGER NOT NULL DEFAULT 0"),
            ("tool_defs", "latency_ms", "INTEGER NOT NULL DEFAULT 0"),
            ("users", "is_admin", "INTEGER NOT NULL DEFAULT 0"),
            ("users", "pw_version", "INTEGER NOT NULL DEFAULT 0"),
            ("api_keys", "expires_at", "TEXT"),
            ("agent_versions", "system_prompt", "TEXT DEFAULT ''"),
            ("agent_versions", "kind", "TEXT NOT NULL DEFAULT 'snapshot'"),
            ("agent_versions", "status", "TEXT NOT NULL DEFAULT 'draft'"),
            ("agent_versions", "source", "TEXT NOT NULL DEFAULT 'manual'"),
            ("agent_versions", "base_score", "REAL NOT NULL DEFAULT 0"),
            ("agent_versions", "score", "REAL NOT NULL DEFAULT 0"),
            ("agent_versions", "pass_rate", "REAL NOT NULL DEFAULT 0"),
            ("agent_versions", "eval_run_id", "TEXT DEFAULT ''"),
            ("agent_versions", "updated_at", "TEXT DEFAULT ''"),
            ("team_runs", "graph", "TEXT DEFAULT ''"),
            ("team_node_runs", "type", "TEXT DEFAULT ''"),
            ("team_node_runs", "label", "TEXT DEFAULT ''"),
        ):
            conn.execute(
                f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {column} {ddl}"
            )
        # 同一条回复只记一次账（OpenAI 层与 /chat/ 监听器可能同时看到它）。
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_message"
            " ON usage_events(session_id, message_id) WHERE message_id <> ''"
        )


def query(sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    with _get_pool().connection() as conn:
        cursor = conn.execute(_sql(sql), _params(params))
        return [dict(row) for row in cursor.fetchall()]


def query_one(sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    rows = query(sql, params)
    return rows[0] if rows else None


def execute(sql: str, params: tuple[Any, ...] = ()) -> None:
    with _get_pool().connection() as conn:
        conn.execute(_sql(sql), _params(params))


# ─── 编排运行记录 ──────────────────────────────────────────────────────────────


def create_team_run(
    run_id: str,
    template_id: str,
    user_id: str,
    graph_json: str,
    input_json: str,
) -> None:
    execute(
        "INSERT INTO team_runs(id, template_id, user_id, status, input, graph, started_at)"
        " VALUES(?,?,?,'running',?,?,?)",
        (run_id, template_id, user_id, input_json, graph_json, now()),
    )


def init_team_node_runs(run_id: str, nodes: list[tuple[str, str, str]]) -> None:
    """批量写入 pending 节点记录，便于运行开始前就能查询到结构。"""
    for node_id, ntype, label in nodes:
        execute(
            "INSERT INTO team_node_runs(id, run_id, node_id, type, label, status)"
            " VALUES(?,?,?,?,?,'pending')",
            (new_id("tnr"), run_id, node_id, ntype, label),
        )


def upsert_team_node_run(run_id: str, node_id: str, fields: dict[str, Any]) -> None:
    """按 (run_id, node_id) 更新节点记录；不存在则插入。"""
    existing = query_one(
        "SELECT id FROM team_node_runs WHERE run_id = ? AND node_id = ?",
        (run_id, node_id),
    )
    if existing:
        assignments = ", ".join(f"{key} = ?" for key in fields)
        params = tuple(fields.values()) + (run_id, node_id)
        execute(f"UPDATE team_node_runs SET {assignments} WHERE run_id = ? AND node_id = ?", params)
        return
    columns = ["id", "run_id", "node_id"] + list(fields.keys())
    placeholders = ",".join("?" for _ in columns)
    params = (new_id("tnr"), run_id, node_id) + tuple(fields.values())
    execute(
        f"INSERT INTO team_node_runs({','.join(columns)}) VALUES({placeholders})",
        params,
    )


def finish_team_run(run_id: str, status: str, output: Any = "", error: str = "") -> None:
    import json as _json

    output_text = output if isinstance(output, str) else _json.dumps(output, ensure_ascii=False)
    execute(
        "UPDATE team_runs SET status = ?, output = ?, error = ?, finished_at = ? WHERE id = ?",
        (status, output_text, error, now(), run_id),
    )


def get_team_run(run_id: str) -> dict[str, Any] | None:
    return query_one("SELECT * FROM team_runs WHERE id = ?", (run_id,))


def get_team_run_graph(run_id: str) -> dict[str, Any]:
    row = query_one("SELECT graph FROM team_runs WHERE id = ?", (run_id,))
    if not row:
        return {}
    try:
        return json.loads(row.get("graph") or "{}")
    except (TypeError, ValueError):
        return {}


def list_team_node_runs(run_id: str) -> list[dict[str, Any]]:
    return query(
        "SELECT * FROM team_node_runs WHERE run_id = ? ORDER BY started_at, node_id",
        (run_id,),
    )


def list_team_runs(template_id: str) -> list[dict[str, Any]]:
    return query(
        "SELECT * FROM team_runs WHERE template_id = ? ORDER BY started_at DESC",
        (template_id,),
    )


# ─── 平台设置（键值）─────────────────────────────────────────────────────────


def get_setting(key: str) -> str | None:
    row = query_one("SELECT value FROM platform_settings WHERE key = ?", (key,))
    return str(row["value"]) if row else None


def set_setting(key: str, value: str) -> None:
    execute(
        "INSERT INTO platform_settings(key, value, updated_at) VALUES(?,?,?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value,"
        " updated_at = excluded.updated_at",
        (key, value, now()),
    )


def delete_setting(key: str) -> None:
    execute("DELETE FROM platform_settings WHERE key = ?", (key,))

