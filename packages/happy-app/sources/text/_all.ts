/**
 * Centralized language configuration for the Happy app
 * This file contains all supported languages, their metadata, and configuration
 * 
 * When adding a new language:
 * 1. Add the language code to the SupportedLanguage type
 * 2. Add the language metadata to SUPPORTED_LANGUAGES
 * 3. Create a new translation file in translations/[code].ts
 * 4. Import and add the translation to the translations object in index.ts
 */

/**
 * Supported language codes
 */
export type SupportedLanguage = 'en' | 'ru' | 'pl' | 'es' | 'it' | 'pt' | 'ca' | 'zh-Hans' | 'zh-Hant' | 'ja';

/**
 * Language metadata interface
 */
export interface LanguageInfo {
    code: SupportedLanguage;
    nativeName: string;
    englishName: string;
}

/**
 * All supported languages with their native and English names
 */
export const SUPPORTED_LANGUAGES: Record<SupportedLanguage, LanguageInfo> = {
    en: {
        code: 'en',
        nativeName: 'English',
        englishName: 'English'
    },
    ru: {
        code: 'ru',
        nativeName: 'Русский',
        englishName: 'Russian'
    },
    pl: {
        code: 'pl',
        nativeName: 'Polski',
        englishName: 'Polish'
    },
    es: {
        code: 'es',
        nativeName: 'Español',
        englishName: 'Spanish'
    },
    it: {
        code: 'it',
        nativeName: 'Italiano',
        englishName: 'Italian'
    },
    pt: {
        code: 'pt',
        nativeName: 'Português',
        englishName: 'Portuguese'
    },
    ca: {
        code: 'ca',
        nativeName: 'Català',
        englishName: 'Catalan'
    },
    'zh-Hans': {
        code: 'zh-Hans',
        nativeName: '简体中文',
        englishName: 'Chinese (Simplified)'
    },
    'zh-Hant': {
        code: 'zh-Hant',
        nativeName: '繁體中文',
        englishName: 'Chinese (Traditional)'
    },
    ja: {
        code: 'ja',
        nativeName: '日本語',
        englishName: 'Japanese'
    }
} as const;

/**
 * Helper to get language native name by code
 */
export function getLanguageNativeName(code: SupportedLanguage): string {
    return SUPPORTED_LANGUAGES[code].nativeName;
}

/**
 * Helper to get language English name by code
 */
export function getLanguageEnglishName(code: SupportedLanguage): string {
    return SUPPORTED_LANGUAGES[code].englishName;
}

/**
 * Array of all supported language codes
 */
export const SUPPORTED_LANGUAGE_CODES: SupportedLanguage[] = Object.keys(SUPPORTED_LANGUAGES) as SupportedLanguage[];

/**
 * Default language code
 */
export const DEFAULT_LANGUAGE: SupportedLanguage = 'en';

/**
 * Minimal locale shape compatible with `expo-localization`'s `Locale`
 */
export interface DeviceLocale {
    languageCode?: string | null;
    languageScriptCode?: string | null;
    languageRegionCode?: string | null;
    languageTag?: string | null;
}

const TRADITIONAL_CHINESE_REGIONS = new Set(['TW', 'HK', 'MO']);

/**
 * Resolve the best supported app language from a prioritized list of device locales.
 * Handles Chinese script/region variants (`zh-Hans`, `zh-Hant`) as well as multi-locale fallback.
 */
export function resolveDeviceLanguage(locales: readonly DeviceLocale[] | null | undefined): SupportedLanguage {
    if (!locales) {
        return DEFAULT_LANGUAGE;
    }

    for (const locale of locales) {
        const tagParts = locale.languageTag ? locale.languageTag.split(/[-_]/).filter(Boolean) : [];
        const languageCode = (locale.languageCode || tagParts[0] || '').toLowerCase();
        if (!languageCode) {
            continue;
        }

        if (languageCode === 'zh') {
            const script = (
                locale.languageScriptCode ||
                tagParts.find((part) => part.toLowerCase() === 'hans' || part.toLowerCase() === 'hant') ||
                ''
            ).toLowerCase();

            if (script === 'hans') {
                return 'zh-Hans';
            }
            if (script === 'hant') {
                return 'zh-Hant';
            }

            const region = (
                locale.languageRegionCode ||
                tagParts.slice(1).find((part) => /^[a-zA-Z]{2}$/.test(part)) ||
                ''
            ).toUpperCase();

            if (TRADITIONAL_CHINESE_REGIONS.has(region)) {
                return 'zh-Hant';
            }

            return 'zh-Hans';
        }

        if (languageCode in SUPPORTED_LANGUAGES) {
            return languageCode as SupportedLanguage;
        }
    }

    return DEFAULT_LANGUAGE;
}
