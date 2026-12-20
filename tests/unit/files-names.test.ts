// File names (docs/plans/archive/agent-files.md R13, A7): the name rule the CLI and the daemon each apply, the suffix rule
// for a taken name, and the names of one upload made unique.

import { describe, expect, it } from 'vitest';

import {
  FILE_NAME_MAX_BYTES,
  fileNameProblem,
  isPreviewableAudio,
  isPreviewableImage,
  isPreviewableMedia,
  isPreviewableVideo,
  MAX_INLINE_PREVIEWS,
  previewAudioType,
  previewImageType,
  previewMediaType,
  previewVideoType,
  suffixedName,
  uniqueNames,
} from '../../src/shared/files.js';

// The five problems are fixed sentences callers show the user; each test compares the whole sentence.
const SLASH_OR_CONTROL = 'the name is "." or "..", or holds "/", NUL or another control character';
const DOT_FIRST = 'a returned name may not begin with "."';

describe('the name rule (R13, A7)', () => {
  it.each([
    ['../x', SLASH_OR_CONTROL],
    ['a/b', SLASH_OR_CONTROL],
    ['.', SLASH_OR_CONTROL],
    ['..', SLASH_OR_CONTROL],
    ['line\nbreak', SLASH_OR_CONTROL],
    ['nul\u0000', SLASH_OR_CONTROL],
    ['del\u007f', SLASH_OR_CONTROL],
    ['c1\u0085', SLASH_OR_CONTROL],
    ['', 'the name is empty'],
    ['x'.repeat(256), 'the name is over 255 bytes in UTF-8'],
    ['é'.repeat(128), 'the name is over 255 bytes in UTF-8'],
    ['é', 'the name is not in Unicode NFC'],
  ])('refuses %j', (name, problem) => {
    expect(fileNameProblem(name, { returned: false })).toBe(problem);
  });

  it('accepts ordinary names, spaces and Unicode, at exactly 255 bytes', () => {
    for (const name of [
      'notes.txt',
      'My Report.pdf',
      '.bashrc',
      'résumé.pdf',
      'x'.repeat(255),
      'é'.repeat(127) + 'x',
    ]) {
      expect(fileNameProblem(name, { returned: false })).toBeUndefined();
    }
  });

  it('a returned name may not begin with "." (it becomes a host path); others pass as attached names do', () => {
    expect(fileNameProblem('.x', { returned: true })).toBe(DOT_FIRST);
    expect(fileNameProblem('.bashrc', { returned: true })).toBe(DOT_FIRST);
    expect(fileNameProblem('../x', { returned: true })).toBe(SLASH_OR_CONTROL);
    expect(fileNameProblem('out.txt', { returned: true })).toBeUndefined();
  });

  it('a decomposed é is refused as not NFC, and its NFC form passes the rule', () => {
    const decomposed = 'café.txt';
    expect(fileNameProblem(decomposed, { returned: false })).toBe('the name is not in Unicode NFC');
    expect(fileNameProblem(decomposed.normalize('NFC'), { returned: false })).toBeUndefined();
    expect(decomposed.normalize('NFC')).toBe('café.txt');
  });
});

