import * as React from 'react';
import { Pressable, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { ProjectEnvVar, ProjectManagedSettings } from 'happy-wire';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { showToast } from '@/components/Toast';
import { useSetting } from '@/sync/storage';
import { filterQuickCommands } from '@/utils/quickCommands';
import { EmptySectionContent } from './shared';
import { t } from '@/text';

export interface ProjectEnvAndCommandsSectionProps {
    managedSettings?: ProjectManagedSettings;
    projectRepoKeys: readonly string[];
    onUpdateEnvVars: (nextEnvVars: ProjectEnvVar[] | undefined) => void;
    addFormOpen: boolean;
    onAddFormOpenChange: (open: boolean) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

const VALID_ENV_KEY_RE = /^[^\s=]+$/;

export const ProjectEnvAndCommandsSection = React.memo<ProjectEnvAndCommandsSectionProps>(({
    managedSettings,
    projectRepoKeys,
    onUpdateEnvVars,
    addFormOpen,
    onAddFormOpenChange,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();
    const router = useRouter();
    const quickCommands = useSetting('quickCommands');

    const envVars = React.useMemo(
        () => managedSettings?.envVars ?? [],
        [managedSettings?.envVars],
    );

    const [newKey, setNewKey] = React.useState('');
    const [newValue, setNewValue] = React.useState('');
    const [newSecret, setNewSecret] = React.useState(false);
    const [revealedKeys, setRevealedKeys] = React.useState<Record<string, boolean>>({});

    const handleCancelAdd = React.useCallback(() => {
        setNewKey('');
        setNewValue('');
        setNewSecret(false);
        onAddFormOpenChange(false);
    }, [onAddFormOpenChange]);

    const handleAddEnvVar = React.useCallback(() => {
        const trimmedKey = newKey.trim();
        if (!trimmedKey || !VALID_ENV_KEY_RE.test(trimmedKey)) {
            showToast(t('projectSettings.envAndCommands.invalidKeyToast'));
            return;
        }
        const entry: ProjectEnvVar = {
            key: trimmedKey,
            value: newValue,
            ...(newSecret ? { secret: true } : {}),
        };
        const existingIndex = envVars.findIndex((item) => item.key === trimmedKey);
        const next = existingIndex >= 0
            ? envVars.map((item, idx) => (idx === existingIndex ? entry : item))
            : [...envVars, entry];

        onUpdateEnvVars(next);
        setNewKey('');
        setNewValue('');
        setNewSecret(false);
        onAddFormOpenChange(false);
        showToast(t('projectSettings.envAndCommands.envAddedToast', { key: trimmedKey }));
    }, [newKey, newValue, newSecret, envVars, onUpdateEnvVars, onAddFormOpenChange]);

    const handleRemoveEnvVar = React.useCallback((key: string) => {
        const next = envVars.filter((item) => item.key !== key);
        onUpdateEnvVars(next.length > 0 ? next : undefined);
        showToast(t('projectSettings.envAndCommands.envRemovedToast', { key }));
    }, [envVars, onUpdateEnvVars]);

    const toggleReveal = React.useCallback((key: string) => {
        setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
    }, []);

    // Only repo-scoped quick commands bound to this project
    const boundQuickCommands = React.useMemo(() => {
        if (projectRepoKeys.length === 0) return [];
        return filterQuickCommands(quickCommands, {
            repoKeys: projectRepoKeys,
        }).filter((cmd) => cmd.scope === 'repo');
    }, [quickCommands, projectRepoKeys]);

    return (
        <>
            {/* On-demand Add Env Var Form (opened via header '+' button) */}
            {addFormOpen ? (
                <ItemGroup
                    title={t('projectSettings.envAndCommands.addEnvButton')}
                    headerStyle={firstGroupHeaderStyle}
                    headerAction={{
                        label: t('common.cancel'),
                        onPress: handleCancelAdd,
                    }}
                >
                    <View style={styles.addForm}>
                        <View style={styles.addInputsRow}>
                            <TextInput
                                value={newKey}
                                onChangeText={setNewKey}
                                placeholder={t('projectSettings.envAndCommands.keyPlaceholder')}
                                placeholderTextColor={theme.colors.input.placeholder}
                                autoCapitalize="characters"
                                autoCorrect={false}
                                style={[styles.input, styles.keyInput]}
                            />
                            <TextInput
                                value={newValue}
                                onChangeText={setNewValue}
                                placeholder={t('projectSettings.envAndCommands.valuePlaceholder')}
                                placeholderTextColor={theme.colors.input.placeholder}
                                secureTextEntry={newSecret}
                                autoCapitalize="none"
                                autoCorrect={false}
                                style={[styles.input, styles.valueInput]}
                            />
                        </View>
                        <View style={styles.addFormFooter}>
                            <View style={styles.secretSwitchRow}>
                                <Switch value={newSecret} onValueChange={setNewSecret} />
                                <Text style={styles.secretSwitchLabel}>
                                    {t('projectSettings.envAndCommands.secretLabel')}
                                </Text>
                            </View>
                            <View style={styles.addFormButtons}>
                                <Pressable
                                    onPress={handleCancelAdd}
                                    style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
                                >
                                    <Text style={styles.secondaryBtnText}>{t('common.cancel')}</Text>
                                </Pressable>
                                <Pressable
                                    onPress={handleAddEnvVar}
                                    disabled={newKey.trim().length === 0}
                                    style={({ pressed }) => [
                                        styles.addBtn,
                                        newKey.trim().length === 0 && styles.addBtnDisabled,
                                        pressed && newKey.trim().length > 0 && styles.btnPressed,
                                    ]}
                                >
                                    <Ionicons name="add" size={16} color={theme.colors.button.primary.tint} />
                                    <Text style={styles.addBtnText}>
                                        {t('projectSettings.envAndCommands.addEnvButton')}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>
                    </View>
                </ItemGroup>
            ) : null}

            {/* Environment Variables */}
            <ItemGroup
                title={
                    envVars.length > 0
                        ? `${t('projectSettings.envAndCommands.envSectionTitle')} (${envVars.length})`
                        : t('projectSettings.envAndCommands.envSectionTitle')
                }
                headerStyle={!addFormOpen ? firstGroupHeaderStyle : undefined}
                footer={t('projectSettings.envAndCommands.envSectionFooter')}
            >
                {envVars.length === 0 ? (
                    <EmptySectionContent title={t('projectSettings.envAndCommands.noEnvVars')} />
                ) : (
                    envVars.map((item, idx) => {
                        const isLast = idx === envVars.length - 1;
                        const isMasked = Boolean(item.secret) && !revealedKeys[item.key];
                        return (
                            <View key={item.key} style={[styles.envRow, !isLast && styles.rowBorder]}>
                                <View style={styles.envInfo}>
                                    <View style={styles.envTitleLine}>
                                        <Text style={styles.envKey} numberOfLines={1}>
                                            {item.key}
                                        </Text>
                                        {item.secret ? (
                                            <View style={styles.secretBadge}>
                                                <Text style={styles.secretBadgeText}>
                                                    {t('projectSettings.envAndCommands.secretBadge')}
                                                </Text>
                                            </View>
                                        ) : null}
                                    </View>
                                    <Text style={styles.envVal} numberOfLines={1} ellipsizeMode="middle">
                                        {isMasked ? '••••••••••••' : (item.value || '""')}
                                    </Text>
                                </View>

                                <View style={styles.envActions}>
                                    {item.secret ? (
                                        <Pressable
                                            onPress={() => toggleReveal(item.key)}
                                            hitSlop={8}
                                            style={({ pressed }) => [styles.iconBtn, pressed && styles.btnPressed]}
                                        >
                                            <Ionicons
                                                name={isMasked ? 'eye-outline' : 'eye-off-outline'}
                                                size={17}
                                                color={theme.colors.textSecondary}
                                            />
                                        </Pressable>
                                    ) : null}
                                    <Pressable
                                        onPress={() => handleRemoveEnvVar(item.key)}
                                        hitSlop={8}
                                        accessibilityRole="button"
                                        accessibilityLabel={t('common.delete')}
                                        style={({ pressed }) => [styles.iconBtn, pressed && styles.btnPressed]}
                                    >
                                        <Ionicons name="trash-outline" size={17} color={theme.colors.deleteAction} />
                                    </Pressable>
                                </View>
                            </View>
                        );
                    })
                )}
            </ItemGroup>

            {/* Project Quick Commands */}
            <ItemGroup
                title={
                    boundQuickCommands.length > 0
                        ? `${t('projectSettings.envAndCommands.quickCommandsSectionTitle')} (${boundQuickCommands.length})`
                        : t('projectSettings.envAndCommands.quickCommandsSectionTitle')
                }
                footer={t('projectSettings.envAndCommands.quickCommandsSectionFooter')}
            >
                {boundQuickCommands.length === 0 ? (
                    <View style={styles.rowBorder}>
                        <EmptySectionContent title={t('projectSettings.envAndCommands.noQuickCommands')} />
                    </View>
                ) : (
                    boundQuickCommands.map((cmd) => {
                        const isTerminal = cmd.action === 'terminal-command';
                        const preview = cmd.content.replace(/\s+/g, ' ').trim();
                        return (
                            <Item
                                key={cmd.id}
                                title={cmd.name}
                                subtitle={preview}
                                subtitleLines={1}
                                detail={
                                    isTerminal
                                        ? t('projectSettings.envAndCommands.actionTerminal')
                                        : t('projectSettings.envAndCommands.actionPrompt')
                                }
                                icon={
                                    <Octicons
                                        name={isTerminal ? 'terminal' : 'zap'}
                                        size={19}
                                        color={isTerminal ? theme.colors.textSecondary : '#FF9500'}
                                    />
                                }
                                onPress={() => router.push(`/quick-commands/${encodeURIComponent(cmd.id)}`)}
                            />
                        );
                    })
                )}

                <Item
                    title={t('projectSettings.envAndCommands.manageQuickCommands')}
                    icon={<Ionicons name="flash-outline" size={20} color={theme.colors.textLink} />}
                    onPress={() => router.push('/quick-commands')}
                />
            </ItemGroup>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    envRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 11,
        gap: 10,
    },
    envInfo: {
        flex: 1,
        minWidth: 0,
    },
    envTitleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    envKey: {
        fontSize: 13.5,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.mono('semiBold'),
    },
    envVal: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.mono(),
    },
    secretBadge: {
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: 'rgba(255, 149, 0, 0.14)',
    },
    secretBadgeText: {
        fontSize: 10,
        color: theme.colors.box.warning.text,
        ...Typography.default('semiBold'),
    },
    envActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    iconBtn: {
        width: 30,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    addForm: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 10,
    },
    addInputsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    input: {
        backgroundColor: theme.colors.input.background,
        color: theme.colors.input.text,
        borderRadius: 9,
        paddingHorizontal: 11,
        paddingVertical: 9,
        fontSize: 13.5,
        ...Typography.mono(),
    },
    keyInput: {
        flexGrow: 1,
        minWidth: 140,
    },
    valueInput: {
        flexGrow: 2,
        minWidth: 180,
    },
    addFormFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 10,
    },
    secretSwitchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    secretSwitchLabel: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    addFormButtons: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    secondaryBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 9,
        backgroundColor: theme.colors.input.background,
    },
    secondaryBtnText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    addBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 9,
    },
    addBtnDisabled: {
        backgroundColor: theme.colors.button.primary.disabled,
    },
    addBtnText: {
        fontSize: 13,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    btnPressed: {
        opacity: 0.7,
    },
}));
