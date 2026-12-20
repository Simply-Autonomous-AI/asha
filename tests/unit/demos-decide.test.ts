// The demo commands' decisions (tools/demos/decide.mts; the code review's round 3 on demo-scene-refresh, R3-COVERAGE-001,
// -002): the catalogue's order and a demo outside it, the product-team demos after the patterns (docs/plans/archive/nonneural-3d-modeler.md
// R21), the demos named on the command line, the combined video's demos less those it leaves out (R17) and which are not
// promoted, each part's card time and playback bound (R6, R13), and every field of both sidecars, `afterLastLineMs`
// among them (R12), each with exact values.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ENDING_MS,
  OPENING_MS,
  REEL_RATE,
  catalogueOrder,
  demoSidecar,
  playbackBoundMs,
  reelDemos,
  reelPart,
  reelSidecar,
  selectWanted,
  slugOf,
  unpromoted,
  type DemoEntry,
} from '../../tools/demos/decide.mjs';
import {
  ENDING_PAGE,
  OPENING_PAGE,
  REEL_HOLD_MS,
  REEL_LEAVES_OUT,
  titleOf,
  type Frame,
  type RecordingFacts,
} from '../agents/patterns/recorder.js';

const ROOT = join(import.meta.dirname, '..', '..');
const demo = (pattern: string, slug: string): DemoEntry => ({ pattern, page: `docs/patterns/${slug}.md` });
const P01 = demo('P1', 'p01-delegation');
const P02 = demo('P2', 'p02-router');
const P25 = demo('P25', 'p25-restart');
const D01 = demo('D1', 'd01-builder');
/** The repo's one product-team demo page, D2's (studio only, so in no manifest: text-to-image R9). */
const D02_PAGE = demo('D2', 'd02-image-generation');
const D02 = demo('D2', 'd02-maker');
const CATALOGUE = '| # | Pattern |\n|---|---|\n| P2 | Router |\n| P1 | Delegation |\n| P25 | Restart |\n';
/** A catalogue whose product-team section links D2, then D1, and whose other prose links a dNN page too. */
const WITH_PRODUCTS = `# Patterns\n\nSee [D3](d03-other.md).\n\n## Product-team demos {#product-teams}\n\nThe [D2 maker](d02-maker.md) and [D1 builder](d01-builder.md).\n\n## The catalogue {#catalogue}\n\n${CATALOGUE}`;

/** Frames every 100 ms from `from` to `to`, at the recorder's frame size. */
const frames = (from: number, to: number): Frame[] =>
  Array.from({ length: (to - from) / 100 + 1 }, (_, i) => ({
    file: `f${String(i)}.jpg`,
    at: from + i * 100,
    width: 2560,
    height: 1440,
  }));

