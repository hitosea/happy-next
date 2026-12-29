export type FetchLike = (input: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<any>;
}>;

function createAbortError(message: string): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/**
 * Fetches JSON with a true hard timeout and immediate AbortSignal settlement.
 *
 * On React Native Android (OkHttp / whatwg-fetch), calling `controller.abort()`
 * does not always interrupt an already-open `response.json()` body read. Racing
 * the fetch + JSON read against both the timeout timer and the signal's `abort`
 * event guarantees callers (and any locks they hold) unwind immediately instead
 * of hanging forever.
 */
export async function fetchJsonWithHardTimeout<T>(params: {
    url: string;
    headers?: Record<string, string>;
    controller: AbortController;
    timeoutMs: number;
    errorLabel: string;
    fetchImpl?: FetchLike;
}): Promise<T> {
    const { url, headers, controller, timeoutMs, errorLabel } = params;
    const fetchFn: FetchLike = params.fetchImpl ?? fetch;

    if (controller.signal.aborted) {
        throw createAbortError(`${errorLabel}: aborted`);
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;

    const workPromise = (async () => {
        const response = await fetchFn(url, {
            headers,
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`${errorLabel}: ${response.status}`);
        }
        return (await response.json()) as T;
    })();
    // Prevent an unhandled rejection if the underlying fetch settles after the race rejects.
    workPromise.catch(() => {});

    const guardPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
            reject(createAbortError(`${errorLabel}: aborted`));
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
            controller.abort();
            reject(createAbortError(`${errorLabel}: timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });

    try {
        return await Promise.race([workPromise, guardPromise]);
    } finally {
        if (timer !== null) {
            clearTimeout(timer);
        }
        if (onAbort !== null) {
            controller.signal.removeEventListener('abort', onAbort);
        }
    }
}
