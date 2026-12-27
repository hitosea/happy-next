import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Image,
    PanResponder,
    Platform,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { useAllMachines, useLocalSetting, useLocalSettingMutable } from '@/sync/storage';
import { useHeaderHeight } from '@/utils/responsive';
import {
    getDesktopPlatform,
    getDesktopTitleBarDragProps,
    getDesktopWindowFullscreen,
    MACOS_TITLE_BAR_HEIGHT,
    MACOS_TRAFFIC_LIGHT_GUTTER,
    setDesktopWindowFullscreen,
} from '@/desktop/desktopWindowUtils';
import { useDesktopWindowFullscreen } from '@/desktop/useDesktopWindowFullscreen';
import { StatusDot } from '@/components/StatusDot';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import {
    attachEmulatorDevice,
    captureEmulatorScreenshot,
    clampEmulatorPanelWidth,
    clearEmulatorSessionError,
    completeEmulatorQualitySwitch,
    copyEmulatorScreenshot,
    DESKTOP_DEVICE_ID,
    detachEmulatorDevice,
    dismissEmulatorNotice,
    dismissEmulatorScreenshot,
    downloadEmulatorScreenshot,
    EMULATOR_PANEL_DEFAULT_WIDTH,
    emulatorSessionKey,
    inferMachinePlatform,
    isDesktopDeviceId,
    machineDisplayName,
    recordEmulatorLog,
    refreshMachineDevices,
    resolveSelectedMachine,
    rotateEmulatorDevice,
    selectEmulatorMachine,
    setEmulatorPanelOpen,
    setEmulatorQuality,
    setMachineActiveDevice,
    shutdownEmulatorDevice,
    triggerEmulatorButton,
    typeEmulatorText,
    updateLiveSessionDimensions,
    useEmulatorRuntime,
    type EmulatorActionNotice,
} from './emulatorPanelState';
import {
    canShutdownEmulatorDevice,
    EMULATOR_QUALITY_ORDER,
    EMULATOR_QUALITY_SPECS,
    formatEmulatorDeviceSubtitle,
    isIosPhysicalDevice,
    isIosQualityLockedByMissingFfmpeg,
    partitionEmulatorDevicesByState,
    resolveEmulatorAvailabilityReasonKey,
    resolveEmulatorDeviceDisplayState,
    resolveIosPhysicalSetupHint,
    resolveIosToolchainStatus,
    type EmulatorAttachedSessionStatus,
    type EmulatorAvailability,
    type EmulatorDevice,
    type EmulatorDeviceDisplayState,
    type EmulatorPlatform,
    type EmulatorQualityPreset,
    type EmulatorStreamStats,
} from './emulatorTypes';
import { iosPhysicalSetupHintMessage, LiveEmulatorCanvas } from './LiveEmulatorCanvas';
import type { EmulatorStreamRoute, EmulatorStreamRouteDetail } from './emulatorClient';
import {
    ActivityLogIcon,
    ClosePanelIcon,
    EmulatorPhoneIcon,
    FullscreenPanelIcon,
    RefreshDevicesIcon,
    RemoteDevicesIcon,
    RotateOrientationIcon,
    TerminalDeviceIcon,
} from './EmulatorIcons';
import { EmulatorFullscreenPortal } from './EmulatorFullscreenPortal';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { ComputerMonitorIcon } from '@/computer/ComputerIcons';
import { ComputerDeviceView, type ComputerDeviceStatus } from '@/computer/ComputerDeviceView';
import {
    COMPUTER_PANEL_DEFAULT_WIDTH,
    removeComputerSession,
    selectComputerMachine,
    useComputerRuntime,
} from '@/computer/computerPanelState';
import { summarizeComputerDoctor } from '@/computer/computerTypes';
import { useComputerPanelAvailable } from '@/computer/useComputerPanelAvailable';

function machinePlatformLabel(platform: 'darwin' | 'linux' | 'win32'): string {
    switch (platform) {
        case 'darwin':
            return 'macOS';
        case 'win32':
            return 'Windows';
        default:
            return 'Linux';
    }
}

function holdCursor(cursor: 'col-resize'): void {
    if (typeof document === 'undefined') return;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = cursor;
    window.getSelection()?.removeAllRanges();
}

function releaseCursor(): void {
    if (typeof document === 'undefined') return;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
}

function setWebTooltip(label?: string) {
    if (Platform.OS !== 'web') return undefined;
    return (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (label) {
            if (typeof node.setAttribute === 'function') {
                node.setAttribute('title', label);
            } else {
                node.title = label;
            }
        } else if (typeof node.removeAttribute === 'function') {
            node.removeAttribute('title');
        }
    };
}

function qualityTitle(preset: EmulatorQualityPreset): string {
    switch (preset) {
        case 'smooth':
            return t('emulatorPanel.qualitySmooth');
        case 'standard':
            return t('emulatorPanel.qualityStandard');
        case 'hd':
            return t('emulatorPanel.qualityHd');
        case 'hd60':
            return t('emulatorPanel.qualityHd60');
        case 'native':
            return t('emulatorPanel.qualityNative');
    }
}

function qualitySubtitle(preset: EmulatorQualityPreset): string {
    switch (preset) {
        case 'smooth':
            return t('emulatorPanel.qualitySmoothHint');
        case 'standard':
            return t('emulatorPanel.qualityStandardHint');
        case 'hd':
            return t('emulatorPanel.qualityHdHint');
        case 'hd60':
            return t('emulatorPanel.qualityHd60Hint');
        case 'native':
            return t('emulatorPanel.qualityNativeHint');
    }
}

function routeDirectTooltipLabel(detail: EmulatorStreamRouteDetail | null): string {
    return detail === 'webrtc'
        ? t('emulatorPanel.routeDirectP2p')
        : t('emulatorPanel.routeDirect');
}

function deviceKindLabel(device: EmulatorDevice): string {
    if (device.kind === 'physical') return t('emulatorPanel.deviceKindPhysical');
    if (device.kind === 'avd') return t('emulatorPanel.deviceKindAvd');
    return t('emulatorPanel.deviceKindSimulator');
}

function deviceDisplayStateLabel(state: EmulatorDeviceDisplayState): string {
    if (state === 'shutting-down') return t('emulatorPanel.stateShuttingDown');
    if (state === 'connected') return t('emulatorPanel.stateConnected');
    if (state === 'connecting') return t('emulatorPanel.stateConnecting');
    if (state === 'booted') return t('emulatorPanel.stateBooted');
    if (state === 'offline') return t('emulatorPanel.stateOffline');
    return t('emulatorPanel.stateShutdown');
}

function actionNoticeMessage(notice: EmulatorActionNotice): string {
    switch (notice.kind) {
        case 'rotate-unsupported':
            return t('emulatorPanel.rotateUnsupportedHint');
        case 'rotate-no-effect':
            return t('emulatorPanel.rotateNoEffectHint');
        case 'screenshot-failed':
            return t('emulatorPanel.screenshotFailed');
    }
}

function formatTelemetryParts(stats: EmulatorStreamStats): string[] {
    const parts = [`${stats.fps}fps`];
    if (stats.kbps > 0) {
        parts.push(stats.kbps >= 1000 ? `${(stats.kbps / 1000).toFixed(1)}Mbps` : `${stats.kbps}kbps`);
    }
    if (stats.latencyMs > 0) {
        parts.push(`${stats.latencyMs}ms`);
    }
    return parts;
}

interface StatusDeviceGroup {
    key: 'booted' | 'offline' | 'shutdown';
    title: string;
    items: EmulatorDevice[];
}

function groupDevicesByState(
    devices: readonly EmulatorDevice[],
    machineId: string | null,
    sessionsByDevice: Readonly<Record<string, { status: EmulatorAttachedSessionStatus } | undefined>>,
    shuttingDownByDevice: Readonly<Record<string, boolean>>,
): StatusDeviceGroup[] {
    const { booted, offline, shutdown } = partitionEmulatorDevicesByState(
        devices,
        (dev) => (machineId ? sessionsByDevice[emulatorSessionKey(machineId, dev.id)]?.status : undefined),
        (dev) => (machineId ? Boolean(shuttingDownByDevice[emulatorSessionKey(machineId, dev.id)]) : false),
    );
    const groups: StatusDeviceGroup[] = [];
    if (booted.length > 0) {
        groups.push({
            key: 'booted',
            title: `${t('emulatorPanel.stateBooted')} · ${booted.length}`,
            items: booted,
        });
    }
    if (offline.length > 0) {
        groups.push({
            key: 'offline',
            title: `${t('emulatorPanel.stateOffline')} · ${offline.length}`,
            items: offline,
        });
    }
    if (shutdown.length > 0) {
        groups.push({
            key: 'shutdown',
            title: `${t('emulatorPanel.stateShutdown')} · ${shutdown.length}`,
            items: shutdown,
        });
    }
    return groups;
}

interface MachineOption {
    id: string;
    name: string;
    platform: 'darwin' | 'linux' | 'win32';
    online: boolean;
}

const MachineSegmentedTabs = memo(({
    options,
    selectedId,
    onSelect,
    compact = false,
    trackBg,
    activeBg,
    textColor,
    secondaryColor,
}: {
    options: readonly MachineOption[];
    selectedId: string;
    onSelect: (item: MachineOption) => void;
    compact?: boolean;
    trackBg: string;
    activeBg: string;
    textColor: string;
    secondaryColor: string;
}) => {
    const scrollRef = useRef<ScrollView>(null);
    const viewportRef = useRef<View>(null);
    const scrollStateRef = useRef({ scrollX: 0, containerW: 0, contentW: 0 });
    const itemNodesRef = useRef<Map<string, HTMLElement>>(new Map());
    const didMountScrollRef = useRef(false);
    const [fade, setFade] = useState({ left: false, right: false });

    const useEqualFlex = options.length <= 2;

    const syncFade = useCallback((nextScrollX: number, nextContainerW: number, nextContentW: number) => {
        scrollStateRef.current = {
            scrollX: nextScrollX,
            containerW: nextContainerW,
            contentW: nextContentW,
        };
        const left = nextScrollX > 2;
        const right = nextContentW - nextContainerW - nextScrollX > 2;
        setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    }, []);

    // Only scroll the active tab into view on initial mount or when selectedId changes.
    useEffect(() => {
        if (Platform.OS !== 'web' || useEqualFlex) return undefined;
        const isFirst = !didMountScrollRef.current;
        didMountScrollRef.current = true;
        const raf = requestAnimationFrame(() => {
            const tabEl = itemNodesRef.current.get(selectedId);
            if (tabEl && typeof tabEl.scrollIntoView === 'function') {
                tabEl.scrollIntoView({
                    block: 'nearest',
                    inline: 'nearest',
                    behavior: isFirst ? 'auto' : 'smooth',
                });
            }
        });
        return () => cancelAnimationFrame(raf);
    }, [selectedId, useEqualFlex]);

    useEffect(() => {
        if (Platform.OS !== 'web' || useEqualFlex) return undefined;
        const node = viewportRef.current as unknown as HTMLElement | null;
        if (!node || typeof node.addEventListener !== 'function') return undefined;

        const onWheel = (event: WheelEvent) => {
            // Let native horizontal trackpad / shift-wheel scrolling run untouched.
            if (Math.abs(event.deltaX) >= Math.abs(event.deltaY) || !event.deltaY) {
                return;
            }
            const scrollEl = (
                scrollRef.current as unknown as { getScrollableNode?: () => HTMLElement | null } | null
            )?.getScrollableNode?.();
            if (!scrollEl || scrollEl.scrollWidth <= scrollEl.clientWidth + 2) return;
            const prevLeft = scrollEl.scrollLeft;
            const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
            const nextLeft = Math.max(0, Math.min(maxScroll, prevLeft + event.deltaY));
            if (nextLeft !== prevLeft) {
                event.preventDefault();
                scrollEl.scrollLeft = nextLeft;
                syncFade(nextLeft, scrollEl.clientWidth, scrollEl.scrollWidth);
            }
        };

        node.addEventListener('wheel', onWheel, { passive: false });
        return () => node.removeEventListener('wheel', onWheel);
    }, [syncFade, useEqualFlex]);

    const fadeMaskStyle = useMemo(() => {
        if (Platform.OS !== 'web' || useEqualFlex) return undefined;
        let mask: string | undefined;
        if (fade.left && fade.right) {
            mask = 'linear-gradient(to right, transparent 0px, #000 22px, #000 calc(100% - 22px), transparent 100%)';
        } else if (fade.right) {
            mask = 'linear-gradient(to right, #000 0px, #000 calc(100% - 26px), transparent 100%)';
        } else if (fade.left) {
            mask = 'linear-gradient(to right, transparent 0px, #000 26px, #000 100%)';
        }
        return mask ? ({ maskImage: mask, WebkitMaskImage: mask } as any) : undefined;
    }, [fade.left, fade.right, useEqualFlex]);

    if (options.length === 0) {
        return null;
    }

    const buttons = options.map((item) => {
        const selected = selectedId === item.id;
        return (
            <Pressable
                key={item.id}
                ref={(node: any) => {
                    if (Platform.OS === 'web') {
                        if (node && typeof node === 'object') {
                            const el = node as HTMLElement;
                            if (el.style) {
                                // Leave peek room (~44px, past the 22-26px edge fade) so adjacent tabs stay visible on scrollIntoView.
                                el.style.scrollMarginLeft = '44px';
                                el.style.scrollMarginRight = '44px';
                            }
                            itemNodesRef.current.set(item.id, el);
                        } else {
                            itemNodesRef.current.delete(item.id);
                        }
                    }
                    setWebTooltip(item.name)?.(node);
                }}
                accessibilityLabel={item.name}
                onPress={() => onSelect(item)}
                style={({ hovered }: any) => [
                    styles.segBtn,
                    compact && styles.segBtnCompact,
                    useEqualFlex ? styles.segBtnFlex : styles.segBtnScrollItem,
                    selected && [
                        styles.segBtnActive,
                        {
                            backgroundColor: activeBg,
                            shadowColor: '#000000',
                        },
                    ],
                    !selected && hovered && { opacity: 0.85 },
                    !item.online && !selected && { opacity: 0.6 },
                ]}
            >
                <Text
                    numberOfLines={1}
                    style={[
                        styles.segBtnText,
                        selected && styles.segBtnTextActive,
                        compact && styles.segBtnTextCompact,
                        { color: selected ? textColor : secondaryColor },
                    ]}
                >
                    {item.name}
                </Text>
            </Pressable>
        );
    });

    if (useEqualFlex) {
        return (
            <View style={[styles.segTrack, { backgroundColor: trackBg }]}>
                {buttons}
            </View>
        );
    }

    return (
        <View style={[styles.segTrack, { backgroundColor: trackBg }]}>
            <View
                ref={viewportRef}
                style={[styles.segFadeViewport, fadeMaskStyle]}
                onLayout={(e) => {
                    const nextW = e.nativeEvent.layout.width;
                    syncFade(scrollStateRef.current.scrollX, nextW, scrollStateRef.current.contentW);
                }}
            >
                <ScrollView
                    ref={scrollRef}
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    scrollEventThrottle={16}
                    onContentSizeChange={(w) => {
                        syncFade(scrollStateRef.current.scrollX, scrollStateRef.current.containerW, w);
                    }}
                    onScroll={(e) => {
                        syncFade(
                            e.nativeEvent.contentOffset.x,
                            e.nativeEvent.layoutMeasurement.width,
                            e.nativeEvent.contentSize.width,
                        );
                    }}
                    contentContainerStyle={styles.segScrollContent}
                >
                    {buttons}
                </ScrollView>
            </View>
        </View>
    );
});

