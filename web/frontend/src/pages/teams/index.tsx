import {
	Code2,
	GitBranch,
	History,
	MessageSquare,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	Trash2,
	TriangleAlert,
	Users,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { platformApi } from '@/api';
import type {
	OrchestrationGraph,
	TeamRunSummary,
	Template,
} from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { Textarea } from '@/components/ui/textarea';
import { useAgents } from '@/hooks/useAgents';
import { useTranslation } from '@/i18n/useI18n';

type Strategy = 'sequential' | 'parallel' | 'router';
type TeamMode = 'llm' | 'orchestration';

const RUN_STATUS_LABEL: Record<string, string> = {
	running: '运行中',
	completed: '已完成',
	failed: '失败',
	cancelled: '已取消',
};

function payloadString(payload: Record<string, unknown>, key: string): string {
	const value = payload[key];
	return typeof value === 'string' ? value : '';
}

function payloadIds(payload: Record<string, unknown>, key: string): string[] {
	const value = payload[key];
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === 'string')
		: [];
}

function isOrchestration(payload: Record<string, unknown>): boolean {
	return payloadString(payload, 'mode') === 'orchestration' && !!payload.graph;
}

export default function TeamsPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { agents, loading: agentsLoading } = useAgents();

	const [teams, setTeams] = useState<Template[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [createOpen, setCreateOpen] = useState(false);
	/** 非空表示当前弹窗在编辑已有团队，而不是新建。 */
	const [editingId, setEditingId] = useState<string | null>(null);
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [leaderId, setLeaderId] = useState('');
	const [memberIds, setMemberIds] = useState<string[]>([]);
	const [strategy, setStrategy] = useState<Strategy>('sequential');
	const [mode, setMode] = useState<TeamMode>('llm');
	const [formError, setFormError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const [payloadTeam, setPayloadTeam] = useState<Template | null>(null);
	const [launching, setLaunching] = useState<string | null>(null);

	const [runInputOpen, setRunInputOpen] = useState<Template | null>(null);
	const [runInputText, setRunInputText] = useState('{}');
	const [runInputError, setRunInputError] = useState<string | null>(null);
	const [running, setRunning] = useState(false);

	const [runsOpen, setRunsOpen] = useState<Template | null>(null);
	const [runsList, setRunsList] = useState<TeamRunSummary[]>([]);
	const [runsLoading, setRunsLoading] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await platformApi.templates.list();
			setTeams(res.templates.filter((item) => item.kind === 'team'));
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const agentName = (id: string) => agents.find((agent) => agent.id === id)?.data.name ?? id;

	const resetForm = () => {
		setEditingId(null);
		setName('');
		setDescription('');
		setLeaderId('');
		setMemberIds([]);
		setStrategy('sequential');
		setMode('llm');
		setFormError(null);
	};

	/** 打开编辑弹窗，用模板里保存的配置回填。 */
	const openEdit = (team: Template) => {
		if (isOrchestration(team.payload)) {
			navigate(`/teams/orchestrate/${team.id}`);
			return;
		}
		resetForm();
		setEditingId(team.id);
		setName(team.name);
		setDescription(team.description ?? '');
		setMode('llm');
		setLeaderId(payloadString(team.payload, 'leader_agent_id'));
		setMemberIds(payloadIds(team.payload, 'member_ids'));
		const savedStrategy = payloadString(team.payload, 'strategy');
		setStrategy(
			savedStrategy === 'parallel' || savedStrategy === 'router'
				? savedStrategy
				: 'sequential',
		);
		setCreateOpen(true);
	};

	const toggleMember = (id: string, checked: boolean) => {
		setMemberIds((current) =>
			checked ? [...current, id] : current.filter((item) => item !== id),
		);
	};

	/** 启动原生团队：建一个团队会话。 */
	const handleLaunch = async (team: Template) => {
		if (launching) return;
		setLaunching(team.id);
		try {
			const res = await platformApi.teams.launch(team.id);
			navigate(`/chat/${res.leader_agent_id}/${res.session_id}`);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setLaunching(null);
		}
	};

	const handleCreate = async () => {
		if (!name.trim()) {
			setFormError(t('teamsPage.requiredName'));
			return;
		}
		if (!leaderId) {
			setFormError(t('teamsPage.required'));
			return;
		}
		setSaving(true);
		setFormError(null);
		try {
			const payload = {
				mode: 'llm',
				leader_agent_id: leaderId,
				member_ids: memberIds,
				strategy,
			};
			if (editingId) {
				await platformApi.templates.update(editingId, {
					name: name.trim(),
					description: description.trim(),
					payload,
				});
			} else {
				await platformApi.templates.create({
					name: name.trim(),
					kind: 'team',
					description: description.trim(),
					payload,
				});
			}
			setCreateOpen(false);
			resetForm();
			await load();
		} catch (e) {
			setFormError((e as Error).message);
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (team: Template) => {
		if (!window.confirm(t('teamsPage.deleteConfirm', { name: team.name }))) return;
		try {
			await platformApi.templates.remove(team.id);
			await load();
		} catch (e) {
			setError((e as Error).message);
		}
	};

	const openRunInput = (team: Template) => {
		setRunInputText('{}');
		setRunInputError(null);
		setRunInputOpen(team);
	};

	const confirmRun = async () => {
		if (!runInputOpen || running) return;
		let input: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(runInputText || '{}');
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				input = parsed as Record<string, unknown>;
			} else {
				setRunInputError(t('teamsPage.run.inputObject'));
				return;
			}
		} catch (e) {
			setRunInputError(t('teamsPage.run.invalidJson'));
			return;
		}
		setRunInputError(null);
		setRunning(true);
		try {
			const res = await platformApi.teams.run(runInputOpen.id, { input });
			setRunInputOpen(null);
			navigate(`/teams/runs/${res.run_id}`);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setRunning(false);
		}
	};

	const openRuns = async (team: Template) => {
		setRunsOpen(team);
		setRunsLoading(true);
		setRunsList([]);
		try {
			const res = await platformApi.teams.runs(team.id);
			setRunsList(res.runs);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setRunsLoading(false);
		}
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<div className="flex items-center gap-2">
					<Users className="size-5 text-brand" />
					<div>
						<h1 className="text-lg font-medium tracking-[-0.015em]">{t('teamsPage.title')}</h1>
						<p className="text-xs text-muted-foreground">{t('teamsPage.subtitle')}</p>
					</div>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('teamsPage.refresh')}
					</Button>
					<Button
						variant="outline"
						size="sm"
						onClick={() => navigate('/teams/orchestrate/new')}
					>
						<GitBranch />
						{t('teamsPage.newOrchestration')}
					</Button>
					<Button
						size="sm"
						onClick={() => {
							resetForm();
							setCreateOpen(true);
						}}
					>
						<Plus />
						{t('teamsPage.newTeam')}
					</Button>
				</div>
			</div>

			<div className="flex-1 overflow-auto p-4">
				{loading ? (
					<div className="flex justify-center py-16">
						<Spinner />
					</div>
				) : error ? (
					<div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
						<TriangleAlert className="size-4 shrink-0" />
						<span>{error}</span>
					</div>
				) : teams.length === 0 ? (
					<Empty className="min-h-80 border-none">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Users />
							</EmptyMedia>
							<EmptyTitle>{t('teamsPage.emptyTitle')}</EmptyTitle>
							<EmptyDescription>{t('teamsPage.emptyDescription')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
						{teams.map((team) => {
							const orch = isOrchestration(team.payload);
							const leader = payloadString(team.payload, 'leader_agent_id');
							const members = payloadIds(team.payload, 'member_ids');
							const savedStrategy = payloadString(team.payload, 'strategy');
							return (
								<Card key={team.id} className="flex flex-col gap-0 py-0">
									<CardHeader className="border-b px-4 py-3">
										<div className="flex items-start justify-between gap-2">
											<div className="min-w-0">
												<CardTitle className="truncate text-sm">
													{team.name}
												</CardTitle>
												<CardDescription className="line-clamp-2 text-xs">
													{team.description || '—'}
												</CardDescription>
											</div>
											<Badge variant="secondary" className="shrink-0">
												{orch ? (
													t('teamsPage.mode.orchestration')
												) : (
													t(`teamsPage.strategyOption.${savedStrategy}`, {
														defaultValue: savedStrategy || '—',
													})
												)}
											</Badge>
										</div>
									</CardHeader>
									<CardContent className="mt-auto flex flex-col gap-3 p-4">
										{orch ? (
											<div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
												<div className="flex items-center gap-1.5">
													<GitBranch className="size-3.5" />
													{t('teamsPage.orch.cardHint', {
														count: (team.payload.graph as OrchestrationGraph)
															?.nodes?.length ?? 0,
													})}
												</div>
											</div>
										) : (
											<div className="flex flex-col gap-1.5 text-xs">
												<div className="flex items-center justify-between gap-2">
													<span className="text-muted-foreground">
														{t('teamsPage.leader')}
													</span>
													<span className="truncate font-medium">
														{leader ? agentName(leader) : '—'}
													</span>
												</div>
												<div className="flex items-center justify-between gap-2">
													<span className="text-muted-foreground">
														{t('teamsPage.members')}
													</span>
													<span className="tabular-nums">
														{t('teamsPage.memberCount', {
															count: members.length,
														})}
													</span>
												</div>
											</div>
										)}
										<div className="flex flex-wrap items-center gap-1.5">
											{orch ? (
												<>
													<Button size="sm" onClick={() => openRunInput(team)}>
														<Play />
														{t('teamsPage.run.run')}
													</Button>
													<Button
														variant="outline"
														size="sm"
														onClick={() => navigate(`/teams/chat/${team.id}`)}
													>
														<MessageSquare />
														{t('teamsPage.chatEntry')}
													</Button>
													<Button
														variant="outline"
														size="sm"
														onClick={() =>
															navigate(`/teams/orchestrate/${team.id}`)
														}
													>
														<GitBranch />
														{t('teamsPage.openCanvas')}
													</Button>
												</>
											) : (
												<Button
													size="sm"
													disabled={!leader || launching === team.id}
													onClick={() => void handleLaunch(team)}
												>
													{launching === team.id ? (
														<Spinner />
													) : (
														<MessageSquare />
													)}
													{launching === team.id
														? t('teamsPage.starting')
														: t('teamsPage.startTeam')}
												</Button>
											)}
											<div className="ml-auto flex items-center gap-0.5">
												{orch ? (
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-muted-foreground"
														title={t('teamsPage.run.history')}
														onClick={() => void openRuns(team)}
													>
														<History />
													</Button>
												) : null}
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-muted-foreground"
													title={t('teamsPage.viewPayload')}
													onClick={() => setPayloadTeam(team)}
												>
													<Code2 />
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-muted-foreground"
													onClick={() => openEdit(team)}
													title={t('teamsPage.edit')}
												>
													<Pencil />
												</Button>
												<Button
													variant="ghost"
													size="icon-sm"
													className="text-muted-foreground hover:text-destructive"
													onClick={() => void handleDelete(team)}
													title={t('teamsPage.delete')}
												>
													<Trash2 />
												</Button>
											</div>
										</div>
									</CardContent>
								</Card>
							);
						})}
					</div>
				)}
			</div>

			<Dialog
				open={createOpen}
				onOpenChange={(open) => {
					setCreateOpen(open);
					if (!open) resetForm();
				}}
			>
				<DialogContent className="sm:max-w-xl">
					<DialogHeader>
						<DialogTitle>
							{editingId ? t('teamsPage.editTeam') : t('teamsPage.newTeam')}
						</DialogTitle>
						<DialogDescription>
							{editingId
								? t('teamsPage.editTeamDescription')
								: t('teamsPage.newTeamDescription')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto pr-1">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="team-name">{t('teamsPage.name')}</Label>
							<Input
								id="team-name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={t('teamsPage.namePlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="team-description">
								{t('teamsPage.description')}
							</Label>
							<Textarea
								id="team-description"
								value={description}
								onChange={(e) => setDescription(e.target.value)}
								placeholder={t('teamsPage.descriptionPlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<span className="text-sm font-medium">{t('teamsPage.mode.label')}</span>
							<div className="flex gap-1 rounded-md border p-0.5 w-fit">
								<Button
									type="button"
									variant={mode === 'llm' ? 'default' : 'ghost'}
									size="sm"
									onClick={() => setMode('llm')}
								>
									<MessageSquare className="size-3.5" />
									{t('teamsPage.mode.llm')}
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => {
										setCreateOpen(false);
										navigate('/teams/orchestrate/new');
									}}
								>
									<GitBranch className="size-3.5" />
									{t('teamsPage.mode.orchestration')}
								</Button>
							</div>
						</div>

						<>
								<div className="flex flex-col gap-1.5">
									<span className="text-sm font-medium">{t('teamsPage.leader')}</span>
									<Select value={leaderId} onValueChange={setLeaderId}>
										<SelectTrigger className="w-full">
											<SelectValue
												placeholder={t('teamsPage.selectLeader')}
											/>
										</SelectTrigger>
										<SelectContent>
											{agents.map((agent) => (
												<SelectItem key={agent.id} value={agent.id}>
													{agent.data.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<div className="flex flex-col gap-1.5">
									<span className="text-sm font-medium">{t('teamsPage.members')}</span>
									{agentsLoading ? (
										<div className="flex justify-center py-3">
											<Spinner />
										</div>
									) : agents.length === 0 ? (
										<p className="text-xs text-muted-foreground">
											{t('teamsPage.noAgents')}
										</p>
									) : (
										<div className="max-h-44 overflow-y-auto rounded-md border p-2">
											{agents.map((agent) => (
												<label
													key={agent.id}
													className="flex cursor-pointer items-center gap-2 rounded px-1 py-1.5 text-sm hover:bg-muted"
												>
													<Checkbox
														checked={memberIds.includes(agent.id)}
														onCheckedChange={(checked) =>
															toggleMember(agent.id, checked === true)
														}
													/>
													<span className="truncate">{agent.data.name}</span>
												</label>
											))}
										</div>
									)}
								</div>
								<div className="flex flex-col gap-1.5">
									<span className="text-sm font-medium">{t('teamsPage.strategy')}</span>
									<Select
										value={strategy}
										onValueChange={(value) => setStrategy(value as Strategy)}
									>
										<SelectTrigger className="w-48">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="sequential">
												{t('teamsPage.strategyOption.sequential')}
											</SelectItem>
											<SelectItem value="parallel">
												{t('teamsPage.strategyOption.parallel')}
											</SelectItem>
											<SelectItem value="router">
												{t('teamsPage.strategyOption.router')}
											</SelectItem>
										</SelectContent>
									</Select>
								</div>
							</>
						{formError ? (
							<p className="text-xs text-destructive">{formError}</p>
						) : null}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setCreateOpen(false)}>
							{t('teamsPage.cancel')}
						</Button>
						<Button disabled={saving} onClick={() => void handleCreate()}>
							{saving ? <Spinner /> : <Plus />}
							{editingId ? t('teamsPage.saveChanges') : t('teamsPage.create')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 运行输入弹窗 */}
			<Dialog
				open={runInputOpen !== null}
				onOpenChange={(open) => {
					if (!open) setRunInputOpen(null);
				}}
			>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>
							{t('teamsPage.run.runTitle')}
							{runInputOpen ? ` · ${runInputOpen.name}` : ''}
						</DialogTitle>
						<DialogDescription>{t('teamsPage.run.runDescription')}</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-2">
						<Label className="text-xs font-medium">{t('teamsPage.run.inputJson')}</Label>
						<Textarea
							value={runInputText}
							onChange={(e) => setRunInputText(e.target.value)}
							placeholder='{"question": "..." }'
							className="font-mono text-xs"
							rows={6}
						/>
						{runInputError ? (
							<p className="text-xs text-destructive">{runInputError}</p>
						) : null}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setRunInputOpen(null)}>
							{t('teamsPage.cancel')}
						</Button>
						<Button disabled={running} onClick={() => void confirmRun()}>
							{running ? <Spinner /> : <Play />}
							{t('teamsPage.run.confirmRun')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 运行历史弹窗 */}
			<Dialog
				open={runsOpen !== null}
				onOpenChange={(open) => {
					if (!open) setRunsOpen(null);
				}}
			>
				<DialogContent className="sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>
							{t('teamsPage.run.history')}
							{runsOpen ? ` · ${runsOpen.name}` : ''}
						</DialogTitle>
					</DialogHeader>
					<div className="max-h-[60vh] overflow-y-auto">
						{runsLoading ? (
							<div className="flex justify-center py-8">
								<Spinner />
							</div>
						) : runsList.length === 0 ? (
							<p className="py-8 text-center text-xs text-muted-foreground">
								{t('teamsPage.run.noRuns')}
							</p>
						) : (
							<div className="flex flex-col divide-y">
								{runsList.map((run) => (
									<button
										key={run.id}
										type="button"
										onClick={() => {
											setRunsOpen(null);
											navigate(`/teams/runs/${run.id}`);
										}}
										className="flex items-center gap-3 px-2 py-2 text-left text-xs hover:bg-muted"
									>
										<Badge variant="secondary" className="shrink-0">
											{RUN_STATUS_LABEL[run.status] || run.status}
										</Badge>
										<span className="flex-1 truncate font-mono text-muted-foreground">
											{run.id}
										</span>
										<span className="tabular-nums text-muted-foreground">
											{run.started_at}
										</span>
									</button>
								))}
							</div>
						)}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setRunsOpen(null)}>
							{t('teamsPage.close')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={payloadTeam !== null}
				onOpenChange={(open) => {
					if (!open) setPayloadTeam(null);
				}}
			>
				<DialogContent className="sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>
							{t('teamsPage.payloadTitle')}
							{payloadTeam ? ` · ${payloadTeam.name}` : ''}
						</DialogTitle>
						<DialogDescription>{t('teamsPage.payloadDescription')}</DialogDescription>
					</DialogHeader>
					<pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-all">
						{JSON.stringify(payloadTeam?.payload ?? {}, null, 2)}
					</pre>
					<DialogFooter>
						<Button variant="outline" onClick={() => setPayloadTeam(null)}>
							{t('teamsPage.close')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
