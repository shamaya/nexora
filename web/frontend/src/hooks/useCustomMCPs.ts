import { useCallback, useEffect, useState } from 'react';

import { customMcpApi } from '../api';
import type { CustomMCP } from '../api/resources';

/** Loads and mutates the current user's custom MCP library. */
export function useCustomMCPs() {
	const [mcps, setMcps] = useState<CustomMCP[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const refetch = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await customMcpApi.list();
			setMcps(res.mcps);
		} catch (e) {
			setError(e as Error);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		refetch();
	}, [refetch]);

	const remove = useCallback(
		async (resourceId: string) => {
			await customMcpApi.remove(resourceId);
			await refetch();
		},
		[refetch],
	);

	return { mcps, loading, error, refetch, remove };
}
