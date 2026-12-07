import { buildUrl, client, getToken, getUserId } from './client';

/**
 * 平台扩展接口（`/platform/*`）。
 *
 * 这些能力不属于 AgentScope 官方 schema：版本、成员、API Key、
 * 价格预算、评测、审计、自定义工具、模板，都由自建的
 * `server/agent_platform` 提供。
 */

export type MemberRole = 'owner' | 'admin' | 'developer' | 'viewer';

/** 组合进化实验：基线 / 只改 Prompt / 只加技能 / 两者都上 四组分数。 */
export interface EvolveExperiment {
	id: string;
	agent_id: string;
	dataset_id: string;
	path: string;
	status: 'running' | 'completed' | 'failed';
	attribution: { prompt?: number[]; skill?: number[]; reason?: string };
	baseline_score: number;
	prompt_score: number;
	skill_score: number;
	combined_score: number;
	recommendation: string;
	note: string;
	base_prompt?: string;
	new_prompt?: string;
	prompt_reason?: string;
	skill_name?: string;
	skill_description?: string;
	skill_markdown?: string;
	created_at: string;
}

/** 组合进化启动响应，包含归因与各组 run id。 */
export interface CombinedEvolveResult {
	experiment_id: string;
	resolved_path: string;
	attribution: { prompt: number[]; skill: number[]; reason: string };
	new_prompt: string;
	prompt_version_id: string;
	skill_version_id: string;
	skill_name: string;
	resource_id: string;
	runs: Record<string, string>;
}

export interface AgentVersion {
	id: string;
	agent_id: string;
	label: string;
	config: Record<string, unknown>;
	note: string;
	created_at: string;
	created_by: string;
	/** 快照 snapshot / 进化候选 candidate。 */
	kind: 'snapshot' | 'candidate';
	/** draft（待采纳）/ evaluating（对比评测中）/ active / archived / failed。 */
	status: 'draft' | 'evaluating' | 'active' | 'archived' | 'failed';
	/** manual 手动保存 / evolve 自动进化。 */
	source: 'manual' | 'evolve';
	system_prompt: string;
	/** 基线评测通过率（0-1）。 */
	base_score: number;
	/** 候选评测通过率（0-1）。 */
	score: number;
	pass_rate: number;
	eval_run_id: string;
	updated_at: string;
	diff?: number;
}

/** 实验产出的候选 Prompt 版本摘要。 */
export interface PromptVersionRef {
	id: string;
	label: string;
	note: string;
	system_prompt: string;
	base_prompt?: string;
	score: number;
	base_score: number;
	status: string;
	/** 分数差百分点，如 25.0 表示候选比基线高 25pt。 */
	diff: number;
}

/** 实验产出的候选技能版本摘要。 */
export interface SkillVersionRef {
	id: string;
	label: string;
	skill_name: string;
	markdown: string;
	note: string;
	score: number;
	base_score: number;
	status: string;
	diff: number;
}

export interface EvolveExperimentSummary {
	id: string;
	path: string;
	status: string;
	recommendation: string;
	note: string;
	created_at: string;
	baseline_score: number;
	prompt_score: number;
	skill_score: number;
	combined_score: number;
	attribution: { prompt?: number[]; skill?: number[]; reason?: string };
	prompt_version?: PromptVersionRef;
	skill_version?: SkillVersionRef;
}

export interface AgentVersionsResponse {
	versions: AgentVersion[];
	snapshots: AgentVersion[];
	candidates: AgentVersion[];
	experiments: EvolveExperimentSummary[];
}

export interface Member {
	id: string;
	user_id: string;
	name: string;
	role: MemberRole;
	created_at: string;
	/** 1 表示该成员已有可登录的账号。 */
	has_account: number;
	/** 1 表示该成员的账号是管理员。 */
	is_admin: number;
}

export interface WhoAmI {
	user_id: string;
	role: MemberRole;
	name: string;
	known: boolean;
	/** 当前登录账号是否是管理员。 */
	is_admin: boolean;
}

/** 智能体可见性：所有人 / 仅管理员 / 仅创建者。 */
export type AgentVisibility = 'all' | 'admins' | 'owner';

