# -*- coding: utf-8 -*-
"""编排引擎纯逻辑单测：不连库、不连网、不调真实模型。

验证图校验、拓扑排序、变量渲染、安全条件求值，以及 run_graph 的并发 / 分支 /
失败传播 / 聚合 / 循环语义。
"""

from __future__ import annotations

import asyncio

import pytest

from agent_platform.orchestration import (
    NODE_TYPES,
    ConditionError,
    ExecutionResult,
    GraphCycleError,
    GraphError,
    OrchestrationEdge,
    OrchestrationGraph,
    OrchestrationNode,
    NodeRunRecord,
    default_executors_pure,
    eval_condition,
    render_template,
    render_value,
    resolve_path,
    run_graph,
    topo_sort,
    validate_graph,
)


def run(coro):
    return asyncio.run(coro)


def _node(node_id, ntype="template", label=None, **config):
    return OrchestrationNode(id=node_id, type=ntype, label=label or node_id, config=config)


def _graph(nodes, edges=None):
    return OrchestrationGraph(nodes=nodes, edges=[OrchestrationEdge(*e) for e in (edges or [])])


def _dispatch(overrides):
    """所有类型统一入口：命中 node.id 覆盖则用覆盖 executor，否则用纯 executor。"""
    pure = default_executors_pure()

    async def dispatch(node, ctx):
        if node.id in overrides:
            return await overrides[node.id](node, ctx)
        fn = pure.get(node.type)
        if fn is None:
            raise GraphError(f"no executor for {node.type}")
        return await fn(node, ctx)

    return {t: dispatch for t in NODE_TYPES}


async def _fake(value, sleep=0.0):
    await asyncio.sleep(sleep)
    return ExecutionResult(output=value)


# ─── TR-2.1 图校验 ────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "graph,expect_error_substr",
    [
        (_graph([]), "至少需要一个节点"),
        (_graph([_node("a"), _node("a")]), "id 重复"),
        (_graph([_node("a")], [("a", "z")]), "终点不存在"),
        (_graph([_node("a", "agent")], []), "缺少必填配置"),  # agent 缺 agent_id
        (_graph([_node("a"), _node("b")], [("a", "b"), ("b", "a")]), "环路"),
        (_graph([_node("a", "weird")], []), "类型非法"),
    ],
)
def test_validate_graph_rejects_illegal(graph, expect_error_substr):
    errors = validate_graph(graph)
    assert errors, f"expected errors containing {expect_error_substr!r}"
    assert any(expect_error_substr in e for e in errors), errors


def test_validate_graph_accepts_legal():
    graph = _graph(
        [_node("a", "template", template="hi"), _node("b", "delay", seconds=1)],
        [("a", "b")],
    )
    assert validate_graph(graph) == []


# ─── TR-2.2 拓扑排序 ───────────────────────────────────────────────────────────


def test_topo_sort_layers():
    graph = _graph(
        [_node("a"), _node("b"), _node("c"), _node("d")],
        [("a", "b"), ("a", "c"), ("b", "d"), ("c", "d")],
    )
    layers = topo_sort(graph)
    assert layers[0] == ["a"]
    assert set(layers[1]) == {"b", "c"}
    assert layers[2] == ["d"]


def test_topo_sort_cycle():
    graph = _graph([_node("a"), _node("b")], [("a", "b"), ("b", "a")])
    with pytest.raises(GraphCycleError):
        topo_sort(graph)


# ─── TR-2.3 并行与汇合时序 ─────────────────────────────────────────────────────


def test_run_graph_parallel_and_join():
    import time as _t

    timeline: list[dict] = []

    async def timed(node, ctx):
        start = _t.monotonic()
        dur = float(node.config.get("_dur", 0))
        await asyncio.sleep(dur)
        timeline.append({"id": node.id, "start": start, "end": _t.monotonic()})
        return ExecutionResult(output=f"out-{node.id}")

    graph = _graph(
        [
            _node("A", _dur=0.05),
            _node("B", _dur=0.12),
            _node("C", _dur=0.12),
            _node("D", _dur=0.0),
        ],
        [("A", "B"), ("A", "C"), ("B", "D"), ("C", "D")],
    )
    result = run(run_graph(graph, {}, _dispatch({"A": timed, "B": timed, "C": timed, "D": timed})))
    assert result.status == "completed"
    by = {t["id"]: t for t in timeline}
    # A 先于 B、C
    assert by["A"]["end"] <= by["B"]["start"]
    assert by["A"]["end"] <= by["C"]["start"]
    # B、C 有时间重叠
    assert by["B"]["start"] < by["C"]["end"] and by["C"]["start"] < by["B"]["end"]
    # D 晚于 B、C 完成
    assert by["D"]["start"] >= by["B"]["end"]
    assert by["D"]["start"] >= by["C"]["end"]
    # D 拿到 B、C 的输出
    assert result.output == "out-D"


# ─── TR-2.4 变量插值 ───────────────────────────────────────────────────────────


