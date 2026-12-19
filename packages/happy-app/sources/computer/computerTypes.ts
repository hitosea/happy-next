import {
    COMPUTER_QUALITY_ORDER,
    COMPUTER_QUALITY_PRESETS,
    DEFAULT_COMPUTER_QUALITY,
    encodeComputerStreamTargetKey,
    getComputerQualitySpec,
    isComputerQualityPreset,
    type ComputerCapabilities,
    type ComputerCaptureEngine,
    type ComputerDoctorReport,
    type ComputerListedApp,
    type ComputerPermissionId,
    type ComputerPermissionState,
    type ComputerPermissionStatus,
    type ComputerQualityPresetSpec,
    type ComputerScreenshotFormat,
    type ComputerScreenshotMimeType,
    type ComputerStreamCodec,
    type ComputerStreamDeliveryMode,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
    type ComputerWindowListWindow,
} from 'happy-wire';

export {
    COMPUTER_QUALITY_ORDER,
    COMPUTER_QUALITY_PRESETS,
    DEFAULT_COMPUTER_QUALITY,
    encodeComputerStreamTargetKey,
    getComputerQualitySpec,
    isComputerQualityPreset,
    type ComputerCapabilities,
    type ComputerCaptureEngine,
    type ComputerDoctorReport,
    type ComputerListedApp,
    type ComputerPermissionId,
    type ComputerPermissionState,
    type ComputerPermissionStatus,
    type ComputerQualityPresetSpec,
    type ComputerScreenshotFormat,
    type ComputerScreenshotMimeType,
    type ComputerStreamCodec,
    type ComputerStreamDeliveryMode,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
    type ComputerWindowListWindow,
};

// ─── Stream Health & Telemetry ────────────────────────────────

/**
 * Unified five-tier visual health tier shared by the header status dot and telemetry:
 * - 'excellent' (green):  connected & latency <= 100ms
 * - 'good'      (blue):   connected & 100ms < latency <= 500ms
 * - 'fair'      (yellow): connected & 500ms < latency <= 1000ms
 * - 'warn'      (orange): connected & latency > 1000ms, or transitional/degraded
 * - 'poor'      (red):    error / stopped / machine offline (never triggered by latency)
 */
export type ComputerStreamHealth = 'excellent' | 'good' | 'fair' | 'warn' | 'poor';

export const COMPUTER_LATENCY_THRESHOLDS = {
    excellentMaxMs: 100,
    goodMaxMs: 500,
    fairMaxMs: 1000,
} as const;

const COMPUTER_LATENCY_HYSTERESIS_MS = {
    excellent: 15,
    good: 30,
    fair: 50,
} as const;

export function classifyComputerStreamHealth(input: {
    hasError: boolean;
    isTransitional: boolean;
    latencyMs: number;
    hasLatencySample: boolean;
    previousHealth?: ComputerStreamHealth;
}): ComputerStreamHealth {
    if (input.hasError) {
        return 'poor';
    }
    if (input.isTransitional) {
        return 'warn';
    }
    if (!input.hasLatencySample) {
        return 'excellent';
    }

    const ms = Math.max(0, input.latencyMs);
    const prev = input.previousHealth;

    if (ms > COMPUTER_LATENCY_THRESHOLDS.fairMaxMs) {
        return 'warn';
    }
    if (ms > COMPUTER_LATENCY_THRESHOLDS.goodMaxMs) {
        if (
            prev === 'warn' &&
            ms > COMPUTER_LATENCY_THRESHOLDS.fairMaxMs - COMPUTER_LATENCY_HYSTERESIS_MS.fair
        ) {
            return 'warn';
        }
        return 'fair';
    }
    if (ms > COMPUTER_LATENCY_THRESHOLDS.excellentMaxMs) {
        if (
            prev === 'fair' &&
            ms > COMPUTER_LATENCY_THRESHOLDS.goodMaxMs - COMPUTER_LATENCY_HYSTERESIS_MS.good
        ) {
            return 'fair';
        }
        return 'good';
    }
    if (
        prev === 'good' &&
        ms > COMPUTER_LATENCY_THRESHOLDS.excellentMaxMs - COMPUTER_LATENCY_HYSTERESIS_MS.excellent
    ) {
        return 'good';
    }
    return 'excellent';
}

export type ComputerTransportMode = 'ws-webcodecs' | 'ws-jpeg' | 'rpc-screenshot';

