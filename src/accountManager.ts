import * as fs from 'fs';
import * as path from 'path';
import { httpPost, isTransientNetworkError, isTimeoutError } from './httpClient';
import { logger, formatSafeUrl } from './logger';
import {
    ACCOUNTS_INDEX_FILE,
    ACCOUNTS_DIR,
    CLIENT_ID,
    CLIENT_SECRET,
    TOKEN_URL,
    USERINFO_URL,
    QUOTA_API_URL,
    LOAD_CODE_ASSIST_URL,
    QUOTA_API_ENDPOINTS,
    LOAD_CODE_ASSIST_ENDPOINTS,
    QUOTA_SUMMARY_ENDPOINTS,
    ANTIGRAVITY_USER_AGENT,
    DEFAULT_PROJECT_ID
} from './constants';

export interface TokenInfo {
    access_token: string;
    refresh_token: string;
    expiry_timestamp: number;
    email: string;
    id_token?: string;
}

export interface QuotaBucket {
    bucketId: string;
    window: '5h' | 'weekly' | string;
    remainingFraction: number;
    percentage: number;
    resetTime: string;
    resetTimeRaw: string;
    displayName?: string;
    description?: string;
    disabled?: boolean;
    /** 标记该桶的 resetTime 为上游对未使用窗口返回的动态占位值（请求时刻 + 完整窗口） */
    isResetTimeDynamic?: boolean;
}

export interface QuotaGroup {
    displayName: string;
    description?: string;
    buckets: QuotaBucket[];
}

export interface QuotaModel {
    name: string;
    percentage: number;
    reset_time: string;
    reset_time_raw: string;
    has_5h?: boolean;
    weekly_percentage?: number;
    weekly_reset_time?: string;
    weekly_reset_time_raw?: string;
    has_weekly?: boolean;
    /** 5H 桶 resetTime 是否为上游动态占位值 */
    is_5h_reset_dynamic?: boolean;
    /** 周配额桶 resetTime 是否为上游动态占位值 */
    is_weekly_reset_dynamic?: boolean;
}

export interface QuotaResult {
    is_forbidden: boolean;
    is_error?: boolean;
    is_transient_error?: boolean;
    error_status?: number;
    error_message?: string;
    models: QuotaModel[];
    tier?: string | null;
    project_id?: string | null;
    quota_groups?: QuotaGroup[];
}

export interface CachedQuotaInfo {
    data: QuotaResult | any;
    fetched_at: number;
}

export interface Account {
    id: string;
    email: string;
    name: string;
    created_at: number;
    last_used: number;
    disabled: boolean;
    project_id?: string;
    token?: TokenInfo;
    system_credential?: {
        writer_id?: string | null;
        aicode_scope_sign_out_attempted_at?: number | null;
    };
    cached_quota?: CachedQuotaInfo;
}

export interface AccountSummary {
    id: string;
    email: string;
    name: string;
    created_at: number;
    last_used: number;
}

export interface AccountIndex {
    accounts: AccountSummary[];
    current_account_id: string | null;
    ui_state?: {
        currentView?: string;
        listSortKey?: string;
        listSortOrder?: string;
    };
}

export class AccountManager {
    static loadIndex(): AccountIndex {
        let index: AccountIndex = { accounts: [], current_account_id: null };

        if (fs.existsSync(ACCOUNTS_INDEX_FILE)) {
            try {
                index = JSON.parse(fs.readFileSync(ACCOUNTS_INDEX_FILE, 'utf8'));
            } catch (e) {
                console.error('[Cockpit] Failed to load account index, will rebuild from disk', e);
            }
        }

        // 自愈机制：检测磁盘账号文件数量 vs 索引条目数
        // 如果索引缺失严重（磁盘文件比索引多 2 个以上），自动从磁盘重建
        try {
            if (fs.existsSync(ACCOUNTS_DIR)) {
                const diskFiles = fs.readdirSync(ACCOUNTS_DIR).filter((f: string) => f.endsWith('.json'));
                if (diskFiles.length > index.accounts.length + 1) {
                    console.warn(`[Cockpit] 索引自愈触发: 索引=${index.accounts.length} 磁盘=${diskFiles.length}, 正在重建...`);
                    const rebuilt = this.rebuildIndexFromDisk(index);
                    // 写回磁盘持久化重建结果
                    this.saveIndex(rebuilt);
                    return rebuilt;
                }
            }
        } catch (healErr) {
            console.error('[Cockpit] 索引自愈失败，使用原始索引', healErr);
        }

        return index;
    }

    /**
     * 从 accounts/ 目录扫描磁盘文件重建索引。
     * 保留原索引的 current_account_id 和 ui_state。
     */
    private static rebuildIndexFromDisk(existingIndex: AccountIndex): AccountIndex {
        const accountFiles = fs.readdirSync(ACCOUNTS_DIR).filter((f: string) => f.endsWith('.json'));
        const newAccounts: AccountSummary[] = [];

        for (const file of accountFiles) {
            try {
                const account: Account = JSON.parse(
                    fs.readFileSync(path.join(ACCOUNTS_DIR, file), 'utf8')
                );
                newAccounts.push({
                    id: account.id,
                    email: account.email,
                    name: account.name || '',
                    created_at: account.created_at || 0,
                    last_used: account.last_used || 0
                });
            } catch (e) {
                console.warn(`[Cockpit] 自愈: 跳过无效文件 ${file}`);
            }
        }

        // 验证 current_account_id 是否仍然有效
        let currentId = existingIndex.current_account_id;
        if (currentId && !newAccounts.find(a => a.id === currentId)) {
            currentId = newAccounts.length > 0 ? newAccounts[0].id : null;
        }

        console.log(`[Cockpit] 索引自愈完成: 恢复 ${newAccounts.length} 个账号`);
        return {
            accounts: newAccounts,
            current_account_id: currentId,
            ui_state: existingIndex.ui_state
        };
    }

