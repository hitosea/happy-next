import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
    ActivityIndicator,
    Image,
    Platform,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSetting } from '@/sync/storage';
import type { Machine } from '@/sync/storageTypes';
import { StatusDot } from '@/components/StatusDot';
import { Typography } from '@/constants/Typography';
import { getCurrentLanguage, t, type TranslationKey } from '@/text';
import type {
    ComputerStreamQualityPreset,
    ComputerStreamTarget,
} from 'happy-wire';
import {
    captureComputerScreenshot,
    completeComputerQualitySwitch,
    computerSessionKey,
    computerWindowsKey,
    copyComputerScreenshot,
    dismissComputerNotice,
    dismissComputerScreenshot,
    downloadComputerScreenshot,
    markComputerSessionError,
    markComputerStreamConnected,
    openComputerPermissionsWindow,
    pasteComputerText,
    refreshComputerApps,
    refreshComputerCapabilities,
    refreshComputerDoctor,
    refreshComputerWindows,
    removeComputerSession,
    reportComputerStreamInfo,
    reportComputerStreamRoute,
    restartComputerSession,
    selectComputerDisplayTarget,
    selectComputerWindowTarget,
    setComputerForegroundMode,
    setComputerQuality,
    startComputerSession,
    typeComputerText,
    updateComputerStreamDimensions,
    useComputerRuntime,
    type ComputerActionNotice,
} from './computerPanelState';
import {
    COMPUTER_QUALITY_ORDER,
    COMPUTER_QUALITY_SPECS,
    computerStreamTargetKey,
    describeComputerWindow,
    formatComputerTargetLabel,
    normalizeComputerStreamTarget,
    summarizeComputerDoctor,
} from './computerTypes';
import { sendComputerInput } from './computerClient';
import { LiveComputerCanvas } from './LiveComputerCanvas';
import {
    getRemoteShortcutPresets,
    type ComputerKeyboardMode,
    type ComputerKeyboardShortcutPreset,
} from './computerKeyboard';
import type {
    ComputerStreamRoute,
    ComputerStreamRouteDetail,
} from './computerClient';

function setWebTooltip(label: string) {
    return (element: any) => {
        if (Platform.OS === 'web' && element && typeof element === 'object') {
            element.title = label;
        }
    };
}

function routeDirectTooltipLabel(detail: ComputerStreamRouteDetail | null | undefined): string {
    return detail === 'webrtc'
        ? t('computerPanel.routeDirectP2p')
        : t('computerPanel.routeDirect');
}

function qualityLabel(quality: ComputerStreamQualityPreset): string {
    switch (quality) {
        case 'smooth':
            return t('computerPanel.qualitySmooth');
        case 'standard':
            return t('computerPanel.qualityStandard');
        case 'hd':
            return t('computerPanel.qualityHd');
        case 'hd60':
            return t('computerPanel.qualityHd60');
        case 'native':
            return t('computerPanel.qualityNative');
    }
}

function qualityHint(quality: ComputerStreamQualityPreset): string {
    switch (quality) {
        case 'smooth':
            return t('computerPanel.qualitySmoothHint');
        case 'standard':
            return t('computerPanel.qualityStandardHint');
        case 'hd':
            return t('computerPanel.qualityHdHint');
        case 'hd60':
            return t('computerPanel.qualityHd60Hint');
        case 'native':
            return t('computerPanel.qualityNativeHint');
    }
}

function permissionStatusLabel(status: string): string {
    switch (status) {
        case 'granted':
            return t('computerPanel.permissionGranted');
        case 'not-granted':
            return t('computerPanel.permissionNotGranted');
        case 'unsupported':
            return t('computerPanel.permissionUnsupported');
        default:
            return t('computerPanel.permissionUnknown');
    }
}

function actionNoticeMessage(notice: ComputerActionNotice): string {
    switch (notice.kind) {
        case 'screenshot-failed':
            return notice.detail
                ? `${t('computerPanel.screenshotFailed')} (${notice.detail})`
                : t('computerPanel.screenshotFailed');
        case 'doctor-failed':
            return notice.detail
                ? `${t('computerPanel.doctorCheckError')}: ${notice.detail}`
                : t('computerPanel.doctorCheckError');
        case 'apps-failed':
        case 'windows-failed':
        case 'input-failed':
        case 'stream-error':
            return notice.detail || t('computerPanel.streamErrorTitle');
        case 'permissions-opened':
            return t('computerPanel.permissionsOpenedNotice');
        case 'permissions-already-granted':
            return t('computerPanel.permissionsAlreadyGrantedNotice');
        case 'permissions-open-failed':
            return notice.detail
                ? `${t('computerPanel.permissionsOpenFailedNotice')}: ${notice.detail}`
                : t('computerPanel.permissionsOpenFailedNotice');
    }
}

function formatTelemetryParts(stats: {
    fps: number;
    kbps: number;
    latencyMs: number;
}): string[] {
    const parts = [`${stats.fps}fps`];
    if (stats.kbps > 0) {
        parts.push(
            stats.kbps >= 1000 ? `${(stats.kbps / 1000).toFixed(1)}Mbps` : `${stats.kbps}kbps`,
        );
    }
    if (stats.latencyMs > 0) {
        parts.push(`${stats.latencyMs}ms`);
    }
    return parts;
}

function appSelectorOf(app: { name: string; bundleId?: string | null }): string {
    const bundleId = app.bundleId?.trim();
    return bundleId || app.name.trim();
}

export interface ComputerDeviceStatus {
    connected: boolean;
    switchingQuality: boolean;
    route: ComputerStreamRoute | null;
    routeDetail: ComputerStreamRouteDetail | null;
    healthColor: string;
}

export interface ComputerDeviceViewProps {
    machine: Machine;
    panelWidth: number;
    refreshSignal: number;
    onStatusChange?: (status: ComputerDeviceStatus) => void;
    onDisconnect?: () => void;
}

/**
 * Embedded desktop streaming & control view rendered inside the unified Remote Devices
 * workbench when the user selects "This Computer" from the device list or switcher.
 * Shares the parent panel's top header and right-side drawer; provides the desktop canvas,
 * permissions repair guide ("Open Permissions Window"), and computer-specific bottom dock.
 */
