import { Plus, RefreshCw, Trash2, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type { AuthAccount, Member, MemberRole, WhoAmI } from '@/api/platform';
import { platformApi } from '@/api/platform';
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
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
import { useTranslation } from '@/i18n/useI18n';
import { validatePassword } from '@/lib/utils.ts';

const ROLES: MemberRole[] = ['owner', 'admin', 'developer', 'viewer'];

function roleVariant(role: MemberRole): 'default' | 'secondary' | 'outline' {
	if (role === 'owner') return 'default';
	if (role === 'admin') return 'secondary';
	return 'outline';
}

function formatDateTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { hour12: false });
}

export default function MembersPage() {
	const { t } = useTranslation();
	const [members, setMembers] = useState<Member[]>([]);
	const [me, setMe] = useState<WhoAmI | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const [createOpen, setCreateOpen] = useState(false);
	const [formUserId, setFormUserId] = useState('');
	const [formName, setFormName] = useState('');
	const [formRole, setFormRole] = useState<MemberRole>('developer');
	const [creating, setCreating] = useState(false);

	const [pendingId, setPendingId] = useState<string | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<Member | null>(null);
	const [deleting, setDeleting] = useState(false);

	/** 为成员开通/重置登录账号。 */
	const [provisionTarget, setProvisionTarget] = useState<Member | null>(null);
	const [provisionPassword, setProvisionPassword] = useState('');
	const [provisioning, setProvisioning] = useState(false);

	/** Login accounts. Only an admin can list them; others simply see none. */
	const [accounts, setAccounts] = useState<AuthAccount[]>([]);
	const [newAccount, setNewAccount] = useState('');
	const [newAccountPassword, setNewAccountPassword] = useState('');
	const [creatingAccount, setCreatingAccount] = useState(false);
	const [resetTarget, setResetTarget] = useState<string | null>(null);
	const [resetPassword, setResetPassword] = useState('');
	const [resetting, setResetting] = useState(false);
	const [accountToDelete, setAccountToDelete] = useState<AuthAccount | null>(null);
	const [deletingAccount, setDeletingAccount] = useState(false);
	const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
	const [currentPassword, setCurrentPassword] = useState('');
	const [nextPassword, setNextPassword] = useState('');
	const [savingPassword, setSavingPassword] = useState(false);

	/** 操作类错误统一走 toast，避免对话框挡住的页面顶部横幅被忽略。 */
	const notifyActionError = useCallback(
		(message: string) => {
			toast.error(t('membersPage.loadError', { message }));
		},
		[t],
	);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const [memberRes, meRes] = await Promise.all([
				platformApi.members.list(),
				platformApi.members.me(),
			]);
			setMembers(memberRes.members);
			setMe(meRes);
			setError(null);
			try {
				const accountRes = await platformApi.auth.accounts();
				setAccounts(accountRes.users);
			} catch {
				// 非管理员看不到账号列表，保持为空即可。
				setAccounts([]);
			}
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
		setFormUserId('');
		setFormName('');
		setFormRole('developer');
	};

	const handleCreate = async () => {
		if (!formUserId.trim()) return;
		setCreating(true);
		try {
			await platformApi.members.create({
				user_id: formUserId.trim(),
				name: formName.trim() || undefined,
				role: formRole,
			});
			setCreateOpen(false);
			resetForm();
			await load();
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setCreating(false);
		}
	};

	const handleRoleChange = async (member: Member, role: MemberRole) => {
		setPendingId(member.id);
		try {
			await platformApi.members.update(member.id, { role });
			setMembers((prev) =>
				prev.map((item) => (item.id === member.id ? { ...item, role } : item)),
			);
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setPendingId(null);
		}
	};

	const handleDelete = async () => {
		if (!deleteTarget) return;
		setDeleting(true);
		try {
			await platformApi.members.remove(deleteTarget.id);
			setDeleteTarget(null);
			await load();
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setDeleting(false);
		}
	};

	const handleCreateAccount = async () => {
		const username = newAccount.trim();
		if (!username) {
			notifyActionError(t('membersPage.accounts.invalid'));
			return;
		}
		const passErr = validatePassword(newAccountPassword);
		if (passErr) {
			notifyActionError(passErr);
			return;
		}
		setCreatingAccount(true);
		try {
			await platformApi.auth.createAccount({
				username,
				password: newAccountPassword,
			});
			setNewAccount('');
			setNewAccountPassword('');
			setError(null);
			const accountRes = await platformApi.auth.accounts();
			setAccounts(accountRes.users);
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setCreatingAccount(false);
		}
	};

	const handleResetPassword = async () => {
		if (!resetTarget) return;
		const passErr = validatePassword(resetPassword);
		if (passErr) {
			notifyActionError(passErr);
			return;
		}
		setResetting(true);
		try {
			await platformApi.auth.resetPassword(resetTarget, resetPassword);
			setResetTarget(null);
			setResetPassword('');
			setError(null);
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setResetting(false);
		}
	};

	const handleDeleteAccount = async () => {
		if (!accountToDelete) return;
		setDeletingAccount(true);
		try {
			await platformApi.auth.removeAccount(accountToDelete.username);
			setAccountToDelete(null);
			setError(null);
			const accountRes = await platformApi.auth.accounts();
			setAccounts(accountRes.users);
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setDeletingAccount(false);
		}
	};

	const handleProvisionAccount = async () => {
		if (!provisionTarget) {
			notifyActionError(t('membersPage.accounts.invalid'));
			return;
		}
		const passErr = validatePassword(provisionPassword);
		if (passErr) {
			notifyActionError(passErr);
			return;
		}
		setProvisioning(true);
		try {
			if (provisionTarget.has_account) {
				await platformApi.auth.resetPassword(
					provisionTarget.user_id,
					provisionPassword,
				);
			} else {
				await platformApi.auth.createAccount({
					username: provisionTarget.user_id,
					password: provisionPassword,
				});
			}
			setProvisionTarget(null);
			setProvisionPassword('');
			setError(null);
			await load();
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setProvisioning(false);
		}
	};

	const handleChangePassword = async () => {
		const currentErr = validatePassword(currentPassword);
		if (currentErr) {
			notifyActionError(currentErr);
			return;
		}
		const nextErr = validatePassword(nextPassword);
		if (nextErr) {
			notifyActionError(nextErr);
			return;
		}
		setSavingPassword(true);
		try {
			const res = await platformApi.auth.changePassword(currentPassword, nextPassword);
			// 服务端会重新签发令牌，替换掉旧的那个。
			localStorage.setItem('auth_token', res.token);
			setPasswordDialogOpen(false);
			setCurrentPassword('');
			setNextPassword('');
			setError(null);
		} catch (e) {
			notifyActionError((e as Error).message);
		} finally {
			setSavingPassword(false);
		}
	};

	return (
		<div className="flex h-full flex-col">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-3 p-4 pb-2">
				<div className="flex flex-col gap-y-1">
					<div className="flex items-center gap-x-2">
						<Users className="size-5 text-brand" />
						<span className="text-lg font-medium tracking-[-0.015em] text-foreground">
							{t('membersPage.title')}
						</span>
					</div>
					<span className="text-xs text-muted-foreground">{t('membersPage.subtitle')}</span>
				</div>
				<div className="flex items-center gap-x-2">
					<Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
						<RefreshCw className={loading ? 'animate-spin' : undefined} />
						{t('membersPage.refresh')}
					</Button>
					<Button size="sm" onClick={() => setCreateOpen(true)}>
						<Plus />
						{t('membersPage.addMember')}
					</Button>
				</div>
			</div>

			<div className="flex-1 space-y-4 overflow-auto p-4">
				{error ? (
					<div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-destructive dark:border-red-900 dark:bg-red-950">
						{t('membersPage.loadError', { message: error })}
					</div>
				) : null}

				<Card size="sm">
					<CardContent className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex flex-col gap-y-0.5">
							<span className="text-xs text-muted-foreground">
								{t('membersPage.currentUser')}
							</span>
							<span className="text-sm font-medium text-foreground">
								{me?.name || me?.user_id || '—'}
							</span>
							{me?.name ? (
								<span className="font-mono text-[11px] text-muted-foreground">
									{me.user_id}
								</span>
							) : null}
						</div>
						<div className="flex items-center gap-x-2">
							{me && !me.known ? (
								<Badge variant="outline">{t('membersPage.unknown')}</Badge>
							) : null}
							{me ? (
								<Badge variant={roleVariant(me.role)}>
									{t(`membersPage.roles.${me.role}`)}
								</Badge>
							) : (
								<span className="text-xs text-muted-foreground">
									{t('membersPage.loading')}
								</span>
							)}
						</div>
					</CardContent>
				</Card>

				<Card size="sm">
					<CardHeader>
						<div className="flex items-center justify-between gap-2">
							<CardTitle className="text-sm">
								{t('membersPage.accounts.title')}
							</CardTitle>
							<Button
								variant="outline"
								size="sm"
								onClick={() => setPasswordDialogOpen(true)}
							>
								{t('membersPage.accounts.changePassword')}
							</Button>
						</div>
					</CardHeader>
					<CardContent className="flex flex-col gap-3">
						<span className="text-xs text-muted-foreground">
							{t('membersPage.accounts.description')}
						</span>
						<div className="flex flex-wrap items-end gap-2">
							<Input
								className="w-40"
								placeholder={t('membersPage.accounts.username')}
								value={newAccount}
								onChange={(e) => setNewAccount(e.target.value)}
							/>
							<Input
								className="w-40"
								type="password"
								placeholder={t('membersPage.accounts.password')}
								value={newAccountPassword}
								onChange={(e) => setNewAccountPassword(e.target.value)}
							/>
							<Button
								size="sm"
								disabled={creatingAccount}
								onClick={() => void handleCreateAccount()}
							>
								<Plus />
								{t('membersPage.accounts.create')}
							</Button>
						</div>
						<div className="flex flex-wrap gap-2">
							{accounts.length === 0 ? (
								<span className="text-xs text-muted-foreground">
									{t('membersPage.accounts.empty')}
								</span>
							) : (
								accounts.map((account) => (
									<div
										key={account.username}
										className="flex items-center gap-2 rounded-md border px-2 py-1 text-xs"
									>
										<span className="font-mono">{account.username}</span>
										{account.is_admin ? (
											<Badge variant="secondary">
												{t('membersPage.accounts.admin')}
											</Badge>
										) : null}
										<Button
											variant="ghost"
											size="sm"
											onClick={() => {
												setResetTarget(account.username);
												setResetPassword('');
											}}
										>
											{t('membersPage.accounts.reset')}
										</Button>
										<Button
											variant="ghost"
											size="icon"
											disabled={account.username === me?.user_id}
											onClick={() => setAccountToDelete(account)}
										>
											<Trash2 />
										</Button>
									</div>
								))
							)}
						</div>
					</CardContent>
				</Card>

				<Dialog
					open={resetTarget !== null}
					onOpenChange={(open) => {
						if (!open) setResetTarget(null);
					}}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>
								{t('membersPage.accounts.resetTitle', {
									username: resetTarget ?? '',
								})}
							</DialogTitle>
							<DialogDescription>
								{t('membersPage.accounts.resetDescription')}
							</DialogDescription>
						</DialogHeader>
						<Input
							type="password"
							placeholder={t('membersPage.accounts.password')}
							value={resetPassword}
							onChange={(e) => setResetPassword(e.target.value)}
						/>
						<DialogFooter>
							<Button variant="outline" onClick={() => setResetTarget(null)}>
								{t('membersPage.cancel')}
							</Button>
							<Button disabled={resetting} onClick={() => void handleResetPassword()}>
								{t('membersPage.accounts.save')}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>

				<Dialog
					open={accountToDelete !== null}
					onOpenChange={(open) => {
						if (!open) setAccountToDelete(null);
					}}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>
								{t('membersPage.accounts.deleteTitle', {
									username: accountToDelete?.username ?? '',
								})}
							</DialogTitle>
							<DialogDescription>
								{t('membersPage.accounts.deleteDescription')}
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button variant="outline" onClick={() => setAccountToDelete(null)}>
								{t('membersPage.cancel')}
							</Button>
							<Button
								variant="destructive"
								disabled={deletingAccount}
								onClick={() => void handleDeleteAccount()}
							>
								{t('membersPage.deleteDialog.confirm')}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>

				<Dialog
					open={passwordDialogOpen}
					onOpenChange={(open) => {
						if (!open) setPasswordDialogOpen(false);
					}}
				>
					<DialogContent>
						<DialogHeader>
							<DialogTitle>{t('membersPage.accounts.changePassword')}</DialogTitle>
							<DialogDescription>
								{t('membersPage.accounts.changePasswordDescription')}
							</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col gap-3">
							<Input
								type="password"
								placeholder={t('membersPage.accounts.currentPassword')}
								value={currentPassword}
								onChange={(e) => setCurrentPassword(e.target.value)}
							/>
							<Input
								type="password"
								placeholder={t('membersPage.accounts.newPassword')}
								value={nextPassword}
								onChange={(e) => setNextPassword(e.target.value)}
							/>
						</div>
						<DialogFooter>
							<Button variant="outline" onClick={() => setPasswordDialogOpen(false)}>
								{t('membersPage.cancel')}
							</Button>
							<Button disabled={savingPassword} onClick={() => void handleChangePassword()}>
								{t('membersPage.accounts.save')}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>

				{loading ? (
					<div className="flex items-center justify-center gap-x-2 py-16 text-sm text-muted-foreground">
						<Spinner />
						{t('membersPage.loading')}
					</div>
				) : members.length === 0 ? (
					<Empty className="border border-dashed">
						<EmptyHeader>
							<EmptyTitle>{t('membersPage.emptyTitle')}</EmptyTitle>
							<EmptyDescription>{t('membersPage.emptyDescription')}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<div className="overflow-hidden rounded-lg border">
						<Table>
							<TableHeader className="bg-muted/50">
								<TableRow className="hover:bg-transparent">
									<TableHead>{t('membersPage.table.userId')}</TableHead>
									<TableHead>{t('membersPage.table.name')}</TableHead>
									<TableHead>{t('membersPage.table.role')}</TableHead>
									<TableHead>{t('membersPage.table.account')}</TableHead>
									<TableHead>{t('membersPage.table.joinedAt')}</TableHead>
									<TableHead className="text-right">
										{t('membersPage.table.actions')}
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{members.map((member) => (
									<TableRow key={member.id}>
										<TableCell className="font-mono text-xs text-foreground">
											{member.user_id}
										</TableCell>
										<TableCell className="text-sm">
											{member.name || '—'}
										</TableCell>
										<TableCell>
											<Select
												value={member.role}
												onValueChange={(value) =>
													void handleRoleChange(member, value as MemberRole)
												}
												disabled={pendingId === member.id}
											>
												<SelectTrigger size="sm" className="w-32">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{ROLES.map((role) => (
														<SelectItem key={role} value={role}>
															{t(`membersPage.roles.${role}`)}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</TableCell>
										<TableCell>
											<Badge
												variant={member.has_account ? 'secondary' : 'outline'}
											>
												{member.has_account
													? t('membersPage.account.linked')
													: t('membersPage.account.missing')}
											</Badge>
										</TableCell>
										<TableCell className="whitespace-nowrap text-xs text-muted-foreground">
											{formatDateTime(member.created_at)}
										</TableCell>
										<TableCell className="text-right">
											{me?.is_admin ? (
												<Button
													variant="ghost"
													size="sm"
													className="text-xs"
													onClick={() => {
														setProvisionTarget(member);
														setProvisionPassword('');
													}}
												>
													{member.has_account
														? t('membersPage.account.reset')
														: t('membersPage.account.create')}
												</Button>
											) : null}
											<Button
												variant="ghost"
												size="icon-sm"
												className="text-text-tertiary hover:bg-destructive/8 hover:text-destructive"
												tooltip={t('membersPage.delete')}
												onClick={() => setDeleteTarget(member)}
											>
												<Trash2 />
											</Button>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}

				<Card size="sm">
					<CardHeader>
						<CardTitle className="text-sm">{t('membersPage.roleGuide')}</CardTitle>
					</CardHeader>
					<CardContent className="flex flex-col gap-y-2">
						{ROLES.map((role) => (
							<div key={role} className="flex items-start gap-x-2">
								<Badge variant={roleVariant(role)} className="shrink-0">
									{t(`membersPage.roles.${role}`)}
								</Badge>
								<span className="text-xs text-muted-foreground">
									{t(`membersPage.roleDescriptions.${role}`)}
								</span>
							</div>
						))}
					</CardContent>
				</Card>
			</div>

			{/* 为成员开通/重置登录账号 */}
			<Dialog
				open={provisionTarget !== null}
				onOpenChange={(open) => {
					if (!open) setProvisionTarget(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{provisionTarget?.has_account
								? t('membersPage.account.resetTitle', {
										username: provisionTarget?.user_id ?? '',
									})
								: t('membersPage.account.createTitle', {
										username: provisionTarget?.user_id ?? '',
									})}
						</DialogTitle>
						<DialogDescription>
							{t('membersPage.account.description')}
						</DialogDescription>
					</DialogHeader>
					<Input
						type="password"
						placeholder={t('membersPage.accounts.password')}
						value={provisionPassword}
						onChange={(event) => setProvisionPassword(event.target.value)}
					/>
					<DialogFooter>
						<Button variant="outline" onClick={() => setProvisionTarget(null)}>
							{t('membersPage.cancel')}
						</Button>
						<Button
							disabled={provisioning}
							onClick={() => void handleProvisionAccount()}
						>
							{provisioning ? <Spinner /> : null}
							{t('membersPage.account.save')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* 添加成员 */}
			<Dialog
				open={createOpen}
				onOpenChange={(open) => {
					setCreateOpen(open);
					if (!open) resetForm();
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
							<DialogTitle>{t('membersPage.createDialog.title')}</DialogTitle>
							<DialogDescription>
								{t('membersPage.createDialog.description')}
							</DialogDescription>
						</DialogHeader>
						<div className="flex flex-col gap-y-2">
							<Label htmlFor="member-user-id">
								{t('membersPage.createDialog.userId')}
							</Label>
							<Input
								id="member-user-id"
								value={formUserId}
								onChange={(event) => setFormUserId(event.target.value)}
								placeholder={t('membersPage.createDialog.userIdPlaceholder')}
								autoFocus
							/>
						</div>
						<div className="flex flex-col gap-y-2">
							<Label htmlFor="member-name">{t('membersPage.createDialog.name')}</Label>
							<Input
								id="member-name"
								value={formName}
								onChange={(event) => setFormName(event.target.value)}
								placeholder={t('membersPage.createDialog.namePlaceholder')}
							/>
						</div>
						<div className="flex flex-col gap-y-2">
							<Label>{t('membersPage.createDialog.role')}</Label>
							<Select
								value={formRole}
								onValueChange={(value) => setFormRole(value as MemberRole)}
							>
								<SelectTrigger className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{ROLES.map((role) => (
										<SelectItem key={role} value={role}>
											{t(`membersPage.roles.${role}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => setCreateOpen(false)}
							>
								{t('membersPage.cancel')}
							</Button>
							<Button type="submit" disabled={!formUserId.trim() || creating}>
								{creating ? <Spinner /> : null}
								{creating
									? t('membersPage.createDialog.creating')
									: t('membersPage.createDialog.create')}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{/* 移除确认 */}
			<Dialog
				open={deleteTarget !== null}
				onOpenChange={(open) => !open && setDeleteTarget(null)}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t('membersPage.deleteDialog.title')}</DialogTitle>
						<DialogDescription>
							{t('membersPage.deleteDialog.description', {
								name: deleteTarget?.name || deleteTarget?.user_id || '',
							})}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setDeleteTarget(null)}
							disabled={deleting}
						>
							{t('membersPage.cancel')}
						</Button>
						<Button
							variant="destructive"
							onClick={() => void handleDelete()}
							disabled={deleting}
						>
							{deleting ? <Spinner /> : null}
							{deleting
								? t('membersPage.deleteDialog.removing')
								: t('membersPage.deleteDialog.confirm')}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
