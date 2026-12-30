import * as React from 'react';
import { View, Pressable, ScrollView, Platform, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { SessionScopeDot } from './SessionScopeDot';
import { ScheduledTaskStatusDot } from './scheduledTasks/ScheduledTaskStatusDot';
import type { ScheduledTaskDot } from '@/utils/scheduledTaskDot';
import { requestSessionListJump } from './sessionListJump';
import { MachineRailContextMenu, menuAt, type ContextMenuEvent, type MachineRailMenu, type MachineRailMenuItem } from './MachineRailContextMenu';
import { useMouseReorder } from '@/hooks/useMouseReorder';
import { MACHINE_AVATAR_COLORS, MACHINE_AVATAR_ICONS, resolveMachineAvatar } from './MachineAvatar';
import { useSetting } from '@/sync/storage';
import { getMachineInitials, type SessionListSelection, type SessionMachineGroup, type SessionScopeDot as Dot } from './sessionListScope';

export const MACHINE_RAIL_BUTTON_SIZE = 34;
const BUTTON_SIZE = MACHINE_RAIL_BUTTON_SIZE;
const ISLAND_BUTTON_SIZE = 32;
// A machine button plus the gap under it: one place in the order while dragging.
const MACHINE_PITCH = BUTTON_SIZE + 10;
export const MACHINE_RAIL_WIDTH = 56;

type RailButtonProps = {
    label: string;
    active: boolean;
    onPress: () => void;
    online?: boolean;
    dot?: Dot;
    customDot?: React.ReactNode;
    badgeCount?: number;
    // An action inside the bottom floating island: transparent at rest, subtle circle highlight on hover/active.
    plain?: boolean;
    slotStyle?: StyleProp<ViewStyle>;
    // A machine's avatar color, filling the circular tile without a border; picked, it keeps its color
    // and tints the side indicator to match.
    tint?: string;
    onContextMenu?: (event: ContextMenuEvent) => void;
    // Reordering (web): the slot is grabbed with the mouse, and the tile shows the grab cursor.
    onPointerDown?: (event: any) => void;
    buttonStyle?: StyleProp<ViewStyle>;
    children: React.ReactNode;
};

// Web shows the label as the browser tooltip; native gets it as the accessibility label only.
function setTooltip(label: string) {
    return (element: any) => {
        if (Platform.OS === 'web' && element && typeof element === 'object') element.title = label;
    };
}

const RailButton = React.memo(({ label, active, onPress, online, dot = 'none', customDot, badgeCount = 0, plain, slotStyle, tint, onContextMenu, onPointerDown, buttonStyle, children }: RailButtonProps) => {
    const styles = stylesheet;
    return (
        <View
            style={[plain ? styles.islandButtonSlot : styles.buttonSlot, slotStyle]}
            {...(onPointerDown ? { onPointerDown } : {})}
        >
            {active && !plain && (
                <View style={[styles.activeIndicator, tint !== undefined && { backgroundColor: tint }]} />
            )}
            <Pressable
                ref={setTooltip(label)}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ selected: active }}
                onPress={onPress}
                // Spread rather than written inline: `onContextMenu` is a DOM prop the React Native types do not carry.
                {...(onContextMenu ? { onContextMenu } : {})}
                style={({ hovered, pressed }: any) => [
                    plain ? styles.islandButton : styles.button,
                    plain && !active && (hovered || pressed) && styles.islandButtonHovered,
                    plain && active && styles.islandButtonActive,
                    !plain && !active && !tint && (hovered || pressed) && styles.buttonHovered,
                    !plain && active && !tint && styles.buttonActive,
                    tint !== undefined && { backgroundColor: tint },
                    // An offline machine steps back so the online ones stand out, unless it is the one shown.
                    online === false && !active && !hovered && styles.buttonOffline,
                    buttonStyle,
                ]}
            >
                {children}
                {badgeCount > 0 ? (
                    <View style={styles.islandBadge}>
                        <Text style={styles.islandBadgeText}>
                            {badgeCount > 99 ? '99+' : badgeCount}
                        </Text>
                    </View>
                ) : (customDot || dot !== 'none') ? (
                    <View style={plain ? styles.islandStatusDotSlot : styles.statusDotSlot}>
                        {customDot ?? <SessionScopeDot dot={dot} size={8} />}
                    </View>
                ) : null}
            </Pressable>
        </View>
    );
});

