import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { LoadedFilePreview } from './loadFilePreview';

const state = vi.hoisted(() => ({
    dark: false,
    loaded: null as LoadedFilePreview | null,
    loadMermaidScript: vi.fn(async () => 'window.mermaid={};'),
}));

vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Modal: 'NativeModal',
    Platform: { OS: 'web' },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Share: { share: vi.fn() },
    useWindowDimensions: () => ({ width: 390 }),
    View: 'View',
}));
vi.mock('expo-router', () => ({
    Stack: { Screen: 'StackScreen' },
    useLocalSearchParams: () => ({ id: 'session-1' }),
    useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
}));
vi.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('expo-asset', () => ({ Asset: { fromModule: vi.fn() } }));
vi.mock('expo-file-system', () => ({ File: vi.fn() }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: {
            dark: state.dark,
            colors: {
                surface: state.dark ? '#111' : '#fff',
                text: state.dark ? '#fff' : '#000',
                textSecondary: '#888',
                divider: '#ddd',
                diff: {
                    addedText: '#0a0',
                    removedText: '#a00',
                    addedBg: '#efe',
                    removedBg: '#fee',
                },
            },
        },
    }),
}));
vi.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/StyledText', () => ({ Text: 'Text' }));
vi.mock('@/components/CodeEditor', () => ({ CodeEditor: 'CodeEditor' }));
vi.mock('@/components/ImageViewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/FileIcon', () => ({ FileIcon: 'FileIcon' }));
vi.mock('@/components/ChatHeaderTitle', () => ({ ChatHeaderTitle: 'ChatHeaderTitle' }));
vi.mock('@/utils/nativeHeaderTitleWidth', () => ({ getNativeHeaderTitleWidth: () => 240 }));
vi.mock('@/components/layout', () => ({ layout: { maxWidth: 800 } }));
vi.mock('@/components/ActionMenuModal', () => ({ ActionMenuModal: 'ActionMenuModal' }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn(), confirm: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/sync/storage', () => ({
    useSession: () => ({ metadata: { path: '/repo' } }),
}));
vi.mock('@/sync/ops', () => ({
    sessionBash: vi.fn(),
    sessionOpenFilePreview: vi.fn(),
    sessionReadFilePreviewChunk: vi.fn(),
    sessionCloseFilePreview: vi.fn(),
}));
vi.mock('@/utils/workspaceRepos', () => ({ getWorkspaceRepos: () => [] }));
vi.mock('@/utils/shellEscape', () => ({ shellEscape: (s: string) => s }));
vi.mock('@/components/Toast', () => ({ showCopiedToast: vi.fn() }));
vi.mock('@/utils/fileMenu', () => ({
    buildFileMenuItems: () => [],
    canMutateFile: () => false,
    canShareFileText: () => false,
}));
vi.mock('@/components/navigation/headerMenu', () => ({
    headerMenuOptions: () => ({}),
}));
vi.mock('./useFileDownload', () => ({
    useFileDownload: () => ({
        start: vi.fn(),
        cancel: vi.fn(),
        downloading: false,
        progress: null,
    }),
}));
vi.mock('./FileDownloadProgress', () => ({ FileDownloadProgress: 'FileDownloadProgress' }));
vi.mock('./FileViewTabs', () => ({
    FileViewTabs: (props: { trailing?: React.ReactNode }) =>
        React.createElement('FileViewTabs', props, props.trailing),
}));
vi.mock('./SandboxDocument', () => ({ SandboxDocument: 'SandboxDocument' }));
vi.mock('@/components/markdown/mermaidAsset', () => ({
    getCachedMermaidScriptSync: () => null,
    loadMermaidScript: () => state.loadMermaidScript(),
}));
vi.mock('@/components/markdown/MermaidFullscreenModal', () => ({
    MermaidFullscreenModal: 'MermaidFullscreenModal',
}));
vi.mock('./loadFilePreview', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./loadFilePreview')>();
    return {
        ...actual,
        loadFilePreview: vi.fn(async () => state.loaded),
    };
});

import { FilePreviewScreen } from './FilePreviewScreen';

function makeLoaded(kind: 'markdown' | 'svg', textOverride?: string): LoadedFilePreview {
    if (kind === 'svg') {
        const base64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
        return {
            metadata: {
                success: true,
                token: 'token',
                size: base64.length,
                kind: 'svg',
                mimeType: 'image/svg+xml',
                version: 'worktree',
                deleted: false,
                path: 'icon.svg',
                diff: '',
                diffUnavailable: false,
                changed: false,
            },
            data: new Uint8Array(),
            base64,
            text: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        };
    }
    const text = textOverride ?? '# Report';
    return {
        metadata: {
            success: true,
            token: 'token',
            size: text.length,
            kind: 'markdown',
            mimeType: 'text/markdown',
            version: 'worktree',
            deleted: false,
            path: 'report.md',
            diff: '',
            diffUnavailable: false,
            changed: false,
        },
        data: new Uint8Array(),
        base64: Buffer.from(text).toString('base64'),
        text,
    };
}

let renderer: ReturnType<typeof create> | undefined;

