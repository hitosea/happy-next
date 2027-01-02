/**
 * Deterministic Mock `ChatV2RemoteSource` with Tunable Network Presets,
 * Deterministic Pause Points (`beforeExecute / afterSnapshot / beforeDeliver / afterCommit`),
 * and Targeted Fault Injection (Phase 1, Rev 2.1).
 *
 * Strictly implements the frozen `ChatV2RemoteSource` interface from `contracts.ts` so callers
 * (state machine, Phase 2 App UI, Phase 3 Web UI) cannot distinguish Mock from the future real `/v4` backend.
 */

import {
    ChatV2Command,
    ChatV2RemoteSource,
    ChatV2Subscription,
    CommandReceipt,
    LandmarksQuery,
    LandmarksResponse,
    MainChangesQuery,
    MainChangesResponse,
    MainPageQuery,
    MainPageResponse,
    ProcessChangesQuery,
    ProcessChangesResponse,
    ProcessPageQuery,
    ProcessPageResponse,
    WsMainEvent,
    WsProcessEvent,
} from './contracts';
import { createSeededRng } from './providerFixtures';
import { ReferenceChatV2Server } from './referenceEngine';

// ============================================================================
// 1. Virtual Clock Abstraction (Deterministic Tests + Real-Time Dev UI)
// ============================================================================

export interface VirtualClock {
    now(): number;
    schedule(delayMs: number, callback: () => void): () => void;
}

interface ScheduledTimer {
    id: number;
    runAt: number;
    callback: () => void;
    cancelled: boolean;
}

export class ManualVirtualClock implements VirtualClock {
    private currentTime: number;
    private nextTimerId = 1;
    private readonly timers: ScheduledTimer[] = [];

    constructor(initialTime = 1_700_000_000_000) {
        this.currentTime = initialTime;
    }

    now(): number {
        return this.currentTime;
    }

    schedule(delayMs: number, callback: () => void): () => void {
        const clamped = Math.max(0, Math.floor(delayMs));
        const timer: ScheduledTimer = {
            id: this.nextTimerId++,
            runAt: this.currentTime + clamped,
            callback,
            cancelled: false,
        };
        this.timers.push(timer);
        return () => {
            timer.cancelled = true;
        };
    }

    pendingCount(): number {
        return this.timers.filter((t) => !t.cancelled).length;
    }

    advanceBy(ms: number): number {
        if (ms < 0) throw new RangeError('Cannot advance virtual clock backwards');
        const target = this.currentTime + ms;
        let fired = 0;
        while (true) {
            const next = this.popNextDue(target);
            if (!next) break;
            this.currentTime = next.runAt;
            next.callback();
            fired += 1;
        }
        this.currentTime = target;
        return fired;
    }

    flushAll(maxSteps = 10_000): number {
        let fired = 0;
        while (fired < maxSteps) {
            const next = this.popNextDue(Number.POSITIVE_INFINITY);
            if (!next) break;
            this.currentTime = next.runAt;
            next.callback();
            fired += 1;
        }
        return fired;
    }

    private popNextDue(upTo: number): ScheduledTimer | null {
        let bestIdx = -1;
        for (let i = 0; i < this.timers.length; i++) {
            const t = this.timers[i];
            if (t.cancelled) continue;
            if (t.runAt > upTo) continue;
            if (
                bestIdx === -1 ||
                t.runAt < this.timers[bestIdx].runAt ||
                (t.runAt === this.timers[bestIdx].runAt && t.id < this.timers[bestIdx].id)
            ) {
                bestIdx = i;
            }
        }
        if (bestIdx === -1) return null;
        const [picked] = this.timers.splice(bestIdx, 1);
        return picked;
    }
}

export class ImmediateVirtualClock implements VirtualClock {
    private currentTime: number;

    constructor(initialTime = 1_700_000_000_000) {
        this.currentTime = initialTime;
    }

    now(): number {
        return this.currentTime;
    }

    advanceTimeOnly(ms: number): void {
        this.currentTime += ms;
    }

    schedule(delayMs: number, callback: () => void): () => void {
        this.currentTime += Math.max(0, Math.floor(delayMs));
        let cancelled = false;
        queueMicrotask(() => {
            if (!cancelled) callback();
        });
        return () => {
            cancelled = true;
        };
    }
}

export class RealWallClock implements VirtualClock {
    now(): number {
        return Date.now();
    }

