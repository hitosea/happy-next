import * as React from 'react';
import { Text, View, TouchableOpacity, ActivityIndicator, Platform } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { getToolViewComponent, toolViewHasContent } from './views/_all';
import { Message, ToolCall } from '@/sync/typesMessage';
import { ToolInputView, SmartDataView } from '../KeyValueView';
import { ToolSectionView } from './ToolSectionView';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { formatElapsedClock } from '@/utils/messageTime';
import { ToolError } from './ToolError';
import { knownTools } from '@/components/tools/knownTools';
import { Metadata } from '@/sync/storageTypes';
import { useRouter } from 'expo-router';
import { PermissionFooter } from './PermissionFooter';
import { parseToolUseError } from '@/utils/toolErrorParser';
import { formatMCPTitle, useMCPSubtitle, formatMCPIcon } from './views/MCPToolView';
import { t } from '@/text';
import { useOrchestratorActiveRunIds } from '@/sync/storage';
import { shouldShowOrchestratorSubmitActivityIndicator } from './toolStatusIconRules';
import { extractOrchestratorSubmitRunId } from './orchestratorRunId';
import { useOpenHtmlPreview } from './previewHtml';
import { resolveToolViewInteraction } from './toolViewInteraction';
import { storage } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { getSessionName } from '@/utils/sessionUtils';
import { findBotByHomeSessionId, useBotStore } from '@/sync/bots/botStore';
import { formatBotMcpToolDisplay, resolveBotMcpToolCall, type BotToolTone } from './botToolPresentation';
import { BotAskUserToolView } from './views/BotAskUserToolView';

interface ToolViewProps {
    metadata: Metadata | null;
    tool: ToolCall;
    messages?: Message[];
    onPress?: () => void;
    sessionId?: string;
    messageId?: string;
    localId?: string | null;
    readOnly?: boolean;
}

