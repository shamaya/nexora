# -*- coding: utf-8 -*-
"""自定义编排引擎核心（纯逻辑，无 LLM / 网络 / 数据库依赖）。

设计要点：
- 所有「会产生副作用」的动作（调 LLM、发 HTTP、落库）都不在本模块，而是通过
  ``executors`` 字典注入，使 ``run_graph`` 可用 fake executor 做单元测试。
- 纯函数：图校验、拓扑排序、变量渲染、安全条件求值。
- 执行模型：事件驱动并发。每个节点一个 asyncio 任务，等待上游完成事件；
  条件节点完成后动态激活 / 停用出边，实现分支路由；失败向上游之外传播为
  skipped。

本文件只依赖标准库，import 时不会连接任何服务。
"""

from __future__ import annotations

import ast
import asyncio
import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

# 节点类型全集。config 必填项见 _REQUIRED_CONFIG。
NODE_TYPES = ("agent", "template", "http", "condition", "aggregate", "loop", "delay")

# 状态机
S_PENDING = "pending"
S_RUNNING = "running"
S_COMPLETED = "completed"
S_FAILED = "failed"
S_SKIPPED = "skipped"

RUN_RUNNING = "running"
RUN_COMPLETED = "completed"
RUN_FAILED = "failed"
RUN_CANCELLED = "cancelled"

_TERMINAL = {S_COMPLETED, S_FAILED, S_SKIPPED}


class GraphError(Exception):
    """图相关错误基类。"""


class GraphCycleError(GraphError):
    """检测到环。"""


class ConditionError(GraphError):
    """条件表达式无法安全求值。"""


# ─── 数据模型 ──────────────────────────────────────────────────────────────────


@dataclass
class OrchestrationNode:
    id: str
    type: str
    label: str = ""
    config: dict[str, Any] = field(default_factory=dict)


@dataclass
class OrchestrationEdge:
    source: str
    target: str


@dataclass
class OrchestrationGraph:
    nodes: list[OrchestrationNode]
    edges: list[OrchestrationEdge] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "OrchestrationGraph":
        data = data or {}
        nodes = [
            OrchestrationNode(
                id=str(n.get("id") or ""),
                type=str(n.get("type") or ""),
                label=str(n.get("label") or ""),
                config=dict(n.get("config") or {}),
            )
            for n in (data.get("nodes") or [])
            if isinstance(n, dict)
        ]
        edges = [
            OrchestrationEdge(source=str(e.get("source") or ""), target=str(e.get("target") or ""))
            for e in (data.get("edges") or [])
            if isinstance(e, dict)
        ]
        return cls(nodes=nodes, edges=edges)

    def to_dict(self) -> dict[str, Any]:
        return {
            "nodes": [
                {"id": n.id, "type": n.type, "label": n.label, "config": n.config}
                for n in self.nodes
            ],
            "edges": [{"source": e.source, "target": e.target} for e in self.edges],
        }


@dataclass
class ExecutionResult:
    """executor 的返回值。"""

    output: Any = ""
    usage: dict[str, int] | None = None
    agent_id: str = ""
    session_id: str = ""
    warning: str = ""
    # condition 节点专用：被选中的下游目标节点 id；None 表示不过滤（全部激活）。
    selected_targets: list[str] | None = None


@dataclass
class NodeRunRecord:
    node_id: str
    type: str = ""
    label: str = ""
    status: str = S_PENDING
    input: Any = ""
    output: Any = ""
    error: str = ""
    warning: str = ""
    agent_id: str = ""
    session_id: str = ""
    usage: dict[str, int] | None = None
    started_at: str = ""
    finished_at: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "node_id": self.node_id,
            "type": self.type,
            "label": self.label,
            "status": self.status,
            "input": self.input,
            "output": self.output,
            "error": self.error,
            "warning": self.warning,
            "agent_id": self.agent_id,
            "session_id": self.session_id,
            "usage": self.usage,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }


@dataclass
class RunResult:
    status: str
    nodes: dict[str, NodeRunRecord] = field(default_factory=dict)
    output: Any = ""
    error: str = ""
    order: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "output": self.output,
            "error": self.error,
            "order": self.order,
            "nodes": [self.nodes[nid].to_dict() for nid in self.order if nid in self.nodes],
        }


