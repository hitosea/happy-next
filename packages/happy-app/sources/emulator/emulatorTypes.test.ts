import { describe, expect, it } from 'vitest';
import {
    buildQualityUiSpec,
    canShutdownEmulatorDevice,
    EMULATOR_QUALITY_ORDER,
    EMULATOR_QUALITY_SPECS,
    formatEmulatorDeviceSubtitle,
    IOS_WDA_SETUP_COMMAND,
    isIosPhysicalDevice,
    isIosQualityLockedByMissingFfmpeg,
    mapWireEmulatorDevice,
    partitionEmulatorDevicesByState,
    resolveEmulatorAvailabilityReasonKey,
    resolveEmulatorDeviceDisplayState,
    resolveIosPhysicalSetupHint,
    resolveIosToolchainStatus,
    sortBootedEmulatorDevices,
    type EmulatorAttachedSessionStatus,
    type EmulatorAvailability,
    type EmulatorDevice,
} from './emulatorTypes';

function makeDevice(overrides: Partial<EmulatorDevice> = {}): EmulatorDevice {
    return {
        id: '00008130-0011223344556677',
        machineId: 'm1',
        platform: 'ios',
        kind: 'physical',
        name: "Alice's iPhone",
        model: 'iPhone 16 Pro',
        osVersion: 'iOS 18.2',
        state: 'booted',
        resolution: { width: 1179, height: 2556 },
        ...overrides,
    };
}

describe('iOS physical device helpers', () => {
    it('identifies iOS physical devices and blocks shutdown for physical devices only', () => {
        const iosPhysical = makeDevice({ platform: 'ios', kind: 'physical' });
        const iosSimulator = makeDevice({ platform: 'ios', kind: 'simulator' });
        const androidPhysical = makeDevice({ platform: 'android', kind: 'physical' });
        const androidAvd = makeDevice({ platform: 'android', kind: 'avd' });

        expect(isIosPhysicalDevice(iosPhysical)).toBe(true);
        expect(isIosPhysicalDevice(iosSimulator)).toBe(false);
        expect(isIosPhysicalDevice(androidPhysical)).toBe(false);
        expect(isIosPhysicalDevice(androidAvd)).toBe(false);
        expect(isIosPhysicalDevice(null)).toBe(false);
        expect(isIosPhysicalDevice(undefined)).toBe(false);

        expect(canShutdownEmulatorDevice(iosPhysical)).toBe(false);
        expect(canShutdownEmulatorDevice(androidPhysical)).toBe(false);
        expect(canShutdownEmulatorDevice(iosSimulator)).toBe(true);
        expect(canShutdownEmulatorDevice(androidAvd)).toBe(true);
        expect(canShutdownEmulatorDevice(null)).toBe(false);
    });

    it('maps wire iOS physical device fields and normalizes bare iOS version strings', () => {
        const mappedBare = mapWireEmulatorDevice('mac-1', {
            id: '00008130-00112233',
            name: 'Dev iPhone',
            platform: 'ios',
            kind: 'physical',
            state: 'booted',
            model: 'iPhone 15 Pro',
            osVersion: '18.2',
        });
        expect(mappedBare).toMatchObject({
            id: '00008130-00112233',
            machineId: 'mac-1',
            platform: 'ios',
            kind: 'physical',
            state: 'booted',
            model: 'iPhone 15 Pro',
            osVersion: 'iOS 18.2',
        });

        const mappedPrefixed = mapWireEmulatorDevice('mac-1', {
            id: '00008130-offline',
            name: 'Offline iPad',
            platform: 'ios',
            kind: 'physical',
            state: 'offline',
            model: 'iPad Pro',
            osVersion: 'iPadOS 18.1',
        });
        expect(mappedPrefixed.osVersion).toBe('iPadOS 18.1');
        expect(mappedPrefixed.state).toBe('offline');
    });

    it('formats device subtitle with model, OS version, and kind while avoiding duplicate model text', () => {
        expect(
            formatEmulatorDeviceSubtitle(
                { name: "Alice's iPhone", model: 'iPhone 16 Pro', osVersion: 'iOS 18.2' },
                'Physical',
            ),
        ).toBe('iPhone 16 Pro · iOS 18.2 · Physical');

        expect(
            formatEmulatorDeviceSubtitle(
                { name: 'iPhone 16 Pro', model: 'iPhone 16 Pro', osVersion: 'iOS 18.2' },
                'Physical',
            ),
        ).toBe('iOS 18.2 · Physical');

        expect(
            formatEmulatorDeviceSubtitle(
                { name: 'iPhone 16 Pro (USB)', model: 'iPhone 16 Pro', osVersion: 'iOS 18.2' },
                'Physical',
            ),
        ).toBe('iOS 18.2 · Physical');

        expect(
            formatEmulatorDeviceSubtitle(
                { name: 'iPhone 16 Pro', osVersion: 'iOS 18.2' },
                'iOS Simulator',
            ),
        ).toBe('iOS 18.2 · iOS Simulator');
    });
});

