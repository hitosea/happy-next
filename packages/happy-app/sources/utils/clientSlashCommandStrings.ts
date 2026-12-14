import { t } from '@/text';
import type { ClientSlashCommandStrings } from './clientSlashCommands';

export function buildClientSlashCommandStrings(): ClientSlashCommandStrings {
    return {
        errorTitle: t('common.error'),
        forkExtraArgs: t('session.slashCommands.forkExtraArgs'),
        forkBusy: t('session.slashCommands.forkBusy'),
        forkNoHistory: t('session.slashCommands.forkNoHistory'),
        renameUnavailable: t('session.slashCommands.renameUnavailable'),
        renameFailed: t('sessionInfo.failedToRenameSession'),
        renamed: (title) => t('session.slashCommands.renamed', { title }),
        planSwitched: t('session.slashCommands.planSwitched'),
        defaultSwitched: t('session.slashCommands.defaultSwitched'),
        modelSwitched: (label) => t('session.slashCommands.modelSwitched', { label }),
        modelSwitchedDefault: t('session.slashCommands.modelSwitchedDefault'),
        modelAmbiguous: (query, options) => t('session.slashCommands.modelAmbiguous', { query, options }),
        modelNotFound: (query, options) => t('session.slashCommands.modelNotFound', { query, options: options ?? '' }),
        modelListUnavailable: t('session.slashCommands.modelListUnavailable'),
        effortSwitched: (label) => t('session.slashCommands.effortSwitched', { label }),
        effortUnsupported: t('session.slashCommands.effortUnsupported'),
        effortSelectModelFirst: t('session.slashCommands.effortSelectModelFirst'),
        effortAmbiguous: (query, options) => t('session.slashCommands.effortAmbiguous', { query, options }),
        effortNotFound: (query, options) => t('session.slashCommands.effortNotFound', { query, options }),
    };
}
