import axios from 'axios';
import { logger, formatSafeUrl } from './logger';

export interface HttpResponse<T = any> {
    status: number;
    statusText: string;
    data: T;
}

export interface HttpRequestConfig {
    headers?: Record<string, string>;
    timeout?: number;
    /** 仅对快速失败型瞬态网络断链（如 ECONNRESET / socket hang up）的重试次数，默认 0 */
    retries?: number;
    /** 重试前的退避等待毫秒数，默认 300ms */
    retryDelayMs?: number;
}

export interface HttpRequestOptions extends HttpRequestConfig {
    url: string;
    method: 'GET' | 'POST';
    data?: any;
}

interface OriginalFetchResponse {
    ok: boolean;
    status: number;
    statusText: string;
    text(): Promise<string>;
}

type OriginalFetchFn = (input: string, init?: Record<string, any>) => Promise<OriginalFetchResponse>;

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_RETRY_DELAY_MS = 300;

const QUICK_RETRYABLE_ERROR_CODES = new Set([
    'ECONNRESET',
    'EPIPE',
    'ENOTCONN',
    'ECONNREFUSED',
    'UND_ERR_SOCKET',
    'ERR_SOCKET_CLOSED',
]);

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
    ...QUICK_RETRYABLE_ERROR_CODES,
    'ETIMEDOUT',
    'ECONNABORTED',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
]);

/**
 * 沿 error -> cause 链遍历（最多 5 层，带循环引用保护），命中 predicate 即返回 true。
 */
function matchInErrorChain(err: unknown, predicate: (node: any) => boolean): boolean {
    const visited = new Set<unknown>();
    let current: any = err;
    let depth = 0;

    while (current && typeof current === 'object' && depth < 5 && !visited.has(current)) {
        visited.add(current);
        if (predicate(current)) {
            return true;
        }
        current = current.cause;
        depth += 1;
    }

    return false;
}

/**
 * 判断异常是否属于 BoringSSL / OpenSSL 的 TLS BAD_DECRYPT 错误。
 * 会沿 cause 链向下排查，兼容 Axios 与 Node TLS 包装后的错误结构。
 */
export function isTlsBadDecryptError(err: unknown): boolean {
    return matchInErrorChain(err, (current) => {
        if (current.code === 'ERR_SSL_BAD_DECRYPT') {
            return true;
        }
        if (typeof current.message === 'string' && /BAD_DECRYPT/i.test(current.message)) {
            return true;
        }
        if (typeof current.reason === 'string' && /BAD_DECRYPT/i.test(current.reason)) {
            return true;
        }
        return false;
    });
}

function hasHttpStatusInChain(err: unknown): boolean {
    return matchInErrorChain(err, (current) => typeof current.response?.status === 'number');
}

/**
 * 判断异常是否为快速失败型可原地重试的网络断链（如 ECONNRESET / socket hang up）。
 * 超时类（ETIMEDOUT / ECONNABORTED）不在此列，交由上层直接切换下一端点。
 */
export function isQuickRetryableNetworkError(err: unknown): boolean {
    if (!err || hasHttpStatusInChain(err) || isTlsBadDecryptError(err)) {
        return false;
    }
    return matchInErrorChain(err, (current) => {
        const code = typeof current.code === 'string' ? current.code.toUpperCase() : '';
        if (code && QUICK_RETRYABLE_ERROR_CODES.has(code)) {
            return true;
        }
        if (
            typeof current.message === 'string' &&
            /ECONNRESET|socket hang up|EPIPE|UND_ERR_SOCKET|Client network socket disconnected/i.test(current.message)
        ) {
            return true;
        }
        return false;
    });
}

/**
 * 判断异常是否为超时类网络错误（ETIMEDOUT / ECONNABORTED / timeout exceeded）。
 */
export function isTimeoutError(err: unknown): boolean {
    if (!err || hasHttpStatusInChain(err)) {
        return false;
    }
    return matchInErrorChain(err, (current) => {
        const code = typeof current.code === 'string' ? current.code.toUpperCase() : '';
        if (code === 'ETIMEDOUT' || code === 'ECONNABORTED') {
            return true;
        }
        if (
            typeof current.message === 'string' &&
            /ETIMEDOUT|ECONNABORTED|timeout of \d+ms exceeded|network timeout/i.test(current.message)
        ) {
            return true;
        }
        return false;
    });
}

/**
 * 判断异常是否为底层瞬态网络异常（无 HTTP 响应状态码的连接断开、超时、DNS 临时失败等）。
 */