export interface AgentAccess {
	agent_id: string;
	owner_id: string;
	visibility: AgentVisibility;
	updated_at: string;
}

export interface ApiKey {
	id: string;
	name: string;
	prefix: string;
	created_at: string;
	last_used_at: string | null;
	revoked: number;
}

export interface ApiKeyCreated {
	id: string;
	name: string;
	prefix: string;
	/** 明文只在创建时返回一次。 */
	secret: string;
}

export interface ModelPrice {
	model: string;
	input_per_mtok: number;
	output_per_mtok: number;
	cache_read_per_mtok: number;
	cache_write_per_mtok: number;
	updated_at: string;
}

export interface Budget {
	id: string;
	scope: 'global' | 'agent' | 'user';
	target: string;
	monthly_usd: number;
	created_at: string;
	/** 当前自然月已花费（USD）。 */
	spent_usd: number;
	/** 是否已达到或超过预算。 */
	exceeded: boolean;
}

export interface AuditEntry {
	id: string;
	user_id: string;
	method: string;
	path: string;
	status: number;
	created_at: string;
}

export type Grader = 'contains' | 'exact' | 'regex';

export interface EvalDataset {
	id: string;
	name: string;
	description: string;
	created_at: string;
	case_count?: number;
}

export interface EvalCase {
	id: string;
	dataset_id: string;
	input: string;
	expected: string;
	grader: Grader;
	created_at: string;
}

export interface EvalRun {
	id: string;
	dataset_id: string;
	agent_id: string;
	agent_name: string;
	status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
	total: number;
	passed: number;
	failed: number;
	started_at: string;
	finished_at: string | null;
}

export interface EvalResult {
	id: string;
	run_id: string;
	case_id: string;
	input: string;
	expected: string;
	output: string;
	passed: number;
	score: number;
	detail: string;
	created_at: string;
}

export interface ToolDef {
	id: string;
	name: string;
	description: string;
	method: 'GET' | 'POST';
	url: string;
	headers: Record<string, string>;
	input_schema: Record<string, unknown>;
	/** 累计被测试/调用次数。 */
	call_count: number;
	/** 最近一次调用的时间，从未调用为 null。 */
	last_called_at: string | null;
	/** 最近一次调用的 HTTP 状态码，0 表示请求失败。 */
	last_status: number;
	/** 最近一次调用耗时（毫秒）。 */
	latency_ms: number;
	created_at: string;
}

export interface ToolTestResult {
	status: number;
	body: string;
	elapsed_ms: number;
}

export type FeedbackRating = 'up' | 'down';

/** One message's feedback from the current user. */
export interface MessageFeedback {
	id: string;
	user_id: string;
	agent_id: string;
	session_id: string;
	message_id: string;
	rating: FeedbackRating;
	comment: string;
	created_at: string;
	updated_at: string;
}

/** `/platform/feedback/summary` — counts and recent comments. */
export interface FeedbackSummary {
	since: string;
	totals: {
		total: number;
		up: number;
		down: number;
		/** up / total，0–1。 */
		satisfaction: number;
	};
	by_agent: Array<{ agent_id: string; up: number; down: number; total: number }>;
	recent_comments: Array<{
		message_id: string;
		agent_id: string;
		session_id: string;
		rating: FeedbackRating;
		comment: string;
		created_at: string;
	}>;
}

/**
 * Downloads a backend CSV endpoint with the auth headers the `client`
 * uses, then triggers a browser save. `client` parses JSON, so raw files
 * need their own fetch.
 */
export async function downloadCsv(
	path: string,
	params: Record<string, string>,
	filename: string,
): Promise<void> {
	const params2: Record<string, string> = {};
	for (const [key, value] of Object.entries(params)) {
		if (value) params2[key] = value;
	}
	const headers: Record<string, string> = { 'X-User-ID': getUserId() };
	const token = getToken();
	if (token) headers.Authorization = `Bearer ${token}`;
	const res = await fetch(buildUrl(path, params2), { headers });
	if (!res.ok) {
		throw new Error((await res.text()) || res.statusText);
	}
	const blob = await res.blob();
	const objectUrl = URL.createObjectURL(blob);
	const anchor = document.createElement('a');
	anchor.href = objectUrl;
	anchor.download = filename;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	URL.revokeObjectURL(objectUrl);
}

