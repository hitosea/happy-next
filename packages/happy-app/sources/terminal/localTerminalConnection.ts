import { invoke } from '@tauri-apps/api/core';
import {
    TERMINAL_RTC_CHUNK_SIZE,
    TerminalDirectChunkMessageSchema,
    type LocalTerminalClientMessage,
    type LocalTerminalMethod,
    type LocalTerminalServerMessage,
    type TerminalDirectChunkMessage,
    type TerminalFrame,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { getLocalMachineIds, loadLocalMachineIds } from '@/desktop/desktopLocalMachine';
import { isTauriDesktop } from '@/utils/tauri';
import {
    getActiveWebRtcTerminalConnection,
    getWebRtcTerminalConnection,
} from './webrtcTerminalConnection';

export { getWebRtcTerminalConnection };

/** Loopback either answers at once or is not there; anything slower is not worth waiting for. */
const CONNECT_TIMEOUT_MS = 2000;
/** How long a machine whose daemon could not be reached is left on the server path before trying again. */
const RETRY_AFTER_MS = 5000;
const DEFAULT_RPC_TIMEOUT_MS = 30000;

/** Matches WebSocket.OPEN (1) without depending on global WebSocket existing. */
const CHANNEL_OPEN = 1;
const MAX_CHUNKS_PER_MESSAGE = 256;

export const DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS = 15_000;
export const DIRECT_TERMINAL_MAX_IN_FLIGHT_CHUNKS = 8;

export type DirectTerminalRouteKind = 'local' | 'p2p';

/**
 * Minimal bidirectional string channel shared by loopback WebSockets and WebRTC
 * DataChannel adapters so `LocalTerminalConnection` treats both identically.
 */
export interface DirectTerminalChannel {
    readonly readyState: number;
    send(data: string): void;
    close(): void;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: (() => void) | null;
    onerror: ((event?: unknown) => void) | null;
}

export interface LocalTerminalConnectionOptions {
    routeKind?: DirectTerminalRouteKind;
    /** Heartbeat ping interval in ms; defaults to 15s for `'p2p'` and disabled (`0`) for `'local'`. */
    heartbeatIntervalMs?: number;
}

/**
 * The call never left: the direct channel was already gone. Unlike a call
 * that was cut off on its way, this one is safe to send through the server.
 */
export class LocalTerminalUnavailableError extends Error {
    constructor() {
        super('Local terminal connection is closed');
    }
}

interface LocalTerminalEndpoint {
    port: number;
    token: string;
}

interface PendingCall {
    resolve: (result: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface ChunkAssemblyEntry {
    total: number;
    received: number;
    parts: Array<string | undefined>;
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
    if (textEncoder) {
        return textEncoder.encode(text).byteLength;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code <= 0x7f) {
            bytes += 1;
        } else if (code <= 0x7ff) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
    const totalBytes = utf8ByteLength(text);
    if (totalBytes <= maxBytes) {
        return [text];
    }
    if (totalBytes === text.length) {
        const chunks: string[] = [];
        for (let offset = 0; offset < text.length; offset += maxBytes) {
            chunks.push(text.slice(offset, offset + maxBytes));
        }
        return chunks;
    }
    const chunks: string[] = [];
    let start = 0;
    let currentBytes = 0;
    let i = 0;
    while (i < text.length) {
        const code = text.charCodeAt(i);
        let charUnits = 1;
        let charBytes: number;
        if (code <= 0x7f) {
            charBytes = 1;
        } else if (code <= 0x7ff) {
            charBytes = 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                charUnits = 2;
                charBytes = 4;
            } else {
                charBytes = 3;
            }
        } else {
            charBytes = 3;
        }
        if (currentBytes + charBytes > maxBytes && i > start) {
            chunks.push(text.slice(start, i));
            start = i;
            currentBytes = 0;
        }
        currentBytes += charBytes;
        i += charUnits;
    }
    if (start < text.length) {
        chunks.push(text.slice(start));
    }
    return chunks;
}

/**
 * Direct channel to a daemon for its terminals — either a loopback WebSocket
 * (`routeKind = 'local'`) or a WebRTC DataChannel (`routeKind = 'p2p'`).
 *
 * Carries the same encrypted calls and the same frames as the server, so
 * whatever reads them does not care which path they came by. One per machine,
 * shared by every terminal on it; once closed it stays closed and the next
 * request opens a new one.
 */
export class LocalTerminalConnection {
    readonly routeKind: DirectTerminalRouteKind;

    private readonly channel: DirectTerminalChannel;
    private nextId = 1;
    private nextChunkId = 1;
    private readonly pending = new Map<number, PendingCall>();
    private readonly frameHandlers = new Map<string, Set<(frame: TerminalFrame) => void>>();
    private readonly closeListeners = new Set<() => void>();
    private readonly chunkBuffers = new Map<number, ChunkAssemblyEntry>();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private awaitingPong = false;
    private lastActivityAt = Date.now();
    private closed = false;

    constructor(
        private readonly machineId: string,
        socket: DirectTerminalChannel | WebSocket,
        options?: LocalTerminalConnectionOptions,
    ) {
        this.routeKind = options?.routeKind ?? 'local';
        this.channel = socket as DirectTerminalChannel;

        this.channel.onmessage = (event) => {
            this.handleRawMessage(event?.data);
        };
        this.channel.onclose = () => this.handleClose();
        this.channel.onerror = () => this.close();

        const heartbeatIntervalMs =
            options?.heartbeatIntervalMs ??
            (this.routeKind === 'p2p' ? DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS : 0);

        if (heartbeatIntervalMs > 0) {
            this.heartbeatTimer = setInterval(() => {
                if (this.closed || this.channel.readyState !== CHANNEL_OPEN) {
                    this.close();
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
                if (!this.send({ type: 'ping', ts: Date.now() })) {
                    this.close();
                }
            }, heartbeatIntervalMs);

            const timerWithUnref = this.heartbeatTimer as unknown as { unref?: () => void };
            if (typeof timerWithUnref?.unref === 'function') {
                timerWithUnref.unref();
            }
        }
    }

    get isClosed(): boolean {
        return this.closed;
    }

    close(): void {
        if (this.closed) {
            return;
        }
        this.handleClose();
    }

    async rpc<R, A>(method: LocalTerminalMethod, params: A, timeout = DEFAULT_RPC_TIMEOUT_MS): Promise<R> {
        const encrypted = await apiSocket.encryptMachinePayload(this.machineId, params);
        if (this.closed || this.channel.readyState !== CHANNEL_OPEN) {
            throw new LocalTerminalUnavailableError();
        }
        const id = this.nextId++;
        const result = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('Local terminal call timed out'));
            }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            if (!this.send({ type: 'rpc', id, method, params: encrypted })) {
                this.pending.delete(id);
                clearTimeout(timer);
                reject(new LocalTerminalUnavailableError());
            }
        });
        return await apiSocket.decryptMachineRpcResult<R>(this.machineId, result);
    }

    /** Frames of one terminal; the daemon is told only about the first watcher and the last to leave. */
    subscribe(terminalId: string, handler: (frame: TerminalFrame) => void): () => void {
        const handlers = this.frameHandlers.get(terminalId) ?? new Set();
        if (handlers.size === 0) {
            this.send({ type: 'subscribe', terminalId });
        }
        handlers.add(handler);
        this.frameHandlers.set(terminalId, handlers);
        return () => {
            handlers.delete(handler);
            if (handlers.size === 0 && this.frameHandlers.get(terminalId) === handlers) {
                this.frameHandlers.delete(terminalId);
                this.send({ type: 'unsubscribe', terminalId });
            }
        };
    }

    onClose(listener: () => void): () => void {
        this.closeListeners.add(listener);
        return () => {
            this.closeListeners.delete(listener);
        };
    }

    private send(message: LocalTerminalClientMessage): boolean {
        if (this.closed || this.channel.readyState !== CHANNEL_OPEN) {
            return false;
        }
        const serialized = JSON.stringify(message);
        try {
            if (this.routeKind === 'p2p' && utf8ByteLength(serialized) > TERMINAL_RTC_CHUNK_SIZE) {
                const parts = splitUtf8Chunks(serialized, TERMINAL_RTC_CHUNK_SIZE);
                if (parts.length > MAX_CHUNKS_PER_MESSAGE) {
                    return false;
                }
                const id = this.nextChunkId;
                this.nextChunkId = (this.nextChunkId + 1) >>> 0;
                for (let index = 0; index < parts.length; index += 1) {
                    const chunk: TerminalDirectChunkMessage = {
                        type: 'chunk',
                        id,
                        index,
                        total: parts.length,
                        data: parts[index],
                    };
                    this.channel.send(JSON.stringify(chunk));
                }
                return true;
            }
            this.channel.send(serialized);
            return true;
        } catch {
            return false;
        }
    }

    private handleRawMessage(raw: unknown): void {
        if (this.closed) {
            return;
        }
        this.lastActivityAt = Date.now();

        let parsed: unknown;
        try {
            parsed = JSON.parse(typeof raw === 'string' ? raw : String(raw));
        } catch {
            return;
        }
        if (!parsed || typeof parsed !== 'object') {
            return;
        }
        if ((parsed as { type?: unknown }).type === 'chunk') {
            this.handleChunkMessage(parsed);
            return;
        }
        this.handleMessage(parsed as LocalTerminalServerMessage);
    }

    private handleChunkMessage(parsed: unknown): void {
        const result = TerminalDirectChunkMessageSchema.safeParse(parsed);
        if (!result.success) {
            return;
        }
        const chunk = result.data;
        if (chunk.index >= chunk.total) {
            return;
        }

        let entry = this.chunkBuffers.get(chunk.id);
        if (!entry || entry.total !== chunk.total) {
            if (!entry && this.chunkBuffers.size >= DIRECT_TERMINAL_MAX_IN_FLIGHT_CHUNKS) {
                const oldestId = this.chunkBuffers.keys().next().value;
                if (oldestId !== undefined) {
                    this.chunkBuffers.delete(oldestId);
                }
            }
            entry = {
                total: chunk.total,
                received: 0,
                parts: new Array<string | undefined>(chunk.total),
            };
            this.chunkBuffers.set(chunk.id, entry);
        }

        if (entry.parts[chunk.index] === undefined) {
            entry.parts[chunk.index] = chunk.data;
            entry.received += 1;
        }

        if (entry.received !== entry.total) {
            return;
        }

        this.chunkBuffers.delete(chunk.id);
        const assembledRaw = entry.parts.join('');

        let assembled: unknown;
        try {
            assembled = JSON.parse(assembledRaw);
        } catch {
            return;
        }
        if (!assembled || typeof assembled !== 'object') {
            return;
        }
        if ((assembled as { type?: unknown }).type === 'chunk') {
            return;
        }
        this.handleMessage(assembled as LocalTerminalServerMessage);
    }

    private handleMessage(message: LocalTerminalServerMessage): void {
        if (message.type === 'pong') {
            this.awaitingPong = false;
            return;
        }
        if (message.type === 'frame') {
            for (const handler of [...(this.frameHandlers.get(message.frame.terminalId) ?? [])]) {
                handler(message.frame);
            }
            return;
        }
        if (message.type !== 'rpc-result') {
            return;
        }
        const call = this.pending.get(message.id);
        if (!call) {
            return;
        }
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if ('error' in message) {
            call.reject(new Error(message.error));
            return;
        }
        call.resolve(message.result);
    }

    private handleClose(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;

        if (this.heartbeatTimer !== null) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        this.chunkBuffers.clear();

        this.channel.onmessage = null;
        this.channel.onclose = null;
        this.channel.onerror = null;
        try {
            this.channel.close();
        } catch {
            // Ignore channel close errors during teardown.
        }

        // Sent, and maybe run: the daemon may have acted on these before it went
        // away, so they fail rather than being sent a second time elsewhere.
        for (const call of this.pending.values()) {
            clearTimeout(call.timer);
            call.reject(new Error('Local terminal connection closed'));
        }
        this.pending.clear();
        for (const listener of [...this.closeListeners]) {
            listener();
        }
    }
}

