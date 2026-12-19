import { describe, expect, it } from 'vitest';
import type { ComputerSnapshotResult } from 'happy-wire';
import {
  ComputerTreeBaselines,
  TREE_DIFF_INTRO_LINE,
  TREE_DIFF_NO_CHANGES_MESSAGE,
  diffComputerTreeText,
  elementParents,
  formatIndexRanges,
  joinComputerTreeText,
  parseComputerTreeText,
  renumberComputerTreeLine,
  snapshotWindowKey,
} from './treeDiff';

function makeResult(params: {
  id?: string;
  pid?: number;
  windowId?: string | null;
  windowIndex?: number | null;
  appName?: string;
  bundleId?: string;
  treeText: string;
}): ComputerSnapshotResult {
  return {
    snapshot: {
      id: params.id ?? 'snap-1',
      app: {
        name: params.appName ?? 'Notes',
        bundleId: params.bundleId ?? 'com.example.notes',
        pid: params.pid ?? 100,
      },
      window: {
        id: params.windowId === undefined ? 'window-1' : params.windowId,
        index: params.windowIndex === undefined ? 0 : params.windowIndex,
        title: 'Notes',
        width: 800,
        height: 600,
      },
      coordinateSpace: 'window',
      treeText: params.treeText,
      elementCount: 0,
      focusedElement: null,
    },
  };
}

function tree(body: string[], header = 'App "Notes"', footer = 'footer'): string {
  return [header, ...body, '', footer].join('\n');
}

const FILLER_ELEMENTS = Array.from(
  { length: 12 },
  (_, index) => `\t${index + 4} StaticText "Row ${index + 1}"`,
);

const BASE_ELEMENTS = [
  '0 Window "Notes"',
  '\t1 Button "Save"',
  '\t2 TextField "Title" value="Hello"',
  '\t3 StaticText "Ready"',
  ...FILLER_ELEMENTS,
];

const BASE_TREE = tree(BASE_ELEMENTS);

describe('computer tree text parser', () => {
  it('parses header, elements, multiline continuation lines, and footer', () => {
    const parsed = parseComputerTreeText(
      ['App "Notes"', '0 Window "Notes"', '\t1 TextField "Title"', '  continued label', '', 'footer'].join(
        '\n',
      ),
    );
    expect(parsed.header).toEqual(['App "Notes"']);
    expect(parsed.elements).toHaveLength(2);
    expect(parsed.elements[0]).toMatchObject({ index: 0, depth: 0 });
    expect(parsed.elements[1]).toMatchObject({ index: 1, depth: 1 });
    expect(parsed.elements[1].lines).toEqual(['\t1 TextField "Title"', '  continued label']);
    expect(parsed.footer).toEqual(['', 'footer']);
  });

  it('returns the whole text as header when there are no elements', () => {
    const parsed = parseComputerTreeText('header\n\nfooter');
    expect(parsed.elements).toEqual([]);
    expect(parsed.header).toEqual(['header', '', 'footer']);
    expect(parsed.footer).toEqual([]);
  });

  it('joins tree text and trims trailing blank header lines', () => {
    const joined = joinComputerTreeText(['header', ''], ['0 Window'], ['', 'footer']);
    expect(joined).toBe(['header', '', '0 Window', '', 'footer'].join('\n'));
  });

  it('renumbers element lines and leaves other lines alone', () => {
    const indexes = new Map([[2, 7]]);
    expect(renumberComputerTreeLine('\t2 Button "Go"', indexes)).toBe('\t7 Button "Go"');
    expect(renumberComputerTreeLine('  continuation', indexes)).toBe('  continuation');
    expect(renumberComputerTreeLine('  1 Button', indexes)).toBe('  1 Button');
  });

  it('formats index ranges sorted, deduped, and compactly', () => {
    expect(formatIndexRanges([9, 3, 4, 5, 4, 12, 13])).toBe('3-5, 9, 12-13');
    expect(formatIndexRanges([1, 3, 5])).toBe('1, 3, 5');
    expect(formatIndexRanges([])).toBe('');
  });

  it('computes element parents by depth', () => {
    const parsed = parseComputerTreeText(
      ['0 Window', '\t1 Group', '\t\t2 Button', '\t3 Button'].join('\n'),
    );
    const parents = elementParents(parsed.elements);
    expect(parents.get(0)).toBeUndefined();
    expect(parents.get(1)).toBe(0);
    expect(parents.get(2)).toBe(1);
    expect(parents.get(3)).toBe(0);
  });
});

