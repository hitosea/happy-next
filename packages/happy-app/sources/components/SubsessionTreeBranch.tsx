import React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import type { Session } from '@/sync/storageTypes';
import { storage, useSetting } from '@/sync/storage';
import { sessionLastViewedAt } from '@/sync/sync';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { MACHINE_AVATAR_ICONS, resolveMachineAvatar } from './MachineAvatar';
import { StatusDot } from './StatusDot';
import {
    COMPACT_DOT_SLOT_GAP,
    COMPACT_DOT_SLOT_SIZE,
    COMPACT_LIST_INSET,
    COMPACT_ROW_INSET,
    COMPACT_ROW_RADIUS,
    COMPACT_TREE_RAIL_WIDTH,
    CompactSessionRow,
    type AncestorTreeRail,
    type CompactSessionRightTag,
} from './CompactSessionRow';
import {
    getCollapsedSubsessionsIndicator,
    getSubsessionSliceLimits,
    sliceVisibleSubsessions,
    subtreeContainsSession,
    updateExpandedSubsessionBranches,
    type CollapsedSubsessionIndicator,
} from './subsessionTree';
import { t } from '@/text';

const NORMAL_AVATAR_SIZE = Platform.OS === 'web' ? 34 : 40;
const NORMAL_AVATAR_GAP = 12;
const SUBSESSION_ROW_HEIGHT = 34;
const SUBSESSION_ROW_GAP = 0;
const SUBSESSION_TITLE_FONT_SIZE = 15;
const COMPACT_ROOT_EXTRA_BOTTOM_GAP = 3; // 0px row gap + 3px spacer = 3px total below compact subtree
const MORE_ROW_HEIGHT = 30;

const styles = StyleSheet.create((theme) => ({
    containerNormalRoot: {
        marginTop: -2,
        marginBottom: 4,
    },
    compactRootBottomSpacer: {
        position: 'relative',
        height: COMPACT_ROOT_EXTRA_BOTTOM_GAP,
    },
    rowOuter: {
        position: 'relative',
    },
    treeRailColumn: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        alignItems: 'center',
    },
    treeRailFull: {
        width: COMPACT_TREE_RAIL_WIDTH,
        flex: 1,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    moreRailTop: {
        position: 'absolute',
        top: 0,
        height: 8,
        width: COMPACT_TREE_RAIL_WIDTH,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    moreRowFrame: {
        marginHorizontal: COMPACT_ROW_INSET,
        marginBottom: SUBSESSION_ROW_GAP,
    },
    moreRow: {
        height: MORE_ROW_HEIGHT,
        borderRadius: COMPACT_ROW_RADIUS,
        flexDirection: 'row',
        alignItems: 'center',
        paddingRight: COMPACT_LIST_INSET - COMPACT_ROW_INSET,
    },
    moreRowHovered: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    moreIconSlot: {
        height: COMPACT_DOT_SLOT_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
    },
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#007AFF',
    },
    moreText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
}));

function getSubsessionContextTag(
    child: Session,
    parent: Session,
    machineNames: ReadonlyMap<string, string>,
    machineAvatars: Record<string, { icon: string; color: string }>,
): CompactSessionRightTag | null {
    const childMachineId = child.metadata?.machineId ?? null;
    const parentMachineId = parent.metadata?.machineId ?? null;
    if (childMachineId && parentMachineId && childMachineId !== parentMachineId) {
        const name = machineNames.get(childMachineId) ?? child.metadata?.host ?? childMachineId.slice(0, 8);
        const avatar = resolveMachineAvatar(machineAvatars, childMachineId);
        return {
            icon: avatar ? MACHINE_AVATAR_ICONS[avatar.icon] : 'desktop-outline',
            label: name,
        };
    }
    const branchName = (child.metadata as any)?.worktree?.branchName;
    if (typeof branchName === 'string' && branchName.trim().length > 0) {
        return {
            icon: 'git-branch-outline',
            label: branchName.trim(),
        };
    }
    if (child.metadata?.path && parent.metadata?.path && child.metadata.path !== parent.metadata.path) {
        const parts = child.metadata.path.replace(/\\/g, '/').split('/').filter(Boolean);
        const leaf = parts[parts.length - 1];
        if (leaf && leaf.includes('worktree')) {
            return {
                icon: 'git-branch-outline',
                label: 'worktree',
            };
        }
    }
    return null;
}

