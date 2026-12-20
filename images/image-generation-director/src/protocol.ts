// The Image Generation team's scripted director (docs/plans/archive/text-to-image.md R7, docs/plans/archive/image-generation.md R12–R15,
// R27–R31): one user message runs one build, as code, through the real agent SDK — the real consult machinery (one
// member per consult, the gather ending each turn), the pack's two commands through the module-call route, and
// reply_with_files. Every judgment stays a model's: the analyst's reading of the request, the writer's caption or edit
// instruction and its quality word, the image model's picture, the critic's look and verdict. The script holds only
// the sequence, as the 3D modeler's designer does (images/modeler-designer/), from whose shape this is copied.
//
// Two members run this image (docs/plans/archive/image-generation.md R37, the owner's request of 2026-12-05), each delivery
// dispatched by the recipe id its handle carries: the director, which only directs — it consults the analyst, the
// writer, the artist and the critic and assembles the reply, holding no image command and no ladder — and the artist,
// which alone holds `generate` and `edit`, the ladders, the pipeline choice and the build number. The director asks
// the artist for a build (`generate` or `edit`, artistAsk) after the writer, for each correction the writer chooses
// (`correct`, artistCorrectAsk) after the critic's REVISE or REDRAW, and to `finish` the build (finishAsk) when the
// critic accepts, the corrections reach five, or they stop. The artist answers a build `drew b<n> <rungs>`, a
// correction `edited b<n>e<k> …` or `redrew b<n>e<k> …` (correctedAnswer), either `failed: <line>`, and a finish
// `kept b<n>` with the user's command's ladder as data (finishAnswer), from which the director writes the reply's
// pipeline lines (reportLines) after its own: a call's answer is at most CALL_MAX_ANSWER_CHARS, 1,000, and the lines
// themselves are longer (the studio's eval, 2026-12-05, 1,074). What follows says "the director" for the sequence as a
// whole; each command, rung and build number below is the artist's turn:
//
//   the analyst (R27, R28) — after the two checks that run nothing (two images attached; no text), the director's first
//   consult for every message: `classify`, the channel's builds from their records (R23, by name, never a path), its
//   uploaded images, the message's attachments each on its own line, then the message. Its answer is its `REASON:` line
//   (R33: its reasoning in writing, which the director ignores) and one of five cases with its parameters — `CASE: new`;
//   `edit-build` or `edit-upload` with `IMAGE:`; `redo-generate` or `redo-edit` with `BASE:`; and `CHANGE:` for all but
//   new — which the director checks against the channel before anything runs: a
//   failed check is said, naming the line and the value, and nothing runs. It never guesses a case; a redo's kind and a
//   critic's `b<n>e` it corrects from the records (correctedRedo, with a `MODEL: other` on a request with no word about
//   a model, R35, and a `CHANGE: none` on one with a word on the model, R36), an edit's kind from its image and a `b<n>e` the channel does not hold from its listing
//   (correctedEdit), and an edit-build beside an attached image from the attachment (attachedEdit, R35), each logged.
//
//   each case's build (R29) — the writer consulted once: new and redo-generate with `caption` (a redo with the base's
//   caption and shape), the edits and redo-edit with `instruct` and the image (a redo-edit with the base's
//   instruction) → the build number n from the channel listing, in the turn that then runs generate(prompt, aspect,
//   pipeline, seed, out=/channel/, name=b<n>) or edit(image, instruction, pipeline, seed, …) — seed n, or a redo's
//   base's seed — each carrying the request, the case and a redo's base for the record → the critic with
//   /channel/b<n>-preview.png (and an edit's source preview), the message and the analyst's lines, its ITEM lines
//   among them, marking each met or not met (R30) → on REVISE or REDRAW, up to five corrections (R37 (c) as amended
//   2026-12-07): the writer consulted again with every look and correction so far chooses the next — an edit of the
//   original (or of a correction it names) or a redraw from the caption, its rung, why — the artist makes it as
//   b<n>e, b<n>e2 … b<n>e5 on a seed of its own, and the critic looks at every one, stopping at the first ACCEPT →
//   the reply through reply_with_files: every picture drawn with its record, the headline last (the accepted one, or
//   the closest, said plainly to be not what was asked), its text how the request was read (R31), the critic's SEEN
//   line, the verdict after the corrections, the rung used and the others; for a corrected build the director first
//   notes which picture it showed in /channel/b<n>-shown.json, so a later message's history says it (noteShown).
//
// A writer's answer the director cannot use — no shape line, no words, a first consult answered in the form of a
// correction, a correction it cannot read, one that edits a picture never made, or one that repeats an earlier
// correction — is asked again once (docs/plans/archive/image-team-decides.md R10, R11): the same consult with one line more,
// `Asked again: <why>`, right before its request (askAgain). The answer to a consult that carries that line is taken as
// it was before the rule, but a first consult still answered in the form of a correction is said as no caption or no
// instruction, so nothing is asked a third time; a correction that still repeats runs on its new seed.
//
// Each command's rung (R14) comes from its offer's `ladder` (the welcome's `context.modules`, R4): a ladder id named in
// the message wins, else the writer's QUALITY word from the default (a redo's base's rung when the word is the
// default, R29), then the fitting rung nearest below it; a call refused `insufficient_resources` or
// `module_unavailable` steps down to the next.
//
// A rung of the other command's ladder named in the message (an edit's id in a generate, R24) is not dropped: the build
// runs on its own ladder's choice and the reply opens saying why, and how to ask for the other.
//
// A redo on another model (R32: "try it with another model", the analyst's `MODEL: other` on a redo naming no rung)
// runs its base's job again on a different rung: the fitting rung nearest the base's by rank, the lower of two as near,
// never the base's own (a rung the message names still wins, as R14 says); with no change its base's caption and shape
// (or instruction) are kept and the writer is not consulted. When no rung but the base's fits, it is said and nothing
// runs; else the reply's second line says the switch. Asked for a better or a faster model, it runs only one that is:
// when none fits, that is said and nothing runs (docs/plans/archive/image-team-decides.md R13).
//
// Its memory is the channel's own build records (R23): before the analyst's consult it reads the newest eight
// `b<n>.json` and `b<n>e.json` to `b<n>e5.json` at the channel root, each with the request that started it (R29), and
// each corrected build's shown note, and the analyst's consult carries them as a `History` block, the picture shown
// first among its build's; the writer receives only the one earlier build the analyst names.
// Nothing is kept in the container: the records outlive a restart and every conversation.
//
// What the team learns of its models it keeps as team notes (docs/plans/archive/image-team-decides.md R1 to R5; team-notes.ts):
// after each look whose verdict it read the director writes, for each kind of thing asked for, whether the model that
// drew the picture made it or missed it — the model, the kind, the outcome and the picture's name, no word of a
// request — and before each of the writer's consults it reads them back, counted in builds, as `Note:` lines. Notes
// that cannot be written or read are logged and the build goes on without them.
//
// Everything follows from the gather's own consult: each consult's text opens with its step (`classify`, `caption`,
// `instruct`, `look b<n> …`) and carries the user's message and everything the next turn needs — the analyst's lines,
// a redo's seed and rung, the image an edit runs on, the critic's rungs and notes — each parsed back strictly. Never
// from the gather's `earlier` calls: the channel keeps only each one's first 200 characters
// (GATHER_EARLIER_ASKED_CHARS). So the director keeps no state between turns, and a restart loses nothing but the
// turn in flight. *(Until image-generation step 14, 2026-11-05, the critic's turn read the message from the writer's
// consult in `earlier`: with R23's history block that text passed 200 characters, was cut, and the turn threw.)*
//
// The build number is taken in the turn that runs the build's command, never earlier: a director handles its
// deliveries one at a time, and the command's write-back has put b<n>'s files at the channel root before the turn
// ends, so the listing and the files it guards against are one step — two conversations at once never take the same
// n. (The code review of text-to-image step 4, R1-DESIGN-007: n was taken at the user's message, and a second
// message's turn could run before the first build's generate, both taking b1, the second's write-back replacing the
// first's files.)

import { HarnessRequestError, TurnBudget, type DeliveryHandler } from '../../../src/agent-sdk/index.js';
import {
  CALL_MAX_ANSWER_CHARS,
  type Attachment,
  type Delivery,
  type ModuleToolOffer,
  type OfferedLadder,
  type TeamNote,
  type ToolCall,
} from '../../../src/shared/protocol.js';
import { noteValueProblem } from '../../../src/shared/notes.js';
import {
  buildsOf,
  kindsHeld,
  kindsOfItems,
  NOTE_KINDS,
  NOTE_LINE_KEY,
  noteLines,
  outcomeNotes,
  readNoteLine,
  type ItemKind,
  type NoteCommand,
  type NotedLook,
  type NoteWrite,
} from './team-notes.js';

type Context = Parameters<DeliveryHandler>[1];

/** The three members the director consults, by their team names (modules/image_generation/team.json). */
const ANALYST = 'analyst';
const WRITER = 'writer';
const CRITIC = 'critic';
const ARTIST = 'artist';

/** The critic's ACCEPT, as images/modeler-designer/src/protocol.ts reads it: capitals only. Copied, not imported:
 * images never import each other (R7). Matches "ok. ACCEPT"; rejects "ACCEPTED" and "accept". Tester:
 * https://regex101.com/?regex=%5CbACCEPT%5Cb&testString=ok.%20ACCEPT%0AACCEPTED%0Aaccept */
const ACCEPT = /\bACCEPT\b/;
/** The critic's REVISE, which wins over an ACCEPT beside it. Matches "REVISE: add steam"; rejects "REVISED". Tester:
 * https://regex101.com/?regex=%5CbREVISE%3A&testString=REVISE%3A%20add%20steam%0AREVISED */
const REVISE = /\bREVISE:/;
/** The critic's REDRAW (R37 (c) as amended 2026-12-07): an edit cannot make what is missing, so draw it again; it wins
 * over a REVISE or an ACCEPT beside it. Matches "REDRAW: put the ball left"; rejects "REDRAWN". Tester:
 * https://regex101.com/?regex=%5CbREDRAW%3A&testString=REDRAW%3A%20put%20the%20ball%20left%0AREDRAWN */
const REDRAW = /\bREDRAW:/;

/** What a command's string argument admits (R5: `^[^-][\s\S]{0,1999}$`): its length bound. */
const TEXT_MAX = 2000;

/** How much of a tool's answer an error names when the answer is not the tool's own. */
const SHOWN = 200;

/** The two module commands the director calls, by their wire names. */
export interface CommandNames {
  readonly generate: string;
  readonly edit: string;
}

/**
 * The pack's two commands among the agent's tools: the one name ending `__generate` and the one ending `__edit`, so
 * the same image serves `image_generation` and `suite_image_generation` (R7). Throws naming the problem when either is
 * missing or doubled — the director cannot run a build without exactly one of each (PRINCIPLES §9).
 */
export function commandNames(tools: readonly string[]): CommandNames {
  const one = (suffix: string): string => {
    const found = tools.filter((name) => name.endsWith(suffix));
    if (found.length !== 1)
      throw new Error(
        `the artist needs exactly one tool ending ${suffix}, and its tools hold ${found.length === 0 ? 'none' : found.join(', ')}`,
      );
    return found[0] as string;
  };
  return { generate: one('__generate'), edit: one('__edit') };
}

/** One rung of a ladder as offered: its id, steps, peak, the studio's benchmark seconds, this host's time when it has
 * one (R26), and whether this launch can run it (R4). */
type Rung = OfferedLadder['rungs'][number];

/** The two commands' ladders, as the welcome offered them. */
export interface Ladders {
  readonly generate: OfferedLadder;
  readonly edit: OfferedLadder;
}

/**
 * Each command's ladder from the welcome's module offers (image-generation R4), by the wire names commandNames
 * resolved. Throws naming the command when its offer is missing or carries no ladder: the pack's commands require a
 * `pipeline`, and a guessed one would be a fallback for a launch that cannot be (PRINCIPLES §9).
 */
export function laddersOf(offers: readonly ModuleToolOffer[], names: CommandNames): Ladders {
  const one = (name: string): OfferedLadder => {
    const ladder = offers.find((offer) => offer.name === name)?.ladder;
    if (ladder === undefined)
      throw new Error(`the artist needs ${name}'s offer to carry a ladder (image-generation R4), and it has none`);
    return ladder;
  };
  return { generate: one(names.generate), edit: one(names.edit) };
}

/** The calls' ids: a counter, since an id only ties a tool result to its call within one turn. */
let callSeq = 0;

/** Runs one of the agent's tools, as decide()'s tool rounds do, and returns its content. */
async function tool(context: Context, name: string, args: Record<string, unknown>): Promise<string> {
  callSeq += 1;
  const call: ToolCall = { id: `${name}-${String(callSeq)}`, name, arguments: args };
  return context.tools.run(call, new TurnBudget());
}

/** One module command's result, parsed: {exit_code, stdout, stderr}; a tool-level refusal is exit_code -1. */
export function resultOf(content: string): { exit_code: number; stdout: string; stderr: string } {
  try {
    const parsed = JSON.parse(content) as { exit_code?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof parsed.exit_code === 'number') {
      const text = (v: unknown): string => (typeof v === 'string' ? v : '');
      return { exit_code: parsed.exit_code, stdout: text(parsed.stdout), stderr: text(parsed.stderr) };
    }
  } catch {
    // not JSON: the tool refused before running (the error object the SDK returns)
  }
  return { exit_code: -1, stdout: '', stderr: content };
}

/** The refusals a laddered call steps down past (R14): the rung cannot run here, so the next one may. */
const STEP_DOWN_REASONS: readonly string[] = ['insufficient_resources', 'module_unavailable'];

/** A call's refusal the director steps down past — the SDK's `{"error": <reason>}` for one of R14's two reasons —
 * or undefined for anything else (a result, or another refusal, said as the command's failure). */
export function stepDownReason(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { error?: unknown } | null;
    const reason = parsed?.error;
    return typeof reason === 'string' && STEP_DOWN_REASONS.includes(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? '';

/** The most of a failure an answer of the artist's carries (R37 (d)), so the answer stays within a call's 1,000
 * characters: a build's (`failed: …`, its only line) and the critic's edit's (`edit failed: …`, beside the ladder). A
 * longer one is cut, ending `…`. */
const FAILED_MAX = 600;
const EDIT_WHY_MAX = 120;

/** `text` cut to `max` code units, its last `…` when cut. */
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Why a command failed, as the user is told: its last line on stderr, else on stdout, else its exit, cut to FAILED_MAX. */
function failureLine(result: { readonly stdout: string; readonly stderr: string; readonly exit_code: number }): string {
  return cut(lastLine(result.stderr) || lastLine(result.stdout) || `exit ${String(result.exit_code)}`, FAILED_MAX);
}

/** A command's last line when it succeeded (R10): its verb and seconds. Matches "GENERATED 2048x2048 99s" and
 * "EDITED 1x1 1.5s"; rejects "GENERATED 2048x2048" (no seconds). Tester:
 * https://regex101.com/?regex=%5E(%3F%3AGENERATED%7CEDITED)%20%5Cd%2Bx%5Cd%2B%20(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)s%24&testString=GENERATED%202048x2048%2099s%0AEDITED%201x1%201.5s%0AGENERATED%202048x2048 */
const DONE = /^(GENERATED|EDITED) \d+x\d+ (\d+(?:\.\d+)?)s$/;

/** A command's last line when it succeeded — `GENERATED <W>x<H> <s>s` or `EDITED <W>x<H> <s>s` (R10) — its seconds. */
export function secondsOf(verb: 'GENERATED' | 'EDITED', stdout: string): string | undefined {
  const done = DONE.exec(lastLine(stdout));
  return done?.[1] === verb ? done[2] : undefined;
}

/** A handle's number, after its member's name: matches "-2" in "critic-2"; rejects "critic". Tester:
 * https://regex101.com/?regex=-%5Cd%2B%24&testString=critic-2%0Acritic */
const HANDLE_NUMBER = /-\d+$/;

/** A handle's member: `critic-2` is `critic` (a member rejoining after a restart is renumbered). */
const memberOf = (handle: string): string => handle.replace(HANDLE_NUMBER, '');

/** A file the channel listing names, with its kind (`file`, `dir`, `link` or `other`) and the size it gives. */
interface ListedFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

/**
 * One page of a folder's listing, as list_files returns it (src/agent-sdk/file-tools.ts): `{entries: [{name, type,
 * size}], next_after?}`, or the tool's `{error}`. Anything else is not a listing, and throws (PRINCIPLES §9).
 */
export function listingPage(content: string): { entries: ListedFile[]; next?: string } {
  let page: { entries?: unknown; error?: unknown; next_after?: unknown };
  try {
    page = JSON.parse(content) as typeof page;
  } catch {
    throw new Error(`list_files answered no JSON: ${content.slice(0, SHOWN)}`);
  }
  if (page.error !== undefined)
    throw new Error(`list_files failed: ${typeof page.error === 'string' ? page.error : JSON.stringify(page.error)}`);
  if (!Array.isArray(page.entries)) throw new Error(`list_files answered no entries: ${content.slice(0, SHOWN)}`);
  const entries = page.entries.map((entry: unknown): ListedFile => {
    const { name, type, size } = (entry ?? {}) as { name?: unknown; type?: unknown; size?: unknown };
    if (typeof name !== 'string')
      throw new Error(`list_files answered an entry with no name: ${JSON.stringify(entry)}`);
    if (typeof type !== 'string')
      throw new Error(`list_files answered an entry with no type: ${JSON.stringify(entry)}`);
    if (typeof size !== 'number')
      throw new Error(`list_files answered an entry with no size: ${JSON.stringify(entry)}`);
    return { name, type, size };
  });
  return { entries, ...(typeof page.next_after === 'string' ? { next: page.next_after } : {}) };
}

/** A file a build's commands write at the channel root — `b<n>.png`, `b<n>-preview.png`, `b<n>.json` and each
 * correction's `b<n>e…` and `b<n>e<k>…` three — its n. An upload is never one: it lives in its own `upload-<16 hex>/`
 * folder. Matches "b12.png", "b3e-preview.png", "b6e.json" and "b6e4.png"; rejects "ab1.png", "b1.png.txt", "B1.png"
 * and "b1x.json". Tester:
 * https://regex101.com/?regex=%5Eb%28%5Cd%2B%29%28%3F%3Ae%5B2-5%5D%3F%29%3F%28%3F%3A-preview%29%3F%5C.%28%3F%3Apng%7Cjson%29%24&testString=b12.png%0Ab3e-preview.png%0Ab6e.json%0Ab6e4.png%0Aab1.png%0Ab1.png.txt%0AB1.png%0Ab1x.json */
const BUILD_FILE = /^b(\d+)(?:e[2-5]?)?(?:-preview)?\.(?:png|json)$/;

/** Every entry of a channel folder from the page after `after` on, the listing followed to its end, one page a call. */
async function listFolder(context: Context, path: string, after?: string): Promise<ListedFile[]> {
  const { entries, next } = listingPage(
    await tool(context, 'list_files', { path, ...(after === undefined ? {} : { after }) }),
  );
  return next === undefined ? entries : [...entries, ...(await listFolder(context, path, next))];
}

/** Every entry at the channel root, the listing followed to its end. */
const channelFiles = (context: Context): Promise<ListedFile[]> => listFolder(context, '/channel');

/** The newest build records the analyst's consult carries whatever the message names (R23, R27); the records of the
 * builds it names ride past them (historyFiles). */
const HISTORY_MAX = 8;
/** A record the listing gives as larger than this is no build's (the engine's is a few hundred bytes, a caption at most
 * 2,000 characters): it is left out unread. */
const RECORD_MAX_BYTES = 65_536;

/** A build's record at the channel root, the build's (`b<n>.json`) or a correction's (`b<n>e.json`, then `b<n>e2` to
 * `b<n>e5`, R37 (c) as amended 2026-12-07): its n, its `e` and the correction's number after it. Matches "b10.json",
 * "b2e.json" and "b2e3.json"; rejects "b1.json.txt", "ab1.json", "b1e6.json" and "b1-preview.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)(e(%5B2-5%5D)%3F)%3F%5C.json%24&testString=b10.json%0Ab2e.json%0Ab2e3.json%0Ab1.json.txt%0Aab1.json%0Ab1e6.json%0Ab1-preview.json */
const RECORD_FILE = /^b(\d+)(e([2-5])?)?\.json$/;

/** A record's correction rank from RECORD_FILE's groups: 0 for the build, 1 for `e`, k for `e<k>`. */
const correctionRank = (e: string | undefined, k: string | undefined): number => {
  if (e === undefined) return 0;
  return k === undefined ? 1 : Number(k);
};

/** The newest records among the channel root's files (R23), newest first: by number — the highest the newest, since a
 * build takes one past the highest (nextBuild) — and a later correction before an earlier, each before its build's;
 * at most HISTORY_MAX, and past them every record of each build number `named` holds (the build's and its
 * corrections', b3 or b3e naming build 3), in the same order. *(Amended 2026-12-07 after the A14 run at 3350bd23:
 * from the thirteenth build on, "In b3.png, make the glaze red" reached the analyst with no b3 in the history, and it
 * read it as a redo or as an edit of the newest build; amended 2026-12-08 by its short review, R1-DESIGN-001: the
 * named record alone left b3 marked not shown with no line for b3e, the picture shown.)* */
function historyFiles(files: readonly ListedFile[], named: ReadonlySet<number>): ListedFile[] {
  return files
    .map((file) => ({ file, head: RECORD_FILE.exec(file.name) }))
    .filter((r): r is { file: ListedFile; head: RegExpExecArray } => r.head !== null)
    .map(({ file, head }) => ({ file, n: Number(head[1]), edit: correctionRank(head[2], head[3]) }))
    .sort((a, b) => b.n - a.n || b.edit - a.edit)
    .filter((r, i) => i < HISTORY_MAX || named.has(r.n))
    .map((r) => r.file);
}

/** The numbers of the builds `message` names (namedImages): 3 for "b3.png", "b3" or "b3e2" (parseInt stops at the
 * first non-digit). */
const namedBuilds = (message: string): Set<number> =>
  new Set(namedImages(message).map((png) => Number.parseInt(png.slice('b'.length), 10)));

/** White space, any run of it: matches "\n\n  " in "a\n\n  b"; rejects "ab". Tester:
 * https://regex101.com/?regex=%5Cs%2B&testString=a%0A%0A%20%20b%0Aab&flags=g */
const SPACES = /\s+/g;

/** A record's field as one line: every run of white space one space, cut to a command's bound. */
const oneLine = (text: string): string => text.replace(SPACES, ' ').trim().slice(0, TEXT_MAX);

/** What reading a record gave: its text or history line, or why it is left out. */
type RecordRead = { readonly ok: true; readonly line: string } | { readonly ok: false; readonly reason: string };

/** The fields each command's record carries (modules/image_generation/python/images/engine.py), in the line's order. */
const RECORD_FIELDS = {
  generate: ['pipeline', 'prompt'],
  edit: ['pipeline', 'instruction', 'source'],
} as const;

/** A record's JSON as an object whose `command` is generate or edit, or why it is not one. */
function recordObject(
  content: string,
):
  | { readonly ok: true; readonly record: Readonly<Record<string, unknown>>; readonly command: 'generate' | 'edit' }
  | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'it is not JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return { ok: false, reason: 'it is not a JSON object' };
  const record = parsed as Record<string, unknown>;
  const command = record['command'];
  if (command !== 'generate' && command !== 'edit')
    return { ok: false, reason: 'its command is neither generate nor edit' };
  return { ok: true, record, command };
}

/** A record's string field as one line, or '' when it is not a string. */
const fieldOf = (record: Readonly<Record<string, unknown>>, key: string): string => {
  const value = record[key];
  return typeof value === 'string' ? oneLine(value) : '';
};

/** Whether a history line says its picture was the one the user was shown (recordLine). */
export type ShownMark = 'shown' | 'not-shown' | 'none';

/** The file in which the director notes which picture a corrected build's reply showed (R37 (c) as amended
 * 2026-12-07, R1-DESIGN-001): `b<n>-shown.json`, `{"build":"b<n>","shown":"<picture>"}`. Matches "b3-shown.json" and
 * "b10-shown.json"; rejects "b3.json", "b3e-shown.json" and "b3-shown.json.txt". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)-shown%5C.json%24&testString=b3-shown.json%0Ab10-shown.json%0Ab3.json%0Ab3e-shown.json%0Ab3-shown.json.txt */
const SHOWN_FILE = /^b(\d+)-shown\.json$/;

/** The shown file's name for build n. */
export const shownFile = (n: number): string => `b${String(n)}-shown.json`;

/** The shown file's text for build n and its shown picture: what readShown reads back. */
export const shownText = (n: number, picture: string): string =>
  JSON.stringify({ build: `b${String(n)}`, shown: picture });

/** Build n's shown file read back: the picture it names, which must be b<n> or one of its corrections, or why not. */
export function readShown(n: number, content: string): { ok: true; picture: string } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: 'it is not JSON' };
  }
  const picture =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>)['shown'] : undefined;
  if (typeof picture !== 'string') return { ok: false, reason: 'it names no shown picture' };
  const build = `b${String(n)}`;
  if (picture !== build && CRITIC_BUILD.exec(picture)?.[1] !== build)
    return { ok: false, reason: `its picture ${picture.slice(0, SHOWN)} is neither ${build} nor a correction of it` };
  return { ok: true, picture };
}

/** A record file's build number and picture name: "b3e2.json" gives 3 and b3e2. */
function pictureOfRecord(file: string): { readonly n: number; readonly picture: string } | undefined {
  const head = RECORD_FILE.exec(file);
  return head === null ? undefined : { n: Number(head[1]), picture: file.slice(0, -'.json'.length) };
}

/**
 * The shown picture of each build among `chosen` whose shown file the root lists (R37 (c) as amended 2026-12-07), by
 * build number: the files read at once; one that does not read or parse is logged `director.shown_unreadable` at warn
 * and left out — its build's lines then say as they did before the director noted it.
 */
async function shownPictures(
  context: Context,
  root: readonly ListedFile[],
  chosen: readonly ListedFile[],
): Promise<Map<number, string>> {
  const builds = new Set(chosen.flatMap((f) => pictureOfRecord(f.name)?.n ?? []));
  const files = root.filter((f) => builds.has(Number(SHOWN_FILE.exec(f.name)?.[1] ?? Number.NaN)));
  const reads = await Promise.all(files.map((file) => readRecord(context, file)));
  return new Map(
    files.flatMap((file, i): Array<[number, string]> => {
      const n = Number(SHOWN_FILE.exec(file.name)?.[1]);
      const read = reads[i] as RecordRead;
      const got = read.ok ? readShown(n, read.line) : read;
      if (got.ok) return [[n, got.picture]];
      context.log.warn('director.shown_unreadable', { file: file.name, reason: got.reason });
      return [];
    }),
  );
}

/** `chosen` with each build's shown picture moved to the head of its build's records, the rest in their order. */
function shownFirst(chosen: readonly ListedFile[], shown: ReadonlyMap<number, string>): ListedFile[] {
  const isShown = (f: ListedFile): boolean => {
    const p = pictureOfRecord(f.name);
    return p !== undefined && shown.get(p.n) === p.picture;
  };
  return chosen
    .map((file, i) => ({ file, i, n: pictureOfRecord(file.name)?.n ?? 0, first: isShown(file) ? 0 : 1 }))
    .sort((a, b) => b.n - a.n || a.first - b.first || a.i - b.i)
    .map((r) => r.file);
}

/** A record's shown mark: from its build's shown file when there is one; else a correction's `shown` and a build's
 * none, as the lines said before the director noted it. */
function shownMark(file: string, shown: ReadonlyMap<number, string>): ShownMark | undefined {
  const p = pictureOfRecord(file);
  const picture = p === undefined ? undefined : shown.get(p.n);
  if (p === undefined || picture === undefined) return undefined;
  return picture === p.picture ? 'shown' : 'not-shown';
}

/** A correction's build, `b<n>e` or `b<n>e<k>` for k from 2 to 5 (R37 (c) as amended 2026-12-07), and its own build
 * `b<n>`: matches "b2e" (b2), "b10e" and "b2e5"; rejects "b2", "b2ee" and "b2e6". Tester:
 * https://regex101.com/?regex=%5E(b%5Cd%2B)e%5B2-5%5D%3F%24&testString=b2e%0Ab10e%0Ab2e5%0Ab2%0Ab2ee%0Ab2e6 */
const CRITIC_BUILD = /^(b\d+)e[2-5]?$/;

/** An edit's source as a history line names it: a build by its name alone, an upload as `the uploaded image <file>`;
 * undefined for a source that is neither, which no edit of the director's has. */
function sourceWords(source: string): string | undefined {
  const ref = imageRef(source);
  if (ref === undefined) return undefined;
  return ref.kind === 'build' ? ref.name.slice(0, -'.png'.length) : `the uploaded image ${ref.name}`;
}

/**
 * A build's record, `name` its file at the channel root, as its history line (R23; R27 as amended after the studio's
 * first A26 run of 2026-11-05, where the real analyst copied an edit's source path as the build's IMAGE): builds by
 * name only, never a path or a pipeline, and how each was made in words — `b<n>: drawn from scratch — caption:
 * <prompt>` or `b<n>: made by editing <b<k>, or the uploaded image <file>> — instruction: <instruction>`, then
 * ` — the user asked: <request>` when the record holds the request that started it (R29); a critic's correction
 * `b<n>e: the critic's correction of b<n>, made by editing … — instruction: …`. Then, for a build the critic corrected
 * (R37 (c) as amended 2026-12-07, after the short review's R1-DESIGN-001), whether this is the picture the user was
 * shown: `shown` says ` — this is the picture the user was shown for b<n>`, `not-shown` says ` — not the picture the
 * user was shown for b<n>`, and none says nothing — a correction's `shown` by default, the one correction the loop
 * made before it went to five. Parsed strictly: JSON, an object, `command` generate or edit, the fields its command
 * writes, each a string with something in it, and an edit's source a build's image or an upload; anything else is why
 * it is left out.
 */
export function recordLine(name: string, content: string, shown?: ShownMark): RecordRead {
  const read = recordObject(content);
  if (!read.ok) return read;
  const { record, command } = read;
  const field = (key: string): string => fieldOf(record, key);
  const missing = RECORD_FIELDS[command].find((key) => field(key) === '');
  if (missing !== undefined) return { ok: false, reason: `it has no ${missing}` };
  const build = name.slice(0, -'.json'.length);
  const asked = field('request') === '' ? '' : ` — the user asked: ${field('request')}`;
  const own = CRITIC_BUILD.exec(build)?.[1];
  const mark = shown ?? (own === undefined ? 'none' : 'shown');
  const family = own ?? build;
  const shownWords: Record<ShownMark, string> = {
    shown: ` — this is the picture the user was shown for ${family}`,
    'not-shown': ` — not the picture the user was shown for ${family}`,
    none: '',
  };
  const said = shownWords[mark];
  if (command === 'generate')
    return {
      ok: true,
      line:
        own === undefined
          ? `${build}: drawn from scratch — caption: ${field('prompt')}${asked}${said}`
          : `${build}: the critic's correction of ${own}, drawn again from scratch — caption: ${field('prompt')}${said}`,
    };
  const source = sourceWords(field('source'));
  if (source === undefined) return { ok: false, reason: `its source ${field('source')} is no build's image or upload` };
  const made = `made by editing ${source} — instruction: ${field('instruction')}`;
  if (own === undefined) return { ok: true, line: `${build}: ${made}${asked}${said}` };
  return { ok: true, line: `${build}: the critic's correction of ${own}, ${made}${said}` };
}

/**
 * One page of a file, as read_file returns it (src/agent-sdk/file-tools.ts): `{content, size, next_offset?}`, or the
 * tool's `{error}` — a reason, which leaves the record out. Anything else is not the SDK's, and throws (PRINCIPLES §9).
 */
function readPage(content: string): { content: string; size: number; next?: number } | { error: string } {
  let page: { content?: unknown; size?: unknown; next_offset?: unknown; error?: unknown };
  try {
    page = JSON.parse(content) as typeof page;
  } catch {
    throw new Error(`read_file answered no JSON: ${content.slice(0, SHOWN)}`);
  }
  if (typeof page.error === 'string') return { error: page.error };
  if (typeof page.content !== 'string' || typeof page.size !== 'number')
    throw new Error(`read_file answered no page: ${content.slice(0, SHOWN)}`);
  return {
    content: page.content,
    size: page.size,
    ...(typeof page.next_offset === 'number' ? { next: page.next_offset } : {}),
  };
}

/** A record's whole text, its pages followed to the end from `offset`, or why it is left out: refused, or a page that
 * does not move the offset on (which would be read for ever). Its size is the listing's, checked before any read. */
