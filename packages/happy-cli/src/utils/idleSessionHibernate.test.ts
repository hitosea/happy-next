import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    IdleSessionHibernateController,
    DEFAULT_IDLE_SESSION_HIBERNATE_DELAY_MS,
    registerInPlaceRestartRpc,
    resolveIdleSessionHibernateDelayMs,
} from './idleSessionHibernate';
import * as hibernatedSessions from '@/daemon/hibernatedSessions';

describe('IdleSessionHibernateController', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(hibernatedSessions, 'writeHibernatedSessionSnapshot').mockImplementation(() => {});
        vi.spyOn(hibernatedSessions, 'deleteHibernatedSessionSnapshot').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const baseSnapshot: hibernatedSessions.HibernatedSessionSnapshot = {
        version: 1,
        sessionId: 'sess-123',
        sessionTag: 'tag-abc',
        agent: 'claude',
        cwd: '/tmp/work',
        nativeSessionId: 'native-1',
        hibernatedAt: 1_700_000_000_000,
    };

    it('defaults to 30 minutes and respects HAPPY_IDLE_HIBERNATE_MS override', () => {
        expect(resolveIdleSessionHibernateDelayMs({})).toBe(DEFAULT_IDLE_SESSION_HIBERNATE_DELAY_MS);
        expect(resolveIdleSessionHibernateDelayMs({ HAPPY_IDLE_HIBERNATE_MS: '5000' })).toBe(5000);
        expect(resolveIdleSessionHibernateDelayMs({ HAPPY_IDLE_HIBERNATE_MS: 'invalid' })).toBe(DEFAULT_IDLE_SESSION_HIBERNATE_DELAY_MS);
    });

    it('never arms when eligible is false (terminal TTY sessions)', async () => {
        const onHibernated = vi.fn();
        const ctrl = new IdleSessionHibernateController({
            eligible: false,
            delayMs: 1000,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated,
        });
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(5000);
        expect(onHibernated).not.toHaveBeenCalled();
    });

    it('writes snapshot, performs server handshake, and invokes onHibernated when accepted', async () => {
        const onHibernated = vi.fn();
        const requestHibernate = vi.fn(async () => ({ ok: true }));
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate,
            onHibernated,
        });

        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);

        expect(hibernatedSessions.writeHibernatedSessionSnapshot).toHaveBeenCalledWith(baseSnapshot);
        expect(requestHibernate).toHaveBeenCalledTimes(1);
        expect(onHibernated).toHaveBeenCalledTimes(1);
        expect(hibernatedSessions.deleteHibernatedSessionSnapshot).not.toHaveBeenCalled();
    });

    it('deletes snapshot and stays online when server rejects hibernation as busy', async () => {
        const onHibernated = vi.fn();
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: false, reason: 'busy' }),
            onHibernated,
        });

        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);

        expect(hibernatedSessions.writeHibernatedSessionSnapshot).toHaveBeenCalledTimes(1);
        expect(hibernatedSessions.deleteHibernatedSessionSnapshot).toHaveBeenCalledWith('sess-123');
        expect(onHibernated).not.toHaveBeenCalled();
    });

    it('cancels hibernation when disarmed before timer fires', async () => {
        const onHibernated = vi.fn();
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated,
        });

        ctrl.arm();
        await vi.advanceTimersByTimeAsync(500);
        ctrl.disarm();
        await vi.advanceTimersByTimeAsync(2000);

        expect(onHibernated).not.toHaveBeenCalled();
    });

    it('rejects in-place restart when not eligible or busy', async () => {
        const ineligible = new IdleSessionHibernateController({
            eligible: false,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated: vi.fn(),
        });
        expect(await ineligible.requestInPlaceRestart()).toEqual({ ok: false, reason: 'not_eligible' });

        const busy = new IdleSessionHibernateController({
            eligible: true,
            isEnabled: async () => true,
            canHibernate: () => false,
            canRestartInPlace: () => false,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated: vi.fn(),
        });
        expect(await busy.requestInPlaceRestart()).toEqual({ ok: false, reason: 'busy' });
    });

    it('writes restart snapshot, handshakes with server, returns ok before delayed exit', async () => {
        const onRestartInPlace = vi.fn();
        const restartSnapshot = { ...baseSnapshot, nativeSessionId: 'active-native-42' };
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            isEnabled: async () => true,
            canHibernate: () => false,
            canRestartInPlace: () => true,
            buildSnapshot: () => baseSnapshot,
            buildRestartSnapshot: () => restartSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated: vi.fn(),
            onRestartInPlace,
        });

        const res = await ctrl.requestInPlaceRestart();
        expect(res).toEqual({ ok: true });
        expect(hibernatedSessions.writeHibernatedSessionSnapshot).toHaveBeenCalledWith(restartSnapshot);
        // Must not exit synchronously before RPC ack flushes
        expect(onRestartInPlace).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60);
        expect(onRestartInPlace).toHaveBeenCalledTimes(1);
    });

    it('skips automatic hibernation when disabled in feature flags while still allowing explicit in-place restart', async () => {
        const onHibernated = vi.fn();
        const onRestartInPlace = vi.fn();
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: async () => false,
            canHibernate: () => true,
            canRestartInPlace: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated,
            onRestartInPlace,
        });

        ctrl.arm();
        await vi.advanceTimersByTimeAsync(2000);
        expect(onHibernated).not.toHaveBeenCalled();
        expect(hibernatedSessions.writeHibernatedSessionSnapshot).not.toHaveBeenCalled();

        const restartRes = await ctrl.requestInPlaceRestart();
        expect(restartRes).toEqual({ ok: true });
        await vi.advanceTimersByTimeAsync(60);
        expect(onRestartInPlace).toHaveBeenCalledTimes(1);
    });

    it('aborts hibernation if disarmed while async isEnabled() check is in flight', async () => {
        const onHibernated = vi.fn();
        let resolveEnabled: ((value: boolean) => void) | null = null;
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: () => new Promise<boolean>((resolve) => {
                resolveEnabled = resolve;
            }),
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated,
        });

        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);
        ctrl.disarm();
        resolveEnabled!(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(onHibernated).not.toHaveBeenCalled();
    });

    it('supports explicit manual hibernation even when automatic hibernation is disabled', async () => {
        const onHibernated = vi.fn();
        const logs: string[] = [];
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            delayMs: 1000,
            isEnabled: async () => false,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated,
            onLog: (m) => logs.push(m),
        });

        const res = await ctrl.requestHibernateNow();
        expect(res).toEqual({ ok: true });
        expect(hibernatedSessions.writeHibernatedSessionSnapshot).toHaveBeenCalledWith(baseSnapshot);
        expect(onHibernated).not.toHaveBeenCalled();
        expect(logs.some((m) => m.includes('manually hibernated'))).toBe(true);

        await vi.advanceTimersByTimeAsync(60);
        expect(onHibernated).toHaveBeenCalledTimes(1);
    });

    it('cleans up snapshot when server rejects manual hibernation', async () => {
        const onHibernated = vi.fn();
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            isEnabled: async () => true,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: false, reason: 'busy' }),
            onHibernated,
        });

        const res = await ctrl.requestHibernateNow();
        expect(res).toEqual({ ok: false, reason: 'busy' });
        expect(hibernatedSessions.deleteHibernatedSessionSnapshot).toHaveBeenCalledWith('sess-123');
        await vi.advanceTimersByTimeAsync(60);
        expect(onHibernated).not.toHaveBeenCalled();
    });

    it('registers both restartInPlace and hibernateNow RPC handlers', async () => {
        const handlers = new Map<string, (params: Record<string, never>) => Promise<unknown>>();
        const ctrl = new IdleSessionHibernateController({
            eligible: true,
            isEnabled: async () => false,
            canHibernate: () => true,
            buildSnapshot: () => baseSnapshot,
            requestHibernate: async () => ({ ok: true }),
            onHibernated: vi.fn(),
        });
        registerInPlaceRestartRpc(
            {
                registerHandler: (method, handler) => {
                    handlers.set(method, handler as (params: Record<string, never>) => Promise<unknown>);
                },
            },
            ctrl,
        );

        expect(handlers.has('restartInPlace')).toBe(true);
        expect(handlers.has('hibernateNow')).toBe(true);
        expect(await handlers.get('hibernateNow')!({})).toEqual({ ok: true });
    });
});
