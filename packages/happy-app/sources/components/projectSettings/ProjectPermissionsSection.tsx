import * as React from 'react';
import { Pressable, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type {
    ProjectAgent,
    ProjectConfigMutateAction,
    ProjectEditablePermissionSourceFile,
    ProjectPermissionDecision,
    ProjectPermissionRule,
    ProjectTrustAgent,
    ProjectTrustState,
} from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import { filterVisibleTrustStates } from '@/utils/projectSettings';
import { EmptySectionContent, formatAgentLabel } from './shared';
import { t } from '@/text';

export interface ProjectPermissionsSectionProps {
    trustStates: readonly ProjectTrustState[];
    permissionRules: readonly ProjectPermissionRule[];
    mutating: boolean;
    onMutate: (action: ProjectConfigMutateAction) => Promise<boolean>;
    installedAgents: ReadonlySet<ProjectAgent> | null;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

type DecisionFilter = 'all' | ProjectPermissionDecision;

function trustStatusLabel(status: ProjectTrustState['status']): string {
    switch (status) {
        case 'trusted':
            return t('projectSettings.permissions.trustTrusted');
        case 'untrusted':
            return t('projectSettings.permissions.trustUntrusted');
        default:
            return t('projectSettings.permissions.trustUnset');
    }
}

function decisionLabel(decision: ProjectPermissionDecision): string {
    switch (decision) {
        case 'allow':
            return t('projectSettings.permissions.decisionAllow');
        case 'deny':
            return t('projectSettings.permissions.decisionDeny');
        case 'ask':
            return t('projectSettings.permissions.decisionAsk');
    }
}

export const ProjectPermissionsSection = React.memo<ProjectPermissionsSectionProps>(({
    trustStates,
    permissionRules,
    mutating,
    onMutate,
    installedAgents,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();

    const visibleTrustStates = React.useMemo(
        () => filterVisibleTrustStates(trustStates, installedAgents),
        [trustStates, installedAgents],
    );

    const [searchQuery, setSearchQuery] = React.useState('');
    const [decisionFilter, setDecisionFilter] = React.useState<DecisionFilter>('all');
    const [busyTrustAgent, setBusyTrustAgent] = React.useState<ProjectTrustAgent | null>(null);

    const handleToggleTrust = React.useCallback(async (agent: ProjectTrustAgent, nextTrusted: boolean) => {
        if (mutating || busyTrustAgent) return;
        setBusyTrustAgent(agent);
        try {
            const ok = await onMutate({
                type: 'trustSet',
                agent,
                trusted: nextTrusted,
            });
            if (ok) {
                showToast(
                    t('projectSettings.permissions.trustUpdatedToast', {
                        agent: formatAgentLabel(agent),
                        trusted: nextTrusted,
                    }),
                );
            }
        } finally {
            setBusyTrustAgent(null);
        }
    }, [mutating, busyTrustAgent, onMutate]);

    const handleRemoveRule = React.useCallback(async (rule: ProjectPermissionRule) => {
        if (!rule.editable || mutating) return;
        const confirmed = await Modal.confirm(
            t('projectSettings.permissions.removeRuleConfirmTitle'),
            t('projectSettings.permissions.removeRuleConfirmMessage', {
                rule: rule.rule,
                file: rule.sourceFile,
            }),
            {
                cancelText: t('common.cancel'),
                confirmText: t('common.delete'),
                destructive: true,
            },
        );
        if (!confirmed) return;

        const ok = await onMutate({
            type: 'permissionRuleRemove',
            sourceFile: rule.sourceFile as ProjectEditablePermissionSourceFile,
            decision: rule.decision,
            rule: rule.rule,
        });
        if (ok) {
            showToast(t('projectSettings.permissions.ruleRemovedToast'));
        }
    }, [mutating, onMutate]);

    const filteredRules = React.useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return permissionRules.filter((item) => {
            if (decisionFilter !== 'all' && item.decision !== decisionFilter) {
                return false;
            }
            if (!q) return true;
            return (
                item.rule.toLowerCase().includes(q)
                || item.sourceFile.toLowerCase().includes(q)
                || item.decision.toLowerCase().includes(q)
            );
        });
    }, [permissionRules, searchQuery, decisionFilter]);

    const groupedBySource = React.useMemo(() => {
        const map = new Map<string, { sourceFile: string; editable: boolean; rules: ProjectPermissionRule[] }>();
        for (const rule of filteredRules) {
            let group = map.get(rule.sourceFile);
            if (!group) {
                group = { sourceFile: rule.sourceFile, editable: rule.editable, rules: [] };
                map.set(rule.sourceFile, group);
            }
            group.rules.push(rule);
        }
        return Array.from(map.values());
    }, [filteredRules]);

    const decisionColor = (decision: ProjectPermissionDecision) => {
        switch (decision) {
            case 'allow':
                return theme.colors.success;
            case 'deny':
                return theme.colors.warningCritical;
            case 'ask':
                return theme.colors.box.warning.text;
        }
    };

    const decisionBg = (decision: ProjectPermissionDecision) => {
        switch (decision) {
            case 'allow':
                return 'rgba(52, 199, 89, 0.14)';
            case 'deny':
                return 'rgba(255, 59, 48, 0.14)';
            case 'ask':
                return 'rgba(255, 149, 0, 0.14)';
        }
    };

    return (
        <>
            {/* Upper half: Directory Trust */}
            <ItemGroup
                title={t('projectSettings.permissions.trustSubsection')}
                headerStyle={firstGroupHeaderStyle}
                footer={visibleTrustStates.length > 0 ? t('projectSettings.permissions.trustFooter') : undefined}
            >
                {visibleTrustStates.length === 0 ? (
                    <EmptySectionContent title={t('projectSettings.permissions.noApplicableTrust')} />
                ) : (
                    visibleTrustStates.map((state, idx) => {
                        const isLast = idx === visibleTrustStates.length - 1;
                        const statusColor = state.trusted
                            ? theme.colors.success
                            : state.status === 'untrusted'
                                ? theme.colors.warningCritical
                                : theme.colors.textSecondary;

                        return (
                            <View key={state.agent} style={[styles.trustRow, !isLast && styles.rowBorder]}>
                                <View style={styles.trustInfo}>
                                    <View style={styles.trustTitleLine}>
                                        <Text style={styles.trustAgentName}>{formatAgentLabel(state.agent)}</Text>
                                        <Text style={[styles.statusText, { color: statusColor }]}>
                                            {trustStatusLabel(state.status)}
                                        </Text>
                                    </View>
                                    <Text style={styles.trustSourcePath} numberOfLines={1} ellipsizeMode="middle">
                                        {state.sourcePath}
                                    </Text>
                                </View>
                                <Switch
                                    value={state.trusted}
                                    disabled={mutating || busyTrustAgent === state.agent}
                                    onValueChange={(next) => handleToggleTrust(state.agent, next)}
                                />
                            </View>
                        );
                    })
                )}
            </ItemGroup>

            {/* Lower half: Permission Whitelist Rules */}
            <ItemGroup title={t('projectSettings.permissions.rulesSubsection')}>
                {permissionRules.length === 0 ? (
                    <EmptySectionContent
                        title={t('projectSettings.permissions.noRulesTitle')}
                        description={t('projectSettings.permissions.noRulesDesc')}
                    />
                ) : (
                    <>
                        {/* Filter controls */}
                        <View style={[styles.filterBlock, styles.rowBorder]}>
                            <View style={styles.searchBox}>
                                <Ionicons name="search-outline" size={15} color={theme.colors.textSecondary} />
                                <TextInput
                                    value={searchQuery}
                                    onChangeText={setSearchQuery}
                                    placeholder={t('projectSettings.permissions.searchPlaceholder')}
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    style={styles.searchInput}
                                />
                                {searchQuery.length > 0 ? (
                                    <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                                        <Ionicons name="close-circle" size={16} color={theme.colors.textSecondary} />
                                    </Pressable>
                                ) : null}
                            </View>

                            <View style={styles.filterPills}>
                                {(['all', 'allow', 'deny', 'ask'] as const).map((filter) => {
                                    const active = decisionFilter === filter;
                                    const label = filter === 'all'
                                        ? t('projectSettings.permissions.filterAll')
                                        : decisionLabel(filter);
                                    return (
                                        <Pressable
                                            key={filter}
                                            onPress={() => setDecisionFilter(filter)}
                                            style={[styles.filterPill, active && styles.filterPillActive]}
                                        >
                                            <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>
                                                {label}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>
                        </View>

                        {groupedBySource.length === 0 ? (
                            <EmptySectionContent title={t('projectSettings.permissions.noMatchingRules')} />
                        ) : (
                            groupedBySource.map((group, groupIdx) => {
                                const isLastGroup = groupIdx === groupedBySource.length - 1;
                                return (
                                    <View
                                        key={group.sourceFile}
                                        style={[styles.sourceGroup, !isLastGroup && styles.rowBorder]}
                                    >
                                        <View style={styles.sourceHeader}>
                                            <Text style={styles.sourceFileText} numberOfLines={1}>
                                                {group.sourceFile}
                                            </Text>
                                            <View
                                                style={[
                                                    styles.sourceBadge,
                                                    !group.editable && styles.sourceBadgeReadOnly,
                                                ]}
                                            >
                                                <Text
                                                    style={[
                                                        styles.sourceBadgeText,
                                                        !group.editable && styles.sourceBadgeReadOnlyText,
                                                    ]}
                                                >
                                                    {group.editable
                                                        ? t('projectSettings.permissions.editableBadge')
                                                        : t('projectSettings.permissions.readOnlyBadge')}
                                                </Text>
                                            </View>
                                        </View>

                                        {group.rules.map((item, ruleIdx) => (
                                            <View
                                                key={`${item.sourceFile}-${item.decision}-${item.rule}-${ruleIdx}`}
                                                style={styles.ruleRow}
                                            >
                                                <View
                                                    style={[
                                                        styles.decisionPill,
                                                        { backgroundColor: decisionBg(item.decision) },
                                                    ]}
                                                >
                                                    <Text
                                                        style={[
                                                            styles.decisionPillText,
                                                            { color: decisionColor(item.decision) },
                                                        ]}
                                                    >
                                                        {decisionLabel(item.decision)}
                                                    </Text>
                                                </View>
                                                <Text style={styles.ruleCode} selectable>
                                                    {item.rule}
                                                </Text>
                                                {item.editable ? (
                                                    <Pressable
                                                        onPress={() => handleRemoveRule(item)}
                                                        disabled={mutating}
                                                        hitSlop={8}
                                                        accessibilityRole="button"
                                                        accessibilityLabel={t('common.delete')}
                                                        style={({ pressed }) => [styles.removeBtn, pressed && styles.btnPressed]}
                                                    >
                                                        <Ionicons name="close-outline" size={18} color={theme.colors.deleteAction} />
                                                    </Pressable>
                                                ) : null}
                                            </View>
                                        ))}
                                    </View>
                                );
                            })
                        )}
                    </>
                )}
            </ItemGroup>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    trustRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 12,
    },
    trustInfo: {
        flex: 1,
        minWidth: 0,
    },
    trustTitleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    trustAgentName: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    statusText: {
        fontSize: 12,
        ...Typography.default('semiBold'),
    },
    trustSourcePath: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.mono(),
    },
    filterBlock: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 10,
    },
    searchBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: theme.colors.input.background,
        borderRadius: 9,
        paddingHorizontal: 10,
        paddingVertical: 7,
    },
    searchInput: {
        flex: 1,
        fontSize: 13.5,
        color: theme.colors.input.text,
        paddingVertical: 0,
        ...Typography.default(),
    },
    filterPills: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    filterPill: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 7,
        backgroundColor: theme.colors.input.background,
    },
    filterPillActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    filterPillText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    filterPillTextActive: {
        color: theme.colors.button.primary.tint,
    },
    sourceGroup: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 8,
    },
    sourceHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    sourceFileText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        flex: 1,
        ...Typography.mono('semiBold'),
    },
    sourceBadge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
    },
    sourceBadgeText: {
        fontSize: 10.5,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    sourceBadgeReadOnly: {
        backgroundColor: theme.colors.input.background,
    },
    sourceBadgeReadOnlyText: {
        color: theme.colors.textSecondary,
    },
    ruleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 4,
    },
    decisionPill: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
    },
    decisionPillText: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
    ruleCode: {
        flex: 1,
        fontSize: 12.5,
        color: theme.colors.text,
        ...Typography.mono(),
    },
    removeBtn: {
        width: 28,
        height: 28,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
    },
    btnPressed: {
        opacity: 0.65,
    },
}));
