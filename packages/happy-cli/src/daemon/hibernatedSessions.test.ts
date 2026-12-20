import { describe, expect, it } from 'vitest';
import {
    captureHibernationExtraEnv,
    isWakeInPlace,
    resolveSessionTag,
    WAKE_IN_PLACE_ENV,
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

    it('captures safe session env vars and excludes transient wake/backfill/bridge vars', () => {
        const captured = captureHibernationExtraEnv({
            HAPPY_WORKTREE_BASE_PATH: '/repo',
            HAPPY_EXTRA_MCP_SERVERS: '[]',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
            CODEX_HOME: '/tmp/codex',
            [WAKE_SESSION_TAG_ENV]: 'should-skip',
            [WAKE_IN_PLACE_ENV]: '1',
            HAPPY_CLAUDE_BACKFILL: '1',
            HAPPY_SESSION_BRIDGE_TOKEN: 'secret-bridge',
            PATH: '/usr/bin',
        });

        expect(captured).toEqual({
            HAPPY_WORKTREE_BASE_PATH: '/repo',
            HAPPY_EXTRA_MCP_SERVERS: '[]',
            ANTHROPIC_BASE_URL: 'https://api.example.com',
            CODEX_HOME: '/tmp/codex',
        });
    });
});