export function isTransientNetworkError(err: unknown): boolean {
    if (!err || hasHttpStatusInChain(err)) {
        return false;
    }
    if (isQuickRetryableNetworkError(err) || isTimeoutError(err)) {
        return true;
    }
    return matchInErrorChain(err, (current) => {
        const code = typeof current.code === 'string' ? current.code.toUpperCase() : '';
        if (code && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
            return true;
        }
        if (
            typeof current.message === 'string' &&
            /EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/i.test(current.message)
        ) {
            return true;
        }
        return false;
    });
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 获取 VS Code 扩展宿主在注入 proxy-agent 补丁前保留的原生 fetch。
 */
function getVscodeOriginalFetch(): OriginalFetchFn | null {
    const candidate = (globalThis as any).__vscodeOriginalFetch;
    return typeof candidate === 'function' ? (candidate as OriginalFetchFn) : null;
}

function hasHeaderIgnoreCase(headers: Record<string, string>, name: string): boolean {
    const target = name.toLowerCase();
    return Object.keys(headers).some(k => k.toLowerCase() === target);
}

function parseResponseBody(rawText: string): any {
    if (!rawText) {
        return '';
    }
    try {
        return JSON.parse(rawText);
    } catch {
        return rawText;
    }
}

/**
 * 使用 VS Code 保留的原生 fetch 发起降级请求，并对齐 Axios 的返回与错误结构。
 */
async function requestWithOriginalFetch<T>(
    originalFetch: OriginalFetchFn,
    options: HttpRequestOptions
): Promise<HttpResponse<T>> {
    const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
    const headers: Record<string, string> = { ...(options.headers || {}) };
    const init: Record<string, any> = {
        method: options.method,
        headers,
    };

    if (options.method !== 'GET' && options.data !== undefined) {
        if (
            typeof options.data === 'string' ||
            options.data instanceof URLSearchParams ||
            Buffer.isBuffer(options.data)
        ) {
            init.body = options.data;
        } else {
            init.body = JSON.stringify(options.data);
            if (!hasHeaderIgnoreCase(headers, 'Content-Type')) {
                headers['Content-Type'] = 'application/json';
            }
        }
    }

    const AbortControllerCtor = (globalThis as any).AbortController;
    let controller: any = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    if (timeoutMs > 0 && typeof AbortControllerCtor === 'function') {
        controller = new AbortControllerCtor();
        init.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), timeoutMs);
    }

    let res: OriginalFetchResponse;
    try {
        res = await originalFetch(options.url, init);
    } catch (fetchErr: any) {
        if (fetchErr && fetchErr.name === 'AbortError') {
            const timeoutErr: any = new Error(`timeout of ${timeoutMs}ms exceeded`);
            timeoutErr.code = 'ECONNABORTED';
            throw timeoutErr;
        }
        throw fetchErr;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }

    const rawText = await res.text();
    const parsedData = parseResponseBody(rawText);

    if (!res.ok) {
        const httpErr: any = new Error(`Request failed with status code ${res.status}`);
        httpErr.response = {
            status: res.status,
            statusText: res.statusText || '',
            data: parsedData,
        };
        throw httpErr;
    }

    return {
        status: res.status,
        statusText: res.statusText || 'OK',
        data: parsedData as T,
    };
}

/**
 * 统一 HTTP 请求入口：
 * 1. 默认走 axios（保留 VS Code http.proxy / proxyStrictSSL 等代理能力）；
 * 2. 仅当触发 BoringSSL ERR_SSL_BAD_DECRYPT 且存在 __vscodeOriginalFetch 时，自动无感降级重试；
 * 3. 若配置了 retries > 0 且命中快速失败型瞬态网络断链（如 ECONNRESET），短退避后关闭复用连接重试。
 */
export async function httpRequest<T = any>(options: HttpRequestOptions): Promise<HttpResponse<T>> {
    const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = Math.max(0, options.retries ?? 0);
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
    const safeTarget = formatSafeUrl(options.url);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const headers: Record<string, string> | undefined =
            attempt > 0
                ? {
                    ...(options.headers || {}),
                    ...(options.headers && hasHeaderIgnoreCase(options.headers, 'Connection')
                        ? {}
                        : { Connection: 'close' }),
                }
                : options.headers;

        try {
            try {
                const res = await axios.request<T>({
                    url: options.url,
                    method: options.method,
                    data: options.data,
                    headers,
                    timeout: timeoutMs,
                });
                return {
                    status: res.status,
                    statusText: res.statusText || 'OK',
                    data: res.data,
                };
            } catch (axiosErr: any) {
                if (isTlsBadDecryptError(axiosErr)) {
                    const originalFetch = getVscodeOriginalFetch();
                    if (originalFetch) {
                        logger.warn(
                            `检测到 TLS BAD_DECRYPT，降级使用 __vscodeOriginalFetch 重试: ${options.method} ${safeTarget}`,
                            { dedupeKey: `bad_decrypt:${safeTarget}` }
                        );
                        return await requestWithOriginalFetch<T>(originalFetch, options);
                    }
                }
                throw axiosErr;
            }
        } catch (err: any) {
            if (attempt < maxRetries && isQuickRetryableNetworkError(err)) {
                const errCode = err?.code || 'NETWORK_ERR';
                logger.warn(
                    `请求遭遇瞬态断链 (${errCode}: ${err?.message || 'Unknown'})，${retryDelayMs}ms 后重试 (${attempt + 1}/${maxRetries}): ${options.method} ${safeTarget}`,
                    { dedupeKey: `retry:${errCode}:${safeTarget}` }
                );
                if (retryDelayMs > 0) {
                    await sleep(retryDelayMs);
                }
                continue;
            }
            throw err;
        }
    }

    throw new Error('Unexpected httpRequest termination');
}

export function httpGet<T = any>(url: string, config?: HttpRequestConfig): Promise<HttpResponse<T>> {
    return httpRequest<T>({ url, method: 'GET', ...config });
}

export function httpPost<T = any>(url: string, data?: any, config?: HttpRequestConfig): Promise<HttpResponse<T>> {
    return httpRequest<T>({ url, method: 'POST', data, ...config });
}