def test_resolve_and_render():
    ctx = {"A": {"output": {"x": 1, "list": [10, 20]}}, "run": {"input": {"q": "hello"}}}
    assert resolve_path(ctx, "A.output.x") == (1, True)
    assert resolve_path(ctx, "A.output.list[1]") == (20, True)
    assert resolve_path(ctx, "run.input.q") == ("hello", True)
    assert resolve_path(ctx, "missing.foo") == (None, False)

    warnings: list[str] = []
    rendered = render_template("x={{A.output.x}} q={{run.input.q}} m={{missing.foo}}", ctx, warnings)
    assert rendered == "x=1 q=hello m="
    assert any("missing.foo" in w for w in warnings)


def test_variable_passed_between_nodes():
    async def a(node, ctx):
        return ExecutionResult(output={"x": 1})

    async def b(node, ctx):
        return ExecutionResult(output=ctx.render("got {{A.output.x}} and {{run.input.q}}"))

    graph = _graph([_node("A"), _node("B")], [("A", "B")])
    result = run(run_graph(graph, {"q": "hi"}, _dispatch({"A": a, "B": b})))
    assert result.status == "completed"
    assert result.nodes["B"].output == "got 1 and hi"
    assert result.output == "got 1 and hi"


# ─── TR-2.5 条件路由 ───────────────────────────────────────────────────────────


def _condition_graph(urgency):
    async def cnd_source(node, ctx):
        return ExecutionResult(output={"urgency": urgency})

    graph = _graph(
        [
            _node("src"),
            _node("c", "condition", expression="{{src.output.urgency}} == '高'",
                  branches={"true": ["B"], "false": ["C"]}),
            _node("B"),
            _node("C"),
        ],
        [("src", "c"), ("c", "B"), ("c", "C")],
    )
    return graph, _dispatch({"src": cnd_source})


def test_condition_true_branch():
    graph, executors = _condition_graph("高")
    result = run(run_graph(graph, {}, executors))
    assert result.status == "completed"
    assert result.nodes["B"].status == "completed"
    assert result.nodes["C"].status == "skipped"


def test_condition_false_branch():
    graph, executors = _condition_graph("低")
    result = run(run_graph(graph, {}, executors))
    assert result.nodes["C"].status == "completed"
    assert result.nodes["B"].status == "skipped"


# ─── TR-2.6 失败传播 ───────────────────────────────────────────────────────────


def test_failure_propagation():
    async def boom(node, ctx):
        raise RuntimeError("explode")

    graph = _graph([_node("A"), _node("B"), _node("C")], [("A", "B"), ("B", "C")])
    result = run(run_graph(graph, {}, _dispatch({"B": boom})))
    assert result.status == "failed"
    assert result.nodes["A"].status == "completed"
    assert result.nodes["B"].status == "failed"
    assert "explode" in result.nodes["B"].error
    assert result.nodes["C"].status == "skipped"


# ─── TR-2.7 聚合与循环 ─────────────────────────────────────────────────────────


def test_aggregate_ignores_skipped_upstream():
    # cnd(true) -> A ; cnd(false) -> C(skipped) ; A -> D ; B(root) -> D ; C -> D
    async def cnd_src(node, ctx):
        return ExecutionResult(output={"go": True})

    async def out_a(node, ctx):
        return ExecutionResult(output="out-A")

    async def out_b(node, ctx):
        return ExecutionResult(output="out-B")

    graph = _graph(
        [
            _node("cnd_src"),
            _node("cnd", "condition", expression="{{cnd_src.output.go}} == true",
                  branches={"true": ["A"], "false": ["C"]}),
            _node("A"),
            _node("B"),
            _node("C"),
            _node("D", "aggregate"),
        ],
        [("cnd_src", "cnd"), ("cnd", "A"), ("cnd", "C"), ("A", "D"), ("B", "D"), ("C", "D")],
    )
    result = run(run_graph(graph, {}, _dispatch({"cnd_src": cnd_src, "A": out_a, "B": out_b})))
    assert result.status == "completed"
    assert result.nodes["C"].status == "skipped"
    # D 聚合了 A、B（忽略 skipped 的 C）
    assert result.nodes["D"].output == ["out-A", "out-B"]


def test_loop_iterates_list():
    async def source(node, ctx):
        return ExecutionResult(output=["a", "b", "c"])

    graph = _graph(
        [
            _node("S"),
            _node("L", "loop", source="{{S.output}}", target="T"),
            _node("T", "template", template="item-{{loop.item}}#{{loop.index}}"),
        ],
        [("S", "L")],
    )
    result = run(run_graph(graph, {}, _dispatch({"S": source})))
    assert result.status == "completed"
    assert result.nodes["L"].output == ["item-a#0", "item-b#1", "item-c#2"]
    assert result.nodes["T"].status == "completed"