interface TreeSlotGeometry {
    treeLeft: number;
    treeSlotWidth: number;
    treeSlotGap: number;
}

function resolveTreeSlotGeometry(
    depth: number,
    compact: boolean,
    parentUnindented: boolean,
): TreeSlotGeometry {
    if (!compact) {
        if (depth === 1) {
            // Normal mode depth-1: vertical rail and status dot sit centered directly beneath the
            // parent session's avatar, so child titles align strictly with the parent's title.
            return {
                treeLeft: COMPACT_LIST_INSET,
                treeSlotWidth: NORMAL_AVATAR_SIZE,
                treeSlotGap: NORMAL_AVATAR_GAP,
            };
        }
        const depth1TitleX = COMPACT_LIST_INSET + NORMAL_AVATAR_SIZE + NORMAL_AVATAR_GAP;
        const step = COMPACT_DOT_SLOT_SIZE / 2 + COMPACT_DOT_SLOT_GAP; // 20px per deeper level
        const railCenterX = depth1TitleX + (depth - 2) * step;
        return {
            treeLeft: railCenterX - COMPACT_DOT_SLOT_SIZE / 2,
            treeSlotWidth: COMPACT_DOT_SLOT_SIZE,
            treeSlotGap: COMPACT_DOT_SLOT_GAP,
        };
    }

    if (parentUnindented) {
        const baseCenterX = COMPACT_LIST_INSET + COMPACT_DOT_SLOT_SIZE / 2; // 28
        const step = COMPACT_DOT_SLOT_SIZE / 2 + COMPACT_DOT_SLOT_GAP; // 20
        const railCenterX = baseCenterX + (depth - 1) * step;
        return {
            treeLeft: railCenterX - COMPACT_DOT_SLOT_SIZE / 2,
            treeSlotWidth: COMPACT_DOT_SLOT_SIZE,
            treeSlotGap: COMPACT_DOT_SLOT_GAP,
        };
    }

    // Compact mode under a project group: parent dot is at x=28 and parent title starts at x=48.
    // Depth-1 rail centers at x=48 (right beneath parent title start), stepping +20px per deeper level.
    const parentTitleX = COMPACT_LIST_INSET + COMPACT_DOT_SLOT_SIZE + COMPACT_DOT_SLOT_GAP; // 48
    const step = COMPACT_DOT_SLOT_SIZE / 2 + COMPACT_DOT_SLOT_GAP; // 20
    const railCenterX = parentTitleX + (depth - 1) * step;
    return {
        treeLeft: railCenterX - COMPACT_DOT_SLOT_SIZE / 2,
        treeSlotWidth: COMPACT_DOT_SLOT_SIZE,
        treeSlotGap: COMPACT_DOT_SLOT_GAP,
    };
}

export interface SubsessionTreeBranchProps {
    parentSession: Session;
    childrenByParentId?: ReadonlyMap<string, Session[]>;
    selectedSessionId?: string;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
    depth?: number;
    compact?: boolean;
    /** True when the compact parent row itself has no left tree rail (e.g. pinned group). */
    parentUnindented?: boolean;
    /** Continuing ancestor vertical guide rails passed from outer levels. */
    ancestorRails?: readonly AncestorTreeRail[];
}

/**
 * Renders a parent session's subsessions as an always-expanded compact tree directly beneath
 * the parent row, reusing the exact `CompactSessionRow` styling and tree-rail geometry.
 * - Depth 1 (direct subsessions): <= 5 shows all; > 5 (6+) shows top 4 + "More (N)" / "Show less".
 * - Depth >= 2 (grandchildren+): <= 2 shows all; > 2 (3+) shows top 1 + "More (N)" / "Show less".
 * Expanded/collapsed state is persisted locally per parent session id.
 */
