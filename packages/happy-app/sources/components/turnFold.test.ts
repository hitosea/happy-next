import { describe, expect, it } from 'vitest';
import { foldedLineKeepsRow, resolveTurnFolding, revealFoldedRowOverrides, segmentFoldControl, turnFoldControl } from './turnFold';
import type { TurnProcess, TurnSegment } from './messageTurnTiming';

/** A process that hides `hidden` rows, `steps` of them tool calls. */
function process(hidden: number, steps = hidden, segments: TurnSegment[] = []): TurnProcess {
    const hiddenIds = Array.from({ length: hidden }, (_, i) => `row-${i}`);
    return {
        hiddenIds,
        steps,
        snapshotId: hiddenIds.length > 0 ? hiddenIds[hiddenIds.length - 1] : null,
        answerId: null,
        headerConcludes: false,
        segments,
    };
}

/** A run of `hidden + 1` steps, drawn on `startId`. */
function segment(startId: string, hidden: string[] = [], running = false): TurnSegment {
    return {
        startId,
        hiddenIds: hidden,
        steps: hidden.length + 1,
        firstStepId: startId,
        snapshotId: hidden.length > 0 ? hidden[hidden.length - 1] : startId,
        running,
    };
}

describe('turnFoldControl', () => {
    it('folds a turn with a step when the setting asks for it', () => {
        expect(turnFoldControl({ process: process(7), enabled: true, override: undefined }))
            .toEqual({ folded: true, steps: 7 });
    });

    it('folds from the very first step, before there is any row to drop', () => {
        // The line is drawn on the turn's first tool call, so folding has no row to take out of the
        // list yet: the line standing in for that row is the whole of what it does — which is exactly
        // what makes a turn fold from its first step instead of showing a full tool row until a second
        // one arrives.
        expect(turnFoldControl({ process: process(0, 1), enabled: true, override: undefined }))
            .toEqual({ folded: true, steps: 1 });
    });

    it('leaves the process inline when the setting is off', () => {
        expect(turnFoldControl({ process: process(7), enabled: false, override: undefined }))
            .toEqual({ folded: false, steps: 7 });
    });

    it('leaves a turn that has only written alone however the setting reads', () => {
        // No step to stand for. Words are the reply itself rather than the way to it: a line over them
        // would hide what the reader is reading and say nothing in its place.
        const writing = process(4, 0);
        expect(turnFoldControl({ process: writing, enabled: true, override: undefined })).toBeNull();
        expect(turnFoldControl({ process: writing, enabled: false, override: undefined })).toBeNull();
    });

    it('folds nothing when the turn hid nothing', () => {
        expect(turnFoldControl({ process: process(0, 0), enabled: true, override: undefined })).toBeNull();
    });

    it('lets a tap outrank the setting, both ways', () => {
        expect(turnFoldControl({ process: process(7), enabled: true, override: false }))
            .toEqual({ folded: false, steps: 7 });
        expect(turnFoldControl({ process: process(7), enabled: false, override: true }))
            .toEqual({ folded: true, steps: 7 });
    });

    it('counts the tool calls separately from the rows hidden', () => {
        // A turn of prose and thinking with two tool calls in it: five rows go, two are steps.
        expect(turnFoldControl({ process: process(5, 2), enabled: true, override: undefined }))
            .toEqual({ folded: true, steps: 2 });
    });
});

describe('a turn split into runs of steps', () => {
    const split = process(4, 4, [segment('a', ['b']), segment('c', ['d'])]);

    it('starts open however the setting reads, leaving the folding to its runs', () => {
        expect(turnFoldControl({ process: split, enabled: true, override: undefined }))
            .toEqual({ folded: false, steps: 4 });
        expect(turnFoldControl({ process: split, enabled: false, override: undefined }))
            .toEqual({ folded: false, steps: 4 });
    });

    it('still lets a tap fold the whole turn', () => {
        expect(turnFoldControl({ process: split, enabled: true, override: true }))
            .toEqual({ folded: true, steps: 4 });
    });
});

describe('segmentFoldControl', () => {
    const run = segment('a', ['b'], true);

    it('starts as the setting says', () => {
        expect(segmentFoldControl({ segment: run, enabled: true, override: undefined, turnFolded: false }))
            .toEqual({ folded: true, steps: 2, firstStepId: 'a', running: true, hiddenIds: ['b'], turnFolded: false });
        expect(segmentFoldControl({ segment: run, enabled: false, override: undefined, turnFolded: false }).folded)
            .toBe(false);
    });

    it('lets a tap outrank the setting, both ways', () => {
        expect(segmentFoldControl({ segment: run, enabled: true, override: false, turnFolded: false }).folded).toBe(false);
        expect(segmentFoldControl({ segment: run, enabled: false, override: true, turnFolded: false }).folded).toBe(true);
    });
});

