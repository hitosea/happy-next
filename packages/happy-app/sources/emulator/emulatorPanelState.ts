import { create } from 'zustand';
import { storage, useLocalSetting } from '@/sync/storage';
import type { Machine } from '@/sync/storageTypes';
import {
    EmulatorControlRpcError,
    emulatorAttach,
    emulatorButton,
    emulatorDetach,
    emulatorDevices,
    emulatorRotate,
    emulatorScreenshot,
    emulatorSetQuality,
    emulatorShutdown,
    emulatorType,
} from './emulatorClient';
import {
    DESKTOP_DEVICE_ID,
    EMULATOR_QUALITY_SPECS,
    isDesktopDeviceId,
    isIosPhysicalDevice,
    isIosQualityLockedByMissingFfmpeg,
    mapWireEmulatorDevice,
    type EmulatorActionActor,
    type EmulatorActionLog,
    type EmulatorAttachedSessionStatus,
    type EmulatorAvailability,
    type EmulatorButton,
    type EmulatorDevice,
    type EmulatorOrientation,
    type EmulatorQualityPreset,
    type EmulatorScreenshotPreview,
    type EmulatorSessionSummary,
} from './emulatorTypes';
import { base64ToUint8Array } from './emulatorVideoCodec';

export { DESKTOP_DEVICE_ID, isDesktopDeviceId };
export const EMULATOR_PANEL_MIN_WIDTH = 310;
export const EMULATOR_PANEL_DEFAULT_WIDTH = 390;
export const EMULATOR_PANEL_MAX_WIDTH = 1440;
export const EMULATOR_PANEL_PAGE_MIN_WIDTH = 360;
export const DEFAULT_ACTION_NOTICE_DURATION_MS = 3000;
export const ROTATE_VERIFY_DELAY_MS = 1300;
export const QUALITY_SWITCH_RENDER_TIMEOUT_MS = 3500;

export function clampEmulatorPanelWidth(width: number, containerWidth: number): number {
    const maxByContainer = containerWidth > 0
        ? Math.max(EMULATOR_PANEL_MIN_WIDTH, containerWidth - EMULATOR_PANEL_PAGE_MIN_WIDTH)
        : EMULATOR_PANEL_MAX_WIDTH;
    const max = Math.min(EMULATOR_PANEL_MAX_WIDTH, maxByContainer);
    return Math.round(Math.min(max, Math.max(EMULATOR_PANEL_MIN_WIDTH, width)));
}