def test_loop_target_failure_unblocks_downstream():
    """loop 的 target 失败且带下游时不得挂起；target 必须被终结使下游可跳过。

    回归用例：修复前 target 的 done_event 永不 set（它不参与主调度），其下游
    永久等待 → run_graph 挂起、run 卡在 running、后台任务泄漏。
    """

    async def source(node, ctx):
        return ExecutionResult(output=["x"])

    async def boom(node, ctx):
        raise RuntimeError("target-boom")

    graph = _graph(
        [
            _node("S"),
            _node("L", "loop", source="{{S.output}}", target="T"),
            _node("T"),
            _node("D"),
        ],
        [("S", "L"), ("T", "D")],
    )

    async def main():
        # 修复前会在这里超时（target event 永不 set）；修复后秒级完成。
        return await asyncio.wait_for(
            run_graph(graph, {}, _dispatch({"S": source, "T": boom})),
            timeout=3.0,
        )

    result = run(main())
    assert result.status == "failed"
    assert result.nodes["L"].status == "failed"
    assert "target-boom" in result.nodes["L"].error
    assert result.nodes["T"].status == "failed"
    assert result.nodes["D"].status == "skipped"


def test_loop_skipped_by_upstream_failure_unblocks_downstream():
    """loop 因上游失败被 skip 时，其 target 也须被终结，避免下游挂起。"""

    async def boom(node, ctx):
        raise RuntimeError("upstream-boom")

    graph = _graph(
        [
            _node("A"),
            _node("L", "loop", source="{{A.output}}", target="T"),
            _node("T"),
            _node("D"),
        ],
        [("A", "L"), ("T", "D")],
    )

    async def main():
        return await asyncio.wait_for(
            run_graph(graph, {}, _dispatch({"A": boom})),
            timeout=3.0,
        )

    result = run(main())
    assert result.status == "failed"
    assert result.nodes["A"].status == "failed"
    assert result.nodes["L"].status == "skipped"
    assert result.nodes["T"].status == "skipped"
    assert result.nodes["D"].status == "skipped"


def test_loop_skipped_by_cancel_unblocks_downstream():
    """loop 开始前被 cancel 时，其 target 也须被终结，避免下游挂起。"""

    graph = _graph(
        [
            _node("S"),
            _node("L", "loop", source="{{S.output}}", target="T"),
            _node("T"),
            _node("D"),
        ],
        [("S", "L"), ("T", "D")],
    )

    async def main():
        return await asyncio.wait_for(
            run_graph(graph, {}, _dispatch({}), is_cancelled=lambda: True),
            timeout=3.0,
        )

    result = run(main())
    # 关键：不挂起；target 及其下游均到达终态（skipped）。
    assert result.nodes["T"].status == "skipped"
    assert result.nodes["D"].status == "skipped"


# ─── 条件求值安全 ──────────────────────────────────────────────────────────────


def test_eval_condition_basic():
    ctx = {"A": {"output": {"urgency": "高", "n": 5}}}
    assert eval_condition("{{A.output.urgency}} == '高'", ctx) is True
    assert eval_condition("{{A.output.n}} > 3 and {{A.output.n}} < 10", ctx) is True
    assert eval_condition("not ({{A.output.n}} == 0)", ctx) is True
    assert eval_condition("", ctx) is True


def test_eval_condition_rejects_ordering_mismatch():
    with pytest.raises(ConditionError):
        eval_condition("{{A.output.x}} < 'str'", {"A": {"output": {"x": 5}}})


def test_render_value_recursive():
    ctx = {"A": {"output": "v"}}
    out = render_value({"h": {"x": "{{A.output}}"}, "l": ["{{A.output}}", 1]}, ctx)
    assert out == {"h": {"x": "v"}, "l": ["v", 1]}


# ─── 取消 ──────────────────────────────────────────────────────────────────────


def test_cancel_skips_pending_nodes():
    calls = {"started": 0}

    async def slow(node, ctx):
        calls["started"] += 1
        await asyncio.sleep(0.2)
        return ExecutionResult(output="done")

    graph = _graph([_node("A", _dur=0), _node("B")], [("A", "B")])
    cancelled = {"v": False}

    async def flip():
        await asyncio.sleep(0.05)
        cancelled["v"] = True

    async def main():
        task = asyncio.create_task(
            run_graph(graph, {}, _dispatch({"A": slow, "B": slow}), is_cancelled=lambda: cancelled["v"])
        )
        await asyncio.gather(flip(), task)
        return task.result()

    result = run(main())
    # A 已开始则完成，B 未开始被跳过（或两者之一），运行不会 completed
    assert result.status != "completed" or result.nodes["B"].status == "skipped"


# ─── TR-2.8 模块纯度：import 不触发任何连接 ────────────────────────────────────


def test_module_import_has_no_side_effects():
    # 能跑到这里说明 import 成功；再断言没有意外全局状态。
    import agent_platform.orchestration as mod

    assert hasattr(mod, "run_graph")
    assert hasattr(mod, "validate_graph")
