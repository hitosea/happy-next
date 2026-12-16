import * as React from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';

export interface EditSquareIconProps {
    size?: number;
    color: string;
    style?: StyleProp<ViewStyle>;
}

const ICON_STYLE = { flexShrink: 0 } as const;

/**
 * Apple `square.and.pencil` style edit icon rendered via SVG so iOS, Android,
 * Web and Desktop share the exact same crisp glyph.
 */
export const EditSquareIcon = React.memo<EditSquareIconProps>(({ size = 24, color, style }) => {
    return (
        <Svg width={size} height={size} viewBox="0 0.2 24 24" fill="none" style={[ICON_STYLE, style]}>
            {/* Rounded open square */}
            <Path
                d="M12.25 4.5H6.25A2.75 2.75 0 0 0 3.5 7.25V17.75A2.75 2.75 0 0 0 6.25 20.5H16.75A2.75 2.75 0 0 0 19.5 17.75V11.75"
                stroke={color}
                strokeWidth={1.72}
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            {/* Diagonal pencil shaft and tapered tip */}
            <Path
                d="M16.8 5.6L10.1 12.3L9.25 14.42Q9.05 14.95 9.58 14.75L11.7 13.9L18.4 7.2Z"
                fill={color}
            />
            {/* Separated rounded eraser cap */}
            <Path
                d="M17.55 4.85L18.22 4.18A1.13 1.13 0 0 1 19.82 5.78L19.15 6.45Z"
                fill={color}
            />
        </Svg>
    );
});
