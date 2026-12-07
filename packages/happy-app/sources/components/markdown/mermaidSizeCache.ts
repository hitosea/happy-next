import { createPersistedLruCache } from '@/utils/persistedLruCache';
import { mermaidSizeCacheStorage } from '@/sync/persistence';
import {
    computeInlineMetricsFromIntrinsic,
    hashMermaidContent,
    MAX_INLINE_MERMAID_HEIGHT,
    MIN_INLINE_MERMAID_HEIGHT,
    type MermaidTheme,
} from './mermaidUtils';

export type CachedMermaidSize = {
    /** Intrinsic SVG width from viewBox */
    svgWidth: number;
    /** Intrinsic SVG height from viewBox */
    svgHeight: number;
    /** Last measured rendered card height (already capped at MAX_INLINE_MERMAID_HEIGHT) */
    lastInlineHeight: number;
    /** Whether the inline preview was clipped at last measurement */
    lastClipped: boolean;
};

const SIZE_CACHE_MAX_ENTRIES = 200;
const SIZE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const WEB_SVG_MEMORY_CACHE_MAX = 60;

const persistedSizeCache = createPersistedLruCache<CachedMermaidSize>({
    maxSize: SIZE_CACHE_MAX_ENTRIES,
    maxAgeMs: SIZE_CACHE_MAX_AGE_MS,
    maxSerializedChars: 64 * 1024,
    storage: mermaidSizeCacheStorage(),
});

// In-memory LRU for rendered web SVGs so virtualized message scrolling doesn't flicker.
const webSvgMemoryCache = createPersistedLruCache<string>({
    maxSize: WEB_SVG_MEMORY_CACHE_MAX,
});

export function getCachedMermaidSize(content: string): CachedMermaidSize | undefined {
    const entry = persistedSizeCache.get(hashMermaidContent(content));
    if (
        !entry ||
        !Number.isFinite(entry.svgWidth) ||
        !Number.isFinite(entry.svgHeight) ||
        entry.svgWidth <= 0 ||
        entry.svgHeight <= 0 ||
        !Number.isFinite(entry.lastInlineHeight) ||
        entry.lastInlineHeight <= 0
    ) {
        return undefined;
    }
    return entry;
}

export function getInitialInlineMermaidLayout(
    content: string,
    containerWidth?: number
): { height: number; clipped: boolean } | null {
    const cached = getCachedMermaidSize(content);
    if (!cached) return null;

    if (containerWidth && containerWidth > 0) {
        return computeInlineMetricsFromIntrinsic(
            cached.svgWidth,
            cached.svgHeight,
            containerWidth,
            MAX_INLINE_MERMAID_HEIGHT
        );
    }

    return {
        height: Math.min(
            MAX_INLINE_MERMAID_HEIGHT,
            Math.max(MIN_INLINE_MERMAID_HEIGHT, Math.round(cached.lastInlineHeight))
        ),
        clipped: Boolean(cached.lastClipped),
    };
}

export function saveCachedMermaidSize(
    content: string,
    metrics: {
        svgWidth?: number;
        svgHeight?: number;
        inlineHeight: number;
        clipped: boolean;
    }
): void {
    const key = hashMermaidContent(content);
    const existing = persistedSizeCache.get(key);
    const svgWidth =
        metrics.svgWidth && Number.isFinite(metrics.svgWidth) && metrics.svgWidth > 0
            ? Math.round(metrics.svgWidth)
            : existing?.svgWidth ?? 0;
    const svgHeight =
        metrics.svgHeight && Number.isFinite(metrics.svgHeight) && metrics.svgHeight > 0
            ? Math.round(metrics.svgHeight)
            : existing?.svgHeight ?? 0;
    const inlineHeight = Math.min(
        MAX_INLINE_MERMAID_HEIGHT,
        Math.max(MIN_INLINE_MERMAID_HEIGHT, Math.round(metrics.inlineHeight))
    );

    if (svgWidth <= 0 || svgHeight <= 0) return;

    // Avoid redundant MMKV writes when dimensions haven't meaningfully changed.
    if (
        existing &&
        Math.abs(existing.svgWidth - svgWidth) <= 1 &&
        Math.abs(existing.svgHeight - svgHeight) <= 1 &&
        Math.abs(existing.lastInlineHeight - inlineHeight) <= 1 &&
        existing.lastClipped === metrics.clipped
    ) {
        return;
    }

    persistedSizeCache.set(key, {
        svgWidth,
        svgHeight,
        lastInlineHeight: inlineHeight,
        lastClipped: metrics.clipped,
    });
}

export function getCachedWebMermaidSvg(content: string, theme: MermaidTheme): string | undefined {
    return webSvgMemoryCache.get(`${theme}:${hashMermaidContent(content)}`);
}

export function saveCachedWebMermaidSvg(content: string, theme: MermaidTheme, svg: string): void {
    webSvgMemoryCache.set(`${theme}:${hashMermaidContent(content)}`, svg);
}
