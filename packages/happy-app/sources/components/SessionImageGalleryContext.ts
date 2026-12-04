import * as React from 'react';
import type { SessionGalleryTarget } from './sessionImageGallery';

export type SessionImageGalleryContextValue = {
    open: (target: SessionGalleryTarget) => void;
};

export const SessionImageGalleryContext = React.createContext<SessionImageGalleryContextValue | null>(null);

export function useSessionImageGallery(): SessionImageGalleryContextValue | null {
    return React.useContext(SessionImageGalleryContext);
}
