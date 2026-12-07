// The Image Generation team's scripted director (docs/plans/archive/text-to-image.md R7, docs/plans/image-generation.md R12–R15,
// R27–R31): one user message runs one build, as code, through the real agent SDK — the real consult machinery (one
// member per consult, the gather ending each turn), the pack's two commands through the module-call route, and
// reply_with_files. Every judgment stays a model's: the analyst's reading of the request, the writer's caption or edit
// instruction and its quality word, the image model's picture, the critic's look and verdict. The script holds only
// the sequence, as the 3D modeler's designer does (images/modeler-designer/), from whose shape this is copied.
//
// Two members run this image (docs/plans/image-generation.md R37, the owner's request of 2026-12-05), each delivery
// dispatched by the recipe id its handle carries: the director, which only directs — it consults the analyst, the
// writer, the artist and the critic and assembles the reply, holding no image command and no ladder — and the artist,
// which alone holds `generate` and `edit`, the ladders, the pipeline choice and the build number. The director asks
// the artist for a build (`generate` or `edit`, artistAsk) after the writer, and to `finish` it (finishAsk) after the
// critic: the critic's one edit goes through the artist too. The artist answers `drew b<n> <rungs>` or `failed: <line>`,
// and to a finish `kept`, `edited` or `unedited` with the edit's refusals and the user's command's ladder as data
// (finishAnswer), from which the director writes the reply's pipeline lines (reportLines) after its own: a call's answer
// is at most CALL_MAX_ANSWER_CHARS, 1,000, and the lines themselves are longer (the studio's eval, 2026-12-05, 1,074). What follows says "the director" for the sequence as a whole; each command, rung and build
// number below is the artist's turn:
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
//   base's seed — each carrying the request, the case and a redo's base for the record → the critic consulted once
//   with /channel/b<n>-preview.png, the message and the analyst's lines (R30) → on REVISE exactly one edit(name=b<n>e)
//   → the reply through reply_with_files: b<n>.png and b<n>.json, or b<n>e.png and b<n>e.json after an edit, its text
//   how the request was read (R31), the critic's SEEN line, the rung used and the others.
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
// runs; else the reply's second line says the switch.
//
// Its memory is the channel's own build records (R23): before the analyst's consult it reads the newest eight
// `b<n>.json` and `b<n>e.json` at the channel root, each with the request that started it (R29), and the analyst's
// consult carries them as a `History` block; the writer receives only the one earlier build the analyst names.
// Nothing is kept in the container: the records outlive a restart and every conversation.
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

import { TurnBudget, type DeliveryHandler } from '../../../src/agent-sdk/index.js';
import {
  CALL_MAX_ANSWER_CHARS,
  type Attachment,
  type Delivery,
  type ModuleToolOffer,
  type OfferedLadder,
  type ToolCall,
} from '../../../src/shared/protocol.js';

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

/** A file a build's commands write at the channel root — `b<n>.png`, `b<n>-preview.png`, `b<n>.json` and the critic's
 * edit's `b<n>e…` three — its n. An upload is never one: it lives in its own `upload-<16 hex>/` folder. Matches
 * "b12.png", "b3e-preview.png" and "b6e.json"; rejects "ab1.png", "b1.png.txt", "B1.png" and "b1x.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)e%3F(%3F%3A-preview)%3F%5C.(%3F%3Apng%7Cjson)%24&testString=b12.png%0Ab3e-preview.png%0Ab6e.json%0Aab1.png%0Ab1.png.txt%0AB1.png%0Ab1x.json */
const BUILD_FILE = /^b(\d+)e?(?:-preview)?\.(?:png|json)$/;

/** Every entry of a channel folder from the page after `after` on, the listing followed to its end, one page a call. */
async function listFolder(context: Context, path: string, after?: string): Promise<ListedFile[]> {
  const { entries, next } = listingPage(
    await tool(context, 'list_files', { path, ...(after === undefined ? {} : { after }) }),
  );
  return next === undefined ? entries : [...entries, ...(await listFolder(context, path, next))];
}

/** Every entry at the channel root, the listing followed to its end. */
const channelFiles = (context: Context): Promise<ListedFile[]> => listFolder(context, '/channel');

/** The most build records the analyst's consult carries (R23, R27): the newest. */
const HISTORY_MAX = 8;
/** A record the listing gives as larger than this is no build's (the engine's is a few hundred bytes, a caption at most
 * 2,000 characters): it is left out unread. */
const RECORD_MAX_BYTES = 65_536;

/** A build's record at the channel root, the build's (`b<n>.json`) or its critic's edit's (`b<n>e.json`): its n and
 * its `e`. Matches "b10.json" and "b2e.json"; rejects "b1.json.txt", "ab1.json" and "b1-preview.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)(e%3F)%5C.json%24&testString=b10.json%0Ab2e.json%0Ab1.json.txt%0Aab1.json%0Ab1-preview.json */
const RECORD_FILE = /^b(\d+)(e?)\.json$/;

/** The newest records among the channel root's files (R23), newest first: by number — the highest the newest, since a
 * build takes one past the highest (nextBuild) — and a critic's edit's before its build's; at most HISTORY_MAX. */
function historyFiles(files: readonly ListedFile[]): ListedFile[] {
  return files
    .map((file) => ({ file, head: RECORD_FILE.exec(file.name) }))
    .filter((r): r is { file: ListedFile; head: RegExpExecArray } => r.head !== null)
    .map(({ file, head }) => ({ file, n: Number(head[1]), edit: head[2] === 'e' ? 1 : 0 }))
    .sort((a, b) => b.n - a.n || b.edit - a.edit)
    .slice(0, HISTORY_MAX)
    .map((r) => r.file);
}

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

