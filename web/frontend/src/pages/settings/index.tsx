import { Pen, Plus, Save, Trash2, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';

import { agentApi } from '@/api/agent';
import type {
	Budget,
	Memory,
	ModelPrice,
	RateLimitSettings,
	WhoAmI,
} from '@/api/platform';
import { platformApi } from '@/api/platform';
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useTranslation } from '@/i18n/useI18n';

import { AuthSection } from './auth-section';

const BUDGET_SCOPES: Budget['scope'][] = ['global', 'agent', 'user'];

interface PriceRow {
	id: string;
	model: string;
	input: string;
	output: string;
	cacheRead: string;
	cacheWrite: string;
}

let priceRowSeq = 0;

function makePriceRow(price?: ModelPrice): PriceRow {
	return {
		id: `price-${++priceRowSeq}`,
		model: price?.model ?? '',
		input: price ? String(price.input_per_mtok) : '',
		output: price ? String(price.output_per_mtok) : '',
		cacheRead: price ? String(price.cache_read_per_mtok) : '',
		cacheWrite: price ? String(price.cache_write_per_mtok) : '',
	};
}

function toNumber(value: string): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-y-1 p-3 sm:flex-row sm:items-center sm:gap-x-4">
			<span className="w-48 shrink-0 text-xs text-muted-foreground">{label}</span>
			<span className="min-w-0 text-sm text-foreground">{children}</span>
		</div>
	);
}

