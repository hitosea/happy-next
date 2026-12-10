import { z } from 'zod';

export const VOICE_PERMISSION_MODES_BY_AGENT = {
    claude: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
    codex: ['default', 'read-only', 'on-failure', 'full-auto'],
    gemini: ['default', 'auto_edit', 'plan', 'yolo'],
    qoder: ['default', 'acceptEdits', 'auto', 'yolo'],
    antigravity: ['default', 'acceptEdits', 'auto', 'plan', 'yolo'],
    deepseek: ['default', 'read-only', 'plan', 'yolo'],
} as const;

export type VoicePermissionAgent = keyof typeof VOICE_PERMISSION_MODES_BY_AGENT;
export type VoicePermissionMode = typeof VOICE_PERMISSION_MODES_BY_AGENT[VoicePermissionAgent][number];

export function resolveVoicePermissionAgent(flavor: string | null | undefined): VoicePermissionAgent {
    if (flavor === 'codex' || flavor === 'gemini' || flavor === 'qoder' || flavor === 'antigravity' || flavor === 'deepseek') return flavor;
    return 'claude';
}

export function getVoicePermissionModesForAgent(agent: VoicePermissionAgent): readonly string[] {
    return VOICE_PERMISSION_MODES_BY_AGENT[agent];
}

export function isVoicePermissionModeForAgent(agent: VoicePermissionAgent, mode: string): mode is VoicePermissionMode {
    return getVoicePermissionModesForAgent(agent).includes(mode);
}

export const messageHappyCodeParametersSchema = z.object({
    message: z.string().min(1, 'Message cannot be empty'),
});

export const processPermissionRequestParametersSchema = z.object({
    decision: z.enum(['allow', 'deny']),
});

export const listSessionsParametersSchema = z.object({
    includeOffline: z.boolean().optional(),
});

export const switchSessionParametersSchema = z.object({
    sessionId: z.string().min(1).optional(),
});

export const changeSessionSettingsParametersSchema = z.object({
    mode: z.string(),
});

export const getLatestAssistantReplyParametersSchema = z.object({
    maxChars: z.number().int().positive().max(2000).optional(),
});

export const deleteSessionParametersSchema = z.object({
    sessionId: z.string().min(1).optional(),
});

export const listBotsParametersSchema = z.object({
    refresh: z.boolean().optional(),
});

export const handoffSessionToBotParametersSchema = z.object({
    action: z.enum(['manage', 'observe', 'pause', 'resume', 'detach']),
    botId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    forceTransfer: z.boolean().optional(),
});

export const answerBotAskParametersSchema = z.object({
    botId: z.string().min(1).optional(),
    itemId: z.string().min(1).optional(),
    decision: z.string().min(1).optional(),
    useRecommended: z.boolean().optional(),
    note: z.string().max(4000).optional(),
});

export interface VoiceBotAskOptionInput {
    id: string;
    label: string;
    detail?: string;
    recommended?: boolean;
}

export interface VoiceBotAskQuestionInput {
    id: string;
    question: string;
    options: VoiceBotAskOptionInput[];
    multiSelect?: boolean;
    allowCustom?: boolean;
}

export interface VoiceBotAskAnswerEntry {
    questionId: string;
    selectedOptionIds: string[];
    customText?: string;
    skipped?: boolean;
}

const CHINESE_ORDINAL_MAP: Record<string, number> = {
    '一': 1,
    '二': 2,
    '两': 2,
    '三': 3,
    '四': 4,
    '五': 5,
    '六': 6,
};

function parseSpokenOptionIndex(decision: string): number | null {
    const trimmed = decision.trim();
    if (/^\d+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed, 10);
        return parsed >= 1 ? parsed - 1 : null;
    }
    const enMatch = trimmed.match(/^(?:option\s+|#)?(\d+)(?:st|nd|rd|th)?$/i);
    if (enMatch) {
        const parsed = Number.parseInt(enMatch[1], 10);
        return parsed >= 1 ? parsed - 1 : null;
    }
    const zhMatch = trimmed.match(/第([1-9一二两三四五六])个?/);
    if (zhMatch) {
        const token = zhMatch[1];
        const parsed = CHINESE_ORDINAL_MAP[token] ?? Number.parseInt(token, 10);
        return Number.isFinite(parsed) && parsed >= 1 ? parsed - 1 : null;
    }
    return null;
}

/**
 * Resolves a spoken voice decision (`useRecommended`, 1-based index, option label, or free-form text)
 * into a structured `{ answers, summary }` array matching `BotItemAnswerSchema`.
 */
export function resolveBotAskDecisionAnswers(
    questions: readonly VoiceBotAskQuestionInput[],
    input: { decision?: string; useRecommended?: boolean; note?: string },
): { answers: VoiceBotAskAnswerEntry[]; summary: string; note?: string } | { error: string } {
    if (questions.length === 0) {
        return { error: 'no questions in pending ask' };
    }

    const decisionText = input.decision?.trim();
    const useRecommended = Boolean(input.useRecommended);
    if (!useRecommended && !decisionText) {
        return { error: 'decision or useRecommended is required' };
    }

    const answers: VoiceBotAskAnswerEntry[] = [];
    const chosenLabels: string[] = [];

    for (const question of questions) {
        const options = question.options ?? [];

        if (useRecommended) {
            const recommended = options.find((opt) => opt.recommended) ?? options[0];
            if (recommended) {
                answers.push({
                    questionId: question.id,
                    selectedOptionIds: [recommended.id],
                });
                chosenLabels.push(recommended.label);
                continue;
            }
            if (decisionText) {
                answers.push({
                    questionId: question.id,
                    selectedOptionIds: [],
                    customText: decisionText,
                });
                chosenLabels.push(decisionText);
                continue;
            }
            return { error: 'pending question has no preset recommended option — please state your decision' };
        }

        if (decisionText) {
            const idx = parseSpokenOptionIndex(decisionText);
            if (idx !== null && idx < options.length) {
                const opt = options[idx];
                answers.push({
                    questionId: question.id,
                    selectedOptionIds: [opt.id],
                });
                chosenLabels.push(opt.label);
                continue;
            }

            const lower = decisionText.toLowerCase();
            const matched = options.find((opt) => opt.label.trim().toLowerCase() === lower)
                ?? options.find((opt) => opt.id.trim().toLowerCase() === lower)
                ?? options.find((opt) =>
                    opt.label.trim().toLowerCase().includes(lower)
                    || lower.includes(opt.label.trim().toLowerCase()),
                );

            if (matched) {
                answers.push({
                    questionId: question.id,
                    selectedOptionIds: [matched.id],
                });
                chosenLabels.push(matched.label);
            } else {
                answers.push({
                    questionId: question.id,
                    selectedOptionIds: [],
                    customText: decisionText,
                });
                chosenLabels.push(decisionText);
            }
            continue;
        }

        return { error: 'could not resolve decision' };
    }

    return {
        answers,
        summary: chosenLabels.join('; '),
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    };
}
