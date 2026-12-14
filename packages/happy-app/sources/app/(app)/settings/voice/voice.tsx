import React, { useState, useMemo, useCallback } from 'react';
import { View, FlatList, ScrollView, Platform, Pressable, ActivityIndicator, StyleSheet } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Text } from '@/components/StyledText';
import { useSettingMutable } from '@/sync/storage';
import { useUnistyles } from 'react-native-unistyles';
import {
    VOICES,
    DEFAULT_VOICE_TYPE,
    VOICE_LANGUAGE_FILTERS,
    type Voice,
    findVoiceByType,
    getVoiceName,
    getVoiceDescription,
    getVoiceLanguageFilterLabel,
    voiceLanguageGroupFromPreferred,
} from '@/constants/Voices';
import { useVoicePreview } from '@/hooks/useVoicePreview';
import { VoiceDetailSheet } from '@/components/VoiceDetailSheet';
import { t } from '@/text';
import { layout } from '@/components/layout';
import { SearchField } from '@/components/SearchField';

// On web, stop avatar taps from bubbling to the row (which would select + navigate).
const stopPropagation = (e: { stopPropagation: () => void }) => e.stopPropagation();
const webStopHandlers = Platform.OS === 'web'
    ? { onClick: stopPropagation, onPointerDown: stopPropagation, onTouchStart: stopPropagation }
    : {};

const LANGUAGE_LABEL_LOOKUP: Record<string, string> = Object.fromEntries(
    VOICE_LANGUAGE_FILTERS.map((f) => [f.code, `${f.labelZh} ${f.labelEn}`.toLowerCase()]),
);

// A single voice row: avatar + name/description, a preview (play/pause) button,
// and a checkmark when selected. Tapping the row selects; tapping the avatar opens
// the detail sheet; tapping preview only plays.
const VoiceRow = React.memo(function VoiceRow({
    voice,
    selected,
    showDivider,
    onSelect,
    onShowDetail,
}: {
    voice: Voice;
    selected: boolean;
    showDivider: boolean;
    onSelect: () => void;
    onShowDetail: () => void;
}) {
    const { isPlaying, loading, toggle } = useVoicePreview(voice.voiceType, voice.trialUrl);
    return (
        <Item
            title={[getVoiceName(voice), voice.flags].filter(Boolean).join(' ')}
            subtitle={getVoiceDescription(voice)}
            icon={
                <View {...webStopHandlers}>
                    <Pressable onPress={onShowDetail} hitSlop={6}>
                        {voice.avatar ? (
                            <Image
                                source={{ uri: voice.avatar }}
                                style={{ width: 48, height: 48, borderRadius: 24 }}
                                contentFit="cover"
                                transition={150}
                            />
                        ) : (
                            <View
                                style={{
                                    width: 48,
                                    height: 48,
                                    borderRadius: 24,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    backgroundColor: voice.gender === '女' ? 'rgba(255, 105, 180, 0.14)' : 'rgba(0, 122, 255, 0.14)',
                                }}
                            >
                                <Ionicons
                                    name="person"
                                    size={24}
                                    color={voice.gender === '女' ? '#E05A9A' : '#007AFF'}
                                />
                            </View>
                        )}
                    </Pressable>
                </View>
            }
            iconContainerStyle={{ width: 48, height: 48 }}
            rightElement={
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                    <Pressable
                        onPress={toggle}
                        hitSlop={8}
                        accessibilityLabel={t('settingsVoice.voicePreview')}
                    >
                        {loading ? (
                            <View style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
                                <ActivityIndicator size="small" color="#007AFF" />
                            </View>
                        ) : (
                            <Ionicons
                                name={isPlaying ? 'pause-circle' : 'play-circle-outline'}
                                size={28}
                                color="#007AFF"
                            />
                        )}
                    </Pressable>
                    {selected ? (
                        <Ionicons name="checkmark-circle" size={24} color="#007AFF" />
                    ) : null}
                </View>
            }
            onPress={onSelect}
            showChevron={false}
            showDivider={showDivider}
        />
    );
});

