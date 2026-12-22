import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { t, type TranslationKey } from '@/text';
import { StatusDot } from '@/components/StatusDot';
import type { SessionMentionStatus } from '@/sync/suggestionSession';

type SuggestionScope = 'REPO' | 'USER' | 'PLUGIN' | 'SYSTEM';

function getScopeLabel(scope: SuggestionScope, source?: string): string {
    const base = scope === 'REPO' ? t('agentInput.suggestion.skillScopeRepo')
        : scope === 'USER' ? t('agentInput.suggestion.skillScopePersonal')
        : scope === 'PLUGIN' ? t('agentInput.suggestion.skillScopePlugin')
        : t('agentInput.suggestion.skillScopeSystem');
    if (scope === 'PLUGIN' && source) {
        return `${base} · ${source}`;
    }
    return base;
}

const ScopeBadge = React.memo(({ scope, source }: { scope: SuggestionScope; source?: string }) => {
    const badgeBg = scope === 'REPO' ? styles.badgeRepo
        : scope === 'USER' ? styles.badgeUser
        : scope === 'PLUGIN' ? styles.badgePlugin
        : styles.badgeSystem;
    const badgeText = scope === 'REPO' ? styles.badgeRepoText
        : scope === 'USER' ? styles.badgeUserText
        : scope === 'PLUGIN' ? styles.badgePluginText
        : styles.badgeSystemText;

    return (
        <View style={[styles.scopeBadge, badgeBg]}>
            <Text style={[styles.scopeBadgeText, badgeText]} numberOfLines={1}>
                {getScopeLabel(scope, source)}
            </Text>
        </View>
    );
});

interface CommandSuggestionProps {
    command: string;
    description?: string;
    descriptionKey?: string;
    argumentHint?: string;
    scope?: SuggestionScope;
    kind?: 'command' | 'skill';
    source?: string;
}

export const CommandSuggestion = React.memo(({ command, description, descriptionKey, argumentHint, scope, kind, source }: CommandSuggestionProps) => {
    const resolvedDescription = descriptionKey ? t(descriptionKey as TranslationKey) : description;
    return (
        <View style={styles.suggestionContainer}>
            <View style={styles.iconContainer}>
                <Ionicons
                    name={kind === 'skill' ? 'cube-outline' : 'code-slash-outline'}
                    size={16}
                    color={styles.iconColor.color}
                />
            </View>
            <View style={[styles.commandTitleGroup, { marginRight: (resolvedDescription || scope) ? 12 : 0 }]}>
                <Text
                    style={styles.commandText}
                    numberOfLines={1}
                >
                    {command}
                </Text>
                {argumentHint ? (
                    <Text
                        style={styles.argumentHintText}
                        numberOfLines={1}
                    >
                        {argumentHint}
                    </Text>
                ) : null}
            </View>
            {resolvedDescription ? (
                <Text
                    style={styles.descriptionText}
                    numberOfLines={1}
                >
                    {resolvedDescription}
                </Text>
            ) : scope ? (
                <View style={styles.descriptionSpacer} />
            ) : null}
            {scope && <ScopeBadge scope={scope} source={source} />}
        </View>
    );
});

interface QuickCommandSuggestionProps {
    name: string;
    content: string;
    scope: 'global' | 'repo';
    autoSubmit?: boolean;
}

export const QuickCommandSuggestion = React.memo(({ name, content, scope, autoSubmit }: QuickCommandSuggestionProps) => {
    const preview = content.replace(/\s+/g, ' ').trim();
    return (
        <View style={styles.suggestionContainer}>
            <View style={[styles.iconContainer, styles.quickIconContainer]}>
                <Octicons
                    name="zap"
                    size={15}
                    color={styles.quickBadgeText.color}
                />
            </View>
            <Text
                style={[styles.commandText, { marginRight: 10 }]}
                numberOfLines={1}
            >
                {name}
            </Text>
            <Text
                style={styles.descriptionText}
                numberOfLines={1}
            >
                {preview}
            </Text>
            <View style={[styles.scopeBadge, styles.quickBadge]}>
                <Text style={[styles.scopeBadgeText, styles.quickBadgeText]} numberOfLines={1}>
                    {scope === 'repo' ? t('quickCommands.badgeRepo') : t('quickCommands.badgeQuick')}
                </Text>
            </View>
        </View>
    );
});

