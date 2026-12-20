// Every colour the kit and an application's stylesheet use, and every pair of text and ground among them, listed once
// (docs/plans/archive/applications.md, Version 1, R69). tests/unit/app-kit-colours.test.ts computes each pair's WCAG contrast
// and fails one under its least ratio, and fails a colour in a stylesheet that this file does not name.
//
// The stage's colours are the front page's (the plan's "The stage"): the black ground, the ink, a colour a member, the
// person's amber and a colour a model. The page around the stage has two themes: Mock B v4's light tokens, and the
// dark ones of the website's console, which a host asks for with THEME_ATTRIBUTE (R84).

/** The stage's ground: black, with no light variant (R41, R67). */
export const GROUND = '#03050b';

/** The stage's text. */
export const INK = '#eef3ff';

/**
 * A member's colour, by roster order with the entry first; a team of more members takes them again in turn. Five, so
 * that the Image Generation team's five members each get their own (the owner, 2026-12-05: its new artist "does not
 * look consistent with the others"): with four, the fifth member took the entry's own blue and read as a second
 * director. The first four are unchanged, so a four-member team looks as it did.
 */
export const MEMBER_COLOURS = ['#4c8dff', '#22d3ee', '#a678ff', '#ff5fa2', '#3ddc97'] as const;

/** The person's colour. */
export const PERSON_COLOUR = '#ffc53d';

/** A model dot's colour, by the order models are first listed; more models take them again in turn. */
export const MODEL_COLOURS = ['#22d3ee', '#38bdf8', '#2dd4bf'] as const;

/**
 * The page's tokens, which a theme gives a value each. `go`, `goInk` and `goHover` are the Start button's ground, its
 * text, and its ground under the pointer; `focus` is the ring round a control focused by keyboard. `done` and
 * `doneWash` are a done state pill's green and its ground, green under both themes, where the dark theme's `ok` is the
 * console's blue; `doneInk` is green as text on a green tint, the quick edits' green pill (image-generation R44 (b)).
 */
type Palette = Readonly<
  Record<
    | 'paper'
    | 'sky'
    | 'page'
    | 'tint'
    | 'wash'
    | 'ink'
    | 'soft'
    | 'muted'
    | 'line'
    | 'hair'
    | 'field'
    | 'blue'
    | 'blueInk'
    | 'amber'
    | 'amberInk'
    | 'amberWash'
    | 'media'
    | 'mediaInk'
    | 'ok'
    | 'okWash'
    | 'done'
    | 'doneInk'
    | 'doneWash'
    | 'bad'
    | 'badWash'
    | 'go'
    | 'goInk'
    | 'goHover'
    | 'focus',
    string
  >
>;

/** The light page's tokens: Mock B v4's. The theme of a host that names none (the server's own page). */
const PAGE: Palette = {
  paper: '#ffffff',
  sky: '#eaf1ff',
  page: '#f3f6fd',
  tint: '#f6f8fe',
  wash: '#f1f5ff',
  ink: '#0e1b3d',
  soft: '#2b3a63',
  muted: '#4a5a80',
  line: '#c2d0f0',
  hair: '#dde6f8',
  field: '#8ea3d6',
  blue: '#2f6bff',
  blueInk: '#1f4fd8',
  amber: '#ffc53d',
  amberInk: '#7a5200',
  amberWash: '#fff1cf',
  media: '#ff5fa2',
  mediaInk: '#a81d63',
  ok: '#0f7a55',
  okWash: '#e3f6ee',
  done: '#0f7a55',
  doneInk: '#0a6646',
  doneWash: '#e3f6ee',
  bad: '#b3261e',
  badWash: '#fde8e6',
  go: '#1f4fd8',
  goInk: '#ffffff',
  goHover: '#0e1b3d',
  focus: '#1f4fd8',
};

/**
 * The attribute a host sets on the element it mounts a bundle in, before `mount`, to name its page's theme (the plan's
 * R84): `dark` is the only value with a meaning. An element without it, or with any other value, is drawn light, so a
 * host that sets nothing (an older website, the server's own page) and a bundle that reads nothing (an older bundle)
 * both stay as they were. It is no part of the host object, so the contract stays 1.0.
 */
export const THEME_ATTRIBUTE = 'data-asha-theme';

/**
 * The dark page's tokens: the website console's (its `site/auth/auth.css` as read 2026-12-04), so the application is
 * one look with the page around it. `line` and `hair` are the console's line, `rgb(157 185 255 / 0.16)`, and the same
 * at 0.3, over its surface and made solid so a ratio is exact; `blue` is the first member's, which keeps 3 to 1 on
 * `hair`, where the console's own blue does not.
 */
