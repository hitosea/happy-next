import type { ComputerSnapshot, ComputerSnapshotResult } from 'happy-wire';

/**
 * Accessibility trees are rendered as `<tabs><index> <role> ...` element lines between a
 * provider header and footer. Unindexed lines after an element (for example multiline labels
 * or omitted-tab notes) belong to that element.
 */
export type ComputerTreeElement = {
  index: number;
  depth: number;
  /** The element line plus any unindexed lines that follow it. */
  lines: string[];
};

export type ComputerTreeText = {
  header: string[];
  elements: ComputerTreeElement[];
  footer: string[];
};

export type ComputerTreeDiff = {
  text: string;
  changed: number;
  added: number;
  removed: number;
};

export type ComputerTreeBaseline = {
  windowKey: string;
  snapshotId: string;
  treeText: string;
  createdAtMs: number;
};

export type ComputerTreeBaselinesOptions = {
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Maximum baseline age in milliseconds. Defaults to 2 minutes. */
  maxAgeMs?: number;
  /** Maximum remembered baselines. Defaults to 32. */
  maxBaselines?: number;
};

export const MAX_BASELINES = 32;
// Matches the provider snapshot caches: older element indexes are refused by actions anyway.
export const MAX_BASELINE_AGE_MS = 2 * 60 * 1000;
// A diff that rewrites most of the tree is harder to read than the tree itself.
export const MAX_DIFF_TO_FULL_RATIO = 0.5;

export const TREE_DIFF_NO_CHANGES_MESSAGE =
  'No change in the accessibility tree since the previous snapshot.';

export const TREE_DIFF_INTRO_LINE =
  'Changes since the previous snapshot (~ changed, - removed). Unchanged elements are omitted and keep their indexes.';

const ELEMENT_LINE = /^(\t*)(\d+)(?= |$)/u;

export function parseComputerTreeText(treeText: string): ComputerTreeText {
  const lines = treeText.split('\n');
  const first = lines.findIndex((line) => ELEMENT_LINE.test(line));
  if (first === -1) {
    return { header: lines, elements: [], footer: [] };
  }
  let lastElement = first;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (ELEMENT_LINE.test(lines[index])) {
      lastElement = index;
      break;
    }
  }
  // Why: the footer starts at the first blank line after the last element; anything else between
  // elements belongs to the element above, including names that carried raw newlines.
  const blank = lines.indexOf('', lastElement);
  const footerStart = blank === -1 ? lines.length : blank;
  const elements: ComputerTreeElement[] = [];
  for (const line of lines.slice(first, footerStart)) {
    const match = ELEMENT_LINE.exec(line);
    if (match) {
      elements.push({ index: Number(match[2]), depth: match[1].length, lines: [line] });
    } else {
      elements.at(-1)?.lines.push(line);
    }
  }
  return { header: lines.slice(0, first), elements, footer: lines.slice(footerStart) };
}

/** Rewrites the index of an element line; other lines pass through. */
export function renumberComputerTreeLine(
  line: string,
  indexes: Pick<ReadonlyMap<number, number>, 'get'>,
): string {
  const match = ELEMENT_LINE.exec(line);
  const index = match ? indexes.get(Number(match[2])) : undefined;
  return match && index !== undefined ? `${match[1]}${index}${line.slice(match[0].length)}` : line;
}

export function joinComputerTreeText(header: string[], body: string[], footer: string[]): string {
  return [...trimTrailingBlank(header), '', ...body, ...footer].join('\n');
}

function trimTrailingBlank(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') {
    end -= 1;
  }
  return lines.slice(0, end);
}

