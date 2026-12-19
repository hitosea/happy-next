export type MediaFileKind = 'audio' | 'video';

export type MediaFileInfo = {
    kind: MediaFileKind;
    mimeType: string;
};

/**
 * Audio and video files an agent can hand over: the app plays them in place instead of only
 * offering a download. MIME type, when known, decides how an ambiguous extension (WebM, Ogg)
 * is played; otherwise the extension does.
 */
const mediaTypes: Record<string, MediaFileInfo> = {
    mp3: { kind: 'audio', mimeType: 'audio/mpeg' },
    wav: { kind: 'audio', mimeType: 'audio/wav' },
    m4a: { kind: 'audio', mimeType: 'audio/mp4' },
    aac: { kind: 'audio', mimeType: 'audio/aac' },
    ogg: { kind: 'audio', mimeType: 'audio/ogg' },
    oga: { kind: 'audio', mimeType: 'audio/ogg' },
    opus: { kind: 'audio', mimeType: 'audio/opus' },
    flac: { kind: 'audio', mimeType: 'audio/flac' },
    amr: { kind: 'audio', mimeType: 'audio/amr' },
    wma: { kind: 'audio', mimeType: 'audio/x-ms-wma' },
    aif: { kind: 'audio', mimeType: 'audio/aiff' },
    aiff: { kind: 'audio', mimeType: 'audio/aiff' },
    caf: { kind: 'audio', mimeType: 'audio/x-caf' },
    mp4: { kind: 'video', mimeType: 'video/mp4' },
    m4v: { kind: 'video', mimeType: 'video/x-m4v' },
    mov: { kind: 'video', mimeType: 'video/quicktime' },
    webm: { kind: 'video', mimeType: 'video/webm' },
    mkv: { kind: 'video', mimeType: 'video/x-matroska' },
    avi: { kind: 'video', mimeType: 'video/x-msvideo' },
    wmv: { kind: 'video', mimeType: 'video/x-ms-wmv' },
    flv: { kind: 'video', mimeType: 'video/x-flv' },
    mpg: { kind: 'video', mimeType: 'video/mpeg' },
    mpeg: { kind: 'video', mimeType: 'video/mpeg' },
    ogv: { kind: 'video', mimeType: 'video/ogg' },
    '3gp': { kind: 'video', mimeType: 'video/3gpp' },
};

/** How a path or shared file plays, or null when it is not an audio or video file. */
export function getMediaFileInfo(pathOrName: string, mimeType?: string): MediaFileInfo | null {
    const normalizedMime = mimeType?.split(';')[0].trim().toLowerCase() ?? '';
    if (normalizedMime.startsWith('audio/')) return { kind: 'audio', mimeType: normalizedMime };
    if (normalizedMime.startsWith('video/')) return { kind: 'video', mimeType: normalizedMime };
    const name = pathOrName.split(/[\\/]/).pop() || '';
    const dot = name.lastIndexOf('.');
    const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    return Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension] : null;
}
