import {
	Code2,
	FlaskConical,
	Pencil,
	Plus,
	RefreshCw,
	Trash2,
	TriangleAlert,
	Wrench,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { platformApi } from '@/api';
import type { ToolDef, ToolTestResult } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';

function formatTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/** Parses a JSON object, returning `null` when the text is not one. */
function parseJsonObject(text: string): Record<string, unknown> | null {
	if (!text.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function toHeaders(value: Record<string, unknown>): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		headers[key] = typeof item === 'string' ? item : JSON.stringify(item);
	}
	return headers;
}

export default function ToolsPage() {
	const { t } = useTranslation();

	const [tools, setTools] = useState<ToolDef[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [createOpen, setCreateOpen] = useState(false);
	const [editing, setEditing] = useState<ToolDef | null>(null);
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [method, setMethod] = useState<'GET' | 'POST'>('GET');
	const [url, setUrl] = useState('');
	const [headersText, setHeadersText] = useState('');
	const [schemaText, setSchemaText] = useState('');
	const [formError, setFormError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const [testTool, setTestTool] = useState<ToolDef | null>(null);
	const [argsText, setArgsText] = useState('{}');
	const [testError, setTestError] = useState<string | null>(null);
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<ToolTestResult | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await platformApi.tools.list();
			setTools(res.tools);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const resetForm = () => {
		setName('');
		setDescription('');
		setMethod('GET');
		setUrl('');
		setHeadersText('');
		setSchemaText('');
		setFormError(null);
	};

	const openCreate = () => {
		setEditing(null);
		resetForm();
		setCreateOpen(true);
	};

	const openEdit = (tool: ToolDef) => {
		setEditing(tool);
		setName(tool.name);
		setDescription(tool.description);
		setMethod(tool.method === 'POST' ? 'POST' : 'GET');
		setUrl(tool.url);
		setHeadersText(
			Object.keys(tool.headers ?? {}).length > 0
				? JSON.stringify(tool.headers, null, 2)
				: '',
		);
		setSchemaText(
			Object.keys(tool.input_schema ?? {}).length > 0
				? JSON.stringify(tool.input_schema, null, 2)
				: '',
		);
		setFormError(null);
		setCreateOpen(true);
	};

	const handleCreate = async () => {
		if (!name.trim() || !url.trim()) {
			setFormError(t('toolsPage.required'));
			return;
		}
		const headers = parseJsonObject(headersText);
		if (headers === null) {
			setFormError(t('toolsPage.invalidHeadersJson'));
			return;
		}
		const schema = parseJsonObject(schemaText);
		if (schema === null) {
			setFormError(t('toolsPage.invalidSchemaJson'));
			return;
		}

		setSaving(true);
		setFormError(null);
		try {
			const payload = {
				name: name.trim(),
				description: description.trim(),
				method,
				url: url.trim(),
				headers: toHeaders(headers),
				input_schema: schema,
			};
			if (editing) {
				await platformApi.tools.update(editing.id, payload);
			} else {
				await platformApi.tools.create(payload);
			}
			setCreateOpen(false);
			resetForm();
			setEditing(null);
			await load();
		} catch (e) {
			setFormError((e as Error).message);
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (tool: ToolDef) => {
		if (!window.confirm(t('toolsPage.deleteConfirm', { name: tool.name }))) return;
		try {
			await platformApi.tools.remove(tool.id);
			await load();
		} catch (e) {
			setError((e as Error).message);
		}
	};

	const openTest = (tool: ToolDef) => {
		setTestTool(tool);
		setArgsText('{}');
		setTestResult(null);
		setTestError(null);
	};

	const handleTest = async () => {
		if (!testTool) return;
		const args = parseJsonObject(argsText);
		if (args === null) {
			setTestError(t('toolsPage.invalidArgsJson'));
			return;
		}
		setTesting(true);
		setTestError(null);
		setTestResult(null);
		try {
			const res = await platformApi.tools.test(testTool.id, args);
			setTestResult(res);
		} catch (e) {
			setTestError((e as Error).message);
		} finally {
			setTesting(false);
		}
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<div className="flex items-center gap-2">
					<Wrench className="size-5 text-brand" />
					<div>
						<h1 className="text-lg font-medium tracking-[-0.015em]">{t('toolsPage.title')}</h1>
						<p className="text-xs text-muted-foreground">{t('toolsPage.subtitle')}</p>
					</div>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('toolsPage.refresh')}
					</Button>
					<Button size="sm" onClick={openCreate}>
						<Plus />
						{t('toolsPage.newTool')}
					</Button>
				</div>
			</div>

			<div className="flex-1 overflow-auto p-4">
				<div className="flex flex-col gap-4">
					<div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
						<Code2 className="mt-0.5 size-4 shrink-0" />
						<span>{t('toolsPage.note')}</span>
					</div>

					<Card className="gap-0 py-0">
						<CardHeader className="border-b px-4 py-3">
							<CardTitle className="text-sm">{t('toolsPage.listTitle')}</CardTitle>
						</CardHeader>
						<CardContent className="p-0">
							{loading ? (
								<div className="flex justify-center py-12">
									<Spinner />
								</div>
							) : error ? (
								<div className="m-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
									<TriangleAlert className="size-4 shrink-0" />
									<span>{error}</span>
								</div>
							) : tools.length === 0 ? (
								<Empty className="border-none py-12">
									<EmptyHeader>
										<EmptyMedia variant="icon">
											<Wrench />
										</EmptyMedia>
										<EmptyTitle>{t('toolsPage.emptyTitle')}</EmptyTitle>
										<EmptyDescription>
											{t('toolsPage.emptyDescription')}
										</EmptyDescription>
									</EmptyHeader>
								</Empty>
							) : (
								<Table>
									<TableHeader>
										<TableRow>
											<TableHead className="pl-4">
												{t('toolsPage.name')}
											</TableHead>
											<TableHead className="w-20">
												{t('toolsPage.method')}
											</TableHead>
											<TableHead>{t('toolsPage.url')}</TableHead>
											<TableHead>{t('toolsPage.description')}</TableHead>
											<TableHead className="w-20 text-right">
												{t('toolsPage.calls')}
											</TableHead>
											<TableHead className="w-36">
												{t('toolsPage.lastCall')}
											</TableHead>
											<TableHead className="w-40">
												{t('toolsPage.createdAt')}
											</TableHead>
											<TableHead className="w-24 pr-4 text-right">
												{t('toolsPage.actions')}
											</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{tools.map((tool) => (
											<TableRow key={tool.id}>
												<TableCell className="pl-4 font-medium">
													{tool.name}
												</TableCell>
												<TableCell>
													<Badge
														variant={
															tool.method === 'POST'
																? 'default'
																: 'secondary'
														}
													>
														{tool.method}
													</Badge>
												</TableCell>
												<TableCell
													className="max-w-64 truncate font-mono text-xs text-muted-foreground"
													title={tool.url}
												>
													{tool.url}
												</TableCell>
												<TableCell
													className="max-w-64 truncate text-muted-foreground"
													title={tool.description}
												>
													{tool.description || '—'}
												</TableCell>
																									<TableCell className="text-right text-xs tabular-nums text-muted-foreground">
														{tool.call_count > 0 ? tool.call_count : '—'}
													</TableCell>
													<TableCell className="text-xs">
														{tool.last_called_at ? (
															<div className="flex flex-col gap-0.5">
																<span className="text-muted-foreground">
																	{formatTime(tool.last_called_at)}
																</span>
																<span
																	className={
																		tool.last_status >= 200 &&
																		tool.last_status < 300
																			? 'font-mono text-emerald-600 dark:text-emerald-400'
																			: 'font-mono text-red-600 dark:text-red-400'
																	}
																>
																	{tool.last_status || 'ERR'} ·{' '}
																	{tool.latency_ms}ms
																</span>
															</div>
														) : (
															<span className="text-muted-foreground">
																—
															</span>
														)}
													</TableCell>
													<TableCell className="text-xs text-muted-foreground">
													{formatTime(tool.created_at)}
												</TableCell>
												<TableCell className="pr-4 text-right">
													<div className="flex items-center justify-end gap-1">
														<Button
															variant="ghost"
															size="icon-xs"
															className="text-muted-foreground"
															onClick={() => openEdit(tool)}
															title={t('toolsPage.edit')}
														>
															<Pencil />
														</Button>
														<Button
															variant="ghost"
															size="icon-xs"
															className="text-muted-foreground"
															onClick={() => openTest(tool)}
															title={t('toolsPage.test')}
														>
															<FlaskConical />
														</Button>
														<Button
															variant="ghost"
															size="icon-xs"
															className="text-muted-foreground"
															onClick={() => void handleDelete(tool)}
															title={t('toolsPage.delete')}
														>
															<Trash2 />
														</Button>
													</div>
												</TableCell>
											</TableRow>
										))}
									</TableBody>
								</Table>
							)}
						</CardContent>
					</Card>
				</div>
			</div>

			<Dialog
				open={createOpen}
				onOpenChange={(open) => {
					setCreateOpen(open);
					if (!open) setEditing(null);
				}}
			>
				<DialogContent className="sm:max-w-xl">
					<DialogHeader>
						<DialogTitle>
							{editing ? t('toolsPage.editTool') : t('toolsPage.newTool')}
						</DialogTitle>
						<DialogDescription>
							{editing
								? t('toolsPage.editToolDescription')
								: t('toolsPage.newToolDescription')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto pr-1">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-name">{t('toolsPage.name')}</Label>
							<Input
								id="tool-name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								placeholder={t('toolsPage.namePlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-description">
								{t('toolsPage.description')}
							</Label>
							<Input
								id="tool-description"
								value={description}
								onChange={(e) => setDescription(e.target.value)}
								placeholder={t('toolsPage.descriptionPlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<span className="text-sm font-medium">{t('toolsPage.method')}</span>
							<Select
								value={method}
								onValueChange={(value) => setMethod(value as 'GET' | 'POST')}
							>
								<SelectTrigger className="w-32">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="GET">GET</SelectItem>
									<SelectItem value="POST">POST</SelectItem>
								</SelectContent>
							</Select>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-url">{t('toolsPage.url')}</Label>
							<Input
								id="tool-url"
								value={url}
								onChange={(e) => setUrl(e.target.value)}
								placeholder={t('toolsPage.urlPlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-headers">{t('toolsPage.headers')}</Label>
							<Textarea
								id="tool-headers"
								value={headersText}
								onChange={(e) => setHeadersText(e.target.value)}
								placeholder={t('toolsPage.headersPlaceholder')}
								className="min-h-20 font-mono text-xs"
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-schema">{t('toolsPage.inputSchema')}</Label>
							<Textarea
								id="tool-schema"
								value={schemaText}
								onChange={(e) => setSchemaText(e.target.value)}
								placeholder={t('toolsPage.inputSchemaPlaceholder')}
								className="min-h-24 font-mono text-xs"
							/>
						</div>
						{formError ? (
							<p className="text-xs text-destructive">{formError}</p>
						) : null}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setCreateOpen(false)}>
							{t('toolsPage.cancel')}
						</Button>
						<Button disabled={saving} onClick={() => void handleCreate()}>
							{saving ? <Spinner /> : editing ? <Pencil /> : <Plus />}
							{editing ? t('toolsPage.save') : t('toolsPage.create')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={testTool !== null}
				onOpenChange={(open) => {
					if (!open) setTestTool(null);
				}}
			>
				<DialogContent className="sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>
							{t('toolsPage.testTitle')}
							{testTool ? ` · ${testTool.name}` : ''}
						</DialogTitle>
						<DialogDescription>{t('toolsPage.testDescription')}</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="tool-args">{t('toolsPage.args')}</Label>
							<Textarea
								id="tool-args"
								value={argsText}
								onChange={(e) => setArgsText(e.target.value)}
								placeholder={t('toolsPage.argsPlaceholder')}
								className="min-h-28 font-mono text-xs"
							/>
						</div>
						{testError ? (
							<p className="text-xs text-destructive">{testError}</p>
						) : null}
						{testResult ? (
							<div className="flex flex-col gap-2">
								<div className="flex items-center gap-3 text-xs">
									<Badge
										variant={
											testResult.status >= 200 && testResult.status < 300
												? 'default'
												: 'destructive'
										}
									>
										{t('toolsPage.statusCode', { status: testResult.status })}
									</Badge>
									<span className="text-muted-foreground">
										{t('toolsPage.elapsed', {
											ms: testResult.elapsed_ms,
										})}
									</span>
								</div>
								<div className="flex flex-col gap-1">
									<span className="text-xs font-medium text-muted-foreground">
										{t('toolsPage.responseBody')}
									</span>
									<pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-all">
										{testResult.body || '—'}
									</pre>
								</div>
							</div>
						) : null}
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setTestTool(null)}>
							{t('toolsPage.close')}
						</Button>
						<Button disabled={testing} onClick={() => void handleTest()}>
							{testing ? <Spinner /> : <FlaskConical />}
							{t('toolsPage.sendRequest')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
