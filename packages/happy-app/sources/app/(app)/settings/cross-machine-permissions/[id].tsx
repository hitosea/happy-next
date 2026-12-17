import * as React from 'react';
import { KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    type CrossMachineAction,
    type CrossMachineAgent,
    type CrossMachineCapability,
    type CrossMachineRule,
} from 'happy-wire';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { useAllMachines, useSettingMutable } from '@/sync/storage';
import { isRunningOnMac } from '@/utils/platform';
import { t } from '@/text';
import { ActionSegmentedControl } from '@/components/crossMachine/ActionSegmentedControl';
import {
    CrossMachinePickerSheet,
    useCrossMachinePickerOptions,
} from '@/components/crossMachine/CrossMachinePickerSheet';
import {
    buildMachineNameMap,
    createCrossMachineRuleId,
    formatAgentsSummary,
    formatCapabilitiesSummary,
    formatMachineIdsLabel,
} from '@/components/crossMachine/crossMachineMeta';

type PickerField = 'source' | 'target' | 'agent' | 'capability';

function toggleItem<T extends string>(list: readonly T[], item: T): T[] {
    return list.includes(item)
        ? list.filter((entry) => entry !== item)
        : [...list, item];
}

/**
 * Add / Edit a single cross-machine authorization rule.
 * Compact 1-screen native form: segmented action + 4 summary rows opening `CrossMachinePickerSheet`
 * + note/enabled + delete.
 */
