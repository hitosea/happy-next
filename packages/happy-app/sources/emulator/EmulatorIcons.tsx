import Svg, { Circle, Path, Rect } from 'react-native-svg';

interface IconProps {
    size?: number;
    color: string;
    strokeWidth?: number;
}

const ROUND = {
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
} as const;

/**
 * Custom 24x24 smartphone icon matching MachineRail's 1.5px round-stroke family
 * (AlarmIcon, TerminalIcon, SettingsIcon).
 */
export const EmulatorPhoneIcon = ({ size = 20, color, strokeWidth = 1.5 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Rect
            x={6.25}
            y={2.75}
            width={11.5}
            height={18.5}
            rx={2.5}
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M10.5 5.75h3"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M10 18.25h4"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);

/**
 * Custom 24x24 portrait <-> landscape rotation icon.
 */
export const RotateOrientationIcon = ({
    size = 17,
    color,
    strokeWidth = 1.6,
    landscape = false,
}: IconProps & { landscape?: boolean }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {landscape ? (
            <>
                <Rect
                    x={3.75}
                    y={10.75}
                    width={13}
                    height={9.25}
                    rx={2}
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
                <Path
                    d="M19.75 9.25A6.75 6.75 0 0 0 13 3.75"
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
                <Path
                    d="M15.25 2 13 3.75 15 5.75"
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
            </>
        ) : (
            <>
                <Rect
                    x={4}
                    y={7.25}
                    width={9.25}
                    height={13}
                    rx={2}
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
                <Path
                    d="M7.75 17.75h1.75"
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
                <Path
                    d="M13 4.25A6.75 6.75 0 0 1 19.75 11"
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
                <Path
                    d="M17.5 9.25 19.75 11.5 21.75 9.25"
                    stroke={color}
                    strokeWidth={strokeWidth}
                    {...ROUND}
                />
            </>
        )}
    </Svg>
);

/**
 * Custom 24x24 activity/event log icon paired with RotateOrientationIcon and CloseIcon.
 */
export const ActivityLogIcon = ({ size = 17, color, strokeWidth = 1.6 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Circle cx={5.25} cy={7} r={1} fill={color} />
        <Path d="M9 7h10.25" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
        <Circle cx={5.25} cy={12} r={1} fill={color} />
        <Path d="M9 12h7.75" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
        <Circle cx={5.25} cy={17} r={1} fill={color} />
        <Path d="M9 17h10.25" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
    </Svg>
);

/**
 * Custom 24x24 refresh icon matching the header icon set.
 */
export const RefreshDevicesIcon = ({ size = 17, color, strokeWidth = 1.6 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
            d="M19.25 12a7.25 7.25 0 1 1-2.12-5.13"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M19.25 4.75v4h-4"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);

/**
 * Custom 24x24 close icon matching the header icon set.
 */
export const ClosePanelIcon = ({ size = 17, color, strokeWidth = 1.6 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
            d="M6.5 6.5l11 11M17.5 6.5l-11 11"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);
