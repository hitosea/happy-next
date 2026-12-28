import type { AgentModel } from 'happy-wire';
import { CommandSuggestion, FileMentionSuggestion, QuickCommandSuggestion, SessionMentionSuggestion, SkillSuggestion } from '@/components/AgentInputSuggestionView';
import * as React from 'react';
import { searchFiles, FileItem } from '@/sync/suggestionFile';
import { searchCommands, getAllCommands, getCapabilityCommands, CommandItem } from '@/sync/suggestionCommands';
import { searchSessionMentions } from '@/sync/suggestionSession';
import { t } from '@/text';
import { isNonBuiltInSlashSkill } from '@/utils/clientSlashCommands';
import { filterQuickCommands, resolveSessionRepoKeys, type QuickCommand } from '@/utils/quickCommands';
import {
    searchSkills,
    searchCapabilitySkills,
    getSkillsFromSession,
    resolveSkillScope,
    resolveSkillSource,
    SkillItem,
} from '@/sync/suggestionSkills';
import { getRecentSuggestions } from '@/sync/recentSuggestions';
import { rankSuggestions, scopeOrder } from '@/sync/suggestionRanking';
import type { SessionCapabilities } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import { getSession, storage } from '@/sync/storage';


const capabilitiesFetches = new Map<string, Promise<void>>();

async function ensureSessionCapabilities(sessionId: string): Promise<void> {
    if (storage.getState().sessionCapabilities[sessionId]) {
        return;
    }

    const existing = capabilitiesFetches.get(sessionId);
    if (existing) {
        return existing;
    }

    const fetchPromise = sync.fetchSessionCapabilities(sessionId)
        .then(() => undefined)
        .catch((error) => {
            console.error('Error fetching session capabilities:', error);
        })
        .finally(() => {
            capabilitiesFetches.delete(sessionId);
        });
    capabilitiesFetches.set(sessionId, fetchPromise);
    return fetchPromise;
}

export type Suggestion = {
    key: string;
    text: string;
    component: React.ComponentType;
    /** Non-built-in skill / custom command selection should bypass client built-in slash command interception. */
    bypassClientSlashCommand?: boolean;
    kind?: 'command' | 'skill' | 'quick-command' | 'session';
    scope?: string;
    source?: string;
    sectionLabel?: string;
    quickCommand?: QuickCommand;
};

function toCommandSuggestions(commands: CommandItem[]): Suggestion[] {
    return commands.map((cmd) => {
        const isSkill = isNonBuiltInSlashSkill(cmd);
        const key = isSkill
            ? `cmd-skill-${cmd.scope ?? 'CUSTOM'}-${cmd.source ?? ''}-${cmd.command}`
            : `cmd-${cmd.command}`;
        return {
            key,
            text: `/${cmd.command}`,
            ...(isSkill ? {
                bypassClientSlashCommand: true,
                kind: cmd.kind ?? 'skill',
                scope: cmd.scope,
                source: cmd.source,
            } : {}),
            component: () => React.createElement(CommandSuggestion, {
                command: cmd.command,
                description: cmd.description,
                descriptionKey: cmd.descriptionKey,
                argumentHint: cmd.argumentHint,
                scope: cmd.scope,
                kind: cmd.kind,
                source: cmd.source,
            })
        };
    });
}

function toQuickCommandSuggestions(quickCommands: QuickCommand[]): Suggestion[] {
    return quickCommands.map((qc) => ({
        key: `quick-${qc.id}`,
        text: qc.content,
        kind: 'quick-command',
        scope: qc.scope,
        quickCommand: qc,
        component: () => React.createElement(QuickCommandSuggestion, {
            name: qc.name,
            content: qc.content,
            scope: qc.scope,
            autoSubmit: qc.autoSubmit,
        }),
    }));
}

function toSkillSuggestions(skills: SkillItem[]): Suggestion[] {
    return skills.map((skill) => {
        const scope = resolveSkillScope(skill);
        const source = resolveSkillSource(skill);
        return {
            key: `skill-${scope}-${skill.path}`,
            text: `$${skill.name}`,
            bypassClientSlashCommand: true,
            kind: 'skill',
            scope,
            source,
            component: () => React.createElement(SkillSuggestion, {
                name: skill.name,
                description: skill.shortDescription || skill.description,
                scope,
                source,
                displayName: skill.displayName,
            })
        };
    });
}

