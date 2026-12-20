// Each agent's colour in the portal (src/portal/agent-colour.ts; docs/plans/archive/portal-agent-activity.md R2): a handle's
// member; the page's allocator, which gives each member of a channel the next palette index in the order it first sees
// them — a roster's members in code-unit order — so two members of one channel differ until the palette runs out;
// every team the repo ships seeded apart; and portal.css's palette of twelve, every colour at least 4.5:1 (WCAG 2.x AA
// for text) against each background an agent's name is drawn on, and every two at least 15 apart by CIEDE2000.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AGENT_COLOURS, AgentColours, agentMember } from '../../src/portal/agent-colour.js';
import { present } from '../../src/shared/assert-present.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { rosterClashes } from '../helpers/roster-colours.js';
import { shippedTeams } from '../helpers/tree-tables.js';

const ROOT = join(import.meta.dirname, '..', '..');
const CSS = readFileSync(join(ROOT, 'portal', 'portal.css'), 'utf8');

/**
 * A custom property's `#rrggbb` value on portal.css's `:root`: a line `<name>: #rrggbb;`. For `--agent-0` it matches
 * "  --agent-0: #1d4ed8;" and not "  --agent-0: blue;". Tester: https://regex101.com/?regex=%5E%5Cs%2A--agent-0%3A%5Cs%2A%28%23%5B0-9a-f%5D%7B6%7D%29%3B&testString=%20%20--agent-0%3A%20%231d4ed8%3B%0A%20%20--agent-0%3A%20blue%3B&flags=m
 */
function token(name: string): string {
  const found = new RegExp(`^\\s*${name}:\\s*(#[0-9a-f]{6});`, 'm').exec(CSS);
  return present(found?.[1], `portal.css's ${name}`);
}

/** WCAG 2.x's constants: sRGB's linear threshold, its divisor, offset and gamma; the luminance weights; the flare. */
const SRGB = { threshold: 0.039_28, divisor: 12.92, offset: 0.055, scale: 1.055, gamma: 2.4 };
const FLARE = 0.05;
const CHANNEL_MAX = 255;
const HEX = 16;
/** Where each of red, green and blue starts in `#rrggbb`, with its luminance weight; and each one's length. */
const CHANNELS = [
  [1, 0.2126],
  [3, 0.7152],
  [5, 0.0722],
] as const;
const CHANNEL_DIGITS = 2;
/** WCAG 2.x AA's least contrast for text. */
const AA_TEXT = 4.5;
/** The least CIEDE2000 difference between two agents' colours: well past a just-noticeable one (about 1 to 2). */
const DISTINCT_DE = 15;

/** `#rrggbb`'s channels, each 0 to 1. */
function channels(hex: string): number[] {
  return CHANNELS.map(([start]) => Number.parseInt(hex.slice(start, start + CHANNEL_DIGITS), HEX) / CHANNEL_MAX);
}

/** WCAG 2.x relative luminance of `#rrggbb`. */
function luminance(hex: string): number {
  return channels(hex)
    .map((c, i) => {
      const linear = c <= SRGB.threshold ? c / SRGB.divisor : ((c + SRGB.offset) / SRGB.scale) ** SRGB.gamma;
      return present(CHANNELS[i], 'channel')[1] * linear;
    })
    .reduce((sum, part) => sum + part, 0);
}

/** WCAG 2.x contrast ratio of two colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + FLARE) / (lo + FLARE);
}

type Lab = readonly [number, number, number];

/** sRGB (IEC 61966-2-1) to CIE XYZ under D65, and CIELAB's reference white and its function's breakpoint. */
const SRGB_LINEAR = { threshold: 0.040_45, divisor: 12.92, offset: 0.055, scale: 1.055, gamma: 2.4 };
const TO_XYZ = [
  [0.412_456_4, 0.357_576_1, 0.180_437_5],
  [0.212_672_9, 0.715_152_2, 0.072_175],
  [0.019_333_9, 0.119_192, 0.950_304_1],
] as const;
const D65 = [0.950_47, 1, 1.088_83] as const;
const DELTA = 6 / 29;

