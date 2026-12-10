import React from 'react';
import {
    ActivityIndicator,
    Pressable,
    View,
} from 'react-native';
import { BottomSheetModal, BottomSheetScrollView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { sheetFill, sheetSafeAreaBottom } from '@/components/glassSheet';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { getSessionName } from '@/utils/sessionUtils';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import {
    listUnsyncedHistoricalSessions,
    syncExistingSessionsBotKeys,
} from '@/sync/bots/botOps';
import { SessionAgentCircleIcon } from './BotVisuals';

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    heading: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 18,
        paddingBottom: 10,
    },
    title: {
        fontSize: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    close: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: sheetFill(theme.colors.surface),
    },
    summaryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 18,
        paddingBottom: 10,
        gap: 12,
    },
    summary: {
        flex: 1,
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    selectAll: {
        fontSize: 13,
        color: theme.colors.textLink,
        ...Typography.default('medium'),
    },
    items: {
        paddingBottom: 12,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: 58,
        paddingHorizontal: 18,
        paddingVertical: 9,
    },
    rowPressed: {
        backgroundColor: sheetFill(theme.colors.surface),
    },
    rowInfo: {
        flex: 1,
        minWidth: 0,
    },
    rowName: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    rowMeta: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    emptyBox: {
        paddingVertical: 40,
        paddingHorizontal: 24,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
    },
    emptyText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
    footer: {
        flexDirection: 'row',
        gap: 10,
        paddingHorizontal: 18,
        paddingTop: 10,
    },
    cancelBtn: {
        flex: 1,
        height: 44,
        borderRadius: 12,
        backgroundColor: sheetFill(theme.colors.surface),
        alignItems: 'center',
        justifyContent: 'center',
    },
    cancelText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    confirmBtn: {
        flex: 1,
        height: 44,
        borderRadius: 12,
        backgroundColor: theme.colors.textLink,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
    },
    confirmText: {
        fontSize: 15,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
}));

/**
 * Shared AppBottomSheet (matching `MachineSwitcherSheet` 1:1 in backdrop, glass card, and animation)
 * for selecting which active historical sessions are visible to Bots.
 */
export const BotOnboardingSyncModal = React.memo(({
    visible,
    onClose,
}: {
    visible: boolean;
    onClose: () => void;
}) => {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const machineNames = useMachineNameMap();
    const sheetRef = React.useRef<BottomSheetModal>(null);

    const [sessions, setSessions] = React.useState<Session[]>([]);
    const [excludedIds, setExcludedIds] = React.useState<Set<string>>(() => new Set());
    const [syncing, setSyncing] = React.useState(false);

    React.useEffect(() => {
        if (visible) {
            setSessions(listUnsyncedHistoricalSessions());
            setExcludedIds(new Set());
            sheetRef.current?.present();
        } else {
            sheetRef.current?.dismiss();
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
                '授权已完成',
                `已授权 ${updatedCount} 个活跃会话给 Bot；取消勾选的 ${excludedIds.size} 个会话保持私密。`,
            );
        } catch (err) {
            Modal.alert('同步失败', err instanceof Error ? err.message : String(err));
        } finally {
            setSyncing(false);
        }
    };

    return (
        <AppBottomSheet
            ref={sheetRef}
            snapPoints={['65%']}
            enableDynamicSizing={false}
            onDismiss={onClose}
        >
            <View style={styles.container}>
                <View style={styles.heading}>
                    <Text style={styles.title}>同步活跃历史会话</Text>
                    <Pressable
                        onPress={() => sheetRef.current?.dismiss()}
                        disabled={syncing}
                        hitSlop={8}
                        style={styles.close}
                        accessibilityRole="button"
                        accessibilityLabel="关闭"
                    >
                        <Ionicons name="close" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>

                <View style={styles.summaryRow}>
                    <Text style={styles.summary} numberOfLines={2}>
                        {sessions.length > 0
                            ? `勾选允许 Bot 查看的活跃会话（已选 ${selectedCount}/${sessions.length}）`
                            : '取消勾选的会话将保持私密，Bot 不可见'}
                    </Text>
                    {sessions.length > 0 && (
                        <Pressable
                            hitSlop={8}
                            onPress={() => {
                                if (excludedIds.size === 0) {
                                    setExcludedIds(new Set(sessions.map((s) => s.id)));
                                } else {
                                    setExcludedIds(new Set());
                                }
                            }}
                        >
                            <Text style={styles.selectAll}>
                                {excludedIds.size === 0 ? '取消全选' : '全选'}
                            </Text>
                        </Pressable>
                    )}
                </View>

                <BottomSheetScrollView
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={styles.items}
                >
                    {sessions.length === 0 ? (
                        <View style={styles.emptyBox}>
                            <Ionicons name="checkmark-circle-outline" size={28} color={theme.colors.textSecondary} />
                            <Text style={styles.emptyText}>当前所有活跃会话均已完成同步</Text>
                        </View>
                    ) : (
                        sessions.map((s) => {
                            const checked = !excludedIds.has(s.id);
                            const machine = s.metadata?.machineId
                                ? (machineNames.get(s.metadata.machineId) ?? s.metadata.machineId)
                                : '未知节点';
                            return (
                                <Pressable
                                    key={s.id}
                                    style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                                    onPress={() => toggleId(s.id)}
                                >
                                    <SessionAgentCircleIcon
                                        sessionId={s.id}
                                        flavor={s.metadata?.flavor}
                                        size={32}
                                        connected={s.presence === 'online'}
                                    />
                                    <View style={styles.rowInfo}>
                                        <Text style={styles.rowName} numberOfLines={1}>
                                            {getSessionName(s)}
                                        </Text>
                                        <Text style={styles.rowMeta} numberOfLines={1}>
                                            {machine} · {checked ? '允许 Bot 查看' : '保持私密'}
                                        </Text>
                                    </View>
                                    <Ionicons
                                        name={checked ? 'checkmark-circle' : 'ellipse-outline'}
                                        size={22}
                                        color={checked ? theme.colors.textLink : theme.colors.textSecondary}
                                    />
                                </Pressable>
                            );
                        })
                    )}
                </BottomSheetScrollView>

                <View style={[styles.footer, { paddingBottom: Math.max(sheetSafeAreaBottom(safeArea.bottom), 12) }]}>
                    <Pressable
                        style={({ pressed }) => [styles.cancelBtn, pressed && { opacity: 0.8 }]}
                        onPress={() => sheetRef.current?.dismiss()}
                        disabled={syncing}
                    >
                        <Text style={styles.cancelText}>稍后再说</Text>
                    </Pressable>
                    <Pressable
                        style={({ pressed }) => [
                            styles.confirmBtn,
                            (syncing || selectedCount === 0) && { opacity: 0.45 },
                            pressed && !syncing && selectedCount > 0 && { opacity: 0.85 },
                        ]}
                        onPress={() => void handleConfirm()}
                        disabled={syncing || selectedCount === 0}
                    >
                        {syncing && <ActivityIndicator size="small" color="#FFFFFF" />}
                        <Text style={styles.confirmText}>
                            {syncing ? '同步中…' : `确认授权 (${selectedCount})`}
                        </Text>
                    </Pressable>
                </View>
            </View>
        </AppBottomSheet>
    );
});