    static saveIndex(index: AccountIndex) {
        const dir = path.dirname(ACCOUNTS_INDEX_FILE);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        // 安全校验：如果新索引的账号数量急剧减少（<现有的50%），先备份旧索引
        if (fs.existsSync(ACCOUNTS_INDEX_FILE)) {
            try {
                const oldIndex: AccountIndex = JSON.parse(fs.readFileSync(ACCOUNTS_INDEX_FILE, 'utf8'));
                if (oldIndex.accounts.length > 2 && index.accounts.length < oldIndex.accounts.length * 0.5) {
                    const backupPath = ACCOUNTS_INDEX_FILE + '.safety-backup';
                    fs.copyFileSync(ACCOUNTS_INDEX_FILE, backupPath);
                    console.warn(`[Cockpit] 索引安全备份: ${oldIndex.accounts.length} → ${index.accounts.length}, 已备份到 ${backupPath}`);
                }
            } catch (e) {
                // 读取旧索引失败不影响写入
            }
        }

        fs.writeFileSync(ACCOUNTS_INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
    }

    static loadAccount(accountId: string): Account {
        const file = path.join(ACCOUNTS_DIR, `${accountId}.json`);
        if (!fs.existsSync(file)) {
            throw new Error(`Account file not found: ${accountId}`);
        }
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }

    static saveAccount(account: Account) {
        if (!fs.existsSync(ACCOUNTS_DIR)) {
            fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
        }
        const file = path.join(ACCOUNTS_DIR, `${account.id}.json`);
        fs.writeFileSync(file, JSON.stringify(account, null, 2), 'utf8');

        // 同步更新索引文件中的摘要信息
        this.updateIndexSummary(account);
    }

    /**
     * 智能采纳并自愈活跃 IDE/系统凭据 (对标 AntigravityAccounts 的 adoptSessionTokens)
     * 当发现 IDE 中运行的账号凭据有更新（新 Refresh Token / Access Token / 防循环标记），自动同步并回写本地存储
     */
    static adoptLiveCredential(liveCred: {
        email: string;
        accessToken: string;
        refreshToken: string;
        expiry?: number;
        writerId?: string | null;
        aicodeScopeSignOutAttemptedAt?: number | null;
    }): { changed: boolean; updatedAccount?: Account } {
        if (!liveCred.email || (!liveCred.accessToken && !liveCred.refreshToken)) {
            return { changed: false };
        }

        const targetEmail = liveCred.email.trim().toLowerCase();
        const index = this.loadIndex();
        const match = index.accounts.find(a => a.email.trim().toLowerCase() === targetEmail);
        if (!match) {
            return { changed: false };
        }

        let changed = false;
        let account: Account;
        try {
            account = this.loadAccount(match.id);
        } catch (e) {
            return { changed: false };
        }

        if (!account.token) {
            account.token = {
                access_token: liveCred.accessToken,
                refresh_token: liveCred.refreshToken,
                expiry_timestamp: liveCred.expiry || Math.floor(Date.now() / 1000) + 3599,
                email: liveCred.email
            };
            changed = true;
        } else {
            // 1. Refresh Token 差异比对与采纳 (关键：解决缺少 aicode scope 的老旧 Token)
            if (liveCred.refreshToken && liveCred.refreshToken.trim() && liveCred.refreshToken !== account.token.refresh_token) {
                console.log(`[Cockpit] 侦测到 IDE 会话拥有更新的 Refresh Token (${targetEmail})，执行自动自愈采纳。`);
                account.token.refresh_token = liveCred.refreshToken.trim();
                this.clearQuotaCache(account.token.access_token);
                changed = true;
            }
            // 2. Access Token 差异比对
            if (liveCred.accessToken && liveCred.accessToken.trim() && liveCred.accessToken !== account.token.access_token) {
                this.clearQuotaCache(account.token.access_token);
                account.token.access_token = liveCred.accessToken.trim();
                changed = true;
            }
            // 3. 过期时间戳
            if (liveCred.expiry && liveCred.expiry > 0 && Math.abs((account.token.expiry_timestamp || 0) - liveCred.expiry) > 60) {
                account.token.expiry_timestamp = liveCred.expiry;
                changed = true;
            }
            account.token.email = liveCred.email;
        }

        // 4. 系统原生凭据 (writer_id 与 aicode_scope_sign_out_attempted_at)
        if (liveCred.writerId || liveCred.aicodeScopeSignOutAttemptedAt) {
            if (!account.system_credential) {
                account.system_credential = {};
            }
            if (liveCred.writerId && account.system_credential.writer_id !== liveCred.writerId) {
                account.system_credential.writer_id = liveCred.writerId;
                changed = true;
            }
            if (liveCred.aicodeScopeSignOutAttemptedAt && account.system_credential.aicode_scope_sign_out_attempted_at !== liveCred.aicodeScopeSignOutAttemptedAt) {
                account.system_credential.aicode_scope_sign_out_attempted_at = liveCred.aicodeScopeSignOutAttemptedAt;
                changed = true;
            }
        }

        if (changed) {
            account.last_used = Date.now();
            this.saveAccount(account);
            console.log(`[Cockpit] 自动采纳并自愈完成: ${account.email} (已同步最新 IDE 鉴权凭据)`);
            return { changed: true, updatedAccount: account };
        }

        return { changed: false, updatedAccount: account };
    }

    private static updateIndexSummary(account: Account) {
        try {
            const index = this.loadIndex();
            const existingIndex = index.accounts.findIndex(a => a.id === account.id);
            const summary: AccountSummary = {
                id: account.id,
                email: account.email,
                name: account.name,
                created_at: account.created_at,
                last_used: account.last_used
            };

            if (existingIndex >= 0) {
                index.accounts[existingIndex] = summary;
            } else {
                index.accounts.push(summary);
            }
            this.saveIndex(index);
        } catch (e) {
            console.error('Failed to update index summary', e);
        }
    }

    /**
     * 启动时的静默对账机制，确保索引与物理文件 100% 同步
     * (与 loadIndex 自愈形成互补：差距大时信物理文件，差距极小时清木马/死链)
     */
    static reconcileIndexAtStartup(): void {
        try {
            const index = this.loadIndex();
            let indexChanged = false;

            const actualFiles = new Set<string>();
            if (fs.existsSync(ACCOUNTS_DIR)) {
                fs.readdirSync(ACCOUNTS_DIR)
                    .filter((f: string) => f.endsWith('.json'))
                    .map((f: string) => f.replace('.json', ''))
                    .forEach((id: string) => actualFiles.add(id));
            }

            // 1. 清理死链 (索引里有，但物理文件没有)
            const validAccounts: AccountSummary[] = [];
            for (const account of index.accounts) {
                if (actualFiles.has(account.id)) {
                    validAccounts.push(account);
                } else {
                    console.log(`[Cockpit] 启动对账: 移除遗失的索引死链 ${account.email}`);
                    indexChanged = true;
                }
            }
            
            // 2. 恢复孤儿账户 (物理文件有，但不在索引里)
            const indexedIds = new Set(validAccounts.map(a => a.id));
            for (const fileId of actualFiles) {
                if (!indexedIds.has(fileId)) {
                    try {
                        const ghostFilePath = path.join(ACCOUNTS_DIR, `${fileId}.json`);
                        const accountObj = JSON.parse(fs.readFileSync(ghostFilePath, 'utf8'));
                        validAccounts.push({
                            id: accountObj.id,
                            email: accountObj.email,
                            name: accountObj.name || '',
                            created_at: accountObj.created_at || 0,
                            last_used: accountObj.last_used || 0
                        });
                        console.log(`[Cockpit] 启动对账: 从孤儿文件中恢复账号 ${accountObj.email}`);
                        indexChanged = true;
                    } catch(e) {
                        console.warn(`[Cockpit] 启动对账: 无法恢复无效的账号文件 ${fileId}.json`);
                    }
                }
            }
            
            index.accounts = validAccounts;
            if (index.current_account_id && !actualFiles.has(index.current_account_id)) {
                index.current_account_id = validAccounts.length > 0 ? validAccounts[0].id : null;
                indexChanged = true;
            }

            if (indexChanged) {
                this.saveIndex(index);
            }

        } catch (e) {
            console.error('[Cockpit] 启动对账失败', e);
        }
    }

    static async refreshToken(refreshToken: string): Promise<{ accessToken: string, expiresIn: number, idToken?: string }> {
        const response = await httpPost(TOKEN_URL, {
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
            refresh_token: refreshToken,
            grant_type: "refresh_token",
        }, { timeout: 10000 });

        if (response.status === 200) {
            return {
                accessToken: response.data.access_token,
                expiresIn: response.data.expires_in,
                idToken: response.data.id_token
            };
        } else {
            throw new Error(`Token refresh failed: ${response.data}`);
        }
    }

    /**
     * 判断配额桶是否属于 5 小时滑动窗口
     */
    static is5hBucket(bucket: { window?: string; bucketId?: string } | null | undefined): boolean {
        if (!bucket) return false;
        const win = (bucket.window || '').toLowerCase();
        const bid = (bucket.bucketId || '').toLowerCase();
        return win.includes('5h') || bid.includes('5h') || win.includes('hour') || bid.includes('hour');
    }

    /**
     * 判断配额桶是否属于 7 天周配额窗口
     */
    static isWeeklyBucket(bucket: { window?: string; bucketId?: string } | null | undefined): boolean {
        if (!bucket) return false;
        const win = (bucket.window || '').toLowerCase();
        const bid = (bucket.bucketId || '').toLowerCase();
        return win.includes('week') || bid.includes('week');
    }

    /**
     * 判断时间字段是否包含有效的重置时间（过滤无实际限额周期的空壳桶）
     */
    static hasValidResetTime(rawTime?: string, formattedTime?: string): boolean {
        const raw = (rawTime || '').trim();
        if (raw) {
            return !isNaN(new Date(raw).getTime());
        }
        return Boolean((formattedTime || '').trim());
    }

    /**
     * 判断 5H 桶是否有效（必须存在且具备有效的重置周期）
     */
    static isValid5hBucket(bucket: { window?: string; bucketId?: string; resetTimeRaw?: string; resetTime?: string } | null | undefined): boolean {
        return this.is5hBucket(bucket) && this.hasValidResetTime(bucket?.resetTimeRaw, bucket?.resetTime);
    }

    /**
     * 判断配额桶的 resetTime 是否为上游对未使用窗口返回的动态占位值（借鉴 t3code #22815 / PR #23558）。
     * 仅当三条件同时满足时返回 true：
     * 1. remainingFraction 严格等于 1（不使用四舍五入后的 percentage）
     * 2. description 为 undefined（一旦产生使用，服务端会附带说明文案）
     * 3. resetTime 落在 requestedAt + windowMs 的 ±60s 容差内
     */
    static isDynamicPlaceholderResetTime(
        bucket: {
            window?: string;
            bucketId?: string;
            remainingFraction?: number;
            description?: string;
            resetTime?: string;
            resetTimeRaw?: string;
        } | null | undefined,
        requestedAt: number
    ): boolean {
        if (!bucket || !Number.isFinite(requestedAt)) {
            return false;
        }
        if (typeof bucket.remainingFraction !== 'number' || bucket.remainingFraction !== 1) {
            return false;
        }
        if (bucket.description !== undefined) {
            return false;
        }
        const windowMs = this.is5hBucket(bucket)
            ? 5 * 3600 * 1000
            : (this.isWeeklyBucket(bucket) ? 7 * 24 * 3600 * 1000 : NaN);
        if (!Number.isFinite(windowMs)) {
            return false;
        }
        const rawTime = bucket.resetTimeRaw ?? bucket.resetTime;
        const resetMs = typeof rawTime === 'string' && rawTime ? Date.parse(rawTime) : NaN;
        if (!Number.isFinite(resetMs)) {
            return false;
        }
        return Math.abs(resetMs - requestedAt - windowMs) <= 60_000;
    }

    /**
     * 按官方 quota_groups 构建模型归属匹配器，将每个模型精准归入对应官方分组
     */
    private static matchModelsToQuotaGroups(models: QuotaModel[], quotaGroups: QuotaGroup[]): Map<QuotaGroup, QuotaModel[]> {
        const groupModelsMap = new Map<QuotaGroup, QuotaModel[]>();
        if (!quotaGroups || quotaGroups.length === 0) {
            return groupModelsMap;
        }

        let claudeGroup: QuotaGroup | null = null;
        let geminiBaseGroup: QuotaGroup | null = null;
        const specialGroups: { group: QuotaGroup; tokens: string[] }[] = [];
        const ignoredTokens = new Set(['gemini', 'models', 'model', 'group', 'the', 'and', 'for', '4', '5', 'limit', 'weekly', '5h', 'wtu', 'bucket']);

        for (const group of quotaGroups) {
            groupModelsMap.set(group, []);
            const gname = (group.displayName || '').toLowerCase();
            const isClaude = gname.includes('claude') || gname.includes('gpt') || gname.includes('3p');
            const isGeminiBase = gname === 'gemini models' || gname === 'gemini';

            if (isClaude) {
                if (!claudeGroup) claudeGroup = group;
            } else if (isGeminiBase) {
                if (!geminiBaseGroup) geminiBaseGroup = group;
            } else {
                // 特殊高级独立分组：动态提取特征代词 (如 argon, carbon 等)
                const tokens: string[] = [];
                for (const p of gname.split(/[^a-z0-9]+/)) {
                    if (p && !ignoredTokens.has(p) && !tokens.includes(p)) {
                        tokens.push(p);
                    }
                }
                for (const b of group.buckets || []) {
                    for (const bp of (b.bucketId || '').toLowerCase().split(/[^a-z0-9]+/)) {
                        if (bp && !ignoredTokens.has(bp) && !tokens.includes(bp)) {
                            tokens.push(bp);
                        }
                    }
                }
                if (tokens.length > 0) {
                    specialGroups.push({ group, tokens });
                } else if (gname.includes('gemini') && !geminiBaseGroup) {
                    geminiBaseGroup = group;
                }
            }
        }

        for (const model of models) {
            const nameLower = (model.name || '').toLowerCase();
            const isClaudeOrGpt = nameLower.includes('claude') || nameLower.includes('gpt');
            let matchedGroup: QuotaGroup | null = null;

            // 1. 优先匹配特殊高级分组 (如 argon, carbon)
            for (const sp of specialGroups) {
                if (sp.tokens.some(t => nameLower.includes(t))) {
                    matchedGroup = sp.group;
                    break;
                }
            }

            // 2. 匹配常规分组
            if (!matchedGroup) {
                if (isClaudeOrGpt) {
                    matchedGroup = claudeGroup;
                } else if (nameLower.startsWith('gemini')) {
                    matchedGroup = geminiBaseGroup;
                }
            }

            if (matchedGroup) {
                const list = groupModelsMap.get(matchedGroup);
                if (list) list.push(model);
            }
        }

        return groupModelsMap;
    }

    /**
     * 构造与官方 cloudcode 接口对齐的精简请求头
     */
    private static buildQuotaHeaders(accessToken: string): Record<string, string> {
        return {
            "Authorization": `Bearer ${accessToken}`,
            "User-Agent": ANTIGRAVITY_USER_AGENT,
            "Content-Type": "application/json"
        };
    }

    /**
     * 清洗单个分组内的配额桶：
     * 1. 剔除上游标记为 disabled 的桶；
     * 2. 当同组 weekly 桶已耗尽（remainingFraction <= 0）时，剔除失效的 5h 桶；
     * 3. 剔除缺失有效 resetTime 的 5h 占位桶。
     */
    private static sanitizeGroupBuckets<T extends {
        window?: string;
        bucketId?: string;
        remainingFraction?: number;
        percentage?: number;
        resetTimeRaw?: string;
        resetTime?: string;
        disabled?: boolean;
    }>(buckets: T[]): { buckets: T[]; removed5h: boolean } {
        const hasWeeklyExhausted = buckets.some(b => {
            if (b.disabled || !this.isWeeklyBucket(b)) {
                return false;
            }
            if (typeof b.remainingFraction === 'number') {
                return b.remainingFraction <= 0;
            }
            if (typeof b.percentage === 'number') {
                return b.percentage <= 0;
            }
            return false;
        });

        let removed5h = false;
        const filtered = buckets.filter(b => {
            if (b.disabled) {
                if (this.is5hBucket(b)) {
                    removed5h = true;
                }
                return false;
            }
            if (this.is5hBucket(b)) {
                if (hasWeeklyExhausted || !this.hasValidResetTime(b.resetTimeRaw, b.resetTime)) {
                    removed5h = true;
                    return false;
                }
            }
            return true;
        });

        return { buckets: filtered, removed5h };
    }

    /**
     * 规范化配额数据：
     * 1. 过滤 disabled 桶、周额度归零后失效的 5H 桶及缺少有效 resetTime 的 5H 占位桶；
     * 2. 修复旧缓存快照中被误标为 has_5h=true 的模型，并保留/补全其真实周重置时间；
     * 3. 当 weekly 桶缺失 resetTime 时，从同组有效模型回填真实周重置时间；
     * 4. 若传入 fetchedAt（旧缓存落盘时间戳），为尚未标记的桶自动补算动态占位标记并同步至对应模型。
     */
    static normalizeQuotaData<T>(quotaData: T, fetchedAt?: number): T {
        const q = quotaData as any;
        if (!q || q.is_error || q.is_forbidden) {
            return quotaData;
        }

        const models: QuotaModel[] = Array.isArray(q.models)
            ? q.models.map((m: QuotaModel) => ({ ...m }))
            : [];

        const rawGroups: QuotaGroup[] | undefined = Array.isArray(q.quota_groups)
            ? q.quota_groups.map((qg: QuotaGroup) => ({
                ...qg,
                buckets: Array.isArray(qg.buckets) ? qg.buckets.map((b: QuotaBucket) => ({ ...b })) : []
            }))
            : undefined;

        if (!rawGroups || rawGroups.length === 0) {
            return {
                ...q,
                models
            };
        }

        const groupModelsMap = this.matchModelsToQuotaGroups(models, rawGroups);

        for (const group of rawGroups) {
            const sanitized = this.sanitizeGroupBuckets(group.buckets);
            group.buckets = sanitized.buckets;

            const valid5hBucket = group.buckets.find(b => this.isValid5hBucket(b));
            const weeklyBucket = group.buckets.find(b => this.isWeeklyBucket(b));
            const groupModels = groupModelsMap.get(group) || [];

            if (!valid5hBucket) {
                for (const model of groupModels) {
                    if (model.has_5h || sanitized.removed5h) {
                        model.has_5h = false;
                        // 历史脏缓存中被清空 weekly_reset_time 时，从原本保留的 7 天 reset_time 恢复
                        if (!this.hasValidResetTime(model.weekly_reset_time_raw, model.weekly_reset_time) &&
                            this.hasValidResetTime(model.reset_time_raw, model.reset_time)) {
                            model.weekly_reset_time = model.reset_time;
                            model.weekly_reset_time_raw = model.reset_time_raw;
                        }
                    }
                }
            }

            const weeklyHadValidReset = Boolean(weeklyBucket && this.hasValidResetTime(weeklyBucket.resetTimeRaw, weeklyBucket.resetTime));
            if (weeklyBucket && !weeklyHadValidReset) {
                const fallbackModel = groupModels.find(m =>
                    this.hasValidResetTime(m.weekly_reset_time_raw, m.weekly_reset_time) ||
                    (!m.has_5h && this.hasValidResetTime(m.reset_time_raw, m.reset_time))
                );
                if (fallbackModel) {
                    const resolvedTime = fallbackModel.weekly_reset_time || (!fallbackModel.has_5h ? fallbackModel.reset_time : '') || '';
                    const resolvedRaw = fallbackModel.weekly_reset_time_raw || (!fallbackModel.has_5h ? fallbackModel.reset_time_raw : '') || '';
                    weeklyBucket.resetTime = resolvedTime;
                    weeklyBucket.resetTimeRaw = resolvedRaw;
                    for (const model of groupModels) {
                        if (!this.hasValidResetTime(model.weekly_reset_time_raw, model.weekly_reset_time)) {
                            model.weekly_reset_time = resolvedTime;
                            model.weekly_reset_time_raw = resolvedRaw;
                        }
                    }
                }
            }

            // 兼容旧磁盘缓存：若传入 fetchedAt 且桶尚未标记 isResetTimeDynamic，按三条件自动补算并透传到模型
            if (typeof fetchedAt === 'number' && Number.isFinite(fetchedAt)) {
                for (const b of group.buckets) {
                    if (b.isResetTimeDynamic !== undefined) continue;
                    // 缺失原始 resetTime 而被回填的 weekly 桶不参与动态占位补算
                    if (b === weeklyBucket && !weeklyHadValidReset) continue;
                    if (this.isDynamicPlaceholderResetTime(b, fetchedAt)) {
                        b.isResetTimeDynamic = true;
                    }
                }
                if (valid5hBucket?.isResetTimeDynamic === true) {
                    for (const model of groupModels) {
                        if (model.has_5h && model.is_5h_reset_dynamic === undefined) {
                            model.is_5h_reset_dynamic = true;
                        }
                    }
                }
                if (weeklyHadValidReset && weeklyBucket?.isResetTimeDynamic === true) {
                    for (const model of groupModels) {
                        if (model.is_weekly_reset_dynamic === undefined) {
                            model.is_weekly_reset_dynamic = true;
                        }
                    }
                }
            }
        }

        return {
            ...quotaData,
            models,
            quota_groups: rawGroups
        };
    }

    /**
     * 判断配额接口错误是否允许回退到下一个备用端点（429 / 5xx / 瞬态网络错误）。
     */
    private static shouldFallbackQuotaEndpoint(err: any): boolean {
        const status = err?.response?.status;
        if (status === 429 || (typeof status === 'number' && status >= 500)) {
            return true;
        }
        return isTransientNetworkError(err);
    }

    static async fetchQuota(accessToken: string, projectId: string | null = null) {
        // First fetch project and tier with fallback support
        let finalProjectId = projectId;
        let tier: string | null = null;

        const headers = AccountManager.buildQuotaHeaders(accessToken);

        for (const ep of LOAD_CODE_ASSIST_ENDPOINTS) {
            try {
                const loadRes = await httpPost(ep,
                    { metadata: { ideType: "ANTIGRAVITY" } },
                    {
                        headers,
                        timeout: 10000,
                        retries: 1,
                        retryDelayMs: 300
                    }
                );
                if (loadRes.status === 200) {
                    let loadData = loadRes.data || {};
                    if (!loadData.paidTier && loadData.cloudaicompanionProject) {
                        try {
                            const retryRes = await httpPost(ep,
                                {
                                    cloudaicompanionProject: loadData.cloudaicompanionProject,
                                    metadata: { ideType: "ANTIGRAVITY" }
                                },
                                {
                                    headers,
                                    timeout: 10000,
                                    retries: 1,
                                    retryDelayMs: 300
                                }
                            );
                            if (retryRes.status === 200 && retryRes.data) {
                                loadData = {
                                    ...retryRes.data,
                                    cloudaicompanionProject: retryRes.data.cloudaicompanionProject || loadData.cloudaicompanionProject
                                };
                            }
                        } catch (retryErr: any) {
                            if (retryErr.response?.status === 401) {
                                throw retryErr;
                            }
                            // 二次确认失败时沿用首轮 loadCodeAssist 结果
                        }
                    }
                    finalProjectId = loadData.cloudaicompanionProject || finalProjectId;
                    tier = (loadData.paidTier && loadData.paidTier.id) || (loadData.currentTier && loadData.currentTier.id);
                    break; // Success, exit loop
                }
            } catch (e: any) {
                const status = e.response?.status;
                if (status === 401) {
                    throw e;
                }
                const target = formatSafeUrl(ep);
                if (AccountManager.shouldFallbackQuotaEndpoint(e)) {
                    const reason = status ? `HTTP ${status}` : (e.code || e.message || 'Network error');
                    logger.warn(`LoadCodeAssist 在 ${target} 遇到 ${reason}，尝试下一端点`, {
                        dedupeKey: `lca_fallback:${target}:${reason}`
                    });
                    continue;
                }
                logger.warn(`LoadCodeAssist 在 ${target} 失败: ${e.message || 'Unknown error'}`, {
                    dedupeKey: `lca_err:${target}:${status || 'NA'}`
                });
                break; // Stop for non-retryable errors like 403
            }
        }

        finalProjectId = finalProjectId || DEFAULT_PROJECT_ID;

        let finalResponse: any = null;
        let lastError: any = null;
        let successfulModelsEndpoint: string | null = null;

        for (const ep of QUOTA_API_ENDPOINTS) {
            try {
                const response = await httpPost(ep,
                    { project: finalProjectId },
                    {
                        headers,
                        timeout: 10000,
                        retries: 1,
                        retryDelayMs: 300
                    }
                );
                
                if (response.status === 403) {
                    return { is_forbidden: true, models: [], tier };
                }
                
                finalResponse = response;
                successfulModelsEndpoint = ep;
                break; // Success, exit loop
            } catch (quotaErr: any) {
                const status = quotaErr.response?.status;
                const statusText = quotaErr.response?.statusText || '';
                const errMsg = quotaErr.message || 'Unknown error';
                const isTransient = isTransientNetworkError(quotaErr);

                if (status === 403) {
                    return { is_forbidden: true, models: [], tier };
                }

                if (status === 401) {
                    throw quotaErr;
                }

                lastError = {
                    is_error: true,
                    is_transient_error: isTransient,
                    error_status: status || 0,
                    error_message: status ? `HTTP ${status} ${statusText}` : errMsg,
                    models: [],
                    tier
                };

                const target = formatSafeUrl(ep);
                if (AccountManager.shouldFallbackQuotaEndpoint(quotaErr)) {
                    const reason = status ? `HTTP ${status}` : (quotaErr.code || errMsg);
                    logger.warn(`配额接口 ${target} 失败 (${reason})，回退下一端点`, {
                        dedupeKey: `quota_fallback:${target}:${reason}`
                    });
                    continue;
                }
                
                // For other errors (e.g., mismatch, 400), don't fallback, just return error
                logger.error(`配额接口 ${target} 返回不可重试错误: HTTP ${status || 'N/A'} - ${errMsg}`, {
                    dedupeKey: `quota_err:${target}:${status || 'NA'}`
                });
                return lastError;
            }
        }

        if (!finalResponse) {
            const finalResult = lastError || { is_error: true, is_transient_error: true, error_message: 'All endpoints exhausted', models: [], tier };
            logger.error(`所有配额端点均失败: ${finalResult.error_message}`, {
                dedupeKey: `quota_exhausted:${finalResult.error_message}`
            });
            return finalResult;
        }

        const modelsData = finalResponse.data.models || {};
        const models: any[] = [];

        for (const [name, info] of Object.entries(modelsData)) {
            const modelInfo = info as any;

            // 过滤不可用、已禁用或灰显占位符模型 (如 gemini-4-carbon-disabled, tagTitle: Unavailable 等)
            if (modelInfo.disabled || name.toLowerCase().endsWith('-disabled') || modelInfo.tagTitle === 'Unavailable') {
                continue;
            }

            const quotaInfo = modelInfo.quotaInfo || {};
            // 真实有效模型必须具备有效的重置时间
            if (!quotaInfo.resetTime) {
                continue;
            }

            // 将 UTC 时间转换为本地时区显示格式
            let localResetTime = '';
            if (quotaInfo.resetTime) {
                try {
                    const resetDate = new Date(quotaInfo.resetTime);
                    // 使用 zh-CN locale 格式化为本地时间
                    localResetTime = resetDate.toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: false
                    });
                } catch (e) {
                    localResetTime = quotaInfo.resetTime; // 格式化失败时保留原值
                }
            }

            models.push({
                name,
                percentage: Math.round((quotaInfo.remainingFraction || 0) * 100),
                reset_time: localResetTime,
                reset_time_raw: quotaInfo.resetTime || "" // 保留原始 UTC 时间供 tooltip 计算使用
            });
        }

