import { client } from './client';

/**
 * 远程来源（`/platform/sources`）：MCP / 技能中心的清单地址。
 *
 * 来源本身只是「返回 JSON 清单的 URL」，管理员维护后由中心拉取清单，
 * 因此这里的读写接口全部仅管理员可用。
 */

export type SourceKind = 'mcp' | 'skill';

export interface SourceItem {
	id: string;
	kind: SourceKind;
	/** 唯一 slug，^[a-z0-9_-]{1,64}$。 */
	name: string;
	display_name: string;
	/** 远程清单 JSON 地址。 */
	url: string;
	headers: Record<string, string>;
	enabled: boolean;
	created_by?: string | null;
	created_at: string;
	updated_at: string;
}

export interface SourceCreateRequest {
	kind: SourceKind;
	name: string;
	display_name: string;
	url: string;
	headers?: Record<string, string>;
	enabled?: boolean;
}

export interface SourceUpdateRequest {
	display_name?: string;
	url?: string;
	headers?: Record<string, string>;
	enabled?: boolean;
}

export const sourcesApi = {
	list: (kind: SourceKind) => client.get<SourceItem[]>('/platform/sources', { kind }),
	create: (body: SourceCreateRequest) => client.post<SourceItem>('/platform/sources', body),
	update: (id: string, body: SourceUpdateRequest) =>
		client.patch<SourceItem>(`/platform/sources/${encodeURIComponent(id)}`, body),
	remove: (id: string) => client.delete<void>(`/platform/sources/${encodeURIComponent(id)}`),
};
