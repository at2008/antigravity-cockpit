/**
 * 轻量级脱敏日志器：
 * 1. 仅使用 VS Code OutputChannel（不向 ~/.antigravity_cockpit 写入本地磁盘文件）；
 * 2. 只记录异常、重试、端点回退与降级等关键事件；
 * 3. 内置环形缓冲区与清屏重绘阈值，防止 IDE 长期运行导致输出面板/会话日志膨胀；
 * 4. 在纯 Node.js 单测环境中安全降级为 console 输出。
 */

export type LogLevel = 'EVENT' | 'WARN' | 'ERROR';

export interface LogOptions {
    /** 同错节流键；在 dedupeMs 窗口内重复出现将跳过刷屏 */
    dedupeKey?: string;
    /** 节流时间窗口（毫秒），默认 60000ms */
    dedupeMs?: number;
}

interface OutputChannelLike {
    appendLine(value: string): void;
    clear(): void;
    dispose?(): void;
}

const MAX_RING_LINES = 300;
const TRIM_TARGET_LINES = 200;
const CLEAR_THRESHOLD_LINES = 500;
const MAX_LINE_LENGTH = 500;
const DEFAULT_DEDUPE_MS = 60 * 1000;

function tryGetVscode(): any | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require('vscode');
    } catch {
        return null;
    }
}

/**
 * 对日志文本进行脱敏并限制单行最大长度，避免打印 Token 或超长栈信息。
 */
export function sanitizeLogText(input: string): string {
    if (!input) {
        return '';
    }
    let sanitized = String(input)
        .replace(/[\r\n]+/g, ' ')
        .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]')
        .replace(/((?:access_token|refresh_token|id_token|client_secret|authorization|token|code)=)[^&\s]+/gi, '$1[REDACTED]');

    if (sanitized.length > MAX_LINE_LENGTH) {
        sanitized = `${sanitized.slice(0, MAX_LINE_LENGTH)}...`;
    }
    return sanitized;
}

/**
 * 提取安全可读的域名路径（剥离查询参数）。
 */
export function formatSafeUrl(rawUrl: string): string {
    try {
        const u = new URL(rawUrl);
        return `${u.host}${u.pathname}`;
    } catch {
        return sanitizeLogText(rawUrl.split('?')[0]);
    }
}

function formatTimestamp(date: Date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

class CockpitLogger {
    private channel: OutputChannelLike | null = null;
    private ringBuffer: string[] = [];
    private appendedSinceClear = 0;
    private dedupeCache = new Map<string, { lastAt: number; suppressed: number }>();

    /**
     * 在插件激活时绑定 OutputChannel 并注册释放钩子。
     */
    init(context?: { subscriptions?: Array<{ dispose(): any }> }): void {
        if (this.channel) {
            return;
        }
        const vscodeApi = tryGetVscode();
        if (vscodeApi?.window?.createOutputChannel) {
            const ch = vscodeApi.window.createOutputChannel('Antigravity Cockpit');
            this.channel = ch;
            if (context?.subscriptions && typeof ch.dispose === 'function') {
                context.subscriptions.push(ch);
            }
        }
    }

    private ensureChannel(): OutputChannelLike | null {
        if (!this.channel) {
            this.init();
        }
        return this.channel;
    }

    /**
     * 核心写入逻辑（带节流、脱敏与环形截断重绘）。
     */
    private write(level: LogLevel, message: string, options?: LogOptions): boolean {
        const now = Date.now();
        if (options?.dedupeKey) {
            const windowMs = options.dedupeMs ?? DEFAULT_DEDUPE_MS;
            const prev = this.dedupeCache.get(options.dedupeKey);
            if (prev && (now - prev.lastAt) < windowMs) {
                prev.suppressed += 1;
                return false;
            }
            const suppressedSuffix = prev && prev.suppressed > 0 ? ` (此前已合并 ${prev.suppressed} 次同类记录)` : '';
            this.dedupeCache.set(options.dedupeKey, { lastAt: now, suppressed: 0 });
            message = `${message}${suppressedSuffix}`;

            // 防止节流表无限增长
            if (this.dedupeCache.size > 100) {
                const oldestKey = this.dedupeCache.keys().next().value;
                if (oldestKey !== undefined) {
                    this.dedupeCache.delete(oldestKey);
                }
            }
        }

        const safeMsg = sanitizeLogText(message);
        const formatted = `[${formatTimestamp(new Date(now))}] [${level}] ${safeMsg}`;

        // 同步输出到扩展宿主 console（保留原有调试可见性）
        if (level === 'ERROR') {
            console.error(`[Cockpit] ${safeMsg}`);
        } else if (level === 'WARN') {
            console.warn(`[Cockpit] ${safeMsg}`);
        } else {
            console.log(`[Cockpit] ${safeMsg}`);
        }

        // 写入环形缓冲
        this.ringBuffer.push(formatted);
        if (this.ringBuffer.length > MAX_RING_LINES) {
            this.ringBuffer.splice(0, this.ringBuffer.length - MAX_RING_LINES);
        }

        const channel = this.ensureChannel();
        if (channel) {
            if (this.appendedSinceClear >= CLEAR_THRESHOLD_LINES) {
                const retained = this.ringBuffer.slice(-TRIM_TARGET_LINES);
                this.ringBuffer = retained;
                channel.clear();
                for (const line of retained) {
                    channel.appendLine(line);
                }
                this.appendedSinceClear = retained.length;
            } else {
                channel.appendLine(formatted);
                this.appendedSinceClear += 1;
            }
        }

        return true;
    }

    event(message: string, options?: LogOptions): boolean {
        return this.write('EVENT', message, options);
    }

    warn(message: string, options?: LogOptions): boolean {
        return this.write('WARN', message, options);
    }

    error(message: string, options?: LogOptions): boolean {
        return this.write('ERROR', message, options);
    }

    /** 测试辅助：注入虚拟 OutputChannel */
    _setChannelForTest(channel: OutputChannelLike | null): void {
        this.channel = channel;
    }

    /** 测试辅助：读取内部缓冲区状态 */
    _getStatsForTest(): { bufferLength: number; appendedSinceClear: number; lines: string[] } {
        return {
            bufferLength: this.ringBuffer.length,
            appendedSinceClear: this.appendedSinceClear,
            lines: [...this.ringBuffer],
        };
    }

    /** 测试辅助：重置状态 */
    _resetForTest(): void {
        this.channel = null;
        this.ringBuffer = [];
        this.appendedSinceClear = 0;
        this.dedupeCache.clear();
    }
}

export const logger = new CockpitLogger();
