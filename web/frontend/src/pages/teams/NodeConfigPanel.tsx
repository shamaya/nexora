import { useEffect, useRef, useState } from 'react';
import { Braces, Trash2 } from 'lucide-react';

import type {
	NodeRunStatus,
	OrchestrationNode,
	OrchestrationNodeType,
	TeamNodeRun,
} from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';

export const NODE_TYPE_ORDER: OrchestrationNodeType[] = [
	'agent',
	'template',
	'http',
	'condition',
	'aggregate',
	'loop',
	'delay',
];

export interface VarOption {
	label: string;
	value: string;
}

export interface AgentOption {
	id: string;
	name: string;
}

/** 按 a.b[0] 形式解析路径。 */
function resolvePath(ctx: Record<string, unknown>, path: string): unknown {
	const tokens = path
		.replace(/\[(\d+)\]/g, '.$1')
		.split('.')
		.map((s) => s.trim())
		.filter(Boolean);
	let cur: unknown = ctx;
	for (const token of tokens) {
		if (cur && typeof cur === 'object' && token in (cur as Record<string, unknown>)) {
			cur = (cur as Record<string, unknown>)[token];
		} else {
			return undefined;
		}
	}
	return cur;
}

/** 用已知上下文替换 {{...}}，未命中的保留原样，便于预览最终文本。 */
function renderPreview(text: string, ctx: Record<string, unknown>): string {
	return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (raw, expr: string) => {
		const value = resolvePath(ctx, expr.trim());
		if (value === undefined || value === null) return raw;
		return typeof value === 'string' ? value : JSON.stringify(value);
	});
}

function statusDotClass(status: NodeRunStatus): string {
	switch (status) {
		case 'completed':
			return 'bg-emerald-500';
		case 'failed':
			return 'bg-red-500';
		case 'running':
			return 'bg-amber-500 animate-pulse';
		case 'skipped':
			return 'bg-muted-foreground/40';
		default:
			return 'bg-muted-foreground/30';
	}
}

function safeStringify(value: unknown): string {
	if (value === undefined || value === null || value === '') return '';
	try {
		return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function VariablePicker({
	variables,
	onPick,
}: {
	variables: VarOption[];
	onPick: (value: string) => void;
}) {
	const { t } = useTranslation();
	if (variables.length === 0) return null;
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="h-6 gap-1 px-2 text-[11px] font-normal"
				>
					<Braces className="size-3" />
					{t('teamsPage.workbench.insertVar')}
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-80 p-1">
				<div className="max-h-72 overflow-y-auto">
					{variables.map((v) => (
						<button
							key={v.value}
							type="button"
							onClick={() => onPick(v.value)}
							className="flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left hover:bg-muted"
						>
							<span className="text-xs">{v.label}</span>
							<code className="text-[10px] text-muted-foreground">{v.value}</code>
						</button>
					))}
				</div>
			</PopoverContent>
		</Popover>
	);
}

/** 带「插入变量」按钮的多行文本，插入到光标位置。 */
function VarTextarea({
	label,
	value,
	onChange,
	variables,
	previewContext,
	placeholder,
	rows = 3,
	mono = false,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	variables: VarOption[];
	previewContext?: Record<string, unknown>;
	placeholder?: string;
	rows?: number;
	mono?: boolean;
}) {
	const { t } = useTranslation();
	const ref = useRef<HTMLTextAreaElement | null>(null);
	const insert = (snippet: string) => {
		const el = ref.current;
		if (!el) {
			onChange(value + snippet);
			return;
		}
		const start = el.selectionStart ?? value.length;
		const end = el.selectionEnd ?? start;
		onChange(value.slice(0, start) + snippet + value.slice(end));
		const pos = start + snippet.length;
		requestAnimationFrame(() => {
			el.focus();
			el.setSelectionRange(pos, pos);
		});
	};
	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center justify-between gap-2">
				<Label className="text-xs font-medium">{label}</Label>
				<VariablePicker variables={variables} onPick={insert} />
			</div>
			<Textarea
				ref={ref}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder}
				rows={rows}
				className={mono ? 'font-mono text-xs' : 'text-xs'}
			/>
			{previewContext && value.trim() ? (
				<details className="text-[11px]">
					<summary className="cursor-pointer select-none text-muted-foreground">
						{t('teamsPage.workbench.preview')}
					</summary>
					<pre className="mt-1 max-h-32 overflow-auto rounded bg-muted p-1.5 break-all whitespace-pre-wrap">
						{renderPreview(value, previewContext)}
					</pre>
				</details>
			) : null}
		</div>
	);
}

