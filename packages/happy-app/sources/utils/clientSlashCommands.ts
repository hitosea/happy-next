import {
    buildModelMode,
    findAgentModel,
    formatModelNameLabel,
    formatReasoningEffortLabel,
    isPermissionModeForAgent,
    MODEL_MODE_DEFAULT,
    parseModelMode,
    sortEffortsStrongestFirst,
    type AgentModel,
    type AgentModelEffort,
    type PermissionMode,
    type PermissionModeAgent,
} from 'happy-wire';
import type { Metadata, Session } from '@/sync/storageTypes';

export type ClientSlashCommandName =
    | 'duplicate'
    | 'fork'
    | 'rename'
    | 'plan'
    | 'default'
    | 'model'
    | 'effort'
    | 'resume'
    | 'sessions'
    | 'context';

export interface ParsedClientSlashCommand {
    name: ClientSlashCommandName;
    rawName: string;
    arg: string;
    hasArg: boolean;
}

export interface ClientBuiltInCommandDescriptor {
    command: ClientSlashCommandName;
    description: string;
    descriptionKey?: string;
    argumentHint?: string;
    supportsArguments?: boolean;
    scope: 'SYSTEM';
    kind: 'command';
}

export type SelectedSlashSkillBypass = {
    command: string;
} | null;

export type ModelMatchResult =
    | { status: 'matched'; isDefault: true; model: null }
    | { status: 'matched'; isDefault: false; model: AgentModel }
    | { status: 'ambiguous'; candidates: AgentModel[] }
    | { status: 'not_found' };

export type EffortMatchResult =
    | { status: 'matched'; effort: AgentModelEffort }
    | { status: 'ambiguous'; candidates: AgentModelEffort[] }
    | { status: 'not_found' };

export type ClientSlashCommandExecutionResult =
    | { handled: false }
    | { handled: true; clearDraft: boolean }
    | { handled: true; clearDraft: false; forwardMessage: string };

const CLIENT_COMMAND_NAMES = new Set<string>([
    'duplicate',
    'fork',
    'rename',
    'plan',
    'default',
    'model',
    'effort',
    'resume',
    'sessions',
    'context',
]);

const FORKABLE_FLAVORS = new Set<string>([
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'deepseek',
    'qoder',
    'qodercn',
]);

const withoutDate = (model: string) => model.replace(/-\d{8}$/, '');
const compactToken = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
const splitTokens = (value: string) => value.toLowerCase().split(/[\s\-_.:/]+/).filter(Boolean);

/**
 * Parse a user message into a known client-handled slash command, if applicable.
 * Requires whitespace or end-of-string immediately after the command token so `/planner`
 * is never mistaken for `/plan`.
 */
export function parseClientSlashCommand(text: string): ParsedClientSlashCommand | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) return null;

    const match = trimmed.match(/^\/([a-z0-9_-]+)(?:[\s]+([\s\S]*))?$/i);
    if (!match) return null;

    const rawName = match[1];
    const name = rawName.toLowerCase();
    if (!CLIENT_COMMAND_NAMES.has(name)) {
        return null;
    }

    const arg = (match[2] ?? '').trim();
    return {
        name: name as ClientSlashCommandName,
        rawName,
        arg,
        hasArg: arg.length > 0,
    };
}

/**
 * Normalize a session flavor string into a `happy-wire` PermissionModeAgent key.
 */
export function normalizePermissionModeAgent(flavor: string | null | undefined): PermissionModeAgent {
    const normalized = flavor?.trim().toLowerCase();
    if (normalized === 'qodercn') return 'qoder';
    if (
        normalized === 'codex'
        || normalized === 'gemini'
        || normalized === 'antigravity'
        || normalized === 'deepseek'
        || normalized === 'qoder'
    ) {
        return normalized;
    }
    return 'claude';
}

/**
 * Dynamically check whether an agent supports `plan` permission mode according to `happy-wire`.
 * True for Claude, Gemini, Antigravity, DeepSeek; false for Codex, Qoder, Qoder CN.
 */
