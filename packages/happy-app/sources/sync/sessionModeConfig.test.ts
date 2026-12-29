import { describe, expect, it } from 'vitest';
import {
    MAX_SESSION_MODE_ENTRIES,
    applySessionModeConfigPatch,
    createEmptySessionModeConfig,
    decodeSessionModeConfigValue,
    encodeSessionModeConfigValue,
    getLastUsedForAgent,
    getSessionModeForSession,
    resolveEffectiveSessionModes,
    type SessionModeConfigPatch,
} from './sessionModeConfig';
import { MetadataSchema } from './storageTypes';

function patch(overrides: Partial<SessionModeConfigPatch>): SessionModeConfigPatch {
    return {
        agentType: 'claude',
        permissionMode: 'default',
        modelMode: 'default',
        updatedAt: 1,
        includeLastUsed: false,
        includeSessionEntry: false,
        ...overrides,
    };
}

describe('sessionModeConfig', () => {
    it('dedupes by sessionId and keeps newest entry', () => {
        const base = createEmptySessionModeConfig(100);
        const next = applySessionModeConfigPatch(
            applySessionModeConfigPatch(
                base,
                patch({
                    includeSessionEntry: true,
                    sessionId: 's1',
                    permissionMode: 'acceptEdits',
                    modelMode: 'claude-sonnet-4-6',
                    updatedAt: 100,
                }),
            ),
            patch({
                includeSessionEntry: true,
                sessionId: 's1',
                permissionMode: 'plan',
                modelMode: 'claude-opus-4-6',
                updatedAt: 200,
            }),
        );

        expect(next.sessions).toHaveLength(1);
        expect(next.sessions[0]).toMatchObject({
            sessionId: 's1',
            permissionMode: 'plan',
            modelMode: 'claude-opus-4-6',
            updatedAt: 200,
        });
    });

    it('keeps only most recent 100 sessions', () => {
        let doc = createEmptySessionModeConfig(0);
        for (let i = 0; i < MAX_SESSION_MODE_ENTRIES + 20; i += 1) {
            doc = applySessionModeConfigPatch(
                doc,
                patch({
                    includeSessionEntry: true,
                    sessionId: `s${i}`,
                    updatedAt: i,
                }),
            );
        }

        expect(doc.sessions).toHaveLength(MAX_SESSION_MODE_ENTRIES);
        expect(doc.sessions[0]?.sessionId).toBe(`s${MAX_SESSION_MODE_ENTRIES + 19}`);
        expect(doc.sessions.at(-1)?.sessionId).toBe('s20');
    });

    it('updates lastUsed by agent independently', () => {
        let doc = createEmptySessionModeConfig(0);
        doc = applySessionModeConfigPatch(
            doc,
            patch({
                agentType: 'claude',
                includeLastUsed: true,
                permissionMode: 'plan',
                modelMode: 'claude-opus-4-6',
                updatedAt: 100,
            }),
        );
        doc = applySessionModeConfigPatch(
            doc,
            patch({
                agentType: 'codex',
                includeLastUsed: true,
                permissionMode: 'on-failure',
                modelMode: 'gpt-5.6-sol-high',
                updatedAt: 200,
            }),
        );

        expect(getLastUsedForAgent(doc, 'claude')).toMatchObject({
            permissionMode: 'plan',
            modelMode: 'claude-opus-4-6',
        });
        expect(getLastUsedForAgent(doc, 'codex')).toMatchObject({
            permissionMode: 'on-failure',
            modelMode: 'gpt-5.6-sol-high',
        });
    });

    it('keeps Qoder and Qoder CN apart, through a round trip too', () => {
        let doc = createEmptySessionModeConfig(0);
        doc = applySessionModeConfigPatch(doc, patch({ agentType: 'qoder', includeLastUsed: true, modelMode: 'performance', updatedAt: 100 }));
        doc = applySessionModeConfigPatch(doc, patch({ agentType: 'qodercn', includeLastUsed: true, modelMode: 'qwen3-coder', updatedAt: 200 }));
        const decoded = decodeSessionModeConfigValue(encodeSessionModeConfigValue(doc));

        expect(getLastUsedForAgent(decoded, 'qoder')).toMatchObject({ modelMode: 'performance' });
        expect(getLastUsedForAgent(decoded, 'qodercn')).toMatchObject({ modelMode: 'qwen3-coder' });
    });

    it('preserves deepseek lastUsed permission and model modes across round trip', () => {
        const doc = applySessionModeConfigPatch(
            createEmptySessionModeConfig(0),
            patch({ agentType: 'deepseek', includeLastUsed: true, permissionMode: 'read-only', modelMode: 'deepseek-v4-pro:high', updatedAt: 300 }),
        );
        const decoded = decodeSessionModeConfigValue(encodeSessionModeConfigValue(doc));
        expect(getLastUsedForAgent(decoded, 'deepseek')).toMatchObject({
            permissionMode: 'read-only',
            modelMode: 'deepseek-v4-pro:high',
        });
    });

    it('preserves default values in session entries (new session case)', () => {
        const doc = applySessionModeConfigPatch(
            createEmptySessionModeConfig(0),
            patch({
                includeSessionEntry: true,
                sessionId: 's-default',
                permissionMode: 'default',
                modelMode: 'default',
                updatedAt: 42,
            }),
        );

        expect(getSessionModeForSession(doc, 's-default')).toMatchObject({
            permissionMode: 'default',
            modelMode: 'default',
        });
    });

    it('falls back to empty doc when payload is corrupted', () => {
        const doc = decodeSessionModeConfigValue('!!!invalid!!!');
        expect(doc.schemaVersion).toBe(1);
        expect(doc.sessions).toEqual([]);
        expect(doc.lastUsedByAgent).toEqual({});
    });

    it('round-trips through base64 encoding/decoding', () => {
        const original = applySessionModeConfigPatch(
            createEmptySessionModeConfig(10),
            patch({
                includeSessionEntry: true,
                sessionId: 's1',
                permissionMode: 'acceptEdits',
                modelMode: 'claude-sonnet-4-6',
                includeLastUsed: true,
                updatedAt: 11,
            }),
        );
        const encoded = encodeSessionModeConfigValue(original);
        const decoded = decodeSessionModeConfigValue(encoded);

        expect(decoded).toEqual(original);
    });

    it('remembers the last specific model mode across a switch to default', () => {
        let doc = createEmptySessionModeConfig(0);
        const apply = (modelMode: string, updatedAt: number) => {
            doc = applySessionModeConfigPatch(doc, patch({
                includeSessionEntry: true,
                includeLastUsed: true,
                sessionId: 's1',
                modelMode,
                updatedAt,
            }));
        };

        apply('claude-sonnet-5-5-low@1000000', 1);
        apply('default', 2);

        expect(getSessionModeForSession(doc, 's1')?.modelMode).toBe('default');
        expect(getSessionModeForSession(doc, 's1')?.lastModelMode).toBe('claude-sonnet-5-5-low@1000000');
        expect(getLastUsedForAgent(doc, 'claude')?.lastModelMode).toBe('claude-sonnet-5-5-low@1000000');

        apply('claude-opus-5-5-high', 3);
        expect(getSessionModeForSession(doc, 's1')?.lastModelMode).toBe('claude-opus-5-5-high');
        expect(decodeSessionModeConfigValue(encodeSessionModeConfigValue(doc))).toEqual(doc);
    });

    it('has nothing to remember before any specific model mode', () => {
        const doc = applySessionModeConfigPatch(createEmptySessionModeConfig(0), patch({
            includeSessionEntry: true,
            sessionId: 's1',
            modelMode: 'default',
        }));

        expect(getSessionModeForSession(doc, 's1')).not.toHaveProperty('lastModelMode');
    });

    it('adopts CLI metadata.modelMode on new sessions, preserves manual overrides, and syncs CLI model updates', () => {
        const parsed = MetadataSchema.parse({
            path: '/repo',
            host: 'devbox',
            permissionMode: 'bypassPermissions',
            modelMode: 'claude-opus-4-6:high',
        });
        expect(parsed.modelMode).toBe('claude-opus-4-6:high');

        // 1. Brand-new peer/subsession without a cloudSessionMode entry adopts metadata.modelMode
        const initial = resolveEffectiveSessionModes({
            cloudMode: null,
            mergedMetadata: parsed,
            hasExistingSession: false,
        });
        expect(initial).toEqual({
            permissionMode: 'bypassPermissions',
            modelMode: 'claude-opus-4-6:high',
            cliPermissionModeChanged: false,
            cliModelModeChanged: false,
            shouldSyncCliModeToCloud: false,
        });

        // 2. Manual user override in cloud config (including switching to 'default') wins while metadata.modelMode is unchanged
        const manualOverride = resolveEffectiveSessionModes({
            cloudMode: {
                sessionId: 's1',
                permissionMode: 'bypassPermissions',
                modelMode: 'default',
                updatedAt: 200,
            },
            existingPermissionMode: 'bypassPermissions',
            existingModelMode: 'default',
            existingMetadata: parsed,
            mergedMetadata: parsed,
            hasExistingSession: true,
        });
        expect(manualOverride).toEqual({
            permissionMode: 'bypassPermissions',
            modelMode: 'default',
            cliPermissionModeChanged: false,
            cliModelModeChanged: false,
            shouldSyncCliModeToCloud: false,
        });

        // 3. Subsequent peer/parent send with a new modelMode updates the session and flags cloud sync
        const cliUpdated = resolveEffectiveSessionModes({
            cloudMode: {
                sessionId: 's1',
                permissionMode: 'bypassPermissions',
                modelMode: 'default',
                updatedAt: 200,
            },
            existingPermissionMode: 'bypassPermissions',
            existingModelMode: 'default',
            existingMetadata: parsed,
            mergedMetadata: { ...parsed, modelMode: 'claude-sonnet-4-6:medium' },
            hasExistingSession: true,
        });
        expect(cliUpdated).toEqual({
            permissionMode: 'bypassPermissions',
            modelMode: 'claude-sonnet-4-6:medium',
            cliPermissionModeChanged: false,
            cliModelModeChanged: true,
            shouldSyncCliModeToCloud: true,
        });
    });
});
