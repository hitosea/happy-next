import React from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Item } from './Item';
import { ItemGroup } from './ItemGroup';
import { useUnistyles } from 'react-native-unistyles';
import { useUpdates } from '@/hooks/useUpdates';
import { useChangelog } from '@/hooks/useChangelog';
import { useNativeUpdate } from '@/hooks/useNativeUpdate';
import { useRouter } from 'expo-router';
import { Platform } from 'react-native';
import { t } from '@/text';
import { openExternalUrl } from '@/utils/tauri';

// As far from the inbox's first section title as one section's last row is from the next's.
const BANNER_STYLE = { marginBottom: 12 };
// InboxView pads its top by 5pt on iOS (6pt elsewhere) to align a 32pt section header's text at 12pt.
// Add the remaining gap here so the banner card sits at 12pt on iOS/Android (matching SessionsSearchField)
// and 20px on Web for comfortable breathing room below the solid desktop/web header.
const BANNER_HEADER_SPACE = { paddingTop: Platform.select({ ios: 7, web: 14, default: 6 }) };

export const UpdateBanner = React.memo(() => {
    const { theme } = useUnistyles();
    const { updateAvailable, reloadApp } = useUpdates();
    const { hasUnread, markAsRead } = useChangelog();
    const updateUrl = useNativeUpdate();
    const router = useRouter();

    // Show native app update banner (highest priority)
    if (updateUrl) {
        const handleOpenStore = async () => {
            try {
                await openExternalUrl(updateUrl);
            } catch (error) {
                console.error('Error opening app store:', error);
            }
        };

        return (
            <ItemGroup style={BANNER_STYLE} headerStyle={BANNER_HEADER_SPACE}>
                <Item
                    title={t('updateBanner.nativeUpdateAvailable')}
                    subtitle={Platform.OS === 'ios' ? t('updateBanner.tapToUpdateAppStore') : t('updateBanner.tapToUpdatePlayStore')}
                    icon={<Ionicons name="download-outline" size={28} color={theme.colors.success} />}
                    showChevron={true}
                    onPress={handleOpenStore}
                />
            </ItemGroup>
        );
    }

    // Show OTA update banner if available (second priority)
    if (updateAvailable) {
        return (
            <ItemGroup style={BANNER_STYLE} headerStyle={BANNER_HEADER_SPACE}>
                <Item
                    title={t('updateBanner.updateAvailable')}
                    subtitle={t('updateBanner.pressToApply')}
                    icon={<Ionicons name="download-outline" size={28} color={theme.colors.success} />}
                    showChevron={false}
                    onPress={reloadApp}
                />
            </ItemGroup>
        );
    }

    // Show changelog banner if there are unread changelog entries (lowest priority)
    if (hasUnread) {
        return (
            <ItemGroup style={BANNER_STYLE} headerStyle={BANNER_HEADER_SPACE}>
                <Item
                    title={t('updateBanner.whatsNew')}
                    subtitle={t('updateBanner.seeLatest')}
                    icon={<Ionicons name="sparkles-outline" size={28} color={theme.colors.text} />}
                    showChevron={true}
                    onPress={() => {
                        router.push('/changelog');
                        setTimeout(() => {
                            markAsRead();
                        }, 1000);
                    }}
                />
            </ItemGroup>
        );
    }

    return null;
});
