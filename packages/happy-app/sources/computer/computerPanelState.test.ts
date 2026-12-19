import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Machine } from '@/sync/storageTypes';
import type { ComputerDoctorReport, ComputerStreamTarget } from 'happy-wire';

import { DESKTOP_DEVICE_ID } from '@/emulator/emulatorTypes';

const localSettings = {
    emulatorPanelOpen: false,
    emulatorSelectedMachineId: null as string | null,
    emulatorActiveDeviceByMachine: {} as Record<string, string>,
    computerPanelOpen: false,
    computerSelectedMachineId: null as string | null,
    computerQualityByMachine: {} as Record<string, 'smooth' | 'standard' | 'hd' | 'hd60' | 'native'>,
    computerTargetByMachine: {} as Record<string, ComputerStreamTarget>,
    computerForegroundByMachine: {} as Record<string, boolean>,
};

let machinesState: Record<string, Machine> = {};

const applyLocalSettings = vi.fn((delta: Partial<typeof localSettings>) => {
    Object.assign(localSettings, delta);
});

vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({
            localSettings,
            machines: machinesState,
            applyLocalSettings,
        }),
    },
    useLocalSetting: vi.fn(),
}));

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

const computerCapabilities = vi.fn();
const computerDoctor = vi.fn();
const computerListApps = vi.fn();
const computerListWindows = vi.fn();
const computerScreenshot = vi.fn();
const requestComputerPermissions = vi.fn();
const sendComputerInput = vi.fn();

vi.mock('./computerClient', () => {
    class ComputerControlRpcError extends Error {
        readonly code: string;
        readonly details?: Record<string, unknown>;
        constructor(code: string, message: string, details?: Record<string, unknown>) {
            super(message);
            this.name = 'ComputerControlRpcError';
            this.code = code;
            this.details = details;
        }
    }
    return {
        ComputerControlRpcError,
        computerCapabilities: (...args: unknown[]) => computerCapabilities(...args),
        computerDoctor: (...args: unknown[]) => computerDoctor(...args),
        computerListApps: (...args: unknown[]) => computerListApps(...args),
        computerListWindows: (...args: unknown[]) => computerListWindows(...args),
        computerScreenshot: (...args: unknown[]) => computerScreenshot(...args),
        requestComputerPermissions: (...args: unknown[]) => requestComputerPermissions(...args),
        sendComputerInput: (...args: unknown[]) => sendComputerInput(...args),
    };
});

const {
    QUALITY_SWITCH_RENDER_TIMEOUT_MS,
    captureComputerScreenshot,
    clearComputerSessionError,
    completeComputerQualitySwitch,
    computerSessionKey,
    computerWindowsKey,
    dismissComputerNotice,
    dismissComputerScreenshot,
    getComputerForegroundMode,
    getComputerQualityForMachine,
    getComputerTargetForMachine,
    markComputerSessionError,
    markComputerStreamConnected,
    openComputerPanel,
    openComputerPermissionsWindow,
    pasteComputerText,
    removeComputerSession,
    refreshComputerApps,
    refreshComputerCapabilities,
    refreshComputerDoctor,
    refreshComputerWindows,
    reportComputerStreamInfo,
    reportComputerStreamRoute,
    resolveSelectedComputerMachine,
    restartComputerSession,
    selectComputerDisplayTarget,
    selectComputerMachine,
    selectComputerTarget,
    selectComputerWindowTarget,
    setComputerForegroundMode,
    setComputerPanelOpen,
    setComputerQuality,
    startComputerSession,
    stopComputerSession,
    toggleComputerPanel,
    toggleComputerForegroundMode,
    typeComputerText,
    updateComputerStreamDimensions,
    useComputerRuntime,
    resetComputerPanelStateForTests,
} = await import('./computerPanelState');

function makeMachine(
    id: string,
    options?: { active?: boolean; displayName?: string; platform?: string },
): Machine {
    return {
        id,
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: options?.active ?? true,
        activeAt: 1000,
        metadata: {
            host: `${id}.local`,
            platform: options?.platform ?? 'darwin',
            happyCliVersion: '1.0.0',
            happyHomeDir: '/tmp/.happy',
            homeDir: '/Users/dev',
            displayName: options?.displayName ?? id,
        },
        metadataVersion: 1,
        daemonState: null,
        daemonStateVersion: 1,
    };
}

