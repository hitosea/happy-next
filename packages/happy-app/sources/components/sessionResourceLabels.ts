import type { SessionResourceKind } from '@/sync/sessionResources';
import { t } from '@/text';

/** The resources page's tabs, in order. */
export const SESSION_RESOURCE_KINDS: SessionResourceKind[] = ['image', 'file', 'preview', 'read'];

export function sessionResourceKindLabel(kind: SessionResourceKind): string {
    switch (kind) {
        case 'image': return t('sessionResources.images');
        case 'file': return t('sessionResources.files');
        case 'preview': return t('sessionResources.pages');
        case 'read': return t('sessionResources.aiRead');
    }
}
