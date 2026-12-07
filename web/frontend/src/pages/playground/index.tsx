
import { EventType } from '@agentscope-ai/agentscope/event';
import type { UserConfirmResultEvent } from '@agentscope-ai/agentscope/event';
import { UserMsg } from '@agentscope-ai/agentscope/message';
import type { Msg, ToolCallBlock } from '@agentscope-ai/agentscope/message';
import { Boxes, Brain, PenLine, Plus, Send, Wrench } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { chatApi, sessionApi } from '@/api';
import type { ChatModelConfig, PermissionMode, SessionStatus, SessionView } from '@/api';
import { ConfirmCard } from '@/components/chat/ConfirmCard';
import { Markdown } from '@/components/markdown';
import { WorkspaceScopeProvider } from '@/components/markdown/WorkspaceScope';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useAgents } from '@/hooks/useAgents';
import { useAvailableModels } from '@/hooks/useAvailableModels';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';

/** Joined text blocks of a message, which is what the chat column renders. */
function messageText(message: Msg): string {
	return message.content
		.map((block) => (block.type === 'text' ? block.text : ''))
		.filter(Boolean)
		.join('\n\n')
		.trim();
}

function clip(text: string, max = 90): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** One block-level step inside an assistant reply, shown live as it streams. */
interface BlockStep {
	key: string;
	kind: 'tool' | 'text' | 'thinking';
	name: string | null;
	preview: string;
}

/** Splits an assistant message into its visible sub-steps (tool calls and text). */
function blockStepsOf(message: Msg): BlockStep[] {
	const steps: BlockStep[] = [];
	message.content.forEach((block, index) => {
		if (block.type === 'tool_call') {
			steps.push({
				key: `${message.id}-${index}`,
				kind: 'tool',
				name: block.name,
				preview: clip(block.input),
			});
		} else if (block.type === 'text' && block.text.trim()) {
			steps.push({
				key: `${message.id}-${index}`,
				kind: 'text',
				name: null,
				preview: clip(block.text),
			});
		} else if (block.type === 'thinking') {
			steps.push({
				key: `${message.id}-${index}`,
				kind: 'thinking',
				name: null,
				preview: '',
			});
		}
	});
	return steps;
}

type StepAction = 'tool' | 'reply' | 'thinking';

/** What one assistant reply did: call a tool, write text, or only think. */
function describeStep(message: Msg): { action: StepAction; toolName: string | null } {
	let toolName: string | null = null;
	let hasText = false;
	let hasThinking = false;
	for (const block of message.content) {
		if (block.type === 'tool_call') {
			toolName = block.name;
		} else if (block.type === 'text') {
			if (block.text.trim()) hasText = true;
		} else if (block.type === 'thinking') {
			hasThinking = true;
		}
	}
	if (toolName) return { action: 'tool', toolName };
	if (hasText) return { action: 'reply', toolName: null };
	if (hasThinking) return { action: 'thinking', toolName: null };
	return { action: 'reply', toolName: null };
}

function durationOf(message: Msg): number | null {
	if (!message.finished_at) return null;
	const start = new Date(message.created_at).getTime();
	const end = new Date(message.finished_at).getTime();
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	return Math.max(0, end - start);
}

/**
 * The tool call a reply is parked on, if any. A session waiting for
 * human-in-the-loop approval has exactly one tool call in `asking`
 * state and will not progress until it is confirmed or denied.
 */
function askingToolCall(
	messages: Msg[],
): { replyId: string; toolCall: ToolCallBlock } | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== 'assistant') continue;
		for (const block of message.content) {
			if (block.type === 'tool_call' && block.state === 'asking') {
				return { replyId: message.id, toolCall: block };
			}
		}
	}
	return null;
}

