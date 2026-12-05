import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { showAgentCliInstallModal } from '@/components/AgentCliInstallModal';
import type { CliUpdateModalOptions } from '@/components/CliUpdateModal';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { showCopiedToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useMachineAgentClis, type MachineAgentCli } from '@/hooks/useMachineAgentClis';
import { Modal } from '@/modal';
import type { Machine } from '@/sync/storageTypes';
import { getUninstalledAgentClis } from '@/utils/agentCliInstallGuide';
import { agentCliHasUpdate } from '@/utils/cliUpdate';
import { t } from '@/text';

/** What went wrong, or that the daemon cannot update this CLI, with the command to run instead (copied from the dialog). */
function showManualUpdate(cli: MachineAgentCli) {
    const failed = cli.state === 'failed';
    const lines = [
        failed ? cli.error || t('cliUpdate.failed') : t('cliUpdate.agentUnsupported'),
        ...(cli.manualCommand ? ['', t('cliUpdate.manualCommand'), cli.manualCommand] : []),
    ];
    Modal.alert(t(`agentInput.agent.${cli.agent}`), lines.join('\n'), [
        ...(cli.manualCommand ? [{
            text: t('common.copy'),
            onPress: async () => {
                await Clipboard.setStringAsync(cli.manualCommand!);
                showCopiedToast();
            },
        }] : []),
        { text: t('common.ok') },
    ]);
}

/**
 * The machine page's CLI versions: the happy CLI's row (`children`, the page's) first, then each
 * installed agent CLI with its version, the newer one when known and
 * the way to it (an update button, or the command to run when the daemon cannot install it), and an
 * "update all" for when several have one. A CLI with nothing to do offers to check the versions again,
 * as the happy CLI's row does: one check looks every CLI up.
 */
type MachineCliGroupProps = {
    machine: Machine;
    highlighted: boolean;
    /** Looks every CLI up again (the happy CLI's check) */
    onCheck: () => void;
    checking: boolean;
    /** Whether Happy CLI itself has an available update that can be included in "Update all" */
    happyCliUpdatable?: boolean;
    /** Opens the Happy CLI confirmation dialog in Update All mode (starts agent CLIs first, then Happy CLI) */
    onUpdateAllWithHappyCli?: (options: CliUpdateModalOptions) => void;
    children?: React.ReactNode;
};

const ExpandToggleRow = React.memo(({
    expanded,
    onPress,
    accessibilityLabel,
}: {
    expanded: boolean;
    onPress: () => void;
    accessibilityLabel: string;
    /** Injected by ItemGroup; accepted here so it is not forwarded to Pressable. */
    showDivider?: boolean;
}) => {
    const { theme } = useUnistyles();
    const isIOS = Platform.OS === 'ios';
    const isWeb = Platform.OS === 'web';
    return (
        <Pressable
            onPress={onPress}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ expanded }}
            style={({ pressed }) => [
                styles.expandRow,
                pressed && (isIOS && !isWeb
                    ? { backgroundColor: theme.colors.surfacePressedOverlay }
                    : styles.expandRowPressed),
            ]}
            android_ripple={Platform.OS === 'android' || isWeb ? {
                color: theme.colors.surfaceRipple,
                borderless: false,
                foreground: true,
            } : undefined}
        >
            <Ionicons
                name={expanded ? 'chevron-up' : 'chevron-down'}
                size={18}
                color={theme.colors.textSecondary}
            />
        </Pressable>
    );
});

