import * as React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { useUnistyles } from 'react-native-unistyles';
import type { CrossMachineAgent } from 'happy-wire';

const AGENT_ICONS: Record<CrossMachineAgent, any> = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
    qodercn: require('@/assets/images/icon-qoder.png'),
};

// Mirrors the optical scaling in `AgentInput.tsx`:
// Codex and Antigravity span edge-to-edge, Qoder slightly less, while Claude/Gemini/DeepSeek
// carry internal padding, so each artwork is scaled to read at the same visual weight.
const AGENT_ARTWORK_SCALE: Record<CrossMachineAgent, number> = {
    claude: 1,
    gemini: 1,
    deepseek: 1,
    qoder: 16 / 18,
    qodercn: 16 / 18,
    codex: 15 / 18,
    antigravity: 15 / 18,
};

const MONOCHROME_AGENTS = new Set<CrossMachineAgent>(['codex', 'qoder', 'qodercn']);

export const CrossMachineAgentIcon = React.memo<{
    agent: CrossMachineAgent;
    slotSize?: number;
}>(({ agent, slotSize = 26 }) => {
    const { theme } = useUnistyles();
    const artworkSize = Math.round(slotSize * (AGENT_ARTWORK_SCALE[agent] ?? 1));
    const shouldTint = MONOCHROME_AGENTS.has(agent);

    return (
        <View
            style={{
                width: slotSize,
                height: slotSize,
                alignItems: 'center',
                justifyContent: 'center',
            }}
        >
            <Image
                source={AGENT_ICONS[agent]}
                style={{ width: artworkSize, height: artworkSize }}
                contentFit="contain"
                tintColor={shouldTint ? theme.colors.text : undefined}
            />
        </View>
    );
});
