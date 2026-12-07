import {
	Background,
	Controls,
	Handle,
	MiniMap,
	Position,
	ReactFlow,
	addEdge,
	useEdgesState,
	useNodesState,
	type Connection,
	type Edge,
	type Node,
	type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
	ArrowLeft,
	ChevronRight,
	Copy,
	Eye,
	History,
	LayoutGrid,
	MousePointerClick,
	Play,
	Plus,
	RefreshCw,
	Save,
	Send,
	Square,
	Trash2,
	Wand2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';

import { platformApi } from '@/api';
import type {
	NodeRunStatus,
	OrchestrationGraph,
	OrchestrationInput,
	OrchestrationInputType,
	OrchestrationNode,
	OrchestrationNodeType,
	RunStatus,
	TeamRunDetail,
	TeamRunSummary,
} from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useAgents } from '@/hooks/useAgents';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';
import { NodeConfigPanel, NODE_TYPE_ORDER, type VarOption } from './NodeConfigPanel';

interface OrchNodeData extends Record<string, unknown> {
	label: string;
	nodeType: OrchestrationNodeType;
	config: Record<string, unknown>;
	status?: NodeRunStatus | null;
}

type OrchFlowNode = Node<OrchNodeData, 'orch'>;

const TERMINAL: RunStatus[] = ['completed', 'failed', 'cancelled'];

