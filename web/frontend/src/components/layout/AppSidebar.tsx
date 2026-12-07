import {
	Activity,
	BarChart3,
	BookText,
	Bot,
	BotMessageSquare,
	Boxes,
	Cable,
	Calendars,
	Compass,
	FlaskConical,
	FolderOpen,
	KeyRound,
	KeySquare,
	Languages,
	LayoutTemplate,
	LibraryBig,
	LogOut,
	MessagesSquare,
	Moon,
	Network,
	ScrollText,
	ShieldCheck,
	SlidersHorizontal,
	Sun,
	UserRound,
	Users,
	Wrench,
} from 'lucide-react';
import { useTheme } from 'next-themes';
import { useOnborda } from 'onborda';
import { useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'sonner';

import MCPSvg from '@/assets/images/mcp.svg?react';
import NexoraMark from '@/assets/images/nexora.svg?react';
import { getUserId } from '@/api/client';
import { CHAT_TOUR_NAME } from '@/components/tour/chatTourSteps';
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
} from '@/components/ui/sidebar';
import i18n from '@/i18n';
import { useTranslation } from '@/i18n/useI18n';

/** One labeled sidebar entry. `matchPrefix` keeps the item lit on sub-routes. */
interface NavLink {
	path: string;
	label: string;
	icon: React.ComponentType<{ className?: string }>;
	matchPrefix?: boolean;
}

