import * as React from 'react';
import { View } from 'react-native';
import Animated, {
    cancelAnimation,
    Easing,
    useAnimatedStyle,
    useReducedMotion,
    useSharedValue,
    withRepeat,
    withSequence,
    withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

// The icons of a message's action bar, in one hand: ChatGPT's own glyphs for
// copy, read aloud and branch — filled outlines on a 24 grid, a 2-unit line
// with round ends, each filling its canvas — and the bar's passing states,
// playing equalizer, hover stop and queued, drawn to match.

type IconProps = { size: number; color: string };
const ICON_STYLE = { flexShrink: 0 } as const;

function FilledIcon(props: IconProps & { d: string; evenOdd?: boolean }) {
    return (
        <Svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" style={ICON_STYLE}>
            <Path
                d={props.d}
                fill={props.color}
                fillRule={props.evenOdd ? 'evenodd' : undefined}
                clipRule={props.evenOdd ? 'evenodd' : undefined}
            />
        </Svg>
    );
}

function StrokedIcon(props: IconProps & { children: React.ReactNode }) {
    return (
        <Svg
            width={props.size}
            height={props.size}
            viewBox="0 0 24 24"
            fill="none"
            stroke={props.color}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            style={ICON_STYLE}
        >
            {props.children}
        </Svg>
    );
}

const COPY = 'M12.7587 2H16.2413C17.0463 1.99999 17.7106 1.99998 18.2518 2.04419C18.8139 2.09012 19.3306 2.18868 19.816 2.43597C20.5686 2.81947 21.1805 3.43139 21.564 4.18404C21.8113 4.66937 21.9099 5.18608 21.9558 5.74817C22 6.28936 22 6.95372 22 7.75868V11.2413C22 12.0463 22 12.7106 21.9558 13.2518C21.9099 13.8139 21.8113 14.3306 21.564 14.816C21.1805 15.5686 20.5686 16.1805 19.816 16.564C19.3306 16.8113 18.8139 16.9099 18.2518 16.9558C17.8906 16.9853 17.4745 16.9951 16.9984 16.9984C16.9951 17.4745 16.9853 17.8906 16.9558 18.2518C16.9099 18.8139 16.8113 19.3306 16.564 19.816C16.1805 20.5686 15.5686 21.1805 14.816 21.564C14.3306 21.8113 13.8139 21.9099 13.2518 21.9558C12.7106 22 12.0463 22 11.2413 22H7.75868C6.95372 22 6.28936 22 5.74818 21.9558C5.18608 21.9099 4.66937 21.8113 4.18404 21.564C3.43139 21.1805 2.81947 20.5686 2.43597 19.816C2.18868 19.3306 2.09012 18.8139 2.04419 18.2518C1.99998 17.7106 1.99999 17.0463 2 16.2413V12.7587C1.99999 11.9537 1.99998 11.2894 2.04419 10.7482C2.09012 10.1861 2.18868 9.66937 2.43597 9.18404C2.81947 8.43139 3.43139 7.81947 4.18404 7.43598C4.66937 7.18868 5.18608 7.09012 5.74817 7.04419C6.10939 7.01468 6.52548 7.00487 7.00162 7.00162C7.00487 6.52548 7.01468 6.10939 7.04419 5.74817C7.09012 5.18608 7.18868 4.66937 7.43598 4.18404C7.81947 3.43139 8.43139 2.81947 9.18404 2.43597C9.66937 2.18868 10.1861 2.09012 10.7482 2.04419C11.2894 1.99998 11.9537 1.99999 12.7587 2ZM9.00176 7L11.2413 7C12.0463 6.99999 12.7106 6.99998 13.2518 7.04419C13.8139 7.09012 14.3306 7.18868 14.816 7.43598C15.5686 7.81947 16.1805 8.43139 16.564 9.18404C16.8113 9.66937 16.9099 10.1861 16.9558 10.7482C17 11.2894 17 11.9537 17 12.7587V14.9982C17.4455 14.9951 17.7954 14.9864 18.089 14.9624C18.5274 14.9266 18.7516 14.8617 18.908 14.782C19.2843 14.5903 19.5903 14.2843 19.782 13.908C19.8617 13.7516 19.9266 13.5274 19.9624 13.089C19.9992 12.6389 20 12.0566 20 11.2V7.8C20 6.94342 19.9992 6.36113 19.9624 5.91104C19.9266 5.47262 19.8617 5.24842 19.782 5.09202C19.5903 4.7157 19.2843 4.40973 18.908 4.21799C18.7516 4.1383 18.5274 4.07337 18.089 4.03755C17.6389 4.00078 17.0566 4 16.2 4H12.8C11.9434 4 11.3611 4.00078 10.911 4.03755C10.4726 4.07337 10.2484 4.1383 10.092 4.21799C9.7157 4.40973 9.40973 4.7157 9.21799 5.09202C9.1383 5.24842 9.07337 5.47262 9.03755 5.91104C9.01357 6.20463 9.00489 6.55447 9.00176 7ZM5.91104 9.03755C5.47262 9.07337 5.24842 9.1383 5.09202 9.21799C4.7157 9.40973 4.40973 9.7157 4.21799 10.092C4.1383 10.2484 4.07337 10.4726 4.03755 10.911C4.00078 11.3611 4 11.9434 4 12.8V16.2C4 17.0566 4.00078 17.6389 4.03755 18.089C4.07337 18.5274 4.1383 18.7516 4.21799 18.908C4.40973 19.2843 4.7157 19.5903 5.09202 19.782C5.24842 19.8617 5.47262 19.9266 5.91104 19.9624C6.36113 19.9992 6.94342 20 7.8 20H11.2C12.0566 20 12.6389 19.9992 13.089 19.9624C13.5274 19.9266 13.7516 19.8617 13.908 19.782C14.2843 19.5903 14.5903 19.2843 14.782 18.908C14.8617 18.7516 14.9266 18.5274 14.9624 18.089C14.9992 17.6389 15 17.0566 15 16.2V12.8C15 11.9434 14.9992 11.3611 14.9624 10.911C14.9266 10.4726 14.8617 10.2484 14.782 10.092C14.5903 9.7157 14.2843 9.40973 13.908 9.21799C13.7516 9.1383 13.5274 9.07337 13.089 9.03755C12.6389 9.00078 12.0566 9 11.2 9H7.8C6.94342 9 6.36113 9.00078 5.91104 9.03755Z';

const SPEAKER = 'M11.5 4.9099C11.5 4.47485 10.9828 4.24734 10.6621 4.54132L8.00147 6.98026C7.28592 7.63618 6.35049 8.00005 5.3798 8.00005C4.34162 8.00005 3.5 8.84166 3.5 9.87985V14.1202C3.5 15.1584 4.34161 16 5.3798 16C6.35049 16 7.28592 16.3639 8.00148 17.0198L10.6621 19.4588C10.9828 19.7527 11.5 19.5252 11.5 19.0902V4.9099ZM9.31068 3.06701C10.9142 1.59714 13.5 2.73463 13.5 4.9099V19.0902C13.5 21.2655 10.9142 22.403 9.31068 20.9331L6.65003 18.4941C6.30333 18.1763 5.85011 18 5.3798 18C3.23705 18 1.5 16.263 1.5 14.1202V9.87985C1.5 7.73709 3.23705 6.00005 5.3798 6.00005C5.85011 6.00005 6.30333 5.82375 6.65002 5.50595L9.31068 3.06701ZM19.8129 6.35661C20.2982 6.09309 20.9053 6.27292 21.1688 6.75829C22.0154 8.31756 22.4959 10.1042 22.4959 12C22.4959 13.8507 22.038 15.5974 21.2286 17.1301C20.9707 17.6185 20.3657 17.8053 19.8774 17.5474C19.389 17.2895 19.2022 16.6845 19.4601 16.1962C20.1212 14.9443 20.4959 13.5174 20.4959 12C20.4959 10.4457 20.1027 8.98623 19.4112 7.71258C19.1477 7.22722 19.3275 6.62013 19.8129 6.35661ZM15.7998 7.90044C16.2414 7.56875 16.8683 7.65783 17.2 8.09942C18.016 9.18588 18.5 10.5379 18.5 12C18.5 13.3126 18.1099 14.5372 17.439 15.5603C17.1361 16.0222 16.5162 16.1511 16.0544 15.8482C15.5925 15.5454 15.4636 14.9255 15.7665 14.4636C16.2302 13.7564 16.5 12.9112 16.5 12C16.5 10.9858 16.1657 10.0526 15.6008 9.30058C15.2691 8.85899 15.3582 8.23213 15.7998 7.90044Z';

const FORK = 'M19 14a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 1 1 0-2h2.495l-3.66-3.253a1 1 0 1 1 1.33-1.494L18 17.663V15a1 1 0 0 1 1-1Zm0-11a1 1 0 0 1 1 1v5a1 1 0 1 1-2 0V6.414l-4.605 4.607c-.59.588-.995 1.002-1.483 1.301a4.61 4.61 0 0 1-1.329.551c-.556.134-1.136.127-1.969.127H3a1 1 0 1 1 0-2h5.614c.928 0 1.23-.007 1.502-.072.265-.064.519-.168.751-.31.24-.147.456-.356 1.112-1.013L16.587 5H14a1 1 0 1 1 0-2h5Z';

// Two rounded sheets, the back one showing only where the front one leaves it.
export const CopyIcon = React.memo(function CopyIcon(props: IconProps) {
    return <FilledIcon {...props} d={COPY} />;
});

// A speaker with two sound waves.
export const SpeakerIcon = React.memo(function SpeakerIcon(props: IconProps) {
    return <FilledIcon {...props} d={SPEAKER} evenOdd />;
});

const BAR_EASING = Easing.inOut(Easing.ease);

// Three rounded equalizer bars bouncing smoothly while a message is being read aloud.
export const PlayingBarsIcon = React.memo(function PlayingBarsIcon(props: IconProps) {
    const reducedMotion = useReducedMotion();
    const b1 = useSharedValue(reducedMotion ? 0.55 : 0.35);
    const b2 = useSharedValue(0.95);
    const b3 = useSharedValue(0.45);

    React.useEffect(() => {
        if (reducedMotion) {
            b1.value = 0.55;
            b2.value = 0.95;
            b3.value = 0.45;
            return;
        }
        b1.value = withRepeat(
            withSequence(
                withTiming(0.95, { duration: 380, easing: BAR_EASING }),
                withTiming(0.50, { duration: 260, easing: BAR_EASING }),
                withTiming(0.35, { duration: 210, easing: BAR_EASING }),
            ),
            -1,
            false,
        );
        b2.value = withRepeat(
            withSequence(
                withTiming(0.32, { duration: 360, easing: BAR_EASING }),
                withTiming(0.95, { duration: 360, easing: BAR_EASING }),
            ),
            -1,
            false,
        );
        b3.value = withRepeat(
            withSequence(
                withTiming(0.92, { duration: 320, easing: BAR_EASING }),
                withTiming(0.28, { duration: 320, easing: BAR_EASING }),
                withTiming(0.45, { duration: 280, easing: BAR_EASING }),
            ),
            -1,
            false,
        );
        return () => {
            cancelAnimation(b1);
            cancelAnimation(b2);
            cancelAnimation(b3);
        };
    }, [reducedMotion, b1, b2, b3]);

    const s1 = useAnimatedStyle(() => ({ transform: [{ scaleY: b1.value }] }));
    const s2 = useAnimatedStyle(() => ({ transform: [{ scaleY: b2.value }] }));
    const s3 = useAnimatedStyle(() => ({ transform: [{ scaleY: b3.value }] }));

    const barWidth = Math.max(2, Math.round(props.size * 0.13 * 10) / 10);
    const barHeight = Math.round(props.size * 0.76);
    const gap = Math.max(2, Math.round(props.size * 0.13 * 10) / 10);
    const barBase = {
        width: barWidth,
        height: barHeight,
        borderRadius: barWidth,
        backgroundColor: props.color,
    };

    return (
        <View
            style={[
                ICON_STYLE,
                {
                    width: props.size,
                    height: props.size,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap,
                },
            ]}
        >
            <Animated.View style={[barBase, s1]} />
            <Animated.View style={[barBase, s2]} />
            <Animated.View style={[barBase, s3]} />
        </View>
    );
});

export const StopCircleIcon = React.memo(function StopCircleIcon(props: IconProps) {
    return (
        <Svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" style={ICON_STYLE}>
            <Circle cx={12} cy={12} r={9.5} stroke={props.color} strokeWidth={2} />
            <Rect x={8.5} y={8.5} width={7} height={7} rx={1.6} fill={props.color} />
        </Svg>
    );
});

export const ClockIcon = React.memo(function ClockIcon(props: IconProps) {
    return (
        <StrokedIcon {...props}>
            <Circle cx={12} cy={12} r={9.5} />
            <Path d="M12 7V12H16" />
        </StrokedIcon>
    );
});

// A line from the left that bends up-right into an arrow, with a second arrow
// leaving the bend down-right — "go on from here in a new session".
export const ForkIcon = React.memo(function ForkIcon(props: IconProps) {
    return <FilledIcon {...props} d={FORK} />;
});