function localizeAvailabilityReason(
    platform: EmulatorPlatform,
    reason: string | undefined,
): string | undefined {
    const key = resolveEmulatorAvailabilityReasonKey(platform, reason);
    if (key === 'android-no-sdk') {
        return t('emulatorPanel.androidUnavailableNoSdk');
    }
    if (key === 'ios-requires-macos') {
        return t('emulatorPanel.iosUnavailableRequiresMacos');
    }
    return reason;
}

function renderAvailabilityHints(
    availability: EmulatorAvailability | null | undefined,
    machinePlatform: 'darwin' | 'linux' | 'win32',
    devices: readonly EmulatorDevice[],
    colors: { text: string; secondary: string; divider: string; success: string; disconnected: string },
) {
    if (!availability) return null;
    const iosStatus = resolveIosToolchainStatus(availability, devices);
    const rows: Array<{ key: EmulatorPlatform; label: string; available: boolean; reason?: string }> = [
        {
            key: 'android',
            label: 'Android',
            available: availability.android.available,
            reason: localizeAvailabilityReason('android', availability.android.reason),
        },
    ];
    if (
        machinePlatform === 'darwin' ||
        iosStatus.available ||
        iosStatus.physicalAvailable
    ) {
        rows.push({
            key: 'ios',
            label: 'iOS',
            available: iosStatus.available,
            reason: localizeAvailabilityReason('ios', availability.ios.reason),
        });
    }

    return (
        <View style={styles.availabilityList}>
            {rows.map((row, idx) => (
                <View
                    key={row.key}
                    style={[
                        styles.availabilityRow,
                        idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.divider },
                    ]}
                >
                    <View style={styles.availabilityHeader}>
                        <StatusDot
                            color={row.available ? colors.success : colors.disconnected}
                            size={6}
                            style={!row.available ? { opacity: 0.45 } : undefined}
                        />
                        <Text style={[styles.menuRowTitle, { color: colors.text }]}>
                            {row.label}
                        </Text>
                        <Text style={[styles.rowDetailText, { color: colors.secondary, marginLeft: 'auto' }]}>
                            {row.available ? t('emulatorPanel.stateBooted') : t('emulatorPanel.stateShutdown')}
                        </Text>
                    </View>
                    {row.reason ? (
                        <Text style={[styles.menuRowSub, { color: colors.secondary, marginTop: 3 }]}>
                            {row.reason}
                        </Text>
                    ) : null}
                </View>
            ))}
        </View>
    );
}

