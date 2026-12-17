import type {
    LocalTerminalMethod,
    TerminalFrameBody,
    TerminalRelayedFrame,
    TerminalAttachResponse,
    TerminalOkResponse,
    TerminalInputRequest,
    TerminalResizeRequest,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { storage } from '@/sync/storage';
import { subscribeTerminalFrames } from './terminalFrameRelay';
import { getLocalTerminalConnection, type LocalTerminalConnection } from './localTerminalConnection';
import {
    getActiveWebRtcTerminalConnection,
    getWebRtcTerminalConnection,
} from './webrtcTerminalConnection';
import { setTerminalRoute, type TerminalRoute } from './terminalRoute';
import { isTauriDesktop } from '@/utils/tauri';
import { createNativeHeadlessTerminal, type TerminalViewportState } from './headlessTerminalState';
import type { TerminalMirror } from './terminalMirror';

export interface TerminalStreamStatus {
    attaching: boolean;
    error: string | null;
    /**
     * The daemon this terminal lives on is not connected.
     *
     * The screen holds whatever the last frame left and nothing more is coming,
     * but the shell behind it is still running — so this is a wait rather than
     * a loss, and the screen is worth reading in the meantime.
     */
    offline: boolean;
}

/**
 * Whether the machine behind a terminal is connected.
 *
 * A machine's flag is absent until the first activity update arrives, and
 * absent is not offline: only an explicit false is the server saying the daemon
 * went away, and anything looser would announce an outage it cannot know about.
 */
function machineIsConnected(machineId: string): boolean {
    return storage.getState().machines[machineId]?.active !== false;
}

/**
 * Calls back when a machine's connection state changes.
 *
 * The app and the daemon reach the server over connections that fail
 * independently, so the daemon restarting disturbs nothing this screen could
 * notice on its own socket. The server broadcasts the machine's comings and
 * goings to the app instead, and the app keeps them on the machine — which is
 * what this reads.
 */
function watchMachineConnection(
    machineId: string,
    listener: (connected: boolean) => void,
): () => void {
    let connected = machineIsConnected(machineId);
    return storage.subscribe(() => {
        const next = machineIsConnected(machineId);
        if (next !== connected) {
            connected = next;
            listener(next);
        }
    });
}

/** How often a terminal on the server path checks whether its daemon can be reached directly again. */
const LOCAL_RETRY_INTERVAL_MS = 10000;
/** How often a terminal on the server path attempts to upgrade to a WebRTC P2P direct channel. */
const WEBRTC_RETRY_INTERVAL_MS = 15000;

/** The loopback line a terminal is on, with what to undo when it leaves it. */
interface LocalRoute {
    connection: LocalTerminalConnection;
    release: () => void;
}

export interface TerminalStreamOptions {
    machineId: string;
    terminalId: string;
    size: { rows: number; cols: number };
    /**
     * A mirror that something else displays, in place of the headless one the stream would
     * make for itself. The caller owns it — it outlives snapshots, which reset it rather than
     * replace it, and `dispose` leaves it alone.
     */
    mirror?: TerminalMirror;
    /** Called with a fresh screen whenever the mirror changes. Not called for a `mirror` with no grid. */
    onViewport: (state: TerminalViewportState) => void;
    onStatus: (status: TerminalStreamStatus) => void;
    onTitle: (title: string | undefined) => void;
    onExit: (info: { exitCode: number | null; signal: number | null }) => void;
}

/**
 * One attached terminal: the socket subscription, the local screen mirror, and
 * the sequencing that keeps the two honest.
 *
 * The server relays raw terminal output, so the client has to run an emulator
 * of its own — there is no "here is the current screen, now apply these deltas"
 * shortcut that survives a reconnect. The mirror is seeded by replaying an
 * ANSI rendering of the daemon's screen (see the snapshot frame) and then fed
 * every delta that follows.
 */
export class TerminalStream {
    private mirror: TerminalMirror;
    private size: { rows: number; cols: number };
    private unsubscribeFrame: (() => void) | null = null;
    private unsubscribeReconnect: (() => void) | null = null;
    private unsubscribeMachine: (() => void) | null = null;
    /**
     * Set while the daemon is reached over loopback. Calls and frames then skip
     * the server entirely, and what the server says about the machine — its
     * reconnects, its view of whether the daemon is online — stops mattering.
     */
    private local: LocalRoute | null = null;
    /** This client's socket is subscribed to the relay for this terminal. */
    private serverSubscribed = false;
    private localRetryTimer: ReturnType<typeof setInterval> | null = null;
    private webrtcRetryTimer: ReturnType<typeof setInterval> | null = null;
    private upgradingWebRtc = false;
    private disposed = false;
    private status: TerminalStreamStatus = { attaching: true, error: null, offline: false };
    /**
     * The revision of the snapshot the mirror currently reflects. Deltas at or
     * below it are already folded into that screen and must be dropped, or a
     * frame that raced the attach would be applied twice.
     */
    private baselineRevision = -1;
    private lastAppliedRevision = -1;
    /** Frames that arrived before the snapshot, held so they can be discarded. */
    private sawSnapshot = false;
    /**
     * Frames are applied one at a time, in the order the socket delivered them.
     * Decryption is async and does not finish in the order it started, so
     * applying each frame as soon as it decrypted would see holes that are not
     * there and let an older snapshot overwrite a newer one.
     */
    private frameQueue: Promise<void> = Promise.resolve();
    /** A re-attach to fill a hole is in flight; further holes wait for its snapshot. */
    private resyncing = false;
    /** Keystrokes typed while the previous batch was still on its way to the daemon. */
    private pendingInput = '';
    private sendingInput = false;

    constructor(private readonly options: TerminalStreamOptions) {
        this.size = options.size;
        this.mirror = options.mirror ?? createNativeHeadlessTerminal({
            rows: options.size.rows,
            cols: options.size.cols,
        });
    }

    start(): void {
        // A machine that is already away when the screen opens never changes
        // state, so nothing would report it. The attach below still runs — a
        // stale flag must not be able to leave a terminal permanently blank.
        this.setStatus({
            attaching: true,
            error: null,
            offline: !machineIsConnected(this.options.machineId),
        });

        this.unsubscribeFrame = subscribeTerminalFrames(
            this.options.machineId,
            this.options.terminalId,
            (frame: TerminalRelayedFrame) => {
                this.enqueueFrame(frame);
            },
        );
        // The server drops subscriptions when the socket goes away, so a
        // reconnect has to re-subscribe and re-attach from scratch.
        this.unsubscribeReconnect = apiSocket.onReconnected(() => {
            if (!this.local) {
                void this.attach();
            }
        });
        this.unsubscribeMachine = watchMachineConnection(this.options.machineId, (connected) => {
            if (this.local) {
                return;
            }
            if (connected) {
                // Nothing on screen is trustworthy any more: it is what the
                // daemon that left had drawn. Rebuilding is the only way back to
                // a screen that matches the shell.
                void this.attach();
                return;
            }
            // Reached only when the server says so, or for a machine in this
            // account that has never been online. The shell is not lost with
            // the daemon — tmux holds it, and the next one will find it.
            this.setStatus({ attaching: false, error: null, offline: true });
        });

        // A terminal that fell back to the server, or opened while the daemon
        // was down, moves to loopback as soon as the daemon can be reached.
        if (isTauriDesktop()) {
            this.localRetryTimer = setInterval(() => {
                if (this.local) {
                    return;
                }
                void getLocalTerminalConnection(this.options.machineId).then((connection) => {
                    if (connection && !this.local && !this.disposed) {
                        void this.attach();
                    }
                });
            }, LOCAL_RETRY_INTERVAL_MS);
        }

        // Periodically try to recover/upgrade to a WebRTC P2P direct channel when
        // running over the server relay (web or cross-machine desktop).
        this.webrtcRetryTimer = setInterval(() => {
            if (this.local || this.disposed || this.status.attaching || !this.serverSubscribed) {
                return;
            }
            void this.tryUpgradeToWebRtc();
        }, WEBRTC_RETRY_INTERVAL_MS);
        const webrtcTimerWithUnref = this.webrtcRetryTimer as unknown as { unref?: () => void };
        if (typeof webrtcTimerWithUnref?.unref === 'function') {
            webrtcTimerWithUnref.unref();
        }

        void this.attach();
    }

    private rpc<R, A>(method: LocalTerminalMethod, params: A): Promise<R> {
        return this.local
            ? this.local.connection.rpc<R, A>(method, params)
            : apiSocket.machineRPC<R, A>(this.options.machineId, method, params);
    }

    /**
     * Moves the terminal onto `connection`, or back onto the server for null.
     *
     * Frames already on their way by the old path can still land after the
     * switch. They carry the same revisions on both, so the ordering below
     * drops whichever copy comes second.
     */
    private useLocal(connection: LocalTerminalConnection | null): void {
        if (this.local?.connection === connection) {
            return;
        }
        this.local?.release();
        this.local = null;
        if (!connection) {
            return;
        }
        const { machineId, terminalId } = this.options;
        const unsubscribe = connection.subscribe(terminalId, (frame) => {
            this.enqueueFrame({ ...frame, machineId });
        });
        const stopWatching = connection.onClose(() => {
            if (this.local?.connection !== connection) {
                return;
            }
            this.local.release();
            this.local = null;
            // Back to the server, or to the daemon on its new port: attach
            // finds out which, and the snapshot it brings rebuilds the screen.
            void this.attach();
        });
        this.local = {
            connection,
            release: () => {
                unsubscribe();
                stopWatching();
            },
        };
    }

    private releaseServerSubscription(): void {
        if (!this.serverSubscribed) {
            return;
        }
        this.serverSubscribed = false;
        // The subscription is per-socket and the socket outlives this screen,
        // so release it explicitly — otherwise frames keep arriving for a
        // terminal nobody is watching.
        void apiSocket.emitWithAck('terminal-unsubscribe', {
            machineId: this.options.machineId,
            terminalId: this.options.terminalId,
        }).catch(() => {
            // The socket may already be gone, which releases it anyway.
        });
    }

    private setStatus(patch: Partial<TerminalStreamStatus>): void {
        this.status = { ...this.status, ...patch };
        this.options.onStatus(this.status);
    }

    /**
     * Attempts a non-blocking WebRTC P2P upgrade in the background while the
     * terminal is running over the server relay. Once opened, hot-swaps frame
     * delivery onto P2P and releases the server relay subscription without
     * re-attaching or resetting the screen.
     */
    private async tryUpgradeToWebRtc(): Promise<void> {
        if (this.disposed || this.local || this.upgradingWebRtc) {
            return;
        }
        this.upgradingWebRtc = true;
        try {
            const p2pConn = await getWebRtcTerminalConnection(this.options.machineId);
            if (
                !p2pConn ||
                p2pConn.isClosed ||
                this.disposed ||
                this.local ||
                this.status.attaching ||
                !this.serverSubscribed
            ) {
                return;
            }
            this.useLocal(p2pConn);
            this.releaseServerSubscription();
            setTerminalRoute(this.options.machineId, this.options.terminalId, 'p2p');
        } catch {
            // Stay on the server relay path if P2P upgrade fails.
        } finally {
            this.upgradingWebRtc = false;
        }
    }

    private async attach(): Promise<void> {
        if (this.disposed) {
            return;
        }

        const { machineId, terminalId } = this.options;
        this.setStatus({ attaching: true, error: null });
        try {
            const local = await getLocalTerminalConnection(machineId);
            if (this.disposed) {
                return;
            }
            const direct = local ?? getActiveWebRtcTerminalConnection(machineId);
            this.useLocal(direct);
            const route: TerminalRoute = direct
                ? (direct.routeKind === 'p2p' ? 'p2p' : 'local')
                : 'server';
            setTerminalRoute(machineId, terminalId, route);
            if (direct) {
                this.releaseServerSubscription();
            } else {
                // Marked before the round trip so a dispose that lands during it
                // still releases what the server is about to hold.
                this.serverSubscribed = true;
                const subscribed = await apiSocket.emitWithAck<{ ok: boolean; error?: string }>(
                    'terminal-subscribe',
                    { machineId, terminalId },
                );
                if (!subscribed?.ok) {
                    // The relay refuses terminals whose machine this account does not
                    // own, and a subscription that was rejected would leave the
                    // screen waiting for frames that are never coming.
                    throw new Error(subscribed?.error ?? 'Unable to subscribe to terminal');
                }
            }

            // Claim the size before attaching so the snapshot is rendered at the
            // width this client will draw. Without it the first screen arrives at
            // whatever size the last viewer left behind.
            await this.rpc<TerminalOkResponse, TerminalResizeRequest>('terminal-resize', {
                terminalId,
                rows: this.size.rows,
                cols: this.size.cols,
            });

            // A fresh attach invalidates the old baseline: the next snapshot
            // becomes the screen of record regardless of what came before.
            this.sawSnapshot = false;

            await this.rpc<TerminalAttachResponse, { terminalId: string }>('terminal-attach', { terminalId });

            if (this.disposed) {
                return;
            }

            // Reaching the daemon at all settles the offline question, and the
            // snapshot below is what makes the screen current again.
            this.setStatus({ attaching: false, error: null, offline: false });

            // Zero extra wait on initial attach: if we are on the server relay,
            // kick off a non-blocking WebRTC P2P hot-upgrade in the background.
            if (!this.local && !this.disposed) {
                void this.tryUpgradeToWebRtc();
            }
        } catch (error) {
            if (this.disposed) {
                return;
            }
            this.setStatus({
                attaching: false,
                error: error instanceof Error ? error.message : 'Unable to attach to terminal',
            });
        }
    }

    private enqueueFrame(frame: TerminalRelayedFrame): void {
        if (this.disposed || !frame || frame.terminalId !== this.options.terminalId) {
            return;
        }
        // Frames for other machines can only arrive if the relay misrouted
        // them; the daemon that sent this one is the only writer we accept.
        if (frame.machineId !== this.options.machineId) {
            return;
        }

        // Decryption starts now so a burst of frames decrypts in parallel; only
        // applying them waits its turn.
        const decrypting = (async () => {
            try {
                return await apiSocket.decryptMachinePayload<TerminalFrameBody>(this.options.machineId, frame.payload);
            } catch {
                return null;
            }
        })();
        this.frameQueue = this.frameQueue
            .then(async () => this.handleFrame(frame.revision, await decrypting))
            .catch(() => {
                // A frame that failed to render must not stall every frame after it.
            });
    }

    private async handleFrame(revision: number, body: TerminalFrameBody | null): Promise<void> {
        // A payload that will not decrypt is not ours to render, and retrying
        // would not help — drop it rather than tearing down a working screen.
        if (!body || this.disposed) {
            return;
        }

        if (body.type === 'snapshot') {
            await this.applySnapshot(revision, body);
            return;
        }

        if (!this.sawSnapshot) {
            // Already contained in the snapshot still on its way here.
            return;
        }

        // Already applied, or folded into the snapshot. A copy that came the
        // other way around a switch between server and loopback lands here too.
        if (revision <= this.lastAppliedRevision) {
            return;
        }

        if (revision !== this.lastAppliedRevision + 1) {
            // Output went missing, so the mirror no longer matches the daemon.
            // Rendering on would show a screen with a silent hole in it, so
            // stop applying deltas and rebuild from a fresh snapshot instead.
            this.sawSnapshot = false;
            this.resync();
            return;
        }

        this.lastAppliedRevision = revision;
        await this.applyDelta(body);
    }

    /**
     * Re-attaches to fill a hole in the output. Every frame after the hole
     * mismatches too, and one snapshot covers all of them, so a hole found
     * while a re-attach is already running does not start another.
     */
    private resync(): void {
        if (this.resyncing) {
            return;
        }
        this.resyncing = true;
        void this.attach().finally(() => {
            this.resyncing = false;
        });
    }

    private async applySnapshot(
        revision: number,
        body: Extract<TerminalFrameBody, { type: 'snapshot' }>,
    ): Promise<void> {
        if (this.options.mirror) {
            this.options.mirror.reset();
            this.options.mirror.resize({ rows: body.rows, cols: body.cols });
        } else {
            this.mirror.dispose();
            this.mirror = createNativeHeadlessTerminal({ rows: body.rows, cols: body.cols });
        }
        this.size = { rows: body.rows, cols: body.cols };

        await this.mirror.write(body.ansi);

        this.baselineRevision = revision;
        this.lastAppliedRevision = revision;
        this.sawSnapshot = true;
        this.publishViewport();
    }

    private async applyDelta(body: Exclude<TerminalFrameBody, { type: 'snapshot' }>): Promise<void> {
        if (body.type === 'output') {
            await this.mirror.write(body.data);
            this.publishViewport();
            return;
        }
        if (body.type === 'title') {
            this.options.onTitle(body.title);
            return;
        }
        this.options.onExit({ exitCode: body.exitCode, signal: body.signal });
    }

    private publishViewport(): void {
        if (this.disposed) {
            return;
        }
        const viewport = this.mirror.getViewportState?.();
        if (viewport) {
            this.options.onViewport(viewport);
        }
    }

    /**
     * Sends keystrokes to the shell.
     *
     * One batch is in flight at a time. Each RPC encrypts its payload
     * asynchronously before it goes on the socket, and those encryptions do
     * not finish in the order they started, so keystrokes sent as independent
     * RPCs can reach the shell reordered. Whatever is typed while a batch is
     * on its way goes out together once it lands.
     */
    write(data: string): void {
        if (this.disposed || data.length === 0) {
            return;
        }
        this.pendingInput += data;
        if (!this.sendingInput) {
            void this.flushInput();
        }
    }

    private async flushInput(): Promise<void> {
        this.sendingInput = true;
        while (this.pendingInput.length > 0 && !this.disposed) {
            const data = this.pendingInput;
            this.pendingInput = '';
            try {
                await this.rpc<TerminalOkResponse, TerminalInputRequest>(
                    'terminal-input',
                    { terminalId: this.options.terminalId, data },
                );
            } catch {
                // A dropped keystroke is not worth tearing the screen down for;
                // the socket's own reconnect path will re-attach if it is gone.
            }
        }
        this.sendingInput = false;
    }

    /** Resizes the shell to match the view. */
    resize(size: { rows: number; cols: number }): void {
        if (this.disposed || (size.rows === this.size.rows && size.cols === this.size.cols)) {
            return;
        }
        this.size = size;
        this.mirror.resize(size);
        this.publishViewport();

        void this
            .rpc<TerminalOkResponse, TerminalResizeRequest>('terminal-resize', {
                terminalId: this.options.terminalId,
                rows: size.rows,
                cols: size.cols,
            })
            .catch(() => {
                // Same reasoning as write(): the next attach re-claims the size.
            });
    }

    /** The DECCKM / bracketed-paste flags the shell currently has set. */
    getInputMode() {
        return this.mirror.getInputModeState();
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.unsubscribeFrame?.();
        this.unsubscribeReconnect?.();
        this.unsubscribeMachine?.();
        this.unsubscribeFrame = null;
        this.unsubscribeReconnect = null;
        this.unsubscribeMachine = null;
        if (this.localRetryTimer) {
            clearInterval(this.localRetryTimer);
            this.localRetryTimer = null;
        }
        if (this.webrtcRetryTimer) {
            clearInterval(this.webrtcRetryTimer);
            this.webrtcRetryTimer = null;
        }
        this.local?.release();
        this.local = null;
        setTerminalRoute(this.options.machineId, this.options.terminalId, null);
        if (!this.options.mirror) {
            this.mirror.dispose();
        }
        this.releaseServerSubscription();
    }
}
