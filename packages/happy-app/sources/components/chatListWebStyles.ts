import { Platform } from 'react-native';

const STYLE_ELEMENT_ID = 'happy-chat-list-web-style';
export const CHAT_SCROLLBAR_HIDE_CLASS = 'chatlist-hide-native-scrollbar';

let styleInjected = false;

/**
 * Injects one shared Web `<style>` sheet for the message list (`ChatList.web.tsx`):
 * 1. Hides the real scroller's native scrollbar (replaced by the honest-height proxy scrollbar).
 * 2. Isolates the chat scroll viewport (`isolation: isolate; contain: layout style paint;`) so
 *    Safari/WebKit's `RenderLayerCompositor` does not walk overlap bounds into the sidebar on
 *    every scroll frame.
 * 3. Collapses react-native-web's default `position: relative; z-index: 0` across all `div`s
 *    inside each chat message row (`[data-chat-row="true"]`) so WebKit does not allocate
 *    hundreds of nested `RenderLayer`s and stacking contexts per screenful of messages.
 *    Elements that genuinely require positioning opt back in via `[data-chat-rel="true"]`,
 *    `[data-chat-abs="true"]`, or `[data-expoimage="true"]` / `div:has(> canvas)`.
 * 4. Replaces JS `onMouseEnter`/`onMouseLeave` hover `setState` and idle `opacity: 0` layers on
 *    `MessageActionBar`, Markdown code block copy buttons, and Markdown table action buttons with
 *    pure CSS `:hover` + `visibility: hidden` (zero `RenderLayer` at rest, zero React re-renders
 *    as rows pass under a stationary cursor, and suppressed while `[data-chat-scrolling="true"]`).
 */
export function ensureChatListWebStyles() {
    if (styleInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    styleInjected = true;

    let style = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = STYLE_ELEMENT_ID;
        document.head.appendChild(style);
    }

    style.textContent = [
        `.${CHAT_SCROLLBAR_HIDE_CLASS}::-webkit-scrollbar { display: none; }`,
        // Isolate the chat scroll viewport from the sidebar and floating chrome.
        '[data-chat-scroller="true"] { overscroll-behavior: contain; isolation: isolate; contain: layout style paint; -webkit-overflow-scrolling: touch; }',
        // Collapse react-native-web's default `position: relative; z-index: 0` across divs,
        // inline text spans, links, and Pressable buttons inside chat rows (`css-textHasAncestor`
        // sets `position: relative` on every nested `<span>`/`<a>`, creating hundreds of
        // RenderLayers per screenful of markdown messages).
        '[data-chat-row="true"] :is(div, span, a, button) { position: static !important; z-index: auto !important; }',
        '[data-chat-row="true"] [data-chat-rel="true"], [data-chat-row="true"] .happy-text-shimmer-inner { position: relative !important; }',
        '[data-chat-row="true"] [data-chat-abs="true"], [data-chat-row="true"] .happy-text-shimmer-window { position: absolute !important; }',
        // Preserve `position: relative` on `expo-image`'s outer `[data-expoimage="true"]` host
        // (and any canvas host), keeping `AnimationManager`'s 0x0 inner wrapper `div` static so
        // the child `<img style="position: absolute; width: 100%; height: 100%">` sizes against
        // `[data-expoimage="true"]` rather than collapsing to 0x0.
        '[data-chat-row="true"] [data-expoimage="true"], [data-chat-row="true"] div:has(> canvas) { position: relative !important; }',
        // MessageActionBar pure-CSS hover on desktop web (`visibility: hidden` keeps layout space
        // without creating an `opacity: 0` RenderLayer on every message row).
        '[data-msg-action-bar="hidden"] { visibility: hidden !important; pointer-events: none !important; }',
        '[data-msg-hover-host="true"]:hover [data-msg-action-bar="hidden"] { visibility: visible !important; pointer-events: auto !important; }',
        '[data-chat-scrolling="true"] [data-msg-hover-host="true"]:hover [data-msg-action-bar="hidden"] { visibility: hidden !important; pointer-events: none !important; }',
        // Markdown code block copy button pure-CSS hover (no idle `opacity: 0` RenderLayer or
        // scroll-through React re-renders).
        '[data-md-code-copy="true"] { visibility: hidden !important; pointer-events: none !important; }',
        '[data-md-code-block="true"]:hover [data-md-code-copy="true"] { visibility: visible !important; pointer-events: auto !important; opacity: 0.6 !important; }',
        '[data-md-code-block="true"]:hover [data-md-code-copy="true"]:hover { opacity: 1 !important; }',
        '[data-chat-scrolling="true"] [data-md-code-block="true"]:hover [data-md-code-copy="true"] { visibility: hidden !important; pointer-events: none !important; }',
        // Markdown table action buttons pure-CSS hover.
        '[data-md-table-actions="true"] { visibility: hidden !important; pointer-events: none !important; z-index: 2 !important; }',
        '[data-md-table-block="true"]:hover [data-md-table-actions="true"] { visibility: visible !important; pointer-events: auto !important; }',
        '[data-md-table-block="true"]:hover [data-md-table-btn="true"] { opacity: 0.9 !important; }',
        '[data-md-table-block="true"]:hover [data-md-table-btn="true"]:hover { opacity: 1 !important; }',
        '[data-chat-scrolling="true"] [data-md-table-block="true"]:hover [data-md-table-actions="true"] { visibility: hidden !important; pointer-events: none !important; }',
        '[data-chat-scrolling="true"] [data-md-table-btn="true"], [data-chat-scrolling="true"] [data-md-code-copy="true"] { transition: none !important; }',
        // Pause infinite transform/opacity GPU animations (TextShimmer & StatusDot) inside the
        // chat pane during active scroll so WebKit skips `computeAnimationExtent` overlap walks.
        '[data-chat-scrolling="true"] [data-status-dot="true"] { transition: none !important; }',
        '[data-chat-scrolling="true"] [data-status-dot-pulse="true"] { animation: none !important; will-change: auto !important; transform: none !important; -webkit-transform: none !important; transition: none !important; }',
        '[data-chat-scrolling="true"] .happy-text-shimmer-window, [data-chat-scrolling="true"] .happy-text-shimmer-highlight { animation: none !important; will-change: auto !important; transform: none !important; -webkit-transform: none !important; }',
        // GPU overlay scrollbar on the right edge of ChatList (replaces the second native
        // overflow-y proxy scroller whose per-frame `scrollTop` writes forced WebKit to run a
        // second full-document `RenderLayerCompositor::computeCompositingRequirements` pass).
        '[data-chat-scrollbar="true"] { position: absolute; top: 0; right: 0; bottom: 0; width: 12px; z-index: 1; user-select: none; -webkit-user-select: none; touch-action: none; contain: strict; }',
        '[data-chat-scrollbar-thumb="true"] { position: absolute; top: 0; right: 2px; width: 6px; border-radius: 999px; will-change: transform; opacity: 0; transition: opacity 0.22s ease, width 0.12s ease, background-color 0.12s ease; cursor: default; }',
        '[data-chat-scrollbar="true"][data-visible="true"] [data-chat-scrollbar-thumb="true"], [data-chat-scrollbar="true"]:hover [data-chat-scrollbar-thumb="true"], [data-chat-scrollbar="true"][data-dragging="true"] [data-chat-scrollbar-thumb="true"] { opacity: 1; }',
        '[data-chat-scrollbar="true"]:hover [data-chat-scrollbar-thumb="true"], [data-chat-scrollbar="true"][data-dragging="true"] [data-chat-scrollbar-thumb="true"] { width: 8px; }',
    ].join('\n');
}
