import { z } from 'zod';

const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().positive().default(3040),
    // Shared with happy-server as voiceBaseUrl; empty means derive from forwarded request headers.
    PUBLIC_VOICE_BASE_URL: z.preprocess(
        (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
        z.string().url().optional(),
    ),

    VOICE_AUTH_SECRET: z.string().min(32, 'VOICE_AUTH_SECRET must be at least 32 characters'),

    VOLC_RTC_APP_ID: z.string().min(1, 'VOLC_RTC_APP_ID is required'),
    VOLC_RTC_APP_KEY: z.string().min(1, 'VOLC_RTC_APP_KEY is required'),
    VOLC_ACCESS_KEY_ID: z.string().min(1, 'VOLC_ACCESS_KEY_ID is required'),
    VOLC_SECRET_ACCESS_KEY: z.string().min(1, 'VOLC_SECRET_ACCESS_KEY is required'),
    VOLC_RTC_REGION: z.string().default('cn-north-1'),
    VOLC_RTC_API_VERSION: z.string().default('2025-06-01'),
    RTC_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(86400),

    // Unified Doubao Speech API Key (X-Api-Key) shared by TTS 3.0 WS and Seeduplex S2SConfig.
    VOLC_SPEECH_API_KEY: z.string().min(1, 'VOLC_SPEECH_API_KEY is required'),
    VOLC_TTS_MODEL: z.string().default('doubao-seed-tts-3.0'),
    // Unified TTS 3.0 voice id shared by Seeduplex live calls and message playback.
    VOLC_TTS_VOICE: z.string().default('multi_female_tuanzi_v3_uranus_bigtts'),

    // External LLM for Seeduplex mixed-orchestration (OutputMode=1) function calling.
    DOUBAO_MODEL: z.string().default('doubao-seed-2-0-lite-260428'),
    // Keep thinking disabled to prevent ~3s extra turn latency in mixed orchestration.
    LLM_THINKING_TYPE: z.string().default('disabled'),
    LLM_HISTORY_LENGTH: z.coerce.number().int().positive().default(10),
    LLM_TEMPERATURE: z.coerce.number().default(0.1),
    LLM_TOP_P: z.coerce.number().default(0.3),
    LLM_MAX_TOKENS: z.coerce.number().int().positive().default(512),

    ARK_API_KEY: z.string().optional(),
    ARK_BASE_URL: z.string().default('https://ark.cn-beijing.volces.com/api/v3'),
    TTS_CLEAN_LLM: z
        .string()
        .optional()
        .transform((v) => {
            if (v === undefined) return true;
            const s = v.trim().toLowerCase();
            return s !== 'false' && s !== '0' && s !== 'off' && s !== '';
        }),
    TTS_CLEAN_MODEL: z.string().default('doubao-seed-2-0-lite-260428'),
    TTS_CLEAN_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
    // 纯文本(无代码/URL/表格结构)清洗后长度 ≤ 此值时跳过 LLM,直接念 regex 结果。
    TTS_CLEAN_SKIP_MAX_CHARS: z.coerce.number().int().positive().default(120),
    // regex 清洗后长度 > 此值时切"重点转述"模式(全读约超 10 分钟),只播要点并先声明。
    // 生效上限 12000(受清洗 max_tokens 封顶约束,超出按 12000 处理)。
    TTS_CLEAN_DIGEST_MIN_CHARS: z.coerce.number().int().positive().default(3000),

    DEFAULT_LANGUAGE: z.string().default('zh'),
    AGENT_WELCOME_MESSAGE: z.string().default('你好，需要我做点什么？'),

    PROMPT_VOICE_AGENT_FILE: z.string().default('prompts/voice-agent.system.txt'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
    console.error('Invalid environment for happy-voice');
    console.error(parsed.error.flatten().fieldErrors);
    throw new Error('Invalid environment for happy-voice');
}

export const env = parsed.data;
