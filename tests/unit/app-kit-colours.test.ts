// The colour pairs (docs/plans/applications.md, Version 1, R69, A49): every pair of text and ground that
// src/app-kit/colours.ts lists meets its least WCAG contrast, computed here from the WCAG 2 formula; the formula itself
// against known ratios; a pair under its ratio fails the check (a fixture pair); and every colour the Image Generation
// stylesheet names is one colours.ts lists, so no unlisted pair can enter by the stylesheet.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ALL_COLOURS,
  DARK,
  GROUND,
  INK,
  LARGE_RATIO,
  MEMBER_COLOURS,
  MODEL_COLOURS,
  PAIRS,
  PERSON_COLOUR,
  PILL_MIX,
  PILL_TONES,
  TEXT_RATIO,
  THEME_ATTRIBUTE,
  channels,
  contrast,
  cycle,
  mix,
  type ColourPair,
} from '../../src/app-kit/colours.js';

/** The pairs under their least ratio, each named with its ratio to two places. */
const failing = (pairs: readonly ColourPair[]): readonly string[] =>
  pairs
    .filter((p) => contrast(p.text, p.ground) < p.least)
    .map((p) => `${p.text} on ${p.ground} (${p.use}): ${contrast(p.text, p.ground).toFixed(2)} < ${String(p.least)}`);

