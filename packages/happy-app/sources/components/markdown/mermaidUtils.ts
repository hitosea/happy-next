export type MermaidTheme = 'dark' | 'default';
export type MermaidWebViewMode = 'inline' | 'fullscreen';

export type MermaidWebViewCommand =
    | {
        type: 'render';
        code: string;
        theme: MermaidTheme;
        backgroundColor: string;
        mode: MermaidWebViewMode;
        maxInlineHeight?: number;
    }
    | { type: 'zoomIn' }
    | { type: 'zoomOut' }
    | { type: 'resetZoom' };

export type MermaidWebViewEvent =
    | { type: 'ready' }
    | {
        type: 'rendered';
        width: number;
        height: number;
        clipped: boolean;
        svgWidth?: number;
        svgHeight?: number;
    }
    | { type: 'error'; message: string }
    | { type: 'zoom'; scale: number }
    | { type: 'tap' };

export type ViewportPadding =
    | number
    | {
        top: number;
        right: number;
        bottom: number;
        left: number;
    };

export type DiagramTransform = {
    fitScale: number;
    minScale: number;
    maxScale: number;
    scale: number;
    tx: number;
    ty: number;
};

export const MAX_INLINE_MERMAID_HEIGHT = 360;
export const DEFAULT_INLINE_MERMAID_HEIGHT = 180;
export const MIN_INLINE_MERMAID_HEIGHT = 96;

export function getMermaidThemeName(isDark: boolean): MermaidTheme {
    return isDark ? 'dark' : 'default';
}

/**
 * Fast, deterministic non-cryptographic content key for caching Mermaid diagram dimensions.
 * Uses two independent 32-bit FNV-1a passes plus content length to keep collisions negligible.
 */
