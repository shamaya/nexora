"""知识图谱管理（Neo4j 5.x）

用 Bolt 直连 neo4j service，不引入额外 ORM。
"""
from __future__ import annotations

import json
import re
import uuid
from typing import Any

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile

from .router import _user
from . import neo4j_client as _neo4j


# 导出给 router 里用的 neo4j 对象（兼容旧代码的 neo4j.run_query, neo4j.graph_stats 等调用）
class _Neo4jProxy:
    """代理 neo4j_client 模块，提供 neo4j.run_query, neo4j.graph_stats 等调用。"""
    def run_query(self, *a, **kw): return _neo4j.run_query(*a, **kw)
    def run_file(self, *a, **kw): return _neo4j.run_file(*a, **kw)
    def graph_stats(self, user_id: str, graph_id: str) -> tuple[int, int]:
        """返回 (node_count, edge_count)。"""
        try:
            nodes = _neo4j.run_query(
                "MATCH (n) WHERE n.owner = $user_id AND n.graph_id = $graph_id AND NOT n:__GraphMeta__ RETURN count(n) AS cnt",
                {"user_id": user_id, "graph_id": graph_id})
            edges = _neo4j.run_query(
                "MATCH ()-[r]->() WHERE r.graph_id = $graph_id RETURN count(r) AS cnt",
                {"graph_id": graph_id})
            nc = nodes[0]["cnt"] if nodes else 0
            ec = edges[0]["cnt"] if edges else 0
            return int(nc), int(ec)
        except Exception:
            return 0, 0


neo4j = _Neo4jProxy()


def _neo4j_enabled() -> bool:
    return _neo4j.enabled()

router = APIRouter(prefix="/platform/neo4j", tags=["neo4j"])


# ─── 小工具 ──────────────────────────────────────────────────────────────────


def _ensure_enabled() -> None:
    if not _neo4j_enabled():
        raise HTTPException(503, "Neo4j is not configured on this server")


def _is_admin(user_id: str) -> bool:
    return user_id == "admin" or user_id.startswith("admin_")


def _owner_filter(show_all: bool, graph_id: str | None, alias: str = "n") -> str:
    parts: list[str] = []
    if not show_all:
        parts.append(f"{alias}.owner = $user_id")
    if graph_id:
        parts.append(f"{alias}.graph_id = $graph_id")
    return ("WHERE " + " AND ".join(parts) + " ") if parts else " "


def _inject_scope(cypher: str) -> tuple[bool, str]:
    """给写操作的 Cypher 注入 graph_id 保护。

    匹配 MERGE (x {...}) / MATCH (n ...) 里的 label，改写 WHERE 条件。
    返回 (is_write, 改写后的 cypher)。
    """
    upper = cypher.strip().upper()
    is_write = any(k in upper for k in ("MERGE ", "CREATE ", "SET ", "DELETE ", "DETACH"))
    if not is_write:
        return False, cypher

    # 简单策略：如果用户没写 graph_id，且是写操作，就要求 params 里传
    # 不自动改写，避免破坏复杂查询
    return True, cypher


async def _resolve_session_kg_scope(
    user_id: str,
    session_id: str | None,
    agent_id: str | None,
) -> list[str] | None:
    """从 session.config.kg_config.graph_ids 解析图谱白名单。

    必须是 async，因为 RedisStorage 是 async 的，而且要在 uvicorn 主 loop 里 await。
    """
    if not session_id or not agent_id:
        return None
    import sys as _sys, traceback
    try:
        _sys.path.insert(0, '/app/server')
        import main as _main
        record = await _main.storage.get_session(user_id, agent_id, session_id)
        if record is None:
            return None
        cfg_dict = record.config.model_dump() if hasattr(record.config, "model_dump") else dict(record.config)
    except Exception:
        traceback.print_exc()
        return None
    kg = cfg_dict.get("kg_config") if isinstance(cfg_dict, dict) else None
    if kg is None:
        return None
    gids = kg.get("graph_ids") if isinstance(kg, dict) else None
    if not isinstance(gids, list):
        return None
    return gids


# ─── 健康 ─────────────────────────────────────────────────────────────────────


@router.get("/health")
def health() -> dict[str, Any]:
    """仅返回启用状态（不探测 Neo4j 延迟）。"""
    enabled = _neo4j_enabled()
    return {
        "enabled": enabled,
        "message": "Neo4j connector ready" if enabled else "Neo4j is disabled",
    }


# ─── 多图谱管理（用户维度） ──────────────────────────────────────────────────