async function renderScreen(filePath: string) {
    await act(async () => {
        renderer = create(React.createElement(FilePreviewScreen, { filePath }));
        await Promise.resolve();
    });
    return renderer!;
}

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    state.dark = false;
    state.loaded = makeLoaded('markdown');
    state.loadMermaidScript.mockClear();
});

afterEach(() => {
    act(() => {
        renderer?.unmount();
    });
    renderer = undefined;
});

describe('FilePreviewScreen theme', () => {
    it('defaults to dark preview when the app theme is dark and toggles manually', async () => {
        state.dark = true;
        const tree = await renderScreen('/repo/report.md');

        const doc = tree.root.findByType('SandboxDocument');
        expect(doc.props.dark).toBe(true);
        expect(doc.props.html).toContain('color-scheme:dark!important');

        const toggleButton = tree.root.findAllByType('Pressable').find(
            (node: { props: { accessibilityLabel?: string } }) =>
                node.props.accessibilityLabel === 'files.preview.background'
        );
        expect(toggleButton).toBeDefined();

        act(() => {
            toggleButton.props.onPress();
        });
        expect(tree.root.findByType('SandboxDocument').props.dark).toBe(false);
        expect(tree.root.findByType('SandboxDocument').props.html).not.toContain('color-scheme:dark!important');

        // Toggling back restores dark mode and clears the manual override so future app theme changes sync.
        act(() => {
            toggleButton.props.onPress();
        });
        expect(tree.root.findByType('SandboxDocument').props.dark).toBe(true);

        state.dark = false;
        await act(async () => {
            tree.update(React.createElement(FilePreviewScreen, { filePath: '/repo/report.md' }));
        });
        expect(tree.root.findByType('SandboxDocument').props.dark).toBe(false);
    });

    it('defaults to light preview when the app theme is light', async () => {
        state.dark = false;
        const tree = await renderScreen('/repo/report.md');

        const doc = tree.root.findByType('SandboxDocument');
        expect(doc.props.dark).toBe(false);
        expect(doc.props.html).not.toContain('color-scheme:dark!important');
    });

    it('passes dark prop to SandboxDocument for SVG previews', async () => {
        state.dark = true;
        state.loaded = makeLoaded('svg');
        const tree = await renderScreen('/repo/icon.svg');

        const doc = tree.root.findByType('SandboxDocument');
        expect(doc.props.dark).toBe(true);
        expect(doc.props.html).toContain('background:#202124');
    });

    it('loads offline Mermaid script before mounting preview and supports fullscreen expand', async () => {
        state.dark = true;
        state.loaded = makeLoaded('markdown', '# Plain markdown');
        const plainTree = await renderScreen('/repo/plain.md');
        const plainDoc = plainTree.root.findByType('SandboxDocument');
        expect(plainDoc.props.scripts).toBe(false);
        expect(plainDoc.props.onMermaidExpand).toBeUndefined();
        expect(state.loadMermaidScript).not.toHaveBeenCalled();

        act(() => {
            plainTree.unmount();
        });

        let resolveScript!: (script: string) => void;
        state.loadMermaidScript.mockImplementationOnce(
            () =>
                new Promise<string>((resolve) => {
                    resolveScript = resolve;
                })
        );

        state.loaded = makeLoaded(
            'markdown',
            '# Diagram\n\n```mermaid\ngraph TD\n  A --> B\n```'
        );
        const mermaidTree = await renderScreen('/repo/diagram.md');

        // Waits for offline Mermaid asset instead of mounting static preview and refreshing once.
        expect(mermaidTree.root.findAllByType('SandboxDocument')).toHaveLength(0);
        expect(state.loadMermaidScript).toHaveBeenCalledTimes(1);

        await act(async () => {
            resolveScript('window.mermaid={};');
            await Promise.resolve();
        });

        const mermaidDoc = mermaidTree.root.findByType('SandboxDocument');
        expect(mermaidDoc.props.scripts).toBe(true);
        expect(mermaidDoc.props.html).toContain("script-src 'nonce-happy-md-mermaid'");
        expect(mermaidDoc.props.html).toContain("theme:'dark'");
        expect(mermaidDoc.props.html).toContain('class="mermaid-expand"');
        expect(typeof mermaidDoc.props.onMermaidExpand).toBe('function');

        act(() => {
            mermaidDoc.props.onMermaidExpand(0);
        });

        const modal = mermaidTree.root.findByType('MermaidFullscreenModal');
        expect(modal.props.visible).toBe(true);
        expect(modal.props.content).toBe('graph TD\n  A --> B');

        act(() => {
            modal.props.onClose();
        });
        expect(mermaidTree.root.findAllByType('MermaidFullscreenModal')).toHaveLength(0);
    });

    it('falls back to static Markdown preview when offline Mermaid script fails to load', async () => {
        state.loadMermaidScript.mockRejectedValueOnce(new Error('asset failed'));
        state.loaded = makeLoaded(
            'markdown',
            '# Diagram\n\n```mermaid\ngraph TD\n  A --> B\n```'
        );
        const tree = await renderScreen('/repo/diagram.md');
        await act(async () => {
            await Promise.resolve();
        });

        const doc = tree.root.findByType('SandboxDocument');
        expect(doc.props.scripts).toBe(false);
        expect(doc.props.html).toContain("script-src 'none'");
    });
});
