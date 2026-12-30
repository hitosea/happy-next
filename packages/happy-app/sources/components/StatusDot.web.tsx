import * as React from 'react';
import { View, ViewStyle } from 'react-native';
import type { StatusDotProps } from './StatusDot';

/** The dimmest the pulse goes, and how long each half of the cycle takes — the same as native. */
const PULSE_MIN_OPACITY = 0.3;
const PULSE_HALF_MS = 1000;
/** How long a dot takes to settle back to full when the pulse stops. */
const SETTLE_MS = 200;

const STYLE_ID = 'happy-status-dot-style';
const STATUS_DOT_CSS = `
@keyframes happy-status-dot-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: ${PULSE_MIN_OPACITY}; }
}
[data-status-dot="true"] {
    transition: opacity ${SETTLE_MS}ms ease-out;
}
[data-status-dot-pulse="true"] {
    animation: happy-status-dot-pulse ${PULSE_HALF_MS * 2}ms ease-in-out infinite;
    will-change: opacity;
    transform: translateZ(0);
    -webkit-transform: translateZ(0);
    backface-visibility: hidden;
    -webkit-backface-visibility: hidden;
}
@media (prefers-reduced-motion: reduce) {
    [data-status-dot-pulse="true"] {
        animation: none;
        will-change: auto;
    }
}
`;

let styleInjected = false;
function ensureStatusDotStyles() {
    if (styleInjected || typeof document === 'undefined') return;
    styleInjected = true;
    const existing = document.getElementById(STYLE_ID);
    if (existing) {
        existing.textContent = STATUS_DOT_CSS;
        return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STATUS_DOT_CSS;
    document.head.appendChild(style);
}

/**
 * The web dot pulses with a shared CSS `@keyframes` animation on a persistent GPU layer
 * (`translateZ(0)` + `will-change: opacity`).
 *
 * Why CSS `@keyframes` instead of `Animated` or WAAPI `element.animate(..., { iterations: Infinity })`:
 * - react-native-web's `Animated` has no native driver and runs a JS frame loop per dot.
 * - In Safari/WebKit, long-running infinite WAAPI (`element.animate`) opacity loops without an
 *   explicit GPU layer hit WebKit's CoreAnimation layer pruning / timeline desync bug, causing
 *   the dot to lose smooth interpolation and snap directly between endpoints after a while, and
 *   stopping the animation previously called `getComputedStyle(node).opacity` (forced style recalc).
 * - Pure CSS `@keyframes` keeps every dot smoothly interpolated on CoreAnimation with zero JS
 *   timers, zero forced style reads, and automatic `prefers-reduced-motion` support.
 */
export const StatusDot = React.memo(({ color, isPulsing, size = 6, style }: StatusDotProps) => {
    ensureStatusDotStyles();

    const baseStyle = React.useMemo<ViewStyle>(() => ({
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
    }), [size, color]);

    return (
        <View
            style={[baseStyle, style]}
            {...({ dataSet: isPulsing ? { statusDot: 'true', statusDotPulse: 'true' } : { statusDot: 'true' } } as any)}
        />
    );
});