export function supportsPlanSlashCommand(flavor: string | null | undefined): boolean {
    return isPermissionModeForAgent(normalizePermissionModeAgent(flavor), 'plan');
}

/**
 * Whether a session's metadata belongs to an agent that supports `/fork` and `/duplicate`.
 * Covers all 7 agents (Claude, Codex, Gemini, Antigravity, DeepSeek, Qoder, Qoder CN),
 * checking both native session IDs and flavor fallbacks.
 */
export function isForkableSessionMetadata(metadata: Metadata | null | undefined): boolean {
    if (!metadata) return false;
    const flavor = metadata.flavor?.trim().toLowerCase();
    return Boolean(
        metadata.claudeSessionId
        || metadata.codexSessionId
        || metadata.qoderSessionId
        || metadata.antigravitySessionId
        || metadata.deepseekSessionId
        || (flavor && FORKABLE_FLAVORS.has(flavor))
    );
}

/**
 * Merge live machine models (from `useAgentModels`) with session-reported metadata models,
 * mirroring `AgentInput`'s model resolution.
 */
export function resolveSessionPickerModels(
    metadata: Metadata | null | undefined,
    explicitModels?: readonly AgentModel[],
): AgentModel[] {
    if (explicitModels?.length) {
        const sessionModels = new Map((metadata?.models ?? []).map((model) => [model.code, model]));
        return explicitModels.map((model) => ({
            ...sessionModels.get(model.code),
            ...model,
            group: model.group,
        }));
    }
    return metadata?.models ? [...metadata.models] : [];
}

/**
 * Resolve the effective model and available reasoning efforts for a session.
 */
export function resolveSessionEffortState(
    session: Pick<Session, 'metadata' | 'modelMode'> | null | undefined,
    explicitModels?: readonly AgentModel[],
): {
    flavor: string;
    isQoder: boolean;
    pickerModels: AgentModel[];
    selection: ReturnType<typeof parseModelMode>;
    effectiveModelCode: string | null;
    matchedModel: AgentModel | undefined;
    efforts: AgentModelEffort[];
} {
    const metadata = session?.metadata;
    const flavor = metadata?.flavor ?? 'claude';
    const isQoder = flavor === 'qoder' || flavor === 'qodercn';
    const pickerModels = resolveSessionPickerModels(metadata, explicitModels);
    const rawModelMode = session?.modelMode || MODEL_MODE_DEFAULT;
    const selectedModelMode = isQoder && rawModelMode === MODEL_MODE_DEFAULT
        ? (metadata?.currentModelCode
            ? buildModelMode(metadata.currentModelCode, metadata.currentThoughtLevelCode)
            : pickerModels[0]?.code ?? MODEL_MODE_DEFAULT)
        : rawModelMode;

    const selection = parseModelMode(selectedModelMode, flavor === 'qodercn' ? 'qoder' : flavor);
    const effectiveModelCode = selection.model
        ?? metadata?.currentModelCode
        ?? metadata?.model
        ?? null;
    const matchedModel = findAgentModel(pickerModels, effectiveModelCode);

    const rawEfforts = matchedModel?.efforts?.length
        ? matchedModel.efforts
        : (effectiveModelCode && effectiveModelCode === metadata?.currentModelCode && metadata?.thoughtLevels?.length)
            ? metadata.thoughtLevels
            : (!effectiveModelCode && metadata?.thoughtLevels?.length)
                ? metadata.thoughtLevels
                : [];

    return {
        flavor,
        isQoder,
        pickerModels,
        selection,
        effectiveModelCode,
        matchedModel,
        efforts: sortEffortsStrongestFirst(rawEfforts),
    };
}

/**
 * `/effort` is only exposed when the currently active/selected model declares `efforts` metadata.
 */
export function supportsEffortSlashCommand(
    session: Pick<Session, 'metadata' | 'modelMode'> | null | undefined,
    explicitModels?: readonly AgentModel[],
): boolean {
    return resolveSessionEffortState(session, explicitModels).efforts.length > 0;
}

/**
 * Build the list of client built-in slash commands to inject into autocomplete for a session.
 */
