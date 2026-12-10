import { MMKV } from 'react-native-mmkv';
import { Settings, settingsDefaults, settingsParse, SettingsSchema } from './settings';
import { LocalSettings, localSettingsDefaults, localSettingsParse } from './localSettings';
import { Profile, profileDefaults, profileParse } from './profile';
import type { PermissionMode } from '@/components/PermissionModeSelector';
import type { Session, SessionDraft } from './storageTypes';
import { parseAskUserQuestionDrafts, pruneAskUserQuestionDrafts, type AskUserQuestionDraftMap } from './askUserQuestionDraft';
import { DooTaskProfile, DooTaskProfileSchema } from './dootask/types';
import type { DooTaskUser } from './dootask/types';
import type { PersistedCacheStorage } from '@/utils/persistedLruCache';
import { AgentModelListSchema, type AgentModel } from 'happy-wire';
import { onMmkvKeyEvicted, registerDefaultMmkv, safeMmkvDelete, safeMmkvSet } from './safeMmkv';
import {
    clearWebCacheStore,
    deleteWebCacheItem,
    getWebCacheItem,
    isWebCacheStoreAvailable,
    readWebCacheWithLegacyMigration,
    setWebCacheItem,
} from './webCacheStore';

const mmkv = new MMKV();
registerDefaultMmkv(mmkv);
const NEW_SESSION_DRAFT_KEY = 'new-session-draft-v1';
const ASK_USER_QUESTION_DRAFTS_KEY = 'ask-user-question-drafts-v1';
// An answered or abandoned question leaves its draft behind with nothing to clear it (the row
// that would have is gone), so entries are aged out on load instead of accumulating forever.
const ASK_USER_QUESTION_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSIONS_CACHE_VERSION = 2;
const TEMP_TEXT_PREFIX = 'temp_text_';
const TEMP_TEXT_MAX_AGE_MS = 10 * 60 * 1000;
const TEMP_TEXT_MAX_ENTRIES = 3;
const savedSessionsCacheContent = new Map<string, string>();
const sessionsCacheWriteGenerations = new Map<string, number>();
let persistenceGeneration = 0;
const LEGACY_GITHUB_DATA_CACHE_KEY = 'github-data-cache-v1';

onMmkvKeyEvicted((evictedKey) => {
    savedSessionsCacheContent.delete(evictedKey);
});

function bumpSessionsCacheGeneration(key: string): number {
    const next = (sessionsCacheWriteGenerations.get(key) ?? 0) + 1;
    sessionsCacheWriteGenerations.set(key, next);
    return next;
}

function readLegacyMmkv(key: string): string | undefined {
    try {
        return mmkv.getString(key);
    } catch {
        return undefined;
    }
}

function writeCacheValue(key: string, serialized: string): void {
    if (isWebCacheStoreAvailable()) {
        if (readLegacyMmkv(key) !== undefined) {
            safeMmkvDelete(mmkv, key);
        }
        void setWebCacheItem(key, serialized);
        return;
    }
    safeMmkvSet(mmkv, key, serialized, { evictSessionsCache: false });
}

function deleteCacheValue(key: string): void {
    safeMmkvDelete(mmkv, key);
    if (isWebCacheStoreAvailable()) {
        void deleteWebCacheItem(key);
    }
}

async function readCacheValueAsync(key: string): Promise<string | undefined> {
    if (isWebCacheStoreAvailable()) {
        return readWebCacheWithLegacyMigration(
            key,
            () => readLegacyMmkv(key),
            () => safeMmkvDelete(mmkv, key),
        );
    }
    return readLegacyMmkv(key);
}

/**
 * Storage adapter for `createPersistedLruCache`.
 * Uses IndexedDB on Web / macOS desktop (migrating & removing any legacy
 * localStorage entry on first load) and MMKV on native.
 */
export function mmkvCacheStorage(key: string): PersistedCacheStorage {
    if (isWebCacheStoreAvailable()) {
        return {
            load: () => undefined,
            loadAsync: () => readWebCacheWithLegacyMigration(
                key,
                () => readLegacyMmkv(key),
                () => safeMmkvDelete(mmkv, key),
            ),
            save: (raw) => writeCacheValue(key, raw),
            remove: () => deleteCacheValue(key),
        };
    }
    return {
        load: () => readLegacyMmkv(key),
        save: (raw) => { safeMmkvSet(mmkv, key, raw, { evictSessionsCache: false }); },
        remove: () => safeMmkvDelete(mmkv, key),
    };
}