export const EmulatorPanel = memo(({ open, containerWidth }: { open: boolean; containerWidth: number }) => {
    const { theme } = useUnistyles();
    const headerHeight = useHeaderHeight();
    const computerAvailable = useComputerPanelAvailable();
    const { openMachine: openMachineTerminal } = useOpenTerminal();
    const machines = useAllMachines();
    const machineMap = useMemo(() => {
        const map: Record<string, (typeof machines)[number]> = {};
        for (const m of machines) map[m.id] = m;
        return map;
    }, [machines]);

    const devicesByMachine = useEmulatorRuntime((s) => s.devicesByMachine);
    const availabilityByMachine = useEmulatorRuntime((s) => s.availabilityByMachine);
    const loadingDevicesByMachine = useEmulatorRuntime((s) => s.loadingDevicesByMachine);
    const devicesErrorByMachine = useEmulatorRuntime((s) => s.devicesErrorByMachine);
    const sessionsByDevice = useEmulatorRuntime((s) => s.sessionsByDevice);
    const shuttingDownByDevice = useEmulatorRuntime((s) => s.shuttingDownByDevice);
    const rotatingByDevice = useEmulatorRuntime((s) => s.rotatingByDevice);
    const logsByDevice = useEmulatorRuntime((s) => s.logsByDevice);
    const latestScreenshot = useEmulatorRuntime((s) => s.latestScreenshot);
    const capturingScreenshot = useEmulatorRuntime((s) => s.capturingScreenshot);
    const actionNotice = useEmulatorRuntime((s) => s.actionNotice);

    const computerSessionsByTarget = useComputerRuntime((s) => s.sessionsByTarget);
    const computerDoctorByMachine = useComputerRuntime((s) => s.doctorByMachine);

    const selectedMachineId = useLocalSetting('emulatorSelectedMachineId');
    const qualityByMachine = useLocalSetting('emulatorQualityByMachine');
    const activeDeviceByMachine = useLocalSetting('emulatorActiveDeviceByMachine');
    const [storedWidth, setStoredWidth] = useLocalSettingMutable('emulatorPanelWidth');

    const activeMachine = useMemo(
        () => resolveSelectedMachine(selectedMachineId, machineMap),
        [selectedMachineId, machineMap],
    );
    const activeMachinePlatform = inferMachinePlatform(activeMachine);
    const isMachineOnline = Boolean(activeMachine && activeMachine.active !== false);

    // Automatically discover devices & active daemon sessions whenever the panel opens
    // or the target machine changes / comes back online.
    useEffect(() => {
        if (!open || !activeMachine || !isMachineOnline) {
            return;
        }
        void refreshMachineDevices(activeMachine.id, { refresh: false });
    }, [open, activeMachine?.id, isMachineOnline]);

    const devices = activeMachine ? devicesByMachine[activeMachine.id] ?? [] : [];
    const availability = activeMachine ? availabilityByMachine[activeMachine.id] ?? null : null;
    const isLoadingDevices = activeMachine ? Boolean(loadingDevicesByMachine[activeMachine.id]) : false;
    const devicesError = activeMachine ? devicesErrorByMachine[activeMachine.id] ?? null : null;
    const statusGroups = useMemo(
        () => groupDevicesByState(devices, activeMachine?.id ?? null, sessionsByDevice, shuttingDownByDevice),
        [devices, activeMachine?.id, sessionsByDevice, shuttingDownByDevice],
    );

    const activeDeviceId = activeMachine ? activeDeviceByMachine[activeMachine.id] ?? null : null;
    const isDesktopSelected = Boolean(
        computerAvailable && activeMachine && isMachineOnline && isDesktopDeviceId(activeDeviceId),
    );
    const activeDevice = useMemo(
        () => (isDesktopSelected ? null : devices.find((d) => d.id === activeDeviceId) ?? null),
        [devices, activeDeviceId, isDesktopSelected],
    );
    const activeSessionKey = activeMachine && activeDevice
        ? emulatorSessionKey(activeMachine.id, activeDevice.id)
        : null;
    const activeSession = activeSessionKey ? sessionsByDevice[activeSessionKey] ?? null : null;
    const isRotating = activeSessionKey ? Boolean(rotatingByDevice[activeSessionKey]) : false;
    const quality: EmulatorQualityPreset = activeMachine ? qualityByMachine[activeMachine.id] ?? 'smooth' : 'smooth';
    const iosQualityLockedByMissingFfmpeg = isIosQualityLockedByMissingFfmpeg(
        activeDevice?.platform,
        availability,
    );
    const effectiveQuality: EmulatorQualityPreset = iosQualityLockedByMissingFfmpeg ? 'native' : quality;
    const logs = activeSessionKey ? logsByDevice[activeSessionKey] ?? [] : [];

    const [dragWidth, setDragWidth] = useState<number | null>(null);
    const [hoverResize, setHoverResize] = useState(false);
    const [stageSize, setStageSize] = useState({ width: 360, height: 540 });
    const [dockWidth, setDockWidth] = useState<number>(0);
    const [openPopover, setOpenPopover] = useState<'none' | 'device' | 'quality'>('none');
    const [logsOpen, setLogsOpen] = useState(false);
    const [textBarOpen, setTextBarOpen] = useState(false);
    const [textDraft, setTextDraft] = useState('');
    const [sendingText, setSendingText] = useState(false);
    const [shutterFlashKey, setShutterFlashKey] = useState(0);
    const [streamStats, setStreamStats] = useState<EmulatorStreamStats | null>(null);
    const [streamRoute, setStreamRoute] = useState<EmulatorStreamRoute | null>(null);
    const [streamRouteDetail, setStreamRouteDetail] = useState<EmulatorStreamRouteDetail | null>(null);
    const [desktopRefreshSignal, setDesktopRefreshSignal] = useState(0);
    const [desktopStatus, setDesktopStatus] = useState<ComputerDeviceStatus>({
        connected: false,
        switchingQuality: false,
        route: null,
        routeDetail: null,
        healthColor: theme.colors.status.disconnected,
    });
    const panelRef = useRef<any>(null);
    const [panelLayoutWidth, setPanelLayoutWidth] = useState(0);
    const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
    const [isFallbackFullscreen, setIsFallbackFullscreen] = useState(false);
    const isFullscreen = isNativeFullscreen || isFallbackFullscreen;
    const desktopPlatform = getDesktopPlatform();
    const isDesktopApp = desktopPlatform !== null;
    const isMacOSDesktop = desktopPlatform === 'macos';
    const isMacOSFallbackFullscreen = isMacOSDesktop && isFallbackFullscreen;
    const isDesktopWindowFullscreen = useDesktopWindowFullscreen(isDesktopApp && isFallbackFullscreen);
    const reserveMacOSTrafficLights = isMacOSFallbackFullscreen && !isDesktopWindowFullscreen;
    const effectiveHeaderHeight = isMacOSFallbackFullscreen ? MACOS_TITLE_BAR_HEIGHT : headerHeight;
    const ownsDesktopWindowFullscreenRef = useRef(false);
    const observedDesktopFullscreenRef = useRef(false);
    const desktopFullscreenRequestRef = useRef(0);
    const desktopHeaderDragProps = getDesktopTitleBarDragProps(isMacOSFallbackFullscreen, { allowMaximize: true });

    const exitFullscreenIfActive = useCallback(() => {
        desktopFullscreenRequestRef.current += 1;
        setIsFallbackFullscreen(false);
        if (ownsDesktopWindowFullscreenRef.current) {
            ownsDesktopWindowFullscreenRef.current = false;
            observedDesktopFullscreenRef.current = false;
            void setDesktopWindowFullscreen(false);
        }
        if (typeof document === 'undefined') return;
        const doc = document as Document & {
            webkitFullscreenElement?: Element | null;
            webkitExitFullscreen?: () => Promise<void> | void;
        };
        if (doc.fullscreenElement || doc.webkitFullscreenElement) {
            try {
                if (typeof doc.exitFullscreen === 'function') {
                    void doc.exitFullscreen();
                } else if (typeof doc.webkitExitFullscreen === 'function') {
                    void doc.webkitExitFullscreen();
                }
            } catch {
                // Ignore browser fullscreen exit failures.
            }
        }
    }, []);

    const handleToggleFullscreen = useCallback(() => {
        setOpenPopover('none');
        if (isFullscreen) {
            exitFullscreenIfActive();
            return;
        }
        if (isDesktopApp) {
            const requestId = ++desktopFullscreenRequestRef.current;
            observedDesktopFullscreenRef.current = false;
            setIsFallbackFullscreen(true);
            void (async () => {
                const alreadyFullscreen = await getDesktopWindowFullscreen();
                if (desktopFullscreenRequestRef.current !== requestId) {
                    return;
                }
                if (alreadyFullscreen) {
                    ownsDesktopWindowFullscreenRef.current = false;
                    return;
                }
                ownsDesktopWindowFullscreenRef.current = true;
                const entered = await setDesktopWindowFullscreen(true);
                if (!entered) {
                    if (desktopFullscreenRequestRef.current === requestId) {
                        ownsDesktopWindowFullscreenRef.current = false;
                    }
                    return;
                }
                if (desktopFullscreenRequestRef.current !== requestId) {
                    ownsDesktopWindowFullscreenRef.current = false;
                    void setDesktopWindowFullscreen(false);
                }
            })();
            return;
        }
        if (typeof document === 'undefined') {
            setIsFallbackFullscreen(true);
            return;
        }
        const node = panelRef.current as (HTMLElement & {
            webkitRequestFullscreen?: () => Promise<void> | void;
        }) | null;
        if (node) {
            try {
                const req =
                    typeof node.requestFullscreen === 'function'
                        ? node.requestFullscreen()
                        : typeof node.webkitRequestFullscreen === 'function'
                            ? node.webkitRequestFullscreen()
                            : null;
                if (req && typeof (req as Promise<void>).catch === 'function') {
                    void (req as Promise<void>).catch(() => {
                        setIsFallbackFullscreen(true);
                    });
                    return;
                }
                if (req !== null) {
                    return;
                }
            } catch {
                // Fall back to full-window overlay below.
            }
        }
        setIsFallbackFullscreen(true);
    }, [exitFullscreenIfActive, isDesktopApp, isFullscreen]);

    useEffect(() => {
        if (typeof document === 'undefined') return;
        const syncFullscreen = () => {
            const doc = document as Document & { webkitFullscreenElement?: Element | null };
            const activeEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
            setIsNativeFullscreen(Boolean(activeEl && panelRef.current && activeEl === panelRef.current));
        };
        document.addEventListener('fullscreenchange', syncFullscreen);
        document.addEventListener('webkitfullscreenchange', syncFullscreen as EventListener);
        return () => {
            document.removeEventListener('fullscreenchange', syncFullscreen);
            document.removeEventListener('webkitfullscreenchange', syncFullscreen as EventListener);
        };
    }, []);

    useEffect(() => {
        if (!isFallbackFullscreen || !ownsDesktopWindowFullscreenRef.current) {
            observedDesktopFullscreenRef.current = false;
            return;
        }
        if (isDesktopWindowFullscreen) {
            observedDesktopFullscreenRef.current = true;
            return;
        }
        if (observedDesktopFullscreenRef.current) {
            ownsDesktopWindowFullscreenRef.current = false;
            observedDesktopFullscreenRef.current = false;
            setIsFallbackFullscreen(false);
        }
    }, [isFallbackFullscreen, isDesktopWindowFullscreen]);

    useEffect(() => {
        if (!isFallbackFullscreen || typeof window === 'undefined') return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
                exitFullscreenIfActive();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [isFallbackFullscreen, exitFullscreenIfActive]);

    useEffect(() => {
        if (!open) {
            exitFullscreenIfActive();
        }
    }, [open, exitFullscreenIfActive]);

    useEffect(() => {
        return () => {
            desktopFullscreenRequestRef.current += 1;
            if (ownsDesktopWindowFullscreenRef.current) {
                ownsDesktopWindowFullscreenRef.current = false;
                observedDesktopFullscreenRef.current = false;
                void setDesktopWindowFullscreen(false);
            }
        };
    }, []);

    // Clear stale stream stats whenever active machine/device changes or disconnects.
    useEffect(() => {
        setStreamStats(null);
        setStreamRoute(null);
        setStreamRouteDetail(null);
        setTextBarOpen(false);
    }, [activeSessionKey]);

    useEffect(() => {
        if (
            !activeSession ||
            (activeSession.status !== 'connected' && activeSession.status !== 'switching-quality')
        ) {
            setStreamStats(null);
            setStreamRoute(null);
            setStreamRouteDetail(null);
            setTextBarOpen(false);
        }
    }, [activeSession?.status]);

    // Dismiss floating popovers when leaving the active-device stage so popovers never
    // overlap the full-panel device list.
    useEffect(() => {
        if (!isDesktopSelected && (!activeDevice || !activeSession)) {
            setOpenPopover('none');
        }
    }, [isDesktopSelected, activeDevice?.id, activeSession?.deviceId]);

    const defaultPanelWidth = isDesktopSelected
        ? COMPUTER_PANEL_DEFAULT_WIDTH
        : EMULATOR_PANEL_DEFAULT_WIDTH;
    const width = clampEmulatorPanelWidth(
        dragWidth ?? storedWidth ?? defaultPanelWidth,
        containerWidth,
    );

    const latest = useRef({ width, containerWidth, setStoredWidth });
    latest.current = { width, containerWidth, setStoredWidth };
    const dragStartWidth = useRef(width);

    const resizeResponder = useMemo(() => {
        const nextWidth = (dx: number) =>
            clampEmulatorPanelWidth(dragStartWidth.current - dx, latest.current.containerWidth);
        return PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponder: () => true,
            onPanResponderTerminationRequest: () => false,
            onPanResponderGrant: () => {
                holdCursor('col-resize');
                dragStartWidth.current = latest.current.width;
                setDragWidth(latest.current.width);
            },
            onPanResponderMove: (_e, gesture) => setDragWidth(nextWidth(gesture.dx)),
            onPanResponderRelease: (_e, gesture) => {
                releaseCursor();
                latest.current.setStoredWidth(nextWidth(gesture.dx));
                setDragWidth(null);
            },
            onPanResponderTerminate: () => {
                releaseCursor();
                setDragWidth(null);
            },
        });
    }, []);

    const machineOptions = useMemo(() => {
        const items: MachineOption[] = machines.map((m) => ({
            id: m.id,
            name: machineDisplayName(m),
            platform: inferMachinePlatform(m),
            online: m.active !== false,
        }));
        items.sort((a, b) => Number(b.online) - Number(a.online));
        return items;
    }, [machines]);

    const handleCaptureScreenshot = useCallback(() => {
        if (!activeMachine || !activeDevice || capturingScreenshot) return;
        setShutterFlashKey((n) => n + 1);
        void captureEmulatorScreenshot(activeMachine.id, activeDevice.id);
    }, [activeMachine, activeDevice, capturingScreenshot]);

    const handleRefreshDevices = useCallback(() => {
        if (!activeMachine) return;
        void refreshMachineDevices(activeMachine.id, { refresh: true });
    }, [activeMachine]);

    const handleSelectMachine = useCallback((item: MachineOption) => {
        selectEmulatorMachine(item.id);
    }, []);

    const togglePopover = useCallback((target: 'device' | 'quality') => {
        setOpenPopover((prev) => (prev === target ? 'none' : target));
    }, []);

    const handleSendTextDraft = useCallback(async () => {
        if (!activeMachine || !activeDevice || !textDraft.trim() || sendingText) return;
        setSendingText(true);
        try {
            const ok = await typeEmulatorText(activeMachine.id, activeDevice.id, textDraft, true);
            if (ok) {
                setTextDraft('');
            }
        } finally {
            setSendingText(false);
        }
    }, [activeMachine, activeDevice, textDraft, sendingText]);

    const handleStreamRouteChange = useCallback(
        (route: EmulatorStreamRoute, detail?: EmulatorStreamRouteDetail) => {
            setStreamRoute(route);
            setStreamRouteDetail(detail ?? (route === 'relay' ? 'relay' : 'ws'));
        },
        [],
    );

    const handleStreamDimensions = useCallback(
        (dims: { width: number; height: number; orientation: 'portrait' | 'landscape' }) => {
            if (!activeMachine || !activeDevice) return;
            updateLiveSessionDimensions(activeMachine.id, activeDevice.id, dims);
        },
        [activeMachine, activeDevice],
    );

    const handleQualitySwitchRendered = useCallback(
        (seq: number) => {
            if (!activeMachine || !activeDevice) return;
            completeEmulatorQualitySwitch(activeMachine.id, activeDevice.id, seq);
        },
        [activeMachine, activeDevice],
    );

    const handleCanvasUserAction = useCallback(
        (summary: string, detail?: string) => {
            if (!activeMachine || !activeDevice) return;
            recordEmulatorLog(activeMachine.id, activeDevice.id, 'user', summary, detail);
        },
        [activeMachine, activeDevice],
    );

    const desktopListState = useMemo<'connected' | 'connecting' | 'needs-permission' | 'online'>(() => {
        if (!activeMachine) return 'online';
        const machineSessions = Object.values(computerSessionsByTarget).filter(
            (s) => s.machineId === activeMachine.id,
        );
        if (
            machineSessions.some(
                (s) => s.status === 'connected' || s.status === 'switching-quality',
            )
        ) {
            return 'connected';
        }
        if (machineSessions.some((s) => s.status === 'connecting')) {
            return 'connecting';
        }
        const doctor = computerDoctorByMachine[activeMachine.id];
        if (doctor && summarizeComputerDoctor(doctor).hasPermissionIssues) {
            return 'needs-permission';
        }
        return 'online';
    }, [activeMachine, computerSessionsByTarget, computerDoctorByMachine]);

    const handleSelectDesktop = useCallback(() => {
        if (!activeMachine || !isMachineOnline) return;
        selectComputerMachine(activeMachine.id);
        setMachineActiveDevice(activeMachine.id, DESKTOP_DEVICE_ID);
        setOpenPopover('none');
    }, [activeMachine, isMachineOnline]);

    const handleOpenMachineTerminal = useCallback(() => {
        if (!activeMachine || !isMachineOnline) return;
        exitFullscreenIfActive();
        setOpenPopover('none');
        openMachineTerminal(activeMachine.id);
    }, [activeMachine, isMachineOnline, exitFullscreenIfActive, openMachineTerminal]);

    if (!open) {
        return null;
    }

    const isConnected =
        Boolean(activeMachine && activeDevice && activeSession) &&
        (activeSession?.status === 'connected' || activeSession?.status === 'switching-quality');
    const canFullscreen = isDesktopSelected || isConnected;
    const effectivePanelWidth = isFullscreen && panelLayoutWidth > 0 ? panelLayoutWidth : width;
    const compactDock = effectivePanelWidth < 345;

    // Unified 6-color visual rule shared by the header status dot and quality telemetry:
    // gray = disconnected (applied on header dot), red = offline/error (non-latency),
    // green <=100ms, blue 100–500ms, yellow 500–1000ms, orange >1000ms or transitional.
    const healthColor = !isMachineOnline || streamStats?.health === 'poor'
        ? theme.colors.textDestructive
        : activeSession?.status === 'switching-quality' || streamStats?.health === 'warn'
            ? (theme.dark ? '#FF9F0A' : '#FF9500')
            : streamStats?.health === 'fair'
                ? (theme.dark ? '#FFD60A' : '#CA8A04')
                : streamStats?.health === 'good'
                    ? theme.colors.textLink
                    : theme.colors.success;

    const segmentedTrackBg = theme.colors.floatingOverlay.segmentedBackground;
    const segmentedActiveBg = theme.colors.floatingOverlay.segmentedSelected;
    const glassDockBg = theme.dark ? 'rgba(34, 34, 38, 0.88)' : 'rgba(255, 255, 255, 0.88)';
    const glassWebStyle = Platform.OS === 'web'
        ? ({
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
        } as any)
        : null;

    const renderDeviceIcon = (dev: EmulatorDevice, size: 'md' | 'sm') => {
        const isBooted = dev.state === 'booted';
        const dim = size === 'md' ? 30 : 26;
        const deviceDescriptor = `${dev.name} ${dev.model ?? ''}`.toLowerCase();
        const isTablet = deviceDescriptor.includes('ipad') || deviceDescriptor.includes('tablet');
        return (
            <View
                style={{
                    width: dim,
                    height: dim,
                    borderRadius: 8,
                    backgroundColor: theme.colors.groupped.background,
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: isBooted ? 1 : 0.55,
                }}
            >
                {isTablet ? (
                    <Ionicons
                        name="tablet-portrait-outline"
                        size={size === 'md' ? 16 : 14}
                        color={theme.colors.text}
                    />
                ) : (
                    <EmulatorPhoneIcon
                        size={size === 'md' ? 17 : 15}
                        color={theme.colors.text}
                        strokeWidth={1.6}
                    />
                )}
            </View>
        );
    };

    const renderDesktopIcon = (size: 'md' | 'sm') => {
        const dim = size === 'md' ? 30 : 26;
        return (
            <View
                style={{
                    width: dim,
                    height: dim,
                    borderRadius: 8,
                    backgroundColor: theme.colors.groupped.background,
                    alignItems: 'center',
                    justifyContent: 'center',
                }}
            >
                <ComputerMonitorIcon
                    size={size === 'md' ? 17 : 15}
                    color={theme.colors.text}
                    strokeWidth={1.6}
                />
            </View>
        );
    };

    const renderTerminalIcon = (size: 'md' | 'sm') => {
        const dim = size === 'md' ? 30 : 26;
        return (
            <View
                style={{
                    width: dim,
                    height: dim,
                    borderRadius: 8,
                    backgroundColor: theme.colors.groupped.background,
                    alignItems: 'center',
                    justifyContent: 'center',
                }}
            >
                <TerminalDeviceIcon
                    size={size === 'md' ? 17 : 15}
                    color={theme.colors.text}
                    strokeWidth={1.6}
                />
            </View>
        );
    };

    const renderTerminalCardRow = (index: number) => {
        const terminalName = t('emulatorPanel.terminalDeviceName');
        const subtitle = t('sessionScope.openTerminal');
        const rowTooltip = activeMachine
            ? `${subtitle} · ${machineDisplayName(activeMachine)}`
            : subtitle;
        return (
            <Pressable
                key="__terminal__"
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                onPress={handleOpenMachineTerminal}
                style={({ hovered, pressed }: any) => [
                    styles.cardRow,
                    (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                ]}
            >
                {index > 0 ? (
                    <View
                        pointerEvents="none"
                        style={[styles.cardInsetDivider, { backgroundColor: theme.colors.divider }]}
                    />
                ) : null}

                {renderTerminalIcon('md')}

                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.cardRowTitle, { color: theme.colors.text }]}>
                        {terminalName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.cardRowSub, { color: theme.colors.textSecondary }]}>
                        {subtitle}
                    </Text>
                </View>

                <View style={styles.rowRight}>
                    <StatusDot color={theme.colors.status.connected} size={6} />
                    <Text style={[styles.rowDetailText, { color: theme.colors.textSecondary }]}>
                        {t('emulatorPanel.stateBooted')}
                    </Text>
                    <Ionicons name="chevron-forward" size={14} color={theme.colors.groupped.chevron} />
                </View>
            </Pressable>
        );
    };

    const renderTerminalMenuRow = () => {
        const terminalName = t('emulatorPanel.terminalDeviceName');
        const subtitle = t('sessionScope.openTerminal');
        const rowTooltip = activeMachine
            ? `${subtitle} · ${machineDisplayName(activeMachine)}`
            : subtitle;
        return (
            <Pressable
                key="__terminal__"
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                onPress={handleOpenMachineTerminal}
                style={({ hovered, pressed }: any) => [
                    styles.menuRow,
                    (hovered || pressed) && {
                        backgroundColor: theme.colors.floatingOverlay.pressed,
                    },
                ]}
            >
                {renderTerminalIcon('sm')}
                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                        {terminalName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                        {subtitle}
                    </Text>
                </View>
                <View style={styles.rowRight}>
                    <StatusDot color={theme.colors.success} size={6} />
                </View>
            </Pressable>
        );
    };

    const renderDesktopCardRow = () => {
        const platformLabel = machinePlatformLabel(activeMachinePlatform);
        const isDesktopConn = desktopListState === 'connected';
        const isDesktopConnecting = desktopListState === 'connecting';
        const isDesktopNeedsPerm = desktopListState === 'needs-permission';
        const statusDotColor = isDesktopConn
            ? theme.colors.textLink
            : isDesktopConnecting || isDesktopNeedsPerm
                ? '#FF9500'
                : theme.colors.status.connected;
        const statusTextColor = isDesktopConn
            ? theme.colors.textLink
            : isDesktopConnecting || isDesktopNeedsPerm
                ? '#FF9500'
                : theme.colors.textSecondary;
        const statusLabel = isDesktopConn
            ? t('emulatorPanel.stateConnected')
            : isDesktopConnecting
                ? t('emulatorPanel.stateConnecting')
                : isDesktopNeedsPerm
                    ? t('computerPanel.doctorMissing')
                    : t('emulatorPanel.stateBooted');
        const desktopName = t('emulatorPanel.desktopDeviceName');
        const rowTooltip = `${desktopName} · ${platformLabel}`;
        return (
            <Pressable
                key={DESKTOP_DEVICE_ID}
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                onPress={handleSelectDesktop}
                style={({ hovered, pressed }: any) => [
                    styles.cardRow,
                    (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                ]}
            >
                {renderDesktopIcon('md')}

                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.cardRowTitle, { color: theme.colors.text }]}>
                        {desktopName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.cardRowSub, { color: theme.colors.textSecondary }]}>
                        {platformLabel}
                    </Text>
                </View>

                <View style={styles.rowRight}>
                    <StatusDot color={statusDotColor} size={6} />
                    <Text
                        style={[
                            styles.rowDetailText,
                            isDesktopConn && styles.rowDetailTextConnected,
                            (isDesktopConnecting || isDesktopNeedsPerm) && styles.rowDetailTextConnecting,
                            { color: statusTextColor },
                        ]}
                    >
                        {statusLabel}
                    </Text>
                    <Ionicons name="chevron-forward" size={14} color={theme.colors.groupped.chevron} />
                </View>
            </Pressable>
        );
    };

    const renderDesktopMenuRow = () => {
        const platformLabel = machinePlatformLabel(activeMachinePlatform);
        const isDesktopConn = desktopListState === 'connected';
        const isDesktopConnecting = desktopListState === 'connecting';
        const isDesktopNeedsPerm = desktopListState === 'needs-permission';
        const statusDotColor = isDesktopConn
            ? theme.colors.textLink
            : isDesktopConnecting || isDesktopNeedsPerm
                ? '#FF9500'
                : theme.colors.status.connected;
        const statusTextColor = isDesktopConn
            ? theme.colors.textLink
            : isDesktopConnecting || isDesktopNeedsPerm
                ? '#FF9500'
                : theme.colors.textSecondary;
        const statusLabel = isDesktopConn
            ? t('emulatorPanel.stateConnected')
            : isDesktopConnecting
                ? t('emulatorPanel.stateConnecting')
                : isDesktopNeedsPerm
                    ? t('computerPanel.doctorMissing')
                    : t('emulatorPanel.stateBooted');
        const desktopName = t('emulatorPanel.desktopDeviceName');
        const rowTooltip = `${desktopName} · ${platformLabel}`;
        return (
            <Pressable
                key={DESKTOP_DEVICE_ID}
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                onPress={handleSelectDesktop}
                style={({ hovered, pressed }: any) => [
                    styles.menuRow,
                    isDesktopSelected && { backgroundColor: theme.colors.floatingOverlay.selected },
                    !isDesktopSelected && (hovered || pressed) && {
                        backgroundColor: theme.colors.floatingOverlay.pressed,
                    },
                ]}
            >
                {renderDesktopIcon('sm')}
                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                        {desktopName}
                    </Text>
                    <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                        {platformLabel}
                    </Text>
                </View>
                <View style={styles.rowRight}>
                    {isDesktopSelected ? (
                        <Ionicons name="checkmark" size={15} color={theme.colors.textLink} />
                    ) : isDesktopConn ? (
                        <>
                            <StatusDot color={theme.colors.textLink} size={6} />
                            <Text
                                style={[
                                    styles.menuRowDetailText,
                                    styles.rowDetailTextConnected,
                                    { color: theme.colors.textLink },
                                ]}
                            >
                                {t('emulatorPanel.stateConnected')}
                            </Text>
                        </>
                    ) : isDesktopConnecting || isDesktopNeedsPerm ? (
                        <>
                            <StatusDot color={statusDotColor} size={6} />
                            <Text
                                style={[
                                    styles.menuRowDetailText,
                                    styles.rowDetailTextConnecting,
                                    { color: statusTextColor },
                                ]}
                            >
                                {statusLabel}
                            </Text>
                        </>
                    ) : (
                        <StatusDot color={theme.colors.success} size={6} />
                    )}
                </View>
            </Pressable>
        );
    };

    const renderSegmentedMachinePicker = (compact = false) =>
        activeMachine && machineOptions.length > 0 ? (
            <MachineSegmentedTabs
                options={machineOptions}
                selectedId={activeMachine.id}
                onSelect={handleSelectMachine}
                compact={compact}
                trackBg={segmentedTrackBg}
                activeBg={segmentedActiveBg}
                textColor={theme.colors.text}
                secondaryColor={theme.colors.textSecondary}
            />
        ) : null;

    const getDeviceDisplayState = (dev: EmulatorDevice): EmulatorDeviceDisplayState => {
        const key = activeMachine ? emulatorSessionKey(activeMachine.id, dev.id) : null;
        const sessionStatus = key ? sessionsByDevice[key]?.status : undefined;
        const isShuttingDown = key ? Boolean(shuttingDownByDevice[key]) : false;
        return resolveEmulatorDeviceDisplayState(dev, sessionStatus, isShuttingDown);
    };

    const renderCardDeviceRow = (dev: EmulatorDevice, index: number) => {
        const displayState = getDeviceDisplayState(dev);
        const isShuttingDownDevice = displayState === 'shutting-down';
        const isConnectedDevice = displayState === 'connected';
        const isConnectingDevice = displayState === 'connecting';
        const isBooted = dev.state === 'booted';
        const statusDotColor = isConnectedDevice
            ? theme.colors.textLink
            : isConnectingDevice
                ? '#FF9500'
                : isBooted
                    ? theme.colors.status.connected
                    : theme.colors.status.disconnected;
        const statusTextColor = isConnectedDevice
            ? theme.colors.textLink
            : isConnectingDevice
                ? '#FF9500'
                : theme.colors.textSecondary;
        const subtitle = formatEmulatorDeviceSubtitle(dev, deviceKindLabel(dev));
        const rowTooltip = subtitle ? `${dev.name} · ${subtitle}` : dev.name;
        return (
            <Pressable
                key={dev.id}
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                disabled={isShuttingDownDevice}
                onPress={() => {
                    if (!activeMachine || isShuttingDownDevice) return;
                    void attachEmulatorDevice(activeMachine.id, dev);
                    setOpenPopover('none');
                }}
                style={({ hovered, pressed }: any) => [
                    styles.cardRow,
                    !isShuttingDownDevice && (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                    isShuttingDownDevice && { opacity: 0.72 },
                ]}
            >
                {index > 0 ? (
                    <View
                        pointerEvents="none"
                        style={[styles.cardInsetDivider, { backgroundColor: theme.colors.divider }]}
                    />
                ) : null}

                {renderDeviceIcon(dev, 'md')}

                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.cardRowTitle, { color: theme.colors.text }]}>
                        {dev.name}
                    </Text>
                    <Text numberOfLines={1} style={[styles.cardRowSub, { color: theme.colors.textSecondary }]}>
                        {formatEmulatorDeviceSubtitle(dev, deviceKindLabel(dev))}
                    </Text>
                </View>

                <View style={styles.rowRight}>
                    {isShuttingDownDevice ? (
                        <>
                            <ActivityIndicator
                                size="small"
                                color={theme.colors.textSecondary}
                                style={styles.tinySpinner}
                            />
                            <Text
                                style={[
                                    styles.rowDetailText,
                                    styles.rowDetailTextConnecting,
                                    { color: theme.colors.textSecondary },
                                ]}
                            >
                                {t('emulatorPanel.stateShuttingDown')}
                            </Text>
                        </>
                    ) : (
                        <>
                            <StatusDot
                                color={statusDotColor}
                                size={6}
                                style={!isConnectedDevice && !isConnectingDevice && !isBooted ? { opacity: 0.45 } : undefined}
                            />
                            <Text
                                style={[
                                    styles.rowDetailText,
                                    isConnectedDevice && styles.rowDetailTextConnected,
                                    isConnectingDevice && styles.rowDetailTextConnecting,
                                    { color: statusTextColor },
                                ]}
                            >
                                {deviceDisplayStateLabel(displayState)}
                            </Text>
                            <Ionicons name="chevron-forward" size={14} color={theme.colors.groupped.chevron} />
                        </>
                    )}
                </View>
            </Pressable>
        );
    };

    const renderMenuDeviceRow = (dev: EmulatorDevice) => {
        const selected = dev.id === activeDevice?.id;
        const displayState = getDeviceDisplayState(dev);
        const isShuttingDownDevice = displayState === 'shutting-down';
        const isBooted = dev.state === 'booted';
        const subtitle = formatEmulatorDeviceSubtitle(dev, deviceKindLabel(dev));
        const rowTooltip = subtitle ? `${dev.name} · ${subtitle}` : dev.name;
        return (
            <Pressable
                key={dev.id}
                ref={setWebTooltip(rowTooltip)}
                accessibilityLabel={rowTooltip}
                disabled={isShuttingDownDevice}
                onPress={() => {
                    if (!activeMachine || isShuttingDownDevice) return;
                    void attachEmulatorDevice(activeMachine.id, dev);
                    setOpenPopover('none');
                }}
                style={({ hovered, pressed }: any) => [
                    styles.menuRow,
                    selected && { backgroundColor: theme.colors.floatingOverlay.selected },
                    !isShuttingDownDevice && (hovered || pressed) && !selected && {
                        backgroundColor: theme.colors.floatingOverlay.pressed,
                    },
                    isShuttingDownDevice && { opacity: 0.72 },
                ]}
            >
                {renderDeviceIcon(dev, 'sm')}
                <View style={styles.rowBody}>
                    <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                        {dev.name}
                    </Text>
                    <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                        {formatEmulatorDeviceSubtitle(dev, deviceKindLabel(dev))}
                    </Text>
                </View>
                <View style={styles.rowRight}>
                    {isShuttingDownDevice ? (
                        <>
                            <ActivityIndicator
                                size="small"
                                color={theme.colors.textSecondary}
                                style={styles.tinySpinner}
                            />
                            <Text
                                style={[
                                    styles.menuRowDetailText,
                                    styles.rowDetailTextConnecting,
                                    { color: theme.colors.textSecondary },
                                ]}
                            >
                                {t('emulatorPanel.stateShuttingDown')}
                            </Text>
                        </>
                    ) : selected ? (
                        <Ionicons name="checkmark" size={15} color={theme.colors.textLink} />
                    ) : displayState === 'connected' ? (
                        <>
                            <StatusDot color={theme.colors.textLink} size={6} />
                            <Text
                                style={[
                                    styles.menuRowDetailText,
                                    styles.rowDetailTextConnected,
                                    { color: theme.colors.textLink },
                                ]}
                            >
                                {t('emulatorPanel.stateConnected')}
                            </Text>
                        </>
                    ) : displayState === 'connecting' ? (
                        <>
                            <StatusDot color="#FF9500" size={6} />
                            <Text
                                style={[
                                    styles.menuRowDetailText,
                                    styles.rowDetailTextConnecting,
                                    { color: '#FF9500' },
                                ]}
                            >
                                {t('emulatorPanel.stateConnecting')}
                            </Text>
                        </>
                    ) : (
                        <StatusDot
                            color={isBooted ? theme.colors.status.connected : theme.colors.status.disconnected}
                            size={6}
                            style={!isBooted ? { opacity: 0.45 } : undefined}
                        />
                    )}
                </View>
            </Pressable>
        );
    };

    const renderDockIconButton = (
        icon: React.ComponentProps<typeof Ionicons>['name'],
        label: string,
        onPress: () => void,
        options?: { active?: boolean; danger?: boolean; disabled?: boolean; loading?: boolean; iconSize?: number },
    ) => {
        const baseSize = options?.iconSize ?? 16;
        const resolvedSize = compactDock ? Math.max(12, baseSize - 1) : baseSize;
        const isLoading = Boolean(options?.loading);
        const isDisabled = Boolean(options?.disabled || isLoading);
        return (
            <Pressable
                ref={setWebTooltip(label)}
                accessibilityLabel={label}
                accessibilityRole="button"
                onPress={onPress}
                disabled={isDisabled}
                style={({ hovered, pressed }: any) => [
                    styles.dockIconBtn,
                    compactDock && styles.dockIconBtnCompact,
                    options?.active && {
                        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.18)' : 'rgba(0, 122, 255, 0.12)',
                    },
                    !isDisabled && (hovered || pressed) && !options?.active && {
                        backgroundColor: options?.danger
                            ? (theme.dark ? 'rgba(255, 69, 58, 0.18)' : 'rgba(255, 59, 48, 0.10)')
                            : theme.colors.sessionList.rowHover,
                    },
                    !isDisabled && pressed && { transform: [{ scale: 0.92 }] },
                    options?.disabled && !isLoading && { opacity: 0.45 },
                ]}
            >
                {({ hovered }: any) =>
                    isLoading ? (
                        <ActivityIndicator
                            size="small"
                            color={theme.colors.text}
                            style={styles.tinySpinner}
                        />
                    ) : (
                        <Ionicons
                            name={icon}
                            size={resolvedSize}
                            color={
                                options?.active
                                    ? theme.colors.textLink
                                    : options?.danger && hovered
                                        ? theme.colors.textDestructive
                                        : theme.colors.text
                            }
                        />
                    )
                }
            </Pressable>
        );
    };

    return (
        <EmulatorFullscreenPortal fullscreen={isFallbackFullscreen} width={width}>
            <View
                ref={panelRef}
                onLayout={(e) => setPanelLayoutWidth(e.nativeEvent.layout.width)}
                style={[
                    styles.panel,
                    isFullscreen
                        ? { borderLeftWidth: 0 }
                        : { borderLeftColor: theme.colors.divider },
                    { backgroundColor: theme.colors.groupped.background },
                ]}
            >
            {/* Left Edge Resize Handle (hidden while fullscreen) */}
            {!isFullscreen ? (
                <View
                    {...resizeResponder.panHandlers}
                    {...(Platform.OS === 'web'
                        ? ({
                            onMouseEnter: () => setHoverResize(true),
                            onMouseLeave: () => setHoverResize(false),
                        } as any)
                        : {})}
                    style={[
                        styles.resizeHandle,
                        Platform.OS === 'web' ? ({ cursor: 'col-resize' } as any) : null,
                    ]}
                >
                    {(hoverResize || dragWidth !== null) ? (
                        <View
                            style={[
                                styles.resizeLine,
                                {
                                    backgroundColor: theme.colors.textLink,
                                    opacity: dragWidth !== null ? 0.8 : 0.4,
                                },
                            ]}
                        />
                    ) : null}
                </View>
            ) : null}

            {/* Plan A Header — Clean Single-Line Apple Native Bar */}
            <View
                {...desktopHeaderDragProps}
                style={[
                    styles.header,
                    {
                        height: effectiveHeaderHeight,
                        backgroundColor: theme.colors.header.background,
                        borderBottomColor: theme.colors.divider,
                    },
                    reserveMacOSTrafficLights && { paddingLeft: MACOS_TRAFFIC_LIGHT_GUTTER },
                    isMacOSFallbackFullscreen && ({ userSelect: 'none' } as any),
                ]}
            >
                {isDesktopSelected && activeMachine ? (
                    <Pressable
                        ref={setWebTooltip(`${t('emulatorPanel.desktopDeviceName')} · ${machineDisplayName(activeMachine)}`)}
                        accessibilityLabel={`${t('emulatorPanel.desktopDeviceName')} · ${machineDisplayName(activeMachine)}`}
                        accessibilityRole="button"
                        onPress={() => togglePopover('device')}
                        style={({ hovered, pressed }: any) => [
                            styles.headerTitleBtn,
                            (hovered || pressed || openPopover === 'device') && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                        ]}
                    >
                        <StatusDot
                            color={desktopStatus.connected ? desktopStatus.healthColor : theme.colors.status.disconnected}
                            size={6}
                            style={styles.headerNoShrink}
                        />
                        <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.header.tint }]}>
                            {t('emulatorPanel.desktopDeviceName')}
                            <Text style={[styles.headerMachineInline, { color: theme.colors.textSecondary }]}>
                                {` · ${machineDisplayName(activeMachine)}`}
                            </Text>
                        </Text>
                        <Ionicons name="chevron-down" size={13} color={theme.colors.textSecondary} style={styles.headerNoShrink} />
                    </Pressable>
                ) : activeMachine && activeDevice && activeSession ? (
                    <Pressable
                        ref={setWebTooltip(`${activeDevice.name} · ${machineDisplayName(activeMachine)}`)}
                        accessibilityLabel={`${activeDevice.name} · ${machineDisplayName(activeMachine)}`}
                        accessibilityRole="button"
                        onPress={() => togglePopover('device')}
                        style={({ hovered, pressed }: any) => [
                            styles.headerTitleBtn,
                            (hovered || pressed || openPopover === 'device') && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                        ]}
                    >
                        <StatusDot
                            color={isConnected ? healthColor : theme.colors.status.disconnected}
                            size={6}
                            style={styles.headerNoShrink}
                        />
                        <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.header.tint }]}>
                            {activeDevice.name}
                            <Text style={[styles.headerMachineInline, { color: theme.colors.textSecondary }]}>
                                {` · ${machineDisplayName(activeMachine)}`}
                            </Text>
                        </Text>
                        <Ionicons name="chevron-down" size={13} color={theme.colors.textSecondary} style={styles.headerNoShrink} />
                    </Pressable>
                ) : (
                    <View style={styles.headerStaticTitle}>
                        <RemoteDevicesIcon size={17} color={theme.colors.header.tint} strokeWidth={1.6} />
                        <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.header.tint }]}>
                            {t('emulatorPanel.togglePanel')}
                        </Text>
                    </View>
                )}

                <View style={styles.headerRightGroup}>
                    {isDesktopSelected && activeMachine ? (
                        <Pressable
                            ref={setWebTooltip(t('computerPanel.refresh'))}
                            accessibilityLabel={t('computerPanel.refresh')}
                            accessibilityRole="button"
                            onPress={() => setDesktopRefreshSignal((v) => v + 1)}
                            style={({ hovered, pressed }: any) => [
                                styles.headerIconBtn,
                                (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                            ]}
                        >
                            <RefreshDevicesIcon size={16} color={theme.colors.textSecondary} />
                        </Pressable>
                    ) : isConnected && activeMachine && activeDevice ? (
                        <>
                            <Pressable
                                ref={setWebTooltip(t('emulatorPanel.rotate'))}
                                accessibilityLabel={t('emulatorPanel.rotate')}
                                accessibilityRole="button"
                                onPress={() => void rotateEmulatorDevice(activeMachine.id, activeDevice.id)}
                                disabled={isRotating}
                                style={({ hovered, pressed }: any) => [
                                    styles.headerIconBtn,
                                    !isRotating && (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                                    isRotating && { opacity: 0.65 },
                                ]}
                            >
                                {isRotating ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={theme.colors.textSecondary}
                                        style={styles.tinySpinner}
                                    />
                                ) : (
                                    <RotateOrientationIcon
                                        size={17}
                                        color={theme.colors.textSecondary}
                                        landscape={activeSession?.orientation === 'landscape'}
                                    />
                                )}
                            </Pressable>
                            <Pressable
                                ref={setWebTooltip(
                                    logs.length > 0
                                        ? `${t('emulatorPanel.activityLog')} (${logs.length})`
                                        : t('emulatorPanel.activityLog'),
                                )}
                                accessibilityLabel={t('emulatorPanel.activityLog')}
                                accessibilityRole="button"
                                onPress={() => setLogsOpen((v) => !v)}
                                style={({ hovered, pressed }: any) => [
                                    styles.headerIconBtn,
                                    logsOpen && {
                                        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.16)' : 'rgba(0, 122, 255, 0.10)',
                                    },
                                    (hovered || pressed) && !logsOpen && { backgroundColor: theme.colors.sessionList.rowHover },
                                ]}
                            >
                                <ActivityLogIcon
                                    size={17}
                                    color={logsOpen ? theme.colors.textLink : theme.colors.textSecondary}
                                />
                            </Pressable>
                        </>
                    ) : activeMachine && isMachineOnline ? (
                        <Pressable
                            ref={setWebTooltip(t('emulatorPanel.refreshDevices'))}
                            accessibilityLabel={t('emulatorPanel.refreshDevices')}
                            accessibilityRole="button"
                            onPress={handleRefreshDevices}
                            disabled={isLoadingDevices}
                            style={({ hovered, pressed }: any) => [
                                styles.headerIconBtn,
                                (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                                isLoadingDevices && { opacity: 0.45 },
                            ]}
                        >
                            <RefreshDevicesIcon size={16} color={theme.colors.textSecondary} />
                        </Pressable>
                    ) : null}

                    {canFullscreen ? (
                        <Pressable
                            ref={setWebTooltip(
                                isFullscreen
                                    ? t('emulatorPanel.exitFullscreen')
                                    : t('emulatorPanel.fullscreen'),
                            )}
                            accessibilityLabel={
                                isFullscreen
                                    ? t('emulatorPanel.exitFullscreen')
                                    : t('emulatorPanel.fullscreen')
                            }
                            accessibilityRole="button"
                            onPress={handleToggleFullscreen}
                            style={({ hovered, pressed }: any) => [
                                styles.headerIconBtn,
                                isFullscreen && {
                                    backgroundColor: theme.dark
                                        ? 'rgba(10, 132, 255, 0.16)'
                                        : 'rgba(0, 122, 255, 0.10)',
                                },
                                (hovered || pressed) && !isFullscreen && {
                                    backgroundColor: theme.colors.sessionList.rowHover,
                                },
                            ]}
                        >
                            <FullscreenPanelIcon
                                active={isFullscreen}
                                size={16}
                                color={isFullscreen ? theme.colors.textLink : theme.colors.textSecondary}
                            />
                        </Pressable>
                    ) : null}

                    <Pressable
                        ref={setWebTooltip(t('terminalSession.closePanel'))}
                        accessibilityLabel={t('terminalSession.closePanel')}
                        accessibilityRole="button"
                        onPress={() => {
                            exitFullscreenIfActive();
                            setEmulatorPanelOpen(false);
                        }}
                        style={({ hovered, pressed }: any) => [
                            styles.headerIconBtn,
                            (hovered || pressed) && { backgroundColor: theme.colors.sessionList.rowHover },
                        ]}
                    >
                        <ClosePanelIcon size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            </View>

            {/* Click-outside Backdrop for Popovers */}
            {openPopover !== 'none' ? (
                <Pressable
                    onPress={() => setOpenPopover('none')}
                    style={styles.popoverBackdrop}
                />
            ) : null}

            {/* Device Switcher Popover (full panel column width, anchored under header) */}
            {openPopover === 'device' && activeMachine ? (
                <View
                    style={[
                        styles.popover,
                        styles.popoverFullWidth,
                        {
                            top: effectiveHeaderHeight + 8,
                            backgroundColor: theme.colors.surface,
                            borderColor: theme.colors.divider,
                        },
                    ]}
                >
                    <View style={{ gap: 10 }}>
                        {renderSegmentedMachinePicker(true)}

                        <ScrollView style={{ maxHeight: 320 }} showsVerticalScrollIndicator={false}>
                            {!isMachineOnline ? (
                                <View style={styles.popoverEmptyBox}>
                                    <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                        {t('emulatorPanel.machineOfflineTitle')}
                                    </Text>
                                </View>
                            ) : (
                                <View style={{ gap: 8 }}>
                                    {(() => {
                                        const hasBootedGroup = statusGroups.some((g) => g.key === 'booted');
                                        const builtInCount = (computerAvailable ? 1 : 0) + 1;
                                        if (isLoadingDevices && devices.length === 0) {
                                            return (
                                                <>
                                                    <View style={{ gap: 2 }}>
                                                        <Text style={[styles.popoverSectionTitle, { color: theme.colors.textSecondary }]}>
                                                            {`${t('emulatorPanel.stateBooted')} · ${builtInCount}`}
                                                        </Text>
                                                        {computerAvailable ? renderDesktopMenuRow() : null}
                                                        {renderTerminalMenuRow()}
                                                    </View>
                                                    <View style={styles.popoverEmptyBox}>
                                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                                    </View>
                                                </>
                                            );
                                        }
                                        return (
                                            <>
                                                {!hasBootedGroup ? (
                                                    <View style={{ gap: 2 }}>
                                                        <Text style={[styles.popoverSectionTitle, { color: theme.colors.textSecondary }]}>
                                                            {`${t('emulatorPanel.stateBooted')} · ${builtInCount}`}
                                                        </Text>
                                                        {computerAvailable ? renderDesktopMenuRow() : null}
                                                        {renderTerminalMenuRow()}
                                                    </View>
                                                ) : null}
                                                {statusGroups.map((group) => {
                                                    const includeBuiltIns = group.key === 'booted';
                                                    const title = includeBuiltIns
                                                        ? `${t('emulatorPanel.stateBooted')} · ${group.items.length + builtInCount}`
                                                        : group.title;
                                                    return (
                                                        <View key={group.key} style={{ gap: 2 }}>
                                                            <Text style={[styles.popoverSectionTitle, { color: theme.colors.textSecondary }]}>
                                                                {title}
                                                            </Text>
                                                            {includeBuiltIns && computerAvailable ? renderDesktopMenuRow() : null}
                                                            {includeBuiltIns ? renderTerminalMenuRow() : null}
                                                            {group.items.map((dev) => renderMenuDeviceRow(dev))}
                                                        </View>
                                                    );
                                                })}
                                            </>
                                        );
                                    })()}
                                </View>
                            )}
                        </ScrollView>

                        {isDesktopSelected ? (
                            <View
                                style={[
                                    styles.popoverFooter,
                                    { borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <Pressable
                                    ref={setWebTooltip(t('emulatorPanel.refreshDevices'))}
                                    accessibilityLabel={t('emulatorPanel.refreshDevices')}
                                    onPress={() => {
                                        handleRefreshDevices();
                                        setDesktopRefreshSignal((v) => v + 1);
                                    }}
                                    style={({ hovered }: any) => [
                                        styles.popoverFooterBtn,
                                        { marginRight: 'auto' },
                                        hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                                    ]}
                                >
                                    <Text style={[styles.popoverFooterText, { color: theme.colors.textSecondary }]}>
                                        {t('emulatorPanel.refreshDevices')}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    ref={setWebTooltip(t('emulatorPanel.detach'))}
                                    accessibilityLabel={t('emulatorPanel.detach')}
                                    onPress={() => {
                                        removeComputerSession(activeMachine.id);
                                        setMachineActiveDevice(activeMachine.id, null);
                                        setOpenPopover('none');
                                    }}
                                    style={({ hovered }: any) => [
                                        styles.popoverFooterBtn,
                                        hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                                    ]}
                                >
                                    <Text style={[styles.popoverFooterText, { color: theme.colors.textSecondary }]}>
                                        {t('emulatorPanel.detach')}
                                    </Text>
                                </Pressable>
                            </View>
                        ) : activeDevice ? (
                            <View
                                style={[
                                    styles.popoverFooter,
                                    { borderTopColor: theme.colors.divider },
                                ]}
                            >
                                <Pressable
                                    ref={setWebTooltip(t('emulatorPanel.refreshDevices'))}
                                    accessibilityLabel={t('emulatorPanel.refreshDevices')}
                                    onPress={handleRefreshDevices}
                                    style={({ hovered }: any) => [
                                        styles.popoverFooterBtn,
                                        { marginRight: 'auto' },
                                        hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                                    ]}
                                >
                                    <Text style={[styles.popoverFooterText, { color: theme.colors.textSecondary }]}>
                                        {t('emulatorPanel.refreshDevices')}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    ref={setWebTooltip(t('emulatorPanel.detach'))}
                                    accessibilityLabel={t('emulatorPanel.detach')}
                                    onPress={() => {
                                        void detachEmulatorDevice(activeMachine.id, activeDevice.id);
                                        setOpenPopover('none');
                                    }}
                                    style={({ hovered }: any) => [
                                        styles.popoverFooterBtn,
                                        hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                                    ]}
                                >
                                    <Text style={[styles.popoverFooterText, { color: theme.colors.textSecondary }]}>
                                        {t('emulatorPanel.detach')}
                                    </Text>
                                </Pressable>
                                {canShutdownEmulatorDevice(activeDevice) ? (
                                    <Pressable
                                        ref={setWebTooltip(t('emulatorPanel.shutdown'))}
                                        accessibilityLabel={t('emulatorPanel.shutdown')}
                                        onPress={() => {
                                            void shutdownEmulatorDevice(activeMachine.id, activeDevice.id);
                                            setOpenPopover('none');
                                        }}
                                        style={({ hovered }: any) => [
                                            styles.popoverFooterBtn,
                                            hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                                        ]}
                                    >
                                        <Text style={[styles.popoverFooterText, { color: theme.colors.textDestructive }]}>
                                            {t('emulatorPanel.shutdown')}
                                        </Text>
                                    </Pressable>
                                ) : null}
                            </View>
                        ) : null}
                    </View>
                </View>
            ) : null}

            {/* Quality Selector Popover (centered above floating capsule dock, matching dock width) */}
            {openPopover === 'quality' && activeMachine ? (
                <View
                    style={[
                        styles.popover,
                        styles.popoverQuality,
                        {
                            width: Math.min(width - 20, Math.max(308, dockWidth || 308)),
                            backgroundColor: theme.colors.surface,
                            borderColor: theme.colors.divider,
                        },
                    ]}
                >
                    <View style={{ gap: 2 }}>
                        <View style={styles.qualityPopoverHeader}>
                            <Text
                                numberOfLines={1}
                                style={[
                                    styles.popoverSectionTitle,
                                    styles.qualityHeaderTitle,
                                    { color: theme.colors.textSecondary },
                                ]}
                            >
                                {t('emulatorPanel.qualityHeader')}
                            </Text>
                            {streamStats || streamRoute === 'direct' ? (
                                <View style={styles.qualityHeaderMeta}>
                                    {streamStats ? (
                                        <View style={styles.qualityTelemetryRow}>
                                            {formatTelemetryParts(streamStats).map((part, idx) => (
                                                <React.Fragment key={part + idx}>
                                                    {idx > 0 ? (
                                                        <Text style={[styles.qualityTelemetrySep, { color: healthColor }]}>
                                                            ·
                                                        </Text>
                                                    ) : null}
                                                    <Text numberOfLines={1} style={[styles.qualityTelemetry, { color: healthColor }]}>
                                                        {part}
                                                    </Text>
                                                </React.Fragment>
                                            ))}
                                        </View>
                                    ) : null}
                                    {streamRoute === 'direct' ? (() => {
                                        const routeTitle = routeDirectTooltipLabel(streamRouteDetail);
                                        return (
                                            <View
                                                accessibilityLabel={routeTitle}
                                                ref={setWebTooltip(routeTitle)}
                                                style={[
                                                    styles.routeBadge,
                                                    {
                                                        backgroundColor: theme.dark
                                                            ? 'rgba(52, 199, 89, 0.16)'
                                                            : 'rgba(52, 199, 89, 0.12)',
                                                    },
                                                ]}
                                            >
                                                <View
                                                    style={[
                                                        styles.routeBadgeDot,
                                                        { backgroundColor: theme.colors.success },
                                                    ]}
                                                />
                                                <Text
                                                    numberOfLines={1}
                                                    style={[
                                                        styles.routeBadgeText,
                                                        { color: theme.colors.success },
                                                    ]}
                                                >
                                                    {t('emulatorPanel.routeDirectShort')}
                                                </Text>
                                            </View>
                                        );
                                    })() : null}
                                </View>
                            ) : null}
                        </View>
                        {EMULATOR_QUALITY_ORDER.map((preset) => {
                            const spec = EMULATOR_QUALITY_SPECS[preset];
                            const selected = effectiveQuality === preset;
                            const disabled = iosQualityLockedByMissingFfmpeg && preset !== 'native';
                            const specLine = preset === 'native'
                                ? t('emulatorPanel.qualityNativeSpec')
                                : (activeDevice?.platform === 'ios' ? spec.iosLabel : spec.androidLabel);
                            const subtitleText = preset === 'native' && iosQualityLockedByMissingFfmpeg
                                ? t('emulatorPanel.iosNativeStreamHint')
                                : `${specLine} · ${qualitySubtitle(preset)}`;
                            return (
                                <Pressable
                                    key={preset}
                                    ref={setWebTooltip(`${qualityTitle(preset)} · ${subtitleText}`)}
                                    accessibilityLabel={`${qualityTitle(preset)} · ${subtitleText}`}
                                    disabled={disabled}
                                    accessibilityState={{ selected, disabled }}
                                    onPress={() => {
                                        if (disabled) return;
                                        if (iosQualityLockedByMissingFfmpeg || selected) {
                                            setOpenPopover('none');
                                            return;
                                        }
                                        void setEmulatorQuality(activeMachine.id, preset, activeDevice?.id);
                                        setOpenPopover('none');
                                    }}
                                    style={({ hovered, pressed }: any) => [
                                        styles.menuRow,
                                        selected && { backgroundColor: theme.colors.floatingOverlay.selected },
                                        (hovered || pressed) && !selected && !disabled && {
                                            backgroundColor: theme.colors.floatingOverlay.pressed,
                                        },
                                        disabled && styles.menuRowDisabled,
                                        disabled && Platform.OS === 'web' ? ({ cursor: 'not-allowed' } as any) : null,
                                    ]}
                                >
                                    <View style={styles.rowBody}>
                                        <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                                            {qualityTitle(preset)}
                                        </Text>
                                        <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                            {subtitleText}
                                        </Text>
                                    </View>
                                    {selected ? <Ionicons name="checkmark" size={15} color={theme.colors.textLink} /> : null}
                                </Pressable>
                            );
                        })}
                        {iosQualityLockedByMissingFfmpeg ? (
                            <View
                                style={[
                                    styles.qualityNoticeCard,
                                    {
                                        backgroundColor: theme.colors.groupped.background,
                                        borderColor: theme.colors.divider,
                                    },
                                ]}
                            >
                                <Ionicons
                                    name="information-circle-outline"
                                    size={15}
                                    color={theme.dark ? '#FF9F0A' : '#CC7A00'}
                                    style={styles.qualityNoticeIcon}
                                />
                                <Text
                                    style={[
                                        styles.qualityNoticeText,
                                        { color: theme.colors.textSecondary },
                                    ]}
                                >
                                    {t('emulatorPanel.iosFfmpegMissingNotice')}
                                </Text>
                            </View>
                        ) : null}
                    </View>
                </View>
            ) : null}

            {/* Main Content Area */}
            <View
                style={styles.stage}
                onLayout={(e) => {
                    const { width: w, height: h } = e.nativeEvent.layout;
                    if (w > 0 && h > 0) {
                        setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
                    }
                }}
            >
                {!activeMachine ? (
                    /* No connected machines in account */
                    <View style={styles.loadingStage}>
                        <View
                            style={[
                                styles.emptyIconBadge,
                                { backgroundColor: theme.colors.surface },
                            ]}
                        >
                            <EmulatorPhoneIcon size={24} color={theme.colors.textSecondary} strokeWidth={1.5} />
                        </View>
                        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                            {t('emulatorPanel.noMachinesTitle')}
                        </Text>
                        <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                            {t('emulatorPanel.noMachinesHint')}
                        </Text>
                    </View>
                ) : isDesktopSelected && activeMachine ? (
                    <ComputerDeviceView
                        machine={activeMachine}
                        panelWidth={effectivePanelWidth}
                        refreshSignal={desktopRefreshSignal}
                        onStatusChange={setDesktopStatus}
                        onDisconnect={() => {
                            exitFullscreenIfActive();
                            setMachineActiveDevice(activeMachine.id, null);
                        }}
                    />
                ) : !activeDevice || !activeSession ? (
                    /* Plan A: iOS Segmented Machine Switcher + Status-Grouped Rounded Inset Cards */
                    <ScrollView contentContainerStyle={styles.listStageContent} showsVerticalScrollIndicator={false}>
                        {renderSegmentedMachinePicker(false)}

                        {!isMachineOnline ? (
                            <View
                                style={[
                                    styles.emptyCard,
                                    {
                                        backgroundColor: theme.colors.surface,
                                        shadowColor: theme.colors.shadow.color,
                                    },
                                ]}
                            >
                                <Ionicons name="cloud-offline-outline" size={22} color={theme.colors.textSecondary} />
                                <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                                    {t('emulatorPanel.machineOfflineTitle')}
                                </Text>
                                <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                                    {t('emulatorPanel.machineOfflineHint')}
                                </Text>
                            </View>
                        ) : (
                            <>
                                {!statusGroups.some((g) => g.key === 'booted') ? (
                                    <View style={styles.cardSection}>
                                        <Text style={[styles.cardSectionTitle, { color: theme.colors.textSecondary }]}>
                                            {`${t('emulatorPanel.stateBooted')} · ${(computerAvailable ? 1 : 0) + 1}`}
                                        </Text>
                                        <View
                                            style={[
                                                styles.cardContainer,
                                                {
                                                    backgroundColor: theme.colors.surface,
                                                    shadowColor: theme.colors.shadow.color,
                                                },
                                            ]}
                                        >
                                            {computerAvailable ? renderDesktopCardRow() : null}
                                            {renderTerminalCardRow(computerAvailable ? 1 : 0)}
                                        </View>
                                    </View>
                                ) : null}

                                {isLoadingDevices && devices.length === 0 && !availability ? (
                                    <View
                                        style={[
                                            styles.emptyCard,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                shadowColor: theme.colors.shadow.color,
                                            },
                                        ]}
                                    >
                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                        <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                                            {t('emulatorPanel.loadingDevices')}
                                        </Text>
                                    </View>
                                ) : devicesError && devices.length === 0 ? (
                                    <View
                                        style={[
                                            styles.emptyCard,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                shadowColor: theme.colors.shadow.color,
                                            },
                                        ]}
                                    >
                                        <Ionicons name="alert-circle-outline" size={22} color="#FF9500" />
                                        <Text style={[styles.loadingSub, { color: theme.colors.text }]}>
                                            {devicesError}
                                        </Text>
                                        <Pressable
                                            ref={setWebTooltip(t('emulatorPanel.retry'))}
                                            accessibilityLabel={t('emulatorPanel.retry')}
                                            onPress={handleRefreshDevices}
                                            style={[
                                                styles.primarySmallBtn,
                                                { backgroundColor: theme.colors.button.primary.background, marginTop: 4 },
                                            ]}
                                        >
                                            <Text style={[styles.actionBtnText, { color: theme.colors.button.primary.tint }]}>
                                                {t('emulatorPanel.retry')}
                                            </Text>
                                        </Pressable>
                                    </View>
                                ) : statusGroups.length === 0 ? (
                                    <View
                                        style={[
                                            styles.emptyCard,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                shadowColor: theme.colors.shadow.color,
                                            },
                                        ]}
                                    >
                                        <EmulatorPhoneIcon size={22} color={theme.colors.textSecondary} strokeWidth={1.5} />
                                        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                                            {t('emulatorPanel.noDevicesTitle')}
                                        </Text>
                                        <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                                            {activeMachinePlatform === 'darwin'
                                                ? t('emulatorPanel.noDevicesHint')
                                                : t('emulatorPanel.noDevicesHintNonMac')}
                                        </Text>
                                        {renderAvailabilityHints(availability, activeMachinePlatform, devices, {
                                            text: theme.colors.text,
                                            secondary: theme.colors.textSecondary,
                                            divider: theme.colors.divider,
                                            success: theme.colors.status.connected,
                                            disconnected: theme.colors.status.disconnected,
                                        })}
                                        <Pressable
                                            ref={setWebTooltip(t('emulatorPanel.refreshDevices'))}
                                            accessibilityLabel={t('emulatorPanel.refreshDevices')}
                                            onPress={handleRefreshDevices}
                                            disabled={isLoadingDevices}
                                            style={({ hovered }: any) => [
                                                styles.secondarySmallBtn,
                                                {
                                                    borderColor: theme.colors.divider,
                                                    opacity: isLoadingDevices ? 0.65 : 1,
                                                    flexDirection: 'row',
                                                    alignItems: 'center',
                                                    gap: 5,
                                                    backgroundColor:
                                                        !isLoadingDevices && hovered
                                                            ? theme.colors.sessionList.rowHover
                                                            : 'transparent',
                                                },
                                            ]}
                                        >
                                            <View
                                                style={{
                                                    width: 13,
                                                    height: 13,
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                }}
                                            >
                                                {isLoadingDevices ? (
                                                    <ActivityIndicator
                                                        size={12}
                                                        color={theme.colors.textSecondary}
                                                    />
                                                ) : (
                                                    <Ionicons
                                                        name="refresh-outline"
                                                        size={13}
                                                        color={theme.colors.textSecondary}
                                                        style={{ lineHeight: 13 }}
                                                    />
                                                )}
                                            </View>
                                            <Text style={[styles.actionBtnText, { color: theme.colors.text, lineHeight: 16 }]}>
                                                {t('emulatorPanel.refreshDevices')}
                                            </Text>
                                        </Pressable>
                                    </View>
                                ) : (
                                    statusGroups.map((group) => {
                                        const includeBuiltIns = group.key === 'booted';
                                        const builtInCount = (computerAvailable ? 1 : 0) + 1;
                                        const sectionTitle = includeBuiltIns
                                            ? `${t('emulatorPanel.stateBooted')} · ${group.items.length + builtInCount}`
                                            : group.title;
                                        return (
                                            <View key={group.key} style={styles.cardSection}>
                                                <Text style={[styles.cardSectionTitle, { color: theme.colors.textSecondary }]}>
                                                    {sectionTitle}
                                                </Text>
                                                <View
                                                    style={[
                                                        styles.cardContainer,
                                                        {
                                                            backgroundColor: theme.colors.surface,
                                                            shadowColor: theme.colors.shadow.color,
                                                        },
                                                    ]}
                                                >
                                                    {includeBuiltIns && computerAvailable ? renderDesktopCardRow() : null}
                                                    {includeBuiltIns ? renderTerminalCardRow(computerAvailable ? 1 : 0) : null}
                                                    {group.items.map((dev, idx) =>
                                                        renderCardDeviceRow(dev, includeBuiltIns ? idx + builtInCount : idx),
                                                    )}
                                                </View>
                                            </View>
                                        );
                                    })
                                )}
                            </>
                        )}

                        <Text style={[styles.cardFooterNote, { color: theme.colors.textSecondary }]}>
                            {t('emulatorPanel.emptySubtitle')}
                        </Text>
                    </ScrollView>
                ) : activeSession.status === 'booting' || activeSession.status === 'attaching' ? (
                    <View style={styles.loadingStage}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                            {activeDevice.name}
                        </Text>
                        <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                            {activeSession.statusDetail}
                        </Text>
                    </View>
                ) : activeSession.status === 'error' ? (
                    (() => {
                        const setupHint = resolveIosPhysicalSetupHint(activeDevice, activeSession.errorMessage);
                        return (
                            <View style={styles.loadingStage}>
                                <Ionicons name="alert-circle-outline" size={24} color={theme.colors.textDestructive} />
                                <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                                    {activeDevice.name}
                                </Text>
                                <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                                    {activeSession.errorMessage || t('emulatorPanel.notConnected')}
                                </Text>
                                {setupHint ? (
                                    <View
                                        style={[
                                            styles.setupHintCard,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                                shadowColor: theme.colors.shadow.color,
                                            },
                                        ]}
                                    >
                                        <View style={styles.setupHintHeader}>
                                            <Ionicons
                                                name="information-circle-outline"
                                                size={15}
                                                color={theme.dark ? '#FF9F0A' : '#CC7A00'}
                                            />
                                            <Text style={[styles.setupHintTitle, { color: theme.colors.text }]}>
                                                {t('emulatorPanel.iosPhysicalSetupTitle')}
                                            </Text>
                                        </View>
                                        <Text style={[styles.setupHintBody, { color: theme.colors.textSecondary }]}>
                                            {iosPhysicalSetupHintMessage(setupHint)}
                                        </Text>
                                        {setupHint.command ? (
                                            <View
                                                style={[
                                                    styles.setupHintCommandBox,
                                                    {
                                                        backgroundColor: theme.colors.groupped.background,
                                                        borderColor: theme.colors.divider,
                                                    },
                                                ]}
                                            >
                                                <Text
                                                    selectable
                                                    style={[styles.setupHintCommand, { color: theme.colors.text }]}
                                                >
                                                    {setupHint.command}
                                                </Text>
                                            </View>
                                        ) : null}
                                    </View>
                                ) : null}
                                <View style={styles.errorActionsRow}>
                                    <Pressable
                                        ref={setWebTooltip(t('emulatorPanel.retry'))}
                                        accessibilityLabel={t('emulatorPanel.retry')}
                                        onPress={() => void attachEmulatorDevice(activeMachine.id, activeDevice)}
                                        style={[
                                            styles.primarySmallBtn,
                                            { backgroundColor: theme.colors.button.primary.background },
                                        ]}
                                    >
                                        <Text style={[styles.actionBtnText, { color: theme.colors.button.primary.tint }]}>
                                            {t('emulatorPanel.retry')}
                                        </Text>
                                    </Pressable>
                                    <Pressable
                                        ref={setWebTooltip(t('emulatorPanel.backToDevices'))}
                                        accessibilityLabel={t('emulatorPanel.backToDevices')}
                                        onPress={() => clearEmulatorSessionError(activeMachine.id, activeDevice.id)}
                                        style={[
                                            styles.secondarySmallBtn,
                                            { borderColor: theme.colors.divider },
                                        ]}
                                    >
                                        <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>
                                            {t('emulatorPanel.backToDevices')}
                                        </Text>
                                    </Pressable>
                                </View>
                            </View>
                        );
                    })()
                ) : (
                    <View style={styles.canvasStage}>
                        <LiveEmulatorCanvas
                            key={`${activeMachine.id}:${activeDevice.id}`}
                            machineId={activeMachine.id}
                            device={activeDevice}
                            orientation={activeSession.orientation}
                            quality={effectiveQuality}
                            iosFfmpegAvailable={availability?.ios?.tools?.ffmpeg}
                            switchingQuality={activeSession.status === 'switching-quality'}
                            switchingLabel={activeSession.statusDetail}
                            qualitySwitchSeq={activeSession.qualitySwitchSeq}
                            qualitySwitchRpcCompleted={activeSession.qualitySwitchRpcCompleted}
                            shutterFlashKey={shutterFlashKey}
                            maxWidth={stageSize.width - 28}
                            maxHeight={stageSize.height - 20}
                            onStreamStats={setStreamStats}
                            onStreamRouteChange={handleStreamRouteChange}
                            onStreamDimensions={handleStreamDimensions}
                            onQualitySwitchRendered={handleQualitySwitchRendered}
                            onUserAction={handleCanvasUserAction}
                        />

                        {/* Top Floating Notice (rotate feedback anchored near top header rotate button) */}
                        {actionNotice &&
                        (actionNotice.kind === 'rotate-unsupported' ||
                            actionNotice.kind === 'rotate-no-effect') ? (
                            <View pointerEvents="box-none" style={styles.floatingTopBannerStack}>
                                <View
                                    style={[
                                        styles.floatingBanner,
                                        {
                                            backgroundColor: theme.colors.surface,
                                            borderColor: theme.colors.divider,
                                        },
                                    ]}
                                >
                                    <Ionicons
                                        name={
                                            actionNotice.tone === 'error'
                                                ? 'alert-circle'
                                                : actionNotice.tone === 'warn'
                                                    ? 'warning-outline'
                                                    : 'information-circle-outline'
                                        }
                                        size={16}
                                        color={
                                            actionNotice.tone === 'error'
                                                ? theme.colors.textDestructive
                                                : actionNotice.tone === 'warn'
                                                    ? (theme.dark ? '#FF9F0A' : '#CC7A00')
                                                    : theme.colors.textLink
                                        }
                                        style={styles.headerNoShrink}
                                    />
                                    <Text
                                        numberOfLines={2}
                                        style={[styles.noticeBannerText, { color: theme.colors.text }]}
                                    >
                                        {actionNoticeMessage(actionNotice)}
                                    </Text>
                                    <Pressable
                                        ref={setWebTooltip(t('sessionScope.close'))}
                                        accessibilityLabel={t('sessionScope.close')}
                                        onPress={dismissEmulatorNotice}
                                        hitSlop={6}
                                    >
                                        <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                    </Pressable>
                                </View>
                            </View>
                        ) : null}

                        {/* Floating Bottom Banners (bottom-action notices, quick text bar, screenshot progress/preview) */}
                        {((actionNotice &&
                            actionNotice.kind !== 'rotate-unsupported' &&
                            actionNotice.kind !== 'rotate-no-effect') ||
                            textBarOpen ||
                            capturingScreenshot ||
                            latestScreenshot) ? (
                            <View pointerEvents="box-none" style={styles.floatingBannerStack}>
                                {actionNotice &&
                                actionNotice.kind !== 'rotate-unsupported' &&
                                actionNotice.kind !== 'rotate-no-effect' ? (
                                    <View
                                        style={[
                                            styles.floatingBanner,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                            },
                                        ]}
                                    >
                                        <Ionicons
                                            name={
                                                actionNotice.tone === 'error'
                                                    ? 'alert-circle'
                                                    : actionNotice.tone === 'warn'
                                                        ? 'warning-outline'
                                                        : 'information-circle-outline'
                                            }
                                            size={16}
                                            color={
                                                actionNotice.tone === 'error'
                                                    ? theme.colors.textDestructive
                                                    : actionNotice.tone === 'warn'
                                                        ? (theme.dark ? '#FF9F0A' : '#CC7A00')
                                                        : theme.colors.textLink
                                            }
                                            style={styles.headerNoShrink}
                                        />
                                        <Text
                                            numberOfLines={2}
                                            style={[styles.noticeBannerText, { color: theme.colors.text }]}
                                        >
                                            {actionNoticeMessage(actionNotice)}
                                        </Text>
                                        <Pressable
                                            ref={setWebTooltip(t('sessionScope.close'))}
                                            accessibilityLabel={t('sessionScope.close')}
                                            onPress={dismissEmulatorNotice}
                                            hitSlop={6}
                                        >
                                            <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                ) : null}

                                {/* Quick Text Input Bar (sits above floating capsule dock when toggled) */}
                                {textBarOpen ? (
                                    <View
                                        style={[
                                            styles.floatingBanner,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                            },
                                        ]}
                                    >
                                        <TextInput
                                            value={textDraft}
                                            onChangeText={setTextDraft}
                                            placeholder={t('emulatorPanel.textInputPlaceholder')}
                                            placeholderTextColor={theme.colors.textSecondary}
                                            autoFocus
                                            onSubmitEditing={() => void handleSendTextDraft()}
                                            style={[
                                                styles.textInputField,
                                                {
                                                    color: theme.colors.text,
                                                    backgroundColor: theme.colors.groupped.background,
                                                },
                                            ]}
                                        />
                                        <Pressable
                                            ref={setWebTooltip(t('emulatorPanel.send'))}
                                            accessibilityLabel={t('emulatorPanel.send')}
                                            onPress={() => void handleSendTextDraft()}
                                            disabled={!textDraft.trim() || sendingText}
                                            style={[
                                                styles.primarySmallBtn,
                                                {
                                                    backgroundColor: theme.colors.button.primary.background,
                                                    opacity: !textDraft.trim() || sendingText ? 0.5 : 1,
                                                },
                                            ]}
                                        >
                                            <Text style={[styles.actionBtnText, { color: theme.colors.button.primary.tint }]}>
                                                {t('emulatorPanel.send')}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            ref={setWebTooltip(t('sessionScope.close'))}
                                            accessibilityLabel={t('sessionScope.close')}
                                            onPress={() => setTextBarOpen(false)}
                                            hitSlop={6}
                                        >
                                            <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                ) : capturingScreenshot ? (
                                    /* Screenshot Capturing Progress Banner */
                                    <View
                                        style={[
                                            styles.floatingBanner,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                            },
                                        ]}
                                    >
                                        <ActivityIndicator
                                            size="small"
                                            color={theme.colors.textSecondary}
                                            style={styles.tinySpinner}
                                        />
                                        <Text
                                            numberOfLines={1}
                                            style={[styles.noticeBannerText, { color: theme.colors.text }]}
                                        >
                                            {t('emulatorPanel.capturingScreenshot')}
                                        </Text>
                                    </View>
                                ) : latestScreenshot ? (
                                    /* Screenshot Preview Banner (real thumbnail + Copy + Save + Dismiss) */
                                    <View
                                        style={[
                                            styles.floatingBanner,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                            },
                                        ]}
                                    >
                                        {latestScreenshot.dataUrl ? (
                                            <Image
                                                source={{ uri: latestScreenshot.dataUrl }}
                                                style={[
                                                    styles.screenshotThumb,
                                                    { borderColor: theme.colors.divider },
                                                ]}
                                                resizeMode="cover"
                                            />
                                        ) : (
                                            <Ionicons name="image-outline" size={18} color={theme.colors.textLink} />
                                        )}
                                        <View style={styles.rowBody}>
                                            <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                                                {t('emulatorPanel.screenshotCaptured')}
                                            </Text>
                                            <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                                {latestScreenshot.resolution}
                                            </Text>
                                        </View>
                                        {latestScreenshot.dataUrl ? (
                                            <>
                                                <Pressable
                                                    ref={setWebTooltip(
                                                        latestScreenshot.copied
                                                            ? t('emulatorPanel.copiedScreenshot')
                                                            : t('emulatorPanel.copyScreenshot'),
                                                    )}
                                                    accessibilityLabel={t('emulatorPanel.copyScreenshot')}
                                                    onPress={() => void copyEmulatorScreenshot(latestScreenshot)}
                                                    style={[
                                                        styles.primarySmallBtn,
                                                        {
                                                            backgroundColor: latestScreenshot.copied
                                                                ? theme.colors.success
                                                                : theme.colors.button.primary.background,
                                                        },
                                                    ]}
                                                >
                                                    <Text style={[styles.actionBtnText, { color: theme.colors.button.primary.tint }]}>
                                                        {latestScreenshot.copied
                                                            ? t('emulatorPanel.copiedScreenshot')
                                                            : t('emulatorPanel.copyScreenshot')}
                                                    </Text>
                                                </Pressable>
                                                <Pressable
                                                    ref={setWebTooltip(t('emulatorPanel.downloadScreenshot'))}
                                                    accessibilityLabel={t('emulatorPanel.downloadScreenshot')}
                                                    onPress={() => downloadEmulatorScreenshot(latestScreenshot)}
                                                    style={({ hovered }: any) => [
                                                        styles.secondarySmallBtn,
                                                        {
                                                            borderColor: theme.colors.divider,
                                                            backgroundColor: hovered ? theme.colors.sessionList.rowHover : 'transparent',
                                                        },
                                                    ]}
                                                >
                                                    <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>
                                                        {t('emulatorPanel.downloadScreenshot')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        ) : null}
                                        <Pressable
                                            ref={setWebTooltip(t('sessionScope.close'))}
                                            accessibilityLabel={t('sessionScope.close')}
                                            onPress={dismissEmulatorScreenshot}
                                            hitSlop={6}
                                        >
                                            <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                ) : null}
                            </View>
                        ) : null}

                        {/* On-demand Activity Log Drawer */}
                        {logsOpen ? (
                            <View
                                style={[
                                    styles.logsDrawer,
                                    {
                                        backgroundColor: theme.colors.surface,
                                        borderColor: theme.colors.divider,
                                    },
                                ]}
                            >
                                <View style={styles.logsDrawerHeader}>
                                    <Text
                                        style={[
                                            styles.popoverSectionTitle,
                                            { color: theme.colors.textSecondary, paddingHorizontal: 0, paddingBottom: 0 },
                                        ]}
                                    >
                                        {logs.length > 0 ? `${logs.length} events` : t('emulatorPanel.readyHint')}
                                    </Text>
                                    <Pressable
                                        ref={setWebTooltip(t('sessionScope.close'))}
                                        accessibilityLabel={t('sessionScope.close')}
                                        onPress={() => setLogsOpen(false)}
                                        hitSlop={6}
                                    >
                                        <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                    </Pressable>
                                </View>
                                <ScrollView style={{ maxHeight: 120 }} showsVerticalScrollIndicator={false}>
                                    {logs.slice(0, 12).map((entry) => (
                                        <View key={entry.id} style={styles.logRow}>
                                            <Text
                                                style={[
                                                    styles.logActor,
                                                    {
                                                        color: entry.actor === 'agent'
                                                            ? theme.colors.textLink
                                                            : theme.colors.textSecondary,
                                                    },
                                                ]}
                                            >
                                                {entry.actor === 'agent' ? 'AI' : 'YOU'}
                                            </Text>
                                            <Text numberOfLines={1} style={[styles.logSummary, { color: theme.colors.text }]}>
                                                {entry.summary}
                                            </Text>
                                            {entry.detail ? (
                                                <Text numberOfLines={1} style={[styles.logDetail, { color: theme.colors.textSecondary }]}>
                                                    {entry.detail}
                                                </Text>
                                            ) : null}
                                        </View>
                                    ))}
                                </ScrollView>
                            </View>
                        ) : null}
                    </View>
                )}
            </View>

            {/* Plan A Floating Frosted Glass Capsule Dock (connected only) */}
            {isConnected && activeMachine && activeDevice ? (
                <View style={[styles.dockWrap, compactDock && styles.dockWrapCompact]}>
                    <View
                        onLayout={(e) => {
                            const nextW = Math.round(e.nativeEvent.layout.width);
                            if (nextW > 0) {
                                setDockWidth((prev) => (prev === nextW ? prev : nextW));
                            }
                        }}
                        style={[
                            styles.dockCapsule,
                            compactDock && styles.dockCapsuleCompact,
                            {
                                backgroundColor: glassDockBg,
                                borderColor: theme.colors.divider,
                                shadowOpacity: theme.dark ? 0.36 : 0.08,
                            },
                            glassWebStyle,
                        ]}
                    >
                        {activeDevice.platform === 'android'
                            ? renderDockIconButton(
                                'chevron-back',
                                t('emulatorPanel.back'),
                                () => void triggerEmulatorButton(activeMachine.id, activeDevice.id, 'back'),
                            )
                            : null}
                        {renderDockIconButton(
                            'ellipse-outline',
                            t('emulatorPanel.home'),
                            () => void triggerEmulatorButton(activeMachine.id, activeDevice.id, 'home'),
                            { iconSize: 15 },
                        )}
                        {!isIosPhysicalDevice(activeDevice)
                            ? renderDockIconButton(
                                'square-outline',
                                t('emulatorPanel.recents'),
                                () => void triggerEmulatorButton(activeMachine.id, activeDevice.id, 'recents'),
                                { iconSize: 13 },
                            )
                            : null}

                        <View style={[styles.dockDivider, compactDock && styles.dockDividerCompact, { backgroundColor: theme.colors.divider }]} />

                        <Pressable
                            ref={setWebTooltip(`${t('emulatorPanel.qualityHeader')} · ${qualityTitle(effectiveQuality)}`)}
                            accessibilityLabel={t('emulatorPanel.qualityHeader')}
                            accessibilityRole="button"
                            onPress={() => togglePopover('quality')}
                            style={({ hovered, pressed }: any) => [
                                styles.dockQualityPill,
                                compactDock && styles.dockQualityPillCompact,
                                {
                                    backgroundColor: (hovered || pressed || openPopover === 'quality')
                                        ? theme.colors.floatingOverlay.selected
                                        : theme.colors.sessionList.rowHover,
                                },
                            ]}
                        >
                            <StatusDot
                                color={isConnected ? healthColor : theme.colors.status.disconnected}
                                size={6}
                                style={styles.dockQualityDot}
                            />
                            <Text numberOfLines={1} style={[styles.dockQualityText, compactDock && styles.dockQualityTextCompact, { color: theme.colors.text }]}>
                                {qualityTitle(effectiveQuality)}
                            </Text>
                            <Ionicons name="chevron-down" size={compactDock ? 10 : 11} color={theme.colors.textSecondary} />
                        </Pressable>

                        {renderDockIconButton(
                            'camera-outline',
                            t('emulatorPanel.screenshot'),
                            handleCaptureScreenshot,
                            { disabled: capturingScreenshot, loading: capturingScreenshot },
                        )}
                        {renderDockIconButton(
                            'keypad-outline',
                            t('emulatorPanel.textInputToggle'),
                            () => setTextBarOpen((v) => !v),
                            { active: textBarOpen, iconSize: 15 },
                        )}
                        {renderDockIconButton(
                            'power-outline',
                            t('emulatorPanel.detach'),
                            () => void detachEmulatorDevice(activeMachine.id, activeDevice.id),
                            { danger: true, iconSize: 15 },
                        )}
                    </View>
                </View>
            ) : null}
            </View>
        </EmulatorFullscreenPortal>
    );
});