export function AppSidebar() {
	const navigate = useNavigate();
	const location = useLocation();
	const { t } = useTranslation();
	const { startOnborda } = useOnborda();
	const { theme, setTheme, resolvedTheme } = useTheme();

	const handleStartTour = () => {
		if (!location.pathname.startsWith('/chat')) {
			// Page not mounted yet — leave a flag, navigate, and let the
			// ChatTourController auto-trigger after ChatPage mounts.
			sessionStorage.setItem('force_tour', '1');
			navigate('/chat');
		} else {
			startOnborda(CHAT_TOUR_NAME);
		}
	};

	const handleToggleLanguage = () => {
		const next = i18n.language.startsWith('zh') ? 'en' : 'zh';
		i18n.changeLanguage(next);
	};

	const handleToggleTheme = () => {
		const current = resolvedTheme ?? theme;
		setTheme(current === 'dark' ? 'light' : 'dark');
	};

	const handleLogout = () => {
		localStorage.removeItem('auth_token');
		localStorage.removeItem('username');
		localStorage.removeItem('server_url');
		toast.success(t('common.loggedOut'));
		window.location.assign('/setup');
	};

	const currentUser = getUserId();

	const groups: { label: string; links: NavLink[] }[] = [
		{
			label: t('platformNav.groupUse'),
			links: [
				{
					path: '/chat',
					label: t('common.chat'),
					icon: BotMessageSquare,
					matchPrefix: true,
				},
				{ path: '/schedule', label: t('common.schedule'), icon: Calendars },
				{ path: '/channel', label: t('common.channel'), icon: Cable },
			],
		},
		{
			label: t('platformNav.groupDevelop'),
			links: [
				{ path: '/agents', label: t('platformNav.agents'), icon: Bot, matchPrefix: true },
				{ path: '/runs', label: t('platformNav.runs'), icon: Activity },
				{
					path: '/sessions',
					label: t('platformNav.sessions'),
					icon: MessagesSquare,
				},
				{
					path: '/workspace',
					label: t('platformNav.workspace'),
					icon: FolderOpen,
				},
				{ path: '/evaluations', label: t('platformNav.evaluations'), icon: FlaskConical },
				{ path: '/teams', label: t('platformNav.teams'), icon: Users },
				{
					path: '/templates',
					label: t('platformNav.templates'),
					icon: LayoutTemplate,
				},
			],
		},
		{
			label: t('platformNav.groupResource'),
			links: [
				{ path: '/credential', label: t('common.credential'), icon: KeyRound },
				{ path: '/mcp', label: t('common.mcp-hub'), icon: MCPSvg, matchPrefix: true },
				{ path: '/skill', label: t('common.skill-hub'), icon: BookText, matchPrefix: true },
				{ path: '/knowledge', label: t('common.knowledge'), icon: LibraryBig },
				{ path: '/kg', label: t('common.kg'), icon: Network },
				{ path: '/tools', label: t('platformNav.tools'), icon: Wrench },
				{
					path: '/resources',
					label: t('resources.title'),
					icon: Boxes,
					matchPrefix: true,
				},
			],
		},
		{
			label: t('platformNav.groupOps'),
			links: [
				{ path: '/usage', label: t('usage.title'), icon: BarChart3, matchPrefix: true },
				{ path: '/api-keys', label: t('platformNav.apiKeys'), icon: KeySquare },
				{ path: '/members', label: t('platformNav.members'), icon: ShieldCheck },
				{ path: '/audit', label: t('platformNav.audit'), icon: ScrollText },
				{
					path: '/settings',
					label: t('platformNav.settings'),
					icon: SlidersHorizontal,
				},
			],
		},
	];

	const isActive = (link: NavLink) =>
		link.matchPrefix
			? location.pathname.startsWith(link.path)
			: location.pathname === link.path;

	return (
		<Sidebar collapsible="none" className="w-52 bg-transparent">
			<SidebarHeader>
				<div className="mt-2 flex items-center gap-2 px-2">
					<NexoraMark className="size-7 shrink-0" />
					<span className="bg-linear-to-r from-brand to-brand-3 bg-clip-text text-sm font-semibold text-transparent">
						Nexora
					</span>
				</div>
			</SidebarHeader>
			<SidebarContent>
				{groups.map((group) => (
					<SidebarGroup key={group.label}>
						<SidebarGroupLabel>{group.label}</SidebarGroupLabel>
						<SidebarGroupContent>
							<SidebarMenu>
								{group.links.map((link) => {
									const Icon = link.icon;
									return (
										<SidebarMenuItem key={link.path}>
											<SidebarMenuButton
												isActive={isActive(link)}
												onClick={() => navigate(link.path)}
											>
												<Icon className="size-4 shrink-0" />
												<span className="truncate">{link.label}</span>
											</SidebarMenuButton>
										</SidebarMenuItem>
									);
								})}
							</SidebarMenu>
						</SidebarGroupContent>
					</SidebarGroup>
				))}
			</SidebarContent>
			<SidebarFooter>
				<SidebarMenu>
					<SidebarMenuItem>
						<SidebarMenuButton onClick={handleToggleTheme}>
							{resolvedTheme === 'dark' ? (
								<Sun className="size-4 shrink-0" />
							) : (
								<Moon className="size-4 shrink-0" />
							)}
							<span>
								{resolvedTheme === 'dark'
									? t('common.switchToLight')
									: t('common.switchToDark')}
							</span>
						</SidebarMenuButton>
					</SidebarMenuItem>
					<SidebarMenuItem>
						<SidebarMenuButton onClick={handleToggleLanguage}>
							<Languages className="size-4 shrink-0" />
							<span>
								{i18n.language.startsWith('zh')
									? t('common.switchToEn')
									: t('common.switchToZh')}
							</span>
						</SidebarMenuButton>
					</SidebarMenuItem>
					<SidebarMenuItem>
						<SidebarMenuButton onClick={handleStartTour}>
							<Compass className="size-4 shrink-0" />
							<span>{t('tour.trigger')}</span>
						</SidebarMenuButton>
					</SidebarMenuItem>
				</SidebarMenu>
				{currentUser && (
					<SidebarMenu className="mt-3 border-t pt-3">
						<SidebarMenuItem>
							<SidebarMenuButton
								isActive={location.pathname === '/setup'}
								onClick={() => navigate('/setup')}
							>
								<UserRound className="size-4 shrink-0" />
								<span className="truncate font-medium">
									{currentUser}
								</span>
							</SidebarMenuButton>
						</SidebarMenuItem>
						<SidebarMenuItem>
							<SidebarMenuButton
								onClick={handleLogout}
								className="text-muted-foreground hover:text-destructive"
							>
								<LogOut className="size-4 shrink-0" />
								<span>{t('common.logout')}</span>
							</SidebarMenuButton>
						</SidebarMenuItem>
					</SidebarMenu>
				)}
			</SidebarFooter>
		</Sidebar>
	);
}