describe('the suffix rule for a taken name (R13, A7)', () => {
  it('puts -n before the last extension, or at the end when the only dot is the first character', () => {
    expect(suffixedName('a.tar.gz', 2)).toBe('a.tar-2.gz');
    expect(suffixedName('.bashrc', 2)).toBe('.bashrc-2');
    expect(suffixedName('notes', 2)).toBe('notes-2');
    expect(suffixedName('out.txt', 3)).toBe('out-3.txt');
  });

  it('a taken 255-byte name of two-byte characters becomes 255 bytes or fewer with -2, never splitting a character', () => {
    const fits = 'é'.repeat(126) + '.xa'; // 252 + 3 = 255 bytes
    expect(Buffer.byteLength(fits)).toBe(255);
    const suffixed = suffixedName(fits, 2);
    // "-2.xa" takes 5 bytes, leaving 250 for the stem: exactly 125 whole é, the one dropped character removed whole.
    expect(suffixed).toBe('é'.repeat(125) + '-2.xa');
    expect(Buffer.byteLength(suffixed)).toBe(FILE_NAME_MAX_BYTES);
  });

  it('two files of one upload with one name are <name> and <name>-2; a third is <name>-3', () => {
    expect(uniqueNames(['notes.txt', 'notes.txt', 'b.txt', 'notes.txt'])).toEqual([
      'notes.txt',
      'notes-2.txt',
      'b.txt',
      'notes-3.txt',
    ]);
  });

  it('a suffixed name the upload already holds is skipped: the next free suffix is taken', () => {
    expect(uniqueNames(['a-2.txt', 'a.txt', 'a.txt'])).toEqual(['a-2.txt', 'a.txt', 'a-3.txt']);
    expect(uniqueNames(['a.txt', 'a-2.txt', 'a-3.txt', 'a.txt', 'a.txt'])).toEqual([
      'a.txt',
      'a-2.txt',
      'a-3.txt',
      'a-4.txt',
      'a-5.txt',
    ]);
  });

  it.each([
    [1, 'suffixedName: the suffix number must be an integer from 2, not 1'],
    [0, 'suffixedName: the suffix number must be an integer from 2, not 0'],
    [-2, 'suffixedName: the suffix number must be an integer from 2, not -2'],
    [2.5, 'suffixedName: the suffix number must be an integer from 2, not 2.5'],
    [Number.NaN, 'suffixedName: the suffix number must be an integer from 2, not NaN'],
  ])('refuses the suffix number %s: a suffix is an integer from 2', (n, message) => {
    expect(() => suffixedName('a.txt', n)).toThrow(new Error(message));
  });
});

describe('an extension that leaves no room for the suffix (completion review, finding 12)', () => {
  it('is treated as part of the name: the suffix goes at the end, the name trimmed to 255 bytes; two such files of one upload get distinct names', async () => {
    const { suffixedName, uniqueNames, fileNameProblem } = await import('../../src/shared/files.js');
    const name = `a.${'e'.repeat(253)}`;
    expect(Buffer.byteLength(name)).toBe(255);
    const second = suffixedName(name, 2);
    expect(second).toBe(`a.${'e'.repeat(251)}-2`);
    expect(Buffer.byteLength(second)).toBe(255);
    expect(fileNameProblem(second, { returned: true })).toBeUndefined();
    expect(uniqueNames([name, name])).toEqual([name, second]);
  });

  // The rule is by characters, not bytes (R3-SEM-034): an extension that leaves room for fewer bytes than the stem's first
  // character — a two-, three- or four-byte one — leaves no character before the suffix, so the name is kept whole and
  // trimmed; when the first character fits exactly, the suffix goes before the extension as usual.
  it.each([
    ['a two-byte é with 1 byte of room', `é.${'e'.repeat(251)}`, 254, `é.${'e'.repeat(250)}-2`],
    ['a three-byte ア with 2 bytes of room', `ア.${'e'.repeat(250)}`, 254, `ア.${'e'.repeat(249)}-2`],
    ['a four-byte 😀 with 3 bytes of room', `😀.${'e'.repeat(249)}`, 254, `😀.${'e'.repeat(248)}-2`],
    ['a two-byte é with exactly its 2 bytes of room', `é.${'e'.repeat(250)}`, 253, `é-2.${'e'.repeat(250)}`],
    ['a four-byte 😀 with exactly its 4 bytes of room', `😀.${'e'.repeat(248)}`, 253, `😀-2.${'e'.repeat(248)}`],
  ])('keeps the stem when its first character is %s', (_, name, bytes, second) => {
    expect(Buffer.byteLength(name)).toBe(bytes);
    expect(suffixedName(name, 2)).toBe(second);
    expect(Buffer.byteLength(second)).toBe(255);
    expect(fileNameProblem(second, { returned: true })).toBeUndefined();
    expect(uniqueNames([name, name])).toEqual([name, second]);
  });
});

