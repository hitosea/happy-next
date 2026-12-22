import * as React from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { MODEL_LISTING_AGENTS, type PermissionMode, type PermissionModeAgent, type ProjectAgent } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

export function formatAgentLabel(agent: ProjectAgent | string): string {
    switch (agent) {
        case 'claude':
            return t('agentInput.agent.claude');
        case 'codex':
            return t('agentInput.agent.codex');
        case 'gemini':
            return t('agentInput.agent.gemini');
        case 'antigravity':
            return t('agentInput.agent.antigravity');
        case 'deepseek':
            return t('agentInput.agent.deepseek');
        case 'qoder':
            return t('agentInput.agent.qoder');
        case 'qodercn':
            return t('agentInput.agent.qodercn');
        default:
            return agent;
    }
}

const PROJECT_AGENT_ORDER = new Map<string, number>(
    MODEL_LISTING_AGENTS.map((agent, index) => [agent, index]),
);

export function formatAgentsInline(agents: readonly (ProjectAgent | string)[]): string {
    return [...agents]
        .sort((a, b) => (PROJECT_AGENT_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (PROJECT_AGENT_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER))
        .map((agent) => formatAgentLabel(agent))
        .join(' · ');
}

export function toPermissionModeAgent(agent: ProjectAgent): PermissionModeAgent {
    return agent === 'qodercn' ? 'qoder' : agent;
}

export function formatPermissionModeLabel(agent: ProjectAgent, mode: PermissionMode): string {
    const flavor = toPermissionModeAgent(agent);
    if (flavor === 'codex') {
        switch (mode) {
            case 'read-only':
                return t('agentInput.codexPermissionMode.readOnly');
            case 'on-failure':
                return t('agentInput.codexPermissionMode.onFailure');
            case 'full-auto':
                return t('agentInput.codexPermissionMode.fullAuto');
            default:
                return t('agentInput.codexPermissionMode.default');
        }
    }
    if (flavor === 'gemini') {
        switch (mode) {
            case 'auto_edit':
                return t('agentInput.geminiPermissionMode.autoEdit');
            case 'plan':
                return t('agentInput.geminiPermissionMode.plan');
            case 'yolo':
                return t('agentInput.geminiPermissionMode.yolo');
            default:
                return t('agentInput.geminiPermissionMode.default');
        }
    }
    if (flavor === 'qoder') {
        switch (mode) {
            case 'acceptEdits':
                return t('agentInput.qoderPermissionMode.acceptEdits');
            case 'auto':
                return t('agentInput.qoderPermissionMode.auto');
            case 'yolo':
                return t('agentInput.qoderPermissionMode.yolo');
            default:
                return t('agentInput.qoderPermissionMode.default');
        }
    }
    if (flavor === 'antigravity') {
        switch (mode) {
            case 'acceptEdits':
                return t('agentInput.antigravityPermissionMode.acceptEdits');
            case 'auto':
                return t('agentInput.antigravityPermissionMode.auto');
            case 'plan':
                return t('agentInput.antigravityPermissionMode.plan');
            case 'yolo':
                return t('agentInput.antigravityPermissionMode.yolo');
            default:
                return t('agentInput.antigravityPermissionMode.default');
        }
    }
    if (flavor === 'deepseek') {
        switch (mode) {
            case 'read-only':
                return t('agentInput.deepseekPermissionMode.readOnly');
            case 'plan':
                return t('agentInput.deepseekPermissionMode.plan');
            case 'yolo':
                return t('agentInput.deepseekPermissionMode.yolo');
            default:
                return t('agentInput.deepseekPermissionMode.default');
        }
    }
    // Claude default
    switch (mode) {
        case 'acceptEdits':
            return t('agentInput.permissionMode.acceptEdits');
        case 'plan':
            return t('agentInput.permissionMode.plan');
        case 'auto':
            return t('agentInput.permissionMode.auto');
        case 'bypassPermissions':
            return t('agentInput.permissionMode.bypassPermissions');
        case 'yolo':
            return t('agentInput.permissionMode.yolo');
        default:
            return t('agentInput.permissionMode.default');
    }
}

export const EmptySectionContent = React.memo<{
    title: string;
    description?: string;
}>(({ title, description }) => {
    return (
        <View style={styles.emptyWrap}>
            <Text style={styles.emptyTitle}>{title}</Text>
            {description ? <Text style={styles.emptyDesc}>{description}</Text> : null}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    emptyWrap: {
        paddingHorizontal: 16,
        paddingVertical: 18,
    },
    emptyTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    emptyDesc: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginTop: 4,
        lineHeight: 18,
        ...Typography.default(),
    },
}));
