/**
 * Generic RPC handler manager for session and machine clients
 * Manages RPC method registration, encryption/decryption, and handler execution
 */

import { logger as defaultLogger } from '@/ui/logger';
import { decodeBase64, encodeBase64, encrypt, decrypt } from '@/api/encryption';
import {
    RpcHandler,
    RpcHandlerMap,
    RpcRequest,
    RpcHandlerConfig,
} from './types';
import { Socket } from 'socket.io-client';

// The methods the server itself calls, with plaintext params: dispatching orchestrator tasks (whose
// content is sealed with the orchestrator key), and asking about the machine for the orchestrator.
// Every other call comes from the user's apps and sessions and must be encrypted with this
// manager's key, so the server cannot make one up (run a shell command, spawn a session).
const PLAINTEXT_METHODS = new Set([
    'orchestrator-sealed-shell-dispatch',
    'orchestrator-sealed-transfer-dispatch',
    'orchestrator-sealed-transfer-source',
    'orchestrator-cancel',
    'scheduled-task-dispatch',
    'scheduled-task-cancel',
    'scheduled-task-followup',
    'machine-identity',
    'detect-providers',
    'antigravity-list-models',
    'qoder-list-models',
    'agent-list-models',
    // Cross-session peer RPCs: outer envelope is `{ sealed: base64 }` encrypted with the account key
    'session-peer-info',
    'session-peer-read',
    'session-peer-send',
    'session-peer-spawn',
    'session-peer-control',
    'emulator-peer-control',
    'computer-peer-control',
]);

export type RpcInterceptor<TRequest = any, TResponse = any> = (
    params: TRequest,
) => Promise<{ handled: true; result: TResponse } | { handled: false }>;

export class RpcHandlerManager {
    private handlers: RpcHandlerMap = new Map();
    private interceptors = new Map<string, RpcInterceptor[]>();
    private readonly scopePrefix: string;
    private readonly encryptionKey: Uint8Array;
    private readonly encryptionVariant: 'legacy' | 'dataKey';
    private readonly logger: (message: string, data?: any) => void;
    private readonly onResult?: (method: string, params: any, result: any) => void;
    private socket: Socket | null = null;

    constructor(config: RpcHandlerConfig) {
        this.scopePrefix = config.scopePrefix;
        this.encryptionKey = config.encryptionKey;
        this.encryptionVariant = config.encryptionVariant;
        this.logger = config.logger || ((msg, data) => defaultLogger.debug(msg, data));
        this.onResult = config.onResult;
    }

    /**
     * Register an RPC handler for a specific method
     * @param method - The method name (without prefix)
     * @param handler - The handler function
     */
    registerHandler<TRequest = any, TResponse = any>(
        method: string,
        handler: RpcHandler<TRequest, TResponse>
    ): void {
        const prefixedMethod = this.getPrefixedMethod(method);

        // Store the handler
        this.handlers.set(prefixedMethod, handler);

        if (this.socket) {
            this.socket.emit('rpc-register', { method: prefixedMethod });
        }
    }

    /**
     * Register a pre-handler interceptor for a specific RPC method.
     * Interceptors run before the registered handler (and survive handler overrides)
     * so shared session-level features (like cross-machine bridge approvals) can claim
     * their own request IDs without interfering with agent-specific handlers.
     */
    registerInterceptor<TRequest = any, TResponse = any>(
        method: string,
        interceptor: RpcInterceptor<TRequest, TResponse>,
    ): void {
        const prefixedMethod = this.getPrefixedMethod(method);
        const list = this.interceptors.get(prefixedMethod) ?? [];
        list.push(interceptor);
        this.interceptors.set(prefixedMethod, list);

        if (this.socket && !this.handlers.has(prefixedMethod)) {
            this.socket.emit('rpc-register', { method: prefixedMethod });
        }
    }

    /**
     * Handle an incoming RPC request
     * @param request - The RPC request data
     * @param callback - The response callback
     */
    async handleRequest(
        request: RpcRequest,
    ): Promise<any> {
        try {
            const handler = this.handlers.get(request.method);
            const interceptors = this.interceptors.get(request.method);

            if (!handler && (!interceptors || interceptors.length === 0)) {
                this.logger('[RPC] [ERROR] Method not found', { method: request.method });
                const errorResponse = { error: 'Method not found' };
                const encryptedError = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, errorResponse));
                return encryptedError;
            }