describe('the inline preview rule (3d-modeler R18, A16)', () => {
  it.each(['preview-1.png', 'photo.jpg', 'photo.jpeg', 'UPPER.PNG', 'Mixed.JpEg', 'a.b.png', 'x y.png'])(
    'admits %j',
    (name) => {
      expect(isPreviewableImage(name)).toBe(true);
    },
  );

  it.each(['model.step', 'model.3mf', 'anim.gif', 'pic.webp', 'logo.svg', 'png', '.png', 'a.png.exe', 'a.pngx', ''])(
    'refuses %j',
    (name) => {
      expect(isPreviewableImage(name)).toBe(false);
    },
  );

  it('bounds the inline previews of one message at 8 (MAX_INLINE_PREVIEWS)', () => {
    expect(MAX_INLINE_PREVIEWS).toBe(8);
  });
});

describe('the inline video preview rule (video-generation R20)', () => {
  it.each(['clip.mp4', 'walk.MP4', 'a.b.webm', 'Mixed.WebM', 'x y.mp4'])('admits %j', (name) => {
    expect(isPreviewableVideo(name)).toBe(true);
  });

  it.each(['clip.mov', 'clip.m4v', 'clip.mkv', 'clip.mpeg', 'anim.gif', 'mp4', '.mp4', 'a.mp4.exe', 'a.mp4x', ''])(
    'refuses %j',
    (name) => {
      expect(isPreviewableVideo(name)).toBe(false);
    },
  );

  it('types a video by its extension, and refuses to type one the rule refuses', () => {
    expect([previewVideoType('clip.mp4'), previewVideoType('walk.WEBM')]).toEqual(['video/mp4', 'video/webm']);
    expect(() => previewVideoType('clip.mov')).toThrow('clip.mov is not a previewable video');
  });

  it('shares one rule with images: a still is drawn, a clip is played, both are previewable media', () => {
    expect(
      ['a.png', 'a.JPG', 'a.jpeg', 'a.mp4', 'a.webm', 'a.wav', 'a.gif', 'a.mov', 'a.mp3', 'notes.txt'].map((name) => [
        name,
        isPreviewableMedia(name),
      ]),
    ).toEqual([
      ['a.png', true],
      ['a.JPG', true],
      ['a.jpeg', true],
      ['a.mp4', true],
      ['a.webm', true],
      ['a.wav', true],
      ['a.gif', false],
      ['a.mov', false],
      ['a.mp3', false],
      ['notes.txt', false],
    ]);
    expect(['a.png', 'a.mp4', 'a.webm', 'a.WAV'].map(previewMediaType)).toEqual([
      'image/png',
      'video/mp4',
      'video/webm',
      'audio/wav',
    ]);
    expect(previewMediaType('a.JPG')).toBe(previewImageType('a.JPG'));
    expect(() => previewMediaType('a.mov')).toThrow('a.mov is not a previewable image');
  });
});

describe('the inline sound preview rule (docs/plans/archive/film-crew.md R26)', () => {
  it.each(['take.wav', 'MIX.WAV', 'w1v2l1.wav', 'a b.Wav'])('admits %j', (name) => {
    expect(isPreviewableAudio(name)).toBe(true);
  });

  it.each(['take.mp3', 'take.flac', 'take.ogg', 'take.wave', 'wav', '.wav', 'a.wav.exe', 'a.wavx', ''])(
    'refuses %j',
    (name) => {
      expect(isPreviewableAudio(name)).toBe(false);
    },
  );

  it('types a sound audio/wav, and refuses to type one the rule refuses', () => {
    expect([previewAudioType('take.wav'), previewAudioType('MIX.WAV')]).toEqual(['audio/wav', 'audio/wav']);
    expect(() => previewAudioType('take.mp3')).toThrow('take.mp3 is not a previewable sound');
  });
});
