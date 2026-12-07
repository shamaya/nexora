import { CircleCheck, CircleX, PlugZap, Save } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { AuthSettings, AuthSettingsTestResult } from '@/api/platform';
import { platformApi } from '@/api/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useTranslation } from '@/i18n/useI18n';

type Provider = 'oidc' | 'ldap' | 'jwt';

interface FieldDef {
	name: string;
	/** 敏感值只提交新值，库中已有值不回显。 */
	sensitive?: boolean;
}

interface FormState {
	enabled: boolean;
	fields: Record<string, string>;
	secrets: Record<string, string>;
	clear: Record<string, boolean>;
}

const PROVIDERS: Array<{ id: Provider; fields: FieldDef[] }> = [
	{
		id: 'oidc',
		fields: [
			{ name: 'issuer' },
			{ name: 'client_id' },
			{ name: 'client_secret', sensitive: true },
			{ name: 'scopes' },
			{ name: 'redirect_uri' },
			{ name: 'frontend_redirect' },
		],
	},
	{
		id: 'ldap',
		fields: [
			{ name: 'url' },
			{ name: 'base_dn' },
			{ name: 'bind_template' },
			{ name: 'bind_password', sensitive: true },
			{ name: 'timeout' },
		],
	},
	{
		id: 'jwt',
		fields: [
			{ name: 'jwks_url' },
			{ name: 'secret', sensitive: true },
			{ name: 'issuer' },
			{ name: 'audience' },
			{ name: 'claim' },
		],
	},
];

function buildForm(settings: AuthSettings): Record<Provider, FormState> {
	const out = {} as Record<Provider, FormState>;
	for (const provider of PROVIDERS) {
		const raw = settings[provider.id] as unknown as Record<string, unknown>;
		const form: FormState = { enabled: Boolean(raw.enabled), fields: {}, secrets: {}, clear: {} };
		for (const field of provider.fields) {
			if (field.sensitive) {
				form.secrets[field.name] = '';
				form.clear[field.name] = false;
			} else {
				form.fields[field.name] = String(raw[field.name] ?? '');
			}
		}
		out[provider.id] = form;
	}
	return out;
}

function sourceLabel(source: Record<string, 'db' | 'env'>): 'db' | 'env' {
	return Object.values(source).some((value) => value === 'db') ? 'db' : 'env';
}

