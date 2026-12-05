import * as React from 'react';
import { View, Text, Pressable, ActivityIndicator, ScrollView } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { t } from '@/text';
import { storage, useMachine } from '@/sync/storage';
import { machineCliUpdatePreflight, machineUpdateCli, type CliUpdatePreflight } from '@/sync/ops';
import { useHappyAction } from '@/hooks/useHappyAction';
import { showCopiedToast, showToast } from '@/components/Toast';
import {
    enqueueLocalCliUpdate,
    getEffectiveMachineCliUpdate,
    getLocalQueuedCliUpdate,
    isAnyAgentCliActive,
    resolveCliUpdateModalView,
    subscribeLocalQueuedCliUpdates,
    watchCliInstall,
} from '@/utils/cliUpdate';

const CHANGELOG_URL = 'https://github.com/hitosea/happy-next/commits/main/packages/happy-cli';
const FALLBACK_MANUAL_COMMAND = 'happy update';

// Machines whose update dialog is open: it shows the outcome itself, so no toast then
const openDialogs = new Set<string>();

// Each machine's last preflight. The dialog opens on it while it asks again, instead of opening on
// a spinner and growing once the answer comes in.
const preflights = new Map<string, CliUpdatePreflight | null>();
const preflightListeners = new Set<() => void>();

function notifyPreflights() {
    for (const listener of preflightListeners) listener();
}

function loadPreflight(machineId: string): Promise<CliUpdatePreflight | null> {
    return machineCliUpdatePreflight(machineId)
        .catch(() => null)
        .then((result) => {
            preflights.set(machineId, result);
            notifyPreflights();
            return result;
        });
}

/** Ask a machine for its preflight ahead of the dialog, e.g. when the page offering an update shows. */
export function prefetchCliUpdatePreflight(machineId: string) {
    void loadPreflight(machineId);
}

/** Reactive read of the cached preflight for a machine (undefined while still loading). */
export function useCliUpdatePreflight(machineId: string | undefined): CliUpdatePreflight | null | undefined {
    const [, bump] = React.useState(0);
    React.useEffect(() => {
        const listener = () => bump((n) => n + 1);
        preflightListeners.add(listener);
        return () => {
            preflightListeners.delete(listener);
        };
    }, []);
    return machineId ? preflights.get(machineId) : undefined;
}

export type CliUpdateModalOptions = {
    /** Agent CLI names that will be updated first when confirming an "Update all". */
    agentNames?: string[];
    /** Starts the remaining agent CLI updates before queueing/installing Happy CLI. */
    onStartAgents?: () => Promise<'started' | 'queued' | 'none' | 'up-to-date' | 'busy' | 'failed'>;
};

/**
 * The CLI update dialog for a machine: what an update interrupts (from the daemon's preflight),
 * then the install's progress and outcome. It can be closed at any point; an install started
 * here then ends in a toast.
 */
export function showCliUpdateModal(machineId: string, options?: CliUpdateModalOptions) {
    Modal.show({ component: CliUpdateModalContent, props: { machineId, ...options } });
}

function watchInstallForToast(machineId: string, version: string) {
    watchCliInstall(machineId, version, (outcome) => {
        if (openDialogs.has(machineId)) return;
        if (outcome === 'installed') {
            showToast(t('cliUpdate.success', { version }));
        } else {
            showToast(t('cliUpdate.failedToast', { version }), { icon: 'alert-circle' });
        }
    });
}

