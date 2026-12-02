import * as React from 'react';
import { DayPicker, type ChevronProps } from 'react-day-picker';
import { ca, enUS, es, it, ja, pl, pt, ru, zhCN, zhTW } from 'react-day-picker/locale';
import type { Locale } from 'react-day-picker';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { getCurrentLanguage, type SupportedLanguage } from '@/text';
import { IosWheelTimePicker } from '@/components/IosWheelPicker';
import type { DatePickerProps } from './DatePicker';
import 'react-day-picker/style.css';
import './DatePicker.web.css';

function DayPickerChevron({ orientation = 'left' }: ChevronProps): React.JSX.Element {
    const name: React.ComponentProps<typeof Ionicons>['name'] = orientation === 'right'
        ? 'chevron-forward'
        : orientation === 'up'
            ? 'chevron-up'
            : orientation === 'down'
                ? 'chevron-down'
                : 'chevron-back';
    return (
        <span className="dp-nav-icon" aria-hidden="true">
            <Ionicons name={name} size={18} color="currentColor" />
        </span>
    );
}

const DAY_PICKER_COMPONENTS = { Chevron: DayPickerChevron };

// Web: react-day-picker on the left and the circular iOS 3D wheel time picker vertically
// centered in a full-height divider column on the right.

const LOCALES: Record<SupportedLanguage, Locale> = {
    en: enUS,
    ru,
    pl,
    es,
    it,
    pt,
    ca,
    ja,
    'zh-Hans': zhCN,
    'zh-Hant': zhTW,
};

/** `minDate` rounded up to the next whole minute, the earliest time the picker can hold. */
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

export const DatePicker = React.memo(function DatePicker({ date, onChange, minDate, timePicker = true }: DatePickerProps) {
    const { theme } = useUnistyles();
    const locale = LOCALES[getCurrentLanguage()] ?? enUS;
    const earliest = earliestOf(minDate);

    // Picks never land before `minDate`: they snap to the earliest allowed time instead.
    const commit = React.useCallback((next: Date) => {
        onChange(earliest && next < earliest ? new Date(earliest) : next);
    }, [onChange, earliest?.getTime()]);

    const handleDay = React.useCallback((day: Date | undefined) => {
        if (!day) return;
        const next = new Date(day);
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

    const cssVars = {
        '--dp-text': theme.colors.text,
        '--dp-text-secondary': theme.colors.textSecondary,
        '--dp-primary': theme.colors.button.primary.background,
        '--dp-primary-text': theme.colors.button.primary.tint,
        '--dp-accent-bg': theme.colors.surfaceHighest,
        '--dp-border': theme.colors.divider,
    } as React.CSSProperties;

    return (
        <div className="dp-root" style={cssVars}>
            <div className="dp-calendar">
                <DayPicker
                    mode="single"
                    locale={locale}
                    selected={date}
                    onSelect={handleDay}
                    defaultMonth={date}
                    disabled={earliest ? { before: earliest } : undefined}
                    components={DAY_PICKER_COMPONENTS}
                    animate
                />
            </div>
            {timePicker && (
                <div className="dp-time">
                    <IosWheelTimePicker
                        hour={date.getHours()}
                        minute={date.getMinutes()}
                        onChange={handleTimeChange}
                        isHourDisabled={isHourDisabled}
                        isMinuteDisabled={isMinuteDisabled}
                        fontSize={16}
                        itemHeight={36}
                        columnWidth={54}
                        circular
                    />
                </div>
            )}
        </div>
    );
});
