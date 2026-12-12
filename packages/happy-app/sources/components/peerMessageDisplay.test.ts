import { describe, expect, it } from 'vitest';
import { resolveUserMessageDisplay } from './peerMessageDisplay';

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
        });
    });

    it('leaves regular user messages untouched', () => {
        expect(resolveUserMessageDisplay('Just a normal message', undefined, undefined)).toEqual({
            text: 'Just a normal message',
            peerSource: null,
        });
    });
});
