import React from 'react';
import {
    ActivityIndicator,
    Pressable,
    TextInput,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Modal } from '@/modal';
import { storage } from '@/sync/storage';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useBotStore, type BotRecord } from '@/sync/bots/botStore';
import { loadBotSoulDoc, saveBotSoulDoc } from '@/sync/bots/botOps';

const styles = StyleSheet.create((theme) => ({
    conflictBanner: {
        marginHorizontal: 16,
        marginTop: 14,
        padding: 12,
        borderRadius: 12,
        backgroundColor: theme.dark ? 'rgba(255,159,10,0.16)' : 'rgba(255,149,0,0.12)',
        borderWidth: 1,
        borderColor: theme.dark ? 'rgba(255,159,10,0.35)' : 'rgba(255,149,0,0.35)',
        gap: 10,
    },
    conflictText: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.default(),
    },
    conflictActions: {
        flexDirection: 'row',
        gap: 8,
    },
    conflictBtn: {
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    conflictBtnPrimary: {
        borderColor: theme.colors.textLink,
    },
    conflictBtnText: {
        fontSize: 12.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    cardHead: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        gap: 8,
    },
    cardHeadLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
        minWidth: 0,
    },
    fileName: {
        fontSize: 12.5,
        color: theme.colors.text,
        ...Typography.mono('semiBold'),
    },
    syncLabel: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    syncLabelSaved: {
        color: theme.dark ? '#5BE37D' : '#1B7F36',
    },
    modeTrack: {
        flexDirection: 'row',
        padding: 2,
        borderRadius: 8,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.10)' : 'rgba(118,118,128,0.11)',
    },
    modeTab: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 6,
    },
    modeTabActive: {
        backgroundColor: theme.dark ? '#3A3A3C' : '#FFFFFF',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: theme.dark ? 0.25 : 0.08,
        shadowRadius: 2,
        elevation: 1,
    },
    modeTabText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    modeTabTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    previewWrap: {
        paddingHorizontal: 16,
        paddingVertical: 16,
        gap: 10,
        minHeight: 180,
    },
    h1: {
        fontSize: 17,
        lineHeight: 23,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    h2: {
        marginTop: 6,
        fontSize: 11.5,
        lineHeight: 16,
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    h3: {
        marginTop: 4,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    paragraph: {
        fontSize: 14,
        lineHeight: 21,
        color: theme.colors.text,
        ...Typography.default(),
    },
    listBlock: {
        gap: 6,
    },
    listItemRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
    },
    bulletDot: {
        width: 5,
        height: 5,
        borderRadius: 2.5,
        marginTop: 8,
        backgroundColor: theme.colors.textSecondary,
    },
    orderNum: {
        fontSize: 13,
        lineHeight: 21,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    listItemText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 21,
        color: theme.colors.text,
        ...Typography.default(),
    },
    quoteBox: {
        borderLeftWidth: 2.5,
        borderLeftColor: theme.colors.divider,
        paddingLeft: 10,
        gap: 4,
    },
    quoteText: {
        fontSize: 13.5,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    hr: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginVertical: 4,
    },
    inlineCode: {
        fontSize: 12.5,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.12)' : 'rgba(118,118,128,0.12)',
        color: theme.colors.text,
        ...Typography.mono(),
    },
    inlineBold: {
        ...Typography.default('semiBold'),
    },
    emptyBox: {
        paddingHorizontal: 18,
        paddingVertical: 24,
        alignItems: 'center',
    },
    emptyPreview: {
        fontSize: 13.5,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
    editorWrap: {
        paddingHorizontal: 16,
        paddingVertical: 14,
    },
    editor: {
        minHeight: 260,
        color: theme.colors.text,
        fontSize: 13.5,
        lineHeight: 21,
        textAlignVertical: 'top',
        padding: 0,
        margin: 0,
        ...Typography.mono(),
    },
}));

type MarkdownBlock =
    | { kind: 'hr' }
    | { kind: 'h1' | 'h2' | 'h3'; text: string }
    | { kind: 'ul' | 'ol' | 'quote' | 'p'; lines: string[] };

