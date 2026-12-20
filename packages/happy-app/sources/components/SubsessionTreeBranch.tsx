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
const COMPACT_SUBSESSION_ROW_HEIGHT = 33;
const COMPACT_NESTED_SUBSESSION_ROW_HEIGHT = 31;
const SUBSESSION_ROW_GAP = 0;
const SUBSESSION_TITLE_FONT_SIZE = 15;
const COMPACT_SUBSESSION_TITLE_FONT_SIZE = 14.5;
const COMPACT_NESTED_SUBSESSION_TITLE_FONT_SIZE = 13.5;
const COMPACT_ROOT_EXTRA_BOTTOM_GAP = 4;
const MORE_ROW_HEIGHT = 31;
const COMPACT_NESTED_MORE_ROW_HEIGHT = 29;
const RAIL_ELBOW_HEIGHT = 16;

const styles = StyleSheet.create((theme) => ({
    containerNormalRoot: {
        marginTop: -2,
        marginBottom: 4,
    },
    containerCompactBranch: {
        position: 'relative',
    },
    containerCompactRoot: {
        position: 'relative',
        marginBottom: COMPACT_ROOT_EXTRA_BOTTOM_GAP,
    },
    threadBar: {
        position: 'absolute',
        top: 0,
        bottom: 4,
        width: COMPACT_TREE_RAIL_WIDTH,
        borderRadius: 1,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    threadBarContinueRoot: {
        bottom: -COMPACT_ROOT_EXTRA_BOTTOM_GAP,
    },
    threadBarNested: {
        top: 4,
        bottom: 4,
        opacity: 0.85,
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
    railElbow: {
        position: 'absolute',
        top: 0,
        height: RAIL_ELBOW_HEIGHT,
        borderLeftWidth: COMPACT_TREE_RAIL_WIDTH,
        borderBottomWidth: COMPACT_TREE_RAIL_WIDTH,
        borderBottomLeftRadius: 7,
        borderColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    moreRowFrame: {
        marginHorizontal: COMPACT_ROW_INSET,
        marginBottom: SUBSESSION_ROW_GAP,
    },
    moreRow: {
        height: MORE_ROW_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        paddingRight: COMPACT_LIST_INSET - COMPACT_ROW_INSET,
    },
    moreRowCompactNested: {
        height: COMPACT_NESTED_MORE_ROW_HEIGHT,
    },
    foldPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        height: 23,
        paddingLeft: 8,
        paddingRight: 9,
        borderRadius: 999,
        borderWidth: 1,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(15, 23, 42, 0.055)',
        borderColor: theme.dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.08)',
    },
    foldPillHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.095)',
    },
    foldPillPressed: {
        opacity: 0.78,
    },
    foldPillBlue: {
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.16)' : 'rgba(0, 122, 255, 0.11)',
        borderColor: theme.dark ? 'rgba(10, 132, 255, 0.30)' : 'rgba(0, 122, 255, 0.22)',
    },
    foldPillBlueHovered: {
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.24)' : 'rgba(0, 122, 255, 0.16)',
    },
    foldPillAmber: {
        backgroundColor: theme.dark ? 'rgba(255, 159, 10, 0.17)' : 'rgba(255, 149, 0, 0.13)',
        borderColor: theme.dark ? 'rgba(255, 159, 10, 0.34)' : 'rgba(255, 149, 0, 0.28)',
    },
    foldPillAmberHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 159, 10, 0.25)' : 'rgba(255, 149, 0, 0.19)',
    },
    pillUnreadDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.dark ? '#0A84FF' : '#007AFF',
    },
    foldPillText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    foldPillTextBlue: {
        color: theme.dark ? '#0A84FF' : '#007AFF',
    },
    foldPillTextAmber: {
        color: theme.dark ? '#FF9F0A' : '#FF9500',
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
    /** Screen x of this level's vertical guide line (rail center in normal mode, thread bar in compact mode). */
    guideX: number;
    /** Screen x where the fold pill's left edge sits. */
    pillLeft: number;
    /** Width of the rounded L-elbow in normal mode (0 in compact mode where thread bars are used). */
    elbowWidth: number;
}

