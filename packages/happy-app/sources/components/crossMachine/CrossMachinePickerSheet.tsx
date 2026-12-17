import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { CROSS_MACHINE_AGENTS, CROSS_MACHINE_CAPABILITIES } from 'happy-wire';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from '@/components/glassSheet';
import { MachineIcon } from '@/components/MachineAvatar';
import { Typography } from '@/constants/Typography';
import type { Machine } from '@/sync/storageTypes';
import { isMachineOnline } from '@/utils/machineUtils';
import { t } from '@/text';
import { CrossMachineAgentIcon } from './CrossMachineAgentIcon';
import {
    getCrossMachineAgentLabel,
    getCrossMachineCapabilityIcon,
    getCrossMachineCapabilityLabel,
    getMachineDisplayName,
} from './crossMachineMeta';

export interface CrossMachinePickerOption {
    value: string;
    title: string;
    icon?: React.ReactNode;
}

export function useCrossMachinePickerOptions(machines: readonly Machine[]) {
    const { theme } = useUnistyles();

    const renderMachineIcon = React.useCallback(
        (machineId: string) => {
            const machine = machines.find((m) => m.id === machineId);
            const online = machine ? isMachineOnline(machine) : false;
            const statusColor = online ? theme.colors.status.connected : theme.colors.status.disconnected;
            return (
                <MachineIcon
                    machineId={machineId}
                    size={26}
                    statusColor={statusColor}
                    fallback={<Ionicons name="desktop-outline" size={24} color={statusColor} />}
                />
            );
        },
        [machines, theme.colors.status.connected, theme.colors.status.disconnected],
    );

    const machineOptions = React.useMemo<CrossMachinePickerOption[]>(
        () => machines.map((machine) => ({
            value: machine.id,
            title: getMachineDisplayName(machine),
            icon: renderMachineIcon(machine.id),
        })),
        [machines, renderMachineIcon],
    );

    const agentOptions = React.useMemo<CrossMachinePickerOption[]>(
        () => CROSS_MACHINE_AGENTS.map((agent) => ({
            value: agent,
            title: getCrossMachineAgentLabel(agent),
            icon: <CrossMachineAgentIcon agent={agent} />,
        })),
        [],
    );

    const capabilityOptions = React.useMemo<CrossMachinePickerOption[]>(
        () => CROSS_MACHINE_CAPABILITIES.map((cap) => ({
            value: cap,
            title: getCrossMachineCapabilityLabel(cap),
            icon: (
                <Ionicons
                    name={getCrossMachineCapabilityIcon(cap)}
                    size={22}
                    color={theme.colors.textSecondary}
                />
            ),
        })),
        [theme.colors.textSecondary],
    );

    return { renderMachineIcon, machineOptions, agentOptions, capabilityOptions };
}

export interface CrossMachinePickerSheetProps {
    visible: boolean;
    title: string;
    footer?: string;
    mode: 'single' | 'multi';
    options: readonly CrossMachinePickerOption[];
    /** Top wildcard row for multi-select mode (e.g. "Any machine" / "All agents"). */
    anyLabel?: string;
    anyIcon?: React.ReactNode;
    selectedValues: readonly string[];
    onSelectSingle?: (value: string) => void;
    onToggleMulti?: (value: string) => void;
    onClearMulti?: () => void;
    onClose: () => void;
}

function SheetContent({
    children,
    bottomPadding,
    maxHeight,
}: {
    children: React.ReactNode;
    bottomPadding: number;
    maxHeight: number;
}) {
    const contentContainerStyle = { paddingBottom: bottomPadding };
    if (Platform.OS === 'web') {
        return (
            <BottomSheetView>
                <ScrollView
                    style={{ maxHeight }}
                    contentContainerStyle={contentContainerStyle}
                    keyboardShouldPersistTaps="handled"
                >
                    {children}
                </ScrollView>
            </BottomSheetView>
        );
    }
    return (
        <BottomSheetScrollView
            contentContainerStyle={contentContainerStyle}
            keyboardShouldPersistTaps="handled"
        >
            {children}
        </BottomSheetScrollView>
    );
}