export function AuthSection() {
	const { t } = useTranslation();

	const [settings, setSettings] = useState<AuthSettings | null>(null);
	const [form, setForm] = useState<Record<Provider, FormState> | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState<Provider | null>(null);
	const [testing, setTesting] = useState<Provider | null>(null);
	const [saved, setSaved] = useState<Provider | null>(null);
	const [testResults, setTestResults] = useState<
		Partial<Record<Provider, AuthSettingsTestResult>>
	>({});

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await platformApi.authSettings.get();
			setSettings(res);
			setForm(buildForm(res));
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

	const patchField = (provider: Provider, name: string, value: string) => {
		setForm((prev) =>
			prev
				? {
						...prev,
						[provider]: {
							...prev[provider],
							fields: { ...prev[provider].fields, [name]: value },
						},
					}
				: prev,
		);
		setSaved(null);
	};

	const patchSecret = (provider: Provider, name: string, value: string) => {
		setForm((prev) =>
			prev
				? {
						...prev,
						[provider]: {
							...prev[provider],
							secrets: { ...prev[provider].secrets, [name]: value },
							// 重新输入即视为不删除
							clear: { ...prev[provider].clear, [name]: false },
						},
					}
				: prev,
		);
		setSaved(null);
	};

	const toggleClear = (provider: Provider, name: string, checked: boolean) => {
		setForm((prev) =>
			prev
				? {
						...prev,
						[provider]: {
							...prev[provider],
							clear: { ...prev[provider].clear, [name]: checked },
							secrets: { ...prev[provider].secrets, [name]: '' },
						},
					}
				: prev,
		);
		setSaved(null);
	};

	const toggleEnabled = (provider: Provider, checked: boolean) => {
		setForm((prev) =>
			prev ? { ...prev, [provider]: { ...prev[provider], enabled: checked } } : prev,
		);
		setSaved(null);
	};

	const handleSave = async (provider: Provider) => {
		if (!form) return;
		const defs = PROVIDERS.find((item) => item.id === provider)?.fields ?? [];
		const current = form[provider];
		const block: Record<string, unknown> = { enabled: current.enabled };
		for (const field of defs) {
			if (field.sensitive) {
				if (current.clear[field.name]) block[`clear_${field.name}`] = true;
				const value = current.secrets[field.name]?.trim();
				if (value) block[field.name] = value;
			} else {
				block[field.name] = current.fields[field.name] ?? '';
			}
		}
		setSaving(provider);
		try {
			const res = await platformApi.authSettings.save({ [provider]: block });
			setSettings(res);
			setForm(buildForm(res));
			setSaved(provider);
			setError(null);
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setSaving(null);
		}
	};

	const handleTest = async (provider: Provider) => {
		setTesting(provider);
		try {
			const res = await platformApi.authSettings.test(provider);
			setTestResults((prev) => ({ ...prev, [provider]: res }));
		} catch (e) {
			setTestResults((prev) => ({
				...prev,
				[provider]: { ok: false, message: (e as Error).message },
			}));
		} finally {
			setTesting(null);
		}
	};

	if (loading) {
		return (
			<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
				<Spinner />
				{t('settingsPage.loading')}
			</div>
		);
	}

	if (!form || !settings) {
		return (
			<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
				{t('settingsPage.loadError', { message: error ?? '' })}
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<p className="text-xs text-muted-foreground">{t('settingsPage.auth.description')}</p>

			{error ? (
				<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
					{t('settingsPage.loadError', { message: error })}
				</div>
			) : null}

			<div className="grid gap-4 xl:grid-cols-3">
				{PROVIDERS.map((provider) => {
					const current = form[provider.id];
					const meta = settings[provider.id] as unknown as Record<string, unknown>;
					const result = testResults[provider.id];
					return (
						<Card key={provider.id} size="sm">
							<CardHeader>
								<div className="flex items-start justify-between gap-2">
									<div className="space-y-1">
										<CardTitle>{t(`settingsPage.auth.${provider.id}.title`)}</CardTitle>
										<CardDescription className="text-xs">
											{t(`settingsPage.auth.${provider.id}.description`)}
										</CardDescription>
									</div>
									<Switch
										checked={current.enabled}
										onCheckedChange={(checked) =>
											toggleEnabled(provider.id, checked)
										}
										aria-label={t('settingsPage.auth.enable')}
									/>
								</div>
							</CardHeader>
							<CardContent className="space-y-3">
								<div className="flex items-center gap-2">
									<Badge variant={current.enabled ? 'default' : 'secondary'}>
										{current.enabled
											? t('settingsPage.auth.enabled')
											: t('settingsPage.auth.disabled')}
									</Badge>
									<Badge variant="outline">
										{t(
											`settingsPage.auth.source.${sourceLabel(
												settings[provider.id].source,
											)}`,
										)}
									</Badge>
								</div>

								{provider.fields.map((field) => {
									const id = `auth-${provider.id}-${field.name}`;
									const label = t(
										`settingsPage.auth.${provider.id}.fields.${field.name}`,
									);
									if (field.sensitive) {
										const hasValue = Boolean(meta[`has_${field.name}`]);
										const clearing = current.clear[field.name];
										return (
											<div key={field.name} className="flex flex-col gap-y-1.5">
												<div className="flex items-center justify-between">
													<Label htmlFor={id}>{label}</Label>
													{hasValue ? (
														<Badge variant="secondary">
															{t('settingsPage.auth.secretSet')}
														</Badge>
													) : null}
												</div>
												<Input
													id={id}
													type="password"
													autoComplete="new-password"
													value={current.secrets[field.name] ?? ''}
													disabled={clearing}
													placeholder={
														hasValue
															? t('settingsPage.auth.secretKeep')
															: t('settingsPage.auth.secretEmpty')
													}
													onChange={(event) =>
														patchSecret(
															provider.id,
															field.name,
															event.target.value,
														)
													}
													className="font-mono text-xs"
												/>
												{hasValue ? (
													<label className="flex items-center gap-x-2 text-xs text-muted-foreground">
														<Checkbox
															checked={clearing}
															onCheckedChange={(checked) =>
																toggleClear(
																	provider.id,
																	field.name,
																	checked === true,
																)
															}
														/>
														{t('settingsPage.auth.secretClear')}
													</label>
												) : null}
											</div>
										);
									}
									return (
										<div key={field.name} className="flex flex-col gap-y-1.5">
											<Label htmlFor={id}>{label}</Label>
											<Input
												id={id}
												value={current.fields[field.name] ?? ''}
												onChange={(event) =>
													patchField(
														provider.id,
														field.name,
														event.target.value,
													)
												}
												className="font-mono text-xs"
											/>
										</div>
									);
								})}

								<div className="flex flex-wrap items-center gap-2 pt-1">
									<Button
										size="sm"
										disabled={saving === provider.id}
										onClick={() => void handleSave(provider.id)}
									>
										{saving === provider.id ? <Spinner /> : <Save />}
										{saving === provider.id
											? t('settingsPage.auth.saving')
											: t('settingsPage.auth.save')}
									</Button>
									<Button
										size="sm"
										variant="outline"
										disabled={testing === provider.id}
										onClick={() => void handleTest(provider.id)}
									>
										{testing === provider.id ? <Spinner /> : <PlugZap />}
										{t('settingsPage.auth.test')}
									</Button>
									{saved === provider.id ? (
										<span className="text-xs text-emerald-600 dark:text-emerald-400">
											{t('settingsPage.auth.saved')}
										</span>
									) : null}
								</div>

								<p className="text-xs text-muted-foreground">
									{t('settingsPage.auth.testHint')}
								</p>

								{result ? (
									<div
										className={
											result.ok
												? 'flex items-start gap-x-2 rounded-md border border-emerald-200 bg-emerald-50 p-2 text-xs text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300'
												: 'flex items-start gap-x-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-destructive dark:border-red-900 dark:bg-red-950'
										}
									>
										{result.ok ? (
											<CircleCheck className="mt-0.5 size-3.5 shrink-0" />
										) : (
											<CircleX className="mt-0.5 size-3.5 shrink-0" />
										)}
										<span className="break-all">{result.message}</span>
									</div>
								) : null}
							</CardContent>
						</Card>
					);
				})}
			</div>
		</div>
	);
}