/** 单行输入 + 变量插入按钮。 */
function VarInput({
	label,
	value,
	onChange,
	variables,
	previewContext,
	placeholder,
	mono = false,
	type = 'text',
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	variables: VarOption[];
	previewContext?: Record<string, unknown>;
	placeholder?: string;
	mono?: boolean;
	type?: string;
}) {
	const { t } = useTranslation();
	const ref = useRef<HTMLInputElement | null>(null);
	const insert = (snippet: string) => {
		const el = ref.current;
		if (!el) {
			onChange(value + snippet);
			return;
		}
		const start = el.selectionStart ?? value.length;
		const end = el.selectionEnd ?? start;
		onChange(value.slice(0, start) + snippet + value.slice(end));
		const pos = start + snippet.length;
		requestAnimationFrame(() => {
			el.focus();
			el.setSelectionRange(pos, pos);
		});
	};
	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center justify-between gap-2">
				<Label className="text-xs font-medium">{label}</Label>
				<VariablePicker variables={variables} onPick={insert} />
			</div>
			<Input
				ref={ref}
				type={type}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder}
				className={mono ? 'h-8 font-mono text-xs' : 'h-8 text-xs'}
			/>
			{previewContext && value.trim() ? (
				<details className="text-[11px]">
					<summary className="cursor-pointer select-none text-muted-foreground">
						{t('teamsPage.workbench.preview')}
					</summary>
					<pre className="mt-1 max-h-32 overflow-auto rounded bg-muted p-1.5 break-all whitespace-pre-wrap">
						{renderPreview(value, previewContext)}
					</pre>
				</details>
			) : null}
		</div>
	);
}

function JsonField({
	label,
	value,
	onChange,
	placeholder,
}: {
	label: string;
	value: unknown;
	onChange: (value: unknown) => void;
	placeholder?: string;
}) {
	const [text, setText] = useState(() => safeStringify(value));
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		setText(safeStringify(value));
		setError(null);
	}, [value]);
	return (
		<div className="flex flex-col gap-1">
			<Label className="text-xs font-medium">{label}</Label>
			<Textarea
				value={text}
				placeholder={placeholder}
				onChange={(e) => {
					setText(e.target.value);
					const trimmed = e.target.value.trim();
					if (!trimmed) {
						setError(null);
						onChange({});
						return;
					}
					try {
						onChange(JSON.parse(trimmed));
						setError(null);
					} catch (err) {
						setError((err as Error).message);
					}
				}}
				className="font-mono text-xs"
				rows={3}
			/>
			{error ? <p className="text-[11px] text-destructive">{error}</p> : null}
		</div>
	);
}

function JsonBlock({ value }: { value: unknown }) {
	if (value === undefined || value === null || value === '')
		return <span className="text-muted-foreground">—</span>;
	let text: string;
	try {
		text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	} catch {
		text = String(value);
	}
	return (
		<pre className="max-h-56 overflow-auto rounded-md bg-muted p-2 text-[11px] whitespace-pre-wrap break-all">
			{text}
		</pre>
	);
}

interface PanelProps {
	node: OrchestrationNode;
	allNodes: OrchestrationNode[];
	agents: AgentOption[];
	variables: VarOption[];
	upstreamIds: string[];
	previewContext?: Record<string, unknown>;
	runRecord?: TeamNodeRun | null;
	onChange: (patch: Partial<OrchestrationNode>) => void;
	onConfig: (key: string, value: unknown) => void;
	onDelete: () => void;
}