export function resolveInitialComputerTransport(webCodecsSupported: boolean): ComputerTransportMode {
    return webCodecsSupported ? 'ws-webcodecs' : 'ws-jpeg';
}

export interface ComputerStreamStats {
    fps: number;
    targetFps: number;
    kbps: number;
    latencyMs: number;
    health: ComputerStreamHealth;
    transport: ComputerTransportMode;
    frameWidth?: number;
    frameHeight?: number;
    codec?: ComputerStreamCodec;
}

export type ComputerSessionStatus =
    | 'connecting'
    | 'switching-quality'
    | 'connected'
    | 'disconnected'
    | 'error';

export type ComputerTargetKind = 'display' | 'window';

export interface ComputerScreenshotPreview {
    id: string;
    machineId: string;
    targetKey: string;
    targetLabel?: string;
    format: ComputerScreenshotFormat;
    mimeType: ComputerScreenshotMimeType;
    width: number;
    height: number;
    resolution: string;
    dataUrl: string | null;
    savedPath?: string;
    capturedAt: number;
    copied?: boolean;
}

// ─── Quality Presets (UI Specs) ───────────────────────────────

export interface ComputerQualityUiSpec {
    id: ComputerStreamQualityPreset;
    /** Wire English label, e.g. `Smooth`, `HD`, `Ultra`. */
    label: string;
    maxSize: number;
    maxFps: number;
    bitRateBps: number;
    jpegQuality: number;
    /** Compact resolution/fps descriptor, e.g. `720p · 24fps` or `Native · 60fps`. */
    specLabel: string;
}

function formatComputerQualitySpecLabel(spec: ComputerQualityPresetSpec): string {
    const fps = `${spec.maxFps}fps`;
    return spec.maxSize > 0 ? `${spec.maxSize}p · ${fps}` : `Native · ${fps}`;
}

export function buildComputerQualityUiSpec(
    preset: ComputerStreamQualityPreset,
    spec: ComputerQualityPresetSpec = COMPUTER_QUALITY_PRESETS[preset],
): ComputerQualityUiSpec {
    return {
        id: preset,
        label: spec.label,
        maxSize: spec.maxSize,
        maxFps: spec.maxFps,
        bitRateBps: spec.bitRateBps,
        jpegQuality: spec.jpegQuality,
        specLabel: formatComputerQualitySpecLabel(spec),
    };
}

export const COMPUTER_QUALITY_SPECS: Readonly<
    Record<ComputerStreamQualityPreset, ComputerQualityUiSpec>
> = {
    smooth: buildComputerQualityUiSpec('smooth'),
    standard: buildComputerQualityUiSpec('standard'),
    hd: buildComputerQualityUiSpec('hd'),
    hd60: buildComputerQualityUiSpec('hd60'),
    native: buildComputerQualityUiSpec('native'),
};

export function getComputerQualityUiSpec(
    preset?: ComputerStreamQualityPreset | null,
): ComputerQualityUiSpec {
    return COMPUTER_QUALITY_SPECS[getComputerQualitySpec(preset).preset];
}

// ─── Stream Target Helpers ────────────────────────────────────

export const DEFAULT_COMPUTER_STREAM_TARGET: ComputerStreamTarget = { kind: 'display' };

export function normalizeComputerStreamTarget(
    target: ComputerStreamTarget | null | undefined,
): ComputerStreamTarget {
    if (!target || typeof target !== 'object') {
        return { ...DEFAULT_COMPUTER_STREAM_TARGET };
    }
    if (target.kind === 'window') {
        const app = typeof target.app === 'string' ? target.app.trim() : '';
        if (!app) {
            return { ...DEFAULT_COMPUTER_STREAM_TARGET };
        }
        const windowId =
            typeof target.windowId === 'string' && target.windowId.trim()
                ? target.windowId.trim()
                : undefined;
        if (windowId) {
            return { kind: 'window', app, windowId };
        }
        if (
            typeof target.windowIndex === 'number' &&
            Number.isInteger(target.windowIndex) &&
            target.windowIndex >= 0
        ) {
            return { kind: 'window', app, windowIndex: target.windowIndex };
        }
        return { kind: 'window', app };
    }
    const displayId =
        typeof target.displayId === 'string' && target.displayId.trim()
            ? target.displayId.trim()
            : undefined;
    return displayId ? { kind: 'display', displayId } : { kind: 'display' };
}

export function computerStreamTargetKey(target: ComputerStreamTarget | null | undefined): string {
    return encodeComputerStreamTargetKey(normalizeComputerStreamTarget(target));
}

