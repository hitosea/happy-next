import { randomUUID } from 'expo-crypto';
import type { ScheduleSpec } from 'happy-wire';

export interface TempDataEntry {
    data: any;
    timestamp: number;
}

export interface ExternalContext {
    source: string;
    sourceUrl?: string;
    resourceType: string;
    resourceId: string;
    title?: string;
    deepLink?: string;
    extra?: Record<string, unknown>;
}

export interface NewSessionData {
    prompt?: string;
    /** Implicit context prepended to the first prompt on submit (bound to the external context card, not pre-filled into the input box). */
    contextPrompt?: string;
    machineId?: string;
    path?: string;
    agentType?: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
    sessionType?: 'simple' | 'worktree';
    /** @deprecated Use externalContext instead */
    taskId?: string;
    /** @deprecated Use externalContext instead */
    taskTitle?: string;
    externalContext?: ExternalContext;
    githubRepo?: string;
    mcpServers?: Array<{
        name: string;
        url: string;
        headers?: Record<string, string>;
    }>;
    sessionTitle?: string;
    sessionIcon?: string;
    environmentVariables?: Record<string, string>;
    initialScheduleSpec?: ScheduleSpec;
}

// In-memory store for temporary data
const tempDataMap = new Map<string, TempDataEntry>();

// Cleanup entries older than 5 minutes
const CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes
const MAX_AGE = 10 * 60 * 1000; // 10 minutes

// Auto-cleanup old entries
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of tempDataMap.entries()) {
        if (now - entry.timestamp > MAX_AGE) {
            tempDataMap.delete(key);
        }
    }
}, CLEANUP_INTERVAL);

/**
 * Store temporary data and return a UUID key
 */
export function storeTempData(data: any): string {
    const key = randomUUID();
    tempDataMap.set(key, {
        data,
        timestamp: Date.now()
    });
    return key;
}

/**
 * Retrieve and remove temporary data by key
 * Data is removed after retrieval to prevent reuse
 */
export function getTempData<T = any>(key: string): T | null {
    const entry = tempDataMap.get(key);
    if (entry) {
        tempDataMap.delete(key); // Remove after retrieval
        return entry.data as T;
    }
    return null;
}

/**
 * Peek at temporary data without removing it
 */
export function peekTempData<T = any>(key: string): T | null {
    const entry = tempDataMap.get(key);
    return entry ? entry.data as T : null;
}

/**
 * Clear all temporary data (useful for testing)
 */
export function clearTempData(): void {
    tempDataMap.clear();
}