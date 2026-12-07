import type { PermissionContext } from '@agentscope-ai/agentscope/permission';
import { Boxes, Plus, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import type { AgentView, PermissionMode } from '@/api';
import { sessionApi } from '@/api';
import { McpPanel } from '@/components/panel/McpPanel';
import { PanelEmpty } from '@/components/panel/PanelEmpty';
import { PermissionPanel } from '@/components/panel/PermissionPanel';
import { SkillPanel } from '@/components/panel/SkillPanel';
import { PermissionModeSelect } from '@/components/select/PermissionModeSelect';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
	Sidebar,
	SidebarContent,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
} from '@/components/ui/sidebar';
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from '@/components/ui/tabs';
import { useAgents } from '@/hooks/useAgents';
import { useSessions } from '@/hooks/useSessions';
import { useWorkspace } from '@/hooks/useWorkspace';
import { useTranslation } from '@/i18n/useI18n';

/**
 * Manage one agent's resources: the MCP servers and skills bound to its
 * workspace, plus the HIL (human-in-the-loop) permission mode applied to
 * its sessions.
 *
 * The workspace is resolved through a session, but under the backend's
 * PER_AGENT isolation every session of an agent shares one workspace —
 * so what is added here is agent-level, not per-conversation.
 *
 * @param agent - The agent whose resources are being managed.
 */
function AgentResources({ agent }: { agent: AgentView }) {
	const { t } = useTranslation();
	const { sessions, refetch, create } = useSessions(agent.id);
	const session = sessions[0] ?? null;
	const sessionId = session?.session.id ?? null;

	const {
		mcps,
		loading: mcpsLoading,
		addMcps,
		addMcpsFromLibrary,
		removeMcp,
		skills,
		skillsLoading,
		uploadSkill,
		addSkillsFromLibrary,
		removeSkill,
	} = useWorkspace(agent.id, sessionId);

	const [tab, setTab] = useState('mcp');
	const [creating, setCreating] = useState(false);

	// HIL: permissions are per-session on the backend, so "agent-level"
	// means writing the same mode to every session of the agent.
	const [applyToAll, setApplyToAll] = useState(true);
	const [hilPending, setHilPending] = useState(false);
	const [hilFailures, setHilFailures] = useState<string[]>([]);

	const permissionContext =
		(session?.session.state?.permission_context as PermissionContext | undefined) ?? null;
	const currentMode = (permissionContext?.mode ?? 'default') as PermissionMode;

	const handleCreateSession = async () => {
		setCreating(true);
		try {
			await create({ agent_id: agent.id });
		} finally {
			setCreating(false);
		}
	};

	const handleModeChange = async (mode: PermissionMode) => {
		if (!session) return;
		setHilPending(true);
		setHilFailures([]);
		const targets = applyToAll ? sessions : [session];
		const failed: string[] = [];
		for (const target of targets) {
			try {
				await sessionApi.update(
					target.session.id,
					agent.id,
					{ permission_mode: mode },
					{ silent: true },
				);
			} catch (e) {
				failed.push(`${target.session.config.name}: ${(e as Error).message}`);
			}
		}
		await refetch();
		setHilFailures(failed);
		setHilPending(false);
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 items-start justify-between gap-x-4 p-[18px_18px_14px]">
				<div className="flex min-w-0 flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<span className="truncate text-lg font-medium tracking-[-0.015em] text-foreground">
							{agent.data.name}
						</span>
						<Badge variant="secondary" className="shrink-0">
							{t('resources.agentBadge')}
						</Badge>
					</div>
					<span className="truncate text-xs text-muted-foreground">
						{t('resources.workspaceShared')}
					</span>
				</div>
				{session ? (
					<Badge variant="outline" className="shrink-0 font-mono text-[10px]">
						{session.session.config.workspace_id}
					</Badge>
				) : null}
			</div>

			{!session ? (
				<div className="flex flex-1 flex-col items-center justify-center gap-y-3 px-6 pb-10">
					<PanelEmpty
						icon={Boxes}
						title={t('resources.sessionRequired')}
						description={t('resources.sessionRequiredDescription')}
					/>
					<Button onClick={handleCreateSession} disabled={creating}>
						<Plus />
						{t('resources.createSession')}
					</Button>
				</div>
			) : (
				<Tabs
					value={tab}
					onValueChange={setTab}
					className="min-h-0 flex-1 px-[18px] pb-[18px]"
				>
					<TabsList className="w-fit">
						<TabsTrigger value="mcp">MCP</TabsTrigger>
						<TabsTrigger value="skill">{t('panel.skill.title')}</TabsTrigger>
						<TabsTrigger value="hil">{t('resources.tabs.hil')}</TabsTrigger>
					</TabsList>

					<TabsContent
						value="mcp"
						className="flex min-h-0 flex-1 flex-col pt-1"
					>
						<McpPanel
							mcps={mcps}
							loading={mcpsLoading}
							onAdd={addMcps}
							onAddFromLibrary={addMcpsFromLibrary}
							onRemove={removeMcp}
						/>
					</TabsContent>

					<TabsContent
						value="skill"
						className="flex min-h-0 flex-1 flex-col pt-1"
					>
						<SkillPanel
							skills={skills}
							loading={skillsLoading}
							onUpload={uploadSkill}
							onAddFromLibrary={addSkillsFromLibrary}
							onRemove={removeSkill}
						/>
					</TabsContent>

					<TabsContent
						value="hil"
						className="flex min-h-0 flex-1 flex-col gap-y-3 overflow-y-auto pt-1"
					>
						<div className="flex flex-col gap-y-1">
							<span className="text-sm font-medium text-foreground">
								{t('resources.hil.title')}
							</span>
							<span className="text-xs text-muted-foreground">
								{t('resources.hil.description')}
							</span>
						</div>

						<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
							<PermissionModeSelect
								value={currentMode}
								disabled={hilPending}
								onChange={(mode) => void handleModeChange(mode)}
							/>
							<label className="flex items-center gap-x-2 text-xs text-muted-foreground">
								<Checkbox
									checked={applyToAll}
									disabled={hilPending}
									onCheckedChange={(checked) => setApplyToAll(checked === true)}
								/>
								{t('resources.hil.applyAll', { count: sessions.length })}
							</label>
						</div>

						{hilFailures.length > 0 ? (
							<div className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950 dark:text-red-50">
								<div className="mb-1 font-medium">{t('resources.hil.partial')}</div>
								<ul className="list-inside list-disc break-words">
									{hilFailures.map((failure) => (
										<li key={failure}>{failure}</li>
									))}
								</ul>
							</div>
						) : null}

						<div className="flex items-center gap-x-2 text-xs text-muted-foreground">
							<ShieldCheck className="size-3.5" />
							{t('resources.hil.rulesTitle')}
						</div>
						<PermissionPanel permissionContext={permissionContext} />
					</TabsContent>
				</Tabs>
			)}
		</div>
	);
}

