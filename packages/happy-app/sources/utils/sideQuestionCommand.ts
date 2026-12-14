import type { SessionCapabilities, SideQuestionMode } from 'happy-wire';

const SIDE_QUESTION_COMMAND_PATTERN = /^\/(btw|side)(?:\s+([\s\S]*))?$/i;

export const SIDE_QUESTION_COMMAND_NAMES = new Set(['btw', 'side']);

export type ParsedSideQuestionCommand =
    | {
        isSideCommand: true;
        command: 'btw' | 'side';
        question: string;
    }
    | {
        isSideCommand: false;
    };

/**
 * Parses `/btw`, `/btw <question>`, `/side`, or `/side <question>` (case-insensitive).
 * Does not match unrelated commands such as `/sidebar` or `/btwtest`.
 */
export function parseSideQuestionCommand(text: string): ParsedSideQuestionCommand {
    const trimmed = text.trim();
    const match = trimmed.match(SIDE_QUESTION_COMMAND_PATTERN);
    if (!match) {
        return { isSideCommand: false };
    }
    const command = match[1].toLowerCase() as 'btw' | 'side';
    const question = (match[2] ?? '').trim();
    return {
        isSideCommand: true,
        command,
        question,
    };
}

export function isSideQuestionCommandName(command: string): boolean {
    return SIDE_QUESTION_COMMAND_NAMES.has(command.trim().toLowerCase());
}

/**
 * Strict capability gate: only sessions explicitly declaring `supportsSideQuestion === true`
 * may expose and run native `/btw` (`/side`) side questions.
 */
export function canUseSideQuestion(capabilities: SessionCapabilities | null | undefined): boolean {
    return capabilities?.supportsSideQuestion === true;
}

export function getSideQuestionMode(capabilities: SessionCapabilities | null | undefined): SideQuestionMode | undefined {
    return capabilities?.supportsSideQuestion === true ? capabilities.sideQuestionMode : undefined;
}

export type SideQuestionInputDecision =
    | { kind: 'pass' }
    | { kind: 'unsupported'; command: 'btw' | 'side' }
    | { kind: 'attachments_not_supported'; command: 'btw' | 'side' }
    | { kind: 'open'; command: 'btw' | 'side'; question: string };

/**
 * Evaluates composer submission before sending to the main conversation:
 * - Non-`/btw`/`/side` text passes through untouched.
 * - Unsupported sessions intercept gently (never leak `/btw` into main context).
 * - Attachments/images are rejected (plain text only).
 * - Supported plain-text `/btw` or `/side` opens the isolated side-question overlay.
 */
export function evaluateSideQuestionInput(params: {
    text: string;
    hasAttachments: boolean;
    capabilities: SessionCapabilities | null | undefined;
}): SideQuestionInputDecision {
    const parsed = parseSideQuestionCommand(params.text);
    if (!parsed.isSideCommand) {
        return { kind: 'pass' };
    }
    if (!canUseSideQuestion(params.capabilities)) {
        return { kind: 'unsupported', command: parsed.command };
    }
    if (params.hasAttachments) {
        return { kind: 'attachments_not_supported', command: parsed.command };
    }
    return {
        kind: 'open',
        command: parsed.command,
        question: parsed.question,
    };
}
