import * as React from 'react';
import { Platform, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    evaluateCrossMachinePolicy,
    type CrossMachineAgent,
    type CrossMachineCapability,
    type CrossMachineEvaluationResult,
} from 'happy-wire';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { RoundButton } from '@/components/RoundButton';
import { layout } from '@/components/layout';
import { useAllMachines, useSetting } from '@/sync/storage';
import { t } from '@/text';
import { CrossMachineAgentIcon } from '@/components/crossMachine/CrossMachineAgentIcon';
import {
    CrossMachinePickerSheet,
    useCrossMachinePickerOptions,
} from '@/components/crossMachine/CrossMachinePickerSheet';
import {
    buildMachineNameMap,
    formatRuleSubtitle,
    formatRuleTitle,
    getCrossMachineActionColors,
    getCrossMachineActionIcon,
    getCrossMachineActionLabel,
    getCrossMachineAgentLabel,
    getCrossMachineCapabilityIcon,
    getCrossMachineCapabilityLabel,
} from '@/components/crossMachine/crossMachineMeta';

type TestPickerField = 'source' | 'target' | 'agent' | 'capability';

/**
 * Dedicated screen for simulating a cross-machine call and inspecting
 * which firewall rule matches after tapping "Test".
 * Compact 4-row summary + bottom-sheet picker keeps inputs, Test button, and result on one screen.
 */
