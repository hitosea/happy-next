import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';

vi.mock('react-native', () => ({
    Platform: { OS: 'web' },
    Dimensions: {
        get: () => ({ width: 1280, height: 800, scale: 2, fontScale: 1 }),
        addEventListener: () => ({ remove: () => {} }),
    },
    Appearance: {
        getColorScheme: () => 'dark',
        addChangeListener: () => ({ remove: () => {} }),
    },
}));

const require = createRequire(import.meta.url);
const unistylesRoot = path.dirname(require.resolve('react-native-unistyles/package.json'));

class FakeHTMLElement {
    constructor(public readonly tag: string) {}
}

describe('react-native-unistyles web DOM cleanup patch', () => {
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalHTMLElement = globalThis.HTMLElement;

    let domMatches = false;
    let servicesMod: any;
    let createUnistylesRef: any;

    const installFakeDom = () => {
        domMatches = false;
        (globalThis as any).window = {
            matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
            addEventListener: () => {},
            removeEventListener: () => {},
            innerWidth: 1280,
            innerHeight: 800,
            devicePixelRatio: 2,
        };
        (globalThis as any).HTMLElement = FakeHTMLElement;
        (globalThis as any).document = {
            getElementById: vi.fn(() => null),
            querySelector: vi.fn(() => (domMatches ? new FakeHTMLElement('div') : null)),
            createElement: vi.fn(() => ({ id: '', textContent: '', sheet: { insertRule: vi.fn(), deleteRule: vi.fn(), cssRules: [] } })),
            head: { appendChild: vi.fn() },
            documentElement: { style: {} },
        };
    };

    beforeAll(async () => {
        installFakeDom();
        servicesMod = await import(path.join(unistylesRoot, 'lib/module/web/services.js'));
        ({ createUnistylesRef } = await import(path.join(unistylesRoot, 'lib/module/web/utils/createUnistylesRef.js')));
    }, 60_000);

    beforeEach(() => {
        installFakeDom();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(() => {
        (globalThis as any).window = originalWindow;
        (globalThis as any).document = originalDocument;
        (globalThis as any).HTMLElement = originalHTMLElement;
    });

    it('removes detached HTMLElements and empty hash entries on unmount and node swap via createUnistylesRef', async () => {
        const { registry, shadowRegistry } = servicesMod.services;
        registry.stylesCounter.clear();
        registry.stylesCache.clear();
        shadowRegistry.disposeMap.clear();

        const cssRemoveSpy = vi.spyOn(registry.css, 'remove').mockImplementation(() => {});
        const disposeSpy = vi.fn();
        const hash = 'un_test_cleanup_1';
        registry.stylesCache.add(hash);
        shadowRegistry.disposeMap.set(hash, disposeSpy);

        const el1 = new FakeHTMLElement('div');
        const el2 = new FakeHTMLElement('div');
        const refCallback = createUnistylesRef([{ hash }]);
        expect(typeof refCallback).toBe('function');

        // Mount el1
        refCallback(el1);
        expect(registry.stylesCounter.get(hash)?.has(el1)).toBe(true);
        expect(registry.stylesCounter.get(hash)?.size).toBe(1);

        // Swap to el2: el1 must be removed immediately
        refCallback(el2);
        expect(registry.stylesCounter.get(hash)?.has(el1)).toBe(false);
        expect(registry.stylesCounter.get(hash)?.has(el2)).toBe(true);
        expect(registry.stylesCounter.get(hash)?.size).toBe(1);

        // Unmount el2: both element and empty Set entry must be removed, and CSS/dispose cleaned up
        refCallback(null);
        expect(registry.stylesCounter.has(hash)).toBe(false);

        await Promise.resolve();
        await Promise.resolve();
        expect(cssRemoveSpy).toHaveBeenCalledWith(hash);
        expect(registry.stylesCache.has(hash)).toBe(false);
        expect(disposeSpy).toHaveBeenCalledTimes(1);
        expect(shadowRegistry.disposeMap.has(hash)).toBe(false);
    });

    it('keeps active CSS when another element re-registers the same hash before microtask flush', async () => {
        const { registry, shadowRegistry } = servicesMod.services;
        registry.stylesCounter.clear();
        registry.stylesCache.clear();
        shadowRegistry.disposeMap.clear();

        const cssRemoveSpy = vi.spyOn(registry.css, 'remove').mockImplementation(() => {});
        const hash = 'un_test_remount_2';
        registry.stylesCache.add(hash);

        const el1 = new FakeHTMLElement('div');
        const el2 = new FakeHTMLElement('div');
        const ref1 = createUnistylesRef([{ hash }]);
        const ref2 = createUnistylesRef([{ hash }]);

        ref1(el1);
        ref1(null);
        ref2(el2);

        await Promise.resolve();
        expect(cssRemoveSpy).not.toHaveBeenCalled();
        expect(registry.stylesCounter.get(hash)?.has(el2)).toBe(true);
        expect(registry.stylesCounter.get(hash)?.size).toBe(1);

        // Cleanup el2 afterwards
        ref2(null);
        await Promise.resolve();
        expect(registry.stylesCounter.has(hash)).toBe(false);
        expect(cssRemoveSpy).toHaveBeenCalledWith(hash);
    });

    it('patches Pressable, createUnistylesRef, and registry in both module and commonjs builds', () => {
        for (const rel of [
            'lib/module/components/native/Pressable.js',
            'lib/commonjs/components/native/Pressable.js',
            'lib/module/web/utils/createUnistylesRef.js',
            'lib/commonjs/web/utils/createUnistylesRef.js',
            'lib/module/web/registry.js',
            'lib/commonjs/web/registry.js',
        ]) {
            const content = fs.readFileSync(path.join(unistylesRoot, rel), 'utf8');
            if (rel.endsWith('Pressable.js')) {
                expect(content).toContain('if (storedRef && storedRef !== ref)');
                expect(content).toContain('UnistylesShadowRegistry.remove(storedRef, classNames?.hash)');
            } else if (rel.endsWith('createUnistylesRef.js')) {
                expect(content).toContain('if (storedRef.current && storedRef.current !== ref)');
                expect(content).toContain('shadowRegistry.remove(storedRef.current, classNames?.hash)');
                expect(content).not.toContain('shadowRegistry.remove(storedRef,');
            } else if (rel.endsWith('registry.js')) {
                expect(content).toContain('this.stylesCounter.delete(hash);');
            }
        }
    });
});