/** Formats sorted element indexes as compact ranges, e.g. `3-5, 9`. */
export function formatIndexRanges(indexes: readonly number[]): string {
  if (indexes.length === 0) {
    return '';
  }
  const sorted = Array.from(new Set(indexes)).sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = start;
  for (const index of sorted.slice(1)) {
    if (index === end + 1) {
      end = index;
      continue;
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    start = index;
    end = index;
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`);
  return ranges.join(', ');
}

/** Maps each element index to the index of its parent element, or `undefined` at the root. */
export function elementParents(
  elements: readonly ComputerTreeElement[],
): Map<number, number | undefined> {
  const parents = new Map<number, number | undefined>();
  const path: number[] = [];
  for (const element of elements) {
    path.length = Math.min(path.length, element.depth);
    parents.set(element.index, path.at(-1));
    path[element.depth] = element.index;
  }
  return parents;
}

/**
 * Produces a compact accessibility-tree diff, or `null` when a full tree is required.
 *
 * Returns `null` when either tree has no elements, an element was added, elements shifted
 * position or changed depth/parent, or the diff would be larger than half of the next tree.
 * Removals without positional shifts are summarized as a sorted index-ranges line.
 */
export function diffComputerTreeText(previous: string, next: string): ComputerTreeDiff | null {
  const before = parseComputerTreeText(previous);
  const after = parseComputerTreeText(next);
  if (before.elements.length === 0 || after.elements.length === 0) {
    return null;
  }
  const beforeParents = elementParents(before.elements);
  const afterParents = elementParents(after.elements);
  const afterIndexes = new Set(after.elements.map((element) => element.index));
  const retainedBefore = before.elements.filter((element) => afterIndexes.has(element.index));
  const body: string[] = [];
  let changed = 0;
  for (const [position, element] of after.elements.entries()) {
    const old = retainedBefore[position];
    if (
      !old ||
      old.index !== element.index ||
      old.depth !== element.depth ||
      beforeParents.get(element.index) !== afterParents.get(element.index)
    ) {
      return null;
    }
    if (old.lines.join('\n') !== element.lines.join('\n')) {
      changed += 1;
      body.push(...element.lines.map((line) => `~ ${line}`));
    }
  }
  const removedIndexes = before.elements
    .map((element) => element.index)
    .filter((index) => !afterIndexes.has(index));
  if (removedIndexes.length > 0) {
    body.push(`- ${formatIndexRanges(removedIndexes)}`);
  }
  const summary = { changed, added: 0, removed: removedIndexes.length };
  if (body.length === 0) {
    return {
      ...summary,
      text: joinComputerTreeText(after.header, [TREE_DIFF_NO_CHANGES_MESSAGE], after.footer),
    };
  }
  const text = joinComputerTreeText(
    after.header,
    [TREE_DIFF_INTRO_LINE, ...body],
    after.footer,
  );
  return text.length > next.length * MAX_DIFF_TO_FULL_RATIO ? null : { ...summary, text };
}

function namespaceKey(params: Record<string, unknown>, field: 'session' | 'worktree'): string | undefined {
  const value = params[field];
  if (typeof value === 'string' && value.trim().length > 0) {
    return `${field}:${value.trim()}`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `${field}:${value}`;
  }
  return undefined;
}

export function baselineKey(params: Record<string, unknown>, pid: number): string {
  const namespace =
    namespaceKey(params, 'session') ?? namespaceKey(params, 'worktree') ?? 'default';
  return `${namespace}\u0000${pid}`;
}

export function snapshotWindowKey(window: Pick<ComputerSnapshot['window'], 'id' | 'index'>): string {
  if (window.id !== null && window.id !== undefined) {
    return `id:${String(window.id)}`;
  }
  return window.index !== null && window.index !== undefined ? `index:${window.index}` : 'window';
}

// Remembers the last full tree returned per snapshot namespace and app process.
export class ComputerTreeBaselines {
  private readonly entries = new Map<string, ComputerTreeBaseline>();
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly maxBaselines: number;

  constructor(options: ComputerTreeBaselinesOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxAgeMs = options.maxAgeMs ?? MAX_BASELINE_AGE_MS;
    this.maxBaselines = options.maxBaselines ?? MAX_BASELINES;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  get(
    paramsOrKey: Record<string, unknown> | string,
    pid?: number,
  ): ComputerTreeBaseline | undefined {
    this.prune();
    if (typeof paramsOrKey === 'string') {
      return this.entries.get(paramsOrKey);
    }
    if (typeof pid === 'number') {
      return this.entries.get(baselineKey(paramsOrKey, pid));
    }
    return undefined;
  }

  prune(): void {
    const cutoff = this.now() - this.maxAgeMs;
    for (const [key, entry] of this.entries) {
      if (entry.createdAtMs < cutoff) {
        this.entries.delete(key);
      }
    }
    this.enforceMaxBaselines();
  }

  apply<T extends ComputerSnapshotResult>(
    params: Record<string, unknown>,
    result: T,
  ): T {
    const { snapshot } = result;
    // Why: the baseline always stores the full provider tree, never the rendered diff.
    const fullTreeText = snapshot.treeText;
    const key = baselineKey(params, snapshot.app.pid);
    const windowKey = snapshotWindowKey(snapshot.window);
    this.prune();
    const previous = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, {
      windowKey,
      snapshotId: snapshot.id,
      treeText: fullTreeText,
      createdAtMs: this.now(),
    });
    this.enforceMaxBaselines();

    const shouldDiff = params.fullTree !== true && params.treeDiff !== false;
    if (!shouldDiff || !previous || previous.windowKey !== windowKey) {
      return result;
    }
    const diff = diffComputerTreeText(previous.treeText, fullTreeText);
    if (!diff) {
      return result;
    }
    const { text, changed, added, removed } = diff;
    return {
      ...result,
      snapshot: {
        ...snapshot,
        treeText: text,
        treeDiff: {
          baseSnapshotId: previous.snapshotId,
          changed,
          added,
          removed,
        },
      },
    } as T;
  }

  private enforceMaxBaselines(): void {
    while (this.entries.size > this.maxBaselines) {
      const oldest = this.entries.keys().next();
      if (oldest.done) {
        break;
      }
      this.entries.delete(oldest.value);
    }
  }
}