export function computerStreamTargetsEqual(
    a: ComputerStreamTarget | null | undefined,
    b: ComputerStreamTarget | null | undefined,
): boolean {
    return computerStreamTargetKey(a) === computerStreamTargetKey(b);
}

export function isComputerDisplayTarget(
    target: ComputerStreamTarget | null | undefined,
): target is Extract<ComputerStreamTarget, { kind: 'display' }> {
    return !target || target.kind === 'display';
}

export function isComputerWindowTarget(
    target: ComputerStreamTarget | null | undefined,
): target is Extract<ComputerStreamTarget, { kind: 'window' }> {
    return Boolean(target && target.kind === 'window');
}

export function buildComputerWindowTarget(
    app: string,
    window?: Pick<ComputerWindowListWindow, 'id' | 'index' | 'title'> | null,
): ComputerStreamTarget | null {
    const trimmedApp = typeof app === 'string' ? app.trim() : '';
    if (!trimmedApp) {
        return null;
    }
    if (window?.id !== null && window?.id !== undefined && String(window.id).trim()) {
        return { kind: 'window', app: trimmedApp, windowId: String(window.id).trim() };
    }
    if (
        typeof window?.index === 'number' &&
        Number.isInteger(window.index) &&
        window.index >= 0
    ) {
        return { kind: 'window', app: trimmedApp, windowIndex: window.index };
    }
    return { kind: 'window', app: trimmedApp };
}

export interface ComputerTargetDisplayOptions {
    /** Localized label for the full-screen target. */
    displayLabel?: string;
    /** Optional app display name override keyed by selector. */
    appNames?: Readonly<Record<string, string>>;
    /** Optional resolved window title for the currently selected target. */
    windowTitle?: string | null;
    /** Localized fallback label for an unselected window target. */
    windowLabel?: string;
}

export function formatComputerTargetLabel(
    target: ComputerStreamTarget | null | undefined,
    options?: ComputerTargetDisplayOptions,
): string {
    const normalized = normalizeComputerStreamTarget(target);
    if (normalized.kind === 'display') {
        return options?.displayLabel ?? 'Full screen';
    }
    const appLabel = options?.appNames?.[normalized.app] ?? normalized.app;
    const windowTitle = options?.windowTitle?.trim();
    if (windowTitle) {
        return `${appLabel} · ${windowTitle}`;
    }
    if (normalized.windowId || normalized.windowIndex !== undefined) {
        return options?.windowLabel ? `${appLabel} · ${options.windowLabel}` : appLabel;
    }
    return options?.windowLabel ? `${appLabel} · ${options.windowLabel}` : appLabel;
}

export interface ComputerWindowDisplay {
    id: string | null;
    index: number;
    title: string;
    subtitle: string;
    isMinimized: boolean;
    width: number;
    height: number;
}

export function formatComputerWindowSubtitle(
    window: Pick<ComputerWindowListWindow, 'width' | 'height' | 'isMinimized'>,
): string {
    const parts: string[] = [];
    if (window.width > 0 && window.height > 0) {
        parts.push(`${Math.round(window.width)}×${Math.round(window.height)}`);
    }
    if (window.isMinimized) {
        parts.push('Minimized');
    }
    return parts.join(' · ');
}

export function describeComputerWindow(
    window: ComputerWindowListWindow,
    untitledLabel = 'Untitled window',
): ComputerWindowDisplay {
    const title = window.title?.trim() || untitledLabel;
    return {
        id: window.id !== null && window.id !== undefined ? String(window.id) : null,
        index: window.index,
        title,
        subtitle: formatComputerWindowSubtitle(window),
        isMinimized: Boolean(window.isMinimized),
        width: window.width,
        height: window.height,
    };
}

export function mapWireComputerListedApp(app: ComputerListedApp): ComputerListedApp {
    return {
        ...app,
        name: app.name.trim(),
        bundleId: app.bundleId ?? null,
        isRunning: app.isRunning ?? true,
    };
}

// ─── Doctor & Permission Display Helpers ──────────────────────

export const COMPUTER_PERMISSION_LABEL_KEYS: Record<ComputerPermissionId, string> = {
    accessibility: 'computerPanel.permissionAccessibility',
    screenshots: 'computerPanel.permissionScreenRecording',
};

export function computerPermissionLabelKey(id: ComputerPermissionId): string {
    return COMPUTER_PERMISSION_LABEL_KEYS[id];
}

