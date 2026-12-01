import * as React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { Switch } from '@/components/Switch';
import { t } from '@/text';
import type {
    ScheduleSpec,
    ScheduledTaskOfflinePolicy,
    ScheduledTaskOverlapPolicy,
    ScheduledTaskSessionMode,
} from 'happy-wire';
import { formatNextRunPreview } from './scheduleDisplay';

export type ScheduleBarTab = 'weekdays' | 'daily' | 'weekly' | 'interval' | 'once' | 'cron';

export interface SchedulePolicyDraft {
    sessionMode: ScheduledTaskSessionMode;
    offlinePolicy: ScheduledTaskOfflinePolicy;
    overlapPolicy: ScheduledTaskOverlapPolicy;
    hideFromMainList: boolean;
}

export interface ScheduleRuleBarProps {
    spec: ScheduleSpec;
    timezone: string;
    policies: SchedulePolicyDraft;
    onSpecChange: (next: ScheduleSpec) => void;
    onPoliciesChange: (next: SchedulePolicyDraft) => void;
}

const INTERVAL_PRESETS = [30, 60, 120, 240, 360, 720] as const;
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_LABEL_KEYS = [
    'scheduledTasks.weekdays.sunShort',
    'scheduledTasks.weekdays.monShort',
    'scheduledTasks.weekdays.tueShort',
    'scheduledTasks.weekdays.wedShort',
    'scheduledTasks.weekdays.thuShort',
    'scheduledTasks.weekdays.friShort',
    'scheduledTasks.weekdays.satShort',
] as const;

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function activeTabFor(spec: ScheduleSpec): ScheduleBarTab {
    if (spec.kind === 'daily') return spec.weekdaysOnly ? 'weekdays' : 'daily';
    if (spec.kind === 'monthly') return 'cron';
    return spec.kind;
}

function defaultOnceIso(hoursAhead: number): string {
    const d = new Date(Date.now() + hoursAhead * 3600_000);
    d.setSeconds(0, 0);
    return d.toISOString();
}

function tomorrowAtNineIso(): string {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
}

function formatLocalInput(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function parseLocalInput(text: string): string | null {
    const match = text.trim().match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (!match) return null;
    const [, y, m, d, hh, mm] = match;
    const date = new Date(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), 0, 0);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString();
}