    schedule(delayMs: number, callback: () => void): () => void {
        if (delayMs <= 0) {
            let cancelled = false;
            queueMicrotask(() => {
                if (!cancelled) callback();
            });
            return () => {
                cancelled = true;
            };
        }
        const handle = setTimeout(callback, delayMs);
        return () => {
            clearTimeout(handle);
        };
    }
}

// ============================================================================
// 2. Network Presets, Profiles, Hooks & Error Types
// ============================================================================

export type MockEndpointName =
    | 'getMainPage'
    | 'getMainChanges'
    | 'getProcessPage'
    | 'getProcessChanges'
    | 'getLandmarks'
    | 'sendCommand';

export type MockRemoteErrorCode =
    | 'offline'
    | 'http_503'
    | 'commit_response_lost'
    | 'timeout'
    | 'session_not_found';

export class MockRemoteError extends Error {
    readonly code: MockRemoteErrorCode;
    readonly httpStatus?: number;
    readonly retryable: boolean;
    readonly endpoint: MockEndpointName;
    readonly committedOnServer: boolean;

    constructor(params: {
        code: MockRemoteErrorCode;
        message: string;
        endpoint: MockEndpointName;
        httpStatus?: number;
        retryable?: boolean;
        committedOnServer?: boolean;
    }) {
        super(params.message);
        this.name = 'MockRemoteError';
        this.code = params.code;
        this.httpStatus = params.httpStatus;
        this.retryable = params.retryable ?? params.code !== 'session_not_found';
        this.endpoint = params.endpoint;
        this.committedOnServer = params.committedOnServer ?? false;
    }
}

export type MockNetworkPreset =
    | 'instant'
    | 'fast'
    | 'slow'
    | 'lossy_reorder'
    | 'offline'
    | 'http_503_retry'
    | 'first_expand_503'
    | 'commit_response_lost';

export interface MockNetworkProfile {
    preset: MockNetworkPreset;
    online: boolean;
    baseLatencyMs: number;
    jitterMs: number;
    wsLatencyMs: number;
    wsJitterMs: number;
    http503Rate: number;
    transient503Remaining: number;
    firstExpand503: boolean;
    commitResponseLostOncePerOp: boolean;
    commitResponseLostRate: number;
    wsDropRate: number;
    wsReorderRate: number;
    wsDuplicateRate: number;
}

