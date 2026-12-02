import * as React from 'react';
import { View, Text, Pressable } from 'react-native';
import { BottomSheetModal, BottomSheetView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetSafeAreaBottom } from '@/components/glassSheet';
import { useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { DatePicker } from './DatePicker';

interface DatePickerSheetProps {
    date: Date;
    onChange: (date: Date) => void;
    minDate?: Date;
    timePicker?: boolean;
    title?: string;
}

export const DatePickerSheet = React.memo(React.forwardRef<BottomSheetModal, DatePickerSheetProps>(
    ({ date, onChange, minDate, timePicker = true, title }, ref) => {
        const { theme } = useUnistyles();
        const insets = useSafeAreaInsets();
        const innerRef = React.useRef<BottomSheetModal>(null);
        const [draft, setDraft] = React.useState(date);
        const [sessionKey, setSessionKey] = React.useState(0);

        // Store latest date prop in a ref so the onChange callback can read it without re-creating
        const dateRef = React.useRef(date);
        dateRef.current = date;

        // Sync draft when the date prop changes (e.g. switching between start/end)
        React.useEffect(() => { setDraft(date); }, [date]);

        // Wrap present() to reset draft and DatePicker view mode before the sheet opens
        React.useImperativeHandle(ref, () => {
            const modal = innerRef.current!;
            return new Proxy(modal, {
                get(target, prop, receiver) {
                    if (prop === 'present') {
                        return (...args: any[]) => {
                            setDraft(dateRef.current);
                            setSessionKey((k) => k + 1);
                            return target.present(...args);
                        };
                    }
                    return Reflect.get(target, prop, receiver);
                },
            });
        }, []);

        const handleConfirm = React.useCallback(() => {
            onChange(draft);
            innerRef.current?.dismiss();
        }, [draft, onChange]);

        return (
            <AppBottomSheet
                ref={innerRef}
                enableDynamicSizing={true}
                // The time wheels are plain FlatLists; with content panning on, the sheet's pan
                // gesture wins the vertical drag on Android and the wheels never scroll. The
                // handle and backdrop still close the sheet.
                enableContentPanningGesture={false}
            >
                <BottomSheetView style={{ paddingHorizontal: 20, paddingBottom: sheetSafeAreaBottom(insets.bottom) + 12 }}>
                    <View style={{ position: 'relative', flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', minHeight: 28, marginBottom: 8 }}>
                        {title ? (
                            <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, alignItems: 'center' }}>
                                <Text style={{ ...Typography.default('semiBold'), fontSize: 16, color: theme.colors.text, textAlign: 'center' }}>
                                    {title}
                                </Text>
                            </View>
                        ) : null}
                        <Pressable onPress={handleConfirm} hitSlop={8}>
                            <Text style={{ ...Typography.default('semiBold'), fontSize: 16, color: theme.colors.button.primary.background }}>
                                {t('common.ok')}
                            </Text>
                        </Pressable>
                    </View>
                    <DatePicker
                        key={sessionKey}
                        date={draft}
                        onChange={setDraft}
                        minDate={minDate}
                        timePicker={timePicker}
                    />
                </BottomSheetView>
            </AppBottomSheet>
        );
    },
));
