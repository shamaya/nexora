import { CircleAlert, KeyRound, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { healthApi } from '@/api';
import { ApiError, client, TIMEOUT_STATUS } from '@/api/client.ts';
import type { HealthResponse } from '@/api/types.ts';
import { Alert, AlertDescription } from '@/components/ui/alert.tsx';
import { Button } from '@/components/ui/button.tsx';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card.tsx';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field.tsx';
import { Input } from '@/components/ui/input.tsx';
import { useTranslation } from '@/i18n/useI18n.ts';
import { formatApiErrorForAlert } from '@/lib/api-error.ts';
import { cn, validatePassword } from '@/lib/utils.ts';

interface Props {
	onComplete: () => void;
	className?: string;
}

/** Pull the failing subsystem names out of a 503 body, if it is a health report. */
function notReadyComponents(detail: string): string {
	try {
		const body = JSON.parse(detail) as HealthResponse;
		return Object.entries(body.components ?? {})
			.filter(([, status]) => status === 'not_ready')
			.map(([name]) => name)
			.join(', ');
	} catch {
		return '';
	}
}

export const SetupPage = ({ onComplete, className }: Props) => {
	const { t } = useTranslation();
	const [url, setUrl] = useState(() => localStorage.getItem('server_url') ?? '');
	const [username, setUsername] = useState(() => localStorage.getItem('username') ?? '');
	const [password, setPassword] = useState('');
	const [checking, setChecking] = useState(false);
	const [errorMsg, setErrorMsg] = useState('');
	const [oidcEnabled, setOidcEnabled] = useState(false);

	// OIDC 回调失败会带 ?error= 回到本页；SSO 按钮显隐取决于后端配置。
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const error = params.get('error');
		if (error) {
			setErrorMsg(t('setup.oidcError'));
			window.history.replaceState(null, '', window.location.pathname);
		}
		const base = (localStorage.getItem('server_url') ?? '').trim().replace(/\/+$/, '');
		client
			.get<{ oidc: boolean }>('/platform/auth/providers', undefined, {
				baseUrl: base,
				silent: true,
			})
			.then((res) => setOidcEnabled(Boolean(res.oidc)))
			.catch(() => setOidcEnabled(false));
	}, [t]);

	// SSO 跳转地址跟随用户填写的服务器地址（空 = 同源）。
	const ssoHref = `${url.trim().replace(/\/+$/, '')}/platform/auth/oidc/login`;

	const describeFailure = (e: unknown): string => {
		if (e instanceof ApiError) {
			// Status 0 means the request never reached a server at all.
			if (e.status === 0) return t('setup.errorUnreachable');
			if (e.status === TIMEOUT_STATUS) return t('setup.errorTimeout');
			// Something answered, but it has no /health — wrong address, or
			// a backend too old to have one.
			if (e.status === 404) return t('setup.errorNotAgentScope');
			if (e.status === 401) return t('setup.errorBadCredentials');
			if (e.status === 422) return t('setup.errorUnauthorized');
			if (e.status === 503) {
				const down = notReadyComponents(e.detail);
				return down ? `${t('setup.errorNotReady')}\n${down}` : t('setup.errorNotReady');
			}
		}
		// A 200 whose body will not parse as JSON: an SPA dev server or a
		// catch-all proxy answering with HTML, not our backend.
		if (e instanceof SyntaxError) return t('setup.errorNotAgentScope');
		return formatApiErrorForAlert(e);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmedUrl = url.trim().replace(/\/+$/, '');
		const trimmedName = username.trim();

		const err = validatePassword(password);
		if (err) {
			setErrorMsg(err);
			return;
		}

		setChecking(true);
		setErrorMsg('');
		try {
			// Persist only after the backend confirms both the address and
			// the username work, so a failed attempt cannot leave the app
			// holding a config that sends every later page into errors.
			const health = (await healthApi.check(
				trimmedUrl,
				trimmedName,
			)) as Partial<HealthResponse>;
			// Valid JSON that is not a health report means the address points
			// at some other service that happens to answer 200.
			if (typeof health.version !== 'string' || !health.components) {
				setErrorMsg(t('setup.errorNotAgentScope'));
				return;
			}
			// 首次连接 = 注册（设密码）；之后都是登录换令牌。
			// 只有 /platform/auth/* 是公开接口，所以这两步不需要已有令牌。
			const status = await client.get<{ configured: boolean }>(
				'/platform/auth/status',
				undefined,
				{ baseUrl: trimmedUrl, userId: trimmedName, silent: true },
			);
			const auth = await client.post<{ token: string }>(
				status.configured ? '/platform/auth/login' : '/platform/auth/register',
				{ username: trimmedName, password },
				undefined,
				{ baseUrl: trimmedUrl, userId: trimmedName, silent: true },
			);
			localStorage.setItem('auth_token', auth.token);
			localStorage.setItem('server_url', trimmedUrl);
			localStorage.setItem('username', trimmedName);
			onComplete();
		} catch (err) {
			setErrorMsg(describeFailure(err));
		} finally {
			setChecking(false);
		}
	};

	return (
		<div className="flex items-center justify-center h-full">
			<div className={cn('flex flex-col gap-6 w-full max-w-sm', className)}>
				<Card>
					<CardHeader>
						<CardTitle>{t('setup.title')}</CardTitle>
						<CardDescription>{t('setup.description')}</CardDescription>
					</CardHeader>
					<CardContent>
		<form onSubmit={handleSubmit}>
							<FieldGroup>
								<Field>
									<FieldLabel htmlFor="server-url-input">
										{t('setup.serverUrl')}
									</FieldLabel>
									<Input
										id="server-url-input"
										type="url"
										placeholder={t('setup.serverUrlPlaceholder')}
										value={url}
										onChange={(e) => setUrl(e.target.value)}
									/>
									<FieldDescription>
										{t('setup.serverUrlHint')}
									</FieldDescription>
								</Field>
								<Field>
									<FieldLabel htmlFor="username-input">
										{t('setup.username')}
									</FieldLabel>
									<Input
										id="username-input"
										type="text"
										placeholder={t('setup.usernamePlaceholder')}
										value={username}
										onChange={(e) => setUsername(e.target.value)}
										required
									/>
								</Field>
								<Field>
									<FieldLabel htmlFor="password-input">
										{t('setup.password')}
									</FieldLabel>
									<Input
										id="password-input"
										type="password"
										autoComplete="current-password"
										placeholder={t('setup.passwordPlaceholder')}
										value={password}
										onChange={(e) => setPassword(e.target.value)}
										required
									/>
									<FieldDescription>{t('setup.passwordHint')}</FieldDescription>
								</Field>
								{errorMsg && (
									<Alert variant="destructive">
										<CircleAlert />
										{/* The failing-component list is appended on its
										    own line, so newlines have to survive. */}
										<AlertDescription className="whitespace-pre-wrap">
											{errorMsg}
										</AlertDescription>
									</Alert>
								)}
								<Field>
									<Button type="submit" className="w-full" disabled={checking}>
										{checking && <Loader2 className="size-3.5 animate-spin" />}
										{checking ? t('setup.checking') : t('setup.submit')}
									</Button>
								</Field>
							</FieldGroup>
						</form>
						{oidcEnabled ? (
							<div className="mt-4 flex items-center gap-3">
								<div className="h-px flex-1 bg-border" />
								<span className="text-xs text-muted-foreground">SSO</span>
								<div className="h-px flex-1 bg-border" />
							</div>
						) : null}
						{oidcEnabled ? (
							<a href={ssoHref} className="mt-4 block">
								<Button type="button" variant="outline" className="w-full">
									<KeyRound />
									{t('setup.ssoLogin')}
								</Button>
							</a>
						) : null}
					</CardContent>
				</Card>
				<FieldDescription className="px-6 text-center">{t('setup.hint')}</FieldDescription>
			</div>
		</div>
	);
};