/** One login account. `is_admin` is 1 for the initial user. */
export interface AuthAccount {
	username: string;
	is_admin: number;
	created_at: string;
}

/** One long-term memory entry. Empty `agent_id` applies to every agent. */
export interface Memory {
	id: string;
	user_id: string;
	agent_id: string;
	content: string;
	created_at: string;
}

/** OpenAI 兼容层的限流阈值，0 表示不限制每分钟请求数。 */
export interface RateLimitSettings {
	per_minute: number;
	max_concurrency: number;
}

/** 每个配置项的来源：数据库（前端设置页保存）或环境变量。 */
export type AuthSettingSource = Record<string, 'db' | 'env'>;

export interface AuthOidcSettings {
	issuer: string;
	client_id: string;
	has_client_secret: boolean;
	scopes: string;
	redirect_uri: string;
	frontend_redirect: string;
	enabled: boolean;
	source: AuthSettingSource;
}

export interface AuthLdapSettings {
	url: string;
	base_dn: string;
	bind_template: string;
	has_bind_password: boolean;
	timeout: string;
	enabled: boolean;
	source: AuthSettingSource;
}

export interface AuthJwtSettings {
	jwks_url: string;
	has_secret: boolean;
	issuer: string;
	audience: string;
	claim: string;
	enabled: boolean;
	source: AuthSettingSource;
}

/** `/platform/settings/auth` 返回的掩码视图：敏感值只给 has_*。 */
export interface AuthSettings {
	oidc: AuthOidcSettings;
	ldap: AuthLdapSettings;
	jwt: AuthJwtSettings;
}

export interface AuthSettingsTestResult {
	ok: boolean;
	message: string;
}

/** One aggregated row of the server-side usage summary. */
export interface UsageSummaryBucket {
	key: string;
	calls: number;
	input: number;
	output: number;
	cost: number;
}

/** `/platform/usage/summary` — token/cost totals written by the OpenAI layer. */
export interface UsageSummary {
	since: string;
	totals: {
		calls: number;
		input: number;
		output: number;
		cache: number;
		cost: number;
	};
	/** 调用耗时与错误率（仅统计有耗时数据的调用）。 */
	latency: {
		samples: number;
		avg: number;
		p50: number;
		p95: number;
		first_token_avg: number;
		errors: number;
		error_rate: number;
	};
	by_agent: UsageSummaryBucket[];
	by_day: UsageSummaryBucket[];
	by_model: UsageSummaryBucket[];
	by_source: UsageSummaryBucket[];
}

/** One recorded model call. */
export interface UsageEventRow {
	id: string;
	user_id: string;
	agent_id: string;
	session_id: string;
	conversation_id: string;
	source: string;
	model: string;
	input_tokens: number;
	output_tokens: number;
	cache_read: number;
	cache_write: number;
	latency_ms: number;
	first_token_ms: number;
	status: string;
	error: string;
	created_at: string;
}

export type TemplateKind = 'agent' | 'mcp' | 'skill' | 'team';

export interface Template {
	id: string;
	name: string;
	kind: TemplateKind;
	description: string;
	payload: Record<string, unknown>;
	created_at: string;
}

// ─── 自定义编排引擎 ────────────────────────────────────────────────────────────

export type OrchestrationNodeType =
	| 'agent'
	| 'template'
	| 'http'
	| 'condition'
	| 'aggregate'
	| 'loop'
	| 'delay';

export interface OrchestrationNode {
	id: string;
	type: OrchestrationNodeType;
	label?: string;
	config: Record<string, unknown>;
	/** 画布坐标，仅前端可视化使用；缺省时由前端自动布局补全。 */
	position?: { x: number; y: number };
}

export interface OrchestrationEdge {
	source: string;
	target: string;
}

export type OrchestrationInputType = 'string' | 'number' | 'boolean' | 'json';