        models.sort((a, b) => a.name.localeCompare(b.name));

        // Best-effort: 获取分组配额汇总 (5h + weekly)
        let quotaGroups: QuotaGroup[] | null = null;
        let preferredSummaryOrigin: string | null = null;
        if (successfulModelsEndpoint) {
            try {
                preferredSummaryOrigin = new URL(successfulModelsEndpoint).origin;
            } catch {
                preferredSummaryOrigin = null;
            }
        }
        try {
            quotaGroups = await AccountManager.fetchQuotaSummary(accessToken, finalProjectId, preferredSummaryOrigin);
        } catch (e: any) {
            if (e.response?.status === 401) {
                throw e;
            }
            logger.warn(`获取分组配额汇总失败，将仅展示基础模型配额: ${e.message || e}`, {
                dedupeKey: 'quota_summary_catch'
            });
        }

        // 模型配额融合 (Fusion Rule)
        // 将真实 5h 滑动桶与 weekly 周配额桶数据同时融合绑定到对应模型
        if (quotaGroups && quotaGroups.length > 0) {
            const groupModelsMap = AccountManager.matchModelsToQuotaGroups(models, quotaGroups);

            for (const [matchedGroup, groupModels] of groupModelsMap.entries()) {
                // 1. 查找真实有效的 5h 滑动桶（必须具备有效 resetTime）
                const bucket5h = matchedGroup.buckets.find(b => AccountManager.isValid5hBucket(b));
                // 2. 查找 weekly 周配额桶
                const bucketWeekly = matchedGroup.buckets.find(b => AccountManager.isWeeklyBucket(b));

                for (const model of groupModels) {
                    const baseResetTime = model.reset_time;
                    const baseResetTimeRaw = model.reset_time_raw;

                    if (bucket5h) {
                        model.has_5h = true;
                        model.percentage = bucket5h.percentage;
                        model.reset_time = bucket5h.resetTime;
                        model.reset_time_raw = bucket5h.resetTimeRaw;
                        if (bucket5h.isResetTimeDynamic === true) {
                            model.is_5h_reset_dynamic = true;
                        } else {
                            delete model.is_5h_reset_dynamic;
                        }
                    } else {
                        model.has_5h = false;
                        delete model.is_5h_reset_dynamic;
                    }

                    if (bucketWeekly) {
                        model.has_weekly = true;
                        model.weekly_percentage = bucketWeekly.percentage;
                        model.weekly_reset_time = bucketWeekly.resetTime || baseResetTime;
                        model.weekly_reset_time_raw = bucketWeekly.resetTimeRaw || baseResetTimeRaw;
                        if (AccountManager.hasValidResetTime(bucketWeekly.resetTimeRaw, bucketWeekly.resetTime) && bucketWeekly.isResetTimeDynamic === true) {
                            model.is_weekly_reset_dynamic = true;
                        } else {
                            delete model.is_weekly_reset_dynamic;
                        }
                    } else {
                        // 未找到周配额桶时，保留原有基础值作为周配额兜底
                        model.has_weekly = true;
                        model.weekly_percentage = model.percentage;
                        model.weekly_reset_time = baseResetTime;
                        model.weekly_reset_time_raw = baseResetTimeRaw;
                        delete model.is_weekly_reset_dynamic;
                    }
                }
            }
        } else {
            // 无 quotaGroups 时，基础模型数据作为周配额兜底
            for (const model of models) {
                model.has_5h = false;
                model.has_weekly = true;
                model.weekly_percentage = model.percentage;
                model.weekly_reset_time = model.reset_time;
                model.weekly_reset_time_raw = model.reset_time_raw;
            }
        }

