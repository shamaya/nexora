import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { Database, FileText, Loader2, Maximize2, MoreHorizontal, Network, Pencil, Play, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, Upload, XCircle } from 'lucide-react';
import { toast } from 'sonner';

import { client, getBaseUrl, getToken, getUserId } from '@/api/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
	DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';
import {
	Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent,
	SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuAction, SidebarMenuButton,
	SidebarMenuItem,
} from '@/components/ui/sidebar';

interface GraphSummary {
	graph_id: string; name: string; description: string;
	node_count: number; edge_count: number; created_at: string;
}
interface GraphNode { id: string; labels: string[]; properties: Record<string, unknown> }
interface GraphEdge { id: string; source: string; target: string; type: string }

interface Pos { x: number; y: number }

const PALETTE = ['#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#8b5cf6', '#22c55e', '#ef4444', '#06b6d4'];
function labelColor(l: string, all: string[]) {
	const i = all.indexOf(l);
	return PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

/**
 * 力导向初始布局：先按 label 分组放到不同方位，再迭代斥力 + 边弹簧消除重叠。
 * 结果只作为初始位置，用户拖拽后会覆盖。
 */
function computeLayout(nodes: GraphNode[], edges: GraphEdge[], W: number, H: number) {
	const CX = W / 2, CY = H / 2;
	const groups: Record<string, GraphNode[]> = {};
	nodes.forEach((n) => { (groups[n.labels?.[0] ?? 'Unknown'] ||= []).push(n); });
	const labels = Object.keys(groups);
	const centers: Record<string, Pos> = {};
	labels.forEach((lab, i) => {
		const a = (i / Math.max(1, labels.length)) * Math.PI * 2 - Math.PI / 2;
		const R = Math.min(W, H) * 0.28;
		centers[lab] = { x: CX + Math.cos(a) * R, y: CY + Math.sin(a) * R };
	});

	const pos: Record<string, Pos> = {};
	nodes.forEach((n) => {
		const lab = n.labels?.[0] ?? 'Unknown';
		const c = centers[lab] ?? { x: CX, y: CY };
		const g = groups[lab];
		const idx = g.indexOf(n);
		// 同组内按环形螺旋铺开，避免一开始挤成一点
		const perRing = Math.max(4, Math.ceil(Math.sqrt(g.length)) * 2);
		const ring = Math.floor(idx / perRing);
		const r = 46 + ring * 44;
		const a = ((idx % perRing) / perRing) * Math.PI * 2;
		pos[n.id] = { x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r };
	});

	const ids = Object.keys(pos);
	const iters = ids.length > 120 ? 45 : 110;
	for (let it = 0; it < iters; it++) {
		// 节点间斥力
		for (let i = 0; i < ids.length; i++) {
			const a = pos[ids[i]];
			for (let j = i + 1; j < ids.length; j++) {
				const b = pos[ids[j]];
				let dx = a.x - b.x, dy = a.y - b.y;
				let d2 = dx * dx + dy * dy;
				if (d2 < 1e-4) {
					// 完全重合时用确定性偏移打散，保证每次布局一致
					dx = ((i * 7 + j * 13) % 10) - 5;
					dy = ((i * 11 + j * 5) % 10) - 5;
					d2 = dx * dx + dy * dy;
				}
				const d = Math.sqrt(d2);
				const minD = 78;
				if (d < minD) {
					const push = (minD - d) / d * 0.5;
					a.x += dx * push; a.y += dy * push;
					b.x -= dx * push; b.y -= dy * push;
				}
			}
		}
		// 边弹簧
		for (const e of edges) {
			const a = pos[e.source], b = pos[e.target];
			if (!a || !b) continue;
			const dx = b.x - a.x, dy = b.y - a.y;
			const d = Math.max(1, Math.hypot(dx, dy));
			const f = (d - 140) / d * 0.035;
			a.x += dx * f; a.y += dy * f;
			b.x -= dx * f; b.y -= dy * f;
		}
		// 收在画布内
		for (const id of ids) {
			const p = pos[id];
			p.x = Math.max(70, Math.min(W - 70, p.x));
			p.y = Math.max(56, Math.min(H - 56, p.y));
		}
	}
	return { pos, labels };
}

function nodeTitle(n: GraphNode): string {
	const p = n.properties ?? {};
	return String(p.name ?? p.title ?? n.labels?.[0] ?? '?').slice(0, 24);
}

/**
 * 可交互图谱画布。
 *
 * - 单击节点：高亮该节点及其一跳邻居，其余淡化（再点一次取消）
 * - 双击节点：只显示该节点 2 跳邻域（再双击画布空白恢复）
 * - 拖拽节点：手动调整位置
 * - 拖拽空白 / 滚轮：平移与缩放
 * - 点击图例：隐藏 / 显示某类节点
 */
function GraphCanvas({ nodes, edges }: { nodes: GraphNode[]; edges: GraphEdge[] }) {
	const W = 900, H = 620;
	const [positions, setPositions] = useState<Record<string, Pos>>({});
	const [labels, setLabels] = useState<string[]>([]);
	const [selected, setSelected] = useState<string | null>(null);
	const [rootFocus, setRootFocus] = useState<string | null>(null);
	const [hidden, setHidden] = useState<Set<string>>(new Set());
	const [view, setView] = useState({ x: 0, y: 0, k: 1 });
	const svgRef = useRef<SVGSVGElement | null>(null);
	const scaleRef = useRef(1);
	const dragRef = useRef<{ id?: string; sx: number; sy: number; ox: number; oy: number } | null>(null);
	// pointerup 之后紧跟 click，用它区分「拖拽结束」和「真正的点击」
	const movedRef = useRef(false);

	const layoutKey = useMemo(() => `${nodes.length}:${nodes.map((n) => n.id).join('|')}`, [nodes]);

	// 数据变化时重新布局并重置视图
	useEffect(() => {
		const { pos, labels: lbls } = computeLayout(nodes, edges, W, H);
		setPositions(pos);
		setLabels(lbls);
		setSelected(null);
		setRootFocus(null);
		setHidden(new Set());
		setView({ x: 0, y: 0, k: 1 });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [layoutKey]);

	const labelOf = (n: GraphNode) => n.labels?.[0] ?? 'Unknown';

	const degree = useMemo(() => {
		const d: Record<string, number> = {};
		edges.forEach((e) => {
			d[e.source] = (d[e.source] ?? 0) + 1;
			d[e.target] = (d[e.target] ?? 0) + 1;
		});
		return d;
	}, [edges]);

	// 可见节点：先按 label 过滤，再按 2 跳邻域裁剪
	const visibleIds = useMemo(() => {
		const base = nodes.filter((n) => !hidden.has(labelOf(n)));
		if (!rootFocus) return new Set(base.map((n) => n.id));
		const adj: Record<string, string[]> = {};
		edges.forEach((e) => {
			(adj[e.source] ||= []).push(e.target);
			(adj[e.target] ||= []).push(e.source);
		});
		const keep = new Set<string>([rootFocus]);
		let frontier = [rootFocus];
		for (let hop = 0; hop < 2; hop++) {
			const next: string[] = [];
			frontier.forEach((id) => {
				(adj[id] ?? []).forEach((nb) => {
					if (!keep.has(nb)) { keep.add(nb); next.push(nb); }
				});
			});
			frontier = next;
		}
		return new Set(base.filter((n) => keep.has(n.id)).map((n) => n.id));
	}, [nodes, edges, hidden, rootFocus]);

	// 选中节点的 1 跳邻居集合
	const focusSet = useMemo(() => {
		if (!selected) return null;
		const s = new Set<string>([selected]);
		edges.forEach((e) => {
			if (e.source === selected) s.add(e.target);
			if (e.target === selected) s.add(e.source);
		});
		return s;
	}, [selected, edges]);

	/** 屏幕坐标 → 世界坐标（考虑 viewBox 等比缩放与平移缩放） */
	const toWorld = (clientX: number, clientY: number) => {
		const svg = svgRef.current;
		if (!svg) return { x: 0, y: 0 };
		const rect = svg.getBoundingClientRect();
		const scale = Math.min(rect.width / W, rect.height / H) || 1;
		scaleRef.current = scale;
		const offX = (rect.width - W * scale) / 2;
		const offY = (rect.height - H * scale) / 2;
		const vx = (clientX - rect.left - offX) / scale;
		const vy = (clientY - rect.top - offY) / scale;
		return { x: (vx - view.x) / view.k, y: (vy - view.y) / view.k };
	};

	// 滚轮缩放（需要 passive:false 才能阻止页面滚动）
	useEffect(() => {
		const svg = svgRef.current;
		if (!svg) return;
		const onWheel = (ev: WheelEvent) => {
			ev.preventDefault();
			const rect = svg.getBoundingClientRect();
			const scale = Math.min(rect.width / W, rect.height / H) || 1;
			const offX = (rect.width - W * scale) / 2;
			const offY = (rect.height - H * scale) / 2;
			const mx = (ev.clientX - rect.left - offX) / scale;
			const my = (ev.clientY - rect.top - offY) / scale;
			setView((v) => {
				const k = Math.max(0.35, Math.min(3, v.k * (ev.deltaY < 0 ? 1.12 : 0.89)));
				return { k, x: mx - ((mx - v.x) / v.k) * k, y: my - ((my - v.y) / v.k) * k };
			});
		};
		svg.addEventListener('wheel', onWheel, { passive: false });
		return () => svg.removeEventListener('wheel', onWheel);
	}, []);

	const onCanvasDown = (e: React.PointerEvent) => {
		movedRef.current = false;
		dragRef.current = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
	};

	const onNodeDown = (e: React.PointerEvent, id: string) => {
		e.stopPropagation();
		movedRef.current = false;
		const w = toWorld(e.clientX, e.clientY);
		const p = positions[id] ?? { x: 0, y: 0 };
		dragRef.current = { id, sx: w.x, sy: w.y, ox: p.x, oy: p.y };
	};

	const onPointerMove = (e: React.PointerEvent) => {
		const d = dragRef.current;
		if (!d) return;
		if (d.id) {
			const w = toWorld(e.clientX, e.clientY);
			const dx = w.x - d.sx, dy = w.y - d.sy;
			if (Math.abs(dx) > 2 || Math.abs(dy) > 2) movedRef.current = true;
			const id = d.id;
			setPositions((prev) => ({ ...prev, [id]: { x: d.ox + dx, y: d.oy + dy } }));
		} else {
			const dx = (e.clientX - d.sx) / (scaleRef.current || 1);
			const dy = (e.clientY - d.sy) / (scaleRef.current || 1);
			if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedRef.current = true;
			const ox = d.ox, oy = d.oy;
			setView((v) => ({ ...v, x: ox + dx, y: oy + dy }));
		}
	};

	const endDrag = () => { dragRef.current = null; };

	const toggleLabel = (lab: string) => {
		setHidden((prev) => {
			const next = new Set(prev);
			if (next.has(lab)) next.delete(lab);
			else next.add(lab);
			return next;
		});
	};

	const resetView = () => {
		const { pos } = computeLayout(nodes, edges, W, H);
		setPositions(pos);
		setSelected(null);
		setRootFocus(null);
		setHidden(new Set());
		setView({ x: 0, y: 0, k: 1 });
	};

	const selectedNode = selected ? nodes.find((n) => n.id === selected) ?? null : null;
	const selectedNeighbors = useMemo(() => {
		if (!selected) return [] as Array<{ node: GraphNode; type: string; dir: 'out' | 'in' }>;
		const out: Array<{ node: GraphNode; type: string; dir: 'out' | 'in' }> = [];
		edges.forEach((e) => {
			const otherId = e.source === selected ? e.target : e.target === selected ? e.source : null;
			if (!otherId) return;
			const node = nodes.find((n) => n.id === otherId);
			if (node) out.push({ node, type: e.type, dir: e.source === selected ? 'out' : 'in' });
		});
		return out;
	}, [selected, edges, nodes]);

	return (
		<div className="rounded-lg border bg-card overflow-hidden">
			{/* 工具栏 + 图例 */}
			<div className="flex items-center justify-between gap-2 border-b px-3 py-2">
				<div className="flex flex-wrap items-center gap-1.5">
					{labels.map((l) => {
						const off = hidden.has(l);
						return (
							<button
								key={l}
								type="button"
								onClick={() => toggleLabel(l)}
								className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition hover:bg-muted ${off ? 'opacity-40 line-through' : ''}`}
								title={off ? '点击显示' : '点击隐藏'}
							>
								<span className="size-2 rounded-full" style={{ background: labelColor(l, labels) }} />
								{l}
							</button>
						);
					})}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<span className="hidden text-[10px] text-muted-foreground lg:inline">
						点节点聚焦 · 双击看邻域 · 滚轮缩放
					</span>
					<Button size="sm" variant="ghost" onClick={resetView} title="重置视图">
						<RotateCcw className="size-3.5" />
					</Button>
				</div>
			</div>

			<div className="relative h-[520px]">
				<svg
					ref={svgRef}
					viewBox={`0 0 ${W} ${H}`}
					className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing"
					onPointerDown={onCanvasDown}
					onPointerMove={onPointerMove}
					onPointerUp={endDrag}
					onPointerLeave={endDrag}
					onDoubleClick={() => { setRootFocus(null); setSelected(null); }}
				>
					<g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
						{/* 边 */}
						{edges.map((e) => {
							if (!visibleIds.has(e.source) || !visibleIds.has(e.target)) return null;
							const s = positions[e.source], t = positions[e.target];
							if (!s || !t) return null;
							const onFocusEdge = !!focusSet && (e.source === selected || e.target === selected);
							const dim = !!focusSet && !onFocusEdge;
							return (
								<g key={e.id} opacity={dim ? 0.06 : 1}>
									<line
										x1={s.x} y1={s.y} x2={t.x} y2={t.y}
										stroke={onFocusEdge ? '#6366f1' : '#cbd5e1'}
										strokeWidth={onFocusEdge ? 2.4 : 1.2}
									/>
									{onFocusEdge && (
										<text
											x={(s.x + t.x) / 2} y={(s.y + t.y) / 2 - 6}
											textAnchor="middle" fill="#4f46e5" fontSize={10} fontWeight={600}
											paintOrder="stroke" stroke="#fff" strokeWidth={3}
										>
											{e.type}
										</text>
									)}
								</g>
							);
						})}

						{/* 节点 */}
						{nodes.map((n) => {
							if (!visibleIds.has(n.id)) return null;
							const p = positions[n.id];
							if (!p) return null;
							const lab = labelOf(n);
							const c = labelColor(lab, labels);
							const deg = degree[n.id] ?? 1;
							const baseR = Math.min(30, 14 + Math.sqrt(deg) * 6);
							const isSel = selected === n.id;
							const isNb = !!focusSet && focusSet.has(n.id) && !isSel;
							const dim = !!focusSet && !focusSet.has(n.id);
							const r = isSel ? baseR + 6 : baseR;
							return (
								<g
									key={n.id}
									transform={`translate(${p.x},${p.y})`}
									opacity={dim ? 0.12 : 1}
									className="cursor-pointer"
									onPointerDown={(ev) => onNodeDown(ev, n.id)}
									onClick={(ev) => {
										ev.stopPropagation();
										if (movedRef.current) { movedRef.current = false; return; }
										setSelected((prev) => (prev === n.id ? null : n.id));
									}}
									onDoubleClick={(ev) => {
										ev.stopPropagation();
										setRootFocus(n.id);
										setSelected(n.id);
									}}
								>
									{isSel && <circle r={r + 6} fill={c} opacity={0.18} />}
									<circle r={r} fill={c} stroke={isSel ? '#0f172a' : '#fff'} strokeWidth={isSel ? 3 : 2} />
									<text
										y={4} textAnchor="middle" fill="#fff"
										fontSize={Math.max(8, Math.min(11, r / 1.7))} fontWeight={700}
									>
										{lab.slice(0, 3).toUpperCase()}
									</text>
									<text
										y={r + 14} textAnchor="middle" fill="#0f172a"
										fontSize={11} fontWeight={isSel || isNb ? 700 : 500}
										paintOrder="stroke" stroke="#fff" strokeWidth={3}
									>
										{nodeTitle(n)}
									</text>
								</g>
							);
						})}
					</g>
				</svg>

				{/* 选中节点详情浮层 */}
				{selectedNode && (
					<div className="absolute right-3 top-3 max-h-[calc(100%-1.5rem)] w-64 overflow-y-auto rounded-lg border bg-card/95 p-3 text-xs shadow-lg backdrop-blur">
						<div className="flex items-start justify-between gap-2">
							<div className="min-w-0">
								<div className="truncate font-semibold text-foreground">{nodeTitle(selectedNode)}</div>
								<div className="text-[10px] text-muted-foreground">
									{selectedNode.labels?.join(', ')}
								</div>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								<button
									type="button"
									className="text-muted-foreground hover:text-foreground"
									title="只看该节点的 2 跳邻域"
									onClick={() => setRootFocus(selectedNode.id)}
								>
									<Maximize2 className="size-4" />
								</button>
								<button
									type="button"
									className="text-muted-foreground hover:text-foreground"
									title="取消选中"
									onClick={() => setSelected(null)}
								>
									<XCircle className="size-4" />
								</button>
							</div>
						</div>

						<dl className="mt-2 space-y-1">
							{Object.entries(selectedNode.properties ?? {})
								.filter(([k]) => !['owner', 'graph_id', 'updated_at'].includes(k))
								.map(([k, v]) => (
									<div key={k} className="flex gap-2">
										<dt className="shrink-0 text-muted-foreground">{k}</dt>
										<dd className="truncate text-foreground">{String(v)}</dd>
									</div>
								))}
						</dl>

						<div className="mt-3 border-t pt-2">
							<div className="mb-1 text-[10px] font-medium text-muted-foreground">
								关联 {selectedNeighbors.length} 个
							</div>
							<div className="space-y-1">
								{selectedNeighbors.map(({ node, type, dir }, i) => (
									<button
										key={`${node.id}-${i}`}
										type="button"
										onClick={() => { setSelected(node.id); setRootFocus(null); }}
										className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted"
									>
										<span className="text-[10px] text-muted-foreground">{dir === 'out' ? '→' : '←'}</span>
										<span className="shrink-0 text-[10px] text-indigo-500">{type}</span>
										<span className="truncate">{nodeTitle(node)}</span>
									</button>
								))}
							</div>
						</div>
					</div>
				)}

				{rootFocus && (
					<div className="absolute left-3 top-3 flex items-center gap-2 rounded-full bg-primary/10 px-2.5 py-1 text-[10px] text-primary">
						<span>邻域模式：只显示 2 跳内的节点</span>
						<button
							type="button"
							className="font-medium underline underline-offset-2 hover:opacity-80"
							onClick={() => setRootFocus(null)}
						>
							显示全部
						</button>
					</div>
				)}

				{nodes.length === 0 && (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
						<Network className="size-8 opacity-40" />
						暂无图谱数据，可用「AI 抽取建图」导入
					</div>
				)}
			</div>
		</div>
	);
}


export function KGPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { graphId: urlGraphId } = useParams<{ graphId?: string }>();

	const [graphs, setGraphs] = useState<GraphSummary[]>([]);
	const [activeGid, setActiveGid] = useState<string | null>(urlGraphId ?? null);
	const [graph, setGraph] = useState<{ nodes: GraphNode[]; edges: GraphEdge[] } | null>(null);
	const [loading, setLoading] = useState(false);
	const [createOpen, setCreateOpen] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<GraphSummary | null>(null);
	const [editTarget, setEditTarget] = useState<GraphSummary | null>(null);
	const [cypher, setCypher] = useState('MATCH (n) RETURN n LIMIT 100');
	const [queryResult, setQueryResult] = useState<{ rows: Record<string, unknown>[]; count: number } | null>(null);
	const [queryError, setQueryError] = useState<string | null>(null);
	const [extractOpen, setExtractOpen] = useState(false);

	const refreshGraphs = async () => {
		try {
			const data = await client.get<{ graphs: GraphSummary[] }>('/platform/neo4j/graphs');
			setGraphs(data.graphs);
			if (!activeGid && data.graphs.length > 0) {
				setActiveGid(data.graphs[0].graph_id);
				navigate(`/kg/${data.graphs[0].graph_id}`);
			}
			if (activeGid && !data.graphs.some((g) => g.graph_id === activeGid)) {
				const next = data.graphs[0]?.graph_id ?? null;
				setActiveGid(next);
				if (next) navigate(`/kg/${next}`);
			}
		} catch { /* noop */ }
	};

	const refreshDetail = async () => {
		if (!activeGid) { setGraph(null); return; }
		setLoading(true);
		try {
			const g = await client.get<{ nodes: GraphNode[]; edges: GraphEdge[] }>(
				`/platform/neo4j/graph/${activeGid}`,
				{ limit: '300' },
			);
			setGraph(g);
		} catch { /* noop */ }
		setLoading(false);
	};

	useEffect(() => { refreshGraphs(); }, []);
	useEffect(() => { refreshDetail(); }, [activeGid]);

	const selectGraph = (gid: string) => {
		setActiveGid(gid);
		navigate(`/kg/${gid}`);
		setQueryResult(null); setQueryError(null);
	};

	const handleCreated = async (gid: string) => {
		await refreshGraphs();
		selectGraph(gid);
	};
	const handleEdited = async () => {
		await refreshGraphs();
		setEditTarget(null);
	};
	const handleDeleted = async () => {
		await refreshGraphs();
		setDeleteTarget(null);
	};

	const runQuery = async () => {
		setQueryError(null); setQueryResult(null);
		if (!activeGid) return;
		try {
			const r = await client.post<{ rows: Record<string, unknown>[]; count: number }>(
				'/platform/neo4j/query', { cypher, params: {} },
				{ graph_id: activeGid },
			);
			setQueryResult(r);
			refreshDetail();
		} catch (e) {
			setQueryError(e instanceof Error ? e.message : String(e));
		}
	};

	const active = graphs.find((g) => g.graph_id === activeGid);

	return (
		<div className="flex size-full p-2 gap-2">
			{/* Sidebar — 1:1 对齐 Knowledge Base 页 */}
			<Sidebar collapsible="none" variant="floating" className="rounded-[22px]">
				<SidebarHeader className="flex flex-col p-[20px_18px_14px] gap-y-1">
					<div className="flex items-center gap-2">
						<Network className="size-4 text-primary" />
						<div className="text-xl font-medium tracking-[-0.02em] text-foreground">
							{t('kg.title')}
						</div>
					</div>
					<div className="text-xs text-muted-foreground">{t('kg.subtitle')}</div>
				</SidebarHeader>
				<SidebarContent>
					<SidebarGroup className="mt-6 px-2 py-0">
						<SidebarGroupLabel className="justify-between">
							{t('kg.graphList')}
							<Button
								variant="ghost" size="icon-xs"
								onClick={() => setCreateOpen(true)}
								title={t('kg.createTitle')}
							>
								<Plus className="size-3.5" />
							</Button>
						</SidebarGroupLabel>
						<SidebarGroupContent>
							{graphs.length === 0 ? (
								<div className="px-2 py-8 text-center text-xs text-muted-foreground">
									{t('kg.empty')}
								</div>
							) : (
								<SidebarMenu>
									{graphs.map((g) => (
										<SidebarMenuItem key={g.graph_id}>
											<SidebarMenuButton
												isActive={g.graph_id === activeGid}
												onClick={() => selectGraph(g.graph_id)}
											>
												<Database className="size-4 shrink-0" />
												<span className="min-w-0 flex-1 truncate">
													{g.name}
												</span>
												<Badge variant="secondary" className="text-[10px] px-1.5 py-0 shrink-0">
													{g.node_count}·{g.edge_count}
												</Badge>
											</SidebarMenuButton>
											<SidebarMenuAction showOnHover>
												<DropdownMenu>
													<DropdownMenuTrigger asChild>
														<MoreHorizontal />
													</DropdownMenuTrigger>
													<DropdownMenuContent side="right" align="start">
														<DropdownMenuItem onClick={() => setEditTarget(g)}>
															<Pencil /> {t('common.edit')}
														</DropdownMenuItem>
														<DropdownMenuItem variant="destructive" onClick={() => setDeleteTarget(g)}>
															<Trash2 /> {t('common.delete')}
														</DropdownMenuItem>
													</DropdownMenuContent>
												</DropdownMenu>
											</SidebarMenuAction>
										</SidebarMenuItem>
									))}
								</SidebarMenu>
							)}
						</SidebarGroupContent>
					</SidebarGroup>
				</SidebarContent>
				<SidebarFooter />
			</Sidebar>

			{/* Main 面板 */}
			<main className="flex-1 min-h-0 overflow-hidden rounded-[22px] bg-card shadow-panel">
				{!active ? (
					<div className="flex h-full items-center justify-center text-muted-foreground text-sm">
						{t('kg.selectHint')}
					</div>
				) : (
					<GraphDetail
						graph={active}
						nodes={graph?.nodes ?? []}
						edges={graph?.edges ?? []}
						loading={loading}
						onRefresh={refreshDetail}
						onExtract={() => setExtractOpen(true)}
						cypher={cypher} setCypher={setCypher}
						queryResult={queryResult} setQueryResult={setQueryResult}
						queryError={queryError} setQueryError={setQueryError}
						onRunQuery={runQuery}
						t={t}
					/>
				)}
			</main>

			<CreateGraphDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={handleCreated} />
			<EditGraphDialog target={editTarget} onClose={() => setEditTarget(null)} onSaved={handleEdited} />
			<DeleteGraphDialog target={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={handleDeleted} />
			<ExtractDialog
				open={extractOpen}
				onOpenChange={setExtractOpen}
				graph={active ?? null}
				onDone={async () => { await refreshGraphs(); await refreshDetail(); }}
			/>
		</div>
	);
}

// ─── 详情面板 ────────────────────────────────────────────────────────────────

import type { TFunction } from 'i18next';

function GraphDetail(props: {
	graph: GraphSummary;
	nodes: GraphNode[]; edges: GraphEdge[];
	loading: boolean; onRefresh: () => void;
	onExtract: () => void;
	cypher: string; setCypher: (v: string) => void;
	queryResult: { rows: Record<string, unknown>[]; count: number } | null;
	setQueryResult: (v: any) => void;
	queryError: string | null; setQueryError: (v: string | null) => void;
	onRunQuery: () => void;
	t: TFunction;
}) {
	const { graph, nodes, edges, loading, onRefresh, onExtract,
		cypher, setCypher, queryResult, queryError, onRunQuery, t } = props;

	const scriptInputRef = useRef<HTMLInputElement | null>(null);
	const [scriptBusy, setScriptBusy] = useState(false);
	const [scriptResult, setScriptResult] = useState<{
		total: number; succeeded: number; skipped?: number; failed: number; stamped?: number;
		results: Array<{ index: number; ok: boolean; skipped?: boolean; rows?: number; error?: string; statement: string }>;
	} | null>(null);

	const runScriptFile = async (f: File) => {
		setScriptBusy(true);
		setScriptResult(null);
		try {
			const text = await f.text();
			const data = await client.post<typeof scriptResult>(
				'/platform/neo4j/execute-script',
				{ cypher: text, graph_id: graph.graph_id },
				undefined,
				{ timeoutMs: 300000 },
			);
			setScriptResult(data);
			toast.success(`脚本执行完成：成功 ${data?.succeeded ?? 0} / ${data?.total ?? 0} 条`);
			onRefresh();
		} catch (e) {
			toast.error(e instanceof Error ? e.message : '脚本执行失败');
		}
		setScriptBusy(false);
	};

	return (
		<div className="flex h-full flex-col">
			{/* Header */}
			<div className="shrink-0 flex items-start justify-between gap-x-4 p-[18px_18px_16px]">
				<div className="flex flex-col gap-y-1 min-w-0">
					<div className="flex items-center gap-x-2">
						<span className="truncate text-lg font-medium tracking-[-0.015em] text-foreground">
							{graph.name}
						</span>
					</div>
					{graph.description ? (
						<p className="text-sm text-text-data">{graph.description}</p>
					) : null}
				</div>
				<div className="flex items-center gap-x-2 shrink-0">
					<Badge variant="secondary">{nodes.length} {t('kg.nodes')}</Badge>
					<Badge variant="secondary">{edges.length} {t('kg.edges')}</Badge>
					<Button size="sm" onClick={onExtract}>
						<Sparkles className="size-3.5" /> AI 抽取建图
					</Button>
					<Button size="sm" variant="outline" onClick={onRefresh} disabled={loading}>
						<RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
					</Button>
				</div>
			</div>

			<Separator className="shrink-0" />

			{/* 主体：左 可交互图谱 + 右 Cypher 面板 */}
			<div className="min-h-0 flex-1 overflow-y-auto p-[20px_18px_24px]">
				<div className="flex flex-col gap-y-4">
					{/* 图谱 + Cypher 并排 */}
					<div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-4">
						{/* 可交互图谱画布（图例、聚焦、拖拽、缩放都在组件内） */}
						<GraphCanvas nodes={nodes} edges={edges} />

						{/* Cypher */}
						<div className="flex flex-col gap-4">
							<div className="rounded-lg border p-4 space-y-3">
								<div className="text-sm font-medium">{t('kg.query')}</div>
								<Textarea
									value={cypher} onChange={(e) => setCypher(e.target.value)}
									className="min-h-[120px] font-mono text-xs resize-y"
									placeholder="MATCH (n) RETURN n LIMIT 10"
								/>
								<p className="text-[11px] text-muted-foreground leading-relaxed">
									{t('kg.queryHint')} <code className="rounded bg-muted px-1">$user_id</code>{' '}
									<code className="rounded bg-muted px-1">$graph_id</code> 自动注入
								</p>
								<Button onClick={onRunQuery} size="sm" className="w-full">
									<Play className="size-3.5" /> {t('kg.runQuery')}
								</Button>
								<input
									ref={scriptInputRef}
									type="file"
									accept=".cypher,.cql,.txt"
									className="hidden"
									onChange={(e) => {
										const f = e.target.files?.[0];
										if (f) runScriptFile(f);
										e.target.value = '';
									}}
								/>
								<Button
									size="sm"
									variant="outline"
									className="w-full"
									disabled={scriptBusy}
									onClick={() => scriptInputRef.current?.click()}
									title="上传 .cypher 文件，按 ; 拆分后逐条执行"
								>
									{scriptBusy
										? <Loader2 className="size-3.5 animate-spin" />
										: <Upload className="size-3.5" />}
									执行 .cypher 文件
								</Button>
								{queryError && (
									<div className="rounded-md border border-destructive bg-destructive/10 p-2 text-xs text-destructive">
										<XCircle className="mr-1 inline size-3" />{queryError}
									</div>
								)}
								{queryResult && (
									<div className="max-h-52 overflow-auto rounded-md border bg-muted/50 p-2 text-[11px] font-mono">
										<div className="mb-1 text-muted-foreground">{queryResult.count} {t('kg.rows')}</div>
										<pre className="whitespace-pre-wrap">{JSON.stringify(queryResult.rows, null, 2)}</pre>
									</div>
								)}
								{scriptResult && (
									<div className="max-h-52 overflow-auto rounded-md border bg-muted/50 p-2 text-[11px]">
										<div className="mb-1 text-muted-foreground">
											共 {scriptResult.total} 条 · 成功 {scriptResult.succeeded} · 跳过 {scriptResult.skipped ?? 0} · 失败 {scriptResult.failed}
											{scriptResult.stamped ? ` · 已标记 ${scriptResult.stamped} 个节点` : ''}
										</div>
										<div className="space-y-0.5 font-mono">
											{scriptResult.results.map((r) => (
												<div
													key={r.index}
													className={
														!r.ok ? 'text-destructive'
															: r.skipped ? 'text-amber-600'
																: 'text-emerald-600'
													}
												>
													#{r.index}{' '}
													{r.ok
														? r.skipped
															? '跳过（已存在）'
															: `OK${typeof r.rows === 'number' ? `（${r.rows} 行）` : ''}`
														: `失败：${r.error}`}
												</div>
											))}
										</div>
									</div>
								)}
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

// ─── 对话框 ──────────────────────────────────────────────────────────────────

function CreateGraphDialog({ open, onOpenChange, onCreated }: {
	open: boolean; onOpenChange: (v: boolean) => void;
	onCreated: (graphId: string) => void;
}) {
	const { t } = useTranslation();
	const [name, setName] = useState('');
	const [desc, setDesc] = useState('');
	const [submitting, setSubmitting] = useState(false);

	const submit = async () => {
		if (!name.trim()) return;
		setSubmitting(true);
		try {
			const data = await client.post<{ graph_id: string }>('/platform/neo4j/graphs', {
				name: name.trim(), description: desc.trim(),
			});
			onCreated(data.graph_id);
			setName(''); setDesc(''); onOpenChange(false);
		} catch { /* noop */ }
		setSubmitting(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('kg.createTitle')}</DialogTitle>
				</DialogHeader>
				<div className="space-y-3">
					<div className="space-y-1.5">
						<Label>{t('kg.name')} *</Label>
						<Input value={name} onChange={(e) => setName(e.target.value)}
							placeholder={t('kg.nameHint')} />
					</div>
					<div className="space-y-1.5">
						<Label>{t('kg.description')}</Label>
						<Textarea value={desc} onChange={(e) => setDesc(e.target.value)}
							placeholder={t('kg.descriptionHint')} rows={2} />
					</div>
				</div>
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
						{t('common.cancel')}
					</Button>
					<Button onClick={submit} disabled={!name.trim() || submitting}>
						{t('common.create')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function EditGraphDialog({ target, onClose, onSaved }: {
	target: GraphSummary | null; onClose: () => void; onSaved: () => void;
}) {
	const { t } = useTranslation();
	const [name, setName] = useState(target?.name ?? '');
	const [desc, setDesc] = useState(target?.description ?? '');

	useEffect(() => {
		setName(target?.name ?? '');
		setDesc(target?.description ?? '');
	}, [target?.graph_id]);

	if (!target) return null;

	const submit = async () => {
		// $user_id 和 $graph_id 由后端自动注入，不需要传
		await client.post('/platform/neo4j/query', {
			cypher: 'MATCH (m:`__GraphMeta__` {owner: $user_id, graph_id: $graph_id}) ' +
				'SET m.name = $newName, m.description = $newDesc, m.updated_at = datetime() ' +
				'RETURN m',
			params: { newName: name.trim(), newDesc: desc.trim() },
		}, { graph_id: target.graph_id });
		onSaved();
	};

	return (
		<Dialog open={!!target} onOpenChange={(v) => !v && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('kg.editTitle')}</DialogTitle>
				</DialogHeader>
				<div className="space-y-3">
					<div className="space-y-1.5">
						<Label>{t('kg.name')}</Label>
						<Input value={name} onChange={(e) => setName(e.target.value)} />
					</div>
					<div className="space-y-1.5">
						<Label>{t('kg.description')}</Label>
						<Textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={2} />
					</div>
					<p className="text-xs text-muted-foreground">
						{t('kg.editWarn')}
					</p>
				</div>
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
					<Button onClick={submit} disabled={!name.trim()}>{t('common.save')}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function DeleteGraphDialog({ target, onClose, onDeleted }: {
	target: GraphSummary | null; onClose: () => void; onDeleted: () => void;
}) {
	const { t } = useTranslation();
	if (!target) return null;

	const confirm = async () => {
		await client.delete(`/platform/neo4j/graphs/${target.graph_id}`);
		onDeleted();
	};

	return (
		<Dialog open={!!target} onOpenChange={(v) => !v && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t('common.delete')} {target.name}?</DialogTitle>
				</DialogHeader>
				<p className="text-sm text-muted-foreground">{t('kg.confirmDelete')}</p>
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
					<Button variant="destructive" onClick={confirm}>{t('common.delete')}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

// ─── AI 抽取建图 ────────────────────────────────────────────────────────────

interface ExtractResult {
	graph_id: string;
	entities: number;
	relations: number;
	labels?: string[];
	relation_types?: string[];
	filename?: string;
	chars?: number;
	model?: string;
}

const ACCEPTED_FILES = '.txt,.md,.markdown,.csv,.json,.pdf,.docx';

function ExtractDialog({ open, onOpenChange, graph, onDone }: {
	open: boolean;
	onOpenChange: (v: boolean) => void;
	graph: GraphSummary | null;
	onDone: () => Promise<void> | void;
}) {
	const [mode, setMode] = useState<'text' | 'file'>('text');
	const [text, setText] = useState('');
	const [file, setFile] = useState<File | null>(null);
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<ExtractResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	// 可选模型：从后端读取用户已配置的凭据 + agentscope 内置模型目录
	const [credentials, setCredentials] = useState<Array<{
		credential_id: string; name: string; type: string; models: string[];
		model_labels?: Record<string, string>; default_model?: string; available: boolean;
	}>>([]);
	const [credentialId, setCredentialId] = useState('');
	const [model, setModel] = useState('');

	// 每次打开重置状态，避免上一次的残留
	useEffect(() => {
		if (open) {
			setResult(null);
			setError(null);
		}
	}, [open]);

	// 打开时拉取一次模型选项
	useEffect(() => {
		if (!open) return;
		(async () => {
			try {
				const d = await client.get<{
					credentials: typeof credentials;
					default_credential_id: string | null;
					default_model: string | null;
				}>('/platform/neo4j/llm-options');
				setCredentials(d.credentials ?? []);
				setCredentialId(d.default_credential_id ?? '');
				setModel(d.default_model ?? '');
			} catch { /* 拉取失败时后端仍会走默认凭据 */ }
		})();
	}, [open]);

	const availableCredentials = credentials.filter((c) => c.available);
	const currentCred = credentials.find((c) => c.credential_id === credentialId);
	const modelPresets = currentCred?.models ?? [];
	const modelLabels = currentCred?.model_labels ?? {};

	const submit = async () => {
		if (!graph) return;
		setBusy(true); setError(null); setResult(null);
		try {
			let data: ExtractResult;
			if (mode === 'text') {
				if (!text.trim()) { setBusy(false); return; }
				data = await client.post<ExtractResult>(
					'/platform/neo4j/extract',
					{
						graph_id: graph.graph_id,
						text,
						model: model.trim() || undefined,
						credential_id: credentialId || undefined,
					},
					undefined,
					{ timeoutMs: 300000 },
				);
			} else {
				if (!file) { setBusy(false); return; }
				const form = new FormData();
				form.append('file', file);
				const base = getBaseUrl();
				const qs = new URLSearchParams({ graph_id: graph.graph_id });
				if (model.trim()) qs.set('model', model.trim());
				if (credentialId) qs.set('credential_id', credentialId);
				const url = base
					? `${base.replace(/\/$/, '')}/platform/neo4j/extract/file?${qs.toString()}`
					: `/platform/neo4j/extract/file?${qs.toString()}`;
				const headers: Record<string, string> = { 'X-User-ID': getUserId() };
				const token = getToken();
				if (token) headers.Authorization = `Bearer ${token}`;
				const resp = await fetch(url, { method: 'POST', headers, body: form });
				const body = await resp.json().catch(() => ({}));
				if (!resp.ok) {
					throw new Error(body?.detail || `上传失败（${resp.status}）`);
				}
				data = body as ExtractResult;
			}
			setResult(data);
			toast.success(`抽取完成：${data.entities} 个实体、${data.relations} 条关系`);
			await onDone();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			setError(msg);
			toast.error(msg);
		} finally {
			setBusy(false);
		}
	};

	const canSubmit = mode === 'text' ? !!text.trim() : !!file;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-2xl">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">
						<Sparkles className="size-4 text-primary" />
						AI 抽取建图
					</DialogTitle>
				</DialogHeader>

				<div className="space-y-4">
					<p className="text-xs text-muted-foreground">
						大模型会从文本中自动识别实体与关系，写入图谱
						<span className="font-medium text-foreground">「{graph?.name ?? '-'}」</span>。
						重复内容会按名称合并，不会产生重复节点。
					</p>

					{/* 模型选择 */}
					<div className="grid grid-cols-2 gap-2">
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">模型凭据</Label>
							<select
								value={credentialId}
								onChange={(e) => {
									const v = e.target.value;
									setCredentialId(v);
									const c = credentials.find((x) => x.credential_id === v);
									setModel(c?.default_model || c?.models?.[0] || '');
								}}
								disabled={busy}
								className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
							>
								{availableCredentials.length === 0 && <option value="">无可用凭据</option>}
								{availableCredentials.map((c) => (
									<option key={c.credential_id} value={c.credential_id}>
										{c.name}（{c.type.replace('_credential', '')}）
									</option>
								))}
							</select>
						</div>
						<div className="space-y-1">
							<Label className="text-xs text-muted-foreground">模型</Label>
							<input
								list="kg-extract-models"
								value={model}
								onChange={(e) => setModel(e.target.value)}
								disabled={busy}
								placeholder={modelPresets[0] ?? 'deepseek-chat'}
								className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs"
							/>
							<datalist id="kg-extract-models">
								{modelPresets.map((m) => (
									<option key={m} value={m}>
										{modelLabels[m] && modelLabels[m] !== m ? `${modelLabels[m]}（${m}）` : m}
									</option>
								))}
							</datalist>
						</div>
					</div>

					{/* 模式切换 */}
					<div className="grid grid-cols-2 gap-2">
						<Button
							type="button" variant={mode === 'text' ? 'default' : 'outline'}
							onClick={() => setMode('text')} disabled={busy}
						>
							<FileText className="size-4" /> 粘贴文本
						</Button>
						<Button
							type="button" variant={mode === 'file' ? 'default' : 'outline'}
							onClick={() => setMode('file')} disabled={busy}
						>
							<Upload className="size-4" /> 上传文件
						</Button>
					</div>

					{mode === 'text' ? (
						<Textarea
							value={text}
							onChange={(e) => setText(e.target.value)}
							onKeyDown={(e) => { if (e.key === 'Escape') setText(''); }}
							placeholder="粘贴一段文字，例如：2024年张三创立了星尘智能公司，专注企业级知识图谱……"
							className="min-h-[180px] resize-y text-sm"
							disabled={busy}
						/>
					) : (
						<div className="space-y-2">
							<input
								ref={fileInputRef}
								type="file"
								accept={ACCEPTED_FILES}
								className="hidden"
								onChange={(e) => setFile(e.target.files?.[0] ?? null)}
							/>
							<button
								type="button"
								onClick={() => fileInputRef.current?.click()}
								disabled={busy}
								className="flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed py-10 text-sm text-muted-foreground transition hover:border-primary hover:text-primary disabled:cursor-not-allowed disabled:opacity-60"
							>
								<Upload className="size-6" />
								{file ? (
									<span className="font-medium text-foreground">{file.name}</span>
								) : (
									<span>点击选择文件</span>
								)}
								<span className="text-xs">支持 txt / md / csv / json / pdf / docx，最大 20MB</span>
							</button>
						</div>
					)}

					{error && (
						<div className="rounded-md border border-destructive bg-destructive/10 p-2 text-xs text-destructive">
							<XCircle className="mr-1 inline size-3" />{error}
						</div>
					)}

					{result && (
						<div className="rounded-md border bg-muted/40 p-3 text-xs space-y-1">
							<div className="font-medium text-foreground">
								抽取完成{result.filename ? `（${result.filename}）` : ''}
							</div>
							<div className="flex flex-wrap gap-3 text-muted-foreground">
								<span>实体 <b className="text-foreground">{result.entities}</b></span>
								<span>关系 <b className="text-foreground">{result.relations}</b></span>
								{result.chars ? <span>解析字符 {result.chars}</span> : null}
								{result.model ? <span>模型 {result.model}</span> : null}
							</div>
							{result.labels?.length ? (
								<div className="flex flex-wrap gap-1 pt-1">
									{result.labels.map((l) => (
										<Badge key={l} variant="outline" className="text-[10px]">{l}</Badge>
									))}
								</div>
							) : null}
						</div>
					)}
				</div>

				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
						关闭
					</Button>
					<Button onClick={submit} disabled={!canSubmit || busy}>
						{busy ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
						{busy ? '抽取中…' : '开始抽取'}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export default KGPage;