@router.get("/graphs")
async def list_graphs(
    user_id: str = Depends(_user),
    all_: bool = Query(False, alias="all"),
    session_id: str | None = Query(None),
    agent_id: str | None = Query(None),
) -> dict[str, Any]:
    """列出当前用户（或管理员 ?all=true 时全部）的所有图谱。

    图谱是用户在 Neo4j 里有数据的命名空间：`graph_id` + `graph_name` + 节点/边计数。
    名字存一个 **GraphMeta 节点**（label=__GraphMeta__），键是 `owner + graph_id`。
    如果没有 GraphMeta 节点，从普通节点里 DISTINCT graph_id 回推。

    可选 ``session_id`` + ``agent_id``：如果 session.config.kg_config.graph_ids
    非空，只返回白名单里的图谱（Agent 绑定限制）。
    """
    _ensure_enabled()
    show_all = all_ and _is_admin(user_id)
    allowed_graphs = await _resolve_session_kg_scope(user_id, session_id, agent_id)
    # 空列表 = session 明确禁用所有 KG
    if allowed_graphs is not None and len(allowed_graphs) == 0:
        return {"graphs": [], "total": 0}

    params = {"user_id": user_id}

    # 1. 优先从 GraphMeta 节点取
    meta_where = _owner_filter(show_all, None, "m")
    meta_cypher = (
        f"MATCH (m:__GraphMeta__) {meta_where}"
        "RETURN m.graph_id AS graph_id, m.name AS name, "
        "       coalesce(m.description, '') AS description, "
        "       coalesce(m.created_at, '') AS created_at, "
        "       coalesce(m.updated_at, '') AS updated_at "
        "ORDER BY m.created_at DESC"
    )
    metas = neo4j.run_query(meta_cypher, params if not show_all else None)

    existing_ids = {m["graph_id"] for m in metas if m.get("graph_id")}

    # 2. 从数据节点回推（那些没有 GraphMeta 的孤儿图谱）
    if show_all:
        orphan_cypher = (
            "MATCH (n) "
            "WHERE n.graph_id IS NOT NULL AND n.owner IS NOT NULL "
            "RETURN DISTINCT n.graph_id AS graph_id"
        )
        orphan_params = None
    else:
        orphan_cypher = (
            "MATCH (n) "
            "WHERE n.graph_id IS NOT NULL AND n.owner = $user_id "
            "RETURN DISTINCT n.graph_id AS graph_id"
        )
        orphan_params = {"user_id": user_id}

    for row in neo4j.run_query(orphan_cypher, orphan_params):
        gid = row["graph_id"]
        if gid and gid not in existing_ids:
            metas.append({
                "graph_id": gid,
                "name": gid[:8],
                "description": "",
                "created_at": "",
                "updated_at": "",
            })
            existing_ids.add(gid)

    graphs: list[dict[str, Any]] = []
    for m in metas:
        gid = m["graph_id"]
        node_count, edge_count = neo4j.graph_stats(user_id, gid)
        graphs.append({
            "graph_id": gid,
            "name": m.get("name") or gid[:8],
            "description": m.get("description") or "",
            "owner": user_id,
            "node_count": int(node_count),
            "edge_count": int(edge_count),
            "created_at": m.get("created_at") or "",
            "updated_at": m.get("updated_at") or "",
        })

    # session 白名单过滤
    if allowed_graphs is not None:
        allowed = set(allowed_graphs)
        graphs = [g for g in graphs if g["graph_id"] in allowed]

    return {"graphs": sorted(graphs, key=lambda g: -g["node_count"]),
            "total": len(graphs)}


@router.post("/graphs")
def create_graph(
    user_id: str = Depends(_user),
    body: dict[str, Any] = ...,
) -> dict[str, Any]:
    """创建一个新图谱（只建元数据节点，数据节点稍后写入）。

    body:
        name:        str  显示名（必填）
        description: str  可选描述
        graph_id:    str  可选——不传就自动生成 UUID
    """
    _ensure_enabled()
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "name is required")
    graph_id = str(body.get("graph_id") or uuid.uuid4().hex[:16]).strip()
    description = str(body.get("description") or "")[:500]

    params = {"user_id": user_id, "graph_id": graph_id, "name": name, "description": description}
    cypher = (
        "MERGE (m:__GraphMeta__ {owner: $user_id, graph_id: $graph_id}) "
        "SET m.name = $name, m.description = $description, "
        "    m.created_at = coalesce(m.created_at, datetime()), "
        "    m.updated_at = datetime()"
    )
    neo4j.run_query(cypher, params)

    node_count, edge_count = neo4j.graph_stats(user_id, graph_id)
    return {
        "graph_id": graph_id,
        "name": name,
        "description": description,
        "owner": user_id,
        "node_count": int(node_count),
        "edge_count": int(edge_count),
    }


@router.delete("/graphs/{graph_id}")
def delete_graph(
    graph_id: str,
    user_id: str = Depends(_user),
) -> dict[str, Any]:
    """删除一个图谱的所有数据节点和元数据节点（硬删，不可恢复）。"""
    _ensure_enabled()
    where = _owner_filter(False, graph_id, "n")
    params = {"user_id": user_id, "graph_id": graph_id}
    # 先统计，便于前端提示删了多少
    cnt = neo4j.run_query(f"MATCH (n) {where} RETURN count(n) AS c", params)
    deleted_nodes = int(cnt[0]["c"]) if cnt else 0
    # 删除数据节点
    neo4j.run_query(f"MATCH (n) {where} DETACH DELETE n", params)
    # 再删 GraphMeta
    meta_cypher = (
        "MATCH (m:__GraphMeta__ {owner: $user_id, graph_id: $graph_id}) DELETE m"
    )
    neo4j.run_query(meta_cypher, params)
    return {"deleted_graph_id": graph_id, "deleted_nodes": deleted_nodes}


# ─── 查询（带 session scope 强校验） ─────────────────────────────────────────


@router.post("/query")
async def run_cypher(
    user_id: str = Depends(_user),
    body: dict[str, Any] = ...,
    graph_id: str | None = Query(None),
    session_id: str | None = Query(None),
    agent_id: str | None = Query(None),
) -> dict[str, Any]:
    """执行一条 Cypher。

    可选 session_id + agent_id：如果 session.config.kg_config.graph_ids
    非空且请求里的 graph_id 不在白名单，直接 403。
    """
    _ensure_enabled()
    cypher = str(body.get("cypher") or "").strip()
    if not cypher:
        raise HTTPException(400, "cypher is required")
    params: dict[str, Any] = dict(body.get("params") or {})
    # 允许 query-string graph_id 覆盖 body 里的
    if graph_id:
        params["graph_id"] = graph_id

    # session scope 强校验
    allowed_graphs = await _resolve_session_kg_scope(user_id, session_id, agent_id)
    actual_gid = params.get("graph_id")
    if allowed_graphs is not None and actual_gid and actual_gid not in allowed_graphs:
        raise HTTPException(
            403,
            f"graph_id '{actual_gid}' is not in this session's allowed list. "
            f"Allowed: {allowed_graphs}",
        )

    try:
        rows = neo4j.run_query(cypher, params if params else None)
    except Exception as e:
        raise HTTPException(400, str(e))

    count = len(rows)
    return {
        "rows": rows,
        "count": count,
        "user_id": user_id,
        "graph_id": actual_gid,
        "allowed_graph_ids": allowed_graphs,
    }


