import { describe, expect, it } from 'vitest';
import type { ComputerDoctorReport, ComputerWindowListWindow } from 'happy-wire';
import {
    buildComputerQualityUiSpec,
    buildComputerWindowTarget,
    classifyComputerStreamHealth,
    COMPUTER_LATENCY_THRESHOLDS,
    COMPUTER_QUALITY_ORDER,
    COMPUTER_QUALITY_SPECS,
    computerDoctorNeedsSetup,
    computerStreamTargetKey,
    computerStreamTargetsEqual,
    describeComputerCapabilities,
    describeComputerWindow,
    formatComputerTargetLabel,
    getComputerDoctorPermissionStates,
    getComputerQualityUiSpec,
    isComputerPermissionGranted,
    isComputerPermissionMissing,
    normalizeComputerStreamTarget,
    resolveInitialComputerTransport,
    summarizeComputerDoctor,
} from './computerTypes';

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

function makeWindow(overrides?: Partial<ComputerWindowListWindow>): ComputerWindowListWindow {
    return {
        id: 'win-1',
        index: 0,
        title: 'Project — Editor',
        width: 1440,
        height: 900,
        isMinimized: false,
        isMain: true,
        ...overrides,
    };
}

describe('computer quality specs', () => {
    it('exposes five presets in canonical order with wire-backed specs', () => {
        expect(COMPUTER_QUALITY_ORDER).toEqual(['smooth', 'standard', 'hd', 'hd60', 'native']);
        expect(Object.keys(COMPUTER_QUALITY_SPECS)).toEqual([...COMPUTER_QUALITY_ORDER]);

        expect(COMPUTER_QUALITY_SPECS.smooth).toMatchObject({
            id: 'smooth',
            label: 'Smooth',
            maxSize: 720,
            maxFps: 24,
            bitRateBps: 800_000,
            jpegQuality: 55,
            specLabel: '720p · 24fps',
        });
        expect(COMPUTER_QUALITY_SPECS.hd60).toMatchObject({
            id: 'hd60',
            label: 'Ultra',
            maxSize: 1440,
            maxFps: 60,
            specLabel: '1440p · 60fps',
        });
        expect(COMPUTER_QUALITY_SPECS.native).toMatchObject({
            id: 'native',
            label: 'Native',
            maxSize: 0,
            maxFps: 60,
            specLabel: 'Native · 60fps',
        });
    });

    it('builds UI specs from custom wire specs and falls back to smooth', () => {
        expect(
            buildComputerQualityUiSpec('hd', {
                preset: 'hd',
                label: 'HD Custom',
                maxSize: 1366,
                maxFps: 30,
                bitRateBps: 2_000_000,
                jpegQuality: 80,
            }),
        ).toMatchObject({ id: 'hd', label: 'HD Custom', specLabel: '1366p · 30fps' });
        expect(getComputerQualityUiSpec('native').id).toBe('native');
        expect(getComputerQualityUiSpec(null).id).toBe('smooth');
    });
});

describe('computer stream target helpers', () => {
    it('normalizes display and window targets', () => {
        expect(normalizeComputerStreamTarget(null)).toEqual({ kind: 'display' });
        expect(normalizeComputerStreamTarget({ kind: 'display', displayId: '  ' })).toEqual({
            kind: 'display',
        });
        expect(
            normalizeComputerStreamTarget({ kind: 'display', displayId: ' main ' }),
        ).toEqual({ kind: 'display', displayId: 'main' });
        expect(
            normalizeComputerStreamTarget({
                kind: 'window',
                app: ' com.apple.Safari ',
                windowId: ' w-9 ',
                windowIndex: 3,
            }),
        ).toEqual({ kind: 'window', app: 'com.apple.Safari', windowId: 'w-9' });
        expect(
            normalizeComputerStreamTarget({
                kind: 'window',
                app: 'Safari',
                windowIndex: 2,
            }),
        ).toEqual({ kind: 'window', app: 'Safari', windowIndex: 2 });
        expect(normalizeComputerStreamTarget({ kind: 'window', app: '   ' })).toEqual({
            kind: 'display',
        });
    });

    it('builds stable target keys and compares targets by key', () => {
        expect(computerStreamTargetKey({ kind: 'display' })).toBe('display:primary');
        expect(computerStreamTargetKey({ kind: 'window', app: 'Safari', windowId: 'w-1' })).toBe(
            'window:Safari:id=w-1',
        );
        expect(
            computerStreamTargetKey({ kind: 'window', app: 'Safari', windowIndex: 2 }),
        ).toBe('window:Safari:index=2');
        expect(
            computerStreamTargetsEqual(
                { kind: 'window', app: 'Safari', windowIndex: 2 },
                { kind: 'window', app: 'Safari', windowIndex: 2 },
            ),
        ).toBe(true);
        expect(
            computerStreamTargetsEqual(
                { kind: 'display' },
                { kind: 'window', app: 'Safari' },
            ),
        ).toBe(false);
    });

    it('builds window targets preferring id, then index, then active', () => {
        expect(buildComputerWindowTarget('Safari', { id: 'win-7', index: 1, title: 'Docs' })).toEqual({
            kind: 'window',
            app: 'Safari',
            windowId: 'win-7',
        });
        expect(buildComputerWindowTarget('Safari', { id: null, index: 4, title: 'Docs' })).toEqual({
            kind: 'window',
            app: 'Safari',
            windowIndex: 4,
        });
        expect(buildComputerWindowTarget('Safari', null)).toEqual({
            kind: 'window',
            app: 'Safari',
        });
        expect(buildComputerWindowTarget('  ', null)).toBeNull();
    });

    it('formats target and window display labels', () => {
        expect(formatComputerTargetLabel({ kind: 'display' }, { displayLabel: '整屏' })).toBe(
            '整屏',
        );
        expect(
            formatComputerTargetLabel(
                { kind: 'window', app: 'com.apple.Safari', windowId: 'w1' },
                {
                    appNames: { 'com.apple.Safari': 'Safari' },
                    windowTitle: 'Docs',
                },
            ),
        ).toBe('Safari · Docs');
        const window = describeComputerWindow(makeWindow({ title: '  ', width: 1280, height: 720 }), 'Untitled');
        expect(window.title).toBe('Untitled');
        expect(window.subtitle).toBe('1280×720');
        expect(window.id).toBe('win-1');
    });
});

