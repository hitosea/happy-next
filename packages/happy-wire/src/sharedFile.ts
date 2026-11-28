import { z } from 'zod';

/**
 * Files an agent shows the user: images it embeds in its reply as `![alt](</abs/path.png>)` and
 * files it hands over with the `send_file` tool.
 *
 * The CLI that observes the agent's message grants each file and describes it (size, image
 * dimensions, whether it can make a thumbnail). The app renders from that description and asks for
 * the bytes by the granted path; a path the CLI never granted is refused, so the app cannot read an
 * arbitrary file by naming it. Both the session process and the machine's daemon serve grants, so
 * an image still loads after its session went offline.
 */

/** Without a thumbnail, an image up to this size is shown as is; a larger one is offered as a file. */
export const SHARED_IMAGE_INLINE_LIMIT = 1024 * 1024;
/** Longest edge of a thumbnail the CLI makes for the chat list. */
export const SHARED_IMAGE_THUMBNAIL_EDGE = 768;
/** How many files one `send_file` call may hand over. */
export const SEND_FILE_MAX_FILES = 8;

export const sharedFileSchema = z.object({
    /** Absolute path on the session's machine; the key the file is granted and fetched by. */
    path: z.string(),
    name: z.string(),
    size: z.number(),
    mimeType: z.string().optional(),
    /** Present when the file is an image the app can show (PNG, JPEG, GIF, WebP). */
    image: z.object({ width: z.number(), height: z.number() }).optional(),
    /** The CLI can make a thumbnail of this image, so the list never loads the original. */
    thumbnail: z.boolean().optional(),
    /** Changes whenever the file does; part of the app's cache key. */
    version: z.string(),
});
export type SharedFile = z.infer<typeof sharedFileSchema>;

/** A Markdown image the reply embeds, keyed by the destination as written. */
export const sharedImageSchema = sharedFileSchema.extend({ src: z.string() });
export type SharedImage = z.infer<typeof sharedImageSchema>;

export const sharedFileVariantSchema = z.enum(['thumbnail', 'original']);
export type SharedFileVariant = z.infer<typeof sharedFileVariantSchema>;

/**
 * Open a granted file. `callId` names the image a tool call read (Read, view_image) and `path` a
 * file the agent shared. `sessionId` lets the daemon, which serves every session, find the grant.
 */
export const openSharedFileRequestSchema = z.object({
    sessionId: z.string().min(1).max(256),
    callId: z.string().min(1).max(512).optional(),
    path: z.string().min(1).max(4096).optional(),
    variant: sharedFileVariantSchema,
}).strict().refine((request) => (request.callId === undefined) !== (request.path === undefined), {
    message: 'Pass exactly one of callId and path',
});
export type OpenSharedFileRequest = z.infer<typeof openSharedFileRequestSchema>;

/**
 * Whether the app shows a shared file as a picture: an image the CLI can thumbnail, or one small
 * enough to load whole. A large image without a thumbnail is offered as a file instead.
 */
export function showsAsImage(file: SharedFile): boolean {
    return !!file.image && (!!file.thumbnail || file.size <= SHARED_IMAGE_INLINE_LIMIT);
}

/** Matches `send_file` in every spelling agents produce (bare, `mcp__happy__…`, `mcp:happy:…`). */
export function isSendFileToolName(toolName: unknown): boolean {
    if (typeof toolName !== 'string') return false;
    return toolName.replace(/__/g, ':').replace(/^mcp:/, '').replace(/^happy:/, '') === 'send_file';
}

/** Paths a `send_file` call names, as the agent wrote them. */
export function getSendFilePaths(input: unknown): string[] {
    if (!input || typeof input !== 'object') return [];
    const files = (input as { files?: unknown }).files;
    if (!Array.isArray(files)) return [];
    const paths: string[] = [];
    for (const file of files.slice(0, SEND_FILE_MAX_FILES)) {
        const path = typeof file === 'string' ? file : (file as { path?: unknown } | null)?.path;
        if (typeof path === 'string' && path.trim()) paths.push(path.trim());
    }
    return paths;
}

/** Descriptions the CLI attached to a `send_file` call's input. */
export function getSendFileSharedFiles(input: unknown): SharedFile[] {
    if (!input || typeof input !== 'object') return [];
    const parsed = z.array(sharedFileSchema).safeParse((input as { _files?: unknown })._files);
    return parsed.success ? parsed.data : [];
}

const LOCAL_PATH = /^(?:\/(?!\/)|~\/|[A-Za-z]:[\\/])/;

/**
 * The local path a Markdown image destination names, or null for a URL or relative path.
 * Accepts the angle-bracket form agents are told to use for paths with spaces.
 */
export function localImagePathFromMarkdownUrl(url: string): string | null {
    let value = url.trim();
    // A title (`![a](/p.png "t")`) is not part of the destination
    if (!value.startsWith('<')) value = value.replace(/\s+"[^"]*"$/, '');
    if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
    if (value.startsWith('file://')) {
        try {
            value = decodeURIComponent(value.slice('file://'.length));
        } catch {
            return null;
        }
    }
    if (!LOCAL_PATH.test(value) || value.includes('\n')) return null;
    return value;
}

// `![alt](</path with spaces.png>)` or `![alt](/path.png)`; a nested pair of parentheses is allowed in
// the bare form, as the app's Markdown parser allows it.
const MARKDOWN_IMAGE = /!\[[^\]\n]*\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;

/** Local image paths a Markdown text embeds, in order and without repeats, as written. */
export function extractMarkdownLocalImages(text: string): string[] {
    const found = new Set<string>();
    if (!text.includes('![')) return [];
    for (const match of text.matchAll(MARKDOWN_IMAGE)) {
        const path = localImagePathFromMarkdownUrl(match[1]);
        if (path) found.add(path);
        if (found.size >= 32) break;
    }
    return [...found];
}
