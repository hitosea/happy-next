import { describe, expect, it } from 'vitest';
import { projectLabels } from './projectLabels';

describe('projectLabels', () => {
    it('shows the directory name', () => {
        expect(projectLabels(['~/wwwroot/happy-next', '~/code/api'])).toEqual(new Map([
            ['~/wwwroot/happy-next', { name: 'happy-next' }],
            ['~/code/api', { name: 'api' }],
        ]));
    });

    it('adds as much of the parent directory as tells paths with the same name apart', () => {
        expect(projectLabels(['~/wwwroot/playseed', '/Volumes/Workspace/wwwroot/playseed', '~/a/x/lib', '~/b/x/lib'])).toEqual(new Map([
            ['~/wwwroot/playseed', { name: 'playseed', parent: '~/wwwroot' }],
            ['/Volumes/Workspace/wwwroot/playseed', { name: 'playseed', parent: '…/Workspace/wwwroot' }],
            ['~/a/x/lib', { name: 'lib', parent: '~/a/x' }],
            ['~/b/x/lib', { name: 'lib', parent: '~/b/x' }],
        ]));
    });

    it('keeps the home directory and the root as they are', () => {
        expect(projectLabels(['~', '/', '/opt/app'])).toEqual(new Map([
            ['~', { name: '~' }],
            ['/', { name: '/' }],
            ['/opt/app', { name: 'app' }],
        ]));
    });

    it('shows a parent whole once all of it is needed', () => {
        expect(projectLabels(['~/x/app', '/x/app', '/app'])).toEqual(new Map([
            ['~/x/app', { name: 'app', parent: '~/x' }],
            ['/x/app', { name: 'app', parent: '/x' }],
            ['/app', { name: 'app', parent: '/' }],
        ]));
    });

    it('names a worktree by its repository', () => {
        expect(projectLabels(['~/wwwroot/happy-next', '~/wwwroot/happy-next/.dev/worktree/warm-ocean', '~/code/api/.dev/worktree/feat/login'])).toEqual(new Map([
            ['~/wwwroot/happy-next', { name: 'happy-next' }],
            ['~/wwwroot/happy-next/.dev/worktree/warm-ocean', { name: 'happy-next', worktree: 'warm-ocean' }],
            ['~/code/api/.dev/worktree/feat/login', { name: 'api', worktree: 'feat/login' }],
        ]));
    });

    it('tells apart worktrees with the same name in repositories with the same name', () => {
        expect(projectLabels(['~/a/app/.dev/worktree/fix', '~/b/app/.dev/worktree/fix', '~/b/app/.dev/worktree/other'])).toEqual(new Map([
            ['~/a/app/.dev/worktree/fix', { name: 'app', worktree: 'fix', parent: '~/a' }],
            ['~/b/app/.dev/worktree/fix', { name: 'app', worktree: 'fix', parent: '~/b' }],
            ['~/b/app/.dev/worktree/other', { name: 'app', worktree: 'other' }],
        ]));
    });

    it('shows a custom name in place of the directory name', () => {
        expect(projectLabels([
            { path: '~/wwwroot/happy-next', name: 'Happy' },
            { path: '~/code/api' },
            // The directory name given as a name is no custom name
            { path: '~/code/web', name: 'web' },
        ])).toEqual(new Map([
            ['~/wwwroot/happy-next', { name: 'Happy' }],
            ['~/code/api', { name: 'api' }],
            ['~/code/web', { name: 'web' }],
        ]));
    });

    it('drops the detail from same-named projects once one is renamed', () => {
        expect(projectLabels(['~/a/app', '~/b/app'])).toEqual(new Map([
            ['~/a/app', { name: 'app', parent: '~/a' }],
            ['~/b/app', { name: 'app', parent: '~/b' }],
        ]));
        expect(projectLabels([{ path: '~/a/app', name: 'Admin' }, { path: '~/b/app' }])).toEqual(new Map([
            ['~/a/app', { name: 'Admin' }],
            ['~/b/app', { name: 'app' }],
        ]));
    });

    it('tells apart different projects renamed alike by their directories', () => {
        expect(projectLabels([{ path: '~/x/one', name: 'Same' }, { path: '~/y/two', name: 'Same' }])).toEqual(new Map([
            ['~/x/one', { name: 'Same', parent: '…/one' }],
            ['~/y/two', { name: 'Same', parent: '…/two' }],
        ]));
        // Renamed to another project's directory name: both get told apart
        expect(projectLabels([{ path: '~/x/foo', name: 'app' }, { path: '~/y/app' }])).toEqual(new Map([
            ['~/x/foo', { name: 'app', parent: '…/foo' }],
            ['~/y/app', { name: 'app', parent: '~/y' }],
        ]));
    });

    it('gives a worktree its repository\'s custom name', () => {
        expect(projectLabels([
            { path: '~/wwwroot/happy-next', name: 'Happy' },
            { path: '~/wwwroot/happy-next/.dev/worktree/warm-ocean', name: 'Happy' },
        ])).toEqual(new Map([
            ['~/wwwroot/happy-next', { name: 'Happy' }],
            ['~/wwwroot/happy-next/.dev/worktree/warm-ocean', { name: 'Happy', worktree: 'warm-ocean' }],
        ]));
    });

    it('keys labels by their own keys when given, for paths that read the same', () => {
        expect(projectLabels([
            { key: 'm1', path: '~/app', name: 'Prod' },
            { key: 'm2', path: '~/app' },
        ])).toEqual(new Map([
            ['m1', { name: 'Prod' }],
            ['m2', { name: 'app' }],
        ]));
    });
});