function parseSoulBlocks(content: string): MarkdownBlock[] {
    const blocks: MarkdownBlock[] = [];
    const pushLine = (kind: 'ul' | 'ol' | 'quote' | 'p', line: string) => {
        const last = blocks[blocks.length - 1];
        if (last && last.kind === kind) {
            last.lines.push(line);
        } else {
            blocks.push({ kind, lines: [line] });
        }
    };

    let closed = true;
    for (const raw of content.replace(/\r\n/g, '\n').split('\n')) {
        const trimmed = raw.trim();
        if (!trimmed) {
            closed = true;
            continue;
        }
        if (/^---+$/.test(trimmed)) {
            blocks.push({ kind: 'hr' });
            closed = true;
        } else if (trimmed.startsWith('### ')) {
            blocks.push({ kind: 'h3', text: trimmed.slice(4) });
            closed = true;
        } else if (trimmed.startsWith('## ')) {
            blocks.push({ kind: 'h2', text: trimmed.slice(3) });
            closed = true;
        } else if (trimmed.startsWith('# ')) {
            blocks.push({ kind: 'h1', text: trimmed.slice(2) });
            closed = true;
        } else if (/^[-*]\s+/.test(trimmed)) {
            const line = trimmed.replace(/^[-*]\s+/, '');
            if (closed) blocks.push({ kind: 'ul', lines: [line] });
            else pushLine('ul', line);
            closed = false;
        } else if (/^\d+\.\s+/.test(trimmed)) {
            if (closed) blocks.push({ kind: 'ol', lines: [trimmed] });
            else pushLine('ol', trimmed);
            closed = false;
        } else if (trimmed.startsWith('> ')) {
            const line = trimmed.slice(2);
            if (closed) blocks.push({ kind: 'quote', lines: [line] });
            else pushLine('quote', line);
            closed = false;
        } else {
            if (closed) blocks.push({ kind: 'p', lines: [trimmed] });
            else pushLine('p', trimmed);
            closed = false;
        }
    }
    return blocks;
}

function renderInlineMarkdown(text: string): React.ReactNode {
    const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    return parts.map((token, i) => {
        if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
            return (
                <Text key={i} style={styles.inlineCode}>
                    {` ${token.slice(1, -1)} `}
                </Text>
            );
        }
        if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
            return (
                <Text key={i} style={styles.inlineBold}>
                    {token.slice(2, -2)}
                </Text>
            );
        }
        return <React.Fragment key={i}>{token}</React.Fragment>;
    });
}

