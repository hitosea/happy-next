import { describe, expect, it } from 'vitest';
import { resolveSessionStackAction } from './sessionStackNavigation';

describe('resolveSessionStackAction', () => {
    it('pushes when target session is not in the current stack', () => {
        const routes = [
            { name: 'index' },
            { name: 'session/[id]', params: { id: 'sub-1' } },
        ];
        expect(resolveSessionStackAction(routes, 1, 'parent-1')).toEqual({
            type: 'push',
            href: '/session/parent-1',
        });
    });

    it('pops back when target session is already earlier in the stack', () => {
        const routes = [
            { name: 'index' },
            { name: 'session/[id]', params: { id: 'sub-1' } },
            { name: 'session/[id]', params: { id: 'parent-1' } },
        ];
        expect(resolveSessionStackAction(routes, 2, 'sub-1')).toEqual({
            type: 'pop',
            count: 1,
        });
    });

    it('pops across intermediate screens such as session info back to an existing session', () => {
        const routes = [
            { name: 'index' },
            { name: 'session/[id]', params: { id: 'parent-1' } },
            { name: 'session/[id]', params: { id: 'sub-1' } },
            { name: 'session/[id]/info', params: { id: 'sub-1' } },
        ];
        expect(resolveSessionStackAction(routes, 3, 'parent-1')).toEqual({
            type: 'pop',
            count: 2,
        });
    });

    it('does nothing when already on the target session screen', () => {
        const routes = [
            { name: 'index' },
            { name: 'session/[id]', params: { id: 'parent-1' } },
        ];
        expect(resolveSessionStackAction(routes, 1, 'parent-1')).toEqual({
            type: 'noop',
        });
    });

    it('falls back to push when stack routes are unavailable', () => {
        expect(resolveSessionStackAction(undefined, undefined, 'parent-1')).toEqual({
            type: 'push',
            href: '/session/parent-1',
        });
        expect(resolveSessionStackAction([], 0, 'parent-1')).toEqual({
            type: 'push',
            href: '/session/parent-1',
        });
    });
});
