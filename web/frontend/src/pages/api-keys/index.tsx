import { Ban, Check, Copy, KeyRound, Plus, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { ApiKey, ApiKeyCreated } from '@/api/platform';
import { platformApi } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Spinner } from '@/components/ui/spinner';
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@/components/ui/table';
import { useTranslation } from '@/i18n/useI18n';
import { copyToClipboard } from '@/utils/common';

/** Shown in the "how to call" card; the real secret replaces the placeholder. */
const CURL_EXAMPLE = `curl -X POST http://localhost:8000/v1/chat/completions \\
  -H "Authorization: Bearer <secret>" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<agent_id>","messages":[{"role":"user","content":"你好"}]}'`;

const PYTHON_EXAMPLE = `from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8000/v1",
    api_key="<secret>",
)

response = client.chat.completions.create(
    model="<agent_id>",
    messages=[{"role": "user", "content": "你好"}],
)
print(response.choices[0].message.content)`;

function formatDateTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { hour12: false });
}

function CodeBlock({ code, label }: { code: string; label: string }) {
	return (
		<div className="flex flex-col gap-y-1.5">
			<span className="text-xs font-medium text-foreground">{label}</span>
			<pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
				{code}
			</pre>
		</div>
	);
}

export default function ApiKeysPage() {
	const { t } = useTranslation();
	const [keys, setKeys] = useState<ApiKey[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [createOpen, setCreateOpen] = useState(false);
	const [name, setName] = useState('');
	const [creating, setCreating] = useState(false);
	const [created, setCreated] = useState<ApiKeyCreated | null>(null);
	const [copied, setCopied] = useState(false);

	const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
	const [revoking, setRevoking] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await platformApi.apiKeys.list();
			setKeys(res.keys);
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		setCopied(false);
	}, [created]);

	const handleCreate = async () => {
		if (!name.trim()) return;
		setCreating(true);
		try {
			const result = await platformApi.apiKeys.create({ name: name.trim() });
			setCreateOpen(false);
			setName('');
			setCreated(result);
			await load();
		} catch (e) {
			toast.error(t('apiKeysPage.loadError', { message: (e as Error).message }));
		} finally {
			setCreating(false);
		}
	};

	const handleRevoke = async () => {
		if (!revokeTarget) return;
		setRevoking(true);
		try {
			await platformApi.apiKeys.revoke(revokeTarget.id);
			setRevokeTarget(null);
			await load();
		} catch (e) {
			toast.error(t('apiKeysPage.loadError', { message: (e as Error).message }));
		} finally {
			setRevoking(false);
		}
	};

	const handleCopy = async () => {
		if (!created) return;
		if (await copyToClipboard(created.secret)) setCopied(true);
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 p-4 pb-2">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<KeyRound className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('apiKeysPage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">{t('apiKeysPage.subtitle')}</span>
				</div>
				<div className="flex items-center gap-x-2">
					<Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('apiKeysPage.refresh')}
					</Button>
					<Button size="sm" onClick={() => setCreateOpen(true)}>
						<Plus />
						{t('apiKeysPage.newKey')}
					</Button>
				</div>
			</div>

			<div className="flex-1 space-y-4 overflow-auto p-4">
				{error ? (
					<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
						{t('apiKeysPage.loadError', { message: error })}
					</div>
				) : null}

				{loading ? (
					<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
						<Spinner />
						{t('apiKeysPage.loading')}
					</div>
				) : keys.length === 0 ? (
					<Empty className="border border-dashed">
						<EmptyHeader>
							<EmptyTitle>{t('apiKeysPage.emptyTitle')}</EmptyTitle>
							<EmptyDescription>{t('apiKeysPage.emptyDescription')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="overflow-hidden rounded-lg border">
						<Table>
							<TableHeader className="bg-muted/50">
								<TableRow className="hover:bg-transparent">
									<TableHead>{t('apiKeysPage.table.name')}</TableHead>
									<TableHead>{t('apiKeysPage.table.prefix')}</TableHead>
									<TableHead>{t('apiKeysPage.table.createdAt')}</TableHead>
									<TableHead>{t('apiKeysPage.table.lastUsed')}</TableHead>
									<TableHead>{t('apiKeysPage.table.status')}</TableHead>
									<TableHead className="text-right">
										{t('apiKeysPage.table.actions')}
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{keys.map((key) => {
									const active = key.revoked === 0;
									return (
										<TableRow key={key.id}>
											<TableCell className="font-medium text-foreground">
												{key.name}
											</TableCell>
											<TableCell className="font-mono text-xs text-muted-foreground">
												{key.prefix}
											</TableCell>
											<TableCell className="whitespace-nowrap text-xs text-muted-foreground">
												{formatDateTime(key.created_at)}
											</TableCell>
											<TableCell className="whitespace-nowrap text-xs text-muted-foreground">
												{key.last_used_at
													? formatDateTime(key.last_used_at)
													: t('apiKeysPage.never')}
											</TableCell>
											<TableCell>
												<Badge
													variant="outline"
													className={
														active
															? 'border-transparent bg-chart-5/15 text-chart-5'
															: 'border-transparent bg-chart-3/15 text-chart-3'
													}
												>
													{active
														? t('apiKeysPage.status.active')
														: t('apiKeysPage.status.revoked')}
												</Badge>
											</TableCell>
											<TableCell className="text-right">
												{active ? (
													<Button
														variant="ghost"
														size="xs"
														className="text-destructive hover:bg-destructive/10 hover:text-destructive"
														onClick={() => setRevokeTarget(key)}
													>
														<Ban />
														{t('apiKeysPage.revoke')}
													</Button>
												) : (
													<span className="text-xs text-muted-foreground">
														—
													</span>
												)}
											</TableCell>
										</TableRow>
									);
								})}
							</TableBody>
						</Table>
					</div>
				)}

				<Card>
					<CardHeader>
						<CardTitle>{t('apiKeysPage.usage.title')}</CardTitle>
						<CardDescription>{t('apiKeysPage.usage.description')}</CardDescription>
					</CardHeader>
					<CardContent className="flex flex-col gap-y-4">
						<CodeBlock code={CURL_EXAMPLE} label={t('apiKeysPage.usage.curl')} />
						<CodeBlock code={PYTHON_EXAMPLE} label={t('apiKeysPage.usage.python')} />
						<p className="text-xs text-muted-foreground">
							{t('apiKeysPage.usage.modelNote')}
						</p>
					</CardContent>
				</Card>
			</div>

			{/* 新建密钥 */}
			<Dialog
				open={createOpen}
				onOpenChange={(open) => {
					setCreateOpen(open);
					if (!open) setName('');
				}}
			>
				<DialogContent>
					<form
						className="flex flex-col gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							void handleCreate();
						}}
					>
						<DialogHeader>
							<DialogTitle>{t('apiKeysPage.createDialog.title')}</DialogTitle>
							<DialogDescription>
								{t('apiKeysPage.createDialog.description')}
							</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col gap-y-2">
							<Label htmlFor="api-key-name">
								{t('apiKeysPage.createDialog.nameLabel')}
							</Label>
							<Input
								id="api-key-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder={t('apiKeysPage.createDialog.namePlaceholder')}
								autoFocus
							/>
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setCreateOpen(false)}
							>
								{t('apiKeysPage.cancel')}
							</Button>
							<Button type="submit" disabled={!name.trim() || creating}>
								{creating ? <Spinner /> : null}
								{creating
									? t('apiKeysPage.createDialog.creating')
									: t('apiKeysPage.createDialog.create')}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* 只显示一次的完整密钥 */}
			<Dialog open={created !== null} onOpenChange={(open) => !open && setCreated(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('apiKeysPage.secretDialog.title')}</DialogTitle>
						<DialogDescription>
							{t('apiKeysPage.secretDialog.description')}
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-y-2">
						<div className="flex items-center gap-x-2">
							<Badge variant="destructive">{t('apiKeysPage.secretDialog.onlyOnce')}</Badge>
						</div>
						<div className="flex items-start gap-x-2">
							<pre className="min-w-0 flex-1 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap text-foreground">
								{created?.secret}
							</pre>
							<Button
								variant="outline"
								size="icon-sm"
								onClick={() => void handleCopy()}
								tooltip={t('apiKeysPage.secretDialog.copy')}
							>
								{copied ? <Check /> : <Copy />}
							</Button>
						</div>
						{copied ? (
							<span className="text-xs text-emerald-600 dark:text-emerald-400">
								{t('apiKeysPage.secretDialog.copied')}
							</span>
						) : null}
					</div>
					<DialogFooter>
						<Button onClick={() => setCreated(null)}>
							{t('apiKeysPage.secretDialog.done')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 撤销确认 */}
			<Dialog
				open={revokeTarget !== null}
				onOpenChange={(open) => !open && setRevokeTarget(null)}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('apiKeysPage.revokeDialog.title')}</DialogTitle>
						<DialogDescription>
							{t('apiKeysPage.revokeDialog.description', {
								name: revokeTarget?.name ?? '',
							})}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setRevokeTarget(null)}
							disabled={revoking}
						>
							{t('apiKeysPage.cancel')}
						</Button>
						<Button
							variant="destructive"
							onClick={() => void handleRevoke()}
							disabled={revoking}
						>
							{revoking ? <Spinner /> : null}
							{revoking
								? t('apiKeysPage.revokeDialog.revoking')
								: t('apiKeysPage.revokeDialog.confirm')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
