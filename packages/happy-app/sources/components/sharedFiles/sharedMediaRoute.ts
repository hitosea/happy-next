import { sharedFileSchema, type SharedFile } from 'happy-wire';

function encodeBase64(text: string): string {
    let binary = '';
    for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function decodeBase64(value: string): string {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}

/** The shared file carried to the full-screen media route as one URL-safe parameter. */
export function encodeSharedFileParam(file: SharedFile): string {
    return encodeBase64(JSON.stringify(file));
}

export function decodeSharedFileParam(value: string | undefined): SharedFile | null {
    if (!value) return null;
    try {
        const parsed = sharedFileSchema.safeParse(JSON.parse(decodeBase64(value)));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}