function CliUpdateModalContent({
    machineId,
    agentNames,
    onStartAgents,
    onClose,
}: {
    machineId: string;
    agentNames?: string[];
    onStartAgents?: () => Promise<'started' | 'queued' | 'none' | 'up-to-date' | 'busy' | 'failed'>;
    onClose: () => void;
}) {
    const { theme } = useUnistyles();
    const machine = useMachine(machineId);
    const [localQueuedVersion, setLocalQueuedVersion] = React.useState<string | null>(() => getLocalQueuedCliUpdate(machineId));
    React.useEffect(() => {
        setLocalQueuedVersion(getLocalQueuedCliUpdate(machineId));
        return subscribeLocalQueuedCliUpdates(() => {
            setLocalQueuedVersion(getLocalQueuedCliUpdate(machineId));
        });
    }, [machineId]);

    const update = getEffectiveMachineCliUpdate(machine, localQueuedVersion);
    const running = machine?.metadata?.happyCliVersion ?? '';
    const isUpdateAll = !!onStartAgents && !!agentNames?.length;
    // undefined while loading; null for daemons before 0.13 (or when it could not be loaded)
    const [preflight, setPreflight] = React.useState<CliUpdatePreflight | null | undefined>(() => preflights.get(machineId));
    const [startedVersion, setStartedVersion] = React.useState<string | null>(null);
    const [startedFromFailed, setStartedFromFailed] = React.useState(false);
    const [sawInstalling, setSawInstalling] = React.useState(false);
    const [unsupportedReason, setUnsupportedReason] = React.useState<string | null>(null);
    const [notice, setNotice] = React.useState<string | null>(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    React.useEffect(() => {
        if (update.state === 'installing' || update.state === 'queued') setSawInstalling(true);
    }, [update.state]);

    React.useEffect(() => {
        openDialogs.add(machineId);
        return () => {
            openDialogs.delete(machineId);
        };
    }, [machineId]);

    React.useEffect(() => {
        let cancelled = false;
        loadPreflight(machineId).then((result) => !cancelled && setPreflight(result));
        return () => {
            cancelled = true;
        };
    }, [machineId]);

    const targetVersion = startedVersion ?? (update.state === 'none' ? null : update.version);

    const [starting, startUpdate] = useHappyAction(React.useCallback(async () => {
        setNotice(null);
        const retryingFromFailed = update.state === 'failed';
        let agentsStarted = false;
        if (onStartAgents) {
            const agentOutcome = await onStartAgents();
            if (agentOutcome === 'busy') {
                setNotice(t('cliUpdate.busy'));
                return;
            }
            if (agentOutcome === 'failed') {
                return;
            }
            agentsStarted = agentOutcome === 'started' || agentOutcome === 'queued';
        }

        const result = await machineUpdateCli(machineId);
        switch (result.status) {
            case 'started': {
                const version = result.latestVersion ?? targetVersion ?? '';
                watchInstallForToast(machineId, version);
                if (isUpdateAll) {
                    onClose();
                } else {
                    setStartedVersion(version);
                    setStartedFromFailed(retryingFromFailed);
                    setSawInstalling(update.state === 'installing' || update.state === 'queued');
                }
                break;
            }
            case 'up-to-date':
                if (!agentsStarted) {
                    showToast(t('cliUpdate.upToDate'));
                }
                onClose();
                break;
            case 'busy': {
                const currentMachine = storage.getState().machines[machineId];
                const agentBusy = agentsStarted || isAnyAgentCliActive(currentMachine);
                const version = targetVersion ?? '';
                if (agentBusy && version) {
                    enqueueLocalCliUpdate(machineId, version, {
                        expectAgentStart: agentsStarted,
                        onStarted: (startedVer) => {
                            watchInstallForToast(machineId, startedVer);
                        },
                        onUpToDate: () => {
                            if (mountedRef.current) {
                                showToast(t('cliUpdate.upToDate'));
                                onClose();
                            } else if (!openDialogs.has(machineId)) {
                                showToast(t('cliUpdate.upToDate'));
                            }
                        },
                        onUnsupported: (reason) => {
                            if (mountedRef.current) {
                                setStartedVersion(null);
                                setUnsupportedReason(reason);
                            } else if (!openDialogs.has(machineId)) {
                                showToast(t('cliUpdate.failedToast', { version }), { icon: 'alert-circle' });
                            }
                        },
                        onFailed: () => {
                            if (mountedRef.current) {
                                setStartedVersion(null);
                                setNotice(t('cliUpdate.checkFailed'));
                            } else if (!openDialogs.has(machineId)) {
                                showToast(t('cliUpdate.failedToast', { version }), { icon: 'alert-circle' });
                            }
                        },
                    });
                    if (isUpdateAll) {
                        onClose();
                    } else {
                        setStartedVersion(version);
                        setStartedFromFailed(retryingFromFailed);
                        setSawInstalling(true);
                    }
                } else {
                    setNotice(t('cliUpdate.busy'));
                }
                break;
            }
            case 'unsupported':
                setUnsupportedReason(result.reason ?? 'no-permission');
                break;
            default:
                setNotice(t('cliUpdate.checkFailed'));
        }
    }, [machineId, targetVersion, onClose, update.state, onStartAgents, isUpdateAll]));

    const view = resolveCliUpdateModalView({
        updateState: update.state,
        running,
        startedVersion,
        startedFromFailed,
        sawInstalling,
    });
    const preflightUnsupported = preflight && !preflight.support.supported ? preflight.support.reason : null;
    const unsupported = unsupportedReason ?? preflightUnsupported;
    const manualCommand = preflight?.manualCommand ?? FALLBACK_MANUAL_COMMAND;
    const activity = preflight?.activity;

    const commandBox = (
        <Pressable
            style={({ pressed }) => [styles.commandBox, pressed && styles.pressed]}
            onPress={async () => {
                await Clipboard.setStringAsync(manualCommand);
                showCopiedToast();
            }}
        >
            <Text style={styles.commandText} selectable>{manualCommand}</Text>
            <Ionicons style={styles.copyIcon} name="copy-outline" size={16} color={theme.colors.textSecondary} />
        </Pressable>
    );

    let body: React.ReactNode;
    let canUpdate = false;
    let primaryLabel: string | null = null;
    switch (view) {
        case 'success':
            body = (
                <View style={styles.statusRow}>
                    <Ionicons name="checkmark-circle" size={22} color={theme.colors.success} />
                    <Text style={styles.statusText}>{t('cliUpdate.success', { version: startedVersion ?? running })}</Text>
                </View>
            );
            break;
        case 'queued':
            body = (
                <View style={styles.statusRow}>
                    <Ionicons name="time-outline" size={20} color={theme.colors.textSecondary} />
                    <Text style={styles.statusText}>{t('cliUpdate.queuedMessage', { version: update.state === 'queued' ? update.version : targetVersion ?? '' })}</Text>
                </View>
            );
            break;
        case 'installing':
            body = (
                <>
                    <View style={styles.statusRow}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={styles.statusText}>{t('cliUpdate.installingMessage', { version: update.state === 'installing' ? update.version : targetVersion ?? '' })}</Text>
                    </View>
                    {machine && !machine.active && (
                        <Text style={styles.hint}>{t('cliUpdate.offlineHint')}</Text>
                    )}
                </>
            );
            break;
        case 'failed':
            body = (
                <>
                    <Text style={styles.message}>{t('cliUpdate.failedMessage', { version: update.state === 'failed' ? update.version : '' })}</Text>
                    {update.state === 'failed' && !!update.error && (
                        <ScrollView style={styles.errorBox} contentContainerStyle={styles.errorContent} nestedScrollEnabled>
                            <Text style={styles.errorText} selectable>{update.error}</Text>
                        </ScrollView>
                    )}
                    <Text style={styles.message}>{t('cliUpdate.manualCommand')}</Text>
                    {commandBox}
                </>
            );
            canUpdate = true;
            primaryLabel = t('common.retry');
            break;
        case 'available':
            if (unsupported) {
                body = (
                    <>
                        <Text style={styles.message}>{unsupported === 'no-permission' ? t('cliUpdate.noPermission') : t('cliUpdate.notGlobal')}</Text>
                        {commandBox}
                    </>
                );
                break;
            }
            // Still loading, the update button spins in its place
            body = (
                <View style={styles.impacts}>
                    {!!agentNames?.length && (
                        <View style={styles.impactRow}>
                            <Ionicons name="layers-outline" size={18} color={theme.colors.textSecondary} />
                            <Text style={styles.impactText}>
                                {t('cliUpdate.updateAllAgentNotice', { names: agentNames.join(t('cliUpdate.agentListSeparator')) })}
                            </Text>
                        </View>
                    )}
                    {!!activity?.executions && (
                        <View style={styles.impactRow}>
                            <Ionicons name="alert-circle" size={18} color={theme.colors.textDestructive} />
                            <Text style={[styles.impactText, styles.impactEmphasis]}>{t('cliUpdate.impactExecutions', { count: activity.executions })}</Text>
                        </View>
                    )}
                    {!!activity?.terminals && (
                        <View style={styles.impactRow}>
                            <Ionicons name="terminal-outline" size={18} color={theme.colors.textSecondary} />
                            <Text style={styles.impactText}>{t('cliUpdate.impactTerminals', { count: activity.terminals })}</Text>
                        </View>
                    )}
                    {!!activity?.sessions && (
                        <View style={styles.impactRow}>
                            <Ionicons name="chatbubbles-outline" size={18} color={theme.colors.textSecondary} />
                            <Text style={styles.impactText}>{t('cliUpdate.impactSessions', { count: activity.sessions })}</Text>
                        </View>
                    )}
                </View>
            );
            canUpdate = preflight !== undefined;
            primaryLabel = isUpdateAll ? t('cliUpdate.updateAll') : t('cliUpdate.update');
            break;
        default:
            body = <Text style={styles.message}>{t('cliUpdate.upToDate')}</Text>;
    }

    return (
        <View style={styles.container}>
            <Text style={styles.title}>{isUpdateAll && view === 'available' && !unsupported ? t('cliUpdate.updateAll') : t('cliUpdate.title')}</Text>
            <Text style={styles.versions}>
                {targetVersion && view !== 'none' ? `v${running} → v${targetVersion}` : `v${running}`}
            </Text>
            {view === 'available' && !unsupported && (
                <Pressable onPress={() => WebBrowser.openBrowserAsync(CHANGELOG_URL)} hitSlop={8}>
                    <Text style={styles.link}>{t('cliUpdate.changelog')}</Text>
                </Pressable>
            )}
            <View style={styles.body}>{body}</View>
            {!!notice && <Text style={styles.notice}>{notice}</Text>}
            <View style={styles.buttons}>
                <Pressable
                    style={({ pressed }) => [styles.button, styles.buttonSecondary, pressed && styles.pressed]}
                    onPress={onClose}
                >
                    <Text style={styles.buttonSecondaryText}>
                        {primaryLabel ? t('common.cancel') : t('common.ok')}
                    </Text>
                </Pressable>
                {primaryLabel && (
                    <Pressable
                        style={({ pressed }) => [styles.button, styles.buttonPrimary, (pressed || !canUpdate) && styles.pressed]}
                        onPress={startUpdate}
                        disabled={!canUpdate || starting}
                    >
                        {starting || (view === 'available' && preflight === undefined) ? (
                            <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                        ) : (
                            <Text style={styles.buttonPrimaryText}>{primaryLabel}</Text>
                        )}
                    </Pressable>
                )}
            </View>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        width: 340,
        maxWidth: '100%',
        borderRadius: 16,
        padding: 20,
        borderWidth: 1,
        borderColor: theme.colors.modal.border,
        backgroundColor: theme.colors.surface,
    },
    title: {
        fontSize: 17,
        textAlign: 'center',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    versions: {
        fontSize: 14,
        textAlign: 'center',
        marginTop: 6,
        color: theme.colors.textSecondary,
        ...Typography.mono(),
    },
    link: {
        fontSize: 14,
        textAlign: 'center',
        marginTop: 6,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
    body: {
        marginTop: 16,
        gap: 10,
    },
    impacts: {
        gap: 10,
    },
    impactRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
    },
    impactText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default(),
    },
    impactEmphasis: {
        color: theme.colors.textDestructive,
        ...Typography.default('semiBold'),
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    statusText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default(),
    },
    message: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default(),
    },
    hint: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    // The whole error, scrolling past a few lines
    errorBox: {
        maxHeight: 200,
        flexGrow: 0,
        borderRadius: 10,
        backgroundColor: theme.colors.box.error.background,
    },
    errorContent: {
        padding: 10,
    },
    errorText: {
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.box.error.text,
        ...Typography.mono(),
    },
    commandBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        backgroundColor: theme.colors.surfaceHigh,
    },
    commandText: {
        flex: 1,
        flexShrink: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.mono(),
        _web: {
            overflowWrap: 'anywhere',
            wordBreak: 'break-word',
        },
    },
    copyIcon: {
        flexShrink: 0,
    },
    notice: {
        marginTop: 12,
        fontSize: 13,
        color: theme.colors.textDestructive,
        ...Typography.default(),
    },
    buttons: {
        flexDirection: 'row',
        gap: 10,
        marginTop: 20,
    },
    button: {
        flex: 1,
        // The spinner a button shows while busy is taller than its label
        minHeight: 44,
        paddingVertical: 12,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    buttonSecondary: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    buttonSecondaryText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    buttonPrimary: {
        backgroundColor: theme.colors.button.primary.background,
    },
    buttonPrimaryText: {
        fontSize: 15,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    pressed: {
        opacity: 0.7,
    },
}));
