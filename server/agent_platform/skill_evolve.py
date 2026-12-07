# -*- coding: utf-8 -*-
"""技能（SKILL.md）自进化。

和 Prompt 进化共用同一套评测地基，但产物不是数据库字段，而是**落盘的技能文件**：

    失败样例 → LLM 蒸馏 SKILL.md → 写入 custom_skills（草稿）+ 磁盘
    → 装进评测会话跑候选轮 → 与不装技能的基线对比 → 采纳后才成为正式技能

技能通过 workspace 的 ``/workspace/skill/from-library`` 注入会话，因此评测时
每条用例都会单独建 workspace 并安装候选技能，保证效果可归因。
"""

from __future__ import annotations

import json
import os
from typing import Any

import httpx
from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException

from . import store
from .custom_resources import _skill_dir, _validate_skill_name, _with_frontmatter
from .router import (
    INTERNAL_BASE,
    _call_llm,
    _create_eval_run_row,
    _create_eval_session,
    _execute_eval_run,
    _get_agent,
    _internal_headers,
    _parse_json_block,
    _patch_agent,
    _require_agent_access,
    _run_pass_rate,
    _user,
)

router = APIRouter(prefix="/platform", tags=["skill-evolve"])

# 技能蒸馏提示词：要求把失败样例里的硬性约束（字段名、枚举、格式）落到 SKILL.md。
_SKILL_PROMPT = """你是技能设计专家。下面是一个智能体在评测中的失败样例。
请写一份可复用的 SKILL.md，帮助它稳定完成这一类任务。

要求：
1. 使用 YAML frontmatter（name、description），正文包含：适用场景、输入理解、执行步骤、输出格式与字段、自检清单。
2. 必须从失败样例中总结出字段名、枚举值、大小写、标点、格式等硬性约束，写得可执行、不含糊。
3. 正文控制在 120 行以内；不要编造不存在的工具或外部系统。
4. name 用简短英文小写加连字符，例如 ticket-extractor。

只输出 JSON：{"name": "...", "description": "...", "markdown": "完整的 SKILL.md 正文"}"""


def _unique_skill_name(user_id: str, base: str) -> str:
    """避免和用户已有技能重名。"""
    name = base
    index = 2
    while store.query_one(
        "SELECT id FROM custom_skills WHERE user_id = ? AND name = ?", (user_id, name)
    ):
        name = f"{base}-{index}"
        index += 1
    return name


def _next_version(user_id: str, skill_name: str) -> int:
    row = store.query_one(
        "SELECT COALESCE(MAX(version), 0) AS v FROM skill_versions"
        " WHERE user_id = ? AND skill_name = ?",
        (user_id, skill_name),
    )
    return int(row["v"]) + 1 if row else 1


def _create_draft_skill(
    user_id: str, name: str, description: str, markdown: str
) -> str:
    """把候选技能落盘并登记为自定义技能，返回 custom_skills.id。"""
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
            user_id,
            name,
            name,
            description,
            "text",
            content,
            1,
            resource_id,
            stamp,
            stamp,
        ),
    )
    return resource_id


def _apply_version(row: dict[str, Any]) -> None:
    """把某个版本的 markdown 写回 custom_skills 与磁盘。"""
    resource_id = row.get("resource_id") or ""
    skill = store.query_one(
        "SELECT * FROM custom_skills WHERE id = ? AND user_id = ?",
        (resource_id, row["user_id"]),
    )
    if not skill:
        raise HTTPException(404, "技能记录已被删除，无法采纳该版本")
    name = skill["name"]
    content = _with_frontmatter(
        row["markdown"], name, str(skill.get("description") or "")
    )
    root = _skill_dir(resource_id)
    os.makedirs(root, exist_ok=True)
    with open(os.path.join(root, "SKILL.md"), "w", encoding="utf-8") as handle:
        handle.write(content)
    store.execute(
        "UPDATE custom_skills SET markdown = ?, updated_at = ? WHERE id = ?",
        (content, store.now(), resource_id),
    )


