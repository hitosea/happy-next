import * as React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { HeaderActionButton } from '@/components/NativeMenu';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { McpIcon } from '@/components/McpIcon';
import { Switch } from '@/components/Switch';
import { showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useDooTaskConnection, useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import { useSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { CustomMcpServer } from '@/sync/settings';
import {
    setNewSessionMcpDooTask,
    setNewSessionMcpGitHub,
    toggleNewSessionCustomMcp,
    useNewSessionMcpDraft,
} from '@/sync/mcp/newSessionMcpDraft';
import { t } from '@/text';

export default React.memo(function NewSessionSettingsScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();

    const { isDootaskConnected, dootaskProfile } = useDooTaskConnection();
    const { isGitHubConnected, githubLogin } = useGitHubConnection();
    const customMcpServers = useSetting('customMcpServers');
    const lastUsedSessionMcpIds = useSetting('lastUsedSessionMcpIds');
    const draft = useNewSessionMcpDraft();

    const enabledCustomIdSet = React.useMemo(
        () => new Set(draft.enabledCustomIds),
        [draft.enabledCustomIds],
    );

    const hasBuiltIn = isDootaskConnected || isGitHubConnected;
    const hasCustom = customMcpServers.length > 0;
    const isEmpty = !hasBuiltIn && !hasCustom;

    const handleOpenAdd = React.useCallback(() => {
        router.push('/new/settings/add');
    }, [router]);

    const handleDooTaskRowPress = React.useCallback(() => {
        if (draft.dootaskLocked) {
            showToast(t('sessionMcp.dootaskLockedToast'));
        }
    }, [draft.dootaskLocked]);

    const handleRemoveServer = React.useCallback((srv: CustomMcpServer) => {
        const nextServers = customMcpServers.filter((item) => item.id !== srv.id);
        toggleNewSessionCustomMcp(srv.id, false);
        sync.applySettings({
            customMcpServers: nextServers,
            lastUsedSessionMcpIds: lastUsedSessionMcpIds.filter((item) => item !== srv.id),
        });
        showToast(t('sessionMcp.removedToast', { name: srv.label || srv.name }));
    }, [customMcpServers, lastUsedSessionMcpIds]);

    const headerRight = React.useCallback(() => (
        <View style={{ flexDirection: 'row', alignItems: 'center', marginRight: Platform.OS === 'web' ? 8 : 0 }}>
            <HeaderActionButton
                onPress={handleOpenAdd}
                hitSlop={10}
                accessibilityLabel={t('sessionMcp.addMcp')}
                style={styles.headerActionBtn}
            >
                <Ionicons
                    name="add-outline"
                    size={26}
                    color={theme.colors.header.tint}
                />
            </HeaderActionButton>
        </View>
    ), [handleOpenAdd, theme.colors.header.tint]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: t('sessionMcp.title'),
                    headerRight,
                }}
            />
            <ItemList containerStyle={isEmpty ? styles.emptyContentContainer : undefined}>
                {isEmpty ? (
                    <View style={styles.emptyState}>
                        <View style={styles.emptyIconCircle}>
                            <McpIcon
                                size={28}
                                color={theme.colors.textSecondary}
                            />
                        </View>
                        <Text style={styles.emptyTitle}>{t('sessionMcp.emptyStateTitle')}</Text>
                        <Text style={styles.emptyDesc}>{t('sessionMcp.emptyStateDesc')}</Text>
                        <Pressable onPress={handleOpenAdd} style={styles.emptyPrimaryBtn}>
                            <Ionicons
                                name="add-outline"
                                size={18}
                                color={theme.colors.button.primary.tint}
                            />
                            <Text style={styles.emptyPrimaryBtnText}>{t('sessionMcp.addMcp')}</Text>
                        </Pressable>
                    </View>
                ) : (
                    <>
                        {/* Built-in Integrations (only connected accounts) */}
                        {hasBuiltIn && (
                            <ItemGroup title={t('sessionMcp.builtInSection')}>
                                {isDootaskConnected && (
                                    <Pressable
                                        onPress={draft.dootaskLocked ? handleDooTaskRowPress : undefined}
                                        style={[styles.row, isGitHubConnected && styles.rowBorder]}
                                    >
                                        <View style={styles.rowLeft}>
                                            <View style={[styles.iconBox, styles.iconBoxDooTask]}>
                                                <Image
                                                    source={require('@/assets/images/icon-dootask-outline.png')}
                                                    style={{ width: 20, height: 20 }}
                                                    contentFit="contain"
                                                />
                                            </View>
                                            <View style={styles.rowTextWrap}>
                                                <View style={styles.titleLine}>
                                                    <Text style={styles.rowTitle}>{t('sessionMcp.dootaskTitle')}</Text>
                                                    <View style={[styles.tagPill, styles.tagSuccess]}>
                                                        <Text style={[styles.tagText, styles.tagSuccessText]}>
                                                            {dootaskProfile?.username || t('sessionMcp.connectedTag')}
                                                        </Text>
                                                    </View>
                                                    {draft.dootaskLocked && (
                                                        <View style={[styles.tagPill, styles.tagWarning]}>
                                                            <Text style={[styles.tagText, styles.tagWarningText]}>
                                                                {t('sessionMcp.dootaskLockedTag')}
                                                            </Text>
                                                        </View>
                                                    )}
                                                </View>
                                                <Text style={styles.rowDesc}>
                                                    {draft.dootaskLocked
                                                        ? t('sessionMcp.dootaskLockedDesc')
                                                        : t('sessionMcp.dootaskDesc')}
                                                </Text>
                                            </View>
                                        </View>
                                        <View style={draft.dootaskLocked ? { opacity: 0.55 } : undefined}>
                                            <Switch
                                                value={draft.dootaskLocked || draft.dootaskEnabled}
                                                disabled={draft.dootaskLocked}
                                                onValueChange={(next) => {
                                                    if (draft.dootaskLocked) {
                                                        showToast(t('sessionMcp.dootaskLockedToast'));
                                                        return;
                                                    }
                                                    setNewSessionMcpDooTask(next);
                                                }}
                                            />
                                        </View>
                                    </Pressable>
                                )}

                                {isGitHubConnected && (
                                    <View style={styles.row}>
                                        <View style={styles.rowLeft}>
                                            <View style={styles.iconBox}>
                                                <Ionicons name="logo-github" size={19} color={theme.colors.text} />
                                            </View>
                                            <View style={styles.rowTextWrap}>
                                                <View style={styles.titleLine}>
                                                    <Text style={styles.rowTitle}>{t('sessionMcp.githubTitle')}</Text>
                                                    <View style={[styles.tagPill, styles.tagSuccess]}>
                                                        <Text style={[styles.tagText, styles.tagSuccessText]}>
                                                            {githubLogin ? `@${githubLogin}` : t('sessionMcp.connectedTag')}
                                                        </Text>
                                                    </View>
                                                </View>
                                                <Text style={styles.rowDesc}>{t('sessionMcp.githubDesc')}</Text>
                                            </View>
                                        </View>
                                        <Switch
                                            value={draft.githubEnabled}
                                            onValueChange={setNewSessionMcpGitHub}
                                        />
                                    </View>
                                )}
                            </ItemGroup>
                        )}

                        {/* My MCPs (only shown when user has added at least one) */}
                        {hasCustom && (
                            <ItemGroup title={t('sessionMcp.myMcpsSection')}>
                                {customMcpServers.map((srv, idx) => {
                                    const isLast = idx === customMcpServers.length - 1;
                                    const isStdio = srv.transport === 'stdio';
                                    const endpointSummary = isStdio
                                        ? [srv.command, ...(srv.args ?? [])].filter(Boolean).join(' ')
                                        : srv.url || '';
                                    return (
                                        <View
                                            key={srv.id}
                                            style={[styles.row, !isLast && styles.rowBorder]}
                                        >
                                            <View style={styles.rowLeft}>
                                                <View
                                                    style={[
                                                        styles.iconBox,
                                                        isStdio ? styles.iconBoxStdio : styles.iconBoxHttp,
                                                    ]}
                                                >
                                                    <Ionicons
                                                        name={isStdio ? 'terminal-outline' : 'globe-outline'}
                                                        size={17}
                                                        color={isStdio ? '#7C3AED' : theme.colors.textLink}
                                                    />
                                                </View>
                                                <View style={styles.rowTextWrap}>
                                                    <View style={styles.titleLine}>
                                                        <Text style={styles.rowTitle} numberOfLines={1}>
                                                            {srv.label || srv.name}
                                                        </Text>
                                                        <View
                                                            style={[
                                                                styles.tagPill,
                                                                isStdio ? styles.tagStdio : styles.tagHttp,
                                                            ]}
                                                        >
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
                                                    <Text style={styles.rowDesc} numberOfLines={2}>
                                                        {srv.description || endpointSummary}
                                                    </Text>
                                                </View>
                                            </View>
                                            <View style={styles.rowRightActions}>
                                                <Pressable
                                                    onPress={() => handleRemoveServer(srv)}
                                                    hitSlop={8}
                                                    style={styles.deleteBtn}
                                                    accessibilityLabel={t('common.delete')}
                                                >
                                                    <Ionicons
                                                        name="trash-outline"
                                                        size={17}
                                                        color={theme.colors.textSecondary}
                                                    />
                                                </Pressable>
                                                <Switch
                                                    value={enabledCustomIdSet.has(srv.id)}
                                                    onValueChange={(next) => toggleNewSessionCustomMcp(srv.id, next)}
                                                />
                                            </View>
                                        </View>
                                    );
                                })}
                            </ItemGroup>
                        )}
                    </>
                )}
            </ItemList>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    headerActionBtn: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyContentContainer: {
        flexGrow: 1,
        justifyContent: 'center',
    },
    emptyState: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        paddingVertical: 48,
    },
    emptyIconCircle: {
        width: 64,
        height: 64,
        borderRadius: 20,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 16,
    },
    emptyTitle: {
        fontSize: 17,
        color: theme.colors.text,
        textAlign: 'center',
        marginBottom: 6,
        ...Typography.default('semiBold'),
    },
    emptyDesc: {
        fontSize: 13.5,
        lineHeight: 19,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        maxWidth: 300,
        marginBottom: 20,
        ...Typography.default(),
    },
    emptyPrimaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 20,
        paddingVertical: 11,
        borderRadius: 12,
    },
    emptyPrimaryBtnText: {
        fontSize: 14.5,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 13,
        gap: 12,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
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
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    rowDesc: {
        fontSize: 12.5,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    rowRightActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    deleteBtn: {
        width: 30,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconBox: {
        width: 34,
        height: 34,
        borderRadius: 9,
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
        paddingVertical: 2,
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
    tagWarning: {
        backgroundColor: 'rgba(255, 149, 0, 0.14)',
    },
    tagWarningText: {
        color: theme.colors.box.warning.text,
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
}));
