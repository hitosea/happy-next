import { describe, expect, it } from 'vitest';
import {
    extractNoticeMessageJumpTarget,
    findMatchingMessage,
    findNearestMessageBySeq,
} from './sessionMessageJump';

describe('extractNoticeMessageJumpTarget', () => {
    it('returns null when meta has no anchor fields', () => {
        expect(extractNoticeMessageJumpTarget(null)).toBeNull();
        expect(extractNoticeMessageJumpTarget(undefined)).toBeNull();
        expect(extractNoticeMessageJumpTarget({ sessionId: 'sess-1' })).toBeNull();
        expect(extractNoticeMessageJumpTarget({ messageId: '   ', messageSeq: -1 })).toBeNull();
    });

    it('extracts messageId, messageSeq, and messageLocalId', () => {
        expect(extractNoticeMessageJumpTarget({
            sessionId: 'sess-1',
            messageId: ' msg-42 ',
            messageSeq: 42,
            messageLocalId: ' local-42 ',
        })).toEqual({
            id: 'msg-42',
            seq: 42,
            localId: 'local-42',
        });
    });

    it('builds a fallback id when only messageSeq is provided', () => {
        expect(extractNoticeMessageJumpTarget({ messageSeq: 15 })).toEqual({
            id: 'seq:15',
            seq: 15,
        });
    });
});

describe('findMatchingMessage', () => {
    it('prefers exact id match when multiple messages share the same seq', () => {
        const messages = [
            { id: 'row-tool', seq: 10, localId: 'loc-10' },
            { id: 'row-text', seq: 10, localId: 'loc-10' },
        ];
        expect(findMatchingMessage(messages, { id: 'row-text', seq: 10 })?.id).toBe('row-text');
        expect(findMatchingMessage(messages, { id: 'server-id', seq: 10 })?.id).toBe('row-tool');
        expect(findMatchingMessage(messages, { id: 'other', localId: 'loc-10' })?.id).toBe('row-tool');
    });
});

describe('findNearestMessageBySeq', () => {
    it('returns the closest message by seq and prefers >= targetSeq on ties', () => {
        const messages = [
            { id: 'm1', seq: 5 },
            { id: 'm2', seq: 10 },
            { id: 'm3', seq: 14 },
        ];
        expect(findNearestMessageBySeq(messages, 11)?.id).toBe('m2');
        expect(findNearestMessageBySeq(messages, 12)?.id).toBe('m3');
        expect(findNearestMessageBySeq(messages, 1)?.id).toBe('m1');
        expect(findNearestMessageBySeq([{ id: 'no-seq', seq: null }], 10)).toBeNull();
    });
});
