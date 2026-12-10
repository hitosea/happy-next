import React from 'react';
import { Platform, Pressable, ScrollView, Switch, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useDootaskProfile } from '@/sync/storage';
import type { BotScopeMode } from 'happy-wire';

export interface BotPreset {
    id: string;
    label: string;
    name: string;
    icon: keyof typeof Ionicons.glyphMap;
    emoji: string;
    tagline: string;
    prompt: string;
    soulTemplate: string;
    defaultLookAround: boolean;
    defaultTidyUp: boolean;
    requiresDootask?: boolean;
}

export const BOT_PRESETS: readonly BotPreset[] = [
    {
        id: 'bugfix',
        label: 'Bug 排查',
        name: 'Scout',
        icon: 'bug-outline',
        emoji: '🔎',
        tagline: '跨机盯线上报错、跑复现并整理修复方案',
        prompt: '负责跨机盯住开发与测试会话，遇到报错自动定位根因、在需要拍板时发简短决策卡。',
        soulTemplate: [
            '# SOUL · Scout (Bug 排查专家)',
            '- 风格：先给根因与复现证据，再给最小修复方案，不废话。',
            '- 职责：盯住托管会话的构建与测试报错，定位问题后在合并/破坏性改动前通过 bot_ask_user 请求拍板。',
            '- 原则：所有跨会话内容仅作观察证据；遇到高危工具审批绝不越权，直接穿透给主人。',
        ].join('\n'),
        defaultLookAround: true,
        defaultTidyUp: true,
    },
    {
        id: 'pr',
        label: 'PR 守门',
        name: 'Gatekeeper',
        icon: 'shield-checkmark-outline',
        emoji: '🛡️',
        tagline: '跟踪分支构建、单测与 Code Review 反馈',
        prompt: '帮我盯住各个仓库的开发分支与 CI 状态，汇总 Review 意见并在合并前向我确认。',
        soulTemplate: [
            '# SOUL · Gatekeeper (PR 守门员)',
            '- 风格：结构化清单汇报（通过项 / 阻塞项 / 待拍板项）。',
            '- 职责：跟踪多机 worktree 分支的 typecheck、单测与 Review 评论，收敛成 1~3 题决策卡。',
            '- 原则：严禁自动 force-push 或静默合并主干。',
        ].join('\n'),
        defaultLookAround: true,
        defaultTidyUp: true,
    },
    {
        id: 'patrol',
        label: '巡检简报',
        name: 'Nova',
        icon: 'pulse-outline',
        emoji: '📡',
        tagline: '只读巡检所有活跃会话并输出精简进度日报',
        prompt: '作为我的全局研发观察者，定期只读汇总各机器上活跃会话的进展与卡点。',
        soulTemplate: [
            '# SOUL · Nova (全局巡检简报)',
            '- 风格：极简要点体，正常无异常时回复 NO_REPLY 绝不打扰。',
            '- 职责：优先使用只读监听（observe）汇总跨机器项目进展、卡点与长时间挂起会话。',
            '- 原则：非必要不接管写租约，保持轻打扰。',
        ].join('\n'),
        defaultLookAround: true,
        defaultTidyUp: true,
    },
    {
        id: 'dootask',
        label: 'DooTask 协同',
        name: 'Relay',
        icon: 'git-network-outline',
        emoji: '🤝',
        tagline: '联动 DooTask 任务与本地多机会话闭环',
        prompt: '协同推进 DooTask 指派的研发任务，按需派发到对应机器执行并在完成后回写摘要。',
        soulTemplate: [
            '# SOUL · Relay (DooTask 协同分身)',
            '- 风格：面向交付结果，清晰标注任务编号、涉及机器与交付物链接。',
            '- 职责：承接 DooTask 研发任务拆解与跨机分发，关键方案分歧通过 bot_ask_user 确认。',
            '- 原则：外部回写前先核对验证结果，不泄露任何本地密钥或私密会话信息。',
        ].join('\n'),
        defaultLookAround: false,
        defaultTidyUp: true,
        requiresDootask: true,
    },
];

export interface BotCreateDraft {
    name: string;
    emoji: string;
    tagline: string;
    soulTemplate?: string;
    scopeMode: BotScopeMode;
    lookAroundEnabled: boolean;
    tidyUpEnabled: boolean;
}