function makeDoctor(overrides?: Partial<ComputerDoctorReport>): ComputerDoctorReport {
    return {
        ok: true,
        platform: 'darwin',
        accessibility: { id: 'accessibility', status: 'granted' },
        screenRecording: { id: 'screenshots', status: 'granted' },
        backgroundTransport: { available: true, mode: 'accessibility' },
        helper: { available: true, compiled: true, signed: true },
        missing: [],
        recommendations: [],
        checkedAt: 1000,
        ...overrides,
    };
}

beforeEach(() => {
    localSettings.emulatorPanelOpen = false;
    localSettings.emulatorSelectedMachineId = null;
    localSettings.emulatorActiveDeviceByMachine = {};
    localSettings.computerPanelOpen = false;
    localSettings.computerSelectedMachineId = null;
    localSettings.computerQualityByMachine = {};
    localSettings.computerTargetByMachine = {};
    localSettings.computerForegroundByMachine = {};
    machinesState = {
        m1: makeMachine('m1', { displayName: 'Mac Studio' }),
        m2: makeMachine('m2', { displayName: 'Linux Box', platform: 'linux' }),
    };
    applyLocalSettings.mockClear();
    computerCapabilities.mockReset();
    computerDoctor.mockReset();
    computerListApps.mockReset();
    computerListWindows.mockReset();
    computerScreenshot.mockReset();
    requestComputerPermissions.mockReset();
    sendComputerInput.mockReset();
    resetComputerPanelStateForTests();
});

afterEach(() => {
    resetComputerPanelStateForTests();
    vi.useRealTimers();
});

describe('machine selection and panel visibility', () => {
    it('resolves persisted machine, then first online machine, then first machine', () => {
        expect(resolveSelectedComputerMachine('m2', machinesState)?.id).toBe('m2');
        expect(resolveSelectedComputerMachine('missing', machinesState)?.id).toBe('m1');
        const offlineFirst = {
            m1: makeMachine('m1', { active: false }),
            m2: makeMachine('m2', { active: true }),
        };
        expect(resolveSelectedComputerMachine(null, offlineFirst)?.id).toBe('m2');
        expect(resolveSelectedComputerMachine(null, {})).toBeNull();
    });

    it('toggles panel open state and selects machines', () => {
        setComputerPanelOpen(true);
        expect(localSettings.computerPanelOpen).toBe(true);
        selectComputerMachine('m2');
        expect(localSettings.computerSelectedMachineId).toBe('m2');
        openComputerPanel('m1');
        expect(localSettings.computerSelectedMachineId).toBe('m1');
        expect(localSettings.computerPanelOpen).toBe(true);
    });

    it('opens the unified workbench on DESKTOP_DEVICE_ID for the selected machine and closes when dismissed', () => {
        localSettings.emulatorPanelOpen = false;
        localSettings.computerPanelOpen = false;
        openComputerPanel('m2');
        expect(localSettings.emulatorPanelOpen).toBe(true);
        expect(localSettings.emulatorSelectedMachineId).toBe('m2');
        expect(localSettings.emulatorActiveDeviceByMachine['m2']).toBe(DESKTOP_DEVICE_ID);
        expect(localSettings.computerPanelOpen).toBe(true);

        // Toggling while desktop is active closes the unified drawer.
        toggleComputerPanel();
        expect(localSettings.emulatorPanelOpen).toBe(false);
        expect(localSettings.computerPanelOpen).toBe(false);

        // Toggling while another mobile device is active switches to desktop without closing.
        localSettings.emulatorPanelOpen = true;
        localSettings.emulatorSelectedMachineId = 'm1';
        localSettings.computerSelectedMachineId = 'm1';
        localSettings.emulatorActiveDeviceByMachine = { m1: 'emulator-5554' };
        toggleComputerPanel();
        expect(localSettings.emulatorPanelOpen).toBe(true);
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe(DESKTOP_DEVICE_ID);
        expect(localSettings.computerPanelOpen).toBe(true);

        // Closing the computer panel closes the unified drawer.
        setComputerPanelOpen(false);
        expect(localSettings.computerPanelOpen).toBe(false);
        expect(localSettings.emulatorPanelOpen).toBe(false);
    });
});

