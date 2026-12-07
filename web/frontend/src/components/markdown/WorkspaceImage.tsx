import * as React from 'react';

import { createWorkspaceFileUrl } from '@/api/workspace';
import { useWorkspaceScope } from '@/components/markdown/WorkspaceScope';

/** Anything the browser can fetch on its own: `http:`, `data:`, `blob:`… */
function isRemoteSrc(src: string): boolean {
	if (src.startsWith('//')) return true;
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(src);
	if (!scheme) return false;
	// `file:` and the custom `workspace:` prefix still point at workspace files.
	return !['file', 'workspace'].includes(scheme[1].toLowerCase());
}

/** `workspace:charts/a.png`, `workspace://charts/a.png`, `./charts/a.png` → `charts/a.png` */
function normalizePath(src: string): string {
	return src
		.replace(/^workspace:\/*/i, '')
		.replace(/^file:\/\//i, '')
		.replace(/^\.\//, '')
		.replace(/^\/+/, '');
}

/**
 * Agents often echo the absolute path they just wrote to, e.g.
 * `/mnt/d/.../workspaces/<agent_id>/charts/a.png` or its Windows twin.
 * Everything up to and including the workspace id is stripped so the rest can
 * be requested like the relative path it really is.
 */
function stripWorkspaceRoot(path: string, agentId: string | null): string {
	const normalized = path.replace(/\\/g, '/');
	if (!agentId) return normalized;
	const marker = `/workspaces/${agentId}/`;
	const index = normalized.indexOf(marker);
	return index >= 0 ? normalized.slice(index + marker.length) : normalized;
}

function joinPath(dir: string | null, path: string): string | null {
	if (!dir) return null;
	const base = dir.replace(/^\.?\//, '').replace(/\/+$/, '');
	if (!base || path.startsWith(`${base}/`)) return null;
	return `${base}/${path}`;
}

/**
 * Renders markdown images that point into the agent workspace.
 *
 * Absolute/`data:` sources pass straight through. A relative path is turned
 * into a signed `GET /workspace/files` URL — first as written, then prefixed
 * with the session cwd, because the agent may write relative to either the
 * workspace root or its current directory.
 */
export function WorkspaceImage({
	src,
	alt,
	// react-markdown hands every renderer the hast node; it must not reach the DOM.
	node: _node,
	...props
}: React.ComponentProps<'img'> & { node?: unknown }) {
	const { agentId, sessionId, cwd } = useWorkspaceScope();
	const [resolved, setResolved] = React.useState<string | null>(null);
	const [failed, setFailed] = React.useState(false);

	const scoped = Boolean(agentId && sessionId);
	const remote = !src || (typeof src === 'string' && isRemoteSrc(src));
	const passthrough = Boolean(remote) || !scoped;

	React.useEffect(() => {
		if (passthrough || !src || !agentId || !sessionId) return;
		let cancelled = false;
		const path = stripWorkspaceRoot(normalizePath(src), agentId);
		const candidates = [path, joinPath(cwd, path)].filter(
			(candidate): candidate is string => Boolean(candidate),
		);

		setFailed(false);
		setResolved(null);

		(async () => {
			for (const candidate of candidates) {
				try {
					const url = await createWorkspaceFileUrl(agentId, sessionId, candidate);
					if (!cancelled) setResolved(url);
					return;
				} catch {
					// Try the next candidate; only the last failure is shown.
				}
			}
			if (!cancelled) setFailed(true);
		})();

		return () => {
			cancelled = true;
		};
	}, [src, passthrough, agentId, sessionId, cwd]);

	if (passthrough) return <img src={src} alt={alt ?? ''} loading="lazy" {...props} />;

	if (failed) {
		return (
			<span className="text-xs text-muted-foreground">
				{alt || src}（工作区中未找到该文件）
			</span>
		);
	}

	if (!resolved) {
		return <span className="text-xs text-muted-foreground">{alt || src}（加载中…）</span>;
	}

	return <img src={resolved} alt={alt ?? ''} loading="lazy" {...props} />;
}
