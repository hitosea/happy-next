import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    MODEL_LISTING_AGENTS,
    MODEL_MODE_DEFAULT,
    formatModelDisplay,
    getPermissionModesForAgent,
    isModelModeFormat,
    isPermissionModeForAgent,
    parseModelMode,
    type PermissionMode,
    type ProjectAgent,
    type ProjectManagedSettings,
} from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Typography } from '@/constants/Typography';
import { useAgentModels } from '@/hooks/useAgentModels';
import { useSetting } from '@/sync/storage';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import { isAgentChoice } from '@/utils/agentChoice';
import {
    formatAgentLabel,
    formatPermissionModeLabel,
    toPermissionModeAgent,
} from './shared';
import { t } from '@/text';

export interface SessionDefaultsSectionProps {
    machineId: string;
    managedSettings?: ProjectManagedSettings;
    onUpdate: (patch: Partial<ProjectManagedSettings>) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

export const SessionDefaultsSection = React.memo<SessionDefaultsSectionProps>(({
    machineId,
    managedSettings,
    onUpdate,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();
    const lastUsedAgent = useSetting('lastUsedAgent');

    const selectedAgent = managedSettings?.defaultAgent;
    const selectedModelMode = managedSettings?.defaultModelMode;
    const selectedPermissionMode = managedSettings?.defaultPermissionMode;

    // Effective agent used to display contextual model & permission choices when project follows global
    const effectiveAgent: ProjectAgent = React.useMemo(() => {
        if (selectedAgent) return selectedAgent;
        if (isAgentChoice(lastUsedAgent)) return lastUsedAgent;
        return 'claude';
    }, [selectedAgent, lastUsedAgent]);

    const { models: agentModels, loading: modelsLoading } = useAgentModels(machineId, effectiveAgent);

    const permissionModes = React.useMemo(
        () => getPermissionModesForAgent(toPermissionModeAgent(effectiveAgent)),
        [effectiveAgent],
    );

    const handleSelectAgent = React.useCallback((nextAgent: ProjectAgent | undefined) => {
        if (nextAgent === selectedAgent) return;
        const patch: Partial<ProjectManagedSettings> = {
            defaultAgent: nextAgent,
        };
        // Reset pinned model when switching agents so a model from another CLI isn't carried over
        if (selectedModelMode && selectedModelMode !== MODEL_MODE_DEFAULT) {
            patch.defaultModelMode = undefined;
        }
        // Reset permission mode if invalid for the newly selected agent
        if (selectedPermissionMode) {
            const targetAgent = nextAgent ?? (isAgentChoice(lastUsedAgent) ? lastUsedAgent : 'claude');
            if (!isPermissionModeForAgent(toPermissionModeAgent(targetAgent), selectedPermissionMode)) {
                patch.defaultPermissionMode = undefined;
            }
        }
        onUpdate(patch);
    }, [selectedAgent, selectedModelMode, selectedPermissionMode, lastUsedAgent, onUpdate]);

    const handleSelectModel = React.useCallback((mode: string | undefined) => {
        if (mode === selectedModelMode) return;
        onUpdate({ defaultModelMode: mode });
    }, [selectedModelMode, onUpdate]);

    const handleCustomModelPrompt = React.useCallback(async () => {
        const result = await Modal.prompt(
            t('projectSettings.defaults.modelCustomPromptTitle'),
            t('projectSettings.defaults.modelCustomPromptMessage'),
            {
                defaultValue: selectedModelMode && selectedModelMode !== MODEL_MODE_DEFAULT ? selectedModelMode : '',
                placeholder: 'claude-sonnet-4-5',
                confirmText: t('common.save'),
                cancelText: t('common.cancel'),
            },
        );
        if (result === null) return;
        const trimmed = result.trim();
        if (!trimmed) {
            onUpdate({ defaultModelMode: undefined });
            return;
        }
        if (!isModelModeFormat(trimmed)) {
            showToast(t('agentInput.model.customModelInvalid'));
            return;
        }
        onUpdate({ defaultModelMode: trimmed });
    }, [selectedModelMode, onUpdate]);

    const handleSelectPermission = React.useCallback((mode: PermissionMode | undefined) => {
        if (mode === selectedPermissionMode) return;
        onUpdate({ defaultPermissionMode: mode });
    }, [selectedPermissionMode, onUpdate]);

    const hasAnyOverride = Boolean(selectedAgent || selectedModelMode || selectedPermissionMode);

    const handleResetDefaults = React.useCallback(async () => {
        const confirmed = await Modal.confirm(
            t('projectSettings.defaults.resetAllConfirmTitle'),
            t('projectSettings.defaults.resetAllConfirmMessage'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('common.reset'),
                destructive: true,
            },
        );
        if (!confirmed) return;
        onUpdate({
            defaultAgent: undefined,
            defaultModelMode: undefined,
            defaultPermissionMode: undefined,
        });
    }, [onUpdate]);

    // Check if the currently saved model mode is custom (not in listed machine models and not 'default')
    const isCustomSelectedModel = React.useMemo(() => {
        if (!selectedModelMode || selectedModelMode === MODEL_MODE_DEFAULT) return false;
        const parsed = parseModelMode(selectedModelMode, effectiveAgent);
        if (!parsed.model) return false;
        return !(agentModels ?? []).some((m) => m.code === selectedModelMode || m.code === parsed.model);
    }, [selectedModelMode, effectiveAgent, agentModels]);

    const customModelLabel = React.useMemo(() => {
        if (!selectedModelMode || !isCustomSelectedModel) return null;
        const parsed = parseModelMode(selectedModelMode, effectiveAgent);
        return formatModelDisplay(parsed.model, parsed.reasoningEffort, agentModels) ?? selectedModelMode;
    }, [selectedModelMode, isCustomSelectedModel, effectiveAgent, agentModels]);

    return (
        <ItemGroup
            title={t('projectSettings.defaults.sectionTitle')}
            headerStyle={firstGroupHeaderStyle}
            headerAction={
                hasAnyOverride
                    ? {
                        label: t('common.reset'),
                        onPress: handleResetDefaults,
                    }
                    : undefined
            }
            footer={t('projectSettings.defaults.sectionFooter')}
        >
            {/* Default Agent */}
            <View style={[styles.block, styles.rowBorder]}>
                <Text style={styles.fieldLabel}>{t('projectSettings.defaults.agentLabel')}</Text>
                <View style={styles.pillWrap}>
                    <Pressable
                        onPress={() => handleSelectAgent(undefined)}
                        style={[styles.pill, !selectedAgent && styles.pillActive]}
                    >
                        <Text style={[styles.pillText, !selectedAgent && styles.pillTextActive]}>
                            {t('projectSettings.defaults.followGlobal')}
                        </Text>
                    </Pressable>
                    {MODEL_LISTING_AGENTS.map((agent) => {
                        const active = selectedAgent === agent;
                        return (
                            <Pressable
                                key={agent}
                                onPress={() => handleSelectAgent(agent)}
                                style={[styles.pill, active && styles.pillActive]}
                            >
                                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                                    {formatAgentLabel(agent)}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
            </View>

            {/* Default Model */}
            <View style={[styles.block, styles.rowBorder]}>
                <View style={styles.fieldHeaderRow}>
                    <Text style={styles.fieldLabel}>{t('projectSettings.defaults.modelLabel')}</Text>
                    <Text style={styles.fieldHint}>
                        {t('projectSettings.defaults.modelAgentHint', { agent: formatAgentLabel(effectiveAgent) })}
                    </Text>
                </View>

                <View style={styles.pillWrap}>
                    <Pressable
                        onPress={() => handleSelectModel(undefined)}
                        style={[styles.pill, !selectedModelMode && styles.pillActive]}
                    >
                        <Text style={[styles.pillText, !selectedModelMode && styles.pillTextActive]}>
                            {t('projectSettings.defaults.modelFollowGlobal')}
                        </Text>
                    </Pressable>
                    <Pressable
                        onPress={() => handleSelectModel(MODEL_MODE_DEFAULT)}
                        style={[styles.pill, selectedModelMode === MODEL_MODE_DEFAULT && styles.pillActive]}
                    >
                        <Text
                            style={[
                                styles.pillText,
                                selectedModelMode === MODEL_MODE_DEFAULT && styles.pillTextActive,
                            ]}
                        >
                            {t('projectSettings.defaults.modelDefault')}
                        </Text>
                    </Pressable>

                    {(agentModels ?? []).map((model) => {
                        const parsed = selectedModelMode ? parseModelMode(selectedModelMode, effectiveAgent) : null;
                        const active = selectedModelMode === model.code || parsed?.model === model.code;
                        return (
                            <Pressable
                                key={model.code}
                                onPress={() => handleSelectModel(model.code)}
                                style={[styles.pill, active && styles.pillActive]}
                            >
                                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                                    {model.value || model.code}
                                </Text>
                            </Pressable>
                        );
                    })}

                    {isCustomSelectedModel && customModelLabel ? (
                        <Pressable
                            onPress={handleCustomModelPrompt}
                            style={[styles.pill, styles.pillActive]}
                        >
                            <Text style={[styles.pillText, styles.pillTextActive]}>
                                {customModelLabel}
                            </Text>
                        </Pressable>
                    ) : null}

                    <Pressable
                        onPress={handleCustomModelPrompt}
                        style={[styles.pill, styles.pillDashed]}
                    >
                        <EditSquareIcon size={13} color={theme.colors.textSecondary} />
                        <Text style={styles.pillText}>
                            {t('projectSettings.defaults.modelCustomButton')}
                        </Text>
                    </Pressable>
                </View>

                {modelsLoading ? (
                    <View style={styles.loadingRow}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={styles.loadingText}>{t('projectSettings.defaults.modelLoading')}</Text>
                    </View>
                ) : null}
            </View>

            {/* Default Permission Mode */}
            <View style={styles.block}>
                <Text style={styles.fieldLabel}>{t('projectSettings.defaults.permissionLabel')}</Text>
                <View style={styles.pillWrap}>
                    <Pressable
                        onPress={() => handleSelectPermission(undefined)}
                        style={[styles.pill, !selectedPermissionMode && styles.pillActive]}
                    >
                        <Text style={[styles.pillText, !selectedPermissionMode && styles.pillTextActive]}>
                            {t('projectSettings.defaults.followGlobal')}
                        </Text>
                    </Pressable>
                    {permissionModes.map((mode) => {
                        const active = selectedPermissionMode === mode;
                        return (
                            <Pressable
                                key={mode}
                                onPress={() => handleSelectPermission(mode)}
                                style={[styles.pill, active && styles.pillActive]}
                            >
                                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                                    {formatPermissionModeLabel(effectiveAgent, mode)}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
            </View>
        </ItemGroup>
    );
});

const styles = StyleSheet.create((theme) => ({
    block: {
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    fieldHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 6,
    },
    fieldLabel: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    fieldHint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    pillWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 7,
    },
    pill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
    },
    pillDashed: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    pillActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    pillText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    pillTextActive: {
        color: theme.colors.button.primary.tint,
    },
    loadingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    loadingText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
