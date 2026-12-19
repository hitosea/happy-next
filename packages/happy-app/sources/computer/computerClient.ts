import {
    COMPUTER_INPUT_EVENT,
    COMPUTER_RPC_METHOD,
    COMPUTER_SUBSCRIBE_EVENT,
    COMPUTER_UNSUBSCRIBE_EVENT,
    ComputerControlResponseSchema,
    ComputerStreamPacketSchema,
    type ComputerCapabilities,
    type ComputerCapabilitiesRequest,
    type ComputerControlRequest,
    type ComputerControlResponse,
    type ComputerControlResult,
    type ComputerDoctorReport,
    type ComputerErrorCode,
    type ComputerListAppsRequest,
    type ComputerListAppsResponse,
    type ComputerListWindowsRequest,
    type ComputerListWindowsResponse,
    type ComputerPermissionsRequest,
    type ComputerPermissionsResponse,
    type ComputerRelayedFrame,
    type ComputerScreenshotRequest,
    type ComputerScreenshotResponse,
    type ComputerStreamInputEvent,
    type ComputerStreamPacket,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import {
    connectDirectComputerSocket,
    getActiveDirectComputerSocket,
    hasReachableDirectStreamCandidate,
    onMachineDirectStreamEndpointChange,
    updateMachineDirectStreamEndpoint,
    type ComputerStreamRoute,
    type DirectComputerTransport,
} from './computerDirectConnection';
import {
    canConnectWebRtcComputerTransport,
    connectWebRtcComputerTransport,
    getActiveWebRtcComputerTransport,
} from './computerWebRtcConnection';
import { computerRelayKey, subscribeComputerFrames } from './computerFrameRelay';

export type { ComputerStreamRoute };
export type ComputerStreamRouteDetail = 'ws' | 'webrtc' | 'relay';

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;
export const WEBRTC_RELAY_GRACE_MS = 450;

/**
 * Returns the active direct transport for `machineId`, preferring an already-open
 * local/LAN WebSocket over a WebRTC DataChannel.
 */
export function getActiveDirectComputerTransport(
    machineId: string,
): DirectComputerTransport | null {
    return (
        getActiveDirectComputerSocket(machineId) ??
        getActiveWebRtcComputerTransport(machineId)
    );
}

export class ComputerControlRpcError extends Error {
    readonly code: ComputerErrorCode;
    readonly details?: Record<string, unknown>;

    constructor(
        code: ComputerErrorCode,
        message: string,
        details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'ComputerControlRpcError';
        this.code = code;
        this.details = details;
    }
}

export interface ComputerPacketMeta {
    seq: number;
    codec: ComputerRelayedFrame['codec'];
    encryptedByteLength: number;
}

export interface SubscribeComputerStreamOptions {
    /** Optional stream target descriptor forwarded in subscribe handshakes. */
    target?: ComputerStreamTarget;
    /** Optional quality preset forwarded in subscribe handshakes. */
    quality?: ComputerStreamQualityPreset;
    onSubscribed?: () => void;
    onReconnected?: () => void;
    onError?: (error: Error) => void;
    onRouteChange?: (route: ComputerStreamRoute, detail?: ComputerStreamRouteDetail) => void;
}

export interface ComputerStreamSubscription {
    /** Tears down the subscription and releases direct/relay resources. */
    (): void;
    /**
     * Updates the requested quality on the existing connection (direct WebSocket,
     * WebRTC DataChannel, or cloud relay) without tearing down capture.
     */
    updateQuality: (quality: ComputerStreamQualityPreset) => void;
    /** Alias for {@link updateQuality}. */
    setQuality: (quality: ComputerStreamQualityPreset) => void;
}

type ComputerControlAction = ComputerControlRequest['action'];
type ComputerControlDataFor<A extends ComputerControlAction> = Extract<
    ComputerControlResult,
    { action: A }
>['data'];

/**
 * Invokes `COMPUTER_RPC_METHOD` (`computer-control`) on a target machine
 * over E2EE machine RPC and unwraps the typed result or throws `ComputerControlRpcError`.
 */
export async function callComputerControl<A extends ComputerControlAction>(
    machineId: string,
    request: Extract<ComputerControlRequest, { action: A }>,
    timeoutMs: number = DEFAULT_CONTROL_TIMEOUT_MS,
): Promise<ComputerControlDataFor<A>> {
    const raw = await apiSocket.machineRPC<ComputerControlResponse, ComputerControlRequest>(
        machineId,
        COMPUTER_RPC_METHOD,
        request,
        timeoutMs,
    );

    if (!raw || typeof raw !== 'object') {
        throw new ComputerControlRpcError('internal_error', 'Invalid computer RPC response');
    }

    const parsed = ComputerControlResponseSchema.safeParse(raw);
    const response = parsed.success ? parsed.data : raw;

    if (response.ok === false) {
        throw new ComputerControlRpcError(
            response.code ?? 'internal_error',
            response.error || 'Computer control request failed',
            response.details,
        );
    }

    if (response.ok === true && response.result && response.result.action === request.action) {
        return response.result.data as ComputerControlDataFor<A>;
    }

    throw new ComputerControlRpcError(
        'internal_error',
        `Unexpected computer RPC response for action "${request.action}"`,
    );
}

export async function computerCapabilities(
    machineId: string,
    params: Partial<ComputerCapabilitiesRequest> = {},
): Promise<ComputerCapabilities> {
    const response = await callComputerControl(machineId, {
        action: 'capabilities',
        params: { ...params },
    });
    updateMachineDirectStreamEndpoint(machineId, response.directStream ?? null);
    return response;
}

export function computerDoctor(machineId: string): Promise<ComputerDoctorReport> {
    return callComputerControl(machineId, {
        action: 'doctor',
        params: {},
    });
}

export function requestComputerPermissions(
    machineId: string,
    params?: {
        permission?: 'accessibility' | 'screenshots';
        locale?: string;
    },
): Promise<ComputerPermissionsResponse> {
    const requestParams: ComputerPermissionsRequest = {
        ...(params?.permission ? { permission: params.permission } : {}),
        ...(params?.locale ? { locale: params.locale } : {}),
    };
    return callComputerControl(machineId, {
        action: 'permissions',
        params: requestParams,
    });
}

export function computerListApps(
    machineId: string,
    params: Partial<ComputerListAppsRequest> = {},
): Promise<ComputerListAppsResponse> {
    return callComputerControl(machineId, {
        action: 'list-apps',
        params: {
            includeSystem: false,
            ...params,
        },
    });
}

export function computerListWindows(
    machineId: string,
    params: Partial<ComputerListWindowsRequest> & { app: string },
): Promise<ComputerListWindowsResponse> {
    return callComputerControl(machineId, {
        action: 'list-windows',
        params: {
            includeMinimized: true,
            ...params,
        },
    });
}

export function computerScreenshot(
    machineId: string,
    params: Partial<ComputerScreenshotRequest> & { app?: string } = {},
): Promise<ComputerScreenshotResponse> {
    const { app: explicitApp, ...rest } = params;
    const app = typeof explicitApp === 'string' && explicitApp.trim() ? explicitApp.trim() : 'display';
    return callComputerControl(machineId, {
        action: 'screenshot',
        params: {
            app,
            format: 'png',
            includeData: true,
            ...rest,
        },
    });
}

/**
 * Subscribes to an E2EE computer desktop stream on `machineId:targetKey`.
 *
 * Three-tier transport selection:
 * 1. Reuse an already-open direct transport (WebSocket or WebRTC DataChannel).
 * 2. Race reachable direct WebSocket URLs when available (`DIRECT_CONNECT_TIMEOUT_MS`).
 * 3. Fall back to WebRTC DataChannel P2P when `endpoint.webrtc === true` and `RTCPeerConnection`
 *    is available, using a short `WEBRTC_RELAY_GRACE_MS` (450ms) window:
 *    - If WebRTC opens within 450ms, stream directly with zero cloud relay traffic.
 *    - Otherwise start cloud relay immediately for fast first-frame, and hot-upgrade
 *      to WebRTC seamlessly (cleaning up relay) if the P2P handshake completes later.
 * - Seamless fallback to cloud relay on mid-stream disconnect across both direct transports.
 * - Decrypts incoming frames via the machine's E2E key while preserving strict arrival
 *   order for H.264 decoding across direct and relay transports.
 * - Automatically re-subscribes on Socket.IO reconnect and cleanly unsubscribes on teardown.
 */
export function subscribeComputerStream(
    machineId: string,
    targetKey: string,
    onPacket: (packet: ComputerStreamPacket, meta: ComputerPacketMeta) => void,
    options?: SubscribeComputerStreamOptions,
): ComputerStreamSubscription {
    let disposed = false;
    let activeMode: 'none' | 'direct' | 'relay' = 'none';
    let currentTarget = options?.target;
    let currentQuality = options?.quality;
    let activeDirectTransport: DirectComputerTransport | null = null;
    let currentRoute: ComputerStreamRoute | null = null;
    let currentRouteDetail: ComputerStreamRouteDetail | null = null;
    let hasNotifiedSubscribed = false;
    let serverSubscribed = false;
    let frameQueue: Promise<void> = Promise.resolve();

    let webrtcGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeRelay: (() => void) | null = null;
    let unsubscribeReconnect: (() => void) | null = null;
    let unsubscribeDirectTarget: (() => void) | null = null;
    let unsubscribeDirectDisconnect: (() => void) | null = null;
    let unsubscribeEndpointChange: (() => void) | null = null;
    let upgradingDirect = false;

    const clearWebRtcGraceTimer = () => {
        if (webrtcGraceTimer !== null) {
            clearTimeout(webrtcGraceTimer);
            webrtcGraceTimer = null;
        }
    };

    const notifyRoute = (route: ComputerStreamRoute, detail: ComputerStreamRouteDetail) => {
        if (disposed || (currentRoute === route && currentRouteDetail === detail)) {
            return;
        }
        currentRoute = route;
        currentRouteDetail = detail;
        options?.onRouteChange?.(route, detail);
    };

    const decryptAndDispatch = (frame: ComputerRelayedFrame) => {
        if (disposed || frame.machineId !== machineId || frame.targetKey !== targetKey) {
            return;
        }
        // Start decryption immediately so bursts decrypt in parallel, then emit in strict arrival order.
        const decrypting = apiSocket
            .decryptMachinePayload<unknown>(machineId, frame.payload)
            .catch(() => null);

        frameQueue = frameQueue
            .then(async () => {
                if (disposed) {
                    return;
                }
                const decrypted = await decrypting;
                if (disposed || !decrypted) {
                    return;
                }
                const parsed = ComputerStreamPacketSchema.safeParse(decrypted);
                if (!parsed.success) {
                    return;
                }
                onPacket(parsed.data, {
                    seq: frame.seq,
                    codec: frame.codec,
                    encryptedByteLength: frame.payload.length,
                });
            })
            .catch(() => {
                // Keep the stream queue alive even if a single frame callback throws.
            });
    };

    const cleanupDirect = () => {
        activeDirectTransport = null;
        if (unsubscribeDirectDisconnect) {
            unsubscribeDirectDisconnect();
            unsubscribeDirectDisconnect = null;
        }
        if (unsubscribeDirectTarget) {
            unsubscribeDirectTarget();
            unsubscribeDirectTarget = null;
        }
    };

    const cleanupRelay = () => {
        if (unsubscribeRelay) {
            unsubscribeRelay();
            unsubscribeRelay = null;
        }
        if (unsubscribeReconnect) {
            unsubscribeReconnect();
            unsubscribeReconnect = null;
        }
        if (serverSubscribed) {
            serverSubscribed = false;
            try {
                apiSocket.send(COMPUTER_UNSUBSCRIBE_EVENT, { machineId, targetKey });
            } catch {
                // Socket may already be closed, which drops the subscription automatically.
            }
        }
    };

    const sendRelaySubscribe = async (isReconnect: boolean, qualityOnly = false) => {
        if (disposed || activeMode !== 'relay') {
            return;
        }
        // Mark before awaiting so cleanup during the handshake still sends unsubscribe.
        if (!qualityOnly) {
            serverSubscribed = true;
        }
        try {
            const payload = {
                machineId,
                targetKey,
                ...(currentTarget ? { target: currentTarget } : {}),
                ...(currentQuality ? { quality: currentQuality } : {}),
            };
            const ack = await apiSocket.emitWithAck<{ ok?: boolean; error?: string }>(
                COMPUTER_SUBSCRIBE_EVENT,
                payload,
                SUBSCRIBE_TIMEOUT_MS,
            );
            if (disposed || activeMode !== 'relay') {
                return;
            }
            if (ack && ack.ok === false) {
                if (!qualityOnly) {
                    serverSubscribed = false;
                }
                options?.onError?.(new Error(ack.error || 'Unable to subscribe to computer stream'));
                return;
            }
            if (qualityOnly) {
                return;
            }
            if (isReconnect || hasNotifiedSubscribed) {
                options?.onReconnected?.();
            } else {
                hasNotifiedSubscribed = true;
                options?.onSubscribed?.();
            }
        } catch (error) {
            if (disposed || activeMode !== 'relay') {
                return;
            }
            options?.onError?.(
                error instanceof Error ? error : new Error('Unable to subscribe to computer stream'),
            );
        }
    };

    const startRelaySubscription = (isFallbackReconnect: boolean) => {
        if (disposed || activeMode === 'relay') {
            return;
        }
        cleanupDirect();
        activeMode = 'relay';
        notifyRoute('relay', 'relay');

        unsubscribeRelay = subscribeComputerFrames(machineId, targetKey, decryptAndDispatch);
        unsubscribeReconnect = apiSocket.onReconnected(() => {
            if (!disposed && activeMode === 'relay') {
                void sendRelaySubscribe(true);
            }
        });

        void sendRelaySubscribe(isFallbackReconnect);
    };

    const attachDirectTransport = (transport: DirectComputerTransport) => {
        if (disposed) {
            return;
        }
        clearWebRtcGraceTimer();
        if (!transport.isOpen()) {
            if (activeMode !== 'relay') {
                startRelaySubscription(hasNotifiedSubscribed);
            }
            return;
        }

        const wasRelay = activeMode === 'relay';
        cleanupDirect();
        if (wasRelay) {
            cleanupRelay();
        }

        const routeDetail: ComputerStreamRouteDetail = transport.routeKind;
        activeMode = 'direct';
        activeDirectTransport = transport;
        notifyRoute('direct', routeDetail);

        unsubscribeDirectDisconnect = transport.onDisconnect(() => {
            if (disposed || activeMode !== 'direct') {
                return;
            }
            // Seamless fallback to cloud relay on mid-stream direct transport disconnect.
            startRelaySubscription(true);
        });

        unsubscribeDirectTarget = transport.subscribeTarget(targetKey, {
            target: currentTarget,
            quality: currentQuality,
            onFrame: (frame) => {
                if (disposed || activeMode !== 'direct') {
                    return;
                }
                notifyRoute('direct', routeDetail);
                decryptAndDispatch(frame);
            },
            onSubscribed: (msg) => {
                if (disposed || activeMode !== 'direct') {
                    return;
                }
                if (!msg.ok) {
                    startRelaySubscription(hasNotifiedSubscribed);
                    return;
                }
                if (!hasNotifiedSubscribed) {
                    hasNotifiedSubscribed = true;
                    options?.onSubscribed?.();
                }
            },
        });
    };

    const attemptWebRtcOrRelay = () => {
        if (disposed) {
            return;
        }
        const activeDirect = getActiveDirectComputerTransport(machineId);
        if (activeDirect) {
            attachDirectTransport(activeDirect);
            return;
        }

        if (!canConnectWebRtcComputerTransport(machineId)) {
            startRelaySubscription(false);
            return;
        }

        webrtcGraceTimer = setTimeout(() => {
            webrtcGraceTimer = null;
            if (!disposed && activeMode === 'none') {
                startRelaySubscription(false);
            }
        }, WEBRTC_RELAY_GRACE_MS);

        void connectWebRtcComputerTransport(machineId).then((webrtcTransport) => {
            clearWebRtcGraceTimer();
            if (disposed) {
                return;
            }
            if (webrtcTransport && webrtcTransport.isOpen()) {
                attachDirectTransport(webrtcTransport);
            } else if (activeMode === 'none') {
                startRelaySubscription(false);
            }
        });
    };

    const tryDirectUpgrade = (allowRelayFallback: boolean) => {
        if (disposed || activeMode === 'direct' || upgradingDirect) {
            return;
        }
        const existing = getActiveDirectComputerTransport(machineId);
        if (existing) {
            attachDirectTransport(existing);
            return;
        }
        if (hasReachableDirectStreamCandidate(machineId)) {
            upgradingDirect = true;
            void connectDirectComputerSocket(machineId)
                .then((directSocket) => {
                    upgradingDirect = false;
                    if (disposed || activeMode === 'direct') {
                        return;
                    }
                    if (directSocket && directSocket.isOpen()) {
                        attachDirectTransport(directSocket);
                    } else if (allowRelayFallback) {
                        attemptWebRtcOrRelay();
                    } else if (canConnectWebRtcComputerTransport(machineId)) {
                        void connectWebRtcComputerTransport(machineId).then((webrtcTransport) => {
                            if (!disposed && activeMode !== 'direct' && webrtcTransport?.isOpen()) {
                                attachDirectTransport(webrtcTransport);
                            }
                        });
                    }
                })
                .catch(() => {
                    upgradingDirect = false;
                    if (allowRelayFallback && !disposed && activeMode === 'none') {
                        attemptWebRtcOrRelay();
                    }
                });
            return;
        }
        if (allowRelayFallback) {
            attemptWebRtcOrRelay();
        } else if (canConnectWebRtcComputerTransport(machineId)) {
            upgradingDirect = true;
            void connectWebRtcComputerTransport(machineId)
                .then((webrtcTransport) => {
                    upgradingDirect = false;
                    if (!disposed && activeMode !== 'direct' && webrtcTransport?.isOpen()) {
                        attachDirectTransport(webrtcTransport);
                    }
                })
                .catch(() => {
                    upgradingDirect = false;
                });
        }
    };

    // Hot-upgrade to direct WS / WebRTC as soon as capabilities deliver a directStream endpoint
    // (crucial on first connect right after page reload when endpoint cache is still cold).
    unsubscribeEndpointChange = onMachineDirectStreamEndpointChange((changedMachineId, next) => {
        if (disposed || changedMachineId !== machineId || !next || activeMode === 'direct') {
            return;
        }
        tryDirectUpgrade(false);
    });

    tryDirectUpgrade(true);

    const unsubscribe = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeMode = 'none';
        clearWebRtcGraceTimer();
        if (unsubscribeEndpointChange) {
            unsubscribeEndpointChange();
            unsubscribeEndpointChange = null;
        }
        cleanupDirect();
        cleanupRelay();
    };

    const updateQuality = (quality: ComputerStreamQualityPreset) => {
        if (disposed || quality === currentQuality) {
            return;
        }
        currentQuality = quality;
        if (activeMode === 'direct' && activeDirectTransport && activeDirectTransport.isOpen()) {
            activeDirectTransport.updateSubscription(targetKey, {
                target: currentTarget,
                quality: currentQuality,
            });
            return;
        }
        if (activeMode === 'relay') {
            void sendRelaySubscribe(false, true);
        }
    };

    const subscription = unsubscribe as ComputerStreamSubscription;
    subscription.updateQuality = updateQuality;
    subscription.setQuality = updateQuality;
    return subscription;
}

