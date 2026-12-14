import { realtimeClientTools } from './realtimeClientTools';
import { encodeFitting } from './happyVoiceProtocol';
import { getCurrentRealtimeSessionId } from './RealtimeSession';
import { getSession } from '@/sync/storage';
import { getSessionName } from '@/utils/sessionUtils';
import {
    recordVoiceDebug,
    recordVoiceToolFinish,
    recordVoiceToolStart,
} from './voiceTranscriptStore';

type ToolName = keyof typeof realtimeClientTools;

/**
 * Execute agent function calls and send each result back via the injected sender.
 *
 * Kept separate from happyVoiceProtocol so that module stays a pure,
 * SDK/asset-free unit (importable under Vitest's node env). This file statically
 * imports realtimeClientTools — a static import is required: a dynamic
 * `import()` here fails at module-evaluation time in the React Native runtime,
 * which silently broke voice function calls on native.
 */
export async function runFunctionCall(parsed: any, send: (buf: ArrayBuffer) => void): Promise<void> {
    const calls = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls : [];
    for (const call of calls) {
        const id = typeof call?.id === 'string' ? call.id : String(call?.id ?? '');
        const rawName = typeof call?.function?.name === 'string' ? call.function.name : 'unknown';
        const name = rawName as ToolName;
        let args: unknown = {};
        try {
            args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
            args = {};
        }

        const boundSessionId = getCurrentRealtimeSessionId();
        const boundSession = boundSessionId ? getSession(boundSessionId) : null;
        const boundSessionName = boundSession ? getSessionName(boundSession) : boundSessionId;
        const startedAt = Date.now();
        const eventId = recordVoiceToolStart({
            callId: id,
            toolName: rawName,
            args,
            sessionId: boundSessionId,
            sessionName: boundSessionName,
        });

        let content = 'error (unknown tool)';
        const impl = rawName ? realtimeClientTools[name] : undefined;
        if (impl) {
            try {
                content = await (impl as (p: unknown) => Promise<string>)(args);
            } catch (error) {
                content = `error (${error instanceof Error ? error.message : String(error)})`;
            }
        }
        const durationMs = Math.max(0, Date.now() - startedAt);
        const isError = content.startsWith('error');
        recordVoiceToolFinish(eventId, {
            status: isError ? 'error' : 'ok',
            result: content,
            durationMs,
        });
        recordVoiceDebug(
            `tool ${rawName} (${durationMs}ms) → ${content.replace(/\s+/g, ' ').slice(0, 100)}`,
            isError,
        );
        send(encodeFitting({ ToolCallID: id, Content: content }, 'Content', 'func'));
    }
}
