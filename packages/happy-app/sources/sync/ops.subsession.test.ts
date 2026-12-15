import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getState: vi.fn(),
    applySessions: vi.fn(),
    emitWithAck: vi.fn(),
    encryptRaw: vi.fn(),
    decryptRaw: vi.fn(),
    getSessionEncryption: vi.fn(),
}));

vi.mock('./apiSocket', () => ({ apiSocket: mocks }));
vi.mock('./sync', () => ({ sync: { encryption: { getSessionEncryption: mocks.getSessionEncryption } } }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ applySessions: mocks.applySessions, ...mocks.getState() }) } }));

import { sessionSetNotificationsMuted, sessionSetSubsessionAutoCallback } from './ops';

describe('sessionSetSubsessionAutoCallback', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.getSessionEncryption.mockReturnValue({
            encryptRaw: mocks.encryptRaw,
            decryptRaw: mocks.decryptRaw,
        });
        mocks.encryptRaw.mockImplementation(async (value) => JSON.stringify(value));
        mocks.decryptRaw.mockImplementation(async (value) => JSON.parse(value));
    });

    it('updates metadata.subsession.autoCallback and applies it to local storage immediately', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                'sub-1': {
                    id: 'sub-1',
                    parentSessionId: 'parent-1',
                    subsessionDepth: 1,
                    metadataVersion: 3,
                    metadata: {
                        path: '/repo',
                        host: 'h',
                        subsession: {
                            parentSessionId: 'parent-1',
                            depth: 1,
                            autoCallback: true,
                            status: 'running',
                        },
                    },
                },
            },
        });
        mocks.emitWithAck.mockResolvedValue({ result: 'success', version: 4 });

        const res = await sessionSetSubsessionAutoCallback('sub-1', false);

        expect(res.version).toBe(4);
        expect(res.metadata.subsession).toEqual({
            parentSessionId: 'parent-1',
            depth: 1,
            autoCallback: false,
            status: 'running',
        });
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 'sub-1',
            expectedVersion: 3,
            metadata: JSON.stringify(res.metadata),
        });
        expect(mocks.applySessions).toHaveBeenCalledWith([
            expect.objectContaining({
                id: 'sub-1',
                metadataVersion: 4,
                metadata: res.metadata,
            }),
        ]);
    });

    it('preserves concurrent CLI subsession metadata fields on version-mismatch retry', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                'sub-1': {
                    id: 'sub-1',
                    parentSessionId: 'parent-1',
                    subsessionDepth: 1,
                    metadataVersion: 3,
                    metadata: {
                        path: '/repo',
                        host: 'h',
                        subsession: {
                            parentSessionId: 'parent-1',
                            depth: 1,
                            autoCallback: true,
                            status: 'running',
                        },
                    },
                },
            },
        });
        mocks.emitWithAck
            .mockResolvedValueOnce({
                result: 'version-mismatch',
                version: 4,
                metadata: JSON.stringify({
                    path: '/repo',
                    host: 'h',
                    subsession: {
                        parentSessionId: 'parent-1',
                        depth: 1,
                        autoCallback: true,
                        status: 'completed',
                        lastEndedAt: 123456,
                    },
                }),
            })
            .mockResolvedValueOnce({ result: 'success', version: 5 });

        const res = await sessionSetSubsessionAutoCallback('sub-1', false);

        expect(res.version).toBe(5);
        expect(res.metadata.subsession).toEqual({
            parentSessionId: 'parent-1',
            depth: 1,
            autoCallback: false,
            status: 'completed',
            lastEndedAt: 123456,
        });
    });

    it('rejects non-subsession sessions', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                'root-1': {
                    id: 'root-1',
                    metadataVersion: 1,
                    metadata: { path: '/repo', host: 'h' },
                },
            },
        });

        await expect(sessionSetSubsessionAutoCallback('root-1', false)).rejects.toThrow(/not a subsession/);
        expect(mocks.emitWithAck).not.toHaveBeenCalled();
    });
});

describe('sessionSetNotificationsMuted', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.getSessionEncryption.mockReturnValue({
            encryptRaw: mocks.encryptRaw,
            decryptRaw: mocks.decryptRaw,
        });
        mocks.encryptRaw.mockImplementation(async (value) => JSON.stringify(value));
        mocks.decryptRaw.mockImplementation(async (value) => JSON.parse(value));
    });

    it('updates metadata.notificationsMuted and applies it to local storage immediately', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                'root-1': {
                    id: 'root-1',
                    metadataVersion: 2,
                    metadata: { path: '/repo', host: 'h' },
                },
            },
        });
        mocks.emitWithAck.mockResolvedValue({ result: 'success', version: 3 });

        const res = await sessionSetNotificationsMuted('root-1', true);

        expect(res.version).toBe(3);
        expect(res.metadata.notificationsMuted).toBe(true);
        expect(mocks.applySessions).toHaveBeenCalledWith([
            expect.objectContaining({
                id: 'root-1',
                metadataVersion: 3,
                metadata: expect.objectContaining({ notificationsMuted: true }),
            }),
        ]);
    });

    it('merges into latest metadata on version-mismatch retry', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                'sub-1': {
                    id: 'sub-1',
                    parentSessionId: 'parent-1',
                    metadataVersion: 1,
                    metadata: { path: '/repo', host: 'h', notificationsMuted: true },
                },
            },
        });
        mocks.emitWithAck
            .mockResolvedValueOnce({
                result: 'version-mismatch',
                version: 2,
                metadata: JSON.stringify({ path: '/repo', host: 'h', name: 'Renamed', notificationsMuted: true }),
            })
            .mockResolvedValueOnce({ result: 'success', version: 3 });

        const res = await sessionSetNotificationsMuted('sub-1', false);

        expect(res.version).toBe(3);
        expect(res.metadata).toEqual({
            path: '/repo',
            host: 'h',
            name: 'Renamed',
            notificationsMuted: false,
        });
    });
});
