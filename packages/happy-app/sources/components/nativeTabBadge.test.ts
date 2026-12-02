import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
    getInboxTabBadge,
    getSessionsTabBadge,
    getWorkspaceTabBadge,
    NATIVE_STATIC_DOT_BADGE,
} from './nativeTabBadge';

describe('nativeTabBadge helpers', () => {
    test('inbox badge prioritizes friend request count over content dot', () => {
        expect(getInboxTabBadge(0, false)).toEqual({});
        expect(getInboxTabBadge(0, true, '#FF3B30')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#FF3B30',
        });
        expect(getInboxTabBadge(5, true, '#FF3B30')).toEqual({
            badge: '5',
            badgeBackgroundColor: '#FF3B30',
            badgeTextColor: '#FFFFFF',
        });
        expect(getInboxTabBadge(120, false, '#FF453A')).toEqual({
            badge: '99+',
            badgeBackgroundColor: '#FF453A',
            badgeTextColor: '#FFFFFF',
        });
    });

    test('sessions badge maps switcher dot states to static multi-color dots', () => {
        expect(getSessionsTabBadge('none')).toEqual({});
        expect(getSessionsTabBadge('attention')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#FF9500',
        });
        expect(getSessionsTabBadge('thinking')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#007AFF',
        });
        expect(getSessionsTabBadge('completed')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#007AFF',
        });
    });

    test('workspace badge maps scheduled task dots to static multi-color dots', () => {
        expect(getWorkspaceTabBadge('none')).toEqual({});
        expect(getWorkspaceTabBadge('error')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#FF3B30',
        });
        expect(getWorkspaceTabBadge('warning')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#FF9500',
        });
        expect(getWorkspaceTabBadge('running')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#007AFF',
        });
        expect(getWorkspaceTabBadge('completed')).toEqual({
            badge: NATIVE_STATIC_DOT_BADGE,
            badgeBackgroundColor: '#007AFF',
        });
    });

    test('react-native-bottom-tabs patch covers iOS & Android colors and selection persistence without tab-bar pulsing', () => {
        const patch = readFileSync(
            join(__dirname, '../../patches/react-native-bottom-tabs+1.4.0.patch'),
            'utf8',
        );
        // iOS ObjC++ & Swift color plumbing
        expect(patch).toContain('lhs.badgeBackgroundColor == rhs.badgeBackgroundColor');
        expect(patch).toContain('lhs.badgeTextColor == rhs.badgeTextColor');
        // iOS keeps dot & text badges on selectedImage with custom colors
        expect(patch).toContain('func addingTextBadge(');
        expect(patch).toContain('item.selectedImage = selectedIcon.addingTextBadge(');
        expect(patch).toContain('item.selectedImage = selectedIcon.addingDotBadge(');
        expect(patch).not.toContain('DotBadgePulseController');
        // Android clearText without pulse animator
        expect(patch).toContain('badge.clearText()');
        expect(patch).not.toContain('startBadgePulse');
    });
});