export default function SettingsPage() {
	const { t } = useTranslation();

	const [priceRows, setPriceRows] = useState<PriceRow[]>([]);
	const [originalModels, setOriginalModels] = useState<string[]>([]);
	const [pricesLoading, setPricesLoading] = useState(true);
	const [pricesError, setPricesError] = useState<string | null>(null);
	const [pricesSaved, setPricesSaved] = useState(false);
	const [savingPrices, setSavingPrices] = useState(false);

	const [budgets, setBudgets] = useState<Budget[]>([]);
	const [budgetsLoading, setBudgetsLoading] = useState(true);
	const [budgetsError, setBudgetsError] = useState<string | null>(null);

	/** Long-term memories, injected into every chat as a prompt prefix. */
	const [memories, setMemories] = useState<Memory[]>([]);
	const [memoryDraft, setMemoryDraft] = useState('');
	const [memoryError, setMemoryError] = useState<string | null>(null);
	const [savingMemory, setSavingMemory] = useState(false);
	const [memoryLimit, setMemoryLimit] = useState(0);
	/** Empty string means "all agents"; otherwise scope to one agent. */
	const [memoryAgent, setMemoryAgent] = useState('');
	const [agents, setAgents] = useState<Array<{ id: string; name: string }>>([]);
	const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
	const [editingMemoryContent, setEditingMemoryContent] = useState('');
	const [savingMemoryEdit, setSavingMemoryEdit] = useState(false);

	const loadMemories = useCallback(async () => {
		try {
			const res = await platformApi.memories.list(memoryAgent);
			setMemories(res.memories);
			setMemoryLimit(res.limit);
			setMemoryError(null);
		} catch (e) {
			setMemoryError((e as Error).message);
			setMemories([]);
		}
	}, [memoryAgent]);

	useEffect(() => {
		void loadMemories();
	}, [loadMemories]);

	useEffect(() => {
		void agentApi
			.list()
			.then((res) =>
				setAgents(
					res.agents.map((agent) => ({
						id: agent.id,
						name: agent.data?.name || agent.id,
					})),
				),
			)
			.catch(() => setAgents([]));
	}, []);

	const handleAddMemory = async () => {
		const content = memoryDraft.trim();
		if (!content) return;
		setSavingMemory(true);
		try {
			await platformApi.memories.create(content, memoryAgent);
			setMemoryDraft('');
			await loadMemories();
		} catch (e) {
			setMemoryError((e as Error).message);
		} finally {
			setSavingMemory(false);
		}
	};

	const handleUpdateMemory = async () => {
		const content = editingMemoryContent.trim();
		if (!editingMemoryId || !content) return;
		setSavingMemoryEdit(true);
		try {
			await platformApi.memories.update(editingMemoryId, content);
			setEditingMemoryId(null);
			setEditingMemoryContent('');
			await loadMemories();
		} catch (e) {
			setMemoryError((e as Error).message);
		} finally {
			setSavingMemoryEdit(false);
		}
	};

	const handleDeleteMemory = async (id: string) => {
		try {
			await platformApi.memories.remove(id);
			if (editingMemoryId === id) setEditingMemoryId(null);
			await loadMemories();
		} catch (e) {
			setMemoryError((e as Error).message);
		}
	};

	/** `/v1` 限流阈值：持久化在服务端，修改后下一请求即生效。 */
	const [perMinuteDraft, setPerMinuteDraft] = useState('');
	const [concurrencyDraft, setConcurrencyDraft] = useState('');
	const [rateLimitLoading, setRateLimitLoading] = useState(true);
	const [rateLimitError, setRateLimitError] = useState<string | null>(null);
	const [rateLimitSaved, setRateLimitSaved] = useState(false);
	const [savingRateLimit, setSavingRateLimit] = useState(false);

	const loadRateLimit = useCallback(async () => {
		setRateLimitLoading(true);
		try {
			const res: RateLimitSettings = await platformApi.rateLimit.get();
			setPerMinuteDraft(String(res.per_minute));
			setConcurrencyDraft(String(res.max_concurrency));
			setRateLimitError(null);
		} catch (e) {
			setRateLimitError((e as Error).message);
		} finally {
			setRateLimitLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadRateLimit();
	}, [loadRateLimit]);

	const handleSaveRateLimit = async () => {
		const perMinute = Number(perMinuteDraft);
		const concurrency = Number(concurrencyDraft);
		if (
			!Number.isInteger(perMinute) ||
			perMinute < 0 ||
			!Number.isInteger(concurrency) ||
			concurrency < 1
		) {
			setRateLimitError(t('settingsPage.rateLimit.invalid'));
			return;
		}
		setSavingRateLimit(true);
		try {
			const res = await platformApi.rateLimit.save({
				per_minute: perMinute,
				max_concurrency: concurrency,
			});
			setPerMinuteDraft(String(res.per_minute));
			setConcurrencyDraft(String(res.max_concurrency));
			setRateLimitSaved(true);
			setRateLimitError(null);
		} catch (e) {
			setRateLimitError((e as Error).message);
		} finally {
			setSavingRateLimit(false);
		}
	};

	const [budgetDialogOpen, setBudgetDialogOpen] = useState(false);
	const [editingBudget, setEditingBudget] = useState<Budget | null>(null);
	const [budgetScope, setBudgetScope] = useState<Budget['scope']>('global');
	const [budgetTarget, setBudgetTarget] = useState('*');
	const [budgetMonthly, setBudgetMonthly] = useState('0');
	const [savingBudget, setSavingBudget] = useState(false);

	const [deleteTarget, setDeleteTarget] = useState<Budget | null>(null);
	const [deletingBudget, setDeletingBudget] = useState(false);

	const [me, setMe] = useState<WhoAmI | null>(null);
	const [meError, setMeError] = useState<string | null>(null);

	const loadPrices = useCallback(async () => {
		setPricesLoading(true);
		try {
			const res = await platformApi.prices.list();
			setPriceRows(res.prices.map((price) => makePriceRow(price)));
			setOriginalModels(res.prices.map((price) => price.model));
			setPricesError(null);
		} catch (e) {
			setPricesError((e as Error).message);
		} finally {
			setPricesLoading(false);
		}
	}, []);

	const loadBudgets = useCallback(async () => {
		setBudgetsLoading(true);
		try {
			const res = await platformApi.budgets.list();
			setBudgets(res.budgets);
			setBudgetsError(null);
		} catch (e) {
			setBudgetsError((e as Error).message);
		} finally {
			setBudgetsLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadPrices();
		void loadBudgets();
		platformApi.members
			.me()
			.then((res) => setMe(res))
			.catch((e: unknown) => setMeError((e as Error).message));
	}, [loadPrices, loadBudgets]);

	const updatePriceRow = (id: string, patch: Partial<PriceRow>) => {
		setPriceRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
		setPricesSaved(false);
	};

	const handleSavePrices = async () => {
		setSavingPrices(true);
		setPricesError(null);
		setPricesSaved(false);
		try {
			const payload = priceRows
				.map((row) => ({
					model: row.model.trim(),
					input_per_mtok: toNumber(row.input),
					output_per_mtok: toNumber(row.output),
					cache_read_per_mtok: toNumber(row.cacheRead),
					cache_write_per_mtok: toNumber(row.cacheWrite),
				}))
				.filter((row) => row.model.length > 0);
			await platformApi.prices.save(payload);
			const current = new Set(payload.map((row) => row.model));
			for (const model of originalModels) {
				if (!current.has(model)) await platformApi.prices.remove(model);
			}
			await loadPrices();
			setPricesSaved(true);
		} catch (e) {
			setPricesError((e as Error).message);
		} finally {
			setSavingPrices(false);
		}
	};

	const openAddBudget = () => {
		setEditingBudget(null);
		setBudgetScope('global');
		setBudgetTarget('*');
		setBudgetMonthly('0');
		setBudgetDialogOpen(true);
	};

	const openEditBudget = (budget: Budget) => {
		setEditingBudget(budget);
		setBudgetScope(budget.scope);
		setBudgetTarget(budget.target);
		setBudgetMonthly(String(budget.monthly_usd));
		setBudgetDialogOpen(true);
	};

	const handleSaveBudget = async () => {
		setSavingBudget(true);
		try {
			await platformApi.budgets.save({
				scope: budgetScope,
				target: budgetTarget.trim() || '*',
				monthly_usd: toNumber(budgetMonthly),
			});
			setBudgetDialogOpen(false);
			await loadBudgets();
		} catch (e) {
			setBudgetsError((e as Error).message);
		} finally {
			setSavingBudget(false);
		}
	};

	const handleDeleteBudget = async () => {
		if (!deleteTarget) return;
		setDeletingBudget(true);
		try {
			await platformApi.budgets.remove(deleteTarget.id);
			setDeleteTarget(null);
			await loadBudgets();
		} catch (e) {
			setBudgetsError((e as Error).message);
		} finally {
			setDeletingBudget(false);
		}
	};

	const backendUrl =
		(import.meta.env.VITE_API_BASE_URL as string | undefined) || 'http://localhost:8000';

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-col gap-y-1 p-4 pb-2">
				<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
					{t('settingsPage.title')}
				</span>
				<span className="text-xs text-muted-foreground">{t('settingsPage.subtitle')}</span>
			</div>

			<div className="flex-1 overflow-auto p-4">
				<Tabs defaultValue="prices" className="gap-4">
					<TabsList className="w-fit">
						<TabsTrigger value="prices">{t('settingsPage.tabs.prices')}</TabsTrigger>
						<TabsTrigger value="budgets">{t('settingsPage.tabs.budgets')}</TabsTrigger>
						<TabsTrigger value="rateLimit">{t('settingsPage.tabs.rateLimit')}</TabsTrigger>
						<TabsTrigger value="auth">{t('settingsPage.tabs.auth')}</TabsTrigger>
						<TabsTrigger value="memory">{t('settingsPage.tabs.memory')}</TabsTrigger>
						<TabsTrigger value="about">{t('settingsPage.tabs.about')}</TabsTrigger>
					</TabsList>

					{/* 模型价格 */}
					<TabsContent value="prices" className="space-y-4">
						<p className="text-xs text-muted-foreground">
							{t('settingsPage.prices.description')}
						</p>

						{pricesError ? (
							<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
								{t('settingsPage.loadError', { message: pricesError })}
							</div>
						) : null}

						{pricesLoading ? (
							<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
								<Spinner />
								{t('settingsPage.loading')}
							</div>
						) : priceRows.length === 0 ? (
							<Empty className="border border-dashed">
								<EmptyHeader>
									<EmptyTitle>{t('settingsPage.prices.emptyTitle')}</EmptyTitle>
									<EmptyDescription>
										{t('settingsPage.prices.emptyDescription')}
									</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<div className="overflow-hidden rounded-lg border">
								<Table>
									<TableHeader className="bg-muted/50">
										<TableRow className="hover:bg-transparent">
											<TableHead>{t('settingsPage.prices.model')}</TableHead>
											<TableHead>{t('settingsPage.prices.input')}</TableHead>
											<TableHead>{t('settingsPage.prices.output')}</TableHead>
											<TableHead>
												{t('settingsPage.prices.cacheRead')}
											</TableHead>
											<TableHead>
												{t('settingsPage.prices.cacheWrite')}
											</TableHead>
											<TableHead className="text-right">
												{t('settingsPage.prices.actions')}
											</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{priceRows.map((row) => (
											<TableRow key={row.id}>
												<TableCell>
													<Input
														value={row.model}
														onChange={(event) =>
															updatePriceRow(row.id, {
																model: event.target.value,
															})
														}
														placeholder={t(
															'settingsPage.prices.modelPlaceholder',
														)}
														className="h-7 w-56 font-mono text-xs"
													/>
												</TableCell>
												{(
													[
														['input', row.input],
														['output', row.output],
														['cacheRead', row.cacheRead],
														['cacheWrite', row.cacheWrite],
													] as const
												).map(([field, value]) => (
													<TableCell key={field}>
														<Input
															type="number"
															min="0"
															step="0.001"
															value={value}
															onChange={(event) =>
																updatePriceRow(row.id, {
																	[field]: event.target.value,
																})
															}
															className="h-7 w-24 font-mono text-xs tabular-nums"
														/>
													</TableCell>
												))}
												<TableCell className="text-right">
													<Button
														variant="ghost"
														size="icon-sm"
														className="text-text-tertiary hover:bg-destructive/8 hover:text-destructive"
														tooltip={t('settingsPage.prices.removeRow')}
														onClick={() =>
															setPriceRows((prev) =>
																prev.filter(
																	(item) => item.id !== row.id,
																),
															)
														}
													>
														<Trash2 />
													</Button>
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							</div>
						)}

						<div className="flex flex-wrap items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								onClick={() =>
									setPriceRows((prev) => [...prev, makePriceRow()])
								}
							>
								<Plus />
								{t('settingsPage.prices.addRow')}
							</Button>
							<Button
								size="sm"
								disabled={savingPrices || pricesLoading}
								onClick={() => void handleSavePrices()}
							>
								{savingPrices ? <Spinner /> : <Save />}
								{savingPrices
									? t('settingsPage.prices.saving')
									: t('settingsPage.prices.save')}
							</Button>
							{pricesSaved ? (
								<span className="text-xs text-emerald-600 dark:text-emerald-400">
									{t('settingsPage.prices.saved')}
								</span>
							) : null}
						</div>
					</TabsContent>

					{/* 预算限额 */}
					<TabsContent value="budgets" className="space-y-4">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-xs text-muted-foreground">
								{t('settingsPage.budgets.description')}
							</p>
							<Button size="sm" onClick={openAddBudget}>
								<Plus />
								{t('settingsPage.budgets.add')}
							</Button>
						</div>

						<p className="text-xs text-muted-foreground">
							{t('settingsPage.budgets.hint')}
						</p>

						{budgetsError ? (
							<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
								{t('settingsPage.loadError', { message: budgetsError })}
							</div>
						) : null}

						{budgetsLoading ? (
							<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
								<Spinner />
								{t('settingsPage.loading')}
							</div>
						) : budgets.length === 0 ? (
							<Empty className="border border-dashed">
								<EmptyHeader>
									<EmptyTitle>{t('settingsPage.budgets.emptyTitle')}</EmptyTitle>
									<EmptyDescription>
										{t('settingsPage.budgets.emptyDescription')}
									</EmptyDescription>
								</EmptyHeader>
							</Empty>
						) : (
							<div className="overflow-hidden rounded-lg border">
								<Table>
									<TableHeader className="bg-muted/50">
										<TableRow className="hover:bg-transparent">
											<TableHead>{t('settingsPage.budgets.scope')}</TableHead>
											<TableHead>{t('settingsPage.budgets.target')}</TableHead>
											<TableHead className="text-right">
												{t('settingsPage.budgets.usage')}
											</TableHead>
											<TableHead className="text-right">
												{t('settingsPage.budgets.actions')}
											</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{budgets.map((budget) => (
											<TableRow key={budget.id}>
												<TableCell>
													<Badge
														variant={
															budget.scope === 'global'
																? 'default'
																: 'secondary'
														}
													>
														{t(
															`settingsPage.budgets.scopes.${budget.scope}`,
														)}
													</Badge>
												</TableCell>
												<TableCell className="font-mono text-xs text-foreground">
													{budget.target}
												</TableCell>
												<TableCell className="text-right font-mono text-xs tabular-nums">
													<span
														className={
															budget.exceeded
																? 'text-destructive'
																: 'text-foreground'
														}
													>
														${budget.spent_usd.toFixed(2)}
													</span>
													<span className="text-muted-foreground">
														{' / $'}
														{budget.monthly_usd.toFixed(2)}
													</span>
													{budget.exceeded ? (
														<Badge
															variant="destructive"
															className="ml-2"
														>
															{t('settingsPage.budgets.exceeded')}
														</Badge>
													) : null}
												</TableCell>
												<TableCell className="text-right">
													<div className="flex items-center justify-end gap-x-1">
														<Button
															variant="ghost"
															size="icon-sm"
															className="text-text-tertiary hover:text-foreground"
															tooltip={t('settingsPage.budgets.edit')}
															onClick={() => openEditBudget(budget)}
														>
															<Pen />
														</Button>
														<Button
															variant="ghost"
															size="icon-sm"
															className="text-text-tertiary hover:bg-destructive/8 hover:text-destructive"
															tooltip={t(
																'settingsPage.budgets.delete',
															)}
															onClick={() => setDeleteTarget(budget)}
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
					</TabsContent>

					{/* 限流 */}
					<TabsContent value="rateLimit" className="space-y-4">
						<p className="text-xs text-muted-foreground">
							{t('settingsPage.rateLimit.description')}
						</p>

						{rateLimitError ? (
							<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
								{t('settingsPage.loadError', { message: rateLimitError })}
							</div>
						) : null}

						<div className="grid max-w-xl gap-4 sm:grid-cols-2">
							<div className="flex flex-col gap-y-2">
								<Label htmlFor="rate-limit-per-minute">
									{t('settingsPage.rateLimit.perMinute')}
								</Label>
								<Input
									id="rate-limit-per-minute"
									type="number"
									min="0"
									step="1"
									value={perMinuteDraft}
									onChange={(event) => {
										setPerMinuteDraft(event.target.value);
										setRateLimitSaved(false);
									}}
									disabled={rateLimitLoading}
									className="font-mono text-xs tabular-nums"
								/>
								<span className="text-xs text-muted-foreground">
									{t('settingsPage.rateLimit.perMinuteHint')}
								</span>
							</div>
							<div className="flex flex-col gap-y-2">
								<Label htmlFor="rate-limit-concurrency">
									{t('settingsPage.rateLimit.maxConcurrency')}
								</Label>
								<Input
									id="rate-limit-concurrency"
									type="number"
									min="1"
									step="1"
									value={concurrencyDraft}
									onChange={(event) => {
										setConcurrencyDraft(event.target.value);
										setRateLimitSaved(false);
									}}
									disabled={rateLimitLoading}
									className="font-mono text-xs tabular-nums"
								/>
								<span className="text-xs text-muted-foreground">
									{t('settingsPage.rateLimit.maxConcurrencyHint')}
								</span>
							</div>
						</div>

						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								disabled={savingRateLimit || rateLimitLoading}
								onClick={() => void handleSaveRateLimit()}
							>
								{savingRateLimit ? <Spinner /> : <Save />}
								{savingRateLimit
									? t('settingsPage.rateLimit.saving')
									: t('settingsPage.rateLimit.save')}
							</Button>
							{rateLimitSaved ? (
								<span className="text-xs text-emerald-600 dark:text-emerald-400">
									{t('settingsPage.rateLimit.saved')}
								</span>
							) : null}
						</div>
					</TabsContent>

					{/* 登录与鉴权 */}
					<TabsContent value="auth" className="space-y-4">
						<AuthSection />
					</TabsContent>

					{/* 长期记忆 */}
					<TabsContent value="memory" className="space-y-4">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-xs text-muted-foreground">
								{t('settingsPage.memory.description')}
							</p>
							<div className="flex items-center gap-2">
								<span className="text-xs tabular-nums text-muted-foreground">
									{t('settingsPage.memory.counter', {
										count: memories.length,
										limit: memoryLimit,
									})}
								</span>
								<Select
									value={memoryAgent || '__all__'}
									onValueChange={(value) => {
										setEditingMemoryId(null);
										setMemoryAgent(value === '__all__' ? '' : value);
									}}
								>
									<SelectTrigger className="w-44">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="__all__">
											{t('settingsPage.memory.allAgents')}
										</SelectItem>
										{agents.map((agent) => (
											<SelectItem key={agent.id} value={agent.id}>
												{agent.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</div>

						{memoryError ? (
							<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
								{t('settingsPage.loadError', { message: memoryError })}
							</div>
						) : null}

						<div className="flex gap-2">
							<Input
								value={memoryDraft}
								onChange={(e) => setMemoryDraft(e.target.value)}
								placeholder={t('settingsPage.memory.placeholder')}
								onKeyDown={(e) => {
									if (e.key === 'Enter') void handleAddMemory();
								}}
							/>
							<Button disabled={savingMemory} onClick={() => void handleAddMemory()}>
								<Plus />
								{t('settingsPage.memory.add')}
							</Button>
						</div>

						{memories.length === 0 ? (
							<p className="text-xs text-muted-foreground">
								{t('settingsPage.memory.empty')}
							</p>
						) : (
							<div className="flex flex-col gap-2">
								{memories.map((memory) =>
									editingMemoryId === memory.id ? (
										<div
											key={memory.id}
											className="flex items-center gap-2 rounded-md border px-3 py-2"
										>
											<Input
												value={editingMemoryContent}
												onChange={(e) =>
													setEditingMemoryContent(e.target.value)
												}
												className="h-7"
												onKeyDown={(e) => {
													if (e.key === 'Enter')
														void handleUpdateMemory();
													if (e.key === 'Escape')
														setEditingMemoryId(null);
												}}
											/>
											<Button
												variant="ghost"
												size="icon-sm"
												tooltip={t('settingsPage.memory.save')}
												disabled={savingMemoryEdit}
												onClick={() => void handleUpdateMemory()}
											>
												{savingMemoryEdit ? <Spinner /> : <Save />}
											</Button>
											<Button
												variant="ghost"
												size="icon-sm"
												tooltip={t('settingsPage.memory.cancel')}
												disabled={savingMemoryEdit}
												onClick={() => setEditingMemoryId(null)}
											>
												<X />
											</Button>
										</div>
									) : (
										<div
											key={memory.id}
											className="flex items-center gap-2 rounded-md border px-3 py-2"
										>
											<span className="min-w-0 flex-1 text-sm">
												{memory.content}
											</span>
											{memory.agent_id ? (
												<Badge variant="secondary">
													{t('settingsPage.memory.agentOnly')}
												</Badge>
											) : null}
											<Button
												variant="ghost"
												size="icon"
												tooltip={t('settingsPage.memory.edit')}
												onClick={() => {
													setEditingMemoryId(memory.id);
													setEditingMemoryContent(memory.content);
												}}
											>
												<Pen />
											</Button>
											<Button
												variant="ghost"
												size="icon"
												onClick={() =>
													void handleDeleteMemory(memory.id)
												}
											>
												<Trash2 />
											</Button>
										</div>
									),
								)}
							</div>
						)}
					</TabsContent>

					{/* 关于 */}
					<TabsContent value="about" className="space-y-4">
						<div className="max-w-2xl divide-y overflow-hidden rounded-lg border">
							<InfoRow label={t('settingsPage.about.backendUrl')}>
								<code className="font-mono text-xs break-all">{backendUrl}</code>
							</InfoRow>
							<InfoRow label={t('settingsPage.about.platformPrefix')}>
								<code className="font-mono text-xs">/platform</code>
							</InfoRow>
							<InfoRow label={t('settingsPage.about.currentUser')}>
								{me ? (
									<span className="flex flex-wrap items-center gap-x-2">
										<span>{me.name || me.user_id}</span>
										{me.name ? (
											<code className="font-mono text-xs text-muted-foreground">
												{me.user_id}
											</code>
										) : null}
									</span>
								) : meError ? (
									<span className="text-xs text-destructive">{meError}</span>
								) : (
									<span className="text-xs text-muted-foreground">
										{t('settingsPage.loading')}
									</span>
								)}
							</InfoRow>
							<InfoRow label={t('settingsPage.about.currentRole')}>
								{me ? (
									<Badge
										variant={
											me.role === 'owner'
												? 'default'
												: me.role === 'admin'
													? 'secondary'
													: 'outline'
										}
									>
										{t(`settingsPage.roles.${me.role}`)}
									</Badge>
								) : (
									<span className="text-xs text-muted-foreground">
										{t('settingsPage.about.unknown')}
									</span>
								)}
							</InfoRow>
						</div>
						<p className="text-xs text-muted-foreground">{t('settingsPage.about.note')}</p>
					</TabsContent>
				</Tabs>
			</div>

			{/* 新增 / 修改预算 */}
			<Dialog open={budgetDialogOpen} onOpenChange={setBudgetDialogOpen}>
				<DialogContent>
					<form
						className="flex flex-col gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							void handleSaveBudget();
						}}
					>
						<DialogHeader>
							<DialogTitle>
								{editingBudget
									? t('settingsPage.budgets.dialogEditTitle')
									: t('settingsPage.budgets.dialogAddTitle')}
							</DialogTitle>
							<DialogDescription>
								{t('settingsPage.budgets.dialogDescription')}
							</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col gap-y-2">
							<Label>{t('settingsPage.budgets.scopeLabel')}</Label>
							<Select
								value={budgetScope}
								onValueChange={(value) => {
									const scope = value as Budget['scope'];
									setBudgetScope(scope);
									if (scope === 'global') setBudgetTarget('*');
								}}
							>
								<SelectTrigger className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{BUDGET_SCOPES.map((scope) => (
										<SelectItem key={scope} value={scope}>
											{t(`settingsPage.budgets.scopes.${scope}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="flex flex-col gap-y-2">
							<Label htmlFor="budget-target">
								{t('settingsPage.budgets.targetLabel')}
							</Label>
							<Input
								id="budget-target"
								value={budgetTarget}
								onChange={(event) => setBudgetTarget(event.target.value)}
								placeholder={
									budgetScope === 'global'
										? t('settingsPage.budgets.targetPlaceholderGlobal')
										: t('settingsPage.budgets.targetPlaceholder')
								}
								disabled={budgetScope === 'global'}
								className="font-mono text-xs"
							/>
						</div>
						<div className="flex flex-col gap-y-2">
							<Label htmlFor="budget-monthly">
								{t('settingsPage.budgets.monthlyLabel')}
							</Label>
							<Input
								id="budget-monthly"
								type="number"
								min="0"
								step="0.01"
								value={budgetMonthly}
								onChange={(event) => setBudgetMonthly(event.target.value)}
								className="font-mono text-xs tabular-nums"
							/>
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setBudgetDialogOpen(false)}
							>
								{t('settingsPage.budgets.cancel')}
							</Button>
							<Button type="submit" disabled={savingBudget}>
								{savingBudget ? <Spinner /> : null}
								{savingBudget
									? t('settingsPage.budgets.saving')
									: t('settingsPage.budgets.save')}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* 删除预算确认 */}
			<Dialog
				open={deleteTarget !== null}
				onOpenChange={(open) => !open && setDeleteTarget(null)}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('settingsPage.budgets.deleteTitle')}</DialogTitle>
						<DialogDescription>
							{t('settingsPage.budgets.deleteDescription')}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setDeleteTarget(null)}
							disabled={deletingBudget}
						>
							{t('settingsPage.budgets.cancel')}
						</Button>
						<Button
							variant="destructive"
							onClick={() => void handleDeleteBudget()}
							disabled={deletingBudget}
						>
							{deletingBudget ? <Spinner /> : null}
							{t('settingsPage.budgets.delete')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
