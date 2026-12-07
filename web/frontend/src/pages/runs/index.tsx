import { Activity, ChevronRight, RefreshCw, Search, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type { AgentView, ContentBlock, Msg } from '@/api';
import { agentApi, sessionApi } from '@/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { useTranslation } from '@/i18n/useI18n';

/** The API returns richer usage than the shared `Msg` type declares. */
interface Usage {
	input_tokens?: number;
	output_tokens?: number;
	cache_input_tokens?: number;
	cache_creation_input_tokens?: number;
}

type StepAction = 'tool' | 'reply' | 'thinking' | 'result';

interface StepRecord {
	id: string;
	step: number;
	action: StepAction;
	toolName: string | null;
	preview: string;
	createdAt: string;
	finishedAt: string | null;
	durationMs: number | null;
	input: number;
	output: number;
	cacheRead: number;
	raw: string;
}

/** One user turn plus the assistant replies that followed it. */
interface RunRecord {
	id: string;
	agentId: string;
	agentName: string;
	sessionId: string;
	sessionName: string;
	startedAt: string;
	userText: string;
	steps: StepRecord[];
	tokens: number;
	durationMs: number | null;
}

const SESSION_LIMIT = 5;
const MESSAGE_LIMIT = 100;
const CONCURRENCY = 3;

/** Runs `fn` over `items` with at most `limit` promises in flight. */
async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]);
		}
	});
	await Promise.all(workers);
	return results;
}

function clip(text: string, max = 60): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatNumber(value: number): string {
	return value.toLocaleString('en-US');
}

