import { ArrowLeft, GitBranch, MessageSquare, Play, RefreshCw, Send } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';

import { platformApi } from '@/api';
import type {
	NodeRunStatus,
	OrchestrationGraph,
	OrchestrationInput,
	RunStatus,
	TeamRunDetail,
} from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';

interface ChatMessage {
	role: 'user' | 'assistant';
	content: string;
}

const TERMINAL: RunStatus[] = ['completed', 'failed', 'cancelled'];

function toText(value: unknown): string {
	if (value === undefined || value === null || value === '') return '';
	return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function statusDotClass(status: NodeRunStatus | undefined): string {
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

export default function OrchestrationChat() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { templateId } = useParams<{ templateId: string }>();

	const [name, setName] = useState('');
	const [inputs, setInputs] = useState<OrchestrationInput[]>([]);
	const [values, setValues] = useState<Record<string, unknown>>({});
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [runDetail, setRunDetail] = useState<TeamRunDetail | null>(null);
	const [starting, setStarting] = useState(false);
	const [messages, setMessages] = useState<ChatMessage[]>([]);
	const [draft, setDraft] = useState('');
	const [sending, setSending] = useState(false);
	const timer = useRef<number | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);

	const running = runDetail?.run.status === 'running';

	useEffect(() => {
		if (!templateId) return;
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
				const graph = (tpl.payload?.graph ?? {}) as OrchestrationGraph;
				const list = Array.isArray(graph.inputs) ? graph.inputs : [];
				setInputs(list);
				const init: Record<string, unknown> = {};
				for (const inp of list) {
					if (inp.default !== undefined) init[inp.name] = inp.default;
					else if (inp.type === 'number') init[inp.name] = 0;
					else if (inp.type === 'boolean') init[inp.name] = false;
					else init[inp.name] = '';
				}
				setValues(init);
			})
			.catch((e) => setError((e as Error).message))
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [templateId, t]);

	useEffect(() => {
		if (!scrollRef.current) return;
		scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
	}, [messages, sending]);

	useEffect(
		() => () => {
			if (timer.current) window.clearTimeout(timer.current);
		},
		[],
	);

	const pollRun = useCallback(
		(runId: string) => {
			const tick = async () => {
				try {
					const detail = await platformApi.runs.get(runId);
					setRunDetail(detail);
					if (!TERMINAL.includes(detail.run.status)) {
						timer.current = window.setTimeout(tick, 1500);
						return;
					}
					setStarting(false);
					if (detail.run.status === 'failed') {
						toast.error(detail.run.error || '运行失败');
						return;
					}
					const agent = [...detail.nodes]
						.reverse()
						.find((n) => n.type === 'agent' && n.output);
					setMessages([
						{
							role: 'assistant',
							content: toText(agent ? agent.output : detail.run.output) || '（无输出）',
						},
					]);
				} catch {
					timer.current = window.setTimeout(tick, 2500);
				}
			};
			void tick();
		},
		[],
	);

	const startChat = async () => {
		if (!templateId || starting) return;
		const inputData: Record<string, unknown> = {};
		for (const inp of inputs) {
			const raw = values[inp.name];
			if (inp.type === 'json') {
				if (typeof raw === 'string' && raw.trim()) {
					try {
						inputData[inp.name] = JSON.parse(raw);
					} catch {
						toast.error(t('teamsPage.workbench.invalidInput', { name: inp.name }));
						return;
					}
				}
			} else if (raw !== undefined && raw !== '') {
				inputData[inp.name] = raw;
			}
		}
		setStarting(true);
		setMessages([]);
		setRunDetail(null);
		try {
			const res = await platformApi.teams.run(templateId, { input: inputData });
			pollRun(res.run_id);
		} catch (e) {
			toast.error((e as Error).message);
			setStarting(false);
		}
	};

	const send = async () => {
		const text = draft.trim();
		if (!text || sending || !runDetail) return;
		setSending(true);
		const next = [...messages, { role: 'user' as const, content: text }];
		setMessages(next);
		setDraft('');
		try {
			const res = await platformApi.runs.chat(runDetail.run.id, text);
			setMessages([...next, { role: 'assistant' as const, content: res.reply }]);
		} catch (e) {
			toast.error((e as Error).message);
		} finally {
			setSending(false);
		}
	};

	const nodeStatus = useMemo(() => {
		const map: Record<string, NodeRunStatus> = {};
		runDetail?.nodes.forEach((n) => {
			map[n.node_id] = n.status;
		});
		return map;
	}, [runDetail]);

	if (loading) {
		return (
			<div className="flex h-full items-center justify-center">
				<Spinner />
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
				<Button variant="ghost" size="icon-sm" onClick={() => navigate('/teams')}>
					<ArrowLeft />
				</Button>
				<span className="text-sm font-medium">{name}</span>
				{runDetail ? (
					<Badge variant={runDetail.run.status === 'failed' ? 'destructive' : 'secondary'}>
						{t(`teamsPage.workbench.runStatus.${runDetail.run.status}`)}
					</Badge>
				) : null}
				<div className="ml-auto flex items-center gap-2">
					<Button
						size="sm"
						variant="outline"
						onClick={() => navigate(`/teams/orchestrate/${templateId}`)}
					>
						<GitBranch />
						{t('teamsPage.openCanvas')}
					</Button>
					{runDetail ? (
						<Button size="sm" variant="outline" onClick={() => void startChat()}>
							<RefreshCw />
							{t('teamsPage.chatPage.restart')}
						</Button>
					) : null}
				</div>
			</div>

			{error ? (
				<div className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive">
					{error}
				</div>
			) : null}

			<div className="flex min-h-0 flex-1">
				<aside className="flex w-72 shrink-0 flex-col gap-3 border-r bg-card p-3">
					<div className="flex flex-col gap-3 rounded-lg border bg-background p-3">
						<span className="text-xs font-medium">{t('teamsPage.workbench.tabInputs')}</span>
						<div className="flex flex-col gap-2">
						{inputs.length === 0 ? (
							<p className="text-[11px] text-muted-foreground">
								{t('teamsPage.chatPage.noInputs')}
							</p>
						) : (
							inputs.map((inp) => (
								<div key={inp.name} className="flex flex-col gap-1">
									<Label className="text-xs">{inp.label || inp.name}</Label>
									{inp.type === 'boolean' ? (
										<label className="flex items-center gap-2 text-xs">
											<Checkbox
												checked={values[inp.name] === true}
												onCheckedChange={(c) =>
													setValues((s) => ({ ...s, [inp.name]: c === true }))
												}
											/>
											{t('teamsPage.workbench.trueLabel')}
										</label>
									) : inp.type === 'json' ? (
										<Textarea
											value={String(values[inp.name] ?? '')}
											onChange={(e) =>
												setValues((s) => ({ ...s, [inp.name]: e.target.value }))
											}
											rows={3}
											className="font-mono text-xs"
										/>
									) : (
										<Input
											type={inp.type === 'number' ? 'number' : 'text'}
											value={String(values[inp.name] ?? '')}
											onChange={(e) =>
												setValues((s) => ({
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
					<Button disabled={starting} onClick={() => void startChat()}>
						{starting ? <Spinner /> : <Play />}
						{t('teamsPage.chatPage.start')}
					</Button>
					</div>

					{runDetail ? (
						<div className="flex min-h-0 flex-col gap-1 overflow-y-auto rounded-lg border bg-background p-3">
							<span className="text-xs font-medium">
								{t('teamsPage.chatPage.nodeStatus')}
							</span>
							{runDetail.nodes.map((n) => (
								<div
									key={n.node_id}
									className="flex items-center gap-2 rounded px-1 py-1 text-[11px]"
								>
									<span
										className={cn('size-2 rounded-full', statusDotClass(nodeStatus[n.node_id]))}
									/>
									<span className="min-w-0 flex-1 truncate">{n.label || n.node_id}</span>
									<code className="text-[10px] text-muted-foreground">{n.node_id}</code>
								</div>
							))}
						</div>
					) : null}
				</aside>

				<main className="flex min-w-0 flex-1 flex-col">
					<div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
						{messages.length === 0 && !running ? (
							<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
								<div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
									<MessageSquare className="size-5" />
								</div>
								<p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
									{t('teamsPage.chatPage.empty')}
								</p>
							</div>
						) : null}
						{messages.map((m, i) => (
							<div
								key={i}
								className={cn(
									'max-w-[80%] rounded-2xl px-3 py-2 text-sm break-words whitespace-pre-wrap',
									m.role === 'user'
										? 'self-end bg-brand text-white'
										: 'self-start bg-muted',
								)}
							>
								{m.content}
							</div>
						))}
						{running || starting ? (
							<div className="flex items-center gap-2 self-start text-xs text-muted-foreground">
								<Spinner />
								{t('teamsPage.workbench.runningHint')}
							</div>
						) : null}
					</div>
					<div className="flex shrink-0 items-center gap-2 border-t p-3">
						<Input
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === 'Enter' && !e.shiftKey) {
									e.preventDefault();
									void send();
								}
							}}
							placeholder={t('teamsPage.workbench.chatPlaceholder')}
							disabled={!runDetail || running || sending}
							className="h-9"
						/>
						<Button
							onClick={() => void send()}
							disabled={!runDetail || running || sending || !draft.trim()}
						>
							{sending ? <Spinner /> : <Send />}
						</Button>
					</div>
				</main>
			</div>
		</div>
	);
}
