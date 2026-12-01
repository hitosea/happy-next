import * as z from 'zod';

export const todoStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'skipped', 'failed']);
export const todoStepStatusSchema = z.enum(['skipped', 'failed']);

export type TodoStatus = z.infer<typeof todoStatusSchema>;
export type TodoStepStatus = z.infer<typeof todoStepStatusSchema>;

export const todoItemSchema = z.object({
    content: z.string().describe('The todo item content'),
    status: todoStatusSchema.describe('The status of the todo'),
    stepStatus: todoStepStatusSchema.optional().describe('Fine-grained step outcome preserved alongside a backward-compatible status'),
    priority: z.enum(['high', 'medium', 'low']).optional().describe('The priority of the todo'),
    id: z.string().optional().describe('Unique identifier for the todo'),
}).passthrough();

export type TodoItem = z.infer<typeof todoItemSchema>;

export const todoWriteInputSchema = z.object({
    todos: z.array(todoItemSchema).describe('The updated todo list'),
}).partial().passthrough();

export const todoWriteResultSchema = z.object({
    oldTodos: z.array(todoItemSchema).describe('The old todo list'),
    newTodos: z.array(todoItemSchema).describe('The new todo list'),
}).partial().passthrough();

/**
 * Resolves the effective display status for a todo item.
 * Honors `stepStatus` ('skipped' | 'failed') sent alongside a backward-compatible `status`
 * so older app builds stay valid while newer builds render dedicated styles.
 */
export function resolveTodoDisplayStatus(todo: Pick<TodoItem, 'status' | 'stepStatus'>): TodoStatus {
    if (todo.status === 'failed' || todo.stepStatus === 'failed') {
        return 'failed';
    }
    if (todo.status === 'skipped' || todo.stepStatus === 'skipped') {
        return 'skipped';
    }
    return todo.status;
}

/** Extracts the todo items to render from a TodoWrite tool call's input and optional result. */
export function extractTodoItems(input: unknown, result: unknown): TodoItem[] {
    let todosList: TodoItem[] = [];

    const parsedArguments = todoWriteInputSchema.safeParse(input);
    if (parsedArguments.success && parsedArguments.data.todos) {
        todosList = parsedArguments.data.todos;
    }

    const parsedResult = todoWriteResultSchema.safeParse(result);
    if (parsedResult.success && parsedResult.data.newTodos) {
        todosList = parsedResult.data.newTodos;
    }

    return todosList;
}

/** Progress fraction (`completed/total`, e.g. `"2/5"`) for a TodoWrite call, or null when empty. */
export function formatTodoProgressFraction(input: unknown, result: unknown): string | null {
    const todos = extractTodoItems(input, result);
    if (todos.length === 0) return null;

    let completedCount = 0;
    for (const item of todos) {
        if (resolveTodoDisplayStatus(item) === 'completed') {
            completedCount++;
        }
    }

    return `${completedCount}/${todos.length}`;
}

/** Current focus step text for a TodoWrite call (in_progress, then failed, then pending), or null if all done. */
export function formatTodoActiveStep(input: unknown, result: unknown): string | null {
    const todos = extractTodoItems(input, result);
    if (todos.length === 0) return null;

    let inProgressItem: TodoItem | null = null;
    let failedItem: TodoItem | null = null;
    let pendingItem: TodoItem | null = null;

    for (const item of todos) {
        const status = resolveTodoDisplayStatus(item);
        if (status === 'in_progress' && !inProgressItem) {
            inProgressItem = item;
        } else if (status === 'failed' && !failedItem) {
            failedItem = item;
        } else if (status === 'pending' && !pendingItem) {
            pendingItem = item;
        }
    }

    const active = inProgressItem ?? failedItem ?? pendingItem;
    const text = active?.content.trim();
    return text ? text : null;
}
