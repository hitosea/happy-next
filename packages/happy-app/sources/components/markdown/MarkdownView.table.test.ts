import { beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create, type ReactTestInstance } from 'react-test-renderer';

const mockPlatform = vi.hoisted(() => ({
    OS: 'web' as 'web' | 'ios',
    select: (options: Record<string, unknown>) =>
        (mockPlatform.OS === 'web' ? options.web : options.ios) ?? options.default,
}));
const mockDesktop = vi.hoisted(() => {
    const listeners = new Set<(value: boolean) => void>();
    return {
        platform: null as 'macos' | 'windows' | null,
        isWindowFullscreen: false,
        setWindowFullscreen(value: boolean) {
            this.isWindowFullscreen = value;
            listeners.forEach((listener) => listener(value));
        },
        subscribeFullscreen(listener: (value: boolean) => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        handleTitleBarMouseDown: vi.fn(),
    };
});

vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Modal: 'NativeModal',
    Platform: mockPlatform,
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
    Gesture: { LongPress: () => ({ minDuration: () => ({ onStart: () => ({ runOnJS: () => ({}) }) }) }) },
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
const mockSetStringAsync = vi.hoisted(() => vi.fn(async () => {}));
const mockShowCopiedToast = vi.hoisted(() => vi.fn());

vi.mock('expo-clipboard', () => ({ setStringAsync: mockSetStringAsync }));
vi.mock('expo-haptics', () => ({ impactAsync: vi.fn() }));
vi.mock('@/components/haptics', () => ({ hapticsLight: vi.fn() }));
vi.mock('@/components/Toast', () => ({ showCopiedToast: mockShowCopiedToast, ToastHost: () => null }));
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
vi.mock('@/hooks/useIsTouchDevice', () => ({
    useIsTouchDevice: () => mockPlatform.OS !== 'web',
}));
vi.mock('@/utils/sessionDirectoryNavigation', () => ({
    getCachedLocalPathKind: () => null,
    resolveAmbiguousLocalLinkRoute: vi.fn(async () => ''),
}));
vi.mock('happy-wire', () => ({
    showsAsImage: () => false,
    localImagePathFromMarkdownUrl: () => null,
}));
vi.mock('@/desktop/desktopWindowUtils', () => ({
    MACOS_TITLE_BAR_HEIGHT: 38,
    MACOS_TRAFFIC_LIGHT_GUTTER: 86,
    getDesktopPlatform: () => mockDesktop.platform,
    getDesktopTitleBarDragProps: (enabled: boolean) =>
        enabled
            ? {
                'data-tauri-drag-region': true,
                onMouseDown: (...args: unknown[]) => mockDesktop.handleTitleBarMouseDown(...args),
            }
            : {},
}));
vi.mock('@/desktop/useDesktopWindowFullscreen', () => ({
    useDesktopWindowFullscreen: (enabled: boolean) => {
        const [value, setValue] = React.useState(enabled ? mockDesktop.isWindowFullscreen : false);
        React.useEffect(() => {
            if (!enabled) {
                setValue(false);
                return;
            }
            setValue(mockDesktop.isWindowFullscreen);
            return mockDesktop.subscribeFullscreen(setValue);
        }, [enabled]);
        return value;
    },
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
        mockPlatform.OS = 'web';
        mockDesktop.platform = null;
        mockDesktop.isWindowFullscreen = false;
        mockDesktop.handleTitleBarMouseDown.mockClear();
        mockPlatform.OS = 'ios';
        mockSetStringAsync.mockClear();
        mockShowCopiedToast.mockClear();
    });

    it('renders a synchronous semantic HTML table on web without async onLayout row measurement', () => {
        mockPlatform.OS = 'web';
        const markdown = [
            '| 优先级 | 命令 | 核心功能 |',
            '| --- | --- | --- |',
            '| **P1** | `/compact`<br>*(参数提示)* | 补全菜单显示 |',
            '| **P2** | **`/review [base\\|commit\\|custom]`** | 跨 Agent 审查 |',
        ].join('\n');

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });

        // Web uses a native HTML <table> so the browser aligns rows in one pass with no onLayout jump
        const tables = renderer.root.findAll((node: ReactTestInstance) => node.type === 'table');
        expect(tables).toHaveLength(1);
        expect(findMeasuredCellViews(renderer.root)).toHaveLength(0);

        const headerCells = renderer.root.findAll((node: ReactTestInstance) => node.type === 'th');
        const bodyRows = renderer.root.findAll((node: ReactTestInstance) => node.type === 'tbody')[0]
            .findAll((node: ReactTestInstance) => node.type === 'tr');
        expect(headerCells).toHaveLength(3);
        expect(bodyRows).toHaveLength(2);

        const secondRowCells = bodyRows[1].findAll((node: ReactTestInstance) => node.type === 'td');
        expect(secondRowCells).toHaveLength(3);
        const commandText = secondRowCells[1]
            .findAll((node: ReactTestInstance) => node.type === 'Text' && typeof node.props.children === 'string')
            .map((node: ReactTestInstance) => node.props.children)
            .join('');
        expect(commandText).toBe('/review [base|commit|custom]');

        act(() => {
            renderer.unmount();
        });
    });

    it('aligns native rows on the first frame from line-break estimates and avoids shrink-then-grow flicker', () => {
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

        // Before any onLayout fires, rows are already aligned to their estimated line heights (48, 72)
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 72, 48, 72]);

        // If the shorter column reports layout first, the row must NOT shrink to 24 before col 1 measures
        act(() => {
            cells[1].props.onLayout({ nativeEvent: { layout: { width: 120, height: 24 } } });
        });
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 72, 48, 72]);

        // Once sibling columns report layout, measured heights still refine rows when needed
        act(() => {
            cells[0].props.onLayout({ nativeEvent: { layout: { width: 120, height: 52 } } });
            cells[2].props.onLayout({ nativeEvent: { layout: { width: 200, height: 24 } } });
            cells[3].props.onLayout({ nativeEvent: { layout: { width: 200, height: 76 } } });
        });

        expect(getSyncedMinHeights(renderer.root)).toEqual([52, 76, 52, 76]);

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

        // Header row keeps its previously measured height (48), row 1 immediately estimates 72,
        // and new row 2 immediately estimates 24 before onLayout fires.
        // Column-first order: [col0-row0, col0-row1, col0-row2, col1-row0, col1-row1, col1-row2]
        expect(getSyncedMinHeights(renderer.root)).toEqual([48, 72, 24, 48, 72, 24]);

        cells = findMeasuredCellViews(renderer.root);
        act(() => {
            // Row 1 col 1 measures 72; transient 0-height during route hide is ignored; row 2 lays out at 24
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

    it('reveals desktop copy and fullscreen controls on hover, copies raw markdown, and hides copy on touch devices', async () => {
        mockPlatform.OS = 'web';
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

        const findCopyButton = () => renderer.root.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'common.copy'
        );
        const findExpandButton = () => renderer.root.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'files.preview.fullscreen'
        );

        // Desktop pointer: invisible until the table is hovered, then slightly transparent
        // until the pointer is over each control itself.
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
        expect(opacityOf(findCopyButton())).toBe(0);
        expect(opacityOf(findExpandButton())).toBe(0);

        act(() => {
            hoverTarget[0].props.onMouseEnter();
        });
        expect(opacityOf(findCopyButton())).toBe(0.9);
        expect(opacityOf(findExpandButton())).toBe(0.9);

        act(() => {
            findCopyButton().props.onMouseEnter();
        });
        expect(opacityOf(findCopyButton())).toBe(1);
        expect(opacityOf(findExpandButton())).toBe(0.9);

        await act(async () => {
            await findCopyButton().props.onPress();
        });
        expect(mockSetStringAsync).toHaveBeenCalledWith(markdown);
        expect(mockShowCopiedToast).toHaveBeenCalledTimes(1);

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

        // Fullscreen modal also provides a copy button in the top-right toolbar next to close
        const modalCopyButton = modals[0].find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'common.copy'
        );
        await act(async () => {
            await modalCopyButton.props.onPress();
        });
        expect(mockSetStringAsync).toHaveBeenCalledTimes(2);
        expect(mockSetStringAsync).toHaveBeenLastCalledWith(markdown);
        expect(mockShowCopiedToast).toHaveBeenCalledTimes(2);

        act(() => {
            renderer.unmount();
        });

        // Mobile / touch devices hide the inline copy button, but still get copy in fullscreen modal
        mockPlatform.OS = 'ios';
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });
        expect(
            renderer.root.findAll(
                (node: ReactTestInstance) =>
                    node.type === 'Pressable' && node.props.accessibilityLabel === 'common.copy'
            )
        ).toHaveLength(0);
        const mobileExpandBar = renderer.root.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'files.preview.fullscreen'
        );
        await act(async () => {
            mobileExpandBar.props.onPress();
        });
        const iosModal = renderer.root.find(
            (node: ReactTestInstance) => node.type === 'NativeModal' && node.props.visible === true
        );
        const iosModalCopyButton = iosModal.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'common.copy'
        );
        await act(async () => {
            await iosModalCopyButton.props.onPress();
        });
        expect(mockSetStringAsync).toHaveBeenCalledTimes(3);
        expect(mockSetStringAsync).toHaveBeenLastCalledWith(markdown);

        act(() => {
            renderer.unmount();
        });
    });

    it('clears macOS desktop traffic lights in the fullscreen modal header and drops the gutter in native fullscreen', () => {
        mockDesktop.platform = 'macos';
        mockDesktop.isWindowFullscreen = false;
        const markdown = '| A | B |\n|---|---|\n| 1 | 2 |';

        let renderer!: ReturnType<typeof create>;
        act(() => {
            renderer = create(React.createElement(MarkdownView, { markdown }));
        });

        const expandButton = renderer.root.find(
            (node: ReactTestInstance) =>
                node.type === 'Pressable' && node.props.accessibilityLabel === 'files.preview.fullscreen'
        );
        act(() => {
            expandButton.props.onPress();
        });

        const readHeaderStyle = () => {
            const modal = renderer.root.find(
                (node: ReactTestInstance) => node.type === 'NativeModal' && node.props.visible === true
            );
            const header = modal.find(
                (node: ReactTestInstance) => node.type === 'View' && node.props['data-tauri-drag-region'] === true
            );
            const merged = Object.assign(
                {},
                ...(Array.isArray(header.props.style) ? header.props.style : [header.props.style]).filter(Boolean)
            );
            return { header, merged };
        };

        const windowed = readHeaderStyle();
        expect(windowed.merged.height).toBe(38);
        expect(windowed.merged.paddingLeft).toBe(86);
        expect(windowed.merged.paddingTop).toBe(0);
        expect(windowed.merged.paddingBottom).toBe(0);

        act(() => {
            mockDesktop.setWindowFullscreen(true);
        });

        const nativeFullscreen = readHeaderStyle();
        expect(nativeFullscreen.merged.height).toBe(38);
        expect(nativeFullscreen.merged.paddingLeft).toBe(12);

        act(() => {
            renderer.unmount();
        });
    });
});