type SlashEntry = {
    name: string;
    recentKey: string;
    scope?: string;
    otherText: (string | undefined)[];
    suggestion: Suggestion;
};

/**
 * What `/` offers: commands and skills ranked together as one list, so neither kind is pushed
 * below the other wholesale and recently sent ones of either kind can lead.
 */
function rankSlashSuggestions(commands: CommandItem[], skills: SkillItem[], agent: string, searchTerm: string): Suggestion[] {
    const commandSuggestions = toCommandSuggestions(commands);
    const skillSuggestions = toSkillSuggestions(skills);
    const entries: SlashEntry[] = [
        ...commands.map((cmd, i) => ({
            name: cmd.command,
            recentKey: `/${cmd.command}`,
            scope: cmd.scope,
            otherText: [cmd.description, cmd.source],
            suggestion: commandSuggestions[i],
        })),
        ...skills.map((skill, i) => ({
            name: skill.name,
            recentKey: `$${skill.name}`,
            scope: resolveSkillScope(skill),
            otherText: [skill.displayName, skill.shortDescription, skill.description, resolveSkillSource(skill)],
            suggestion: skillSuggestions[i],
        })),
    ];
    return rankSuggestions(entries, searchTerm, {
        name: (entry) => entry.name,
        recentKey: (entry) => entry.recentKey,
        otherText: (entry) => entry.otherText,
        fuzzyKeys: [
            { name: 'name', weight: 0.7 },
            { name: 'otherText', weight: 0.3 },
        ],
        recent: getRecentSuggestions(agent),
        threshold: 0.3,
        groupOrder: (entry) => scopeOrder(entry.scope),
    }).map((entry) => entry.suggestion);
}

export async function getCommandSuggestions(
    sessionId: string,
    query: string,
    options?: { agentModels?: readonly AgentModel[] },
): Promise<Suggestion[]> {
    const searchTerm = query.slice(1);

    try {
        await ensureSessionCapabilities(sessionId);
        const matched = options?.agentModels
            ? await searchCommands(sessionId, searchTerm, { agentModels: options.agentModels })
            : await searchCommands(sessionId, searchTerm);
        return toCommandSuggestions(matched);
    } catch (error) {
        console.error('Error fetching command suggestions:', error);
        return [];
    }
}

export async function getSkillSuggestions(
    sessionId: string,
    query: string,
): Promise<{
    key: string;
    text: string;
    component: React.ComponentType;
}[]> {
    const searchTerm = query.slice(1);

    try {
        await ensureSessionCapabilities(sessionId);
        return toSkillSuggestions(searchSkills(sessionId, searchTerm));
    } catch (error) {
        console.error('Error fetching skill suggestions:', error);
        return [];
    }
}

export async function getFileMentionSuggestions(sessionId: string, query: string): Promise<{
    key: string;
    text: string;
    component: React.ComponentType;
}[]> {
    const searchTerm = query.slice(1);

    try {
        const files = await searchFiles(sessionId, searchTerm, { limit: 50 });

        return files.map((file: FileItem) => ({
            key: `file-${file.fullPath}`,
            text: `@${file.fullPath}`,
            component: () => React.createElement(FileMentionSuggestion, {
                fileName: file.fileName,
                filePath: file.filePath,
                fileType: file.fileType
            })
        }));
    } catch (error) {
        console.error('Error fetching file suggestions:', error);
        return [];
    }
}

