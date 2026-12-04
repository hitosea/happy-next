import * as React from 'react';
import Svg, { Path } from 'react-native-svg';

export interface McpIconProps {
    size?: number;
    color?: string;
    strokeWidth?: number;
}

/**
 * Official Model Context Protocol (MCP) icon drawn with clean uniform centerline strokes
 * so its line weight matches Ionicons outline icons (e.g. alarm-outline) in headers.
 */
export const McpIcon = React.memo<McpIconProps>(({
    size = 22,
    color = 'currentColor',
    strokeWidth = 1.8,
}) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path
            d="M2.39 11.19L11.39 2.19A3.2 3.2 0 0 1 15.91 6.71L9.11 13.51"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        />
        <Path
            d="M13.65 4.45L6.85 11.25A3.2 3.2 0 0 0 11.37 15.77L18.17 8.97"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        />
        <Path
            d="M15.91 6.71A3.2 3.2 0 0 1 20.43 11.23L12.23 19.43A1.15 1.15 0 0 0 12.23 21.06L13.85 22.68"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </Svg>
));
