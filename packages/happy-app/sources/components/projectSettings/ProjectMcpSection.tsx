import * as React from 'react';
import { Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type {
    ProjectManagedSettings,
    ProjectMcpOverride,
    ProjectRepoMcpConfig,
} from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Typography } from '@/constants/Typography';
import { useDooTaskConnection, useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import { useSetting } from '@/sync/storage';
import {
    BUILTIN_MCP_DOOTASK_KEY,
    BUILTIN_MCP_GITHUB_KEY,
    getProjectMcpOverride,
} from '@/utils/projectSettings';
import { EmptySectionContent, formatAgentsInline } from './shared';
import { t } from '@/text';

export interface ProjectMcpSectionProps {
    managedSettings?: ProjectManagedSettings;
    repoMcpConfigs?: readonly ProjectRepoMcpConfig[];
    onSetMcpOverride: (serverKey: string, override: ProjectMcpOverride) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

const OVERRIDE_OPTIONS: readonly ProjectMcpOverride[] = ['inherit', 'on', 'off'];

function overrideLabel(state: ProjectMcpOverride): string {
    switch (state) {
        case 'inherit':
            return t('projectSettings.mcp.stateInherit');
        case 'on':
            return t('projectSettings.mcp.stateOn');
        case 'off':
            return t('projectSettings.mcp.stateOff');
    }
}

const TriStateSelector = React.memo<{
    value: ProjectMcpOverride;
    onChange: (next: ProjectMcpOverride) => void;
}>(({ value, onChange }) => {
    return (
        <View style={styles.segmented}>
            {OVERRIDE_OPTIONS.map((option) => {
                const active = value === option;
                return (
                    <Pressable
                        key={option}
                        onPress={() => onChange(option)}
                        style={[
                            styles.segmentBtn,
                            active && (
                                option === 'on'
                                    ? styles.segmentBtnOn
                                    : option === 'off'
                                        ? styles.segmentBtnOff
                                        : styles.segmentBtnInherit
                            ),
                        ]}
                    >
                        <Text
                            style={[
                                styles.segmentText,
                                active && (
                                    option === 'on'
                                        ? styles.segmentTextOn
                                        : option === 'off'
                                            ? styles.segmentTextOff
                                            : styles.segmentTextInherit
                                ),
                            ]}
                            numberOfLines={1}
                        >
                            {overrideLabel(option)}
                        </Text>
                    </Pressable>
                );
            })}
        </View>
    );
});

export const ProjectMcpSection = React.memo<ProjectMcpSectionProps>(({
    managedSettings,
    repoMcpConfigs,
    onSetMcpOverride,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();
    const { isDootaskConnected, dootaskProfile } = useDooTaskConnection();
    const { isGitHubConnected, githubLogin } = useGitHubConnection();
    const customMcpServers = useSetting('customMcpServers');

    const dootaskOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_DOOTASK_KEY);
    const githubOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_GITHUB_KEY);

    return (
        <>
            <ItemGroup
                title={t('projectSettings.mcp.sectionTitle')}
                headerStyle={firstGroupHeaderStyle}
                footer={t('projectSettings.mcp.sectionFooter')}
            >
                {/* Built-in: DooTask */}
                <View style={[styles.row, styles.rowBorder]}>
                    <View style={styles.rowHeader}>
                        <View style={styles.rowLeft}>
                            <View style={[styles.iconBox, styles.iconBoxDooTask]}>
                                <Image
                                    source={require('@/assets/images/icon-dootask-outline.png')}
                                    style={{ width: 19, height: 19 }}
                                    contentFit="contain"
                                />
                            </View>
                            <View style={styles.rowTextWrap}>
                                <View style={styles.titleLine}>
                                    <Text style={styles.rowTitle}>{t('sessionMcp.dootaskTitle')}</Text>
                                    <View
                                        style={[
                                            styles.tagPill,
                                            isDootaskConnected ? styles.tagSuccess : styles.tagNeutral,
                                        ]}
                                    >
                                        <Text
                                            style={[
                                                styles.tagText,
                                                isDootaskConnected ? styles.tagSuccessText : styles.tagNeutralText,
                                            ]}
                                        >
                                            {isDootaskConnected
                                                ? (dootaskProfile?.username || t('sessionMcp.connectedTag'))
                                                : t('projectSettings.mcp.notConnectedTag')}
                                        </Text>
                                    </View>
                                </View>
                                <Text style={styles.rowDesc} numberOfLines={1}>
                                    {t('sessionMcp.dootaskDesc')}
                                </Text>
                            </View>
                        </View>
                    </View>
                    <TriStateSelector
                        value={dootaskOverride}
                        onChange={(next) => onSetMcpOverride(BUILTIN_MCP_DOOTASK_KEY, next)}
                    />
                </View>

                {/* Built-in: GitHub */}
                <View style={[styles.row, customMcpServers.length > 0 && styles.rowBorder]}>
                    <View style={styles.rowHeader}>
                        <View style={styles.rowLeft}>
                            <View style={styles.iconBox}>
                                <Ionicons name="logo-github" size={18} color={theme.colors.text} />
                            </View>
                            <View style={styles.rowTextWrap}>
                                <View style={styles.titleLine}>
                                    <Text style={styles.rowTitle}>{t('sessionMcp.githubTitle')}</Text>
                                    <View
                                        style={[
                                            styles.tagPill,
                                            isGitHubConnected ? styles.tagSuccess : styles.tagNeutral,
                                        ]}
                                    >
                                        <Text
                                            style={[
                                                styles.tagText,
                                                isGitHubConnected ? styles.tagSuccessText : styles.tagNeutralText,
                                            ]}
                                        >
                                            {isGitHubConnected
                                                ? (githubLogin ? `@${githubLogin}` : t('sessionMcp.connectedTag'))
                                                : t('projectSettings.mcp.notConnectedTag')}
                                        </Text>
                                    </View>
                                </View>
                                <Text style={styles.rowDesc} numberOfLines={1}>
                                    {t('sessionMcp.githubDesc')}
                                </Text>
                            </View>
                        </View>
                    </View>
                    <TriStateSelector
                        value={githubOverride}
                        onChange={(next) => onSetMcpOverride(BUILTIN_MCP_GITHUB_KEY, next)}
                    />
                </View>

                {/* Global custom MCP servers */}
                {customMcpServers.map((srv, idx) => {
                    const isLast = idx === customMcpServers.length - 1;
                    const isStdio = srv.transport === 'stdio';
                    const endpointSummary = isStdio
                        ? [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')
                        : srv.url || '';
                    const override = getProjectMcpOverride(managedSettings, srv.id);

                    return (
                        <View key={srv.id} style={[styles.row, !isLast && styles.rowBorder]}>
                            <View style={styles.rowHeader}>
                                <View style={styles.rowLeft}>
                                    <View
                                        style={[
                                            styles.iconBox,
                                            isStdio ? styles.iconBoxStdio : styles.iconBoxHttp,
                                        ]}
                                    >
                                        <Ionicons
                                            name={isStdio ? 'terminal-outline' : 'globe-outline'}
                                            size={16}
                                            color={isStdio ? '#7C3AED' : theme.colors.textLink}
                                        />
                                    </View>
                                    <View style={styles.rowTextWrap}>
                                        <View style={styles.titleLine}>
                                            <Text style={styles.rowTitle} numberOfLines={1}>
                                                {srv.label || srv.name}
                                            </Text>
                                            <View style={[styles.tagPill, isStdio ? styles.tagStdio : styles.tagHttp]}>
                                                <Text
                                                    style={[
                                                        styles.tagText,
                                                        isStdio ? styles.tagStdioText : styles.tagHttpText,
                                                    ]}
                                                >
                                                    {srv.transport.toUpperCase()}
                                                </Text>
                                            </View>
                                        </View>
                                        <Text style={styles.rowDesc} numberOfLines={1}>
                                            {srv.description || endpointSummary}
                                        </Text>
                                    </View>
                                </View>
                            </View>
                            <TriStateSelector
                                value={override}
                                onChange={(next) => onSetMcpOverride(srv.id, next)}
                            />
                        </View>
                    );
                })}
            </ItemGroup>

            {/* Read-only repository native MCP configs */}
            {repoMcpConfigs !== undefined ? (
                <ItemGroup title={t('projectSettings.mcp.repoSubsection')}>
                    {repoMcpConfigs.length === 0 ? (
                        <EmptySectionContent title={t('projectSettings.mcp.noRepoConfigs')} />
                    ) : (
                        repoMcpConfigs.map((cfg, idx) => {
                            const isLast = idx === repoMcpConfigs.length - 1;
                            return (
                                <View
                                    key={cfg.relativePath}
                                    style={[styles.repoCfgBlock, !isLast && styles.rowBorder]}
                                >
                                    <View style={styles.repoCfgHeader}>
                                        <Text style={styles.repoCfgPath} numberOfLines={1}>
                                            {cfg.relativePath}
                                        </Text>
                                        <Text style={styles.repoCfgAgents} numberOfLines={1}>
                                            {formatAgentsInline(cfg.agents)}
                                        </Text>
                                    </View>

                                    {cfg.servers.length === 0 ? (
                                        <Text style={styles.emptyServersText}>
                                            {t('projectSettings.mcp.emptyServerList')}
                                        </Text>
                                    ) : (
                                        cfg.servers.map((srv) => (
                                            <View key={srv.name} style={styles.repoServerRow}>
                                                <View style={styles.repoServerMain}>
                                                    <View style={styles.titleLine}>
                                                        <Text style={styles.repoServerName}>{srv.name}</Text>
                                                        <View style={[styles.tagPill, styles.tagNeutral]}>
                                                            <Text style={[styles.tagText, styles.tagNeutralText]}>
                                                                {srv.transport.toUpperCase()}
                                                            </Text>
                                                        </View>
                                                        {srv.disabled ? (
                                                            <View style={[styles.tagPill, styles.tagOff]}>
                                                                <Text style={[styles.tagText, styles.tagOffText]}>
                                                                    {t('projectSettings.mcp.disabledTag')}
                                                                </Text>
                                                            </View>
                                                        ) : null}
                                                    </View>
                                                    {(srv.url || srv.command) ? (
                                                        <Text style={styles.repoServerEndpoint} numberOfLines={1} ellipsizeMode="middle">
                                                            {srv.url || srv.command}
                                                        </Text>
                                                    ) : null}
                                                </View>
                                            </View>
                                        ))
                                    )}
                                </View>
                            );
                        })
                    )}
                </ItemGroup>
            ) : null}
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    row: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 10,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    rowLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        flex: 1,
        minWidth: 0,
    },
    rowTextWrap: {
        flex: 1,
        minWidth: 0,
    },
    titleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
    },
    rowTitle: {
        fontSize: 14.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    rowDesc: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    iconBox: {
        width: 32,
        height: 32,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconBoxDooTask: {
        backgroundColor: 'rgba(16, 185, 129, 0.12)',
    },
    iconBoxHttp: {
        backgroundColor: 'rgba(0, 122, 255, 0.10)',
    },
    iconBoxStdio: {
        backgroundColor: 'rgba(124, 58, 237, 0.12)',
    },
    tagPill: {
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 5,
    },
    tagText: {
        fontSize: 10.5,
        ...Typography.default('semiBold'),
    },
    tagSuccess: {
        backgroundColor: 'rgba(52, 199, 89, 0.14)',
    },
    tagSuccessText: {
        color: theme.colors.success,
    },
    tagNeutral: {
        backgroundColor: theme.colors.input.background,
    },
    tagNeutralText: {
        color: theme.colors.textSecondary,
    },
    tagHttp: {
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
    },
    tagHttpText: {
        color: theme.colors.textLink,
    },
    tagStdio: {
        backgroundColor: 'rgba(124, 58, 237, 0.12)',
    },
    tagStdioText: {
        color: '#7C3AED',
    },
    tagOff: {
        backgroundColor: 'rgba(255, 59, 48, 0.12)',
    },
    tagOffText: {
        color: theme.colors.warningCritical,
    },
    segmented: {
        flexDirection: 'row',
        backgroundColor: theme.colors.input.background,
        borderRadius: 9,
        padding: 3,
        gap: 3,
    },
    segmentBtn: {
        flex: 1,
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segmentBtnInherit: {
        backgroundColor: theme.colors.surface,
    },
    segmentBtnOn: {
        backgroundColor: 'rgba(52, 199, 89, 0.18)',
    },
    segmentBtnOff: {
        backgroundColor: 'rgba(255, 59, 48, 0.16)',
    },
    segmentText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    segmentTextInherit: {
        color: theme.colors.text,
    },
    segmentTextOn: {
        color: theme.colors.success,
    },
    segmentTextOff: {
        color: theme.colors.warningCritical,
    },
    repoCfgBlock: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 8,
    },
    repoCfgHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    repoCfgPath: {
        fontSize: 13,
        color: theme.colors.text,
        flex: 1,
        ...Typography.mono('semiBold'),
    },
    repoCfgAgents: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    emptyServersText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    repoServerRow: {
        paddingLeft: 8,
        paddingVertical: 4,
        borderLeftWidth: 2,
        borderLeftColor: theme.colors.divider,
    },
    repoServerMain: {
        gap: 2,
    },
    repoServerName: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.mono('semiBold'),
    },
    repoServerEndpoint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.mono(),
    },
}));