async function recordText(context: Context, path: string, offset = 0, sofar = ''): Promise<RecordRead> {
  const page = readPage(await tool(context, 'read_file', offset === 0 ? { path } : { path, offset }));
  if ('error' in page) return { ok: false, reason: `read_file refused it: ${page.error}` };
  const text = sofar + page.content;
  if (page.next === undefined) return { ok: true, line: text };
  if (page.next <= offset)
    return { ok: false, reason: `its read stopped at byte ${String(offset)} of ${String(page.size)}` };
  return recordText(context, path, page.next, text);
}

/** A record's text, or why it is left out: over RECORD_MAX_BYTES by the listing's size, with no read; else read. */
function readRecord(context: Context, file: ListedFile): Promise<RecordRead> {
  if (file.size > RECORD_MAX_BYTES)
    return Promise.resolve({
      ok: false,
      reason: `it is ${String(file.size)} bytes, over ${String(RECORD_MAX_BYTES)}`,
    });
  return recordText(context, `/channel/${file.name}`);
}

/**
 * The channel's builds as history lines (R23), newest first, from the root's files — the newest eight and each build
 * `message` names: the records read at once, then
 * each parsed in order; one that does not parse is logged `director.record_unreadable` at warn and left out, never the
 * build's failure — the history is the analyst's help, not the build's input.
 */
async function history(context: Context, root: readonly ListedFile[], message: string): Promise<string[]> {
  const chosen = historyFiles(root, namedBuilds(message));
  const shown = await shownPictures(context, root, chosen);
  const files = shownFirst(chosen, shown);
  const reads = await Promise.all(files.map((file) => readRecord(context, file)));
  return files.flatMap((file, i) => {
    const read = reads[i] as RecordRead;
    const parsed = read.ok ? recordLine(file.name, read.line, shownMark(file.name, shown)) : read;
    if (parsed.ok) return [parsed.line];
    context.log.warn('director.record_unreadable', { file: file.name, reason: parsed.reason });
    return [];
  });
}

/** An upload's folder at the channel root (src/shared/files.ts, agent-files R9: `upload-<16 hex>`). Matches
 * "upload-0123456789abcdef"; rejects "upload-0123" and "upload-0123456789ABCDEF". Tester:
 * https://regex101.com/?regex=%5Eupload-%5B0-9a-f%5D%7B16%7D%24&testString=upload-0123456789abcdef%0Aupload-0123%0Aupload-0123456789ABCDEF */
const UPLOAD_FOLDER = /^upload-[0-9a-f]{16}$/;

/** An image an edit reads (R10, R13): PNG or JPEG, by extension, any case. Matches "a.PNG" and "b.jpeg"; rejects
 * "c.gif". Tester: https://regex101.com/?regex=%5C.(%3F%3Apng%7Cjpe%3Fg)%24&testString=a.PNG%0Ab.jpeg%0Ac.gif&flags=i */
const IMAGE_FILE = /\.(?:png|jpe?g)$/i;

/**
 * The channel's uploaded images (R27): each upload folder at the root listed at once, then its PNG and JPEG files, in
 * the listings' order, each by its `/channel` path.
 */
async function uploadImages(context: Context, root: readonly ListedFile[]): Promise<string[]> {
  const folders = root.filter((f) => f.type === 'dir' && UPLOAD_FOLDER.test(f.name));
  const listed = await Promise.all(folders.map((f) => listFolder(context, `/channel/${f.name}`)));
  return folders.flatMap((folder, i) =>
    (listed[i] ?? [])
      .filter((f) => f.type === 'file' && IMAGE_FILE.test(f.name))
      .map((f) => `/channel/${folder.name}/${f.name}`),
  );
}

/**
 * The build number: one past the highest n any file a build writes holds at the channel root, 1 on a channel with none
 * (R5: a host call writes into a fresh folder and the write-back overwrites the channel's file, so not overwriting an
 * earlier build is the director's guard). A deleted build's number is never taken again, so the highest number is the
 * newest build, as R23's history reads it. *(Until the code review of R23, 2026-11-05, the first free number was
 * taken: after a deletion the newest build had a low number, and the history put it last or cut it.)* The listing is
 * paged: followed to its end.
 */
async function nextBuild(context: Context): Promise<number> {
  const taken = (await channelFiles(context))
    .map((file) => BUILD_FILE.exec(file.name)?.[1])
    .filter((n) => n !== undefined)
    .map(Number);
  return Math.max(0, ...taken) + 1;
}

/** A model's leading dashes and the space after them: matches "-- " in "-- rf"; rejects "rf". Tester:
 * https://regex101.com/?regex=%5E-%2B%5Cs*&testString=--%20rf%0Arf */
const LEADING_DASHES = /^-+\s*/;

/** A command's string argument from model text: trimmed, any leading `-` dropped (R5's pattern refuses one, so a
 * value never reads as an option), cut to 2,000 characters. Empty when nothing is left. */
export function commandText(text: string): string {
  return text.trim().replace(LEADING_DASHES, '').slice(0, TEXT_MAX).trim();
}

/** The image's shapes, generate's `aspect` values (modules/image_generation/module.json). */
type Aspect = 'square' | 'portrait' | 'landscape';
const ASPECTS: readonly string[] = ['square', 'portrait', 'landscape'];

/** The writer's answer: it opens with `SHAPE: <aspect>`, the shape the request asked for, then the caption. The shape
 * is the writer's judgment, as the caption is (R7); the script only reads it. A hard-coded square drew a hero asked
 * for as "about three times wider than tall" square (2026-11-04). Read as tolerantly as the critic's words are: any
 * case, the key or shape in Markdown emphasis or a code span (`**SHAPE:** landscape`, `` `SHAPE: square` ``), a full
 * stop after the shape, and the caption on the next line or on the same one. A shape not one of the three, or one
 * past the answer's start, is no shape line (the code review of 0ac3f179, R1-DESIGN-001: an exact line refused all
 * of these). Matches "**SHAPE:** landscape." and "SHAPE: square A mug"; rejects "SHAPE: wide". Tester:
 * https://regex101.com/?regex=%5E%5Cs*%5B*_%60%5D*SHAPE%5B*_%60%5D*%5Cs*%3A%5B*_%60%5Cs%5D*(square%7Cportrait%7Clandscape)%5Cb%5B*_%60.%5D*(%3F%3D%5Cs%7C%24)&testString=**SHAPE%3A**%20landscape.%0ASHAPE%3A%20square%20A%20mug%0ASHAPE%3A%20wide&flags=im */
const SHAPED = /^\s*[*_`]*SHAPE[*_`]*\s*:[*_`\s]*(square|portrait|landscape)\b[*_`.]*(?=\s|$)/i;

/** The writer's shape and the rest of its answer, the caption, or undefined when the answer opens with no shape. */
export function shapedCaption(answer: string): { readonly aspect: Aspect; readonly caption: string } | undefined {
  const head = SHAPED.exec(answer);
  if (head === null) return undefined;
  return { aspect: (head[1] ?? '').toLowerCase() as Aspect, caption: answer.slice(head[0].length) };
}

/** The writer's quality word (image-generation R12): how far from the default rung the user asked to go. */
export type Quality = 'default' | 'faster' | 'higher' | 'highest';

/** A `QUALITY:` key at the answer's start, read as tolerantly as `SHAPE:` is (any case, emphasis, a code span).
 * Matches "QUALITY: higher" and "**Quality:** faster"; rejects "QUALITY higher" (no colon). Tester:
 * https://regex101.com/?regex=%5E%5Cs*%5B*_%60%5D*QUALITY%5B*_%60%5D*%5Cs*%3A&testString=QUALITY%3A%20higher%0A**Quality%3A**%20faster%0AQUALITY%20higher&flags=i */
const QUALITY_KEY = /^\s*[*_`]*QUALITY[*_`]*\s*:/i;
/** Its word, then emphasis or a full stop, then a space or the end. Matches " higher" and " **Highest**."; rejects
 * " high". Tester:
 * https://regex101.com/?regex=%5E%5B*_%60%5Cs%5D*(default%7Cfaster%7Chigher%7Chighest)%5Cb%5B*_%60.%5D*(%3F%3D%5Cs%7C%24)&testString=%20higher%0A%20**Highest**.%0A%20high&flags=i */
const QUALITY_WORD = /^[*_`\s]*(default|faster|higher|highest)\b[*_`.]*(?=\s|$)/i;

/**
 * The writer's `QUALITY:` line (R12) and the rest of its answer. No such line is `default`, not stated, the answer
 * left whole; a `QUALITY:` line whose word is not one of the four is not stated either, and its line is dropped, so
 * it is never drawn into the caption or the instruction.
 */
export function qualityOf(answer: string): {
  readonly quality: Quality;
  readonly stated: boolean;
  readonly rest: string;
} {
  const key = QUALITY_KEY.exec(answer);
  if (key === null) return { quality: 'default', stated: false, rest: answer };
  const after = answer.slice(key[0].length);
  const word = QUALITY_WORD.exec(after);
  if (word === null) {
    const end = after.indexOf('\n');
    return { quality: 'default', stated: false, rest: end === -1 ? '' : after.slice(end) };
  }
  return { quality: (word[1] ?? '').toLowerCase() as Quality, stated: true, rest: after.slice(word[0].length) };
}

/** The writer's answer to a `caption` consult: the shape, the quality (before or after the shape line) and the
 * caption; undefined when it opens with no shape. */
export function captionHeader(
  answer: string,
):
  | { readonly aspect: Aspect; readonly quality: Quality; readonly stated: boolean; readonly caption: string }
  | undefined {
  const before = qualityOf(answer);
  const shaped = shapedCaption(before.rest);
  if (shaped === undefined) return undefined;
  const after = before.stated ? { ...before, rest: shaped.caption } : qualityOf(shaped.caption);
  return { aspect: shaped.aspect, quality: after.quality, stated: after.stated, caption: after.rest };
}

/** A build's image named in the message as a whole lowercase word: `b<n>`, `b<n>e`, `b<n>e<k>` (k 2 to 5), each perhaps
 * with `.png` (R13), a sentence's full stop after it allowed. Matches "b1.png" in "In b1.png, make it red", "b2e" in
 * "edit b2e." and "b2e3"; rejects "ab1", "b1x", "B1", "b2e6" and "b1.jpg". Tester:
 * https://regex101.com/?regex=%28%3F%3C%21%5Cw%29b%28%5Cd%2B%29%28e%5B2-5%5D%3F%7C%29%28%3F%3A%5C.png%29%3F%28%3F%21%5Cw%7C%5C.%5BA-Za-z0-9%5D%29&testString=In%20b1.png%2C%20make%20it%20red%0Aedit%20b2e.%0Ab2e3%0Aab1%20b1x%20b2e6%20b1.jpg&flags=g */
const NAMED_IMAGE = /(?<!\w)b(\d+)(e[2-5]?|)(?:\.png)?(?!\w|\.[A-Za-z0-9])/g;

/** The channel-root files the message names as build images, in the text's order (R13): `b1` and `b1.png` are both
 * `b1.png`. */
export function namedImages(text: string): string[] {
  return [...text.matchAll(NAMED_IMAGE)].map((m) => `b${m[1] ?? ''}${m[2] ?? ''}.png`);
}

/** What a user's message asks for by R13's rule: a generate, an edit of the image at `path`, or two images attached.
 * Retired as the decision by R28 (the analyst's case decides); kept for the checks before the analyst's consult. */
export type Request =
  { readonly kind: 'generate' } | { readonly kind: 'edit'; readonly path: string } | { readonly kind: 'two_images' };

/**
 * A user message's request by R13's rule: one PNG or JPEG attachment is an edit of it; two or more are refused; else
 * the first build image the text names that `root` (the channel root's names) holds is an edit of it; else a generate.
 */
export function editRequest(text: string, attachments: readonly Attachment[], root: ReadonlySet<string>): Request {
  const images = attachments.filter((a) => IMAGE_FILE.test(a.path));
  if (images.length > 1) return { kind: 'two_images' };
  const [attached] = images;
  if (attached !== undefined) return { kind: 'edit', path: attached.path };
  const named = namedImages(text).find((name) => root.has(name));
  return named === undefined ? { kind: 'generate' } : { kind: 'edit', path: `/channel/${named}` };
}

/** A regular expression's special characters, each escaped by a backslash: matches "." in "a.b"; rejects "-" and
 * letters. Tester: https://regex101.com/?regex=%5B.*%2B%3F%5E%24%7B%7D()%7C%5B%5C%5D%5C%5C%5D&testString=a.b%0Az-image&flags=g */
const SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * `value` named in `text` as a whole word, any case: its index, or -1. A longer id is not its prefix's word: for
 * "z-image", "use z-image." matches and "use z-image-turbo" does not. The pattern built for "z-image", Tester:
 * https://regex101.com/?regex=(%3F%3C!%5BA-Za-z0-9_.-%5D)z-image(%3F!%5BA-Za-z0-9_-%5D%7C%5C.%5BA-Za-z0-9%5D)&testString=use%20z-image.%0Ause%20z-image-turbo&flags=i
 */
function wordAt(text: string, value: string): number {
  const escaped = value.replace(SPECIAL, '\\$&');
  // `value` between no id character before and none (or a full stop then one) after: for "z-image", matches
  // "use z-image." and rejects "use z-image-turbo". Tester:
  // https://regex101.com/?regex=(%3F%3C!%5BA-Za-z0-9_.-%5D)z-image(%3F!%5BA-Za-z0-9_-%5D%7C%5C.%5BA-Za-z0-9%5D)&testString=use%20z-image.%0Ause%20z-image-turbo&flags=i
  return new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'i').exec(text)?.index ?? -1;
}

/** The first of `rungs` the message names as a whole word, in the text's order, or undefined. */
function namedRung(rungs: readonly Rung[], message: string): string | undefined {
  return rungs
    .map((r) => ({ value: r.value, at: wordAt(message, r.value) }))
    .filter((r) => r.at !== -1)
    .sort((a, b) => a.at - b.at)[0]?.value;
}

/**
 * A rung of the other command's ladder the message names (R24): the first in the text that `own` does not hold too —
 * an id on both ladders is `own`'s, which its own rule takes. Undefined when it names none.
 */
export function otherRung(own: OfferedLadder, other: OfferedLadder, message: string): string | undefined {
  const mine = new Set(own.rungs.map((r) => r.value));
  return namedRung(
    other.rungs.filter((r) => !mine.has(r.value)),
    message,
  );
}

/** The ladder's default rung's rank. The daemon's parse makes the default one of the rungs (R2). */
function defaultRank(ladder: OfferedLadder): number {
  const rank = ladder.rungs.findIndex((r) => r.value === ladder.default);
  if (rank === -1) throw new Error(`the ladder's default ${ladder.default} is none of its rungs`);
  return rank;
}

/**
 * The rung a build aims at (R14): a ladder id the message names wins (the first in the text); else the quality from
 * the default — `higher` one rank above it, `highest` the top, `faster` the highest-ranked rung faster than the
 * default by the studio's benchmark (none: the default, and `noFaster`). The benchmark only compares the rungs, whose
 * relative speed carries from one Apple Silicon host to another; it is never this host's time (R26).
 */
export function targetOf(
  ladder: OfferedLadder,
  message: string,
  quality: Quality,
): { readonly target: string; readonly noFaster: boolean } {
  const named = namedRung(ladder.rungs, message);
  if (named !== undefined) return { target: named, noFaster: false };
  const rank = defaultRank(ladder);
  const top = ladder.rungs.length - 1;
  const at = (i: number): string => (ladder.rungs[i] as Rung).value;
  if (quality === 'higher') return { target: at(Math.min(rank + 1, top)), noFaster: false };
  if (quality === 'highest') return { target: at(top), noFaster: false };
  if (quality === 'faster') {
    const benchmark = (ladder.rungs[rank] as Rung).benchmarkSeconds;
    const faster = ladder.rungs.filter((r) => r.benchmarkSeconds < benchmark).at(-1);
    return faster === undefined
      ? { target: ladder.default, noFaster: true }
      : { target: faster.value, noFaster: false };
  }
  return { target: ladder.default, noFaster: false };
}

/**
 * The rung a build aims at, a redo's included (R29): R14's target when the message names a rung or the writer's
 * quality is not `default`; else, for a redo whose base ran on a rung of this ladder, that rung, so the change is the
 * only difference; else R14's.
 */
function buildTarget(ladder: OfferedLadder, message: string, quality: Quality, base: string | undefined): string {
  const aimed = targetOf(ladder, message, quality).target;
  if (base === undefined || quality !== 'default' || namedRung(ladder.rungs, message) !== undefined) return aimed;
  return base;
}

/** The fitting rungs, each with its rank, that are not in `tried`. */
const openRungs = (ladder: OfferedLadder, tried: ReadonlySet<string>): { readonly rung: Rung; readonly i: number }[] =>
  ladder.rungs.map((rung, i) => ({ rung, i })).filter(({ rung }) => rung.fits && !tried.has(rung.value));

/**
 * The rung to run for `target` (R14): of the rungs that fit and are not in `tried`, the highest-ranked at or below the
 * target, else the lowest-ranked above it; undefined when none is left.
 */
export function chooseRung(ladder: OfferedLadder, target: string, tried: ReadonlySet<string>): Rung | undefined {
  const rank = ladder.rungs.findIndex((r) => r.value === target);
  const open = openRungs(ladder, tried);
  return (open.filter(({ i }) => i <= rank).at(-1) ?? open.find(({ i }) => i > rank))?.rung;
}

/**
 * The rung a redo on another model runs (R32): of the rungs that fit, are not `from` (the pipeline the base ran on) and
 * are not in `tried`, the nearest by rank to `from`'s — the default's when the ladder no longer holds `from` — and of
 * two as near, the lower-ranked, as R14 prefers a rung at or below its target: the faster and smaller of the two, so
 * the switch costs the least it can. Undefined when no other rung fits.
 */
export function switchedRung(ladder: OfferedLadder, from: string, tried: ReadonlySet<string>): Rung | undefined {
  const at = ladder.rungs.findIndex((r) => r.value === from);
  const anchor = at === -1 ? defaultRank(ladder) : at;
  const open = openRungs(ladder, new Set([...tried, from]));
  const distance = (i: number): number => Math.abs(i - anchor);
  return open.reduce<(typeof open)[number] | undefined>(
    (best, r) => (best === undefined || distance(r.i) < distance(best.i) ? r : best),
    undefined,
  )?.rung;
}

/** How a build picks its rung, given the rungs refused so far (R14, R32). */
type RungPick = (tried: ReadonlySet<string>) => Rung | undefined;

/**
 * What a build aims at (R14, R29, R32): its target and how each try picks a rung; and for a redo on another model, the
 * pipeline its base ran on, which no try picks. A ladder id the message names wins, as R14 says, even the base's own;
 * else a redo on another model picks, past `from`, the rung nearest it (switchedRung) when the quality is the default,
 * or one of the rungs better or faster than it for the quality word (rungsBeyond), R14's when the ladder no longer holds
 * `from`; its target is the first pick, undefined when none fits. Anything else aims as buildTarget says.
 */
export interface Aim {
  readonly target: string | undefined;
  readonly pick: RungPick;
  readonly from?: string;
}

/**
 * The fitting rungs a redo on another model may run on when its quality word compares it with its base's
 * (docs/plans/archive/image-team-decides.md R13, amending R36): those above the base's rung for `higher` and `highest`, those
 * faster than it for `faster`, in rank order. Undefined when the word compares nothing — the default quality, or a base
 * whose rung the ladder no longer holds — which keeps its own rule (aimOf).
 */
function rungsBeyond(ladder: OfferedLadder, quality: Quality, from: string): readonly Rung[] | undefined {
  const at = ladder.rungs.findIndex((r) => r.value === from);
  const base = ladder.rungs[at];
  if (quality === 'default' || base === undefined) return undefined;
  return ladder.rungs.filter(
    (r, i) => r.fits && (quality === 'faster' ? r.benchmarkSeconds < base.benchmarkSeconds : i > at),
  );
}

/** A build's aim (Aim), from its ladder, the message, the writer's quality and a redo's base. */
export function aimOf(ladder: OfferedLadder, message: string, quality: Quality, redo: Redo | undefined): Aim {
  const from = redo?.from;
  if (from === undefined || namedRung(ladder.rungs, message) !== undefined) {
    const target = buildTarget(ladder, message, quality, redo?.pipeline);
    return { target, pick: (tried) => chooseRung(ladder, target, tried) };
  }
  const beyond = rungsBeyond(ladder, quality, from);
  if (beyond !== undefined) {
    // `higher` the next above its base's rung, `highest` and `faster` the highest-ranked; a refused call steps among them.
    const target = (quality === 'higher' ? beyond[0] : beyond.at(-1))?.value;
    if (target === undefined) return { target, pick: () => undefined, from };
    return { target, pick: (tried) => chooseRung({ ...ladder, rungs: beyond }, target, tried), from };
  }
  const aimed = targetOf(ladder, message, quality).target;
  const pick: RungPick =
    quality === 'default' ? (tried) => switchedRung(ladder, from, tried) : (tried) => chooseRung(ladder, aimed, tried);
  return { target: pick(new Set())?.value, pick, from };
}

/** A rung the module-call route refused, and why (R5, R6). */
interface Refusal {
  readonly value: string;
  readonly reason: string;
}

/** A laddered call's outcome: the rung that ran and its content, or none left; and every rung refused on the way. */
interface Laddered {
  readonly ran?: { readonly rung: Rung; readonly content: string };
  readonly refused: readonly Refusal[];
}

/**
 * Runs `name` on the rung `pick` chooses, stepping down past each rung refused `insufficient_resources` or
 * `module_unavailable` by the same rule over the rungs not yet tried, at most once per rung (R14).
 */
async function runLaddered(
  context: Context,
  name: string,
  ladder: OfferedLadder,
  pick: RungPick,
  args: Record<string, unknown>,
  refused: readonly Refusal[] = [],
): Promise<Laddered> {
  const rung = pick(new Set(refused.map((r) => r.value)));
  if (rung === undefined) return { refused };
  const content = await tool(context, name, { ...args, [ladder.argument]: rung.value });
  const reason = stepDownReason(content);
  if (reason === undefined) return { ran: { rung, content }, refused };
  context.log.warn('artist.rung_refused', { tool: name, pipeline: rung.value, reason });
  return runLaddered(context, name, ladder, pick, args, [...refused, { value: rung.value, reason }]);
}

