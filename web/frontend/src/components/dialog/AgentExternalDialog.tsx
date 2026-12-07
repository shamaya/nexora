import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { AgentView } from '@/api';
import { buildUrl } from '@/api/client';
import type {
	AgentA2ASettings,
	AgentExternal,
	AgentParameterInput,
	AgentParameterType,
} from '@/api/platform';
import { platformApi } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog';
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
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';

interface Props {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	agent: AgentView;
}

type ParamRow = {
	name: string;
	type: AgentParameterType;
	required: boolean;
	description: string;
	defaultText: string;
	enumText: string;
};

type TabKey = 'skills' | 'parameters' | 'a2a';

const EMPTY_A2A: AgentA2ASettings = {
	enabled: false,
	name: '',
	description: '',
	input_enabled: true,
};

const PARAM_TYPES: AgentParameterType[] = [
	'string',
	'integer',
	'number',
	'boolean',
	'enum',
];

function toRow(item: {
	name: string;
	type: AgentParameterType;
	required: boolean;
	default?: unknown;
	has_default?: boolean;
	description: string;
	enum: string[];
}): ParamRow {
	let defaultText = '';
	if (item.has_default) {
		defaultText =
			typeof item.default === 'string'
				? item.default
				: JSON.stringify(item.default);
	}
	return {
		name: item.name,
		type: item.type,
		required: item.required,
		description: item.description,
		defaultText,
		enumText: item.enum.join(', '),
	};
}

function parseDefault(row: ParamRow): { default?: unknown } {
	const text = row.defaultText;
	if (text === '') return {};
	if (row.type === 'integer') {
		const value = Number.parseInt(text, 10);
		if (Number.isNaN(value)) throw new Error('invalid integer default');
		return { default: value };
	}
	if (row.type === 'number') {
		const value = Number(text);
		if (Number.isNaN(value)) throw new Error('invalid number default');
		return { default: value };
	}
	if (row.type === 'boolean') {
		if (text !== 'true' && text !== 'false') {
			throw new Error('boolean default must be true or false');
		}
		return { default: text === 'true' };
	}
	return { default: text };
}

