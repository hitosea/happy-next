import * as React from 'react';
import { type StyleProp, type ViewStyle } from 'react-native';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withDelay, withSequence, withTiming } from 'react-native-reanimated';
import { StyleSheet } from 'react-native-unistyles';

// A session row the list jumped to (see sessionListJump) flashes the press tint once, so the eye
// finds where it landed: in quickly, held, then faded out.
type FlashTrigger = () => void;

const listenersBySessionId = new Map<string, Set<FlashTrigger>>();

export function flashSessionRow(sessionId: string) {
    const triggers = listenersBySessionId.get(sessionId);
    if (!triggers) return;
    for (const trigger of triggers) {
        trigger();
    }
}

const SessionRowFlashOverlay = React.memo(({ flashKey, style, onDone }: {
    flashKey: number;
    style?: StyleProp<ViewStyle>;
    onDone: () => void;
}) => {
    const opacity = useSharedValue(0);

    React.useEffect(() => {
        opacity.value = withSequence(
            withTiming(1, { duration: 120 }),
            withDelay(300, withTiming(0, { duration: 700 }, (finished) => {
                if (finished) {
                    runOnJS(onDone)();
                }
            })),
        );
    }, [flashKey, opacity, onDone]);

    const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

    return (
        <Animated.View
            pointerEvents="none"
            {...({ dataSet: { srFlash: 'true' } } as any)}
            style={[styles.flash, style, animatedStyle]}
        />
    );
});
SessionRowFlashOverlay.displayName = 'SessionRowFlashOverlay';

/**
 * The flash of one session row, laid over its background like PressHighlight: put it first among
 * the pressable's children, with `style` taking the pressable's corner radii.
 *
 * Mounts zero Reanimated SharedValues or Animated.Views at rest so large session lists do not hold
 * dozens of idle worklets.
 */
export const SessionRowFlash = React.memo(({ sessionId, style }: { sessionId: string; style?: StyleProp<ViewStyle> }) => {
    const [flashKey, setFlashKey] = React.useState(0);

    React.useEffect(() => {
        const trigger: FlashTrigger = () => {
            setFlashKey((current) => current + 1);
        };
        let set = listenersBySessionId.get(sessionId);
        if (!set) {
            set = new Set();
            listenersBySessionId.set(sessionId, set);
        }
        set.add(trigger);
        return () => {
            const current = listenersBySessionId.get(sessionId);
            if (!current) return;
            current.delete(trigger);
            if (current.size === 0) {
                listenersBySessionId.delete(sessionId);
            }
        };
    }, [sessionId]);

    const handleDone = React.useCallback(() => {
        setFlashKey(0);
    }, []);

    if (flashKey === 0) {
        return null;
    }

    return <SessionRowFlashOverlay flashKey={flashKey} style={style} onDone={handleDone} />;
});
SessionRowFlash.displayName = 'SessionRowFlash';

const styles = StyleSheet.create((theme) => ({
    flash: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: theme.colors.surfaceRipple,
    },
}));
