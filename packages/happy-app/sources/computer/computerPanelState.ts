import { create } from 'zustand';
import {
    COMPUTER_SCREENSHOT_MIME_TYPES,
    parseComputerStreamTargetKey,
    type ComputerCaptureEngine,
    type ComputerDoctorReport,
    type ComputerListedApp,
    type ComputerListWindowsResponse,
    type ComputerPermissionsResponse,
    type ComputerScreenshotRequest,
    type ComputerStreamCodec,
    type ComputerStreamDeliveryMode,
    type ComputerStreamQualityPreset,
    type ComputerStreamTarget,
    type ComputerWindowListWindow,
} from 'happy-wire';
import { storage, useLocalSetting } from '@/sync/storage';
import { t } from '@/text';
import type { Machine } from '@/sync/storageTypes';
import {
    ComputerControlRpcError,
    computerCapabilities,
    computerDoctor,
    computerListApps,
    computerListWindows,
    computerScreenshot,
    requestComputerPermissions,
    sendComputerInput,
    type ComputerStreamRoute,
    type ComputerStreamRouteDetail,
} from './computerClient';
import {
    buildComputerWindowTarget,
    COMPUTER_QUALITY_SPECS,
    computerStreamTargetKey,
    DEFAULT_COMPUTER_STREAM_TARGET,
    mapWireComputerListedApp,
    normalizeComputerStreamTarget,
    type ComputerCapabilities,
    type ComputerScreenshotPreview,
    type ComputerSessionStatus,
} from './computerTypes';
import { DESKTOP_DEVICE_ID } from '@/emulator/emulatorTypes';
import { base64ToUint8Array } from './computerVideoCodec';

export const COMPUTER_PANEL_DEFAULT_WIDTH = 640;
export const DEFAULT_ACTION_NOTICE_DURATION_MS = 3000;
export const QUALITY_SWITCH_RENDER_TIMEOUT_MS = 3500;

export function computerSessionKey(machineId: string, targetKey: string): string {
    return `${machineId}:${targetKey}`;
}

export function computerWindowsKey(machineId: string, app: string): string {
    return `${machineId}:${app}`;
}

export function inferMachinePlatform(machine?: Machine | null): 'darwin' | 'linux' | 'win32' {
    const raw = (machine?.metadata?.platform ?? '').toLowerCase();
    if (raw.includes('darwin') || raw.includes('mac')) return 'darwin';
    if (raw.includes('win')) return 'win32';
    return 'linux';
}

export function machineDisplayName(machine: Machine): string {
    return machine.metadata?.displayName || machine.metadata?.host || machine.id;
}

export type ComputerActionNoticeTone = 'info' | 'warn' | 'error';
export type ComputerActionNoticeKind =
    | 'screenshot-failed'
    | 'doctor-failed'
    | 'apps-failed'
    | 'windows-failed'
    | 'input-failed'
    | 'stream-error'
    | 'permissions-opened'
    | 'permissions-already-granted'
    | 'permissions-open-failed';

export interface ComputerActionNotice {
    id: number;
    tone: ComputerActionNoticeTone;
    kind: ComputerActionNoticeKind;
    detail?: string;
}

export type { ComputerSessionStatus };

export interface ComputerStreamSession {
    machineId: string;
    targetKey: string;
    target: ComputerStreamTarget;
    status: ComputerSessionStatus;
    statusDetail: string;
    quality: ComputerStreamQualityPreset;
    qualitySwitchSeq?: number;
    qualitySwitchRpcCompleted?: boolean;
    route?: ComputerStreamRoute;
    routeDetail?: ComputerStreamRouteDetail;
    errorMessage?: string;
    width?: number;
    height?: number;
    scale?: number;
    codec?: ComputerStreamCodec;
    captureEngine?: ComputerCaptureEngine;
    deliveryMode?: ComputerStreamDeliveryMode;
}

export interface ComputerStreamInfo {
    width?: number;
    height?: number;
    scale?: number;
    codec?: ComputerStreamCodec;
    captureEngine?: ComputerCaptureEngine;
    deliveryMode?: ComputerStreamDeliveryMode;
}

interface ComputerRuntimeState {
    capabilitiesByMachine: Record<string, ComputerCapabilities | null>;
    doctorByMachine: Record<string, ComputerDoctorReport | null>;
    loadingDoctorByMachine: Record<string, boolean>;
    doctorErrorByMachine: Record<string, string | null>;
    openingPermissionsByMachine: Record<string, boolean>;
    appsByMachine: Record<string, ComputerListedApp[]>;
    loadingAppsByMachine: Record<string, boolean>;
    appsErrorByMachine: Record<string, string | null>;
    windowsByAppKey: Record<string, ComputerWindowListWindow[]>;
    loadingWindowsByAppKey: Record<string, boolean>;
    windowsErrorByAppKey: Record<string, string | null>;
    sessionsByTarget: Record<string, ComputerStreamSession>;
    latestScreenshot: ComputerScreenshotPreview | null;
    capturingScreenshot: boolean;
    actionNotice: ComputerActionNotice | null;
}

