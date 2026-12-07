import { QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { Onborda, OnbordaProvider } from 'onborda';
import { useMemo, useState } from 'react';
import { createBrowserRouter, Navigate, RouterProvider, useNavigate } from 'react-router-dom';
import { Toaster } from 'sonner';

import { MCPHubPage } from './pages/mcp';
import { SkillHubPage } from './pages/skill';
import { RouteError } from '@/components/error/RouteError';
import { AppLayout } from '@/components/layout/AppLayout';
import { buildChatTour } from '@/components/tour/chatTourSteps';
import { TourCard } from '@/components/tour/TourCard';
import { UploadProvider } from '@/context/UploadContext';
import { useTranslation } from '@/i18n/useI18n';
import { queryClient } from '@/lib/query-client';
import AgentsPage from '@/pages/agents';
import ApiKeysPage from '@/pages/api-keys';
import AuditPage from '@/pages/audit';
import { ChannelPage } from '@/pages/channel';
import { ChatPage } from '@/pages/chat';
import { CredentialPage } from '@/pages/credential';
import EvaluationsPage from '@/pages/evaluations';
import { KnowledgePage } from '@/pages/knowledge';
import { KGPage } from '@/pages/kg';
import MembersPage from '@/pages/members';
import PlaygroundPage from '@/pages/playground';
import { ResourcesPage } from '@/pages/resources';
import RunsPage from '@/pages/runs';
import { SchedulePage } from '@/pages/schedule';
import SessionsPage from '@/pages/sessions';
import SettingsPage from '@/pages/settings';
import { OidcCallbackPage } from '@/pages/oidc-callback';
import { SetupPage } from '@/pages/setup';
import TeamsPage from '@/pages/teams';
import OrchestrationChat from '@/pages/teams/OrchestrationChat';
import OrchestrationWorkbench from '@/pages/teams/OrchestrationWorkbench';
import RunDetailPage from '@/pages/teams/RunDetail';
import TemplatesPage from '@/pages/templates';
import ToolsPage from '@/pages/tools';
import { UsagePage } from '@/pages/usage';
import WorkspacePage from '@/pages/workspace';

function SetupPageRoute() {
	const navigate = useNavigate();
	return (
		<>
			<div className="h-screen">
				<SetupPage onComplete={() => navigate('/')} />
			</div>
			<Toaster richColors position="top-right" />
		</>
	);
}

const router = createBrowserRouter([
	{
		element: <AppLayout />,
		errorElement: <RouteError />,
		children: [
			{
				// Content-level boundary: a crash in a page replaces only
				// the Outlet area, so AppLayout (the icon rail / nav) stays
				// usable. The parent route keeps its own errorElement as a
				// last-resort catch-all for AppLayout/AppSidebar crashes.
				errorElement: <RouteError />,
				children: [
					{ path: '/', element: <Navigate to="/chat" replace /> },
					{
						path: '/chat/:agentId?/:sessionId?/:memberId?',
						element: <ChatPage />,
					},
					{ path: '/schedule', element: <SchedulePage /> },
					{ path: '/channel', element: <ChannelPage /> },
					{ path: '/credential', element: <CredentialPage /> },
					{ path: '/mcp', element: <MCPHubPage /> },
					{ path: '/mcp/:hubId', element: <MCPHubPage /> },
					{ path: '/skill', element: <SkillHubPage /> },
					{ path: '/skill/:hubId', element: <SkillHubPage /> },
					{ path: '/knowledge', element: <KnowledgePage /> },
					{ path: '/knowledge/:kbId', element: <KnowledgePage /> },
					{ path: '/kg', element: <KGPage /> },
					{ path: '/kg/:graphId', element: <KGPage /> },
					{ path: '/resources', element: <ResourcesPage /> },
					{ path: '/resources/:agentId', element: <ResourcesPage /> },
					{ path: '/usage', element: <UsagePage /> },
					{ path: '/agents', element: <AgentsPage /> },
					{ path: '/agents/:agentId/playground', element: <PlaygroundPage /> },
					{ path: '/templates', element: <TemplatesPage /> },
					{ path: '/runs', element: <RunsPage /> },
					{ path: '/workspace', element: <WorkspacePage /> },
					{ path: '/sessions', element: <SessionsPage /> },
					{ path: '/evaluations', element: <EvaluationsPage /> },
					{ path: '/tools', element: <ToolsPage /> },
					{ path: '/teams', element: <TeamsPage /> },
					{ path: '/teams/orchestrate/:templateId', element: <OrchestrationWorkbench /> },
					{ path: '/teams/chat/:templateId', element: <OrchestrationChat /> },
					{ path: '/teams/runs/:runId', element: <RunDetailPage /> },
					{ path: '/api-keys', element: <ApiKeysPage /> },
					{ path: '/members', element: <MembersPage /> },
					{ path: '/audit', element: <AuditPage /> },
					{ path: '/settings', element: <SettingsPage /> },
				],
			},
		],
	},
	{ path: '/setup', element: <SetupPageRoute />, errorElement: <RouteError /> },
	{ path: '/oidc/callback', element: <OidcCallbackPage />, errorElement: <RouteError /> },
]);

function App() {
	const { t } = useTranslation();
	// 同源部署时 server_url 可空（fetch 走相对路径，Nginx 反代到后端）。
	// 只以 auth_token 是否存在作为 setup 完成的硬条件——没有 token 就是没登录。
	const [setupComplete, setSetupComplete] = useState(
		() => !!localStorage.getItem('auth_token'),
	);
	const tours = useMemo(() => [buildChatTour(t)], [t]);

	return (
		<ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="app-theme">
			{/* OIDC 回调路径必须始终走路由：首次 SSO 登录时还没有 auth_token，
			    不能被 SetupPage 的全屏渲染挡住。 */}
			{!setupComplete && !window.location.pathname.startsWith('/oidc/callback') ? (
				<SetupPage onComplete={() => setSetupComplete(true)} />
			) : (
				<QueryClientProvider client={queryClient}>
					<OnbordaProvider>
						<Onborda
							steps={tours}
							cardComponent={TourCard}
							shadowOpacity="0.6"
							cardTransition={{ type: 'spring', duration: 0.4 }}
						>
							<UploadProvider>
								<RouterProvider router={router} />
							</UploadProvider>
							<Toaster richColors position="top-right" />
						</Onborda>
					</OnbordaProvider>
				</QueryClientProvider>
			)}
		</ThemeProvider>
	);
}

export default App;
