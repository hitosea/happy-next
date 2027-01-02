import * as React from 'react';
import {
    type LandmarkItemV2,
    type MainSeq,
    type MessageLandmarkV2,
} from '@/sync/chatV2';

export interface ChatListV2WebMinimapProps {
    landmarks: readonly LandmarkItemV2[];
    firstStableFrameNotified: boolean;
    landmarksLoaded: boolean;
    landmarksLoading: boolean;
    landmarksHasMore: boolean;
    activeMainSeq: number;
    isJumping: boolean;
    isDark?: boolean;
    onJumpToMainSeq: (seq: MainSeq) => void;
    onLoadOlderLandmarks: () => void;
}

const LANDMARK_META: Record<MessageLandmarkV2, { label: string; color: string }> = {
    prompt: { label: 'Prompt', color: '#2563eb' },
    question: { label: 'Question', color: '#d97706' },
    'question-answer': { label: 'Answer', color: '#059669' },
    preview: { label: 'Preview', color: '#7c3aed' },
    'preview-answer': { label: 'Preview OK', color: '#0d9488' },
    resource: { label: 'Resource', color: '#db2777' },
};

const LANDMARK_ITEM_HEIGHT_PX = 48;
const LANDMARK_OVERSCAN = 12;

function findActiveLandmarkMainSeq(
    landmarks: readonly LandmarkItemV2[],
    activeMainSeq: number,
): number | null {
    if (landmarks.length === 0 || activeMainSeq <= 0) return null;
    let best: number | null = null;
    for (let i = 0; i < landmarks.length; i++) {
        const lm = landmarks[i];
        if (lm.mainSeq <= activeMainSeq) {
            best = lm.mainSeq;
        } else {
            break;
        }
    }
    return best ?? landmarks[0].mainSeq;
}

