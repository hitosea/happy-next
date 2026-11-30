import { useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import * as Updates from 'expo-updates';

// OTA updates are checked from the app root (startUpdateChecks in app/_layout.tsx) at launch and
// whenever the app comes back to the foreground, whatever screen is open; a downloaded update is
// shared here so the banner (UpdateBanner) shows it and applies it on tap.
const CHECK_COOLDOWN_MS = 5 * 60 * 1000;

let updateAvailable = false;
let isChecking = false;
let lastCheckAt = 0;
const listeners = new Set<() => void>();

function setUpdateAvailable(value: boolean) {
    updateAvailable = value;
    listeners.forEach((listener) => listener());
}

async function clearUpdatesLogSafely() {
    try {
        await Updates.clearLogEntriesAsync();
    } catch {
        // Best-effort: ignore errors surfaced to JS
    }
}

async function checkForUpdates(force = false) {
    if (__DEV__ || Platform.OS === 'web' || !Updates.isEnabled || isChecking || updateAvailable) {
        return;
    }
    const now = Date.now();
    if (!force && now - lastCheckAt < CHECK_COOLDOWN_MS) {
        return;
    }
    isChecking = true;
    lastCheckAt = now;
    try {
        const update = await Updates.checkForUpdateAsync();
        if (update.isAvailable) {
            await Updates.fetchUpdateAsync();
            setUpdateAvailable(true);
        }
    } catch (error) {
        console.error('Error checking for updates:', error);
    } finally {
        // Defensive: native only purges logs older than a day at cold start, so trim them
        // during long-lived sessions too. The real fix for bloated logs is expo-updates
        // >= 29.0.18 (no more download-progress entries).
        // Note: on Android this still reads the whole file, so it won't rescue an already-huge log.
        await clearUpdatesLogSafely();
        isChecking = false;
    }
}

/** Checks now and on every return to the foreground (throttled); returns the cleanup */
export function startUpdateChecks() {
    checkForUpdates(true);
    const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') {
            checkForUpdates();
        }
    });
    return () => subscription.remove();
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

async function reloadApp() {
    if (Platform.OS === 'web') {
        window.location.reload();
    } else {
        try {
            await Updates.reloadAsync();
        } catch (error) {
            console.error('Error reloading app:', error);
        }
    }
}

export function useUpdates() {
    return {
        updateAvailable: useSyncExternalStore(subscribe, () => updateAvailable),
        reloadApp,
    };
}
