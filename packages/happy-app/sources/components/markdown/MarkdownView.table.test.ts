import { beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create, type ReactTestInstance } from 'react-test-renderer';

vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Modal: 'NativeModal',
    Platform: { OS: 'web', select: (options: Record<string, unknown>) => options.web ?? options.default },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    View: 'View',
}));
vi.mock('expo-router', () => ({
    Link: 'Link',
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('react-native-gesture-handler', () => ({
    Gesture: { LongPress: () => ({ minDuration: () => ({ onStart: () => ({}) }) }) },
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: {
        hairlineWidth: 0.5,
        create: (factory: (theme: any) => any) =>
            factory({
                colors: {
                    divider: '#333',
                    surface: '#111',
                    surfacePressed: '#333',
                    surfaceHigh: '#222',
                    surfaceHighest: '#2a2a2a',
                    text: '#fff',
                    textSecondary: '#aaa',
                    textLink: '#4af',
                    box: { warning: { background: '#332', border: '#664' } },
                },
            }),
    },
    useUnistyles: () => ({
        theme: {
            colors: {
                divider: '#333',
                surface: '#111',
                surfacePressed: '#333',
                surfaceHigh: '#222',
                text: '#fff',
                textSecondary: '#aaa',
            },
        },
    }),
}));
vi.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-native-keyboard-controller', () => ({
    KeyboardController: { isVisible: () => false, dismiss: async () => {} },
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('../StyledText', () => ({ Text: 'Text' }));
vi.mock('@/constants/Typography', () => ({
    Typography: {
        default: () => ({}),
        mono: () => ({}),
    },
}));
vi.mock('../SimpleSyntaxHighlighter', () => ({ SimpleSyntaxHighlighter: 'SimpleSyntaxHighlighter' }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-haptics', () => ({ impactAsync: vi.fn() }));
vi.mock('@/components/haptics', () => ({ hapticsLight: vi.fn() }));
vi.mock('@/components/Toast', () => ({ showCopiedToast: vi.fn() }));
vi.mock('./MermaidRenderer', () => ({ MermaidRenderer: 'MermaidRenderer' }));
vi.mock('@/components/ImageViewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/components/LongPressCopy', () => ({
    LongPressCopy: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/sharedFiles/SharedFiles', () => ({
    SharedImage: 'SharedImage',
    SharedFileCard: 'SharedFileCard',
}));
vi.mock('@/hooks/useWebHorizontalScroll', () => ({
    useWebHorizontalScroll: () => ({ scrollViewProps: {}, wheelProps: {} }),
}));
vi.mock('happy-wire', () => ({
    showsAsImage: () => false,
    localImagePathFromMarkdownUrl: () => null,
}));

import { MarkdownView } from './MarkdownView';

function findMeasuredCellViews(root: ReactTestInstance): ReactTestInstance[] {
    return root.findAll(
        (node: ReactTestInstance) =>
            node.type === 'View' &&
            node.props.collapsable === false &&
            typeof node.props.onLayout === 'function'
    );
}

function getSyncedMinHeights(root: ReactTestInstance): (number | undefined)[] {
    return findMeasuredCellViews(root).map((node) => {
        const styleArray = Array.isArray(node.parent?.props.style)
            ? node.parent?.props.style
            : [node.parent?.props.style];
        const minHeightEntry = styleArray.find(
            (entry: any) => entry && typeof entry === 'object' && 'minHeight' in entry
        );
        return minHeightEntry?.minHeight;
    });
}

describe('MarkdownView table row alignment', () => {
    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    });

    it('synchronizes header and body row heights across columns without waiting for container layout', () => {
        const markdown = [
            '| 场景<br>（表头换行） | 示例内容 |',
            '| --- | --- |',
            '| 单行 | 第一行<br>第二行<br>第三行 |',
        ].join('\n');

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });

        // Column-first order: [col0-row0, col0-row1, col1-row0, col1-row1]
        const cells = findMeasuredCellViews(renderer.root);
        expect(cells).toHaveLength(4);

        act(() => {
            cells[0].props.onLayout({ nativeEvent: { layout: { width: 120, height: 48 } } });
            cells[1].props.onLayout({ nativeEvent: { layout: { width: 120, height: 24 } } });
            cells[2].props.onLayout({ nativeEvent: { layout: { width: 200, height: 24 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 200, height: 72 } } });
        });

        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 72, 48, 72]);

        act(() => {
            renderer.unmount();
        });
    });

    it('holds a row height through one-point measurement flips while streaming', () => {
        const markdown = [
            '| 列1 | 列2 |',
            '| --- | --- |',
            '| A | B |',
        ].join('\n');

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });

        const cells = findMeasuredCellViews(renderer.root);
        act(() => {
            cells[0].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[1].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[2].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([24, 24, 24, 24]);

        // The same single line measures 25 on a later layout pass; that one-point flip is noise and
        // must not move the row in either direction.
        act(() => {
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 25 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 25 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([24, 24, 24, 24]);

        // A cumulative change of two points is no longer noise and is applied.
        act(() => {
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 26 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([24, 26, 24, 26]);

        // Reflow by a whole line still resizes the row, and shrinking back also applies.
        act(() => {
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 48 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([24, 48, 24, 48]);

        act(() => {
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([24, 24, 24, 24]);

        act(() => {
            renderer.unmount();
        });
    });

    it('updates row heights when streaming expands a cell or appends new rows, and ignores hidden zero-height layouts', () => {
        const initialMarkdown = [
            '| 列1 | 列2 |',
            '| --- | --- |',
            '| A | 第一行 |',
        ].join('\n');

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown: initialMarkdown }));
        });

        let cells = findMeasuredCellViews(renderer.root);
        act(() => {
            cells[0].props.onLayout({ nativeEvent: { layout: { width: 80, height: 48 } } });
            cells[1].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[2].props.onLayout({ nativeEvent: { layout: { width: 140, height: 24 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 140, height: 24 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 24, 48, 24]);

        // Streaming appends <br> lines to row 1 and adds row 2
        const streamedMarkdown = [
            '| 列1 | 列2 |',
            '| --- | --- |',
            '| A | 第一行<br>第二行<br>第三行 |',
            '| B | 新行 |',
        ].join('\n');

        act(() => {
            renderer.update(React.createElement(MarkdownView, { markdown: streamedMarkdown }));
        });

        // Header row keeps its previously measured height (48) even without re-firing onLayout
        // Column-first order: [col0-row0, col0-row1, col0-row2, col1-row0, col1-row1, col1-row2]
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 24, undefined, 48, 24, undefined]);

        cells = findMeasuredCellViews(renderer.root);
        act(() => {
            // Row 1 col 1 grows to 72; transient 0-height during route hide is ignored; row 2 lays out at 24
            cells[4].props.onLayout({ nativeEvent: { layout: { width: 140, height: 72 } } });
            cells[4].props.onLayout({ nativeEvent: { layout: { width: 0, height: 0 } } });
            cells[2].props.onLayout({ nativeEvent: { layout: { width: 80, height: 24 } } });
            cells[5].props.onLayout({ nativeEvent: { layout: { width: 140, height: 24 } } });
        });

        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 72, 24, 48, 72, 24]);

        // Cell shrinks back to 24
        act(() => {
            cells[4].props.onLayout({ nativeEvent: { layout: { width: 140, height: 24 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 24, 24, 48, 24, 24]);

        act(() => {
            renderer.unmount();
        });
    });

    it('reveals the fullscreen control on hover and opens the table viewer', () => {
        const markdown = [
            '| 列1 | 列2 |',
            '| --- | --- |',
            '| A | B |',
        ].join('\n');

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });

        const hoverTarget = renderer.root.findAll(
            (node: ReactTestInstance) =>
                node.type === 'View' && typeof node.props.onMouseEnter === 'function'
        );
        expect(hoverTarget).toHaveLength(1);

        const findExpandButton = () => renderer.root.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'files.preview.fullscreen'
        );

        // Desktop pointer: invisible until the table is hovered, then slightly transparent
        // until the pointer is over the control itself.
        const opacityOf = (node: ReactTestInstance) => {
            const entries = Array.isArray(node.props.style) ? node.props.style : [node.props.style];
            return entries.reduce(
                (value: number, entry: any) =>
                    entry && typeof entry === 'object' && typeof entry.opacity === 'number'
                        ? entry.opacity
                        : value,
                1
            );
        };
        expect(opacityOf(findExpandButton())).toBe(0);

        act(() => {
            hoverTarget[0].props.onMouseEnter();
        });
        expect(opacityOf(findExpandButton())).toBe(0.9);

        act(() => {
            findExpandButton().props.onMouseEnter();
        });
        expect(opacityOf(findExpandButton())).toBe(1);

        act(() => {
            findExpandButton().props.onPress();
        });

        const modals = renderer.root.findAll(
            (node: ReactTestInstance) => node.type === 'NativeModal' && node.props.visible === true
        );
        expect(modals).toHaveLength(1);
        expect(
            renderer.root.findAll(
                (node: ReactTestInstance) =>
                    node.type === 'Text' && node.props.children === 'markdown.tableTitle'
            )
        ).toHaveLength(1);

        act(() => {
            renderer.unmount();
        });
    });
});
