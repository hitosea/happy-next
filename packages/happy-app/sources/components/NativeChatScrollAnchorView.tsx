import * as React from 'react';
import { NativeModules, Platform, UIManager, View, type StyleProp, type ViewStyle } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

export const CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION = 1;

export const NATIVE_ANCHOR_REASONS = ['restore', 'prepend', 'expand', 'collapse', 'jump'] as const;
export type NativeAnchorReason = (typeof NATIVE_ANCHOR_REASONS)[number];

const VALID_ANCHOR_REASONS: ReadonlySet<string> = new Set(NATIVE_ANCHOR_REASONS);

export type NativeAnchorTransaction = {
    token: string | number;
    reason: NativeAnchorReason;
    itemId: string;
    targetViewportY: number;
    windowEpoch: number;
};

export type NormalizedNativeAnchorTransaction = {
    token: string;
    reason: NativeAnchorReason;
    itemId: string;
    targetViewportY: number;
    windowEpoch: number;
};

export type NativeAnchorSettledEvent = {
    nativeEvent: {
        token: string;
        itemId: string;
        reason: string;
        targetViewportY: number;
        actualViewportY: number;
        errorPx: number;
        layoutPasses: number;
        elapsedMs: number;
    };
};

export type ScrollsToTopChangeEvent = {
    nativeEvent: {
        active: boolean;
        scrollY: number;
    };
};

export type CapturedNativeAnchor = {
    found: boolean;
    itemId?: string;
    contentY?: number;
    viewportY?: number;
    scrollY?: number;
    effectiveTopInset?: number;
};

export type InspectedItemGeometry = {
    found: boolean;
    itemId: string;
    nativeWindowX?: number;
    nativeWindowY?: number;
    nativeRawWindowY?: number;
    statusBarOffsetY?: number;
    nativeWindowWidth?: number;
    nativeWindowHeight?: number;
    listWindowY?: number;
    slotFrameY?: number;
    slotFrameHeight?: number;
    itemBoundsWidth?: number;
    itemBoundsHeight?: number;
    scrollY: number;
    contentInsetTop?: number;
    contentInsetBottom?: number;
    contentHeight?: number;
    descendantFound?: boolean;
    descendantWindowX?: number;
    descendantWindowY?: number;
    descendantWindowWidth?: number;
    descendantWindowHeight?: number;
};

export type ChatScrollAnchorDiagnostics = {
    platform: 'ios' | 'android' | 'fallback';
    capabilityVersion: number;
    nativeAvailable: boolean;
    route: 'C_RNScrollView_NativeAnchor' | 'JS_Fallback';
    attachedScrollView: boolean;
    scrollViewClass: string;
    delegateRegistrationMode?: 'scroll_listener_host' | 'delegate_splitter' | 'none';
    delegateRegistered?: boolean;
    delegateCallbackCount?: number;
    willBeginDraggingCount?: number;
    scrollsToTop?: boolean;
    scrollsToTopCount?: number;
    isScrollingToTop?: boolean;
    dockId?: string;
    dockIdentifier?: string;
    scrollY: number;
    contentHeight: number;
    contentInsetTop: number;
    contentInsetBottom: number;
    adjustedInsetTop?: number;
    adjustedInsetBottom?: number;
    totalCompensations: number;
    negativeClampsCount: number;
    rawImeBottomDp?: number;
    remainingImeOverlapDp?: number;
    residentMemoryMB?: number;
    nativeHeapMB?: number;
    javaHeapMB?: number;
};

export type NativeChatScrollAnchorViewRef = {
    captureAnchor: (itemId: string) => Promise<CapturedNativeAnchor>;
    inspectItemGeometry: (itemId: string, descendantTestId: string | null) => Promise<InspectedItemGeometry>;
    getDiagnostics: () => Promise<ChatScrollAnchorDiagnostics>;
    clearAnchor: () => Promise<void>;
};

export type NativeChatScrollAnchorViewProps = {
    dockId?: string;
    scrollsToTopEnabled?: boolean;
    windowEpoch?: number;
    anchorTransaction?: NativeAnchorTransaction | null;
    onAnchorSettled?: (event: NativeAnchorSettledEvent) => void;
    onScrollsToTopChange?: (event: ScrollsToTopChangeEvent) => void;
    style?: StyleProp<ViewStyle>;
    children?: React.ReactNode;
};