describe('resolveIosToolchainStatus', () => {
    it('keeps iOS available on a Mac with physical iOS tools even when simctl is false and simulator list is empty', () => {
        const availability: EmulatorAvailability = {
            android: { available: false },
            ios: {
                available: false,
                reason: 'No Xcode simulator runtimes installed',
                tools: {
                    simctl: false,
                    serveSim: false,
                    devicectl: true,
                    iproxy: true,
                    goIos: false,
                    wda: true,
                    ffmpeg: true,
                },
            },
        };

        expect(resolveIosToolchainStatus(availability, [])).toEqual({
            available: true,
            simulatorAvailable: false,
            physicalAvailable: true,
            wdaMissing: false,
        });
    });

    it('treats goIos or discovered physical iOS devices as available and flags wdaMissing only when explicitly false', () => {
        const goIosOnly: EmulatorAvailability = {
            android: { available: false },
            ios: {
                available: false,
                tools: {
                    simctl: false,
                    goIos: true,
                    wda: false,
                },
            },
        };

        expect(resolveIosToolchainStatus(goIosOnly, [])).toEqual({
            available: true,
            simulatorAvailable: false,
            physicalAvailable: true,
            wdaMissing: true,
        });

        const discoveredDeviceOnly: EmulatorAvailability = {
            android: { available: false },
            ios: {
                available: false,
                tools: { simctl: false },
            },
        };

        expect(resolveIosToolchainStatus(discoveredDeviceOnly, [makeDevice()])).toEqual({
            available: true,
            simulatorAvailable: false,
            physicalAvailable: true,
            wdaMissing: false,
        });
    });

    it('remains backward-compatible with legacy daemons omitting physical iOS tool flags', () => {
        const legacyAvailable: EmulatorAvailability = {
            android: { available: true },
            ios: {
                available: true,
                tools: { simctl: true, serveSim: true, ffmpeg: true },
            },
        };
        expect(resolveIosToolchainStatus(legacyAvailable, [])).toEqual({
            available: true,
            simulatorAvailable: true,
            physicalAvailable: false,
            wdaMissing: false,
        });

        const legacyNoTools: EmulatorAvailability = {
            android: { available: true },
            ios: { available: true },
        };
        expect(resolveIosToolchainStatus(legacyNoTools, [])).toEqual({
            available: true,
            simulatorAvailable: true,
            physicalAvailable: false,
            wdaMissing: false,
        });

        const nonMac: EmulatorAvailability = {
            android: { available: true },
            ios: { available: false, reason: 'macOS only' },
        };
        expect(resolveIosToolchainStatus(nonMac, [])).toEqual({
            available: false,
            simulatorAvailable: false,
            physicalAvailable: false,
            wdaMissing: false,
        });
        expect(resolveIosToolchainStatus(null, [])).toEqual({
            available: false,
            simulatorAvailable: false,
            physicalAvailable: false,
            wdaMissing: false,
        });
    });

    it('still locks iOS quality switching when ffmpeg is explicitly false alongside physical iOS tool flags', () => {
        const availability: EmulatorAvailability = {
            android: { available: false },
            ios: {
                available: true,
                tools: {
                    simctl: false,
                    devicectl: true,
                    iproxy: true,
                    wda: true,
                    ffmpeg: false,
                },
            },
        };
        expect(isIosQualityLockedByMissingFfmpeg('ios', availability)).toBe(true);
    });
});

