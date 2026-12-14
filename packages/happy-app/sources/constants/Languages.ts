// Language type definition
export interface Language {
    code: string | null; // null for autodetect
    name: string;
    nativeName: string;
    region?: string;
}

// Languages supported by Happy Voice (Doubao Seeduplex 3.0 & Seed-TTS 3.0).
// First option is autodetect (null value).
export const LANGUAGES: Language[] = [
    { code: null, name: 'Auto-detect', nativeName: 'Auto-detect' },
    { code: 'zh-CN', name: 'Chinese', nativeName: '中文' },
    { code: 'en-US', name: 'English', nativeName: 'English' },
    { code: 'ja-JP', name: 'Japanese', nativeName: '日本語' },
    { code: 'es-ES', name: 'Spanish', nativeName: 'Español' },
    { code: 'id-ID', name: 'Indonesian', nativeName: 'Bahasa Indonesia' },
    { code: 'vi-VN', name: 'Vietnamese', nativeName: 'Tiếng Việt' },
    { code: 'ar-SA', name: 'Arabic', nativeName: 'العربية' },
    { code: 'pt-BR', name: 'Portuguese', nativeName: 'Português' },
    { code: 'th-TH', name: 'Thai', nativeName: 'ไทย' },
    { code: 'ms-MY', name: 'Malay', nativeName: 'Bahasa Melayu' },
    { code: 'ru-RU', name: 'Russian', nativeName: 'Русский' },
    { code: 'hi-IN', name: 'Hindi', nativeName: 'हिन्दी' },
    { code: 'sw-KE', name: 'Swahili', nativeName: 'Kiswahili' },
    { code: 'de-DE', name: 'German', nativeName: 'Deutsch' },
    { code: 'fr-FR', name: 'French', nativeName: 'Français' },
    { code: 'it-IT', name: 'Italian', nativeName: 'Italiano' },
    { code: 'ko-KR', name: 'Korean', nativeName: '한국어' },
    { code: 'fil-PH', name: 'Filipino', nativeName: 'Filipino' },
    { code: 'nl-NL', name: 'Dutch', nativeName: 'Nederlands' },
    { code: 'he-IL', name: 'Hebrew', nativeName: 'עברית' },
    { code: 'ur-PK', name: 'Urdu', nativeName: 'اردو' },
];

/**
 * Format display name for a language
 */
export const getLanguageDisplayName = (language: Language) => {
    const parts = [];

    if (language.name !== language.nativeName) {
        parts.push(`${language.name} (${language.nativeName})`);
    } else {
        parts.push(language.name);
    }

    if (language.region) {
        parts.push(language.region);
    }

    return parts.join(' - ');
};

/**
 * Find a language by its code (including null for autodetect)
 */
export const findLanguageByCode = (code: string | null): Language | undefined => {
    return LANGUAGES.find(lang => lang.code === code);
};