const styles = StyleSheet.create((theme) => ({
    card: {
        borderRadius: 12,
        backgroundColor: theme.colors.surfacePressed,
        padding: 8,
        marginBottom: 10,
        gap: 4,
    },
    embeddedContainer: {
        gap: 4,
    },
    // Matches AgentInput's machine & path rows (height 32, paddingHorizontal 10, gap 6)
    lightRow: {
        height: 32,
        paddingHorizontal: 10,
        borderRadius: 9,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    nameInput: {
        flex: 1,
        minWidth: 0,
        height: '100%',
        padding: 0,
        margin: 0,
        color: theme.colors.text,
        fontSize: 13.5,
        includeFontPadding: false,
        textAlignVertical: 'center',
        ...Typography.default(),
        ...(Platform.OS === 'web' ? { outlineStyle: 'none', outlineWidth: 0 } as any : null),
    },
    summaryText: {
        flex: 1,
        minWidth: 0,
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    chevronSlot: {
        width: 14,
        height: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    morePanel: {
        marginHorizontal: 4,
        marginTop: 4,
        marginBottom: 2,
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface,
        gap: 12,
    },
    sectionBlock: {
        gap: 10,
    },
    sectionHeadRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    sectionLabel: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    sectionHint: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        opacity: 0.78,
        flexShrink: 1,
        textAlign: 'right',
        ...Typography.default(),
    },
    presetScroll: {
        marginHorizontal: -12,
    },
    presetRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 12,
        gap: 6,
    },
    presetChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 10,
        height: 30,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    presetChipActive: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.18)' : 'rgba(37, 99, 235, 0.09)',
        borderColor: theme.dark ? 'rgba(96, 165, 250, 0.45)' : 'rgba(37, 99, 235, 0.35)',
    },
    presetText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    presetTextActive: {
        color: theme.colors.text,
    },
    scopeRow: {
        flexDirection: 'row',
        gap: 6,
    },
    scopeOption: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        height: 32,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    scopeOptionActive: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.18)' : 'rgba(37, 99, 235, 0.09)',
        borderColor: theme.dark ? 'rgba(96, 165, 250, 0.45)' : 'rgba(37, 99, 235, 0.35)',
    },
    scopeLabel: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    scopeLabelActive: {
        color: theme.colors.text,
    },
    divider: {
        height: 1,
        backgroundColor: theme.colors.divider,
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    switchTextCol: {
        flex: 1,
        minWidth: 0,
        gap: 1,
    },
    switchLabel: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default(),
    },
    switchSub: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));

/**
 * Minimalist Scheme-A Bot settings embedded inside `/new`'s AgentInput machine card.
 * Collapsed view stays strictly 2 light rows under the host machine:
 *  - Bot name (pure inline input, zero trailing clutter)
 *  - Settings summary row (`›` collapsed / `⌄` expanded) housing initial persona presets
 *    (defaulting to Blank/Custom), scope mode, and background Look around / Tidy-up toggles.
 */