describe('resolveIosPhysicalSetupHint', () => {
    const iosPhysical = makeDevice({ platform: 'ios', kind: 'physical' });
    const iosSimulator = makeDevice({ platform: 'ios', kind: 'simulator' });
    const androidPhysical = makeDevice({ platform: 'android', kind: 'physical' });

    it('detects WebDriverAgent / setup-wda / WDA errors for physical iOS devices', () => {
        expect(
            resolveIosPhysicalSetupHint(
                iosPhysical,
                'WebDriverAgentRunner is not signed. Run happy emulator setup-wda on the Mac.',
            ),
        ).toEqual({
            kind: 'wda',
            command: IOS_WDA_SETUP_COMMAND,
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'Failed to launch WebDriverAgent on device'),
        ).toEqual({
            kind: 'wda',
            command: IOS_WDA_SETUP_COMMAND,
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, '启动WDA代理失败，请先执行 setup-wda'),
        ).toEqual({
            kind: 'wda',
            command: IOS_WDA_SETUP_COMMAND,
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'WDA health check timed out on port 8100'),
        ).toEqual({
            kind: 'wda',
            command: IOS_WDA_SETUP_COMMAND,
        });
    });

    it('detects Developer Mode / Chinese 开发者模式 / computer trust errors', () => {
        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'Developer Mode is disabled on this iPhone.'),
        ).toEqual({
            kind: 'developer-mode',
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, '设备未开启开发者模式，无法启动调试服务'),
        ).toEqual({
            kind: 'developer-mode',
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'Please unlock device and tap Trust This Computer'),
        ).toEqual({
            kind: 'developer-mode',
        });
    });

    it('returns combined hint when error mentions both WDA and Developer Mode', () => {
        expect(
            resolveIosPhysicalSetupHint(
                iosPhysical,
                'Unable to start WebDriverAgent: Developer Mode must be enabled on iOS 16+.',
            ),
        ).toEqual({
            kind: 'wda-and-developer-mode',
            command: IOS_WDA_SETUP_COMMAND,
        });
    });

    it('detects locked physical iOS devices with higher priority than WDA errors', () => {
        expect(
            resolveIosPhysicalSetupHint(
                iosPhysical,
                'xcodebuild test-without-building -scheme WebDriverAgentRunner failed: Unlock 韦一的iPad to Continue. (Domain=com.apple.dt.deviceprep Code=-3 "The device is locked.")',
            ),
        ).toEqual({
            kind: 'device-locked',
        });

        expect(
            resolveIosPhysicalSetupHint(
                iosPhysical,
                'Failed to launch WebDriverAgentRunner: Unlock 韦一的iPad to Continue',
            ),
        ).toEqual({
            kind: 'device-locked',
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'The device is locked. Please unlock it and retry.'),
        ).toEqual({
            kind: 'device-locked',
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'Error Domain=com.apple.dt.deviceprep Code=-3'),
        ).toEqual({
            kind: 'device-locked',
        });

        expect(
            resolveIosPhysicalSetupHint(iosPhysical, 'iOS 真机已锁屏，无法启动 WebDriverAgent'),
        ).toEqual({
            kind: 'device-locked',
        });
    });

    it('returns null for unrelated errors or non-iOS-physical devices', () => {
        expect(resolveIosPhysicalSetupHint(iosPhysical, 'USB connection timed out')).toBeNull();
        expect(resolveIosPhysicalSetupHint(iosPhysical, '')).toBeNull();
        expect(resolveIosPhysicalSetupHint(iosPhysical, null)).toBeNull();
        expect(
            resolveIosPhysicalSetupHint(iosSimulator, 'WebDriverAgent not installed'),
        ).toBeNull();
        expect(
            resolveIosPhysicalSetupHint(iosSimulator, 'The device is locked'),
        ).toBeNull();
        expect(
            resolveIosPhysicalSetupHint(androidPhysical, 'Developer Mode is disabled'),
        ).toBeNull();
        expect(
            resolveIosPhysicalSetupHint(androidPhysical, 'The device is locked'),
        ).toBeNull();
        expect(resolveIosPhysicalSetupHint(null, 'WebDriverAgent not installed')).toBeNull();
    });
});