export const BotSoulSection = React.memo(function BotSoulSection({
    bot,
    onClosePanel,
    embedded = false,
    active = true,
}: {
    bot: BotRecord;
    onClosePanel: () => void;
    embedded?: boolean;
    active?: boolean;
}) {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();

    const [baseContent, setBaseContent] = React.useState('');
    const [baseVersion, setBaseVersion] = React.useState(-1);
    const [draft, setDraft] = React.useState('');
    const [mode, setMode] = React.useState<'read' | 'edit'>('read');
    const [loading, setLoading] = React.useState(false);
    const [hasLoaded, setHasLoaded] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [conflict, setConflict] = React.useState<{ latestContent: string; latestVersion: number } | null>(null);

    const lastTapRef = React.useRef<number>(0);
    const inFlightSaveRef = React.useRef<{ text: string; promise: Promise<boolean> } | null>(null);
    const dirtyRef = React.useRef(false);
    const prevActiveRef = React.useRef(active);
    const loadSeqRef = React.useRef(0);

    const dirty = draft !== baseContent;
    dirtyRef.current = dirty;

    const fetchSoul = React.useCallback((opts: { silent: boolean }) => {
        const seq = ++loadSeqRef.current;
        if (!opts.silent) {
            setLoading(true);
            setConflict(null);
        }
        void loadBotSoulDoc(bot.id)
            .then((doc) => {
                if (loadSeqRef.current !== seq) return;
                if (opts.silent && dirtyRef.current) {
                    return;
                }
                setBaseContent(doc.content);
                setBaseVersion(doc.version);
                setDraft(doc.content);
                setHasLoaded(true);
            })
            .catch(() => {
                if (loadSeqRef.current !== seq) return;
                setHasLoaded(true);
            })
            .finally(() => {
                if (loadSeqRef.current === seq && !opts.silent) {
                    setLoading(false);
                }
            });
    }, [bot.id]);

    React.useEffect(() => {
        setBaseContent('');
        setBaseVersion(-1);
        setDraft('');
        setMode('read');
        setConflict(null);
        setHasLoaded(false);
        fetchSoul({ silent: false });
    }, [bot.id, fetchSoul]);

    React.useEffect(() => {
        const wasActive = prevActiveRef.current;
        prevActiveRef.current = active;
        if (!wasActive && active && hasLoaded) {
            fetchSoul({ silent: true });
        }
    }, [active, hasLoaded, fetchSoul]);

    const persistDraft = React.useCallback(async (opts?: { force?: boolean; nextText?: string }): Promise<boolean> => {
        const textToSave = opts?.nextText ?? draft;
        if (!opts?.force && textToSave === baseContent) {
            return true;
        }
        if (inFlightSaveRef.current && inFlightSaveRef.current.text === textToSave) {
            return inFlightSaveRef.current.promise;
        }
        let task!: Promise<boolean>;
        task = (async (): Promise<boolean> => {
            setSaving(true);
            try {
                const res = await saveBotSoulDoc(bot.id, textToSave, {
                    expectedVersion: opts?.force ? undefined : baseVersion,
                    force: opts?.force,
                });
                if (!res.ok) {
                    if (res.code === 'VERSION_CONFLICT') {
                        setConflict({
                            latestContent: res.latestContent,
                            latestVersion: res.latestVersion,
                        });
                        setMode('edit');
                        return false;
                    }
                    Modal.alert('已拦截写入', res.error);
                    return false;
                }
                setBaseContent(res.content);
                setBaseVersion(res.version);
                setDraft(res.content);
                setConflict(null);
                return true;
            } catch (err) {
                Modal.alert('保存失败', err instanceof Error ? err.message : String(err));
                return false;
            } finally {
                setSaving(false);
                if (inFlightSaveRef.current?.promise === task) {
                    inFlightSaveRef.current = null;
                }
            }
        })();
        inFlightSaveRef.current = { text: textToSave, promise: task };
        return task;
    }, [bot.id, draft, baseContent, baseVersion]);

    const switchMode = async (next: 'read' | 'edit') => {
        if (next === mode) return;
        if (mode === 'edit' && next === 'read') {
            if (dirty) {
                const ok = await persistDraft();
                if (!ok) return;
            }
        }
        setMode(next);
    };

    const handlePreviewPress = () => {
        const now = Date.now();
        if (now - lastTapRef.current < 320) {
            setMode('edit');
        }
        lastTapRef.current = now;
    };

    const handleAskInChat = () => {
        if (!bot.homeSessionId) {
            Modal.alert('提示', '该 Bot 尚未关联主会话。');
            return;
        }
        storage.getState().setDraft(bot.homeSessionId, {
            text: '帮我调整你的 SOUL.md：',
            images: [],
        });
        useBotStore.getState().injectComposerDraft(bot.homeSessionId, '帮我调整你的 SOUL.md：');
        if (embedded) {
            onClosePanel();
        }
        navigateToSession(bot.homeSessionId);
    };

    const blocks = React.useMemo(() => parseSoulBlocks(baseContent), [baseContent]);
    const lineCount = draft.trim() ? draft.split('\n').length : 0;
    const charCount = draft.replace(/\s+/g, '').length;

    const syncStatusText = saving
        ? '同步中…'
        : dirty
            ? '未保存'
            : '✓ 已加密同步';

    return (
        <>
            {conflict ? (
                <View style={styles.conflictBanner}>
                    <Text style={styles.conflictText}>
                        检测到并发更新：{bot.config.name} 或其他设备刚刚修改了 SOUL.md，请选择保留哪一版。
                    </Text>
                    <View style={styles.conflictActions}>
                        <Pressable
                            style={styles.conflictBtn}
                            disabled={saving}
                            onPress={() => {
                                setBaseContent(conflict.latestContent);
                                setBaseVersion(conflict.latestVersion);
                                setDraft(conflict.latestContent);
                                setConflict(null);
                            }}
                        >
                            <Text style={styles.conflictBtnText}>用 Bot 的版本</Text>
                        </Pressable>
                        <Pressable
                            style={[styles.conflictBtn, styles.conflictBtnPrimary]}
                            disabled={saving}
                            onPress={() => void persistDraft({ force: true })}
                        >
                            <Text style={[styles.conflictBtnText, { color: theme.colors.textLink }]}>
                                保留我的修改
                            </Text>
                        </Pressable>
                    </View>
                </View>
            ) : null}

            <ItemGroup
                headerStyle={{ paddingTop: embedded ? 6 : 16 }}
                footer={`${lineCount} 行 · ${charCount} 字 · ${mode === 'read' ? '双击正文可快速编辑' : '失焦或切回阅读将自动加密保存'}`}
            >
                <View style={styles.cardHead}>
                    <View style={styles.cardHeadLeft}>
                        <Text style={styles.fileName}>SOUL.md</Text>
                        {loading ? (
                            <ActivityIndicator
                                size="small"
                                color={theme.colors.textSecondary}
                                style={{ transform: [{ scale: 0.7 }] }}
                            />
                        ) : (
                            <Text style={[styles.syncLabel, !dirty && !saving && styles.syncLabelSaved]}>
                                {syncStatusText}
                            </Text>
                        )}
                    </View>

                    <View style={styles.modeTrack}>
                        <Pressable
                            style={[styles.modeTab, mode === 'read' && styles.modeTabActive]}
                            onPress={() => void switchMode('read')}
                        >
                            <Text style={[styles.modeTabText, mode === 'read' && styles.modeTabTextActive]}>
                                阅读
                            </Text>
                        </Pressable>
                        <Pressable
                            style={[styles.modeTab, mode === 'edit' && styles.modeTabActive]}
                            onPress={() => void switchMode('edit')}
                        >
                            <Text style={[styles.modeTabText, mode === 'edit' && styles.modeTabTextActive]}>
                                编辑
                            </Text>
                        </Pressable>
                    </View>
                </View>

                {mode === 'read' ? (
                    !baseContent.trim() ? (
                        <Pressable style={styles.emptyBox} onPress={handlePreviewPress}>
                            <Text style={styles.emptyPreview}>
                                {!hasLoaded ? '正在加载...' : '暂无人设说明'}
                            </Text>
                        </Pressable>
                    ) : (
                        <Pressable style={styles.previewWrap} onPress={handlePreviewPress}>
                            {blocks.map((block, idx) => {
                                switch (block.kind) {
                                    case 'hr':
                                        return <View key={idx} style={styles.hr} />;
                                    case 'h1':
                                        return (
                                            <Text key={idx} style={styles.h1}>
                                                {renderInlineMarkdown(block.text)}
                                            </Text>
                                        );
                                    case 'h2':
                                        return (
                                            <Text key={idx} style={styles.h2}>
                                                {renderInlineMarkdown(block.text)}
                                            </Text>
                                        );
                                    case 'h3':
                                        return (
                                            <Text key={idx} style={styles.h3}>
                                                {renderInlineMarkdown(block.text)}
                                            </Text>
                                        );
                                    case 'ul':
                                        return (
                                            <View key={idx} style={styles.listBlock}>
                                                {block.lines.map((line, li) => (
                                                    <View key={li} style={styles.listItemRow}>
                                                        <View style={styles.bulletDot} />
                                                        <Text style={styles.listItemText}>
                                                            {renderInlineMarkdown(line)}
                                                        </Text>
                                                    </View>
                                                ))}
                                            </View>
                                        );
                                    case 'ol':
                                        return (
                                            <View key={idx} style={styles.listBlock}>
                                                {block.lines.map((line, li) => {
                                                    const m = /^(\d+\.)\s+(.*)$/.exec(line);
                                                    return (
                                                        <View key={li} style={styles.listItemRow}>
                                                            <Text style={styles.orderNum}>{m ? m[1] : `${li + 1}.`}</Text>
                                                            <Text style={styles.listItemText}>
                                                                {renderInlineMarkdown(m ? m[2] : line)}
                                                            </Text>
                                                        </View>
                                                    );
                                                })}
                                            </View>
                                        );
                                    case 'quote':
                                        return (
                                            <View key={idx} style={styles.quoteBox}>
                                                {block.lines.map((line, li) => (
                                                    <Text key={li} style={styles.quoteText}>
                                                        {renderInlineMarkdown(line)}
                                                    </Text>
                                                ))}
                                            </View>
                                        );
                                    case 'p':
                                    default:
                                        return (
                                            <Text key={idx} style={styles.paragraph}>
                                                {renderInlineMarkdown(block.lines.join(' '))}
                                            </Text>
                                        );
                                }
                            })}
                        </Pressable>
                    )
                ) : (
                    <View style={styles.editorWrap}>
                        <TextInput
                            style={[styles.editor, loading && { opacity: 0.45 }]}
                            multiline
                            editable={!loading && !saving}
                            value={draft}
                            onChangeText={setDraft}
                            onBlur={() => {
                                if (dirty) {
                                    void persistDraft();
                                }
                            }}
                            placeholder="定义 Bot 的角色人格、汇报风格与安全红线…"
                            placeholderTextColor={theme.colors.textSecondary}
                        />
                    </View>
                )}
            </ItemGroup>

            <ItemGroup>
                <Item
                    title="在聊天中让 Bot 修改人设"
                    subtitle="无需手写 Markdown，直接口述要求"
                    icon={<Ionicons name="chatbubble-ellipses-outline" size={22} color={theme.colors.textLink} />}
                    onPress={handleAskInChat}
                />
            </ItemGroup>
        </>
    );
});