export const ComputerDeviceView = memo(({
    machine,
    panelWidth,
    refreshSignal,
    onStatusChange,
    onDisconnect,
}: ComputerDeviceViewProps) => {
    const { theme } = useUnistyles();
    const machineId = machine.id;
    const isMachineOnline = machine.active !== false;

    const capabilitiesByMachine = useComputerRuntime((s) => s.capabilitiesByMachine);
    const doctorByMachine = useComputerRuntime((s) => s.doctorByMachine);
    const loadingDoctorByMachine = useComputerRuntime((s) => s.loadingDoctorByMachine);
    const doctorErrorByMachine = useComputerRuntime((s) => s.doctorErrorByMachine);
    const openingPermissionsByMachine = useComputerRuntime((s) => s.openingPermissionsByMachine);
    const appsByMachine = useComputerRuntime((s) => s.appsByMachine);
    const loadingAppsByMachine = useComputerRuntime((s) => s.loadingAppsByMachine);
    const appsErrorByMachine = useComputerRuntime((s) => s.appsErrorByMachine);
    const windowsByAppKey = useComputerRuntime((s) => s.windowsByAppKey);
    const loadingWindowsByAppKey = useComputerRuntime((s) => s.loadingWindowsByAppKey);
    const windowsErrorByAppKey = useComputerRuntime((s) => s.windowsErrorByAppKey);
    const sessionsByTarget = useComputerRuntime((s) => s.sessionsByTarget);
    const latestScreenshot = useComputerRuntime((s) => s.latestScreenshot);
    const capturingScreenshot = useComputerRuntime((s) => s.capturingScreenshot);
    const actionNotice = useComputerRuntime((s) => s.actionNotice);

    const qualityByMachine = useLocalSetting('computerQualityByMachine');
    const targetByMachine = useLocalSetting('computerTargetByMachine');
    const foregroundByMachine = useLocalSetting('computerForegroundByMachine');

    const target = useMemo<ComputerStreamTarget>(
        () =>
            normalizeComputerStreamTarget(
                (targetByMachine as Record<string, ComputerStreamTarget | undefined>)[machineId],
            ),
        [machineId, targetByMachine],
    );
    const targetKey = useMemo(() => computerStreamTargetKey(target), [target]);
    const quality: ComputerStreamQualityPreset = qualityByMachine[machineId] ?? 'smooth';
    const foregroundMode = Boolean(foregroundByMachine[machineId]);

    const capabilities = capabilitiesByMachine[machineId] ?? null;
    const desktopFfmpegMissingPlatform =
        capabilities?.streaming?.ffmpeg === false &&
        (capabilities.platform === 'win32' || capabilities.platform === 'linux')
            ? capabilities.platform
            : null;
    const doctor = doctorByMachine[machineId] ?? null;
    const doctorLoading = Boolean(loadingDoctorByMachine[machineId]);
    const doctorError = doctorErrorByMachine[machineId] ?? null;
    const openingPermissions = Boolean(openingPermissionsByMachine[machineId]);
    const doctorSummary = useMemo(() => summarizeComputerDoctor(doctor), [doctor]);

    const apps = appsByMachine[machineId] ?? [];
    const appsLoading = Boolean(loadingAppsByMachine[machineId]);
    const appsError = appsErrorByMachine[machineId] ?? null;

    const sessionKey = computerSessionKey(machineId, targetKey);
    const session = sessionsByTarget[sessionKey] ?? null;
    const isConnected =
        Boolean(session) &&
        (session?.status === 'connected' || session?.status === 'switching-quality');
    const switchingQuality = session?.status === 'switching-quality';
    const route = isConnected || switchingQuality ? session?.route ?? null : null;
    const routeDetail = session?.routeDetail ?? null;

    const [stageSize, setStageSize] = useState({ width: 520, height: 420 });
    const [dockWidth, setDockWidth] = useState(0);
    const [openPopover, setOpenPopover] = useState<'none' | 'target' | 'quality'>('none');
    const [expandedApp, setExpandedApp] = useState<string | null>(null);
    const [textBarOpen, setTextBarOpen] = useState(false);
    const [keyboardMode, setKeyboardMode] = useState<ComputerKeyboardMode>('map');
    const [textDraft, setTextDraft] = useState('');
    const [sendingText, setSendingText] = useState(false);
    const [shutterFlashKey, setShutterFlashKey] = useState(0);
    const [streamStats, setStreamStats] = useState<{
        fps: number;
        targetFps: number;
        kbps: number;
        latencyMs: number;
        health: 'excellent' | 'good' | 'fair' | 'warn' | 'poor';
    } | null>(null);

    const [streamReady, setStreamReady] = useState(false);

    // Refresh capabilities, doctor diagnostics, and apps on mount / machine change / header refresh.
    // Wait briefly for capabilities to resolve before mounting LiveComputerCanvas on a cold page load
    // so the directStream endpoint (LAN WS / WebRTC) is registered before the very first subscribe.
    useEffect(() => {
        if (!isMachineOnline) {
            setStreamReady(false);
            return;
        }
        let cancelled = false;
        const forceRefresh = refreshSignal > 0;
        const hasCachedCaps = Boolean(useComputerRuntime.getState().capabilitiesByMachine[machineId]);
        if (hasCachedCaps) {
            setStreamReady(true);
        } else {
            setStreamReady(false);
        }
        void refreshComputerCapabilities(machineId).finally(() => {
            if (!cancelled) {
                setStreamReady(true);
            }
        });
        void refreshComputerDoctor(machineId);
        void refreshComputerApps(machineId, forceRefresh ? { refresh: true } : undefined);
        return () => {
            cancelled = true;
        };
    }, [machineId, isMachineOnline, refreshSignal]);

    // Ensure stream session exists for the selected machine + target.
    useEffect(() => {
        if (!isMachineOnline) {
            return;
        }
        startComputerSession(machineId, target, quality);
        // eslint-disable-next-line react-hooks/exhaustive-deps
        return () => {
            removeComputerSession(machineId, targetKey);
        };
    }, [machineId, isMachineOnline, targetKey]);

    // Load windows for persisted window target or expanded app.
    useEffect(() => {
        if (!isMachineOnline) {
            return;
        }
        if (target.kind === 'window') {
            void refreshComputerWindows(machineId, target.app);
        }
    }, [machineId, isMachineOnline, targetKey]);

    useEffect(() => {
        if (!isMachineOnline || !expandedApp) {
            return;
        }
        void refreshComputerWindows(machineId, expandedApp);
    }, [machineId, isMachineOnline, expandedApp]);

    // Reset transient UI state when switching machine or target.
    useEffect(() => {
        setStreamStats(null);
        setTextBarOpen(false);
        setTextDraft('');
        setExpandedApp(null);
        setOpenPopover('none');
    }, [machineId, targetKey]);

    const healthColor = !isMachineOnline || streamStats?.health === 'poor'
        ? theme.colors.textDestructive
        : switchingQuality || streamStats?.health === 'warn'
            ? (theme.dark ? '#FF9F0A' : '#FF9500')
            : streamStats?.health === 'fair'
                ? (theme.dark ? '#FFD60A' : '#CA8A04')
                : streamStats?.health === 'good'
                    ? theme.colors.textLink
                    : theme.colors.success;

    useEffect(() => {
        onStatusChange?.({
            connected: isConnected,
            switchingQuality,
            route,
            routeDetail,
            healthColor,
        });
    }, [onStatusChange, isConnected, switchingQuality, route, routeDetail, healthColor]);

    const handleSelectDisplay = useCallback(() => {
        selectComputerDisplayTarget(machineId);
        setOpenPopover('none');
    }, [machineId]);

    const handleSelectWindow = useCallback(
        (
            appSelector: string,
            window: { id?: string | number | null; index: number; title: string },
        ) => {
            selectComputerWindowTarget(machineId, appSelector, {
                id:
                    window.id !== null && window.id !== undefined
                        ? String(window.id)
                        : undefined,
                index: window.index,
                title: window.title,
            });
            setOpenPopover('none');
        },
        [machineId],
    );

    const handleChangeQuality = useCallback(
        (nextQuality: ComputerStreamQualityPreset) => {
            setComputerQuality(machineId, nextQuality, target);
            setOpenPopover('none');
        },
        [machineId, target],
    );

    const handleToggleForeground = useCallback(() => {
        setComputerForegroundMode(machineId, !foregroundMode);
    }, [machineId, foregroundMode]);

    const handleScreenshot = useCallback(() => {
        setShutterFlashKey((k) => k + 1);
        void captureComputerScreenshot(machineId, target, { format: 'png' });
    }, [machineId, target]);

    const handleSendTextDraft = useCallback(async () => {
        if (!textDraft || sendingText) return;
        setSendingText(true);
        try {
            const ok = await typeComputerText(machineId, targetKey, textDraft);
            if (ok) {
                setTextDraft('');
                setTextBarOpen(false);
            }
        } finally {
            setSendingText(false);
        }
    }, [machineId, targetKey, textDraft, sendingText]);

    const handlePasteFromClipboard = useCallback(async () => {
        if (sendingText) return;
        let text = textDraft;
        if (!text && typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
            try {
                text = await navigator.clipboard.readText();
            } catch {
                text = '';
            }
        }
        if (!text) return;
        setSendingText(true);
        try {
            const ok = await pasteComputerText(machineId, targetKey, text);
            if (ok) {
                setTextDraft('');
                setTextBarOpen(false);
            }
        } finally {
            setSendingText(false);
        }
    }, [machineId, targetKey, textDraft, sendingText]);

    const handleRetryStream = useCallback(() => {
        restartComputerSession(machineId, target, quality);
    }, [machineId, target, quality]);

    const handleStreamRouteChange = useCallback(
        (nextRoute: ComputerStreamRoute, detail?: ComputerStreamRouteDetail) => {
            reportComputerStreamRoute(machineId, targetKey, nextRoute, detail);
        },
        [machineId, targetKey],
    );

    const handleStreamDimensions = useCallback(
        (dims: { width: number; height: number; scale?: number }) => {
            updateComputerStreamDimensions(machineId, targetKey, dims);
        },
        [machineId, targetKey],
    );

    const handleStreamMeta = useCallback(
        (info: {
            width?: number;
            height?: number;
            scale?: number;
            codec?: 'h264' | 'jpeg';
            captureEngine?: string;
            deliveryMode?: 'background' | 'foreground';
        }) => {
            reportComputerStreamInfo(machineId, targetKey, {
                width: info.width,
                height: info.height,
                scale: info.scale,
                codec: info.codec,
                deliveryMode: info.deliveryMode,
            });
        },
        [machineId, targetKey],
    );

    const handleStreamConnected = useCallback(() => {
        markComputerStreamConnected(machineId, targetKey);
    }, [machineId, targetKey]);

    const handleQualitySwitchRendered = useCallback(
        (seq: number) => {
            completeComputerQualitySwitch(machineId, targetKey, seq);
        },
        [machineId, targetKey],
    );

    const handleStreamError = useCallback(
        (message: string) => {
            markComputerSessionError(machineId, targetKey, message);
        },
        [machineId, targetKey],
    );

    const remotePlatform = capabilities?.platform ?? doctor?.platform ?? null;
    const shortcutPresets = useMemo(
        () => getRemoteShortcutPresets(remotePlatform),
        [remotePlatform],
    );

    const handleSendShortcutPreset = useCallback(
        async (preset: ComputerKeyboardShortcutPreset) => {
            try {
                await sendComputerInput(machineId, targetKey, {
                    kind: 'hotkey',
                    keys: [...preset.keys],
                    allowSystemShortcut: true,
                    ...(foregroundMode ? { restoreWindow: true } : {}),
                });
            } catch {
                // Input send failures are surfaced by transport reconnect/status.
            }
        },
        [foregroundMode, machineId, targetKey],
    );

    const togglePopover = useCallback((kind: 'target' | 'quality') => {
        setOpenPopover((prev) => (prev === kind ? 'none' : kind));
    }, []);

    const targetLabel = useMemo(
        () =>
            formatComputerTargetLabel(target, {
                displayLabel: t('computerPanel.targetDisplay'),
            }),
        [target],
    );

    const glassDockBg = theme.dark ? 'rgba(34, 34, 38, 0.88)' : 'rgba(255, 255, 255, 0.88)';
    const glassWebStyle = Platform.OS === 'web'
        ? ({
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
        } as any)
        : null;
    const compactDock = panelWidth < 360;
    // Suppress error floating banners when the main stage is already displaying
    // an inline error card (or while the initial doctor check is still in flight
    // so concurrent apps/windows failures don't flash before the error card renders).
    const isAwaitingInitialDoctor = !doctor && doctorLoading;
    const hasInlineErrorCard = Boolean(doctorError) || session?.status === 'error';
    const showFloatingNotice = Boolean(
        actionNotice &&
            !(actionNotice.tone === 'error' && (hasInlineErrorCard || isAwaitingInitialDoctor)),
    );

    return (
        <View style={styles.root}>
            {/* Top Floating Action Notice Banner (never shifts layout, matches EmulatorPanel) */}
            {showFloatingNotice && actionNotice ? (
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
                        />
                        <Text
                            numberOfLines={2}
                            style={[styles.noticeBannerText, { color: theme.colors.text }]}
                        >
                            {actionNoticeMessage(actionNotice)}
                        </Text>
                        <Pressable
                            ref={setWebTooltip(t('computerPanel.close'))}
                            accessibilityLabel={t('computerPanel.close')}
                            onPress={dismissComputerNotice}
                            hitSlop={6}
                        >
                            <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                </View>
            ) : null}

            {/* Click-outside Backdrop for Popovers */}
            {openPopover !== 'none' ? (
                <Pressable
                    onPress={() => setOpenPopover('none')}
                    style={styles.popoverBackdrop}
                />
            ) : null}

            {/* Main Desktop Stage or Permissions Guide */}
            <View
                style={styles.stage}
                onLayout={(e) => {
                    const l = e.nativeEvent.layout;
                    setStageSize({ width: l.width, height: l.height });
                }}
            >
                {doctorError ? (
                    <View style={styles.guideScrollWrap}>
                        <View
                            style={[
                                styles.doctorCard,
                                {
                                    backgroundColor: theme.colors.surface,
                                    borderColor: theme.colors.divider,
                                },
                            ]}
                        >
                            <View style={styles.doctorHeader}>
                                <Ionicons
                                    name="warning-outline"
                                    size={15}
                                    color={theme.colors.textDestructive}
                                />
                                <Text style={[styles.doctorTitle, { color: theme.colors.text }]}>
                                    {t('computerPanel.doctorTitle')}
                                </Text>
                                <Pressable
                                    ref={setWebTooltip(t('computerPanel.doctorRefresh'))}
                                    accessibilityLabel={t('computerPanel.doctorRefresh')}
                                    onPress={() => void refreshComputerDoctor(machineId)}
                                    style={({ hovered }: any) => [
                                        styles.doctorActionBtn,
                                        {
                                            borderColor: theme.colors.divider,
                                            backgroundColor: hovered
                                                ? theme.colors.sessionList.rowHover
                                                : 'transparent',
                                        },
                                    ]}
                                >
                                    <Text style={[styles.doctorActionText, { color: theme.colors.text }]}>
                                        {t('computerPanel.doctorRefresh')}
                                    </Text>
                                </Pressable>
                            </View>
                            <Text style={[styles.doctorBody, { color: theme.colors.textSecondary }]}>
                                {`${t('computerPanel.doctorCheckError')}: ${doctorError}`}
                            </Text>
                        </View>
                    </View>
                ) : doctor && doctorSummary.hasPermissionIssues ? (
                    <ScrollView
                        contentContainerStyle={styles.guideScrollWrap}
                        showsVerticalScrollIndicator={false}
                    >
                        <View
                            style={[
                                styles.doctorCard,
                                {
                                    backgroundColor: theme.colors.surface,
                                    borderColor: theme.colors.divider,
                                },
                            ]}
                        >
                            <View style={styles.doctorHeader}>
                                <Ionicons
                                    name="shield-outline"
                                    size={16}
                                    color={theme.dark ? '#FF9F0A' : '#CC7A00'}
                                />
                                <Text style={[styles.doctorTitle, { color: theme.colors.text }]}>
                                    {t('computerPanel.doctorTitle')}
                                </Text>
                                <Pressable
                                    ref={setWebTooltip(t('computerPanel.doctorRefresh'))}
                                    accessibilityLabel={t('computerPanel.doctorRefresh')}
                                    onPress={() => void refreshComputerDoctor(machineId)}
                                    disabled={doctorLoading}
                                    style={({ hovered }: any) => [
                                        styles.doctorActionBtn,
                                        {
                                            borderColor: theme.colors.divider,
                                            backgroundColor: hovered
                                                ? theme.colors.sessionList.rowHover
                                                : 'transparent',
                                        },
                                    ]}
                                >
                                    {doctorLoading ? (
                                        <ActivityIndicator
                                            size={12}
                                            color={theme.colors.textSecondary}
                                        />
                                    ) : (
                                        <Text style={[styles.doctorActionText, { color: theme.colors.text }]}>
                                            {t('computerPanel.doctorRefresh')}
                                        </Text>
                                    )}
                                </Pressable>
                            </View>

                            <View style={styles.doctorPermissionList}>
                                {doctorSummary.permissions.map((permission) => (
                                    <View key={permission.id} style={styles.doctorPermissionRow}>
                                        <StatusDot
                                            color={
                                                permission.granted
                                                    ? theme.colors.success
                                                    : permission.status === 'not-granted'
                                                        ? theme.colors.textDestructive
                                                        : theme.colors.textSecondary
                                            }
                                            size={6}
                                        />
                                        <Text style={[styles.doctorBody, { color: theme.colors.text }]}>
                                            {t(permission.labelKey as TranslationKey)}
                                        </Text>
                                        <Text
                                            style={[
                                                styles.doctorStatus,
                                                {
                                                    color: permission.granted
                                                        ? theme.colors.success
                                                        : theme.colors.textSecondary,
                                                },
                                            ]}
                                        >
                                            {permissionStatusLabel(permission.status)}
                                        </Text>
                                    </View>
                                ))}
                            </View>

                            {doctorSummary.missing.length > 0 ? (
                                <View style={styles.doctorSection}>
                                    <Text style={[styles.doctorSectionTitle, { color: theme.colors.textSecondary }]}>
                                        {t('computerPanel.doctorMissing')}
                                    </Text>
                                    {doctorSummary.missing.map((item, idx) => (
                                        <Text
                                            key={`${item}:${idx}`}
                                            style={[styles.doctorBody, { color: theme.colors.text }]}
                                        >
                                            {`• ${item}`}
                                        </Text>
                                    ))}
                                </View>
                            ) : null}

                            {doctorSummary.recommendations.length > 0 ? (
                                <View style={styles.doctorSection}>
                                    <Text style={[styles.doctorSectionTitle, { color: theme.colors.textSecondary }]}>
                                        {t('computerPanel.doctorRecommendations')}
                                    </Text>
                                    {doctorSummary.recommendations.map((item, idx) => (
                                        <Text
                                            key={`${item}:${idx}`}
                                            style={[styles.doctorBody, { color: theme.colors.textSecondary }]}
                                        >
                                            {`• ${item}`}
                                        </Text>
                                    ))}
                                </View>
                            ) : null}

                            <View style={styles.doctorActionRow}>
                                <Pressable
                                    ref={setWebTooltip(t('computerPanel.openPermissionsButton'))}
                                    accessibilityLabel={t('computerPanel.openPermissionsButton')}
                                    accessibilityRole="button"
                                    onPress={() =>
                                        void openComputerPermissionsWindow(machineId, {
                                            locale: getCurrentLanguage(),
                                        })
                                    }
                                    disabled={openingPermissions}
                                    style={({ hovered, pressed }: any) => [
                                        styles.doctorPrimaryActionBtn,
                                        {
                                            backgroundColor: theme.colors.textLink,
                                            opacity: openingPermissions
                                                ? 0.65
                                                : hovered || pressed
                                                    ? 0.88
                                                    : 1,
                                        },
                                    ]}
                                >
                                    <View style={styles.doctorPrimaryIconSlot}>
                                        {openingPermissions ? (
                                            <ActivityIndicator size={13} color="#FFFFFF" />
                                        ) : (
                                            <Ionicons
                                                name="shield-checkmark-outline"
                                                size={13}
                                                color="#FFFFFF"
                                            />
                                        )}
                                    </View>
                                    <Text style={styles.doctorPrimaryActionText}>
                                        {t('computerPanel.openPermissionsButton')}
                                    </Text>
                                </Pressable>
                            </View>

                            <Text style={[styles.doctorHint, { color: theme.colors.textSecondary }]}>
                                {t('computerPanel.doctorGoToSettings')}
                            </Text>
                        </View>
                    </ScrollView>
                ) : session?.status === 'error' ? (
                    <View style={styles.loadingStage}>
                        <Ionicons
                            name="alert-circle-outline"
                            size={26}
                            color={theme.colors.textDestructive}
                        />
                        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                            {t('computerPanel.connectionErrorTitle')}
                        </Text>
                        <Text style={[styles.loadingSub, { color: theme.colors.textSecondary }]}>
                            {session.errorMessage || t('computerPanel.streamErrorTitle')}
                        </Text>
                        <Pressable
                            ref={setWebTooltip(t('computerPanel.retry'))}
                            accessibilityLabel={t('computerPanel.retry')}
                            onPress={handleRetryStream}
                            style={[
                                styles.primarySmallBtn,
                                { backgroundColor: theme.colors.button.primary.background },
                            ]}
                        >
                            <Text style={[styles.actionBtnText, { color: theme.colors.button.primary.tint }]}>
                                {t('computerPanel.retry')}
                            </Text>
                        </Pressable>
                    </View>
                ) : !streamReady ? (
                    <View style={styles.loadingStage}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>
                            {t('emulatorPanel.stateConnecting')}
                        </Text>
                    </View>
                ) : (
                    <View style={styles.canvasStage}>
                        <LiveComputerCanvas
                            key={`${machineId}:${targetKey}`}
                            machineId={machineId}
                            target={target}
                            targetKey={targetKey}
                            quality={quality}
                            restoreWindow={foregroundMode}
                            remotePlatform={remotePlatform}
                            keyboardMode={keyboardMode}
                            switchingQuality={switchingQuality}
                            switchingLabel={session?.statusDetail ?? ''}
                            qualitySwitchSeq={session?.qualitySwitchSeq}
                            qualitySwitchRpcCompleted={session?.qualitySwitchRpcCompleted}
                            shutterFlashKey={shutterFlashKey}
                            maxWidth={Math.max(200, stageSize.width - 16)}
                            maxHeight={Math.max(140, stageSize.height - 16)}
                            onStreamStats={(stats) => {
                                setStreamStats({
                                    fps: stats.fps,
                                    targetFps: stats.targetFps,
                                    kbps: stats.kbps,
                                    latencyMs: stats.latencyMs,
                                    health: stats.health,
                                });
                            }}
                            onStreamRouteChange={handleStreamRouteChange}
                            onStreamDimensions={handleStreamDimensions}
                            onStreamMeta={handleStreamMeta}
                            onStreamConnected={handleStreamConnected}
                            onQualitySwitchRendered={handleQualitySwitchRendered}
                            onStreamError={handleStreamError}
                        />

                        {/* Floating Bottom Banners (quick text bar, screenshot progress/preview) */}
                        {textBarOpen || capturingScreenshot || latestScreenshot ? (
                            <View pointerEvents="box-none" style={styles.floatingBannerStack}>
                                {textBarOpen ? (
                                    <View
                                        style={[
                                            styles.keyboardDrawerCard,
                                            {
                                                backgroundColor: theme.colors.surface,
                                                borderColor: theme.colors.divider,
                                            },
                                        ]}
                                    >
                                        {/* Mode toggle + close */}
                                        <View style={styles.keyboardModeRow}>
                                            <View
                                                style={[
                                                    styles.keyboardModeSegment,
                                                    {
                                                        backgroundColor: theme.colors.groupped.background,
                                                        borderColor: theme.colors.divider,
                                                    },
                                                ]}
                                            >
                                                <Pressable
                                                    ref={setWebTooltip(t('computerPanel.keyboardModeMapHint'))}
                                                    onPress={() => setKeyboardMode('map')}
                                                    style={[
                                                        styles.keyboardModeBtn,
                                                        keyboardMode === 'map' && {
                                                            backgroundColor: theme.colors.surface,
                                                        },
                                                    ]}
                                                >
                                                    <Text
                                                        style={[
                                                            styles.keyboardModeText,
                                                            {
                                                                color:
                                                                    keyboardMode === 'map'
                                                                        ? theme.colors.text
                                                                        : theme.colors.textSecondary,
                                                            },
                                                        ]}
                                                    >
                                                        {t('computerPanel.keyboardModeMap')}
                                                    </Text>
                                                </Pressable>
                                                <Pressable
                                                    ref={setWebTooltip(t('computerPanel.keyboardModeRawHint'))}
                                                    onPress={() => setKeyboardMode('raw')}
                                                    style={[
                                                        styles.keyboardModeBtn,
                                                        keyboardMode === 'raw' && {
                                                            backgroundColor: theme.colors.surface,
                                                        },
                                                    ]}
                                                >
                                                    <Text
                                                        style={[
                                                            styles.keyboardModeText,
                                                            {
                                                                color:
                                                                    keyboardMode === 'raw'
                                                                        ? theme.colors.text
                                                                        : theme.colors.textSecondary,
                                                            },
                                                        ]}
                                                    >
                                                        {t('computerPanel.keyboardModeRaw')}
                                                    </Text>
                                                </Pressable>
                                            </View>
                                            <Pressable
                                                ref={setWebTooltip(t('computerPanel.close'))}
                                                accessibilityLabel={t('computerPanel.close')}
                                                onPress={() => setTextBarOpen(false)}
                                                hitSlop={6}
                                            >
                                                <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                            </Pressable>
                                        </View>

                                        {/* Quick system shortcut chips */}
                                        <View style={styles.shortcutChipsWrap}>
                                            {shortcutPresets.map((preset) => (
                                                <Pressable
                                                    key={preset.id}
                                                    onPress={() => void handleSendShortcutPreset(preset)}
                                                    style={({ hovered, pressed }: any) => [
                                                        styles.shortcutChip,
                                                        {
                                                            borderColor: theme.colors.divider,
                                                            backgroundColor:
                                                                hovered || pressed
                                                                    ? theme.colors.sessionList.rowHover
                                                                    : theme.colors.groupped.background,
                                                        },
                                                    ]}
                                                >
                                                    <Text
                                                        style={[
                                                            styles.shortcutChipText,
                                                            { color: theme.colors.text },
                                                        ]}
                                                    >
                                                        {preset.label}
                                                    </Text>
                                                </Pressable>
                                            ))}
                                        </View>

                                        {/* Quick text / clipboard paste input */}
                                        <View style={styles.keyboardTextRow}>
                                            <TextInput
                                                value={textDraft}
                                                onChangeText={setTextDraft}
                                                placeholder={t('computerPanel.quickInputPlaceholder')}
                                                placeholderTextColor={theme.colors.textSecondary}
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
                                                ref={setWebTooltip(t('computerPanel.pasteFromClipboard'))}
                                                accessibilityLabel={t('computerPanel.pasteFromClipboard')}
                                                onPress={() => void handlePasteFromClipboard()}
                                                disabled={sendingText}
                                                style={({ hovered }: any) => [
                                                    styles.secondarySmallBtn,
                                                    {
                                                        borderColor: theme.colors.divider,
                                                        backgroundColor: hovered
                                                            ? theme.colors.sessionList.rowHover
                                                            : 'transparent',
                                                    },
                                                ]}
                                            >
                                                <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>
                                                    {t('computerPanel.paste')}
                                                </Text>
                                            </Pressable>
                                            <Pressable
                                                ref={setWebTooltip(t('computerPanel.send'))}
                                                accessibilityLabel={t('computerPanel.send')}
                                                onPress={() => void handleSendTextDraft()}
                                                disabled={!textDraft || sendingText}
                                                style={[
                                                    styles.primarySmallBtn,
                                                    {
                                                        backgroundColor: theme.colors.button.primary.background,
                                                        opacity: !textDraft || sendingText ? 0.5 : 1,
                                                    },
                                                ]}
                                            >
                                                <Text
                                                    style={[
                                                        styles.actionBtnText,
                                                        { color: theme.colors.button.primary.tint },
                                                    ]}
                                                >
                                                    {t('computerPanel.send')}
                                                </Text>
                                            </Pressable>
                                        </View>
                                    </View>
                                ) : capturingScreenshot ? (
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
                                            {t('computerPanel.capturingScreenshot')}
                                        </Text>
                                    </View>
                                ) : latestScreenshot ? (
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
                                            <Ionicons
                                                name="image-outline"
                                                size={18}
                                                color={theme.colors.textLink}
                                            />
                                        )}
                                        <View style={styles.rowBody}>
                                            <Text
                                                numberOfLines={1}
                                                style={[styles.screenshotTitle, { color: theme.colors.text }]}
                                            >
                                                {t('computerPanel.screenshotCaptured')}
                                            </Text>
                                            <Text
                                                numberOfLines={1}
                                                style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}
                                            >
                                                {`${latestScreenshot.targetLabel} · ${latestScreenshot.resolution}`}
                                            </Text>
                                        </View>
                                        <Pressable
                                            ref={setWebTooltip(t('computerPanel.copyScreenshot'))}
                                            accessibilityLabel={t('computerPanel.copyScreenshot')}
                                            onPress={() => void copyComputerScreenshot(latestScreenshot)}
                                            style={({ hovered }: any) => [
                                                styles.secondarySmallBtn,
                                                {
                                                    borderColor: theme.colors.divider,
                                                    backgroundColor: hovered
                                                        ? theme.colors.sessionList.rowHover
                                                        : 'transparent',
                                                },
                                            ]}
                                        >
                                            <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>
                                                {latestScreenshot.copied
                                                    ? t('computerPanel.copiedScreenshot')
                                                    : t('computerPanel.copyScreenshot')}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            ref={setWebTooltip(t('computerPanel.downloadScreenshot'))}
                                            accessibilityLabel={t('computerPanel.downloadScreenshot')}
                                            onPress={() => downloadComputerScreenshot(latestScreenshot)}
                                            style={({ hovered }: any) => [
                                                styles.secondarySmallBtn,
                                                {
                                                    borderColor: theme.colors.divider,
                                                    backgroundColor: hovered
                                                        ? theme.colors.sessionList.rowHover
                                                        : 'transparent',
                                                },
                                            ]}
                                        >
                                            <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>
                                                {t('computerPanel.downloadScreenshot')}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            ref={setWebTooltip(t('computerPanel.close'))}
                                            accessibilityLabel={t('computerPanel.close')}
                                            onPress={dismissComputerScreenshot}
                                            hitSlop={6}
                                        >
                                            <Ionicons name="close" size={15} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                ) : null}
                            </View>
                        ) : null}
                    </View>
                )}
            </View>

            {/* Target Picker Popover (anchored above bottom dock) */}
            {openPopover === 'target' ? (
                <View
                    style={[
                        styles.popover,
                        styles.popoverBottomAnchored,
                        {
                            width: Math.min(Math.max(260, panelWidth - 24), 360),
                            backgroundColor: theme.colors.surface,
                            borderColor: theme.colors.divider,
                        },
                    ]}
                >
                    <View style={styles.popoverHeaderRow}>
                        <Text style={[styles.popoverSectionTitle, { color: theme.colors.textSecondary }]}>
                            {t('computerPanel.targetLabel')}
                        </Text>
                        <Pressable
                            ref={setWebTooltip(t('computerPanel.refresh'))}
                            accessibilityLabel={t('computerPanel.refresh')}
                            onPress={() => void refreshComputerApps(machineId, { refresh: true })}
                            disabled={appsLoading}
                            style={({ hovered }: any) => [
                                styles.popoverRefreshBtn,
                                hovered && { backgroundColor: theme.colors.sessionList.rowHover },
                            ]}
                        >
                            {appsLoading ? (
                                <ActivityIndicator
                                    size="small"
                                    color={theme.colors.textSecondary}
                                    style={styles.tinySpinner}
                                />
                            ) : (
                                <Ionicons name="refresh-outline" size={14} color={theme.colors.textSecondary} />
                            )}
                        </Pressable>
                    </View>

                    <Pressable
                        ref={setWebTooltip(t('computerPanel.targetDisplayTitle'))}
                        accessibilityLabel={t('computerPanel.targetDisplayTitle')}
                        onPress={handleSelectDisplay}
                        style={({ hovered }: any) => [
                            styles.menuRow,
                            (hovered || target.kind === 'display') && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                        ]}
                    >
                        <Ionicons name="desktop-outline" size={15} color={theme.colors.text} />
                        <View style={styles.rowBody}>
                            <Text numberOfLines={1} style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                                {t('computerPanel.targetDisplay')}
                            </Text>
                            <Text numberOfLines={1} style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                {t('computerPanel.targetDisplayTitle')}
                            </Text>
                        </View>
                        {target.kind === 'display' ? (
                            <Ionicons name="checkmark" size={15} color={theme.colors.textLink} />
                        ) : null}
                    </Pressable>

                    <View style={[styles.popoverDivider, { backgroundColor: theme.colors.divider }]} />

                    <Text style={[styles.popoverSectionTitle, { color: theme.colors.textSecondary }]}>
                        {t('computerPanel.selectApp')}
                    </Text>

                    <ScrollView style={{ maxHeight: 240 }} showsVerticalScrollIndicator={false}>
                        {appsLoading && apps.length === 0 ? (
                            <View style={styles.popoverEmptyBox}>
                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                    {t('computerPanel.loadingApps')}
                                </Text>
                            </View>
                        ) : appsError && apps.length === 0 ? (
                            <View style={styles.popoverEmptyBox}>
                                <Text style={[styles.menuRowSub, { color: theme.colors.textDestructive }]}>
                                    {appsError}
                                </Text>
                            </View>
                        ) : apps.length === 0 ? (
                            <View style={styles.popoverEmptyBox}>
                                <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                    {t('computerPanel.noAppsTitle')}
                                </Text>
                            </View>
                        ) : (
                            apps.map((app) => {
                                const selector = appSelectorOf(app);
                                const isExpanded = expandedApp === selector;
                                const winKey = computerWindowsKey(machineId, selector);
                                const windows = windowsByAppKey[winKey] ?? [];
                                const loadingWindows = Boolean(loadingWindowsByAppKey[winKey]);
                                const windowsError = windowsErrorByAppKey[winKey] ?? null;
                                const isSelectedApp = target.kind === 'window' && target.app === selector;

                                return (
                                    <View key={selector}>
                                        <Pressable
                                            onPress={() => setExpandedApp((prev) => (prev === selector ? null : selector))}
                                            style={({ hovered }: any) => [
                                                styles.menuRow,
                                                (hovered || isSelectedApp) && {
                                                    backgroundColor: theme.colors.sessionList.rowHover,
                                                },
                                            ]}
                                        >
                                            <Ionicons
                                                name={isExpanded ? 'chevron-down' : 'chevron-forward'}
                                                size={13}
                                                color={theme.colors.textSecondary}
                                            />
                                            <View style={styles.rowBody}>
                                                <Text
                                                    numberOfLines={1}
                                                    style={[styles.menuRowTitle, { color: theme.colors.text }]}
                                                >
                                                    {app.name}
                                                </Text>
                                            </View>
                                            {app.isRunning ? (
                                                <StatusDot color={theme.colors.success} size={6} />
                                            ) : null}
                                        </Pressable>

                                        {isExpanded ? (
                                            <View style={{ paddingLeft: 20, paddingBottom: 4 }}>
                                                {loadingWindows && windows.length === 0 ? (
                                                    <View style={styles.windowEmptyRow}>
                                                        <ActivityIndicator
                                                            size="small"
                                                            color={theme.colors.textSecondary}
                                                            style={styles.tinySpinner}
                                                        />
                                                        <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                                            {t('computerPanel.loadingWindows')}
                                                        </Text>
                                                    </View>
                                                ) : windowsError ? (
                                                    <Text
                                                        style={[
                                                            styles.menuRowSub,
                                                            { color: theme.colors.textDestructive, paddingVertical: 6 },
                                                        ]}
                                                    >
                                                        {windowsError}
                                                    </Text>
                                                ) : windows.length === 0 ? (
                                                    <View style={styles.windowEmptyRow}>
                                                        <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                                            {t('computerPanel.noWindowsTitle')}
                                                        </Text>
                                                    </View>
                                                ) : (
                                                    windows.map((window, idx) => {
                                                        const display = describeComputerWindow(
                                                            window,
                                                            t('computerPanel.windowUntitled'),
                                                        );
                                                        const selected =
                                                            target.kind === 'window' &&
                                                            target.app === selector &&
                                                            ((target.windowId !== undefined && display.id === target.windowId) ||
                                                                (target.windowId === undefined &&
                                                                    target.windowIndex !== undefined &&
                                                                    target.windowIndex === window.index));
                                                        return (
                                                            <Pressable
                                                                key={`${display.id ?? idx}`}
                                                                ref={setWebTooltip(display.title)}
                                                                accessibilityLabel={display.title}
                                                                onPress={() => handleSelectWindow(selector, window)}
                                                                style={({ hovered }: any) => [
                                                                    styles.windowRow,
                                                                    (hovered || selected) && {
                                                                        backgroundColor: theme.colors.sessionList.rowHover,
                                                                    },
                                                                ]}
                                                            >
                                                                <Ionicons
                                                                    name="browsers-outline"
                                                                    size={14}
                                                                    color={theme.colors.textSecondary}
                                                                />
                                                                <View style={styles.rowBody}>
                                                                    <Text
                                                                        numberOfLines={1}
                                                                        style={[styles.menuRowTitle, { color: theme.colors.text }]}
                                                                    >
                                                                        {display.title}
                                                                    </Text>
                                                                    {display.subtitle ? (
                                                                        <Text
                                                                            numberOfLines={1}
                                                                            style={[
                                                                                styles.menuRowSub,
                                                                                { color: theme.colors.textSecondary },
                                                                            ]}
                                                                        >
                                                                            {display.subtitle}
                                                                        </Text>
                                                                    ) : null}
                                                                </View>
                                                                {selected ? (
                                                                    <Ionicons name="checkmark" size={14} color={theme.colors.textLink} />
                                                                ) : null}
                                                            </Pressable>
                                                        );
                                                    })
                                                )}
                                            </View>
                                        ) : null}
                                    </View>
                                );
                            })
                        )}
                    </ScrollView>
                </View>
            ) : null}

            {/* Quality Selector Popover (anchored above bottom dock) */}
            {openPopover === 'quality' ? (
                <View
                    style={[
                        styles.popover,
                        styles.popoverBottomAnchored,
                        {
                            width: Math.min(panelWidth - 20, Math.max(308, dockWidth || 308)),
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
                                    { color: theme.colors.textSecondary, flexShrink: 0 },
                                ]}
                            >
                                {t('computerPanel.qualityHeader')}
                            </Text>
                            {streamStats || route === 'direct' ? (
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
                                                    <Text
                                                        numberOfLines={1}
                                                        style={[styles.qualityTelemetry, { color: healthColor }]}
                                                    >
                                                        {part}
                                                    </Text>
                                                </React.Fragment>
                                            ))}
                                        </View>
                                    ) : null}
                                    {route === 'direct' ? (() => {
                                        const routeTitle = routeDirectTooltipLabel(routeDetail);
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
                                                <Text style={[styles.routeBadgeText, { color: theme.colors.success }]}>
                                                    {t('computerPanel.routeDirectShort')}
                                                </Text>
                                            </View>
                                        );
                                    })() : null}
                                </View>
                            ) : null}
                        </View>

                        {COMPUTER_QUALITY_ORDER.map((preset) => {
                            const spec = COMPUTER_QUALITY_SPECS[preset];
                            const selected = quality === preset;
                            return (
                                <Pressable
                                    key={preset}
                                    onPress={() => handleChangeQuality(preset)}
                                    style={({ hovered, pressed }: any) => [
                                        styles.menuRow,
                                        selected && { backgroundColor: theme.colors.floatingOverlay.selected },
                                        !selected && (hovered || pressed) && {
                                            backgroundColor: theme.colors.floatingOverlay.pressed,
                                        },
                                    ]}
                                >
                                    <View style={styles.rowBody}>
                                        <View style={styles.qualityRowTop}>
                                            <Text style={[styles.menuRowTitle, { color: theme.colors.text }]}>
                                                {qualityLabel(preset)}
                                            </Text>
                                            <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                                {qualityHint(preset)}
                                            </Text>
                                        </View>
                                        <Text style={[styles.menuRowSub, { color: theme.colors.textSecondary }]}>
                                            {spec.specLabel}
                                        </Text>
                                    </View>
                                    {selected ? (
                                        <Ionicons name="checkmark" size={15} color={theme.colors.textLink} />
                                    ) : null}
                                </Pressable>
                            );
                        })}
                        {desktopFfmpegMissingPlatform ? (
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
                                    {desktopFfmpegMissingPlatform === 'win32'
                                        ? t('computerPanel.windowsFfmpegMissingNotice')
                                        : t('computerPanel.linuxFfmpegMissingNotice')}
                                </Text>
                            </View>
                        ) : null}
                    </View>
                </View>
            ) : null}

            {/* Computer-Specific Bottom Floating Capsule Dock */}
            <View style={styles.floatingDockWrap}>
                <View
                    onLayout={(e) => setDockWidth(e.nativeEvent.layout.width)}
                    style={[
                        styles.floatingDock,
                        compactDock && styles.floatingDockCompact,
                        {
                            backgroundColor: glassDockBg,
                            borderColor: theme.colors.divider,
                            shadowColor: theme.colors.shadow.color,
                        },
                        glassWebStyle,
                    ]}
                >
                    {/* 1. Target selector (Full screen / Window) */}
                    <Pressable
                        ref={setWebTooltip(targetLabel)}
                        accessibilityLabel={targetLabel}
                        accessibilityRole="button"
                        onPress={() => togglePopover('target')}
                        style={({ hovered, pressed }: any) => [
                            styles.dockPillBtn,
                            styles.dockTargetBtn,
                            openPopover === 'target' && {
                                backgroundColor: theme.dark
                                    ? 'rgba(10, 132, 255, 0.16)'
                                    : 'rgba(0, 122, 255, 0.10)',
                            },
                            (hovered || pressed) && openPopover !== 'target' && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                        ]}
                    >
                        <Ionicons
                            name={target.kind === 'display' ? 'desktop-outline' : 'browsers-outline'}
                            size={14}
                            color={openPopover === 'target' ? theme.colors.textLink : theme.colors.text}
                        />
                        <Text
                            numberOfLines={1}
                            style={[
                                styles.dockPillText,
                                {
                                    color:
                                        openPopover === 'target'
                                            ? theme.colors.textLink
                                            : theme.colors.text,
                                },
                            ]}
                        >
                            {targetLabel}
                        </Text>
                        <Ionicons
                            name="chevron-up"
                            size={11}
                            color={theme.colors.textSecondary}
                        />
                    </Pressable>

                    {/* 2. Foreground / Background control toggle */}
                    <Pressable
                        ref={setWebTooltip(
                            foregroundMode
                                ? t('computerPanel.foregroundModeTitle')
                                : t('computerPanel.backgroundModeTitle'),
                        )}
                        accessibilityLabel={
                            foregroundMode
                                ? t('computerPanel.foregroundMode')
                                : t('computerPanel.backgroundMode')
                        }
                        accessibilityRole="button"
                        onPress={handleToggleForeground}
                        style={({ hovered, pressed }: any) => [
                            styles.dockIconBtn,
                            foregroundMode && {
                                backgroundColor: theme.dark
                                    ? 'rgba(10, 132, 255, 0.18)'
                                    : 'rgba(0, 122, 255, 0.12)',
                            },
                            (hovered || pressed) && !foregroundMode && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                        ]}
                    >
                        <Ionicons
                            name={foregroundMode ? 'albums-outline' : 'layers-outline'}
                            size={16}
                            color={foregroundMode ? theme.colors.textLink : theme.colors.text}
                        />
                    </Pressable>

                    <View style={[styles.dockSep, compactDock && styles.dockSepCompact, { backgroundColor: theme.colors.divider }]} />

                    {/* 3. Quality tier selector (identical to mobile dockQualityPill) */}
                    <Pressable
                        ref={setWebTooltip(`${t('computerPanel.qualityHeader')} · ${qualityLabel(quality)}`)}
                        accessibilityLabel={t('computerPanel.qualityHeader')}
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
                        <Text
                            numberOfLines={1}
                            style={[
                                styles.dockQualityText,
                                compactDock && styles.dockQualityTextCompact,
                                { color: theme.colors.text },
                            ]}
                        >
                            {qualityLabel(quality)}
                        </Text>
                        <Ionicons name="chevron-down" size={compactDock ? 10 : 11} color={theme.colors.textSecondary} />
                    </Pressable>

                    {/* 4. Screenshot */}
                    <Pressable
                        ref={setWebTooltip(t('computerPanel.screenshot'))}
                        accessibilityLabel={t('computerPanel.screenshot')}
                        accessibilityRole="button"
                        onPress={handleScreenshot}
                        disabled={capturingScreenshot}
                        style={({ hovered, pressed }: any) => [
                            styles.dockIconBtn,
                            compactDock && styles.dockIconBtnCompact,
                            !capturingScreenshot && (hovered || pressed) && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                            !capturingScreenshot && pressed && { transform: [{ scale: 0.92 }] },
                        ]}
                    >
                        {capturingScreenshot ? (
                            <ActivityIndicator
                                size="small"
                                color={theme.colors.text}
                                style={styles.tinySpinner}
                            />
                        ) : (
                            <Ionicons name="camera-outline" size={compactDock ? 15 : 16} color={theme.colors.text} />
                        )}
                    </Pressable>

                    {/* 5. Quick text / paste input */}
                    <Pressable
                        ref={setWebTooltip(t('computerPanel.quickInputToggle'))}
                        accessibilityLabel={t('computerPanel.quickInputToggle')}
                        accessibilityRole="button"
                        onPress={() => setTextBarOpen((v) => !v)}
                        style={({ hovered, pressed }: any) => [
                            styles.dockIconBtn,
                            compactDock && styles.dockIconBtnCompact,
                            textBarOpen && {
                                backgroundColor: theme.dark
                                    ? 'rgba(10, 132, 255, 0.18)'
                                    : 'rgba(0, 122, 255, 0.12)',
                            },
                            (hovered || pressed) && !textBarOpen && {
                                backgroundColor: theme.colors.sessionList.rowHover,
                            },
                            pressed && { transform: [{ scale: 0.92 }] },
                        ]}
                    >
                        <Ionicons
                            name="keypad-outline"
                            size={compactDock ? 14 : 15}
                            color={textBarOpen ? theme.colors.textLink : theme.colors.text}
                        />
                    </Pressable>

                    {/* 6. Disconnect (identical to mobile dock power button) */}
                    <Pressable
                        ref={setWebTooltip(t('emulatorPanel.detach'))}
                        accessibilityLabel={t('emulatorPanel.detach')}
                        accessibilityRole="button"
                        onPress={() => {
                            setOpenPopover('none');
                            removeComputerSession(machineId);
                            onDisconnect?.();
                        }}
                        style={({ hovered, pressed }: any) => [
                            styles.dockIconBtn,
                            compactDock && styles.dockIconBtnCompact,
                            (hovered || pressed) && {
                                backgroundColor: theme.dark
                                    ? 'rgba(255, 69, 58, 0.18)'
                                    : 'rgba(255, 59, 48, 0.10)',
                            },
                            pressed && { transform: [{ scale: 0.92 }] },
                        ]}
                    >
                        {({ hovered }: any) => (
                            <Ionicons
                                name="power-outline"
                                size={compactDock ? 14 : 15}
                                color={hovered ? theme.colors.textDestructive : theme.colors.text}
                            />
                        )}
                    </Pressable>
                </View>
            </View>
        </View>
    );
});

