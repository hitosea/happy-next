import { describe, expect, it } from 'vitest';
import {
    hasFindShortcutHandler,
    invokeFindShortcut,
    registerFindShortcutHandler,
} from './useFindShortcut';

describe('findShortcut registry', () => {
    it('dispatches to the most recently registered handler and cleans up in LIFO order', () => {
        const calls: string[] = [];
        expect(hasFindShortcutHandler()).toBe(false);
        expect(invokeFindShortcut()).toBe(false);

        const disposeFirst = registerFindShortcutHandler(() => calls.push('first'));
        const disposeSecond = registerFindShortcutHandler(() => calls.push('second'));

        expect(hasFindShortcutHandler()).toBe(true);
        expect(invokeFindShortcut()).toBe(true);
        expect(calls).toEqual(['second']);

        disposeSecond();
        expect(invokeFindShortcut()).toBe(true);
        expect(calls).toEqual(['second', 'first']);

        disposeFirst();
        expect(hasFindShortcutHandler()).toBe(false);
        expect(invokeFindShortcut()).toBe(false);
    });
});
