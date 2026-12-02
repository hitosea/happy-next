import * as React from 'react';
import {
    Animated,
    FlatList,
    Platform,
    Pressable,
    Text,
    View,
    type NativeScrollEvent,
    type NativeSyntheticEvent,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { hapticsSelection } from '@/components/haptics';

const DEFAULT_ITEM_HEIGHT = 36;
// Matches Apple's native 216pt UIDatePicker wheel cylinder diameter (6 * 36pt) so outer rows
// fill cleanly to the top/bottom edges with zero dead whitespace.
const WHEEL_HEIGHT_RATIO = 6;
const LOOP_COUNT = 9;
const MID_LOOP = Math.floor(LOOP_COUNT / 2);

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

function positiveMod(n: number, mod: number): number {
    return ((n % mod) + mod) % mod;
}

export interface IosWheelPickerProps {
    items: readonly string[];
    selectedIndex: number;
    onSelectIndex: (index: number) => void;
    circular?: boolean;
    itemHeight?: number;
    width?: number;
    fontSize?: number;
    isItemDisabled?: (index: number) => boolean;
    /** When true, only invoke `onSelectIndex` once scrolling settles (avoids parent re-renders mid-fling). */
    commitOnEnd?: boolean;
}

interface WheelRowProps {
    label: string;
    index: number;
    itemHeight: number;
    scrollY: Animated.Value;
    onPress: (index: number) => void;
    textColor: string;
    disabled?: boolean;
}

const WheelRow = React.memo(function WheelRow({
    label,
    index,
    itemHeight,
    scrollY,
    onPress,
    textColor,
    disabled = false,
}: WheelRowProps) {
    const center = index * itemHeight;
    const stepRad = (22 * Math.PI) / 180;
    const radius = itemHeight / stepRad;
    const cylShift = (offset: number) => {
        const clamped = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, offset * stepRad));
        return radius * Math.sin(clamped) - offset * itemHeight;
    };

    const inputRange = [
        center - itemHeight * 3.8,
        center - itemHeight * 3,
        center - itemHeight * 2,
        center - itemHeight,
        center,
        center + itemHeight,
        center + itemHeight * 2,
        center + itemHeight * 3,
        center + itemHeight * 3.8,
    ];

    // True cylindrical projection: pull outer rows inward toward center so gaps tighten
    // smoothly around the curved drum, matching iOS Clock/Alarm.
    // Note: scrollY = center - offset * H => when scrollY < center, item is BELOW center (offset > 0),
    // so translateY is negative (pulls up toward center); when scrollY > center, item is ABOVE center
    // (offset < 0), so translateY is positive (pulls down toward center).
    const translateY = scrollY.interpolate({
        inputRange,
        outputRange: [
            cylShift(3.8),
            cylShift(3),
            cylShift(2),
            cylShift(1),
            0,
            cylShift(-1),
            cylShift(-2),
            cylShift(-3),
            cylShift(-3.8),
        ],
        extrapolate: 'clamp',
    });

    const opacity = scrollY.interpolate({
        inputRange,
        outputRange: [0, 0.22, 0.46, 0.74, 1, 0.74, 0.46, 0.22, 0],
        extrapolate: 'clamp',
    });

    const scale = scrollY.interpolate({
        inputRange,
        outputRange: [0.81, 0.85, 0.90, 0.96, 1, 0.96, 0.90, 0.85, 0.81],
        extrapolate: 'clamp',
    });

    const rotateX = scrollY.interpolate({
        inputRange,
        outputRange: ['-64deg', '-60deg', '-42deg', '-21deg', '0deg', '21deg', '42deg', '60deg', '64deg'],
        extrapolate: 'clamp',
    });

    return (
        <Pressable
            onPress={() => onPress(index)}
            style={[styles.row, { height: itemHeight }]}
        >
            <Animated.View
                style={{
                    opacity,
                    transform: [{ translateY }, { perspective: 520 }, { rotateX }, { scale }],
                }}
            >
                <Text style={[styles.rowText, { color: textColor }, disabled && styles.rowTextDisabled]}>
                    {label}
                </Text>
            </Animated.View>
        </Pressable>
    );
});

const AnimatedFlatList = Animated.createAnimatedComponent(FlatList<number>);

