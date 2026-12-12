import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { BottomSheetModal } from '@gorhom/bottom-sheet';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { NativeMenu } from '@/components/NativeMenu';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { DatePickerPopover } from '@/components/dootask/DatePickerPopover';
import { DatePickerSheet } from '@/components/dootask/DatePickerSheet';
import { t } from '@/text';
import type {
    ScheduleSpec,
    ScheduledTaskNotifyPolicy,
    ScheduledTaskOfflinePolicy,
    ScheduledTaskOverlapPolicy,
    ScheduledTaskSessionMode,
} from 'happy-wire';
import { formatNextRunPreview } from './scheduleDisplay';
import { ScheduleTimePicker } from './ScheduleTimePicker';

export type ScheduleBarTab = 'weekdays' | 'daily' | 'weekly' | 'interval' | 'once' | 'cron';

export interface SchedulePolicyDraft {
    sessionMode: ScheduledTaskSessionMode;
    offlinePolicy: ScheduledTaskOfflinePolicy;
    overlapPolicy: ScheduledTaskOverlapPolicy;
    notifyPolicy: ScheduledTaskNotifyPolicy;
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

    const selectedHour = 'hour' in spec ? spec.hour : 9;
    const selectedMinute = 'minute' in spec ? spec.minute : 0;
    const formattedTime = `${pad2(selectedHour)}:${pad2(selectedMinute)}`;
    const [timePickerVisible, setTimePickerVisible] = React.useState(false);
    const [oncePickerVisible, setOncePickerVisible] = React.useState(false);
    const [onceMinDate, setOnceMinDate] = React.useState(() => new Date());
    const onceSheetRef = React.useRef<BottomSheetModal>(null);
    const [showPolicies, setShowPolicies] = React.useState(false);
    const [openPolicyMenu, setOpenPolicyMenu] = React.useState<'sessionMode' | 'notifyPolicy' | 'offlinePolicy' | null>(null);

    const sessionModeItems = React.useMemo<ActionMenuItem[]>(() => [
        {
            label: t('scheduledTasks.sessionModeNew'),
            selected: policies.sessionMode === 'new',
            onPress: () => onPoliciesChange({ ...policies, sessionMode: 'new' }),
        },
        {
            label: t('scheduledTasks.sessionModeNewArchive'),
            selected: policies.sessionMode === 'new_archive',
            onPress: () => onPoliciesChange({ ...policies, sessionMode: 'new_archive' }),
        },
        {
            label: t('scheduledTasks.sessionModeReuse'),
            selected: policies.sessionMode === 'reuse',
            onPress: () => onPoliciesChange({ ...policies, sessionMode: 'reuse' }),
        },
    ], [onPoliciesChange, policies]);

    const notifyPolicyItems = React.useMemo<ActionMenuItem[]>(() => [
        {
            label: t('scheduledTasks.notifyOnError'),
            selected: policies.notifyPolicy === 'on_error',
            onPress: () => onPoliciesChange({ ...policies, notifyPolicy: 'on_error' }),
        },
        {
            label: t('scheduledTasks.notifyAlways'),
            selected: policies.notifyPolicy === 'always',
            onPress: () => onPoliciesChange({ ...policies, notifyPolicy: 'always' }),
        },
        {
            label: t('scheduledTasks.notifyNever'),
            selected: policies.notifyPolicy === 'never',
            onPress: () => onPoliciesChange({ ...policies, notifyPolicy: 'never' }),
        },
    ], [onPoliciesChange, policies]);

    const offlinePolicyItems = React.useMemo<ActionMenuItem[]>(() => [
        {
            label: t('scheduledTasks.offlineCatchUp'),
            selected: policies.offlinePolicy === 'catch_up',
            onPress: () => onPoliciesChange({ ...policies, offlinePolicy: 'catch_up' }),
        },
        {
            label: t('scheduledTasks.offlineSkip'),
            selected: policies.offlinePolicy === 'skip',
            onPress: () => onPoliciesChange({ ...policies, offlinePolicy: 'skip' }),
        },
    ], [onPoliciesChange, policies]);

    const activePolicyModal = React.useMemo(() => {
        switch (openPolicyMenu) {
            case 'sessionMode':
                return { title: t('scheduledTasks.sessionMode'), items: sessionModeItems };
            case 'notifyPolicy':
                return { title: t('scheduledTasks.notifyPolicy'), items: notifyPolicyItems };
            case 'offlinePolicy':
                return { title: t('scheduledTasks.offlinePolicy'), items: offlinePolicyItems };
            default:
                return null;
        }
    }, [notifyPolicyItems, offlinePolicyItems, openPolicyMenu, sessionModeItems]);

