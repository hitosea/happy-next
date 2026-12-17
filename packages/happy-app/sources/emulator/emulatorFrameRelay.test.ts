import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMULATOR_FRAME_EVENT, type EmulatorRelayedFrame } from 'happy-wire';

let socketHandler: ((frame: EmulatorRelayedFrame) => void) | null = null;
const onMessage = vi.fn((_event: string, handler: (frame: EmulatorRelayedFrame) => void) => {
    socketHandler = handler;
    return () => {
        socketHandler = null;
    };
});

vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        onMessage: (...args: [string, (frame: EmulatorRelayedFrame) => void]) => onMessage(...args),
    },
}));

import { subscribeEmulatorFrames } from './emulatorFrameRelay';

function makeFrame(machineId: string, deviceId: string, seq = 1): EmulatorRelayedFrame {
    return {
        machineId,
        deviceId,
        seq,
        codec: 'h264',
        payload: 'ciphertext',
    };
}

beforeEach(() => {
    onMessage.mockClear();
    socketHandler = null;
});

describe('subscribeEmulatorFrames', () => {
    it('routes each device only its own frames', () => {
        const first = vi.fn();
        const second = vi.fn();
        const stopFirst = subscribeEmulatorFrames('m1', 'dev-a', first);
        const stopSecond = subscribeEmulatorFrames('m1', 'dev-b', second);

        expect(onMessage).toHaveBeenCalledWith(EMULATOR_FRAME_EVENT, expect.any(Function));

        socketHandler?.(makeFrame('m1', 'dev-a', 1));
        socketHandler?.(makeFrame('m1', 'dev-b', 2));
        socketHandler?.(makeFrame('m2', 'dev-a', 3));

        expect(first).toHaveBeenCalledTimes(1);
        expect(first).toHaveBeenCalledWith(expect.objectContaining({ machineId: 'm1', deviceId: 'dev-a', seq: 1 }));
        expect(second).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledWith(expect.objectContaining({ machineId: 'm1', deviceId: 'dev-b', seq: 2 }));

        stopFirst();
        stopSecond();
    });

    it('registers once and releases the socket handler when the last subscriber leaves', () => {
        const stopFirst = subscribeEmulatorFrames('m1', 'dev-a', vi.fn());
        const stopSecond = subscribeEmulatorFrames('m1', 'dev-b', vi.fn());

        expect(onMessage).toHaveBeenCalledTimes(1);

        stopFirst();
        expect(socketHandler).not.toBeNull();

        stopSecond();
        expect(socketHandler).toBeNull();
    });

    it('continues notifying sibling handlers if one unsubscribes mid-dispatch', () => {
        let stopFirst: (() => void) | null = null;
        const second = vi.fn();
        stopFirst = subscribeEmulatorFrames('m1', 'dev-a', () => {
            stopFirst?.();
        });
        const stopSecond = subscribeEmulatorFrames('m1', 'dev-a', second);

        socketHandler?.(makeFrame('m1', 'dev-a', 1));
        expect(second).toHaveBeenCalledTimes(1);

        stopSecond();
    });
});
