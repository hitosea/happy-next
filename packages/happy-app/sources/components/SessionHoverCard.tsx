import * as React from 'react';
import { Platform, Pressable, TextInput, View, type ViewStyle, useWindowDimensions } from 'react-native';
import { Ionicons, MaterialCommunityIcons, Octicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useShallow } from 'zustand/react/shallow';
import {
    FAST_MODE_ICON_COLOR,
    formatModelDisplay,
    isSessionNotificationsMuted,
    resolveLocalModelDisplay,
} from 'happy-wire';
import { Text } from '@/components/StyledText';
import { Modal } from '@/modal';
import { sessionSetNotificationsMuted, sessionUpdateSummary } from '@/sync/ops';
import { Typography } from '@/constants/Typography';
import {
    storage,
    useLocalSetting,
    useMachine,
    useScheduledTasks,
    useScheduledTasksLoaded,
    useSession,
    useSessionGitStatus,
    useSessionHasDraft,
    useSessionNextScheduledAt,
    useSessionPendingMessages,
    useSessionPinned,
} from '@/sync/storage';
import { sessionLastViewedAt, sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import { t } from '@/text';
import { agentDisplayName } from '@/utils/agentChoice';
import { getSessionCliUpgrade } from '@/utils/cliUpdate';
import { formatTokenCountCompact } from '@/utils/contextDiagnostics';
import { agentModelName, formatLastSeen, formatPathRelativeToHome, getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { useProjectCustomName } from '@/hooks/useProjectDisplayName';
import { StatusDot } from './StatusDot';
import { getMachineDisplayName } from './sessionListScope';
import type { ScrollTarget } from './sessionContextMenuScroll';
import { SessionContextMenuPortal } from './SessionContextMenuPortal';
import { sessionHoverCard, type HoverAnchorRect } from './sessionHoverCardController';
import { canLocateSessionProject, locateSessionProject } from './sessionProjectLocate';
import { canArchiveSession } from '@/utils/sessionLifecycle';
import { formatScheduleCountdown, getPendingScheduleInfo } from './pendingQueuePanelUtils';
import { sessionLastMessageAt } from '@/utils/sessionLastMessageAt';
import { formatNextRunFromIso, formatScheduleSummary } from './scheduledTasks/scheduleDisplay';
import { showToast } from './Toast';
import {
    getHoverCardContextUsage,
    getHoverCardExternalLinkBadge,
    getHoverCardGitSummary,
    getHoverCardPendingQueueSummary,
    getHoverCardPermissionRequestSummary,
    getHoverCardScheduledTasksSummary,
    getHoverCardSharingBadge,
    getHoverCardSubsessionSummary,
    getScheduledTaskDisplayTitle,
    isHoverCardFastMode,
    type HoverCardBadgeTone,
} from './sessionHoverCardData';

const CARD_MIN_WIDTH = 280;
const CARD_MAX_WIDTH = 344;
const GAP = 8;
const BELOW_GAP = 4;
const EDGE = 8;
// How fast the card follows the pointer from one row to the next.
const MOVE_TRANSITION = Platform.OS === 'web'
    ? { transitionProperty: 'top, left', transitionDuration: '140ms', transitionTimingFunction: 'ease-out' } as any
    : null;

type PointerLike = { nativeEvent?: { pointerType?: string } };
const isMouse = (event: PointerLike) => !event.nativeEvent?.pointerType || event.nativeEvent.pointerType === 'mouse';

/**
 * Hooks a session row up to the shared hover card (web, mouse only) — see `sessionHoverCard`.
 * `dismiss` is for the row's own menu, which takes the card's place.
 */
export function useSessionHoverCard(sessionId: string, anchorRef: React.RefObject<ScrollTarget>, onArchive: () => void) {
    const owner = React.useRef({}).current;
    const sessionIdRef = React.useRef(sessionId);
    sessionIdRef.current = sessionId;
    const onArchiveRef = React.useRef(onArchive);
    onArchiveRef.current = onArchive;

    React.useEffect(() => () => {
        sessionHoverCard.rowLeave(owner);
        sessionHoverCard.dismiss(owner);
    }, [owner]);

    const rowProps = React.useMemo(() => Platform.OS === 'web' ? {
        onPointerEnter: (event: PointerLike) => {
            if (!isMouse(event)) return;
            sessionHoverCard.rowEnter({
                owner,
                sessionId: sessionIdRef.current,
                getElement: () => anchorRef.current,
                archive: () => onArchiveRef.current(),
            });
        },
        onPointerMove: (event: PointerLike) => {
            if (isMouse(event)) sessionHoverCard.rowMove(owner);
        },
        onPointerLeave: () => sessionHoverCard.rowLeave(owner),
    } : {}, [owner, anchorRef]);

    const dismiss = React.useCallback(() => sessionHoverCard.dismiss(owner), [owner]);

    return { rowProps, dismiss };
}

/**
 * The one hover card, mounted once for the whole app. Moving between rows keeps this card and
 * only changes what it shows and where, so it never blinks out between rows or shows twice.
 */
export function SessionHoverCardHost() {
    const state = React.useSyncExternalStore(sessionHoverCard.subscribe, sessionHoverCard.getSnapshot, sessionHoverCard.getSnapshot);
    if (state === null) return null;
    return (
        <SessionContextMenuPortal>
            <HoverCardSession sessionId={state.sessionId} anchor={state.anchor} />
        </SessionContextMenuPortal>
    );
}

function HoverCardSession({ sessionId, anchor }: { sessionId: string; anchor: HoverAnchorRect }) {
    const session = useSession(sessionId);
    if (!session) return null;
    return <SessionHoverCard session={session} anchor={anchor} />;
}

const providerIcons = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
};
type ProviderIcon = keyof typeof providerIcons;

function resolveProviderIcon(flavor: string | null | undefined): ProviderIcon {
    if (flavor === 'codex' || flavor === 'gpt' || flavor === 'openai') return 'codex';
    if (flavor === 'gemini') return 'gemini';
    if (flavor === 'antigravity') return 'antigravity';
    if (flavor === 'deepseek') return 'deepseek';
    if (flavor === 'qoder') return 'qoder';
    return 'claude';
}

// A faint vendor mark stamped on the card's top-right corner. Codex, Antigravity, DeepSeek and Qoder fill their frames,
// while Claude's starburst and Gemini's spark carry padding of their own, so their artwork is drawn
// smaller to give every vendor the same ink.
const watermarkArtworkSize: Record<ProviderIcon, number> = {
    claude: 88,
    codex: 74,
    gemini: 88,
    qoder: 78,
    antigravity: 74,
    deepseek: 84,
};

function getBadgePalette(tone: HoverCardBadgeTone, dark: boolean, fallbackBg: string, fallbackFg: string): { bg: string; fg: string } {
    switch (tone) {
        case 'blue':
            return dark
                ? { bg: 'rgba(10, 132, 255, 0.16)', fg: '#5AC8FA' }
                : { bg: 'rgba(0, 122, 255, 0.11)', fg: '#0066D6' };
        case 'amber':
            return dark
                ? { bg: 'rgba(255, 159, 10, 0.16)', fg: '#FFB340' }
                : { bg: 'rgba(255, 149, 0, 0.13)', fg: '#C86D00' };
        case 'purple':
            return dark
                ? { bg: 'rgba(191, 90, 242, 0.16)', fg: '#DA8FFF' }
                : { bg: 'rgba(175, 82, 222, 0.12)', fg: '#8944AB' };
        case 'green':
            return dark
                ? { bg: 'rgba(50, 215, 75, 0.15)', fg: '#5DE272' }
                : { bg: 'rgba(52, 199, 89, 0.13)', fg: '#1F8A3D' };
        case 'muted':
            return dark
                ? { bg: 'rgba(142, 142, 147, 0.16)', fg: '#A1A1AA' }
                : { bg: 'rgba(142, 142, 147, 0.13)', fg: '#636366' };
        default:
            return { bg: fallbackBg, fg: fallbackFg };
    }
}

/**
 * The card's title, renamed in place: a click turns it into an input over the same box, so
 * nothing moves. Enter saves — only a changed title, and pins it so the AI stops retitling the
 * session; Escape or a click elsewhere drops the edit.
 */
function EditableTitle({ session, onEditingChange }: { session: Session; onEditingChange: (editing: boolean) => void }) {
    const { theme } = useUnistyles();
    const name = getSessionName(session);
    const editable = !session.accessLevel && !!session.metadata;
    const [draft, setDraft] = React.useState<string | null>(null);
    // The title just saved, shown until the session catches up with it.
    const [saved, setSaved] = React.useState<string | null>(null);
    const [hovered, setHovered] = React.useState(false);
    const editing = draft !== null;
    const shown = saved ?? name;

    React.useEffect(() => { setSaved(null); }, [name]);
    React.useEffect(() => { onEditingChange(editing); }, [editing, onEditingChange]);

    const submit = () => {
        const text = (draft ?? '').replace(/\s+/g, ' ').trim();
        setDraft(null);
        if (!text || text === shown || !session.metadata) return;
        setSaved(text);
        sessionUpdateSummary(session.id, session.metadata, text, session.metadataVersion, true).catch((error) => {
            setSaved(null);
            Modal.alert(
                t('common.error'),
                error instanceof Error ? error.message : t('sessionInfo.failedToRenameSession'),
            );
        });
    };

    const handleKeyPress = (event: { nativeEvent: unknown; preventDefault: () => void; stopPropagation?: () => void }) => {
        const key = event.nativeEvent as { key?: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number };
        if (key.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation?.();
            setDraft(null);
        } else if (key.key === 'Enter' && !key.isComposing && key.keyCode !== 229) {
            // A title is one line: Shift+Enter saves too rather than breaking it.
            event.preventDefault();
            event.stopPropagation?.();
            submit();
        }
    };

    return (
        <View {...(editable ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) } as any : null)}>
            {/* A background under the title while hovered, so it reads as clickable. */}
            {hovered && !editing && <View pointerEvents="none" style={styles.titleHover} />}
            {editing && <View pointerEvents="none" style={styles.titleField} />}
            <Text
                style={[styles.title, editable && styles.titleEditable, editing && styles.titleHidden]}
                numberOfLines={2}
                onPress={editable ? () => setDraft(shown) : undefined}
            >
                {shown}
            </Text>
            {editing && (
                <TextInput
                    autoFocus
                    multiline
                    selectTextOnFocus
                    value={draft}
                    onChangeText={setDraft}
                    onBlur={() => setDraft(null)}
                    onKeyPress={handleKeyPress}
                    style={[styles.title, styles.titleInput, { color: theme.colors.text }, webInputReset]}
                />
            )}
        </View>
    );
}