export function NodeConfigPanel({
	node,
	allNodes,
	agents,
	variables,
	upstreamIds,
	previewContext,
	runRecord,
	onChange,
	onConfig,
	onDelete,
}: PanelProps) {
	const { t } = useTranslation();
	const cfg = node.config || {};

	const renderForm = () => {
		switch (node.type) {
			case 'agent':
				return (
					<>
						<div className="flex flex-col gap-1">
							<Label className="text-xs font-medium">
								{t('teamsPage.orch.agentId')}
							</Label>
							<Select
								value={String(cfg.agent_id ?? '')}
								onValueChange={(v) => onConfig('agent_id', v)}
							>
								<SelectTrigger className="h-8 text-xs">
									<SelectValue placeholder={t('teamsPage.orch.selectAgent')} />
								</SelectTrigger>
								<SelectContent>
									{agents.map((a) => (
										<SelectItem key={a.id} value={a.id} className="text-xs">
											{a.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<VarTextarea
							label={t('teamsPage.orch.prompt')}
							value={String(cfg.prompt ?? '')}
							onChange={(v) => onConfig('prompt', v)}
							variables={variables}
							previewContext={previewContext}
							placeholder="你是一个..."
							rows={4}
						/>
					</>
				);
			case 'template':
				return (
					<VarTextarea
						label={t('teamsPage.orch.template')}
						value={String(cfg.template ?? '')}
						onChange={(v) => onConfig('template', v)}
						variables={variables}
						previewContext={previewContext}
						placeholder="结果：{{run.input.x}}"
						rows={4}
					/>
				);
			case 'http':
				return (
					<>
						<div className="flex gap-2">
							<div className="flex w-24 flex-col gap-1">
								<Label className="text-xs font-medium">
									{t('teamsPage.workbench.labelMethod')}
								</Label>
								<Select
									value={String(cfg.method ?? 'GET')}
									onValueChange={(v) => onConfig('method', v)}
								>
									<SelectTrigger className="h-8 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].map((m) => (
											<SelectItem key={m} value={m} className="text-xs">
												{m}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div className="flex min-w-0 flex-1">
								<VarInput
									label={t('teamsPage.workbench.labelUrl')}
									value={String(cfg.url ?? '')}
									onChange={(v) => onConfig('url', v)}
									variables={variables}
									previewContext={previewContext}
									placeholder="https://api.example.com/x"
									mono
								/>
							</div>
						</div>
						<JsonField
							label={t('teamsPage.workbench.labelHeaders')}
							value={cfg.headers}
							onChange={(v) => onConfig('headers', v)}
							placeholder='{"Authorization":"Bearer ..."}'
						/>
						<VarTextarea
							label={t('teamsPage.orch.body')}
							value={safeStringify(cfg.body)}
							onChange={(v) => {
								const trimmed = v.trim();
								if (!trimmed) {
									onConfig('body', '');
									return;
								}
								try {
									onConfig('body', JSON.parse(trimmed));
								} catch {
									onConfig('body', v);
								}
							}}
							variables={variables}
							previewContext={previewContext}
							placeholder='{"key":"{{run.input.x}}"}'
							rows={3}
							mono
						/>
						<label className="flex items-center gap-2 text-xs">
							<Checkbox
								checked={cfg.fail_on_error !== false}
								onCheckedChange={(c) => onConfig('fail_on_error', c === true)}
							/>
							{t('teamsPage.orch.failOnError')}
						</label>
					</>
				);
			case 'condition':
				return (
					<>
						<VarInput
							label={t('teamsPage.orch.expression')}
							value={String(cfg.expression ?? '')}
							onChange={(v) => onConfig('expression', v)}
							variables={variables}
							previewContext={previewContext}
							placeholder="{{n_1.output}} == 'high'"
							mono
						/>
						<JsonField
							label={t('teamsPage.orch.branches')}
							value={cfg.branches}
							onChange={(v) => onConfig('branches', v)}
							placeholder='{"true":["n_3"],"false":["n_4"]}'
						/>
					</>
				);
			case 'aggregate':
				return (
					<VarTextarea
						label={t('teamsPage.orch.aggTemplate')}
						value={String(cfg.template ?? '')}
						onChange={(v) => onConfig('template', v)}
						variables={variables}
						previewContext={previewContext}
						placeholder="可选：{{items}} 为上游输出数组"
						rows={3}
					/>
				);
			case 'loop':
				return (
					<>
						<VarInput
							label={t('teamsPage.orch.loopSource')}
							value={String(cfg.source ?? '')}
							onChange={(v) => onConfig('source', v)}
							variables={variables}
							previewContext={previewContext}
							placeholder="run.input.items 或 n_1.output"
							mono
						/>
						<div className="flex flex-col gap-1">
							<Label className="text-xs font-medium">
								{t('teamsPage.orch.loopTarget')}
							</Label>
							<Select
								value={String(cfg.target ?? '')}
								onValueChange={(v) => onConfig('target', v)}
							>
								<SelectTrigger className="h-8 text-xs">
									<SelectValue placeholder={t('teamsPage.orch.selectTarget')} />
								</SelectTrigger>
								<SelectContent>
									{allNodes
										.filter((n) => n.id !== node.id)
										.map((n) => (
											<SelectItem key={n.id} value={n.id} className="text-xs">
												{n.label || n.id} · {n.id}
											</SelectItem>
										))}
								</SelectContent>
							</Select>
						</div>
					</>
				);
			case 'delay':
				return (
					<div className="flex w-32 flex-col gap-1">
						<Label className="text-xs font-medium">
							{t('teamsPage.orch.seconds')}
						</Label>
						<Input
							type="number"
							min={0}
							step={0.1}
							value={String(cfg.seconds ?? 0)}
							onChange={(e) => onConfig('seconds', Number(e.target.value))}
							className="h-8 text-xs"
						/>
					</div>
				);
			default:
				return null;
		}
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
				<span className="text-xs font-medium">{t('teamsPage.workbench.config')}</span>
				<Button
					variant="ghost"
					size="icon-sm"
					className="ml-auto text-muted-foreground hover:text-destructive"
					onClick={onDelete}
					title={t('teamsPage.workbench.deleteNode')}
				>
					<Trash2 />
				</Button>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
				{runRecord ? (
					<div className="flex flex-col gap-2 rounded-md border bg-muted/40 p-2">
						<div className="flex items-center gap-2">
							<span
								className={`size-2 rounded-full ${statusDotClass(runRecord.status)}`}
							/>
							<span className="text-xs font-medium">
								{t('teamsPage.workbench.nodeResult')}
							</span>
							<Badge variant="secondary" className="ml-auto text-[10px]">
								{t(`teamsPage.workbench.nodeStatus.${runRecord.status}`)}
							</Badge>
						</div>
						<div className="flex flex-col gap-1">
							<span className="text-[11px] text-muted-foreground">
								{t('teamsPage.run.nodeInput')}
							</span>
							<JsonBlock value={runRecord.input} />
						</div>
						<div className="flex flex-col gap-1">
							<span className="text-[11px] text-muted-foreground">
								{t('teamsPage.run.nodeOutput')}
							</span>
							<JsonBlock value={runRecord.output} />
						</div>
						{runRecord.error ? (
							<div className="flex flex-col gap-1">
								<span className="text-[11px] text-muted-foreground">
									{t('teamsPage.run.error')}
								</span>
								<pre className="rounded-md bg-red-50 p-2 text-[11px] text-destructive whitespace-pre-wrap break-all dark:bg-red-950">
									{runRecord.error}
								</pre>
							</div>
						) : null}
					</div>
				) : null}

				<div className="flex flex-col gap-1">
					<Label className="text-xs font-medium">
						{t('teamsPage.orch.nodeLabel')}
					</Label>
					<Input
						value={node.label ?? ''}
						onChange={(e) => onChange({ label: e.target.value })}
						className="h-8 text-sm"
					/>
				</div>
				<div className="flex items-center gap-2 text-[11px] text-muted-foreground">
					<code className="rounded bg-muted px-1.5 py-0.5">{node.id}</code>
					<Badge variant="secondary" className="text-[10px]">
						{t(`teamsPage.workbench.type.${node.type}`)}
					</Badge>
				</div>

				{renderForm()}

				<div className="flex flex-col gap-1">
					<Label className="text-xs font-medium">
						{t('teamsPage.workbench.upstream')}
					</Label>
					{upstreamIds.length === 0 ? (
						<p className="text-[11px] text-muted-foreground">
							{t('teamsPage.workbench.noUpstream')}
						</p>
					) : (
						<div className="flex flex-wrap gap-1">
							{upstreamIds.map((id, i) => {
								const up = allNodes.find((n) => n.id === id);
								return (
									<Badge key={`${id}-${i}`} variant="outline" className="text-[10px]">
										{up?.label || id} · {id}
									</Badge>
								);
							})}
						</div>
					)}
					<p className="text-[11px] text-muted-foreground">
						{t('teamsPage.workbench.edgeHint')}
					</p>
				</div>
			</div>
		</div>
	);
}