export interface ComputerPermissionDisplay {
    id: ComputerPermissionId;
    status: ComputerPermissionStatus;
    detail?: string;
    granted: boolean;
    missing: boolean;
    labelKey: string;
}

function toPermissionDisplay(
    id: ComputerPermissionId,
    state: ComputerPermissionState | null | undefined,
): ComputerPermissionDisplay {
    const status = state?.status ?? 'unknown';
    return {
        id,
        status,
        detail: state?.detail,
        granted: status === 'granted',
        missing: status === 'not-granted',
        labelKey: computerPermissionLabelKey(id),
    };
}

export function getComputerPermissionState(
    report: ComputerDoctorReport | null | undefined,
    id: ComputerPermissionId,
): ComputerPermissionState | null {
    if (!report) {
        return null;
    }
    return id === 'accessibility' ? report.accessibility : report.screenRecording;
}

export function getComputerDoctorPermissionStates(
    report: ComputerDoctorReport | null | undefined,
): ComputerPermissionDisplay[] {
    if (!report) {
        return [];
    }
    return [
        toPermissionDisplay('accessibility', report.accessibility),
        toPermissionDisplay('screenshots', report.screenRecording),
    ];
}

export function isComputerPermissionGranted(
    report: ComputerDoctorReport | null | undefined,
    id: ComputerPermissionId,
): boolean {
    return getComputerPermissionState(report, id)?.status === 'granted';
}

export function isComputerPermissionMissing(
    report: ComputerDoctorReport | null | undefined,
    id: ComputerPermissionId,
): boolean {
    return getComputerPermissionState(report, id)?.status === 'not-granted';
}

export interface ComputerDoctorSummary {
    ok: boolean;
    missing: string[];
    recommendations: string[];
    permissions: ComputerPermissionDisplay[];
    missingPermissions: ComputerPermissionDisplay[];
    hasPermissionIssues: boolean;
    hasIssues: boolean;
}

/**
 * Summarizes a doctor report for the workbench diagnostics guide. Returns an empty, non-issue
 * summary when no report has been loaded yet.
 */
export function summarizeComputerDoctor(
    report: ComputerDoctorReport | null | undefined,
): ComputerDoctorSummary {
    if (!report) {
        return {
            ok: false,
            missing: [],
            recommendations: [],
            permissions: [],
            missingPermissions: [],
            hasPermissionIssues: false,
            hasIssues: false,
        };
    }
    const permissions = getComputerDoctorPermissionStates(report);
    const missingPermissions = permissions.filter((item) => item.missing);
    const hasPermissionIssues = permissions.some((item) => !item.granted && item.status !== 'unsupported');
    const hasIssues =
        !report.ok ||
        report.missing.length > 0 ||
        missingPermissions.length > 0 ||
        !report.helper.available ||
        hasPermissionIssues;
    return {
        ok: report.ok,
        missing: [...report.missing],
        recommendations: [...report.recommendations],
        permissions,
        missingPermissions,
        hasPermissionIssues,
        hasIssues,
    };
}

export function computerDoctorNeedsSetup(
    report: ComputerDoctorReport | null | undefined,
): boolean {
    return summarizeComputerDoctor(report).hasIssues;
}

export function describeComputerCapabilities(
    capabilities: ComputerCapabilities | null | undefined,
): {
    platform: string;
    provider: string;
    supportsBackground: boolean;
    hasDirectStream: boolean;
    supportsWebRtc: boolean;
} | null {
    if (!capabilities) {
        return null;
    }
    return {
        platform: capabilities.platform,
        provider: `${capabilities.provider} ${capabilities.providerVersion}`.trim(),
        supportsBackground: Boolean(
            capabilities.supports.input?.background ||
            (capabilities.supports.actions.click && capabilities.supports.actions.typeText),
        ),
        hasDirectStream: Boolean(
            capabilities.directStream &&
            (capabilities.directStream.urls.length > 0 || capabilities.directStream.webrtc),
        ),
        supportsWebRtc: capabilities.directStream?.webrtc === true,
    };
}

// ─── Shortcut Helper ──────────────────────────────────────────

export function isMacLikeWebPlatform(): boolean {
    if (typeof navigator === 'undefined') {
        return false;
    }
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const platform = [nav.userAgentData?.platform, navigator.platform, navigator.userAgent]
        .filter(Boolean)
        .join(' ');
    return /Mac|iPhone|iPad/i.test(platform);
}