type RawNativeChatScrollAnchorViewProps = Omit<
    NativeChatScrollAnchorViewProps,
    'anchorTransaction' | 'windowEpoch' | 'dockId' | 'scrollsToTopEnabled'
> & {
    dockId?: string;
    scrollsToTopEnabled: boolean;
    windowEpoch: number;
    anchorTransaction: NormalizedNativeAnchorTransaction | null;
    ref?: React.Ref<Partial<NativeChatScrollAnchorViewRef>>;
};

type ChatScrollAnchorNativeModule = {
    capabilityVersion?: unknown;
};

export type NativeChatScrollAnchorCapability = {
    available: boolean;
    nativeCapabilityVersion: number;
    requiredCapabilityVersion: number;
    reason:
        | 'ok'
        | 'unsupported_platform'
        | 'module_missing'
        | 'capability_version_mismatch'
        | 'view_config_missing'
        | 'view_manager_missing';
};

export function normalizeDockId(dockId: string | null | undefined): string | undefined {
    if (typeof dockId !== 'string') {
        return undefined;
    }
    const trimmed = dockId.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeWindowEpoch(epoch: number | null | undefined): number {
    if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch < 0) {
        return 0;
    }
    return Math.trunc(epoch);
}

export function normalizeAnchorTransaction(
    tx: NativeAnchorTransaction | null | undefined,
): NormalizedNativeAnchorTransaction | null {
    if (!tx || typeof tx !== 'object') {
        return null;
    }

    let token: string;
    if (typeof tx.token === 'string') {
        token = tx.token.trim();
        if (!token) {
            return null;
        }
    } else if (typeof tx.token === 'number' && Number.isFinite(tx.token)) {
        token = String(tx.token);
    } else {
        return null;
    }

    if (typeof tx.itemId !== 'string') {
        return null;
    }
    const itemId = tx.itemId.trim();
    if (!itemId) {
        return null;
    }

    if (typeof tx.reason !== 'string' || !VALID_ANCHOR_REASONS.has(tx.reason)) {
        return null;
    }

    if (typeof tx.targetViewportY !== 'number' || !Number.isFinite(tx.targetViewportY)) {
        return null;
    }

    if (typeof tx.windowEpoch !== 'number' || !Number.isFinite(tx.windowEpoch) || tx.windowEpoch < 0) {
        return null;
    }

    return {
        token,
        reason: tx.reason as NativeAnchorReason,
        itemId,
        targetViewportY: tx.targetViewportY,
        windowEpoch: Math.trunc(tx.windowEpoch),
    };
}

/**
 * Verifies that the native view config / view manager is actually registered in the current
 * Expo / React Native runtime. Needed because Expo's `requireNativeViewManager` may only log a
 * warning and still return a wrapper component when the native view config is missing.
 */
export function hasRegisteredNativeViewConfig(moduleName: string): boolean {
    const expoGlobal = (
        globalThis as {
            expo?: {
                __expo_app_identifier__?: string;
                getViewConfig?: (modName: string, viewName?: string) => unknown;
            };
        }
    ).expo;

    if (typeof expoGlobal?.getViewConfig === 'function') {
        try {
            return expoGlobal.getViewConfig(moduleName) != null;
        } catch {
            // Fall through if `getViewConfig` is a polyfill stub that throws.
        }
    }

    try {
        const viewManagersMetadata = (
            NativeModules as
                | {
                      NativeUnimoduleProxy?: {
                          viewManagersMetadata?: Record<string, unknown>;
                      };
                  }
                | undefined
        )?.NativeUnimoduleProxy?.viewManagersMetadata;
        if (viewManagersMetadata && Object.prototype.hasOwnProperty.call(viewManagersMetadata, moduleName)) {
            return viewManagersMetadata[moduleName] != null;
        }
    } catch {
        // Fall through to UIManager check.
    }

    try {
        const appIdentifier = expoGlobal?.__expo_app_identifier__ ?? '';
        const suffix = appIdentifier ? `_${appIdentifier}` : '';
        const adapterViewName = `ViewManagerAdapter_${moduleName}${suffix}`;
        if (typeof UIManager?.getViewManagerConfig === 'function') {
            return (
                UIManager.getViewManagerConfig(adapterViewName) != null ||
                UIManager.getViewManagerConfig(moduleName) != null
            );
        }
    } catch {
        // Ignore and report missing view config.
    }

    return false;
}

