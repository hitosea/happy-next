import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Machine } from '@/sync/storageTypes';
import type { EmulatorDevice } from './emulatorTypes';

const localSettings = {
    computerPanelOpen: false,
    emulatorPanelOpen: false,
    emulatorPanelWidth: null as number | null,
    emulatorSelectedMachineId: null as string | null,
    emulatorActiveDeviceByMachine: {} as Record<string, string>,
    emulatorQualityByMachine: {} as Record<string, 'smooth' | 'standard' | 'hd' | 'hd60' | 'native'>,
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

const emulatorDevices = vi.fn();
const emulatorAttach = vi.fn();
const emulatorDetach = vi.fn();
const emulatorShutdown = vi.fn();
const emulatorSetQuality = vi.fn();
const emulatorRotate = vi.fn();
const emulatorButton = vi.fn();
const emulatorType = vi.fn();
const emulatorScreenshot = vi.fn();

vi.mock('./emulatorClient', () => {
    class EmulatorControlRpcError extends Error {
        readonly code: string;
        readonly details?: Record<string, unknown>;
        constructor(code: string, message: string, details?: Record<string, unknown>) {
            super(message);
            this.name = 'EmulatorControlRpcError';
            this.code = code;
            this.details = details;
        }
    }
    return {
        EmulatorControlRpcError,
        emulatorDevices: (...args: unknown[]) => emulatorDevices(...args),
        emulatorAttach: (...args: unknown[]) => emulatorAttach(...args),
        emulatorDetach: (...args: unknown[]) => emulatorDetach(...args),
        emulatorShutdown: (...args: unknown[]) => emulatorShutdown(...args),
        emulatorSetQuality: (...args: unknown[]) => emulatorSetQuality(...args),
        emulatorRotate: (...args: unknown[]) => emulatorRotate(...args),
        emulatorButton: (...args: unknown[]) => emulatorButton(...args),
        emulatorType: (...args: unknown[]) => emulatorType(...args),
        emulatorScreenshot: (...args: unknown[]) => emulatorScreenshot(...args),
    };
});

const {
    DEFAULT_ACTION_NOTICE_DURATION_MS,
    DESKTOP_DEVICE_ID,
    EMULATOR_PANEL_MAX_WIDTH,
    EMULATOR_PANEL_MIN_WIDTH,
    EMULATOR_PANEL_PAGE_MIN_WIDTH,
    QUALITY_SWITCH_RENDER_TIMEOUT_MS,
    ROTATE_VERIFY_DELAY_MS,
    attachEmulatorDevice,
    captureEmulatorScreenshot,
    clampEmulatorPanelWidth,
    clearEmulatorSessionError,
    completeEmulatorQualitySwitch,
    detachEmulatorDevice,
    dismissEmulatorNotice,
    emulatorSessionKey,
    isDesktopDeviceId,
    openEmulatorPanel,
    refreshMachineDevices,
    resolveSelectedMachine,
    rotateEmulatorDevice,
    selectEmulatorMachine,
    setEmulatorQuality,
    setEmulatorPanelOpen,
    setMachineActiveDevice,
    showEmulatorNotice,
    shutdownEmulatorDevice,
    triggerEmulatorButton,
    typeEmulatorText,
    toggleEmulatorPanel,
    updateLiveSessionDimensions,
    useEmulatorRuntime,
} = await import('./emulatorPanelState');

function makeMachine(id: string, options?: { active?: boolean; displayName?: string; platform?: string }): Machine {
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

function makeDevice(machineId: string, id: string, overrides?: Partial<EmulatorDevice>): EmulatorDevice {
    return {
        id,
        machineId,
        platform: 'android',
        kind: 'avd',
        name: 'Pixel 8',
        osVersion: 'Android 14',
        state: 'booted',
        resolution: { width: 1080, height: 2400 },
        ...overrides,
    };
}

beforeEach(() => {
    localSettings.computerPanelOpen = false;
    localSettings.emulatorPanelOpen = false;
    localSettings.emulatorPanelWidth = null;
    localSettings.emulatorSelectedMachineId = null;
    localSettings.emulatorActiveDeviceByMachine = {};
    localSettings.emulatorQualityByMachine = {};
    machinesState = {
        m1: makeMachine('m1', { displayName: 'Mac Studio' }),
        m2: makeMachine('m2', { displayName: 'Linux Box', platform: 'linux' }),
    };

    applyLocalSettings.mockClear();
    emulatorDevices.mockReset();
    emulatorAttach.mockReset();
    emulatorDetach.mockReset();
    emulatorShutdown.mockReset();
    emulatorSetQuality.mockReset();
    emulatorRotate.mockReset();
    emulatorButton.mockReset();
    emulatorType.mockReset();
    emulatorScreenshot.mockReset();

    dismissEmulatorNotice();
    useEmulatorRuntime.setState({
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
    });
});

afterEach(() => {
    dismissEmulatorNotice();
    vi.useRealTimers();
});

describe('clampEmulatorPanelWidth', () => {
    it('exports desktop-and-iPad-friendly max width (1440) and minimum page width bounds (360)', () => {
        expect(EMULATOR_PANEL_MIN_WIDTH).toBe(310);
        expect(EMULATOR_PANEL_MAX_WIDTH).toBe(1440);
        expect(EMULATOR_PANEL_PAGE_MIN_WIDTH).toBe(360);
    });

    it('allows wide expansion on 1440px and 1920px screens while preserving minimum page width', () => {
        // 1440 - 360 = 1080 available for workbench panel
        expect(clampEmulatorPanelWidth(1200, 1440)).toBe(1080);
        expect(clampEmulatorPanelWidth(960, 1440)).toBe(960);
        // 1920 - 360 = 1560 available, capped by EMULATOR_PANEL_MAX_WIDTH (1440)
        expect(clampEmulatorPanelWidth(1400, 1920)).toBe(1400);
        expect(clampEmulatorPanelWidth(1600, 1920)).toBe(1440);
    });

    it('clamps to EMULATOR_PANEL_MIN_WIDTH on narrow viewports or small requested widths', () => {
        expect(clampEmulatorPanelWidth(200, 1440)).toBe(310);
        // 600 - 360 = 240 < 310, so panel stays at EMULATOR_PANEL_MIN_WIDTH (310)
        expect(clampEmulatorPanelWidth(500, 600)).toBe(310);
        // containerWidth <= 0 falls back to EMULATOR_PANEL_MAX_WIDTH (1440)
        expect(clampEmulatorPanelWidth(1500, 0)).toBe(1440);
    });
});

describe('resolveSelectedMachine', () => {
    it('returns the persisted selected machine when present in machines', () => {
        const offlineSelected = makeMachine('m1', { active: false });
        const onlineOther = makeMachine('m2', { active: true });
        const result = resolveSelectedMachine('m1', { m1: offlineSelected, m2: onlineOther });
        expect(result?.id).toBe('m1');
    });

    it('falls back to the first online machine when selectedMachineId is null or missing', () => {
        const offline = makeMachine('m1', { active: false });
        const online = makeMachine('m2', { active: true });
        expect(resolveSelectedMachine(null, { m1: offline, m2: online })?.id).toBe('m2');
        expect(resolveSelectedMachine('deleted', { m1: offline, m2: online })?.id).toBe('m2');
    });

    it('falls back to the first machine when all machines are offline, or null when empty', () => {
        const offlineA = makeMachine('m1', { active: false });
        const offlineB = makeMachine('m2', { active: false });
        expect(resolveSelectedMachine(null, { m1: offlineA, m2: offlineB })?.id).toBe('m1');
        expect(resolveSelectedMachine(null, {})).toBeNull();
    });
});

describe('independent workbench state & openEmulatorPanel', () => {
    it('selects preferredMachineId when no machine is selected yet', () => {
        openEmulatorPanel('m2');
        expect(localSettings.emulatorSelectedMachineId).toBe('m2');
        expect(localSettings.emulatorPanelOpen).toBe(true);
    });

    it('switches to preferredMachineId when the currently selected machine has no active device', () => {
        selectEmulatorMachine('m1');
        openEmulatorPanel('m2');
        expect(localSettings.emulatorSelectedMachineId).toBe('m2');
        expect(localSettings.emulatorPanelOpen).toBe(true);
    });

    it('switches to preferredMachineId when the currently selected machine only has an errored session', () => {
        selectEmulatorMachine('m1');
        setMachineActiveDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            sessionsByDevice: {
                [emulatorSessionKey('m1', 'emulator-5554')]: {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'error',
                    statusDetail: '',
                    orientation: 'portrait',
                    errorMessage: 'boot failed',
                },
            },
        });

        openEmulatorPanel('m2');
        expect(localSettings.emulatorSelectedMachineId).toBe('m2');
        expect(localSettings.emulatorPanelOpen).toBe(true);
    });

    it('does NOT interrupt an active connected device when opened from a session on another machine', () => {
        selectEmulatorMachine('m1');
        setMachineActiveDevice('m1', 'sim-iphone-16');
        useEmulatorRuntime.setState({
            sessionsByDevice: {
                [emulatorSessionKey('m1', 'sim-iphone-16')]: {
                    machineId: 'm1',
                    deviceId: 'sim-iphone-16',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        });

        openEmulatorPanel('m2');
        expect(localSettings.emulatorSelectedMachineId).toBe('m1');
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe('sim-iphone-16');
        expect(localSettings.emulatorPanelOpen).toBe(true);
    });

    it('remembers active device per machine independently when switching between machines', () => {
        setMachineActiveDevice('m1', 'sim-iphone-16');
        setMachineActiveDevice('m2', 'emulator-5554');

        selectEmulatorMachine('m2');
        expect(localSettings.emulatorActiveDeviceByMachine).toEqual({
            m1: 'sim-iphone-16',
            m2: 'emulator-5554',
        });

        selectEmulatorMachine('m1');
        expect(localSettings.emulatorSelectedMachineId).toBe('m1');
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe('sim-iphone-16');
        expect(localSettings.emulatorActiveDeviceByMachine['m2']).toBe('emulator-5554');
    });

    it('supports selecting DESKTOP_DEVICE_ID as a per-machine active device and toggles the unified drawer cleanly', () => {
        expect(isDesktopDeviceId(DESKTOP_DEVICE_ID)).toBe(true);
        expect(isDesktopDeviceId('emulator-5554')).toBe(false);
        expect(isDesktopDeviceId(null)).toBe(false);

        setMachineActiveDevice('m1', DESKTOP_DEVICE_ID);
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe(DESKTOP_DEVICE_ID);

        setEmulatorPanelOpen(true);
        expect(localSettings.emulatorPanelOpen).toBe(true);

        // Toggling off closes the unified drawer while remembering the active device (desktop).
        toggleEmulatorPanel();
        expect(localSettings.emulatorPanelOpen).toBe(false);
        expect(localSettings.computerPanelOpen).toBe(false);
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe(DESKTOP_DEVICE_ID);

        // Toggling back on reopens the unified drawer with desktop still selected.
        toggleEmulatorPanel();
        expect(localSettings.emulatorPanelOpen).toBe(true);
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe(DESKTOP_DEVICE_ID);
    });
});

describe('refreshMachineDevices', () => {
    it('queries emulatorDevices without projectKey/projectPath and reconciles daemon sessions', async () => {
        setMachineActiveDevice('m2', 'emulator-5554');
        emulatorDevices.mockResolvedValue({
            devices: [
                {
                    id: 'emulator-5554',
                    name: 'Pixel 8',
                    platform: 'android',
                    kind: 'avd',
                    state: 'booted',
                },
                {
                    id: 'emulator-5556',
                    name: 'Pixel 9',
                    platform: 'android',
                    kind: 'avd',
                    state: 'booted',
                },
            ],
            availability: {
                android: { available: true },
                ios: { available: false, reason: 'macOS only' },
            },
            sessions: [
                {
                    projectKey: 'legacy:ignored',
                    machineId: 'm2',
                    projectPath: '/',
                    deviceId: 'emulator-5554',
                    platform: 'android',
                    quality: 'smooth',
                    orientation: 'landscape',
                    status: 'streaming',
                    screenWidth: 2400,
                    screenHeight: 1080,
                },
            ],
        });

        await refreshMachineDevices('m2', { refresh: true });

        expect(emulatorDevices).toHaveBeenCalledTimes(1);
        const [calledMachineId, calledParams] = emulatorDevices.mock.calls[0];
        expect(calledMachineId).toBe('m2');
        expect(calledParams).toEqual({ includeOffline: true, refresh: true });
        expect(calledParams).not.toHaveProperty('projectKey');
        expect(calledParams).not.toHaveProperty('projectPath');

        const session = useEmulatorRuntime.getState().sessionsByDevice['m2:emulator-5554'];
        expect(session).toMatchObject({
            machineId: 'm2',
            deviceId: 'emulator-5554',
            status: 'connected',
            orientation: 'landscape',
            screenWidth: 2400,
            screenHeight: 1080,
        });
        expect(localSettings.emulatorActiveDeviceByMachine['m2']).toBe('emulator-5554');
    });

    it('restores an active daemon session when no remembered device exists for that machine yet', async () => {
        emulatorDevices.mockResolvedValue({
            devices: [
                {
                    id: 'sim-1',
                    name: 'iPhone 16 Pro',
                    platform: 'ios',
                    kind: 'simulator',
                    state: 'booted',
                },
            ],
            availability: {
                android: { available: false },
                ios: { available: true },
            },
            sessions: [
                {
                    projectKey: 'm1:/',
                    machineId: 'm1',
                    projectPath: '/',
                    deviceId: 'sim-1',
                    platform: 'ios',
                    quality: 'smooth',
                    orientation: 'portrait',
                    status: 'attached',
                },
            ],
        });

        await refreshMachineDevices('m1');
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBe('sim-1');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:sim-1']?.status).toBe('connected');
    });

    it('ignores stale out-of-order refresh responses', async () => {
        let resolveFirst!: (value: unknown) => void;
        const firstPromise = new Promise((resolve) => {
            resolveFirst = resolve;
        });

        emulatorDevices
            .mockImplementationOnce(() => firstPromise)
            .mockResolvedValueOnce({
                devices: [
                    {
                        id: 'newer-device',
                        name: 'Newer',
                        platform: 'android',
                        kind: 'avd',
                        state: 'booted',
                    },
                ],
                availability: { android: { available: true }, ios: { available: false } },
                sessions: [],
            });

        const p1 = refreshMachineDevices('m1');
        const p2 = refreshMachineDevices('m1', { refresh: true });
        await p2;

        resolveFirst({
            devices: [
                {
                    id: 'stale-device',
                    name: 'Stale',
                    platform: 'android',
                    kind: 'avd',
                    state: 'booted',
                },
            ],
            availability: { android: { available: true }, ios: { available: false } },
            sessions: [],
        });
        await p1;

        expect(useEmulatorRuntime.getState().devicesByMachine['m1']?.map((d) => d.id)).toEqual([
            'newer-device',
        ]);
    });
});

describe('machine-level emulator control actions', () => {
    it('attachEmulatorDevice does not send fake projectKey/projectPath and tracks resolved device id', async () => {
        const avd = makeDevice('m2', 'avd:Pixel_8', { state: 'shutdown' });
        useEmulatorRuntime.setState({
            devicesByMachine: { m2: [avd] },
        });

        emulatorAttach.mockResolvedValue({
            booted: true,
            device: {
                id: 'emulator-5554',
                name: 'Pixel 8',
                platform: 'android',
                kind: 'avd',
                state: 'booted',
                screenWidth: 1080,
                screenHeight: 2400,
            },
            session: {
                projectKey: 'm2:/',
                machineId: 'm2',
                projectPath: '/',
                deviceId: 'emulator-5554',
                platform: 'android',
                quality: 'smooth',
                orientation: 'portrait',
                status: 'streaming',
            },
        });

        await attachEmulatorDevice('m2', avd);

        expect(emulatorAttach).toHaveBeenCalledTimes(1);
        const [calledMachineId, calledParams] = emulatorAttach.mock.calls[0];
        expect(calledMachineId).toBe('m2');
        expect(calledParams).toEqual({
            deviceId: 'avd:Pixel_8',
            platform: 'android',
            bootIfNeeded: true,
            rebind: true,
            quality: 'smooth',
        });
        expect(calledParams).not.toHaveProperty('projectKey');
        expect(calledParams).not.toHaveProperty('projectPath');

        expect(localSettings.emulatorSelectedMachineId).toBe('m2');
        expect(localSettings.emulatorActiveDeviceByMachine['m2']).toBe('emulator-5554');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m2:avd:Pixel_8']).toBeUndefined();
        expect(useEmulatorRuntime.getState().sessionsByDevice['m2:emulator-5554']?.status).toBe('connected');
    });

    it('detachEmulatorDevice and shutdownEmulatorDevice omit projectKey/projectPath and clear active device', async () => {
        const dev = makeDevice('m1', 'sim-1', { platform: 'ios', kind: 'simulator' });
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:sim-1': {
                    machineId: 'm1',
                    deviceId: 'sim-1',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'sim-1');
        emulatorDetach.mockResolvedValue({ detached: true });
        emulatorShutdown.mockResolvedValue({ shutdown: true });
        emulatorDevices.mockResolvedValue({
            devices: [
                {
                    id: 'sim-1',
                    name: 'Pixel 8',
                    platform: 'ios',
                    kind: 'simulator',
                    state: 'booted',
                },
            ],
            availability: { android: { available: false }, ios: { available: true } },
            sessions: [],
        });

        await detachEmulatorDevice('m1', 'sim-1');

        expect(emulatorDetach).toHaveBeenCalledWith('m1', {
            deviceId: 'sim-1',
            platform: 'ios',
            stopStream: true,
        });
        expect(emulatorDetach.mock.calls[0][1]).not.toHaveProperty('projectKey');
        expect(emulatorDetach.mock.calls[0][1]).not.toHaveProperty('projectPath');
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBeUndefined();
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:sim-1']).toBeUndefined();

        setMachineActiveDevice('m1', 'sim-1');
        await shutdownEmulatorDevice('m1', 'sim-1', true);
        expect(emulatorShutdown).toHaveBeenCalledWith('m1', {
            deviceId: 'sim-1',
            platform: 'ios',
            force: true,
        });
        expect(emulatorShutdown.mock.calls[0][1]).not.toHaveProperty('projectKey');
        expect(emulatorShutdown.mock.calls[0][1]).not.toHaveProperty('projectPath');
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBeUndefined();
    });

    it('setEmulatorQuality, rotate, button, type, and screenshot all omit projectKey/projectPath', async () => {
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:emulator-5554': {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'emulator-5554');

        emulatorSetQuality.mockResolvedValue({ quality: 'hd' });
        emulatorRotate.mockResolvedValue({ orientation: 'landscape', screenWidth: 2400, screenHeight: 1080 });
        emulatorButton.mockResolvedValue({ ok: true });
        emulatorType.mockResolvedValue({ ok: true });
        emulatorScreenshot.mockResolvedValue({
            format: 'png',
            mimeType: 'image/png',
            width: 1080,
            height: 2400,
            dataBase64: 'AAAA',
            capturedAt: 12345,
        });

        await setEmulatorQuality('m1', 'hd', 'emulator-5554');
        expect(localSettings.emulatorQualityByMachine['m1']).toBe('hd');
        expect(emulatorSetQuality).toHaveBeenCalledWith('m1', {
            deviceId: 'emulator-5554',
            platform: 'android',
            quality: 'hd',
        });

        await rotateEmulatorDevice('m1', 'emulator-5554');
        expect(emulatorRotate).toHaveBeenCalledWith('m1', {
            deviceId: 'emulator-5554',
            platform: 'android',
            orientation: 'landscape',
        });
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.orientation).toBe('landscape');

        await triggerEmulatorButton('m1', 'emulator-5554', 'home');
        expect(emulatorButton).toHaveBeenCalledWith('m1', {
            deviceId: 'emulator-5554',
            platform: 'android',
            button: 'home',
            longPress: false,
        });

        const typed = await typeEmulatorText('m1', 'emulator-5554', 'hello', true);
        expect(typed).toBe(true);
        expect(emulatorType).toHaveBeenCalledWith('m1', {
            deviceId: 'emulator-5554',
            platform: 'android',
            text: 'hello',
            paste: false,
            submit: true,
            clearFirst: false,
        });

        await captureEmulatorScreenshot('m1', 'emulator-5554');
        expect(emulatorScreenshot).toHaveBeenCalledWith('m1', {
            deviceId: 'emulator-5554',
            platform: 'android',
            format: 'png',
        });
        expect(useEmulatorRuntime.getState().latestScreenshot?.deviceId).toBe('emulator-5554');

        clearEmulatorSessionError('m1', 'emulator-5554');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']).toBeUndefined();
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBeUndefined();
    });

    it('handles physical iOS device discovery, attach status copy, error reporting, and ffmpeg-locked quality', async () => {
        emulatorDevices.mockResolvedValue({
            devices: [
                {
                    id: '00008130-00112233',
                    name: "Alice's iPhone",
                    platform: 'ios',
                    kind: 'physical',
                    state: 'booted',
                    model: 'iPhone 16 Pro',
                    osVersion: '18.2',
                },
                {
                    id: '00008130-offline',
                    name: 'Test iPad',
                    platform: 'ios',
                    kind: 'physical',
                    state: 'offline',
                    model: 'iPad Pro',
                    osVersion: 'iPadOS 18.1',
                },
            ],
            availability: {
                android: { available: false },
                ios: {
                    available: true,
                    tools: {
                        simctl: false,
                        devicectl: true,
                        iproxy: true,
                        goIos: false,
                        wda: true,
                        ffmpeg: false,
                    },
                },
            },
            sessions: [],
        });

        await refreshMachineDevices('m1');

        const devices = useEmulatorRuntime.getState().devicesByMachine['m1'];
        expect(devices).toHaveLength(2);
        expect(devices?.[0]).toMatchObject({
            id: '00008130-00112233',
            platform: 'ios',
            kind: 'physical',
            state: 'booted',
            model: 'iPhone 16 Pro',
            osVersion: 'iOS 18.2',
        });
        expect(devices?.[1]).toMatchObject({
            id: '00008130-offline',
            platform: 'ios',
            kind: 'physical',
            state: 'offline',
            model: 'iPad Pro',
            osVersion: 'iPadOS 18.1',
        });

        // Verify attach uses physical iOS connecting copy and captures WDA setup errors cleanly.
        let rejectAttach!: (err: Error) => void;
        emulatorAttach.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectAttach = reject;
                }),
        );

        const attachPromise = attachEmulatorDevice('m1', devices![0]);
        const inFlightSession = useEmulatorRuntime.getState().sessionsByDevice['m1:00008130-00112233'];
        expect(inFlightSession?.status).toBe('attaching');
        expect(inFlightSession?.statusDetail).toBe('Connecting iOS device stream…');

        rejectAttach(new Error('WebDriverAgent is not installed. Run happy emulator setup-wda on the Mac.'));
        await attachPromise;

        const failedSession = useEmulatorRuntime.getState().sessionsByDevice['m1:00008130-00112233'];
        expect(failedSession?.status).toBe('error');
        expect(failedSession?.errorMessage).toContain('setup-wda');

        // When connected on a Mac without ffmpeg, setEmulatorQuality skips the switching overlay.
        useEmulatorRuntime.setState((state) => ({
            sessionsByDevice: {
                ...state.sessionsByDevice,
                'm1:00008130-00112233': {
                    machineId: 'm1',
                    deviceId: '00008130-00112233',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        }));
        let resolveQuality!: (v: unknown) => void;
        emulatorSetQuality.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveQuality = resolve;
                }),
        );
        const qualityPromise = setEmulatorQuality('m1', 'hd', '00008130-00112233');
        expect(
            useEmulatorRuntime.getState().sessionsByDevice['m1:00008130-00112233']?.status,
        ).toBe('connected');
        resolveQuality({ quality: 'hd' });
        await qualityPromise;
    });
});