interface SkillSuggestionProps {
    name: string;
    description?: string;
    scope: 'REPO' | 'USER' | 'PLUGIN' | 'ADMIN' | 'SYSTEM';
    source?: string;
    displayName?: string;
}

export const SkillSuggestion = React.memo(({ name, description, scope, source, displayName }: SkillSuggestionProps) => {
    const normalizedScope: SuggestionScope = scope === 'ADMIN' ? 'SYSTEM' : scope;
    const title = displayName || name;

    return (
        <View style={styles.suggestionContainer}>
            <View style={styles.iconContainer}>
                <Ionicons
                    name="cube-outline"
                    size={16}
                    color={styles.iconColor.color}
                />
            </View>
            <Text
                style={[styles.commandText, { marginRight: description ? 12 : 0 }]}
                numberOfLines={1}
            >
                {title}
            </Text>
            {description ? (
                <Text
                    style={styles.descriptionText}
                    numberOfLines={1}
                >
                    {description}
                </Text>
            ) : (
                <View style={styles.descriptionSpacer} />
            )}
            <ScopeBadge scope={normalizedScope} source={source} />
        </View>
    );
});

interface FileMentionProps {
    fileName: string;
    filePath: string;
    fileType?: 'file' | 'folder';
}

export const FileMentionSuggestion = React.memo(({ fileName, filePath, fileType = 'file' }: FileMentionProps) => {
    return (
        <View style={styles.suggestionContainer}>
            <View style={styles.iconContainer}>
                <Ionicons
                    name={fileType === 'folder' ? 'folder' : 'document-text'}
                    size={16}
                    color={styles.iconColor.color}
                />
            </View>
            <Text 
                style={styles.fileNameText}
                numberOfLines={1}
            >
                {filePath}{fileName}
            </Text>
            <Text style={styles.labelText}>
                {fileType === 'folder' ? t('agentInput.suggestion.folderLabel') : t('agentInput.suggestion.fileLabel')}
            </Text>
        </View>
    );
});

interface SessionMentionProps {
    title: string;
    sessionId: string;
    group: 'subsession' | 'other';
    isParent?: boolean;
    status: SessionMentionStatus;
    agentName?: string;
    directoryName?: string;
}

export const SessionMentionSuggestion = React.memo(({
    title,
    sessionId,
    group,
    isParent,
    status,
    agentName,
    directoryName,
}: SessionMentionProps) => {
    const { theme } = useUnistyles();
    const shortId = sessionId.length > 8 ? sessionId.slice(0, 8) : sessionId;
    const subtitle = directoryName ? `${directoryName} · ${shortId}` : shortId;
    const badgeLabel = isParent
        ? t('agentInput.suggestion.parentSessionLabel')
        : agentName;

    return (
        <View style={[styles.suggestionContainer, styles.sessionSuggestionContainer]}>
            <View style={styles.iconContainer}>
                <Ionicons
                    name={group === 'subsession' ? 'git-branch-outline' : 'chatbubble-ellipses-outline'}
                    size={16}
                    color={styles.iconColor.color}
                />
            </View>
            <View style={styles.sessionTextGroup}>
                <View style={styles.sessionTitleRow}>
                    {status === 'permission_required' ? (
                        <StatusDot color="#FF9500" isPulsing size={6} />
                    ) : status === 'thinking' ? (
                        <StatusDot color="#007AFF" isPulsing size={6} />
                    ) : (
                        <View
                            style={[
                                styles.sessionStatusDot,
                                {
                                    backgroundColor: status === 'online'
                                        ? theme.colors.status.connected
                                        : theme.colors.textSecondary,
                                    opacity: status === 'online' ? 0.85 : 0.35,
                                },
                            ]}
                        />
                    )}
                    <Text style={styles.sessionTitleText} numberOfLines={1}>
                        {title}
                    </Text>
                </View>
                <Text style={styles.sessionSubtitleText} numberOfLines={1}>
                    {subtitle}
                </Text>
            </View>
            {badgeLabel ? (
                <View style={[
                    styles.scopeBadge,
                    isParent ? styles.badgeRepo : styles.badgeSystem,
                ]}>
                    <Text
                        style={[
                            styles.scopeBadgeText,
                            isParent ? styles.badgeRepoText : styles.badgeSystemText,
                        ]}
                        numberOfLines={1}
                    >
                        {badgeLabel}
                    </Text>
                </View>
            ) : null}
        </View>
    );
});