# ─── 图校验与拓扑排序 ──────────────────────────────────────────────────────────

# (字段名, 期望类型)；str 类型还要求非空。
_REQUIRED_CONFIG: dict[str, list[tuple[str, type]]] = {
    "agent": [("agent_id", str)],
    # template 节点的 template 允许为空（输出空串），故不作为必填项。
    "template": [],
    "http": [("url", str)],
    "condition": [("expression", str)],
    "aggregate": [],
    "loop": [("source", str), ("target", str)],
    "delay": [],
}


def validate_graph(graph: OrchestrationGraph) -> list[str]:
    """返回错误列表；空列表表示合法。"""
    errors: list[str] = []
    if not graph.nodes:
        errors.append("图至少需要一个节点")
        return errors

    ids = [n.id for n in graph.nodes]
    if len(set(ids)) != len(ids):
        errors.append("节点 id 重复")
    id_set = set(ids)

    for edge in graph.edges:
        if edge.source not in id_set:
            errors.append(f"边的起点不存在: {edge.source}")
        if edge.target not in id_set:
            errors.append(f"边的终点不存在: {edge.target}")
        if edge.source == edge.target:
            errors.append(f"节点不能依赖自身: {edge.source}")

    for node in graph.nodes:
        if not node.id.strip():
            errors.append("存在空 id 的节点")
        if node.type not in NODE_TYPES:
            errors.append(f"节点 {node.id or '?'} 的类型非法: {node.type}")
            continue
        for fname, ftype in _REQUIRED_CONFIG.get(node.type, []):
            value = node.config.get(fname)
            missing = value is None
            if ftype is str and (not isinstance(value, str) or not value.strip()):
                missing = True
            if missing:
                errors.append(f"节点 {node.id} 缺少必填配置: {fname}")
        if node.type == "delay":
            seconds = node.config.get("seconds", 0)
            if not isinstance(seconds, (int, float)) or isinstance(seconds, bool):
                errors.append(f"节点 {node.id} 的 seconds 必须是数字")

    # 循环 target 不能是 loop 节点的祖先（否则隐含成环）。
    node_map = {n.id: n for n in graph.nodes}
    ancestors = _all_ancestors(graph)
    for node in graph.nodes:
        if node.type != "loop":
            continue
        target = node.config.get("target")
        if not target:
            continue
        if target not in node_map:
            errors.append(f"循环节点 {node.id} 的 target 不存在: {target}")
        elif target in ancestors.get(node.id, set()):
            errors.append(f"循环节点 {node.id} 的 target 不能是其祖先（会成环）: {target}")

    try:
        topo_sort(graph)
    except GraphCycleError:
        errors.append("图中存在环路")
    return errors


def _all_ancestors(graph: OrchestrationGraph) -> dict[str, set[str]]:
    """每个节点的祖先集合（反向可达）。"""
    reverse: dict[str, list[str]] = {n.id: [] for n in graph.nodes}
    for edge in graph.edges:
        # 悬空边（端点不在节点集）由 validate_graph 另行报错，这里跳过避免 KeyError。
        if edge.target in reverse and edge.source in reverse:
            reverse[edge.target].append(edge.source)
    ancestors: dict[str, set[str]] = {}
    for node in graph.nodes:
        seen: set[str] = set()
        stack = list(reverse[node.id])
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            stack.extend(reverse[cur])
        ancestors[node.id] = seen
    return ancestors


def topo_sort(graph: OrchestrationGraph) -> list[list[str]]:
    """Kahn 算法，返回分层列表；含环抛 GraphCycleError。"""
    ids = [n.id for n in graph.nodes]
    indegree = {nid: 0 for nid in ids}
    adjacency: dict[str, list[str]] = {nid: [] for nid in ids}
    id_set = set(ids)
    for edge in graph.edges:
        if edge.source not in id_set or edge.target not in id_set:
            continue  # 悬空边由 validate_graph 报错，这里忽略
        adjacency[edge.source].append(edge.target)
        indegree[edge.target] += 1

    remaining = set(ids)
    layers: list[list[str]] = []
    while remaining:
        layer = sorted(nid for nid in remaining if indegree[nid] == 0)
        if not layer:
            raise GraphCycleError("图中存在环路")
        layers.append(layer)
        for nid in layer:
            remaining.discard(nid)
            for target in adjacency[nid]:
                indegree[target] -= 1
    return layers