function formatDuration(ms: number | null): string {
	if (ms === null) return '—';
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Reads the permission mode a session was last left in. */
function permissionModeOf(view: SessionView): PermissionMode | null {
	const context = (view.session.state as {
		permission_context?: { mode?: string };
	}).permission_context;
	const mode = context?.mode;
	if (
		mode === 'default' ||
		mode === 'accept_edits' ||
		mode === 'explore' ||
		mode === 'bypass' ||
		mode === 'dont_ask'
	) {
		return mode;
	}
	return null;
}

/** `MM-DD HH:mm`, for the session history list. */
function formatClock(iso: string): string {
	const date = new Date(iso);
	const pad = (value: number) => `${value}`.padStart(2, '0');
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Playground for one agent: config summary on the left, a throwaway
 * chat session in the middle, and the per-call step trace on the right.
 */
export default function PlaygroundPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { agentId } = useParams<{ agentId: string }>();
	const { agents, loading } = useAgents();
	const { groups: modelGroups } = useAvailableModels();
	const agent = agents.find((item) => item.id === agentId) ?? null;

	const [sessionId, setSessionId] = useState<string | null>(null);
	const [sessions, setSessions] = useState<SessionView[]>([]);
	const [messages, setMessages] = useState<Msg[]>([]);
	const [modelConfig, setModelConfig] = useState<ChatModelConfig | null>(null);
	const [draft, setDraft] = useState('');
	const [creating, setCreating] = useState(false);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** Set when a poll timed out while the run may still be going — offers resume. */
	const [resumable, setResumable] = useState(false);
	/** Live session status, so the header can say what is actually happening. */
	const [runStatus, setRunStatus] = useState<SessionStatus | null>(null);
	/** A tool call parked on human approval — the run cannot continue without it. */
	const [pendingConfirm, setPendingConfirm] = useState<{
		replyId: string;
		toolCall: ToolCallBlock;
	} | null>(null);
	const [expanded, setExpanded] = useState<string | null>(null);
	/**
	 * How much the agent may do without asking. Long research runs call
	 * tools dozens of times; on `default` every call parks the run on an
	 * approval card, which looked like a hang before it was surfaced.
	 */
	const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// A different agent means a different session and conversation.
	useEffect(() => {
		setSessionId(null);
		setSessions([]);
		setMessages([]);
		setError(null);
		setResumable(false);
		setRunStatus(null);
		setPendingConfirm(null);
		setDraft('');
		setExpanded(null);
	}, [agentId]);

	// Load the agent's sessions once: they feed the model default AND the
	// history list, and the most recent one is auto-opened so re-entering
	// the playground doesn't look like everything vanished.
	useEffect(() => {
		if (!agentId) return;
		let cancelled = false;
		sessionApi
			.list(agentId)
			.then((res) => {
				if (cancelled) return;
				setSessions(res.sessions);
				const configured = res.sessions
					.map((view) => view.session.config.chat_model_config)
					.find((config) => config != null);
				if (configured) setModelConfig(configured);
				const latest = res.sessions[0];
				if (latest) {
					setSessionId(latest.session.id);
					setRunStatus(latest.status);
					const mode = permissionModeOf(latest);
					if (mode) setPermissionMode(mode);
					sessionApi
						.messages(latest.session.id, agentId, { limit: 50 })
						.then((history) => {
							if (cancelled) return;
							setMessages(history.messages);
							const asking = askingToolCall(history.messages);
							if (asking) setPendingConfirm(asking);
						})
						.catch(() => {
							// History is a convenience; ignore failures.
						});
				}
			})
			.catch(() => {
				// The list is informational only; leave everything unset on failure.
			});
		return () => {
			cancelled = true;
		};
	}, [agentId]);

	// No prior session to inherit from (fresh agent): fall back to the
	// first available model, mirroring the chat page's auto-select.
	useEffect(() => {
		if (modelConfig) return;
		const firstType = Object.keys(modelGroups)[0];
		const firstItem = firstType ? modelGroups[firstType]?.[0] : undefined;
		const firstModel = firstItem?.models[0];
		if (!firstType || !firstItem || !firstModel) return;
		setModelConfig({
			type: firstType,
			credential_id: firstItem.credential.id,
			model: firstModel.name,
			model_class: firstModel.model_class,
			parameters: {},
		});
	}, [modelGroups, modelConfig]);

	const steps = useMemo(
		() => messages.filter((message) => message.role === 'assistant'),
		[messages],
	);

	const totals = useMemo(
		() =>
			steps.reduce(
				(acc, message) => ({
					calls: acc.calls + 1,
					input: acc.input + (message.usage?.input_tokens ?? 0),
					output: acc.output + (message.usage?.output_tokens ?? 0),
				}),
				{ calls: 0, input: 0, output: 0 },
			),
		[steps],
	);

	const handlePermissionModeChange = async (mode: PermissionMode) => {
		setPermissionMode(mode);
		if (!sessionId || !agentId) return;
		try {
			await sessionApi.update(
				sessionId,
				agentId,
				{ permission_mode: mode },
				{ silent: true },
			);
		} catch (e) {
			setError((e as Error).message);
		}
	};

	const refreshSessions = async () => {
		if (!agentId) return;
		try {
			const res = await sessionApi.list(agentId);
			if (mountedRef.current) setSessions(res.sessions);
		} catch {
			// The list is informational; keep the stale copy on failure.
		}
	};

	const handleOpenSession = async (view: SessionView) => {
		if (!agentId || sending) return;
		setSessionId(view.session.id);
		setMessages([]);
		setError(null);
		setResumable(false);
		setPendingConfirm(null);
		setRunStatus(view.status);
		const mode = permissionModeOf(view);
		if (mode) setPermissionMode(mode);
		setExpanded(null);
		try {
			const history = await sessionApi.messages(view.session.id, agentId, {
				limit: 50,
			});
			if (!mountedRef.current) return;
			setMessages(history.messages);
			// A parked session is still waiting on you — surface the card
			// immediately instead of looking frozen.
			const asking = askingToolCall(history.messages);
			if (asking) setPendingConfirm(asking);
		} catch {
			// Empty thread on failure; the composer still works.
		}
	};

	const handleCreateSession = async () => {
		if (!agent) return;
		if (!modelConfig) {
			setError(t('playgroundPage.noModel'));
			return;
		}
		setCreating(true);
		setError(null);
		setResumable(false);
		setPendingConfirm(null);
		setRunStatus('idle');
		try {
			const res = await sessionApi.create({
				agent_id: agent.id,
				chat_model_config: modelConfig,
			});
			setSessionId(res.session_id);
			setMessages([]);
			setExpanded(null);
			if (permissionMode !== 'default') {
				void sessionApi
					.update(
						res.session_id,
						agent.id,
						{ permission_mode: permissionMode },
						{ silent: true },
					)
					.catch((e: Error) => setError(e.message));
			}
			void refreshSessions();
		} finally {
			if (mountedRef.current) setCreating(false);
		}
	};

	/**
	 * Polls the session until the run is over.
	 *
	 * Three endings matter and only one is an error:
	 *  - a tool call parks on `awaiting_permission` → show the approval card;
	 *  - the session goes idle without a finished reply → the run died, say so;
	 *  - no progress for 2 minutes → pause (resumable), the run may still be alive.
	 * Checking `SessionStatus` matters because a parked run keeps
	 * `is_running` false and never sets `finished_at`, which used to
	 * look like an infinite spinner.
	 */
	const pollUntilDone = async (
		targetSessionId: string,
		targetAgentId: string,
		assistantBaseline: number,
	) => {
		const hardDeadline = Date.now() + 600_000;
		let idleDeadline = Date.now() + 120_000;
		let lastProgress = '';
		let sawRunning = false;
		let outcome: 'done' | 'awaiting' | 'stopped' | 'timeout' = 'timeout';
		while (Date.now() < Math.min(hardDeadline, idleDeadline)) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 1500);
			});
			if (!mountedRef.current) return;

			const [history, list] = await Promise.all([
				sessionApi.messages(targetSessionId, targetAgentId, { limit: 50 }),
				sessionApi.list(targetAgentId).catch(() => null),
			]);
			if (!mountedRef.current) return;
			setMessages(history.messages);

			const status =
				list?.sessions.find((view) => view.session.id === targetSessionId)
					?.status ?? null;
			setRunStatus(status);
			if (status === 'running') sawRunning = true;

			const lastMessage = history.messages[history.messages.length - 1];
			const progress = `${history.messages.length}:${lastMessage?.content.length ?? 0}`;
			if (progress !== lastProgress) {
				lastProgress = progress;
				idleDeadline = Date.now() + 120_000;
			}

			const asking = askingToolCall(history.messages);
			if (asking) {
				setPendingConfirm(asking);
				outcome = 'awaiting';
				break;
			}

			const assistant = history.messages.filter(
				(message) => message.role === 'assistant',
			);
			const last = assistant[assistant.length - 1];
			// A failed model call carries finished_reason "error" and
			// never gets finished_at — stop polling instead of waiting out the timeout.
			const failed =
				(last as (Msg & { finished_reason?: string }) | undefined)
					?.finished_reason === 'error';
			if (
				assistant.length > assistantBaseline &&
				last &&
				(last.finished_at || failed)
			) {
				if (failed) setError(t('playgroundPage.callFailed'));
				outcome = 'done';
				break;
			}

			// The session really is idle: no worker holds it and no tool is
			// asking, so the run ended without producing a finished reply
			// (process crash, interrupted, exceeded iterations).
			if (sawRunning && (status === 'idle' || status === null)) {
				outcome = 'stopped';
				break;
			}
		}
		if (!mountedRef.current || outcome === 'awaiting' || outcome === 'done') return;
		if (outcome === 'stopped') {
			setRunStatus('idle');
			setError(t('playgroundPage.stopped'));
			return;
		}
		setError(t('playgroundPage.timeout'));
		setResumable(true);
	};

	/** Sends a human-in-the-loop decision, then resumes watching the run. */
	const handleConfirmToolCall = async (
		confirm: boolean,
		rules?: ToolCallBlock['suggested_rules'],
	) => {
		if (!agent || !sessionId || !pendingConfirm) return;
		const event: UserConfirmResultEvent = {
			type: EventType.USER_CONFIRM_RESULT,
			id: crypto.randomUUID(),
			created_at: new Date().toISOString(),
			reply_id: pendingConfirm.replyId,
			confirm_results: [
				{
					confirmed: confirm,
					tool_call: pendingConfirm.toolCall,
					rules: rules ?? null,
				},
			],
		};
		setPendingConfirm(null);
		setError(null);
		setSending(true);
		try {
			await chatApi.trigger({
				agent_id: agent.id,
				session_id: sessionId,
				input: event,
			});
			await pollUntilDone(sessionId, agent.id, steps.length - 1);
		} finally {
			if (mountedRef.current) setSending(false);
		}
	};

	const handleSend = async () => {
		const text = draft.trim();
		if (!text || !agent || !sessionId || sending) return;
		const targetAgentId = agent.id;
		const targetSessionId = sessionId;
		const assistantBaseline = steps.length;

		setDraft('');
		setSending(true);
		setError(null);
		setResumable(false);
		setPendingConfirm(null);
		setRunStatus('running');

		try {
			const userMessage = UserMsg({
				name: 'user',
				content: [
					{
						type: 'text',
						text,
						id: crypto.randomUUID(),
						created_at: new Date().toISOString(),
					},
				],
			});
			await chatApi.trigger({
				agent_id: targetAgentId,
				session_id: targetSessionId,
				input: userMessage,
			});
			if (!mountedRef.current) return;
			setMessages((previous) => [...previous, userMessage]);
			await pollUntilDone(targetSessionId, targetAgentId, assistantBaseline);
		} finally {
			if (mountedRef.current) setSending(false);
		}
	};

	/** Resumes waiting on the current run after an idle timeout. */
	const handleResume = async () => {
		if (!agent || !sessionId || sending) return;
		setSending(true);
		setError(null);
		setResumable(false);
		try {
			await pollUntilDone(sessionId, agent.id, steps.length - 1);
		} finally {
			if (mountedRef.current) setSending(false);
		}
	};

	if (loading) {
		return (
			<div className="flex h-full items-center justify-center">
				<Spinner className="text-muted-foreground" />
			</div>
		);
	}

	if (!agent) {
		return (
			<div className="flex h-full flex-col">
				<div className="flex shrink-0 items-end justify-between gap-3 border-b px-4 py-3">
					<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
						{t('playgroundPage.title')}
					</span>
				</div>
				<div className="flex flex-1 items-center justify-center p-4">
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Boxes />
							</EmptyMedia>
							<EmptyTitle>{t('playgroundPage.notFound')}</EmptyTitle>
							<EmptyDescription>
								{t('playgroundPage.notFoundDescription')}
							</EmptyDescription>
						</EmptyHeader>
						<EmptyContent>
							<Button variant="outline" onClick={() => navigate('/agents')}>
								{t('playgroundPage.backToAgents')}
							</Button>
						</EmptyContent>
					</Empty>
				</div>
			</div>
		);
	}

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{agent.data.name}
						</span>
						<Badge variant="secondary">{t('playgroundPage.title')}</Badge>
					</div>
					<span className="text-xs text-muted-foreground">
						{t('playgroundPage.subtitle')}
					</span>
				</div>
				<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
					<span className="rounded-md border px-2 py-1 tabular-nums">
						{t('playgroundPage.stats.calls', { value: totals.calls })}
					</span>
					<span className="rounded-md border px-2 py-1 tabular-nums">
						{t('playgroundPage.stats.tokens', {
							input: totals.input,
							output: totals.output,
						})}
					</span>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4 lg:flex-row lg:overflow-hidden">
				<WorkspaceScopeProvider
					agentId={agentId ?? null}
					sessionId={sessionId}
					cwd={null}
				>
				<aside className="flex w-full shrink-0 flex-col gap-3 rounded-xl border bg-card p-4 lg:w-[280px]">
					<span className="text-sm font-medium text-foreground">
						{t('playgroundPage.config.title')}
					</span>
					<div className="flex flex-col gap-y-0.5">
						<span className="text-[10px] text-muted-foreground">
							{t('playgroundPage.config.name')}
						</span>
						<span className="truncate text-sm text-foreground">
							{agent.data.name}
						</span>
					</div>
					<div className="flex flex-col gap-y-0.5">
						<span className="text-[10px] text-muted-foreground">
							{t('playgroundPage.config.model')}
						</span>
						<span className="truncate font-mono text-xs text-foreground">
							{modelConfig?.model ?? t('playgroundPage.config.modelUnknown')}
						</span>
					</div>
					<div className="flex flex-col gap-y-1">
						<span className="text-[10px] text-muted-foreground">
							{t('playgroundPage.config.systemPrompt')}
						</span>
						<div className="max-h-48 overflow-y-auto font-mono text-xs break-words whitespace-pre-wrap rounded-md bg-muted p-2 text-foreground">
							{agent.data.system_prompt || t('playgroundPage.config.promptEmpty')}
						</div>
					</div>
					<div className="flex flex-col gap-y-1">
						<span className="text-[10px] text-muted-foreground">
							{t('playgroundPage.permission.title')}
						</span>
						<Select
							value={permissionMode}
							onValueChange={(value) =>
								void handlePermissionModeChange(value as PermissionMode)
							}
						>
							<SelectTrigger size="sm" className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="default">
									{t('playgroundPage.permission.ask')}
								</SelectItem>
								<SelectItem value="accept_edits">
									{t('playgroundPage.permission.acceptEdits')}
								</SelectItem>
								<SelectItem value="bypass">
									{t('playgroundPage.permission.bypass')}
								</SelectItem>
							</SelectContent>
						</Select>
						<span className="text-[10px] text-muted-foreground">
							{t('playgroundPage.permission.hint')}
						</span>
					</div>
					<Button
						variant="outline"
						size="sm"
						onClick={() => navigate(`/resources/${agent.id}`)}
					>
						<Boxes />
						{t('playgroundPage.config.resources')}
					</Button>
					<Button size="sm" onClick={() => void handleCreateSession()} disabled={creating}>
						<Plus />
						{creating
							? t('playgroundPage.creating')
							: t('playgroundPage.newSession')}
					</Button>
					{sessions.length > 0 ? (
						<div className="flex min-h-0 flex-col gap-y-1">
							<span className="text-[10px] text-muted-foreground">
								{t('playgroundPage.history.title')}
							</span>
							<div className="flex max-h-56 flex-col gap-y-0.5 overflow-y-auto">
								{sessions.map((view) => {
									const active = view.session.id === sessionId;
									return (
										<button
											key={view.session.id}
											type="button"
											onClick={() => void handleOpenSession(view)}
											className={cn(
												'flex flex-col gap-y-0.5 rounded-md border px-2 py-1.5 text-left transition-colors',
												active
													? 'border-primary/40 bg-primary/5'
													: 'border-transparent hover:bg-muted',
											)}
										>
											<span className="truncate text-xs text-foreground">
												{view.session.config.name || view.session.id}
											</span>
											<span className="font-mono text-[9px] text-muted-foreground">
												{formatClock(view.session.created_at)}
											</span>
										</button>
									);
								})}
							</div>
						</div>
					) : null}
				</aside>

				<section className="flex min-h-[360px] min-w-0 flex-1 flex-col overflow-hidden rounded-xl border bg-card">
					<div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
						<span className="text-sm font-medium text-foreground">
							{t('playgroundPage.session.title')}
						</span>
						<div className="flex min-w-0 items-center gap-2">
							{runStatus ? (
								<Badge
									variant={
										runStatus === 'running' || pendingConfirm
											? 'secondary'
											: 'outline'
									}
									className="shrink-0 text-[10px]"
								>
									{t(`playgroundPage.status.${runStatus}`)}
								</Badge>
							) : null}
							{sessionId ? (
								<span className="truncate font-mono text-[10px] text-muted-foreground">
									{sessionId}
								</span>
							) : null}
						</div>
					</div>

					<div className="flex-1 space-y-3 overflow-y-auto p-3">
						{messages.length === 0 ? (
							<p className="py-10 text-center text-xs text-muted-foreground">
								{sessionId
									? t('playgroundPage.session.emptyThread')
									: t('playgroundPage.session.noneDescription')}
							</p>
						) : (
							messages.map((message) => {
								if (message.role === 'system') return null;
								const text = messageText(message);
								const isUser = message.role === 'user';
								return (
									<div
										key={message.id}
										className={cn(
											'flex flex-col gap-y-1',
											isUser ? 'items-end' : 'items-start',
										)}
									>
										<span className="text-[10px] text-muted-foreground">
											{isUser
												? t('playgroundPage.you')
												: t('playgroundPage.assistant')}
										</span>
										{isUser ? (
											<div className="max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm break-words whitespace-pre-wrap text-primary-foreground">
												{text}
											</div>
										) : (
											<div className="flex w-full max-w-[85%] flex-col gap-y-1.5">
												{message.content.map((block, blockIndex) => {
													if (block.type === 'text') {
														if (!block.text.trim()) return null;
														return (
															<div
																key={blockIndex}
																className="rounded-lg bg-muted px-3 py-2 text-sm text-foreground"
															>
																<Markdown>{block.text}</Markdown>
															</div>
														);
													}
													if (block.type === 'tool_call') {
														return (
															<div
																key={blockIndex}
																className="flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-[11px]"
															>
																<Wrench className="size-3 shrink-0 text-muted-foreground" />
																<span className="truncate font-mono text-foreground">
																	{block.name}
																</span>
																<span className="ml-auto shrink-0 text-muted-foreground">
																	{t(
																		`playgroundPage.toolState.${block.state ?? 'running'}`,
																	)}
																</span>
															</div>
														);
													}
													if (block.type === 'thinking') {
														return (
															<div
																key={blockIndex}
																className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground"
															>
																<Brain className="size-3 shrink-0" />
																{t('playgroundPage.steps.thinking')}
															</div>
														);
													}
													return null;
												})}
												{message.content.length === 0 ? (
													<div className="flex items-center gap-1.5 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
														<Spinner className="size-3" />
														{t('playgroundPage.steps.running')}
													</div>
												) : null}
											</div>
										)}
									</div>
								);
							})
						)}
					</div>

					{error ? (
						<div className="flex items-center justify-between gap-2 px-3 pb-1">
							<p className="text-xs text-destructive">{error}</p>
							{resumable ? (
								<Button
									variant="outline"
									size="sm"
									className="h-6 px-2 text-xs"
									onClick={() => void handleResume()}
								>
									{t('playgroundPage.resume')}
								</Button>
							) : null}
						</div>
					) : null}

					{pendingConfirm ? (
						<div className="shrink-0 border-t p-3">
							<ConfirmCard
								key={`${pendingConfirm.replyId}:${pendingConfirm.toolCall.id}`}
								toolCall={pendingConfirm.toolCall}
								onUserConfirm={handleConfirmToolCall}
							/>
						</div>
					) : null}

					<div className="shrink-0 border-t p-3">
						<Textarea
							value={draft}
							onChange={(event) => setDraft(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === 'Enter' && !event.shiftKey) {
									event.preventDefault();
									void handleSend();
								}
							}}
							placeholder={t('playgroundPage.inputPlaceholder')}
							disabled={!sessionId || sending || pendingConfirm !== null}
							className="min-h-[72px] resize-none"
						/>
						<div className="mt-2 flex items-center justify-end">
							<Button
								onClick={() => void handleSend()}
								disabled={
									!sessionId || sending || pendingConfirm !== null || !draft.trim()
								}
							>
								<Send />
								{sending ? t('playgroundPage.sending') : t('playgroundPage.send')}
							</Button>
						</div>
					</div>
				</section>

				<aside className="flex w-full shrink-0 flex-col overflow-hidden rounded-xl border bg-card lg:w-[320px]">
					<div className="shrink-0 border-b px-3 py-2 text-sm font-medium text-foreground">
						{t('playgroundPage.steps.title')}
					</div>
					<div className="flex-1 space-y-2 overflow-y-auto p-2">
						{steps.length === 0 ? (
							<p className="py-8 text-center text-xs text-muted-foreground">
								{t('playgroundPage.steps.empty')}
							</p>
						) : (
							steps.map((message, index) => {
								const step = describeStep(message);
								const blockSteps = blockStepsOf(message);
								// A historical reply can be missing `finished_at`
								// even though it is long over — only the last reply
								// of a run that is still being watched is running.
								const running =
									sending && index === steps.length - 1 && !message.finished_at;
								const isOpen = expanded === message.id;
								const label =
									step.action === 'tool'
										? t('playgroundPage.steps.tool', {
												name: step.toolName ?? '',
											})
										: step.action === 'thinking'
											? t('playgroundPage.steps.thinking')
											: t('playgroundPage.steps.reply');
								return (
									<div key={message.id} className="rounded-lg border p-2">
										<button
											type="button"
											className="flex w-full items-center gap-1.5 text-left"
											onClick={() =>
												setExpanded(isOpen ? null : message.id)
											}
										>
											<span className="text-[10px] tabular-nums text-muted-foreground">
												{t('playgroundPage.steps.step', {
													value: index + 1,
												})}
											</span>
											<Badge
												variant={
													step.action === 'tool'
														? 'secondary'
														: 'outline'
												}
												className="text-[10px]"
											>
												{label}
											</Badge>
											<span className="ml-auto text-[10px] tabular-nums text-muted-foreground">
												{running ? (
													<span className="inline-flex items-center gap-1">
														<Spinner className="size-2.5" />
														{t('playgroundPage.steps.running')}
													</span>
												) : (
													formatDuration(durationOf(message))
												)}
											</span>
										</button>
										{blockSteps.length > 0 ? (
											<ul className="mt-1.5 space-y-1">
												{blockSteps.map((item) => (
													<li
														key={item.key}
														className="flex items-start gap-1.5 text-[10px] text-muted-foreground"
													>
														<span className="mt-px shrink-0">
															{item.kind === 'tool' ? (
																<Wrench className="size-2.5" />
															) : item.kind === 'thinking' ? (
																<Brain className="size-2.5" />
															) : (
																<PenLine className="size-2.5" />
															)}
														</span>
														<span className="min-w-0 break-words">
															{item.kind === 'tool'
																? item.name
																: item.kind === 'thinking'
																	? t('playgroundPage.steps.thinking')
																	: item.preview}
														</span>
													</li>
												))}
											</ul>
										) : null}
										{!running ? (
											<div className="mt-1 flex flex-wrap gap-x-2 text-[10px] tabular-nums text-muted-foreground">
												<span>
													{t('playgroundPage.steps.input', {
														value: message.usage?.input_tokens ?? 0,
													})}
												</span>
												<span>
													{t('playgroundPage.steps.output', {
														value: message.usage?.output_tokens ?? 0,
													})}
												</span>
											</div>
										) : null}
										{isOpen ? (
											<pre className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-2 text-[10px] break-all whitespace-pre-wrap text-foreground">
												{JSON.stringify(message.content, null, 2)}
											</pre>
										) : null}
									</div>
								);
							})
						)}
					</div>
				</aside>
				</WorkspaceScopeProvider>
			</div>
		</div>
	);
}
