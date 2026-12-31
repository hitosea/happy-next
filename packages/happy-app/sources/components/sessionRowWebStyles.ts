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
        // Isolate the sidebar scroll viewport so Safari/WebKit's RenderLayerCompositor does not
        // walk overlap bounds into the chat pane on scroll frames. Do NOT use `content-visibility: auto`
        // on individual rows: WebKit fails to re-evaluate intersection visibility when a row reorders
        // into view without a scroll event (leaving blank 64px gaps), and its implied `contain: paint`
        // forces a clipping RenderLayer per row.
        '[data-sessions-scroller="true"] { overscroll-behavior: contain; isolation: isolate; contain: layout style paint; -webkit-overflow-scrolling: touch; }',
        // Collapse react-native-web's default `position: relative; z-index: 0` across ALL `div`s
        // inside the sidebar scroller by default so WebKit does not allocate thousands of nested
        // RenderLayers (which previously drove >50% of scroll CPU in computeCompositingRequirements,
        // hitTestLayer, and recursiveUpdateLayerPositionsAfterScroll). Only elements that genuinely
        // need positioning opt back in via explicit `data-sr-*` / `data-ph-*` attributes below.
        '[data-sessions-scroller="true"] div { position: static !important; z-index: auto !important; }',
        '[data-sessions-scroller="true"] [data-sr-sticky="true"] { position: sticky !important; top: 0; z-index: 10 !important; }',
        '[data-sessions-scroller="true"] [data-sr-rel="true"] { position: relative !important; }',
        '[data-sessions-scroller="true"] [data-sr-abs="true"] { position: absolute !important; }',
        '[data-sessions-scroller="true"] [data-sr-flash="true"] { position: absolute !important; }',
        '[data-sessions-scroller="true"] [data-sr-marker-bar="true"] { position: absolute !important; }',
        '[data-sessions-scroller="true"] [data-sr="row"]:has([data-sr-flash="true"]), [data-sessions-scroller="true"] [data-sr="item"]:has([data-sr-flash="true"]), [data-sessions-scroller="true"] [data-ph="true"]:has([data-sr-flash="true"]), [data-sessions-scroller="true"] [data-sr="item"]:has([data-sr-marker-bar="true"]) { position: relative !important; }',
        '[data-sessions-scroller="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-slot="true"] { position: relative !important; }',
        '[data-sessions-scroller="true"] [data-ph-actions-layer="true"], [data-sessions-scroller="true"] [data-ph-actions-fade="true"] { position: absolute !important; }',
        // Preserve `position: relative` on `expo-image`'s outer `[data-expoimage="true"]` host
        // (and any canvas host), while keeping `AnimationManager`'s 0x0 inner wrapper `div` static
        // so the child `<img style="position: absolute; width: 100%; height: 100%">` sizes against
        // `[data-expoimage="true"]` rather than collapsing to 0x0.
        '[data-sessions-scroller="true"] [data-expoimage="true"], [data-sessions-scroller="true"] div:has(> canvas) { position: relative !important; }',
        // Temporarily demote pulsing StatusDot and TextShimmer GPU layers inside the sidebar
        // during active scroll bursts so WebKit does not run `computeAnimationExtent` or full-tree
        // `computeCompositingRequirements` on every scroll frame.
        '[data-sessions-scrolling="true"] [data-status-dot="true"] { transition: none !important; }',
        '[data-sessions-scrolling="true"] [data-status-dot-pulse="true"] { animation: none !important; will-change: auto !important; transform: none !important; -webkit-transform: none !important; transition: none !important; }',
        '[data-sessions-scrolling="true"] .happy-text-shimmer-window, [data-sessions-scrolling="true"] .happy-text-shimmer-highlight { animation: none !important; will-change: auto !important; transform: none !important; -webkit-transform: none !important; }',
        '[data-sr="row"], [data-sr="item"] { cursor: pointer; user-select: none; -webkit-user-select: none; }',
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sr="row"]:not([data-sr-selected="true"]):not([data-sr-marker]):hover, [data-sr="row"]:not([data-sr-selected="true"]):not([data-sr-marker]):active { background-color: ${params.rowHover} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sr="item"]:not([data-sr-selected="true"]):hover, [data-sr="item"]:not([data-sr-selected="true"]):active { background-color: ${params.surfaceSelected} !important; }`,
        ...markerHoverRules,
        '[data-sfp] { cursor: pointer; user-select: none; -webkit-user-select: none; }',
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="default"]:hover { background-color: ${foldHoverDefault} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="blue"]:hover { background-color: ${foldHoverBlue} !important; }`,
        `[data-sessions-scroller="true"]:not([data-sessions-scrolling="true"]) [data-sfp="amber"]:hover { background-color: ${foldHoverAmber} !important; }`,
        '[data-sfp]:active { opacity: 0.78; }',
        // Suppress ProjectSectionHeader and SessionSectionHeader hover layers while scrolling
        // so Safari does not promote/demote compositing layers as headers pass under a stationary cursor.
        '[data-sessions-scrolling="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-slot="true"] { position: static !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-content="true"] { visibility: visible !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"][data-ph-actions="true"]:hover [data-ph-actions-layer="true"] { display: none !important; }',
        '[data-sessions-scrolling="true"] [data-ph="true"]:not([data-ph-collapsed="true"]):hover [data-ph-chevron-wrap="true"] { display: none !important; }',
        '[data-sessions-scrolling="true"] [data-sh="true"]:not([data-sh-collapsed="true"]):hover [data-sh-chevron="true"] { visibility: hidden !important; transform: none !important; }',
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