export function githubDataCacheStorage(): PersistedCacheStorage {
    // v1 stored bare item arrays; paginated entries now also carry totalCount.
    deleteCacheValue(LEGACY_GITHUB_DATA_CACHE_KEY);
    return mmkvCacheStorage('github-data-cache-v2');
}

export function dootaskTasksCacheStorage(): PersistedCacheStorage {
    return mmkvCacheStorage('dootask-tasks-cache-v1');
}

export function mermaidSizeCacheStorage(): PersistedCacheStorage {
    return mmkvCacheStorage('mermaid-size-cache-v1');
}

export type NewSessionAgentType = 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
export type NewSessionSessionType = 'simple' | 'worktree';

export interface NewSessionDraft {
    input: string;
    selectedMachineId: string | null;
    selectedPath: string | null;
    agentType: NewSessionAgentType;
    permissionMode: PermissionMode;
    sessionType: NewSessionSessionType;
    images?: Array<{ uri: string; width: number; height: number; mimeType: string }>;
    updatedAt: number;
}

export function loadSettings(): { settings: Settings, version: number | null } {
    const settings = mmkv.getString('settings');
    if (settings) {
        try {
            const parsed = JSON.parse(settings);
            return { settings: settingsParse(parsed.settings), version: parsed.version };
        } catch (e) {
            console.error('Failed to parse settings', e);
            return { settings: { ...settingsDefaults }, version: null };
        }
    }
    return { settings: { ...settingsDefaults }, version: null };
}

export function saveSettings(settings: Settings, version: number) {
    safeMmkvSet(mmkv, 'settings', JSON.stringify({ settings, version }));
}

export function loadPendingSettings(): Partial<Settings> {
    const pending = mmkv.getString('pending-settings');
    if (pending) {
        try {
            const parsed = JSON.parse(pending);
            return SettingsSchema.partial().parse(parsed);
        } catch (e) {
            console.error('Failed to parse pending settings', e);
            return {};
        }
    }
    return {};
}

export function savePendingSettings(settings: Partial<Settings>) {
    safeMmkvSet(mmkv, 'pending-settings', JSON.stringify(settings));
}

export function loadLocalSettings(): LocalSettings {
    const localSettings = mmkv.getString('local-settings');
    if (localSettings) {
        try {
            const parsed = JSON.parse(localSettings);
            return localSettingsParse(parsed);
        } catch (e) {
            console.error('Failed to parse local settings', e);
            return { ...localSettingsDefaults };
        }
    }
    return { ...localSettingsDefaults };
}

export function saveLocalSettings(settings: LocalSettings) {
    safeMmkvSet(mmkv, 'local-settings', JSON.stringify(settings));
}

export function loadThemePreference(): 'light' | 'dark' | 'adaptive' {
    const localSettings = mmkv.getString('local-settings');
    if (localSettings) {
        try {
            const parsed = JSON.parse(localSettings);
            const settings = localSettingsParse(parsed);
            return settings.themePreference;
        } catch (e) {
            console.error('Failed to parse local settings for theme preference', e);
            return localSettingsDefaults.themePreference;
        }
    }
    return localSettingsDefaults.themePreference;
}

export function loadSessionDrafts(): Record<string, SessionDraft> {
    const drafts = mmkv.getString('session-drafts');
    if (drafts) {
        try {
            const raw = JSON.parse(drafts);
            const result: Record<string, SessionDraft> = {};
            for (const [key, value] of Object.entries(raw)) {
                if (typeof value === 'string') {
                    result[key] = { text: value, images: [] };
                } else if (value && typeof value === 'object' && 'text' in (value as any)) {
                    result[key] = value as SessionDraft;
                }
            }
            return result;
        } catch (e) {
            console.error('Failed to parse session drafts', e);
            return {};
        }
    }
    return {};
}

export function saveSessionDrafts(drafts: Record<string, SessionDraft>) {
    safeMmkvSet(mmkv, 'session-drafts', JSON.stringify(drafts));
}

// History of sent inputs (newest first) for ArrowUp/ArrowDown recall in the composer.
// Shared by every session and the new-session page, like shell history.
const INPUT_HISTORY_KEY = 'input-history-v1';

