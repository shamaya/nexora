import { BarChart3, Download, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { AgentView, ContentBlock, Msg } from '@/api';
import { platformApi, sessionApi } from '@/api';
import type {
	FeedbackSummary,
	ModelPrice,
	UsageEventRow,
	UsageSummary,
} from '@/api/platform';
import { downloadCsv } from '@/api/platform';
import { Button } from '@/components/ui/button';
import { useAgents } from '@/hooks/useAgents';
import { useTranslation } from '@/i18n/useI18n';

/** The API returns richer usage than the shared `Msg` type declares. */
interface Usage {
	input_tokens: number;
	output_tokens: number;
	cache_input_tokens?: number;
	cache_creation_input_tokens?: number;
}

/** What one model call actually did, derived from the reply's blocks. */
type CallAction = 'tool' | 'reply' | 'thinking';

/** One assistant reply that reported token usage. */
interface CallRecord {
	agentId: string;
	agentName: string;
	sessionId: string;
	sessionName: string;
	messageId: string;
	createdAt: string;
	/** 1-based position of this call inside its session. */
	step: number;
	action: CallAction;
	/** Tool invoked in this step (null for plain replies). */
	toolName: string | null;
	/** Short text/tool-input preview so steps are distinguishable. */
	preview: string;
	durationMs: number | null;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Model the session used, for price lookup. */
	model: string;
}

/** A record enriched with its USD cost, derived from the price table. */
type CostedRecord = CallRecord & { cost: number | null };

/** Records shown in the grouped call history. */
const RECORD_LIMIT = 60;

type Range = 'all' | '7d' | '30d';

/** Messages fetched per request, and the per-session cap for the overview. */
const PAGE_SIZE = 200;
const MAX_PAGES = 5;

/** Runs `fn` over `items` with at most `limit` promises in flight. */
async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from(
		{ length: Math.min(limit, items.length) },
		async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await fn(items[index]);
			}
		},
	);
	await Promise.all(workers);
	return results;
}

/** Walks a session's history backwards and keeps messages with usage. */
async function fetchUsageMessages(agentId: string, sessionId: string): Promise<Msg[]> {
	const collected: Msg[] = [];
	let before: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const res = await sessionApi.messages(sessionId, agentId, {
			limit: PAGE_SIZE,
			...(before ? { before } : {}),
		});
		collected.unshift(...res.messages);
		if (!res.has_more || res.messages.length === 0) break;
		before = res.messages[0].id;
	}
	return collected;
}

function dayKey(iso: string): string {
	const date = new Date(iso);
	const month = `${date.getMonth() + 1}`.padStart(2, '0');
	const day = `${date.getDate()}`.padStart(2, '0');
	return `${date.getFullYear()}-${month}-${day}`;
}

function formatNumber(value: number): string {
	return value.toLocaleString('en-US');
}

