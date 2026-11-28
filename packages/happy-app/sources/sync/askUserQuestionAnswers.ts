/**
 * Pure helpers for answering an `AskUserQuestion` call, shared by the answer panel that docks
 * over the composer and its tests. Kept free of React / react-native imports.
 */

export interface AskQuestionOption {
    label: string;
    description?: string;
    markdown?: string;
}

export interface AskQuestion {
    id?: string;
    question: string;
    header: string;
    options: AskQuestionOption[];
    multiSelect: boolean;
    isOther?: boolean;
    isSecret?: boolean;
}

/** Read the questions out of a raw tool input; anything malformed is dropped. */
export function parseAskQuestions(input: unknown): AskQuestion[] {
    const raw = (input as { questions?: unknown } | null | undefined)?.questions;
    if (!Array.isArray(raw)) return [];
    const questions: AskQuestion[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const q = entry as Record<string, unknown>;
        if (typeof q.question !== 'string') continue;
        const options: AskQuestionOption[] = Array.isArray(q.options)
            ? q.options
                .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && typeof (o as any).label === 'string')
                .map((o) => ({
                    label: o.label as string,
                    ...(typeof o.description === 'string' ? { description: o.description } : {}),
                    ...(typeof o.markdown === 'string' ? { markdown: o.markdown } : {}),
                }))
            : [];
        questions.push({
            ...(typeof q.id === 'string' ? { id: q.id } : {}),
            question: q.question,
            header: typeof q.header === 'string' ? q.header : '',
            options,
            multiSelect: q.multiSelect === true,
            ...(typeof q.isOther === 'boolean' ? { isOther: q.isOther } : {}),
            ...(q.isSecret === true ? { isSecret: true } : {}),
        });
    }
    return questions;
}

/** "Other" is stored as the option index one past the last real option. */
export function otherIndexOf(question: AskQuestion): number {
    return question.options.length;
}

/** Whether the question offers a free-text answer (always, when it has no options at all). */
export function hasFreeText(question: AskQuestion): boolean {
    return question.options.length === 0 || question.isOther !== false;
}

const RECOMMENDED_SUFFIX = /\s*[(（]\s*(recommended|推荐|推薦)\s*[)）]\s*$/i;

/** Splits a trailing "(Recommended)" marker off an option label, so it can render as a tag. */
export function splitRecommended(label: string): { label: string; recommended: boolean } {
    if (!RECOMMENDED_SUFFIX.test(label)) return { label, recommended: false };
    const stripped = label.replace(RECOMMENDED_SUFFIX, '');
    return stripped ? { label: stripped, recommended: true } : { label, recommended: false };
}

/** The answer string for one question, or null while it is unanswered. */
export function answerFor(
    question: AskQuestion,
    selected: ReadonlySet<number> | undefined,
    otherText: string | undefined,
): string | null {
    const text = otherText?.trim() ?? '';
    if (question.options.length === 0) {
        return text || null;
    }
    if (!selected || selected.size === 0) return null;
    const otherIndex = otherIndexOf(question);
    const labels = Array.from(selected)
        .filter((index) => index !== otherIndex)
        .sort((a, b) => a - b)
        .map((index) => question.options[index]?.label)
        .filter((label): label is string => !!label);
    if (selected.has(otherIndex)) {
        if (!text) return null;
        labels.push(text);
    }
    return labels.length > 0 ? labels.join(', ') : null;
}

/**
 * Every question's answer, keyed the way the agents look them up (Codex by stable id, Claude by
 * the question text). Questions in `skipped` that were left unanswered are left out. Null if any
 * other question is still unanswered.
 */
export function buildAnswers(
    questions: AskQuestion[],
    selections: ReadonlyMap<number, ReadonlySet<number>>,
    otherTexts: ReadonlyMap<number, string>,
    skipped: ReadonlySet<number> = new Set(),
): Record<string, string> | null {
    const answers: Record<string, string> = {};
    for (let i = 0; i < questions.length; i++) {
        const answer = answerFor(questions[i], selections.get(i), otherTexts.get(i));
        if (answer === null) {
            if (skipped.has(i)) continue;
            return null;
        }
        answers[questions[i].id || questions[i].question] = answer;
    }
    return answers;
}

/** Index of the first question neither answered nor skipped, or -1 when there is none. */
export function firstUnanswered(
    questions: AskQuestion[],
    selections: ReadonlyMap<number, ReadonlySet<number>>,
    otherTexts: ReadonlyMap<number, string>,
    skipped: ReadonlySet<number> = new Set(),
): number {
    return questions.findIndex((q, i) => !skipped.has(i) && answerFor(q, selections.get(i), otherTexts.get(i)) === null);
}

function answersOf(value: unknown): Record<string, string> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const answers = (value as { answers?: unknown }).answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
    const entries = Object.entries(answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    return Object.fromEntries(entries);
}

function answersOfJson(text: unknown): Record<string, string> | null {
    if (typeof text !== 'string' || !text.trim().startsWith('{')) return null;
    try {
        return answersOf(JSON.parse(text));
    } catch {
        return null;
    }
}

/**
 * The answers an `AskUserQuestion` result carries. Claude's result is `{ answers }`; agents that
 * reach the question through Happy's MCP tool (DeepSeek, Qoder, …) get the same object back as
 * JSON text, so their result is an MCP `{ content: [{ type: 'text', text }] }` (or that text alone).
 */
export function answersFromResult(result: unknown): Record<string, string> | null {
    const direct = answersOf(result) ?? answersOfJson(result);
    if (direct) return direct;
    const content = Array.isArray(result) ? result : (result as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) return answersOfJson(content);
    for (const item of content) {
        const found = answersOfJson((item as { text?: unknown } | null)?.text);
        if (found) return found;
    }
    return null;
}
