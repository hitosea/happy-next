import * as React from 'react';
import { Platform } from 'react-native';
import { isTouchPrimaryDevice } from '@/utils/deviceClass';

type Listener = () => void;

const listeners = new Set<Listener>();
let initialized = false;
let currentSnapshot = readSnapshot();

function readSnapshot(): boolean {
    if (Platform.OS !== 'web') {
        return true;
    }
    const canMatchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
    const hoverNone = canMatchMedia ? window.matchMedia('(hover: none)').matches : false;
    const pointerCoarse = canMatchMedia ? window.matchMedia('(pointer: coarse)').matches : false;
    const userAgent = typeof navigator === 'undefined' ? null : navigator.userAgent;
    const maxTouchPoints = typeof navigator === 'undefined' ? null : navigator.maxTouchPoints;
    return isTouchPrimaryDevice({
        platform: Platform.OS,
        hoverNone,
        pointerCoarse,
        userAgent,
        maxTouchPoints,
    });
}

function handleMediaChange() {
    const next = readSnapshot();
    if (next !== currentSnapshot) {
        currentSnapshot = next;
        for (const listener of listeners) {
            listener();
        }
    }
}

function attachMediaListener(query: MediaQueryList, handler: () => void) {
    if (typeof query.addEventListener === 'function') {
        query.addEventListener('change', handler);
    } else if (typeof query.addListener === 'function') {
        query.addListener(handler);
    }
}

function ensureSubscribed() {
    if (initialized || Platform.OS !== 'web' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return;
    }
    initialized = true;
    currentSnapshot = readSnapshot();
    attachMediaListener(window.matchMedia('(hover: none)'), handleMediaChange);
    attachMediaListener(window.matchMedia('(pointer: coarse)'), handleMediaChange);
}

function subscribe(listener: Listener): () => void {
    ensureSubscribed();
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot(): boolean {
    return currentSnapshot;
}

/**
 * Whether the current device uses touch as its primary input (native mobile, mobile/tablet web,
 * or any browser reporting `(hover: none)` / `(pointer: coarse)`). Shared across the app via a
 * single media-query subscription so list rows pay no per-item listener cost.
 */
export function useIsTouchDevice(): boolean {
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