describe('diffComputerTreeText', () => {
  it('reports no change and preserves header/footer', () => {
    const diff = diffComputerTreeText(BASE_TREE, BASE_TREE);
    expect(diff).not.toBeNull();
    expect(diff).toMatchObject({ changed: 0, added: 0, removed: 0 });
    expect(diff?.text).toContain('App "Notes"');
    expect(diff?.text).toContain(TREE_DIFF_NO_CHANGES_MESSAGE);
    expect(diff?.text).toContain('footer');
    expect(diff?.text).not.toContain('~ ');
    expect(diff?.text).not.toContain('Changes since the previous snapshot');
  });

  it('prefixes changed element lines with ~ and includes the intro line', () => {
    const next = tree(
      BASE_ELEMENTS.map((line) =>
        line.includes('value="Hello"') ? line.replace('value="Hello"', 'value="Changed"') : line,
      ),
    );
    const diff = diffComputerTreeText(BASE_TREE, next);
    expect(diff).not.toBeNull();
    expect(diff).toMatchObject({ changed: 1, added: 0, removed: 0 });
    expect(diff?.text).toContain(TREE_DIFF_INTRO_LINE);
    expect(diff?.text).toContain('~ \t2 TextField "Title" value="Changed"');
    expect(diff?.text).not.toContain('~ \t1 Button "Save"');
    expect(diff?.text).not.toContain('~ \t3 StaticText "Ready"');
  });

  it('prefixes every line of a changed multiline element', () => {
    const filler = Array.from(
      { length: 24 },
      (_, index) => `\t${index + 2} StaticText "Row ${index + 1}"`,
    );
    const previous = tree(['0 Window', '\t1 Button "Save"', '  first line', ...filler]);
    const next = tree(['0 Window', '\t1 Button "Save"', '  second line', ...filler]);
    const diff = diffComputerTreeText(previous, next);
    expect(diff).not.toBeNull();
    expect(diff).toMatchObject({ changed: 1 });
    expect(diff?.text).toContain('~ \t1 Button "Save"');
    expect(diff?.text).toContain('~   second line');
    expect(diff?.text).not.toContain('~ 0 Window');
    expect(diff?.text).not.toContain('~ \t2 StaticText "Row 1"');
  });

  it('summarizes removed indexes as sorted ranges', () => {
    const previous = tree([
      '0 Window',
      '\t1 Group',
      '\t2 Button "B"',
      '\t3 Button "C"',
      '\t4 Button "D"',
      '\t5 Button "E"',
      ...Array.from({ length: 14 }, (_, index) => `\t${index + 6} Button "Btn ${index}"`),
    ]);
    const next = tree([
      '0 Window',
      '\t1 Group',
      ...Array.from({ length: 14 }, (_, index) => `\t${index + 6} Button "Btn ${index}"`),
    ]);
    const diff = diffComputerTreeText(previous, next);
    expect(diff).not.toBeNull();
    expect(diff).toMatchObject({ changed: 0, added: 0, removed: 4 });
    expect(diff?.text).toContain('- 2-5');
    expect(diff?.text).toContain(TREE_DIFF_INTRO_LINE);
  });

  it('excludes changed elements omitted from the next tree from removal counts', () => {
    const previous = tree(BASE_ELEMENTS);
    const next = tree(
      BASE_ELEMENTS.filter((line) => !line.startsWith('\t2 ')).map((line) =>
        line === '\t1 Button "Save"' ? '\t1 Button "Save As"' : line,
      ),
    );
    const diff = diffComputerTreeText(previous, next);
    expect(diff).not.toBeNull();
    expect(diff).toMatchObject({ changed: 1, added: 0, removed: 1 });
    expect(diff?.text).toContain('~ \t1 Button "Save As"');
    expect(diff?.text).toContain('- 2');
  });

  it('returns null when elements are added', () => {
    const next = tree([...BASE_ELEMENTS, '\t16 Button "New"']);
    expect(diffComputerTreeText(BASE_TREE, next)).toBeNull();
  });

  it('returns null when removals shift indexes', () => {
    const previous = tree(['0 Window', '1 Button "A"', '2 Button "B"']);
    const next = tree(['0 Window', '1 Button "B"']);
    expect(diffComputerTreeText(previous, next)).toBeNull();
  });

  it('returns null when depth or element order changes', () => {
    const previous = tree(['0 Window', '\t1 Group', '\t\t2 Button "B"']);
    const depthChanged = tree(['0 Window', '\t1 Group', '2 Button "B"']);
    expect(diffComputerTreeText(previous, depthChanged)).toBeNull();

    const ordered = tree(['0 Window', '\t1 Button "A"', '\t2 Button "B"']);
    const reordered = tree(['0 Window', '\t2 Button "B"', '\t1 Button "A"']);
    expect(diffComputerTreeText(ordered, reordered)).toBeNull();
  });

  it('returns null when either tree has no elements', () => {
    const noElements = 'header\n\nfooter';
    expect(diffComputerTreeText(noElements, BASE_TREE)).toBeNull();
    expect(diffComputerTreeText(BASE_TREE, noElements)).toBeNull();
    expect(diffComputerTreeText(noElements, noElements)).toBeNull();
  });

  it('returns null when the diff would exceed half of the next full tree', () => {
    const previous = tree([
      '0 Window',
      '\t1 Button "A"',
      '\t2 Button "B"',
      '\t3 Button "C"',
      '\t4 Button "D"',
    ], 'h', 'f');
    const next = tree([
      '0 Window',
      '\t1 Button "A2"',
      '\t2 Button "B2"',
      '\t3 Button "C2"',
      '\t4 Button "D2"',
    ], 'h', 'f');
    expect(diffComputerTreeText(previous, next)).toBeNull();
  });

  it('falls back to null on a tiny change if headers/footers dominate', () => {
    const hugeHeader = `App "${'x'.repeat(400)}"`;
    const previous = tree(['0 Window', '\t1 Button "A"'], hugeHeader, 'f');
    const next = tree(['0 Window', '\t1 Button "B"'], hugeHeader, 'f');
    expect(diffComputerTreeText(previous, next)).toBeNull();
  });
});

