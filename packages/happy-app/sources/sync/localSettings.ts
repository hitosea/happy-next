import * as z from 'zod';

const ComputerTargetPreferenceSchema = z.object({
    kind: z.enum(['display', 'window']),
    displayId: z.string().trim().min(1).optional(),
    app: z.string().trim().min(1).optional(),
    windowId: z.string().trim().min(1).optional(),
    windowIndex: z.number().int().nonnegative().optional(),
});

//
// Schema
//

export const LocalSettingsSchema = z.object({
    // Developer settings (device-specific)
    debugMode: z.boolean().describe('Enable debug logging'),
    devModeEnabled: z.boolean().describe('Enable developer menu in settings'),
    themePreference: z.enum(['light', 'dark', 'adaptive']).describe('Theme preference: light, dark, or adaptive (follows system)'),
    hideNotificationsWhenActive: z.boolean().describe('Hide all notifications while the app is active'),
    hideSessionNotificationsWhenActive: z.boolean().describe('Hide notifications for the currently open session while the app is active'),
    desktopCloseToTray: z.boolean().describe('Hide the desktop window to the system tray when it is closed'),
    desktopNotificationsEnabled: z.boolean().describe('Show native desktop notifications for new messages'),
    desktopAutostartEnabled: z.boolean().describe('Launch the desktop app when the user signs in'),
    desktopGlobalShortcutEnabled: z.boolean().describe('Enable the global show/hide desktop shortcut'),
    // Session list UI state (device-specific)
    sessionListSelectedTab: z.string().nullable().describe('Persisted selected tab in the session list ("all" / "shared" / "sharedByMe" / a machineId)'),
    machineNameCache: z.record(z.string(), z.string()).describe('Cached machineId -> display name, so machine tabs keep their names before machines sync on restart'),
    collapsedSessionProjectGroups: z.record(z.string(), z.boolean()).describe('Collapsed project paths in the active session list'),
    collapsedSessionMachineSections: z.record(z.string(), z.boolean()).describe('Collapsed machine sections in the "All machines" session list, by section id'),
    expandedSubsessionBranches: z.record(z.string(), z.union([z.boolean(), z.number().int().positive()])).describe('Expanded/collapsed state of subsession branches in the session list, keyed by parent session id (true = all, false = explicitly collapsed, positive int = extra items revealed)'),
    webSidebarWidth: z.number().finite().nullable().describe('Persisted web sidebar width in pixels'),
    // Terminal UI state (device-specific)
    terminalTabOrder: z.array(z.string()).describe('Order the terminal tabs were dragged into, by terminalTabKey'),
    terminalTabNames: z.record(z.string(), z.string()).describe('Names given to terminal tabs by hand, by terminalTabKey'),
    terminalNewTarget: z.object({ machineId: z.string(), cwd: z.string() }).nullable().describe('Machine and directory chosen the last time a terminal was started'),
    terminalPanelOpen: z.boolean().describe('Whether the bottom terminal panel was left open (web and desktop)'),
    terminalPanelHeight: z.number().finite().nullable().describe('Height the bottom terminal panel was dragged to, in pixels'),
    terminalPanelListWidth: z.number().finite().nullable().describe('Width the terminal list beside the bottom panel was dragged to, in pixels'),
    // Emulator panel UI state (device-specific, web and desktop)
    emulatorPanelOpen: z.boolean().describe('Whether the right mobile emulator panel was left open (web and desktop)'),
    emulatorPanelWidth: z.number().finite().nullable().describe('Width the right mobile emulator panel was dragged to, in pixels'),
    emulatorSelectedMachineId: z.string().nullable().describe('Selected machine id in the mobile emulator workbench'),
    emulatorActiveDeviceByMachine: z.record(z.string(), z.string()).describe('Last attached/viewed emulator device id per machine'),
    emulatorQualityByMachine: z.record(z.string(), z.enum(['smooth', 'standard', 'hd', 'hd60', 'native'])).describe('Last selected emulator stream quality preset per machine'),
    // Computer workbench UI state (device-specific, web and desktop)
    computerPanelOpen: z.boolean().describe('Whether the right computer workbench panel was left open (web and desktop)'),
    computerSelectedMachineId: z.string().nullable().describe('Selected machine id in the computer workbench'),
    computerQualityByMachine: z.record(z.string(), z.enum(['smooth', 'standard', 'hd', 'hd60', 'native'])).describe('Last selected computer stream quality preset per machine'),
    computerTargetByMachine: z.record(z.string(), ComputerTargetPreferenceSchema).describe('Last selected desktop stream target (display or application window) per machine'),
    computerForegroundByMachine: z.record(z.string(), z.boolean()).describe('Whether foreground control mode (restoreWindow) is enabled per machine'),
});

//
// NOTE: Local settings are device-specific and should NOT be synced.
// These are preferences that make sense to be different on each device.
//

const LocalSettingsSchemaPartial = LocalSettingsSchema.passthrough().partial();

export type LocalSettings = z.infer<typeof LocalSettingsSchema>;

//
// Defaults
//

export const localSettingsDefaults: LocalSettings = {
    debugMode: false,
    devModeEnabled: false,
    themePreference: 'adaptive',
    hideNotificationsWhenActive: false,
    hideSessionNotificationsWhenActive: false,
    desktopCloseToTray: true,
    desktopNotificationsEnabled: true,
    desktopAutostartEnabled: false,
    desktopGlobalShortcutEnabled: true,
    sessionListSelectedTab: null,
    machineNameCache: {},
    collapsedSessionProjectGroups: {},
    collapsedSessionMachineSections: {},
    expandedSubsessionBranches: {},
    webSidebarWidth: null,
    terminalTabOrder: [],
    terminalTabNames: {},
    terminalNewTarget: null,
    terminalPanelOpen: false,
    terminalPanelHeight: null,
    terminalPanelListWidth: null,
    emulatorPanelOpen: false,
    emulatorPanelWidth: null,
    emulatorSelectedMachineId: null,
    emulatorActiveDeviceByMachine: {},
    emulatorQualityByMachine: {},
    computerPanelOpen: false,
    computerSelectedMachineId: null,
    computerQualityByMachine: {},
    computerTargetByMachine: {},
    computerForegroundByMachine: {},
};
Object.freeze(localSettingsDefaults);

//
// Parsing
//

export function localSettingsParse(settings: unknown): LocalSettings {
    const parsed = LocalSettingsSchemaPartial.safeParse(settings);
    if (!parsed.success) {
        return { ...localSettingsDefaults };
    }
    return { ...localSettingsDefaults, ...parsed.data };
}

//
// Applying changes
//

export function applyLocalSettings(settings: LocalSettings, delta: Partial<LocalSettings>): LocalSettings {
    return { ...localSettingsDefaults, ...settings, ...delta };
}
