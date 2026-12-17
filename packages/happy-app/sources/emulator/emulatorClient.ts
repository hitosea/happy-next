import {
    EMULATOR_CONTROL_RPC,
    EMULATOR_INPUT_EVENT,
    EMULATOR_SUBSCRIBE_EVENT,
    EMULATOR_UNSUBSCRIBE_EVENT,
    EmulatorControlResponseSchema,
    EmulatorStreamPacketSchema,
    type EmulatorAttachRequest,
    type EmulatorAttachResponse,
    type EmulatorButtonRequest,
    type EmulatorButtonResponse,
    type EmulatorControlRequest,
    type EmulatorControlResponse,
    type EmulatorControlResult,
    type EmulatorDetachRequest,
    type EmulatorDetachResponse,
    type EmulatorDevicesRequest,
    type EmulatorDevicesResponse,
    type EmulatorErrorCode,
    type EmulatorRelayedFrame,
    type EmulatorRotateRequest,
    type EmulatorRotateResponse,
    type EmulatorScreenshotRequest,
    type EmulatorScreenshotResponse,
    type EmulatorSetQualityRequest,
    type EmulatorSetQualityResponse,
    type EmulatorShutdownRequest,
    type EmulatorShutdownResponse,
    type EmulatorStatusRequest,
    type EmulatorStatusResponse,
    type EmulatorStreamInputEvent,
    type EmulatorStreamPacket,
    type EmulatorTypeRequest,
    type EmulatorTypeResponse,
} from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import {
    connectDirectEmulatorSocket,
    getActiveDirectEmulatorSocket,
    hasReachableDirectStreamCandidate,
    updateMachineDirectStreamEndpoint,
    type DirectEmulatorTransport,
    type EmulatorStreamRoute,
} from './emulatorDirectConnection';
import {
    canConnectWebRtcEmulatorTransport,
    connectWebRtcEmulatorTransport,
    getActiveWebRtcEmulatorTransport,
} from './emulatorWebRtcConnection';
import { emulatorRelayKey, subscribeEmulatorFrames } from './emulatorFrameRelay';

export type { EmulatorStreamRoute };
export type EmulatorStreamRouteDetail = 'ws' | 'webrtc' | 'relay';

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const BOOT_CONTROL_TIMEOUT_MS = 120_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;
export const WEBRTC_RELAY_GRACE_MS = 450;

/**
 * Returns the active direct transport for `machineId`, preferring an already-open
 * local/LAN WebSocket over a WebRTC DataChannel.
 */
export function getActiveDirectEmulatorTransport(
    machineId: string,
): DirectEmulatorTransport | null {
    return (
        getActiveDirectEmulatorSocket(machineId) ??
        getActiveWebRtcEmulatorTransport(machineId)
    );
}

export class EmulatorControlRpcError extends Error {
    readonly code: EmulatorErrorCode;
    readonly details?: Record<string, unknown>;

    constructor(
        code: EmulatorErrorCode,
        message: string,
        details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'EmulatorControlRpcError';
        this.code = code;
        this.details = details;
    }
}

export interface EmulatorPacketMeta {
    seq: number;
    codec: EmulatorRelayedFrame['codec'];
    encryptedByteLength: number;
}

export interface SubscribeEmulatorStreamOptions {
    onSubscribed?: () => void;
    onReconnected?: () => void;
    onError?: (error: Error) => void;
    onRouteChange?: (route: EmulatorStreamRoute, detail?: EmulatorStreamRouteDetail) => void;
}

type EmulatorControlAction = EmulatorControlRequest['action'];
type EmulatorControlDataFor<A extends EmulatorControlAction> = Extract<
    EmulatorControlResult,
    { action: A }
>['data'];

/**
 * Invokes `EMULATOR_CONTROL_RPC` (`emulator-control`) on a target machine
 * over E2EE machine RPC and unwraps the typed result or throws `EmulatorControlRpcError`.
 */
export async function callEmulatorControl<A extends EmulatorControlAction>(
    machineId: string,
    request: Extract<EmulatorControlRequest, { action: A }>,
    timeoutMs: number = DEFAULT_CONTROL_TIMEOUT_MS,
): Promise<EmulatorControlDataFor<A>> {
    const raw = await apiSocket.machineRPC<EmulatorControlResponse, EmulatorControlRequest>(
        machineId,
        EMULATOR_CONTROL_RPC,
        request,
        timeoutMs,
    );

    if (!raw || typeof raw !== 'object') {
        throw new EmulatorControlRpcError('internal_error', 'Invalid emulator RPC response');
    }

    const parsed = EmulatorControlResponseSchema.safeParse(raw);
    const response = parsed.success ? parsed.data : raw;

    if (response.ok === false) {
        throw new EmulatorControlRpcError(
            response.code ?? 'internal_error',
            response.error || 'Emulator control request failed',
            response.details,
        );
    }

    if (response.ok === true && response.result && response.result.action === request.action) {
        return response.result.data as EmulatorControlDataFor<A>;
    }

    throw new EmulatorControlRpcError(
        'internal_error',
        `Unexpected emulator RPC response for action "${request.action}"`,
    );
}

