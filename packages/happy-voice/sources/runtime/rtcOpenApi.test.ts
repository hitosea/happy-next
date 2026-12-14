import { describe, expect, it, vi } from 'vitest';

vi.mock('./env', () => ({
    env: {
        VOLC_RTC_REGION: 'cn-north-1',
        VOLC_RTC_API_VERSION: '2025-06-01',
        VOLC_ACCESS_KEY_ID: 'ak',
        VOLC_SECRET_ACCESS_KEY: 'sk',
        VOLC_RTC_APP_ID: 'rtc-app-id',
        VOLC_SPEECH_API_KEY: 'speech-api-key',
        VOLC_TTS_VOICE: 'multi_female_tuanzi_v3_uranus_bigtts',
        DOUBAO_MODEL: 'doubao-seed-2-0-lite-260428',
        ARK_API_KEY: 'ark-key',
        LLM_THINKING_TYPE: 'disabled',
        LLM_HISTORY_LENGTH: 10,
        LLM_TEMPERATURE: 0.1,
        LLM_TOP_P: 0.3,
        LLM_MAX_TOKENS: 512,
    },
}));
vi.mock('./log', () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { buildStartVoiceChatBody } from './rtcOpenApi';
import { TOOL_DEFINITIONS } from './toolDefs';

describe('buildStartVoiceChatBody', () => {
    it('builds a Seeduplex 3.0 mixed-orchestration payload with unified API key and no legacy ASR/TTS configs', () => {
        const body = buildStartVoiceChatBody({
            roomId: 'room-1',
            taskId: 'task-1',
            uid: 'human-1',
            agentUid: 'bot-1',
            welcomeMessage: '你好',
            systemPrompt: 'You are Happy voice assistant.',
        });

        expect(body.AppId).toBe('rtc-app-id');
        expect(body.RoomId).toBe('room-1');
        expect(body.TaskId).toBe('task-1');

        // Legacy ASRConfig / TTSConfig must not exist.
        expect('ASRConfig' in body.Config).toBe(false);
        expect('TTSConfig' in body.Config).toBe(false);

        expect(body.Config.S2SConfig).toEqual({
            Provider: 'volcano_duplex',
            OutputMode: 1,
            ProviderParams: {
                ApiKey: 'speech-api-key',
                session: {
                    instructions: 'You are Happy voice assistant.',
                    audio: {
                        output: {
                            voice: 'multi_female_tuanzi_v3_uranus_bigtts',
                        },
                    },
                },
            },
        });

        expect(body.Config.LLMConfig).toEqual({
            Mode: 'ArkV3',
            ModelName: 'doubao-seed-2-0-lite-260428',
            APIKey: 'ark-key',
            SystemMessages: ['You are Happy voice assistant.'],
            ThinkingType: 'disabled',
            HistoryLength: 10,
            Temperature: 0.1,
            TopP: 0.3,
            MaxTokens: 512,
            Tools: TOOL_DEFINITIONS,
        });

        expect(body.Config.SubtitleConfig).toEqual({ DisableRTSSubtitle: false, SubtitleMode: 1 });
        expect(body.Config.FunctionCallingConfig).toEqual({});
        expect(body.AgentConfig).toEqual({
            UserId: 'bot-1',
            TargetUserId: ['human-1'],
            WelcomeMessage: '你好',
            EnableConversationStateCallback: true,
        });
    });

    it('forwards custom voiceType and non-zero speechRate into S2SConfig.ProviderParams.session.audio.output', () => {
        const body = buildStartVoiceChatBody({
            roomId: 'room-2',
            taskId: 'task-2',
            uid: 'human-2',
            agentUid: 'bot-2',
            welcomeMessage: 'Hi',
            systemPrompt: 'Prompt',
            voiceType: 'multi_female_vv_xi_v3_uranus_bigtts',
            speechRate: 25,
        });

        expect(body.Config.S2SConfig.ProviderParams.session.audio.output).toEqual({
            voice: 'multi_female_vv_xi_v3_uranus_bigtts',
            speed: 25,
        });
    });
});
