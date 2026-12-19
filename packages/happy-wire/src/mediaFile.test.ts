import { describe, expect, it } from 'vitest';
import { getMediaFileInfo } from './mediaFile';

describe('getMediaFileInfo', () => {
    it('recognizes common audio and video extensions regardless of case', () => {
        expect(getMediaFileInfo('A_yunjian.MP3')).toEqual({ kind: 'audio', mimeType: 'audio/mpeg' });
        expect(getMediaFileInfo('/tmp/001_douyin_v1.mp4')).toEqual({ kind: 'video', mimeType: 'video/mp4' });
        expect(getMediaFileInfo('/tmp/voice.m4a')).toEqual({ kind: 'audio', mimeType: 'audio/mp4' });
    });

    it('prefers an explicit audio or video MIME type for ambiguous containers', () => {
        expect(getMediaFileInfo('clip.webm', 'audio/webm; codecs=opus')).toEqual({ kind: 'audio', mimeType: 'audio/webm' });
        expect(getMediaFileInfo('clip.ogg', 'video/ogg')).toEqual({ kind: 'video', mimeType: 'video/ogg' });
        expect(getMediaFileInfo('voice.ogg')).toEqual({ kind: 'audio', mimeType: 'audio/ogg' });
    });

    it('leaves other files alone, including TypeScript sources and extensionless names', () => {
        expect(getMediaFileInfo('readme.md')).toBeNull();
        expect(getMediaFileInfo('index.ts')).toBeNull();
        expect(getMediaFileInfo('mp3')).toBeNull();
        expect(getMediaFileInfo('archive.mp4.zip')).toBeNull();
        expect(getMediaFileInfo('file.bin', 'application/octet-stream')).toBeNull();
        expect(getMediaFileInfo('a.__proto__')).toBeNull();
    });
});