export function getClientBuiltInCommands(
    session: Pick<Session, 'metadata' | 'modelMode'> | null | undefined,
    explicitModels?: readonly AgentModel[],
): ClientBuiltInCommandDescriptor[] {
    const metadata = session?.metadata;
    const commands: ClientBuiltInCommandDescriptor[] = [
        { command: 'rename', description: 'Rename this session', argumentHint: '[title]', supportsArguments: true, scope: 'SYSTEM', kind: 'command' },
        { command: 'default', description: 'Switch permission mode to default', scope: 'SYSTEM', kind: 'command' },
        { command: 'model', description: 'Switch model or open model picker', argumentHint: '[name]', supportsArguments: true, scope: 'SYSTEM', kind: 'command' },
        { command: 'resume', description: 'Browse and resume session history', argumentHint: '[search]', supportsArguments: true, scope: 'SYSTEM', kind: 'command' },
        { command: 'sessions', description: 'Browse and resume session history (alias of /resume)', argumentHint: '[search]', supportsArguments: true, scope: 'SYSTEM', kind: 'command' },
        { command: 'context', description: 'Inspect local context window usage and model state', supportsArguments: false, scope: 'SYSTEM', kind: 'command' },
    ];

    if (isForkableSessionMetadata(metadata)) {
        commands.push(
            { command: 'duplicate', description: 'Duplicate conversation from a specific point', supportsArguments: false, scope: 'SYSTEM', kind: 'command' },
            { command: 'fork', description: 'Fork conversation from the latest reply', supportsArguments: false, scope: 'SYSTEM', kind: 'command' },
        );
    }

    if (supportsPlanSlashCommand(metadata?.flavor)) {
        commands.push({
            command: 'plan',
            description: 'Enter plan mode (/plan [prompt] or /plan off)',
            argumentHint: '[prompt]',
            supportsArguments: true,
            scope: 'SYSTEM',
            kind: 'command',
        });
    }

    if (supportsEffortSlashCommand(session, explicitModels)) {
        commands.push({
            command: 'effort',
            description: 'Set reasoning effort or open picker',
            argumentHint: '[level]',
            supportsArguments: true,
            scope: 'SYSTEM',
            kind: 'command',
        });
    }

    return commands;
}

// ─── Same-name Skill Protection ─────────────────────────────────────────────

export function isNonBuiltInSlashSkill(item: {
    scope?: string;
    kind?: string;
    bypassClientSlashCommand?: boolean;
}): boolean {
    return Boolean(
        item.bypassClientSlashCommand
        || item.kind === 'skill'
        || (item.scope !== undefined && item.scope !== 'SYSTEM')
    );
}

export function updateSkillBypassOnSuggestionSelect(suggestion: {
    text: string;
    bypassClientSlashCommand?: boolean;
    kind?: string;
    scope?: string;
}): SelectedSlashSkillBypass {
    if (!suggestion.text.startsWith('/')) {
        return null;
    }
    if (!isNonBuiltInSlashSkill(suggestion)) {
        return null;
    }
    const token = suggestion.text.slice(1).trim().split(/\s+/)[0]?.toLowerCase();
    return token ? { command: token } : null;
}

export function reconcileSkillBypassOnTextChange(
    current: SelectedSlashSkillBypass,
    nextText: string,
): SelectedSlashSkillBypass {
    if (!current) return null;
    const trimmedStart = nextText.trimStart();
    if (!trimmedStart.startsWith('/')) return null;
    const match = trimmedStart.match(/^\/([^\s]+)/);
    if (!match) return null;
    return match[1].toLowerCase() === current.command ? current : null;
}

export function shouldBypassClientSlashCommand(
    text: string,
    bypass: SelectedSlashSkillBypass,
): boolean {
    if (!bypass) return false;
    const trimmed = text.trim();
    const match = trimmed.match(/^\/([^\s]+)/);
    if (!match) return false;
    return match[1].toLowerCase() === bypass.command;
}

// ─── Model & Effort Fuzzy Matching ──────────────────────────────────────────