// The rail's footer icons all share one 24x24 grid with a 1.5px round stroke so visual weight,
// optical size, and crispness stay uniform across every entry.
const GEAR_PATH = 'M9.671 4.136C9.785 2.935 10.794 2.017 12 2.017C13.207 2.017 14.216 2.935 14.33 4.136C14.397 4.896 14.831 5.575 15.491 5.957C16.152 6.338 16.957 6.373 17.649 6.051C18.745 5.553 20.04 5.969 20.643 7.011C21.245 8.054 20.958 9.383 19.979 10.084C19.355 10.522 18.983 11.237 18.983 12C18.983 12.762 19.355 13.477 19.979 13.915C20.958 14.616 21.245 15.945 20.643 16.988C20.04 18.03 18.745 18.446 17.649 17.948C16.957 17.626 16.152 17.661 15.491 18.042C14.831 18.424 14.397 19.103 14.33 19.863C14.216 21.064 13.207 21.982 12 21.982C10.794 21.982 9.785 21.064 9.671 19.863C9.604 19.103 9.17 18.423 8.509 18.042C7.848 17.66 7.043 17.625 6.351 17.948C5.255 18.446 3.96 18.03 3.357 16.988C2.755 15.945 3.042 14.616 4.021 13.915C4.645 13.477 5.017 12.762 5.017 12C5.017 11.237 4.645 10.522 4.021 10.084C3.044 9.383 2.757 8.054 3.359 7.013C3.961 5.971 5.254 5.555 6.35 6.051C7.042 6.373 7.847 6.338 8.508 5.957C9.168 5.575 9.602 4.896 9.671 4.136Z';

