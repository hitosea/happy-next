import { describe, expect, it } from 'vitest';
import {
    extractTodoItems,
    formatTodoActiveStep,
    formatTodoProgressFraction,
    resolveTodoDisplayStatus,
} from './todoItems';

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

    it('formats progress fraction and active step text cleanly', () => {
        const inProgress = {
            todos: [
                { content: 'Done step', status: 'completed' },
                { content: 'Current step', status: 'in_progress' },
                { content: 'Later step', status: 'pending' },
            ],
        };
        expect(formatTodoProgressFraction(inProgress, undefined)).toBe('1/3');
        expect(formatTodoActiveStep(inProgress, undefined)).toBe('Current step');

        const withFailure = {
            todos: [
                { content: 'Done step', status: 'completed' },
                { content: 'Broken step', status: 'pending', stepStatus: 'failed' },
                { content: 'Later step', status: 'pending' },
            ],
        };
        expect(formatTodoProgressFraction(withFailure, undefined)).toBe('1/3');
        expect(formatTodoActiveStep(withFailure, undefined)).toBe('Broken step');

        const allFinished = {
            todos: [
                { content: 'Done 1', status: 'completed' },
                { content: 'Skipped 2', status: 'pending', stepStatus: 'skipped' },
            ],
        };
        expect(formatTodoProgressFraction(allFinished, undefined)).toBe('1/2');
        expect(formatTodoActiveStep(allFinished, undefined)).toBeNull();

        expect(formatTodoProgressFraction({ todos: [] }, undefined)).toBeNull();
        expect(formatTodoActiveStep({ todos: [] }, undefined)).toBeNull();
    });
});
