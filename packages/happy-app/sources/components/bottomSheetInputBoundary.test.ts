import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';

const mocks = vi.hoisted(() => ({
    sheet: { present: vi.fn(), dismiss: vi.fn() },
    sheetRenderCount: 0,
    lastSheetProps: null as null | { onDismiss?: () => void; onAnimate?: (from: number, to: number) => void },
    ask: vi.fn(),
    close: vi.fn(),
    machineBash: vi.fn(),
}));

vi.mock('@expo/vector-icons', () => ({ Octicons: 'Icon', Ionicons: 'Icon' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('@gorhom/bottom-sheet', () => ({
    BottomSheetModal: 'BottomSheetModal',
    BottomSheetView: 'SheetView',
    BottomSheetScrollView: 'SheetScroll',
    BottomSheetFlatList: ({ data, renderItem, ListHeaderComponent, ListFooterComponent, ListEmptyComponent }: any) =>
        React.createElement(
            'SheetFlatList',
            null,
            ListHeaderComponent,
            Array.isArray(data) && data.length > 0
                ? data.map((item: any, index: number) =>
                    React.createElement(React.Fragment, { key: index }, renderItem({ item, index })))
                : ListEmptyComponent,
            ListFooterComponent,
        ),
    BottomSheetTextInput: 'Input',
}));
vi.mock('react-native', () => ({
    ActivityIndicator: 'ActivityIndicator',
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'web', select: (obj: any) => obj.web ?? obj.default },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    Text: 'Text',
    TextInput: 'Input',
    View: 'View',
    useWindowDimensions: () => ({ height: 800, width: 1200 }),
}));
vi.mock('react-native-reanimated', () => ({
    useSharedValue: (initial: number) => ({ value: initial }),
}));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: () => ({}), hairlineWidth: 1 },
    useUnistyles: () => ({
        theme: {
            dark: false,
            margins: { sm: 8, md: 12, lg: 16 },
            colors: {
                surface: '#fff',
                surfaceHigh: '#f5f5f5',
                surfaceHighest: '#eee',
                text: '#111',
                textSecondary: '#666',
                textLink: '#007aff',
                divider: '#ddd',
                success: '#34c759',
                status: { connected: '#34c759', disconnected: '#999', error: '#ff3b30' },
                button: { primary: { background: '#007aff', tint: '#fff' } },
                floatingOverlay: { divider: '#ddd' },
                groupped: { background: '#f2f2f7' },
            },
        },
    }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/components/AppBottomSheet', () => ({
    AppBottomSheet: React.forwardRef((props: {
        children: React.ReactNode;
        onDismiss?: () => void;
        onAnimate?: (from: number, to: number) => void;
    }, ref) => {
        mocks.sheetRenderCount += 1;
        mocks.lastSheetProps = { onDismiss: props.onDismiss, onAnimate: props.onAnimate };
        React.useImperativeHandle(ref, () => mocks.sheet);
        return React.createElement('Sheet', null, props.children);
    }),
}));
vi.mock('./AppBottomSheet', () => ({
    AppBottomSheet: React.forwardRef((props: {
        children: React.ReactNode;
        onDismiss?: () => void;
        onAnimate?: (from: number, to: number) => void;
    }, ref) => {
        mocks.sheetRenderCount += 1;
        mocks.lastSheetProps = { onDismiss: props.onDismiss, onAnimate: props.onAnimate };
        React.useImperativeHandle(ref, () => mocks.sheet);
        return React.createElement('Sheet', null, props.children);
    }),
}));
vi.mock('@/components/SearchField', () => ({
    SearchField: (props: { value: string; onChangeText: (text: string) => void; placeholder?: string }) =>
        React.createElement('Input', props),
}));
vi.mock('@/components/glassSheet', () => ({
    SHEET_ITEM_GROUP_STYLE: {},
    sheetFill: (color: string) => color,
    sheetFillStrong: (color: string) => color,
    sheetSafeAreaBottom: () => 0,
}));
vi.mock('./glassSheet', () => ({
    SHEET_ITEM_GROUP_STYLE: {},
    sheetFill: (color: string) => color,
    sheetFillStrong: (color: string) => color,
    sheetSafeAreaBottom: () => 0,
}));
vi.mock('./GlassSurface', () => ({ liquidGlassAvailable: false }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('@/components/StyledText', () => ({ Text: 'Text' }));
vi.mock('./StyledText', () => ({ Text: 'Text' }));
vi.mock('./markdown/MarkdownView', () => ({ MarkdownView: 'MarkdownView' }));
vi.mock('./Toast', () => ({ showCopiedToast: vi.fn() }));
vi.mock('@/components/Toast', () => ({ showCopiedToast: vi.fn() }));
vi.mock('@/components/haptics', () => ({ hapticsLight: vi.fn() }));
vi.mock('@/components/ImageViewer', () => ({ ImageViewer: 'ImageViewer' }));
vi.mock('@/components/Item', () => ({ Item: 'Item' }));
vi.mock('@/components/ItemGroup', () => ({ ItemGroup: 'ItemGroup' }));
vi.mock('@/components/Avatar', () => ({ Avatar: 'Avatar' }));
vi.mock('@/components/layout', () => ({ layout: { maxWidth: 800 } }));
vi.mock('./SessionScopeDot', () => ({ SessionScopeDot: 'SessionScopeDot' }));
vi.mock('./MachineAvatar', () => ({
    MACHINE_AVATAR_COLORS: {},
    MACHINE_AVATAR_ICONS: {},
    resolveMachineAvatar: () => null,
}));
vi.mock('./CliUpdateIndicator', () => ({ CliUpdateIcon: 'CliUpdateIcon' }));
vi.mock('@/utils/cliUpdate', () => ({ getMachineUpdates: () => null }));
vi.mock('@/utils/sessionUtils', () => ({ formatLastSeen: () => 'now' }));
vi.mock('@/hooks/bottomSheetInitialScroll', () => ({ createInitialScrollHandlersHook: () => undefined }));
vi.mock('@/hooks/useSessionListScope', () => ({
    useSessionListScope: () => ({
        selection: 'all',
        setSelection: vi.fn(),
        switchable: true,
        hasShared: false,
        hasSharedByMe: false,
        sharedSessions: [],
        sharedByMeSessions: [],
        sharedDot: 'none',
        sharedByMeDot: 'none',
        groups: [
            { id: 'm1', name: 'Mac Studio', online: true, unknown: false, dot: 'none', sessions: [] },
            { id: 'm2', name: 'Ubuntu Dev', online: true, unknown: false, dot: 'none', sessions: [] },
        ],
    }),
}));
vi.mock('@/sync/storage', () => ({
    useMachine: () => null,
    useSetting: () => ({}),
}));
vi.mock('@/sync/ops', () => ({
    machineBash: (...args: unknown[]) => mocks.machineBash(...args),
}));
vi.mock('@/sync/sideQuestionOps', () => ({
    sessionSideQuestionAsk: (...args: unknown[]) => mocks.ask(...args),
    sessionSideQuestionCancel: vi.fn(),
    sessionSideQuestionClose: (...args: unknown[]) => mocks.close(...args),
    sessionSideQuestionPoll: vi.fn(),
}));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import { SideQuestionSheet } from './SideQuestionSheet';
import { MachineSwitcherSheet } from './MachineSwitcherSheet';
import { FolderPickerSheet } from './FolderPickerSheet';
import { FriendSelector } from './sessionSharing/components/FriendSelector';
import { DialogDetailModal } from './dootask/DialogDetailModal';

let renderer: ReturnType<typeof create> | undefined;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.sheetRenderCount = 0;
    mocks.lastSheetProps = null;
    mocks.ask.mockResolvedValue({ ok: true, status: 'completed', response: 'ok', requestId: 'req-1' });
    mocks.close.mockResolvedValue(undefined);
    mocks.machineBash.mockResolvedValue({ success: true, stdout: 'alpha/\nbeta/\n---happy-git-repos---\n' });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as any).window = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
});

