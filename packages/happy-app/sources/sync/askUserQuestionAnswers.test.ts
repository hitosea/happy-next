import { describe, expect, it } from 'vitest';
import { answersFromResult, buildAnswers, firstUnanswered, parseAskQuestions, splitRecommended, type AskQuestion } from './askUserQuestionAnswers';
import { findPendingAskUserQuestion } from '@/hooks/usePendingAskUserQuestion';
import type { Message, ToolCall } from './typesMessage';

const single: AskQuestion = { question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false };
const multi: AskQuestion = { id: 'm', question: 'Which ones?', header: 'Many', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true };
const free: AskQuestion = { question: 'Why?', header: 'Free', options: [], multiSelect: false };

describe('askUserQuestionAnswers', () => {
    it('parses questions and drops malformed entries', () => {
        const parsed = parseAskQuestions({ questions: [{ question: 'Q', header: 'H', options: [{ label: 'a', description: 'd' }, { nope: 1 }], multiSelect: true }, { header: 'no question' }] });
        expect(parsed).toEqual([{ question: 'Q', header: 'H', options: [{ label: 'a', description: 'd' }], multiSelect: true }]);
        expect(parseAskQuestions(null)).toEqual([]);
    });

    it('splits a trailing recommended marker', () => {
        expect(splitRecommended('Docker (Recommended)')).toEqual({ label: 'Docker', recommended: true });
        expect(splitRecommended('Docker（推荐）')).toEqual({ label: 'Docker', recommended: true });
        expect(splitRecommended('Docker')).toEqual({ label: 'Docker', recommended: false });
        expect(splitRecommended('(Recommended)')).toEqual({ label: '(Recommended)', recommended: false });
    });

    it('builds answers keyed by id or question text', () => {
        const selections = new Map<number, Set<number>>([[0, new Set([1])], [1, new Set([2, 0])]]);
        const otherTexts = new Map<number, string>([[1, ' mine '], [2, 'because']]);
        expect(buildAnswers([single, multi, free], selections, otherTexts)).toEqual({ 'Which?': 'B', m: 'X, mine', 'Why?': 'because' });
    });

    it('treats an empty "Other" as unanswered', () => {
        const selections = new Map<number, Set<number>>([[0, new Set([2])]]);
        expect(buildAnswers([single], selections, new Map())).toBeNull();
        expect(firstUnanswered([single, multi], new Map([[0, new Set([0])]]), new Map())).toBe(1);
    });
});

describe('findPendingAskUserQuestion', () => {
    const tool = (createdAt: number, status: 'pending' | 'approved', state: ToolCall['state'] = 'running'): ToolCall => ({
        name: 'AskUserQuestion', state, input: {}, createdAt, startedAt: null, completedAt: null, description: null,
        permission: { id: `p${createdAt}`, status },
    });
    const msg = (t: ToolCall, children: Message[] = []): Message => ({ kind: 'tool-call', id: `m${t.createdAt}`, localId: null, createdAt: t.createdAt, tool: t, children });

    it('finds the oldest pending call, including sub-agent children', () => {
        const task: ToolCall = { ...tool(1, 'approved'), name: 'Task' };
        const messages = [msg(tool(5, 'pending')), msg(tool(4, 'approved', 'completed')), msg(task, [msg(tool(3, 'pending'))])];
        expect(findPendingAskUserQuestion(messages)?.createdAt).toBe(3);
        expect(findPendingAskUserQuestion([msg(tool(2, 'approved'))])).toBeNull();
    });
});

describe('skipped questions', () => {
    it('leaves skipped, unanswered questions out of the answers', () => {
        const selections = new Map<number, Set<number>>([[0, new Set([0])]]);
        expect(buildAnswers([single, multi], selections, new Map(), new Set([1]))).toEqual({ 'Which?': 'A' });
        expect(buildAnswers([single, multi], selections, new Map(), new Set([0, 1]))).toEqual({ 'Which?': 'A' });
        expect(buildAnswers([single, multi], new Map(), new Map(), new Set([0, 1]))).toEqual({});
        expect(firstUnanswered([single, multi, free], selections, new Map(), new Set([1]))).toBe(2);
    });
});

describe('answersFromResult', () => {
    const answers = { 'Which?': 'B' };
    it('reads Claude results and MCP text results', () => {
        expect(answersFromResult({ answers })).toEqual(answers);
        expect(answersFromResult({ content: [{ type: 'text', text: JSON.stringify({ answers }, null, 2) }] })).toEqual(answers);
        expect(answersFromResult([{ type: 'text', text: JSON.stringify({ answers }) }])).toEqual(answers);
        expect(answersFromResult(JSON.stringify({ answers }))).toEqual(answers);
    });

    it('returns null when there are no answers', () => {
        expect(answersFromResult(undefined)).toBeNull();
        expect(answersFromResult({ content: [{ type: 'text', text: 'The user cancelled or dismissed the question' }] })).toBeNull();
        expect(answersFromResult('{not json')).toBeNull();
    });
});