describe("the demos, their order and the command line's choice (demo-videos R1)", () => {
  it('a slug from its page; the catalogue table orders the demos, and one outside it is named', () => {
    expect(slugOf('docs/patterns/p05-orchestrator-workers.md')).toBe('p05-orchestrator-workers');
    expect(catalogueOrder([P01, P25, P02], CATALOGUE)).toEqual([P02, P01, P25]);
    expect(() => catalogueOrder([demo('P9', 'p09-debate')], CATALOGUE)).toThrow(
      new Error("P9 of demos.json is not in the catalogue's table"),
    );
  });

  it("orders the product-team demos after the patterns, as the catalogue's product-team section links them (3d-modeler R21)", () => {
    expect(slugOf(D01.page)).toBe('d01-builder');
    expect(catalogueOrder([D01, P01, D02, P25, P02], WITH_PRODUCTS)).toEqual([P02, P01, P25, D02, D01]);
    // A dNN page linked anywhere else is no listing; a catalogue with no product-team section lists none.
    expect(() => catalogueOrder([P01, demo('D3', 'd03-other')], WITH_PRODUCTS)).toThrow(
      new Error("D3 of demos.json is not linked under the catalogue's product-team demos"),
    );
    expect(() => catalogueOrder([D01], CATALOGUE)).toThrow(
      new Error("D1 of demos.json is not linked under the catalogue's product-team demos"),
    );
    // The section ends at the next heading: a dNN page linked in a later section is no listing either.
    const later = `${WITH_PRODUCTS}\n## Later\n\nSee [D4](d04-late.md).\n`;
    expect(catalogueOrder([D01, P01, D02], later)).toEqual([P01, D02, D01]);
    expect(() => catalogueOrder([P01, demo('D4', 'd04-late')], later)).toThrow(
      new Error("D4 of demos.json is not linked under the catalogue's product-team demos"),
    );
    // The repo's own catalogue orders its 25 built patterns; its manifest holds no product-team demo since D1 left
    // (nonneural-3d-modeler-removal R5), and D2 is studio only (text-to-image R9).
    const manifest = JSON.parse(readFileSync(join(ROOT, 'tests/agents/patterns/demos.json'), 'utf8')) as DemoEntry[];
    const ordered = catalogueOrder(manifest, readFileSync(join(ROOT, 'docs/patterns/index.md'), 'utf8'));
    expect(ordered.map((d) => d.pattern)).toEqual(Array.from({ length: 25 }, (_, i) => `P${String(i + 1)}`));
  });

  it('no argument records every demo; pNN in any case records that one; anything else is a problem naming it', () => {
    const all = [P01, P02, P25];
    expect(selectWanted([], all)).toEqual({ demos: all });
    expect(selectWanted(['P02', 'p01'], all)).toEqual({ demos: [P01, P02] });
    expect(selectWanted(['p99'], all)).toEqual({
      problem: 'p99 names no demo: give pNN, such as p05, or dNN for a product-team demo',
    });
    expect(selectWanted(['p01', 'router'], all)).toEqual({
      problem: 'router names no demo: give pNN, such as p05, or dNN for a product-team demo',
    });
  });

  it('dNN in any case records that product-team demo (3d-modeler R21)', () => {
    const all = [P01, P02, D01];
    expect(selectWanted(['d01'], all)).toEqual({ demos: [D01] });
    expect(selectWanted(['D01', 'p02'], all)).toEqual({ demos: [P02, D01] });
    expect(selectWanted(['d02'], all)).toEqual({
      problem: 'd02 names no demo: give pNN, such as p05, or dNN for a product-team demo',
    });
    // Its number alone is not its id: p01 names P1, never D1.
    expect(selectWanted(['p01'], all)).toEqual({ demos: [P01] });
  });
});

