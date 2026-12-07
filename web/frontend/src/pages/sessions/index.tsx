import {
	Download,
	ExternalLink,
	FileText,
	MessageSquare,
	Pencil,
	RefreshCw,
	Search,
	Trash2,
	TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';

import type { Msg, SessionRecord, SessionStatus } from '@/api';
import { sessionApi } from '@/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@/components/ui/table';
import { useAgents } from '@/hooks/useAgents';
import { useTranslation } from '@/i18n/useI18n';

interface SessionRow {
	agentId: string;
	agentName: string;
	status: SessionStatus;
	session: SessionRecord;
}

const ALL_AGENTS = '__all__';
const CONCURRENCY = 3;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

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

/** Walks a session's history backwards, returning it in chronological order. */
async function fetchAllMessages(agentId: string, sessionId: string): Promise<Msg[]> {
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

function formatStamp(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const pad = (value: number) => `${value}`.padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function safeFileName(name: string): string {
	const cleaned = name.replace(/[\\/:*?"<>|]+/g, '_').trim();
	return cleaned || 'session';
}

/**
 * Collapses newlines so a session/agent name can't break the Markdown
 * heading structure.
 */
function singleLine(text: string): string {
	return text.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Escapes the opening angle bracket of raw HTML tags that can execute in
 * HTML-enabled Markdown viewers. Plain `<` in prose is left untouched.
 */
const DANGEROUS_TAG = /<\s*(script|iframe|object|embed|link|meta|style|img|svg)\b/gi;

function sanitizeMarkdownText(text: string): string {
	return text.replace(DANGEROUS_TAG, (tag) => `&lt;${tag.slice(1)}`);
}

/**
 * Renders one session as Markdown: a header with the session metadata,
 * then each message under a role heading. Tool calls are kept as a short
 * blockquote so the transcript stays readable; tool results and thinking
 * blocks are omitted.
 */
function renderMarkdown(
	row: SessionRow,
	messages: Msg[],
	labels: { user: string; assistant: string; toolCall: string; attachment: string },
): string {
	const lines: string[] = [
		`# ${singleLine(row.session.config.name)}`,
		'',
		`- ${labels.assistant}: ${singleLine(row.agentName)}`,
		`- ID: ${row.session.id}`,
		`- ${formatStamp(row.session.created_at)}`,
		'',
	];
	for (const message of messages) {
		const role =
			message.role === 'user'
				? labels.user
				: message.role === 'assistant'
					? labels.assistant
					: message.role;
		lines.push(`## ${role} · ${formatStamp(message.created_at)}`, '');
		for (const block of message.content ?? []) {
			if (block.type === 'text') {
				lines.push(sanitizeMarkdownText(block.text), '');
			} else if (block.type === 'tool_call') {
				lines.push(`> ${labels.toolCall} \`${block.name}\``, '');
			} else if (block.type === 'data') {
				lines.push(`> ${labels.attachment} ${block.source.media_type}`, '');
			}
		}
	}
	return lines.join('\n');
}

/**
 * Session management across every agent: search, open, rename, export
 * and delete, all from one table.
 */
export default function SessionsPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { agents, loading: agentsLoading } = useAgents();
	const [agentFilter, setAgentFilter] = useState(ALL_AGENTS);
	const [query, setQuery] = useState('');
	const [rows, setRows] = useState<SessionRow[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);

	const [renameTarget, setRenameTarget] = useState<SessionRow | null>(null);
	const [renameValue, setRenameValue] = useState('');
	const [renaming, setRenaming] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<SessionRow | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [exportingId, setExportingId] = useState<string | null>(null);
	const [exportingMdId, setExportingMdId] = useState<string | null>(null);

	useEffect(() => {
		if (agents.length === 0) {
			setRows([]);
			return;
		}
		const targets =
			agentFilter === ALL_AGENTS
				? agents
				: agents.filter((agent) => agent.id === agentFilter);
		let cancelled = false;
		setLoading(true);
		setError(null);
		(async () => {
			try {
				const nested = await mapLimit(targets, CONCURRENCY, async (agent) => {
					const { sessions } = await sessionApi.list(agent.id);
					return sessions.map((view) => ({
						agentId: agent.id,
						agentName: agent.data.name,
						status: view.status,
						session: view.session,
					}));
				});
				if (cancelled) return;
				setRows(
					nested.flat().sort(
						(a, b) =>
							new Date(b.session.updated_at).getTime() -
							new Date(a.session.updated_at).getTime(),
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
	}, [agents, agentFilter, refreshKey]);

	const filtered = useMemo(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return rows;
		return rows.filter((row) =>
			row.session.config.name.toLowerCase().includes(needle),
		);
	}, [rows, query]);

	const openRename = (row: SessionRow) => {
		setRenameTarget(row);
		setRenameValue(row.session.config.name);
	};

	const handleRename = async () => {
		if (!renameTarget) return;
		const name = renameValue.trim();
		if (!name) return;
		setRenaming(true);
		try {
			await sessionApi.update(renameTarget.session.id, renameTarget.agentId, { name });
			toast.success(t('sessionsPage.renameSuccess'));
			setRenameTarget(null);
			setRefreshKey((key) => key + 1);
		} catch (e) {
			toast.error(t('sessionsPage.renameFailed', { message: (e as Error).message }));
		} finally {
			setRenaming(false);
		}
	};

	const handleExport = async (row: SessionRow) => {
		setExportingId(row.session.id);
		try {
			const messages = await fetchAllMessages(row.agentId, row.session.id);
			const payload = {
				session: row.session,
				agent: { id: row.agentId, name: row.agentName },
				messages,
				exported_at: new Date().toISOString(),
			};
			const blob = new Blob([JSON.stringify(payload, null, 2)], {
				type: 'application/json',
			});
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement('a');
			anchor.href = url;
			anchor.download = `${safeFileName(row.session.config.name)}.json`;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			URL.revokeObjectURL(url);
			toast.success(t('sessionsPage.exportSuccess'));
		} catch (e) {
			toast.error(t('sessionsPage.exportFailed', { message: (e as Error).message }));
		} finally {
			setExportingId(null);
		}
	};

	const handleExportMarkdown = async (row: SessionRow) => {
		setExportingMdId(row.session.id);
		try {
			const messages = await fetchAllMessages(row.agentId, row.session.id);
			const markdown = renderMarkdown(row, messages, {
				user: t('sessionsPage.roleUser'),
				assistant: t('sessionsPage.roleAssistant'),
				toolCall: t('sessionsPage.toolCall'),
				attachment: t('sessionsPage.attachment'),
			});
			const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement('a');
			anchor.href = url;
			anchor.download = `${safeFileName(row.session.config.name)}.md`;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			URL.revokeObjectURL(url);
			toast.success(t('sessionsPage.exportMdSuccess'));
		} catch (e) {
			toast.error(t('sessionsPage.exportFailed', { message: (e as Error).message }));
		} finally {
			setExportingMdId(null);
		}
	};

	const handleDelete = async () => {
		if (!deleteTarget) return;
		setDeleting(true);
		try {
			await sessionApi.delete(deleteTarget.session.id, deleteTarget.agentId);
			toast.success(t('sessionsPage.deleteSuccess'));
			setDeleteTarget(null);
			setRefreshKey((key) => key + 1);
		} catch (e) {
			toast.error(t('sessionsPage.deleteFailed', { message: (e as Error).message }));
		} finally {
			setDeleting(false);
		}
	};

	const busy = loading || agentsLoading;

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<MessageSquare className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('sessionsPage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">
						{t('sessionsPage.subtitle')}
					</span>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Select value={agentFilter} onValueChange={setAgentFilter}>
						<SelectTrigger size="sm" className="w-[180px]">
							<SelectValue placeholder={t('sessionsPage.agentLabel')} />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={ALL_AGENTS}>
								{t('sessionsPage.agentFilterAll')}
							</SelectItem>
							{agents.map((agent) => (
								<SelectItem key={agent.id} value={agent.id}>
									{agent.data.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Badge variant="secondary" className="tabular-nums">
						{t('sessionsPage.total', { total: filtered.length })}
					</Badge>
					<Button
						variant="outline"
						size="sm"
						disabled={busy}
						onClick={() => setRefreshKey((key) => key + 1)}
					>
						<RefreshCw className={busy ? 'animate-spin' : undefined} />
						{t('sessionsPage.refresh')}
					</Button>
				</div>
			</div>

			<div className="flex flex-1 flex-col gap-3 overflow-auto p-4">
				<div className="relative w-full max-w-sm shrink-0">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t('sessionsPage.searchPlaceholder')}
						className="pl-8"
					/>
				</div>

				{busy ? (
					<div className="flex flex-1 items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
						<Spinner className="size-5" />
						{t('sessionsPage.loading')}
					</div>
				) : error ? (
					<div className="flex flex-col items-start gap-y-3">
						<div className="flex w-full items-center gap-x-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
							<TriangleAlert className="size-4 shrink-0" />
							{t('sessionsPage.loadFailed', { message: error })}
						</div>
						<Button
							variant="outline"
							size="sm"
							onClick={() => setRefreshKey((key) => key + 1)}
						>
							{t('sessionsPage.retry')}
						</Button>
					</div>
				) : rows.length === 0 ? (
					<Empty className="flex-1 border-none">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<MessageSquare />
							</EmptyMedia>
							<EmptyTitle>{t('sessionsPage.emptyTitle')}</EmptyTitle>
							<EmptyDescription>
								{t('sessionsPage.emptyDescription')}
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : filtered.length === 0 ? (
					<Empty className="flex-1 border-none">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Search />
							</EmptyMedia>
							<EmptyTitle>{t('sessionsPage.noMatchTitle')}</EmptyTitle>
							<EmptyDescription>
								{t('sessionsPage.noMatchDescription')}
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="overflow-hidden rounded-lg border bg-card">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>{t('sessionsPage.columns.name')}</TableHead>
									<TableHead>{t('sessionsPage.columns.agent')}</TableHead>
									<TableHead>{t('sessionsPage.columns.created')}</TableHead>
									<TableHead>{t('sessionsPage.columns.updated')}</TableHead>
									<TableHead className="text-right">
										{t('sessionsPage.columns.actions')}
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{filtered.map((row) => (
									<TableRow key={`${row.agentId}:${row.session.id}`}>
										<TableCell className="max-w-0">
											<div className="flex min-w-0 items-center gap-x-2">
												<span
													className="truncate font-medium text-foreground"
													title={row.session.config.name}
												>
													{row.session.config.name}
												</span>
												{row.status === 'running' ? (
													<span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
												) : null}
											</div>
										</TableCell>
										<TableCell className="text-xs text-muted-foreground">
											{row.agentName}
										</TableCell>
										<TableCell className="font-mono text-[11px] tabular-nums text-muted-foreground">
											{formatStamp(row.session.created_at)}
										</TableCell>
										<TableCell className="font-mono text-[11px] tabular-nums text-muted-foreground">
											{formatStamp(row.session.updated_at)}
										</TableCell>
										<TableCell className="text-right">
											<div className="flex justify-end gap-x-1">
												<Button
													variant="ghost"
													size="icon-sm"
													title={t('sessionsPage.open')}
													onClick={() =>
														navigate(
															`/chat/${row.agentId}/${row.session.id}`,
														)
													}
												>
													<ExternalLink />
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													title={t('sessionsPage.rename')}
													onClick={() => openRename(row)}
												>
													<Pencil />
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													title={t('sessionsPage.export')}
													disabled={exportingId === row.session.id}
													onClick={() => void handleExport(row)}
												>
													{exportingId === row.session.id ? (
														<Spinner className="size-3.5" />
													) : (
														<Download />
													)}
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													title={t('sessionsPage.exportMd')}
													disabled={exportingMdId === row.session.id}
													onClick={() => void handleExportMarkdown(row)}
												>
													{exportingMdId === row.session.id ? (
														<Spinner className="size-3.5" />
													) : (
														<FileText />
													)}
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-destructive"
													title={t('sessionsPage.delete')}
													onClick={() => setDeleteTarget(row)}
												>
													<Trash2 />
												</Button>
											</div>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</div>

			<Dialog
				open={renameTarget !== null}
				onOpenChange={(open) => {
					if (!open) setRenameTarget(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('sessionsPage.renameTitle')}</DialogTitle>
						<DialogDescription>
							{t('sessionsPage.renameDescription')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-y-1.5">
						<Label htmlFor="session-rename">
							{t('sessionsPage.renameLabel')}
						</Label>
						<Input
							id="session-rename"
							value={renameValue}
							onChange={(e) => setRenameValue(e.target.value)}
							placeholder={t('sessionsPage.renamePlaceholder')}
							onKeyDown={(e) => {
								if (e.key === 'Enter') void handleRename();
							}}
						/>
					</div>
					<DialogFooter>
						<Button
							variant="ghost"
							disabled={renaming}
							onClick={() => setRenameTarget(null)}
						>
							{t('sessionsPage.cancel')}
						</Button>
						<Button
							disabled={renaming || renameValue.trim().length === 0}
							onClick={() => void handleRename()}
						>
							{renaming ? <Spinner className="size-3.5" /> : null}
							{renaming ? t('sessionsPage.saving') : t('sessionsPage.save')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open) setDeleteTarget(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('sessionsPage.deleteTitle')}</DialogTitle>
						<DialogDescription>
							{t('sessionsPage.deleteDescription', {
								name: deleteTarget?.session.config.name ?? '',
							})}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="ghost"
							disabled={deleting}
							onClick={() => setDeleteTarget(null)}
						>
							{t('sessionsPage.cancel')}
						</Button>
						<Button
							variant="destructive"
							disabled={deleting}
							onClick={() => void handleDelete()}
						>
							{deleting ? <Spinner className="size-3.5" /> : null}
							{deleting ? t('sessionsPage.deleting') : t('sessionsPage.deleteConfirm')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
