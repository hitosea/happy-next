import { beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create, type ReactTestInstance } from 'react-test-renderer';

vi.mock('react-native', () => {
    class AnimatedValue {
        value: number;
        constructor(v: number) { this.value = v; }
        setValue(v: number) { this.value = v; }
        stopAnimation() {}
    }
    return {
        Animated: {
            Value: AnimatedValue,
            View: 'AnimatedView',
            timing: () => ({ start: (cb?: (result: { finished: boolean }) => void) => cb?.({ finished: true }) }),
        },
        Keyboard: {
            metrics: () => undefined,
            addListener: () => ({ remove: () => {} }),
        },
        Platform: { OS: 'ios' },
        StyleSheet: { create: <T,>(styles: T) => styles },
        Text: 'Text',
        useWindowDimensions: () => ({ width: 390, height: 844 }),
        View: 'View',
    };
});
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { showCopiedToast, showToast, ToastHost } from './Toast';

function findToastText(root: ReactTestInstance): string[] {
    return root
        .findAll((node: ReactTestInstance) => node.type === 'Text' && typeof node.props.children === 'string')
        .map((node: ReactTestInstance) => node.props.children);
}

describe('ToastHost stack', () => {
    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    });

    it('routes toasts to the topmost mounted ToastHost and restores the root host after unmount', () => {
        let rootRenderer!: ReturnType<typeof create>;
        let modalRenderer!: ReturnType<typeof create>;

        act(() => {
            rootRenderer = create(React.createElement(ToastHost));
        });

        act(() => {
            showCopiedToast();
        });
        expect(findToastText(rootRenderer.root)).toEqual(['common.copied']);

        // Mounting a modal ToastHost takes precedence for subsequent toasts
        act(() => {
            modalRenderer = create(React.createElement(ToastHost));
        });
        act(() => {
            showToast('In modal');
        });
        expect(findToastText(modalRenderer.root)).toEqual(['In modal']);
        expect(findToastText(rootRenderer.root)).toEqual(['common.copied']);

        // Closing the modal pops its host and restores the root ToastHost
        act(() => {
            modalRenderer.unmount();
        });
        act(() => {
            showToast('Back to root');
        });
        expect(findToastText(rootRenderer.root)).toEqual(['Back to root']);

        act(() => {
            rootRenderer.unmount();
        });
    });
});
