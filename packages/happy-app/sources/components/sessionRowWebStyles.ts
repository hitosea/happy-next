import * as React from 'react';
import { Platform } from 'react-native';
import { SESSION_MARKER_COLORS } from '@/sync/sessionAppearance';
import { sessionMarkerTint } from './SessionColorMarker';

const STYLE_ELEMENT_ID = 'happy-session-list-web-style';

let lastSignature = '';

/**
 * Injects / updates one shared Web `<style>` sheet for the session list:
 * 1. Isolates the sidebar scroll viewport (`isolation: isolate; contain: layout style paint;`)
 *    so Safari's `RenderLayerCompositor` does not walk overlap bounds across the chat pane on
 *    every scroll frame.
 * 2. Replaces React `Pressable` `hovered` state on session rows and subsession fold pills with
 *    pure CSS `:hover` rules — zero React re-renders and zero Unistyles style recalculations as
 *    rows stream under a stationary pointer during Safari scroll.
 * 3. Suppresses row/header `:hover` highlights and CSS transform/opacity transitions while
 *    `[data-sessions-scrolling="true"]` is toggled imperatively on the scroller during active
 *    wheel/trackpad scrolling, then lets `:hover` re-engage automatically once scrolling settles.
 */
export function ensureSessionListWebStyles(params: {
    dark: boolean;
    rowHover: string;
    surfaceSelected: string;
}) {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const signature = `${params.dark ? '1' : '0'}|${params.rowHover}|${params.surfaceSelected}`;
    if (signature === lastSignature) return;
    lastSignature = signature;

    let style = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = STYLE_ELEMENT_ID;
        document.head.appendChild(style);
    }

    const foldHoverDefault = params.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.095)';
    const foldHoverBlue = params.dark ? 'rgba(10, 132, 255, 0.24)' : 'rgba(0, 122, 255, 0.16)';
    const foldHoverAmber = params.dark ? 'rgba(255, 159, 10, 0.25)' : 'rgba(255, 149, 0, 0.19)';

    const markerHoverRules = SESSION_MARKER_COLORS.map((color) => {
        const hoverBg = sessionMarkerTint(color, 'hover', params.dark);
        return [
            `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sr="row"][data-sr-marker="${color}"]:not([data-sr-selected="true"]):hover,`,
            `[data-sr="row"][data-sr-marker="${color}"]:not([data-sr-selected="true"]):active { background-color: ${hoverBg} !important; }`,
        ].join(' ');
    });

    style.textContent = [
        '[data-sessions-scroller="true"] { overscroll-behavior: contain; }',
        // Let Safari skip layout/paint/RenderLayerCompositor work for all off-screen session rows
        // with exact intrinsic row heights (zero scrollbar jump).
        '[data-sessions-scroller="true"] [data-sr-cv="row"] { content-visibility: auto; contain-intrinsic-size: 1px 64px; }',
        '[data-sessions-scroller="true"] [data-sr-cv="compact"] { content-visibility: auto; contain-intrinsic-size: 1px 44px; }',
        '[data-sessions-scroller="true"] [data-sr-cv="sub"] { content-visibility: auto; contain-intrinsic-size: 1px 34px; }',
        // Collapse react-native-web's default `position: relative; z-index: 0` on non-positioned
        // session list wrappers & row internals so WebKit does not allocate thousands of RenderLayers
        // and walk them in `RenderLayerCompositor::computeCompositingRequirements` on every scroll frame.
        '[data-sessions-scroller="true"] [data-sr-static="true"], [data-sessions-scroller="true"] [data-sr-content="true"], [data-sessions-scroller="true"] [data-sr-content="true"] div { position: static !important; z-index: auto !important; }',
        '[data-sessions-scroller="true"] [data-sr-outer="true"] { z-index: auto !important; }',
        '[data-sessions-scroller="true"] [data-sr="row"], [data-sessions-scroller="true"] [data-sr="item"] { position: static !important; z-index: auto !important; }',
        '[data-sessions-scroller="true"] [data-sr="row"]:has([data-sr-flash="true"]), [data-sessions-scroller="true"] [data-sr="item"]:has([data-sr-flash="true"]) { position: relative !important; }',
        // Temporarily demote pulsing StatusDot GPU layers inside the sidebar only during active
        // scroll bursts so WebKit's `RenderLayerScrollableArea::updateCompositingLayersAfterScroll`
        // does not trigger full-document `computeCompositingRequirements` on every scroll frame.
        // Smooth CoreAnimation breathing resumes automatically 140ms after scrolling settles.
        '[data-sessions-scrolling="true"] [data-status-dot-pulse="true"] { animation: none !important; will-change: auto !important; transform: none !important; -webkit-transform: none !important; }',
        '[data-sr="row"], [data-sr="item"] { cursor: pointer; user-select: none; -webkit-user-select: none; }',
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sr="row"]:not([data-sr-selected="true"]):not([data-sr-marker]):hover, [data-sr="row"]:not([data-sr-selected="true"]):not([data-sr-marker]):active { background-color: ${params.rowHover} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sr="item"]:not([data-sr-selected="true"]):hover, [data-sr="item"]:not([data-sr-selected="true"]):active { background-color: ${params.surfaceSelected} !important; }`,
        ...markerHoverRules,
        '[data-sfp] { cursor: pointer; user-select: none; -webkit-user-select: none; }',
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="default"]:hover { background-color: ${foldHoverDefault} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="blue"]:hover { background-color: ${foldHoverBlue} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="amber"]:hover { background-color: ${foldHoverAmber} !important; }`,
        '[data-sfp]:active { opacity: 0.78; }',
        // Suppress ProjectSectionHeader and SessionSectionHeader hover GPU transitions while scrolling
        // so Safari does not promote/demote compositing layers as headers pass under a stationary cursor.
        '[data-sessions-scrolling="true"] [data-ph="true"]:not([data-ph-collapsed="true"]):hover [data-ph-slot="true"] { transform: translateX(20px) !important; transition: none !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-content="true"] { opacity: 1 !important; transition: none !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-actions-layer="true"] { opacity: 0 !important; pointer-events: none !important; transition: none !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"]:not([data-ph-collapsed="true"]):hover [data-ph-chevron-wrap="true"] { opacity: 0 !important; transform: translateX(8px) !important; pointer-events: none !important; transition: none !important; }',
        '[data-sessions-scrolling="true"] [data-sh="true"]:not([data-sh-collapsed="true"]):hover [data-sh-chevron="true"] { opacity: 0 !important; transition: none !important; }',
    ].join('\n');
}

/**
 * Stable ref callback that keeps a web text element's native `title` attribute synced without
 * creating a fresh inline ref function on every render (which churns Unistyles shadow registry).
 */
export function useWebTitleRef(title: string) {
    const elRef = React.useRef<HTMLElement | null>(null);
    const titleRef = React.useRef(title);
    titleRef.current = title;

    const setRef = React.useCallback((node: unknown) => {
        const el = (node as HTMLElement | null) ?? null;
        elRef.current = el;
        if (Platform.OS === 'web' && el) {
            el.title = titleRef.current;
        }
    }, []);

    React.useEffect(() => {
        if (Platform.OS === 'web' && elRef.current) {
            elRef.current.title = title;
        }
    }, [title]);

    return setRef;
}

export function makeWebRowActivationProps(onActivate: () => void) {
    return {
        role: 'button' as const,
        tabIndex: 0,
        onClick: onActivate,
        onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault?.();
                onActivate();
            }
        },
    };
}