export default React.memo(function CrossMachineRuleEditScreen() {
    const { id } = useLocalSearchParams<{ id?: string }>();
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const useNativeKeyboardInsets = Platform.OS === 'ios' && !isRunningOnMac();
    const machines = useAllMachines();
    const machineNameMap = React.useMemo(() => buildMachineNameMap(machines), [machines]);
    const [policy, setPolicy] = useSettingMutable('crossMachinePolicy');

    const isDefault = id === 'default';
    const isNew = !id || id === 'new';
    const existing = React.useMemo(
        () => (isNew || isDefault ? undefined : policy.rules.find((r) => r.id === id)),
        [isNew, isDefault, policy.rules, id],
    );

    const [action, setAction] = React.useState<CrossMachineAction>(
        isDefault ? policy.defaultAction : (existing?.action ?? 'allow'),
    );
    const [sourceMachineIds, setSourceMachineIds] = React.useState<string[]>(existing?.sourceMachineIds ?? []);
    const [targetMachineIds, setTargetMachineIds] = React.useState<string[]>(existing?.targetMachineIds ?? []);
    const [agents, setAgents] = React.useState<CrossMachineAgent[]>(existing?.agents ?? []);
    const [capabilities, setCapabilities] = React.useState<CrossMachineCapability[]>(existing?.capabilities ?? []);
    const [note, setNote] = React.useState<string>(existing?.note ?? '');
    const [enabled, setEnabled] = React.useState<boolean>(existing?.enabled ?? true);

    const [pickerField, setPickerField] = React.useState<PickerField>('source');
    const [pickerVisible, setPickerVisible] = React.useState(false);

    const openPicker = React.useCallback((field: PickerField) => {
        setPickerField(field);
        setPickerVisible(true);
    }, []);

    const handleSave = React.useCallback(() => {
        if (isDefault) {
            if (action !== policy.defaultAction) {
                setPolicy({ ...policy, defaultAction: action });
            }
            router.back();
            return;
        }
        const trimmedNote = note.trim();
        const saved: CrossMachineRule = {
            id: existing?.id ?? createCrossMachineRuleId(),
            enabled,
            sourceMachineIds,
            targetMachineIds,
            agents,
            capabilities,
            action,
            ...(trimmedNote ? { note: trimmedNote } : {}),
        };
        const exists = policy.rules.some((r) => r.id === saved.id);
        setPolicy({
            ...policy,
            rules: exists
                ? policy.rules.map((r) => (r.id === saved.id ? saved : r))
                : [...policy.rules, saved],
        });
        router.back();
    }, [action, agents, capabilities, enabled, existing?.id, isDefault, note, policy, router, setPolicy, sourceMachineIds, targetMachineIds]);

    const handleDelete = React.useCallback(async () => {
        if (!existing) return;
        const confirmed = await Modal.confirm(
            t('settingsCrossMachine.deleteConfirmTitle'),
            t('settingsCrossMachine.deleteConfirmMessage'),
            {
                confirmText: t('common.delete'),
                cancelText: t('common.cancel'),
                destructive: true,
            },
        );
        if (!confirmed) return;
        setPolicy({
            ...policy,
            rules: policy.rules.filter((r) => r.id !== existing.id),
        });
        router.back();
    }, [existing, policy, router, setPolicy]);

    const { machineOptions, agentOptions, capabilityOptions } = useCrossMachinePickerOptions(machines);

    const pickerConfig = React.useMemo(() => {
        switch (pickerField) {
            case 'source':
                return {
                    title: t('settingsCrossMachine.sourceMachine'),
                    footer: t('settingsCrossMachine.sourceMachineHint'),
                    options: machineOptions,
                    anyLabel: t('settingsCrossMachine.anyMachine'),
                    anyIcon: <Ionicons name="globe-outline" size={24} color={theme.colors.textSecondary} />,
                    selectedValues: sourceMachineIds,
                    onToggle: (v: string) => setSourceMachineIds((prev) => toggleItem(prev, v)),
                    onClear: () => setSourceMachineIds([]),
                };
            case 'target':
                return {
                    title: t('settingsCrossMachine.targetMachine'),
                    footer: t('settingsCrossMachine.targetMachineHint'),
                    options: machineOptions,
                    anyLabel: t('settingsCrossMachine.anyMachine'),
                    anyIcon: <Ionicons name="globe-outline" size={24} color={theme.colors.textSecondary} />,
                    selectedValues: targetMachineIds,
                    onToggle: (v: string) => setTargetMachineIds((prev) => toggleItem(prev, v)),
                    onClear: () => setTargetMachineIds([]),
                };
            case 'agent':
                return {
                    title: t('settingsCrossMachine.agent'),
                    footer: t('settingsCrossMachine.agentHint'),
                    options: agentOptions,
                    anyLabel: t('settingsCrossMachine.allAgents'),
                    anyIcon: <Ionicons name="sparkles-outline" size={22} color={theme.colors.textSecondary} />,
                    selectedValues: agents,
                    onToggle: (v: string) => setAgents((prev) => toggleItem(prev, v as CrossMachineAgent)),
                    onClear: () => setAgents([]),
                };
            case 'capability':
                return {
                    title: t('settingsCrossMachine.capability'),
                    footer: t('settingsCrossMachine.capabilityHint'),
                    options: capabilityOptions,
                    anyLabel: t('settingsCrossMachine.allCapabilities'),
                    anyIcon: <Ionicons name="layers-outline" size={22} color={theme.colors.textSecondary} />,
                    selectedValues: capabilities,
                    onToggle: (v: string) => setCapabilities((prev) => toggleItem(prev, v as CrossMachineCapability)),
                    onClear: () => setCapabilities([]),
                };
        }
    }, [
        agentOptions,
        agents,
        capabilities,
        capabilityOptions,
        machineOptions,
        pickerField,
        sourceMachineIds,
        targetMachineIds,
        theme.colors.textSecondary,
    ]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: isDefault
                        ? t('settingsCrossMachine.defaultGroupTitle')
                        : isNew
                            ? t('settingsCrossMachine.sheetAddTitle')
                            : t('settingsCrossMachine.sheetEditTitle'),
                    headerRight: () => (
                        <Pressable
                            onPress={handleSave}
                            hitSlop={10}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.save')}
                            style={({ pressed }) => [
                                styles.headerSaveButton,
                                pressed && styles.pressed,
                            ]}
                        >
                            <Text style={styles.headerSaveText}>{t('common.save')}</Text>
                        </Pressable>
                    ),
                }}
            />

            <KeyboardAvoidingView
                enabled={!useNativeKeyboardInsets}
                style={styles.keyboardAvoidingView}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            >
                <ItemList
                    style={{ flex: 1, paddingTop: 0 }}
                    keyboardShouldPersistTaps="handled"
                    automaticallyAdjustKeyboardInsets={useNativeKeyboardInsets}
                >
                    {/* Action */}
                    <ItemGroup title={t('settingsCrossMachine.actionLabel')}>
                        <ActionSegmentedControl
                            value={action}
                            onChange={setAction}
                        />
                    </ItemGroup>

                    {/* Compact 4-row Match Conditions */}
                    <ItemGroup
                        title={t('settingsCrossMachine.conditionsGroupTitle')}
                        footer={
                            isDefault
                                ? t('settingsCrossMachine.defaultGroupFooter')
                                : t('settingsCrossMachine.conditionsGroupFooter')
                        }
                    >
                        <Item
                            title={t('settingsCrossMachine.sourceMachine')}
                            icon={<Ionicons name="desktop-outline" size={24} color="#007AFF" />}
                            detail={isDefault ? t('settingsCrossMachine.anyMachine') : formatMachineIdsLabel(sourceMachineIds, machineNameMap)}
                            detailStyle={!isDefault && sourceMachineIds.length > 0 ? { color: theme.colors.text } : undefined}
                            disabled={isDefault}
                            showChevron={!isDefault}
                            onPress={isDefault ? undefined : () => openPicker('source')}
                        />
                        <Item
                            title={t('settingsCrossMachine.targetMachine')}
                            icon={<Ionicons name="locate-outline" size={24} color="#34C759" />}
                            detail={isDefault ? t('settingsCrossMachine.anyMachine') : formatMachineIdsLabel(targetMachineIds, machineNameMap)}
                            detailStyle={!isDefault && targetMachineIds.length > 0 ? { color: theme.colors.text } : undefined}
                            disabled={isDefault}
                            showChevron={!isDefault}
                            onPress={isDefault ? undefined : () => openPicker('target')}
                        />
                        <Item
                            title={t('settingsCrossMachine.agent')}
                            icon={<Ionicons name="sparkles-outline" size={24} color="#5856D6" />}
                            detail={isDefault ? t('settingsCrossMachine.allAgents') : formatAgentsSummary(agents)}
                            detailStyle={!isDefault && agents.length > 0 ? { color: theme.colors.text } : undefined}
                            disabled={isDefault}
                            showChevron={!isDefault}
                            onPress={isDefault ? undefined : () => openPicker('agent')}
                        />
                        <Item
                            title={t('settingsCrossMachine.capability')}
                            icon={<Ionicons name="layers-outline" size={24} color="#FF9500" />}
                            detail={isDefault ? t('settingsCrossMachine.allCapabilities') : formatCapabilitiesSummary(capabilities)}
                            detailStyle={!isDefault && capabilities.length > 0 ? { color: theme.colors.text } : undefined}
                            disabled={isDefault}
                            showChevron={!isDefault}
                            onPress={isDefault ? undefined : () => openPicker('capability')}
                        />
                    </ItemGroup>

                    {/* Note & Enabled (custom rules only) */}
                    {!isDefault && (
                        <ItemGroup title={t('settingsCrossMachine.noteLabel')}>
                            <View style={styles.inputRow}>
                                <TextInput
                                    value={note}
                                    onChangeText={setNote}
                                    placeholder={t('settingsCrossMachine.notePlaceholder')}
                                    placeholderTextColor={theme.colors.textSecondary}
                                    maxLength={120}
                                    returnKeyType="done"
                                    style={styles.noteInput}
                                />
                            </View>
                            {existing && (
                                <Item
                                    title={t('settingsCrossMachine.enabledLabel')}
                                    rightElement={
                                        <Switch value={enabled} onValueChange={setEnabled} />
                                    }
                                    showChevron={false}
                                />
                            )}
                        </ItemGroup>
                    )}

                    {/* Danger zone (edit custom rule only) */}
                    {!isDefault && existing && (
                        <ItemGroup>
                            <Item
                                title={t('settingsCrossMachine.deleteRule')}
                                icon={
                                    <Ionicons
                                        name="trash-outline"
                                        size={22}
                                        color={theme.colors.textDestructive}
                                    />
                                }
                                destructive
                                showChevron={false}
                                onPress={() => void handleDelete()}
                            />
                        </ItemGroup>
                    )}
                </ItemList>
            </KeyboardAvoidingView>

            {!isDefault && (
                <CrossMachinePickerSheet
                    visible={pickerVisible}
                    title={pickerConfig.title}
                    footer={pickerConfig.footer}
                    mode="multi"
                    options={pickerConfig.options}
                    anyLabel={pickerConfig.anyLabel}
                    anyIcon={pickerConfig.anyIcon}
                    selectedValues={pickerConfig.selectedValues}
                    onToggleMulti={pickerConfig.onToggle}
                    onClearMulti={pickerConfig.onClear}
                    onClose={() => setPickerVisible(false)}
                />
            )}
        </>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    keyboardAvoidingView: {
        flex: 1,
    },
    headerSaveButton: {
        paddingHorizontal: 10,
        paddingVertical: 6,
    },
    headerSaveText: {
        fontSize: 16,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    pressed: {
        opacity: 0.6,
    },
    inputRow: {
        paddingHorizontal: 16,
        paddingVertical: Platform.select({ ios: 12, default: 10 }),
        backgroundColor: theme.colors.surface,
    },
    noteInput: {
        fontSize: Platform.select({ ios: 17, default: 16 }),
        color: theme.colors.text,
        ...Typography.default(),
    },
}));
