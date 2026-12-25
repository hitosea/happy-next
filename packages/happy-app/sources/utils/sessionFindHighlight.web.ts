import type { SessionFindViewportRect } from './sessionFindHighlight';
import type { SessionFindActiveTarget } from './sessionFindSearch';

const HIGHLIGHT_STYLE_ID = 'happy-session-find-highlight-style';
const OVERLAY_ATTR = 'data-find-overlay';

const BLOCK_TAGS = new Set([
    'DIV', 'P', 'PRE', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH',
    'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

function ensureFindHighlightStyles(): void {
    if (typeof document === 'undefined' || document.getElementById(HIGHLIGHT_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = HIGHLIGHT_STYLE_ID;
    style.textContent = [
        '[data-find-active-row="true"] { outline: 2px solid rgba(255, 159, 10, 0.85); outline-offset: 2px; border-radius: 10px; }',
    ].join('\n');
    document.head.appendChild(style);
}

function normalizeCharForFind(char: string, caseSensitive: boolean): string {
    if (caseSensitive) return char;
    return char
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase();
}

function normalizeQueryForFind(query: string, caseSensitive: boolean): string {
    if (caseSensitive) return query;
    return query
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase();
}

type TextSegment = {
    node: Text;
    rawStart: number;
    rawEnd: number;
};

type MutableRect = {
    left: number;
    top: number;
    right: number;
    bottom: number;
};

function nearestBlockAncestor(node: Node, boundary: HTMLElement): Element {
    let current: Element | null = node.parentElement;
    while (current && current !== boundary) {
        if (BLOCK_TAGS.has(current.tagName)) return current;
        current = current.parentElement;
    }
    return boundary;
}

function isClippingOverflow(value: string): boolean {
    return value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll';
}

export interface AncestorOverflowClip {
    clipsX: boolean;
    clipsY: boolean;
    hidden?: boolean;
    rect: SessionFindViewportRect;
}

/**
 * Pure geometric intersection & collinear merge: clips raw `Range.getClientRects()` against every
 * overflow-clipping ancestor up to `rowEl` and merges adjacent inline boxes on the same line.
 */
export function clipAndMergeRangeRects(
    rawRects: ReadonlyArray<{ left: number; top: number; right: number; bottom: number; width: number; height: number }>,
    ancestorClips: readonly AncestorOverflowClip[],
): SessionFindViewportRect[] {
    let rects: MutableRect[] = [];
    for (const r of rawRects) {
        if (r.width > 0.5 && r.height > 0.5) {
            rects.push({
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
            });
        }
    }
    if (rects.length === 0) return [];

    for (const anc of ancestorClips) {
        if (anc.hidden) return [];
        if (!anc.clipsX && !anc.clipsY) continue;
        const clip = anc.rect;
        const nextRects: MutableRect[] = [];
        for (const r of rects) {
            const left = anc.clipsX ? Math.max(r.left, clip.left) : r.left;
            const right = anc.clipsX ? Math.min(r.right, clip.right) : r.right;
            const top = anc.clipsY ? Math.max(r.top, clip.top) : r.top;
            const bottom = anc.clipsY ? Math.min(r.bottom, clip.bottom) : r.bottom;
            if (right - left >= 1 && bottom - top >= 1) {
                nextRects.push({ left, top, right, bottom });
            }
        }
        rects = nextRects;
        if (rects.length === 0) return [];
    }

    // Merge collinear adjacent sub-rects (e.g. a single match crossing syntax-highlighted `<span>`s)
    // so they paint as one seamless highlight pill without internal border seams.
    rects.sort((a, b) => (Math.abs(a.top - b.top) <= 2 ? a.left - b.left : a.top - b.top));
    const merged: SessionFindViewportRect[] = [];
    for (const cur of rects) {
        const prev = merged[merged.length - 1];
        if (
            prev
            && Math.abs(prev.top - cur.top) <= 2
            && Math.abs((prev.bottom - prev.top) - (cur.bottom - cur.top)) <= 4
            && cur.left <= prev.right + 1.5
        ) {
            prev.right = Math.max(prev.right, cur.right);
            prev.top = Math.min(prev.top, cur.top);
            prev.bottom = Math.max(prev.bottom, cur.bottom);
        } else {
            merged.push({ ...cur });
        }
    }
    return merged;
}

/**
 * Resolves the chain of overflow-clipping ancestors from `startEl` up to `rowEl`, memoized per
 * `applySessionFindHighlights` pass so high-frequency single-character queries don't repeat
 * `getComputedStyle` / `getBoundingClientRect` for every occurrence in the same element.
 * Returns `null` if any ancestor is visually hidden (`display: none`, `visibility: hidden`, `opacity: 0`).
 */
function resolveAncestorClips(
    startEl: Element | null,
    rowEl: HTMLElement,
    cache?: Map<Element, AncestorOverflowClip[] | null>,
): AncestorOverflowClip[] | null {
    if (!startEl || !rowEl.contains(startEl)) return [];
    if (cache?.has(startEl)) return cache.get(startEl)!;

    const parentClips = startEl === rowEl
        ? []
        : resolveAncestorClips(startEl.parentElement, rowEl, cache);
    if (parentClips === null) {
        cache?.set(startEl, null);
        return null;
    }

    const cs = window.getComputedStyle(startEl);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') {
        cache?.set(startEl, null);
        return null;
    }

    const clipsX = isClippingOverflow(cs.overflowX);
    const clipsY = isClippingOverflow(cs.overflowY);
    if (!clipsX && !clipsY) {
        cache?.set(startEl, parentClips);
        return parentClips;
    }

    const clip = startEl.getBoundingClientRect();
    const ownClip: AncestorOverflowClip = {
        clipsX,
        clipsY,
        rect: {
            left: clip.left,
            top: clip.top,
            right: clip.right,
            bottom: clip.bottom,
        },
    };
    const combined = parentClips.length === 0 ? [ownClip] : [ownClip, ...parentClips];
    cache?.set(startEl, combined);
    return combined;
}

/**
 * Computes the client rects of `range` that remain genuinely visible to the user after intersecting
 * with every overflow-clipping ancestor up to `rowEl` (e.g. `numberOfLines={1}` single-line ellipsis
 * headers or horizontal code-block scrollers). Ranges clipped completely off-screen return `[]`.
 */
export function getVisibleRangeClientRects(
    range: Range,
    rowEl: HTMLElement,
    clipCache?: Map<Element, AncestorOverflowClip[] | null>,
): SessionFindViewportRect[] {
    const rawList = Array.from(range.getClientRects());
    if (rawList.length === 0) return [];

    const common = range.commonAncestorContainer;
    const startEl: Element | null = common.nodeType === Node.ELEMENT_NODE
        ? (common as Element)
        : common.parentElement;

    const ancestorClips = resolveAncestorClips(startEl, rowEl, clipCache);
    if (ancestorClips === null) return [];

    return clipAndMergeRangeRects(rawList, ancestorClips);
}

type VisibleMatch = {
    rects: SessionFindViewportRect[];
};

/**
 * Collects visibly rendered text occurrences inside a single `[data-message-id]` row, grouped by
 * block element so inline formatting / syntax-highlighting `<span>`s match seamlessly while text
 * clipped away behind `overflow: hidden` / `text-overflow: ellipsis` is excluded.
 */
function collectRowVisibleMatches(
    rowEl: HTMLElement,
    normalizedNeedle: string,
    caseSensitive: boolean,
    clipCache: Map<Element, AncestorOverflowClip[] | null>,
): VisibleMatch[] {
    if (!normalizedNeedle) return [];
    const walker = document.createTreeWalker(rowEl, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const text = node.nodeValue;
            if (!text) return NodeFilter.FILTER_REJECT;
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            const tag = parent.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
            if (parent.closest('[data-find-ignore="true"]')) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });

    const groups: Text[][] = [];
    let lastBlock: Element | null = null;
    let current: Node | null;
    while ((current = walker.nextNode())) {
        const textNode = current as Text;
        const block = nearestBlockAncestor(textNode, rowEl);
        if (block !== lastBlock || groups.length === 0) {
            groups.push([textNode]);
            lastBlock = block;
        } else {
            groups[groups.length - 1]!.push(textNode);
        }
    }

    const matches: VisibleMatch[] = [];

    for (const group of groups) {
        let rawConcat = '';
        const segments: TextSegment[] = [];
        for (const node of group) {
            const val = node.nodeValue ?? '';
            if (!val) continue;
            segments.push({
                node,
                rawStart: rawConcat.length,
                rawEnd: rawConcat.length + val.length,
            });
            rawConcat += val;
        }
        if (!rawConcat) continue;

        let normText = '';
        const normToRawStart: number[] = [];
        const normToRawEnd: number[] = [];

        for (let rawIdx = 0; rawIdx < rawConcat.length;) {
            const codePoint = rawConcat.codePointAt(rawIdx)!;
            const rawStep = codePoint > 0xffff ? 2 : 1;
            const rawSlice = rawConcat.slice(rawIdx, rawIdx + rawStep);
            const normSlice = normalizeCharForFind(rawSlice, caseSensitive);
            for (let k = 0; k < normSlice.length; k++) {
                normToRawStart.push(rawIdx);
                normToRawEnd.push(rawIdx + rawStep);
            }
            normText += normSlice;
            rawIdx += rawStep;
        }

        if (normText.length < normalizedNeedle.length) continue;

        let searchPos = 0;
        while (searchPos <= normText.length - normalizedNeedle.length) {
            const hitStartNorm = normText.indexOf(normalizedNeedle, searchPos);
            if (hitStartNorm === -1) break;
            const hitEndNorm = hitStartNorm + normalizedNeedle.length;
            const rawStart = normToRawStart[hitStartNorm];
            const rawEnd = normToRawEnd[hitEndNorm - 1];
            if (rawStart !== undefined && rawEnd !== undefined && rawEnd >= rawStart) {
                const range = buildRangeFromSegments(segments, rawStart, rawEnd);
                if (range) {
                    const rects = getVisibleRangeClientRects(range, rowEl, clipCache);
                    if (rects.length > 0) {
                        matches.push({ rects });
                    }
                }
            }
            searchPos = hitEndNorm;
        }
    }

    return matches;
}

function buildRangeFromSegments(segments: readonly TextSegment[], rawStart: number, rawEnd: number): Range | null {
    let startSeg: TextSegment | null = null;
    let endSeg: TextSegment | null = null;
    for (const seg of segments) {
        if (!startSeg && rawStart >= seg.rawStart && rawStart < seg.rawEnd) {
            startSeg = seg;
        }
        if (rawEnd > seg.rawStart && rawEnd <= seg.rawEnd) {
            endSeg = seg;
            break;
        }
    }
    if (!startSeg || !endSeg) return null;
    try {
        const range = document.createRange();
        range.setStart(startSeg.node, rawStart - startSeg.rawStart);
        range.setEnd(endSeg.node, rawEnd - endSeg.rawStart);
        return range;
    } catch {
        return null;
    }
}

let lastActiveRowOutlineEl: HTMLElement | null = null;

function clearActiveRowOutline(): void {
    if (lastActiveRowOutlineEl) {
        lastActiveRowOutlineEl.removeAttribute('data-find-active-row');
        lastActiveRowOutlineEl = null;
    }
}

function resolveOverlayElement(container: HTMLElement): HTMLElement {
    let overlay = container.querySelector<HTMLElement>(`[${OVERLAY_ATTR}="true"]`);
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.setAttribute(OVERLAY_ATTR, 'true');
        overlay.setAttribute('data-find-ignore', 'true');
        overlay.style.position = 'absolute';
        overlay.style.top = '0';
        overlay.style.left = '0';
        overlay.style.right = '0';
        overlay.style.bottom = '0';
        overlay.style.pointerEvents = 'none';
        overlay.style.overflow = 'hidden';
        overlay.style.zIndex = '4';
        container.appendChild(overlay);
    }
    return overlay;
}

export function clearSessionFindHighlights(container?: HTMLElement | null): void {
    clearActiveRowOutline();
    if (container) {
        const localOverlay = container.querySelector<HTMLElement>(`[${OVERLAY_ATTR}="true"]`);
        localOverlay?.replaceChildren();
    } else if (typeof document !== 'undefined') {
        document.querySelectorAll<HTMLElement>(`[${OVERLAY_ATTR}="true"]`).forEach((el) => {
            el.replaceChildren();
        });
    }
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
        const registry = (CSS as unknown as { highlights?: Map<string, { clear?: () => void }> }).highlights;
        registry?.get('happy-find-match')?.clear?.();
        registry?.get('happy-find-active')?.clear?.();
        registry?.delete?.('happy-find-match');
        registry?.delete?.('happy-find-active');
    }
}

