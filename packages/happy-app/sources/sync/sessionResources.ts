import {
    getSendFileSharedFiles,
    getToolImagePath,
    isSendFileToolName,
    showsAsImage,
    type MessageAttachment,
    type SharedFile,
} from 'happy-wire';
import type { ImageContent, NormalizedMessage } from './typesRaw';
import { normalizePreviewHtmlToolName, PREVIEW_HTML_TOOL, readPreviewHtmlCard } from './typesMessage';

/**
 * Everything a session's resources page lists — the images, files and HTML previews that appeared
 * in its conversation, and the images its agent read — gathered from the whole history rather than
 * the part the chat has loaded. The server keeps, per session, a seq range whose resource-carrying
 * records are marked as landmarks; that range is read through its landmarks (cheap), the rest in
 * full, and whatever a client reads in full it marks, so the range only ever grows.
 */

export type SessionResourceKind = 'image' | 'file' | 'preview' | 'read';

type ResourceBase = {
    /** Stable across scans, so a re-scan replaces rather than duplicates. */
    key: string;
    messageId: string;
    localId: string | null;
    seq: number | null;
    createdAt: number;
};

export type SessionResource = ResourceBase & (
    | { kind: 'image'; source: { type: 'shared'; file: SharedFile } | { type: 'uploaded'; image: ImageContent } }
    | { kind: 'file'; source: { type: 'shared'; file: SharedFile } | { type: 'attachment'; attachment: MessageAttachment } }
    | { kind: 'preview'; html: string; title: string | null }
    | { kind: 'read'; callId: string; path: string }
);

type AgentContent = Extract<NormalizedMessage, { role: 'agent' }>['content'][number];

/** The resources one message carries. A tool read that failed has no image to list. */
export function messageResources(message: NormalizedMessage, seq: number | null): SessionResource[] {
    if (message.isSidechain || message.role === 'event') return [];
    const base = { messageId: message.id, localId: message.localId, seq, createdAt: message.createdAt };
    const found: SessionResource[] = [];
    const addShared = (file: SharedFile, origin: string) => {
        const key = `${message.id}:${origin}:${file.path}`;
        found.push(showsAsImage(file)
            ? { ...base, key, kind: 'image', source: { type: 'shared', file } }
            : { ...base, key, kind: 'file', source: { type: 'shared', file } });
    };

    if (message.role === 'user') {
        if (message.content.type === 'mixed') {
            message.content.images.forEach((image, index) => {
                found.push({ ...base, key: `${message.id}:upload:${index}`, kind: 'image', source: { type: 'uploaded', image } });
            });
        }
        (message.meta?.attachments ?? []).forEach((attachment, index) => {
            found.push({ ...base, key: `${message.id}:attachment:${index}`, kind: 'file', source: { type: 'attachment', attachment } });
        });
        return found;
    }

    for (const file of message.meta?.sharedImages ?? []) addShared(file, 'embed');
    for (const content of message.content as AgentContent[]) {
        if (content.type !== 'tool-call') continue;
        if (isSendFileToolName(content.name)) {
            for (const file of getSendFileSharedFiles(content.input)) addShared(file, `send:${content.id}`);
        } else if (normalizePreviewHtmlToolName(content.name) === PREVIEW_HTML_TOOL) {
            const card = readPreviewHtmlCard(content.input);
            if (card) found.push({ ...base, key: `${message.id}:preview:${content.id}`, kind: 'preview', html: card.html, title: card.title });
        } else {
            const path = getToolImagePath(content.name, content.input);
            if (path && content.id) found.push({ ...base, key: `read:${content.id}`, kind: 'read', callId: content.id, path });
        }
    }
    return found;
}

/** Call ids whose tool result was an error, so the read they belong to is dropped. */
export function failedToolCalls(message: NormalizedMessage): string[] {
    if (message.role !== 'agent') return [];
    return (message.content as AgentContent[]).flatMap((content) => (
        content.type === 'tool-result' && content.is_error ? [content.tool_use_id] : []
    ));
}

export type ResourcePageRow = { message: NormalizedMessage; seq: number };

/**
 * Some records of a session in seq order, and whether more lie further that way. `seqs` are all the
 * records the page read, `rows` those of them that could be decrypted.
 */
export type ResourcePage = { rows: ResourcePageRow[]; seqs: number[]; hasMore: boolean };