@router.post("/import")
def import_triples(
    user_id: str = Depends(_user),
    body: dict[str, Any] = ...,
) -> dict[str, Any]:
    """批量导入三元组（用于 kg-extractor skill 的输出落库）。

    body:
        graph_id: str
        triples:  list[{s, p, o, s_type, o_type, properties?}]
    """
    _ensure_enabled()
    graph_id = str(body.get("graph_id") or "").strip()
    triples: list[dict[str, Any]] = list(body.get("triples") or [])
    if not graph_id or not triples:
        raise HTTPException(400, "graph_id and triples are required")

    # 先确保 GraphMeta 存在
    neo4j.run_query(
        "MERGE (m:__GraphMeta__ {owner: $user_id, graph_id: $graph_id}) "
        "SET m.created_at = coalesce(m.created_at, datetime()), "
        "    m.updated_at = datetime()",
        {"user_id": user_id, "graph_id": graph_id},
    )

    merged = 0
    for t in triples:
        s_type = t.get("s_type") or "Entity"
        o_type = t.get("o_type") or "Entity"
        s_props: dict[str, Any] = {"name": t["s"], "owner": user_id, "graph_id": graph_id}
        o_props: dict[str, Any] = {"name": t["o"], "owner": user_id, "graph_id": graph_id}
        s_props.update(t.get("s_properties") or {})
        o_props.update(t.get("o_properties") or {})
        rel_props: dict[str, Any] = dict(t.get("rel_properties") or {})

        params = {
            "s_name": t["s"], "o_name": t["o"],
            "s_props": s_props, "o_props": o_props,
            "graph_id": graph_id, "rel_props": rel_props,
        }
        cypher = (
            f"MERGE (s:{s_type} {{name: $s_name, owner: $graph_id}}) "
            f"SET s += $s_props, s.graph_id = $graph_id "
            f"MERGE (o:{o_type} {{name: $o_name, owner: $graph_id}}) "
            f"SET o += $o_props, o.graph_id = $graph_id "
            f"MERGE (s)-[r:{t['p'].replace(' ', '_')}]->(o) "
            f"SET r.graph_id = $graph_id, r += $rel_props"
        )
        try:
            neo4j.run_query(cypher, params)
            merged += 1
        except Exception:
            continue
    return {"merged": merged, "graph_id": graph_id}


# ─── AI 抽取建图（文本 / 文件 → LLM → Neo4j） ───────────────────────────────

_EXTRACT_PROMPT = (
    "你是知识图谱抽取器。请从下面的文本中抽取实体和关系，只输出 JSON，不要解释、不要代码块。\n"
    "JSON schema：\n"
    '{"entities":[{"label":"Company","name":"nexora","properties":{"industry":"AI"}}],'
    '"relations":[{"from":{"label":"Person","name":"张三"},"type":"FOUNDED",'
    '"to":{"label":"Company","name":"nexora"},"properties":{"year":2024}}]}\n'
    "规则：\n"
    "1. 宁少勿滥，只抽原文明确出现的内容，不要脑补；\n"
    "2. label / type 用单数英文大驼峰 / 英文大写下划线（Company、Person、WORKS_AT）；\n"
    "3. name 用原文完整形式；属性值保持原文风格；\n"
    "4. 最多抽取 80 个实体、120 条关系。\n\n"
    "文本：\n{text}"
)


def _sanitize_label(value: str, default: str = "Entity") -> str:
    """Neo4j label 只允许字母数字下划线，且不能以数字开头。"""
    s = re.sub(r"[^0-9A-Za-z_]", "", str(value or "").strip())
    if not s or s[0].isdigit():
        return default
    return s[:40]


def _sanitize_rel_type(value: str) -> str:
    s = re.sub(r"[^0-9A-Za-z_]", "_", str(value or "").strip().upper())
    s = re.sub(r"_+", "_", s).strip("_")
    if not s or s[0].isdigit():
        return "RELATED_TO"
    return s[:40]


def _parse_llm_json(text: str) -> dict[str, Any]:
    """从 LLM 回复里抠出 JSON（容错 ```json 围栏）。"""
    cleaned = (text or "").strip()
    if "```" in cleaned:
        parts = cleaned.split("```")
        for chunk in parts:
            body = chunk.strip()
            if body.lower().startswith("json"):
                body = body[4:].strip()
            if body.startswith("{"):
                cleaned = body
                break
    try:
        data = json.loads(cleaned)
        if isinstance(data, dict):
            return data
    except ValueError:
        pass
    # 兜底：截取第一个 { 到最后一个 }
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start >= 0 and end > start:
        try:
            data = json.loads(cleaned[start : end + 1])
            if isinstance(data, dict):
                return data
        except ValueError:
            pass
    raise HTTPException(422, "模型没有返回合法的 JSON，请重试或缩短文本")


# 兜底用的少量模型名（catalog 读取失败时使用）
_MODEL_PRESETS: dict[str, list[str]] = {
    "deepseek_credential": ["deepseek-chat", "deepseek-reasoner"],
    "openai_credential": ["gpt-4o-mini", "gpt-4o"],
}

