import * as React from 'react';
import { Platform, TextInput, View, useWindowDimensions } from 'react-native';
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
import { gitStatusSync } from '@/sync/gitStatusSync';
import { Typography } from '@/constants/Typography';
import {
    storage,
    useLocalSetting,
    useSession,
} from '@/sync/storage';
import { sessionLastViewedAt, sync } from '@/sync/sync';
import type { PendingMessage, Session } from '@/sync/storageTypes';
import { t } from '@/text';
import { agentDisplayName } from '@/utils/agentChoice';
import { getSessionCliUpgrade } from '@/utils/cliUpdate';
import { formatTokenCountCompact } from '@/utils/contextDiagnostics';
import { agentModelName, formatLastSeen, formatPathRelativeToHome, getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { getCustomProjectDisplayName } from '@/utils/projectDisplayName';
import { getMachineDisplayName } from './sessionListScope';
import type { ScrollTarget } from './sessionContextMenuScroll';
import { SessionContextMenuPortal } from './SessionContextMenuPortal';
import { sessionHoverCard, type HoverAnchorRect } from './sessionHoverCardController';
import { canLocateSessionProject, locateSessionProject } from './sessionProjectLocate';
import { canArchiveSession } from '@/utils/sessionLifecycle';
import { isMachineOnline } from '@/utils/machineUtils';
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
// Conservative upper bound for card height: rows above `height - EDGE - CARD_SAFE_HEIGHT_BOUND`
// cannot overflow the bottom edge, so we skip reading `offsetHeight` (avoiding forced layout).
const CARD_SAFE_HEIGHT_BOUND = 340;
const GAP = 8;
const BELOW_GAP = 4;
const EDGE = 8;
const HOVER_SCHEDULED_TASKS_DEBOUNCE_MS = 250;
const HOVER_SCHEDULED_TASKS_STALE_MS = 60_000;
const EMPTY_PENDING_MESSAGES: PendingMessage[] = [];

// Pure CSS hover & pulse rules on web: zero per-row/badge React state, Pressable overhead, or JS
// Animated.loop ticks while sliding the pointer across rows.
let hoverCardStylesInjected = false;
function ensureHoverCardStyles() {
    if (hoverCardStylesInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    hoverCardStylesInjected = true;
    const style = document.createElement('style');
    style.textContent = [
        '@keyframes happy-hc-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }',
        '[data-hc-pulse="true"] { animation: happy-hc-pulse 2s ease-in-out infinite; will-change: opacity; transform: translateZ(0); -webkit-transform: translateZ(0); backface-visibility: hidden; -webkit-backface-visibility: hidden; }',
        '[data-hc-row="true"] { cursor: pointer; }',
        '[data-hc-row="true"]:hover { background-color: var(--hc-hover-bg) !important; }',
        '[data-hc-row="true"]:hover [data-hc-row-text="true"], [data-hc-row="true"]:hover [data-hc-row-icon="true"] * { color: var(--hc-hover-text) !important; }',
        '[data-hc-badge="true"] { cursor: pointer; }',
        '[data-hc-badge="true"]:hover { opacity: 0.82; }',
        '[data-hc-action="true"] { cursor: pointer; }',
        '[data-hc-action="true"]:hover [data-hc-action-text="true"] { text-decoration: underline; }',
        '[data-hc-title="true"] { cursor: text; }',
        '[data-hc-title="true"]:hover { background-color: var(--hc-hover-bg) !important; }',
    ].join('\n');
    document.head.appendChild(style);
}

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
    const registeredElRef = React.useRef<ScrollTarget>(null);

    const buildHoveredRow = React.useCallback(() => ({
        owner,
        sessionId: sessionIdRef.current,
        getElement: () => anchorRef.current,
        archive: () => onArchiveRef.current(),
    }), [owner, anchorRef]);

    const setElement = React.useCallback((element: ScrollTarget) => {
        if (Platform.OS !== 'web') return;
        if (registeredElRef.current && registeredElRef.current !== element) {
            sessionHoverCard.registerRowElement(registeredElRef.current, null);
        }
        registeredElRef.current = element;
        if (element) {
            sessionHoverCard.registerRowElement(element, buildHoveredRow);
        }
    }, [buildHoveredRow]);

    React.useEffect(() => () => {
        if (registeredElRef.current) {
            sessionHoverCard.registerRowElement(registeredElRef.current, null);
            registeredElRef.current = null;
        }
        sessionHoverCard.rowLeave(owner);
        sessionHoverCard.dismiss(owner);
    }, [owner]);

    const rowProps = React.useMemo(() => Platform.OS === 'web' ? {
        onPointerEnter: (event: PointerLike) => {
            if (!isMouse(event)) return;
            sessionHoverCard.rowEnter(buildHoveredRow());
        },
        onPointerMove: (event: PointerLike) => {
            if (isMouse(event)) sessionHoverCard.rowMove(owner);
        },
        onPointerLeave: () => sessionHoverCard.rowLeave(owner),
    } : {}, [owner, buildHoveredRow]);

    const dismiss = React.useCallback(() => sessionHoverCard.dismiss(owner), [owner]);

    return { rowProps, dismiss, setElement };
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

const CardWatermark = React.memo(function CardWatermark({ provider, tintColor }: { provider: ProviderIcon; tintColor: string }) {
    const size = watermarkArtworkSize[provider];
    return (
        <View pointerEvents="none" style={styles.watermark}>
            <Image
                source={providerIcons[provider]}
                style={{ width: size, height: size }}
                contentFit="contain"
                tintColor={tintColor}
            />
        </View>
    );
});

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

/** Stable ref callback that keeps a web element's `title` tooltip synced without ref churn. */
function useTooltipRef(title: string | undefined) {
    const elRef = React.useRef<HTMLElement | null>(null);
    const titleRef = React.useRef(title);
    titleRef.current = title;

    const setRef = React.useCallback((node: unknown) => {
        const el = (node as HTMLElement | null) ?? null;
        elRef.current = el;
        if (Platform.OS === 'web' && el) {
            el.title = titleRef.current ?? '';
        }
    }, []);

    React.useEffect(() => {
        if (Platform.OS === 'web' && elRef.current) {
            elRef.current.title = title ?? '';
        }
    }, [title]);

    return setRef;
}

function makeWebClickProps(onPress: () => void, disabled?: boolean) {
    if (disabled) return null;
    return {
        onClick: () => onPress(),
        tabIndex: 0,
        onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault?.();
                onPress();
            }
        },
    } as any;
}