export const MachineCliGroup = React.memo(({
    machine,
    highlighted,
    onCheck,
    checking,
    happyCliUpdatable,
    onUpdateAllWithHappyCli,
    children,
}: MachineCliGroupProps) => {
    const { theme } = useUnistyles();
    const { clis, pendingAgents, queuedAgents, update } = useMachineAgentClis(machine);
    const [showUninstalled, setShowUninstalled] = React.useState(false);

    React.useEffect(() => {
        setShowUninstalled(false);
    }, [machine.id]);

    const uninstalled = React.useMemo(
        () => getUninstalledAgentClis(machine.daemonState?.agentClis),
        [machine.daemonState?.agentClis],
    );

    if (!children && !clis.length && !uninstalled.length) return null;

    const online = machine.active;
    const daemonInstalling = clis.some((cli) => cli.state === 'installing');
    // Respect click/start insertion order so clicking a second CLI never swaps which row looks active
    const firstPendingAgent = !daemonInstalling ? pendingAgents.values().next().value : undefined;
    const remainingUpdatable = clis.filter((cli) =>
        cli.updatable
        && agentCliHasUpdate(cli)
        && cli.state !== 'installing'
        && cli.state !== 'queued'
        && !pendingAgents.has(cli.agent)
        && !queuedAgents.has(cli.agent),
    );
    const includeHappyCli = !!happyCliUpdatable && !!onUpdateAllWithHappyCli;
    const totalUpdatable = remainingUpdatable.length + (includeHappyCli ? 1 : 0);
    const handleUpdateAll = () => {
        if (includeHappyCli) {
            onUpdateAllWithHappyCli({
                agentNames: remainingUpdatable.map((cli) => t(`agentInput.agent.${cli.agent}`)),
                onStartAgents: () => update(),
            });
            return;
        }
        void update();
    };
    const spinner = <ActivityIndicator size={Platform.OS === 'ios' ? 'small' : 16 as any} color={theme.colors.textSecondary} />;

    return (
        <ItemGroup
            title={t('cliUpdate.clis')}
            headerAction={online && totalUpdatable > 1 ? { label: t('cliUpdate.updateAll'), onPress: handleUpdateAll } : undefined}
        >
            {children}
            {clis.map((cli) => {
                const hasUpdate = agentCliHasUpdate(cli);
                const isPending = pendingAgents.has(cli.agent);
                const isInstalling = cli.state === 'installing' || (!daemonInstalling && isPending && cli.agent === firstPendingAgent);
                const isQueued = !isInstalling && (cli.state === 'queued' || queuedAgents.has(cli.agent) || isPending);
                const isBusy = isInstalling || isQueued;
                const needsHand = cli.state === 'failed' || (hasUpdate && !cli.updatable);
                let right: React.ReactNode = null;
                if (isInstalling) {
                    right = <View style={styles.status}>{spinner}<Text style={styles.statusText}>{t('cliUpdate.installing')}</Text></View>;
                } else if (isQueued) {
                    right = (
                        <View style={styles.status}>
                            <Ionicons name="time-outline" size={16} color={theme.colors.textSecondary} />
                            <Text style={styles.statusText}>{t('cliUpdate.queued')}</Text>
                        </View>
                    );
                } else if (cli.state === 'failed') {
                    right = (
                        <View style={styles.status}>
                            <Ionicons name="alert-circle" size={18} color={theme.colors.textDestructive} />
                            <Text style={[styles.statusText, styles.statusFailed]}>{t('cliUpdate.failed')}</Text>
                        </View>
                    );
                } else if (hasUpdate && cli.updatable) {
                    right = online ? (
                        <Pressable style={[styles.button, styles.buttonPrimary]} onPress={() => void update(cli.agent)} hitSlop={6}>
                            <Text style={[styles.buttonText, styles.buttonPrimaryText]}>{t('cliUpdate.itemUpdate')}</Text>
                        </Pressable>
                    ) : null;
                } else if (hasUpdate) {
                    right = <Text style={styles.statusText}>{t('cliUpdate.agentManual')}</Text>;
                } else if (online) {
                    right = (
                        <Pressable style={styles.button} onPress={onCheck} disabled={checking} hitSlop={6}>
                            {checking ? spinner : <Text style={styles.buttonText}>{t('cliUpdate.check')}</Text>}
                        </Pressable>
                    );
                }
                return (
                    <Item
                        key={cli.agent}
                        title={t(`agentInput.agent.${cli.agent}`)}
                        subtitle={hasUpdate ? `${cli.version} → ${cli.latestVersion}` : cli.version ?? t('cliUpdate.agentVersionUnknown')}
                        showChevron={false}
                        onPress={needsHand && !isBusy ? () => showManualUpdate(cli) : undefined}
                        style={highlighted && (hasUpdate || cli.state !== 'idle') ? styles.highlight : undefined}
                        rightElement={right}
                    />
                );
            })}
            {showUninstalled && uninstalled.map((agent) => (
                <Item
                    key={`uninstalled-${agent}`}
                    title={t(`agentInput.agent.${agent}`)}
                    titleStyle={styles.uninstalledTitle}
                    detail={t('cliUpdate.agentNotInstalled')}
                    detailStyle={styles.statusText}
                    showChevron
                    onPress={() => showAgentCliInstallModal(agent, machine.metadata?.platform)}
                />
            ))}
            {uninstalled.length > 0 && (
                <ExpandToggleRow
                    expanded={showUninstalled}
                    onPress={() => setShowUninstalled((prev) => !prev)}
                    accessibilityLabel={showUninstalled ? t('cliUpdate.hideUninstalled') : t('cliUpdate.showUninstalled')}
                />
            )}
        </ItemGroup>
    );
});

const styles = StyleSheet.create((theme) => ({
    highlight: {
        backgroundColor: theme.colors.box.warning.background,
    },
    status: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    statusText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    statusFailed: {
        color: theme.colors.textDestructive,
    },
    button: {
        minWidth: 64,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
        backgroundColor: theme.colors.surfaceHighest,
    },
    buttonPrimary: {
        backgroundColor: theme.colors.button.primary.background,
    },
    buttonText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    buttonPrimaryText: {
        color: theme.colors.button.primary.tint,
    },
    uninstalledTitle: {
        opacity: 0.78,
    },
    expandRow: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 10,
        minHeight: 38,
    },
    expandRowPressed: {
        opacity: 0.6,
    },
}));