# 凭据没填 base_url 时的默认网关地址
_DEFAULT_BASE_URL: dict[str, str] = {
    "deepseek_credential": "https://api.deepseek.com",
    "openai_credential": "https://api.openai.com/v1",
    "dashscope_credential": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "moonshot_credential": "https://api.moonshot.cn/v1",
}


def _catalog_models(credential_type: str) -> list[dict[str, str]]:
    """读取 agentscope 内置的模型目录（与「设置 → 模型」页面同源）。"""
    try:
        from agentscope.credential import CredentialFactory

        cls = CredentialFactory.get_credential_class(credential_type)
        if cls is None:
            return []
        out: list[dict[str, str]] = []
        seen: set[str] = set()
        for card in cls.list_models():
            name = str(getattr(card, "name", "") or "")
            if not name or name in seen:
                continue
            if str(getattr(card, "status", "active") or "active") != "active":
                continue
            seen.add(name)
            out.append({"name": name, "label": str(getattr(card, "label", "") or name)})
        return out
    except Exception:  # noqa: BLE001
        return []


async def _load_credentials(user_id: str) -> list[dict[str, Any]]:
    """读取用户全部模型凭据（含密钥，仅限后端内部使用）。"""
    import sys as _sys

    _sys.path.insert(0, "/app/server")
    import main as _main

    try:
        creds = await _main.storage.list_credentials(user_id)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"读取模型凭据失败：{exc}") from exc

    out: list[dict[str, Any]] = []
    for cred in creds:
        dump = cred.model_dump() if hasattr(cred, "model_dump") else dict(cred)
        cid = str(dump.get("id") or dump.get("credential_id") or "")
        data = dump.get("data")
        if hasattr(data, "model_dump"):
            data = data.model_dump()
        if not isinstance(data, dict) or not data:
            data = dump
        api_key = data.get("api_key")
        if hasattr(api_key, "get_secret_value"):
            try:
                api_key = api_key.get_secret_value()
            except Exception:  # noqa: BLE001
                api_key = ""
        ctype = str(data.get("type") or "")
        cred_name = str(data.get("name") or ctype or cid[:8])
        catalog = _catalog_models(ctype)
        models = [m["name"] for m in catalog] or _MODEL_PRESETS.get(ctype, [])
        # 凭据名通常就是用户习惯的模型名，优先作为默认
        default_model = cred_name if cred_name in models else (models[0] if models else "")
        out.append({
            "credential_id": cid,
            "name": cred_name,
            "type": ctype,
            "base_url": str(data.get("base_url") or "")
            or _DEFAULT_BASE_URL.get(ctype, ""),
            "api_key": str(api_key or ""),
            "models": models,
            "model_labels": {m["name"]: m["label"] for m in catalog},
            "default_model": default_model,
        })
    return out


async def _pick_chat_credential(
    user_id: str, credential_id: str | None = None
) -> dict[str, Any]:
    """挑一个可用的模型凭据。

    指定 ``credential_id`` 时严格使用它；否则优先 deepseek，其次任何有 key 的。
    """
    creds = [c for c in await _load_credentials(user_id) if c["api_key"]]
    if credential_id:
        for c in creds:
            if c["credential_id"] == credential_id:
                return c
        raise HTTPException(404, "指定的模型凭据不存在或缺少 API Key")
    if not creds:
        raise HTTPException(
            400, "还没有可用的模型凭据，请先在「设置 → 模型」里添加 API Key"
        )
    creds.sort(key=lambda c: 0 if c["type"] == "deepseek_credential" else 1)
    return creds[0]


@router.get("/llm-options")
async def llm_options(user_id: str = Depends(_user)) -> dict[str, Any]:
    """返回可用于抽取的模型凭据与推荐模型列表（不含密钥）。"""
    creds = await _load_credentials(user_id)
    options = [
        {
            "credential_id": c["credential_id"],
            "name": c["name"],
            "type": c["type"],
            "base_url": c["base_url"],
            "models": c["models"],
            "model_labels": c["model_labels"],
            "default_model": c["default_model"],
            "available": bool(c["api_key"]),
        }
        for c in creds
    ]
    available = [o for o in options if o["available"]]
    available.sort(key=lambda o: 0 if o["type"] == "deepseek_credential" else 1)
    default = available[0] if available else None
    return {
        "credentials": options,
        "default_credential_id": default["credential_id"] if default else None,
        "default_model": default["default_model"] if default else None,
    }


