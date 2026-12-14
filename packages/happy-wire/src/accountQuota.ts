import * as z from 'zod';
import { UsageProviderSchema } from './usage';

export const ACCOUNT_QUOTA_SOURCES = ['rpc', 'cli', 'live-event', 'api'] as const;
export const AccountQuotaSourceSchema = z.enum(ACCOUNT_QUOTA_SOURCES);
export type AccountQuotaSource = z.infer<typeof AccountQuotaSourceSchema>;

export const ACCOUNT_QUOTA_CAPABILITIES = ['live-pull', 'passive-stream', 'unsupported'] as const;
export const AccountQuotaCapabilitySchema = z.enum(ACCOUNT_QUOTA_CAPABILITIES);
export type AccountQuotaCapability = z.infer<typeof AccountQuotaCapabilitySchema>;

export const AccountUsageModeSchema = AccountQuotaCapabilitySchema;
export type AccountUsageMode = AccountQuotaCapability;

export const ACCOUNT_QUOTA_ERROR_KINDS = [
    'apiKeyAuth',
    'notLoggedIn',
    'cliTooOld',
    'rateLimited',
    'unsupported',
    'failed',
] as const;
export const AccountQuotaErrorKindSchema = z.enum(ACCOUNT_QUOTA_ERROR_KINDS);
export type AccountQuotaErrorKind = z.infer<typeof AccountQuotaErrorKindSchema>;

export const AccountQuotaWindowStatusSchema = z.enum(['allowed', 'allowed_warning', 'rejected']);
export type AccountQuotaWindowStatus = z.infer<typeof AccountQuotaWindowStatusSchema>;

const percentNumber = z.number().finite().min(0).max(100);
const nonNegativeFinite = z.number().finite().nonnegative();

/**
 * A single rate-limit or spend-control window reported natively by a provider.
 * `resetsAt` is standardized as a Unix timestamp in milliseconds.
 */
export const AccountQuotaWindowSchema = z.object({
    id: z.string().optional(),
    label: z.string(),
    group: z.string().optional(),
    usedPercent: percentNumber,
    remainingPercent: percentNumber,
    resetsAt: z.number().int().positive().nullable().optional(),
    windowDurationMins: z.number().int().positive().nullable().optional(),
    description: z.string().optional(),
    status: AccountQuotaWindowStatusSchema.optional(),
    limitText: z.string().optional(),
    usedText: z.string().optional(),
});
export type AccountQuotaWindow = z.infer<typeof AccountQuotaWindowSchema>;

/** Detail row for a provider reset voucher/credit (e.g., Codex rateLimitResetCredits). */
export const AccountQuotaResetCreditSchema = z.object({
    id: z.string().optional(),
    resetType: z.string().optional(),
    status: z.string().optional(),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    grantedAt: z.number().int().positive().nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
});
export type AccountQuotaResetCredit = z.infer<typeof AccountQuotaResetCreditSchema>;

/** Prepaid balance, credits, or reset voucher summary reported natively by a provider. */
export const AccountQuotaBalanceSchema = z.object({
    currency: z.string(),
    total: z.number().finite().nullable().optional(),
    totalText: z.string().nullable().optional(),
    granted: z.number().finite().nullable().optional(),
    toppedUp: z.number().finite().nullable().optional(),
    unlimited: z.boolean().optional(),
    hasCredits: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
    resetCreditsAvailable: z.number().int().nonnegative().nullable().optional(),
    resetCredits: z.array(AccountQuotaResetCreditSchema).optional(),
});
export type AccountQuotaBalance = z.infer<typeof AccountQuotaBalanceSchema>;

/** Optional session-scoped usage context returned alongside account quota (e.g. Claude `get_usage.session`). */
export const AccountQuotaSessionContextSchema = z.object({
    totalCostUsd: nonNegativeFinite.nullable().optional(),
    inputTokens: nonNegativeFinite.nullable().optional(),
    outputTokens: nonNegativeFinite.nullable().optional(),
    totalTokens: nonNegativeFinite.nullable().optional(),
    durationMs: nonNegativeFinite.nullable().optional(),
    apiDurationMs: nonNegativeFinite.nullable().optional(),
    model: z.string().nullable().optional(),
});
export type AccountQuotaSessionContext = z.infer<typeof AccountQuotaSessionContextSchema>;

/**
 * Unified native account quota & usage snapshot shared across CLI, App, and RPC.
 */
export const AccountQuotaSnapshotSchema = z.object({
    provider: UsageProviderSchema,
    windows: z.array(AccountQuotaWindowSchema).default([]),
    balance: AccountQuotaBalanceSchema.nullable().optional(),
    planType: z.string().nullable().optional(),
    accountLabel: z.string().nullable().optional(),
    ordinaryUsageAllowed: z.boolean().nullable().optional(),
    rateLimitReachedType: z.string().nullable().optional(),
    spendControlReached: z.boolean().nullable().optional(),
    source: AccountQuotaSourceSchema,
    capability: AccountQuotaCapabilitySchema,
    updatedAt: z.number().int().nonnegative(),
    cached: z.boolean().optional(),
    sessionContext: AccountQuotaSessionContextSchema.nullable().optional(),
    errorKind: AccountQuotaErrorKindSchema.nullable().optional(),
    errorMessage: z.string().nullable().optional(),
});
export type AccountQuotaSnapshot = z.infer<typeof AccountQuotaSnapshotSchema>;

/**
 * Shared fields mixed into `SessionCapabilities` (CLI + App) to declare native account usage support.
 */
export const SessionAccountUsageCapabilitiesShape = {
    supportsAccountUsage: z.boolean().optional(),
    accountUsageMode: AccountUsageModeSchema.optional(),
} as const;

export const SessionAccountUsageCapabilitiesSchema = z.object(SessionAccountUsageCapabilitiesShape);
export type SessionAccountUsageCapabilities = z.infer<typeof SessionAccountUsageCapabilitiesSchema>;

/** Session RPC method name for pulling native account quota/usage. */
export const GET_SESSION_USAGE_RPC = 'getSessionUsage' as const;

export const GetSessionUsageRequestSchema = z.object({
    forceRefresh: z.boolean().optional(),
});
export type GetSessionUsageRequest = z.infer<typeof GetSessionUsageRequestSchema>;

export const GetSessionUsageResponseSchema = AccountQuotaSnapshotSchema;
export type GetSessionUsageResponse = z.infer<typeof GetSessionUsageResponseSchema>;