describe('the combined video (demo-videos R6; demo-scene-refresh R12, R13, R15, R17)', () => {
  it('plays every demo but those it leaves out, and names those whose video or sidecar is not promoted', () => {
    expect(REEL_LEAVES_OUT).toEqual(['P25']);
    expect(reelDemos([P02, P01, P25], REEL_LEAVES_OUT)).toEqual([P02, P01]);
    // P1 has both files, P2 only its video, P25 only its sidecar: a demo missing either is named.
    const promoted = new Set(['p01-delegation.webm', 'p01-delegation.json', 'p02-router.webm', 'p25-restart.json']);
    const asked: string[] = [];
    const isPromoted = (f: string): boolean => {
      asked.push(f);
      return promoted.has(f);
    };
    expect(unpromoted([P01, P02, P25], isPromoted)).toEqual(['P2', 'P25']);
    // Each demo's video first, then its sidecar only when the video is there.
    expect(asked).toEqual([
      'p01-delegation.webm',
      'p01-delegation.json',
      'p02-router.webm',
      'p02-router.json',
      'p25-restart.webm',
    ]);
    expect(unpromoted([P01], (f) => promoted.has(f))).toEqual([]);
  });

  it("a part's card time is its words' reading time, and its playback is bounded by half its length and 10 s", () => {
    const part = reelPart(
      P01,
      { title: 'P1 · Delegation', purpose: 'One agent hands the whole task on.' },
      { sha256: 'a'.repeat(64), durationMs: 41_000 },
    );
    expect(part).toEqual({
      pattern: 'P1',
      slug: 'p01-delegation',
      title: 'P1 · Delegation',
      purpose: 'One agent hands the whole task on.',
      sha256: 'a'.repeat(64),
      durationMs: 41_000,
      cardMs: 3_000,
    });
    // Nine words: 1 s and 150 ms each is 2.35 s, under the card's 3 s.
    expect(part.cardMs).toBe(3_000);
    const long = reelPart(P01, { title: 'P1', purpose: Array.from({ length: 30 }, () => 'word').join(' ') }, part);
    expect(long.cardMs).toBe(1_000 + 150 * 31);
    expect(REEL_RATE).toBe(2);
    expect(playbackBoundMs(part)).toBe(30_500);
    expect([OPENING_MS, ENDING_MS]).toEqual([5_300, 5_000]);
  });

  it("a product-team demo's part has its own card: its page's title and purpose (3d-modeler R21)", () => {
    const page = titleOf(readFileSync(join(ROOT, D02_PAGE.page), 'utf8'));
    expect(page.title).toBe('D2 · The Image Generation team');
    expect(page.purpose).toMatch(
      /^This page demos a product team, not a catalogue pattern: the Image Generation team /,
    );
    expect(reelPart(D02_PAGE, page, { sha256: 'f'.repeat(64), durationMs: 120_000 })).toEqual({
      pattern: 'D2',
      slug: 'd02-image-generation',
      title: 'D2 · The Image Generation team',
      purpose: page.purpose,
      sha256: 'f'.repeat(64),
      durationMs: 120_000,
      // Its purpose is long: the card's most, 8 s.
      cardMs: 8_000,
    });
    expect(reelDemos([P25, P01, D02_PAGE], REEL_LEAVES_OUT)).toEqual([P01, D02_PAGE]);
  });

  it('its sidecar holds every field, each part with its card time and when it ended', () => {
    const parts = [
      reelPart(P02, { title: 'P2 · Router', purpose: 'Triage.' }, { sha256: 'b'.repeat(64), durationMs: 20_000 }),
      reelPart(P01, { title: 'P1 · Delegation', purpose: 'Hand-off.' }, { sha256: 'a'.repeat(64), durationMs: 30_000 }),
    ];
    const sidecar = reelSidecar({
      commit: 'c'.repeat(40),
      dirty: false,
      startedAt: '2026-10-16T12:00:00.000Z',
      runFolder: '<tmp>/asha-reel-x',
      parts,
      ended: [
        { pattern: 'P1', at: '2026-10-16T12:00:40.000Z' },
        { pattern: 'P2', at: '2026-10-16T12:00:20.000Z' },
      ],
      encoded: { durationMs: 60_000, bytes: 1_234 },
      sha256: 'd'.repeat(64),
      frames: frames(1_000, 2_000),
      leftOut: ['P25'],
    });
    expect(sidecar).toEqual({
      commit: 'c'.repeat(40),
      dirty: false,
      startedAt: '2026-10-16T12:00:00.000Z',
      runFolder: '<tmp>/asha-reel-x',
      parts: [
        {
          pattern: 'P2',
          video: 'p02-router.webm',
          sha256: 'b'.repeat(64),
          cardMs: 3_000,
          endedAt: '2026-10-16T12:00:20.000Z',
        },
        {
          pattern: 'P1',
          video: 'p01-delegation.webm',
          sha256: 'a'.repeat(64),
          cardMs: 3_000,
          endedAt: '2026-10-16T12:00:40.000Z',
        },
      ],
      durationMs: 60_000,
      bytes: 1_234,
      sha256: 'd'.repeat(64),
      frames: 11,
      framesPerSecond: 11,
      longestGapMs: 100,
      frameSize: { width: 2560, height: 1440 },
      playbackRate: 2,
      opening: { lines: OPENING_PAGE, ms: 5_300 },
      ending: { lines: ENDING_PAGE, ms: 5_000 },
      holdMs: REEL_HOLD_MS,
      leftOut: ['P25'],
    });
  });

  it('a part with no ended record is no sidecar: it names the part', () => {
    const part = reelPart(P01, { title: 'P1', purpose: 'x' }, { sha256: 'a'.repeat(64), durationMs: 1_000 });
    expect(() =>
      reelSidecar({
        commit: 'c'.repeat(40),
        dirty: false,
        startedAt: 's',
        runFolder: 'r',
        parts: [part],
        ended: [],
        encoded: { durationMs: 1, bytes: 1 },
        sha256: 'd'.repeat(64),
        frames: [],
        leftOut: [],
      }),
    ).toThrow(
      new Error("the ended record for P1 is missing (received undefined); the caller's invariant does not hold"),
    );
  });
});

