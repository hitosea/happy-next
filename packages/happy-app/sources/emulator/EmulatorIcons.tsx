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
 * Custom 24x24 stacked monitor + smartphone icon representing remote devices
 * (desktop computers & mobile devices), matching MachineRail's 1.5px round-stroke family.
 */
export const RemoteDevicesIcon = ({ size = 20, color, strokeWidth = 1.5 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {/* Monitor frame (open at bottom-right to leave clean room for the phone) */}
        <Path
            d="M12 15.25H4.75A2 2 0 0 1 2.75 13.25V6A2 2 0 0 1 4.75 4H17.25A2 2 0 0 1 19.25 6V8"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        {/* Monitor stand */}
        <Path
            d="M9.75 15.25v3.5M7 18.75h5"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        {/* Stacked smartphone in bottom-right */}
        <Rect
            x={14.5}
            y={10.25}
            width={6.75}
            height={10.5}
            rx={1.75}
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M17 18.25h1.75"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);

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

/**
 * Custom 24x24 minimalist fullscreen toggle icon matching the header icon set.
 */
export const FullscreenPanelIcon = ({
    size = 16,
    color,
    strokeWidth = 1.6,
    active = false,
}: IconProps & { active?: boolean }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {active ? (
            <>
                <Path d="M9 4.75V7.5A1.5 1.5 0 0 1 7.5 9H4.75" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M15 4.75V7.5A1.5 1.5 0 0 0 16.5 9h2.75" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M4.75 15H7.5A1.5 1.5 0 0 1 9 16.5v2.75" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M19.25 15H16.5A1.5 1.5 0 0 0 15 16.5v2.75" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
            </>
        ) : (
            <>
                <Path d="M4.75 9V6.25A1.5 1.5 0 0 1 6.25 4.75H9" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M15 4.75h2.75A1.5 1.5 0 0 1 19.25 6.25V9" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M19.25 15v2.75a1.5 1.5 0 0 1-1.5 1.5H15" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
                <Path d="M9 19.25H6.25a1.5 1.5 0 0 1-1.5-1.5V15" stroke={color} strokeWidth={strokeWidth} {...ROUND} />
            </>
        )}
    </Svg>
);

/**
 * Custom 24x24 terminal window icon matching MachineRail's TerminalIcon.
 */
export const TerminalDeviceIcon = ({ size = 17, color, strokeWidth = 1.6 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
            d="M5.25 20.25h13.5A2.25 2.25 0 0 0 21 18V6a2.25 2.25 0 0 0-2.25-2.25H5.25A2.25 2.25 0 0 0 3 6v12a2.25 2.25 0 0 0 2.25 2.25Z"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M6.75 8.25l3 2.25-3 2.25M11.25 12.75h3"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);