function formatValue(value: unknown): string {
	if (value === undefined || value === null || value === '') return '—';
	try {
		return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function defaultConfig(type: OrchestrationNodeType): Record<string, unknown> {
	switch (type) {
		case 'agent':
			return { agent_id: '', prompt: '', model: '' };
		case 'template':
			return { template: '' };
		case 'http':
			return { method: 'GET', url: '', headers: {}, body: '', fail_on_error: true };
		case 'condition':
			return { expression: '', branches: {} };
		case 'aggregate':
			return { template: '' };
		case 'loop':
			return { source: '', target: '' };
		case 'delay':
			return { seconds: 1 };
		default:
			return {};
	}
}

function statusDotClass(status: NodeRunStatus | null | undefined): string {
	switch (status) {
		case 'completed':
			return 'bg-emerald-500';
		case 'failed':
			return 'bg-red-500';
		case 'running':
			return 'bg-amber-500 animate-pulse';
		case 'skipped':
			return 'bg-muted-foreground/40';
		default:
			return 'bg-muted-foreground/30';
	}
}

function StatusNode({ data, selected }: NodeProps) {
	const { t } = useTranslation();
	const status = (data.status ?? null) as NodeRunStatus | null;
	const nodeType = String(data.nodeType ?? 'template') as OrchestrationNodeType;
	const label = String(data.label ?? '');
	const border =
		status === 'completed'
			? 'border-emerald-500/60'
			: status === 'failed'
				? 'border-red-500/60'
				: status === 'running'
					? 'border-amber-500/70'
					: 'border-border';
	return (
		<div
			className={cn(
				'min-w-[150px] max-w-[200px] rounded-lg border-2 bg-card px-3 py-2 text-xs shadow-sm',
				border,
				selected && 'ring-2 ring-brand',
			)}
		>
			<Handle
				type="target"
				position={Position.Left}
				className="!size-2 !border-0 !bg-muted-foreground/50"
			/>
			<div className="flex items-center gap-1.5">
				<span className={cn('size-2 shrink-0 rounded-full', statusDotClass(status))} />
				<span className="truncate font-medium">{label || '未命名'}</span>
			</div>
			<div className="mt-0.5 text-[10px] text-muted-foreground">
				{t(`teamsPage.workbench.type.${nodeType}`)}
			</div>
			<Handle
				type="source"
				position={Position.Right}
				className="!size-2 !border-0 !bg-brand"
			/>
		</div>
	);
}

const nodeTypes = { orch: StatusNode };

/** Kahn 分层布局，为缺少坐标的节点补全位置，也用于「自动布局」。 */
function computeLayout(
	ids: string[],
	edges: Array<{ source: string; target: string }>,
): Record<string, { x: number; y: number }> {
	const indegree = new Map(ids.map((id) => [id, 0]));
	const adjacency = new Map(ids.map((id) => [id, [] as string[]]));
	for (const e of edges) {
		if (!indegree.has(e.source) || !indegree.has(e.target)) continue;
		adjacency.get(e.source)!.push(e.target);
		indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
	}
	const layers: string[][] = [];
	let queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0);
	const placed = new Set<string>();
	while (queue.length) {
		layers.push(queue);
		queue.forEach((id) => placed.add(id));
		const next: string[] = [];
		for (const id of queue) {
			for (const to of adjacency.get(id) ?? []) {
				indegree.set(to, (indegree.get(to) ?? 0) - 1);
				if ((indegree.get(to) ?? 0) === 0 && !placed.has(to)) next.push(to);
			}
		}
		queue = next;
	}
	for (const id of ids) {
		if (!placed.has(id)) {
			if (layers.length === 0) layers.push([]);
			layers[layers.length - 1].push(id);
		}
	}
	const pos: Record<string, { x: number; y: number }> = {};
	layers.forEach((layer, li) => {
		layer.forEach((id, ii) => {
			pos[id] = { x: 80 + li * 260, y: 80 + ii * 130 };
		});
	});
	return pos;
}

/** 判断新增边是否会造成环（含自连）。 */
function createsCycle(
	edges: Array<{ source: string; target: string }>,
	source: string,
	target: string,
): boolean {
	if (source === target) return true;
	const adjacency = new Map<string, string[]>();
	for (const e of edges) {
		if (!adjacency.has(e.source)) adjacency.set(e.source, []);
		adjacency.get(e.source)!.push(e.target);
	}
	const seen = new Set<string>();
	const stack = [target];
	while (stack.length) {
		const cur = stack.pop()!;
		if (cur === source) return true;
		if (seen.has(cur)) continue;
		seen.add(cur);
		for (const next of adjacency.get(cur) ?? []) stack.push(next);
	}
	return false;
}

function collectAncestors(
	nodeId: string,
	edges: Array<{ source: string; target: string }>,
): string[] {
	const reverse = new Map<string, string[]>();
	for (const e of edges) {
		if (!reverse.has(e.target)) reverse.set(e.target, []);
		reverse.get(e.target)!.push(e.source);
	}
	const seen = new Set<string>();
	const stack = [nodeId];
	while (stack.length) {
		const cur = stack.pop()!;
		for (const prev of reverse.get(cur) ?? []) {
			if (!seen.has(prev)) {
				seen.add(prev);
				stack.push(prev);
			}
		}
	}
	return [...seen];
}

export default function OrchestrationWorkbench() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { templateId } = useParams<{ templateId?: string }>();
	const isNew = !templateId || templateId === 'new';
	const { agents } = useAgents();

	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [inputs, setInputs] = useState<OrchestrationInput[]>([]);
	const [loading, setLoading] = useState(!isNew);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [dirty, setDirty] = useState(false);

	const [nodes, setNodes, onNodesChange] = useNodesState<OrchFlowNode>([]);
	const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

	const [runOpen, setRunOpen] = useState(false);
	const [runValues, setRunValues] = useState<Record<string, unknown>>({});
	const [starting, setStarting] = useState(false);
	const [runId, setRunId] = useState<string | null>(null);
	const [runDetail, setRunDetail] = useState<TeamRunDetail | null>(null);
	const [resultOpen, setResultOpen] = useState(false);
	const autoOpenedRun = useRef<string | null>(null);
	const [chatMessages, setChatMessages] = useState<
		Array<{ role: 'user' | 'assistant'; content: string }>
	>([]);
	const [chatInput, setChatInput] = useState('');
	const [chatSending, setChatSending] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [history, setHistory] = useState<TeamRunSummary[]>([]);
	const [historyLoading, setHistoryLoading] = useState(false);

	const timer = useRef<number | null>(null);

	// ─── 加载已有模板 ─────────────────────────────────────────────────────────
	useEffect(() => {
		if (isNew) return;
		let cancelled = false;
		setLoading(true);
		platformApi.templates
			.list()
			.then((res) => {
				if (cancelled) return;
				const tpl = res.templates.find((item) => item.id === templateId);
				if (!tpl) {
					setError(t('teamsPage.workbench.notFound'));
					return;
				}
				setName(tpl.name);
				setDescription(tpl.description ?? '');
				const graph = (tpl.payload?.graph ?? { nodes: [], edges: [] }) as OrchestrationGraph;
				const graphNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
				const graphEdges = Array.isArray(graph.edges) ? graph.edges : [];
				setInputs(Array.isArray(graph.inputs) ? graph.inputs : []);
				const layout = computeLayout(
					graphNodes.map((n) => n.id),
					graphEdges,
				);
				setNodes(
					graphNodes.map((n) => ({
						id: n.id,
						type: 'orch' as const,
						position: n.position ?? layout[n.id] ?? { x: 80, y: 80 },
						data: {
							label: n.label ?? '',
							nodeType: n.type,
							config: n.config ?? {},
							status: null,
						},
					})),
				);
				setEdges(
					graphEdges.map((e) => ({
						id: `${e.source}->${e.target}`,
						source: e.source,
						target: e.target,
					})),
				);
			})
			.catch((e) => setError((e as Error).message))
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [isNew, templateId, setEdges, setNodes, t]);

	// ─── 画布变更 ─────────────────────────────────────────────────────────────
	const onConnect = useCallback(
		(connection: Connection) => {
			if (!connection.source || !connection.target) return;
			if (createsCycle(edges, connection.source, connection.target)) {
				toast.error(t('teamsPage.workbench.cycleBlocked'));
				return;
			}
			setEdges((eds) =>
				addEdge(
					{ ...connection, id: `${connection.source}->${connection.target}` },
					eds,
				),
			);
			setDirty(true);
		},
		[edges, setEdges, t],
	);

	// ─── 节点操作 ─────────────────────────────────────────────────────────────
	const genId = () => {
		const existing = new Set(nodes.map((n) => n.id));
		let i = nodes.length + 1;
		while (existing.has(`n_${i}`)) i += 1;
		return `n_${i}`;
	};

	const addNode = (type: OrchestrationNodeType) => {
		const id = genId();
		const index = nodes.length;
		const position = {
			x: 120 + (index % 4) * 240,
			y: 100 + Math.floor(index / 4) * 140,
		};
		setNodes((cur) => [
			...cur,
			{
				id,
				type: 'orch' as const,
				position,
				data: {
					label: t(`teamsPage.workbench.type.${type}`),
					nodeType: type,
					config: defaultConfig(type),
					status: null,
				},
			},
		]);
		setSelectedId(id);
		setDirty(true);
	};

	const updateNodeData = (id: string, patch: Partial<OrchNodeData>) =>
		setNodes((cur) =>
			cur.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)),
		);

	const updateNodeConfig = (id: string, key: string, value: unknown) =>
		setNodes((cur) =>
			cur.map((n) =>
				n.id === id
					? { ...n, data: { ...n.data, config: { ...n.data.config, [key]: value } } }
					: n,
			),
		);

	const deleteNode = (id: string) => {
		setNodes((cur) => cur.filter((n) => n.id !== id));
		setEdges((cur) => cur.filter((e) => e.source !== id && e.target !== id));
		setSelectedId((cur) => (cur === id ? null : cur));
		setDirty(true);
	};

	const autoLayout = () => {
		const layout = computeLayout(
			nodes.map((n) => n.id),
			edges.map((e) => ({ source: e.source, target: e.target })),
		);
		setNodes((cur) => cur.map((n) => ({ ...n, position: layout[n.id] ?? n.position })));
		setDirty(true);
	};

	// ─── 业务节点视图 ─────────────────────────────────────────────────────────
	const businessNodes = useMemo<OrchestrationNode[]>(
		() =>
			nodes.map((n) => ({
				id: n.id,
				type: n.data.nodeType,
				label: String(n.data.label ?? ''),
				config: n.data.config ?? {},
				position: n.position,
			})),
		[nodes],
	);

	const selectedNode = useMemo(
		() => businessNodes.find((n) => n.id === selectedId) ?? null,
		[businessNodes, selectedId],
	);

	const statusMap = useMemo(() => {
		const map: Record<string, NodeRunStatus> = {};
		runDetail?.nodes.forEach((n) => {
			map[n.node_id] = n.status;
		});
		return map;
	}, [runDetail]);

	const displayNodes = useMemo(
		() =>
			nodes.map((n) => ({
				...n,
				data: { ...n.data, status: statusMap[n.id] ?? null },
			})),
		[nodes, statusMap],
	);

	const edgePairs = useMemo(
		() => edges.map((e) => ({ source: e.source, target: e.target })),
		[edges],
	);

	const variables = useMemo<VarOption[]>(() => {
		if (!selectedNode) return [];
		const list: VarOption[] = [];
		for (const inp of inputs) {
			list.push({
				label: t('teamsPage.workbench.varRunInput', {
					name: inp.label || inp.name,
				}),
				value: `{{run.input.${inp.name}}}`,
			});
		}
		const ancestors = collectAncestors(selectedNode.id, edgePairs);
		for (const id of ancestors) {
			const up = businessNodes.find((n) => n.id === id);
			list.push({
				label: t('teamsPage.workbench.varUpstream', { name: up?.label || id }),
				value: `{{${id}.output}}`,
			});
		}
		const loopOwner = businessNodes.find(
			(n) => n.type === 'loop' && n.config?.target === selectedNode.id,
		);
		if (loopOwner) {
			list.push({ label: t('teamsPage.workbench.varLoopItem'), value: '{{loop.item}}' });
			list.push({ label: t('teamsPage.workbench.varLoopIndex'), value: '{{loop.index}}' });
		}
		list.push({ label: t('teamsPage.workbench.varEnv'), value: '{{env.NAME}}' });
		return list;
	}, [businessNodes, edgePairs, inputs, selectedNode, t]);

	const upstreamIds = useMemo(
		() =>
			selectedNode
				? edges.filter((e) => e.target === selectedNode.id).map((e) => e.source)
				: [],
		[edges, selectedNode],
	);

	/** 替换预览上下文：输入参数默认值 + 最近一次运行的输入与节点输出。 */
	const previewContext = useMemo<Record<string, unknown>>(() => {
		const defaults: Record<string, unknown> = {};
		for (const inp of inputs) {
			if (inp.default !== undefined) defaults[inp.name] = inp.default;
			else if (inp.type === 'number') defaults[inp.name] = 0;
			else if (inp.type === 'boolean') defaults[inp.name] = false;
			else defaults[inp.name] = '';
		}
		const runInput = (runDetail?.run.input ?? {}) as Record<string, unknown>;
		const ctx: Record<string, unknown> = {
			run: { input: { ...defaults, ...runInput } },
			env: {},
		};
		runDetail?.nodes.forEach((n) => {
			ctx[n.node_id] = { output: n.output };
		});
		return ctx;
	}, [inputs, runDetail]);

	const selectedRunRecord = useMemo(
		() =>
			selectedId
				? (runDetail?.nodes.find((n) => n.node_id === selectedId) ?? null)
				: null,
		[runDetail, selectedId],
	);

	// ─── 保存与运行 ───────────────────────────────────────────────────────────
	const buildGraph = (): OrchestrationGraph => ({
		nodes: businessNodes,
		edges: businessNodes.length
			? edges.map((e) => ({ source: e.source, target: e.target }))
			: [],
		inputs,
	});

	const persist = async (): Promise<string | null> => {
		if (!name.trim()) {
			toast.error(t('teamsPage.requiredName'));
			return null;
		}
		if (businessNodes.length === 0) {
			toast.error(t('teamsPage.orch.graphRequired'));
			return null;
		}
		const payload = { mode: 'orchestration', graph: buildGraph() };
		if (!isNew && templateId) {
			await platformApi.templates.update(templateId, {
				name: name.trim(),
				description: description.trim(),
				payload,
			});
			setDirty(false);
			return templateId;
		}
		const res = await platformApi.templates.create({
			name: name.trim(),
			kind: 'team',
			description: description.trim(),
			payload,
		});
		setDirty(false);
		navigate(`/teams/orchestrate/${res.id}`, { replace: true });
		return res.id;
	};

	const handleSave = async () => {
		if (saving) return;
		setSaving(true);
		try {
			const id = await persist();
			if (id) toast.success(t('teamsPage.workbench.saved'));
		} catch (e) {
			toast.error((e as Error).message);
		} finally {
			setSaving(false);
		}
	};

	const openRunDialog = () => {
		const initial: Record<string, unknown> = {};
		for (const inp of inputs) {
			if (inp.default !== undefined) {
				initial[inp.name] = inp.default;
			} else if (inp.type === 'number') {
				initial[inp.name] = 0;
			} else if (inp.type === 'boolean') {
				initial[inp.name] = false;
			} else if (inp.type === 'json') {
				initial[inp.name] = '';
			} else {
				initial[inp.name] = '';
			}
		}
		setRunValues(initial);
		setRunOpen(true);
	};

	const startRun = async () => {
		if (starting) return;
		setStarting(true);
		try {
			const id = await persist();
			if (!id) return;
			const input: Record<string, unknown> = {};
			for (const inp of inputs) {
				const raw = runValues[inp.name];
				if (inp.type === 'json') {
					if (typeof raw === 'string' && raw.trim()) {
						try {
							input[inp.name] = JSON.parse(raw);
						} catch {
							toast.error(t('teamsPage.workbench.invalidInput', { name: inp.name }));
							return;
						}
					}
				} else if (raw !== undefined && raw !== '') {
					input[inp.name] = raw;
				}
			}
			const res = await platformApi.teams.run(id, { input });
			setRunOpen(false);
			setRunDetail(null);
			setRunId(res.run_id);
		} catch (e) {
			toast.error((e as Error).message);
		} finally {
			setStarting(false);
		}
	};

	// 运行轮询
	useEffect(() => {
		if (!runId) return;
		let stopped = false;
		const tick = async () => {
			try {
				const detail = await platformApi.runs.get(runId);
				if (stopped) return;
				setRunDetail(detail);
				if (TERMINAL.includes(detail.run.status)) return;
			} catch {
				// 忽略单次失败，继续轮询
			}
			if (!stopped) timer.current = window.setTimeout(tick, 1500);
		};
		void tick();
		return () => {
			stopped = true;
			if (timer.current) window.clearTimeout(timer.current);
		};
	}, [runId]);

	// 运行进入终态时自动打开结果抽屉，避免用户找不到结果。
	useEffect(() => {
		const id = runDetail?.run.id;
		const status = runDetail?.run.status;
		if (!id || !status) return;
		if (TERMINAL.includes(status) && autoOpenedRun.current !== id) {
			autoOpenedRun.current = id;
			setResultOpen(true);
		}
	}, [runDetail]);

	const cancelRun = async () => {
		if (!runId) return;
		try {
			await platformApi.runs.cancel(runId);
			const detail = await platformApi.runs.get(runId);
			setRunDetail(detail);
		} catch (e) {
			toast.error((e as Error).message);
		}
	};

	const openHistory = async () => {
		if (isNew || !templateId) return;
		setHistoryOpen(true);
		setHistoryLoading(true);
		try {
			const res = await platformApi.teams.runs(templateId);
			setHistory(res.runs);
		} catch (e) {
			toast.error((e as Error).message);
		} finally {
			setHistoryLoading(false);
		}
	};

	/** 在工作台内联查看某次历史运行的结果。 */
	const openHistoryRun = async (id: string) => {
		setHistoryOpen(false);
		try {
			const detail = await platformApi.runs.get(id);
			setRunDetail(detail);
			setRunId(id);
			setResultOpen(true);
		} catch (e) {
			toast.error((e as Error).message);
		}
	};

	// 切换运行记录时清空续聊内容。
	useEffect(() => {
		setChatMessages([]);
		setChatInput('');
	}, [runDetail?.run.id]);

	const hasAgentNode = useMemo(
		() => runDetail?.nodes.some((n) => n.type === 'agent' && n.session_id) ?? false,
		[runDetail],
	);

	const sendChat = async () => {
		const text = chatInput.trim();
		if (!text || chatSending || !runDetail) return;
		setChatSending(true);
		const next = [...chatMessages, { role: 'user' as const, content: text }];
		setChatMessages(next);
		setChatInput('');
		try {
			const res = await platformApi.runs.chat(runDetail.run.id, text);
			setChatMessages([...next, { role: 'assistant' as const, content: res.reply }]);
		} catch (e) {
			toast.error((e as Error).message);
		} finally {
			setChatSending(false);
		}
	};

	const copyText = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			toast.success(t('teamsPage.workbench.copied'));
		} catch {
			toast.error(t('teamsPage.workbench.copyFailed'));
		}
	};

	// ─── 输入参数编辑 ─────────────────────────────────────────────────────────
	const addInput = () => {
		const index = inputs.length + 1;
		let base = `param_${index}`;
		const existing = new Set(inputs.map((i) => i.name));
		while (existing.has(base)) base = `${base}_x`;
		setInputs((cur) => [
			...cur,
			{ name: base, label: '', type: 'string', default: '', required: false },
		]);
		setDirty(true);
	};

	const updateInput = (index: number, patch: Partial<OrchestrationInput>) => {
		setInputs((cur) => cur.map((it, i) => (i === index ? { ...it, ...patch } : it)));
		setDirty(true);
	};

	const removeInput = (index: number) => {
		setInputs((cur) => cur.filter((_, i) => i !== index));
		setDirty(true);
	};

	const runStatus = runDetail?.run.status ?? null;
	const running = runStatus === 'running';

	if (loading) {
		return (
			<div className="flex h-full items-center justify-center">
				<Spinner />
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col">
			{/* 顶栏 */}
			<div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
				<Button variant="ghost" size="icon-sm" onClick={() => navigate('/teams')}>
					<ArrowLeft />
				</Button>
				<Input
					value={name}
					onChange={(e) => {
						setName(e.target.value);
						setDirty(true);
					}}
					placeholder={t('teamsPage.workbench.namePlaceholder')}
					className="h-8 w-56 text-sm font-medium"
				/>
				{dirty ? (
					<Badge variant="outline" className="text-[10px]">
						{t('teamsPage.workbench.unsaved')}
					</Badge>
				) : null}
				{runStatus ? (
					<Badge variant={runStatus === 'failed' ? 'destructive' : 'secondary'}>
						{t(`teamsPage.workbench.runStatus.${runStatus}`)}
					</Badge>
				) : null}

				<div className="ml-auto flex items-center gap-2">
					{runDetail ? (
						<Button size="sm" variant="outline" onClick={() => setResultOpen(true)}>
							<Eye />
							{t('teamsPage.workbench.viewResult')}
						</Button>
					) : null}
					{!isNew ? (
						<Button size="sm" variant="outline" onClick={() => void openHistory()}>
							<History />
							{t('teamsPage.run.history')}
						</Button>
					) : null}
					<Button
						size="sm"
						variant={dirty ? 'default' : 'outline'}
						disabled={saving}
						onClick={() => void handleSave()}
					>
						{saving ? <Spinner /> : <Save />}
						{t('teamsPage.workbench.save')}
					</Button>
					{running ? (
						<Button size="sm" variant="destructive" onClick={() => void cancelRun()}>
							<Square />
							{t('teamsPage.run.cancel')}
						</Button>
					) : (
						<Button size="sm" onClick={openRunDialog}>
							<Play />
							{t('teamsPage.workbench.run')}
						</Button>
					)}
				</div>
			</div>

			{error ? (
				<div className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
					{error}
				</div>
			) : null}

			<div className="flex min-h-0 flex-1">
				{/* 左：节点面板 / 输入参数 */}
				<aside className="flex w-60 shrink-0 flex-col border-r bg-card">
					<Tabs defaultValue="nodes" className="flex min-h-0 flex-1 flex-col">
						<div className="shrink-0 border-b px-2 py-1.5">
							<TabsList className="w-full">
								<TabsTrigger value="nodes" className="flex-1 text-xs">
									{t('teamsPage.workbench.tabNodes')}
								</TabsTrigger>
								<TabsTrigger value="inputs" className="flex-1 text-xs">
									{t('teamsPage.workbench.tabInputs')}
								</TabsTrigger>
							</TabsList>
						</div>

						<TabsContent value="nodes" className="mt-0 flex min-h-0 flex-1 flex-col">
							<div className="flex flex-col gap-1 border-b p-2">
								<span className="text-[11px] font-medium text-muted-foreground">
									{t('teamsPage.workbench.addNode')}
								</span>
								<div className="grid grid-cols-2 gap-1">
									{NODE_TYPE_ORDER.map((type) => (
										<Button
											key={type}
											variant="outline"
											size="sm"
											className="h-7 justify-start gap-1 px-2 text-[11px] font-normal"
											onClick={() => addNode(type)}
										>
											<Plus className="size-3" />
											<span className="truncate">
												{t(`teamsPage.workbench.type.${type}`)}
											</span>
										</Button>
									))}
								</div>
							</div>
							<div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
								{nodes.length === 0 ? (
									<p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
										{t('teamsPage.workbench.emptyHint')}
									</p>
								) : (
									nodes.map((n) => (
										<button
											key={n.id}
											type="button"
											onClick={() => setSelectedId(n.id)}
											className={cn(
												'flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-[11px] transition-colors',
												selectedId === n.id
													? 'border-brand bg-brand/10'
													: 'border-transparent hover:bg-muted',
											)}
										>
											<span
												className={cn(
													'size-2 shrink-0 rounded-full',
													statusDotClass(statusMap[n.id]),
												)}
											/>
											<span className="min-w-0 flex-1 truncate font-medium">
												{String(n.data.label ?? '') || n.id}
											</span>
											<code className="shrink-0 text-[10px] text-muted-foreground">
												{n.id}
											</code>
										</button>
									))
								)}
							</div>
							<div className="shrink-0 border-t p-2">
								<Button
									variant="outline"
									size="sm"
									className="h-7 w-full gap-1 text-[11px] font-normal"
									onClick={autoLayout}
								>
									<LayoutGrid className="size-3" />
									{t('teamsPage.workbench.autoLayout')}
								</Button>
							</div>
						</TabsContent>

						<TabsContent value="inputs" className="mt-0 flex min-h-0 flex-1 flex-col">
							<div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2">
								<p className="text-[11px] text-muted-foreground">
									{t('teamsPage.workbench.inputsHint')}
								</p>
								{inputs.length === 0 ? (
									<p className="rounded-md border border-dashed p-3 text-center text-[11px] text-muted-foreground">
										{t('teamsPage.workbench.noInputs')}
									</p>
								) : (
									inputs.map((inp, index) => (
										<div
											key={index}
											className="flex flex-col gap-1 rounded-md border p-2"
										>
											<div className="flex items-center gap-1">
												<Input
													value={inp.name}
													onChange={(e) =>
														updateInput(index, {
															name: e.target.value.replace(/[^a-zA-Z0-9_]/g, ''),
														})
													}
													placeholder={t('teamsPage.workbench.inputName')}
													className="h-7 flex-1 font-mono text-[11px]"
												/>
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-muted-foreground hover:text-destructive"
													onClick={() => removeInput(index)}
												>
													<Trash2 className="size-3.5" />
												</Button>
											</div>
											<div className="flex items-center gap-1">
												<Input
													value={inp.label ?? ''}
													onChange={(e) =>
														updateInput(index, { label: e.target.value })
													}
													placeholder={t('teamsPage.workbench.inputLabel')}
													className="h-7 flex-1 text-[11px]"
												/>
												<Select
													value={inp.type}
													onValueChange={(v) =>
														updateInput(index, {
															type: v as OrchestrationInputType,
														})
													}
												>
													<SelectTrigger className="h-7 w-24 text-[11px]">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														{(['string', 'number', 'boolean', 'json'] as const).map(
															(ty) => (
																<SelectItem
																	key={ty}
																	value={ty}
																	className="text-xs"
																>
																	{ty}
																</SelectItem>
															),
														)}
													</SelectContent>
												</Select>
											</div>
										</div>
									))
								)}
							</div>
							<div className="shrink-0 border-t p-2">
								<Button
									variant="outline"
									size="sm"
									className="h-7 w-full gap-1 text-[11px] font-normal"
									onClick={addInput}
								>
									<Plus className="size-3" />
									{t('teamsPage.workbench.addInput')}
								</Button>
							</div>
						</TabsContent>
					</Tabs>
				</aside>

				{/* 中：画布 */}
				<div className="relative min-w-0 flex-1 bg-muted/30">
					<ReactFlow
						nodes={displayNodes}
						edges={edges}
						nodeTypes={nodeTypes}
						onNodesChange={onNodesChange}
						onEdgesChange={onEdgesChange}
						onConnect={onConnect}
						onNodeDragStop={() => setDirty(true)}
						onNodeClick={(_, node) => setSelectedId(node.id)}
						onPaneClick={() => setSelectedId(null)}
						fitView
						proOptions={{ hideAttribution: true }}
					>
						<Background gap={16} />
						<Controls showInteractive={false} />
						<MiniMap pannable zoomable className="!rounded-md border !bg-card shadow-sm" />
					</ReactFlow>
					{nodes.length === 0 ? (
						<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
							<div className="rounded-lg border border-dashed bg-card/80 px-4 py-3 text-center text-xs text-muted-foreground">
								<Wand2 className="mx-auto mb-1 size-5" />
								{t('teamsPage.workbench.emptyHint')}
							</div>
						</div>
					) : null}
				</div>

				{/* 右：配置面板 */}
				<aside className="flex w-80 shrink-0 flex-col border-l bg-card">
					{selectedNode ? (
						<NodeConfigPanel
							node={selectedNode}
							allNodes={businessNodes}
							agents={agents.map((a) => ({ id: a.id, name: a.data.name }))}
							variables={variables}
							upstreamIds={upstreamIds}
							previewContext={previewContext}
							runRecord={selectedRunRecord}
							onChange={(patch) =>
								updateNodeData(selectedNode.id, {
									label: String(patch.label ?? ''),
								})
							}
							onConfig={(key, value) => updateNodeConfig(selectedNode.id, key, value)}
							onDelete={() => deleteNode(selectedNode.id)}
						/>
					) : (
						<div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
							<div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
								<MousePointerClick className="size-4" />
							</div>
							<p className="max-w-[14rem] text-xs leading-relaxed text-muted-foreground">
								{t('teamsPage.workbench.selectNode')}
							</p>
						</div>
					)}
				</aside>
			</div>

			{/* 运行参数弹窗 */}
			<Dialog open={runOpen} onOpenChange={setRunOpen}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>{t('teamsPage.workbench.run')}</DialogTitle>
						<DialogDescription>
							{t('teamsPage.workbench.runDescription')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
						{inputs.length === 0 ? (
							<p className="text-xs text-muted-foreground">
								{t('teamsPage.workbench.noInputsRunHint')}
							</p>
						) : (
							inputs.map((inp) => (
								<div key={inp.name} className="flex flex-col gap-1">
									<Label className="text-xs font-medium">
										{inp.label || inp.name}
										<code className="ml-1 text-[10px] text-muted-foreground">
											{inp.name}
										</code>
									</Label>
									{inp.type === 'boolean' ? (
										<label className="flex items-center gap-2 text-xs">
											<Checkbox
												checked={runValues[inp.name] === true}
												onCheckedChange={(c) =>
													setRunValues((s) => ({ ...s, [inp.name]: c === true }))
												}
											/>
											{t('teamsPage.workbench.trueLabel')}
										</label>
									) : inp.type === 'json' ? (
										<Textarea
											value={String(runValues[inp.name] ?? '')}
											onChange={(e) =>
												setRunValues((s) => ({
													...s,
													[inp.name]: e.target.value,
												}))
											}
											placeholder='{"key":"value"}'
											rows={3}
											className="font-mono text-xs"
										/>
									) : (
										<Input
											type={inp.type === 'number' ? 'number' : 'text'}
											value={String(runValues[inp.name] ?? '')}
											onChange={(e) =>
												setRunValues((s) => ({
													...s,
													[inp.name]:
														inp.type === 'number'
															? Number(e.target.value)
															: e.target.value,
												}))
											}
											className="h-8 text-xs"
										/>
									)}
								</div>
							))
						)}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setRunOpen(false)}>
							{t('teamsPage.cancel')}
						</Button>
						<Button disabled={starting} onClick={() => void startRun()}>
							{starting ? <Spinner /> : <Play />}
							{t('teamsPage.run.confirmRun')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 运行历史 */}
			<Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
				<DialogContent className="sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>{t('teamsPage.run.history')}</DialogTitle>
						<DialogDescription>{t('teamsPage.workbench.historyHint')}</DialogDescription>
					</DialogHeader>
					<div className="max-h-[60vh] overflow-y-auto">
						{historyLoading ? (
							<div className="flex justify-center py-8">
								<Spinner />
							</div>
						) : history.length === 0 ? (
							<p className="py-8 text-center text-xs text-muted-foreground">
								{t('teamsPage.run.noRuns')}
							</p>
						) : (
							<div className="flex flex-col divide-y">
								{history.map((run) => (
									<button
										key={run.id}
										type="button"
										onClick={() => void openHistoryRun(run.id)}
										className="flex items-center gap-3 px-2 py-2 text-left text-xs hover:bg-muted"
									>
										<Badge variant="secondary" className="shrink-0">
											{t(`teamsPage.workbench.runStatus.${run.status}`)}
										</Badge>
										<span className="flex-1 truncate font-mono text-muted-foreground">
											{run.id}
										</span>
										<span className="tabular-nums text-muted-foreground">
											{run.started_at}
										</span>
									</button>
								))}
							</div>
						)}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setHistoryOpen(false)}>
							{t('teamsPage.close')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 运行状态条 */}
			{runDetail ? (
				<button
					type="button"
					onClick={() => setResultOpen(true)}
					className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-left text-[11px] text-muted-foreground hover:bg-muted"
				>
					<RefreshCw className={cn('size-3', running && 'animate-spin')} />
					<span className="font-mono">{runDetail.run.id}</span>
					<span>{t(`teamsPage.workbench.runStatus.${runDetail.run.status}`)}</span>
					<span className="ml-auto flex items-center gap-1 text-brand">
						{t('teamsPage.workbench.viewResult')}
						<ChevronRight className="size-3" />
					</span>
				</button>
			) : null}

			{/* 运行结果抽屉 */}
			<Sheet open={resultOpen} onOpenChange={setResultOpen}>
				<SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-lg">
					<SheetHeader className="border-b">
						<SheetTitle>{t('teamsPage.workbench.resultTitle')}</SheetTitle>
						<SheetDescription className="flex items-center gap-2">
							<Badge
								variant={runDetail?.run.status === 'failed' ? 'destructive' : 'secondary'}
							>
								{runDetail
									? t(`teamsPage.workbench.runStatus.${runDetail.run.status}`)
									: '—'}
							</Badge>
							<code className="text-[11px]">{runDetail?.run.id}</code>
						</SheetDescription>
					</SheetHeader>
					<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
						<div className="flex flex-col gap-1">
							<span className="text-xs font-medium">
								{t('teamsPage.workbench.resultInput')}
							</span>
							<pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-[11px] break-all whitespace-pre-wrap">
								{formatValue(runDetail?.run.input)}
							</pre>
						</div>
						<div className="flex flex-col gap-1">
							<div className="flex items-center gap-2">
								<span className="text-xs font-medium">
									{t('teamsPage.workbench.resultOutput')}
								</span>
								<Button
									variant="ghost"
									size="icon-sm"
									className="text-muted-foreground"
									title={t('teamsPage.workbench.copy')}
									onClick={() => void copyText(formatValue(runDetail?.run.output))}
								>
									<Copy className="size-3.5" />
								</Button>
								{runDetail ? (
									<Button
										variant="ghost"
										className="ml-auto h-6 px-2 text-[11px] font-normal text-brand"
										onClick={() => {
											setResultOpen(false);
											navigate(`/teams/runs/${runDetail.run.id}`);
										}}
									>
										{t('teamsPage.workbench.openFullDetail')}
										<ChevronRight className="size-3" />
									</Button>
								) : null}
							</div>
							{running ? (
								<div className="flex items-center gap-2 text-[11px] text-muted-foreground">
									<Spinner />
									{t('teamsPage.workbench.runningHint')}
								</div>
							) : (
								<pre className="max-h-60 overflow-auto rounded-md bg-muted p-2 text-[11px] break-all whitespace-pre-wrap">
									{formatValue(runDetail?.run.output)}
								</pre>
							)}
						</div>
						<div className="flex flex-col gap-1">
							<span className="text-xs font-medium">
								{t('teamsPage.workbench.resultNodes')}
							</span>
							<div className="flex flex-col divide-y rounded-md border">
								{(runDetail?.nodes ?? []).map((n) => (
									<details key={n.node_id} className="group px-2 py-1.5">
										<summary className="flex cursor-pointer list-none items-center gap-2 text-[11px]">
											<span
												className={cn('size-2 rounded-full', statusDotClass(n.status))}
											/>
											<span className="font-medium">{n.label || n.node_id}</span>
											<code className="text-[10px] text-muted-foreground">
												{n.node_id}
											</code>
											<Badge variant="outline" className="ml-auto text-[10px]">
												{t(`teamsPage.workbench.nodeStatus.${n.status}`)}
											</Badge>
											<ChevronRight className="size-3 text-muted-foreground transition-transform group-open:rotate-90" />
										</summary>
										<div className="mt-1.5 flex flex-col gap-1">
											<span className="text-[10px] text-muted-foreground">
												{t('teamsPage.run.nodeInput')}
											</span>
											<pre className="max-h-32 overflow-auto rounded bg-muted p-1.5 text-[10px] break-all whitespace-pre-wrap">
												{formatValue(n.input)}
											</pre>
											<span className="text-[10px] text-muted-foreground">
												{t('teamsPage.run.nodeOutput')}
											</span>
											<pre className="max-h-40 overflow-auto rounded bg-muted p-1.5 text-[10px] break-all whitespace-pre-wrap">
												{formatValue(n.output)}
											</pre>
											{n.error ? (
												<>
													<span className="text-[10px] text-muted-foreground">
														{t('teamsPage.run.error')}
													</span>
													<pre className="rounded bg-red-50 p-1.5 text-[10px] break-all whitespace-pre-wrap text-destructive dark:bg-red-950">
														{n.error}
													</pre>
												</>
											) : null}
										</div>
									</details>
								))}
							</div>
						</div>
					</div>
					{hasAgentNode ? (
						<div className="flex flex-col gap-2 rounded-md border p-2">
							<span className="text-xs font-medium">
								{t('teamsPage.workbench.chatTitle')}
							</span>
							<div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
								{chatMessages.length === 0 ? (
									<p className="text-[11px] text-muted-foreground">
										{t('teamsPage.workbench.chatHint')}
									</p>
								) : (
									chatMessages.map((m, i) => (
										<div
											key={i}
											className={cn(
												'max-w-[85%] rounded-lg px-2 py-1 text-[11px] break-words whitespace-pre-wrap',
												m.role === 'user'
													? 'self-end bg-brand/10'
													: 'self-start bg-muted',
											)}
										>
											{m.content}
										</div>
									))
								)}
								{chatSending ? (
									<div className="self-start text-muted-foreground">
										<Spinner />
									</div>
								) : null}
							</div>
							<div className="flex items-center gap-1">
								<Input
									value={chatInput}
									onChange={(e) => setChatInput(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === 'Enter' && !e.shiftKey) {
											e.preventDefault();
											void sendChat();
										}
									}}
									placeholder={t('teamsPage.workbench.chatPlaceholder')}
									className="h-8 text-xs"
									disabled={chatSending}
								/>
								<Button
									size="icon-sm"
									onClick={() => void sendChat()}
									disabled={chatSending || !chatInput.trim()}
								>
									<Send className="size-3.5" />
								</Button>
							</div>
						</div>
					) : null}
				</SheetContent>
			</Sheet>
		</div>
	);
}
