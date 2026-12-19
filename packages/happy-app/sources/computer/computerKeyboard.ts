/**
 * Full-keyboard mapping utilities for the remote desktop workbench (inspired by RustDesk).
 *
 * Supports:
 * - Physical `KeyboardEvent.code` forwarding with true `down` / `up` key state tracking
 * - Two cross-platform keyboard modes:
 *   - `'map'` (smart mapping, default): maps `Cmd` ↔ `Ctrl` ergonomically when controlling
 *     a different OS family (macOS ↔ Windows/Linux), while keeping same-OS 1:1.
 *   - `'raw'` (1:1 physical passthrough): forwards physical keys directly (`Meta` → `Win/Cmd`,
 *     `Control` → `Ctrl`, `Alt` → `Alt/Option`).
 * - Platform-specific quick system shortcut presets (for combos browsers intercept or that
 *   differ across OSes, such as `Ctrl+Alt+Del`, `Win`, `Alt+Tab`, `Cmd+Space`).
 */

import type { ComputerHostPlatform, ComputerStreamInputEvent } from 'happy-wire';

export type ComputerKeyboardMode = 'map' | 'raw';

export interface ComputerKeyboardShortcutPreset {
    id: string;
    label: string;
    keys: readonly string[];
}

export interface BrowserKeyboardEventLike {
    key: string;
    code?: string;
    repeat?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
}

export function detectLocalHostPlatform(): 'darwin' | 'win32' | 'linux' {
    if (typeof navigator === 'undefined') {
        return 'linux';
    }
    const raw = (
        (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform ||
        navigator.platform ||
        navigator.userAgent ||
        ''
    ).toLowerCase();
    if (raw.includes('mac') || raw.includes('iphone') || raw.includes('ipad')) {
        return 'darwin';
    }
    if (raw.includes('win')) {
        return 'win32';
    }
    return 'linux';
}

export function isModifierDomCode(code: string): boolean {
    return (
        code === 'ShiftLeft' ||
        code === 'ShiftRight' ||
        code === 'ControlLeft' ||
        code === 'ControlRight' ||
        code === 'AltLeft' ||
        code === 'AltRight' ||
        code === 'MetaLeft' ||
        code === 'MetaRight'
    );
}

/**
 * Resolves the effective DOM `code` and canonical key label to send to the remote host,
 * applying cross-platform `Cmd` ↔ `Ctrl` mapping when `mode === 'map'`.
 */
export function mapPhysicalKeyForRemote(params: {
    code: string;
    key: string;
    mode: ComputerKeyboardMode;
    localPlatform: 'darwin' | 'win32' | 'linux';
    remotePlatform: ComputerHostPlatform | null | undefined;
}): { code: string; key: string } {
    const { code, key, mode, localPlatform, remotePlatform } = params;
    const trimmedCode = code.trim();
    const fallbackKey = key || trimmedCode || 'Unidentified';

    if (mode === 'raw' || !remotePlatform || remotePlatform === 'unknown') {
        return {
            code: trimmedCode,
            key: canonicalKeyNameFromCode(trimmedCode) ?? fallbackKey,
        };
    }

    const localIsMac = localPlatform === 'darwin';
    const remoteIsMac = remotePlatform === 'darwin';

    // Same OS family: 1:1 physical mapping.
    if (localIsMac === remoteIsMac) {
        return {
            code: trimmedCode,
            key: canonicalKeyNameFromCode(trimmedCode) ?? fallbackKey,
        };
    }

    // Cross-platform smart mapping (RustDesk-style ergonomic Cmd ↔ Ctrl):
    // - macOS client → Windows/Linux remote:
    //   Command (MetaLeft/MetaRight) acts as Control so Cmd+C/V/A/Z/S/F/W/T work naturally;
    //   physical Control stays Control so Ctrl+C still interrupts terminals.
    if (localIsMac && !remoteIsMac) {
        if (trimmedCode === 'MetaLeft') {
            return { code: 'ControlLeft', key: 'Control' };
        }
        if (trimmedCode === 'MetaRight') {
            return { code: 'ControlRight', key: 'Control' };
        }
    }

    // - Windows/Linux client → macOS remote:
    //   Swap Control ↔ Meta so Ctrl+C/V/A/Z triggers macOS Cmd+C/V/A/Z,
    //   and Win/Super sends Control for terminal Ctrl+C.
    if (!localIsMac && remoteIsMac) {
        if (trimmedCode === 'ControlLeft') {
            return { code: 'MetaLeft', key: 'Meta' };
        }
        if (trimmedCode === 'ControlRight') {
            return { code: 'MetaRight', key: 'Meta' };
        }
        if (trimmedCode === 'MetaLeft') {
            return { code: 'ControlLeft', key: 'Control' };
        }
        if (trimmedCode === 'MetaRight') {
            return { code: 'ControlRight', key: 'Control' };
        }
    }

    return {
        code: trimmedCode,
        key: canonicalKeyNameFromCode(trimmedCode) ?? fallbackKey,
    };
}

function canonicalKeyNameFromCode(code: string): string | null {
    switch (code) {
        case 'ControlLeft':
        case 'ControlRight':
            return 'Control';
        case 'MetaLeft':
        case 'MetaRight':
            return 'Meta';
        case 'AltLeft':
        case 'AltRight':
            return 'Alt';
        case 'ShiftLeft':
        case 'ShiftRight':
            return 'Shift';
        case 'Space':
            return 'Space';
        case 'Enter':
        case 'NumpadEnter':
            return 'Enter';
        case 'Escape':
            return 'Escape';
        case 'Tab':
            return 'Tab';
        case 'Backspace':
            return 'Backspace';
        case 'Delete':
            return 'Delete';
        case 'Insert':
            return 'Insert';
        case 'Home':
            return 'Home';
        case 'End':
            return 'End';
        case 'PageUp':
            return 'PageUp';
        case 'PageDown':
            return 'PageDown';
        case 'ArrowUp':
        case 'ArrowDown':
        case 'ArrowLeft':
        case 'ArrowRight':
            return code;
        default:
            if (/^Key[A-Z]$/.test(code)) {
                return code.slice(3).toLowerCase();
            }
            if (/^Digit[0-9]$/.test(code)) {
                return code.slice(5);
            }
            if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
                return code;
            }
            return null;
    }
}