/** 运行输入参数定义，用于在工作台自动生成运行表单。 */
export interface OrchestrationInput {
	name: string;
	label?: string;
	type: OrchestrationInputType;
	default?: unknown;
	required?: boolean;
}

export interface OrchestrationGraph {
	nodes: OrchestrationNode[];
	edges: OrchestrationEdge[];
	/** 运行输入参数 schema；引擎侧通过 {{run.input.<name>}} 引用。 */
	inputs?: OrchestrationInput[];
}

export type NodeRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface TeamNodeRun {
	id: string;
	run_id: string;
	node_id: string;
	type: string;
	label: string;
	status: NodeRunStatus;
	input: unknown;
	output: unknown;
	error: string;
	warning: string;
	agent_id: string;
	session_id: string;
	usage: Record<string, unknown>;
	started_at: string;
	finished_at: string;
}

export interface TeamRun {
	id: string;
	template_id: string;
	user_id: string;
	status: RunStatus;
	input: unknown;
	output: unknown;
	error: string;
	graph: OrchestrationGraph;
	started_at: string;
	finished_at: string;
}

export interface TeamRunDetail {
	run: TeamRun;
	nodes: TeamNodeRun[];
	order: string[];
}

export interface TeamRunSummary {
	id: string;
	template_id: string;
	status: RunStatus;
	error: string;
	started_at: string;
	finished_at: string;
	output: unknown;
}

/** 智能体对外能力：技能绑定、行为参数、自由 input、A2A 卡片。 */
export interface AgentSkillBinding {
	id: string;
	name: string;
	display_name: string;
	description: string;
	path: string;
	updated_at: string;
}

export interface AgentSkillOption {
	name: string;
	display_name: string;
	description: string;
	path: string;
	source: 'custom' | 'builtin';
}

export type AgentParameterType = 'string' | 'integer' | 'number' | 'boolean' | 'enum';

export interface AgentParameterDef {
	name: string;
	type: AgentParameterType;
	required: boolean;
	default?: unknown;
	has_default?: boolean;
	description: string;
	enum: string[];
}

export interface AgentA2ASettings {
	enabled: boolean;
	name: string;
	description: string;
	input_enabled: boolean;
}

export interface AgentExternal {
	agent_id: string;
	skills: AgentSkillBinding[];
	available_skills: AgentSkillOption[];
	parameters: AgentParameterDef[];
	a2a: AgentA2ASettings;
	input: {
		max_bytes: number;
		max_keys: number;
		max_depth: number;
	};
}

export interface AgentParameterInput {
	name: string;
	type: AgentParameterType;
	required?: boolean;
	default?: unknown;
	description?: string;
	enum?: string[];
}

