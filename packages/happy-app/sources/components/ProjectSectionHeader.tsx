import React from 'react';
import { Animated, Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import type { SessionProjectGroup } from '@/hooks/useSessionProjectGroups';
import { SessionRowFlash } from './SessionRowFlash';
import { getProjectHeaderFlashId, registerProjectHeader } from './sessionProjectLocate';
import { ProjectLabelText } from './ProjectLabelText';
import { ActionMenuModal } from './ActionMenuModal';
import type { ActionMenuItem } from './ActionMenu';
import { hapticsLight } from './haptics';
import { SessionScopeDot } from './SessionScopeDot';
import type { SessionScopeDot as SessionScopeDotKind } from './sessionListScope';

const HEADER_INSET = 16;

// Pure CSS hover & collapse transitions on web: zero React state/re-renders, zero Pressable
// useHover overhead, zero JS Animated loops, and zero width/margin reflows (compositor-only
// transform + opacity).
let projectHeaderStylesInjected = false;
function ensureProjectHeaderStyles() {
    if (projectHeaderStylesInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    projectHeaderStylesInjected = true;
    const style = document.createElement('style');
    style.textContent = [
        '[data-ph="true"], [data-ph="true"] div { z-index: auto !important; }',
        '[data-ph="true"] { position: static !important; }',
        '[data-ph="true"]:has([data-sr-flash="true"]) { position: relative !important; }',
        '[data-ph-hit="true"] { position: static !important; cursor: pointer; user-select: none; -webkit-user-select: none; }',
        // Keep the chevron fixed at 24px (margin-right: -4px => 20px net) and shift the action slot
        // 20px to the right when unrevealed so git status sits flush on the right edge without any
        // width animation or layout reflow on hover. Use 2D translateX (not translate3d) so Safari
        // does not promote every idle project header into a permanent GPU compositing layer.
        '[data-ph-slot="true"] { transform: translateX(20px); transition: transform 150ms cubic-bezier(0.2, 0, 0, 1); }',
        '[data-ph="true"][data-ph-collapsed="true"] [data-ph-slot="true"], [data-ph="true"]:hover [data-ph-slot="true"] { transform: translateX(0); }',
        '[data-ph-content="true"] { opacity: 1; transition: opacity 150ms ease; }',
        '[data-ph="true"][data-ph-actions="true"]:hover [data-ph-content="true"] { opacity: 0; }',
        '[data-ph-actions-layer="true"] { opacity: 0; pointer-events: none; transition: opacity 150ms ease; }',
        '[data-ph="true"][data-ph-actions="true"]:hover [data-ph-actions-layer="true"] { opacity: 1; pointer-events: auto; }',
        '[data-ph-chevron-wrap="true"] { opacity: 0; transform: translateX(8px); pointer-events: none; transition: opacity 150ms ease, transform 150ms cubic-bezier(0.2, 0, 0, 1); }',
        '[data-ph="true"][data-ph-collapsed="true"] [data-ph-chevron-wrap="true"], [data-ph="true"]:hover [data-ph-chevron-wrap="true"] { opacity: 1; transform: translateX(0); pointer-events: auto; }',
        '[data-ph-chevron="true"] { transform: rotate(90deg); transition: transform 140ms cubic-bezier(0.2, 0, 0, 1); }',
        '[data-ph="true"][data-ph-collapsed="true"] [data-ph-chevron="true"] { transform: rotate(0deg); }',
        '[data-ph-btn="true"] { cursor: pointer; }',
        '[data-ph-btn="true"]:active { background-color: rgba(0, 0, 0, 0.07); }',
    ].join('\n');
    document.head.appendChild(style);
}

const stylesheet = StyleSheet.create((theme) => ({
    projectHeader: {
        height: 44,
        paddingHorizontal: HEADER_INSET,
        marginBottom: 2,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    sectionHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    sectionHeaderAvatar: {
        marginRight: 8,
    },
    // The project's name in the text colour; its path follows in the section-title grey.
    projectHeaderName: {
        ...Typography.default('medium'),
        color: theme.colors.sessionList.text,
        fontSize: 16,
        lineHeight: 22,
        flexShrink: 1,
    },
    projectHeaderDetail: {
        ...Typography.default(),
        color: theme.colors.sessionList.projectDetail,
        fontSize: 13,
        opacity: 1,
    },
    sectionHeaderIconColor: {
        color: theme.colors.groupped.sectionTitle,
    },
    sectionHeaderRight: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 8,
    },
    sectionHeaderRightCompact: {
        maxWidth: '52%',
    },
    sectionHeaderRightRegular: {
        maxWidth: '55%',
    },
    // Square and centred like the + beside it, so the turn pivots on the icon itself.
    sectionHeaderChevronRight: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    newSessionHeaderButton: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
    },
    sectionHeaderActionSlot: {
        position: 'relative',
        minWidth: 0,
        minHeight: 24,
        flexShrink: 1,
        alignItems: 'flex-end',
        justifyContent: 'center',
    },
    sectionHeaderContentRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        flexShrink: 1,
        gap: 8,
    },
    // The hover actions fade in over the git status / collapsed status dot, right-aligned in the slot,
    // with an opaque backdrop and soft left fade so they never collide with truncated project names.
    sectionHeaderNewSessionLayer: {
        position: 'absolute',
        right: 0,
        top: -2,
        bottom: -2,
        paddingLeft: 4,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        backgroundColor: theme.colors.groupped.background,
    },
    sectionHeaderActionsFade: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: '100%',
        width: 18,
    },
    // Negative left margin cancels the row's 8px gap; negative right margin puts the chevron's
    // glyph, not its box, on the header's right padding.
    sectionHeaderChevronSlot: {
        width: 24,
        height: 24,
        marginLeft: -8,
        marginRight: -4,
        flexShrink: 0,
        alignItems: 'flex-end',
    },
    sectionHeaderStatusDot: {
        marginRight: 2,
        flexShrink: 0,
    },
}));