export const SubsessionTreeBranch = React.memo(function SubsessionTreeBranch({
    parentSession,
    childrenByParentId,
    selectedSessionId,
    registerSessionRowRef,
    depth = 1,
    compact = false,
    parentUnindented = false,
    ancestorRails,
}: SubsessionTreeBranchProps) {
    const { theme } = useUnistyles();
    const machineNames = useMachineNameMap();
    const machineAvatars = useSetting('machineAvatars');
    const persistedExpanded = storage((state) => state.localSettings.expandedSubsessionBranches[parentSession.id]);
    const children = childrenByParentId?.get(parentSession.id);
    const { overflowThreshold, collapsedVisibleLimit } = getSubsessionSliceLimits(depth);
    const selectedInOverflow = React.useMemo(() => {
        if (!selectedSessionId || !children || children.length <= overflowThreshold) {
            return false;
        }
        return children
            .slice(collapsedVisibleLimit)
            .some((child) => subtreeContainsSession(child.id, selectedSessionId, childrenByParentId));
    }, [children, selectedSessionId, childrenByParentId, overflowThreshold, collapsedVisibleLimit]);
    const [autoExpandedForSelection, setAutoExpandedForSelection] = React.useState<string | null>(() =>
        persistedExpanded === undefined && selectedInOverflow ? (selectedSessionId ?? null) : null,
    );
    const prevSelectedSessionIdRef = React.useRef<string | undefined>(selectedSessionId);
    React.useEffect(() => {
        const selectionChanged = prevSelectedSessionIdRef.current !== selectedSessionId;
        prevSelectedSessionIdRef.current = selectedSessionId;

        if (!selectedSessionId || !selectedInOverflow) {
            if (autoExpandedForSelection !== null) {
                setAutoExpandedForSelection(null);
            }
            return;
        }
        if (persistedExpanded === true) {
            return;
        }
        if (persistedExpanded === false && !selectionChanged) {
            return;
        }
        if (autoExpandedForSelection !== selectedSessionId) {
            setAutoExpandedForSelection(selectedSessionId);
        }
    }, [selectedSessionId, selectedInOverflow, persistedExpanded, autoExpandedForSelection]);

    const expanded = persistedExpanded === true
        || (autoExpandedForSelection !== null && autoExpandedForSelection === selectedSessionId && selectedInOverflow);

    const handleToggleExpanded = React.useCallback(() => {
        const nextExpanded = !expanded;
        setAutoExpandedForSelection(null);
        const current = storage.getState().localSettings.expandedSubsessionBranches;
        const next = updateExpandedSubsessionBranches(
            current,
            parentSession.id,
            nextExpanded,
            selectedInOverflow,
        );
        storage.getState().applyLocalSettings({ expandedSubsessionBranches: next });
    }, [expanded, parentSession.id, selectedInOverflow]);

    if (!children || children.length === 0) {
        return null;
    }

    const { visible, hiddenCount, hasOverflow } = sliceVisibleSubsessions(children, expanded, depth);
    const collapsedIndicator: CollapsedSubsessionIndicator = !expanded && hasOverflow
        ? getCollapsedSubsessionsIndicator(
            children.slice(collapsedVisibleLimit),
            childrenByParentId,
            (id) => sessionLastViewedAt.get(id) ?? 0,
        )
        : null;
    const { treeLeft, treeSlotWidth, treeSlotGap } = resolveTreeSlotGeometry(depth, compact, parentUnindented);
    const morePaddingLeft = Math.max(COMPACT_LIST_INSET - COMPACT_ROW_INSET, treeLeft - COMPACT_ROW_INSET);

    return (
        <View style={depth === 1 ? (compact ? undefined : styles.containerNormalRoot) : undefined}>
            {visible.map((child, index) => {
                const isLastSibling = !hasOverflow && index === visible.length - 1;
                const childSessions = childrenByParentId?.get(child.id);
                const contextTag = getSubsessionContextTag(child, parentSession, machineNames, machineAvatars);
                const nextAncestorRails: AncestorTreeRail[] | undefined = isLastSibling
                    ? (ancestorRails ? [...ancestorRails] : undefined)
                    : [...(ancestorRails ?? []), { left: treeLeft, width: treeSlotWidth }];

                return (
                    <View key={child.id}>
                        <CompactSessionRow
                            session={child}
                            selected={selectedSessionId === child.id}
                            registerSessionRowRef={registerSessionRowRef}
                            isLastInProject={isLastSibling}
                            treeLeft={treeLeft}
                            treeSlotWidth={treeSlotWidth}
                            treeSlotGap={treeSlotGap}
                            ancestorRails={ancestorRails}
                            rightTag={contextTag}
                            rowHeight={SUBSESSION_ROW_HEIGHT}
                            rowGap={SUBSESSION_ROW_GAP}
                            titleFontSize={SUBSESSION_TITLE_FONT_SIZE}
                        />
                        {childSessions && childSessions.length > 0 ? (
                            <SubsessionTreeBranch
                                parentSession={child}
                                childrenByParentId={childrenByParentId}
                                selectedSessionId={selectedSessionId}
                                registerSessionRowRef={registerSessionRowRef}
                                depth={depth + 1}
                                compact={compact}
                                parentUnindented={parentUnindented}
                                ancestorRails={nextAncestorRails}
                            />
                        ) : null}
                    </View>
                );
            })}

            {hasOverflow ? (
                <View style={styles.rowOuter}>
                    {ancestorRails?.map((rail, index) => (
                        <View
                            key={`more-${rail.left}-${rail.width}-${index}`}
                            pointerEvents="none"
                            style={[
                                styles.treeRailColumn,
                                { left: rail.left, width: rail.width },
                            ]}
                        >
                            <View style={styles.treeRailFull} />
                        </View>
                    ))}
                    <View
                        pointerEvents="none"
                        style={[
                            styles.treeRailColumn,
                            { left: treeLeft, width: treeSlotWidth },
                        ]}
                    >
                        <View style={styles.moreRailTop} />
                    </View>
                    <View style={styles.moreRowFrame}>
                        <Pressable
                            onPress={handleToggleExpanded}
                            style={({ hovered }: any) => [
                                styles.moreRow,
                                { paddingLeft: morePaddingLeft },
                                Platform.OS === 'web' && hovered && styles.moreRowHovered,
                            ]}
                        >
                            <View
                                style={[
                                    styles.moreIconSlot,
                                    { width: treeSlotWidth, marginRight: treeSlotGap },
                                ]}
                            >
                                {!expanded && collapsedIndicator === 'permission_required' ? (
                                    <StatusDot color="#FF9500" isPulsing />
                                ) : !expanded && collapsedIndicator === 'working' ? (
                                    <StatusDot color="#007AFF" isPulsing />
                                ) : !expanded && collapsedIndicator === 'unread' ? (
                                    <View style={styles.unreadDot} />
                                ) : (
                                    <Ionicons
                                        name={expanded ? 'chevron-up' : 'chevron-down'}
                                        size={13}
                                        color={theme.colors.textSecondary}
                                    />
                                )}
                            </View>
                            <Text style={styles.moreText}>
                                {expanded
                                    ? t('subsession.collapse')
                                    : t('subsession.expandMore', { count: hiddenCount })}
                            </Text>
                        </Pressable>
                    </View>
                </View>
            ) : null}
            {depth === 1 && compact ? (
                <View style={styles.compactRootBottomSpacer} pointerEvents="none">
                    {ancestorRails?.map((rail, index) => (
                        <View
                            key={`spacer-${rail.left}-${rail.width}-${index}`}
                            style={[
                                styles.treeRailColumn,
                                { left: rail.left, width: rail.width },
                            ]}
                        >
                            <View style={styles.treeRailFull} />
                        </View>
                    ))}
                </View>
            ) : null}
        </View>
    );
});
