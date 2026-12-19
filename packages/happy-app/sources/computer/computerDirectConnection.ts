import type {
    ComputerDirectStreamClientMessage,
    ComputerDirectStreamEndpoint,
    ComputerDirectStreamServerMessage,
    ComputerRelayedFrame,
    ComputerStreamQualityPreset,
    ComputerStreamTarget,
} from 'happy-wire';

export const DIRECT_CONNECT_TIMEOUT_MS = 800;
export const DIRECT_CONNECT_COOLDOWN_MS = 10_000;
export const DIRECT_HEARTBEAT_INTERVAL_MS = 15_000;

const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

export type ComputerStreamRoute = 'direct' | 'relay';

export type DirectComputerRouteKind = 'ws' | 'webrtc';

export interface DirectComputerTransport {
    readonly machineId: string;
    readonly token: string;
    readonly routeKind: DirectComputerRouteKind;
    isOpen(): boolean;
    subscribeTarget(targetKey: string, handlers: DirectSubscribeTargetHandlers): () => void;
    updateSubscription(
        targetKey: string,
        options: {
            target?: ComputerStreamTarget;
            quality?: ComputerStreamQualityPreset;
        },
    ): boolean;
    sendInput(targetKey: string, encryptedPayload: string): boolean;
    onDisconnect(listener: () => void): () => void;
    close(): void;
}

export interface DirectWebSocketLike {
    readonly readyState: number;
    onopen: ((event?: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onerror: ((event?: unknown) => void) | null;
    onclose: ((event?: unknown) => void) | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export type DirectWebSocketConstructor = new (url: string) => DirectWebSocketLike;

export interface DirectSubscribeTargetHandlers {
    onFrame: (frame: ComputerRelayedFrame) => void;
    onSubscribed?: (
        result: Extract<ComputerDirectStreamServerMessage, { type: 'subscribed' }>,
    ) => void;
    /** Optional stream target descriptor forwarded in the subscribe message. */
    target?: ComputerStreamTarget;
    /** Optional quality preset forwarded in the subscribe message. */
    quality?: ComputerStreamQualityPreset;
}

export interface ConnectDirectComputerSocketOptions {
    timeoutMs?: number;
    cooldownMs?: number;
    heartbeatIntervalMs?: number;
    pageProtocol?: string;
    isTauri?: boolean;
    WebSocketImpl?: DirectWebSocketConstructor;
}

function detectTauriRuntime(): boolean {
    return (
        typeof window !== 'undefined' &&
        (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !==
            undefined
    );
}

function detectPageProtocol(): string | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    const protocol = window.location?.protocol;
    return typeof protocol === 'string' && protocol.length > 0 ? protocol : undefined;
}

function isLoopbackHost(hostname: string): boolean {
    const normalized = hostname.trim().toLowerCase();
    return (
        normalized === '127.0.0.1' ||
        normalized === 'localhost' ||
        normalized === '::1' ||
        normalized === '[::1]' ||
        normalized.endsWith('.localhost')
    );
}

/**
 * Filters candidate direct WebSocket URLs according to browser Mixed Content rules:
 * - In Tauri desktop (`isTauri`) or non-HTTPS contexts (`http:`, native, etc.), all valid
 *   `ws://` and `wss://` candidate URLs (loopback + LAN IPv4) are kept.
 * - In an `https:` browser page, non-loopback plaintext `ws://` URLs are filtered out to
 *   prevent Mixed Content errors and wasted waits, keeping only `wss://` and loopback `ws://`
 *   (`127.0.0.1`, `localhost`, `[::1]`).
 */
export function filterReachableDirectUrls(
    urls: readonly string[],
    pageProtocol?: string,
    isTauri?: boolean,
): string[] {
    if (!Array.isArray(urls) || urls.length === 0) {
        return [];
    }

    const resolvedIsTauri = isTauri ?? detectTauriRuntime();
    const resolvedProtocol = (pageProtocol ?? detectPageProtocol())?.toLowerCase();
    const isHttpsBrowser = !resolvedIsTauri && resolvedProtocol === 'https:';

    const seen = new Set<string>();
    const result: string[] = [];

    for (const raw of urls) {
        if (typeof raw !== 'string') {
            continue;
        }
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) {
            continue;
        }
        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            continue;
        }

        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
            continue;
        }

        if (parsed.protocol === 'ws:' && isHttpsBrowser && !isLoopbackHost(parsed.hostname)) {
            continue;
        }

        seen.add(trimmed);
        result.push(trimmed);
    }

