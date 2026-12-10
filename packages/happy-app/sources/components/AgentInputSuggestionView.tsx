import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { BotAvatar } from '@/components/bots/BotVisuals';
import type { BotRecord } from '@/sync/bots/botStore';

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
    scope?: SuggestionScope;
    kind?: 'command' | 'skill';
    source?: string;
}

export const CommandSuggestion = React.memo(({ command, description, scope, kind, source }: CommandSuggestionProps) => {
    return (
        <View style={styles.suggestionContainer}>
            <View style={styles.iconContainer}>
                <Ionicons
                    name={kind === 'skill' ? 'cube-outline' : 'code-slash-outline'}
                    size={16}
                    color={styles.iconColor.color}
                />
            </View>
            <Text 
                style={[styles.commandText, { marginRight: (description || scope) ? 12 : 0 }]}
                numberOfLines={1}
            >
                {command}
            </Text>
            {description ? (
                <Text
                    style={styles.descriptionText}
                    numberOfLines={1}
                >
                    {description}
                </Text>
            ) : scope ? (
                <View style={styles.descriptionSpacer} />
            ) : null}
            {scope && <ScopeBadge scope={scope} source={source} />}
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

interface BotMentionProps {
    bot: BotRecord;
    hostName?: string | null;
}

export const BotMentionSuggestion = React.memo(({ bot, hostName }: BotMentionProps) => {
    const sub = hostName ? `@${bot.slug} · ${hostName}` : `@${bot.slug}`;
    return (
        <View style={styles.suggestionContainer}>
            <View style={styles.botAvatarWrap}>
                <BotAvatar bot={bot} size={28} />
            </View>
            <Text style={[styles.commandText, { marginRight: 10 }]} numberOfLines={1}>
                {bot.config.name}
            </Text>
            <Text style={styles.descriptionText} numberOfLines={1}>
                {sub}
            </Text>
            <View style={[styles.scopeBadge, styles.badgeRepo]}>
                <Text style={[styles.scopeBadgeText, styles.badgeRepoText]} numberOfLines={1}>
                    Bot
                </Text>
            </View>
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
    commandText: {
        flexShrink: 1,
        fontSize: 14,
        color: theme.colors.text,
        fontWeight: '600',
        ...Typography.default('semiBold'),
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
    botAvatarWrap: {
        width: 32,
        height: 32,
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
}));