/** Why a laddered call ran nothing: no rung fits, or each that did was refused. */
function noRungLeft(command: string, ladder: Pick<OfferedLadder, 'budgetGiB'>, refused: readonly Refusal[]): string {
  const why = refused.map((r) => `${r.value} ${r.reason}`).join(', ');
  return refused.length === 0
    ? `no ${command} pipeline fits this machine (${String(ladder.budgetGiB)} GiB for it)`
    : `no ${command} pipeline is left to run (refused: ${why})`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The analyst (R27, R28): its consult, its answer and the checks of the answer against the channel.

/** The analyst's five cases (R28), in the plan's order. */
const CASES = ['new', 'edit-build', 'edit-upload', 'redo-generate', 'redo-edit'] as const;
type Case = (typeof CASES)[number];
const isCase = (value: string): value is Case => (CASES as readonly string[]).includes(value);

/**
 * The analyst's reading of a request (R28): its case and that case's parameters — an edit's IMAGE, a redo's BASE, and
 * the CHANGE for every case but new. Read from its answer, the values are as it wrote them; checked against the
 * channel (`checkedAnalysis`), an IMAGE is its `/channel` path and a BASE its build's name.
 */
export type Analysis = (
  | { readonly case: 'new' }
  | { readonly case: 'edit-build' | 'edit-upload'; readonly image: string; readonly change: string }
  | {
      readonly case: 'redo-generate' | 'redo-edit';
      readonly base: string;
      readonly change: string;
      /** `other` when the user asked for the base's job on another model or pipeline, naming none (R32). */
      readonly model?: 'other';
    }
) & {
  /** Each thing the user asked for, one line each, its placement words the request's own (R28 as amended 2026-12-07,
   * the owner's "Analyst: lists each thing you asked for on its own line"): an edit's changes, a new picture's hard
   * constraints. Present only when the analyst listed one or more; carried verbatim to the writer and the critic. */
  readonly items?: readonly string[];
};

/** The most items the analyst lists (its answerSchema's `item_1` to `item_5`). */
const ITEMS_MAX = 5;

/** The analyst's answer's lines' keys (R28, R32), an item's `ITEM <k>`. */
type Key = 'CASE' | 'IMAGE' | 'BASE' | 'CHANGE' | 'MODEL' | `ITEM ${string}`;

/** The lines each case takes beside CASE (R28); MODEL, which a redo may carry (R32), is read by modelOf. */
const CASE_KEYS: Readonly<Record<Case, readonly Key[]>> = {
  new: [],
  'edit-build': ['IMAGE', 'CHANGE'],
  'edit-upload': ['IMAGE', 'CHANGE'],
  'redo-generate': ['BASE', 'CHANGE'],
  'redo-edit': ['BASE', 'CHANGE'],
};

/** An answer line's key, read as tolerantly as the writer's `SHAPE:` (any case, Markdown emphasis or a code span), an
 * item's number captured: `ITEM_2` as the answerSchema's field writes it, or `ITEM 2`. Matches "CASE: new",
 * "**Image:** /channel/b1.png", "Model: other", "ITEM_2: x" and "item 10: x"; rejects "CASES: new" and "ITEMS: x".
 * Tester:
 * https://regex101.com/?regex=%5E%5B%2A_%60%5D%2A%28case%7Cimage%7Cbase%7Cchange%7Cmodel%7Citem%5B%20_%5D%3F%28%5Cd%7B1%2C2%7D%29%29%5B%2A_%60%5D%2A%5Cs%2A%3A&testString=CASE%3A%20new%0A%2A%2AImage%3A%2A%2A%20%2Fchannel%2Fb1.png%0AModel%3A%20other%0AITEM_2%3A%20x%0Aitem%2010%3A%20x%0ACASES%3A%20new%0AITEMS%3A%20x&flags=i */
const ANALYSIS_KEY = /^[*_`]*(case|image|base|change|model|item[ _]?(\d{1,2}))[*_`]*\s*:/i;

/** The analyst's reasoning lines (R33, R34: its `REASON` and the `FACT_…` fields before it), read as tolerantly as the
 * keys: the director ignores them, so they reach neither the writer, nor the critic, nor the reply. Matches
 * "REASON: step 2 fits", "**Reason:** x" and "FACT_NEWEST_PICTURE: b1"; rejects "REASONS: x", "Reasoning: x" and
 * "FACT: x". Tester:
 * https://regex101.com/?regex=%5E%5B*_%60%5D*(%3F%3Areason%7Cfact(%3F%3A_%5Ba-z%5D%2B)%2B)%5B*_%60%5D*%5Cs*%3A&testString=REASON%3A%20step%202%20fits%0A**Reason%3A**%20x%0AFACT_NEWEST_PICTURE%3A%20b1%0AREASONS%3A%20x%0AReasoning%3A%20x%0AFACT%3A%20x&flags=i */
const REASON_LINE = /^[*_`]*(?:reason|fact(?:_[a-z]+)+)[*_`]*\s*:/i;

/** A Markdown code fence's own line, which an answer wrapped in one carries around its lines. Matches "```" and
 * "```text"; rejects "``` x". Tester:
 * https://regex101.com/?regex=%5E%60%60%60%5Ba-z%5D*%24&testString=%60%60%60%0A%60%60%60text%0A%60%60%60%20x&flags=i */
const FENCE = /^```[a-z]*$/i;

/** The characters Markdown emphasis and a code span put around a value. */
const EMPHASIS = new Set(['*', '_', '`']);

/** A string's UTF-16 code units, each a string: the marks the director trims are ASCII, so a cut between two of them
 * never splits a character. */
const codeUnits = (text: string): string[] => Array.from({ length: text.length }, (_, i) => text.charAt(i));

/** `value` with the emphasis around it taken off its ends: its leading marks, and with `both`, its trailing ones. */
function unwrapped(value: string, both: boolean): string {
  const units = codeUnits(value);
  const start = units.findIndex((c) => !EMPHASIS.has(c));
  if (start === -1) return '';
  const end = both ? units.findLastIndex((c) => !EMPHASIS.has(c)) + 1 : value.length;
  return value.slice(start, end).trim();
}

/** What reading the analyst's answer gave (R28): its analysis, or what is wrong with it, said to the user. */
export type AnalysisRead =
  { readonly ok: true; readonly analysis: Analysis } | { readonly ok: false; readonly why: string };

const refusedRead = (why: string): AnalysisRead => ({ ok: false, why });

/** The answer's lines by key: each non-blank line that is neither a code fence nor a reasoning line (R33, R34), its value as
 * one line — or the first line that is no key's, or a key given twice. */
function answerLines(
  answer: string,
): { readonly ok: true; readonly values: ReadonlyMap<Key, string> } | { readonly ok: false; readonly why: string } {
  const lines = answer
    .split('\n')
    .map((raw) => raw.trim())
    .filter((line) => line !== '' && !FENCE.test(line) && !REASON_LINE.test(line));
  const keyed = lines.map((line) => ({ line, key: ANALYSIS_KEY.exec(line) }));
  const stray = keyed.find((k) => k.key === null);
  if (stray !== undefined)
    return {
      ok: false,
      why: `the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: ${stray.line.slice(0, SHOWN)}`,
    };
  const entries = keyed.map(({ line, key }) => {
    const head = key as RegExpExecArray;
    const name: Key =
      head[2] === undefined ? ((head[1] ?? '').toUpperCase() as Key) : `ITEM ${String(Number(head[2]))}`;
    // CHANGE and an item are free text, whose last character may be a mark of its own.
    const free = name === 'CHANGE' || name.startsWith('ITEM');
    return { name, value: oneLine(unwrapped(line.slice(head[0].length), !free)) };
  });
  const twice = entries.find((e, i) => entries.findIndex((o) => o.name === e.name) !== i);
  if (twice !== undefined) return { ok: false, why: `the analyst's answer has more than one ${twice.name} line` };
  return { ok: true, values: new Map(entries.map((e) => [e.name, e.value])) };
}

/** What is wrong with a case's IMAGE, BASE or CHANGE line (R28): missing when the case takes it, there when it does
 * not, or empty; undefined when it is as the case needs. */
function keyProblem(kase: Case, key: Exclude<Key, 'CASE' | 'MODEL'>, value: string | undefined): string | undefined {
  const takes = CASE_KEYS[kase].includes(key);
  if (takes && value === undefined) return `the analyst's answer has no ${key} line, which ${kase} needs`;
  // The real analyst (qwen3-8b, the studio's A26 run of 2026-11-05) writes a CHANGE line for a new picture against its
  // prompt — "CHANGE: a lighthouse on a cliff at night" — and a new picture is drawn from the message alone, so the line
  // says nothing the build reads: it is allowed and left unread, where an IMAGE or BASE line would name an image.
  if (kase === 'new' && key === 'CHANGE') return undefined;
  // So is an IMAGE line on a redo (its third run, thinking: "IMAGE: b3" beside "BASE: b3" for "redo b3 but with the
  // lamp dimmer"): BASE decides the redo, and its image is its base's record's.
  if ((kase === 'redo-generate' || kase === 'redo-edit') && key === 'IMAGE') return undefined;
  if (!takes && value !== undefined) return `the analyst's answer has a ${key} line, which ${kase} does not take`;
  return value === '' ? `the analyst's ${key} line is empty` : undefined;
}

/** The redo cases, the two that take a MODEL line (R32). */
const isRedo = (kase: Case): kase is 'redo-generate' | 'redo-edit' => kase === 'redo-generate' || kase === 'redo-edit';

/**
 * A MODEL line read (R32): `other` asks for another model; `none` is no line; any other value is what is wrong. A
 * line on a case that is no redo is left unread, as a CHANGE line on a new picture is: there is no earlier build whose
 * model another could differ from, so it says nothing the build reads.
 */
function modelOf(
  kase: Case,
  value: string | undefined,
): { readonly ok: true; readonly other: boolean } | { readonly ok: false; readonly why: string } {
  if (value === undefined || !isRedo(kase)) return { ok: true, other: false };
  const word = value.toLowerCase();
  if (word === 'other' || word === 'none') return { ok: true, other: word === 'other' };
  return { ok: false, why: `the analyst's MODEL line, ${value}, is neither other nor none` };
}

/**
 * The analyst's items (R28 as amended 2026-12-07): its ITEM lines in their numbers' order, numbered on from 1 — each
 * with something in it and a number from 1 to ITEMS_MAX — or what is wrong.
 */
function itemsOf(
  values: ReadonlyMap<Key, string>,
): { readonly ok: true; readonly items: readonly string[] } | { readonly ok: false; readonly why: string } {
  const given = [...values]
    .filter(([key]) => key.startsWith('ITEM '))
    .map(([key, value]) => ({ k: Number(key.slice('ITEM '.length)), value }))
    .sort((a, b) => a.k - b.k);
  const outside = given.find((g) => g.k < 1 || g.k > ITEMS_MAX);
  if (outside !== undefined)
    return { ok: false, why: `the analyst's ITEM ${String(outside.k)} line is not numbered 1 to ${String(ITEMS_MAX)}` };
  const empty = given.find((g) => g.value === '');
  if (empty !== undefined) return { ok: false, why: `the analyst's ITEM ${String(empty.k)} line is empty` };
  return { ok: true, items: given.map((g) => g.value) };
}

/** An analysis with its items, when there are any. */
const withItems = <T extends object>(
  analysis: T,
  items: readonly string[],
): T & { readonly items?: readonly string[] } => (items.length === 0 ? analysis : { ...analysis, items });

/**
 * The analyst's answer read strictly (R28): exactly the lines its case takes — `CASE:` one of the five; `IMAGE:` for
 * edit-build and edit-upload, and on a redo allowed and left unread; `BASE:` for redo-generate and redo-edit; `CHANGE:`
 * for all but new, where one is allowed and left unread; `MODEL:` (R32), `other` or `none`, on a redo, and on any
 * other case allowed and left unread — each once, each with something in it, and no other line (blank lines, a code
 * fence's own lines and the reasoning lines, R33 and R34, which are ignored, aside). The key is read in any case, in emphasis or a
 * code span; CASE's and MODEL's values in any case. Anything else is what is wrong, naming the line and the value.
 */
export function analysisOf(answer: string): AnalysisRead {
  const lines = answerLines(answer);
  if (!lines.ok) return lines;
  const { values } = lines;
  const given = values.get('CASE');
  if (given === undefined) return refusedRead("the analyst's answer has no CASE line");
  if (given === '') return refusedRead("the analyst's CASE line is empty");
  const kase = given.toLowerCase();
  if (!isCase(kase)) return refusedRead(`the analyst's CASE line, ${given}, is none of ${CASES.join(', ')}`);
  const problem = (['IMAGE', 'BASE', 'CHANGE'] as const)
    .map((key) => keyProblem(kase, key, values.get(key)))
    .find((p) => p !== undefined);
  if (problem !== undefined) return refusedRead(problem);
  const model = modelOf(kase, values.get('MODEL'));
  if (!model.ok) return refusedRead(model.why);
  const listed = itemsOf(values);
  if (!listed.ok) return refusedRead(listed.why);
  const { items } = listed;
  const change = values.get('CHANGE') ?? '';
  if (kase === 'new') return { ok: true, analysis: withItems({ case: kase }, items) };
  if (kase === 'edit-build' || kase === 'edit-upload')
    return { ok: true, analysis: withItems({ case: kase, image: values.get('IMAGE') ?? '', change }, items) };
  const base = values.get('BASE') ?? '';
  return {
    ok: true,
    analysis: withItems({ case: kase, base, change, ...(model.other ? { model: 'other' as const } : {}) }, items),
  };
}

/** The analysis as R28's lines, in R28's order: CASE, then IMAGE or BASE, then CHANGE, then a redo's `MODEL: other`
 * when it asks for another model (R32), then each item as `ITEM <k>: <text>`, verbatim (R28 as amended 2026-12-07). */
export function analysisLines(analysis: Analysis): string[] {
  const items = (analysis.items ?? []).map((item, i) => `ITEM ${String(i + 1)}: ${item}`);
  if (analysis.case === 'new') return [`CASE: ${analysis.case}`, ...items];
  const param = 'image' in analysis ? `IMAGE: ${analysis.image}` : `BASE: ${analysis.base}`;
  const model = 'model' in analysis && analysis.model === 'other' ? ['MODEL: other'] : [];
  return [`CASE: ${analysis.case}`, param, `CHANGE: ${analysis.change}`, ...model, ...items];
}

/** The history block's header (R23), the line before one line per build. */
const HISTORY_HEADER = "History, the channel's builds, newest first:";
/** The analyst's consult's other headers (R27): the uploads block's, and each attachment's line's. */
const UPLOADS_HEADER = 'Uploaded images in this channel:';
const ATTACHED_HEADER = 'Attached to this message:';
/** The line before the message in the analyst's consult, which ends it. */
const CLASSIFY = 'Classify this request: ';
/** What opens the words after an attachment's path on its line. */
const ATTACHED_SAID = ' — the user sent this ';
/** The history block's closing line's opening (R35), before the oldest listed build's name. */
const OLDEST_LISTED = 'The first build, the oldest listed: ';

/** One block of the analyst's consult: its header, then a line per item, or ` none` on the header's line. */
const block = (header: string, items: readonly string[]): string =>
  items.length === 0 ? `${header} none` : [header, ...items].join('\n');

/** What the analyst's consult carries (R27): the message's attachments' paths, the channel's history lines (newest
 * first, each with its request) and its uploaded images, and the message. */
export interface AnalystAsk {
  readonly attached: readonly string[];
  readonly history: readonly string[];
  readonly uploads: readonly string[];
  readonly message: string;
}

/** An attachment's line (R27 as amended after the A26 run): the header, the path, and in words that the user sent it
 * with the request — the real analyst, its attachments a block at the consult's top, read "turn this into a watercolour
 * painting", mug.png attached, as a new picture. */
const attachedLine = (path: string): string =>
  `${ATTACHED_HEADER} ${path}${ATTACHED_SAID}${IMAGE_FILE.test(path) ? 'image' : 'file'} with the request below`;

/** The build a history line is of: its name, a correction's (`b2e`, `b2e5`) cut to its build's (`b2`). Tester:
 * https://regex101.com/?regex=e%5Cd*%24&testString=b2e%0Ab2e5%0Ab12 */
const lineBuild = (line: string): string => (line.split(':')[0] ?? '').replace(/e\d*$/, '');

/** The history block's closing line (R35), from two lines on: the oldest listed build, by its name, so "the first
 * one" is copied, not counted (the real analyst read it as the newest, the list's first line). The oldest build's lines
 * end the list, but among them the shown picture moves first (`shownFirst`), so the last line may be a correction's,
 * `b2e`: the line names its build, `b2`, never a correction (the fixture suite at 734ec352c named `b2e` the first
 * build, and the analyst then read "b2.png" as not in the history). */
const oldestLine = (history: readonly string[]): string[] =>
  history.length < 2 ? [] : [`${OLDEST_LISTED}${lineBuild(history.at(-1) ?? '')}`];

/**
 * The analyst's consult (R27, as amended after the A26 run of 2026-11-05): its step, `classify`; the channel's builds;
 * its uploaded images; then the message's attachments, each on its own line saying the user sent it (or the header
 * with ` none`), right before the message, the strongest signal next to the request; then the message, last, so it may
 * hold any text and is read back exactly (analystMessageOf).
 */
export const analystAsk = (ask: AnalystAsk): string =>
  [
    'classify',
    block(HISTORY_HEADER, [...ask.history, ...oldestLine(ask.history)]),
    block(UPLOADS_HEADER, ask.uploads),
    ...(ask.attached.length === 0 ? [`${ATTACHED_HEADER} none`] : ask.attached.map(attachedLine)),
    `${CLASSIFY}${ask.message}`,
  ].join('\n');

/**
 * The user's message, from the director's own analyst consult (analystAsk's inverse): after the first line that opens
 * `Classify this request: ` — every line before it is a path or a history line, none of which holds a line break.
 * Throws on a text the director did not write.
 */
export function analystMessageOf(text: string): string {
  const at = text.indexOf(`\n${CLASSIFY}`);
  // Unreachable: the analyst is consulted only by analystAsk, and a guessed message would build another request.
  if (!text.startsWith('classify\n') || at === -1)
    throw new Error("the analyst's gather names no message: the director's classify consult is missing");
  return text.slice(at + 1 + CLASSIFY.length);
}

/** The paths attached to the message, from the director's own analyst consult (attachedLine's inverse), so the turn that
 * reads the answer knows them with no state kept (R35): before the `Classify this request: ` line, so no message text. */
export function analystAttachedOf(text: string): string[] {
  const at = text.indexOf(`\n${CLASSIFY}`);
  const lines = text.slice(0, at === -1 ? 0 : at).split('\n');
  return lines.flatMap((line) =>
    line.startsWith(`${ATTACHED_HEADER} `) && line !== `${ATTACHED_HEADER} none`
      ? [line.slice(ATTACHED_HEADER.length + 1, line.lastIndexOf(ATTACHED_SAID))]
      : [],
  );
}

/** A build's image as the analyst may name it, its `/channel/` optional: matches "/channel/b2.png", "b2e.png",
 * "b2e4.png" and "b2"; rejects "b2.jpg" and "/channel/x/b2.png". Tester:
 * https://regex101.com/?regex=%5E%28%3F%3A%5C%2Fchannel%5C%2F%29%3F%28b%5Cd%2B%28%3F%3Ae%5B2-5%5D%3F%29%3F%29%28%3F%3A%5C.png%29%3F%24&testString=%2Fchannel%2Fb2.png%0Ab2e.png%0Ab2e4.png%0Ab2%0Ab2.jpg%0A%2Fchannel%2Fx%2Fb2.png */
const BUILD_IMAGE = /^(?:\/channel\/)?(b\d+(?:e[2-5]?)?)(?:\.png)?$/;
/** An upload's file as the analyst may name it, its `/channel/` optional: matches
 * "/channel/upload-0123456789abcdef/mug.png" and "upload-0123456789abcdef/a b.JPG"; rejects
 * "/channel/upload-0123/x.png". Tester:
 * https://regex101.com/?regex=%5E(%3F%3A%5C%2Fchannel%5C%2F)%3F(upload-%5B0-9a-f%5D%7B16%7D)%5C%2F(%5B%5E%2F%5D%2B)%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0Aupload-0123456789abcdef%2Fa%20b.JPG%0A%2Fchannel%2Fupload-0123%2Fx.png */
const UPLOAD_IMAGE = /^(?:\/channel\/)?(upload-[0-9a-f]{16})\/([^/]+)$/;
/** A build as the analyst may name it for BASE: matches "b2", "/channel/b2e.json", "b2e2" and "b2.png"; rejects "the
 * first mug". Tester:
 * https://regex101.com/?regex=%5E%28%3F%3A%5C%2Fchannel%5C%2F%29%3F%28b%5Cd%2B%28%3F%3Ae%5B2-5%5D%3F%29%3F%29%28%3F%3A%5C.png%7C%5C.json%29%3F%24&testString=b2%0A%2Fchannel%2Fb2e.json%0Ab2e2%0Ab2.png%0Athe%20first%20mug */
const BUILD_NAME = /^(?:\/channel\/)?(b\d+(?:e[2-5]?)?)(?:\.png|\.json)?$/;

/** An image of the channel: a build's at the root (`name` its file), or an upload's in its folder. */
type ImageRef =
  | { readonly kind: 'build'; readonly name: string }
  | { readonly kind: 'upload'; readonly folder: string; readonly name: string };

/** The channel image a value names, or undefined when it names none. */
function imageRef(value: string): ImageRef | undefined {
  const build = BUILD_IMAGE.exec(value);
  if (build !== null) return { kind: 'build', name: `${build[1] ?? ''}.png` };
  const upload = UPLOAD_IMAGE.exec(value);
  if (upload !== null) return { kind: 'upload', folder: upload[1] ?? '', name: upload[2] ?? '' };
  return undefined;
}

const pathOf = (ref: ImageRef): string =>
  ref.kind === 'build' ? `/channel/${ref.name}` : `/channel/${ref.folder}/${ref.name}`;

/** An IMAGE as the director checks it, its `/channel` path (`b2`, `b2.png` and `/channel/b2.png` are one), or
 * undefined when it names no image of a channel. */
export function imagePathOf(value: string): string | undefined {
  const ref = imageRef(value);
  return ref === undefined ? undefined : pathOf(ref);
}

/** A BASE as the director checks it, its build's name (`b2`, `b2.png` and `/channel/b2.json` are one), or undefined
 * when it names no build. */
export const buildNameOf = (value: string): string | undefined => BUILD_NAME.exec(value)?.[1];

/** A build's record's command, generate or edit. */
export type RecordCommand = 'generate' | 'edit';
/** A redo's reading (R28). */
type RedoAnalysis = Extract<Analysis, { readonly base: string }>;
/** One correction of a redo's or an edit's reading, as the director logs it at info. */
export interface Correction {
  readonly event:
    | 'director.redo_kind_from_record'
    | 'director.redo_base_user_edit'
    | 'director.redo_base_user_build'
    | 'director.model_other_no_word'
    | 'director.change_from_model_word'
    | 'director.edit_attached'
    | 'director.edit_kind_from_image'
    | 'director.image_build_shown'
    | 'director.upload_named_build';
  readonly fields: Readonly<Record<string, string>>;
}

const redoOf = (command: RecordCommand): RedoAnalysis['case'] =>
  command === 'generate' ? 'redo-generate' : 'redo-edit';

/** The user's own build that a BASE `b<n>e` the message does not name stands for, `b<n>`; else undefined. */
function userEditOf(base: string, message: string): string | undefined {
  const own = CRITIC_BUILD.exec(base)?.[1];
  return own === undefined || namedImages(message).includes(`${base}.png`) ? undefined : own;
}

/** A word about a model in the request (R35), whole and in any case: matches "another model", "different Pipeline" and
 * "models"; rejects "remodel", "a fork" and "flux-2-klein-4b". Tester:
 * https://regex101.com/?regex=%5Cb(%3F%3Amodel%7Cpipeline)s%3F%5Cb&testString=another%20model%0Adifferent%20Pipeline%0Amodels%0Aremodel%0Aa%20fork%0Aflux-2-klein-4b&flags=i */
const MODEL_WORD = /\b(?:model|pipeline)s?\b/i;

/** A word on the model (R36), right before `model` or `pipeline` with at most one word between: matches "a better model",
 * "higher-quality pipeline", "the best image model" and "A FASTER model"; rejects "a model that is better" and "a
 * different model". Tester:
 * https://regex101.com/?regex=%5Cb(better%7Cbest%7Chighest%7Chigher%7Chigh%7Cfaster%7Cfastest%7Cquicker%7Cquickest%7Cquick%7Cfast)(%3F%3A%5B-%20%5Dquality)%3F%20(%3F%3A%5Ba-z%5D%2B%20)%3F(%3F%3Amodel%7Cpipeline)s%3F%5Cb&testString=a%20better%20model%0Ahigher-quality%20pipeline%0Athe%20best%20image%20model%0AA%20FASTER%20model%0Aa%20model%20that%20is%20better%0Aa%20different%20model&flags=i */
const MODEL_QUALITY =
  /\b(better|best|highest|higher|high|faster|fastest|quicker|quickest|quick|fast)(?:[- ]quality)? (?:[a-z]+ )?(?:model|pipeline)s?\b/i;

/** Whether a CHANGE is only a word on the model (R36, amended 2026-11-14 for D169), whole — an article before it and a
 * full stop after it aside: "a better model", "A higher-quality pipeline." and "the best image model" are; "a better
 * model and make it blue", "blue" and "a model that is better" are not. MODEL_QUALITY, matched over all of it. */
function onlyModelPhrase(change: string): boolean {
  const bare = change
    .trim()
    .replace(/[.!]$/, '')
    .replace(/^(?:a|an|the) /i, '');
  const match = MODEL_QUALITY.exec(bare);
  return match?.index === 0 && match[0].length === bare.length;
}

/** A CHANGE that only asks for a better or quicker picture, no thing in it (R36): matches "better picture",
 * "higher-quality image", "best possible picture" and "higher quality" (an article and a full stop already cut);
 * rejects "better picture of a red mug", "brighter picture" and "better, higher-quality picture". A CHANGE that is
 * already the fill is left as it is (correctedModel). Tester:
 * https://regex101.com/?regex=%5E(%3F%3Abetter%7Cbest%7Chighest%7Chigher%7Chigh%7Cfaster%7Cfastest%7Cquicker%7Cquickest%7Cquick%7Cfast)(%3F%3A%5B-%20%5Dquality%7C%20possible)%3F(%3F%3A%20picture%7C%20image)%3F%24&testString=better%20picture%0Ahigher-quality%20image%0Abest%20possible%20picture%0Ahigher%20quality%0Abetter%20picture%20of%20a%20red%20mug%0Abrighter%20picture%0Abetter%2C%20higher-quality%20picture&flags=i */
const QUALITY_PICTURE =
  /^(?:better|best|highest|higher|high|faster|fastest|quicker|quickest|quick|fast)(?:[- ]quality| possible)?(?: picture| image)?$/i;

/** Whether a CHANGE only asks for a better or quicker picture (QUALITY_PICTURE), an article before it and a full stop
 * after it aside: the analyst's own words for a word on the model, which vary with the history it reads (the gate of
 * release 0.2.11 saw `none`, `a better picture` and `a better model` for one message), so the director fills it from
 * the message's word as it fills those two, and the writer's QUALITY reads one wording. */
function onlyQualityPicture(change: string): boolean {
  return QUALITY_PICTURE.test(
    change
      .trim()
      .replace(/[.!]$/, '')
      .replace(/^(?:a|an|the) /i, ''),
  );
}

/** The CHANGE a word on the model asks for (R36), in the words of the writer's QUALITY rule. */
function changeFromModelWord(word: string): string {
  if (/^(?:best|highest)$/i.test(word)) return 'the best possible picture';
  if (/^(?:better|higher|high)$/i.test(word)) return 'a better, higher-quality picture';
  return 'a quick picture';
}

/** A redo's `MODEL: other` read against the message's own words (correctedRedo, R35, R36): dropped with no word about a
 * model, and a `CHANGE: none` beside it — or a CHANGE that only repeats a word on the model, which is no change to the
 * picture (D169), or only asks for a better or quicker picture (onlyQualityPicture, 2026-12-08) — filled from the message's word on the model; each correction made is returned for the log, a
 * replaced CHANGE named as `analystChange`. */
function correctedModel(
  analysis: RedoAnalysis,
  message: string,
): { readonly analysis: RedoAnalysis; readonly corrections: readonly Correction[] } {
  const { case: kind, base, change } = analysis;
  if (analysis.model !== 'other') return { analysis, corrections: [] };
  if (!MODEL_WORD.test(message))
    return {
      analysis: withItems({ case: kind, base, change }, analysis.items ?? []),
      corrections: [{ event: 'director.model_other_no_word', fields: { base, message } }],
    };
  const none = change.toLowerCase() === 'none';
  const word = none || onlyModelPhrase(change) || onlyQualityPicture(change) ? MODEL_QUALITY.exec(message) : null;
  if (word === null) return { analysis, corrections: [] };
  const filled = changeFromModelWord(word[1] ?? '');
  if (filled === change) return { analysis, corrections: [] };
  return {
    analysis: { ...analysis, change: filled },
    corrections: [
      {
        event: 'director.change_from_model_word',
        fields: none ? { base, message, change: filled } : { base, message, change: filled, analystChange: change },
      },
    ],
  };
}

/**
 * A redo's reading corrected from the channel's records (R28, as amended after the studio's first A26 run of
 * 2026-11-05), `commands` each named build's record's command: first the redo's kind is its BASE's record's — BASE is
 * what the user meant to redo, and a redo of a generate can only be a redo-generate (the real analyst answered
 * redo-edit for b1, a generate); then a redo-edit's BASE `b<n>e` the message does not name is the user's own edit
 * `b<n>` when b<n>'s record is an edit (it answered the critic's b2e for "redo the red glaze edit, but blue"); and a
 * redo on another model (R32) of a `b<n>e` the message does not name is b<n>'s job whatever its command — the critic's
 * correction is no job the user asked for, so "try it with another model" after a corrected b<n> runs b<n> again, its
 * kind b<n>'s. And `MODEL: other` on a request with no word about a model is dropped (R35: it answered it for "do the
 * spoon edit again but with a fork"; a named rung is read from the message, R14), and `CHANGE: none` on another model
 * with a word on the model is that word's change, so the writer's QUALITY steers the rung (R36: with no change the
 * writer is not consulted, and a better model would run the nearest rung, the lower of two). Each correction made is
 * returned for the log; a BASE with no command given is left as it is.
 */
export function correctedRedo(
  reading: RedoAnalysis,
  message: string,
  commands: ReadonlyMap<string, RecordCommand>,
): { readonly analysis: RedoAnalysis; readonly corrections: readonly Correction[] } {
  const read = correctedModel(reading, message);
  const analysis = read.analysis;
  const given = commands.get(analysis.base);
  const recorded = given === undefined ? analysis.case : redoOf(given);
  const own = recorded === 'redo-edit' ? userEditOf(analysis.base, message) : undefined;
  const ownCommand = own === undefined ? undefined : commands.get(own);
  const taken =
    own !== undefined && ownCommand !== undefined && (ownCommand === 'edit' || analysis.model === 'other')
      ? { name: own, command: ownCommand }
      : undefined;
  const base = taken?.name ?? analysis.base;
  const kind = taken === undefined ? recorded : redoOf(taken.command);
  const ownEvent: Correction['event'] =
    taken?.command === 'edit' ? 'director.redo_base_user_edit' : 'director.redo_base_user_build';
  const corrections: Correction[] = [
    ...(kind === analysis.case
      ? []
      : [
          {
            event: 'director.redo_kind_from_record' as const,
            fields: { base: analysis.base, analyst: analysis.case, record: kind },
          },
        ]),
    ...(base === analysis.base ? [] : [{ event: ownEvent, fields: { base: analysis.base, taken: base } }]),
    ...read.corrections,
  ];
  return { analysis: { ...analysis, case: kind, base }, corrections };
}

/** An edit's reading (R28). */
type EditAnalysis = Extract<Analysis, { readonly image: string }>;

/** The edit an image's kind takes: a build's image edit-build, an upload's edit-upload. */
const editOf = (ref: ImageRef): EditAnalysis['case'] => (ref.kind === 'build' ? 'edit-build' : 'edit-upload');

/** The build `b<n>` whose critic's correction `b<n>e` a build's image is, when the correction's image is not `held`
 * and b<n>'s is; else undefined. */
function shownOf(ref: ImageRef, held: ReadonlySet<string>): string | undefined {
  if (ref.kind === 'upload' || held.has(ref.name)) return undefined;
  const own = CRITIC_BUILD.exec(ref.name.slice(0, -'.png'.length))?.[1];
  return own !== undefined && held.has(`${own}.png`) ? own : undefined;
}

/**
 * An edit's reading corrected from what its IMAGE names and what the channel holds (R28, as amended after the
 * studio's third A26 run of 2026-11-05), `held` the file names at the channel root: first the case is its image's
 * kind — an upload can only be edited as edit-upload and a build's image as edit-build (the real analyst answered
 * edit-build with the attached upload's path for "turn this into a watercolour painting"); then an edit-build's IMAGE
 * `b<n>e` the channel does not hold, while it holds `b<n>`, is `b<n>`: no critic corrected b<n>, so the user was shown
 * b<n> itself (it answered b1e, b3e and b2e with no correction in the history). Each correction made is returned for
 * the log; an IMAGE that names no image of a channel is left as it is, for the check to refuse.
 */
export function correctedEdit(
  analysis: EditAnalysis,
  held: ReadonlySet<string>,
): { readonly analysis: EditAnalysis; readonly corrections: readonly Correction[] } {
  const ref = imageRef(analysis.image);
  if (ref === undefined) return { analysis, corrections: [] };
  const kind = editOf(ref);
  const shown = shownOf(ref, held);
  const corrections: Correction[] = [
    ...(kind === analysis.case
      ? []
      : [
          {
            event: 'director.edit_kind_from_image' as const,
            fields: { image: analysis.image, analyst: analysis.case, taken: kind },
          },
        ]),
    ...(shown === undefined
      ? []
      : [{ event: 'director.image_build_shown' as const, fields: { image: analysis.image, taken: shown } }]),
  ];
  const image = shown === undefined ? analysis.image : `/channel/${shown}.png`;
  return { analysis: { ...analysis, case: kind, image }, corrections };
}

/**
 * An edit-build beside an attached image (R35, R28's tie-break): the one image attached is the image meant unless the
 * text says otherwise, so with a message naming no build it is edit-upload of that image — the real analyst wrote the
 * path in FACT_ATTACHED and answered edit-build b2 for "add steam rising from it". Anything else is left as it is:
 * another edit, an IMAGE already an upload (correctedEdit's), no image or two attached (two are refused before the
 * consult), or a message that names a build.
 */
export function attachedEdit(
  analysis: EditAnalysis,
  attached: readonly string[],
  message: string,
): { readonly analysis: EditAnalysis; readonly corrections: readonly Correction[] } {
  const images = attached.filter((path) => IMAGE_FILE.test(path));
  const [image] = images;
  const namesAnother = imageRef(analysis.image)?.kind === 'upload' || namedImages(message).length > 0;
  if (analysis.case !== 'edit-build' || image === undefined || images.length > 1 || namesAnother)
    return { analysis, corrections: [] };
  return {
    analysis: { ...analysis, case: 'edit-upload', image },
    corrections: [{ event: 'director.edit_attached', fields: { image: analysis.image, taken: image } }],
  };
}

/** Whether the channel holds the image: a build's in the root's listing, an upload's in its folder's (listed only
 * when the root holds the folder). */
async function holds(context: Context, root: readonly ListedFile[], ref: ImageRef): Promise<boolean> {
  if (ref.kind === 'build') return root.some((f) => f.type === 'file' && f.name === ref.name);
  if (!root.some((f) => f.type === 'dir' && f.name === ref.folder)) return false;
  return (await listFolder(context, `/channel/${ref.folder}`)).some((f) => f.type === 'file' && f.name === ref.name);
}

/** A redo's base, from its record (R29): the seed and, when it is a rung of the case's ladder, the rung it ran on; for
 * a redo on another model (R32), `from`, the pipeline it ran on, on the ladder or not, which the build must not run on;
 * and the earlier caption and shape (redo-generate) or instruction (redo-edit) the writer keeps. */
interface Redo {
  readonly seed: number;
  readonly pipeline?: string;
  readonly from?: string;
  readonly caption?: string;
  readonly aspect?: Aspect;
  readonly instruction?: string;
}

/**
 * What a checked analysis builds (R29): the analysis, its IMAGE a `/channel` path and its BASE a build's name; the
 * image a user's edit runs on (an edit's IMAGE, a redo-edit's base's source); and a redo's base.
 */
interface Plan {
  readonly analysis: Analysis;
  readonly image?: string;
  readonly redo?: Redo;
}

type Checked = { readonly ok: true; readonly plan: Plan } | { readonly ok: false; readonly why: string };

/** The most a seed may be: generate's and edit's `seed` argument's maximum (module.json). */
const SEED_MAX = 2_147_483_647;

/** A space anywhere: matches " " in "a b"; rejects "a-b". Tester: https://regex101.com/?regex=%5Cs&testString=a%20b%0Aa-b */
const SPACES_AT = /\s/;

/** A redo's base's record, the fields its build reads (R29), or why it cannot be read. Strict, as recordLine is. */
type BaseRecord =
  | {
      readonly command: 'generate';
      readonly pipeline: string;
      readonly seed: number;
      readonly prompt: string;
      readonly aspect: Aspect;
    }
  | {
      readonly command: 'edit';
      readonly pipeline: string;
      readonly seed: number;
      readonly instruction: string;
      readonly source: string;
    };

function baseRecordOf(
  content: string,
): { readonly ok: true; readonly record: BaseRecord } | { readonly ok: false; readonly reason: string } {
  const read = recordObject(content);
  if (!read.ok) return read;
  const { record, command } = read;
  const field = (key: string): string => fieldOf(record, key);
  const missing = [...RECORD_FIELDS[command], ...(command === 'generate' ? ['aspect'] : [])].find(
    (key) => field(key) === '',
  );
  if (missing !== undefined) return { ok: false, reason: `it has no ${missing}` };
  const seed = record['seed'];
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0 || seed > SEED_MAX)
    return { ok: false, reason: `its seed is not a whole number from 0 to ${String(SEED_MAX)}` };
  const pipeline = field('pipeline');
  // A pipeline rides on a consult's step line as one `key=value` token (R32), so it is one word, as every rung id is.
  if (SPACES_AT.test(pipeline)) return { ok: false, reason: `its pipeline ${pipeline} is not one word` };
  if (command === 'edit')
    return {
      ok: true,
      record: { command, pipeline, seed, instruction: field('instruction'), source: field('source') },
    };
  const aspect = field('aspect');
  if (!ASPECTS.includes(aspect)) return { ok: false, reason: `its aspect ${aspect} is none of ${ASPECTS.join(', ')}` };
  return { ok: true, record: { command, pipeline, seed, prompt: field('prompt'), aspect: aspect as Aspect } };
}

/** The build picture an upload's IMAGE is named as, `b<n>.png` or a correction's, when the root holds it; else undefined. */
function namedBuildOf(
  image: string,
  held: ReadonlySet<string>,
): { readonly upload: string; readonly build: string } | undefined {
  const ref = imageRef(image);
  if (ref?.kind !== 'upload') return undefined;
  const build = imageRef(ref.name);
  if (build?.kind !== 'build' || build.name !== ref.name || !held.has(build.name)) return undefined;
  return { upload: pathOf(ref), build: pathOf(build) };
}

/**
 * An upload's IMAGE no upload folder holds, while the root holds a build's picture of its file name, is that build's,
 * an edit-build (R35: what the channel's facts settle, the director settles): asked "In b2.png, add a small white
 * seagull …", the real analyst wrote b2.png into the upload's folder, `/channel/upload-…/b2.png`, saying b2.png was not
 * in the history (the fixture suite at c437a922f, release 0.2.11's gate). `held` the root's file names, `uploads` the
 * upload paths the channel holds (the director lists only the folder an IMAGE names, and only when it would matter).
 * Any other IMAGE is left as it is: a build's, an upload the channel holds, a name that is no build's picture the root
 * holds — for correctedEdit and then the check. Pure, so the suites and the analyst eval take it as the director does.
 */
export function uploadNamedBuild(
  analysis: EditAnalysis,
  held: ReadonlySet<string>,
  uploads: ReadonlySet<string>,
): { readonly analysis: EditAnalysis; readonly corrections: readonly Correction[] } {
  const named = namedBuildOf(analysis.image, held);
  if (named === undefined || uploads.has(named.upload)) return { analysis, corrections: [] };
  return {
    analysis: { ...analysis, case: 'edit-build', image: named.build },
    corrections: [
      {
        event: 'director.upload_named_build',
        fields: { image: analysis.image, analyst: analysis.case, taken: named.build },
      },
    ],
  };
}

/**
 * An edit's IMAGE checked (R28): its reading corrected first from the image and the channel's files — an upload named
 * as a build's picture that no folder holds is that build's (uploadNamedBuild), then the case its image's kind's and a
 * `b<n>e` the channel does not hold its build `b<n>` (correctedEdit), each logged at info — then an image of the
 * channel, a PNG or JPEG, that it holds; a refusal names the IMAGE line as the analyst wrote it.
 */
async function checkedImage(context: Context, given: EditAnalysis, root: readonly ListedFile[]): Promise<Checked> {
  const held = new Set(root.filter((f) => f.type === 'file').map((f) => f.name));
  const upload = imageRef(given.image);
  const listed =
    upload?.kind === 'upload' && namedBuildOf(given.image, held) !== undefined && (await holds(context, root, upload))
      ? [pathOf(upload)]
      : [];
  const named = uploadNamedBuild(given, held, new Set(listed));
  const corrected = correctedEdit(named.analysis, held);
  [...named.corrections, ...corrected.corrections].forEach((c) => {
    context.log.info(c.event, c.fields);
  });
  const { analysis } = corrected;
  const refused = (problem: string): Checked => ({
    ok: false,
    why: `the analyst's IMAGE line, ${given.image}, ${problem}`,
  });
  const ref = imageRef(analysis.image);
  if (ref === undefined) return refused('is not an image in this channel');
  if (!IMAGE_FILE.test(ref.name)) return refused('is not a PNG or JPEG');
  if (!(await holds(context, root, ref))) return refused('names an image this channel does not hold');
  const image = pathOf(ref);
  return { ok: true, plan: { analysis: { ...analysis, image }, image } };
}

/** A build's record at the channel root, read for a redo (R29), or what is wrong with it as the BASE line says it. */
async function baseRecordAt(
  context: Context,
  root: readonly ListedFile[],
  name: string,
): Promise<{ readonly ok: true; readonly record: BaseRecord } | { readonly ok: false; readonly problem: string }> {
  const file = root.find((f) => f.type === 'file' && f.name === `${name}.json`);
  if (file === undefined) return { ok: false, problem: 'names a build this channel does not hold' };
  const read = await readRecord(context, file);
  const parsed = read.ok ? baseRecordOf(read.line) : read;
  return parsed.ok ? parsed : { ok: false, problem: `names a build whose record cannot be read: ${parsed.reason}` };
}