/**
 * Per-target input serialization queue so concurrent async encryptions never reorder
 * rapid pointer down/up or key sequences before they hit the socket.
 */
const inputQueues = new Map<string, Promise<void>>();

/**
 * Encrypts a `ComputerStreamInputEvent` with the machine's E2E key and emits it
 * one-way over `COMPUTER_INPUT_EVENT` (`computer-input`) or the active direct transport.
 */
export function sendComputerInput(
    machineId: string,
    targetKey: string,
    event: ComputerStreamInputEvent,
): Promise<boolean> {
    const key = computerRelayKey(machineId, targetKey);
    const prev = inputQueues.get(key) ?? Promise.resolve();

    // Start encryption immediately for minimal latency while still emitting strictly in call order.
    const encrypting = apiSocket
        .encryptMachinePayload(machineId, event)
        .then(
            (payload) => ({ ok: true as const, payload }),
            () => ({ ok: false as const, payload: '' }),
        );

    let sent = false;
    const task = prev
        .catch(() => {})
        .then(async () => {
            const encrypted = await encrypting;
            if (!encrypted.ok) {
                sent = false;
                return;
            }
            const directTransport = getActiveDirectComputerTransport(machineId);
            if (directTransport && directTransport.sendInput(targetKey, encrypted.payload)) {
                sent = true;
                return;
            }
            try {
                apiSocket.send(COMPUTER_INPUT_EVENT, {
                    machineId,
                    targetKey,
                    payload: encrypted.payload,
                });
                sent = true;
            } catch {
                sent = false;
            }
        });

    inputQueues.set(key, task);
    void task.finally(() => {
        if (inputQueues.get(key) === task) {
            inputQueues.delete(key);
        }
    });

    return task.then(() => sent);
}
