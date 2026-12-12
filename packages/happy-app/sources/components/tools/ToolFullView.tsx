import * as React from 'react';
import { Text, View, ScrollView, Platform, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ToolCall, Message } from '@/sync/typesMessage';
import { CodeView } from '../CodeView';
import { ToolInputView } from '../KeyValueView';
import { Metadata } from '@/sync/storageTypes';
import { getToolFullViewComponent, TaskView } from './views/_all';
import { layout } from '../layout';
import { useLocalSetting } from '@/sync/storage';
import { StyleSheet } from 'react-native-unistyles';
import { t } from '@/text';
import { ToolOutputDetail } from './ToolOutputDetail';
import { formatToolOutputContent } from './toolOutputContent';
import { CopyableText, LongPressCopy, useCopySelectable } from '../LongPressCopy';
import { asVirtualHappyPlatformTool } from './happyCliToolAdapter';

function hasResultContent(result: unknown): boolean {
    if (result == null) return false;
    if (typeof result === 'string') return result.trim().length > 0;
    if (Array.isArray(result)) return result.length > 0;
    if (typeof result === 'object') return Object.keys(result).length > 0;
    return true;
}

interface ToolFullViewProps {
    sessionId?: string;
    tool: ToolCall;
    metadata?: Metadata | null;
    messages?: Message[];
}