describe('computer doctor and permission helpers', () => {
    it('summarizes a healthy report with granted permissions', () => {
        const report = makeDoctor();
        const summary = summarizeComputerDoctor(report);
        expect(summary.ok).toBe(true);
        expect(summary.hasIssues).toBe(false);
        expect(summary.hasPermissionIssues).toBe(false);
        expect(summary.permissions.map((p) => [p.id, p.granted, p.missing])).toEqual([
            ['accessibility', true, false],
            ['screenshots', true, false],
        ]);
        expect(isComputerPermissionGranted(report, 'accessibility')).toBe(true);
        expect(isComputerPermissionMissing(report, 'screenshots')).toBe(false);
        expect(computerDoctorNeedsSetup(report)).toBe(false);
    });

    it('surfaces missing permissions and recommendations', () => {
        const report = makeDoctor({
            ok: false,
            accessibility: { id: 'accessibility', status: 'not-granted', detail: 'Enable it' },
            screenRecording: { id: 'screenshots', status: 'not-granted' },
            missing: ['Accessibility', 'Screen Recording'],
            recommendations: ['Grant permissions in System Settings'],
        });
        const summary = summarizeComputerDoctor(report);
        expect(summary.hasIssues).toBe(true);
        expect(summary.hasPermissionIssues).toBe(true);
        expect(summary.missingPermissions.map((p) => p.id)).toEqual([
            'accessibility',
            'screenshots',
        ]);
        expect(summary.permissions[0].labelKey).toBe('computerPanel.permissionAccessibility');
        expect(summary.permissions[0].detail).toBe('Enable it');
        expect(summary.missing).toEqual(['Accessibility', 'Screen Recording']);
        expect(summary.recommendations).toEqual(['Grant permissions in System Settings']);
        expect(isComputerPermissionGranted(report, 'accessibility')).toBe(false);
        expect(isComputerPermissionMissing(report, 'accessibility')).toBe(true);
        expect(computerDoctorNeedsSetup(report)).toBe(true);
        expect(getComputerDoctorPermissionStates(null)).toEqual([]);
    });

    it('treats null report as non-issue and describes capabilities', () => {
        expect(summarizeComputerDoctor(null)).toMatchObject({
            ok: false,
            hasIssues: false,
            hasPermissionIssues: false,
        });
        expect(computerDoctorNeedsSetup(null)).toBe(false);
        expect(describeComputerCapabilities(null)).toBeNull();
        expect(
            describeComputerCapabilities({
                platform: 'linux',
                provider: 'at-spi',
                providerVersion: '2.0',
                protocolVersion: 1,
                supports: {
                    apps: { list: true, bundleIds: false, pids: true, launch: true },
                    windows: {
                        list: true,
                        targetById: true,
                        targetByIndex: true,
                        focus: true,
                        moveResize: false,
                    },
                    observation: {
                        screenshot: true,
                        annotatedScreenshot: false,
                        elementFrames: false,
                        ocr: false,
                        treeDiff: false,
                        disabledState: false,
                    },
                    actions: {
                        click: true,
                        typeText: true,
                        typeTextElement: false,
                        pressKey: true,
                        hotkey: true,
                        pasteText: true,
                        scroll: true,
                        drag: true,
                        setValue: false,
                        performAction: false,
                    },
                    surfaces: {
                        menus: false,
                        dialogs: true,
                        dock: false,
                        menubar: false,
                    },
                    input: { background: true },
                },
                directStream: {
                    urls: ['ws://192.168.1.5:54321/computer'],
                    token: 'tok',
                    version: 1,
                    webrtc: true,
                },
            }),
        ).toEqual({
            platform: 'linux',
            provider: 'at-spi 2.0',
            supportsBackground: true,
            hasDirectStream: true,
            supportsWebRtc: true,
        });
    });
});

describe('computer stream health classification & runtime helpers', () => {
    it('classifies errors, transitions and latency tiers with hysteresis', () => {
        expect(
            classifyComputerStreamHealth({
                hasError: true,
                isTransitional: false,
                latencyMs: 10,
                hasLatencySample: true,
            }),
        ).toBe('poor');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: true,
                latencyMs: 10,
                hasLatencySample: true,
            }),
        ).toBe('warn');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: false,
                latencyMs: 0,
                hasLatencySample: false,
            }),
        ).toBe('excellent');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: false,
                latencyMs: 80,
                hasLatencySample: true,
            }),
        ).toBe('excellent');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: false,
                latencyMs: 200,
                hasLatencySample: true,
            }),
        ).toBe('good');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: false,
                latencyMs: 800,
                hasLatencySample: true,
            }),
        ).toBe('fair');
        expect(
            classifyComputerStreamHealth({
                hasError: false,
                isTransitional: false,
                latencyMs: 1200,
                hasLatencySample: true,
            }),
        ).toBe('warn');
        expect(COMPUTER_LATENCY_THRESHOLDS.fairMaxMs).toBe(1000);
        expect(resolveInitialComputerTransport(true)).toBe('ws-webcodecs');
        expect(resolveInitialComputerTransport(false)).toBe('ws-jpeg');
    });
});