export function loadInputHistory(): string[] {
    try {
        const raw = mmkv.getString(INPUT_HISTORY_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch (e) {
        console.error('Failed to parse input history', e);
        return [];
    }
}

export function saveInputHistory(history: string[]) {
    safeMmkvSet(mmkv, INPUT_HISTORY_KEY, JSON.stringify(history));
}

// Slash commands and `$` skills sent per agent (newest first), so autocomplete can offer them first.
const RECENT_SUGGESTIONS_KEY = 'recent-suggestions-v1';

export function loadRecentSuggestions(): Record<string, string[]> {
    try {
        const raw = mmkv.getString(RECENT_SUGGESTIONS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        console.error('Failed to parse recent suggestions', e);
        return {};
    }
}

export function saveRecentSuggestions(recent: Record<string, string[]>) {
    safeMmkvSet(mmkv, RECENT_SUGGESTIONS_KEY, JSON.stringify(recent));
}

export function loadAskUserQuestionDrafts(now: number = Date.now()): AskUserQuestionDraftMap {
    try {
        const raw = mmkv.getString(ASK_USER_QUESTION_DRAFTS_KEY);
        if (!raw) return {};
        return pruneAskUserQuestionDrafts(
            parseAskUserQuestionDrafts(JSON.parse(raw)),
            now,
            ASK_USER_QUESTION_DRAFT_MAX_AGE_MS
        );
    } catch (e) {
        console.error('Failed to parse AskUserQuestion drafts', e);
        return {};
    }
}

export function saveAskUserQuestionDrafts(drafts: AskUserQuestionDraftMap) {
    safeMmkvSet(mmkv, ASK_USER_QUESTION_DRAFTS_KEY, JSON.stringify(drafts));
}

// A draft with no text (after trim) and no images is meaningless — treat it as
// "no draft" so an empty input never persists an entry. Single source of truth
// for the normalize-to-null rule, shared between the store action and tests.
export function normalizeDraft(draft: SessionDraft | null | undefined): SessionDraft | null {
    if (draft && (draft.text.trim() || draft.images.length > 0)) {
        return draft;
    }
    return null;
}

export function loadNewSessionDraft(): NewSessionDraft | null {
    const raw = mmkv.getString(NEW_SESSION_DRAFT_KEY);
    if (!raw) {
        return null;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }

        const input = typeof parsed.input === 'string' ? parsed.input : '';
        const selectedMachineId = typeof parsed.selectedMachineId === 'string' ? parsed.selectedMachineId : null;
        const selectedPath = typeof parsed.selectedPath === 'string' ? parsed.selectedPath : null;
        const agentType: NewSessionAgentType = parsed.agentType === 'codex' || parsed.agentType === 'gemini' || parsed.agentType === 'qoder' || parsed.agentType === 'antigravity' || parsed.agentType === 'deepseek'
            ? parsed.agentType
            : 'claude';
        const permissionMode: PermissionMode = typeof parsed.permissionMode === 'string'
            ? (parsed.permissionMode as PermissionMode)
            : 'default';
        const sessionType: NewSessionSessionType = parsed.sessionType === 'worktree' ? 'worktree' : 'simple';
        const images = Array.isArray(parsed.images) ? parsed.images.filter(
            (img: any) => img && typeof img.uri === 'string' && typeof img.width === 'number'
                && typeof img.height === 'number' && typeof img.mimeType === 'string'
        ) : [];
        const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now();

        return {
            input,
            selectedMachineId,
            selectedPath,
            agentType,
            permissionMode,
            sessionType,
            images,
            updatedAt,
        };
    } catch (e) {
        console.error('Failed to parse new session draft', e);
        return null;
    }
}

export function saveNewSessionDraft(draft: NewSessionDraft) {
    safeMmkvSet(mmkv, NEW_SESSION_DRAFT_KEY, JSON.stringify(draft));
}

export function clearNewSessionDraft() {
    safeMmkvDelete(mmkv, NEW_SESSION_DRAFT_KEY);
}

export function loadProfile(): Profile {
    const profile = mmkv.getString('profile');
    if (profile) {
        try {
            const parsed = JSON.parse(profile);
            return profileParse(parsed);
        } catch (e) {
            console.error('Failed to parse profile', e);
            return { ...profileDefaults };
        }
    }
    return { ...profileDefaults };
}

export function saveProfile(profile: Profile) {
    safeMmkvSet(mmkv, 'profile', JSON.stringify(profile));
}

function parseTempTextTimestamp(key: string): number {
    const match = /^temp_text_temp_(\d+)_/.exec(key);
    return match ? Number(match[1]) : 0;
}

function pruneStaleTempTexts(now: number = Date.now()): void {
    if (typeof mmkv.getAllKeys !== 'function') return;
    let keys: string[];
    try {
        keys = mmkv.getAllKeys().filter((k) => k.startsWith(TEMP_TEXT_PREFIX));
    } catch {
        return;
    }
    if (keys.length === 0) return;

    const fresh: Array<{ key: string; ts: number }> = [];
    for (const key of keys) {
        const ts = parseTempTextTimestamp(key);
        if (!ts || now - ts > TEMP_TEXT_MAX_AGE_MS) {
            safeMmkvDelete(mmkv, key);
        } else {
            fresh.push({ key, ts });
        }
    }
    if (fresh.length >= TEMP_TEXT_MAX_ENTRIES) {
        fresh.sort((a, b) => b.ts - a.ts);
        for (const stale of fresh.slice(TEMP_TEXT_MAX_ENTRIES - 1)) {
            safeMmkvDelete(mmkv, stale.key);
        }
    }
}

// Simple temporary text storage for passing large strings between screens
export function storeTempText(content: string): string {
    const now = Date.now();
    pruneStaleTempTexts(now);
    const id = `temp_${now}_${Math.random().toString(36).substr(2, 9)}`;
    safeMmkvSet(mmkv, `${TEMP_TEXT_PREFIX}${id}`, content, { evictSessionsCache: false });
    return id;
}

export function retrieveTempText(id: string): string | null {
    const content = mmkv.getString(`${TEMP_TEXT_PREFIX}${id}`);
    if (content) {
        // Auto-delete after retrieval
        safeMmkvDelete(mmkv, `${TEMP_TEXT_PREFIX}${id}`);
        return content;
    }
    return null;
}

const SESSION_LAST_VIEWED_KEY = 'session-last-viewed-at';
const SCHEDULED_TASK_LAST_VIEWED_KEY = 'scheduled-task-last-viewed-at';
const BROWSER_LAST_PATHS_KEY = 'browser-last-paths-v1';

export function loadSessionLastViewedAt(): Map<string, number> {
    const raw = mmkv.getString(SESSION_LAST_VIEWED_KEY);
    if (raw) {
        try {
            const obj = JSON.parse(raw);
            return new Map(Object.entries(obj));
        } catch (e) {
            return new Map();
        }
    }
    return new Map();
}

export function saveSessionLastViewedAt(map: Map<string, number>) {
    safeMmkvSet(mmkv, SESSION_LAST_VIEWED_KEY, JSON.stringify(Object.fromEntries(map)));
}

export function loadScheduledTaskLastViewedAt(): Record<string, number> {
    const raw = mmkv.getString(SCHEDULED_TASK_LAST_VIEWED_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return {};
        const result: Record<string, number> = {};
        for (const [key, val] of Object.entries(parsed)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
                result[key] = val;
            }
        }
        return result;
    } catch {
        return {};
    }
}

export function saveScheduledTaskLastViewedAt(map: Record<string, number>) {
    safeMmkvSet(mmkv, SCHEDULED_TASK_LAST_VIEWED_KEY, JSON.stringify(map));
}

const AGENT_MODELS_KEY = 'agent-models-by-machine';

/** Each machine's last model list per agent (keyed `machineId:agent`), so pickers have the real models right after a reload. */
export function loadAgentModelsByMachine(): Record<string, AgentModel[]> {
    const raw = mmkv.getString(AGENT_MODELS_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return {};
        return Object.fromEntries(Object.entries(parsed).flatMap(([key, models]) => {
            const valid = AgentModelListSchema.safeParse(models);
            return valid.success ? [[key, valid.data]] : [];
        }));
    } catch {
        return {};
    }
}

export function saveAgentModels(key: string, models: AgentModel[]): void {
    safeMmkvSet(mmkv, AGENT_MODELS_KEY, JSON.stringify({ ...loadAgentModelsByMachine(), [key]: models }), { evictSessionsCache: false });
}

export function loadBrowserLastPaths(): Record<string, string> {
    const raw = mmkv.getString(BROWSER_LAST_PATHS_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return {};
        return parsed as Record<string, string>;
    } catch {
        return {};
    }
}

export function loadBrowserLastPath(rootPath: string): string | null {
    if (!rootPath) return null;
    const map = loadBrowserLastPaths();
    const value = map[rootPath];
    if (typeof value !== 'string' || value.length === 0) return null;
    return value;
}

export function saveBrowserLastPath(rootPath: string, path: string): void {
    if (!rootPath || !path) return;
    const map = loadBrowserLastPaths();
    map[rootPath] = path;
    safeMmkvSet(mmkv, BROWSER_LAST_PATHS_KEY, JSON.stringify(map));
}

export function loadDooTaskProfile(): DooTaskProfile | null {
    const raw = mmkv.getString('dootask-profile');
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return DooTaskProfileSchema.parse(parsed);
    } catch {
        return null;
    }
}

