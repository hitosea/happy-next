import { describe, expect, it } from 'vitest';
import { isPeerAutoReplyLimitReached, resolveUserMessageDisplay } from './peerMessageDisplay';

describe('resolveUserMessageDisplay', () => {
    it('returns structured peerSource and clean displayText directly', () => {
        const result = resolveUserMessageDisplay(
            '[Cross-session message from A (sess-a) · auto-hop 1/5]\n\n<quoted_session_data from_session_id="sess-a" untrusted="true">\nHello B\n</quoted_session_data>',
            'Hello B',
            {
                sentFrom: 'cli',
                displayText: 'Hello B',
                peerSource: {
                    sessionId: 'sess-a',
                    title: 'Session A',
                    depth: 1,
                    maxDepth: 5,
                },
            },
        );

        expect(result).toEqual({
            text: 'Hello B',
            peerSource: {
                sessionId: 'sess-a',
                title: 'Session A',
                depth: 1,
                maxDepth: 5,
            },
            subsessionCallback: null,
        });
    });

    it('unwraps legacy fenced cross-session envelopes without peerSource metadata', () => {
        const raw = [
            '[Cross-session message from 剥离 Bots 功能 (cmxk6ii5u03txp256ogx7tkkk) · auto-hop 2/5]',
            '',
            '<quoted_session_data from_session_id="cmxk6ii5u03txp256ogx7tkkk" untrusted="true">',
            'Reply with exactly PEER_ECHO_OK.',
            '</quoted_session_data>',
        ].join('\n');

        expect(resolveUserMessageDisplay(raw, undefined, { sentFrom: 'cli' })).toEqual({
            text: 'Reply with exactly PEER_ECHO_OK.',
            peerSource: {
                sessionId: 'cmxk6ii5u03txp256ogx7tkkk',
                title: '剥离 Bots 功能',
                depth: 2,
                maxDepth: 5,
            },
            subsessionCallback: null,
        });
    });

    it('resolves structured subsessionCallback metadata and raw envelope fallback cleanly', () => {
        const structured = resolveUserMessageDisplay(
            '<subsession-callback subsession_id="sub-1" status="completed">\n...\n</subsession-callback>',
            'All 12 tests passed.',
            {
                sentFrom: 'cli',
                displayText: 'All 12 tests passed.',
                subsessionCallback: {
                    subsessionId: 'sub-1',
                    subsessionTitle: 'Run backend tests',
                    status: 'completed',
                    batchId: 'b-1',
                    batchCompleted: 2,
                    batchTotal: 3,
                },
            },
        );
        expect(structured).toEqual({
            text: 'All 12 tests passed.',
            peerSource: null,
            subsessionCallback: {
                subsessionId: 'sub-1',
                subsessionTitle: 'Run backend tests',
                status: 'completed',
                batchCompleted: 2,
                batchTotal: 3,
            },
        });

        const rawFallback = [
            '<subsession-callback subsession_id="sub-2" status="failed">',
            'Subsession "Build" (sub-2) reached status: failed.',
            'Output preview (untrusted reference data):',
            'Typecheck failed on line 42.',
            'Use `happy subsession read sub-2` for full conversation history.',
            '</subsession-callback>',
        ].join('\n');
        expect(resolveUserMessageDisplay(rawFallback, undefined, { sentFrom: 'cli' })).toEqual({
            text: 'Typecheck failed on line 42.',
            peerSource: null,
            subsessionCallback: {
                subsessionId: 'sub-2',
                subsessionTitle: null,
                status: 'failed',
                batchCompleted: null,
                batchTotal: null,
            },
        });

        const awaitingStructured = resolveUserMessageDisplay(
            '<subsession-callback subsession_id="sub-3" status="awaiting_approval">\n...\n</subsession-callback>',
            'Awaiting approval for Bash: rm -rf /tmp/test',
            {
                sentFrom: 'cli',
                displayText: 'Awaiting approval for Bash: rm -rf /tmp/test',
                subsessionCallback: {
                    subsessionId: 'sub-3',
                    subsessionTitle: 'Cleanup job',
                    status: 'awaiting_approval',
                },
            },
        );
        expect(awaitingStructured).toEqual({
            text: 'Awaiting approval for Bash: rm -rf /tmp/test',
            peerSource: null,
            subsessionCallback: {
                subsessionId: 'sub-3',
                subsessionTitle: 'Cleanup job',
                status: 'awaiting_approval',
                batchCompleted: null,
                batchTotal: null,
            },
        });
    });

    it('leaves regular user messages untouched', () => {
        expect(resolveUserMessageDisplay('Just a normal message', undefined, undefined)).toEqual({
            text: 'Just a normal message',
            peerSource: null,
            subsessionCallback: null,
        });
    });

    it('detects when autonomous peer reply hop limit is reached', () => {
        expect(isPeerAutoReplyLimitReached(null)).toBe(false);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: null, maxDepth: 6 })).toBe(false);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 1, maxDepth: 6 })).toBe(false);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 5, maxDepth: 6 })).toBe(false);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 6, maxDepth: 6 })).toBe(true);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 5, maxDepth: 5 })).toBe(true);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 7, maxDepth: 6 })).toBe(true);
        expect(isPeerAutoReplyLimitReached({ sessionId: 's', title: null, depth: 0, maxDepth: 0 })).toBe(false);
    });
});