describe('resolveTurnFolding', () => {
    // One turn on `h`: a run on `h` itself and another on `c`, with words between them.
    const turn = process(5, 4, [segment('h', ['b']), segment('c', ['d'])]);
    const resolve = (
        overrides: { turn?: [string, boolean][]; segment?: [string, boolean][]; enabled?: boolean } = {},
    ) => resolveTurnFolding({
        foldById: new Map([['h', turn]]),
        enabled: overrides.enabled ?? true,
        turnOverrides: new Map(overrides.turn ?? []),
        segmentOverrides: new Map(overrides.segment ?? []),
    });

    it('hides what the folded runs hide, leaving the open turn and the words between them', () => {
        const folding = resolve();
        expect([...folding.hiddenIds].sort()).toEqual(['b', 'd']);
        expect(folding.controlByHeaderId.get('h')).toEqual({ folded: false, steps: 4 });
        expect([...folding.segmentControlByStartId.keys()]).toEqual(['h', 'c']);
    });

    it('hides the whole process once the turn is folded, whatever the runs say', () => {
        const folding = resolve({ turn: [['h', true]], segment: [['h', false], ['c', false]] });
        expect([...folding.hiddenIds].sort()).toEqual(turn.hiddenIds.slice().sort());
    });

    it('keeps a run open that the reader opened, and remembers it under a folded turn', () => {
        const open = resolve({ segment: [['c', false]] });
        expect([...open.hiddenIds]).toEqual(['b']);
        const folded = resolve({ turn: [['h', true]], segment: [['c', false]] });
        expect(folded.segmentControlByStartId.get('c')?.folded).toBe(false);
    });

    it('says on each run whether the turn above it is folded', () => {
        expect(resolve().segmentControlByStartId.get('c')?.turnFolded).toBe(false);
        expect(resolve({ turn: [['h', true]] }).segmentControlByStartId.get('c')?.turnFolded).toBe(true);
    });

    it('hides nothing of a run when the setting leaves runs open', () => {
        expect(resolve({ enabled: false }).hiddenIds.size).toBe(0);
    });

    it('folds a turn that is one run by the setting, with no runs of its own', () => {
        const single = process(2, 3);
        const folding = resolveTurnFolding({
            foldById: new Map([['h', single]]),
            enabled: true,
            turnOverrides: new Map(),
            segmentOverrides: new Map(),
        });
        expect(folding.controlByHeaderId.get('h')?.folded).toBe(true);
        expect(folding.segmentControlByStartId.size).toBe(0);
        expect([...folding.hiddenIds]).toEqual(single.hiddenIds);
    });
});

describe('resolveTurnFolding by the newest turn', () => {
    const split = () => process(5, 4, [segment('a', ['a1']), segment('a2', ['a3'])]);
    const resolve = (newestHeaderId: string | null) => resolveTurnFolding({
        foldById: new Map([['old', process(5, 4, [segment('old', ['o1']), segment('o2', ['o3'])])], ['a', split()]]),
        newestHeaderId,
        enabled: true,
        turnOverrides: new Map(),
        segmentOverrides: new Map(),
    });

    it('opens only the newest turn in runs and folds every older one to its line', () => {
        const folding = resolve('a');
        expect(folding.controlByHeaderId.get('a')?.folded).toBe(false);
        expect(folding.controlByHeaderId.get('old')?.folded).toBe(true);
        // The older turn hides its whole process; the newest hides only what its folded runs hide.
        expect(folding.hiddenIds.has('row-0')).toBe(true);
        expect(folding.hiddenIds.has('a1')).toBe(true);
        expect(folding.hiddenIds.has('a2')).toBe(false);
    });

    it('folds every turn to its line when the newest turn has no line of its own', () => {
        const folding = resolve(null);
        expect(folding.controlByHeaderId.get('a')?.folded).toBe(true);
        expect(folding.controlByHeaderId.get('old')?.folded).toBe(true);
    });

    it('still lets a tap open an older turn', () => {
        const folding = resolveTurnFolding({
            foldById: new Map([['old', split()], ['a', split()]]),
            newestHeaderId: 'a',
            enabled: true,
            turnOverrides: new Map([['old', false]]),
            segmentOverrides: new Map(),
        });
        expect(folding.controlByHeaderId.get('old')?.folded).toBe(false);
    });
});

