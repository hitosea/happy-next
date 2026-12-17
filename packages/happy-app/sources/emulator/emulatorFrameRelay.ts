import { EMULATOR_FRAME_EVENT, type EmulatorRelayedFrame } from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';

type FrameHandler = (frame: EmulatorRelayedFrame) => void;

const handlers = new Map<string, Set<FrameHandler>>();
let detach: (() => void) | null = null;

export function emulatorRelayKey(machineId: string, deviceId: string): string {
    return `${machineId}:${deviceId}`;
}

function dispatch(frame: EmulatorRelayedFrame): void {
    if (!frame || !frame.machineId || !frame.deviceId) {
        return;
    }
    // Copy the set before iterating so a handler unsubscribing mid-dispatch
    // cannot disturb delivery to sibling listeners on the same device.
    for (const handler of [...(handlers.get(emulatorRelayKey(frame.machineId, frame.deviceId)) ?? [])]) {
        handler(frame);
    }
}

/**
 * Receives relayed E2EE frames for one `(machineId, deviceId)` emulator stream.
 *
 * `apiSocket.onMessage` keeps a single handler per Socket.IO event, so this relay
 * registers once for `EMULATOR_FRAME_EVENT` and fans each frame out by key.
 */
export function subscribeEmulatorFrames(
    machineId: string,
    deviceId: string,
    handler: FrameHandler,
): () => void {
    const key = emulatorRelayKey(machineId, deviceId);
    const forKey = handlers.get(key) ?? new Set<FrameHandler>();
    forKey.add(handler);
    handlers.set(key, forKey);
    if (!detach) {
        detach = apiSocket.onMessage(EMULATOR_FRAME_EVENT, dispatch);
    }

    return () => {
        forKey.delete(handler);
        if (forKey.size === 0 && handlers.get(key) === forKey) {
            handlers.delete(key);
        }
        if (handlers.size === 0 && detach) {
            detach();
            detach = null;
        }
    };
}
