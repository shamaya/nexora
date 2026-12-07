import {
	ArrowUp,
	ChevronRight,
	Download,
	File as FileIcon,
	FileText,
	Folder,
	HardDrive,
	Image as ImageIcon,
	RefreshCw,
	TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { DirectoryEntry, DirectoryListing } from '@/api';
import { workspaceApi } from '@/api';
import { createWorkspaceFileUrl } from '@/api/workspace';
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
import { useAgents } from '@/hooks/useAgents';
import { useSessions } from '@/hooks/useSessions';
import { useTranslation } from '@/i18n/useI18n';

const TEXT_EXTENSIONS = new Set([
	'.md',
	'.markdown',
	'.txt',
	'.json',
	'.jsonl',
	'.py',
	'.csv',
	'.tsv',
	'.log',
	'.js',
	'.jsx',
	'.ts',
	'.tsx',
	'.html',
	'.htm',
	'.css',
	'.scss',
	'.yaml',
	'.yml',
	'.toml',
	'.xml',
	'.sh',
	'.bash',
	'.sql',
	'.ini',
	'.conf',
	'.env',
	'.rs',
	'.go',
	'.java',
	'.c',
	'.h',
	'.cpp',
	'.rb',
	'.php',
]);

const IMAGE_EXTENSIONS = new Set([
	'.png',
	'.jpg',
	'.jpeg',
	'.gif',
	'.webp',
	'.svg',
	'.bmp',
	'.ico',
	'.avif',
]);

/** The preview truncates past this many characters. */
const MAX_TEXT_CHARS = 200 * 1024;

type PreviewState =
	| { kind: 'loading' }
	| { kind: 'text'; text: string; truncated: boolean }
	| { kind: 'image'; url: string }
	| { kind: 'binary' }
	| { kind: 'error'; message: string };

function extensionOf(name: string): string {
	const dot = name.lastIndexOf('.');
	return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function formatSize(bytes: number | null): string {
	if (bytes === null) return '—';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatStamp(unix: number | null): string {
	if (unix === null) return '—';
	const date = new Date(unix * 1000);
	if (Number.isNaN(date.getTime())) return '—';
	const pad = (value: number) => `${value}`.padStart(2, '0');
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Workspace file browser: pick an agent and one of its sessions, then
 * walk the directories and preview what the agent produced.
 *
 * The workspace is reached through a session, so a session is required
 * before any directory can be listed.
 */
export default function WorkspacePage() {
	const { t } = useTranslation();
	const { agents, loading: agentsLoading } = useAgents();
	const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
	const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

	// Only address an agent/session that still exists in the loaded lists;
	// a stale id must never reach the file API.
	const activeAgentId = agents.some((agent) => agent.id === selectedAgentId)
		? selectedAgentId
		: null;
	const { sessions, loading: sessionsLoading } = useSessions(activeAgentId);
	const activeSessionId = sessions.some((view) => view.session.id === selectedSessionId)
		? selectedSessionId
		: null;

	const [segments, setSegments] = useState<string[]>([]);
	const [listing, setListing] = useState<DirectoryListing | null>(null);
	const [dirLoading, setDirLoading] = useState(false);
	const [dirError, setDirError] = useState<string | null>(null);
	const [refreshKey, setRefreshKey] = useState(0);
	const [selectedName, setSelectedName] = useState<string | null>(null);
	const [preview, setPreview] = useState<PreviewState | null>(null);
	const [downloading, setDownloading] = useState(false);

	// Keep the agent selection valid as the list loads or changes.
	useEffect(() => {
		if (agents.length === 0) {
			setSelectedAgentId(null);
			return;
		}
		if (selectedAgentId && agents.some((agent) => agent.id === selectedAgentId)) return;
		setSelectedAgentId(agents[0].id);
	}, [agents, selectedAgentId]);

	// Sessions load per agent; select the first one once they arrive.
	useEffect(() => {
		if (sessions.length === 0) {
			setSelectedSessionId(null);
			return;
		}
		if (
			selectedSessionId &&
			sessions.some((view) => view.session.id === selectedSessionId)
		) {
			return;
		}
		setSelectedSessionId(sessions[0].session.id);
	}, [sessions, selectedSessionId]);

	// A different agent/session is a different tree.
	useEffect(() => {
		setSegments([]);
		setSelectedName(null);
	}, [activeAgentId, activeSessionId]);

	const dirPath = segments.join('/');

	useEffect(() => {
		if (!activeAgentId || !activeSessionId) {
			setListing(null);
			setDirError(null);
			return;
		}
		let cancelled = false;
		setDirLoading(true);
		setDirError(null);
		workspaceApi
			.directories(activeAgentId, activeSessionId, dirPath)
			.then((res) => {
				if (!cancelled) setListing(res);
			})
			.catch((e) => {
				if (!cancelled) setDirError((e as Error).message);
			})
			.finally(() => {
				if (!cancelled) setDirLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [activeAgentId, activeSessionId, dirPath, refreshKey]);

	const entries = useMemo(() => {
		if (!listing) return [];
		return [...listing.entries].sort((a, b) => {
			if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
	}, [listing]);

	const selectedEntry = useMemo(
		() => entries.find((entry) => entry.name === selectedName) ?? null,
		[entries, selectedName],
	);

	const filePath = (name: string) => (dirPath ? `${dirPath}/${name}` : name);

	useEffect(() => {
		if (!activeAgentId || !activeSessionId || !selectedName || !selectedEntry) {
			setPreview(null);
			return;
		}
		const ext = extensionOf(selectedName);
		const path = filePath(selectedName);

		if (IMAGE_EXTENSIONS.has(ext)) {
			let cancelled = false;
			setPreview({ kind: 'loading' });
			createWorkspaceFileUrl(activeAgentId, activeSessionId, path)
				.then((url) => {
					if (!cancelled) setPreview({ kind: 'image', url });
				})
				.catch((e) => {
					if (!cancelled) {
						setPreview({ kind: 'error', message: (e as Error).message });
					}
				});
			return () => {
				cancelled = true;
			};
		}

		if (!TEXT_EXTENSIONS.has(ext)) {
			setPreview({ kind: 'binary' });
			return;
		}

		let cancelled = false;
		const controller = new AbortController();
		setPreview({ kind: 'loading' });
		(async () => {
			try {
				const url = await createWorkspaceFileUrl(
					activeAgentId,
					activeSessionId,
					path,
				);
				const res = await fetch(url, { signal: controller.signal });
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const text = await res.text();
				if (cancelled) return;
				setPreview({
					kind: 'text',
					text: text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text,
					truncated: text.length > MAX_TEXT_CHARS,
				});
			} catch (e) {
				if (cancelled) return;
				const error = e as Error;
				if (error.name === 'AbortError') return;
				setPreview({ kind: 'error', message: error.message });
			}
		})();
		return () => {
			cancelled = true;
			controller.abort();
		};
		// `dirPath` and `selectedName` address the file; `selectedEntry`
		// only guards a stale name that no longer exists in the listing.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [activeAgentId, activeSessionId, dirPath, selectedName, selectedEntry]);

	const handleOpenEntry = (entry: DirectoryEntry) => {
		if (entry.is_dir) {
			setSegments((prev) => [...prev, entry.name]);
			setSelectedName(null);
			return;
		}
		setSelectedName(entry.name);
	};

	const handleDownload = async () => {
		if (!activeAgentId || !activeSessionId || !selectedEntry || selectedEntry.is_dir) {
			return;
		}
		setDownloading(true);
		try {
			const url = await createWorkspaceFileUrl(
				activeAgentId,
				activeSessionId,
				filePath(selectedEntry.name),
				true,
			);
			const anchor = document.createElement('a');
			anchor.href = url;
			anchor.download = selectedEntry.name;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
		} catch (e) {
			toast.error(
				t('workspacePage.downloadFailed', { message: (e as Error).message }),
			);
		} finally {
			setDownloading(false);
		}
	};

	const entryIcon = (entry: DirectoryEntry) => {
		if (entry.is_dir) return <Folder className="size-3.5 shrink-0 text-amber-600" />;
		const ext = extensionOf(entry.name);
		if (IMAGE_EXTENSIONS.has(ext)) {
			return <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />;
		}
		if (TEXT_EXTENSIONS.has(ext)) {
			return <FileText className="size-3.5 shrink-0 text-muted-foreground" />;
		}
		return <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />;
	};

	const canBrowse = Boolean(activeAgentId && activeSessionId);

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<HardDrive className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('workspacePage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">
						{t('workspacePage.subtitle')}
					</span>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Select
						value={activeAgentId ?? undefined}
						onValueChange={setSelectedAgentId}
						disabled={agents.length === 0}
					>
						<SelectTrigger size="sm" className="w-[168px]">
							<SelectValue placeholder={t('workspacePage.selectAgent')} />
						</SelectTrigger>
						<SelectContent>
							{agents.map((agent) => (
								<SelectItem key={agent.id} value={agent.id}>
									{agent.data.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Select
						value={activeSessionId ?? undefined}
						onValueChange={setSelectedSessionId}
						disabled={sessions.length === 0 || sessionsLoading}
					>
						<SelectTrigger size="sm" className="w-[200px]">
							<SelectValue placeholder={t('workspacePage.selectSession')} />
						</SelectTrigger>
						<SelectContent>
							{sessions.map((view) => (
								<SelectItem key={view.session.id} value={view.session.id}>
									{view.session.config.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Button
						variant="outline"
						size="sm"
						disabled={!canBrowse || dirLoading}
						onClick={() => setRefreshKey((key) => key + 1)}
					>
						<RefreshCw className={dirLoading ? 'animate-spin' : undefined} />
						{t('workspacePage.refresh')}
					</Button>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
				<div className="flex shrink-0 flex-wrap items-center gap-2">
					<Button
						variant="outline"
						size="icon-sm"
						disabled={segments.length === 0}
						onClick={() => setSegments((prev) => prev.slice(0, -1))}
						title={t('workspacePage.up')}
					>
						<ArrowUp />
					</Button>
					<div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-xs">
						<button
							type="button"
							onClick={() => setSegments([])}
							className="shrink-0 rounded px-1.5 py-1 text-muted-foreground hover:bg-muted hover:text-foreground"
						>
							{t('workspacePage.root')}
						</button>
						{segments.map((segment, index) => (
							<span key={`${segment}-${index}`} className="flex shrink-0 items-center">
								<ChevronRight className="size-3 text-muted-foreground" />
								<button
									type="button"
									onClick={() => setSegments((prev) => prev.slice(0, index + 1))}
									className="rounded px-1.5 py-1 font-mono text-foreground hover:bg-muted"
								>
									{segment}
								</button>
							</span>
						))}
					</div>
					<Button
						variant="outline"
						size="sm"
						disabled={!selectedEntry || selectedEntry.is_dir || downloading}
						onClick={() => void handleDownload()}
					>
						<Download />
						{t('workspacePage.download')}
					</Button>
				</div>

				{agentsLoading ? (
					<div className="flex flex-1 items-center justify-center gap-x-2 text-sm text-muted-foreground">
						<Spinner className="size-5" />
						{t('workspacePage.loading')}
					</div>
				) : agents.length === 0 ? (
					<Empty className="flex-1 border-none">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<HardDrive />
							</EmptyMedia>
							<EmptyTitle>{t('workspacePage.noAgents')}</EmptyTitle>
							<EmptyDescription>{t('workspacePage.noAgentsHint')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : sessions.length === 0 && !sessionsLoading ? (
					<Empty className="flex-1 border-none">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<HardDrive />
							</EmptyMedia>
							<EmptyTitle>{t('workspacePage.noSessions')}</EmptyTitle>
							<EmptyDescription>
								{t('workspacePage.noSessionsHint')}
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : !canBrowse ? (
					<div className="flex flex-1 items-center justify-center gap-x-2 text-sm text-muted-foreground">
						<Spinner className="size-5" />
						{t('workspacePage.loading')}
					</div>
				) : (
					<div className="flex min-h-0 flex-1 gap-3">
						<aside className="flex w-[320px] shrink-0 flex-col overflow-hidden rounded-lg border bg-card">
							<div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
								<span
									className="truncate text-xs font-medium text-foreground"
									title={listing?.path ?? undefined}
								>
									{segments.length === 0
										? t('workspacePage.root')
										: segments[segments.length - 1]}
								</span>
								<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
									{entries.length}
								</span>
							</div>
							<div className="min-h-0 flex-1 overflow-y-auto p-1">
								{dirLoading ? (
									<div className="flex items-center justify-center py-10">
										<Spinner className="size-4" />
									</div>
								) : dirError ? (
									<Empty className="border-none py-8">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<TriangleAlert />
											</EmptyMedia>
											<EmptyTitle>{t('workspacePage.dirFailed')}</EmptyTitle>
											<EmptyDescription>{dirError}</EmptyDescription>
										</EmptyHeader>
										<EmptyContent>
											<Button
												variant="outline"
												size="sm"
												onClick={() => setRefreshKey((key) => key + 1)}
											>
												{t('workspacePage.retry')}
											</Button>
										</EmptyContent>
									</Empty>
								) : entries.length === 0 ? (
									<Empty className="border-none py-8">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<Folder />
											</EmptyMedia>
											<EmptyTitle>
												{segments.length === 0
													? t('workspacePage.emptyTitle')
													: t('workspacePage.emptyDir')}
											</EmptyTitle>
											<EmptyDescription>
												{segments.length === 0
													? t('workspacePage.emptyDescription')
													: t('workspacePage.emptyDirHint')}
											</EmptyDescription>
										</EmptyHeader>
									</Empty>
								) : (
									entries.map((entry) => {
										const active = entry.name === selectedName;
										return (
											<button
												key={entry.name}
												type="button"
												onClick={() => handleOpenEntry(entry)}
												className={`flex w-full items-center gap-x-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
													active ? 'bg-muted' : 'hover:bg-muted/60'
												}`}
											>
												{entryIcon(entry)}
												<span className="min-w-0 flex-1 truncate text-foreground">
													{entry.name}
												</span>
												{entry.is_dir ? (
													<ChevronRight className="size-3 shrink-0 text-muted-foreground" />
												) : (
													<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
														{formatSize(entry.size_bytes)}
													</span>
												)}
											</button>
										);
									})
								)}
							</div>
						</aside>

						<section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border bg-card">
							<div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2">
								<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
									{selectedEntry
										? selectedEntry.name
										: t('workspacePage.preview')}
								</span>
								{selectedEntry && !selectedEntry.is_dir ? (
									<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
										{formatSize(selectedEntry.size_bytes)}
									</span>
								) : null}
								{selectedEntry?.updated_at != null ? (
									<span className="shrink-0 text-[10px] text-muted-foreground">
										{t('workspacePage.updatedAt', {
											time: formatStamp(selectedEntry.updated_at),
										})}
									</span>
								) : null}
							</div>
							<div className="min-h-0 flex-1 overflow-auto p-3">
								{!selectedEntry || selectedEntry.is_dir ? (
									<Empty className="h-full border-none">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<FileText />
											</EmptyMedia>
											<EmptyTitle>{t('workspacePage.selectFile')}</EmptyTitle>
											<EmptyDescription>
												{t('workspacePage.selectFileHint')}
											</EmptyDescription>
										</EmptyHeader>
									</Empty>
								) : !preview ? null : preview.kind === 'loading' ? (
									<div className="flex items-center justify-center gap-x-2 py-16 text-xs text-muted-foreground">
										<Spinner className="size-4" />
										{t('workspacePage.previewLoading')}
									</div>
								) : preview.kind === 'error' ? (
									<div className="flex items-center gap-x-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
										<TriangleAlert className="size-4 shrink-0" />
										{t('workspacePage.previewFailed')}：
										{preview.message}
									</div>
								) : preview.kind === 'text' ? (
									<div className="flex flex-col gap-y-2">
										{preview.truncated ? (
											<div className="rounded-md border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
												{t('workspacePage.previewTooLarge')}
											</div>
										) : null}
										<pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
											{preview.text}
										</pre>
									</div>
								) : preview.kind === 'image' ? (
									<div className="flex justify-center">
										<img
											src={preview.url}
											alt={selectedEntry.name}
											className="max-w-full rounded-md"
										/>
									</div>
								) : (
									<Empty className="h-full border-none">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<FileIcon />
											</EmptyMedia>
											<EmptyTitle>
												{t('workspacePage.previewBinary')}
											</EmptyTitle>
											<EmptyDescription>
												{t('workspacePage.downloadHint')}
											</EmptyDescription>
										</EmptyHeader>
										<EmptyContent>
											<Button
												variant="outline"
												size="sm"
												disabled={downloading}
												onClick={() => void handleDownload()}
											>
												<Download />
												{t('workspacePage.download')}
											</Button>
										</EmptyContent>
									</Empty>
								)}
							</div>
						</section>
					</div>
				)}
			</div>
		</div>
	);
}
