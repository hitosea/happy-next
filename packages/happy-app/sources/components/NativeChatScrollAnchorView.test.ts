import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create, type ReactTestRenderer } from 'react-test-renderer';

let mockPlatformOS: string = 'ios';
let mockNativeModuleImpl: (name: string) => unknown = () => null;
let mockNativeViewManagerImpl: (name: string) => unknown = () => null;
let mockViewManagersMetadata: Record<string, unknown> | undefined;
let mockUIManagerGetViewManagerConfig: ((name: string) => unknown) | undefined;

vi.mock('react-native', () => ({
    Platform: {
        get OS() {
            return mockPlatformOS;
        },
    },
    NativeModules: {
        get NativeUnimoduleProxy() {
            return mockViewManagersMetadata
                ? { viewManagersMetadata: mockViewManagersMetadata }
                : undefined;
        },
    },
    UIManager: {
        getViewManagerConfig: (name: string) => mockUIManagerGetViewManagerConfig?.(name) ?? null,
    },
    View: 'View',
}));

vi.mock('expo-modules-core', () => ({
    requireOptionalNativeModule: (name: string) => mockNativeModuleImpl(name),
    requireNativeViewManager: (name: string) => mockNativeViewManagerImpl(name),
}));

const globalWithExpo = globalThis as {
    IS_REACT_ACT_ENVIRONMENT?: boolean;
    expo?: {
        __expo_app_identifier__?: string;
        getViewConfig?: (moduleName: string, viewName?: string) => unknown;
    };
};

async function loadModule() {
    vi.resetModules();
    return await import('./NativeChatScrollAnchorView');
}

