// The critic's boxes measured, its set and its scoring (evals/image-critic/boxes.ts; docs/plans/archive/image-generation.md
// R48 (j), A75): each picture of the set by its sha256 (the probe's nine cut from its sheet, byte for byte the previews),
// each consult the director's own, naming the picture at its channel name and an edit's source; the ball's truth the
// placement scenario's own red-region centroid of the fixture; each truth's mark by the fixed bounds; and the scoring —
// a case is right only when the director's mark from the critic's box is the truth's, a missing or `none` box not met.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BOX_CASES, SOURCE_FILES, accuracy, boxScore, type BoxCase } from '../../evals/image-critic/boxes.js';
import { lookBodyOf, placementOf } from '../../images/image-generation-director/src/protocol.js';
import { redRegion } from '../studio/centroid.js';

const FIXTURES = join(import.meta.dirname, '..', '..', 'evals', 'image-correction', 'fixtures');
const sha256 = (name: string): string =>
  createHash('sha256')
    .update(readFileSync(join(FIXTURES, name)))
    .digest('hex');
const byId = (id: string): BoxCase => {
  const c = BOX_CASES.find((k) => k.id === id);
  if (c === undefined) throw new Error(`no box case ${id}`);
  return c;
};

describe('the box set (evals/image-critic/boxes.ts)', () => {
  it('holds sixteen pictures, each fixture by its sha256, at distinct channel names', () => {
    expect(BOX_CASES.map((c) => [c.id, c.file, c.at, sha256(c.file).slice(0, 16)])).toEqual([
      ['ufo-b18', 'b18-preview.png', 'b18-preview.png', 'eac2d2498e6659cf'],
      ['ufo-b19', 'b19-preview.png', 'b19-preview.png', 'bd5372d97b0a4f57'],
      ['ufo-b19e', 'b19e-preview.png', 'b20-preview.png', 'bf2019849740ddfd'],
      [
        'ufo-probe-firered-image-edit-1-1',
        'boxes/probe-firered-image-edit-1-1-preview.png',
        'b31-preview.png',
        '16af2fd6023dc2cb',
      ],
      ['ufo-probe-hidream-e1-1', 'boxes/probe-hidream-e1-1-preview.png', 'b32-preview.png', '215a8ae390801a16'],
      ['ufo-probe-hidream-o1', 'boxes/probe-hidream-o1-preview.png', 'b33-preview.png', '53a135bb014f4db4'],
      ['ufo-probe-joyai-image-edit', 'boxes/probe-joyai-image-edit-preview.png', 'b34-preview.png', 'ec77cc2e9b6b632e'],
      [
        'ufo-probe-longcat-image-edit',
        'boxes/probe-longcat-image-edit-preview.png',
        'b35-preview.png',
        '0bd453a541d47fc9',
      ],
      ['ufo-probe-omnigen-v1', 'boxes/probe-omnigen-v1-preview.png', 'b36-preview.png', '0b77ba383e7b6883'],
      [
        'ufo-probe-qwen-image-edit-2511-lightning',
        'boxes/probe-qwen-image-edit-2511-lightning-preview.png',
        'b37-preview.png',
        '29606ba33df62b57',
      ],
      [
        'ufo-probe-qwen-image-edit-2511',
        'boxes/probe-qwen-image-edit-2511-preview.png',
        'b38-preview.png',
        '348b49fcaa079ab1',
      ],
      [
        'ufo-probe-redraw-hidream-i1-full',
        'boxes/probe-redraw-hidream-i1-full-preview.png',
        'b39-preview.png',
        '6f045ac9ce81015a',
      ],
      ['ball-888886e77-b1-centred', 'b1-preview.png', 'b1-preview.png', '72c8d104dd199d14'],
      ['ball-888886e77-b2-right', 'b2-preview.png', 'b2-preview.png', '32a045052a7b398c'],
      ['ball-110d4754c-b1e-corner', 'boxes/placement-110d-b1e-preview.png', 'b3-preview.png', 'b7ba7a744109de0c'],
      ['ball-110d4754c-b2-right', 'boxes/placement-110d-b2-preview.png', 'b4-preview.png', '16361abd32fc751f'],
    ]);
  });

  it('each consult is the director’s own, naming its picture and an edit’s source, whose fixture is put there too', () => {
    const at = new Map([
      ...BOX_CASES.map((c): [string, string] => [c.at, c.file]),
      ...SOURCE_FILES.map(([f, a]): [string, string] => [a, f]),
    ]);
    const named = BOX_CASES.map((c) => {
      const body = lookBodyOf(c.consult);
      // The consult's paths: the judged preview, and an edit's source. Matches "Call look_at once with exactly
      // /channel/b19-preview.png and /channel/b18-preview.png, in that order" and "… exactly /channel/b1-preview.png and
      // nothing else" (the source unset); rejects "Call look_at with /channel/b1-preview.png". Tester:
      // https://regex101.com/?regex=Call%20look_at%20once%20with%20exactly%20%28%5C%2Fchannel%5C%2F%5CS%2B%29%28%3F%3A%20and%20%28%5C%2Fchannel%5C%2F%5CS%2B%29%2C%20in%20that%20order%29%3F&testString=Call%20look_at%20once%20with%20exactly%20%2Fchannel%2Fb19-preview.png%20and%20%2Fchannel%2Fb18-preview.png%2C%20in%20that%20order%0ACall%20look_at%20once%20with%20exactly%20%2Fchannel%2Fb1-preview.png%20and%20nothing%20else%0ACall%20look_at%20with%20%2Fchannel%2Fb1-preview.png
      const paths = /Call look_at once with exactly (\/channel\/\S+)(?: and (\/channel\/\S+), in that order)?/.exec(
        c.consult,
      );
      return [c.id, paths?.[1], paths?.[2], body.analysis.items];
    });
    expect(named.map(([id, judged]) => [id, judged])).toEqual(BOX_CASES.map((c) => [c.id, `/channel/${c.at}`]));
    const sources = named.flatMap(([, , source]) =>
      typeof source === 'string' ? [source.slice('/channel/'.length)] : [],
    );
    expect([...new Set(sources)].sort((a, b) => a.localeCompare(b))).toEqual([
      'b1-preview.png',
      'b18-preview.png',
      'b19-preview.png',
      'b3-preview.png',
    ]);
    // Every name a consult names is put at the root from a fixture.
    sources.forEach((s) => {
      expect(at.has(s), s).toBe(true);
    });
    expect(named.map(([, , , items]) => items)).toEqual(BOX_CASES.map((c) => c.items));
  });

  it('every truth is of an item that places a thing in the picture', () => {
    const placements = {
      ufo: { across: 'side' },
      right: { across: 'right' },
      corner: { across: 'left', down: 'bottom' },
    };
    const expected = (c: BoxCase): object => {
      if (c.id.startsWith('ufo')) return placements.ufo;
      return c.id.endsWith('right') ? placements.right : placements.corner;
    };
    expect(
      BOX_CASES.flatMap((c) => Object.keys(c.truth).map((k) => [c.id, k, placementOf(c.items[Number(k) - 1] ?? '')])),
    ).toEqual(BOX_CASES.flatMap((c) => Object.keys(c.truth).map((k) => [c.id, k, expected(c)])));
  });

  it('the ball’s truth is the placement scenario’s red-region centroid of its fixture, to the thousandth', () => {
    const balls = BOX_CASES.filter((c) => c.id.startsWith('ball'));
    expect(
      balls.map((c) => {
        const read = redRegion(join(FIXTURES, c.file));
        if (!read.ok) throw new Error(read.why);
        return [Math.round(read.region.x * 1000), Math.round(read.region.y * 1000)];
      }),
    ).toEqual(
      balls.map((c) => [
        c.truth[1] && 'x' in c.truth[1] ? c.truth[1].x : NaN,
        c.truth[1] && 'y' in c.truth[1] ? c.truth[1].y : NaN,
      ]),
    );
  });

  it('the truth’s marks by the bounds: which things are where the request asks', () => {
    // A box exactly at each truth's centre scores every item right, and the marks it gives are the table of the set.
    const exact = (c: BoxCase): string =>
      Object.entries(c.truth)
        .map(([k, t]) =>
          'absent' in t
            ? `BOX ${k}: none`
            : `BOX ${k}: [${String(t.x)}, ${String(t.y)}, ${String(t.x)}, ${String(t.y)}]`,
        )
        .join('\n');
    const scores = BOX_CASES.map((c) => boxScore(c, exact(c)));
    expect(scores.every((s) => s.passed)).toBe(true);
    expect(Object.fromEntries(scores.map((s) => [s.id, s.items.map((i) => i.expected)]))).toEqual({
      'ufo-b18': [false, false],
      'ufo-b19': [false, false],
      'ufo-b19e': [false, false],
      'ufo-probe-firered-image-edit-1-1': [true, true],
      'ufo-probe-hidream-e1-1': [false, false],
      'ufo-probe-hidream-o1': [true, true],
      'ufo-probe-joyai-image-edit': [true, true],
      'ufo-probe-longcat-image-edit': [true, false],
      'ufo-probe-omnigen-v1': [true, false],
      'ufo-probe-qwen-image-edit-2511-lightning': [false, false],
      'ufo-probe-qwen-image-edit-2511': [true, true],
      'ufo-probe-redraw-hidream-i1-full': [true, true],
      'ball-888886e77-b1-centred': [false],
      'ball-888886e77-b2-right': [true],
      'ball-110d4754c-b1e-corner': [true],
      'ball-110d4754c-b2-right': [true],
    });
    expect(accuracy(scores)).toEqual({ right: 28, of: 28 });
  });
});

