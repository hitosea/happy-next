import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    buildWebViewCommandScript,
    computeFitTransform,
    computeInlineMetricsFromIntrinsic,
    extractSvgDimensions,
    getMermaidThemeName,
    getRelativeZoomPercent,
    hashMermaidContent,
    MAX_INLINE_MERMAID_HEIGHT,
    MIN_INLINE_MERMAID_HEIGHT,
    normalizeSvgForViewport,
    parseMermaidWebViewEvent,
    sanitizeMermaidRenderId,
    zoomAroundPoint,
} from './mermaidUtils';

describe('mermaidUtils', () => {
    it('maps app theme darkness to mermaid theme names', () => {
        expect(getMermaidThemeName(true)).toBe('dark');
        expect(getMermaidThemeName(false)).toBe('default');
    });

    it('sanitizes React useId values into valid DOM element IDs', () => {
        expect(sanitizeMermaidRenderId(':r1a:', 3)).toBe('mermaid-r1a-3');
        expect(sanitizeMermaidRenderId(':::', 1)).toBe('mermaid-diagram-1');
    });

    it('escapes HTML-sensitive characters and script terminators in WebView command scripts', () => {
        const script = buildWebViewCommandScript({
            type: 'render',
            code: 'graph TD\nA["List<T> & </script>"] --> B',
            theme: 'dark',
            backgroundColor: '#1a1a1a',
            mode: 'inline',
        });

        expect(script).toContain('window.__happyMermaidCommand');
        expect(script).not.toContain('</script>');
        expect(script).not.toContain('<T>');
        expect(script).toContain('\\u003c/script\\u003e');
        expect(script).toContain('\\u0026');
        expect(script.endsWith(';true;')).toBe(true);
    });

    it('validates and parses WebView events safely', () => {
        expect(parseMermaidWebViewEvent(JSON.stringify({ type: 'ready' }))).toEqual({
            type: 'ready',
        });
        expect(parseMermaidWebViewEvent(JSON.stringify({ type: 'tap' }))).toEqual({
            type: 'tap',
        });
        expect(
            parseMermaidWebViewEvent(
                JSON.stringify({ type: 'rendered', width: 320, height: 24, clipped: false })
            )
        ).toEqual({
            type: 'rendered',
            width: 320,
            height: MIN_INLINE_MERMAID_HEIGHT,
            clipped: false,
        });
        expect(
            parseMermaidWebViewEvent(
                JSON.stringify({
                    type: 'rendered',
                    width: 640,
                    height: 420,
                    clipped: true,
                    svgWidth: 820,
                    svgHeight: 1120,
                })
            )
        ).toEqual({
            type: 'rendered',
            width: 640,
            height: 420,
            clipped: true,
            svgWidth: 820,
            svgHeight: 1120,
        });
        expect(parseMermaidWebViewEvent(JSON.stringify({ type: 'zoom', scale: 149.6 }))).toEqual({
            type: 'zoom',
            scale: 150,
        });
        expect(
            parseMermaidWebViewEvent(JSON.stringify({ type: 'error', message: 'Parse error' }))
        ).toEqual({
            type: 'error',
            message: 'Parse error',
        });
        expect(parseMermaidWebViewEvent('not-json')).toBeNull();
        expect(parseMermaidWebViewEvent(JSON.stringify({ type: 'unknown' }))).toBeNull();
        expect(parseMermaidWebViewEvent(JSON.stringify({ type: 'rendered', width: 100, height: -5 }))).toBeNull();
    });

    it('extracts intrinsic dimensions from SVG viewBox or width/height attributes', () => {
        expect(
            extractSvgDimensions('<svg id="m" viewBox="0 0 640.5 320.25" width="100%"></svg>')
        ).toEqual({ width: 640.5, height: 320.25 });

        expect(
            extractSvgDimensions('<svg viewBox="-10,-20,400,200"></svg>')
        ).toEqual({ width: 400, height: 200 });

        expect(
            extractSvgDimensions('<svg width="480px" height="240px"></svg>')
        ).toEqual({ width: 480, height: 240 });

        expect(extractSvgDimensions('<svg width="100%" height="auto"></svg>')).toBeNull();
        expect(extractSvgDimensions('<div>not svg</div>')).toBeNull();
    });

    it('fits and centers diagrams inside the viewport', () => {
        const fit = computeFitTransform(1000, 600, 2000, 1000, 50);
        // Available: 900 x 500 -> min(0.45, 0.5) = 0.45
        expect(fit.fitScale).toBeCloseTo(0.45, 4);
        expect(fit.scale).toBeCloseTo(0.45, 4);
        expect(fit.tx).toBeCloseTo(50, 4);
        expect(fit.ty).toBeCloseTo(75, 4);
        expect(getRelativeZoomPercent(fit)).toBe(100);
    });

    it('keeps the focal point anchored while zooming and respects bounds', () => {
        const initial = computeFitTransform(800, 600, 400, 300, 40);
        const pivotX = 320;
        const pivotY = 210;
        const beforeContentX = (pivotX - initial.tx) / initial.scale;
        const beforeContentY = (pivotY - initial.ty) / initial.scale;

        const zoomed = zoomAroundPoint(initial, initial.scale * 2, pivotX, pivotY);
        const afterContentX = (pivotX - zoomed.tx) / zoomed.scale;
        const afterContentY = (pivotY - zoomed.ty) / zoomed.scale;

        expect(afterContentX).toBeCloseTo(beforeContentX, 5);
        expect(afterContentY).toBeCloseTo(beforeContentY, 5);
        expect(getRelativeZoomPercent(zoomed)).toBe(200);

        const clampedHigh = zoomAroundPoint(initial, 999, pivotX, pivotY);
        expect(clampedHigh.scale).toBe(initial.maxScale);

        const clampedLow = zoomAroundPoint(initial, 0.001, pivotX, pivotY);
        expect(clampedLow.scale).toBe(initial.minScale);
    });

    it('normalizes Mermaid v11 SVG tags to fill viewport container without max-width clipping', () => {
        const raw =
            '<svg id="m1" width="100%" aria-roledescription="flowchart-v2" style="max-width: 482.5px; background-color: transparent;" viewBox="0 0 482.5 920"><g/></svg>';
        const normalized = normalizeSvgForViewport(raw);
        expect(normalized).not.toBeNull();
        expect(normalized!.width).toBe(482.5);
        expect(normalized!.height).toBe(920);
        expect(normalized!.svg).toContain('width="100%" height="100%"');
        expect(normalized!.svg).toContain('max-width:none;');
        expect(normalized!.svg).not.toContain('max-width: 482.5px');
        expect(normalized!.svg).toContain('background-color: transparent');
    });

    it('hashes mermaid content deterministically and computes cached inline metrics', () => {
        const h1 = hashMermaidContent('graph TD\nA-->B');
        const h2 = hashMermaidContent('  graph TD\nA-->B\n');
        const h3 = hashMermaidContent('graph TD\nA-->C');
        expect(h1).toBe(h2);
        expect(h1).not.toBe(h3);

        // Small diagram fits without clipping
        expect(computeInlineMetricsFromIntrinsic(240, 140, 360)).toEqual({
            height: 164,
            clipped: false,
        });

        // Tall vertical diagram clips at MAX_INLINE_MERMAID_HEIGHT
        expect(computeInlineMetricsFromIntrinsic(480, 1100, 360)).toEqual({
            height: MAX_INLINE_MERMAID_HEIGHT,
            clipped: true,
        });
    });

    it('supports asymmetric viewport padding in computeFitTransform', () => {
        const fit = computeFitTransform(1000, 700, 500, 1000, {
            top: 20,
            right: 30,
            bottom: 80,
            left: 30,
        });
        // Available: 940 x 600 -> fitScale = 600 / 1000 = 0.6
        expect(fit.fitScale).toBeCloseTo(0.6, 4);
        expect(fit.tx).toBeCloseTo(30 + (940 - 300) / 2, 4);
        expect(fit.ty).toBeCloseTo(20, 4);
    });
});

describe('offline mermaidRenderer.html generator', () => {
    it('builds a strictly offline HTML bundle with local mermaid runtime and no CDN links', () => {
        const buildMermaidRenderer = require('../../scripts/buildMermaidRenderer.cjs');
        const outputPath: string = buildMermaidRenderer();
        expect(outputPath).toBe(
            path.resolve(__dirname, 'generated/mermaidRenderer.html')
        );

        const html = fs.readFileSync(outputPath, 'utf8');
        expect(html).toContain("connect-src 'none'");
        expect(html).toContain("default-src 'none'");
        expect(html).toContain("script-src 'nonce-happy-mermaid'");
        expect(html).not.toMatch(/<script[^>]+src\s*=/i);
        expect(html).not.toContain('cdn.jsdelivr.net');
        expect(html).toContain('window.__happyMermaidCommand');
    });
});