async def _install_skill_to_agent(
    agent_id: str, user_id: str, resource_id: str
) -> bool:
    """把技能装进智能体的 workspace，否则聊天时智能体读不到这份技能。

    只写回技能库文件是不够的：会话在创建时扫描 workspace 里的技能目录，
    技能没进 workspace 就等于没生效。装好后对**之后新建的会话**生效。
    """
    headers = _internal_headers(user_id)
    try:
        async with httpx.AsyncClient(base_url=INTERNAL_BASE, timeout=120) as client:
            session_id = ""
            listed = await client.get(
                "/sessions/", params={"agent_id": agent_id}, headers=headers
            )
            if listed.status_code < 400:
                sessions = listed.json().get("sessions") or []
                if sessions:
                    session_id = (sessions[0].get("session") or {}).get("id") or ""
            # 没有现成会话时临时建一个，仅用于解析 workspace。
            if not session_id:
                session_id = await _create_eval_session(agent_id, user_id)
            resp = await client.post(
                "/workspace/skill",
                params={"agent_id": agent_id, "session_id": session_id},
                json={"skill_path": _skill_dir(resource_id)},
                headers=headers,
            )
            return resp.status_code < 400
    except Exception:  # noqa: BLE001
        return False


async def _evaluate_skill(
    version_id: str,
    user_id: str,
    baseline_run_id: str,
    candidate_run_id: str,
    resource_id: str,
) -> None:
    """基线不装技能，候选把技能装进 agent workspace 后再跑。"""
    try:
        await _execute_eval_run(baseline_run_id)
        base_rate = _run_pass_rate(baseline_run_id)
        await _execute_eval_run(candidate_run_id, skill_paths=[_skill_dir(resource_id)])
        rate = _run_pass_rate(candidate_run_id)
        store.execute(
            "UPDATE skill_versions SET base_score = ?, score = ?, eval_run_id = ?,"
            " status = 'draft', updated_at = ? WHERE id = ?",
            (base_rate, rate, candidate_run_id, store.now(), version_id),
        )
    except Exception as exc:  # noqa: BLE001
        store.execute(
            "UPDATE skill_versions SET status = 'failed', note = ?, updated_at = ?"
            " WHERE id = ?",
            (f"评测失败：{exc}", store.now(), version_id),
        )


@router.post("/agents/{agent_id}/evolve/skill")
async def evolve_skill(
    agent_id: str,
    background: BackgroundTasks,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    """从失败样例蒸馏一份 SKILL.md，并跑基线/候选对比。"""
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
    agent_name = str((agent.get("data") or {}).get("name") or "")

    failures = store.query(
        "SELECT DISTINCT ON (r.case_id) r.case_id, r.input, r.expected, r.output"
        " FROM eval_results r JOIN eval_runs e ON e.id = r.run_id"
        " WHERE e.agent_id = ? AND e.dataset_id = ? AND r.passed = 0"
        " ORDER BY r.case_id, r.created_at DESC LIMIT 12",
        (agent_id, dataset_id),
    )
    if not failures:
        raise HTTPException(
            400, "还没有失败样例可供蒸馏，先跑一次评测积累失败结果"
        )

    lines = []
    for index, item in enumerate(failures, 1):
        lines.append(
            f"{index}. 输入：{item['input']}\n   期望：{item['expected'] or '（无）'}"
            f"\n   实际：{(item['output'] or '')[:500]}"
        )
    content = await _call_llm(
        user,
        [
            {
                "role": "user",
                "content": _SKILL_PROMPT + "\n\n【失败样例】\n" + "\n".join(lines),
            }
        ],
        credential_id=body.get("credential_id"),
        model=body.get("model"),
    )
    parsed = _parse_json_block(content)
    markdown = str(parsed.get("markdown") or "").strip()
    if not markdown:
        raise HTTPException(502, "模型没有给出可用的 SKILL.md，请重试或更换模型")

    base_name = str(parsed.get("name") or body.get("skill_name") or "evolved-skill")
    try:
        base_name = _validate_skill_name(base_name)
    except HTTPException:
        base_name = "evolved-skill"
    name = _unique_skill_name(user, base_name)
    description = str(parsed.get("description") or "").strip()

    resource_id = _create_draft_skill(user, name, description, markdown)
    version = _next_version(user, name)
    version_id = store.new_id("sver")
    stamp = store.now()
    store.execute(
        "INSERT INTO skill_versions(id, skill_name, user_id, version, label, markdown,"
        " resource_id, status, note, created_at, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            version_id,
            name,
            user,
            version,
            f"进化候选 v{version}",
            markdown,
            resource_id,
            "evaluating",
            description,
            stamp,
            stamp,
        ),
    )

    baseline_run_id = _create_eval_run_row(dataset_id, agent_id, agent_name, user)
    candidate_run_id = _create_eval_run_row(dataset_id, agent_id, agent_name, user)
    background.add_task(
        _evaluate_skill,
        version_id,
        user,
        baseline_run_id,
        candidate_run_id,
        resource_id,
    )
    return {
        "skill_version_id": version_id,
        "skill_name": name,
        "resource_id": resource_id,
        "description": description,
        "markdown": markdown,
        "baseline_run_id": baseline_run_id,
        "candidate_run_id": candidate_run_id,
        "total": total,
    }


