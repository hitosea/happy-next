import * as React from 'react';
import type { SharedFileVariant } from 'happy-wire';
import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import { loadSharedImage, sharedFileCacheKey, type SharedFileRef } from '@/sync/sharedFiles';
import { peekCachedSharedFile } from '@/sync/sharedFileCache';

/** Why the machine will not serve an image; no retry would change it. */
export type SharedImageFailure = { code: FilePreviewLoadError['code']; reason?: string };

type State = { key: string | null; uri: string | null; failure: SharedImageFailure | null };

/**
 * The URI of an image an agent shared, for `expo-image`. A copy on the device is used at once;
 * otherwise it is fetched from the session's machine and kept. A failed fetch is retried with a
 * growing delay rather than shown — the machine may just be reconnecting — except when the
 * machine refuses the file (no grant, changed, gone or too large), which is reported as `failure`
 * until `retry()` asks again. `enabled: false` holds the fetch, e.g. until the user opens the original.
 */
export function useSharedImage(sessionId: string, ref: SharedFileRef | null, variant: SharedFileVariant, enabled = true) {
    const key = ref ? sharedFileCacheKey(sessionId, ref, variant) : null;
    const [state, setState] = React.useState<State>(() => ({ key, uri: key ? peekCachedSharedFile(key) : null, failure: null }));
    const [attempt, setAttempt] = React.useState(0);
    const current = state.key === key ? state : { key, uri: key ? peekCachedSharedFile(key) : null, failure: null };
    const refRef = React.useRef(ref);
    refRef.current = ref;

    React.useEffect(() => {
        if (!key || !enabled || current.uri || current.failure) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const load = (delay: number) => {
            loadSharedImage(sessionId, refRef.current!, variant).then((uri) => {
                if (!cancelled) setState({ key, uri, failure: null });
            }).catch((error) => {
                if (cancelled) return;
                if (error instanceof FilePreviewLoadError
                    && (error.code === 'denied' || error.code === 'too_large' || error.reason === 'file_missing')) {
                    setState({ key, uri: null, failure: { code: error.code, reason: error.reason } });
                    return;
                }
                timer = setTimeout(() => load(Math.min(delay * 2, 30_000)), delay);
            });
        };
        load(1000);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [key, enabled, sessionId, variant, current.uri, current.failure, attempt]);

    const retry = React.useCallback(() => {
        setState({ key, uri: null, failure: null });
        setAttempt((value) => value + 1);
    }, [key]);

    return { ...current, retry };
}
