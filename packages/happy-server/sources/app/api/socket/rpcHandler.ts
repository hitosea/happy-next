import { eventRouter } from "@/app/events/eventRouter";
import { log } from "@/utils/log";
import { Socket } from "socket.io";
import { checkSessionAccess } from "@/app/share/accessControl";
import { getOrCreateUserRpcListeners } from "./rpcRegistry";
import { db } from "@/storage/db";
import { updateThinkingState } from "@/app/presence/sessionTurnRuntime";
import { dispatchNextPendingIfPossible } from "@/app/session/pendingMessageAutoDispatch";
import { ensureSessionAwake } from "@/app/session/sessionWakeService";
import { delay } from "@/utils/delay";

const WAKE_ON_RPC_METHODS = new Set([
    'readFile',
    'openFilePreview',
    'readFilePreviewChunk',
    'closeFilePreview',
    'openFileDownload',
    'readFileDownloadChunk',
    'closeFileDownload',
    'openFileUpload',
    'writeFileUploadChunk',
    'closeFileUpload',
    'openSharedFile',
    'readSharedFileChunk',
    'closeSharedFile',
    'openToolImagePreview',
    'readToolImagePreviewChunk',
    'closeToolImagePreview',
    'listDirectory',
    'getDirectoryTree',
    'ripgrep',
    'difftastic',
    'getDiffDetail',
    'getToolOutput',
    'bash',
    'writeFile',
    'permission',
    'permission-mode-changed',
    'switch',
    'abort',
    'sideQuestionAsk',
    'sideQuestionPoll',
    'sideQuestionCancel',
    'sideQuestionClose',
    'scheduled-task-followup',
    'scheduled-task-cancel',
    'getSessionUsage',
    'session-peer-send',
    'session-peer-read',
    'session-peer-info',
    'session-peer-control',
]);

const VIEW_SHARED_SESSION_RPC_METHODS = new Set([
    'readFile',
    'openFilePreview',
    'readFilePreviewChunk',
    'closeFilePreview',
    'openFileDownload',
    'readFileDownloadChunk',
    'closeFileDownload',
    'listDirectory',
    'getDirectoryTree',
    'ripgrep',
]);

const EDIT_SHARED_SESSION_RPC_METHODS = new Set([
    ...VIEW_SHARED_SESSION_RPC_METHODS,
    'abort',
    'permission',
    'switch',
]);

const ADMIN_SHARED_SESSION_RPC_METHODS = new Set([
    ...EDIT_SHARED_SESSION_RPC_METHODS,
    'bash',
    'writeFile',
]);

function canSharedUserCallSessionRpc(accessLevel: 'view' | 'edit' | 'admin', rpcMethod: string): boolean {
    switch (accessLevel) {
        case 'view':
            return VIEW_SHARED_SESSION_RPC_METHODS.has(rpcMethod);
        case 'edit':
            return EDIT_SHARED_SESSION_RPC_METHODS.has(rpcMethod);
        case 'admin':
            return ADMIN_SHARED_SESSION_RPC_METHODS.has(rpcMethod);
        default:
            return false;
    }
}

export type RpcCallResult = { ok: true, result: any } | { ok: false, error: string };

/**
 * Forwards an RPC call to the socket registered for its method, the caller's own or, for a
 * shared session, the owner's. The caller is the socket that made the call, or null when it
 * came over HTTP (the watch and the iPhone's notification actions, which hold no socket).
 */
