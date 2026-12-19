import { describe, expect, it } from 'vitest';
import { decodeSharedFileParam, encodeSharedFileParam } from './sharedMediaRoute';

describe('shared media route params', () => {
    it('round-trips a shared file with non-ASCII names and paths', () => {
        const file = {
            path: '/Users/dev/作品/样音 1.mp3',
            name: '样音 1.mp3',
            size: 55632,
            mimeType: 'audio/mpeg',
            version: 'abc123',
        };
        expect(decodeSharedFileParam(encodeSharedFileParam(file))).toEqual(file);
    });

    it('rejects malformed or incomplete parameters', () => {
        expect(decodeSharedFileParam(undefined)).toBeNull();
        expect(decodeSharedFileParam('not-base64-or-json')).toBeNull();
        expect(decodeSharedFileParam(btoa(JSON.stringify({ name: 'x.mp4' })))).toBeNull();
    });
});
