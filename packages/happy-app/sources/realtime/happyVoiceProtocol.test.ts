import { describe, it, expect } from 'vitest';
import {
    tlvEncode, tlvDecode, encodeFitting, cleanForSpeech,
    buildAgentCommand, splitSpeechForCtrlChunks, parseAgentMessage, AGENT_BRIEF,
} from './happyVoiceProtocol';

describe('TLV', () => {
    it('round-trips type + value', () => {
        const buf = tlvEncode('hello 世界', 'ctrl');
        const { type, value } = tlvDecode(buf);
        expect(type).toBe('ctrl');
        expect(value).toBe('hello 世界');
    });
});

describe('encodeFitting', () => {
    it('keeps payload under 980 bytes by truncating the given key', () => {
        const big = 'x'.repeat(5000);
        const buf = encodeFitting({ Content: big, ToolCallID: 'id1' }, 'Content', 'func');
        expect(buf.byteLength).toBeLessThanOrEqual(980 + 8); // +8 TLV header
        const { type, value } = tlvDecode(buf);
        expect(type).toBe('func');
        const obj = JSON.parse(value);
        expect(obj.ToolCallID).toBe('id1');
        expect(obj.Content.length).toBeLessThan(big.length);
    });

    it('leaves small payloads intact', () => {
        const buf = encodeFitting({ Content: 'hi', ToolCallID: 'id1' }, 'Content', 'func');
        const obj = JSON.parse(tlvDecode(buf).value);
        expect(obj.Content).toBe('hi');
    });
});

describe('cleanForSpeech', () => {
    it('strips code fences, inline code, html and md markers', () => {
        expect(cleanForSpeech('see `x` and ```js\ncode\n``` <b>hi</b> **bold**')).toBe('see and hi bold');
    });
});

describe('buildAgentCommand', () => {
    it('builds a ctrl TLV with Command/InterruptMode/Message', () => {
        const buf = buildAgentCommand('ExternalTextToSpeech', 'hello');
        const obj = JSON.parse(tlvDecode(buf).value);
        expect(tlvDecode(buf).type).toBe('ctrl');
        expect(obj.Command).toBe('ExternalTextToSpeech');
        expect(obj.Message).toBe('hello');
        expect(obj.InterruptMode).toBe(2);
    });
});

describe('splitSpeechForCtrlChunks', () => {
    it('keeps short messages as a single chunk', () => {
        expect(splitSpeechForCtrlChunks('ExternalTextToSpeech', 'Happy 说：搞定了。')).toEqual(['Happy 说：搞定了。']);
    });

    it('splits long UTF-8 Chinese text along punctuation within the 980-byte frame limit', () => {
        const text = '第一句话已经处理完成，接下来继续检查第二部分逻辑。'.repeat(25);
        const chunks = splitSpeechForCtrlChunks('ExternalTextToSpeech', text);
        expect(chunks.length).toBeGreaterThanOrEqual(2);
        for (const chunk of chunks) {
            const buf = buildAgentCommand('ExternalTextToSpeech', chunk);
            expect(buf.byteLength).toBeLessThanOrEqual(980 + 8);
            const obj = JSON.parse(tlvDecode(buf).value);
            expect(obj.Message).toBe(chunk);
        }
        expect(chunks.join('')).toBe(text);
    });
});

describe('parseAgentMessage', () => {
    const conv = (code: number) => tlvEncode(JSON.stringify({ Stage: { Code: code } }), 'conv');

    it('maps conv stage codes to mode events', () => {
        expect(parseAgentMessage(conv(AGENT_BRIEF.THINKING))).toEqual({ kind: 'mode', mode: 'thinking' });
        expect(parseAgentMessage(conv(AGENT_BRIEF.SPEAKING))).toEqual({ kind: 'mode', mode: 'speaking' });
        expect(parseAgentMessage(conv(AGENT_BRIEF.LISTENING))).toEqual({ kind: 'mode', mode: 'idle' });
        expect(parseAgentMessage(conv(AGENT_BRIEF.FINISHED))).toEqual({ kind: 'mode', mode: 'idle' });
        expect(parseAgentMessage(conv(AGENT_BRIEF.INTERRUPTED))).toEqual({ kind: 'mode', mode: 'idle' });
    });

    it('returns a tool event for the tool channel', () => {
        const buf = tlvEncode(JSON.stringify({ tool_calls: [{ id: '1' }] }), 'tool');
        expect(parseAgentMessage(buf)).toEqual({ kind: 'tool', payload: { tool_calls: [{ id: '1' }] } });
    });

    it('parses subv subtitle frames into subtitle events', () => {
        const buf = tlvEncode(
            JSON.stringify({
                type: 'subtitle',
                data: [
                    { userId: 'human_1', text: '帮我查一下', definite: false, paragraph: false, roundId: 2, sequence: 1 },
                ],
            }),
            'subv',
        );
        expect(parseAgentMessage(buf)).toEqual({
            kind: 'subtitle',
            items: [
                { userId: 'human_1', text: '帮我查一下', definite: false, paragraph: false, roundId: 2, sequence: 1 },
            ],
        });
    });

    it('returns null for unknown / unparseable messages', () => {
        expect(parseAgentMessage(tlvEncode('not json', 'conv'))).toBeNull();
        expect(parseAgentMessage(tlvEncode('not json', 'subv'))).toBeNull();
        expect(parseAgentMessage(tlvEncode('x', 'unkn'))).toBeNull();
    });
});
