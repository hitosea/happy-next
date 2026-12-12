import React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import type { Session } from '@/sync/storageTypes';
import { useSessionMarkerColor } from '@/sync/storage';
import { getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionRowFlash } from './SessionRowFlash';
import { PressHighlight } from './PressHighlight';
import { StatusDot } from './StatusDot';
import { SESSION_MARKER_COLOR_VALUES, SESSION_SELECTION_BAR_GRAY, sessionMarkerTint } from './SessionColorMarker';
import { sliceVisibleSubsessions } from './subsessionTree';
import { t } from '@/text';

const ROW_INSET = 8;
const ROW_RADIUS = 6;
const CHILD_ROW_HEIGHT = 36;
const MARKER_HEIGHT = 18;
const MARKER_INSET = (CHILD_ROW_HEIGHT - MARKER_HEIGHT) / 2;

const styles = StyleSheet.create((theme) => ({
    container: {
        marginBottom: 2,
    },
    rowOuter: {
        position: 'relative',
    },
    rowFrame: {
        marginHorizontal: ROW_INSET,
        marginBottom: 1,
    },
    rowShape: {
        borderRadius: ROW_RADIUS,
    },
    row: {
        height: CHILD_ROW_HEIGHT,
        paddingRight: 8,
        borderRadius: ROW_RADIUS,
        overflow: 'hidden',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    rowHovered: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    rowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    selectionBar: {
        position: 'absolute',
        left: 0,
        top: MARKER_INSET,
        bottom: MARKER_INSET + 1,
        width: 3,
        borderRadius: 1.5,
        backgroundColor: SESSION_SELECTION_BAR_GRAY,
    },
    railVertical: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        width: 1.5,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.14)',
    },
    railVerticalHalf: {
        bottom: CHILD_ROW_HEIGHT / 2,
    },
    railBranch: {
        position: 'absolute',
        top: CHILD_ROW_HEIGHT / 2 - 0.75,
        height: 1.5,
        width: 9,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.14)',
    },
    statusSlot: {
        width: 14,
        height: 14,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    unreadDot: {
        width: 7,
        height: 7,
        borderRadius: 3.5,
        backgroundColor: '#007AFF',
    },
    idleDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    title: {
        flex: 1,
        fontSize: 13.5,
        lineHeight: 18,
        ...Typography.default('regular'),
    },
    titleConnected: {
        color: theme.colors.sessionList.text,
    },
    titleDisconnected: {
        color: theme.colors.textSecondary,
    },
    metaTag: {
        fontSize: 11,
        lineHeight: 14,
        color: theme.colors.textSecondary,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.05)',
        overflow: 'hidden',
        flexShrink: 0,
        maxWidth: 110,
        ...Typography.default(),
    },
    moreRow: {
        height: 30,
        marginHorizontal: ROW_INSET,
        borderRadius: ROW_RADIUS,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingRight: 8,
    },
    moreText: {
        fontSize: 12,
        color: theme.colors.textLink,
        ...Typography.default('medium'),
    },
}));

function getSubsessionContextTag(
    child: Session,
    parent: Session,
    machineNames: ReadonlyMap<string, string>,
): string | null {
    const childMachineId = child.metadata?.machineId ?? null;
    const parentMachineId = parent.metadata?.machineId ?? null;
    if (childMachineId && parentMachineId && childMachineId !== parentMachineId) {
        const name = machineNames.get(childMachineId) ?? child.metadata?.host ?? childMachineId.slice(0, 8);
        return `@${name}`;
    }
    const branchName = (child.metadata as any)?.worktree?.branchName;
    if (typeof branchName === 'string' && branchName.trim().length > 0) {
        return branchName.trim();
    }
    if (child.metadata?.path && parent.metadata?.path && child.metadata.path !== parent.metadata.path) {
        const parts = child.metadata.path.replace(/\\/g, '/').split('/').filter(Boolean);
        const leaf = parts[parts.length - 1];
        if (leaf && leaf.includes('worktree')) {
            return 'worktree';
        }
    }
    return null;
}

interface SubsessionTreeRowProps {
    session: Session;
    parentSession: Session;
    selectedSessionId?: string;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
    childrenByParentId?: ReadonlyMap<string, Session[]>;
    depth: number;
    compact: boolean;
    isLastSibling: boolean;
    machineNames: ReadonlyMap<string, string>;
}