export function getSessionMentionSuggestions(sessionId: string | null, query: string): Suggestion[] {
    // Avoid triggering on Markdown headings like `##` or `###`
    if (query.startsWith('##')) {
        return [];
    }

    const searchTerm = query.slice(1);
    const { items, hasSubsessions } = searchSessionMentions(sessionId, searchTerm);
    const subsessionsLabel = t('agentInput.suggestion.subsessionsSection');
    const otherSessionsLabel = t('agentInput.suggestion.otherSessionsSection');

    return items.map((item) => ({
        key: `session-${item.id}`,
        text: item.insertText,
        kind: 'session',
        sectionLabel: hasSubsessions
            ? (item.group === 'subsession' ? subsessionsLabel : otherSessionsLabel)
            : undefined,
        component: () => React.createElement(SessionMentionSuggestion, {
            title: item.title,
            sessionId: item.id,
            group: item.group,
            isParent: item.isParent,
            status: item.status,
            agentName: item.agentName,
            directoryName: item.directoryName,
        }),
    }));
}

export async function getSuggestions(
    sessionId: string,
    query: string,
    options?: { agentModels?: readonly AgentModel[] },
): Promise<Suggestion[]> {
    if (!query || query.length === 0) {
        return [];
    }

    if (query.startsWith('/')) {
        // Once a root command has been followed by whitespace, command search owns
        // the rest of the query: it may return that command's subcommands, or no
        // suggestions when the command only accepts free-form arguments.
        if (/\s/.test(query)) {
            return getCommandSuggestions(sessionId, query, options);
        }

        try {
            await ensureSessionCapabilities(sessionId);
            const session = getSession(sessionId);
            const agent = session?.metadata?.flavor ?? 'claude';
            const commands = options?.agentModels
                ? getAllCommands(sessionId, { agentModels: options.agentModels })
                : getAllCommands(sessionId);
            const slashSuggestions = rankSlashSuggestions(commands, getSkillsFromSession(sessionId), agent, query.slice(1));
            const allQuickCommands = storage.getState().settings?.quickCommands ?? [];
            const matchingQuick = allQuickCommands.length > 0
                ? filterQuickCommands(allQuickCommands, {
                    action: 'agent-prompt',
                    repoKeys: resolveSessionRepoKeys(session?.metadata),
                    query: query.slice(1),
                    matchNameOnly: true,
                })
                : [];
            if (matchingQuick.length === 0) {
                return slashSuggestions;
            }
            return [...slashSuggestions, ...toQuickCommandSuggestions(matchingQuick)];
        } catch (error) {
            console.error('Error fetching slash suggestions:', error);
            return [];
        }
    }

    if (query.startsWith('$')) {
        return getSkillSuggestions(sessionId, query);
    }

    if (query.startsWith('@')) {
        return getFileMentionSuggestions(sessionId, query);
    }

    if (query.startsWith('#')) {
        return getSessionMentionSuggestions(sessionId, query);
    }

    return [];
}

/**
 * Suggestions for the new-session screen, where no session exists yet: commands and skills come
 * from capabilities the daemon discovered for the chosen directory and agent, and agent-prompt
 * Quick Commands come from local settings (so they work even before/without capability discovery).
 */
export function getNewSessionSuggestions(
    capabilities: SessionCapabilities | null,
    agent: string,
    query: string,
    options?: { repoKeys?: readonly (string | null | undefined)[] },
): Suggestion[] {
    if (query.startsWith('#')) {
        return getSessionMentionSuggestions(null, query);
    }

    const searchTerm = query.slice(1);

    if (query.startsWith('/')) {
        // Discovered commands take free-form arguments only, so nothing to complete after a space
        if (/\s/.test(query)) {
            return [];
        }
        const slashSuggestions = capabilities
            ? rankSlashSuggestions(getCapabilityCommands(capabilities), capabilities.skills ?? [], agent, searchTerm)
            : [];
        const allQuickCommands = storage.getState().settings?.quickCommands ?? [];
        const matchingQuick = allQuickCommands.length > 0
            ? filterQuickCommands(allQuickCommands, {
                action: 'agent-prompt',
                repoKeys: options?.repoKeys,
                query: searchTerm,
                matchNameOnly: true,
            })
            : [];
        if (matchingQuick.length === 0) {
            return slashSuggestions;
        }
        return [...slashSuggestions, ...toQuickCommandSuggestions(matchingQuick)];
    }

    if (query.startsWith('$')) {
        return capabilities ? toSkillSuggestions(searchCapabilitySkills(capabilities, agent, searchTerm)) : [];
    }

    return [];
}