export default function VoiceSelectionScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const [voiceAssistantVoice, setVoiceAssistantVoice] = useSettingMutable('voiceAssistantVoice');
    const [voiceAssistantLanguage] = useSettingMutable('voiceAssistantLanguage');
    const [selectedLang, setSelectedLang] = useState<string | null>(() =>
        voiceLanguageGroupFromPreferred(voiceAssistantLanguage),
    );
    const [searchQuery, setSearchQuery] = useState('');
    const [detailVoice, setDetailVoice] = useState<Voice | null>(null);
    const [detailVisible, setDetailVisible] = useState(false);

    const filteredVoices = useMemo(() => {
        const base = selectedLang
            ? VOICES.filter((v) => v.languageGroup === selectedLang)
            : VOICES;
        const q = searchQuery.trim().toLowerCase();
        if (!q) return base;
        return base.filter(
            (v) =>
                v.name.toLowerCase().includes(q) ||
                v.nameEn.toLowerCase().includes(q) ||
                v.description.toLowerCase().includes(q) ||
                v.descriptionEn.toLowerCase().includes(q) ||
                v.voiceType.toLowerCase().includes(q) ||
                v.language.toLowerCase().includes(q) ||
                (LANGUAGE_LABEL_LOOKUP[v.languageGroup] ?? '').includes(q),
        );
    }, [selectedLang, searchQuery]);

    const handleSelect = useCallback((voiceType: string | null) => {
        setVoiceAssistantVoice(voiceType);
        router.back();
    }, [setVoiceAssistantVoice, router]);

    const handleShowDetail = useCallback((voice: Voice) => {
        setDetailVoice(voice);
        setDetailVisible(true);
    }, []);

    const defaultVoice = useMemo(() => findVoiceByType(DEFAULT_VOICE_TYPE), []);

    const isIOS = Platform.OS === 'ios';
    const cardHorizontalMargin = isIOS ? 16 : 12;

    const listHeader = useMemo(() => (
        <View style={styles.centeredColumn}>
            {/* Search Header */}
            <View style={{ paddingTop: 12, paddingBottom: 16 }}>
                <SearchField
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={t('settingsVoice.voiceSearchPlaceholder')}
                    style={{ marginHorizontal: cardHorizontalMargin }}
                />
            </View>

            {/* Horizontal Language Filter Chips */}
            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{
                    paddingHorizontal: cardHorizontalMargin,
                    paddingBottom: 12,
                    gap: 8,
                    alignItems: 'center',
                }}
            >
                <Pressable
                    onPress={() => setSelectedLang(null)}
                    style={[
                        styles.chip,
                        {
                            backgroundColor: selectedLang === null ? '#007AFF' : theme.colors.surface,
                            borderColor: selectedLang === null ? '#007AFF' : theme.colors.divider,
                        },
                    ]}
                >
                    <Text
                        style={[
                            styles.chipText,
                            { color: selectedLang === null ? '#FFFFFF' : theme.colors.text },
                        ]}
                    >
                        {`${t('settingsVoice.voiceAllLanguages')} (${VOICES.length})`}
                    </Text>
                </Pressable>

                {VOICE_LANGUAGE_FILTERS.map((filter) => {
                    const active = selectedLang === filter.code;
                    return (
                        <Pressable
                            key={filter.code}
                            onPress={() => setSelectedLang(filter.code)}
                            style={[
                                styles.chip,
                                {
                                    backgroundColor: active ? '#007AFF' : theme.colors.surface,
                                    borderColor: active ? '#007AFF' : theme.colors.divider,
                                },
                            ]}
                        >
                            <Text
                                style={[
                                    styles.chipText,
                                    { color: active ? '#FFFFFF' : theme.colors.text },
                                ]}
                            >
                                {`${filter.flag ? `${filter.flag} ` : ''}${getVoiceLanguageFilterLabel(filter)} (${filter.count})`}
                            </Text>
                        </Pressable>
                    );
                })}
            </ScrollView>

            {/* Default option (shown when not searching and showing All or matching language) */}
            {!searchQuery && (
                <ItemGroup containerStyle={{ marginTop: 4 }}>
                    <Item
                        title={t('settingsVoice.voiceDefault')}
                        subtitle={
                            defaultVoice
                                ? [getVoiceName(defaultVoice), defaultVoice.flags].filter(Boolean).join(' ')
                                : undefined
                        }
                        icon={<Ionicons name="mic-outline" size={29} color="#8E8E93" />}
                        rightElement={
                            voiceAssistantVoice === null ? (
                                <Ionicons name="checkmark-circle" size={24} color="#007AFF" />
                            ) : null
                        }
                        onPress={() => handleSelect(null)}
                        showChevron={false}
                        showDivider={false}
                    />
                </ItemGroup>
            )}

            {/* Section Title */}
            <View style={{ paddingHorizontal: cardHorizontalMargin + 12, paddingTop: 16, paddingBottom: 6 }}>
                <Text
                    style={{
                        fontSize: 13,
                        fontWeight: '500',
                        color: theme.colors.textSecondary,
                        textTransform: 'uppercase',
                    }}
                >
                    {t('settingsVoice.voiceSelectTitle')}
                </Text>
            </View>
        </View>
    ), [searchQuery, selectedLang, voiceAssistantVoice, defaultVoice, theme.colors, cardHorizontalMargin, handleSelect]);

    const listFooter = useMemo(() => (
        <View style={[styles.centeredColumn, { paddingHorizontal: cardHorizontalMargin + 12, paddingTop: 8, paddingBottom: 32 }]}>
            <Text style={{ fontSize: 13, color: theme.colors.textSecondary }}>
                {t('settingsVoice.voiceFooter', { count: filteredVoices.length })}
            </Text>
        </View>
    ), [filteredVoices.length, theme.colors.textSecondary, cardHorizontalMargin]);

    const renderItem = useCallback(({ item, index }: { item: Voice; index: number }) => {
        const isFirst = index === 0;
        const isLast = index === filteredVoices.length - 1;
        return (
            <View style={styles.centeredColumn}>
                <View
                    style={{
                        marginHorizontal: cardHorizontalMargin,
                        backgroundColor: theme.colors.surface,
                        borderTopLeftRadius: isFirst ? 12 : 0,
                        borderTopRightRadius: isFirst ? 12 : 0,
                        borderBottomLeftRadius: isLast ? 12 : 0,
                        borderBottomRightRadius: isLast ? 12 : 0,
                        overflow: 'hidden',
                    }}
                >
                    <VoiceRow
                        voice={item}
                        selected={voiceAssistantVoice === item.voiceType}
                        showDivider={!isLast}
                        onSelect={() => handleSelect(item.voiceType)}
                        onShowDetail={() => handleShowDetail(item)}
                    />
                </View>
            </View>
        );
    }, [filteredVoices.length, cardHorizontalMargin, theme.colors.surface, voiceAssistantVoice, handleSelect, handleShowDetail]);

    return (
        <>
            <FlatList
                style={{ flex: 1, backgroundColor: theme.colors.groupped.background }}
                contentContainerStyle={{ paddingBottom: Platform.select({ ios: 34, default: 16 }), paddingTop: 0 }}
                contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                showsVerticalScrollIndicator={true}
                data={filteredVoices}
                keyExtractor={(item) => item.voiceType}
                renderItem={renderItem}
                ListHeaderComponent={listHeader}
                ListFooterComponent={listFooter}
                initialNumToRender={16}
                maxToRenderPerBatch={12}
                windowSize={7}
                removeClippedSubviews={Platform.OS !== 'web'}
                keyboardShouldPersistTaps="handled"
            />

            <VoiceDetailSheet
                visible={detailVisible}
                voice={detailVoice}
                selected={detailVoice !== null && voiceAssistantVoice === detailVoice.voiceType}
                onClose={() => setDetailVisible(false)}
                onClosed={() => setDetailVoice(null)}
                onUse={(voiceType) => {
                    setDetailVisible(false);
                    handleSelect(voiceType);
                }}
            />
        </>
    );
}

const styles = StyleSheet.create({
    centeredColumn: {
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
    },
    chip: {
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 999,
        borderWidth: StyleSheet.hairlineWidth,
    },
    chipText: {
        fontSize: 13,
        fontWeight: '500',
    },
});
