import { describe, expect, it } from 'vitest';
import type { ProjectManagedSettingsMap } from 'happy-wire';
import {
    getCustomProjectDisplayName,
    getDefaultProjectName,
    getProjectDisplayName,
    resolveProjectBasePath,
} from './projectDisplayName';
import { getProjectDisplayName as getManagedProjectDisplayName, type Project } from '@/sync/projectManager';

const settings: ProjectManagedSettingsMap = {
    'm1:/home/coder/workspaces/happy-next': { displayName: 'Happy Next' },
    'm1:/home/coder': { displayName: 'Home' },
    'm1:/home/coder/other': { defaultAgent: 'codex' },
    'm2:/home/coder/workspaces/happy-next': { displayName: 'Staging' },
};

describe('resolveProjectBasePath', () => {
    it('is the path itself for a plain project', () => {
        expect(resolveProjectBasePath('/home/coder/app/')).toBe('/home/coder/app');
        expect(resolveProjectBasePath('C:\\work\\app\\')).toBe('C:/work/app');
    });

    it('is the repository for a worktree, from worktreeBasePath or the path', () => {
        expect(resolveProjectBasePath('/repo/app/.dev/worktree/warm-ocean')).toBe('/repo/app');
        expect(resolveProjectBasePath('/repo/app/.dev/worktree/feat/login')).toBe('/repo/app');
        expect(resolveProjectBasePath('/tmp/wt-123', '/repo/app/')).toBe('/repo/app');
    });
});

describe('getDefaultProjectName', () => {
    it('is the directory name, of the repository for a worktree', () => {
        expect(getDefaultProjectName('/home/coder/workspaces/happy-next')).toBe('happy-next');
        expect(getDefaultProjectName('/home/coder/workspaces/happy-next/.dev/worktree/x')).toBe('happy-next');
        expect(getDefaultProjectName('/tmp/wt', { worktreeBasePath: '/repo/api' })).toBe('api');
        expect(getDefaultProjectName('/')).toBe('/');
    });

    it('names the home directory by its real directory', () => {
        expect(getDefaultProjectName('~', { homeDir: '/home/coder' })).toBe('coder');
        expect(getDefaultProjectName('~/src/app', { homeDir: '/home/coder' })).toBe('app');
        expect(getDefaultProjectName('/home/coder')).toBe('coder');
    });
});

describe('getCustomProjectDisplayName / getProjectDisplayName', () => {
    it('prefers the custom name, else the directory name', () => {
        expect(getProjectDisplayName({ machineId: 'm1', path: '/home/coder/workspaces/happy-next/', projectSettings: settings }))
            .toBe('Happy Next');
        expect(getProjectDisplayName({ machineId: 'm1', path: '/home/coder/other', projectSettings: settings }))
            .toBe('other');
        expect(getProjectDisplayName({ machineId: 'm1', path: '/home/coder/workspaces/happy-next' }))
            .toBe('happy-next');
    });

    it('keeps custom names per machine', () => {
        expect(getProjectDisplayName({ machineId: 'm2', path: '/home/coder/workspaces/happy-next', projectSettings: settings }))
            .toBe('Staging');
        expect(getProjectDisplayName({ machineId: 'm3', path: '/home/coder/workspaces/happy-next', projectSettings: settings }))
            .toBe('happy-next');
        // Without a machine there is no custom name
        expect(getProjectDisplayName({ path: '/home/coder/workspaces/happy-next', projectSettings: settings }))
            .toBe('happy-next');
    });

    it('lets worktrees inherit their repository\'s custom name', () => {
        expect(getProjectDisplayName({
            machineId: 'm1',
            path: '/home/coder/workspaces/happy-next/.dev/worktree/warm-ocean',
            projectSettings: settings,
        })).toBe('Happy Next');
        expect(getProjectDisplayName({
            machineId: 'm1',
            path: '/tmp/somewhere-else',
            worktreeBasePath: '/home/coder/workspaces/happy-next',
            projectSettings: settings,
        })).toBe('Happy Next');
        // A worktree's own name, if it has one, comes first
        expect(getCustomProjectDisplayName({
            ...settings,
            'm1:/home/coder/workspaces/happy-next/.dev/worktree/x': { displayName: 'Experiment' },
        }, 'm1', '/home/coder/workspaces/happy-next/.dev/worktree/x')).toBe('Experiment');
    });

    it('resolves `~` paths against the home directory', () => {
        expect(getProjectDisplayName({ machineId: 'm1', path: '~', homeDir: '/home/coder', projectSettings: settings }))
            .toBe('Home');
        expect(getProjectDisplayName({ machineId: 'm1', path: '~/workspaces/happy-next', homeDir: '/home/coder', projectSettings: settings }))
            .toBe('Happy Next');
        expect(getProjectDisplayName({ machineId: 'm9', path: '~', homeDir: '/home/coder', projectSettings: settings }))
            .toBe('coder');
    });

    it('ignores blank or legacy unnormalized entries gracefully', () => {
        expect(getCustomProjectDisplayName({ 'm1:/repo/app/': { displayName: ' Legacy ' } }, 'm1', '/repo/app')).toBe('Legacy');
        expect(getCustomProjectDisplayName({ 'm1:/repo/app': { displayName: '   ' } as any }, 'm1', '/repo/app')).toBeUndefined();
        expect(getCustomProjectDisplayName(null, 'm1', '/repo/app')).toBeUndefined();
        expect(getCustomProjectDisplayName(settings, '', '/repo/app')).toBeUndefined();
        expect(getCustomProjectDisplayName(settings, 'm1', '')).toBeUndefined();
    });
});

describe('projectManager.getProjectDisplayName', () => {
    const project = (machineId: string, path: string): Project => ({
        id: 'project_1',
        key: { machineId, path },
        sessionIds: [],
        createdAt: 0,
        updatedAt: 0,
    });

    it('delegates to the unified project name', () => {
        expect(getManagedProjectDisplayName(project('m1', '/home/coder/workspaces/happy-next'))).toBe('happy-next');
        expect(getManagedProjectDisplayName(project('m1', '/home/coder/workspaces/happy-next'), settings)).toBe('Happy Next');
        expect(getManagedProjectDisplayName(project('m1', ''))).toBe('Unknown Project');
    });
});