/** CIELAB (D65) of `#rrggbb`. */
function lab(hex: string): Lab {
  const linear = channels(hex).map((c) =>
    c <= SRGB_LINEAR.threshold
      ? c / SRGB_LINEAR.divisor
      : ((c + SRGB_LINEAR.offset) / SRGB_LINEAR.scale) ** SRGB_LINEAR.gamma,
  );
  const [fx, fy, fz] = TO_XYZ.map((row, i) => {
    const t = row.reduce((sum, w, j) => sum + w * present(linear[j], 'linear'), 0) / present(D65[i], 'white');
    return t > DELTA ** 3 ? Math.cbrt(t) : t / (3 * DELTA ** 2) + 4 / 29;
  }) as [number, number, number];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const DEG = Math.PI / 180;
/** 25⁷, CIEDE2000's chroma constant. */
const C25 = 25 ** 7;

/** A hue angle in degrees, 0 to 360. */
function hue(b: number, a: number): number {
  const h = Math.atan2(b, a) / DEG;
  return h < 0 ? h + 360 : h;
}

/** CIEDE2000 (Sharma, Wu and Dalal 2005, kL = kC = kH = 1) between two CIELAB colours. */
function ciede2000([l1, a1, b1]: Lab, [l2, a2, b2]: Lab): number {
  const cBar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = 0.5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + C25)));
  const [ap1, ap2] = [(1 + g) * a1, (1 + g) * a2];
  const [cp1, cp2] = [Math.hypot(ap1, b1), Math.hypot(ap2, b2)];
  const [hp1, hp2] = [hue(b1, ap1), hue(b2, ap2)];
  const chromatic = cp1 * cp2 !== 0;
  const turn = hp2 - hp1;
  let dh = 0;
  if (chromatic) dh = Math.abs(turn) <= 180 ? turn : turn - Math.sign(turn) * 360;
  const dH = 2 * Math.sqrt(cp1 * cp2) * Math.sin((dh / 2) * DEG);
  const lBar = (l1 + l2) / 2;
  const cpBar = (cp1 + cp2) / 2;
  // The mean hue: across 0° when the two are more than 180° apart; their sum when either is achromatic.
  const wrap = hp1 + hp2 < 360 ? 360 : -360;
  let hBar = hp1 + hp2;
  if (chromatic) hBar = Math.abs(hp1 - hp2) <= 180 ? hBar / 2 : (hBar + wrap) / 2;
  const t =
    1 -
    0.17 * Math.cos((hBar - 30) * DEG) +
    0.24 * Math.cos(2 * hBar * DEG) +
    0.32 * Math.cos((3 * hBar + 6) * DEG) -
    0.2 * Math.cos((4 * hBar - 63) * DEG);
  const sl = 1 + (0.015 * (lBar - 50) ** 2) / Math.sqrt(20 + (lBar - 50) ** 2);
  const sc = 1 + 0.045 * cpBar;
  const sh = 1 + 0.015 * cpBar * t;
  const rt =
    -Math.sin(2 * 30 * Math.exp(-(((hBar - 275) / 25) ** 2)) * DEG) * 2 * Math.sqrt(cpBar ** 7 / (cpBar ** 7 + C25));
  const [l, c, h] = [(l2 - l1) / sl, (cp2 - cp1) / sc, dH / sh];
  return Math.sqrt(l ** 2 + c ** 2 + h ** 2 + rt * c * h);
}

/** A number to four places, as Sharma's table gives CIEDE2000. */
const places4 = (n: number): number => Math.round(n * 10_000) / 10_000;

describe("an agent's member (portal-agent-activity R2)", () => {
  it('is the handle less a trailing -<digits>, and the handle whole without one', () => {
    expect(
      ['director-1', 'director-12', 'worker-a-3', 'worker-a', 'hewo', 'stage-', '-7', 'a-1b'].map(agentMember),
    ).toEqual(['director', 'director', 'worker-a', 'worker-a', 'hewo', 'stage-', '-7', 'a-1b']);
  });
});