export function matchAgentModel(
    models: readonly AgentModel[],
    query: string,
    options?: { allowCliDefault?: boolean },
): ModelMatchResult {
    const q = query.trim().toLowerCase();
    if (!q) return { status: 'not_found' };

    const cq = compactToken(q);
    const qTokens = splitTokens(q);

    // Tier 1: Exact match on code, undated code, or display name
    const exact = models.filter((model) => {
        const code = model.code.toLowerCase();
        const undated = withoutDate(code);
        const value = model.value.toLowerCase();
        return code === q || undated === q || value === q;
    });
    if (exact.length === 1) return { status: 'matched', isDefault: false, model: exact[0] };
    if (exact.length > 1) return { status: 'ambiguous', candidates: exact };

    // CLI-configured default alias (only when no listed model matched exact name)
    if (options?.allowCliDefault !== false && (q === MODEL_MODE_DEFAULT || q === 'cli')) {
        return { status: 'matched', isDefault: true, model: null };
    }

    // Tier 2: Compact alphanumeric exact match (e.g. "sonnet46" -> "Sonnet 4.6", "gpt54" -> "GPT-5.4")
    if (cq) {
        const compactExact = models.filter((model) =>
            compactToken(model.code) === cq
            || compactToken(withoutDate(model.code)) === cq
            || compactToken(model.value) === cq
        );
        if (compactExact.length === 1) return { status: 'matched', isDefault: false, model: compactExact[0] };
        if (compactExact.length > 1) return { status: 'ambiguous', candidates: compactExact };
    }

    // Tier 3: Prefix match on code or display name
    const prefix = models.filter((model) =>
        model.code.toLowerCase().startsWith(q)
        || model.value.toLowerCase().startsWith(q)
    );
    if (prefix.length === 1) return { status: 'matched', isDefault: false, model: prefix[0] };
    if (prefix.length > 1) return { status: 'ambiguous', candidates: prefix };

    // Tier 4: Every query token matches a token prefix in code or display name
    if (qTokens.length > 0) {
        const tokenMatches = models.filter((model) => {
            const candidateTokens = [...splitTokens(model.code), ...splitTokens(model.value)];
            return qTokens.every((qt) => candidateTokens.some((ct) => ct.startsWith(qt)));
        });
        if (tokenMatches.length === 1) return { status: 'matched', isDefault: false, model: tokenMatches[0] };
        if (tokenMatches.length > 1) return { status: 'ambiguous', candidates: tokenMatches };
    }

    // Tier 5: Substring match on code, display name, or compact form
    const substring = models.filter((model) =>
        model.code.toLowerCase().includes(q)
        || model.value.toLowerCase().includes(q)
        || (cq.length > 0 && (compactToken(model.code).includes(cq) || compactToken(model.value).includes(cq)))
    );
    if (substring.length === 1) return { status: 'matched', isDefault: false, model: substring[0] };
    if (substring.length > 1) return { status: 'ambiguous', candidates: substring };

    return { status: 'not_found' };
}

function takesContextWindow(model: AgentModel, tokens: number): boolean {
    return Boolean(
        model.contextWindows?.includes(tokens)
        || (model.contextWindowRange && tokens >= model.contextWindowRange.min && tokens <= model.contextWindowRange.max)
    );
}

/**
 * Build the next modelMode string when switching to `target`, preserving compatible effort
 * and context window settings just like `AgentInput`'s picker does.
 */
export function buildNextModelModeForTarget(
    target: AgentModel,
    currentModelMode: string,
    flavor: string | null | undefined,
    rememberedModelMode?: string,
    reportedContextWindow?: number | null,
): string {
    const normalizedFlavor = flavor === 'qodercn' ? 'qoder' : flavor;
    const selection = parseModelMode(currentModelMode || MODEL_MODE_DEFAULT, normalizedFlavor);
    const efforts = target.efforts?.map((e) => e.code) ?? [];
    const remembered = !selection.model && rememberedModelMode
        ? parseModelMode(rememberedModelMode, normalizedFlavor)
        : null;
    const previous = remembered
        ? { ...remembered, contextWindow: reportedContextWindow ? null : remembered.contextWindow }
        : selection;

    const effort = previous.reasoningEffort && efforts.includes(previous.reasoningEffort)
        ? previous.reasoningEffort
        : target.defaultEffort ?? (efforts.includes('medium') ? 'medium' : efforts[0]);
    const contextWindow = previous.contextWindow && takesContextWindow(target, previous.contextWindow)
        ? previous.contextWindow
        : null;

    return buildModelMode(target.code, effort, contextWindow);
}