    const closePolicyMenu = React.useCallback(() => setOpenPolicyMenu(null), []);

    const onceDate = React.useMemo(() => {
        if (spec.kind === 'once') {
            const parsed = new Date(spec.runAt);
            if (!Number.isNaN(parsed.getTime())) return parsed;
        }
        return new Date(tomorrowAtNineIso());
    }, [spec]);

    const nextPreview = React.useMemo(() => formatNextRunPreview(spec, timezone), [spec, timezone]);

    const selectTab = (tab: ScheduleBarTab) => {
        setTimePickerVisible(false);
        setOncePickerVisible(false);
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

    const handleTimeSelect = React.useCallback((h: number, m: number) => {
        if (spec.kind === 'daily') {
            onSpecChange({ ...spec, hour: h, minute: m });
        } else if (spec.kind === 'weekly') {
            onSpecChange({ ...spec, hour: h, minute: m });
        }
    }, [spec, onSpecChange]);

    const handleOnceDateChange = React.useCallback((nextDate: Date) => {
        const clean = new Date(nextDate);
        clean.setSeconds(0, 0);
        onSpecChange({ kind: 'once', runAt: clean.toISOString() });
    }, [onSpecChange]);

    const openOncePicker = React.useCallback(() => {
        setOnceMinDate(new Date());
        if (Platform.OS === 'web') {
            setOncePickerVisible((v) => !v);
        } else {
            onceSheetRef.current?.present();
        }
    }, []);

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
                        <View style={styles.pickerAnchor}>
                            <Pressable
                                onPress={() => setTimePickerVisible((v) => !v)}
                                accessibilityRole="button"
                                accessibilityLabel={t('scheduledTasks.selectTime')}
                                style={({ pressed }) => [
                                    styles.timeButton,
                                    (pressed || timePickerVisible) && styles.timeButtonActive,
                                ]}
                            >
                                <Text style={styles.timeButtonText}>{formattedTime}</Text>
                            </Pressable>
                            <ScheduleTimePicker
                                visible={timePickerVisible}
                                hour={selectedHour}
                                minute={selectedMinute}
                                onChange={handleTimeSelect}
                                onClose={() => setTimePickerVisible(false)}
                            />
                        </View>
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
                            <View style={styles.pickerAnchor}>
                                <Pressable
                                    onPress={() => setTimePickerVisible((v) => !v)}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('scheduledTasks.selectTime')}
                                    style={({ pressed }) => [
                                        styles.timeButton,
                                        (pressed || timePickerVisible) && styles.timeButtonActive,
                                    ]}
                                >
                                    <Text style={styles.timeButtonText}>{formattedTime}</Text>
                                </Pressable>
                                <ScheduleTimePicker
                                    visible={timePickerVisible}
                                    hour={selectedHour}
                                    minute={selectedMinute}
                                    onChange={handleTimeSelect}
                                    onClose={() => setTimePickerVisible(false)}
                                />
                            </View>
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
                                    setOncePickerVisible(false);
                                    onSpecChange({ kind: 'once', runAt: defaultOnceIso(1) });
                                }}
                                style={styles.quickChip}
                            >
                                <Text style={styles.quickChipText}>{t('scheduledTasks.inOneHour')}</Text>
                            </Pressable>
                            <Pressable
                                onPress={() => {
                                    setOncePickerVisible(false);
                                    onSpecChange({ kind: 'once', runAt: tomorrowAtNineIso() });
                                }}
                                style={styles.quickChip}
                            >
                                <Text style={styles.quickChipText}>{t('scheduledTasks.tomorrowMorning')}</Text>
                            </Pressable>
                            <View style={styles.pickerAnchor}>
                                <Pressable
                                    onPress={openOncePicker}
                                    accessibilityRole="button"
                                    accessibilityLabel={t('scheduledTasks.selectTime')}
                                    style={({ pressed }) => [
                                        styles.timeButton,
                                        styles.onceButton,
                                        (pressed || oncePickerVisible) && styles.timeButtonActive,
                                    ]}
                                >
                                    <Text style={styles.timeButtonText}>
                                        {formatLocalInput(onceDate.toISOString())}
                                    </Text>
                                </Pressable>
                                {Platform.OS === 'web' ? (
                                    <DatePickerPopover
                                        visible={oncePickerVisible}
                                        onClose={() => setOncePickerVisible(false)}
                                        date={onceDate}
                                        minDate={onceMinDate}
                                        timePicker
                                        onChange={handleOnceDateChange}
                                    />
                                ) : (
                                    <DatePickerSheet
                                        ref={onceSheetRef}
                                        date={onceDate}
                                        minDate={onceMinDate}
                                        timePicker
                                        title={t('scheduledTasks.selectTime')}
                                        onChange={handleOnceDateChange}
                                    />
                                )}
                            </View>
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
                        <Text style={styles.policyLabel}>{t('scheduledTasks.sessionMode')}</Text>
                        <NativeMenu
                            items={sessionModeItems}
                            style={styles.policySelectTrigger}
                            onFallbackOpen={() => setOpenPolicyMenu('sessionMode')}
                        >
                            <Text style={styles.policySelectText} numberOfLines={1}>
                                {policies.sessionMode === 'new'
                                    ? t('scheduledTasks.sessionModeNew')
                                    : policies.sessionMode === 'new_archive'
                                        ? t('scheduledTasks.sessionModeNewArchive')
                                        : t('scheduledTasks.sessionModeReuse')}
                            </Text>
                            <Ionicons name="chevron-down" size={14} color={theme.colors.textSecondary} />
                        </NativeMenu>
                    </View>
                    <View style={styles.policyRow}>
                        <Text style={styles.policyLabel}>{t('scheduledTasks.notifyPolicy')}</Text>
                        <NativeMenu
                            items={notifyPolicyItems}
                            style={styles.policySelectTrigger}
                            onFallbackOpen={() => setOpenPolicyMenu('notifyPolicy')}
                        >
                            <Text style={styles.policySelectText} numberOfLines={1}>
                                {policies.notifyPolicy === 'always'
                                    ? t('scheduledTasks.notifyAlways')
                                    : policies.notifyPolicy === 'never'
                                        ? t('scheduledTasks.notifyNever')
                                        : t('scheduledTasks.notifyOnError')}
                            </Text>
                            <Ionicons name="chevron-down" size={14} color={theme.colors.textSecondary} />
                        </NativeMenu>
                    </View>
                    <View style={[styles.policyRow, styles.policyRowLast]}>
                        <Text style={styles.policyLabel}>{t('scheduledTasks.offlinePolicy')}</Text>
                        <NativeMenu
                            items={offlinePolicyItems}
                            style={styles.policySelectTrigger}
                            onFallbackOpen={() => setOpenPolicyMenu('offlinePolicy')}
                        >
                            <Text style={styles.policySelectText} numberOfLines={1}>
                                {policies.offlinePolicy === 'catch_up'
                                    ? t('scheduledTasks.offlineCatchUp')
                                    : t('scheduledTasks.offlineSkip')}
                            </Text>
                            <Ionicons name="chevron-down" size={14} color={theme.colors.textSecondary} />
                        </NativeMenu>
                    </View>
                </View>
            )}

            <ActionMenuModal
                visible={activePolicyModal !== null}
                title={activePolicyModal?.title}
                items={activePolicyModal?.items ?? []}
                onClose={closePolicyMenu}
            />
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    card: {
        position: 'relative',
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
        position: 'relative',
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
        minHeight: 32,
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
        minWidth: 32,
        height: 32,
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
    pickerAnchor: {
        position: 'relative',
        zIndex: 20,
    },
    timeButton: {
        backgroundColor: theme.colors.surface,
        borderRadius: 9,
        paddingHorizontal: 12,
        height: 32,
        minWidth: 74,
        alignItems: 'center',
        justifyContent: 'center',
    },
    timeButtonActive: {
        opacity: 0.85,
    },
    timeButtonText: {
        color: theme.colors.text,
        fontSize: 13.5,
        textAlign: 'center',
        ...Typography.mono(),
    },
    onceButton: {
        minWidth: 152,
    },
    timeInput: {
        backgroundColor: theme.colors.surface,
        color: theme.colors.text,
        borderRadius: 9,
        paddingHorizontal: 12,
        paddingVertical: 0,
        height: 32,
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
    cronInput: {
        minWidth: 158,
    },
    quickChip: {
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 12,
        height: 32,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
    },
    quickChipText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default(),
    },
    policySelectTrigger: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 12,
        height: 32,
        borderRadius: 9,
        maxWidth: '62%',
        flexShrink: 1,
    },
    policySelectText: {
        fontSize: 13,
        color: theme.colors.text,
        flexShrink: 1,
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
        flexShrink: 1,
        ...Typography.default(),
    },
}));