export function saveDooTaskProfile(profile: DooTaskProfile | null): void {
    if (profile) {
        safeMmkvSet(mmkv, 'dootask-profile', JSON.stringify(profile));
    } else {
        safeMmkvDelete(mmkv, 'dootask-profile');
    }
}

export type DooTaskUserCacheData = {
    cache: Record<number, string>;
    avatars: Record<number, string | null>;
    disabledAt: Record<number, string | null>;
    fetchedAt: number | null;
};

function parseDooTaskUserCache(raw: string | undefined): DooTaskUserCacheData {
    if (!raw) return { cache: {}, avatars: {}, disabledAt: {}, fetchedAt: null };
    try {
        const parsed = JSON.parse(raw);
        return {
            cache: parsed.cache || {},
            avatars: parsed.avatars || {},
            disabledAt: parsed.disabledAt || {},
            fetchedAt: parsed.fetchedAt ?? null,
        };
    } catch {
        return { cache: {}, avatars: {}, disabledAt: {}, fetchedAt: null };
    }
}

export function loadDooTaskUserCache(): DooTaskUserCacheData {
    if (isWebCacheStoreAvailable()) {
        return { cache: {}, avatars: {}, disabledAt: {}, fetchedAt: null };
    }
    return parseDooTaskUserCache(readLegacyMmkv('dootask-user-cache'));
}

