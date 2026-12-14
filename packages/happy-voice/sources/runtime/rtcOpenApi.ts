import { Service } from '@volcengine/openapi';
import { env } from './env';
import { logError, logInfo } from './log';
import { TOOL_DEFINITIONS } from './toolDefs';

// One signed Service client for all RTC OpenAPI calls.
const rtc = new Service({
    host: 'rtc.volcengineapi.com',
    serviceName: 'rtc',
    region: env.VOLC_RTC_REGION,
    accessKeyId: env.VOLC_ACCESS_KEY_ID,
    secretKey: env.VOLC_SECRET_ACCESS_KEY,
});

async function call(action: string, body: Record<string, unknown>): Promise<any> {
    return await (rtc as any).fetchOpenAPI({
        Action: action,
        Version: env.VOLC_RTC_API_VERSION,
        method: 'POST',
        data: body,
    });
}

export interface StartVoiceChatParams {
    roomId: string;
    taskId: string;
    uid: string;
    agentUid: string;
    welcomeMessage: string;
    systemPrompt: string;
    /** User-selected TTS 3.0 voice id. Falls back to env.VOLC_TTS_VOICE when omitted. */
    voiceType?: string;
    /** Speech rate, -50..100 (0 = normal). Only applied when non-zero. */
    speechRate?: number;
}

/**
 * Build the StartVoiceChat payload for Doubao Seeduplex 3.0 in mixed orchestration
 * mode (OutputMode=1):
 * - S2SConfig (`volcano_duplex`) handles full-duplex listening + speaking with TTS 3.0 voices
 *   using the unified Doubao Speech API Key (`ProviderParams.ApiKey`).
 * - LLMConfig (ArkV3 + ThinkingType=disabled) runs in parallel for client-side Function Calling
 *   so existing RTC binary `tool`/`func` toolchains stay intact with ~1.3s turn latency.
 * - ASRConfig and TTSConfig are omitted (ignored by RTC when S2SConfig is active).
 */
export function buildStartVoiceChatBody(params: StartVoiceChatParams) {
    const voice = params.voiceType || env.VOLC_TTS_VOICE;
    return {
        AppId: env.VOLC_RTC_APP_ID,
        RoomId: params.roomId,
        TaskId: params.taskId,
        Config: {
            S2SConfig: {
                Provider: 'volcano_duplex',
                OutputMode: 1,
                ProviderParams: {
                    ApiKey: env.VOLC_SPEECH_API_KEY,
                    session: {
                        instructions: params.systemPrompt,
                        audio: {
                            output: {
                                voice,
                                ...(params.speechRate ? { speed: params.speechRate } : {}),
                            },
                        },
                    },
                },
            },
            LLMConfig: {
                Mode: 'ArkV3',
                ModelName: env.DOUBAO_MODEL,
                ...(env.ARK_API_KEY ? { APIKey: env.ARK_API_KEY } : {}),
                SystemMessages: [params.systemPrompt],
                ThinkingType: env.LLM_THINKING_TYPE,
                HistoryLength: env.LLM_HISTORY_LENGTH,
                Temperature: env.LLM_TEMPERATURE,
                TopP: env.LLM_TOP_P,
                MaxTokens: env.LLM_MAX_TOKENS,
                Tools: TOOL_DEFINITIONS,
            },
            InterruptMode: 0,
            SubtitleConfig: { DisableRTSSubtitle: false, SubtitleMode: 1 },
            // No ServerMessageUrl → function calls are delivered to the client over RTC binary messages.
            FunctionCallingConfig: {},
        },
        AgentConfig: {
            UserId: params.agentUid,
            TargetUserId: [params.uid],
            WelcomeMessage: params.welcomeMessage,
            EnableConversationStateCallback: true,
        },
    };
}

export async function startVoiceChat(params: StartVoiceChatParams): Promise<void> {
    const body = buildStartVoiceChatBody(params);
    const res = await call('StartVoiceChat', body);
    if (res?.ResponseMetadata?.Error) {
        logError('StartVoiceChat returned error', res.ResponseMetadata.Error);
        throw new Error(`StartVoiceChat failed: ${JSON.stringify(res.ResponseMetadata.Error)}`);
    }
    logInfo('StartVoiceChat ok', { roomId: params.roomId, taskId: params.taskId });
}

export async function stopVoiceChat(roomId: string, taskId: string): Promise<void> {
    try {
        await call('StopVoiceChat', {
            AppId: env.VOLC_RTC_APP_ID,
            RoomId: roomId,
            TaskId: taskId,
        });
        logInfo('StopVoiceChat ok', { roomId, taskId });
    } catch (error) {
        logError('StopVoiceChat failed', { roomId, taskId, error });
    }
}
