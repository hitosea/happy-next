import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import DateTimePicker, { type DateType } from 'react-native-ui-datepicker';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { IosWheelTimePicker } from '@/components/IosWheelPicker';
import { Typography } from '@/constants/Typography';
import { getCurrentLanguage, t } from '@/text';

const LOCALE_MAP: Record<string, string> = {
    'zh-Hans': 'zh-cn',
    'zh-Hant': 'zh-tw',
};

function getDayjsLocale(): string {
    const lang = getCurrentLanguage();
    return LOCALE_MAP[lang] ?? lang;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function earliestOf(minDate?: Date): Date | null {
    if (!minDate) return null;
    const earliest = new Date(minDate);
    if (earliest.getSeconds() > 0 || earliest.getMilliseconds() > 0) {
        earliest.setSeconds(0, 0);
        earliest.setMinutes(earliest.getMinutes() + 1);
    }
    return earliest;
}

const isSameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export interface DatePickerProps {
    date: Date;
    onChange: (date: Date) => void;
    minDate?: Date;
    maxDate?: Date;
    timePicker?: boolean;
}

/**
 * Native date + time picker modelled after Apple's iOS Calendar / Reminders inline picker:
 * - Date view: clean calendar on top, hairline divider, and a native "Time  [09:00]" row below.
 * - Time view: collapses the calendar into a top "Date  [2026-12-03]" row, followed by an
 *   active "Time  [09:00]" row (accent text) and the 216pt circular iOS wheel picker.
 */
export const DatePicker = React.memo(function DatePicker({ date, onChange, minDate, maxDate, timePicker = true }: DatePickerProps) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const locale = getDayjsLocale();
    const [mode, setMode] = React.useState<'date' | 'time'>('date');
    const [lockedHeight, setLockedHeight] = React.useState<number | undefined>(undefined);
    const earliest = earliestOf(minDate);

    const commit = React.useCallback((next: Date) => {
        let clamped = earliest && next < earliest ? new Date(earliest) : next;
        if (maxDate && clamped > maxDate) {
            clamped = new Date(maxDate);
        }
        onChange(clamped);
    }, [onChange, earliest?.getTime(), maxDate?.getTime()]);

    const handleCalendarChange = React.useCallback(({ date: d }: { date: DateType }) => {
        const picked = d instanceof Date ? d : d ? new Date(d as string | number) : null;
        if (!picked || Number.isNaN(picked.getTime())) return;
        const next = new Date(picked);
        next.setHours(date.getHours(), date.getMinutes(), 0, 0);
        commit(next);
    }, [date, commit]);

    const handleTimeChange = React.useCallback((hour: number, minute: number) => {
        const next = new Date(date);
        next.setHours(hour, minute, 0, 0);
        commit(next);
    }, [date, commit]);

    const onEarliestDay = earliest !== null && isSameDay(date, earliest);
    const isHourDisabled = React.useCallback(
        (hour: number) => onEarliestDay && hour < earliest!.getHours(),
        [onEarliestDay, earliest?.getTime()],
    );
    const isMinuteDisabled = React.useCallback(
        (minute: number) => onEarliestDay && date.getHours() === earliest!.getHours() && minute < earliest!.getMinutes(),
        [onEarliestDay, date, earliest?.getTime()],
    );

    const dateLabel = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    const timeLabel = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    const chipBg = theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(118, 118, 128, 0.12)';

    if (mode === 'time' && timePicker) {
        return (
            <View style={lockedHeight ? { height: lockedHeight } : undefined}>
                <Pressable
                    onPress={() => setMode('date')}
                    style={({ pressed }) => [styles.fieldRow, pressed && styles.fieldRowPressed]}
                >
                    <Text style={styles.fieldLabel}>{t('scheduledTasks.dateLabel')}</Text>
                    <View style={[styles.valueChip, { backgroundColor: chipBg }]}>
                        <Text style={styles.valueChipText}>{dateLabel}</Text>
                    </View>
                </Pressable>

                <View style={styles.divider} />

                <Pressable
                    onPress={() => setMode('date')}
                    style={({ pressed }) => [styles.fieldRow, pressed && styles.fieldRowPressed]}
                >
                    <Text style={styles.fieldLabel}>{t('scheduledTasks.timeLabel')}</Text>
                    <View style={[styles.valueChip, { backgroundColor: chipBg }]}>
                        <Text style={[styles.valueChipText, { color: theme.colors.textLink }]}>
                            {timeLabel}
                        </Text>
                    </View>
                </Pressable>

                <View style={styles.wheelWrap}>
                    <IosWheelTimePicker
                        hour={date.getHours()}
                        minute={date.getMinutes()}
                        onChange={handleTimeChange}
                        isHourDisabled={isHourDisabled}
                        isMinuteDisabled={isMinuteDisabled}
                        circular
                        commitOnEnd
                    />
                </View>
            </View>
        );
    }

    return (
        <View
            onLayout={(event) => {
                const h = Math.round(event.nativeEvent.layout.height);
                if (h > 0) {
                    setLockedHeight((prev) => (prev === h ? prev : h));
                }
            }}
        >
            <DateTimePicker
                mode="single"
                locale={locale}
                date={date}
                onChange={handleCalendarChange}
                timePicker={false}
                minDate={minDate}
                maxDate={maxDate}
                styles={{
                    weekdays: { marginBottom: 8 },
                    day_cell: { padding: 3 },
                    day_label: { color: theme.colors.text },
                    today: {},
                    today_label: { color: theme.colors.button.primary.background, fontWeight: '700' },
                    selected: { backgroundColor: theme.colors.button.primary.background, borderRadius: 10 },
                    selected_label: { color: theme.colors.button.primary.tint },
                    month_selector_label: { color: theme.colors.text },
                    year_selector_label: { color: theme.colors.text },
                    weekday_label: { color: theme.colors.textSecondary },
                    button_prev_image: { tintColor: theme.colors.text },
                    button_next_image: { tintColor: theme.colors.text },
                    outside_label: { color: theme.colors.textSecondary, opacity: 0.45 },
                    disabled_label: { color: theme.colors.textSecondary, opacity: 0.35 },
                    header: { paddingHorizontal: 0 },
                    year_label: { color: theme.colors.text },
                    month_label: { color: theme.colors.text },
                    selected_year: { backgroundColor: theme.colors.button.primary.background },
                    selected_year_label: { color: theme.colors.button.primary.tint },
                    selected_month: { backgroundColor: theme.colors.button.primary.background },
                    selected_month_label: { color: theme.colors.button.primary.tint },
                }}
            />

            {timePicker && (
                <>
                    <View style={styles.divider} />
                    <Pressable
                        onPress={() => setMode('time')}
                        style={({ pressed }) => [styles.fieldRow, pressed && styles.fieldRowPressed]}
                    >
                        <Text style={styles.fieldLabel}>{t('scheduledTasks.timeLabel')}</Text>
                        <View style={[styles.valueChip, { backgroundColor: chipBg }]}>
                            <Text style={styles.valueChipText}>{timeLabel}</Text>
                        </View>
                    </Pressable>
                </>
            )}
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    fieldRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 46,
        paddingVertical: 6,
    },
    fieldRowPressed: {
        opacity: 0.65,
    },
    fieldLabel: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    valueChip: {
        height: 32,
        paddingHorizontal: 12,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    valueChipText: {
        fontSize: 15.5,
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
        ...Typography.default('medium'),
    },
    wheelWrap: {
        flex: 1,
        paddingTop: 4,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
