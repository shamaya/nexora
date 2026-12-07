import { toast } from 'sonner';

import i18n from '@/i18n';

export const getBaseUrl = () => localStorage.getItem('server_url') ?? '';
/**
 * 拼出完整请求地址。同源部署时 `server_url` 为空串，
 * 此时直接返回相对路径，避免 `new URL()` 抛 Invalid base URL。
 */
export function buildUrl(path: string, params?: Record<string, string>): string {
	const base = getBaseUrl();
	if (!base) {
		return params ? `${path}?${new URLSearchParams(params).toString()}` : path;
	}
	const url = new URL(path, base);
	if (params) {
		Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
	}
	return url.toString();
}
export const getUserId = () => localStorage.getItem('username') ?? '';
/** Signed login token; absent until the user completes the setup form. */
export const getToken = () => localStorage.getItem('auth_token') ?? '';

/**
 * Structured error thrown for non-2xx HTTP responses.
 * `message` contains the human-readable detail extracted from the backend.
 */
export class ApiError extends Error {
	readonly status: number;
	readonly detail: string;

	constructor(status: number, detail: string) {
		super(detail);
		this.name = 'ApiError';
		this.status = status;
		this.detail = detail;
	}
}

interface RequestOptions {
	method?: string;
	body?: unknown;
	params?: Record<string, string>;
	/** When true, suppresses the automatic error toast. Useful when the caller shows its own inline error UI. */
	silent?: boolean;
	signal?: AbortSignal;
	/** Overrides the stored server URL. Lets the setup page probe an address before persisting it. */
	baseUrl?: string;
	/** Overrides the stored username, for the same reason as `baseUrl`. */
	userId?: string;
	/** Gives up after this many ms and reports {@link TIMEOUT_STATUS}. Off by default — a streaming chat is meant to stay open. */
	timeoutMs?: number;
}

/** Reported when `timeoutMs` elapses. Real 408s come from a server, so either way the request did not complete in time. */
export const TIMEOUT_STATUS = 408;

function buildHeaders(hasBody: boolean, userId?: string): Record<string, string> {
	const headers: Record<string, string> = { 'X-User-ID': userId ?? getUserId() };
	const token = getToken();
	if (token) headers.Authorization = `Bearer ${token}`;
	if (hasBody) headers['Content-Type'] = 'application/json';
	return headers;
}

/** Parse the response body and extract the `detail` field if the backend returned JSON. */
async function extractErrorDetail(res: Response): Promise<string> {
	const text = await res.text();
	try {
		const json = JSON.parse(text) as { detail?: unknown };
		if (typeof json.detail === 'string') return json.detail;
		if (json.detail !== undefined) return JSON.stringify(json.detail);
	} catch {
		// not JSON – fall through
	}
	return text || res.statusText;
}

async function streamRequest(path: string, options: RequestOptions = {}): Promise<Response> {
	const {
		method = 'GET',
		body,
		params,
		signal,
		silent = false,
		baseUrl,
		userId,
		timeoutMs,
	} = options;
	const effectiveBase = baseUrl ?? getBaseUrl();
	// baseUrl 为空串 → 同源部署（Docker compose + Nginx 反代）；
	// 直接给 fetch 相对路径，让浏览器走当前 origin。
	let urlStr: string;
	if (effectiveBase) {
		const u = new URL(path, effectiveBase);
		if (params) {
			Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
		}
		urlStr = u.toString();
	} else {
		urlStr = params ? `${path}?${new URLSearchParams(params).toString()}` : path;
	}

	// AbortSignal.timeout aborts with a TimeoutError, which is what lets the
	// catch below tell "too slow" apart from the caller's own cancellation.
	const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
	const combined =
		deadline && signal ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);

	let res: Response;
	try {
		res = await fetch(urlStr, {
			method,
			headers: buildHeaders(body !== undefined, userId),
			body: body ? JSON.stringify(body) : undefined,
			signal: combined,
		});
	} catch (e) {
		// An abort is the caller's own doing — pass it through untouched.
		if (e instanceof DOMException && e.name === 'AbortError') throw e;
		// A server that accepts the connection then stalls would otherwise
		// leave the caller waiting forever.
		const timedOut = e instanceof DOMException && e.name === 'TimeoutError';
		// Otherwise fetch only rejects when the request never reached the
		// server: wrong address, DNS failure, refused connection, blocked
		// preflight. Status 0 distinguishes that from any HTTP-level failure.
		const error = timedOut
			? new ApiError(TIMEOUT_STATUS, 'The server took too long to respond.')
			: new ApiError(
					0,
					'Cannot reach the server. Check the server address and your network.',
				);
		if (!silent) toast.error(error.detail);
		throw error;
	}

	if (!res.ok) {
		// 429 的 detail 是英文的网关文本，换成带等待秒数的本地化提示。
		if (res.status === 429) {
			const seconds = Number(res.headers.get('Retry-After')) || 60;
			const error = new ApiError(
				429,
				i18n.t('common.tooManyRequests', { seconds }),
			);
			if (!silent) toast.error(error.detail);
			throw error;
		}
		// An expired/invalid token: forget it and send the user back to the
		// setup screen instead of leaving every page stuck on 401s.
		if (res.status === 401 && !path.startsWith('/platform/auth')) {
			localStorage.removeItem('auth_token');
			if (typeof window !== 'undefined' && window.location.pathname !== '/setup') {
				window.location.assign('/setup');
			}
		}
		const detail = await extractErrorDetail(res);
		const error = new ApiError(res.status, detail);
		if (!silent) toast.error(detail);
		throw error;
	}

	return res;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
	const res = await streamRequest(path, options);
	if (res.status === 204) return undefined as T;
	return res.json() as Promise<T>;
}

export const client = {
	get: <T>(
		path: string,
		params?: Record<string, string>,
		options?: { silent?: boolean; baseUrl?: string; userId?: string; timeoutMs?: number },
	) => request<T>(path, { method: 'GET', params, ...options }),
	post: <T>(
		path: string,
		body?: unknown,
		params?: Record<string, string>,
		options?: {
			silent?: boolean;
			signal?: AbortSignal;
			timeoutMs?: number;
			baseUrl?: string;
			userId?: string;
		},
	) => request<T>(path, { method: 'POST', body, params, ...options }),
	patch: <T>(
		path: string,
		body?: unknown,
		params?: Record<string, string>,
		options?: { silent?: boolean },
	) => request<T>(path, { method: 'PATCH', body, params, silent: options?.silent }),
	put: <T>(
		path: string,
		body?: unknown,
		params?: Record<string, string>,
		options?: { silent?: boolean },
	) => request<T>(path, { method: 'PUT', body, params, silent: options?.silent }),
	delete: <T = void>(path: string, params?: Record<string, string>) =>
		request<T>(path, { method: 'DELETE', params }),
	stream: (path: string, options?: RequestOptions) => streamRequest(path, options),
};