function createHighlightBoxElement(
    rect: SessionFindViewportRect,
    containerRect: DOMRect,
    active: boolean,
    dark: boolean,
): HTMLDivElement {
    const box = document.createElement('div');
    const style = box.style;
    style.position = 'absolute';
    style.left = `${rect.left - containerRect.left}px`;
    style.top = `${rect.top - containerRect.top}px`;
    style.width = `${rect.right - rect.left}px`;
    style.height = `${rect.bottom - rect.top}px`;
    style.borderRadius = '3px';
    style.pointerEvents = 'none';
    style.boxSizing = 'border-box';

    if (dark) {
        if (active) {
            style.backgroundColor = 'rgba(255, 159, 10, 0.36)';
            style.boxShadow = '0 0 0 1.5px #FF9F0A';
            style.zIndex = '2';
        } else {
            style.backgroundColor = 'rgba(255, 214, 10, 0.22)';
            style.border = '1px solid rgba(255, 214, 10, 0.34)';
            style.zIndex = '1';
        }
    } else {
        if (active) {
            style.backgroundColor = 'rgba(255, 149, 0, 0.34)';
            style.boxShadow = '0 0 0 1.5px #E07000';
            style.zIndex = '2';
        } else {
            style.backgroundColor = 'rgba(255, 214, 0, 0.34)';
            style.zIndex = '1';
        }
    }
    return box;
}

