import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

describe('MainView native tab icons', () => {
    test('uses a navigation asset for the Workspace native bottom tab icon', () => {
        const source = readFileSync(join(__dirname, 'MainView.tsx'), 'utf8');

        expect(source).toContain("focusedIcon: require('@/assets/images/navigation/workspace.png')");
        expect(existsSync(join(__dirname, '../assets/images/navigation/workspace.png'))).toBe(true);
    });

    test('keeps native tab indices aligned with route keys', () => {
        const source = readFileSync(join(__dirname, 'MainView.tsx'), 'utf8');
        expect(source).toContain("key={nativeTabRoutes.map((route) => route.key).join(':')}");
        expect(source).toContain('nativeTabRoutes.findIndex(r => r.key === activeTab)');
        expect(source).toContain('({ index: nativeActiveIndex, routes: nativeTabRoutes })');
        expect(source).toContain('navigationState={nativeNavigationState}');
        expect(source).not.toContain('<TabView key={activeTab}');
    });
});