describe("a promoted demo's sidecar (demo-videos R5, R7; demo-scene-refresh R12)", () => {
  /** A recording with frames from 1 s to 2 s, one restart reloading from 1.4 s to 1.7 s, its last line at 1.5 s. */
  const recording = (over: Partial<RecordingFacts> = {}): RecordingFacts => ({
    suite: 'p01-delegation',
    title: 'P1 · Delegation',
    purpose: 'Hand-off.',
    channel: 'main',
    startedAt: 0,
    endedAt: 2_100,
    failed: null,
    frames: frames(1_000, 2_000),
    restarts: [{ stopAt: 1_300, seenAt: 1_350, reloadAt: 1_400, watchingAt: 1_700 }],
    unfollowedStopAt: null,
    pageErrors: [],
    banners: [],
    failureNotes: [],
    captureErrors: [],
    slowCaptures: [],
    violations: [],
    pixelRatios: [],
    threads: [],
    lastLineAt: 1_500,
    clientErrors: [],
    ...over,
  });
  const input = (over: Partial<RecordingFacts> = {}) => ({
    pattern: 'P1',
    commit: 'c'.repeat(40),
    startedAt: '2026-10-16T12:00:00.000Z',
    runFolder: '<tmp>/asha-record-x/p01-delegation',
    models: ['qwen3-8b-q4_k_m'],
    recording: recording(over),
    encoded: { durationMs: 1_000 },
    bytes: 99,
    sha256: 'e'.repeat(64),
    scenarios: [{ id: 'p01-a', state: 'pass' }],
  });

  it('holds every field, its rate and gap outside the reload, and how long it runs on after the last line', () => {
    expect(demoSidecar(input())).toEqual({
      pattern: 'P1',
      commit: 'c'.repeat(40),
      startedAt: '2026-10-16T12:00:00.000Z',
      runFolder: '<tmp>/asha-record-x/p01-delegation',
      models: ['qwen3-8b-q4_k_m'],
      durationMs: 1_000,
      bytes: 99,
      sha256: 'e'.repeat(64),
      frames: 11,
      // 9 frames outside the 0.3 s reload, over the 0.7 s outside it.
      framesPerSecond: 12.9,
      longestGapMs: 100,
      frameSize: { width: 2560, height: 1440 },
      title: 'P1 · Delegation',
      restartsFollowed: 1,
      afterLastLineMs: 500,
      scenarios: [{ id: 'p01-a', outcome: 'pass' }],
    });
  });

  it('a recording with no last line or no frame is no sidecar: it names what is missing', () => {
    expect(() => demoSidecar(input({ lastLineAt: null }))).toThrow(
      new Error("the chat's last line is missing (received null); the caller's invariant does not hold"),
    );
    expect(() => demoSidecar(input({ frames: [] }))).toThrow(
      new Error("the last frame is missing (received undefined); the caller's invariant does not hold"),
    );
  });
});