export interface ProjectSectionHeaderProps {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: () => void;
    onNewSession?: () => void;
    onProjectSettings?: () => void;
    avatar: React.ReactNode;
    rightContent: React.ReactNode;
    compact?: boolean;
    /** Status dot surfaced next to the chevron while the project is collapsed. */
    statusDot?: SessionScopeDotKind;
}

function buildHeaderA11yLabel(projectGroup: SessionProjectGroup, collapsed: boolean): string {
    return `${collapsed ? t('duplicate.expandText') : t('duplicate.collapseText')} ${[projectGroup.label.name, projectGroup.label.detail].filter(Boolean).join(', ')}`;
}

function makeKeyActivateHandler(action: () => void, stopPropagation = false) {
    return (event: any) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (stopPropagation) event.stopPropagation?.();
            action();
        }
    };
}

function ProjectSectionHeaderWeb({
    projectGroup,
    collapsed,
    onToggle,
    onNewSession,
    onProjectSettings,
    avatar,
    rightContent,
    compact = false,
    statusDot = 'none',
}: ProjectSectionHeaderProps) {
    ensureProjectHeaderStyles();
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const hasActions = Boolean(onNewSession || onProjectSettings);
    const collapseKey = projectGroup.collapseKey;
    const headerRef = React.useCallback((node: View | null) => registerProjectHeader(collapseKey, node), [collapseKey]);

    return (
        <View
            ref={headerRef}
            {...({
                dataSet: {
                    ph: 'true',
                    phCollapsed: collapsed ? 'true' : 'false',
                    phActions: hasActions ? 'true' : 'false',
                },
            } as any)}
        >
            <SessionRowFlash sessionId={getProjectHeaderFlashId(collapseKey)} />
            <View
                style={styles.projectHeader}
                {...({
                    dataSet: { phHit: 'true' },
                    onClick: onToggle,
                    role: hasActions ? undefined : 'button',
                    tabIndex: hasActions ? undefined : 0,
                    'aria-expanded': !collapsed,
                    'aria-label': buildHeaderA11yLabel(projectGroup, collapsed),
                    onKeyDown: hasActions ? undefined : makeKeyActivateHandler(onToggle),
                } as any)}
            >
                <View style={styles.sectionHeaderLeft}>
                    {avatar && <View style={styles.sectionHeaderAvatar}>{avatar}</View>}
                    <ProjectLabelText
                        label={projectGroup.label}
                        fullPath={projectGroup.path}
                        style={styles.projectHeaderName}
                        detailStyle={styles.projectHeaderDetail}
                    />
                </View>
                <View style={[styles.sectionHeaderRight, compact ? styles.sectionHeaderRightCompact : styles.sectionHeaderRightRegular]}>
                    <View style={styles.sectionHeaderActionSlot} {...({ dataSet: { phSlot: 'true' } } as any)}>
                        <View
                            style={styles.sectionHeaderContentRow}
                            {...(hasActions ? ({ dataSet: { phContent: 'true' } } as any) : {})}
                        >
                            {rightContent}
                            {collapsed && (
                                <SessionScopeDot dot={statusDot} size={7} style={styles.sectionHeaderStatusDot} />
                            )}
                        </View>
                        {hasActions && (
                            <View style={styles.sectionHeaderNewSessionLayer} {...({ dataSet: { phActionsLayer: 'true' } } as any)}>
                                <View
                                    pointerEvents="none"
                                    style={[
                                        styles.sectionHeaderActionsFade,
                                        {
                                            backgroundImage: `linear-gradient(to right, transparent, ${theme.colors.groupped.background})`,
                                        } as any,
                                    ]}
                                />
                                {onProjectSettings && (
                                    <View
                                        style={styles.newSessionHeaderButton}
                                        {...({
                                            dataSet: { phBtn: 'true' },
                                            role: 'button',
                                            tabIndex: 0,
                                            'aria-label': t('projectSettings.title'),
                                            onClick: (event: any) => {
                                                event.stopPropagation?.();
                                                onProjectSettings();
                                            },
                                            onKeyDown: makeKeyActivateHandler(onProjectSettings, true),
                                        } as any)}
                                    >
                                        <Ionicons name="settings-outline" size={15} color={styles.sectionHeaderIconColor.color} />
                                    </View>
                                )}
                                {onNewSession && (
                                    <View
                                        style={styles.newSessionHeaderButton}
                                        {...({
                                            dataSet: { phBtn: 'true' },
                                            role: 'button',
                                            tabIndex: 0,
                                            'aria-label': t('newSession.startNewSessionInFolder'),
                                            onClick: (event: any) => {
                                                event.stopPropagation?.();
                                                onNewSession();
                                            },
                                            onKeyDown: makeKeyActivateHandler(onNewSession, true),
                                        } as any)}
                                    >
                                        <Ionicons name="add" size={18} color={styles.sectionHeaderIconColor.color} />
                                    </View>
                                )}
                            </View>
                        )}
                    </View>
                    <View style={styles.sectionHeaderChevronSlot} {...({ dataSet: { phChevronWrap: 'true' } } as any)}>
                        <View style={styles.sectionHeaderChevronRight} {...({ dataSet: { phChevron: 'true' } } as any)}>
                            <Ionicons name="chevron-forward" size={16} color={styles.sectionHeaderIconColor.color} />
                        </View>
                    </View>
                </View>
            </View>
        </View>
    );
}

