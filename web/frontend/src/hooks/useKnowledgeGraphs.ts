import { useCallback, useEffect, useState } from 'react';

import type { KnowledgeGraphView } from '@/api';
import { client } from '@/api/client';

/**
 * Loads the caller's Neo4j knowledge graphs from
 * `GET /platform/neo4j/graphs`. No pagination — the endpoint
 * returns every graph belonging to the current user in one shot.
 */
export function useKnowledgeGraphs() {
	const [graphs, setGraphs] = useState<KnowledgeGraphView[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const refetch = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const data = await client.get<{ graphs: KnowledgeGraphView[]; total: number }>(
				'/platform/neo4j/graphs',
			);
			setGraphs(data.graphs ?? []);
		} catch (e) {
			setError(e as Error);
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		refetch();
	}, [refetch]);

	return { graphs, loading, error, refetch };
}