/**
 * Renders geometric highlight pills into an in-canvas `pointer-events: none` overlay inside
 * `container` (`windowElRef`). Unlike `CSS.highlights`, this works reliably in WebKit/WKWebView
 * across `-webkit-user-select: none` (`<TouchableOpacity>` tool cards) and flex trees, never leaves
 * stale `RenderText` repaint ghosts, and excludes text clipped behind `overflow: hidden` ellipsis.
 */
export function applySessionFindHighlights(params: {
    container: HTMLElement | null;
    query: string;
    caseSensitive: boolean;
    dark?: boolean;
    activeTarget: SessionFindActiveTarget | null;
}): {
    domCountsByMessageId: Map<string, number>;
    activeRect: SessionFindViewportRect | null;
    activeRowEl: HTMLElement | null;
} {
    const { container, query, caseSensitive, dark = false, activeTarget } = params;
    const domCountsByMessageId = new Map<string, number>();

    if (!container || !query || !query.trim()) {
        clearSessionFindHighlights(container);
        return { domCountsByMessageId, activeRect: null, activeRowEl: null };
    }

    ensureFindHighlightStyles();
    const normalizedNeedle = normalizeQueryForFind(query, caseSensitive);
    if (!normalizedNeedle) {
        clearSessionFindHighlights(container);
        return { domCountsByMessageId, activeRect: null, activeRowEl: null };
    }

    const overlay = resolveOverlayElement(container);
    const containerRect = container.getBoundingClientRect();
    const clipCache = new Map<Element, AncestorOverflowClip[] | null>();

    const rowEls = container.querySelectorAll<HTMLElement>('[data-message-id]');
    const fragment = document.createDocumentFragment();
    let activeRect: SessionFindViewportRect | null = null;
    let activeRowEl: HTMLElement | null = null;

    rowEls.forEach((rowEl) => {
        const messageId = rowEl.getAttribute('data-message-id');
        if (!messageId) return;
        const isFoldedRow = rowEl.getAttribute('data-message-folded') === 'true';
        const isActiveMessage = activeTarget?.messageId === messageId;
        if (isActiveMessage) {
            activeRowEl = rowEl;
        }

        // A folded row's body is unmounted; do not overwrite its pre-estimated match count with 0
        // so jumping to it still reveals/unfolds the turn.
        if (isFoldedRow) {
            return;
        }

        const matches = collectRowVisibleMatches(rowEl, normalizedNeedle, caseSensitive, clipCache);
        domCountsByMessageId.set(messageId, matches.length);

        let chosenActiveIdx = -1;
        if (isActiveMessage && matches.length > 0) {
            chosenActiveIdx = Math.min(activeTarget.occurrenceInMessage, matches.length - 1);
        }

        for (let idx = 0; idx < matches.length; idx++) {
            const match = matches[idx]!;
            const isActiveOcc = idx === chosenActiveIdx;
            if (isActiveOcc) {
                activeRect = match.rects[0] ?? null;
            }
            for (const rect of match.rects) {
                fragment.appendChild(createHighlightBoxElement(rect, containerRect, isActiveOcc, dark));
            }
        }
    });

    overlay.replaceChildren(fragment);

    // Outline the row card only when the active message is mounted & unfolded with no inline text
    // rect (e.g. a >20,000-char collapsed user message summary card).
    if (activeRowEl && !activeRect && activeTarget?.collapsedRowOnly) {
        if (lastActiveRowOutlineEl && lastActiveRowOutlineEl !== activeRowEl) {
            lastActiveRowOutlineEl.removeAttribute('data-find-active-row');
        }
        (activeRowEl as HTMLElement).setAttribute('data-find-active-row', 'true');
        lastActiveRowOutlineEl = activeRowEl;
        const rowRect = (activeRowEl as HTMLElement).getBoundingClientRect();
        if (rowRect.width > 0 && rowRect.height > 0) {
            activeRect = {
                top: rowRect.top,
                bottom: rowRect.bottom,
                left: rowRect.left,
                right: rowRect.right,
            };
        }
    } else {
        clearActiveRowOutline();
    }

    return { domCountsByMessageId, activeRect, activeRowEl };
}
