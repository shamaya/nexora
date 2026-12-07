import { cjk } from '@streamdown/cjk';
import { code } from '@streamdown/code';
import { math } from '@streamdown/math';
import { mermaid } from '@streamdown/mermaid';
import * as React from 'react';
import { Streamdown } from 'streamdown';

import { WorkspaceImage } from './WorkspaceImage';
import { cn } from '@/lib/utils';

const DEFAULT_PLUGINS = { code, math, cjk, mermaid };

/**
 * Images in agent replies usually point at files the agent just wrote into
 * its workspace (`charts/revenue.png`). Those resolve through a signed
 * workspace URL rather than a plain `<img src>`, so the default renderer is
 * overridden here — callers can still pass their own.
 */
const DEFAULT_COMPONENTS = {
	img: WorkspaceImage,
} as unknown as NonNullable<React.ComponentProps<typeof Streamdown>['components']>;

/**
 * Streamdown's rehype-harden fails URL resolution on bare relative paths
 * (`charts/a.png` without a leading `/`) and replaces the image with a
 * "[Image blocked: …]" placeholder before `WorkspaceImage` ever sees it.
 * Root-absolute paths pass through untouched, so normalize to those.
 */
function rootAbsolute(url: string): string {
	if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(url)) return url;
	return `/${url}`;
}

/**
 * Agents often reference the chart they just generated as inline code
 * instead of a markdown image: `` `charts/a.png` ``. Outside fenced code
 * blocks, rewrite path-like inline code ending in an image extension into
 * `![...](...)`, and root-absolutize any relative image URL, so
 * `WorkspaceImage` can resolve and render it. Paths without a `/` are left
 * alone — a bare `plot.png` in prose is usually just a filename mention,
 * not something the agent wants displayed.
 */
function embedWorkspaceImagePaths(markdown: string): string {
	return markdown
		.split(/(```[\s\S]*?(?:```|$))/g)
		.map((part, index) => {
			if (index % 2 === 1) return part; // fenced code block
			return part
				.replace(
					/`([^`\n]+\/[^`\n]*?\.(?:png|jpe?g|gif|webp|svg))`/gi,
					(_match, path: string) => `![${path}](${rootAbsolute(path)})`,
				)
				.replace(
					/!\[([^\]]*)\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g,
					(_match, alt: string, url: string, title: string) =>
						`![${alt}](${rootAbsolute(url)}${title})`,
				);
		})
		.join('');
}

function Markdown({
	className,
	plugins = DEFAULT_PLUGINS,
	components = DEFAULT_COMPONENTS,
	controls = false,
	children,
	...props
}: React.ComponentProps<typeof Streamdown>) {
	const content =
		typeof children === 'string' ? embedWorkspaceImagePaths(children) : children;
	return (
		<Streamdown
			data-slot="markdown"
			plugins={plugins}
			components={components}
			controls={controls}
			className={cn('cn-markdown w-full min-w-0 overflow-hidden', className)}
			{...props}
		>
			{content}
		</Streamdown>
	);
}

export { Markdown };
