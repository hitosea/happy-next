// Volcano AIGC conversation-state codes (binary message type 'conv').
export const AGENT_BRIEF = { UNKNOWN: 0, LISTENING: 1, THINKING: 2, SPEAKING: 3, INTERRUPTED: 4, FINISHED: 5 } as const;
// RTC control-message interrupt priority (medium: wait for current turn to end).
export const INTERRUPT_MEDIUM = 2;
// @volcengine sendUserBinaryMessage caps each message at 1KB; keep payloads under this.
const RTC_MSG_MAX_BYTES = 980;

/** Parse a TLV binary message: | 4-byte magic | 4-byte big-endian length | value |. */
export function tlvDecode(buffer: ArrayBuffer): { type: string; value: string } {
    const typeBuffer = new Uint8Array(buffer, 0, 4);
    const lengthBuffer = new Uint8Array(buffer, 4, 4);
    const valueBuffer = new Uint8Array(buffer, 8);
    let type = '';
    for (let i = 0; i < typeBuffer.length; i++) type += String.fromCharCode(typeBuffer[i]);
    const length = (lengthBuffer[0] << 24) | (lengthBuffer[1] << 16) | (lengthBuffer[2] << 8) | lengthBuffer[3];
    const value = new TextDecoder().decode(valueBuffer.subarray(0, length));
    return { type, value };
}

/** Wrap a string into a TLV buffer with the given 4-char magic (e.g. 'func', 'ctrl'). */
export function tlvEncode(str: string, type: string): ArrayBuffer {
    const typeBuffer = new Uint8Array(4);
    for (let i = 0; i < type.length; i++) typeBuffer[i] = type.charCodeAt(i);
    const valueBuffer = new TextEncoder().encode(str);
    const len = valueBuffer.length;
    const tlv = new Uint8Array(8 + len);
    tlv.set(typeBuffer, 0);
    tlv[4] = (len >> 24) & 0xff;
    tlv[5] = (len >> 16) & 0xff;
    tlv[6] = (len >> 8) & 0xff;
    tlv[7] = len & 0xff;
    tlv.set(valueBuffer, 8);
    return tlv.buffer;
}

/** JSON-encode obj into a TLV, truncating obj[truncKey] by byte length until it fits. */
export function encodeFitting(obj: Record<string, unknown>, truncKey: string, magic: string): ArrayBuffer {
    const enc = new TextEncoder();
    let json = JSON.stringify(obj);
    if (enc.encode(json).length <= RTC_MSG_MAX_BYTES) return tlvEncode(json, magic);
    let val = String(obj[truncKey] ?? '');
    while (val.length > 0) {
        val = val.slice(0, Math.max(0, Math.floor(val.length * 0.85) - 1));
        json = JSON.stringify({ ...obj, [truncKey]: val ? `${val}…` : '' });
        if (enc.encode(json).length <= RTC_MSG_MAX_BYTES) break;
    }
    // Assumes obj[truncKey] is the dominant field; if other fields alone exceed
    // the limit the result may still be over RTC_MSG_MAX_BYTES (not an issue for
    // current callers: ToolCallID/Command are short).
    return tlvEncode(json, magic);
}

