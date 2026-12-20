// The director's reply read into its parts, for the Results card's compact row (docs/plans/archive/applications.md, Version 1,
// "The page"; the lead, 2026-12-04, under the owner's "high interactivity, low text"). The reply's lines are the team's
// own (images/image-generation-director/src/protocol.ts, replyLines): `Read as: …`, the critic's `SEEN: …` with its
// verdict on the line or the next, `Made with <rung> (<n> steps) in <s> s; it holds about <g> GiB of memory.`, then
// `Also here, faster to better:`, a `- <rung>: <detail>` line a rung, and the line that says how to ask for another. A
// model is read only when it is one of the run's tools' rungs, never guessed; any other line is kept in `rest`, in order.

import type { Verdict } from './board.js';

/** The rung the image was made with, as the reply's `Made with` line gives it. */
export interface Made {
  readonly model: string;
  readonly steps: number;
  readonly seconds: number;
  /** GiB, or null when the line gives none. */
  readonly memory: number | null;
}

/** Another rung the reply lists, and its words after the rung's id. */
interface Other {
  readonly model: string;
  readonly detail: string;
}

export interface ReplyParts {
  /** The whole `Read as:` line, or null. */
  readonly readAs: string | null;
  /** The critic's sentence after `SEEN:`, without its verdict, or null. */
  readonly seen: string | null;
  readonly verdict: Verdict | null;
  /** Null when no `Made with` line names a listed rung: the card then shows the text as it is. */
  readonly made: Made | null;
  readonly others: readonly Other[];
  /** Every other non-empty line, in order. */
  readonly rest: readonly string[];
}

/** The line that closes the list of other rungs. */
const ASK_ANOTHER = 'Say "higher quality" or "faster", or name one, to use another.';
const ALSO_HERE = 'Also here, faster to better:';
const READ_AS = 'Read as:';
const SEEN = 'SEEN:';

