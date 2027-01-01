import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { View, FlatList, ActivityIndicator, Pressable } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { StyleSheet } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { MessageView } from '@/components/MessageView';
import { shouldHideMessageInChatList } from '@/components/chatListVisibility';
import { useTurnAnalysis } from '@/components/messageTurnTiming';
import { buildChatRowFolds } from '@/components/chatRowFold';
import { buildChatRowModels, chatRowModelsAreEqual, type ChatRowModel } from '@/components/chatListRowModel';
import { toolTitle } from '@/components/tools/toolTitle';
import { useTurnFolding } from '@/hooks/useTurnFolding';
import { usePublicShareSession } from '@/hooks/usePublicShareSession';
import { useSetting } from '@/sync/storage';
import { Metadata } from '@/sync/storageTypes';
import { Message } from '@/sync/typesMessage';
import { getShareUserDisplayName } from '@/sync/sharingTypes';
import { useSoftHeaderInset } from '@/components/navigation/softHeader';

const EMPTY_WATCHED_TURNS: ReadonlySet<string> = new Set();
const EMPTY_ACTIVE_RUN_IDS: readonly string[] = [];

type PublicShareRowEnv = {
    metadata: Metadata | null;
    sessionId: string;
    onToggleFold: (headerId: string) => void;
    onToggleSegment: (startId: string) => void;
};

const PublicShareRow = memo(function PublicShareRow(props: { env: PublicShareRowEnv; model: ChatRowModel }) {
    const { env, model } = props;
    const { fold } = model;
    return (
        <MessageView
            message={model.message}
            metadata={env.metadata}
            sessionId={env.sessionId}
            readOnly
            isNewestMessage={model.isNewestMessage}
            showActionBar={model.showActionBar}
            isTurnStart={model.isTurnStart}
            turnStartedAt={model.turnStartedAt}
            turnCompletedAt={model.turnCompletedAt}
            foldFolded={fold?.foldFolded}
            foldKeepsRow={fold?.foldKeepsRow}
            foldDivides={fold?.foldDivides}
            foldSteps={fold?.foldSteps}
            foldSnapshot={fold?.foldSnapshot}
            foldSnapshotTool={fold?.foldSnapshotTool}
            foldSnapshotThinking={fold?.foldSnapshotThinking}
            foldTodoProgress={fold?.foldTodoProgress}
            foldDelegated={fold?.foldDelegated}
            foldDelegatedKind={fold?.foldDelegatedKind}
            onToggleFold={env.onToggleFold}
            segmentFolded={fold?.segmentFolded}
            segmentSteps={fold?.segmentSteps}
            segmentTool={fold?.segmentTool}
            segmentThinking={fold?.segmentThinking}
            segmentSnapshot={fold?.segmentSnapshot}
            segmentTodoProgress={fold?.segmentTodoProgress}
            segmentDelegated={fold?.segmentDelegated}
            segmentDelegatedKind={fold?.segmentDelegatedKind}
            segmentRunning={fold?.segmentRunning}
            onToggleSegment={env.onToggleSegment}
        />
    );
}, (previous, next) => previous.env === next.env && chatRowModelsAreEqual(previous.model, next.model));

function OwnerCard({ owner, floating, topInset = 0 }: { owner: { username: string | null; firstName: string | null; lastName: string | null }; floating?: boolean; topInset?: number }) {
    const { theme } = useUnistyles();
    const name = getShareUserDisplayName(owner) || 'Unknown';

    return (
        <View style={[styles.ownerCard, floating && styles.ownerCardFloating, { backgroundColor: theme.colors.groupped.background }, topInset > 0 && { paddingTop: 12 + topInset }]}>
            <Ionicons name="person-circle-outline" size={32} color={theme.colors.textSecondary} />
            <View style={styles.ownerInfo}>
                <Text style={[styles.ownerLabel, { color: theme.colors.textSecondary }]}>
                    {t('session.sharing.sharedBy')}
                </Text>
                <Text style={[styles.ownerName, { color: theme.colors.text }]}>
                    {name}
                </Text>
            </View>
        </View>
    );
}

