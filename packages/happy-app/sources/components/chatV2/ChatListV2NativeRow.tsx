import * as React from 'react';
import {
    ActivityIndicator,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    View,
    type LayoutChangeEvent,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { CacheEpoch, SessionMainMessageV2 } from '../../sync/chatV2/contracts';
import type { ProjectedTimelineItem } from '../../sync/chatV2/projection';
import type {
    ChatListV2Store,
    V2ProcessSubscriptionState,
} from '../../sync/chatV2/chatListV2StateMachine';
import {
    decryptTimelineItemForEpoch,
    getEphemeralTailKey,
    getNativeRowTestId,
    getTimelineItemAnchorId,
    getTimelineItemRevision,
    isCardActionableForResponse,
    isStaticRowHeightEligible,
    parseOrderedMarkdownBlocks,
    resolveNativeCardKind,
    type EphemeralTailAttachment,
    type NativeCardKind,
    type ResolvedDisplayPayload,
} from './chatV2NativeAdapter';

export interface RowLayoutReport {
    readonly sourceStore: unknown;
    readonly uiGeneration: number;
    readonly accountKey: string;
    readonly sessionId: string;
    readonly anchorItemId: string;
    readonly height: number;
    readonly item: ProjectedTimelineItem;
    readonly capturedEpoch: CacheEpoch;
    readonly rowRevision: number;
    readonly layoutSignature: string;
    readonly staticHeightEligible: boolean;
}

export interface EphemeralTailLayoutReport {
    readonly sourceStore: unknown;
    readonly uiGeneration: number;
    readonly accountKey: string;
    readonly sessionId: string;
    readonly capturedEpoch: CacheEpoch;
    readonly layoutSignature: string;
    readonly tailKey: string;
    readonly turnId: string;
    readonly height: number;
}

export interface CardRespondAction<TDecrypted = unknown> {
    readonly sourceStore: ChatListV2Store<TDecrypted>;
    readonly uiGeneration: number;
    readonly accountKey: string;
    readonly sessionId: string;
    readonly capturedEpoch: CacheEpoch;
    readonly row: SessionMainMessageV2;
    readonly nextState: 'resolved' | 'rejected';
}

export interface ChatListV2NativeRowProps<TDecrypted = unknown> {
    store: ChatListV2Store<TDecrypted>;
    renderGeneration: number;
    item: ProjectedTimelineItem;
    capturedEpoch: CacheEpoch;
    layoutSignature: string;
    isExpandedTurn?: boolean;
    processSubscriptionState?: V2ProcessSubscriptionState;
    processError?: string | null;
    processHasMoreOlder?: boolean;
    processHasMoreNewer?: boolean;
    cardFeedback?: string | null;
    cardSubmitting?: boolean;
    onRowLayout: (report: RowLayoutReport) => void;
    onToggleTurnExpand: (turnId: string, anchorItemId: string) => void;
    onRetryTurn: (turnId: string, anchorItemId: string) => void;
    onLoadOlderProcess: (turnId: string, anchorItemId: string) => void;
    onLoadNewerProcess: (turnId: string, anchorItemId: string) => void;
    onJumpLatestProcess: (turnId: string, anchorItemId: string) => void;
    onRespondCard: (action: CardRespondAction<TDecrypted>) => void;
    onLoadMissingBoundary?: (missingBeforeMainSeq: number) => void;
    dark?: boolean;
}

export interface ChatListV2EphemeralTailRowProps<TDecrypted = unknown> {
    store: ChatListV2Store<TDecrypted>;
    renderGeneration: number;
    capturedEpoch: CacheEpoch;
    layoutSignature: string;
    attachment: EphemeralTailAttachment;
    onTailLayout?: (report: EphemeralTailLayoutReport) => void;
    onJumpLatestProcess: (turnId: string, anchorItemId: string) => void;
    dark?: boolean;
}

function getTurnStatusColor(status: string): string {
    switch (status) {
        case 'running':
        case 'finalizing':
            return '#007AFF';
        case 'waiting_input':
            return '#FF9500';
        case 'completed':
            return '#34C759';
        case 'failed':
        case 'aborted':
        case 'interrupted':
            return '#FF3B30';
        default:
            return '#8E8E93';
    }
}

function getCardStateColor(state: string | null): string {
    switch (state) {
        case 'pending':
            return '#FF9500';
        case 'preparing':
            return '#5856D6';
        case 'resolved':
            return '#34C759';
        case 'rejected':
        case 'failed':
        case 'cancelled':
        case 'expired':
            return '#FF3B30';
        default:
            return '#8E8E93';
    }
}

function getCardKindBadge(kind: NativeCardKind): { label: string; color: string } {
    switch (kind) {
        case 'approval':
            return { label: 'APPROVAL', color: '#FF9500' };
        case 'question':
            return { label: 'QUESTION', color: '#007AFF' };
        case 'html_preview':
            return { label: 'HTML PREVIEW', color: '#5856D6' };
        case 'resource':
            return { label: 'RESOURCE', color: '#00C7BE' };
        case 'generic':
            return { label: 'CARD', color: '#8E8E93' };
    }
}

function RichPayloadBody({
    payload,
    dark,
    isUser,
}: {
    payload: ResolvedDisplayPayload;
    dark: boolean;
    isUser?: boolean;
}) {
    const orderedBlocks = React.useMemo(
        () => parseOrderedMarkdownBlocks(payload.text),
        [payload.text],
    );

    const textColor = isUser ? '#FFFFFF' : dark ? '#F2F2F7' : '#1C1C1E';
    const subtleColor = isUser ? 'rgba(255,255,255,0.82)' : dark ? '#AEAEB2' : '#636366';

    return (
        <View style={styles.payloadContainer}>
            {payload.title ? (
                <Text style={[styles.payloadTitle, { color: textColor }]} selectable>
                    {payload.title}
                </Text>
            ) : null}

            {payload.redacted ? (
                <View style={[styles.redactedBanner, dark && styles.redactedBannerDark]}>
                    <Ionicons name="eye-off-outline" size={14} color={subtleColor} />
                    <Text style={[styles.redactedText, { color: subtleColor }]}>
                        {payload.text || '[Message redacted]'}
                    </Text>
                </View>
            ) : (
                orderedBlocks.map((block, blockIdx) => {
                    if (block.type === 'text') {
                        return (
                            <Text
                                key={`text-${blockIdx}`}
                                style={[styles.payloadText, { color: textColor }]}
                                selectable
                            >
                                {block.content}
                            </Text>
                        );
                    }
                    if (block.type === 'table') {
                        return (
                            <ScrollView
                                key={`table-${blockIdx}`}
                                horizontal
                                nestedScrollEnabled
                                scrollsToTop={false}
                                showsHorizontalScrollIndicator
                                style={[styles.horizontalBlock, dark && styles.horizontalBlockDark]}
                                contentContainerStyle={styles.horizontalBlockContent}
                            >
                                <View>
                                    {block.rows.map((rowLine, idx) => (
                                        <Text
                                            key={idx}
                                            style={[
                                                styles.monoTableLine,
                                                idx === 0 && styles.monoTableHeader,
                                                { color: dark ? '#E5E5EA' : '#1C1C1E' },
                                            ]}
                                        >
                                            {rowLine}
                                        </Text>
                                    ))}
                                </View>
                            </ScrollView>
                        );
                    }
                    return (
                        <ScrollView
                            key={`code-${blockIdx}`}
                            horizontal
                            nestedScrollEnabled
                            scrollsToTop={false}
                            showsHorizontalScrollIndicator
                            style={[styles.codeBlock, dark && styles.codeBlockDark]}
                            contentContainerStyle={styles.horizontalBlockContent}
                        >
                            <Text style={styles.codeText} selectable>
                                {block.content}
                            </Text>
                        </ScrollView>
                    );
                })
            )}

            {payload.images && payload.images.length > 0 ? (
                <ScrollView
                    horizontal
                    nestedScrollEnabled
                    scrollsToTop={false}
                    showsHorizontalScrollIndicator={false}
                    style={styles.imageStripScroll}
                    contentContainerStyle={styles.imageStrip}
                >
                    {payload.images.map((img) => (
                        <View
                            key={img.id}
                            style={[
                                styles.imagePlaceholderCard,
                                dark && styles.imagePlaceholderCardDark,
                            ]}
                        >
                            <Ionicons name="image-outline" size={18} color="#007AFF" />
                            <Text
                                style={[
                                    styles.imageLabel,
                                    { color: dark ? '#E5E5EA' : '#1C1C1E' },
                                ]}
                                numberOfLines={1}
                            >
                                {img.alt}
                            </Text>
                            <Text style={[styles.imageMeta, { color: subtleColor }]}>
                                {img.width}x{img.height}
                            </Text>
                        </View>
                    ))}
                </ScrollView>
            ) : null}

            {payload.htmlPreview ? (
                <View style={[styles.htmlPreviewBox, dark && styles.htmlPreviewBoxDark]}>
                    <Ionicons name="code-slash-outline" size={14} color="#5856D6" />
                    <Text
                        style={[
                            styles.htmlPreviewText,
                            { color: dark ? '#D1D1D6' : '#3A3A3C' },
                        ]}
                        numberOfLines={2}
                    >
                        HTML Preview: {payload.htmlPreview}
                    </Text>
                </View>
            ) : null}
        </View>
    );
}

/**
 * Independent tail display unit for live ephemeral streaming slots vs historical process
 * window notice banner (P1-3).
 */
function ChatListV2EphemeralTailRowInner<TDecrypted = unknown>(
    props: ChatListV2EphemeralTailRowProps<TDecrypted>,
) {
    const {
        store,
        renderGeneration,
        capturedEpoch,
        layoutSignature,
        attachment,
        onTailLayout,
        onJumpLatestProcess,
        dark = false,
    } = props;

    const tailKey = getEphemeralTailKey(attachment);
    const handleTailLayout = React.useCallback(
        (event: LayoutChangeEvent) => {
            const h = event.nativeEvent.layout.height;
            if (Number.isFinite(h) && h > 0 && onTailLayout) {
                onTailLayout({
                    sourceStore: store,
                    uiGeneration: renderGeneration,
                    accountKey: store.accountKey,
                    sessionId: store.sessionId,
                    capturedEpoch,
                    layoutSignature,
                    tailKey,
                    turnId: attachment.turnId,
                    height: h,
                });
            }
        },
        [
            store,
            renderGeneration,
            capturedEpoch,
            layoutSignature,
            tailKey,
            attachment.turnId,
            onTailLayout,
        ],
    );

    if (attachment.mode === 'jump_to_latest_banner') {
        return (
            <View style={styles.rowOuter} collapsable={false} onLayout={handleTailLayout}>
                <View
                    testID={`chat-v2-ephemeral-banner-${attachment.turnId}`}
                    style={[styles.ephemeralBanner, dark && styles.ephemeralBannerDark]}
                >
                    <Ionicons name="pulse-outline" size={14} color="#007AFF" />
                    <Text style={[styles.ephemeralBannerText, dark && styles.textDark]}>
                        有实时更新 · 当前查看历史过程窗
                    </Text>
                    <Pressable
                        testID={`chat-v2-ephemeral-jump-latest-${attachment.turnId}`}
                        onPress={() =>
                            onJumpLatestProcess(attachment.turnId, attachment.anchorItemId)
                        }
                        style={styles.pagerChipAccent}
                    >
                        <Text style={styles.pagerChipAccentText}>回最新</Text>
                    </Pressable>
                </View>
            </View>
        );
    }

    return (
        <View style={styles.rowOuter} collapsable={false} onLayout={handleTailLayout}>
            <View
                testID={`chat-v2-ephemeral-${attachment.turnId}`}
                style={[styles.ephemeralBox, dark && styles.ephemeralBoxDark]}
            >
                {attachment.slots.map(([partId, slot]) => (
                    <View key={partId} style={styles.ephemeralSlotRow}>
                        <Text style={styles.ephemeralHeader}>
                            LIVE · e{slot.streamEpoch} · d{slot.lastAppliedDeltaSeq} ({slot.status})
                        </Text>
                        <Text
                            style={[styles.ephemeralText, dark && styles.textDark]}
                            numberOfLines={6}
                        >
                            {slot.assembledPayload}
                        </Text>
                    </View>
                ))}
            </View>
        </View>
    );
}

export const ChatListV2EphemeralTailRow = React.memo(
    ChatListV2EphemeralTailRowInner,
) as <TDecrypted = unknown>(props: ChatListV2EphemeralTailRowProps<TDecrypted>) => React.ReactElement;

function ChatListV2NativeRowInner<TDecrypted = unknown>(
    props: ChatListV2NativeRowProps<TDecrypted>,
) {
    const {
        store,
        renderGeneration,
        item,
        capturedEpoch,
        layoutSignature,
        isExpandedTurn = false,
        processSubscriptionState = 'idle',
        processError = null,
        processHasMoreOlder = false,
        processHasMoreNewer = false,
        cardFeedback = null,
        cardSubmitting = false,
        onRowLayout,
        onToggleTurnExpand,
        onRetryTurn,
        onLoadOlderProcess,
        onLoadNewerProcess,
        onJumpLatestProcess,
        onRespondCard,
        onLoadMissingBoundary,
        dark = false,
    } = props;

    const anchorItemId = getTimelineItemAnchorId(item);
    const nativeTestId = getNativeRowTestId(anchorItemId);
    const rowRevision = getTimelineItemRevision(item);

    const staticHeightEligible = isStaticRowHeightEligible(item, {
        isExpandedTurn,
        hasProcessError: Boolean(processError),
        hasProcessPager: Boolean(isExpandedTurn && (processHasMoreOlder || processHasMoreNewer)),
    });

    const payload = React.useMemo(
        () => decryptTimelineItemForEpoch(store, item, capturedEpoch),
        [store, item, capturedEpoch],
    );

    // S2: Capture render-time ownership (sourceStore, uiGeneration, accountKey, sessionId,
    // capturedEpoch, rowRevision, layoutSignature) so stale cross-session events can NEVER
    // be re-authorized under a newer store.
    const handleLayout = React.useCallback(
        (event: LayoutChangeEvent) => {
            const h = event.nativeEvent.layout.height;
            if (Number.isFinite(h) && h > 0) {
                onRowLayout({
                    sourceStore: store,
                    uiGeneration: renderGeneration,
                    accountKey: store.accountKey,
                    sessionId: store.sessionId,
                    anchorItemId,
                    height: h,
                    item,
                    capturedEpoch,
                    rowRevision,
                    layoutSignature,
                    staticHeightEligible,
                });
            }
        },
        [
            store,
            renderGeneration,
            anchorItemId,
            item,
            capturedEpoch,
            rowRevision,
            layoutSignature,
            staticHeightEligible,
            onRowLayout,
        ],
    );

    let body: React.ReactNode;

    if (item.kind === 'process_boundary_placeholder') {
        body = (
            <View style={[styles.boundaryCard, dark && styles.boundaryCardDark]}>
                <View style={styles.boundaryHeader}>
                    <Ionicons name="ellipsis-horizontal-circle-outline" size={16} color="#FF9500" />
                    <Text style={[styles.boundaryTitle, dark && styles.textDark]}>
                        {payload.title}
                    </Text>
                </View>
                <Text style={[styles.boundarySub, dark && styles.subtextDark]}>{payload.text}</Text>
                {onLoadMissingBoundary ? (
                    <Pressable
                        testID={`chat-v2-load-boundary-${item.missingBeforeMainSeq}`}
                        onPress={() => onLoadMissingBoundary(item.missingBeforeMainSeq)}
                        style={styles.boundaryButton}
                    >
                        <Text style={styles.boundaryButtonText}>Load surrounding main rows</Text>
                    </Pressable>
                ) : null}
            </View>
        );
    } else if (item.kind === 'process') {
        const proc = item.row;
        body = (
            <View style={[styles.processRow, dark && styles.processRowDark]}>
                <View style={styles.processRail} />
                <View style={styles.processContent}>
                    <View style={styles.processMetaRow}>
                        <Text style={styles.processKindBadge}>
                            {proc.partKind.toUpperCase()}
                            {payload.toolName ? ` · ${payload.toolName}` : ''}
                        </Text>
                        <Text style={[styles.seqBadge, dark && styles.subtextDark]}>
                            p#{proc.processSeq} · after m#{proc.afterMainSeq}
                        </Text>
                        {item.pendingFinalizationReplacement ? (
                            <Text style={styles.pendingReplaceBadge}>syncing final</Text>
                        ) : null}
                    </View>
                    <RichPayloadBody payload={payload} dark={dark} />
                </View>
            </View>
        );
    } else {
        const row = item.row;
        if (row.itemType === 'user') {
            body = (
                <View style={styles.userRowWrapper}>
                    <View style={styles.userBubble}>
                        <View style={styles.metaRow}>
                            <Text style={styles.userMetaLabel}>
                                #{row.mainSeq} · r{row.rowRevision}
                            </Text>
                            {row.landmark ? (
                                <Text style={styles.userLandmarkTag}>{row.landmark}</Text>
                            ) : null}
                        </View>
                        <RichPayloadBody payload={payload} dark={dark} isUser />
                    </View>
                </View>
            );
        } else if (row.itemType === 'turn_process' && row.turnId && row.turnControl) {
            const turnId = row.turnId;
            const tc = row.turnControl;
            const statusColor = getTurnStatusColor(tc.turnStatus);
            const isLoadingSub =
                processSubscriptionState === 'subscribing' ||
                processSubscriptionState === 'snapshot_loading';

            body = (
                <View style={[styles.capsuleCard, dark && styles.capsuleCardDark]}>
                    <Pressable
                        testID={`chat-v2-capsule-${turnId}`}
                        disabled={isLoadingSub}
                        onPress={() => onToggleTurnExpand(turnId, anchorItemId)}
                        style={styles.capsuleHeader}
                    >
                        <View style={styles.capsuleTitleGroup}>
                            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                            <Text
                                style={[styles.capsuleTitle, dark && styles.textDark]}
                                numberOfLines={1}
                            >
                                {payload.title || `Turn ${turnId}`}
                            </Text>
                        </View>
                        <View style={styles.capsuleRightGroup}>
                            <Text style={[styles.capsuleStatusPill, { color: statusColor }]}>
                                {tc.turnStatus}
                            </Text>
                            <Text style={[styles.seqBadge, dark && styles.subtextDark]}>
                                {tc.lastProcessSeq} steps
                            </Text>
                            {isLoadingSub ? (
                                <ActivityIndicator size="small" color={statusColor} />
                            ) : (
                                <Ionicons
                                    name={isExpandedTurn ? 'chevron-up' : 'chevron-down'}
                                    size={16}
                                    color={dark ? '#AEAEB2' : '#636366'}
                                />
                            )}
                        </View>
                    </Pressable>

                    {payload.text ? (
                        <Text
                            style={[styles.capsuleSummary, dark && styles.subtextDark]}
                            numberOfLines={2}
                        >
                            {payload.text}
                        </Text>
                    ) : null}

                    {processError ? (
                        <View style={styles.errorBanner}>
                            <Text style={styles.errorBannerText} numberOfLines={2}>
                                Process error: {processError}
                            </Text>
                            <Pressable
                                testID={`chat-v2-retry-turn-${turnId}`}
                                disabled={isLoadingSub}
                                onPress={() => onRetryTurn(turnId, anchorItemId)}
                                style={[styles.retryChip, isLoadingSub && styles.disabledChip]}
                            >
                                <Text style={styles.retryChipText}>
                                    {isLoadingSub ? 'Retrying...' : 'Retry'}
                                </Text>
                            </Pressable>
                        </View>
                    ) : null}

                    {isExpandedTurn && (processHasMoreOlder || processHasMoreNewer) ? (
                        <View style={styles.processPagerBar}>
                            {processHasMoreOlder ? (
                                <Pressable
                                    testID={`chat-v2-proc-older-${turnId}`}
                                    disabled={isLoadingSub}
                                    onPress={() => onLoadOlderProcess(turnId, anchorItemId)}
                                    style={styles.pagerChip}
                                >
                                    <Text style={styles.pagerChipText}>Older steps</Text>
                                </Pressable>
                            ) : null}
                            {processHasMoreNewer ? (
                                <Pressable
                                    testID={`chat-v2-proc-newer-${turnId}`}
                                    disabled={isLoadingSub}
                                    onPress={() => onLoadNewerProcess(turnId, anchorItemId)}
                                    style={styles.pagerChip}
                                >
                                    <Text style={styles.pagerChipText}>Newer steps</Text>
                                </Pressable>
                            ) : null}
                            {processHasMoreNewer ? (
                                <Pressable
                                    testID={`chat-v2-proc-latest-${turnId}`}
                                    disabled={isLoadingSub}
                                    onPress={() => onJumpLatestProcess(turnId, anchorItemId)}
                                    style={[styles.pagerChip, styles.pagerChipAccent]}
                                >
                                    <Text style={styles.pagerChipAccentText}>Latest tail</Text>
                                </Pressable>
                            ) : null}
                        </View>
                    ) : null}
                </View>
            );
        } else if (row.itemType === 'card') {
            const stateColor = getCardStateColor(row.cardState);
            const cardKind = resolveNativeCardKind(row, payload);
            const kindBadge = getCardKindBadge(cardKind);
            const isActionable = isCardActionableForResponse(row, cardKind);
            const primaryLabel = cardKind === 'question' ? 'Confirm' : 'Approve';
            const secondaryLabel = cardKind === 'question' ? 'Decline' : 'Reject';

            body = (
                <View
                    testID={`chat-v2-card-${row.cardId}`}
                    style={[styles.cardContainer, dark && styles.cardContainerDark]}
                >
                    <View style={styles.cardHeader}>
                        <View style={styles.cardTitleGroup}>
                            <Text style={[styles.cardKindTag, { color: kindBadge.color }]}>
                                {kindBadge.label}
                            </Text>
                            <Text
                                style={[styles.cardTitle, dark && styles.textDark]}
                                numberOfLines={1}
                            >
                                {payload.title || `Card ${row.cardId}`}
                            </Text>
                        </View>
                        <Text style={[styles.cardStateBadge, { color: stateColor }]}>
                            {row.cardState ?? 'unknown'} · v{row.decisionVersion ?? 0}
                        </Text>
                    </View>
                    <RichPayloadBody payload={payload} dark={dark} />
                    {cardFeedback ? (
                        <View
                            testID={`chat-v2-card-feedback-${row.cardId}`}
                            style={styles.cardFeedbackBanner}
                        >
                            <Text style={styles.cardFeedbackText}>{cardFeedback}</Text>
                        </View>
                    ) : null}
                    <View style={styles.cardFooter}>
                        <Text style={[styles.seqBadge, dark && styles.subtextDark]}>
                            #{row.mainSeq}
                            {row.landmark ? ` · ${row.landmark}` : ''}
                        </Text>
                        {isActionable ? (
                            <View style={styles.cardActionRow}>
                                <Pressable
                                    testID={`chat-v2-card-reject-${row.cardId}`}
                                    disabled={cardSubmitting}
                                    onPress={() =>
                                        onRespondCard({
                                            sourceStore: store,
                                            uiGeneration: renderGeneration,
                                            accountKey: store.accountKey,
                                            sessionId: store.sessionId,
                                            capturedEpoch,
                                            row,
                                            nextState: 'rejected',
                                        })
                                    }
                                    style={[
                                        styles.cardActionButton,
                                        styles.cardRejectButton,
                                        cardSubmitting && styles.disabledChip,
                                    ]}
                                >
                                    <Text style={styles.cardRejectText}>{secondaryLabel}</Text>
                                </Pressable>
                                <Pressable
                                    testID={`chat-v2-card-approve-${row.cardId}`}
                                    disabled={cardSubmitting}
                                    onPress={() =>
                                        onRespondCard({
                                            sourceStore: store,
                                            uiGeneration: renderGeneration,
                                            accountKey: store.accountKey,
                                            sessionId: store.sessionId,
                                            capturedEpoch,
                                            row,
                                            nextState: 'resolved',
                                        })
                                    }
                                    style={[
                                        styles.cardActionButton,
                                        styles.cardApproveButton,
                                        cardSubmitting && styles.disabledChip,
                                    ]}
                                >
                                    <Text style={styles.cardApproveText}>{primaryLabel}</Text>
                                </Pressable>
                            </View>
                        ) : null}
                    </View>
                </View>
            );
        } else if (row.itemType === 'event') {
            body = (
                <View style={[styles.eventCard, dark && styles.eventCardDark]}>
                    <Ionicons name="notifications-outline" size={14} color="#5856D6" />
                    <View style={styles.eventTextCol}>
                        <Text style={[styles.eventTitle, dark && styles.textDark]}>
                            {payload.title || 'System Event'} · #{row.mainSeq}
                        </Text>
                        <Text style={[styles.eventBody, dark && styles.subtextDark]}>
                            {payload.text}
                        </Text>
                    </View>
                </View>
            );
        } else {
            body = (
                <View style={[styles.assistantBubble, dark && styles.assistantBubbleDark]}>
                    <View style={styles.metaRow}>
                        <Text style={[styles.seqBadge, dark && styles.subtextDark]}>
                            Assistant · #{row.mainSeq} · r{row.rowRevision}
                        </Text>
                        {row.landmark ? (
                            <Text style={styles.landmarkChip}>{row.landmark}</Text>
                        ) : null}
                    </View>
                    <RichPayloadBody payload={payload} dark={dark} />
                </View>
            );
        }
    }

    return (
        <View
            testID={nativeTestId}
            collapsable={false}
            onLayout={handleLayout}
            style={styles.rowOuter}
        >
            {body}
        </View>
    );
}

export const ChatListV2NativeRow = React.memo(ChatListV2NativeRowInner) as <TDecrypted = unknown>(
    props: ChatListV2NativeRowProps<TDecrypted>,
) => React.ReactElement;

const styles = StyleSheet.create({
    rowOuter: {
        paddingHorizontal: 14,
        paddingVertical: 5,
    },
    metaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 4,
        gap: 8,
    },
    seqBadge: {
        fontSize: 11,
        fontWeight: '500',
        color: '#8E8E93',
    },
    textDark: {
        color: '#F2F2F7',
    },
    subtextDark: {
        color: '#AEAEB2',
    },
    payloadContainer: {
        gap: 6,
    },
    payloadTitle: {
        fontSize: 14,
        fontWeight: '700',
    },
    payloadText: {
        fontSize: 14,
        lineHeight: 20,
    },
    redactedBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: 'rgba(142,142,147,0.14)',
    },
    redactedBannerDark: {
        backgroundColor: 'rgba(142,142,147,0.24)',
    },
    redactedText: {
        fontSize: 13,
        fontStyle: 'italic',
    },
    imageStripScroll: {
        flexGrow: 0,
        flexShrink: 0,
        maxHeight: 88,
    },
    imageStrip: {
        gap: 8,
        paddingVertical: 2,
        alignItems: 'center',
    },
    imagePlaceholderCard: {
        width: 132,
        padding: 8,
        borderRadius: 10,
        backgroundColor: 'rgba(0,122,255,0.08)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(0,122,255,0.25)',
        gap: 2,
    },
    imagePlaceholderCardDark: {
        backgroundColor: 'rgba(10,132,255,0.18)',
        borderColor: 'rgba(10,132,255,0.35)',
    },
    imageLabel: {
        fontSize: 11,
        fontWeight: '600',
    },
    imageMeta: {
        fontSize: 10,
    },
    horizontalBlock: {
        flexGrow: 0,
        flexShrink: 0,
        borderRadius: 8,
        backgroundColor: 'rgba(120,120,128,0.08)',
        maxHeight: 160,
    },
    horizontalBlockDark: {
        backgroundColor: 'rgba(255,255,255,0.06)',
    },
    horizontalBlockContent: {
        padding: 8,
    },
    monoTableLine: {
        fontFamily: 'Courier',
        fontSize: 11,
        lineHeight: 16,
    },
    monoTableHeader: {
        fontWeight: '700',
    },
    codeBlock: {
        flexGrow: 0,
        flexShrink: 0,
        borderRadius: 8,
        backgroundColor: '#1C1C1E',
        maxHeight: 180,
    },
    codeBlockDark: {
        backgroundColor: '#0D0D0F',
    },
    codeText: {
        fontFamily: 'Courier',
        fontSize: 11,
        lineHeight: 15,
        color: '#E5E5EA',
    },
    htmlPreviewBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        padding: 8,
        borderRadius: 8,
        backgroundColor: 'rgba(88,86,214,0.08)',
    },
    htmlPreviewBoxDark: {
        backgroundColor: 'rgba(94,92,230,0.18)',
    },
    htmlPreviewText: {
        flex: 1,
        fontSize: 12,
    },
    userRowWrapper: {
        alignItems: 'flex-end',
    },
    userBubble: {
        maxWidth: '86%',
        borderRadius: 16,
        paddingHorizontal: 12,
        paddingVertical: 9,
        backgroundColor: '#007AFF',
    },
    userMetaLabel: {
        fontSize: 10,
        color: 'rgba(255,255,255,0.78)',
        fontWeight: '600',
    },
    userLandmarkTag: {
        fontSize: 10,
        color: '#FFFFFF',
        backgroundColor: 'rgba(255,255,255,0.22)',
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 6,
        overflow: 'hidden',
    },
    assistantBubble: {
        maxWidth: '94%',
        borderRadius: 14,
        paddingHorizontal: 12,
        paddingVertical: 10,
        backgroundColor: '#FFFFFF',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.12)',
    },
    assistantBubbleDark: {
        backgroundColor: '#1C1C1E',
        borderColor: 'rgba(255,255,255,0.12)',
    },
    landmarkChip: {
        fontSize: 10,
        fontWeight: '600',
        color: '#007AFF',
        backgroundColor: 'rgba(0,122,255,0.12)',
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        overflow: 'hidden',
    },
    capsuleCard: {
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 9,
        backgroundColor: 'rgba(142,142,147,0.10)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.14)',
        gap: 6,
    },
    capsuleCardDark: {
        backgroundColor: 'rgba(142,142,147,0.18)',
        borderColor: 'rgba(255,255,255,0.14)',
    },
    capsuleHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    capsuleTitleGroup: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    statusDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    capsuleTitle: {
        flex: 1,
        fontSize: 13,
        fontWeight: '600',
        color: '#1C1C1E',
    },
    capsuleRightGroup: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    capsuleStatusPill: {
        fontSize: 11,
        fontWeight: '700',
    },
    capsuleSummary: {
        fontSize: 12,
        color: '#636366',
    },
    errorBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: 8,
        borderRadius: 8,
        backgroundColor: 'rgba(255,59,48,0.12)',
    },
    errorBannerText: {
        flex: 1,
        fontSize: 12,
        color: '#FF3B30',
    },
    retryChip: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 8,
        backgroundColor: '#FF3B30',
    },
    retryChipText: {
        fontSize: 11,
        fontWeight: '700',
        color: '#FFFFFF',
    },
    disabledChip: {
        opacity: 0.5,
    },
    processPagerBar: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
        marginTop: 2,
    },
    pagerChip: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 8,
        backgroundColor: 'rgba(0,122,255,0.12)',
    },
    pagerChipText: {
        fontSize: 11,
        fontWeight: '600',
        color: '#007AFF',
    },
    pagerChipAccent: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 8,
        backgroundColor: '#007AFF',
    },
    pagerChipAccentText: {
        fontSize: 11,
        fontWeight: '600',
        color: '#FFFFFF',
    },
    ephemeralBox: {
        marginLeft: 14,
        padding: 10,
        borderRadius: 10,
        backgroundColor: 'rgba(0,122,255,0.08)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(0,122,255,0.28)',
        gap: 4,
    },
    ephemeralBoxDark: {
        backgroundColor: 'rgba(10,132,255,0.18)',
        borderColor: 'rgba(10,132,255,0.38)',
    },
    ephemeralBanner: {
        marginLeft: 14,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: 'rgba(0,122,255,0.10)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(0,122,255,0.28)',
    },
    ephemeralBannerDark: {
        backgroundColor: 'rgba(10,132,255,0.20)',
        borderColor: 'rgba(10,132,255,0.38)',
    },
    ephemeralBannerText: {
        flex: 1,
        fontSize: 12,
        fontWeight: '600',
        color: '#1C1C1E',
    },
    ephemeralSlotRow: {
        gap: 2,
    },
    ephemeralHeader: {
        fontSize: 10,
        fontWeight: '700',
        color: '#007AFF',
    },
    ephemeralText: {
        fontSize: 12,
        lineHeight: 17,
        color: '#1C1C1E',
    },
    processRow: {
        flexDirection: 'row',
        marginLeft: 14,
        paddingLeft: 10,
        paddingRight: 10,
        paddingVertical: 7,
        borderRadius: 10,
        backgroundColor: 'rgba(142,142,147,0.07)',
        gap: 8,
    },
    processRowDark: {
        backgroundColor: 'rgba(255,255,255,0.05)',
    },
    processRail: {
        width: 2,
        borderRadius: 1,
        backgroundColor: '#007AFF',
        opacity: 0.55,
    },
    processContent: {
        flex: 1,
        gap: 4,
    },
    processMetaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
    },
    processKindBadge: {
        fontSize: 10,
        fontWeight: '700',
        color: '#5856D6',
    },
    pendingReplaceBadge: {
        fontSize: 10,
        fontWeight: '600',
        color: '#FF9500',
    },
    cardContainer: {
        borderRadius: 14,
        padding: 12,
        backgroundColor: '#FFFFFF',
        borderWidth: 1,
        borderColor: 'rgba(255,149,0,0.35)',
        gap: 8,
    },
    cardContainerDark: {
        backgroundColor: '#1C1C1E',
        borderColor: 'rgba(255,159,10,0.45)',
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cardTitleGroup: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    cardKindTag: {
        fontSize: 10,
        fontWeight: '800',
    },
    cardTitle: {
        flex: 1,
        fontSize: 14,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    cardStateBadge: {
        fontSize: 11,
        fontWeight: '700',
    },
    cardFeedbackBanner: {
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: 'rgba(255,59,48,0.12)',
    },
    cardFeedbackText: {
        fontSize: 12,
        fontWeight: '600',
        color: '#FF3B30',
    },
    cardFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cardActionRow: {
        flexDirection: 'row',
        gap: 8,
    },
    cardActionButton: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
    },
    cardRejectButton: {
        backgroundColor: 'rgba(255,59,48,0.14)',
    },
    cardRejectText: {
        fontSize: 12,
        fontWeight: '700',
        color: '#FF3B30',
    },
    cardApproveButton: {
        backgroundColor: '#34C759',
    },
    cardApproveText: {
        fontSize: 12,
        fontWeight: '700',
        color: '#FFFFFF',
    },
    eventCard: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: 'rgba(88,86,214,0.08)',
    },
    eventCardDark: {
        backgroundColor: 'rgba(94,92,230,0.18)',
    },
    eventTextCol: {
        flex: 1,
        gap: 2,
    },
    eventTitle: {
        fontSize: 12,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    eventBody: {
        fontSize: 12,
        color: '#636366',
    },
    boundaryCard: {
        borderRadius: 10,
        padding: 10,
        backgroundColor: 'rgba(255,149,0,0.10)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255,149,0,0.35)',
        gap: 6,
    },
    boundaryCardDark: {
        backgroundColor: 'rgba(255,159,10,0.16)',
    },
    boundaryHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    boundaryTitle: {
        fontSize: 12,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    boundarySub: {
        fontSize: 12,
        color: '#636366',
    },
    boundaryButton: {
        alignSelf: 'flex-start',
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: '#FF9500',
    },
    boundaryButtonText: {
        fontSize: 11,
        fontWeight: '700',
        color: '#FFFFFF',
    },
});
