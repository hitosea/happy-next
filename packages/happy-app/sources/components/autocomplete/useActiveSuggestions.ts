import { ValueSync } from '@/utils/sync';
import * as React from 'react';

interface SuggestionOptions {
    clampSelection?: boolean;  // If true, clamp instead of preserving exact position
    autoSelectFirst?: boolean; // If true, automatically select first item when suggestions appear
    wrapAround?: boolean;      // If true, wrap around when reaching top/bottom
}

import type { QuickCommand } from '@/utils/quickCommands';

export interface ActiveSuggestionItem {
    key: string;
    text: string;
    component: React.ElementType;
    bypassClientSlashCommand?: boolean;
    kind?: 'command' | 'skill' | 'quick-command' | 'session';
    scope?: string;
    source?: string;
    sectionLabel?: string;
    quickCommand?: QuickCommand;
}

export function useActiveSuggestions<T extends ActiveSuggestionItem = ActiveSuggestionItem>(
    query: string | null, 
    handler: (query: string) => Promise<T[]>,
    options: SuggestionOptions = {}
) {
    const { 
        clampSelection = true, 
        autoSelectFirst = true,
        wrapAround = true 
    } = options;

    const currentPrefix = query ? query[0] : null;
    const latestQueryRef = React.useRef<string | null>(query);
    latestQueryRef.current = query;

    // State for suggestions, tagged with the prefix that produced them so switching between
    // prefixes (e.g. `#` -> `@`) or reopening after close never flashes stale items or leaks selection.
    const [state, setState] = React.useState<{
        suggestions: T[];
        selected: number;
        prefix: string | null;
    }>({
        suggestions: [],
        selected: -1,
        prefix: null,
    });

    const moveUp = React.useCallback(() => {
        setState((prev) => {
            if (prev.suggestions.length === 0) return prev;
            
            if (prev.selected <= 0) {
                // At top or nothing selected
                if (wrapAround) {
                    return { ...prev, selected: prev.suggestions.length - 1 };
                } else {
                    return { ...prev, selected: 0 };
                }
            }
            // Move up
            return { ...prev, selected: prev.selected - 1 };
        });
    }, [wrapAround]);

    const moveDown = React.useCallback(() => {
        setState((prev) => {
            if (prev.suggestions.length === 0) return prev;
            
            if (prev.selected >= prev.suggestions.length - 1) {
                // At bottom
                if (wrapAround) {
                    return { ...prev, selected: 0 };
                } else {
                    return { ...prev, selected: prev.suggestions.length - 1 };
                }
            }
            // If nothing selected, select first
            if (prev.selected < 0) {
                return { ...prev, selected: 0 };
            }
            // Move down
            return { ...prev, selected: prev.selected + 1 };
        });
    }, [wrapAround]);

    // Sync query to suggestions
    const sync = React.useMemo(() => {
        return new ValueSync<string | null>(async (nextQuery) => {
            if (!nextQuery) {
                return;
            }
            const nextPrefix = nextQuery[0];
            const suggestions = await handler(nextQuery);
            // Discard stale async results if the query was cleared or switched to another prefix.
            if (latestQueryRef.current !== nextQuery) {
                return;
            }
            setState((prev) => {
                const isSamePrefix = prev.prefix === nextPrefix;
                const prevSuggestions = isSamePrefix ? prev.suggestions : [];
                const prevSelected = isSamePrefix ? prev.selected : -1;

                if (clampSelection) {
                    let newSelected = prevSelected;
                    
                    if (suggestions.length === 0) {
                        newSelected = -1;
                    } else if (autoSelectFirst && prevSuggestions.length === 0) {
                        newSelected = 0;
                    } else if (prevSelected >= suggestions.length) {
                        newSelected = suggestions.length - 1;
                    } else if (prevSelected < 0 && suggestions.length > 0 && autoSelectFirst) {
                        newSelected = 0;
                    }
                    
                    return { suggestions, selected: newSelected, prefix: nextPrefix };
                } else {
                    if (prevSelected >= 0 && prevSelected < prevSuggestions.length) {
                        const previousKey = prevSuggestions[prevSelected].key;
                        const newIndex = suggestions.findIndex(s => s.key === previousKey);
                        if (newIndex !== -1) {
                            return { suggestions, selected: newIndex, prefix: nextPrefix };
                        }
                    }

                    const clampedSelection = Math.min(prevSelected, suggestions.length - 1);
                    return {
                        suggestions,
                        selected: clampedSelection < 0 && suggestions.length > 0 && autoSelectFirst ? 0 : clampedSelection,
                        prefix: nextPrefix,
                    };
                }
            });
        });
    }, [clampSelection, autoSelectFirst, handler]);

    // Clear stale suggestions immediately when query closes or switches prefix
    React.useEffect(() => {
        setState((prev) => {
            const shouldReset = !query || (prev.prefix !== null && prev.prefix !== currentPrefix);
            if (!shouldReset) return prev;
            if (prev.suggestions.length === 0 && prev.selected === -1 && prev.prefix === null) return prev;
            return { suggestions: [], selected: -1, prefix: null };
        });
        sync.setValue(query);
    }, [query, currentPrefix, sync]);

    // Synchronously suppress stale suggestions when query is empty or belongs to a different prefix
    if (!query || state.prefix !== currentPrefix) {
        return [[], -1, moveUp, moveDown] as const;
    }

    // Return state suggestions
    return [state.suggestions, state.selected, moveUp, moveDown] as const;
}