/**
 * Native iOS-style 3D wheel column tuned to match iOS Clock/Alarm glide physics:
 * silky normal/0.995 deceleration, 7-row cylinder proportions, native-driver 3D
 * transforms, zero mid-scroll React re-renders, and selection tick haptics.
 */
export const IosWheelPicker = React.memo(function IosWheelPicker({
    items,
    selectedIndex,
    onSelectIndex,
    circular = true,
    itemHeight = DEFAULT_ITEM_HEIGHT,
    width = 82,
    isItemDisabled,
    commitOnEnd = false,
}: IosWheelPickerProps) {
    const { theme } = useUnistyles();
    const count = items.length;
    const totalLength = circular ? count * LOOP_COUNT : count;
    const baseOffsetIndex = circular ? MID_LOOP * count : 0;
    const initialVirtualIndex = baseOffsetIndex + positiveMod(selectedIndex, count);

    const listRef = React.useRef<FlatList<number>>(null);
    const scrollY = React.useRef(new Animated.Value(initialVirtualIndex * itemHeight)).current;
    const onSelectRef = React.useRef(onSelectIndex);
    onSelectRef.current = onSelectIndex;
    const selectedIndexRef = React.useRef(selectedIndex);
    selectedIndexRef.current = selectedIndex;
    const isItemDisabledRef = React.useRef(isItemDisabled);
    isItemDisabledRef.current = isItemDisabled;

    const lastSnappedRef = React.useRef(initialVirtualIndex);
    const lastEmittedRef = React.useRef(positiveMod(selectedIndex, count));
    const lastPropRef = React.useRef(selectedIndex);
    const suppressHapticsRef = React.useRef(true);
    const isScrollingRef = React.useRef(false);

    const virtualIndices = React.useMemo(
        () => Array.from({ length: totalLength }, (_, i) => i),
        [totalLength],
    );

    React.useEffect(() => {
        const timer = setTimeout(() => {
            suppressHapticsRef.current = false;
        }, 120);
        return () => clearTimeout(timer);
    }, []);

    // Only react to genuine external prop updates (never fight user scrolling)
    React.useEffect(() => {
        if (selectedIndex === lastPropRef.current) return;
        lastPropRef.current = selectedIndex;
        const targetMod = positiveMod(selectedIndex, count);
        if (isScrollingRef.current || targetMod === lastEmittedRef.current) return;
        const targetVirtual = baseOffsetIndex + targetMod;
        suppressHapticsRef.current = true;
        lastSnappedRef.current = targetVirtual;
        lastEmittedRef.current = targetMod;
        scrollY.setValue(targetVirtual * itemHeight);
        listRef.current?.scrollToOffset({
            offset: targetVirtual * itemHeight,
            animated: false,
        });
        const timer = setTimeout(() => {
            suppressHapticsRef.current = false;
        }, 80);
        return () => clearTimeout(timer);
    }, [selectedIndex, count, baseOffsetIndex, itemHeight, scrollY]);

    const recenterIfNeeded = React.useCallback((virtualIndex: number) => {
        if (!circular) return;
        if (Math.abs(virtualIndex - baseOffsetIndex) > count * 2) {
            const recentered = baseOffsetIndex + positiveMod(virtualIndex, count);
            suppressHapticsRef.current = true;
            lastSnappedRef.current = recentered;
            scrollY.setValue(recentered * itemHeight);
            listRef.current?.scrollToOffset({
                offset: recentered * itemHeight,
                animated: false,
            });
            setTimeout(() => {
                suppressHapticsRef.current = false;
            }, 50);
        }
    }, [circular, baseOffsetIndex, count, itemHeight, scrollY]);

    const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const offsetY = event.nativeEvent.contentOffset.y;
        const snapped = Math.max(0, Math.min(totalLength - 1, Math.round(offsetY / itemHeight)));
        if (snapped !== lastSnappedRef.current) {
            lastSnappedRef.current = snapped;
            if (!suppressHapticsRef.current && Platform.OS === 'ios') {
                hapticsSelection();
            }
            if (!commitOnEnd) {
                const mod = positiveMod(snapped, count);
                if (mod !== lastEmittedRef.current) {
                    lastEmittedRef.current = mod;
                    onSelectRef.current(mod);
                }
            }
        }
    }, [totalLength, itemHeight, count, commitOnEnd]);

    const onScrollEvent = React.useMemo(
        () => Animated.event(
            [{ nativeEvent: { contentOffset: { y: scrollY } } }],
            { useNativeDriver: true, listener: handleScroll },
        ),
        [scrollY, handleScroll],
    );

    const handleScrollBeginDrag = React.useCallback(() => {
        isScrollingRef.current = true;
        suppressHapticsRef.current = false;
    }, []);

    const finishSettle = React.useCallback((offsetY: number) => {
        isScrollingRef.current = false;
        const snapped = Math.max(0, Math.min(totalLength - 1, Math.round(offsetY / itemHeight)));
        const mod = positiveMod(snapped, count);
        lastSnappedRef.current = snapped;
        lastEmittedRef.current = mod;
        onSelectRef.current(mod);
        recenterIfNeeded(snapped);

        // Only roll back if the caller enforces disabled/clamped slots (e.g. DatePicker minDate).
        // Uncontrolled draft pickers keep `selectedIndex` at the initial value while spinning
        // and must not be snapped back after settling.
        if (isItemDisabledRef.current) {
            setTimeout(() => {
                if (isScrollingRef.current) return;
                const allowedMod = positiveMod(selectedIndexRef.current, count);
                if (allowedMod !== positiveMod(lastSnappedRef.current, count)) {
                    let delta = allowedMod - positiveMod(lastSnappedRef.current, count);
                    if (circular && delta > count / 2) delta -= count;
                    if (circular && delta < -count / 2) delta += count;
                    const targetVirtual = Math.max(0, Math.min(totalLength - 1, lastSnappedRef.current + delta));
                    lastEmittedRef.current = allowedMod;
                    listRef.current?.scrollToOffset({
                        offset: targetVirtual * itemHeight,
                        animated: true,
                    });
                }
            }, 40);
        }
    }, [totalLength, itemHeight, count, circular, recenterIfNeeded]);

    const handleScrollEndDrag = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const velocityY = event.nativeEvent.velocity?.y ?? 0;
        if (Math.abs(velocityY) >= 0.05) return;
        finishSettle(event.nativeEvent.contentOffset.y);
    }, [finishSettle]);

    const handleMomentumScrollEnd = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        finishSettle(event.nativeEvent.contentOffset.y);
    }, [finishSettle]);

    const handleRowPress = React.useCallback((virtualIndex: number) => {
        const mod = positiveMod(virtualIndex, count);
        if (isItemDisabledRef.current?.(mod)) return;
        suppressHapticsRef.current = false;
        lastSnappedRef.current = virtualIndex;
        lastEmittedRef.current = mod;
        onSelectRef.current(mod);
        listRef.current?.scrollToOffset({
            offset: virtualIndex * itemHeight,
            animated: true,
        });
    }, [count, itemHeight]);

    const getItemLayout = React.useCallback(
        (_data: ArrayLike<number> | null | undefined, index: number) => ({
            length: itemHeight,
            offset: itemHeight * index,
            index,
        }),
        [itemHeight],
    );

    const renderItem = React.useCallback(({ item: virtualIndex }: { item: number }) => {
        const mod = positiveMod(virtualIndex, count);
        return (
            <WheelRow
                label={items[mod] ?? ''}
                index={virtualIndex}
                itemHeight={itemHeight}
                scrollY={scrollY}
                onPress={handleRowPress}
                textColor={theme.colors.text}
                disabled={isItemDisabled ? isItemDisabled(mod) : false}
            />
        );
    }, [items, count, itemHeight, scrollY, handleRowPress, theme.colors.text, isItemDisabled]);

    const wheelHeight = itemHeight * WHEEL_HEIGHT_RATIO;
    const padY = (wheelHeight - itemHeight) / 2;

    return (
        <View style={{ width, height: wheelHeight, overflow: 'hidden' }}>
            <AnimatedFlatList
                ref={listRef}
                data={virtualIndices}
                keyExtractor={(item) => String(item)}
                renderItem={renderItem}
                getItemLayout={getItemLayout}
                initialScrollIndex={initialVirtualIndex}
                showsVerticalScrollIndicator={false}
                snapToInterval={itemHeight}
                snapToAlignment="start"
                // Silky UIKit drum glide (matches iOS Clock/Alarm rather than abrupt 'fast')
                decelerationRate={Platform.OS === 'ios' ? 0.995 : 0.992}
                bounces={!circular}
                overScrollMode="never"
                nestedScrollEnabled
                scrollEventThrottle={16}
                windowSize={7}
                initialNumToRender={11}
                maxToRenderPerBatch={14}
                removeClippedSubviews={false}
                contentContainerStyle={{ paddingVertical: padY }}
                onScroll={onScrollEvent}
                onScrollBeginDrag={handleScrollBeginDrag}
                onMomentumScrollEnd={handleMomentumScrollEnd}
                onScrollEndDrag={handleScrollEndDrag}
            />
        </View>
    );
});