/**
 * The card's title, renamed in place: a click turns it into an input over the same box, so
 * nothing moves. Enter saves — only a changed title, and pins it so the AI stops retitling the
 * session; Escape or a click elsewhere drops the edit.
 */
function EditableTitle({
    session,
    textColor,
    onEditingChange,
}: {
    session: Session;
    textColor: string;
    onEditingChange: (editing: boolean) => void;
}) {
    const name = getSessionName(session);
    const editable = !session.accessLevel && !!session.metadata;
    const [draft, setDraft] = React.useState<{ sessionId: string; text: string } | null>(null);
    // The title just saved, shown until the session catches up with it.
    const [saved, setSaved] = React.useState<{ sessionId: string; text: string } | null>(null);
    const activeDraft = draft?.sessionId === session.id ? draft.text : null;
    const editing = activeDraft !== null;
    const shown = (saved?.sessionId === session.id ? saved.text : null) ?? name;

    React.useEffect(() => { setSaved(null); }, [session.id, name]);
    React.useEffect(() => { onEditingChange(editing); }, [editing, onEditingChange]);

    const submit = () => {
        const text = (activeDraft ?? '').replace(/\s+/g, ' ').trim();
        setDraft(null);
        if (!text || text === shown || !session.metadata) return;
        const targetSessionId = session.id;
        setSaved({ sessionId: targetSessionId, text });
        sessionUpdateSummary(targetSessionId, session.metadata, text, session.metadataVersion, true).catch((error) => {
            setSaved((current) => (current?.sessionId === targetSessionId ? null : current));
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
        <View
            {...(editable && !editing ? ({ dataSet: { hcTitle: 'true' }, ...makeWebClickProps(() => setDraft({ sessionId: session.id, text: shown })) } as any) : null)}
            style={[styles.titleBox, editing && styles.titleBoxEditing]}
        >
            <View>
                <Text
                    style={[styles.title, editing && styles.titleHidden]}
                    numberOfLines={2}
                >
                    {shown}
                </Text>
                {editing && (
                    <TextInput
                        autoFocus
                        multiline
                        selectTextOnFocus
                        value={activeDraft}
                        onChangeText={(text) => setDraft({ sessionId: session.id, text })}
                        onBlur={() => setDraft(null)}
                        onKeyPress={handleKeyPress}
                        style={[styles.title, styles.titleInput, { color: textColor }, webInputReset]}
                    />
                )}
            </View>
        </View>
    );
}

/** A link-styled action along the card's foot, underlined while hovered via CSS. */
function CardAction({ icon, label, onPress, destructive, emphasized, disabled, actionRef }: {
    icon: React.ReactElement;
    label: string;
    onPress: () => void;
    destructive?: boolean;
    emphasized?: boolean;
    disabled?: boolean;
    actionRef?: React.RefCallback<unknown>;
}) {
    return (
        <View
            ref={actionRef}
            {...(!disabled ? ({ dataSet: { hcAction: 'true' } } as any) : null)}
            {...makeWebClickProps(onPress, disabled)}
            accessibilityRole="button"
            style={[styles.action, disabled && styles.actionDisabled]}
        >
            <View style={styles.actionIcon}>{icon}</View>
            <Text
                {...({ dataSet: { hcActionText: 'true' } } as any)}
                style={[
                    styles.actionText,
                    destructive && styles.actionTextDestructive,
                    emphasized && styles.actionTextEmphasized,
                ]}
            >
                {label}
            </Text>
        </View>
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

function CardBadge({
    badge,
    dark,
    fallbackBg,
    fallbackFg,
}: {
    badge: CardBadgeSpec;
    dark: boolean;
    fallbackBg: string;
    fallbackFg: string;
}) {
    const palette = getBadgePalette(badge.tone, dark, fallbackBg, fallbackFg);
    const tooltipRef = useTooltipRef(badge.title);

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
            <View
                ref={tooltipRef}
                {...({ dataSet: { hcBadge: 'true' } } as any)}
                {...makeWebClickProps(badge.onPress)}
                accessibilityRole="button"
                style={[styles.badge, { backgroundColor: palette.bg }]}
            >
                {content}
            </View>
        );
    }

    return (
        <View ref={tooltipRef} style={[styles.badge, { backgroundColor: palette.bg }]}>
            {content}
        </View>
    );
}

function ClickableCardRow({
    icon,
    iconColor,
    text,
    children,
    title,
    onPress,
}: {
    icon: React.ComponentProps<typeof Ionicons>['name'];
    iconColor: string;
    text?: string;
    children?: React.ReactNode;
    title?: string;
    onPress?: () => void;
}) {
    const tooltipRef = useTooltipRef(title);
    const body = children ?? (
        <Text
            {...(onPress ? ({ dataSet: { hcRowText: 'true' } } as any) : null)}
            style={styles.rowText}
            numberOfLines={2}
        >
            {text}
        </Text>
    );

    if (!onPress) {
        return (
            <View ref={tooltipRef} style={styles.row}>
                <View style={styles.rowIcon}>
                    <Ionicons name={icon} size={14} color={iconColor} />
                </View>
                {body}
            </View>
        );
    }

    return (
        <View
            ref={tooltipRef}
            {...({ dataSet: { hcRow: 'true' } } as any)}
            {...makeWebClickProps(onPress)}
            accessibilityRole="button"
            style={[styles.row, styles.rowClickable]}
        >
            <View style={styles.rowIcon} {...({ dataSet: { hcRowIcon: 'true' } } as any)}>
                <Ionicons name={icon} size={14} color={iconColor} />
            </View>
            {body}
        </View>
    );
}

const webInputReset = Platform.OS === 'web'
    ? { outlineStyle: 'none', outline: 'none', outlineWidth: 0, resize: 'none' } as any
    : null;

/**
 * The card a session row shows while the pointer rests on it (web): where the session runs, what
 * runs it, and when — the basics, without opening it. Beside the row, on whichever side has room,
 * else under it. Measured synchronously in `useLayoutEffect` and moved via GPU `translate3d`, so
 * sliding across rows never triggers a second React render or main-thread `top/left` reflow.
 */
function SessionHoverCard({ session, anchor }: { session: Session; anchor: HoverAnchorRect }) {
    ensureHoverCardStyles();
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const [togglingMuteSessionId, setTogglingMuteSessionId] = React.useState<string | null>(null);
    const togglingMute = togglingMuteSessionId === session.id;
    const [confirmingArchiveSessionId, setConfirmingArchiveSessionId] = React.useState<string | null>(null);
    const confirmingArchive = confirmingArchiveSessionId === session.id;

    const frameElRef = React.useRef<HTMLElement | null>(null);
    const cardElRef = React.useRef<HTMLElement | null>(null);
    const archiveActionElRef = React.useRef<HTMLElement | null>(null);
    const hasPositionedRef = React.useRef(false);
    const transitionEnabledRef = React.useRef(false);
    const transitionRafRef = React.useRef<number | null>(null);
    const lastSideRef = React.useRef<'right' | 'left' | 'below' | null>(null);
    const lastTransformRef = React.useRef<string | null>(null);

    React.useEffect(() => () => {
        if (transitionRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(transitionRafRef.current);
            transitionRafRef.current = null;
        }
    }, []);

    const setFrameRef = React.useCallback((node: unknown) => {
        const el = (node as HTMLElement | null) ?? null;
        frameElRef.current = el;
        sessionHoverCard.setCardElement(el);
    }, []);
    const setCardRef = React.useCallback((node: unknown) => {
        cardElRef.current = (node as HTMLElement | null) ?? null;
    }, []);
    const setArchiveActionRef = React.useCallback((node: unknown) => {
        archiveActionElRef.current = (node as HTMLElement | null) ?? null;
    }, []);

    // Update CSS hover variables only on mount / theme toggle — never inside the positioning effect
    // right before reading layout metrics (which would force a full-subtree style recalc).
    React.useEffect(() => {
        if (!cardElRef.current) return;
        cardElRef.current.style.setProperty('--hc-hover-bg', theme.colors.surfacePressed);
        cardElRef.current.style.setProperty('--hc-hover-text', theme.colors.text);
    }, [theme.colors.surfacePressed, theme.colors.text]);

    const status = useSessionStatus(session);
    const machineId = session.metadata?.machineId;
    const storeData = storage(
        useShallow((state) => {
            const subsessionSummary = getHoverCardSubsessionSummary(
                session,
                state.sessions,
                (id) => sessionLastViewedAt.get(id) ?? 0,
                getSessionName,
            );
            const machine = machineId ? (state.machines[machineId] ?? null) : null;
            const customProjectName = getCustomProjectDisplayName(
                state.settings.projectSettings,
                machineId,
                session.metadata?.path,
                {
                    worktreeBasePath: session.metadata?.worktreeBasePath,
                    homeDir: session.metadata?.homeDir ?? machine?.metadata?.homeDir ?? null,
                },
            );
            return {
                hasDraft: Boolean(state.drafts[session.id]),
                nextScheduledAt: state.scheduledSessions[session.id] ?? null,
                pendingMessages: state.sessionPendingMessages[session.id] ?? EMPTY_PENDING_MESSAGES,
                gitStatus: state.getSessionProjectGitStatus(session.id) ?? state.sessionGitStatus[session.id] ?? null,
                allScheduledTasks: state.scheduledTasks,
                scheduledTasksLoaded: state.scheduledTasksLoaded,
                isPinned: state.sessionAppearance.sessions[session.id]?.pinnedAt !== undefined,
                machine,
                customProjectName,
                runningSubsessions: subsessionSummary.runningCount,
                unreadSubsessions: subsessionSummary.unreadCount,
                parentSessionId: subsessionSummary.parentSessionId,
                parentSessionName: subsessionSummary.parentName,
            };
        }),
    );

    const {
        hasDraft,
        nextScheduledAt,
        pendingMessages,
        gitStatus,
        allScheduledTasks,
        scheduledTasksLoaded,
        isPinned,
        machine,
        customProjectName,
        runningSubsessions,
        unreadSubsessions,
        parentSessionId,
        parentSessionName,
    } = storeData;

    const nameCache = useLocalSetting('machineNameCache');

    const isOwner = !session.accessLevel;
    const isAdmin = isOwner || session.accessLevel === 'admin';
    const canAccessViaDaemon = isOwner && Boolean(machine && isMachineOnline(machine));
    const canOpenRepository = isAdmin && Boolean(session.metadata?.path) && (status.isConnected || canAccessViaDaemon);
    const encodedSessionId = encodeURIComponent(session.id);

    // Silently refresh stale git status via daemon on hover (zero-wake for hibernated/offline/archived sessions).
    React.useEffect(() => {
        if (!session.metadata?.path) return;
        if (!canAccessViaDaemon && (!status.isConnected || session.hibernated)) return;
        gitStatusSync.invalidateIfStale(session.id, 15_000);
    }, [session.id, session.metadata?.path, canAccessViaDaemon, status.isConnected, session.hibernated]);

    const [sessionScheduledLoadedId, setSessionScheduledLoadedId] = React.useState<string | null>(null);
    const originScheduledTaskId = session.metadata?.scheduledTask?.taskId;
    React.useEffect(() => {
        if (!isOwner) return;
        if (sync.isScheduledTasksForSessionFresh(session.id, originScheduledTaskId, HOVER_SCHEDULED_TASKS_STALE_MS)) {
            setSessionScheduledLoadedId(session.id);
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            void sync.refreshScheduledTasksForSession(session.id, originScheduledTaskId, {
                staleMs: HOVER_SCHEDULED_TASKS_STALE_MS,
            })
                .catch(() => {})
                .finally(() => {
                    if (!cancelled) setSessionScheduledLoadedId(session.id);
                });
        }, HOVER_SCHEDULED_TASKS_DEBOUNCE_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [isOwner, session.id, originScheduledTaskId]);

    // Re-render every second while a countdown is shown; the card only lives while hovered.
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        if (nextScheduledAt === null) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [nextScheduledAt]);

    // A pinned session is out of the list below; this finds where it would sit there.
    const locatable = canLocateSessionProject(session.id);
    const archivable = canArchiveSession(session, status.isConnected);

    React.useEffect(() => {
        setConfirmingArchiveSessionId(null);
    }, [session.id, archivable]);

    React.useEffect(() => {
        if (Platform.OS !== 'web' || !confirmingArchive || typeof window === 'undefined') return;
        const handlePointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && archiveActionElRef.current?.contains(event.target)) return;
            setConfirmingArchiveSessionId(null);
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setConfirmingArchiveSessionId(null);
            }
        };
        window.addEventListener('pointerdown', handlePointerDown, true);
        window.addEventListener('keydown', handleKeyDown, true);
        return () => {
            window.removeEventListener('pointerdown', handlePointerDown, true);
            window.removeEventListener('keydown', handleKeyDown, true);
        };
    }, [confirmingArchive]);

    const handleArchivePress = React.useCallback(() => {
        if (!confirmingArchive) {
            setConfirmingArchiveSessionId(session.id);
            return;
        }
        setConfirmingArchiveSessionId(null);
        sessionHoverCard.archive();
    }, [confirmingArchive, session.id]);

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
        () => getHoverCardScheduledTasksSummary(
            session,
            allScheduledTasks,
            sessionScheduledLoadedId === session.id || scheduledTasksLoaded,
        ),
        [session, allScheduledTasks, sessionScheduledLoadedId, scheduledTasksLoaded],
    );
    const pendingQueueSummary = React.useMemo(
        () => getHoverCardPendingQueueSummary(pendingMessages),
        [pendingMessages],
    );
    const permissionRequestSummary = getHoverCardPermissionRequestSummary(session);
    const sharingBadge = getHoverCardSharingBadge(session);
    const externalLinkBadge = getHoverCardExternalLinkBadge(session);
    const cliUpgradeVersion = getSessionCliUpgrade(session, machine);
    const provider = resolveProviderIcon(metadata?.flavor);

    // Position via GPU `translate3d`, skipping DOM measurements whenever the card is guaranteed
    // to fit to the right and above the bottom edge (zero forced synchronous layout on normal rows).
    React.useLayoutEffect(() => {
        if (Platform.OS !== 'web') return;
        const frameEl = frameElRef.current;
        const cardEl = cardElRef.current;
        if (!frameEl || !cardEl) return;

        // Fast path: if even max width fits to the right, we never need `offsetWidth`.
        let side: 'right' | 'left' | 'below' = 'right';
        let measuredW = CARD_MAX_WIDTH;
        if (anchor.right + GAP + CARD_MAX_WIDTH > width - EDGE) {
            measuredW = cardEl.offsetWidth || CARD_MAX_WIDTH;
            if (anchor.right + GAP + measuredW > width - EDGE) side = 'left';
            if (side === 'left' && anchor.left - GAP - measuredW < EDGE) side = 'below';
        }

        // Only mutate bridge padding when the side actually changes so we never dirty layout.
        if (lastSideRef.current !== side) {
            lastSideRef.current = side;
            frameEl.style.paddingLeft = side === 'right' ? `${GAP + 1}px` : '0px';
            frameEl.style.paddingRight = side === 'left' ? `${GAP + 1}px` : '0px';
            frameEl.style.paddingTop = side === 'below' ? `${BELOW_GAP + 1}px` : '0px';
        }

        let left: number;
        let top = anchor.top;
        if (side === 'right') {
            left = anchor.right - 1;
        } else if (side === 'left') {
            left = anchor.left - GAP - measuredW;
        } else {
            left = Math.max(EDGE, Math.min(anchor.left + 16, width - measuredW - EDGE));
            top = anchor.bottom - 1;
        }

        // Only measure `offsetHeight` when the row is close enough to the bottom that clamping could occur.
        if (top + CARD_SAFE_HEIGHT_BOUND > height - EDGE) {
            const measuredH = cardEl.offsetHeight || 0;
            const frameHeight = side === 'below' ? measuredH + BELOW_GAP + 1 : measuredH;
            top = Math.max(EDGE, Math.min(top, height - frameHeight - EDGE));
        } else if (top < EDGE) {
            top = EDGE;
        }

        const transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
        if (!hasPositionedRef.current) {
            frameEl.style.transition = 'none';
            frameEl.style.transform = transform;
            frameEl.style.opacity = '1';
            hasPositionedRef.current = true;
            lastTransformRef.current = transform;
            // Enable GPU transform transition on the next frame (never cancelled by re-renders,
            // only on unmount) so the card snaps in place on first open and slides thereafter.
            transitionRafRef.current = requestAnimationFrame(() => {
                transitionRafRef.current = null;
                transitionEnabledRef.current = true;
                if (frameElRef.current) {
                    frameElRef.current.style.transition = 'transform 140ms ease-out';
                }
            });
            return;
        }

        if (lastTransformRef.current !== transform) {
            // If the pointer moved to another row before the first post-mount rAF fired, enable
            // the slide transition immediately so this move glides instead of snapping.
            if (!transitionEnabledRef.current) {
                if (transitionRafRef.current !== null) {
                    cancelAnimationFrame(transitionRafRef.current);
                    transitionRafRef.current = null;
                }
                transitionEnabledRef.current = true;
                frameEl.style.transition = 'transform 140ms ease-out';
            }
            lastTransformRef.current = transform;
            frameEl.style.transform = transform;
        }
    });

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
        : undefined;
    const contextRowRef = useTooltipRef(contextTooltip);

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
    if (runningSubsessions > 0) {
        badges.push({
            key: 'subsessions-running',
            text: t('sessionHoverCard.runningSubsessions', { count: runningSubsessions }),
            icon: 'git-network-outline',
            tone: 'blue',
            onPress: () => navigateAndClose(`/session/${encodedSessionId}/info?section=subsessions`),
        });
    } else if (unreadSubsessions > 0) {
        badges.push({
            key: 'subsessions-unread',
            text: t('sessionHoverCard.unreadSubsessions', { count: unreadSubsessions }),
            icon: 'git-network-outline',
            tone: 'blue',
            onPress: () => navigateAndClose(`/session/${encodedSessionId}/info?section=subsessions`),
        });
    }
    if (parentSessionId) {
        badges.push({
            key: 'subsession-parent',
            text: t('sessionHoverCard.subsession'),
            icon: 'return-up-back-outline',
            tone: 'muted',
            title: parentSessionName
                ? t('sessionHoverCard.subsessionOf', { parent: parentSessionName })
                : undefined,
            onPress: () => navigateAndClose(`/session/${encodeURIComponent(parentSessionId)}`),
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
    const secondaryIconColor = theme.colors.textSecondary;

    return (
        <View
            ref={setFrameRef}
            pointerEvents="auto"
            {...({ onPointerEnter: sessionHoverCard.cardEnter, onPointerLeave: sessionHoverCard.cardLeave } as any)}
            style={styles.frame}
        >
            <View ref={setCardRef} style={styles.card}>
                <CardWatermark provider={provider} tintColor={theme.colors.text} />
                <EditableTitle
                    session={session}
                    textColor={theme.colors.text}
                    onEditingChange={sessionHoverCard.setEditing}
                />
                <View style={styles.statusRow}>
                    <View
                        {...(status.isPulsing ? ({ dataSet: { hcPulse: 'true' } } as any) : null)}
                        style={[styles.statusDot, { backgroundColor: status.statusDotColor }]}
                    />
                    <Text style={[styles.statusText, { color: status.statusColor }]} numberOfLines={1}>
                        {statusLineText}
                    </Text>
                </View>
                <View style={styles.rows}>
                    {path && (
                        <ClickableCardRow
                            icon="folder-outline"
                            iconColor={secondaryIconColor}
                            text={path}
                            title={canOpenRepository ? t('sessionInfo.browseFiles') : undefined}
                            onPress={canOpenRepository ? () => navigateAndClose(`/session/${encodedSessionId}/browser`) : undefined}
                        />
                    )}
                    {gitSummary && (
                        <ClickableCardRow
                            icon="git-branch-outline"
                            iconColor={secondaryIconColor}
                            title={canOpenRepository ? t('sessionInfo.commitHistory') : undefined}
                            onPress={canOpenRepository ? () => navigateAndClose(`/session/${encodedSessionId}/commits`) : undefined}
                        >
                            <Text
                                {...(canOpenRepository && Platform.OS === 'web' ? ({ dataSet: { hcRowText: 'true' } } as any) : null)}
                                style={styles.rowText}
                                numberOfLines={2}
                            >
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
                        </ClickableCardRow>
                    )}
                    {machineName && (
                        <ClickableCardRow
                            icon="desktop-outline"
                            iconColor={secondaryIconColor}
                            text={machineName}
                            title={isOwner && machineId ? t('sessionInfo.viewMachine') : undefined}
                            onPress={isOwner && machineId ? () => navigateAndClose(`/machine/${encodeURIComponent(machineId)}`) : undefined}
                        />
                    )}
                    {scheduledTaskRowProps && (
                        <ClickableCardRow
                            icon="alarm-outline"
                            iconColor={secondaryIconColor}
                            text={scheduledTaskRowProps.text}
                            title={scheduledTaskRowProps.title}
                            onPress={scheduledTaskRowProps.onPress}
                        />
                    )}
                    <View style={styles.row} ref={contextRowRef}>
                        <View style={styles.rowIcon}>
                            <Ionicons name="sparkles-outline" size={14} color={secondaryIconColor} />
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
                            <Ionicons name="time-outline" size={14} color={secondaryIconColor} />
                        </View>
                        <Text style={styles.rowText} numberOfLines={2}>
                            {`${t('sessionHoverCard.created', { time: formatLastSeen(session.createdAt) })} · ${t('sessionHoverCard.updated', { time: formatLastSeen(sessionLastMessageAt(session)) })}`}
                        </Text>
                    </View>
                </View>
                {badges.length > 0 && (
                    <View style={styles.badges}>
                        {badges.map(badge => (
                            <CardBadge
                                key={badge.key}
                                badge={badge}
                                dark={theme.dark}
                                fallbackBg={theme.colors.surfaceHighest}
                                fallbackFg={theme.colors.textSecondary}
                            />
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
                            actionRef={setArchiveActionRef}
                            icon={<Ionicons name="archive-outline" size={14} color={theme.colors.textDestructive} />}
                            label={confirmingArchive ? t('sessionHoverCard.confirmArchive') : t('sessionHoverCard.archive')}
                            onPress={handleArchivePress}
                            destructive
                            emphasized={confirmingArchive}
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
        top: 0,
        left: 0,
        opacity: 0,
        ...(Platform.OS === 'web' ? { willChange: 'transform', contain: 'layout style' } as any : null),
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
    titleBox: {
        marginHorizontal: -6,
        marginVertical: -3,
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    titleBoxEditing: {
        borderColor: theme.colors.textLink,
        backgroundColor: theme.colors.input.background,
    },
    title: {
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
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
    statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        flexShrink: 0,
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
    actionTextEmphasized: {
        ...Typography.default('semiBold'),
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