export const ScheduleRuleBar = React.memo(function ScheduleRuleBar({
    spec,
    timezone,
    policies,
    onSpecChange,
    onPoliciesChange,
}: ScheduleRuleBarProps) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const activeTab = activeTabFor(spec);

    const initialHour = 'hour' in spec ? spec.hour : 9;
    const initialMinute = 'minute' in spec ? spec.minute : 0;
    const [timeText, setTimeText] = React.useState(`${pad2(initialHour)}:${pad2(initialMinute)}`);
    const [onceText, setOnceText] = React.useState(
        spec.kind === 'once' ? formatLocalInput(spec.runAt) : formatLocalInput(tomorrowAtNineIso()),
    );
    const [showPolicies, setShowPolicies] = React.useState(false);

    React.useEffect(() => {
        if ('hour' in spec && 'minute' in spec) {
            const formatted = `${pad2(spec.hour)}:${pad2(spec.minute)}`;
            setTimeText((prev) => (prev === formatted ? prev : formatted));
        }
        if (spec.kind === 'once') {
            setOnceText(formatLocalInput(spec.runAt));
        }
    }, [spec]);

    const nextPreview = React.useMemo(() => formatNextRunPreview(spec, timezone), [spec, timezone]);

    const selectTab = (tab: ScheduleBarTab) => {
        const hour = 'hour' in spec ? spec.hour : 9;
        const minute = 'minute' in spec ? spec.minute : 0;
        switch (tab) {
            case 'weekdays':
                onSpecChange({ kind: 'daily', hour, minute, weekdaysOnly: true });
                break;
            case 'daily':
                onSpecChange({ kind: 'daily', hour, minute, weekdaysOnly: false });
                break;
            case 'weekly':
                onSpecChange({
                    kind: 'weekly',
                    daysOfWeek: spec.kind === 'weekly' ? spec.daysOfWeek : [1, 3, 5],
                    hour,
                    minute,
                });
                break;
            case 'interval':
                onSpecChange({
                    kind: 'interval',
                    everyMinutes: spec.kind === 'interval' ? spec.everyMinutes : 120,
                });
                break;
            case 'once': {
                const iso = spec.kind === 'once' ? spec.runAt : tomorrowAtNineIso();
                setOnceText(formatLocalInput(iso));
                onSpecChange({ kind: 'once', runAt: iso });
                break;
            }
            case 'cron':
                onSpecChange({
                    kind: 'cron',
                    expression: spec.kind === 'cron' ? spec.expression : `${minute} ${hour} * * 1-5`,
                });
                break;
        }
    };

    const handleTimeChange = (value: string) => {
        setTimeText(value);
        const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
        if (!match) return;
        const h = Number(match[1]);
        const m = Number(match[2]);
        if (h < 0 || h > 23 || m < 0 || m > 59) return;
        if (spec.kind === 'daily') {
            onSpecChange({ ...spec, hour: h, minute: m });
        } else if (spec.kind === 'weekly') {
            onSpecChange({ ...spec, hour: h, minute: m });
        }
    };

    const toggleWeekday = (day: number) => {
        if (spec.kind !== 'weekly') return;
        const has = spec.daysOfWeek.includes(day);
        if (has && spec.daysOfWeek.length === 1) return;
        const nextDays = has
            ? spec.daysOfWeek.filter((d) => d !== day)
            : [...spec.daysOfWeek, day].sort((a, b) => a - b);
        onSpecChange({ ...spec, daysOfWeek: nextDays });
    };

    const tabs: Array<{ key: ScheduleBarTab; label: string }> = [
        { key: 'weekdays', label: t('scheduledTasks.modeWeekdays') },
        { key: 'daily', label: t('scheduledTasks.modeDaily') },
        { key: 'weekly', label: t('scheduledTasks.modeWeekly') },
        { key: 'interval', label: t('scheduledTasks.modeInterval') },
        { key: 'once', label: t('scheduledTasks.modeOnce') },
        { key: 'cron', label: 'Cron' },
    ];

    return (
        <View style={styles.card}>
            {/* Top row: mode pills + compact policy toggle */}
            <View style={styles.topRow}>
                <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={styles.pillsRow}
                >
                    {tabs.map((tab) => {
                        const active = activeTab === tab.key;
                        return (
                            <Pressable
                                key={tab.key}
                                onPress={() => selectTab(tab.key)}
                                style={[styles.pill, active && styles.pillActive]}
                            >
                                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                                    {tab.label}
                                </Text>
                            </Pressable>
                        );
                    })}
                </ScrollView>
                <Pressable
                    onPress={() => setShowPolicies((v) => !v)}
                    hitSlop={6}
                    style={[styles.policyToggle, showPolicies && styles.pillActive]}
                >
                    <Ionicons
                        name="options-outline"
                        size={15}
                        color={showPolicies ? theme.colors.text : theme.colors.textSecondary}
                    />
                </Pressable>
            </View>

            {/* Detail row: inline time controls + live next run preview */}
            <View style={styles.detailRow}>
                <View style={styles.controlsWrap}>
                    {(activeTab === 'weekdays' || activeTab === 'daily') && (
                        <TextInput
                            value={timeText}
                            onChangeText={handleTimeChange}
                            placeholder="09:00"
                            placeholderTextColor={theme.colors.textSecondary}
                            maxLength={5}
                            style={styles.timeInput}
                        />
                    )}

                    {activeTab === 'weekly' && spec.kind === 'weekly' && (
                        <View style={styles.weeklyWrap}>
                            <View style={styles.daysRow}>
                                {WEEKDAY_ORDER.map((day) => {
                                    const selected = spec.daysOfWeek.includes(day);
                                    return (
                                        <Pressable
                                            key={day}
                                            onPress={() => toggleWeekday(day)}
                                            style={[styles.dayChip, selected && styles.dayChipActive]}
                                        >
                                            <Text style={[styles.dayChipText, selected && styles.dayChipTextActive]}>
                                                {t(WEEKDAY_LABEL_KEYS[day])}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>
                            <TextInput
                                value={timeText}
                                onChangeText={handleTimeChange}
                                placeholder="09:00"
                                placeholderTextColor={theme.colors.textSecondary}
                                maxLength={5}
                                style={styles.timeInput}
                            />
                        </View>
                    )}

                    {activeTab === 'interval' && spec.kind === 'interval' && (
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.pillsRow}>
                            {INTERVAL_PRESETS.map((mins) => {
                                const selected = spec.everyMinutes === mins;
                                const label = mins >= 60 ? `${mins / 60}h` : `${mins}m`;
                                return (
                                    <Pressable
                                        key={mins}
                                        onPress={() => onSpecChange({ kind: 'interval', everyMinutes: mins })}
                                        style={[styles.dayChip, styles.intervalChip, selected && styles.dayChipActive]}
                                    >
                                        <Text style={[styles.dayChipText, selected && styles.dayChipTextActive]}>
                                            {label}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </ScrollView>
                    )}

                    {activeTab === 'once' && (
                        <View style={styles.onceWrap}>
                            <Pressable
                                onPress={() => {
                                    const iso = defaultOnceIso(1);
                                    setOnceText(formatLocalInput(iso));
                                    onSpecChange({ kind: 'once', runAt: iso });
                                }}
                                style={styles.quickChip}
                            >
                                <Text style={styles.quickChipText}>{t('scheduledTasks.inOneHour')}</Text>
                            </Pressable>
                            <Pressable
                                onPress={() => {
                                    const iso = tomorrowAtNineIso();
                                    setOnceText(formatLocalInput(iso));
                                    onSpecChange({ kind: 'once', runAt: iso });
                                }}
                                style={styles.quickChip}
                            >
                                <Text style={styles.quickChipText}>{t('scheduledTasks.tomorrowMorning')}</Text>
                            </Pressable>
                            <TextInput
                                value={onceText}
                                onChangeText={(val) => {
                                    setOnceText(val);
                                    const iso = parseLocalInput(val);
                                    if (iso) onSpecChange({ kind: 'once', runAt: iso });
                                }}
                                placeholder="YYYY-MM-DD HH:mm"
                                placeholderTextColor={theme.colors.textSecondary}
                                style={[styles.timeInput, styles.onceInput]}
                            />
                        </View>
                    )}

                    {activeTab === 'cron' && spec.kind === 'cron' && (
                        <TextInput
                            value={spec.expression}
                            onChangeText={(expr) => onSpecChange({ kind: 'cron', expression: expr })}
                            placeholder="0 9 * * 1-5"
                            placeholderTextColor={theme.colors.textSecondary}
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={[styles.timeInput, styles.cronInput]}
                        />
                    )}
                </View>

                <Text style={styles.nextText} numberOfLines={1}>
                    {t('scheduledTasks.nextRunShort', { time: nextPreview })}
                </Text>
            </View>

            {/* Collapsible compact policies */}
            {showPolicies && (
                <View style={styles.policiesBox}>
                    <View style={styles.policyRow}>
                        <Text style={styles.policyLabel}>{t('scheduledTasks.offlinePolicy')}</Text>
                        <Pressable
                            onPress={() => onPoliciesChange({
                                ...policies,
                                offlinePolicy: policies.offlinePolicy === 'catch_up' ? 'skip' : 'catch_up',
                            })}
                            style={styles.quickChip}
                        >
                            <Text style={styles.quickChipText}>
                                {policies.offlinePolicy === 'catch_up'
                                    ? t('scheduledTasks.offlineCatchUp')
                                    : t('scheduledTasks.offlineSkip')}
                            </Text>
                        </Pressable>
                    </View>
                    <View style={styles.policyRow}>
                        <Text style={styles.policyLabel}>{t('scheduledTasks.sessionMode')}</Text>
                        <Pressable
                            onPress={() => onPoliciesChange({
                                ...policies,
                                sessionMode: policies.sessionMode === 'new' ? 'reuse' : 'new',
                            })}
                            style={styles.quickChip}
                        >
                            <Text style={styles.quickChipText}>
                                {policies.sessionMode === 'new'
                                    ? t('scheduledTasks.sessionModeNew')
                                    : t('scheduledTasks.sessionModeReuse')}
                            </Text>
                        </Pressable>
                    </View>
                    <View style={[styles.policyRow, styles.policyRowLast]}>
                        <Text style={styles.policyLabel}>{t('scheduledTasks.hideFromMainList')}</Text>
                        <Switch
                            value={policies.hideFromMainList}
                            onValueChange={(val) => onPoliciesChange({ ...policies, hideFromMainList: val })}
                        />
                    </View>
                </View>
            )}
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    card: {
        backgroundColor: theme.colors.surfacePressed,
        borderRadius: 16,
        paddingHorizontal: 14,
        paddingVertical: 12,
        marginBottom: 12,
    },
    topRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    pillsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    pill: {
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 9,
    },
    pillActive: {
        backgroundColor: theme.colors.surface,
    },
    pillText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    pillTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    policyToggle: {
        width: 32,
        height: 32,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
    },
    detailRow: {
        marginTop: 12,
        paddingTop: 12,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.floatingOverlay.divider,
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    controlsWrap: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 1,
    },
    weeklyWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
    },
    daysRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    dayChip: {
        minWidth: 30,
        height: 30,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
    },
    intervalChip: {
        minWidth: 38,
    },
    dayChipActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    dayChipText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    dayChipTextActive: {
        color: theme.colors.button.primary.tint,
    },
    timeInput: {
        backgroundColor: theme.colors.surface,
        color: theme.colors.text,
        borderRadius: 9,
        paddingHorizontal: 12,
        paddingVertical: 7,
        fontSize: 13.5,
        minWidth: 74,
        ...Typography.mono(),
    },
    onceWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
    },
    onceInput: {
        minWidth: 152,
    },
    cronInput: {
        minWidth: 158,
    },
    quickChip: {
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 9,
    },
    quickChipText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default(),
    },
    nextText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    policiesBox: {
        marginTop: 12,
        gap: 12,
    },
    policyRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 36,
        gap: 12,
    },
    policyRowLast: {
        paddingBottom: 2,
    },
    policyLabel: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
