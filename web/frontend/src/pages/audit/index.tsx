import { Download, RefreshCw, ScrollText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { AuditEntry } from '@/api/platform';
import { downloadCsv, platformApi } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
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
import { useTranslation } from '@/i18n/useI18n';

const AUDIT_LIMIT = 200;

const METHOD_STYLES: Record<string, string> = {
	GET: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-300',
	POST: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300',
	PUT: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300',
	PATCH:
		'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300',
	DELETE: 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300',
};

function formatDateTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { hour12: false });
}

function statusClass(status: number): string {
	if (status >= 500) return 'text-red-600 dark:text-red-400';
	if (status >= 400) return 'text-red-600 dark:text-red-400';
	if (status >= 300) return 'text-amber-600 dark:text-amber-400';
	return 'text-emerald-600 dark:text-emerald-400';
}

export default function AuditPage() {
	const { t } = useTranslation();
	const [entries, setEntries] = useState<AuditEntry[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [method, setMethod] = useState('all');
	const [keyword, setKeyword] = useState('');
	const [exporting, setExporting] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await platformApi.audit.list(AUDIT_LIMIT);
			setEntries(res.entries);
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

	const methods = useMemo(
		() => [...new Set(entries.map((entry) => entry.method))].sort(),
		[entries],
	);

	const filtered = useMemo(() => {
		const needle = keyword.trim().toLowerCase();
		return entries.filter((entry) => {
			if (method !== 'all' && entry.method !== method) return false;
			if (needle && !entry.path.toLowerCase().includes(needle)) return false;
			return true;
		});
	}, [entries, method, keyword]);

	const handleExport = async () => {
		setExporting(true);
		try {
			await downloadCsv(
				'/platform/audit/export.csv',
				{
					limit: '1000',
					...(method !== 'all' ? { method } : {}),
					...(keyword.trim() ? { q: keyword.trim() } : {}),
				},
				'audit-log.csv',
			);
			toast.success(t('auditPage.exportSuccess'));
		} catch (e) {
			toast.error(t('auditPage.exportFailed', { message: (e as Error).message }));
		} finally {
			setExporting(false);
		}
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 p-4 pb-2">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<ScrollText className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('auditPage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">{t('auditPage.subtitle')}</span>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('auditPage.refresh')}
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={exporting}
						onClick={() => void handleExport()}
					>
						<Download />
						{t('auditPage.exportCsv')}
					</Button>
				</div>
			</div>

			<div className="flex-1 space-y-4 overflow-auto p-4">
				<div className="flex flex-wrap items-center gap-2">
					<Select value={method} onValueChange={setMethod}>
						<SelectTrigger size="sm" className="w-36">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">{t('auditPage.allMethods')}</SelectItem>
							{methods.map((item) => (
								<SelectItem key={item} value={item}>
									{item}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Input
						value={keyword}
						onChange={(event) => setKeyword(event.target.value)}
						placeholder={t('auditPage.searchPlaceholder')}
						className="h-7 w-64 text-xs"
					/>
					<span className="text-xs text-muted-foreground">
						{t('auditPage.count', { count: filtered.length })}
					</span>
				</div>

				{error ? (
					<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
						{t('auditPage.loadError', { message: error })}
					</div>
				) : null}

				{loading ? (
					<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
						<Spinner />
						{t('auditPage.loading')}
					</div>
				) : filtered.length === 0 ? (
					<Empty className="border border-dashed">
						<EmptyHeader>
							<EmptyTitle>{t('auditPage.emptyTitle')}</EmptyTitle>
							<EmptyDescription>{t('auditPage.emptyDescription')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="overflow-hidden rounded-lg border">
						<Table>
							<TableHeader className="bg-muted/50">
								<TableRow className="hover:bg-transparent">
									<TableHead className="w-44">{t('auditPage.table.time')}</TableHead>
									<TableHead className="w-40">{t('auditPage.table.user')}</TableHead>
									<TableHead className="w-20">{t('auditPage.table.method')}</TableHead>
									<TableHead>{t('auditPage.table.path')}</TableHead>
									<TableHead className="w-20 text-right">
										{t('auditPage.table.status')}
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{filtered.map((entry) => (
									<TableRow key={entry.id}>
										<TableCell className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
											{formatDateTime(entry.created_at)}
										</TableCell>
										<TableCell className="max-w-40 truncate font-mono text-xs text-foreground">
											{entry.user_id || '—'}
										</TableCell>
										<TableCell>
											<Badge
												variant="outline"
												className={METHOD_STYLES[entry.method] ?? undefined}
											>
												{entry.method}
											</Badge>
										</TableCell>
										<TableCell className="max-w-md font-mono text-xs break-all whitespace-normal text-foreground">
											{entry.path}
										</TableCell>
										<TableCell
											className={`text-right font-mono text-xs tabular-nums ${statusClass(entry.status)}`}
										>
											{entry.status}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</div>
		</div>
	);
}