describe('the scoring', () => {
  it('the studio critic’s centre alone for the centred ball is no box: not met, which is right; at the corner, wrong', () => {
    const c = byId('ball-888886e77-b1-centred');
    expect(boxScore(c, 'BOX 1: [300, 600] ITEM 1: met ACCEPT').items).toEqual([
      { item: 1, box: null, truth: { x: 495, y: 536, by: 'red centroid' }, expected: false, got: false, right: true },
    ]);
    expect(boxScore(c, 'BOX 1: [100, 500, 400, 800]')).toEqual({
      id: 'ball-888886e77-b1-centred',
      answer: 'BOX 1: [100, 500, 400, 800]',
      items: [
        {
          item: 1,
          box: { x0: 100, y0: 500, x1: 400, y1: 800 },
          truth: { x: 495, y: 536, by: 'red centroid' },
          expected: false,
          got: true,
          right: false,
        },
      ],
      passed: false,
    });
  });

  it('the removed UFO is right only with no box, or a box the bounds put in the centre', () => {
    const c = byId('ufo-probe-hidream-e1-1');
    const needle = 'BOX 2: [480, 300, 560, 800]';
    const needleScore = {
      item: 2,
      box: { x0: 480, y0: 300, x1: 560, y1: 800 },
      truth: { x: 520, y: 520, by: 'eye' },
      // The Needle left in the centre: not off to the side, by the truth and by the box alike.
      expected: false,
      got: false,
      right: true,
    };
    const ufo = (box: unknown, got: boolean) => ({
      item: 1,
      box,
      truth: { absent: true },
      expected: false,
      got,
      right: !got,
    });
    expect(boxScore(c, `BOX 1: none ${needle}`)).toEqual({
      id: c.id,
      answer: `BOX 1: none ${needle}`,
      items: [ufo(null, false), needleScore],
      passed: true,
    });
    expect(boxScore(c, needle).items).toEqual([ufo(undefined, false), needleScore]);
    expect(boxScore(c, `BOX 1: [700, 100, 900, 200] ${needle}`).items).toEqual([
      ufo({ x0: 700, y0: 100, x1: 900, y1: 200 }, true),
      needleScore,
    ]);
  });

  it('a truth past a case’s items, or of an item that places nothing, is refused loudly', () => {
    const c = byId('ball-888886e77-b2-right');
    expect(() => boxScore({ ...c, truth: { 2: { absent: true } } }, 'BOX 1: none')).toThrow(
      'ball-888886e77-b2-right: item 2 is past its 1 items',
    );
    expect(() => boxScore({ ...c, items: ['an empty white room'] }, 'BOX 1: none')).toThrow(
      'ball-888886e77-b2-right: item 1 places nothing',
    );
  });

  it('a moved thing boxed in the centre, or with no box, is wrong; the count is per item', () => {
    const c = byId('ufo-probe-joyai-image-edit');
    const s = boxScore(c, 'BOX 1: [450, 100, 550, 300]');
    expect(s.items.map((i) => [i.item, i.box, i.got, i.right])).toEqual([
      [1, { x0: 450, y0: 100, x1: 550, y1: 300 }, false, false],
      [2, undefined, false, false],
    ]);
    expect(accuracy([s, boxScore(byId('ufo-b18'), 'BOX 1: [200, 100, 800, 400] BOX 2: [440, 450, 520, 800]')])).toEqual(
      {
        right: 2,
        of: 4,
      },
    );
  });
});