export const ChatListV2WebMinimap = React.memo((props: ChatListV2WebMinimapProps) => {
    const {
        landmarks,
        firstStableFrameNotified,
        landmarksLoaded,
        landmarksLoading,
        landmarksHasMore,
        activeMainSeq,
        isJumping,
        isDark = false,
        onJumpToMainSeq,
        onLoadOlderLandmarks,
    } = props;

    const listElRef = React.useRef<HTMLDivElement | null>(null);
    const [scrollTop, setScrollTop] = React.useState(0);
    const [viewportHeight, setViewportHeight] = React.useState(700);

    React.useEffect(() => {
        const el = listElRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        setViewportHeight(el.clientHeight || 700);
        const ro = new ResizeObserver((entries) => {
            const h = entries[0]?.contentRect?.height ?? el.clientHeight;
            if (h > 0) setViewportHeight(h);
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    const highlightedSeq = React.useMemo(
        () => findActiveLandmarkMainSeq(landmarks, activeMainSeq),
        [landmarks, activeMainSeq],
    );

    // Lightweight fixed-height virtualization for large landmark lists (prevents unbounded DOM nodes)
    const totalHeight = landmarks.length * LANDMARK_ITEM_HEIGHT_PX;
    const startIdx = Math.max(
        0,
        Math.floor(scrollTop / LANDMARK_ITEM_HEIGHT_PX) - LANDMARK_OVERSCAN,
    );
    const endIdx = Math.min(
        landmarks.length,
        Math.ceil((scrollTop + viewportHeight) / LANDMARK_ITEM_HEIGHT_PX) + LANDMARK_OVERSCAN,
    );
    const visibleLandmarks = landmarks.slice(startIdx, endIdx);
    const topSpacerPx = startIdx * LANDMARK_ITEM_HEIGHT_PX;

    const panelBg = isDark ? '#0f172a' : '#f8fafc';
    const border = isDark ? '#1e293b' : '#e2e8f0';
    const textPrimary = isDark ? '#f1f5f9' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#64748b';

    return (
        <aside
            data-v2-minimap="true"
            data-v2-landmarks-loaded={landmarksLoaded ? 'true' : 'false'}
            data-v2-landmarks-count={landmarks.length}
            style={{
                width: 224,
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                borderLeft: `1px solid ${border}`,
                backgroundColor: panelBg,
                color: textPrimary,
                height: '100%',
                overflow: 'hidden',
            }}
        >
            <div
                style={{
                    padding: '10px 12px',
                    borderBottom: `1px solid ${border}`,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                }}
            >
                <div style={{ fontSize: 12, fontWeight: 700 }}>
                    Minimap ({landmarks.length})
                </div>
                <span
                    style={{
                        fontSize: 10,
                        color: textMuted,
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    }}
                >
                    {!firstStableFrameNotified
                        ? 'deferred'
                        : landmarksLoading
                          ? 'loading...'
                          : isJumping
                            ? 'jumping...'
                            : 'ready'}
                </span>
            </div>

            <div
                ref={listElRef}
                onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                style={{
                    flex: 1,
                    overflowY: 'auto',
                    padding: '8px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                }}
            >
                {!firstStableFrameNotified && (
                    <div style={{ fontSize: 12, color: textMuted, padding: 8 }}>
                        Deferred until first stable frame...
                    </div>
                )}

                {firstStableFrameNotified && landmarksHasMore && (
                    <button
                        type="button"
                        data-v2-minimap-load-older="true"
                        disabled={landmarksLoading}
                        onClick={onLoadOlderLandmarks}
                        style={{
                            border: `1px solid ${border}`,
                            backgroundColor: isDark ? '#1e293b' : '#ffffff',
                            color: textPrimary,
                            borderRadius: 6,
                            padding: '5px 8px',
                            fontSize: 11,
                            cursor: landmarksLoading ? 'default' : 'pointer',
                            marginBottom: 4,
                            flexShrink: 0,
                        }}
                    >
                        {landmarksLoading ? 'Loading older...' : '↑ Load older landmarks'}
                    </button>
                )}

                {landmarks.length > 0 && (
                    <div style={{ height: totalHeight, position: 'relative', flexShrink: 0 }}>
                        <div style={{ transform: `translateY(${topSpacerPx}px)` }}>
                            {visibleLandmarks.map((lm) => {
                                const meta = LANDMARK_META[lm.landmark];
                                const isActive = highlightedSeq === lm.mainSeq;
                                return (
                                    <button
                                        key={lm.mainId}
                                        type="button"
                                        data-v2-landmark-item={lm.mainSeq}
                                        data-v2-landmark-kind={lm.landmark}
                                        data-v2-landmark-active={isActive ? 'true' : 'false'}
                                        onClick={() => onJumpToMainSeq(lm.mainSeq)}
                                        style={{
                                            display: 'flex',
                                            flexDirection: 'column',
                                            alignItems: 'flex-start',
                                            justifyContent: 'center',
                                            gap: 2,
                                            width: '100%',
                                            height: LANDMARK_ITEM_HEIGHT_PX - 4,
                                            marginBottom: 4,
                                            boxSizing: 'border-box',
                                            textAlign: 'left',
                                            padding: '4px 8px',
                                            borderRadius: 7,
                                            border: isActive
                                                ? `1px solid ${meta.color}`
                                                : '1px solid transparent',
                                            backgroundColor: isActive
                                                ? isDark
                                                    ? 'rgba(37, 99, 235, 0.2)'
                                                    : 'rgba(37, 99, 235, 0.08)'
                                                : 'transparent',
                                            cursor: 'pointer',
                                            color: textPrimary,
                                        }}
                                    >
                                        <div
                                            style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: 6,
                                                width: '100%',
                                                fontSize: 11,
                                            }}
                                        >
                                            <span
                                                style={{
                                                    width: 7,
                                                    height: 7,
                                                    borderRadius: 999,
                                                    backgroundColor: meta.color,
                                                    flexShrink: 0,
                                                }}
                                            />
                                            <span style={{ fontWeight: 600, color: meta.color }}>
                                                {meta.label}
                                            </span>
                                            <span
                                                style={{
                                                    marginLeft: 'auto',
                                                    color: textMuted,
                                                    fontFamily:
                                                        'ui-monospace, SFMono-Regular, Menlo, monospace',
                                                }}
                                            >
                                                #{lm.mainSeq}
                                            </span>
                                        </div>
                                        <div
                                            style={{
                                                fontSize: 11,
                                                color: textMuted,
                                                width: '100%',
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                            }}
                                        >
                                            {lm.previewCiphertext ?? lm.mainId}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                )}

                {firstStableFrameNotified && !landmarksLoading && landmarks.length === 0 && (
                    <div style={{ fontSize: 12, color: textMuted, padding: 8 }}>
                        No landmarks in this session.
                    </div>
                )}
            </div>
        </aside>
    );
});
