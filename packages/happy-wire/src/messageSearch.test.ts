import { describe, expect, it } from 'vitest';
import {
    countMessageSubstringMatches,
    extractSearchableMessage,
    messageMatchesSearchQuery,
    normalizeMessageSearchText,
    searchMessagesRequestSchema,
    visibleMessageSearchText,
} from './messageSearch';

describe('extractSearchableMessage', () => {
    it('keeps what the user typed', () => {
        expect(extractSearchableMessage({ role: 'user', content: { type: 'text', text: ' hello\nworld ' }, meta: { sentFrom: 'cli' } }))
            .toEqual({ role: 'user', text: 'hello\nworld' });
    });

    it('leaves out the post-compaction summary and the prompts the user never sent', () => {
        expect(extractSearchableMessage({ role: 'user', content: { type: 'text', text: 'summary' }, meta: { isCompactSummary: true } })).toBeNull();
        expect(extractSearchableMessage({ role: 'user', content: { type: 'text', text: '[Request interrupted by user]' }, meta: { sentFrom: 'cli' } })).toBeNull();
    });

    it('joins the text blocks of a Claude reply and drops the rest', () => {
        const message = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'one' }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'two' }] },
                },
            },
        };
        expect(extractSearchableMessage(message)).toEqual({ role: 'agent', text: 'one\ntwo' });
    });

    it('drops subagent replies and tool results', () => {
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'output', data: { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'x' }] } } } })).toBeNull();
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'output', data: { type: 'user', message: { content: [{ type: 'tool_result' }] } } } })).toBeNull();
    });

    it('keeps Codex and ACP replies but not reasoning or plan updates', () => {
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'done' } } })).toEqual({ role: 'agent', text: 'done' });
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'acp', provider: 'gemini', data: { type: 'message', message: 'ok' } } })).toEqual({ role: 'agent', text: 'ok' });
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'acp', provider: 'gemini', data: { type: 'reasoning', message: 'ok' } } })).toBeNull();
        expect(extractSearchableMessage({ role: 'agent', content: { type: 'codex', data: { type: 'message', message: '[Plan Update] {}' } } })).toBeNull();
    });
});

describe('messageMatchesSearchQuery', () => {
    it('needs every token, ignoring case and accents', () => {
        const text = normalizeMessageSearchText('Déployer le TOKEN');
        expect(messageMatchesSearchQuery(text, 'deployer token')).toBe(true);
        expect(messageMatchesSearchQuery(text, 'deployer secret')).toBe(false);
    });
});

describe('countMessageSubstringMatches & visibleMessageSearchText', () => {
    it('strips hidden markdown link URLs and options tags while keeping TypeScript generics and code', () => {
        const md = [
            'Check [docs](https://example.com/authToken) for `Promise<AuthToken>`.',
            '```ts',
            'const authToken = getAuthToken();',
            '```',
            '<options><option>authToken</option></options>',
        ].join('\n');
        const visible = visibleMessageSearchText(md);
        expect(visible).not.toContain('https://example.com/authToken');
        expect(visible).toContain('Promise<AuthToken>');
        // Matches: <AuthToken>, authToken, getAuthToken, and option text authToken = 4 case-insensitive
        expect(countMessageSubstringMatches(visible, 'authToken')).toBe(4);
        // Case-sensitive: only exact lowercase-leading `authToken` (const authToken + option authToken) = 2
        expect(countMessageSubstringMatches(visible, 'authToken', { caseSensitive: true })).toBe(2);
        expect(countMessageSubstringMatches(visible, 'AuthToken', { caseSensitive: true })).toBe(2);
    });

    it('supports single-character CJK queries and ignores pure whitespace', () => {
        expect(countMessageSubstringMatches('分布式锁与乐观锁', '锁')).toBe(2);
        expect(countMessageSubstringMatches('hello world', '   ')).toBe(0);
    });

    it('parses scoped substring search requests cleanly', () => {
        const parsed = searchMessagesRequestSchema.parse({
            query: 'authToken',
            sessionId: 'sess_123',
            matchMode: 'substring',
            caseSensitive: true,
            limit: 500,
            perSessionLimit: 500,
        });
        expect(parsed).toMatchObject({
            sessionId: 'sess_123',
            matchMode: 'substring',
            caseSensitive: true,
        });
    });
});