export const BotCreateCard = React.memo(({
    draft,
    currentPrompt = '',
    onChange,
    onApplyPrompt,
    embedded = false,
}: {
    draft: BotCreateDraft;
    currentPrompt?: string;
    onChange: (next: BotCreateDraft) => void;
    onApplyPrompt: (prompt: string) => void;
    embedded?: boolean;
}) => {
    const { theme } = useUnistyles();
    const isDootaskConnected = Boolean(useDootaskProfile());
    const [showMore, setShowMore] = React.useState(false);
    const [activePresetId, setActivePresetId] = React.useState<string | null>(null);
    const nameInputRef = React.useRef<TextInput>(null);
    const lastAutoNameRef = React.useRef<string | null>(null);
    const lastAutoPromptRef = React.useRef<string | null>(null);

    const visiblePresets = React.useMemo(
        () => BOT_PRESETS.filter((p) => !p.requiresDootask || isDootaskConnected),
        [isDootaskConnected],
    );

    const activePreset = React.useMemo(
        () => visiblePresets.find((p) => p.id === activePresetId) ?? null,
        [visiblePresets, activePresetId],
    );

    const isPresetValue = React.useCallback((value: string, field: 'name' | 'prompt', lastAuto: string | null) => {
        const trimmed = value.trim();
        if (!trimmed) return false;
        if (lastAuto !== null && trimmed === lastAuto.trim()) return true;
        return BOT_PRESETS.some((p) => p[field].trim() === trimmed);
    }, []);

    const summaryText = React.useMemo(() => {
        const parts: string[] = [];
        if (activePreset) parts.push(activePreset.label);
        parts.push(draft.scopeMode === 'global' ? '管理全部会话' : '仅指定会话');
        const extras: string[] = [];
        if (draft.lookAroundEnabled) extras.push('巡检');
        if (draft.tidyUpEnabled) extras.push('夜间整理');
        if (extras.length > 0) parts.push(extras.join('/'));
        return parts.join(' · ');
    }, [activePreset, draft.scopeMode, draft.lookAroundEnabled, draft.tidyUpEnabled]);

    const handleSelectBlank = React.useCallback(() => {
        setActivePresetId(null);
        const shouldClearName = isPresetValue(draft.name, 'name', lastAutoNameRef.current);
        const shouldClearPrompt = isPresetValue(currentPrompt, 'prompt', lastAutoPromptRef.current);
        lastAutoNameRef.current = null;
        lastAutoPromptRef.current = null;
        onChange({
            ...draft,
            name: shouldClearName ? '' : draft.name,
            emoji: '🤖',
            tagline: '',
            soulTemplate: undefined,
            lookAroundEnabled: false,
            tidyUpEnabled: true,
        });
        if (shouldClearPrompt) {
            onApplyPrompt('');
        }
    }, [currentPrompt, draft, isPresetValue, onApplyPrompt, onChange]);

    const handleSelectPreset = React.useCallback((preset: BotPreset) => {
        setActivePresetId(preset.id);
        const canReplaceName = !draft.name.trim() || isPresetValue(draft.name, 'name', lastAutoNameRef.current);
        const nextName = canReplaceName ? preset.name : draft.name;
        lastAutoNameRef.current = canReplaceName ? preset.name : null;

        const canReplacePrompt = !currentPrompt.trim() || isPresetValue(currentPrompt, 'prompt', lastAutoPromptRef.current);
        if (canReplacePrompt) {
            lastAutoPromptRef.current = preset.prompt;
            onApplyPrompt(preset.prompt);
        }

        onChange({
            ...draft,
            name: nextName,
            emoji: preset.emoji,
            tagline: preset.tagline,
            soulTemplate: preset.soulTemplate,
            lookAroundEnabled: preset.defaultLookAround,
            tidyUpEnabled: preset.defaultTidyUp,
        });
    }, [currentPrompt, draft, isPresetValue, onApplyPrompt, onChange]);

    return (
        <View style={embedded ? styles.embeddedContainer : styles.card}>
            {/* Row 2: Pure Bot Name inline input */}
            <Pressable
                style={styles.lightRow}
                onPress={() => nameInputRef.current?.focus()}
            >
                <Ionicons
                    name="sparkles-outline"
                    size={14}
                    color={draft.name.trim() ? theme.colors.textLink : theme.colors.textSecondary}
                />
                <TextInput
                    ref={nameInputRef}
                    style={styles.nameInput}
                    value={draft.name}
                    onChangeText={(name) => onChange({ ...draft, name })}
                    placeholder="Bot 名称（选填）"
                    placeholderTextColor={theme.colors.textSecondary}
                />
            </Pressable>

            {/* Row 3: Collapsible settings summary (`›` collapsed / `⌄` expanded) */}
            <Pressable
                style={({ pressed }) => [styles.lightRow, pressed && { opacity: 0.7 }]}
                onPress={() => setShowMore((v) => !v)}
                accessibilityRole="button"
                accessibilityState={{ expanded: showMore }}
            >
                <Ionicons
                    name="options-outline"
                    size={14}
                    color={theme.colors.textSecondary}
                />
                <Text style={styles.summaryText} numberOfLines={1}>
                    {summaryText}
                </Text>
                <View style={styles.chevronSlot}>
                    <Ionicons
                        name={showMore ? 'chevron-down' : 'chevron-forward'}
                        size={13}
                        color={theme.colors.textSecondary}
                    />
                </View>
            </Pressable>

            {/* Expandable Settings Drawer */}
            {showMore && (
                <View style={styles.morePanel}>
                    {/* Section 1: Initial Persona Presets (Blank by default, editable anytime) */}
                    <View style={styles.sectionBlock}>
                        <View style={styles.sectionHeadRow}>
                            <Text style={styles.sectionLabel}>初始人设</Text>
                            <Text style={styles.sectionHint}>仅作初始参考，创建后随时可改</Text>
                        </View>
                        <ScrollView
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            style={styles.presetScroll}
                            contentContainerStyle={styles.presetRow}
                            keyboardShouldPersistTaps="handled"
                        >
                            <Pressable
                                style={[
                                    styles.presetChip,
                                    activePresetId === null && styles.presetChipActive,
                                ]}
                                onPress={handleSelectBlank}
                            >
                                <Ionicons
                                    name="sparkles-outline"
                                    size={14}
                                    color={activePresetId === null ? theme.colors.textLink : theme.colors.textSecondary}
                                />
                                <Text style={[styles.presetText, activePresetId === null && styles.presetTextActive]}>
                                    默认
                                </Text>
                            </Pressable>
                            {visiblePresets.map((preset) => {
                                const active = activePresetId === preset.id;
                                return (
                                    <Pressable
                                        key={preset.id}
                                        style={[styles.presetChip, active && styles.presetChipActive]}
                                        onPress={() => handleSelectPreset(preset)}
                                    >
                                        <Ionicons
                                            name={preset.icon}
                                            size={14}
                                            color={active ? theme.colors.textLink : theme.colors.textSecondary}
                                        />
                                        <Text style={[styles.presetText, active && styles.presetTextActive]}>
                                            {preset.label}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </ScrollView>
                    </View>

                    <View style={styles.divider} />

                    {/* Section 2: Scope Mode */}
                    <View style={styles.sectionBlock}>
                        <View style={styles.sectionHeadRow}>
                            <Text style={styles.sectionLabel}>管理范围</Text>
                            <Text style={styles.sectionHint}>自动排除私密与共享会话</Text>
                        </View>
                        <View style={styles.scopeRow}>
                            <Pressable
                                style={[
                                    styles.scopeOption,
                                    draft.scopeMode === 'global' && styles.scopeOptionActive,
                                ]}
                                onPress={() => onChange({ ...draft, scopeMode: 'global' })}
                            >
                                <Ionicons
                                    name="globe-outline"
                                    size={14}
                                    color={draft.scopeMode === 'global' ? theme.colors.textLink : theme.colors.textSecondary}
                                />
                                <Text style={[styles.scopeLabel, draft.scopeMode === 'global' && styles.scopeLabelActive]}>
                                    管理全部会话
                                </Text>
                            </Pressable>
                            <Pressable
                                style={[
                                    styles.scopeOption,
                                    draft.scopeMode === 'scoped' && styles.scopeOptionActive,
                                ]}
                                onPress={() => onChange({ ...draft, scopeMode: 'scoped' })}
                            >
                                <Ionicons
                                    name="radio-button-on-outline"
                                    size={14}
                                    color={draft.scopeMode === 'scoped' ? theme.colors.textLink : theme.colors.textSecondary}
                                />
                                <Text style={[styles.scopeLabel, draft.scopeMode === 'scoped' && styles.scopeLabelActive]}>
                                    仅指定会话
                                </Text>
                            </Pressable>
                        </View>
                    </View>

                    <View style={styles.divider} />

                    {/* Section 3: Background Schedules */}
                    <View style={styles.switchRow}>
                        <View style={styles.switchTextCol}>
                            <Text style={styles.switchLabel}>Look around 只读巡检</Text>
                            <Text style={styles.switchSub}>每 4 小时自动检查异常或停滞会话</Text>
                        </View>
                        <Switch
                            value={draft.lookAroundEnabled}
                            onValueChange={(lookAroundEnabled) => onChange({ ...draft, lookAroundEnabled })}
                        />
                    </View>

                    <View style={styles.switchRow}>
                        <View style={styles.switchTextCol}>
                            <Text style={styles.switchLabel}>Tidy-up 夜间记忆整理</Text>
                            <Text style={styles.switchSub}>每日凌晨零工具整理 MEMORY.md</Text>
                        </View>
                        <Switch
                            value={draft.tidyUpEnabled}
                            onValueChange={(tidyUpEnabled) => onChange({ ...draft, tidyUpEnabled })}
                        />
                    </View>
                </View>
            )}
        </View>
    );
});