/** A link-styled action along the card's foot, underlined while hovered. */
function CardAction({ icon, label, onPress, destructive, disabled }: {
    icon: React.ReactElement;
    label: string;
    onPress: () => void;
    destructive?: boolean;
    disabled?: boolean;
}) {
    const [hovered, setHovered] = React.useState(false);
    return (
        <Pressable
            disabled={disabled}
            style={[styles.action, !disabled && styles.clickableCursor, disabled && styles.actionDisabled]}
            onPress={onPress}
            onHoverIn={() => setHovered(true)}
            onHoverOut={() => setHovered(false)}
            accessibilityRole="button"
        >
            <View style={styles.actionIcon}>{icon}</View>
            <Text style={[styles.actionText, destructive && styles.actionTextDestructive, hovered && !disabled && styles.actionTextHovered]}>{label}</Text>
        </Pressable>
    );
}

type CardBadgeSpec = {
    key: string;
    text: string;
    icon?: React.ComponentProps<typeof Ionicons>['name'];
    dot?: boolean;
    tone: HoverCardBadgeTone;
    title?: string;
    onPress?: () => void;
};

function CardBadge({ badge }: { badge: CardBadgeSpec }) {
    const { theme } = useUnistyles();
    const [hovered, setHovered] = React.useState(false);
    const palette = getBadgePalette(badge.tone, theme.dark, theme.colors.surfaceHighest, theme.colors.textSecondary);
    const setTooltip = React.useCallback((el: any) => {
        if (Platform.OS === 'web' && el) {
            el.title = badge.title ?? '';
        }
    }, [badge.title]);

    const content = (
        <>
            {badge.dot ? (
                <View style={[styles.badgeDot, { backgroundColor: palette.fg }]} />
            ) : badge.icon ? (
                <Ionicons name={badge.icon} size={11} color={palette.fg} style={styles.badgeIcon} />
            ) : null}
            <Text style={[styles.badgeText, { color: palette.fg }]} numberOfLines={1}>{badge.text}</Text>
        </>
    );

    if (badge.onPress) {
        return (
            <Pressable
                ref={setTooltip}
                onPress={badge.onPress}
                onHoverIn={() => setHovered(true)}
                onHoverOut={() => setHovered(false)}
                accessibilityRole="button"
                style={[styles.badge, styles.clickableCursor, { backgroundColor: palette.bg }, hovered && styles.badgeHovered]}
            >
                {content}
            </Pressable>
        );
    }

    return (
        <View ref={setTooltip} style={[styles.badge, { backgroundColor: palette.bg }]}>
            {content}
        </View>
    );
}