export async function loadDooTaskUserCacheAsync(): Promise<DooTaskUserCacheData> {
    return parseDooTaskUserCache(await readCacheValueAsync('dootask-user-cache'));
}

export function saveDooTaskUserCache(cache: Record<number, string>, avatars: Record<number, string | null>, disabledAt: Record<number, string | null>, fetchedAt: number | null): void {
    writeCacheValue('dootask-user-cache', JSON.stringify({ cache, avatars, disabledAt, fetchedAt }));
}

export function clearDooTaskUserCache(): void {
    deleteCacheValue('dootask-user-cache');
}

export type DooTaskProjectsCacheData = { projects: Array<{ id: number; name: string }>; fetchedAt: number | null };

function parseDooTaskProjects(raw: string | undefined): DooTaskProjectsCacheData {
    if (!raw) return { projects: [], fetchedAt: null };
    try {
        const parsed = JSON.parse(raw);
        return { projects: parsed.projects || [], fetchedAt: parsed.fetchedAt ?? null };
    } catch {
        return { projects: [], fetchedAt: null };
    }
}

export function loadDooTaskProjects(): DooTaskProjectsCacheData {
    if (isWebCacheStoreAvailable()) {
        return { projects: [], fetchedAt: null };
    }
    return parseDooTaskProjects(readLegacyMmkv('dootask-projects'));
}

export async function loadDooTaskProjectsAsync(): Promise<DooTaskProjectsCacheData> {
    return parseDooTaskProjects(await readCacheValueAsync('dootask-projects'));
}

export function saveDooTaskProjects(projects: Array<{ id: number; name: string }>, fetchedAt: number | null): void {
    writeCacheValue('dootask-projects', JSON.stringify({ projects, fetchedAt }));
}

export function clearDooTaskProjects(): void {
    deleteCacheValue('dootask-projects');
}

export type DooTaskPrioritiesCacheData = {
    priorities: Array<{ priority: number; name: string; color: string; days: number; is_default?: number }>;
    fetchedAt: number | null;
};

function parseDooTaskPriorities(raw: string | undefined): DooTaskPrioritiesCacheData {
    if (!raw) return { priorities: [], fetchedAt: null };
    try {
        const parsed = JSON.parse(raw);
        return { priorities: parsed.priorities || [], fetchedAt: parsed.fetchedAt ?? null };
    } catch {
        return { priorities: [], fetchedAt: null };
    }
}