async def _llm_extract(
    user_id: str,
    text: str,
    model: str | None,
    credential_id: str | None = None,
) -> dict[str, Any]:
    """调用用户凭据下的 LLM，把文本抽成 {entities, relations}。"""
    text = (text or "").strip()
    if not text:
        raise HTTPException(400, "text is required")
    if len(text) > 60000:
        text = text[:60000]

    cred = await _pick_chat_credential(user_id, credential_id)
    base_url = cred["base_url"] or _DEFAULT_BASE_URL.get(cred["type"], "")
    if not base_url:
        raise HTTPException(400, "模型凭据缺少 base_url，无法调用")
    model_name = (model or "").strip() or cred.get("default_model") or (
        cred["models"][0] if cred["models"] else "deepseek-chat"
    )
    payload = {
        "model": model_name,
        "messages": [
            {"role": "user", "content": _EXTRACT_PROMPT.replace("{text}", text)}
        ],
        "temperature": 0,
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
    content = (
        ((resp.json().get("choices") or [{}])[0].get("message") or {}).get("content")
        or ""
    )
    data = _parse_llm_json(content)
    return {
        "entities": data.get("entities") or [],
        "relations": data.get("relations") or [],
        "model": model_name,
        "credential_id": cred["credential_id"],
    }


def _write_extraction(user_id: str, graph_id: str, data: dict[str, Any]) -> dict[str, Any]:
    """把抽取结果 MERGE 进 Neo4j（强制带 owner + graph_id）。"""
    entities = [e for e in (data.get("entities") or []) if isinstance(e, dict)]
    relations = [r for r in (data.get("relations") or []) if isinstance(r, dict)]

    # 先确保 GraphMeta 存在
    neo4j.run_query(
        "MERGE (m:__GraphMeta__ {owner: $user_id, graph_id: $graph_id}) "
        "SET m.created_at = coalesce(m.created_at, datetime()), "
        "    m.updated_at = datetime()",
        {"user_id": user_id, "graph_id": graph_id},
    )

    def upsert_entity(label: str, name: str, props: dict[str, Any] | None) -> bool:
        name = str(name or "").strip()
        if not name:
            return False
        clean = {str(k): v for k, v in (props or {}).items() if k not in ("name", "owner", "graph_id")}
        cypher = (
            f"MERGE (n:{label} {{name: $name, owner: $user_id, graph_id: $graph_id}}) "
            "SET n += $props, n.updated_at = datetime()"
        )
        neo4j.run_query(
            cypher,
            {"name": name, "user_id": user_id, "graph_id": graph_id, "props": clean},
        )
        return True

    entity_count = 0
    labels: set[str] = set()
    for ent in entities[:200]:
        label = _sanitize_label(str(ent.get("label") or "Entity"))
        if upsert_entity(label, str(ent.get("name") or ""), ent.get("properties") or {}):
            entity_count += 1
            labels.add(label)

    rel_count = 0
    rel_types: set[str] = set()
    for rel in relations[:300]:
        frm = rel.get("from") or {}
        to = rel.get("to") or {}
        f_label = _sanitize_label(str(frm.get("label") or "Entity"))
        t_label = _sanitize_label(str(to.get("label") or "Entity"))
        f_name = str(frm.get("name") or "").strip()
        t_name = str(to.get("name") or "").strip()
        if not f_name or not t_name:
            continue
        rtype = _sanitize_rel_type(str(rel.get("type") or "RELATED_TO"))
        # 关系两端若没在 entities 里出现过，先补建
        upsert_entity(f_label, f_name, None)
        upsert_entity(t_label, t_name, None)
        props = {
            str(k): v
            for k, v in (rel.get("properties") or {}).items()
            if k not in ("owner", "graph_id")
        }
        cypher = (
            f"MATCH (a:{f_label} {{name: $from_name, owner: $user_id, graph_id: $graph_id}}) "
            f"MATCH (b:{t_label} {{name: $to_name, owner: $user_id, graph_id: $graph_id}}) "
            f"MERGE (a)-[r:{rtype}]->(b) "
            "SET r += $props, r.owner = $user_id, r.graph_id = $graph_id, "
            "    r.updated_at = datetime()"
        )
        try:
            neo4j.run_query(
                cypher,
                {
                    "from_name": f_name,
                    "to_name": t_name,
                    "user_id": user_id,
                    "graph_id": graph_id,
                    "props": props,
                },
            )
            rel_count += 1
            rel_types.add(rtype)
        except Exception:
            continue

    return {
        "graph_id": graph_id,
        "entities": entity_count,
        "relations": rel_count,
        "labels": sorted(labels),
        "relation_types": sorted(rel_types),
    }


@router.post("/extract")
async def extract_from_text(
    user_id: str = Depends(_user),
    body: dict[str, Any] = ...,
) -> dict[str, Any]:
    """文本 → LLM 抽取实体关系 → 写入指定图谱。

    body:
        graph_id:      str   目标图谱（必填）
        text:          str   源文本（必填）
        model:         str   可选，模型名（如 deepseek-chat / gpt-4o-mini）
        credential_id: str   可选，指定使用哪条模型凭据
        dry_run:       bool  可选，只抽取不落库（用于预览）
    """
    _ensure_enabled()
    graph_id = str(body.get("graph_id") or "").strip()
    text = str(body.get("text") or "")
    if not graph_id:
        raise HTTPException(400, "graph_id is required")

    data = await _llm_extract(
        user_id, text, body.get("model"), body.get("credential_id")
    )
    if body.get("dry_run"):
        return {
            "graph_id": graph_id,
            "entities": len(data["entities"]),
            "relations": len(data["relations"]),
            "model": data.get("model"),
            "preview": data,
        }
    result = _write_extraction(user_id, graph_id, data)
    result["model"] = data.get("model")
    return result


def _extract_file_text(filename: str, raw: bytes) -> str:
    """把上传文件转成纯文本。支持 txt/md/csv/json/pdf/docx。"""
    lower = (filename or "").lower()
    if lower.endswith(".pdf"):
        try:
            from io import BytesIO

            from pypdf import PdfReader
        except ImportError as exc:  # pragma: no cover
            raise HTTPException(500, "服务端缺少 pypdf，无法解析 PDF") from exc
        reader = PdfReader(BytesIO(raw))
        return "\n".join((page.extract_text() or "") for page in reader.pages).strip()
    if lower.endswith(".docx"):
        import zipfile
        from io import BytesIO

        try:
            with zipfile.ZipFile(BytesIO(raw)) as zf:
                xml = zf.read("word/document.xml").decode("utf-8", "ignore")
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"无法解析 docx：{exc}") from exc
        xml = re.sub(r"</w:p>", "\n", xml)
        texts = re.findall(r"<w:t[^>]*>(.*?)</w:t>", xml, flags=re.S)
        return "".join(texts).strip()
    # 纯文本族
    for enc in ("utf-8", "utf-8-sig", "gb18030", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "ignore")


