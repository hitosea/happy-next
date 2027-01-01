import React, { useEffect, useMemo, useState } from 'react';
import { View, ScrollView, Pressable, LayoutChangeEvent, useWindowDimensions } from 'react-native';
import type { UsageGroupBy } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { StyleSheet } from 'react-native-unistyles';
import { UsageDataPoint } from '@/sync/apiUsage';
import { layout as appLayout } from '@/components/layout';
import {
    COMPACT_BAR_MARGIN_HORIZONTAL,
    COMPACT_BAR_WIDTH,
    computeUsageChartLayout,
} from './usageChartLayout';
import { parseUsageDayTimestamp, parseUsageMonthTimestamp } from './usageDateUtils';

interface UsageChartProps {
    data: UsageDataPoint[];
    height?: number;
    groupBy?: UsageGroupBy;
    onBarPress?: (dataPoint: UsageDataPoint, index: number) => void;
}

const HORIZONTAL_PADDING = 16;

const styles = StyleSheet.create((theme) => ({
    container: {
        marginVertical: 16,
    },
    adaptiveContainer: {
        paddingHorizontal: HORIZONTAL_PADDING,
    },
    compactChartContainer: {
        flexDirection: 'row',
        alignItems: 'flex-end',
        paddingHorizontal: 8,
        paddingTop: 20, // Space for value labels above bars
        paddingBottom: 40, // Space for rotated date labels below bars
    },
    compactBarWrapper: {
        flex: 1,
        minWidth: COMPACT_BAR_WIDTH,
        alignItems: 'center',
        marginHorizontal: COMPACT_BAR_MARGIN_HORIZONTAL,
    },
    compactBar: {
        width: '100%',
        borderRadius: 4,
        minHeight: 2,
    },
    compactBarValue: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        marginBottom: 4,
        fontWeight: '600',
    },
    compactBarLabel: {
        position: 'absolute',
        bottom: -24,
        fontSize: 10,
        color: theme.colors.textSecondary,
        transform: [{ rotate: '-45deg' }],
        width: 60,
        textAlign: 'center',
    },
    headerRow: {
        height: 20,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 6,
    },
    activeReadout: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.text,
    },
    scaleLabel: {
        fontSize: 11,
        fontWeight: '500',
        color: theme.colors.textSecondary,
    },
    plotArea: {
        position: 'relative',
        width: '100%',
    },
    gridLine: {
        position: 'absolute',
        left: 0,
        right: 0,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        opacity: 0.45,
    },
    barsRow: {
        flexDirection: 'row',
        alignItems: 'flex-end',
        width: '100%',
        height: '100%',
    },
    barSlot: {
        flex: 1,
        height: '100%',
        justifyContent: 'flex-end',
        alignItems: 'center',
    },
    bar: {
        width: '100%',
        minHeight: 2,
    },
    axisRow: {
        position: 'relative',
        height: 20,
        marginTop: 6,
        width: '100%',
    },
    axisLabel: {
        position: 'absolute',
        top: 0,
        fontSize: 10,
        color: theme.colors.textSecondary,
    },
    axisLabelActive: {
        color: theme.colors.text,
        fontWeight: '600',
    },
    emptyState: {
        padding: 32,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
    },
}));

