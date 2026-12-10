import { describe, expect, it } from 'vitest';
import {
    answerBotAskParametersSchema,
    getVoicePermissionModesForAgent,
    handoffSessionToBotParametersSchema,
    isVoicePermissionModeForAgent,
    listBotsParametersSchema,
    resolveBotAskDecisionAnswers,
    resolveVoicePermissionAgent,
} from './voiceToolContracts';

describe('voice permission mode contracts', () => {
    it('resolves unknown or missing flavors to Claude', () => {
        expect(resolveVoicePermissionAgent(undefined)).toBe('claude');
        expect(resolveVoicePermissionAgent(null)).toBe('claude');
        expect(resolveVoicePermissionAgent('claude')).toBe('claude');
        expect(resolveVoicePermissionAgent('unknown')).toBe('claude');
    });

    it('returns agent-specific permission modes', () => {
        expect(getVoicePermissionModesForAgent('claude')).toEqual(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
        expect(getVoicePermissionModesForAgent('codex')).toEqual(['default', 'read-only', 'on-failure', 'full-auto']);
        expect(getVoicePermissionModesForAgent('gemini')).toEqual(['default', 'auto_edit', 'plan', 'yolo']);
        expect(getVoicePermissionModesForAgent('qoder')).toEqual(['default', 'acceptEdits', 'auto', 'yolo']);
    });

    it('validates modes against the active agent only', () => {
        expect(isVoicePermissionModeForAgent('claude', 'bypassPermissions')).toBe(true);
        expect(isVoicePermissionModeForAgent('claude', 'yolo')).toBe(false);
        expect(isVoicePermissionModeForAgent('codex', 'full-auto')).toBe(true);
        expect(isVoicePermissionModeForAgent('codex', 'acceptEdits')).toBe(false);
        expect(isVoicePermissionModeForAgent('gemini', 'auto_edit')).toBe(true);
        expect(isVoicePermissionModeForAgent('gemini', 'read-only')).toBe(false);
        expect(isVoicePermissionModeForAgent('qoder', 'dontAsk')).toBe(false);
        expect(isVoicePermissionModeForAgent('qoder', 'plan')).toBe(false);
    });
});

describe('bot voice tool contracts', () => {
    it('validates listBots, handoffSessionToBot, and answerBotAsk schemas', () => {
        expect(listBotsParametersSchema.safeParse({}).success).toBe(true);
        expect(listBotsParametersSchema.safeParse({ refresh: false }).success).toBe(true);

        expect(handoffSessionToBotParametersSchema.safeParse({ action: 'manage', botId: 'dev-lead' }).success).toBe(true);
        expect(handoffSessionToBotParametersSchema.safeParse({ action: 'invalid' }).success).toBe(false);

        expect(answerBotAskParametersSchema.safeParse({ useRecommended: true }).success).toBe(true);
        expect(answerBotAskParametersSchema.safeParse({ decision: '第二个', note: '先灰度发布' }).success).toBe(true);
    });

    it('resolves recommended, numeric, Chinese ordinal, label, and custom spoken decisions', () => {
        const questions = [
            {
                id: 'q1',
                question: 'Which rollout plan?',
                options: [
                    { id: 'opt-canary', label: 'Canary 10%' },
                    { id: 'opt-full', label: 'Full deploy', recommended: true },
                    { id: 'opt-hold', label: 'Hold off' },
                ],
            },
        ];

        expect(resolveBotAskDecisionAnswers(questions, { useRecommended: true })).toEqual({
            answers: [{ questionId: 'q1', selectedOptionIds: ['opt-full'] }],
            summary: 'Full deploy',
        });

        expect(resolveBotAskDecisionAnswers(questions, { decision: '1' })).toEqual({
            answers: [{ questionId: 'q1', selectedOptionIds: ['opt-canary'] }],
            summary: 'Canary 10%',
        });

        expect(resolveBotAskDecisionAnswers(questions, { decision: '第三个' })).toEqual({
            answers: [{ questionId: 'q1', selectedOptionIds: ['opt-hold'] }],
            summary: 'Hold off',
        });

        expect(resolveBotAskDecisionAnswers(questions, { decision: 'full deploy' })).toEqual({
            answers: [{ questionId: 'q1', selectedOptionIds: ['opt-full'] }],
            summary: 'Full deploy',
        });

        expect(resolveBotAskDecisionAnswers(questions, { decision: '先只跑单测不上线', note: '明天再说' })).toEqual({
            answers: [{ questionId: 'q1', selectedOptionIds: [], customText: '先只跑单测不上线' }],
            summary: '先只跑单测不上线',
            note: '明天再说',
        });
    });
});