describe("the page's allocator of agents' colours (R2)", () => {
  it('gives the next index to each member in the order first seen, one index to all of a member’s handles', () => {
    const colours = new AgentColours();
    expect(
      ['writer-1', 'critic-1', 'writer-2', 'director-1', 'director-2', 'critic-1'].map((h) => colours.of('lab', h)),
    ).toEqual([0, 1, 0, 2, 2, 1]);
  });

  it('seeds a roster in the code-unit order of its members, and never gives a member a second index', () => {
    const colours = new AgentColours();
    colours.of('lab', 'writer-1');
    colours.seed('lab', ['director-1', 'writer-2', 'analyst-1', 'critic-1', 'director-2']);
    colours.seed('lab', ['zed-1', 'analyst-1', 'bee-1']);
    expect(
      ['writer-1', 'analyst-1', 'critic-1', 'director-1', 'bee-1', 'zed-1'].map((h) => colours.of('lab', h)),
    ).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('gives the Image Generation team’s four members four colours: analyst, critic, director, writer', () => {
    const colours = new AgentColours();
    colours.seed('img', ['director-1', 'analyst-1', 'writer-1', 'critic-1']);
    expect(['director-1', 'analyst-1', 'writer-1', 'critic-1'].map((h) => colours.of('img', h))).toEqual([2, 0, 3, 1]);
  });

  it('wraps past the palette: the thirteenth member shares the first’s colour', () => {
    expect(AGENT_COLOURS).toBe(12);
    const colours = new AgentColours();
    const members = Array.from({ length: 14 }, (_, i) => `m${String(i).padStart(2, '0')}-1`);
    colours.seed('lab', members);
    expect(members.map((h) => colours.of('lab', h))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1]);
  });

  it('keeps each channel’s own: one member may have two indexes on two channels', () => {
    const colours = new AgentColours();
    colours.seed('one', ['writer-1']);
    colours.seed('two', ['critic-1', 'writer-1']);
    expect([colours.of('one', 'writer-1'), colours.of('two', 'writer-1'), colours.of('one', 'critic-1')]).toEqual([
      0, 1, 1,
    ]);
  });

  it('gives every member of every team the public export ships its own colour, seeded as a watch seeds its roster, none past the palette', () => {
    const teams = shippedTeams(ROOT).filter((t) => shipsPublicly(t.file));
    // Read from the tree, so a team added later is checked: the model training twin's twelve (model-training-team R12)
    // the most; the Image team's among them from 0.2.11. The teams the export leaves out — the film crew's eighteen
    // and its suite variant's, the only two past the palette — are tests/unit/agent-colour-tree.test.ts's
    // (docs/plans/archive/oss-release.md R12; the owner's answer to oss-0-2-8-film-crew).
    expect(teams.map((t) => t.file)).toContain(join('modules', 'image_generation', 'team.json'));
    expect(teams.length).toBeGreaterThan(30);
    expect(teams.filter((t) => t.members.length > AGENT_COLOURS).map((t) => [t.file, t.members.length])).toEqual([]);
    expect(Math.max(...teams.map((t) => t.members.length))).toBe(12);
    expect(rosterClashes(teams)).toEqual([]);
  });
});

describe("portal.css's agent palette (R2)", () => {
  const palette = Array.from({ length: AGENT_COLOURS }, (_, i) => token(`--agent-${String(i)}`));
  const backgrounds = ['--bubble-agent', '--bubble-internal', '--bubble-output', '--bubble-offline', '--panel'];

  it('defines the twelve colours, each distinct', () => {
    expect(palette).toEqual([
      '#701a75',
      '#365314',
      '#c2410c',
      '#0e7490',
      '#be185d',
      '#1e3a8a',
      '#9333ea',
      '#7f1d1d',
      '#134e4a',
      '#2563eb',
      '#047857',
      '#713f12',
    ]);
    expect(new Set(palette).size).toBe(12);
  });

  it('gives every colour at least 4.5:1 against every background an agent name is drawn on', () => {
    const below = palette.flatMap((colour) =>
      backgrounds
        .map((bg) => ({ colour, bg, ratio: contrast(colour, token(bg)) }))
        .filter((c) => c.ratio < AA_TEXT)
        .map((c) => `${c.colour} on ${c.bg} (${token(c.bg)}): ${String(c.ratio)}:1`),
    );
    expect(below).toEqual([]);
    // The measure is WCAG's: black on white is 21:1, and a light grey on an agent's bubble fails it.
    expect(contrast('#000000', '#ffffff')).toBe(21);
    expect(contrast('#999999', token('--bubble-agent'))).toBeLessThan(AA_TEXT);
  });

  it('keeps every two colours at least 15 apart by CIEDE2000', () => {
    const close = palette.flatMap((a, i) =>
      palette
        .slice(i + 1)
        .map((b) => ({ a, b, de: ciede2000(lab(a), lab(b)) }))
        .filter((p) => p.de < DISTINCT_DE)
        .map((p) => `${p.a} and ${p.b}: ΔE00 ${String(p.de)}`),
    );
    expect(close).toEqual([]);
    // The measure is CIEDE2000: four of Sharma, Wu and Dalal's test pairs, white's CIELAB, and a near-miss that fails.
    const sharma: readonly (readonly [Lab, Lab])[] = [
      [
        [50, 2.6772, -79.7751],
        [50, 0, -82.7485],
      ],
      [
        [50, 0, 0],
        [50, -1, 2],
      ],
      [
        [50, 2.5, 0],
        [73, 25, -18],
      ],
      [
        [60.2574, -34.0099, 36.2677],
        [60.4626, -34.1751, 39.4387],
      ],
    ];
    expect(sharma.map(([a, b]) => places4(ciede2000(a, b)))).toEqual([2.0425, 2.3669, 27.1492, 1.2644]);
    expect(lab('#ffffff').map((v) => Math.round(v * 1_000) / 1_000)).toEqual([100, -0, 0]);
    expect(ciede2000(lab('#1d4ed8'), lab('#2563eb'))).toBeLessThan(DISTINCT_DE);
  });

  it('colours a coloured agent bubble’s left bar and name by its index, and no other bubble', () => {
    expect(
      Array.from({ length: AGENT_COLOURS }, (_, i) =>
        CSS.includes(`[data-colour="${String(i)}"] { --agent: var(--agent-${String(i)}); }`),
      ),
    ).toEqual(Array.from({ length: AGENT_COLOURS }, () => true));
    expect(CSS).toContain('.chat-msg.from-agent[data-colour] { border-left: 4px solid var(--agent); }');
    expect(CSS).toContain('.chat-msg.from-agent[data-colour] header .who { color: var(--agent); }');
  });
});