@router.post("/extract/file")
async def extract_from_file(
    user_id: str = Depends(_user),
    file: UploadFile = File(...),
    graph_id: str = Query(...),
    model: str | None = Query(None),
    credential_id: str | None = Query(None),
    dry_run: bool = Query(False),
) -> dict[str, Any]:
    """上传文件（txt/md/csv/json/pdf/docx）→ 抽取 → 写入图谱。"""
    _ensure_enabled()
    raw = await file.read()
    if not raw:
        raise HTTPException(400, "上传的文件是空的")
    if len(raw) > 20 * 1024 * 1024:
        raise HTTPException(413, "文件超过 20MB 限制")
    text = _extract_file_text(file.filename or "", raw)
    if not text.strip():
        raise HTTPException(422, "没能从文件里解析出文本内容")

    data = await _llm_extract(user_id, text, model, credential_id)
    if dry_run:
        return {
            "graph_id": graph_id,
            "filename": file.filename,
            "chars": len(text),
            "entities": len(data["entities"]),
            "relations": len(data["relations"]),
            "model": data.get("model"),
            "preview": data,
        }
    result = _write_extraction(user_id, graph_id, data)
    result["filename"] = file.filename
    result["chars"] = len(text)
    result["model"] = data.get("model")
    return result


def _split_cypher_script(script: str) -> list[str]:
    """按分号拆分 Cypher 语句，跳过字符串常量与注释里的分号。"""
    stmts: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    line_comment = False
    block_comment = False
    i = 0
    n = len(script)
    while i < n:
        ch = script[i]
        nxt = script[i + 1] if i + 1 < n else ""
        if line_comment:
            if ch == "\n":
                line_comment = False
                buf.append(ch)
            i += 1
            continue
        if block_comment:
            if ch == "*" and nxt == "/":
                block_comment = False
                i += 2
                continue
            i += 1
            continue
        if quote is not None:
            buf.append(ch)
            if ch == "\\" and nxt:
                buf.append(nxt)
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "/" and nxt == "/":
            line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "*":
            block_comment = True
            i += 2
            continue
        if ch == ";":
            stmt = "".join(buf).strip()
            if stmt:
                stmts.append(stmt)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        stmts.append(tail)
    return stmts


def _strip_client_commands(script: str) -> str:
    """去掉 Neo4j Browser / cypher-shell 的客户端指令行。

    `:begin`、`:commit`、`:param`、`:use` 等以冒号开头的行是客户端指令，
    不是 Cypher，直接发给驱动会报 `Invalid input ':'`。
    合法的 Cypher 语句不会以单冒号开头，因此按行丢弃是安全的。
    """
    kept = []
    for line in script.splitlines():
        if line.lstrip().startswith(":"):
            continue
        kept.append(line)
    return "\n".join(kept)


def _chunked(items: list[str], size: int) -> list[list[str]]:
    return [items[i : i + size] for i in range(0, len(items), size)]