function resolveTreeSlotGeometry(
    depth: number,
    compact: boolean,
    parentUnindented: boolean,
): TreeSlotGeometry {
    if (!compact) {
        const depth1TitleX = COMPACT_LIST_INSET + NORMAL_AVATAR_SIZE + NORMAL_AVATAR_GAP;
        if (depth === 1) {
            // Normal mode depth-1: vertical rail and status dot sit centered directly beneath the
            // parent session's avatar, so child titles align strictly with the parent's title.
            const guideX = COMPACT_LIST_INSET + NORMAL_AVATAR_SIZE / 2;
            return {
                treeLeft: COMPACT_LIST_INSET,
                treeSlotWidth: NORMAL_AVATAR_SIZE,
                treeSlotGap: NORMAL_AVATAR_GAP,
                guideX,
                pillLeft: depth1TitleX,
                elbowWidth: Math.max(12, depth1TitleX - guideX - 3),
            };
        }
        const step = COMPACT_DOT_SLOT_SIZE / 2 + COMPACT_DOT_SLOT_GAP; // 20px per deeper level
        const guideX = depth1TitleX + (depth - 2) * step;
        return {
            treeLeft: guideX - COMPACT_DOT_SLOT_SIZE / 2,
            treeSlotWidth: COMPACT_DOT_SLOT_SIZE,
            treeSlotGap: COMPACT_DOT_SLOT_GAP,
            guideX,
            pillLeft: guideX + 14,
            elbowWidth: 12,
        };
    }

    // Compact mode (1C · 1px thread bar):
    // Depth 1 bar sits right under parent's status dot (x=28) or pinned title left edge (x=18),
    // and each deeper level steps cleanly to sit right under the previous level's status dot.
    if (parentUnindented) {
        if (depth === 1) {
            return {
                treeLeft: 26,
                treeSlotWidth: 16,
                treeSlotGap: 7,
                guideX: 18,
                pillLeft: 28,
                elbowWidth: 0,
            };
        }
        const offset = (depth - 2) * 16;
        return {
            treeLeft: 43 + offset,
            treeSlotWidth: 14,
            treeSlotGap: 6,
            guideX: 34 + offset,
            pillLeft: 45 + offset,
            elbowWidth: 0,
        };
    }

    if (depth === 1) {
        // Parent dot center is x=28 (COMPACT_LIST_INSET 16 + COMPACT_DOT_SLOT_SIZE/2 12).
        return {
            treeLeft: 38,
            treeSlotWidth: 16,
            treeSlotGap: 7,
            guideX: COMPACT_LIST_INSET + COMPACT_DOT_SLOT_SIZE / 2, // 28
            pillLeft: 40,
            elbowWidth: 0,
        };
    }

    // Depth-1 dot center is 38 + 16/2 = 46 (18px right of depth-1 bar at x=28).
    const offset = (depth - 2) * 16;
    return {
        treeLeft: 55 + offset,
        treeSlotWidth: 14,
        treeSlotGap: 6,
        guideX: 46 + offset,
        pillLeft: 57 + offset,
        elbowWidth: 0,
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
    const {
        treeLeft,
        treeSlotWidth,
        treeSlotGap,
        guideX,
        pillLeft,
        elbowWidth,
    } = resolveTreeSlotGeometry(depth, compact, parentUnindented);
    const pillPaddingLeft = Math.max(COMPACT_LIST_INSET - COMPACT_ROW_INSET, pillLeft - COMPACT_ROW_INSET);
    const rowHeight = compact
        ? (depth >= 2 ? COMPACT_NESTED_SUBSESSION_ROW_HEIGHT : COMPACT_SUBSESSION_ROW_HEIGHT)
        : SUBSESSION_ROW_HEIGHT;
    const titleFontSize = compact
        ? (depth >= 2 ? COMPACT_NESTED_SUBSESSION_TITLE_FONT_SIZE : COMPACT_SUBSESSION_TITLE_FONT_SIZE)
        : SUBSESSION_TITLE_FONT_SIZE;

    const activeIndicator = !expanded ? collapsedIndicator : null;
    const isBluePill = activeIndicator === 'working' || activeIndicator === 'unread';
    const isAmberPill = activeIndicator === 'permission_required';
    const pillIconColor = isAmberPill
        ? (theme.dark ? '#FF9F0A' : '#FF9500')
        : isBluePill
            ? (theme.dark ? '#0A84FF' : '#007AFF')
            : theme.colors.textSecondary;

    const containerStyle = compact
        ? (depth === 1 ? styles.containerCompactRoot : styles.containerCompactBranch)
        : (depth === 1 ? styles.containerNormalRoot : undefined);
    const hasContinuingProjectRail = Boolean(compact && depth === 1 && ancestorRails && ancestorRails.length > 0);

    return (
        <View style={containerStyle}>
            {visible.map((child, index) => {
                const isLastSibling = !hasOverflow && index === visible.length - 1;
                const childSessions = childrenByParentId?.get(child.id);
                const contextTag = getSubsessionContextTag(child, parentSession, machineNames, machineAvatars);
                const nextAncestorRails: AncestorTreeRail[] | undefined = compact
                    ? undefined
                    : isLastSibling
                        ? (ancestorRails ? [...ancestorRails] : undefined)
                        : [...(ancestorRails ?? []), { left: treeLeft, width: treeSlotWidth }];

                return (
                    <View key={child.id}>
                        <CompactSessionRow
                            session={child}
                            selected={selectedSessionId === child.id}
                            registerSessionRowRef={registerSessionRowRef}
                            hideOwnTreeRail={compact}
                            isLastInProject={isLastSibling}
                            treeLeft={treeLeft}
                            treeSlotWidth={treeSlotWidth}
                            treeSlotGap={treeSlotGap}
                            ancestorRails={compact ? undefined : ancestorRails}
                            rightTag={contextTag}
                            rowHeight={rowHeight}
                            rowGap={SUBSESSION_ROW_GAP}
                            titleFontSize={titleFontSize}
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
                    {!compact && ancestorRails?.map((rail, index) => (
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
                    {!compact && elbowWidth > 0 ? (
                        <View
                            pointerEvents="none"
                            style={[
                                styles.railElbow,
                                { left: guideX - COMPACT_TREE_RAIL_WIDTH / 2, width: elbowWidth },
                            ]}
                        />
                    ) : null}
                    <View style={styles.moreRowFrame}>
                        <View
                            style={[
                                styles.moreRow,
                                compact && depth >= 2 && styles.moreRowCompactNested,
                                { paddingLeft: pillPaddingLeft },
                            ]}
                        >
                            <Pressable
                                onPress={handleToggleExpanded}
                                hitSlop={{ top: 4, bottom: 4, left: 6, right: 8 }}
                                style={({ hovered, pressed }: any) => [
                                    styles.foldPill,
                                    isBluePill && styles.foldPillBlue,
                                    isAmberPill && styles.foldPillAmber,
                                    Platform.OS === 'web' && hovered && (
                                        isAmberPill
                                            ? styles.foldPillAmberHovered
                                            : isBluePill
                                                ? styles.foldPillBlueHovered
                                                : styles.foldPillHovered
                                    ),
                                    pressed && styles.foldPillPressed,
                                ]}
                            >
                                {activeIndicator === 'permission_required' ? (
                                    <StatusDot color="#FF9500" isPulsing size={6} />
                                ) : activeIndicator === 'working' ? (
                                    <StatusDot color="#007AFF" isPulsing size={6} />
                                ) : activeIndicator === 'unread' ? (
                                    <View style={styles.pillUnreadDot} />
                                ) : null}
                                <Text
                                    style={[
                                        styles.foldPillText,
                                        isBluePill && styles.foldPillTextBlue,
                                        isAmberPill && styles.foldPillTextAmber,
                                    ]}
                                >
                                    {expanded
                                        ? t('subsession.collapse')
                                        : t('subsession.expandMore', { count: hiddenCount })}
                                </Text>
                                <Ionicons
                                    name={expanded ? 'chevron-up' : 'chevron-down'}
                                    size={11}
                                    color={pillIconColor}
                                />
                            </Pressable>
                        </View>
                    </View>
                </View>
            ) : null}

            {compact ? (
                <View
                    pointerEvents="none"
                    style={[
                        styles.threadBar,
                        hasContinuingProjectRail && styles.threadBarContinueRoot,
                        depth >= 2 && styles.threadBarNested,
                        { left: guideX - COMPACT_TREE_RAIL_WIDTH / 2 },
                    ]}
                />
            ) : null}
        </View>
    );
});
