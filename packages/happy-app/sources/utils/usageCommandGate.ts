import type { AccountUsageMode, UsageProvider } from 'happy-wire';
import type { Metadata, Session, SessionCapabilities } from '@/sync/storageTypes';

const USAGE_COMMAND_PATTERN = /^\/usage(?:\s|$)/i;

export interface SessionUsageSupport {
    supported: boolean;
    mode: AccountUsageMode;
    provider: UsageProvider | null;
}

/**
 * Returns true when user input invokes `/usage` (with or without trailing arguments).
 */
export function isUsageSlashCommandInput(text: string): boolean {
    return USAGE_COMMAND_PATTERN.test(text.trim());
}

/**
 * Resolves the canonical `UsageProvider` for a session from its metadata.
 */
export function resolveSessionUsageProvider(metadata: Metadata | null | undefined): UsageProvider | null {
    if (!metadata) return null;
    const flavor = metadata.flavor?.trim().toLowerCase();
    if (flavor === 'codex' || metadata.codexSessionId) return 'codex';
    if (flavor === 'antigravity' || metadata.antigravitySessionId) return 'antigravity';
    if (flavor === 'deepseek' || metadata.deepseekSessionId) return 'deepseek';
    if (flavor === 'qoder' || flavor === 'qodercn' || metadata.qoderSessionId) return 'qoder';
    if (flavor === 'gemini') return 'gemini';
    if (flavor === 'claude' || metadata.claudeSessionId) return 'claude';
    return null;
}

/**
 * Determines whether a session supports native `/usage` quota queries.
 *
 * Precedence:
 * 1. Explicit CLI capability (`capabilities.supportsAccountUsage`) always wins — this distinguishes
 *    DeepSeek API Key mode (`true`) from DeepSeek DSH account login mode (`false`), and reflects
 *    exact CLI support for Qoder / Qoder CN / Gemini (`false`).
 * 2. Fallback before capabilities arrive: Codex, Antigravity, and Claude are natively supported;
 *    DeepSeek defaults to unsupported until the CLI confirms API Key mode; Qoder and Gemini are unsupported.
 */
export function resolveSessionAccountUsageSupport(
    metadata: Metadata | null | undefined,
    capabilities?: SessionCapabilities | null,
): SessionUsageSupport {
    const provider = resolveSessionUsageProvider(metadata);

    if (typeof capabilities?.supportsAccountUsage === 'boolean') {
        return {
            supported: capabilities.supportsAccountUsage,
            mode: capabilities.accountUsageMode ?? (capabilities.supportsAccountUsage ? 'live-pull' : 'unsupported'),
            provider,
        };
    }

    if (provider === 'codex' || provider === 'antigravity' || provider === 'claude') {
        return {
            supported: true,
            mode: 'live-pull',
            provider,
        };
    }

    return {
        supported: false,
        mode: 'unsupported',
        provider,
    };
}

/**
 * Whether `/usage` should appear in slash-command autocomplete for this session.
 */
export function shouldShowUsageCommand(
    metadata: Metadata | null | undefined,
    capabilities?: SessionCapabilities | null,
): boolean {
    return resolveSessionAccountUsageSupport(metadata, capabilities).supported;
}

export interface ActiveUsageSessionCandidate {
    sessionId: string;
    provider: UsageProvider;
    label: string | null;
    updatedAt: number;
}

/**
 * Picks at most one online session per provider that supports native account quota queries,
 * preferring the most recently active session for each provider.
 */
export function selectActiveQuotaSessions(
    sessions: Record<string, Session>,
    capabilitiesBySession: Record<string, { capabilities: SessionCapabilities; version: number; updatedAt?: number }>,
): ActiveUsageSessionCandidate[] {
    const bestByProvider = new Map<UsageProvider, ActiveUsageSessionCandidate>();

    for (const session of Object.values(sessions)) {
        if (session.presence !== 'online') continue;
        const caps = capabilitiesBySession[session.id]?.capabilities;
        const support = resolveSessionAccountUsageSupport(session.metadata, caps);
        if (!support.supported || !support.provider) continue;

        const score = Math.max(session.activeAt || 0, session.updatedAt || 0);
        const existing = bestByProvider.get(support.provider);
        if (!existing || score > existing.updatedAt) {
            bestByProvider.set(support.provider, {
                sessionId: session.id,
                provider: support.provider,
                label: session.metadata?.host ?? null,
                updatedAt: score,
            });
        }
    }

    const providerOrder: UsageProvider[] = ['claude', 'codex', 'antigravity', 'deepseek', 'gemini', 'qoder'];
    return Array.from(bestByProvider.values()).sort(
        (a, b) => providerOrder.indexOf(a.provider) - providerOrder.indexOf(b.provider),
    );
}