function clip(text: string, max = 110): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** `MM-DD HH:mm:ss`, with the full date in the tooltip. */
function formatClock(iso: string): string {
	const date = new Date(iso);
	const pad = (value: number) => `${value}`.padStart(2, '0');
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatDuration(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** Formats a USD amount with enough precision for small per-call costs. */
function formatCost(usd: number | null): string {
	if (usd === null) return '—';
	if (usd === 0) return '$0';
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	if (usd < 1) return `$${usd.toFixed(3)}`;
	return `$${usd.toFixed(2)}`;
}

/** Prices are per million tokens, so scale each bucket accordingly. */
function computeCost(usage: Usage, price: ModelPrice | undefined): number | null {
	if (!price) return null;
	const input = usage.input_tokens ?? 0;
	const output = usage.output_tokens ?? 0;
	const cacheRead = usage.cache_input_tokens ?? 0;
	const cacheWrite = usage.cache_creation_input_tokens ?? 0;
	return (
		(input * price.input_per_mtok +
			output * price.output_per_mtok +
			cacheRead * price.cache_read_per_mtok +
			cacheWrite * price.cache_write_per_mtok) /
		1_000_000
	);
}

/**
 * Classifies one assistant reply: calling a tool, writing the answer, or
 * only thinking. The preview keeps consecutive calls distinguishable in
 * the history table.
 */
function describeCall(content: ContentBlock[]): {
	action: CallAction;
	toolName: string | null;
	preview: string;
} {
	const tools: string[] = [];
	const texts: string[] = [];
	for (const block of content) {
		if (block.type === 'tool_call') tools.push(block.name);
		if (block.type === 'text') texts.push(block.text);
	}

	if (tools.length > 0) {
		const call = content.find((block) => block.type === 'tool_call');
		const args = call && call.type === 'tool_call' ? call.input : '';
		return {
			action: 'tool',
			toolName: tools[0],
			preview: clip(args),
		};
	}

	const text = clip(texts.join(' '));
	if (text) return { action: 'reply', toolName: null, preview: text };
	return { action: 'thinking', toolName: null, preview: '' };
}

/**
 * Token consumption and call history across every agent and session.
 *
 * There is no aggregate endpoint, so the page pages through each
 * session's messages (capped per session) and sums the usage the backend
 * stores on assistant messages.
 */
export const UsagePage = () => {
	const { t } = useTranslation();
	const { agents, loading: agentsLoading } = useAgents();
	const [range, setRange] = useState<Range>('7d');
	const [agentFilter, setAgentFilter] = useState('all');
	const [records, setRecords] = useState<CallRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	/** Price table keyed by model name; empty means costing is disabled. */
	const [prices, setPrices] = useState<Record<string, ModelPrice>>({});
	/** External `/v1/chat/completions` usage, aggregated server-side. */
	const [external, setExternal] = useState<UsageSummary | null>(null);
	const [externalEvents, setExternalEvents] = useState<UsageEventRow[]>([]);
	/** Message feedback counts for the selected range. */
	const [feedback, setFeedback] = useState<FeedbackSummary | null>(null);
	const [exporting, setExporting] = useState(false);

	const agentKey = agents.map((agent) => agent.id).join(',');

	useEffect(() => {
		let cancelled = false;
		const days = range === '7d' ? 7 : range === '30d' ? 30 : 365;
		(async () => {
			try {
				const [summary, events] = await Promise.all([
					platformApi.usage.summary(days, 'openai'),
					platformApi.usage.events(10, 'openai'),
				]);
				if (cancelled) return;
				setExternal(summary);
				setExternalEvents(events.events);
			} catch {
				// Older backends have no usage endpoints; the page still works
				// from per-message usage below.
				if (!cancelled) {
					setExternal(null);
					setExternalEvents([]);
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [range, refreshKey]);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const { prices: list } = await platformApi.prices.list();
				if (cancelled) return;
				const map: Record<string, ModelPrice> = {};
				for (const price of list) map[price.model] = price;
				setPrices(map);
			} catch {
				// Costing is optional: an older backend without /platform
				// still serves token counts.
				if (!cancelled) setPrices({});
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [refreshKey]);

	useEffect(() => {
		if (agents.length === 0) {
			setRecords([]);
			return;
		}
		let cancelled = false;
		setLoading(true);
		setError(null);
		(async () => {
			try {
				const perAgent = await mapLimit(agents, 4, async (agent: AgentView) => {
					const { sessions } = await sessionApi.list(agent.id);
					const perSession = await mapLimit(sessions, 4, async (view) => {
						const messages = await fetchUsageMessages(agent.id, view.session.id);
						// Sessions created without a model (e.g. a failed run) have
						// chat_model_config null — skip costing for them.
						const model = view.session.config.chat_model_config?.model ?? '';
						const records: CallRecord[] = [];
						let step = 0;
						for (const message of messages) {
							if (message.role !== 'assistant' || !message.usage) continue;
							step += 1;
							const usage = message.usage as Usage;
							const { action, toolName, preview } = describeCall(message.content ?? []);
							const start = new Date(message.created_at).getTime();
							const end = message.finished_at
								? new Date(message.finished_at).getTime()
								: Number.NaN;
							records.push({
								agentId: agent.id,
								agentName: agent.data.name,
								sessionId: view.session.id,
								sessionName: view.session.config.name,
								messageId: message.id,
								createdAt: message.created_at,
								step,
								action,
								toolName,
								preview,
								durationMs: Number.isNaN(end) ? null : end - start,
								input: usage.input_tokens ?? 0,
								output: usage.output_tokens ?? 0,
								cacheRead: usage.cache_input_tokens ?? 0,
								cacheWrite: usage.cache_creation_input_tokens ?? 0,
								model,
							});
						}
						return records;
					});
					return perSession.flat();
				});
				if (!cancelled) setRecords(perAgent.flat());
			} catch (e) {
				if (!cancelled) setError((e as Error).message);
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
		// `agentKey` captures the identity of the current agent list; `prices`
		// only affects derived cost, so a price edit refetches through refreshKey.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [agentKey, refreshKey]);

	/** Whether any model has a configured price, which enables the cost column. */
	const hasPrices = Object.keys(prices).length > 0;

	// 渲染期间读 Date.now() 会被视为不纯；挂载后取一次时间并每分钟刷新即可。
	const [clock, setClock] = useState(0);
	useEffect(() => {
		setClock(Date.now());
		const timer = window.setInterval(() => setClock(Date.now()), 60_000);
		return () => window.clearInterval(timer);
	}, []);

	const filtered = useMemo<CostedRecord[]>(() => {
		const cutoff =
			range === 'all' || clock === 0
				? 0
				: clock - (range === '7d' ? 7 : 30) * 24 * 60 * 60 * 1000;
		return records
			.filter((record) => {
				if (agentFilter !== 'all' && record.agentId !== agentFilter) return false;
				return new Date(record.createdAt).getTime() >= cutoff;
			})
			.map((record) => ({
				...record,
				cost: computeCost(
					{
						input_tokens: record.input,
						output_tokens: record.output,
						cache_input_tokens: record.cacheRead,
						cache_creation_input_tokens: record.cacheWrite,
					},
					prices[record.model],
				),
			}));
	}, [records, range, agentFilter, prices, clock]);

	const totals = useMemo(
		() =>
			filtered.reduce(
				(acc, record) => ({
					calls: acc.calls + 1,
					input: acc.input + record.input,
					output: acc.output + record.output,
					cacheRead: acc.cacheRead + record.cacheRead,
					cacheWrite: acc.cacheWrite + record.cacheWrite,
					cost: acc.cost + (record.cost ?? 0),
					costKnown: acc.costKnown || record.cost !== null,
				}),
				{
					calls: 0,
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					costKnown: false,
				},
			),
		[filtered],
	);

	const byAgent = useMemo(() => {
		const map = new Map<
			string,
			{
				name: string;
				sessions: Set<string>;
				calls: number;
				input: number;
				output: number;
				cost: number;
				costKnown: boolean;
			}
		>();
		for (const record of filtered) {
			const entry = map.get(record.agentId) ?? {
				name: record.agentName,
				sessions: new Set<string>(),
				calls: 0,
				input: 0,
				output: 0,
				cost: 0,
				costKnown: false,
			};
			entry.sessions.add(record.sessionId);
			entry.calls += 1;
			entry.input += record.input;
			entry.output += record.output;
			entry.cost += record.cost ?? 0;
			entry.costKnown = entry.costKnown || record.cost !== null;
			map.set(record.agentId, entry);
		}
		return [...map.values()].sort(
			(a, b) => b.input + b.output - (a.input + a.output),
		);
	}, [filtered]);

	const daily = useMemo(() => {
		if (clock === 0) return [];
		const days = range === '7d' ? 7 : 30;
		const buckets = new Map<string, { input: number; output: number }>();
		for (let i = days - 1; i >= 0; i--) {
			const date = new Date(clock - i * 24 * 60 * 60 * 1000);
			const month = `${date.getMonth() + 1}`.padStart(2, '0');
			const day = `${date.getDate()}`.padStart(2, '0');
			buckets.set(`${date.getFullYear()}-${month}-${day}`, { input: 0, output: 0 });
		}
		for (const record of filtered) {
			const key = dayKey(record.createdAt);
			const bucket = buckets.get(key);
			if (!bucket) continue;
			bucket.input += record.input;
			bucket.output += record.output;
		}
		return [...buckets.entries()].map(([key, value]) => ({
			key,
			label: key.slice(5),
			...value,
			total: value.input + value.output,
		}));
	}, [filtered, range, clock]);

	const maxDaily = Math.max(1, ...daily.map((day) => day.total));

	/**
	 * Recent calls grouped per session: one conversation triggers many
	 * model calls, so repeating the session name on every row made the
	 * history unreadable. Groups are newest-first, rows inside a group
	 * stay newest-first with their chronological step number.
	 */
	const groups = useMemo(() => {
		const latest = [...filtered]
			.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
			.slice(0, RECORD_LIMIT);

		const map = new Map<
			string,
			{
				sessionId: string;
				sessionName: string;
				agentName: string;
				calls: number;
				input: number;
				output: number;
				cost: number;
				costKnown: boolean;
				records: CostedRecord[];
			}
		>();
		for (const record of latest) {
			const group = map.get(record.sessionId) ?? {
				sessionId: record.sessionId,
				sessionName: record.sessionName,
				agentName: record.agentName,
				calls: 0,
				input: 0,
				output: 0,
				cost: 0,
				costKnown: false,
				records: [],
			};
			group.calls += 1;
			group.input += record.input;
			group.output += record.output;
			group.cost += record.cost ?? 0;
			group.costKnown = group.costKnown || record.cost !== null;
			group.records.push(record);
			map.set(record.sessionId, group);
		}
		return [...map.values()];
	}, [filtered]);

	useEffect(() => {
		let cancelled = false;
		const days = range === '7d' ? 7 : range === '30d' ? 30 : 365;
		(async () => {
			try {
				const summary = await platformApi.feedback.summary(
					days,
					agentFilter === 'all' ? '' : agentFilter,
				);
				if (!cancelled) setFeedback(summary);
			} catch {
				// Feedback is additive — a backend without the endpoint just
				// hides the card.
				if (!cancelled) setFeedback(null);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [range, agentFilter, refreshKey]);

	const handleExport = async () => {
		const days = range === '7d' ? 7 : range === '30d' ? 30 : 365;
		setExporting(true);
		try {
			await downloadCsv(
				'/platform/usage/export.csv',
				{
					days: String(days),
					...(agentFilter !== 'all' ? { agent_id: agentFilter } : {}),
				},
				'usage-events.csv',
			);
			toast.success(t('usage.exportSuccess'));
		} catch (e) {
			toast.error(t('usage.exportFailed', { message: (e as Error).message }));
		} finally {
			setExporting(false);
		}
	};

	const busy = loading || agentsLoading;
	const ranges: Range[] = ['7d', '30d', 'all'];

	const card = (label: string, value: string, hint?: string, tone = 'bg-brand') => (
		<div className="flex flex-col gap-y-1 rounded-lg border bg-card p-3">
			<span className="flex items-center gap-x-1.5 text-xs text-muted-foreground">
				<i className={`size-1.5 shrink-0 rounded-full ${tone}`} />
				{label}
			</span>
			<span className="text-xl font-medium tabular-nums text-foreground">{value}</span>
			{hint ? <span className="text-[10px] text-muted-foreground">{hint}</span> : null}
		</div>
	);

	return (
		<div className="flex size-full flex-col gap-2 p-2">
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px] bg-card shadow-panel">
				<div className="flex flex-wrap items-end justify-between gap-3 p-[18px_18px_14px]">
					<div className="flex flex-col gap-y-1">
						<div className="flex items-center gap-x-2">
							<BarChart3 className="size-5 text-brand" />
							<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
								{t('usage.title')}
							</span>
						</div>
						<span className="text-xs text-muted-foreground">{t('usage.subtitle')}</span>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<select
							value={agentFilter}
							onChange={(e) => setAgentFilter(e.target.value)}
							className="h-8 rounded-md border border-input bg-transparent px-2 text-xs text-foreground outline-none"
						>
							<option value="all">{t('usage.allAgents')}</option>
							{agents.map((agent) => (
								<option key={agent.id} value={agent.id}>
									{agent.data.name}
								</option>
							))}
						</select>
						<div className="flex items-center rounded-md border border-input p-0.5">
							{ranges.map((value) => (
								<Button
									key={value}
									variant={range === value ? 'secondary' : 'ghost'}
									size="sm"
									className="h-7 px-2 text-xs"
									onClick={() => setRange(value)}
								>
									{t(`usage.range.${value}`)}
								</Button>
							))}
						</div>
						<Button
							variant="outline"
							size="sm"
							disabled={busy}
							onClick={() => setRefreshKey((key) => key + 1)}
						>
							<RefreshCw className={busy ? 'animate-spin' : undefined} />
							{t('usage.refresh')}
						</Button>
						<Button
							variant="outline"
							size="sm"
							disabled={exporting}
							onClick={() => void handleExport()}
						>
							<Download />
							{t('usage.exportCsv')}
						</Button>
					</div>
				</div>

				<div className="flex min-h-0 flex-1 flex-col gap-y-4 overflow-y-auto px-[18px] pb-[18px]">
					{busy ? (
						<div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
							{t('usage.loading')}
						</div>
					) : error ? (
						<div className="flex items-center gap-x-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
							<TriangleAlert className="size-4 shrink-0" />
							{t('usage.error', { message: error })}
						</div>
					) : (
						<>
							<div className={`grid grid-cols-2 gap-2 ${hasPrices ? 'md:grid-cols-5' : 'md:grid-cols-4'}`}>
								{card(t('usage.cards.calls'), formatNumber(totals.calls), undefined, 'bg-chart-1')}
								{card(t('usage.cards.input'), formatNumber(totals.input), undefined, 'bg-chart-2')}
								{card(t('usage.cards.output'), formatNumber(totals.output), undefined, 'bg-chart-5')}
								{card(
									t('usage.cards.cache'),
									formatNumber(totals.cacheRead),
									`${t('usage.cards.cacheWrite')} ${formatNumber(totals.cacheWrite)}`,
									'bg-chart-3',
								)}
								{hasPrices
									? card(
											t('usage.cards.cost'),
											totals.costKnown ? formatCost(totals.cost) : '—',
											t('usage.cards.costHint'),
											'bg-chart-4',
										)
									: null}
							</div>

							{feedback && feedback.totals.total > 0 ? (
								<section className="flex flex-col gap-y-2">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-sm font-medium text-foreground">
											{t('usage.feedback.title')}
										</span>
										<span className="text-[10px] text-muted-foreground">
											{t('usage.feedback.subtitle')}
										</span>
									</div>
									<div className="grid grid-cols-2 gap-2 md:grid-cols-4">
										{card(
											t('usage.feedback.up'),
											formatNumber(feedback.totals.up),
										)}
										{card(
											t('usage.feedback.down'),
											formatNumber(feedback.totals.down),
										)}
										{card(
											t('usage.feedback.satisfaction'),
											`${(feedback.totals.satisfaction * 100).toFixed(0)}%`,
										)}
										{card(
											t('usage.feedback.total'),
											formatNumber(feedback.totals.total),
										)}
									</div>
									{feedback.recent_comments.length > 0 ? (
										<div className="flex flex-col gap-1">
											{feedback.recent_comments.slice(0, 5).map((item) => (
												<div
													key={item.message_id}
													className="flex items-center gap-2 rounded-md border px-2 py-1 text-[11px]"
												>
													<span
														className={
															item.rating === 'up'
																? 'shrink-0 font-medium text-emerald-600 dark:text-emerald-400'
																: 'shrink-0 font-medium text-red-600 dark:text-red-400'
														}
													>
														{item.rating === 'up'
															? t('usage.feedback.up')
															: t('usage.feedback.down')}
													</span>
													<span
														className="min-w-0 flex-1 truncate text-foreground"
														title={item.comment}
													>
														{item.comment}
													</span>
													<span className="shrink-0 font-mono text-muted-foreground">
														{formatClock(item.created_at)}
													</span>
												</div>
											))}
										</div>
									) : null}
								</section>
							) : null}

							{external && external.totals.calls > 0 ? (
								<section className="flex flex-col gap-y-2">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-sm font-medium text-foreground">
											{t('usage.external.title')}
										</span>
										<span className="text-[10px] text-muted-foreground">
											{t('usage.external.subtitle')}
										</span>
									</div>
									<div className="grid grid-cols-3 gap-2">
										{card(
											t('usage.external.calls'),
											formatNumber(external.totals.calls),
										)}
										{card(
											t('usage.external.tokens'),
											formatNumber(
												external.totals.input + external.totals.output,
											),
										)}
										{card(
											t('usage.external.cost'),
											hasPrices ? formatCost(external.totals.cost) : '—',
										)}
									</div>
									<div className="grid grid-cols-4 gap-2">
										{card(
											t('usage.external.avgLatency'),
											formatDuration(external.latency.avg || null),
										)}
										{card(
											t('usage.external.p95'),
											formatDuration(external.latency.p95 || null),
										)}
										{card(
											t('usage.external.firstToken'),
											formatDuration(external.latency.first_token_avg || null),
										)}
										{card(
											t('usage.external.errorRate'),
											`${(external.latency.error_rate * 100).toFixed(1)}%`,
										)}
									</div>
									<div className="flex flex-col gap-1">
										{externalEvents.slice(0, 5).map((event) => (
											<div
												key={event.id}
												className="flex items-center gap-2 rounded-md border px-2 py-1 text-[11px]"
											>
												<span className="shrink-0 font-mono text-muted-foreground">
													{formatClock(event.created_at)}
												</span>
												<span className="min-w-0 flex-1 truncate text-foreground">
													{event.conversation_id || event.session_id}
												</span>
												<span className="shrink-0 tabular-nums text-muted-foreground">
													{formatNumber(event.input_tokens)} /{' '}
													{formatNumber(event.output_tokens)}
												</span>
												<span
													className={`shrink-0 tabular-nums ${
														event.status && event.status !== 'ok'
															? 'text-destructive'
															: 'text-muted-foreground'
													}`}
												>
													{event.status && event.status !== 'ok'
														? t('usage.external.failed')
														: formatDuration(event.latency_ms || null)}
												</span>
											</div>
										))}
									</div>
								</section>
							) : null}

							<section className="flex flex-col gap-y-2">
								<div className="flex items-center justify-between">
									<span className="text-sm font-medium text-foreground">
										{t('usage.chart.title')}
									</span>
									<div className="flex items-center gap-x-3 text-[10px] text-muted-foreground">
										<span className="flex items-center gap-x-1">
											<i className="size-2 rounded-sm bg-brand" />
											{t('usage.chart.input')}
										</span>
										<span className="flex items-center gap-x-1">
											<i className="size-2 rounded-sm bg-brand-2" />
											{t('usage.chart.output')}
										</span>
									</div>
								</div>
								{filtered.length === 0 ? (
									<div className="py-10 text-center text-xs text-muted-foreground">
										{t('usage.chart.empty')}
									</div>
								) : (
									<div className="flex h-36 items-end gap-1">
										{daily.map((day) => {
											const height = Math.max(2, (day.total / maxDaily) * 100);
											const inputShare =
												day.total > 0 ? (day.input / day.total) * 100 : 0;
											return (
												<div
													key={day.key}
													className="flex h-full flex-1 flex-col items-center justify-end gap-1"
													title={`${day.key}\n${t('usage.chart.input')} ${formatNumber(day.input)} · ${t('usage.chart.output')} ${formatNumber(day.output)}`}
												>
													<div
														className="flex w-full max-w-8 flex-col justify-end overflow-hidden rounded-t bg-muted"
														style={{ height: `${height}%` }}
													>
														<div
															className="w-full rounded-t-[2px] bg-brand-2"
															style={{ height: `${100 - inputShare}%` }}
														/>
														<div
															className="w-full bg-brand"
															style={{ height: `${inputShare}%` }}
														/>
													</div>
													<span className="text-[9px] text-muted-foreground">
														{day.label}
													</span>
												</div>
											);
										})}
									</div>
								)}
							</section>

							<section className="flex flex-col gap-y-2">
								<span className="text-sm font-medium text-foreground">
									{t('usage.byAgent.title')}
								</span>
								<div className="overflow-x-auto rounded-lg border">
									<table className="w-full text-left text-xs">
										<thead className="bg-muted/50 text-muted-foreground">
											<tr>
												<th className="px-3 py-2 font-medium">{t('usage.byAgent.agent')}</th>
												<th className="px-3 py-2 font-medium">{t('usage.byAgent.sessions')}</th>
												<th className="px-3 py-2 font-medium">{t('usage.byAgent.calls')}</th>
												<th className="px-3 py-2 text-right font-medium">{t('usage.byAgent.input')}</th>
												<th className="px-3 py-2 text-right font-medium">{t('usage.byAgent.output')}</th>
												<th className="px-3 py-2 text-right font-medium">{t('usage.byAgent.total')}</th>
												{hasPrices ? (
													<th className="px-3 py-2 text-right font-medium">{t('usage.byAgent.cost')}</th>
												) : null}
											</tr>
										</thead>
										<tbody>
											{byAgent.map((entry) => (
												<tr key={entry.name + entry.sessions.size} className="border-t">
													<td className="px-3 py-2 text-foreground">{entry.name}</td>
													<td className="px-3 py-2 tabular-nums">{entry.sessions.size}</td>
													<td className="px-3 py-2 tabular-nums">{formatNumber(entry.calls)}</td>
													<td className="px-3 py-2 text-right tabular-nums">{formatNumber(entry.input)}</td>
													<td className="px-3 py-2 text-right tabular-nums">{formatNumber(entry.output)}</td>
													<td className="px-3 py-2 text-right font-medium tabular-nums text-foreground">{formatNumber(entry.input + entry.output)}</td>
													{hasPrices ? (
														<td className="px-3 py-2 text-right tabular-nums text-muted-foreground">
															{entry.costKnown ? formatCost(entry.cost) : '—'}
														</td>
													) : null}
												</tr>
											))}
										</tbody>
									</table>
								</div>
							</section>

							<section className="flex flex-col gap-y-2">
								<span className="text-sm font-medium text-foreground">
									{t('usage.records.title')}
								</span>
								{groups.length === 0 ? (
									<div className="py-8 text-center text-xs text-muted-foreground">
										{t('usage.records.empty')}
									</div>
								) : (
									<div className="flex flex-col gap-y-2">
										{groups.map((group) => (
											<div
												key={group.sessionId}
												className="overflow-hidden rounded-lg border"
											>
												<div className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-muted/50 px-3 py-2">
													<span className="max-w-72 truncate text-xs font-medium text-foreground">
														{group.sessionName}
													</span>
													<span className="rounded-sm border border-border bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
														{group.agentName}
													</span>
													<span className="ml-auto text-[10px] tabular-nums text-muted-foreground">
														{t('usage.records.groupSummary', {
															calls: formatNumber(group.calls),
															input: formatNumber(group.input),
															output: formatNumber(group.output),
														})}
													</span>
													{hasPrices && group.costKnown ? (
														<span className="text-[10px] tabular-nums text-muted-foreground">
															{formatCost(group.cost)}
														</span>
													) : null}
												</div>
												<table className="w-full text-left text-xs">
													<thead className="text-muted-foreground">
														<tr className="border-t">
															<th className="w-12 px-3 py-1.5 text-right font-medium">
																{t('usage.records.step')}
															</th>
															<th className="w-28 px-3 py-1.5 font-medium">
																{t('usage.records.time')}
															</th>
															<th className="w-full max-w-0 px-3 py-1.5 font-medium">
																{t('usage.records.action')}
															</th>
															<th className="w-16 px-3 py-1.5 text-right font-medium">
																{t('usage.records.duration')}
															</th>
															<th className="w-24 px-3 py-1.5 text-right font-medium">
																{t('usage.records.input')}
															</th>
															<th className="w-20 px-3 py-1.5 text-right font-medium">
																{t('usage.records.output')}
															</th>
															<th className="w-24 px-3 py-1.5 text-right font-medium">
																{t('usage.records.cache')}
															</th>
															{hasPrices ? (
																<th className="w-20 px-3 py-1.5 text-right font-medium">
																	{t('usage.records.cost')}
																</th>
															) : null}
														</tr>
													</thead>
													<tbody>
														{group.records.map((record) => (
															<tr key={record.messageId} className="border-t">
																<td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
																	{record.step}
																</td>
																<td
																	className="whitespace-nowrap px-3 py-1.5 tabular-nums text-muted-foreground"
																	title={new Date(record.createdAt).toLocaleString('zh-CN', { hour12: false })}
																>
																	{formatClock(record.createdAt)}
																</td>
																<td className="max-w-0 px-3 py-1.5">
																	<div className="flex min-w-0 items-center gap-x-2">
																		<span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
																			{record.action === 'tool'
																				? `${t('usage.records.actionTool')}${record.toolName ? ` · ${record.toolName}` : ''}`
																				: record.action === 'thinking'
																					? t('usage.records.actionThinking')
																					: t('usage.records.actionReply')}
																		</span>
																		<span
																			className="truncate text-foreground"
																			title={record.preview}
																		>
																			{record.preview || '—'}
																		</span>
																	</div>
																</td>
																<td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums text-muted-foreground">
																	{formatDuration(record.durationMs)}
																</td>
																<td className="px-3 py-1.5 text-right tabular-nums">
																	{formatNumber(record.input)}
																</td>
																<td className="px-3 py-1.5 text-right tabular-nums">
																	{formatNumber(record.output)}
																</td>
																<td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
																	{formatNumber(record.cacheRead)}
																</td>
																{hasPrices ? (
																	<td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
																		{formatCost(record.cost)}
																	</td>
																) : null}
															</tr>
														))}
													</tbody>
												</table>
											</div>
										))}
									</div>
								)}
							</section>

							<p className="text-[10px] text-muted-foreground">{t('usage.note')}</p>
						</>
					)}
				</div>
			</div>
		</div>
	);
};