            // Server-originated RPC calls (e.g. orchestrator dispatch/cancel) send params
            // as plain objects. Client-originated calls (e.g. spawn-session from mobile app)
            // send params as base64-encrypted strings. Detect and handle both.
            const isPlaintext = typeof request.params !== 'string';
            if (isPlaintext && !PLAINTEXT_METHODS.has(request.method.slice(this.scopePrefix.length + 1))) {
                throw new Error('This method takes encrypted params only');
            }
            const decryptedParams = isPlaintext
                ? request.params
                : decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(request.params));

            let result: any;
            let intercepted = false;
            if (interceptors && interceptors.length > 0) {
                for (const interceptor of interceptors) {
                    const outcome = await interceptor(decryptedParams);
                    if (outcome.handled) {
                        result = outcome.result;
                        intercepted = true;
                        break;
                    }
                }
            }

            if (!intercepted) {
                if (!handler) {
                    this.logger('[RPC] [ERROR] Method not found after interceptors', { method: request.method });
                    const errorResponse = { error: 'Method not found' };
                    const encryptedError = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, errorResponse));
                    return encryptedError;
                }
                // Call the handler
                this.logger('[RPC] Calling handler', { method: request.method });
                result = await handler(decryptedParams);
                this.logger('[RPC] Handler returned', { method: request.method, hasResult: result !== undefined });
            }
            const unprefixedMethod = request.method.startsWith(`${this.scopePrefix}:`)
                ? request.method.slice(this.scopePrefix.length + 1)
                : request.method;
            try {
                this.onResult?.(unprefixedMethod, decryptedParams, result);
            } catch {
                // Observer errors must never break RPC responses
            }

            // Plaintext requests get plaintext responses
            if (isPlaintext) {
                return result;
            }

            // Encrypt and return the response
            const encryptedResponse = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, result));
            this.logger('[RPC] Sending encrypted response', { method: request.method, responseLength: encryptedResponse.length });
            return encryptedResponse;
        } catch (error) {
            this.logger('[RPC] [ERROR] Error handling request', { error });
            const errorResponse = {
                error: error instanceof Error ? error.message : 'Unknown error'
            };
            // For plaintext requests, return plain error; for encrypted, return encrypted error
            if (typeof request.params !== 'string') {
                return errorResponse;
            }
            return encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, errorResponse));
        }
    }

    onSocketConnect(socket: Socket): void {
        this.socket = socket;
        const registered = new Set<string>([
            ...this.handlers.keys(),
            ...this.interceptors.keys(),
        ]);
        for (const prefixedMethod of registered) {
            socket.emit('rpc-register', { method: prefixedMethod });
        }
    }

    onSocketDisconnect(): void {
        this.socket = null;
    }

    /**
     * Get the number of registered handlers
     */
    /**
     * Runs a registered handler in-process (e.g. a session aborting its own turn); resolves to
     * undefined when the method has no handler.
     */
    async invokeLocal(method: string, params?: unknown): Promise<unknown> {
        return this.handlers.get(this.getPrefixedMethod(method))?.(params);
    }

    getHandlerCount(): number {
        return this.handlers.size;
    }

    /**
     * Check if a handler is registered
     * @param method - The method name (without prefix)
     */
    hasHandler(method: string): boolean {
        const prefixedMethod = this.getPrefixedMethod(method);
        return this.handlers.has(prefixedMethod);
    }

    /**
     * Clear all handlers
     */
    clearHandlers(): void {
        this.handlers.clear();
        this.logger('Cleared all RPC handlers');
    }

    /**
     * Get the prefixed method name
     * @param method - The method name
     */
    private getPrefixedMethod(method: string): string {
        return `${this.scopePrefix}:${method}`;
    }
}

/**
 * Factory function to create an RPC handler manager
 */
export function createRpcHandlerManager(config: RpcHandlerConfig): RpcHandlerManager {
    return new RpcHandlerManager(config);
}