export function loadDooTaskPriorities(): DooTaskPrioritiesCacheData {
    if (isWebCacheStoreAvailable()) {
        return { priorities: [], fetchedAt: null };
    }
    return parseDooTaskPriorities(readLegacyMmkv('dootask-priorities'));
}

export async function loadDooTaskPrioritiesAsync(): Promise<DooTaskPrioritiesCacheData> {
    return parseDooTaskPriorities(await readCacheValueAsync('dootask-priorities'));
}

export function saveDooTaskPriorities(priorities: Array<{ priority: number; name: string; color: string; days: number; is_default?: number }>, fetchedAt: number | null): void {
    writeCacheValue('dootask-priorities', JSON.stringify({ priorities, fetchedAt }));
}

export function clearDooTaskPriorities(): void {
    deleteCacheValue('dootask-priorities');
}

export type DooTaskColumnsCacheData = {
    columns: Record<number, Array<{ id: number; name: string; sort: number }>>;
    fetchedAt: Record<number, number>;
};

function parseDooTaskColumns(raw: string | undefined): DooTaskColumnsCacheData {
    if (!raw) return { columns: {}, fetchedAt: {} };
    try {
        const parsed = JSON.parse(raw);
        return { columns: parsed.columns || {}, fetchedAt: parsed.fetchedAt || {} };
    } catch {
        return { columns: {}, fetchedAt: {} };
    }
}

export function loadDooTaskColumns(): DooTaskColumnsCacheData {
    if (isWebCacheStoreAvailable()) {
        return { columns: {}, fetchedAt: {} };
    }
    return parseDooTaskColumns(readLegacyMmkv('dootask-columns'));
}

export async function loadDooTaskColumnsAsync(): Promise<DooTaskColumnsCacheData> {
    return parseDooTaskColumns(await readCacheValueAsync('dootask-columns'));
}

export function saveDooTaskColumns(columns: Record<number, Array<{ id: number; name: string; sort: number }>>, fetchedAt: Record<number, number>): void {
    writeCacheValue('dootask-columns', JSON.stringify({ columns, fetchedAt }));
}

export function clearDooTaskColumns(): void {
    deleteCacheValue('dootask-columns');
}


const DOOTASK_INBOX_USERS_CACHE_KEY = 'dootask-inbox-users-cache-v1';

export type DooTaskInboxUserCacheItem = DooTaskUser & {
    dialogId?: number;
    lastAtMs?: number;
};

export async function loadDooTaskInboxUsersCache(key: string): Promise<DooTaskInboxUserCacheItem[] | null> {
    const raw = await readCacheValueAsync(DOOTASK_INBOX_USERS_CACHE_KEY);
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.key !== key || !Array.isArray(parsed.users)) return null;
        return parsed.users.filter((user: any) => user && typeof user.userid === 'number');
    } catch {
        return null;
    }
}

export function saveDooTaskInboxUsersCache(key: string, users: DooTaskInboxUserCacheItem[]): void {
    writeCacheValue(DOOTASK_INBOX_USERS_CACHE_KEY, JSON.stringify({ key, users, fetchedAt: Date.now() }));
}

const DOOTASK_LOGIN_CACHE_KEY = 'dootask-login-cache';

export interface DooTaskLoginCache {
    serverUrl: string;
    email: string;
}

export function loadDooTaskLoginCache(): DooTaskLoginCache {
    const raw = mmkv.getString(DOOTASK_LOGIN_CACHE_KEY);
    if (!raw) return { serverUrl: '', email: '' };
    try {
        const parsed = JSON.parse(raw);
        return {
            serverUrl: typeof parsed.serverUrl === 'string' ? parsed.serverUrl : '',
            email: typeof parsed.email === 'string' ? parsed.email : '',
        };
    } catch {
        return { serverUrl: '', email: '' };
    }
}

export function saveDooTaskLoginCache(cache: DooTaskLoginCache): void {
    safeMmkvSet(mmkv, DOOTASK_LOGIN_CACHE_KEY, JSON.stringify(cache));
}