describe('openComputerPermissionsWindow', () => {
    it('opens native permissions window with locale, guards concurrent clicks, and shows info notice', async () => {
        let resolveRpc: (value: unknown) => void = () => {};
        requestComputerPermissions.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveRpc = resolve;
                }),
        );

        const first = openComputerPermissionsWindow('m1', {
            permission: 'accessibility',
            locale: 'zh-Hans',
        });
        expect(useComputerRuntime.getState().openingPermissionsByMachine.m1).toBe(true);

        // Second concurrent call is ignored while first is in flight.
        const second = await openComputerPermissionsWindow('m1', { locale: 'zh-Hans' });
        expect(second).toBeNull();
        expect(requestComputerPermissions).toHaveBeenCalledTimes(1);

        resolveRpc({
            platform: 'darwin',
            opened: true,
            alreadyGranted: false,
            supported: true,
            message: 'Opened System Settings',
        });
        const result = await first;
        expect(result?.opened).toBe(true);
        expect(requestComputerPermissions).toHaveBeenCalledWith('m1', {
            permission: 'accessibility',
            locale: 'zh-Hans',
        });
        expect(useComputerRuntime.getState().openingPermissionsByMachine.m1).toBe(false);
        expect(useComputerRuntime.getState().actionNotice).toMatchObject({
            tone: 'info',
            kind: 'permissions-opened',
        });
    });

    it('shows already-granted notice and refreshes doctor when permissions are already granted', async () => {
        requestComputerPermissions.mockResolvedValueOnce({
            platform: 'darwin',
            opened: false,
            alreadyGranted: true,
            supported: true,
            message: 'Already granted',
        });
        computerDoctor.mockResolvedValueOnce(makeDoctor());

        const result = await openComputerPermissionsWindow('m1', { locale: 'en' });
        expect(result?.alreadyGranted).toBe(true);
        expect(useComputerRuntime.getState().actionNotice).toMatchObject({
            tone: 'info',
            kind: 'permissions-already-granted',
        });
        expect(computerDoctor).toHaveBeenCalledWith('m1');
    });

    it('shows error notice when permissions RPC rejects or reports unsupported/not opened', async () => {
        requestComputerPermissions.mockResolvedValueOnce({
            platform: 'linux',
            opened: false,
            alreadyGranted: false,
            supported: false,
            message: 'Not supported on headless Linux',
        });
        await openComputerPermissionsWindow('m1');
        expect(useComputerRuntime.getState().actionNotice).toMatchObject({
            tone: 'warn',
            kind: 'permissions-open-failed',
            detail: 'Not supported on headless Linux',
        });

        requestComputerPermissions.mockRejectedValueOnce(new Error('RPC timeout'));
        const failed = await openComputerPermissionsWindow('m1');
        expect(failed).toBeNull();
        expect(useComputerRuntime.getState().openingPermissionsByMachine.m1).toBe(false);
        expect(useComputerRuntime.getState().actionNotice).toMatchObject({
            tone: 'error',
            kind: 'permissions-open-failed',
            detail: 'RPC timeout',
        });
    });
});