describe('resolveTurnFolding by the turns the reader watched', () => {
    const split = (id: string) => process(5, 4, [segment(id, [`${id}1`]), segment(`${id}2`, [`${id}3`])]);
    const resolve = (watched: string[], keepsWatchedOpen: boolean, overrides: [string, boolean][] = []) => resolveTurnFolding({
        foldById: new Map([['old', split('old')], ['a', split('a')]]),
        newestHeaderId: 'a',
        watchedHeaderIds: new Set(watched),
        keepsWatchedOpen,
        enabled: true,
        turnOverrides: new Map(overrides),
        segmentOverrides: new Map(),
    });

    it('folds the newest turn when the reader did not watch it run', () => {
        expect(resolve([], false).controlByHeaderId.get('a')?.folded).toBe(true);
        expect(resolve([], true).controlByHeaderId.get('a')?.folded).toBe(true);
    });

    it('opens the newest turn in runs when the reader watched it', () => {
        expect(resolve(['a'], false).controlByHeaderId.get('a')?.folded).toBe(false);
    });

    it('folds an older watched turn, unless watched turns are kept open', () => {
        expect(resolve(['old', 'a'], false).controlByHeaderId.get('old')?.folded).toBe(true);
        const kept = resolve(['old', 'a'], true);
        expect(kept.controlByHeaderId.get('old')?.folded).toBe(false);
        expect(kept.hiddenIds.has('old1')).toBe(true);
        expect(kept.hiddenIds.has('old2')).toBe(false);
    });

    it('keeps open only turns that split, as the setting folds one that does not', () => {
        const folding = resolveTurnFolding({
            foldById: new Map([['old', process(3)]]),
            newestHeaderId: 'a',
            watchedHeaderIds: new Set(['old']),
            keepsWatchedOpen: true,
            enabled: true,
            turnOverrides: new Map(),
            segmentOverrides: new Map(),
        });
        expect(folding.controlByHeaderId.get('old')?.folded).toBe(true);
    });

    it('lets a tap outrank either default', () => {
        expect(resolve([], false, [['a', false]]).controlByHeaderId.get('a')?.folded).toBe(false);
        expect(resolve(['old', 'a'], true, [['old', true]]).controlByHeaderId.get('old')?.folded).toBe(true);
    });
});

describe('foldedLineKeepsRow', () => {
    const plain = { folded: true, answer: false, mustKeep: false };

    it('lets the line take the place of a row that is only working-out', () => {
        expect(foldedLineKeepsRow(plain)).toBe(false);
    });

    it('keeps the answer of a settled turn, which can be the row the line lands on', () => {
        expect(foldedLineKeepsRow({ ...plain, answer: true })).toBe(true);
    });

    it('keeps a row the fold may not take, which it may not hide wherever it sits', () => {
        // A question card that opens a turn is the row the line lands on, so this is the only thing
        // standing between the reader and a question the fold would otherwise take away. A landmark
        // and a step still waiting on a permission both arrive here as `mustKeep`.
        expect(foldedLineKeepsRow({ ...plain, mustKeep: true })).toBe(true);
    });

    it('keeps nothing back when the turn is not folded', () => {
        expect(foldedLineKeepsRow({ folded: false, answer: true, mustKeep: true })).toBe(false);
    });
});

describe('revealFoldedRowOverrides', () => {
    it('opens both a folded turn and the folded segment inside it so a hidden tool or intermediate row becomes visible', () => {
        const proc = process(4, 3, [segment('s1', ['s2'])]);
        const foldById = new Map([['h0', proc]]);
        const initial = resolveTurnFolding({
            foldById,
            newestHeaderId: 'newest',
            watchedHeaderIds: new Set(),
            enabled: true,
            turnOverrides: new Map(),
            segmentOverrides: new Map(),
        });
        expect(initial.controlByHeaderId.get('h0')?.folded).toBe(true);

        const revealed = revealFoldedRowOverrides({
            rowId: 's2',
            foldById,
            resolution: initial,
            turnOverrides: new Map(),
            segmentOverrides: new Map(),
        });
        expect(revealed.changed).toBe(true);

        const after = resolveTurnFolding({
            foldById,
            newestHeaderId: 'newest',
            watchedHeaderIds: new Set(),
            enabled: true,
            turnOverrides: revealed.turnOverrides,
            segmentOverrides: revealed.segmentOverrides,
        });
        expect(after.controlByHeaderId.get('h0')?.folded).toBe(false);
        expect(after.segmentControlByStartId.get('s1')?.folded).toBe(false);
        expect(after.hiddenIds.has('s2')).toBe(false);
    });
});