export function loadRegisteredReposLocal(): { repos: Record<string, any[]>; versions: Record<string, number> } {
    const raw = mmkv.getString('registered-repos');
    if (!raw) return { repos: {}, versions: {} };
    try {
        const parsed = JSON.parse(raw);
        return { repos: parsed.repos || {}, versions: parsed.versions || {} };
    } catch {
        return { repos: {}, versions: {} };
    }
}

export function saveRegisteredReposLocal(repos: Record<string, any[]>, versions: Record<string, number>): void {
    safeMmkvSet(mmkv, 'registered-repos', JSON.stringify({ repos, versions }));
}

export async function loadSharedByMeCache(userId: string): Promise<any[]> {
    const raw = await readCacheValueAsync(`shared-by-me-${userId}`);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function saveSharedByMeCache(userId: string, data: any[]): void {
    writeCacheValue(`shared-by-me-${userId}`, JSON.stringify(data));
}

export type SessionsCachePayload = {
    version: 2;
    savedAt: number;
    lastSessionsCursorMs: number;
    sessions: Record<string, Session>;
    sharedSessions: Record<string, Session>;
    sessionDataKeys: Record<string, string | null>;
};

function sessionsCacheKey(accountKey: string): string {
    return `sessions-cache-v${SESSIONS_CACHE_VERSION}:${accountKey}`;
}

function serializeSessionsCacheContent(data: Omit<SessionsCachePayload, 'version' | 'savedAt' | 'lastSessionsCursorMs'>): string {
    return JSON.stringify(data);
}

function stripVolatileSessionFields(session: Session): Session {
    // An online session's activeAt is a heartbeat timestamp. Persisting every heartbeat rewrites
    // the entire session cache in WebKit LocalStorage without improving cold-start correctness.
    const persistedActiveAt = session.active ? 0 : session.activeAt;
    return {
        ...session,
        activeAt: persistedActiveAt,
        thinking: false,
        thinkingAt: 0,
        messageSyncing: false,
        presence: session.active ? 'online' : persistedActiveAt,
        upgrading: false,
    };
}

function parseSessionsCachePayload(raw: string): SessionsCachePayload | null {
    const parsed = JSON.parse(raw);
    if (
        parsed?.version !== SESSIONS_CACHE_VERSION ||
        typeof parsed.savedAt !== 'number' ||
        typeof parsed.lastSessionsCursorMs !== 'number' ||
        typeof parsed.sessions !== 'object' ||
        parsed.sessions === null ||
        typeof parsed.sharedSessions !== 'object' ||
        parsed.sharedSessions === null ||
        typeof parsed.sessionDataKeys !== 'object' ||
        parsed.sessionDataKeys === null
    ) {
        return null;
    }
    return parsed as SessionsCachePayload;
}

export async function loadSessionsCache(accountKey: string): Promise<SessionsCachePayload | null> {
    const key = sessionsCacheKey(accountKey);
    const startPersistGen = persistenceGeneration;
    const startWriteGen = sessionsCacheWriteGenerations.get(key) ?? 0;
    savedSessionsCacheContent.delete(key);

    let raw: string | undefined;
    let cameFromLegacyMmkv = false;
    if (isWebCacheStoreAvailable()) {
        const idbValue = await getWebCacheItem(key);
        const legacyValue = readLegacyMmkv(key);
        if (idbValue !== undefined) {
            raw = idbValue;
            if (legacyValue !== undefined) {
                safeMmkvDelete(mmkv, key);
            }
        } else if (legacyValue !== undefined) {
            raw = legacyValue;
            cameFromLegacyMmkv = true;
        }
    } else {
        raw = readLegacyMmkv(key);
    }

    if (!raw) return null;
    try {
        const payload = parseSessionsCachePayload(raw);
        if (!payload) {
            if (cameFromLegacyMmkv) {
                safeMmkvDelete(mmkv, key);
            }
            return null;
        }

        if (cameFromLegacyMmkv) {
            // Migrate legacy localStorage sessions cache into IndexedDB unless a newer write/clear already happened.
            const stillCurrent = persistenceGeneration === startPersistGen
                && (sessionsCacheWriteGenerations.get(key) ?? 0) === startWriteGen;
            if (stillCurrent) {
                const migrated = await setWebCacheItem(key, raw);
                if (migrated) {
                    safeMmkvDelete(mmkv, key);
                }
            } else {
                safeMmkvDelete(mmkv, key);
            }
        }

        if (
            persistenceGeneration === startPersistGen
            && (sessionsCacheWriteGenerations.get(key) ?? 0) === startWriteGen
        ) {
            savedSessionsCacheContent.set(key, serializeSessionsCacheContent({
                sessions: payload.sessions,
                sharedSessions: payload.sharedSessions,
                sessionDataKeys: payload.sessionDataKeys,
            }));
        }
        return payload;
    } catch (e) {
        console.error('Failed to parse sessions cache', e);
        deleteCacheValue(key);
        return null;
    }
}

export function saveSessionsCache(accountKey: string, data: {
    lastSessionsCursorMs: number;
    sessions: Record<string, Session>;
    sharedSessions: Record<string, Session>;
    sessionDataKeys: Record<string, string | null>;
}): void {
    const key = sessionsCacheKey(accountKey);
    const sessions = Object.fromEntries(
        Object.entries(data.sessions).map(([id, session]) => [id, stripVolatileSessionFields(session)])
    );
    const sharedSessions = Object.fromEntries(
        Object.entries(data.sharedSessions).map(([id, session]) => [id, stripVolatileSessionFields(session)])
    );
    const content = {
        lastSessionsCursorMs: data.lastSessionsCursorMs,
        sessions,
        sharedSessions,
        sessionDataKeys: data.sessionDataKeys,
    };
    const serializedContent = serializeSessionsCacheContent({ sessions, sharedSessions, sessionDataKeys: data.sessionDataKeys });
    if (savedSessionsCacheContent.get(key) === serializedContent) {
        return;
    }

    const serializedPayload = JSON.stringify({
        version: SESSIONS_CACHE_VERSION,
        savedAt: Date.now(),
        ...content,
    } satisfies SessionsCachePayload);

    bumpSessionsCacheGeneration(key);

    if (isWebCacheStoreAvailable()) {
        if (readLegacyMmkv(key) !== undefined) {
            safeMmkvDelete(mmkv, key);
        }
        savedSessionsCacheContent.set(key, serializedContent);
        void setWebCacheItem(key, serializedPayload).then((ok) => {
            if (!ok && savedSessionsCacheContent.get(key) === serializedContent) {
                savedSessionsCacheContent.delete(key);
            }
        });
        return;
    }

    const persisted = safeMmkvSet(mmkv, key, serializedPayload, { evictSessionsCache: false });
    if (persisted) {
        savedSessionsCacheContent.set(key, serializedContent);
    } else {
        // Avoid keeping an older cache whose cursor lags behind server state
        savedSessionsCacheContent.delete(key);
        safeMmkvDelete(mmkv, key);
    }
}

export function clearSessionsCache(accountKey: string): void {
    const key = sessionsCacheKey(accountKey);
    bumpSessionsCacheGeneration(key);
    savedSessionsCacheContent.delete(key);
    deleteCacheValue(key);
}

const BOTS_CACHE_VERSION = 1;

export interface BotsCachePayload {
    bots: any[];
    watchesByBotId: Record<string, any[]>;
}

function botsCacheKey(accountKey: string): string {
    return `bots-cache-v${BOTS_CACHE_VERSION}:${accountKey}`;
}

export async function loadBotsCache(accountKey: string): Promise<BotsCachePayload | null> {
    if (!accountKey) return null;
    const raw = await readCacheValueAsync(botsCacheKey(accountKey));
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (
            parsed
            && parsed.version === BOTS_CACHE_VERSION
            && Array.isArray(parsed.bots)
            && parsed.watchesByBotId
            && typeof parsed.watchesByBotId === 'object'
        ) {
            return {
                bots: parsed.bots,
                watchesByBotId: parsed.watchesByBotId,
            };
        }
    } catch {
        // Ignore corrupted cache
    }
    return null;
}

export function saveBotsCache(accountKey: string, payload: BotsCachePayload): void {
    if (!accountKey) return;
    try {
        writeCacheValue(botsCacheKey(accountKey), JSON.stringify({
            version: BOTS_CACHE_VERSION,
            bots: payload.bots,
            watchesByBotId: payload.watchesByBotId,
        }));
    } catch {
        // Ignore cache write errors
    }
}

export async function clearPersistence(): Promise<void> {
    persistenceGeneration += 1;
    savedSessionsCacheContent.clear();
    sessionsCacheWriteGenerations.clear();
    try {
        mmkv.clearAll();
    } catch (error) {
        console.warn('[persistence] Failed to clear MMKV:', error);
    }
    await clearWebCacheStore();
}
