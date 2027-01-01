import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { DatePicker } from '@/components/dootask/DatePicker';
import { Text } from '@/components/StyledText';
import { getCurrentLanguage, t } from '@/text';
import {
    clampUsageDay,
    endOfLocalDay,
    formatUsageDayLabel,
    formatUsageMonthLabel,
    formatUsageYearLabel,
    isSameLocalDay,
    isSameLocalMonth,
    isSameLocalYear,
    shiftLocalDay,
    shiftLocalMonth,
    shiftLocalYear,
    startOfLocalDay,
    startOfLocalMonth,
    startOfLocalYear,
} from './usageDateUtils';

export type UsageNavigatorMode = 'day' | 'month' | 'year';

export interface UsagePeriodNavigatorProps {
    mode: UsageNavigatorMode;
    date: Date;
    onChange: (nextDate: Date) => void;
}

const MONTH_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;
const YEARS_PER_PAGE = 6;

const styles = StyleSheet.create((theme) => ({
    wrapper: {
        marginHorizontal: 16,
        marginTop: 12,
        backgroundColor: theme.colors.surface,
        borderRadius: 12,
        overflow: 'hidden',
    },
    bar: {
        position: 'relative',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 6,
        paddingVertical: 6,
    },
    navButton: {
        width: 34,
        height: 34,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1,
    },
    navButtonDisabled: {
        opacity: 0.3,
    },
    centerOverlay: {
        position: 'absolute',
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dateTrigger: {
        maxWidth: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 8,
    },
    dateText: {
        flexShrink: 1,
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    rightControls: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        zIndex: 1,
    },
    currentChip: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: 'rgba(0, 122, 255, 0.14)',
    },
    currentChipText: {
        fontSize: 12,
        fontWeight: '600',
        color: '#007AFF',
    },
    pressed: {
        opacity: 0.65,
    },
    pickerDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        opacity: 0.6,
    },
    calendarContainer: {
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    gridPickerContainer: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 10,
    },
    pickerHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    pickerHeaderTitle: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    pickerHeaderRange: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
    grid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    monthCell: {
        width: '22.5%',
        flexGrow: 1,
        paddingVertical: 9,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    yearCell: {
        width: '30%',
        flexGrow: 1,
        paddingVertical: 10,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    cellSelected: {
        backgroundColor: '#007AFF',
    },
    cellCurrent: {
        backgroundColor: 'rgba(0, 122, 255, 0.14)',
    },
    cellDisabled: {
        opacity: 0.3,
    },
    cellText: {
        fontSize: 13,
        fontWeight: '500',
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    yearCellText: {
        fontSize: 14,
    },
    cellTextSelected: {
        color: '#FFFFFF',
        fontWeight: '600',
    },
    cellTextCurrent: {
        color: '#007AFF',
        fontWeight: '600',
    },
}));

function formatShortMonthName(year: number, monthIndex: number): string {
    const lang = getCurrentLanguage();
    if (lang === 'zh-Hans' || lang === 'zh-Hant' || lang === 'ja') {
        return `${monthIndex + 1}月`;
    }
    try {
        return new Date(year, monthIndex, 1).toLocaleDateString(lang, { month: 'short' });
    } catch {
        return new Date(year, monthIndex, 1).toLocaleDateString('en-US', { month: 'short' });
    }
}

function computeYearPageEnd(selectedYear: number, currentYear: number): number {
    const pageOffset = Math.floor(Math.max(0, currentYear - selectedYear) / YEARS_PER_PAGE);
    return currentYear - pageOffset * YEARS_PER_PAGE;
}

export const UsagePeriodNavigator: React.FC<UsagePeriodNavigatorProps> = ({
    mode,
    date,
    onChange,
}) => {
    const { theme } = useUnistyles();
    const now = new Date();
    const today = startOfLocalDay(now);
    const currentMonth = startOfLocalMonth(now);
    const currentYear = startOfLocalYear(now);
    const currentYearNum = currentYear.getFullYear();
    const currentMonthIndex = currentMonth.getMonth();

    const [pickerOpen, setPickerOpen] = useState(false);
    const [rightControlsWidth, setRightControlsWidth] = useState(34);
    const [monthPickerYear, setMonthPickerYear] = useState(() => date.getFullYear());
    const [yearPageEnd, setYearPageEnd] = useState(() =>
        computeYearPageEnd(date.getFullYear(), currentYearNum),
    );

    // Collapse inline picker whenever mode or selected anchor changes externally
    useEffect(() => {
        setPickerOpen(false);
    }, [mode, date.getTime()]);

    const isCurrent =
        mode === 'day'
            ? isSameLocalDay(date, today)
            : mode === 'month'
              ? isSameLocalMonth(date, currentMonth)
              : isSameLocalYear(date, currentYear);

    const handlePrev = useCallback(() => {
        if (mode === 'day') {
            onChange(shiftLocalDay(date, -1));
        } else if (mode === 'month') {
            onChange(shiftLocalMonth(date, -1));
        } else {
            onChange(shiftLocalYear(date, -1));
        }
    }, [mode, date, onChange]);

    const handleNext = useCallback(() => {
        if (isCurrent) return;
        const cap = new Date();
        if (mode === 'day') {
            onChange(shiftLocalDay(date, 1, cap));
        } else if (mode === 'month') {
            onChange(shiftLocalMonth(date, 1, cap));
        } else {
            onChange(shiftLocalYear(date, 1, cap));
        }
    }, [mode, date, isCurrent, onChange]);

    const handleJumpCurrent = useCallback(() => {
        const latest = new Date();
        if (mode === 'day') {
            onChange(startOfLocalDay(latest));
        } else if (mode === 'month') {
            onChange(startOfLocalMonth(latest));
        } else {
            onChange(startOfLocalYear(latest));
        }
        setPickerOpen(false);
    }, [mode, onChange]);

    const handleTogglePicker = useCallback(() => {
        if (!pickerOpen) {
            if (mode === 'month') {
                setMonthPickerYear(date.getFullYear());
            } else if (mode === 'year') {
                setYearPageEnd(computeYearPageEnd(date.getFullYear(), new Date().getFullYear()));
            }
        }
        setPickerOpen((open) => !open);
    }, [pickerOpen, mode, date]);

    const handleDayPick = useCallback(
        (picked: Date) => {
            onChange(clampUsageDay(picked));
            setPickerOpen(false);
        },
        [onChange],
    );

    const handleMonthPick = useCallback(
        (monthIndex: number) => {
            onChange(startOfLocalMonth(new Date(monthPickerYear, monthIndex, 1)));
            setPickerOpen(false);
        },
        [monthPickerYear, onChange],
    );

    const handleYearPick = useCallback(
        (targetYear: number) => {
            onChange(startOfLocalYear(new Date(targetYear, 0, 1)));
            setPickerOpen(false);
        },
        [onChange],
    );

    const label =
        mode === 'day'
            ? formatUsageDayLabel(
                  date,
                  { today: t('usage.today'), yesterday: t('sessionHistory.yesterday') },
                  now,
              )
            : mode === 'month'
              ? formatUsageMonthLabel(
                    date,
                    { thisMonth: t('usage.thisMonth'), lastMonth: t('usage.lastMonth') },
                    now,
                )
              : formatUsageYearLabel(
                    date,
                    { thisYear: t('usage.thisYear'), lastYear: t('usage.lastYear') },
                    now,
                );

    const currentChipLabel =
        mode === 'day'
            ? t('usage.today')
            : mode === 'month'
              ? t('usage.thisMonth')
              : t('usage.thisYear');

    const canStepNextMonthPickerYear = monthPickerYear < currentYearNum;
    const yearPageStart = yearPageEnd - YEARS_PER_PAGE + 1;
    const yearGridItems = Array.from({ length: YEARS_PER_PAGE }, (_, i) => yearPageStart + i);
    const canPageYearsForward = yearPageEnd < currentYearNum;

    return (
        <View style={styles.wrapper}>
            <View style={styles.bar}>
                <Pressable
                    style={({ pressed }) => [styles.navButton, pressed && styles.pressed]}
                    onPress={handlePrev}
                    hitSlop={4}
                >
                    <Ionicons name="chevron-back" size={18} color={theme.colors.text} />
                </Pressable>

                <View
                    pointerEvents="box-none"
                    style={[
                        styles.centerOverlay,
                        { paddingHorizontal: Math.max(44, rightControlsWidth + 10) },
                    ]}
                >
                    <Pressable
                        style={({ pressed }) => [styles.dateTrigger, pressed && styles.pressed]}
                        onPress={handleTogglePicker}
                    >
                        <Ionicons name="calendar-outline" size={15} color={theme.colors.textSecondary} />
                        <Text style={styles.dateText} numberOfLines={1}>
                            {label}
                        </Text>
                        <Ionicons
                            name={pickerOpen ? 'chevron-up' : 'chevron-down'}
                            size={14}
                            color={theme.colors.textSecondary}
                        />
                    </Pressable>
                </View>

                <View
                    style={styles.rightControls}
                    onLayout={(e) => {
                        const width = Math.ceil(e.nativeEvent.layout.width);
                        if (width > 0 && width !== rightControlsWidth) {
                            setRightControlsWidth(width);
                        }
                    }}
                >
                    {!isCurrent && (
                        <Pressable
                            style={({ pressed }) => [styles.currentChip, pressed && styles.pressed]}
                            onPress={handleJumpCurrent}
                        >
                            <Text style={styles.currentChipText}>{currentChipLabel}</Text>
                        </Pressable>
                    )}

                    <Pressable
                        style={({ pressed }) => [
                            styles.navButton,
                            isCurrent && styles.navButtonDisabled,
                            !isCurrent && pressed && styles.pressed,
                        ]}
                        onPress={handleNext}
                        disabled={isCurrent}
                        hitSlop={4}
                    >
                        <Ionicons name="chevron-forward" size={18} color={theme.colors.text} />
                    </Pressable>
                </View>
            </View>

            {pickerOpen && (
                <>
                    <View style={styles.pickerDivider} />

                    {mode === 'day' && (
                        <View style={styles.calendarContainer}>
                            <DatePicker
                                date={date}
                                onChange={handleDayPick}
                                maxDate={endOfLocalDay(today)}
                                timePicker={false}
                            />
                        </View>
                    )}

                    {mode === 'month' && (
                        <View style={styles.gridPickerContainer}>
                            <View style={styles.pickerHeaderRow}>
                                <Pressable
                                    style={({ pressed }) => [styles.navButton, pressed && styles.pressed]}
                                    onPress={() => setMonthPickerYear((y) => y - 1)}
                                    hitSlop={4}
                                >
                                    <Ionicons name="chevron-back" size={16} color={theme.colors.text} />
                                </Pressable>
                                <Text style={styles.pickerHeaderTitle}>{monthPickerYear}</Text>
                                <Pressable
                                    style={({ pressed }) => [
                                        styles.navButton,
                                        !canStepNextMonthPickerYear && styles.navButtonDisabled,
                                        canStepNextMonthPickerYear && pressed && styles.pressed,
                                    ]}
                                    onPress={() =>
                                        canStepNextMonthPickerYear && setMonthPickerYear((y) => y + 1)
                                    }
                                    disabled={!canStepNextMonthPickerYear}
                                    hitSlop={4}
                                >
                                    <Ionicons name="chevron-forward" size={16} color={theme.colors.text} />
                                </Pressable>
                            </View>

                            <View style={styles.grid}>
                                {MONTH_INDICES.map((monthIndex) => {
                                    const isFuture =
                                        monthPickerYear > currentYearNum ||
                                        (monthPickerYear === currentYearNum &&
                                            monthIndex > currentMonthIndex);
                                    const isSelected =
                                        monthPickerYear === date.getFullYear() &&
                                        monthIndex === date.getMonth();
                                    const isThisMonth =
                                        monthPickerYear === currentYearNum &&
                                        monthIndex === currentMonthIndex;

                                    return (
                                        <Pressable
                                            key={monthIndex}
                                            disabled={isFuture}
                                            onPress={() => handleMonthPick(monthIndex)}
                                            style={({ pressed }) => [
                                                styles.monthCell,
                                                isSelected
                                                    ? styles.cellSelected
                                                    : isThisMonth && styles.cellCurrent,
                                                isFuture && styles.cellDisabled,
                                                !isFuture && pressed && styles.pressed,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.cellText,
                                                    isSelected
                                                        ? styles.cellTextSelected
                                                        : isThisMonth && styles.cellTextCurrent,
                                                ]}
                                            >
                                                {formatShortMonthName(monthPickerYear, monthIndex)}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>
                        </View>
                    )}

                    {mode === 'year' && (
                        <View style={styles.gridPickerContainer}>
                            <View style={styles.pickerHeaderRow}>
                                <Pressable
                                    style={({ pressed }) => [styles.navButton, pressed && styles.pressed]}
                                    onPress={() => setYearPageEnd((y) => y - YEARS_PER_PAGE)}
                                    hitSlop={4}
                                >
                                    <Ionicons name="chevron-back" size={16} color={theme.colors.text} />
                                </Pressable>
                                <Text style={styles.pickerHeaderRange}>
                                    {yearPageStart} – {yearPageEnd}
                                </Text>
                                <Pressable
                                    style={({ pressed }) => [
                                        styles.navButton,
                                        !canPageYearsForward && styles.navButtonDisabled,
                                        canPageYearsForward && pressed && styles.pressed,
                                    ]}
                                    onPress={() =>
                                        canPageYearsForward &&
                                        setYearPageEnd((y) =>
                                            Math.min(currentYearNum, y + YEARS_PER_PAGE),
                                        )
                                    }
                                    disabled={!canPageYearsForward}
                                    hitSlop={4}
                                >
                                    <Ionicons name="chevron-forward" size={16} color={theme.colors.text} />
                                </Pressable>
                            </View>

                            <View style={styles.grid}>
                                {yearGridItems.map((y) => {
                                    const isFuture = y > currentYearNum;
                                    const isSelected = y === date.getFullYear();
                                    const isThisYear = y === currentYearNum;

                                    return (
                                        <Pressable
                                            key={y}
                                            disabled={isFuture}
                                            onPress={() => handleYearPick(y)}
                                            style={({ pressed }) => [
                                                styles.yearCell,
                                                isSelected
                                                    ? styles.cellSelected
                                                    : isThisYear && styles.cellCurrent,
                                                isFuture && styles.cellDisabled,
                                                !isFuture && pressed && styles.pressed,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.cellText,
                                                    styles.yearCellText,
                                                    isSelected
                                                        ? styles.cellTextSelected
                                                        : isThisYear && styles.cellTextCurrent,
                                                ]}
                                            >
                                                {y}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </View>
                        </View>
                    )}
                </>
            )}
        </View>
    );
};