export async function emulatorDevices(
    machineId: string,
    params: Partial<EmulatorDevicesRequest> = {},
): Promise<EmulatorDevicesResponse> {
    const response = await callEmulatorControl(machineId, {
        action: 'devices',
        params: {
            includeOffline: true,
            refresh: false,
            ...params,
        },
    });
    if (response.availability) {
        updateMachineDirectStreamEndpoint(machineId, response.availability.directStream ?? null);
    }
    return response;
}

export async function emulatorStatus(
    machineId: string,
    params: Partial<EmulatorStatusRequest> = {},
): Promise<EmulatorStatusResponse> {
    const response = await callEmulatorControl(machineId, {
        action: 'status',
        params,
    });
    if (response.availability) {
        updateMachineDirectStreamEndpoint(machineId, response.availability.directStream ?? null);
    }
    return response;
}

export function emulatorAttach(
    machineId: string,
    params: Partial<EmulatorAttachRequest> = {},
): Promise<EmulatorAttachResponse> {
    return callEmulatorControl(
        machineId,
        {
            action: 'attach',
            params: {
                bootIfNeeded: true,
                rebind: false,
                quality: 'smooth',
                ...params,
            },
        },
        BOOT_CONTROL_TIMEOUT_MS,
    );
}

export function emulatorDetach(
    machineId: string,
    params: Partial<EmulatorDetachRequest> = {},
): Promise<EmulatorDetachResponse> {
    return callEmulatorControl(machineId, {
        action: 'detach',
        params: {
            stopStream: true,
            ...params,
        },
    });
}

export function emulatorShutdown(
    machineId: string,
    params: Partial<EmulatorShutdownRequest> = {},
): Promise<EmulatorShutdownResponse> {
    return callEmulatorControl(machineId, {
        action: 'shutdown',
        params: {
            force: false,
            ...params,
        },
    });
}

export function emulatorSetQuality(
    machineId: string,
    params: EmulatorSetQualityRequest,
): Promise<EmulatorSetQualityResponse> {
    return callEmulatorControl(machineId, {
        action: 'setQuality',
        params,
    });
}

export function emulatorScreenshot(
    machineId: string,
    params: Partial<EmulatorScreenshotRequest> = {},
): Promise<EmulatorScreenshotResponse> {
    return callEmulatorControl(machineId, {
        action: 'screenshot',
        params: {
            format: 'png',
            ...params,
        },
    });
}

export function emulatorRotate(
    machineId: string,
    params: EmulatorRotateRequest,
): Promise<EmulatorRotateResponse> {
    return callEmulatorControl(machineId, {
        action: 'rotate',
        params,
    });
}

export function emulatorButton(
    machineId: string,
    params: Omit<EmulatorButtonRequest, 'longPress'> & { longPress?: boolean },
): Promise<EmulatorButtonResponse> {
    return callEmulatorControl(machineId, {
        action: 'button',
        params: {
            longPress: false,
            ...params,
        },
    });
}

export function emulatorType(
    machineId: string,
    params: Omit<EmulatorTypeRequest, 'paste' | 'submit' | 'clearFirst'> & {
        paste?: boolean;
        submit?: boolean;
        clearFirst?: boolean;
    },
): Promise<EmulatorTypeResponse> {
    return callEmulatorControl(machineId, {
        action: 'type',
        params: {
            paste: false,
            submit: false,
            clearFirst: false,
            ...params,
        },
    });
}

