import { Platform } from 'react-native';
import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';

let cachedHtml: string | null = null;
let cachedHtmlPromise: Promise<string> | null = null;
let cachedScript: string | null = null;

const MERMAID_SCRIPT_OPEN_TAG = '<script nonce="happy-mermaid">';
const MERMAID_SCRIPT_CLOSE_TAG = '</script>';

/**
 * Extracts the embedded offline `mermaid.min.js` bundle from the generated renderer HTML.
 * Reuses the single bundled asset without shipping a duplicate copy.
 */
export function extractMermaidScriptFromRendererHtml(html: string): string | null {
    const startIndex = html.indexOf(MERMAID_SCRIPT_OPEN_TAG);
    if (startIndex === -1) {
        return null;
    }
    const contentStart = startIndex + MERMAID_SCRIPT_OPEN_TAG.length;
    const endIndex = html.indexOf(MERMAID_SCRIPT_CLOSE_TAG, contentStart);
    if (endIndex === -1) {
        return null;
    }
    const script = html.slice(contentStart, endIndex);
    return script.length > 0 ? script : null;
}

/**
 * Returns the already-loaded offline Mermaid HTML synchronously if available,
 * avoiding an async microtask and extra render pass on subsequent diagrams or fullscreen opens.
 */
export function getCachedMermaidRendererHtmlSync(): string | null {
    return cachedHtml;
}

/**
 * Returns the cached offline `mermaid.min.js` source synchronously if already loaded.
 */
export function getCachedMermaidScriptSync(): string | null {
    if (cachedScript !== null) {
        return cachedScript;
    }
    if (cachedHtml !== null) {
        cachedScript = extractMermaidScriptFromRendererHtml(cachedHtml);
    }
    return cachedScript;
}

/**
 * Loads the embedded offline `mermaid.min.js` source once per app session.
 */
export async function loadMermaidScript(): Promise<string> {
    const syncScript = getCachedMermaidScriptSync();
    if (syncScript !== null) {
        return syncScript;
    }
    const html = await loadMermaidRendererHtml();
    const script = extractMermaidScriptFromRendererHtml(html);
    if (!script) {
        throw new Error('Mermaid script unavailable in offline renderer asset');
    }
    cachedScript = script;
    return script;
}

/**
 * Loads the build-time generated offline Mermaid HTML bundle once per app session.
 * All JS (including mermaid.min.js) is embedded locally with connect-src 'none'.
 */
export function loadMermaidRendererHtml(): Promise<string> {
    if (cachedHtml !== null) {
        return Promise.resolve(cachedHtml);
    }
    if (cachedHtmlPromise) {
        return cachedHtmlPromise;
    }

    const promise = (async () => {
        const asset = await Asset.fromModule(
            require('./generated/mermaidRenderer.html')
        ).downloadAsync();
        const uri = asset.localUri || asset.uri;
        if (!uri) {
            throw new Error('Mermaid offline renderer asset URI unavailable');
        }
        let html: string;
        if (Platform.OS === 'web') {
            const response = await fetch(uri);
            if (!response.ok) {
                throw new Error(`Mermaid asset fetch failed (${response.status})`);
            }
            html = await response.text();
        } else {
            html = await new File(uri).text();
        }
        cachedHtml = html;
        return html;
    })();

    cachedHtmlPromise = promise.catch((error) => {
        cachedHtmlPromise = null;
        throw error;
    });

    return cachedHtmlPromise;
}