describe('doctor, capabilities, apps, and windows discovery', () => {
    it('refreshes capabilities and doctor reports while tracking loading/error state', async () => {
        computerCapabilities.mockResolvedValue({
            machineId: 'm1',
            platform: 'darwin',
            provider: 'ax',
            providerVersion: '1',
            protocolVersion: 1,
            supports: {},
        });
        await refreshComputerCapabilities('m1');
        expect(useComputerRuntime.getState().capabilitiesByMachine.m1?.provider).toBe('ax');

        const report = makeDoctor();
        computerDoctor.mockResolvedValue(report);
        expect(await refreshComputerDoctor('m1')).toEqual(report);
        expect(useComputerRuntime.getState().doctorByMachine.m1).toEqual(report);
        expect(useComputerRuntime.getState().loadingDoctorByMachine.m1).toBe(false);

        computerDoctor.mockRejectedValue(new Error('permission probe failed'));
        expect(await refreshComputerDoctor('m1')).toBeNull();
        expect(useComputerRuntime.getState().doctorErrorByMachine.m1).toBe(
            'permission probe failed',
        );
        expect(useComputerRuntime.getState().actionNotice?.kind).toBe('doctor-failed');

        // Offline machines are skipped.
        machinesState.m1.active = false;
        computerDoctor.mockClear();
        expect(await refreshComputerDoctor('m1')).toBeNull();
        expect(computerDoctor).not.toHaveBeenCalled();
    });

    it('loads apps, maps them, and surfaces errors', async () => {
        computerListApps.mockResolvedValue({
            apps: [
                { name: 'Safari', bundleId: 'com.apple.Safari', pid: 10, isRunning: true },
                { name: 'Notes', pid: 11, bundleId: null },
            ],
        });
        const apps = await refreshComputerApps('m1');
        expect(computerListApps).toHaveBeenCalledWith('m1', { includeSystem: false });
        expect(apps?.map((a) => a.name)).toEqual(['Safari', 'Notes']);
        expect(useComputerRuntime.getState().appsByMachine.m1).toHaveLength(2);
        expect(useComputerRuntime.getState().loadingAppsByMachine.m1).toBe(false);

        computerListApps.mockRejectedValue(new Error('list failed'));
        expect(await refreshComputerApps('m1')).toBeNull();
        expect(useComputerRuntime.getState().appsErrorByMachine.m1).toBe('list failed');
        expect(useComputerRuntime.getState().actionNotice?.kind).toBe('apps-failed');
    });

    it('loads windows for an app, normalizes numeric ids, and supports target refresh helper', async () => {
        computerListWindows.mockResolvedValue({
            app: { name: 'Safari', bundleId: 'com.apple.Safari', pid: 10 },
            windows: [
                {
                    id: 42 as unknown as string,
                    index: 0,
                    title: 'Docs',
                    width: 1280,
                    height: 720,
                },
            ],
        });
        const response = await refreshComputerWindows('m1', 'com.apple.Safari');
        expect(computerListWindows).toHaveBeenCalledWith('m1', {
            app: 'com.apple.Safari',
            includeMinimized: true,
        });
        expect(response?.windows[0].id).toBe('42');
        expect(
            useComputerRuntime.getState().windowsByAppKey[
                computerWindowsKey('m1', 'com.apple.Safari')
            ],
        ).toHaveLength(1);

        computerListWindows.mockRejectedValue(new Error('windows failed'));
        expect(await refreshComputerWindows('m1', 'com.apple.Safari')).toBeNull();
        expect(
            useComputerRuntime.getState().windowsErrorByAppKey[
                computerWindowsKey('m1', 'com.apple.Safari')
            ],
        ).toBe('windows failed');
    });
});

describe('target and quality selection', () => {
    it('persists display and window stream targets', () => {
        selectComputerTarget('m1', { kind: 'display' });
        expect(getComputerTargetForMachine('m1')).toEqual({ kind: 'display' });
        selectComputerDisplayTarget('m1');
        expect(localSettings.computerTargetByMachine.m1).toEqual({ kind: 'display' });

        selectComputerWindowTarget('m1', 'com.apple.Safari', {
            id: 'win-9',
            index: 1,
            title: 'Docs',
        });
        expect(getComputerTargetForMachine('m1')).toEqual({
            kind: 'window',
            app: 'com.apple.Safari',
            windowId: 'win-9',
        });
        expect(computerSessionKey('m1', 'display:primary')).toBe('m1:display:primary');
    });

    it('removes the active session when switching target or machine', () => {
        localSettings.computerTargetByMachine = { m1: { kind: 'display' } };
        selectComputerMachine('m1');
        const displayKey = startComputerSession('m1', { kind: 'display' }, 'smooth');
        reportComputerStreamRoute('m1', 'display:primary', 'direct', 'ws');
        markComputerStreamConnected('m1', 'display:primary');
        expect(useComputerRuntime.getState().sessionsByTarget[displayKey]?.status).toBe(
            'connected',
        );

        selectComputerWindowTarget('m1', 'com.apple.Safari', {
            id: 'win-9',
            index: 1,
            title: 'Docs',
        });
        // Old target session is removed so its connected state cannot linger.
        expect(
            useComputerRuntime.getState().sessionsByTarget[displayKey],
        ).toBeUndefined();

        const windowKey = startComputerSession(
            'm1',
            { kind: 'window', app: 'com.apple.Safari', windowId: 'win-9' },
            'smooth',
        );
        reportComputerStreamRoute(
            'm1',
            'window:com.apple.Safari:id=win-9',
            'direct',
            'webrtc',
        );
        markComputerStreamConnected('m1', 'window:com.apple.Safari:id=win-9');
        expect(useComputerRuntime.getState().sessionsByTarget[windowKey]?.status).toBe(
            'connected',
        );

        selectComputerMachine('m2');
        expect(
            useComputerRuntime.getState().sessionsByTarget[windowKey],
        ).toBeUndefined();
    });

    it('switches quality only after rendered confirmation, preserves direct route, and auto-settles on timeout', async () => {
        vi.useFakeTimers();
        localSettings.computerQualityByMachine = { m1: 'smooth' };
        localSettings.computerTargetByMachine = { m1: { kind: 'display' } };

        const key = startComputerSession('m1', { kind: 'display' }, 'smooth');
        expect(key).toBe('m1:display:primary');
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe('connecting');

        reportComputerStreamRoute('m1', 'display:primary', 'direct', 'ws');
        markComputerStreamConnected('m1', 'display:primary', {
            width: 1920,
            height: 1080,
            codec: 'h264',
        });
        let session = useComputerRuntime.getState().sessionsByTarget[key];
        expect(session.status).toBe('connected');
        expect(session.route).toBe('direct');
        expect(session.routeDetail).toBe('ws');
        expect(session.width).toBe(1920);

        setComputerQuality('m1', 'hd', { kind: 'display' });
        expect(getComputerQualityForMachine('m1')).toBe('hd');
        session = useComputerRuntime.getState().sessionsByTarget[key];
        expect(session.status).toBe('switching-quality');
        expect(session.quality).toBe('hd');
        expect(session.qualitySwitchSeq).toBeGreaterThan(0);
        // Green direct badge data survives a quality switch.
        expect(session.route).toBe('direct');
        expect(session.routeDetail).toBe('ws');
        const seq = session.qualitySwitchSeq!;

        // Wrong sequence is ignored.
        completeComputerQualitySwitch('m1', 'display:primary', seq + 99);
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe(
            'switching-quality',
        );

        completeComputerQualitySwitch('m1', 'display:primary', seq);
        session = useComputerRuntime.getState().sessionsByTarget[key];
        expect(session.status).toBe('connected');
        expect(session.route).toBe('direct');

        // Timeout fallback also completes switch if no frame confirmation arrives.
        setComputerQuality('m1', 'native', { kind: 'display' });
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe(
            'switching-quality',
        );
        await vi.advanceTimersByTimeAsync(QUALITY_SWITCH_RENDER_TIMEOUT_MS);
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe('connected');
    });
});

