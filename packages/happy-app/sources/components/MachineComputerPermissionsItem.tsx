import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { Text } from '@/components/StyledText';
import { showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import {
    openComputerPermissionsWindow,
    refreshComputerDoctor,
    useComputerRuntime,
} from '@/computer/computerPanelState';
import { summarizeComputerDoctor } from '@/computer/computerTypes';
import { getCurrentLanguage, t, type TranslationKey } from '@/text';

/**
 * Expandable macOS Computer Use permissions row for the machine details page.
 * Mirrors `MachineAvatarPicker`: collapses to a single `Item` with a rotating chevron
 * and aggregate grant status, and expands in place with full-width aligned rows and actions.
 *
 * Meant as an `ItemGroup` child, which injects `showDivider`.
 */
export const MachineComputerPermissionsItem = React.memo(({
    machineId,
    machineOnline,
    showDivider = true,
}: {
    machineId: string;
    machineOnline: boolean;
    showDivider?: boolean;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const [expanded, setExpanded] = React.useState(false);
    const [manualRefreshing, setManualRefreshing] = React.useState(false);

    const doctor = useComputerRuntime((state) => state.doctorByMachine[machineId] ?? null);
    const loading = useComputerRuntime((state) => !!state.loadingDoctorByMachine[machineId]);
    const error = useComputerRuntime((state) => state.doctorErrorByMachine[machineId] ?? null);
    const opening = useComputerRuntime((state) => !!state.openingPermissionsByMachine[machineId]);

    const summary = React.useMemo(() => summarizeComputerDoctor(doctor), [doctor]);
    const allGranted =
        summary.permissions.length > 0 &&
        summary.permissions.every((permission) => permission.granted);
    const anyNotGranted = summary.permissions.some(
        (permission) => permission.status === 'not-granted',
    );

    const rotation = useSharedValue(0);
    React.useEffect(() => {
        rotation.value = withTiming(expanded ? 90 : 0, { duration: 180 });
    }, [expanded, rotation]);
    const chevronStyle = useAnimatedStyle(() => ({
        transform: [{ rotate: `${rotation.value}deg` }],
    }));

    React.useEffect(() => {
        if (!loading && manualRefreshing) {
            setManualRefreshing(false);
        }
    }, [loading, manualRefreshing]);

    React.useEffect(() => {
        if (!machineOnline) return;
        void refreshComputerDoctor(machineId);
    }, [machineId, machineOnline]);

    const handleToggle = React.useCallback(() => {
        setExpanded((prev) => {
            const next = !prev;
            if (next && machineOnline && !loading) {
                void refreshComputerDoctor(machineId);
            }
            return next;
        });
    }, [machineId, machineOnline, loading]);

    const handleOpenPermissions = React.useCallback(async () => {
        if (!machineOnline) return;
        const result = await openComputerPermissionsWindow(machineId, {
            locale: getCurrentLanguage(),
        });
        if (!result) return;
        if (result.opened) {
            showToast(t('computerPanel.permissionsOpenedNotice'));
        } else if (result.alreadyGranted) {
            showToast(t('computerPanel.permissionsAlreadyGrantedNotice'));
        } else {
            showToast(
                result.message
                    ? `${t('computerPanel.permissionsOpenFailedNotice')}: ${result.message}`
                    : t('computerPanel.permissionsOpenFailedNotice'),
            );
        }
    }, [machineId, machineOnline]);

    const handleRefresh = React.useCallback(() => {
        if (!machineOnline) return;
        setManualRefreshing(true);
        // If a silent background check is already in flight, attach loading UI to it
        // instead of firing a duplicate RPC; otherwise start a fresh check.
        if (!useComputerRuntime.getState().loadingDoctorByMachine[machineId]) {
            void refreshComputerDoctor(machineId).finally(() => {
                setManualRefreshing(false);
            });
        }
    }, [machineId, machineOnline]);

    const summaryColor = allGranted
        ? theme.colors.success
        : anyNotGranted
            ? theme.colors.textDestructive
            : theme.colors.textSecondary;

    const summaryLabel = allGranted
        ? t('computerPanel.permissionGranted')
        : anyNotGranted
            ? t('computerPanel.permissionNotGranted')
            : t('computerPanel.permissionUnknown');

    return (
        <View>
            <Item
                title="Computer Use"
                subtitle={t('computerPanel.doctorTitle')}
                icon={
                    <Ionicons
                        name={allGranted ? 'shield-checkmark-outline' : 'shield-outline'}
                        size={29}
                        color={allGranted ? theme.colors.success : anyNotGranted ? theme.colors.textDestructive : '#007AFF'}
                    />
                }
                rightElement={
                    <View style={styles.rightCluster}>
                        {loading && !doctor ? (
                            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        ) : (
                            <Text style={[styles.summaryText, { color: summaryColor }]}>
                                {summaryLabel}
                            </Text>
                        )}
                        <Animated.View style={[styles.chevron, chevronStyle]}>
                            <Ionicons
                                name="chevron-forward"
                                size={CHEVRON_SIZE}
                                color={theme.colors.groupped.chevron}
                            />
                        </Animated.View>
                    </View>
                }
                showChevron={false}
                showDivider={expanded || showDivider}
                onPress={handleToggle}
            />
            {expanded && (
                <View style={styles.expandedContent}>
                    <Text style={styles.caption}>{t('computerPanel.doctorTitle')}</Text>
                    <View style={styles.permissionGrid}>
                        {summary.permissions.map((permission) => {
                            const statusText = permission.granted
                                ? t('computerPanel.permissionGranted')
                                : permission.status === 'not-granted'
                                    ? t('computerPanel.permissionNotGranted')
                                    : permission.status === 'unsupported'
                                        ? t('computerPanel.permissionUnsupported')
                                        : t('computerPanel.permissionUnknown');
                            const statusColor = permission.granted
                                ? theme.colors.success
                                : permission.status === 'not-granted'
                                    ? theme.colors.textDestructive
                                    : theme.colors.textSecondary;
                            return (
                                <View key={permission.id} style={styles.permissionChip}>
                                    <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                                    <Text style={styles.permissionLabel}>
                                        {t(permission.labelKey as TranslationKey)}
                                    </Text>
                                    <Text style={[styles.permissionStatus, { color: statusColor }]}>
                                        {statusText}
                                    </Text>
                                </View>
                            );
                        })}
                    </View>

                    {error ? (
                        <Text style={styles.errorText}>
                            {`${t('computerPanel.doctorCheckError')}: ${error}`}
                        </Text>
                    ) : null}

                    <View style={styles.actionsRow}>
                        <Pressable
                            accessibilityRole="button"
                            onPress={handleOpenPermissions}
                            disabled={!machineOnline || opening}
                            hitSlop={8}
                            style={({ pressed }) => [
                                styles.linkAction,
                                (!machineOnline || opening) && styles.actionDisabled,
                                pressed && styles.pressed,
                            ]}
                        >
                            <Text style={[styles.linkActionText, opening && styles.hiddenText]}>
                                {t('computerPanel.openPermissionsButton')}
                            </Text>
                            {opening && (
                                <View style={styles.actionSpinnerOverlay} pointerEvents="none">
                                    <ActivityIndicator size="small" color={theme.colors.textLink} />
                                </View>
                            )}
                        </Pressable>

                        <Pressable
                            accessibilityRole="button"
                            onPress={handleRefresh}
                            disabled={!machineOnline || manualRefreshing}
                            hitSlop={8}
                            style={({ pressed }) => [
                                styles.linkAction,
                                (!machineOnline || manualRefreshing) && styles.actionDisabled,
                                pressed && styles.pressed,
                            ]}
                        >
                            <Text style={[styles.secondaryLinkText, manualRefreshing && styles.hiddenText]}>
                                {t('computerPanel.doctorRefresh')}
                            </Text>
                            {manualRefreshing && (
                                <View style={styles.actionSpinnerOverlay} pointerEvents="none">
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                </View>
                            )}
                        </Pressable>
                    </View>
                </View>
            )}
            {expanded && showDivider && <View style={styles.divider} />}
        </View>
    );
});

const CHEVRON_SIZE = Platform.OS === 'ios' ? 17 : 24;

const stylesheet = StyleSheet.create((theme) => ({
    rightCluster: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    summaryText: {
        fontSize: Platform.select({ ios: 17, default: 15 }),
        ...Typography.default(),
    },
    chevron: {
        marginLeft: 2,
    },
    expandedContent: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 16,
        gap: 10,
    },
    caption: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    permissionGrid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 10,
    },
    permissionChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: theme.colors.surfaceHighest,
    },
    statusDot: {
        width: 7,
        height: 7,
        borderRadius: 3.5,
    },
    permissionLabel: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    permissionStatus: {
        fontSize: 13,
        ...Typography.default('semiBold'),
    },
    errorText: {
        fontSize: 13,
        color: theme.colors.textDestructive,
        ...Typography.default(),
    },
    actionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 20,
    },
    linkAction: {
        position: 'relative',
        alignSelf: 'flex-start',
        justifyContent: 'center',
        minHeight: 28,
        paddingVertical: 4,
    },
    hiddenText: {
        opacity: 0,
    },
    actionSpinnerOverlay: {
        ...StyleSheet.absoluteFillObject,
        alignItems: 'center',
        justifyContent: 'center',
    },
    linkActionText: {
        fontSize: 15,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
    secondaryLinkText: {
        fontSize: 15,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    actionDisabled: {
        opacity: 0.45,
    },
    pressed: {
        opacity: 0.6,
    },
    divider: {
        height: Platform.select({ ios: StyleSheet.hairlineWidth, default: 0 }),
        marginLeft: Platform.select({ ios: 75, default: 0 }),
        backgroundColor: theme.colors.divider,
    },
}));
