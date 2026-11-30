import { Platform } from 'react-native';
import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';

let cachedHtml: string | null = null;
let cachedHtmlPromise: Promise<string> | null = null;

/**
 * Returns the already-loaded offline Mermaid HTML synchronously if available,
 * avoiding an async microtask and extra render pass on subsequent diagrams or fullscreen opens.
 */
export function getCachedMermaidRendererHtmlSync(): string | null {
    return cachedHtml;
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
