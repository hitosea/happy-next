import * as React from 'react';
import {
    type CacheEpoch,
    type CardState,
    type ChatListV2Store,
    type CommandReceipt,
    type EphemeralStreamSlotState,
    type MockDecodedPayload,
    type ProjectedTimelineItem,
    type SessionMainMessageV2,
    type SessionProcessMessageV2,
    type V2ProcessSubscriptionState,
    decodeMockPayload,
} from '@/sync/chatV2';
import { classifyCardCapability } from '@/components/chatV2/chatV2WebAdapter';

export interface CardActionResult {
    ok: boolean;
    status?: CommandReceipt['status'] | 'error';
    message?: string;
}

export interface ChatListV2WebRowProps {
    item: ProjectedTimelineItem;
    store: ChatListV2Store<any>;
    capturedEpoch: CacheEpoch;
    isExpanded: boolean;
    processSubState?: V2ProcessSubscriptionState;
    processError?: string | null;
    processHasMoreOlder?: boolean;
    processHasMoreNewer?: boolean;
    ephemeralSlots?: Readonly<Record<string, EphemeralStreamSlotState>>;
    /** True ONLY on the true tail window when live ephemeral slots should render directly (P1-3). */
    showEphemeralSlots?: boolean;
    /** True when viewing a historical process window (`hasMoreNewer=true`) while live deltas exist (P1-3). */
    showStaleEphemeralBanner?: boolean;
    constrainedHeightPx?: number;
    isDark?: boolean;
    onToggleTurn: (turnId: string) => void;
    /** P1-2: Explicit retry handler calling `expandTurn(turnId)` instead of toggling off. */
    onRetryTurnProcess: (turnId: string) => void;
    onLoadOlderProcess: (turnId: string) => void;
    onLoadNewerProcess: (turnId: string) => void;
    onJumpLatestProcess: (turnId: string) => void;
    onRespondCard: (
        row: SessionMainMessageV2,
        decision: 'resolved' | 'rejected',
        answerText?: string,
    ) => Promise<CardActionResult> | CardActionResult | void;
    onLoadMissingBoundary: (missingBeforeMainSeq: number, turnId: string) => void;
    refCallback: (el: HTMLDivElement | null) => void;
}

function normalizeDecodedPayload(raw: unknown, fallbackCipher: string): MockDecodedPayload {
    if (raw && typeof raw === 'object' && 'kind' in raw && 'text' in raw) {
        return raw as MockDecodedPayload;
    }
    if (typeof raw === 'string') {
        if (raw.startsWith('decrypted:')) {
            return decodeMockPayload({ t: 'encrypted', c: raw.slice('decrypted:'.length) });
        }
        return decodeMockPayload({ t: 'encrypted', c: raw });
    }
    return decodeMockPayload({ t: 'encrypted', c: fallbackCipher });
}

function statusColors(status: string, isDark: boolean): { bg: string; fg: string; border: string } {
    switch (status) {
        case 'running':
        case 'finalizing':
        case 'preparing':
            return {
                bg: isDark ? 'rgba(59, 130, 246, 0.18)' : 'rgba(37, 99, 235, 0.1)',
                fg: isDark ? '#93c5fd' : '#1d4ed8',
                border: isDark ? 'rgba(59, 130, 246, 0.4)' : 'rgba(37, 99, 235, 0.25)',
            };
        case 'waiting_input':
        case 'pending':
            return {
                bg: isDark ? 'rgba(245, 158, 11, 0.18)' : 'rgba(217, 119, 6, 0.12)',
                fg: isDark ? '#fcd34d' : '#b45309',
                border: isDark ? 'rgba(245, 158, 11, 0.42)' : 'rgba(217, 119, 6, 0.3)',
            };
        case 'completed':
        case 'resolved':
            return {
                bg: isDark ? 'rgba(16, 185, 129, 0.18)' : 'rgba(5, 150, 105, 0.1)',
                fg: isDark ? '#6ee7b7' : '#047857',
                border: isDark ? 'rgba(16, 185, 129, 0.38)' : 'rgba(5, 150, 105, 0.26)',
            };
        case 'rejected':
        case 'failed':
        case 'aborted':
        case 'interrupted':
        case 'cancelled':
        case 'expired':
            return {
                bg: isDark ? 'rgba(239, 68, 68, 0.18)' : 'rgba(220, 38, 38, 0.1)',
                fg: isDark ? '#fca5a5' : '#b91c1c',
                border: isDark ? 'rgba(239, 68, 68, 0.4)' : 'rgba(220, 38, 38, 0.25)',
            };
        default:
            return {
                bg: isDark ? 'rgba(148, 163, 184, 0.15)' : 'rgba(100, 116, 139, 0.1)',
                fg: isDark ? '#cbd5e1' : '#475569',
                border: isDark ? 'rgba(148, 163, 184, 0.3)' : 'rgba(100, 116, 139, 0.22)',
            };
    }
}