async function openConnection(machineId: string): Promise<LocalTerminalConnection | null> {
    await loadLocalMachineIds();
    if (!getLocalMachineIds().has(machineId)) {
        return null;
    }
    const endpoint = await invoke<LocalTerminalEndpoint | null>('get_local_terminal_endpoint', { machineId })
        .catch(() => null);
    if (!endpoint) {
        return null;
    }
    const socket = new WebSocket(
        `ws://127.0.0.1:${endpoint.port}/terminal?token=${encodeURIComponent(endpoint.token)}`,
    );
    const opened = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS);
        socket.onopen = () => {
            clearTimeout(timer);
            resolve(true);
        };
        socket.onerror = () => {
            clearTimeout(timer);
            resolve(false);
        };
    });
    if (!opened) {
        socket.close();
        return null;
    }
    return new LocalTerminalConnection(machineId, socket);
}

const connections = new Map<string, Promise<LocalTerminalConnection | null>>();
const activeLoopbackConnections = new Map<string, LocalTerminalConnection>();
const lastFailure = new Map<string, number>();

/**
 * Synchronously returns the currently open loopback or WebRTC P2P direct
 * connection for `machineId`, or `null` when none is ready.
 */
export function getActiveDirectTerminalConnection(machineId: string): LocalTerminalConnection | null {
    const loopback = activeLoopbackConnections.get(machineId);
    if (loopback) {
        if (!loopback.isClosed) {
            return loopback;
        }
        activeLoopbackConnections.delete(machineId);
    }
    const p2p = getActiveWebRtcTerminalConnection(machineId);
    if (p2p && !p2p.isClosed) {
        return p2p;
    }
    return null;
}