@router.get("/skill-versions")
def list_skill_versions(
    skill_name: str | None = None, user: str = Depends(_user)
) -> dict[str, Any]:
    if skill_name:
        rows = store.query(
            "SELECT * FROM skill_versions WHERE user_id = ? AND skill_name = ?"
            " ORDER BY version DESC",
            (user, skill_name),
        )
    else:
        rows = store.query(
            "SELECT * FROM skill_versions WHERE user_id = ? ORDER BY created_at DESC"
            " LIMIT 100",
            (user,),
        )
    return {"versions": rows}


@router.post("/skill-versions/{version_id}/adopt")
async def adopt_skill_version(
    version_id: str, user: str = Depends(_user)
) -> dict[str, Any]:
    """采纳技能版本：写回正式技能文件，归档同名版本，并装进关联智能体的 workspace。"""
    row = store.query_one(
        "SELECT * FROM skill_versions WHERE id = ? AND user_id = ?", (version_id, user)
    )
    if not row:
        raise HTTPException(404, "skill version not found")
    _apply_version(row)
    stamp = store.now()
    store.execute(
        "UPDATE skill_versions SET status = 'archived', updated_at = ?"
        " WHERE user_id = ? AND skill_name = ? AND status = 'active' AND id <> ?",
        (stamp, user, row["skill_name"], version_id),
    )
    store.execute(
        "UPDATE skill_versions SET status = 'active', updated_at = ? WHERE id = ?",
        (stamp, version_id),
    )
    # 通过实验记录找回产出该技能的智能体，把技能真正装进它的 workspace。
    link = store.query_one(
        "SELECT agent_id FROM evolve_experiments WHERE skill_version_id = ?"
        " ORDER BY created_at DESC LIMIT 1",
        (version_id,),
    )
    installed = False
    if link and link.get("agent_id"):
        installed = await _install_skill_to_agent(
            str(link["agent_id"]), user, row.get("resource_id") or ""
        )
    return {
        "status": "adopted",
        "skill_version_id": version_id,
        "skill_name": row["skill_name"],
        "resource_id": row.get("resource_id") or "",
        "installed": installed,
    }


# ─── 组合进化：归因 + 四组对比 ────────────────────────────────────────────────
#
# 一次实验同时给出「基线 / 只改 Prompt / 只加技能 / 两者都上」四组分数，
# 用来回答三个问题：问题出在哪、单改够不够、叠加会不会互相抵消。

_ATTRIBUTION_PROMPT = """你在做失败归因。下面每条失败样例都有编号。
请判断每条失败更适合用哪种手段修复：
- prompt：跨任务的行为问题，如语气、共情、拒答方式、回答长度、是否分点、是否啰嗦。
- skill：任务级规范问题，如字段名、枚举值、输出结构、业务分类规则、操作步骤。
只输出 JSON：{"prompt": [编号...], "skill": [编号...], "reason": "一句话结论"}"""

_PROMPT_CANDIDATE_PROMPT = """你是提示词优化专家。下面是一个智能体的当前系统提示词，以及需要靠「通用行为约束」修复的失败样例和用户负反馈。
请改写系统提示词，只解决行为问题（语气、共情、拒答方式、回答长度、是否分点、是否啰嗦），不要写具体业务字段规范。
只输出 JSON：{"prompt": "改写后的完整系统提示词", "reason": "一句话"}"""


def _as_index_list(value: Any) -> list[int]:
    if not isinstance(value, list):
        return []
    result: list[int] = []
    for item in value:
        try:
            result.append(int(item))
        except (TypeError, ValueError):
            continue
    return result


def _case_block(items: list[dict[str, Any]]) -> str:
    lines = []
    for index, item in enumerate(items, 1):
        lines.append(
            f"{index}. 输入：{item['input']}\n   期望：{item['expected'] or '（无）'}"
            f"\n   实际：{(item['output'] or '')[:400]}"
        )
    return "\n".join(lines)