export const MOCK_NETWORK_PRESETS: Readonly<Record<MockNetworkPreset, MockNetworkProfile>> = {
    instant: {
        preset: 'instant',
        online: true,
        baseLatencyMs: 0,
        jitterMs: 0,
        wsLatencyMs: 0,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    fast: {
        preset: 'fast',
        online: true,
        baseLatencyMs: 20,
        jitterMs: 0,
        wsLatencyMs: 10,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    slow: {
        preset: 'slow',
        online: true,
        baseLatencyMs: 600,
        jitterMs: 900,
        wsLatencyMs: 150,
        wsJitterMs: 250,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    lossy_reorder: {
        preset: 'lossy_reorder',
        online: true,
        baseLatencyMs: 80,
        jitterMs: 120,
        wsLatencyMs: 40,
        wsJitterMs: 160,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0.25,
        wsReorderRate: 0.45,
        wsDuplicateRate: 0.25,
    },
    offline: {
        preset: 'offline',
        online: false,
        baseLatencyMs: 20,
        jitterMs: 0,
        wsLatencyMs: 0,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 1,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    http_503_retry: {
        preset: 'http_503_retry',
        online: true,
        baseLatencyMs: 30,
        jitterMs: 20,
        wsLatencyMs: 10,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 2,
        firstExpand503: false,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    first_expand_503: {
        preset: 'first_expand_503',
        online: true,
        baseLatencyMs: 25,
        jitterMs: 0,
        wsLatencyMs: 10,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: true,
        commitResponseLostOncePerOp: false,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
    commit_response_lost: {
        preset: 'commit_response_lost',
        online: true,
        baseLatencyMs: 25,
        jitterMs: 0,
        wsLatencyMs: 10,
        wsJitterMs: 0,
        http503Rate: 0,
        transient503Remaining: 0,
        firstExpand503: false,
        commitResponseLostOncePerOp: true,
        commitResponseLostRate: 0,
        wsDropRate: 0,
        wsReorderRate: 0,
        wsDuplicateRate: 0,
    },
};

export interface MockRemoteMetrics {
    requestsByEndpoint: Record<MockEndpointName, number>;
    http503Failures: number;
    offlineFailures: number;
    commitResponseLostFailures: number;
    wsDelivered: number;
    wsDropped: number;
    wsReordered: number;
    wsDuplicated: number;
    wsDisconnects: number;
    wsReconnects: number;
    pendingHeldWsCount: number;
}

export type MockPauseStage = 'beforeExecute' | 'afterSnapshot' | 'beforeDeliver' | 'afterCommit';

export interface MockRequestContext {
    endpoint: MockEndpointName;
    sessionId: string;
    callIndex: number;
    turnId?: string;
    mode?: string;
    operationId?: string;
}

export interface MockRequestMatcher {
    endpoint: MockEndpointName | 'any';
    sessionId?: string;
    turnId?: string;
    mode?: string;
    callIndex?: number;
    operationId?: string;
}

export interface MockPauseHandle {
    readonly arrived: Promise<MockRequestContext>;
    release(): void;
    reject(error: Error): void;
}

export interface MockLifecycleHooks {
    beforeExecute?: (ctx: MockRequestContext) => Promise<void> | void;
    afterSnapshot?: (ctx: MockRequestContext, result: unknown) => Promise<void> | void;
    beforeDeliver?: (ctx: MockRequestContext, result: unknown) => Promise<void> | void;
    afterCommit?: (ctx: MockRequestContext, receipt: CommandReceipt) => Promise<void> | void;
}

interface InjectedFault {
    matcher: MockRequestMatcher;
    error: MockRemoteError | 'http_503' | 'offline' | 'commit_response_lost';
    remaining: number;
}

interface ScheduledPause {
    stage: MockPauseStage;
    matcher: MockRequestMatcher;
    consumed: boolean;
    notifyArrived: (ctx: MockRequestContext) => void;
    gatePromise: Promise<void>;
}

interface ActiveMainSub {
    sessionId: string;
    listener: (event: WsMainEvent) => void;
    serverSub: ChatV2Subscription;
    active: boolean;
}

interface ActiveProcessSub {
    sessionId: string;
    turnId: string;
    listener: (event: WsProcessEvent) => void;
    serverSub: ChatV2Subscription;
    active: boolean;
}

export interface MockChatV2RemoteSourceOptions {
    seed?: number;
    preset?: MockNetworkPreset;
    profileOverride?: Partial<MockNetworkProfile>;
    clock?: VirtualClock;
    servers?: readonly ReferenceChatV2Server[];
    hooks?: MockLifecycleHooks;
}

function matchesContext(matcher: MockRequestMatcher, ctx: MockRequestContext): boolean {
    if (matcher.endpoint !== 'any' && matcher.endpoint !== ctx.endpoint) return false;
    if (matcher.sessionId !== undefined && matcher.sessionId !== ctx.sessionId) return false;
    if (matcher.turnId !== undefined && matcher.turnId !== ctx.turnId) return false;
    if (matcher.mode !== undefined && matcher.mode !== ctx.mode) return false;
    if (matcher.callIndex !== undefined && matcher.callIndex !== ctx.callIndex) return false;
    if (matcher.operationId !== undefined && matcher.operationId !== ctx.operationId) return false;
    return true;
}

// ============================================================================
// 3. Deterministic Mock Remote Source (`MockChatV2RemoteSource`)
// ============================================================================

export class MockChatV2RemoteSource implements ChatV2RemoteSource {
    readonly seed: number;
    readonly clock: VirtualClock;
    private readonly rng: () => number;
    private readonly servers = new Map<string, ReferenceChatV2Server>();
    private profile: MockNetworkProfile;
    private hooks: MockLifecycleHooks;

    private wsDisconnectedSessions = new Set<string>();
    private globalWsDisconnected = false;
    private readonly activeMainSubs = new Set<ActiveMainSub>();
    private readonly activeProcessSubs = new Set<ActiveProcessSub>();
    private readonly heldWsDeliveries = new Set<() => void>();
    private readonly dropNextAckKeys = new Map<string, number>();

    private readonly firstExpandFailedTurns = new Set<string>();
    private readonly lostCommitOperations = new Set<string>();
    private readonly injectedFaults: InjectedFault[] = [];
    private readonly scheduledPauses: ScheduledPause[] = [];

    private metrics: MockRemoteMetrics;

    constructor(options: MockChatV2RemoteSourceOptions = {}) {
        this.seed = options.seed ?? 42;
        this.rng = createSeededRng(this.seed);
        this.clock = options.clock ?? new ImmediateVirtualClock();
        const preset = options.preset ?? 'fast';
        this.profile = {
            ...MOCK_NETWORK_PRESETS[preset],
            ...options.profileOverride,
        };
        this.hooks = options.hooks ?? {};
        this.metrics = this.createEmptyMetrics();

        if (options.servers) {
            for (const server of options.servers) {
                this.registerServer(server);
            }
        }
    }

    private createEmptyMetrics(): MockRemoteMetrics {
        return {
            requestsByEndpoint: {
                getMainPage: 0,
                getMainChanges: 0,
                getProcessPage: 0,
                getProcessChanges: 0,
                getLandmarks: 0,
                sendCommand: 0,
            },
            http503Failures: 0,
            offlineFailures: 0,
            commitResponseLostFailures: 0,
            wsDelivered: 0,
            wsDropped: 0,
            wsReordered: 0,
            wsDuplicated: 0,
            wsDisconnects: 0,
            wsReconnects: 0,
            pendingHeldWsCount: 0,
        };
    }

    // --- Server Registry ---

    registerServer(server: ReferenceChatV2Server): void {
        this.servers.set(server.sessionId, server);
    }

    getOrCreateServer(sessionId: string): ReferenceChatV2Server {
        let server = this.servers.get(sessionId);
        if (!server) {
            server = new ReferenceChatV2Server({
                sessionId,
                now: () => this.clock.now(),
            });
            this.servers.set(sessionId, server);
        }
        return server;
    }

    getServer(sessionId: string): ReferenceChatV2Server | undefined {
        return this.servers.get(sessionId);
    }

    listSessionIds(): string[] {
        return [...this.servers.keys()].sort();
    }

    // --- Live Network Regulator, Deterministic Pause Points & Targeted Faults (P1-5) ---

    setHooks(hooks: MockLifecycleHooks): void {
        this.hooks = hooks;
    }

    setPreset(preset: MockNetworkPreset): void {
        const wasOnline = this.profile.online;
        this.profile = { ...MOCK_NETWORK_PRESETS[preset] };
        if (!wasOnline && this.profile.online) {
            this.simulateWsReconnect();
        } else if (wasOnline && !this.profile.online) {
            this.simulateWsDisconnect();
        }
    }

    updateProfile(patch: Partial<MockNetworkProfile>): void {
        const wasOnline = this.profile.online;
        this.profile = { ...this.profile, ...patch };
        if (!wasOnline && this.profile.online) {
            this.simulateWsReconnect();
        } else if (wasOnline && !this.profile.online) {
            this.simulateWsDisconnect();
        }
    }

    getProfile(): MockNetworkProfile {
        return { ...this.profile };
    }

    setOnline(online: boolean): void {
        this.updateProfile({ online });
    }

    /**
     * Installs a deterministic pause point at `beforeExecute | afterSnapshot | beforeDeliver | afterCommit`.
     * Especially useful for holding an already-generated HTTP snapshot (`afterSnapshot`) while the server
     * redacts/resets, then releasing it later to verify P0-1/R1/R2/R3/R5!
     */
    pauseNext(stage: MockPauseStage, matcher: MockRequestMatcher | MockEndpointName): MockPauseHandle {
        const normalized: MockRequestMatcher =
            typeof matcher === 'string' ? { endpoint: matcher } : matcher;
        let resolveArrived!: (ctx: MockRequestContext) => void;
        const arrived = new Promise<MockRequestContext>((r) => {
            resolveArrived = r;
        });
        let releaseGate!: () => void;
        let rejectGate!: (err: Error) => void;
        const gatePromise = new Promise<void>((res, rej) => {
            releaseGate = res;
            rejectGate = rej;
        });
        this.scheduledPauses.push({
            stage,
            matcher: normalized,
            consumed: false,
            notifyArrived: resolveArrived,
            gatePromise,
        });
        return {
            arrived,
            release: () => releaseGate(),
            reject: (err: Error) => rejectGate(err),
        };
    }

    injectNextError(
        endpointOrMatcher: MockEndpointName | 'any' | MockRequestMatcher,
        error: MockRemoteError | 'http_503' | 'offline' | 'commit_response_lost',
        count = 1,
    ): void {
        const matcher: MockRequestMatcher =
            typeof endpointOrMatcher === 'string'
                ? { endpoint: endpointOrMatcher }
                : endpointOrMatcher;
        this.injectedFaults.push({ matcher, error, remaining: Math.max(1, count) });
    }

    /** Drops the next `count` subscribe_ack event(s) on the targeted channel (for testing ACK timeout/retry). */
    dropNextSubscribeAck(
        channel: 'v4:main' | 'v4:process',
        sessionId: string,
        turnId?: string,
        count = 1,
    ): void {
        const key = `${channel}::${sessionId}::${turnId ?? '*'}`;
        this.dropNextAckKeys.set(key, (this.dropNextAckKeys.get(key) ?? 0) + Math.max(1, count));
    }

    clearInjectedErrors(): void {
        this.injectedFaults.length = 0;
        this.dropNextAckKeys.clear();
    }

    simulateWsDisconnect(sessionId?: string): void {
        this.metrics.wsDisconnects += 1;
        if (sessionId) {
            this.wsDisconnectedSessions.add(sessionId);
        } else {
            this.globalWsDisconnected = true;
        }
    }

    simulateWsReconnect(sessionId?: string): void {
        this.metrics.wsReconnects += 1;
        if (sessionId) {
            this.wsDisconnectedSessions.delete(sessionId);
        } else {
            this.globalWsDisconnected = false;
            this.wsDisconnectedSessions.clear();
        }

        for (const sub of this.activeMainSubs) {
            if (!sub.active) continue;
            if (sessionId && sub.sessionId !== sessionId) continue;
            const server = this.servers.get(sub.sessionId);
            if (!server) continue;
            const page = server.queryMainPage({
                sessionId: sub.sessionId,
                mode: 'latest',
                limit: 1,
            });
            const ack: WsMainEvent = {
                channel: 'v4:main',
                kind: 'subscribe_ack',
                sessionId: sub.sessionId,
                ackChangeSeq: page.snapshotChangeSeq,
                latestMainSeq: page.latestMainSeq,
                totalReadable: page.totalReadable,
                latestTurn: page.latestTurn,
            };
            this.scheduleWsDelivery('v4:main', sub.sessionId, undefined, true, () => {
                if (sub.active) sub.listener(ack);
            });
        }

        for (const sub of this.activeProcessSubs) {
            if (!sub.active) continue;
            if (sessionId && sub.sessionId !== sessionId) continue;
            const server = this.servers.get(sub.sessionId);
            if (!server) continue;
            try {
                const page = server.queryProcessPage({
                    sessionId: sub.sessionId,
                    turnId: sub.turnId,
                    mode: 'latest',
                    limit: 1,
                });
                const ack: WsProcessEvent = {
                    channel: 'v4:process',
                    kind: 'subscribe_ack',
                    sessionId: sub.sessionId,
                    turnId: sub.turnId,
                    ackProcessChangeSeq: page.snapshotProcessChangeSeq,
                    latestProcessSeq: page.latestProcessSeq,
                    turnStatus: page.turnStatus,
                };
                this.scheduleWsDelivery('v4:process', sub.sessionId, sub.turnId, true, () => {
                    if (sub.active) sub.listener(ack);
                });
            } catch {
                // Turn may not exist yet.
            }
        }
    }

    flushPendingWs(): number {
        const queued = [...this.heldWsDeliveries];
        this.heldWsDeliveries.clear();
        for (const fn of queued) {
            fn();
        }
        return queued.length;
    }

    getMetrics(): MockRemoteMetrics {
        return {
            ...this.metrics,
            requestsByEndpoint: { ...this.metrics.requestsByEndpoint },
            pendingHeldWsCount: this.heldWsDeliveries.size,
        };
    }

    resetMetrics(): void {
        this.metrics = this.createEmptyMetrics();
    }

    // --- Internal Latency, Pause & Fault Helpers ---

    private sampleLatency(baseMs: number, jitterMs: number): number {
        if (baseMs <= 0 && jitterMs <= 0) return 0;
        const jitter = jitterMs > 0 ? Math.floor(this.rng() * (jitterMs + 1)) : 0;
        return Math.max(0, baseMs + jitter);
    }

    private wait(delayMs: number): Promise<void> {
        if (delayMs <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            this.clock.schedule(delayMs, resolve);
        });
    }

    private isWsBlocked(sessionId: string): boolean {
        return (
            !this.profile.online ||
            this.globalWsDisconnected ||
            this.wsDisconnectedSessions.has(sessionId)
        );
    }

    private async runPauseStage(
        stage: MockPauseStage,
        ctx: MockRequestContext,
        result?: unknown,
    ): Promise<void> {
        if (stage === 'beforeExecute') {
            await this.hooks.beforeExecute?.(ctx);
        } else if (stage === 'afterSnapshot') {
            await this.hooks.afterSnapshot?.(ctx, result);
        } else if (stage === 'beforeDeliver') {
            await this.hooks.beforeDeliver?.(ctx, result);
        } else if (stage === 'afterCommit') {
            await this.hooks.afterCommit?.(ctx, result as CommandReceipt);
        }

        for (let i = 0; i < this.scheduledPauses.length; i++) {
            const p = this.scheduledPauses[i];
            if (p.consumed || p.stage !== stage) continue;
            if (!matchesContext(p.matcher, ctx)) continue;
            p.consumed = true;
            this.scheduledPauses.splice(i, 1);
            p.notifyArrived(ctx);
            await p.gatePromise;
            break;
        }
    }

    private consumeInjectedFault(
        ctx: MockRequestContext,
    ): MockRemoteError | 'commit_response_lost' | null {
        for (let i = 0; i < this.injectedFaults.length; i++) {
            const fault = this.injectedFaults[i];
            if (!matchesContext(fault.matcher, ctx)) continue;
            fault.remaining -= 1;
            if (fault.remaining <= 0) {
                this.injectedFaults.splice(i, 1);
            }
            if (fault.error === 'commit_response_lost') {
                return 'commit_response_lost';
            }
            if (fault.error === 'http_503') {
                this.metrics.http503Failures += 1;
                return new MockRemoteError({
                    code: 'http_503',
                    httpStatus: 503,
                    endpoint: ctx.endpoint,
                    message: `Injected 503 Service Unavailable on ${ctx.endpoint}`,
                });
            }
            if (fault.error === 'offline') {
                this.metrics.offlineFailures += 1;
                return new MockRemoteError({
                    code: 'offline',
                    endpoint: ctx.endpoint,
                    message: `Injected offline network failure on ${ctx.endpoint}`,
                });
            }
            return fault.error;
        }
        return null;
    }

    private async runHttpRequest<T>(
        endpoint: MockEndpointName,
        sessionId: string,
        execute: (server: ReferenceChatV2Server) => T,
        options?: { turnId?: string; mode?: string; operationId?: string },
    ): Promise<T> {
        this.metrics.requestsByEndpoint[endpoint] += 1;
        const ctx: MockRequestContext = {
            endpoint,
            sessionId,
            callIndex: this.metrics.requestsByEndpoint[endpoint],
            turnId: options?.turnId,
            mode: options?.mode,
            operationId: options?.operationId,
        };

        const totalDelay = this.sampleLatency(this.profile.baseLatencyMs, this.profile.jitterMs);

        await this.wait(totalDelay);
        await this.runPauseStage('beforeExecute', ctx);

        if (!this.profile.online) {
            this.metrics.offlineFailures += 1;
            throw new MockRemoteError({
                code: 'offline',
                endpoint,
                message: `Network offline during ${endpoint}`,
            });
        }

        const injected = this.consumeInjectedFault(ctx);
        if (injected instanceof MockRemoteError) {
            throw injected;
        }

        const server = this.servers.get(sessionId);
        if (!server) {
            throw new MockRemoteError({
                code: 'session_not_found',
                httpStatus: 404,
                endpoint,
                retryable: false,
                message: `Mock session not found: ${sessionId}`,
            });
        }

        if (endpoint === 'getProcessPage' && this.profile.firstExpand503 && options?.turnId) {
            const key = `${sessionId}::${options.turnId}`;
            if (!this.firstExpandFailedTurns.has(key)) {
                this.firstExpandFailedTurns.add(key);
                this.metrics.http503Failures += 1;
                throw new MockRemoteError({
                    code: 'http_503',
                    httpStatus: 503,
                    endpoint,
                    message: `Simulated first-expand 503 for turn ${options.turnId}`,
                });
            }
        }

        if (this.profile.transient503Remaining > 0) {
            this.profile.transient503Remaining -= 1;
            this.metrics.http503Failures += 1;
            throw new MockRemoteError({
                code: 'http_503',
                httpStatus: 503,
                endpoint,
                message: `Simulated transient 503 on ${endpoint}`,
            });
        }

        if (this.profile.http503Rate > 0 && this.rng() < this.profile.http503Rate) {
            this.metrics.http503Failures += 1;
            throw new MockRemoteError({
                code: 'http_503',
                httpStatus: 503,
                endpoint,
                message: `Simulated random 503 on ${endpoint}`,
            });
        }

        // Execute authoritative server snapshot / command
        const result = execute(server);

        if (endpoint === 'sendCommand') {
            await this.runPauseStage('afterCommit', ctx, result);
        } else {
            await this.runPauseStage('afterSnapshot', ctx, result);
        }

        await this.runPauseStage('beforeDeliver', ctx, result);

        // P1-5: `commit_response_lost` applies STRICTLY when server actually committed (`status === 'applied'`)!
        if (endpoint === 'sendCommand') {
            const receipt = result as unknown as CommandReceipt;
            if (receipt.status === 'applied') {
                let loseResponse = injected === 'commit_response_lost';
                if (
                    !loseResponse &&
                    this.profile.commitResponseLostOncePerOp &&
                    options?.operationId
                ) {
                    const opKey = `${sessionId}::${options.operationId}`;
                    if (!this.lostCommitOperations.has(opKey)) {
                        this.lostCommitOperations.add(opKey);
                        loseResponse = true;
                    }
                } else if (
                    !loseResponse &&
                    this.profile.commitResponseLostRate > 0 &&
                    this.rng() < this.profile.commitResponseLostRate
                ) {
                    loseResponse = true;
                }

                if (loseResponse) {
                    this.metrics.commitResponseLostFailures += 1;
                    throw new MockRemoteError({
                        code: 'commit_response_lost',
                        httpStatus: 504,
                        endpoint,
                        retryable: true,
                        committedOnServer: true,
                        message: `HTTP response lost after server commit for operationId=${options?.operationId ?? 'unknown'}`,
                    });
                }
            }
        }

        return result;
    }

    private shouldDropAck(
        channel: 'v4:main' | 'v4:process',
        sessionId: string,
        turnId?: string,
    ): boolean {
        const specificKey = `${channel}::${sessionId}::${turnId ?? '*'}`;
        const wildcardKey = `${channel}::${sessionId}::*`;
        for (const key of [specificKey, wildcardKey]) {
            const remaining = this.dropNextAckKeys.get(key) ?? 0;
            if (remaining > 0) {
                if (remaining <= 1) {
                    this.dropNextAckKeys.delete(key);
                } else {
                    this.dropNextAckKeys.set(key, remaining - 1);
                }
                return true;
            }
        }
        return false;
    }

    private scheduleWsDelivery(
        channel: 'v4:main' | 'v4:process',
        sessionId: string,
        turnId: string | undefined,
        isAck: boolean,
        deliver: () => void,
    ): void {
        if (this.isWsBlocked(sessionId)) {
            if (!isAck) {
                this.metrics.wsDropped += 1;
            }
            return;
        }

        if (isAck && this.shouldDropAck(channel, sessionId, turnId)) {
            this.metrics.wsDropped += 1;
            return;
        }

        if (!isAck) {
            if (this.profile.wsDropRate > 0 && this.rng() < this.profile.wsDropRate) {
                this.metrics.wsDropped += 1;
                return;
            }

            const shouldReorder =
                this.profile.wsReorderRate > 0 && this.rng() < this.profile.wsReorderRate;
            const shouldDuplicate =
                this.profile.wsDuplicateRate > 0 && this.rng() < this.profile.wsDuplicateRate;

            if (shouldReorder) {
                this.metrics.wsReordered += 1;
                const extraDelay = Math.max(
                    30,
                    this.sampleLatency(
                        this.profile.wsLatencyMs * 2 + 40,
                        this.profile.wsJitterMs * 2 + 80,
                    ),
                );
                let delivered = false;
                const wrapped = () => {
                    if (delivered) return;
                    delivered = true;
                    // P1-5: Always delete from heldWsDeliveries upon firing to prevent closure retention!
                    this.heldWsDeliveries.delete(wrapped);
                    if (!this.isWsBlocked(sessionId)) {
                        this.metrics.wsDelivered += 1;
                        deliver();
                    }
                };
                this.heldWsDeliveries.add(wrapped);
                this.clock.schedule(extraDelay, wrapped);
                if (shouldDuplicate) {
                    this.metrics.wsDuplicated += 1;
                    this.clock.schedule(extraDelay + 15, () => {
                        if (!this.isWsBlocked(sessionId)) {
                            this.metrics.wsDelivered += 1;
                            deliver();
                        }
                    });
                }
                return;
            }

            const delay = this.sampleLatency(this.profile.wsLatencyMs, this.profile.wsJitterMs);
            const runDeliver = () => {
                if (this.isWsBlocked(sessionId)) return;
                this.metrics.wsDelivered += 1;
                deliver();
            };

            if (delay <= 0) {
                runDeliver();
            } else {
                this.clock.schedule(delay, runDeliver);
            }

            if (shouldDuplicate) {
                this.metrics.wsDuplicated += 1;
                this.clock.schedule(delay + 10, runDeliver);
            }
            return;
        }

        const ackDelay = this.sampleLatency(this.profile.wsLatencyMs, 0);
        if (ackDelay <= 0) {
            this.metrics.wsDelivered += 1;
            deliver();
        } else {
            this.clock.schedule(ackDelay, () => {
                if (!this.isWsBlocked(sessionId)) {
                    this.metrics.wsDelivered += 1;
                    deliver();
                }
            });
        }
    }

    // --- Frozen `ChatV2RemoteSource` Interface Implementation ---

    async getMainPage(query: MainPageQuery): Promise<MainPageResponse> {
        return this.runHttpRequest(
            'getMainPage',
            query.sessionId,
            (server) => server.queryMainPage(query),
            { mode: query.mode },
        );
    }

    async getMainChanges(query: MainChangesQuery): Promise<MainChangesResponse> {
        return this.runHttpRequest('getMainChanges', query.sessionId, (server) =>
            server.queryMainChanges(query),
        );
    }

    async getProcessPage(query: ProcessPageQuery): Promise<ProcessPageResponse> {
        return this.runHttpRequest(
            'getProcessPage',
            query.sessionId,
            (server) => server.queryProcessPage(query),
            { turnId: query.turnId, mode: query.mode },
        );
    }

    async getProcessChanges(query: ProcessChangesQuery): Promise<ProcessChangesResponse> {
        return this.runHttpRequest(
            'getProcessChanges',
            query.sessionId,
            (server) => server.queryProcessChanges(query),
            { turnId: query.turnId },
        );
    }

    async getLandmarks(query: LandmarksQuery): Promise<LandmarksResponse> {
        return this.runHttpRequest('getLandmarks', query.sessionId, (server) =>
            server.queryLandmarks(query),
        );
    }

    subscribeMain(
        sessionId: string,
        listener: (event: WsMainEvent) => void,
    ): ChatV2Subscription {
        const server = this.getOrCreateServer(sessionId);
        const subRecord: ActiveMainSub = {
            sessionId,
            listener,
            serverSub: { unsubscribe: () => {} },
            active: true,
        };
        const rawSource = server.createRemoteSource({
            interceptMainWs: (event, deliver) => {
                this.scheduleWsDelivery(
                    'v4:main',
                    sessionId,
                    undefined,
                    event.kind === 'subscribe_ack',
                    () => {
                        if (subRecord.active) {
                            deliver(event);
                        }
                    },
                );
            },
        });
        subRecord.serverSub = rawSource.subscribeMain(sessionId, listener);
        this.activeMainSubs.add(subRecord);

        return {
            unsubscribe: () => {
                if (!subRecord.active) return;
                subRecord.active = false;
                subRecord.serverSub.unsubscribe();
                this.activeMainSubs.delete(subRecord);
            },
        };
    }

    subscribeProcess(
        sessionId: string,
        turnId: string,
        listener: (event: WsProcessEvent) => void,
    ): ChatV2Subscription {
        const server = this.getOrCreateServer(sessionId);
        const subRecord: ActiveProcessSub = {
            sessionId,
            turnId,
            listener,
            serverSub: { unsubscribe: () => {} },
            active: true,
        };
        const rawSource = server.createRemoteSource({
            interceptProcessWs: (event, deliver) => {
                this.scheduleWsDelivery(
                    'v4:process',
                    sessionId,
                    turnId,
                    event.kind === 'subscribe_ack',
                    () => {
                        if (subRecord.active) {
                            deliver(event);
                        }
                    },
                );
            },
        });
        subRecord.serverSub = rawSource.subscribeProcess(sessionId, turnId, listener);
        this.activeProcessSubs.add(subRecord);

        return {
            unsubscribe: () => {
                if (!subRecord.active) return;
                subRecord.active = false;
                subRecord.serverSub.unsubscribe();
                this.activeProcessSubs.delete(subRecord);
            },
        };
    }

    async sendCommand(command: ChatV2Command): Promise<CommandReceipt> {
        return this.runHttpRequest(
            'sendCommand',
            command.sessionId,
            (server) => server.executeCommand(command),
            { operationId: command.operationId },
        );
    }
}