let actionSeq = 1;
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${actionSeq++}`;

let noticeSeq = 1;
let actionNoticeTimer: ReturnType<typeof setTimeout> | null = null;

let qualitySwitchSeqCounter = 0;
const pendingQualitySwitchTimerByTarget = new Map<string, ReturnType<typeof setTimeout>>();

function clearQualitySwitchTimer(key: string): void {
    const timer = pendingQualitySwitchTimerByTarget.get(key);
    if (timer !== undefined) {
        clearTimeout(timer);
        pendingQualitySwitchTimerByTarget.delete(key);
    }
}

const refreshAppsSeqByMachine = new Map<string, number>();
const refreshWindowsSeqByAppKey = new Map<string, number>();
const refreshDoctorSeqByMachine = new Map<string, number>();

function errorMessageOf(error: unknown, fallback: string): string {
    if (error instanceof ComputerControlRpcError) {
        return error.message || fallback;
    }
    if (error instanceof Error) {
        return error.message || fallback;
    }
    return fallback;
}

function normalizeTargetPreference(
    target: ComputerStreamTarget,
): {
    kind: 'display' | 'window';
    displayId?: string;
    app?: string;
    windowId?: string;
    windowIndex?: number;
} {
    const normalized = normalizeComputerStreamTarget(target);
    if (normalized.kind === 'display') {
        return normalized.displayId
            ? { kind: 'display', displayId: normalized.displayId }
            : { kind: 'display' };
    }
    return {
        kind: 'window',
        app: normalized.app,
        ...(normalized.windowId ? { windowId: normalized.windowId } : {}),
        ...(normalized.windowIndex !== undefined
            ? { windowIndex: normalized.windowIndex }
            : {}),
    };
}

export function getComputerTargetForMachine(machineId: string): ComputerStreamTarget {
    const map = storage.getState().localSettings.computerTargetByMachine ?? {};
    return normalizeComputerStreamTarget(map[machineId] as ComputerStreamTarget | undefined);
}

export function getComputerQualityForMachine(machineId: string): ComputerStreamQualityPreset {
    return (
        storage.getState().localSettings.computerQualityByMachine?.[machineId] ?? 'smooth'
    );
}

export function getComputerForegroundMode(machineId: string): boolean {
    return Boolean(storage.getState().localSettings.computerForegroundByMachine?.[machineId]);
}

export function setComputerForegroundMode(machineId: string, enabled: boolean): void {
    const current = storage.getState().localSettings.computerForegroundByMachine ?? {};
    if (Boolean(current[machineId]) === enabled) {
        return;
    }
    storage.getState().applyLocalSettings({
        computerForegroundByMachine: {
            ...current,
            [machineId]: enabled,
        },
    });
}

export function toggleComputerForegroundMode(machineId: string): boolean {
    const next = !getComputerForegroundMode(machineId);
    setComputerForegroundMode(machineId, next);
    return next;
}

export const useComputerRuntime = create<ComputerRuntimeState>(() => ({
    capabilitiesByMachine: {},
    doctorByMachine: {},
    loadingDoctorByMachine: {},
    doctorErrorByMachine: {},
    openingPermissionsByMachine: {},
    appsByMachine: {},
    loadingAppsByMachine: {},
    appsErrorByMachine: {},
    windowsByAppKey: {},
    loadingWindowsByAppKey: {},
    windowsErrorByAppKey: {},
    sessionsByTarget: {},
    latestScreenshot: null,
    capturingScreenshot: false,
    actionNotice: null,
}));

export function showComputerNotice(
    notice: Omit<ComputerActionNotice, 'id'>,
    durationMs = DEFAULT_ACTION_NOTICE_DURATION_MS,
): number {
    if (actionNoticeTimer !== null) {
        clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
    }
    const id = noticeSeq++;
    useComputerRuntime.setState({
        actionNotice: {
            id,
            ...notice,
        },
    });
    if (durationMs > 0) {
        actionNoticeTimer = setTimeout(() => {
            actionNoticeTimer = null;
            useComputerRuntime.setState((state) =>
                state.actionNotice?.id === id ? { actionNotice: null } : state,
            );
        }, durationMs);
    }
    return id;
}

export function dismissComputerNotice(): void {
    if (actionNoticeTimer !== null) {
        clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
    }
    if (useComputerRuntime.getState().actionNotice !== null) {
        useComputerRuntime.setState({ actionNotice: null });
    }
}

export function useComputerPanelOpen(): boolean {
    const workbenchOpen = useLocalSetting('emulatorPanelOpen');
    const selectedMachineId = useLocalSetting('emulatorSelectedMachineId');
    const activeDeviceByMachine = useLocalSetting('emulatorActiveDeviceByMachine');
    if (!workbenchOpen) {
        return false;
    }
    if (selectedMachineId) {
        return activeDeviceByMachine[selectedMachineId] === DESKTOP_DEVICE_ID;
    }
    return Object.values(activeDeviceByMachine).some((id) => id === DESKTOP_DEVICE_ID);
}

function isDesktopActiveInWorkbench(): boolean {
    const state = storage.getState();
    if (!state.localSettings.emulatorPanelOpen) {
        return false;
    }
    const resolved = resolveSelectedMachine(
        state.localSettings.emulatorSelectedMachineId ?? state.localSettings.computerSelectedMachineId,
        state.machines,
    );
    const machineId =
        state.localSettings.emulatorSelectedMachineId ??
        resolved?.id ??
        state.localSettings.computerSelectedMachineId;
    if (!machineId) {
        return false;
    }
    return state.localSettings.emulatorActiveDeviceByMachine[machineId] === DESKTOP_DEVICE_ID;
}

export function setComputerPanelOpen(open: boolean): void {
    const state = storage.getState();
    const delta: Partial<typeof state.localSettings> = {};
    if (open) {
        const resolved = resolveSelectedMachine(
            state.localSettings.computerSelectedMachineId ?? state.localSettings.emulatorSelectedMachineId,
            state.machines,
        );
        const machineId =
            state.localSettings.computerSelectedMachineId ??
            state.localSettings.emulatorSelectedMachineId ??
            resolved?.id ??
            null;
        if (!state.localSettings.emulatorPanelOpen) {
            delta.emulatorPanelOpen = true;
        }
        if (machineId) {
            if (state.localSettings.emulatorSelectedMachineId !== machineId) {
                delta.emulatorSelectedMachineId = machineId;
            }
            if (state.localSettings.emulatorActiveDeviceByMachine[machineId] !== DESKTOP_DEVICE_ID) {
                delta.emulatorActiveDeviceByMachine = {
                    ...state.localSettings.emulatorActiveDeviceByMachine,
                    [machineId]: DESKTOP_DEVICE_ID,
                };
            }
        }
        if (!state.localSettings.computerPanelOpen) {
            delta.computerPanelOpen = true;
        }
    } else {
        if (state.localSettings.emulatorPanelOpen) {
            delta.emulatorPanelOpen = false;
        }
        if (state.localSettings.computerPanelOpen) {
            delta.computerPanelOpen = false;
        }
    }
    if (Object.keys(delta).length > 0) {
        state.applyLocalSettings(delta);
    }
}

export function toggleComputerPanel(): void {
    setComputerPanelOpen(!isDesktopActiveInWorkbench());
}

/**
 * Resolves which machine the global computer workbench should display:
 * 1. User's persisted `selectedMachineId` if it exists in `machines`.
 * 2. Otherwise the first online (`active !== false`) machine.
 * 3. Otherwise the first machine in the map, or `null` if none exist.
 */
export function resolveSelectedMachine(
    selectedMachineId: string | null,
    machines: Record<string, Machine>,
): Machine | null {
    if (selectedMachineId && machines[selectedMachineId]) {
        return machines[selectedMachineId];
    }
    const allMachines = Object.values(machines);
    return allMachines.find((m) => m.active !== false) ?? allMachines[0] ?? null;
}

export const resolveSelectedComputerMachine = resolveSelectedMachine;

export function selectComputerMachine(machineId: string | null): void {
    const previousMachineId = storage.getState().localSettings.computerSelectedMachineId;
    if (previousMachineId !== machineId) {
        storage.getState().applyLocalSettings({ computerSelectedMachineId: machineId });
        if (previousMachineId) {
            removeComputerSession(previousMachineId);
        }
        dismissComputerNotice();
    }
}

export function openComputerPanel(preferredMachineId?: string | null): void {
    if (preferredMachineId) {
        const state = storage.getState();
        const currentSelectedId = state.localSettings.computerSelectedMachineId;
        const resolvedMachine = resolveSelectedMachine(currentSelectedId, state.machines);
        const effectiveMachineId = currentSelectedId
            ? (state.machines[currentSelectedId] || Object.keys(state.machines).length === 0
                ? currentSelectedId
                : resolvedMachine?.id ?? null)
            : resolvedMachine?.id ?? null;

        const hasActiveSession = effectiveMachineId
            ? Object.values(useComputerRuntime.getState().sessionsByTarget).some(
                (session) =>
                    session.machineId === effectiveMachineId &&
                    session.status !== 'error' &&
                    session.status !== 'disconnected',
            )
            : false;

        if (!hasActiveSession) {
            selectComputerMachine(preferredMachineId);
        }
    }
    setComputerPanelOpen(true);
}

// ─── Machine Discovery / Diagnostics / Apps / Windows ─────────

function isMachineOnline(machineId: string): boolean {
    const machine = storage.getState().machines[machineId];
    return Boolean(machine && machine.active !== false);
}

export async function refreshComputerCapabilities(
    machineId: string,
): Promise<ComputerCapabilities | null> {
    if (!isMachineOnline(machineId)) {
        return null;
    }
    try {
        const capabilities = await computerCapabilities(machineId);
        useComputerRuntime.setState((state) => ({
            capabilitiesByMachine: {
                ...state.capabilitiesByMachine,
                [machineId]: capabilities,
            },
        }));
        return capabilities;
    } catch {
        return null;
    }
}

export async function refreshComputerDoctor(
    machineId: string,
): Promise<ComputerDoctorReport | null> {
    if (!isMachineOnline(machineId)) {
        useComputerRuntime.setState((state) => ({
            loadingDoctorByMachine: { ...state.loadingDoctorByMachine, [machineId]: false },
            doctorErrorByMachine: { ...state.doctorErrorByMachine, [machineId]: null },
        }));
        return null;
    }

    const seq = (refreshDoctorSeqByMachine.get(machineId) ?? 0) + 1;
    refreshDoctorSeqByMachine.set(machineId, seq);

    useComputerRuntime.setState((state) => ({
        loadingDoctorByMachine: { ...state.loadingDoctorByMachine, [machineId]: true },
        doctorErrorByMachine: { ...state.doctorErrorByMachine, [machineId]: null },
        actionNotice: state.actionNotice?.kind === 'doctor-failed' ? null : state.actionNotice,
    }));

    try {
        const report = await computerDoctor(machineId);
        if (refreshDoctorSeqByMachine.get(machineId) !== seq) {
            return null;
        }
        useComputerRuntime.setState((state) => ({
            doctorByMachine: {
                ...state.doctorByMachine,
                [machineId]: report,
            },
            loadingDoctorByMachine: {
                ...state.loadingDoctorByMachine,
                [machineId]: false,
            },
            doctorErrorByMachine: {
                ...state.doctorErrorByMachine,
                [machineId]: null,
            },
        }));
        return report;
    } catch (error) {
        if (refreshDoctorSeqByMachine.get(machineId) !== seq) {
            return null;
        }
        const detail = errorMessageOf(error, t('computerPanel.doctorCheckError'));
        useComputerRuntime.setState((state) => ({
            loadingDoctorByMachine: {
                ...state.loadingDoctorByMachine,
                [machineId]: false,
            },
            doctorErrorByMachine: {
                ...state.doctorErrorByMachine,
                [machineId]: detail,
            },
        }));
        showComputerNotice({ tone: 'error', kind: 'doctor-failed', detail });
        return null;
    }
}

export async function openComputerPermissionsWindow(
    machineId: string,
    options?: {
        permission?: 'accessibility' | 'screenshots';
        locale?: string;
    },
): Promise<ComputerPermissionsResponse | null> {
    if (!isMachineOnline(machineId)) {
        return null;
    }
    if (useComputerRuntime.getState().openingPermissionsByMachine[machineId]) {
        return null;
    }

    useComputerRuntime.setState((state) => ({
        openingPermissionsByMachine: {
            ...state.openingPermissionsByMachine,
            [machineId]: true,
        },
    }));

    try {
        const result = await requestComputerPermissions(machineId, options);
        if (result.alreadyGranted) {
            showComputerNotice({
                tone: 'info',
                kind: 'permissions-already-granted',
                detail: result.message || undefined,
            });
            void refreshComputerDoctor(machineId);
        } else if (result.opened) {
            showComputerNotice(
                {
                    tone: 'info',
                    kind: 'permissions-opened',
                    detail: result.message || undefined,
                },
                5000,
            );
        } else {
            showComputerNotice(
                {
                    tone: 'warn',
                    kind: 'permissions-open-failed',
                    detail: result.message || undefined,
                },
                5000,
            );
        }
        return result;
    } catch (error) {
        const detail = errorMessageOf(error, t('computerPanel.permissionsOpenFailedNotice'));
        showComputerNotice(
            {
                tone: 'error',
                kind: 'permissions-open-failed',
                detail,
            },
            5000,
        );
        return null;
    } finally {
        useComputerRuntime.setState((state) => ({
            openingPermissionsByMachine: {
                ...state.openingPermissionsByMachine,
                [machineId]: false,
            },
        }));
    }
}

export async function refreshComputerApps(
    machineId: string,
    options?: {
        query?: string;
        includeSystem?: boolean;
        refresh?: boolean;
    },
): Promise<ComputerListedApp[] | null> {
    if (!isMachineOnline(machineId)) {
        useComputerRuntime.setState((state) => ({
            loadingAppsByMachine: { ...state.loadingAppsByMachine, [machineId]: false },
            appsErrorByMachine: { ...state.appsErrorByMachine, [machineId]: null },
        }));
        return null;
    }

    const seq = (refreshAppsSeqByMachine.get(machineId) ?? 0) + 1;
    refreshAppsSeqByMachine.set(machineId, seq);

    useComputerRuntime.setState((state) => ({
        loadingAppsByMachine: { ...state.loadingAppsByMachine, [machineId]: true },
        appsErrorByMachine: { ...state.appsErrorByMachine, [machineId]: null },
    }));

    try {
        const response = await computerListApps(machineId, {
            includeSystem: options?.includeSystem ?? false,
            ...(options?.query ? { query: options.query } : {}),
        });
        if (refreshAppsSeqByMachine.get(machineId) !== seq) {
            return null;
        }
        const apps = (response.apps ?? []).map((app) => mapWireComputerListedApp(app));
        useComputerRuntime.setState((state) => ({
            appsByMachine: {
                ...state.appsByMachine,
                [machineId]: apps,
            },
            loadingAppsByMachine: {
                ...state.loadingAppsByMachine,
                [machineId]: false,
            },
            appsErrorByMachine: {
                ...state.appsErrorByMachine,
                [machineId]: null,
            },
        }));
        return apps;
    } catch (error) {
        if (refreshAppsSeqByMachine.get(machineId) !== seq) {
            return null;
        }
        const detail = errorMessageOf(error, t('computerPanel.appsLoadFailed'));
        useComputerRuntime.setState((state) => ({
            loadingAppsByMachine: {
                ...state.loadingAppsByMachine,
                [machineId]: false,
            },
            appsErrorByMachine: {
                ...state.appsErrorByMachine,
                [machineId]: detail,
            },
        }));
        showComputerNotice({ tone: 'error', kind: 'apps-failed', detail });
        return null;
    }
}

function normalizeWireWindow(
    window: ComputerWindowListWindow,
    fallbackIndex: number,
): ComputerWindowListWindow {
    const rawId = window.id as string | number | null | undefined;
    return {
        ...window,
        id: rawId !== null && rawId !== undefined ? String(rawId) : null,
        index:
            typeof window.index === 'number' && Number.isInteger(window.index) && window.index >= 0
                ? window.index
                : fallbackIndex,
        title: typeof window.title === 'string' ? window.title : '',
        width: typeof window.width === 'number' && window.width >= 0 ? window.width : 0,
        height: typeof window.height === 'number' && window.height >= 0 ? window.height : 0,
    };
}

export async function refreshComputerWindows(
    machineId: string,
    app: string,
    options?: {
        includeMinimized?: boolean;
    },
): Promise<ComputerListWindowsResponse | null> {
    const trimmedApp = typeof app === 'string' ? app.trim() : '';
    if (!trimmedApp) {
        return null;
    }
    const appKey = computerWindowsKey(machineId, trimmedApp);
    if (!isMachineOnline(machineId)) {
        useComputerRuntime.setState((state) => ({
            loadingWindowsByAppKey: { ...state.loadingWindowsByAppKey, [appKey]: false },
            windowsErrorByAppKey: { ...state.windowsErrorByAppKey, [appKey]: null },
        }));
        return null;
    }

    const seq = (refreshWindowsSeqByAppKey.get(appKey) ?? 0) + 1;
    refreshWindowsSeqByAppKey.set(appKey, seq);

    useComputerRuntime.setState((state) => ({
        loadingWindowsByAppKey: { ...state.loadingWindowsByAppKey, [appKey]: true },
        windowsErrorByAppKey: { ...state.windowsErrorByAppKey, [appKey]: null },
    }));

    try {
        const response = await computerListWindows(machineId, {
            app: trimmedApp,
            includeMinimized: options?.includeMinimized ?? true,
        });
        if (refreshWindowsSeqByAppKey.get(appKey) !== seq) {
            return null;
        }
        const windows = (response.windows ?? []).map((window, index) =>
            normalizeWireWindow(window, index),
        );
        useComputerRuntime.setState((state) => ({
            windowsByAppKey: {
                ...state.windowsByAppKey,
                [appKey]: windows,
            },
            loadingWindowsByAppKey: {
                ...state.loadingWindowsByAppKey,
                [appKey]: false,
            },
            windowsErrorByAppKey: {
                ...state.windowsErrorByAppKey,
                [appKey]: null,
            },
        }));
        return { ...response, windows };
    } catch (error) {
        if (refreshWindowsSeqByAppKey.get(appKey) !== seq) {
            return null;
        }
        const detail = errorMessageOf(error, t('computerPanel.windowsLoadFailed'));
        useComputerRuntime.setState((state) => ({
            loadingWindowsByAppKey: {
                ...state.loadingWindowsByAppKey,
                [appKey]: false,
            },
            windowsErrorByAppKey: {
                ...state.windowsErrorByAppKey,
                [appKey]: detail,
            },
        }));
        showComputerNotice({ tone: 'error', kind: 'windows-failed', detail });
        return null;
    }
}

export function refreshComputerWindowsForTarget(
    machineId: string,
    target?: ComputerStreamTarget | null,
): Promise<ComputerListWindowsResponse | ComputerListedApp[] | null> {
    const resolved = target ?? getComputerTargetForMachine(machineId);
    if (resolved.kind === 'window') {
        return refreshComputerWindows(machineId, resolved.app);
    }
    return refreshComputerApps(machineId);
}

// ─── Target & Quality Selection ───────────────────────────────

export function selectComputerTarget(machineId: string, target: ComputerStreamTarget): void {
    const normalized = normalizeComputerStreamTarget(target);
    const currentMap = storage.getState().localSettings.computerTargetByMachine ?? {};
    const nextPreference = normalizeTargetPreference(normalized);
    const current = currentMap[machineId];
    if (current && computerStreamTargetKey(current as ComputerStreamTarget) === computerStreamTargetKey(normalized)) {
        return;
    }
    if (current) {
        const previousTargetKey = computerStreamTargetKey(current as ComputerStreamTarget);
        if (previousTargetKey !== computerStreamTargetKey(normalized)) {
            removeComputerSession(machineId, previousTargetKey);
        }
    }
    storage.getState().applyLocalSettings({
        computerTargetByMachine: {
            ...currentMap,
            [machineId]: nextPreference,
        },
    });
    dismissComputerNotice();
}

export const setComputerTarget = selectComputerTarget;

export function selectComputerDisplayTarget(machineId: string): void {
    selectComputerTarget(machineId, { ...DEFAULT_COMPUTER_STREAM_TARGET });
}

export function selectComputerWindowTarget(
    machineId: string,
    app: string,
    window?: Pick<ComputerWindowListWindow, 'id' | 'index' | 'title'> | null,
): void {
    const target = buildComputerWindowTarget(app, window);
    if (!target) {
        return;
    }
    selectComputerTarget(machineId, target);
}

export function setComputerQuality(
    machineId: string,
    preset: ComputerStreamQualityPreset,
    target?: ComputerStreamTarget | null,
): void {
    const currentMap = storage.getState().localSettings.computerQualityByMachine ?? {};
    if (currentMap[machineId] !== preset) {
        storage.getState().applyLocalSettings({
            computerQualityByMachine: {
                ...currentMap,
                [machineId]: preset,
            },
        });
    }

    const resolvedTarget = target ?? getComputerTargetForMachine(machineId);
    const targetKey = computerStreamTargetKey(resolvedTarget);
    const key = computerSessionKey(machineId, targetKey);
    const currentSession = useComputerRuntime.getState().sessionsByTarget[key];
    if (!currentSession) {
        return;
    }
    if (
        currentSession.status === 'error' ||
        currentSession.status === 'connecting' ||
        currentSession.status === 'disconnected'
    ) {
        useComputerRuntime.setState((state) => {
            const targetSession = state.sessionsByTarget[key];
            if (!targetSession) return state;
            if (
                targetSession.status !== 'connecting' &&
                targetSession.status !== 'error' &&
                targetSession.status !== 'disconnected'
            ) {
                return state;
            }
            return {
                sessionsByTarget: {
                    ...state.sessionsByTarget,
                    [key]: {
                        ...targetSession,
                        quality: preset,
                    },
                },
            };
        });
        return;
    }
    if (currentSession.status === 'switching-quality' && currentSession.quality === preset) {
        return;
    }

    const seq = ++qualitySwitchSeqCounter;
    clearQualitySwitchTimer(key);
    const spec = COMPUTER_QUALITY_SPECS[preset];
    useComputerRuntime.setState((state) => {
        const targetSession = state.sessionsByTarget[key];
        if (!targetSession) return state;
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    ...targetSession,
                    status: 'switching-quality',
                    statusDetail: spec.specLabel,
                    quality: preset,
                    qualitySwitchSeq: seq,
                    qualitySwitchRpcCompleted: true,
                },
            },
        };
    });
    const timer = setTimeout(() => {
        pendingQualitySwitchTimerByTarget.delete(key);
        completeComputerQualitySwitch(machineId, targetKey, seq);
    }, QUALITY_SWITCH_RENDER_TIMEOUT_MS);
    pendingQualitySwitchTimerByTarget.set(key, timer);
}

export function completeComputerQualitySwitch(
    machineId: string,
    targetKey: string,
    expectedSeq?: number,
): void {
    const key = computerSessionKey(machineId, targetKey);
    const current = useComputerRuntime.getState().sessionsByTarget[key];
    if (!current || current.status !== 'switching-quality') {
        clearQualitySwitchTimer(key);
        return;
    }
    if (expectedSeq !== undefined && current.qualitySwitchSeq !== expectedSeq) {
        return;
    }
    clearQualitySwitchTimer(key);
    useComputerRuntime.setState((state) => {
        const target = state.sessionsByTarget[key];
        if (!target || target.status !== 'switching-quality') return state;
        if (expectedSeq !== undefined && target.qualitySwitchSeq !== expectedSeq) return state;
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    ...target,
                    status: 'connected',
                    statusDetail: '',
                    qualitySwitchSeq: undefined,
                    qualitySwitchRpcCompleted: undefined,
                },
            },
        };
    });
}

// ─── Stream Session Lifecycle ─────────────────────────────────

export function startComputerSession(
    machineId: string,
    target: ComputerStreamTarget,
    quality: ComputerStreamQualityPreset = getComputerQualityForMachine(machineId),
): string {
    const normalized = normalizeComputerStreamTarget(target);
    const targetKey = computerStreamTargetKey(normalized);
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = state.sessionsByTarget[key];
        if (existing) {
            if (existing.status === 'error' || existing.status === 'disconnected') {
                return {
                    sessionsByTarget: {
                        ...state.sessionsByTarget,
                        [key]: {
                            ...existing,
                            target: normalized,
                            quality,
                            status: 'connecting',
                            statusDetail: '',
                            errorMessage: undefined,
                            route: undefined,
                            routeDetail: undefined,
                            qualitySwitchSeq: undefined,
                            qualitySwitchRpcCompleted: undefined,
                        },
                    },
                };
            }
            return state;
        }
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    machineId,
                    targetKey,
                    target: normalized,
                    status: 'connecting',
                    statusDetail: '',
                    quality,
                },
            },
        };
    });
    return key;
}

export function restartComputerSession(
    machineId: string,
    target: ComputerStreamTarget,
    quality: ComputerStreamQualityPreset = getComputerQualityForMachine(machineId),
): void {
    const normalized = normalizeComputerStreamTarget(target);
    const targetKey = computerStreamTargetKey(normalized);
    const key = computerSessionKey(machineId, targetKey);
    clearQualitySwitchTimer(key);
    useComputerRuntime.setState((state) => ({
        sessionsByTarget: {
            ...state.sessionsByTarget,
            [key]: {
                machineId,
                targetKey,
                target: normalized,
                status: 'connecting',
                statusDetail: '',
                quality,
            },
        },
    }));
}

/**
 * Stops one target session (or all sessions for a machine when `targetKey` is omitted)
 * and marks it `disconnected` so sidebar/rail connected indicators turn off.
 */
export function stopComputerSession(
    machineId: string,
    targetKey?: string,
    options?: { preserveError?: boolean },
): void {
    const keys: string[] = [];
    if (targetKey !== undefined) {
        keys.push(computerSessionKey(machineId, targetKey));
    } else {
        const sessions = useComputerRuntime.getState().sessionsByTarget;
        for (const [key, session] of Object.entries(sessions)) {
            if (session.machineId === machineId) {
                keys.push(key);
            }
        }
    }
    if (keys.length === 0) {
        return;
    }
    for (const key of keys) {
        clearQualitySwitchTimer(key);
    }
    useComputerRuntime.setState((state) => {
        let changed = false;
        const nextSessions = { ...state.sessionsByTarget };
        for (const key of keys) {
            const existing = nextSessions[key];
            if (!existing) {
                continue;
            }
            if (options?.preserveError && existing.status === 'error') {
                continue;
            }
            if (
                existing.status === 'disconnected' &&
                existing.route === undefined &&
                existing.routeDetail === undefined &&
                existing.qualitySwitchSeq === undefined &&
                existing.qualitySwitchRpcCompleted === undefined
            ) {
                continue;
            }
            nextSessions[key] = {
                ...existing,
                status: 'disconnected',
                statusDetail: '',
                route: undefined,
                routeDetail: undefined,
                qualitySwitchSeq: undefined,
                qualitySwitchRpcCompleted: undefined,
            };
            changed = true;
        }
        return changed ? { sessionsByTarget: nextSessions } : state;
    });
}

/**
 * Removes one target session (or every session for a machine when `targetKey` is omitted)
 * from `sessionsByTarget`, clearing any pending quality-switch timer.
 */
export function removeComputerSession(machineId: string, targetKey?: string): void {
    const keys: string[] = [];
    if (targetKey !== undefined) {
        keys.push(computerSessionKey(machineId, targetKey));
    } else {
        const sessions = useComputerRuntime.getState().sessionsByTarget;
        for (const [key, session] of Object.entries(sessions)) {
            if (session.machineId === machineId) {
                keys.push(key);
            }
        }
    }
    for (const key of keys) {
        clearQualitySwitchTimer(key);
    }
    useComputerRuntime.setState((state) => {
        let changed = false;
        const nextSessions = { ...state.sessionsByTarget };
        for (const key of keys) {
            if (key in nextSessions) {
                delete nextSessions[key];
                changed = true;
            }
        }
        return changed ? { sessionsByTarget: nextSessions } : state;
    });
}

function ensureSessionForRoute(
    state: ComputerRuntimeState,
    machineId: string,
    targetKey: string,
): ComputerStreamSession {
    const key = computerSessionKey(machineId, targetKey);
    const existing = state.sessionsByTarget[key];
    if (existing) {
        return existing;
    }
    const parsed = parseComputerStreamTargetKey(targetKey);
    return {
        machineId,
        targetKey,
        target: parsed ?? { kind: 'display' },
        status: 'connecting',
        statusDetail: '',
        quality: getComputerQualityForMachine(machineId),
    };
}

export function reportComputerStreamRoute(
    machineId: string,
    targetKey: string,
    route: ComputerStreamRoute,
    detail?: ComputerStreamRouteDetail,
): void {
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = ensureSessionForRoute(state, machineId, targetKey);
        const routeDetail =
            detail ?? (route === 'relay' ? 'relay' : 'ws');
        if (existing.route === route && existing.routeDetail === routeDetail) {
            return state;
        }
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    ...existing,
                    route,
                    routeDetail,
                },
            },
        };
    });
}

export function markComputerStreamConnected(
    machineId: string,
    targetKey: string,
    info?: ComputerStreamInfo,
): void {
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = ensureSessionForRoute(state, machineId, targetKey);
        const next: ComputerStreamSession = {
            ...existing,
            ...(info?.width !== undefined ? { width: info.width } : {}),
            ...(info?.height !== undefined ? { height: info.height } : {}),
            ...(info?.scale !== undefined ? { scale: info.scale } : {}),
            ...(info?.codec !== undefined ? { codec: info.codec } : {}),
            ...(info?.captureEngine !== undefined ? { captureEngine: info.captureEngine } : {}),
            ...(info?.deliveryMode !== undefined ? { deliveryMode: info.deliveryMode } : {}),
            errorMessage: undefined,
        };
        if (existing.status === 'connecting' || existing.status === 'disconnected') {
            next.status = 'connected';
            next.statusDetail = '';
        } else if (existing.status === 'error') {
            next.status = 'connected';
            next.statusDetail = '';
        }
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: next,
            },
        };
    });
}

export function updateComputerStreamDimensions(
    machineId: string,
    targetKey: string,
    dims: { width: number; height: number; scale?: number },
): void {
    if (!(dims.width > 0) || !(dims.height > 0)) {
        return;
    }
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = state.sessionsByTarget[key];
        if (!existing) {
            return state;
        }
        if (
            existing.width === dims.width &&
            existing.height === dims.height &&
            (dims.scale === undefined || existing.scale === dims.scale)
        ) {
            return state;
        }
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    ...existing,
                    width: dims.width,
                    height: dims.height,
                    ...(dims.scale !== undefined ? { scale: dims.scale } : {}),
                },
            },
        };
    });
}

export function reportComputerStreamInfo(
    machineId: string,
    targetKey: string,
    info: ComputerStreamInfo,
): void {
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = state.sessionsByTarget[key];
        if (!existing) {
            return state;
        }
        const next = {
            ...existing,
            ...(info.width !== undefined ? { width: info.width } : {}),
            ...(info.height !== undefined ? { height: info.height } : {}),
            ...(info.scale !== undefined ? { scale: info.scale } : {}),
            ...(info.codec !== undefined ? { codec: info.codec } : {}),
            ...(info.captureEngine !== undefined ? { captureEngine: info.captureEngine } : {}),
            ...(info.deliveryMode !== undefined ? { deliveryMode: info.deliveryMode } : {}),
        };
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: next,
            },
        };
    });
}

export function markComputerSessionError(
    machineId: string,
    targetKey: string,
    message: string,
): void {
    const key = computerSessionKey(machineId, targetKey);
    useComputerRuntime.setState((state) => {
        const existing = ensureSessionForRoute(state, machineId, targetKey);
        return {
            sessionsByTarget: {
                ...state.sessionsByTarget,
                [key]: {
                    ...existing,
                    status: 'error',
                    statusDetail: '',
                    errorMessage: message,
                },
            },
        };
    });
}

export function clearComputerSessionError(machineId: string, targetKey: string): void {
    const key = computerSessionKey(machineId, targetKey);
    clearQualitySwitchTimer(key);
    useComputerRuntime.setState((state) => {
        const existing = state.sessionsByTarget[key];
        if (!existing) {
            return state;
        }
        const nextSessions = { ...state.sessionsByTarget };
        delete nextSessions[key];
        return { sessionsByTarget: nextSessions };
    });
}

// ─── Text / Paste Input ───────────────────────────────────────

export async function sendComputerText(
    machineId: string,
    targetKey: string,
    text: string,
    options?: { paste?: boolean },
): Promise<boolean> {
    if (!text) {
        return false;
    }
    const restoreWindow = getComputerForegroundMode(machineId);
    try {
        const ok = await sendComputerInput(machineId, targetKey, options?.paste
            ? {
                kind: 'paste',
                text,
                ...(restoreWindow ? { restoreWindow: true } : {}),
            }
            : {
                kind: 'text',
                text,
                ...(restoreWindow ? { restoreWindow: true } : {}),
            });
        if (!ok) {
            showComputerNotice({
                tone: 'warn',
                kind: 'input-failed',
                detail: t('computerPanel.sendInputFailed'),
            });
        }
        return ok;
    } catch (error) {
        const detail = errorMessageOf(error, t('computerPanel.sendInputFailed'));
        showComputerNotice({ tone: 'error', kind: 'input-failed', detail });
        return false;
    }
}

export function typeComputerText(
    machineId: string,
    targetKey: string,
    text: string,
): Promise<boolean> {
    return sendComputerText(machineId, targetKey, text, { paste: false });
}

export function pasteComputerText(
    machineId: string,
    targetKey: string,
    text: string,
): Promise<boolean> {
    return sendComputerText(machineId, targetKey, text, { paste: true });
}

// ─── Screenshot Capture ───────────────────────────────────────

export async function captureComputerScreenshot(
    machineId: string,
    target?: ComputerStreamTarget | null,
    options?: { format?: 'png' | 'jpeg' },
): Promise<void> {
    if (useComputerRuntime.getState().capturingScreenshot) {
        return;
    }
    if (useComputerRuntime.getState().actionNotice?.kind === 'screenshot-failed') {
        dismissComputerNotice();
    }
    useComputerRuntime.setState({ capturingScreenshot: true });

    const resolvedTarget = normalizeComputerStreamTarget(
        target ?? getComputerTargetForMachine(machineId),
    );
    const targetKey = computerStreamTargetKey(resolvedTarget);

    try {
        const params: Partial<ComputerScreenshotRequest> & { app?: string } = {
            format: options?.format ?? 'png',
            includeData: true,
        };
        if (resolvedTarget.kind === 'window') {
            params.app = resolvedTarget.app;
            if (resolvedTarget.windowId) {
                params.windowId = resolvedTarget.windowId;
            }
            if (resolvedTarget.windowIndex !== undefined) {
                params.windowIndex = resolvedTarget.windowIndex;
            }
        } else {
            params.app = 'display';
        }
        const shot = await computerScreenshot(machineId, params);
        const format = shot.format ?? options?.format ?? 'png';
        const mimeType =
            shot.mimeType ?? COMPUTER_SCREENSHOT_MIME_TYPES[format] ?? 'image/png';
        const resolution = `${shot.width}×${shot.height}`;
        const dataUrl = shot.dataBase64
            ? `data:${mimeType};base64,${shot.dataBase64}`
            : null;
        useComputerRuntime.setState({
            latestScreenshot: {
                id: nextId('shot'),
                machineId,
                targetKey,
                targetLabel:
                    resolvedTarget.kind === 'window' ? resolvedTarget.app : undefined,
                format,
                mimeType,
                width: shot.width,
                height: shot.height,
                resolution,
                dataUrl,
                savedPath: shot.path,
                capturedAt: shot.capturedAt || Date.now(),
                copied: false,
            },
        });
    } catch (error) {
        const detail = errorMessageOf(error, t('computerPanel.screenshotFailed'));
        showComputerNotice({
            tone: 'error',
            kind: 'screenshot-failed',
            detail,
        });
    } finally {
        useComputerRuntime.setState({ capturingScreenshot: false });
    }
}

export function dismissComputerScreenshot(): void {
    useComputerRuntime.setState({ latestScreenshot: null });
}

export async function copyComputerScreenshot(
    screenshot: ComputerScreenshotPreview,
): Promise<boolean> {
    if (!screenshot.dataUrl || typeof navigator === 'undefined') {
        return false;
    }
    try {
        const commaIdx = screenshot.dataUrl.indexOf(',');
        const base64 = commaIdx >= 0 ? screenshot.dataUrl.slice(commaIdx + 1) : '';
        if (!base64) return false;
        const bytes = base64ToUint8Array(base64);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const blob = new Blob([copy], { type: screenshot.mimeType });
        if (
            navigator.clipboard &&
            typeof navigator.clipboard.write === 'function' &&
            typeof ClipboardItem !== 'undefined'
        ) {
            await navigator.clipboard.write([
                new ClipboardItem({ [screenshot.mimeType]: blob }),
            ]);
            useComputerRuntime.setState((state) =>
                state.latestScreenshot?.id === screenshot.id
                    ? { latestScreenshot: { ...state.latestScreenshot, copied: true } }
                    : state,
            );
            return true;
        }
        return false;
    } catch {
        return false;
    }
}

export function downloadComputerScreenshot(screenshot: ComputerScreenshotPreview): boolean {
    if (!screenshot.dataUrl || typeof document === 'undefined') {
        return false;
    }
    try {
        const safeName = (screenshot.targetLabel || screenshot.machineId)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'computer';
        const stamp = new Date(screenshot.capturedAt).toISOString().replace(/[:.]/g, '-');
        const link = document.createElement('a');
        link.href = screenshot.dataUrl;
        link.download = `computer-${safeName}-${stamp}.${screenshot.format}`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        return true;
    } catch {
        return false;
    }
}

/**
 * Resets all runtime state, timers, and refresh sequences. Intended for unit tests.
 */
export function resetComputerPanelStateForTests(): void {
    for (const timer of pendingQualitySwitchTimerByTarget.values()) {
        clearTimeout(timer);
    }
    pendingQualitySwitchTimerByTarget.clear();
    refreshAppsSeqByMachine.clear();
    refreshWindowsSeqByAppKey.clear();
    refreshDoctorSeqByMachine.clear();
    dismissComputerNotice();
    useComputerRuntime.setState({
        capabilitiesByMachine: {},
        doctorByMachine: {},
        loadingDoctorByMachine: {},
        doctorErrorByMachine: {},
        openingPermissionsByMachine: {},
        appsByMachine: {},
        loadingAppsByMachine: {},
        appsErrorByMachine: {},
        windowsByAppKey: {},
        loadingWindowsByAppKey: {},
        windowsErrorByAppKey: {},
        sessionsByTarget: {},
        latestScreenshot: null,
        capturingScreenshot: false,
        actionNotice: null,
    });
}
