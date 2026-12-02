import * as React from 'react';
import { Platform, Pressable, Text, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { Tooltip } from '@/components/Tooltip';
import { Typography } from '@/constants/Typography';

export interface TruncatedDetailItemProps {
    title: string;
    detail: string;
    /** Optional formatted text shown inside the Tooltip bubble when `detail` is truncated. Defaults to `detail`. */
    tooltipLabel?: string;
    detailEllipsizeMode?: 'head' | 'middle' | 'tail' | 'clip';
    showDivider?: boolean;
}

/**
 * An Item row whose right-hand `detail` text detects single-line ellipsis truncation and shows
 * a Tooltip (on press on touch/narrow screens, and on hover on desktop) ONLY when truncated.
 */
export const TruncatedDetailItem = React.memo(function TruncatedDetailItem({
    title,
    detail,
    tooltipLabel,
    detailEllipsizeMode = 'tail',
    showDivider = true,
}: TruncatedDetailItemProps) {
    const styles = stylesheet;
    const { width: windowWidth } = useWindowDimensions();
    const detailRef = React.useRef<Text>(null);
    const [webTruncated, setWebTruncated] = React.useState(false);
    const [visibleWidth, setVisibleWidth] = React.useState(0);
    const [naturalWidth, setNaturalWidth] = React.useState(0);

    const checkWebTruncation = React.useCallback(() => {
        if (Platform.OS !== 'web') return;
        const node = detailRef.current as unknown as HTMLElement | null;
        if (!node || typeof node.scrollWidth !== 'number') return;
        const truncated = node.scrollWidth > node.clientWidth + 1;
        setWebTruncated((prev) => (prev === truncated ? prev : truncated));
    }, []);

    React.useEffect(() => {
        if (Platform.OS !== 'web') return;
        const raf = requestAnimationFrame(checkWebTruncation);
        return () => cancelAnimationFrame(raf);
    }, [detail, windowWidth, checkWebTruncation]);

    const handleVisibleLayout = React.useCallback((event: LayoutChangeEvent) => {
        if (Platform.OS === 'web') {
            checkWebTruncation();
            return;
        }
        const width = event.nativeEvent.layout.width;
        setVisibleWidth((prev) => (Math.abs(prev - width) < 0.5 ? prev : width));
    }, [checkWebTruncation]);

    const handleNaturalLayout = React.useCallback((event: LayoutChangeEvent) => {
        const width = event.nativeEvent.layout.width;
        setNaturalWidth((prev) => (Math.abs(prev - width) < 0.5 ? prev : width));
    }, []);

    const isTruncated = Platform.OS === 'web'
        ? webTruncated
        : (naturalWidth > 0 && visibleWidth > 0 && naturalWidth > visibleWidth + 1);

    return (
        <View style={styles.host}>
            {Platform.OS !== 'web' && (
                <View style={styles.hiddenMeasureHost} pointerEvents="none" accessible={false}>
                    <Text style={styles.detailText} numberOfLines={1} onLayout={handleNaturalLayout}>
                        {detail}
                    </Text>
                </View>
            )}
            <Tooltip
                label={tooltipLabel ?? detail}
                placement="above"
                triggerOnPress
                multiline
                disabled={!isTruncated}
            >
                {(trigger, anchorRef) => (
                    <Pressable
                        {...(isTruncated ? trigger : {})}
                        disabled={!isTruncated}
                        style={({ pressed }) => [isTruncated && pressed && styles.pressed]}
                    >
                        <Item
                            title={title}
                            showChevron={false}
                            showDivider={showDivider}
                            rightElement={(
                                <View ref={anchorRef} collapsable={false} style={styles.detailWrap}>
                                    <Text
                                        ref={detailRef}
                                        style={styles.detailText}
                                        numberOfLines={1}
                                        ellipsizeMode={detailEllipsizeMode}
                                        onLayout={handleVisibleLayout}
                                    >
                                        {detail}
                                    </Text>
                                </View>
                            )}
                        />
                    </Pressable>
                )}
            </Tooltip>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    host: {
        position: 'relative',
    },
    hiddenMeasureHost: {
        position: 'absolute',
        left: 0,
        top: 0,
        width: 9999,
        flexDirection: 'row',
        opacity: 0,
    },
    pressed: {
        backgroundColor: theme.colors.surfacePressedOverlay,
    },
    detailWrap: {
        flexShrink: 1,
        minWidth: 0,
    },
    detailText: {
        ...Typography.default('regular'),
        color: theme.colors.textSecondary,
        fontSize: 17,
        letterSpacing: -0.41,
        flexShrink: 1,
    },
}));