const SubsessionTreeRow = React.memo(function SubsessionTreeRow({
    session,
    parentSession,
    selectedSessionId,
    registerSessionRowRef,
    childrenByParentId,
    depth,
    compact,
    isLastSibling,
    machineNames,
}: SubsessionTreeRowProps) {
    const { theme } = useUnistyles();
    const sessionStatus = useSessionStatus(session);
    const markerColor = useSessionMarkerColor(session.id);
    const navigateToSession = useNavigateToSession();
    const sessionName = getSessionName(session);
    const selected = selectedSessionId === session.id;
    const contextTag = getSubsessionContextTag(session, parentSession, machineNames);

    const setRowRef = React.useCallback((ref: View | null) => {
        registerSessionRowRef?.(session.id, ref);
    }, [registerSessionRowRef, session.id]);

    // Base left anchor lines up neatly beneath the parent row's avatar/dot column
    const baseIndent = compact ? 28 : 34;
    const stepIndent = 16;
    const railX = baseIndent + (depth - 1) * stepIndent;
    const contentPaddingLeft = railX + 12 - ROW_INSET;

    const childSessions = childrenByParentId?.get(session.id);

    return (
        <View>
            <View ref={setRowRef} style={styles.rowOuter}>
                {/* Subtle vertical tree rail + horizontal branch tick */}
                <View
                    pointerEvents="none"
                    style={[
                        styles.railVertical,
                        { left: railX },
                        isLastSibling && styles.railVerticalHalf,
                    ]}
                />
                <View
                    pointerEvents="none"
                    style={[styles.railBranch, { left: railX }]}
                />

                <View style={styles.rowFrame}>
                    <SessionContextMenu session={session} highlightShape={styles.rowShape}>
                        <Pressable
                            style={({ hovered, pressed }: any) => [
                                styles.row,
                                { paddingLeft: Math.max(8, contentPaddingLeft) },
                                markerColor
                                    ? {
                                        backgroundColor: sessionMarkerTint(
                                            markerColor,
                                            selected ? 'selected' : Platform.OS === 'web' && (hovered || pressed) ? 'hover' : 'rest',
                                            theme.dark,
                                        ),
                                    }
                                    : [
                                        Platform.OS === 'web' && (hovered || pressed) && styles.rowHovered,
                                        selected && styles.rowSelected,
                                    ],
                            ]}
                            android_ripple={Platform.OS === 'android' ? { color: theme.colors.surfaceRipple, borderless: false, foreground: true } : undefined}
                            onPress={() => navigateToSession(session.id)}
                        >
                            {({ pressed }) => (
                                <>
                                    {pressed && Platform.OS === 'ios' && <PressHighlight style={styles.rowShape} />}
                                    <SessionRowFlash sessionId={session.id} style={styles.rowShape} />
                                    <View style={styles.statusSlot}>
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
                                                    styles.idleDot,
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
                                    <Text
                                        style={[
                                            styles.title,
                                            sessionStatus.isConnected ? styles.titleConnected : styles.titleDisconnected,
                                        ]}
                                        numberOfLines={1}
                                        ref={(el: any) => {
                                            if (Platform.OS === 'web' && el) {
                                                el.title = sessionName;
                                            }
                                        }}
                                    >
                                        {sessionName}
                                    </Text>
                                    {contextTag ? (
                                        <Text style={styles.metaTag} numberOfLines={1}>
                                            {contextTag}
                                        </Text>
                                    ) : null}
                                </>
                            )}
                        </Pressable>
                    </SessionContextMenu>
                </View>

                {selected ? (
                    <View
                        pointerEvents="none"
                        style={[
                            styles.selectionBar,
                            { backgroundColor: markerColor ? SESSION_MARKER_COLOR_VALUES[markerColor] : SESSION_SELECTION_BAR_GRAY },
                        ]}
                    />
                ) : null}
            </View>

            {/* Render nested depth-2 subsessions recursively */}
            {childSessions && childSessions.length > 0 ? (
                <SubsessionTreeBranch
                    parentSession={session}
                    childrenByParentId={childrenByParentId}
                    selectedSessionId={selectedSessionId}
                    registerSessionRowRef={registerSessionRowRef}
                    depth={depth + 1}
                    compact={compact}
                />
            ) : null}
        </View>
    );
});

export interface SubsessionTreeBranchProps {
    parentSession: Session;
    childrenByParentId?: ReadonlyMap<string, Session[]>;
    selectedSessionId?: string;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
    depth?: number;
    compact?: boolean;
}

/**
 * Renders a parent session's subsessions as an always-expanded tree directly beneath the parent row.
 * Never folds/collapses the tree itself; when there are more than 5 subsessions, shows the top 5
 * plus a "Show more (N more)" / "Show less" button underneath.
 */
export const SubsessionTreeBranch = React.memo(function SubsessionTreeBranch({
    parentSession,
    childrenByParentId,
    selectedSessionId,
    registerSessionRowRef,
    depth = 1,
    compact = false,
}: SubsessionTreeBranchProps) {
    const { theme } = useUnistyles();
    const machineNames = useMachineNameMap();
    const [expanded, setExpanded] = React.useState(false);

    const children = childrenByParentId?.get(parentSession.id);
    if (!children || children.length === 0) {
        return null;
    }

    const { visible, hiddenCount, hasOverflow } = sliceVisibleSubsessions(children, expanded);
    const baseIndent = compact ? 28 : 34;
    const stepIndent = 16;
    const railX = baseIndent + (depth - 1) * stepIndent;
    const morePaddingLeft = Math.max(8, railX + 12 - ROW_INSET);

    return (
        <View style={styles.container}>
            {visible.map((child, index) => (
                <SubsessionTreeRow
                    key={child.id}
                    session={child}
                    parentSession={parentSession}
                    selectedSessionId={selectedSessionId}
                    registerSessionRowRef={registerSessionRowRef}
                    childrenByParentId={childrenByParentId}
                    depth={depth}
                    compact={compact}
                    isLastSibling={!hasOverflow && index === visible.length - 1}
                    machineNames={machineNames}
                />
            ))}

            {hasOverflow ? (
                <View style={styles.rowOuter}>
                    <View
                        pointerEvents="none"
                        style={[styles.railVertical, { left: railX, bottom: 15 }]}
                    />
                    <Pressable
                        onPress={() => setExpanded((prev) => !prev)}
                        style={({ hovered }: any) => [
                            styles.moreRow,
                            { paddingLeft: morePaddingLeft },
                            Platform.OS === 'web' && hovered && styles.rowHovered,
                        ]}
                    >
                        <Ionicons
                            name={expanded ? 'chevron-up' : 'chevron-down'}
                            size={13}
                            color={theme.colors.textLink}
                        />
                        <Text style={styles.moreText}>
                            {expanded
                                ? t('subsession.collapse')
                                : t('subsession.expandMore', { count: hiddenCount })}
                        </Text>
                    </Pressable>
                </View>
            ) : null}
        </View>
    );
});
