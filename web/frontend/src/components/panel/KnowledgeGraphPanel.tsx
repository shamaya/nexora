import { DatabaseZap, Search, SearchX, Workflow } from 'lucide-react';
import { useMemo, useState } from 'react';

import type { KnowledgeGraphView, SessionKgConfig } from '@/api';
import { PanelEmpty } from '@/components/panel/PanelEmpty';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemContent, ItemDescription, ItemTitle } from '@/components/ui/item';

interface KnowledgeGraphPanelProps {
	/** The user's knowledge graphs. */
	graphs: KnowledgeGraphView[];
	/** Whether the graph list is still loading. */
	loading?: boolean;
	/**
	 * Current binding for this session. `null` means unrestricted
	 * (session can query every graph the user owns).
	 */
	value: SessionKgConfig | null;
	/**
	 * Persist a new binding to the session. The owner is responsible
	 * for awaiting the backend round-trip and refreshing session state.
	 * Pass `null` to lift every graph restriction.
	 */
	onChange: (next: SessionKgConfig | null) => void;
	/** Disable the entire panel — e.g. when no session is selected. */
	disabled?: boolean;
}

/**
 * Pure content body for the Knowledge Graph dock panel: a search box
 * and a checkbox list of the user's Neo4j graphs.
 *
 * When `value` is `null` the Agent can query any of the user's graphs.
 * Once the user ticks at least one graph, the Agent is pinned to that
 * whitelist — the backend neo4j router enforces this with 403 on
 * out-of-scope queries.
 */
export function KnowledgeGraphPanel({
	graphs,
	loading = false,
	value,
	onChange,
	disabled = false,
}: KnowledgeGraphPanelProps) {
	const [search, setSearch] = useState('');

	const selectedIds = useMemo(() => new Set(value?.graph_ids ?? []), [value]);

	const filtered = search
		? graphs.filter((g) => g.name.toLowerCase().includes(search.toLowerCase()))
		: graphs;

	const toggleGraph = (graphId: string, checked: boolean) => {
		const next = new Set(selectedIds);
		if (checked) next.add(graphId);
		else next.delete(graphId);
		const ids = Array.from(next);
		if (ids.length === 0) {
			onChange(null);
			return;
		}
		onChange({
			graph_ids: ids,
			parameters: value?.parameters ?? {},
		});
	};

	return (
		<div className="flex flex-col flex-1 min-h-0 gap-y-2">
			<span className="text-muted-foreground text-sm">
				选择此智能体可以检索的知识图谱。不选则默认可访问您的所有图谱。
			</span>
			<InputGroup>
				<InputGroupInput
					placeholder="搜索知识图谱..."
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					disabled={disabled}
				/>
				<InputGroupAddon align="inline-end">
					<Search />
				</InputGroupAddon>
			</InputGroup>

			<div className="flex flex-col flex-1 min-h-0 gap-y-3 overflow-y-auto">
				{loading ? (
					<div className="flex flex-1 items-center justify-center">
						<p className="text-muted-foreground text-sm">加载中...</p>
					</div>
				) : filtered.length === 0 ? (
					<PanelEmpty
						icon={search ? SearchX : DatabaseZap}
						title={search ? '没有匹配的图谱' : '还没有知识图谱'}
						description={
							search
								? `"${search}" 没有找到匹配项`
								: '先在知识图谱页面创建图谱，然后在这里绑定给智能体使用。'
						}
					/>
				) : (
					<div className="flex flex-col gap-y-2">
						{filtered.map((g) => {
							const isSelected = selectedIds.has(g.graph_id);
							const inputId = `kg-${g.graph_id}`;
							return (
								<Item
									key={g.graph_id}
									variant="outline"
									data-selected={isSelected || undefined}
								>
									<Checkbox
										id={inputId}
										checked={isSelected}
										disabled={disabled}
										onCheckedChange={(checked) => toggleGraph(g.graph_id, !!checked)}
									/>
									<ItemContent>
										<ItemTitle>
											<label htmlFor={inputId} className="cursor-pointer flex items-center gap-2">
												<Workflow className="size-3.5 text-indigo-500" />
												{g.name}
											</label>
										</ItemTitle>
										{g.description ? (
											<ItemDescription>{g.description}</ItemDescription>
										) : null}
										<div className="flex flex-wrap gap-1 mt-1">
											<Badge
												variant="outline"
												className="text-[10px] px-1 py-0"
											>
												{g.node_count} 节点
											</Badge>
											<Badge
												variant="outline"
												className="text-[10px] px-1 py-0"
											>
												{g.edge_count} 边
											</Badge>
										</div>
									</ItemContent>
								</Item>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
