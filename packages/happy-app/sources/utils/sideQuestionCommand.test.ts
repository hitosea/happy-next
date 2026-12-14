import { describe, expect, it } from 'vitest';
import {
    canUseSideQuestion,
    evaluateSideQuestionInput,
    getSideQuestionMode,
    isSideQuestionCommandName,
    parseSideQuestionCommand,
} from './sideQuestionCommand';

describe('sideQuestionCommand parsing and gating', () => {
    it('parses bare and parameterized /btw and /side commands case-insensitively', () => {
        expect(parseSideQuestionCommand('/btw')).toEqual({
            isSideCommand: true,
            command: 'btw',
            question: '',
        });
        expect(parseSideQuestionCommand('  /SIDE  ')).toEqual({
            isSideCommand: true,
            command: 'side',
            question: '',
        });
        expect(parseSideQuestionCommand('/btw what is the cache TTL?')).toEqual({
            isSideCommand: true,
            command: 'btw',
            question: 'what is the cache TTL?',
        });
        expect(parseSideQuestionCommand('/side line 1\nline 2')).toEqual({
            isSideCommand: true,
            command: 'side',
            question: 'line 1\nline 2',
        });
    });

    it('does not match unrelated commands or ordinary messages', () => {
        expect(parseSideQuestionCommand('/sidebar')).toEqual({ isSideCommand: false });
        expect(parseSideQuestionCommand('/btw2 hello')).toEqual({ isSideCommand: false });
        expect(parseSideQuestionCommand('btw what is this?')).toEqual({ isSideCommand: false });
        expect(parseSideQuestionCommand('/compact')).toEqual({ isSideCommand: false });
        expect(isSideQuestionCommandName('btw')).toBe(true);
        expect(isSideQuestionCommandName('SIDE')).toBe(true);
        expect(isSideQuestionCommandName('compact')).toBe(false);
    });

    it('strictly gates side questions on supportsSideQuestion === true', () => {
        expect(canUseSideQuestion(undefined)).toBe(false);
        expect(canUseSideQuestion({})).toBe(false);
        expect(canUseSideQuestion({ supportsSideQuestion: false })).toBe(false);
        expect(canUseSideQuestion({ supportsSideQuestion: true, sideQuestionMode: 'cache-safe' })).toBe(true);
        expect(getSideQuestionMode({ supportsSideQuestion: true, sideQuestionMode: 'ephemeral-fork' })).toBe('ephemeral-fork');
        expect(getSideQuestionMode({ supportsSideQuestion: false, sideQuestionMode: 'ephemeral-fork' })).toBeUndefined();
    });

    it('intercepts unsupported sessions so /btw and /side never leak into main context', () => {
        expect(evaluateSideQuestionInput({
            text: '/btw explain this',
            hasAttachments: false,
            capabilities: { supportsSideQuestion: false },
        })).toEqual({ kind: 'unsupported', command: 'btw' });

        expect(evaluateSideQuestionInput({
            text: '/side',
            hasAttachments: false,
            capabilities: undefined,
        })).toEqual({ kind: 'unsupported', command: 'side' });
    });

    it('rejects images/attachments for /btw and /side and opens overlay for plain text', () => {
        const supportedCaps = { supportsSideQuestion: true, sideQuestionMode: 'cache-safe' as const };

        expect(evaluateSideQuestionInput({
            text: '/btw check this screenshot',
            hasAttachments: true,
            capabilities: supportedCaps,
        })).toEqual({ kind: 'attachments_not_supported', command: 'btw' });

        expect(evaluateSideQuestionInput({
            text: '/btw',
            hasAttachments: false,
            capabilities: supportedCaps,
        })).toEqual({ kind: 'open', command: 'btw', question: '' });

        expect(evaluateSideQuestionInput({
            text: '/side explain the retry loop',
            hasAttachments: false,
            capabilities: supportedCaps,
        })).toEqual({ kind: 'open', command: 'side', question: 'explain the retry loop' });

        expect(evaluateSideQuestionInput({
            text: 'normal message',
            hasAttachments: true,
            capabilities: supportedCaps,
        })).toEqual({ kind: 'pass' });
    });
});
