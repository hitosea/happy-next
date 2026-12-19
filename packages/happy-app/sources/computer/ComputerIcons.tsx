import Svg, { Path, Rect } from 'react-native-svg';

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
 * Custom 24x24 thin-line desktop monitor icon matching MachineRail's footer icon
 * family (AlarmIcon, TerminalIcon, SettingsIcon) on the 24 grid with 1.5 stroke.
 */
export const ComputerMonitorIcon = ({ size = 20, color, strokeWidth = 1.5 }: IconProps) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Rect
            x={3}
            y={4.5}
            width={18}
            height={12.5}
            rx={2.25}
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
        <Path
            d="M9 20.25h6M12 17v3.25"
            stroke={color}
            strokeWidth={strokeWidth}
            {...ROUND}
        />
    </Svg>
);