function ProjectSectionHeaderNative({
    projectGroup,
    collapsed,
    onToggle,
    onNewSession,
    onProjectSettings,
    avatar,
    rightContent,
    compact = false,
    statusDot = 'none',
}: ProjectSectionHeaderProps) {
    const styles = stylesheet;
    const [menuVisible, setMenuVisible] = React.useState(false);
    const hasActions = Boolean(onNewSession || onProjectSettings);
    const actionMenuItems = React.useMemo<ActionMenuItem[]>(() => {
        const items: ActionMenuItem[] = [];
        if (onProjectSettings) {
            items.push({
                label: t('projectSettings.title'),
                icon: { ionicon: 'settings-outline', sfSymbol: 'gearshape' },
                onPress: () => {
                    setMenuVisible(false);
                    onProjectSettings();
                },
            });
        }
        if (onNewSession) {
            items.push({
                label: t('newSession.startNewSessionInFolder'),
                icon: { ionicon: 'add-circle-outline', sfSymbol: 'plus.circle' },
                onPress: () => {
                    setMenuVisible(false);
                    onNewSession();
                },
            });
        }
        return items;
    }, [onProjectSettings, onNewSession]);

    const expansion = React.useRef(new Animated.Value(collapsed ? 0 : 1)).current;
    React.useEffect(() => {
        Animated.timing(expansion, {
            toValue: collapsed ? 0 : 1,
            duration: 140,
            useNativeDriver: true,
        }).start();
    }, [collapsed, expansion]);

    const collapseKey = projectGroup.collapseKey;
    const headerRef = React.useCallback((node: View | null) => registerProjectHeader(collapseKey, node), [collapseKey]);

    return (
        <View ref={headerRef}>
            <SessionRowFlash sessionId={getProjectHeaderFlashId(collapseKey)} />
            <Pressable
                style={styles.projectHeader}
                onPress={onToggle}
                onLongPress={hasActions ? () => {
                    hapticsLight();
                    setMenuVisible(true);
                } : undefined}
                accessibilityRole="button"
                accessibilityState={{ expanded: !collapsed }}
                accessibilityLabel={buildHeaderA11yLabel(projectGroup, collapsed)}
            >
                <View style={styles.sectionHeaderLeft}>
                    {avatar && <View style={styles.sectionHeaderAvatar}>{avatar}</View>}
                    <ProjectLabelText
                        label={projectGroup.label}
                        fullPath={projectGroup.path}
                        style={styles.projectHeaderName}
                        detailStyle={styles.projectHeaderDetail}
                    />
                </View>
                <View style={[styles.sectionHeaderRight, compact ? styles.sectionHeaderRightCompact : styles.sectionHeaderRightRegular]}>
                    <View style={styles.sectionHeaderActionSlot}>
                        <View style={styles.sectionHeaderContentRow}>
                            {rightContent}
                            {collapsed && (
                                <SessionScopeDot dot={statusDot} size={7} style={styles.sectionHeaderStatusDot} />
                            )}
                        </View>
                    </View>
                    <View style={styles.sectionHeaderChevronSlot}>
                        <Animated.View
                            style={[
                                styles.sectionHeaderChevronRight,
                                {
                                    transform: [{
                                        rotate: expansion.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] }),
                                    }],
                                },
                            ]}
                        >
                            <Ionicons name="chevron-forward" size={16} color={styles.sectionHeaderIconColor.color} />
                        </Animated.View>
                    </View>
                </View>
            </Pressable>
            {hasActions && (
                <ActionMenuModal
                    visible={menuVisible}
                    title={projectGroup.label.name}
                    items={actionMenuItems}
                    onClose={() => setMenuVisible(false)}
                />
            )}
        </View>
    );
}

export const ProjectSectionHeader = Platform.OS === 'web'
    ? ProjectSectionHeaderWeb
    : ProjectSectionHeaderNative;
