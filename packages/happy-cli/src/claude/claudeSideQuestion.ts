import type { Query } from './sdk/query';
import { ControlRequestError, type SDKControlRequestProgressMessage, type SDKInitializeResult } from './sdk/types';
import { SideQuestionError, type SideQuestionProvider } from '@/modules/common/sideQuestion';

export const CLAUDE_SIDE_QUESTION_CAPABILITY = 'side_question_message_v1';

export function hasClaudeSideQuestionCapability(init: SDKInitializeResult | null | undefined): boolean {
  return Array.isArray(init?.capabilities) && init.capabilities.includes(CLAUDE_SIDE_QUESTION_CAPABILITY);
}

export function isClaudeSideQuestionUnsupportedError(error: unknown): boolean {
  if (error instanceof ControlRequestError && error.code === 'unsupported') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /onSideQuestion callback not registered|side_question is not supported|Unsupported control request subtype|Unknown control request/i.test(message);
}

export function mapClaudeSideQuestionError(error: unknown): SideQuestionError {
  if (error instanceof SideQuestionError) {
    return error;
  }
  const code = error instanceof ControlRequestError ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error ?? 'Side question failed');

  if (code === 'side_question_busy' || /\bside_question_busy\b/i.test(message)) {
    return new SideQuestionError('side_question_busy', message);
  }
  if (code === 'side_question_cancelled' || /\bside_question_cancelled\b|side question cancelled/i.test(message)) {
    return new SideQuestionError('side_question_cancelled', message);
  }
  if (isClaudeSideQuestionUnsupportedError(error)) {
    return new SideQuestionError('unsupported', message);
  }
  if (/conversation_unavailable|current conversation is ended|no active conversation/i.test(message)) {
    return new SideQuestionError('no_conversation', message);
  }
  return new SideQuestionError('failed', message);
}

export interface ClaudeSideQuestionProviderOptions {
  getQuery: () => Query | null;
  isSupported: () => boolean;
  onUnsupportedDetected?: () => void;
}

/**
 * Native Claude Code `side_question` provider backed by `Query.sideQuestion()`.
 * Tool-free, prompt-cache safe, never persisted to main history, with graceful downgrade
 * when an older Claude Code CLI or missing `onSideQuestion` hook rejects the request.
 */
export function createClaudeSideQuestionProvider(opts: ClaudeSideQuestionProviderOptions): SideQuestionProvider {
  return {
    async ask({ question, history, signal, callbacks }) {
      if (!opts.isSupported()) {
        throw new SideQuestionError(
          'unsupported',
          'Current Claude Code CLI does not support native side_question_message_v1.',
        );
      }

      const activeQuery = opts.getQuery();
      if (!activeQuery) {
        throw new SideQuestionError(
          'no_conversation',
          'No active Claude subprocess in remote mode. Send a message in the main conversation first.',
        );
      }

      try {
        const result = await activeQuery.sideQuestion({
          question,
          history,
          signal,
          onProgress: (progress: SDKControlRequestProgressMessage) => {
            if (progress.status === 'started') {
              callbacks.onStarted();
            } else if (progress.status === 'api_retry') {
              callbacks.onApiRetry({
                ...(typeof progress.attempt === 'number' ? { attempt: progress.attempt } : {}),
                ...(typeof progress.max_retries === 'number' ? { maxRetries: progress.max_retries } : {}),
                ...(typeof progress.retry_delay_ms === 'number' ? { retryDelayMs: progress.retry_delay_ms } : {}),
                ...(typeof progress.error === 'string' ? { error: progress.error } : {}),
              });
            }
          },
        });
        return {
          response: result.response,
          ...(result.synthetic !== undefined ? { synthetic: result.synthetic } : {}),
        };
      } catch (error) {
        if (isClaudeSideQuestionUnsupportedError(error)) {
          opts.onUnsupportedDetected?.();
        }
        throw mapClaudeSideQuestionError(error);
      }
    },
  };
}
