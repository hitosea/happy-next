import { describe, expect, it, vi } from 'vitest';
import { RpcHandlerManager } from './RpcHandlerManager';

describe('RpcHandlerManager plaintext peer RPC allowlist', () => {
    const key = new Uint8Array(32).fill(7);

    it('accepts plaintext outer envelope for session-peer-control', async () => {
        const manager = new RpcHandlerManager({
            scopePrefix: 'sub-1',
            encryptionKey: key,
            encryptionVariant: 'legacy',
            logger: () => {},
        });
        const handler = vi.fn(async (params: any) => ({ sealed: `ack:${params.sealed}` }));
        manager.registerHandler('session-peer-control', handler);

        const result = await manager.handleRequest({
            method: 'sub-1:session-peer-control',
            params: { sealed: 'ciphertext-123' } as any,
        });

        expect(handler).toHaveBeenCalledWith({ sealed: 'ciphertext-123' });
        expect(result).toEqual({ sealed: 'ack:ciphertext-123' });
    });

    it('rejects plaintext params for non-allowlisted session methods', async () => {
        const manager = new RpcHandlerManager({
            scopePrefix: 'sub-1',
            encryptionKey: key,
            encryptionVariant: 'legacy',
            logger: () => {},
        });
        const handler = vi.fn(async () => ({ ok: true }));
        manager.registerHandler('bash', handler);

        const result = await manager.handleRequest({
            method: 'sub-1:bash',
            params: { command: 'whoami' } as any,
        });

        expect(handler).not.toHaveBeenCalled();
        expect(result).toEqual({ error: 'This method takes encrypted params only' });
    });
});
