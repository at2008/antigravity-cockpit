import * as vscode from 'vscode';
import * as http from 'http';
import * as url from 'url';
import * as crypto from 'crypto';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { httpGet, httpPost } from './httpClient';
import { AccountTreeProvider } from './accountTreeProvider';
import { AccountManager, Account, TokenInfo } from './accountManager';
import { ProcessManager } from './processManager';
import { DBManager } from './dbManager';
import {
    AUTH_URL,
    CLIENT_ID,
    CLIENT_SECRET,
    OAUTH_SCOPES,
    TOKEN_URL,
    USERINFO_URL,
    getVSCDBPath,
    getActiveDbPaths,
    getAntigravityDbCandidates,
    TargetClient,
    migrateDataDir,
} from './constants';

import { DashboardProvider } from './dashboardProvider';
import { ModelGroupManager } from './modelGroupManager';
import { SwitcherProxy } from './switcherProxy';
import { TokenStatsManager } from './tokenStatsManager';
import { t } from './i18n';
import { logger } from './logger';

/**
 * 计算字符串在等宽字体下的视觉宽度
 * CJK字符和 Emoji 计为 2 个单位，其余 ASCII 字符计为 1 个单位
 */
function getVisualWidth(str: string): number {
    let width = 0;
    for (const char of str) {
        const code = char.charCodeAt(0);
        // CJK 字符范围: 0x4E00 - 0x9FFF, 全角字符: 0xFF00 - 0xFFEF
        if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0xFF00 && code <= 0xFFEF)) {
            width += 2;
        } else if (char.length > 1) { // 处理 surrogate pairs (如 Emoji)
            width += 2;
        } else {
            width += 1;
        }
    }
    return width;
}

