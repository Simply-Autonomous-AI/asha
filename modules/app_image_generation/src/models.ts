// The model sheet's numbers, and the reading's one word (docs/plans/archive/low-text-round.md R4, R5; the owner, 2026-12-06:
// "The A mocks are the best for showing model names as pills"). Everything here is read from the reply's own lines
// (reply.ts) and the run's tools: which rungs the sheet holds and in which order, each rung's seconds on this host or
// on the studio's benchmark, the time in words, and the width of its bar. Nothing is fetched and nothing is guessed: a
// rung whose line gives no time has no meter.

import type { ReplyParts } from './reply.js';

/** One model of the sheet. */
export interface SheetModel {
  readonly id: string;
  /** Whether this rung made the picture. */
  readonly current: boolean;
  /** Its seconds as the reply gives them, or null when its line gives none. */
  readonly seconds: number | null;
  /** The seconds in words (`durWords`), or null with no seconds. */
  readonly words: string | null;
  /** The bar's width, 4 to 100, or null with no seconds. */
  readonly width: number | null;
  /** The line's words after the rung's id; for the rung that made the picture, the `Made with` line as a sentence. */
  readonly detail: string;
  /** Whether the line says the rung is available on this machine. */
  readonly fits: boolean;
}

const MINUTE = 60;
const PERCENT = 100;
/** The least bar drawn, so a quick rung still shows one. */
const LEAST = 4;
/** How a line ends for a rung this machine can run (protocol.ts, `availability`). */
const AVAILABLE = '— available';

// A rung's seconds on this host: accepts "about 20 s here (1 run; 24 s on the M3 Ultra studio benchmark)" and "about
// 0.8 s here"; rejects "not yet run here (21 s on the M3 Ultra studio benchmark)" and "about 30.2 GiB".
// Tester: https://regex101.com/?regex=%5Cbabout%20(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%20s%20here%5Cb&testString=about%2020%20s%20here%20(1%20run%3B%2024%20s%20on%20the%20M3%20Ultra%20studio%20benchmark)
const HERE = /\babout (\d+(?:\.\d+)?) s here\b/;
// A rung's seconds on the studio's benchmark: accepts "not yet run here (21 s on the M3 Ultra studio benchmark)" and
// "(1 run; 24 s on the M3 Ultra studio benchmark)"; rejects "about 20 s here" and "50 steps, about 30.2 GiB".
// Tester: https://regex101.com/?regex=%5Cb(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%20s%20on%20the%20M3%20Ultra%20studio%20benchmark%5Cb&testString=not%20yet%20run%20here%20(21%20s%20on%20the%20M3%20Ultra%20studio%20benchmark)
const BENCHMARK = /\b(\d+(?:\.\d+)?) s on the M3 Ultra studio benchmark\b/;

/** The seconds a rung's line gives (R4 (c)): on this host when it has run here, else the studio's benchmark, else none. */
function secondsOf(detail: string): number | null {
  const found = HERE.exec(detail)?.[1] ?? BENCHMARK.exec(detail)?.[1];
  return found === undefined ? null : Number(found);
}

/** A time in words (R4 (d)): the seconds rounded under a minute, the minutes rounded from there. */
export function durWords(seconds: number): string {
  return seconds < MINUTE ? `${String(Math.round(seconds))} s` : `${String(Math.round(seconds / MINUTE))} min`;
}

/**
 * The bar's width (R4 (e)): the share the logarithm of `seconds` is of the logarithm of `largest`, the sheet's largest,
 * as a whole percent and never under 4; 4 for a second or less, and for every rung when the largest is a second or less.
 */
export function barWidth(seconds: number, largest: number): number {
  if (seconds <= 1 || largest <= 1) return LEAST;
  return Math.max(LEAST, Math.round((PERCENT * Math.log(seconds)) / Math.log(largest)));
}

/** The `Made with` line as the sentence that names its pills (R8) and its place in the sheet. */
export function madeWords(made: NonNullable<ReplyParts['made']>): string {
  const memory = made.memory === null ? '' : `, about ${String(made.memory)} GiB of memory`;
  return `Made with ${made.model}, ${String(made.steps)} steps, ${String(made.seconds)} seconds${memory}`;
}

/**
 * The sheet's models (R4 (a)): the rungs of the first of the run's tools whose `rungs` holds the rung that made the
 * picture and every rung the reply's `- <rung>: …` lines name (one rung is in both ladders, so the lines tell an edit's
 * reply from a new picture's), in that tool's order, keeping the rung that made the picture and each rung a line
 * names. None for a reply with no listed rung; none where no one tool lists them all, since the order would be a guess.
 */
export function sheetOf(
  parts: Pick<ReplyParts, 'made' | 'others'>,
  tools: readonly { readonly rungs: readonly string[] }[],
): readonly SheetModel[] {
  const { made, others } = parts;
  if (made === null) return [];
  const named = [made.model, ...others.map((other) => other.model)];
  const ladder = tools.find((tool) => named.every((rung) => tool.rungs.includes(rung)));
  if (ladder === undefined) return [];
  const read = ladder.rungs.flatMap((id) => {
    if (id === made.model) return [{ id, current: true, seconds: made.seconds, detail: madeWords(made), fits: true }];
    const other = others.find((each) => each.model === id);
    if (other === undefined) return [];
    const { detail } = other;
    return [{ id, current: false, seconds: secondsOf(detail), detail, fits: detail.endsWith(AVAILABLE) }];
  });
  const largest = Math.max(...read.map((each) => each.seconds ?? 0));
  return read.map((each) => ({
    ...each,
    words: each.seconds === null ? null : durWords(each.seconds),
    width: each.seconds === null ? null : barWidth(each.seconds, largest),
  }));
}

/** How the team read a request, in one word (R5). */
export type ReadKind = 'new' | 'edit' | 'redo';

const READ_NEW = 'Read as: a new picture';
const READ_EDIT = 'Read as: an edit of';
/** A redo's line holds one of these (image-generation R31: "b1 drawn again …", "the edit b2 made again …"). */
const READ_REDO = [' drawn again', ' made again'] as const;

/** The one word of a `Read as:` line (R5); null for no line, or a line of another form, which then has no tag. */
export function readKind(line: string | null): ReadKind | null {
  if (line === null) return null;
  if (line.startsWith(READ_NEW)) return 'new';
  if (line.startsWith(READ_EDIT)) return 'edit';
  return READ_REDO.some((words) => line.includes(words)) ? 'redo' : null;
}
