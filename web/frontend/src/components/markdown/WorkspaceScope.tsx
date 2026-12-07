import * as React from 'react';

/**
 * Points markdown-rendered images at the right workspace.
 *
 * An agent writes a chart to its workspace and refers to it with a relative
 * path (`charts/revenue.png`). The browser cannot read that path directly —
 * the file lives behind `GET /workspace/files`, which needs an
 * `(agent_id, session_id, path)` triple plus a capability token. This scope
 * carries the two ids (and the session cwd, used as a fallback prefix) down
 * to the image renderer without threading props through every bubble.
 */
export interface WorkspaceScope {
	agentId: string | null;
	sessionId: string | null;
	/** Session working directory, relative to the workspace root. */
	cwd: string | null;
}

const WorkspaceScopeContext = React.createContext<WorkspaceScope>({
	agentId: null,
	sessionId: null,
	cwd: null,
});

export function WorkspaceScopeProvider({
	agentId,
	sessionId,
	cwd,
	children,
}: WorkspaceScope & { children: React.ReactNode }) {
	const value = React.useMemo(
		() => ({ agentId, sessionId, cwd }),
		[agentId, sessionId, cwd],
	);
	return (
		<WorkspaceScopeContext.Provider value={value}>
			{children}
		</WorkspaceScopeContext.Provider>
	);
}

export function useWorkspaceScope(): WorkspaceScope {
	return React.useContext(WorkspaceScopeContext);
}