/** A seq range, both ends included. */
export type SeqRange = { fromSeq: number; toSeq: number };

/** How the scan reads and marks history; the sync layer implements it over the server. */
export type ResourcePageSource = {
    /** The range whose resources the server has marked, or null when none is. */
    readMarkedRange(sessionId: string): Promise<SeqRange | null>;
    /** Records older than `beforeSeq` (the newest when null), newest first; only landmark rows when `marked`. */
    readOlder(sessionId: string, beforeSeq: number | null, marked: boolean): Promise<ResourcePage>;
    /** Records newer than `afterSeq`, oldest first. */
    readNewer(sessionId: string, afterSeq: number): Promise<ResourcePage>;
    /** Tell the server every record of `range` was read and which of them carry resources. */
    writeMarks(sessionId: string, range: SeqRange, seqs: number[]): Promise<void>;
};

export type SessionResourcesState = {
    resources: SessionResource[];
    /** Still reading history; what is listed so far may grow. */
    loading: boolean;
    /** True once at least one scan pass has completed in this app run. */
    loaded: boolean;
    /** Older history is still unread; the next visit carries on from where this one stopped. */
    partial: boolean;
};

// Records one visit reads in full beyond the marked range; a long unmarked history is finished over
// several visits, and from any device, since each page read is marked on the server as it goes
const MAX_UNMARKED_ROWS = 5_000;
const RETRY_DELAY_MS = 3_000;

type Entry = {
    found: Map<string, SessionResource>;
    failed: Set<string>;
    /** The seq range this app run has read, through landmarks or in full; null before any. */
    covered: { lo: number; hi: number } | null;
    loaded: boolean;
    partial: boolean;
    state: SessionResourcesState;
    running: Promise<void> | null;
    listeners: Set<(state: SessionResourcesState) => void>;
};

const MAX_CACHED_RESOURCE_SESSIONS = 15;
const entries = new Map<string, Entry>();

function evictIdleEntries(keepSessionId: string) {
    if (entries.size <= MAX_CACHED_RESOURCE_SESSIONS) return;
    for (const [id, entry] of entries) {
        if (entries.size <= MAX_CACHED_RESOURCE_SESSIONS) break;
        if (id === keepSessionId) continue;
        if (entry.listeners.size === 0 && entry.running === null) {
            entries.delete(id);
        }
    }
}

function entryFor(sessionId: string): Entry {
    let entry = entries.get(sessionId);
    if (entry) {
        // Refresh LRU recency
        entries.delete(sessionId);
        entries.set(sessionId, entry);
    } else {
        entry = {
            found: new Map(),
            failed: new Set(),
            covered: null,
            loaded: false,
            partial: false,
            state: { resources: [], loading: true, loaded: false, partial: false },
            running: null,
            listeners: new Set(),
        };
        entries.set(sessionId, entry);
        evictIdleEntries(sessionId);
    }
    return entry;
}

/** The seqs of the rows worth a landmark: those with a resource or a failed tool result. */
export function resourceSeqs(rows: ResourcePageRow[]): number[] {
    return rows
        .filter(({ message, seq }) => messageResources(message, seq).length > 0 || failedToolCalls(message).length > 0)
        .map(({ seq }) => seq);
}

function collect(entry: Entry, rows: ResourcePageRow[]) {
    for (const { message, seq } of rows) {
        for (const resource of messageResources(message, seq)) entry.found.set(resource.key, resource);
        for (const callId of failedToolCalls(message)) entry.failed.add(callId);
    }
}

function publish(entry: Entry, loading: boolean) {
    if (!loading) entry.loaded = true;
    const resources = [...entry.found.values()]
        .filter((resource) => resource.kind !== 'read' || !entry.failed.has(resource.callId))
        .sort((a, b) => (b.seq ?? Number.MAX_SAFE_INTEGER) - (a.seq ?? Number.MAX_SAFE_INTEGER) || b.createdAt - a.createdAt);
    entry.state = { resources, loading, loaded: entry.loaded, partial: entry.partial };
    for (const listener of entry.listeners) listener(entry.state);
}

/**
 * One pass over a session's history. The range the server has marked is read through its landmark
 * rows alone; whatever lies outside it is read in full — the newer records to the end, the older
 * ones up to a cap — and each page so read is reported back, so the marked range grows and no device
 * reads those records in full again.
 */