describe('emulator device display state and booted sorting', () => {
    it('maps attached session statuses to connected / connecting and falls back to device state', () => {
        const booted = makeDevice({ id: 'd1', state: 'booted' });
        const offline = makeDevice({ id: 'd2', state: 'offline' });
        const shutdown = makeDevice({ id: 'd3', state: 'shutdown' });

        expect(resolveEmulatorDeviceDisplayState(booted, 'connected')).toBe('connected');
        expect(resolveEmulatorDeviceDisplayState(booted, 'switching-quality')).toBe('connected');
        expect(resolveEmulatorDeviceDisplayState(booted, 'booting')).toBe('connecting');
        expect(resolveEmulatorDeviceDisplayState(booted, 'attaching')).toBe('connecting');
        expect(resolveEmulatorDeviceDisplayState(shutdown, 'booting')).toBe('connecting');

        expect(resolveEmulatorDeviceDisplayState(booted, 'error')).toBe('booted');
        expect(resolveEmulatorDeviceDisplayState(booted, undefined)).toBe('booted');
        expect(resolveEmulatorDeviceDisplayState(booted, null)).toBe('booted');
        expect(resolveEmulatorDeviceDisplayState(offline, undefined)).toBe('offline');
        expect(resolveEmulatorDeviceDisplayState(shutdown, 'error')).toBe('shutdown');

        // shutting-down takes highest priority regardless of device state or session status
        expect(resolveEmulatorDeviceDisplayState(booted, undefined, true)).toBe('shutting-down');
        expect(resolveEmulatorDeviceDisplayState(booted, 'connected', true)).toBe('shutting-down');
        expect(resolveEmulatorDeviceDisplayState(booted, 'attaching', true)).toBe('shutting-down');
        expect(resolveEmulatorDeviceDisplayState(shutdown, undefined, true)).toBe('shutting-down');
        expect(resolveEmulatorDeviceDisplayState(booted, 'connected', false)).toBe('connected');
    });

    it('floats connected then connecting devices to the top of booted while preserving relative order', () => {
        const devices: EmulatorDevice[] = [
            makeDevice({ id: 'booted-1', state: 'booted' }),
            makeDevice({ id: 'connecting-1', state: 'booted' }),
            makeDevice({ id: 'booted-2', state: 'booted' }),
            makeDevice({ id: 'connected-1', state: 'booted' }),
            makeDevice({ id: 'offline-1', state: 'offline' }),
            makeDevice({ id: 'connecting-2', state: 'booted' }),
            makeDevice({ id: 'shutdown-booting', state: 'shutdown' }),
            makeDevice({ id: 'connected-2', state: 'booted' }),
            makeDevice({ id: 'booted-err', state: 'booted' }),
            makeDevice({ id: 'shutdown-2', state: 'shutdown' }),
            makeDevice({ id: 'offline-2', state: 'offline' }),
        ];

        const sessionsByKey: Record<string, { status: EmulatorAttachedSessionStatus }> = {
            'm1:connected-1': { status: 'connected' },
            'm1:connected-2': { status: 'switching-quality' },
            'm1:connecting-1': { status: 'attaching' },
            'm1:connecting-2': { status: 'booting' },
            'm1:booted-err': { status: 'error' },
            'm1:shutdown-booting': { status: 'booting' },
            // Session on another machine with the same device id must not affect m1
            'm2:booted-1': { status: 'connected' },
        };

        const originalIds = devices.map((d) => d.id);
        const grouped = partitionEmulatorDevicesByState(
            devices,
            (dev) => sessionsByKey[`m1:${dev.id}`]?.status,
        );

        expect(grouped.booted.map((d) => d.id)).toEqual([
            'connected-1',
            'connected-2',
            'connecting-1',
            'connecting-2',
            'booted-1',
            'booted-2',
            'booted-err',
        ]);
        expect(grouped.offline.map((d) => d.id)).toEqual(['offline-1', 'offline-2']);
        expect(grouped.shutdown.map((d) => d.id)).toEqual(['shutdown-booting', 'shutdown-2']);
        // Does not mutate input array
        expect(devices.map((d) => d.id)).toEqual(originalIds);
    });

    it('sortBootedEmulatorDevices preserves original order when all devices share the same priority', () => {
        const booted = [
            makeDevice({ id: 'a', state: 'booted' }),
            makeDevice({ id: 'b', state: 'booted' }),
            makeDevice({ id: 'c', state: 'booted' }),
        ];
        const sorted = sortBootedEmulatorDevices(booted, () => 'booted');
        expect(sorted.map((d) => d.id)).toEqual(['a', 'b', 'c']);
    });
});