export const platformApi = {
	versions: {
		list: (agentId: string) =>
			client.get<AgentVersionsResponse>(`/platform/agents/${agentId}/versions`),
		create: (agentId: string, body: { label: string; config: Record<string, unknown>; note?: string }) =>
			client.post<{ id: string }>(`/platform/agents/${agentId}/versions`, body),
		remove: (agentId: string, versionId: string) =>
			client.delete<void>(`/platform/agents/${agentId}/versions/${versionId}`),
		adopt: (agentId: string, versionId: string) =>
			client.post<{ status: string; version_id: string }>(
				`/platform/agents/${agentId}/versions/${versionId}/adopt`,
			),
	},

	skillVersions: {		/** 采纳技能版本；后端会同时把技能装进产出它的智能体 workspace。 */
		adopt: (versionId: string) =>
			client.post<{
				status: string;
				skill_version_id: string;
				skill_name: string;
				resource_id: string;
				installed: boolean;
			}>(`/platform/skill-versions/${versionId}/adopt`),
	},

	evolve: {
		/** 组合进化：先归因，再按 path 跑「基线 / Prompt / 技能 / 组合」四组对比。 */
		combined: (
			agentId: string,
			body: {
				dataset_id: string;
				path?: 'auto' | 'prompt' | 'skill' | 'both';
				skill_name?: string;
				credential_id?: string;
				model?: string;
			},
		) =>
			client.post<CombinedEvolveResult>(
				`/platform/agents/${agentId}/evolve/combined`,
				body,
				undefined,
				{ silent: true },
			),
		/** 查询组合进化实验的进度与四组分数。 */
		experiment: (experimentId: string) =>
			client.get<EvolveExperiment>(
				`/platform/evolve/experiments/${experimentId}`,
				undefined,
				{ silent: true },
			),
		/** 某个智能体的历史组合进化实验，最新的排在最前。 */
		experiments: (agentId: string) =>
			client.get<{ experiments: EvolveExperiment[] }>(
				'/platform/evolve/experiments',
				{ agent_id: agentId },
				{ silent: true },
			),
		/** 反思失败样本生成候选 Prompt，并在后台跑基线/候选评测。 */
		propose: (
			agentId: string,
			body: { dataset_id: string; credential_id?: string; model?: string },
		) =>
			client.post<{
				version_id: string;
				system_prompt: string;
				reason: string;
				baseline_run_id: string;
				candidate_run_id: string;
				total: number;
			}>(`/platform/agents/${agentId}/evolve`, body, undefined, { silent: true }),
	},

	agents: {
		/** 已配置可见性的智能体；未出现在返回里的默认所有人可见。 */
		access: () =>
			client.get<{ access: Record<string, AgentAccess> }>('/platform/agents/access'),
		getAccess: (agentId: string) =>
			client.get<AgentAccess>(`/platform/agents/${agentId}/access`),
		saveAccess: (agentId: string, body: { visibility: AgentVisibility; owner_id?: string }) =>
			client.put<AgentAccess>(`/platform/agents/${agentId}/access`, body),

		/** 对外能力：技能绑定 / 参数定义 / A2A 开关。 */
		external: (agentId: string) =>
			client.get<AgentExternal>(`/platform/agents/${agentId}/external`),
		saveSkills: (
			agentId: string,
			skills: Array<{
				name: string;
				path: string;
				display_name?: string;
				description?: string;
			}>,
		) =>
			client.put<{ skills: AgentSkillBinding[] }>(
				`/platform/agents/${agentId}/skills`,
				{ skills },
			),
		saveParameters: (agentId: string, parameters: AgentParameterInput[]) =>
			client.put<{ parameters: AgentParameterDef[] }>(
				`/platform/agents/${agentId}/parameters`,
				{ parameters },
			),
		saveA2A: (agentId: string, body: Partial<AgentA2ASettings>) =>
			client.put<{ a2a: AgentA2ASettings }>(`/platform/agents/${agentId}/a2a`, body),
	},

	members: {
		me: () => client.get<WhoAmI>('/platform/me'),
		list: () => client.get<{ members: Member[] }>('/platform/members'),
		create: (body: { user_id: string; name?: string; role: MemberRole }) =>
			client.post<{ id: string }>('/platform/members', body),
		update: (id: string, body: { name?: string; role?: MemberRole }) =>
			client.patch<{ status: string }>(`/platform/members/${id}`, body),
		remove: (id: string) => client.delete<void>(`/platform/members/${id}`),
	},

	auth: {
		accounts: () => client.get<{ users: AuthAccount[] }>('/platform/auth/users'),
		createAccount: (body: { username: string; password: string }) =>
			client.post<{ username: string }>('/platform/auth/users', body),
		removeAccount: (username: string) =>
			client.delete<void>(`/platform/auth/users/${encodeURIComponent(username)}`),
		resetPassword: (username: string, password: string) =>
			client.put<{ status: string }>(
				`/platform/auth/users/${encodeURIComponent(username)}/password`,
				{ password },
			),
		changePassword: (currentPassword: string, newPassword: string) =>
			client.post<{ status: string; token: string }>('/platform/auth/password', {
				current_password: currentPassword,
				new_password: newPassword,
			}),
	},

	memories: {
		list: (agentId = '') =>
			client.get<{ memories: Memory[]; limit: number; total: number }>(
				'/platform/memories',
				{ agent_id: agentId },
			),
		create: (content: string, agentId = '') =>
			client.post<{ id: string }>('/platform/memories', {
				content,
				agent_id: agentId,
			}),
		update: (id: string, content: string) =>
			client.put<{ status: string }>(`/platform/memories/${id}`, { content }),
		remove: (id: string) => client.delete<void>(`/platform/memories/${id}`),
	},

	rateLimit: {
		get: () => client.get<RateLimitSettings>('/platform/settings/rate-limit'),
		save: (body: RateLimitSettings) =>
			client.put<RateLimitSettings>('/platform/settings/rate-limit', body),
	},

	authSettings: {
		get: () => client.get<AuthSettings>('/platform/settings/auth'),
		save: (body: Record<string, unknown>) =>
			client.put<AuthSettings>('/platform/settings/auth', body),
		test: (provider: 'oidc' | 'ldap' | 'jwt') =>
			client.post<AuthSettingsTestResult>('/platform/settings/auth/test', { provider }),
	},

	apiKeys: {
		list: () => client.get<{ keys: ApiKey[] }>('/platform/api-keys'),
		create: (body: { name: string }) =>
			client.post<ApiKeyCreated>('/platform/api-keys', body),
		revoke: (id: string) => client.delete<void>(`/platform/api-keys/${id}`),
	},

	prices: {
		list: () => client.get<{ prices: ModelPrice[] }>('/platform/prices'),
		save: (prices: Array<Partial<ModelPrice> & { model: string }>) =>
			client.put<{ status: string }>('/platform/prices', { prices }),
		remove: (model: string) => client.delete<void>(`/platform/prices/${encodeURIComponent(model)}`),
	},

	budgets: {
		list: () => client.get<{ budgets: Budget[] }>('/platform/budgets'),
		save: (body: { scope: Budget['scope']; target: string; monthly_usd: number }) =>
			client.put<{ status: string }>('/platform/budgets', body),
		remove: (id: string) => client.delete<void>(`/platform/budgets/${id}`),
	},

	audit: {
		list: (limit = 200) =>
			client.get<{ entries: AuditEntry[] }>('/platform/audit', { limit: String(limit) }),
	},

	usage: {
		summary: (days: number, source?: string) =>
			client.get<UsageSummary>('/platform/usage/summary', {
				days: String(days),
				...(source ? { source } : {}),
			}),
		events: (limit = 20, source?: string) =>
			client.get<{ events: UsageEventRow[] }>('/platform/usage/events', {
				limit: String(limit),
				...(source ? { source } : {}),
			}),
	},

	evaluations: {
		datasets: () => client.get<{ datasets: EvalDataset[] }>('/platform/evaluations/datasets'),
		createDataset: (body: { name: string; description?: string }) =>
			client.post<{ id: string }>('/platform/evaluations/datasets', body),
		updateDataset: (id: string, body: { name?: string; description?: string }) =>
			client.patch<{ status: string }>(`/platform/evaluations/datasets/${id}`, body),
		removeDataset: (id: string) => client.delete<void>(`/platform/evaluations/datasets/${id}`),

		cases: (datasetId: string) =>
			client.get<{ cases: EvalCase[] }>(`/platform/evaluations/datasets/${datasetId}/cases`),
		createCase: (
			datasetId: string,
			body: { input: string; expected?: string; grader?: Grader },
		) => client.post<{ id: string }>(`/platform/evaluations/datasets/${datasetId}/cases`, body),
		removeCase: (caseId: string) => client.delete<void>(`/platform/evaluations/cases/${caseId}`),

		runs: (datasetId?: string) =>
			client.get<{ runs: EvalRun[] }>('/platform/evaluations/runs', {
				...(datasetId ? { dataset_id: datasetId } : {}),
			}),
		createRun: (body: { dataset_id: string; agent_id: string; agent_name?: string }) =>
			client.post<{ id: string; total: number }>('/platform/evaluations/runs', body),
		finishRun: (runId: string, body: { status: EvalRun['status'] }) =>
			client.patch<{ status: string }>(`/platform/evaluations/runs/${runId}`, body),
		/** 后台自动跑完整评测集。 */
		executeRun: (runId: string) =>
			client.post<{ status: string; run_id: string }>(
				`/platform/evaluations/runs/${runId}/execute`,
			),
		results: (runId: string) =>
			client.get<{ results: EvalResult[] }>(`/platform/evaluations/runs/${runId}/results`),
		addResult: (
			runId: string,
			body: {
				case_id: string;
				input?: string;
				expected?: string;
				output?: string;
				passed: boolean;
				score?: number;
				detail?: string;
			},
		) => client.post<{ status: string }>(`/platform/evaluations/runs/${runId}/results`, body),
	},

	tools: {
		list: () => client.get<{ tools: ToolDef[] }>('/platform/tools'),
		create: (body: {
			name: string;
			description?: string;
			method?: string;
			url: string;
			headers?: Record<string, string>;
			input_schema?: Record<string, unknown>;
		}) => client.post<{ id: string }>('/platform/tools', body),
		update: (
			id: string,
			body: {
				name?: string;
				description?: string;
				method?: string;
				url?: string;
				headers?: Record<string, string>;
				input_schema?: Record<string, unknown>;
			},
		) => client.put<{ id: string }>(`/platform/tools/${id}`, body),
		remove: (id: string) => client.delete<void>(`/platform/tools/${id}`),
		test: (id: string, args: Record<string, unknown>) =>
			client.post<ToolTestResult>(`/platform/tools/${id}/test`, { args }),
	},

	feedback: {
		forSession: (sessionId: string) =>
			client.get<{ feedback: MessageFeedback[] }>(
				`/platform/feedback/session/${encodeURIComponent(sessionId)}`,
			),
		save: (body: {
			agent_id?: string;
			session_id?: string;
			message_id: string;
			rating: FeedbackRating;
			comment?: string;
		}) => client.put<{ feedback: MessageFeedback }>('/platform/feedback', body),
		remove: (messageId: string) =>
			client.delete<void>(`/platform/feedback/${encodeURIComponent(messageId)}`),
		summary: (days = 30, agentId = '') =>
			client.get<FeedbackSummary>('/platform/feedback/summary', {
				days: String(days),
				...(agentId ? { agent_id: agentId } : {}),
			}),
	},

	templates: {
		list: () => client.get<{ templates: Template[] }>('/platform/templates'),
		create: (body: {
			name: string;
			kind: TemplateKind;
			description?: string;
			payload: Record<string, unknown>;
		}) => client.post<{ id: string }>('/platform/templates', body),
		update: (
			id: string,
			body: { name: string; description?: string; payload: Record<string, unknown> },
		) => client.put<{ id: string }>(`/platform/templates/${id}`, body),
		remove: (id: string) => client.delete<void>(`/platform/templates/${id}`),
	},

	/** 多智能体协同：把团队模板启动成一次真实的团队会话。 */
	teams: {
		launch: (templateId: string) =>
			client.post<{ leader_agent_id: string; session_id: string }>(
				`/platform/teams/${templateId}/launch`,
			),
		/** 触发一次编排运行，立即返回 run_id，执行在后台进行。 */
		run: (templateId: string, body?: { input?: Record<string, unknown> }) =>
			client.post<{ run_id: string }>(
				`/platform/teams/${templateId}/run`,
				body ?? {},
			),
		/** 某团队模板的历史运行列表，最新的在前。 */
		runs: (templateId: string) =>
			client.get<{ runs: TeamRunSummary[] }>(`/platform/teams/${templateId}/runs`),
	},

	/** 编排运行的详情、重跑与取消。 */
	runs: {
		get: (runId: string) =>
			client.get<TeamRunDetail>(`/platform/runs/${runId}`),
		rerun: (runId: string, body?: { input?: Record<string, unknown> }) =>
			client.post<{ run_id: string }>(`/platform/runs/${runId}/rerun`, body ?? {}),
		cancel: (runId: string) =>
			client.post<{ status: string; cancelled: boolean }>(
				`/platform/runs/${runId}/cancel`,
			),
		chat: (runId: string, message: string, nodeId?: string) =>
			client.post<{
				reply: string;
				node_id: string;
				agent_id: string;
				session_id: string;
				usage?: Record<string, unknown>;
			}>(`/platform/runs/${runId}/chat`, { message, node_id: nodeId }),
	},
};