# ─── 变量渲染 ──────────────────────────────────────────────────────────────────

_VAR_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
_PATH_TOKEN_RE = re.compile(r"[^.\[\]]+|\[\d+\]")


def _parse_path(path: str) -> list[Any]:
    tokens: list[Any] = []
    for match in _PATH_TOKEN_RE.findall(path):
        if match.startswith("[") and match.endswith("]"):
            tokens.append(int(match[1:-1]))
        else:
            tokens.append(match)
    return tokens


def resolve_path(context: dict[str, Any], path: str) -> tuple[Any, bool]:
    """按点号 / 下标路径取值，返回 (值, 是否命中)。"""
    current: Any = context
    for token in _parse_path(path):
        if isinstance(token, int):
            if isinstance(current, (list, tuple)) and -len(current) <= token < len(current):
                current = current[token]
            else:
                return None, False
        elif isinstance(current, dict) and token in current:
            current = current[token]
        else:
            return None, False
    return current, True


def _stringify(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        try:
            return json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            return str(value)
    return str(value)


def render_template(text: Any, context: dict[str, Any], warnings: list[str] | None = None) -> Any:
    """把字符串里的 ``{{path}}`` 替换为 context 中的值；非字符串原样返回。

    未命中的变量替换为空串，并把警告追加到 warnings（若提供）。
    """
    if not isinstance(text, str):
        return text

    def replace(match: re.Match[str]) -> str:
        path = match.group(1).strip()
        value, ok = resolve_path(context, path)
        if not ok:
            if warnings is not None:
                warnings.append(f"变量未定义: {{{{{path}}}}}")
            return ""
        return _stringify(value)

    return _VAR_RE.sub(replace, text)


def render_value(obj: Any, context: dict[str, Any], warnings: list[str] | None = None) -> Any:
    """递归渲染 dict / list 中的所有字符串值。"""
    if isinstance(obj, str):
        return render_template(obj, context, warnings)
    if isinstance(obj, dict):
        return {key: render_value(val, context, warnings) for key, val in obj.items()}
    if isinstance(obj, list):
        return [render_value(item, context, warnings) for item in obj]
    return obj


def strip_var(path: str) -> str:
    """把 ``{{a.b}}`` 或 ``a.b`` 统一成纯路径 ``a.b``。"""
    return path.strip().removeprefix("{{").removesuffix("}}").strip()


# ─── 安全条件求值（手写递归下降，禁用 eval/exec）──────────────────────────────

_TOKEN_RE = re.compile(
    r"""
      \{\{\s*([^{}]+?)\s*\}\}   # 变量引用
    | '(?:[^'\\]|\\.)*'          # 单引号字符串
    | "(?:[^"\\]|\\.)*"          # 双引号字符串
    | \d+(?:\.\d+)?              # 数字
    | ==|!=|<=|>=|<|>            # 比较运算符
    | \b(?:and|or|not|true|false|null)\b
    | [()]
    """,
    re.VERBOSE,
)
_CMP_OPS = {"==", "!=", "<", ">", "<=", ">="}


def _tokenize(expression: str, context: dict[str, Any]) -> list[tuple[str, Any]]:
    tokens: list[tuple[str, Any]] = []
    pos = 0
    for match in _TOKEN_RE.finditer(expression):
        if match.start() > pos:
            gap = expression[pos:match.start()]
            if gap.strip():
                raise ConditionError(f"无法解析的片段: {gap!r}")
        pos = match.end()
        text = match.group(0)
        if text.startswith("{{"):
            value, ok = resolve_path(context, match.group(1).strip())
            tokens.append(("value", value if ok else None))
        elif text.startswith(("'", '"')):
            # ast.literal_eval 只解析字面量，安全且能正确处理中文与转义。
            tokens.append(("value", ast.literal_eval(text)))
        elif text in ("true",):
            tokens.append(("value", True))
        elif text == "false":
            tokens.append(("value", False))
        elif text == "null":
            tokens.append(("value", None))
        elif text.replace(".", "", 1).isdigit():
            tokens.append(("value", float(text) if "." in text else int(text)))
        elif text in _CMP_OPS:
            tokens.append(("cmp", text))
        elif text in ("and", "or", "not"):
            tokens.append((text, text))
        elif text == "(":
            tokens.append(("lp", "("))
        elif text == ")":
            tokens.append(("rp", ")"))
    if pos < len(expression) and expression[pos:].strip():
        raise ConditionError(f"无法解析的片段: {expression[pos:]!r}")
    return tokens


def eval_condition(expression: str, context: dict[str, Any]) -> bool:
    """安全求值布尔表达式。空表达式视为 True（恒通过）。"""
    if expression is None or not str(expression).strip():
        return True
    tokens = _tokenize(expression, context)
    parser = _ConditionParser(tokens)
    result = parser.parse()
    return bool(result)


class _ConditionParser:
    def __init__(self, tokens: list[tuple[str, Any]]) -> None:
        self.tokens = tokens
        self.pos = 0

    def peek(self) -> tuple[str, Any] | None:
        return self.tokens[self.pos] if self.pos < len(self.tokens) else None

    def next(self) -> tuple[str, Any]:
        token = self.tokens[self.pos]
        self.pos += 1
        return token

    def parse(self) -> Any:
        value = self.parse_or()
        if self.pos != len(self.tokens):
            raise ConditionError("表达式存在多余内容")
        return value

    def parse_or(self) -> Any:
        left = self.parse_and()
        while self.peek() and self.peek()[0] == "or":
            self.next()
            right = self.parse_and()
            left = bool(left) or bool(right)
        return left

    def parse_and(self) -> Any:
        left = self.parse_not()
        while self.peek() and self.peek()[0] == "and":
            self.next()
            right = self.parse_not()
            left = bool(left) and bool(right)
        return left

    def parse_not(self) -> Any:
        if self.peek() and self.peek()[0] == "not":
            self.next()
            return not bool(self.parse_not())
        return self.parse_comparison()

    def parse_comparison(self) -> Any:
        left = self.parse_primary()
        token = self.peek()
        if token and token[0] == "cmp":
            self.next()
            right = self.parse_primary()
            return self._compare(token[1], left, right)
        return left

    @staticmethod
    def _compare(op: str, left: Any, right: Any) -> bool:
        if op == "==":
            return left == right
        if op == "!=":
            return left != right
        # 排序比较仅允许同类数字或字符串，避免跨类型隐式转换的歧义。
        both_num = isinstance(left, (int, float)) and not isinstance(left, bool) and isinstance(
            right, (int, float)
        ) and not isinstance(right, bool)
        both_str = isinstance(left, str) and isinstance(right, str)
        if not (both_num or both_str):
            raise ConditionError(f"排序比较仅支持数字或字符串: {left!r} {op} {right!r}")
        if op == "<":
            return left < right
        if op == ">":
            return left > right
        if op == "<=":
            return left <= right
        if op == ">=":
            return left >= right
        raise ConditionError(f"未知比较符: {op}")

    def parse_primary(self) -> Any:
        token = self.peek()
        if token is None:
            raise ConditionError("表达式不完整")
        if token[0] == "lp":
            self.next()
            value = self.parse_or()
            closing = self.peek()
            if not closing or closing[0] != "rp":
                raise ConditionError("缺少右括号")
            self.next()
            return value
        if token[0] == "value":
            self.next()
            return token[1]
        raise ConditionError(f"意外的 token: {token!r}")


# ─── 运行时上下文 ──────────────────────────────────────────────────────────────


@dataclass
class RuntimeContext:
    """executor 与引擎之间的桥梁。纯数据访问，不产生副作用。"""

    context: dict[str, Any]
    warnings: list[str]
    node: OrchestrationNode
    records: dict[str, NodeRunRecord]
    active_edges: set[tuple[str, str]]
    incoming: dict[str, list[str]]
    run_body: Callable[[str, Any, int], Awaitable[ExecutionResult]]

    def render(self, text: Any) -> Any:
        return render_template(text, self.context, self.warnings)

    def render_value(self, obj: Any) -> Any:
        return render_value(obj, self.context, self.warnings)

    def resolve(self, path: str) -> Any:
        value, _ok = resolve_path(self.context, strip_var(path))
        return value

    def upstream_outputs(self) -> list[Any]:
        """已完成的活跃上游节点的输出（按声明顺序），aggregate 用。"""
        result = []
        for source in self.incoming.get(self.node.id, []):
            if (source, self.node.id) not in self.active_edges:
                continue
            if self.records[source].status == S_COMPLETED:
                result.append(self.records[source].output)
        return result

    async def run_loop_body(self, target_id: str, item: Any, index: int) -> ExecutionResult:
        return await self.run_body(target_id, item, index)


# ─── 纯 executor（不需要 router / 网络，可直接单测）────────────────────────────


async def _exec_template(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    return ExecutionResult(output=ctx.render(node.config.get("template", "")))


async def _exec_aggregate(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    outputs = ctx.upstream_outputs()
    template = node.config.get("template")
    if isinstance(template, str) and template.strip():
        extended = dict(ctx.context)
        extended["outputs"] = outputs
        extended["items"] = outputs
        return ExecutionResult(output=render_template(template, extended, ctx.warnings))
    return ExecutionResult(output=outputs)


async def _exec_condition(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    result = eval_condition(str(node.config.get("expression", "")), ctx.context)
    branches = node.config.get("branches") or {}
    selected: list[str] | None = None
    if isinstance(branches, dict) and branches:
        key = "true" if result else "false"
        chosen = branches.get(key)
        if not isinstance(chosen, list):
            chosen = branches.get("*")
        if isinstance(chosen, list):
            selected = [str(x) for x in chosen]
    return ExecutionResult(output=result, selected_targets=selected)


async def _exec_loop(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    source = strip_var(str(node.config.get("source", "")))
    target = str(node.config.get("target", ""))
    items = ctx.resolve(source)
    if not isinstance(items, list):
        raise GraphError(f"循环节点 {node.id} 的 source 不是列表: {source!r}")
    results: list[Any] = []
    for index, item in enumerate(items):
        body = await ctx.run_loop_body(target, item, index)
        if isinstance(body, ExecutionResult):
            if body.warning:
                ctx.warnings.append(body.warning)
            results.append(body.output)
        else:
            results.append(body)
    return ExecutionResult(output=results)


async def _exec_delay(node: OrchestrationNode, ctx: RuntimeContext) -> ExecutionResult:
    seconds = node.config.get("seconds", 0)
    if not isinstance(seconds, (int, float)) or isinstance(seconds, bool):
        seconds = 0
    await asyncio.sleep(max(0.0, float(seconds)))
    return ExecutionResult(output="")


def default_executors_pure() -> dict[str, Callable[..., Awaitable[ExecutionResult]]]:
    """不依赖外部服务的 executor；agent / http 由调用方注入。"""
    return {
        "template": _exec_template,
        "aggregate": _exec_aggregate,
        "condition": _exec_condition,
        "loop": _exec_loop,
        "delay": _exec_delay,
    }


# ─── 主执行器 ──────────────────────────────────────────────────────────────────


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S")


ExecutorFn = Callable[[OrchestrationNode, RuntimeContext], Awaitable[ExecutionResult]]
EventFn = Callable[[NodeRunRecord], None]
CancelFn = Callable[[], bool]


async def run_graph(
    graph: OrchestrationGraph,
    input_data: dict[str, Any] | None,
    executors: dict[str, ExecutorFn],
    *,
    env: dict[str, Any] | None = None,
    is_cancelled: CancelFn | None = None,
    on_event: EventFn | None = None,
) -> RunResult:
    """执行一张图，返回完整运行结果。

    - ``executors``：节点类型 → async 执行函数；未覆盖的类型运行时 failed。
    - ``env``：白名单环境变量，渲染为 ``{{env.X}}``。
    - ``is_cancelled``：返回 True 时，尚未开始的节点标记 skipped。
    - ``on_event``：节点状态变化时回调，用于落库（可选，测试时省略）。
    """
    errors = validate_graph(graph)
    if errors:
        raise GraphError("; ".join(errors))

    input_data = input_data or {}
    env = env or {}
    node_map = {n.id: n for n in graph.nodes}

    incoming: dict[str, list[str]] = {n.id: [] for n in graph.nodes}
    outgoing: dict[str, list[str]] = {n.id: [] for n in graph.nodes}
    for edge in graph.edges:
        incoming[edge.target].append(edge.source)
        outgoing[edge.source].append(edge.target)

    # 被循环节点引用的 target 不参与主流程调度，由 loop executor 逐项驱动。
    loop_targets: set[str] = set()
    for node in graph.nodes:
        if node.type == "loop":
            target = node.config.get("target")
            if isinstance(target, str) and target in node_map:
                loop_targets.add(target)

    layers = topo_sort(graph)
    topo_order = [nid for layer in layers for nid in layer]

    records: dict[str, NodeRunRecord] = {
        n.id: NodeRunRecord(node_id=n.id, type=n.type, label=n.label or n.id, input="")
        for n in graph.nodes
    }
    done_events: dict[str, asyncio.Event] = {n.id: asyncio.Event() for n in graph.nodes}
    active_edges: set[tuple[str, str]] = {(e.source, e.target) for e in graph.edges}

    context: dict[str, Any] = {"run": {"input": input_data}, "env": env}

    def emit(record: NodeRunRecord) -> None:
        if on_event is not None:
            try:
                on_event(record)
            except Exception:  # noqa: BLE001 - 落库失败不影响执行
                pass

    def cancelled() -> bool:
        return bool(is_cancelled and is_cancelled())

    async def run_body(target_id: str, item: Any, index: int) -> ExecutionResult:
        target = node_map[target_id]
        item_context = dict(context)
        item_context["loop"] = {"item": item, "index": index}
        warnings: list[str] = []
        body_ctx = RuntimeContext(
            context=item_context,
            warnings=warnings,
            node=target,
            records=records,
            active_edges=active_edges,
            incoming=incoming,
            run_body=run_body,
        )
        executor = executors.get(target.type)
        if executor is None:
            raise GraphError(f"未知节点类型: {target.type}")
        return await executor(target, body_ctx)

    async def run_node(node: OrchestrationNode) -> None:
        rec = records[node.id]
        try:
            if cancelled():
                _skip(rec, "运行已取消", emit, done_events[node.id])
                return
            # 等所有上游（含非活跃）到终态，确保条件分支已判定。
            sources = incoming[node.id]
            if sources:
                await asyncio.gather(*[done_events[s].wait() for s in sources])
            if cancelled():
                _skip(rec, "运行已取消", emit, done_events[node.id])
                return

            active_in = [s for s in sources if (s, node.id) in active_edges]
            states = [records[s].status for s in active_in]

            if sources:
                # 非根节点：依赖上游判定。根节点（sources 为空）无条件执行。
                if any(st == S_FAILED for st in states):
                    _skip(rec, "上游节点失败", emit, done_events[node.id])
                    return
                completed_in = [s for s in active_in if records[s].status == S_COMPLETED]
                # active_in 为空 = 所有入边被条件停用；无完成上游 = 分支未选中 → 跳过。
                if not active_in or not completed_in:
                    _skip(rec, "分支未被选中", emit, done_events[node.id])
                    return
            # 根节点，或存在已完成的活跃上游 → 执行。

            # 真正执行。
            rec.status = S_RUNNING
            rec.started_at = _now()
            rec.input = _snapshot_input(node, context)
            emit(rec)

            warnings: list[str] = []
            ctx = RuntimeContext(
                context=context,
                warnings=warnings,
                node=node,
                records=records,
                active_edges=active_edges,
                incoming=incoming,
                run_body=run_body,
            )
            try:
                executor = executors.get(node.type)
                if executor is None:
                    raise GraphError(f"未知节点类型: {node.type}")
                result = await executor(node, ctx)
            except Exception as exc:  # noqa: BLE001 - 节点异常转化为 failed，不拖垮进程
                rec.status = S_FAILED
                rec.error = str(exc)[:1000]
                rec.finished_at = _now()
                emit(rec)
                return

            rec.output = result.output
            rec.usage = result.usage
            rec.agent_id = result.agent_id
            rec.session_id = result.session_id
            rec.warning = result.warning or ("; ".join(warnings) if warnings else "")
            rec.status = S_COMPLETED
            rec.finished_at = _now()
            context[node.id] = {"output": result.output}

            # condition：取消未选中分支的出边。
            if node.type == "condition" and result.selected_targets is not None:
                chosen = set(result.selected_targets)
                for tgt in outgoing[node.id]:
                    if tgt not in chosen:
                        active_edges.discard((node.id, tgt))

            emit(rec)
            done_events[node.id].set()
        finally:
            # 统一出口：确保进入 run_node 的节点一定到达终态并发布事件，其下游不会
            # 永久等待。对 loop 节点，无论 completed / failed / skipped，都终结其
            # target（target 不参与主调度，否则它的 done_event 永不 set）。
            if rec.status not in _TERMINAL:
                rec.status = S_FAILED
                rec.error = rec.error or "节点执行异常"
                if not rec.finished_at:
                    rec.finished_at = _now()
                emit(rec)
            # 本节点事件必须在所有路径都发布：skip / failed / completed 都可能有
            # 下游在 wait()，漏掉会导致整图挂起。
            done_events[node.id].set()
            _finalize_loop_target(node, rec, records, context, emit, done_events)

    schedulable = [n for n in graph.nodes if n.id not in loop_targets]
    await asyncio.gather(*[run_node(n) for n in schedulable])

    # 计算运行终态与最终输出。
    if any(r.status == S_FAILED for r in records.values()):
        status = RUN_FAILED
        error = "; ".join(
            f"{r.node_id}: {r.error}" for r in records.values() if r.status == S_FAILED
        )
    else:
        status = RUN_COMPLETED
        error = ""

    # 最终输出 = 出口节点（无出边的已完成节点）的 output；多个则取列表。
    exits = [
        nid
        for nid in topo_order
        if not outgoing[nid] and records[nid].status == S_COMPLETED
    ]
    if len(exits) == 1:
        final_output = records[exits[0]].output
    elif exits:
        final_output = [records[nid].output for nid in exits]
    else:
        final_output = ""

    return RunResult(
        status=status,
        nodes=records,
        output=final_output,
        error=error,
        order=topo_order,
    )


def _skip(
    record: NodeRunRecord, reason: str, emit: EventFn, event: asyncio.Event
) -> None:
    record.status = S_SKIPPED
    record.error = reason
    record.finished_at = _now()
    emit(record)
    event.set()


def _finalize_loop_target(
    node: OrchestrationNode,
    loop_record: NodeRunRecord,
    records: dict[str, NodeRunRecord],
    context: dict[str, Any],
    emit: EventFn,
    done_events: dict[str, asyncio.Event],
) -> None:
    """循环节点到达终态后，把其 target 也置为终态并发布事件。

    target 不参与主调度（由 loop executor 逐项驱动），主流程不会 set 它的
    done_event。因此 loop 无论 completed / failed / skipped，都必须在这里终结
    target，否则 target 的下游会在 ``done_events[target]`` 上永久等待，导致
    整图挂起、run 卡在 running、后台任务泄漏。target 的终态与 loop 对齐。
    """
    if node.type != "loop":
        return
    target = node.config.get("target")
    if not isinstance(target, str) or target not in records:
        return
    target_rec = records[target]
    target_rec.finished_at = _now()
    if loop_record.status == S_COMPLETED:
        target_rec.status = S_COMPLETED
        target_rec.output = loop_record.output
        target_rec.warning = "由循环节点驱动执行"
        context[target] = {"output": loop_record.output}
    elif loop_record.status == S_FAILED:
        target_rec.status = S_FAILED
        target_rec.error = loop_record.error or "循环体执行失败"
    else:
        target_rec.status = S_SKIPPED
        target_rec.error = loop_record.error or "循环节点未执行"
    emit(target_rec)
    done_events[target].set()


def _snapshot_input(node: OrchestrationNode, context: dict[str, Any]) -> dict[str, Any]:
    """记录节点执行时的输入快照（渲染后的 config + 可用上游输出），便于排错。"""
    rendered = render_value(node.config, context)
    return {"type": node.type, "config": rendered}
