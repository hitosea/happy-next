import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { BottomSheetModal, BottomSheetView } from '@gorhom/bottom-sheet';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { IosWheelTimePicker } from '@/components/IosWheelPicker';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

export interface ScheduleTimePickerProps {
    visible: boolean;
    hour: number;
    minute: number;
    onChange: (hour: number, minute: number) => void;
    onClose: () => void;
}

/**
 * Native (iOS / Android) circular iOS-style wheel time picker in an AppBottomSheet.
 * Draft hour/minute live in refs during spinning so React performs zero re-renders
 * while the wheel glides at 120fps.
 */
export const ScheduleTimePicker = React.memo(function ScheduleTimePicker({
    visible,
    hour,
    minute,
    onChange,
    onClose,
}: ScheduleTimePickerProps) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const [initialTime, setInitialTime] = React.useState({ hour, minute });
    const draftRef = React.useRef({ hour, minute });
    const latestPropTimeRef = React.useRef({ hour, minute });
    latestPropTimeRef.current = { hour, minute };

    React.useEffect(() => {
        if (visible) {
            const next = latestPropTimeRef.current;
            draftRef.current = { ...next };
            setInitialTime({ ...next });
            sheetRef.current?.present();
        } else {
            sheetRef.current?.dismiss();
        }
    }, [visible]);

    const handleDraftChange = React.useCallback((nextHour: number, nextMinute: number) => {
        draftRef.current = { hour: nextHour, minute: nextMinute };
    }, []);

    const handleConfirm = React.useCallback(() => {
        onChange(draftRef.current.hour, draftRef.current.minute);
        onClose();
    }, [onChange, onClose]);

    return (
        <AppBottomSheet
            ref={sheetRef}
            snapPoints={[305]}
            enableDynamicSizing={false}
            enableContentPanningGesture={false}
            onDismiss={onClose}
        >
            <BottomSheetView style={styles.sheetBody}>
                <View style={styles.header}>
                    <View pointerEvents="none" style={styles.titleOverlay}>
                        <Text style={styles.title}>{t('scheduledTasks.selectTime')}</Text>
                    </View>
                    <Pressable onPress={handleConfirm} hitSlop={8}>
                        <Text style={[styles.confirmText, { color: theme.colors.button.primary.background }]}>
                            {t('common.ok')}
                        </Text>
                    </Pressable>
                </View>
                <IosWheelTimePicker
                    hour={initialTime.hour}
                    minute={initialTime.minute}
                    onChange={handleDraftChange}
                    circular
                />
            </BottomSheetView>
        </AppBottomSheet>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    sheetBody: {
        paddingHorizontal: 20,
        paddingBottom: 16,
    },
    header: {
        position: 'relative',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        minHeight: 28,
        marginBottom: 12,
    },
    titleOverlay: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        fontSize: 16,
        color: theme.colors.text,
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
    confirmText: {
        fontSize: 16,
        ...Typography.default('semiBold'),
    },
}));