// The rung line: accepts "Made with z-image (8 steps) in 20 s." and "Made with qwen-image-edit-2511-lightning (4 steps)
// in 62 s; it holds about 82.6 GiB of memory."; rejects "Made with care" and "Made with z-image (eight steps) in 20 s.".
// Tester: https://regex101.com/?regex=%5EMade%20with%20(%5B%5E%5Cs(%5D%2B)%20%5C((%5Cd%2B)%20steps%5C)%20in%20(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%20s(%3F%3A%3B%20it%20holds%20about%20(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%20GiB%20of%20memory)%3F%5C.%24&testString=Made%20with%20z-image%20(8%20steps)%20in%2020%20s.
const MADE_WITH =
  /^Made with ([^\s(]+) \((\d+) steps\) in (\d+(?:\.\d+)?) s(?:; it holds about (\d+(?:\.\d+)?) GiB of memory)?\.$/;
// Another rung: accepts "- omnigen-v1: 50 steps, about 25.2 GiB"; rejects "- no colon here" and "omnigen-v1: 50 steps".
// Tester: https://regex101.com/?regex=%5E-%20(%5B%5E%5Cs%3A%5D%2B)%3A%20(.%2B)%24&testString=-%20omnigen-v1%3A%2050%20steps
const OTHER = /^- ([^\s:]+): (.+)$/;
// The critic's verdict word: accepts "ACCEPT", "REVISE" and "REVISE: add steam"; rejects "ACCEPTED" and "REVISED".
// Tester: https://regex101.com/?regex=%5Cb(ACCEPT%7CREVISE)%5Cb(%3F!%5Cw)&testString=ACCEPT%0AREVISED
const VERDICT = /\b(ACCEPT|REVISE)\b/;

const verdictWord = (word: string | undefined): Verdict | null => {
  if (word === 'ACCEPT') return 'accept';
  return word === 'REVISE' ? 'revise' : null;
};

/** The `SEEN:` line: its sentence, and the verdict when the line carries it. */
function seenOf(line: string): Pick<ReplyParts, 'seen' | 'verdict'> {
  const body = line.slice(SEEN.length).trim();
  const verdict = VERDICT.exec(body);
  return {
    seen: verdict === null ? body : body.slice(0, verdict.index).trim(),
    verdict: verdictWord(verdict?.[1]),
  };
}

/** A `Made with` line naming a listed rung, else null. */
function madeOf(line: string, rungs: ReadonlySet<string>): Made | null {
  const match = MADE_WITH.exec(line);
  const [, model = '', steps = '', seconds = '', memory] = match ?? [];
  if (match === null || !rungs.has(model)) return null;
  return {
    model,
    steps: Number(steps),
    seconds: Number(seconds),
    memory: memory === undefined ? null : Number(memory),
  };
}

/** A verdict alone at the start of its line, after the `SEEN:` line gave none. */
function verdictLine(now: ReplyParts, line: string): Verdict | null {
  if (now.seen === null || now.verdict !== null) return null;
  const match = VERDICT.exec(line);
  return match?.index === 0 ? verdictWord(match[1]) : null;
}

/** The parts as they are read: and whether the `Also here` list has begun, whose `- ` lines are all its own. */
interface Reading extends ReplyParts {
  readonly listing: boolean;
}

/**
 * The parts with one more line read into its part, or into `rest`. A `- ` line of the `Also here` list whose model no
 * tool lists is dropped, not kept in `rest`: it stays in the whole reply (the lead, 2026-12-04).
 */
function withLine(now: Reading, line: string, rungs: ReadonlySet<string>): Reading {
  if (now.readAs === null && line.startsWith(READ_AS)) return { ...now, readAs: line };
  if (now.seen === null && line.startsWith(SEEN)) return { ...now, ...seenOf(line) };
  const verdict = verdictLine(now, line);
  if (verdict !== null) return { ...now, verdict };
  const made = now.made === null ? madeOf(line, rungs) : null;
  if (made !== null) return { ...now, made };
  if (line === ALSO_HERE) return { ...now, listing: true };
  if (line === ASK_ANOTHER) return { ...now, listing: false };
  const [, model = '', detail = ''] = OTHER.exec(line) ?? [];
  if (rungs.has(model)) return { ...now, others: [...now.others, { model, detail }] };
  if (now.listing && line.startsWith('- ')) return now;
  return { ...now, rest: [...now.rest, line] };
}

// The reply's reading names an upload as its source: accepts "Read as: an edit of your upload mug.png." and "Read as:
// the edit b2 made again with a change: green, on your upload mug.png."; rejects "Read as: an edit of b2.png.".
// Tester: https://regex101.com/?regex=%5Cb(%3F%3Aof%7Con)%20your%20upload%20&testString=Read%20as%3A%20an%20edit%20of%20your%20upload%20mug.png.
const UPLOAD_SOURCE = /\b(?:of|on) your upload /;

/**
 * Whether the team read the request's source as an upload (the director's `Read as:` line names one as `your upload
 * <file>`): a request whose picture this page cannot send again, so it offers no Faster, Better or Models on it.
 */
export function fromUpload(parts: Pick<ReplyParts, 'readAs'>): boolean {
  return parts.readAs !== null && UPLOAD_SOURCE.test(parts.readAs);
}

/** The reply's parts; `tools` are the run's tools, whose rungs are the only models read. */
export function replyParts(text: string, tools: readonly { readonly rungs: readonly string[] }[]): ReplyParts {
  const rungs = new Set(tools.flatMap((t) => t.rungs));
  const none: Reading = { readAs: null, seen: null, verdict: null, made: null, others: [], rest: [], listing: false };
  const read = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .reduce((now, line) => withLine(now, line, rungs), none);
  const { readAs, seen, verdict, made, others, rest } = read;
  return { readAs, seen, verdict, made, others, rest };
}

/**
 * What Faster, Better or a model's pill adds to the request it sends again (image-generation R43 (f), unchanged by
 * the low-text round, which gave them a new look; the owner, 2026-12-06: "the
 * same original prompt but an added part that tells the agents on the team to use the HiDream I1 Full model"), in
 * words the team already reads: the director takes a rung's id named in the message (its R14), the writer answers
 * `QUALITY: faster` to a quick picture and `QUALITY: higher` to a higher-quality one (R12), and the analyst reads "a
 * faster model" and "a better model" as another model, none named (R32).
 */
export const ASK_PART = {
  faster: 'a quick picture, on a faster model',
  higher: 'a higher-quality picture, on a better model',
  model: (rung: string): string => `use the ${rung} model`,
} as const;

// A part a chip added before, at the request's end: accepts "a blue mug (use the z-image model)" and "a mug (a quick
// picture, on a faster model)"; rejects "a mug (on a table)" and "(use the z-image model) a mug".
// Tester: https://regex101.com/?regex=%20%5C%28%28%3F%3Aa%20quick%20picture%2C%20on%20a%20faster%20model%7Ca%20higher-quality%20picture%2C%20on%20a%20better%20model%7Cuse%20the%20%5B%5E%5Cs%28%29%5D%2B%20model%29%5C%29%24&testString=a%20blue%20mug%20%28use%20the%20z-image%20model%29
const ADDED =
  / \((?:a quick picture, on a faster model|a higher-quality picture, on a better model|use the [^\s()]+ model)\)$/;

/**
 * The request a chip sends: `request` as the person wrote it, then `part` in brackets. A part an earlier chip added is
 * taken off first, so the second chip pressed does not send two (the director takes the first rung a message names).
 */
export function askAgain(request: string, part: string): string {
  return `${request.replace(ADDED, '')} (${part})`;
}
