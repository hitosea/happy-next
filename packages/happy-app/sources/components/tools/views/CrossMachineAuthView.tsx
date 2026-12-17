import * as React from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import {
    CROSS_MACHINE_AGENTS,
    type CrossMachineAgent,
    type CrossMachineAuthRequestPayload,
} from 'happy-wire';
import { CommandView } from '@/components/CommandView';
import { CrossMachineAgentIcon } from '@/components/crossMachine/CrossMachineAgentIcon';
import { Typography } from '@/constants/Typography';
import { ToolSectionView } from '../ToolSectionView';
import type { ToolViewProps } from './_all';
import {
    getCrossMachineAgentLabel,
    getCrossMachineCapabilityLabel,
} from '@/components/crossMachine/crossMachineMeta';
import { t } from '@/text';

export const CrossMachineAuthView = React.memo<ToolViewProps>(({ tool }) => {
    const payload = (tool.input ?? {}) as Partial<CrossMachineAuthRequestPayload>;

    const validAgent = typeof payload.agent === 'string' && (CROSS_MACHINE_AGENTS as readonly string[]).includes(payload.agent)
        ? (payload.agent as CrossMachineAgent)
        : null;
    const agentLabel = payload.agent ? getCrossMachineAgentLabel(payload.agent) : null;
    const capLabel = payload.capability ? getCrossMachineCapabilityLabel(payload.capability) : null;
    // Show actionName only when it adds sub-action detail (e.g. session.send / schedule.delete)
    const extraAction = payload.actionName && payload.actionName !== payload.capability
        ? payload.actionName
        : null;
    const ruleHint = typeof payload.matchedRuleIndex === 'number' && payload.matchedRuleIndex >= 0
        ? `${t('settingsCrossMachine.matchedRuleResult', { index: payload.matchedRuleIndex + 1 })}${payload.matchedRuleNote ? `（${payload.matchedRuleNote}）` : ''}`
        : t('settingsCrossMachine.matchedDefaultResult');

    const metaText = [agentLabel, capLabel, extraAction, ruleHint].filter(Boolean).join(' · ');

    return (
        <ToolSectionView>
            <View style={styles.container}>
                {payload.command ? (
                    <CommandView
                        command={payload.command}
                        stdout={null}
                        stderr={null}
                        hideEmptyOutput
                    />
                ) : payload.fromPath && payload.toPath ? (
                    <CommandView
                        prompt="⇄"
                        command={`${payload.fromPath} → ${payload.toPath}`}
                        stdout={null}
                        stderr={null}
                        hideEmptyOutput
                    />
                ) : payload.summary ? (
                    <Text style={styles.summaryText} numberOfLines={3}>
                        {payload.summary}
                    </Text>
                ) : null}

                {metaText ? (
                    <View style={styles.metaRow}>
                        {validAgent && <CrossMachineAgentIcon agent={validAgent} slotSize={15} />}
                        <Text style={styles.metaText} numberOfLines={2}>
                            {metaText}
                        </Text>
                    </View>
                ) : null}
            </View>
        </ToolSectionView>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        gap: 10,
    },
    summaryText: {
        ...Typography.default(),
        fontSize: 14,
        color: theme.colors.text,
    },
    metaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    metaText: {
        ...Typography.default(),
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        flex: 1,
    },
}));