async function scan(sessionId: string, source: ResourcePageSource, entry: Entry) {
    // The landmark rows of [fromSeq, toSeq], newest first
    const readMarked = async (fromSeq: number, toSeq: number) => {
        let before = toSeq + 1;
        while (true) {
            const page = await source.readOlder(sessionId, before, true);
            collect(entry, page.rows.filter((row) => row.seq >= fromSeq));
            publish(entry, true);
            const oldest = Math.min(...page.seqs);
            if (!page.hasMore || page.seqs.length === 0 || oldest <= fromSeq) return;
            before = oldest;
        }
    };

    const marked = await source.readMarkedRange(sessionId);
    if (marked) {
        if (!entry.covered) {
            await readMarked(marked.fromSeq, marked.toSeq);
            entry.covered = { lo: marked.fromSeq, hi: marked.toSeq };
        } else {
            // Another device may have grown the range since this run read it
            if (marked.toSeq > entry.covered.hi) {
                await readMarked(entry.covered.hi + 1, marked.toSeq);
                entry.covered.hi = marked.toSeq;
            }
            if (marked.fromSeq < entry.covered.lo) {
                await readMarked(marked.fromSeq, entry.covered.lo - 1);
                entry.covered.lo = marked.fromSeq;
            }
        }
    }

    // A viewer cannot write marks, and a refused write leaves the rest of the pass to this device
    let canWrite = true;
    const report = async (range: SeqRange, rows: ResourcePageRow[]) => {
        if (!canWrite) return;
        try {
            await source.writeMarks(sessionId, range, resourceSeqs(rows));
        } catch {
            canWrite = false;
        }
    };

    // Newer than what is covered: everything, to the end
    if (entry.covered) {
        while (true) {
            const after: number = entry.covered.hi;
            const page = await source.readNewer(sessionId, after);
            if (page.seqs.length === 0) break;
            const top = Math.max(...page.seqs);
            collect(entry, page.rows);
            publish(entry, true);
            await report({ fromSeq: after + 1, toSeq: top }, page.rows);
            entry.covered.hi = top;
            if (!page.hasMore) break;
        }
    }

    // Older than what is covered, or the whole session when nothing is: everything, up to the cap
    let read = 0;
    while (entry.covered?.lo !== 0 && read < MAX_UNMARKED_ROWS) {
        const before: number | null = entry.covered ? entry.covered.lo : null;
        const page = await source.readOlder(sessionId, before, false);
        if (page.seqs.length === 0 && before === null) break;
        const range = {
            fromSeq: page.hasMore ? Math.min(...page.seqs) : 0,
            toSeq: before === null ? Math.max(...page.seqs) : before - 1,
        };
        read += page.seqs.length;
        collect(entry, page.rows);
        publish(entry, true);
        await report(range, page.rows);
        entry.covered = { lo: range.fromSeq, hi: entry.covered?.hi ?? range.toSeq };
    }
    entry.partial = entry.covered !== null && entry.covered.lo !== 0;
}

/** Return the latest in-memory resources state without starting a scan. */
export function peekSessionResources(sessionId: string): SessionResourcesState {
    return entries.get(sessionId)?.state ?? { resources: [], loading: true, loaded: false, partial: false };
}

/**
 * Follow a session's resources: `onChange` gets what is known at once and again as the scan finds
 * more. Subscribing starts a scan, or joins the one running. What this app run already read is kept,
 * so a later visit only reads what is new; a failed scan is tried again while anyone is listening.
 */
export function subscribeSessionResources(
    sessionId: string,
    source: ResourcePageSource,
    onChange: (state: SessionResourcesState) => void,
): () => void {
    const entry = entryFor(sessionId);
    const start = () => {
        if (entry.running || entry.listeners.size === 0) return;
        entry.state = { ...entry.state, loading: true };
        let failed = false;
        entry.running = scan(sessionId, source, entry)
            .catch((error) => {
                failed = true;
                console.warn(`Failed to read resources for ${sessionId}:`, error);
            })
            .finally(() => {
                entry.running = null;
                if (failed && entry.listeners.size > 0) {
                    setTimeout(start, RETRY_DELAY_MS);
                } else {
                    publish(entry, false);
                }
            });
    };
    entry.listeners.add(onChange);
    start();
    // After starting, so a list known from an earlier visit arrives flagged as being read again
    onChange(entry.state);
    return () => {
        entry.listeners.delete(onChange);
    };
}