/** Make TTS-safe text from an agent reply: strip markup/code, collapse whitespace. */
export function cleanForSpeech(text: string): string {
    return text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`]*`/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[*#_>~|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Build a 'ctrl' control command buffer (interrupt / ExternalTextToSpeech / ExternalTextToLLM). */
export function buildAgentCommand(command: string, message: string): ArrayBuffer {
    return encodeFitting({ Command: command, InterruptMode: INTERRUPT_MEDIUM, Message: message }, 'Message', 'ctrl');
}

/**
 * Split speech text into chunks so each `ExternalTextToSpeech` ctrl command fits
 * inside Volcano RTC's 1KB binary-message ceiling without mid-sentence truncation.
 * Prefers natural sentence/clause boundaries before falling back to hard splits.
 */
export function splitSpeechForCtrlChunks(command: string, text: string): string[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    const enc = new TextEncoder();
    const fits = (candidate: string) =>
        enc.encode(JSON.stringify({ Command: command, InterruptMode: INTERRUPT_MEDIUM, Message: candidate })).length <= RTC_MSG_MAX_BYTES;
    if (fits(trimmed)) return [trimmed];

    const chunks: string[] = [];
    let rest = trimmed;
    const boundaryRe = /[。！？.!?\n；;，,\s]/g;

    while (rest.length > 0) {
        if (fits(rest)) {
            chunks.push(rest);
            break;
        }
        // Binary search the longest prefix of `rest` that fits inside the byte budget.
        let lo = 1;
        let hi = rest.length;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (fits(rest.slice(0, mid))) lo = mid;
            else hi = mid - 1;
        }
        let splitAt = lo;
        // Prefer the last sentence/clause boundary in the second half of the window.
        const window = rest.slice(0, splitAt);
        let bestBoundary = -1;
        let match: RegExpExecArray | null;
        boundaryRe.lastIndex = 0;
        while ((match = boundaryRe.exec(window)) !== null) {
            const pos = match.index + 1;
            if (pos >= Math.floor(splitAt * 0.45)) {
                bestBoundary = pos;
            }
        }
        if (bestBoundary > 0) {
            splitAt = bestBoundary;
        }
        const piece = rest.slice(0, splitAt).trim();
        if (piece) chunks.push(piece);
        rest = rest.slice(splitAt).trim();
    }
    return chunks;
}

export interface VoiceSubtitleItem {
    userId: string;
    text: string;
    definite: boolean;
    paragraph: boolean;
    sequence?: number;
    roundId?: number;
}

export type AgentEvent =
    | { kind: 'mode'; mode: 'thinking' | 'speaking' | 'idle' }
    | { kind: 'tool'; payload: unknown }
    | { kind: 'subtitle'; items: VoiceSubtitleItem[] };

/** Decode an incoming RTC binary message into a semantic event, or null to ignore. */
export function parseAgentMessage(buffer: ArrayBuffer): AgentEvent | null {
    let decoded: { type: string; value: string };
    try {
        decoded = tlvDecode(buffer);
    } catch {
        return null;
    }
    const { type, value } = decoded;
    if (type === 'tool') {
        try {
            return { kind: 'tool', payload: JSON.parse(value) };
        } catch {
            return null;
        }
    }
    if (type === 'conv') {
        try {
            const code = JSON.parse(value)?.Stage?.Code;
            if (code === AGENT_BRIEF.THINKING) return { kind: 'mode', mode: 'thinking' };
            if (code === AGENT_BRIEF.SPEAKING) return { kind: 'mode', mode: 'speaking' };
            if (code === AGENT_BRIEF.LISTENING || code === AGENT_BRIEF.FINISHED || code === AGENT_BRIEF.INTERRUPTED) {
                return { kind: 'mode', mode: 'idle' };
            }
        } catch {
            return null;
        }
    }
    if (type === 'subv') {
        try {
            const parsed = JSON.parse(value) as { data?: Array<Record<string, unknown>> };
            const rawItems = Array.isArray(parsed?.data) ? parsed.data : [];
            const items: VoiceSubtitleItem[] = [];
            for (const item of rawItems) {
                const text = typeof item?.text === 'string' ? item.text.trim() : '';
                if (!text) continue;
                items.push({
                    userId: typeof item.userId === 'string' ? item.userId : '',
                    text,
                    definite: Boolean(item.definite),
                    paragraph: Boolean(item.paragraph),
                    sequence: typeof item.sequence === 'number' ? item.sequence : undefined,
                    roundId: typeof item.roundId === 'number' ? item.roundId : undefined,
                });
            }
            if (items.length > 0) {
                return { kind: 'subtitle', items };
            }
        } catch {
            return null;
        }
    }
    return null;
}