/**
 * A redo's BASE checked (R28, R29): a build whose record the channel root holds and reads — the reading corrected
 * from the records (correctedRedo: its kind the record's, a critic's `b<n>e` the user's own `b<n>`, each logged at
 * info) — and for a redo-edit its source still in the channel; giving the base's seed, its rung when its ladder still
 * holds it, and its earlier caption and shape, or instruction.
 */
async function checkedBase(
  context: Context,
  analysis: Extract<Analysis, { readonly base: string }>,
  root: readonly ListedFile[],
  message: string,
): Promise<Checked> {
  const value = analysis.base;
  const refused = (problem: string): Checked => ({ ok: false, why: `the analyst's BASE line, ${value}, ${problem}` });
  const name = BUILD_NAME.exec(value)?.[1];
  if (name === undefined) return refused('is not a build (b<n> or b<n>e)');
  const given = await baseRecordAt(context, root, name);
  if (!given.ok) return refused(given.problem);
  const ownName = userEditOf(name, message);
  const own = ownName === undefined ? undefined : await baseRecordAt(context, root, ownName);
  const records = new Map([[name, given.record]]);
  if (ownName !== undefined && own?.ok === true) records.set(ownName, own.record);
  const corrected = correctedRedo(
    { ...analysis, base: name },
    message,
    new Map([...records].map(([build, record]) => [build, record.command])),
  );
  corrected.corrections.forEach((c) => {
    context.log.info(c.event, c.fields);
  });
  const canonical = corrected.analysis;
  // Held by construction: the corrected base is `name` or the b<n> whose record was read into `records`.
  const record = records.get(canonical.base) as BaseRecord;
  // The base's rung rides on every redo: the artist, which holds the ladders, keeps it only when its command's ladder
  // still holds it (R29, R37 (a)).
  const rung = { pipeline: record.pipeline, ...(canonical.model === 'other' ? { from: record.pipeline } : {}) };
  if (record.command === 'generate')
    return {
      ok: true,
      plan: {
        analysis: canonical,
        redo: { seed: record.seed, ...rung, caption: record.prompt, aspect: record.aspect },
      },
    };
  const source = imageRef(record.source);
  if (source === undefined || !(await holds(context, root, source)))
    return refused(`names an edit of ${record.source}, which this channel no longer holds`);
  return {
    ok: true,
    plan: {
      analysis: canonical,
      image: pathOf(source),
      redo: { seed: record.seed, ...rung, instruction: record.instruction },
    },
  };
}

/** The analysis checked against the channel before anything runs (R28): new needs nothing; every other case lists the
 * channel root once, then checks its IMAGE or BASE, a redo's against the message too. */
async function checkedAnalysis(
  context: Context,
  analysis: Analysis,
  message: string,
  attached: readonly string[],
): Promise<Checked> {
  if (analysis.case === 'new') return { ok: true, plan: { analysis } };
  const root = await channelFiles(context);
  if (!('image' in analysis)) return checkedBase(context, analysis, root, message);
  const taken = attachedEdit(analysis, attached, message);
  taken.corrections.forEach((c) => {
    context.log.info(c.event, c.fields);
  });
  return checkedImage(context, taken.analysis, root);
}

// ---------------------------------------------------------------------------------------------------------------------
// The writer's consult (R29), carrying the analyst's lines on to the build's turn.

/** The line before the analyst's lines in the writer's and the critic's consults. */
const ANALYST_HEADER = 'The analyst read the request as:';
/** The lines a redo's earlier specification rides on in the writer's consult (R29). */
const EARLIER_CAPTION = 'Earlier caption: ';
const EARLIER_SHAPE = 'Earlier shape: ';
const EARLIER_INSTRUCTION = 'Earlier instruction: ';
const EARLIER_PREFIXES = [EARLIER_CAPTION, EARLIER_SHAPE, EARLIER_INSTRUCTION] as const;
/** The line before the message in the writer's consult, by its step. */
const WRITE_CAPTION = 'Write the caption for this request: ';
const WRITE_INSTRUCTION = 'Write the edit instruction for this request: ';

/** The line, after the analyst's lines, that lists the items naming no side (A71 at 8e4f860ac: the writer copied "to
 * the side" into its instruction twice). */
const SIDES_KEY = 'Sides: ';
/** "Aside", a side named by no word, but "aside from" (none). Matches "the dog moved aside"; rejects "aside from the
 * tree" and "asides". Tester:
 * https://regex101.com/?regex=%5Cbaside%5Cb(%3F!%20from)&testString=the%20dog%20moved%20aside%0Aaside%20from%20the%20tree%0Aasides&flags=i */
const ASIDE = /\baside\b(?! from)/i;
/** A side named by its word: matches "the dog moved aside to the right"; rejects "a bright lamp" and "leftover".
 * Tester: https://regex101.com/?regex=%5Cb(%3F%3Aleft%7Cright)%5Cb&testString=the%20dog%20moved%20aside%20to%20the%20right%0Aa%20bright%20lamp%0Aleftover&flags=i */
const NAMED_SIDE = /\b(?:left|right)\b/i;

/** The items, by number from 1, that put a thing at a side naming none: "to the side", "off to the side", "in the
 * corner" (placementOf's either side) or "aside". */
export function sidelessItems(items: readonly string[]): number[] {
  return items.flatMap((item, i) =>
    placementOf(item)?.across === 'side' || (ASIDE.test(item) && !NAMED_SIDE.test(item)) ? [i + 1] : [],
  );
}

/** The writer's Sides line (R29 as amended 2026-12-08), or none when every item names its side or none places a thing:
 * the items naming no side, and that the writer chooses one for each and writes it in words — the team's rail, the
 * choice the writer's. */
export function sidesLines(analysis: Analysis): string[] {
  const open = sidelessItems(analysis.items ?? []).map((k) => `ITEM ${String(k)}`);
  if (open.length === 0) return [];
  const which =
    open.length === 1
      ? `${open.join('')} puts a thing at a side and names none`
      : `${open.slice(0, -1).join(', ')} and ${open.at(-1) ?? ''} each put a thing at a side and name none`;
  return [
    `${SIDES_KEY}${which}. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.`,
  ];
}

/** The lines before a consult's request with its Sides line taken off the end, when it ends with one; and that line. */
function withoutSides(lines: readonly string[]): { readonly lines: readonly string[]; readonly sides: string[] } {
  const last = lines.at(-1);
  return last?.startsWith(SIDES_KEY) === true ? { lines: lines.slice(0, -1), sides: [last] } : { lines, sides: [] };
}

/** The line before a writer consult's request when it is asked again (docs/plans/archive/image-team-decides.md R10): why its last
 * answer to the same consult could not be used. A consult carrying it is never asked again. */
const AGAIN_KEY = 'Asked again: ';

/** That line for `again`, or none on a consult asked the first time. */
const againLines = (again: string | undefined): string[] =>
  again === undefined ? [] : [`${AGAIN_KEY}${oneLine(again)}`];

/** The lines before a consult's request with its Asked again line taken off the end, when it ends with one; and why. */
function withoutAgain(lines: readonly string[]): { readonly lines: readonly string[]; readonly again?: string } {
  const last = lines.at(-1);
  return last?.startsWith(AGAIN_KEY) === true
    ? { lines: lines.slice(0, -1), again: last.slice(AGAIN_KEY.length) }
    : { lines };
}

/** The lines before a writer consult's Sides line with its Note lines taken off the end, and those; undefined when one is
 * not the form the director writes (image-team-decides R5). */
function withoutNotes(
  lines: readonly string[],
): { readonly lines: readonly string[]; readonly notes: readonly string[] } | undefined {
  const from = lines.findLastIndex((l) => !l.startsWith(NOTE_LINE_KEY)) + 1;
  const notes = lines.slice(from);
  return notes.every((l) => readNoteLine(l) !== undefined) ? { lines: lines.slice(0, from), notes } : undefined;
}

/** A writer's first consult's lines before its request, the director's own last ones taken off the end in their order —
 * the Note lines, the Sides line, the Asked again line — or undefined when a Note line is not the director's. */
function askTail(lines: readonly string[]):
  | {
      readonly lines: readonly string[];
      readonly sides: readonly string[];
      readonly rest: Pick<WriterAsk, 'notes' | 'again'>;
    }
  | undefined {
  const asked = withoutAgain(lines);
  const { lines: unsided, sides } = withoutSides(asked.lines);
  const noted = withoutNotes(unsided);
  if (noted === undefined) return undefined;
  const { notes } = noted;
  const rest = {
    ...(notes.length === 0 ? {} : { notes }),
    ...(asked.again === undefined ? {} : { again: asked.again }),
  };
  return { lines: noted.lines, sides, rest };
}

/** Whether a consult's Sides line is the one its analysis gives, there exactly when an item names no side. */
const sidesFit = (analysis: Analysis, sides: readonly string[]): boolean =>
  JSON.stringify(sides) === JSON.stringify(sidesLines(analysis));

/** The writer's consult, as the director writes it and reads it back: the plan and the user's message. */
export interface WriterAsk extends Plan {
  readonly message: string;
  /** The team's `Note:` lines, whole (image-team-decides R5); absent when it has none for this request. */
  readonly notes?: readonly string[];
  /** Why the writer is asked this again (image-team-decides R10); absent the first time. */
  readonly again?: string;
}

/** A case's writer step: a caption for new and redo-generate, an instruction for the rest. */
const stepOf = (analysis: Analysis): 'caption' | 'instruct' =>
  analysis.case === 'new' || analysis.case === 'redo-generate' ? 'caption' : 'instruct';

/**
 * The writer's consult (R29): its step, with a redo's `seed=<n>`, `pipeline=<id>` and, on another model (R32),
 * `from=<id>` after it for the build's turn; an instruction's `Image: <path>`; the analyst's lines after their header;
 * a redo's earlier caption and shape, or instruction; the team's Note lines (image-team-decides R5); the Sides line when
 * an item names no side; the Asked again line when it is asked again (image-team-decides R10); then the message, last.
 */
export function writerAsk(ask: WriterAsk): string {
  const step = stepOf(ask.analysis);
  const tokens = [
    ...(ask.redo === undefined ? [] : [`seed=${String(ask.redo.seed)}`]),
    ...(ask.redo?.pipeline === undefined ? [] : [`pipeline=${ask.redo.pipeline}`]),
    ...(ask.redo?.from === undefined ? [] : [`from=${ask.redo.from}`]),
  ];
  const earlier =
    ask.redo === undefined
      ? []
      : [
          ...(ask.redo.caption === undefined ? [] : [`${EARLIER_CAPTION}${ask.redo.caption}`]),
          ...(ask.redo.aspect === undefined ? [] : [`${EARLIER_SHAPE}${ask.redo.aspect}`]),
          ...(ask.redo.instruction === undefined ? [] : [`${EARLIER_INSTRUCTION}${ask.redo.instruction}`]),
        ];
  return [
    [step, ...tokens].join(' '),
    ...(ask.image === undefined ? [] : [`Image: ${ask.image}`]),
    ANALYST_HEADER,
    ...analysisLines(ask.analysis),
    ...earlier,
    ...(ask.notes ?? []),
    ...sidesLines(ask.analysis),
    ...againLines(ask.again),
    `${step === 'caption' ? WRITE_CAPTION : WRITE_INSTRUCTION}${ask.message}`,
  ].join('\n');
}

/** The writer's consult's step line: its step and the director's `key=value` notes. Matches "caption" and "instruct
 * seed=2 pipeline=x"; rejects "captions". Tester:
 * https://regex101.com/?regex=%5E(caption%7Cinstruct)((%3F%3A%20%5Ba-z%5D%2B%3D%5CS%2B)*)%24&testString=caption%0Ainstruct%20seed%3D2%20pipeline%3Dx%0Acaptions */
const STEP_LINE = /^(caption|instruct)((?: [a-z]+=\S+)*)$/;

/** The writer's consult's image line, an instruction's: matches "Image: /channel/b1.png"; rejects "Image:" and
 * "Images: x". Tester: https://regex101.com/?regex=%5EImage%3A%20(.%2B)%24&testString=Image%3A%20%2Fchannel%2Fb1.png%0AImage%3A%0AImages%3A%20x */
const IMAGE_LINE = /^Image: (.+)$/;

/** The step line's notes as a redo's seed, rung and another model's `from` (writerAsk's), or none it does not carry. */
function stepNotes(tokens: string): { readonly seed?: number; readonly pipeline?: string; readonly from?: string } {
  const notes = new Map(
    tokens
      .trim()
      .split(' ')
      .filter((t) => t !== '')
      .map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]),
  );
  const seed = notes.get('seed');
  const pipeline = notes.get('pipeline');
  const from = notes.get('from');
  return {
    ...(seed === undefined ? {} : { seed: Number(seed) }),
    ...(pipeline === undefined ? {} : { pipeline }),
    ...(from === undefined ? {} : { from }),
  };
}

/** A redo's earlier lines, read back: the caption and shape, the instruction, or none. */
function earlierOf(lines: readonly string[]): Pick<Redo, 'caption' | 'aspect' | 'instruction'> {
  const value = (prefix: string): string | undefined => lines.find((l) => l.startsWith(prefix))?.slice(prefix.length);
  const caption = value(EARLIER_CAPTION);
  const aspect = value(EARLIER_SHAPE);
  const instruction = value(EARLIER_INSTRUCTION);
  return {
    ...(caption === undefined ? {} : { caption }),
    ...(aspect === undefined ? {} : { aspect: aspect as Aspect }),
    ...(instruction === undefined ? {} : { instruction }),
  };
}

/** The first line of `text` that opens with `prefix`, by its offset, or -1 (`text` starts on a line). */
function lineAt(text: string, prefix: string): number {
  if (text.startsWith(prefix)) return 0;
  const at = text.indexOf(`\n${prefix}`);
  return at === -1 ? -1 : at + 1;
}

/** Whether a writer consult's lines after its analyst header, its last Sides line and Note lines taken off, are the director's: every
 * line from the first earlier one an earlier line, each once, and no Sides line left. */
function linesFit(lines: readonly string[], firstEarlier: number): boolean {
  const earlier = firstEarlier === -1 ? [] : lines.slice(firstEarlier);
  const prefixes = earlier.map((l) => EARLIER_PREFIXES.find((p) => l.startsWith(p)));
  const known = prefixes.every((p, k) => p !== undefined && prefixes.indexOf(p) === k);
  return known && !lines.some((l) => l.startsWith(SIDES_KEY));
}

/** Whether a writer consult's notes fit its reading: a redo carries its base's seed and earlier lines, any other case
 * neither; `from` rides exactly on a redo on another model (R32). */
function notesFit(analysis: Analysis, notes: ReturnType<typeof stepNotes>, hasEarlier: boolean): boolean {
  const redo = isRedo(analysis.case);
  const seeded = notes.seed !== undefined && Number.isSafeInteger(notes.seed);
  if (redo !== seeded || (!redo && (hasEarlier || notes.pipeline !== undefined))) return false;
  return (notes.from !== undefined) === ('model' in analysis && analysis.model === 'other');
}

/**
 * The writer's consult read back (writerAsk's inverse), strictly: the step line and its notes, an instruction's image,
 * the analyst's lines (which must read as an analysis of the step's case), a redo's earlier lines, the Note lines, each
 * in its one form, the Sides line exactly when its analysis gives one, the Asked again line of a consult asked again, then the message
 * after the first line that opens `Write the …` — every line before it is one line of the director's. Throws on a text
 * the director did not write.
 */