export default React.memo(function CrossMachineRuleTestScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const machines = useAllMachines();
    const machineNameMap = React.useMemo(() => buildMachineNameMap(machines), [machines]);
    const policy = useSetting('crossMachinePolicy');

    const [sourceMachineId, setSourceMachineId] = React.useState<string>(() => machines[0]?.id ?? '');
    const [targetMachineId, setTargetMachineId] = React.useState<string>(
        () => machines[1]?.id ?? machines[0]?.id ?? '',
    );
    const [agent, setAgent] = React.useState<CrossMachineAgent>('claude');
    const [capability, setCapability] = React.useState<CrossMachineCapability>('exec');

    const [pickerField, setPickerField] = React.useState<TestPickerField>('source');
    const [pickerVisible, setPickerVisible] = React.useState(false);

    const [evaluated, setEvaluated] = React.useState<{
        result: CrossMachineEvaluationResult;
        signature: string;
    } | null>(null);

    React.useEffect(() => {
        if (machines.length > 0 && !sourceMachineId) {
            setSourceMachineId(machines[0].id);
        }
        if (machines.length > 1 && !targetMachineId) {
            setTargetMachineId(machines[1].id);
        } else if (machines.length === 1 && !targetMachineId) {
            setTargetMachineId(machines[0].id);
        }
    }, [machines, sourceMachineId, targetMachineId]);

    const openPicker = React.useCallback((field: TestPickerField) => {
        setPickerField(field);
        setPickerVisible(true);
    }, []);

    const currentSignature = `${sourceMachineId}|${targetMachineId}|${agent}|${capability}|${JSON.stringify(policy)}`;
    const canRunTest = Boolean(targetMachineId);
    const isStale = Boolean(evaluated && evaluated.signature !== currentSignature);

    const handleRunTest = React.useCallback(() => {
        if (!targetMachineId) return;
        const result = evaluateCrossMachinePolicy(policy, {
            sourceMachineId: sourceMachineId || null,
            targetMachineId,
            agent,
            capability,
        });
        setEvaluated({ result, signature: currentSignature });
    }, [agent, capability, currentSignature, policy, sourceMachineId, targetMachineId]);

    const { renderMachineIcon, machineOptions, agentOptions, capabilityOptions } = useCrossMachinePickerOptions(machines);

    const pickerConfig = React.useMemo(() => {
        switch (pickerField) {
            case 'source':
                return {
                    title: t('settingsCrossMachine.sourceMachine'),
                    options: machineOptions,
                    selectedValues: sourceMachineId ? [sourceMachineId] : [],
                    onSelect: (v: string) => setSourceMachineId(v),
                };
            case 'target':
                return {
                    title: t('settingsCrossMachine.targetMachine'),
                    options: machineOptions,
                    selectedValues: targetMachineId ? [targetMachineId] : [],
                    onSelect: (v: string) => setTargetMachineId(v),
                };
            case 'agent':
                return {
                    title: t('settingsCrossMachine.agent'),
                    options: agentOptions,
                    selectedValues: [agent],
                    onSelect: (v: string) => setAgent(v as CrossMachineAgent),
                };
            case 'capability':
                return {
                    title: t('settingsCrossMachine.capability'),
                    options: capabilityOptions,
                    selectedValues: [capability],
                    onSelect: (v: string) => setCapability(v as CrossMachineCapability),
                };
        }
    }, [agent, agentOptions, capability, capabilityOptions, machineOptions, pickerField, sourceMachineId, targetMachineId]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: t('settingsCrossMachine.testMatchTitle'),
                }}
            />

            <ItemList style={{ paddingTop: 0 }}>
                {machines.length === 0 ? (
                    <ItemGroup footer={t('settingsCrossMachine.testNeedMachine')}>
                        <Item
                            title={t('settingsCrossMachine.testMatchTitle')}
                            subtitle={t('settingsCrossMachine.testNeedMachine')}
                            icon={<Ionicons name="desktop-outline" size={24} color={theme.colors.textSecondary} />}
                            showChevron={false}
                        />
                    </ItemGroup>
                ) : (
                    <>
                        {/* Compact 4-row Simulated Call */}
                        <ItemGroup
                            title={t('settingsCrossMachine.testCallGroupTitle')}
                            footer={!evaluated ? t('settingsCrossMachine.testEmptyHint') : undefined}
                        >
                            <Item
                                title={t('settingsCrossMachine.sourceMachine')}
                                icon={sourceMachineId ? renderMachineIcon(sourceMachineId) : <Ionicons name="desktop-outline" size={24} color={theme.colors.textSecondary} />}
                                detail={machineNameMap.get(sourceMachineId) ?? t('settingsCrossMachine.anyMachine')}
                                detailStyle={{ color: theme.colors.text }}
                                onPress={() => openPicker('source')}
                            />
                            <Item
                                title={t('settingsCrossMachine.targetMachine')}
                                icon={targetMachineId ? renderMachineIcon(targetMachineId) : <Ionicons name="desktop-outline" size={24} color={theme.colors.textSecondary} />}
                                detail={machineNameMap.get(targetMachineId) ?? t('settingsCrossMachine.anyMachine')}
                                detailStyle={{ color: theme.colors.text }}
                                onPress={() => openPicker('target')}
                            />
                            <Item
                                title={t('settingsCrossMachine.agent')}
                                icon={<CrossMachineAgentIcon agent={agent} />}
                                detail={getCrossMachineAgentLabel(agent)}
                                detailStyle={{ color: theme.colors.text }}
                                onPress={() => openPicker('agent')}
                            />
                            <Item
                                title={t('settingsCrossMachine.capability')}
                                icon={
                                    <Ionicons
                                        name={getCrossMachineCapabilityIcon(capability)}
                                        size={22}
                                        color={theme.colors.textSecondary}
                                    />
                                }
                                detail={getCrossMachineCapabilityLabel(capability)}
                                detailStyle={{ color: theme.colors.text }}
                                onPress={() => openPicker('capability')}
                            />
                        </ItemGroup>

                        {/* Run Test button */}
                        <View style={styles.buttonWrapper}>
                            <View style={styles.buttonInner}>
                                <RoundButton
                                    title={t('settingsCrossMachine.runTest')}
                                    disabled={!canRunTest}
                                    onPress={handleRunTest}
                                />
                            </View>
                        </View>

                        {/* Result section (shown directly below after tapping Test) */}
                        {evaluated && (() => {
                            const { result } = evaluated;
                            const colors = getCrossMachineActionColors(result.action, theme.dark);
                            const verdictDetail = result.sameMachine
                                ? t('settingsCrossMachine.sameMachineResult')
                                : result.matchedRule
                                    ? t('settingsCrossMachine.matchedRuleResult', { index: result.matchedIndex + 1 })
                                    : t('settingsCrossMachine.matchedDefaultResult');

                            return (
                                <ItemGroup
                                    title={t('settingsCrossMachine.testResultTitle')}
                                    footer={isStale ? t('settingsCrossMachine.testStaleHint') : undefined}
                                >
                                    <Item
                                        title={getCrossMachineActionLabel(result.action)}
                                        titleStyle={{ color: colors.fg, fontWeight: '600' }}
                                        subtitle={verdictDetail}
                                        icon={
                                            <Ionicons
                                                name={getCrossMachineActionIcon(result.action)}
                                                size={26}
                                                color={colors.fg}
                                            />
                                        }
                                        showChevron={false}
                                    />

                                    {!result.sameMachine && result.matchedRule && (
                                        <Item
                                            title={formatRuleTitle(result.matchedRule, result.matchedIndex, machineNameMap)}
                                            subtitle={formatRuleSubtitle(result.matchedRule)}
                                            subtitleLines={2}
                                            detail={getCrossMachineActionLabel(result.matchedRule.action)}
                                            detailStyle={{ color: colors.fg, fontWeight: '500' }}
                                            icon={
                                                <Ionicons
                                                    name={getCrossMachineActionIcon(result.matchedRule.action)}
                                                    size={24}
                                                    color={colors.fg}
                                                />
                                            }
                                            onPress={() => router.push(`/settings/cross-machine-permissions/${encodeURIComponent(result.matchedRule!.id)}`)}
                                        />
                                    )}

                                    {!result.sameMachine && !result.matchedRule && (
                                        <Item
                                            title={t('settingsCrossMachine.defaultRuleTitle')}
                                            subtitle={t('settingsCrossMachine.defaultRuleSubtitle')}
                                            detail={getCrossMachineActionLabel(result.action)}
                                            detailStyle={{ color: colors.fg, fontWeight: '500' }}
                                            icon={
                                                <Ionicons
                                                    name="lock-closed-outline"
                                                    size={24}
                                                    color={colors.fg}
                                                />
                                            }
                                            onPress={() => router.push('/settings/cross-machine-permissions/default')}
                                        />
                                    )}
                                </ItemGroup>
                            );
                        })()}
                    </>
                )}
            </ItemList>

            <CrossMachinePickerSheet
                visible={pickerVisible}
                title={pickerConfig.title}
                mode="single"
                options={pickerConfig.options}
                selectedValues={pickerConfig.selectedValues}
                onSelectSingle={pickerConfig.onSelect}
                onClose={() => setPickerVisible(false)}
            />
        </>
    );
});

const stylesheet = StyleSheet.create({
    buttonWrapper: {
        alignItems: 'center',
        marginTop: Platform.select({ ios: 20, default: 16 }),
        marginBottom: Platform.select({ ios: 4, default: 4 }),
    },
    buttonInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 16, default: 12 }),
    },
});
