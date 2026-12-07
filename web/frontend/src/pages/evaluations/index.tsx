import { UserMsg } from '@agentscope-ai/agentscope/message';
import { FlaskConical, Plus, RefreshCw, Square, Play, Sparkles, Trash2, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ContentBlock } from '@/api';
import { chatApi, platformApi, sessionApi } from '@/api';
import type { EvalCase, EvalDataset, EvalResult, EvalRun, Grader } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card';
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
import { Progress } from '@/components/ui/progress';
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
import { Textarea } from '@/components/ui/textarea';
import { useAgents } from '@/hooks/useAgents';
import { useAvailableModels } from '@/hooks/useAvailableModels';
import { useTranslation } from '@/i18n/useI18n';
import { cn } from '@/lib/utils';

/** How often the page asks a session for its latest messages. */
const POLL_INTERVAL_MS = 1000;

/** One case must finish within this window before it is treated as failed. */
const CASE_TIMEOUT_MS = 90_000;

/** A result row rendered while a run is still in progress. */
interface LiveRow {
	key: string;
	input: string;
	expected: string;
	output: string;
	passed: boolean;
	detail: string;
}

type GradeReason =
	| 'exactMatch'
	| 'exactMismatch'
	| 'containsMatch'
	| 'containsMissing'
	| 'regexMatch'
	| 'regexMismatch'
	| 'invalidRegex';

interface GradeOutcome {
	passed: boolean;
	reason: GradeReason;
	message?: string;
}

/** Scores one reply against the case's expected output. */
function applyGrader(grader: Grader, output: string, expected: string): GradeOutcome {
	switch (grader) {
		case 'exact': {
			const passed = output.trim() === expected.trim();
			return { passed, reason: passed ? 'exactMatch' : 'exactMismatch' };
		}
		case 'contains': {
			const passed = expected.trim() === '' || output.includes(expected);
			return { passed, reason: passed ? 'containsMatch' : 'containsMissing' };
		}
		case 'regex': {
			try {
				const passed = new RegExp(expected).test(output);
				return { passed, reason: passed ? 'regexMatch' : 'regexMismatch' };
			} catch (e) {
				return { passed: false, reason: 'invalidRegex', message: (e as Error).message };
			}
		}
	}
	return { passed: false, reason: 'exactMismatch' };
}

/** Pulls the plain text out of an assistant reply. */
function assistantText(content: ContentBlock[]): string {
	const texts: string[] = [];
	for (const block of content) {
		if (block.type === 'text') texts.push(block.text);
	}
	return texts.join('\n');
}

function formatTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export default function EvaluationsPage() {
	const { t } = useTranslation();
	const { agents, loading: agentsLoading } = useAgents();
	const { groups: modelGroups } = useAvailableModels();

	const [datasets, setDatasets] = useState<EvalDataset[]>([]);
	const [datasetsLoading, setDatasetsLoading] = useState(false);
	const [datasetsError, setDatasetsError] = useState<string | null>(null);
	const [selectedDatasetId, setSelectedDatasetId] = useState<string | null>(null);

	const [cases, setCases] = useState<EvalCase[]>([]);
	const [casesLoading, setCasesLoading] = useState(false);
	const [casesError, setCasesError] = useState<string | null>(null);

	const [runs, setRuns] = useState<EvalRun[]>([]);
	const [runsLoading, setRunsLoading] = useState(false);
	const [runsError, setRunsError] = useState<string | null>(null);
	const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
	const [runResults, setRunResults] = useState<EvalResult[]>([]);
	const [resultsLoading, setResultsLoading] = useState(false);

	const [datasetDialogOpen, setDatasetDialogOpen] = useState(false);
	const [datasetName, setDatasetName] = useState('');
	const [datasetDescription, setDatasetDescription] = useState('');
	const [datasetSaving, setDatasetSaving] = useState(false);
	const [datasetFormError, setDatasetFormError] = useState<string | null>(null);

	const [caseInput, setCaseInput] = useState('');
	const [caseExpected, setCaseExpected] = useState('');
	const [caseGrader, setCaseGrader] = useState<Grader>('contains');
	const [caseSaving, setCaseSaving] = useState(false);

	const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
	const [running, setRunning] = useState(false);
	const [autoRunning, setAutoRunning] = useState(false);
	const [runError, setRunError] = useState<string | null>(null);
	const [progress, setProgress] = useState({ done: 0, total: 0 });
	const [liveRows, setLiveRows] = useState<LiveRow[]>([]);

	const abortRef = useRef(false);
	const currentSessionRef = useRef<string | null>(null);
	const autoPollRef = useRef<number | null>(null);

	const selectedDataset = datasets.find((item) => item.id === selectedDatasetId) ?? null;

	const loadDatasets = useCallback(async () => {
		setDatasetsLoading(true);
		setDatasetsError(null);
		try {
			const res = await platformApi.evaluations.datasets();
			setDatasets(res.datasets);
			setSelectedDatasetId((current) => current ?? res.datasets[0]?.id ?? null);
		} catch (e) {
			setDatasetsError((e as Error).message);
		} finally {
			setDatasetsLoading(false);
		}
	}, []);

	const loadCases = useCallback(async (datasetId: string) => {
		setCasesLoading(true);
		setCasesError(null);
		try {
			const res = await platformApi.evaluations.cases(datasetId);
			setCases(res.cases);
		} catch (e) {
			setCases([]);
			setCasesError((e as Error).message);
		} finally {
			setCasesLoading(false);
		}
	}, []);

	const loadRuns = useCallback(async (datasetId: string) => {
		setRunsLoading(true);
		setRunsError(null);
		try {
			const res = await platformApi.evaluations.runs(datasetId);
			setRuns(res.runs);
		} catch (e) {
			setRuns([]);
			setRunsError((e as Error).message);
		} finally {
			setRunsLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadDatasets();
	}, [loadDatasets]);

	useEffect(() => {
		setSelectedRunId(null);
		setRunResults([]);
		setLiveRows([]);
		setProgress({ done: 0, total: 0 });
		setRunError(null);
		if (selectedDatasetId) {
			void loadCases(selectedDatasetId);
			void loadRuns(selectedDatasetId);
		} else {
			setCases([]);
			setRuns([]);
		}
	}, [selectedDatasetId, loadCases, loadRuns]);

	// Pick a default agent once the list arrives.
	useEffect(() => {
		if (selectedAgentId && agents.some((agent) => agent.id === selectedAgentId)) return;
		setSelectedAgentId(agents[0]?.id ?? null);
	}, [agents, selectedAgentId]);

	useEffect(() => {
		return () => {
			if (autoPollRef.current) window.clearInterval(autoPollRef.current);
		};
	}, []);

	/** Waits for the assistant reply to finish, then returns its text. */
	const waitForReply = useCallback(async (sessionId: string, agentId: string) => {
		const startedAt = Date.now();
		while (Date.now() - startedAt < CASE_TIMEOUT_MS) {
			if (abortRef.current) throw new Error(t('evaluationsPage.aborted'));
			const res = await sessionApi.messages(sessionId, agentId, { limit: 50 });
			for (let i = res.messages.length - 1; i >= 0; i -= 1) {
				const message = res.messages[i];
				if (message.role !== 'assistant') continue;
				if (!message.finished_at) break;
				return assistantText(message.content);
			}
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
		}
		throw new Error(t('evaluationsPage.timeout'));
	}, [t]);

	const handleCreateDataset = async () => {
		if (!datasetName.trim()) {
			setDatasetFormError(t('evaluationsPage.required'));
			return;
		}
		setDatasetSaving(true);
		setDatasetFormError(null);
		try {
			const res = await platformApi.evaluations.createDataset({
				name: datasetName.trim(),
				description: datasetDescription.trim(),
			});
			setDatasetDialogOpen(false);
			setDatasetName('');
			setDatasetDescription('');
			setSelectedDatasetId(res.id);
			await loadDatasets();
		} catch (e) {
			setDatasetFormError((e as Error).message);
		} finally {
			setDatasetSaving(false);
		}
	};

	const handleDeleteDataset = async (dataset: EvalDataset) => {
		if (!window.confirm(t('evaluationsPage.deleteDatasetConfirm', { name: dataset.name })))
			return;
		try {
			await platformApi.evaluations.removeDataset(dataset.id);
			if (selectedDatasetId === dataset.id) setSelectedDatasetId(null);
			await loadDatasets();
		} catch (e) {
			setDatasetsError((e as Error).message);
		}
	};

	const handleCreateCase = async () => {
		if (!selectedDatasetId || !caseInput.trim()) return;
		setCaseSaving(true);
		try {
			await platformApi.evaluations.createCase(selectedDatasetId, {
				input: caseInput.trim(),
				expected: caseExpected.trim(),
				grader: caseGrader,
			});
			setCaseInput('');
			setCaseExpected('');
			await loadCases(selectedDatasetId);
			await loadDatasets();
		} catch (e) {
			setCasesError((e as Error).message);
		} finally {
			setCaseSaving(false);
		}
	};

	const handleDeleteCase = async (item: EvalCase) => {
		if (!window.confirm(t('evaluationsPage.deleteCaseConfirm'))) return;
		try {
			await platformApi.evaluations.removeCase(item.id);
			if (selectedDatasetId) await loadCases(selectedDatasetId);
			await loadDatasets();
		} catch (e) {
			setCasesError((e as Error).message);
		}
	};

	const handleOpenRun = async (run: EvalRun) => {
		setSelectedRunId(run.id);
		setResultsLoading(true);
		try {
			const res = await platformApi.evaluations.results(run.id);
			setRunResults(res.results);
		} catch {
			setRunResults([]);
		} finally {
			setResultsLoading(false);
		}
	};

	const handleAbort = () => {
		abortRef.current = true;
		const sessionId = currentSessionRef.current;
		if (sessionId && selectedAgentId) {
			void sessionApi.interrupt(sessionId, selectedAgentId).catch(() => undefined);
		}
	};

	const handleStartRun = async () => {
		if (!selectedDatasetId || !selectedAgent) {
			setRunError(t('evaluationsPage.selectAgentHint'));
			return;
		}
		if (cases.length === 0) {
			setRunError(t('evaluationsPage.noCasesHint'));
			return;
		}

		abortRef.current = false;
		setRunning(true);
		setRunError(null);
		setLiveRows([]);
		setProgress({ done: 0, total: cases.length });

		const agent = selectedAgent;
		try {
			// Sessions need a model config, otherwise the backend rejects
			// every chat call. Inherit the agent's latest one, or fall back
			// to the first available model like the chat page does.
			const { sessions } = await sessionApi.list(agent.id);
			let modelConfig =
				sessions
					.map((view) => view.session.config.chat_model_config)
					.find((config) => config != null) ?? null;
			if (!modelConfig) {
				const firstType = Object.keys(modelGroups)[0];
				const firstItem = firstType ? modelGroups[firstType]?.[0] : undefined;
				const firstModel = firstItem?.models[0];
				if (!firstType || !firstItem || !firstModel) {
					setRunError(t('evaluationsPage.noModel'));
					return;
				}
				modelConfig = {
					type: firstType,
					credential_id: firstItem.credential.id,
					model: firstModel.name,
					model_class: firstModel.model_class,
					parameters: {},
				};
			}
			const created = await platformApi.evaluations.createRun({
				dataset_id: selectedDatasetId,
				agent_id: agent.id,
				agent_name: agent.data.name,
			});
			const runId = created.id;

			for (const [index, item] of cases.entries()) {
				if (abortRef.current) break;
				let output = '';
				let passed = false;
				let detail = '';

				try {
					const session = await sessionApi.create({
						agent_id: agent.id,
						chat_model_config: modelConfig,
					});
					currentSessionRef.current = session.session_id;
					await chatApi.trigger({
						agent_id: agent.id,
						session_id: session.session_id,
						input: UserMsg({
							name: 'user',
							content: item.input,
						}),
					});
					output = await waitForReply(session.session_id, agent.id);
					const outcome = applyGrader(item.grader, output, item.expected);
					passed = outcome.passed;
					detail = t(`evaluationsPage.graderDetail.${outcome.reason}`, {
						message: outcome.message,
					});
				} catch (e) {
					if (abortRef.current) break;
					passed = false;
					detail = (e as Error).message;
				}

				if (abortRef.current) break;

				try {
					await platformApi.evaluations.addResult(runId, {
						case_id: item.id,
						input: item.input,
						expected: item.expected,
						output,
						passed,
						score: passed ? 1 : 0,
						detail,
					});
				} catch (e) {
					setRunError((e as Error).message);
				}

				setLiveRows((rows) => [
					...rows,
					{
						key: `${item.id}-${index}`,
						input: item.input,
						expected: item.expected,
						output,
						passed,
						detail,
					},
				]);
				setProgress((current) => ({ ...current, done: current.done + 1 }));
			}

			await platformApi.evaluations.finishRun(runId, {
				status: abortRef.current ? 'cancelled' : 'completed',
			});
			await loadRuns(selectedDatasetId);
		} catch (e) {
			setRunError((e as Error).message);
		} finally {
			currentSessionRef.current = null;
			setRunning(false);
		}
	};

	const stopAutoPoll = () => {
		if (autoPollRef.current) {
			window.clearInterval(autoPollRef.current);
			autoPollRef.current = null;
		}
	};

	/** Backend-driven run: no browser tab needs to stay on the cases. */
	const handleAutoRun = async () => {
		if (!selectedDatasetId || !selectedAgent) {
			setRunError(t('evaluationsPage.selectAgentHint'));
			return;
		}
		if (cases.length === 0) {
			setRunError(t('evaluationsPage.noCasesHint'));
			return;
		}
		stopAutoPoll();
		setRunError(null);
		setAutoRunning(true);
		setLiveRows([]);
		setRunResults([]);
		setProgress({ done: 0, total: cases.length });
		try {
			const created = await platformApi.evaluations.createRun({
				dataset_id: selectedDatasetId,
				agent_id: selectedAgent.id,
				agent_name: selectedAgent.data.name,
			});
			const runId = created.id;
			setSelectedRunId(runId);
			await platformApi.evaluations.executeRun(runId);
			autoPollRef.current = window.setInterval(async () => {
				try {
					const res = await platformApi.evaluations.results(runId);
					setRunResults(res.results);
					setLiveRows(
						res.results.map((item) => ({
							key: item.id,
							input: item.input,
							expected: item.expected,
							output: item.output,
							passed: item.passed === 1,
							detail: item.detail,
						})),
					);
					setProgress({ done: res.results.length, total: cases.length });
					const runsRes = await platformApi.evaluations.runs(selectedDatasetId);
					setRuns(runsRes.runs);
					const current = runsRes.runs.find((item) => item.id === runId);
					if (
						!current ||
						current.status === 'completed' ||
						current.status === 'failed' ||
						current.status === 'cancelled'
					) {
						stopAutoPoll();
						setAutoRunning(false);
					}
				} catch {
					// 轮询偶发失败不打断，下一轮继续。
				}
			}, 2000);
		} catch (e) {
			setRunError((e as Error).message);
			setAutoRunning(false);
		}
	};

	const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) ?? null;
	const progressValue = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

	const runStatusVariant = (status: EvalRun['status']) => {
		if (status === 'completed') return 'default' as const;
		if (status === 'running') return 'secondary' as const;
		return 'destructive' as const;
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<div className="flex items-center gap-2">
					<FlaskConical className="size-5 text-brand" />
					<div>
						<h1 className="text-lg font-medium tracking-[-0.015em]">
							{t('evaluationsPage.title')}
						</h1>
						<p className="text-xs text-muted-foreground">
							{t('evaluationsPage.subtitle')}
						</p>
					</div>
				</div>
				<div className="flex items-center gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={datasetsLoading}
						onClick={() => void loadDatasets()}
					>
						<RefreshCw className={datasetsLoading ? 'animate-spin' : undefined} />
						{t('evaluationsPage.refresh')}
					</Button>
					<Button size="sm" onClick={() => setDatasetDialogOpen(true)}>
						<Plus />
						{t('evaluationsPage.newDataset')}
					</Button>
				</div>
			</div>

			<div className="flex-1 overflow-auto p-4">
				<div className="flex flex-col gap-4 xl:flex-row">
					<aside className="w-full shrink-0 xl:w-72">
						<Card className="gap-0 py-0">
							<CardHeader className="border-b px-3 py-2.5">
								<CardTitle className="text-sm">
									{t('evaluationsPage.datasets')}
								</CardTitle>
								<CardDescription className="text-xs">
									{t('evaluationsPage.datasetCount', {
										count: datasets.length,
									})}
								</CardDescription>
							</CardHeader>
							<CardContent className="p-2">
								{datasetsLoading ? (
									<div className="flex justify-center py-8">
										<Spinner />
									</div>
								) : datasetsError ? (
									<div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
										<TriangleAlert className="size-4 shrink-0" />
										<span>{datasetsError}</span>
									</div>
								) : datasets.length === 0 ? (
									<Empty className="border-none py-6">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<FlaskConical />
											</EmptyMedia>
											<EmptyTitle>
												{t('evaluationsPage.noDatasets')}
											</EmptyTitle>
											<EmptyDescription>
												{t('evaluationsPage.noDatasetsDescription')}
											</EmptyDescription>
										</EmptyHeader>
									</Empty>
								) : (
									<div className="flex flex-col gap-0.5">
										{datasets.map((dataset) => (
											<div
												key={dataset.id}
												className={cn(
													'group flex items-start gap-1 rounded-md px-1 hover:bg-muted',
													dataset.id === selectedDatasetId && 'bg-muted',
												)}
											>
												<button
													type="button"
													className="min-w-0 flex-1 px-1 py-2 text-left"
													onClick={() => setSelectedDatasetId(dataset.id)}
												>
													<div className="truncate text-sm font-medium">
														{dataset.name}
													</div>
													<div className="truncate text-xs text-muted-foreground">
														{dataset.description || '—'}
													</div>
													<div className="mt-1 text-[10px] text-muted-foreground">
														{t('evaluationsPage.caseCount', {
															count: dataset.case_count ?? 0,
														})}
													</div>
												</button>
												<Button
													variant="ghost"
													size="icon-xs"
													className="mt-1 text-muted-foreground opacity-0 group-hover:opacity-100"
													onClick={() => void handleDeleteDataset(dataset)}
													title={t('evaluationsPage.delete')}
												>
													<Trash2 />
												</Button>
											</div>
										))}
									</div>
								)}
							</CardContent>
						</Card>
					</aside>

					<main className="flex min-w-0 flex-1 flex-col gap-4">
						{!selectedDataset ? (
							<Card>
								<CardContent className="flex min-h-60 items-center justify-center">
									<Empty className="border-none">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<FlaskConical />
											</EmptyMedia>
											<EmptyTitle>
												{t('evaluationsPage.selectDataset')}
											</EmptyTitle>
											<EmptyDescription>
												{t('evaluationsPage.selectDatasetDescription')}
											</EmptyDescription>
										</EmptyHeader>
									</Empty>
								</CardContent>
							</Card>
						) : (
							<>
								<Card className="gap-0 py-0">
									<CardHeader className="border-b px-4 py-3">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div>
												<CardTitle className="text-sm">
													{selectedDataset.name}
												</CardTitle>
												<CardDescription className="text-xs">
													{t('evaluationsPage.casesOf', {
														count: cases.length,
													})}
												</CardDescription>
											</div>
										</div>
									</CardHeader>
									<CardContent className="p-0">
										{casesLoading ? (
											<div className="flex justify-center py-8">
												<Spinner />
											</div>
										) : casesError ? (
											<div className="m-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
												<TriangleAlert className="size-4 shrink-0" />
												<span>{casesError}</span>
											</div>
										) : cases.length === 0 ? (
											<div className="py-8 text-center text-xs text-muted-foreground">
												{t('evaluationsPage.noCases')}
											</div>
										) : (
											<Table>
												<TableHeader>
													<TableRow>
														<TableHead className="pl-4">
															{t('evaluationsPage.input')}
														</TableHead>
														<TableHead>
															{t('evaluationsPage.expected')}
														</TableHead>
														<TableHead className="w-28">
															{t('evaluationsPage.grader')}
														</TableHead>
														<TableHead className="w-16 text-right pr-4">
															{t('evaluationsPage.actions')}
														</TableHead>
													</TableRow>
												</TableHeader>
												<TableBody>
													{cases.map((item) => (
														<TableRow key={item.id}>
															<TableCell
																className="max-w-72 truncate pl-4"
																title={item.input}
															>
																{item.input}
															</TableCell>
															<TableCell
																className="max-w-72 truncate text-muted-foreground"
																title={item.expected}
															>
																{item.expected || '—'}
															</TableCell>
															<TableCell>
																<Badge variant="outline">
																	{t(
																		`evaluationsPage.graderOption.${item.grader}`,
																	)}
																</Badge>
															</TableCell>
															<TableCell className="pr-4 text-right">
																<Button
																	variant="ghost"
																	size="icon-xs"
																	className="text-muted-foreground"
																	onClick={() =>
																		void handleDeleteCase(item)
																	}
																	title={t(
																		'evaluationsPage.delete',
																	)}
																>
																	<Trash2 />
																</Button>
															</TableCell>
														</TableRow>
													))}
												</TableBody>
											</Table>
										)}

										<div className="grid gap-2 border-t bg-muted/30 p-3 md:grid-cols-[1fr_1fr_auto_auto] md:items-end">
											<div className="flex flex-col gap-1">
												<Label htmlFor="case-input" className="text-xs">
													{t('evaluationsPage.input')}
												</Label>
												<Textarea
													id="case-input"
													value={caseInput}
													onChange={(e) => setCaseInput(e.target.value)}
													placeholder={t(
														'evaluationsPage.caseInputPlaceholder',
													)}
													className="min-h-9"
												/>
											</div>
											<div className="flex flex-col gap-1">
												<Label htmlFor="case-expected" className="text-xs">
													{t('evaluationsPage.expected')}
												</Label>
												<Textarea
													id="case-expected"
													value={caseExpected}
													onChange={(e) =>
														setCaseExpected(e.target.value)
													}
													placeholder={t(
														'evaluationsPage.caseExpectedPlaceholder',
													)}
													className="min-h-9"
												/>
											</div>
											<div className="flex flex-col gap-1">
												<span className="text-xs font-medium">
													{t('evaluationsPage.grader')}
												</span>
												<Select
													value={caseGrader}
													onValueChange={(value) =>
														setCaseGrader(value as Grader)
													}
												>
													<SelectTrigger size="sm" className="w-32">
														<SelectValue />
													</SelectTrigger>
													<SelectContent>
														<SelectItem value="contains">
															{t(
																'evaluationsPage.graderOption.contains',
															)}
														</SelectItem>
														<SelectItem value="exact">
															{t(
																'evaluationsPage.graderOption.exact',
															)}
														</SelectItem>
														<SelectItem value="regex">
															{t(
																'evaluationsPage.graderOption.regex',
															)}
														</SelectItem>
													</SelectContent>
												</Select>
											</div>
											<Button
												size="sm"
												disabled={caseSaving || !caseInput.trim()}
												onClick={() => void handleCreateCase()}
											>
												<Plus />
												{t('evaluationsPage.addCase')}
											</Button>
										</div>
									</CardContent>
								</Card>

								<Card className="gap-0 py-0">
									<CardHeader className="border-b px-4 py-3">
										<CardTitle className="text-sm">
											{t('evaluationsPage.runTitle')}
										</CardTitle>
										<CardDescription className="text-xs">
											{t('evaluationsPage.runDescription')}
										</CardDescription>
									</CardHeader>
									<CardContent className="flex flex-col gap-3 p-4">
										<div className="flex flex-wrap items-center gap-2">
											<Select
												value={selectedAgentId ?? ''}
												onValueChange={setSelectedAgentId}
												disabled={agentsLoading || running}
											>
												<SelectTrigger size="sm" className="w-56">
													<SelectValue
														placeholder={t(
															'evaluationsPage.selectAgent',
														)}
													/>
												</SelectTrigger>
												<SelectContent>
													{agents.map((agent) => (
														<SelectItem
															key={agent.id}
															value={agent.id}
														>
															{agent.data.name}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<Button
												size="sm"
												disabled={
													running ||
													autoRunning ||
													!selectedAgentId ||
													cases.length === 0
												}
												onClick={() => void handleStartRun()}
											>
												<Play />
												{t('evaluationsPage.start')}
											</Button>
											<Button
												variant="outline"
												size="sm"
												disabled={
													running ||
													autoRunning ||
													!selectedAgentId ||
													cases.length === 0
												}
												onClick={() => void handleAutoRun()}
												title={t('evaluationsPage.autoRunHint')}
											>
												<Sparkles />
												{t('evaluationsPage.autoRun')}
											</Button>
											{autoRunning ? (
												<Button
													variant="outline"
													size="sm"
													onClick={() => {
														stopAutoPoll();
														setAutoRunning(false);
														if (selectedRunId) {
															void platformApi.evaluations.finishRun(
																selectedRunId,
																{ status: 'cancelled' },
															);
														}
													}}
												>
													<Square />
													{t('evaluationsPage.stopAuto')}
												</Button>
											) : null}
											{running ? (
												<Button
													variant="destructive"
													size="sm"
													onClick={handleAbort}
												>
													<Square />
													{t('evaluationsPage.abort')}
												</Button>
											) : null}
											<span className="ml-auto text-xs tabular-nums text-muted-foreground">
												{t('evaluationsPage.progress', {
													done: progress.done,
													total: progress.total,
												})}
											</span>
										</div>

										<Progress value={progressValue} />

										{runError ? (
											<div className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
												<TriangleAlert className="size-4 shrink-0" />
												<span>{runError}</span>
											</div>
										) : null}

										{liveRows.length > 0 ? (
											<div className="overflow-hidden rounded-md border">
												<Table>
													<TableHeader>
														<TableRow>
															<TableHead>
																{t('evaluationsPage.input')}
															</TableHead>
															<TableHead>
																{t('evaluationsPage.output')}
															</TableHead>
															<TableHead className="w-20">
																{t('evaluationsPage.verdict')}
															</TableHead>
														</TableRow>
													</TableHeader>
													<TableBody>
														{liveRows.map((row) => (
															<TableRow key={row.key}>
																<TableCell
																	className="max-w-60 truncate"
																	title={row.input}
																>
																	{row.input}
																</TableCell>
																<TableCell
																	className="max-w-60 truncate"
																	title={row.output}
																>
																	{row.output || '—'}
																</TableCell>
																<TableCell>
																	<Badge
																		variant={
																			row.passed
																				? 'default'
																				: 'destructive'
																		}
																	>
																		{t(
																			row.passed
																				? 'evaluationsPage.passed'
																				: 'evaluationsPage.failed',
																		)}
																	</Badge>
																</TableCell>
															</TableRow>
														))}
													</TableBody>
												</Table>
											</div>
										) : null}
									</CardContent>
								</Card>

								<Card className="gap-0 py-0">
									<CardHeader className="border-b px-4 py-3">
										<div className="flex items-center justify-between gap-2">
											<div>
												<CardTitle className="text-sm">
													{t('evaluationsPage.historyTitle')}
												</CardTitle>
												<CardDescription className="text-xs">
													{t('evaluationsPage.historyDescription')}
												</CardDescription>
											</div>
											<Button
												variant="ghost"
												size="icon-sm"
												disabled={runsLoading}
												onClick={() => void loadRuns(selectedDataset.id)}
												title={t('evaluationsPage.refresh')}
											>
												<RefreshCw
													className={
														runsLoading ? 'animate-spin' : undefined
													}
												/>
											</Button>
										</div>
									</CardHeader>
									<CardContent className="p-0">
										{runsLoading ? (
											<div className="flex justify-center py-8">
												<Spinner />
											</div>
										) : runsError ? (
											<div className="m-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
												<TriangleAlert className="size-4 shrink-0" />
												<span>{runsError}</span>
											</div>
										) : runs.length === 0 ? (
											<div className="py-8 text-center text-xs text-muted-foreground">
												{t('evaluationsPage.historyEmpty')}
											</div>
										) : (
											<Table>
												<TableHeader>
													<TableRow>
														<TableHead className="pl-4">
															{t('evaluationsPage.historyTime')}
														</TableHead>
														<TableHead>
															{t('evaluationsPage.historyAgent')}
														</TableHead>
														<TableHead>
															{t('evaluationsPage.historyScore')}
														</TableHead>
														<TableHead className="pr-4">
															{t('evaluationsPage.historyStatus')}
														</TableHead>
													</TableRow>
												</TableHeader>
												<TableBody>
													{runs.map((run) => (
														<TableRow
															key={run.id}
															className={cn(
																'cursor-pointer',
																run.id === selectedRunId && 'bg-muted',
															)}
															onClick={() => void handleOpenRun(run)}
														>
															<TableCell className="pl-4 text-xs text-muted-foreground">
																{formatTime(run.started_at)}
															</TableCell>
															<TableCell>
																{run.agent_name || run.agent_id}
															</TableCell>
															<TableCell className="tabular-nums">
																{run.passed}/{run.total}
															</TableCell>
															<TableCell className="pr-4">
																<Badge
																	variant={runStatusVariant(run.status)}
																>
																	{t(
																		`evaluationsPage.status.${run.status}`,
																	)}
																</Badge>
															</TableCell>
														</TableRow>
													))}
												</TableBody>
											</Table>
										)}

										{selectedRunId ? (
											<div className="border-t">
												<div className="px-4 py-2 text-xs font-medium text-muted-foreground">
													{t('evaluationsPage.resultDetails')}
												</div>
												{resultsLoading ? (
													<div className="flex justify-center py-6">
														<Spinner />
													</div>
												) : runResults.length === 0 ? (
													<div className="pb-6 text-center text-xs text-muted-foreground">
														{t('evaluationsPage.noResults')}
													</div>
												) : (
													<Table>
														<TableHeader>
															<TableRow>
																<TableHead className="pl-4">
																	{t('evaluationsPage.input')}
																</TableHead>
																<TableHead>
																	{t('evaluationsPage.expected')}
																</TableHead>
																<TableHead>
																	{t('evaluationsPage.output')}
																</TableHead>
																<TableHead className="w-20">
																	{t('evaluationsPage.verdict')}
																</TableHead>
																<TableHead className="pr-4">
																	{t('evaluationsPage.detail')}
																</TableHead>
															</TableRow>
														</TableHeader>
														<TableBody>
															{runResults.map((result) => (
																<TableRow key={result.id}>
																	<TableCell
																		className="max-w-56 truncate pl-4"
																		title={result.input}
																	>
																		{result.input}
																	</TableCell>
																	<TableCell
																		className="max-w-56 truncate text-muted-foreground"
																		title={result.expected}
																	>
																		{result.expected || '—'}
																	</TableCell>
																	<TableCell
																		className="max-w-56 truncate"
																		title={result.output}
																	>
																		{result.output || '—'}
																	</TableCell>
																	<TableCell>
																		<Badge
																			variant={
																				result.passed
																					? 'default'
																					: 'destructive'
																			}
																		>
																			{t(
																				result.passed
																					? 'evaluationsPage.passed'
																					: 'evaluationsPage.failed',
																			)}
																		</Badge>
																	</TableCell>
																	<TableCell
																		className="max-w-56 truncate pr-4 text-xs text-muted-foreground"
																		title={result.detail}
																	>
																		{result.detail || '—'}
																	</TableCell>
																</TableRow>
															))}
														</TableBody>
													</Table>
												)}
											</div>
										) : null}
									</CardContent>
								</Card>
							</>
						)}
					</main>
				</div>
			</div>

			<Dialog open={datasetDialogOpen} onOpenChange={setDatasetDialogOpen}>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>{t('evaluationsPage.newDataset')}</DialogTitle>
						<DialogDescription>
							{t('evaluationsPage.newDatasetDescription')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="dataset-name">
								{t('evaluationsPage.datasetName')}
							</Label>
							<Input
								id="dataset-name"
								value={datasetName}
								onChange={(e) => setDatasetName(e.target.value)}
								placeholder={t('evaluationsPage.datasetNamePlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="dataset-description">
								{t('evaluationsPage.datasetDescription')}
							</Label>
							<Textarea
								id="dataset-description"
								value={datasetDescription}
								onChange={(e) => setDatasetDescription(e.target.value)}
								placeholder={t(
									'evaluationsPage.datasetDescriptionPlaceholder',
								)}
							/>
						</div>
						{datasetFormError ? (
							<p className="text-xs text-destructive">{datasetFormError}</p>
						) : null}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setDatasetDialogOpen(false)}>
							{t('evaluationsPage.cancel')}
						</Button>
						<Button disabled={datasetSaving} onClick={() => void handleCreateDataset()}>
							{datasetSaving ? <Spinner /> : <Plus />}
							{t('evaluationsPage.create')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