export default memo(function PublicShareScreen() {
    const { token } = useLocalSearchParams<{ token: string }>();
    const { theme } = useUnistyles();
    const softHeaderInset = useSoftHeaderInset();
    const { state, messages, metadata, owner, sessionId, hasMore, isLoadingMore, loadMore, giveConsent } = usePublicShareSession(token);
    const showThinkingMessages = useSetting('showThinkingMessages');
    const foldTurnProcess = useSetting('foldTurnProcess');

    const visibleMessages = useMemo(
        () => messages.filter((message) => !shouldHideMessageInChatList(message, showThinkingMessages)),
        [messages, showThinkingMessages],
    );

    const turns = useTurnAnalysis({
        visibleMessages,
        turnInFlight: false,
    });

    const folding = useTurnFolding({
        foldById: turns.foldById,
        newestHeaderId: turns.newestHeaderId,
        watchedHeaderIds: EMPTY_WATCHED_TURNS,
        keepsWatchedOpen: false,
        enabled: foldTurnProcess,
    });

    const messageById = useMemo(() => {
        const map = new Map<string, Message>();
        for (const message of messages) map.set(message.id, message);
        return map;
    }, [messages]);

    const rowFolds = useMemo(() => buildChatRowFolds({
        folding,
        foldById: turns.foldById,
        headerById: turns.headerById,
        messageById,
        activeRunIds: EMPTY_ACTIVE_RUN_IDS,
        headlineOf: (tool) => toolTitle(tool, metadata),
        delegatedMore: (title, count) => t('message.delegatedMore', { title, count }),
    }), [folding.hiddenIds, folding.controlByHeaderId, folding.segmentControlByStartId, turns, messageById, metadata]);

    const committedRowsRef = useRef<ChatRowModel[]>([]);
    const rows = useMemo(() => buildChatRowModels({
        visibleMessages,
        completedIds: turns.completedIds,
        headerById: turns.headerById,
        senderVisibility: null,
        forkingMessageId: null,
        folds: rowFolds,
        hiddenIds: folding.hiddenIds,
        previousRows: committedRowsRef.current,
    }), [visibleMessages, turns, rowFolds, folding.hiddenIds]);
    useLayoutEffect(() => { committedRowsRef.current = rows; }, [rows]);

    const rowEnv = useMemo<PublicShareRowEnv>(() => ({
        metadata,
        sessionId: sessionId || '',
        onToggleFold: folding.toggle,
        onToggleSegment: folding.toggleSegment,
    }), [metadata, sessionId, folding.toggle, folding.toggleSegment]);

    const keyExtractor = useCallback((item: ChatRowModel) => item.key, []);
    const renderItem = useCallback(({ item }: { item: ChatRowModel }) => (
        <PublicShareRow env={rowEnv} model={item} />
    ), [rowEnv]);

    // Inverted list: reaching the "end" means scrolling to the top (oldest message).
    const onEndReached = useCallback(() => {
        if (hasMore) {
            loadMore();
        }
    }, [hasMore, loadMore]);

    // Rendered at the visual top of the inverted list while older messages are loading.
    const listFooter = useCallback(() => {
        if (!isLoadingMore) {
            return null;
        }
        return (
            <View style={styles.loadingMore}>
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            </View>
        );
    }, [isLoadingMore, theme.colors.textSecondary]);

    // Loading
    if (state === 'loading') {
        return (
            <View style={[styles.center, { backgroundColor: theme.colors.surface }]}>
                <ActivityIndicator size="large" color={theme.colors.textSecondary} />
            </View>
        );
    }

    // Not found
    if (state === 'not-found') {
        return (
            <View style={[styles.center, { backgroundColor: theme.colors.surface }]}>
                <Ionicons name="link-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={[styles.statusText, { color: theme.colors.text }]}>
                    {t('session.sharing.shareNotFound')}
                </Text>
            </View>
        );
    }

    // Error / decrypt failed
    if (state === 'error') {
        return (
            <View style={[styles.center, { backgroundColor: theme.colors.surface }]}>
                <Ionicons name="lock-closed-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={[styles.statusText, { color: theme.colors.text }]}>
                    {t('session.sharing.failedToDecrypt')}
                </Text>
            </View>
        );
    }

    // Consent required
    if (state === 'consent-required') {
        return (
            <View style={[styles.center, { backgroundColor: theme.colors.surface }]}>
                {owner && <OwnerCard owner={owner} floating />}
                <Ionicons name="shield-checkmark-outline" size={48} color={theme.colors.textSecondary} style={{ marginTop: 24 }} />
                <Text style={[styles.consentTitle, { color: theme.colors.text }]}>
                    {t('session.sharing.consentTitle')}
                </Text>
                <Text style={[styles.consentMessage, { color: theme.colors.textSecondary }]}>
                    {t('session.sharing.consentMessage')}
                </Text>
                <Pressable
                    onPress={giveConsent}
                    style={[styles.consentButton, { backgroundColor: theme.colors.button.primary.background }]}
                >
                    <Text style={[styles.consentButtonText, { color: theme.colors.button.primary.tint }]}>
                        {t('session.sharing.consentAccept')}
                    </Text>
                </Pressable>
            </View>
        );
    }

    // Loaded
    return (
        // The owner card is the list's fixed top row, so it (or, without one, the container)
        // takes the soft header's height; the card's background runs up under the header.
        <View style={[styles.container, { backgroundColor: theme.colors.surface }, !owner && { paddingTop: softHeaderInset }]}>
            {owner && <OwnerCard owner={owner} topInset={softHeaderInset} />}
            {messages.length === 0 ? (
                <View style={styles.center}>
                    <Ionicons name="chatbubble-outline" size={48} color={theme.colors.textSecondary} />
                    <Text style={[styles.statusText, { color: theme.colors.textSecondary }]}>
                        {t('session.sharing.noMessages')}
                    </Text>
                </View>
            ) : (
                <FlatList
                    data={rows}
                    keyExtractor={keyExtractor}
                    renderItem={renderItem}
                    extraData={rowEnv}
                    inverted
                    // flex:1 bounds the list as its own scroll container below the OwnerCard
                    // sibling, matching ChatList.
                    style={styles.list}
                    contentContainerStyle={styles.listContent}
                    // Keep the viewport anchored when older messages are prepended at the top.
                    maintainVisibleContentPosition={{
                        minIndexForVisible: 0,
                        autoscrollToTopThreshold: 100,
                    }}
                    onEndReached={onEndReached}
                    onEndReachedThreshold={0.5}
                    ListFooterComponent={listFooter}
                />
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
    },
    statusText: {
        ...Typography.default('semiBold'),
        fontSize: 17,
        marginTop: 16,
        textAlign: 'center',
    },
    ownerCard: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: 0.5,
        borderBottomColor: theme.colors.divider,
    },
    ownerCardFloating: {
        borderBottomWidth: 0,
        borderRadius: 12,
    },
    ownerInfo: {
        marginLeft: 12,
    },
    ownerLabel: {
        fontSize: 12,
    },
    ownerName: {
        ...Typography.default('semiBold'),
        fontSize: 15,
    },
    consentTitle: {
        ...Typography.default('semiBold'),
        fontSize: 20,
        marginTop: 16,
        textAlign: 'center',
    },
    consentMessage: {
        fontSize: 15,
        marginTop: 8,
        textAlign: 'center',
        lineHeight: 22,
    },
    consentButton: {
        marginTop: 24,
        paddingHorizontal: 24,
        paddingVertical: 12,
        borderRadius: 10,
    },
    consentButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 17,
    },
    list: {
        flex: 1,
    },
    listContent: {
        paddingVertical: 8,
    },
    loadingMore: {
        paddingVertical: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
