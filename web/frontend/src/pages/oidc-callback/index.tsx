import { CircleAlert, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button.tsx';
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from '@/components/ui/card.tsx';
import { client } from '@/api/client.ts';
import { useTranslation } from '@/i18n/useI18n.ts';

/** OIDC 回调落点：后端签发内部令牌后 ?token= 跳回这里。 */
export function OidcCallbackPage() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const [errorMsg, setErrorMsg] = useState('');
	const [verifying, setVerifying] = useState(true);

	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const token = params.get('token');
		const username = params.get('username') ?? '';
		if (!token) {
			setErrorMsg(t('setup.oidcError'));
			setVerifying(false);
			return;
		}
		// 用新令牌问一次 /status，确认有效再落登录态；server_url 维持
		// 用户此前填写值（同源部署为空串），SSO 不改变后端指向。
		client
			.get<{ username: string }>('/platform/auth/status', undefined, {
				baseUrl: localStorage.getItem('server_url') ?? '',
				silent: true,
			})
			.then(() => {
				localStorage.setItem('auth_token', token);
				localStorage.setItem('username', username);
				window.location.assign('/');
			})
			.catch(() => {
				setErrorMsg(t('setup.oidcError'));
				setVerifying(false);
			});
	}, [t]);

	return (
		<div className="flex h-full items-center justify-center">
			<Card className="w-full max-w-sm">
				<CardHeader>
					<CardTitle>SSO</CardTitle>
					<CardDescription>{t('setup.oidcPending')}</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col items-center gap-3">
					{verifying ? (
						<Loader2 className="size-5 animate-spin text-muted-foreground" />
					) : (
						<>
							<CircleAlert className="size-5 text-destructive" />
							<p className="text-sm text-muted-foreground">{errorMsg}</p>
							<Button variant="outline" onClick={() => navigate('/setup')}>
								{t('setup.oidcBack')}
							</Button>
						</>
					)}
				</CardContent>
			</Card>
		</div>
	);
}
