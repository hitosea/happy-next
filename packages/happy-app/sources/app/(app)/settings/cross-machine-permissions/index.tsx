import * as React from 'react';
import { Platform, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { CrossMachineRule } from 'happy-wire';
import { HeaderActionButton } from '@/components/NativeMenu';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { SortableList } from '@/components/SortableList';
import { useAllMachines, useSettingMutable } from '@/sync/storage';
import { t } from '@/text';
import {
    buildMachineNameMap,
    formatRuleSubtitle,
    formatRuleTitle,
    getCrossMachineActionColors,
    getCrossMachineActionIcon,
    getCrossMachineActionLabel,
} from '@/components/crossMachine/crossMachineMeta';

const ruleKey = (rule: CrossMachineRule) => rule.id;

export default React.memo(function CrossMachinePermissionsScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const machines = useAllMachines();
    const machineNameMap = React.useMemo(() => buildMachineNameMap(machines), [machines]);

    const [policy, setPolicy] = useSettingMutable('crossMachinePolicy');
    const [reordering, setReordering] = React.useState(false);

    React.useEffect(() => {
        if (policy.rules.length < 2 && reordering) {
            setReordering(false);
        }
    }, [policy.rules.length, reordering]);

    const handleAddRule = React.useCallback(() => {
        router.push('/settings/cross-machine-permissions/new');
    }, [router]);

    const handleOpenTest = React.useCallback(() => {
        router.push('/settings/cross-machine-permissions/test');
    }, [router]);

    const handleReorderRules = React.useCallback(
        (orderedIds: string[]) => {
            const byId = new Map(policy.rules.map((r) => [r.id, r]));
            const reordered: CrossMachineRule[] = [];
            for (const id of orderedIds) {
                const found = byId.get(id);
                if (found) {
                    reordered.push(found);
                    byId.delete(id);
                }
            }
            for (const remaining of byId.values()) {
                reordered.push(remaining);
            }
            setPolicy({ ...policy, rules: reordered });
        },
        [policy, setPolicy],
    );

    // Matches `SettingsView`'s machine rows: plain native `Item` rows that carry
    // the drag handle in place of the chevron while reordering.
    const renderRuleItem = (
        rule: CrossMachineRule,
        index: number,
        reorderHandle?: React.ReactNode,
        isLast?: boolean,
    ) => {
        const colors = getCrossMachineActionColors(rule.action, theme.dark);
        const tint = rule.enabled ? colors.fg : theme.colors.textSecondary;

        return (
            <Item
                key={rule.id}
                title={formatRuleTitle(rule, index, machineNameMap)}
                subtitle={formatRuleSubtitle(rule)}
                subtitleLines={2}
                detail={reorderHandle ? undefined : getCrossMachineActionLabel(rule.action)}
                detailStyle={{ color: tint, fontWeight: '500' }}
                icon={
                    <Ionicons
                        name={getCrossMachineActionIcon(rule.action)}
                        size={26}
                        color={tint}
                    />
                }
                style={!rule.enabled ? styles.disabledRow : undefined}
                onPress={reorderHandle ? undefined : () => router.push(`/settings/cross-machine-permissions/${encodeURIComponent(rule.id)}`)}
                showChevron={!reorderHandle}
                showDivider={reorderHandle ? !isLast : undefined}
                rightElement={reorderHandle}
            />
        );
    };

    const defaultColors = getCrossMachineActionColors(policy.defaultAction, theme.dark);

    return (
        <>
            {/* Header right follows `SettingsHeaderRight`'s two-button sizing & spacing */}
            <Stack.Screen
                options={{
                    headerTitle: t('settingsCrossMachine.title'),
                    headerRight: () => (
                        <View style={styles.headerButtons}>
                            <HeaderActionButton
                                onPress={handleOpenTest}
                                hitSlop={15}
                                accessibilityLabel={t('settingsCrossMachine.testMatchTitle')}
                                style={[styles.headerButton, styles.leadingHeaderButton]}
                            >
                                <Ionicons
                                    name="flask-outline"
                                    size={Platform.OS === 'android' ? 20 : 22}
                                    color={theme.colors.header.tint}
                                />
                            </HeaderActionButton>
                            <HeaderActionButton
                                onPress={handleAddRule}
                                hitSlop={15}
                                accessibilityLabel={t('settingsCrossMachine.addRule')}
                                style={styles.headerButton}
                            >
                                <Ionicons
                                    name="add"
                                    size={26}
                                    color={theme.colors.header.tint}
                                />
                            </HeaderActionButton>
                        </View>
                    ),
                }}
            />

            <ItemList style={{ paddingTop: 0 }}>
                {/* Custom ordered rules */}
                {policy.rules.length > 0 && (
                    <ItemGroup
                        title={t('settingsCrossMachine.rulesGroupTitle')}
                        footer={t('settingsCrossMachine.rulesGroupFooter')}
                        headerAction={
                            policy.rules.length >= 2
                                ? {
                                    label: reordering
                                        ? t('settingsCrossMachine.reorderDone')
                                        : t('settingsCrossMachine.reorder'),
                                    highlighted: reordering,
                                    onPress: () => setReordering((v) => !v),
                                }
                                : undefined
                        }
                    >
                        {reordering ? (
                            <SortableList
                                items={policy.rules}
                                keyOf={ruleKey}
                                onReorder={handleReorderRules}
                                renderHandle={(dragging) => (
                                    <View style={{ padding: 6 }}>
                                        <Ionicons
                                            name="reorder-three-outline"
                                            size={24}
                                            color={dragging ? theme.colors.textLink : theme.colors.textSecondary}
                                        />
                                    </View>
                                )}
                                renderItem={(rule, handle, _dragging, isLast) => {
                                    const idx = policy.rules.findIndex((r) => r.id === rule.id);
                                    return renderRuleItem(rule, idx, handle, isLast);
                                }}
                            />
                        ) : (
                            policy.rules.map((rule, index) => renderRuleItem(rule, index))
                        )}
                    </ItemGroup>
                )}

                {/* Pinned Default Fallback Rule (matches rule row layout, opens edit screen with locked conditions) */}
                <ItemGroup
                    title={t('settingsCrossMachine.defaultGroupTitle')}
                    footer={
                        policy.rules.length === 0
                            ? `${t('settingsCrossMachine.emptySubtitle')} · ${t('settingsCrossMachine.defaultGroupFooter')}`
                            : t('settingsCrossMachine.defaultGroupFooter')
                    }
                >
                    <Item
                        title={t('settingsCrossMachine.defaultRuleTitle')}
                        subtitle={t('settingsCrossMachine.defaultRuleSubtitle')}
                        detail={getCrossMachineActionLabel(policy.defaultAction)}
                        detailStyle={{ color: defaultColors.fg, fontWeight: '500' }}
                        icon={
                            <Ionicons
                                name="lock-closed-outline"
                                size={24}
                                color={defaultColors.fg}
                            />
                        }
                        onPress={() => router.push('/settings/cross-machine-permissions/default')}
                    />
                </ItemGroup>
            </ItemList>
        </>
    );
});

const stylesheet = StyleSheet.create({
    headerButtons: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    headerButton: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    leadingHeaderButton: {
        marginRight: Platform.OS === 'web' ? 8 : 4,
    },
    disabledRow: {
        opacity: 0.5,
    },
});
