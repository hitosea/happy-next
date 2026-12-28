import { describe, expect, it } from 'vitest';
import { localSettingsDefaults, localSettingsParse } from './localSettings';

describe('localSettings session project collapse state', () => {
    it('defaults to all project groups expanded', () => {
        expect(localSettingsParse({}).collapsedSessionProjectGroups).toEqual({});
        expect(localSettingsDefaults.collapsedSessionProjectGroups).toEqual({});
    });

    it('preserves collapsed project groups across persistence parsing', () => {
        const collapsedSessionProjectGroups = {
            'path:%2FUsers%2Fme%2Fproject': true,
            'path:': true,
        };

        expect(localSettingsParse({ collapsedSessionProjectGroups }).collapsedSessionProjectGroups)
            .toEqual(collapsedSessionProjectGroups);
    });

    it('defaults to empty expanded subsession branches and preserves them across persistence parsing', () => {
        expect(localSettingsParse({}).expandedSubsessionBranches).toEqual({});
        expect(localSettingsDefaults.expandedSubsessionBranches).toEqual({});

        const expandedSubsessionBranches = {
            'parent-1': true,
            'parent-2': 10,
            'child-2': false,
        };
        expect(localSettingsParse({ expandedSubsessionBranches }).expandedSubsessionBranches)
            .toEqual(expandedSubsessionBranches);
    });
});

describe('localSettings terminal state', () => {
    it('defaults to no order, no names and no remembered target', () => {
        expect(localSettingsParse({}).terminalTabOrder).toEqual([]);
        expect(localSettingsParse({}).terminalTabNames).toEqual({});
        expect(localSettingsParse({}).terminalNewTarget).toBeNull();
        expect(localSettingsDefaults.terminalTabOrder).toEqual([]);
        expect(localSettingsDefaults.terminalTabNames).toEqual({});
        expect(localSettingsDefaults.terminalNewTarget).toBeNull();
    });

    it('preserves a dragged order and a remembered target across persistence parsing', () => {
        const terminalTabOrder = ['machine_a:term_1', 'machine_b:term_2'];
        const terminalNewTarget = { machineId: 'machine_a', cwd: '/Users/someone/project' };

        const parsed = localSettingsParse({ terminalTabOrder, terminalNewTarget });

        expect(parsed.terminalTabOrder).toEqual(terminalTabOrder);
        expect(parsed.terminalNewTarget).toEqual(terminalNewTarget);
    });

    it('preserves names given to tabs across persistence parsing', () => {
        const terminalTabNames = { 'machine_a:term_1': 'build server', 'machine_b:term_2': 'logs' };

        expect(localSettingsParse({ terminalTabNames }).terminalTabNames).toEqual(terminalTabNames);
    });

    it('falls back to every default for a malformed target', () => {
        // One unparsable field fails the whole object, so this reads as an empty
        // settings file rather than a half-read one. Worth knowing: it costs the
        // order too, not just the target.
        const parsed = localSettingsParse({
            terminalTabOrder: ['machine_a:term_1'],
            terminalNewTarget: { machineId: 5 },
        });

        expect(parsed.terminalNewTarget).toBeNull();
        expect(parsed.terminalTabOrder).toEqual([]);
    });
});

