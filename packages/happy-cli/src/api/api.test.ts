import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiClient } from './api';
import { encrypt } from './encryption';
import axios from 'axios';
import { connectionState } from '@/utils/serverConnectionErrors';

// Use vi.hoisted to ensure mock functions are available when vi.mock factory runs
const { mockPost, mockIsAxiosError } = vi.hoisted(() => ({
    mockPost: vi.fn(),
    mockIsAxiosError: vi.fn(() => true)
}));

vi.mock('axios', () => ({
    default: {
        post: mockPost,
        isAxiosError: mockIsAxiosError
    },
    isAxiosError: mockIsAxiosError
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn()
    }
}));

// Mock encryption utilities
vi.mock('./encryption', () => ({
    decodeBase64: vi.fn((data: string) => data),
    encodeBase64: vi.fn((data: any) => data),
    decrypt: vi.fn((data: any) => data),
    encrypt: vi.fn((data: any) => data)
}));

// Mock configuration
vi.mock('./configuration', () => ({
    configuration: {
        serverUrl: 'https://api.example.com'
    }
}));

// Mock libsodium encryption
vi.mock('./libsodiumEncryption', () => ({
    libsodiumEncryptForPublicKey: vi.fn((data: any) => new Uint8Array(32))
}));

// Global test metadata
const testMetadata = {
    path: '/tmp',
    host: 'localhost',
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happy-next',
    happyLibDir: '/home/user/.happy/lib',
    happyToolsDir: '/home/user/.happy/tools'
};

const testMachineMetadata = {
    host: 'localhost',
    platform: 'darwin',
    happyCliVersion: '1.0.0',
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happy-next',
    happyLibDir: '/home/user/.happy/lib'
};

