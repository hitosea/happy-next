import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { showCopiedToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { t } from '@/text';
import type { AgentChoice } from '@/utils/agentChoice';
import { getAgentCliInstallGuide } from '@/utils/agentCliInstallGuide';

/** Shows install instructions for an uninstalled agent CLI on the target machine. */
export function showAgentCliInstallModal(agent: AgentChoice, platform?: string | null) {
    Modal.show({ component: AgentCliInstallModalContent, props: { agent, platform } });
}

function AgentCliInstallModalContent({
    agent,
    platform,
    onClose,
}: {
    agent: AgentChoice;
    platform?: string | null;
    onClose: () => void;
}) {
    const { theme } = useUnistyles();
    const guide = getAgentCliInstallGuide(agent, platform);
    const agentName = t(`agentInput.agent.${agent}`);
    const platformLabel = guide.isWindows ? 'Windows (PowerShell)' : 'macOS / Linux';

    const handleCopy = React.useCallback(async () => {
        await Clipboard.setStringAsync(guide.command);
        showCopiedToast();
    }, [guide.command]);

    return (
        <View style={styles.container}>
            <Text style={styles.title}>{t('cliUpdate.installTitle', { name: agentName })}</Text>
            <Text style={styles.subtitle}>{t('cliUpdate.installSubtitle', { platform: platformLabel })}</Text>

            <View style={styles.body}>
                <Pressable
                    style={({ pressed }) => [styles.commandBox, pressed && styles.pressed]}
                    onPress={handleCopy}
                    accessibilityRole="button"
                >
                    <Text style={styles.commandText} selectable>{guide.command}</Text>
                    <Ionicons style={styles.copyIcon} name="copy-outline" size={16} color={theme.colors.textSecondary} />
                </Pressable>

                <View style={styles.hintBox}>
                    <Text style={styles.hintText}>{t(`cliUpdate.installHint.${agent}`)}</Text>
                </View>

                <Pressable
                    style={({ pressed }) => [styles.linkRow, pressed && styles.pressed]}
                    onPress={() => void WebBrowser.openBrowserAsync(guide.docsUrl)}
                    hitSlop={8}
                    accessibilityRole="link"
                >
                    <Text style={styles.linkText}>{t('cliUpdate.installDocs')}</Text>
                    <Ionicons name="open-outline" size={14} color={theme.colors.textLink} />
                </Pressable>

                <Text style={styles.refreshNote}>{t('cliUpdate.installRefreshHint')}</Text>
            </View>

            <View style={styles.buttons}>
                <Pressable
                    style={({ pressed }) => [styles.button, styles.buttonSecondary, pressed && styles.pressed]}
                    onPress={handleCopy}
                >
                    <Text style={styles.buttonSecondaryText}>{t('cliUpdate.copyCommand')}</Text>
                </Pressable>
                <Pressable
                    style={({ pressed }) => [styles.button, styles.buttonPrimary, pressed && styles.pressed]}
                    onPress={onClose}
                >
                    <Text style={styles.buttonPrimaryText}>{t('common.ok')}</Text>
                </Pressable>
            </View>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        width: 340,
        maxWidth: '100%',
        borderRadius: 16,
        padding: 20,
        borderWidth: 1,
        borderColor: theme.colors.modal.border,
        backgroundColor: theme.colors.surface,
    },
    title: {
        fontSize: 17,
        textAlign: 'center',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 13,
        textAlign: 'center',
        marginTop: 6,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    body: {
        marginTop: 16,
        gap: 10,
    },
    commandBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        backgroundColor: theme.colors.surfaceHigh,
    },
    commandText: {
        flex: 1,
        flexShrink: 1,
        minWidth: 0,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.mono(),
        _web: {
            overflowWrap: 'anywhere',
            wordBreak: 'break-word',
        },
    },
    copyIcon: {
        flexShrink: 0,
    },
    hintBox: {
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 9,
        backgroundColor: theme.colors.surfaceHigh,
    },
    hintText: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    linkRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        paddingVertical: 2,
    },
    linkText: {
        fontSize: 14,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
    refreshNote: {
        fontSize: 12,
        lineHeight: 17,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    buttons: {
        flexDirection: 'row',
        gap: 10,
        marginTop: 18,
    },
    button: {
        flex: 1,
        minHeight: 44,
        paddingVertical: 12,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    buttonSecondary: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    buttonSecondaryText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    buttonPrimary: {
        backgroundColor: theme.colors.button.primary.background,
    },
    buttonPrimaryText: {
        fontSize: 15,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    pressed: {
        opacity: 0.7,
    },
}));
