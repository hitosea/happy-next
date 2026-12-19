import { describe, expect, it } from 'vitest';
import {
    buildDisplayKeyEvent,
    getRemoteShortcutPresets,
    mapPhysicalKeyForRemote,
} from './computerKeyboard';

describe('computerKeyboard', () => {
    it('keeps physical keys 1:1 in raw mode across platforms', () => {
        expect(
            mapPhysicalKeyForRemote({
                code: 'MetaLeft',
                key: 'Meta',
                mode: 'raw',
                localPlatform: 'darwin',
                remotePlatform: 'win32',
            }),
        ).toEqual({ code: 'MetaLeft', key: 'Meta' });
        expect(
            mapPhysicalKeyForRemote({
                code: 'ControlLeft',
                key: 'Control',
                mode: 'raw',
                localPlatform: 'win32',
                remotePlatform: 'darwin',
            }),
        ).toEqual({ code: 'ControlLeft', key: 'Control' });
    });

    it('maps Mac Meta to Control when controlling Windows/Linux in smart map mode', () => {
        expect(
            mapPhysicalKeyForRemote({
                code: 'MetaLeft',
                key: 'Meta',
                mode: 'map',
                localPlatform: 'darwin',
                remotePlatform: 'win32',
            }),
        ).toEqual({ code: 'ControlLeft', key: 'Control' });
        // Physical Control stays Control so Ctrl+C works in terminals.
        expect(
            mapPhysicalKeyForRemote({
                code: 'ControlLeft',
                key: 'Control',
                mode: 'map',
                localPlatform: 'darwin',
                remotePlatform: 'linux',
            }),
        ).toEqual({ code: 'ControlLeft', key: 'Control' });
    });

    it('swaps Control and Meta when Windows/Linux controls macOS in smart map mode', () => {
        expect(
            mapPhysicalKeyForRemote({
                code: 'ControlLeft',
                key: 'Control',
                mode: 'map',
                localPlatform: 'win32',
                remotePlatform: 'darwin',
            }),
        ).toEqual({ code: 'MetaLeft', key: 'Meta' });
        expect(
            mapPhysicalKeyForRemote({
                code: 'MetaLeft',
                key: 'Meta',
                mode: 'map',
                localPlatform: 'win32',
                remotePlatform: 'darwin',
            }),
        ).toEqual({ code: 'ControlLeft', key: 'Control' });
    });

    it('ignores IME composing events and produces full physical key events with allowSystemShortcut', () => {
        expect(
            buildDisplayKeyEvent({
                action: 'down',
                event: { key: 'Process', code: 'KeyA', isComposing: true },
                mode: 'map',
                localPlatform: 'darwin',
                remotePlatform: 'win32',
            }),
        ).toBeNull();

        expect(
            buildDisplayKeyEvent({
                action: 'down',
                event: { key: 'F4', code: 'F4', altKey: true },
                mode: 'map',
                localPlatform: 'darwin',
                remotePlatform: 'win32',
            }),
        ).toEqual({
            kind: 'key',
            action: 'down',
            key: 'F4',
            code: 'F4',
            allowSystemShortcut: true,
        });
    });

    it('returns platform-appropriate shortcut presets', () => {
        expect(getRemoteShortcutPresets('win32').some((p) => p.id === 'ctrl-alt-del')).toBe(true);
        expect(getRemoteShortcutPresets('darwin').some((p) => p.id === 'spotlight')).toBe(true);
        expect(getRemoteShortcutPresets('linux').some((p) => p.id === 'ctrl-alt-t')).toBe(true);
    });
});