export function resolveNativeChatScrollAnchorCapability(options?: {
    platformOS?: string;
    requiredVersion?: number;
    getNativeModule?: (name: string) => ChatScrollAnchorNativeModule | null;
    hasViewConfig?: (name: string) => boolean;
    getNativeViewManager?: (name: string) => React.ComponentType<RawNativeChatScrollAnchorViewProps> | null;
}): {
    capability: NativeChatScrollAnchorCapability;
    nativeView: React.ComponentType<RawNativeChatScrollAnchorViewProps> | null;
} {
    const platformOS = options?.platformOS ?? Platform.OS;
    const requiredCapabilityVersion = options?.requiredVersion ?? CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION;
    const getNativeModule =
        options?.getNativeModule ??
        ((name: string) => requireOptionalNativeModule<ChatScrollAnchorNativeModule>(name));
    const hasViewConfig = options?.hasViewConfig ?? hasRegisteredNativeViewConfig;
    const getNativeViewManager =
        options?.getNativeViewManager ??
        ((name: string) => requireNativeViewManager<RawNativeChatScrollAnchorViewProps>(name));

    if (platformOS !== 'ios' && platformOS !== 'android') {
        return {
            capability: {
                available: false,
                nativeCapabilityVersion: 0,
                requiredCapabilityVersion,
                reason: 'unsupported_platform',
            },
            nativeView: null,
        };
    }

    let nativeModule: ChatScrollAnchorNativeModule | null = null;
    try {
        nativeModule = getNativeModule('ChatScrollAnchorView');
    } catch {
        nativeModule = null;
    }

    if (!nativeModule) {
        return {
            capability: {
                available: false,
                nativeCapabilityVersion: 0,
                requiredCapabilityVersion,
                reason: 'module_missing',
            },
            nativeView: null,
        };
    }

    const rawVersion = nativeModule.capabilityVersion;
    const nativeCapabilityVersion =
        typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? Math.trunc(rawVersion) : 0;

    if (nativeCapabilityVersion < requiredCapabilityVersion) {
        return {
            capability: {
                available: false,
                nativeCapabilityVersion,
                requiredCapabilityVersion,
                reason: 'capability_version_mismatch',
            },
            nativeView: null,
        };
    }

    let viewConfigRegistered = false;
    try {
        viewConfigRegistered = hasViewConfig('ChatScrollAnchorView');
    } catch {
        viewConfigRegistered = false;
    }

    if (!viewConfigRegistered) {
        return {
            capability: {
                available: false,
                nativeCapabilityVersion,
                requiredCapabilityVersion,
                reason: 'view_config_missing',
            },
            nativeView: null,
        };
    }

    let nativeView: React.ComponentType<RawNativeChatScrollAnchorViewProps> | null = null;
    try {
        nativeView = getNativeViewManager('ChatScrollAnchorView');
    } catch {
        nativeView = null;
    }

    if (!nativeView) {
        return {
            capability: {
                available: false,
                nativeCapabilityVersion,
                requiredCapabilityVersion,
                reason: 'view_manager_missing',
            },
            nativeView: null,
        };
    }

    return {
        capability: {
            available: true,
            nativeCapabilityVersion,
            requiredCapabilityVersion,
            reason: 'ok',
        },
        nativeView,
    };
}

function createFallbackDiagnostics(nativeCapabilityVersion: number): ChatScrollAnchorDiagnostics {
    return {
        platform: 'fallback',
        capabilityVersion: nativeCapabilityVersion,
        nativeAvailable: false,
        route: 'JS_Fallback',
        attachedScrollView: false,
        scrollViewClass: 'none',
        scrollY: 0,
        contentHeight: 0,
        contentInsetTop: 0,
        contentInsetBottom: 0,
        totalCompensations: 0,
        negativeClampsCount: 0,
    };
}

const resolvedNative = resolveNativeChatScrollAnchorCapability();

export const nativeChatScrollAnchorCapability: NativeChatScrollAnchorCapability = resolvedNative.capability;
export const nativeChatScrollAnchorAvailable: boolean = resolvedNative.capability.available;

const RawNativeChatScrollAnchorView = resolvedNative.nativeView;

/**
 * Lightweight native scroll anchor, KeyboardDock registration, and iOS `scrollsToTop` coordinator
 * wrapping React Native's official `<ScrollView>`.
 *
 * On Web, older native binaries without `ChatScrollAnchorView`, binaries whose native
 * `capabilityVersion` is below `CHAT_SCROLL_ANCHOR_CAPABILITY_VERSION`, or binaries lacking a
 * registered view config, this component gracefully degrades to a plain `<View>` with safe no-op
 * ref methods so OTA updates and cross-platform imports never crash.
 */
