import { describe, expect, it } from 'vitest';
import { resolveSessionRefreshIndicator } from './sessionRefreshStatus';

describe('resolveSessionRefreshIndicator', () => {
    const base = {
        messagesFetching: false,
        refreshGateOpen: false,
        listRefreshTimedOut: false,
        silentRefreshPhase: 'idle' as const,
        isServerMessageSyncing: false,
    };

    it('returns none during the initial 3s quiet gate even while fetching', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            messagesFetching: true,
            refreshGateOpen: false,
        })).toBe('none');
    });

    it('returns refreshing once the 3s gate opens while fetch is still running', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            messagesFetching: true,
            refreshGateOpen: true,
        })).toBe('refreshing');
    });

    it('falls back to failed instead of spinning forever when silentRefreshPhase reaches failed while messagesFetching is still true', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            messagesFetching: true,
            refreshGateOpen: true,
            silentRefreshPhase: 'failed',
        })).toBe('failed');
    });

    it('falls back to failed on first-load timeout when listRefreshTimedOut trips while messagesFetching stays true', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            messagesFetching: true,
            refreshGateOpen: true,
            listRefreshTimedOut: true,
            silentRefreshPhase: 'idle',
        })).toBe('failed');
    });

    it('clears back to none once messagesFetching becomes false even if listRefreshTimedOut had been true', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            messagesFetching: false,
            refreshGateOpen: true,
            listRefreshTimedOut: true,
        })).toBe('none');
    });

    it('shows refreshing when server reports message-syncing and not failed', () => {
        expect(resolveSessionRefreshIndicator({
            ...base,
            isServerMessageSyncing: true,
        })).toBe('refreshing');
    });

    it('keeps showing refreshing seamlessly across message-syncing -> messagesFetching handoff', () => {
        // Phase 1: server syncing
        expect(resolveSessionRefreshIndicator({
            ...base,
            refreshGateOpen: true,
            isServerMessageSyncing: true,
            messagesFetching: false,
        })).toBe('refreshing');

        // Phase 2: message-synced clears messageSyncing right after arming messagesFetching
        expect(resolveSessionRefreshIndicator({
            ...base,
            refreshGateOpen: true,
            isServerMessageSyncing: false,
            messagesFetching: true,
        })).toBe('refreshing');

        // Phase 3: fetch completes and messages land
        expect(resolveSessionRefreshIndicator({
            ...base,
            refreshGateOpen: true,
            isServerMessageSyncing: false,
            messagesFetching: false,
        })).toBe('none');
    });
});