async def _attribute(
    user: str,
    items: list[dict[str, Any]],
    credential_id: str | None,
    model: str | None,
) -> dict[str, Any]:
    content = await _call_llm(
        user,
        [
            {
                "role": "user",
                "content": _ATTRIBUTION_PROMPT + "\n\n【失败样例】\n" + _case_block(items),
            }
        ],
        credential_id=credential_id,
        model=model,
    )
    parsed = _parse_json_block(content)
    prompt_idx = [i for i in _as_index_list(parsed.get("prompt")) if 1 <= i <= len(items)]
    skill_idx = [i for i in _as_index_list(parsed.get("skill")) if 1 <= i <= len(items)]
    return {
        "prompt": prompt_idx,
        "skill": skill_idx,
        "reason": str(parsed.get("reason") or ""),
    }


async def _propose_prompt(
    user: str,
    current_prompt: str,
    items: list[dict[str, Any]],
    dislikes: list[dict[str, Any]],
    credential_id: str | None,
    model: str | None,
) -> tuple[str, str]:
    parts = [_PROMPT_CANDIDATE_PROMPT, "\n【当前系统提示词】\n" + (current_prompt or "（空）")]
    if items:
        parts.append("\n【失败样例】\n" + _case_block(items))
    if dislikes:
        parts.append(
            "\n【用户负反馈】\n" + "\n".join(f"- {row['comment']}" for row in dislikes)
        )
    content = await _call_llm(
        user,
        [{"role": "user", "content": "\n".join(parts)}],
        credential_id=credential_id,
        model=model,
    )
    parsed = _parse_json_block(content)
    return (
        str(parsed.get("prompt") or "").strip(),
        str(parsed.get("reason") or "").strip(),
    )


async def _propose_skill(
    user: str,
    items: list[dict[str, Any]],
    credential_id: str | None,
    model: str | None,
    fallback_name: str,
) -> tuple[str, str, str]:
    content = await _call_llm(
        user,
        [{"role": "user", "content": _SKILL_PROMPT + "\n\n【失败样例】\n" + _case_block(items)}],
        credential_id=credential_id,
        model=model,
    )
    parsed = _parse_json_block(content)
    markdown = str(parsed.get("markdown") or "").strip()
    base_name = str(parsed.get("name") or fallback_name)
    try:
        base_name = _validate_skill_name(base_name)
    except HTTPException:
        base_name = fallback_name
    return base_name, str(parsed.get("description") or "").strip(), markdown


async def _run_combined_experiment(
    exp_id: str,
    agent_id: str,
    user: str,
    current_prompt: str,
    new_prompt: str,
    baseline_run: str,
    prompt_run: str,
    skill_run: str,
    combined_run: str,
    skill_path: str,
) -> None:
    scores: dict[str, float] = {}
    note = ""
    try:
        await _execute_eval_run(baseline_run)
        scores["baseline"] = _run_pass_rate(baseline_run)

        if prompt_run:
            await _patch_agent(agent_id, user, {"system_prompt": new_prompt})
            try:
                await _execute_eval_run(prompt_run)
            finally:
                await _patch_agent(agent_id, user, {"system_prompt": current_prompt})
            scores["prompt"] = _run_pass_rate(prompt_run)

        if skill_run:
            await _execute_eval_run(skill_run, skill_paths=[skill_path])
            scores["skill"] = _run_pass_rate(skill_run)

        if combined_run:
            await _patch_agent(agent_id, user, {"system_prompt": new_prompt})
            try:
                await _execute_eval_run(combined_run, skill_paths=[skill_path])
            finally:
                await _patch_agent(agent_id, user, {"system_prompt": current_prompt})
            scores["combined"] = _run_pass_rate(combined_run)

        if "prompt" in scores and "skill" in scores and "combined" in scores:
            if scores["combined"] < max(scores["prompt"], scores["skill"]) - 1e-9:
                note = "叠加后分数低于单项最优，Prompt 与技能可能存在规则冲突"

        priority = {"combined": 3, "skill": 2, "prompt": 1, "baseline": 0}
        best = max(scores, key=lambda key: (scores[key], priority.get(key, 0)))
        store.execute(
            "UPDATE evolve_experiments SET status = 'completed', baseline_score = ?,"
            " prompt_score = ?, skill_score = ?, combined_score = ?,"
            " recommendation = ?, note = ?, updated_at = ? WHERE id = ?",
            (
                scores.get("baseline", 0.0),
                scores.get("prompt", 0.0),
                scores.get("skill", 0.0),
                scores.get("combined", 0.0),
                best,
                note,
                store.now(),
                exp_id,
            ),
        )
    except Exception as exc:  # noqa: BLE001
        store.execute(
            "UPDATE evolve_experiments SET status = 'failed', note = ?, updated_at = ?"
            " WHERE id = ?",
            (f"评测失败：{exc}", store.now(), exp_id),
        )


