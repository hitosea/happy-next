import React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { EditSquareIcon } from './EditSquareIcon';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import type { Session } from '@/sync/storageTypes';
import { isSessionNotificationsMuted } from 'happy-wire';
import {
    useSessionHasPendingScheduledTask,
    useSessionHasDraft,
    useSessionHasScheduled,
    useSessionMarkerColor,
} from '@/sync/storage';
import { getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionForkSpinner } from './SessionForkSpinner';
import { useSessionForking } from '@/utils/sessionForkProgress';
import { SessionRowFlash } from './SessionRowFlash';
import { PressHighlight } from './PressHighlight';
import { StatusDot } from './StatusDot';
import {
    SESSION_MARKER_COLOR_VALUES,
    SESSION_SELECTION_BAR_GRAY,
    sessionMarkerTint,
} from './SessionColorMarker';
import { ensureSessionListWebStyles, makeWebRowActivationProps, useWebTitleRef } from './sessionRowWebStyles';

export const COMPACT_ROW_INSET = 8;
export const COMPACT_ROW_RADIUS = 6;
export const COMPACT_ROW_HEIGHT = 42;
export const COMPACT_ROW_GAP = 2;
export const COMPACT_TITLE_FONT_SIZE = 16;
export const COMPACT_LIST_INSET = 16;
export const COMPACT_DOT_SLOT_SIZE = 24;
export const COMPACT_DOT_SLOT_GAP = 8;
export const COMPACT_TREE_RAIL_WIDTH = 1;

const MARKER_HEIGHT = 20;
const MARKER_INSET = (COMPACT_ROW_HEIGHT - MARKER_HEIGHT) / 2;
const TREE_RAIL_DOT_HALF_CLEARANCE = 7;

export interface AncestorTreeRail {
    left: number;
    width: number;
}

