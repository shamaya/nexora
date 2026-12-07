import { useState, useEffect, useCallback } from 'react';

import { agentApi, platformApi } from '../api';
import type { AgentView, CreateAgentRequest, UpdateAgentRequest } from '../api';
import type { AgentAccess, WhoAmI } from '../api/platform';

/** 非管理员只能看到「所有人可见」或自己创建的智能体。 */
function filterVisibleAgents(
	agents: AgentView[],
	me: WhoAmI | null,
	access: Record<string, AgentAccess>,
): AgentView[] {
	if (!me) return agents;
	const privileged = Boolean(me.is_admin) || me.role === 'owner' || me.role === 'admin';
	if (privileged) return agents;
	return agents.filter((agent) => {
		const entry = access[agent.id];
		const visibility = entry?.visibility ?? 'all';
		if (visibility === 'all') return true;
		const ownerId = entry?.owner_id || agent.user_id;
		return ownerId === me.user_id;
	});
}

/**
 * Manages the full agent list with CRUD operations.
 * Fetches on mount and automatically re-fetches after each mutation.
 *
 * The list is filtered by the server-side access policy: agents restricted
 * to admins or their creator disappear for everyone else.
 */
export function useAgents() {
	const [agents, setAgents] = useState<AgentView[]>([]);
	const [access, setAccess] = useState<Record<string, AgentAccess>>({});
	const [me, setMe] = useState<WhoAmI | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const refetch = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const [res, meRes, accessRes] = await Promise.all([
				agentApi.list(),
				platformApi.members.me().catch(() => null),
				platformApi.agents.access().catch(() => ({ access: {} })),
			]);
			setMe(meRes);
			setAccess(accessRes.access);
			setAgents(filterVisibleAgents(res.agents, meRes, accessRes.access));
		} catch (e) {
			setError(e as Error);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		refetch();
	}, [refetch]);

	/** Creates a new agent and refreshes the list. */
	const create = useCallback(
		async (body: CreateAgentRequest, options?: { silent?: boolean }) => {
			const res = await agentApi.create(body, options);
			await refetch();
			return res;
		},
		[refetch],
	);

	/** Partially updates an agent and refreshes the list. */
	const update = useCallback(
		async (agentId: string, body: UpdateAgentRequest, options?: { silent?: boolean }) => {
			const res = await agentApi.update(agentId, body, options);
			await refetch();
			return res;
		},
		[refetch],
	);

	/** Deletes an agent and refreshes the list. */
	const remove = useCallback(
		async (agentId: string) => {
			await agentApi.delete(agentId);
			await refetch();
		},
		[refetch],
	);

	return { agents, access, me, loading, error, refetch, create, update, remove };
}