const styles = StyleSheet.create({
    root: {
        flex: 1,
        minHeight: 0,
        minWidth: 0,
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
    stage: {
        flex: 1,
        minHeight: 0,
        position: 'relative',
    },
    canvasStage: {
        flex: 1,
        minHeight: 0,
        position: 'relative',
        alignItems: 'center',
        justifyContent: 'center',
    },
    loadingStage: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        gap: 8,
    },
    loadingTitle: {
        fontSize: 14,
        ...Typography.default('semiBold'),
        textAlign: 'center',
    },
    loadingSub: {
        fontSize: 12,
        lineHeight: 17,
        ...Typography.default(),
        textAlign: 'center',
        maxWidth: 320,
    },
    guideScrollWrap: {
        padding: 14,
        gap: 10,
    },
    doctorCard: {
        paddingHorizontal: 12,
        paddingVertical: 11,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        gap: 8,
    },
    doctorHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    doctorTitle: {
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        ...Typography.default('semiBold'),
    },
    doctorActionBtn: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 7,
        borderWidth: StyleSheet.hairlineWidth,
    },
    doctorActionText: {
        fontSize: 11,
        ...Typography.default('medium'),
    },
    doctorPermissionList: {
        gap: 5,
    },
    doctorPermissionRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    doctorStatus: {
        marginLeft: 'auto',
        fontSize: 11,
        ...Typography.default('medium'),
    },
    doctorSection: {
        gap: 2,
    },
    doctorSectionTitle: {
        fontSize: 11,
        ...Typography.default('medium'),
    },
    doctorBody: {
        fontSize: 12,
        lineHeight: 17,
        ...Typography.default(),
    },
    doctorActionRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 8,
        marginTop: 2,
    },
    doctorPrimaryActionBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 8,
    },
    doctorPrimaryIconSlot: {
        width: 13,
        height: 13,
        alignItems: 'center',
        justifyContent: 'center',
    },
    doctorPrimaryActionText: {
        fontSize: 12,
        lineHeight: 16,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    doctorHint: {
        fontSize: 11,
        lineHeight: 15,
        ...Typography.default(),
    },
    floatingBannerStack: {
        position: 'absolute',
        left: 14,
        right: 14,
        bottom: 8,
        gap: 8,
        zIndex: 25,
    },
    floatingBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 11,
        paddingVertical: 8,
        borderRadius: 13,
        borderWidth: StyleSheet.hairlineWidth,
        shadowColor: '#000000',
        shadowOpacity: 0.08,
        shadowRadius: 14,
        shadowOffset: { width: 0, height: 4 },
    },
    noticeBannerText: {
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        lineHeight: 16,
        ...Typography.default(),
    },
    textInputField: {
        flex: 1,
        minWidth: 0,
        height: 28,
        paddingHorizontal: 8,
        borderRadius: 7,
        fontSize: 12,
        ...Typography.default(),
    },
    screenshotThumb: {
        width: 34,
        height: 26,
        borderRadius: 5,
        borderWidth: StyleSheet.hairlineWidth,
    },
    screenshotTitle: {
        fontSize: 12,
        ...Typography.default('semiBold'),
    },
    primarySmallBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 7,
    },
    secondarySmallBtn: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 7,
        borderWidth: StyleSheet.hairlineWidth,
    },
    actionBtnText: {
        fontSize: 11.5,
        ...Typography.default('medium'),
    },
    popoverBackdrop: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 35,
    },
    popover: {
        position: 'absolute',
        borderRadius: 13,
        borderWidth: StyleSheet.hairlineWidth,
        padding: 10,
        zIndex: 40,
        gap: 4,
    },
    popoverBottomAnchored: {
        bottom: 64,
        alignSelf: 'center',
    },
    popoverHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 2,
    },
    popoverRefreshBtn: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    popoverSectionTitle: {
        fontSize: 11,
        letterSpacing: 0.2,
        paddingHorizontal: 6,
        paddingVertical: 2,
        ...Typography.default('semiBold'),
    },
    popoverDivider: {
        height: StyleSheet.hairlineWidth,
        marginVertical: 4,
    },
    popoverEmptyBox: {
        paddingVertical: 14,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    menuRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 8,
    },
    windowRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 7,
    },
    windowEmptyRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 6,
    },
    rowBody: {
        flex: 1,
        minWidth: 0,
        gap: 1,
    },
    menuRowTitle: {
        fontSize: 12.5,
        ...Typography.default('medium'),
    },
    menuRowSub: {
        fontSize: 11,
        ...Typography.default(),
    },
    qualityPopoverHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginBottom: 2,
    },
    qualityHeaderMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexShrink: 1,
    },
    qualityTelemetryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
    },
    qualityTelemetry: {
        fontSize: 11,
        ...Typography.default('medium'),
    },
    qualityTelemetrySep: {
        fontSize: 11,
    },
    qualityRowTop: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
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
    keyboardDrawerCard: {
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        paddingHorizontal: 10,
        paddingVertical: 9,
        gap: 8,
        shadowColor: '#000',
        shadowOpacity: 0.14,
        shadowRadius: 12,
        shadowOffset: { width: 0, height: 4 },
    },
    keyboardModeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    keyboardModeSegment: {
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        padding: 2,
        gap: 2,
    },
    keyboardModeBtn: {
        paddingHorizontal: 9,
        paddingVertical: 3,
        borderRadius: 6,
    },
    keyboardModeText: {
        fontSize: 11,
        ...Typography.default('medium'),
    },
    shortcutChipsWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    shortcutChip: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 7,
        borderWidth: StyleSheet.hairlineWidth,
    },
    shortcutChipText: {
        fontSize: 11,
        ...Typography.default('medium'),
    },
    keyboardTextRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    routeBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 999,
    },
    routeBadgeDot: {
        width: 5,
        height: 5,
        borderRadius: 2.5,
    },
    routeBadgeText: {
        fontSize: 10.5,
        ...Typography.default('semiBold'),
    },
    floatingDockWrap: {
        paddingHorizontal: 14,
        paddingTop: 4,
        paddingBottom: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    floatingDock: {
        height: 44,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 2,
        paddingHorizontal: 7,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
        maxWidth: '100%',
        shadowColor: '#000000',
        shadowRadius: 20,
        shadowOffset: { width: 0, height: 6 },
    },
    floatingDockCompact: {
        height: 40,
        gap: 1,
        paddingHorizontal: 5,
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
    dockSepCompact: {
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
    dockPillBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        height: 28,
        paddingLeft: 10,
        paddingRight: 8,
        borderRadius: 999,
    },
    dockTargetBtn: {
        maxWidth: 148,
        flexShrink: 1,
    },
    dockPillText: {
        fontSize: 12,
        flexShrink: 1,
        ...Typography.default('medium'),
    },
    dockSep: {
        width: StyleSheet.hairlineWidth,
        height: 16,
        marginHorizontal: 2,
    },
    tinySpinner: {
        transform: [{ scale: 0.72 }],
    },
});
