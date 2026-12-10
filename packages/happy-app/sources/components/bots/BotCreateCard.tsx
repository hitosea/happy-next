import React from 'react';
import { Pressable, Switch, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import type { BotScopeMode } from 'happy-wire';

export interface BotPreset {
    id: string;
    label: string;
    name: string;
    emoji: string;
    tagline: string;
    prompt: string;
    soulTemplate: string;
    defaultLookAround: boolean;
    defaultTidyUp: boolean;
}

export const BOT_PRESETS: readonly BotPreset[] = [
    {
        id: 'bugfix',
        label: 'Bug 排查',
        name: 'Scout',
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
        borderRadius: 14,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        padding: 14,
        marginBottom: 10,
        gap: 12,
    },
    topRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    badge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    badgeText: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    hint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    inputRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    nameInput: {
        flex: 1,
        height: 36,
        borderRadius: 9,
        paddingHorizontal: 11,
        backgroundColor: theme.colors.input.background,
        color: theme.colors.text,
        fontSize: 14,
        ...Typography.default(),
    },
    presetRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    presetChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        height: 28,
        borderRadius: 14,
        backgroundColor: theme.colors.input.background,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    presetChipActive: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.2)' : 'rgba(37, 99, 235, 0.1)',
        borderColor: theme.dark ? 'rgba(96, 165, 250, 0.45)' : 'rgba(37, 99, 235, 0.35)',
    },
    presetText: {
        fontSize: 12.5,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    scopeRow: {
        flexDirection: 'row',
        gap: 8,
    },
    scopeOption: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        height: 34,
        borderRadius: 9,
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
    moreToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 2,
    },
    moreToggleText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    moreBody: {
        gap: 8,
        paddingTop: 4,
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    switchLabel: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default(),
    },
}));

/**
 * Compact Bot creation card shown inside `/new` when `sessionType === 'bot'`.
 * No mandatory directory picker — account-level Bots can supervise sessions across all machines.
 */
export const BotCreateCard = React.memo(({
    draft,
    onChange,
    onApplyPrompt,
}: {
    draft: BotCreateDraft;
    onChange: (next: BotCreateDraft) => void;
    onApplyPrompt: (prompt: string) => void;
}) => {
    const { theme } = useUnistyles();
    const [showMore, setShowMore] = React.useState(false);
    const [activePresetId, setActivePresetId] = React.useState<string | null>(null);

    return (
        <View style={styles.card}>
            <View style={styles.topRow}>
                <View style={styles.badge}>
                    <Ionicons name="sparkles" size={15} color={theme.colors.textLink} />
                    <Text style={styles.badgeText}>账号级 Bot（数字分身）</Text>
                </View>
                <Text style={styles.hint}>无需绑定目录 · 可随时迁移宿主机</Text>
            </View>

            <View style={styles.inputRow}>
                <TextInput
                    style={styles.nameInput}
                    value={draft.name}
                    onChangeText={(name) => onChange({ ...draft, name })}
                    placeholder="Bot 名称（选填，例如 Scout / 研发管家）"
                    placeholderTextColor={theme.colors.textSecondary}
                />
            </View>

            <View style={styles.presetRow}>
                {BOT_PRESETS.map((preset) => {
                    const active = activePresetId === preset.id;
                    return (
                        <Pressable
                            key={preset.id}
                            style={[styles.presetChip, active && styles.presetChipActive]}
                            onPress={() => {
                                setActivePresetId(preset.id);
                                onChange({
                                    ...draft,
                                    name: draft.name.trim() ? draft.name : preset.name,
                                    emoji: preset.emoji,
                                    tagline: preset.tagline,
                                    soulTemplate: preset.soulTemplate,
                                    lookAroundEnabled: preset.defaultLookAround,
                                    tidyUpEnabled: preset.defaultTidyUp,
                                });
                                onApplyPrompt(preset.prompt);
                            }}
                        >
                            <Text style={{ fontSize: 12 }}>{preset.emoji}</Text>
                            <Text style={styles.presetText}>{preset.label}</Text>
                        </Pressable>
                    );
                })}
            </View>

            <View style={styles.scopeRow}>
                <Pressable
                    style={[styles.scopeOption, draft.scopeMode === 'global' && styles.scopeOptionActive]}
                    onPress={() => onChange({ ...draft, scopeMode: 'global' })}
                >
                    <Ionicons
                        name="globe-outline"
                        size={14}
                        color={draft.scopeMode === 'global' ? theme.colors.textLink : theme.colors.textSecondary}
                    />
                    <Text style={[styles.scopeLabel, draft.scopeMode === 'global' && styles.scopeLabelActive]}>
                        全部非私密会话
                    </Text>
                </Pressable>
                <Pressable
                    style={[styles.scopeOption, draft.scopeMode === 'scoped' && styles.scopeOptionActive]}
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

            <Pressable style={styles.moreToggle} onPress={() => setShowMore((v) => !v)}>
                <Text style={styles.moreToggleText}>更多设置（定时巡检 / 夜间记忆整理）</Text>
                <Ionicons
                    name={showMore ? 'chevron-up' : 'chevron-down'}
                    size={14}
                    color={theme.colors.textSecondary}
                />
            </Pressable>

            {showMore && (
                <View style={styles.moreBody}>
                    <View style={styles.switchRow}>
                        <Text style={styles.switchLabel}>开启 Look around 只读巡检（每 4 小时）</Text>
                        <Switch
                            value={draft.lookAroundEnabled}
                            onValueChange={(lookAroundEnabled) => onChange({ ...draft, lookAroundEnabled })}
                        />
                    </View>
                    <View style={styles.switchRow}>
                        <Text style={styles.switchLabel}>开启 Tidy-up 夜间记忆整理（零工具）</Text>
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