export async function forwardRpcCall(userId: string, data: any, rpcListeners: Map<string, Socket>, callerSocket: Socket | null): Promise<RpcCallResult> {
    try {
        const { method, params } = data ?? {};

        if (!method || typeof method !== 'string') {
            return {
                ok: false,
                error: 'Invalid parameters: method is required'
            };
        }

        let targetSocket = rpcListeners.get(method);

        // If not found in current user's listeners, check if this is a shared session
        if (!targetSocket || !targetSocket.connected) {
            const colonIndex = method.indexOf(':');
            if (colonIndex > 0) {
                const sessionId = method.substring(0, colonIndex);
                const rpcMethod = method.substring(colonIndex + 1);
                const access = await checkSessionAccess(userId, sessionId);
                if (access && !access.isOwner && access.level !== 'owner') {
                    if (!canSharedUserCallSessionRpc(access.level, rpcMethod)) {
                        return {
                            ok: false,
                            error: 'Forbidden'
                        };
                    }

                    // Look up the session owner and try their RPC listeners
                    const session = await db.session.findUnique({
                        where: { id: sessionId },
                        select: { accountId: true }
                    });
                    if (session) {
                        const ownerListeners = getOrCreateUserRpcListeners(session.accountId);
                        const ownerSocket = ownerListeners.get(method);
                        if (ownerSocket?.connected) {
                            targetSocket = ownerSocket;
                        }
                    }
                }
            }
        }

        if (!targetSocket || !targetSocket.connected) {
            // If this is a session-scoped RPC targeting a hibernated session, wake it transparently.
            const colonIndex = method.indexOf(':');
            if (colonIndex > 0) {
                const sessionId = method.substring(0, colonIndex);
                const rpcMethod = method.substring(colonIndex + 1);
                if (WAKE_ON_RPC_METHODS.has(rpcMethod)) {
                    const session = await db.session.findUnique({
                        where: { id: sessionId },
                        select: { accountId: true, hibernatedMachineId: true },
                    });
                    if (session?.hibernatedMachineId) {
                        const isOwner = session.accountId === userId;
                        let allowed = isOwner;
                        if (!isOwner) {
                            const access = await checkSessionAccess(userId, sessionId);
                            allowed = Boolean(access && !access.isOwner && access.level !== 'owner' && canSharedUserCallSessionRpc(access.level, rpcMethod));
                        }
                        if (allowed) {
                            const wakeResult = await ensureSessionAwake(session.accountId, sessionId);
                            if (wakeResult.ok) {
                                const listeners = isOwner ? rpcListeners : getOrCreateUserRpcListeners(session.accountId);
                                // Wait briefly for the woken CLI's `rpc-register` to arrive right after socket connect
                                const deadline = Date.now() + 1500;
                                while (Date.now() < deadline) {
                                    const wokenSocket = listeners.get(method);
                                    if (wokenSocket?.connected) {
                                        targetSocket = wokenSocket;
                                        break;
                                    }
                                    await delay(50);
                                }
                            }
                        }
                    }
                }
            }
        }

        if (!targetSocket || !targetSocket.connected) {
            return {
                ok: false,
                error: 'RPC method not available'
            };
        }

        // Don't allow calling your own socket
        if (targetSocket === callerSocket) {
            // log({ module: 'websocket-rpc' }, `RPC call failed: Attempted self-call on method ${method}`);
            return {
                ok: false,
                error: 'Cannot call RPC on the same socket'
            };
        }

        // Log RPC call initiation
        const startTime = Date.now();
        // log({ module: 'websocket-rpc' }, `RPC call initiated: ${callerSocket?.id} -> ${method} (target: ${targetSocket.id})`);

        // Forward the RPC request to the target socket using emitWithAck
        try {
            // Codex native history operations may include process shutdown and app-server startup.
            const nativeHistory = [':codex-archive-session', ':codex-fork-session', ':codex-duplicate-session']
                .some(suffix => method.endsWith(suffix));
            const filePreview = method.endsWith(':openFilePreview') || method.endsWith(':openFileDownload');
            const response = await targetSocket.timeout(nativeHistory ? 110000 : filePreview ? 60000 : 30000).emitWithAck('rpc-request', {
                method,
                params
            });

            const duration = Date.now() - startTime;
            // log({ module: 'websocket-rpc' }, `RPC call succeeded: ${method} (${duration}ms)`);

            // Eagerly clear thinking state on abort completion.
            // The CLI sends session-alive { thinking: false } via volatile emit,
            // but that may arrive after this ack or be dropped entirely.
            if (method.endsWith(':abort')) {
                const sessionId = method.substring(0, method.length - ':abort'.length);
                const { turnEnded } = updateThinkingState(sessionId, false, Date.now());
                if (turnEnded) {
                    await dispatchNextPendingIfPossible({ ownerId: userId, sessionId });
                }
            }

            return {
                ok: true,
                result: response
            };

        } catch (error) {
            const duration = Date.now() - startTime;
            const errorMsg = error instanceof Error ? error.message : 'RPC call failed';
            // log({ module: 'websocket-rpc' }, `RPC call failed: ${method} - ${errorMsg} (${duration}ms)`);

            // Timeout or error occurred
            return {
                ok: false,
                error: errorMsg
            };
        }
    } catch (error) {
        // log({ module: 'websocket', level: 'error' }, `Error in rpc-call: ${error}`);
        return {
            ok: false,
            error: 'Internal error'
        };
    }
}