describe('stream session lifecycle', () => {
    it('tracks route changes, metadata, dimensions, errors, and restart', () => {
        startComputerSession('m1', { kind: 'display' }, 'smooth');
        reportComputerStreamRoute('m1', 'display:primary', 'direct', 'webrtc');
        reportComputerStreamInfo('m1', 'display:primary', {
            width: 1920,
            height: 1080,
            scale: 2,
            codec: 'h264',
            captureEngine: 'screenCaptureKit',
            deliveryMode: 'background',
        });
        updateComputerStreamDimensions('m1', 'display:primary', {
            width: 2560,
            height: 1440,
            scale: 2,
        });
        markComputerStreamConnected('m1', 'display:primary');
        let session =
            useComputerRuntime.getState().sessionsByTarget['m1:display:primary'];
        expect(session.status).toBe('connected');
        expect(session.routeDetail).toBe('webrtc');
        expect(session.width).toBe(2560);
        expect(session.captureEngine).toBe('screenCaptureKit');

        markComputerSessionError('m1', 'display:primary', 'capture failed');
        session = useComputerRuntime.getState().sessionsByTarget['m1:display:primary'];
        expect(session.status).toBe('error');
        expect(session.errorMessage).toBe('capture failed');

        restartComputerSession('m1', { kind: 'display' }, 'hd');
        session = useComputerRuntime.getState().sessionsByTarget['m1:display:primary'];
        expect(session.status).toBe('connecting');
        expect(session.quality).toBe('hd');

        clearComputerSessionError('m1', 'display:primary');
        expect(
            useComputerRuntime.getState().sessionsByTarget['m1:display:primary'],
        ).toBeUndefined();
    });

    it('stops sessions into disconnected state (clearing route) and removes them cleanly', () => {
        const key = startComputerSession('m1', { kind: 'display' }, 'smooth');
        reportComputerStreamRoute('m1', 'display:primary', 'direct', 'ws');
        markComputerStreamConnected('m1', 'display:primary');
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe(
            'connected',
        );

        stopComputerSession('m1', 'display:primary');
        let session = useComputerRuntime.getState().sessionsByTarget[key];
        expect(session.status).toBe('disconnected');
        expect(session.route).toBeUndefined();
        expect(session.routeDetail).toBeUndefined();
        expect(session.qualitySwitchSeq).toBeUndefined();

        // Starting again transitions a disconnected session back to connecting.
        startComputerSession('m1', { kind: 'display' }, 'smooth');
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe(
            'connecting',
        );

        // Canvas unmount preserves the error view; explicit stop still disconnects.
        markComputerSessionError('m1', 'display:primary', 'boom');
        stopComputerSession('m1', 'display:primary', { preserveError: true });
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe('error');
        stopComputerSession('m1', 'display:primary');
        expect(useComputerRuntime.getState().sessionsByTarget[key].status).toBe(
            'disconnected',
        );

        // Removing without targetKey clears every session on that machine.
        startComputerSession(
            'm1',
            { kind: 'window', app: 'com.apple.Safari', windowId: 'w1' },
            'smooth',
        );
        expect(Object.keys(useComputerRuntime.getState().sessionsByTarget)).toHaveLength(2);
        removeComputerSession('m1');
        expect(useComputerRuntime.getState().sessionsByTarget).toEqual({});

        const otherKey = startComputerSession('m2', { kind: 'display' }, 'smooth');
        removeComputerSession('m2', 'display:primary');
        expect(useComputerRuntime.getState().sessionsByTarget[otherKey]).toBeUndefined();
    });
});