/** 智能体「对外能力」：技能绑定、行为参数、自由 input 与 A2A 卡片。 */
export function AgentExternalDialog({ open, onOpenChange, agent }: Props) {
	const { t } = useTranslation();
	const [tab, setTab] = useState<TabKey>('skills');
	const [data, setData] = useState<AgentExternal | null>(null);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [params, setParams] = useState<ParamRow[]>([]);
	const [a2a, setA2a] = useState<AgentA2ASettings>(EMPTY_A2A);
	const [cardJson, setCardJson] = useState('');
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		let active = true;
		setLoading(true);
		setError(null);
		setCardJson('');
		setTab('skills');
		platformApi.agents
			.external(agent.id)
			.then((result) => {
				if (!active) return;
				setData(result);
				setSelected(new Set(result.skills.map((item) => item.name)));
				setParams(result.parameters.map(toRow));
				setA2a(result.a2a);
			})
			.catch((err: unknown) => {
				if (active) setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [open, agent.id]);

	const toggleSkill = (name: string, checked: boolean) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (checked) next.add(name);
			else next.delete(name);
			return next;
		});
	};

	const updateParam = (index: number, patch: Partial<ParamRow>) => {
		setParams((prev) =>
			prev.map((row, i) => (i === index ? { ...row, ...patch } : row)),
		);
	};

	const addParam = () => {
		setParams((prev) => [
			...prev,
			{
				name: '',
				type: 'string',
				required: false,
				description: '',
				defaultText: '',
				enumText: '',
			},
		]);
	};

	const saveSkills = async () => {
		if (!data) return;
		const options = new Map(data.available_skills.map((item) => [item.name, item]));
		const skills: Array<{
			name: string;
			path: string;
			display_name: string;
			description: string;
		}> = [];
		for (const name of selected) {
			const option = options.get(name);
			if (!option) continue;
			skills.push({
				name: option.name,
				path: option.path,
				display_name: option.display_name,
				description: option.description,
			});
		}
		await platformApi.agents.saveSkills(agent.id, skills);
		const refreshed = await platformApi.agents.external(agent.id);
		setData(refreshed);
	};

	const saveParameters = async () => {
		const payload: AgentParameterInput[] = [];
		for (const row of params) {
			const name = row.name.trim();
			if (!name) continue;
			const enumValues =
				row.type === 'enum'
					? row.enumText
							.split(',')
							.map((item) => item.trim())
							.filter(Boolean)
					: [];
			let defaultPart: { default?: unknown } = {};
			try {
				defaultPart = parseDefault(row);
			} catch {
				throw new Error(t('agentsPage.external.defaultInvalid', { name }));
			}
			payload.push({
				name,
				type: row.type,
				required: row.required,
				description: row.description,
				enum: enumValues,
				...defaultPart,
			});
		}
		await platformApi.agents.saveParameters(agent.id, payload);
		const refreshed = await platformApi.agents.external(agent.id);
		setData(refreshed);
		setParams(refreshed.parameters.map(toRow));
	};

	const saveA2A = async () => {
		await platformApi.agents.saveA2A(agent.id, a2a);
		const refreshed = await platformApi.agents.external(agent.id);
		setData(refreshed);
		setA2a(refreshed.a2a);
	};

	const handleSave = async () => {
		setBusy(true);
		setError(null);
		try {
			if (tab === 'skills') await saveSkills();
			else if (tab === 'parameters') await saveParameters();
			else await saveA2A();
			toast.success(t('agentsPage.external.saved'));
		} catch (err: unknown) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const previewCard = async () => {
		setError(null);
		try {
			const res = await fetch(
				buildUrl(`/a2a/${agent.id}/.well-known/agent-card.json`),
			);
			if (!res.ok) throw new Error(await res.text());
			setCardJson(JSON.stringify(await res.json(), null, 2));
		} catch (err: unknown) {
			setError(
				t('agentsPage.external.cardFailed', {
					message: err instanceof Error ? err.message : String(err),
				}),
			);
		}
	};

	const cardUrl = buildUrl(`/a2a/${agent.id}/.well-known/agent-card.json`);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="!w-[720px] !max-w-[720px]">
				<DialogHeader>
					<DialogTitle>
						{t('agentsPage.external.title', { name: agent.data.name })}
					</DialogTitle>
					<DialogDescription>
						{t('agentsPage.external.description')}
					</DialogDescription>
				</DialogHeader>

				{error ? (
					<p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
						{error}
					</p>
				) : null}

				{loading ? (
					<div className="flex items-center justify-center py-12">
						<Spinner className="text-muted-foreground" />
					</div>
				) : (
					<Tabs value={tab} onValueChange={(value) => setTab(value as TabKey)}>
						<TabsList className="w-full">
							<TabsTrigger value="skills">
								{t('agentsPage.external.tabs.skills')}
							</TabsTrigger>
							<TabsTrigger value="parameters">
								{t('agentsPage.external.tabs.parameters')}
							</TabsTrigger>
							<TabsTrigger value="a2a">
								{t('agentsPage.external.tabs.a2a')}
							</TabsTrigger>
						</TabsList>

						<TabsContent value="skills" className="max-h-[52vh] overflow-auto">
							<p className="mb-2 text-[11px] text-muted-foreground">
								{t('agentsPage.external.skillsHint')}
							</p>
							{data && data.available_skills.length > 0 ? (
								<div className="flex flex-col gap-2">
									{data.available_skills.map((option) => (
										<label
											key={`${option.source}:${option.name}`}
											className="flex cursor-pointer items-start gap-2 rounded-md border p-2"
										>
											<Checkbox
												checked={selected.has(option.name)}
												onCheckedChange={(checked) =>
													toggleSkill(option.name, checked === true)
												}
											/>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5">
													<span className="truncate text-xs font-medium">
														{option.display_name || option.name}
													</span>
													<Badge variant="outline">
														{option.source === 'custom'
															? t('agentsPage.external.sourceCustom')
															: t('agentsPage.external.sourceBuiltin')}
													</Badge>
												</div>
												{option.description ? (
													<p className="line-clamp-2 text-[11px] text-muted-foreground">
														{option.description}
													</p>
												) : null}
											</div>
										</label>
									))}
								</div>
							) : (
								<p className="py-6 text-center text-xs text-muted-foreground">
									{t('agentsPage.external.skillsEmpty')}
								</p>
							)}
						</TabsContent>

						<TabsContent value="parameters" className="max-h-[52vh] overflow-auto">
							<p className="mb-2 text-[11px] text-muted-foreground">
								{t('agentsPage.external.parametersHint')}
							</p>
							<div className="flex flex-col gap-2">
								{params.map((row, index) => (
									<div
										key={index}
										className="flex flex-col gap-2 rounded-md border p-2"
									>
										<div className="flex items-center gap-2">
											<Input
												value={row.name}
												onChange={(event) =>
													updateParam(index, { name: event.target.value })
												}
												placeholder={t('agentsPage.external.parameterName')}
												className="h-7 flex-1"
											/>
											<Select
												value={row.type}
												onValueChange={(value) =>
													updateParam(index, {
														type: value as AgentParameterType,
													})
												}
											>
												<SelectTrigger size="sm" className="w-28">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{PARAM_TYPES.map((type) => (
														<SelectItem key={type} value={type}>
															{t(`agentsPage.external.types.${type}`)}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<label className="flex items-center gap-1 text-[11px]">
												<Checkbox
													checked={row.required}
													onCheckedChange={(checked) =>
														updateParam(index, {
															required: checked === true,
														})
													}
												/>
												{t('agentsPage.external.parameterRequired')}
											</label>
											<Button
												variant="ghost"
												size="icon-sm"
												tooltip={t('agentsPage.external.remove')}
												onClick={() =>
													setParams((prev) =>
														prev.filter((_, i) => i !== index),
													)
												}
											>
												<Trash2 />
											</Button>
										</div>
										<Input
											value={row.description}
											onChange={(event) =>
												updateParam(index, { description: event.target.value })
											}
											placeholder={t('agentsPage.external.parameterDescription')}
											className="h-7"
										/>
										<div className="flex items-center gap-2">
											<Input
												value={row.defaultText}
												onChange={(event) =>
													updateParam(index, { defaultText: event.target.value })
												}
												placeholder={t('agentsPage.external.parameterDefault')}
												className="h-7 flex-1"
											/>
											{row.type === 'enum' ? (
												<Input
													value={row.enumText}
													onChange={(event) =>
														updateParam(index, { enumText: event.target.value })
													}
													placeholder={t('agentsPage.external.parameterEnum')}
													className="h-7 flex-1"
												/>
											) : null}
										</div>
									</div>
								))}
								{params.length === 0 ? (
									<p className="py-4 text-center text-xs text-muted-foreground">
										{t('agentsPage.external.noParameters')}
									</p>
								) : null}
								<Button variant="outline" size="sm" onClick={addParam}>
									<Plus />
									{t('agentsPage.external.addParameter')}
								</Button>
							</div>
						</TabsContent>

						<TabsContent value="a2a" className="max-h-[52vh] overflow-auto">
							<div className="flex flex-col gap-3">
								<div className="flex items-center justify-between rounded-md border p-2">
									<span className="text-xs font-medium">
										{t('agentsPage.external.a2aEnable')}
									</span>
									<Switch
										checked={a2a.enabled}
										onCheckedChange={(checked) =>
											setA2a((prev) => ({ ...prev, enabled: checked }))
										}
									/>
								</div>
								<div className="flex flex-col gap-1">
									<Label className="text-[11px]">
										{t('agentsPage.external.a2aName')}
									</Label>
									<Input
										value={a2a.name}
										onChange={(event) =>
											setA2a((prev) => ({ ...prev, name: event.target.value }))
										}
										placeholder={agent.data.name}
										className="h-8"
									/>
								</div>
								<div className="flex flex-col gap-1">
									<Label className="text-[11px]">
										{t('agentsPage.external.a2aDescription')}
									</Label>
									<Textarea
										value={a2a.description}
										onChange={(event) =>
											setA2a((prev) => ({
												...prev,
												description: event.target.value,
											}))
										}
										rows={2}
									/>
								</div>
								<div className="flex items-center justify-between rounded-md border p-2">
									<span className="text-xs font-medium">
										{t('agentsPage.external.inputEnable')}
									</span>
									<Switch
										checked={a2a.input_enabled}
										onCheckedChange={(checked) =>
											setA2a((prev) => ({ ...prev, input_enabled: checked }))
										}
									/>
								</div>
								{data ? (
									<p className="text-[11px] text-muted-foreground">
										{t('agentsPage.external.inputLimits', {
											bytes: Math.round(data.input.max_bytes / 1024),
											keys: data.input.max_keys,
											depth: data.input.max_depth,
										})}
									</p>
								) : null}
								<div className="flex flex-col gap-1">
									<Label className="text-[11px]">
										{t('agentsPage.external.cardUrl')}
									</Label>
									<div className="flex items-center gap-2">
										<Input value={cardUrl} readOnly className="h-8 flex-1" />
										<Button
											variant="outline"
											size="sm"
											onClick={() => void previewCard()}
										>
											{t('agentsPage.external.previewCard')}
										</Button>
									</div>
								</div>
								{cardJson ? (
									<pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 text-[11px]">
										{cardJson}
									</pre>
								) : null}
							</div>
						</TabsContent>
					</Tabs>
				)}

				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{t('agentsPage.external.close')}
					</Button>
					<Button onClick={() => void handleSave()} disabled={loading || busy}>
						{busy ? <Spinner /> : null}
						{t('agentsPage.external.save')}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