/** A critic's correction's build, `b<n>e`, and its own build `b<n>`: matches "b2e" (b2) and "b10e"; rejects "b2" and
 * "b2ee". Tester: https://regex101.com/?regex=%5E(b%5Cd%2B)e%24&testString=b2e%0Ab10e%0Ab2%0Ab2ee */
const CRITIC_BUILD = /^(b\d+)e$/;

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
 * `b<n>e: the critic's correction of b<n>, made by editing … — instruction: … — this is the picture the user was shown
 * for b<n>`. Parsed strictly: JSON, an object, `command` generate or edit, the fields its command writes, each a string
 * with something in it, and an edit's source a build's image or an upload; anything else is why it is left out.
 */
export function recordLine(name: string, content: string): RecordRead {
  const read = recordObject(content);
  if (!read.ok) return read;
  const { record, command } = read;
  const field = (key: string): string => fieldOf(record, key);
  const missing = RECORD_FIELDS[command].find((key) => field(key) === '');
  if (missing !== undefined) return { ok: false, reason: `it has no ${missing}` };
  const build = name.slice(0, -'.json'.length);
  const asked = field('request') === '' ? '' : ` — the user asked: ${field('request')}`;
  if (command === 'generate')
    return { ok: true, line: `${build}: drawn from scratch — caption: ${field('prompt')}${asked}` };
  const source = sourceWords(field('source'));
  if (source === undefined) return { ok: false, reason: `its source ${field('source')} is no build's image or upload` };
  const made = `made by editing ${source} — instruction: ${field('instruction')}`;
  const own = CRITIC_BUILD.exec(build)?.[1];
  if (own === undefined) return { ok: true, line: `${build}: ${made}${asked}` };
  return {
    ok: true,
    line: `${build}: the critic's correction of ${own}, ${made} — this is the picture the user was shown for ${own}`,
  };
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
 * The channel's builds as history lines (R23), newest first, from the root's files: the records read at once, then
 * each parsed in order; one that does not parse is logged `director.record_unreadable` at warn and left out, never the
 * build's failure — the history is the analyst's help, not the build's input.
 */
async function history(context: Context, root: readonly ListedFile[]): Promise<string[]> {
  const files = historyFiles(root);
  const reads = await Promise.all(files.map((file) => readRecord(context, file)));
  return files.flatMap((file, i) => {
    const read = reads[i] as RecordRead;
    const parsed = read.ok ? recordLine(file.name, read.line) : read;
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

/** A build's image named in the message as a whole lowercase word: `b<n>`, `b<n>e`, `b<n>.png` or `b<n>e.png` (R13), a
 * sentence's full stop after it allowed. Matches "b1.png" in "In b1.png, make it red" and "b2e" in "edit b2e."; rejects
 * "ab1", "b1x", "B1" and "b1.jpg". Tester:
 * https://regex101.com/?regex=(%3F%3C!%5Cw)b(%5Cd%2B)(e%3F)(%3F%3A%5C.png)%3F(%3F!%5Cw%7C%5C.%5BA-Za-z0-9%5D)&testString=In%20b1.png%2C%20make%20it%20red%0Aedit%20b2e.%0Aab1%20b1x%20b1.jpg&flags=g */
const NAMED_IMAGE = /(?<!\w)b(\d+)(e?)(?:\.png)?(?!\w|\.[A-Za-z0-9])/g;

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
 * or R14's rung for the quality word; its target is the first pick, undefined when no other rung fits. Anything else
 * aims as buildTarget says.
 */
export interface Aim {
  readonly target: string | undefined;
  readonly pick: RungPick;
  readonly from?: string;
}

/**
 * What a redo on another model aims at (R36, amending R32): `higher` one rank above its base's rung and `faster` the
 * highest-ranked rung faster than it, so a second "better model" does not step back; R14's target when the ladder no
 * longer holds the base's rung, and for `highest`. No such rung: the base's own, which no try picks, so the nearest (D165).
 */
function aimFromBase(ladder: OfferedLadder, message: string, quality: Quality, from: string): string {
  const at = ladder.rungs.findIndex((r) => r.value === from);
  const base = ladder.rungs[at];
  if (base === undefined) return targetOf(ladder, message, quality).target;
  if (quality === 'higher') return (ladder.rungs[at + 1] ?? base).value;
  if (quality === 'faster')
    return (ladder.rungs.filter((r) => r.benchmarkSeconds < base.benchmarkSeconds).at(-1) ?? base).value;
  return targetOf(ladder, message, quality).target;
}

/** A build's aim (Aim), from its ladder, the message, the writer's quality and a redo's base. */
export function aimOf(ladder: OfferedLadder, message: string, quality: Quality, redo: Redo | undefined): Aim {
  const from = redo?.from;
  if (from === undefined || namedRung(ladder.rungs, message) !== undefined) {
    const target = buildTarget(ladder, message, quality, redo?.pipeline);
    return { target, pick: (tried) => chooseRung(ladder, target, tried) };
  }
  const aimed = aimFromBase(ladder, message, quality, from);
  const pick: RungPick =
    quality === 'default'
      ? (tried) => switchedRung(ladder, from, tried)
      : (tried) => chooseRung(ladder, aimed, new Set([...tried, from]));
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
export type Analysis =
  | { readonly case: 'new' }
  | { readonly case: 'edit-build' | 'edit-upload'; readonly image: string; readonly change: string }
  | {
      readonly case: 'redo-generate' | 'redo-edit';
      readonly base: string;
      readonly change: string;
      /** `other` when the user asked for the base's job on another model or pipeline, naming none (R32). */
      readonly model?: 'other';
    };

/** The analyst's answer's lines' keys (R28, R32). */
type Key = 'CASE' | 'IMAGE' | 'BASE' | 'CHANGE' | 'MODEL';

/** The lines each case takes beside CASE (R28); MODEL, which a redo may carry (R32), is read by modelOf. */
const CASE_KEYS: Readonly<Record<Case, readonly Key[]>> = {
  new: [],
  'edit-build': ['IMAGE', 'CHANGE'],
  'edit-upload': ['IMAGE', 'CHANGE'],
  'redo-generate': ['BASE', 'CHANGE'],
  'redo-edit': ['BASE', 'CHANGE'],
};

/** An answer line's key, read as tolerantly as the writer's `SHAPE:` (any case, Markdown emphasis or a code span).
 * Matches "CASE: new", "**Image:** /channel/b1.png" and "Model: other"; rejects "CASES: new". Tester:
 * https://regex101.com/?regex=%5E%5B*_%60%5D*(case%7Cimage%7Cbase%7Cchange%7Cmodel)%5B*_%60%5D*%5Cs*%3A&testString=CASE%3A%20new%0A**Image%3A**%20%2Fchannel%2Fb1.png%0AModel%3A%20other%0ACASES%3A%20new&flags=i */
const ANALYSIS_KEY = /^[*_`]*(case|image|base|change|model)[*_`]*\s*:/i;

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
      why: `the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE or MODEL: ${stray.line.slice(0, SHOWN)}`,
    };
  const entries = keyed.map(({ line, key }) => {
    const head = key as RegExpExecArray;
    const name = (head[1] ?? '').toUpperCase() as Key;
    return { name, value: oneLine(unwrapped(line.slice(head[0].length), name !== 'CHANGE')) };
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
  const change = values.get('CHANGE') ?? '';
  if (kase === 'new') return { ok: true, analysis: { case: kase } };
  if (kase === 'edit-build' || kase === 'edit-upload')
    return { ok: true, analysis: { case: kase, image: values.get('IMAGE') ?? '', change } };
  const base = values.get('BASE') ?? '';
  return { ok: true, analysis: { case: kase, base, change, ...(model.other ? { model: 'other' as const } : {}) } };
}

/** The analysis as R28's lines, in R28's order: CASE, then IMAGE or BASE, then CHANGE, then a redo's `MODEL: other`
 * when it asks for another model (R32). */
export function analysisLines(analysis: Analysis): string[] {
  if (analysis.case === 'new') return [`CASE: ${analysis.case}`];
  const param = 'image' in analysis ? `IMAGE: ${analysis.image}` : `BASE: ${analysis.base}`;
  const model = 'model' in analysis && analysis.model === 'other' ? ['MODEL: other'] : [];
  return [`CASE: ${analysis.case}`, param, `CHANGE: ${analysis.change}`, ...model];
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

/** The history block's closing line (R35), from two builds on: the oldest listed, by the name its line opens with, so
 * "the first one" is copied, not counted (the real analyst read it as the newest, the list's first line). */
const oldestLine = (history: readonly string[]): string[] =>
  history.length < 2 ? [] : [`${OLDEST_LISTED}${history.at(-1)?.split(':')[0] ?? ''}`];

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

/** A build's image as the analyst may name it, its `/channel/` optional: matches "/channel/b2.png", "b2e.png" and "b2";
 * rejects "b2.jpg" and "/channel/x/b2.png". Tester:
 * https://regex101.com/?regex=%5E(%3F%3A%5C%2Fchannel%5C%2F)%3F(b%5Cd%2Be%3F)(%3F%3A%5C.png)%3F%24&testString=%2Fchannel%2Fb2.png%0Ab2e.png%0Ab2%0Ab2.jpg%0A%2Fchannel%2Fx%2Fb2.png */
const BUILD_IMAGE = /^(?:\/channel\/)?(b\d+e?)(?:\.png)?$/;
/** An upload's file as the analyst may name it, its `/channel/` optional: matches
 * "/channel/upload-0123456789abcdef/mug.png" and "upload-0123456789abcdef/a b.JPG"; rejects
 * "/channel/upload-0123/x.png". Tester:
 * https://regex101.com/?regex=%5E(%3F%3A%5C%2Fchannel%5C%2F)%3F(upload-%5B0-9a-f%5D%7B16%7D)%5C%2F(%5B%5E%2F%5D%2B)%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0Aupload-0123456789abcdef%2Fa%20b.JPG%0A%2Fchannel%2Fupload-0123%2Fx.png */
const UPLOAD_IMAGE = /^(?:\/channel\/)?(upload-[0-9a-f]{16})\/([^/]+)$/;
/** A build as the analyst may name it for BASE: matches "b2", "/channel/b2e.json" and "b2.png"; rejects "the first
 * mug". Tester:
 * https://regex101.com/?regex=%5E(%3F%3A%5C%2Fchannel%5C%2F)%3F(b%5Cd%2Be%3F)(%3F%3A%5C.png%7C%5C.json)%3F%24&testString=b2%0A%2Fchannel%2Fb2e.json%0Ab2.png%0Athe%20first%20mug */
const BUILD_NAME = /^(?:\/channel\/)?(b\d+e?)(?:\.png|\.json)?$/;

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
    | 'director.image_build_shown';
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

/** The CHANGE a word on the model asks for (R36), in the words of the writer's QUALITY rule. */
function changeFromModelWord(word: string): string {
  if (/^(?:best|highest)$/i.test(word)) return 'the best possible picture';
  if (/^(?:better|higher|high)$/i.test(word)) return 'a better, higher-quality picture';
  return 'a quick picture';
}

/** A redo's `MODEL: other` read against the message's own words (correctedRedo, R35, R36): dropped with no word about a
 * model, and a `CHANGE: none` beside it — or a CHANGE that only repeats a word on the model, which is no change to the
 * picture (D169) — filled from the message's word on the model; each correction made is returned for the log, a
 * replaced CHANGE named as `analystChange`. */
function correctedModel(
  analysis: RedoAnalysis,
  message: string,
): { readonly analysis: RedoAnalysis; readonly corrections: readonly Correction[] } {
  const { case: kind, base, change } = analysis;
  if (analysis.model !== 'other') return { analysis, corrections: [] };
  if (!MODEL_WORD.test(message))
    return {
      analysis: { case: kind, base, change },
      corrections: [{ event: 'director.model_other_no_word', fields: { base, message } }],
    };
  const none = change.toLowerCase() === 'none';
  const word = none || onlyModelPhrase(change) ? MODEL_QUALITY.exec(message) : null;
  if (word === null) return { analysis, corrections: [] };
  const filled = changeFromModelWord(word[1] ?? '');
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

/**
 * An edit's IMAGE checked (R28): its reading corrected first from the image and the root's listing (correctedEdit: the
 * case its image's kind's, a `b<n>e` the channel does not hold its build `b<n>`, each logged at info), then an image of
 * the channel, a PNG or JPEG, that it holds; a refusal names the IMAGE line as the analyst wrote it.
 */
async function checkedImage(context: Context, given: EditAnalysis, root: readonly ListedFile[]): Promise<Checked> {
  const corrected = correctedEdit(given, new Set(root.filter((f) => f.type === 'file').map((f) => f.name)));
  corrected.corrections.forEach((c) => {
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
/** The line before the message in the writer's consult, by its step. */
const WRITE_CAPTION = 'Write the caption for this request: ';
const WRITE_INSTRUCTION = 'Write the edit instruction for this request: ';

/** The writer's consult, as the director writes it and reads it back: the plan and the user's message. */
export interface WriterAsk extends Plan {
  readonly message: string;
}

/** A case's writer step: a caption for new and redo-generate, an instruction for the rest. */
const stepOf = (analysis: Analysis): 'caption' | 'instruct' =>
  analysis.case === 'new' || analysis.case === 'redo-generate' ? 'caption' : 'instruct';

/**
 * The writer's consult (R29): its step, with a redo's `seed=<n>`, `pipeline=<id>` and, on another model (R32),
 * `from=<id>` after it for the build's turn; an instruction's `Image: <path>`; the analyst's lines after their header;
 * a redo's earlier caption and shape, or instruction; then the message, last.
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
 * the analyst's lines (which must read as an analysis of the step's case), a redo's earlier lines, then the message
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
  const lines = text.slice(0, at).split('\n').slice(1, -1);
  const image = step === 'instruct' ? IMAGE_LINE.exec(lines.shift() ?? '')?.[1] : undefined;
  if (step === 'instruct' && image === undefined) fail();
  if (lines.shift() !== ANALYST_HEADER) fail();
  const firstEarlier = lines.findIndex((l) => l.startsWith('Earlier '));
  const read = analysisOf((firstEarlier === -1 ? lines : lines.slice(0, firstEarlier)).join('\n'));
  if (!read.ok || stepOf(read.analysis) !== step) return fail();
  const notes = stepNotes(head[2] ?? '');
  const earlier = earlierOf(firstEarlier === -1 ? [] : lines.slice(firstEarlier));
  if (!notesFit(read.analysis, notes, firstEarlier !== -1)) fail();
  const base = notes.seed === undefined ? undefined : { ...notes, seed: notes.seed, ...earlier };
  return {
    analysis: read.analysis,
    ...(image === undefined ? {} : { image }),
    ...(base === undefined ? {} : { redo: base }),
    message: text.slice(at + write.length),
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
}

/** The critic's consult line after `look b<n>`: `generate=<id> edit=<id> s=<seconds> quality=<word>`, then
 * `asked=<id>`, `other=<id>` (R24), `instead=<id>` (R32) and one `refused=<id>:<reason>` per refusal (R13). */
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
  ].join(' ');
}

/** The line after the analyst's lines in the critic's consult for an edit's build: the image the user's edit ran on. */
const EDITED_IMAGE = 'Edited image: ';

/**
 * The critic's consult (R13, R30): the step, build and rungs; the exact preview path and what the user asked for; then
 * the analyst's lines after their header and, for an edit's build, the image it edited — so the critic checks the
 * picture against the analyst's reading, and the reply's turn reads the case back.
 */
export const lookAsk = (n: number, message: string, rungs: string, analysis: Analysis, edited?: string): string =>
  [
    `look b${String(n)} ${rungs}`,
    `Call look_at once with exactly /channel/b${String(n)}-preview.png and nothing else. The user asked for: ${message}`,
    ANALYST_HEADER,
    ...analysisLines(analysis),
    ...(edited === undefined ? [] : [`${EDITED_IMAGE}${edited}`]),
  ].join('\n');

/** The critic's consult's body read back (lookAsk's inverse): the message, the analysis and the edited image. */
export interface LookBody {
  readonly message: string;
  readonly analysis: Analysis;
  readonly edited?: string;
}

/**
 * The critic's consult read back, strictly: the message runs from its second line's `The user asked for: ` to the
 * last line that is the analyst's header — the lines after it are the director's, and the message may hold any text,
 * that header too — then the analyst's lines and, last, an edit's image. Throws on a text the director did not write.
 */
export function lookBodyOf(text: string): LookBody {
  // Unreachable: the critic is consulted only by lookAsk, and a guessed case would say another reading.
  const fail = (): never => {
    throw new Error(`the critic's gather is not the director's consult: ${text.slice(0, SHOWN)}`);
  };
  const n = lookOf([{ text }]).n;
  const lead = `Call look_at once with exactly /channel/b${String(n)}-preview.png and nothing else. The user asked for: `;
  const start = text.indexOf('\n') + 1;
  const marker = `\n${ANALYST_HEADER}\n`;
  const end = text.lastIndexOf(marker);
  if (!text.startsWith(lead, start) || end < start + lead.length) fail();
  const tail = text.slice(end + marker.length).split('\n');
  const edited = tail.at(-1)?.startsWith(EDITED_IMAGE) === true ? tail.pop()?.slice(EDITED_IMAGE.length) : undefined;
  const read = analysisOf(tail.join('\n'));
  if (!read.ok) return fail();
  return {
    message: text.slice(start + lead.length, end),
    analysis: read.analysis,
    ...(edited === undefined ? {} : { edited }),
  };
}

/** A quality token's word: matches "none" and "higher"; rejects "high". Tester:
 * https://regex101.com/?regex=%5E(%3F%3Adefault%7Cfaster%7Chigher%7Chighest%7Cnone)%24&testString=none%0Ahigh */
const QUALITY_TOKEN = /^(?:default|faster|higher|highest|none)$/;

/** A consult's step line: `look b<n>` (the critic's) or `finish b<n>` (the artist's, R37) and one or more `key=value`
 * tokens. Matches "look b1 edit=x s=9 quality=none" and "finish b1 edit=x s=9 quality=none"; rejects "look b1". Tester:
 * https://regex101.com/?regex=%5E(%3F%3Alook%7Cfinish)%20b(%5Cd%2B)((%3F%3A%20%5Ba-z%5D%2B%3D%5CS%2B)%2B)%24&testString=look%20b1%20edit%3Dx%20s%3D9%20quality%3Dnone%0Afinish%20b1%20edit%3Dx%20s%3D9%20quality%3Dnone%0Alook%20b1 */
const STEP_TOKENS = /^(look|finish) b(\d+)((?: [a-z]+=\S+)+)$/;

/** A `look` or `finish` line read back (rungTokens' inverse): undefined when it is not `step`'s, or its tokens lack
 * the edit rung, the seconds or a quality word. */
function stepLineOf(line: string, step: 'look' | 'finish'): Look | undefined {
  const head = STEP_TOKENS.exec(line);
  if (head?.[1] !== step) return undefined;
  const tokens = (head[3] ?? '')
    .trim()
    .split(' ')
    .map((token) => {
      const at = token.indexOf('=');
      return { key: token.slice(0, at), value: token.slice(at + 1) };
    });
  const fields = new Map(tokens.filter((t) => t.key !== 'refused').map((t) => [t.key, t.value]));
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

/** The critic's verdict: REVISE with its instruction, ACCEPT, or none — an answer with neither word. */
export type Verdict =
  { readonly kind: 'revise'; readonly instruction: string } | { readonly kind: 'accept' } | { readonly kind: 'none' };

export function verdictOf(answer: string): Verdict {
  const revise = REVISE.exec(answer);
  if (revise !== null) {
    // The instruction is the rest of the REVISE line: sliced, never a capturing regex over the whole answer.
    const rest = answer.slice(revise.index + revise[0].length);
    const instruction = commandText(rest.split('\n')[0] ?? '');
    // A REVISE with nothing an editor can do is no instruction: the image stands, and the reply says so.
    return instruction === '' ? { kind: 'none' } : { kind: 'revise', instruction };
  }
  return ACCEPT.test(answer) ? { kind: 'accept' } : { kind: 'none' };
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
 * the build ran on its own ladder's rung. A generate's critic's edit takes a named edit rung as its target (R14), so
 * when that edit ran on it the line says so; otherwise it says how to ask for it — an edit of the image the reply
 * returns, or a new picture.
 */
function otherLine(other: OtherRung, used: string, edited: { readonly used: string } | undefined): string {
  const { value } = other;
  if (other.command === 'edit')
    return `${value} is a generate pipeline: it draws a picture from scratch and cannot change one, so this edit was made with ${used}. To use ${value}, ask for a new picture, naming no image and attaching none.`;
  const head = `${value} is an edit pipeline: it changes an image and cannot draw one from scratch, so this picture was drawn with ${used}`;
  return edited?.used === value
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
  /** The critic's edit, when one ran. */
  readonly edited?: { readonly used: string; readonly seconds: string; readonly instruction: string };
  readonly quality: Quality | 'none';
  /** The target when another rung ran. */
  readonly asked?: string;
  /** Every rung refused on the way, the build's and the critic's edit's. */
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
    props.quality === 'faster' && props.asked === undefined && props.used === ladder.default
      ? [`No rung is faster than the default, ${ladder.default}, so it was used.`]
      : [];
  return [
    `Made with ${used.value} (${String(used.steps)} steps) in ${props.seconds} s; it holds about ${String(used.peakGiB)} GiB of memory.`,
    ...(props.edited === undefined
      ? []
      : [`Then edited with ${props.edited.used} in ${props.edited.seconds} s: ${props.edited.instruction}`]),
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

/** The critic's verdict as the artist's `finish` consult carries it (R37 (c)). */
const VERDICTS = ['accept', 'none', 'revise'] as const;

/** The artist's `finish` consult (R37 (c)): the critic's look line's build and rungs, its verdict and SEEN line, and
 * the build's body — the message, the analyst's reading and an edit's image — for the record and the reply. */
export interface FinishAsk {
  readonly look: Look;
  readonly verdict: Verdict;
  readonly seen?: string;
  readonly body: LookBody;
}

/**
 * The artist's `finish` consult: `finish b<n> <tokens>` (the look line's), the verdict, a REVISE's instruction, the
 * critic's SEEN line, an edit's image, the message, then the analyst's lines, last.
 */
export function finishAsk(ask: FinishAsk): string {
  const { look, verdict, body } = ask;
  return [
    `finish b${String(look.n)} ${rungTokens(look)}`,
    `${VERDICT_KEY}${verdict.kind}`,
    ...(verdict.kind === 'revise' ? [`${INSTRUCTION_KEY}${JSON.stringify(verdict.instruction)}`] : []),
    ...(ask.seen === undefined ? [] : [`${SEEN_KEY}${JSON.stringify(ask.seen)}`]),
    ...(body.edited === undefined ? [] : [`${IMAGE_KEY}${body.edited}`]),
    `${MESSAGE_KEY}${JSON.stringify(body.message)}`,
    ANALYST_HEADER,
    ...analysisLines(body.analysis),
  ].join('\n');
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
  if (kind === 'revise') {
    const instruction = jsonValue(lines[at], INSTRUCTION_KEY) ?? fail();
    verdict = { kind: 'revise', instruction };
    at += 1;
  }
  const seen = jsonValue(lines[at], SEEN_KEY);
  if (seen !== undefined) at += 1;
  const edited = lines[at]?.startsWith(IMAGE_KEY) === true ? lines[at]?.slice(IMAGE_KEY.length) : undefined;
  if (edited !== undefined) at += 1;
  const message = jsonValue(lines[at], MESSAGE_KEY) ?? fail();
  const analysis = analysisAfter(lines, at + 1) ?? fail();
  return {
    look,
    verdict,
    ...(seen === undefined ? {} : { seen }),
    body: { message, analysis, ...(edited === undefined || edited === '' ? {} : { edited }) },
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

/** The artist's answer to a `finish` consult, as the director reads it (R37 (d)): the build's files' name, the critic's
 * edit's rung and seconds when it ran, why it failed when it did, the rungs its edit refused, and the ladder of the
 * command the user asked for, from which the director writes the reply's pipeline lines. */
export interface Finished {
  readonly name: string;
  readonly edited?: { readonly used: string; readonly seconds: string };
  readonly failed?: string;
  readonly refused: readonly Refusal[];
  readonly ladder: OfferedLadder;
}

/** The finish answer's first line, each of its three forms. Matches "kept b3", "edited b3e edit=x s=9" and
 * "unedited b3"; rejects "kept b3e" and "edited b3 edit=x s=9". Testers:
 * https://regex101.com/?regex=%5Ekept%20(b%5Cd%2B)%24&testString=kept%20b3%0Akept%20b3e
 * https://regex101.com/?regex=%5Eedited%20(b%5Cd%2Be)%20edit%3D(%5CS%2B)%20s%3D(%5CS%2B)%24&testString=edited%20b3e%20edit%3Dx%20s%3D9%0Aedited%20b3%20edit%3Dx%20s%3D9
 * https://regex101.com/?regex=%5Eunedited%20(b%5Cd%2B)%24&testString=unedited%20b3%0Aunedited%20b3e */
const KEPT = /^kept (b\d+)$/;
const EDITED_HEAD = /^edited (b\d+e) edit=(\S+) s=(\S+)$/;
const UNEDITED = /^unedited (b\d+)$/;
const EDIT_FAILED = 'edit failed: ';
/** The critic's edit ran on no rung (R14): none was left after the refusals the answer lists, or — with none refused —
 * none fits the edit ladder's budget. The director words it as the build's own (noRungLeft), from the answer's data:
 * the words list every refusal again, which the answer's 1,000 characters cannot hold twice. Matches "edit left none"
 * and "edit fits none budget=50.1"; rejects "edit fits none". Tester:
 * https://regex101.com/?regex=%5Eedit%20(%3F%3Aleft%20none%7Cfits%20none%20budget%3D(%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F))%24&testString=edit%20left%20none%0Aedit%20fits%20none%20budget%3D50.1%0Aedit%20fits%20none */
const EDIT_NONE = /^edit (?:left none|fits none budget=(\d+(?:\.\d+)?))$/;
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

/** The artist's finish answer (R37 (d)): its head — `kept b<n>`, `edited b<n>e edit=<rung> s=<seconds>`, or
 * `unedited b<n>` and `edit failed: <the command's line, cut to 120>`, `edit left none` or `edit fits none budget=<b>` — then a `refused <rung> <reason>` line for each rung the edit refused, then
 * the user's command's ladder (ladderLines). */
export function finishAnswer(head: readonly string[], refused: readonly Refusal[], ladder: OfferedLadder): string {
  return [...head, ...refused.map((r) => `refused ${r.value} ${r.reason}`), ...ladderLines(ladder)].join('\n');
}

/** The artist's finish answer read (R37 (d)), for build `b`. Throws on any other answer, or one for another build. */
export function finishedOf(answer: string, b: string): Finished {
  const fail = (): never => {
    throw new Error(`the artist's finish answer is not one it gives for ${b}: ${answer.slice(0, SHOWN)}`);
  };
  const lines = answer.split('\n');
  const first = lines[0] ?? '';
  const kept = KEPT.exec(first);
  const edited = EDITED_HEAD.exec(first);
  const unedited = UNEDITED.exec(first);
  const second = lines[1] ?? '';
  const none = EDIT_NONE.exec(second);
  if (unedited !== null && !second.startsWith(EDIT_FAILED) && none === null) fail();
  const rest = lines.slice(unedited === null ? 1 : 2);
  const refusals = rest.findIndex((l) => !l.startsWith('refused '));
  const refused = rest.slice(0, refusals === -1 ? rest.length : refusals).map((l) => {
    const m = REFUSED_LINE.exec(l);
    return m === null ? fail() : { value: m[1] ?? '', reason: m[2] ?? '' };
  });
  const ladder = ladderOf(rest.slice(refused.length)) ?? fail();
  if (kept !== null && kept[1] === b) return { name: b, refused, ladder };
  if (edited !== null && edited[1] === `${b}e`)
    return { name: `${b}e`, edited: { used: edited[2] ?? '', seconds: edited[3] ?? '' }, refused, ladder };
  if (unedited === null || unedited[1] !== b) return fail();
  if (none === null) return { name: b, failed: second.slice(EDIT_FAILED.length), refused, ladder };
  // "left none" lists the refusals it ran out of; "fits none" has none to list.
  if ((none[1] === undefined) !== refused.length > 0) return fail();
  const budgetGiB = none[1] === undefined ? 0 : Number(none[1]);
  return { name: b, failed: noRungLeft('edit', { budgetGiB }, refused), refused, ladder };
}

/** The reply's critic line: its SEEN line, or what it did, and a missing verdict or a failed edit said on it. */
function criticLine(ask: FinishAsk, done: Finished): string {
  const { seen } = ask;
  if (ask.verdict.kind === 'accept') return seen ?? 'The critic accepted the image.';
  if (ask.verdict.kind === 'none')
    return `${seen ?? 'The critic looked at the image'} — the critic gave no verdict, so the image stands as drawn.`;
  if (done.failed === undefined) return seen ?? 'The critic asked for an edit.';
  return `${seen ?? 'The critic asked for an edit'} — the edit failed (${done.failed}), so this is the image as first drawn.`;
}

/**
 * The reply's text (R15, R37 (e)), byte for byte as the director wrote it before the artist: how the request was read
 * (R31); R32's switch line; R24's line when the message named a rung of the other command's; the critic's line; then
 * the artist's lines.
 */
function replyText(ask: FinishAsk, done: Finished): string {
  const { look, body, verdict } = ask;
  const b = `b${String(look.n)}`;
  const used = look.generate ?? look.edit;
  const first = criticLine(ask, done);
  const edits =
    done.edited === undefined || verdict.kind !== 'revise'
      ? undefined
      : { ...done.edited, instruction: verdict.instruction };
  const report = reportLines({
    ladder: done.ladder,
    used,
    seconds: look.seconds,
    ...(edits === undefined ? {} : { edited: edits }),
    quality: look.quality,
    ...(look.asked === undefined ? {} : { asked: look.asked }),
    refused: [...look.refused, ...done.refused],
  });
  return [
    readAsLine(body.analysis, body.edited),
    ...(look.instead === undefined ? [] : [switchLine(body.analysis, used, look.instead)]),
    ...(look.other === undefined
      ? []
      : [
          otherLine(
            {
              value: look.other,
              command: look.generate === undefined ? 'edit' : 'generate',
              image: done.edited === undefined ? `${b}.png` : `${b}e.png`,
            },
            used,
            done.edited,
          ),
        ]),
    first,
    ...report,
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
  const root = await channelFiles(context);
  const [past, uploads] = await Promise.all([history(context, root), uploadImages(context, root)]);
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
 * the writer is consulted for the case (R29).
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
  await consult(context, delivery, WRITER, writerAsk(ask), readAsLine(plan.analysis, plan.image));
}

/** The writer's shape, quality and caption: the artist asked to draw it, or what is missing said. */
async function captioned(delivery: Delivery, context: Context, ask: WriterAsk, answer: string): Promise<void> {
  const readAs = readAsLine(ask.analysis, ask.image);
  const header = captionHeader(answer);
  if (header === undefined) {
    await say(
      context,
      delivery,
      'the writer gave no shape line (SHAPE: square, portrait or landscape) — send your message again',
      readAs,
    );
    return;
  }
  const prompt = commandText(header.caption);
  if (prompt === '') {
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

/** The writer's quality and instruction for an edit (R13, R29): the artist asked to make the edit, or the missing
 * instruction said. */
async function instructed(delivery: Delivery, context: Context, ask: WriterAsk, answer: string): Promise<void> {
  const header = qualityOf(answer);
  const instruction = commandText(header.rest);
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

/** The critic's verdict (R15, R37 (c)): the artist asked to finish the build — on REVISE with the critic's one edit —
 * with everything the reply's turn needs. */
async function judged(delivery: Delivery, context: Context, ask: string, answer: string): Promise<void> {
  const look = lookOf([{ text: ask }]);
  const body = lookBodyOf(ask);
  const seen = seenOf(answer);
  await consult(
    context,
    delivery,
    ARTIST,
    finishAsk({ look, verdict: verdictOf(answer), ...(seen === undefined ? {} : { seen }), body }),
    readAsLine(body.analysis, body.edited),
  );
}

/**
 * The reply: every picture the build drew, in the order drawn, each followed by its record — `b<n>.png`, `b<n>.json`,
 * then after the critic's edit `b<n>e.png`, `b<n>e.json` (applications R109, 2026-12-05: the owner asked to see the
 * pictures along the way) — never the preview; its text R15's lines.
 */
async function reply(delivery: Delivery, context: Context, names: readonly string[], text: string): Promise<void> {
  const files = names.flatMap((name) => [`/channel/${name}.png`, `/channel/${name}.json`]);
  const posted = await context.replyWithFiles({ conversation: delivery.message.conversation, text, files });
  if (!posted.ok) await say(context, delivery, `${text} — the files were refused: ${posted.reason}`);
}

/**
 * The artist's answer (R37 (d)): to a build, the critic consulted on what it drew, or its failure said under the
 * reading; to a finish, the reply with the files it names.
 */
async function fromArtist(delivery: Delivery, context: Context, ask: string, answer: string): Promise<void> {
  if (ask.startsWith('finish ')) {
    const finish = finishAskOf(ask);
    const b = `b${String(finish.look.n)}`;
    const done = finishedOf(answer, b);
    await reply(delivery, context, done.name === b ? [b] : [b, done.name], replyText(finish, done));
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
 * The checked reading's `Read as:` line a gather's own consult carries (R31 as amended 2026-11-05): the writer's, the
 * artist's and the critic's, each read back strictly from the director's own text; none for the analyst's, which
 * comes before any reading, or for a member not in the build.
 */
function readAsOf(from: string, ask: string): string | undefined {
  if (from === WRITER) {
    const written = writerAskOf(ask);
    return readAsLine(written.analysis, written.image);
  }
  if (from === ARTIST) {
    if (ask.startsWith('finish ')) {
      const { body } = finishAskOf(ask);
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
    await say(context, delivery, `${from} did not answer — send your message again`, readAsOf(from, ask));
    return;
  }
  if (from === ANALYST) return analysed(delivery, context, analystMessageOf(ask), analystAttachedOf(ask), answer);
  if (from === WRITER) {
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

/** What a redo on another model needs before anything runs (R32): whether a rung but its base's fits, or the line
 * said; a named rung, or any other build, needs nothing. */
function noOtherRung(plan: Plan, ladders: Ladders, message: string): string | undefined {
  const from = plan.redo?.from;
  if (from === undefined || plan.analysis.case === 'new' || 'image' in plan.analysis) return undefined;
  const command = plan.analysis.case === 'redo-generate' ? 'generate' : 'edit';
  const ladder = ladders[command];
  if (aimOf(ladder, message, 'default', plan.redo).target !== undefined) return undefined;
  return `no ${command} pipeline but ${from}, which ${plan.analysis.base} ran on, fits this machine (${String(ladder.budgetGiB)} GiB for it), so nothing was run`;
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

/** Why a build aimed at nothing (R14, R32): no rung fits, or — on another model — none but its base's. */
function noAim(command: 'generate' | 'edit', ladder: OfferedLadder, aim: Aim, ask: WriterAsk): string {
  if (aim.from === undefined || !('base' in ask.analysis)) return noRungLeft(command, ladder, []);
  return `no ${command} pipeline but ${aim.from}, which ${ask.analysis.base} ran on, fits this machine (${String(ladder.budgetGiB)} GiB for it), so nothing was run`;
}

/** The critic's look line's `asked` and `instead` (R14, R32): the target when another rung ran, and a redo on another
 * model's base's pipeline. */
const aimTokens = (aim: Aim, ran: string): { readonly asked?: string; readonly instead?: string } => ({
  ...(aim.target === undefined || aim.target === ran ? {} : { asked: aim.target }),
  ...(aim.from === undefined ? {} : { instead: aim.from }),
});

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
    return `${FAILED}generate failed: ${noAim('generate', ladders.generate, aim, ask)}`;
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
  if (aim.pick(new Set()) === undefined) return `${FAILED}edit failed: ${noAim('edit', ladders.edit, aim, ask)}`;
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
  });
  return `drew ${b} ${rungs}`;
}

/**
 * A build the director asked for (R37 (c)): a redo's base's rung kept only when its command's ladder still holds it
 * (R29), the redo on another model whose ladder fits no rung but its base's said (R32, logged `artist.no_other_rung`
 * at info), else drawn or edited.
 */
async function made(context: Context, names: CommandNames, ladders: Ladders, ask: ArtistAsk): Promise<string> {
  const { work, redo } = ask;
  const onLadder = redo?.pipeline !== undefined && ladders[work.command].rungs.some((r) => r.value === redo.pipeline);
  const plan: ArtistAsk =
    redo === undefined || onLadder
      ? ask
      : { ...ask, redo: { seed: redo.seed, ...(redo.from === undefined ? {} : { from: redo.from }) } };
  const none = noOtherRung(plan, ladders, ask.message);
  if (none !== undefined) {
    context.log.info('artist.no_other_rung', { base: 'base' in ask.analysis ? ask.analysis.base : '', why: none });
    return `${FAILED}${none}`;
  }
  return work.command === 'generate'
    ? drawn(context, names, ladders, plan, work.drawing)
    : edited(context, names, ladders, plan, work.editing);
}

/** The critic's verdict, finished (R15, R37 (c)): ACCEPT or no verdict keeps the image; REVISE runs exactly one edit —
 * on the rung the look line names, stepping down as the build did, carrying the build's request, case and base. The
 * answer names the files and carries the reply's pipeline lines. */
async function finished(context: Context, names: CommandNames, ladders: Ladders, ask: FinishAsk): Promise<string> {
  const { look, body, verdict } = ask;
  const b = `b${String(look.n)}`;
  const ladder = look.generate === undefined ? ladders.edit : ladders.generate;
  if (verdict.kind !== 'revise') return finishAnswer([`kept ${b}`], [], ladder);
  const laddered = await runLaddered(context, names.edit, ladders.edit, (t) => chooseRung(ladders.edit, look.edit, t), {
    image: `/channel/${b}.png`,
    instruction: verdict.instruction,
    seed: look.n,
    out: '/channel/',
    name: `${b}e`,
    ...recordArgs(body.message, body.analysis),
  });
  const result = laddered.ran === undefined ? undefined : resultOf(laddered.ran.content);
  const seconds = result === undefined ? undefined : secondsOf('EDITED', result.stdout);
  if (laddered.ran === undefined || result === undefined || result.exit_code !== 0 || seconds === undefined) {
    let why = `${EDIT_FAILED}${result === undefined ? '' : cut(failureLine(result), EDIT_WHY_MAX)}`;
    if (result === undefined)
      why = laddered.refused.length > 0 ? 'edit left none' : `edit fits none budget=${String(ladders.edit.budgetGiB)}`;
    return finishAnswer([`unedited ${b}`, why], laddered.refused, ladder);
  }
  return finishAnswer([`edited ${b}e edit=${laddered.ran.rung.value} s=${seconds}`], laddered.refused, ladder);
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
  const names = commandNames(context.tools.definitions.map((d) => d.function.name));
  const ladders = laddersOf(context.modules, names);
  const { text } = delivery.message;
  const answer = text.startsWith('finish ')
    ? await finished(context, names, ladders, finishAskOf(text))
    : await made(context, names, ladders, artistAskOf(text));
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