export function rpcHandler(userId: string, socket: Socket, rpcListeners: Map<string, Socket>) {
    
    // RPC register - Register this socket as a listener for an RPC method
    socket.on('rpc-register', async (data: any) => {
        try {
            const { method } = data;

            if (!method || typeof method !== 'string') {
                socket.emit('rpc-error', { type: 'register', error: 'Invalid method name' });
                return;
            }

            // Check if method was already registered
            const previousSocket = rpcListeners.get(method);
            if (previousSocket && previousSocket !== socket) {
                // log({ module: 'websocket-rpc' }, `RPC method ${method} re-registered: ${previousSocket.id} -> ${socket.id}`);
            }

            // Register this socket as the listener for this method
            rpcListeners.set(method, socket);

            socket.emit('rpc-registered', { method });
            // log({ module: 'websocket-rpc' }, `RPC method registered: ${method} on socket ${socket.id} (user: ${userId})`);
            // log({ module: 'websocket-rpc' }, `Active RPC methods for user ${userId}: ${Array.from(rpcListeners.keys()).join(', ')}`);
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in rpc-register: ${error}`);
            socket.emit('rpc-error', { type: 'register', error: 'Internal error' });
        }
    });

    // RPC unregister - Remove this socket as a listener for an RPC method
    socket.on('rpc-unregister', async (data: any) => {
        try {
            const { method } = data;

            if (!method || typeof method !== 'string') {
                socket.emit('rpc-error', { type: 'unregister', error: 'Invalid method name' });
                return;
            }

            if (rpcListeners.get(method) === socket) {
                rpcListeners.delete(method);
                // log({ module: 'websocket-rpc' }, `RPC method unregistered: ${method} from socket ${socket.id} (user: ${userId})`);

                if (rpcListeners.size === 0) {
                    rpcListeners.delete(userId);
                    // log({ module: 'websocket-rpc' }, `All RPC methods unregistered for user ${userId}`);
                } else {
                    // log({ module: 'websocket-rpc' }, `Remaining RPC methods for user ${userId}: ${Array.from(rpcListeners.keys()).join(', ')}`);
                }
            } else {
                // log({ module: 'websocket-rpc' }, `RPC unregister ignored: ${method} not registered on socket ${socket.id}`);
            }

            socket.emit('rpc-unregistered', { method });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in rpc-unregister: ${error}`);
            socket.emit('rpc-error', { type: 'unregister', error: 'Internal error' });
        }
    });

    // RPC call - Call an RPC method on another socket of the same user
    socket.on('rpc-call', async (data: any, callback: (response: any) => void) => {
        const response = await forwardRpcCall(userId, data, rpcListeners, socket);
        if (callback) {
            callback(response);
        }
    });

    socket.on('disconnect', () => {

        const methodsToRemove: string[] = [];
        for (const [method, registeredSocket] of rpcListeners.entries()) {
            if (registeredSocket === socket) {
                methodsToRemove.push(method);
            }
        }

        if (methodsToRemove.length > 0) {
            // log({ module: 'websocket-rpc' }, `Cleaning up RPC methods on disconnect for socket ${socket.id}: ${methodsToRemove.join(', ')}`);
            methodsToRemove.forEach(method => rpcListeners.delete(method));
        }

        if (rpcListeners.size === 0) {
            rpcListeners.delete(userId);
            // log({ module: 'websocket-rpc' }, `All RPC listeners removed for user ${userId}`);
        }
    });
}