        return AccountManager.normalizeQuotaData({
            is_forbidden: false,
            models,
            tier,
            project_id: finalProjectId,
            quota_groups: quotaGroups || undefined
        });
    }

    /**
     * 获取按模型组汇总的配额数据 (包含 5h 滑动窗口与 weekly 周配额桶)
     * - 优先对齐主接口成功使用的端点域名
     * - 单次超时收紧为 6s，且遇到超时最多仅回退 1 个非 sandbox 备选端点（避免阻塞 30s）
     */
    static async fetchQuotaSummary(
        accessToken: string,
        projectId: string | null = null,
        preferredOrigin: string | null = null
    ): Promise<QuotaGroup[] | null> {
        const payload = projectId ? { project: projectId } : {};
        const headers = AccountManager.buildQuotaHeaders(accessToken);

        const orderedEndpoints = preferredOrigin
            ? [
                ...QUOTA_SUMMARY_ENDPOINTS.filter(ep => ep.startsWith(preferredOrigin)),
                ...QUOTA_SUMMARY_ENDPOINTS.filter(ep => !ep.startsWith(preferredOrigin))
            ]
            : [...QUOTA_SUMMARY_ENDPOINTS];

        let timeoutCount = 0;

        for (let i = 0; i < orderedEndpoints.length; i++) {
            const ep = orderedEndpoints[i];
            try {
                // 在鉴权完成后、发起本次端点请求前捕获时间戳，避免重试/超时拉宽 60s 容差
                const requestedAt = Date.now();
                const res = await httpPost(ep, payload, {
                    headers,
                    timeout: 6000,
                    retries: 1,
                    retryDelayMs: 300
                });

                if (res.status === 200 && res.data && Array.isArray(res.data.groups)) {
                    const groups: QuotaGroup[] = res.data.groups.map((g: any) => {
                        const mappedBuckets: QuotaBucket[] = (g.buckets || []).map((b: any) => {
                            const remainingFraction = typeof b.remainingFraction === 'number' ? b.remainingFraction : 0;
                            let localResetTime = '';
                            if (b.resetTime) {
                                try {
                                    const resetDate = new Date(b.resetTime);
                                    localResetTime = resetDate.toLocaleString('zh-CN', {
                                        month: '2-digit',
                                        day: '2-digit',
                                        hour: '2-digit',
                                        minute: '2-digit',
                                        hour12: false
                                    });
                                } catch {
                                    localResetTime = b.resetTime;
                                }
                            }
                            const isResetTimeDynamic = AccountManager.isDynamicPlaceholderResetTime(
                                {
                                    window: b.window,
                                    bucketId: b.bucketId,
                                    remainingFraction,
                                    description: b.description,
                                    resetTime: b.resetTime
                                },
                                requestedAt
                            );
                            return {
                                bucketId: b.bucketId || '',
                                window: b.window || '',
                                remainingFraction,
                                percentage: Math.round(remainingFraction * 100),
                                resetTime: localResetTime,
                                resetTimeRaw: b.resetTime || '',
                                displayName: b.displayName || undefined,
                                description: b.description || undefined,
                                ...(b.disabled ? { disabled: true } : {}),
                                ...(isResetTimeDynamic ? { isResetTimeDynamic: true } : {})
                            };
                        });
                        return {
                            displayName: g.displayName || '',
                            description: g.description || undefined,
                            buckets: AccountManager.sanitizeGroupBuckets(mappedBuckets).buckets
                        };
                    });
                    return groups;
                }
            } catch (e: any) {
                const status = e.response?.status;
                if (status === 401) {
                    throw e;
                }
                const target = formatSafeUrl(ep);
                if (AccountManager.shouldFallbackQuotaEndpoint(e)) {
                    const reason = status ? `HTTP ${status}` : (e.code || e.message || 'Network error');
                    if (isTimeoutError(e)) {
                        timeoutCount += 1;
                        const nextEp = orderedEndpoints[i + 1];
                        const canFallbackOnTimeout = timeoutCount < 2 && Boolean(nextEp) && !nextEp.includes('.sandbox.');
                        if (!canFallbackOnTimeout) {
                            logger.warn(`QuotaSummary 在 ${target} 遇到 ${reason}，已达超时预算上限，跳过其余端点`, {
                                dedupeKey: `summary_timeout_stop:${reason}`
                            });
                            break;
                        }
                    }
                    logger.warn(`QuotaSummary 在 ${target} 遇到 ${reason}，回退下一端点`, {
                        dedupeKey: `summary_fallback:${target}:${reason}`
                    });
                    continue;
                }
                logger.warn(`QuotaSummary 在 ${target} 失败: HTTP ${status || 'N/A'} - ${e.message}`, {
                    dedupeKey: `summary_err:${target}:${status || 'NA'}`
                });
                break;
            }
        }
        return null;
    }

    // --- 配额缓存层 ---
    private static _quotaCache = new Map<string, { data: any; timestamp: number }>();
    private static readonly _CACHE_TTL = 15 * 1000; // 15 秒 TTL

    /**
     * 带缓存的配额获取。
     * 短时间内（TTL 内）对同一 accessToken 的多次调用直接复用缓存，
     * 避免 StatusBar / Dashboard / TreeView 各自独立发起重复请求。
     */
    static async fetchQuotaCached(accessToken: string, projectId: string | null = null) {
        const cacheKey = accessToken.substring(0, 32);
        const cached = this._quotaCache.get(cacheKey);

        if (cached && (Date.now() - cached.timestamp) < this._CACHE_TTL) {
            return cached.data;
        }

        const data = await this.fetchQuota(accessToken, projectId);
        if (!data.is_error) {
            this._quotaCache.set(cacheKey, { data, timestamp: Date.now() });
        }
        return data;
    }

    /**
     * 仅从缓存中读取配额数据（不发起网络请求）。
     * 用于 Dashboard 首次打开时快速渲染已有数据，无论是否过期。
     * 返回 null 表示缓存中没有该 token 的数据。
     */
    static getQuotaFromCache(accessToken: string): any | null {
        const cacheKey = accessToken.substring(0, 32);
        const cached = this._quotaCache.get(cacheKey);
        return cached ? cached.data : null;
    }

    /**
     * 获取账号配额（结合内存缓存与磁盘持久化快照）。
     * 1. 优先读取内存中的实时缓存（若有 token）；
     * 2. 若内存无，则读取账号文件持久化的 cached_quota，并回填内存缓存；
     * 3. 否则返回 null。
     */
    static getQuota(account: Account): any | null {
        if (account.token?.access_token) {
            const memQuota = this.getQuotaFromCache(account.token.access_token);
            if (memQuota) {
                return memQuota;
            }
        }
        if (account.cached_quota?.data) {
            const normalized = this.normalizeQuotaData(account.cached_quota.data, account.cached_quota.fetched_at);
            // 回填内存缓存以供后续短时间内高效复用
            if (account.token?.access_token) {
                const cacheKey = account.token.access_token.substring(0, 32);
                this._quotaCache.set(cacheKey, {
                    data: normalized,
                    timestamp: account.cached_quota.fetched_at || Date.now()
                });
            }
            return normalized;
        }
        return null;
    }

    /**
     * 读取账号已缓存的项目 ID，供 loadCodeAssist 异常时优先复用
     */
    static getPreferredProjectId(account?: Account | null): string | null {
        if (!account) {
            return null;
        }
        return account.project_id || account.cached_quota?.data?.project_id || null;
    }

    /**
     * 保存指定账号的最新配额快照到磁盘文件。
     */
    static saveAccountQuota(accountId: string, quotaData: any): void {
        if (!quotaData || quotaData.is_error) {
            return;
        }
        try {
            const account = this.loadAccount(accountId);
            if (quotaData.project_id && typeof quotaData.project_id === 'string') {
                account.project_id = quotaData.project_id;
            }
            account.cached_quota = {
                data: quotaData,
                fetched_at: Date.now()
            };
            this.saveAccount(account);
        } catch (e) {
            console.error(`[Cockpit] Failed to save cached quota for ${accountId}:`, e);
        }
    }

    /** 清除配额缓存。传入 accessToken 时仅清除该账号的缓存，不传则清除全部 */
    static clearQuotaCache(accessToken?: string): void {
        if (accessToken) {
            const cacheKey = accessToken.substring(0, 32);
            this._quotaCache.delete(cacheKey);
        } else {
            this._quotaCache.clear();
        }
    }

    static deleteAccount(accountId: string) {
        const index = this.loadIndex();

        // Remove from index
        const originalLength = index.accounts.length;
        index.accounts = index.accounts.filter(acc => acc.id !== accountId);

        if (index.accounts.length === originalLength) {
            console.warn(`Account ${accountId} not found in index.`);
        }

        // Handle current account deletion
        if (index.current_account_id === accountId) {
            index.current_account_id = index.accounts.length > 0 ? index.accounts[0].id : null;
        }

        this.saveIndex(index);

        // Delete file
        const file = path.join(ACCOUNTS_DIR, `${accountId}.json`);
        if (fs.existsSync(file)) {
            try {
                fs.unlinkSync(file);
            } catch (e) {
                console.error(`Failed to delete account file: ${file}`, e);
            }
        }
    }
}