describe('Api server error handling', () => {
    let api: ApiClient;

    beforeEach(async () => {
        vi.clearAllMocks();
        connectionState.reset(); // Reset offline state between tests

        // Create a mock credential
        const mockCredential = {
            token: 'fake-token',
            encryption: {
                type: 'legacy' as const,
                secret: new Uint8Array(32)
            }
        };

        api = await ApiClient.create(mockCredential);
    });

    describe('getOrCreateSession', () => {
        it('should return null when Happy server is unreachable (ECONNREFUSED)', async () => {
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to throw connection refused error
            mockPost.mockRejectedValue({ code: 'ECONNREFUSED' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when Happy server cannot be found (ENOTFOUND)', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to throw DNS resolution error
            mockPost.mockRejectedValue({ code: 'ENOTFOUND' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when Happy server times out (ETIMEDOUT)', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to throw timeout error
            mockPost.mockRejectedValue({ code: 'ETIMEDOUT' });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when session endpoint returns 404', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to return 404
            mockPost.mockRejectedValue({
                response: { status: 404 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            // New unified format via connectionState.fail()
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('Session creation failed: 404')
            );

            consoleSpy.mockRestore();
        });

        it('should return null when server returns 500 Internal Server Error', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to return 500 error
            mockPost.mockRejectedValue({
                response: { status: 500 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });

        it('should return null when server returns 503 Service Unavailable', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to return 503 error
            mockPost.mockRejectedValue({
                response: { status: 503 },
                isAxiosError: true
            });

            const result = await api.getOrCreateSession({
                tag: 'test-tag',
                metadata: testMetadata,
                state: null
            });

            expect(result).toBeNull();
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });

        it('should re-throw non-connection errors', async () => {
            // Mock axios to throw a different type of error (e.g., authentication error)
            const authError = new Error('Invalid API key');
            (authError as any).code = 'UNAUTHORIZED';
            mockPost.mockRejectedValue(authError);

            await expect(
                api.getOrCreateSession({ tag: 'test-tag', metadata: testMetadata, state: null })
            ).rejects.toThrow('Failed to get or create session: Invalid API key');

            // Should not show the offline mode message
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            expect(consoleSpy).not.toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            consoleSpy.mockRestore();
        });
    });

    describe('getOrCreateMachine', () => {
        it('should return minimal machine object when server is unreachable (ECONNREFUSED)', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to throw connection refused error
            mockPost.mockRejectedValue({ code: 'ECONNREFUSED' });

            const result = await api.getOrCreateMachine({
                machineId: 'test-machine',
                metadata: testMachineMetadata,
                daemonState: {
                    status: 'running',
                    pid: 1234
                }
            });

            expect(result).toEqual({
                id: 'test-machine',
                encryptionKey: expect.any(Uint8Array),
                encryptionVariant: 'legacy',
                metadata: testMachineMetadata,
                metadataVersion: 0,
                daemonState: {
                    status: 'running',
                    pid: 1234
                },
                daemonStateVersion: 0,
            });

            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );

            consoleSpy.mockRestore();
        });

        it('should return minimal machine object when server endpoint returns 404', async () => {
            connectionState.reset();
            const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

            // Mock axios to return 404
            mockPost.mockRejectedValue({
                response: { status: 404 },
                isAxiosError: true
            });

            const result = await api.getOrCreateMachine({
                machineId: 'test-machine',
                metadata: testMachineMetadata
            });

            expect(result).toEqual({
                id: 'test-machine',
                encryptionKey: expect.any(Uint8Array),
                encryptionVariant: 'legacy',
                metadata: testMachineMetadata,
                metadataVersion: 0,
                daemonState: null,
                daemonStateVersion: 0,
            });

            // New unified format via connectionState.fail()
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('⚠️  Happy server unreachable')
            );
            expect(consoleSpy).toHaveBeenCalledWith(
                expect.stringContaining('Machine registration failed: 404')
            );

            consoleSpy.mockRestore();
        });
    });

    describe('subsession env gating', () => {
        const savedParentId = process.env.HAPPY_SUBSESSION_PARENT_ID;
        const savedDepth = process.env.HAPPY_SUBSESSION_DEPTH;
        const savedPermMode = process.env.HAPPY_INITIAL_PERMISSION_MODE;
        const savedModelMode = process.env.HAPPY_INITIAL_MODEL_MODE;

        afterEach(() => {
            if (savedParentId === undefined) delete process.env.HAPPY_SUBSESSION_PARENT_ID;
            else process.env.HAPPY_SUBSESSION_PARENT_ID = savedParentId;
            if (savedDepth === undefined) delete process.env.HAPPY_SUBSESSION_DEPTH;
            else process.env.HAPPY_SUBSESSION_DEPTH = savedDepth;
            if (savedPermMode === undefined) delete process.env.HAPPY_INITIAL_PERMISSION_MODE;
            else process.env.HAPPY_INITIAL_PERMISSION_MODE = savedPermMode;
            if (savedModelMode === undefined) delete process.env.HAPPY_INITIAL_MODEL_MODE;
            else process.env.HAPPY_INITIAL_MODEL_MODE = savedModelMode;
        });

        it('ignores HAPPY_SUBSESSION_*, HAPPY_INITIAL_PERMISSION_MODE, and HAPPY_INITIAL_MODEL_MODE for terminal-started sessions', async () => {
            process.env.HAPPY_SUBSESSION_PARENT_ID = 'parent-lead';
            process.env.HAPPY_SUBSESSION_DEPTH = '1';
            process.env.HAPPY_INITIAL_PERMISSION_MODE = 'yolo';
            process.env.HAPPY_INITIAL_MODEL_MODE = 'claude-opus-4-6:high';

            mockPost.mockResolvedValue({
                data: {
                    session: {
                        id: 'sess-term',
                        seq: 1,
                        metadata: testMetadata,
                        metadataVersion: 1,
                        agentState: null,
                        agentStateVersion: 0,
                    },
                },
            });

            await api.getOrCreateSession({
                tag: 'term-tag',
                metadata: { ...testMetadata, startedBy: 'terminal', startedFromDaemon: false },
                state: null,
            });

            const [, body] = mockPost.mock.calls[0];
            const encryptedMetadata = vi.mocked(encrypt).mock.calls[0][2];
            expect(body.parentSessionId).toBeUndefined();
            expect(encryptedMetadata.subsession).toBeUndefined();
            expect(encryptedMetadata.permissionMode).toBeUndefined();
            expect(encryptedMetadata.modelMode).toBeUndefined();
        });

        it('attaches HAPPY_SUBSESSION_*, HAPPY_INITIAL_PERMISSION_MODE, and HAPPY_INITIAL_MODEL_MODE for daemon-started sessions', async () => {
            process.env.HAPPY_SUBSESSION_PARENT_ID = 'parent-lead';
            process.env.HAPPY_SUBSESSION_DEPTH = '1';
            process.env.HAPPY_INITIAL_PERMISSION_MODE = 'yolo';
            process.env.HAPPY_INITIAL_MODEL_MODE = 'claude-opus-4-6:high';

            mockPost.mockResolvedValue({
                data: {
                    session: {
                        id: 'sess-daemon',
                        seq: 1,
                        metadata: testMetadata,
                        metadataVersion: 1,
                        agentState: null,
                        agentStateVersion: 0,
                    },
                },
            });

            await api.getOrCreateSession({
                tag: 'daemon-tag',
                metadata: { ...testMetadata, startedBy: 'daemon', startedFromDaemon: true },
                state: null,
            });

            const [, body] = mockPost.mock.calls[0];
            const encryptedMetadata = vi.mocked(encrypt).mock.calls[0][2];
            expect(body.parentSessionId).toBe('parent-lead');
            expect(encryptedMetadata.subsession).toMatchObject({
                parentSessionId: 'parent-lead',
                depth: 1,
                autoCallback: true,
                status: 'running',
            });
            expect(encryptedMetadata.permissionMode).toBe('yolo');
            expect(encryptedMetadata.modelMode).toBe('claude-opus-4-6:high');
        });
    });
});