/**
 * Standalone resource page: pick an agent on the left, then manage its
 * MCP servers, skills and HIL permission mode on the right.
 */
export const ResourcesPage = () => {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { agentId: urlAgentId } = useParams<{ agentId?: string }>();
	const { agents, loading } = useAgents();
	const [selectedAgentId, setSelectedAgentId] = useState<string | null>(urlAgentId ?? null);

	// Keep the selection valid as the agent list loads or changes.
	useEffect(() => {
		if (agents.length === 0) return;
		if (selectedAgentId && agents.some((agent) => agent.id === selectedAgentId)) return;
		const next =
			urlAgentId && agents.some((agent) => agent.id === urlAgentId)
				? urlAgentId
				: agents[0].id;
		setSelectedAgentId(next);
	}, [agents, selectedAgentId, urlAgentId]);

	const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) ?? null;

	const handleSelect = (agentId: string) => {
		setSelectedAgentId(agentId);
		navigate(`/resources/${agentId}`, { replace: true });
	};

	return (
		<div className="flex size-full gap-2 p-2">
			<Sidebar collapsible="none" className="rounded-[22px]">
				<SidebarHeader className="flex flex-col gap-y-1 p-[20px_18px_14px]">
					<div className="text-xl font-medium tracking-[-0.02em] text-foreground">
						{t('resources.title')}
					</div>
					<div className="text-xs text-muted-foreground">{t('resources.subtitle')}</div>
				</SidebarHeader>
				<SidebarContent>
					<SidebarGroup className="mt-6 px-2 py-0">
						<SidebarGroupLabel>{t('resources.agents')}</SidebarGroupLabel>
						<SidebarGroupContent>
							<SidebarMenu>
								{agents.map((agent) => (
									<SidebarMenuItem key={agent.id}>
										<SidebarMenuButton
											isActive={agent.id === selectedAgentId}
											onClick={() => handleSelect(agent.id)}
										>
											<span className="min-w-0 flex-1 truncate">
												{agent.data.name}
											</span>
										</SidebarMenuButton>
									</SidebarMenuItem>
								))}
							</SidebarMenu>
							{!loading && agents.length === 0 ? (
								<p className="px-2 py-3 text-xs text-muted-foreground">
									{t('resources.noAgents')}
								</p>
							) : null}
						</SidebarGroupContent>
					</SidebarGroup>
				</SidebarContent>
			</Sidebar>

			<main className="min-h-0 flex-1 overflow-hidden rounded-[22px] bg-card shadow-panel">
				{selectedAgent ? (
					<AgentResources key={selectedAgent.id} agent={selectedAgent} />
				) : (
					<PanelEmpty
						icon={Boxes}
						title={t('resources.selectAgent')}
						description={t('resources.selectAgentDescription')}
					/>
				)}
			</main>
		</div>
	);
};
