import * as React from 'react';
import { Text, TextStyle } from 'react-native';
import { BASE_ALPHA, PAUSE_MS, SWEEP_MS, dimmed } from './textShimmerShared';

/**
 * The band's width and overrun match the native implementation (TextShimmer.tsx): a 20% wide
 * feathered band whose centre starts 15% past the left edge and finishes 15% past the right edge,
 * then holds outside the text for `PAUSE_MS` before the next pass.
 *
 * The mask's band sits at 40%–60% (centre at 50%), so translating the masked window from -65% to
 * +65% walks the band centre from -15% to +115%. Because the lit stripe stays inside [40%, 60%] of
 * the window's own box, the window's bounds never clip it at any point during the sweep.
 */
const TRAVEL_PCT = 65;
const TOTAL_MS = SWEEP_MS + PAUSE_MS;
const SWEEP_END_PCT = ((SWEEP_MS / TOTAL_MS) * 100).toFixed(4);

const STYLE_ID = 'happy-text-shimmer-style';
const INNER_CLASS = 'happy-text-shimmer-inner';
const BASE_CLASS = 'happy-text-shimmer-base';
const WINDOW_CLASS = 'happy-text-shimmer-window';
const HIGHLIGHT_CLASS = 'happy-text-shimmer-highlight';
const WINDOW_KEYFRAMES = 'happy-text-shimmer-window-kf';
const INNER_KEYFRAMES = 'happy-text-shimmer-inner-kf';

const SHIMMER_CSS = `
@keyframes ${WINDOW_KEYFRAMES} {
    0% { transform: translate3d(-${TRAVEL_PCT}%, 0, 0); }
    ${SWEEP_END_PCT}% { transform: translate3d(${TRAVEL_PCT}%, 0, 0); }
    100% { transform: translate3d(${TRAVEL_PCT}%, 0, 0); }
}
@keyframes ${INNER_KEYFRAMES} {
    0% { transform: translate3d(${TRAVEL_PCT}%, 0, 0); }
    ${SWEEP_END_PCT}% { transform: translate3d(-${TRAVEL_PCT}%, 0, 0); }
    100% { transform: translate3d(-${TRAVEL_PCT}%, 0, 0); }
}
.${INNER_CLASS} {
    display: block;
    position: relative;
    overflow: hidden;
    max-width: 100%;
    -webkit-font-smoothing: antialiased;
}
.${BASE_CLASS} {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.${WINDOW_CLASS} {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    overflow: hidden;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-mask-image: linear-gradient(90deg, transparent 40%, #000 50%, transparent 60%);
    mask-image: linear-gradient(90deg, transparent 40%, #000 50%, transparent 60%);
    -webkit-mask-size: 100% 100%;
    mask-size: 100% 100%;
    -webkit-mask-repeat: no-repeat;
    mask-repeat: no-repeat;
    transform-origin: 0 0;
    will-change: transform;
    animation: ${WINDOW_KEYFRAMES} ${TOTAL_MS}ms linear infinite;
}
.${HIGHLIGHT_CLASS} {
    display: block;
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transform-origin: 0 0;
    will-change: transform;
    animation: ${INNER_KEYFRAMES} ${TOTAL_MS}ms linear infinite;
}
@media (prefers-reduced-motion: reduce) {
    .${WINDOW_CLASS} {
        display: none;
    }
}
`;

let shimmerStyleInjected = false;
function ensureShimmerStyle() {
    if (shimmerStyleInjected || typeof document === 'undefined') return;
    shimmerStyleInjected = true;
    const existing = document.getElementById(STYLE_ID);
    if (existing) {
        existing.textContent = SHIMMER_CSS;
        return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = SHIMMER_CSS;
    document.head.appendChild(style);
}

/**
 * A line of text with a band of light travelling across it, for something that is still working.
 *
 * The resting text sits in normal flow at its held-back colour. Over it, a copy of the same text
 * at `highlightColor` sits inside a statically masked window (`40%–60%`) that translates from
 * `-65%` to `+65%`, while the inner copy counter-translates by the exact opposite amount so its
 * glyphs remain locked over the resting text.
 *
 * Why this instead of `background-clip: text` + animating `background-position`: `background-position`
 * is a main-thread paint property, not a compositor property, and WebKit/WKWebView (Safari and the
 * macOS Tauri app) frequently stops repainting `background-clip: text` mid-sweep. Driving both
 * layers with CSS `@keyframes` on `transform: translate3d(...)` keeps the whole sweep on the GPU
 * compositor (CoreAnimation) with identical start time and linear progression, zero main-thread
 * repaints, and automatic adaptation when the text width changes.
 */
export const TextShimmer = React.memo((props: {
    children: React.ReactNode;
    style?: TextStyle | TextStyle[];
    /** The text's own colour, which the light passes through. */
    baseColor: string;
    /** What it comes up to as it passes. */
    highlightColor: string;
    /** Accepted for the native implementation's sake; react-native-web drops it and cuts at the end. */
    ellipsizeMode?: 'head' | 'middle' | 'tail' | 'clip';
}) => {
    ensureShimmerStyle();

    const base = dimmed(props.baseColor, BASE_ALPHA);

    return (
        <Text style={props.style} numberOfLines={1}>
            <span className={INNER_CLASS}>
                <span className={BASE_CLASS} style={{ color: base }}>
                    {props.children}
                </span>
                <span className={WINDOW_CLASS} aria-hidden="true">
                    <span className={HIGHLIGHT_CLASS} style={{ color: props.highlightColor }}>
                        {props.children}
                    </span>
                </span>
            </span>
        </Text>
    );
});
