import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { DatePicker } from '@/components/dootask/DatePicker';
import { Text } from '@/components/StyledText';
import { t } from '@/text';
import {
    clampUsageDay,
    endOfLocalDay,
    formatUsageDayLabel,
    isSameLocalDay,
    shiftLocalDay,
    startOfLocalDay,
} from './usageDateUtils';

const styles = StyleSheet.create((theme) => ({
    wrapper: {
        marginHorizontal: 16,
        marginTop: 12,
        backgroundColor: theme.colors.surface,
        borderRadius: 12,
        overflow: 'hidden',
    },
    bar: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 6,
        paddingVertical: 6,
        gap: 4,
    },
    navButton: {
        width: 34,
        height: 34,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    navButtonDisabled: {
        opacity: 0.3,
    },
    dateTrigger: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 8,
    },
    dateText: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    todayChip: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: 'rgba(0, 122, 255, 0.14)',
        marginRight: 4,
    },
    todayChipText: {
        fontSize: 12,
        fontWeight: '600',
        color: '#007AFF',
    },
    pressed: {
        opacity: 0.65,
    },
    calendarDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        opacity: 0.6,
    },
    calendarContainer: {
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
}));

export interface UsageDayNavigatorProps {
    date: Date;
    onChange: (nextDate: Date) => void;
}

export const UsageDayNavigator: React.FC<UsageDayNavigatorProps> = ({ date, onChange }) => {
    const { theme } = useUnistyles();
    const [calendarOpen, setCalendarOpen] = useState(false);

    const now = new Date();
    const today = startOfLocalDay(now);
    const isToday = isSameLocalDay(date, today);

    // Collapse inline calendar if the date changes externally (e.g. clicking Today tab)
    useEffect(() => {
        setCalendarOpen(false);
    }, [date.getTime()]);

    const handlePrevDay = useCallback(() => {
        onChange(shiftLocalDay(date, -1));
    }, [date, onChange]);

    const handleNextDay = useCallback(() => {
        if (isToday) return;
        onChange(shiftLocalDay(date, 1, new Date()));
    }, [date, isToday, onChange]);

    const handleJumpToday = useCallback(() => {
        onChange(startOfLocalDay(new Date()));
        setCalendarOpen(false);
    }, [onChange]);

    const handleCalendarPick = useCallback(
        (picked: Date) => {
            onChange(clampUsageDay(picked));
            setCalendarOpen(false);
        },
        [onChange],
    );

    const dayLabel = formatUsageDayLabel(
        date,
        {
            today: t('usage.today'),
            yesterday: t('sessionHistory.yesterday'),
        },
        now,
    );

    return (
        <View style={styles.wrapper}>
            <View style={styles.bar}>
                <Pressable
                    style={({ pressed }) => [styles.navButton, pressed && styles.pressed]}
                    onPress={handlePrevDay}
                    hitSlop={4}
                >
                    <Ionicons name="chevron-back" size={18} color={theme.colors.text} />
                </Pressable>

                <Pressable
                    style={({ pressed }) => [styles.dateTrigger, pressed && styles.pressed]}
                    onPress={() => setCalendarOpen((open) => !open)}
                >
                    <Ionicons name="calendar-outline" size={15} color={theme.colors.textSecondary} />
                    <Text style={styles.dateText} numberOfLines={1}>
                        {dayLabel}
                    </Text>
                    <Ionicons
                        name={calendarOpen ? 'chevron-up' : 'chevron-down'}
                        size={14}
                        color={theme.colors.textSecondary}
                    />
                </Pressable>

                {!isToday && (
                    <Pressable
                        style={({ pressed }) => [styles.todayChip, pressed && styles.pressed]}
                        onPress={handleJumpToday}
                    >
                        <Text style={styles.todayChipText}>{t('usage.today')}</Text>
                    </Pressable>
                )}

                <Pressable
                    style={({ pressed }) => [
                        styles.navButton,
                        isToday && styles.navButtonDisabled,
                        !isToday && pressed && styles.pressed,
                    ]}
                    onPress={handleNextDay}
                    disabled={isToday}
                    hitSlop={4}
                >
                    <Ionicons name="chevron-forward" size={18} color={theme.colors.text} />
                </Pressable>
            </View>

            {calendarOpen && (
                <>
                    <View style={styles.calendarDivider} />
                    <View style={styles.calendarContainer}>
                        <DatePicker
                            date={date}
                            onChange={handleCalendarPick}
                            maxDate={endOfLocalDay(today)}
                            timePicker={false}
                        />
                    </View>
                </>
            )}
        </View>
    );
};