export const DARK: Palette = {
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
};

/** The stage's own two, the same under every theme: a label's ground, and its second line, the key and the row names. */
const STAGE = { pill: '#080d1e', pale: '#d0daf5' } as const;

/** WCAG AA's least contrast for text under 24 px. */
export const TEXT_RATIO = 4.5;
/** WCAG AA's least contrast for text of 24 px or more and for an outline that carries meaning. */
export const LARGE_RATIO = 3;

/** One pair of a text colour and the ground it is drawn on, with the least contrast WCAG AA asks of it. */
export interface ColourPair {
  readonly text: string;
  readonly ground: string;
  /** Where the pair is used. */
  readonly use: string;
  /** 4.5 for text; 3 for text of 24 px or more and for the stage's label outlines and orbs. */
  readonly least: typeof TEXT_RATIO | typeof LARGE_RATIO;
}

const text = (textColour: string, ground: string, use: string): ColourPair => ({
  text: textColour,
  ground,
  use,
  least: TEXT_RATIO,
});
const large = (textColour: string, ground: string, use: string): ColourPair => ({
  text: textColour,
  ground,
  use,
  least: LARGE_RATIO,
});

/** A quick edit's tone (image-generation R44 (b)): the palette's tokens of its accent, `--c`, and its text, `--ci`. */
export const PILL_TONES = {
  blue: { accent: 'blue', ink: 'blueInk' },
  amber: { accent: 'amber', ink: 'amberInk' },
  media: { accent: 'media', ink: 'mediaInk' },
  green: { accent: 'done', ink: 'doneInk' },
} as const satisfies Readonly<Record<string, { readonly accent: keyof Palette; readonly ink: keyof Palette }>>;

/** How much of its accent a quick edit's ground takes over the paper, in percent: at rest, and under the pointer. */
export const PILL_MIX = { rest: 13, hover: 24 } as const;

const PERCENT = 100;

/**
 * CSS's `color-mix(in srgb, <colour> <percent>%, <base>)` as `#rrggbb`: each channel the weighted mean of the two, as
 * the stylesheet draws a pill's ground, each channel rounded.
 */
export function mix(colour: string, percent: number, base: string): string {
  const [r, g, b] = channels(colour);
  const [baseR, baseG, baseB] = channels(base);
  const at = (c: number, under: number): string =>
    Math.round((c * percent + under * (PERCENT - percent)) / PERCENT)
      .toString(16)
      .padStart(2, '0');
  return `#${at(r, baseR)}${at(g, baseG)}${at(b, baseB)}`;
}

/** Each quick edit's text on its ground, at rest and under the pointer, under one theme. */
const pillPairs = (p: Palette): readonly ColourPair[] =>
  Object.entries(PILL_TONES).flatMap(([tone, { accent, ink }]) => [
    text(p[ink], mix(p[accent], PILL_MIX.rest, p.paper), `the ${tone} quick edit`),
    text(p[ink], mix(p[accent], PILL_MIX.hover, p.paper), `the ${tone} quick edit under the pointer`),
  ]);

/** Every pair of text and ground the page uses under one theme. */
const pagePairs = (p: Palette): readonly ColourPair[] => [
  text(p.ink, p.paper, 'body text on a sheet'),
  text(p.ink, p.page, 'body text on the page'),
  text(p.ink, p.sky, 'the current view in the app bar, a pressed choice'),
  text(p.ink, p.tint, 'a line of how it was made'),
  text(p.ink, p.wash, "the person's own message"),
  text(p.soft, p.paper, 'secondary text on a sheet'),
  text(p.soft, p.page, 'the headline line'),
  text(p.soft, p.sky, 'an unpressed choice'),
  text(p.soft, p.wash, "secondary text in the person's message"),
  text(p.muted, p.paper, 'a notice, a card state'),
  text(p.muted, p.page, 'a notice on the page'),
  text(p.muted, p.sky, 'a view not shown, in the app bar'),
  text(p.blueInk, p.paper, 'a quiet button'),
  text(p.goInk, p.go, 'the Start button'),
  text(p.goInk, p.goHover, 'the Start button under the pointer'),
  text(p.mediaInk, p.paper, 'a card in work'),
  text(p.ok, p.paper, 'a card done, an accepted verdict'),
  text(p.ok, p.okWash, 'the badge of a running team'),
  text(p.bad, p.paper, 'a verdict asking for a change, a failure'),
  text(p.bad, p.badWash, 'a refusal'),
  text(p.amberInk, p.amberWash, 'a notice that waits on the person'),
  text(p.ok, p.okWash, "the result's Accepted badge and its check"),
  text(p.bad, p.badWash, "the result's Revised badge and its mark"),
  text(p.ink, p.sky, "the result's model chip"),
  text(p.soft, p.sky, "the steps and seconds in the result's model chip"),
  text(p.blueInk, p.sky, 'a Try another chip'),
  text(p.muted, p.paper, "the result's Read as line"),
  text(p.soft, p.tint, 'the whole reply, opened'),
  large(p.ink, p.paper, 'a headline'),
  large(p.muted, p.paper, "the attach button's and the composer box's border, and the paperclip"),
  large(p.blue, p.paper, "the composer box's border while an image is dragged over it"),
  large(p.blue, p.hair, "the upload bar's fill on its track"),
  large(p.focus, p.paper, 'the ring round a focused control on a sheet'),
  large(p.focus, p.page, 'the ring round a focused control on the page'),
  text(p.ink, p.badWash, 'a failed card, a failed upload'),
  text(p.done, p.doneWash, 'a done state pill'),
  ...pillPairs(p),
];