function ClickableCardRow({
    icon,
    text,
    renderBody,
    title,
    onPress,
}: {
    icon: React.ComponentProps<typeof Ionicons>['name'];
    text?: string;
    renderBody?: (hovered: boolean) => React.ReactNode;
    title?: string;
    onPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const [hovered, setHovered] = React.useState(false);
    const setTooltip = React.useCallback((el: any) => {
        if (Platform.OS === 'web' && el) {
            el.title = title ?? '';
        }
    }, [title]);

    const activeHover = Boolean(onPress) && hovered;
    const body = renderBody ? renderBody(activeHover) : (
        <Text style={[styles.rowText, activeHover && styles.rowTextHovered]} numberOfLines={2}>
            {text}
        </Text>
    );

    if (!onPress) {
        return (
            <View ref={setTooltip} style={styles.row}>
                <View style={styles.rowIcon}>
                    <Ionicons name={icon} size={14} color={theme.colors.textSecondary} />
                </View>
                {body}
            </View>
        );
    }

    return (
        <Pressable
            ref={setTooltip}
            onPress={onPress}
            onHoverIn={() => setHovered(true)}
            onHoverOut={() => setHovered(false)}
            accessibilityRole="button"
            style={[styles.row, styles.rowClickable, styles.clickableCursor, hovered && styles.rowClickableHovered]}
        >
            <View style={styles.rowIcon}>
                <Ionicons name={icon} size={14} color={hovered ? theme.colors.text : theme.colors.textSecondary} />
            </View>
            {body}
        </Pressable>
    );
}

const webInputReset = Platform.OS === 'web'
    ? { outlineStyle: 'none', outline: 'none', outlineWidth: 0, resize: 'none' } as any
    : null;

/**
 * The card a session row shows while the pointer rests on it (web): where the session runs, what
 * runs it, and when — the basics, without opening it. Beside the row, on whichever side has room,
 * else under it. Drawn invisible until measured, so it never shows clamped against a guessed height.
 */
function SessionHoverCard({ session, anchor }: { session: Session; anchor: HoverAnchorRect }) {
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const [cardSize, setCardSize] = React.useState<{ width: number; height: number } | null>(null);
    const [togglingMuteSessionId, setTogglingMuteSessionId] = React.useState<string | null>(null);
    const togglingMute = togglingMuteSessionId === session.id;
    // Slides only once it has been seen in place: the first placement just appears.
    const [settled, setSettled] = React.useState(false);
    React.useEffect(() => {
        if (cardSize === null || settled) return;
        const frame = requestAnimationFrame(() => setSettled(true));
        return () => cancelAnimationFrame(frame);
    }, [cardSize, settled]);
    const status = useSessionStatus(session);
    const hasDraft = useSessionHasDraft(session.id);
    const nextScheduledAt = useSessionNextScheduledAt(session.id);
    const pendingMessages = useSessionPendingMessages(session.id);
    const gitStatus = useSessionGitStatus(session.id);
    const allScheduledTasks = useScheduledTasks();
    const scheduledTasksLoaded = useScheduledTasksLoaded();
    const subsessionSummary = storage(
        useShallow((state) => getHoverCardSubsessionSummary(
            session,
            state.sessions,
            (id) => sessionLastViewedAt.get(id) ?? 0,
            getSessionName,
        )),
    );

    const isOwner = !session.accessLevel;
    const isAdmin = isOwner || session.accessLevel === 'admin';
    const canOpenRepository = isAdmin && Boolean(session.metadata?.path) && status.isConnected;
    const encodedSessionId = encodeURIComponent(session.id);
    React.useEffect(() => {
        if (!isOwner || scheduledTasksLoaded) return;
        void sync.refreshScheduledTasks().catch(() => {});
    }, [isOwner, scheduledTasksLoaded]);

    // Re-render every second while a countdown is shown; the card only lives while hovered.
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        if (nextScheduledAt === null) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [nextScheduledAt]);
    const machineId = session.metadata?.machineId;
    // A pinned session is out of the list below; this finds where it would sit there.
    const locatable = canLocateSessionProject(session.id);
    const isPinned = useSessionPinned(session.id);
    const archivable = canArchiveSession(session, status.isConnected);
    const machine = useMachine(machineId ?? '');
    const nameCache = useLocalSetting('machineNameCache');

    const metadata = session.metadata;
    const isMuted = isSessionNotificationsMuted(session);
    const canToggleMute = isOwner;

    const handleToggleMute = React.useCallback(async () => {
        if (!canToggleMute || togglingMute) return;
        const targetSessionId = session.id;
        const nextMuted = !isMuted;
        setTogglingMuteSessionId(targetSessionId);
        try {
            await sessionSetNotificationsMuted(targetSessionId, nextMuted);
            showToast(nextMuted ? t('sessionInfo.muteNotificationsEnabledToast') : t('sessionInfo.muteNotificationsDisabledToast'));
        } catch (error) {
            console.error('Failed to update session mute setting:', error);
            Modal.alert(t('common.error'), t('sessionInfo.muteNotificationsUpdateFailed'));
        } finally {
            setTogglingMuteSessionId((current) => (current === targetSessionId ? null : current));
        }
    }, [canToggleMute, isMuted, session.id, togglingMute]);

    const navigateAndClose = React.useCallback((href: string) => {
        sessionHoverCard.close();
        router.push(href as any);
    }, []);

    // The full path stays; a project the user renamed leads with its name, which the path no longer shows.
    const customProjectName = useProjectCustomName(machineId, metadata?.path, {
        worktreeBasePath: metadata?.worktreeBasePath,
        homeDir: metadata?.homeDir,
    });
    const fullPath = metadata?.path ? formatPathRelativeToHome(metadata.path, metadata.homeDir) : null;
    const path = fullPath && customProjectName ? `${customProjectName} · ${fullPath}` : fullPath;
    const machineName = machineId ? getMachineDisplayName(machine ?? undefined, machineId, nameCache) : null;
    const local = resolveLocalModelDisplay(session.modelMode);
    const model = formatModelDisplay(agentModelName(metadata, metadata?.model), metadata?.reasoningEffort)
        || formatModelDisplay(agentModelName(metadata, local.model), local.reasoningEffort);
    const agent = [agentDisplayName(metadata?.flavor, metadata?.qoderBuild), model].filter(Boolean).join(' · ');
    const isFast = isHoverCardFastMode(session, local.model);
    const contextUsage = getHoverCardContextUsage(session);
    const gitSummary = getHoverCardGitSummary(session, gitStatus);
    const scheduledTaskSummary = React.useMemo(
        () => getHoverCardScheduledTasksSummary(session, allScheduledTasks, scheduledTasksLoaded),
        [session, allScheduledTasks, scheduledTasksLoaded],
    );
    const pendingQueueSummary = React.useMemo(
        () => getHoverCardPendingQueueSummary(pendingMessages),
        [pendingMessages],
    );
    const permissionRequestSummary = getHoverCardPermissionRequestSummary(session);
    const sharingBadge = getHoverCardSharingBadge(session);
    const externalLinkBadge = getHoverCardExternalLinkBadge(session);
    const cliUpgradeVersion = session.active ? getSessionCliUpgrade(metadata?.version, machine) : null;
    const provider = resolveProviderIcon(metadata?.flavor);

    // The gap to the row is transparent padding on the card's own box, which starts a pixel inside
    // the row: the pointer never leaves both on its way across, so the card can hide the moment it
    // leaves either.
    const measuredWidth = cardSize?.width ?? CARD_MAX_WIDTH;
    let side: 'right' | 'left' | 'below' = 'right';
    if (anchor.right + GAP + measuredWidth > width - EDGE) side = 'left';
    if (side === 'left' && anchor.left - GAP - measuredWidth < EDGE) side = 'below';
    let left: number;
    let top = anchor.top;
    let bridge: ViewStyle;
    if (side === 'right') {
        left = anchor.right - 1;
        bridge = { paddingLeft: GAP + 1 };
    } else if (side === 'left') {
        left = anchor.left - GAP - measuredWidth;
        bridge = { paddingRight: GAP + 1 };
    } else {
        left = Math.max(EDGE, Math.min(anchor.left + 16, width - measuredWidth - EDGE));
        top = anchor.bottom - 1;
        bridge = { paddingTop: BELOW_GAP + 1 };
    }
    if (cardSize !== null) {
        const frameHeight = side === 'below' ? cardSize.height + BELOW_GAP + 1 : cardSize.height;
        top = Math.max(EDGE, Math.min(top, height - frameHeight - EDGE));
    }

    // Status line text (enriched with tool detail when awaiting permission)
    let statusLineText = session.hibernated && status.state === 'waiting'
        ? t('status.onlineHibernated')
        : status.statusText;
    if (status.state === 'permission_required' && permissionRequestSummary) {
        if (permissionRequestSummary.firstTool) {
            statusLineText = permissionRequestSummary.count > 1
                ? `${status.statusText} · ${t('sessionHoverCard.permissionMore', { tool: permissionRequestSummary.firstTool, count: permissionRequestSummary.count })}`
                : `${status.statusText} · ${permissionRequestSummary.firstTool}`;
        } else if (permissionRequestSummary.count > 1) {
            statusLineText = `${status.statusText} · ${t('sessionHoverCard.permissionCount', { count: permissionRequestSummary.count })}`;
        }
    }

    // Context usage tooltip
    const contextTooltip = contextUsage
        ? t('agentInput.context.details', {
            usedPercent: contextUsage.percent,
            remainingPercent: Math.max(0, 100 - contextUsage.percent),
            usedTokens: formatTokenCountCompact(contextUsage.usedTokens),
            totalTokens: formatTokenCountCompact(contextUsage.maxTokens),
        })
        : '';

    const contextColor = contextUsage?.severity === 'critical'
        ? (theme.dark ? '#FF6961' : '#D70015')
        : contextUsage?.severity === 'warning'
            ? (theme.dark ? '#FFB340' : '#C86D00')
            : theme.colors.textSecondary;

    // Scheduled task row text & tooltip
    let scheduledTaskRowProps: {
        text: string;
        title?: string;
        onPress?: () => void;
    } | null = null;
    if (scheduledTaskSummary) {
        if (scheduledTaskSummary.kind === 'single') {
            const taskTitle = scheduledTaskSummary.title || t('scheduledTasks.untitled');
            const scheduleLabel = formatScheduleSummary(scheduledTaskSummary.task.scheduleSpec);
            const detail = scheduledTaskSummary.enabled
                ? scheduleLabel
                : `${scheduleLabel} · ${t('scheduledTasks.paused')}`;
            scheduledTaskRowProps = {
                text: t('sessionHoverCard.scheduledTaskRow', { title: taskTitle, detail }),
                title: scheduledTaskSummary.enabled
                    ? t('sessionHoverCard.nextRun', { time: formatNextRunFromIso(scheduledTaskSummary.task.nextRunAt, true) })
                    : t('scheduledTasks.paused'),
                onPress: () => navigateAndClose(scheduledTaskSummary.targetHref),
            };
        } else if (scheduledTaskSummary.kind === 'multiple') {
            const baseText = scheduledTaskSummary.enabledCount > 0
                ? t('sessionHoverCard.scheduledTasksSummary', {
                    total: scheduledTaskSummary.totalCount,
                    enabled: scheduledTaskSummary.enabledCount,
                })
                : t('sessionHoverCard.scheduledTasksAllPaused', { total: scheduledTaskSummary.totalCount });
            const nextRunSuffix = scheduledTaskSummary.earliestNextRunAt
                ? ` · ${t('sessionHoverCard.nextRun', { time: formatNextRunFromIso(scheduledTaskSummary.earliestNextRunAt, true) })}`
                : '';
            const tooltipLines = scheduledTaskSummary.tasks.map((task) => {
                const name = getScheduledTaskDisplayTitle(task, metadata?.scheduledTask) || t('scheduledTasks.untitled');
                const schedule = formatScheduleSummary(task.scheduleSpec);
                return task.enabled ? `• ${name} (${schedule})` : `• ${name} (${t('scheduledTasks.paused')})`;
            });
            scheduledTaskRowProps = {
                text: `${baseText}${nextRunSuffix}`,
                title: tooltipLines.join('\n'),
                onPress: () => navigateAndClose(scheduledTaskSummary.targetHref),
            };
        } else {
            const taskTitle = scheduledTaskSummary.title || t('scheduledTasks.untitled');
            scheduledTaskRowProps = {
                text: scheduledTaskSummary.deleted
                    ? t('sessionHoverCard.scheduledTaskDeleted', { title: taskTitle })
                    : t('sessionHoverCard.scheduledTaskRow', { title: taskTitle, detail: t('scheduledTasks.title') }),
                onPress: scheduledTaskSummary.targetHref
                    ? () => navigateAndClose(scheduledTaskSummary.targetHref!)
                    : undefined,
            };
        }
    }

    // `title` is the web tooltip, for what a badge's short text leaves out.
    const badges: CardBadgeSpec[] = [];
    if (status.hasUnreadCompletion) {
        badges.push({
            key: 'unread',
            text: t('sessionHoverCard.unread'),
            dot: true,
            tone: 'blue',
        });
    }
    if (isMuted) {
        badges.push({
            key: 'muted',
            text: t('sessionHoverCard.muted'),
            icon: 'notifications-off-outline',
            tone: 'muted',
            title: canToggleMute ? t('sessionHoverCard.muteTooltip') : undefined,
            onPress: canToggleMute ? handleToggleMute : undefined,
        });
    }
    if (hasDraft) {
        badges.push({
            key: 'draft',
            text: t('sessionHoverCard.draft'),
            icon: 'create-outline',
            tone: 'neutral',
        });
    }
    if (nextScheduledAt !== null) {
        const countdown = formatScheduleCountdown(nextScheduledAt, now);
        badges.push({
            key: 'scheduled',
            text: countdown ? `${t('sessionHoverCard.scheduled')} ${countdown}` : t('sessionHoverCard.scheduled'),
            icon: 'time-outline',
            tone: 'blue',
            title: t('pendingQueue.scheduledAt', { time: getPendingScheduleInfo(nextScheduledAt, now)!.time }),
        });
    }
    if (pendingQueueSummary.unscheduledCount > 0) {
        badges.push({
            key: 'queued',
            text: pendingQueueSummary.allUnscheduledPaused
                ? `${t('sessionHoverCard.queuedMessages', { count: pendingQueueSummary.unscheduledCount })} · ${t('scheduledTasks.paused')}`
                : t('sessionHoverCard.queuedMessages', { count: pendingQueueSummary.unscheduledCount }),
            icon: pendingQueueSummary.allUnscheduledPaused ? 'pause-circle-outline' : 'list-outline',
            tone: pendingQueueSummary.allUnscheduledPaused ? 'amber' : 'neutral',
        });
    } else if (pendingQueueSummary.hasPausedOnly) {
        badges.push({
            key: 'queue-paused',
            text: t('sessionHoverCard.queuePaused'),
            icon: 'pause-circle-outline',
            tone: 'amber',
        });
    }
    if (sharingBadge) {
        const onPressSharing = isAdmin
            ? () => navigateAndClose(`/session/${encodedSessionId}/sharing`)
            : undefined;
        if (sharingBadge.kind === 'received') {
            const roleLabel = sharingBadge.accessLevel === 'admin'
                ? t('session.sharing.canManage')
                : sharingBadge.accessLevel === 'edit'
                    ? t('session.sharing.canEdit')
                    : t('session.sharing.viewOnly');
            badges.push({
                key: 'sharing',
                text: sharingBadge.ownerName
                    ? t('sessionHoverCard.sharedFrom', { owner: sharingBadge.ownerName, role: roleLabel })
                    : t('sessionHoverCard.sharedRoleOnly', { role: roleLabel }),
                icon: 'people-outline',
                tone: 'purple',
                onPress: onPressSharing,
            });
        } else {
            badges.push({
                key: 'sharing',
                text: t('sessionHoverCard.shared'),
                icon: 'share-social-outline',
                tone: 'purple',
                onPress: onPressSharing,
            });
        }
    }
    if (subsessionSummary.runningCount > 0) {
        badges.push({
            key: 'subsessions-running',
            text: t('sessionHoverCard.runningSubsessions', { count: subsessionSummary.runningCount }),
            icon: 'git-network-outline',
            tone: 'blue',
            onPress: () => navigateAndClose(`/session/${encodedSessionId}/info?section=subsessions`),
        });
    } else if (subsessionSummary.unreadCount > 0) {
        badges.push({
            key: 'subsessions-unread',
            text: t('sessionHoverCard.unreadSubsessions', { count: subsessionSummary.unreadCount }),
            icon: 'git-network-outline',
            tone: 'blue',
            onPress: () => navigateAndClose(`/session/${encodedSessionId}/info?section=subsessions`),
        });
    }
    if (subsessionSummary.parentSessionId) {
        badges.push({
            key: 'subsession-parent',
            text: t('sessionHoverCard.subsession'),
            icon: 'return-up-back-outline',
            tone: 'muted',
            title: subsessionSummary.parentName
                ? t('sessionHoverCard.subsessionOf', { parent: subsessionSummary.parentName })
                : undefined,
            onPress: () => navigateAndClose(`/session/${encodeURIComponent(subsessionSummary.parentSessionId!)}`),
        });
    }
    if (session.agentState?.controlledByUser === true && status.isConnected) {
        badges.push({
            key: 'controlled-by-user',
            text: t('sessionHoverCard.controlledByUser'),
            icon: 'terminal-outline',
            tone: 'amber',
        });
    }
    if (cliUpgradeVersion) {
        badges.push({
            key: 'cli-upgrade',
            text: t('sessionHoverCard.cliUpgradeAvailable'),
            icon: 'arrow-up-circle-outline',
            tone: 'green',
            title: `v${cliUpgradeVersion}`,
            onPress: () => navigateAndClose(`/session/${encodedSessionId}/info?section=cliUpgrade`),
        });
    }
    if (externalLinkBadge) {
        if (externalLinkBadge.kind === 'dootask') {
            badges.push({
                key: 'external-dootask',
                text: externalLinkBadge.label,
                icon: 'link-outline',
                tone: 'blue',
                onPress: () => navigateAndClose(externalLinkBadge.targetHref),
            });
        } else {
            badges.push({
                key: 'external-issue',
                text: `Issue #${externalLinkBadge.number}`,
                icon: 'logo-github',
                tone: 'neutral',
            });
        }
    }

    const gitAddColor = theme.dark ? '#32D74B' : '#1F8A3D';
    const gitDelColor = theme.dark ? '#FF6961' : '#D70015';
    const gitPrColor = theme.dark ? '#5DE272' : '#1F8A3D';

    return (
        <View
            ref={(node) => sessionHoverCard.setCardElement(node as unknown as HTMLElement | null)}
            pointerEvents="auto"
            {...({ onPointerEnter: sessionHoverCard.cardEnter, onPointerLeave: sessionHoverCard.cardLeave } as any)}
            style={[styles.frame, bridge, settled && MOVE_TRANSITION, { left, top, opacity: cardSize === null ? 0 : 1 }]}
        >
            <View
                style={styles.card}
                onLayout={(event) => {
                    const { width: w, height: h } = event.nativeEvent.layout;
                    setCardSize((prev) => (prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }));
                }}
            >
                <View pointerEvents="none" style={styles.watermark}>
                    <Image
                        source={providerIcons[provider]}
                        style={{ width: watermarkArtworkSize[provider], height: watermarkArtworkSize[provider] }}
                        contentFit="contain"
                        tintColor={theme.colors.text}
                    />
                </View>
                <EditableTitle key={session.id} session={session} onEditingChange={sessionHoverCard.setEditing} />
                <View style={styles.statusRow}>
                    <StatusDot color={status.statusDotColor} isPulsing={status.isPulsing} />
                    <Text style={[styles.statusText, { color: status.statusColor }]} numberOfLines={1}>
                        {statusLineText}
                    </Text>
                </View>
                <View style={styles.rows}>
                    {path && (
                        <ClickableCardRow
                            icon="folder-outline"
                            text={path}
                            title={canOpenRepository ? t('sessionInfo.browseFiles') : undefined}
                            onPress={canOpenRepository ? () => navigateAndClose(`/session/${encodedSessionId}/browser`) : undefined}
                        />
                    )}
                    {gitSummary && (
                        <ClickableCardRow
                            icon="git-branch-outline"
                            title={canOpenRepository ? t('sessionInfo.commitHistory') : undefined}
                            onPress={canOpenRepository ? () => navigateAndClose(`/session/${encodedSessionId}/commits`) : undefined}
                            renderBody={(rowHovered) => (
                                <Text style={[styles.rowText, rowHovered && styles.rowTextHovered]} numberOfLines={2}>
                                    {gitSummary.branch}
                                    {gitSummary.extraRepoCount > 0 ? ` (${t('sessionHoverCard.extraRepos', { count: gitSummary.extraRepoCount })})` : ''}
                                    {(gitSummary.linesAdded > 0 || gitSummary.linesRemoved > 0) ? (
                                        <>
                                            {' · '}
                                            {gitSummary.linesAdded > 0 && (
                                                <Text style={[styles.rowTextInline, { color: gitAddColor }]}>{`+${gitSummary.linesAdded}`}</Text>
                                            )}
                                            {gitSummary.linesAdded > 0 && gitSummary.linesRemoved > 0 ? ' ' : ''}
                                            {gitSummary.linesRemoved > 0 && (
                                                <Text style={[styles.rowTextInline, { color: gitDelColor }]}>{`-${gitSummary.linesRemoved}`}</Text>
                                            )}
                                        </>
                                    ) : gitSummary.dirtyFiles > 0 ? (
                                        ` · ${t('sessionHoverCard.changedFiles', { count: gitSummary.dirtyFiles })}`
                                    ) : null}
                                    {gitSummary.hasPr && (
                                        <>
                                            {' · '}
                                            <Text style={[styles.rowTextInline, styles.prText, { color: gitPrColor }]}>PR</Text>
                                        </>
                                    )}
                                </Text>
                            )}
                        />
                    )}
                    {machineName && (
                        <ClickableCardRow
                            icon="desktop-outline"
                            text={machineName}
                            title={isOwner && machineId ? t('sessionInfo.viewMachine') : undefined}
                            onPress={isOwner && machineId ? () => navigateAndClose(`/machine/${encodeURIComponent(machineId)}`) : undefined}
                        />
                    )}
                    {scheduledTaskRowProps && (
                        <ClickableCardRow
                            icon="alarm-outline"
                            text={scheduledTaskRowProps.text}
                            title={scheduledTaskRowProps.title}
                            onPress={scheduledTaskRowProps.onPress}
                        />
                    )}
                    <View
                        style={styles.row}
                        ref={(el: any) => {
                            if (Platform.OS === 'web' && el) {
                                el.title = contextTooltip;
                            }
                        }}
                    >
                        <View style={styles.rowIcon}>
                            <Ionicons name="sparkles-outline" size={14} color={theme.colors.textSecondary} />
                        </View>
                        <Text style={styles.rowText} numberOfLines={2}>
                            {agent}
                            {isFast && (
                                <>
                                    {' '}
                                    <MaterialCommunityIcons name="lightning-bolt" size={12} color={FAST_MODE_ICON_COLOR} />
                                </>
                            )}
                            {contextUsage && (
                                <>
                                    {' · '}
                                    <Text
                                        style={[
                                            styles.rowTextInline,
                                            { color: contextColor },
                                            contextUsage.severity !== 'normal' && styles.contextHighlight,
                                        ]}
                                    >
                                        {`${contextUsage.percent}%`}
                                    </Text>
                                </>
                            )}
                        </Text>
                    </View>
                    <View style={styles.row}>
                        <View style={styles.rowIcon}>
                            <Ionicons name="time-outline" size={14} color={theme.colors.textSecondary} />
                        </View>
                        <Text style={styles.rowText} numberOfLines={2}>
                            {`${t('sessionHoverCard.created', { time: formatLastSeen(session.createdAt) })} · ${t('sessionHoverCard.updated', { time: formatLastSeen(sessionLastMessageAt(session)) })}`}
                        </Text>
                    </View>
                </View>
                {badges.length > 0 && (
                    <View style={styles.badges}>
                        {badges.map(badge => (
                            <CardBadge key={badge.key} badge={badge} />
                        ))}
                    </View>
                )}
                <View style={styles.actions}>
                    <CardAction
                        icon={<Ionicons name="information-circle-outline" size={14} color={theme.colors.textLink} />}
                        label={t('common.details')}
                        onPress={() => navigateAndClose(`/session/${encodedSessionId}/info`)}
                    />
                    {locatable && (
                        <CardAction
                            icon={<Ionicons name="locate-outline" size={14} color={theme.colors.textLink} />}
                            label={t('sessionHoverCard.locate')}
                            onPress={() => locateSessionProject(session.id)}
                        />
                    )}
                    <CardAction
                        icon={<Octicons name={isPinned ? 'pin-slash' : 'pin'} size={13} color={theme.colors.textLink} />}
                        label={isPinned ? t('sessionInfo.unpinSession') : t('sessionInfo.pinSession')}
                        onPress={() => sync.queueSessionPinUpdate(session.id, !isPinned)}
                    />
                    {canToggleMute && (
                        <CardAction
                            icon={<Ionicons name={isMuted ? 'notifications-outline' : 'notifications-off-outline'} size={14} color={theme.colors.textLink} />}
                            label={isMuted ? t('sessionInfo.unmuteNotifications') : t('sessionInfo.muteNotifications')}
                            onPress={handleToggleMute}
                            disabled={togglingMute}
                        />
                    )}
                    {archivable && (
                        <CardAction
                            icon={<Ionicons name="archive-outline" size={14} color={theme.colors.textDestructive} />}
                            label={t('sessionHoverCard.archive')}
                            onPress={sessionHoverCard.archive}
                            destructive
                        />
                    )}
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    frame: {
        position: 'absolute',
    },
    card: {
        minWidth: CARD_MIN_WIDTH,
        maxWidth: CARD_MAX_WIDTH,
        paddingHorizontal: 14,
        paddingVertical: 12,
        borderRadius: 12,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.16,
        shadowRadius: 16,
        overflow: 'hidden',
    },
    // The vendor mark sits behind the card's content and is cropped by its rounded corner.
    watermark: {
        position: 'absolute',
        top: -20,
        right: -16,
        opacity: 0.07,
    },
    title: {
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    titleEditable: {
        cursor: 'text',
    } as any,
    // Drawn around the title rather than padding it, so the edit box takes no room of its own.
    titleField: {
        position: 'absolute',
        top: -4,
        left: -6,
        right: -6,
        bottom: -4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.textLink,
        backgroundColor: theme.colors.input.background,
    },
    titleHover: {
        position: 'absolute',
        top: -4,
        left: -6,
        right: -6,
        bottom: -4,
        borderRadius: 6,
        backgroundColor: theme.colors.surfacePressed,
    },
    titleHidden: {
        opacity: 0,
    },
    titleInput: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        // A textarea keeps its own intrinsic size under top/bottom alone.
        width: '100%',
        height: '100%',
        margin: 0,
        padding: 0,
        paddingTop: 0,
        borderWidth: 0,
        backgroundColor: 'transparent',
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginTop: 4,
    },
    statusText: {
        flexShrink: 1,
        minWidth: 0,
        fontSize: 12,
        ...Typography.default(),
    },
    rows: {
        marginTop: 10,
        gap: 6,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
    },
    rowClickable: {
        marginHorizontal: -6,
        marginVertical: -3,
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 6,
    },
    rowClickableHovered: {
        backgroundColor: theme.colors.surfacePressed,
    },
    rowIcon: {
        width: 14,
        flexShrink: 0,
        marginTop: 1,
    },
    rowText: {
        flexShrink: 1,
        minWidth: 0,
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    rowTextInline: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    rowTextHovered: {
        color: theme.colors.text,
    },
    clickableCursor: Platform.OS === 'web' ? { cursor: 'pointer' } as any : {},
    contextHighlight: {
        ...Typography.default('semiBold'),
    },
    prText: {
        ...Typography.default('medium'),
    },
    actions: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        columnGap: 12,
        rowGap: 6,
        marginTop: 10,
    },
    action: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
    },
    actionIcon: {
        width: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    actionDisabled: {
        opacity: 0.5,
    },
    actionText: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
    actionTextDestructive: {
        color: theme.colors.textDestructive,
    },
    actionTextHovered: {
        textDecorationLine: 'underline',
    },
    badges: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 5,
        marginTop: 10,
    },
    badge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 7,
        paddingVertical: 2.5,
        borderRadius: 5,
        maxWidth: '100%',
    },
    badgeHovered: {
        opacity: 0.85,
    },
    badgeIcon: {
        flexShrink: 0,
    },
    badgeDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        flexShrink: 0,
    },
    badgeText: {
        fontSize: 11,
        lineHeight: 15,
        flexShrink: 1,
        ...Typography.default('medium'),
    },
}));