export const UsageChart: React.FC<UsageChartProps> = ({
    data,
    height = 200,
    groupBy,
    onBarPress,
}) => {
    const { width: windowWidth } = useWindowDimensions();
    const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
    const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
    const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

    const containerWidth = measuredWidth ?? Math.min(windowWidth, appLayout.maxWidth);

    useEffect(() => {
        setSelectedIndex(null);
        setHoveredIndex(null);
    }, [data]);

    const handleLayout = (event: LayoutChangeEvent) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0 && (measuredWidth === null || Math.abs(nextWidth - measuredWidth) >= 1)) {
            setMeasuredWidth(nextWidth);
        }
    };

    // Render all points for the selected period (up to 24 hours, 31 days, or 12 months)
    const displayData = useMemo(() => data || [], [data]);

    const innerWidth = Math.max(0, containerWidth - HORIZONTAL_PADDING * 2);
    const layout = useMemo(
        () => computeUsageChartLayout(displayData.length, innerWidth),
        [displayData.length, innerWidth],
    );

    if (displayData.length === 0) {
        return (
            <View style={styles.emptyState}>
                <Text style={styles.emptyText}>No usage data available</Text>
            </View>
        );
    }

    // Calculate max value for scaling — use 'total' key to avoid double-counting
    const getValueForDataPoint = (point: UsageDataPoint): number => {
        return point.tokens['total'] ?? 0;
    };

    const maxValue = Math.max(...displayData.map(getValueForDataPoint), 1);

    // Format date label
    const formatLabel = (timestamp: number): string => {
        if (groupBy === 'hour') {
            return new Date(timestamp * 1000).toLocaleTimeString('en-US', { hour: 'numeric' });
        }
        if (groupBy === 'month') {
            return parseUsageMonthTimestamp(timestamp).toLocaleDateString('en-US', { month: 'short' });
        }
        if (groupBy === 'day') {
            return parseUsageDayTimestamp(timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        }
        const date = new Date(timestamp * 1000);
        const now = new Date();
        const isToday = date.toDateString() === now.toDateString();
        if (isToday) {
            return date.toLocaleTimeString('en-US', { hour: 'numeric' });
        }
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    };

    // Format value for display
    const formatValue = (value: number): string => {
        if (value >= 1000000) {
            return `${(value / 1000000).toFixed(1)}M`;
        } else if (value >= 1000) {
            return `${(value / 1000).toFixed(1)}K`;
        } else {
            return value.toFixed(0);
        }
    };

    const validHoveredIndex =
        hoveredIndex !== null && hoveredIndex < displayData.length ? hoveredIndex : null;
    const validSelectedIndex =
        selectedIndex !== null && selectedIndex < displayData.length ? selectedIndex : null;

    if (layout.mode === 'compact') {
        return (
            <View style={styles.container} onLayout={handleLayout}>
                <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    bounces={false}
                >
                    <View style={[styles.compactChartContainer, { height: height + 60 }]}>
                        {displayData.map((point, index) => {
                            const value = getValueForDataPoint(point);
                            const barHeight = (value / maxValue) * height;
                            const showValue = value > 0 && barHeight > 20;

                            return (
                                <Pressable
                                    key={`${point.timestamp}-${index}`}
                                    style={({ pressed }) => [
                                        styles.compactBarWrapper,
                                        onBarPress && pressed && { opacity: 0.7 },
                                    ]}
                                    onPress={() => onBarPress?.(point, index)}
                                    onHoverIn={onBarPress ? () => setHoveredIndex(index) : undefined}
                                    onHoverOut={
                                        onBarPress
                                            ? () => setHoveredIndex((prev) => (prev === index ? null : prev))
                                            : undefined
                                    }
                                >
                                    {showValue && (
                                        <Text style={styles.compactBarValue}>
                                            {formatValue(value)}
                                        </Text>
                                    )}
                                    <View
                                        style={[
                                            styles.compactBar,
                                            {
                                                height: Math.max(barHeight, 2),
                                                backgroundColor: '#007AFF',
                                                opacity:
                                                    validHoveredIndex !== null && validHoveredIndex !== index ? 0.55 : 1,
                                            },
                                        ]}
                                    />
                                    <Text style={styles.compactBarLabel}>
                                        {formatLabel(point.timestamp)}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </View>
                </ScrollView>
            </View>
        );
    }

    const activeIndex = validHoveredIndex ?? validSelectedIndex;
    const activePoint = activeIndex !== null ? displayData[activeIndex] ?? null : null;

    return (
        <View style={[styles.container, styles.adaptiveContainer]} onLayout={handleLayout}>
            <View style={styles.headerRow}>
                <Text style={styles.activeReadout} numberOfLines={1}>
                    {activePoint
                        ? `${formatLabel(activePoint.timestamp)} · ${formatValue(getValueForDataPoint(activePoint))}`
                        : ''}
                </Text>
                <Text style={styles.scaleLabel} numberOfLines={1}>
                    {formatValue(maxValue)}
                </Text>
            </View>

            <View style={[styles.plotArea, { height }]}>
                <View pointerEvents="none" style={[styles.gridLine, { top: 0 }]} />
                <View pointerEvents="none" style={[styles.gridLine, { top: height / 2 }]} />
                <View pointerEvents="none" style={[styles.gridLine, { bottom: 0 }]} />

                <View style={styles.barsRow}>
                    {displayData.map((point, index) => {
                        const value = getValueForDataPoint(point);
                        const barHeight = value > 0
                            ? Math.max((value / maxValue) * height, 2)
                            : 2;
                        const isActive = activeIndex === index;
                        const isDimmed = activeIndex !== null && !isActive;

                        return (
                            <Pressable
                                key={`${point.timestamp}-${index}`}
                                style={[styles.barSlot, { paddingHorizontal: layout.barGap / 2 }]}
                                onPress={() => {
                                    if (onBarPress) {
                                        onBarPress(point, index);
                                    } else {
                                        setSelectedIndex((prev) => (prev === index ? null : index));
                                    }
                                }}
                                onHoverIn={() => setHoveredIndex(index)}
                                onHoverOut={() => setHoveredIndex((prev) => (prev === index ? null : prev))}
                            >
                                <View
                                    style={[
                                        styles.bar,
                                        {
                                            height: barHeight,
                                            borderRadius: layout.barRadius,
                                            backgroundColor: '#007AFF',
                                            opacity: value === 0 ? 0.2 : isDimmed ? 0.35 : 1,
                                        },
                                    ]}
                                />
                            </Pressable>
                        );
                    })}
                </View>
            </View>

            <View style={styles.axisRow}>
                {layout.tickLayouts.map((tick) => {
                    const point = displayData[tick.index];
                    if (!point) return null;
                    const isActive = activeIndex === tick.index;
                    return (
                        <Text
                            key={`${point.timestamp}-${tick.index}`}
                            numberOfLines={1}
                            style={[
                                styles.axisLabel,
                                isActive && styles.axisLabelActive,
                                {
                                    left: tick.left,
                                    width: tick.width,
                                    textAlign: tick.textAlign,
                                },
                            ]}
                        >
                            {formatLabel(point.timestamp)}
                        </Text>
                    );
                })}
            </View>
        </View>
    );
};
