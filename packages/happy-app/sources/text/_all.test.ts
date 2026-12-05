import { describe, expect, it } from 'vitest';
import { getLanguageNativeName, resolveDeviceLanguage } from './_all';

describe('resolveDeviceLanguage', () => {
    it('resolves iOS Simplified Chinese locales to zh-Hans', () => {
        const lang = resolveDeviceLanguage([
            { languageTag: 'zh-Hans-CN', languageCode: 'zh', languageScriptCode: 'Hans', languageRegionCode: 'CN' },
        ]);
        expect(lang).toBe('zh-Hans');
        expect(getLanguageNativeName(lang)).toBe('简体中文');
    });

    it('resolves iOS Traditional Chinese locales to zh-Hant', () => {
        const lang = resolveDeviceLanguage([
            { languageTag: 'zh-Hant-TW', languageCode: 'zh', languageScriptCode: 'Hant', languageRegionCode: 'TW' },
        ]);
        expect(lang).toBe('zh-Hant');
        expect(getLanguageNativeName(lang)).toBe('繁體中文');
    });

    it('prefers explicit script over region for Chinese locales', () => {
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-Hans-TW', languageCode: 'zh', languageScriptCode: 'Hans', languageRegionCode: 'TW' },
            ]),
        ).toBe('zh-Hans');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-Hant-CN', languageCode: 'zh', languageScriptCode: 'Hant', languageRegionCode: 'CN' },
            ]),
        ).toBe('zh-Hant');
    });

    it('resolves Chinese locales without script code using tag or region (Web/Android)', () => {
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-CN', languageCode: 'zh', languageScriptCode: null, languageRegionCode: 'CN' },
            ]),
        ).toBe('zh-Hans');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-TW', languageCode: 'zh', languageScriptCode: null, languageRegionCode: 'TW' },
            ]),
        ).toBe('zh-Hant');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-HK', languageCode: 'zh', languageScriptCode: null, languageRegionCode: 'HK' },
            ]),
        ).toBe('zh-Hant');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-MO', languageCode: 'zh', languageScriptCode: null, languageRegionCode: 'MO' },
            ]),
        ).toBe('zh-Hant');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-Hans', languageCode: 'zh', languageScriptCode: null, languageRegionCode: null },
            ]),
        ).toBe('zh-Hans');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh-Hant', languageCode: 'zh', languageScriptCode: null, languageRegionCode: null },
            ]),
        ).toBe('zh-Hant');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'zh', languageCode: 'zh', languageScriptCode: null, languageRegionCode: null },
            ]),
        ).toBe('zh-Hans');
    });

    it('falls through unsupported preferred locales to the first supported locale', () => {
        expect(
            resolveDeviceLanguage([
                { languageTag: 'fr-FR', languageCode: 'fr', languageScriptCode: null, languageRegionCode: 'FR' },
                { languageTag: 'zh-Hans-CN', languageCode: 'zh', languageScriptCode: 'Hans', languageRegionCode: 'CN' },
                { languageTag: 'en-US', languageCode: 'en', languageScriptCode: null, languageRegionCode: 'US' },
            ]),
        ).toBe('zh-Hans');
    });

    it('resolves non-Chinese supported languages and defaults to en when none match', () => {
        expect(
            resolveDeviceLanguage([
                { languageTag: 'ja-JP', languageCode: 'ja', languageScriptCode: null, languageRegionCode: 'JP' },
            ]),
        ).toBe('ja');
        expect(
            resolveDeviceLanguage([
                { languageTag: 'ko-KR', languageCode: 'ko', languageScriptCode: null, languageRegionCode: 'KR' },
            ]),
        ).toBe('en');
        expect(resolveDeviceLanguage([])).toBe('en');
        expect(resolveDeviceLanguage(null)).toBe('en');
    });
});