export function activate(context: vscode.ExtensionContext) {
    logger.init(context);
    // 🔄 配置目录迁移：从旧路径 ~/.antigravity_tools 复制到 ~/.antigravity_cockpit
    migrateDataDir();

    const getConfiguredDbPath = () => {
        const config = vscode.workspace.getConfiguration('antigravity-cockpit');
        const targetClient = config.get<TargetClient>('targetClient', 'all');
        return getVSCDBPath(config.get<string>('databasePathOverride', ''), targetClient);
    };

    const getActiveDbPathsList = () => {
        const config = vscode.workspace.getConfiguration('antigravity-cockpit');
        const targetClient = config.get<TargetClient>('targetClient', 'all');
        return getActiveDbPaths(targetClient, config.get<string>('databasePathOverride', ''));
    };

    const accountTreeProvider = new AccountTreeProvider();
    // vscode.window.registerTreeDataProvider('antigravityAccounts', accountTreeProvider);

    // --- Welcome Message for First Install ---
    if (!context.globalState.get('hasShownWelcome')) {
        vscode.window.showInformationMessage(
            t('welcomeMessage'),
            t('openPanel')
        ).then(selection => {
            if (selection === t('openPanel')) {
                vscode.commands.executeCommand('antigravity-cockpit.openDashboard');
            }
        });
        context.globalState.update('hasShownWelcome', true);
    }

    // --- Status Bar Section ---
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10000);
    statusBarItem.command = 'antigravity-cockpit.openDashboard';
    context.subscriptions.push(statusBarItem);

    // 立即显示状态栏（初始状态）
    statusBarItem.text = `$(sync~spin) ${t('loading')}`;
    statusBarItem.tooltip = t('loadingTooltip');
    statusBarItem.show();

    // --- Configuration Change Listener ---
    // 监听配置变化（特别是语言切换），并实时刷新界面显示
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('antigravity-cockpit.language')) {
            updateStatusBar();
            // 如果面板已打开，通知面板更新语言（虽然面板通常会由 dashboardProvider 自己更新）
            vscode.commands.executeCommand('antigravity-cockpit.refreshAccounts');
        }
    }));




    /**
     * 🔄 IDE 账号同步检测
     * 每次定时刷新时调用，检测 Antigravity IDE 中当前登录的账号
     * 是否与插件的 current_account_id 一致。
     * 
     * - 如果一致 → 无需操作
     * - 如果不一致且该 email 已在插件中 → 切换 current_account_id + 更新 Token
     * - 如果不一致且该 email 不在插件中 → 自动创建新账号并设为当前账号
     * 
     * @returns true 如果发生了账号切换/导入（调用方可据此刷新 UI）
     */
    async function syncWithIdeAccount(): Promise<boolean> {
        try {
            const activePaths = getActiveDbPathsList();

            // 0. 主动探测并自愈当前活跃账号凭据 (对标 adoptSessionTokens)
            try {
                const liveCred = await SwitcherProxy.getLiveIdeCredential(activePaths);
                if (liveCred) {
                    const adoption = AccountManager.adoptLiveCredential(liveCred);
                    if (adoption.changed) {
                        console.log(`[Cockpit] 凭据自愈成功: ${liveCred.email}`);
                    }
                }
            } catch (adoptErr) {
                console.warn('[Cockpit] 凭据自愈检查跳过:', adoptErr);
            }

            // 1. 先读取运行中实时变更的 auth status，用于协同感知多端最新账号
            const authStatus = await DBManager.readAuthStatus(activePaths);
            const index = AccountManager.loadIndex();

            if (authStatus.state === 'logged_out') {
                console.log('[Cockpit] antigravityAuthStatus 显示 IDE 已注销，停止热同步，等待下一次稳定登录状态。');
                return false;
            }

            if (authStatus.state === 'authenticated' && authStatus.email) {
                const liveIdeEmail = authStatus.email;
                let verifiedLiveEmail: string | null = null;

                if (authStatus.apiKey) {
                    try {
                        const liveUserInfo = await getUserInfo(authStatus.apiKey);
                        if (liveUserInfo && liveUserInfo.email === liveIdeEmail) {
                            verifiedLiveEmail = liveIdeEmail;
                        } else {
                            console.warn(`[Cockpit] antigravityAuthStatus 邮箱校验不一致，忽略热切换: status=${liveIdeEmail}, api=${liveUserInfo?.email || 'unknown'}`);
                        }
                    } catch (e) {
                        console.warn(`[Cockpit] antigravityAuthStatus apiKey 校验失败，忽略热切换: ${liveIdeEmail}`);
                    }
                }

                if (!verifiedLiveEmail) {
                    // 运行中的 auth status 在登出/过渡态下可能残留旧账号，此时不做热切换
                    // 交给下方的完整 token 同步或下次稳定状态再处理
                } else {
                    if (index.current_account_id) {
                        try {
                            const currentAccount = AccountManager.loadAccount(index.current_account_id);
                            if (currentAccount.email === verifiedLiveEmail) {
                                if (currentAccount.token && authStatus.apiKey && currentAccount.token.access_token !== authStatus.apiKey) {
                                    AccountManager.clearQuotaCache(currentAccount.token.access_token);
                                    currentAccount.token.access_token = authStatus.apiKey;
                                    currentAccount.token.email = verifiedLiveEmail;
                                    currentAccount.last_used = Date.now();
                                    AccountManager.saveAccount(currentAccount);
                                    return true;
                                }

                                currentAccount.last_used = Date.now();
                                AccountManager.saveAccount(currentAccount);
                                return false;
                            }
                        } catch (e) {
                            // 当前账号损坏时继续尝试按 email 对账
                        }
                    }

                    const liveExisting = index.accounts.find(a => a.email === verifiedLiveEmail);
                    if (liveExisting) {
                        const account = AccountManager.loadAccount(liveExisting.id);
                        if (account.token && authStatus.apiKey && account.token.access_token !== authStatus.apiKey) {
                            AccountManager.clearQuotaCache(account.token.access_token);
                            account.token.access_token = authStatus.apiKey;
                        }
                        account.last_used = Date.now();
                        AccountManager.saveAccount(account);

                        const freshIndex = AccountManager.loadIndex();
                        freshIndex.current_account_id = liveExisting.id;
                        AccountManager.saveIndex(freshIndex);

                        console.log(`[Cockpit] 已根据 antigravityAuthStatus 切换到已有账号: ${verifiedLiveEmail}`);
                        vscode.window.showInformationMessage(t('ideSyncSwitched', verifiedLiveEmail));
                        accountTreeProvider.refresh();
                        DashboardProvider.refresh();
                        return true;
                    }
                }
            }

            // 2. 再读取完整 Token，用于重启后完整同步、刷新 Token、自动导入新账号
            const tokenInfo = await DBManager.readFullTokenInfo(activePaths);
            if (!tokenInfo) {
                // IDE 中无登录信息（可能 IDE 未启动或已登出），不做任何操作
                return false;
            }

            // 3. 确保 Token 可用（如果在 5 分钟内过期，则提前刷新）
            let accessToken = tokenInfo.access_token;
            let refreshToken = tokenInfo.refresh_token;
            let expiry = tokenInfo.expiry;

            if (Date.now() / 1000 > expiry - 300) {
                try {
                    const refreshed = await AccountManager.refreshToken(refreshToken);
                    accessToken = refreshed.accessToken;
                    expiry = Math.floor(Date.now() / 1000) + refreshed.expiresIn;
                } catch (refreshErr) {
                    console.warn('[Cockpit] IDE Token 刷新失败，跳过同步检测。');
                    return false;
                }
            }

            // 4. 快速路径：先用 access_token 比对当前账号，避免不必要的 API 请求
            if (index.current_account_id) {
                try {
                    const currentAccount = AccountManager.loadAccount(index.current_account_id);
                    if (currentAccount.token && currentAccount.token.refresh_token === refreshToken) {
                        // refresh_token 相同 → 同一个账号，确认为活跃状态
                        currentAccount.last_used = Date.now();
                        AccountManager.saveAccount(currentAccount);
                        // 账号并未真正变更，静默处理，返回 false 防止全局触发了无意义的渲染重绘
                        return false;
                    }
                } catch (e) {
                    // 当前账号加载失败，继续进行完整检测
                }
            }

            // 5. refresh_token 不同 → 需要获取 email 进行精确匹配
            let userInfo: any;
            try {
                userInfo = await getUserInfo(accessToken);
            } catch (infoErr) {
                console.warn('[Cockpit] 同步检测：获取用户信息失败，跳过。');
                return false;
            }

            if (!userInfo || !userInfo.email) {
                return false;
            }

            const ideEmail = userInfo.email;

            // 6. 检查当前账号是否已经是这个 email
            if (index.current_account_id) {
                try {
                    const currentAccount = AccountManager.loadAccount(index.current_account_id);
                    if (currentAccount.email === ideEmail) {
                        // email 一致，只需更新 Token（IDE 可能刷新了 Token）
                        currentAccount.token = {
                            access_token: accessToken,
                            refresh_token: refreshToken,
                            expiry_timestamp: expiry,
                            email: ideEmail
                        };
                        currentAccount.last_used = Date.now();
                        AccountManager.saveAccount(currentAccount);
                        return true;
                    }
                } catch (e) {
                    // 继续
                }
            }

            // 7. IDE 的 email 与插件当前账号不同 → 需要切换
            console.log(`[Cockpit] 检测到 IDE 账号变更: IDE=${ideEmail}`);

            const existing = index.accounts.find(a => a.email === ideEmail);

            if (existing) {
                // 7a. 该 email 在插件中已有记录 → 切换到该账号并更新 Token
                const account = AccountManager.loadAccount(existing.id);
                // 清除该账号旧 Token 的缓存（Token 即将被更新）
                if (account.token) {
                    AccountManager.clearQuotaCache(account.token.access_token);
                }
                account.token = {
                    access_token: accessToken,
                    refresh_token: refreshToken,
                    expiry_timestamp: expiry,
                    email: ideEmail
                };
                AccountManager.saveAccount(account);

                // 更新当前选中账号（须重拉最新索引防覆盖）
                const freshIndex = AccountManager.loadIndex();
                freshIndex.current_account_id = existing.id;
                AccountManager.saveIndex(freshIndex);

                console.log(`[Cockpit] 已同步切换到已有账号: ${ideEmail}`);
                vscode.window.showInformationMessage(t('ideSyncSwitched', ideEmail));

                // 刷新 UI
                accountTreeProvider.refresh();
                DashboardProvider.refresh();
                return true;

            } else {
                // 7b. 全新账号 → 自动导入并设为当前
                const accountId = (crypto as any).randomUUID
                    ? (crypto as any).randomUUID()
                    : Math.random().toString(36).substring(2) + Date.now().toString(36);

                const newAccount: Account = {
                    id: accountId,
                    email: ideEmail,
                    name: userInfo.name || '',
                    created_at: Date.now(),
                    last_used: Date.now(),
                    disabled: false,
                    token: {
                        access_token: accessToken,
                        refresh_token: refreshToken,
                        expiry_timestamp: expiry,
                        email: ideEmail
                    }
                };

                AccountManager.saveAccount(newAccount);

                // saveAccount 内部的 updateIndexSummary 已将新账号加入索引，
                // 这里重新加载最新索引，仅设置 current_account_id，
                // 避免用旧快照 saveIndex 覆盖导致索引丢失。
                const freshIndex = AccountManager.loadIndex();
                freshIndex.current_account_id = accountId;
                AccountManager.saveIndex(freshIndex);

                // 新账号无缓存，无需清除

                console.log(`[Cockpit] 已自动导入并切换到新账号: ${ideEmail}`);
                vscode.window.showInformationMessage(
                    t('ideSyncImported', ideEmail),
                    t('openPanel')
                ).then(selection => {
                    if (selection === t('openPanel')) {
                        vscode.commands.executeCommand('antigravity-cockpit.openDashboard');
                    }
                });

                // 刷新 UI
                accountTreeProvider.refresh();
                DashboardProvider.refresh();
                return true;
            }

        } catch (e) {
            console.error('[Cockpit] IDE 账号同步检测出错:', e);
            return false;
        }
    }

    async function updateStatusBar() {
        const index = AccountManager.loadIndex();
        if (!index.current_account_id) {
            statusBarItem.text = `$(account) ${t('noAccount')}`;
            statusBarItem.tooltip = t('loginTooltip');
            statusBarItem.show();
            return;
        }

        try {
            const account = AccountManager.loadAccount(index.current_account_id);

            if (!account.token) {
                statusBarItem.text = `$(account) ${account.email.split('@')[0]}`;
                statusBarItem.tooltip = t('accountDetailsTooltip');
                statusBarItem.show();
                return;
            }

            let quota;
            try {
                // 尝试获取配额（使用缓存版本，避免与 Dashboard 重复请求）
                quota = await AccountManager.fetchQuotaCached(
                    account.token.access_token,
                    AccountManager.getPreferredProjectId(account)
                );
            } catch (err: any) {
                // 如果是 401 (Unauthorized)，尝试刷新 Token
                if (err.response && err.response.status === 401) {
                    try {
                        console.log('Token expired (401), attempting to refresh...');
                        const oldAccessToken = account.token.access_token;
                        const refreshed = await AccountManager.refreshToken(account.token.refresh_token);

                        // 更新内存和文件中的 Token
                        account.token.access_token = refreshed.accessToken;
                        account.token.expiry_timestamp = Math.floor(Date.now() / 1000) + refreshed.expiresIn;
                        AccountManager.saveAccount(account);

                        // 使用新 Token 重试获取配额
                        AccountManager.clearQuotaCache(oldAccessToken);
                        quota = await AccountManager.fetchQuotaCached(
                            refreshed.accessToken,
                            AccountManager.getPreferredProjectId(account)
                        );
                        console.log('Token refreshed and quota fetched successfully.');
                    } catch (refreshErr) {
                        // 刷新失败，抛出原始错误或刷新错误
                        console.error('Failed to refresh token:', refreshErr);
                        throw err; // 抛出原始 401 错误，让外层 catch 处理
                    }
                } else {
                    // 非 401 错误，直接抛出
                    throw err;
                }
            }

            if (quota && !quota.is_error) {
                quota = AccountManager.normalizeQuotaData(quota);
            }

            // 自动同步/发现当前账号的官方模型分组
            if (quota && !quota.is_error) {
                const discovered = ModelGroupManager.extractGroupsFromQuota(quota);
                if (discovered.length > 0) {
                    ModelGroupManager.syncDiscoveredGroups(discovered);
                }
            }

            // 如果配额正常，持久化沉淀到当前账号的磁盘文件中并同步已打开的管理面板
            if (quota && !quota.is_error && index.current_account_id) {
                AccountManager.saveAccountQuota(index.current_account_id, quota);
                DashboardProvider.postUpdate();
            }

            // 加载分组配置
            const groupsConfig = ModelGroupManager.loadGroups();
            const CACHE_FALLBACK_MAX_AGE_MS = 60 * 60 * 1000;
            let staleFallbackReason: string | null = null;
            let staleCachedAt: number | null = null;

            if (quota.is_error) {
                const cachedSnapshot = account.cached_quota;
                const canUseCachedFallback =
                    Boolean(quota.is_transient_error) &&
                    Boolean(cachedSnapshot?.data) &&
                    !cachedSnapshot?.data?.is_error &&
                    typeof cachedSnapshot?.fetched_at === 'number' &&
                    (Date.now() - cachedSnapshot.fetched_at) <= CACHE_FALLBACK_MAX_AGE_MS;

                if (canUseCachedFallback && cachedSnapshot) {
                    staleFallbackReason = quota.error_message || 'Network error';
                    staleCachedAt = cachedSnapshot.fetched_at;
                    quota = AccountManager.normalizeQuotaData(cachedSnapshot.data, cachedSnapshot.fetched_at);
                    logger.warn(`实时配额刷新遭遇瞬态错误 (${staleFallbackReason})，状态栏临时降级展示本地缓存`, {
                        dedupeKey: `statusbar_cache_fallback:${account.id}:${staleFallbackReason}`
                    });
                } else {
                    // 配额 API 返回了非瞬态错误或无近期有效缓存，显示错误状态但不影响面板功能
                    const errText = quota.error_message || 'Error';
                    statusBarItem.text = `$(warning) ${account.email.split('@')[0]} ⚠`;

                    const errorTooltip = new vscode.MarkdownString();
                    errorTooltip.isTrusted = true;
                    errorTooltip.supportHtml = true;
                    errorTooltip.appendMarkdown(`🛸 **Antigravity Cockpit**\n\n`);
                    errorTooltip.appendMarkdown(`⚠️ ${t('quotaFetchError')}: ${errText}\n\n`);
                    errorTooltip.appendMarkdown(`*${t('quotaStatusBarRetryHint')}*\n`);
                    statusBarItem.tooltip = errorTooltip;
                    statusBarItem.command = 'antigravity-cockpit.openDashboard';
                    statusBarItem.show();
                    return;
                }
            }

            // 解析当前账号在各已启用分组下的实际配额
            interface ResolvedGroup {
                group: any;
                has5h: boolean;
                pct5h?: number;
                reset5hRaw?: string;
                reset5hText?: string;
                hasWeekly: boolean;
                pctWeekly?: number;
                resetWeeklyRaw?: string;
                resetWeeklyText?: string;
            }

            const resolvedGroups: ResolvedGroup[] = [];

            if (!quota.is_forbidden) {
                const enabledGroups = (groupsConfig.groups || [])
                    .filter((g: any) => g.enabled !== false)
                    .sort((a: any, b: any) => (a.order || 0) - (b.order || 0));

                const findMatchingModelsForGroup = (g: any): any[] => {
                    if (!quota.models || quota.models.length === 0) return [];
                    const gid = (g.id || '').toLowerCase();
                    const oname = (g.officialName || '').toLowerCase();
                    const isClaude = gid.includes('claude') || gid.includes('3p') || oname.includes('claude') || oname.includes('gpt');
                    const isGeminiBase = (gid === 'gemini_models' || gid === 'gemini' || oname === 'gemini models' || oname === 'gemini');
                    const spToken = gid.replace(/gemini_?/g, '').replace(/_models?/g, '').replace(/[^a-z0-9]+/g, '');

                    return quota.models.filter((m: any) => {
                        const mname = (m.name || '').toLowerCase();
                        if (isClaude) return mname.includes('claude') || mname.includes('gpt');
                        if (spToken && !isGeminiBase) return mname.includes(spToken);
                        if (isGeminiBase) return mname.includes('gemini');
                        return false;
                    });
                };

                for (const g of enabledGroups) {
                    let matched = false;
                    let has5h = false;
                    let pct5h: number | undefined;
                    let reset5hRaw: string | undefined;
                    let reset5hText: string | undefined;
                    let hasWeekly = false;
                    let pctWeekly: number | undefined;
                    let resetWeeklyRaw: string | undefined;
                    let resetWeeklyText: string | undefined;

                    // 1. 优先匹配官方 quota_groups
                    if (quota.quota_groups && quota.quota_groups.length > 0) {
                        const qg = quota.quota_groups.find((item: any) => {
                            const dname = (item.displayName || '').toLowerCase();
                            const oname = (g.officialName || '').toLowerCase();
                            const gid = (g.id || '').toLowerCase();
                            if (dname === oname) return true;
                            if (gid.includes('claude') || gid.includes('3p')) return dname.includes('claude') || dname.includes('gpt') || dname.includes('3p');
                            if (gid === 'gemini_models' || gid === 'gemini') return dname === 'gemini models' || dname === 'gemini';
                            // 动态提取特殊高级代号 (如 argon, carbon 等)
                            const spToken = gid.replace(/gemini_?/g, '').replace(/_models?/g, '').replace(/[^a-z0-9]+/g, '');
                            if (spToken && dname.includes(spToken)) return true;
                            return false;
                        });

                        if (qg && qg.buckets) {
                            matched = true;
                            const b5h = qg.buckets.find((b: any) => AccountManager.isValid5hBucket(b));
                            if (b5h) {
                                has5h = true;
                                pct5h = b5h.percentage;
                                reset5hRaw = b5h.resetTimeRaw;
                                reset5hText = b5h.resetTime;
                            }

                            const bW = qg.buckets.find((b: any) => AccountManager.isWeeklyBucket(b));
                            if (bW) {
                                hasWeekly = true;
                                pctWeekly = bW.percentage;
                                resetWeeklyRaw = bW.resetTimeRaw;
                                resetWeeklyText = bW.resetTime;
                                if (!AccountManager.hasValidResetTime(resetWeeklyRaw, resetWeeklyText)) {
                                    const fallbackModel = findMatchingModelsForGroup(g).find((m: any) =>
                                        AccountManager.hasValidResetTime(
                                            m.weekly_reset_time_raw || (!m.has_5h ? m.reset_time_raw : ''),
                                            m.weekly_reset_time || (!m.has_5h ? m.reset_time : '')
                                        )
                                    );
                                    if (fallbackModel) {
                                        resetWeeklyRaw = fallbackModel.weekly_reset_time_raw || (!fallbackModel.has_5h ? fallbackModel.reset_time_raw : '');
                                        resetWeeklyText = fallbackModel.weekly_reset_time || (!fallbackModel.has_5h ? fallbackModel.reset_time : '');
                                    }
                                }
                            }
                        }
                    }

                    // 2. 降级：从 models 列表推导
                    if (!matched && quota.models && quota.models.length > 0) {
                        const matchingModels = findMatchingModelsForGroup(g);

                        if (matchingModels.length > 0) {
                            matched = true;
                            const m5h = matchingModels.filter((m: any) => m.has_5h);
                            if (m5h.length > 0) {
                                has5h = true;
                                const lowest = m5h.reduce((min: any, cur: any) => cur.percentage < min.percentage ? cur : min, m5h[0]);
                                pct5h = lowest.percentage;
                                reset5hRaw = lowest.reset_time_raw;
                                reset5hText = lowest.reset_time;
                            }

                            const lowestW = matchingModels.reduce((min: any, cur: any) => {
                                const curW = cur.weekly_percentage !== undefined ? cur.weekly_percentage : cur.percentage;
                                const minW = min.weekly_percentage !== undefined ? min.weekly_percentage : min.percentage;
                                return curW < minW ? cur : min;
                            }, matchingModels[0]);

                            hasWeekly = true;
                            pctWeekly = lowestW.weekly_percentage !== undefined ? lowestW.weekly_percentage : lowestW.percentage;
                            resetWeeklyRaw = lowestW.weekly_reset_time_raw || (!lowestW.has_5h ? lowestW.reset_time_raw : '');
                            resetWeeklyText = lowestW.weekly_reset_time || (!lowestW.has_5h ? lowestW.reset_time : '');
                        }
                    }

                    if (matched) {
                        resolvedGroups.push({
                            group: g,
                            has5h,
                            pct5h,
                            reset5hRaw,
                            reset5hText,
                            hasWeekly,
                            pctWeekly,
                            resetWeeklyRaw,
                            resetWeeklyText
                        });
                    }
                }
            }

            if (resolvedGroups.length === 0 || quota.is_forbidden) {
                // 无分组或无权限，显示简单状态
                statusBarItem.text = `$(account) ${account.name || account.email.split('@')[0]}`;
            } else {
                // 方案 A 格式：斜杠区分周期，竖线区分分组，每组带三色小球，纯文本无时钟/日历 Emoji
                const groupTexts: string[] = [];
                for (const rg of resolvedGroups) {
                    const groupDisplayName = rg.group.name || rg.group.officialName;
                    const effectivePct = (rg.has5h && rg.pct5h !== undefined)
                        ? Math.min(rg.pct5h, rg.pctWeekly !== undefined ? rg.pctWeekly : 100)
                        : (rg.pctWeekly !== undefined ? rg.pctWeekly : 0);
                    const icon = effectivePct > 50 ? "🟢" : (effectivePct > 20 ? "🟡" : "🔴");

                    if (rg.has5h && rg.pct5h !== undefined && rg.hasWeekly && rg.pctWeekly !== undefined) {
                        groupTexts.push(`${icon} ${groupDisplayName}: ${rg.pct5h}%/${rg.pctWeekly}%`);
                    } else if (rg.hasWeekly && rg.pctWeekly !== undefined) {
                        groupTexts.push(`${icon} ${groupDisplayName}: ${rg.pctWeekly}%`);
                    } else if (rg.has5h && rg.pct5h !== undefined) {
                        groupTexts.push(`${icon} ${groupDisplayName}: ${rg.pct5h}%`);
                    }
                }

                if (groupTexts.length > 0) {
                    statusBarItem.text = groupTexts.join(" | ");
                } else {
                    statusBarItem.text = `$(account) ${account.name || account.email.split('@')[0]}`;
                }
            }

            // Generate detailed tooltip for hover
            let tooltip = new vscode.MarkdownString();
            tooltip.isTrusted = true;
            tooltip.supportHtml = true;

            const currentAccountLabel = account.name ? `${account.name} (${account.email})` : account.email;
            const tierBadge = quota.tier ? ` \`[${quota.tier}]\`` : '';

            tooltip.appendMarkdown(`🛸 **Antigravity Cockpit**${tierBadge}\n\n`);
            tooltip.appendMarkdown(`👤 **${currentAccountLabel}**\n\n`);

            if (staleFallbackReason && staleCachedAt) {
                const cacheTimeStr = new Date(staleCachedAt).toLocaleTimeString(
                    vscode.env.language.startsWith('zh') ? 'zh-CN' : 'en-US',
                    { hour: '2-digit', minute: '2-digit', hour12: false }
                );
                tooltip.appendMarkdown(`*⚠️ ${t('quotaCachedFallbackNote', staleFallbackReason, cacheTimeStr)}*\n\n`);
            }

            if (!quota.is_forbidden) {
                if (resolvedGroups.length === 0) {
                    tooltip.appendMarkdown(`*${t('noAccount')}*\n\n`);
                } else {
                    tooltip.appendMarkdown(`---\n\n`);

                    const makeAsciiBar = (pct: number): string => {
                        const safePct = Math.max(0, Math.min(100, Math.round(pct || 0)));
                        const filled = Math.round(safePct / 10);
                        const empty = 10 - filled;
                        return '■'.repeat(filled) + '□'.repeat(empty);
                    };

                    const formatCountdown = (rawTime?: string, fallback?: string): string => {
                        if (!rawTime) return fallback || '-';
                        const d = new Date(rawTime);
                        if (isNaN(d.getTime())) return fallback || '-';
                        const diff = d.getTime() - Date.now();
                        if (diff <= 0) return t('reset');
                        const h = Math.floor(diff / 3600000);
                        const m = Math.floor((diff % 3600000) / 60000);
                        const tStr = d.toLocaleTimeString(vscode.env.language.startsWith('zh') ? 'zh-CN' : 'en-US', {
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: false
                        });
                        if (h >= 24) {
                            const days = Math.floor(h / 24);
                            return `${days}d${h % 24}h (${tStr})`;
                        }
                        return `${h}h${String(m).padStart(2, '0')}m (${tStr})`;
                    };

                    for (const rg of resolvedGroups) {
                        const displayName = rg.group.name || rg.group.officialName;
                        tooltip.appendMarkdown(`**${displayName}**\n\n`);

                        // 5H 额度（仅具备 5H 时渲染，去掉文字只保留时钟 emoji）
                        if (rg.has5h && rg.pct5h !== undefined) {
                            const bar = makeAsciiBar(rg.pct5h);
                            const pStr = `${Math.round(rg.pct5h)}%`;
                            const cd = formatCountdown(rg.reset5hRaw, rg.reset5hText);
                            tooltip.appendMarkdown(`🕒 \`${bar}\` **${pStr}** → *${cd}*\n\n`);
                        }

                        // 周配额（去掉文字只保留日历 emoji）
                        if (rg.hasWeekly && rg.pctWeekly !== undefined) {
                            const bar = makeAsciiBar(rg.pctWeekly);
                            const pStr = `${Math.round(rg.pctWeekly)}%`;
                            const cd = formatCountdown(rg.resetWeeklyRaw, rg.resetWeeklyText);
                            tooltip.appendMarkdown(`📅 \`${bar}\` **${pStr}** → *${cd}*\n\n`);
                        }
                    }
                }

                tooltip.appendMarkdown(`---\n\n`);
                tooltip.appendMarkdown(`*💡 ${t('openSettingsPanel')}*\n`);
            } else {
                tooltip.appendMarkdown(`⚠️ ${t('quotaNoPermission')}\n\n`);
                tooltip.appendMarkdown(`*💡 ${t('openSettingsPanel')}*\n`);
            }

            statusBarItem.tooltip = tooltip;
            statusBarItem.command = 'antigravity-cockpit.openDashboard';
            statusBarItem.show();

            // 连接成功，重置错误状态
            lastConnectionError = false;
            connectionErrorCount = 0;
        } catch (e: any) {
            connectionErrorCount++;
            logger.error(`状态栏更新失败: ${e?.message || 'Unknown error'}`, {
                dedupeKey: `statusbar_catch:${e?.code || e?.message || 'unknown'}`
            });

            // 更新状态栏显示错误状态，点击时打开管理面板（而非仅重连）
            statusBarItem.text = `$(error) ${t('reconnect')}`;
            // 详细错误信息放在 tooltip 中，方便排查
            const errorTooltip = new vscode.MarkdownString();
            errorTooltip.appendMarkdown(`**Antigravity Copilot**\n\n`);
            errorTooltip.appendMarkdown(`❌ *连接失败*\n\n`);
            errorTooltip.appendMarkdown(`错误信息: ${e.message || 'Unknown error'}\n\n`);
            if (e.response && e.response.status) {
                errorTooltip.appendMarkdown(` (Status: ${e.response.status})`);
            }
            errorTooltip.appendMarkdown(`\n\n*点击打开管理面板，可切换账号或重试*`);
            statusBarItem.tooltip = errorTooltip;

            // 关键修复：错误状态下点击打开面板，而非僵死在 reconnect
            statusBarItem.command = 'antigravity-cockpit.openDashboard';
            statusBarItem.show();

            // 避免频繁通知：使用配置的刷新间隔作为通知间隔
            const now = Date.now();
            const notifyConfig = vscode.workspace.getConfiguration('antigravity-cockpit'); const notifyIntervalMs = (notifyConfig.get<number>('autoRefreshInterval', 5)) * 60 * 1000;
            const shouldNotify = !lastConnectionError || (now - lastNotificationTime > notifyIntervalMs);

            if (shouldNotify) {
                lastConnectionError = true;
                lastNotificationTime = now;

                const errorMessage = e.message || (vscode.env.language.startsWith('zh') ? '未知错误' : 'Unknown error');
                vscode.window.showWarningMessage(
                    t('connectionFailed', errorMessage),
                    t('openPanel'),
                    t('reconnect'),
                    t('close')
                ).then(selection => {
                    if (selection === t('reconnect')) {
                        updateStatusBar();
                    } else if (selection === t('openPanel')) {
                        vscode.commands.executeCommand('antigravity-cockpit.openDashboard');
                    }
                });
            }
        }
    }

    // 连接状态跟踪
    let lastConnectionError = false;
    let lastNotificationTime = 0;
    let connectionErrorCount = 0;

    // Initial update: 先进行静默对账修剪微小误差，再检测 IDE 当前账号情况并刷新状态栏
    AccountManager.reconcileIndexAtStartup();
    syncWithIdeAccount().finally(() => {
        updateStatusBar();
    });
    // Refresh status bar when list is refreshed
    const originalRefresh = accountTreeProvider.refresh.bind(accountTreeProvider);
    accountTreeProvider.refresh = () => {
        originalRefresh();
        updateStatusBar();
    };

    // 注册刷新状态栏命令 (供分组管理等功能调用)
    let refreshStatusBarCommand = vscode.commands.registerCommand('antigravity-cockpit.refreshStatusBar', () => {
        updateStatusBar();
    });
    context.subscriptions.push(refreshStatusBarCommand);

    // 注册重新连接命令
    let reconnectCommand = vscode.commands.registerCommand('antigravity-cockpit.reconnect', async () => {
        vscode.window.showInformationMessage(t('reconnecting'));
        try {
            await updateStatusBar();
            if (!lastConnectionError) {
                vscode.window.showInformationMessage(t('reconnectSuccess'));
            }
        } catch (e) {
            // 错误已在 updateStatusBar 中处理
        }
    });
    context.subscriptions.push(reconnectCommand);

    // --- 定时自动刷新功能 ---
    let autoRefreshTimer: NodeJS.Timeout | undefined;

    function setupAutoRefresh() {
        // 清除现有定时器
        if (autoRefreshTimer) {
            clearInterval(autoRefreshTimer);
            autoRefreshTimer = undefined;
        }

        // 读取配置
        const config = vscode.workspace.getConfiguration('antigravity-cockpit');
        const intervalMinutes = config.get<number>('autoRefreshInterval', 5);

        if (intervalMinutes > 0) {
            const intervalMs = intervalMinutes * 60 * 1000;
            autoRefreshTimer = setInterval(async () => {
                // 先检测 IDE 账号是否变更，再刷新状态栏
                const changed = await syncWithIdeAccount();
                if (changed) {
                    DashboardProvider.refresh();
                }
                updateStatusBar();
            }, intervalMs);
            console.log(`Antigravity Multi-Account Cockpit: 自动刷新已启用，间隔 ${intervalMinutes} 分钟`);
        } else {
            console.log('Antigravity Multi-Account Cockpit: 自动刷新已禁用');
        }
    }

    // 初始化定时刷新
    setupAutoRefresh();

    // --- DB 文件实时监听 (支持同时监听 IDE 与 2.6+ 工具端数据库) ---
    let dbWatchTimeout: NodeJS.Timeout | undefined;
    let dbWatchRetryTimeout: NodeJS.Timeout | undefined;
    let dbWatchers: fs.FSWatcher[] = [];

    const scheduleIdeAccountSync = (reason: string) => {
        if (dbWatchTimeout) {
            clearTimeout(dbWatchTimeout);
        }
        dbWatchTimeout = setTimeout(async () => {
            console.log(`[Cockpit] 数据库发生变动(${reason})，开始同步检测...`);
            const changed = await syncWithIdeAccount();
            if (changed) {
                DashboardProvider.refresh();
                updateStatusBar();
            }
        }, 2000);
    };

    const startDbWatcher = () => {
        const activePaths = getActiveDbPathsList();

        if (dbWatchRetryTimeout) {
            clearTimeout(dbWatchRetryTimeout);
            dbWatchRetryTimeout = undefined;
        }

        for (const w of dbWatchers) {
            try { w.close(); } catch {}
        }
        dbWatchers = [];

        const existingPaths = activePaths.filter((p: string) => fs.existsSync(p));

        if (existingPaths.length === 0) {
            console.warn(`[Cockpit] 目标客户端数据库均不存在，稍后重试监听: ${activePaths.join(' ; ')}`);
            dbWatchRetryTimeout = setTimeout(startDbWatcher, 5000);
            return;
        }

        for (const p of existingPaths) {
            try {
                const watcher = fs.watch(p, (eventType: string) => {
                    if (eventType === 'rename') {
                        console.log(`[Cockpit] 数据库监听收到 rename 事件 (${p})，准备重挂 watcher...`);
                        scheduleIdeAccountSync('rename');
                        dbWatchRetryTimeout = setTimeout(startDbWatcher, 1000);
                        return;
                    }

                    if (eventType === 'change') {
                        scheduleIdeAccountSync(`change:${path.basename(path.dirname(path.dirname(path.dirname(p))))}`);
                    }
                });

                watcher.on('error', (err) => {
                    console.warn(`[Cockpit] 数据库监听异常 (${p})，准备重试:`, err);
                    dbWatchRetryTimeout = setTimeout(startDbWatcher, 3000);
                });

                dbWatchers.push(watcher);
                console.log(`[Cockpit] 已启动数据库实时监听: ${p}`);
            } catch (err) {
                console.warn(`[Cockpit] 启动数据库监听失败 (${p}):`, err);
            }
        }
    };

    try {
        startDbWatcher();
    } catch (err) {
        console.warn('[Cockpit] 数据库监听启动失败, 退化为轮询模式:', err);
    }

    // 监听配置变化
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('antigravity-cockpit.autoRefreshInterval')) {
                setupAutoRefresh();
                vscode.window.showInformationMessage(t('autoRefreshUpdated'));
            }
            if (e.affectsConfiguration('antigravity-cockpit.targetClient') || e.affectsConfiguration('antigravity-cockpit.databasePathOverride')) {
                startDbWatcher();
            }
        })
    );

    // 确保插件停用时清除定时器
    context.subscriptions.push({
        dispose: () => {
            if (autoRefreshTimer) {
                clearInterval(autoRefreshTimer);
            }
            if (dbWatchTimeout) {
                clearTimeout(dbWatchTimeout);
            }
            if (dbWatchRetryTimeout) {
                clearTimeout(dbWatchRetryTimeout);
            }
            for (const w of dbWatchers) {
                try { w.close(); } catch {}
            }
            dbWatchers = [];
        }
    });

    let refreshCommand = vscode.commands.registerCommand('antigravity-cockpit.refreshAccounts', () => {
        accountTreeProvider.refresh();
    });

    let addAccountCommand = vscode.commands.registerCommand('antigravity-cockpit.addAccount', async () => {
        try {
            const tokenInfo = await performOAuth();
            if (tokenInfo) {
                const userInfo = await getUserInfo(tokenInfo.access_token);

                const index = AccountManager.loadIndex();
                const existing = index.accounts.find(a => a.email === userInfo.email);

                let accountId: string;
                let account: Account;

                if (existing) {
                    accountId = existing.id;
                    account = AccountManager.loadAccount(accountId);
                } else {
                    accountId = (crypto as any).randomUUID ? (crypto as any).randomUUID() : Math.random().toString(36).substring(2) + Date.now().toString(36);
                    account = {
                        id: accountId,
                        email: userInfo.email,
                        name: userInfo.name || '',
                        created_at: Date.now(),
                        last_used: Date.now(),
                        disabled: false
                    };
                    index.accounts.push({
                        id: accountId,
                        email: userInfo.email,
                        name: userInfo.name || '',
                        created_at: account.created_at,
                        last_used: account.last_used
                    });
                    if (!index.current_account_id) {
                        index.current_account_id = accountId;
                    }
                    AccountManager.saveIndex(index);
                }

                account.token = {
                    access_token: tokenInfo.access_token,
                    refresh_token: tokenInfo.refresh_token,
                    expiry_timestamp: Math.floor(Date.now() / 1000) + tokenInfo.expires_in,
                    email: userInfo.email,
                    id_token: tokenInfo.id_token
                };
                account.name = userInfo.name || account.name;
                account.last_used = Date.now();

                AccountManager.saveAccount(account);
                accountTreeProvider.refresh();
                DashboardProvider.refresh(); // 新增：刷新面板
                vscode.window.showInformationMessage(t('refreshSuccess', userInfo.email));
            }
        } catch (e) {
            vscode.window.showErrorMessage(t('addAccountFailed', (e as Error).message));
        }
    });

    let switchAccountCommand = vscode.commands.registerCommand('antigravity-cockpit.switchAccount', async (item: any) => {
        const accountId = item.accountId;
        if (!accountId) { return; }

        const config = vscode.workspace.getConfiguration('antigravity-cockpit');
        const switchMode = config.get<string>('switchMode', 'advanced');

        const message =
            switchMode === 'safe'
                ? t('switchConfirmSafe', item.email)
                : t('switchConfirmAdvanced', item.email);

        const confirm = await vscode.window.showWarningMessage(
            message,
            { modal: true },
            t('confirm')
        );

        if (confirm !== t('confirm')) { return; }

        if (switchMode === 'safe') {
            // 安全模式：热更新选中的目标数据库与账号索引，不做 Kill/自动重启
            try {
                const targetDbPaths = getActiveDbPathsList();
                const account = AccountManager.loadAccount(accountId);
                if (account.token) {
                    await DBManager.injectToken(
                        account.token.access_token,
                        account.token.refresh_token,
                        account.token.expiry_timestamp,
                        account.email,
                        targetDbPaths,
                        account.token.id_token
                    );
                    SwitcherProxy.syncSystemKeyring(
                        account.token.access_token,
                        account.token.refresh_token,
                        account.token.expiry_timestamp,
                        account.email,
                        account.token.id_token,
                        account.system_credential
                    );
                }
            } catch (injectErr) {
                console.warn('[Cockpit] Safe mode injection warning:', injectErr);
            }

            const index = AccountManager.loadIndex();
            index.current_account_id = accountId;
            AccountManager.saveIndex(index);

            // 更新最后活跃时间
            try {
                const account = AccountManager.loadAccount(accountId);
                account.last_used = Date.now();
                AccountManager.saveAccount(account);
            } catch (e) {}

            accountTreeProvider.refresh();
            DashboardProvider.refresh();

            vscode.window.showInformationMessage(
                t('switchConfirmSafe', item.email).split('\n\n')[0] + ' (Safe Mode)'
            );
            return;
        }

        // 高级模式下，先进行环境预检查
        const dbPathOverride = config.get<string>('databasePathOverride', '');
        const exePathConfig = config.get<{ win32?: string; darwin?: string; linux?: string }>('antigravityExecutablePath', {});
        const targetClient = config.get<TargetClient>('targetClient', 'all');

        const envCheck = SwitcherProxy.checkEnvironment(
            dbPathOverride || undefined,
            Object.keys(exePathConfig).length > 0 ? exePathConfig : undefined,
            targetClient
        );

        if (!envCheck.success) {
            // 有致命问题，显示详细信息
            const detailMessage = envCheck.suggestions.join('\n');
            const action = await vscode.window.showErrorMessage(
                t('envCheckFailed', detailMessage),
                { modal: true },
                t('tryAnyway'),
                t('cancel')
            );

            if (action !== t('tryAnyway')) {
                return;
            }
        } else if (envCheck.suggestions.length > 0) {
            // 有警告信息，但不是致命问题
            const warnMessage = envCheck.suggestions.join('\n');
            const action = await vscode.window.showWarningMessage(
                t('envCheckWarning', warnMessage),
                { modal: true },
                t('continue'),
                t('cancel')
            );

            if (action !== t('continue')) {
                return;
            }
        }

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: t('switchingAccount'),
            cancellable: false
        }, async (progress) => {
            try {
                progress.report({ message: t('loadingAccountInfo') });
                const account = AccountManager.loadAccount(accountId);
                if (!account.token) { throw new Error(vscode.env.language.startsWith('zh') ? "该账号暂无 Token" : "The account has no Token"); }

                // Check/Refresh token
                let token = account.token;
                if (Date.now() / 1000 > token.expiry_timestamp - 300) {
                    progress.report({ message: t('refreshingToken') });
                    const refreshed = await AccountManager.refreshToken(token.refresh_token);
                    token.access_token = refreshed.accessToken;
                    token.expiry_timestamp = Math.floor(Date.now() / 1000) + refreshed.expiresIn;
                    if (refreshed.idToken) {
                        token.id_token = refreshed.idToken;
                    }
                    account.token = token;
                    AccountManager.saveAccount(account);
                }

                progress.report({ message: "准备外部代理切换流程..." });

                // 更新最后活跃时间
                account.last_used = Date.now();
                AccountManager.saveAccount(account);

                // 更新当前账号索引
                const index = AccountManager.loadIndex();
                index.current_account_id = accountId;
                AccountManager.saveIndex(index);

                // 读取配置中的等待时间
                const processWaitSeconds = config.get<number>('processWaitSeconds', 10);

                // 启动外部代理接管后续的 Kill -> Inject -> Restart (协同更新多端数据库)
                await SwitcherProxy.executeExternalSwitch(
                    token.access_token,
                    token.refresh_token,
                    token.expiry_timestamp,
                    account.email,
                    dbPathOverride || undefined,
                    Object.keys(exePathConfig).length > 0 ? exePathConfig : undefined,
                    processWaitSeconds,
                    targetClient,
                    token.id_token,
                    account.system_credential
                );

                progress.report({ message: t('requestingRestart') });

                // 等待一小会儿确保代理脚本已启动
                await new Promise(resolve => setTimeout(resolve, 800));

                // 主动命令 IDE 退出 (双重保险)
                try {
                    await vscode.commands.executeCommand('workbench.action.quit');
                } catch (e) {
                    console.log('Quit command failed, relying on hard kill.');
                }

                accountTreeProvider.refresh();
                DashboardProvider.refresh();
            } catch (e) {
                vscode.window.showErrorMessage(`切换失败: ${(e as Error).message}`);
            }
        });
    });

    let openDashboardCommand = vscode.commands.registerCommand('antigravity-cockpit.openDashboard', async () => {
        // Phase 0: 立即打开面板（使用本地缓存数据渲染，0 延迟）
        DashboardProvider.createOrShow(context.extensionUri);

        // Phase 1: 后台检测 IDE 账号一致性（不阻塞面板显示）
        const accountChanged = await syncWithIdeAccount();

        // Phase 2: 如果账号发生变更，刷新面板内容
        if (accountChanged) {
            DashboardProvider.refresh();
        }
        // 无论是否变更，都刷新状态栏（可能有新的配额数据）
        updateStatusBar();
    });

    let refreshAccountCommand = vscode.commands.registerCommand('antigravity-cockpit.refreshAccount', async (accountId: string) => {
        try {
            await syncWithIdeAccount(); // 刷新前先主动侦测一次账号表更
            const account = AccountManager.loadAccount(accountId);
            if (account.token) {
                const oldAccessToken = account.token.access_token;
                const refreshed = await AccountManager.refreshToken(account.token.refresh_token);
                account.token.access_token = refreshed.accessToken;
                account.token.expiry_timestamp = Math.floor(Date.now() / 1000) + refreshed.expiresIn;
                account.last_used = Date.now();
                AccountManager.saveAccount(account);
                // 仅清除该账号旧 Token 的缓存，不影响其他账号
                AccountManager.clearQuotaCache(oldAccessToken);
                // 立即用新 Token 获取最新配额（写入缓存与持久化），供 Dashboard 直接读取
                const refreshedQuota = await AccountManager.fetchQuotaCached(
                    account.token.access_token,
                    AccountManager.getPreferredProjectId(account)
                );
                AccountManager.saveAccountQuota(accountId, refreshedQuota);
                if (refreshedQuota && !refreshedQuota.is_error) {
                    const discovered = ModelGroupManager.extractGroupsFromQuota(refreshedQuota);
                    if (discovered.length > 0) {
                        ModelGroupManager.syncDiscoveredGroups(discovered);
                    }
                }
                accountTreeProvider.refresh();
                DashboardProvider.refresh(); // 刷新设置面板
                updateStatusBar(); // 同步刷新状态栏限额数据
                vscode.window.showInformationMessage(t('refreshSuccess', account.email));
            }
        } catch (e) {
            vscode.window.showErrorMessage(t('refreshFailed', (e as Error).message));
        }
    });

    let deleteAccountCommand = vscode.commands.registerCommand('antigravity-cockpit.deleteAccount', async (item: any) => {
        const accountId = item.accountId;
        const email = item.email || '未命名账号';

        if (!accountId) { return; }

        const confirm = await vscode.window.showWarningMessage(
            t('deleteConfirm', email),
            { modal: true },
            t('confirm')
        );

        if (confirm !== t('confirm')) { return; }

        try {
            AccountManager.deleteAccount(accountId);

            // 如果删除了当前账号，更新状态栏
            updateStatusBar();

            accountTreeProvider.refresh();
            DashboardProvider.refresh();
            vscode.window.showInformationMessage(t('accountDeleted', email));
        } catch (e) {
            vscode.window.showErrorMessage(t('deleteFailed', (e as Error).message));
        }
    });

    let refreshAllAccountsCommand = vscode.commands.registerCommand('antigravity-cockpit.refreshAllAccounts', async () => {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: t('loading'),
            cancellable: false
        }, async (progress) => {
            progress.report({ message: '正在检测 IDE 最新登录状态...' });
            await syncWithIdeAccount(); // 新增：刷新前先主动侦测一次
            
            AccountManager.clearQuotaCache(); // 手动刷新全部 → 清除缓存
            const index = AccountManager.loadIndex();
            const total = index.accounts.length;
            
            for (let i = 0; i < total; i++) {
                const accSum = index.accounts[i];
                progress.report({ message: t('refreshingProgress', i + 1, total, accSum.email) });
                
                try {
                    const account = AccountManager.loadAccount(accSum.id);
                    if (account.token) {
                        const refreshed = await AccountManager.refreshToken(account.token.refresh_token);
                        account.token.access_token = refreshed.accessToken;
                        account.token.expiry_timestamp = Math.floor(Date.now() / 1000) + refreshed.expiresIn;
                        account.last_used = Date.now();
                        AccountManager.saveAccount(account);
                        // 立即获取配额写入缓存与持久化，供 Dashboard 直接读取
                        const refreshedQuota = await AccountManager.fetchQuotaCached(
                            account.token.access_token,
                            AccountManager.getPreferredProjectId(account)
                        );
                        AccountManager.saveAccountQuota(accSum.id, refreshedQuota);
                        if (refreshedQuota && !refreshedQuota.is_error) {
                            const discovered = ModelGroupManager.extractGroupsFromQuota(refreshedQuota);
                            if (discovered.length > 0) {
                                ModelGroupManager.syncDiscoveredGroups(discovered);
                            }
                        }
                    }
                    
                    // 局部刷新 UI: 仪表盘、侧边栏、状态栏
                    DashboardProvider.postUpdate(); // 仪表盘实时更新单个账号数据
                    accountTreeProvider.refresh();   // 侧边栏同步刷新
                    updateStatusBar();               // 状态栏同步刷新 (如果是当前账号)
                } catch (e) {
                    console.error(`无法刷新 ${accSum.email}`, e);
                }
            }
            // 循环结束后做最后的全局同步
            DashboardProvider.refresh(); // 做一次完整的 _update (含翻译等)
            vscode.window.showInformationMessage(t('allAccountsRefreshed'));
        });
    });

    // --- Token 登录命令 ---
    let loginWithTokenCommand = vscode.commands.registerCommand('antigravity-cockpit.loginWithToken', async (refreshTokenArg?: string) => {
        try {
            // 支持从 Dashboard 传入 token，或弹出输入框让用户手动输入
            let refreshTokenInput = refreshTokenArg;
            if (!refreshTokenInput) {
                refreshTokenInput = await vscode.window.showInputBox({
                    prompt: t('tokenLoginTitle'),
                    placeHolder: t('tokenLoginPlaceholder'),
                    password: true,
                    ignoreFocusOut: true
                });
            }

            if (!refreshTokenInput || !refreshTokenInput.trim()) {
                return;
            }

            const refreshTokenValue = refreshTokenInput.trim();

            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('tokenLoginValidating'),
                cancellable: false
            }, async () => {
                // 1. 用 refresh_token 获取 access_token
                const refreshed = await AccountManager.refreshToken(refreshTokenValue);
                const accessToken = refreshed.accessToken;
                const expiresIn = refreshed.expiresIn;

                // 2. 获取用户信息
                const userInfo = await getUserInfo(accessToken);
                if (!userInfo || !userInfo.email) {
                    throw new Error('Failed to retrieve user info from token');
                }

                // 3. 查重 → 创建或更新账号
                const index = AccountManager.loadIndex();
                const existing = index.accounts.find(a => a.email === userInfo.email);

                let accountId: string;
                let account: Account;

                if (existing) {
                    accountId = existing.id;
                    account = AccountManager.loadAccount(accountId);
                } else {
                    accountId = (crypto as any).randomUUID
                        ? (crypto as any).randomUUID()
                        : Math.random().toString(36).substring(2) + Date.now().toString(36);
                    account = {
                        id: accountId,
                        email: userInfo.email,
                        name: userInfo.name || '',
                        created_at: Date.now(),
                        last_used: Date.now(),
                        disabled: false
                    };
                    index.accounts.push({
                        id: accountId,
                        email: userInfo.email,
                        name: userInfo.name || '',
                        created_at: account.created_at,
                        last_used: account.last_used
                    });
                    if (!index.current_account_id) {
                        index.current_account_id = accountId;
                    }
                    AccountManager.saveIndex(index);
                }

                account.token = {
                    access_token: accessToken,
                    refresh_token: refreshTokenValue,
                    expiry_timestamp: Math.floor(Date.now() / 1000) + expiresIn,
                    email: userInfo.email,
                    id_token: refreshed.idToken
                };
                account.name = userInfo.name || account.name;
                account.last_used = Date.now();

                AccountManager.saveAccount(account);
                accountTreeProvider.refresh();
                DashboardProvider.refresh();
                vscode.window.showInformationMessage(t('tokenLoginSuccess', userInfo.email));
            });
        } catch (e) {
            vscode.window.showErrorMessage(t('tokenLoginFailed', (e as Error).message));
        }
    });
    context.subscriptions.push(loginWithTokenCommand);

    // --- 导出 Token 命令 ---
    let exportTokenCommand = vscode.commands.registerCommand('antigravity-cockpit.exportToken', async (accountId?: string) => {
        try {
            // 如果未传入 accountId，使用当前活跃账号
            if (!accountId) {
                const index = AccountManager.loadIndex();
                accountId = index.current_account_id || undefined;
            }

            if (!accountId) {
                vscode.window.showWarningMessage(t('exportTokenNoToken'));
                return;
            }

            const account = AccountManager.loadAccount(accountId);
            if (!account.token || !account.token.refresh_token) {
                vscode.window.showWarningMessage(t('exportTokenNoToken'));
                return;
            }

            // 先弹出安全警告确认
            const confirm = await vscode.window.showWarningMessage(
                t('exportTokenWarning'),
                { modal: true },
                t('copyToClipboard')
            );

            if (confirm === t('copyToClipboard')) {
                await vscode.env.clipboard.writeText(account.token.refresh_token);
                vscode.window.showInformationMessage(t('exportTokenCopied'));
            }
        } catch (e) {
            vscode.window.showErrorMessage((e as Error).message);
        }
    });
    context.subscriptions.push(exportTokenCommand);

    // --- 批量导出 Token 命令 ---
    let batchExportCommand = vscode.commands.registerCommand('antigravity-cockpit.batchExportTokens', async () => {
        try {
            const index = AccountManager.loadIndex();
            const exportData: { version: number; accounts: { email: string; refresh_token: string }[] } = {
                version: 1,
                accounts: []
            };

            for (const accSum of index.accounts) {
                try {
                    const account = AccountManager.loadAccount(accSum.id);
                    if (account.token && account.token.refresh_token) {
                        exportData.accounts.push({
                            email: account.email,
                            refresh_token: account.token.refresh_token
                        });
                    }
                } catch (e) {
                    console.warn(`Skipping account ${accSum.email}:`, e);
                }
            }

            if (exportData.accounts.length === 0) {
                vscode.window.showWarningMessage(t('batchExportNoAccounts'));
                return;
            }

            // 安全警告确认
            const confirm = await vscode.window.showWarningMessage(
                t('exportTokenWarning'),
                { modal: true },
                t('copyToClipboard')
            );

            if (confirm === t('copyToClipboard')) {
                await vscode.env.clipboard.writeText(JSON.stringify(exportData, null, 2));
                vscode.window.showInformationMessage(t('batchExportSuccess', exportData.accounts.length));
            }
        } catch (e) {
            vscode.window.showErrorMessage((e as Error).message);
        }
    });
    context.subscriptions.push(batchExportCommand);

    // --- 批量导入 Token 命令 ---
    let batchImportCommand = vscode.commands.registerCommand('antigravity-cockpit.batchImportTokens', async (jsonText?: string) => {
        try {
            // 支持从 Dashboard 传入 JSON，或弹出输入框
            let input = jsonText;
            if (!input) {
                input = await vscode.window.showInputBox({
                    prompt: t('batchImportTitle'),
                    placeHolder: t('batchImportPlaceholder'),
                    ignoreFocusOut: true
                });
            }

            if (!input || !input.trim()) {
                return;
            }

            let parsed: any;
            try {
                parsed = JSON.parse(input.trim());
            } catch (e) {
                vscode.window.showErrorMessage(t('batchImportInvalidFormat'));
                return;
            }

            if (!parsed.version || !Array.isArray(parsed.accounts) || parsed.accounts.length === 0) {
                vscode.window.showErrorMessage(t('batchImportInvalidFormat'));
                return;
            }

            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('batchImportValidating'),
                cancellable: false
            }, async (progress) => {
                let newCount = 0;
                let updatedCount = 0;
                let failedCount = 0;
                const total = parsed.accounts.length;

                for (let i = 0; i < total; i++) {
                    const item = parsed.accounts[i];
                    if (!item.refresh_token) {
                        failedCount++;
                        continue;
                    }

                    progress.report({ message: t('batchImportProgress', i + 1, total) });

                    try {
                        // 1. 用 refresh_token 获取 access_token
                        const refreshed = await AccountManager.refreshToken(item.refresh_token);
                        const accessToken = refreshed.accessToken;
                        const expiresIn = refreshed.expiresIn;

                        // 2. 获取用户信息
                        const userInfo = await getUserInfo(accessToken);
                        if (!userInfo || !userInfo.email) {
                            failedCount++;
                            continue;
                        }

                        // 3. 查重 → 创建或更新
                        const index = AccountManager.loadIndex();
                        const existing = index.accounts.find(a => a.email === userInfo.email);

                        let accountId: string;
                        let account: Account;

                        if (existing) {
                            accountId = existing.id;
                            account = AccountManager.loadAccount(accountId);
                            updatedCount++;
                        } else {
                            accountId = (crypto as any).randomUUID
                                ? (crypto as any).randomUUID()
                                : Math.random().toString(36).substring(2) + Date.now().toString(36);
                            account = {
                                id: accountId,
                                email: userInfo.email,
                                name: userInfo.name || '',
                                created_at: Date.now(),
                                last_used: Date.now(),
                                disabled: false
                            };
                            index.accounts.push({
                                id: accountId,
                                email: userInfo.email,
                                name: userInfo.name || '',
                                created_at: account.created_at,
                                last_used: account.last_used
                            });
                            if (!index.current_account_id) {
                                index.current_account_id = accountId;
                            }
                            AccountManager.saveIndex(index);
                            newCount++;
                        }

                        account.token = {
                            access_token: accessToken,
                            refresh_token: item.refresh_token,
                            expiry_timestamp: Math.floor(Date.now() / 1000) + expiresIn,
                            email: userInfo.email,
                            id_token: refreshed.idToken || item.id_token
                        };
                        account.name = userInfo.name || account.name;
                        account.last_used = Date.now();
                        AccountManager.saveAccount(account);
                    } catch (e) {
                        console.error(`Failed to import token for ${item.email || 'unknown'}:`, e);
                        failedCount++;
                    }
                }

                accountTreeProvider.refresh();
                DashboardProvider.refresh();
                const successCount = newCount + updatedCount;
                vscode.window.showInformationMessage(t('batchImportSuccess', successCount, newCount, updatedCount));
            });
        } catch (e) {
            vscode.window.showErrorMessage(t('batchImportFailed', (e as Error).message));
        }
    });
    context.subscriptions.push(batchImportCommand);

    // 打开外部切换代理日志目录（ag_switch_*.log 所在的临时目录）
    let openSwitchLogsCommand = vscode.commands.registerCommand('antigravity-cockpit.openSwitchLogs', async () => {
        const tempDir = os.tmpdir();
        const uri = vscode.Uri.file(tempDir);
        await vscode.env.openExternal(uri);
        vscode.window.showInformationMessage(t('openLogsTip'));
    });

    // 环境自检命令
    let diagnoseEnvironmentCommand = vscode.commands.registerCommand('antigravity-cockpit.diagnoseEnvironment', async () => {
        const { execSync } = require('child_process');
        const fs = require('fs');
        const path = require('path');
        const platform = os.platform();
        const config = vscode.workspace.getConfiguration('antigravity-cockpit');

        const results: string[] = [];
        results.push(t('envDiagnoseTitle'));

        // 1. Node.js 检测
        results.push(t('nodeSection'));
        let nodePath = '';
        let nodeStatus = t('statusNotFound');
        try {
            if (platform === 'win32') {
                try {
                    const result = execSync('where node', { encoding: 'utf-8', windowsHide: true });
                    const lines = result.trim().split('\n');
                    if (lines.length > 0 && fs.existsSync(lines[0].trim())) {
                        nodePath = lines[0].trim();
                        nodeStatus = t('statusFound');
                    }
                } catch (e) {
                    // 忽略
                }
            } else {
                nodePath = execSync('which node', { encoding: 'utf-8' }).trim();
                if (nodePath && fs.existsSync(nodePath)) {
                    nodeStatus = t('statusFound');
                }
            }
        } catch (e) {
            nodeStatus = t('statusDetectFailed');
        }
        results.push(t('statusLabelText', nodeStatus));
        if (nodePath) {
            results.push(t('pathLabelText', nodePath));
        }
        results.push('');

        // 2. 数据库路径检测 (多端协同检测)
        results.push(t('dbSection'));
        const { getAntigravityDbCandidates } = require('./constants');
        const dbPathOverride = config.get<string>('databasePathOverride', '');
        const targetClient = config.get<string>('targetClient', 'all');
        const candidates = getAntigravityDbCandidates(targetClient as any, dbPathOverride);
        for (const c of candidates) {
            results.push(`[${c.name}]`);
            results.push(t('pathLabelText', c.path));
            results.push(t('statusLabelText', c.exists ? t('statusFoundLong') : t('statusNotFoundLong')));
        }
        if (dbPathOverride) {
            results.push(t('configOverrideLabel', dbPathOverride));
        }
        results.push('');

        // 3. Antigravity 可执行文件检测
        results.push(t('exeSection'));
        const exePathConfig = config.get<{ win32?: string; darwin?: string; linux?: string }>('antigravityExecutablePath', {});
        let exePath = '';
        let exeStatus = t('statusNotFound');

        if (platform === 'win32') {
            const override = exePathConfig.win32 && exePathConfig.win32.trim();
            if (override) {
                exePath = override;
            } else {
                const defaultDir = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity');
                const newExe = path.join(defaultDir, 'Antigravity IDE.exe');
                const oldExe = path.join(defaultDir, 'Antigravity.exe');
                if (fs.existsSync(newExe)) {
                    exePath = newExe;
                } else {
                    exePath = oldExe;
                }
            }
            if (fs.existsSync(exePath)) {
                exeStatus = t('statusFound');
            }
        } else if (platform === 'darwin') {
            const override = exePathConfig.darwin && exePathConfig.darwin.trim();
            if (override) {
                exePath = override;
            } else {
                const newApp = '/Applications/Antigravity IDE.app';
                const oldApp = '/Applications/Antigravity.app';
                exePath = fs.existsSync(newApp) ? newApp : oldApp;
            }
            if (fs.existsSync(exePath)) {
                exeStatus = t('statusFound');
            }
        } else {
            // Linux
            const possiblePaths = exePathConfig.linux && exePathConfig.linux.trim()
                ? [exePathConfig.linux.trim()]
                : [
                    '/usr/bin/antigravity-ide',
                    '/opt/antigravity-ide/antigravity-ide',
                    path.join(process.env.HOME || '', '.local/bin/antigravity-ide'),
                    '/usr/bin/antigravity',
                    '/opt/antigravity/antigravity',
                    path.join(process.env.HOME || '', '.local/bin/antigravity')
                  ];
            for (const p of possiblePaths) {
                if (fs.existsSync(p)) {
                    exePath = p;
                    exeStatus = t('statusFound');
                    break;
                }
            }
        }

        results.push(t('statusLabelText', exeStatus));
        if (exePath) {
            results.push(t('pathLabelText', exePath));
        }
        if (Object.keys(exePathConfig).length > 0) {
            results.push(t('configOverrideLabel', JSON.stringify(exePathConfig)));
        }
        results.push('');

        // 4. 平台信息
        results.push(t('platformSection'));
        results.push(t('osLabelText', platform));
        results.push(t('archLabelText', os.arch()));
        results.push('');

        // 5. 配置信息
        results.push(t('configSection'));
        const switchMode = config.get<string>('switchMode', 'advanced');
        const autoRefreshInterval = config.get<number>('autoRefreshInterval', 5);
        results.push(t('switchModeLabelText', switchMode));
        results.push(t('refreshIntervalLabelText', autoRefreshInterval));
        results.push('');

        // 6. 插件数据目录检测
        results.push('## 📂 Plugin Data Directory');
        const { DATA_DIR, ACCOUNTS_DIR, ACCOUNTS_INDEX_FILE } = require('./constants');
        results.push(`- DATA_DIR: ${DATA_DIR}`);
        results.push(`  Status: ${fs.existsSync(DATA_DIR) ? '✅ Exists' : '❌ Not Found'}`);
        results.push(`- ACCOUNTS_DIR: ${ACCOUNTS_DIR}`);
        results.push(`  Status: ${fs.existsSync(ACCOUNTS_DIR) ? '✅ Exists' : '❌ Not Found'}`);
        results.push(`- Index File: ${ACCOUNTS_INDEX_FILE}`);
        results.push(`  Status: ${fs.existsSync(ACCOUNTS_INDEX_FILE) ? '✅ Exists' : '❌ Not Found'}`);
        try {
            const idx = AccountManager.loadIndex();
            results.push(`  Accounts Count: ${idx.accounts.length}`);
            results.push(`  Current Account: ${idx.current_account_id || '(none)'}`);
        } catch (e: any) {
            results.push(`  Index Load Error: ${e.message}`);
        }
        results.push('');

        // 7. IDE 数据库 Key 检测（诊断关键）
        results.push('## 🔑 IDE Database Keys');
        try {
            const activeDbCandidate = candidates.find((c: any) => c.exists);
            if (activeDbCandidate) {
                const { DBManager } = require('./dbManager');
                const initSqlJs = require('sql.js');
                const SQL = await initSqlJs();
                const buffer = fs.readFileSync(activeDbCandidate.path);
                const diagDb = new SQL.Database(buffer);
                try {
                    const keyStmt = diagDb.prepare(
                        "SELECT key FROM ItemTable WHERE key LIKE '%ntigravity%' OR key LIKE '%jetski%' OR key LIKE '%oauth%' OR key LIKE '%auth%' ORDER BY key"
                    );
                    const keys: string[] = [];
                    while (keyStmt.step()) {
                        const row = keyStmt.getAsObject();
                        keys.push(String(row.key));
                    }
                    keyStmt.free();
                    if (keys.length > 0) {
                        results.push(`Found ${keys.length} relevant keys in [${activeDbCandidate.name}]:`);
                        keys.forEach(k => results.push(`  - ${k}`));
                    } else {
                        results.push(`⚠️ No relevant keys found in [${activeDbCandidate.name}] database`);
                        results.push('  (This may indicate the IDE has not been logged in yet, or the DB schema has changed)');
                    }

                    // 尝试读取 Auth Status
                    const authStatus = await DBManager.readAuthStatus(activeDbCandidate.path);
                    results.push(`\nAuth Status: state=${authStatus.state}, email=${authStatus.email || '(none)'}`);

                    // 尝试读取 Full Token
                    const tokenInfo = await DBManager.readFullTokenInfo(activeDbCandidate.path);
                    results.push(`Token Info: ${tokenInfo ? '✅ Found (access_token: ' + tokenInfo.access_token.substring(0, 10) + '...)' : '❌ Not Found'}`);
                } finally {
                    diagDb.close();
                }
            } else {
                results.push('⚠️ Database file not found, cannot check keys');
                const expected = candidates[0]?.path || '';
                results.push(`  Expected path: ${expected}`);
            }
        } catch (e: any) {
            results.push(`❌ DB Key detection error: ${e.message}`);
        }
        results.push('');

        // 显示结果
        const report = results.join('\n');
        const doc = await vscode.workspace.openTextDocument({
            content: report,
            language: 'markdown'
        });
        await vscode.window.showTextDocument(doc);

        // 提供复制按钮
        const action = await vscode.window.showInformationMessage(
            t('envReportGenerated'),
            t('copyReport')
        );
        if (action === t('copyReport')) {
            await vscode.env.clipboard.writeText(report);
            vscode.window.showInformationMessage(t('reportCopied'));
        }
    });

    let refreshTokenStatsCommand = vscode.commands.registerCommand('antigravity-cockpit.refreshTokenStats', async () => {
        try {
            await TokenStatsManager.scan();
            DashboardProvider.refreshTokenStats();
            vscode.window.showInformationMessage(t('tokenStatsRefreshBtn') + ' ✓');
        } catch (e: any) {
            vscode.window.showErrorMessage(`Token stats refresh failed: ${e.message || e}`);
        }
    });

    context.subscriptions.push(
        refreshCommand,
        addAccountCommand,
        switchAccountCommand,
        deleteAccountCommand,
        openDashboardCommand,
        refreshAccountCommand,
        refreshAllAccountsCommand,
        openSwitchLogsCommand,
        diagnoseEnvironmentCommand,
        refreshTokenStatsCommand
    );

    // --- 启动时自动同步 IDE 真实登录状态 ---
    setTimeout(async () => {
        try {
            console.log('正在检查 IDE 数据库中的真实登录状态...');

            // 启动阶段优先等待目标客户端 antigravityAuthStatus 稳定
            const activeDbPaths = getActiveDbPathsList();
            let startupSynced = false;

            for (let i = 0; i < 10; i++) {
                try {
                    const authStatus = await DBManager.readAuthStatus(activeDbPaths);
                    if (authStatus.state === 'authenticated' && authStatus.email) {
                        console.log(`启动同步检测到稳定登录态: ${authStatus.email}`);
                        const changed = await syncWithIdeAccount();
                        if (changed) {
                            updateStatusBar();
                        }
                        startupSynced = true;
                        break;
                    }

                    if (authStatus.state === 'logged_out') {
                        console.log('启动同步检测到 IDE 仍处于注销/过渡态，等待下一次重试...');
                    } else {
                        console.log('启动同步尚未读到稳定的登录态，继续等待...');
                    }
                } catch (readErr) {
                    console.warn(`第 ${i + 1} 次读取 IDE 登录态失败:`, readErr);
                }

                if (i < 9) {
                    await new Promise(r => setTimeout(r, 4000));
                }
            }

            if (!startupSynced) {
                console.log('启动同步未发现稳定登录态，跳过本轮自动同步。');
            }
        } catch (e) {
            console.error('自动同步状态失败:', e);
        }
    }, 8000); // 延迟 8 秒执行，等待 IDE 完全初始化
}