@router.post("/agents/{agent_id}/evolve/combined")
async def evolve_combined(
    agent_id: str,
    background: BackgroundTasks,
    body: dict = Body(...),
    user: str = Depends(_user),
) -> dict[str, Any]:
    """一次跑四组对比，并用归因决定默认进化路径。

    ``path`` 可设为 auto / prompt / skill / both，用来手动指定进化路径。
    """
    dataset_id = str(body.get("dataset_id") or "").strip()
    path = str(body.get("path") or "auto").strip().lower()
    if path not in {"auto", "prompt", "skill", "both"}:
        raise HTTPException(400, "path must be one of auto/prompt/skill/both")
    if not dataset_id:
        raise HTTPException(400, "dataset_id is required")
    if not store.query_one("SELECT id FROM eval_datasets WHERE id = ?", (dataset_id,)):
        raise HTTPException(404, "dataset not found")
    count = store.query_one(
        "SELECT COUNT(*) AS n FROM eval_cases WHERE dataset_id = ?", (dataset_id,)
    )
    if not count or int(count["n"]) == 0:
        raise HTTPException(400, "该评测集还没有用例")

    _require_agent_access(agent_id, user)
    agent = await _get_agent(agent_id, user)
    data = agent.get("data") or {}
    current_prompt = str(data.get("system_prompt") or "")
    agent_name = str(data.get("name") or "")
    agent_config = {
        "name": agent_name,
        "system_prompt": current_prompt,
        "chat_config": data.get("chat_config") or {},
    }

    failures = store.query(
        "SELECT DISTINCT ON (r.case_id) r.case_id, r.input, r.expected, r.output"
        " FROM eval_results r JOIN eval_runs e ON e.id = r.run_id"
        " WHERE e.agent_id = ? AND e.dataset_id = ? AND r.passed = 0"
        " ORDER BY r.case_id, r.created_at DESC LIMIT 20",
        (agent_id, dataset_id),
    )
    if not failures:
        raise HTTPException(400, "还没有失败样例，先跑一次评测")
    dislikes = store.query(
        "SELECT comment FROM message_feedback WHERE agent_id = ? AND rating = 'down'"
        " AND comment <> '' ORDER BY created_at DESC LIMIT 10",
        (agent_id,),
    )

    credential_id = body.get("credential_id")
    model = body.get("model")
    attribution = await _attribute(user, failures, credential_id, model)
    prompt_cases = [failures[i - 1] for i in attribution["prompt"]]
    skill_cases = [failures[i - 1] for i in attribution["skill"]]

    resolved = path
    if path == "auto":
        if prompt_cases and skill_cases:
            resolved = "both"
        elif skill_cases:
            resolved = "skill"
        else:
            resolved = "prompt"

    new_prompt = ""
    prompt_version_id = ""
    if resolved in {"prompt", "both"}:
        new_prompt, prompt_reason = await _propose_prompt(
            user, current_prompt, prompt_cases or failures, dislikes, credential_id, model
        )
        if not new_prompt:
            raise HTTPException(502, "模型没有给出可用的系统提示词")
        prompt_version_id = store.new_id("ver")
        stamp = store.now()
        store.execute(
            "INSERT INTO agent_versions(id, agent_id, label, config, note, created_at,"
            " created_by, system_prompt, kind, status, source, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                prompt_version_id,
                agent_id,
                "组合进化 · Prompt 候选",
                json.dumps({**agent_config, "system_prompt": new_prompt}, ensure_ascii=False),
                prompt_reason,
                stamp,
                user,
                new_prompt,
                "candidate",
                "draft",
                "evolve",
                stamp,
            ),
        )

    skill_version_id = ""
    skill_path = ""
    resource_id = ""
    skill_name = ""
    if resolved in {"skill", "both"}:
        base_name, description, markdown = await _propose_skill(
            user,
            skill_cases or failures,
            credential_id,
            model,
            str(body.get("skill_name") or "evolved-skill"),
        )
        if not markdown:
            raise HTTPException(502, "模型没有给出可用的 SKILL.md")
        skill_name = _unique_skill_name(user, base_name)
        resource_id = _create_draft_skill(user, skill_name, description, markdown)
        skill_path = _skill_dir(resource_id)
        skill_version_id = store.new_id("sver")
        stamp = store.now()
        store.execute(
            "INSERT INTO skill_versions(id, skill_name, user_id, version, label, markdown,"
            " resource_id, status, note, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (
                skill_version_id,
                skill_name,
                user,
                _next_version(user, skill_name),
                "组合进化 · 技能候选",
                markdown,
                resource_id,
                "draft",
                description,
                stamp,
                stamp,
            ),
        )

    baseline_run = _create_eval_run_row(dataset_id, agent_id, agent_name, user)
    prompt_run = (
        _create_eval_run_row(dataset_id, agent_id, agent_name, user)
        if resolved in {"prompt", "both"}
        else ""
    )
    skill_run = (
        _create_eval_run_row(dataset_id, agent_id, agent_name, user)
        if resolved in {"skill", "both"}
        else ""
    )
    combined_run = (
        _create_eval_run_row(dataset_id, agent_id, agent_name, user)
        if resolved == "both"
        else ""
    )

    exp_id = store.new_id("exp")
    stamp = store.now()
    store.execute(
        "INSERT INTO evolve_experiments(id, agent_id, dataset_id, user_id, path, status,"
        " attribution, prompt_version_id, skill_version_id, baseline_run_id,"
        " prompt_run_id, skill_run_id, combined_run_id, created_at, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            exp_id,
            agent_id,
            dataset_id,
            user,
            resolved,
            "running",
            json.dumps(attribution, ensure_ascii=False),
            prompt_version_id,
            skill_version_id,
            baseline_run,
            prompt_run,
            skill_run,
            combined_run,
            stamp,
            stamp,
        ),
    )

    background.add_task(
        _run_combined_experiment,
        exp_id,
        agent_id,
        user,
        current_prompt,
        new_prompt,
        baseline_run,
        prompt_run,
        skill_run,
        combined_run,
        skill_path,
    )
    return {
        "experiment_id": exp_id,
        "resolved_path": resolved,
        "attribution": attribution,
        "new_prompt": new_prompt,
        "prompt_version_id": prompt_version_id,
        "skill_version_id": skill_version_id,
        "skill_name": skill_name,
        "resource_id": resource_id,
        "runs": {
            "baseline": baseline_run,
            "prompt": prompt_run,
            "skill": skill_run,
            "combined": combined_run,
        },
    }


