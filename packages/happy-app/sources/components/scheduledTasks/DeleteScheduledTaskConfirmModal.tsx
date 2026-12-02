import * as React from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { t } from '@/text';

export interface DeleteScheduledTaskConfirmResult {
    confirmed: boolean;
    archiveSessions: boolean;
}

export interface DeleteScheduledTaskWithSessionsResult {
    confirmed: boolean;
    archiveSessions: boolean;
    archiveReuseSession: boolean;
}

interface ConfirmCheckbox {
    label: string;
    defaultChecked: boolean;
}

interface CheckboxConfirmResult {
    confirmed: boolean;
    checked: boolean[];
}

interface ScheduledTaskCheckboxConfirmModalProps {
    title: string;
    message: string;
    checkboxes: ConfirmCheckbox[];
    confirmText: string;
    destructive?: boolean;
    onResolve: (result: CheckboxConfirmResult) => void;
    onClose: () => void;
}

const MODAL_WIDTH = 290;
const MODAL_HORIZONTAL_MARGIN = 32;

function ScheduledTaskCheckboxConfirmModal({
    title,
    message,
    checkboxes,
    confirmText,
    destructive = true,
    onResolve,
    onClose,
}: ScheduledTaskCheckboxConfirmModalProps) {
    const { theme } = useUnistyles();
    const { width: windowWidth } = useWindowDimensions();
    const [checked, setChecked] = React.useState(() => checkboxes.map((checkbox) => checkbox.defaultChecked));
    const settledRef = React.useRef(false);

    const finish = React.useCallback((result: CheckboxConfirmResult) => {
        if (settledRef.current) return;
        settledRef.current = true;
        onResolve(result);
        onClose();
    }, [onClose, onResolve]);

    React.useEffect(() => () => {
        if (!settledRef.current) {
            settledRef.current = true;
            onResolve({ confirmed: false, checked: checkboxes.map(() => false) });
        }
    }, [checkboxes, onResolve]);

    const modalWidth = Math.min(MODAL_WIDTH, windowWidth - MODAL_HORIZONTAL_MARGIN);

    const styles = React.useMemo(() => StyleSheet.create({
        container: {
            backgroundColor: theme.colors.surface,
            borderRadius: 14,
            width: modalWidth,
            overflow: 'hidden',
            shadowColor: theme.colors.shadow.color,
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.25,
            shadowRadius: 4,
            elevation: 5,
        },
        content: {
            paddingHorizontal: 16,
            paddingTop: 20,
            paddingBottom: 16,
            alignItems: 'center',
        },
        title: {
            fontSize: 17,
            textAlign: 'center',
            color: theme.colors.text,
            marginBottom: 4,
        },
        message: {
            fontSize: 13,
            textAlign: 'center',
            color: theme.colors.text,
            marginTop: 4,
            lineHeight: 18,
        },
        checkboxRow: {
            flexDirection: 'row',
            alignItems: 'center',
            marginTop: 14,
            alignSelf: 'stretch',
            paddingVertical: 4,
            paddingHorizontal: 4,
        },
        checkboxRowFollowing: {
            marginTop: 2,
        },
        checkboxLabel: {
            fontSize: 13,
            color: theme.colors.textSecondary,
            marginLeft: 8,
            flex: 1,
            lineHeight: 18,
        },
        buttonContainer: {
            borderTopWidth: 1,
            borderTopColor: theme.colors.divider,
            flexDirection: 'row',
        },
        button: {
            flex: 1,
            paddingVertical: 11,
            alignItems: 'center',
            justifyContent: 'center',
        },
        buttonPressed: {
            backgroundColor: theme.colors.divider,
        },
        buttonSeparator: {
            width: 1,
            backgroundColor: theme.colors.divider,
        },
        cancelText: {
            fontSize: 17,
            color: theme.colors.textLink,
            fontWeight: '400',
        },
        confirmText: {
            fontSize: 17,
            color: destructive ? theme.colors.textDestructive : theme.colors.textLink,
        },
    }), [destructive, modalWidth, theme]);

    return (
        <View style={styles.container}>
            <View style={styles.content}>
                <Text style={[styles.title, Typography.default('semiBold')]}>
                    {title}
                </Text>
                <Text style={[styles.message, Typography.default()]}>
                    {message}
                </Text>
                {checkboxes.map((checkbox, index) => (
                    <Pressable
                        key={checkbox.label}
                        onPress={() => setChecked((prev) => prev.map((value, i) => (i === index ? !value : value)))}
                        style={[styles.checkboxRow, index > 0 && styles.checkboxRowFollowing]}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: checked[index] }}
                    >
                        <Ionicons
                            name={checked[index] ? 'checkbox' : 'square-outline'}
                            size={18}
                            color={checked[index] ? theme.colors.textLink : theme.colors.textSecondary}
                        />
                        <Text style={[styles.checkboxLabel, Typography.default()]}>
                            {checkbox.label}
                        </Text>
                    </Pressable>
                ))}
            </View>
            <View style={styles.buttonContainer}>
                <Pressable
                    style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
                    onPress={() => finish({ confirmed: false, checked: checkboxes.map(() => false) })}
                >
                    <Text style={[styles.cancelText, Typography.default()]}>
                        {t('common.cancel')}
                    </Text>
                </Pressable>
                <View style={styles.buttonSeparator} />
                <Pressable
                    style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
                    onPress={() => finish({ confirmed: true, checked })}
                >
                    <Text style={[styles.confirmText, Typography.default('semiBold')]}>
                        {confirmText}
                    </Text>
                </Pressable>
            </View>
        </View>
    );
}