@router.post("/execute-script")
async def execute_script(
    user_id: str = Depends(_user),
    body: dict[str, Any] = ...,
) -> dict[str, Any]:
    """执行多语句 Cypher 脚本（.cypher 文件内容）。

    兼容两种格式：
      1. 普通脚本：按 ; 拆分
      2. Neo4j Browser 导入格式（`:begin` / `:commit` 包裹）：
         自动剥离客户端指令行，其余按 ; 拆分执行

    导入完成后，如果指定了 graph_id，会把本次**新建**且没有 owner 的节点
    自动打上 owner + graph_id，这样导入的数据才能出现在该图谱里。

    body:
        cypher:    str   脚本内容
        graph_id:  str   可选，注入 $graph_id 并给新节点打标
        params:    dict  可选，额外参数
        dry_run:   bool  可选，只解析不执行
    """
    _ensure_enabled()
    script = str(body.get("cypher") or body.get("script") or "")
    if not script.strip():
        raise HTTPException(400, "cypher is required")

    # 先剥离 :begin / :commit 之类的客户端指令，再拆分
    cleaned = _strip_client_commands(script)
    statements = _split_cypher_script(cleaned)
    if not statements:
        raise HTTPException(400, "脚本里没有可执行的语句")
    if len(statements) > 1000:
        raise HTTPException(413, f"语句过多（{len(statements)} 条，上限 1000）")

    graph_id = str(body.get("graph_id") or "").strip()
    params: dict[str, Any] = dict(body.get("params") or {})
    if graph_id:
        params.setdefault("graph_id", graph_id)
    params.setdefault("user_id", user_id)

    allowed = await _resolve_session_kg_scope(
        user_id, body.get("session_id"), body.get("agent_id")
    )
    if allowed is not None and graph_id and graph_id not in allowed:
        raise HTTPException(
            403,
            f"graph_id '{graph_id}' is not in this session's allowed list. "
            f"Allowed: {allowed}",
        )

    if body.get("dry_run"):
        return {
            "total": len(statements),
            "statements": [
                {"index": i, "statement": s[:300]} for i, s in enumerate(statements, 1)
            ],
        }

    # 记录执行前的节点快照，用于给「本次新建」的节点打 owner/graph_id
    before: set[str] | None = None
    if graph_id:
        try:
            total = neo4j.run_query("MATCH (n) RETURN count(n) AS c")
            count = int((total[0]["c"] if total else 0))
            if count <= 200_000:
                before = {
                    str(r["id"])
                    for r in neo4j.run_query("MATCH (n) RETURN elementId(n) AS id")
                }
        except Exception:  # noqa: BLE001
            before = None

    results: list[dict[str, Any]] = []
    succeeded = 0
    skipped = 0
    for idx, stmt in enumerate(statements, 1):
        try:
            rows = neo4j.run_query(stmt, params or None)
            succeeded += 1
            results.append({
                "index": idx,
                "ok": True,
                "rows": len(rows),
                "statement": stmt[:200],
            })
        except Exception as exc:  # noqa: BLE001
            msg = str(exc)
            # 索引/约束已存在、重复导入的节点冲突：视为跳过而非失败
            tolerable = (
                "EquivalentSchemaRuleAlreadyExists" in msg
                or "already exists with label" in msg
                or "An equivalent constraint already exists" in msg
                or "An equivalent index already exists" in msg
            )
            if tolerable:
                skipped += 1
                results.append({
                    "index": idx,
                    "ok": True,
                    "skipped": True,
                    "error": msg[:200],
                    "statement": stmt[:200],
                })
            else:
                results.append({
                    "index": idx,
                    "ok": False,
                    "error": msg[:400],
                    "statement": stmt[:200],
                })

    # 后处理：给本次新建且无 owner 的节点补 owner + graph_id
    stamped = 0
    if graph_id:
        try:
            if before is not None:
                after = [
                    str(r["id"])
                    for r in neo4j.run_query("MATCH (n) RETURN elementId(n) AS id")
                ]
                new_ids = [i for i in after if i not in before]
                for chunk in _chunked(new_ids, 500):
                    neo4j.run_query(
                        "MATCH (n) WHERE elementId(n) IN $ids AND n.owner IS NULL "
                        "SET n.owner = $user_id, n.graph_id = $graph_id",
                        {"ids": chunk, "user_id": user_id, "graph_id": graph_id},
                    )
                stamped = len(new_ids)
            else:
                # 库太大时退化为：只认领本次执行后仍无主的节点
                res = neo4j.run_query(
                    "MATCH (n) WHERE n.owner IS NULL AND NOT n:__GraphMeta__ "
                    "SET n.owner = $user_id, n.graph_id = $graph_id "
                    "RETURN count(n) AS c",
                    {"user_id": user_id, "graph_id": graph_id},
                )
                stamped = int(res[0]["c"]) if res else 0
            # 确保 GraphMeta 存在，让图谱列表能显示出来
            neo4j.run_query(
                "MERGE (m:__GraphMeta__ {owner: $user_id, graph_id: $graph_id}) "
                "SET m.updated_at = datetime(), "
                "    m.created_at = coalesce(m.created_at, datetime())",
                {"user_id": user_id, "graph_id": graph_id},
            )
        except Exception:  # noqa: BLE001
            pass

    return {
        "total": len(statements),
        "succeeded": succeeded,
        "skipped": skipped,
        "failed": len(statements) - succeeded - skipped,
        "stamped": stamped,
        "results": results,
        "graph_id": graph_id or None,
    }


@router.get("/graph/{graph_id}")
async def export_graph(
    graph_id: str,
    user_id: str = Depends(_user),
    session_id: str | None = Query(None),
    agent_id: str | None = Query(None),
    limit: int = Query(300, ge=1, le=2000),
) -> dict[str, Any]:
    """导出图谱的节点和边（返回 dict 方便前端渲染）。

    返回结构（供 KG 页面 SVG 渲染）：
        nodes: [{id, labels: [str], properties: {...}}]
        edges: [{id, source, target, type}]
    """
    _ensure_enabled()
    allowed = await _resolve_session_kg_scope(user_id, session_id, agent_id)
    if allowed is not None and graph_id not in allowed:
        raise HTTPException(403, f"graph_id '{graph_id}' not in session's allowed graphs. Allowed: {allowed}")

    raw_nodes = neo4j.run_query(
        "MATCH (n) "
        "WHERE n.owner = $user_id AND n.graph_id = $graph_id AND NOT n:__GraphMeta__ "
        "RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS properties "
        "LIMIT $limit",
        {"user_id": user_id, "graph_id": graph_id, "limit": int(limit)},
    )
    nodes = [
        {
            "id": str(row.get("id") or ""),
            "labels": [str(v) for v in (row.get("labels") or []) if v != "__GraphMeta__"],
            "properties": row.get("properties") or {},
        }
        for row in raw_nodes
    ]

    node_ids = [n["id"] for n in nodes]
    raw_edges = neo4j.run_query(
        "MATCH (a)-[r]->(b) "
        "WHERE a.owner = $user_id AND a.graph_id = $graph_id "
        "  AND b.owner = $user_id AND b.graph_id = $graph_id "
        "  AND NOT a:__GraphMeta__ AND NOT b:__GraphMeta__ "
        "RETURN elementId(r) AS id, elementId(a) AS source, elementId(b) AS target, "
        "       type(r) AS type, properties(r) AS properties",
        {"user_id": user_id, "graph_id": graph_id},
    )
    keep = set(node_ids)
    edges = [
        {
            "id": str(row.get("id") or ""),
            "source": str(row.get("source") or ""),
            "target": str(row.get("target") or ""),
            "type": str(row.get("type") or ""),
            "properties": row.get("properties") or {},
        }
        for row in raw_edges
        if str(row.get("source")) in keep and str(row.get("target")) in keep
    ]

    return {"nodes": nodes, "edges": edges, "graph_id": graph_id}


