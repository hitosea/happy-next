import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

describe('GitHub desktop and web navigation', () => {
    test('exposes connected GitHub integration in the bottom-left MachineRail', () => {
        const sidebar = readFileSync(join(__dirname, '..', 'components/SidebarView.tsx'), 'utf8');
        const rail = readFileSync(join(__dirname, '..', 'components/MachineRail.tsx'), 'utf8');
        expect(sidebar).toContain('const profile = useProfile()');
        expect(sidebar).toContain("router.navigate('/(app)/github')");
        expect(sidebar).toContain('onGithub={profile.github ? handleGithub : undefined}');
        expect(rail).toContain("label={t('tabs.github')}");
        expect(rail).toContain('<GitHubIcon size={20}');
    });

    test('places workbench toggles in the desktop title bar and sidebar header instead of MachineRail', () => {
        const frame = readFileSync(join(__dirname, '..', 'desktop/DesktopWindowFrame.tsx'), 'utf8');
        const sidebar = readFileSync(join(__dirname, '..', 'components/SidebarView.tsx'), 'utf8');
        const workbench = readFileSync(join(__dirname, '..', 'components/WorkbenchPanelButtons.tsx'), 'utf8');
        const rail = readFileSync(join(__dirname, '..', 'components/MachineRail.tsx'), 'utf8');

        expect(frame).toContain('<WorkbenchPanelButtons variant="titleBar" />');
        expect(frame).not.toContain("router.navigate('/(app)/inbox')");
        expect(frame).not.toContain("router.navigate('/(app)/dootask')");
        expect(frame).not.toContain("router.navigate('/(app)/github')");

        expect(sidebar).toContain('<WorkbenchPanelButtons variant="sidebar" />');
        expect(workbench).toContain('toggleTerminalPanel');
        expect(workbench).toContain('toggleEmulatorPanel');
        expect(rail).not.toContain('onToggleTerminalPanel');
        expect(rail).not.toContain('onToggleEmulatorPanel');
    });

    test('registers a standalone list route with repository selection', () => {
        const layout = readFileSync(join(__dirname, '../app/(app)/_layout.tsx'), 'utf8');
        const page = readFileSync(join(__dirname, '../app/(app)/github/index.tsx'), 'utf8');
        expect(layout).toContain('name="github/index"');
        expect(page).toContain('<GitHubListView onRepoChange={setRepo} repoPickerTriggerRef={repoPickerTriggerRef} />');
        expect(page).toContain('repoPickerTriggerRef.current?.()');
        expect(existsSync(join(__dirname, '../assets/images/navigation/github.png'))).toBe(true);
    });
});
