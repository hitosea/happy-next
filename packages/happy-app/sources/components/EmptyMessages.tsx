import React from 'react';
import { View, Text, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { useSessionStatus, formatPathRelativeToHome } from '@/utils/sessionUtils';
import { useMachine, useSession } from '@/sync/storage';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { findBotByHomeSessionId, useBotStore } from '@/sync/bots/botStore';
import { BotAvatar } from '@/components/bots/BotVisuals';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 48,
    },
    iconContainer: {
        marginBottom: 12,
    },
    hostText: {
        fontSize: 18,
        color: theme.colors.text,
        textAlign: 'center',
        marginBottom: 4,
        ...Typography.default('semiBold'),
    },
    pathText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 24,
        ...Typography.default('regular'),
    },
    noMessagesText: {
        fontSize: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 8,
        ...Typography.default('regular'),
    },
    createdText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        lineHeight: 24,
        ...Typography.default(),
    },
}));

interface EmptyMessagesProps {
    sessionId: string;
}

const COMPACT_HEIGHT_THRESHOLD = 480;

function getOSIcon(os?: string): keyof typeof Ionicons.glyphMap {
    if (!os) return 'hardware-chip-outline';
    
    const osLower = os.toLowerCase();
    if (osLower.includes('darwin') || osLower.includes('mac')) {
        return 'laptop-outline';
    } else if (osLower.includes('win')) {
        return 'desktop-outline';
    } else if (osLower.includes('linux')) {
        return 'terminal-outline';
    }
    return 'hardware-chip-outline';
}

function formatRelativeTime(timestamp: number): string {
    const now = Date.now();
    const diffMs = now - timestamp;
    const diffMinutes = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMinutes / 60);
    const diffDays = Math.floor(diffHours / 24);
    
    if (diffMinutes < 1) {
        return t('time.justNow');
    } else if (diffMinutes < 60) {
        return t('time.minutesAgo', { count: diffMinutes });
    } else if (diffHours < 24) {
        return t('time.hoursAgo', { count: diffHours });
    } else {
        return t('sessionHistory.daysAgo', { count: diffDays });
    }
}

// Takes the id and subscribes itself, so the element the chat list holds stays the same while the
// session updates: a new element would re-render the whole list on every session change.
export function EmptyMessages({ sessionId }: EmptyMessagesProps) {
    const session = useSession(sessionId);
    return session ? <EmptyMessagesContent session={session} /> : null;
}

function EmptyMessagesContent({ session }: { session: Session }) {
    const { theme } = useUnistyles();
    const { height: windowHeight } = useWindowDimensions();
    const styles = stylesheet;
    const isCompactHeight = windowHeight < COMPACT_HEIGHT_THRESHOLD;
    const osIcon = getOSIcon(session.metadata?.os);
    const sessionStatus = useSessionStatus(session);
    const startedTime = formatRelativeTime(session.createdAt);
    const machine = useMachine(session.metadata?.machineId ?? '');
    const hostDisplayName = machine?.metadata?.displayName || session.metadata?.host;
    const bots = useBotStore((s) => s.bots);
    const homeBot = React.useMemo(() => findBotByHomeSessionId(bots, session.id), [bots, session.id]);

    return (
        <View style={styles.container}>
            {!isCompactHeight && (
                <>
                    {homeBot ? (
                        <View style={styles.iconContainer}>
                            <BotAvatar bot={homeBot} size={64} />
                        </View>
                    ) : (
                        <Ionicons
                            name={osIcon}
                            size={72}
                            color={theme.colors.textSecondary}
                            style={styles.iconContainer}
                        />
                    )}

                    {homeBot ? (
                        <>
                            <Text style={styles.hostText}>
                                {homeBot.config?.name || homeBot.slug}
                            </Text>
                            <Text style={styles.pathText}>
                                {`${hostDisplayName ? `${hostDisplayName} · ` : ''}${homeBot.scopeMode === 'global' ? '全局管理' : '指定范围'}`}
                            </Text>
                        </>
                    ) : (
                        <>
                            {hostDisplayName && (
                                <Text style={styles.hostText}>
                                    {hostDisplayName}
                                </Text>
                            )}

                            {session.metadata?.path && (
                                <Text style={styles.pathText}>
                                    {formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir)}
                                </Text>
                            )}
                        </>
                    )}
                </>
            )}
            
            <Text style={styles.noMessagesText}>
                {t('session.noMessagesYet')}
            </Text>

            {!isCompactHeight && (
                <Text style={styles.createdText}>
                    {t('session.createdAgo', { time: startedTime })}
                </Text>
            )}
        </View>
    );
}
