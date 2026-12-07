import { useCallback, useEffect, useState } from 'react';

import { customSkillApi } from '../api';
import type { CustomSkill } from '../api/resources';

/** Loads and mutates the current user's custom skill library. */
export function useCustomSkills() {
	const [skills, setSkills] = useState<CustomSkill[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<Error | null>(null);

	const refetch = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await customSkillApi.list();
			setSkills(res.skills);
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
			await customSkillApi.remove(resourceId);
			await refetch();
		},
		[refetch],
	);

	return { skills, loading, error, refetch, remove };
}