describe('foreground mode & text/paste input', () => {
    it('defaults to background and passes restoreWindow: true only when foreground mode is enabled', async () => {
        sendComputerInput.mockResolvedValue(true);
        expect(getComputerForegroundMode('m1')).toBe(false);

        expect(await typeComputerText('m1', 'display:primary', 'hello')).toBe(true);
        expect(sendComputerInput).toHaveBeenLastCalledWith('m1', 'display:primary', {
            kind: 'text',
            text: 'hello',
        });

        expect(await pasteComputerText('m1', 'display:primary', 'pasted')).toBe(true);
        expect(sendComputerInput).toHaveBeenLastCalledWith('m1', 'display:primary', {
            kind: 'paste',
            text: 'pasted',
        });

        expect(toggleComputerForegroundMode('m1')).toBe(true);
        expect(getComputerForegroundMode('m1')).toBe(true);
        await typeComputerText('m1', 'display:primary', 'front');
        expect(sendComputerInput).toHaveBeenLastCalledWith('m1', 'display:primary', {
            kind: 'text',
            text: 'front',
            restoreWindow: true,
        });
        setComputerForegroundMode('m1', false);
        expect(getComputerForegroundMode('m1')).toBe(false);
    });
});

describe('screenshot capture', () => {
    it('tracks loading state, stores preview data, and reports failures', async () => {
        let resolveShot!: (value: any) => void;
        computerScreenshot.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveShot = resolve;
                }),
        );
        const pending = captureComputerScreenshot('m1', { kind: 'display' });
        expect(useComputerRuntime.getState().capturingScreenshot).toBe(true);

        resolveShot({
            format: 'png',
            width: 1920,
            height: 1080,
            scale: 1,
            dataBase64: 'AQID',
            path: '/tmp/shot.png',
            capturedAt: 1234,
        });
        await pending;

        const state = useComputerRuntime.getState();
        expect(state.capturingScreenshot).toBe(false);
        expect(state.latestScreenshot).toMatchObject({
            machineId: 'm1',
            targetKey: 'display:primary',
            format: 'png',
            mimeType: 'image/png',
            width: 1920,
            height: 1080,
            resolution: '1920×1080',
            dataUrl: 'data:image/png;base64,AQID',
            savedPath: '/tmp/shot.png',
            capturedAt: 1234,
        });
        dismissComputerScreenshot();
        expect(useComputerRuntime.getState().latestScreenshot).toBeNull();

        computerScreenshot.mockRejectedValueOnce(new Error('no screen permission'));
        await captureComputerScreenshot('m1', {
            kind: 'window',
            app: 'com.apple.Safari',
            windowId: 'w1',
        });
        expect(useComputerRuntime.getState().capturingScreenshot).toBe(false);
        expect(useComputerRuntime.getState().actionNotice?.kind).toBe('screenshot-failed');
        expect(computerScreenshot).toHaveBeenLastCalledWith('m1', {
            app: 'com.apple.Safari',
            windowId: 'w1',
            format: 'png',
            includeData: true,
        });
        dismissComputerNotice();
    });
});