describe('NativeChatScrollAnchorView', () => {
    beforeEach(() => {
        globalWithExpo.IS_REACT_ACT_ENVIRONMENT = true;
        delete globalWithExpo.expo;
        mockPlatformOS = 'ios';
        mockNativeModuleImpl = () => null;
        mockNativeViewManagerImpl = () => null;
        mockViewManagersMetadata = undefined;
        mockUIManagerGetViewManagerConfig = undefined;
    });

    afterEach(() => {
        delete globalWithExpo.expo;
    });

    describe('capability version & view config gating', () => {
        it('marks capability unavailable on unsupported platforms (web/desktop) without crashing on import', async () => {
            mockPlatformOS = 'web';
            mockNativeModuleImpl = () => {
                throw new Error('should not be called on web');
            };

            const mod = await loadModule();
            expect(mod.CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION).toBe(1);
            expect(mod.nativeChatScrollAnchorAvailable).toBe(false);
            expect(mod.nativeChatScrollAnchorCapability).toEqual({
                available: false,
                nativeCapabilityVersion: 0,
                requiredCapabilityVersion: mod.CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION,
                reason: 'unsupported_platform',
            });
        });

        it('falls back safely when native module is absent or throws (old binary / OTA)', async () => {
            mockPlatformOS = 'ios';
            mockNativeModuleImpl = () => null;

            const missingMod = await loadModule();
            expect(missingMod.nativeChatScrollAnchorAvailable).toBe(false);
            expect(missingMod.nativeChatScrollAnchorCapability.reason).toBe('module_missing');

            mockNativeModuleImpl = () => {
                throw new Error('bridge unavailable');
            };
            const throwingMod = await loadModule();
            expect(throwingMod.nativeChatScrollAnchorAvailable).toBe(false);
            expect(throwingMod.nativeChatScrollAnchorCapability.reason).toBe('module_missing');
        });

        it('rejects native binaries whose capabilityVersion is missing or lower than required', async () => {
            const mod = await loadModule();
            const MockView: React.ComponentType<Record<string, unknown>> = () => null;

            const missingVersion = mod.resolveNativeChatScrollAnchorCapability({
                platformOS: 'ios',
                requiredVersion: 1,
                getNativeModule: () => ({}),
                hasViewConfig: () => true,
                getNativeViewManager: () => MockView,
            });
            expect(missingVersion.capability).toEqual({
                available: false,
                nativeCapabilityVersion: 0,
                requiredCapabilityVersion: 1,
                reason: 'capability_version_mismatch',
            });
            expect(missingVersion.nativeView).toBeNull();

            const olderVersion = mod.resolveNativeChatScrollAnchorCapability({
                platformOS: 'android',
                requiredVersion: 2,
                getNativeModule: () => ({ capabilityVersion: 1 }),
                hasViewConfig: () => true,
                getNativeViewManager: () => MockView,
            });
            expect(olderVersion.capability).toEqual({
                available: false,
                nativeCapabilityVersion: 1,
                requiredCapabilityVersion: 2,
                reason: 'capability_version_mismatch',
            });
            expect(olderVersion.nativeView).toBeNull();
        });

        it('falls back to plain View when module & version match but real native view config is missing even if requireNativeViewManager still returns a component', async () => {
            const warnSpy = vi.fn();
            const FakeUnbackedAdapter = React.forwardRef((props: Record<string, unknown>, _ref) =>
                React.createElement('UnbackedNativeAdapter', props),
            );
            const requireViewManagerSpy = vi.fn(() => {
                // Simulates Expo's NativeViewManagerAdapter warning instead of throwing
                warnSpy('Unable to get the view config for ChatScrollAnchorView');
                return FakeUnbackedAdapter;
            });

            mockPlatformOS = 'ios';
            mockNativeModuleImpl = (name) =>
                name === 'ChatScrollAnchorView' ? { capabilityVersion: 1 } : null;
            // Expo reports no view config registered for ChatScrollAnchorView
            globalWithExpo.expo = {
                getViewConfig: () => null,
            };
            mockViewManagersMetadata = {};
            mockUIManagerGetViewManagerConfig = () => null;
            mockNativeViewManagerImpl = requireViewManagerSpy;

            const mod = await loadModule();
            expect(mod.nativeChatScrollAnchorAvailable).toBe(false);
            expect(mod.nativeChatScrollAnchorCapability).toEqual({
                available: false,
                nativeCapabilityVersion: 1,
                requiredCapabilityVersion: 1,
                reason: 'view_config_missing',
            });
            expect(requireViewManagerSpy).not.toHaveBeenCalled();

            let renderer!: ReactTestRenderer;
            act(() => {
                renderer = create(
                    React.createElement(
                        mod.NativeChatScrollAnchorView,
                        { style: { flex: 1 } },
                        React.createElement('View', { testID: 'child' }),
                    ),
                );
            });
            const json = renderer.toJSON() as { type: string };
            expect(json.type).toBe('View');

            act(() => {
                renderer.unmount();
            });
        });

        it('supports Expo getViewConfig, NativeUnimoduleProxy metadata, and UIManager view config discovery', async () => {
            const mod = await loadModule();

            // 1. globalThis.expo.getViewConfig returns view config
            globalWithExpo.expo = {
                getViewConfig: (name) => (name === 'ChatScrollAnchorView' ? { validAttributes: {} } : null),
            };
            expect(mod.hasRegisteredNativeViewConfig('ChatScrollAnchorView')).toBe(true);
            expect(mod.hasRegisteredNativeViewConfig('OtherModule')).toBe(false);

            // 2. Falls through to NativeUnimoduleProxy.viewManagersMetadata when getViewConfig throws (polyfill stub)
            globalWithExpo.expo = {
                getViewConfig: () => {
                    throw new Error('Method not implemented.');
                },
            };
            mockViewManagersMetadata = { ChatScrollAnchorView: { propsNames: ['anchorTransaction'] } };
            expect(mod.hasRegisteredNativeViewConfig('ChatScrollAnchorView')).toBe(true);
            expect(mod.hasRegisteredNativeViewConfig('OtherModule')).toBe(false);

            // 3. Falls through to UIManager.getViewManagerConfig for ViewManagerAdapter_<ModuleName>
            delete globalWithExpo.expo;
            mockViewManagersMetadata = undefined;
            mockUIManagerGetViewManagerConfig = (name) =>
                name === 'ViewManagerAdapter_ChatScrollAnchorView' ? { Commands: {} } : null;
            expect(mod.hasRegisteredNativeViewConfig('ChatScrollAnchorView')).toBe(true);
            expect(mod.hasRegisteredNativeViewConfig('OtherModule')).toBe(false);
        });

        it('falls back when native view manager is missing or throws despite view config existing', async () => {
            const mod = await loadModule();

            const result = mod.resolveNativeChatScrollAnchorCapability({
                platformOS: 'ios',
                requiredVersion: 1,
                getNativeModule: () => ({ capabilityVersion: 1 }),
                hasViewConfig: () => true,
                getNativeViewManager: () => {
                    throw new Error('view manager not registered');
                },
            });
            expect(result.capability).toEqual({
                available: false,
                nativeCapabilityVersion: 1,
                requiredCapabilityVersion: 1,
                reason: 'view_manager_missing',
            });
            expect(result.nativeView).toBeNull();
        });

        it('enables native view when platform is ios/android, capabilityVersion >= required, and view config is registered', async () => {
            const FakeNativeView = React.forwardRef((props: Record<string, unknown>, _ref) =>
                React.createElement('NativeChatScrollAnchorHost', props),
            );
            mockPlatformOS = 'android';
            mockNativeModuleImpl = (name) =>
                name === 'ChatScrollAnchorView' ? { capabilityVersion: 2 } : null;
            globalWithExpo.expo = {
                getViewConfig: (name) => (name === 'ChatScrollAnchorView' ? { validAttributes: {} } : null),
            };
            mockNativeViewManagerImpl = (name) =>
                name === 'ChatScrollAnchorView' ? FakeNativeView : null;

            const mod = await loadModule();
            expect(mod.nativeChatScrollAnchorAvailable).toBe(true);
            expect(mod.nativeChatScrollAnchorCapability).toEqual({
                available: true,
                nativeCapabilityVersion: 2,
                requiredCapabilityVersion: 1,
                reason: 'ok',
            });
        });
    });

    describe('AnchorTransaction & prop normalization', () => {
        it('normalizes valid string/number tokens, trims identifiers, and truncates windowEpoch', async () => {
            const { normalizeAnchorTransaction, normalizeDockId, normalizeWindowEpoch } = await loadModule();

            expect(
                normalizeAnchorTransaction({
                    token: '  tx-42  ',
                    reason: 'prepend',
                    itemId: '  row-abc  ',
                    targetViewportY: 128.5,
                    windowEpoch: 3.9,
                }),
            ).toEqual({
                token: 'tx-42',
                reason: 'prepend',
                itemId: 'row-abc',
                targetViewportY: 128.5,
                windowEpoch: 3,
            });

            expect(
                normalizeAnchorTransaction({
                    token: 7,
                    reason: 'restore',
                    itemId: 'row-1',
                    targetViewportY: 0,
                    windowEpoch: 0,
                }),
            ).toEqual({
                token: '7',
                reason: 'restore',
                itemId: 'row-1',
                targetViewportY: 0,
                windowEpoch: 0,
            });

            expect(normalizeDockId('  session-1  ')).toBe('session-1');
            expect(normalizeDockId('   ')).toBeUndefined();
            expect(normalizeDockId(undefined)).toBeUndefined();

            expect(normalizeWindowEpoch(4.8)).toBe(4);
            expect(normalizeWindowEpoch(-1)).toBe(0);
            expect(normalizeWindowEpoch(Number.NaN)).toBe(0);
            expect(normalizeWindowEpoch(undefined)).toBe(0);
        });

        it('drops malformed or non-finite AnchorTransaction payloads to null', async () => {
            const { normalizeAnchorTransaction } = await loadModule();

            expect(normalizeAnchorTransaction(null)).toBeNull();
            expect(normalizeAnchorTransaction(undefined)).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: '   ',
                    reason: 'prepend',
                    itemId: 'row-1',
                    targetViewportY: 20,
                    windowEpoch: 1,
                }),
            ).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: Number.NaN,
                    reason: 'prepend',
                    itemId: 'row-1',
                    targetViewportY: 20,
                    windowEpoch: 1,
                }),
            ).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: 'tx-1',
                    reason: 'prepend',
                    itemId: '   ',
                    targetViewportY: 20,
                    windowEpoch: 1,
                }),
            ).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: 'tx-1',
                    reason: 'invalid' as never,
                    itemId: 'row-1',
                    targetViewportY: 20,
                    windowEpoch: 1,
                }),
            ).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: 'tx-1',
                    reason: 'expand',
                    itemId: 'row-1',
                    targetViewportY: Number.POSITIVE_INFINITY,
                    windowEpoch: 1,
                }),
            ).toBeNull();
            expect(
                normalizeAnchorTransaction({
                    token: 'tx-1',
                    reason: 'collapse',
                    itemId: 'row-1',
                    targetViewportY: 20,
                    windowEpoch: -2,
                }),
            ).toBeNull();
        });
    });

    describe('fallback rendering and ref safety without native module', () => {
        it('renders a plain View preserving children/style and exposes safe fallback ref methods', async () => {
            mockPlatformOS = 'web';
            const mod = await loadModule();
            const ref = React.createRef<import('./NativeChatScrollAnchorView').NativeChatScrollAnchorViewRef>();

            let renderer!: ReactTestRenderer;
            act(() => {
                renderer = create(
                    React.createElement(
                        mod.NativeChatScrollAnchorView,
                        {
                            ref,
                            dockId: 'session-1',
                            windowEpoch: 2,
                            style: { flex: 1 },
                        },
                        React.createElement('View', { testID: 'child-scroll' }),
                    ),
                );
            });

            const json = renderer.toJSON() as { type: string; props: Record<string, unknown>; children: unknown[] };
            expect(json.type).toBe('View');
            expect(json.props.style).toEqual({ flex: 1 });
            expect(json.children).toHaveLength(1);

            expect(ref.current).not.toBeNull();
            await expect(ref.current!.captureAnchor('row-1')).resolves.toEqual({
                found: false,
                itemId: 'row-1',
            });
            await expect(ref.current!.inspectItemGeometry('row-1', 'probe-1')).resolves.toEqual({
                found: false,
                itemId: 'row-1',
                scrollY: 0,
                descendantFound: false,
            });
            await expect(ref.current!.getDiagnostics()).resolves.toMatchObject({
                platform: 'fallback',
                nativeAvailable: false,
                route: 'JS_Fallback',
                attachedScrollView: false,
                scrollViewClass: 'none',
            });
            await expect(ref.current!.clearAnchor()).resolves.toBeUndefined();

            act(() => {
                renderer.unmount();
            });
        });
    });

    describe('native rendering, prototype receiver preservation (P0-1), and ref resilience', () => {
        it('preserves `this` receiver and `this.nativeTag` for prototype-bound Expo NativeViewManagerAdapter methods', async () => {
            const observedTags: Record<string, number | null> = {};
            let capturedProps: Record<string, unknown> | null = null;

            // Mirrors Expo's NativeViewManagerAdapter.native.tsx: instance holds `nativeTag`,
            // while view functions are assigned onto the component's prototype and rely on `this.nativeTag`.
            class FakeExpoNativeAdapter extends React.PureComponent<Record<string, unknown>> {
                nativeTag: number | null = 123;

                override render() {
                    capturedProps = this.props;
                    return React.createElement(
                        'NativeHost',
                        { style: this.props.style },
                        this.props.children as React.ReactNode,
                    );
                }
            }

            Object.assign(FakeExpoNativeAdapter.prototype, {
                async captureAnchor(this: FakeExpoNativeAdapter, itemId: string) {
                    if (!this || this.nativeTag == null) {
                        throw new Error('Missing nativeTag receiver');
                    }
                    observedTags.captureAnchor = this.nativeTag;
                    return {
                        found: true,
                        itemId,
                        contentY: 320,
                        viewportY: 48,
                        scrollY: 272,
                        effectiveTopInset: 0,
                    };
                },
                async inspectItemGeometry(
                    this: FakeExpoNativeAdapter,
                    itemId: string,
                    descendantTestId: string | null,
                ) {
                    if (!this || this.nativeTag == null) {
                        throw new Error('Missing nativeTag receiver');
                    }
                    observedTags.inspectItemGeometry = this.nativeTag;
                    return {
                        found: true,
                        itemId,
                        scrollY: 272,
                        descendantFound: descendantTestId != null,
                    };
                },
                async getDiagnostics(this: FakeExpoNativeAdapter) {
                    if (!this || this.nativeTag == null) {
                        throw new Error('Missing nativeTag receiver');
                    }
                    observedTags.getDiagnostics = this.nativeTag;
                    return {
                        platform: 'ios' as const,
                        capabilityVersion: 1,
                        nativeAvailable: true,
                        route: 'C_RNScrollView_NativeAnchor' as const,
                        attachedScrollView: true,
                        scrollViewClass: 'RCTEnhancedScrollView',
                        delegateRegistrationMode: 'scroll_listener_host' as const,
                        delegateRegistered: true,
                        delegateCallbackCount: 3,
                        willBeginDraggingCount: 1,
                        scrollY: 272,
                        contentHeight: 2400,
                        contentInsetTop: 0,
                        contentInsetBottom: 80,
                        totalCompensations: 2,
                        negativeClampsCount: 0,
                    };
                },
                async clearAnchor(this: FakeExpoNativeAdapter) {
                    if (!this || this.nativeTag == null) {
                        throw new Error('Missing nativeTag receiver');
                    }
                    observedTags.clearAnchor = this.nativeTag;
                },
            });

            mockPlatformOS = 'ios';
            mockNativeModuleImpl = () => ({ capabilityVersion: 1 });
            globalWithExpo.expo = {
                getViewConfig: (name) => (name === 'ChatScrollAnchorView' ? { validAttributes: {} } : null),
            };
            mockNativeViewManagerImpl = () => FakeExpoNativeAdapter;

            const mod = await loadModule();
            const ref = React.createRef<import('./NativeChatScrollAnchorView').NativeChatScrollAnchorViewRef>();

            let renderer!: ReactTestRenderer;
            act(() => {
                renderer = create(
                    React.createElement(mod.NativeChatScrollAnchorView, {
                        ref,
                        dockId: '  dock-abc  ',
                        windowEpoch: 5.7,
                        anchorTransaction: {
                            token: 19,
                            reason: 'jump',
                            itemId: '  msg-9  ',
                            targetViewportY: 64,
                            windowEpoch: 5.2,
                        },
                        style: { flex: 1 },
                    }),
                );
            });

            expect(capturedProps).toMatchObject({
                dockId: 'dock-abc',
                scrollsToTopEnabled: true,
                windowEpoch: 5,
                anchorTransaction: {
                    token: '19',
                    reason: 'jump',
                    itemId: 'msg-9',
                    targetViewportY: 64,
                    windowEpoch: 5,
                },
            });

            await expect(ref.current!.captureAnchor('  msg-9  ')).resolves.toMatchObject({
                found: true,
                itemId: 'msg-9',
                viewportY: 48,
            });
            await expect(ref.current!.inspectItemGeometry('msg-9', 'probe')).resolves.toMatchObject({
                found: true,
                itemId: 'msg-9',
                descendantFound: true,
            });
            await expect(ref.current!.getDiagnostics()).resolves.toMatchObject({
                platform: 'ios',
                nativeAvailable: true,
                attachedScrollView: true,
                delegateRegistrationMode: 'scroll_listener_host',
                delegateRegistered: true,
                delegateCallbackCount: 3,
                willBeginDraggingCount: 1,
            });
            await expect(ref.current!.clearAnchor()).resolves.toBeUndefined();

            // Every single native ref method MUST have observed the Expo host instance's nativeTag!
            expect(observedTags).toEqual({
                captureAnchor: 123,
                inspectItemGeometry: 123,
                getDiagnostics: 123,
                clearAnchor: 123,
            });

            // Blank itemId short-circuits safely without invoking native
            await expect(ref.current!.captureAnchor('   ')).resolves.toEqual({
                found: false,
                itemId: '',
            });

            act(() => {
                renderer.unmount();
            });
        });

        it('delivers matching windowEpoch and anchorTransaction in the same render commit regardless of native prop arrival order', async () => {
            // Simulates native staging + OnViewDidUpdateProps atomic commit under both prop arrival orders
            function createNativePropBatchCommitter() {
                let currentEpoch = 0;
                let activeTx: { token: string; windowEpoch: number } | null = null;
                let stagedEpoch: number | undefined;
                let hasStagedTx = false;
                let stagedTx: { token: string; windowEpoch: number } | null = null;

                return {
                    stageWindowEpoch(epoch: number) {
                        stagedEpoch = epoch;
                    },
                    stageAnchorTransaction(tx: { token: string; windowEpoch: number } | null) {
                        hasStagedTx = true;
                        stagedTx = tx;
                    },
                    commitPendingProps() {
                        if (stagedEpoch !== undefined) {
                            currentEpoch = stagedEpoch;
                            stagedEpoch = undefined;
                            if (activeTx && activeTx.windowEpoch !== currentEpoch) {
                                activeTx = null;
                            }
                        }
                        if (hasStagedTx) {
                            const tx = stagedTx;
                            hasStagedTx = false;
                            stagedTx = null;
                            if (!tx) {
                                activeTx = null;
                            } else if (tx.windowEpoch === currentEpoch) {
                                activeTx = tx;
                            }
                        }
                    },
                    getActiveTx: () => activeTx,
                };
            }

            const epochFirst = createNativePropBatchCommitter();
            const txFirst = createNativePropBatchCommitter();

            const FakeBatchHost = React.forwardRef((props: Record<string, unknown>, _ref) => {
                const epoch = props.windowEpoch as number;
                const tx = props.anchorTransaction as { token: string; windowEpoch: number } | null;

                // Order A: windowEpoch arrives before anchorTransaction
                epochFirst.stageWindowEpoch(epoch);
                epochFirst.stageAnchorTransaction(tx);
                epochFirst.commitPendingProps();

                // Order B: anchorTransaction arrives before windowEpoch
                txFirst.stageAnchorTransaction(tx);
                txFirst.stageWindowEpoch(epoch);
                txFirst.commitPendingProps();

                return React.createElement('NativeHost', null);
            });

            mockPlatformOS = 'ios';
            mockNativeModuleImpl = () => ({ capabilityVersion: 1 });
            globalWithExpo.expo = {
                getViewConfig: (name) => (name === 'ChatScrollAnchorView' ? { validAttributes: {} } : null),
            };
            mockNativeViewManagerImpl = () => FakeBatchHost;

            const mod = await loadModule();
            let renderer!: ReactTestRenderer;
            act(() => {
                renderer = create(
                    React.createElement(mod.NativeChatScrollAnchorView, {
                        windowEpoch: 1,
                        anchorTransaction: {
                            token: 'tx-epoch-1',
                            reason: 'prepend',
                            itemId: 'row-1',
                            targetViewportY: 40,
                            windowEpoch: 1,
                        },
                    }),
                );
            });

            expect(epochFirst.getActiveTx()).toMatchObject({ token: 'tx-epoch-1', windowEpoch: 1 });
            expect(txFirst.getActiveTx()).toMatchObject({ token: 'tx-epoch-1', windowEpoch: 1 });

            // Simultaneous windowEpoch + anchorTransaction bump in a single commit
            act(() => {
                renderer.update(
                    React.createElement(mod.NativeChatScrollAnchorView, {
                        windowEpoch: 2,
                        anchorTransaction: {
                            token: 'tx-epoch-2',
                            reason: 'jump',
                            itemId: 'row-2',
                            targetViewportY: 80,
                            windowEpoch: 2,
                        },
                    }),
                );
            });

            expect(epochFirst.getActiveTx()).toMatchObject({ token: 'tx-epoch-2', windowEpoch: 2 });
            expect(txFirst.getActiveTx()).toMatchObject({ token: 'tx-epoch-2', windowEpoch: 2 });

            act(() => {
                renderer.unmount();
            });
        });

        it('catches native bridge rejections and missing native ref methods safely', async () => {
            const FakeBrokenNativeView = React.forwardRef((props: Record<string, unknown>, ref) => {
                React.useImperativeHandle(ref, () => ({
                    captureAnchor: async () => {
                        throw new Error('native crash');
                    },
                    inspectItemGeometry: async () => {
                        throw new Error('native crash');
                    },
                    getDiagnostics: async () => {
                        throw new Error('native crash');
                    },
                    // clearAnchor intentionally omitted
                }));
                return React.createElement('NativeHost', null, props.children as React.ReactNode);
            });

            mockPlatformOS = 'ios';
            mockNativeModuleImpl = () => ({ capabilityVersion: 1 });
            globalWithExpo.expo = {
                getViewConfig: (name) => (name === 'ChatScrollAnchorView' ? { validAttributes: {} } : null),
            };
            mockNativeViewManagerImpl = () => FakeBrokenNativeView;

            const mod = await loadModule();
            const ref = React.createRef<import('./NativeChatScrollAnchorView').NativeChatScrollAnchorViewRef>();

            let renderer!: ReactTestRenderer;
            act(() => {
                renderer = create(React.createElement(mod.NativeChatScrollAnchorView, { ref }));
            });

            await expect(ref.current!.captureAnchor('msg-1')).resolves.toEqual({
                found: false,
                itemId: 'msg-1',
            });
            await expect(ref.current!.inspectItemGeometry('msg-1', null)).resolves.toEqual({
                found: false,
                itemId: 'msg-1',
                scrollY: 0,
                descendantFound: false,
            });
            await expect(ref.current!.getDiagnostics()).resolves.toMatchObject({
                platform: 'fallback',
                nativeAvailable: false,
                route: 'JS_Fallback',
            });
            await expect(ref.current!.clearAnchor()).resolves.toBeUndefined();

            act(() => {
                renderer.unmount();
            });
        });
    });
});