/** Lightweight safe renderer for markdown text containing code fences and GFM tables (React text nodes only). */
const RichMockMarkdown = React.memo((props: { text: string; isDark: boolean }) => {
    const blocks = React.useMemo(() => {
        const result: Array<
            | { type: 'text'; content: string }
            | { type: 'code'; lang: string; content: string }
            | { type: 'table'; headers: string[]; rows: string[][] }
        > = [];
        const lines = props.text.split('\n');
        let i = 0;
        let textBuf: string[] = [];

        const flushText = () => {
            if (textBuf.length > 0) {
                const joined = textBuf.join('\n').trim();
                if (joined) result.push({ type: 'text', content: joined });
                textBuf = [];
            }
        };

        while (i < lines.length) {
            const line = lines[i];
            if (line.startsWith('```')) {
                flushText();
                const lang = line.slice(3).trim();
                const codeLines: string[] = [];
                i += 1;
                while (i < lines.length && !lines[i].startsWith('```')) {
                    codeLines.push(lines[i]);
                    i += 1;
                }
                i += 1;
                result.push({ type: 'code', lang, content: codeLines.join('\n') });
                continue;
            }
            if (
                line.trim().startsWith('|') &&
                i + 1 < lines.length &&
                lines[i + 1].trim().startsWith('|') &&
                lines[i + 1].includes('---')
            ) {
                flushText();
                const parseRow = (r: string) =>
                    r
                        .trim()
                        .replace(/^\|/, '')
                        .replace(/\|$/, '')
                        .split('|')
                        .map((c) => c.trim());
                const headers = parseRow(line);
                i += 2;
                const tableRows: string[][] = [];
                while (i < lines.length && lines[i].trim().startsWith('|')) {
                    tableRows.push(parseRow(lines[i]));
                    i += 1;
                }
                result.push({ type: 'table', headers, rows: tableRows });
                continue;
            }
            textBuf.push(line);
            i += 1;
        }
        flushText();
        return result;
    }, [props.text]);

    const borderColor = props.isDark ? '#334155' : '#e2e8f0';
    const codeBg = props.isDark ? '#0f172a' : '#f8fafc';
    const tableHeadBg = props.isDark ? '#1e293b' : '#f1f5f9';

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {blocks.map((block, idx) => {
                if (block.type === 'code') {
                    return (
                        <div
                            key={idx}
                            style={{
                                backgroundColor: codeBg,
                                border: `1px solid ${borderColor}`,
                                borderRadius: 8,
                                overflowX: 'auto',
                                padding: '8px 10px',
                            }}
                        >
                            {block.lang && (
                                <div
                                    style={{
                                        fontSize: 10,
                                        textTransform: 'uppercase',
                                        opacity: 0.65,
                                        marginBottom: 4,
                                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                    }}
                                >
                                    {block.lang}
                                </div>
                            )}
                            <pre
                                style={{
                                    margin: 0,
                                    fontSize: 12,
                                    lineHeight: '1.45',
                                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                    whiteSpace: 'pre',
                                }}
                            >
                                {block.content}
                            </pre>
                        </div>
                    );
                }
                if (block.type === 'table') {
                    return (
                        <div
                            key={idx}
                            style={{
                                overflowX: 'auto',
                                border: `1px solid ${borderColor}`,
                                borderRadius: 8,
                            }}
                        >
                            <table
                                style={{
                                    borderCollapse: 'collapse',
                                    width: 'max-content',
                                    minWidth: '100%',
                                    fontSize: 12,
                                }}
                            >
                                <thead>
                                    <tr style={{ backgroundColor: tableHeadBg }}>
                                        {block.headers.map((h, hIdx) => (
                                            <th
                                                key={hIdx}
                                                style={{
                                                    textAlign: 'left',
                                                    padding: '6px 10px',
                                                    borderBottom: `1px solid ${borderColor}`,
                                                    fontWeight: 600,
                                                    whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {h}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody>
                                    {block.rows.map((row, rIdx) => (
                                        <tr key={rIdx}>
                                            {row.map((cell, cIdx) => (
                                                <td
                                                    key={cIdx}
                                                    style={{
                                                        padding: '5px 10px',
                                                        borderBottom:
                                                            rIdx < block.rows.length - 1
                                                                ? `1px solid ${borderColor}`
                                                                : 'none',
                                                        whiteSpace: 'nowrap',
                                                    }}
                                                >
                                                    {cell}
                                                </td>
                                            ))}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    );
                }
                return (
                    <div
                        key={idx}
                        style={{
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            lineHeight: '1.5',
                            fontSize: 14,
                        }}
                    >
                        {block.content}
                    </div>
                );
            })}
        </div>
    );
});

const ImageAttachmentsStrip = React.memo(
    (props: { images: NonNullable<MockDecodedPayload['images']>; isDark: boolean }) => {
        const bg = props.isDark ? '#1e293b' : '#f1f5f9';
        const border = props.isDark ? '#334155' : '#cbd5e1';
        return (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                {props.images.map((img) => {
                    const aspect = img.width > 0 && img.height > 0 ? img.width / img.height : 16 / 9;
                    const boxWidth = 148;
                    const boxHeight = Math.round(Math.min(140, Math.max(72, boxWidth / aspect)));
                    return (
                        <div
                            key={img.id}
                            style={{
                                width: boxWidth,
                                height: boxHeight,
                                borderRadius: 8,
                                border: `1px solid ${border}`,
                                backgroundColor: bg,
                                display: 'flex',
                                flexDirection: 'column',
                                justifyContent: 'space-between',
                                padding: 8,
                                boxSizing: 'border-box',
                            }}
                        >
                            <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.85 }}>
                                IMG {img.width}x{img.height}
                            </div>
                            <div
                                style={{
                                    fontSize: 11,
                                    opacity: 0.7,
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                }}
                                title={img.alt}
                            >
                                {img.alt}
                            </div>
                        </div>
                    );
                })}
            </div>
        );
    },
);

const EphemeralSlotsPanel = React.memo(
    (props: {
        turnId: string;
        slots: Readonly<Record<string, EphemeralStreamSlotState>>;
        isDark: boolean;
    }) => {
        const entries = Object.entries(props.slots).filter(
            ([, slot]) => !slot.turnTerminated && slot.status !== 'cleared',
        );
        if (entries.length === 0) return null;

        const border = props.isDark ? 'rgba(59, 130, 246, 0.45)' : 'rgba(37, 99, 235, 0.35)';
        const bg = props.isDark ? 'rgba(30, 58, 138, 0.24)' : 'rgba(239, 246, 255, 0.9)';
        const fg = props.isDark ? '#dbeafe' : '#1e3a8a';

        return (
            <div
                data-v2-ephemeral-panel="true"
                data-v2-turn-id={props.turnId}
                style={{
                    marginLeft: 28,
                    marginRight: 16,
                    marginTop: 4,
                    marginBottom: 4,
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: `1px dashed ${border}`,
                    backgroundColor: bg,
                    color: fg,
                    fontSize: 12,
                }}
            >
                {entries.map(([partId, slot]) => (
                    <div key={`${partId}:${slot.streamEpoch}`} style={{ marginBottom: 4 }}>
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                fontSize: 11,
                                opacity: 0.85,
                                marginBottom: 4,
                                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                            }}
                        >
                            <span>LIVE STREAM</span>
                            <span>part={partId}</span>
                            <span>
                                e{slot.streamEpoch}/d{slot.lastAppliedDeltaSeq}/cp{slot.snapshotThroughDeltaSeq}
                            </span>
                            {slot.status === 'awaiting_checkpoint' && (
                                <span style={{ color: '#f59e0b', fontWeight: 600 }}>
                                    syncing checkpoint...
                                </span>
                            )}
                        </div>
                        <div
                            data-v2-ephemeral-text="true"
                            style={{
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                lineHeight: '1.45',
                            }}
                        >
                            {slot.assembledPayload}
                            <span style={{ opacity: 0.7 }}> ▋</span>
                        </div>
                    </div>
                ))}
            </div>
        );
    },
);

/** P1-3: Explicit jump-to-tail banner shown in historical process windows instead of stitching live deltas across a gap. */
const StaleEphemeralTailBanner = React.memo(
    (props: {
        turnId: string;
        isDark: boolean;
        onJumpLatest: (turnId: string) => void;
    }) => {
        const border = props.isDark ? 'rgba(59, 130, 246, 0.45)' : 'rgba(37, 99, 235, 0.35)';
        const bg = props.isDark ? 'rgba(30, 58, 138, 0.22)' : 'rgba(239, 246, 255, 0.92)';
        const fg = props.isDark ? '#93c5fd' : '#1d4ed8';

        return (
            <div
                data-v2-ephemeral-stale-banner={props.turnId}
                style={{
                    marginLeft: 28,
                    marginRight: 16,
                    marginTop: 6,
                    marginBottom: 4,
                    padding: '6px 12px',
                    borderRadius: 8,
                    border: `1px solid ${border}`,
                    backgroundColor: bg,
                    color: fg,
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                }}
            >
                <span>Live streaming updates in progress (newer steps hidden)</span>
                <button
                    type="button"
                    data-v2-ephemeral-jump-latest={props.turnId}
                    onClick={() => props.onJumpLatest(props.turnId)}
                    style={{
                        border: `1px solid ${border}`,
                        backgroundColor: '#2563eb',
                        color: '#ffffff',
                        borderRadius: 6,
                        padding: '3px 10px',
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: 'pointer',
                        flexShrink: 0,
                    }}
                >
                    Jump to latest tail
                </button>
            </div>
        );
    },
);

export const ChatListV2WebRow = React.memo((props: ChatListV2WebRowProps) => {
    const {
        item,
        store,
        capturedEpoch,
        isExpanded,
        processSubState,
        processError,
        processHasMoreOlder,
        processHasMoreNewer,
        ephemeralSlots,
        showEphemeralSlots,
        showStaleEphemeralBanner,
        constrainedHeightPx,
        isDark = false,
        onToggleTurn,
        onRetryTurnProcess,
        onLoadOlderProcess,
        onLoadNewerProcess,
        onJumpLatestProcess,
        onRespondCard,
        onLoadMissingBoundary,
        refCallback,
    } = props;

    const [previewOpen, setPreviewOpen] = React.useState(false);
    const [questionReply, setQuestionReply] = React.useState('');
    const [cardSubmitState, setCardSubmitState] = React.useState<{
        status: 'idle' | 'submitting' | 'conflict' | 'error' | 'done';
        message: string | null;
    }>({ status: 'idle', message: null });

    // Clear stale local card submission banner whenever card revision/state advances
    const cardStateSig =
        item.kind === 'main' && item.row.itemType === 'card'
            ? `${item.row.cardState}:${item.row.decisionVersion}:${item.row.rowRevision}`
            : '';
    React.useEffect(() => {
        setCardSubmitState({ status: 'idle', message: null });
    }, [cardStateSig]);

    const outerStyle: React.CSSProperties =
        constrainedHeightPx != null
            ? { height: constrainedHeightPx, overflow: 'hidden', flexShrink: 0 }
            : { flexShrink: 0 };

    const textPrimary = isDark ? '#f1f5f9' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#64748b';
    const cardBg = isDark ? '#1e293b' : '#ffffff';
    const cardBorder = isDark ? '#334155' : '#e2e8f0';

    const handleCardDecision = React.useCallback(
        async (row: SessionMainMessageV2, decision: 'resolved' | 'rejected', answerText?: string) => {
            if (cardSubmitState.status === 'submitting') return;
            setCardSubmitState({ status: 'submitting', message: 'Submitting...' });
            try {
                const res = await onRespondCard(row, decision, answerText);
                if (res && !res.ok) {
                    const isConflict =
                        res.status === 'conflict' ||
                        (res.message?.toLowerCase().includes('version') ?? false);
                    setCardSubmitState({
                        status: isConflict ? 'conflict' : 'error',
                        message:
                            res.message ??
                            (isConflict
                                ? 'Decision version conflict — card was updated elsewhere.'
                                : 'Failed to submit card response.'),
                    });
                    return;
                }
                setCardSubmitState({ status: 'done', message: null });
                setQuestionReply('');
            } catch (err) {
                setCardSubmitState({
                    status: 'error',
                    message: err instanceof Error ? err.message : String(err),
                });
            }
        },
        [cardSubmitState.status, onRespondCard],
    );

    let body: React.ReactNode = null;
    let dataAttrs: Record<string, string | number | undefined> = {
        'data-v2-row-key': item.key,
        'data-v2-item-kind': item.kind,
    };

    if (item.kind === 'process_boundary_placeholder') {
        dataAttrs = {
            ...dataAttrs,
            'data-v2-turn-id': item.turnId,
            'data-v2-missing-before': item.missingBeforeMainSeq,
        };
        body = (
            <div style={{ padding: '4px 16px 4px 28px' }}>
                <div
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: `1px dashed ${isDark ? '#475569' : '#94a3b8'}`,
                        backgroundColor: isDark ? 'rgba(30, 41, 59, 0.7)' : '#f8fafc',
                        color: textMuted,
                        fontSize: 12,
                    }}
                >
                    <span>
                        Process steps #{item.fromProcessSeq}..#{item.toProcessSeq} ({item.count} steps)
                        require main boundary before #{item.missingBeforeMainSeq}
                    </span>
                    <button
                        type="button"
                        onClick={() => onLoadMissingBoundary(item.missingBeforeMainSeq, item.turnId)}
                        style={{
                            border: `1px solid ${cardBorder}`,
                            backgroundColor: cardBg,
                            color: textPrimary,
                            borderRadius: 6,
                            padding: '4px 10px',
                            fontSize: 12,
                            cursor: 'pointer',
                            flexShrink: 0,
                        }}
                    >
                        Load boundary
                    </button>
                </div>
            </div>
        );
    } else if (item.kind === 'process') {
        const row: SessionProcessMessageV2 = item.row;
        // Mandatory Phase 1 contract: always pass explicit `capturedEpoch`.
        const decrypted = normalizeDecodedPayload(
            store.decryptProcessRow(row, capturedEpoch),
            row.content.c,
        );
        dataAttrs = {
            ...dataAttrs,
            'data-v2-turn-id': row.turnId,
            'data-v2-process-seq': row.processSeq,
            'data-v2-after-main-seq': row.afterMainSeq,
            'data-v2-part-kind': row.partKind,
        };
        const kindBadgeColor =
            row.partKind === 'tool'
                ? '#0284c7'
                : row.partKind === 'tool_result'
                  ? '#059669'
                  : '#7c3aed';
        body = (
            <div style={{ padding: '3px 16px 3px 28px' }}>
                <div
                    style={{
                        borderLeft: `2px solid ${isDark ? '#475569' : '#cbd5e1'}`,
                        paddingLeft: 12,
                        paddingTop: 4,
                        paddingBottom: 4,
                        color: textPrimary,
                        fontSize: 13,
                    }}
                >
                    <div
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            fontSize: 11,
                            color: textMuted,
                            marginBottom: 2,
                        }}
                    >
                        <span
                            style={{
                                fontWeight: 600,
                                color: kindBadgeColor,
                                textTransform: 'uppercase',
                            }}
                        >
                            {row.partKind}
                        </span>
                        {decrypted.toolName && (
                            <span
                                style={{
                                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                    color: textPrimary,
                                }}
                            >
                                {decrypted.toolName}
                            </span>
                        )}
                        <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                            step #{row.processSeq} (after #{row.afterMainSeq})
                        </span>
                        {item.pendingFinalizationReplacement && (
                            <span style={{ color: '#d97706', fontWeight: 600 }}>
                                syncing final...
                            </span>
                        )}
                    </div>
                    <div
                        style={{
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            lineHeight: '1.45',
                            color: isDark ? '#cbd5e1' : '#334155',
                        }}
                    >
                        {decrypted.text}
                    </div>
                </div>
                {showEphemeralSlots && ephemeralSlots && (
                    <EphemeralSlotsPanel
                        turnId={row.turnId}
                        slots={ephemeralSlots}
                        isDark={isDark}
                    />
                )}
                {showStaleEphemeralBanner && (
                    <StaleEphemeralTailBanner
                        turnId={row.turnId}
                        isDark={isDark}
                        onJumpLatest={onJumpLatestProcess}
                    />
                )}
            </div>
        );
    } else {
        // `item.kind === 'main'`
        const row: SessionMainMessageV2 = item.row;
        // Mandatory Phase 1 contract: always pass explicit `capturedEpoch`.
        const decrypted = normalizeDecodedPayload(
            store.decryptMainRow(row, capturedEpoch),
            row.content.c,
        );
        dataAttrs = {
            ...dataAttrs,
            'data-v2-main-id': row.id,
            'data-v2-main-seq': row.mainSeq,
            'data-v2-main-type': row.itemType,
            'data-v2-turn-id': row.turnId ?? undefined,
            'data-v2-card-id': row.cardId ?? undefined,
            'data-v2-card-state': row.cardState ?? undefined,
            'data-v2-landmark': row.landmark ?? undefined,
        };

        if (row.itemType === 'turn_process' && row.turnId) {
            const turnId = row.turnId;
            const turnStatus = row.turnControl?.turnStatus ?? 'completed';
            const stepCount = row.turnControl?.lastProcessSeq ?? 0;
            const badge = statusColors(turnStatus, isDark);
            const isRetrying =
                processSubState === 'subscribing' || processSubState === 'snapshot_loading';

            body = (
                <div style={{ padding: '6px 16px' }}>
                    <div
                        style={{
                            borderRadius: 10,
                            border: `1px solid ${badge.border}`,
                            backgroundColor: isDark ? '#162032' : '#f8fafc',
                            padding: '8px 12px',
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 10,
                                flexWrap: 'wrap',
                            }}
                        >
                            <button
                                type="button"
                                data-v2-turn-toggle={turnId}
                                data-v2-turn-expanded={isExpanded ? 'true' : 'false'}
                                onClick={() => onToggleTurn(turnId)}
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 8,
                                    border: 'none',
                                    background: 'transparent',
                                    padding: 0,
                                    cursor: 'pointer',
                                    color: textPrimary,
                                    textAlign: 'left',
                                    fontSize: 13,
                                    fontWeight: 600,
                                }}
                            >
                                <span>{isExpanded ? '▼' : '▶'}</span>
                                <span>{decrypted.title ?? `Turn ${turnId}`}</span>
                                <span
                                    style={{
                                        fontSize: 11,
                                        padding: '2px 7px',
                                        borderRadius: 999,
                                        backgroundColor: badge.bg,
                                        color: badge.fg,
                                        border: `1px solid ${badge.border}`,
                                        fontWeight: 600,
                                    }}
                                >
                                    {turnStatus}
                                </span>
                                <span
                                    style={{
                                        fontSize: 11,
                                        color: textMuted,
                                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                    }}
                                >
                                    {stepCount} steps · #{row.mainSeq}
                                </span>
                            </button>

                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                {isExpanded && processSubState && (
                                    <span
                                        data-v2-process-sub-state={processSubState}
                                        style={{
                                            fontSize: 11,
                                            color: textMuted,
                                            fontFamily:
                                                'ui-monospace, SFMono-Regular, Menlo, monospace',
                                        }}
                                    >
                                        ws:{processSubState}
                                    </span>
                                )}
                                {isExpanded && processHasMoreOlder && (
                                    <button
                                        type="button"
                                        data-v2-proc-older={turnId}
                                        onClick={() => onLoadOlderProcess(turnId)}
                                        style={{
                                            border: `1px solid ${cardBorder}`,
                                            backgroundColor: cardBg,
                                            color: textPrimary,
                                            borderRadius: 6,
                                            padding: '3px 8px',
                                            fontSize: 11,
                                            cursor: 'pointer',
                                        }}
                                    >
                                        ↑ Older steps
                                    </button>
                                )}
                                {isExpanded && processHasMoreNewer && (
                                    <>
                                        <button
                                            type="button"
                                            data-v2-proc-newer={turnId}
                                            onClick={() => onLoadNewerProcess(turnId)}
                                            style={{
                                                border: `1px solid ${cardBorder}`,
                                                backgroundColor: cardBg,
                                                color: textPrimary,
                                                borderRadius: 6,
                                                padding: '3px 8px',
                                                fontSize: 11,
                                                cursor: 'pointer',
                                            }}
                                        >
                                            ↓ Newer steps
                                        </button>
                                        <button
                                            type="button"
                                            data-v2-proc-latest={turnId}
                                            onClick={() => onJumpLatestProcess(turnId)}
                                            style={{
                                                border: `1px solid ${badge.border}`,
                                                backgroundColor: badge.bg,
                                                color: badge.fg,
                                                borderRadius: 6,
                                                padding: '3px 8px',
                                                fontSize: 11,
                                                cursor: 'pointer',
                                                fontWeight: 600,
                                            }}
                                        >
                                            Latest tail
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>

                        {decrypted.text && (
                            <div style={{ marginTop: 4, fontSize: 12, color: textMuted }}>
                                {decrypted.text}
                            </div>
                        )}

                        {processError && (
                            <div
                                data-v2-process-error={turnId}
                                style={{
                                    marginTop: 6,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: 8,
                                    padding: '6px 8px',
                                    borderRadius: 6,
                                    backgroundColor: 'rgba(220, 38, 38, 0.1)',
                                    color: isDark ? '#fca5a5' : '#b91c1c',
                                    fontSize: 12,
                                }}
                            >
                                <span>Process error: {processError}</span>
                                <button
                                    type="button"
                                    data-v2-process-retry={turnId}
                                    disabled={isRetrying}
                                    onClick={() => onRetryTurnProcess(turnId)}
                                    style={{
                                        border: '1px solid currentColor',
                                        background: 'transparent',
                                        color: 'inherit',
                                        borderRadius: 4,
                                        padding: '2px 8px',
                                        fontSize: 11,
                                        cursor: isRetrying ? 'default' : 'pointer',
                                        opacity: isRetrying ? 0.6 : 1,
                                    }}
                                >
                                    {isRetrying ? 'Retrying...' : 'Retry'}
                                </button>
                            </div>
                        )}
                    </div>

                    {isExpanded && showEphemeralSlots && ephemeralSlots && (
                        <EphemeralSlotsPanel
                            turnId={turnId}
                            slots={ephemeralSlots}
                            isDark={isDark}
                        />
                    )}
                    {isExpanded && showStaleEphemeralBanner && (
                        <StaleEphemeralTailBanner
                            turnId={turnId}
                            isDark={isDark}
                            onJumpLatest={onJumpLatestProcess}
                        />
                    )}
                </div>
            );
        } else if (row.itemType === 'user') {
            const isRedacted = decrypted.kind === 'redacted' || decrypted.redacted === true;
            body = (
                <div
                    style={{
                        padding: '6px 16px',
                        display: 'flex',
                        justifyContent: 'flex-end',
                    }}
                >
                    <div
                        style={{
                            maxWidth: '82%',
                            borderRadius: 14,
                            padding: '10px 14px',
                            backgroundColor: isRedacted
                                ? isDark
                                    ? '#334155'
                                    : '#e2e8f0'
                                : isDark
                                  ? '#1d4ed8'
                                  : '#2563eb',
                            color: isRedacted ? textMuted : '#ffffff',
                            fontStyle: isRedacted ? 'italic' : 'normal',
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 10,
                                fontSize: 11,
                                opacity: 0.8,
                                marginBottom: 4,
                            }}
                        >
                            <span>User {row.landmark ? `· ${row.landmark}` : ''}</span>
                            <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                                #{row.mainSeq} · r{row.readableThrough}
                            </span>
                        </div>
                        <div
                            style={{
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                fontSize: 14,
                                lineHeight: '1.5',
                            }}
                        >
                            {decrypted.text}
                        </div>
                        {decrypted.images && decrypted.images.length > 0 && (
                            <ImageAttachmentsStrip images={decrypted.images} isDark={true} />
                        )}
                    </div>
                </div>
            );
        } else if (row.itemType === 'card') {
            const state: CardState = row.cardState ?? 'pending';
            const badge = statusColors(state, isDark);
            const capability = classifyCardCapability(row, decrypted);
            const isPending = state === 'pending';
            const isSubmitting = cardSubmitState.status === 'submitting';
            dataAttrs['data-v2-card-capability'] = capability;

            body = (
                <div style={{ padding: '6px 16px' }}>
                    <div
                        style={{
                            borderRadius: 12,
                            border: `1px solid ${badge.border}`,
                            backgroundColor: cardBg,
                            padding: '12px 14px',
                            color: textPrimary,
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                marginBottom: 6,
                            }}
                        >
                            <div style={{ fontWeight: 600, fontSize: 14 }}>
                                {decrypted.title ?? `Card ${row.cardId}`}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span
                                    style={{
                                        fontSize: 10,
                                        textTransform: 'uppercase',
                                        color: textMuted,
                                    }}
                                >
                                    {capability}
                                </span>
                                <span
                                    style={{
                                        fontSize: 11,
                                        padding: '2px 8px',
                                        borderRadius: 999,
                                        backgroundColor: badge.bg,
                                        color: badge.fg,
                                        border: `1px solid ${badge.border}`,
                                        fontWeight: 600,
                                    }}
                                >
                                    {state}
                                </span>
                                <span
                                    style={{
                                        fontSize: 11,
                                        color: textMuted,
                                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                    }}
                                >
                                    #{row.mainSeq} · v{row.decisionVersion ?? 0}
                                </span>
                            </div>
                        </div>

                        <div style={{ fontSize: 13, color: textMuted, marginBottom: 8 }}>
                            {decrypted.text}
                        </div>

                        {/* Preview capability: producer-managed preview ONLY, NEVER generic Approve/Reject (P1-4) */}
                        {capability === 'preview' && decrypted.htmlPreview && (
                            <div style={{ marginBottom: 8 }}>
                                <button
                                    type="button"
                                    data-v2-card-preview-toggle={row.cardId ?? row.id}
                                    onClick={() => setPreviewOpen((v) => !v)}
                                    style={{
                                        border: `1px solid ${cardBorder}`,
                                        backgroundColor: isDark ? '#0f172a' : '#f8fafc',
                                        color: textPrimary,
                                        borderRadius: 6,
                                        padding: '4px 10px',
                                        fontSize: 12,
                                        cursor: 'pointer',
                                    }}
                                >
                                    {previewOpen ? 'Hide HTML Preview' : 'Inspect HTML Preview'}
                                </button>
                                {previewOpen && (
                                    <pre
                                        style={{
                                            marginTop: 6,
                                            padding: 8,
                                            borderRadius: 6,
                                            backgroundColor: isDark ? '#0f172a' : '#f1f5f9',
                                            fontSize: 11,
                                            overflowX: 'auto',
                                            fontFamily:
                                                'ui-monospace, SFMono-Regular, Menlo, monospace',
                                        }}
                                    >
                                        {decrypted.htmlPreview}
                                    </pre>
                                )}
                            </div>
                        )}

                        {/* Approval capability (P1-4) */}
                        {capability === 'approval' && isPending && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <button
                                    type="button"
                                    data-v2-card-approve={row.cardId ?? row.id}
                                    disabled={isSubmitting}
                                    onClick={() => void handleCardDecision(row, 'resolved')}
                                    style={{
                                        border: 'none',
                                        backgroundColor: '#059669',
                                        color: '#ffffff',
                                        borderRadius: 7,
                                        padding: '6px 12px',
                                        fontSize: 12,
                                        fontWeight: 600,
                                        cursor: isSubmitting ? 'default' : 'pointer',
                                        opacity: isSubmitting ? 0.65 : 1,
                                    }}
                                >
                                    {isSubmitting ? 'Submitting...' : 'Approve'}
                                </button>
                                <button
                                    type="button"
                                    data-v2-card-reject={row.cardId ?? row.id}
                                    disabled={isSubmitting}
                                    onClick={() => void handleCardDecision(row, 'rejected')}
                                    style={{
                                        border: '1px solid #dc2626',
                                        backgroundColor: 'transparent',
                                        color: isDark ? '#fca5a5' : '#dc2626',
                                        borderRadius: 7,
                                        padding: '6px 12px',
                                        fontSize: 12,
                                        fontWeight: 600,
                                        cursor: isSubmitting ? 'default' : 'pointer',
                                        opacity: isSubmitting ? 0.65 : 1,
                                    }}
                                >
                                    Reject
                                </button>
                            </div>
                        )}

                        {/* Question capability (P1-4) */}
                        {capability === 'question' && isPending && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <input
                                    type="text"
                                    data-v2-card-question-input={row.cardId ?? row.id}
                                    value={questionReply}
                                    onChange={(e) => setQuestionReply(e.target.value)}
                                    placeholder="Type your answer..."
                                    disabled={isSubmitting}
                                    style={{
                                        flex: 1,
                                        border: `1px solid ${cardBorder}`,
                                        backgroundColor: isDark ? '#0f172a' : '#f8fafc',
                                        color: textPrimary,
                                        borderRadius: 7,
                                        padding: '5px 10px',
                                        fontSize: 12,
                                    }}
                                />
                                <button
                                    type="button"
                                    data-v2-card-question-submit={row.cardId ?? row.id}
                                    disabled={isSubmitting || questionReply.trim().length === 0}
                                    onClick={() =>
                                        void handleCardDecision(
                                            row,
                                            'resolved',
                                            questionReply.trim(),
                                        )
                                    }
                                    style={{
                                        border: 'none',
                                        backgroundColor: '#2563eb',
                                        color: '#ffffff',
                                        borderRadius: 7,
                                        padding: '6px 12px',
                                        fontSize: 12,
                                        fontWeight: 600,
                                        cursor:
                                            isSubmitting || questionReply.trim().length === 0
                                                ? 'default'
                                                : 'pointer',
                                        opacity:
                                            isSubmitting || questionReply.trim().length === 0
                                                ? 0.55
                                                : 1,
                                    }}
                                >
                                    {isSubmitting ? 'Submitting...' : 'Submit'}
                                </button>
                            </div>
                        )}

                        {cardSubmitState.message && (
                            <div
                                data-v2-card-feedback={cardSubmitState.status}
                                style={{
                                    marginTop: 6,
                                    fontSize: 11,
                                    color:
                                        cardSubmitState.status === 'conflict'
                                            ? '#d97706'
                                            : cardSubmitState.status === 'error'
                                              ? '#dc2626'
                                              : textMuted,
                                }}
                            >
                                {cardSubmitState.message}
                            </div>
                        )}
                    </div>
                </div>
            );
        } else if (row.itemType === 'event') {
            body = (
                <div style={{ padding: '4px 16px' }}>
                    <div
                        style={{
                            borderRadius: 8,
                            border: `1px solid ${cardBorder}`,
                            backgroundColor: isDark ? 'rgba(51, 65, 85, 0.4)' : '#f8fafc',
                            padding: '6px 12px',
                            fontSize: 12,
                            color: textMuted,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                        }}
                    >
                        <span>
                            <strong>{decrypted.title ?? 'Event'}:</strong> {decrypted.text}
                        </span>
                        <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                            #{row.mainSeq}
                        </span>
                    </div>
                </div>
            );
        } else {
            // `assistant`
            body = (
                <div style={{ padding: '6px 16px' }}>
                    <div
                        style={{
                            borderRadius: 12,
                            border: `1px solid ${cardBorder}`,
                            backgroundColor: cardBg,
                            padding: '12px 14px',
                            color: textPrimary,
                        }}
                    >
                        <div
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                fontSize: 11,
                                color: textMuted,
                                marginBottom: 6,
                            }}
                        >
                            <span>Assistant {row.landmark ? `· ${row.landmark}` : ''}</span>
                            <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                                #{row.mainSeq} · r{row.readableThrough} · rev{row.rowRevision}
                            </span>
                        </div>
                        <RichMockMarkdown text={decrypted.text} isDark={isDark} />
                        {decrypted.images && decrypted.images.length > 0 && (
                            <ImageAttachmentsStrip images={decrypted.images} isDark={isDark} />
                        )}
                    </div>
                </div>
            );
        }
    }

    return (
        <div style={outerStyle}>
            <div
                ref={refCallback}
                data-chat-row="true"
                {...dataAttrs}
                style={{ display: 'flex', flexDirection: 'column' }}
            >
                {body}
            </div>
        </div>
    );
});
