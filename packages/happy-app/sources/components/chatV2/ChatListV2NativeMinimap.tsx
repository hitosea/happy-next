import * as React from 'react';
import {
    ActivityIndicator,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { LandmarkItemV2, MainSeq, MessageLandmarkV2 } from '../../sync/chatV2/contracts';
import { findNearestLandmarkMainSeq } from './chatV2NativeAdapter';

export interface ChatListV2NativeMinimapProps {
    visible: boolean;
    firstStableFrameNotified: boolean;
    landmarks: readonly LandmarkItemV2[];
    landmarksLoading: boolean;
    landmarksHasMore: boolean;
    activeAnchorMainSeq: number;
    onJumpToMainSeq: (mainSeq: MainSeq) => void;
    onLoadOlderLandmarks: () => void;
    onClose: () => void;
    topOffset?: number;
    bottomOffset?: number;
    dark?: boolean;
}

function getLandmarkColor(kind: MessageLandmarkV2): string {
    switch (kind) {
        case 'prompt':
            return '#007AFF';
        case 'question':
            return '#FF9500';
        case 'question-answer':
            return '#34C759';
        case 'preview':
            return '#5856D6';
        case 'preview-answer':
            return '#AF52DE';
        case 'resource':
            return '#00C7BE';
    }
}

function getLandmarkLabel(kind: MessageLandmarkV2): string {
    switch (kind) {
        case 'prompt':
            return 'Prompt';
        case 'question':
            return 'Question';
        case 'question-answer':
            return 'Answer';
        case 'preview':
            return 'Preview';
        case 'preview-answer':
            return 'Preview Ready';
        case 'resource':
            return 'Resource';
    }
}

export const ChatListV2NativeMinimap = React.memo(function ChatListV2NativeMinimap(
    props: ChatListV2NativeMinimapProps,
) {
    const {
        visible,
        firstStableFrameNotified,
        landmarks,
        landmarksLoading,
        landmarksHasMore,
        activeAnchorMainSeq,
        onJumpToMainSeq,
        onLoadOlderLandmarks,
        onClose,
        topOffset = 84,
        bottomOffset = 96,
        dark = false,
    } = props;

    const nearestMainSeq = React.useMemo(
        () => findNearestLandmarkMainSeq(landmarks, activeAnchorMainSeq),
        [landmarks, activeAnchorMainSeq],
    );

    if (!visible) {
        return null;
    }

    return (
        <View
            testID="chat-v2-minimap-panel"
            style={[
                styles.panel,
                dark && styles.panelDark,
                { top: topOffset, bottom: bottomOffset },
            ]}
        >
            <View style={styles.header}>
                <View style={styles.headerTitleGroup}>
                    <Ionicons name="map-outline" size={15} color="#007AFF" />
                    <Text style={[styles.headerTitle, dark && styles.textDark]}>
                        Landmarks ({landmarks.length})
                    </Text>
                </View>
                <Pressable
                    testID="chat-v2-minimap-close"
                    onPress={onClose}
                    hitSlop={8}
                    style={styles.closeButton}
                >
                    <Ionicons name="close" size={16} color={dark ? '#AEAEB2' : '#636366'} />
                </Pressable>
            </View>

            {!firstStableFrameNotified ? (
                <View style={styles.emptyState}>
                    <ActivityIndicator size="small" color="#007AFF" />
                    <Text style={[styles.emptyText, dark && styles.subtextDark]}>
                        Waiting for first stable frame...
                    </Text>
                </View>
            ) : landmarksLoading && landmarks.length === 0 ? (
                <View style={styles.emptyState}>
                    <ActivityIndicator size="small" color="#007AFF" />
                    <Text style={[styles.emptyText, dark && styles.subtextDark]}>
                        Loading landmarks...
                    </Text>
                </View>
            ) : landmarks.length === 0 ? (
                <View style={styles.emptyState}>
                    <Text style={[styles.emptyText, dark && styles.subtextDark]}>
                        No landmarks available yet.
                    </Text>
                </View>
            ) : (
                <ScrollView
                    style={styles.list}
                    contentContainerStyle={styles.listContent}
                    scrollsToTop={false}
                    showsVerticalScrollIndicator
                >
                    {landmarksHasMore ? (
                        <Pressable
                            testID="chat-v2-minimap-load-older"
                            onPress={onLoadOlderLandmarks}
                            disabled={landmarksLoading}
                            style={styles.loadOlderBtn}
                        >
                            {landmarksLoading ? (
                                <ActivityIndicator size="small" color="#007AFF" />
                            ) : (
                                <Text style={styles.loadOlderText}>Load older landmarks</Text>
                            )}
                        </Pressable>
                    ) : null}

                    {landmarks.map((lm) => {
                        const isActive = lm.mainSeq === nearestMainSeq;
                        const color = getLandmarkColor(lm.landmark);
                        return (
                            <Pressable
                                key={`${lm.mainId}:${lm.mainSeq}`}
                                testID={`chat-v2-landmark-${lm.mainSeq}`}
                                onPress={() => onJumpToMainSeq(lm.mainSeq)}
                                style={[
                                    styles.landmarkItem,
                                    dark && styles.landmarkItemDark,
                                    isActive && styles.landmarkItemActive,
                                ]}
                            >
                                <View style={[styles.dot, { backgroundColor: color }]} />
                                <View style={styles.landmarkTextCol}>
                                    <View style={styles.landmarkTopRow}>
                                        <Text style={[styles.landmarkKind, { color }]}>
                                            {getLandmarkLabel(lm.landmark)}
                                        </Text>
                                        <Text style={[styles.landmarkSeq, dark && styles.subtextDark]}>
                                            #{lm.mainSeq}
                                        </Text>
                                    </View>
                                    <Text
                                        style={[styles.landmarkPreview, dark && styles.textDark]}
                                        numberOfLines={1}
                                    >
                                        {lm.previewCiphertext || lm.mainId}
                                    </Text>
                                </View>
                            </Pressable>
                        );
                    })}
                </ScrollView>
            )}
        </View>
    );
});

const styles = StyleSheet.create({
    panel: {
        position: 'absolute',
        right: 10,
        width: 224,
        borderRadius: 16,
        backgroundColor: 'rgba(255,255,255,0.96)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.18)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.14,
        shadowRadius: 12,
        elevation: 8,
        overflow: 'hidden',
        zIndex: 30,
    },
    panelDark: {
        backgroundColor: 'rgba(28,28,30,0.96)',
        borderColor: 'rgba(255,255,255,0.18)',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: 'rgba(142,142,147,0.25)',
    },
    headerTitleGroup: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    headerTitle: {
        fontSize: 12,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    closeButton: {
        padding: 2,
    },
    emptyState: {
        padding: 16,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
    },
    emptyText: {
        fontSize: 12,
        color: '#636366',
        textAlign: 'center',
    },
    list: {
        flex: 1,
    },
    listContent: {
        padding: 8,
        gap: 6,
    },
    loadOlderBtn: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: 'rgba(0,122,255,0.10)',
    },
    loadOlderText: {
        fontSize: 11,
        fontWeight: '600',
        color: '#007AFF',
    },
    landmarkItem: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 10,
        backgroundColor: 'rgba(142,142,147,0.08)',
    },
    landmarkItemDark: {
        backgroundColor: 'rgba(255,255,255,0.06)',
    },
    landmarkItemActive: {
        borderWidth: 1,
        borderColor: '#007AFF',
        backgroundColor: 'rgba(0,122,255,0.10)',
    },
    dot: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    landmarkTextCol: {
        flex: 1,
        gap: 2,
    },
    landmarkTopRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    landmarkKind: {
        fontSize: 10,
        fontWeight: '700',
    },
    landmarkSeq: {
        fontSize: 10,
        color: '#8E8E93',
    },
    landmarkPreview: {
        fontSize: 11,
        color: '#1C1C1E',
    },
    textDark: {
        color: '#F2F2F7',
    },
    subtextDark: {
        color: '#AEAEB2',
    },
});