const stylesheet = StyleSheet.create((theme) => ({
    // Full width, so the selection's bar can stand at the list's edge beside the inset row.
    sessionRowOuter: {
        position: 'relative',
    },
    // Per-row tree rail container matching the exact dot slot column (`alignItems: 'center'`),
    // pausing symmetrically at y = 14..28 around the dot center (y = 21) so no line cuts through the dot.
    treeRailColumn: {
        position: 'absolute',
        left: COMPACT_LIST_INSET,
        width: COMPACT_DOT_SLOT_SIZE,
        top: 0,
        bottom: 0,
        alignItems: 'center',
    },
    treeRailFull: {
        width: COMPACT_TREE_RAIL_WIDTH,
        flex: 1,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    treeRailTop: {
        position: 'absolute',
        top: 0,
        height: 14,
        width: COMPACT_TREE_RAIL_WIDTH,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    treeRailBottom: {
        position: 'absolute',
        top: 28,
        bottom: 0,
        width: COMPACT_TREE_RAIL_WIDTH,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    sessionRowFrame: {
        marginHorizontal: COMPACT_ROW_INSET,
        marginBottom: 2,
    },
    rowShape: {
        borderRadius: COMPACT_ROW_RADIUS,
    },
    sessionRow: {
        height: COMPACT_ROW_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: COMPACT_ROW_RADIUS,
        // On web, omit `overflow: hidden` so WebKit does not allocate a clipping RenderLayer
        // per compact/subsession row across hundreds of sidebar rows.
        overflow: Platform.OS === 'web' ? undefined : 'hidden',
        paddingRight: COMPACT_LIST_INSET - COMPACT_ROW_INSET,
        paddingLeft: COMPACT_LIST_INSET - COMPACT_ROW_INSET,
    },
    compactDotSlot: {
        width: COMPACT_DOT_SLOT_SIZE,
        height: COMPACT_DOT_SLOT_SIZE,
        marginRight: COMPACT_DOT_SLOT_GAP,
        alignItems: 'center',
        justifyContent: 'center',
    },
    compactIdleDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    sessionRowUnindented: {
        paddingLeft: COMPACT_LIST_INSET - COMPACT_ROW_INSET,
    },
    sessionRowHovered: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    sessionRowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    // The selected row's bar, at the list's own edge rather than the row's: in the row's colour, or
    // grey when it has none. The row's bottom margin is under the wrapper too, hence the 2.
    selectionBar: {
        position: 'absolute',
        left: 0,
        top: MARKER_INSET,
        bottom: MARKER_INSET + 2,
        width: 3,
        borderRadius: 1.5,
    },
    sessionContent: {
        flex: 1,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    sessionTitle: {
        fontSize: 16,
        flex: 1,
        ...Typography.default('regular'),
    },
    sessionTitleConnected: {
        color: theme.colors.sessionList.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#007AFF',
    },
    statusMark: {
        marginLeft: 8,
    },
    rightTagContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        marginLeft: 8,
        flexShrink: 0,
        maxWidth: 100,
        overflow: Platform.OS === 'web' ? undefined : 'hidden',
    },
    rightTagIcon: {
        opacity: 0.78,
        lineHeight: 12,
        marginTop: Platform.OS === 'web' ? 0.5 : 1,
        flexShrink: 0,
    },
    rightTagText: {
        fontSize: 12,
        lineHeight: 14,
        includeFontPadding: false,
        color: theme.colors.textSecondary,
        opacity: 0.85,
        flexShrink: 1,
        minWidth: 0,
        ...Typography.default('regular'),
    },
}));

export interface CompactSessionRightTag {
    label: string;
    icon?: React.ComponentProps<typeof Ionicons>['name'];
}

export interface CompactSessionRowProps {
    session: Session;
    selected?: boolean;
    /** Not under a project header (the pinned group), so no left tree rail. */
    unindented?: boolean;
    /** Suppresses this row's own vertical tree rail above/below its dot (e.g. when an outer thread bar draws the guide). */
    hideOwnTreeRail?: boolean;
    /** Ends the vertical tree rail at this row's dot instead of continuing downward. */
    isLastInProject?: boolean;
    /** Left offset (screen x) of the tree rail & status dot slot. Defaults to 16. */
    treeLeft?: number;
    /** Width of the tree rail & status dot slot. Defaults to 24 (matches project avatar). */
    treeSlotWidth?: number;
    /** Gap between the status dot slot and the title. Defaults to 8. */
    treeSlotGap?: number;
    /** Optional continuing ancestor vertical guide rails rendered behind this row. */
    ancestorRails?: readonly AncestorTreeRail[];
    /** Optional lightweight borderless indicator shown on the right (e.g. remote machine icon + name or worktree branch). */
    rightTag?: string | CompactSessionRightTag | null;
    /** Row height in px. Defaults to `COMPACT_ROW_HEIGHT` (42). */
    rowHeight?: number;
    /** Vertical gap below the row in px. Defaults to `COMPACT_ROW_GAP` (2). */
    rowGap?: number;
    /** Title font size in px. Defaults to `COMPACT_TITLE_FONT_SIZE` (16). */
    titleFontSize?: number;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
    onBeforeNavigate?: () => void;
}

export const CompactSessionRow = React.memo(({
    session,
    selected,
    registerSessionRowRef,
    unindented,
    hideOwnTreeRail,
    isLastInProject,
    treeLeft = COMPACT_LIST_INSET,
    treeSlotWidth = COMPACT_DOT_SLOT_SIZE,
    treeSlotGap = COMPACT_DOT_SLOT_GAP,
    ancestorRails,
    rightTag,
    rowHeight = COMPACT_ROW_HEIGHT,
    rowGap = COMPACT_ROW_GAP,
    titleFontSize = COMPACT_TITLE_FONT_SIZE,
    onBeforeNavigate,
}: CompactSessionRowProps) => {
    const styles = stylesheet;
    const rowShape = styles.rowShape;
    const sessionStatus = useSessionStatus(session);
    const { theme } = useUnistyles();
    if (Platform.OS === 'web') {
        ensureSessionListWebStyles({
            dark: theme.dark,
            rowHover: theme.colors.sessionList.rowHover,
            surfaceSelected: theme.colors.surfaceSelected,
        });
    }
    const hasDraft = useSessionHasDraft(session.id);
    const hasScheduled = useSessionHasScheduled(session.id);
    const hasPendingScheduledTask = useSessionHasPendingScheduledTask(session.id);
    const isSubsession = Boolean(session.parentSessionId || session.metadata?.subsession?.parentSessionId);
    const showMutedIndicator = !isSubsession && isSessionNotificationsMuted(session);
    const forking = useSessionForking(session.id);
    const markerColor = useSessionMarkerColor(session.id);
    const sessionName = getSessionName(session);
    const titleRef = useWebTitleRef(sessionName);
    const navigateToSession = useNavigateToSession();
    const handlePress = React.useCallback(() => {
        onBeforeNavigate?.();
        navigateToSession(session.id);
    }, [navigateToSession, onBeforeNavigate, session.id]);
    const webRowActivation = React.useMemo(
        () => Platform.OS === 'web' ? makeWebRowActivationProps(handlePress) : null,
        [handlePress],
    );
    const setRowRef = React.useCallback((ref: View | null) => {
        registerSessionRowRef?.(session.id, ref);
    }, [registerSessionRowRef, session.id]);

    const rowPaddingLeft = unindented
        ? COMPACT_LIST_INSET - COMPACT_ROW_INSET
        : Math.max(COMPACT_LIST_INSET - COMPACT_ROW_INSET, treeLeft - COMPACT_ROW_INSET);

    const hasCustomRowHeight = rowHeight !== COMPACT_ROW_HEIGHT;
    const hasCustomRowGap = rowGap !== COMPACT_ROW_GAP;
    const dotCenterY = rowHeight / 2;
    const railTopHeight = Math.max(0, dotCenterY - TREE_RAIL_DOT_HALF_CLEARANCE);
    const railBottomTop = dotCenterY + TREE_RAIL_DOT_HALF_CLEARANCE;
    const markerHeight = hasCustomRowHeight ? Math.round(rowHeight * 0.5) : MARKER_HEIGHT;
    const markerInset = (rowHeight - markerHeight) / 2;

    const rowInnerContent = (
        <>
            <SessionRowFlash sessionId={session.id} style={rowShape} />
            {!unindented && (
                <View
                    {...(Platform.OS === 'web' ? ({ dataSet: { srContent: 'true' } } as any) : null)}
                    style={[
                        styles.compactDotSlot,
                        treeSlotWidth !== COMPACT_DOT_SLOT_SIZE ? { width: treeSlotWidth } : null,
                        treeSlotGap !== COMPACT_DOT_SLOT_GAP ? { marginRight: treeSlotGap } : null,
                    ]}
                >
                    {sessionStatus.hasUnreadCompletion ? (
                        <View style={styles.unreadDot} />
                    ) : sessionStatus.state === 'permission_required'
                        || sessionStatus.state === 'thinking'
                        || sessionStatus.state === 'syncing'
                        || sessionStatus.state === 'awaiting' ? (
                        <StatusDot
                            color={sessionStatus.statusDotColor}
                            isPulsing={sessionStatus.isPulsing}
                        />
                    ) : (
                        <View
                            style={[
                                styles.compactIdleDot,
                                {
                                    backgroundColor: sessionStatus.isConnected
                                        ? theme.colors.status.connected
                                        : theme.colors.textSecondary,
                                    opacity: sessionStatus.isConnected ? 0.85 : 0.35,
                                },
                            ]}
                        />
                    )}
                </View>
            )}
            <View
                style={styles.sessionContent}
                {...(Platform.OS === 'web' ? ({ dataSet: { srContent: 'true' } } as any) : null)}
            >
                <View style={styles.sessionTitleRow}>
                    <Text
                        style={[
                            styles.sessionTitle,
                            titleFontSize !== COMPACT_TITLE_FONT_SIZE ? { fontSize: titleFontSize } : null,
                            sessionStatus.isConnected ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                        ]}
                        numberOfLines={1}
                        ref={Platform.OS === 'web' ? titleRef : undefined}
                    >
                        {sessionName}
                    </Text>
                    {rightTag ? (() => {
                        const tagLabel = typeof rightTag === 'string' ? rightTag : rightTag.label;
                        const tagIcon = typeof rightTag === 'string' ? undefined : rightTag.icon;
                        return (
                            <View style={styles.rightTagContainer}>
                                {tagIcon ? (
                                    <Ionicons
                                        name={tagIcon}
                                        size={11}
                                        color={theme.colors.textSecondary}
                                        style={styles.rightTagIcon}
                                    />
                                ) : null}
                                <Text
                                    style={styles.rightTagText}
                                    numberOfLines={1}
                                    ellipsizeMode="tail"
                                >
                                    {tagLabel}
                                </Text>
                            </View>
                        );
                    })() : null}
                    {(() => {
                        if (unindented) {
                            if (sessionStatus.hasUnreadCompletion) {
                                return <View style={[styles.unreadDot, styles.statusMark]} />;
                            }
                            if (sessionStatus.state === 'permission_required'
                                || sessionStatus.state === 'thinking'
                                || sessionStatus.state === 'syncing'
                                || sessionStatus.state === 'awaiting') {
                                return (
                                    <StatusDot
                                        color={sessionStatus.statusDotColor}
                                        isPulsing={sessionStatus.isPulsing}
                                        style={styles.statusMark}
                                    />
                                );
                            }
                        }
                        if (hasDraft) {
                            return (
                                <EditSquareIcon
                                    size={14}
                                    color={theme.colors.textSecondary}
                                    style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                                />
                            );
                        }
                        return null;
                    })()}
                    {showMutedIndicator && (
                        <Ionicons
                            name="notifications-off-outline"
                            size={13}
                            color={theme.colors.textSecondary}
                            style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                        />
                    )}
                    {hasPendingScheduledTask && (
                        <Ionicons
                            name="alarm-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                        />
                    )}
                    {hasScheduled && (
                        <Ionicons
                            name="time-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                        />
                    )}
                    {forking && <SessionForkSpinner size={12} style={styles.statusMark} />}
                </View>
            </View>
        </>
    );

    const itemContent = (
        <View
            style={[styles.sessionRowFrame, hasCustomRowGap ? { marginBottom: rowGap } : null]}
            {...(Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null)}
        >
            <SessionContextMenu session={session} highlightShape={rowShape}>
                {Platform.OS === 'web' ? (
                    <View
                        {...(webRowActivation as any)}
                        {...({
                            dataSet: {
                                sr: 'row',
                                ...(selected ? { srSelected: 'true' } : null),
                                ...(markerColor ? { srMarker: markerColor } : null),
                            },
                        } as any)}
                        style={[
                            styles.sessionRow,
                            hasCustomRowHeight ? { height: rowHeight } : null,
                            unindented
                                ? styles.sessionRowUnindented
                                : { paddingLeft: rowPaddingLeft },
                            markerColor
                                ? {
                                    backgroundColor: sessionMarkerTint(
                                        markerColor,
                                        selected ? 'selected' : 'rest',
                                        theme.dark,
                                    ),
                                }
                                : selected
                                    ? styles.sessionRowSelected
                                    : null,
                        ]}
                    >
                        {rowInnerContent}
                    </View>
                ) : (
                    <Pressable
                        style={({ pressed }: any) => [
                            styles.sessionRow,
                            hasCustomRowHeight ? { height: rowHeight } : null,
                            unindented
                                ? styles.sessionRowUnindented
                                : { paddingLeft: rowPaddingLeft },
                            markerColor
                                ? {
                                    backgroundColor: sessionMarkerTint(
                                        markerColor,
                                        selected ? 'selected' : 'rest',
                                        theme.dark,
                                    ),
                                }
                                : selected && styles.sessionRowSelected,
                        ]}
                        android_ripple={Platform.OS === 'android' ? { color: theme.colors.surfaceRipple, borderless: false, foreground: true } : undefined}
                        onPress={handlePress}
                    >
                        {({ pressed }) => (
                            <>
                                {pressed && Platform.OS === 'ios' && <PressHighlight style={rowShape} />}
                                {rowInnerContent}
                            </>
                        )}
                    </Pressable>
                )}
            </SessionContextMenu>
        </View>
    );

    const selectionBar = selected ? (
        <View
            pointerEvents="none"
            {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
            style={[
                styles.selectionBar,
                hasCustomRowHeight || hasCustomRowGap
                    ? { top: markerInset, bottom: markerInset + rowGap }
                    : null,
                { backgroundColor: markerColor ? SESSION_MARKER_COLOR_VALUES[markerColor] : SESSION_SELECTION_BAR_GRAY },
            ]}
        />
    ) : null;

    const needsPositionedOuter = Boolean(selected || (ancestorRails && ancestorRails.length > 0) || (!unindented && !hideOwnTreeRail));
    return (
        <View
            ref={setRowRef}
            style={styles.sessionRowOuter}
            {...(Platform.OS === 'web'
                ? ({ dataSet: needsPositionedOuter ? { srRel: 'true' } : { srStatic: 'true' } } as any)
                : null)}
        >
            {itemContent}
            {ancestorRails?.map((rail, index) => (
                <View
                    key={`${rail.left}-${rail.width}-${index}`}
                    pointerEvents="none"
                    {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
                    style={[
                        styles.treeRailColumn,
                        { left: rail.left, width: rail.width },
                    ]}
                >
                    <View style={styles.treeRailFull} />
                </View>
            ))}
            {!unindented && !hideOwnTreeRail && (
                <View
                    pointerEvents="none"
                    {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
                    style={[
                        styles.treeRailColumn,
                        treeLeft !== COMPACT_LIST_INSET ? { left: treeLeft } : null,
                        treeSlotWidth !== COMPACT_DOT_SLOT_SIZE ? { width: treeSlotWidth } : null,
                    ]}
                >
                    <View
                        {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
                        style={[
                            styles.treeRailTop,
                            hasCustomRowHeight ? { height: railTopHeight } : null,
                        ]}
                    />
                    {!isLastInProject && (
                        <View
                            {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
                            style={[
                                styles.treeRailBottom,
                                hasCustomRowHeight ? { top: railBottomTop } : null,
                            ]}
                        />
                    )}
                </View>
            )}
            {selectionBar}
        </View>
    );
});