const HANDLE_SIZE = 10;

const styles = StyleSheet.create({
    panel: {
        width: '100%',
        height: '100%',
        borderLeftWidth: StyleSheet.hairlineWidth,
        position: 'relative',
        flexShrink: 0,
    },
    resizeHandle: {
        position: 'absolute',
        left: -HANDLE_SIZE / 2,
        top: 0,
        bottom: 0,
        width: HANDLE_SIZE,
        zIndex: 30,
        alignItems: 'center',
    },
    resizeLine: {
        width: 2,
        height: '100%',
    },
    header: {
        paddingHorizontal: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    headerStaticTitle: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
    },
    headerTitleBtn: {
        flexShrink: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        paddingHorizontal: 8,
        paddingVertical: 5,
        marginLeft: -8,
        borderRadius: 8,
    },
    headerNoShrink: {
        flexShrink: 0,
    },
    headerTitle: {
        fontSize: 14,
        lineHeight: 19,
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
    headerMachineInline: {
        fontSize: 12,
        ...Typography.default(),
    },
    headerRightGroup: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        flexShrink: 0,
    },
    headerIconBtn: {
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    popoverBackdrop: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 35,
    },
    popover: {
        position: 'absolute',
        borderRadius: 14,
        borderWidth: StyleSheet.hairlineWidth,
        padding: 10,
        zIndex: 40,
        shadowColor: '#000000',
        shadowOpacity: 0.14,
        shadowRadius: 24,
        shadowOffset: { width: 0, height: 10 },
    },
    popoverFullWidth: {
        left: 12,
        right: 12,
    },
    popoverQuality: {
        alignSelf: 'center',
        maxWidth: '94%',
        bottom: 64,
    },
    popoverEmptyBox: {
        paddingVertical: 18,
        paddingHorizontal: 12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    qualityPopoverHeader: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 8,
        paddingTop: 4,
        paddingBottom: 6,
        columnGap: 8,
        rowGap: 4,
    },
    qualityHeaderTitle: {
        flexShrink: 1,
        minWidth: 0,
        paddingHorizontal: 0,
        paddingBottom: 0,
    },
    qualityHeaderMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
    },
    qualityTelemetryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        flexShrink: 0,
    },
    routeBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 999,
        flexShrink: 0,
    },
    routeBadgeDot: {
        width: 5,
        height: 5,
        borderRadius: 999,
    },
    routeBadgeText: {
        fontSize: 10,
        lineHeight: 13,
        ...Typography.default('medium'),
    },
    qualityTelemetrySep: {
        fontSize: 10,
        opacity: 0.6,
        ...Typography.default('semiBold'),
    },
    qualityTelemetry: {
        fontSize: 10.5,
        flexShrink: 0,
        ...Typography.mono('semiBold'),
    },
    popoverSectionTitle: {
        fontSize: 11,
        lineHeight: 15,
        paddingHorizontal: 8,
        paddingBottom: 4,
        ...Typography.default('medium'),
    },
    popoverFooter: {
        marginTop: 6,
        paddingTop: 6,
        borderTopWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 4,
    },
    popoverFooterBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
    },
    popoverFooterText: {
        fontSize: 12,
        ...Typography.default('medium'),
    },
    /* iOS Native Segmented Control */
    segTrack: {
        borderRadius: 9,
        padding: 2.5,
        flexDirection: 'row',
        alignItems: 'center',
        overflow: 'hidden',
    },
    segFadeViewport: {
        flex: 1,
        minWidth: 0,
        overflow: 'hidden',
    },
    segScrollContent: {
        flexGrow: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    segBtn: {
        height: 28,
        borderRadius: 7,
        paddingHorizontal: 11,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segBtnCompact: {
        height: 25,
        paddingHorizontal: 9,
    },
    segBtnFlex: {
        flex: 1,
        minWidth: 0,
    },
    segBtnScrollItem: {
        flexGrow: 1,
        flexShrink: 0,
    },
    segBtnActive: {
        shadowOpacity: 0.1,
        shadowRadius: 3,
        shadowOffset: { width: 0, height: 1 },
    },
    segBtnText: {
        fontSize: 12,
        ...Typography.default(),
    },
    segBtnTextActive: {
        ...Typography.default('semiBold'),
    },
    segBtnTextCompact: {
        fontSize: 11.5,
    },
    stage: {
        flex: 1,
        position: 'relative',
    },
    listStageContent: {
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 22,
        gap: 16,
        flexGrow: 1,
    },
    cardSection: {
        gap: 6,
    },
    cardSectionTitle: {
        fontSize: 11.5,
        lineHeight: 15,
        paddingHorizontal: 12,
        ...Typography.default('medium'),
    },
    cardContainer: {
        borderRadius: 13,
        overflow: 'hidden',
        shadowOffset: { width: 0, height: 0.5 },
        shadowOpacity: 0.04,
        shadowRadius: 2,
    },
    emptyCard: {
        borderRadius: 13,
        minHeight: 196,
        paddingHorizontal: 16,
        paddingVertical: 20,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        shadowOffset: { width: 0, height: 0.5 },
        shadowOpacity: 0.04,
        shadowRadius: 2,
    },
    emptyIconBadge: {
        width: 44,
        height: 44,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 2,
    },
    inlineLoadingBox: {
        paddingVertical: 32,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
    },
    availabilityList: {
        width: '100%',
        marginTop: 6,
    },
    availabilityRow: {
        paddingVertical: 8,
    },
    availabilityHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
    },
    cardRow: {
        position: 'relative',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 11,
        paddingHorizontal: 13,
        paddingVertical: 10,
        minHeight: 54,
    },
    cardInsetDivider: {
        position: 'absolute',
        top: 0,
        left: 54,
        right: 0,
        height: StyleSheet.hairlineWidth,
    },
    cardRowTitle: {
        fontSize: 13.5,
        lineHeight: 18,
        ...Typography.default('medium'),
    },
    cardRowSub: {
        fontSize: 11.5,
        lineHeight: 15,
        marginTop: 1,
        ...Typography.default(),
    },
    menuRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 8,
    },
    menuRowDisabled: {
        opacity: 0.42,
    },
    qualityNoticeCard: {
        marginTop: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 7,
    },
    qualityNoticeIcon: {
        marginTop: 1,
        flexShrink: 0,
    },
    qualityNoticeText: {
        flex: 1,
        minWidth: 0,
        fontSize: 11,
        lineHeight: 16,
        ...Typography.default(),
    },
    menuRowTitle: {
        fontSize: 12.5,
        lineHeight: 17,
        ...Typography.default('medium'),
    },
    menuRowSub: {
        fontSize: 11,
        lineHeight: 14,
        marginTop: 1,
        ...Typography.default(),
    },
    rowBody: {
        flex: 1,
        minWidth: 0,
    },
    rowRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
    },
    rowDetailText: {
        fontSize: 11.5,
        ...Typography.default(),
    },
    menuRowDetailText: {
        fontSize: 11,
        ...Typography.default(),
    },
    rowDetailTextConnected: {
        ...Typography.default('semiBold'),
    },
    rowDetailTextConnecting: {
        ...Typography.default('medium'),
    },
    cardFooterNote: {
        fontSize: 11,
        lineHeight: 16,
        textAlign: 'center',
        opacity: 0.72,
        paddingHorizontal: 8,
        paddingTop: 4,
        marginTop: 'auto',
        ...Typography.default(),
    },
    loadingStage: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        padding: 24,
    },
    loadingTitle: {
        fontSize: 14,
        ...Typography.default('semiBold'),
    },
    loadingSub: {
        fontSize: 12,
        textAlign: 'center',
        lineHeight: 17,
        ...Typography.default(),
    },
    errorActionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginTop: 6,
    },
    setupHintCard: {
        width: '100%',
        maxWidth: 320,
        marginTop: 6,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        gap: 6,
        shadowOffset: { width: 0, height: 0.5 },
        shadowOpacity: 0.04,
        shadowRadius: 2,
    },
    setupHintHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    setupHintTitle: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.default('semiBold'),
    },
    setupHintBody: {
        fontSize: 11.5,
        lineHeight: 17,
        ...Typography.default(),
    },
    setupHintCommandBox: {
        marginTop: 2,
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
    },
    setupHintCommand: {
        fontSize: 11.5,
        lineHeight: 16,
        ...Typography.mono('semiBold'),
    },
    canvasStage: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 14,
        paddingTop: 12,
        paddingBottom: 6,
        position: 'relative',
    },
    floatingTopBannerStack: {
        position: 'absolute',
        top: 10,
        left: 14,
        right: 14,
        gap: 8,
        zIndex: 25,
    },
    floatingBannerStack: {
        position: 'absolute',
        bottom: 8,
        left: 14,
        right: 14,
        gap: 8,
        zIndex: 25,
    },
    floatingBanner: {
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 13,
        borderWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        shadowColor: '#000000',
        shadowOpacity: 0.08,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
    },
    noticeBannerText: {
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        lineHeight: 16,
        ...Typography.default('medium'),
    },
    tinySpinner: {
        width: 16,
        height: 16,
        transform: [{ scale: 0.72 }],
    },
    screenshotThumb: {
        width: 26,
        height: 40,
        borderRadius: 5,
        borderWidth: StyleSheet.hairlineWidth,
    },
    textInputField: {
        flex: 1,
        minWidth: 0,
        height: 30,
        borderRadius: 8,
        paddingHorizontal: 9,
        fontSize: 12.5,
        ...Typography.default(),
    },
    primarySmallBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
    },
    secondarySmallBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
    },
    actionBtnText: {
        fontSize: 11.5,
        ...Typography.default('medium'),
    },
    logsDrawer: {
        position: 'absolute',
        top: 10,
        left: 14,
        right: 14,
        paddingHorizontal: 13,
        paddingVertical: 10,
        borderRadius: 13,
        borderWidth: StyleSheet.hairlineWidth,
        gap: 6,
        zIndex: 28,
        shadowColor: '#000000',
        shadowOpacity: 0.1,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 6 },
    },
    logsDrawerHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    logRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 3,
    },
    logActor: {
        width: 26,
        fontSize: 10,
        ...Typography.mono('semiBold'),
    },
    logSummary: {
        flex: 1,
        fontSize: 11,
        ...Typography.mono(),
    },
    logDetail: {
        fontSize: 10,
        maxWidth: 110,
        ...Typography.default(),
    },
    /* Plan A Floating Frosted Capsule Dock */
    dockWrap: {
        paddingHorizontal: 14,
        paddingTop: 4,
        paddingBottom: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dockWrapCompact: {
        paddingHorizontal: 10,
    },
    dockCapsule: {
        height: 44,
        maxWidth: '100%',
        paddingHorizontal: 7,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        shadowColor: '#000000',
        shadowRadius: 20,
        shadowOffset: { width: 0, height: 6 },
    },
    dockCapsuleCompact: {
        height: 40,
        paddingHorizontal: 5,
        gap: 1,
    },
    dockIconBtn: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    dockIconBtnCompact: {
        width: 28,
        height: 28,
        borderRadius: 14,
    },
    dockDivider: {
        width: StyleSheet.hairlineWidth,
        height: 18,
        marginHorizontal: 4,
        flexShrink: 0,
    },
    dockDividerCompact: {
        height: 16,
        marginHorizontal: 2,
    },
    dockQualityPill: {
        height: 28,
        paddingHorizontal: 8,
        borderRadius: 999,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        marginRight: 2,
        flexShrink: 1,
        minWidth: 0,
    },
    dockQualityDot: {
        marginHorizontal: 2,
    },
    dockQualityPillCompact: {
        height: 26,
        paddingHorizontal: 7,
        gap: 3,
        marginRight: 1,
    },
    dockQualityText: {
        fontSize: 11.5,
        ...Typography.default('medium'),
    },
    dockQualityTextCompact: {
        fontSize: 11,
    },
});