export interface IosWheelTimePickerProps {
    hour: number;
    minute: number;
    onChange: (hour: number, minute: number) => void;
    circular?: boolean;
    itemHeight?: number;
    fontSize?: number;
    columnWidth?: number;
    isHourDisabled?: (hour: number) => boolean;
    isMinuteDisabled?: (minute: number) => boolean;
    commitOnEnd?: boolean;
}

/**
 * Dual-column iOS-style circular hour/minute wheel with a shared rounded center selection bar.
 */
export const IosWheelTimePicker = React.memo(function IosWheelTimePicker({
    hour,
    minute,
    onChange,
    circular = true,
    itemHeight = DEFAULT_ITEM_HEIGHT,
    isHourDisabled,
    isMinuteDisabled,
    commitOnEnd = false,
}: IosWheelTimePickerProps) {
    const { theme } = useUnistyles();
    const hourRef = React.useRef(hour);
    const minuteRef = React.useRef(minute);
    const lastHourPropRef = React.useRef(hour);
    const lastMinutePropRef = React.useRef(minute);
    if (hour !== lastHourPropRef.current) {
        lastHourPropRef.current = hour;
        hourRef.current = hour;
    }
    if (minute !== lastMinutePropRef.current) {
        lastMinutePropRef.current = minute;
        minuteRef.current = minute;
    }

    const handleHourSelect = React.useCallback((nextHour: number) => {
        if (nextHour === hourRef.current) return;
        hourRef.current = nextHour;
        onChange(nextHour, minuteRef.current);
    }, [onChange]);

    const handleMinuteSelect = React.useCallback((nextMinute: number) => {
        if (nextMinute === minuteRef.current) return;
        minuteRef.current = nextMinute;
        onChange(hourRef.current, nextMinute);
    }, [onChange]);

    const wheelHeight = itemHeight * WHEEL_HEIGHT_RATIO;
    const centerTop = (wheelHeight - itemHeight) / 2;
    const highlightBg = theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(120, 120, 128, 0.12)';

    return (
        <View style={[styles.timeContainer, { height: wheelHeight }]}>
            <View
                pointerEvents="none"
                style={[
                    styles.selectionBar,
                    {
                        top: centerTop,
                        height: itemHeight,
                        backgroundColor: highlightBg,
                    },
                ]}
            />
            <View style={styles.columns}>
                <IosWheelPicker
                    items={HOURS}
                    selectedIndex={hour}
                    onSelectIndex={handleHourSelect}
                    circular={circular}
                    itemHeight={itemHeight}
                    width={82}
                    isItemDisabled={isHourDisabled}
                    commitOnEnd={commitOnEnd}
                />
                <IosWheelPicker
                    items={MINUTES}
                    selectedIndex={minute}
                    onSelectIndex={handleMinuteSelect}
                    circular={circular}
                    itemHeight={itemHeight}
                    width={82}
                    isItemDisabled={isMinuteDisabled}
                    commitOnEnd={commitOnEnd}
                />
            </View>
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    timeContainer: {
        position: 'relative',
        alignItems: 'center',
        justifyContent: 'center',
        alignSelf: 'center',
        paddingHorizontal: 14,
    },
    selectionBar: {
        position: 'absolute',
        left: 0,
        right: 0,
        borderRadius: 10,
    },
    columns: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
    },
    row: {
        alignItems: 'center',
        justifyContent: 'center',
    },
    rowText: {
        fontSize: 21,
        fontVariant: ['tabular-nums'],
        ...Typography.default('regular'),
    },
    rowTextDisabled: {
        opacity: 0.3,
    },
}));
