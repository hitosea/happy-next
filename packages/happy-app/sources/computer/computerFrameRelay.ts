import { COMPUTER_FRAME_EVENT, type ComputerRelayedFrame } from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';

type FrameHandler = (frame: ComputerRelayedFrame) => void;

const handlers = new Map<string, Set<FrameHandler>>();
let detach: (() => void) | null = null;

export function computerRelayKey(machineId: string, targetKey: string): string {
    return `${machineId}:${targetKey}`;
}

function dispatch(frame: ComputerRelayedFrame): void {
    if (!frame || !frame.machineId || !frame.targetKey) {
        return;
    }
    // Copy the set before iterating so a handler unsubscribing mid-dispatch
    // cannot disturb delivery to sibling listeners on the same target.
    for (const handler of [
        ...(handlers.get(computerRelayKey(frame.machineId, frame.targetKey)) ?? []),
    ]) {
        handler(frame);
    }
}

/**
 * Receives relayed E2EE frames for one `(machineId, targetKey)` computer desktop stream.
 *
 * `apiSocket.onMessage` keeps a single handler per Socket.IO event, so this relay
 * registers once for `COMPUTER_FRAME_EVENT` and fans each frame out by key.
 */
export function subscribeComputerFrames(
    machineId: string,
    targetKey: string,
    handler: FrameHandler,
): () => void {
    const key = computerRelayKey(machineId, targetKey);
    const forKey = handlers.get(key) ?? new Set<FrameHandler>();
    forKey.add(handler);
    handlers.set(key, forKey);
    if (!detach) {
        detach = apiSocket.onMessage(COMPUTER_FRAME_EVENT, dispatch);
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
