import type {
    CrossMachineAction,
    CrossMachineAgent,
    CrossMachineCapability,
    CrossMachineRule,
} from 'happy-wire';
import type { Machine } from '@/sync/storageTypes';
import { storage } from '@/sync/storage';
import { t } from '@/text';

export function getCrossMachineActionLabel(action: CrossMachineAction): string {
    switch (action) {
        case 'allow':
            return t('settingsCrossMachine.actionAllow');
        case 'ask':
            return t('settingsCrossMachine.actionAsk');
        case 'deny':
            return t('settingsCrossMachine.actionDeny');
    }
}

export function getCrossMachineCapabilityLabel(cap: CrossMachineCapability): string {
    switch (cap) {
        case 'exec':
            return t('settingsCrossMachine.capExec');
        case 'transfer':
            return t('settingsCrossMachine.capTransfer');
        case 'session':
            return t('settingsCrossMachine.capSession');
        case 'schedule':
            return t('settingsCrossMachine.capSchedule');
    }
}

export function getCrossMachineAgentLabel(agent: CrossMachineAgent | string): string {
    switch (agent) {
        case 'claude':
            return 'Claude';
        case 'codex':
            return 'Codex';
        case 'gemini':
            return 'Gemini';
        case 'antigravity':
            return 'Antigravity';
        case 'deepseek':
            return 'DeepSeek';
        case 'qoder':
            return 'Qoder';
        case 'qodercn':
            return 'Qoder CN';
        default:
            return agent;
    }
}

export function getMachineDisplayName(machine: Machine): string {
    return machine.metadata?.displayName?.trim()
        || machine.metadata?.host?.trim()
        || machine.id;
}

export function resolveMachineLabel(
    machineId: string | null | undefined,
    fallbackLabel?: string | null,
): string {
    const id = machineId?.trim();
    if (id) {
        const machine = storage.getState().machines?.[id];
        if (machine) {
            return getMachineDisplayName(machine);
        }
    }
    const fallback = fallbackLabel?.trim();
    if (fallback && fallback !== id) {
        return fallback;
    }
    return id ? id.slice(0, 8) : t('settingsCrossMachine.anyMachine');
}

export function buildMachineNameMap(machines: readonly Machine[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const m of machines) {
        map.set(m.id, getMachineDisplayName(m));
    }
    return map;
}

export function createCrossMachineRuleId(): string {
    return `cmr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function formatMachineIdsLabel(
    ids: readonly string[],
    nameMap: ReadonlyMap<string, string>,
): string {
    if (ids.length === 0) {
        return t('settingsCrossMachine.anyMachine');
    }
    const labels = ids.map((id) => nameMap.get(id) ?? id.slice(0, 8));
    if (labels.length <= 2) {
        return labels.join('、');
    }
    return `${labels[0]} +${labels.length - 1}`;
}

export function formatAgentsSummary(agents: readonly CrossMachineAgent[]): string {
    if (agents.length === 0) {
        return t('settingsCrossMachine.allAgents');
    }
    if (agents.length <= 2) {
        return agents.map(getCrossMachineAgentLabel).join(' / ');
    }
    return `${getCrossMachineAgentLabel(agents[0])} +${agents.length - 1}`;
}

export function formatCapabilitiesSummary(capabilities: readonly CrossMachineCapability[]): string {
    if (capabilities.length === 0) {
        return t('settingsCrossMachine.allCapabilities');
    }
    if (capabilities.length <= 2) {
        return capabilities.map(getCrossMachineCapabilityLabel).join(' / ');
    }
    return `${getCrossMachineCapabilityLabel(capabilities[0])} +${capabilities.length - 1}`;
}

export function getCrossMachineActionIcon(
    action: CrossMachineAction,
): 'checkmark-circle-outline' | 'help-circle-outline' | 'ban-outline' {
    switch (action) {
        case 'allow':
            return 'checkmark-circle-outline';
        case 'ask':
            return 'help-circle-outline';
        case 'deny':
            return 'ban-outline';
    }
}

export function getCrossMachineCapabilityIcon(
    cap: CrossMachineCapability,
): 'terminal-outline' | 'swap-horizontal-outline' | 'chatbubbles-outline' | 'alarm-outline' {
    switch (cap) {
        case 'exec':
            return 'terminal-outline';
        case 'transfer':
            return 'swap-horizontal-outline';
        case 'session':
            return 'chatbubbles-outline';
        case 'schedule':
            return 'alarm-outline';
    }
}

export function formatRuleTitle(
    rule: CrossMachineRule,
    index: number,
    nameMap: ReadonlyMap<string, string>,
): string {
    const sourceText = formatMachineIdsLabel(rule.sourceMachineIds, nameMap);
    const targetText = formatMachineIdsLabel(rule.targetMachineIds, nameMap);
    return `#${index + 1}  ${sourceText} → ${targetText}`;
}

export function formatRuleSubtitle(rule: CrossMachineRule): string {
    const parts: string[] = [];
    if (rule.note?.trim()) {
        parts.push(rule.note.trim());
    }
    parts.push(formatAgentsSummary(rule.agents));
    parts.push(formatCapabilitiesSummary(rule.capabilities));
    if (!rule.enabled) {
        parts.push(t('settingsCrossMachine.disabled'));
    }
    return parts.join(' · ');
}

export function getCrossMachineActionColors(
    action: CrossMachineAction,
    isDark: boolean,
): { fg: string; bg: string } {
    switch (action) {
        case 'allow':
            return isDark
                ? { fg: '#32D74B', bg: 'rgba(50, 215, 75, 0.16)' }
                : { fg: '#248A3D', bg: 'rgba(52, 199, 89, 0.14)' };
        case 'ask':
            return isDark
                ? { fg: '#FF9F0A', bg: 'rgba(255, 159, 10, 0.16)' }
                : { fg: '#B25000', bg: 'rgba(255, 149, 0, 0.15)' };
        case 'deny':
            return isDark
                ? { fg: '#FF453A', bg: 'rgba(255, 69, 58, 0.18)' }
                : { fg: '#D70015', bg: 'rgba(255, 59, 48, 0.13)' };
    }
}