export function ToolFullView({ tool, metadata, messages = [], sessionId }: ToolFullViewProps) {
    const effectiveTool = React.useMemo(() => asVirtualHappyPlatformTool(tool) ?? tool, [tool]);
    // Check if there's a specialized content view for this tool
    const SpecializedFullView = getToolFullViewComponent(effectiveTool);
    // A specialized view with nothing to show — an image this call never registered — hands the
    // page back to the generic body, which is what the tool looked like before that view existed.
    const [unavailable, setUnavailable] = React.useState(false);
    const handleUnavailable = React.useCallback(() => setUnavailable(true), []);
    React.useEffect(() => setUnavailable(false), [effectiveTool.callId]);
    const screenWidth = useWindowDimensions().width;
    const devModeEnabled = (useLocalSetting('devModeEnabled') || __DEV__);
    const selectable = useCopySelectable();
    const errorText = React.useMemo(() => {
        if (effectiveTool.state !== 'error') return '';
        const content = formatToolOutputContent({
            toolName: effectiveTool.name,
            toolInput: effectiveTool.input,
            result: effectiveTool.result,
            kind: 'text',
        });
        return content.kind === 'text' ? content.text : String(effectiveTool.result);
    }, [effectiveTool.state, effectiveTool.name, effectiveTool.input, effectiveTool.result]);
    return (
        <ScrollView contentInsetAdjustmentBehavior="automatic" style={[styles.container, { paddingHorizontal: screenWidth > 700 ? 16 : 0 }]}>
            <View style={styles.contentWrapper}>
                {/* Tool-specific content or generic fallback */}
                {SpecializedFullView && !unavailable ? (
                    <SpecializedFullView tool={effectiveTool} metadata={metadata || null} messages={messages} sessionId={sessionId} onUnavailable={handleUnavailable} />
                ) : (
                    <>
                    {/* Generic fallback for tools without specialized views */}
                    {/* Tool Description */}
                    {effectiveTool.description && (
                        <View style={styles.section}>
                            <View style={styles.sectionHeader}>
                                <Ionicons name="information-circle" size={20} color="#5856D6" />
                                <Text style={styles.sectionTitle}>{t('tools.fullView.description')}</Text>
                            </View>
                            <CopyableText style={styles.description}>{effectiveTool.description}</CopyableText>
                        </View>
                    )}
                    {/* Input Parameters */}
                    {effectiveTool.input && Object.keys(effectiveTool.input).length > 0 && (
                        <View style={styles.section}>
                            <View style={styles.sectionHeader}>
                                <Ionicons name="log-in" size={20} color="#5856D6" />
                                <Text style={styles.sectionTitle}>{t('tools.fullView.inputParams')}</Text>
                            </View>
                            <ToolInputView input={effectiveTool.input} toolName={effectiveTool.name} />
                        </View>
                    )}

                    {/* Every tool a subagent (Task / Agent) ran; the chat card lists only the last few */}
                    {(effectiveTool.name === 'Task' || effectiveTool.name === 'Agent') && messages.some((m) => m.kind === 'tool-call' && m.tool.name !== 'SubagentHandback') && (
                        <View style={styles.section}>
                            <View style={styles.sectionHeader}>
                                <Ionicons name="list" size={20} color="#5856D6" />
                                <Text style={styles.sectionTitle}>{t('tools.taskView.toolsTitle')}</Text>
                            </View>
                            <TaskView tool={effectiveTool} metadata={metadata || null} messages={messages} showAll />
                        </View>
                    )}

                    {/* Result/Output */}
                    {effectiveTool.state === 'completed' && hasResultContent(effectiveTool.result) && (
                        <View style={styles.section}>
                            <View style={styles.sectionHeader}>
                                <Ionicons name="log-out" size={20} color="#34C759" />
                                <Text style={styles.sectionTitle}>{t('tools.fullView.output')}</Text>
                            </View>
                            <ToolOutputDetail tool={effectiveTool} />
                        </View>
                    )}

                    {/* Error Details */}
                    {effectiveTool.state === 'error' && effectiveTool.result && (
                        <View style={styles.section}>
                            <View style={styles.sectionHeader}>
                                <Ionicons name="close-circle" size={20} color="#FF3B30" />
                                <Text style={styles.sectionTitle}>{t('tools.fullView.error')}</Text>
                            </View>
                            <LongPressCopy text={errorText}>
                                <View style={styles.errorContainer}>
                                    <Text selectable={selectable} style={styles.errorText}>{errorText}</Text>
                                </View>
                            </LongPressCopy>
                        </View>
                    )}

                    {/* No Output Message */}
                    {effectiveTool.state === 'completed' && !hasResultContent(effectiveTool.result) && (
                        <View style={styles.section}>
                            <View style={styles.emptyOutputContainer}>
                                <Ionicons name="checkmark-circle-outline" size={48} color="#34C759" />
                                <Text style={styles.emptyOutputText}>{t('tools.fullView.completed')}</Text>
                                <Text style={styles.emptyOutputSubtext}>{t('tools.fullView.noOutput')}</Text>
                            </View>
                        </View>
                    )}

                </>
                )}
                
                {/* Raw JSON View (Dev Mode Only) */}
                {devModeEnabled && (
                    <View style={styles.section}>
                        <View style={styles.sectionHeader}>
                            <Ionicons name="code-slash" size={20} color="#FF9500" />
                            <Text style={styles.sectionTitle}>{t('tools.fullView.rawJsonDevMode')}</Text>
                        </View>
                        <CodeView 
                            code={JSON.stringify({
                                name: tool.name,
                                state: tool.state,
                                description: tool.description,
                                input: tool.input,
                                result: tool.result,
                                createdAt: tool.createdAt,
                                startedAt: tool.startedAt,
                                completedAt: tool.completedAt,
                                permission: tool.permission,
                                messages
                            }, null, 2)} 
                        />
                    </View>
                )}
            </View>
        </ScrollView>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.surface,
        paddingTop: 12,
    },
    contentWrapper: {
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        width: '100%',
    },
    section: {
        marginBottom: 28,
        paddingHorizontal: 4,
    },
    sectionFullWidth: {
        marginBottom: 28,
        paddingHorizontal: 0,
    },
    sectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 12,
        gap: 8,
    },
    sectionTitle: {
        fontSize: 17,
        fontWeight: '600',
        color: theme.colors.text,
    },
    description: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
    },
    toolId: {
        fontSize: 12,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace' }),
        color: theme.colors.textSecondary,
    },
    errorContainer: {
        backgroundColor: theme.colors.box.error.background,
        borderRadius: 8,
        padding: 16,
        borderWidth: 1,
        borderColor: theme.colors.box.error.border,
    },
    errorText: {
        fontSize: 14,
        color: theme.colors.box.error.text,
        lineHeight: 20,
    },
    emptyOutputContainer: {
        alignItems: 'center',
        paddingVertical: 48,
        gap: 12,
    },
    emptyOutputText: {
        fontSize: 16,
        fontWeight: '600',
        color: theme.colors.text,
    },
    emptyOutputSubtext: {
        fontSize: 14,
        color: theme.colors.textSecondary,
    },
}));

// Export styles for use in specialized views
export const toolFullViewStyles = styles;