/**
 * Native bottom-sheet picker matching `MachineSwitcherSheet` and `ContextDiagnosticsSheet`:
 * - Single scrollable child inside `AppBottomSheet` so dynamic sizing never overlaps the heading.
 * - Transparent rows sitting directly on the sheet's own surface (Liquid Glass / grouped background),
 *   using `sheetFill(theme.colors.surface)` only for selected/pressed states.
 */
export const CrossMachinePickerSheet = React.memo<CrossMachinePickerSheetProps>(({
    visible,
    title,
    footer,
    mode,
    options,
    anyLabel,
    anyIcon,
    selectedValues,
    onSelectSingle,
    onToggleMulti,
    onClearMulti,
    onClose,
}) => {
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { height: windowHeight } = useWindowDimensions();

    React.useEffect(() => {
        if (visible) {
            sheetRef.current?.present();
        } else {
            sheetRef.current?.dismiss();
        }
    }, [visible]);

    const maxHeight = Math.max(320, Math.round(windowHeight * 0.72));
    const bottomPadding = Math.max(sheetSafeAreaBottom(insets.bottom), 12) + 8;
    const canReset = mode === 'multi' && selectedValues.length > 0 && Boolean(onClearMulti);
    const selectedBg = sheetFill(theme.colors.surface);

    const renderRow = (
        key: string,
        label: string,
        icon: React.ReactNode,
        selected: boolean,
        onPress: () => void,
    ) => (
        <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={onPress}
            style={({ pressed }) => [
                styles.row,
                (selected || pressed) && { backgroundColor: selectedBg },
            ]}
        >
            {icon ? <View style={styles.rowIcon}>{icon}</View> : null}
            <Text style={styles.rowTitle} numberOfLines={1}>
                {label}
            </Text>
            <View style={styles.rowCheck}>
                {selected && <Ionicons name="checkmark" size={19} color={theme.colors.textLink} />}
            </View>
        </Pressable>
    );

    return (
        <AppBottomSheet
            ref={sheetRef}
            enableDynamicSizing
            maxDynamicContentSize={maxHeight}
            onDismiss={onClose}
        >
            <SheetContent bottomPadding={bottomPadding} maxHeight={maxHeight}>
                <View style={styles.heading}>
                    <Text style={styles.title} numberOfLines={1}>
                        {title}
                    </Text>
                    <View style={styles.headingActions}>
                        {canReset && (
                            <Pressable onPress={onClearMulti} hitSlop={8} style={styles.resetBtn}>
                                <Text style={styles.resetText}>{t('common.reset')}</Text>
                            </Pressable>
                        )}
                        <Pressable
                            onPress={onClose}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={t('settingsCrossMachine.reorderDone')}
                            style={[styles.closeBtn, { backgroundColor: selectedBg }]}
                        >
                            <Ionicons name="close" size={16} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                </View>

                {footer ? <Text style={styles.summary}>{footer}</Text> : null}

                <View style={styles.list}>
                    {mode === 'multi' && anyLabel && renderRow(
                        '__any__',
                        anyLabel,
                        anyIcon,
                        selectedValues.length === 0,
                        () => onClearMulti?.(),
                    )}
                    {options.map((opt) =>
                        renderRow(
                            opt.value,
                            opt.title,
                            opt.icon,
                            selectedValues.includes(opt.value),
                            () => {
                                if (mode === 'single') {
                                    onSelectSingle?.(opt.value);
                                    onClose();
                                } else {
                                    onToggleMulti?.(opt.value);
                                }
                            },
                        ),
                    )}
                </View>
            </SheetContent>
        </AppBottomSheet>
    );
});

const styles = StyleSheet.create((theme) => ({
    heading: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 18,
        paddingBottom: 10,
        gap: 12,
    },
    title: {
        flex: 1,
        fontSize: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    headingActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    resetBtn: {
        paddingHorizontal: 4,
        paddingVertical: 4,
    },
    resetText: {
        fontSize: 14,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    closeBtn: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    summary: {
        paddingHorizontal: 18,
        paddingBottom: 8,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    list: {
        paddingTop: 2,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: 52,
        paddingHorizontal: 18,
        paddingVertical: 10,
    },
    rowIcon: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
    },
    rowTitle: {
        flex: 1,
        fontSize: 15.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    rowCheck: {
        width: 22,
        alignItems: 'center',
    },
}));