const styles = StyleSheet.create((theme, runtime) => ({
    suggestionContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 12,
        height: 48,
    },
    commandTitleGroup: {
        flexDirection: 'row',
        alignItems: 'baseline',
        flexShrink: 1,
        gap: 6,
    },
    commandText: {
        flexShrink: 1,
        fontSize: 14,
        color: theme.colors.text,
        fontWeight: '600',
        ...Typography.default('semiBold'),
    },
    argumentHintText: {
        flexShrink: 0,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    descriptionText: {
        flex: 1,
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    descriptionSpacer: {
        flex: 1,
    },
    iconContainer: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: runtime.themeName === 'dark'
            ? theme.colors.surfaceHighest
            : theme.colors.surfaceHigh,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 12,
    },
    iconColor: {
        color: theme.colors.textSecondary,
    },
    fileNameText: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    sessionSuggestionContainer: {
        paddingVertical: 0,
    },
    sessionTextGroup: {
        flex: 1,
        minWidth: 0,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    sessionStatusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        flexShrink: 0,
    },
    sessionTitleText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 18,
        color: theme.colors.text,
        fontWeight: '600',
        ...Typography.default('semiBold'),
    },
    sessionSubtitleText: {
        fontSize: 11,
        lineHeight: 14,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    labelText: {
        flexShrink: 0,
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginLeft: 8,
        ...Typography.default(),
    },
    scopeBadge: {
        flexShrink: 0,
        maxWidth: 132,
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        marginLeft: 8,
    },
    scopeBadgeText: {
        fontSize: 11,
        fontWeight: '600',
        ...Typography.default('semiBold'),
    },
    badgeRepo: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(10, 132, 255, 0.22)'
            : 'rgba(0, 122, 255, 0.12)',
    },
    badgeRepoText: {
        color: runtime.themeName === 'dark' ? '#64B5FF' : '#0066D6',
    },
    badgeUser: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(48, 209, 88, 0.20)'
            : 'rgba(52, 199, 89, 0.14)',
    },
    badgeUserText: {
        color: runtime.themeName === 'dark' ? '#5CE07B' : '#1E8E3E',
    },
    badgePlugin: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(192, 132, 252, 0.20)'
            : 'rgba(147, 51, 234, 0.12)',
    },
    badgePluginText: {
        color: runtime.themeName === 'dark' ? '#D8B4FE' : '#7E22CE',
    },
    badgeSystem: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(255, 255, 255, 0.08)'
            : 'rgba(0, 0, 0, 0.06)',
    },
    badgeSystemText: {
        color: theme.colors.textSecondary,
    },
    quickIconContainer: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(255, 159, 10, 0.18)'
            : 'rgba(255, 149, 0, 0.12)',
    },
    quickBadge: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(255, 159, 10, 0.20)'
            : 'rgba(255, 149, 0, 0.14)',
    },
    quickBadgeText: {
        color: runtime.themeName === 'dark' ? '#FFB340' : '#C76A00',
    },
}));