function formatClock(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const pad = (value: number) => `${value}`.padStart(2, '0');
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDuration(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function elapsed(start: string, end: string | null | undefined): number | null {
	if (!end) return null;
	const from = new Date(start).getTime();
	const to = new Date(end).getTime();
	if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
	return to - from;
}

function extractText(content: ContentBlock[]): string {
	return content
		.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
		.map((block) => block.text)
		.join(' ');
}

/** Classifies one assistant reply into the action the trace badge shows. */
function describeStep(content: ContentBlock[]): {
	action: StepAction;
	toolName: string | null;
	preview: string;
} {
	const call = content.find(
		(block): block is Extract<ContentBlock, { type: 'tool_call' }> => block.type === 'tool_call',
	);
	if (call) {
		return { action: 'tool', toolName: call.name, preview: clip(call.input, 110) };
	}

	const text = extractText(content);
	if (text.trim()) {
		return { action: 'reply', toolName: null, preview: clip(text, 110) };
	}

	const thinking = content.find(
		(block): block is Extract<ContentBlock, { type: 'thinking' }> => block.type === 'thinking',
	);
	if (thinking && thinking.thinking.trim()) {
		return { action: 'thinking', toolName: null, preview: clip(thinking.thinking, 110) };
	}

	const result = content.find(
		(block): block is Extract<ContentBlock, { type: 'tool_result' }> =>
			block.type === 'tool_result',
	);
	if (result) {
		return { action: 'result', toolName: result.name, preview: '' };
	}

	return { action: 'thinking', toolName: null, preview: '' };
}

/** Splits one session's messages into runs at each user message. */
function buildRuns(
	agent: AgentView,
	sessionId: string,
	sessionName: string,
	messages: Msg[],
): RunRecord[] {
	const runs: RunRecord[] = [];
	let current: RunRecord | null = null;

	for (const message of messages) {
		const content = message.content ?? [];

		if (message.role === 'user') {
			current = {
				id: `${sessionId}:${message.id}`,
				agentId: agent.id,
				agentName: agent.data.name,
				sessionId,
				sessionName,
				startedAt: message.created_at,
				userText: extractText(content),
				steps: [],
				tokens: 0,
				durationMs: null,
			};
			runs.push(current);
			continue;
		}

		if (message.role !== 'assistant' || !current) continue;

		const usage = message.usage as Usage | undefined;
		const input = usage?.input_tokens ?? 0;
		const output = usage?.output_tokens ?? 0;
		const { action, toolName, preview } = describeStep(content);

		current.steps.push({
			id: message.id,
			step: current.steps.length + 1,
			action,
			toolName,
			preview,
			createdAt: message.created_at,
			finishedAt: message.finished_at ?? null,
			durationMs: elapsed(message.created_at, message.finished_at),
			input,
			output,
			cacheRead: usage?.cache_input_tokens ?? 0,
			raw: JSON.stringify(content, null, 2),
		});
		current.tokens += input + output;
	}

	for (const run of runs) {
		const last = run.steps[run.steps.length - 1];
		run.durationMs = last ? elapsed(run.startedAt, last.finishedAt ?? last.createdAt) : null;
	}

	return runs;
}

/**
 * Run trace: one user message plus every assistant step that answered it.
 *
 * There is no aggregate run endpoint, so the page walks the five most
 * recent sessions of every agent and splits their messages into runs.
 */
export default function RunsPage() {
	const { t } = useTranslation();
	const [runs, setRuns] = useState<RunRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	const [query, setQuery] = useState('');
	const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);

		(async () => {
			try {
				const { agents } = await agentApi.list();
				const collected = await mapLimit(
					agents,
					CONCURRENCY,
					async (agent: AgentView) => {
						const { sessions } = await sessionApi.list(agent.id);
						const pairs = sessions.slice(0, SESSION_LIMIT).map((view) => ({
							agent,
							session: view.session,
						}));
						const perSession = await mapLimit(pairs, CONCURRENCY, async (pair) => {
							const { messages } = await sessionApi.messages(
								pair.session.id,
								pair.agent.id,
								{ limit: MESSAGE_LIMIT },
							);
							return buildRuns(
								pair.agent,
								pair.session.id,
								pair.session.config.name,
								messages,
							);
						});
						return perSession.flat();
					},
				);
				if (cancelled) return;
				setRuns(
					collected
						.flat()
						.sort(
							(a, b) =>
								new Date(b.startedAt).getTime() -
								new Date(a.startedAt).getTime(),
						),
				);
			} catch (e) {
				if (!cancelled) setError((e as Error).message);
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [refreshKey]);

	const filtered = useMemo(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return runs;
		return runs.filter((run) =>
			[run.sessionName, run.agentName, run.userText].some((field) =>
				field.toLowerCase().includes(needle),
			),
		);
	}, [runs, query]);

	const activeRun = useMemo(
		() => filtered.find((run) => run.id === selectedRunId) ?? filtered[0] ?? null,
		[filtered, selectedRunId],
	);

	const stats = useMemo(() => {
		const tokens = runs.reduce((sum, run) => sum + run.tokens, 0);
		const steps = runs.reduce((sum, run) => sum + run.steps.length, 0);
		return {
			runs: runs.length,
			tokens,
			avgSteps: runs.length > 0 ? steps / runs.length : 0,
		};
	}, [runs]);

	const toggleStep = (id: string) => {
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const actionLabel = (step: StepRecord): string => {
		if (step.action === 'tool') {
			return step.toolName
				? `${t('runsPage.action.tool')} · ${step.toolName}`
				: t('runsPage.action.tool');
		}
		if (step.action === 'result') {
			return step.toolName
				? `${t('runsPage.action.result')} · ${step.toolName}`
				: t('runsPage.action.result');
		}
		return step.action === 'thinking'
			? t('runsPage.action.thinking')
			: t('runsPage.action.reply');
	};

	const badgeVariant = (action: StepAction) => {
		if (action === 'tool') return 'default' as const;
		if (action === 'reply') return 'secondary' as const;
		return 'outline' as const;
	};

	const statCard = (label: string, value: string) => (
		<div className="flex flex-col gap-y-1 rounded-lg border bg-card p-3">
			<span className="text-xs text-muted-foreground">{label}</span>
			<span className="text-xl font-medium tabular-nums text-foreground">{value}</span>
		</div>
	);

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<Activity className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('runsPage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">
						{t('runsPage.subtitle')}
					</span>
				</div>
				<div className="flex items-center gap-x-2">
					<Badge variant="secondary" className="tabular-nums">
						{formatNumber(stats.runs)}
					</Badge>
					<Button
						variant="outline"
						size="sm"
						disabled={loading}
						onClick={() => setRefreshKey((key) => key + 1)}
					>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('runsPage.refresh')}
					</Button>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
				{loading ? (
					<div className="flex flex-1 flex-col items-center justify-center gap-y-2 text-sm text-muted-foreground">
						<Spinner className="size-5" />
						{t('runsPage.loading')}
					</div>
				) : error ? (
					<div className="flex flex-col items-start gap-y-3">
						<div className="flex w-full items-center gap-x-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
							<TriangleAlert className="size-4 shrink-0" />
							{t('runsPage.loadFailed', { message: error })}
						</div>
						<Button
							variant="outline"
							size="sm"
							onClick={() => setRefreshKey((key) => key + 1)}
						>
							{t('runsPage.retry')}
						</Button>
					</div>
				) : (
					<>
						<div className="grid shrink-0 grid-cols-3 gap-2">
							{statCard(t('runsPage.stats.runs'), formatNumber(stats.runs))}
							{statCard(t('runsPage.stats.tokens'), formatNumber(stats.tokens))}
							{statCard(t('runsPage.stats.avgSteps'), stats.avgSteps.toFixed(1))}
						</div>

						{runs.length === 0 ? (
							<Empty className="flex-1 border-none">
								<EmptyHeader>
									<EmptyMedia variant="icon">
										<Activity />
									</EmptyMedia>
									<EmptyTitle>{t('runsPage.noRuns')}</EmptyTitle>
									<EmptyDescription>{t('runsPage.noRunsHint')}</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<div className="flex min-h-0 flex-1 gap-3">
								<aside className="flex w-[380px] shrink-0 flex-col overflow-hidden rounded-lg border bg-card">
									<div className="relative shrink-0 border-b p-2">
										<Search className="pointer-events-none absolute top-1/2 left-4 size-3.5 -translate-y-1/2 text-muted-foreground" />
										<Input
											value={query}
											onChange={(e) => setQuery(e.target.value)}
											placeholder={t('runsPage.searchPlaceholder')}
											className="h-7 pl-8 text-xs"
										/>
									</div>
									<div className="min-h-0 flex-1 overflow-y-auto p-1">
										{filtered.length === 0 ? (
											<Empty className="border-none py-10">
												<EmptyHeader>
													<EmptyMedia variant="icon">
														<Search />
													</EmptyMedia>
													<EmptyTitle>
														{t('runsPage.listEmpty')}
													</EmptyTitle>
													<EmptyDescription>
														{t('runsPage.listEmptyHint')}
													</EmptyDescription>
												</EmptyHeader>
											</Empty>
										) : (
											filtered.map((run) => {
												const active = activeRun?.id === run.id;
												return (
													<button
														key={run.id}
														type="button"
														onClick={() => setSelectedRunId(run.id)}
														className={`flex w-full flex-col gap-y-1 rounded-md px-2.5 py-2 text-left transition-colors ${
															active
																? 'bg-muted'
																: 'hover:bg-muted/60'
														}`}
													>
														<div className="flex w-full items-center gap-x-2">
															<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
																{formatClock(run.startedAt)}
															</span>
															<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
																{run.sessionName}
															</span>
														</div>
														<span className="line-clamp-2 text-[11px] text-foreground/80">
															{run.userText
																? clip(run.userText, 60)
																: t('runsPage.emptyInput')}
														</span>
														<div className="flex flex-wrap items-center gap-x-1.5 text-[10px] tabular-nums text-muted-foreground">
															<span>
																{t('runsPage.stepCount', {
																	steps: run.steps.length,
																})}
															</span>
															<span>·</span>
															<span>
																{t('runsPage.tokenCount', {
																	tokens: formatNumber(run.tokens),
																})}
															</span>
															<span>·</span>
															<span>{formatDuration(run.durationMs)}</span>
														</div>
													</button>
												);
											})
										)}
									</div>
								</aside>

								<section className="min-w-0 flex-1 overflow-y-auto rounded-lg border bg-card p-3">
									{!activeRun ? (
										<div className="flex h-full items-center justify-center text-sm text-muted-foreground">
											{t('runsPage.noSelection')}
										</div>
									) : (
										<div className="flex flex-col gap-y-3">
											<div className="rounded-lg border bg-muted/40 p-3">
												<div className="mb-1.5 flex flex-wrap items-center gap-x-2 text-[10px] text-muted-foreground">
													<Badge
														variant="outline"
														className="h-4 px-1.5 text-[10px]"
													>
														{t('runsPage.trace.userInput')}
													</Badge>
													<span>{activeRun.agentName}</span>
													<span>·</span>
													<span className="truncate">
														{activeRun.sessionName}
													</span>
													<span>·</span>
													<span className="font-mono tabular-nums">
														{formatClock(activeRun.startedAt)}
													</span>
												</div>
												<p className="whitespace-pre-wrap break-words text-sm text-foreground">
													{activeRun.userText ||
														t('runsPage.emptyInput')}
												</p>
											</div>

											<div className="flex items-center gap-x-2 text-xs text-muted-foreground">
												<span className="font-medium text-foreground">
													{t('runsPage.trace.stepsTitle')}
												</span>
												<Separator
													orientation="vertical"
													className="h-3"
												/>
												<span className="tabular-nums">
													{t('runsPage.stepCount', {
														steps: activeRun.steps.length,
													})}
												</span>
												<span>·</span>
												<span className="tabular-nums">
													{t('runsPage.tokenCount', {
														tokens: formatNumber(activeRun.tokens),
													})}
												</span>
												<span>·</span>
												<span className="tabular-nums">
													{formatDuration(activeRun.durationMs)}
												</span>
											</div>

											{activeRun.steps.length === 0 ? (
												<div className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground">
													{t('runsPage.trace.noSteps')}
												</div>
											) : (
												<div className="flex flex-col gap-y-2">
													{activeRun.steps.map((step) => {
														const open = expanded.has(step.id);
														return (
															<div
																key={step.id}
																className="overflow-hidden rounded-lg border"
															>
																<button
																	type="button"
																	onClick={() =>
																		toggleStep(step.id)
																	}
																	className="flex w-full items-start gap-x-2 p-2.5 text-left hover:bg-muted/40"
																>
																	<ChevronRight
																		className={`mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform ${
																			open
																				? 'rotate-90'
																				: undefined
																		}`}
																	/>
																	<span className="mt-0.5 w-8 shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
																		#{step.step}
																	</span>
																	<div className="flex min-w-0 flex-1 flex-col gap-y-1">
																		<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
																			<Badge
																				variant={badgeVariant(
																					step.action,
																				)}
																				className="h-4 px-1.5 text-[10px]"
																			>
																				{actionLabel(step)}
																			</Badge>
																			<span className="text-[10px] tabular-nums text-muted-foreground">
																				{t(
																					'runsPage.trace.duration',
																				)}{' '}
																				{formatDuration(
																					step.durationMs,
																				)}
																			</span>
																			<span className="text-[10px] tabular-nums text-muted-foreground">
																				{t(
																					'runsPage.trace.input',
																				)}{' '}
																				{formatNumber(
																					step.input,
																				)}
																			</span>
																			<span className="text-[10px] tabular-nums text-muted-foreground">
																				{t(
																					'runsPage.trace.output',
																				)}{' '}
																				{formatNumber(
																					step.output,
																				)}
																			</span>
																			<span className="text-[10px] tabular-nums text-muted-foreground">
																				{t(
																					'runsPage.trace.cache',
																				)}{' '}
																				{formatNumber(
																					step.cacheRead,
																				)}
																			</span>
																		</div>
																		{step.preview ? (
																			<span className="break-words text-xs text-foreground/80">
																				{step.preview}
																			</span>
																		) : null}
																	</div>
																</button>
																{open ? (
																	<pre className="max-h-80 overflow-auto border-t bg-muted/40 p-3 text-[11px] leading-relaxed">
																		{step.raw}
																	</pre>
																) : null}
															</div>
														);
													})}
												</div>
											)}
										</div>
									)}
								</section>
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}