export function hashMermaidContent(content: string): string {
    const normalized = content.trim();
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= ch + i;
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${normalized.length}`;
}

export function computeInlineMetricsFromIntrinsic(
    svgWidth: number,
    svgHeight: number,
    containerWidth: number,
    maxInlineHeight = MAX_INLINE_MERMAID_HEIGHT
): { height: number; clipped: boolean } {
    const safeSvgW = Math.max(1, svgWidth);
    const safeSvgH = Math.max(1, svgHeight);
    const availW = Math.max(80, containerWidth - 24);
    const scale = Math.min(1, availW / safeSvgW);
    const displayH = Math.round(safeSvgH * scale);
    const measuredH = Math.max(MIN_INLINE_MERMAID_HEIGHT, displayH + 24);
    return {
        height: Math.min(measuredH, maxInlineHeight),
        clipped: measuredH > maxInlineHeight,
    };
}

export function sanitizeMermaidRenderId(rawId: string, suffix?: string | number): string {
    const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
    const base = cleaned.length > 0 ? cleaned : 'diagram';
    return suffix !== undefined ? `mermaid-${base}-${suffix}` : `mermaid-${base}`;
}

export function buildWebViewCommandScript(command: MermaidWebViewCommand): string {
    const safeJson = JSON.stringify(command)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    return `window.__happyMermaidCommand && window.__happyMermaidCommand(${safeJson});true;`;
}

export function parseMermaidWebViewEvent(rawData: string): MermaidWebViewEvent | null {
    try {
        const data = JSON.parse(rawData);
        if (!data || typeof data !== 'object' || typeof data.type !== 'string') {
            return null;
        }
        switch (data.type) {
            case 'ready':
                return { type: 'ready' };
            case 'tap':
                return { type: 'tap' };
            case 'rendered': {
                const width = Number(data.width);
                const height = Number(data.height);
                if (!Number.isFinite(width) || !Number.isFinite(height) || height <= 0) {
                    return null;
                }
                const svgWidth = Number(data.svgWidth);
                const svgHeight = Number(data.svgHeight);
                return {
                    type: 'rendered',
                    width: Math.max(0, width),
                    height: Math.max(MIN_INLINE_MERMAID_HEIGHT, height),
                    clipped: Boolean(data.clipped),
                    svgWidth: Number.isFinite(svgWidth) && svgWidth > 0 ? svgWidth : undefined,
                    svgHeight: Number.isFinite(svgHeight) && svgHeight > 0 ? svgHeight : undefined,
                };
            }
            case 'error':
                return {
                    type: 'error',
                    message: typeof data.message === 'string' ? data.message : 'Mermaid render error',
                };
            case 'zoom': {
                const scale = Number(data.scale);
                if (!Number.isFinite(scale) || scale <= 0) {
                    return null;
                }
                return { type: 'zoom', scale: Math.round(scale) };
            }
            default:
                return null;
        }
    } catch {
        return null;
    }
}

export function extractSvgDimensions(svg: string): { width: number; height: number } | null {
    const svgTagMatch = svg.match(/<svg\b[^>]*>/i);
    if (!svgTagMatch) return null;
    const tag = svgTagMatch[0];

    const viewBoxMatch = tag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
    if (viewBoxMatch) {
        const parts = viewBoxMatch[1]
            .trim()
            .split(/[\s,]+/)
            .map(Number);
        if (
            parts.length === 4 &&
            Number.isFinite(parts[2]) &&
            Number.isFinite(parts[3]) &&
            parts[2] > 0 &&
            parts[3] > 0
        ) {
            return { width: parts[2], height: parts[3] };
        }
    }

    const widthMatch = tag.match(/\bwidth\s*=\s*["']([0-9.]+)(?:px)?["']/i);
    const heightMatch = tag.match(/\bheight\s*=\s*["']([0-9.]+)(?:px)?["']/i);
    if (widthMatch && heightMatch) {
        const width = Number(widthMatch[1]);
        const height = Number(heightMatch[1]);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
            return { width, height };
        }
    }

    return null;
}

export function normalizeSvgForViewport(
    svg: string
): { svg: string; width: number; height: number } | null {
    const dims = extractSvgDimensions(svg);
    if (!dims) return null;

    const svgTagMatch = svg.match(/<svg\b[^>]*>/i);
    if (!svgTagMatch) return null;

    const originalTag = svgTagMatch[0];
    const hasViewBox = /\bviewBox\s*=/i.test(originalTag);

    let updatedTag = originalTag
        .replace(/\s+width\s*=\s*["'][^"']*["']/gi, '')
        .replace(/\s+height\s*=\s*["'][^"']*["']/gi, '');

    if (/\s+style\s*=\s*["'][^"']*["']/i.test(updatedTag)) {
        updatedTag = updatedTag.replace(/\s+style\s*=\s*(["'])([^"']*)\1/i, (_match, quote, styleBody) => {
            const cleanedStyle = String(styleBody)
                .replace(/(?:^|;)\s*(?:max-width|max-height|width|height)\s*:[^;]*/gi, '')
                .trim()
                .replace(/^;+|;+$/g, '');
            const merged = cleanedStyle
                ? `${cleanedStyle};display:block;width:100%;height:100%;max-width:none;`
                : 'display:block;width:100%;height:100%;max-width:none;';
            return ` style=${quote}${merged}${quote}`;
        });
    } else {
        updatedTag = updatedTag.replace(
            />$/,
            ' style="display:block;width:100%;height:100%;max-width:none;">'
        );
    }

    const injectedAttrs = `${hasViewBox ? '' : ` viewBox="0 0 ${dims.width} ${dims.height}"`} width="100%" height="100%"`;
    updatedTag = updatedTag.replace(/>$/, `${injectedAttrs}>`);

    return {
        svg: svg.replace(originalTag, updatedTag),
        width: dims.width,
        height: dims.height,
    };
}

export function clampNumber(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

export function computeFitTransform(
    viewportWidth: number,
    viewportHeight: number,
    contentWidth: number,
    contentHeight: number,
    padding: ViewportPadding = 32
): DiagramTransform {
    const safeVW = Math.max(1, viewportWidth);
    const safeVH = Math.max(1, viewportHeight);
    const safeCW = Math.max(1, contentWidth);
    const safeCH = Math.max(1, contentHeight);

    const pad =
        typeof padding === 'number'
            ? { top: padding, right: padding, bottom: padding, left: padding }
            : padding;

    const availW = Math.max(32, safeVW - pad.left - pad.right);
    const availH = Math.max(32, safeVH - pad.top - pad.bottom);
    const fitScale = Math.min(availW / safeCW, availH / safeCH, 2.5);
    const minScale = Math.min(fitScale * 0.5, 0.25);
    const maxScale = Math.max(fitScale * 8, 8);

    const scaledW = safeCW * fitScale;
    const scaledH = safeCH * fitScale;

    return {
        fitScale,
        minScale,
        maxScale,
        scale: fitScale,
        tx: pad.left + (availW - scaledW) / 2,
        ty: pad.top + (availH - scaledH) / 2,
    };
}

export function zoomAroundPoint(
    current: DiagramTransform,
    nextScale: number,
    pivotX: number,
    pivotY: number
): DiagramTransform {
    const clampedScale = clampNumber(nextScale, current.minScale, current.maxScale);
    const contentX = (pivotX - current.tx) / current.scale;
    const contentY = (pivotY - current.ty) / current.scale;
    return {
        ...current,
        scale: clampedScale,
        tx: pivotX - contentX * clampedScale,
        ty: pivotY - contentY * clampedScale,
    };
}

export function getRelativeZoomPercent(transform: DiagramTransform): number {
    if (transform.fitScale <= 0) return 100;
    return Math.max(1, Math.round((transform.scale / transform.fitScale) * 100));
}

// Serialize web mermaid.render calls because mermaid.initialize mutates global configuration
// and concurrent renders can conflict on theme or temporary DOM elements.
let webRenderQueue: Promise<unknown> = Promise.resolve();
let webRenderCounter = 0;
let lastWebInitializedTheme: MermaidTheme | null = null;

export function renderMermaidSvgOnWeb(
    code: string,
    theme: MermaidTheme,
    baseId: string
): Promise<string> {
    const task = webRenderQueue.then(async () => {
        const mermaidModule: any = await import('mermaid');
        const mermaid = mermaidModule.default || mermaidModule;
        const renderId = sanitizeMermaidRenderId(baseId, ++webRenderCounter);

        if (mermaid.initialize && lastWebInitializedTheme !== theme) {
            mermaid.initialize({
                startOnLoad: false,
                theme,
                securityLevel: 'strict',
                fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            });
            lastWebInitializedTheme = theme;
        }

        try {
            const { svg } = await mermaid.render(renderId, code);
            if (typeof document !== 'undefined') {
                document.getElementById(`d${renderId}`)?.remove();
            }
            return svg as string;
        } catch (error) {
            if (typeof document !== 'undefined') {
                document.getElementById(`d${renderId}`)?.remove();
            }
            throw error;
        }
    });

    // Keep queue alive even when an individual diagram fails to parse.
    webRenderQueue = task.catch(() => undefined);
    return task;
}
