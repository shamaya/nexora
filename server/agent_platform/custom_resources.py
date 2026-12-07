# -*- coding: utf-8 -*-
"""用户级自定义 MCP / Skill 管理。

MCP 中心与技能中心原本只能从 Hub 安装，自定义项只能临时加进某个智能体
的 workspace。这里把自定义 MCP 与 Skill 提升为用户级资源，智能体侧再通过
现有的 workspace 接口绑定，避免每个智能体重填一遍。
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
from typing import Any

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    UploadFile,
)
from fastapi.responses import JSONResponse

from . import store

router = APIRouter(prefix="/platform", tags=["custom-resources"])

# 落在 data/ 下，避免把用户文件写进代码目录。
DATA_DIR = os.getenv(
    "CUSTOM_RESOURCE_DIR",
    os.path.join(store.DATA_DIR, "custom-skills"),
)

_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SKILL_BAD = set('/\\:*?"<>|')
_MAX_FILE = 2 * 1024 * 1024
_MAX_TOTAL = 10 * 1024 * 1024
_MAX_FILES = 200


def _user(x_user_id: str | None = Header(default=None, alias="X-User-ID")) -> str:
    return x_user_id or "default"


# ─── 公共校验 ──────────────────────────────────────────────────────────────────


def _validate_mcp(name: str, config: Any) -> dict[str, Any]:
    if not _NAME_RE.match(name or ""):
        raise HTTPException(400, "name must match [A-Za-z0-9_-]{1,64}")
    if not isinstance(config, dict):
        raise HTTPException(400, "config must be an object")
    mcp_config = config.get("mcp_config")
    if not isinstance(mcp_config, dict):
        raise HTTPException(400, "config.mcp_config is required")
    kind = mcp_config.get("type")
    if kind == "stdio_mcp":
        if not str(mcp_config.get("command") or "").strip():
            raise HTTPException(400, "stdio_mcp requires command")
    elif kind == "http_mcp":
        if not str(mcp_config.get("url") or "").strip():
            raise HTTPException(400, "http_mcp requires url")
    else:
        raise HTTPException(400, "mcp_config.type must be stdio_mcp or http_mcp")
    client = dict(config)
    client["name"] = name
    client.setdefault("is_stateful", True)
    client.setdefault("stream_progress", False)
    return client


def _validate_skill_name(name: str) -> str:
    name = (name or "").strip()
    if not name or len(name) > 64:
        raise HTTPException(400, "skill name is required (max 64 chars)")
    if name in (".", "..") or any(ch in _SKILL_BAD for ch in name):
        raise HTTPException(400, "skill name contains invalid characters")
    return name


def _skill_dir(resource_id: str) -> str:
    return os.path.join(DATA_DIR, resource_id)


def _safe_join(root: str, relative: str) -> str:
    target = os.path.realpath(os.path.join(root, relative))
    if not target.startswith(os.path.realpath(root) + os.sep):
        raise HTTPException(400, "invalid file path")
    return target


def _with_frontmatter(markdown: str, name: str, description: str) -> str:
    text = markdown.lstrip("\ufeff")
    if text.startswith("---"):
        return text
    desc = (description or "").replace("\n", " ").strip()
    return f"---\nname: {name}\ndescription: {desc}\n---\n\n{text}"


def _mcp_view(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "display_name": row["display_name"] or row["name"],
        "description": row["description"] or "",
        "config": json.loads(row["config"] or "{}"),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _skill_meta(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "display_name": row["display_name"] or row["name"],
        "description": row["description"] or "",
        "kind": row["kind"],
        "file_count": int(row["file_count"] or 0),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _list_skill_files(resource_id: str) -> list[str]:
    root = _skill_dir(resource_id)
    if not os.path.isdir(root):
        return []
    files: list[str] = []
    for base, _dirs, names in os.walk(root):
        for filename in names:
            full = os.path.join(base, filename)
            files.append(os.path.relpath(full, root).replace(os.sep, "/"))
    return sorted(files)


# ─── 自定义 MCP ────────────────────────────────────────────────────────────────


@router.get("/custom-mcps")
def list_custom_mcps(user: str = Depends(_user)) -> dict[str, Any]:
    rows = store.query(
        "SELECT * FROM custom_mcps WHERE user_id = ? ORDER BY updated_at DESC",
        (user,),
    )
    return {"mcps": [_mcp_view(row) for row in rows]}


@router.post("/custom-mcps")
def create_custom_mcp(
    body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    name = str(body.get("name") or "").strip()
    client = _validate_mcp(name, body.get("config"))
    if store.query_one(
        "SELECT id FROM custom_mcps WHERE user_id = ? AND name = ?", (user, name)
    ):
        raise HTTPException(409, "an MCP with this name already exists")
    resource_id = store.new_id("cmcp")
    stamp = store.now()
    store.execute(
        "INSERT INTO custom_mcps(id, user_id, name, display_name, description,"
        " config, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
        (
            resource_id,
            user,
            name,
            str(body.get("display_name") or name),
            str(body.get("description") or ""),
            json.dumps(client, ensure_ascii=False),
            stamp,
            stamp,
        ),
    )
    row = store.query_one("SELECT * FROM custom_mcps WHERE id = ?", (resource_id,))
    return _mcp_view(row or {})


@router.put("/custom-mcps/{resource_id}")
def update_custom_mcp(
    resource_id: str, body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.query_one(
        "SELECT * FROM custom_mcps WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom MCP not found")
    name = str(body.get("name") or row["name"]).strip()
    client = _validate_mcp(
        name, body.get("config") or json.loads(row["config"] or "{}")
    )
    if store.query_one(
        "SELECT id FROM custom_mcps WHERE user_id = ? AND name = ? AND id <> ?",
        (user, name, resource_id),
    ):
        raise HTTPException(409, "an MCP with this name already exists")
    store.execute(
        "UPDATE custom_mcps SET name = ?, display_name = ?, description = ?,"
        " config = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        (
            name,
            str(body.get("display_name") or row["display_name"] or name),
            str(body.get("description", row["description"]) or ""),
            json.dumps(client, ensure_ascii=False),
            store.now(),
            resource_id,
            user,
        ),
    )
    updated = store.query_one("SELECT * FROM custom_mcps WHERE id = ?", (resource_id,))
    return _mcp_view(updated or {})


@router.delete("/custom-mcps/{resource_id}")
def delete_custom_mcp(
    resource_id: str, user: str = Depends(_user)
) -> dict[str, str]:
    row = store.query_one(
        "SELECT id FROM custom_mcps WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom MCP not found")
    store.execute(
        "DELETE FROM custom_mcps WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    return {"status": "deleted"}


# ─── 自定义 Skill ──────────────────────────────────────────────────────────────


@router.get("/custom-skills")
def list_custom_skills(user: str = Depends(_user)) -> dict[str, Any]:
    rows = store.query(
        "SELECT * FROM custom_skills WHERE user_id = ? ORDER BY updated_at DESC",
        (user,),
    )
    return {"skills": [_skill_meta(row) for row in rows]}


@router.post("/custom-skills")
def create_text_skill(
    body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    name = _validate_skill_name(str(body.get("name") or ""))
    markdown = str(body.get("markdown") or "")
    if not markdown.strip():
        raise HTTPException(400, "markdown is required")
    if store.query_one(
        "SELECT id FROM custom_skills WHERE user_id = ? AND name = ?", (user, name)
    ):
        raise HTTPException(409, "a skill with this name already exists")
    description = str(body.get("description") or "")
    resource_id = store.new_id("cskill")
    root = _skill_dir(resource_id)
    os.makedirs(root, exist_ok=True)
    content = _with_frontmatter(markdown, name, description)
    with open(os.path.join(root, "SKILL.md"), "w", encoding="utf-8") as handle:
        handle.write(content)
    stamp = store.now()
    store.execute(
        "INSERT INTO custom_skills(id, user_id, name, display_name, description,"
        " kind, markdown, file_count, dir_path, created_at, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            resource_id,
            user,
            name,
            str(body.get("display_name") or name),
            description,
            "text",
            content,
            1,
            resource_id,
            stamp,
            stamp,
        ),
    )
    row = store.query_one("SELECT * FROM custom_skills WHERE id = ?", (resource_id,))
    return _skill_meta(row or {})


@router.post("/custom-skills/upload")
async def upload_custom_skill(
    manifest: str = Form(...),
    files: list[UploadFile] = File(...),
    description: str = Form(default=""),
    display_name: str = Form(default=""),
    user: str = Depends(_user),
) -> dict[str, Any]:
    try:
        entries = json.loads(manifest).get("entries") or []
    except (ValueError, AttributeError):
        raise HTTPException(400, "manifest must be a JSON object")
    if not isinstance(entries, list) or not entries:
        raise HTTPException(400, "manifest entries are required")
    if len(entries) != len(files):
        raise HTTPException(400, "manifest does not match uploaded files")
    if len(files) > _MAX_FILES:
        raise HTTPException(413, "too many files")

    paths = [str(entry.get("path") or "").replace("\\", "/") for entry in entries]
    if not any(path.split("/")[-1].lower() == "skill.md" for path in paths):
        raise HTTPException(400, "SKILL.md is required")
    root_name = paths[0].split("/")[0]
    if not root_name or any(not path.startswith(root_name + "/") for path in paths):
        raise HTTPException(400, "all files must share one skill folder")
    name = _validate_skill_name(root_name)
    if store.query_one(
        "SELECT id FROM custom_skills WHERE user_id = ? AND name = ?", (user, name)
    ):
        raise HTTPException(409, "a skill with this name already exists")

    total = 0
    payloads: list[tuple[str, bytes]] = []
    for path, upload in zip(paths, files):
        data = await upload.read()
        if len(data) > _MAX_FILE:
            raise HTTPException(413, f"{path} exceeds the 2 MB limit")
        total += len(data)
        if total > _MAX_TOTAL:
            raise HTTPException(413, "upload exceeds the 10 MB limit")
        payloads.append((path[len(root_name) + 1 :], data))

    resource_id = store.new_id("cskill")
    root = _skill_dir(resource_id)
    os.makedirs(root, exist_ok=True)
    try:
        for relative, data in payloads:
            target = _safe_join(root, relative)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as handle:
                handle.write(data)
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise

    manifest_path = _safe_join(root, "SKILL.md")
    if not os.path.isfile(manifest_path):
        # SKILL.md 允许在子目录里，但 workspace 需要它在技能根目录。
        nested = next(
            (
                _safe_join(root, relative)
                for relative, _data in payloads
                if relative.split("/")[-1].lower() == "skill.md"
            ),
            None,
        )
        if nested:
            shutil.move(nested, manifest_path)

    stamp = store.now()
    store.execute(
        "INSERT INTO custom_skills(id, user_id, name, display_name, description,"
        " kind, markdown, file_count, dir_path, created_at, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            resource_id,
            user,
            name,
            display_name.strip() or name,
            description,
            "files",
            "",
            len(payloads),
            resource_id,
            stamp,
            stamp,
        ),
    )
    row = store.query_one("SELECT * FROM custom_skills WHERE id = ?", (resource_id,))
    return _skill_meta(row or {})


@router.put("/custom-skills/{resource_id}")
def update_custom_skill(
    resource_id: str, body: dict = Body(...), user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.query_one(
        "SELECT * FROM custom_skills WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom skill not found")
    kind = row["kind"]
    name = row["name"]
    markdown = row["markdown"] or ""
    if kind == "text":
        name = _validate_skill_name(str(body.get("name") or name))
        markdown = str(body.get("markdown", markdown) or "")
        if not markdown.strip():
            raise HTTPException(400, "markdown is required")
        markdown = _with_frontmatter(
            markdown, name, str(body.get("description", row["description"]) or "")
        )
        if store.query_one(
            "SELECT id FROM custom_skills WHERE user_id = ? AND name = ? AND id <> ?",
            (user, name, resource_id),
        ):
            raise HTTPException(409, "a skill with this name already exists")
        with open(
            os.path.join(_skill_dir(resource_id), "SKILL.md"), "w", encoding="utf-8"
        ) as handle:
            handle.write(markdown)
    store.execute(
        "UPDATE custom_skills SET name = ?, display_name = ?, description = ?,"
        " markdown = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        (
            name,
            str(body.get("display_name") or row["display_name"] or name),
            str(body.get("description", row["description"]) or ""),
            markdown,
            store.now(),
            resource_id,
            user,
        ),
    )
    updated = store.query_one("SELECT * FROM custom_skills WHERE id = ?", (resource_id,))
    return _skill_meta(updated or {})


@router.get("/custom-skills/{resource_id}/files")
def get_custom_skill_files(
    resource_id: str, user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.query_one(
        "SELECT * FROM custom_skills WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom skill not found")
    name = row["name"]
    if row["kind"] == "text":
        content = (row["markdown"] or "").encode("utf-8")
        return {
            "files": [
                {
                    "path": f"{name}/SKILL.md",
                    "content_base64": base64.b64encode(content).decode(),
                }
            ]
        }

    root = _skill_dir(resource_id)
    result: list[dict[str, str]] = []
    total = 0
    for relative in _list_skill_files(resource_id):
        full = _safe_join(root, relative)
        if os.path.getsize(full) > _MAX_FILE:
            raise HTTPException(413, f"{relative} exceeds the 2 MB limit")
        total += os.path.getsize(full)
        if total > _MAX_TOTAL:
            raise HTTPException(413, "skill files exceed the 10 MB limit")
        with open(full, "rb") as handle:
            data = handle.read()
        result.append(
            {
                "path": f"{name}/{relative}",
                "content_base64": base64.b64encode(data).decode(),
            }
        )
    return {"files": result}


@router.get("/custom-skills/{resource_id}")
def get_custom_skill(
    resource_id: str, user: str = Depends(_user)
) -> dict[str, Any]:
    row = store.query_one(
        "SELECT * FROM custom_skills WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom skill not found")
    detail = _skill_meta(row)
    if row["kind"] == "text":
        detail["markdown"] = row["markdown"] or ""
    else:
        detail["files"] = _list_skill_files(resource_id)
    return detail


@router.delete("/custom-skills/{resource_id}")
def delete_custom_skill(
    resource_id: str, user: str = Depends(_user)
) -> JSONResponse:
    row = store.query_one(
        "SELECT id FROM custom_skills WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    if not row:
        raise HTTPException(404, "custom skill not found")
    store.execute(
        "DELETE FROM custom_skills WHERE id = ? AND user_id = ?", (resource_id, user)
    )
    shutil.rmtree(_skill_dir(resource_id), ignore_errors=True)
    return JSONResponse({"status": "deleted"})