export function emulatorSessionKey(machineId: string, deviceId: string): string {
    return `${machineId}:${deviceId}`;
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

export type EmulatorActionNoticeTone = 'info' | 'warn' | 'error';
export type EmulatorActionNoticeKind =
    | 'rotate-unsupported'
    | 'rotate-no-effect'
    | 'screenshot-failed';

export interface EmulatorActionNotice {
    id: number;
    tone: EmulatorActionNoticeTone;
    kind: EmulatorActionNoticeKind;
    detail?: string;
}

export interface EmulatorAttachedSession {
    machineId: string;
    deviceId: string;
    status: EmulatorAttachedSessionStatus;
    statusDetail: string;
    orientation: EmulatorOrientation;
    /** Orientation inferred directly from actual decoded video stream dimensions. */
    actualStreamOrientation?: EmulatorOrientation;
    /** Monotonic sequence ID of an in-flight quality switch awaiting rendered frame confirmation. */
    qualitySwitchSeq?: number;
    /** Whether the setQuality RPC has resolved while waiting for the new frame to render on canvas. */
    qualitySwitchRpcCompleted?: boolean;
    errorMessage?: string;
    screenWidth?: number;
    screenHeight?: number;
}

interface EmulatorRuntimeState {
    /** Discovered real devices keyed by machineId. */
    devicesByMachine: Record<string, EmulatorDevice[]>;
    /** Platform toolchain availability keyed by machineId. */
    availabilityByMachine: Record<string, EmulatorAvailability | null>;
    /** In-flight device discovery flag keyed by machineId. */
    loadingDevicesByMachine: Record<string, boolean>;
    /** Last device discovery error message keyed by machineId. */
    devicesErrorByMachine: Record<string, string | null>;
    /** Attached sessions keyed by `${machineId}:${deviceId}`. */
    sessionsByDevice: Record<string, EmulatorAttachedSession>;
    /** In-flight shutdown flags keyed by `${machineId}:${deviceId}`. */
    shuttingDownByDevice: Record<string, boolean>;
    /** In-flight rotation flags keyed by `${machineId}:${deviceId}`. */
    rotatingByDevice: Record<string, boolean>;
    /** Recent interaction log entries keyed by `${machineId}:${deviceId}`. */
    logsByDevice: Record<string, EmulatorActionLog[]>;
    /** Latest captured screenshot preview. */
    latestScreenshot: EmulatorScreenshotPreview | null;
    /** Whether a screenshot RPC is currently in flight. */
    capturingScreenshot: boolean;
    /** Lightweight auto-dismissing action feedback notice. */
    actionNotice: EmulatorActionNotice | null;
}

let actionSeq = 1;
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${actionSeq++}`;

let noticeSeq = 1;
let actionNoticeTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingRotateVerification {
    version: number;
    prevOrientation: EmulatorOrientation;
    targetOrientation: EmulatorOrientation;
    timer: ReturnType<typeof setTimeout>;
}

const rotateVersionByDevice = new Map<string, number>();
const pendingRotateVerifyByDevice = new Map<string, PendingRotateVerification>();

let qualitySwitchSeqCounter = 0;
const pendingQualitySwitchTimerByDevice = new Map<string, ReturnType<typeof setTimeout>>();

function clearQualitySwitchTimer(key: string): void {
    const timer = pendingQualitySwitchTimerByDevice.get(key);
    if (timer !== undefined) {
        clearTimeout(timer);
        pendingQualitySwitchTimerByDevice.delete(key);
    }
}

export function completeEmulatorQualitySwitch(
    machineId: string,
    deviceId: string,
    expectedSeq?: number,
): void {
    const key = emulatorSessionKey(machineId, deviceId);
    const current = useEmulatorRuntime.getState().sessionsByDevice[key];
    if (!current || current.status !== 'switching-quality') {
        clearQualitySwitchTimer(key);
        return;
    }
    if (expectedSeq !== undefined && current.qualitySwitchSeq !== expectedSeq) {
        return;
    }
    clearQualitySwitchTimer(key);
    useEmulatorRuntime.setState((state) => {
        const target = state.sessionsByDevice[key];
        if (!target || target.status !== 'switching-quality') return state;
        if (expectedSeq !== undefined && target.qualitySwitchSeq !== expectedSeq) return state;
        return {
            sessionsByDevice: {
                ...state.sessionsByDevice,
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

function cancelRotateVerification(key: string, bumpVersion = false): number {
    const pending = pendingRotateVerifyByDevice.get(key);
    if (pending) {
        clearTimeout(pending.timer);
        pendingRotateVerifyByDevice.delete(key);
    }
    const nextVersion = (rotateVersionByDevice.get(key) ?? 0) + (bumpVersion ? 1 : 0);
    if (bumpVersion) {
        rotateVersionByDevice.set(key, nextVersion);
    }
    return nextVersion;
}

function errorMessageOf(error: unknown, fallback: string): string {
    if (error instanceof EmulatorControlRpcError) {
        return error.message || fallback;
    }
    if (error instanceof Error) {
        return error.message || fallback;
    }
    return fallback;
}

function findKnownDevice(machineId: string, deviceId: string): EmulatorDevice | undefined {
    return useEmulatorRuntime.getState().devicesByMachine[machineId]?.find((d) => d.id === deviceId);
}

export const useEmulatorRuntime = create<EmulatorRuntimeState>(() => ({
    devicesByMachine: {},
    availabilityByMachine: {},
    loadingDevicesByMachine: {},
    devicesErrorByMachine: {},
    sessionsByDevice: {},
    shuttingDownByDevice: {},
    rotatingByDevice: {},
    logsByDevice: {},
    latestScreenshot: null,
    capturingScreenshot: false,
    actionNotice: null,
}));

export function showEmulatorNotice(
    notice: Omit<EmulatorActionNotice, 'id'>,
    durationMs = DEFAULT_ACTION_NOTICE_DURATION_MS,
): number {
    if (actionNoticeTimer !== null) {
        clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
    }
    const id = noticeSeq++;
    useEmulatorRuntime.setState({
        actionNotice: {
            id,
            ...notice,
        },
    });
    if (durationMs > 0) {
        actionNoticeTimer = setTimeout(() => {
            actionNoticeTimer = null;
            useEmulatorRuntime.setState((state) =>
                state.actionNotice?.id === id ? { actionNotice: null } : state,
            );
        }, durationMs);
    }
    return id;
}

export function dismissEmulatorNotice(): void {
    if (actionNoticeTimer !== null) {
        clearTimeout(actionNoticeTimer);
        actionNoticeTimer = null;
    }
    if (useEmulatorRuntime.getState().actionNotice !== null) {
        useEmulatorRuntime.setState({ actionNotice: null });
    }
}

export function useEmulatorPanelOpen(): boolean {
    return useLocalSetting('emulatorPanelOpen');
}

export function setEmulatorPanelOpen(open: boolean): void {
    const state = storage.getState();
    const panelChanged = state.localSettings.emulatorPanelOpen !== open;
    const closeComputer = state.localSettings.computerPanelOpen === true && !open;
    if (panelChanged || closeComputer) {
        state.applyLocalSettings({
            ...(panelChanged ? { emulatorPanelOpen: open } : {}),
            ...(closeComputer ? { computerPanelOpen: false } : {}),
        });
    }
}

export function toggleEmulatorPanel(): void {
    setEmulatorPanelOpen(!storage.getState().localSettings.emulatorPanelOpen);
}

/**
 * Resolves which machine the global emulator workbench should display:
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

export function selectEmulatorMachine(machineId: string | null): void {
    if (storage.getState().localSettings.emulatorSelectedMachineId !== machineId) {
        storage.getState().applyLocalSettings({ emulatorSelectedMachineId: machineId });
        dismissEmulatorNotice();
    }
}

export function setMachineActiveDevice(machineId: string, deviceId: string | null): void {
    const currentMap = storage.getState().localSettings.emulatorActiveDeviceByMachine;
    if (deviceId) {
        if (currentMap[machineId] === deviceId) {
            return;
        }
        storage.getState().applyLocalSettings({
            emulatorActiveDeviceByMachine: {
                ...currentMap,
                [machineId]: deviceId,
            },
        });
        dismissEmulatorNotice();
        return;
    }

    if (!(machineId in currentMap)) {
        return;
    }
    const nextMap = { ...currentMap };
    delete nextMap[machineId];
    storage.getState().applyLocalSettings({
        emulatorActiveDeviceByMachine: nextMap,
    });
    dismissEmulatorNotice();
}

/**
 * Opens the right-side emulator workbench.
 * If `preferredMachineId` is provided and the workbench does not currently have an active
 * (non-error) device session on its selected machine, selects `preferredMachineId`.
 * If the user is already viewing an active device on any machine, keeps it untouched.
 */
export function openEmulatorPanel(preferredMachineId?: string | null): void {
    if (preferredMachineId) {
        const state = storage.getState();
        const currentSelectedId = state.localSettings.emulatorSelectedMachineId;
        const resolvedMachine = resolveSelectedMachine(currentSelectedId, state.machines);
        const effectiveMachineId = currentSelectedId
            ? (state.machines[currentSelectedId] || Object.keys(state.machines).length === 0
                ? currentSelectedId
                : resolvedMachine?.id ?? null)
            : resolvedMachine?.id ?? null;

        const activeDeviceId = effectiveMachineId
            ? state.localSettings.emulatorActiveDeviceByMachine[effectiveMachineId] ?? null
            : null;
        const activeSession = effectiveMachineId && activeDeviceId
            ? useEmulatorRuntime.getState().sessionsByDevice[emulatorSessionKey(effectiveMachineId, activeDeviceId)]
            : undefined;
        const hasActiveDevice = Boolean(activeSession && activeSession.status !== 'error');

        if (!hasActiveDevice) {
            selectEmulatorMachine(preferredMachineId);
        }
    }
    setEmulatorPanelOpen(true);
}

export function getQualityForMachine(machineId: string): EmulatorQualityPreset {
    return storage.getState().localSettings.emulatorQualityByMachine[machineId] ?? 'smooth';
}

export function recordEmulatorLog(
    machineId: string,
    deviceId: string,
    actor: EmulatorActionActor,
    summary: string,
    detail?: string,
): void {
    const key = emulatorSessionKey(machineId, deviceId);
    const entry: EmulatorActionLog = {
        id: nextId('log'),
        timestamp: Date.now(),
        actor,
        summary,
        detail,
    };
    useEmulatorRuntime.setState((state) => {
        const prev = state.logsByDevice[key] ?? [];
        return {
            logsByDevice: {
                ...state.logsByDevice,
                [key]: [entry, ...prev].slice(0, 40),
            },
        };
    });
}

function mapDaemonSessionStatus(
    status: EmulatorSessionSummary['status'],
): EmulatorAttachedSession['status'] {
    switch (status) {
        case 'starting':
            return 'attaching';
        case 'error':
            return 'error';
        default:
            return 'connected';
    }
}

// Track latest refresh sequence per machine so out-of-order responses never overwrite newer state.
const refreshSeqByMachine = new Map<string, number>();

export async function refreshMachineDevices(
    machineId: string,
    options?: {
        refresh?: boolean;
    },
): Promise<void> {
    const machine = storage.getState().machines[machineId];
    if (!machine || machine.active === false) {
        useEmulatorRuntime.setState((state) => ({
            loadingDevicesByMachine: { ...state.loadingDevicesByMachine, [machineId]: false },
            devicesErrorByMachine: { ...state.devicesErrorByMachine, [machineId]: null },
        }));
        return;
    }

    const seq = (refreshSeqByMachine.get(machineId) ?? 0) + 1;
    refreshSeqByMachine.set(machineId, seq);

    useEmulatorRuntime.setState((state) => ({
        loadingDevicesByMachine: { ...state.loadingDevicesByMachine, [machineId]: true },
        devicesErrorByMachine: { ...state.devicesErrorByMachine, [machineId]: null },
    }));

    try {
        const response = await emulatorDevices(machineId, {
            includeOffline: true,
            refresh: options?.refresh ?? false,
        });

        if (refreshSeqByMachine.get(machineId) !== seq) {
            return;
        }

        const mappedDevices = response.devices.map((d) => mapWireEmulatorDevice(machineId, d));
        const activeDaemonSessions = (response.sessions ?? []).filter((s) => s.status !== 'detached');
        const daemonDeviceIds = new Set(activeDaemonSessions.map((s) => s.deviceId));

        useEmulatorRuntime.setState((state) => {
            const nextSessions = { ...state.sessionsByDevice };

            // Remove stale local connected sessions for this machine that daemon no longer holds.
            for (const [key, session] of Object.entries(nextSessions)) {
                if (
                    session.machineId === machineId &&
                    session.status === 'connected' &&
                    !daemonDeviceIds.has(session.deviceId)
                ) {
                    delete nextSessions[key];
                }
            }

            // Reconcile active daemon sessions into local runtime state.
            for (const daemonSession of activeDaemonSessions) {
                const key = emulatorSessionKey(machineId, daemonSession.deviceId);
                const existing = nextSessions[key];
                if (existing && (existing.status === 'booting' || existing.status === 'switching-quality')) {
                    continue;
                }
                nextSessions[key] = {
                    machineId,
                    deviceId: daemonSession.deviceId,
                    status: mapDaemonSessionStatus(daemonSession.status),
                    statusDetail: daemonSession.status === 'starting' ? 'Starting stream…' : '',
                    orientation: daemonSession.orientation ?? existing?.orientation ?? 'portrait',
                    actualStreamOrientation: existing?.actualStreamOrientation,
                    errorMessage: daemonSession.lastError,
                    screenWidth: daemonSession.screenWidth ?? existing?.screenWidth,
                    screenHeight: daemonSession.screenHeight ?? existing?.screenHeight,
                };
            }

            return {
                devicesByMachine: {
                    ...state.devicesByMachine,
                    [machineId]: mappedDevices,
                },
                availabilityByMachine: {
                    ...state.availabilityByMachine,
                    [machineId]: response.availability,
                },
                loadingDevicesByMachine: {
                    ...state.loadingDevicesByMachine,
                    [machineId]: false,
                },
                devicesErrorByMachine: {
                    ...state.devicesErrorByMachine,
                    [machineId]: null,
                },
                sessionsByDevice: nextSessions,
            };
        });

        // Keep the remembered device if it is still attached on daemon; otherwise if the daemon
        // has a live attached session and no local operation is in flight, restore it seamlessly.
        const currentActive = storage.getState().localSettings.emulatorActiveDeviceByMachine[machineId];
        if (currentActive && daemonDeviceIds.has(currentActive)) {
            return;
        }
        if (activeDaemonSessions.length > 0) {
            const currentSession = currentActive
                ? useEmulatorRuntime.getState().sessionsByDevice[emulatorSessionKey(machineId, currentActive)]
                : undefined;
            const isLocalInFlight = Boolean(
                currentSession &&
                (currentSession.status === 'booting' ||
                    currentSession.status === 'attaching' ||
                    currentSession.status === 'switching-quality'),
            );
            if (!isLocalInFlight) {
                setMachineActiveDevice(machineId, activeDaemonSessions[0].deviceId);
            }
        }
    } catch (error) {
        if (refreshSeqByMachine.get(machineId) !== seq) {
            return;
        }
        useEmulatorRuntime.setState((state) => ({
            loadingDevicesByMachine: {
                ...state.loadingDevicesByMachine,
                [machineId]: false,
            },
            devicesErrorByMachine: {
                ...state.devicesErrorByMachine,
                [machineId]: errorMessageOf(error, 'Failed to load devices'),
            },
        }));
    }
}

export async function attachEmulatorDevice(
    machineId: string,
    deviceOrId: string | EmulatorDevice,
): Promise<void> {
    const device = typeof deviceOrId === 'string'
        ? findKnownDevice(machineId, deviceOrId)
        : deviceOrId;
    const deviceId = typeof deviceOrId === 'string' ? deviceOrId : deviceOrId.id;
    const deviceName = device?.name ?? deviceId;
    const platform = device?.platform;
    const initialKey = emulatorSessionKey(machineId, deviceId);
    const quality = getQualityForMachine(machineId);
    const needsBoot = device?.state === 'shutdown';

    cancelRotateVerification(initialKey, true);
    clearQualitySwitchTimer(initialKey);
    selectEmulatorMachine(machineId);
    setMachineActiveDevice(machineId, deviceId);

    useEmulatorRuntime.setState((state) => ({
        sessionsByDevice: {
            ...state.sessionsByDevice,
            [initialKey]: {
                machineId,
                deviceId,
                status: needsBoot ? 'booting' : 'attaching',
                statusDetail: needsBoot
                    ? (platform === 'ios' ? 'Booting iOS Simulator…' : 'Booting Android AVD…')
                    : isIosPhysicalDevice(device)
                        ? 'Connecting iOS device stream…'
                        : (platform === 'ios' ? 'Connecting iOS Simulator stream…' : 'Starting scrcpy stream…'),
                orientation: 'portrait',
                screenWidth: device?.resolution.width,
                screenHeight: device?.resolution.height,
            },
        },
    }));

    recordEmulatorLog(machineId, deviceId, 'user', `attach ${deviceName}`);

    try {
        const attachParams = {
            deviceId,
            ...(platform ? { platform } : {}),
            bootIfNeeded: true,
            rebind: true,
            quality,
        };
        let response;
        try {
            response = await emulatorAttach(machineId, attachParams);
        } catch (firstError) {
            // Graceful fallback if talking to an older daemon that still enforces project ownership.
            const ownerProjectKey =
                firstError instanceof EmulatorControlRpcError &&
                firstError.code === 'already_attached' &&
                typeof firstError.details?.ownerProjectKey === 'string'
                    ? firstError.details.ownerProjectKey
                    : null;
            if (!ownerProjectKey) {
                throw firstError;
            }
            await emulatorDetach(machineId, {
                projectKey: ownerProjectKey,
                deviceId,
                stopStream: false,
            });
            response = await emulatorAttach(machineId, attachParams);
        }

        const resolvedDevice = mapWireEmulatorDevice(machineId, response.device);
        const resolvedKey = emulatorSessionKey(machineId, resolvedDevice.id);

        if (resolvedKey !== initialKey) {
            cancelRotateVerification(resolvedKey, true);
            clearQualitySwitchTimer(resolvedKey);
        }
        if (resolvedDevice.id !== deviceId) {
            setMachineActiveDevice(machineId, resolvedDevice.id);
        }

        useEmulatorRuntime.setState((state) => {
            const nextSessions = { ...state.sessionsByDevice };
            if (resolvedKey !== initialKey) {
                delete nextSessions[initialKey];
            }
            nextSessions[resolvedKey] = {
                machineId,
                deviceId: resolvedDevice.id,
                status: 'connected',
                statusDetail: '',
                orientation: response.session.orientation ?? 'portrait',
                screenWidth: response.session.screenWidth ?? resolvedDevice.resolution.width,
                screenHeight: response.session.screenHeight ?? resolvedDevice.resolution.height,
            };

            const existingList = state.devicesByMachine[machineId] ?? [];
            let replaced = false;
            const updatedList = existingList.map((item) => {
                if (item.id === resolvedDevice.id || item.id === deviceId) {
                    replaced = true;
                    return resolvedDevice;
                }
                return item;
            });
            if (!replaced) {
                updatedList.unshift(resolvedDevice);
            }

            return {
                sessionsByDevice: nextSessions,
                devicesByMachine: {
                    ...state.devicesByMachine,
                    [machineId]: updatedList,
                },
            };
        });

        recordEmulatorLog(
            machineId,
            resolvedDevice.id,
            'user',
            response.booted ? 'booted & connected' : 'connected',
            quality,
        );
    } catch (error) {
        const msg = errorMessageOf(error, 'Failed to attach device');
        useEmulatorRuntime.setState((state) => ({
            sessionsByDevice: {
                ...state.sessionsByDevice,
                [initialKey]: {
                    machineId,
                    deviceId,
                    status: 'error',
                    statusDetail: '',
                    orientation: 'portrait',
                    errorMessage: msg,
                },
            },
        }));
        recordEmulatorLog(machineId, deviceId, 'user', 'attach failed', msg);
    }
}

export async function detachEmulatorDevice(
    machineId: string,
    deviceId: string,
): Promise<void> {
    const device = findKnownDevice(machineId, deviceId);
    const key = emulatorSessionKey(machineId, deviceId);

    cancelRotateVerification(key, true);
    clearQualitySwitchTimer(key);
    useEmulatorRuntime.setState((state) => {
        const nextSessions = { ...state.sessionsByDevice };
        delete nextSessions[key];
        const nextRotating = state.rotatingByDevice[key]
            ? (() => {
                const copy = { ...state.rotatingByDevice };
                delete copy[key];
                return copy;
            })()
            : state.rotatingByDevice;
        return {
            sessionsByDevice: nextSessions,
            rotatingByDevice: nextRotating,
            latestScreenshot:
                state.latestScreenshot?.deviceId === deviceId ? null : state.latestScreenshot,
        };
    });
    if (storage.getState().localSettings.emulatorActiveDeviceByMachine[machineId] === deviceId) {
        setMachineActiveDevice(machineId, null);
    }
    recordEmulatorLog(machineId, deviceId, 'user', 'detach');

    try {
        await emulatorDetach(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            stopStream: true,
        });
    } catch (error) {
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            'detach error',
            errorMessageOf(error, 'Request failed'),
        );
    } finally {
        void refreshMachineDevices(machineId, { refresh: true });
    }
}

export async function shutdownEmulatorDevice(
    machineId: string,
    deviceId: string,
    force = false,
): Promise<void> {
    const key = emulatorSessionKey(machineId, deviceId);
    if (useEmulatorRuntime.getState().shuttingDownByDevice[key]) {
        return;
    }
    const device = findKnownDevice(machineId, deviceId);

    cancelRotateVerification(key, true);
    clearQualitySwitchTimer(key);
    useEmulatorRuntime.setState((state) => {
        const nextSessions = { ...state.sessionsByDevice };
        delete nextSessions[key];
        const nextRotating = state.rotatingByDevice[key]
            ? (() => {
                const copy = { ...state.rotatingByDevice };
                delete copy[key];
                return copy;
            })()
            : state.rotatingByDevice;
        return {
            sessionsByDevice: nextSessions,
            shuttingDownByDevice: {
                ...state.shuttingDownByDevice,
                [key]: true,
            },
            rotatingByDevice: nextRotating,
            latestScreenshot:
                state.latestScreenshot?.deviceId === deviceId ? null : state.latestScreenshot,
        };
    });
    if (storage.getState().localSettings.emulatorActiveDeviceByMachine[machineId] === deviceId) {
        setMachineActiveDevice(machineId, null);
    }
    recordEmulatorLog(machineId, deviceId, 'user', 'shutdown');

    try {
        await emulatorShutdown(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            force,
        });
    } catch (error) {
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            'shutdown error',
            errorMessageOf(error, 'Request failed'),
        );
    } finally {
        try {
            await refreshMachineDevices(machineId, { refresh: true });
        } finally {
            useEmulatorRuntime.setState((state) => {
                if (!state.shuttingDownByDevice[key]) return state;
                const nextShuttingDown = { ...state.shuttingDownByDevice };
                delete nextShuttingDown[key];
                return { shuttingDownByDevice: nextShuttingDown };
            });
        }
    }
}

export function clearEmulatorSessionError(
    machineId: string,
    deviceId: string,
): void {
    const key = emulatorSessionKey(machineId, deviceId);
    cancelRotateVerification(key, true);
    clearQualitySwitchTimer(key);
    useEmulatorRuntime.setState((state) => {
        const nextSessions = { ...state.sessionsByDevice };
        delete nextSessions[key];
        return { sessionsByDevice: nextSessions };
    });
    if (storage.getState().localSettings.emulatorActiveDeviceByMachine[machineId] === deviceId) {
        setMachineActiveDevice(machineId, null);
    }
}

export async function setEmulatorQuality(
    machineId: string,
    preset: EmulatorQualityPreset,
    deviceId?: string | null,
): Promise<void> {
    const currentMap = storage.getState().localSettings.emulatorQualityByMachine;
    if (currentMap[machineId] !== preset) {
        storage.getState().applyLocalSettings({
            emulatorQualityByMachine: {
                ...currentMap,
                [machineId]: preset,
            },
        });
    }

    const targetDeviceId =
        deviceId ?? storage.getState().localSettings.emulatorActiveDeviceByMachine[machineId] ?? null;
    if (!targetDeviceId) return;

    const key = emulatorSessionKey(machineId, targetDeviceId);
    const currentSession = useEmulatorRuntime.getState().sessionsByDevice[key];
    if (
        !currentSession ||
        (currentSession.status !== 'connected' && currentSession.status !== 'switching-quality')
    ) {
        return;
    }

    const device = findKnownDevice(machineId, targetDeviceId);
    const spec = EMULATOR_QUALITY_SPECS[preset];
    recordEmulatorLog(
        machineId,
        targetDeviceId,
        'user',
        `quality → ${preset}`,
        device?.platform === 'ios' ? spec.iosLabel : spec.androidLabel,
    );

    const availability = useEmulatorRuntime.getState().availabilityByMachine[machineId];
    const shouldShowSwitchingOverlay =
        device?.platform === 'android' ||
        (device?.platform === 'ios' && !isIosQualityLockedByMissingFfmpeg('ios', availability));

    let switchSeq: number | undefined;
    if (shouldShowSwitchingOverlay) {
        switchSeq = ++qualitySwitchSeqCounter;
        clearQualitySwitchTimer(key);
        useEmulatorRuntime.setState((state) => {
            const target = state.sessionsByDevice[key];
            if (!target) return state;
            return {
                sessionsByDevice: {
                    ...state.sessionsByDevice,
                    [key]: {
                        ...target,
                        status: 'switching-quality',
                        statusDetail: device?.platform === 'ios' ? spec.iosLabel : spec.androidLabel,
                        qualitySwitchSeq: switchSeq,
                        qualitySwitchRpcCompleted: false,
                    },
                },
            };
        });
    }

    try {
        await emulatorSetQuality(machineId, {
            deviceId: targetDeviceId,
            ...(device ? { platform: device.platform } : {}),
            quality: preset,
        });

        if (switchSeq !== undefined) {
            const activeAfterRpc = useEmulatorRuntime.getState().sessionsByDevice[key];
            if (
                activeAfterRpc &&
                activeAfterRpc.status === 'switching-quality' &&
                activeAfterRpc.qualitySwitchSeq === switchSeq
            ) {
                useEmulatorRuntime.setState((state) => {
                    const target = state.sessionsByDevice[key];
                    if (
                        !target ||
                        target.status !== 'switching-quality' ||
                        target.qualitySwitchSeq !== switchSeq
                    ) {
                        return state;
                    }
                    return {
                        sessionsByDevice: {
                            ...state.sessionsByDevice,
                            [key]: {
                                ...target,
                                qualitySwitchRpcCompleted: true,
                            },
                        },
                    };
                });
                clearQualitySwitchTimer(key);
                const settledSeq = switchSeq;
                const timer = setTimeout(() => {
                    pendingQualitySwitchTimerByDevice.delete(key);
                    completeEmulatorQualitySwitch(machineId, targetDeviceId, settledSeq);
                }, QUALITY_SWITCH_RENDER_TIMEOUT_MS);
                pendingQualitySwitchTimerByDevice.set(key, timer);
            }
        }
    } catch (error) {
        recordEmulatorLog(
            machineId,
            targetDeviceId,
            'user',
            'quality error',
            errorMessageOf(error, 'Failed to change quality'),
        );
        if (switchSeq !== undefined) {
            completeEmulatorQualitySwitch(machineId, targetDeviceId, switchSeq);
        }
    }
}

export async function rotateEmulatorDevice(
    machineId: string,
    deviceId: string,
): Promise<void> {
    const key = emulatorSessionKey(machineId, deviceId);
    const runtime = useEmulatorRuntime.getState();
    if (runtime.rotatingByDevice[key]) {
        return;
    }
    const session = runtime.sessionsByDevice[key];
    if (!session) return;

    const version = cancelRotateVerification(key, true);
    const device = findKnownDevice(machineId, deviceId);
    const prevOrientation: EmulatorOrientation = session.actualStreamOrientation ?? session.orientation;
    const targetOrientation: EmulatorOrientation =
        prevOrientation === 'portrait' ? 'landscape' : 'portrait';

    useEmulatorRuntime.setState((state) => ({
        rotatingByDevice: {
            ...state.rotatingByDevice,
            [key]: true,
        },
    }));
    recordEmulatorLog(machineId, deviceId, 'user', `rotate ${targetOrientation}`);

    try {
        const res = await emulatorRotate(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            orientation: targetOrientation,
        });

        if (rotateVersionByDevice.get(key) !== version) {
            return;
        }
        const currentSession = useEmulatorRuntime.getState().sessionsByDevice[key];
        if (!currentSession) {
            return;
        }

        if (res.orientation === prevOrientation) {
            useEmulatorRuntime.setState((state) => {
                const target = state.sessionsByDevice[key];
                if (!target) return state;
                return {
                    sessionsByDevice: {
                        ...state.sessionsByDevice,
                        [key]: {
                            ...target,
                            orientation: prevOrientation,
                            screenWidth: res.screenWidth ?? target.screenWidth,
                            screenHeight: res.screenHeight ?? target.screenHeight,
                        },
                    },
                };
            });
            showEmulatorNotice({ tone: 'info', kind: 'rotate-no-effect' });
            return;
        }

        const resolvedOrientation = res.orientation ?? targetOrientation;
        useEmulatorRuntime.setState((state) => {
            const target = state.sessionsByDevice[key];
            if (!target) return state;
            return {
                sessionsByDevice: {
                    ...state.sessionsByDevice,
                    [key]: {
                        ...target,
                        orientation: resolvedOrientation,
                        screenWidth: res.screenWidth ?? target.screenWidth,
                        screenHeight: res.screenHeight ?? target.screenHeight,
                    },
                },
            };
        });

        const updatedSession = useEmulatorRuntime.getState().sessionsByDevice[key];
        const alreadyRotatedInStream = Boolean(
            updatedSession?.actualStreamOrientation &&
            updatedSession.actualStreamOrientation !== prevOrientation,
        );

        if (resolvedOrientation !== prevOrientation && !alreadyRotatedInStream) {
            const timer = setTimeout(() => {
                const pending = pendingRotateVerifyByDevice.get(key);
                if (!pending || pending.version !== version) {
                    return;
                }
                pendingRotateVerifyByDevice.delete(key);
                if (rotateVersionByDevice.get(key) !== version) {
                    return;
                }
                const latestSession = useEmulatorRuntime.getState().sessionsByDevice[key];
                if (!latestSession || latestSession.status !== 'connected') {
                    return;
                }
                if (
                    latestSession.actualStreamOrientation &&
                    latestSession.actualStreamOrientation === prevOrientation
                ) {
                    useEmulatorRuntime.setState((state) => {
                        const target = state.sessionsByDevice[key];
                        if (!target) return state;
                        return {
                            sessionsByDevice: {
                                ...state.sessionsByDevice,
                                [key]: {
                                    ...target,
                                    orientation: prevOrientation,
                                },
                            },
                        };
                    });
                    const settings = storage.getState().localSettings;
                    const switchedMachine =
                        settings.emulatorSelectedMachineId !== null &&
                        settings.emulatorSelectedMachineId !== machineId;
                    const activeForMachine = settings.emulatorActiveDeviceByMachine[machineId];
                    const switchedDevice = Boolean(activeForMachine && activeForMachine !== deviceId);
                    if (!switchedMachine && !switchedDevice) {
                        showEmulatorNotice({ tone: 'info', kind: 'rotate-no-effect' });
                    }
                }
            }, ROTATE_VERIFY_DELAY_MS);

            pendingRotateVerifyByDevice.set(key, {
                version,
                prevOrientation,
                targetOrientation: resolvedOrientation,
                timer,
            });
        }
    } catch (error) {
        const detail = errorMessageOf(error, 'Rotate failed');
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            'rotate error',
            detail,
        );
        showEmulatorNotice({
            tone: 'warn',
            kind: 'rotate-unsupported',
            detail,
        });
    } finally {
        useEmulatorRuntime.setState((state) => {
            if (!state.rotatingByDevice[key]) return state;
            const nextRotating = { ...state.rotatingByDevice };
            delete nextRotating[key];
            return { rotatingByDevice: nextRotating };
        });
    }
}

export async function triggerEmulatorButton(
    machineId: string,
    deviceId: string,
    button: EmulatorButton,
    longPress = false,
): Promise<void> {
    const device = findKnownDevice(machineId, deviceId);
    recordEmulatorLog(machineId, deviceId, 'user', `button ${button}`);
    try {
        await emulatorButton(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            button,
            longPress,
        });
    } catch (error) {
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            `button ${button} failed`,
            errorMessageOf(error, 'Button command failed'),
        );
    }
}

export async function typeEmulatorText(
    machineId: string,
    deviceId: string,
    text: string,
    submit = false,
): Promise<boolean> {
    if (!text) return false;
    const device = findKnownDevice(machineId, deviceId);
    recordEmulatorLog(
        machineId,
        deviceId,
        'user',
        `type "${text.length > 24 ? `${text.slice(0, 24)}…` : text}"`,
    );
    try {
        await emulatorType(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            text,
            paste: false,
            submit,
            clearFirst: false,
        });
        return true;
    } catch (error) {
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            'type failed',
            errorMessageOf(error, 'Text input failed'),
        );
        return false;
    }
}

export async function captureEmulatorScreenshot(
    machineId: string,
    deviceId: string,
): Promise<void> {
    if (useEmulatorRuntime.getState().capturingScreenshot) {
        return;
    }
    const device = findKnownDevice(machineId, deviceId);
    if (useEmulatorRuntime.getState().actionNotice?.kind === 'screenshot-failed') {
        dismissEmulatorNotice();
    }
    useEmulatorRuntime.setState({ capturingScreenshot: true });

    try {
        const shot = await emulatorScreenshot(machineId, {
            deviceId,
            ...(device ? { platform: device.platform } : {}),
            format: 'png',
        });

        const resolution = `${shot.width}×${shot.height}`;
        const dataUrl = shot.dataBase64
            ? `data:${shot.mimeType};base64,${shot.dataBase64}`
            : null;

        recordEmulatorLog(machineId, deviceId, 'user', 'screenshot', resolution);

        useEmulatorRuntime.setState({
            latestScreenshot: {
                id: nextId('shot'),
                deviceId,
                deviceName: device?.name ?? deviceId,
                platform: device?.platform ?? 'android',
                format: shot.format,
                mimeType: shot.mimeType,
                width: shot.width,
                height: shot.height,
                resolution,
                dataUrl,
                savedPath: shot.savedPath,
                capturedAt: shot.capturedAt || Date.now(),
                copied: false,
            },
        });
    } catch (error) {
        const detail = errorMessageOf(error, 'Screenshot failed');
        recordEmulatorLog(
            machineId,
            deviceId,
            'user',
            'screenshot failed',
            detail,
        );
        showEmulatorNotice({
            tone: 'error',
            kind: 'screenshot-failed',
            detail,
        });
    } finally {
        useEmulatorRuntime.setState({ capturingScreenshot: false });
    }
}

export function dismissEmulatorScreenshot(): void {
    useEmulatorRuntime.setState({ latestScreenshot: null });
}

export async function copyEmulatorScreenshot(
    screenshot: EmulatorScreenshotPreview,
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
        if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
            await navigator.clipboard.write([
                new ClipboardItem({ [screenshot.mimeType]: blob }),
            ]);
            useEmulatorRuntime.setState((state) =>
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

export function downloadEmulatorScreenshot(screenshot: EmulatorScreenshotPreview): boolean {
    if (!screenshot.dataUrl || typeof document === 'undefined') {
        return false;
    }
    try {
        const safeName = screenshot.deviceName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'device';
        const stamp = new Date(screenshot.capturedAt).toISOString().replace(/[:.]/g, '-');
        const link = document.createElement('a');
        link.href = screenshot.dataUrl;
        link.download = `emulator-${safeName}-${stamp}.${screenshot.format}`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        return true;
    } catch {
        return false;
    }
}

export function updateLiveSessionDimensions(
    machineId: string,
    deviceId: string,
    dims: { width: number; height: number; orientation: EmulatorOrientation },
): void {
    const key = emulatorSessionKey(machineId, deviceId);
    const derivedOrientation: EmulatorOrientation =
        dims.width > 0 && dims.height > 0
            ? (dims.width > dims.height ? 'landscape' : 'portrait')
            : dims.orientation;
    const pendingRotate = pendingRotateVerifyByDevice.get(key);
    const preserveOptimisticOrientation = Boolean(
        pendingRotate && derivedOrientation === pendingRotate.prevOrientation,
    );
    if (pendingRotate && derivedOrientation !== pendingRotate.prevOrientation) {
        cancelRotateVerification(key, false);
    }

    useEmulatorRuntime.setState((state) => {
        const target = state.sessionsByDevice[key];
        if (!target) return state;
        const nextOrientation = preserveOptimisticOrientation
            ? target.orientation
            : dims.orientation;
        if (
            target.orientation === nextOrientation &&
            target.actualStreamOrientation === derivedOrientation &&
            target.screenWidth === dims.width &&
            target.screenHeight === dims.height
        ) {
            return state;
        }
        return {
            sessionsByDevice: {
                ...state.sessionsByDevice,
                [key]: {
                    ...target,
                    orientation: nextOrientation,
                    actualStreamOrientation: derivedOrientation,
                    screenWidth: dims.width,
                    screenHeight: dims.height,
                },
            },
        };
    });
}