async function performOAuth(): Promise<any> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            const parsedUrl = url.parse(req.url || '', true);
            const pathname = parsedUrl.pathname;
            const queryObject = parsedUrl.query;

            // 忽略图标请求
            if (pathname === '/favicon.ico') {
                res.writeHead(404);
                res.end();
                return;
            }

            // 只处理授权回调路径
            if (pathname === '/oauth-callback') {
                if (queryObject.code) {
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`<h1>${t('oauthSuccessTitle')}</h1><p>${t('oauthSuccessMessage')}</p><script>setTimeout(function() { window.close(); }, 2000);</script>`);

                    try {
                        const response = await httpPost(TOKEN_URL, {
                            client_id: CLIENT_ID,
                            client_secret: CLIENT_SECRET,
                            code: (queryObject.code as string),
                            redirect_uri: `http://127.0.0.1:${(server.address() as any).port}/oauth-callback`,
                            grant_type: "authorization_code",
                        });
                        resolve(response.data);
                    } catch (e) {
                        reject(e);
                    } finally {
                        server.close();
                    }
                } else if (queryObject.error) {
                    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`<h1>${t('oauthFailedTitle')}</h1><p>${queryObject.error}</p>`);
                    server.close();
                    reject(new Error(t('oauthFailedServiceError', queryObject.error)));
                }
            }
        });

        // 处理 HTTP 服务器绑定失败（如端口被占用、防火墙阻止等）
        server.on('error', (err: Error) => {
            console.error('[Cockpit] OAuth HTTP server error:', err);
            reject(new Error(`OAuth server failed to start: ${err.message}`));
        });

        server.listen(0, '127.0.0.1', async () => {
            const port = (server.address() as any).port;
            const redirectUri = `http://127.0.0.1:${port}/oauth-callback`;
            const params = new URLSearchParams({
                client_id: CLIENT_ID,
                redirect_uri: redirectUri,
                response_type: 'code',
                scope: OAUTH_SCOPES.join(' '),
                access_type: 'offline',
                prompt: 'consent',
                include_granted_scopes: 'true'
            });
            const authUrl = `${AUTH_URL}?${params.toString()}`;

            const result = await vscode.window.showInformationMessage(
                t('oauthProcessMessage'),
                { modal: true },
                t('oauthOpenBrowser'),
                t('oauthCopyLink')
            );

            if (result === t('oauthCopyLink')) {
                await vscode.env.clipboard.writeText(authUrl);
                vscode.window.showInformationMessage(t('oauthClipboardSuccess'));
            } else if (result === t('oauthOpenBrowser')) {
                vscode.env.openExternal(vscode.Uri.parse(authUrl));
            } else {
                // 用户取消，关闭服务器
                server.close();
                reject(new Error(t('oauthUserCancelled')));
                return;
            }
        });

        setTimeout(() => {
            if (server.listening) {
                server.close();
                reject(new Error(t('oauthTimeout')));
            }
        }, 300000);
    });
}

async function getUserInfo(accessToken: string): Promise<any> {
    const response = await httpGet(USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    return response.data;
}

export function deactivate() { }
