import { describe, expect, it } from 'vitest';
import { buildSessionProjectLabels, resolveProjectLabelPath, type SessionProjectEntry } from './sessionProjectLabels';

const machineNames = new Map([['m1', 'macbook'], ['m2', 'linux-box']]);
const label = (entries: SessionProjectEntry[], byMachine = false) =>
    buildSessionProjectLabels(entries, { byMachine, machineNames, worktreeTitle: 'Worktree' });

describe('resolveProjectLabelPath', () => {
    it('names the home directory by its real path', () => {
        expect(resolveProjectLabelPath('/home/coder', '~')).toBe('/home/coder');
        expect(resolveProjectLabelPath('/home/coder/app', '~/app')).toBe('~/app');
    });
});

describe('buildSessionProjectLabels', () => {
    it('names projects by their directory, the home directory by its real one', () => {
        expect(label([
            { path: '/home/coder/app', display: '~/app', machineId: 'm1' },
            { path: '/home/coder', display: '~', machineId: 'm1' },
        ])).toEqual(new Map([
            ['/home/coder/app', { name: 'app' }],
            ['/home/coder', { name: 'coder' }],
        ]));
    });

    it('shows the custom name, which worktrees share with their repository', () => {
        expect(label([
            { path: '/home/coder/app', display: '~/app', machineId: 'm1', customName: 'My App' },
            { path: '/home/coder/app/.dev/worktree/fix', display: '~/app/.dev/worktree/fix', machineId: 'm1', customName: 'My App' },
        ])).toEqual(new Map([
            ['/home/coder/app', { name: 'My App' }],
            ['/home/coder/app/.dev/worktree/fix', { name: 'My App', detail: 'Worktree fix' }],
        ]));
    });

    it('drops the parent from same-named projects once one is renamed', () => {
        const entries: SessionProjectEntry[] = [
            { path: '/home/coder/a/app', display: '~/a/app', machineId: 'm1' },
            { path: '/home/coder/b/app', display: '~/b/app', machineId: 'm1' },
        ];
        expect(label(entries)).toEqual(new Map([
            ['/home/coder/a/app', { name: 'app', detail: '~/a' }],
            ['/home/coder/b/app', { name: 'app', detail: '~/b' }],
        ]));
        expect(label([{ ...entries[0], customName: 'Admin' }, entries[1]])).toEqual(new Map([
            ['/home/coder/a/app', { name: 'Admin' }],
            ['/home/coder/b/app', { name: 'app' }],
        ]));
    });

    it('tells apart different projects renamed alike', () => {
        expect(label([
            { path: '/home/coder/one', display: '~/one', machineId: 'm1', customName: 'Same' },
            { path: '/home/coder/two', display: '~/two', machineId: 'm1', customName: 'Same' },
        ])).toEqual(new Map([
            ['/home/coder/one', { name: 'Same', detail: '~/one' }],
            ['/home/coder/two', { name: 'Same', detail: '~/two' }],
        ]));
    });

    it('tells apart same-named projects each on a machine of its own by machine, until one is renamed', () => {
        const entries: SessionProjectEntry[] = [
            { path: '/Users/alice/app', display: '~/app', machineId: 'm1' },
            { path: '/home/dev/app', display: '~/app', machineId: 'm2' },
        ];
        expect(label(entries)).toEqual(new Map([
            ['/Users/alice/app', { name: 'app', detail: 'macbook' }],
            ['/home/dev/app', { name: 'app', detail: 'linux-box' }],
        ]));
        expect(label([entries[0], { ...entries[1], customName: 'Server' }])).toEqual(new Map([
            ['/Users/alice/app', { name: 'app' }],
            ['/home/dev/app', { name: 'Server' }],
        ]));
    });

    it('names the machine of paths that read the same only while they are called the same', () => {
        const entries: SessionProjectEntry[] = [
            { path: '/Users/alice/app', display: '~/app', machineId: 'm1' },
            { path: '/Users/bob/app', display: '~/app', machineId: 'm2' },
        ];
        expect(label(entries).get('/Users/alice/app')).toEqual({ name: 'app', detail: 'macbook' });
        expect(label([{ ...entries[0], customName: 'Prod' }, entries[1]])).toEqual(new Map([
            ['/Users/alice/app', { name: 'Prod' }],
            ['/Users/bob/app', { name: 'app' }],
        ]));
    });

    it('by machine, always names the machine and keeps custom names per machine', () => {
        expect(label([
            { path: '/srv/app', machineId: 'm1', customName: 'Prod' },
            { path: '/srv/app', machineId: 'm2' },
        ], true)).toEqual(new Map([
            ['/srv/app\0m1', { name: 'Prod', detail: 'macbook' }],
            ['/srv/app\0m2', { name: 'app', detail: 'linux-box' }],
        ]));
    });
});