/**
 * Subscribes to an E2EE emulator video stream on `machineId:deviceId`.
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
export function subscribeEmulatorStream(
    machineId: string,
    deviceId: string,
    onPacket: (packet: EmulatorStreamPacket, meta: EmulatorPacketMeta) => void,
    options?: SubscribeEmulatorStreamOptions,
): () => void {
    let disposed = false;
    let activeMode: 'none' | 'direct' | 'relay' = 'none';
    let currentRoute: EmulatorStreamRoute | null = null;
    let currentRouteDetail: EmulatorStreamRouteDetail | null = null;
    let hasNotifiedSubscribed = false;
    let serverSubscribed = false;
    let frameQueue: Promise<void> = Promise.resolve();

    let webrtcGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeRelay: (() => void) | null = null;
    let unsubscribeReconnect: (() => void) | null = null;
    let unsubscribeDirectDevice: (() => void) | null = null;
    let unsubscribeDirectDisconnect: (() => void) | null = null;

    const clearWebRtcGraceTimer = () => {
        if (webrtcGraceTimer !== null) {
            clearTimeout(webrtcGraceTimer);
            webrtcGraceTimer = null;
        }
    };

    const notifyRoute = (route: EmulatorStreamRoute, detail: EmulatorStreamRouteDetail) => {
        if (disposed || (currentRoute === route && currentRouteDetail === detail)) {
            return;
        }
        currentRoute = route;
        currentRouteDetail = detail;
        options?.onRouteChange?.(route, detail);
    };

    const decryptAndDispatch = (frame: EmulatorRelayedFrame) => {
        if (disposed || frame.machineId !== machineId || frame.deviceId !== deviceId) {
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
                const parsed = EmulatorStreamPacketSchema.safeParse(decrypted);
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
        if (unsubscribeDirectDisconnect) {
            unsubscribeDirectDisconnect();
            unsubscribeDirectDisconnect = null;
        }
        if (unsubscribeDirectDevice) {
            unsubscribeDirectDevice();
            unsubscribeDirectDevice = null;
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
                apiSocket.send(EMULATOR_UNSUBSCRIBE_EVENT, { machineId, deviceId });
            } catch {
                // Socket may already be closed, which drops the subscription automatically.
            }
        }
    };

    const sendRelaySubscribe = async (isReconnect: boolean) => {
        if (disposed || activeMode !== 'relay') {
            return;
        }
        // Mark before awaiting so cleanup during the handshake still sends unsubscribe.
        serverSubscribed = true;
        try {
            const ack = await apiSocket.emitWithAck<{ ok?: boolean; error?: string }>(
                EMULATOR_SUBSCRIBE_EVENT,
                { machineId, deviceId },
                SUBSCRIBE_TIMEOUT_MS,
            );
            if (disposed || activeMode !== 'relay') {
                return;
            }
            if (ack && ack.ok === false) {
                serverSubscribed = false;
                options?.onError?.(new Error(ack.error || 'Unable to subscribe to emulator stream'));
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
                error instanceof Error ? error : new Error('Unable to subscribe to emulator stream'),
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

        unsubscribeRelay = subscribeEmulatorFrames(machineId, deviceId, decryptAndDispatch);
        unsubscribeReconnect = apiSocket.onReconnected(() => {
            if (!disposed && activeMode === 'relay') {
                void sendRelaySubscribe(true);
            }
        });

        void sendRelaySubscribe(isFallbackReconnect);
    };

    const attachDirectTransport = (transport: DirectEmulatorTransport) => {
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

        const routeDetail: EmulatorStreamRouteDetail = transport.routeKind;
        activeMode = 'direct';
        notifyRoute('direct', routeDetail);

        unsubscribeDirectDisconnect = transport.onDisconnect(() => {
            if (disposed || activeMode !== 'direct') {
                return;
            }
            // Seamless fallback to cloud relay on mid-stream direct transport disconnect.
            startRelaySubscription(true);
        });

        unsubscribeDirectDevice = transport.subscribeDevice(deviceId, {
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
        const activeDirect = getActiveDirectEmulatorTransport(machineId);
        if (activeDirect) {
            attachDirectTransport(activeDirect);
            return;
        }

        if (!canConnectWebRtcEmulatorTransport(machineId)) {
            startRelaySubscription(false);
            return;
        }

        webrtcGraceTimer = setTimeout(() => {
            webrtcGraceTimer = null;
            if (!disposed && activeMode === 'none') {
                startRelaySubscription(false);
            }
        }, WEBRTC_RELAY_GRACE_MS);

        void connectWebRtcEmulatorTransport(machineId).then((webrtcTransport) => {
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

    const existingDirect = getActiveDirectEmulatorTransport(machineId);
    if (existingDirect) {
        attachDirectTransport(existingDirect);
    } else if (hasReachableDirectStreamCandidate(machineId)) {
        void connectDirectEmulatorSocket(machineId).then((directSocket) => {
            if (disposed) {
                return;
            }
            if (directSocket && directSocket.isOpen()) {
                attachDirectTransport(directSocket);
            } else {
                attemptWebRtcOrRelay();
            }
        });
    } else {
        attemptWebRtcOrRelay();
    }

    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeMode = 'none';
        clearWebRtcGraceTimer();
        cleanupDirect();
        cleanupRelay();
    };
}

/**
 * Per-device input serialization queue so concurrent async encryptions never reorder
 * rapid touch down -> move -> up sequences before they hit the socket.
 */
const inputQueues = new Map<string, Promise<void>>();

/**
 * Encrypts an `EmulatorStreamInputEvent` with the machine's E2E key and emits it
 * one-way over `EMULATOR_INPUT_EVENT` (`emulator-input`) for low-latency control.
 */
export function sendEmulatorInput(
    machineId: string,
    deviceId: string,
    event: EmulatorStreamInputEvent,
): Promise<boolean> {
    const key = emulatorRelayKey(machineId, deviceId);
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
            const directTransport = getActiveDirectEmulatorTransport(machineId);
            if (directTransport && directTransport.sendInput(deviceId, encrypted.payload)) {
                sent = true;
                return;
            }
            try {
                apiSocket.send(EMULATOR_INPUT_EVENT, {
                    machineId,
                    deviceId,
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