describe('colour pairs (R69, A49)', () => {
  it('computes WCAG contrast: black on white 21, a colour on itself 1, #767676 on white 4.54', () => {
    expect(contrast('#000000', '#ffffff')).toBe(21);
    expect(contrast('#4c8dff', '#4c8dff')).toBe(1);
    expect(contrast('#767676', '#ffffff').toFixed(2)).toBe('4.54');
    expect(contrast('#ffffff', '#767676')).toBe(contrast('#767676', '#ffffff'));
  });

  it('every listed pair meets its least ratio', () => {
    expect(failing(PAIRS)).toEqual([]);
    // 44 pairs of the page under each of its two themes, and the stage's 13 (the fifth member's orb, 2026-12-05): the
    // 35 before image-generation R44, a done state pill, and the four quick edits' tones at rest and under the pointer.
    expect(PAIRS).toHaveLength(101);
  });

  it('fails a fixture pair under its ratio, naming it', () => {
    const weak: ColourPair = { text: '#ff5fa2', ground: '#ffffff', use: 'the media colour as text', least: TEXT_RATIO };
    expect(failing([weak])).toEqual(['#ff5fa2 on #ffffff (the media colour as text): 2.83 < 4.5']);
  });

  it('holds the stage’s colours: the black ground, the ink, the members, the person and the models', () => {
    expect([GROUND, INK, PERSON_COLOUR, [...MEMBER_COLOURS], [...MODEL_COLOURS]]).toEqual([
      '#03050b',
      '#eef3ff',
      '#ffc53d',
      ['#4c8dff', '#22d3ee', '#a678ff', '#ff5fa2', '#3ddc97'],
      ['#22d3ee', '#38bdf8', '#2dd4bf'],
    ]);
    expect(PAIRS.filter((p) => p.ground === GROUND && p.least === LARGE_RATIO).map((p) => p.text)).toEqual([
      ...MEMBER_COLOURS,
      PERSON_COLOUR,
      ...MODEL_COLOURS,
    ]);
  });

  it('lists each quick edit’s text on its ground, at rest and under the pointer, under both themes (review CR-M2)', () => {
    // color-mix in sRGB, each channel rounded: 13 % of the green over white, and 50 % of black over white.
    expect([mix('#0f7a55', PILL_MIX.rest, '#ffffff'), mix('#000000', 50, '#ffffff')]).toEqual(['#e0eee9', '#808080']);
    const pills = PAIRS.filter((p) => p.use.endsWith('quick edit') || p.use.endsWith('quick edit under the pointer'));
    expect(pills).toHaveLength(16);
    expect(failing(pills)).toEqual([]);
    // The green pill's text in the light theme, at rest and under the pointer: over 4.5 to 1 since the review.
    const green = pills.filter((p) => p.use.startsWith('the green')).slice(0, 2);
    expect(green.map((p) => [p.text, contrast(p.text, p.ground).toFixed(2)])).toEqual([
      ['#0a6646', '5.85'],
      ['#0a6646', '4.96'],
    ]);
  });

  it('the stylesheet draws each quick edit from the tokens and the mixes colours.ts lists (review CR-M2)', () => {
    const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
    const kebab = (name: string): string => '--' + name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    /** A tone's two custom properties as the stylesheet sets them. */
    const set = (tone: { readonly accent: string; readonly ink: string }): string =>
      `--c: var(${kebab(tone.accent)}); --ci: var(${kebab(tone.ink)});`;
    expect(css).toContain(`.asha-app .edit-pill { ${set(PILL_TONES.blue)} `);
    expect(
      (['amber', 'media', 'green'] as const).map((tone) =>
        css.includes(`.asha-app .edit-pill.tone-${tone} { ${set(PILL_TONES[tone])} }`),
      ),
    ).toEqual([true, true, true]);
    expect(css).toContain(
      `background: color-mix(in srgb, var(--c) ${String(PILL_MIX.rest)}%, var(--paper)); color: var(--ci);`,
    );
    expect(css).toContain(
      `.asha-app .edit-pill:hover:enabled { border-color: var(--c); background: color-mix(in srgb, var(--c) ${String(PILL_MIX.hover)}%, var(--paper));`,
    );
  });

  it('reads #rrggbb only, and repeats a palette', () => {
    expect(channels('#03050B')).toEqual([3, 5, 11]);
    expect(() => channels('#fff')).toThrow(new Error('not a #rrggbb colour: #fff'));
    expect([cycle(MEMBER_COLOURS, 4), cycle(MEMBER_COLOURS, 5), cycle(MODEL_COLOURS, 5)]).toEqual([
      '#3ddc97',
      '#4c8dff',
      '#2dd4bf',
    ]);
    expect(() => cycle([], 0)).toThrow(new Error('an empty palette'));
  });

  it('every colour the Image Generation stylesheet names is listed', () => {
    const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
    // A hex colour in the stylesheet: accepts "#0e1b3d"; rejects "#fff" (three digits are refused below) and "#a1b2c3d4".
    // Tester: https://regex101.com/?regex=%23%5B0-9a-fA-F%5D%7B3%2C8%7D%5Cb&testString=%230e1b3d%20%23fff
    const used = [...new Set([...css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase()))];
    expect(used.filter((c) => !ALL_COLOURS.includes(c))).toEqual([]);
    expect(used.length).toBeGreaterThan(10);
  });

  it('the dark theme is the website console’s tokens, each pair of it listed and at its ratio (R84)', () => {
    expect(DARK).toEqual({
      paper: '#0f1426',
      sky: '#142249',
      page: '#070b18',
      tint: '#121d3c',
      wash: '#172a55',
      ink: '#eef3ff',
      soft: '#d0daf5',
      muted: '#9ba9ce',
      line: '#3a4667',
      hair: '#262e49',
      field: '#6b7ba3',
      blue: '#4c8dff',
      blueInk: '#9db9ff',
      amber: '#ffc53d',
      amberInk: '#ffc53d',
      amberWash: '#2a2310',
      media: '#ff5fa2',
      mediaInk: '#ff5fa2',
      ok: '#9db9ff',
      okWash: '#172a55',
      done: '#3ddc97',
      doneInk: '#3ddc97',
      doneWash: '#172a55',
      bad: '#ff8f94',
      badWash: '#2a141c',
      go: '#2860ec',
      goInk: '#ffffff',
      goHover: '#2e69fa',
      focus: '#ffc53d',
    });
    const dark = PAIRS.filter((p) => p.ground === DARK.paper || p.ground === DARK.page);
    expect(dark).toHaveLength(16);
    expect(failing(dark)).toEqual([]);
    expect(
      [
        [DARK.ink, DARK.page],
        [DARK.muted, DARK.paper],
        [DARK.goInk, DARK.go],
        [DARK.goInk, DARK.goHover],
        [DARK.blue, DARK.hair],
      ].map(([a = '', b = '']) => contrast(a, b).toFixed(2)),
    ).toEqual(['17.66', '7.80', '5.28', '4.65', '4.18']);
  });

  it('the stylesheet gives the dark theme’s tokens to an element the host marked, and the light ones to any other', () => {
    const css = readFileSync(new URL('../../modules/app_image_generation/static/app.css', import.meta.url), 'utf8');
    expect(THEME_ATTRIBUTE).toBe('data-asha-theme');
    // Each rule as its selector and its declarations: the text before a "{" and the text up to its "}".
    const rules = css.split('}').map((chunk) => {
      const [selector = '', body = ''] = chunk.split('{');
      return [selector.trim(), body] as const;
    });
    /** The custom properties a rule's declarations set, each with its value. */
    const tokens = (body: string): Readonly<Record<string, string>> =>
      Object.fromEntries(
        body
          .split(';')
          .map((declaration) => declaration.trim())
          .filter((declaration) => declaration.startsWith('--'))
          .map((declaration) => {
            const colon = declaration.indexOf(':');
            return [declaration.slice(0, colon), declaration.slice(colon + 1).trim()];
          }),
      );
    const kebab = (name: string): string => '--' + name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    const darkRule = rules.find(([selector]) => selector.endsWith(`.asha-app[${THEME_ATTRIBUTE}="dark"]`));
    const lightRule = rules.find(([selector]) => selector.endsWith('.asha-app'));
    if (darkRule === undefined || lightRule === undefined) throw new Error('the stylesheet has no theme rules');
    const dark = tokens(darkRule[1]);
    const light = tokens(lightRule[1]);
    expect(Object.entries(DARK).filter(([name, value]) => dark[kebab(name)] !== value)).toEqual([]);
    expect([dark['--veil'], dark['--shade']]).toEqual(['rgb(15 20 38 / 0.92)', 'rgb(3 5 11 / 0.5)']);
    // Every token the light theme sets but the stage's three, the dark one sets too: none falls through to light.
    expect(Object.keys(light).filter((name) => !(name in dark))).toEqual(['--ground', '--stage-ink', '--pale']);
    expect([lightRule[1].includes('color-scheme: light;'), darkRule[1].includes('color-scheme: dark;')]).toEqual([
      true,
      true,
    ]);
    // Past the two theme rules, no rule names a colour but the stage's and the brand dot's: each reads a token.
    const after = css.slice(css.indexOf(darkRule[1]) + darkRule[1].length);
    expect([...new Set([...after.matchAll(/#[0-9a-fA-F]{3,8}\b|rgb\([^)]*\)/g)].map((m) => m[0]))]).toEqual([
      'rgb(255 95 162 / 0.22)',
      'rgb(8 13 30 / 0.82)',
      'rgb(8 13 30 / 0.95)',
      'rgb(47 107 255 / 0.18)',
    ]);
  });
});
