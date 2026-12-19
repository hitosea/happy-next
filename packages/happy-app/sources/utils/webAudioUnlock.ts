// Safari/WebKit grants play() permission per element and only within a user gesture, so an element
// created after an async fetch would stay silent. Callers keep one persistent element and prime it
// with ~1ms of silence inside a tap; Safari only unlocks an element after a play() that actually
// starts (src-less play() just rejects).
const SILENT_WAV =
    'data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA';

/**
 * Creates a fresh HTMLAudioElement primed with silence; call synchronously inside a tap. Each
 * consumer keeps its own element so separate players never overwrite each other's source.
 */
export function createPrimedAudioElement(): HTMLAudioElement | null {
    if (typeof Audio === 'undefined') return null;
    const audio = new Audio(SILENT_WAV);
    const result = audio.play();
    if (result && typeof result.catch === 'function') result.catch(() => { /* Priming is best-effort. */ });
    return audio;
}
