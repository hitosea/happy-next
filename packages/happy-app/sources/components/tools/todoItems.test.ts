import { describe, expect, it } from 'vitest';
import { extractTodoItems, resolveTodoDisplayStatus } from './todoItems';

describe('todoItems', () => {
    it('extracts todos from input when result has no newTodos (e.g. Antigravity update_steps)', () => {
        const todos = extractTodoItems(
            {
                todos: [
                    { id: 'step-1', content: 'Inspect codebase', status: 'completed' },
                    { id: 'step-2', content: 'Skip optional check', status: 'pending', stepStatus: 'skipped' },
                    { id: 'step-3', content: 'Run failing test', status: 'pending', stepStatus: 'failed' },
                ],
            },
            undefined,
        );

        expect(todos).toHaveLength(3);
        expect(todos.map((item) => resolveTodoDisplayStatus(item))).toEqual([
            'completed',
            'skipped',
            'failed',
        ]);
    });

    it('accepts direct skipped and failed statuses as well as stepStatus', () => {
        const todos = extractTodoItems(
            {
                todos: [
                    { content: 'Pending item', status: 'pending' },
                    { content: 'Working item', status: 'in_progress' },
                    { content: 'Done item', status: 'completed' },
                    { content: 'Skipped item', status: 'skipped' },
                    { content: 'Failed item', status: 'failed' },
                ],
            },
            null,
        );

        expect(todos.map((item) => resolveTodoDisplayStatus(item))).toEqual([
            'pending',
            'in_progress',
            'completed',
            'skipped',
            'failed',
        ]);
    });

    it('prefers result.newTodos over input.todos when present', () => {
        const todos = extractTodoItems(
            { todos: [{ content: 'Old', status: 'pending' }] },
            { newTodos: [{ content: 'New', status: 'completed' }] },
        );

        expect(todos).toEqual([{ content: 'New', status: 'completed' }]);
    });

    it('returns an empty list for invalid payloads', () => {
        expect(extractTodoItems({ todos: [{ content: 'Bad', status: 'unknown' }] }, undefined)).toEqual([]);
        expect(extractTodoItems(null, undefined)).toEqual([]);
    });
});