export const NativeChatScrollAnchorView = React.forwardRef<
    NativeChatScrollAnchorViewRef,
    NativeChatScrollAnchorViewProps
>(function NativeChatScrollAnchorView(props, forwardedRef) {
    const {
        dockId,
        scrollsToTopEnabled = true,
        windowEpoch,
        anchorTransaction,
        onAnchorSettled,
        onScrollsToTopChange,
        style,
        children,
    } = props;

    const nativeRef = React.useRef<Partial<NativeChatScrollAnchorViewRef> | null>(null);

    const normalizedDockId = normalizeDockId(dockId);
    const normalizedWindowEpoch = normalizeWindowEpoch(windowEpoch);
    const normalizedAnchorTransaction = React.useMemo(
        () => normalizeAnchorTransaction(anchorTransaction),
        [
            anchorTransaction?.token,
            anchorTransaction?.reason,
            anchorTransaction?.itemId,
            anchorTransaction?.targetViewportY,
            anchorTransaction?.windowEpoch,
        ],
    );

    React.useImperativeHandle(
        forwardedRef,
        () => ({
            captureAnchor: async (itemId: string): Promise<CapturedNativeAnchor> => {
                const trimmedId = typeof itemId === 'string' ? itemId.trim() : '';
                if (!trimmedId) {
                    return { found: false, itemId: '' };
                }
                const host = nativeRef.current;
                if (!nativeChatScrollAnchorAvailable || !host || typeof host.captureAnchor !== 'function') {
                    return { found: false, itemId: trimmedId };
                }
                try {
                    const result = await host.captureAnchor(trimmedId);
                    return result ?? { found: false, itemId: trimmedId };
                } catch {
                    return { found: false, itemId: trimmedId };
                }
            },
            inspectItemGeometry: async (
                itemId: string,
                descendantTestId: string | null,
            ): Promise<InspectedItemGeometry> => {
                const trimmedId = typeof itemId === 'string' ? itemId.trim() : '';
                const fallback: InspectedItemGeometry = {
                    found: false,
                    itemId: trimmedId,
                    scrollY: 0,
                    descendantFound: false,
                };
                if (!trimmedId) {
                    return fallback;
                }
                const host = nativeRef.current;
                if (!nativeChatScrollAnchorAvailable || !host || typeof host.inspectItemGeometry !== 'function') {
                    return fallback;
                }
                try {
                    const result = await host.inspectItemGeometry(trimmedId, descendantTestId);
                    return result ?? fallback;
                } catch {
                    return fallback;
                }
            },
            getDiagnostics: async (): Promise<ChatScrollAnchorDiagnostics> => {
                const fallback = createFallbackDiagnostics(
                    nativeChatScrollAnchorCapability.nativeCapabilityVersion,
                );
                const host = nativeRef.current;
                if (!nativeChatScrollAnchorAvailable || !host || typeof host.getDiagnostics !== 'function') {
                    return fallback;
                }
                try {
                    const result = await host.getDiagnostics();
                    if (!result) {
                        return fallback;
                    }
                    return {
                        ...result,
                        nativeAvailable: result.nativeAvailable ?? true,
                    };
                } catch {
                    return fallback;
                }
            },
            clearAnchor: async (): Promise<void> => {
                const host = nativeRef.current;
                if (!nativeChatScrollAnchorAvailable || !host || typeof host.clearAnchor !== 'function') {
                    return;
                }
                try {
                    await host.clearAnchor();
                } catch {
                    // Safe no-op fallback on unmount/bridge error
                }
            },
        }),
        [],
    );

    if (!nativeChatScrollAnchorAvailable || !RawNativeChatScrollAnchorView) {
        return <View style={style}>{children}</View>;
    }

    return (
        <RawNativeChatScrollAnchorView
            ref={nativeRef}
            dockId={normalizedDockId}
            scrollsToTopEnabled={scrollsToTopEnabled}
            windowEpoch={normalizedWindowEpoch}
            anchorTransaction={normalizedAnchorTransaction}
            onAnchorSettled={onAnchorSettled}
            onScrollsToTopChange={onScrollsToTopChange}
            style={style}
        >
            {children}
        </RawNativeChatScrollAnchorView>
    );
});