/** Opens the checkbox confirm modal and resolves with the confirm choice and each checkbox's state. */
function showCheckboxConfirm(props: Omit<ScheduledTaskCheckboxConfirmModalProps, 'onResolve' | 'onClose'>): Promise<CheckboxConfirmResult> {
    return new Promise<CheckboxConfirmResult>((resolve) => {
        Modal.show({
            component: ScheduledTaskCheckboxConfirmModal,
            props: { ...props, onResolve: resolve },
        });
    });
}

/**
 * Asks to delete a scheduled task. Sessions the task's runs left behind get a checkbox that is on by
 * default; the reuse task's bound session gets its own checkbox that is off by default, since it is a
 * conversation the user may want to keep using once the task is gone.
 */
export async function confirmDeleteScheduledTask(
    runSessionCount: number,
    hasReuseSession: boolean,
): Promise<DeleteScheduledTaskWithSessionsResult> {
    if (runSessionCount <= 0 && !hasReuseSession) {
        const confirmed = await Modal.confirm(
            t('scheduledTasks.deleteTitle'),
            t('scheduledTasks.deleteConfirm'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('common.delete'),
                destructive: true,
            },
        );
        return { confirmed, archiveSessions: false, archiveReuseSession: false };
    }

    const checkboxes = [
        ...(runSessionCount > 0
            ? [{ label: t('scheduledTasks.deleteArchiveSessionsCheckbox', { count: runSessionCount }), defaultChecked: true }]
            : []),
        ...(hasReuseSession
            ? [{ label: t('scheduledTasks.deleteArchiveReuseSessionCheckbox'), defaultChecked: false }]
            : []),
    ];
    const { confirmed, checked } = await showCheckboxConfirm({
        title: t('scheduledTasks.deleteTitle'),
        message: t('scheduledTasks.deleteConfirmWithSessions'),
        checkboxes,
        confirmText: t('common.delete'),
        destructive: true,
    });
    return {
        confirmed,
        archiveSessions: runSessionCount > 0 && checked[0],
        archiveReuseSession: hasReuseSession && checked[checkboxes.length - 1],
    };
}

export async function confirmResetReuseSession(
    hasArchivableSession: boolean,
): Promise<DeleteScheduledTaskConfirmResult> {
    if (!hasArchivableSession) {
        const confirmed = await Modal.confirm(
            t('scheduledTasks.resetReuseSessionTitle'),
            t('scheduledTasks.resetReuseSessionConfirm'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('scheduledTasks.resetReuseSessionAction'),
            },
        );
        return { confirmed, archiveSessions: false };
    }

    const { confirmed, checked } = await showCheckboxConfirm({
        title: t('scheduledTasks.resetReuseSessionTitle'),
        message: t('scheduledTasks.resetReuseSessionConfirm'),
        checkboxes: [{ label: t('scheduledTasks.resetReuseSessionArchiveCheckbox'), defaultChecked: true }],
        confirmText: t('scheduledTasks.resetReuseSessionAction'),
        destructive: false,
    });
    return { confirmed, archiveSessions: checked[0] };
}

/**
 * Asked when saving an edit releases the reuse task's bound session (machine, agent, directory
 * or session mode changed) while that session is still running or disconnected.
 */
export async function confirmUnbindReuseSessionOnEdit(): Promise<DeleteScheduledTaskConfirmResult> {
    const { confirmed, checked } = await showCheckboxConfirm({
        title: t('scheduledTasks.editUnbindReuseSessionTitle'),
        message: t('scheduledTasks.editUnbindReuseSessionConfirm'),
        checkboxes: [{ label: t('scheduledTasks.resetReuseSessionArchiveCheckbox'), defaultChecked: true }],
        confirmText: t('common.save'),
        destructive: false,
    });
    return { confirmed, archiveSessions: checked[0] };
}