export function buildDisplayKeyEvent(params: {
    action: 'down' | 'up';
    event: BrowserKeyboardEventLike;
    mode: ComputerKeyboardMode;
    localPlatform: 'darwin' | 'win32' | 'linux';
    remotePlatform: ComputerHostPlatform | null | undefined;
    restoreWindow?: boolean;
}): Extract<ComputerStreamInputEvent, { kind: 'key' }> | null {
    const { action, event, mode, localPlatform, remotePlatform, restoreWindow } = params;
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead') {
        return null;
    }
    const rawCode = typeof event.code === 'string' ? event.code.trim() : '';
    const rawKey = typeof event.key === 'string' ? event.key : '';
    if (!rawCode && !rawKey) {
        return null;
    }
    const mapped = mapPhysicalKeyForRemote({
        code: rawCode,
        key: rawKey,
        mode,
        localPlatform,
        remotePlatform,
    });
    return {
        kind: 'key',
        action,
        key: mapped.key,
        ...(mapped.code ? { code: mapped.code } : {}),
        ...(event.repeat === true ? { repeat: true } : {}),
        allowSystemShortcut: true,
        ...(restoreWindow ? { restoreWindow: true } : {}),
    };
}

export function getRemoteShortcutPresets(
    remotePlatform: ComputerHostPlatform | null | undefined,
): ComputerKeyboardShortcutPreset[] {
    if (remotePlatform === 'darwin') {
        return [
            { id: 'spotlight', label: '⌘ Space', keys: ['MetaLeft', 'Space'] },
            { id: 'app-switch', label: '⌘ Tab', keys: ['MetaLeft', 'Tab'] },
            { id: 'copy', label: '⌘ C', keys: ['MetaLeft', 'KeyC'] },
            { id: 'paste', label: '⌘ V', keys: ['MetaLeft', 'KeyV'] },
            { id: 'ctrl-c', label: '⌃ C', keys: ['ControlLeft', 'KeyC'] },
            { id: 'quit-app', label: '⌘ Q', keys: ['MetaLeft', 'KeyQ'] },
            { id: 'force-quit', label: '⌘ ⌥ Esc', keys: ['MetaLeft', 'AltLeft', 'Escape'] },
            { id: 'lock', label: '⌃ ⌘ Q', keys: ['ControlLeft', 'MetaLeft', 'KeyQ'] },
        ];
    }
    if (remotePlatform === 'win32') {
        return [
            { id: 'win', label: 'Win', keys: ['MetaLeft'] },
            { id: 'alt-tab', label: 'Alt + Tab', keys: ['AltLeft', 'Tab'] },
            { id: 'task-mgr', label: 'Ctrl + Shift + Esc', keys: ['ControlLeft', 'ShiftLeft', 'Escape'] },
            { id: 'ctrl-alt-del', label: 'Ctrl + Alt + Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
            { id: 'alt-f4', label: 'Alt + F4', keys: ['AltLeft', 'F4'] },
            { id: 'win-d', label: 'Win + D', keys: ['MetaLeft', 'KeyD'] },
            { id: 'ctrl-c', label: 'Ctrl + C', keys: ['ControlLeft', 'KeyC'] },
            { id: 'win-l', label: 'Win + L', keys: ['MetaLeft', 'KeyL'] },
        ];
    }
    return [
        { id: 'super', label: 'Super', keys: ['MetaLeft'] },
        { id: 'alt-tab', label: 'Alt + Tab', keys: ['AltLeft', 'Tab'] },
        { id: 'alt-f4', label: 'Alt + F4', keys: ['AltLeft', 'F4'] },
        { id: 'ctrl-c', label: 'Ctrl + C', keys: ['ControlLeft', 'KeyC'] },
        { id: 'ctrl-alt-t', label: 'Ctrl + Alt + T', keys: ['ControlLeft', 'AltLeft', 'KeyT'] },
        { id: 'ctrl-alt-del', label: 'Ctrl + Alt + Del', keys: ['ControlLeft', 'AltLeft', 'Delete'] },
    ];
}

/**
 * Attempts to lock browser-reserved keyboard shortcuts (e.g. Ctrl+W, Ctrl+T, Esc)
 * while in native fullscreen using the Keyboard Lock API (Chrome / Edge).
 */
export async function lockBrowserKeyboardForFullscreen(): Promise<boolean> {
    if (typeof navigator === 'undefined') {
        return false;
    }
    const kb = (navigator as unknown as { keyboard?: { lock?: (keys?: string[]) => Promise<void> } }).keyboard;
    if (!kb || typeof kb.lock !== 'function') {
        return false;
    }
    try {
        await kb.lock();
        return true;
    } catch {
        return false;
    }
}

export function unlockBrowserKeyboard(): void {
    if (typeof navigator === 'undefined') {
        return;
    }
    const kb = (navigator as unknown as { keyboard?: { unlock?: () => void } }).keyboard;
    if (!kb || typeof kb.unlock !== 'function') {
        return;
    }
    try {
        kb.unlock();
    } catch {
        // Ignore unlock errors outside fullscreen.
    }
}
