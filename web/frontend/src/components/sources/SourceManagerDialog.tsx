import { Pencil, PlusCircle, Plug, Trash2, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { sourcesApi } from '@/api/sources';
import type { SourceItem, SourceKind } from '@/api/sources';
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
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from '@/components/ui/empty';
import {
	Field,
	FieldContent,
	FieldDescription,
	FieldError,
	FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useTranslation } from '@/i18n/useI18n';

const SLUG_PATTERN = /^[a-z0-9_-]{1,64}$/;

/** 清单格式示例仅作展示，不随语言变化。 */
const MANIFEST_EXAMPLE: Record<SourceKind, string> = {
	mcp: '{"items":[{"name","display_name","description","url","transport"}]}',
	skill: '{"items":[{"name","display_name","description","download_url"}]}',
};

interface FormState {
	name: string;
	display_name: string;
	url: string;
	headers: string;
	enabled: boolean;
}

interface FormErrors {
	name?: string;
	display_name?: string;
	url?: string;
	headers?: string;
}

const EMPTY_FORM: FormState = {
	name: '',
	display_name: '',
	url: '',
	headers: '',
	enabled: true,
};

interface Props {
	kind: SourceKind;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

/**
 * 管理员维护某一类来源（MCP 或技能）的对话框。
 *
 * 列表与表单共用同一个 Dialog，避免叠两层弹层；删除确认单独一层。
 */
export function SourceManagerDialog({ kind, open, onOpenChange }: Props) {
	const { t } = useTranslation();
	const [sources, setSources] = useState<SourceItem[]>([]);
	const [loading, setLoading] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	const [mode, setMode] = useState<'list' | 'form'>('list');
	const [editing, setEditing] = useState<SourceItem | null>(null);
	const [form, setForm] = useState<FormState>(EMPTY_FORM);
	const [errors, setErrors] = useState<FormErrors>({});
	const [saving, setSaving] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<SourceItem | null>(null);
	const [deleting, setDeleting] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		setLoadFailed(false);
		try {
			setSources(await sourcesApi.list(kind));
		} catch {
			// 请求失败已由 client 统一 toast，这里只标记状态。
			setLoadFailed(true);
		} finally {
			setLoading(false);
		}
	}, [kind]);

	useEffect(() => {
		if (!open) return;
		setMode('list');
		setEditing(null);
		setForm(EMPTY_FORM);
		setErrors({});
		void load();
	}, [open, load]);

	const openCreate = () => {
		setEditing(null);
		setForm(EMPTY_FORM);
		setErrors({});
		setMode('form');
	};

	const openEdit = (source: SourceItem) => {
		setEditing(source);
		setForm({
			name: source.name,
			display_name: source.display_name,
			url: source.url,
			headers:
				source.headers && Object.keys(source.headers).length > 0
					? JSON.stringify(source.headers, null, 2)
					: '',
			enabled: source.enabled,
		});
		setErrors({});
		setMode('form');
	};

	const validate = (): FormErrors => {
		const next: FormErrors = {};

		const name = form.name.trim();
		if (!name) next.name = t('sources.errorNameRequired');
		else if (!SLUG_PATTERN.test(name)) next.name = t('sources.errorNameFormat');

		if (!form.display_name.trim()) next.display_name = t('sources.errorDisplayNameRequired');

		const url = form.url.trim();
		if (!url) {
			next.url = t('sources.errorUrlRequired');
		} else {
			try {
				const parsed = new URL(url);
				if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
					next.url = t('sources.errorUrlInvalid');
				}
			} catch {
				next.url = t('sources.errorUrlInvalid');
			}
		}

		const headers = form.headers.trim();
		if (headers) {
			try {
				const parsed: unknown = JSON.parse(headers);
				if (
					!parsed ||
					typeof parsed !== 'object' ||
					Array.isArray(parsed) ||
					Object.values(parsed).some((value) => typeof value !== 'string')
				) {
					next.headers = t('sources.errorHeadersInvalid');
				}
			} catch {
				next.headers = t('sources.errorHeadersInvalid');
			}
		}

		return next;
	};

	const handleSubmit = async () => {
		const next = validate();
		setErrors(next);
		if (Object.keys(next).length > 0) return;

		const headers = form.headers.trim()
			? (JSON.parse(form.headers) as Record<string, string>)
			: {};

		setSaving(true);
		try {
			if (editing) {
				await sourcesApi.update(editing.id, {
					display_name: form.display_name.trim(),
					url: form.url.trim(),
					headers,
					enabled: form.enabled,
				});
				toast.success(t('sources.updated'));
			} else {
				await sourcesApi.create({
					kind,
					name: form.name.trim(),
					display_name: form.display_name.trim(),
					url: form.url.trim(),
					headers,
					enabled: form.enabled,
				});
				toast.success(t('sources.created'));
			}
			setMode('list');
			setEditing(null);
			await load();
		} catch {
			// 请求失败已由 client 统一 toast，保留表单以便修改后重试。
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async () => {
		if (!deleteTarget) return;
		setDeleting(true);
		try {
			await sourcesApi.remove(deleteTarget.id);
			toast.success(t('sources.deleted'));
			setDeleteTarget(null);
			await load();
		} catch {
			// 请求失败已由 client 统一 toast。
		} finally {
			setDeleting(false);
		}
	};

	const kindLabel = t(`sources.kinds.${kind}`);

	const renderList = () => (
		<div className="flex flex-col gap-3">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0 rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
					<div className="mb-1 font-medium text-foreground">
						{t('sources.manifestFormat')}
					</div>
					<code className="block break-all font-mono">{MANIFEST_EXAMPLE[kind]}</code>
				</div>
				<Button size="sm" onClick={openCreate}>
					<PlusCircle />
					{t('sources.add')}
				</Button>
			</div>

			<div className="max-h-[45vh] overflow-y-auto pr-1">
				{loading ? (
					<div className="flex justify-center py-8">
						<Spinner />
					</div>
				) : loadFailed ? (
					<Empty className="border-none py-8">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<TriangleAlert />
							</EmptyMedia>
							<EmptyTitle>{t('sources.loadFailedTitle')}</EmptyTitle>
							<EmptyDescription>{t('sources.loadFailedDescription')}</EmptyDescription>
						</EmptyHeader>
						<EmptyContent>
							<Button variant="outline" size="sm" onClick={() => void load()}>
								{t('sources.retry')}
							</Button>
						</EmptyContent>
					</Empty>
				) : sources.length === 0 ? (
					<Empty className="border-none py-8">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Plug />
							</EmptyMedia>
							<EmptyTitle>{t('sources.emptyTitle')}</EmptyTitle>
							<EmptyDescription>{t('sources.emptyDescription')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="flex flex-col">
						{sources.map((source) => (
							<div
								key={source.id}
								className="flex items-start gap-3 border-b py-2.5 last:border-b-0"
							>
								<div className="flex min-w-0 flex-1 flex-col gap-1">
									<div className="flex min-w-0 items-center gap-2">
										<span className="truncate text-sm font-medium">
											{source.display_name}
										</span>
										<span className="truncate font-mono text-[11px] text-muted-foreground">
											{source.name}
										</span>
										<Badge
											variant={source.enabled ? 'default' : 'secondary'}
											className="shrink-0"
										>
											{t(
												source.enabled
													? 'sources.enabledBadge'
													: 'sources.disabledBadge',
											)}
										</Badge>
									</div>
									<span
										className="truncate font-mono text-xs text-muted-foreground"
										title={source.url}
									>
										{source.url}
									</span>
								</div>
								<div className="flex shrink-0 items-center gap-1">
									<Button
										size="icon-sm"
										variant="ghost"
										className="text-muted-foreground"
										onClick={() => openEdit(source)}
										title={t('common.edit')}
									>
										<Pencil />
									</Button>
									<Button
										size="icon-sm"
										variant="ghost"
										className="text-muted-foreground"
										onClick={() => setDeleteTarget(source)}
										title={t('common.delete')}
									>
										<Trash2 />
									</Button>
								</div>
							</div>
						))}
					</div>
				)}
			</div>
		</div>
	);

	const renderForm = () => (
		<div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto pr-1">
			<Field data-invalid={Boolean(errors.name)}>
				<FieldContent>
					<FieldLabel htmlFor="source-name">{t('sources.name')}</FieldLabel>
					<FieldDescription>{t('sources.nameHint')}</FieldDescription>
				</FieldContent>
				<Input
					id="source-name"
					value={form.name}
					disabled={Boolean(editing)}
					aria-invalid={errors.name ? true : undefined}
					placeholder="my-source"
					onChange={(e) => setForm({ ...form, name: e.target.value })}
				/>
				{errors.name && <FieldError>{errors.name}</FieldError>}
			</Field>

			<Field data-invalid={Boolean(errors.display_name)}>
				<FieldContent>
					<FieldLabel htmlFor="source-display-name">
						{t('sources.displayName')}
					</FieldLabel>
				</FieldContent>
				<Input
					id="source-display-name"
					value={form.display_name}
					aria-invalid={errors.display_name ? true : undefined}
					onChange={(e) => setForm({ ...form, display_name: e.target.value })}
				/>
				{errors.display_name && <FieldError>{errors.display_name}</FieldError>}
			</Field>

			<Field data-invalid={Boolean(errors.url)}>
				<FieldContent>
					<FieldLabel htmlFor="source-url">{t('sources.url')}</FieldLabel>
					<FieldDescription>{t('sources.urlHint')}</FieldDescription>
				</FieldContent>
				<Input
					id="source-url"
					value={form.url}
					aria-invalid={errors.url ? true : undefined}
					placeholder="https://example.com/manifest.json"
					onChange={(e) => setForm({ ...form, url: e.target.value })}
				/>
				{errors.url && <FieldError>{errors.url}</FieldError>}
			</Field>

			<Field data-invalid={Boolean(errors.headers)}>
				<FieldContent>
					<FieldLabel htmlFor="source-headers">{t('sources.headers')}</FieldLabel>
					<FieldDescription>{t('sources.headersHint')}</FieldDescription>
				</FieldContent>
				<Textarea
					id="source-headers"
					className="min-h-24 font-mono text-xs"
					value={form.headers}
					aria-invalid={errors.headers ? true : undefined}
					placeholder={'{"X-Api-Key":"..."}'}
					onChange={(e) => setForm({ ...form, headers: e.target.value })}
				/>
				{errors.headers && <FieldError>{errors.headers}</FieldError>}
			</Field>

			<div className="flex items-center justify-between gap-3">
				<div className="flex min-w-0 flex-col gap-1">
					<Label htmlFor="source-enabled">{t('sources.enabled')}</Label>
					<p className="text-sm text-muted-foreground">{t('sources.enabledHint')}</p>
				</div>
				<Switch
					id="source-enabled"
					checked={form.enabled}
					onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
				/>
			</div>
		</div>
	);

	return (
		<>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (!next) setDeleteTarget(null);
					onOpenChange(next);
				}}
			>
				<DialogContent className="sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>
							{mode === 'form'
								? t(editing ? 'sources.editTitle' : 'sources.createTitle')
								: t('sources.title')}
						</DialogTitle>
						<DialogDescription>
							{mode === 'form'
								? t('sources.formDescription')
								: t('sources.description', { kind: kindLabel })}
						</DialogDescription>
					</DialogHeader>

					{mode === 'form' ? renderForm() : renderList()}

					<DialogFooter>
						{mode === 'form' ? (
							<>
								<Button
									variant="ghost"
									disabled={saving}
									onClick={() => {
										setMode('list');
										setEditing(null);
									}}
								>
									{t('common.cancel')}
								</Button>
								<Button disabled={saving} onClick={() => void handleSubmit()}>
									{saving && <Spinner />}
									{t(editing ? 'common.save' : 'common.create')}
								</Button>
							</>
						) : (
							<Button variant="ghost" onClick={() => onOpenChange(false)}>
								{t('common.close')}
							</Button>
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<Dialog
				open={deleteTarget !== null}
				onOpenChange={(next) => {
					if (!next) setDeleteTarget(null);
				}}
			>
				<DialogContent className="sm:max-w-sm">
					<DialogHeader>
						<DialogTitle>
							{t('sources.deleteTitle', {
								name: deleteTarget?.display_name ?? '',
							})}
						</DialogTitle>
						<DialogDescription>{t('sources.deleteDescription')}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="ghost"
							disabled={deleting}
							onClick={() => setDeleteTarget(null)}
						>
							{t('common.cancel')}
						</Button>
						<Button
							variant="destructive"
							disabled={deleting}
							onClick={() => void handleDelete()}
						>
							{deleting && <Spinner />}
							{t('common.delete')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
