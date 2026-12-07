import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, RefreshCw, Square, Terminal } from 'lucide-react';

import { platformApi } from '@/api';
import type { NodeRunStatus, RunStatus, TeamRunDetail } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useTranslation } from '@/i18n/useI18n';

const TERMINAL: RunStatus[] = ['completed', 'failed', 'cancelled'];

const STATUS_LABEL: Record<RunStatus, string> = {
	running: '运行中',
	completed: '已完成',
	failed: '失败',
	cancelled: '已取消',
};

const NODE_STATUS_LABEL: Record<NodeRunStatus, string> = {
	pending: '等待中',
	running: '执行中',
	completed: '完成',
	failed: '失败',
	skipped: '已跳过',
};

function statusVariant(status: RunStatus): 'default' | 'secondary' | 'destructive' | 'outline' {
	switch (status) {
		case 'completed':
			return 'default';
		case 'failed':
			return 'destructive';
		case 'cancelled':
			return 'outline';
		default:
			return 'secondary';
	}
}

function nodeDotClass(status: NodeRunStatus): string {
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

function JsonBlock({ value }: { value: unknown }) {
	if (value === undefined || value === null || value === '')
		return <span className="text-muted-foreground">—</span>;
	let text: string;
	try {
		text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	} catch {
		text = String(value);
	}
	return (
		<pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap break-all">
			{text}
		</pre>
	);
}

export default function RunDetailPage() {
	const { t } = useTranslation();
	const { runId = '' } = useParams();
	const navigate = useNavigate();
	const [data, setData] = useState<TeamRunDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [acting, setActing] = useState(false);
	const timer = useRef<number | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await platformApi.runs.get(runId);
			setData(res);
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		}
	}, [runId]);

	useEffect(() => {
		void load();
	}, [load]);

	// 轮询：非终态每 2s 刷新
	useEffect(() => {
		const status = data?.run.status;
		if (status && TERMINAL.includes(status)) {
			if (timer.current) window.clearInterval(timer.current);
			return;
		}
		timer.current = window.setInterval(() => void load(), 2000);
		return () => {
			if (timer.current) window.clearInterval(timer.current);
		};
	}, [data?.run.status, load]);

	const handleRerun = async () => {
		if (acting || !data) return;
		setActing(true);
		try {
			const res = await platformApi.runs.rerun(data.run.id);
			navigate(`/teams/runs/${res.run_id}`);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setActing(false);
		}
	};

	const handleCancel = async () => {
		if (acting || !data) return;
		setActing(true);
		try {
			await platformApi.runs.cancel(data.run.id);
			await load();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setActing(false);
		}
	};

	const status = data?.run.status;
	const terminal = status ? TERMINAL.includes(status) : false;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<div className="flex items-center gap-2">
					<Button variant="ghost" size="icon-sm" onClick={() => navigate('/teams')}>
						<ArrowLeft />
					</Button>
					<Terminal className="size-5 text-brand" />
					<div>
						<h1 className="text-base font-medium">{t('teamsPage.run.title')}</h1>
						<p className="font-mono text-xs text-muted-foreground">{runId}</p>
					</div>
				</div>
				<div className="flex items-center gap-2">
					{status ? (
						<Badge variant={statusVariant(status)}>{STATUS_LABEL[status]}</Badge>
					) : null}
					<Button variant="outline" size="sm" onClick={() => void load()}>
						<RefreshCw />
						{t('teamsPage.run.refresh')}
					</Button>
					{terminal ? (
						<Button size="sm" disabled={acting} onClick={() => void handleRerun()}>
							{acting ? <Spinner /> : <RefreshCw />}
							{t('teamsPage.run.rerun')}
						</Button>
					) : (
						<Button
							size="sm"
							variant="destructive"
							disabled={acting}
							onClick={() => void handleCancel()}
						>
							{acting ? <Spinner /> : <Square />}
							{t('teamsPage.run.cancel')}
						</Button>
					)}
				</div>
			</div>

			<div className="flex-1 overflow-auto p-4">
				{error ? (
					<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
						{error}
					</div>
				) : null}

				{data ? (
					<div className="mx-auto flex max-w-3xl flex-col gap-4">
						<div className="grid gap-3 sm:grid-cols-3">
							<div className="rounded-md border p-3 text-xs">
								<div className="text-muted-foreground">{t('teamsPage.run.startedAt')}</div>
								<div className="font-mono">{data.run.started_at || '—'}</div>
							</div>
							<div className="rounded-md border p-3 text-xs">
								<div className="text-muted-foreground">{t('teamsPage.run.finishedAt')}</div>
								<div className="font-mono">{data.run.finished_at || '—'}</div>
							</div>
							<div className="rounded-md border p-3 text-xs">
								<div className="text-muted-foreground">{t('teamsPage.run.error')}</div>
								<div className="break-all text-destructive">
									{data.run.error || '—'}
								</div>
							</div>
						</div>

						<div className="rounded-md border">
							<div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
								{t('teamsPage.run.input')}
							</div>
							<div className="p-3">
								<JsonBlock value={data.run.input} />
							</div>
						</div>

						<div className="rounded-md border">
							<div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
								{t('teamsPage.run.output')}
							</div>
							<div className="p-3">
								<JsonBlock value={data.run.output} />
							</div>
						</div>

						<div className="rounded-md border">
							<div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
								{t('teamsPage.run.nodes')}
							</div>
							<div className="divide-y">
								{data.nodes.length === 0 ? (
									<p className="p-4 text-center text-xs text-muted-foreground">
										—
									</p>
								) : (
									data.nodes.map((node) => {
										const open = expanded[node.node_id];
										return (
											<div key={node.node_id} className="px-3 py-2">
												<button
													type="button"
													className="flex w-full items-center gap-2 text-left"
													onClick={() =>
														setExpanded((s) => ({
															...s,
															[node.node_id]: !s[node.node_id],
														}))
													}
												>
													<span
														className={`size-2 shrink-0 rounded-full ${nodeDotClass(
															node.status,
														)}`}
													/>
													<span className="truncate text-sm font-medium">
														{node.label || node.node_id}
													</span>
													<Badge variant="secondary" className="text-[10px]">
														{node.type}
													</Badge>
													<span className="ml-auto text-xs text-muted-foreground">
														{NODE_STATUS_LABEL[node.status]}
													</span>
												</button>
												{open ? (
													<div className="mt-2 grid gap-2 sm:grid-cols-2">
														<div className="flex flex-col gap-1">
															<span className="text-[11px] text-muted-foreground">
																{t('teamsPage.run.nodeInput')}
															</span>
															<JsonBlock value={node.input} />
														</div>
														<div className="flex flex-col gap-1">
															<span className="text-[11px] text-muted-foreground">
																{t('teamsPage.run.nodeOutput')}
															</span>
															<JsonBlock value={node.output} />
														</div>
														{node.error ? (
															<div className="flex flex-col gap-1 sm:col-span-2">
																<span className="text-[11px] text-muted-foreground">
																	{t('teamsPage.run.error')}
																</span>
																<pre className="rounded-md bg-red-50 p-2 text-xs text-destructive dark:bg-red-950">
																	{node.error}
																</pre>
															</div>
														) : null}
													</div>
												) : null}
											</div>
										);
									})
								)}
							</div>
						</div>
					</div>
				) : (
					!error ? (
						<div className="flex justify-center py-16">
							<Spinner />
						</div>
					) : null
				)}
			</div>
		</div>
	);
}
