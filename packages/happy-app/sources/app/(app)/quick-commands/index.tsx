import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { HeaderActionButton } from '@/components/NativeMenu';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Typography } from '@/constants/Typography';
import { useSetting } from '@/sync/storage';
import { t } from '@/text';
import {
    formatRepoKeyLabel,
    type QuickCommand,
} from '@/utils/quickCommands';

export default React.memo(function QuickCommandsScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const quickCommands = useSetting('quickCommands');

    const handleCreate = React.useCallback(() => {
        router.push('/quick-commands/new');
    }, [router]);

    const { repoCommands, globalCommands } = React.useMemo(() => {
        const repo: QuickCommand[] = [];
        const global: QuickCommand[] = [];
        for (const cmd of quickCommands) {
            if (cmd.scope === 'repo') repo.push(cmd);
            else global.push(cmd);
        }
        repo.sort((a, b) => a.name.localeCompare(b.name));
        global.sort((a, b) => a.name.localeCompare(b.name));
        return { repoCommands: repo, globalCommands: global };
    }, [quickCommands]);

    const renderCommandItem = React.useCallback((item: QuickCommand) => {
        const isTerminal = item.action === 'terminal-command';
        const preview = item.content.replace(/\s+/g, ' ').trim();
        const detailParts: string[] = [];
        if (item.scope === 'repo' && item.repoKey) {
            detailParts.push(formatRepoKeyLabel(item.repoKey));
        }
        if (item.autoSubmit) {
            detailParts.push(t('quickCommands.autoSubmitShort'));
        }

        return (
            <Item
                key={item.id}
                title={item.name}
                subtitle={preview}
                subtitleLines={1}
                detail={detailParts.length > 0 ? detailParts.join(' · ') : undefined}
                icon={
                    <View style={styles.iconBox}>
                        <Octicons
                            name={isTerminal ? 'terminal' : 'zap'}
                            size={20}
                            color={isTerminal ? theme.colors.textSecondary : '#FF9500'}
                        />
                    </View>
                }
                onPress={() => router.push(`/quick-commands/${encodeURIComponent(item.id)}`)}
            />
        );
    }, [router, styles.iconBox, theme.colors.textSecondary]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: t('quickCommands.title'),
                    headerRight: () => (
                        <HeaderActionButton
                            onPress={handleCreate}
                            hitSlop={12}
                            accessibilityLabel={t('quickCommands.newTitle')}
                            style={styles.headerAddButton}
                        >
                            <Ionicons name="add" size={26} color={theme.colors.header.tint} />
                        </HeaderActionButton>
                    ),
                }}
            />

            {quickCommands.length === 0 ? (
                <View style={styles.center}>
                    <Octicons name="zap" size={42} color={theme.colors.textSecondary} style={{ marginBottom: 14 }} />
                    <Text style={styles.emptyTitle}>{t('quickCommands.emptyTitle')}</Text>
                    <Text style={styles.emptySubtitle}>{t('quickCommands.emptySubtitle')}</Text>
                    <Pressable onPress={handleCreate} style={styles.createButton}>
                        <Text style={styles.createButtonText}>{t('quickCommands.createFirst')}</Text>
                    </Pressable>
                </View>
            ) : (
                <ItemList>
                    {repoCommands.length > 0 && (
                        <ItemGroup title={`${t('quickCommands.scopeRepo')} (${repoCommands.length})`}>
                            {repoCommands.map(renderCommandItem)}
                        </ItemGroup>
                    )}
                    {globalCommands.length > 0 && (
                        <ItemGroup title={`${t('quickCommands.scopeGlobal')} (${globalCommands.length})`}>
                            {globalCommands.map(renderCommandItem)}
                        </ItemGroup>
                    )}
                </ItemList>
            )}
        </>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    headerAddButton: {
        width: 34,
        height: 34,
        alignItems: 'center',
        justifyContent: 'center',
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        backgroundColor: theme.colors.groupped.background,
    },
    emptyTitle: {
        fontSize: 16,
        color: theme.colors.text,
        marginBottom: 6,
        ...Typography.default('semiBold'),
    },
    emptySubtitle: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 20,
        lineHeight: 20,
        ...Typography.default(),
    },
    createButton: {
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: 10,
    },
    createButtonText: {
        color: theme.colors.button.primary.tint,
        fontSize: 14,
        ...Typography.default('semiBold'),
    },
    iconBox: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
