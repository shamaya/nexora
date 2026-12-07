import { useCallback, useEffect, useState } from 'react';

import type { FeedbackRating, MessageFeedback } from '@/api/platform';
import { platformApi } from '@/api/platform';

/**
 * Message feedback for the open session, keyed by message id.
 *
 * The whole session is fetched once and kept in a map so every visible
 * bubble can render its own thumb state without a request per message.
 * New ratings replace the map entry, so a message always shows one vote.
 */
export function useMessageFeedback(sessionId: string | null, agentId: string | null) {
	const [feedback, setFeedback] = useState<Record<string, MessageFeedback>>({});

	useEffect(() => {
		if (!sessionId) {
			setFeedback({});
			return;
		}
		setFeedback({});
		let cancelled = false;
		(async () => {
			try {
				const res = await platformApi.feedback.forSession(sessionId);
				if (cancelled) return;
				const next: Record<string, MessageFeedback> = {};
				for (const item of res.feedback) next[item.message_id] = item;
				setFeedback(next);
			} catch {
				// Feedback is additive: older backends without the endpoint
				// simply leave every bubble unrated.
				if (!cancelled) setFeedback({});
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [sessionId]);

	const save = useCallback(
		async (messageId: string, rating: FeedbackRating, comment = '') => {
			if (!sessionId) return;
			const res = await platformApi.feedback.save({
				message_id: messageId,
				rating,
				comment,
				session_id: sessionId,
				agent_id: agentId ?? '',
			});
			setFeedback((prev) => ({ ...prev, [messageId]: res.feedback }));
		},
		[sessionId, agentId],
	);

	const remove = useCallback(async (messageId: string) => {
		await platformApi.feedback.remove(messageId);
		setFeedback((prev) => {
			const next = { ...prev };
			delete next[messageId];
			return next;
		});
	}, []);

	return { feedback, save, remove };
}