export function matchReasoningEffort(
    efforts: readonly AgentModelEffort[],
    query: string,
): EffortMatchResult {
    const q = query.trim().toLowerCase();
    if (!q || efforts.length === 0) return { status: 'not_found' };

    const labelsOf = (effort: AgentModelEffort): string[] => {
        const formatted = formatReasoningEffortLabel(effort.code);
        return [effort.code, effort.value, formatted]
            .filter((v): v is string => Boolean(v))
            .map((v) => v.toLowerCase());
    };

    const exact = efforts.filter((effort) => labelsOf(effort).some((label) => label === q));
    if (exact.length === 1) return { status: 'matched', effort: exact[0] };
    if (exact.length > 1) return { status: 'ambiguous', candidates: exact };

    const prefix = efforts.filter((effort) => labelsOf(effort).some((label) => label.startsWith(q)));
    if (prefix.length === 1) return { status: 'matched', effort: prefix[0] };
    if (prefix.length > 1) return { status: 'ambiguous', candidates: prefix };

    const substring = efforts.filter((effort) => labelsOf(effort).some((label) => label.includes(q)));
    if (substring.length === 1) return { status: 'matched', effort: substring[0] };
    if (substring.length > 1) return { status: 'ambiguous', candidates: substring };

    return { status: 'not_found' };
}

// ─── Execution Dispatcher ───────────────────────────────────────────────────

export interface ClientSlashCommandStrings {
    errorTitle: string;
    forkExtraArgs: string;
    forkBusy: string;
    forkNoHistory: string;
    renameUnavailable: string;
    renameFailed: string;
    renamed: (title: string) => string;
    planSwitched: string;
    defaultSwitched: string;
    modelSwitched: (label: string) => string;
    modelSwitchedDefault: string;
    modelAmbiguous: (query: string, options: string) => string;
    modelNotFound: (query: string, options?: string) => string;
    modelListUnavailable: string;
    effortSwitched: (label: string) => string;
    effortUnsupported: string;
    effortSelectModelFirst: string;
    effortAmbiguous: (query: string, options: string) => string;
    effortNotFound: (query: string, options: string) => string;
}

export interface ClientSlashCommandContext {
    text: string;
    session: Session;
    messagesLoaded: boolean;
    messageCount: number;
    isTurnRunning: boolean;
    isForking: boolean;
    canFork: boolean;
    agentModels?: readonly AgentModel[];
    rememberedModelMode?: string;
    reportedContextWindow?: number | null;
    skillBypass: SelectedSlashSkillBypass;
    strings: ClientSlashCommandStrings;
    onOpenDuplicateSheet: () => void | Promise<void>;
    onForkLatest: () => void | Promise<void>;
    onOpenRenameModal: () => void | Promise<void>;
    onRenameSession: (title: string) => Promise<void>;
    onUpdatePermissionMode: (mode: PermissionMode) => void;
    onUpdateModelMode: (mode: string) => void;
    onOpenModelPicker: () => void;
    onOpenHistory?: (params: { search?: string }) => void;
    onOpenContextDiagnostics?: () => void;
    onRefreshModels?: () => void;
    onAlert: (title: string, message: string) => void;
    onToast: (message: string) => void;
}

function formatModelCandidates(models: readonly AgentModel[], limit = 6): string {
    const shown = models.slice(0, limit).map((m) =>
        m.value.toLowerCase() === m.code.toLowerCase() ? m.code : `${m.value} (${m.code})`
    );
    return models.length > limit ? `${shown.join(', ')}…` : shown.join(', ');
}

