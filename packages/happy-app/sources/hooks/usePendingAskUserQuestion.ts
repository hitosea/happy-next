import { useMemo } from 'react';
import { isAskUserQuestionToolCall, type Message, type ToolCall } from '@/sync/typesMessage';

/** True while an `AskUserQuestion` call is waiting on the user's answer. */
export function isAskUserQuestionPending(tool: ToolCall): boolean {
    return tool.state === 'running' && tool.permission?.status === 'pending' && !!tool.permission.id;
}

/**
 * The `AskUserQuestion` call the session is blocked on, if any — what the answer panel docked over
 * the composer renders. Sub-agent calls (a Task's children) count too. With several pending at
 * once (parallel sub-agents) the oldest is answered first; the next one takes its place as soon as
 * it resolves.
 */
export function findPendingAskUserQuestion(messages: Message[]): ToolCall | null {
    let oldest: ToolCall | null = null;
    const visit = (list: Message[]) => {
        for (const message of list) {
            if (message.kind !== 'tool-call') continue;
            if (isAskUserQuestionToolCall(message) && isAskUserQuestionPending(message.tool)) {
                if (!oldest || message.tool.createdAt < oldest.createdAt) oldest = message.tool;
            }
            if (message.children.length > 0) visit(message.children);
        }
    };
    visit(messages);
    return oldest;
}

export function usePendingAskUserQuestion(messages: Message[]): ToolCall | null {
    return useMemo(() => findPendingAskUserQuestion(messages), [messages]);
}