const STROKE = { strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

const InboxIcon = ({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Rect x={2.75} y={4.75} width={18.5} height={14.5} rx={2.5} stroke={color} {...STROKE} />
        <Path d="M3.5 6.5l7.7 5.75a1.35 1.35 0 0 0 1.6 0L20.5 6.5" stroke={color} {...STROKE} />
    </Svg>
);

const TodoIcon = ({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Rect x={3.25} y={4.25} width={5.5} height={5.5} rx={1.25} stroke={color} {...STROKE} />
        <Path d="M3.25 16.5l2 2 3.75-4" stroke={color} {...STROKE} />
        <Path d="M12.5 6.25h8.25M12.5 12h8.25M12.5 17.75h8.25" stroke={color} {...STROKE} />
    </Svg>
);

const GitHubIcon = ({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
            d="M15 21.5v-3.75a4.8 4.8 0 0 0-1-3.35c3 0 5.75-1.95 5.75-5.35.08-1.2-.26-2.4-.98-3.38.28-1.12.28-2.28 0-3.42 0 0-1 0-2.92 1.45a10.4 10.4 0 0 0-7.7 0C6.25 2.25 5.25 2.25 5.25 2.25c-.28 1.14-.28 2.3 0 3.42a5.2 5.2 0 0 0-.98 3.38c0 3.4 2.75 5.35 5.75 5.35-.38.48-.66 1.02-.83 1.6-.16.58-.21 1.18-.14 1.78v3.72"
            stroke={color}
            {...STROKE}
        />
        <Path d="M9 17.75c-4.35 1.85-4.85-1.85-6.75-1.85" stroke={color} {...STROKE} />
    </Svg>
);

const SettingsIcon = ({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path d={GEAR_PATH} stroke={color} {...STROKE} />
        <Circle cx={12} cy={12} r={3} stroke={color} {...STROKE} />
    </Svg>
);

// An alarm clock (bells and feet), the scheduled-task mark used across the app
const AlarmIcon = ({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Circle cx={12} cy={13} r={7.75} stroke={color} {...STROKE} />
        <Path d="M12 9v4l2.5 1.5" stroke={color} {...STROKE} />
        <Path d="M5.25 3.25 2.75 5.75M18.75 3.25l2.5 2.5M6.5 19l-1.5 1.75M17.5 19l1.5 1.75" stroke={color} {...STROKE} />
    </Svg>
);

const FOOTER_ISLAND_GAP = 6;

export const MachineRail = React.memo(({
    groups,
    selection,
    onSelect,
    hasShared,
    hasSharedByMe,
    sharedDot,
    sharedByMeDot,
    sessionCount,
    inboxActive,
    inboxBadgeCount = 0,
    inboxHasContent = false,
    onInbox,
    dootaskActive,
    onDootask,
    githubActive,
    onGithub,
    scheduledTasksActive,
    scheduledTasksDot = 'none',
    onScheduledTasks,
    settingsActive,
    onSettings,
    onMachineDetails,
    onNewSession,
    onOpenTerminal,
    hasUnreadInSelection,
    onMarkScopeRead,
    hasUnreadInbox,
    onMarkInboxRead,
    hasUnreadScheduledTasks,
    onMarkScheduledTasksRead,
    hideIdleMachines,
    onHideIdleMachinesChange,
    onReorderMachines,
    onReorderingChange,
    header,
    allMachinesIcon,
    topPadding,
}: {
    groups: SessionMachineGroup[];
    selection: SessionListSelection;
    onSelect: (selection: SessionListSelection) => void;
    hasShared: boolean;
    hasSharedByMe: boolean;
    sharedDot: Dot;
    sharedByMeDot: Dot;
    sessionCount: number;
    inboxActive?: boolean;
    inboxBadgeCount?: number;
    inboxHasContent?: boolean;
    onInbox?: () => void;
    dootaskActive?: boolean;
    onDootask?: () => void;
    githubActive?: boolean;
    onGithub?: () => void;
    scheduledTasksActive?: boolean;
    scheduledTasksDot?: ScheduledTaskDot;
    onScheduledTasks?: () => void;
    settingsActive: boolean;
    onSettings: () => void;
    // The right-click menus (web): a machine's actions, and the rail's own display option.
    onMachineDetails: (machineId: string) => void;
    onNewSession: (machineId: string) => void;
    onOpenTerminal: (machineId: string) => void;
    hasUnreadInSelection: (selection: SessionListSelection) => boolean;
    onMarkScopeRead: (selection: SessionListSelection) => void;
    hasUnreadInbox?: () => boolean;
    onMarkInboxRead?: () => void;
    hasUnreadScheduledTasks?: () => boolean;
    onMarkScheduledTasksRead?: () => void;
    hideIdleMachines: boolean;
    onHideIdleMachinesChange: (hide: boolean) => void;
    // The machines on the rail in the order they were dragged into.
    onReorderMachines: (machineIds: string[]) => void;
    // Reordering began, was kept (Done, a click elsewhere), or was cancelled with Escape, which
    // puts back the order it began with.
    onReorderingChange: (change: 'start' | 'done' | 'cancel') => void;
    // Sits above the rail's buttons, used to clear system window controls (iPad Stage Manager / Catalyst).
    header?: React.ReactNode;
    // Custom icon for the top "All machines" button (e.g. the app logo on browser web).
    allMachinesIcon?: React.ReactNode;
    // Optional top padding when no header is present, to align the top button with the adjacent header row.
    topPadding?: number;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const machineAvatars = useSetting('machineAvatars');
    const machines = groups.filter(group => !group.unknown);
    const scopeIconColor = (active: boolean) => active
        ? theme.colors.text
        : (theme.dark ? 'rgba(255, 255, 255, 0.72)' : 'rgba(0, 0, 0, 0.62)');
    const toolIconColor = (active: boolean) => active
        ? theme.colors.text
        : (theme.dark ? 'rgba(255, 255, 255, 0.68)' : 'rgba(0, 0, 0, 0.62)');
    // Tapping the machine already shown, or All machines when shown, reveals the next session that
    // wants a look, like double-tapping the phone's sessions tab; any other tap switches to it.
    const selectOrJump = (next: SessionListSelection) => {
        if (next === selection) requestSessionListJump();
        else onSelect(next);
    };

    // Reordering, entered from the right-click menus: the machine buttons are dragged with the mouse
    // instead of picked, until Done in the menu or a click anywhere off the machines keeps the new
    // order, or Escape takes it back.
    const [reordering, setReordering] = React.useState(false);
    const canReorder = Platform.OS === 'web' && machines.length >= 2;
    const machinesRef = React.useRef<HTMLElement | null>(null);
    const machineIds = React.useMemo(() => machines.map(group => group.id), [machines]);
    const reorder = useMouseReorder(machineIds, MACHINE_PITCH, onReorderMachines);
    const onReorderingChangeRef = React.useRef(onReorderingChange);
    onReorderingChangeRef.current = onReorderingChange;
    const startReordering = () => {
        onReorderingChangeRef.current('start');
        setReordering(true);
    };
    const endReordering = React.useCallback((change: 'done' | 'cancel') => {
        onReorderingChangeRef.current(change);
        setReordering(false);
    }, []);
    React.useEffect(() => {
        if (!canReorder && reordering) endReordering('done');
    }, [canReorder, reordering, endReordering]);
    React.useEffect(() => {
        if (!reordering || typeof document === 'undefined') return;
        const handlePointerDown = (event: PointerEvent) => {
            // A right-click is left to open the menu, which offers Done.
            if (event.button !== 0) return;
            if (!(event.target instanceof Node && machinesRef.current?.contains(event.target))) endReordering('done');
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') endReordering('cancel');
        };
        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('keydown', handleKeyDown, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('keydown', handleKeyDown, true);
        };
    }, [reordering, endReordering]);

    const [menu, setMenu] = React.useState<MachineRailMenu | null>(null);
    const closeMenu = React.useCallback(() => setMenu(null), []);
    const reorderItem: MachineRailMenuItem[] = !canReorder ? [] : reordering
        ? [{ label: t('sessionScope.reorderMachinesDone'), icon: 'checkmark-outline', onPress: () => endReordering('done') }]
        : [{ label: t('sessionScope.reorderMachines'), icon: 'swap-vertical-outline', onPress: startReordering }];
    const openMachineMenu = (group: SessionMachineGroup) => (event: ContextMenuEvent) => setMenu(menuAt(event, [
        { label: t('sessionScope.markAllRead'), icon: 'checkmark-done-outline', disabled: !hasUnreadInSelection(group.id), onPress: () => onMarkScopeRead(group.id) },
        { label: t('sessionScope.newSession'), icon: 'add-circle-outline', startsSection: true, onPress: () => onNewSession(group.id) },
        { label: t('sessionScope.openTerminal'), icon: 'terminal-outline', disabled: !group.online, onPress: () => onOpenTerminal(group.id) },
        { label: t('sessionScope.machineDetails'), icon: 'information-circle-outline', startsSection: true, onPress: () => onMachineDetails(group.id) },
        ...reorderItem,
    ]));
    const openMarkAllReadMenu = (label: string, hasUnread: () => boolean, onMarkRead: () => void) => (event: ContextMenuEvent) => setMenu(menuAt(event, [
        { label, icon: 'checkmark-done-outline', disabled: !hasUnread(), onPress: onMarkRead },
    ]));
    const openScopeMenu = (target: SessionListSelection) => openMarkAllReadMenu(
        t('sessionScope.markAllRead'),
        () => hasUnreadInSelection(target),
        () => onMarkScopeRead(target),
    );
    // Anywhere in the machine list outside a machine button: the items name what they will do next.
    const openRailMenu = (event: ContextMenuEvent) => setMenu(menuAt(event, [
        hideIdleMachines
            ? { label: t('sessionScope.showIdleMachines'), icon: 'eye-outline', onPress: () => onHideIdleMachinesChange(false) }
            : { label: t('sessionScope.hideIdleMachines'), icon: 'eye-off-outline', onPress: () => onHideIdleMachinesChange(true) },
        ...reorderItem,
    ]));

    return (
        <View
            style={[
                styles.rail,
                !header && topPadding !== undefined && { paddingTop: topPadding },
                !!header && styles.railWithHeader,
            ]}
        >
            {header}
            <RailButton
                label={`${t('sessionScope.allMachines')} · ${t('sessionScope.sessionCount', { count: sessionCount })}`}
                active={selection === 'all'}
                onPress={() => selectOrJump('all')}
                onContextMenu={Platform.OS === 'web' ? openScopeMenu('all') : undefined}
            >
                {allMachinesIcon ?? (
                    <Ionicons name="grid-outline" size={16} color={scopeIconColor(selection === 'all')} />
                )}
            </RailButton>
            <View style={styles.separator} />
            <ScrollView
                style={styles.machines}
                contentContainerStyle={styles.machinesContent}
                showsVerticalScrollIndicator={false}
                {...(Platform.OS === 'web' ? { onContextMenu: openRailMenu } : {})}
            >
                <View
                    ref={(node) => { machinesRef.current = node as unknown as HTMLElement | null; }}
                    style={[styles.machineList, reordering && styles.machineListReordering]}
                >
                    {machines.map((group, index) => {
                        const active = selection === group.id;
                        const avatar = resolveMachineAvatar(machineAvatars, group.id);
                        const status = group.online ? t('status.online') : t('status.offline');
                        const dragged = reorder.drag?.id === group.id;
                        return (
                            <RailButton
                                key={group.id}
                                label={`${group.name} · ${status} · ${t('sessionScope.sessionCount', { count: group.sessions.length })}`}
                                active={active}
                                online={group.online}
                                dot={group.dot}
                                onPress={reordering ? noop : () => selectOrJump(group.id)}
                                tint={avatar ? MACHINE_AVATAR_COLORS[avatar.color] : undefined}
                                onContextMenu={openMachineMenu(group)}
                                onPointerDown={reordering ? (event) => reorder.start(group.id, event) : undefined}
                                slotStyle={reordering && reorder.drag ? [
                                    { transform: [{ translateY: reorder.offsetOf(group.id, index) }] },
                                    dragged ? styles.slotDragged : styles.slotShifting,
                                ] : undefined}
                                buttonStyle={reordering ? (reorder.drag ? styles.buttonGrabbing : styles.buttonGrab) : undefined}
                            >
                                {avatar ? (
                                    <Ionicons name={MACHINE_AVATAR_ICONS[avatar.icon]} size={18} color="#FFFFFF" />
                                ) : (
                                    <Text
                                        numberOfLines={1}
                                        style={[styles.initials, { color: scopeIconColor(active) }]}
                                    >
                                        {getMachineInitials(group.name)}
                                    </Text>
                                )}
                            </RailButton>
                        );
                    })}
                </View>
                {(hasShared || hasSharedByMe) && <View style={styles.separator} />}
                {hasShared && (
                    <RailButton
                        label={t('session.sharing.sharedWithMeSessions')}
                        active={selection === 'shared'}
                        dot={sharedDot}
                        onPress={() => onSelect('shared')}
                        onContextMenu={Platform.OS === 'web' ? openScopeMenu('shared') : undefined}
                    >
                        <Ionicons name="people-outline" size={16} color={scopeIconColor(selection === 'shared')} />
                    </RailButton>
                )}
                {hasSharedByMe && (
                    <RailButton
                        label={t('session.sharing.sharedByMeSessions')}
                        active={selection === 'sharedByMe'}
                        dot={sharedByMeDot}
                        onPress={() => onSelect('sharedByMe')}
                        onContextMenu={Platform.OS === 'web' ? openScopeMenu('sharedByMe') : undefined}
                    >
                        <Ionicons name="share-outline" size={16} color={scopeIconColor(selection === 'sharedByMe')} />
                    </RailButton>
                )}
            </ScrollView>
            <View style={styles.footerIsland}>
                {onInbox && (
                    <RailButton
                        label={t('tabs.inbox')}
                        active={!!inboxActive}
                        badgeCount={inboxBadgeCount}
                        customDot={inboxHasContent && !inboxBadgeCount
                            ? <View style={styles.inboxDot} />
                            : undefined}
                        plain
                        onPress={onInbox}
                        onContextMenu={Platform.OS === 'web' && onMarkInboxRead
                            ? openMarkAllReadMenu(t('sessionScope.markAllRead'), () => !!hasUnreadInbox?.(), onMarkInboxRead)
                            : undefined}
                    >
                        <InboxIcon size={20} color={toolIconColor(!!inboxActive)} />
                    </RailButton>
                )}
                {onScheduledTasks && (
                    <RailButton
                        label={t('scheduledTasks.title')}
                        active={!!scheduledTasksActive}
                        customDot={scheduledTasksDot !== 'none'
                            ? <ScheduledTaskStatusDot dot={scheduledTasksDot} size={6} />
                            : undefined}
                        plain
                        onPress={onScheduledTasks}
                        onContextMenu={Platform.OS === 'web' && onMarkScheduledTasksRead
                            ? openMarkAllReadMenu(t('scheduledTasks.markAllRead'), () => !!hasUnreadScheduledTasks?.(), onMarkScheduledTasksRead)
                            : undefined}
                    >
                        <AlarmIcon size={20} color={toolIconColor(!!scheduledTasksActive)} />
                    </RailButton>
                )}
                {onDootask && (
                    <RailButton
                        label={t('tabs.dootask')}
                        active={!!dootaskActive}
                        plain
                        onPress={onDootask}
                    >
                        <TodoIcon size={20} color={toolIconColor(!!dootaskActive)} />
                    </RailButton>
                )}
                {onGithub && (
                    <RailButton
                        label={t('tabs.github')}
                        active={!!githubActive}
                        plain
                        onPress={onGithub}
                    >
                        <GitHubIcon size={20} color={toolIconColor(!!githubActive)} />
                    </RailButton>
                )}
                <RailButton
                    label={t('tabs.settings')}
                    active={settingsActive}
                    plain
                    onPress={onSettings}
                >
                    <SettingsIcon size={20} color={toolIconColor(settingsActive)} />
                </RailButton>
            </View>
            <MachineRailContextMenu menu={menu} onClose={closeMenu} />
        </View>
    );
});

const noop = () => {};

const stylesheet = StyleSheet.create((theme) => ({
    rail: {
        width: MACHINE_RAIL_WIDTH,
        paddingTop: 10,
        paddingBottom: 12,
        alignItems: 'center',
        gap: 10,
        borderRightWidth: StyleSheet.hairlineWidth,
        borderRightColor: theme.colors.divider,
    },
    railWithHeader: {
        paddingTop: 0,
    },
    machines: {
        flex: 1,
        alignSelf: 'stretch',
    },
    machinesContent: {
        alignItems: 'center',
        gap: 10,
        paddingVertical: 2,
    },
    // Spelled out at rest, so reordering eases in from and back to these. The border is always
    // there, unseen until reordering, with the margins taking back its width so it moves nothing.
    machineList: {
        alignSelf: 'stretch',
        alignItems: 'center',
        gap: 10,
        marginHorizontal: -1,
        marginTop: -1,
        marginBottom: -1,
        paddingVertical: 0,
        borderRadius: 14,
        borderWidth: 1,
        borderStyle: 'dashed',
        borderColor: 'transparent',
        ...Platform.select({
            web: {
                transitionProperty: 'margin, padding, border-color',
                transitionDuration: '180ms',
                transitionTimingFunction: 'ease-out',
            } as any,
        }),
    },
    // Marks the machines as being reordered with a dashed outline, which no tile color blends into.
    // The outline and padding are pulled back below; above, the scroll view's own padding is all
    // there is to pull into (any further and the scroll view clips the outline's top), so the
    // machines ease down a little.
    machineListReordering: {
        marginHorizontal: 6,
        marginTop: -2,
        marginBottom: -6,
        paddingVertical: 4,
        borderColor: theme.colors.textSecondary,
    },
    slotDragged: {
        zIndex: 1,
    },
    // Web: the machines stepping aside glide into place rather than jump.
    slotShifting: {
        transitionProperty: 'transform',
        transitionDuration: '150ms',
    } as any,
    buttonGrab: {
        cursor: 'grab',
    } as any,
    buttonGrabbing: {
        cursor: 'grabbing',
    } as any,
    // Bottom floating glass pill island: anchors the visual weight of the rail so the top machines
    // never feel top-heavy, while scaling vertically as utility entries grow.
    // 42px outer - 2px border = 40px inner (r=20); 32px button (r=16) + 4px padding keeps them strictly concentric.
    footerIsland: {
        width: 42,
        paddingVertical: 4,
        borderRadius: 21,
        alignItems: 'center',
        gap: FOOTER_ISLAND_GAP,
    },
    separator: {
        width: 20,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    buttonSlot: {
        width: MACHINE_RAIL_WIDTH,
        alignItems: 'center',
        justifyContent: 'center',
    },
    islandButtonSlot: {
        width: ISLAND_BUTTON_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
    },
    activeIndicator: {
        position: 'absolute',
        left: 0,
        width: 3,
        height: 16,
        borderTopRightRadius: 3,
        borderBottomRightRadius: 3,
        backgroundColor: theme.colors.text,
    },
    button: {
        width: BUTTON_SIZE,
        height: BUTTON_SIZE,
        borderRadius: BUTTON_SIZE / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.dark ? theme.colors.surfaceHighest : 'rgba(0, 0, 0, 0.06)',
    },
    buttonHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(0, 0, 0, 0.09)',
    },
    buttonActive: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.12)',
    },
    islandButton: {
        width: ISLAND_BUTTON_SIZE,
        height: ISLAND_BUTTON_SIZE,
        borderRadius: ISLAND_BUTTON_SIZE / 2,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'transparent',
    },
    islandButtonHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.055)',
    },
    islandButtonActive: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(0, 0, 0, 0.1)',
    },
    buttonOffline: {
        opacity: 0.4,
    },
    initials: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
    statusDotSlot: {
        position: 'absolute',
        right: -2,
        top: -2,
        width: 12,
        height: 12,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.groupped.background,
    },
    islandStatusDotSlot: {
        position: 'absolute',
        right: 0,
        top: 0,
        width: 10,
        height: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    inboxDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: '#007AFF',
    },
    islandBadge: {
        position: 'absolute',
        top: -2,
        right: -3,
        minWidth: 15,
        height: 15,
        borderRadius: 7.5,
        paddingHorizontal: 3,
        backgroundColor: theme.colors.status.error,
        alignItems: 'center',
        justifyContent: 'center',
    },
    islandBadgeText: {
        color: '#FFFFFF',
        fontSize: 9,
        ...Typography.default('semiBold'),
    },
}));