/** Every pair of text and ground the stylesheet and the kit use: the light page's, the stage's, the dark page's. */
export const PAIRS: readonly ColourPair[] = [
  ...pagePairs(PAGE),
  text(INK, STAGE.pill, "a label's name on the stage"),
  text(STAGE.pale, STAGE.pill, "a label's second line on the stage"),
  text(STAGE.pale, GROUND, 'the key and the row names on the stage'),
  text(INK, GROUND, 'the activity list on the stage'),
  large(MEMBER_COLOURS[0], GROUND, "the entry's orb and outline"),
  large(MEMBER_COLOURS[1], GROUND, "a member's orb and outline"),
  large(MEMBER_COLOURS[2], GROUND, "a member's orb and outline"),
  large(MEMBER_COLOURS[3], GROUND, "a member's orb and outline"),
  large(MEMBER_COLOURS[4], GROUND, "a member's orb and outline"),
  large(PERSON_COLOUR, GROUND, "the person's orb and outline"),
  large(MODEL_COLOURS[0], GROUND, "a model's dot"),
  large(MODEL_COLOURS[1], GROUND, "a model's dot"),
  large(MODEL_COLOURS[2], GROUND, "a model's dot"),
  ...pagePairs(DARK),
];

/** Every colour this file names, lower case: the only ones a stylesheet may use. */
export const ALL_COLOURS: readonly string[] = [
  ...new Set(
    [
      GROUND,
      INK,
      PERSON_COLOUR,
      ...MEMBER_COLOURS,
      ...MODEL_COLOURS,
      ...Object.values(PAGE),
      ...Object.values(DARK),
      ...Object.values(STAGE),
    ].map((c) => c.toLowerCase()),
  ),
];

/** A channel's largest value. */
const CHANNEL_MAX = 255;
/** sRGB's transfer function and WCAG 2's luminance weights (https://www.w3.org/TR/WCAG21/#dfn-relative-luminance). */
const SRGB = { knee: 0.04045, slope: 12.92, offset: 0.055, scale: 1.055, gamma: 2.4 } as const;
const WEIGHTS = { r: 0.2126, g: 0.7152, b: 0.0722 } as const;
/** WCAG 2's flare term in the contrast ratio. */
const FLARE = 0.05;

/** `#rrggbb` as its three channels, 0 to 255. */
export function channels(hex: string): readonly [number, number, number] {
  // Six hex digits after a hash, any case: accepts "#03050b" and "#FF5FA2"; rejects "#fff" and "03050b".
  // Tester: https://regex101.com/?regex=%5E%23(%5B0-9a-f%5D%7B2%7D)(%5B0-9a-f%5D%7B2%7D)(%5B0-9a-f%5D%7B2%7D)%24&flags=i&testString=%2303050b
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (match === null) throw new Error(`not a #rrggbb colour: ${hex}`);
  const [, r = '', g = '', b = ''] = match;
  return [Number.parseInt(r, 16), Number.parseInt(g, 16), Number.parseInt(b, 16)];
}

/** WCAG 2's relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => {
    const s = c / CHANNEL_MAX;
    return s <= SRGB.knee ? s / SRGB.slope : ((s + SRGB.offset) / SRGB.scale) ** SRGB.gamma;
  }) as unknown as readonly [number, number, number];
  return WEIGHTS.r * r + WEIGHTS.g * g + WEIGHTS.b * b;
}

/** WCAG 2's contrast ratio of two colours, from 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as unknown as readonly [number, number];
  return (hi + FLARE) / (lo + FLARE);
}

/** The colour at `index` of a palette that repeats. */
export function cycle(palette: readonly string[], index: number): string {
  const colour = palette[index % palette.length];
  if (colour === undefined) throw new Error('an empty palette');
  return colour;
}
