import { describe, expect, it } from 'vitest';
import {
    captureHibernationExtraEnv,
    deletePersistentResumeSnapshot,
    HibernatedSessionSnapshotSchema,
    isHibernatedOrReplacedChildExit,
    isWakeInPlace,
    readPersistentResumeSnapshot,
    recordPersistentResumeSnapshot,
    resolveSessionTag,
    takeWakeEffort,
    takeWakeModelMode,
    WAKE_EFFORT_ENV,
    WAKE_IN_PLACE_ENV,
    WAKE_MODEL_MODE_ENV,
    WAKE_SESSION_TAG_ENV,
} from './hibernatedSessions';

describe('hibernatedSessions helpers', () => {
    it('resolves wake session tag when present and falls back to UUID', () => {
        expect(resolveSessionTag({ [WAKE_SESSION_TAG_ENV]: '  tag-existing  ' })).toBe('tag-existing');
        const generated = resolveSessionTag({});
        expect(generated).toMatch(/^[0-9a-f-]{36}$/i);
    });

    it('detects wake-in-place mode strictly', () => {
        expect(isWakeInPlace({ [WAKE_IN_PLACE_ENV]: '1' })).toBe(true);
        expect(isWakeInPlace({ [WAKE_IN_PLACE_ENV]: '0' })).toBe(false);
        expect(isWakeInPlace({})).toBe(false);
    });

    it('captures safe session env vars and excludes transient wake/backfill/bridge/title vars', () => {
        const captured = captureHibernationExtraEnv({
            HAPPY_WORKTREE_BASE_PATH: '/repo',
            HAPPY_EXTRA_MCP_SERVERS: '[]',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
            CODEX_HOME: '/tmp/codex',
            CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
            HAPPY_SESSION_TITLE: 'Initial Title Should Not Overwrite Rename',
            [WAKE_SESSION_TAG_ENV]: 'should-skip',
            [WAKE_IN_PLACE_ENV]: '1',
            [WAKE_MODEL_MODE_ENV]: 'gpt-5',
            [WAKE_EFFORT_ENV]: 'high',
            HAPPY_CLAUDE_BACKFILL: '1',
            HAPPY_SESSION_BRIDGE_TOKEN: 'secret-bridge',
            PATH: '/usr/bin',
        });

        expect(captured).toEqual({
            HAPPY_WORKTREE_BASE_PATH: '/repo',
            HAPPY_EXTRA_MCP_SERVERS: '[]',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
            CODEX_HOME: '/tmp/codex',
            CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
        });
    });

    it('takes and deletes wake model/effort env vars and parses v1 snapshots with optional fields', () => {
        const env: NodeJS.ProcessEnv = {
            [WAKE_MODEL_MODE_ENV]: 'claude-opus-4-6',
            [WAKE_EFFORT_ENV]: 'high',
        };
        expect(takeWakeModelMode(env)).toBe('claude-opus-4-6');
        expect(env[WAKE_MODEL_MODE_ENV]).toBeUndefined();
        expect(takeWakeEffort(env)).toBe('high');
        expect(env[WAKE_EFFORT_ENV]).toBeUndefined();
        expect(takeWakeModelMode({ [WAKE_MODEL_MODE_ENV]: 'default' })).toBeNull();

        const parsed = HibernatedSessionSnapshotSchema.parse({
            version: 1,
            sessionId: 'sess-1',
            sessionTag: 'tag-1',
            agent: 'antigravity',
            cwd: '/repo',
            modelMode: 'gemini-3-pro',
            reasoningEffort: 'high',
            appendSystemPrompt: 'Always respond concisely.',
            hibernatedAt: 1000,
        });
        expect(parsed.reasoningEffort).toBe('high');
        expect(parsed.appendSystemPrompt).toBe('Always respond concisely.');
    });

    it('identifies hibernated or in-place-restarted child exits to skip worktree cleanup', () => {
        // Exited into idle hibernation: wake snapshot exists on disk
        expect(
            isHibernatedOrReplacedChildExit(
                100,
                'sess-1',
                [{ pid: 100, happySessionId: 'sess-1' }],
                (id) => id === 'sess-1',
            ),
        ).toBe(true);

        // In-place restart race: new PID already replaced old PID and consumed the snapshot
        expect(
            isHibernatedOrReplacedChildExit(
                100,
                'sess-1',
                [
                    { pid: 100, happySessionId: 'sess-1' },
                    { pid: 200, happySessionId: 'sess-1' },
                ],
                () => false,
            ),
        ).toBe(true);

        // Normal permanent termination: no snapshot and no replacement PID
        expect(
            isHibernatedOrReplacedChildExit(
                100,
                'sess-1',
                [{ pid: 100, happySessionId: 'sess-1' }],
                () => false,
            ),
        ).toBe(false);

        // Untracked session ID
        expect(
            isHibernatedOrReplacedChildExit(100, undefined, [{ pid: 100 }], () => true),
        ).toBe(false);
    });

    it('records and merges persistent resume snapshots across all agents', () => {
        const sid = `sess_persist_test_${Date.now()}`;
        const baseMeta = {
            path: '/repo/demo',
            host: 'devbox',
            homeDir: '/home/dev',
            happyHomeDir: '/home/dev/.happy',
            happyLibDir: '/opt/happy/lib',
            happyToolsDir: '/opt/happy/tools',
        };
        try {
            recordPersistentResumeSnapshot({
                sessionId: sid,
                sessionTag: 'tag-persist-1',
                encryptionKeyBase64: 'a2V5MTIz',
                metadata: {
                    ...baseMeta,
                    flavor: 'claude',
                    permissionMode: 'auto',
                },
                env: {
                    HAPPY_APPEND_SYSTEM_PROMPT: 'Extra prompt',
                    HAPPY_EXTRA_MCP_SERVERS: '[{"name":"dootask"}]',
                },
            });

            const initial = readPersistentResumeSnapshot(sid);
            expect(initial).toMatchObject({
                sessionId: sid,
                sessionTag: 'tag-persist-1',
                encryptionKeyBase64: 'a2V5MTIz',
                agent: 'claude',
                cwd: '/repo/demo',
                permissionMode: 'auto',
                appendSystemPrompt: 'Extra prompt',
                extraEnv: {
                    HAPPY_APPEND_SYSTEM_PROMPT: 'Extra prompt',
                    HAPPY_EXTRA_MCP_SERVERS: '[{"name":"dootask"}]',
                },
            });

            // Subsequent metadata update adds claudeSessionId without losing tag/key/extraEnv
            recordPersistentResumeSnapshot({
                sessionId: sid,
                metadata: {
                    ...baseMeta,
                    flavor: 'claude',
                    claudeSessionId: 'claude-native-99',
                    model: 'claude-sonnet-4-6',
                },
                env: {},
            });

            const updated = readPersistentResumeSnapshot(sid);
            expect(updated).toMatchObject({
                sessionId: sid,
                sessionTag: 'tag-persist-1',
                encryptionKeyBase64: 'a2V5MTIz',
                agent: 'claude',
                nativeSessionId: 'claude-native-99',
                modelMode: 'claude-sonnet-4-6',
                appendSystemPrompt: 'Extra prompt',
                extraEnv: {
                    HAPPY_APPEND_SYSTEM_PROMPT: 'Extra prompt',
                    HAPPY_EXTRA_MCP_SERVERS: '[{"name":"dootask"}]',
                },
            });

            // Gemini explicit nativeSessionId override also persists
            const geminiSid = `${sid}_gemini`;
            try {
                recordPersistentResumeSnapshot({
                    sessionId: geminiSid,
                    sessionTag: 'tag-gemini-1',
                    metadata: {
                        ...baseMeta,
                        flavor: 'gemini',
                    },
                    nativeSessionId: 'acp-sess-42',
                    env: {},
                });
                expect(readPersistentResumeSnapshot(geminiSid)).toMatchObject({
                    agent: 'gemini',
                    nativeSessionId: 'acp-sess-42',
                    sessionTag: 'tag-gemini-1',
                });
            } finally {
                deletePersistentResumeSnapshot(geminiSid);
            }
        } finally {
            deletePersistentResumeSnapshot(sid);
        }
    });
});