    return result;
}

/**
 * Appends the ephemeral daemon direct-stream bearer token to a candidate WebSocket URL.
 */
export function buildAuthenticatedDirectUrl(rawUrl: string, token: string): string {
    const separator = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${separator}token=${encodeURIComponent(token)}`;
}

function areEndpointsEqual(
    a: ComputerDirectStreamEndpoint | undefined,
    b: ComputerDirectStreamEndpoint | null,
): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (
        a.token !== b.token ||
        a.version !== b.version ||
        Boolean(a.webrtc) !== Boolean(b.webrtc) ||
        a.urls.length !== b.urls.length
    ) {
        return false;
    }
    for (let i = 0; i < a.urls.length; i += 1) {
        if (a.urls[i] !== b.urls[i]) {
            return false;
        }
    }
    return true;
}

function normalizeEndpoint(
    endpoint: ComputerDirectStreamEndpoint | null | undefined,
): ComputerDirectStreamEndpoint | null {
    if (!endpoint || typeof endpoint !== 'object') {
        return null;
    }
    const token = typeof endpoint.token === 'string' ? endpoint.token.trim() : '';
    const urls = Array.isArray(endpoint.urls)
        ? endpoint.urls.map((u) => (typeof u === 'string' ? u.trim() : '')).filter(Boolean)
        : [];
    const webrtc = typeof endpoint.webrtc === 'boolean' ? endpoint.webrtc : undefined;
    if (!token || (urls.length === 0 && webrtc !== true)) {
        return null;
    }
    return {
        urls,
        token,
        version: typeof endpoint.version === 'number' && endpoint.version > 0 ? endpoint.version : 1,
        ...(webrtc !== undefined ? { webrtc } : {}),
    };
}

/**
 * Single-machine multiplexed direct WebSocket connection to a daemon's local/LAN
 * computer stream server. Supports multiple desktop target subscriptions, low-latency E2EE
 * input forwarding, heartbeat ping/pong, and clean disconnect notifications.
 */
export class DirectComputerSocket implements DirectComputerTransport {
    readonly machineId: string;
    readonly url: string;
    readonly token: string;
    readonly routeKind = 'ws' as const;

    private readonly ws: DirectWebSocketLike;
    private readonly onClosedInternal: () => void;
    private readonly frameListeners = new Map<string, Set<(frame: ComputerRelayedFrame) => void>>();
    private readonly subscribedListeners = new Map<
        string,
        Set<(result: Extract<ComputerDirectStreamServerMessage, { type: 'subscribed' }>) => void>
    >();
    private readonly disconnectListeners = new Set<() => void>();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private awaitingPong = false;
    private lastActivityAt = Date.now();
    private closed = false;

    constructor(
        machineId: string,
        url: string,
        token: string,
        ws: DirectWebSocketLike,
        onClosedInternal: () => void,
        heartbeatIntervalMs: number = DIRECT_HEARTBEAT_INTERVAL_MS,
    ) {
        this.machineId = machineId;
        this.url = url;
        this.token = token;
        this.ws = ws;
        this.onClosedInternal = onClosedInternal;

        this.ws.onopen = null;
        this.ws.onmessage = (event) => {
            this.handleMessage(event?.data);
        };
        this.ws.onerror = () => {
            if (this.ws.readyState !== WS_OPEN) {
                this.handleDisconnect();
            }
        };
        this.ws.onclose = () => {
            this.handleDisconnect();
        };

        if (heartbeatIntervalMs > 0) {
            this.heartbeatTimer = setInterval(() => {
                if (this.closed || !this.isOpen()) {
                    this.handleDisconnect();
                    return;
                }
                if (
                    this.awaitingPong &&
                    Date.now() - this.lastActivityAt >= heartbeatIntervalMs
                ) {
                    this.close();
                    return;
                }
                this.awaitingPong = true;
                if (!this.sendPing()) {
                    this.close();
                }
            }, heartbeatIntervalMs);

            const timerWithUnref = this.heartbeatTimer as unknown as { unref?: () => void };
            if (typeof timerWithUnref?.unref === 'function') {
                timerWithUnref.unref();
            }
        }
    }

    isOpen(): boolean {
        return !this.closed && this.ws.readyState === WS_OPEN;
    }

    subscribeTarget(targetKey: string, handlers: DirectSubscribeTargetHandlers): () => void {
        let frameSet = this.frameListeners.get(targetKey);
        if (!frameSet) {
            frameSet = new Set();
            this.frameListeners.set(targetKey, frameSet);
        }
        frameSet.add(handlers.onFrame);

        if (handlers.onSubscribed) {
            let subSet = this.subscribedListeners.get(targetKey);
            if (!subSet) {
                subSet = new Set();
                this.subscribedListeners.set(targetKey, subSet);
            }
            subSet.add(handlers.onSubscribed);
        }

        if (this.isOpen()) {
            this.updateSubscription(targetKey, handlers);
        }

        let unsubscribed = false;
        return () => {
            if (unsubscribed) {
                return;
            }
            unsubscribed = true;

            const currentFrames = this.frameListeners.get(targetKey);
            if (currentFrames) {
                currentFrames.delete(handlers.onFrame);
                if (currentFrames.size === 0) {
                    this.frameListeners.delete(targetKey);
                    if (this.isOpen()) {
                        this.sendMessage({ type: 'unsubscribe', targetKey });
                    }
                }
            }

            if (handlers.onSubscribed) {
                const currentSubs = this.subscribedListeners.get(targetKey);
                if (currentSubs) {
                    currentSubs.delete(handlers.onSubscribed);
                    if (currentSubs.size === 0) {
                        this.subscribedListeners.delete(targetKey);
                    }
                }
            }
        };
    }

    /**
     * Backwards-compatible alias for {@link subscribeTarget} mirroring the emulator transport API.
     */
    subscribeDevice(targetKey: string, handlers: DirectSubscribeTargetHandlers): () => void {
        return this.subscribeTarget(targetKey, handlers);
    }

    /**
     * Re-sends a subscribe message for an existing target subscription so stream
     * options such as quality can be updated in place without reconnecting.
     */
    updateSubscription(
        targetKey: string,
        options: {
            target?: ComputerStreamTarget;
            quality?: ComputerStreamQualityPreset;
        },
    ): boolean {
        const message: ComputerDirectStreamClientMessage = {
            type: 'subscribe',
            targetKey,
            ...(options.target ? { target: options.target } : {}),
            ...(options.quality ? { quality: options.quality } : {}),
        };
        return this.sendMessage(message);
    }

    sendInput(targetKey: string, encryptedPayload: string): boolean {
        if (!this.isOpen()) {
            return false;
        }
        return this.sendMessage({
            type: 'input',
            targetKey,
            payload: encryptedPayload,
        });
    }

    sendPing(ts: number = Date.now()): boolean {
        if (!this.isOpen()) {
            return false;
        }
        return this.sendMessage({ type: 'ping', ts });
    }

    onDisconnect(listener: () => void): () => void {
        if (this.closed) {
            return () => {};
        }
        this.disconnectListeners.add(listener);
        return () => {
            this.disconnectListeners.delete(listener);
        };
    }

    close(): void {
        if (this.closed) {
            return;
        }
        try {
            if (this.ws.readyState !== WS_CLOSING && this.ws.readyState !== WS_CLOSED) {
                this.ws.close();
            }
        } catch {
            // Ignore close errors during teardown.
        }
        this.handleDisconnect();
    }

    private sendMessage(message: ComputerDirectStreamClientMessage): boolean {
        if (!this.isOpen()) {
            return false;
        }
        try {
            this.ws.send(JSON.stringify(message));
            return true;
        } catch {
            return false;
        }
    }

    private handleMessage(raw: unknown): void {
        if (this.closed || typeof raw !== 'string') {
            return;
        }
        this.lastActivityAt = Date.now();

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return;
        }
        if (!parsed || typeof parsed !== 'object') {
            return;
        }

        const msg = parsed as Partial<ComputerDirectStreamServerMessage>;
        if (msg.type === 'pong') {
            this.awaitingPong = false;
            return;
        }

        if (msg.type === 'frame') {
            const rawFrame = (msg as { frame?: Partial<ComputerRelayedFrame> }).frame;
            if (
                !rawFrame ||
                typeof rawFrame.targetKey !== 'string' ||
                typeof rawFrame.payload !== 'string' ||
                typeof rawFrame.seq !== 'number' ||
                (rawFrame.codec !== 'h264' && rawFrame.codec !== 'jpeg')
            ) {
                return;
            }
            const frame: ComputerRelayedFrame = {
                machineId:
                    typeof rawFrame.machineId === 'string' && rawFrame.machineId.length > 0
                        ? rawFrame.machineId
                        : this.machineId,
                targetKey: rawFrame.targetKey,
                seq: rawFrame.seq,
                codec: rawFrame.codec,
                keyFrame: rawFrame.keyFrame,
                config: rawFrame.config,
                payload: rawFrame.payload,
            };
            const listeners = this.frameListeners.get(frame.targetKey);
            if (!listeners || listeners.size === 0) {
                return;
            }
            for (const listener of [...listeners]) {
                try {
                    listener(frame);
                } catch {
                    // Isolate listener errors from sibling subscribers.
                }
            }
            return;
        }

        if (msg.type === 'subscribed') {
            const subMsg = msg as Partial<
                Extract<ComputerDirectStreamServerMessage, { type: 'subscribed' }>
            >;
            if (typeof subMsg.targetKey !== 'string' || typeof subMsg.ok !== 'boolean') {
                return;
            }
            const normalized: Extract<
                ComputerDirectStreamServerMessage,
                { type: 'subscribed' }
            > = {
                type: 'subscribed',
                targetKey: subMsg.targetKey,
                ok: subMsg.ok,
                quality: subMsg.quality,
                error: typeof subMsg.error === 'string' ? subMsg.error : undefined,
            };
            const listeners = this.subscribedListeners.get(normalized.targetKey);
            if (!listeners || listeners.size === 0) {
                return;
            }
            for (const listener of [...listeners]) {
                try {
                    listener(normalized);
                } catch {
                    // Isolate listener errors.
                }
            }
        }
    }

    private handleDisconnect(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;

        if (this.heartbeatTimer !== null) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }

        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;

        this.onClosedInternal();

        const listeners = [...this.disconnectListeners];
        this.disconnectListeners.clear();
        this.frameListeners.clear();
        this.subscribedListeners.clear();

        for (const listener of listeners) {
            try {
                listener();
            } catch {
                // Keep cleanup resilient.
            }
        }
    }
}

// ─── Per-Machine Direct Stream Endpoint & Connection Registry ──

type DirectStreamEndpointChangeListener = (
    machineId: string,
    next: ComputerDirectStreamEndpoint | null,
    prev: ComputerDirectStreamEndpoint | undefined,
) => void;

const endpointsByMachine = new Map<string, ComputerDirectStreamEndpoint>();
const activeSocketsByMachine = new Map<string, DirectComputerSocket>();
const pendingConnectsByMachine = new Map<string, Promise<DirectComputerSocket | null>>();
const cooldownUntilByMachine = new Map<string, number>();
const endpointChangeListeners = new Set<DirectStreamEndpointChangeListener>();

export function onMachineDirectStreamEndpointChange(
    listener: DirectStreamEndpointChangeListener,
): () => void {
    endpointChangeListeners.add(listener);
    return () => {
        endpointChangeListeners.delete(listener);
    };
}

function notifyEndpointChange(
    machineId: string,
    next: ComputerDirectStreamEndpoint | null,
    prev: ComputerDirectStreamEndpoint | undefined,
): void {
    for (const listener of [...endpointChangeListeners]) {
        try {
            listener(machineId, next, prev);
        } catch {
            // Isolate endpoint observer errors.
        }
    }
}

export function updateMachineDirectStreamEndpoint(
    machineId: string,
    endpoint: ComputerDirectStreamEndpoint | null | undefined,
): void {
    const normalized = normalizeEndpoint(endpoint);
    const prev = endpointsByMachine.get(machineId);

    if (areEndpointsEqual(prev, normalized)) {
        return;
    }

    cooldownUntilByMachine.delete(machineId);

    if (!normalized) {
        endpointsByMachine.delete(machineId);
        const existing = activeSocketsByMachine.get(machineId);
        if (existing) {
            existing.close();
        }
        notifyEndpointChange(machineId, null, prev);
        return;
    }

    endpointsByMachine.set(machineId, normalized);

    const existing = activeSocketsByMachine.get(machineId);
    if (existing && existing.token !== normalized.token) {
        existing.close();
    }
    notifyEndpointChange(machineId, normalized, prev);
}

export function getMachineDirectStreamEndpoint(
    machineId: string,
): ComputerDirectStreamEndpoint | null {
    return endpointsByMachine.get(machineId) ?? null;
}

export function getActiveDirectComputerSocket(machineId: string): DirectComputerSocket | null {
    const socket = activeSocketsByMachine.get(machineId);
    if (!socket) {
        return null;
    }
    if (!socket.isOpen()) {
        activeSocketsByMachine.delete(machineId);
        return null;
    }
    return socket;
}

export function hasReachableDirectStreamCandidate(
    machineId: string,
    options?: { pageProtocol?: string; isTauri?: boolean; now?: number },
): boolean {
    if (getActiveDirectComputerSocket(machineId)) {
        return true;
    }
    const endpoint = endpointsByMachine.get(machineId);
    if (!endpoint) {
        return false;
    }
    const now = options?.now ?? Date.now();
    const cooldownUntil = cooldownUntilByMachine.get(machineId);
    if (cooldownUntil !== undefined && now < cooldownUntil) {
        return false;
    }
    const candidates = filterReachableDirectUrls(
        endpoint.urls,
        options?.pageProtocol,
        options?.isTauri,
    );
    return candidates.length > 0;
}

function closeRacingSocket(ws: DirectWebSocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = () => {};
    try {
        if (ws.readyState !== WS_CLOSING && ws.readyState !== WS_CLOSED) {
            ws.close();
        }
    } catch {
        // Ignore close errors on aborted candidates.
    }
}

/**
 * Connects (or reuses an existing open) direct WebSocket to `machineId` by racing all
 * browser-compatible candidate URLs concurrently within `DIRECT_CONNECT_TIMEOUT_MS`.
 * Returns `null` on failure/timeout and applies a short cooldown before probing again.
 */
export function connectDirectComputerSocket(
    machineId: string,
    options?: ConnectDirectComputerSocketOptions,
): Promise<DirectComputerSocket | null> {
    const existing = getActiveDirectComputerSocket(machineId);
    if (existing) {
        return Promise.resolve(existing);
    }

    const inFlight = pendingConnectsByMachine.get(machineId);
    if (inFlight) {
        return inFlight;
    }

    const endpoint = endpointsByMachine.get(machineId);
    if (!endpoint) {
        return Promise.resolve(null);
    }

    const cooldownUntil = cooldownUntilByMachine.get(machineId);
    if (cooldownUntil !== undefined && Date.now() < cooldownUntil) {
        return Promise.resolve(null);
    }

    const candidates = filterReachableDirectUrls(
        endpoint.urls,
        options?.pageProtocol,
        options?.isTauri,
    );
    if (candidates.length === 0) {
        return Promise.resolve(null);
    }

    const WsCtor =
        options?.WebSocketImpl ??
        (typeof globalThis.WebSocket === 'function'
            ? (globalThis.WebSocket as unknown as DirectWebSocketConstructor)
            : null);
    if (!WsCtor) {
        return Promise.resolve(null);
    }

    const timeoutMs = options?.timeoutMs ?? DIRECT_CONNECT_TIMEOUT_MS;
    const cooldownMs = options?.cooldownMs ?? DIRECT_CONNECT_COOLDOWN_MS;
    const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? DIRECT_HEARTBEAT_INTERVAL_MS;

    const promise = new Promise<DirectComputerSocket | null>((resolve) => {
        let settled = false;
        let remaining = candidates.length;
        const racingSockets: DirectWebSocketLike[] = [];

        const finishFailure = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            for (const ws of racingSockets) {
                closeRacingSocket(ws);
            }
            if (cooldownMs > 0) {
                cooldownUntilByMachine.set(machineId, Date.now() + cooldownMs);
            }
            resolve(null);
        };

        const timer = setTimeout(finishFailure, timeoutMs);

        for (const candidateUrl of candidates) {
            let ws: DirectWebSocketLike;
            try {
                ws = new WsCtor(buildAuthenticatedDirectUrl(candidateUrl, endpoint.token));
            } catch {
                remaining -= 1;
                if (remaining === 0) {
                    finishFailure();
                }
                continue;
            }

            racingSockets.push(ws);
            let candidateFailed = false;

            const markCandidateFailed = () => {
                if (settled || candidateFailed) {
                    return;
                }
                candidateFailed = true;
                closeRacingSocket(ws);
                remaining -= 1;
                if (remaining === 0) {
                    finishFailure();
                }
            };

            ws.onopen = () => {
                if (settled) {
                    closeRacingSocket(ws);
                    return;
                }
                settled = true;
                clearTimeout(timer);

                for (const other of racingSockets) {
                    if (other !== ws) {
                        closeRacingSocket(other);
                    }
                }

                const latestEndpoint = endpointsByMachine.get(machineId);
                if (!latestEndpoint || latestEndpoint.token !== endpoint.token) {
                    closeRacingSocket(ws);
                    resolve(null);
                    return;
                }

                const directSocket = new DirectComputerSocket(
                    machineId,
                    candidateUrl,
                    endpoint.token,
                    ws,
                    () => {
                        if (activeSocketsByMachine.get(machineId) === directSocket) {
                            activeSocketsByMachine.delete(machineId);
                        }
                    },
                    heartbeatIntervalMs,
                );
                activeSocketsByMachine.set(machineId, directSocket);
                cooldownUntilByMachine.delete(machineId);
                resolve(directSocket);
            };

            ws.onerror = markCandidateFailed;
            ws.onclose = markCandidateFailed;
        }
    }).finally(() => {
        if (pendingConnectsByMachine.get(machineId) === promise) {
            pendingConnectsByMachine.delete(machineId);
        }
    });

    pendingConnectsByMachine.set(machineId, promise);
    return promise;
}

/**
 * Resets all cached endpoints, active sockets, and cooldown timers. Intended for unit tests.
 */
export function resetDirectComputerConnectionsForTests(): void {
    for (const socket of [...activeSocketsByMachine.values()]) {
        socket.close();
    }
    activeSocketsByMachine.clear();
    endpointsByMachine.clear();
    pendingConnectsByMachine.clear();
    cooldownUntilByMachine.clear();
}