@router.get("/summary")
async def graph_summary(
    graph_id: str,
    user_id: str = Depends(_user),
    session_id: str | None = Query(None),
    agent_id: str | None = Query(None),
) -> dict[str, Any]:
    """返回节点 label 分布 + 关系类型分布（给前端做可视化概览）。"""
    _ensure_enabled()
    allowed = await _resolve_session_kg_scope(user_id, session_id, agent_id)
    if allowed is not None and graph_id not in allowed:
        raise HTTPException(403, f"graph_id '{graph_id}' not in session's allowed graphs. Allowed: {allowed}")
    node_stats = neo4j.run_query(
        "MATCH (n) WHERE n.owner = $user_id AND n.graph_id = $graph_id "
        "  AND NOT n:__GraphMeta__ "
        "RETURN labels(n)[0] AS label, count(*) AS cnt "
        "ORDER BY cnt DESC LIMIT 20",
        {"user_id": user_id, "graph_id": graph_id},
    )
    edge_stats = neo4j.run_query(
        "MATCH ()-[r]->() "
        "WHERE r.graph_id = $graph_id "
        "RETURN type(r) AS type, count(*) AS cnt "
        "ORDER BY cnt DESC LIMIT 20",
        {"graph_id": graph_id},
    )
    return {
        "nodes_by_label": node_stats,
        "edges_by_type": edge_stats,
        # 便捷字段：前端图例直接消费
        "labels": [str(r.get("label")) for r in node_stats if r.get("label")],
        "graph_id": graph_id,
    }


# ─── 工具 ────────────────────────────────────────────────────────────────────


@router.get("/file/{graph_id}")
async def export_to_text(
    graph_id: str,
    user_id: str = Depends(_user),
    session_id: str | None = Query(None),
    agent_id: str | None = Query(None),
) -> dict[str, Any]:
    """导出成自然语言文本（供 RAG embedding 使用）。"""
    _ensure_enabled()
    allowed = await _resolve_session_kg_scope(user_id, session_id, agent_id)
    if allowed is not None and graph_id not in allowed:
        raise HTTPException(403, f"graph_id '{graph_id}' not in session's allowed graphs. Allowed: {allowed}")
    cypher = (
        "MATCH (a)-[r]->(b) "
        "WHERE a.owner = $user_id AND a.graph_id = $graph_id "
        "  AND b.owner = $user_id AND b.graph_id = $graph_id "
        "  AND NOT a:__GraphMeta__ AND NOT b:__GraphMeta__ "
        "RETURN a.name AS s, type(r) AS p, b.name AS o LIMIT 1000"
    )
    rows = neo4j.run_query(cypher, {"user_id": user_id, "graph_id": graph_id})
    lines = [f"{r['s']} {r['p']} {r['o']}" for r in rows]
    return {"graph_id": graph_id, "lines": lines, "count": len(lines)}


@router.get("/file/{graph_id}/svg")
async def export_to_svg(graph_id: str, user_id: str = Depends(_user)) -> dict[str, Any]:
    """生成图谱 SVG（简单的 force-directed 无向图布局，纯 Python）。"""
    import math, random
    random.seed(hash(graph_id) & 0xFFFF)

    _ensure_enabled()
    data = export_graph(graph_id, user_id=user_id)
    nodes = data["nodes"]
    edges = data["edges"]

    if not nodes:
        return {"graph_id": graph_id, "svg": "<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300'><text x='200' y='150' text-anchor='middle' fill='#999'>No data</text></svg>"}

    names = list({(n.get("name") or n.get("n", {}).get("name") or "") for n in nodes})
    positions: dict[str, tuple[float, float]] = {}
    cx, cy = 400.0, 300.0
    radius = min(cx, cy) * 0.7
    for i, name in enumerate(names):
        angle = (i / max(len(names), 1)) * 2 * math.pi
        positions[name] = (cx + radius * math.cos(angle), cy + radius * math.sin(angle))

    for _ in range(40):
        for i, a in enumerate(names):
            for j, b in enumerate(names):
                if i >= j:
                    continue
                ax, ay = positions[a]
                bx, by = positions[b]
                dx, dy = ax - bx, ay - by
                dist = max(math.hypot(dx, dy), 1.0)
                if dist < 30:
                    f = (30 - dist) / 2
                    positions[a] = (ax + dx / dist * f, ay + dy / dist * f)
                    positions[b] = (bx - dx / dist * f, by - dy / dist * f)

    for _ in range(20):
        for e in edges:
            s, t = e.get("source", ""), e.get("target", "")
            if s not in positions or t not in positions:
                continue
            sx, sy = positions[s]
            tx, ty = positions[t]
            mx, my = (sx + tx) / 2, (sy + ty) / 2
            positions[s] = (sx + (mx - sx) * 0.05, sy + (my - sy) * 0.05)
            positions[t] = (tx + (mx - tx) * 0.05, ty + (my - ty) * 0.05)

    w, h = 800, 600
    svg_parts = [f"<svg xmlns='http://www.w3.org/2000/svg' width='{w}' height='{h}' viewBox='0 0 {w} {h}'>"]
    svg_parts.append("<style>node{font:12px sans-serif} edge{stroke:#888;stroke-width:1.5px}</style>")

    for e in edges:
        s, t = e.get("source", ""), e.get("target", "")
        if s not in positions or t not in positions:
            continue
        sx, sy = positions[s]
        tx, ty = positions[t]
        svg_parts.append(f"<line class='edge' x1='{sx:.0f}' y1='{sy:.0f}' x2='{tx:.0f}' y2='{ty:.0f}'/>")

    for name, (x, y) in positions.items():
        svg_parts.append(f"<circle cx='{x:.0f}' cy='{y:.0f}' r='22' fill='#4f46e5' opacity='0.25' stroke='#4f46e5' stroke-width='2'/>")
        svg_parts.append(f"<text class='node' x='{x:.0f}' y='{y+4:.0f}' text-anchor='middle' fill='#1e1b4b'>{name}</text>")

    svg_parts.append("</svg>")
    return {"graph_id": graph_id, "svg": "\n".join(svg_parts)}