function formatEffortCandidates(efforts: readonly AgentModelEffort[]): string {
    return efforts
        .map((e) => e.code)
        .join(', ');
}

/**
 * Execute client-handled slash commands locally before message dispatch.
 *
 * Returns:
 * - `{ handled: false }` when the message should go through the normal send flow unchanged
 * - `{ handled: true, clearDraft }` when handled locally (clearDraft=false preserves user input on validation errors)
 * - `{ handled: true, clearDraft: false, forwardMessage }` when mode was changed and `forwardMessage` should be sent now
 */
export async function executeClientSlashCommand(
    ctx: ClientSlashCommandContext,
): Promise<ClientSlashCommandExecutionResult> {
    if (shouldBypassClientSlashCommand(ctx.text, ctx.skillBypass)) {
        return { handled: false };
    }

    const parsed = parseClientSlashCommand(ctx.text);
    if (!parsed) {
        return { handled: false };
    }

    const { session, strings } = ctx;
    const flavor = session.metadata?.flavor;

    switch (parsed.name) {
        case 'duplicate': {
            if (parsed.hasArg) {
                return { handled: false };
            }
            void ctx.onOpenDuplicateSheet();
            return { handled: true, clearDraft: true };
        }

        case 'fork': {
            if (parsed.hasArg) {
                ctx.onAlert(strings.errorTitle, strings.forkExtraArgs);
                return { handled: true, clearDraft: false };
            }
            if (ctx.isTurnRunning || ctx.isForking) {
                ctx.onAlert(strings.errorTitle, strings.forkBusy);
                return { handled: true, clearDraft: false };
            }
            if (!ctx.canFork || (ctx.messagesLoaded && ctx.messageCount === 0)) {
                ctx.onAlert(strings.errorTitle, strings.forkNoHistory);
                return { handled: true, clearDraft: false };
            }
            void ctx.onForkLatest();
            return { handled: true, clearDraft: true };
        }

        case 'rename': {
            if (!session.metadata) {
                ctx.onAlert(strings.errorTitle, strings.renameUnavailable);
                return { handled: true, clearDraft: false };
            }
            if (!parsed.hasArg) {
                void ctx.onOpenRenameModal();
                return { handled: true, clearDraft: true };
            }
            try {
                await ctx.onRenameSession(parsed.arg);
                ctx.onToast(strings.renamed(parsed.arg));
                return { handled: true, clearDraft: true };
            } catch (error) {
                const detail = error instanceof Error && error.message ? error.message : strings.renameFailed;
                ctx.onAlert(strings.errorTitle, detail);
                return { handled: true, clearDraft: false };
            }
        }

        case 'plan': {
            if (!supportsPlanSlashCommand(flavor)) {
                return { handled: false };
            }
            if (!parsed.hasArg) {
                ctx.onUpdatePermissionMode('plan');
                ctx.onToast(strings.planSwitched);
                return { handled: true, clearDraft: true };
            }
            if (parsed.arg.toLowerCase() === 'off') {
                ctx.onUpdatePermissionMode('default');
                ctx.onToast(strings.defaultSwitched);
                return { handled: true, clearDraft: true };
            }
            ctx.onUpdatePermissionMode('plan');
            return { handled: true, clearDraft: false, forwardMessage: parsed.arg };
        }

        case 'default': {
            ctx.onUpdatePermissionMode('default');
            if (!parsed.hasArg) {
                ctx.onToast(strings.defaultSwitched);
                return { handled: true, clearDraft: true };
            }
            return { handled: true, clearDraft: false, forwardMessage: parsed.arg };
        }

        case 'model': {
            if (!parsed.hasArg) {
                ctx.onOpenModelPicker();
                return { handled: true, clearDraft: true };
            }

            const isQoder = flavor === 'qoder' || flavor === 'qodercn';
            const pickerModels = resolveSessionPickerModels(session.metadata, ctx.agentModels);
            const result = matchAgentModel(pickerModels, parsed.arg, { allowCliDefault: !isQoder });

            if (result.status === 'matched') {
                if (result.isDefault) {
                    ctx.onUpdateModelMode(MODEL_MODE_DEFAULT);
                    ctx.onToast(strings.modelSwitchedDefault);
                    return { handled: true, clearDraft: true };
                }
                const nextMode = buildNextModelModeForTarget(
                    result.model,
                    session.modelMode || MODEL_MODE_DEFAULT,
                    flavor,
                    ctx.rememberedModelMode,
                    ctx.reportedContextWindow,
                );
                ctx.onUpdateModelMode(nextMode);
                const label = formatModelNameLabel(result.model.code, pickerModels) ?? result.model.value;
                ctx.onToast(strings.modelSwitched(label));
                return { handled: true, clearDraft: true };
            }

            if (result.status === 'ambiguous') {
                ctx.onAlert(strings.errorTitle, strings.modelAmbiguous(parsed.arg, formatModelCandidates(result.candidates)));
                return { handled: true, clearDraft: false };
            }

            if (pickerModels.length === 0) {
                ctx.onRefreshModels?.();
                ctx.onAlert(strings.errorTitle, strings.modelListUnavailable);
                return { handled: true, clearDraft: false };
            }

            ctx.onAlert(strings.errorTitle, strings.modelNotFound(parsed.arg, formatModelCandidates(pickerModels)));
            return { handled: true, clearDraft: false };
        }

        case 'effort': {
            const effortState = resolveSessionEffortState(session, ctx.agentModels);
            if (!parsed.hasArg) {
                if (effortState.efforts.length === 0) {
                    // If the agent itself has models with efforts but no model is selected/reported yet,
                    // opening the picker lets the user choose a model + effort; otherwise inform clearly.
                    const anyModelHasEfforts = effortState.pickerModels.some((m) => (m.efforts?.length ?? 0) > 0);
                    if (!effortState.effectiveModelCode && anyModelHasEfforts) {
                        ctx.onOpenModelPicker();
                        return { handled: true, clearDraft: true };
                    }
                    ctx.onAlert(strings.errorTitle, strings.effortUnsupported);
                    return { handled: true, clearDraft: false };
                }
                ctx.onOpenModelPicker();
                return { handled: true, clearDraft: true };
            }

            if (effortState.efforts.length === 0) {
                const anyModelHasEfforts = effortState.pickerModels.some((m) => (m.efforts?.length ?? 0) > 0);
                ctx.onAlert(
                    strings.errorTitle,
                    !effortState.effectiveModelCode && anyModelHasEfforts
                        ? strings.effortSelectModelFirst
                        : strings.effortUnsupported,
                );
                return { handled: true, clearDraft: false };
            }

            if (!effortState.effectiveModelCode) {
                ctx.onAlert(strings.errorTitle, strings.effortSelectModelFirst);
                return { handled: true, clearDraft: false };
            }

            const result = matchReasoningEffort(effortState.efforts, parsed.arg);
            if (result.status === 'matched') {
                const targetModelCode = effortState.matchedModel?.code ?? effortState.effectiveModelCode;
                const nextMode = buildModelMode(
                    targetModelCode,
                    result.effort.code,
                    effortState.selection.contextWindow,
                );
                ctx.onUpdateModelMode(nextMode);
                const label = formatReasoningEffortLabel(result.effort.code) ?? result.effort.value ?? result.effort.code;
                ctx.onToast(strings.effortSwitched(label));
                return { handled: true, clearDraft: true };
            }

            const optionsText = formatEffortCandidates(
                result.status === 'ambiguous' ? result.candidates : effortState.efforts,
            );
            ctx.onAlert(
                strings.errorTitle,
                result.status === 'ambiguous'
                    ? strings.effortAmbiguous(parsed.arg, optionsText)
                    : strings.effortNotFound(parsed.arg, optionsText),
            );
            return { handled: true, clearDraft: false };
        }

        case 'resume':
        case 'sessions': {
            ctx.onOpenHistory?.({ search: parsed.hasArg ? parsed.arg : undefined });
            return { handled: true, clearDraft: true };
        }

        case 'context': {
            ctx.onOpenContextDiagnostics?.();
            return { handled: true, clearDraft: true };
        }
    }
}
