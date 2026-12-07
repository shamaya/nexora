import {
	Boxes,
	Copy,
	Download,
	FlaskConical,
	GitCompare,
	History,
	MessageSquare,
	Package,
	Pencil,
	Plus,
	Search,
	Share2,
	Sparkles,
	Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';

import type { AgentView, UpdateAgentRequest } from '@/api';
import { agentApi, platformApi } from '@/api';
import { getUserId } from '@/api/client';
import type {
	AgentVersion,
	AgentVisibility,
	EvalDataset,
	EvolveExperimentSummary,
} from '@/api/platform';
import { AgentDialog } from '@/components/dialog/AgentDialog';
import { AgentExternalDialog } from '@/components/dialog/AgentExternalDialog';
import { EditAgentDialog } from '@/components/dialog/EditAgentDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter } from '@/components/ui/card';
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
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useAgents } from '@/hooks/useAgents';
import { useTranslation } from '@/i18n/useI18n';

/**
 * Agent management page: a searchable card grid with per-agent actions
 * (chat, playground, resources, versions, template, export, duplicate,
 * delete).
 */
export default function AgentsPage() {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const { agents, access, loading, refetch, remove } = useAgents();

	const [query, setQuery] = useState('');
	const [savingAccess, setSavingAccess] = useState<string | null>(null);
	const [editAgent, setEditAgent] = useState<AgentView | null>(null);
	const [externalAgent, setExternalAgent] = useState<AgentView | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [versionAgent, setVersionAgent] = useState<AgentView | null>(null);
	const [versions, setVersions] = useState<AgentVersion[]>([]);
	const [experiments, setExperiments] = useState<EvolveExperimentSummary[]>([]);
	const [expOpenIds, setExpOpenIds] = useState<Set<string>>(new Set());
	const [versionsLoading, setVersionsLoading] = useState(false);
	const [versionLabel, setVersionLabel] = useState('');
	const [versionBusy, setVersionBusy] = useState(false);

	const [evolveDatasets, setEvolveDatasets] = useState<EvalDataset[]>([]);
	const [evolveDatasetId, setEvolveDatasetId] = useState<string | null>(null);
	const [evolveBusy, setEvolveBusy] = useState(false);
	const [evolveError, setEvolveError] = useState<string | null>(null);
	const [combinePath, setCombinePath] = useState<'auto' | 'prompt' | 'skill' | 'both'>('auto');
	const [combineBusy, setCombineBusy] = useState(false);
	const [combineError, setCombineError] = useState<string | null>(null);
	const versionPollRef = useRef<number | null>(null);
	const combinePollRef = useRef<number | null>(null);

	const versionEditable = versionAgent?.editable ?? false;

	const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en-US';
	const formatWhen = (iso: string) => new Date(iso).toLocaleString(locale, { hour12: false });

	const myUserId = getUserId();

	const filtered = useMemo(() => {
		const keyword = query.trim().toLowerCase();
		if (!keyword) return agents;
		return agents.filter((agent) => agent.data.name.toLowerCase().includes(keyword));
	}, [agents, query]);

	const isMine = (agent: AgentView) =>
		myUserId ? agent.user_id === myUserId : agent.editable;

	const visibilityOf = (agent: AgentView): AgentVisibility =>
		access[agent.id]?.visibility ?? 'all';

	const handleVisibilityChange = async (
		agent: AgentView,
		visibility: AgentVisibility,
	) => {
		if (visibility === visibilityOf(agent)) return;
		setSavingAccess(agent.id);
		try {
			await platformApi.agents.saveAccess(agent.id, { visibility });
			await refetch();
			toast.success(t('agentsPage.visibility.saved'));
		} finally {
			setSavingAccess(null);
		}
	};

	const agentConfig = (agent: AgentView) => ({
		name: agent.data.name,
		system_prompt: agent.data.system_prompt,
		chat_config: agent.data.chat_config,
	});

	const openVersions = (agent: AgentView) => {
		setVersionAgent(agent);
		setVersionLabel('');
		setVersions([]);
		setEvolveError(null);
		setCombineBusy(false);
		setCombineError(null);
		setVersionsOpen(true);
		void loadVersions(agent.id);
		void loadEvolveDatasets();
		void loadLatestExperiment(agent.id);
	};

	const loadVersions = async (agentId: string) => {
		setVersionsLoading(true);
		try {
			const res = await platformApi.versions.list(agentId);
			setVersions(res.versions);
			setExperiments(res.experiments ?? []);
		} finally {
			setVersionsLoading(false);
		}
	};

	const loadEvolveDatasets = async () => {
		try {
			const res = await platformApi.evaluations.datasets();
			setEvolveDatasets(res.datasets);
			setEvolveDatasetId((current) => current ?? res.datasets[0]?.id ?? null);
		} catch {
			setEvolveDatasets([]);
		}
	};

	const stopVersionPoll = () => {
		if (versionPollRef.current) {
			window.clearInterval(versionPollRef.current);
			versionPollRef.current = null;
		}
	};

	/** 进化在后台跑评测，这里轮询版本分数直到候选出结果。 */
	const startVersionPoll = (agentId: string) => {
		stopVersionPoll();
		versionPollRef.current = window.setInterval(async () => {
			try {
				const res = await platformApi.versions.list(agentId);
				setVersions(res.versions);
				if (!res.versions.some((item) => item.status === 'evaluating')) {
					stopVersionPoll();
				}
			} catch {
				// 轮询失败不打断，下一轮继续。
			}
		}, 3000);
	};

	useEffect(() => {
		return () => stopVersionPoll();
	}, []);

	const handleEvolve = async () => {
		if (!versionAgent || !evolveDatasetId) return;
		setEvolveBusy(true);
		setEvolveError(null);
		try {
			const res = await platformApi.evolve.propose(versionAgent.id, {
				dataset_id: evolveDatasetId,
			});
			toast.success(t('agentsPage.evolve.started', { total: res.total }));
			await loadVersions(versionAgent.id);
			startVersionPoll(versionAgent.id);
		} catch (e) {
			setEvolveError((e as Error).message);
		} finally {
			setEvolveBusy(false);
		}
	};

	const stopCombinePoll = () => {
		if (combinePollRef.current !== null) {
			window.clearInterval(combinePollRef.current);
			combinePollRef.current = null;
		}
	};

	const startCombinePoll = (experimentId: string) => {
		stopCombinePoll();
		combinePollRef.current = window.setInterval(async () => {
			try {
				const exp = await platformApi.evolve.experiment(experimentId);
				// 每 3 秒刷新版本列表（进化历史按 created_at DESC，第一条就是最新的）。
				if (versionAgent) void loadVersions(versionAgent.id);
				if (exp.status !== 'running') {
					stopCombinePoll();
					setCombineBusy(false);
				}
			} catch {
				// 轮询失败不打断，下一轮继续。
			}
		}, 3000);
	};

	useEffect(() => {
		return () => stopCombinePoll();
	}, []);

	/** 打开弹窗时回填最近一次组合进化实验，避免刷新后看不到结果。 */
	const loadLatestExperiment = async (agentId: string) => {
		try {
			const res = await platformApi.evolve.experiments(agentId);
			const latest = res.experiments[0];
			if (!latest) return;
			if (latest.status === 'running') {
				setCombineBusy(true);
				startCombinePoll(latest.id);
			}
		} catch {
			// 历史实验加载失败不影响版本列表
		}
	};

	const handleCombine = async () => {
		if (!versionAgent || !evolveDatasetId) return;
		setCombineBusy(true);
		setCombineError(null);
		try {
			const res = await platformApi.evolve.combined(versionAgent.id, {
				dataset_id: evolveDatasetId,
				path: combinePath,
			});
			toast.success(t('agentsPage.combine.started', { path: res.resolved_path }));
			startCombinePoll(res.experiment_id);
			await loadVersions(versionAgent.id);
		} catch (e) {
			setCombineError((e as Error).message);
			setCombineBusy(false);
		}
	};

	/** 采纳某个实验产出的候选 Prompt（PromptVersionRef 只有 id）。 */
	const handleAdoptPromptRef = async (promptRef: { id: string }) => {
		if (!versionAgent) return;
		if (!window.confirm(t('agentsPage.evolve.confirmAdopt'))) return;
		setVersionBusy(true);
		try {
			await platformApi.versions.adopt(versionAgent.id, promptRef.id);
			toast.success(t('agentsPage.evolve.adopted'));
			await Promise.all([refetch(), loadVersions(versionAgent.id)]);
		} finally {
			setVersionBusy(false);
		}
	};

	/** 采纳技能版本：后端会同时把技能装进该智能体的 workspace。 */
	const handleAdoptSkillRef = async (skillRef: { id: string }) => {
		if (!versionAgent) return;
		if (!window.confirm(t('agentsPage.evolve.confirmAdoptSkill'))) return;
		setVersionBusy(true);
		try {
			const res = await platformApi.skillVersions.adopt(skillRef.id);
			toast.success(
				res.installed
					? t('agentsPage.evolve.adoptedSkillInstalled')
					: t('agentsPage.evolve.adoptedSkillNotInstalled'),
			);
			await loadVersions(versionAgent.id);
		} finally {
			setVersionBusy(false);
		}
	};

	const pct = (value: number) => `${Math.round((value || 0) * 100)}%`;

	/** 切换某个实验卡片的展开/收起状态。 */
	const toggleExpOpen = (id: string) => {
		setExpOpenIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	/** 按行标记新增内容，用来展示 Prompt 具体改了什么。 */
	const promptDiff = (base: string, next: string) => {
		const baseLines = new Set(
			base
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean),
		);
		return next.split('\n').map((line, index) => ({
			key: index,
			text: line,
			added: line.trim() !== '' && !baseLines.has(line.trim()),
		}));
	};

	const handleSaveSnapshot = async () => {
		if (!versionAgent) return;
		const label = versionLabel.trim();
		if (!label) return;
		setVersionBusy(true);
		try {
			await platformApi.versions.create(versionAgent.id, {
				label,
				config: agentConfig(versionAgent),
			});
			setVersionLabel('');
			toast.success(t('agentsPage.versions.saved'));
			await loadVersions(versionAgent.id);
		} finally {
			setVersionBusy(false);
		}
	};

	const handleRollback = async (version: AgentVersion) => {
		if (!versionAgent) return;
		if (!window.confirm(t('agentsPage.versions.confirmRollback'))) return;
		setVersionBusy(true);
		try {
			await agentApi.update(
				versionAgent.id,
				version.config as unknown as UpdateAgentRequest,
				{ silent: true },
			);
			toast.success(t('agentsPage.versions.rolledBack'));
			await refetch();
		} finally {
			setVersionBusy(false);
		}
	};

	const handleRemoveVersion = async (version: AgentVersion) => {
		if (!versionAgent) return;
		if (!window.confirm(t('agentsPage.versions.confirmRemove'))) return;
		setVersionBusy(true);
		try {
			await platformApi.versions.remove(versionAgent.id, version.id);
			await loadVersions(versionAgent.id);
		} finally {
			setVersionBusy(false);
		}
	};

	const handleSaveTemplate = async (agent: AgentView) => {
		await platformApi.templates.create({
			name: agent.data.name,
			kind: 'agent',
			payload: agentConfig(agent),
		});
		toast.success(t('agentsPage.savedTemplate'));
	};

	const handleExport = (agent: AgentView) => {
		const blob = new Blob([JSON.stringify(agentConfig(agent), null, 2)], {
			type: 'application/json',
		});
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = `${agent.data.name}.agent.json`;
		anchor.click();
		URL.revokeObjectURL(url);
	};

	const handleDuplicate = async (agent: AgentView) => {
		await agentApi.create({
			name: `${agent.data.name}${t('agentsPage.copySuffix')}`,
			system_prompt: agent.data.system_prompt,
			chat_config: agent.data.chat_config,
		});
		toast.success(t('agentsPage.copiedAgent'));
		await refetch();
	};

	const handleDelete = async (agent: AgentView) => {
		if (!window.confirm(t('agentsPage.confirmDelete', { name: agent.data.name }))) return;
		await remove(agent.id);
		toast.success(t('agentsPage.deleted'));
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('agentsPage.title')}
						</span>
						<Badge variant="secondary">
							{t('agentsPage.total', { value: agents.length })}
						</Badge>
					</div>
					<span className="text-xs text-muted-foreground">{t('agentsPage.subtitle')}</span>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<div className="relative">
						<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<Input
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder={t('agentsPage.searchPlaceholder')}
							className="w-56 pl-7"
						/>
					</div>
					<AgentDialog onCreated={() => void refetch()}>
						<Button>
							<Plus />
							{t('agentsPage.create')}
						</Button>
					</AgentDialog>
				</div>
			</div>

			<div className="flex-1 overflow-auto p-4">
				{loading ? (
					<div className="flex items-center justify-center py-16">
						<Spinner className="text-muted-foreground" />
					</div>
				) : filtered.length === 0 ? (
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Boxes />
							</EmptyMedia>
							<EmptyTitle>
								{agents.length === 0 ? t('agentsPage.noAgents') : t('agentsPage.noMatch')}
							</EmptyTitle>
							<EmptyDescription>
								{agents.length === 0
									? t('agentsPage.noAgentsDescription')
									: t('agentsPage.noMatchDescription')}
							</EmptyDescription>
						</EmptyHeader>
						{agents.length === 0 ? (
							<EmptyContent>
								<AgentDialog onCreated={() => void refetch()}>
									<Button>
										<Plus />
										{t('agentsPage.create')}
									</Button>
								</AgentDialog>
							</EmptyContent>
						) : null}
					</Empty>
				) : (
					<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
						{filtered.map((agent) => (
							<Card key={agent.id} size="sm" className="gap-2">
								<CardContent className="flex flex-col gap-y-2">
									<div className="flex min-w-0 flex-wrap items-center gap-1.5">
										<span className="min-w-0 truncate font-medium text-foreground">
											{agent.data.name}
										</span>
										<Badge variant={isMine(agent) ? 'secondary' : 'outline'}>
											{isMine(agent)
												? t('agentsPage.badgeMine')
												: t('agentsPage.badgeShared')}
										</Badge>
										{!agent.editable ? (
											<Badge variant="outline">
												{t('agentsPage.badgeReadonly')}
											</Badge>
										) : null}
									</div>
									<p className="line-clamp-2 min-h-[2.5em] text-xs text-muted-foreground">
										{agent.data.system_prompt || t('agentsPage.noPrompt')}
									</p>
									<span className="text-[10px] text-muted-foreground">
										{t('agentsPage.updatedAt', {
											time: formatWhen(agent.updated_at),
										})}
									</span>
									{agent.editable ? (
										<div className="flex items-center justify-between gap-2">
											<span className="text-[10px] text-muted-foreground">
												{t('agentsPage.visibility.label')}
											</span>
											<Select
												value={visibilityOf(agent)}
												onValueChange={(value) =>
													void handleVisibilityChange(
														agent,
														value as AgentVisibility,
													)
												}
												disabled={savingAccess === agent.id}
											>
												<SelectTrigger size="sm" className="h-6 text-[10px]">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="all">
														{t('agentsPage.visibility.all')}
													</SelectItem>
													<SelectItem value="admins">
														{t('agentsPage.visibility.admins')}
													</SelectItem>
													<SelectItem value="owner">
														{t('agentsPage.visibility.owner')}
													</SelectItem>
												</SelectContent>
											</Select>
										</div>
									) : null}
								</CardContent>
								<CardFooter className="flex flex-wrap gap-0.5 border-t px-2 py-1.5">
									{agent.editable ? (
										<Button
											variant="ghost"
											size="icon-sm"
											tooltip={t('agentsPage.actions.edit')}
											onClick={() => setEditAgent(agent)}
										>
											<Pencil />
										</Button>
									) : null}
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.chat')}
										onClick={() => navigate(`/chat/${agent.id}`)}
									>
										<MessageSquare />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.playground')}
										onClick={() => navigate(`/agents/${agent.id}/playground`)}
									>
										<FlaskConical />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.resources')}
										onClick={() => navigate(`/resources/${agent.id}`)}
									>
										<Boxes />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.external')}
										onClick={() => setExternalAgent(agent)}
									>
										<Share2 />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.versions')}
										onClick={() => openVersions(agent)}
									>
										<History />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.template')}
										onClick={() => void handleSaveTemplate(agent)}
									>
										<Package />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.export')}
										onClick={() => handleExport(agent)}
									>
										<Download />
									</Button>
									<Button
										variant="ghost"
										size="icon-sm"
										tooltip={t('agentsPage.actions.copy')}
										onClick={() => void handleDuplicate(agent)}
									>
										<Copy />
									</Button>
									{agent.editable ? (
										<Button
											variant="ghost"
											size="icon-sm"
											className="text-destructive hover:text-destructive"
											tooltip={t('agentsPage.actions.delete')}
											onClick={() => void handleDelete(agent)}
										>
											<Trash2 />
										</Button>
									) : null}
								</CardFooter>
							</Card>
						))}
					</div>
				)}
			</div>

			{editAgent ? (
				<EditAgentDialog
					open
					onOpenChange={(open) => {
						if (!open) setEditAgent(null);
					}}
					agent={editAgent}
					onUpdated={() => void refetch()}
				/>
			) : null}

			{externalAgent ? (
				<AgentExternalDialog
					open
					agent={externalAgent}
					onOpenChange={(open) => {
						if (!open) setExternalAgent(null);
					}}
				/>
			) : null}

			<Dialog
				open={versionsOpen}
				onOpenChange={(open) => {
					setVersionsOpen(open);
					if (!open) {
						stopVersionPoll();
						setVersionAgent(null);
						setVersions([]);
					}
				}}
			>
				<DialogContent className="!w-[640px] !max-w-[640px]">
					<DialogHeader>
						<DialogTitle>
							{t('agentsPage.versions.title', {
								name: versionAgent?.data.name ?? '',
							})}
						</DialogTitle>
						<DialogDescription>{t('agentsPage.versions.description')}</DialogDescription>
					</DialogHeader>

					{versionEditable ? (
						<div className="flex items-center gap-2">
							<Input
								value={versionLabel}
								onChange={(event) => setVersionLabel(event.target.value)}
								placeholder={t('agentsPage.versions.labelPlaceholder')}
							/>
							<Button
								onClick={() => void handleSaveSnapshot()}
								disabled={!versionLabel.trim() || versionBusy}
							>
								<Plus />
								{t('agentsPage.versions.snapshot')}
							</Button>
						</div>
					) : null}

					{versionEditable ? (
						<div className="flex flex-col gap-2 rounded-lg border border-dashed p-3">
							<div className="flex items-center gap-2">
								<Sparkles className="size-4 text-brand" />
								<span className="text-sm font-medium">
									{t('agentsPage.evolve.title')}
								</span>
							</div>
							<p className="text-[11px] leading-relaxed text-muted-foreground">
								{t('agentsPage.evolve.description')}
							</p>
							<div className="flex items-center gap-2">
								<Select
									value={evolveDatasetId ?? ''}
									onValueChange={setEvolveDatasetId}
									disabled={evolveBusy || evolveDatasets.length === 0}
								>
									<SelectTrigger size="sm" className="flex-1">
										<SelectValue
											placeholder={t('agentsPage.evolve.datasetPlaceholder')}
										/>
									</SelectTrigger>
									<SelectContent>
										{evolveDatasets.map((dataset) => (
											<SelectItem key={dataset.id} value={dataset.id}>
												{dataset.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<Button
									size="sm"
									disabled={evolveBusy || !evolveDatasetId}
									onClick={() => void handleEvolve()}
								>
									{evolveBusy ? <Spinner className="size-4" /> : <Sparkles />}
									{t('agentsPage.evolve.run')}
								</Button>
							</div>
							{evolveError ? (
								<p className="text-[11px] text-destructive">{evolveError}</p>
							) : null}
						</div>
					) : null}

					{versionEditable ? (
						<div className="flex flex-col gap-2 rounded-lg border border-dashed p-3">
							<div className="flex items-center gap-2">
								<GitCompare className="size-4 text-brand" />
								<span className="text-sm font-medium">
									{t('agentsPage.combine.title')}
								</span>
							</div>
							<p className="text-[11px] leading-relaxed text-muted-foreground">
								{t('agentsPage.combine.description')}
							</p>
							<div className="flex items-center gap-2">
								<Select
									value={combinePath}
									onValueChange={(value) =>
										setCombinePath(value as 'auto' | 'prompt' | 'skill' | 'both')
									}
									disabled={combineBusy}
								>
									<SelectTrigger size="sm" className="w-28">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="auto">
											{t('agentsPage.combine.pathAuto')}
										</SelectItem>
										<SelectItem value="prompt">
											{t('agentsPage.combine.pathPrompt')}
										</SelectItem>
										<SelectItem value="skill">
											{t('agentsPage.combine.pathSkill')}
										</SelectItem>
										<SelectItem value="both">
											{t('agentsPage.combine.pathBoth')}
										</SelectItem>
									</SelectContent>
								</Select>
								<Button
									size="sm"
									disabled={combineBusy || !evolveDatasetId}
									onClick={() => void handleCombine()}
								>
									{combineBusy ? <Spinner className="size-4" /> : <GitCompare />}
									{t('agentsPage.combine.run')}
								</Button>
							</div>
							{combineError ? (
								<p className="text-[11px] text-destructive">{combineError}</p>
							) : null}
						</div>
					) : null}

					<div className="no-scrollbar max-h-[45vh] overflow-y-auto">
						{versionsLoading ? (
							<div className="flex items-center justify-center py-10">
								<Spinner className="text-muted-foreground" />
							</div>
						) : versions.length === 0 && experiments.length === 0 ? (
							<p className="py-10 text-center text-xs text-muted-foreground">
								{t('agentsPage.versions.empty')}
							</p>
						) : (
							<div className="flex flex-col gap-3">
								{experiments.length > 0 ? (
									<>
										<span className="text-[11px] font-medium text-muted-foreground">
											{t('agentsPage.versions.evolveHistory')}
										</span>
										<ul className="flex flex-col gap-2">
											{experiments.map((exp) => (
												<li
													key={exp.id}
													className="rounded-lg border bg-muted/30 px-3 py-2"
												>
													<div className="flex items-center gap-1.5">
														<Badge variant="secondary" className="text-[10px]">
															{t(`agentsPage.versions.path.${exp.path}`, {
																defaultValue: exp.path,
															})}
														</Badge>
														{exp.status === 'running' ? (
															<Badge variant="outline" className="text-[10px]">
																{t('agentsPage.evolve.evaluating')}
															</Badge>
														) : null}
														{exp.recommendation ? (
															<Badge
																variant="default"
																className="text-[10px]"
															>
																{t('agentsPage.versions.recommend', {
																	who: exp.recommendation,
																})}
															</Badge>
														) : null}
														<span className="ml-auto text-[10px] text-muted-foreground">
															{formatWhen(exp.created_at)}
														</span>
													</div>
													<div className="mt-1.5 grid grid-cols-4 gap-1 text-[10px]">
														{(
															[
																{
																	key: 'baseline_score',
																	label: t('agentsPage.versions.baseline'),
																},
																{
																	key: 'prompt_score',
																	label: t('agentsPage.versions.promptOnly'),
																},
																{
																	key: 'skill_score',
																	label: t('agentsPage.versions.skillOnly'),
																},
																{
																	key: 'combined_score',
																	label: t('agentsPage.versions.combined'),
																},
															] as { key: keyof EvolveExperimentSummary; label: string }[]
														).map((item) => {
															const value = Number(exp[item.key] ?? 0);
															const isMax =
																exp.status !== 'running' &&
																value > 0 &&
																value ===
																	Math.max(
																		Number(exp.baseline_score ?? 0),
																		Number(exp.prompt_score ?? 0),
																		Number(exp.skill_score ?? 0),
																		Number(exp.combined_score ?? 0),
																	);
															return (
																<div
																	key={item.key}
																	className={`rounded px-1.5 py-0.5 text-center ${isMax ? 'bg-emerald-500/15 text-emerald-700 font-medium' : 'bg-background/60 text-muted-foreground'}`}
																>
																	<div>{item.label}</div>
																	<div className="font-mono tabular-nums text-[11px]">
																		{pct(value)}
																	</div>
																</div>
															);
														})}
													</div>
													<div className="mt-1.5 flex flex-wrap gap-2 text-[11px]">
														{exp.prompt_version ? (
															<div className="rounded border bg-background/60 px-1.5 py-0.5">
																<span className="text-muted-foreground">
																	{t('agentsPage.versions.promptCandidate')}
																</span>
																<span
																	className={`ml-1 font-mono tabular-nums ${exp.prompt_version.diff > 0 ? 'text-emerald-600' : exp.prompt_version.diff < 0 ? 'text-rose-500' : 'text-muted-foreground'}`}
																>
																	{exp.prompt_version.diff >= 0
																		? '+'
																		: ''}
																	{exp.prompt_version.diff.toFixed(1)}pt
																</span>
															</div>
														) : null}
														{exp.skill_version ? (
															<div className="rounded border bg-background/60 px-1.5 py-0.5">
																<span className="text-muted-foreground">
																	{t('agentsPage.versions.skillCandidate', {
																		name: exp.skill_version.skill_name,
																	})}
																</span>
																<span
																	className={`ml-1 font-mono tabular-nums ${exp.skill_version.diff > 0 ? 'text-emerald-600' : exp.skill_version.diff < 0 ? 'text-rose-500' : 'text-muted-foreground'}`}
																>
																	{exp.skill_version.diff >= 0
																		? '+'
																		: ''}
																	{exp.skill_version.diff.toFixed(1)}pt
																</span>
															</div>
														) : null}
													</div>
													{exp.prompt_version || exp.skill_version ? (
														<Button
															size="xs"
															variant="ghost"
															className="mt-1.5 h-5 px-0 text-[10px] text-muted-foreground hover:text-foreground"
															onClick={() => toggleExpOpen(exp.id)}
														>
															{expOpenIds.has(exp.id)
																? t('agentsPage.combine.hideDiff')
																: t('agentsPage.combine.viewDiff')}
														</Button>
													) : null}
													{expOpenIds.has(exp.id) ? (
														<div className="mt-1.5 flex flex-col gap-2 rounded border bg-background/60 p-2">
															{exp.prompt_version ? (
																<div className="flex flex-col gap-1">
																	<span className="text-[11px] font-medium">
																		{t('agentsPage.combine.promptDiff')}
																	</span>
																	{exp.prompt_version.note ? (
																		<span className="text-[10px] text-muted-foreground">
																			{exp.prompt_version.note}
																		</span>
																	) : null}
																	<div className="max-h-40 overflow-auto rounded border bg-muted/30 p-2 font-mono text-[10px] leading-relaxed">
																		{promptDiff(
																			exp.prompt_version.base_prompt ?? '',
																			exp.prompt_version.system_prompt ?? '',
																		).map((line) => (
																			<div
																				key={line.key}
																				className={
																					line.added
																						? 'whitespace-pre-wrap bg-emerald-500/10 text-emerald-700'
																						: 'whitespace-pre-wrap text-muted-foreground'
																				}
																			>
																				{line.added ? '+ ' : '  '}
																				{line.text || ' '}
																			</div>
																		))}
																	</div>
																</div>
															) : null}
															{exp.skill_version ? (
																<div className="flex flex-col gap-1">
																	<span className="text-[11px] font-medium">
																		{t('agentsPage.combine.skillDraft', {
																			name: exp.skill_version.skill_name,
																		})}
																	</span>
																	<pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded border bg-muted/30 p-2 font-mono text-[10px] leading-relaxed">
																		{exp.skill_version.markdown}
																	</pre>
																</div>
															) : null}
															{versionEditable ? (
																<div className="flex items-center gap-2 pt-1">
																	{exp.prompt_version &&
																	exp.prompt_version.status === 'draft' ? (
																		<Button
																			size="sm"
																			disabled={versionBusy}
																			onClick={() =>
																				void handleAdoptPromptRef(
																					exp.prompt_version!,
																				)
																			}
																		>
																			{t('agentsPage.evolve.adoptPrompt')}
																		</Button>
																	) : null}
																	{exp.skill_version &&
																	(exp.skill_version.status === 'draft' ||
																		exp.skill_version.status === 'active') ? (
																		<Button
																			size="sm"
																			variant="outline"
																			disabled={versionBusy}
																			onClick={() =>
																				void handleAdoptSkillRef(
																					exp.skill_version!,
																				)
																			}
																		>
																			{t('agentsPage.evolve.adoptSkill')}
																		</Button>
																	) : null}
																</div>
															) : null}
														</div>
													) : null}
													{exp.note ? (
														<p className="mt-1 text-[10px] text-amber-600">
															{exp.note}
														</p>
													) : null}
												</li>
											))}
										</ul>
									</>
								) : null}

								{experiments.length > 0 && versions.some((v) => v.source !== 'evolve') ? (
									<span className="text-[11px] font-medium text-muted-foreground">
										{t('agentsPage.versions.snapshots')}
									</span>
								) : null}

								<ul className="flex flex-col gap-2">
									{versions
										.filter((v) => v.source !== 'evolve' && v.kind !== 'candidate')
										.map((version) => (
											<li
												key={version.id}
												className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2"
											>
												<div className="flex min-w-0 flex-1 flex-col gap-y-0.5">
													<div className="flex items-center gap-1.5">
														<span className="truncate text-sm font-medium text-foreground">
															{version.label || version.id}
														</span>
														{version.status === 'active' ? (
															<Badge>
																{t('agentsPage.evolve.status.active')}
															</Badge>
														) : null}
													</div>
													<span className="text-[10px] text-muted-foreground">
														{t('agentsPage.versions.createdAt', {
															time: formatWhen(version.created_at),
														})}
													</span>
												</div>
												{versionEditable ? (
													<>
														<Button
															variant="outline"
															size="xs"
															disabled={versionBusy}
															onClick={() => void handleRollback(version)}
														>
															{t('agentsPage.versions.rollback')}
														</Button>
														<Button
															variant="ghost"
															size="icon-xs"
															className="text-destructive hover:text-destructive"
															tooltip={t('agentsPage.versions.remove')}
															disabled={versionBusy}
															onClick={() => void handleRemoveVersion(version)}
														>
															<Trash2 />
														</Button>
													</>
												) : null}
											</li>
										))}
								</ul>
							</div>
						)}
					</div>

					<DialogFooter>
						<Button variant="outline" onClick={() => setVersionsOpen(false)}>
							{t('agentsPage.close')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
