import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { QuickCommand } from '@/utils/quickCommands';

const mocks = vi.hoisted(() => ({
    sheet: { present: vi.fn(), dismiss: vi.fn() },
    sheetRenderCount: 0,
    quickCommands: [] as QuickCommand[],
    setQuickCommands: vi.fn(),
    confirm: vi.fn(),
}));

vi.mock('@expo/vector-icons', () => ({ Octicons: 'Icon', Ionicons: 'Icon' }));
vi.mock('@gorhom/bottom-sheet', () => ({
    BottomSheetModal: 'BottomSheetModal',
    BottomSheetView: 'SheetView',
    BottomSheetScrollView: 'SheetScroll',
    BottomSheetTextInput: 'Input',
}));
vi.mock('react-native', () => ({
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'web' },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    TextInput: 'Input',
    View: 'View',
    useWindowDimensions: () => ({ height: 800, width: 1200 }),
}));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: () => ({}), hairlineWidth: 1 },
    useUnistyles: () => ({
        theme: {
            dark: false,
            colors: {
                surface: '#fff',
                surfaceHigh: '#f5f5f5',
                surfaceHighest: '#eee',
                text: '#111',
                textSecondary: '#666',
                textLink: '#007aff',
                status: { error: '#ff3b30' },
                floatingOverlay: { divider: '#ddd' },
            },
        },
    }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/AppBottomSheet', () => ({
    AppBottomSheet: React.forwardRef((props: { children: React.ReactNode }, ref) => {
        mocks.sheetRenderCount += 1;
        React.useImperativeHandle(ref, () => mocks.sheet);
        return React.createElement('Sheet', null, props.children);
    }),
}));
vi.mock('@/components/glassSheet', () => ({ sheetFill: (color: string) => color, sheetSafeAreaBottom: () => 0 }));
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('@/components/Switch', () => ({ Switch: 'Switch' }));
vi.mock('@/modal', () => ({ Modal: { confirm: (...args: unknown[]) => mocks.confirm(...args) } }));
vi.mock('@/sync/storage', () => ({
    useSettingMutable: () => [
        mocks.quickCommands,
        (next: QuickCommand[]) => {
            mocks.quickCommands = next;
            mocks.setQuickCommands(next);
        },
    ],
}));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { QuickCommandsSheet } from './QuickCommandsSheet';

let renderer: ReturnType<typeof create>;

function renderSheet(props?: Partial<React.ComponentProps<typeof QuickCommandsSheet>>) {
    const element = React.createElement(QuickCommandsSheet, {
        visible: true,
        mode: 'agent-prompt',
        repoKey: 'org/repo',
        onTrigger: vi.fn(),
        onClose: vi.fn(),
        ...props,
    });
    act(() => {
        if (renderer) {
            renderer.update(element);
        } else {
            renderer = create(element);
        }
    });
}

function findInputByPlaceholder(placeholder: string) {
    const input = renderer.root.findAllByType('Input').find((node: any) => node.props.placeholder === placeholder);
    expect(input).toBeDefined();
    return input;
}

function pressButtonWithText(label: string) {
    const button = renderer.root.findAllByType('Pressable').find((node: any) =>
        node.findAllByType('Text').some((text: any) => text.props.children === label));
    expect(button).toBeDefined();
    act(() => { button.props.onPress(); });
}

function pressButtonWithAccessibilityLabel(label: string) {
    const button = renderer.root.findAllByType('Pressable').find((node: any) =>
        node.props.accessibilityLabel === label);
    expect(button).toBeDefined();
    act(() => { button.props.onPress(); });
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.sheetRenderCount = 0;
    mocks.quickCommands = [];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
    act(() => {
        renderer?.unmount();
    });
    renderer = undefined as any;
});

describe('QuickCommandsSheet', () => {
    it('keeps editor typing state inside AppBottomSheet without re-rendering the portal wrapper', () => {
        renderSheet({ visible: true });
        expect(mocks.sheet.present).toHaveBeenCalledTimes(1);

        // Open new quick command editor from empty state
        pressButtonWithText('quickCommands.createFirst');
        const rendersBeforeTyping = mocks.sheetRenderCount;

        // Simulate IME / incremental typing in name and content fields
        act(() => {
            findInputByPlaceholder('quickCommands.namePlaceholder').props.onChangeText('y');
        });
        expect(findInputByPlaceholder('quickCommands.namePlaceholder').props.value).toBe('y');
        act(() => {
            findInputByPlaceholder('quickCommands.namePlaceholder').props.onChangeText('yi');
        });
        expect(findInputByPlaceholder('quickCommands.namePlaceholder').props.value).toBe('yi');
        act(() => {
            findInputByPlaceholder('quickCommands.namePlaceholder').props.onChangeText('一');
        });
        expect(findInputByPlaceholder('quickCommands.namePlaceholder').props.value).toBe('一');

        act(() => {
            findInputByPlaceholder('quickCommands.contentPlaceholderPrompt').props.onChangeText('y');
        });
        act(() => {
            findInputByPlaceholder('quickCommands.contentPlaceholderPrompt').props.onChangeText('yi');
        });
        expect(findInputByPlaceholder('quickCommands.contentPlaceholderPrompt').props.value).toBe('yi');

        // AppBottomSheet (and therefore @gorhom/portal) must NOT re-render during typing
        expect(mocks.sheetRenderCount).toBe(rendersBeforeTyping);

        // Save creates the command and returns to list view
        pressButtonWithAccessibilityLabel('common.save');
        expect(mocks.setQuickCommands).toHaveBeenCalledTimes(1);
        expect(mocks.quickCommands).toHaveLength(1);
        expect(mocks.quickCommands[0].name).toBe('一');
        expect(mocks.quickCommands[0].content).toBe('yi');
        expect(mocks.sheetRenderCount).toBe(rendersBeforeTyping);
    });

    it('keeps search input typing inside AppBottomSheet and resets to list on reopen', () => {
        mocks.quickCommands = Array.from({ length: 6 }, (_, i) => ({
            id: `cmd-${i}`,
            name: `Command ${i}`,
            content: `Prompt ${i}`,
            scope: 'global',
            action: 'agent-prompt',
        }));

        renderSheet({ visible: true });
        const rendersBeforeTyping = mocks.sheetRenderCount;

        act(() => {
            findInputByPlaceholder('quickCommands.searchPlaceholder').props.onChangeText('y');
        });
        act(() => {
            findInputByPlaceholder('quickCommands.searchPlaceholder').props.onChangeText('yi');
        });
        expect(findInputByPlaceholder('quickCommands.searchPlaceholder').props.value).toBe('yi');
        expect(mocks.sheetRenderCount).toBe(rendersBeforeTyping);

        // Enter editor, then close and reopen — should reset back to list view with cleared search
        pressButtonWithAccessibilityLabel('quickCommands.newTitle');
        expect(findInputByPlaceholder('quickCommands.namePlaceholder')).toBeDefined();

        renderSheet({ visible: false });
        renderSheet({ visible: true });
        expect(findInputByPlaceholder('quickCommands.searchPlaceholder').props.value).toBe('');
    });
});