afterEach(() => {
    act(() => {
        renderer?.unmount();
    });
    renderer = undefined;
    delete (globalThis as any).window;
});

function assertTypingStaysInsidePortal() {
    const rendersBeforeTyping = mocks.sheetRenderCount;
    const getInput = () => renderer!.root.findByType('Input');

    act(() => { getInput().props.onChangeText('y'); });
    expect(getInput().props.value).toBe('y');

    act(() => { getInput().props.onChangeText('yi'); });
    expect(getInput().props.value).toBe('yi');

    act(() => { getInput().props.onChangeText('一'); });
    expect(getInput().props.value).toBe('一');

    expect(mocks.sheetRenderCount).toBe(rendersBeforeTyping);
    return getInput;
}

describe('AppBottomSheet input portal boundary', () => {
    it('SideQuestionSheet keeps composer typing inside AppBottomSheet', () => {
        act(() => {
            renderer = create(React.createElement(SideQuestionSheet, {
                visible: true,
                sessionId: 'sess-1',
                openNonce: 1,
                onClose: vi.fn(),
            }));
        });
        assertTypingStaysInsidePortal();
    });

    it('MachineSwitcherSheet keeps search typing inside AppBottomSheet and resets on dismiss', () => {
        act(() => {
            renderer = create(React.createElement(MachineSwitcherSheet, {
                onAddMachine: vi.fn(),
            }));
        });
        const getInput = assertTypingStaysInsidePortal();

        act(() => { mocks.lastSheetProps?.onDismiss?.(); });
        expect(getInput().props.value).toBe('');
    });

    it('FolderPickerSheet keeps search typing inside AppBottomSheet and fetches/resets on open animate', async () => {
        act(() => {
            renderer = create(React.createElement(FolderPickerSheet, {
                machineId: 'm1',
                homeDir: '/home/coder',
                onSelect: vi.fn(),
            }));
        });
        await act(async () => {
            mocks.lastSheetProps?.onAnimate?.(-1, 0);
        });
        expect(mocks.machineBash).toHaveBeenCalledTimes(1);

        const getInput = assertTypingStaysInsidePortal();

        await act(async () => {
            mocks.lastSheetProps?.onAnimate?.(-1, 0);
        });
        expect(getInput().props.value).toBe('');
    });

    it('FriendSelector keeps search typing inside AppBottomSheet and resets on close animate', () => {
        act(() => {
            renderer = create(React.createElement(FriendSelector, {
                friends: [
                    { id: 'u1', firstName: 'Alice', lastName: null, username: 'alice', avatar: null } as any,
                ],
                excludedUserIds: [],
                onSelect: vi.fn(),
            }));
        });
        const getInput = assertTypingStaysInsidePortal();

        act(() => { mocks.lastSheetProps?.onAnimate?.(0, -1); });
        expect(getInput().props.value).toBe('');
    });

    it('DialogDetailModal keeps member search typing inside AppBottomSheet and resets on dismiss', () => {
        act(() => {
            renderer = create(React.createElement(DialogDetailModal, {
                isUserDialog: false,
                dialogName: 'Team',
                dialogId: 1,
                dialogAvatar: null,
                groupType: 'project',
                ownerId: 1,
                peerUserId: null,
                peerProfile: null,
                currentUserId: 1,
                email: null,
                isBot: false,
                members: [{ userid: 1, nickname: 'Alice', userimg: '', disable_at: null } as any],
                loading: false,
                serverUrl: 'https://example.com',
            }));
        });
        const getInput = assertTypingStaysInsidePortal();

        act(() => { mocks.lastSheetProps?.onDismiss?.(); });
        expect(getInput().props.value).toBe('');
    });
});