describe('ComputerTreeBaselines', () => {
  it('does not diff the first snapshot but stores its full tree', () => {
    const baselines = new ComputerTreeBaselines();
    const first = makeResult({ id: 'snap-1', treeText: BASE_TREE });
    const applied = baselines.apply({}, first);
    expect(applied).toBe(first);
    expect(applied.snapshot.treeDiff).toBeUndefined();
    expect(applied.snapshot.treeText).toBe(BASE_TREE);
    expect(baselines.size).toBe(1);
  });

  it('diffs by default on the next snapshot and uses the previous snapshot id', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const nextTree = BASE_TREE.replace('value="Hello"', 'value="Changed"');
    const next = makeResult({ id: 'snap-2', treeText: nextTree });
    const applied = baselines.apply({}, next);
    expect(applied.snapshot.treeText).toContain('~ \t2 TextField "Title" value="Changed"');
    expect(applied.snapshot.treeText).not.toContain('~ \t1 Button "Save"');
    expect(applied.snapshot.treeDiff).toEqual({
      baseSnapshotId: 'snap-1',
      changed: 1,
      added: 0,
      removed: 0,
    });
    // The original result object is not mutated.
    expect(next.snapshot.treeText).toBe(nextTree);
    expect(next.snapshot.treeDiff).toBeUndefined();
  });

  it('supports explicit treeDiff:true and no-change diffs', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({ treeDiff: true }, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const applied = baselines.apply(
      { treeDiff: true },
      makeResult({ id: 'snap-2', treeText: BASE_TREE }),
    );
    expect(applied.snapshot.treeText).toContain(TREE_DIFF_NO_CHANGES_MESSAGE);
    expect(applied.snapshot.treeDiff).toEqual({
      baseSnapshotId: 'snap-1',
      changed: 0,
      added: 0,
      removed: 0,
    });
  });

  it('bypasses diff when fullTree is true or treeDiff is false', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const fullTree = makeResult({ id: 'snap-2', treeText: BASE_TREE });
    const withFull = baselines.apply({ fullTree: true }, fullTree);
    expect(withFull).toBe(fullTree);
    expect(withFull.snapshot.treeDiff).toBeUndefined();
    expect(withFull.snapshot.treeText).toBe(BASE_TREE);

    const noDiff = makeResult({ id: 'snap-3', treeText: BASE_TREE });
    const withNoDiff = baselines.apply({ treeDiff: false }, noDiff);
    expect(withNoDiff).toBe(noDiff);
    expect(withNoDiff.snapshot.treeDiff).toBeUndefined();

    // Full-tree snapshots still refresh the baseline.
    const afterFull = baselines.apply(
      { treeDiff: true },
      makeResult({ id: 'snap-4', treeText: BASE_TREE.replace('value="Hello"', 'value="X"') }),
    );
    expect(afterFull.snapshot.treeDiff?.baseSnapshotId).toBe('snap-3');
  });

  it('stores the full tree even when the rendered snapshot was a diff', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const secondTree = BASE_TREE.replace('value="Hello"', 'value="Second"');
    const second = baselines.apply({}, makeResult({ id: 'snap-2', treeText: secondTree }));
    expect(second.snapshot.treeDiff).toBeDefined();
    // A third snapshot that changed a different line must diff against the full second tree.
    const thirdTree = BASE_TREE.replace('value="Hello"', 'value="Second"').replace(
      'StaticText "Ready"',
      'StaticText "Done"',
    );
    const third = baselines.apply({}, makeResult({ id: 'snap-3', treeText: thirdTree }));
    expect(third.snapshot.treeText).toContain('~ \t3 StaticText "Done"');
    expect(third.snapshot.treeDiff).toMatchObject({
      baseSnapshotId: 'snap-2',
      changed: 1,
      added: 0,
      removed: 0,
    });
  });

  it('falls back to the full tree when a diff is not possible', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const addedTree = tree([
      '0 Window "Notes"',
      '\t1 Button "Save"',
      '\t2 TextField "Title" value="Hello"',
      '\t3 StaticText "Ready"',
      '\t4 Button "New"',
    ]);
    const result = makeResult({ id: 'snap-2', treeText: addedTree });
    const applied = baselines.apply({}, result);
    expect(applied).toBe(result);
    expect(applied.snapshot.treeDiff).toBeUndefined();
    expect(applied.snapshot.treeText).toBe(addedTree);
  });

  it('keeps baselines isolated by session/worktree namespace and app pid', () => {
    const baselines = new ComputerTreeBaselines();
    const base = makeResult({ id: 'snap-1', treeText: BASE_TREE });
    baselines.apply({ session: 'session-a' }, base);
    const changedTree = BASE_TREE.replace('value="Hello"', 'value="Changed"');

    expect(
      baselines.apply(
        { session: 'session-b' },
        makeResult({ id: 'snap-2', treeText: changedTree }),
      ).snapshot.treeDiff,
    ).toBeUndefined();

    expect(
      baselines.apply(
        { session: 'session-a' },
        makeResult({ id: 'snap-3', pid: 999, treeText: changedTree }),
      ).snapshot.treeDiff,
    ).toBeUndefined();

    expect(
      baselines.apply(
        { session: 'session-a' },
        makeResult({ id: 'snap-4', treeText: changedTree }),
      ).snapshot.treeDiff,
    ).toMatchObject({ baseSnapshotId: 'snap-1' });

    // Worktree namespaces are separate from session namespaces and the default namespace.
    baselines.apply({ worktree: '/repo/a' }, makeResult({ id: 'w1', treeText: BASE_TREE }));
    expect(
      baselines.apply(
        { worktree: '/repo/b' },
        makeResult({ id: 'w2', treeText: changedTree }),
      ).snapshot.treeDiff,
    ).toBeUndefined();
    expect(
      baselines.apply(
        { worktree: '/repo/a' },
        makeResult({ id: 'w3', treeText: changedTree }),
      ).snapshot.treeDiff,
    ).toMatchObject({ baseSnapshotId: 'w1' });
  });

  it('does not diff across different windows of the same app', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({}, makeResult({ id: 'snap-1', windowId: 'window-a', treeText: BASE_TREE }));
    const otherWindow = makeResult({
      id: 'snap-2',
      windowId: 'window-b',
      treeText: BASE_TREE.replace('value="Hello"', 'value="Changed"'),
    });
    const applied = baselines.apply({}, otherWindow);
    expect(applied).toBe(otherWindow);
    expect(applied.snapshot.treeDiff).toBeUndefined();
  });

  it('uses window index when the window id is absent', () => {
    expect(snapshotWindowKey({ id: null, index: 2 })).toBe('index:2');
    expect(snapshotWindowKey({ id: 'abc', index: 2 })).toBe('id:abc');
    expect(snapshotWindowKey({ id: null, index: null })).toBe('window');
  });

  it('expires baselines after the max age using the injected clock', () => {
    let now = 1_000;
    const baselines = new ComputerTreeBaselines({ now: () => now });
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    const changedTree = BASE_TREE.replace('value="Hello"', 'value="Changed"');

    now = 1_000 + 2 * 60 * 1000;
    expect(
      baselines.apply({}, makeResult({ id: 'snap-2', treeText: changedTree })).snapshot.treeDiff,
    ).toBeDefined();

    now += 2 * 60 * 1000 + 1;
    const expired = baselines.apply({}, makeResult({ id: 'snap-3', treeText: BASE_TREE }));
    expect(expired.snapshot.treeDiff).toBeUndefined();
  });

  it('prunes expired baselines', () => {
    let now = 0;
    const baselines = new ComputerTreeBaselines({ now: () => now, maxAgeMs: 100 });
    baselines.apply({}, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    expect(baselines.size).toBe(1);
    now = 101;
    baselines.prune();
    expect(baselines.size).toBe(0);
  });

  it('evicts the oldest baseline when exceeding maxBaselines', () => {
    let now = 0;
    const baselines = new ComputerTreeBaselines({ now: () => now, maxBaselines: 2 });
    baselines.apply({}, makeResult({ id: 'a', pid: 1, treeText: BASE_TREE }));
    now += 1;
    baselines.apply({}, makeResult({ id: 'b', pid: 2, treeText: BASE_TREE }));
    now += 1;
    baselines.apply({}, makeResult({ id: 'c', pid: 3, treeText: BASE_TREE }));
    expect(baselines.size).toBe(2);

    const changedTree = BASE_TREE.replace('value="Hello"', 'value="Changed"');
    // pid 2 is still present.
    expect(
      baselines.apply({}, makeResult({ id: 'b2', pid: 2, treeText: changedTree })).snapshot
        .treeDiff,
    ).toMatchObject({ baseSnapshotId: 'b' });
    // pid 1 was evicted and becomes a fresh baseline.
    expect(
      baselines.apply({}, makeResult({ id: 'a2', pid: 1, treeText: changedTree })).snapshot
        .treeDiff,
    ).toBeUndefined();
  });

  it('defaults to max 32 baselines', () => {
    const baselines = new ComputerTreeBaselines();
    for (let pid = 1; pid <= 32; pid += 1) {
      baselines.apply({}, makeResult({ id: `s-${pid}`, pid, treeText: BASE_TREE }));
    }
    expect(baselines.size).toBe(32);
    baselines.apply({}, makeResult({ id: 's-33', pid: 33, treeText: BASE_TREE }));
    expect(baselines.size).toBe(32);
    expect(baselines.get({}, 1)).toBeUndefined();
    expect(baselines.get({}, 33)).toBeDefined();
  });

  it('supports get and clear', () => {
    const baselines = new ComputerTreeBaselines();
    baselines.apply({ session: 's' }, makeResult({ id: 'snap-1', treeText: BASE_TREE }));
    expect(baselines.get({ session: 's' }, 100)?.snapshotId).toBe('snap-1');
    baselines.clear();
    expect(baselines.size).toBe(0);
    expect(baselines.get({ session: 's' }, 100)).toBeUndefined();
  });
});
