import { SideQuestionError, type SideQuestionProvider } from '@/modules/common/sideQuestion';
import type { CodexAppServerBackend } from './appserver/CodexAppServerBackend';

/**
 * Official-style `<side_conversation>` boundary & read-only guardrail injected via
 * `thread/inject_items` immediately after creating the in-memory ephemeral fork.
 */
export const CODEX_SIDE_CONVERSATION_PROMPT = `<side_conversation>
You are inside an ephemeral, read-only side conversation forked from the main thread.
Rules:
1. Answer the user's side questions directly and concisely using the existing conversation context.
2. Do NOT modify files, apply patches, run mutating shell commands, or change repository state.
3. Do NOT spawn subagents, delegate background jobs, or trigger external side effects.
4. Keep responses self-contained; this ephemeral side thread will be unsubscribed and discarded on close without affecting the main conversation.
</side_conversation>`;

export function buildCodexSideConversationInjectItems(): Array<Record<string, unknown>> {
  return [
    {
      type: 'message',
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: CODEX_SIDE_CONVERSATION_PROMPT,
        },
      ],
    },
  ];
}

export function mapCodexSideQuestionError(error: unknown): SideQuestionError {
  if (error instanceof SideQuestionError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error ?? 'Codex side question failed');
  if (/side_question_busy|already in progress/i.test(message)) {
    return new SideQuestionError('side_question_busy', message);
  }
  if (/side_question_cancelled|interrupted|cancelled|aborted/i.test(message)) {
    return new SideQuestionError('side_question_cancelled', message);
  }
  if (/no rollout found|no active thread|no active conversation/i.test(message)) {
    return new SideQuestionError(
      'no_conversation',
      'Start a conversation in the main thread before asking a side question.',
    );
  }
  if (/method not found|unknown method|not supported/i.test(message)) {
    return new SideQuestionError('unsupported', message);
  }
  return new SideQuestionError('failed', message);
}

export interface CodexSideQuestionProviderOptions {
  getBackend: () => CodexAppServerBackend | null;
}

/**
 * Native Codex App-Server side question provider.
 * Uses `thread/fork({ ephemeral: true, excludeTurns: true })` + `thread/inject_items` +
 * `turn/start` / `turn/interrupt` / `thread/unsubscribe` with zero disk artifacts.
 */
export function createCodexSideQuestionProvider(opts: CodexSideQuestionProviderOptions): SideQuestionProvider {
  return {
    async ask({ question, signal, callbacks }) {
      const backend = opts.getBackend();
      if (!backend || !backend.isAlive || !backend.getConversationId()) {
        throw new SideQuestionError(
          'no_conversation',
          'Start a conversation in the main thread before asking a side question.',
        );
      }

      try {
        const result = await backend.askSideQuestion({
          question,
          signal,
          onStarted: () => callbacks.onStarted(),
          onApiRetry: (info) => callbacks.onApiRetry(info),
          onDelta: (delta) => callbacks.onDelta(delta),
        });
        if (result.cancelled) {
          throw new SideQuestionError('side_question_cancelled', 'Side question cancelled');
        }
        return { response: result.response };
      } catch (error) {
        throw mapCodexSideQuestionError(error);
      }
    },
    async close() {
      const backend = opts.getBackend();
      if (backend) {
        await backend.closeSideQuestion();
      }
    },
  };
}
