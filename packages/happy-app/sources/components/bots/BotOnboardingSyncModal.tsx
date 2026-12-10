import React from 'react';
import {
    ActivityIndicator,
    Modal as RNModal,
    Pressable,
    ScrollView,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { getSessionName } from '@/utils/sessionUtils';
import { sync } from '@/sync/sync';
import {
    listUnsyncedHistoricalSessions,
    syncExistingSessionsBotKeys,
} from '@/sync/bots/botOps';

const styles = StyleSheet.create((theme) => ({
    backdrop: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
    },
    card: {
        width: '100%',
        maxWidth: 460,
        maxHeight: '82%',
        borderRadius: 16,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        padding: 16,
        gap: 12,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    title: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    desc: {
        fontSize: 12.5,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    toolbar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    toolbarBtn: {
        fontSize: 12.5,
        color: theme.colors.textLink,
        ...Typography.default('medium'),
    },
    list: {
        maxHeight: 300,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 9,
        paddingHorizontal: 10,
        borderRadius: 10,
        backgroundColor: theme.colors.input.background,
        marginBottom: 6,
    },
    rowInfo: {
        flex: 1,
        minWidth: 0,
    },
    rowName: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    rowMeta: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.default(),
    },
    footer: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 8,
        paddingTop: 4,
    },
    cancelBtn: {
        height: 36,
        paddingHorizontal: 14,
        borderRadius: 9,
        backgroundColor: theme.colors.input.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    cancelText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    confirmBtn: {
        height: 36,
        paddingHorizontal: 14,
        borderRadius: 9,
        backgroundColor: theme.colors.textLink,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
    },
    confirmText: {
        fontSize: 13,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
}));

/**
 * First-time Bots onboarding modal for historical sessions:
 * lets the user review owned sessions lacking `botDataKey`, uncheck any sensitive/private
 * sessions to keep them cryptographically isolated, and batch-sync the rest in 1 tap.
 */
export const BotOnboardingSyncModal = React.memo(({
    visible,
    onClose,
}: {
    visible: boolean;
    onClose: () => void;
}) => {
    const { theme } = useUnistyles();
    const machineNames = useMachineNameMap();
    const [excludedIds, setExcludedIds] = React.useState<Set<string>>(() => new Set());
    const [syncing, setSyncing] = React.useState(false);

    const sessions = React.useMemo(
        () => (visible ? listUnsyncedHistoricalSessions() : []),
        [visible],
    );

    React.useEffect(() => {
        if (visible) {
            setExcludedIds(new Set());
        }
    }, [visible]);

    const selectedCount = Math.max(0, sessions.length - excludedIds.size);

    const toggleId = (id: string) => {
        setExcludedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const handleConfirm = async () => {
        if (syncing) return;
        setSyncing(true);
        try {
            const { updatedCount } = await syncExistingSessionsBotKeys(excludedIds);
            await sync.refreshSessions().catch(() => {});
            onClose();
            Modal.alert(
                '加密授权已完成',
                `已为 ${updatedCount} 个历史会话同步 Bot 加密密钥；取消勾选的 ${excludedIds.size} 个会话保持密码学私密隔离。`,
            );
        } catch (err) {
            Modal.alert('同步失败', err instanceof Error ? err.message : String(err));
        } finally {
            setSyncing(false);
        }
    };

    return (
        <RNModal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
            <View style={styles.backdrop}>
                <View style={styles.card}>
                    <View style={styles.header}>
                        <Text style={styles.title}>授权历史会话给账号级 Bots</Text>
                        <Pressable onPress={onClose} hitSlop={8}>
                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>

                    <Text style={styles.desc}>
                        以下历史会话在开启 Bots 前创建，尚未写入端到端加密的 Bot 域密钥。请取消勾选需要保持私密的会话，其余会话将一键完成授权。
                    </Text>

                    <View style={styles.toolbar}>
                        <Text style={styles.rowMeta}>
                            已勾选 {selectedCount} / {sessions.length} 个会话
                        </Text>
                        <Pressable
                            onPress={() => {
                                if (excludedIds.size === 0) {
                                    setExcludedIds(new Set(sessions.map((s) => s.id)));
                                } else {
                                    setExcludedIds(new Set());
                                }
                            }}
                        >
                            <Text style={styles.toolbarBtn}>
                                {excludedIds.size === 0 ? '全部取消' : '全选'}
                            </Text>
                        </Pressable>
                    </View>

                    <ScrollView style={styles.list}>
                        {sessions.length === 0 ? (
                            <Text style={[styles.desc, { textAlign: 'center', paddingVertical: 20 }]}>
                                所有历史会话均已同步或设置为私密。
                            </Text>
                        ) : (
                            sessions.map((s) => {
                                const checked = !excludedIds.has(s.id);
                                const machine = s.metadata?.machineId
                                    ? (machineNames.get(s.metadata.machineId) ?? s.metadata.machineId)
                                    : '未知节点';
                                return (
                                    <Pressable
                                        key={s.id}
                                        style={styles.row}
                                        onPress={() => toggleId(s.id)}
                                    >
                                        <Ionicons
                                            name={checked ? 'checkbox' : 'square-outline'}
                                            size={18}
                                            color={checked ? theme.colors.textLink : theme.colors.textSecondary}
                                        />
                                        <View style={styles.rowInfo}>
                                            <Text style={styles.rowName} numberOfLines={1}>
                                                {getSessionName(s)}
                                            </Text>
                                            <Text style={styles.rowMeta} numberOfLines={1}>
                                                {machine} · {checked ? '将授权给 Bot' : '保持🔒私密隔离'}
                                            </Text>
                                        </View>
                                    </Pressable>
                                );
                            })
                        )}
                    </ScrollView>

                    <View style={styles.footer}>
                        <Pressable style={styles.cancelBtn} onPress={onClose} disabled={syncing}>
                            <Text style={styles.cancelText}>稍后再说</Text>
                        </Pressable>
                        <Pressable
                            style={[styles.confirmBtn, (syncing || selectedCount === 0) && { opacity: 0.5 }]}
                            onPress={() => void handleConfirm()}
                            disabled={syncing || selectedCount === 0}
                        >
                            {syncing ? (
                                <ActivityIndicator size="small" color="#FFFFFF" />
                            ) : (
                                <Ionicons name="key-outline" size={15} color="#FFFFFF" />
                            )}
                            <Text style={styles.confirmText}>
                                {syncing ? '加密同步中…' : `授权所选 (${selectedCount})`}
                            </Text>
                        </Pressable>
                    </View>
                </View>
            </View>
        </RNModal>
    );
});