describe('interaction feedback states (shutdown, rotate, screenshot, notices)', () => {
    it('tracks shuttingDownByDevice until post-shutdown device refresh completes', async () => {
        const sim = makeDevice('m1', 'sim-1', { platform: 'ios', kind: 'simulator', state: 'booted' });
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [sim] },
            sessionsByDevice: {
                'm1:sim-1': {
                    machineId: 'm1',
                    deviceId: 'sim-1',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'sim-1');

        let resolveShutdown!: (v: unknown) => void;
        let resolveRefresh!: (v: unknown) => void;
        emulatorShutdown.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveShutdown = resolve;
                }),
        );
        emulatorDevices.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveRefresh = resolve;
                }),
        );

        const shutdownPromise = shutdownEmulatorDevice('m1', 'sim-1');
        // Immediately marked shutting-down without blocking other actions
        expect(useEmulatorRuntime.getState().shuttingDownByDevice['m1:sim-1']).toBe(true);
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:sim-1']).toBeUndefined();
        expect(localSettings.emulatorActiveDeviceByMachine['m1']).toBeUndefined();

        // Duplicate shutdown call while in flight is ignored
        await shutdownEmulatorDevice('m1', 'sim-1');
        expect(emulatorShutdown).toHaveBeenCalledTimes(1);

        // Even after shutdown RPC resolves, flag stays true until device list refreshes
        resolveShutdown({ shutdown: true });
        await Promise.resolve();
        await Promise.resolve();
        expect(emulatorDevices).toHaveBeenCalledWith('m1', { includeOffline: true, refresh: true });
        expect(useEmulatorRuntime.getState().shuttingDownByDevice['m1:sim-1']).toBe(true);

        // Once refresh returns shutdown state, flag is cleared cleanly
        resolveRefresh({
            devices: [
                {
                    id: 'sim-1',
                    name: 'iPhone 16',
                    platform: 'ios',
                    kind: 'simulator',
                    state: 'shutdown',
                },
            ],
            availability: { android: { available: false }, ios: { available: true } },
            sessions: [],
        });
        await shutdownPromise;

        expect(useEmulatorRuntime.getState().shuttingDownByDevice['m1:sim-1']).toBeUndefined();
        expect(useEmulatorRuntime.getState().devicesByMachine['m1']?.[0]?.state).toBe('shutdown');
    });

    it('clears shuttingDownByDevice after refresh even when shutdown RPC fails', async () => {
        const sim = makeDevice('m1', 'sim-err', { platform: 'ios', kind: 'simulator', state: 'booted' });
        useEmulatorRuntime.setState({ devicesByMachine: { m1: [sim] } });

        emulatorShutdown.mockRejectedValueOnce(new Error('simctl failed'));
        emulatorDevices.mockResolvedValueOnce({
            devices: [
                {
                    id: 'sim-err',
                    name: 'iPhone 16',
                    platform: 'ios',
                    kind: 'simulator',
                    state: 'booted',
                },
            ],
            availability: { android: { available: false }, ios: { available: true } },
            sessions: [],
        });

        await shutdownEmulatorDevice('m1', 'sim-err');
        expect(useEmulatorRuntime.getState().shuttingDownByDevice['m1:sim-err']).toBeUndefined();
        expect(useEmulatorRuntime.getState().logsByDevice['m1:sim-err']?.[0]?.summary).toBe('shutdown error');
    });

    it('shows warn notice and keeps orientation when rotateEmulatorDevice throws, and prevents double-clicks', async () => {
        const dev = makeDevice('m1', 'iphone-1', { platform: 'ios', kind: 'physical' });
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:iphone-1': {
                    machineId: 'm1',
                    deviceId: 'iphone-1',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                    actualStreamOrientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'iphone-1');

        let rejectRotate!: (err: Error) => void;
        emulatorRotate.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectRotate = reject;
                }),
        );

        const p1 = rotateEmulatorDevice('m1', 'iphone-1');
        expect(useEmulatorRuntime.getState().rotatingByDevice['m1:iphone-1']).toBe(true);

        // Concurrent rotate call while in flight is ignored
        await rotateEmulatorDevice('m1', 'iphone-1');
        expect(emulatorRotate).toHaveBeenCalledTimes(1);

        rejectRotate(new Error('Orientation lock enabled on device'));
        await p1;

        expect(useEmulatorRuntime.getState().rotatingByDevice['m1:iphone-1']).toBeUndefined();
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:iphone-1']?.orientation).toBe('portrait');
        expect(useEmulatorRuntime.getState().actionNotice).toMatchObject({
            tone: 'warn',
            kind: 'rotate-unsupported',
        });
    });

    it('immediately shows rotate-no-effect notice when backend reports unchanged orientation', async () => {
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:emulator-5554': {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                    actualStreamOrientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'emulator-5554');
        emulatorRotate.mockResolvedValueOnce({ orientation: 'portrait' });

        await rotateEmulatorDevice('m1', 'emulator-5554');

        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.orientation).toBe('portrait');
        expect(useEmulatorRuntime.getState().actionNotice).toMatchObject({
            kind: 'rotate-no-effect',
        });
    });

    it('rolls back orientation and shows rotate-no-effect if stream dimensions stay portrait after verify delay', async () => {
        vi.useFakeTimers();
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:emulator-5554': {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                    actualStreamOrientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'emulator-5554');
        emulatorRotate.mockResolvedValueOnce({ orientation: 'landscape' });

        await rotateEmulatorDevice('m1', 'emulator-5554');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.orientation).toBe('landscape');
        expect(useEmulatorRuntime.getState().actionNotice).toBeNull();

        // Stream continues sending portrait frames during verification window
        updateLiveSessionDimensions('m1', 'emulator-5554', {
            width: 1080,
            height: 2400,
            orientation: 'portrait',
        });
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.actualStreamOrientation).toBe('portrait');

        vi.advanceTimersByTime(ROTATE_VERIFY_DELAY_MS);

        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.orientation).toBe('portrait');
        expect(useEmulatorRuntime.getState().actionNotice).toMatchObject({
            kind: 'rotate-no-effect',
        });
    });

    it('keeps rotated orientation without notice when stream dimensions switch to landscape in time', async () => {
        vi.useFakeTimers();
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:emulator-5554': {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                    actualStreamOrientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'emulator-5554');
        emulatorRotate.mockResolvedValueOnce({ orientation: 'landscape' });

        await rotateEmulatorDevice('m1', 'emulator-5554');
        updateLiveSessionDimensions('m1', 'emulator-5554', {
            width: 2400,
            height: 1080,
            orientation: 'landscape',
        });

        vi.advanceTimersByTime(ROTATE_VERIFY_DELAY_MS + 100);

        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.orientation).toBe('landscape');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.actualStreamOrientation).toBe('landscape');
        expect(useEmulatorRuntime.getState().actionNotice).toBeNull();
    });

    it('manages actionNotice auto-dismiss timer safely and clears notice on machine/device switch', () => {
        vi.useFakeTimers();

        const firstId = showEmulatorNotice({ tone: 'warn', kind: 'rotate-unsupported' }, 3000);
        expect(useEmulatorRuntime.getState().actionNotice?.id).toBe(firstId);

        vi.advanceTimersByTime(2000);
        const secondId = showEmulatorNotice({ tone: 'error', kind: 'screenshot-failed' }, 3000);
        expect(useEmulatorRuntime.getState().actionNotice?.id).toBe(secondId);

        // Old timer at t=3000ms must NOT clear the newer notice
        vi.advanceTimersByTime(1500);
        expect(useEmulatorRuntime.getState().actionNotice?.id).toBe(secondId);

        // Newer timer expires at t=5000ms
        vi.advanceTimersByTime(1500);
        expect(useEmulatorRuntime.getState().actionNotice).toBeNull();

        // Switching machine clears active notice
        showEmulatorNotice({ tone: 'info', kind: 'rotate-no-effect' }, DEFAULT_ACTION_NOTICE_DURATION_MS);
        expect(useEmulatorRuntime.getState().actionNotice).not.toBeNull();
        selectEmulatorMachine('m2');
        expect(useEmulatorRuntime.getState().actionNotice).toBeNull();

        // Switching active device clears active notice
        showEmulatorNotice({ tone: 'info', kind: 'rotate-no-effect' }, DEFAULT_ACTION_NOTICE_DURATION_MS);
        expect(useEmulatorRuntime.getState().actionNotice).not.toBeNull();
        setMachineActiveDevice('m2', 'emulator-5556');
        expect(useEmulatorRuntime.getState().actionNotice).toBeNull();
    });

    it('tracks capturingScreenshot during capture and shows error notice on failure', async () => {
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({ devicesByMachine: { m1: [dev] } });

        let rejectShot!: (err: Error) => void;
        emulatorScreenshot.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    rejectShot = reject;
                }),
        );

        const shotPromise = captureEmulatorScreenshot('m1', 'emulator-5554');
        expect(useEmulatorRuntime.getState().capturingScreenshot).toBe(true);

        // Duplicate capture while in flight is ignored
        await captureEmulatorScreenshot('m1', 'emulator-5554');
        expect(emulatorScreenshot).toHaveBeenCalledTimes(1);

        rejectShot(new Error('screencap timeout'));
        await shotPromise;

        expect(useEmulatorRuntime.getState().capturingScreenshot).toBe(false);
        expect(useEmulatorRuntime.getState().actionNotice).toMatchObject({
            tone: 'error',
            kind: 'screenshot-failed',
        });
        expect(useEmulatorRuntime.getState().logsByDevice['m1:emulator-5554']?.[0]?.summary).toBe(
            'screenshot failed',
        );
    });

    it('keeps switching-quality active after RPC until canvas confirms rendered frame, with safety timeout and error rollback', async () => {
        vi.useFakeTimers();
        const dev = makeDevice('m1', 'emulator-5554');
        useEmulatorRuntime.setState({
            devicesByMachine: { m1: [dev] },
            sessionsByDevice: {
                'm1:emulator-5554': {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    status: 'connected',
                    statusDetail: '',
                    orientation: 'portrait',
                },
            },
        });
        setMachineActiveDevice('m1', 'emulator-5554');

        // 1. RPC completes -> stays in switching-quality with qualitySwitchRpcCompleted=true until rendered callback
        let resolveFirst!: (value: unknown) => void;
        emulatorSetQuality.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                }),
        );
        const firstPromise = setEmulatorQuality('m1', 'hd', 'emulator-5554');
        const duringRpc = useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554'];
        expect(duringRpc?.status).toBe('switching-quality');
        expect(duringRpc?.qualitySwitchRpcCompleted).toBe(false);
        const firstSeq = duringRpc?.qualitySwitchSeq;
        expect(typeof firstSeq).toBe('number');

        resolveFirst({ quality: 'hd' });
        await firstPromise;

        const afterRpc = useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554'];
        expect(afterRpc?.status).toBe('switching-quality');
        expect(afterRpc?.qualitySwitchRpcCompleted).toBe(true);
        expect(afterRpc?.qualitySwitchSeq).toBe(firstSeq);

        // Stale seq must not clear active switch
        completeEmulatorQualitySwitch('m1', 'emulator-5554', (firstSeq ?? 0) - 1);
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.status).toBe(
            'switching-quality',
        );

        // Matching rendered seq clears immediately
        completeEmulatorQualitySwitch('m1', 'emulator-5554', firstSeq);
        const settled = useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554'];
        expect(settled?.status).toBe('connected');
        expect(settled?.qualitySwitchSeq).toBeUndefined();
        expect(settled?.qualitySwitchRpcCompleted).toBeUndefined();

        // 2. Rapid consecutive switch while already switching-quality supersedes older seq + safety timeout fallback
        emulatorSetQuality.mockResolvedValueOnce({ quality: 'hd60' });
        emulatorSetQuality.mockResolvedValueOnce({ quality: 'native' });
        const secondPromise = setEmulatorQuality('m1', 'hd60', 'emulator-5554');
        const seq2 = useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.qualitySwitchSeq;
        const thirdPromise = setEmulatorQuality('m1', 'native', 'emulator-5554');
        const seq3 = useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.qualitySwitchSeq;
        expect(seq3).toBeGreaterThan(seq2 ?? 0);
        await Promise.all([secondPromise, thirdPromise]);

        // Stale seq2 callback ignored; seq3 remains active until safety timeout
        completeEmulatorQualitySwitch('m1', 'emulator-5554', seq2);
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.status).toBe(
            'switching-quality',
        );
        vi.advanceTimersByTime(QUALITY_SWITCH_RENDER_TIMEOUT_MS - 1);
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.status).toBe(
            'switching-quality',
        );
        vi.advanceTimersByTime(1);
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.status).toBe('connected');

        // 3. Failed RPC clears switching-quality immediately without waiting for timeout
        emulatorSetQuality.mockRejectedValueOnce(new Error('device busy'));
        await setEmulatorQuality('m1', 'smooth', 'emulator-5554');
        expect(useEmulatorRuntime.getState().sessionsByDevice['m1:emulator-5554']?.status).toBe('connected');
    });
});