/**
 * The loopback connection to `machineId`'s daemon, or null when there is none
 * to be had: off the desktop app, for a machine elsewhere, or a daemon that is
 * not running or is too old to offer one. Null means "use the server".
 *
 * A machine that just failed is not tried again for a few seconds, so a
 * terminal falling back does not knock on a closed port with every call.
 */
export function getLocalTerminalConnection(machineId: string): Promise<LocalTerminalConnection | null> {
    if (!isTauriDesktop()) {
        return Promise.resolve(null);
    }
    const existing = connections.get(machineId);
    if (existing) {
        return existing;
    }
    if (Date.now() - (lastFailure.get(machineId) ?? -Infinity) < RETRY_AFTER_MS) {
        return Promise.resolve(null);
    }
    const connecting: Promise<LocalTerminalConnection | null> = openConnection(machineId)
        .catch(() => null)
        .then((connection) => {
            if (!connection) {
                connections.delete(machineId);
                lastFailure.set(machineId, Date.now());
                return null;
            }
            activeLoopbackConnections.set(machineId, connection);
            connection.onClose(() => {
                if (connections.get(machineId) === connecting) {
                    connections.delete(machineId);
                }
                if (activeLoopbackConnections.get(machineId) === connection) {
                    activeLoopbackConnections.delete(machineId);
                }
            });
            return connection;
        });
    connections.set(machineId, connecting);
    return connecting;
}

/**
 * A terminal call to a machine, using an already-open direct channel (loopback
 * or WebRTC P2P) or Tauri loopback when available, and falling back to the
 * server otherwise without blocking on a cold WebRTC handshake.
 *
 * Falls back only when the call never left. One cut off on its way may already
 * have run, and sending a `terminal-spawn` twice would start two shells.
 */
export async function terminalRPC<R, A>(
    machineId: string,
    method: LocalTerminalMethod,
    params: A,
    timeout = DEFAULT_RPC_TIMEOUT_MS,
): Promise<R> {
    const direct = getActiveDirectTerminalConnection(machineId) ?? await getLocalTerminalConnection(machineId);
    if (direct) {
        try {
            return await direct.rpc<R, A>(method, params, timeout);
        } catch (error) {
            if (!(error instanceof LocalTerminalUnavailableError)) {
                throw error;
            }
        }
    }
    return await apiSocket.machineRPC<R, A>(machineId, method, params, timeout);
}