export const ToolView = React.memo<ToolViewProps>((props) => {
    const { tool, onPress, sessionId, messageId, localId, readOnly } = props;
    const router = useRouter();
    const { theme } = useUnistyles();
    const isActuallyRunning = tool.state === 'running' && tool.startedAt !== null;
    const isBackfillMessage = typeof localId === 'string' && /^(claude|codex|gemini)-log:/.test(localId);
    const toolResultText = React.useMemo(() => {
        if (typeof tool.result === 'string') {
            return tool.result;
        }
        if (tool.result === undefined || tool.result === null) {
            return '';
        }
        try {
            return JSON.stringify(tool.result);
        } catch {
            return String(tool.result);
        }
    }, [tool.result]);
    const interaction = React.useMemo(
        () => resolveToolViewInteraction({
            tool,
            sessionId,
            messageId,
            hasCustomOnPress: !!onPress,
            readOnly,
        }),
        [tool, sessionId, messageId, onPress, readOnly],
    );
    const {
        orchestratorNavigationTarget,
        previewHtmlInput,
        canOpenMessageDetail,
        isPressable,
        showMessageDetailButton,
        showPermissionFooter,
        childSessionId,
    } = interaction;
    const openHtmlPreview = useOpenHtmlPreview(previewHtmlInput, sessionId);

    const openMessageDetail = React.useCallback(() => {
        if (canOpenMessageDetail && sessionId && messageId) {
            router.push(`/session/${sessionId}/message/${messageId}`);
        }
    }, [canOpenMessageDetail, sessionId, messageId, router]);

    // Create default onPress handler for navigation
    const handlePress = React.useCallback(() => {
        if (onPress) {
            onPress();
            return;
        }
        if (orchestratorNavigationTarget?.type === 'list') {
            router.push('/orchestrator');
            return;
        }
        if (orchestratorNavigationTarget?.type === 'run') {
            router.push({
                pathname: '/orchestrator/[runId]',
                params: {
                    runId: orchestratorNavigationTarget.runId,
                    ...(orchestratorNavigationTarget.title
                        ? { initialTitle: orchestratorNavigationTarget.title }
                        : {}),
                },
            });
            return;
        }
        if (previewHtmlInput) {
            void openHtmlPreview();
            return;
        }
        openMessageDetail();
    }, [onPress, openHtmlPreview, openMessageDetail, orchestratorNavigationTarget, previewHtmlInput, router]);

    let knownTool = knownTools[tool.name as keyof typeof knownTools] as any;

    let description: string | null = null;
    let status: string | null = null;
    let minimal = false;
    let icon = <Ionicons name="construct-outline" size={18} color={theme.colors.textSecondary} />;
    let noStatus = false;
    let hideDefaultError = false;
    
    // A tool the app has no card for is a single line, whichever agent ran it, named by the agent's
    // note on the call (e.g. Qoder's "Fetch https://…"): its raw input and output are on the message
    // page the row opens, not in the chat
    if (!knownTool) {
        minimal = true;
        description = tool.description;
    }

    // Extract status first to potentially use as title
    if (knownTool && typeof knownTool.extractStatus === 'function') {
        const state = knownTool.extractStatus({ tool, metadata: props.metadata });
        if (typeof state === 'string' && state) {
            status = state;
        }
    }

    // Must be called unconditionally (React hooks rule) — drives orchestrator title cache
    const mcpSubtitle = useMCPSubtitle(tool);
    const activeOrchestratorRunIds = useOrchestratorActiveRunIds(childSessionId ?? '');
    const orchestratorSubmitRunId = React.useMemo(() => extractOrchestratorSubmitRunId(tool), [tool]);
    const machineNames = useMachineNameMap();
    const navigateToSession = useNavigateToSession();
    const botMcpTool = React.useMemo(() => resolveBotMcpToolCall(tool), [tool]);
    const botMcpDisplay = React.useMemo(() => {
        if (!botMcpTool) return null;
        return formatBotMcpToolDisplay(botMcpTool, {
            resolveSessionLabel: (sid) => {
                const s = storage.getState().sessions[sid];
                if (!s) return `会话 ${sid.slice(0, 8)}`;
                const name = getSessionName(s);
                const mid = s.metadata?.machineId;
                const mLabel = mid ? machineNames.get(mid) : undefined;
                return mLabel ? `${name}（${mLabel}）` : name;
            },
            resolveMachineLabel: (mid) => machineNames.get(mid) ?? mid.slice(0, 8),
        });
    }, [botMcpTool, machineNames]);

    const botToneColor = React.useCallback((tone: BotToolTone): string => {
        switch (tone) {
            case 'blue': return theme.dark ? '#60A5FA' : '#2563EB';
            case 'green': return theme.dark ? '#34D399' : '#059669';
            case 'purple': return theme.dark ? '#A78BFA' : '#7C3AED';
            case 'amber': return theme.dark ? '#FBBF24' : '#D97706';
            case 'gray':
            default: return theme.colors.textSecondary;
        }
    }, [theme.dark, theme.colors.textSecondary]);

    // Handle optional title and function type
    let toolTitle = tool.name;

    // Special handling for Happy Account-Level Bot MCP tools (unified into Happy's native ToolView card)
    if (botMcpTool && botMcpDisplay) {
        toolTitle = botMcpDisplay.title;
        description = botMcpDisplay.subtitle;
        icon = <Ionicons name={botMcpDisplay.iconName} size={18} color={botToneColor(botMcpDisplay.tone)} />;
        minimal = botMcpTool.toolName !== 'bot_ask_user';
    } else if (tool.name.startsWith('mcp__') || tool.name.startsWith('mcp:')) {
        toolTitle = formatMCPTitle(tool);
        description = mcpSubtitle;
        icon = formatMCPIcon(tool, 18, theme.colors.text, theme.colors.textSecondary);
        minimal = true;
    } else if (knownTool?.title) {
        if (typeof knownTool.title === 'function') {
            toolTitle = knownTool.title({ tool, metadata: props.metadata });
        } else {
            toolTitle = knownTool.title;
        }
    }

    if (knownTool && typeof knownTool.extractSubtitle === 'function') {
        const subtitle = knownTool.extractSubtitle({ tool, metadata: props.metadata });
        if (typeof subtitle === 'string' && subtitle) {
            description = subtitle;
        }
    }
    if (knownTool && knownTool.minimal !== undefined) {
        if (typeof knownTool.minimal === 'function') {
            minimal = knownTool.minimal({ tool, metadata: props.metadata, messages: props.messages });
        } else {
            minimal = knownTool.minimal;
        }
    }
    
    // Special handling for CodexBash to determine icon based on parsed_cmd
    if (tool.name === 'CodexBash' && tool.input?.parsed_cmd && Array.isArray(tool.input.parsed_cmd) && tool.input.parsed_cmd.length > 0) {
        const parsedCmd = tool.input.parsed_cmd[0];
        if (parsedCmd.type === 'read') {
            icon = <Octicons name="eye" size={18} color={theme.colors.text} />;
        } else if (parsedCmd.type === 'write') {
            icon = <Octicons name="file-diff" size={18} color={theme.colors.text} />;
        } else {
            icon = <Octicons name="terminal" size={18} color={theme.colors.text} />;
        }
    } else if (knownTool && typeof knownTool.icon === 'function') {
        icon = knownTool.icon(18, theme.colors.text);
    }
    
    if (knownTool && typeof knownTool.noStatus === 'boolean') {
        noStatus = knownTool.noStatus;
    }
    if (knownTool && typeof knownTool.hideDefaultError === 'boolean') {
        hideDefaultError = knownTool.hideDefaultError;
    }

    const showOrchestratorSubmitCompletedSpinner = shouldShowOrchestratorSubmitActivityIndicator({
        toolName: tool.name,
        toolState: tool.state,
        hasSessionId: !!childSessionId,
        isMatchingOrchestratorSubmitRunId: !!orchestratorSubmitRunId && activeOrchestratorRunIds.includes(orchestratorSubmitRunId),
        noStatus,
    });
    const shouldShowRunningElapsed = isActuallyRunning || showOrchestratorSubmitCompletedSpinner;

    let statusIcon = null;

    const parsedToolUseError = parseToolUseError(toolResultText);
    const isToolUseError = tool.state === 'error' && !!tool.result && parsedToolUseError.isToolUseError;
    const isReadBeforeWriteError = /File has not been read yet\.\s*Read it first before writing to it\./i.test(toolResultText);
    const shouldHideBackfillErrorBox = isBackfillMessage && (isToolUseError || isReadBeforeWriteError);

    // Check permission status first for denied/canceled states
    if (tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) {
        statusIcon = <Ionicons name="remove-circle-outline" size={20} color={theme.colors.textSecondary} />;
    } else if (isToolUseError) {
        statusIcon = <Ionicons name="remove-circle-outline" size={20} color={theme.colors.textSecondary} />;
        hideDefaultError = true;
        minimal = true;
    } else {
        switch (tool.state) {
            case 'running':
                if (!noStatus && isActuallyRunning) {
                    statusIcon = <ActivityIndicator size="small" color={theme.colors.text} style={{ transform: [{ scaleX: 0.8 }, { scaleY: 0.8 }] }} />;
                }
                break;
            case 'completed':
                if (showOrchestratorSubmitCompletedSpinner) {
                    statusIcon = <ActivityIndicator size="small" color={theme.colors.text} style={{ transform: [{ scaleX: 0.8 }, { scaleY: 0.8 }] }} />;
                }
                break;
            case 'error':
                statusIcon = <Ionicons name="alert-circle-outline" size={20} color={theme.colors.warning} />;
                break;
        }
    }

    const headerContent = (
        <View style={styles.headerLeft}>
            <View style={styles.iconContainer}>
                {icon}
            </View>
            <View style={styles.titleContainer}>
                <Text style={styles.toolName} numberOfLines={1}>{toolTitle}{status ? <Text style={styles.status}>{` ${status}`}</Text> : null}</Text>
                {!!description && (
                    <Text style={styles.toolDescription} numberOfLines={1}>
                        {description}
                    </Text>
                )}
            </View>
            {shouldShowRunningElapsed && (
                <View style={styles.elapsedContainer}>
                    <ElapsedView from={tool.startedAt ?? tool.createdAt} />
                </View>
            )}
            {statusIcon}
        </View>
    );

    return (
        <View style={styles.container}>
            <View style={styles.header}>
                {isPressable ? (
                    <TouchableOpacity style={styles.headerMain} onPress={handlePress} activeOpacity={0.8}>
                        {headerContent}
                    </TouchableOpacity>
                ) : (
                    <View style={styles.headerMain}>
                        {headerContent}
                    </View>
                )}
                {botMcpDisplay?.targetSessionId && (
                    <TouchableOpacity
                        style={styles.detailButton}
                        onPress={() => navigateToSession(botMcpDisplay.targetSessionId!)}
                        activeOpacity={0.7}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel="查看目标会话"
                    >
                        <Ionicons name="open-outline" size={18} color={theme.dark ? '#60A5FA' : '#2563EB'} />
                    </TouchableOpacity>
                )}
                {botMcpTool?.toolName === 'bot_memory' && sessionId && (() => {
                    const homeBot = findBotByHomeSessionId(useBotStore.getState().bots, sessionId);
                    if (!homeBot) return null;
                    const target = botMcpTool.args?.target === 'soul' ? 'soul' : 'memory';
                    const action = typeof botMcpTool.args?.action === 'string' ? botMcpTool.args.action : 'read';
                    return (
                        <TouchableOpacity
                            style={styles.detailButton}
                            onPress={() =>
                                useBotStore
                                    .getState()
                                    .openBotPanel(
                                        homeBot.id,
                                        target,
                                        target === 'memory' && action !== 'read' ? 'history' : 'facts',
                                    )
                            }
                            activeOpacity={0.7}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={target === 'soul' ? '打开人设' : '打开记忆与历史'}
                        >
                            <Ionicons
                                name={target === 'soul' ? 'sparkles-outline' : 'book-outline'}
                                size={18}
                                color={theme.dark ? '#A78BFA' : '#7C3AED'}
                            />
                        </TouchableOpacity>
                    );
                })()}
                {showMessageDetailButton && (
                    <TouchableOpacity
                        style={styles.detailButton}
                        onPress={openMessageDetail}
                        activeOpacity={0.7}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('profile.details')}
                    >
                        <Ionicons name="reader-outline" size={21} color={theme.colors.textSecondary} />
                    </TouchableOpacity>
                )}
            </View>

            {/* Content area - either custom children or tool-specific view */}
            {(() => {
                // Check if minimal first - minimal tools don't show content
                if (minimal) {
                    return null;
                }

                // Inline decision-history record for `bot_ask_user` (mirrors AskUserQuestionView)
                if (botMcpTool?.toolName === 'bot_ask_user') {
                    return (
                        <View style={styles.content}>
                            <BotAskUserToolView resolved={botMcpTool} />
                        </View>
                    );
                }

                // Try to use a specific tool view component first
                const SpecificToolView = getToolViewComponent(tool.name);
                if (SpecificToolView) {
                    const showView = toolViewHasContent(tool);
                    const showError = tool.state === 'error' && !!tool.result &&
                        !(tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) &&
                        !hideDefaultError &&
                        !shouldHideBackfillErrorBox;
                    // Nothing to show — skip the padded container so no empty strip is left under the header
                    if (!showView && !showError) {
                        return null;
                    }
                    return (
                        <View style={styles.content}>
                            {showView && (
                                <SpecificToolView tool={tool} metadata={props.metadata} messages={props.messages ?? []} sessionId={childSessionId} messageId={messageId} />
                            )}
                            {showError && <ToolError message={toolResultText} />}
                        </View>
                    );
                }

                // Show error state if present (but not for denied/canceled permissions and not when hideDefaultError is true)
                if (tool.state === 'error' && tool.result &&
                    !(tool.permission && (tool.permission.status === 'denied' || tool.permission.status === 'canceled')) &&
                    !isToolUseError &&
                    !shouldHideBackfillErrorBox) {
                    return (
                        <View style={styles.content}>
                            <ToolError message={toolResultText} />
                        </View>
                    );
                }

                // Fall back to default view
                return (
                    <View style={styles.content}>
                        {/* Default content when no custom view available */}
                        {tool.input && (
                            <ToolSectionView title={t('toolView.input')}>
                                <ToolInputView input={tool.input} toolName={tool.name} />
                            </ToolSectionView>
                        )}

                        {tool.state === 'completed' && tool.result && (
                            <ToolSectionView title={t('toolView.output')}>
                                <SmartDataView data={tool.result} />
                            </ToolSectionView>
                        )}
                    </View>
                );
            })()}

            {/* Permission footer - always renders when permission exists to maintain consistent height */}
            {/* AskUserQuestion has its own Submit button UI - no permission footer needed */}
            {showPermissionFooter && tool.permission && sessionId && (
                <PermissionFooter permission={tool.permission} sessionId={sessionId} toolName={tool.name} toolInput={tool.input} metadata={props.metadata} />
            )}
        </View>
    );
});

function ElapsedView(props: { from: number }) {
    const { from } = props;
    const elapsed = useElapsedTime(from);
    return <Text style={styles.elapsedText}>{formatElapsedClock(elapsed)}</Text>;
}

const styles = StyleSheet.create((theme) => ({
    container: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 8,
        marginVertical: 4,
        overflow: 'hidden'
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 12,
        backgroundColor: theme.colors.surfaceHighest,
    },
    headerMain: {
        flex: 1,
        paddingVertical: 12,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
    },
    iconContainer: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    titleContainer: {
        flex: 1,
    },
    elapsedContainer: {
        marginLeft: 8,
    },
    detailButton: {
        alignSelf: 'stretch',
        width: 24,
        marginLeft: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    elapsedText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    toolName: {
        fontSize: 14,
        fontWeight: '500',
        color: theme.colors.text,
    },
    status: {
        fontWeight: '400',
        opacity: 0.3,
        fontSize: 15,
    },
    toolDescription: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
    content: {
        paddingHorizontal: 12,
        paddingTop: 8,
        overflow: 'visible'
    },
}));
