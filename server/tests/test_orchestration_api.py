# -*- coding: utf-8 -*-
"""编排引擎集成测试：需要本地后端（默认 127.0.0.1:8000）。

所有用例只用 template / aggregate / delay 节点，不调用真实模型，因此在无模型
配置的环境下也能稳定通过；服务不可达时整组跳过。
"""

from __future__ import annotations

import time
import uuid

import pytest

pytestmark = pytest.mark.integration


def _suffix() -> str:
    return uuid.uuid4().hex[:8]


def _poll_run(api, run_id, timeout=30.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        res = api.get(f"/platform/runs/{run_id}")
        assert res.status_code == 200, res.text
        data = res.json()
        if data["run"]["status"] in ("completed", "failed", "cancelled"):
            return data
        time.sleep(0.5)
    raise AssertionError(f"run {run_id} did not finish in {timeout}s")


def _make_template(api, name, payload):
    res = api.post(
        "/platform/templates",
        json={"name": name, "kind": "team", "description": "orchestration itest", "payload": payload},
    )
    assert res.status_code == 200, res.text
    return res.json()["id"]


def _delete_template(api, template_id):
    api.delete(f"/platform/templates/{template_id}")


# ─── AC-1: 图校验 ──────────────────────────────────────────────────────────────


def test_graph_validation_rejects_cycle(api):
    tid = None
    try:
        bad = {
            "mode": "orchestration",
            "graph": {
                "nodes": [{"id": "a", "type": "template"}, {"id": "b", "type": "template"}],
                "edges": [{"source": "a", "target": "b"}, {"source": "b", "target": "a"}],
            },
        }
        res = api.post(
            "/platform/templates",
            json={"name": f"bad-{_suffix()}", "kind": "team", "payload": bad},
        )
        assert res.status_code == 400, res.text
        # 合法图可保存
        good = {
            "mode": "orchestration",
            "graph": {
                "nodes": [{"id": "a", "type": "template", "config": {"template": "hi"}}],
                "edges": [],
            },
        }
        tid = _make_template(api, f"good-{_suffix()}", good)
        assert tid
    finally:
        if tid:
            _delete_template(api, tid)


# ─── AC-7: 运行持久化与查询 ────────────────────────────────────────────────────


def test_run_template_aggregate_end_to_end(api):
    tid = None
    try:
        payload = {
            "mode": "orchestration",
            "graph": {
                "nodes": [
                    {"id": "a", "type": "template", "config": {"template": "A:{{run.input.x}}"}},
                    {"id": "b", "type": "template", "config": {"template": "B:{{run.input.y}}"}},
                    {"id": "d", "type": "aggregate"},
                ],
                "edges": [
                    {"source": "a", "target": "d"},
                    {"source": "b", "target": "d"},
                ],
            },
        }
        tid = _make_template(api, f"e2e-{_suffix()}", payload)
        run = api.post(f"/platform/teams/{tid}/run", json={"input": {"x": "1", "y": "2"}})
        assert run.status_code == 200, run.text
        run_id = run.json()["run_id"]
        data = _poll_run(api, run_id)
        assert data["run"]["status"] == "completed", data["run"]
        node_map = {n["node_id"]: n for n in data["nodes"]}
        assert node_map["a"]["output"] == "A:1"
        assert node_map["b"]["output"] == "B:2"
        assert node_map["d"]["output"] == ["A:1", "B:2"]
        assert data["run"]["output"] == ["A:1", "B:2"]
        # 历史运行列表可查到
        listed = api.get(f"/platform/teams/{tid}/runs")
        assert listed.status_code == 200
        assert any(r["id"] == run_id for r in listed.json()["runs"])
    finally:
        if tid:
            _delete_template(api, tid)


# ─── AC-8: 重跑与取消 ──────────────────────────────────────────────────────────


def test_rerun_and_cancel(api):
    tid = None
    try:
        # delay(5s) → tail；给取消留时间窗口。
        payload = {
            "mode": "orchestration",
            "graph": {
                "nodes": [
                    {"id": "wait", "type": "delay", "config": {"seconds": 5}},
                    {"id": "tail", "type": "template", "config": {"template": "done"}},
                ],
                "edges": [{"source": "wait", "target": "tail"}],
            },
        }
        tid = _make_template(api, f"cancel-{_suffix()}", payload)

        # 取消：启动后立即取消，tail 应被跳过，运行终态 cancelled。
        run = api.post(f"/platform/teams/{tid}/run")
        run_id = run.json()["run_id"]
        time.sleep(0.5)
        cancel = api.post(f"/platform/runs/{run_id}/cancel")
        assert cancel.status_code == 200
        assert cancel.json()["cancelled"] is True
        data = _poll_run(api, run_id, timeout=20.0)
        assert data["run"]["status"] == "cancelled", data["run"]
        assert data["run"]["status"] != "running"
        node_map = {n["node_id"]: n for n in data["nodes"]}
        assert node_map["tail"]["status"] == "skipped"

        # 重跑：用同一模板（不带长 delay 的快速图）验证 rerun 产生新 run 并完成。
        fast_payload = {
            "mode": "orchestration",
            "graph": {
                "nodes": [{"id": "a", "type": "template", "config": {"template": "rerun-ok"}}],
                "edges": [],
            },
        }
        fast_tid = _make_template(api, f"rerun-{_suffix()}", fast_payload)
        try:
            first = api.post(f"/platform/teams/{fast_tid}/run").json()["run_id"]
            first_data = _poll_run(api, first)
            assert first_data["run"]["status"] == "completed"
            again = api.post(f"/platform/runs/{first}/rerun")
            assert again.status_code == 200
            new_id = again.json()["run_id"]
            assert new_id != first
            new_data = _poll_run(api, new_id)
            assert new_data["run"]["status"] == "completed"
            assert new_data["nodes"][0]["output"] == "rerun-ok"
        finally:
            _delete_template(api, fast_tid)
    finally:
        if tid:
            _delete_template(api, tid)


# ─── AC-9: 原生 Team 向后兼容 ──────────────────────────────────────────────────


def test_legacy_team_launch_unchanged(api):
    listed = api.get("/agent/")
    assert listed.status_code == 200
    agents = listed.json().get("agents") or []
    if not agents:
        pytest.skip("no agent available for legacy launch test")
    leader_id = str(agents[0].get("id"))

    tid = None
    try:
        payload = {
            "mode": "llm",
            "leader_agent_id": leader_id,
            "member_ids": [],
            "strategy": "sequential",
        }
        tid = _make_template(api, f"legacy-{_suffix()}", payload)
        # 列表 / 编辑回填不受影响
        lst = api.get("/platform/templates")
        assert lst.status_code == 200
        assert any(t["id"] == tid for t in lst.json()["templates"])
        upd = api.put(
            f"/platform/templates/{tid}",
            json={"name": f"legacy-{_suffix()}", "payload": payload},
        )
        assert upd.status_code == 200, upd.text
        # launch 仍返回 leader + session
        launch = api.post(f"/platform/teams/{tid}/launch")
        assert launch.status_code == 200, launch.text
        body = launch.json()
        assert body.get("leader_agent_id") == leader_id
        assert body.get("session_id")
    finally:
        if tid:
            _delete_template(api, tid)


def test_chat_run_requires_existing_run(api):
    """不存在的运行返回 404。"""
    res = api.post("/platform/runs/run_not_exist/chat", json={"message": "hi"})
    assert res.status_code == 404, res.text


def test_chat_run_rejects_run_without_agent_node(api):
    """没有智能体节点的运行无法续聊，应返回 400。"""
    tid = None
    try:
        tid = _make_template(
            api,
            f"chat-noagent-{_suffix()}",
            {
                "mode": "orchestration",
                "graph": {
                    "nodes": [
                        {
                            "id": "n_1",
                            "type": "template",
                            "label": "t",
                            "config": {"template": "hi"},
                        }
                    ],
                    "edges": [],
                },
            },
        )
        run = api.post(f"/platform/teams/{tid}/run", json={"input": {}})
        assert run.status_code == 200, run.text
        rid = run.json()["run_id"]
        _poll_run(api, rid)
        res = api.post(f"/platform/runs/{rid}/chat", json={"message": "追问"})
        assert res.status_code == 400, res.text
        assert "智能体" in res.text or "agent" in res.text.lower()
    finally:
        if tid:
            _delete_template(api, tid)