export function writerAskOf(text: string): WriterAsk {
  // Unreachable: the writer is consulted only by writerAsk, and a guessed image or case would build another request.
  const fail = (): never => {
    throw new Error(`the writer's gather is not the director's consult: ${text.slice(0, SHOWN)}`);
  };
  const head = STEP_LINE.exec(text.split('\n')[0] ?? '') ?? fail();
  const step = head[1] as 'caption' | 'instruct';
  const write = step === 'caption' ? WRITE_CAPTION : WRITE_INSTRUCTION;
  const at = lineAt(text, write);
  if (at === -1) fail();
  const tail = askTail(text.slice(0, at).split('\n').slice(1, -1)) ?? fail();
  const lines = [...tail.lines];
  const image = step === 'instruct' ? IMAGE_LINE.exec(lines.shift() ?? '')?.[1] : undefined;
  if (step === 'instruct' && image === undefined) fail();
  if (lines.shift() !== ANALYST_HEADER) fail();
  const firstEarlier = lines.findIndex((l) => l.startsWith('Earlier '));
  if (!linesFit(lines, firstEarlier)) fail();
  const read = analysisOf((firstEarlier === -1 ? lines : lines.slice(0, firstEarlier)).join('\n'));
  if (!read.ok || stepOf(read.analysis) !== step || !sidesFit(read.analysis, tail.sides)) return fail();
  const notes = stepNotes(head[2] ?? '');
  const earlier = earlierOf(firstEarlier === -1 ? [] : lines.slice(firstEarlier));
  if (!notesFit(read.analysis, notes, firstEarlier !== -1)) fail();
  const base = notes.seed === undefined ? undefined : { ...notes, seed: notes.seed, ...earlier };
  return {
    analysis: read.analysis,
    ...(image === undefined ? {} : { image }),
    ...(base === undefined ? {} : { redo: base }),
    message: text.slice(at + write.length),
    ...tail.rest,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The critic's consult (R13, R15, R30).

/**
 * What the critic's consult line carries to the turn that replies (R13, R15), since the director keeps no state: the
 * build, the rung each command chose (`generate` on a generate's build only), the build's command's seconds, the
 * writer's quality (`none` when it gave no line), the target when another rung ran, and each rung refused.
 */
export interface Look {
  readonly n: number;
  readonly generate?: string;
  readonly edit: string;
  readonly seconds: string;
  readonly quality: Quality | 'none';
  readonly asked?: string;
  /** A rung of the other command's ladder the message named (R24). */
  readonly other?: string;
  /** The pipeline a redo on another model's base ran on, when the build ran on another (R32). */
  readonly instead?: string;
  readonly refused: readonly Refusal[];
  /** The models, each as its notes' key, that the team's notes favour and the ladders no longer hold (modelsGone). */
  readonly gone?: readonly string[];
}

/** The critic's consult line after `look b<n>`: `generate=<id> edit=<id> s=<seconds> quality=<word>`, then
 * `asked=<id>`, `other=<id>` (R24), `instead=<id>` (R32), one `refused=<id>:<reason>` per refusal (R13) and one
 * `gone=<command>:<id>` per model the notes favour and the ladders lack. */
export function rungTokens(look: Omit<Look, 'n'>): string {
  return [
    ...(look.generate === undefined ? [] : [`generate=${look.generate}`]),
    `edit=${look.edit}`,
    `s=${look.seconds}`,
    `quality=${look.quality}`,
    ...(look.asked === undefined ? [] : [`asked=${look.asked}`]),
    ...(look.other === undefined ? [] : [`other=${look.other}`]),
    ...(look.instead === undefined ? [] : [`instead=${look.instead}`]),
    ...look.refused.map((r) => `refused=${r.value}:${r.reason}`),
    ...(look.gone ?? []).map((key) => `gone=${key}`),
  ].join(' ');
}

/** The line after the analyst's lines in the critic's consult for an edit's build: the image the user's edit ran on. */
const EDITED_IMAGE = 'Edited image: ';

/**
 * The critic's consult's second line, up to the message (R30, R37 (c) as amended 2026-12-07): the picture to judge, by
 * its preview, and — for a picture made by editing a build's image — that image's preview second, so the critic sees
 * what changed; an upload has no preview, and a picture drawn again has no source.
 */
function lookLead(picture: string, source: string | undefined): string {
  const judged = `/channel/${picture}-preview.png`;
  if (source === undefined) return `Call look_at once with exactly ${judged} and nothing else. The user asked for: `;
  return `Call look_at once with exactly ${judged} and ${source}, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed. The user asked for: `;
}

/** A build's image's preview (the engine writes `<name>-preview.png` beside it), or undefined for an upload. */
function previewOf(path: string | undefined): string | undefined {
  const name = path === undefined ? undefined : BUILD_IMAGE.exec(path)?.[1];
  return name === undefined ? undefined : `/channel/${name}-preview.png`;
}

/** The picture a consult's look is of: the last correction's, else the build's own (R37 (c) as amended 2026-12-07). */
const pictureOf = (n: number, tries: Tries | undefined): string => tries?.tried.at(-1)?.name ?? `b${String(n)}`;

/** The image the picture a look is of was edited from: the build's edited image for the build's own look, a correction's
 * image for an edit, none for a picture drawn again. */
const sourceOf = (edited: string | undefined, tries: Tries | undefined): string | undefined => {
  const last = tries?.tried.at(-1);
  return last === undefined ? edited : last.base;
};

/**
 * The critic's consult (R13, R30): the step, build and rungs; the exact previews and what the user asked for; then the
 * analyst's lines after their header (its items among them); for an edit's build, the image it edited; and once a
 * correction has been made (R37 (c) as amended 2026-12-07), the looks before and the corrections so far — the last
 * correction is the picture judged — so the critic checks the picture against the analyst's reading, and the turn
 * after reads everything back.
 */
export const lookAsk = (
  n: number,
  message: string,
  rungs: string,
  analysis: Analysis,
  edited?: string,
  tries?: Tries,
): string =>
  [
    `look b${String(n)} ${rungs}`,
    `${lookLead(pictureOf(n, tries), previewOf(sourceOf(edited, tries)))}${message}`,
    ANALYST_HEADER,
    ...analysisLines(analysis),
    ...(edited === undefined ? [] : [`${EDITED_IMAGE}${edited}`]),
    ...(tries === undefined ? [] : triesLines(tries)),
  ].join('\n');

/** The critic's consult's body read back (lookAsk's inverse): the message, the analysis, the edited image and, once a
 * correction has been made, the looks and corrections so far. */
export interface LookBody {
  readonly message: string;
  readonly analysis: Analysis;
  readonly edited?: string;
  readonly tries?: Tries;
}

/**
 * The critic's consult read back, strictly: the message runs from its second line's lead to the last line that is the
 * analyst's header — the lines after it are the director's, and the message may hold any text, that header too — then
 * the analyst's lines, an edit's image and, last, the looks and corrections, each look before the picture judged.
 * Throws on a text the director did not write.
 */
export function lookBodyOf(text: string): LookBody {
  // Unreachable: the critic is consulted only by lookAsk, and a guessed case would say another reading.
  const fail = (): never => {
    throw new Error(`the critic's gather is not the director's consult: ${text.slice(0, SHOWN)}`);
  };
  const n = lookOf([{ text }]).n;
  const start = text.indexOf('\n') + 1;
  const marker = `\n${ANALYST_HEADER}\n`;
  const end = text.lastIndexOf(marker);
  if (end < start) fail();
  const tail = text.slice(end + marker.length).split('\n');
  const kept = takeTries(tail);
  const tries = kept.tries.tried.length === 0 && kept.tries.looked.length === 0 ? undefined : kept.tries;
  if (tries !== undefined && !triesFit(n, tries, 0)) fail();
  const rest = kept.rest;
  const edited = rest.at(-1)?.startsWith(EDITED_IMAGE) === true ? rest.pop()?.slice(EDITED_IMAGE.length) : undefined;
  const lead = lookLead(pictureOf(n, tries), previewOf(sourceOf(edited, tries)));
  if (!text.startsWith(lead, start) || end < start + lead.length) fail();
  const read = analysisOf(rest.join('\n'));
  if (!read.ok) return fail();
  return {
    message: text.slice(start + lead.length, end),
    analysis: read.analysis,
    ...(edited === undefined ? {} : { edited }),
    ...(tries === undefined ? {} : { tries }),
  };
}

/** A quality token's word: matches "none" and "higher"; rejects "high". Tester:
 * https://regex101.com/?regex=%5E(%3F%3Adefault%7Cfaster%7Chigher%7Chighest%7Cnone)%24&testString=none%0Ahigh */
const QUALITY_TOKEN = /^(?:default|faster|higher|highest|none)$/;

/** A consult's step line: `look b<n>` (the critic's), `finish b<n>` (the artist's, R37) or `correct b<n>` (the
 * writer's and the artist's, R37 (c) as amended 2026-12-07) and one or more `key=value` tokens. Matches
 * "look b1 edit=x s=9 quality=none", "finish b1 edit=x s=9 quality=none" and "correct b1 edit=x s=9 quality=none";
 * rejects "look b1". Tester:
 * https://regex101.com/?regex=%5E%28look%7Cfinish%7Ccorrect%29%20b%28%5Cd%2B%29%28%28%3F%3A%20%5Ba-z%5D%2B%3D%5CS%2B%29%2B%29%24&testString=look%20b1%20edit%3Dx%20s%3D9%20quality%3Dnone%0Afinish%20b1%20edit%3Dx%20s%3D9%20quality%3Dnone%0Acorrect%20b1%20edit%3Dx%20s%3D9%20quality%3Dnone%0Alook%20b1 */
const STEP_TOKENS = /^(look|finish|correct) b(\d+)((?: [a-z]+=\S+)+)$/;

/** A `look` or `finish` line read back (rungTokens' inverse): undefined when it is not `step`'s, or its tokens lack
 * the edit rung, the seconds or a quality word. */
function stepLineOf(line: string, step: 'look' | 'finish' | 'correct'): Look | undefined {
  const head = STEP_TOKENS.exec(line);
  if (head?.[1] !== step) return undefined;
  const tokens = (head[3] ?? '')
    .trim()
    .split(' ')
    .map((token) => {
      const at = token.indexOf('=');
      return { key: token.slice(0, at), value: token.slice(at + 1) };
    });
  const gone = tokens.filter((t) => t.key === 'gone').map((t) => t.value);
  const fields = new Map(tokens.filter((t) => t.key !== 'refused' && t.key !== 'gone').map((t) => [t.key, t.value]));
  const refused = tokens
    .filter((t) => t.key === 'refused')
    .map((t): Refusal => {
      const at = t.value.indexOf(':');
      return { value: t.value.slice(0, at), reason: t.value.slice(at + 1) };
    });
  const edit = fields.get('edit');
  const seconds = fields.get('s');
  const quality = fields.get('quality');
  if (edit === undefined || seconds === undefined || quality === undefined || !QUALITY_TOKEN.test(quality))
    return undefined;
  const generate = fields.get('generate');
  const asked = fields.get('asked');
  const other = fields.get('other');
  const instead = fields.get('instead');
  return {
    n: Number(head[2]),
    ...(generate === undefined ? {} : { generate }),
    edit,
    seconds,
    quality: quality as Look['quality'],
    ...(asked === undefined ? {} : { asked }),
    ...(other === undefined ? {} : { other }),
    ...(instead === undefined ? {} : { instead }),
    refused,
    ...(gone.length === 0 ? {} : { gone }),
  };
}

/** The critic's consult line, read back (rungTokens' inverse). Throws on a line the director did not write. */
export function lookOf(requests: readonly { readonly text: string }[]): Look {
  const line = (requests[0]?.text ?? '').split('\n')[0] ?? '';
  // Unreachable: the critic is consulted only by lookAsk, and a guessed n would reply with another build's files.
  if (!/^look b\d+ /.test(line))
    throw new Error("the critic's gather names no build: the director's look consult is missing");
  const look = stepLineOf(line, 'look');
  if (look === undefined) throw new Error(`the critic's consult line is not the director's: ${line}`);
  return look;
}

/** The critic's verdict: REDRAW or REVISE with its instruction, ACCEPT, or none — an answer with none of the words. */
export type Verdict =
  | { readonly kind: 'revise' | 'redraw'; readonly instruction: string }
  | { readonly kind: 'accept' }
  | { readonly kind: 'none' };

export function verdictOf(answer: string): Verdict {
  for (const [kind, word] of [
    ['redraw', REDRAW],
    ['revise', REVISE],
  ] as const) {
    const found = word.exec(answer);
    if (found === null) continue;
    // The instruction is the rest of the line: sliced, never a capturing regex over the whole answer.
    const rest = answer.slice(found.index + found[0].length);
    const instruction = commandText(rest.split('\n')[0] ?? '');
    // A REVISE or REDRAW with nothing to do is no instruction: the image stands, and the reply says so.
    return instruction === '' ? { kind: 'none' } : { kind, instruction };
  }
  return ACCEPT.test(answer) ? { kind: 'accept' } : { kind: 'none' };
}

/** The critic's mark on one item (R30 as amended 2026-12-07): `ITEM <k>: met` or `ITEM <k>: not met`, any case, in
 * emphasis, perhaps after a list's dash, on its own line or after other words on one (the studio's critic on b19,
 * 2026-12-08, wrote every mark on one line). Matches "ITEM 1: met — left", "- **Item 2:** NOT MET", "ITEM_3: not met"
 * and "centred. ITEM 4: not met"; rejects "ITEM 1: mostly met", "ITEM: met", "ITEM1x: met" and "problem 1: met". Tester:
 * https://regex101.com/?regex=%28%3F%3C%21%5Cw%29item%5B%20_%5D%3F%28%5Cd%7B1%2C2%7D%29%5B%20%5Ct%2A_%60%5D%2A%3A%5B%20%5Ct%2A_%60%5D%2A%28not%20met%7Cmet%29%5Cb&testString=ITEM%201%3A%20met%20%E2%80%94%20left%0A-%20**Item%202%3A**%20NOT%20MET%0AITEM_3%3A%20not%20met%0Acentred.%20ITEM%204%3A%20not%20met%0AITEM%201%3A%20mostly%20met%0AITEM%3A%20met%0AITEM1x%3A%20met%0Aproblem%201%3A%20met&flags=gi */
const ITEM_MARK = /(?<!\w)item[ _]?(\d{1,2})[ \t*_`]*:[ \t*_`]*(not met|met)\b/gi;

/** The critic's marks on the `count` items: the numbers it said met and not met, each once (its first mark), in order;
 * a number outside 1 to `count` is not an item of this request and is left out. */
export function itemMarks(answer: string, count: number): { readonly met: number[]; readonly unmet: number[] } {
  const marks = new Map<number, boolean>();
  for (const m of answer.matchAll(ITEM_MARK)) {
    const k = Number(m[1]);
    if (k >= 1 && k <= count && !marks.has(k)) marks.set(k, (m[2] ?? '').toLowerCase() === 'met');
  }
  const sorted = [...marks].sort(([a], [b]) => a - b);
  return {
    met: sorted.filter(([, met]) => met).map(([k]) => k),
    unmet: sorted.filter(([, met]) => !met).map(([k]) => k),
  };
}

/** What one look of the critic decided (R30, R37 (c) as amended 2026-12-07): its verdict and its marks on the items. */
export interface Judgement {
  readonly verdict: Verdict;
  readonly met: readonly number[];
  readonly unmet: readonly number[];
}

/** Where an item says a thing goes in the whole picture (R48 (j)): across — left, right, centre, or either side — and
 * down — top, bottom or middle; either may be left open, never both. */
export interface Placement {
  readonly across?: 'left' | 'right' | 'centre' | 'side';
  readonly down?: 'top' | 'bottom' | 'middle';
}

/** An item's words, lower case, in order, and its commas, semicolons and full stops, each a token of its own:
 * "the bottom-left corner, small" gives the, bottom, left, corner, ",", small. Matches "bottom" and "," in
 * "bottom-left, small"; rejects "-" and "2". Tester:
 * https://regex101.com/?regex=%5Ba-z%5D%2B%7C%5B%2C%3B.%5D&testString=bottom-left%2C%20small%0A-%0A2&flags=g */
const TOKEN = /[a-z]+|[,;.]/g;
/** The words that open a placing phrase ("in the bottom-left corner", "to the side", "at the far right"). */
const PLACING = new Set(['at', 'on', 'in', 'to', 'toward', 'towards', 'into', 'near', 'along', 'by']);
/** The words a placing phrase may hold before its place; "either", "both" and "each" make it two places at once. */
const BEFORE_PLACE = new Set(['the', 'a', 'one', 'far', 'very', 'extreme']);
const TWO_PLACES = new Set(['either', 'both', 'each']);
/** A place's words: the two sides, the heights, the centre, and the parts a place is named by. */
const SIDES = new Set(['left', 'right']);
const TOPS = new Set(['top', 'upper']);
const HEIGHTS = new Set([...TOPS, 'bottom', 'lower']);
const CENTRES = new Set(['centre', 'center', 'middle']);
const PARTS = new Set(['side', 'sides', 'corner', 'edge', 'half', 'part', 'third', 'hand']);
const PLACE_WORDS = new Set([...SIDES, ...HEIGHTS, ...CENTRES, ...PARTS]);
/** What may follow a place for it to be a place in the picture, not a word about a thing ("the top shelf"): the item's
 * end, a comma or stop, "of", "and", "with", or another placing phrase. */
const AFTER_PLACE = new Set([',', ';', '.', 'of', 'and', 'with', ...PLACING]);
/** The picture's own words: a place "of" one of these is a place in the whole picture. */
const WHOLE_WORDS = new Set([
  'picture',
  'image',
  'frame',
  'photo',
  'photograph',
  'scene',
  'canvas',
  'view',
  'shot',
  'room',
  'sky',
  'background',
  'composition',
]);
/** Words that say a thing is not there: no box can show an absence, so the critic's mark decides. */
const ABSENT_WORDS = new Set([
  'no',
  'not',
  'without',
  'remove',
  'removed',
  'gone',
  'nothing',
  'erase',
  'erased',
  'missing',
]);
/** Words that say which way a thing faces or moves, not where it is: a "to", "toward" or "into" phrase after one,
 * straight or past "off", "away", "over" or "back", is a direction ("looking to the right", "running off to the
 * left"), where "on" or "in" is still a place ("a man running on the left"). */
const DIRECTION_WORDS = new Set([
  'looking',
  'looks',
  'facing',
  'faces',
  'turned',
  'turning',
  'turns',
  'pointing',
  'points',
  'leaning',
  'leans',
  'leading',
  'leads',
  'panned',
  'panning',
  'gazing',
  'glancing',
  'heading',
  'moving',
  'walking',
  'running',
  'flying',
  'blowing',
  'drifting',
]);
const DIRECTION_OPENERS = new Set(['to', 'toward', 'towards', 'into']);
/** Of those, the ones that look or point "at" a place: "looking at the top" is a direction too. */
const GAZE_WORDS = new Set(['looking', 'looks', 'gazing', 'glancing', 'pointing', 'points']);
/** A pose of hair or a head: any placing phrase after one is the pose's way ("hair swept to the left", "head tilted
 * to the side", "hair parted on the left"). */
const POSE_WORDS = new Set(['parted', 'swept', 'tilted', 'tilting']);
const DIRECTION_FILLERS = new Set(['off', 'away', 'over', 'back']);
/** The parts "hand" names a place before: "the left-hand side", "the right-hand corner"; "his left hand" is no place. */
const HAND_PARTS = new Set(['side', 'corner', 'edge']);
/** Words that say a thing is centred, outside a placing phrase ("a centred mug"). */
const CENTRED = new Set(['centred', 'centered']);

/** One placing phrase: its place words, whether it names two places at once ("on either side", "on the left and
 * right"), and whether it is a place of another thing ("the right side of the desk"). */
interface Phrase {
  readonly words: readonly string[];
  readonly two: boolean;
  readonly relative: boolean;
}

/** The thing "of" names after a place: the last word before the next comma, stop, "and", "with" or placing word. */
function ofNoun(rest: readonly string[]): string | undefined {
  const end = rest.findIndex((w) => AFTER_PLACE.has(w) && w !== 'of');
  return (end === -1 ? rest : rest.slice(0, end)).at(-1);
}

/** Whether the placing word at token i says a direction, not a place: after a pose word, any opener; after a word of
 * facing or moving, straight or past "off", "away", "over" or "back", "to", "toward" or "into", or "at" after a word
 * of looking or pointing. */
function directionAt(tokens: readonly string[], i: number): boolean {
  const before = tokens.slice(0, i);
  const word = before.at(before.findLastIndex((w) => !DIRECTION_FILLERS.has(w))) ?? '';
  const opener = tokens[i] ?? '';
  if (POSE_WORDS.has(word)) return true;
  if (!DIRECTION_WORDS.has(word)) return false;
  return DIRECTION_OPENERS.has(opener) || (opener === 'at' && GAZE_WORDS.has(word));
}

/** The placing phrase opened at token i, or undefined when none is: a direction ("looking to the right"), no place
 * words after the opener, a place followed by a word about a thing, "on top" with no article, "upper" or "lower" with
 * no part after it, or "hand" with no side, corner or edge after it ("in his left hand"). */
function phraseAt(tokens: readonly string[], i: number): Phrase | undefined {
  if (directionAt(tokens, i)) return undefined;
  const rest = tokens.slice(i + 1);
  const lead = rest.findIndex((w) => !BEFORE_PLACE.has(w) && !TWO_PLACES.has(w));
  if (lead === -1) return undefined;
  const after = rest.slice(lead);
  const end = after.findIndex((w) => !PLACE_WORDS.has(w));
  const words = end === -1 ? after : after.slice(0, end);
  const next = end === -1 ? undefined : after[end];
  if (words.length === 0 || (next !== undefined && !AFTER_PLACE.has(next))) return undefined;
  const bare = tokens[i] === 'on' && lead === 0 && words[0] === 'top';
  const loose = words.some((w, k) => (w === 'upper' || w === 'lower') && !PLACE_WORDS.has(words[k + 1] ?? ''));
  const hand = words.some((w, k) => w === 'hand' && !HAND_PARTS.has(words[k + 1] ?? ''));
  // "Side by side": two things beside each other, no place in the picture (the short review of b3ee6dfb8).
  const paired = tokens[i] === 'by' && tokens[i - 1] === 'side';
  if (bare || loose || hand || paired) return undefined;
  const of = next === 'of' ? ofNoun(after.slice(end + 1)) : undefined;
  return {
    words,
    // "on the left and right", "along the top and bottom": a second place straight after "and".
    two:
      rest.slice(0, lead).some((w) => TWO_PLACES.has(w)) || (next === 'and' && PLACE_WORDS.has(after[end + 1] ?? '')),
    relative: of !== undefined && !WHOLE_WORDS.has(of),
  };
}

/** The one value of those found, undefined for none, or 'both' for more than one ("on the left … on the right": no
 * side to check). */
function oneOf<T extends string>(found: readonly T[]): T | 'both' | undefined {
  const distinct = [...new Set(found)];
  return distinct.length > 1 ? 'both' : distinct[0];
}

/** The side across the phrases name: left or right, else either side for a side or a corner unnamed ("in the
 * corner": a corner is at a side, whichever), else the centre. */
function acrossOf(words: readonly string[], side: 'left' | 'right' | undefined): Placement['across'] {
  if (side !== undefined) return side;
  if (words.includes('side') || words.includes('corner')) return 'side';
  return words.some((w) => CENTRES.has(w)) ? 'centre' : undefined;
}

/**
 * Where an item says a thing goes in the picture (R48 (j)), read from its placing phrases — a placing word, then the
 * place: "in the bottom-left corner", "to the side", "at the far right", "in the upper right", "at the middle left" —
 * or "centred"; undefined when it says no place in the whole picture: no placing phrase, a place of another thing
 * ("on the right side of the desk"), two places at once ("on either side", "on the left and right", "on the left and …
 * on the right"), a thing that is not there ("no tree on the left", "the ball not on the left"), a direction ("a man
 * looking to the right"), or a side word in another sense ("in his right hand", "the top shelf", "a door left open").
 * "In the corner" is either side, its height open. Reads "a red ball in the bottom-left corner" as left and bottom, "the Space Needle off to the side" as
 * either side, "a vase at the top centre" as top and centre, "the boat at the middle left" as left and middle.
 */
export function placementOf(item: string): Placement | undefined {
  const tokens = item.toLowerCase().match(TOKEN) ?? [];
  if (tokens.some((w) => ABSENT_WORDS.has(w))) return undefined;
  const phrases = tokens.flatMap((w, i) =>
    PLACING.has(w) ? [phraseAt(tokens, i)].filter((p) => p !== undefined) : [],
  );
  if (phrases.some((p) => p.two || p.relative)) return undefined;
  const words = phrases.flatMap((p) => p.words);
  if (words.length === 0) return tokens.some((w) => CENTRED.has(w)) ? { across: 'centre' } : undefined;
  const side = oneOf(words.filter((w): w is 'left' | 'right' => SIDES.has(w)));
  const height = oneOf(
    words.filter((w) => HEIGHTS.has(w)).map((w): 'top' | 'bottom' => (TOPS.has(w) ? 'top' : 'bottom')),
  );
  if (side === 'both' || height === 'both') return undefined;
  const across = acrossOf(words, side);
  const middle = side !== undefined && words.some((w) => CENTRES.has(w)) ? 'middle' : undefined;
  const down = height ?? middle;
  if (across === undefined && down === undefined) return undefined;
  return { ...(across === undefined ? {} : { across }), ...(down === undefined ? {} : { down }) };
}

/** A thing's box in a picture, in 0 to 1000 of its width and height from its top-left corner. */
export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** The fixed bounds of a box's centre (R48 (i)), in 0 to 1000: left under 400, right over 600; top under 450, bottom
 * over 550. */
const LEFT_UNDER = 400;
const RIGHT_OVER = 600;
const TOP_UNDER = 450;
const BOTTOM_OVER = 550;
/** A box's coordinates' range. */
const BOX_MAX = 1000;
/** A box's centre is halfway across it. */
const HALF = 2;

/** The critic's box for an item: `BOX <k>: [x0, y0, x1, y1]` or `BOX <k>: none`, any case, in emphasis, after other
 * words on a line too, as its marks are; the bracket's numbers are read by boxRead. Matches "BOX 1: [10, 20, 300, 400]",
 * "- **Box 2:** [0,0,1000,1000]" and "BOX 3: none"; rejects "BOX: [1, 2, 3, 4]" and "inbox 1: [1, 2, 3, 4]". Tester:
 * https://regex101.com/?regex=(%3F%3C!%5Cw)box%5B%20_%5D%3F(%5Cd%7B1%2C2%7D)%5B%20%5Ct*_%60%5D*%3A%5B%20%5Ct*_%60%5D*(%5C%5B%5B%5E%5C%5D%5Cn%5D*%5C%5D%7Cnone%5Cb)&testString=BOX%201%3A%20%5B10%2C%2020%2C%20300%2C%20400%5D%0A-%20**Box%202%3A**%20%5B0%2C0%2C1000%2C1000%5D%0ABOX%203%3A%20none%0ABOX%3A%20%5B1%2C%202%2C%203%2C%204%5D%0Ainbox%201%3A%20%5B1%2C%202%2C%203%2C%204%5D&flags=gi */
const BOX_LINE = /(?<!\w)box[ _]?(\d{1,2})[ \t*_`]*:[ \t*_`]*(\[[^\]\n]*\]|none\b)/gi;
/** One coordinate: up to four digits, perhaps a fraction. Matches "300" and "12.5"; rejects "-3" and "1e3". Tester:
 *
 * https://regex101.com/?regex=%5E%5Cd%7B1%2C4%7D(%3F%3A%5C.%5Cd%2B)%3F%24&testString=300%0A12.5%0A-3%0A1e3&flags=gm */
const COORDINATE = /^\d{1,4}(?:\.\d+)?$/;
/** A box's four coordinates. */
const CORNERS = 4;

/** One `BOX <k>:` line's box: null for `none` and for a box that is no box — not four coordinates, a corner past
 * 1,000, or x0 over x1 or y0 over y1 ("[300, 600]", a centre alone, is none). */
function boxRead(said: string): Box | null {
  if (said.toLowerCase() === 'none') return null;
  const parts = said
    .slice(1, -1)
    .split(',')
    .map((part) => part.trim());
  if (parts.length !== CORNERS || !parts.every((part) => COORDINATE.test(part))) return null;
  const [x0, y0, x1, y1] = parts.map(Number) as [number, number, number, number];
  return x1 <= BOX_MAX && y1 <= BOX_MAX && x0 <= x1 && y0 <= y1 ? { x0, y0, x1, y1 } : null;
}

/** The critic's boxes on the `count` items, each by its first `BOX <k>:` line (boxRead); an item with no line, or a
 * number outside 1 to `count`, is not in the map. */
export function boxesOf(answer: string, count: number): ReadonlyMap<number, Box | null> {
  return [...answer.matchAll(BOX_LINE)].reduce((boxes, m) => {
    const k = Number(m[1]);
    return k < 1 || k > count || boxes.has(k) ? boxes : boxes.set(k, boxRead(m[2] ?? 'none'));
  }, new Map<number, Box | null>());
}

/** A box centre's side across, by the fixed bounds. */
function sideAt(x: number): 'left' | 'right' | 'centre' {
  if (x < LEFT_UNDER) return 'left';
  return x > RIGHT_OVER ? 'right' : 'centre';
}

/** A box centre's height, by the fixed bounds. */
function heightAt(y: number): 'top' | 'bottom' | 'middle' {
  if (y < TOP_UNDER) return 'top';
  return y > BOTTOM_OVER ? 'bottom' : 'middle';
}

/** Whether a box's centre is where a placement says, by the fixed bounds: a corner needs both its side and its top or
 * bottom; either side is left or right, never the centre. */
export function placedAt(placement: Placement, box: Box): boolean {
  const across = sideAt((box.x0 + box.x1) / HALF);
  const down = heightAt((box.y0 + box.y1) / HALF);
  const acrossMet =
    placement.across === undefined ||
    placement.across === across ||
    (placement.across === 'side' && across !== 'centre');
  return acrossMet && (placement.down === undefined || placement.down === down);
}

/** The director's marks on the items that say where a thing goes (R48 (j)), by number: met only when the critic's box
 * is there (placedAt) and the critic did not mark it not met for what else it says — the thing itself, its look, its
 * size or distance, which no box settles; no box, or `none`, is not met. */
function placementMarks(answer: string, items: readonly string[], saidUnmet: readonly number[]): Map<number, boolean> {
  const boxes = boxesOf(answer, items.length);
  return new Map(
    items.flatMap((item, i): [number, boolean][] => {
      const placement = placementOf(item);
      if (placement === undefined) return [];
      const k = i + 1;
      const box = boxes.get(k);
      const there = box !== undefined && box !== null && placedAt(placement, box);
      return [[k, there && !saidUnmet.includes(k)]];
    }),
  );
}

/**
 * The critic's answer as the director takes it (R30, R37 (c) as amended 2026-12-07, R48 (j)): its verdict and its
 * marks, but an item that says where a thing goes in the picture is met only when the critic's box is there by the
 * fixed bounds (placementMarks): its box vetoes its words, which never decide a place (they contradicted its box: debt
 * D381), and its "not met" still stands for what else the item says. An ACCEPT beside an item not met is a REVISE
 * asking for exactly those items (an unmet item accepted would be delivered as the fix); a REVISE or REDRAW stands.
 */
export function judgementOf(answer: string, items: readonly string[]): Judgement {
  const verdict = verdictOf(answer);
  const said = itemMarks(answer, items.length);
  const placed = placementMarks(answer, items, said.unmet);
  const markOf = (k: number): boolean | undefined => {
    const director = placed.get(k);
    if (director !== undefined) return director;
    if (said.met.includes(k)) return true;
    return said.unmet.includes(k) ? false : undefined;
  };
  const numbers = items.map((_, i) => i + 1);
  const met = numbers.filter((k) => markOf(k) === true);
  const unmet = numbers.filter((k) => markOf(k) === false);
  if (verdict.kind !== 'accept' || unmet.length === 0) return { verdict, met, unmet };
  const asked = unmet.map((k) => items[k - 1] ?? '').join('; ');
  return { verdict: { kind: 'revise', instruction: commandText(`Make these true: ${asked}`) }, met, unmet };
}

/** The critic's `SEEN:` sentence: matches "SEEN: a blue mug"; rejects "seen it". Tester:
 * https://regex101.com/?regex=SEEN%3A%5Cs*(%5B%5E%5Cn%5D*)&testString=SEEN%3A%20a%20blue%20mug%0Aseen%20it */
const SEEN_LINE = /SEEN:\s*([^\n]*)/;

/** The critic's `SEEN:` sentence, or undefined when its answer has none. */
export function seenOf(answer: string): string | undefined {
  const line = SEEN_LINE.exec(answer)?.[1]?.trim();
  return line === undefined || line === '' ? undefined : `SEEN: ${line}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The reply (R15, R24, R26, R31).

/** A rung of `ladder` by its id. The ids the director names are its ladders' own. */
function rungOf(ladder: OfferedLadder, value: string): Rung {
  const rung = ladder.rungs.find((r) => r.value === value);
  if (rung === undefined) throw new Error(`the ladder has no rung ${value}`);
  return rung;
}

/** Whether a rung can run here, as a person reads it (R15): a rung within the budget that does not fit has no models
 * on this machine (R6). */
function availability(ladder: OfferedLadder, rung: Rung): string {
  if (rung.fits) return 'available';
  return rung.peakGiB > ladder.budgetGiB
    ? `needs ${String(rung.peakGiB)} GiB, this machine has ${String(ladder.budgetGiB)} GiB`
    : 'its models are not downloaded on this machine';
}

/** Why the rung asked for did not run, when it cannot run here (R15): over the budget, or its models not downloaded
 * (R6). A rung asked for that fits ran, or was refused, which the refusal's own line says. */
function askedLines(ladder: OfferedLadder, asked: Rung | undefined): string[] {
  if (asked === undefined || asked.fits) return [];
  if (asked.peakGiB > ladder.budgetGiB)
    return [
      `${asked.value} was asked for, but it needs ${String(asked.peakGiB)} GiB and this machine has ${String(ladder.budgetGiB)} GiB for it.`,
    ];
  return [`${asked.value} was asked for, but its models are not downloaded on this machine.`];
}

/** A rung of the other command's ladder the message named (R24): its id, the command the user asked for, and the image
 * the reply returns. */
interface OtherRung {
  readonly value: string;
  readonly command: 'generate' | 'edit';
  readonly image: string;
}

/**
 * The reply's line when the message named a rung of the other command's ladder (R24): it is the other command's, and
 * the build ran on its own ladder's rung. A correction may edit on a named edit rung (R14), so when one ran on it the
 * line says so; otherwise it says how to ask for it — an edit of the image the reply
 * returns, or a new picture.
 */
function otherLine(other: OtherRung, used: string, edits: readonly string[]): string {
  const { value } = other;
  if (other.command === 'edit')
    return `${value} is a generate pipeline: it draws a picture from scratch and cannot change one, so this edit was made with ${used}. To use ${value}, ask for a new picture, naming no image and attaching none.`;
  const head = `${value} is an edit pipeline: it changes an image and cannot draw one from scratch, so this picture was drawn with ${used}`;
  return edits.includes(value)
    ? `${head}; the critic's edit used ${value}.`
    : `${head}. To use ${value}, ask for an edit of an image: In ${other.image}, …`;
}

/** A path's last segment: the file the user reads. */
const fileOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** An image as the reply names it: a build's by its file, an upload's as `your upload <file>`. */
const imageWords = (path: string): string =>
  imageRef(path)?.kind === 'upload' ? `your upload ${fileOf(path)}` : fileOf(path);

/** A CHANGE as the reply says it: `with no change` for `none`, else `with a change: <change>`, its full stops cut. */
function changeWords(change: string): string {
  if (change.toLowerCase() === 'none') return 'with no change';
  return `with a change: ${change.slice(0, codeUnits(change).findLastIndex((c) => c !== '.') + 1)}`;
}

/**
 * The reply's first line (R31): the case in words and its parameters — `Read as: a new picture.`, `Read as: an edit of
 * b2.png.`, `Read as: an edit of your upload mug.png.`, `Read as: b1 drawn again with a change: on a marble table.`,
 * `Read as: the edit b2 made again with a change: green instead of red, on b1.png.` — so a user can see a misreading.
 * A redo-edit's image is the one its build edited, which its consult carries.
 */
export function readAsLine(analysis: Analysis, edited: string | undefined): string {
  if (analysis.case === 'new') return 'Read as: a new picture.';
  if ('image' in analysis) return `Read as: an edit of ${imageWords(analysis.image)}.`;
  // A redo on another model says so (R32): `b1 drawn again on another model with no change.`
  const again = analysis.model === 'other' ? 'again on another model' : 'again';
  if (analysis.case === 'redo-generate')
    return `Read as: ${analysis.base} drawn ${again} ${changeWords(analysis.change)}.`;
  // Unreachable without it: the critic's consult of an edit's build always carries the image (lookAsk).
  if (edited === undefined) throw new Error("the critic's consult of a redo-edit names no edited image");
  return `Read as: the edit ${analysis.base} made ${again} ${changeWords(analysis.change)}, on ${imageWords(edited)}.`;
}

/** Whether a CHANGE asks for nothing: `none`, in any case. */
const noChange = (analysis: Analysis): boolean => 'change' in analysis && analysis.change.toLowerCase() === 'none';

/**
 * The reply's line for a redo run on another model (R32), right after the `Read as:` line: the rung it ran on, the one
 * its base ran on, and what was kept — `Drawn again on <new> instead of <old>, same caption and seed.` for a
 * redo-generate with no change (its caption and shape its base's, the writer not consulted), `Edited again on <new>
 * instead of <old>, same instruction and seed.` for a redo-edit's, and `…, same seed, with the change.` when the
 * writer applied one.
 */
export function switchLine(analysis: Analysis, used: string, instead: string): string {
  const generated = analysis.case !== 'redo-edit';
  const kept = generated ? 'same caption and seed.' : 'same instruction and seed.';
  return `${generated ? 'Drawn' : 'Edited'} again on ${used} instead of ${instead}, ${noChange(analysis) ? kept : 'same seed, with the change.'}`;
}

/** What the artist's lines of the reply say (R15, R37 (d)): its pipeline, time and memory, and the others'. */
interface ReportProps {
  /** The ladder of the command the user asked for, and the rung its build ran on with its seconds. */
  readonly ladder: OfferedLadder;
  readonly used: string;
  readonly seconds: string;
  readonly quality: Quality | 'none';
  /** The target when another rung ran. */
  readonly asked?: string;
  /** The rung a redo on another model's base ran on (R32): its `faster` is measured from that, not from the default. */
  readonly instead?: string;
  /** Every rung refused on the way, the build's and each correction's. */
  readonly refused: readonly Refusal[];
}

/**
 * A rung's time as the reply says it (R26): this host's, from its runs here, beside the studio's benchmark — `about 74
 * s here (3 runs; 89 s on the M3 Ultra studio benchmark)` — or, with none, `not yet run here (89 s on the M3 Ultra
 * studio benchmark)`.
 */
function timeWords(rung: Rung): string {
  const benchmark = `${String(rung.benchmarkSeconds)} s on the M3 Ultra studio benchmark`;
  if (rung.hostSeconds === undefined) return `not yet run here (${benchmark})`;
  const runs = rung.hostRuns === 1 ? '1 run' : `${String(rung.hostRuns)} runs`;
  return `about ${String(rung.hostSeconds)} s here (${runs}; ${benchmark})`;
}

/**
 * The artist's lines of the reply (R15, R37 (d)), after the lines the director writes: the rung used, its steps, its
 * seconds and its peak; the critic's edit's; each refusal; why another rung than the one asked for ran, and a missing
 * quality line; then every other rung of the user's command in rank order with its tradeoffs, its time on this host or
 * that it has none beside the studio's benchmark (R26), and whether it can run here.
 */
function reportLines(props: ReportProps): string[] {
  const { ladder } = props;
  const used = rungOf(ladder, props.used);
  const asked = props.asked === undefined ? undefined : rungOf(ladder, props.asked);
  const others = ladder.rungs.filter((r) => r.value !== used.value);
  const noFaster =
    props.quality === 'faster' &&
    props.asked === undefined &&
    props.instead === undefined &&
    props.used === ladder.default
      ? [`No rung is faster than the default, ${ladder.default}, so it was used.`]
      : [];
  return [
    `Made with ${used.value} (${String(used.steps)} steps) in ${props.seconds} s; it holds about ${String(used.peakGiB)} GiB of memory.`,
    ...props.refused.map((r) => `${r.value} was refused (${r.reason}), so the next rung was tried.`),
    ...askedLines(ladder, asked),
    ...(props.quality === 'none' ? ['The writer gave no quality line, so the default was used.'] : []),
    ...noFaster,
    ...(others.length === 0
      ? []
      : [
          'Also here, faster to better:',
          ...others.map(
            (r) =>
              `- ${r.value}: ${String(r.steps)} steps, about ${String(r.peakGiB)} GiB, ${timeWords(r)} — ${availability(ladder, r)}`,
          ),
          'Say "higher quality" or "faster", or name one, to use another.',
        ]),
  ];
}

// ---------------------------------------------------------------------------------------------------------------------
// The artist's consults (R37): what the director asks it, and what it answers.

/** A generate build's caption, as the writer gave it or a redo on another model kept it (R32). */
interface Drawing {
  readonly prompt: string;
  readonly aspect: Aspect;
  readonly quality: Quality;
  readonly stated: boolean;
}

/** An edit build's instruction, as the writer gave it or a redo on another model kept it (R32). */
interface Editing {
  readonly instruction: string;
  readonly quality: Quality;
  readonly stated: boolean;
}

/** What the director asks the artist to make (R37 (c)): a picture from a caption, or an edit of an image. */
type Work =
  { readonly command: 'generate'; readonly drawing: Drawing } | { readonly command: 'edit'; readonly editing: Editing };

/** The artist's `generate` or `edit` consult, as the director writes it and reads it back: the plan, the message and
 * the work. */
export interface ArtistAsk extends WriterAsk {
  readonly work: Work;
}

/** The lines of the artist's consults, each a key and its value; a free text's value is one JSON string, so a caption,
 * an instruction or a message of many lines rides on one line and is read back exactly. */
const SHAPE_KEY = 'Shape: ';
const CAPTION_KEY = 'Caption: ';
const INSTRUCTION_KEY = 'Instruction: ';
const MESSAGE_KEY = 'Message: ';
const IMAGE_KEY = 'Image: ';
const VERDICT_KEY = 'Verdict: ';
const SEEN_KEY = 'Seen: ';

/** A quality and whether the writer stated it, as one token: the word, or `none` when it gave no line (R13). */
const qualityToken = (quality: Quality, stated: boolean): Quality | 'none' => (stated ? quality : 'none');

/**
 * The artist's consult for a build (R37 (c)): its command with the writer's quality and a redo's `seed=`, `pipeline=`
 * and `from=`; a generate's shape and caption, or an edit's image and instruction; the message; then the analyst's
 * lines after their header, last.
 */
export function artistAsk(ask: ArtistAsk): string {
  const { work } = ask;
  const said = work.command === 'generate' ? work.drawing : work.editing;
  // Unreachable: an edit's plan always has its image (checkedImage, checkedBase).
  if (work.command === 'edit' && ask.image === undefined) throw new Error("the artist's edit consult names no image");
  const tokens = [
    `quality=${qualityToken(said.quality, said.stated)}`,
    ...(ask.redo === undefined ? [] : [`seed=${String(ask.redo.seed)}`]),
    ...(ask.redo?.pipeline === undefined ? [] : [`pipeline=${ask.redo.pipeline}`]),
    ...(ask.redo?.from === undefined ? [] : [`from=${ask.redo.from}`]),
  ];
  const body =
    work.command === 'generate'
      ? [`${SHAPE_KEY}${work.drawing.aspect}`, `${CAPTION_KEY}${JSON.stringify(work.drawing.prompt)}`]
      : [`${IMAGE_KEY}${ask.image ?? ''}`, `${INSTRUCTION_KEY}${JSON.stringify(work.editing.instruction)}`];
  return [
    [work.command, ...tokens].join(' '),
    ...body,
    `${MESSAGE_KEY}${JSON.stringify(ask.message)}`,
    ANALYST_HEADER,
    ...analysisLines(ask.analysis),
  ].join('\n');
}

/** A step line's `key=value` tokens, by key. */
function tokenMap(tokens: string): Map<string, string> {
  return new Map(
    tokens
      .trim()
      .split(' ')
      .filter((t) => t !== '')
      .map((t) => [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]),
  );
}

/** One `key` line's JSON string, or undefined when the line is not that key's or its value is not one JSON string. */
function jsonValue(line: string | undefined, key: string): string | undefined {
  if (line?.startsWith(key) !== true) return undefined;
  try {
    const value: unknown = JSON.parse(line.slice(key.length));
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The artist's consult's step line: its command and its `key=value` tokens. Matches "generate quality=none" and
 * "edit quality=higher seed=2"; rejects "generate" and "finish b1 edit=x". Tester:
 * https://regex101.com/?regex=%5E(generate%7Cedit)((%3F%3A%20%5Ba-z%5D%2B%3D%5CS%2B)%2B)%24&testString=generate%20quality%3Dnone%0Aedit%20quality%3Dhigher%20seed%3D2%0Agenerate%0Afinish%20b1%20edit%3Dx */
const ARTIST_STEP = /^(generate|edit)((?: [a-z]+=\S+)+)$/;

/** A quality token read back: the writer's word and whether it stated one (qualityToken's inverse). */
function qualityRead(token: string | undefined): { readonly quality: Quality; readonly stated: boolean } | undefined {
  if (token === undefined || !QUALITY_TOKEN.test(token)) return undefined;
  return token === 'none' ? { quality: 'default', stated: false } : { quality: token as Quality, stated: true };
}

/** The analyst's lines after their header, from `at`, read as an analysis; undefined when they are not one. */
function analysisAfter(lines: readonly string[], at: number): Analysis | undefined {
  if (lines[at] !== ANALYST_HEADER) return undefined;
  const read = analysisOf(lines.slice(at + 1).join('\n'));
  return read.ok ? read.analysis : undefined;
}

/** A consult's redo notes, read back: present exactly on a redo, `from` exactly on a redo on another model (R32). */
function redoNotes(analysis: Analysis, notes: ReadonlyMap<string, string>): Redo | undefined | null {
  const seed = notes.get('seed');
  const pipeline = notes.get('pipeline');
  const from = notes.get('from');
  const seeded = seed !== undefined && Number.isSafeInteger(Number(seed));
  if (isRedo(analysis.case) !== seeded || (!seeded && pipeline !== undefined)) return null;
  if ((from !== undefined) !== ('model' in analysis && analysis.model === 'other')) return null;
  if (!seeded) return undefined;
  return {
    seed: Number(seed),
    ...(pipeline === undefined ? {} : { pipeline }),
    ...(from === undefined ? {} : { from }),
  };
}

/**
 * The artist's consult read back (artistAsk's inverse), strictly: the step line and its tokens, the work's two lines,
 * the message and the analyst's lines, which must read as an analysis whose case is the command's (a caption's for
 * generate, an instruction's for edit). Throws on a text the director did not write.
 */
export function artistAskOf(text: string): ArtistAsk {
  // Unreachable: the artist is consulted only by artistAsk, and a guessed build would draw another request.
  const fail = (): never => {
    throw new Error(`the artist's consult is not the director's: ${text.slice(0, SHOWN)}`);
  };
  const lines = text.split('\n');
  const head = ARTIST_STEP.exec(lines[0] ?? '') ?? fail();
  const command = head[1] as Work['command'];
  const notes = tokenMap(head[2] ?? '');
  const said = qualityRead(notes.get('quality')) ?? fail();
  const message = jsonValue(lines[3], MESSAGE_KEY) ?? fail();
  const analysis = analysisAfter(lines, 4) ?? fail();
  if ((stepOf(analysis) === 'caption') !== (command === 'generate')) fail();
  const redo = redoNotes(analysis, notes);
  if (redo === null) return fail();
  const plan = { analysis, ...(redo === undefined ? {} : { redo }), message };
  if (command === 'generate') {
    const aspect = lines[1]?.startsWith(SHAPE_KEY) === true ? lines[1].slice(SHAPE_KEY.length) : '';
    if (!ASPECTS.includes(aspect)) fail();
    const prompt = jsonValue(lines[2], CAPTION_KEY) ?? fail();
    return { ...plan, work: { command, drawing: { prompt, aspect: aspect as Aspect, ...said } } };
  }
  const image = lines[1]?.startsWith(IMAGE_KEY) === true ? lines[1].slice(IMAGE_KEY.length) : '';
  if (image === '') fail();
  const instruction = jsonValue(lines[2], INSTRUCTION_KEY) ?? fail();
  return { ...plan, image, work: { command, editing: { instruction, ...said } } };
}

// ---------------------------------------------------------------------------------------------------------------------
// The correction loop (R37 (c) as amended 2026-12-07, the owner: "the critic looks again after every correction",
// "let's make it 5", and "Workflows that otherwise might be a fixed simple state machine can be highly flexible with AI
// agents interacting with each other dynamically"). The script holds only the rails: at most CORRECTIONS_MAX
// corrections; the critic's look after every one, so no picture is ever delivered as the fix unchecked; each
// correction's image the build's original unless the writer deliberately names an earlier correction; the time each
// turn may take; and the honest reply. Every choice inside them — what to change, edit or draw again, on which rung,
// from which picture — is the writer's, consulted again with the critic's itemised verdict, what was tried and the
// team's lessons (its memory), and the artist runs exactly what it chose.

/** The most corrections a build gets (the owner, 2026-12-07: "it should not stop at 2 - let's make it 5"). */
export const CORRECTIONS_MAX = 5;

/**
 * The most agent posts one build makes, each consult a question and its answer: the analyst, the writer, the artist
 * and the critic; CORRECTIONS_MAX corrections of three consults each (the writer, the artist, the critic's look); one
 * consult more for the first writer consult and for each correction's, asked again (docs/plans/archive/image-team-decides.md
 * R10, R12); the artist's finish; and the reply. Past the channel's default of 32 a fifth correction and the reply were refused
 * `budget_exceeded` (release 0.2.11's gate, 2026-12-08), so each build sizes its conversation to this through the
 * team's allowance (modules/image_generation/team.json: one `build` unit) before the analyst is consulted.
 */
export const BUILD_POSTS_MAX = 2 * 4 + 2 * 3 * CORRECTIONS_MAX + 2 * (1 + CORRECTIONS_MAX) + 2 + 1;

/** Correction k's files' name (k from 1): `b<n>e`, then `b<n>e2` to `b<n>e5`. */
export const correctionName = (n: number, k: number): string => `b${String(n)}e${k === 1 ? '' : String(k)}`;

/** The seeds' step between builds: more than CORRECTIONS_MAX, so build n's corrections never meet build n + 1's. */
const SEED_SPAN = 10;

/** Correction k's seed: never the build's own (n, or a redo's base's, an earlier build's number) and never another
 * correction's, so no correction repeats a call exactly. */
export const correctionSeed = (n: number, k: number): number => (n * SEED_SPAN + k) % SEED_MAX;

/** How a correction is made (the writer's MOVE): an edit of an image, or the picture drawn again from a caption. */
export type Approach = 'edit' | 'redraw';

/** The fitting rungs above the one a correction ran on: what the writer's `better` and `best` name after it
 * (orderTarget). The artist, which holds the ladder, says them with its answer, so the director, which holds none, can
 * tell a move that comes to the same model (docs/plans/archive/image-team-decides.md R11). */
interface Above {
  readonly better: string;
  readonly best: string;
}

/** One correction made: its picture, how and on what rung, the rungs above it (none on the highest fitting), its seed,
 * the image an edit ran on, the instruction or caption, the writer's kind of miss and why, and every rung refused on
 * the way. */
interface Attempt {
  readonly name: string;
  readonly approach: Approach;
  readonly rung: string;
  readonly above?: Above;
  readonly seconds: string;
  readonly seed: number;
  readonly base?: string;
  readonly text: string;
  readonly kind: string;
  readonly why: string;
  readonly refused: readonly Refusal[];
}

/** One of the critic's looks: the picture, the verdict, its SEEN line and the items it marked met and not met. */
interface Looked {
  readonly name: string;
  readonly verdict: Verdict;
  readonly seen?: string;
  readonly met: readonly number[];
  readonly unmet: readonly number[];
}

/** The looks and the corrections so far, each in order: look i is of the build (i = 0) or of correction i. */
export interface Tries {
  readonly looked: readonly Looked[];
  readonly tried: readonly Attempt[];
}

const LOOKED_KEY = 'Looked: ';
const TRIED_KEY = 'Tried: ';

/** A look as its line: one JSON object, so a SEEN line or an instruction of any text rides on one line. */
const lookedLine = (l: Looked): string =>
  `${LOOKED_KEY}${JSON.stringify({
    name: l.name,
    verdict: l.verdict.kind,
    ...('instruction' in l.verdict ? { instruction: l.verdict.instruction } : {}),
    ...(l.seen === undefined ? {} : { seen: l.seen }),
    met: l.met,
    unmet: l.unmet,
  })}`;

/** A correction as its line, one JSON object. */
const triedLine = (a: Attempt): string =>
  `${TRIED_KEY}${JSON.stringify({
    name: a.name,
    approach: a.approach,
    rung: a.rung,
    ...(a.above === undefined ? {} : { better: a.above.better, best: a.above.best }),
    s: a.seconds,
    seed: a.seed,
    ...(a.base === undefined ? {} : { base: a.base }),
    text: a.text,
    kind: a.kind,
    why: a.why,
    refused: a.refused.map((r) => `${r.value}:${r.reason}`),
  })}`;

/** The looks' lines, then the corrections'. */
const triesLines = (tries: Tries): string[] => [...tries.looked.map(lookedLine), ...tries.tried.map(triedLine)];

/** One line's JSON object after `key`, or undefined when the line is not that key's or holds no object. */
function objectAfter(line: string, key: string): Readonly<Record<string, unknown>> | undefined {
  if (!line.startsWith(key)) return undefined;
  try {
    const value: unknown = JSON.parse(line.slice(key.length));
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isNumbers = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'number' && Number.isSafeInteger(v));
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** A look's line read back (lookedLine's inverse), or undefined when it is not one. */
function lookedOf(line: string): Looked | undefined {
  const o = objectAfter(line, LOOKED_KEY);
  if (o === undefined) return undefined;
  const { name, verdict, instruction, seen, met, unmet } = o;
  if (!isText(name) || !isNumbers(met) || !isNumbers(unmet) || (seen !== undefined && !isText(seen))) return undefined;
  let read: Verdict | undefined;
  if (verdict === 'accept' || verdict === 'none') read = { kind: verdict };
  else if ((verdict === 'revise' || verdict === 'redraw') && isText(instruction)) read = { kind: verdict, instruction };
  if (read === undefined) return undefined;
  return { name, verdict: read, ...(seen === undefined ? {} : { seen }), met, unmet };
}

/** A Tried line's rungs above its own, read back: both named, or neither; null when they are not the director's. */
function aboveRead(better: unknown, best: unknown): Above | undefined | null {
  if (better === undefined && best === undefined) return undefined;
  return isText(better) && isText(best) ? { better, best } : null;
}

/** A correction's line read back (triedLine's inverse), or undefined when it is not one. */
function triedOf(line: string): Attempt | undefined {
  const o = objectAfter(line, TRIED_KEY);
  if (o === undefined) return undefined;
  const { name, approach, rung, better, best, s, seed, base, text, kind, why, refused } = o;
  const above = aboveRead(better, best);
  const texts = [name, rung, s, text, kind, why].every(isText);
  if (!texts || (approach !== 'edit' && approach !== 'redraw') || !isTexts(refused)) return undefined;
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || (base !== undefined && !isText(base)))
    return undefined;
  if (above === null) return undefined;
  return {
    name: name as string,
    approach,
    rung: rung as string,
    ...(above === undefined ? {} : { above }),
    seconds: s as string,
    seed,
    ...(base === undefined ? {} : { base }),
    text: text as string,
    kind: kind as string,
    why: why as string,
    refused: refused.map((r) => ({ value: r.slice(0, r.indexOf(':')), reason: r.slice(r.indexOf(':') + 1) })),
  };
}

/** The looks' and corrections' lines at the end of `lines`, taken off it: what is left, and the tries in order. A line
 * with either key that does not read is left, for the caller's strict read to refuse. */
function takeTries(lines: readonly string[]): { readonly rest: string[]; readonly tries: Tries } {
  const isTry = (line: string): boolean => triedOf(line) !== undefined || lookedOf(line) !== undefined;
  const from = lines.findLastIndex((line) => !isTry(line)) + 1;
  const tail = lines.slice(from);
  return {
    rest: lines.slice(0, from),
    tries: {
      looked: tail.flatMap((line) => lookedOf(line) ?? []),
      tried: tail.flatMap((line) => triedOf(line) ?? []),
    },
  };
}

/**
 * Whether the tries are the director's own for build n: correction k named correctionName(n, k) and seeded
 * correctionSeed(n, k), never more than CORRECTIONS_MAX; look 0 of b<n> and look i of correction i; and `extra` more
 * looks than corrections — 0 in the critic's and the artist's finish consult (the look being made, or given on its own
 * lines, is the last), 1 in a correct consult (every look made).
 */
function triesFit(n: number, tries: Tries, extra: 0 | 1): boolean {
  const { looked, tried } = tries;
  if (looked.length !== tried.length + extra || tried.length > CORRECTIONS_MAX) return false;
  const named = tried.every((a, i) => a.name === correctionName(n, i + 1) && a.seed === correctionSeed(n, i + 1));
  return named && looked.every((l, i) => l.name === (i === 0 ? `b${String(n)}` : tried[i - 1]?.name));
}

/** The critic's verdict as the artist's `finish` consult carries it (R37 (c)). */
const VERDICTS = ['accept', 'none', 'redraw', 'revise'] as const;

/** The artist's `finish` consult (R37 (c)): the critic's look line's build and rungs, its last verdict, SEEN line and
 * marks on the items, why the corrections stopped before the cap when they did, and the build's body — the message,
 * the analyst's reading, an edit's image and the looks and corrections before the last look — for the reply. */
export interface FinishAsk {
  readonly look: Look;
  readonly verdict: Verdict;
  readonly seen?: string;
  readonly marks?: { readonly met: readonly number[]; readonly unmet: readonly number[] };
  readonly stopped?: string;
  readonly body: LookBody;
}

const ITEMS_KEY = 'Items: ';
const STOPPED_KEY = 'Stopped: ';

/**
 * The artist's `finish` consult: `finish b<n> <tokens>` (the look line's), the verdict, a REVISE's or REDRAW's
 * instruction, the critic's SEEN line, its marks, an edit's image, why the corrections stopped, the looks and
 * corrections, the message, then the analyst's lines, last.
 */
export function finishAsk(ask: FinishAsk): string {
  const { look, verdict, body } = ask;
  return [
    `finish b${String(look.n)} ${rungTokens(look)}`,
    `${VERDICT_KEY}${verdict.kind}`,
    ...('instruction' in verdict ? [`${INSTRUCTION_KEY}${JSON.stringify(verdict.instruction)}`] : []),
    ...(ask.seen === undefined ? [] : [`${SEEN_KEY}${JSON.stringify(ask.seen)}`]),
    ...(ask.marks === undefined ? [] : [`${ITEMS_KEY}${JSON.stringify(ask.marks)}`]),
    ...(body.edited === undefined ? [] : [`${IMAGE_KEY}${body.edited}`]),
    ...(ask.stopped === undefined ? [] : [`${STOPPED_KEY}${JSON.stringify(ask.stopped)}`]),
    ...(body.tries === undefined ? [] : triesLines(body.tries)),
    `${MESSAGE_KEY}${JSON.stringify(body.message)}`,
    ANALYST_HEADER,
    ...analysisLines(body.analysis),
  ].join('\n');
}

/** The finish consult's marks line read back, or undefined when it is not one. */
function marksOf(line: string | undefined): FinishAsk['marks'] {
  const o = objectAfter(line ?? '', ITEMS_KEY);
  return o !== undefined && isNumbers(o['met']) && isNumbers(o['unmet'])
    ? { met: o['met'], unmet: o['unmet'] }
    : undefined;
}

/** The finish consult's optional lines from `at`, each in finishAsk's order when present, and the line after them. */
function finishOptionals(
  lines: readonly string[],
  at: number,
): {
  readonly seen?: string;
  readonly marks?: NonNullable<FinishAsk['marks']>;
  readonly edited?: string;
  readonly stopped?: string;
  readonly next: number;
} {
  let next = at;
  const take = <T>(value: T | undefined): T | undefined => {
    if (value !== undefined) next += 1;
    return value;
  };
  const seen = take(jsonValue(lines[next], SEEN_KEY));
  const marks = take(marksOf(lines[next]));
  const edited = take(lines[next]?.startsWith(IMAGE_KEY) === true ? lines[next]?.slice(IMAGE_KEY.length) : undefined);
  const stopped = take(jsonValue(lines[next], STOPPED_KEY));
  return {
    ...(seen === undefined ? {} : { seen }),
    ...(marks === undefined ? {} : { marks }),
    ...(edited === undefined ? {} : { edited }),
    ...(stopped === undefined ? {} : { stopped }),
    next,
  };
}

/** The artist's `finish` consult read back (finishAsk's inverse), strictly. Throws on a text the director did not
 * write. */
export function finishAskOf(text: string): FinishAsk {
  // Unreachable: the artist is consulted for a finish only by finishAsk, and a guessed build would reply with another.
  const fail = (): never => {
    throw new Error(`the artist's finish consult is not the director's: ${text.slice(0, SHOWN)}`);
  };
  const lines = text.split('\n');
  const look = stepLineOf(lines[0] ?? '', 'finish') ?? fail();
  let at = 1;
  const kind = lines[at]?.startsWith(VERDICT_KEY) === true ? lines[at]?.slice(VERDICT_KEY.length) : undefined;
  if (kind === undefined || !(VERDICTS as readonly string[]).includes(kind)) return fail();
  at += 1;
  let verdict: Verdict = kind === 'accept' ? { kind: 'accept' } : { kind: 'none' };
  if (kind === 'revise' || kind === 'redraw') {
    const instruction = jsonValue(lines[at], INSTRUCTION_KEY) ?? fail();
    verdict = { kind, instruction };
    at += 1;
  }
  const { seen, marks, edited, stopped, next } = finishOptionals(lines, at);
  at = next;
  const message = lines.findIndex((l, i) => i >= at && l.startsWith(MESSAGE_KEY));
  if (message === -1) return fail();
  const kept = takeTries(lines.slice(at, message));
  if (kept.rest.length > 0) return fail();
  const tries = kept.tries.looked.length + kept.tries.tried.length === 0 ? undefined : kept.tries;
  if (tries !== undefined && !triesFit(look.n, tries, 0)) return fail();
  const said = jsonValue(lines[message], MESSAGE_KEY) ?? fail();
  const analysis = analysisAfter(lines, message + 1) ?? fail();
  return {
    look,
    verdict,
    ...(seen === undefined ? {} : { seen }),
    ...(marks === undefined ? {} : { marks }),
    ...(stopped === undefined ? {} : { stopped }),
    body: {
      message: said,
      analysis,
      ...(edited === undefined || edited === '' ? {} : { edited }),
      ...(tries === undefined ? {} : { tries }),
    },
  };
}

/** The artist's answer to a `generate` or `edit` consult, as the director reads it (R37 (d)): the build and the
 * critic's look line's rungs, or the line the user is told. */
export type Drew =
  { readonly ok: true; readonly n: number; readonly rungs: string } | { readonly ok: false; readonly said: string };

/** The artist's answer when it drew: `drew b<n>` and the look line's tokens. Matches "drew b3 edit=x s=9
 * quality=none"; rejects "drew b3". Tester:
 * https://regex101.com/?regex=%5Edrew%20b(%5Cd%2B)%20(%5Ba-z%5D%2B%3D%5CS%2B(%3F%3A%20%5Ba-z%5D%2B%3D%5CS%2B)*)%24&testString=drew%20b3%20edit%3Dx%20s%3D9%20quality%3Dnone%0Adrew%20b3 */
const DREW = /^drew b(\d+) ([a-z]+=\S+(?: [a-z]+=\S+)*)$/;
/** The artist's answer when it drew nothing: this, then the line the user is told. */
const FAILED = 'failed: ';

/** The artist's draw answer read (R37 (d)): its build and rungs, checked as the critic's look line, or its failure.
 * Throws on any other answer: the artist is a script, and a guessed build would reply with another. */
export function drewOf(answer: string): Drew {
  if (answer.startsWith(FAILED) && answer.length > FAILED.length)
    return { ok: false, said: answer.slice(FAILED.length) };
  const head = DREW.exec(answer);
  if (head === null) throw new Error(`the artist's answer is not one it gives: ${answer.slice(0, SHOWN)}`);
  const n = Number(head[1]);
  const rungs = head[2] ?? '';
  // The look line's own reading: tokens the critic's turn could not read back are refused here, before it is asked.
  if (stepLineOf(`look b${String(n)} ${rungs}`, 'look') === undefined)
    throw new Error(`the artist's rungs are not a look line's: ${rungs}`);
  return { ok: true, n, rungs };
}

/** A rung the critic's edit refused: matches "refused qwen-image-edit-2511 insufficient_resources"; rejects
 * "refused x". Tester:
 * https://regex101.com/?regex=%5Erefused%20(%5CS%2B)%20(%5Ba-z_%5D%2B)%24&testString=refused%20qwen-image-edit-2511%20insufficient_resources%0Arefused%20x */
const REFUSED_LINE = /^refused (\S+) ([a-z_]+)$/;
/** The ladder's head: matches "ladder default=hidream-i1-fast budget=50.1"; rejects "ladder default=x". Tester:
 * https://regex101.com/?regex=%5Eladder%20default%3D(%5CS%2B)%20budget%3D(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%24&testString=ladder%20default%3Dhidream-i1-fast%20budget%3D50.1%0Aladder%20default%3Dx */
const LADDER_HEAD = /^ladder default=(\S+) budget=(\d+(?:\.\d+)?)$/;
/** A rung's line, after the head: its id, steps, peak GiB, benchmark seconds, this host's seconds and runs (`- -` for
 * none) and whether it fits (1 or 0). Matches "z-image 50 16.5 159 212 3 1" and "hidream-i1-full 50 55 652 - - 0";
 * rejects "z-image 50 16.5 159 212 - 1" (seconds without runs). Tester:
 * https://regex101.com/?regex=%5E(%5CS%2B)%20(%5Cd%2B)%20(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F)%20(%5Cd%2B)%20(%3F%3A(%5Cd%2B)%20(%5Cd%2B)%7C-%20-)%20(%5B01%5D)%24&testString=z-image%2050%2016.5%20159%20212%203%201%0Ahidream-i1-full%2050%2055%20652%20-%20-%200%0Az-image%2050%2016.5%20159%20212%20-%201 */
const RUNG_LINE = /^(\S+) (\d+) (\d+(?:\.\d+)?) (\d+) (?:(\d+) (\d+)|- -) ([01])$/;

/** A ladder as the artist's finish answer carries it (R37 (d)): its head, then a line a rung in its order — what the
 * reply's pipeline lines read of it, and no more. */
export function ladderLines(ladder: OfferedLadder): string[] {
  return [
    `ladder default=${ladder.default} budget=${String(ladder.budgetGiB)}`,
    ...ladder.rungs.map(
      (r) =>
        `${r.value} ${String(r.steps)} ${String(r.peakGiB)} ${String(r.benchmarkSeconds)} ${
          r.hostSeconds === undefined || r.hostRuns === undefined
            ? '- -'
            : `${String(r.hostSeconds)} ${String(r.hostRuns)}`
        } ${r.fits ? '1' : '0'}`,
    ),
  ];
}

/** The ladder lines read back, or undefined when they are not ladderLines' own: a head, one rung or more, its default
 * among them. Only what the reply reads is carried: the argument is `pipeline` and a rung's summary is its id. */
function ladderOf(lines: readonly string[]): OfferedLadder | undefined {
  const head = LADDER_HEAD.exec(lines[0] ?? '');
  const rungs = lines.slice(1).map((l) => RUNG_LINE.exec(l));
  if (head === null || rungs.length === 0 || rungs.some((r) => r === null)) return undefined;
  const offered = rungs.flatMap((r) =>
    r === null
      ? []
      : [
          {
            value: r[1] ?? '',
            steps: Number(r[2]),
            peakGiB: Number(r[3]),
            benchmarkSeconds: Number(r[4]),
            ...(r[5] === undefined ? {} : { hostSeconds: Number(r[5]), hostRuns: Number(r[6]) }),
            summary: r[1] ?? '',
            fits: r[7] === '1',
          },
        ],
  );
  const fallback = head[1] ?? '';
  if (!offered.some((r) => r.value === fallback)) return undefined;
  return { argument: 'pipeline', default: fallback, budgetGiB: Number(head[2]), rungs: offered };
}

// ---------------------------------------------------------------------------------------------------------------------
// The writer's correction (R37 (c) as amended 2026-12-07): consulted again with everything a choice needs.

/** What a correction starts from besides the pictures, from the build records: the caption, shape and generate rung
 * the picture was drawn with — the build's own, or for an edit of a drawn build that build's — and an edit build's own
 * instruction. */
interface Basis {
  readonly caption?: string;
  readonly aspect?: Aspect;
  readonly pipeline?: string;
  readonly instruction?: string;
}

/** The writer's `correct` consult: the build's look line, its body with every look made so far — the job's own memory:
 * each correction's approach, rung, seed, image and the critic's marks on it — the basis, and the team's notes. */
export interface CorrectAsk {
  readonly look: Look;
  readonly body: LookBody & { readonly tries: Tries };
  readonly basis: Basis;
  /** The team's `Note:` lines, whole (docs/plans/archive/image-team-decides.md R5); empty when it has none for what is missed. */
  readonly notes: readonly string[];
  /** Why the writer is asked this again (image-team-decides R10); absent the first time. */
  readonly again?: string;
}

const BASIS_KEY = 'Basis: ';
const RUNGS_KEY = 'Rungs: ';
/** The line before the message in the writer's `correct` consult, which ends it. */
const CORRECT_REQUEST = 'Correct the picture for this request: ';

/**
 * What the team knows of the rungs' ability to make a kind of change, given to the writer with every correction:
 * measured on the studio, never guessed — the probe of 2026-12-08 (docs/plans/archive/image-generation.md A72;
 * evals/image-correction/results/37de32c93…-probe/): the UFO request of 2026-12-07 on b18, once on each edit rung and
 * once as a redraw, each picture looked at.
 */
export const RUNG_NOTES =
  'Asked to move a centred UFO and the Space Needle to the side (one try each, 2026-12-08): firered-image-edit-1-1 moved both and kept the scene; joyai-image-edit moved both but turned the ground to dust; hidream-o1 moved both but redrew the skyline; longcat-image-edit and qwen-image-edit-2511 moved only the UFO; qwen-image-edit-2511-lightning, the default edit, moved nothing; omnigen-v1 barely moved them and broke the Needle. A redraw on hidream-i1-full placed both as asked but lost the skyline.';

/** A basis as its line, its keys always in this order, so a consult asked again (docs/plans/archive/image-team-decides.md R10),
 * whose basis was read back from the first (basisOf), is the same text: built from the records, an edit's instruction
 * came first (the gate's fixture suite at bc5c5f277). */
const basisLine = ({ caption, aspect, pipeline, instruction }: Basis): string =>
  `${BASIS_KEY}${JSON.stringify({ caption, aspect, pipeline, instruction })}`;

/**
 * The writer's `correct` consult: its step and the look line's tokens; an edit's image; the basis; every look and
 * correction so far; the team's notes; the rung notes; the analyst's lines; the Sides line when an item names no side;
 * the Asked again line when it is asked again (image-team-decides R10); then the message, last.
 */
export function correctAsk(ask: CorrectAsk): string {
  const { look, body } = ask;
  return [
    `correct b${String(look.n)} ${rungTokens(look)}`,
    ...(body.edited === undefined ? [] : [`${IMAGE_KEY}${body.edited}`]),
    basisLine(ask.basis),
    ...triesLines(body.tries),
    ...ask.notes,
    `${RUNGS_KEY}${RUNG_NOTES}`,
    ANALYST_HEADER,
    ...analysisLines(body.analysis),
    ...sidesLines(body.analysis),
    ...againLines(ask.again),
    `${CORRECT_REQUEST}${body.message}`,
  ].join('\n');
}

/** A basis line read back, or undefined when it is not one. */
function basisOf(line: string | undefined): Basis | undefined {
  const o = objectAfter(line ?? '', BASIS_KEY);
  if (o === undefined) return undefined;
  const { caption, aspect, pipeline, instruction } = o;
  if (![caption, pipeline, instruction].every((v) => v === undefined || isText(v))) return undefined;
  if (aspect !== undefined && (!isText(aspect) || !ASPECTS.includes(aspect))) return undefined;
  return {
    ...(caption === undefined ? {} : { caption: caption as string }),
    ...(aspect === undefined ? {} : { aspect: aspect as Aspect }),
    ...(pipeline === undefined ? {} : { pipeline: pipeline as string }),
    ...(instruction === undefined ? {} : { instruction: instruction as string }),
  };
}

/** The writer's `correct` consult read back (correctAsk's inverse), strictly. Throws on a text the director did not
 * write. */
export function correctAskOf(text: string): CorrectAsk {
  // Unreachable: the writer is consulted to correct only by correctAsk, and a guessed build would correct another.
  const fail = (): never => {
    throw new Error(`the writer's correct consult is not the director's: ${text.slice(0, SHOWN)}`);
  };
  const at = lineAt(text, CORRECT_REQUEST);
  if (at === -1) return fail();
  const lines = text.slice(0, at).split('\n').slice(0, -1);
  const look = stepLineOf(lines[0] ?? '', 'correct') ?? fail();
  let next = 1;
  const edited = lines[next]?.startsWith(IMAGE_KEY) === true ? lines[next]?.slice(IMAGE_KEY.length) : undefined;
  if (edited !== undefined) next += 1;
  const basis = basisOf(lines[next]) ?? fail();
  const header = lines.indexOf(ANALYST_HEADER, next + 1);
  if (header === -1) return fail();
  const notes = lines.slice(next + 1, header).filter((l) => !l.startsWith(RUNGS_KEY));
  const said = notes.filter((l) => l.startsWith(NOTE_LINE_KEY));
  if (!said.every((l) => readNoteLine(l) !== undefined)) return fail();
  const kept = takeTries(notes.filter((l) => !l.startsWith(NOTE_LINE_KEY)));
  if (kept.rest.length > 0 || !triesFit(look.n, kept.tries, 1)) return fail();
  const asked = withoutAgain(lines.slice(header + 1));
  const { lines: analyst, sides } = withoutSides(asked.lines);
  if (analyst.some((l) => l.startsWith(SIDES_KEY))) fail();
  const read = analysisOf(analyst.join('\n'));
  if (!read.ok || !sidesFit(read.analysis, sides)) return fail();
  return {
    look,
    body: {
      message: text.slice(at + CORRECT_REQUEST.length),
      analysis: read.analysis,
      ...(edited === undefined || edited === '' ? {} : { edited }),
      tries: kept.tries,
    },
    basis,
    notes: said,
    ...(asked.again === undefined ? {} : { again: asked.again }),
  };
}

/** The writer's choice for the next correction: edit or draw again; the rung, `same`, `better`, `best` or a ladder id;
 * the image an edit starts from, `original` or an earlier correction it judged better (`original` for a redraw, which
 * starts from none); a redraw's shape; its kind of miss and why; and the instruction or caption. */
export interface Move {
  readonly approach: Approach;
  readonly rung: string;
  readonly base: string;
  readonly aspect?: Aspect;
  readonly kind: string;
  readonly why: string;
  readonly text: string;
}

/** A move's line's key, read as tolerantly as the analyst's. Matches "MOVE: edit", "**Rung:** better" and "why: x";
 * rejects "MOVES: edit". Tester:
 * https://regex101.com/?regex=%5E%5B*_%60%5D*(kind%7Cmove%7Crung%7Cbase%7Cshape%7Cwhy)%5B*_%60%5D*%5Cs*%3A&testString=MOVE%3A%20edit%0A**Rung%3A**%20better%0Awhy%3A%20x%0AMOVES%3A%20edit&flags=i */
const MOVE_KEY = /^[*_`]*(kind|move|rung|base|shape|why)[*_`]*\s*:/i;
/** A rung's token: matches "better" and "qwen-image-edit-2511"; rejects "a better one". Tester:
 * https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9.-%5D*%24&testString=better%0Aqwen-image-edit-2511%0Aa%20better%20one */
const RUNG_TOKEN = /^[a-z0-9][a-z0-9.-]*$/;
/** A move's base: `original`, or a correction by its name, perhaps as its file. Matches "original", "b3e" and
 * "b3e2.png"; rejects "b3". Tester:
 * https://regex101.com/?regex=%5E(%3F%3Aoriginal%7C(b%5Cd%2Be%5B2-5%5D%3F)(%3F%3A%5C.png)%3F)%24&testString=original%0Ab3e%0Ab3e2.png%0Ab3 */
const MOVE_BASE = /^(?:original|(b\d+e[2-5]?)(?:\.png)?)$/;

/** The `/channel/` a path opens with: matches "/channel/" in "/channel/b4.png"; rejects "b4.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2F&testString=%2Fchannel%2Fb4.png%0Ab4.png */
const CHANNEL_ROOT = /^\/channel\//;
/** A PNG's extension: matches ".png" in "b4.png"; rejects "b4.jpg". Tester:
 * https://regex101.com/?regex=%5C.png%24&testString=b4.png%0Ab4.jpg */
const PNG_END = /\.png$/;

/** Whether a BASE value names the picture at `path` (docs/plans/archive/image-team-decides.md R11): its path in the channel, or
 * its file's name, each with or without `/channel/` and `.png`, in any case. */
function namesPicture(value: string, path: string): boolean {
  const bare = (name: string): string => name.toLowerCase().replace(CHANNEL_ROOT, '').replace(PNG_END, '');
  return [path, fileOf(path)].some((name) => bare(name) === bare(value));
}

/** The keys only a correction's answer gives, which a caption's or an instruction's never does. */
const CORRECTION_KEYS = new Set(['kind', 'move', 'base']);

/** Whether an answer to a `caption` or `instruct` consult has the form of a correction, a KIND, MOVE or BASE line among
 * its lines (image-team-decides R10): the gate of release 0.2.12 sent one to the image model as the edit. */
const isCorrectionForm = (answer: string): boolean =>
  answer.split('\n').some((line) => CORRECTION_KEYS.has((MOVE_KEY.exec(line.trim())?.[1] ?? '').toLowerCase()));

/** The writer's correction read (R37 (c) as amended 2026-12-07): MOVE (edit or redraw) and the instruction or
 * caption are required; RUNG `same`, BASE `original` and KIND `other` when not given, WHY empty; each key once. A
 * redraw starts from a caption, not a picture, so its BASE is never read, whatever it says (image-team-decides R11:
 * the gate of release 0.2.12 stopped two builds whose redraw named the redo's base). An edit's BASE that names
 * `original`, the path of the picture its consult gives as the original, is `original` (R11 as amended 2026-12-11: the
 * writer copied its consult's Image line). What is wrong is said, never guessed past. */
export function moveOf(
  answer: string,
  original?: string,
): { readonly ok: true; readonly move: Move } | { readonly ok: false; readonly why: string } {
  const lines = answer
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !FENCE.test(l));
  const keyed = lines.map((line) => ({ line, key: MOVE_KEY.exec(line) }));
  const values = new Map<string, string>();
  keyed.forEach(({ line, key }) => {
    if (key !== null) values.set((key[1] ?? '').toLowerCase(), oneLine(unwrapped(line.slice(key[0].length), true)));
  });
  const approach = values.get('move')?.toLowerCase();
  const based = approach !== 'redraw';
  const names = keyed
    .flatMap(({ key }) => (key === null ? [] : [(key[1] ?? '').toLowerCase()]))
    .filter((name) => based || name !== 'base');
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) return { ok: false, why: `its ${twice.toUpperCase()} line is given twice` };
  if (approach !== 'edit' && approach !== 'redraw')
    return { ok: false, why: `its MOVE line, ${values.get('move') ?? 'none'}, is neither edit nor redraw` };
  const rung = (values.get('rung') ?? 'same').toLowerCase();
  if (!RUNG_TOKEN.test(rung)) return { ok: false, why: `its RUNG line, ${rung}, is no rung` };
  const given = based ? (values.get('base') ?? 'original') : 'original';
  const named = original !== undefined && namesPicture(given, original);
  const base = MOVE_BASE.exec(named ? 'original' : given.toLowerCase());
  if (base === null)
    return { ok: false, why: `its BASE line, ${values.get('base') ?? ''}, is neither original nor a correction` };
  const shape = values.get('shape')?.toLowerCase();
  if (shape !== undefined && !ASPECTS.includes(shape))
    return { ok: false, why: `its SHAPE line, ${shape}, is none of ${ASPECTS.join(', ')}` };
  const text = commandText(
    oneLine(
      keyed
        .filter(({ key }) => key === null)
        .map(({ line }) => line)
        .join(' '),
    ),
  );
  if (text === '') return { ok: false, why: `it gives no ${approach === 'edit' ? 'instruction' : 'caption'}` };
  return {
    ok: true,
    move: {
      approach,
      rung,
      base: base[1] ?? 'original',
      ...(shape === undefined ? {} : { aspect: shape as Aspect }),
      kind: (values.get('kind') ?? 'other').toLowerCase(),
      why: values.get('why') ?? '',
      text,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The artist's correction: exactly what the writer chose.

/** What the artist is asked to make: the writer's move, its rung token measured from `from` (the rung the last picture
 * of that approach ran on), an edit's image as a path and a redraw's shape. */
interface Order {
  readonly approach: Approach;
  readonly rung: string;
  readonly from?: string;
  readonly image?: string;
  readonly aspect?: Aspect;
  readonly text: string;
  readonly kind: string;
  readonly why: string;
}

/** The artist's `correct` consult: the look line, the order, and the body with every look made so far. */
export interface ArtistCorrect {
  readonly look: Look;
  readonly order: Order;
  readonly body: LookBody & { readonly tries: Tries };
}

const ORDER_KEY = 'Order: ';

/** The artist's `correct` consult: `correct b<n> <tokens>`, the order, an edit's image, the looks and corrections, the
 * message, then the analyst's lines, last. */
function artistCorrectAsk(ask: ArtistCorrect): string {
  const { look, body } = ask;
  return [
    `correct b${String(look.n)} ${rungTokens(look)}`,
    `${ORDER_KEY}${JSON.stringify(ask.order)}`,
    ...(body.edited === undefined ? [] : [`${IMAGE_KEY}${body.edited}`]),
    ...triesLines(body.tries),
    `${MESSAGE_KEY}${JSON.stringify(body.message)}`,
    ANALYST_HEADER,
    ...analysisLines(body.analysis),
  ].join('\n');
}

/** An order's line read back, or undefined when it is not one: an edit with its image, a redraw with none. */
function orderOf(line: string | undefined): Order | undefined {
  const o = objectAfter(line ?? '', ORDER_KEY);
  if (o === undefined) return undefined;
  const { approach, rung, from, image, aspect, text, kind, why } = o;
  if (![rung, text, kind, why].every(isText) || ![from, image].every((v) => v === undefined || isText(v)))
    return undefined;
  if ((approach !== 'edit' && approach !== 'redraw') || (approach === 'edit') !== (image !== undefined))
    return undefined;
  if (aspect !== undefined && (!isText(aspect) || !ASPECTS.includes(aspect))) return undefined;
  return {
    approach,
    rung: rung as string,
    ...(from === undefined ? {} : { from: from as string }),
    ...(image === undefined ? {} : { image: image as string }),
    ...(aspect === undefined ? {} : { aspect: aspect as Aspect }),
    text: text as string,
    kind: kind as string,
    why: why as string,
  };
}

/** The artist's `correct` consult read back (artistCorrectAsk's inverse), strictly. Throws on a text the director did
 * not write. */
export function artistCorrectOf(text: string): ArtistCorrect {
  // Unreachable: the artist is asked to correct only by artistCorrectAsk, and a guessed order would draw another.
  const fail = (): never => {
    throw new Error(`the artist's correct consult is not the director's: ${text.slice(0, SHOWN)}`);
  };
  const lines = text.split('\n');
  const look = stepLineOf(lines[0] ?? '', 'correct') ?? fail();
  const order = orderOf(lines[1]) ?? fail();
  let at = 2;
  const edited = lines[at]?.startsWith(IMAGE_KEY) === true ? lines[at]?.slice(IMAGE_KEY.length) : undefined;
  if (edited !== undefined) at += 1;
  const message = lines.findIndex((l, i) => i >= at && l.startsWith(MESSAGE_KEY));
  if (message === -1) return fail();
  const kept = takeTries(lines.slice(at, message));
  if (kept.rest.length > 0 || !triesFit(look.n, kept.tries, 1)) return fail();
  const said = jsonValue(lines[message], MESSAGE_KEY) ?? fail();
  const analysis = analysisAfter(lines, message + 1) ?? fail();
  return {
    look,
    order,
    body: {
      message: said,
      analysis,
      ...(edited === undefined || edited === '' ? {} : { edited }),
      tries: kept.tries,
    },
  };
}

/**
 * The rung an order aims at on its ladder (R14 as the writer words it): `same` the `from` rung (the ladder's default
 * when the ladder does not hold it), `better` the next fitting rung above it (the highest fitting when none is above),
 * `best` the highest fitting rung, an id that rung; undefined for an id the ladder does not hold. The rung that runs is
 * then chooseRung's, stepping down past refusals as every build does.
 */
export function orderTarget(ladder: OfferedLadder, rung: string, from: string | undefined): string | undefined {
  const held = (value: string | undefined): boolean => ladder.rungs.some((r) => r.value === value);
  const anchor = from !== undefined && held(from) ? from : ladder.default;
  const fitting = ladder.rungs.filter((r) => r.fits);
  const top = (fitting.at(-1) ?? ladder.rungs.at(-1))?.value;
  if (rung === 'same') return anchor;
  if (rung === 'best') return top;
  if (rung === 'better') {
    const at = ladder.rungs.findIndex((r) => r.value === anchor);
    return (ladder.rungs.slice(at + 1).find((r) => r.fits) ?? { value: top }).value;
  }
  return held(rung) ? rung : undefined;
}

/** The fitting rungs above `rung` on its ladder, as the writer's `better` and `best` name them from it (orderTarget);
 * undefined on the highest fitting rung, from which both name it. */
function rungsAbove(ladder: OfferedLadder, rung: string): Above | undefined {
  const better = orderTarget(ladder, 'better', rung);
  const best = orderTarget(ladder, 'best', rung);
  return better === undefined || best === undefined || best === rung ? undefined : { better, best };
}

/** The artist's answer to a correction: `edited b<n>e<k> edit=<rung> s=<seconds> seed=<seed>` or `redrew … generate=…`,
 * with `better=<rung> best=<rung>` when a fitting rung is above it (rungsAbove), then a `refused <rung> <reason>` line
 * for each rung refused on the way. Matches "edited b3e edit=x s=9 seed=31" and "redrew b3e2 generate=y s=40 seed=32
 * better=z best=z"; rejects "edited b3 edit=x s=9 seed=31" and "edited b3e edit=x s=9 seed=31 better=z". Tester:
 * https://regex101.com/?regex=%5E(edited%7Credrew)%20(b%5Cd%2Be%5B2-5%5D%3F)%20(edit%7Cgenerate)%3D(%5CS%2B)%20s%3D(%5CS%2B)%20seed%3D(%5Cd%2B)(%3F%3A%20better%3D(%5CS%2B)%20best%3D(%5CS%2B))%3F%24&testString=edited%20b3e%20edit%3Dx%20s%3D9%20seed%3D31%0Aredrew%20b3e2%20generate%3Dy%20s%3D40%20seed%3D32%20better%3Dz%20best%3Dz%0Aedited%20b3%20edit%3Dx%20s%3D9%20seed%3D31%0Aedited%20b3e%20edit%3Dx%20s%3D9%20seed%3D31%20better%3Dz */
const MADE_HEAD =
  /^(edited|redrew) (b\d+e[2-5]?) (edit|generate)=(\S+) s=(\S+) seed=(\d+)(?: better=(\S+) best=(\S+))?$/;

/** The artist's answer when it made a correction (MADE_HEAD's form): its head, then each rung refused on the way. */
export function correctedAnswer(
  approach: Approach,
  name: string,
  rung: string,
  seconds: string,
  seed: number,
  refused: readonly Refusal[],
  above?: Above,
): string {
  const [verb, command] = approach === 'edit' ? ['edited', 'edit'] : ['redrew', 'generate'];
  const higher = above === undefined ? '' : ` better=${above.better} best=${above.best}`;
  return [
    `${verb} ${name} ${command}=${rung} s=${seconds} seed=${String(seed)}${higher}`,
    ...refused.map((r) => `refused ${r.value} ${r.reason}`),
  ].join('\n');
}

/** A correction the artist made, as the director reads its answer: the rung and those above it, the seconds and every
 * rung refused; or the line it failed with. */
export type Corrected =
  | {
      readonly ok: true;
      readonly rung: string;
      readonly above?: Above;
      readonly seconds: string;
      readonly refused: readonly Refusal[];
    }
  | { readonly ok: false; readonly said: string };

/** The artist's correction answer read for correction `name` with `seed` by `approach`. Throws on any other answer. */
export function correctedOf(answer: string, name: string, seed: number, approach: Approach): Corrected {
  if (answer.startsWith(FAILED) && answer.length > FAILED.length)
    return { ok: false, said: answer.slice(FAILED.length) };
  const fail = (): never => {
    throw new Error(`the artist's correction answer is not one it gives for ${name}: ${answer.slice(0, SHOWN)}`);
  };
  const [first = '', ...rest] = answer.split('\n');
  const head = MADE_HEAD.exec(first) ?? fail();
  const verb = approach === 'edit' ? ['edited', 'edit'] : ['redrew', 'generate'];
  if (head[1] !== verb[0] || head[3] !== verb[1] || head[2] !== name || Number(head[6]) !== seed) return fail();
  const refused = rest.map((l) => {
    const m = REFUSED_LINE.exec(l) ?? fail();
    return { value: m[1] ?? '', reason: m[2] ?? '' };
  });
  const [better, best] = [head[7], head[8]];
  const above = better === undefined || best === undefined ? {} : { above: { better, best } };
  return { ok: true, rung: head[4] ?? '', ...above, seconds: head[5] ?? '', refused };
}

/** A build's record read straight from its path, as a redo's base is (R29), or why it cannot be. */
async function recordAt(
  context: Context,
  name: string,
): Promise<{ readonly ok: true; readonly record: BaseRecord } | { readonly ok: false; readonly reason: string }> {
  const read = await recordText(context, `/channel/${name}.json`);
  return read.ok ? baseRecordOf(read.line) : read;
}

/** A drawn record's caption, shape and rung. */
const drawnBasis = (record: BaseRecord): Basis =>
  record.command === 'generate' ? { caption: record.prompt, aspect: record.aspect, pipeline: record.pipeline } : {};

/**
 * The basis of build n's corrections, from the records: its own when it was drawn; for an edit, its instruction and,
 * when it edited a build that was drawn, that build's caption, shape and rung. A record that cannot be read is logged
 * `director.record_unreadable` at warn and gives nothing: the writer then has no caption to draw again from.
 */
async function correctionBasis(context: Context, n: number, edited: string | undefined): Promise<Basis> {
  const unread = (file: string, reason: string): Basis => {
    context.log.warn('director.record_unreadable', { file, reason });
    return {};
  };
  const own = await recordAt(context, `b${String(n)}`);
  if (!own.ok) return unread(`b${String(n)}.json`, own.reason);
  if (own.record.command === 'generate') return drawnBasis(own.record);
  const source = edited === undefined ? undefined : BUILD_IMAGE.exec(edited)?.[1];
  const from = source === undefined ? undefined : await recordAt(context, source);
  if (from === undefined) return { instruction: own.record.instruction };
  const drawn = from.ok ? drawnBasis(from.record) : unread(`${source ?? ''}.json`, from.reason);
  return { instruction: own.record.instruction, ...drawn };
}

// ---------------------------------------------------------------------------------------------------------------------
// The finish and the reply.

/** The artist's answer to a `finish` consult, as the director reads it (R37 (d)): the ladder of the command the user
 * asked for, from which the director writes the reply's pipeline lines. The finish runs nothing since 2026-12-07: the
 * corrections are the writer's and the artist's `correct`. */
export interface Finished {
  readonly ladder: OfferedLadder;
}

/** The finish answer's first line. Matches "kept b3"; rejects "kept b3e". Tester:
 * https://regex101.com/?regex=%5Ekept%20(b%5Cd%2B)%24&testString=kept%20b3%0Akept%20b3e */
const KEPT = /^kept (b\d+)$/;

/** The artist's finish answer (R37 (d)): its head `kept b<n>`, then the user's command's ladder (ladderLines). */
export function finishAnswer(head: readonly string[], ladder: OfferedLadder): string {
  return [...head, ...ladderLines(ladder)].join('\n');
}

/** The artist's finish answer read (R37 (d)), for build `b`. Throws on any other answer, or one for another build. */
export function finishedOf(answer: string, b: string): Finished {
  const lines = answer.split('\n');
  const ladder = KEPT.exec(lines[0] ?? '')?.[1] === b ? ladderOf(lines.slice(1)) : undefined;
  if (ladder === undefined)
    throw new Error(`the artist's finish answer is not one it gives for ${b}: ${answer.slice(0, SHOWN)}`);
  return { ladder };
}

/** The critic's last look, from the finish consult's own lines: of the last correction, or of the build. */
const lastLook = (ask: FinishAsk): Looked => ({
  name: pictureOf(ask.look.n, ask.body.tries),
  verdict: ask.verdict,
  ...(ask.seen === undefined ? {} : { seen: ask.seen }),
  met: ask.marks?.met ?? [],
  unmet: ask.marks?.unmet ?? [],
});

/** Every look, in order: the build's, then each correction's. */
const looksOf = (ask: FinishAsk): Looked[] => [...(ask.body.tries?.looked ?? []), lastLook(ask)];

/** Whether the build went into the correction loop: a correction made, the critic's REVISE or REDRAW standing, or the
 * corrections stopped. A build the critic accepted at once, or gave no verdict on, replies as before. */
const corrected = (ask: FinishAsk): boolean =>
  (ask.body.tries?.tried.length ?? 0) > 0 ||
  ask.stopped !== undefined ||
  ask.verdict.kind === 'revise' ||
  ask.verdict.kind === 'redraw';

/**
 * The picture the reply leads with (R37 (c) as amended 2026-12-07): the one the critic accepted; else the closest
 * attempt — the picture with the most items the critic marked met, the earliest of equals, so the build's own picture
 * when no mark tells them apart.
 */
function headlineOf(ask: FinishAsk): string {
  const looks = looksOf(ask);
  const last = looks.at(-1) as Looked;
  if (last.verdict.kind === 'accept') return last.name;
  return looks.reduce((best, l) => (l.met.length > best.met.length ? l : best), looks[0] as Looked).name;
}

/** The reply's files' names, in the order drawn, the headline moved last: the page shows the last as the picture
 * (applications R109, R110), the others along the way. */
function replyNames(ask: FinishAsk): string[] {
  const drawn = [`b${String(ask.look.n)}`, ...(ask.body.tries?.tried ?? []).map((a) => a.name)];
  const headline = headlineOf(ask);
  return [...drawn.filter((name) => name !== headline), headline];
}

/** A count of corrections in words. */
const corrections = (k: number): string => `${String(k)} correction${k === 1 ? '' : 's'}`;

/** A SEEN line's opening, which seenOf always writes: matches "SEEN: " in "SEEN: a mug"; rejects "a mug". Tester:
 * https://regex101.com/?regex=%5ESEEN%3A%5Cs*&testString=SEEN%3A%20a%20mug%0Aa%20mug */
const SEEN_OPENING = /^SEEN:\s*/;

/** A SEEN line's sentence, its `SEEN:` dropped, for a line that is not the reply's critic line. */
const sentence = (seen: string | undefined): string => (seen ?? 'no SEEN line').replace(SEEN_OPENING, '');

/** A look's verdict in words, and the items it marked not met. */
function verdictWords(look: Looked): string {
  const words: Record<Verdict['kind'], string> = {
    accept: 'accepted',
    none: 'no verdict',
    revise: `asked: ${'instruction' in look.verdict ? look.verdict.instruction : ''}`,
    redraw: `asked to draw it again: ${'instruction' in look.verdict ? look.verdict.instruction : ''}`,
  };
  const named = look.unmet.map((k) => `ITEM ${String(k)}`).join(', ');
  const unmet = look.unmet.length === 0 ? '' : ` (not met: ${named})`;
  return `${words[look.verdict.kind]}${unmet}`;
}

/** One correction's line: its picture, how it was made, on what, its seed, and the writer's why. */
function attemptLine(a: Attempt, k: number): string {
  const how = a.approach === 'edit' ? `edited ${imageWords(a.base ?? '')}` : 'drawn again from a caption';
  const why = a.why === '' ? '' : ` — ${a.why}`;
  return `Correction ${String(k)} (${a.name}): ${how} with ${a.rung} in ${a.seconds} s, seed ${String(a.seed)}${why}`;
}

/** The history: each look in order, each correction before the look of it. */
function historyLines(ask: FinishAsk): string[] {
  const tried = ask.body.tries?.tried ?? [];
  return looksOf(ask).flatMap((look, i) => {
    const attempt = tried[i - 1];
    const seen = `The critic on ${look.name}: ${sentence(look.seen)} — ${verdictWords(look)}`;
    return attempt === undefined ? [seen] : [attemptLine(attempt, i), seen];
  });
}

/** The verdict line after the critic's line (R37 (c) as amended 2026-12-07): ACCEPT naming the picture after its
 * corrections; else plainly not what was asked, the items still not met, and the closest attempt shown. */
function statusLine(ask: FinishAsk, items: readonly string[]): string {
  const last = lastLook(ask);
  const k = corrections(ask.body.tries?.tried.length ?? 0);
  if (last.verdict.kind === 'accept') return `ACCEPT: ${last.name}, after ${k}.`;
  const unmet = last.unmet.map((n) => `ITEM ${String(n)}: ${items[n - 1] ?? ''}`).join('; ');
  let why = `the critic gave no verdict on ${last.name} after ${k}`;
  if ('instruction' in last.verdict)
    why =
      unmet === ''
        ? `after ${k} the critic still asks: ${last.verdict.instruction}`
        : `after ${k} the critic still finds these not met: ${unmet}`;
  return `REVISE: not what you asked for — ${why}. The picture shown is the closest attempt, ${headlineOf(ask)}.png; it is not what you asked for.`;
}

/** What to say next when the build is not what was asked. */
const NEXT_STEP = 'To try again: ask for it drawn again, saying where each thing should be, or name another model.';

/**
 * The reply's text (R15, R37 (e)): how the request was read (R31); R32's switch line; R24's line; the critic's line;
 * then, for a build that went into the correction loop (R37 (c) as amended 2026-12-07), the verdict line, why the
 * corrections stopped, the next step when it is not what was asked; then the artist's lines, the history of looks and
 * corrections after the first.
 */
function replyText(ask: FinishAsk, done: Finished): string {
  const { look, body } = ask;
  const used = look.generate ?? look.edit;
  const tried = body.tries?.tried ?? [];
  const report = reportLines({
    ladder: done.ladder,
    used,
    seconds: look.seconds,
    quality: look.quality,
    ...(look.asked === undefined ? {} : { asked: look.asked }),
    ...(look.instead === undefined ? {} : { instead: look.instead }),
    refused: [...look.refused, ...tried.flatMap((a) => a.refused)],
  });
  const head = [
    readAsLine(body.analysis, body.edited),
    ...(look.instead === undefined ? [] : [switchLine(body.analysis, used, look.instead)]),
    ...(look.other === undefined
      ? []
      : [
          otherLine(
            {
              value: look.other,
              command: look.generate === undefined ? 'edit' : 'generate',
              image: `${headlineOf(ask)}.png`,
            },
            used,
            tried.filter((a) => a.approach === 'edit').map((a) => a.rung),
          ),
        ]),
  ];
  if (!corrected(ask)) {
    const critic =
      ask.verdict.kind === 'accept'
        ? (ask.seen ?? 'The critic accepted the image.')
        : `${ask.seen ?? 'The critic looked at the image'} — the critic gave no verdict, so the image stands as drawn.`;
    return [...head, critic, ...report].join('\n');
  }
  const last = lastLook(ask);
  const accepted = last.verdict.kind === 'accept';
  return [
    ...head,
    last.seen ?? `The critic looked at ${last.name}.`,
    statusLine(ask, body.analysis.items ?? []),
    ...(ask.stopped === undefined ? [] : [`Corrections stopped: ${ask.stopped}.`]),
    ...(accepted ? [] : [NEXT_STEP]),
    ...report.slice(0, 1),
    ...historyLines(ask),
    ...report.slice(1),
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// The director's turns.

/**
 * Posts one line to the user's conversation: every end that returns no files says why, and the remedy. Once the
 * analyst's reading has been checked, `readAs` is its `Read as:` line, which the post opens with, the line said after it
 * (R31 as amended 2026-11-05: on the studio a writer that passed was said alone, and the user could not see that the
 * request had been read as a new picture); before it, there is no reading to show.
 */
async function say(context: Context, delivery: Delivery, text: string, readAs?: string): Promise<void> {
  await context.post({
    conversation: delivery.message.conversation,
    kind: 'output',
    text: readAs === undefined ? text : `${readAs}\n${text}`,
  });
}

/**
 * Consults `member` at its handle on the channel now, from the roster (a member that rejoined is renumbered). A member
 * not on the channel, or a refused consult, is said to the user, never guessed past (PRINCIPLES §9, §11), under
 * `readAs` when the reading has been checked.
 */
async function consult(
  context: Context,
  delivery: Delivery,
  member: string,
  text: string,
  readAs?: string,
): Promise<void> {
  const to = (await context.roster()).find((agent) => memberOf(agent.handle) === member)?.handle;
  if (to === undefined) {
    context.log.warn('director.member_missing', { member });
    await say(context, delivery, `${member} is not on the channel — send your message again`, readAs);
    return;
  }
  const result = await context.consult({ delivery: delivery.deliveryId, requests: [{ to, text }] });
  if (!result.ok) {
    context.log.warn('director.consult_refused', { to, reason: result.reason });
    await say(context, delivery, `consult refused (${to}): ${result.reason} — send your message again`, readAs);
  }
}

/** What an item asks of the model: where a thing goes in the picture (placementOf), or anything else. */
const kindOf = (item: string): ItemKind => (placementOf(item) === undefined ? 'other' : 'placement');

/** Each item's kind, in order. */
const kindsOf = (analysis: Analysis): ItemKind[] => (analysis.items ?? []).map(kindOf);

/** The team's notes (docs/plans/archive/image-team-decides.md R3). Both packs' team.json declare them (R1), so a launch without
 * them is a defect. */
function notesOf(context: Context): NonNullable<Context['notes']> {
  if (context.notes === undefined) throw new Error("the image team's team.json declares no notes");
  return context.notes;
}

/** Why a notes request threw, its cause's words after its own: the harness's refusal, its 10,000 ms bound, or a
 * connection that failed. */
function requestProblem(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/** Writes one note: why it was not written — its values are not the store's, the daemon refused it, or the request
 * threw — or undefined. */
async function unwritten(notes: NonNullable<Context['notes']>, note: NoteWrite): Promise<string | undefined> {
  const problem = noteValueProblem({ ...note, conversation: '' }, 'server');
  if (problem !== undefined) return problem;
  try {
    const answer = await notes.write(note);
    return answer.ok ? undefined : `${answer.reason}: ${answer.detail}`;
  } catch (error) {
    return requestProblem(error);
  }
}

/**
 * Writes what a look said of the model that drew its picture (docs/plans/archive/image-team-decides.md R2, R3), at most one note
 * a kind. One that is not written is logged `director.note_unwritten` at warn and the build goes on: the notes help a
 * later choice, and are never this build's input.
 */
async function noteLook(context: Context, look: NotedLook): Promise<void> {
  const notes = notesOf(context);
  await Promise.all(
    outcomeNotes(look).map(async (note) => {
      const reason = await unwritten(notes, note);
      if (reason === undefined) return;
      const outcome = note.text.slice(note.text.indexOf('=') + 1);
      context.log.warn('director.note_unwritten', { kind: note.kind, key: note.key, outcome, reason });
    }),
  );
}

/** The most notes of a kind a read gives: the notes route's own most (src/shared/notes.ts). */
const NOTES_READ = 50;

/** The newest notes of one kind (docs/plans/archive/image-team-decides.md R4), or undefined when the read failed, which is logged
 * `director.notes_unread` at warn. */
async function notesRead(context: Context, kind: ItemKind): Promise<readonly TeamNote[] | undefined> {
  const notes = notesOf(context);
  let reason: string;
  try {
    const answer = await notes.read({ kinds: [NOTE_KINDS[kind]], scopes: ['server'], limit: NOTES_READ });
    if (answer.ok) return answer.value.notes;
    reason = `${answer.reason}: ${answer.detail}`;
  } catch (error) {
    reason = requestProblem(error);
  }
  context.log.warn('director.notes_unread', { kind: NOTE_KINDS[kind], reason });
  return undefined;
}

/**
 * The writer's `Note:` lines for a consult about `kinds`, on the models of `commands` (docs/plans/archive/image-team-decides.md
 * R4, R5): the newest notes of each kind read at once and counted in builds. A note the director does not write is
 * logged `director.note_unread` at warn and not counted; when a read fails the consult goes with no line. The models in
 * `gone` (modelsGone), which no command here can run, have none.
 */
async function notesFor(
  context: Context,
  commands: readonly NoteCommand[],
  kinds: readonly ItemKind[],
  gone: readonly string[] = [],
): Promise<string[]> {
  const reads = await Promise.all(kinds.map((kind) => notesRead(context, kind)));
  const { counts, unread } = buildsOf(reads.flatMap((read) => read ?? []));
  unread.forEach(({ kind, key, text, evidence }) => {
    context.log.warn('director.note_unread', { kind, key, text, evidence });
  });
  const held = counts.filter((c) => !gone.includes(`${c.command}:${c.rung}`));
  return reads.includes(undefined) ? [] : noteLines(held, commands, kinds);
}

/**
 * Sizes the build's conversation to BUILD_POSTS_MAX agent posts through the team's allowance, one `build` unit. A refusal
 * is said to the user and the build is not started, so no build runs short of its posts; any other failure is thrown.
 */
async function sizeBuild(context: Context, delivery: Delivery): Promise<boolean> {
  try {
    await context.size({ units: { build: 1 } });
    return true;
  } catch (error) {
    if (!(error instanceof HarnessRequestError)) throw error;
    context.log.warn('director.size_refused', { error: error.message });
    await say(context, delivery, `the build could not be sized (${error.message}) — send your message again`);
    return false;
  }
}

/**
 * A user message (R27): the two checks that run nothing — two images attached, or no text — answered before anything
 * is read; then the channel listed once, its build records read (R23) and its upload folders listed, and the analyst
 * consulted first, with the message, its attachments, the history and the uploads.
 */
async function started(delivery: Delivery, context: Context): Promise<void> {
  const message = delivery.message.text.trim();
  const attachments = delivery.message.attachments ?? [];
  const bare = editRequest(message, attachments, new Set());
  if (bare.kind === 'two_images') {
    await say(context, delivery, 'attach one image to edit');
    return;
  }
  if (message === '') {
    await say(
      context,
      delivery,
      bare.kind === 'edit' ? 'say what to change in the image' : 'say what the image should show',
    );
    return;
  }
  if (!(await sizeBuild(context, delivery))) return;
  const root = await channelFiles(context);
  const [past, uploads] = await Promise.all([history(context, root, message), uploadImages(context, root)]);
  await consult(
    context,
    delivery,
    ANALYST,
    analystAsk({ attached: attachments.map((a) => a.path), history: past, uploads, message }),
  );
}

/** Asks the artist for a build (R37 (c)), under the checked reading's `Read as:` line. */
async function toArtist(context: Context, delivery: Delivery, ask: ArtistAsk): Promise<void> {
  await consult(context, delivery, ARTIST, artistAsk(ask), readAsLine(ask.analysis, ask.image));
}

/**
 * The analyst's answer (R28): read strictly and checked against the channel; a failure is expected data, logged
 * `director.analysis_refused` at warn and said to the user naming the line and the value, and nothing runs. A redo on
 * another model (R32) with no change goes to the artist at once, its base's caption and shape or instruction kept, the
 * writer not consulted — there is nothing to write; the artist says when no rung but its base's fits (R37 (c)). Else
 * the writer is consulted for the case (R29), with what the team's notes say of the models of its command at the kinds of
 * thing asked for (docs/plans/archive/image-team-decides.md R4, R5).
 */
async function analysed(
  delivery: Delivery,
  context: Context,
  message: string,
  attached: readonly string[],
  answer: string,
): Promise<void> {
  const read = analysisOf(answer);
  const checked = read.ok ? await checkedAnalysis(context, read.analysis, message, attached) : read;
  if (!checked.ok) {
    context.log.warn('director.analysis_refused', { why: checked.why });
    await say(context, delivery, `${checked.why} — send your message again`);
    return;
  }
  const { plan } = checked;
  const ask: WriterAsk = { ...plan, message };
  const kept = plan.redo?.from !== undefined && noChange(plan.analysis) ? plan.redo : undefined;
  if (kept?.caption !== undefined && kept.aspect !== undefined) {
    await toArtist(context, delivery, {
      ...ask,
      work: {
        command: 'generate',
        drawing: { prompt: kept.caption, aspect: kept.aspect, quality: 'default', stated: true },
      },
    });
    return;
  }
  if (kept?.instruction !== undefined) {
    await toArtist(context, delivery, {
      ...ask,
      work: { command: 'edit', editing: { instruction: kept.instruction, quality: 'default', stated: true } },
    });
    return;
  }
  const command = stepOf(plan.analysis) === 'caption' ? 'generate' : 'edit';
  const notes = await notesFor(context, [command], kindsHeld(kindsOf(plan.analysis)));
  await consult(context, delivery, WRITER, writerAsk({ ...ask, notes }), readAsLine(plan.analysis, plan.image));
}

/**
 * Asks the writer its consult again, `text` the same but for its Asked again line (docs/plans/archive/image-team-decides.md
 * R10), logged `director.asked_again` at warn. A consult is asked again once: the one sent carries that line, so the
 * turn that reads its answer knows it, the director keeping nothing. `build` is `none` before the artist has numbered
 * one.
 */
async function askAgain(
  context: Context,
  delivery: Delivery,
  asked: {
    readonly build: string;
    readonly step: 'caption' | 'instruct' | 'correct';
    readonly why: string;
    readonly text: string;
    readonly readAs: string;
  },
): Promise<void> {
  context.log.warn('director.asked_again', { build: asked.build, step: asked.step, why: asked.why });
  await consult(context, delivery, WRITER, asked.text, asked.readAs);
}

/** Asks the writer a build's first consult again (askAgain). */
const askFirstAgain = (context: Context, delivery: Delivery, ask: WriterAsk, why: string): Promise<void> =>
  askAgain(context, delivery, {
    build: 'none',
    step: stepOf(ask.analysis),
    why,
    text: writerAsk({ ...ask, again: why }),
    readAs: readAsLine(ask.analysis, ask.image),
  });

/** Why a `caption` answer cannot be used (image-team-decides R10), as the writer is told it, or undefined. */
function captionProblem(answer: string): string | undefined {
  if (isCorrectionForm(answer)) return 'it answers a correction, and this consult asks for a caption';
  const header = captionHeader(answer);
  if (header === undefined) return 'it gives no shape line (SHAPE: square, portrait or landscape)';
  return commandText(header.caption) === '' ? 'it gives no caption' : undefined;
}

/** Why an `instruct` answer cannot be used (image-team-decides R10), as the writer is told it, or undefined. */
function instructionProblem(answer: string): string | undefined {
  if (isCorrectionForm(answer)) return 'it answers a correction, and this consult asks for an instruction';
  return commandText(qualityOf(answer).rest) === '' ? 'it gives no instruction' : undefined;
}

/** The writer's shape, quality and caption: the artist asked to draw it; an answer that cannot be used asked again
 * once (image-team-decides R10), then what is missing said, an answer still in the form of a correction as no
 * caption. */
async function captioned(delivery: Delivery, context: Context, ask: WriterAsk, answer: string): Promise<void> {
  const problem = ask.again === undefined ? captionProblem(answer) : undefined;
  if (problem !== undefined) return askFirstAgain(context, delivery, ask, problem);
  const readAs = readAsLine(ask.analysis, ask.image);
  const corrects = isCorrectionForm(answer);
  const header = captionHeader(answer);
  if (header === undefined && !corrects) {
    await say(
      context,
      delivery,
      'the writer gave no shape line (SHAPE: square, portrait or landscape) — send your message again',
      readAs,
    );
    return;
  }
  const prompt = header === undefined || corrects ? '' : commandText(header.caption);
  if (header === undefined || prompt === '') {
    await say(context, delivery, 'the writer gave no caption — send your message again', readAs);
    return;
  }
  await toArtist(context, delivery, {
    ...ask,
    work: {
      command: 'generate',
      drawing: { prompt, aspect: header.aspect, quality: header.quality, stated: header.stated },
    },
  });
}

/** The writer's quality and instruction for an edit (R13, R29): the artist asked to make the edit; an answer that
 * cannot be used asked again once (image-team-decides R10), then the missing instruction said, an answer still in the
 * form of a correction among them. */
async function instructed(delivery: Delivery, context: Context, ask: WriterAsk, answer: string): Promise<void> {
  const problem = ask.again === undefined ? instructionProblem(answer) : undefined;
  if (problem !== undefined) return askFirstAgain(context, delivery, ask, problem);
  const header = qualityOf(answer);
  const instruction = isCorrectionForm(answer) ? '' : commandText(header.rest);
  if (instruction === '') {
    await say(
      context,
      delivery,
      'the writer gave no edit instruction — send your message again',
      readAsLine(ask.analysis, ask.image),
    );
    return;
  }
  await toArtist(context, delivery, {
    ...ask,
    work: { command: 'edit', editing: { instruction, quality: header.quality, stated: header.stated } },
  });
}

/** Asks the artist to finish the build: the reply's pipeline lines are its (R37 (d)). */
async function toFinish(context: Context, delivery: Delivery, ask: FinishAsk): Promise<void> {
  await consult(context, delivery, ARTIST, finishAsk(ask), readAsLine(ask.body.analysis, ask.body.edited));
}

/** The critic's marks as a finish consult carries them: only on a reading with items. */
const marksFor = (look: Looked, items: readonly string[]): Pick<FinishAsk, 'marks'> =>
  items.length === 0 ? {} : { marks: { met: look.met, unmet: look.unmet } };

/**
 * The finish of a correction loop that stops before the cap (R37 (c) as amended 2026-12-07): the writer's choice
 * unreadable or naming no picture, or a member that did not answer, or a correction that failed. The last look stands
 * as the critic gave it, and the reply says why the corrections stopped.
 */
function stoppedAsk(look: Look, body: LookBody & { readonly tries: Tries }, why: string): FinishAsk {
  const latest = body.tries.looked.at(-1) as Looked;
  const tries = { looked: body.tries.looked.slice(0, -1), tried: body.tries.tried };
  const rest = {
    message: body.message,
    analysis: body.analysis,
    ...(body.edited === undefined ? {} : { edited: body.edited }),
  };
  return {
    look,
    verdict: latest.verdict,
    ...(latest.seen === undefined ? {} : { seen: latest.seen }),
    ...marksFor(latest, body.analysis.items ?? []),
    stopped: why,
    body: { ...rest, ...(tries.tried.length === 0 ? {} : { tries }) },
  };
}

/** A look as its notes need it (docs/plans/archive/image-team-decides.md R2): the last correction's picture, command and rung,
 * with the marks of the look it answered; else the build's own, on the rung the look line names for it. */
function notedLook(look: Look, body: LookBody, latest: Looked): NotedLook {
  const correction = body.tries?.tried.at(-1);
  const answered = body.tries?.looked.at(-1);
  const own = { command: look.generate === undefined ? 'edit' : 'generate', rung: look.generate ?? look.edit } as const;
  const drew =
    correction === undefined
      ? own
      : ({ command: correction.approach === 'edit' ? 'edit' : 'generate', rung: correction.rung } as const);
  return {
    picture: latest.name,
    ...drew,
    kinds: kindsOf(body.analysis),
    marks: latest,
    accepted: latest.verdict.kind === 'accept',
    ...(answered === undefined ? {} : { answered }),
  };
}

/**
 * The critic's verdict (R15, R30, R37 (c) as amended 2026-12-07), read with its marks on the items: an ACCEPT, no
 * verdict, or the fifth correction judged asks the artist to finish; a REVISE or REDRAW before the cap consults the
 * writer again to choose the next correction, with every look and correction so far, the basis from the records and the
 * team's notes on what is not met. Any verdict but none is first noted for the model that drew the picture
 * (docs/plans/archive/image-team-decides.md R2).
 */
async function judged(delivery: Delivery, context: Context, ask: string, answer: string): Promise<void> {
  const look = lookOf([{ text: ask }]);
  const body = lookBodyOf(ask);
  const seen = seenOf(answer);
  const items = body.analysis.items ?? [];
  const { verdict, met, unmet } = judgementOf(answer, items);
  const latest: Looked = {
    name: pictureOf(look.n, body.tries),
    verdict,
    ...(seen === undefined ? {} : { seen }),
    met,
    unmet,
  };
  if (verdict.kind !== 'none') await noteLook(context, notedLook(look, body, latest));
  const tries = body.tries ?? { looked: [], tried: [] };
  const again = (verdict.kind === 'revise' || verdict.kind === 'redraw') && tries.tried.length < CORRECTIONS_MAX;
  if (!again) {
    await toFinish(context, delivery, {
      look,
      verdict,
      ...(seen === undefined ? {} : { seen }),
      ...marksFor(latest, items),
      body,
    });
    return;
  }
  const basis = await correctionBasis(context, look.n, body.edited);
  const missed = kindsOfItems(kindsOf(body.analysis), unmet);
  const notes = await notesFor(context, ['generate', 'edit'], missed, look.gone);
  const every = { ...body, tries: { looked: [...tries.looked, latest], tried: tries.tried } };
  await consult(
    context,
    delivery,
    WRITER,
    correctAsk({ look, body: every, basis, notes }),
    readAsLine(body.analysis, body.edited),
  );
}

/** The rung the writer's `same` and `better` are measured from (R37 (c) as amended 2026-12-07): the last correction's
 * of that approach; else for an edit the look line's edit rung, for a redraw the build's or its edited build's
 * generate rung. */
function fromRung(look: Look, tried: readonly Attempt[], basis: Basis, approach: Approach): string | undefined {
  const last = tried.filter((a) => a.approach === approach).at(-1)?.rung;
  if (last !== undefined) return last;
  return approach === 'edit' ? look.edit : (look.generate ?? basis.pipeline);
}

/** The writer's answer to a `correct` consult as the artist's order, or why it cannot be one: `again` as the writer is
 * told it, `stop` as the reply says it once the writer was asked again. */
function orderFrom(
  asked: CorrectAsk,
  answer: string,
):
  { readonly ok: true; readonly order: Order } | { readonly ok: false; readonly again: string; readonly stop: string } {
  const { look, body, basis } = asked;
  const b = `b${String(look.n)}`;
  const original = body.edited ?? `/channel/${b}.png`;
  const read = moveOf(answer, original);
  if (!read.ok) return { ok: false, again: read.why, stop: `the writer's correction could not be read: ${read.why}` };
  const { move } = read;
  const made = body.tries.tried.some((a) => a.name === move.base);
  const chosenImage = made ? `/channel/${move.base}.png` : undefined;
  const image = move.base === 'original' ? original : chosenImage;
  if (move.approach === 'edit' && image === undefined) {
    const why = `chose to edit ${move.base}, which is no correction of ${b} made so far`;
    return { ok: false, again: `it ${why}`, stop: `the writer ${why}` };
  }
  const from = fromRung(look, body.tries.tried, basis, move.approach);
  return {
    ok: true,
    order: {
      approach: move.approach,
      rung: move.rung,
      ...(from === undefined ? {} : { from }),
      ...(move.approach === 'edit' ? { image } : { aspect: move.aspect ?? basis.aspect ?? 'square' }),
      text: move.text,
      kind: move.kind,
      why: move.why,
    },
  };
}

/** A model's id among the words of RUNG_NOTES, hyphenated as every one there is. Matches "qwen-image-edit-2511" and
 * "omnigen-v1"; rejects "moved" and "2026-12-08". Tester:
 * https://regex101.com/?regex=%5Cb%5Ba-z%5D%5Ba-z0-9%5D*(%3F%3A-%5Ba-z0-9%5D%2B)%2B&testString=qwen-image-edit-2511%0Aomnigen-v1%0Amoved%0A2026-12-08&flags=g */
const NOTED_MODEL = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+/g;

/**
 * The models a `correct` consult shows the writer (docs/plans/archive/image-team-decides.md R10), the only ids it can know: the
 * look line's rungs, the Basis line's, each Tried line's with those above it and those refused, each Note line's and the
 * Rungs line's. Read where each line names a model, never as words: a Note line's `other` is a kind, not a model, and
 * was the RUNG the writer gave at bc5c5f277 (the gate's t2i-fx-m on the studio).
 */
function modelsShown({ look, body, basis, notes }: CorrectAsk): ReadonlySet<string | undefined> {
  return new Set([
    ...[look.generate, look.edit, look.asked, look.other, look.instead, basis.pipeline],
    ...look.refused.map((r) => r.value),
    ...body.tries.tried.flatMap((a) => [a.rung, a.above?.better, a.above?.best, ...a.refused.map((r) => r.value)]),
    ...notes.map((line) => readNoteLine(line)?.rung),
    ...(RUNG_NOTES.match(NOTED_MODEL) ?? []),
  ]);
}

/** The RUNG words that name a model by its place on the ladder, not by its id. */
const RUNG_WORDS = new Set(['same', 'better', 'best']);

/** A move's words as two moves are compared: one space for any run of it, in lower case. */
const wordsOf = (text: string): string => oneLine(text).toLowerCase();

/**
 * The correction an order is the same as (docs/plans/archive/image-team-decides.md R11), by its number, the earliest, or
 * undefined: the same approach, rung, image and words. The order's rung token is resolved as the artist resolves it
 * (orderTarget), from the last correction of its approach — `same` its rung, `better` and `best` the rungs above it
 * (Above), or its own on the highest fitting rung, an id itself.
 */
function sameAs(order: Order, tried: readonly Attempt[]): number | undefined {
  const last = tried.filter((a) => a.approach === order.approach).at(-1);
  if (last === undefined) return undefined;
  const named = new Map([
    ['same', last.rung],
    ['better', last.above?.better ?? last.rung],
    ['best', last.above?.best ?? last.rung],
  ]);
  const rung = named.get(order.rung) ?? order.rung;
  const at = tried.findIndex(
    (a) =>
      a.approach === order.approach &&
      a.rung === rung &&
      a.base === order.image &&
      wordsOf(a.text) === wordsOf(order.text),
  );
  return at === -1 ? undefined : at + 1;
}

/**
 * The writer's correction (R37 (c) as amended 2026-12-07; docs/plans/archive/image-team-decides.md R10, R11): read strictly and
 * checked against the rails — an edit starts from the build's original image, or a correction already made that the
 * writer names. One that cannot be used, or whose RUNG names no model the consult shows, or that repeats an earlier
 * correction, is asked again once; then the first stops the corrections, said in the reply, the second goes to the
 * artist, whose ladder decides (no such pipeline stops the corrections), and the third runs on its own new seed, logged `director.same_move` at
 * warn. A choice that runs is logged `director.correction_chosen` at info with the writer's why, and asked of the
 * artist exactly as chosen.
 */
async function chosen(delivery: Delivery, context: Context, ask: string, answer: string): Promise<void> {
  const asked = correctAskOf(ask);
  const { look, body } = asked;
  const b = `b${String(look.n)}`;
  const readAs = readAsLine(body.analysis, body.edited);
  const again = (why: string): Promise<void> =>
    askAgain(context, delivery, { build: b, step: 'correct', why, text: correctAsk({ ...asked, again: why }), readAs });
  const taken = orderFrom(asked, answer);
  if (!taken.ok) {
    if (asked.again === undefined) return again(taken.again);
    return toFinish(context, delivery, stoppedAsk(look, body, taken.stop));
  }
  const { order } = taken;
  if (asked.again === undefined && !RUNG_WORDS.has(order.rung) && !modelsShown(asked).has(order.rung))
    return again(`its RUNG line, ${order.rung}, names no model this consult shows`);
  const correction = body.tries.tried.length + 1;
  const same = sameAs(order, body.tries.tried);
  if (same !== undefined) {
    if (asked.again === undefined)
      return again(`the same words on the same model from the same picture as correction ${String(same)}`);
    context.log.warn('director.same_move', { build: b, correction, same });
  }
  context.log.info('director.correction_chosen', {
    build: b,
    correction,
    kind: order.kind,
    approach: order.approach,
    rung: order.rung,
    image: order.image ?? 'none',
    why: order.why,
  });
  await consult(context, delivery, ARTIST, artistCorrectAsk({ look, order, body }), readAs);
}

/**
 * The reply's files: every picture the build drew, in replyNames' order — the build's own and its corrections as
 * drawn, the headline moved last (applications R109, 2026-12-05: the owner asked to see the pictures along the way;
 * R37 (e) as amended 2026-12-07) — then the headline's record; never a preview. One record, not each picture's: a
 * build of five corrections draws six pictures, and six with their records were 12 files, past the 10 a reply returns
 * (MAX_FILES_PER_MESSAGE), so its reply was refused whole (release 0.2.11's gate, 2026-12-08). Each record stays in the
 * channel, where the history reads it; at most 7 files.
 */
export function replyFiles(names: readonly string[]): string[] {
  const headline = names.at(-1);
  if (headline === undefined) throw new Error('a reply names at least one picture');
  return [...names.map((name) => `/channel/${name}.png`), `/channel/${headline}.json`];
}

/** The reply: replyFiles, its text R15's lines; a refusal said with the text. */
async function reply(delivery: Delivery, context: Context, names: readonly string[], text: string): Promise<void> {
  const files = replyFiles(names);
  const posted = await context.replyWithFiles({ conversation: delivery.message.conversation, text, files });
  if (!posted.ok) await say(context, delivery, `${text} — the files were refused: ${posted.reason}`);
}

/**
 * Notes which picture a corrected build's reply shows (R37 (c) as amended 2026-12-07, R1-DESIGN-001): the history of a
 * later message says it, so a follow-up such as "make the mug bigger" edits the picture the user saw, not the newest
 * correction. A refused write is logged `director.shown_unwritten` at warn and the reply still goes: the history then
 * says what it said before the director noted it.
 */
async function noteShown(context: Context, n: number, picture: string): Promise<void> {
  const written = await tool(context, 'write_file', {
    path: `/channel/${shownFile(n)}`,
    content: shownText(n, picture),
  });
  let error: unknown;
  try {
    error = (JSON.parse(written) as { error?: unknown }).error;
  } catch {
    throw new Error(`write_file answered no JSON: ${written.slice(0, SHOWN)}`);
  }
  if (error !== undefined)
    context.log.warn('director.shown_unwritten', {
      build: `b${String(n)}`,
      reason: typeof error === 'string' ? error : JSON.stringify(error),
    });
}

/**
 * The artist's answer (R37 (d)): to a build, the critic consulted on what it drew, or its failure said under the
 * reading; to a correction, the critic consulted on it — every correction is looked at, so none is delivered unchecked
 * (R37 (c) as amended 2026-12-07) — or, when it failed, the finish with why; to a finish, the reply with every picture
 * drawn, the headline last.
 */
async function fromArtist(delivery: Delivery, context: Context, ask: string, answer: string): Promise<void> {
  if (ask.startsWith('finish ')) {
    const finish = finishAskOf(ask);
    const done = finishedOf(answer, `b${String(finish.look.n)}`);
    if (corrected(finish)) await noteShown(context, finish.look.n, headlineOf(finish));
    await reply(delivery, context, replyNames(finish), replyText(finish, done));
    return;
  }
  if (ask.startsWith('correct ')) {
    const { look, order, body } = artistCorrectOf(ask);
    const k = body.tries.tried.length + 1;
    const name = correctionName(look.n, k);
    const seed = correctionSeed(look.n, k);
    const made = correctedOf(answer, name, seed, order.approach);
    if (!made.ok) {
      await toFinish(context, delivery, stoppedAsk(look, body, made.said));
      return;
    }
    const attempt: Attempt = {
      name,
      approach: order.approach,
      rung: made.rung,
      ...(made.above === undefined ? {} : { above: made.above }),
      seconds: made.seconds,
      seed,
      ...(order.image === undefined ? {} : { base: order.image }),
      text: order.text,
      kind: order.kind,
      why: order.why,
      refused: made.refused,
    };
    const tries = { looked: body.tries.looked, tried: [...body.tries.tried, attempt] };
    await consult(
      context,
      delivery,
      CRITIC,
      lookAsk(look.n, body.message, rungTokens(look), body.analysis, body.edited, tries),
      readAsLine(body.analysis, body.edited),
    );
    return;
  }
  const made = artistAskOf(ask);
  const readAs = readAsLine(made.analysis, made.image);
  const drew = drewOf(answer);
  if (!drew.ok) {
    await say(context, delivery, drew.said, readAs);
    return;
  }
  await consult(
    context,
    delivery,
    CRITIC,
    lookAsk(drew.n, made.message, drew.rungs, made.analysis, made.work.command === 'edit' ? made.image : undefined),
    readAs,
  );
}

/**
 * The finish a gather no member answered asks for inside the correction loop (R37 (c) as amended 2026-12-07): the
 * writer's or the artist's `correct`, or the critic's look at a correction; the pictures drawn are then delivered with
 * why the corrections stopped, never lost. Undefined for any other gather, which is said as before.
 */
function unansweredInLoop(from: string, ask: string): FinishAsk | undefined {
  if (from === WRITER && ask.startsWith('correct ')) {
    const { look, body } = correctAskOf(ask);
    return stoppedAsk(look, body, 'the writer did not answer');
  }
  if (from === ARTIST && ask.startsWith('correct ')) {
    const { look, body } = artistCorrectOf(ask);
    return stoppedAsk(look, body, 'the artist did not answer');
  }
  if (from !== CRITIC) return undefined;
  const body = lookBodyOf(ask);
  if (body.tries === undefined) return undefined;
  const look = lookOf([{ text: ask }]);
  return {
    look,
    verdict: { kind: 'none' },
    stopped: `the critic did not answer about ${pictureOf(look.n, body.tries)}`,
    body,
  };
}

/**
 * The checked reading's `Read as:` line a gather's own consult carries (R31 as amended 2026-11-05): the writer's, the
 * artist's and the critic's, each read back strictly from the director's own text; none for the analyst's, which
 * comes before any reading, or for a member not in the build.
 */
function readAsOf(from: string, ask: string): string | undefined {
  if (from === WRITER) {
    if (ask.startsWith('correct ')) {
      const { body } = correctAskOf(ask);
      return readAsLine(body.analysis, body.edited);
    }
    const written = writerAskOf(ask);
    return readAsLine(written.analysis, written.image);
  }
  if (from === ARTIST) {
    if (ask.startsWith('finish ') || ask.startsWith('correct ')) {
      const { body } = ask.startsWith('finish ') ? finishAskOf(ask) : artistCorrectOf(ask);
      return readAsLine(body.analysis, body.edited);
    }
    const made = artistAskOf(ask);
    return readAsLine(made.analysis, made.image);
  }
  if (from === CRITIC) {
    const body = lookBodyOf(ask);
    return readAsLine(body.analysis, body.edited);
  }
  return undefined;
}

/**
 * One of the director's deliveries: a user message starts a build; a gather continues it from the member that
 * answered, from that member's own consult text alone (each carries what its turn needs; the gather's `earlier` texts
 * are cut). It runs no command and holds no ladder: the artist does (R37).
 */
async function director(delivery: Delivery, context: Context): Promise<void> {
  const mark = delivery.message.call;
  if (mark === undefined || mark.role !== 'gather') return started(delivery, context);
  const from = memberOf(mark.answers[0]?.from ?? mark.requests[0]?.to ?? '');
  const answer = mark.answers.find((a) => a.outcome === 'answered')?.text ?? '';
  const ask = mark.requests[0]?.text ?? '';
  // A gather no member answered — a timed-out or passed consult — is expected data, said with its remedy: the
  // harness refuses an empty post, and the user would be left unanswered. The writer's, the artist's and the critic's
  // consults carry the checked reading, said first (R31 as amended); the analyst's comes before any.
  if (answer.trim() === '') {
    const stopped = unansweredInLoop(from, ask);
    if (stopped !== undefined) return toFinish(context, delivery, stopped);
    await say(context, delivery, `${from} did not answer — send your message again`, readAsOf(from, ask));
    return;
  }
  if (from === ANALYST) return analysed(delivery, context, analystMessageOf(ask), analystAttachedOf(ask), answer);
  if (from === WRITER) {
    if (ask.startsWith('correct ')) return chosen(delivery, context, ask, answer);
    const written = writerAskOf(ask);
    return stepOf(written.analysis) === 'instruct'
      ? instructed(delivery, context, written, answer)
      : captioned(delivery, context, written, answer);
  }
  if (from === ARTIST) return fromArtist(delivery, context, ask, answer);
  if (from === CRITIC) return judged(delivery, context, ask, answer);
  await say(context, delivery, `an answer from ${from}, who is not in this build — send your message again`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The artist's turns (R37): the two commands, the pipeline choice and the build number.

/** Why a redo on another model runs nothing (R32; docs/plans/archive/image-team-decides.md R13), as its log event and the line
 * said: no rung better, or faster, than its base's fits, when that was asked for, or no rung but its base's. Undefined
 * when it has a rung to run on, a named one among them, and for any other build. */
function nothingToRun(
  plan: Plan,
  ladders: Ladders,
  message: string,
  quality: Quality,
): { readonly event: 'artist.no_better_rung' | 'artist.no_other_rung'; readonly why: string } | undefined {
  const from = plan.redo?.from;
  if (from === undefined || plan.analysis.case === 'new' || 'image' in plan.analysis) return undefined;
  const { base } = plan.analysis;
  const command = plan.analysis.case === 'redo-generate' ? 'generate' : 'edit';
  const ladder = ladders[command];
  if (aimOf(ladder, message, quality, plan.redo).target !== undefined) return undefined;
  if (rungsBeyond(ladder, quality, from) === undefined)
    return {
      event: 'artist.no_other_rung',
      why: `no ${command} pipeline but ${from}, which ${base} ran on, fits this machine (${String(ladder.budgetGiB)} GiB for it), so nothing was run`,
    };
  const asked = quality === 'faster' ? 'faster' : 'better';
  return {
    event: 'artist.no_better_rung',
    why: `no ${asked} ${command} pipeline than ${from}, which ${base} ran on, fits this machine, so nothing was run — name a model to try it on another`,
  };
}

/** The critic's look line's `other` (R24): a rung of the other command's ladder the message names, when it names one. */
function otherOf(own: OfferedLadder, other: OfferedLadder, message: string): { readonly other?: string } {
  const named = otherRung(own, other, message);
  return named === undefined ? {} : { other: named };
}

/** What every command of a build carries for its record (R29): the user's message as one line (none when nothing is
 * left of it), the case, and a redo's base. */
function recordArgs(message: string, analysis: Analysis): Record<string, unknown> {
  const request = commandText(oneLine(message));
  return {
    ...(request === '' ? {} : { request }),
    case: analysis.case,
    ...('base' in analysis ? { base: analysis.base } : {}),
  };
}

/** A build's command, run on its rung: its rung and seconds, or the line said to the user. */
type Built =
  | { readonly ok: true; readonly rung: Rung; readonly seconds: string; readonly refused: readonly Refusal[] }
  | { readonly ok: false; readonly why: string };

async function build(
  context: Context,
  command: 'generate' | 'edit',
  name: string,
  ladder: OfferedLadder,
  pick: RungPick,
  args: Record<string, unknown>,
): Promise<Built> {
  const laddered = await runLaddered(context, name, ladder, pick, args);
  if (laddered.ran === undefined) return { ok: false, why: noRungLeft(command, ladder, laddered.refused) };
  const result = resultOf(laddered.ran.content);
  const seconds = secondsOf(command === 'generate' ? 'GENERATED' : 'EDITED', result.stdout);
  if (result.exit_code !== 0 || seconds === undefined) return { ok: false, why: failureLine(result) };
  return { ok: true, rung: laddered.ran.rung, seconds, refused: laddered.refused };
}

/** The critic's look line's `asked` and `instead` (R14, R32): the target when another rung ran, and a redo on another
 * model's base's pipeline. */
const aimTokens = (aim: Aim, ran: string): { readonly asked?: string; readonly instead?: string } => ({
  ...(aim.target === undefined || aim.target === ran ? {} : { asked: aim.target }),
  ...(aim.from === undefined ? {} : { instead: aim.from }),
});

/** The most models a build's look line names as gone: the artist's answer stays within a call's characters. */
const GONE_MAX = 3;

/**
 * The models the team's notes favour and this launch's ladders no longer hold, each as its notes' key, those with the
 * most builds first, at most GONE_MAX. The notes outlive a rung the catalogue drops, and the writer is told to choose a
 * model they favour (docs/plans/archive/image-team-decides.md R5), which would end the corrections when no command can run it.
 * Only the artist holds the ladders, so it says them on the build's look line and the director leaves them out of the
 * `correct` consults. A read that fails names none, logged by notesRead.
 */
async function modelsGone(context: Context, ladders: Ladders): Promise<{ readonly gone?: readonly string[] }> {
  const reads = await Promise.all((['placement', 'other'] as const).map((kind) => notesRead(context, kind)));
  const { counts } = buildsOf(reads.flatMap((read) => read ?? []));
  const lacking = counts
    .filter((c) => c.made > c.missed && !ladders[c.command].rungs.some((r) => r.value === c.rung))
    .sort((a, b) => b.made + b.missed - (a.made + a.missed))
    .map((c) => `${c.command}:${c.rung}`);
  const gone = [...new Set(lacking)].slice(0, GONE_MAX);
  return gone.length === 0 ? {} : { gone };
}

/** A generate build: the rungs, the build number from the listing, generate on its rung (a redo's on its base's
 * seed); the answer `drew b<n>` and the critic's rungs, or `failed:` and the line. */
async function drawn(
  context: Context,
  names: CommandNames,
  ladders: Ladders,
  ask: WriterAsk,
  drawing: Drawing,
): Promise<string> {
  const { message } = ask;
  const aim = aimOf(ladders.generate, message, drawing.quality, ask.redo);
  if (aim.pick(new Set()) === undefined)
    return `${FAILED}generate failed: ${noRungLeft('generate', ladders.generate, [])}`;
  const editTarget = targetOf(ladders.edit, message, drawing.quality).target;
  const n = await nextBuild(context);
  const b = `b${String(n)}`;
  const built = await build(context, 'generate', names.generate, ladders.generate, aim.pick, {
    prompt: drawing.prompt,
    aspect: drawing.aspect,
    seed: ask.redo?.seed ?? n,
    out: '/channel/',
    name: b,
    ...recordArgs(message, ask.analysis),
  });
  if (!built.ok) return `${FAILED}generate failed for ${b}: ${built.why}`;
  const rungs = rungTokens({
    generate: built.rung.value,
    edit: chooseRung(ladders.edit, editTarget, new Set())?.value ?? editTarget,
    seconds: built.seconds,
    quality: drawing.stated ? drawing.quality : 'none',
    ...aimTokens(aim, built.rung.value),
    ...otherOf(ladders.generate, ladders.edit, message),
    refused: built.refused,
    ...(await modelsGone(context, ladders)),
  });
  return `drew ${b} ${rungs}`;
}

/** An edit build: its rung, the build number, edit of the plan's image on that rung (a redo-edit's on its base's
 * seed); answered as a generate's build is. */
async function edited(
  context: Context,
  names: CommandNames,
  ladders: Ladders,
  ask: WriterAsk,
  editing: Editing,
): Promise<string> {
  const { message } = ask;
  // Unreachable: artistAskOf reads an edit consult only with its image.
  if (ask.image === undefined) throw new Error("the artist's edit consult names no image");
  const aim = aimOf(ladders.edit, message, editing.quality, ask.redo);
  if (aim.pick(new Set()) === undefined) return `${FAILED}edit failed: ${noRungLeft('edit', ladders.edit, [])}`;
  const n = await nextBuild(context);
  const b = `b${String(n)}`;
  const built = await build(context, 'edit', names.edit, ladders.edit, aim.pick, {
    image: ask.image,
    instruction: editing.instruction,
    seed: ask.redo?.seed ?? n,
    out: '/channel/',
    name: b,
    ...recordArgs(message, ask.analysis),
  });
  if (!built.ok) return `${FAILED}edit failed for ${b}: ${built.why}`;
  const rungs = rungTokens({
    edit: built.rung.value,
    seconds: built.seconds,
    quality: editing.stated ? editing.quality : 'none',
    ...aimTokens(aim, built.rung.value),
    ...otherOf(ladders.edit, ladders.generate, message),
    refused: built.refused,
    ...(await modelsGone(context, ladders)),
  });
  return `drew ${b} ${rungs}`;
}

/**
 * A build the director asked for (R37 (c)): a redo's base's rung kept only when its command's ladder still holds it
 * (R29), a redo on another model with no rung to run on said (nothingToRun, logged as its event at info), else drawn or
 * edited.
 */
async function made(context: Context, names: CommandNames, ladders: Ladders, ask: ArtistAsk): Promise<string> {
  const { work, redo } = ask;
  const onLadder = redo?.pipeline !== undefined && ladders[work.command].rungs.some((r) => r.value === redo.pipeline);
  const plan: ArtistAsk =
    redo === undefined || onLadder
      ? ask
      : { ...ask, redo: { seed: redo.seed, ...(redo.from === undefined ? {} : { from: redo.from }) } };
  const { quality } = work.command === 'generate' ? work.drawing : work.editing;
  const none = nothingToRun(plan, ladders, ask.message, quality);
  if (none !== undefined) {
    context.log.info(none.event, { base: 'base' in ask.analysis ? ask.analysis.base : '', why: none.why });
    return `${FAILED}${none.why}`;
  }
  return work.command === 'generate'
    ? drawn(context, names, ladders, plan, work.drawing)
    : edited(context, names, ladders, plan, work.editing);
}

/** The build finished (R15, R37 (c)): it runs nothing — every correction was the artist's `correct` — and answers
 * `kept b<n>` with the user's command's ladder, from which the director writes the reply's pipeline lines. */
function finished(ladders: Ladders, ask: FinishAsk): string {
  const ladder = ask.look.generate === undefined ? ladders.edit : ladders.generate;
  return finishAnswer([`kept b${String(ask.look.n)}`], ladder);
}

/** What the record of correction k carries for later notes (R37 (c) as amended 2026-12-07; IMG-1 reads it): the
 * build it corrects, the writer's approach, rung token, kind of miss and why, and the look it answered with the
 * critic's marks — as one JSON line, the why cut so the line stays within a command's argument. */
function correctionRecord(ask: ArtistCorrect, k: number): string {
  const { look, order, body } = ask;
  const answered = body.tries.looked.at(-1) as Looked;
  return JSON.stringify({
    k,
    of: `b${String(look.n)}`,
    approach: order.approach,
    rung: order.rung,
    kind: order.kind,
    why: cut(order.why, EDIT_WHY_MAX * 3),
    answered: answered.name,
    verdict: answered.verdict.kind,
    met: answered.met,
    unmet: answered.unmet,
  });
}

/**
 * A correction the writer chose, run exactly (R37 (c) as amended 2026-12-07): name correctionName(n, k) and seed
 * correctionSeed(n, k), its rung the order's on its approach's ladder (orderTarget), stepping down as every build
 * does; an edit of the order's image by its instruction, or a picture drawn again from its caption and shape; the
 * record carrying the build's request, case and base and the correction's own facts. The answer is the rung, seconds
 * and seed, or `failed:` and why.
 */
async function correction(
  context: Context,
  names: CommandNames,
  ladders: Ladders,
  ask: ArtistCorrect,
): Promise<string> {
  const { look, order, body } = ask;
  const k = body.tries.tried.length + 1;
  const name = correctionName(look.n, k);
  const seed = correctionSeed(look.n, k);
  const command = order.approach === 'edit' ? 'edit' : 'generate';
  const ladder = ladders[command];
  const target = orderTarget(ladder, order.rung, order.from);
  if (target === undefined)
    return `${FAILED}correction ${String(k)} (${name}) asked for ${order.rung}, which is no ${command} pipeline here`;
  const work =
    order.approach === 'edit'
      ? { image: order.image ?? '', instruction: order.text }
      : { prompt: order.text, aspect: order.aspect ?? 'square' };
  const built = await build(context, command, names[command], ladder, (t) => chooseRung(ladder, target, t), {
    ...work,
    seed,
    out: '/channel/',
    name,
    ...recordArgs(body.message, body.analysis),
    correction: correctionRecord(ask, k),
  });
  if (!built.ok) return `${FAILED}correction ${String(k)} (${name}) failed: ${cut(built.why, FAILED_MAX)}`;
  const ran = built.rung.value;
  return correctedAnswer(order.approach, name, ran, built.seconds, seed, built.refused, rungsAbove(ladder, ran));
}

/** One of the artist's questions, answered: a finish, a correction or a build. */
async function artistAnswer(context: Context, text: string): Promise<string> {
  const names = commandNames(context.tools.definitions.map((d) => d.function.name));
  const ladders = laddersOf(context.modules, names);
  if (text.startsWith('finish ')) return finished(ladders, finishAskOf(text));
  if (text.startsWith('correct ')) return correction(context, names, ladders, artistCorrectOf(text));
  return made(context, names, ladders, artistAskOf(text));
}

/**
 * One of the artist's deliveries (R37): a question from the director — a build (`generate` or `edit`) or a `finish` —
 * answered through the call; anything else is said, naming who takes requests, and runs nothing. An answer the channel
 * refuses (its call closed) is logged `artist.answer_refused` at warn: the director's gather then says the artist did
 * not answer.
 */
async function artist(delivery: Delivery, context: Context): Promise<void> {
  if (delivery.message.call?.role !== 'question') {
    await say(context, delivery, 'the artist draws only what the director asks — send your message to the director');
    return;
  }
  const answer = await artistAnswer(context, delivery.message.text);
  // A call's answer is at most CALL_MAX_ANSWER_CHARS: one longer is a defect of this script, said by name, never sent
  // to be refused (the studio's eval, 2026-12-05: a 1,074-character answer crashed the artist mid-build).
  if (answer.length > CALL_MAX_ANSWER_CHARS)
    throw new Error(
      `the artist's answer is ${String(answer.length)} characters; a call's is at most ${String(CALL_MAX_ANSWER_CHARS)}: ${answer.slice(0, SHOWN)}`,
    );
  const answered = await context.answerCall({ delivery: delivery.deliveryId, text: answer });
  if (!answered.ok) context.log.warn('artist.answer_refused', { reason: answered.reason });
}

/**
 * The image's delivery handler: the director's or the artist's turn, by the recipe id of the agent's handle (R37 (b)).
 * Any other recipe is refused, naming it: an agent launched from this image under another fails its first delivery by
 * name rather than standing silent.
 */
export const handler: DeliveryHandler = async (delivery, context) => {
  const recipe = memberOf(context.handle);
  if (recipe === 'director') return director(delivery, context);
  if (recipe === ARTIST) return artist(delivery, context);
  throw new Error(`the image-generation-director image serves the director and the artist, not ${recipe}`);
};