@router.get("/evolve/experiments/{exp_id}")
async def get_experiment(exp_id: str, user: str = Depends(_user)) -> dict[str, Any]:
    row = store.query_one("SELECT * FROM evolve_experiments WHERE id = ?", (exp_id,))
    if not row:
        raise HTTPException(404, "experiment not found")
    row["attribution"] = _parse_json_block(row.get("attribution") or "")
    row["new_prompt"] = ""
    row["prompt_reason"] = ""
    row["skill_markdown"] = ""
    row["skill_name"] = ""
    row["skill_description"] = ""
    if row.get("prompt_version_id"):
        version = store.query_one(
            "SELECT config, note FROM agent_versions WHERE id = ?",
            (row["prompt_version_id"],),
        )
        if version:
            config = _parse_json_block(version.get("config") or "{}")
            row["new_prompt"] = str(config.get("system_prompt") or "")
            row["prompt_reason"] = str(version.get("note") or "")
    if row.get("skill_version_id"):
        version = store.query_one(
            "SELECT markdown, skill_name, note FROM skill_versions WHERE id = ?",
            (row["skill_version_id"],),
        )
        if version:
            row["skill_markdown"] = str(version.get("markdown") or "")
            row["skill_name"] = str(version.get("skill_name") or "")
            row["skill_description"] = str(version.get("note") or "")
    try:
        agent = await _get_agent(row["agent_id"], user)
        row["base_prompt"] = str((agent.get("data") or {}).get("system_prompt") or "")
    except HTTPException:
        row["base_prompt"] = ""
    return row


@router.get("/evolve/experiments")
def list_experiments(agent_id: str | None = None) -> dict[str, Any]:
    if agent_id:
        rows = store.query(
            "SELECT * FROM evolve_experiments WHERE agent_id = ? ORDER BY created_at DESC LIMIT 50",
            (agent_id,),
        )
    else:
        rows = store.query(
            "SELECT * FROM evolve_experiments ORDER BY created_at DESC LIMIT 50"
        )
    return {"experiments": rows}
