import { toast } from 'sonner';

import { ApiError, buildUrl, client, getToken, getUserId } from './client';
import type { MCPClient } from './types';

/** A hand-managed MCP in the current user's resource library. */
export interface CustomMCP {
	id: string;
	name: string;
	display_name: string;
	description: string;
	config: MCPClient;
	created_at: string;
	updated_at: string;
}

/** A hand-managed skill. `text` keeps a SKILL.md body; `files` keeps a folder. */
export interface CustomSkill {
	id: string;
	name: string;
	display_name: string;
	description: string;
	kind: 'text' | 'files';
	file_count: number;
	created_at: string;
	updated_at: string;
}

export interface CustomSkillDetail extends CustomSkill {
	markdown?: string;
	files?: string[];
}

export interface CustomSkillFile {
	path: string;
	content_base64: string;
}

export interface CustomSkillUploadOptions {
	description?: string;
	displayName?: string;
	onProgress?: (progress: { loaded: number; total: number }) => void;
	signal?: AbortSignal;
}

export const customMcpApi = {
	list: () => client.get<{ mcps: CustomMCP[] }>('/platform/custom-mcps'),
	create: (body: {
		name: string;
		display_name?: string;
		description?: string;
		config: MCPClient;
	}) => client.post<CustomMCP>('/platform/custom-mcps', body),
	update: (
		resourceId: string,
		body: {
			name?: string;
			display_name?: string;
			description?: string;
			config?: MCPClient;
		},
	) => client.put<CustomMCP>(`/platform/custom-mcps/${resourceId}`, body),
	remove: (resourceId: string) =>
		client.delete<void>(`/platform/custom-mcps/${resourceId}`),
};

export const customSkillApi = {
	list: () => client.get<{ skills: CustomSkill[] }>('/platform/custom-skills'),
	createText: (body: {
		name: string;
		display_name?: string;
		description?: string;
		markdown: string;
	}) => client.post<CustomSkill>('/platform/custom-skills', body),
	update: (
		resourceId: string,
		body: {
			name?: string;
			display_name?: string;
			description?: string;
			markdown?: string;
		},
	) => client.put<CustomSkill>(`/platform/custom-skills/${resourceId}`, body),
	get: (resourceId: string) =>
		client.get<CustomSkillDetail>(`/platform/custom-skills/${resourceId}`),
	files: (resourceId: string) =>
		client.get<{ files: CustomSkillFile[] }>(
			`/platform/custom-skills/${resourceId}/files`,
		),
	remove: (resourceId: string) =>
		client.delete<void>(`/platform/custom-skills/${resourceId}`),
	upload: (files: File[], options: CustomSkillUploadOptions = {}) =>
		uploadCustomSkill(files, options),
};

/**
 * Uploads a skill folder as multipart. XHR rather than `client` because the
 * latter JSON-encodes the body and `fetch` cannot report send progress.
 */
function uploadCustomSkill(
	files: File[],
	options: CustomSkillUploadOptions,
): Promise<CustomSkill> {
	const { description = '', displayName = '', onProgress, signal } = options;
	const formData = new FormData();
	formData.append(
		'manifest',
		JSON.stringify({
			entries: files.map((file) => ({
				path: file.webkitRelativePath || file.name,
				size: file.size,
			})),
		}),
	);
	formData.append('description', description);
	formData.append('display_name', displayName);
	for (const file of files) formData.append('files', file);

	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new DOMException('Aborted', 'AbortError'));
			return;
		}

		const xhr = new XMLHttpRequest();
		const url = buildUrl('/platform/custom-skills/upload');
		xhr.open('POST', url, true);
		xhr.setRequestHeader('X-User-ID', getUserId());
		const token = getToken();
		if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

		const onAbort = () => xhr.abort();
		signal?.addEventListener('abort', onAbort, { once: true });
		const cleanup = () => signal?.removeEventListener('abort', onAbort);

		if (xhr.upload && onProgress) {
			xhr.upload.onprogress = (event) =>
				onProgress({
					loaded: event.loaded,
					total: event.lengthComputable ? event.total : 0,
				});
		}

		xhr.onload = () => {
			cleanup();
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					resolve(JSON.parse(xhr.responseText) as CustomSkill);
				} catch {
					reject(new Error('The server returned an invalid response.'));
				}
				return;
			}
			const detail = extractDetail(xhr.responseText) || xhr.statusText;
			const error = new ApiError(xhr.status, detail);
			toast.error(error.detail);
			reject(error);
		};
		xhr.onerror = () => {
			cleanup();
			const error = new ApiError(0, 'Cannot reach the server.');
			toast.error(error.detail);
			reject(error);
		};
		xhr.onabort = () => {
			cleanup();
			reject(new DOMException('Aborted', 'AbortError'));
		};

		xhr.send(formData);
	});
}

function extractDetail(raw: string): string {
	try {
		const parsed = JSON.parse(raw) as { detail?: unknown };
		if (typeof parsed.detail === 'string') return parsed.detail;
	} catch {
		// not JSON
	}
	return raw;
}