describe('resolveEmulatorAvailabilityReasonKey', () => {
    it('classifies missing Android SDK / adb host messages', () => {
        expect(
            resolveEmulatorAvailabilityReasonKey('android', 'Android SDK / adb not found on host.'),
        ).toBe('android-no-sdk');
        expect(
            resolveEmulatorAvailabilityReasonKey('android', 'adb binary not found on host'),
        ).toBe('android-no-sdk');
        // Platform mismatch must not match
        expect(
            resolveEmulatorAvailabilityReasonKey('ios', 'Android SDK / adb not found on host.'),
        ).toBeNull();
    });

    it('classifies macOS-required iOS toolchain messages (including combined simulator/physical strings)', () => {
        expect(
            resolveEmulatorAvailabilityReasonKey(
                'ios',
                'iOS Simulator requires macOS with Xcode Command Line Tools. Physical iOS: iOS physical device support requires macOS with Xcode Command Line Tools.',
            ),
        ).toBe('ios-requires-macos');
        expect(
            resolveEmulatorAvailabilityReasonKey('ios', 'iOS Simulator requires macOS.'),
        ).toBe('ios-requires-macos');
        // Platform mismatch must not match
        expect(
            resolveEmulatorAvailabilityReasonKey('android', 'Requires macOS'),
        ).toBeNull();
    });

    it('returns null for undefined, empty, or unknown diagnostic reasons', () => {
        expect(resolveEmulatorAvailabilityReasonKey('android', undefined)).toBeNull();
        expect(resolveEmulatorAvailabilityReasonKey('android', '')).toBeNull();
        expect(resolveEmulatorAvailabilityReasonKey('android', 'adb server exited with code 1')).toBeNull();
        expect(resolveEmulatorAvailabilityReasonKey('ios', undefined)).toBeNull();
        expect(resolveEmulatorAvailabilityReasonKey('ios', 'No Xcode simulator runtimes installed')).toBeNull();
    });
});

describe('EMULATOR_QUALITY_ORDER & buildQualityUiSpec', () => {
    it('exposes all five quality tiers in order including native', () => {
        expect(EMULATOR_QUALITY_ORDER).toEqual(['smooth', 'standard', 'hd', 'hd60', 'native']);
        expect(Object.keys(EMULATOR_QUALITY_SPECS)).toEqual(['smooth', 'standard', 'hd', 'hd60', 'native']);
    });

    it('omits 0p pixel prefix for native preset when maxSize <= 0 and keeps fps label', () => {
        expect(EMULATOR_QUALITY_SPECS.native).toEqual({
            id: 'native',
            androidLabel: '60fps',
            iosLabel: '60fps',
            androidFps: 60,
            iosFps: 60,
        });
        expect(EMULATOR_QUALITY_SPECS.native.androidLabel).not.toContain('0p');
        expect(EMULATOR_QUALITY_SPECS.native.iosLabel).not.toContain('0p');

        const custom = buildQualityUiSpec('native', {
            preset: 'native',
            label: 'Native',
            android: { maxSize: 0, maxFps: 60, bitRateBps: 8_000_000 },
            ios: { maxSize: -1, maxFps: 30, bitRateBps: 4_000_000, jpegQuality: 95 },
        });
        expect(custom).toEqual({
            id: 'native',
            androidLabel: '60fps',
            iosLabel: '30fps',
            androidFps: 60,
            iosFps: 30,
        });
    });

    it('formats pixel and fps label for positive maxSize presets', () => {
        expect(EMULATOR_QUALITY_SPECS.smooth.androidLabel).toBe('720p · 24fps');
        expect(EMULATOR_QUALITY_SPECS.standard.androidLabel).toBe('1080p · 30fps');
        expect(EMULATOR_QUALITY_SPECS.hd.androidLabel).toBe('1280p · 30fps');
        expect(EMULATOR_QUALITY_SPECS.hd60.androidLabel).toBe('1440p · 60fps');
    });
});