describe('localSettings emulator workbench state', () => {
    it('defaults to no selected machine, no remembered device per machine, and empty quality map', () => {
        expect(localSettingsDefaults.emulatorPanelOpen).toBe(false);
        expect(localSettingsDefaults.emulatorPanelWidth).toBeNull();
        expect(localSettingsDefaults.emulatorSelectedMachineId).toBeNull();
        expect(localSettingsDefaults.emulatorActiveDeviceByMachine).toEqual({});
        expect(localSettingsDefaults.emulatorQualityByMachine).toEqual({});

        const parsed = localSettingsParse({});
        expect(parsed.emulatorPanelOpen).toBe(false);
        expect(parsed.emulatorPanelWidth).toBeNull();
        expect(parsed.emulatorSelectedMachineId).toBeNull();
        expect(parsed.emulatorActiveDeviceByMachine).toEqual({});
        expect(parsed.emulatorQualityByMachine).toEqual({});
    });

    it('preserves selected machine, per-machine active devices, and per-machine quality across persistence parsing', () => {
        const parsed = localSettingsParse({
            emulatorPanelOpen: true,
            emulatorPanelWidth: 420,
            emulatorSelectedMachineId: 'machine_b',
            emulatorActiveDeviceByMachine: {
                machine_a: 'emulator-5554',
                machine_b: 'sim-iphone-16',
            },
            emulatorQualityByMachine: {
                machine_a: 'hd',
                machine_b: 'smooth',
            },
        });

        expect(parsed.emulatorPanelOpen).toBe(true);
        expect(parsed.emulatorPanelWidth).toBe(420);
        expect(parsed.emulatorSelectedMachineId).toBe('machine_b');
        expect(parsed.emulatorActiveDeviceByMachine).toEqual({
            machine_a: 'emulator-5554',
            machine_b: 'sim-iphone-16',
        });
        expect(parsed.emulatorQualityByMachine).toEqual({
            machine_a: 'hd',
            machine_b: 'smooth',
        });
    });

    it('gracefully ignores legacy emulatorActiveDeviceByProject field during migration', () => {
        const parsed = localSettingsParse({
            emulatorPanelOpen: true,
            emulatorActiveDeviceByProject: { 'machine_a:/repo': 'emulator-5554' },
        });

        expect(parsed.emulatorPanelOpen).toBe(true);
        expect(parsed.emulatorSelectedMachineId).toBeNull();
        expect(parsed.emulatorActiveDeviceByMachine).toEqual({});
    });
});

describe('localSettings computer workbench state', () => {
    it('defaults to closed panel, no remembered machine/target, empty quality/foreground maps', () => {
        expect(localSettingsDefaults.computerPanelOpen).toBe(false);
        expect(localSettingsDefaults.computerSelectedMachineId).toBeNull();
        expect(localSettingsDefaults.computerQualityByMachine).toEqual({});
        expect(localSettingsDefaults.computerTargetByMachine).toEqual({});
        expect(localSettingsDefaults.computerForegroundByMachine).toEqual({});

        const parsed = localSettingsParse({});
        expect(parsed.computerPanelOpen).toBe(false);
        expect(parsed.computerSelectedMachineId).toBeNull();
        expect(parsed.computerQualityByMachine).toEqual({});
        expect(parsed.computerTargetByMachine).toEqual({});
        expect(parsed.computerForegroundByMachine).toEqual({});
    });

    it('preserves panel width, selected machine, targets, quality, and foreground mode across persistence parsing', () => {
        const parsed = localSettingsParse({
            computerPanelOpen: true,
            computerSelectedMachineId: 'machine_b',
            computerQualityByMachine: {
                machine_a: 'smooth',
                machine_b: 'hd60',
            },
            computerTargetByMachine: {
                machine_a: { kind: 'display' },
                machine_b: {
                    kind: 'window',
                    app: 'com.apple.Safari',
                    windowId: 'win-9',
                    windowIndex: 1,
                },
            },
            computerForegroundByMachine: {
                machine_a: false,
                machine_b: true,
            },
        });

        expect(parsed.computerPanelOpen).toBe(true);
        expect(parsed.computerSelectedMachineId).toBe('machine_b');
        expect(parsed.computerQualityByMachine).toEqual({
            machine_a: 'smooth',
            machine_b: 'hd60',
        });
        expect(parsed.computerTargetByMachine).toEqual({
            machine_a: { kind: 'display' },
            machine_b: {
                kind: 'window',
                app: 'com.apple.Safari',
                windowId: 'win-9',
                windowIndex: 1,
            },
        });
        expect(parsed.computerForegroundByMachine).toEqual({
            machine_a: false,
            machine_b: true,
        });
    });
});
