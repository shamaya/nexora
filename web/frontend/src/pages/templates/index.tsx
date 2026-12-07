import { Play, Plus, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';

import type { ChatConfigInput } from '@/api';
import { agentApi, platformApi } from '@/api';
import type { Template, TemplateKind } from '@/api/platform';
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
import { Label } from '@/components/ui/label';
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';
import { copyToClipboard } from '@/utils/common';

type TemplateFilter = 'all' | TemplateKind;

const TEMPLATE_KINDS: TemplateKind[] = ['agent', 'mcp', 'skill', 'team'];
const TEMPLATE_FILTERS: TemplateFilter[] = ['all', ...TEMPLATE_KINDS];

/**
 * Template marketplace: browse saved configurations by kind, apply an
 * agent template straight to a new agent, or copy a payload for the rest.
 */
export default function TemplatesPage() {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();

	const [templates, setTemplates] = useState<Template[]>([]);
	const [loading, setLoading] = useState(true);
	const [filter, setFilter] = useState<TemplateFilter>('all');

	const [open, setOpen] = useState(false);
	const [name, setName] = useState('');
	const [kind, setKind] = useState<TemplateKind>('agent');
	const [description, setDescription] = useState('');
	const [payloadText, setPayloadText] = useState('{}');
	const [formError, setFormError] = useState('');
	const [submitting, setSubmitting] = useState(false);

	const locale = i18n.language.startsWith('zh') ? 'zh-CN' : 'en-US';
	const formatWhen = (iso: string) => new Date(iso).toLocaleString(locale, { hour12: false });

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await platformApi.templates.list();
			setTemplates(res.templates);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const filtered = useMemo(
		() =>
			filter === 'all'
				? templates
				: templates.filter((template) => template.kind === filter),
		[templates, filter],
	);

	const resetForm = () => {
		setName('');
		setKind('agent');
		setDescription('');
		setPayloadText('{}');
		setFormError('');
	};

	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		if (!next) resetForm();
	};

	const handleCreate = async () => {
		const trimmedName = name.trim();
		if (!trimmedName) return;
		let payload: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(payloadText || '{}');
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				setFormError(t('templatesPage.createDialog.invalidJson'));
				return;
			}
			payload = parsed as Record<string, unknown>;
		} catch {
			setFormError(t('templatesPage.createDialog.invalidJson'));
			return;
		}
		setFormError('');
		setSubmitting(true);
		try {
			await platformApi.templates.create({
				name: trimmedName,
				kind,
				description: description.trim(),
				payload,
			});
			setOpen(false);
			resetForm();
			await load();
		} finally {
			setSubmitting(false);
		}
	};

	const handleUse = async (template: Template) => {
		if (template.kind === 'agent') {
			const payload = template.payload;
			const agentName =
				typeof payload.name === 'string' && payload.name.trim()
					? payload.name
					: template.name;
			const systemPrompt =
				typeof payload.system_prompt === 'string'
					? payload.system_prompt
					: undefined;
			const chatConfig = payload.chat_config as ChatConfigInput | undefined;
			await agentApi.create({
				name: agentName,
				system_prompt: systemPrompt,
				chat_config: chatConfig,
			});
			toast.success(t('templatesPage.created'));
			navigate('/agents');
			return;
		}
		const copied = await copyToClipboard(JSON.stringify(template.payload, null, 2));
		if (copied) toast.success(t('templatesPage.copied'));
	};

	const handleRemove = async (template: Template) => {
		if (!window.confirm(t('templatesPage.confirmRemove', { name: template.name }))) return;
		await platformApi.templates.remove(template.id);
		toast.success(t('templatesPage.removed'));
		await load();
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-end justify-between gap-3 border-b px-4 py-3">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('templatesPage.title')}
						</span>
						<Badge variant="secondary">
							{t('templatesPage.total', { value: templates.length })}
						</Badge>
					</div>
					<span className="text-xs text-muted-foreground">
						{t('templatesPage.subtitle')}
					</span>
				</div>
				<Button onClick={() => setOpen(true)}>
					<Plus />
					{t('templatesPage.create')}
				</Button>
			</div>

			<div className="flex-1 overflow-auto p-4">
				<Tabs value={filter} onValueChange={(value) => setFilter(value as TemplateFilter)}>
					<TabsList className="w-fit">
						{TEMPLATE_FILTERS.map((value) => (
							<TabsTrigger key={value} value={value}>
								{t(`templatesPage.tabs.${value}`)}
							</TabsTrigger>
						))}
					</TabsList>
				</Tabs>

				<div className="mt-4">
					{loading ? (
						<div className="flex items-center justify-center py-16">
							<Spinner className="text-muted-foreground" />
						</div>
					) : filtered.length === 0 ? (
						<Empty>
							<EmptyHeader>
								<EmptyMedia variant="icon">
									<Play />
								</EmptyMedia>
								<EmptyTitle>
									{templates.length === 0
										? t('templatesPage.empty')
										: t('templatesPage.noMatch')}
								</EmptyTitle>
								<EmptyDescription>
									{templates.length === 0
										? t('templatesPage.emptyDescription')
										: t('templatesPage.noMatchDescription')}
								</EmptyDescription>
							</EmptyHeader>
							{templates.length === 0 ? (
								<EmptyContent>
									<Button onClick={() => setOpen(true)}>
										<Plus />
										{t('templatesPage.create')}
									</Button>
								</EmptyContent>
							) : null}
						</Empty>
					) : (
						<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
							{filtered.map((template) => (
								<Card key={template.id} size="sm" className="gap-2">
									<CardContent className="flex flex-col gap-y-2">
										<div className="flex min-w-0 items-center gap-1.5">
											<span className="min-w-0 truncate font-medium text-foreground">
												{template.name}
											</span>
											<Badge variant="secondary">
												{t(`templatesPage.tabs.${template.kind}`)}
											</Badge>
										</div>
										<p className="line-clamp-2 min-h-[2.5em] text-xs text-muted-foreground">
											{template.description || '—'}
										</p>
										<span className="text-[10px] text-muted-foreground">
											{t('templatesPage.createdAt', {
												time: formatWhen(template.created_at),
											})}
										</span>
									</CardContent>
									<CardFooter className="flex items-center justify-between gap-1 border-t px-2 py-1.5">
										<Button
											size="xs"
											onClick={() => void handleUse(template)}
										>
											<Play />
											{t('templatesPage.use')}
										</Button>
										<Button
											variant="ghost"
											size="icon-sm"
											className="text-destructive hover:text-destructive"
											tooltip={t('templatesPage.remove')}
											onClick={() => void handleRemove(template)}
										>
											<Trash2 />
										</Button>
									</CardFooter>
								</Card>
							))}
						</div>
					)}
				</div>
			</div>

			<Dialog open={open} onOpenChange={handleOpenChange}>
				<DialogContent className="!w-[560px] !max-w-[560px]">
					<DialogHeader>
						<DialogTitle>{t('templatesPage.createDialog.title')}</DialogTitle>
						<DialogDescription className="sr-only">
							{t('templatesPage.createDialog.title')}
						</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="template-name">
								{t('templatesPage.createDialog.name')}
							</Label>
							<Input
								id="template-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder={t('templatesPage.createDialog.namePlaceholder')}
							/>
						</div>

						<div className="flex flex-col gap-1.5">
							<Label htmlFor="template-kind">
								{t('templatesPage.createDialog.kind')}
							</Label>
							<Select
								value={kind}
								onValueChange={(value) => setKind(value as TemplateKind)}
							>
								<SelectTrigger id="template-kind" className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{TEMPLATE_KINDS.map((value) => (
										<SelectItem key={value} value={value}>
											{t(`templatesPage.tabs.${value}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>

						<div className="flex flex-col gap-1.5">
							<Label htmlFor="template-description">
								{t('templatesPage.createDialog.description')}
							</Label>
							<Input
								id="template-description"
								value={description}
								onChange={(event) => setDescription(event.target.value)}
								placeholder={t(
									'templatesPage.createDialog.descriptionPlaceholder',
								)}
							/>
						</div>

						<div className="flex flex-col gap-1.5">
							<Label htmlFor="template-payload">
								{t('templatesPage.createDialog.payload')}
							</Label>
							<Textarea
								id="template-payload"
								value={payloadText}
								onChange={(event) => {
									setPayloadText(event.target.value);
									setFormError('');
								}}
								placeholder={t('templatesPage.createDialog.payloadPlaceholder')}
								className="min-h-[140px] resize-none font-mono text-xs"
							/>
							{formError ? (
								<span className="text-xs text-destructive">{formError}</span>
							) : null}
						</div>
					</div>

					<DialogFooter>
						<Button variant="ghost" onClick={() => handleOpenChange(false)}>
							{t('templatesPage.createDialog.cancel')}
						</Button>
						<Button
							onClick={() => void handleCreate()}
							disabled={!name.trim() || submitting}
						>
							<Plus />
							{submitting
								? t('templatesPage.createDialog.submitting')
								: t('templatesPage.createDialog.submit')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
