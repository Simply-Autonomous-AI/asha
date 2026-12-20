// The Image Generation team's scripted director, driven at unit speed (docs/plans/archive/text-to-image.md R7, A7;
// docs/plans/archive/image-generation.md R12–R15, R23, R24, R27–R31, A11, A18, A19, A22–A25) with the fakes of
// modeler-designer-protocol.test.ts: the analyst consulted first for every message (R27), with its attachments, the
// channel's newest eight build records as history lines (each with its request) and past them every record of each
// build the message names (R23 as amended 2026-12-07 and 2026-12-08), and its uploaded images; the
// analyst's answer read strictly, a redo or an edit corrected from the channel's facts and logged, and checked against
// the channel, each failure said with its line and value and nothing run (R28); each case's writer consult — `caption` for new and redo-generate (a redo's with its base's seed,
// rung, caption and shape), `instruct` with the image's path for the edits and redo-edit (a redo's with its base's
// instruction, on its base's source) — carrying the analyst's lines (R29); the build number from the channel listing
// — list_files' own {entries, next_after} — in the turn that runs the build's command, so two conversations at once
// take two numbers; the rung from the offer's ladder (a named id, else the writer's QUALITY word, then the fitting
// rung nearest below; a redo's base's rung when the word is the default), stepping down past a refused call; generate
// (or the user's edit) with name b<n>, seed n (a redo's base's), its pipeline and the record's request, case and base;
// the critic's one consult naming exactly b<n>-preview.png and carrying the rungs and the analyst's lines (R30); ACCEPT
// replying with b<n>.png and b<n>.json; REVISE or REDRAW starting the correction loop (R37 (c) as amended 2026-12-07,
// R48): up to five corrections the writer chooses, b<n>e to b<n>e5, each looked at by the critic, the reply's files
// every picture drawn with the headline last, and a note of the picture shown; the reply's lines — how the request was read (R31), the
// SEEN line, the rung used, the critic's edit, why another rung ran, and the other rungs with their tradeoffs; each
// refusal said to the user; every turn continued from its own consult's text alone, never the gather's cut `earlier`;
// and the two command names and their ladders resolved from the agent's tools and offers. Every test asserts the fake
// context's whole record — commands, consults, posts, replies and log lines — so any interaction it does not name
// fails.
//
// Since R37 (the owner, 2026-12-05) the director only directs and the artist, a second script on the same image, runs
// the commands: a test of a build drives the director's turn through `relay`, which carries its consult to the artist
// through the artist's own turn and the answer back, as the channel does, and moves that exchange out of the record;
// the exchange's texts are asserted exactly by "the artist draws; the director only directs".

import { describe, expect, it } from 'vitest';

import {
  aimOf,
  BUILD_POSTS_MAX,
  CORRECTIONS_MAX,
  replyFiles,
  RUNG_NOTES,
  correctAsk,
  correctAskOf,
  correctionName,
  correctionSeed,
  itemMarks,
  judgementOf,
  artistCorrectOf,
  correctedAnswer,
  correctedOf,
  moveOf,
  orderTarget,
  analysisLines,
  analysisOf,
  analystAsk,
  analystMessageOf,
  buildNameOf,
  captionHeader,
  chooseRung,
  commandNames,
  commandText,
  correctedEdit,
  uploadNamedBuild,
  correctedRedo,
  attachedEdit,
  analystAttachedOf,
  editRequest,
  handler,
  artistAsk as directorArtistAsk,
  artistAskOf,
  drewOf,
  finishAsk as directorFinishAsk,
  finishAnswer as artistFinishAnswer,
  finishAskOf,
  finishedOf,
  ladderLines,
  imagePathOf,
  laddersOf,
  listingPage,
  lookAsk as directorLookAsk,
  lookBodyOf,
  lookOf,
  namedImages,
  otherRung,
  qualityOf,
  readAsLine,
  readShown,
  recordLine,
  shownFile,
  shownText,
  resultOf,
  rungTokens,
  secondsOf,
  seenOf,
  shapedCaption,
  sidelessItems,
  sidesLines,
  stepDownReason,
  switchedRung,
  switchLine,
  targetOf,
  verdictOf,
  writerAsk,
  writerAskOf,
  type Analysis,
  type Quality,
} from '../../images/image-generation-director/src/protocol.js';
import { HarnessRequestError, type DeliveryHandler } from '../../src/agent-sdk/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { MAX_FILES_PER_MESSAGE } from '../../src/shared/files.js';
import { CALL_MAX_ANSWER_CHARS } from '../../src/shared/protocol.js';
import type {
  Attachment,
  Delivery,
  GatherAnswer,
  ModuleToolOffer,
  NotesWriteRequest,
  OfferedLadder,
  ToolCall,
} from '../../src/shared/protocol.js';
import type { ReadNote } from '../../images/image-generation-director/src/team-notes.js';
import {
  analystConsult,
  analystLines,
  criticConsult,
  verdictWord,
  expectedReply,
  expectWriterAsks,
  historyLineOf,
  readAs,
  switchedLine,
  writerConsult,
} from '../agents/image-generation-support.js';

type HandlerContext = Parameters<DeliveryHandler>[1];

/** A module command's result as the SDK returns it: {exit_code, stdout, stderr} as one JSON string. */
const commandResult = (exit_code: number, stdout = '', stderr = ''): string =>
  JSON.stringify({ exit_code, stdout, stderr });

/** A tool-level refusal as the SDK returns it: {"error": <reason>}. */
const refusal = (reason: string): string => JSON.stringify({ error: reason });

/** The channel listing as list_files returns it (src/agent-sdk/file-tools.ts): {entries: [{name, type, size}]}; a name
 * ending `/` is a folder, listed by its name with type `dir`. */
const entriesOf = (names: readonly string[]) =>
  names.map((name) =>
    name.endsWith('/') ? { name: name.slice(0, -1), type: 'dir', size: 0 } : { name, type: 'file', size: 1 },
  );
const listing = (...names: string[]): string => JSON.stringify({ entries: entriesOf(names) });

const TEAM = ['analyst-1', 'writer-1', 'artist-1', 'critic-1'];
const PACK = ['read_file', 'list_files', 'image_generation__generate', 'image_generation__edit'];
/** One offered rung (R4), its summary its id; `host`, its time on this host and the runs it is from (R26). */
const rung = (
  value: string,
  peakGiB: number,
  benchmarkSeconds: number,
  steps: number,
  fits: boolean,
  host?: { readonly seconds: number; readonly runs: number },
) => ({
  value,
  peakGiB,
  benchmarkSeconds,
  ...(host === undefined ? {} : { hostSeconds: host.seconds, hostRuns: host.runs }),
  steps,
  summary: value,
  fits,
});

/** generate's ladder on a 96 GiB machine with colima at 8 (budget 50.1): the top rung over it; z-image run here three
 * times (R26), slower here than on the studio. */
const GENERATE_LADDER: OfferedLadder = {
  argument: 'pipeline',
  default: 'hidream-i1-fast',
  budgetGiB: 50.1,
  rungs: [
    rung('flux-2-klein-4b', 11, 32, 4, true),
    rung('hidream-i1-fast', 40.7, 99, 16, true),
    rung('z-image', 16.5, 159, 50, true, { seconds: 212, runs: 3 }),
    rung('hidream-i1-full', 55, 652, 50, false),
  ],
};

/** edit's ladder there: every rung within the budget, hidream-o1's models not downloaded (R6); the default the fastest;
 * omnigen-v1 run here once (R26). */
const EDIT_LADDER: OfferedLadder = {
  argument: 'pipeline',
  default: 'qwen-image-edit-2511-lightning',
  budgetGiB: 50.1,
  rungs: [
    rung('omnigen-v1', 15.4, 225, 50, true, { seconds: 301, runs: 1 }),
    rung('hidream-o1', 30.8, 1023, 50, false),
    rung('qwen-image-edit-2511-lightning', 48.4, 63, 4, true),
    rung('qwen-image-edit-2511', 46.2, 800, 50, true),
  ],
};

const offer = (name: string, ladder?: OfferedLadder): ModuleToolOffer => ({
  name,
  description: '',
  parameters: {},
  timeoutMs: 1_800_000,
  ...(ladder === undefined ? {} : { ladder }),
});
const OFFERS = [offer('image_generation__generate', GENERATE_LADDER), offer('image_generation__edit', EDIT_LADDER)];

/** Everything the director did through its context, one list per kind of interaction. */
interface Interactions {
  readonly calls: { name: string; args: { [key: string]: unknown } }[];
  readonly consults: { delivery: string; to: string; text: string }[];
  readonly posts: { conversation: string; kind: string; text: string }[];
  readonly filePosts: { conversation: string; text: string; files: readonly string[] }[];
  /** The artist's answers to its questions (R37), each by the question's delivery. */
  readonly answers: { delivery: string; text: string }[];
  readonly warnings: { event: string; fields: unknown }[];
  readonly infos: { event: string; fields: unknown }[];
  readonly errors: { event: string; fields: unknown }[];
}

/** A record with nothing in it: each test spreads it and names only the lists it expects filled, so every other
 * interaction is asserted absent (an extra consult, post, reply, command or log line fails the test). */
const NOTHING: Interactions = {
  calls: [],
  consults: [],
  posts: [],
  filePosts: [],
  answers: [],
  warnings: [],
  infos: [],
  errors: [],
};

function fakeContext(
  results: readonly string[] = [],
  options: {
    tools?: readonly string[];
    modules?: readonly ModuleToolOffer[];
    roster?: readonly string[];
    consult?: string;
    files?: string;
    /** The artist's answer refused with this reason (its call closed). */
    answer?: string;
    /** Answers every tool call in place of `results`: a channel the calls change. */
    run?: (call: ToolCall) => string | Promise<string>;
    /** The build's `size` call refused with this body (HarnessRequestError, a 400). */
    size?: string;
    /** The team's notes the store holds, newest first (docs/plans/archive/image-team-decides.md): none by default. */
    notes?: readonly ReadNote[];
  } = {},
) {
  /** The build's `size` calls, in order: kept beside the record, which the tests that size nothing spread whole. */
  const sizes: { readonly units: Readonly<Record<string, number>> }[] = [];
  /** The team notes written and the kinds read, in order, beside the record as `sizes` is: what each look writes and
   * each consult reads is asserted by tests/unit/image-team-notes.test.ts. */
  const notes: { readonly written: Omit<NotesWriteRequest, 'conversation'>[]; readonly read: string[] } = {
    written: [],
    read: [],
  };
  const record: Interactions = {
    calls: [],
    consults: [],
    posts: [],
    filePosts: [],
    answers: [],
    warnings: [],
    infos: [],
    errors: [],
  };
  let at = 0;
  const context = {
    handle: 'director-1',
    log: {
      warn: (event: string, fields: unknown) => record.warnings.push({ event, fields }),
      info: (event: string, fields: unknown) => record.infos.push({ event, fields }),
      error: (event: string, fields: unknown) => record.errors.push({ event, fields }),
    },
    modules: options.modules ?? OFFERS,
    tools: {
      definitions: (options.tools ?? PACK).map((name) => ({ type: 'function', function: { name } })),
      run: (call: ToolCall) => {
        record.calls.push({ name: call.name, args: call.arguments });
        if (options.run !== undefined) return Promise.resolve(options.run(call));
        const next = results.at(at);
        at += 1;
        return Promise.resolve(next ?? commandResult(0));
      },
    },
    consult: (props: { delivery: string; requests: readonly { to: string; text: string }[] }) => {
      record.consults.push(...props.requests.map((r) => ({ delivery: props.delivery, to: r.to, text: r.text })));
      return Promise.resolve(
        options.consult === undefined ? { ok: true as const } : { ok: false as const, reason: options.consult },
      );
    },
    post: (props: { conversation: string; kind: string; text: string }) => {
      record.posts.push(props);
      return Promise.resolve();
    },
    size: (request: { readonly units: Readonly<Record<string, number>> }) => {
      sizes.push(request);
      return options.size === undefined
        ? Promise.resolve({ posts: BUILD_POSTS_MAX })
        : Promise.reject(new HarnessRequestError('/agent/v1/channel/size', 400, options.size));
    },
    notes: {
      read: (request: { readonly kinds: readonly string[] }) => {
        notes.read.push(...request.kinds);
        const held = (options.notes ?? []).filter((n) => request.kinds.includes(n.kind));
        return Promise.resolve({ ok: true as const, value: { notes: held } });
      },
      write: (request: Omit<NotesWriteRequest, 'conversation'>) => {
        notes.written.push(request);
        return Promise.resolve({ ok: true as const, value: { note: request, evicted: 0 } });
      },
    },
    roster: () =>
      Promise.resolve(
        (options.roster ?? TEAM).map((h) => ({ handle: h, recipe: h.replace(/-\d+$/, ''), description: '' })),
      ),
    replyWithFiles: (props: { conversation: string; text: string; files: readonly string[] }) => {
      record.filePosts.push(props);
      return Promise.resolve(
        options.files === undefined ? { ok: true as const } : { ok: false as const, reason: options.files },
      );
    },
    answerCall: (props: { delivery: string; text: string }) => {
      // The channel's bound on a call's answer (src/daemon/channel answerCall): over it the real SDK throws.
      if (props.text.length > CALL_MAX_ANSWER_CHARS)
        return Promise.reject(new Error(`answer_too_large: the answer is ${String(props.text.length)} characters`));
      record.answers.push(props);
      return Promise.resolve(
        options.answer === undefined ? { ok: true as const } : { ok: false as const, reason: options.answer },
      );
    },
  };
  // The artist (R37): the same image and fakes under its own handle, so one record holds the whole build.
  const artist = { ...context, handle: 'artist-1' };
  return {
    context: context as unknown as HandlerContext,
    artist: artist as unknown as HandlerContext,
    record,
    sizes,
    notes,
  };
}

let deliverySeq = 0;

/** A delivery: a user message (no call mark, perhaps with attachments) or a gather's answer to the director. */
function delivery(
  text: string,
  gather?: {
    requests: readonly { readonly to: string; readonly text: string }[];
    answers: readonly GatherAnswer[];
    earlier?: readonly { readonly requests: readonly { readonly to: string; readonly text: string }[] }[];
  },
  conversation = 'c1',
  attachments?: readonly Attachment[],
): Delivery {
  deliverySeq += 1;
  return {
    deliveryId: `d${String(deliverySeq)}`,
    message: {
      conversation,
      from: 'alice',
      to: 'director-1',
      kind: 'user',
      text,
      call: gather === undefined ? undefined : { role: 'gather', ...gather },
      ...(attachments === undefined ? {} : { attachments }),
    },
  } as unknown as Delivery;
}

const answered = (from: string, text: string): GatherAnswer => ({ from, outcome: 'answered', text });

/** The artist's question for a consult the director made in delivery `d` (R37): its id `<d>q`, from director-1. */
function artistQuestion(d: Delivery, text: string): Delivery {
  return {
    deliveryId: `${d.deliveryId}q`,
    message: {
      conversation: d.message.conversation,
      from: 'director-1',
      to: 'artist-1',
      kind: 'internal',
      text,
      call: { id: `${d.deliveryId}call`, role: 'question' },
    },
  } as unknown as Delivery;
}

/** One exchange between the director and the artist that relay carried (R37): the consult and the answer. */
interface Exchange {
  readonly consult: { delivery: string; to: string; text: string };
  readonly answer: { delivery: string; text: string };
}

/**
 * Runs `d` through the director, then its consult to the artist through the artist (the question `<d>q`) and the
 * artist's answer back to the director as its gather (`<d>g`), as the channel does (R37). The consult and the answer
 * are moved out of the record into the returned exchange, so a test of what the build does — its commands, the
 * critic's consult, the reply, the log — asserts the record whole as before; the exchange's own texts are asserted
 * exactly by the tests of the artist's consults, and each was read back by the director's and the artist's strict
 * parsers on the way, which throw on any text but their own.
 */
async function relay(
  d: Delivery,
  f: ReturnType<typeof fakeContext>,
  handledFrom?: number,
): Promise<Exchange | undefined> {
  const before = handledFrom ?? f.record.consults.length;
  if (handledFrom === undefined) await handler(d, f.context);
  const at = f.record.consults.findIndex((c, i) => i >= before && c.to === 'artist-1');
  if (at === -1) return undefined;
  const [consult] = f.record.consults.splice(at, 1);
  if (consult === undefined) return undefined;
  const answers = f.record.answers.length;
  await handler(artistQuestion(d, consult.text), f.artist);
  const [answer] = f.record.answers.splice(answers, 1);
  if (answer === undefined) return undefined;
  const gather = {
    deliveryId: `${d.deliveryId}g`,
    message: {
      conversation: d.message.conversation,
      from: 'artist-1',
      to: 'director-1',
      kind: 'internal',
      text: '',
      call: {
        role: 'gather',
        requests: [{ to: 'artist-1', text: consult.text }],
        answers: [answered('artist-1', answer.text)],
      },
    },
  } as unknown as Delivery;
  const after = f.record.consults.length;
  await handler(gather, f.context);
  // A gather's turn may ask the artist again — a correction that failed asks it to finish (R37 (c) as amended
  // 2026-12-07) — and the channel carries that exchange too; the first is returned.
  if (f.record.consults.slice(after).some((c) => c.to === 'artist-1')) await relay(gather, f, after);
  return { consult, answer };
}

/** The artist's consult in delivery `d`, and its answer to it (R37), as a record lists them. */
const artistConsult = (d: Delivery, text: string) => ({ delivery: d.deliveryId, to: 'artist-1', text });
const artistAnswer = (d: Delivery, text: string) => ({ delivery: `${d.deliveryId}q`, text });
/** The critic's consult the director makes from the artist's gather of delivery `d`. */
const criticAfter = (d: Delivery, text: string) => ({ delivery: `${d.deliveryId}g`, to: 'critic-1', text });

/**
 * The artist's build consult (R37 (c)), written out: its command and tokens; a generate's shape and caption or an
 * edit's image and instruction, each free text one JSON string; the message, one JSON string; the analyst's lines.
 */
const artistText = (
  command: 'generate' | 'edit',
  tokens: string,
  work: { readonly shape?: string; readonly caption?: string; readonly image?: string; readonly instruction?: string },
  message: string,
  analysis: readonly string[],
): string =>
  [
    `${command} ${tokens}`,
    ...(command === 'generate'
      ? [`Shape: ${work.shape ?? 'square'}`, `Caption: ${JSON.stringify(work.caption ?? CAPTION)}`]
      : [`Image: ${work.image ?? ''}`, `Instruction: ${JSON.stringify(work.instruction ?? '')}`]),
    `Message: ${JSON.stringify(message)}`,
    'The analyst read the request as:',
    ...analysis,
  ].join('\n');
/** A generate's consult to the artist: `quality=default` and the caption, square, for the mug. */
const drawText = (
  tokens = 'quality=default',
  caption = CAPTION,
  shape = 'square',
  message = MUG,
  analysis: readonly string[] = NEW,
): string => artistText('generate', tokens, { shape, caption }, message, analysis);
/** An edit's consult to the artist. */
const editText = (
  image: string,
  instruction: string,
  message: string,
  analysis: readonly string[],
  tokens = 'quality=default',
): string => artistText('edit', tokens, { image, instruction }, message, analysis);

/** The artist's `finish` consult (R37 (c)), written out. */
const finishText = (
  n: number,
  rungs: string,
  verdict: 'accept' | 'none' | 'revise',
  props: {
    readonly instruction?: string;
    readonly seen?: string;
    readonly image?: string;
    readonly message?: string;
    readonly analysis?: readonly string[];
  } = {},
): string =>
  [
    `finish b${String(n)} ${rungs}`,
    `Verdict: ${verdict}`,
    ...(props.instruction === undefined ? [] : [`Instruction: ${JSON.stringify(props.instruction)}`]),
    ...(props.seen === undefined ? [] : [`Seen: ${JSON.stringify(props.seen)}`]),
    ...(props.image === undefined ? [] : [`Image: ${props.image}`]),
    `Message: ${JSON.stringify(props.message ?? MUG)}`,
    'The analyst read the request as:',
    ...(props.analysis ?? NEW),
  ].join('\n');

/** The fixture's generate ladder as the artist's finish answer carries it (R37 (d)), written out. */
const GENERATE_LADDER_LINES = [
  'ladder default=hidream-i1-fast budget=50.1',
  'flux-2-klein-4b 4 11 32 - - 1',
  'hidream-i1-fast 16 40.7 99 - - 1',
  'z-image 50 16.5 159 212 3 1',
  'hidream-i1-full 50 55 652 - - 0',
];
/** The artist's finish answer: its head line, then the user's command's ladder (R37 (d)); since 2026-12-07 a finish runs
 * nothing, so refuses nothing. */
const finishAnswer = (head: readonly string[]): string => [...head, ...GENERATE_LADDER_LINES].join('\n');
const MUG = 'a ceramic coffee mug with a blue glaze on a wooden table';
const CAPTION =
  'A ceramic coffee mug with a deep blue glaze stands on a pale oak table, softly lit, on a plain grey background.';
const UPLOAD = '/channel/upload-0123456789abcdef/photo.JPG';
const UPLOAD_FOLDER = 'upload-0123456789abcdef/';
const attachment = (path: string): Attachment => ({ path, size: 10, sha256: 'a'.repeat(64) });

/**
 * The consult texts the director must send, written out here (not taken from analystAsk, writerAsk and lookAsk). The
 * analyst's (R27, as amended after the A26 run): `classify`, then the history and the uploads, each a header and a
 * line per item or ` none`, then each attachment on its own `Attached to this message:` line saying what the user
 * sent (or the header with ` none`), right before the message, last.
 */
const block = (header: string, items: readonly string[]): string =>
  items.length === 0 ? `${header} none\n` : `${header}\n${items.join('\n')}\n`;
const ATTACHED = 'Attached to this message:';
/** An image by its extension, any case: matches "a.PNG" and "b.jpeg"; rejects "notes.txt". Tester:
 * https://regex101.com/?regex=%5C.(%3F%3Apng%7Cjpe%3Fg)%24&testString=a.PNG%0Ab.jpeg%0Anotes.txt&flags=i */
const IMAGE_PATH = /\.(?:png|jpe?g)$/i;
const attachedLine = (path: string): string =>
  `${ATTACHED} ${path} — the user sent this ${IMAGE_PATH.test(path) ? 'image' : 'file'} with the request below\n`;
const analystText = (
  message: string,
  props: { attached?: readonly string[]; history?: readonly string[]; uploads?: readonly string[] } = {},
): string => {
  const attached = props.attached ?? [];
  const sent = attached.length === 0 ? ATTACHED + ' none\n' : attached.map(attachedLine).join('');
  const history = props.history ?? [];
  // R35's closing line: the oldest listed build from two builds on, a correction's line named by its build.
  const build = (line: string): string => (line.split(':')[0] ?? '').replace(/e\d*$/, '');
  const oldest = history.length < 2 ? [] : [`The first build, the oldest listed: ${build(history.at(-1) ?? '')}`];
  return `classify\n${block("History, the channel's builds, newest first:", [...history, ...oldest])}${block('Uploaded images in this channel:', props.uploads ?? [])}${sent}Classify this request: ${message}`;
};

/** The analyst's lines for each case (R28), as the director carries them on, canonical. */
const NEW = ['CASE: new'];
const editBuild = (image: string, change: string): string[] => [
  'CASE: edit-build',
  `IMAGE: ${image}`,
  `CHANGE: ${change}`,
];
const editUpload = (image: string, change: string): string[] => [
  'CASE: edit-upload',
  `IMAGE: ${image}`,
  `CHANGE: ${change}`,
];
const redoGenerate = (base: string, change: string): string[] => [
  'CASE: redo-generate',
  `BASE: ${base}`,
  `CHANGE: ${change}`,
];
const redoEdit = (base: string, change: string): string[] => ['CASE: redo-edit', `BASE: ${base}`, `CHANGE: ${change}`];
/** The lines of an edit of `path`: an upload's, else a build's; its CHANGE the message's words. */
const editOf = (path: string, change: string): string[] =>
  path.includes('/upload-') ? editUpload(path, change) : editBuild(path, change);

/** The writer's consult (R29): its step and a redo's notes, an instruction's image, the analyst's lines, a redo's
 * earlier lines, then the message. */
const ANALYST_HEADER = 'The analyst read the request as:';
const writerText = (
  step: string,
  analysis: readonly string[],
  message: string,
  extra: { image?: string; earlier?: readonly string[]; again?: string } = {},
): string =>
  [
    step,
    ...(extra.image === undefined ? [] : [`Image: ${extra.image}`]),
    ANALYST_HEADER,
    ...analysis,
    ...(extra.earlier ?? []),
    ...(extra.again === undefined ? [] : [`Asked again: ${extra.again}`]),
    `${step.startsWith('caption') ? 'Write the caption for this request: ' : 'Write the edit instruction for this request: '}${message}`,
  ].join('\n');
const captionAsk = (message: string, analysis: readonly string[] = NEW): string =>
  writerText('caption', analysis, message);
const instructAsk = (path: string, message: string, analysis = editOf(path, message), again?: string): string =>
  writerText('instruct', analysis, message, { image: path, ...(again === undefined ? {} : { again }) });
/** A new picture's caption consult asked again (image-team-decides R10), saying why its answer could not be used. */
const captionAgain = (why: string): string => writerText('caption', NEW, MUG, { again: why });
/** The log line of a consult asked again: `none` for a build not yet numbered. */
const askedAgain = (build: string, step: 'caption' | 'instruct' | 'correct', why: string) => ({
  event: 'director.asked_again',
  fields: { build, step, why },
});
const NO_SHAPE = 'it gives no shape line (SHAPE: square, portrait or landscape)';

/** Two builds' records as the engine writes them (modules/image_generation/python/images/engine.py), and b2's
 * critic's edit's: every field, two-space indented, a newline at the end; b1's and b2's with the request that started
 * them, the case and (none) base (R29). */
const recordJson = (fields: Record<string, unknown>): string => `${JSON.stringify(fields, null, 2)}\n`;
const B1_FIELDS = {
  command: 'generate',
  pipeline: 'hidream-i1-fast',
  models: [{ id: 'hidream-i1-fast', revision: 'r1' }],
  prompt: CAPTION,
  aspect: 'square',
  seed: 1,
  steps: 16,
  guidance: 0,
  sampled: { width: 2048, height: 2048 },
  duration_s: 99,
  image_sha256: 'b'.repeat(64),
};
const B1_RECORD = recordJson({ ...B1_FIELDS, request: MUG, case: 'new' });
const B2_FIELDS = {
  command: 'edit',
  pipeline: 'qwen-image-edit-2511-lightning',
  models: [{ id: 'qwen-image-edit-2511', revision: 'r2' }],
  instruction: 'Make the glaze red.',
  source: '/channel/b1.png',
  seed: 2,
  steps: 4,
  guidance: 1,
  sampled: { width: 2048, height: 2048 },
  duration_s: 63,
  image_sha256: 'c'.repeat(64),
};
const B2_RECORD = recordJson({ ...B2_FIELDS, request: 'make the glaze red', case: 'edit-build' });
/** Their history lines, written out (R23, R27 as amended after the A26 run): each build by its name alone, how it was
 * made in words — drawn from scratch, or made by editing another build — no path and no pipeline, and the request that
 * started it. */
const B1_LINE = `b1: drawn from scratch — caption: ${CAPTION} — the user asked: ${MUG}`;
const B2_LINE = 'b2: made by editing b1 — instruction: Make the glaze red. — the user asked: make the glaze red';

/** One read_file page as the SDK returns it (src/agent-sdk/file-tools.ts): {content, size, next_offset?}. */
const readPage = (content: string, size = Buffer.byteLength(content), next?: number): string =>
  JSON.stringify(next === undefined ? { content, size } : { content, size, next_offset: next });
/** The director's read of a record at the channel root. */
const readCall = (name: string, offset?: number) => ({
  name: 'read_file',
  args: offset === undefined ? { path: `/channel/${name}` } : { path: `/channel/${name}`, offset },
});
/** The critic's look's lead (R30 as amended 2026-12-07): the picture judged by its preview; for one made by editing a
 * build's image, that image's preview second, to see what changed (an upload has none). */
const lookLead = (picture: string, source?: string): string =>
  source === undefined
    ? `Call look_at once with exactly /channel/${picture}-preview.png and nothing else. The user asked for: `
    : `Call look_at once with exactly /channel/${picture}-preview.png and /channel/${source}-preview.png, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed. The user asked for: `;
/** A build image's name from its path, or undefined for an upload. */
const buildOf = (path: string | undefined): string | undefined =>
  /^\/channel\/(b\d+(?:e[2-5]?)?)\.png$/.exec(path ?? '')?.[1];
/** The critic's consult (R13, R30): the step, build and rungs, the previews and the message, the analyst's lines, and
 * an edit's image. */
const lookText = (
  n: number,
  rungs: string,
  message = MUG,
  analysis: readonly string[] = NEW,
  edited?: string,
): string =>
  [
    `look b${String(n)} ${rungs}`,
    lookLead('b' + String(n), buildOf(edited)) + message,
    ANALYST_HEADER,
    ...analysis,
    ...(edited === undefined ? [] : [`Edited image: ${edited}`]),
  ].join('\n');
const lookAsk = (n: number, message: string, rungs: string, analysis: readonly string[] = NEW, edited?: string) =>
  lookText(n, rungs, message, analysis, edited);

/** The rungs a default generate's critic consult carries, its generate taking 583 s. */
const DEFAULT_RUNGS = 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=583 quality=default';

/** The analyst's gather, its answer exactly `answer`; `message` the user's, its consult `ask`. */
const analystGather = (answer: string, message = MUG, ask = analystText(message), conversation = 'c1') =>
  delivery('', { requests: [{ to: 'analyst-1', text: ask }], answers: [answered('analyst-1', answer)] }, conversation);

/** The writer's gather, its answer exactly `answer`; `message` the user's, its consult a new picture's. */
const writerReply = (answer: string, conversation = 'c1', message = MUG, ask = captionAsk(message)) =>
  delivery('', { requests: [{ to: 'writer-1', text: ask }], answers: [answered('writer-1', answer)] }, conversation);

/** The writer's gather, its answer the shape line, the quality line, then the caption. */
const writerGather = (caption = CAPTION, conversation = 'c1', shape = 'square', quality = 'default') =>
  writerReply(`SHAPE: ${shape}\nQUALITY: ${quality}\n${caption}`, conversation);

/** The writer's gather for an edit of `path`, its answer exactly `answer`. */
const instructGather = (path: string, message: string, answer: string, ask = instructAsk(path, message)) =>
  delivery('', { requests: [{ to: 'writer-1', text: ask }], answers: [answered('writer-1', answer)] });

/** The critic's gather for build n, its consult carrying `rungs` and the analyst's lines; nothing in `earlier`, which
 * the director never reads (the channel cuts each text there to 200 characters). */
const criticGather = (
  n: number,
  answer: string,
  rungs = DEFAULT_RUNGS,
  analysis: readonly string[] = NEW,
  edited?: string,
) =>
  delivery('', {
    requests: [{ to: 'critic-1', text: lookAsk(n, MUG, rungs, analysis, edited) }],
    answers: [answered('critic-1', answer)],
  });

/** What every command of a build carries for its record (R29): the message as one line, the case, a redo's base. */
const asked = (message: string, kase: string, base?: string) => ({
  request: message,
  case: kase,
  ...(base === undefined ? {} : { base }),
});
const NEW_ASKED = asked(MUG, 'new');

/** generate's call for build n with the caption, the writer's shape and the rung. */
const generateCall = (
  n: number,
  prompt = CAPTION,
  aspect = 'square',
  pipeline = 'hidream-i1-fast',
  record: Record<string, string> = NEW_ASKED,
  seed = n,
) => ({
  name: 'image_generation__generate',
  args: { prompt, aspect, seed, out: '/channel/', name: `b${String(n)}`, ...record, pipeline },
});

/** The user's edit of `image` as build n. */
const userEditCall = (
  n: number,
  image: string,
  instruction: string,
  pipeline = 'qwen-image-edit-2511-lightning',
  record: Record<string, string> = {},
  seed = n,
) => ({
  name: 'image_generation__edit',
  args: { image, instruction, seed, out: '/channel/', name: `b${String(n)}`, ...record, pipeline },
});

const LIST = { name: 'list_files', args: { path: '/channel' } };
const listOf = (folder: string) => ({ name: 'list_files', args: { path: `/channel/${folder}` } });
const output = (text: string, conversation = 'c1') => ({ conversation, kind: 'output', text });
const b1Files = ['/channel/b1.png', '/channel/b1.json'];

/** The reply's lines, written out (R15): each other rung's time this host's beside the studio's benchmark, or that it
 * has not run here (R26). */
const lines = (...all: string[]): string => all.join('\n');
/** How the request was read, the reply's first line (R31), per case. */
const READ_NEW = 'Read as: a new picture.';
/** A new picture's reply: R31's line, then the rest. */
const reply = (...all: string[]): string => lines(READ_NEW, ...all);
/** A refusal of an edit of the upload once its reading is checked: R31's line, then the refusal (R31 as amended
 * 2026-11-05). */
const readUpload = (text: string): string => lines('Read as: an edit of your upload photo.JPG.', text);
const MADE_FAST = 'Made with hidream-i1-fast (16 steps) in 583 s; it holds about 40.7 GiB of memory.';
const SAY_ANOTHER = 'Say "higher quality" or "faster", or name one, to use another.';
const ALSO = 'Also here, faster to better:';
const FLUX_LINE =
  '- flux-2-klein-4b: 4 steps, about 11 GiB, not yet run here (32 s on the M3 Ultra studio benchmark) — available';
const FAST_LINE =
  '- hidream-i1-fast: 16 steps, about 40.7 GiB, not yet run here (99 s on the M3 Ultra studio benchmark) — available';
const ZIMAGE_LINE =
  '- z-image: 50 steps, about 16.5 GiB, about 212 s here (3 runs; 159 s on the M3 Ultra studio benchmark) — available';
const FULL_LINE =
  '- hidream-i1-full: 50 steps, about 55 GiB, not yet run here (652 s on the M3 Ultra studio benchmark) — needs 55 GiB, this machine has 50.1 GiB';
/** generate's other rungs when hidream-i1-fast ran. */
const GENERATE_TAIL = [ALSO, FLUX_LINE, ZIMAGE_LINE, FULL_LINE, SAY_ANOTHER];
const OMNIGEN_LINE =
  '- omnigen-v1: 50 steps, about 15.4 GiB, about 301 s here (1 run; 225 s on the M3 Ultra studio benchmark) — available';
const O1_LINE =
  '- hidream-o1: 50 steps, about 30.8 GiB, not yet run here (1023 s on the M3 Ultra studio benchmark) — its models are not downloaded on this machine';
const QWEN_LINE =
  '- qwen-image-edit-2511: 50 steps, about 46.2 GiB, not yet run here (800 s on the M3 Ultra studio benchmark) — available';
/** edit's other rungs when qwen-image-edit-2511-lightning ran. */
const EDIT_TAIL = [ALSO, OMNIGEN_LINE, O1_LINE, QWEN_LINE, SAY_ANOTHER];

describe('the director: a user message, the analyst consulted first (R27; A22)', () => {
  it('lists the channel for its records and uploads and consults the analyst once with the message, the writer not at all', async () => {
    const f = fakeContext([listing()]);
    const d = delivery(MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [{ delivery: d.deliveryId, to: 'analyst-1', text: analystText(MUG) }],
    });
    // Written out once in full: R27's blocks in their order (as amended after the A26 run: the attachments last, next
    // to the request), each empty block ` none` on its header's line.
    expect(f.record.consults[0]?.text).toBe(
      [
        'classify',
        "History, the channel's builds, newest first: none",
        'Uploaded images in this channel: none',
        'Attached to this message: none',
        `Classify this request: ${MUG}`,
      ].join('\n'),
    );
  });

  it('answers an empty message with what to say, and consults no one', async () => {
    const f = fakeContext();
    await relay(delivery('   '), f);
    expect(f.record).toEqual({ ...NOTHING, posts: [output('say what the image should show')] });
  });

  it('two image attachments are refused before anything is read, and no one is consulted', async () => {
    const f = fakeContext();
    const d = delivery('edit these', undefined, 'c1', [
      attachment('/channel/upload-0123456789abcdef/a.png'),
      attachment('/channel/upload-0123456789abcdef/b.jpeg'),
    ]);
    await relay(d, f);
    expect(f.record).toEqual({ ...NOTHING, posts: [output('attach one image to edit')] });
  });

  it('an image attached with no text asks what to change, and no one is consulted', async () => {
    const f = fakeContext();
    await relay(delivery('  ', undefined, 'c1', [attachment(UPLOAD)]), f);
    expect(f.record).toEqual({ ...NOTHING, posts: [output('say what to change in the image')] });
  });

  it(`sizes the build's conversation to ${String(BUILD_POSTS_MAX)} agent posts, one build unit, before the analyst is consulted`, async () => {
    expect(BUILD_POSTS_MAX).toBe(53);
    const f = fakeContext([listing()]);
    await relay(delivery(MUG), f);
    expect(f.sizes).toEqual([{ units: { build: 1 } }]);
    expect(f.record.consults.map((c) => c.to)).toEqual(['analyst-1']);
  });

  it('a refused size is said, logs director.size_refused, and nothing is listed or consulted', async () => {
    const f = fakeContext([listing()], { size: 'units.build names no unit' });
    await relay(delivery(MUG), f);
    const said = 'harness rejected /agent/v1/channel/size: HTTP 400: units.build names no unit';
    expect(f.sizes).toEqual([{ units: { build: 1 } }]);
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output(`the build could not be sized (${said}) — send your message again`)],
      warnings: [{ event: 'director.size_refused', fields: { error: said } }],
    });
  });

  it('an empty message and two attachments size nothing', async () => {
    const empty = fakeContext();
    await relay(delivery('   '), empty);
    const two = fakeContext();
    await relay(
      delivery('edit these', undefined, 'c1', [
        attachment('/channel/upload-0123456789abcdef/a.png'),
        attachment('/channel/upload-0123456789abcdef/b.jpeg'),
      ]),
      two,
    );
    expect([empty.sizes, two.sizes]).toEqual([[], []]);
  });

  it('says a missing analyst, and logs director.member_missing', async () => {
    const f = fakeContext([listing()], { roster: ['writer-1', 'critic-1'] });
    await relay(delivery(MUG), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      posts: [output('analyst is not on the channel — send your message again')],
      warnings: [{ event: 'director.member_missing', fields: { member: 'analyst' } }],
    });
  });

  it('says a refused consult, with its reason, and logs director.consult_refused', async () => {
    const f = fakeContext([listing()], { consult: 'unknown_handle' });
    const d = delivery(MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [{ delivery: d.deliveryId, to: 'analyst-1', text: analystText(MUG) }],
      posts: [output('consult refused (analyst-1): unknown_handle — send your message again')],
      warnings: [{ event: 'director.consult_refused', fields: { to: 'analyst-1', reason: 'unknown_handle' } }],
    });
  });

  it('consults a renumbered member at its handle now', async () => {
    const f = fakeContext([listing()], { roster: ['analyst-2', 'writer-1', 'critic-1'] });
    const d = delivery(MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [{ delivery: d.deliveryId, to: 'analyst-2', text: analystText(MUG) }],
    });
  });
});

describe('the director: the analyst’s consult carries the attachments, the history and the uploads (R27; A22)', () => {
  it('every attachment’s path, an image or not, and the channel’s uploaded images: each upload folder listed — a file of the name is none — its PNG and JPEG files kept', async () => {
    const f = fakeContext([], {
      run: (call) => {
        const path = String(call.arguments['path']);
        if (path === '/channel')
          return listing(
            'b1.png',
            UPLOAD_FOLDER,
            'upload-aaaaaaaaaaaaaaaa',
            'upload-fedcba9876543210/',
            'upload-short/',
            'notes/',
          );
        if (path === '/channel/upload-0123456789abcdef') return listing('photo.JPG', 'notes.txt', 'inner/');
        return listing('a.png', 'b.jpeg', 'c.gif');
      },
    });
    const message = 'In b1.png, make it red';
    const d = delivery(message, undefined, 'c1', [
      attachment('/channel/upload-0123456789abcdef/notes.txt'),
      attachment(UPLOAD),
    ]);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, listOf('upload-0123456789abcdef'), listOf('upload-fedcba9876543210')],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(message, {
            attached: ['/channel/upload-0123456789abcdef/notes.txt', UPLOAD],
            uploads: [UPLOAD, '/channel/upload-fedcba9876543210/a.png', '/channel/upload-fedcba9876543210/b.jpeg'],
          }),
        },
      ],
    });
  });

  it('follows an upload folder’s listing to its end', async () => {
    const f = fakeContext([
      listing(UPLOAD_FOLDER),
      JSON.stringify({ entries: entriesOf(['a.png']), next_after: 'a.png' }),
      listing('b.png'),
    ]);
    const d = delivery(MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        listOf('upload-0123456789abcdef'),
        { name: 'list_files', args: { path: '/channel/upload-0123456789abcdef', after: 'a.png' } },
      ],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(MUG, {
            uploads: ['/channel/upload-0123456789abcdef/a.png', '/channel/upload-0123456789abcdef/b.png'],
          }),
        },
      ],
    });
  });
});

describe('the director: the channel’s builds, remembered from their records for the analyst (R23, R27)', () => {
  const AGAIN = 'Make the blue cup from scratch again';

  it('a channel holding b1 and b2: their records read, newest first, and carried in the analyst’s consult, each with its request', async () => {
    const f = fakeContext([
      listing('b1-preview.png', 'b1.json', 'b1.png', 'b2-preview.png', 'b2.json', 'b2.png'),
      readPage(B2_RECORD),
      readPage(B1_RECORD),
    ]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2.json'), readCall('b1.json')],
      consults: [
        { delivery: d.deliveryId, to: 'analyst-1', text: analystText(AGAIN, { history: [B2_LINE, B1_LINE] }) },
      ],
    });
    expect(f.record.consults[0]?.text).toBe(
      [
        'classify',
        "History, the channel's builds, newest first:",
        'b2: made by editing b1 — instruction: Make the glaze red. — the user asked: make the glaze red',
        'b1: drawn from scratch — caption: A ceramic coffee mug with a deep blue glaze stands on a pale oak table, softly lit, on a plain grey background. — the user asked: a ceramic coffee mug with a blue glaze on a wooden table',
        'The first build, the oldest listed: b1',
        'Uploaded images in this channel: none',
        'Attached to this message: none',
        'Classify this request: Make the blue cup from scratch again',
      ].join('\n'),
    );
  });

  it('a record with no request, written before R29, gives its line without one', async () => {
    const f = fakeContext([listing('b1.json'), readPage(recordJson(B1_FIELDS))]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record.consults).toEqual([
      {
        delivery: d.deliveryId,
        to: 'analyst-1',
        text: analystText(AGAIN, { history: [`b1: drawn from scratch — caption: ${CAPTION}`] }),
      },
    ]);
  });

  // The code review of R23 (2026-11-05): the records were read one after another.
  it('reads the records at once, not one after another', async () => {
    let inFlight = 0;
    let most = 0;
    const f = fakeContext([], {
      run: async (call) => {
        if (call.name === 'list_files') return listing('b1.json', 'b2.json');
        inFlight += 1;
        most = Math.max(most, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight -= 1;
        return readPage(call.arguments['path'] === '/channel/b1.json' ? B1_RECORD : B2_RECORD);
      },
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(most).toBe(2);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2.json'), readCall('b1.json')],
      consults: [
        { delivery: d.deliveryId, to: 'analyst-1', text: analystText(AGAIN, { history: [B2_LINE, B1_LINE] }) },
      ],
    });
  });

  it('a channel with images but no record sends no history, and reads nothing', async () => {
    const f = fakeContext([listing('b1-preview.png', 'b1.png', 'notes.json', 'ab1.json', 'b1.json.txt')]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [{ delivery: d.deliveryId, to: 'analyst-1', text: analystText(AGAIN) }],
    });
  });

  it('reads at most the newest eight, by number — b10 after b9, a correction’s b<n>e<k>.json before b<n>e.json before its b<n>.json', async () => {
    const names = [
      ...Array.from({ length: 10 }, (_, i) => `b${String(i + 1)}.json`),
      'b10e.json',
      'b10e2.json',
      'b10e3.json',
    ];
    const prompt = (name: string): string => `a mug numbered ${name}`;
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files'
          ? listing(...[...names].sort(byCodeUnit))
          : readPage(
              recordJson({ command: 'generate', pipeline: 'z-image', prompt: prompt(String(call.arguments['path'])) }),
            ),
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    const newest = ['b10e3', 'b10e2', 'b10e', 'b10', 'b9', 'b8', 'b7', 'b6'];
    // A correction drawn again from a caption (R37 (c) as amended 2026-12-07) is said as the critic's correction.
    const line = (b: string): string =>
      b.includes('e')
        ? `${b}: the critic's correction of b10, drawn again from scratch — caption: a mug numbered /channel/${b}.json — this is the picture the user was shown for b10`
        : `${b}: drawn from scratch — caption: a mug numbered /channel/${b}.json`;
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, ...newest.map((b) => readCall(`${b}.json`))],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(AGAIN, {
            history: newest.map(line),
          }),
        },
      ],
    });
  });

  // The A14 run at 3350bd23 (2026-12-07): from the thirteenth build on, "In b3.png, make the glaze red" reached the
  // analyst with no b3 in the history, and it read it as a redo of b3 or an edit of the newest build.
  it('past the newest eight, carries the records of each build the message names, once, oldest last, and none it does not hold', async () => {
    const names = [...Array.from({ length: 12 }, (_, i) => `b${String(i + 1)}.json`), 'b2e.json'];
    const prompt = (name: string): string => `a mug numbered ${name}`;
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files'
          ? listing(...[...names].sort(byCodeUnit))
          : readPage(
              recordJson({ command: 'generate', pipeline: 'z-image', prompt: prompt(String(call.arguments['path'])) }),
            ),
    });
    const message = 'In b3.png, make the glaze red, like b2e, b12 and b99';
    const d = delivery(message);
    await relay(d, f);
    const listed = ['b12', 'b11', 'b10', 'b9', 'b8', 'b7', 'b6', 'b5', 'b3', 'b2e', 'b2'];
    const line = (b: string): string =>
      b === 'b2e'
        ? `b2e: the critic's correction of b2, drawn again from scratch — caption: a mug numbered /channel/b2e.json — this is the picture the user was shown for b2`
        : `${b}: drawn from scratch — caption: a mug numbered /channel/${b}.json`;
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, ...listed.map((b) => readCall(`${b}.json`))],
      consults: [
        { delivery: d.deliveryId, to: 'analyst-1', text: analystText(message, { history: listed.map(line) }) },
      ],
    });
  });

  // The short review of 12e5a0d59 (R1-DESIGN-001, 2026-12-08): past the eight, naming b3 carried b3.json alone, so its
  // line said "not the picture the user was shown" while b3e, the one shown, had no line; naming b3e left out b3.
  it.each([
    ['In b3.png, make the glaze red', 'b3'],
    ['In b3e.png, make the glaze red', 'b3e'],
  ])(
    'past the newest eight, carries every record of the build "%s" names (%s), with its shown note',
    async (message) => {
      const reads: Record<string, string> = {
        '/channel/b3e.json': readPage(
          recordJson({ ...B2_FIELDS, instruction: 'Move it left.', source: '/channel/b3.png' }),
        ),
        '/channel/b3-shown.json': readPage('{"build":"b3","shown":"b3e"}'),
      };
      for (let n = 1; n <= 12; n += 1) reads[`/channel/b${String(n)}.json`] = readPage(B1_RECORD);
      const f = fakeContext([], {
        run: (call) =>
          call.name === 'list_files'
            ? listing(
                ...Object.keys(reads)
                  .map((p) => p.slice('/channel/'.length))
                  .sort(byCodeUnit),
              )
            : (reads[String(call.arguments['path'])] ?? ''),
      });
      const d = delivery(message);
      await relay(d, f);
      const drawn = `drawn from scratch — caption: ${CAPTION} — the user asked: ${MUG}`;
      const newest = ['b12', 'b11', 'b10', 'b9', 'b8', 'b7', 'b6', 'b5'];
      expect(f.record).toEqual({
        ...NOTHING,
        calls: [LIST, readCall('b3-shown.json'), ...[...newest, 'b3e', 'b3'].map((b) => readCall(`${b}.json`))],
        consults: [
          {
            delivery: d.deliveryId,
            to: 'analyst-1',
            text: analystText(message, {
              history: [
                ...newest.map((b) => `${b}: ${drawn}`),
                "b3e: the critic's correction of b3, made by editing b3 — instruction: Move it left. — this is the picture the user was shown for b3",
                `b3: ${drawn} — not the picture the user was shown for b3`,
              ],
            }),
          },
        ],
      });
    },
  );

  it('says which of a corrected build’s pictures the user was shown, from the director’s note, that one first; without a note a correction as before (R37 (c) as amended 2026-12-07; R1-DESIGN-001)', async () => {
    const reads: Readonly<Record<string, string>> = {
      '/channel/b4.json': readPage(B1_RECORD),
      '/channel/b3.json': readPage(B1_RECORD),
      '/channel/b3e.json': readPage(
        recordJson({ ...B2_FIELDS, instruction: 'Move it left.', source: '/channel/b3.png' }),
      ),
      '/channel/b3e2.json': readPage(
        recordJson({ ...B2_FIELDS, instruction: 'Move it far left.', source: '/channel/b3.png' }),
      ),
      '/channel/b3-shown.json': readPage('{"build":"b3","shown":"b3e"}'),
      '/channel/b2e.json': readPage(recordJson({ ...B2_FIELDS, instruction: 'Add steam.', source: '/channel/b2.png' })),
      '/channel/b2.json': readPage(B1_RECORD),
    };
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files'
          ? listing(...Object.keys(reads).map((p) => p.slice('/channel/'.length)))
          : (reads[String(call.arguments['path'])] ?? ''),
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    const drawn = `drawn from scratch — caption: ${CAPTION} — the user asked: ${MUG}`;
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        readCall('b3-shown.json'),
        ...['b4', 'b3e', 'b3e2', 'b3', 'b2e', 'b2'].map((b) => readCall(`${b}.json`)),
      ],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(AGAIN, {
            history: [
              `b4: ${drawn}`,
              "b3e: the critic's correction of b3, made by editing b3 — instruction: Move it left. — this is the picture the user was shown for b3",
              "b3e2: the critic's correction of b3, made by editing b3 — instruction: Move it far left. — not the picture the user was shown for b3",
              `b3: ${drawn} — not the picture the user was shown for b3`,
              "b2e: the critic's correction of b2, made by editing b2 — instruction: Add steam. — this is the picture the user was shown for b2",
              `b2: ${drawn}`,
            ],
          }),
        },
      ],
    });
  });

  it('a shown note that does not read is logged director.shown_unreadable at warn and its build’s lines say as before', async () => {
    const reads: Readonly<Record<string, string>> = {
      '/channel/b3.json': readPage(B1_RECORD),
      '/channel/b3e.json': readPage(
        recordJson({ ...B2_FIELDS, instruction: 'Move it left.', source: '/channel/b3.png' }),
      ),
      '/channel/b3-shown.json': readPage('{"build":"b3","shown":"b4e"}'),
    };
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files'
          ? listing(...Object.keys(reads).map((p) => p.slice('/channel/'.length)))
          : (reads[String(call.arguments['path'])] ?? ''),
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record.consults.map((c) => c.text.split('\n').slice(2, 4))).toEqual([
      [
        "b3e: the critic's correction of b3, made by editing b3 — instruction: Move it left. — this is the picture the user was shown for b3",
        `b3: drawn from scratch — caption: ${CAPTION} — the user asked: ${MUG}`,
      ],
    ]);
    expect(f.record.warnings).toEqual([
      {
        event: 'director.shown_unreadable',
        fields: { file: 'b3-shown.json', reason: 'its picture b4e is neither b3 nor a correction of it' },
      },
    ]);
  });

  it('reads a shown note strictly, and writes it as it reads it back', () => {
    expect([
      readShown(3, shownText(3, 'b3e2')),
      readShown(3, shownText(3, 'b3')),
      readShown(3, 'not json'),
      readShown(3, '{"build":"b3"}'),
      readShown(3, '{"shown":"b31e"}'),
      readShown(3, '{"shown":"b3e6"}'),
      shownFile(12),
    ]).toEqual([
      { ok: true, picture: 'b3e2' },
      { ok: true, picture: 'b3' },
      { ok: false, reason: 'it is not JSON' },
      { ok: false, reason: 'it names no shown picture' },
      { ok: false, reason: 'its picture b31e is neither b3 nor a correction of it' },
      { ok: false, reason: 'its picture b3e6 is neither b3 nor a correction of it' },
      'b12-shown.json',
    ]);
    expect([
      recordLine('b3e2.json', recordJson({ ...B1_FIELDS }), 'not-shown'),
      recordLine('b3.json', recordJson({ ...B1_FIELDS }), 'shown'),
      recordLine('b3e.json', recordJson({ ...B1_FIELDS }), 'none'),
    ]).toEqual([
      {
        ok: true,
        line: `b3e2: the critic's correction of b3, drawn again from scratch — caption: ${CAPTION} — not the picture the user was shown for b3`,
      },
      {
        ok: true,
        line: `b3: drawn from scratch — caption: ${CAPTION} — this is the picture the user was shown for b3`,
      },
      { ok: true, line: `b3e: the critic's correction of b3, drawn again from scratch — caption: ${CAPTION}` },
    ]);
  });

  it('follows a record read in pages to its end, at each next_offset', async () => {
    const cut = 100;
    const f = fakeContext([
      listing('b1.json'),
      readPage(B1_RECORD.slice(0, cut), Buffer.byteLength(B1_RECORD), cut),
      readPage(B1_RECORD.slice(cut), Buffer.byteLength(B1_RECORD)),
    ]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json'), readCall('b1.json', cut)],
      consults: [{ delivery: d.deliveryId, to: 'analyst-1', text: analystText(AGAIN, { history: [B1_LINE] }) }],
    });
  });

  it('carries a caption, instruction or request across lines on one line, its runs of space made one', async () => {
    const f = fakeContext([
      listing('b1.json'),
      readPage(
        recordJson({
          command: 'edit',
          pipeline: 'omnigen-v1',
          instruction: 'Make it red.\n\n  Keep   the handle.',
          source: '/channel/upload-0123456789abcdef/photo.JPG',
          request: 'make it\nred',
        }),
      ),
    ]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record.consults).toEqual([
      {
        delivery: d.deliveryId,
        to: 'analyst-1',
        text: analystText(AGAIN, {
          history: [
            'b1: made by editing the uploaded image photo.JPG — instruction: Make it red. Keep the handle. — the user asked: make it red',
          ],
        }),
      },
    ]);
  });

  it('leaves out each record that does not parse, logging director.record_unreadable at warn, and carries the rest', async () => {
    const reads: Readonly<Record<string, string>> = {
      '/channel/b1.json': readPage('{"command": "generate",'),
      '/channel/b2.json': readPage(recordJson({ command: 'generate', pipeline: 'z-image' })),
      '/channel/b3.json': refusal('not_found'),
      '/channel/b4.json': readPage(recordJson({ command: 'upscale', pipeline: 'z-image', prompt: 'x' })),
      '/channel/b5.json': readPage('[1, 2]'),
      '/channel/b6.json': readPage('{}'),
      '/channel/b7.json': readPage(recordJson({ command: 'edit', pipeline: 'omnigen-v1', instruction: 'Redden it.' })),
      '/channel/b8.json': readPage(B1_RECORD),
    };
    // The listing's own sizes: b6.json's is over the bound, so it is never read.
    const entries = Object.keys(reads).map((p) => {
      const name = p.slice('/channel/'.length);
      return { name, type: 'file', size: name === 'b6.json' ? 70_000 : 1 };
    });
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files' ? JSON.stringify({ entries }) : (reads[String(call.arguments['path'])] ?? ''),
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    const unreadable = (file: string, reason: string) => ({
      event: 'director.record_unreadable',
      fields: { file, reason },
    });
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, ...['b8', 'b7', 'b5', 'b4', 'b3', 'b2', 'b1'].map((b) => readCall(`${b}.json`))],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(AGAIN, {
            history: [`b8: drawn from scratch — caption: ${CAPTION} — the user asked: ${MUG}`],
          }),
        },
      ],
      warnings: [
        unreadable('b7.json', 'it has no source'),
        unreadable('b6.json', 'it is 70000 bytes, over 65536'),
        unreadable('b5.json', 'it is not a JSON object'),
        unreadable('b4.json', 'its command is neither generate nor edit'),
        unreadable('b3.json', 'read_file refused it: not_found'),
        unreadable('b2.json', 'it has no prompt'),
        unreadable('b1.json', 'it is not JSON'),
      ],
    });
  });

  // The studio's first A26 run, 2026-11-05: the real analyst copied the path in "b2: edit of /channel/b1.png …" — the
  // edit's source — as the build's IMAGE, and took no notice that b1e was the picture the user was shown.
  it('names a critic’s correction as the picture the user was shown for its build, and leaves out a record whose source is no build’s image or upload', async () => {
    const reads: Readonly<Record<string, string>> = {
      '/channel/b2.json': readPage(recordJson({ ...B2_FIELDS, source: '/tmp/elsewhere.png' })),
      '/channel/b1e.json': readPage(
        recordJson({ ...B2_FIELDS, source: '/channel/b1.png', instruction: 'Make the mug larger.', request: MUG }),
      ),
      '/channel/b1.json': readPage(B1_RECORD),
    };
    const f = fakeContext([], {
      run: (call) =>
        call.name === 'list_files'
          ? listing('b1.json', 'b1e.json', 'b2.json')
          : (reads[String(call.arguments['path'])] ?? ''),
    });
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2.json'), readCall('b1e.json'), readCall('b1.json')],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'analyst-1',
          text: analystText(AGAIN, {
            history: [
              "b1e: the critic's correction of b1, made by editing b1 — instruction: Make the mug larger. — this is the picture the user was shown for b1",
              B1_LINE,
            ],
          }),
        },
      ],
      warnings: [
        {
          event: 'director.record_unreadable',
          fields: { file: 'b2.json', reason: "its source /tmp/elsewhere.png is no build's image or upload" },
        },
      ],
    });
  });

  it('leaves out a record whose read makes no progress, rather than reading it forever', async () => {
    const f = fakeContext([listing('b1.json'), readPage('', 10, 0)]);
    const d = delivery(AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json')],
      consults: [{ delivery: d.deliveryId, to: 'analyst-1', text: analystText(AGAIN) }],
      warnings: [
        {
          event: 'director.record_unreadable',
          fields: { file: 'b1.json', reason: 'its read stopped at byte 0 of 10' },
        },
      ],
    });
  });

  it('throws on a read_file answer that is not the SDK’s page, and consults no one', async () => {
    const f = fakeContext([listing('b1.json'), commandResult(0)]);
    await expect(handler(delivery(AGAIN), f.context)).rejects.toThrow(
      'read_file answered no page: {"exit_code":0,"stdout":"","stderr":""}',
    );
    expect(f.record).toEqual({ ...NOTHING, calls: [LIST, readCall('b1.json')] });
  });

  it('the writer’s consult carries no history: only the analyst’s lines (R23 as amended by R27)', async () => {
    const f = fakeContext([]);
    const d = analystGather('CASE: new', AGAIN, analystText(AGAIN, { history: [B2_LINE, B1_LINE] }));
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: captionAsk(AGAIN) }],
    });
    expect(f.record.consults[0]?.text).not.toContain('History');
  });
});

describe('the director: the analyst’s answer, read strictly and checked against the channel (R28; A23)', () => {
  const RED = 'make the glaze red';
  /** The channel the checks read: b1 (a generate) and b2 (an edit of b1.png), their images and records, an upload. */
  const CHANNEL: Readonly<Record<string, string>> = {
    '/channel': listing('b1.json', 'b1.png', 'b2.json', 'b2.png', UPLOAD_FOLDER),
    '/channel/upload-0123456789abcdef': listing('photo.JPG'),
    '/channel/b1.json': readPage(B1_RECORD),
    '/channel/b2.json': readPage(B2_RECORD),
  };
  const channel = (over: Readonly<Record<string, string>> = {}) =>
    fakeContext([], {
      run: (call) => ({ ...CHANNEL, ...over })[String(call.arguments['path'])] ?? refusal('not_found'),
    });

  // R35: read from the consult the director wrote, so the turn keeps no state.
  it('takes an edit-build beside an attached image as that upload, logged, and leaves a new one new', async () => {
    const message = 'make it brighter';
    const ask = analystText(message, { attached: [UPLOAD], uploads: [UPLOAD], history: ['b1: drawn'] });
    const f = channel();
    await relay(analystGather('CASE: edit-build\nIMAGE: b1\nCHANGE: brighter', message, ask), f);
    expect(f.record.consults.map((c) => c.text)).toEqual([
      instructAsk(UPLOAD, message, editUpload(UPLOAD, 'brighter')),
    ]);
    expect(f.record.infos).toEqual([{ event: 'director.edit_attached', fields: { image: 'b1', taken: UPLOAD } }]);

    const drawn = 'forget this and draw a dragon';
    const g = channel();
    const askNew = analystText(drawn, { attached: [UPLOAD], uploads: [UPLOAD] });
    await relay(analystGather('CASE: new', drawn, askNew), g);
    expect(g.record.consults.map((c) => c.text)).toEqual([captionAsk(drawn)]);
    expect(g.record.infos).toEqual([]);
  });

  it.each([
    // new needs nothing of the channel: no listing.
    ['new', 'CASE: new', MUG, [], captionAsk(MUG)],
    [
      'edit-build',
      'CASE: edit-build\nIMAGE: /channel/b1.png\nCHANGE: the glaze red',
      RED,
      [LIST],
      instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'the glaze red')),
    ],
    [
      'edit-upload',
      `CASE: edit-upload\nIMAGE: ${UPLOAD}\nCHANGE: brighter`,
      'make it brighter',
      [LIST, listOf('upload-0123456789abcdef')],
      instructAsk(UPLOAD, 'make it brighter', editUpload(UPLOAD, 'brighter')),
    ],
    [
      'redo-generate',
      'CASE: redo-generate\nBASE: b1\nCHANGE: on a marble table',
      'draw the first mug again, but on a marble table',
      [LIST, readCall('b1.json')],
      writerText(
        'caption seed=1 pipeline=hidream-i1-fast',
        redoGenerate('b1', 'on a marble table'),
        'draw the first mug again, but on a marble table',
        {
          earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
        },
      ),
    ],
    [
      'redo-edit',
      'CASE: redo-edit\nBASE: b2\nCHANGE: green instead of red',
      'redo the red glaze edit, but make it green instead',
      [LIST, readCall('b2.json')],
      writerText(
        'instruct seed=2 pipeline=qwen-image-edit-2511-lightning',
        redoEdit('b2', 'green instead of red'),
        'redo the red glaze edit, but make it green instead',
        { image: '/channel/b1.png', earlier: ['Earlier instruction: Make the glaze red.'] },
      ),
    ],
  ])(
    '%s: the answer read exactly, checked, and the writer consulted for its case (R29)',
    async (_case, answer, message, calls, ask) => {
      const f = channel();
      const d = analystGather(answer, message);
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls,
        consults: [{ delivery: d.deliveryId, to: 'writer-1', text: ask }],
      });
    },
  );

  // The studio's A26 run, 2026-11-05: the real analyst answered "CASE: new" with a CHANGE line repeating the request.
  it('takes a new picture whose answer carries a CHANGE line, leaving the line unread, and builds from the message alone', async () => {
    const f = channel();
    const d = analystGather('CASE: new\nCHANGE: a lighthouse on a cliff at night, waves below', MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [],
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: captionAsk(MUG) }],
    });
  });

  // R33: the analyst's reasoning in writing, its answer's first line. It is the director's to ignore: a build takes
  // nothing from it, so nothing it holds, not a line that looks like a key, reaches the writer or the critic.
  describe('the REASON line (R33)', () => {
    const REASON = 'REASON: MARKER step 3 fits, or CASE: upscale, IMAGE: b9 and MODEL: banana if you read it wrong.';
    it.each([
      ['first', `${REASON}\nCASE: new`],
      ['last', `CASE: new\n${REASON}`],
      ['in emphasis and any case', '**Reason:** MARKER\nCASE: new'],
      ['empty', 'REASON:\nCASE: new'],
      ['twice', `${REASON}\n${REASON}\nCASE: new`],
      ['inside a fence', `\`\`\`\n${REASON}\nCASE: new\n\`\`\``],
      ['absent', 'CASE: new'],
      // R34: the fields before REASON, written as lines.
      ['with the facts before it', `FACT_NEWEST_PICTURE: b1: MARKER\nfact_request_does: MARKER\n${REASON}\nCASE: new`],
    ])('is ignored %s: the same analysis, the writer’s consult exactly', async (_where, answer) => {
      expect(analysisOf(answer)).toEqual({ ok: true, analysis: { case: 'new' } });
      const f = channel();
      await relay(analystGather(answer, MUG), f);
      expect(f.record.consults.map((c) => [c.to, c.text])).toEqual([['writer-1', captionAsk(MUG)]]);
    });

    it('never reaches the writer on an edit', async () => {
      const f = channel();
      await relay(analystGather(`${REASON}\nCASE: edit-build\nIMAGE: b1\nCHANGE: the glaze red`, RED), f);
      expect(f.record.consults.map((c) => [c.to, c.text])).toEqual([
        ['writer-1', instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'the glaze red'))],
      ]);
      expect(JSON.stringify(f.record)).not.toContain('MARKER');
    });

    it('leaves every other line’s check exact: a missing CHANGE beside MODEL, a stray line, a second CASE', () => {
      expect([
        analysisOf(`${REASON}\nCASE: redo-generate\nBASE: b1\nMODEL: other`),
        analysisOf(`${REASON}\nA second line of reasoning.\nCASE: new`),
        analysisOf(`REASONS: x\nCASE: new`),
        analysisOf(`Reasoning: x\nCASE: new`),
        analysisOf(`FACT: x\nCASE: new`),
        analysisOf(`${REASON}\nCASE: new\nCASE: new`),
        analysisOf(REASON),
      ]).toEqual([
        { ok: false, why: "the analyst's answer has no CHANGE line, which redo-generate needs" },
        {
          ok: false,
          why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: A second line of reasoning.",
        },
        {
          ok: false,
          why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: REASONS: x",
        },
        {
          ok: false,
          why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: Reasoning: x",
        },
        {
          ok: false,
          why: "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: FACT: x",
        },
        { ok: false, why: "the analyst's answer has more than one CASE line" },
        { ok: false, why: "the analyst's answer has no CASE line" },
      ]);
    });

    // A30: the reply turns the analyst's gather posts itself — its reading's Read as line, a refused reading — carry
    // the same text with REASON as without it, and nothing of REASON.
    it.each([
      [
        'a Read as line, the writer missing',
        'CASE: redo-generate\nBASE: b1\nCHANGE: on a marble table',
        ['analyst-1', 'critic-1'],
      ],
      ['a refused reading, a BASE the channel does not hold', 'CASE: redo-generate\nBASE: b9\nCHANGE: red', undefined],
    ])('never reaches a reply turn: %s', async (_turn, answer, roster) => {
      const run = (call: { arguments: Record<string, unknown> }) =>
        CHANNEL[String(call.arguments['path'])] ?? refusal('not_found');
      const without = fakeContext([], { run, ...(roster === undefined ? {} : { roster }) });
      await relay(analystGather(answer, RED), without);
      const withReason = fakeContext([], { run, ...(roster === undefined ? {} : { roster }) });
      await relay(analystGather(`${REASON}\n${answer}`, RED), withReason);
      expect(without.record.posts).toHaveLength(1);
      expect(withReason.record).toEqual(without.record);
      expect(JSON.stringify(withReason.record)).not.toContain('MARKER');
    });
  });

  it('reads the answer’s keys in any case and in emphasis, inside a code fence, its values trimmed, and carries R28’s form on', async () => {
    const f = channel();
    const d = analystGather('```\n**Case:** Edit-Build\n`image`: b1\n\n  change:  the glaze red  \n```', RED);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'writer-1',
          text: instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'the glaze red')),
        },
      ],
    });
  });

  it.each([
    [
      'an unknown case',
      'CASE: upscale',
      [],
      "the analyst's CASE line, upscale, is none of new, edit-build, edit-upload, redo-generate, redo-edit",
    ],
    ['no CASE line', 'IMAGE: /channel/b1.png\nCHANGE: red', [], "the analyst's answer has no CASE line"],
    ['an empty CASE line', 'CASE:', [], "the analyst's CASE line is empty"],
    [
      'a line before the answer',
      'Sure! Here it is.\nCASE: new',
      [],
      "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: Sure! Here it is.",
    ],
    [
      'a line after the answer',
      'CASE: new\nI hope this helps.',
      [],
      "the analyst's answer has a line that is not CASE, IMAGE, BASE, CHANGE, MODEL or ITEM: I hope this helps.",
    ],
    ['two CASE lines', 'CASE: new\nCASE: edit-build', [], "the analyst's answer has more than one CASE line"],
    [
      'new with an IMAGE line',
      'CASE: new\nIMAGE: /channel/b1.png',
      [],
      "the analyst's answer has a IMAGE line, which new does not take",
    ],
    [
      'an edit-build with no IMAGE line',
      'CASE: edit-build\nCHANGE: red',
      [],
      "the analyst's answer has no IMAGE line, which edit-build needs",
    ],
    [
      'an edit-build with no CHANGE line',
      'CASE: edit-build\nIMAGE: /channel/b1.png',
      [],
      "the analyst's answer has no CHANGE line, which edit-build needs",
    ],
    [
      'an empty CHANGE line',
      'CASE: edit-build\nIMAGE: /channel/b1.png\nCHANGE:  ',
      [],
      "the analyst's CHANGE line is empty",
    ],
    [
      'an IMAGE missing from the listing',
      'CASE: edit-build\nIMAGE: /channel/b9.png\nCHANGE: red',
      [LIST],
      "the analyst's IMAGE line, /channel/b9.png, names an image this channel does not hold",
    ],
    [
      'an IMAGE that is no image of the channel',
      'CASE: edit-build\nIMAGE: the blue mug\nCHANGE: red',
      [LIST],
      "the analyst's IMAGE line, the blue mug, is not an image in this channel",
    ],
    [
      'a critic’s correction the channel does not hold, nor its build',
      'CASE: edit-build\nIMAGE: b5e\nCHANGE: red',
      [LIST],
      "the analyst's IMAGE line, b5e, names an image this channel does not hold",
    ],
    [
      'an upload missing from its folder',
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/other.png\nCHANGE: red',
      [LIST, listOf('upload-0123456789abcdef')],
      "the analyst's IMAGE line, /channel/upload-0123456789abcdef/other.png, names an image this channel does not hold",
    ],
    [
      'an upload missing from its folder, named as a build’s picture the root does not hold',
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/b9.png\nCHANGE: red',
      [LIST, listOf('upload-0123456789abcdef')],
      "the analyst's IMAGE line, /channel/upload-0123456789abcdef/b9.png, names an image this channel does not hold",
    ],
    [
      'an upload that is no PNG or JPEG',
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/notes.txt\nCHANGE: red',
      [LIST],
      "the analyst's IMAGE line, /channel/upload-0123456789abcdef/notes.txt, is not a PNG or JPEG",
    ],
    [
      'a BASE missing from the channel',
      'CASE: redo-generate\nBASE: b9\nCHANGE: red',
      [LIST],
      "the analyst's BASE line, b9, names a build this channel does not hold",
    ],
    [
      'a BASE that is no build',
      'CASE: redo-generate\nBASE: the first mug\nCHANGE: red',
      [LIST],
      "the analyst's BASE line, the first mug, is not a build (b<n> or b<n>e)",
    ],
  ])('%s is said with its line and value, and nothing runs', async (_case, answer, calls, why) => {
    const f = channel();
    await relay(analystGather(answer, RED), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls,
      posts: [output(`${why} — send your message again`)],
      warnings: [{ event: 'director.analysis_refused', fields: { why } }],
    });
  });

  it('a BASE whose record cannot be read is said, naming why', async () => {
    const f = channel({ '/channel/b1.json': readPage(recordJson({ ...B1_FIELDS, seed: -1 })) });
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: red', RED), f);
    const why =
      "the analyst's BASE line, b1, names a build whose record cannot be read: its seed is not a whole number from 0 to 2147483647";
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json')],
      posts: [output(`${why} — send your message again`)],
      warnings: [{ event: 'director.analysis_refused', fields: { why } }],
    });
  });

  it('a redo-edit whose source has gone is said, and nothing runs (R29; A24)', async () => {
    const f = channel({ '/channel': listing('b2.json', 'b2.png') });
    await relay(analystGather('CASE: redo-edit\nBASE: b2\nCHANGE: green', RED), f);
    const why = "the analyst's BASE line, b2, names an edit of /channel/b1.png, which this channel no longer holds";
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2.json')],
      posts: [output(`${why} — send your message again`)],
      warnings: [{ event: 'director.analysis_refused', fields: { why } }],
    });
  });

  // The studio's first A26 run, 2026-11-05: the real analyst answered redo-edit with BASE b1 for "redo the sailboat,
  // but at sunset" and "the same mug as b1 but green", b1's line saying it was drawn from scratch. BASE is what the
  // user meant to redo, and a redo of a generate can only be a redo-generate: the record's kind is taken, not refused.
  it.each([
    [
      'a redo-edit of a generate is taken as a redo-generate',
      'CASE: redo-edit\nBASE: b1\nCHANGE: at sunset',
      'b1',
      ['redo-edit', 'redo-generate'],
      writerText('caption seed=1 pipeline=hidream-i1-fast', redoGenerate('b1', 'at sunset'), 'redo it, but at sunset', {
        earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
      }),
      'Read as: b1 drawn again with a change: at sunset.',
    ],
    [
      'a redo-generate of an edit is taken as a redo-edit',
      'CASE: redo-generate\nBASE: b2\nCHANGE: at sunset',
      'b2',
      ['redo-generate', 'redo-edit'],
      writerText(
        'instruct seed=2 pipeline=qwen-image-edit-2511-lightning',
        redoEdit('b2', 'at sunset'),
        'redo it, but at sunset',
        { image: '/channel/b1.png', earlier: ['Earlier instruction: Make the glaze red.'] },
      ),
      'Read as: the edit b2 made again with a change: at sunset, on b1.png.',
    ],
  ])(
    '%s from its record, logged director.redo_kind_from_record at info, and the reply reads as it',
    async (_case, answer, base, [analyst, record], ask, readAsText) => {
      const f = channel();
      const d = analystGather(answer, 'redo it, but at sunset');
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls: [LIST, readCall(`${base}.json`)],
        consults: [{ delivery: d.deliveryId, to: 'writer-1', text: ask }],
        infos: [{ event: 'director.redo_kind_from_record', fields: { base, analyst, record } }],
      });
      // The reply's Read as line comes from the lines the writer's consult carries on (lookAsk, then readAsLine).
      const carried = writerAskOf(ask);
      expect(readAsLine(carried.analysis, carried.image)).toBe(readAsText);
    },
  );

  /** The channel with b2's critic's correction b2e (an edit of b2.png) beside b1 and b2. */
  const B2E_RECORD = readPage(
    recordJson({ ...B2_FIELDS, source: '/channel/b2.png', instruction: 'Make the red glaze glossier.' }),
  );
  const WITH_B2E = {
    '/channel': listing('b1.json', 'b1.png', 'b2.json', 'b2.png', 'b2e.json', 'b2e.png'),
    '/channel/b2e.json': B2E_RECORD,
  };
  /** The writer's consult for a redo-edit of b2e itself, on b2.png, for `message`. */
  const onB2e = (message: string): string =>
    writerText('instruct seed=2 pipeline=qwen-image-edit-2511-lightning', redoEdit('b2e', 'blue'), message, {
      image: '/channel/b2.png',
      earlier: ['Earlier instruction: Make the red glaze glossier.'],
    });

  // The studio's first A26 run, 2026-11-05: for "redo the red glaze edit, but blue" the real analyst gave BASE b2e,
  // the critic's correction, where the user meant their own edit b2.
  it('a redo-edit of the critic’s b<n>e the message does not name is taken as the user’s own edit b<n>, logged director.redo_base_user_edit at info', async () => {
    const f = channel(WITH_B2E);
    const message = 'redo the red glaze edit, but blue';
    const d = analystGather('CASE: redo-edit\nBASE: b2e\nCHANGE: blue', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2e.json'), readCall('b2.json')],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'writer-1',
          text: writerText('instruct seed=2 pipeline=qwen-image-edit-2511-lightning', redoEdit('b2', 'blue'), message, {
            image: '/channel/b1.png',
            earlier: ['Earlier instruction: Make the glaze red.'],
          }),
        },
      ],
      infos: [{ event: 'director.redo_base_user_edit', fields: { base: 'b2e', taken: 'b2' } }],
    });
  });

  it('both corrections at once: a redo-generate of b2e is a redo-edit, of b2', async () => {
    const f = channel(WITH_B2E);
    const message = 'redo the red glaze edit, but blue';
    const d = analystGather('CASE: redo-generate\nBASE: b2e\nCHANGE: blue', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b2e.json'), readCall('b2.json')],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'writer-1',
          text: writerText('instruct seed=2 pipeline=qwen-image-edit-2511-lightning', redoEdit('b2', 'blue'), message, {
            image: '/channel/b1.png',
            earlier: ['Earlier instruction: Make the glaze red.'],
          }),
        },
      ],
      infos: [
        {
          event: 'director.redo_kind_from_record',
          fields: { base: 'b2e', analyst: 'redo-generate', record: 'redo-edit' },
        },
        { event: 'director.redo_base_user_edit', fields: { base: 'b2e', taken: 'b2' } },
      ],
    });
  });

  const GLOSSY = 'redo the glossy edit, but blue';
  it.each([
    ['the message names b2e', 'redo b2e, but blue', WITH_B2E, [LIST, readCall('b2e.json')]],
    [
      'b2 is no edit',
      GLOSSY,
      { ...WITH_B2E, '/channel/b2.json': readPage(B1_RECORD) },
      [LIST, readCall('b2e.json'), readCall('b2.json')],
    ],
    [
      'b2’s record is not in the channel',
      GLOSSY,
      { ...WITH_B2E, '/channel': listing('b2.png', 'b2e.json', 'b2e.png') },
      [LIST, readCall('b2e.json')],
    ],
    [
      'b2’s record cannot be read',
      GLOSSY,
      { ...WITH_B2E, '/channel/b2.json': readPage('{"command": "edit",') },
      [LIST, readCall('b2e.json'), readCall('b2.json')],
    ],
  ])('a redo-edit of b2e stays b2e when %s', async (_case, message, over, calls) => {
    const f = channel(over);
    const d = analystGather('CASE: redo-edit\nBASE: b2e\nCHANGE: blue', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: onB2e(message) }],
    });
  });

  // The studio's third A26 run, 2026-11-05 (the analyst thinking, CASE 28 of 30): IMAGE b1e, b3e and b2e where the
  // history held no critic's correction, only b1, b3 and b2; and edit-build with the attached upload's path for "turn
  // this into a watercolour painting". The channel's facts settle both: the user was shown b<n> itself, and an image's
  // kind is its case's.
  const KIND = 'director.edit_kind_from_image';
  const SHOWN = 'director.image_build_shown';
  it.each([
    [
      'an edit-build of a critic’s correction the channel does not hold is of its build, logged director.image_build_shown',
      'CASE: edit-build\nIMAGE: b1e\nCHANGE: the glaze red',
      [LIST],
      instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'the glaze red')),
      [{ event: SHOWN, fields: { image: 'b1e', taken: 'b1' } }],
      'Read as: an edit of b1.png.',
    ],
    [
      'an edit-build of an upload is an edit-upload, logged director.edit_kind_from_image',
      `CASE: edit-build\nIMAGE: ${UPLOAD}\nCHANGE: red`,
      [LIST, listOf('upload-0123456789abcdef')],
      instructAsk(UPLOAD, RED, editUpload(UPLOAD, 'red')),
      [{ event: KIND, fields: { image: UPLOAD, analyst: 'edit-build', taken: 'edit-upload' } }],
      'Read as: an edit of your upload photo.JPG.',
    ],
    [
      'an edit-upload of a build’s image is an edit-build, logged director.edit_kind_from_image',
      'CASE: edit-upload\nIMAGE: /channel/b1.png\nCHANGE: red',
      [LIST],
      instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'red')),
      [{ event: KIND, fields: { image: '/channel/b1.png', analyst: 'edit-upload', taken: 'edit-build' } }],
      'Read as: an edit of b1.png.',
    ],
    [
      'both at once: an edit-upload of b2e, which the channel does not hold, is an edit-build of b2, each logged',
      'CASE: edit-upload\nIMAGE: b2e\nCHANGE: red',
      [LIST],
      instructAsk('/channel/b2.png', RED, editBuild('/channel/b2.png', 'red')),
      [
        { event: KIND, fields: { image: 'b2e', analyst: 'edit-upload', taken: 'edit-build' } },
        { event: SHOWN, fields: { image: 'b2e', taken: 'b2' } },
      ],
      'Read as: an edit of b2.png.',
    ],
    // Release 0.2.11's gate at c437a922f: "In b2.png, add a small white seagull above the sailboat" read as
    // edit-upload of /channel/upload-…/b2.png, a file no upload's folder holds, while the root holds b2.png.
    [
      'an upload its folder does not hold, named as a build’s picture the root holds, is that build’s, logged director.upload_named_build',
      'CASE: edit-upload\nIMAGE: /channel/upload-0123456789abcdef/b1.png\nCHANGE: red',
      [LIST, listOf('upload-0123456789abcdef')],
      instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'red')),
      [
        {
          event: 'director.upload_named_build',
          fields: {
            image: '/channel/upload-0123456789abcdef/b1.png',
            analyst: 'edit-upload',
            taken: '/channel/b1.png',
          },
        },
      ],
      'Read as: an edit of b1.png.',
    ],
    [
      'the same in a folder the channel does not hold, as an edit-build, logged director.upload_named_build',
      'CASE: edit-build\nIMAGE: upload-fedcba9876543210/b1.png\nCHANGE: red',
      [LIST],
      instructAsk('/channel/b1.png', RED, editBuild('/channel/b1.png', 'red')),
      [
        {
          event: 'director.upload_named_build',
          fields: { image: 'upload-fedcba9876543210/b1.png', analyst: 'edit-build', taken: '/channel/b1.png' },
        },
      ],
      'Read as: an edit of b1.png.',
    ],
  ])('%s at info, and the reply reads as it', async (_case, answer, calls, ask, infos, readAsText) => {
    const f = channel();
    const d = analystGather(answer, RED);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: ask }],
      infos,
    });
    // The reply's Read as line comes from the lines the writer's consult carries on (lookAsk, then readAsLine).
    const carried = writerAskOf(ask);
    expect(readAsLine(carried.analysis, carried.image)).toBe(readAsText);
  });

  it('an upload named as a build’s picture that its folder holds stays that upload, logging nothing', async () => {
    const own = '/channel/upload-0123456789abcdef/b1.png';
    const f = channel({ '/channel/upload-0123456789abcdef': listing('b1.png', 'photo.JPG') });
    const d = analystGather(`CASE: edit-upload\nIMAGE: ${own}\nCHANGE: red`, RED);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, listOf('upload-0123456789abcdef'), listOf('upload-0123456789abcdef')],
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: instructAsk(own, RED, editUpload(own, 'red')) }],
    });
  });

  it('an edit-build of a critic’s correction the channel holds stays that correction, logging nothing', async () => {
    const f = channel(WITH_B2E);
    const d = analystGather('CASE: edit-build\nIMAGE: b2e\nCHANGE: glossier', RED);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST],
      consults: [
        {
          delivery: d.deliveryId,
          to: 'writer-1',
          text: instructAsk('/channel/b2e.png', RED, editBuild('/channel/b2e.png', 'glossier')),
        },
      ],
    });
  });

  // The same run: "CASE: redo-edit / IMAGE: b3 / BASE: b3 / CHANGE: …" for "redo b3 but with the lamp dimmer".
  it.each([
    ['a build', 'b9'],
    ['an empty value', ''],
  ])(
    'a redo whose answer carries an IMAGE line naming %s leaves the line unread: BASE decides the redo',
    async (_case, image) => {
      const f = channel();
      const message = 'redo the red glaze edit, but make it green instead';
      const d = analystGather(`CASE: redo-edit\nIMAGE: ${image}\nBASE: b2\nCHANGE: green instead of red`, message);
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls: [LIST, readCall('b2.json')],
        consults: [
          {
            delivery: d.deliveryId,
            to: 'writer-1',
            text: writerText(
              'instruct seed=2 pipeline=qwen-image-edit-2511-lightning',
              redoEdit('b2', 'green instead of red'),
              message,
              { image: '/channel/b1.png', earlier: ['Earlier instruction: Make the glaze red.'] },
            ),
          },
        ],
      });
    },
  );

  it('a redo’s base on a rung its ladder no longer holds: the rung rides to the artist, which aims as R14 says (R37 (a))', async () => {
    const f = channel({ '/channel/b1.json': readPage(recordJson({ ...B1_FIELDS, pipeline: 'retired-rung' })) });
    const d = analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none', 'b1 again');
    await relay(d, f);
    const ask = writerText('caption seed=1 pipeline=retired-rung', redoGenerate('b1', 'none'), 'b1 again', {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
    expect(f.record.consults).toEqual([{ delivery: d.deliveryId, to: 'writer-1', text: ask }]);
    // The director cannot see the ladders (R37 (a)): the artist, which can, drops the rung and aims at the default.
    const g = fakeContext([listing('b1.json', 'b1.png'), commandResult(0, 'GENERATED 2048x2048 583s')]);
    const w = writerReply(`SHAPE: square\nQUALITY: default\n${CAPTION}`, 'c1', 'b1 again', ask);
    const exchange = await relay(w, g);
    expect(exchange?.consult.text).toEqual(
      drawText(
        'quality=default seed=1 pipeline=retired-rung',
        CAPTION,
        'square',
        'b1 again',
        redoGenerate('b1', 'none'),
      ),
    );
    expect(g.record.calls).toEqual([
      LIST,
      generateCall(2, CAPTION, 'square', 'hidream-i1-fast', asked('b1 again', 'redo-generate', 'b1'), 1),
    ]);
  });

  it.each([
    ['new', 'CASE: new', MUG, [], 'Read as: a new picture.'],
    [
      'edit-build',
      'CASE: edit-build\nIMAGE: /channel/b1.png\nCHANGE: the glaze red',
      RED,
      [LIST],
      'Read as: an edit of b1.png.',
    ],
    [
      'edit-upload',
      `CASE: edit-upload\nIMAGE: ${UPLOAD}\nCHANGE: brighter`,
      'make it brighter',
      [LIST, listOf('upload-0123456789abcdef')],
      'Read as: an edit of your upload photo.JPG.',
    ],
    [
      'redo-generate',
      'CASE: redo-generate\nBASE: b1\nCHANGE: on a marble table',
      'draw the first mug again, but on a marble table',
      [LIST, readCall('b1.json')],
      'Read as: b1 drawn again with a change: on a marble table.',
    ],
    [
      'redo-edit',
      'CASE: redo-edit\nBASE: b2\nCHANGE: green instead of red',
      'redo the red glaze edit, but make it green instead',
      [LIST, readCall('b2.json')],
      'Read as: the edit b2 made again with a change: green instead of red, on b1.png.',
    ],
  ])(
    '%s: a writer missing once the reading is checked is said under the reading’s Read as line (R31 as amended 2026-11-05; A28)',
    async (_case, answer, message, calls, readAs) => {
      const f = fakeContext([], {
        run: (call) => CHANNEL[String(call.arguments['path'])] ?? refusal('not_found'),
        roster: ['analyst-1', 'critic-1'],
      });
      await relay(analystGather(answer, message), f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls,
        posts: [output(`${readAs}\nwriter is not on the channel — send your message again`)],
        warnings: [{ event: 'director.member_missing', fields: { member: 'writer' } }],
      });
    },
  );

  it('a refused writer consult once the reading is checked is said under its Read as line (R31 as amended; A28)', async () => {
    const f = fakeContext([], { consult: 'unknown_handle' });
    const d = analystGather('CASE: new', MUG);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: captionAsk(MUG) }],
      posts: [output('Read as: a new picture.\nconsult refused (writer-1): unknown_handle — send your message again')],
      warnings: [{ event: 'director.consult_refused', fields: { to: 'writer-1', reason: 'unknown_handle' } }],
    });
  });

  it('says an analyst that did not answer, by name', async () => {
    const f = fakeContext();
    await relay(
      delivery('', {
        requests: [{ to: 'analyst-1', text: analystText(MUG) }],
        answers: [{ from: 'analyst-1', outcome: 'timed_out' } as unknown as GatherAnswer],
      }),
      f,
    );
    expect(f.record).toEqual({ ...NOTHING, posts: [output('analyst did not answer — send your message again')] });
  });

  it('reads the message back from its own consult exactly, a line in it that looks like the consult’s own included', async () => {
    const message = 'a mug\nClassify this request: twice\nUploaded images in this channel: none';
    const f = channel();
    const d = analystGather('CASE: new', message, analystText(message));
    await relay(d, f);
    expect(f.record.consults).toEqual([{ delivery: d.deliveryId, to: 'writer-1', text: captionAsk(message) }]);
  });

  it('throws on an analyst’s gather whose consult is not the director’s', async () => {
    const f = fakeContext();
    await expect(handler(analystGather('CASE: new', MUG, `Classify this request: ${MUG}`), f.context)).rejects.toThrow(
      "the analyst's gather names no message: the director's classify consult is missing",
    );
    expect(f.record).toEqual(NOTHING);
  });
});

describe('the director: each case’s build (R29; A24)', () => {
  const MARBLE = 'draw the first mug again, but on a marble table';
  const GREEN = 'redo the red glaze edit, but make it green instead';
  const REDO_GENERATE = redoGenerate('b1', 'on a marble table');
  const REDO_EDIT = redoEdit('b2', 'green instead of red');
  const redoGenerateAsk = (notes = 'seed=1 pipeline=hidream-i1-fast') =>
    writerText(`caption ${notes}`, REDO_GENERATE, MARBLE, {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
  const redoEditAsk = writerText('instruct seed=2 pipeline=qwen-image-edit-2511-lightning', REDO_EDIT, GREEN, {
    image: '/channel/b1.png',
    earlier: ['Earlier instruction: Make the glaze red.'],
  });
  const MARBLE_CAPTION = 'A ceramic coffee mug with a deep blue glaze stands on a white marble table, softly lit.';
  const ROOT = listing('b1.json', 'b1.png', 'b2.json', 'b2.png');

  it('new: generate with the caption, seed n, the request and case new; the critic’s consult carries CASE: new', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')]);
    const d = writerGather();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(1, DEFAULT_RUNGS) }],
    });
    expect(f.record.calls[1]?.args).toEqual({
      prompt: CAPTION,
      aspect: 'square',
      seed: 1,
      out: '/channel/',
      name: 'b1',
      request: MUG,
      case: 'new',
      pipeline: 'hidream-i1-fast',
    });
  });

  it('edit-build: edit of IMAGE as b<n>, the critic’s consult carrying the analyst’s lines and the edited image', async () => {
    const analysis = editBuild('/channel/b1.png', 'the glaze red');
    const f = fakeContext([ROOT, commandResult(0, 'EDITED 2048x2048 63s')]);
    const d = instructGather(
      '/channel/b1.png',
      'make the glaze red',
      'QUALITY: default\nMake the glaze red.',
      instructAsk('/channel/b1.png', 'make the glaze red', analysis),
    );
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        userEditCall(3, '/channel/b1.png', 'Make the glaze red.', undefined, asked('make the glaze red', 'edit-build')),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            3,
            'edit=qwen-image-edit-2511-lightning s=63 quality=default',
            'make the glaze red',
            analysis,
            '/channel/b1.png',
          ),
        },
      ],
    });
  });

  it('edit-upload: edit of the upload as b<n>, case edit-upload', async () => {
    const analysis = editUpload(UPLOAD, 'brighter');
    const f = fakeContext([listing(), commandResult(0, 'EDITED 1024x768 63s')]);
    const d = instructGather(
      UPLOAD,
      'make it brighter',
      'Brighten it.',
      instructAsk(UPLOAD, 'make it brighter', analysis),
    );
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, userEditCall(1, UPLOAD, 'Brighten it.', undefined, asked('make it brighter', 'edit-upload'))],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'edit=qwen-image-edit-2511-lightning s=63 quality=none',
            'make it brighter',
            analysis,
            UPLOAD,
          ),
        },
      ],
    });
  });

  it('redo-generate: generate on BASE’s seed and rung, the request, case and base; b<n> the next number', async () => {
    const f = fakeContext([ROOT, commandResult(0, 'GENERATED 2048x2048 583s')]);
    const d = writerReply(`SHAPE: square\nQUALITY: default\n${MARBLE_CAPTION}`, 'c1', MARBLE, redoGenerateAsk());
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        generateCall(3, MARBLE_CAPTION, 'square', 'hidream-i1-fast', asked(MARBLE, 'redo-generate', 'b1'), 1),
      ],
      consults: [
        { delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(3, DEFAULT_RUNGS, MARBLE, REDO_GENERATE) },
      ],
    });
  });

  it('redo-generate: BASE’s rung is the target over the default, and a quality or a named rung wins over it (R14)', async () => {
    const run = async (answer: string, message: string) => {
      const f = fakeContext([ROOT, commandResult(0, 'GENERATED 2048x2048 7s')]);
      await relay(
        writerReply(answer, 'c1', message, writerText('caption seed=1 pipeline=z-image', REDO_GENERATE, message)),
        f,
      );
      return f.record.calls[1]?.args['pipeline'];
    };
    expect([
      await run(`SHAPE: square\nQUALITY: default\n${MARBLE_CAPTION}`, MARBLE),
      await run(`SHAPE: square\n${MARBLE_CAPTION}`, MARBLE),
      await run(`SHAPE: square\nQUALITY: faster\n${MARBLE_CAPTION}`, MARBLE),
      await run(`SHAPE: square\nQUALITY: default\n${MARBLE_CAPTION}`, `${MARBLE}, with hidream-i1-fast`),
    ]).toEqual(['z-image', 'z-image', 'flux-2-klein-4b', 'hidream-i1-fast']);
  });

  it('redo-edit: edit of BASE’s source on its seed and rung, the request, case and base', async () => {
    const f = fakeContext([ROOT, commandResult(0, 'EDITED 2048x2048 63s')]);
    const d = instructGather('/channel/b1.png', GREEN, 'QUALITY: default\nMake the glaze green.', redoEditAsk);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        userEditCall(3, '/channel/b1.png', 'Make the glaze green.', undefined, asked(GREEN, 'redo-edit', 'b2'), 2),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            3,
            'edit=qwen-image-edit-2511-lightning s=63 quality=default',
            GREEN,
            REDO_EDIT,
            '/channel/b1.png',
          ),
        },
      ],
    });
  });

  it('a message with nothing left as one line carries no request', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')]);
    await relay(writerReply(`SHAPE: square\nQUALITY: default\n${CAPTION}`, 'c1', '---'), f);
    expect(f.record.calls[1]).toEqual(generateCall(1, CAPTION, 'square', 'hidream-i1-fast', { case: 'new' }));
  });

  it.each([
    ['new', NEW, undefined, 'Read as: a new picture.'],
    ['edit-build', editBuild('/channel/b2e.png', 'red'), '/channel/b2e.png', 'Read as: an edit of b2e.png.'],
    [
      'edit-upload',
      editUpload('/channel/upload-0123456789abcdef/mug.png', 'steam'),
      '/channel/upload-0123456789abcdef/mug.png',
      'Read as: an edit of your upload mug.png.',
    ],
    [
      'redo-generate',
      redoGenerate('b1', 'on a marble table.'),
      undefined,
      'Read as: b1 drawn again with a change: on a marble table.',
    ],
    ['redo-generate with no change', redoGenerate('b1', 'None'), undefined, 'Read as: b1 drawn again with no change.'],
    [
      'redo-edit',
      redoEdit('b2', 'green instead of red'),
      '/channel/b1.png',
      'Read as: the edit b2 made again with a change: green instead of red, on b1.png.',
    ],
    [
      'redo-edit on an upload, with no change',
      redoEdit('b2', 'none'),
      '/channel/upload-0123456789abcdef/mug.png',
      'Read as: the edit b2 made again with no change, on your upload mug.png.',
    ],
  ])(
    '%s: the reply’s first line says how the request was read, exactly (R31)',
    async (_case, analysis, edited, first) => {
      const f = fakeContext();
      const rungs = edited === undefined ? DEFAULT_RUNGS : 'edit=qwen-image-edit-2511-lightning s=63 quality=default';
      await relay(criticGather(4, 'SEEN: a mug.\nACCEPT', rungs, analysis, edited), f);
      expect(f.record.filePosts.map((p) => p.text.split('\n').slice(0, 2))).toEqual([[first, 'SEEN: a mug.']]);
    },
  );
});

describe('the director: every turn from its own consult, never the gather’s cut `earlier` (stateless)', () => {
  // The channel keeps each earlier call's text cut to 200 characters (GATHER_EARLIER_ASKED_CHARS). Until step 14 the
  // critic's turn read the message from the writer's consult there: with R23's history the text was cut, and it threw.
  it('the critic’s turn replies from its own consult when `earlier` holds only a cut writer consult', async () => {
    const f = fakeContext();
    const long = captionAsk(`${MUG} ${'and more '.repeat(40)}`).slice(0, 200);
    await relay(
      delivery('', {
        requests: [{ to: 'critic-1', text: lookAsk(1, MUG, DEFAULT_RUNGS) }],
        answers: [answered('critic-1', 'SEEN: a mug.\nACCEPT')],
        earlier: [
          {
            requests: [
              { to: 'analyst-1', text: analystText(MUG).slice(0, 200) },
              { to: 'writer-1', text: long },
            ],
          },
        ],
      }),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [{ conversation: 'c1', text: reply('SEEN: a mug.', MADE_FAST, ...GENERATE_TAIL), files: b1Files }],
    });
  });

  it('the writer’s and the critic’s consults round-trip through their parsers exactly', () => {
    const plans = [
      { analysis: { case: 'new' as const } },
      { analysis: { case: 'edit-build' as const, image: '/channel/b1.png', change: 'red' }, image: '/channel/b1.png' },
      {
        analysis: { case: 'redo-edit' as const, base: 'b2', change: 'green' },
        image: '/channel/b1.png',
        redo: { seed: 2, pipeline: 'omnigen-v1', instruction: 'Make it red.' },
      },
      {
        analysis: { case: 'redo-generate' as const, base: 'b1', change: 'marble' },
        redo: { seed: 1, caption: 'A mug.', aspect: 'portrait' as const },
      },
    ];
    for (const plan of plans) {
      const ask = { ...plan, message: 'a\nWrite the caption for this request: b\nCHANGE: x' };
      expect(writerAskOf(writerAsk(ask))).toEqual(ask);
    }
    const analysis: Analysis = { case: 'edit-upload', image: UPLOAD, change: 'brighter' };
    const message = `x\n${ANALYST_HEADER}\nCASE: new`;
    expect(lookBodyOf(directorLookAsk(4, message, DEFAULT_RUNGS, analysis, UPLOAD))).toEqual({
      message,
      analysis,
      edited: UPLOAD,
    });
    expect(lookBodyOf(directorLookAsk(4, MUG, DEFAULT_RUNGS, { case: 'new' }))).toEqual({
      message: MUG,
      analysis: { case: 'new' },
    });
    expect(analystMessageOf(analystAsk({ attached: [], history: [], uploads: [], message: 'a\nb' }))).toBe('a\nb');
  });

  it.each([
    [
      'a step line that is no step',
      'captions\nThe analyst read the request as:\nCASE: new\nWrite the caption for this request: x',
    ],
    ['no message line', 'caption\nThe analyst read the request as:\nCASE: new'],
    ['no analyst header', 'caption\nCASE: new\nWrite the caption for this request: x'],
    [
      'an instruction with no image',
      'instruct\nThe analyst read the request as:\nCASE: edit-build\nIMAGE: /channel/b1.png\nCHANGE: x\nWrite the edit instruction for this request: x',
    ],
    [
      'a case of the other step',
      'caption\nThe analyst read the request as:\nCASE: edit-build\nIMAGE: /channel/b1.png\nCHANGE: x\nWrite the caption for this request: x',
    ],
    [
      'a redo with no seed',
      'caption\nThe analyst read the request as:\nCASE: redo-generate\nBASE: b1\nCHANGE: x\nWrite the caption for this request: x',
    ],
    [
      'a new picture with a seed',
      'caption seed=1\nThe analyst read the request as:\nCASE: new\nWrite the caption for this request: x',
    ],
    [
      'a seed that is no number',
      'caption seed=one\nThe analyst read the request as:\nCASE: redo-generate\nBASE: b1\nCHANGE: x\nWrite the caption for this request: x',
    ],
  ])('throws on a writer’s gather whose consult has %s: it is not the director’s', async (_case, text) => {
    const f = fakeContext();
    await expect(handler(writerReply('SHAPE: square\nA mug.', 'c1', 'x', text), f.context)).rejects.toThrow(
      `the writer's gather is not the director's consult: ${text}`,
    );
    expect(f.record).toEqual(NOTHING);
  });

  it.each([
    [
      'no analyst header',
      `look b1 ${DEFAULT_RUNGS}\nCall look_at once with exactly /channel/b1-preview.png and nothing else. The user asked for: x`,
    ],
    [
      'another build’s preview',
      `look b1 ${DEFAULT_RUNGS}\nCall look_at once with exactly /channel/b2-preview.png and nothing else. The user asked for: x\n${ANALYST_HEADER}\nCASE: new`,
    ],
    [
      'analyst lines that do not parse',
      `look b1 ${DEFAULT_RUNGS}\nCall look_at once with exactly /channel/b1-preview.png and nothing else. The user asked for: x\n${ANALYST_HEADER}\nCASE: maybe`,
    ],
  ])('throws on a critic’s gather whose consult has %s', async (_case, text) => {
    const f = fakeContext();
    await expect(
      handler(
        delivery('', { requests: [{ to: 'critic-1', text }], answers: [answered('critic-1', 'ACCEPT')] }),
        f.context,
      ),
    ).rejects.toThrow(`the critic's gather is not the director's consult: ${text.slice(0, 200)}`);
    expect(f.record).toEqual(NOTHING);
  });
});
describe('the director: a named rung of the other ladder is answered (R24)', () => {
  const FROM_SCRATCH = 'Make the blue cup from scratch again, but use qwen-image-edit-2511-lightning';
  const WITH_FLUX = 'brighten it with flux-2-klein-4b';
  const EDIT_RUNG_LINE =
    'qwen-image-edit-2511-lightning is an edit pipeline: it changes an image and cannot draw one from scratch, so this picture was drawn with hidream-i1-fast. To use qwen-image-edit-2511-lightning, ask for an edit of an image: In b1.png, …';
  const GENERATE_RUNG_LINE =
    'flux-2-klein-4b is a generate pipeline: it draws a picture from scratch and cannot change one, so this edit was made with qwen-image-edit-2511-lightning. To use flux-2-klein-4b, ask for a new picture, naming no image and attaching none.';

  /** The critic's gather for build n of `message`, its consult carrying the analyst's lines and an edit's image. */
  const lookGather = (
    n: number,
    answer: string,
    rungs: string,
    message: string,
    analysis: readonly string[] = NEW,
    edited?: string,
  ) =>
    delivery('', {
      requests: [{ to: 'critic-1', text: lookAsk(n, message, rungs, analysis, edited) }],
      answers: [answered('critic-1', answer)],
    });

  it('a generate naming an edit rung draws on the generate ladder’s default, and carries the name to the critic', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 7s')]);
    const d = writerReply(`SHAPE: square\nQUALITY: default\n${CAPTION}`, 'c1', FROM_SCRATCH);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1, CAPTION, 'square', 'hidream-i1-fast', asked(FROM_SCRATCH, 'new'))],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=7 quality=default other=qwen-image-edit-2511-lightning',
            FROM_SCRATCH,
          ),
        },
      ],
    });
  });

  it('its reply opens with R24’s line, exactly, then the SEEN line and R15’s', async () => {
    const f = fakeContext();
    const rungs =
      'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=7 quality=default other=qwen-image-edit-2511-lightning';
    await relay(lookGather(1, 'SEEN: a blue cup.\nACCEPT', rungs, FROM_SCRATCH), f);
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            EDIT_RUNG_LINE,
            'SEEN: a blue cup.',
            'Made with hidream-i1-fast (16 steps) in 7 s; it holds about 40.7 GiB of memory.',
            ...GENERATE_TAIL,
          ),
          files: b1Files,
        },
      ],
    });
  });

  it('an edit naming a generate rung runs on the edit ladder’s default, and carries the name to the critic', async () => {
    const f = fakeContext([listing(), commandResult(0, 'EDITED 1024x768 63s')]);
    const d = instructGather(UPLOAD, WITH_FLUX, 'QUALITY: default\nBrighten the photo.');
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, userEditCall(1, UPLOAD, 'Brighten the photo.', undefined, asked(WITH_FLUX, 'edit-upload'))],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'edit=qwen-image-edit-2511-lightning s=63 quality=default other=flux-2-klein-4b',
            WITH_FLUX,
            editOf(UPLOAD, WITH_FLUX),
            UPLOAD,
          ),
        },
      ],
    });
  });

  it('its reply opens with R24’s line the other way, exactly', async () => {
    const f = fakeContext();
    await relay(
      lookGather(
        1,
        'SEEN: a bright photo.\nACCEPT',
        'edit=qwen-image-edit-2511-lightning s=63 quality=default other=flux-2-klein-4b',
        WITH_FLUX,
        editOf(UPLOAD, WITH_FLUX),
        UPLOAD,
      ),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: lines(
            'Read as: an edit of your upload photo.JPG.',
            GENERATE_RUNG_LINE,
            'SEEN: a bright photo.',
            'Made with qwen-image-edit-2511-lightning (4 steps) in 63 s; it holds about 48.4 GiB of memory.',
            ...EDIT_TAIL,
          ),
          files: b1Files,
        },
      ],
    });
  });

  it('names no other rung when the message names only its own ladder’s, or an id both ladders hold', () => {
    const shared = { ...GENERATE_LADDER, rungs: [...GENERATE_LADDER.rungs, rung('omnigen-v1', 15.4, 225, 50, true)] };
    expect([
      otherRung(GENERATE_LADDER, EDIT_LADDER, 'a mug with z-image'),
      otherRung(shared, EDIT_LADDER, 'a mug with omnigen-v1'),
      otherRung(GENERATE_LADDER, EDIT_LADDER, 'a mug with omnigen-v1, or qwen-image-edit-2511'),
      otherRung(EDIT_LADDER, GENERATE_LADDER, 'redden it with Z-Image.'),
      otherRung(EDIT_LADDER, GENERATE_LADDER, 'redden it with z-image-turbo'),
    ]).toEqual([undefined, undefined, 'omnigen-v1', 'z-image', undefined]);
  });
});

describe('the director: the writer’s caption', () => {
  it('lists the channel, takes b1 on an empty one, runs generate once on the default rung with the caption, the writer’s square, seed 1, /channel/ and b1, then consults the critic once with the rungs', async () => {
    const f = fakeContext([listing(), commandResult(0, 'loaded\nGENERATED 2048x2048 583s\n')]);
    const d = writerGather();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(1, DEFAULT_RUNGS) }],
    });
  });

  it('with b1.png already at the root, takes b2 (A7), and the critic looks at b2', async () => {
    const f = fakeContext([listing('b1.png'), commandResult(0, 'GENERATED 2048x2048 583s')]);
    const d = writerGather();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(2)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(2, DEFAULT_RUNGS) }],
    });
  });

  it('takes one past the highest number any file a build writes holds, following the listing to its end', async () => {
    // The gaps at 4 and 5 are never taken, so the highest number is the newest build (R23's history reads it so);
    // b6e.json, a critic's edit's record alone, holds 6; none of the near-misses at 9 holds 9.
    const f = fakeContext([
      JSON.stringify({ entries: entriesOf(['b1-preview.png', 'b1.json']), next_after: 'b1.json' }),
      listing('b2e.png', 'b3.png', 'b6e.json', 'notes.txt', 'ab9.png', 'b9.png.txt', 'b9x.json', 'B9.png'),
      commandResult(0, 'GENERATED 2048x2048 583s'),
    ]);
    const d = writerGather();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, { name: 'list_files', args: { path: '/channel', after: 'b1.json' } }, generateCall(7)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(7, DEFAULT_RUNGS) }],
    });
  });

  // The code review of R23 (2026-11-05): the first free number reused a deleted build's, so the newest build had the
  // lowest number and the history, newest by number, put it last or cut it.
  it('never reuses a deleted build’s number: with b1’s files gone and b2’s there, takes b3', async () => {
    const f = fakeContext([
      listing('b2-preview.png', 'b2.json', 'b2.png'),
      commandResult(0, 'GENERATED 2048x2048 583s'),
    ]);
    const d = writerGather();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(3)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(3, DEFAULT_RUNGS) }],
    });
  });

  // R1-DESIGN-007 (the code review of text-to-image step 4): the number was taken at the user's message, so a second
  // conversation's message, handled before the first build was drawn, took b1 too, and its write-back replaced it.
  it('two conversations at once take b1 and b2: each number is taken in the turn whose generate writes it', async () => {
    const channel = new Set<string>();
    const f = fakeContext([], {
      run: (call) => {
        if (call.name === 'list_files') return listing(...[...channel].sort(byCodeUnit));
        const name = String(call.arguments['name']);
        for (const suffix of ['.png', '-preview.png', '.json']) channel.add(`${name}${suffix}`);
        return commandResult(0, 'GENERATED 2048x2048 583s');
      },
    });
    // Both messages first, as the channel delivers them, then each writer's answer.
    const [m1, m2, w1, w2] = [
      delivery(MUG),
      delivery(MUG, undefined, 'c2'),
      writerGather(CAPTION, 'c1'),
      writerGather(CAPTION, 'c2'),
    ];
    for (const d of [m1, m2, w1, w2]) await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      // Each message lists the channel for its records (R23), before either build is drawn.
      calls: [LIST, LIST, LIST, generateCall(1), LIST, generateCall(2)],
      consults: [
        { delivery: m1.deliveryId, to: 'analyst-1', text: analystText(MUG) },
        { delivery: m2.deliveryId, to: 'analyst-1', text: analystText(MUG) },
        { delivery: `${w1.deliveryId}g`, to: 'critic-1', text: lookText(1, DEFAULT_RUNGS) },
        { delivery: `${w2.deliveryId}g`, to: 'critic-1', text: lookText(2, DEFAULT_RUNGS) },
      ],
    });
  });

  it('throws when a list_files page is an error, and runs no command', async () => {
    const f = fakeContext([JSON.stringify({ error: 'not_found' })]);
    // The artist's turn (R37): the build number is its to take.
    await expect(handler(artistQuestion(writerGather(), drawText()), f.artist)).rejects.toThrow(
      'list_files failed: not_found',
    );
    expect(f.record).toEqual({ ...NOTHING, calls: [LIST] });
  });

  it('strips a leading dash from the caption, as the command’s pattern requires', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 9s')]);
    const d = writerGather('  -- a red sailboat');
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1, 'a red sailboat')],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(1, 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=9 quality=default'),
        },
      ],
    });
  });

  it.each([
    ['landscape', 'SHAPE: landscape'],
    ['portrait', 'SHAPE: portrait'],
    ['landscape', '  shape:  Landscape \t'],
    ['landscape', '`SHAPE: landscape`'],
    ['portrait', '**SHAPE:** portrait'],
    ['square', 'SHAPE: **square**.'],
  ])('passes the writer’s shape to generate: %s, from the line %j', async (aspect, line) => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2560x1536 583s')]);
    const d = writerReply(`${line}\nQUALITY: default\n${CAPTION}`);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1, CAPTION, aspect)],
      consults: [{ delivery: `${d.deliveryId}g`, to: 'critic-1', text: lookText(1, DEFAULT_RUNGS) }],
    });
  });

  it.each([
    ['no shape line', `QUALITY: default\n${CAPTION}`],
    ['a shape generate has not', `SHAPE: wide\n${CAPTION}`],
    ['the shape after the caption', `${CAPTION}\nSHAPE: landscape`],
    ['a longer word that starts with a shape', `SHAPE: landscapes\n${CAPTION}`],
    ['a shape run into other words', `SHAPE: landscape, wide\n${CAPTION}`],
  ])('asks again for a writer answer with %s, then says it, and runs no command', async (_case, answer) => {
    const f = fakeContext();
    const d = writerReply(answer);
    await relay(d, f);
    await relay(writerReply(answer, 'c1', MUG, captionAgain(NO_SHAPE)), f);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: captionAgain(NO_SHAPE) }],
      warnings: [askedAgain('none', 'caption', NO_SHAPE)],
      posts: [
        output(reply('the writer gave no shape line (SHAPE: square, portrait or landscape) — send your message again')),
      ],
    });
  });

  it('takes the caption from the shape line’s own line when the writer wrote them on one, with no quality line', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2560x1536 583s')]);
    const d = writerReply(`SHAPE: landscape ${CAPTION}`);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1, CAPTION, 'landscape')],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(1, 'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=583 quality=none'),
        },
      ],
    });
  });

  it.each([
    ['a shape line with no caption after it', 'SHAPE: portrait\nQUALITY: higher\n'],
    ['a caption of dashes alone', 'SHAPE: square\nQUALITY: default\n --- '],
  ])('asks again for %s, then says it as no caption, and runs no command', async (_case, answer) => {
    const why = 'it gives no caption';
    const f = fakeContext();
    const d = writerReply(answer);
    await relay(d, f);
    await relay(writerReply(answer, 'c1', MUG, captionAgain(why)), f);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: captionAgain(why) }],
      warnings: [askedAgain('none', 'caption', why)],
      posts: [output(reply('the writer gave no caption — send your message again'))],
    });
  });

  it('says a failed generate with its last stderr line, and consults no critic', async () => {
    const f = fakeContext([
      listing(),
      commandResult(
        2,
        '',
        'trace\n/channel/b1.png exists: the engine never replaces a file in its call’s out folder\n',
      ),
    ]);
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [
        output(
          reply(
            'generate failed for b1: /channel/b1.png exists: the engine never replaces a file in its call’s out folder',
          ),
        ),
      ],
    });
  });

  it('cuts a failure line past 600 characters, so the artist’s answer stays within a call’s 1,000 (R37 (d))', async () => {
    const f = fakeContext([listing(), commandResult(2, '', `trace\n${'e'.repeat(2000)}\n`)]);
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [output(reply(`generate failed for b1: ${'e'.repeat(599)}…`))],
    });
  });

  it('treats a zero exit without the GENERATED line as a failure, naming the exit when nothing was printed', async () => {
    const f = fakeContext([listing(), commandResult(0, '', '')]);
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [output(reply('generate failed for b1: exit 0'))],
    });
  });

  it('treats a GENERATED line without its seconds as a failure, naming the line', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048')]);
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [output(reply('generate failed for b1: GENERATED 2048x2048'))],
    });
  });

  it('says a tool-level refusal other than the two it steps down past as the command’s failure', async () => {
    const f = fakeContext([listing(), '{"error":"timeout"}']);
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [output(reply('generate failed for b1: {"error":"timeout"}'))],
    });
  });

  it('says a critic missing after generate, and logs director.member_missing: the build drawn, nothing returned', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')], {
      roster: ['writer-1', 'artist-1'],
    });
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      posts: [output(reply('critic is not on the channel — send your message again'))],
      warnings: [{ event: 'director.member_missing', fields: { member: 'critic' } }],
    });
  });

  it('says an artist missing after the writer, and logs director.member_missing: nothing drawn (R37)', async () => {
    const f = fakeContext([], { roster: ['writer-1', 'critic-1'] });
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output(reply('artist is not on the channel — send your message again'))],
      warnings: [{ event: 'director.member_missing', fields: { member: 'artist' } }],
    });
  });
});

describe('the director: the rung (R14)', () => {
  it.each([
    ['higher', 'z-image', 'qwen-image-edit-2511', ''],
    ['highest', 'z-image', 'qwen-image-edit-2511', ' asked=hidream-i1-full'],
    ['faster', 'flux-2-klein-4b', 'qwen-image-edit-2511-lightning', ''],
  ])(
    'QUALITY: %s runs generate on %s and carries the edit rung %s to the critic',
    async (quality, generate, edit, asked) => {
      const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 7s')]);
      const d = writerGather(CAPTION, 'c1', 'square', quality);
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls: [LIST, generateCall(1, CAPTION, 'square', generate)],
        consults: [
          {
            delivery: `${d.deliveryId}g`,
            to: 'critic-1',
            text: lookText(1, `generate=${generate} edit=${edit} s=7 quality=${quality}${asked}`),
          },
        ],
      });
    },
  );

  it('a ladder id the message names wins over the quality word, for each command; the edit rung a generate names is carried as the other ladder’s (R24)', async () => {
    const message = 'a mug, drawn with Z-Image and edited with omnigen-v1';
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 7s')]);
    const d = writerReply(`SHAPE: square\nQUALITY: highest\n${CAPTION}`, 'c1', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1, CAPTION, 'square', 'z-image', asked(message, 'new'))],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(1, 'generate=z-image edit=omnigen-v1 s=7 quality=highest other=omnigen-v1', message),
        },
      ],
    });
  });

  it('steps down past a rung refused insufficient_resources, then module_unavailable, logging each, and carries both', async () => {
    const f = fakeContext([
      listing(),
      refusal('insufficient_resources'),
      refusal('module_unavailable'),
      commandResult(0, 'GENERATED 2048x2048 7s'),
    ]);
    const d = writerGather(CAPTION, 'c1', 'square', 'higher');
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        generateCall(1, CAPTION, 'square', 'z-image'),
        generateCall(1, CAPTION, 'square', 'hidream-i1-fast'),
        generateCall(1, CAPTION, 'square', 'flux-2-klein-4b'),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'generate=flux-2-klein-4b edit=qwen-image-edit-2511 s=7 quality=higher asked=z-image refused=z-image:insufficient_resources refused=hidream-i1-fast:module_unavailable',
          ),
        },
      ],
      warnings: [
        {
          event: 'artist.rung_refused',
          fields: { tool: 'image_generation__generate', pipeline: 'z-image', reason: 'insufficient_resources' },
        },
        {
          event: 'artist.rung_refused',
          fields: { tool: 'image_generation__generate', pipeline: 'hidream-i1-fast', reason: 'module_unavailable' },
        },
      ],
    });
  });

  it('says a build every fitting rung of which was refused, naming each', async () => {
    const f = fakeContext([
      listing(),
      refusal('module_unavailable'),
      refusal('module_unavailable'),
      refusal('module_unavailable'),
    ]);
    await relay(writerGather(), f);
    const refusedOf = (pipeline: string) => ({
      event: 'artist.rung_refused',
      fields: { tool: 'image_generation__generate', pipeline, reason: 'module_unavailable' },
    });
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        generateCall(1),
        generateCall(1, CAPTION, 'square', 'flux-2-klein-4b'),
        generateCall(1, CAPTION, 'square', 'z-image'),
      ],
      posts: [
        output(
          reply(
            'generate failed for b1: no generate pipeline is left to run (refused: hidream-i1-fast module_unavailable, flux-2-klein-4b module_unavailable, z-image module_unavailable)',
          ),
        ),
      ],
      warnings: [refusedOf('hidream-i1-fast'), refusedOf('flux-2-klein-4b'), refusedOf('z-image')],
    });
  });

  it('says a machine no generate rung fits before listing or calling anything', async () => {
    const none: OfferedLadder = {
      ...GENERATE_LADDER,
      budgetGiB: 2.1,
      rungs: GENERATE_LADDER.rungs.map((r) => ({ ...r, fits: false })),
    };
    const f = fakeContext([], { modules: [offer('image_generation__generate', none), OFFERS[1] as ModuleToolOffer] });
    await relay(writerGather(), f);
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output(reply('generate failed: no generate pipeline fits this machine (2.1 GiB for it)'))],
    });
  });

  it('throws naming a command whose offer carries no ladder, before anything runs', async () => {
    const f = fakeContext([], { modules: [OFFERS[0] as ModuleToolOffer, offer('image_generation__edit')] });
    await expect(handler(artistQuestion(writerGather(), drawText()), f.artist)).rejects.toThrow(
      "the artist needs image_generation__edit's offer to carry a ladder (image-generation R4), and it has none",
    );
    expect(f.record).toEqual(NOTHING);
  });
});

describe('the director: the writer’s instruction for an edit (R12, R13)', () => {
  it('takes the next build number and runs edit on the image, the default rung, the instruction and b<n>, then the critic', async () => {
    const f = fakeContext([listing('b1.png', 'b1.json'), commandResult(0, 'EDITED 2048x2048 63s')]);
    const d = instructGather(
      '/channel/b1.png',
      'In b1.png, make the glaze red',
      'QUALITY: default\nMake the glaze red.',
    );
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        userEditCall(
          2,
          '/channel/b1.png',
          'Make the glaze red.',
          undefined,
          asked('In b1.png, make the glaze red', 'edit-build'),
        ),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            2,
            'edit=qwen-image-edit-2511-lightning s=63 quality=default',
            'In b1.png, make the glaze red',
            editOf('/channel/b1.png', 'In b1.png, make the glaze red'),
            '/channel/b1.png',
          ),
        },
      ],
    });
  });

  it('an upload’s edit at higher quality runs the rung above the default, its instruction on the quality line’s own line', async () => {
    const f = fakeContext([listing(), commandResult(0, 'EDITED 1024x768 800s')]);
    const d = instructGather(
      UPLOAD,
      'make it brighter, best quality',
      '**Quality:** higher. Brighten the whole photo.',
    );
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        userEditCall(
          1,
          UPLOAD,
          'Brighten the whole photo.',
          'qwen-image-edit-2511',
          asked('make it brighter, best quality', 'edit-upload'),
        ),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'edit=qwen-image-edit-2511 s=800 quality=higher',
            'make it brighter, best quality',
            editOf(UPLOAD, 'make it brighter, best quality'),
            UPLOAD,
          ),
        },
      ],
    });
  });

  it('a named rung whose models are not here steps down to the fitting one below it, carrying what was asked', async () => {
    const f = fakeContext([listing(), commandResult(0, 'EDITED 1024x768 225s')]);
    const d = instructGather(UPLOAD, 'use hidream-o1 on this', 'Brighten the photo.');
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        userEditCall(1, UPLOAD, 'Brighten the photo.', 'omnigen-v1', asked('use hidream-o1 on this', 'edit-upload')),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            1,
            'edit=omnigen-v1 s=225 quality=none asked=hidream-o1',
            'use hidream-o1 on this',
            editOf(UPLOAD, 'use hidream-o1 on this'),
            UPLOAD,
          ),
        },
      ],
    });
  });

  it('asks a writer that gave no instruction again, then says it, and runs nothing', async () => {
    const why = 'it gives no instruction';
    const again = instructAsk(UPLOAD, 'make it brighter', undefined, why);
    const f = fakeContext();
    const d = instructGather(UPLOAD, 'make it brighter', 'QUALITY: faster\n  -  ');
    await relay(d, f);
    await relay(instructGather(UPLOAD, 'make it brighter', 'QUALITY: faster\n  -  ', again), f);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: again }],
      warnings: [askedAgain('none', 'instruct', why)],
      posts: [output(readUpload('the writer gave no edit instruction — send your message again'))],
    });
  });

  it('says a failed edit with its last line, and consults no critic', async () => {
    const f = fakeContext([listing(), commandResult(2, '', 'the image is a GIF: edit reads PNG or JPEG\n')]);
    await relay(instructGather(UPLOAD, 'make it brighter', 'Brighten it.'), f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, userEditCall(1, UPLOAD, 'Brighten it.', undefined, asked('make it brighter', 'edit-upload'))],
      posts: [output(readUpload('edit failed for b1: the image is a GIF: edit reads PNG or JPEG'))],
    });
  });

  it('throws on an instruct gather whose consult names no image: it is no writer consult of the director’s', async () => {
    const f = fakeContext();
    await expect(
      handler(
        delivery('', {
          requests: [{ to: 'writer-1', text: 'instruct\nWrite the edit instruction for this request: x' }],
          answers: [answered('writer-1', 'Brighten it.')],
        }),
        f.context,
      ),
    ).rejects.toThrow(
      "the writer's gather is not the director's consult: instruct\nWrite the edit instruction for this request: x",
    );
    expect(f.record).toEqual(NOTHING);
  });
});

describe('the director: the critic’s verdict and the reply (R15)', () => {
  it('ACCEPT replies with b<n>.png and b<n>.json: the SEEN line, the rung used, and the others with their tradeoffs', async () => {
    const f = fakeContext();
    await relay(criticGather(1, 'SEEN: a blue mug on a wooden table.\nACCEPT'), f);
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply('SEEN: a blue mug on a wooden table.', MADE_FAST, ...GENERATE_TAIL),
          files: b1Files,
        },
      ],
    });
  });

  it('a stepped-down build says what was asked for, what it needs and what this machine has', async () => {
    const f = fakeContext();
    await relay(
      criticGather(
        2,
        'SEEN: a mug.\nACCEPT',
        'generate=z-image edit=qwen-image-edit-2511 s=159 quality=highest asked=hidream-i1-full',
      ),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'SEEN: a mug.',
            'Made with z-image (50 steps) in 159 s; it holds about 16.5 GiB of memory.',
            'hidream-i1-full was asked for, but it needs 55 GiB and this machine has 50.1 GiB for it.',
            ALSO,
            FLUX_LINE,
            FAST_LINE,
            FULL_LINE,
            SAY_ANOTHER,
          ),
          files: ['/channel/b2.png', '/channel/b2.json'],
        },
      ],
    });
  });

  it('a build after refusals says each, and a rung asked for that fits says nothing more', async () => {
    const f = fakeContext();
    await relay(
      criticGather(
        1,
        'ACCEPT',
        'generate=flux-2-klein-4b edit=qwen-image-edit-2511 s=7 quality=higher asked=z-image refused=z-image:insufficient_resources refused=hidream-i1-fast:module_unavailable',
      ),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'The critic accepted the image.',
            'Made with flux-2-klein-4b (4 steps) in 7 s; it holds about 11 GiB of memory.',
            'z-image was refused (insufficient_resources), so the next rung was tried.',
            'hidream-i1-fast was refused (module_unavailable), so the next rung was tried.',
            ALSO,
            FAST_LINE,
            ZIMAGE_LINE,
            FULL_LINE,
            SAY_ANOTHER,
          ),
          files: b1Files,
        },
      ],
    });
  });

  it('a missing quality line is said, as R12 asks', async () => {
    const f = fakeContext();
    await relay(
      criticGather(
        1,
        'SEEN: a mug.\nACCEPT',
        'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=583 quality=none',
      ),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'SEEN: a mug.',
            MADE_FAST,
            'The writer gave no quality line, so the default was used.',
            ...GENERATE_TAIL,
          ),
          files: b1Files,
        },
      ],
    });
  });

  it('an edit build lists the edit ladder: a faster edit than the default does not exist, and is said', async () => {
    const f = fakeContext();
    await relay(
      criticGather(
        2,
        'SEEN: a red mug.\nACCEPT',
        'edit=qwen-image-edit-2511-lightning s=63 quality=faster',
        editBuild('/channel/b1.png', 'red'),
        '/channel/b1.png',
      ),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: lines(
            'Read as: an edit of b1.png.',
            'SEEN: a red mug.',
            'Made with qwen-image-edit-2511-lightning (4 steps) in 63 s; it holds about 48.4 GiB of memory.',
            'No rung is faster than the default, qwen-image-edit-2511-lightning, so it was used.',
            ALSO,
            OMNIGEN_LINE,
            O1_LINE,
            QWEN_LINE,
            SAY_ANOTHER,
          ),
          files: ['/channel/b2.png', '/channel/b2.json'],
        },
      ],
    });
  });

  it('an answer with neither word replies with the image as ACCEPT, saying the critic gave no verdict', async () => {
    const f = fakeContext();
    await relay(criticGather(1, 'SEEN: a mug on a table. It looks fine to me.'), f);
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'SEEN: a mug on a table. It looks fine to me. — the critic gave no verdict, so the image stands as drawn.',
            MADE_FAST,
            ...GENERATE_TAIL,
          ),
          files: b1Files,
        },
      ],
    });
  });

  it('a lower-case "accept" is no verdict, and an ACCEPT without SEEN says the critic accepted', async () => {
    const lower = fakeContext();
    await relay(criticGather(1, 'i accept it'), lower);
    expect(lower.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'The critic looked at the image — the critic gave no verdict, so the image stands as drawn.',
            MADE_FAST,
            ...GENERATE_TAIL,
          ),
          files: b1Files,
        },
      ],
    });
    const bare = fakeContext();
    await relay(criticGather(1, 'ACCEPT'), bare);
    expect(bare.record).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply('The critic accepted the image.', MADE_FAST, ...GENERATE_TAIL),
          files: b1Files,
        },
      ],
    });
  });

  it('says refused files with the reply’s text', async () => {
    const f = fakeContext([], { files: 'file_refused' });
    await relay(criticGather(1, 'SEEN: a mug.\nACCEPT'), f);
    const text = reply('SEEN: a mug.', MADE_FAST, ...GENERATE_TAIL);
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [{ conversation: 'c1', text, files: b1Files }],
      posts: [output(`${text} — the files were refused: file_refused`)],
    });
  });
});

describe('the reply’s files: every picture, then the headline’s record (release 0.2.11’s gate)', () => {
  it('a build of five corrections returns its six pictures and one record, within the files a reply may return', () => {
    const names = ['b3', ...Array.from({ length: CORRECTIONS_MAX }, (_, i) => correctionName(3, i + 1))];
    const files = replyFiles(names);
    expect(files).toEqual([
      '/channel/b3.png',
      '/channel/b3e.png',
      '/channel/b3e2.png',
      '/channel/b3e3.png',
      '/channel/b3e4.png',
      '/channel/b3e5.png',
      '/channel/b3e5.json',
    ]);
    expect(files.length).toBeLessThanOrEqual(MAX_FILES_PER_MESSAGE);
  });

  it('one picture returns it and its record, and no picture is refused', () => {
    expect(replyFiles(['b1'])).toEqual(['/channel/b1.png', '/channel/b1.json']);
    expect(() => replyFiles([])).toThrow('a reply names at least one picture');
  });
});

describe('the correction loop: the critic looks after every correction, the writer chooses each, at most five (R37 (c) as amended 2026-12-07)', () => {
  // The owner, 2026-12-07 (decision image-team-correction-loop): "the critic looks again after every correction",
  // "it should not stop at 2 - let's make it 5", the analyst's items one per line, and the members — not a fixed
  // script — choosing each correction from the critic's itemised verdict. The code holds the rails, pinned here: the
  // critic's look after every correction, the cap, the original image unless the writer names a correction, and the
  // honest reply.
  const ITEMS = ['the mug at the left edge of the table', 'a saucer under the mug'];
  const READING = ['CASE: new', ...ITEMS.map((item, i) => `ITEM ${String(i + 1)}: ${item}`)];
  const B3_RECORD = recordJson({ ...B1_FIELDS, seed: 3, request: MUG, case: 'new' });
  const REVISE_B3 =
    'SEEN: a blue mug in the centre of a table, no saucer.\nITEM 1: not met — the mug is centred\nITEM 2: not met — no saucer\nREVISE: move the mug to the left edge and add a saucer';
  const LOOKED_B3 =
    'Looked: {"name":"b3","verdict":"revise","instruction":"move the mug to the left edge and add a saucer","seen":"SEEN: a blue mug in the centre of a table, no saucer.","met":[],"unmet":[1,2]}';
  const MOVE_TEXT =
    'Move the blue mug from the centre of the table to its left edge and put a white saucer under it; keep everything else the same.';
  const WHY = 'the default edit only changes texture; a stronger edit may move the mug';
  const EDIT_BETTER = `KIND: placement\nMOVE: edit\nRUNG: better\nBASE: original\nWHY: ${WHY}\n${MOVE_TEXT}`;
  const CORRECTION_1 = `{"k":1,"of":"b3","approach":"edit","rung":"better","kind":"placement","why":"${WHY}","answered":"b3","verdict":"revise","met":[],"unmet":[1,2]}`;
  const TRIED_B3E = `Tried: {"name":"b3e","approach":"edit","rung":"qwen-image-edit-2511","s":"800","seed":31,"base":"/channel/b3.png","text":"${MOVE_TEXT}","kind":"placement","why":"${WHY}","refused":[]}`;

  /** A channel holding b3's record, its commands answering `results` in order, a write answered as written (or
   * refused with `refused`). */
  const loopChannel = (results: readonly string[] = [], refused?: string) => {
    let at = 0;
    return fakeContext([], {
      run: (call) => {
        if (call.name === 'read_file') return readPage(B3_RECORD);
        if (call.name === 'write_file')
          return JSON.stringify(
            refused === undefined
              ? { path: call.arguments['path'], size: String(call.arguments['content']).length }
              : { error: refused },
          );
        at += 1;
        const verb = call.name.endsWith('__generate') ? 'GENERATED' : 'EDITED';
        return results[at - 1] ?? commandResult(0, `${verb} 2048x2048 800s`);
      },
    });
  };
  /** The director's note of the picture b3's reply showed (R1-DESIGN-001). */
  const noted = (picture: string) => ({
    name: 'write_file',
    args: { path: '/channel/b3-shown.json', content: `{"build":"b3","shown":"${picture}"}` },
  });
  /** A gather of `to`'s answer to the consult `text`. */
  const gatherOf = (to: string, text: string, answer: string) =>
    delivery('', { requests: [{ to, text }], answers: [answered(to, answer)] });
  /** The last consult to `to` on record. */
  const lastTo = (f: ReturnType<typeof fakeContext>, to: string): string =>
    f.record.consults.filter((c) => c.to === to).at(-1)?.text ?? '';
  /** The writer's correct consult for b3, written out; asked again when `again` says why. */
  const correctText = (tries: readonly string[], again?: string): string =>
    [
      `correct b3 ${DEFAULT_RUNGS}`,
      `Basis: {"caption":"${CAPTION}","aspect":"square","pipeline":"hidream-i1-fast"}`,
      ...tries,
      `Rungs: ${RUNG_NOTES}`,
      ANALYST_HEADER,
      ...READING,
      ...(again === undefined ? [] : [`Asked again: ${again}`]),
      `Correct the picture for this request: ${MUG}`,
    ].join('\n');
  /** The critic's look at b3's correction `picture`, written out: its preview, its source's beside it for an edit. */
  const lookAtText = (picture: string, source: string | undefined, tries: readonly string[]): string =>
    [`look b3 ${DEFAULT_RUNGS}`, `${lookLead(picture, source)}${MUG}`, ANALYST_HEADER, ...READING, ...tries].join('\n');
  /** Why a correct answer with no MOVE line is asked again. */
  const NO_MOVE = 'its MOVE line, none, is neither edit nor redraw';
  /** b3's first look, REVISE with both items not met. */
  const firstLook = () => gatherOf('critic-1', lookText(3, DEFAULT_RUNGS, MUG, READING), REVISE_B3);

  it('a REVISE with items not met consults the writer to correct: every look, the basis from b<n>.json, the rung notes; nothing runs', async () => {
    const f = loopChannel();
    const d = firstLook();
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [readCall('b3.json')],
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) }],
    });
  });

  it('runs exactly the writer’s choice as b<n>e on a new seed from the original, its facts in the record; then the next consult is the critic’s with exactly b<n>e’s preview, the original’s beside it', async () => {
    const f = loopChannel();
    await relay(firstLook(), f);
    const d = gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER);
    const exchange = await relay(d, f);
    expect(exchange?.consult.text).toBe(
      [
        `correct b3 ${DEFAULT_RUNGS}`,
        `Order: {"approach":"edit","rung":"better","from":"qwen-image-edit-2511-lightning","image":"/channel/b3.png","text":"${MOVE_TEXT}","kind":"placement","why":"${WHY}"}`,
        LOOKED_B3,
        `Message: ${JSON.stringify(MUG)}`,
        ANALYST_HEADER,
        ...READING,
      ].join('\n'),
    );
    expect(exchange?.answer.text).toBe('edited b3e edit=qwen-image-edit-2511 s=800 seed=31');
    expect(f.record.calls.slice(1)).toEqual([
      {
        name: 'image_generation__edit',
        args: {
          image: '/channel/b3.png',
          instruction: MOVE_TEXT,
          seed: 31,
          out: '/channel/',
          name: 'b3e',
          request: MUG,
          case: 'new',
          correction: CORRECTION_1,
          pipeline: 'qwen-image-edit-2511',
        },
      },
    ]);
    expect(f.record.consults.at(-1)).toEqual(criticAfter(d, lookAtText('b3e', 'b3', [LOOKED_B3, TRIED_B3E])));
    expect(f.record.infos).toEqual([
      {
        event: 'director.correction_chosen',
        fields: {
          build: 'b3',
          correction: 1,
          kind: 'placement',
          approach: 'edit',
          rung: 'better',
          image: '/channel/b3.png',
          why: WHY,
        },
      },
    ]);
    expect(f.record.filePosts).toEqual([]);
  });

  it('stops at the first ACCEPT: the reply names the accepted correction, every look and correction in order, its files last', async () => {
    const f = loopChannel();
    const d1 = firstLook();
    await relay(d1, f);
    const d2 = gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER);
    await relay(d2, f);
    const accept = 'SEEN: a blue mug on a white saucer at the left edge of a table.\nITEM 1: met\nITEM 2: met\nACCEPT';
    const d3 = gatherOf('critic-1', lastTo(f, 'critic-1'), accept);
    const exchange = await relay(d3, f);
    expect(exchange?.consult.text).toBe(
      [
        `finish b3 ${DEFAULT_RUNGS}`,
        'Verdict: accept',
        'Seen: "SEEN: a blue mug on a white saucer at the left edge of a table."',
        'Items: {"met":[1,2],"unmet":[]}',
        LOOKED_B3,
        TRIED_B3E,
        `Message: ${JSON.stringify(MUG)}`,
        ANALYST_HEADER,
        ...READING,
      ].join('\n'),
    );
    expect(f.record.filePosts).toEqual([
      {
        conversation: 'c1',
        text: reply(
          'SEEN: a blue mug on a white saucer at the left edge of a table.',
          'ACCEPT: b3e, after 1 correction.',
          MADE_FAST,
          'The critic on b3: a blue mug in the centre of a table, no saucer. — asked: move the mug to the left edge and add a saucer (not met: ITEM 1, ITEM 2)',
          `Correction 1 (b3e): edited b3.png with qwen-image-edit-2511 in 800 s, seed 31 — ${WHY}`,
          'The critic on b3e: a blue mug on a white saucer at the left edge of a table. — accepted',
          ...GENERATE_TAIL,
        ),
        files: ['/channel/b3.png', '/channel/b3e.png', '/channel/b3e.json'],
      },
    ]);
    // The whole record: b3's record read for the basis, the one edit, the note that b3e was shown; the writer asked
    // once and the critic once more — at b3e; nothing posted, warned or failed.
    expect({ ...f.record, filePosts: [] }).toEqual({
      ...NOTHING,
      calls: [
        readCall('b3.json'),
        {
          name: 'image_generation__edit',
          args: {
            image: '/channel/b3.png',
            instruction: MOVE_TEXT,
            seed: 31,
            out: '/channel/',
            name: 'b3e',
            request: MUG,
            case: 'new',
            correction: CORRECTION_1,
            pipeline: 'qwen-image-edit-2511',
          },
        },
        noted('b3e'),
      ],
      consults: [
        { delivery: d1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) },
        criticAfter(d2, lookAtText('b3e', 'b3', [LOOKED_B3, TRIED_B3E])),
      ],
      infos: [
        {
          event: 'director.correction_chosen',
          fields: {
            build: 'b3',
            correction: 1,
            kind: 'placement',
            approach: 'edit',
            rung: 'better',
            image: '/channel/b3.png',
            why: WHY,
          },
        },
      ],
    });
  });

  it('a further REVISE runs the writer’s next choice — here a redraw on a better generate rung from the caption — as b<n>e2 on its own seed; the critic then looks at it alone', async () => {
    const f = loopChannel([commandResult(0, 'EDITED 2048x2048 800s'), commandResult(0, 'GENERATED 2048x2048 212s')]);
    await relay(firstLook(), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    const again =
      'SEEN: a blue mug on a saucer in the centre of a table.\nITEM 1: not met — still centred\nITEM 2: met\nREVISE: move the mug to the left edge';
    await relay(gatherOf('critic-1', lastTo(f, 'critic-1'), again), f);
    const looked2 =
      'Looked: {"name":"b3e","verdict":"revise","instruction":"move the mug to the left edge","seen":"SEEN: a blue mug on a saucer in the centre of a table.","met":[2],"unmet":[1]}';
    expect(lastTo(f, 'writer-1')).toBe(correctText([LOOKED_B3, looked2, TRIED_B3E]));
    const caption =
      'A ceramic coffee mug with a deep blue glaze on a white saucer stands at the far left edge of a pale oak table, the rest of the table bare, on a plain grey background.';
    const redraw = `KIND: placement\nMOVE: redraw\nRUNG: better\nWHY: two edits left the mug centred; drawing it with the placement written in\n${caption}`;
    const d = gatherOf('writer-1', lastTo(f, 'writer-1'), redraw);
    const exchange = await relay(d, f);
    expect(exchange?.answer.text).toBe('redrew b3e2 generate=z-image s=212 seed=32');
    // Each judged look reads b3's record again for the basis: the director keeps nothing between turns.
    expect(f.record.calls.slice(2)).toEqual([
      readCall('b3.json'),
      {
        name: 'image_generation__generate',
        args: {
          prompt: caption,
          aspect: 'square',
          seed: 32,
          out: '/channel/',
          name: 'b3e2',
          request: MUG,
          case: 'new',
          correction:
            '{"k":2,"of":"b3","approach":"redraw","rung":"better","kind":"placement","why":"two edits left the mug centred; drawing it with the placement written in","answered":"b3e","verdict":"revise","met":[2],"unmet":[1]}',
          pipeline: 'z-image',
        },
      },
    ]);
    const tried2 = `Tried: {"name":"b3e2","approach":"redraw","rung":"z-image","s":"212","seed":32,"text":"${caption}","kind":"placement","why":"two edits left the mug centred; drawing it with the placement written in","refused":[]}`;
    expect(f.record.consults.at(-1)).toEqual(
      criticAfter(d, lookAtText('b3e2', undefined, [LOOKED_B3, looked2, TRIED_B3E, tried2])),
    );
  });

  it('an edit the writer bases on a correction it names edits that picture; one it names that was not made stops the corrections, said', async () => {
    const f = loopChannel();
    await relay(firstLook(), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    const again =
      'SEEN: a blue mug on a saucer in the centre of a table.\nITEM 1: not met — still centred\nITEM 2: met\nREVISE: move the mug to the left edge';
    await relay(gatherOf('critic-1', lastTo(f, 'critic-1'), again), f);
    const instruction = 'Move the mug and its saucer to the left edge of the table; keep everything else the same.';
    const onB3e = `KIND: placement\nMOVE: edit\nRUNG: same\nBASE: b3e\nWHY: b3e has the saucer\n${instruction}`;
    const d = gatherOf('writer-1', lastTo(f, 'writer-1'), onB3e);
    await relay(d, f);
    expect(f.record.calls.slice(2)).toEqual([
      readCall('b3.json'),
      {
        name: 'image_generation__edit',
        args: {
          image: '/channel/b3e.png',
          instruction,
          seed: 32,
          out: '/channel/',
          name: 'b3e2',
          request: MUG,
          case: 'new',
          correction:
            '{"k":2,"of":"b3","approach":"edit","rung":"same","kind":"placement","why":"b3e has the saucer","answered":"b3e","verdict":"revise","met":[2],"unmet":[1]}',
          pipeline: 'qwen-image-edit-2511',
        },
      },
    ]);
    const looked2 =
      'Looked: {"name":"b3e","verdict":"revise","instruction":"move the mug to the left edge","seen":"SEEN: a blue mug on a saucer in the centre of a table.","met":[2],"unmet":[1]}';
    const tried2 = `Tried: {"name":"b3e2","approach":"edit","rung":"qwen-image-edit-2511","s":"800","seed":32,"base":"/channel/b3e.png","text":"${instruction}","kind":"placement","why":"b3e has the saucer","refused":[]}`;
    // The critic judges b3e2 beside the picture it was edited from, b3e.
    expect(f.record.consults.at(-1)).toEqual(
      criticAfter(d, lookAtText('b3e2', 'b3e', [LOOKED_B3, looked2, TRIED_B3E, tried2])),
    );
    expect([f.record.posts, f.record.filePosts, f.record.warnings, f.record.errors]).toEqual([[], [], [], []]);

    const UNMADE = 'it chose to edit b3e4, which is no correction of b3 made so far';
    const unmade = loopChannel();
    const d1 = firstLook();
    await relay(d1, unmade);
    const baseless = 'MOVE: edit\nBASE: b3e4\nMove the mug left.';
    const d2 = gatherOf('writer-1', lastTo(unmade, 'writer-1'), baseless);
    await relay(d2, unmade);
    const exchange = await relay(gatherOf('writer-1', lastTo(unmade, 'writer-1'), baseless), unmade);
    expect(exchange?.consult.text).toBe(
      [
        `finish b3 ${DEFAULT_RUNGS}`,
        'Verdict: revise',
        'Instruction: "move the mug to the left edge and add a saucer"',
        'Seen: "SEEN: a blue mug in the centre of a table, no saucer."',
        'Items: {"met":[],"unmet":[1,2]}',
        'Stopped: "the writer chose to edit b3e4, which is no correction of b3 made so far"',
        `Message: ${JSON.stringify(MUG)}`,
        ANALYST_HEADER,
        ...READING,
      ].join('\n'),
    );
    expect(unmade.record).toEqual({
      ...NOTHING,
      calls: [readCall('b3.json'), noted('b3')],
      consults: [
        { delivery: d1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) },
        { delivery: d2.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3], UNMADE) },
      ],
      warnings: [askedAgain('b3', 'correct', UNMADE)],
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'SEEN: a blue mug in the centre of a table, no saucer.',
            'REVISE: not what you asked for — after 0 corrections the critic still finds these not met: ITEM 1: the mug at the left edge of the table; ITEM 2: a saucer under the mug. The picture shown is the closest attempt, b3.png; it is not what you asked for.',
            'Corrections stopped: the writer chose to edit b3e4, which is no correction of b3 made so far.',
            'To try again: ask for it drawn again, saying where each thing should be, or name another model.',
            MADE_FAST,
            'The critic on b3: a blue mug in the centre of a table, no saucer. — asked: move the mug to the left edge and add a saucer (not met: ITEM 1, ITEM 2)',
            ...GENERATE_TAIL,
          ),
          files: ['/channel/b3.png', '/channel/b3.json'],
        },
      ],
    });
  });

  it('ends after the fifth correction still REVISE: each a new seed from the original, the reply plainly not what was asked, the closest attempt last', async () => {
    const f = loopChannel();
    await relay(firstLook(), f);
    const still = (k: number, met: boolean) =>
      `SEEN: attempt ${String(k)}, the mug still centred${met ? ' on a saucer' : ''}.\nITEM 1: not met — centred\nITEM 2: ${met ? 'met' : 'not met'}\nREVISE: move the mug to the left edge`;
    // Each in its own words: the same move twice is asked again (image-team-decides R11), tested below.
    const instruction = (k: number): string =>
      `Move the mug ${String(k)} cm nearer the left edge; keep everything else the same.`;
    const correctOnce = async (k: number): Promise<void> => {
      const move = `KIND: placement\nMOVE: edit\nRUNG: ${k === 1 ? 'same' : 'best'}\nWHY: try ${String(k)}\n${instruction(k)}`;
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), move), f);
      await relay(gatherOf('critic-1', lastTo(f, 'critic-1'), still(k, k === 3)), f);
    };
    await Array.from({ length: CORRECTIONS_MAX }, (_, i) => i + 1).reduce(
      (done, k) => done.then(() => correctOnce(k)),
      Promise.resolve(),
    );
    // Five corrections, b3e to b3e5, seeds 31 to 35, every one an edit of the original b3.png; b3's record read for
    // the basis before each; then the note that b3e3, the closest attempt, was shown — no sixth correction.
    const edit = (k: number, pipeline: string) => ({
      name: 'image_generation__edit',
      args: {
        image: '/channel/b3.png',
        instruction: instruction(k),
        seed: 30 + k,
        out: '/channel/',
        name: correctionName(3, k),
        request: MUG,
        case: 'new',
        correction: JSON.stringify({
          k,
          of: 'b3',
          approach: 'edit',
          rung: k === 1 ? 'same' : 'best',
          kind: 'placement',
          why: `try ${String(k)}`,
          answered: k === 1 ? 'b3' : correctionName(3, k - 1),
          verdict: 'revise',
          met: k === 4 ? [2] : [],
          unmet: k === 4 ? [1] : [1, 2],
        }),
        pipeline,
      },
    });
    expect(f.record.calls).toEqual([
      readCall('b3.json'),
      edit(1, 'qwen-image-edit-2511-lightning'),
      readCall('b3.json'),
      edit(2, 'qwen-image-edit-2511'),
      readCall('b3.json'),
      edit(3, 'qwen-image-edit-2511'),
      readCall('b3.json'),
      edit(4, 'qwen-image-edit-2511'),
      readCall('b3.json'),
      edit(5, 'qwen-image-edit-2511'),
      noted('b3e3'),
    ]);
    // After b3's own look the critic was asked once per correction, and the writer five times, in turn.
    expect(f.record.consults.map((c) => c.to)).toEqual(
      Array.from({ length: CORRECTIONS_MAX }, () => ['writer-1', 'critic-1']).flat(),
    );
    const looked = (k: number) =>
      `The critic on ${correctionName(3, k)}: attempt ${String(k)}, the mug still centred${k === 3 ? ' on a saucer' : ''}. — asked: move the mug to the left edge (not met: ITEM 1${k === 3 ? '' : ', ITEM 2'})`;
    const tried = (k: number, pipeline: string) =>
      `Correction ${String(k)} (${correctionName(3, k)}): edited b3.png with ${pipeline} in 800 s, seed ${String(30 + k)} — try ${String(k)}`;
    expect({ ...f.record, calls: [], consults: [] }).toEqual({
      ...NOTHING,
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'SEEN: attempt 5, the mug still centred.',
            'REVISE: not what you asked for — after 5 corrections the critic still finds these not met: ITEM 1: the mug at the left edge of the table; ITEM 2: a saucer under the mug. The picture shown is the closest attempt, b3e3.png; it is not what you asked for.',
            'To try again: ask for it drawn again, saying where each thing should be, or name another model.',
            MADE_FAST,
            'The critic on b3: a blue mug in the centre of a table, no saucer. — asked: move the mug to the left edge and add a saucer (not met: ITEM 1, ITEM 2)',
            tried(1, 'qwen-image-edit-2511-lightning'),
            looked(1),
            tried(2, 'qwen-image-edit-2511'),
            looked(2),
            tried(3, 'qwen-image-edit-2511'),
            looked(3),
            tried(4, 'qwen-image-edit-2511'),
            looked(4),
            tried(5, 'qwen-image-edit-2511'),
            looked(5),
            ...GENERATE_TAIL,
          ),
          // Six pictures and the headline's record: 7 files, within the 10 a reply returns (12 were refused whole).
          files: [
            '/channel/b3.png',
            '/channel/b3e.png',
            '/channel/b3e2.png',
            '/channel/b3e4.png',
            '/channel/b3e5.png',
            '/channel/b3e3.png',
            '/channel/b3e3.json',
          ],
        },
      ],
      infos: Array.from({ length: CORRECTIONS_MAX }, (_, i) => ({
        event: 'director.correction_chosen',
        fields: {
          build: 'b3',
          correction: i + 1,
          kind: 'placement',
          approach: 'edit',
          rung: i === 0 ? 'same' : 'best',
          image: '/channel/b3.png',
          why: `try ${String(i + 1)}`,
        },
      })),
    });
  });

  it('a correction that failed, an unreadable choice, and a critic that did not answer each stop the loop, said; an unchecked picture is never the headline', async () => {
    const B3_SEEN =
      'The critic on b3: a blue mug in the centre of a table, no saucer. — asked: move the mug to the left edge and add a saucer (not met: ITEM 1, ITEM 2)';
    const NONE_YET =
      'REVISE: not what you asked for — after 0 corrections the critic still finds these not met: ITEM 1: the mug at the left edge of the table; ITEM 2: a saucer under the mug. The picture shown is the closest attempt, b3.png; it is not what you asked for.';
    const NEXT = 'To try again: ask for it drawn again, saying where each thing should be, or name another model.';
    /** The reply of a loop stopped before any correction was looked at: b3 alone, why it stopped. */
    const stoppedReply = (why: string) => ({
      conversation: 'c1',
      text: reply(
        'SEEN: a blue mug in the centre of a table, no saucer.',
        NONE_YET,
        `Corrections stopped: ${why}.`,
        NEXT,
        MADE_FAST,
        B3_SEEN,
        ...GENERATE_TAIL,
      ),
      files: ['/channel/b3.png', '/channel/b3.json'],
    });
    const CHOSEN = {
      event: 'director.correction_chosen',
      fields: {
        build: 'b3',
        correction: 1,
        kind: 'placement',
        approach: 'edit',
        rung: 'better',
        image: '/channel/b3.png',
        why: WHY,
      },
    };
    const EDIT_B3E = {
      name: 'image_generation__edit',
      args: {
        image: '/channel/b3.png',
        instruction: MOVE_TEXT,
        seed: 31,
        out: '/channel/',
        name: 'b3e',
        request: MUG,
        case: 'new',
        correction: CORRECTION_1,
        pipeline: 'qwen-image-edit-2511',
      },
    };

    const failed = loopChannel([commandResult(1, '', 'RuntimeError: MPS out of memory\n')]);
    const f1 = firstLook();
    await relay(f1, failed);
    await relay(gatherOf('writer-1', lastTo(failed, 'writer-1'), EDIT_BETTER), failed);
    expect(failed.record).toEqual({
      ...NOTHING,
      calls: [readCall('b3.json'), EDIT_B3E, noted('b3')],
      consults: [{ delivery: f1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) }],
      filePosts: [stoppedReply('correction 1 (b3e) failed: RuntimeError: MPS out of memory')],
      infos: [CHOSEN],
    });

    const unreadable = loopChannel();
    const u1 = firstLook();
    await relay(u1, unreadable);
    const u2 = gatherOf('writer-1', lastTo(unreadable, 'writer-1'), 'I would move the mug.');
    await relay(u2, unreadable);
    await relay(gatherOf('writer-1', lastTo(unreadable, 'writer-1'), 'I would move the mug.'), unreadable);
    expect(unreadable.record).toEqual({
      ...NOTHING,
      calls: [readCall('b3.json'), noted('b3')],
      consults: [
        { delivery: u1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) },
        { delivery: u2.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3], NO_MOVE) },
      ],
      warnings: [askedAgain('b3', 'correct', NO_MOVE)],
      filePosts: [
        stoppedReply("the writer's correction could not be read: its MOVE line, none, is neither edit nor redraw"),
      ],
    });

    const silent = loopChannel();
    const s1 = firstLook();
    await relay(s1, silent);
    const s2 = gatherOf('writer-1', lastTo(silent, 'writer-1'), EDIT_BETTER);
    await relay(s2, silent);
    const ask = lastTo(silent, 'critic-1');
    await relay(
      delivery('', {
        requests: [{ to: 'critic-1', text: ask }],
        answers: [{ from: 'critic-1', outcome: 'timed_out' }],
      }),
      silent,
    );
    expect(silent.record).toEqual({
      ...NOTHING,
      calls: [readCall('b3.json'), EDIT_B3E, noted('b3')],
      consults: [
        { delivery: s1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) },
        criticAfter(s2, lookAtText('b3e', 'b3', [LOOKED_B3, TRIED_B3E])),
      ],
      filePosts: [
        {
          conversation: 'c1',
          text: reply(
            'The critic looked at b3e.',
            'REVISE: not what you asked for — the critic gave no verdict on b3e after 1 correction. The picture shown is the closest attempt, b3.png; it is not what you asked for.',
            'Corrections stopped: the critic did not answer about b3e.',
            NEXT,
            MADE_FAST,
            B3_SEEN,
            `Correction 1 (b3e): edited b3.png with qwen-image-edit-2511 in 800 s, seed 31 — ${WHY}`,
            'The critic on b3e: no SEEN line — no verdict',
            ...GENERATE_TAIL,
          ),
          files: ['/channel/b3e.png', '/channel/b3.png', '/channel/b3.json'],
        },
      ],
      infos: [CHOSEN],
    });
  });

  it('an ACCEPT beside an item marked not met is a REVISE naming that item; a REDRAW is carried to the writer as one', async () => {
    const f = loopChannel();
    const d = gatherOf(
      'critic-1',
      lookText(3, DEFAULT_RUNGS, MUG, READING),
      'SEEN: a mug on a saucer, centred.\nITEM 1: not met — centred\nITEM 2: met\nACCEPT',
    );
    await relay(d, f);
    expect(lastTo(f, 'writer-1').split('\n')[2]).toBe(
      'Looked: {"name":"b3","verdict":"revise","instruction":"Make these true: the mug at the left edge of the table","seen":"SEEN: a mug on a saucer, centred.","met":[2],"unmet":[1]}',
    );
    const r = loopChannel();
    await relay(
      gatherOf(
        'critic-1',
        lookText(3, DEFAULT_RUNGS, MUG, READING),
        'SEEN: a centred mug.\nITEM 1: not met\nITEM 2: not met\nREDRAW: draw it with the mug at the left edge on a saucer',
      ),
      r,
    );
    expect(lastTo(r, 'writer-1').split('\n')[2]).toBe(
      'Looked: {"name":"b3","verdict":"redraw","instruction":"draw it with the mug at the left edge on a saucer","seen":"SEEN: a centred mug.","met":[],"unmet":[1,2]}',
    );
  });

  it('a writer or an artist that does not answer a correction stops the loop with what was drawn, said (R48 (d); R1-SEM-001)', async () => {
    const writer = loopChannel();
    const w1 = firstLook();
    await relay(w1, writer);
    await relay(
      delivery('', {
        requests: [{ to: 'writer-1', text: lastTo(writer, 'writer-1') }],
        answers: [{ from: 'writer-1', outcome: 'timed_out' }],
      }),
      writer,
    );
    expect(writer.record.calls).toEqual([readCall('b3.json'), noted('b3')]);
    expect(writer.record.filePosts.map((p) => [p.text.split('\n')[3], p.files])).toEqual([
      ['Corrections stopped: the writer did not answer.', ['/channel/b3.png', '/channel/b3.json']],
    ]);
    expect([writer.record.posts, writer.record.warnings, writer.record.errors]).toEqual([[], [], []]);

    const artist = loopChannel();
    await relay(firstLook(), artist);
    const a2 = gatherOf('writer-1', lastTo(artist, 'writer-1'), EDIT_BETTER);
    await handler(a2, artist.context);
    const [order] = artist.record.consults.splice(-1, 1);
    expect(order?.to).toBe('artist-1');
    await relay(
      delivery('', {
        requests: [{ to: 'artist-1', text: order?.text ?? '' }],
        answers: [{ from: 'artist-1', outcome: 'timed_out' }],
      }),
      artist,
    );
    // The artist never ran the edit: b3 alone is delivered, and the reply says the artist did not answer.
    expect(artist.record.calls).toEqual([readCall('b3.json'), noted('b3')]);
    expect(artist.record.filePosts.map((p) => [p.text.split('\n')[3], p.files])).toEqual([
      ['Corrections stopped: the artist did not answer.', ['/channel/b3.png', '/channel/b3.json']],
    ]);
  });

  it('a critic that answers a correction with marks and no verdict ends the loop; the closest attempt by its marks is shown (R1-SEM-002)', async () => {
    const f = loopChannel();
    await relay(firstLook(), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    await relay(
      gatherOf(
        'critic-1',
        lastTo(f, 'critic-1'),
        'SEEN: a blue mug on a saucer at the left edge.\nITEM 1: met\nITEM 2: met',
      ),
      f,
    );
    expect(f.record.calls.at(-1)).toEqual(noted('b3e'));
    expect(f.record.consults.map((c) => c.to)).toEqual(['writer-1', 'critic-1']);
    const post = f.record.filePosts[0];
    expect(post?.files).toEqual(['/channel/b3.png', '/channel/b3e.png', '/channel/b3e.json']);
    expect(post?.text.split('\n').slice(0, 4)).toEqual([
      READ_NEW,
      'SEEN: a blue mug on a saucer at the left edge.',
      'REVISE: not what you asked for — the critic gave no verdict on b3e after 1 correction. The picture shown is the closest attempt, b3e.png; it is not what you asked for.',
      'To try again: ask for it drawn again, saying where each thing should be, or name another model.',
    ]);
  });

  it('a REVISE beside an ACCEPT on a correction’s look is a REVISE: the writer is asked again (R30; R1-SEM-005)', async () => {
    const f = loopChannel();
    await relay(firstLook(), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    await relay(
      gatherOf(
        'critic-1',
        lastTo(f, 'critic-1'),
        'SEEN: a mug on a saucer, left.\nITEM 1: met\nITEM 2: met\nREVISE: make the saucer white\nACCEPT',
      ),
      f,
    );
    expect(f.record.filePosts).toEqual([]);
    expect(lastTo(f, 'writer-1').split('\n')[3]).toBe(
      'Looked: {"name":"b3e","verdict":"revise","instruction":"make the saucer white","seen":"SEEN: a mug on a saucer, left.","met":[1,2],"unmet":[]}',
    );
  });

  it('a correction’s rung refused for memory steps down to the next, carried in its Tried line and the reply (R14; R1-SEM-005)', async () => {
    const f = loopChannel([refusal('insufficient_resources'), commandResult(0, 'EDITED 2048x2048 63s')]);
    await relay(firstLook(), f);
    const exchange = await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    expect(exchange?.answer.text).toBe(
      'edited b3e edit=qwen-image-edit-2511-lightning s=63 seed=31 better=qwen-image-edit-2511 best=qwen-image-edit-2511\nrefused qwen-image-edit-2511 insufficient_resources',
    );
    // The writer's better rung, qwen-image-edit-2511, refused for memory; the same correction, b3e on seed 31, on the
    // next rung down.
    expect(f.record.calls.slice(1).map((c) => [c.name, c.args['name'], c.args['seed'], c.args['pipeline']])).toEqual([
      ['image_generation__edit', 'b3e', 31, 'qwen-image-edit-2511'],
      ['image_generation__edit', 'b3e', 31, 'qwen-image-edit-2511-lightning'],
    ]);
    expect(f.record.warnings).toEqual([
      {
        event: 'artist.rung_refused',
        fields: { tool: 'image_generation__edit', pipeline: 'qwen-image-edit-2511', reason: 'insufficient_resources' },
      },
    ]);
    expect(lastTo(f, 'critic-1').split('\n').at(-1)).toBe(
      `Tried: {"name":"b3e","approach":"edit","rung":"qwen-image-edit-2511-lightning","better":"qwen-image-edit-2511","best":"qwen-image-edit-2511","s":"63","seed":31,"base":"/channel/b3.png","text":"${MOVE_TEXT}","kind":"placement","why":"${WHY}","refused":["qwen-image-edit-2511:insufficient_resources"]}`,
    );
  });

  it('corrects an edit build from the user’s own source picture, the critic seeing that source beside each attempt (R1-SEM-003)', async () => {
    const EDIT_READING = [
      'CASE: edit-build',
      'IMAGE: /channel/b2.png',
      'CHANGE: the mug on the left',
      'ITEM 1: the mug at the left edge of the table',
    ];
    const B3_EDIT = recordJson({
      ...B2_FIELDS,
      seed: 3,
      source: '/channel/b2.png',
      request: 'move the mug to the left',
      case: 'edit-build',
    });
    const f = fakeContext([], {
      run: (call) => {
        if (call.name === 'read_file') return readPage(B3_EDIT);
        if (call.name === 'write_file') return JSON.stringify({ path: call.arguments['path'], size: 1 });
        return commandResult(0, 'EDITED 2048x2048 800s');
      },
    });
    const rungs = 'edit=qwen-image-edit-2511-lightning s=63 quality=default';
    const ask = lookText(3, rungs, 'move the mug to the left', EDIT_READING, '/channel/b2.png');
    await relay(
      gatherOf('critic-1', ask, 'SEEN: a centred mug.\nITEM 1: not met — centred\nREVISE: move the mug left'),
      f,
    );
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
    // b3's record is read for the basis, then its source's; the correction edits b2.png, the picture the user edited.
    expect(f.record.calls).toEqual([
      readCall('b3.json'),
      readCall('b2.json'),
      {
        name: 'image_generation__edit',
        args: {
          image: '/channel/b2.png',
          instruction: MOVE_TEXT,
          seed: 31,
          out: '/channel/',
          name: 'b3e',
          request: 'move the mug to the left',
          case: 'edit-build',
          correction: `{"k":1,"of":"b3","approach":"edit","rung":"better","kind":"placement","why":"${WHY}","answered":"b3","verdict":"revise","met":[],"unmet":[1]}`,
          pipeline: 'qwen-image-edit-2511',
        },
      },
    ]);
    expect(lastTo(f, 'critic-1')).toBe(
      [
        `look b3 ${rungs}`,
        `${lookLead('b3e', 'b2')}move the mug to the left`,
        ANALYST_HEADER,
        ...EDIT_READING,
        'Edited image: /channel/b2.png',
        'Looked: {"name":"b3","verdict":"revise","instruction":"move the mug left","seen":"SEEN: a centred mug.","met":[],"unmet":[1]}',
        `Tried: {"name":"b3e","approach":"edit","rung":"qwen-image-edit-2511","s":"800","seed":31,"base":"/channel/b2.png","text":"${MOVE_TEXT}","kind":"placement","why":"${WHY}","refused":[]}`,
      ].join('\n'),
    );
    expect([f.record.posts, f.record.filePosts, f.record.warnings, f.record.errors]).toEqual([[], [], [], []]);
  });

  it('a redraw and a REVISE with no items are said in their own words in the reply (R37 (e); R1-SEM-004)', async () => {
    const f = loopChannel([commandResult(0, 'GENERATED 2048x2048 212s')]);
    await relay(firstLook(), f);
    const caption = 'A blue mug on a white saucer at the left edge of a pale oak table.';
    await relay(
      gatherOf(
        'writer-1',
        lastTo(f, 'writer-1'),
        `KIND: placement\nMOVE: redraw\nRUNG: better\nWHY: an edit cannot move it\n${caption}`,
      ),
      f,
    );
    await relay(
      gatherOf(
        'critic-1',
        lastTo(f, 'critic-1'),
        'SEEN: a mug at the left edge on a saucer.\nITEM 1: met\nITEM 2: met\nACCEPT',
      ),
      f,
    );
    expect(f.record.filePosts[0]?.text.split('\n').filter((l) => l.startsWith('Correction '))).toEqual([
      'Correction 1 (b3e): drawn again from a caption with z-image in 212 s, seed 31 — an edit cannot move it',
    ]);

    // With no items, a REDRAW at the cap is said as the critic still asking, and named as asked to draw again.
    const NO_ITEMS = ['CASE: new'];
    const g = fakeContext([], {
      run: (call) => {
        if (call.name === 'read_file') return readPage(B3_RECORD);
        if (call.name === 'write_file') return JSON.stringify({ path: call.arguments['path'], size: 1 });
        return commandResult(0, 'EDITED 2048x2048 800s');
      },
    });
    await relay(
      gatherOf(
        'critic-1',
        lookText(3, DEFAULT_RUNGS, MUG, NO_ITEMS),
        'SEEN: a mug.\nREDRAW: draw the mug at the left edge',
      ),
      g,
    );
    await relay(gatherOf('writer-1', lastTo(g, 'writer-1'), `MOVE: edit\nWHY: try\nMove the mug to the left edge.`), g);
    await relay(gatherOf('critic-1', lastTo(g, 'critic-1'), 'SEEN: a mug, centred.\nREVISE: move the mug left'), g);
    await relay(gatherOf('writer-1', lastTo(g, 'writer-1'), 'I would move it.'), g);
    await relay(gatherOf('writer-1', lastTo(g, 'writer-1'), 'I would move it.'), g);
    expect(g.record.calls.at(-1)).toEqual(noted('b3'));
    expect(g.record.filePosts).toEqual([
      {
        conversation: 'c1',
        text: reply(
          'SEEN: a mug, centred.',
          'REVISE: not what you asked for — after 1 correction the critic still asks: move the mug left. The picture shown is the closest attempt, b3.png; it is not what you asked for.',
          "Corrections stopped: the writer's correction could not be read: its MOVE line, none, is neither edit nor redraw.",
          'To try again: ask for it drawn again, saying where each thing should be, or name another model.',
          MADE_FAST,
          'The critic on b3: a mug. — asked to draw it again: draw the mug at the left edge',
          'Correction 1 (b3e): edited b3.png with qwen-image-edit-2511-lightning in 800 s, seed 31 — try',
          'The critic on b3e: a mug, centred. — asked: move the mug left',
          ...GENERATE_TAIL,
        ),
        files: ['/channel/b3e.png', '/channel/b3.png', '/channel/b3.json'],
      },
    ]);
  });

  it('a refused shown note is logged director.shown_unwritten at warn and the reply still goes; a write answered with no JSON throws (R1-DESIGN-001)', async () => {
    const f = loopChannel([], 'no_channel_space');
    await relay(firstLook(), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), 'I would move the mug.'), f);
    await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), 'I would move the mug.'), f);
    expect(f.record.warnings).toEqual([
      askedAgain('b3', 'correct', NO_MOVE),
      { event: 'director.shown_unwritten', fields: { build: 'b3', reason: 'no_channel_space' } },
    ]);
    expect(f.record.filePosts.map((p) => p.files)).toEqual([['/channel/b3.png', '/channel/b3.json']]);

    const g = fakeContext([], {
      run: (call) => (call.name === 'read_file' ? readPage(B3_RECORD) : 'written'),
    });
    await relay(firstLook(), g);
    await relay(gatherOf('writer-1', lastTo(g, 'writer-1'), 'I would move the mug.'), g);
    await expect(relay(gatherOf('writer-1', lastTo(g, 'writer-1'), 'I would move the mug.'), g)).rejects.toThrow(
      'write_file answered no JSON: written',
    );
  });

  it('reads the critic’s item marks, the writer’s moves and the rung an order aims at exactly', () => {
    expect(itemMarks('ITEM 1: met — left\n- **Item 2:** NOT MET\nITEM 3: mostly met\nITEM 9: not met', 3)).toEqual({
      met: [1],
      unmet: [2],
    });
    // The studio's critic on b19 (the correction eval at 37de32c93, 2026-12-08) wrote its marks on one line.
    expect(
      itemMarks(
        'SEEN: the UFO is centred. ITEM 1: not met — not to the side. ITEM 2: met — moved. ITEM 3: not met — clean. REVISE: move it',
        3,
      ),
    ).toEqual({ met: [2], unmet: [1, 3] });
    expect(itemMarks('SEEN: a ball. ITEM1x: met; problem 1: met; and item 2: not met', 2)).toEqual({
      met: [],
      unmet: [2],
    });
    expect(judgementOf('SEEN: x\nITEM 1: met\nITEM 2: met\nACCEPT', ITEMS)).toEqual({
      verdict: { kind: 'accept' },
      met: [1, 2],
      unmet: [],
    });
    expect([correctionName(7, 1), correctionName(7, 2), correctionName(7, 5)]).toEqual(['b7e', 'b7e2', 'b7e5']);
    expect([correctionSeed(7, 1), correctionSeed(7, 5)]).toEqual([71, 75]);
    expect([
      moveOf('**MOVE:** Redraw\nSHAPE: landscape\nA cat.'),
      moveOf('MOVE: edit\nRUNG: a better one\nx'),
      moveOf('MOVE: edit\nBASE: b3\nx'),
      moveOf('MOVE: edit\nMOVE: redraw\nx'),
      moveOf('MOVE: edit'),
    ]).toEqual([
      {
        ok: true,
        move: {
          approach: 'redraw',
          rung: 'same',
          base: 'original',
          aspect: 'landscape',
          kind: 'other',
          why: '',
          text: 'A cat.',
        },
      },
      { ok: false, why: 'its RUNG line, a better one, is no rung' },
      { ok: false, why: 'its BASE line, b3, is neither original nor a correction' },
      { ok: false, why: 'its MOVE line is given twice' },
      { ok: false, why: 'it gives no instruction' },
    ]);
    expect([
      orderTarget(EDIT_LADDER, 'same', 'omnigen-v1'),
      orderTarget(EDIT_LADDER, 'better', 'omnigen-v1'),
      orderTarget(EDIT_LADDER, 'better', 'qwen-image-edit-2511'),
      orderTarget(EDIT_LADDER, 'best', undefined),
      orderTarget(EDIT_LADDER, 'hidream-o1', undefined),
      orderTarget(EDIT_LADDER, 'flux-2-klein-4b', undefined),
    ]).toEqual([
      'omnigen-v1',
      'qwen-image-edit-2511-lightning',
      'qwen-image-edit-2511',
      'qwen-image-edit-2511',
      'hidream-o1',
      undefined,
    ]);
  });

  it('a correct consult carries the team’s Note lines before its Rungs line and reads them back; a line of any other form is refused (image-team-decides R5)', () => {
    const ask = {
      look: lookOf([{ text: lookText(3, DEFAULT_RUNGS) }]),
      body: {
        message: MUG,
        analysis: { case: 'new' as const, items: ITEMS },
        tries: {
          looked: [{ name: 'b3', verdict: { kind: 'revise' as const, instruction: 'x' }, met: [], unmet: [1] }],
          tried: [],
        },
      },
      basis: { caption: CAPTION },
      notes: ['Note: edit qwen-image-edit-2511 placement: made it in 1 builds, missed in 2'],
    };
    const text = correctAsk(ask);
    expect(text.split('\n').slice(3, 5)).toEqual([
      'Note: edit qwen-image-edit-2511 placement: made it in 1 builds, missed in 2',
      `Rungs: ${RUNG_NOTES}`,
    ]);
    expect(correctAskOf(text)).toEqual(ask);
    expect(() => correctAskOf(correctAsk({ ...ask, notes: ['Note: free words'] }))).toThrow(
      "the writer's correct consult is not the director's",
    );
  });

  describe('asked again: an answer the director cannot use, once (docs/plans/archive/image-team-decides.md R10; A8)', () => {
    it('a correction with no MOVE line, then a readable one: one consult more, the first but for its why, and the correction runs', async () => {
      const f = loopChannel();
      const d1 = firstLook();
      await relay(d1, f);
      const d2 = gatherOf('writer-1', lastTo(f, 'writer-1'), 'I would move the mug.');
      await relay(d2, f);
      const d3 = gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER);
      const exchange = await relay(d3, f);
      expect(exchange?.answer.text).toBe('edited b3e edit=qwen-image-edit-2511 s=800 seed=31');
      expect(f.record.consults).toEqual([
        { delivery: d1.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3]) },
        { delivery: d2.deliveryId, to: 'writer-1', text: correctText([LOOKED_B3], NO_MOVE) },
        criticAfter(d3, lookAtText('b3e', 'b3', [LOOKED_B3, TRIED_B3E])),
      ]);
      // b3's record is read for the first consult's basis alone: the second carries it.
      expect(f.record.calls.map((c) => c.name)).toEqual(['read_file', 'image_generation__edit']);
      expect(f.record.warnings).toEqual([askedAgain('b3', 'correct', NO_MOVE)]);
      expect([f.record.posts, f.record.filePosts, f.record.errors]).toEqual([[], [], []]);
    });

    it('a second answer that cannot be read stops the corrections in the words of before, and nobody is asked a third time', async () => {
      const f = loopChannel();
      await relay(firstLook(), f);
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), 'I would move the mug.'), f);
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), 'MOVE: edit\nRUNG: a better one\nMove it.'), f);
      expect(f.record.consults.map((c) => c.to)).toEqual(['writer-1', 'writer-1']);
      expect(f.record.warnings).toEqual([askedAgain('b3', 'correct', NO_MOVE)]);
      expect(f.record.filePosts.map((p) => p.text.split('\n')[3])).toEqual([
        "Corrections stopped: the writer's correction could not be read: its RUNG line, a better one, is no rung.",
      ]);
    });

    it('a writer that does not answer the second time stops the corrections, said', async () => {
      const f = loopChannel();
      await relay(firstLook(), f);
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), 'I would move the mug.'), f);
      await relay(
        delivery('', {
          requests: [{ to: 'writer-1', text: lastTo(f, 'writer-1') }],
          answers: [{ from: 'writer-1', outcome: 'timed_out' }],
        }),
        f,
      );
      expect(f.record.filePosts.map((p) => p.text.split('\n')[3])).toEqual([
        'Corrections stopped: the writer did not answer.',
      ]);
    });

    it('an edit of a correction never made, then of the original: the second is made', async () => {
      const f = loopChannel();
      await relay(firstLook(), f);
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), `MOVE: edit\nBASE: b3e2\n${MOVE_TEXT}`), f);
      expect(lastTo(f, 'writer-1')).toBe(
        correctText([LOOKED_B3], 'it chose to edit b3e2, which is no correction of b3 made so far'),
      );
      const exchange = await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_BETTER), f);
      expect(exchange?.answer.text).toBe('edited b3e edit=qwen-image-edit-2511 s=800 seed=31');
    });

    it('a caption with no shape line, then one with it: the picture is drawn from the second', async () => {
      const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')]);
      const d1 = writerReply(CAPTION);
      await relay(d1, f);
      const d2 = writerReply(`SHAPE: square\nQUALITY: default\n${CAPTION}`, 'c1', MUG, lastTo(f, 'writer-1'));
      await relay(d2, f);
      expect(f.record).toEqual({
        ...NOTHING,
        calls: [LIST, generateCall(1)],
        consults: [
          { delivery: d1.deliveryId, to: 'writer-1', text: captionAgain(NO_SHAPE) },
          criticAfter(d2, lookText(1, DEFAULT_RUNGS)),
        ],
        warnings: [askedAgain('none', 'caption', NO_SHAPE)],
      });
    });

    it.each(['**Kind:** placement', 'MOVE: redraw', '  base: original'])(
      'a caption answer holding a correction’s line, %j, is told so',
      async (line) => {
        const f = fakeContext();
        await relay(writerReply(`SHAPE: square\n${line}\n${CAPTION}`), f);
        const why = 'it answers a correction, and this consult asks for a caption';
        expect([f.record.consults.map((c) => c.text), f.record.warnings]).toEqual([
          [captionAgain(why)],
          [askedAgain('none', 'caption', why)],
        ]);
      },
    );

    // The gate of release 0.2.12 (the studio, 2026-12-10, at e809ee290), scenario t2i-fx-j: the writer answered an
    // instruct consult with a correction, and the director sent it all to the image model as the edit.
    const FX_J = {
      message: 'redo the edit made in b4, the one that made the background blue, but make it green instead',
      reading: [
        'CASE: redo-edit',
        'BASE: b4',
        'CHANGE: a green background instead of blue',
        'ITEM 1: a green background instead of blue',
      ],
      earlier: 'Earlier instruction: Make the background of the image blue; keep everything else as it is.',
      answer:
        'KIND: colour\nMOVE: redraw\nRUNG: best\nBASE: b4\nSHAPE: square\nWHY: The previous edit used blue; now it must be green to match the change.\nMake the background green, keeping all other elements unchanged.',
    };
    const fxJAsk = (again?: string): string =>
      writerText('instruct seed=4 pipeline=fixture-default', FX_J.reading, FX_J.message, {
        image: '/channel/b1.png',
        earlier: [FX_J.earlier],
        ...(again === undefined ? {} : { again }),
      });
    const FX_J_WHY = 'it answers a correction, and this consult asks for an instruction';

    it('the gate’s instruction in the form of a correction is asked again, never sent to edit', async () => {
      const f = fakeContext();
      const d = instructGather('/channel/b1.png', FX_J.message, FX_J.answer, fxJAsk());
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        consults: [{ delivery: d.deliveryId, to: 'writer-1', text: fxJAsk(FX_J_WHY) }],
        warnings: [askedAgain('none', 'instruct', FX_J_WHY)],
      });
    });

    it('and given again in that form, it is said as no instruction: the artist is not asked, nothing is drawn', async () => {
      const f = fakeContext();
      await relay(instructGather('/channel/b1.png', FX_J.message, FX_J.answer, fxJAsk(FX_J_WHY)), f);
      expect(f.record).toEqual({
        ...NOTHING,
        posts: [
          output(
            lines(
              'Read as: the edit b4 made again with a change: a green background instead of blue, on b1.png.',
              'the writer gave no edit instruction — send your message again',
            ),
          ),
        ],
      });
    });

    it.each(['SHAPE: square\nMOVE: redraw', 'KIND: placement\nMOVE: redraw\nSHAPE: square'])(
      'a caption given again in the form of a correction, %j, is said as no caption, and nothing is drawn',
      async (head) => {
        const f = fakeContext();
        const why = 'it answers a correction, and this consult asks for a caption';
        await relay(writerReply(`${head}\n${CAPTION}`, 'c1', MUG, captionAgain(why)), f);
        expect(f.record).toEqual({
          ...NOTHING,
          posts: [output(reply('the writer gave no caption — send your message again'))],
        });
      },
    );

    it('a consult asked again reads back as the one it repeats, with its why', () => {
      const ask = writerAskOf(fxJAsk());
      expect(writerAskOf(fxJAsk(FX_J_WHY))).toEqual({ ...ask, again: FX_J_WHY });
      expect(writerAsk({ ...ask, again: FX_J_WHY })).toBe(fxJAsk(FX_J_WHY));
      const correct = correctAskOf(correctText([LOOKED_B3]));
      expect(correctAskOf(correctText([LOOKED_B3], NO_MOVE))).toEqual({ ...correct, again: NO_MOVE });
      // A line of the form anywhere but last before the request is not the director's.
      expect(() => writerAskOf(fxJAsk().replace(`\n${ANALYST_HEADER}`, `\nAsked again: x\n${ANALYST_HEADER}`))).toThrow(
        "the writer's gather is not the director's consult",
      );
    });

    it('sizes the build: asked again at the first consult and at each of five corrections, it makes 53 posts and its reply is delivered (R12; A10)', async () => {
      const f = fakeContext([], {
        run: (call) => {
          if (call.name === 'list_files') return listing();
          if (call.name === 'read_file') return readPage(B1_RECORD);
          if (call.name === 'write_file') return JSON.stringify({ path: call.arguments['path'], size: 1 });
          return commandResult(
            0,
            'EDITED 2048x2048 800s'.replace('EDITED', call.name.endsWith('edit') ? 'EDITED' : 'GENERATED'),
          );
        },
      });
      // Every post an agent makes, counted as the channel counts them: past BUILD_POSTS_MAX each is refused.
      let posts = 0;
      const counted = <A, R>(make: (a: A) => Promise<R>) => {
        return async (a: A): Promise<R | { ok: false; reason: string }> => {
          posts += 1;
          return posts > BUILD_POSTS_MAX ? { ok: false, reason: 'budget_exceeded' } : make(a);
        };
      };
      const { consult, replyWithFiles } = f.context;
      Object.assign(f.context, { consult: counted(consult), replyWithFiles: counted(replyWithFiles) });
      Object.assign(f.artist, { answerCall: counted(f.artist.answerCall) });
      const ANSWERS: Readonly<Record<string, (ask: string) => string>> = {
        'analyst-1': () => READING.join('\n'),
        'critic-1': () => 'SEEN: a mug.\nITEM 1: not met\nITEM 2: not met\nREVISE: move it',
        // Nothing usable until asked again; then a caption, or a correction in words of its own.
        'writer-1': (ask) => {
          if (!ask.includes('\nAsked again: ')) return 'I would draw a mug.';
          const tried = ask.split('\n').filter((l) => l.startsWith('Tried: ')).length;
          return ask.startsWith('caption') ? `SHAPE: square\n${CAPTION}` : `MOVE: edit\nMove it ${String(tried)} cm.`;
        },
      };
      await relay(delivery(MUG), f);
      const answerNext = async (from: number): Promise<void> => {
        const asked = f.record.consults[from];
        if (asked === undefined) return;
        posts += 1;
        await relay(gatherOf(asked.to, asked.text, ANSWERS[asked.to]?.(asked.text) ?? ''), f);
        await answerNext(from + 1);
      };
      await answerNext(0);
      expect(f.sizes).toEqual([{ units: { build: 1 } }]);
      expect(f.record.consults.map((c) => c.to)).toEqual([
        'analyst-1',
        'writer-1',
        'writer-1',
        'critic-1',
        ...Array.from({ length: CORRECTIONS_MAX }, () => ['writer-1', 'writer-1', 'critic-1']).flat(),
      ]);
      expect(posts).toBe(53);
      expect(f.record.filePosts.map((p) => p.files)).toEqual([
        [
          '/channel/b1e.png',
          '/channel/b1e2.png',
          '/channel/b1e3.png',
          '/channel/b1e4.png',
          '/channel/b1e5.png',
          '/channel/b1.png',
          '/channel/b1.json',
        ],
      ]);
      expect(f.record.posts).toEqual([]);
    });
  });

  describe("the writer's base and the same move (docs/plans/archive/image-team-decides.md R11; A9)", () => {
    /** The suite pack's ladder (modules/suite_image_generation), as the gate's launch offered it. */
    const FIXTURE: OfferedLadder = {
      argument: 'pipeline',
      default: 'fixture-default',
      budgetGiB: 1,
      rungs: [
        rung('fixture-small', 0.5, 1, 1, true),
        rung('fixture-default', 0.5, 2, 2, true),
        rung('fixture-big', 2, 3, 3, false),
      ],
    };
    // Two answers of the gate of release 0.2.12 (the studio, 2026-12-10, at e809ee290), as recorded: each a redraw whose
    // BASE line named the redo's base, and each stopped its build's corrections.
    const SAILBOAT =
      "A small red toy sailboat rests gently on calm, reflective water under the warm glow of a setting sun. The sky transitions from soft orange to deep purple, casting a golden hue over the water. The boat's bright color contrasts with the rich tones of the sunset, creating a serene and tranquil scene framed by a clear horizon with subtle ripples.";
    const DUCK =
      'A bright yellow rubber duck floats peacefully in a white porcelain bathtub, its smooth plastic surface catching soft light. The water is calm and clear, reflecting gentle ripples around the duck. The background is softly blurred, with warm tones of beige tiles framing the scene, creating a cozy, clean atmosphere.';
    const GATE = [
      {
        n: 9,
        rungs: 'generate=fixture-default edit=fixture-default s=0 quality=default',
        looked:
          'Looked: {"name":"b9","verdict":"redraw","instruction":"A red toy sailboat floating on water under a warm sunset sky (orange/pink gradient with a low sun), matching the b2 sailboat picture but at sunset.","seen":"SEEN: The picture shows a blue mug on a brown surface against a plain light-grey background — no sailboat and no sunset.","met":[],"unmet":[1]}',
        reading: ['CASE: redo-generate', 'BASE: b2', 'CHANGE: at sunset', 'ITEM 1: the red toy sailboat at sunset'],
        message: 'draw the red toy sailboat of b2 again, the same picture but at sunset',
        caption: SAILBOAT,
        answer: `KIND: placement\nMOVE: redraw\nRUNG: best\nBASE: b2\nSHAPE: square\nWHY: The previous attempt failed to place the sailboat correctly at sunset; a fresh redraw ensures accuracy.\n${SAILBOAT}`,
      },
      {
        n: 13,
        rungs: 'generate=fixture-default edit=fixture-default s=0 quality=higher instead=fixture-small',
        looked:
          'Looked: {"name":"b13","verdict":"revise","instruction":"Re-render the mug with realistic detail: smooth shading, a visible highlight on the ceramic, a soft contact shadow on the table, and a clean higher-resolution finish.","seen":"SEEN: A flat, low-detail blue mug with a handle sits on a brown surface against a plain light-grey background.","met":[],"unmet":[]}',
        reading: ['CASE: redo-generate', 'BASE: b12', 'CHANGE: a better, higher-quality picture', 'MODEL: other'],
        message: 'try it again with a better model',
        caption: DUCK,
        answer: `KIND: quality\nMOVE: redraw\nRUNG: better\nBASE: b12\nSHAPE: square\nWHY: The previous attempt used a lower-quality model; this correction uses a better model for higher detail and realism.\n${DUCK}`,
      },
    ] as const;
    type Recorded = {
      readonly [K in keyof (typeof GATE)[number]]: K extends 'n'
        ? number
        : K extends 'reading'
          ? readonly string[]
          : string;
    };
    const recordedAsk = (g: Recorded, again?: string): string =>
      [
        `correct b${String(g.n)} ${g.rungs}`,
        `Basis: ${JSON.stringify({ caption: g.caption, aspect: 'square', pipeline: 'fixture-default' })}`,
        g.looked,
        `Rungs: ${RUNG_NOTES}`,
        ANALYST_HEADER,
        ...g.reading,
        ...(again === undefined ? [] : [`Asked again: ${again}`]),
        `Correct the picture for this request: ${g.message}`,
      ].join('\n');
    const fixtureChannel = () =>
      fakeContext([], {
        modules: [offer('image_generation__generate', FIXTURE), offer('image_generation__edit', FIXTURE)],
        run: (call) =>
          call.name === 'write_file'
            ? JSON.stringify({ path: call.arguments['path'], size: 1 })
            : commandResult(0, 'GENERATED 1024x1024 0s'),
      });

    it.each(GATE)('the gate’s redraw on b$n whose BASE names the redo’s base runs, asked once', async (g) => {
      const f = fixtureChannel();
      const exchange = await relay(gatherOf('writer-1', recordedAsk(g), g.answer), f);
      const name = `b${String(g.n)}e`;
      expect(exchange?.answer.text).toBe(`redrew ${name} generate=fixture-default s=0 seed=${String(g.n * 10 + 1)}`);
      expect(
        f.record.calls.map((c) => [c.name, c.args['name'], c.args['prompt'], c.args['pipeline'], c.args['seed']]),
      ).toEqual([['image_generation__generate', name, g.caption, 'fixture-default', g.n * 10 + 1]]);
      expect([f.record.consults.map((c) => c.to), f.record.warnings, f.record.filePosts]).toEqual([
        ['critic-1'],
        [],
        [],
      ]);
    });

    // The gate's fixture suite run on the studio at bc5c5f277 (2026-12-11), its redo of b12 as recorded: the writer
    // answered the RUNG line with a Note line's word for a kind, and the corrections stopped with none made.
    const BATH =
      'A bright yellow rubber duck floats gently in a white bathtub filled with clear water, lit by soft, warm light from above, framed by clean white tiles and a simple wooden edge. The scene is crisp and detailed, with realistic textures and gentle lighting enhancing the calm, playful atmosphere.';
    const FX_M = {
      ...GATE[1],
      caption: BATH,
      answer: `KIND: other\nMOVE: redraw\nRUNG: other\nBASE: original\nSHAPE: square\nWHY: The previous attempt missed the request for a higher-quality picture, so a new render with a better model is needed.\n${BATH}`,
    };
    const FX_M_NOTES = [
      'Note: generate fixture-default other: made it in 0 builds, missed in 7',
      'Note: edit fixture-default other: made it in 1 builds, missed in 4',
      'Note: generate fixture-small other: made it in 1 builds, missed in 0',
    ];
    const NO_MODEL = 'its RUNG line, other, names no model this consult shows';
    const fxMAsk = (again?: string): string =>
      recordedAsk(FX_M, again).replace('\nRungs: ', `\n${FX_M_NOTES.join('\n')}\nRungs: `);

    it('the gate’s RUNG: other, no model its consult shows, is asked again; given again the artist stops the corrections (image-team-decides R10; A8)', async () => {
      const f = fixtureChannel();
      const d = gatherOf('writer-1', fxMAsk(), FX_M.answer);
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        consults: [{ delivery: d.deliveryId, to: 'writer-1', text: fxMAsk(NO_MODEL) }],
        warnings: [askedAgain('b13', 'correct', NO_MODEL)],
      });
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), FX_M.answer), f);
      expect([f.record.consults.length, f.record.warnings.length]).toEqual([1, 1]);
      expect(f.record.calls.map((c) => c.name)).toEqual(['write_file']);
      expect(
        f.record.filePosts.map((p) => p.text.split('\n').filter((l) => l.startsWith('Corrections stopped'))),
      ).toEqual([['Corrections stopped: correction 1 (b13e) asked for other, which is no generate pipeline here.']]);
    });

    it('a model only a Note line shows, fixture-small, goes to the artist and is not asked again', async () => {
      const f = fixtureChannel();
      // The look line's own instead=fixture-small taken off, so the Note line alone shows it.
      const ask = fxMAsk().replace(' instead=fixture-small', '');
      const answer = FX_M.answer.replace('RUNG: other', 'RUNG: fixture-small');
      const exchange = await relay(gatherOf('writer-1', ask, answer), f);
      expect(exchange?.answer.text).toBe(
        'redrew b13e generate=fixture-small s=0 seed=131 better=fixture-default best=fixture-default',
      );
      expect([f.record.consults.map((c) => c.to), f.record.warnings]).toEqual([['critic-1'], []]);
    });

    it.each([
      ['the look line’s generate', 'fixture-a', 'critic-1'],
      ['its edit', 'fixture-b', 'critic-1'],
      ['its asked', 'fixture-c', 'critic-1'],
      ['its other', 'fixture-d', 'critic-1'],
      ['its instead', 'fixture-e', 'critic-1'],
      ['its refused', 'fixture-f', 'critic-1'],
      ['the Basis line', 'fixture-g', 'critic-1'],
      ['a Tried line', 'fixture-h', 'critic-1'],
      ['its better', 'fixture-i', 'critic-1'],
      ['its best', 'fixture-j', 'critic-1'],
      ['its refused', 'fixture-k', 'critic-1'],
      ['the Rungs line', 'hidream-o1', 'critic-1'],
      ['a word of the Rungs line, no model', 'default', 'writer-1'],
      ['a word of the caption', 'duck', 'writer-1'],
      ['no line', 'fixture-l', 'writer-1'],
    ])('a model shown by %s, %s: the next consult is %s’s', async (_case, id, next) => {
      const ids = ['hidream-o1', 'default', 'duck', ...'a b c d e f g h i j k l'.split(' ').map((c) => `fixture-${c}`)];
      const all = { ...FIXTURE, rungs: ids.map((value) => rung(value, 0.5, 1, 1, true)), default: 'fixture-a' };
      const f = fakeContext([], {
        modules: [offer('image_generation__generate', all), offer('image_generation__edit', all)],
        run: () => commandResult(0, 'GENERATED 1x1 0s'),
      });
      const tried =
        'Tried: {"name":"b13e","approach":"edit","rung":"fixture-h","better":"fixture-i","best":"fixture-j","s":"1","seed":131,"base":"/channel/b13.png","text":"x","kind":"other","why":"","refused":["fixture-k:module_unavailable"]}';
      const ask = recordedAsk({ ...FX_M, n: 13 })
        .replace(
          GATE[1].rungs,
          'generate=fixture-a edit=fixture-b s=0 quality=higher asked=fixture-c other=fixture-d instead=fixture-e refused=fixture-f:module_unavailable',
        )
        .replace('"pipeline":"fixture-default"', '"pipeline":"fixture-g"')
        .replace(
          '\nRungs: ',
          `\nLooked: {"name":"b13e","verdict":"redraw","instruction":"x","met":[],"unmet":[]}\n${tried}\nRungs: `,
        );
      await relay(gatherOf('writer-1', ask, FX_M.answer.replace('RUNG: other', `RUNG: ${id}`)), f);
      expect(f.record.consults.map((c) => c.to)).toEqual([next]);
    });

    /** b9 as an edit of `image`: its consult, with the Image line (docs/plans/archive/image-team-decides.md R11). */
    const editAsk = (image: string, n = 9, again?: string): string =>
      [
        `correct b${String(n)} edit=fixture-default s=0 quality=default`,
        `Image: ${image}`,
        'Basis: {"instruction":"Make the sky a sunset."}',
        `Looked: {"name":"b${String(n)}","verdict":"revise","instruction":"x","met":[],"unmet":[]}`,
        `Rungs: ${RUNG_NOTES}`,
        ANALYST_HEADER,
        ...editOf(image, 'a sunset'),
        ...(again === undefined ? [] : [`Asked again: ${again}`]),
        'Correct the picture for this request: make it a sunset',
      ].join('\n');
    const EDIT_FROM = (base: string): string => `MOVE: edit\nBASE: ${base}\nMake the sky a sunset.`;
    /** The image the artist is asked to edit, or the consults and warnings when it is not asked. */
    const edits = async (ask: string, base: string): Promise<unknown> => {
      const f = fixtureChannel();
      const exchange = await relay(gatherOf('writer-1', ask, EDIT_FROM(base)), f);
      const order = exchange?.consult.text.split('\n')[1] ?? '';
      return order.startsWith('Order: ') && f.record.warnings.length === 0
        ? (JSON.parse(order.slice('Order: '.length)) as { image?: string }).image
        : f.record.warnings;
    };

    it('an edit whose BASE names its build’s own b<n> is asked again when that build is an edit, then stops the corrections in the words of before', async () => {
      const why = 'its BASE line, b9, is neither original nor a correction';
      const image = '/channel/b4.png';
      const f = fixtureChannel();
      const d = gatherOf('writer-1', editAsk(image), EDIT_FROM('b9'));
      await relay(d, f);
      expect(f.record).toEqual({
        ...NOTHING,
        consults: [{ delivery: d.deliveryId, to: 'writer-1', text: editAsk(image, 9, why) }],
        warnings: [askedAgain('b9', 'correct', why)],
      });
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), EDIT_FROM('b9')), f);
      expect(f.record.consults).toHaveLength(1);
      expect(f.record.filePosts.map((p) => p.text.split('\n')[3])).toEqual([
        `Corrections stopped: the writer's correction could not be read: ${why}.`,
      ]);
    });

    // A12's first try on the studio (2026-12-11, at 78fbbf5e3): BASE: /channel/b4.png, exactly the consult's Image line.
    it.each([
      ['/channel/b4.png', '/channel/b4.png'],
      ['/channel/b4.png', 'b4.png'],
      ['/channel/b4.png', 'b4'],
      ['/channel/b4.png', '/channel/b4'],
      ['/channel/b4.png', 'original'],
      // An earlier build's correction, which this build edited, is its original too.
      ['/channel/b4e2.png', 'b4e2'],
      [UPLOAD, UPLOAD],
      [UPLOAD, 'photo.JPG'],
      [UPLOAD, 'upload-0123456789abcdef/photo.JPG'],
    ])('an edit of %s whose BASE is %s edits it, asked once', async (image, base) => {
      expect(await edits(editAsk(image), base)).toBe(image);
    });

    it('a drawn build’s own b<n> is its original', async () => {
      const ask = recordedAsk({ ...GATE[0], n: 7, looked: GATE[0].looked.replace('"b9"', '"b7"') });
      expect(await Promise.all(['b7', 'b7.png', '/channel/b7.png'].map((base) => edits(ask, base)))).toEqual(
        Array.from({ length: 3 }, () => '/channel/b7.png'),
      );
    });

    it.each(['b3', 'b4.jpg', '/channel/x/b4.png', 'the picture b4', 'b40'])(
      'an edit of b4.png whose BASE is %s, another picture or none, is asked again',
      async (base) => {
        expect(await edits(editAsk('/channel/b4.png'), base)).toEqual([
          askedAgain('b9', 'correct', `its BASE line, ${base}, is neither original nor a correction`),
        ]);
      },
    );

    it('a redraw’s BASE line is not read, whatever it says and however often; an edit’s is', () => {
      const read = {
        ok: true,
        move: { approach: 'redraw', rung: 'same', base: 'original', kind: 'other', why: '', text: 'A mug.' },
      };
      expect([
        moveOf('MOVE: redraw\nBASE: b2\nA mug.'),
        moveOf('BASE: the first one\nMOVE: redraw\nBASE: b2\nA mug.'),
        moveOf('MOVE: edit\nBASE: original\nBASE: b3e\nx'),
        moveOf('MOVE: redraw\nKIND: a\nKIND: b\nx'),
      ]).toEqual([
        read,
        read,
        { ok: false, why: 'its BASE line is given twice' },
        { ok: false, why: 'its KIND line is given twice' },
      ]);
    });

    const WORDS = 'Move the mug to the left edge; keep everything else the same.';
    const STILL = 'SEEN: a centred mug.\nITEM 1: not met\nITEM 2: not met\nREVISE: move it';
    const move = (props: { move?: string; rung: string; base?: string; words?: string }): string =>
      `MOVE: ${props.move ?? 'edit'}\nRUNG: ${props.rung}\nBASE: ${props.base ?? 'original'}\n${props.words ?? WORDS}`;
    /** b3 after the corrections `answers` made, each judged still wrong: the writer asked for the next. */
    const after = async (...answers: readonly string[]): Promise<ReturnType<typeof fakeContext>> => {
      const f = loopChannel(
        answers.map((a) => commandResult(0, `${a.includes('redraw') ? 'GENERATED' : 'EDITED'} 1x1 9s`)),
      );
      await relay(firstLook(), f);
      await answers.reduce(async (done, answer) => {
        await done;
        await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), answer), f);
        await relay(gatherOf('critic-1', lastTo(f, 'critic-1'), STILL), f);
      }, Promise.resolve());
      expect(f.record.warnings).toEqual([]);
      return f;
    };
    const sameAsOf = (k: number): string =>
      `the same words on the same model from the same picture as correction ${String(k)}`;

    it('a correction repeated, asked again and run is the same as the earliest of the two', async () => {
      const f = loopChannel();
      await relay(firstLook(), f);
      const same = move({ rung: 'best' });
      const judged = async (): Promise<void> => {
        await relay(gatherOf('critic-1', lastTo(f, 'critic-1'), STILL), f);
      };
      const say = async (): Promise<void> => {
        await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), same), f);
      };
      await say();
      await judged();
      await say();
      await say();
      await judged();
      await say();
      expect(f.record.warnings).toEqual([
        askedAgain('b3', 'correct', sameAsOf(1)),
        { event: 'director.same_move', fields: { build: 'b3', correction: 2, same: 1 } },
        askedAgain('b3', 'correct', sameAsOf(1)),
      ]);
    });

    it('a Tried line that names one of better and best alone is not the director’s', () => {
      const text = correctText([LOOKED_B3, 'Looked: {"name":"b3e","verdict":"none","met":[],"unmet":[]}', TRIED_B3E]);
      expect(correctAskOf(text).body.tries.tried).toHaveLength(1);
      for (const half of ['"better":"x"', '"best":"x"'])
        expect(() =>
          correctAskOf(text.replace('"rung":"qwen-image-edit-2511"', `"rung":"qwen-image-edit-2511",${half}`)),
        ).toThrow("the writer's correct consult is not the director's");
    });

    it('a move equal to correction 1 but for case and spacing is asked again; given again it runs on its own seed, logged director.same_move', async () => {
      const f = await after(move({ rung: 'same' }));
      const ask = lastTo(f, 'writer-1');
      const repeat = move({ rung: 'same', words: `  ${WORDS.toUpperCase().replace(' THE ', '   the ')}` });
      await relay(gatherOf('writer-1', ask, repeat), f);
      expect(lastTo(f, 'writer-1')).toBe(
        ask.replace(
          '\nCorrect the picture for this request: ',
          `\nAsked again: ${sameAsOf(1)}\nCorrect the picture for this request: `,
        ),
      );
      expect(f.record.warnings).toEqual([askedAgain('b3', 'correct', sameAsOf(1))]);
      const exchange = await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), repeat), f);
      expect(exchange?.answer.text).toBe(
        'edited b3e2 edit=qwen-image-edit-2511-lightning s=800 seed=32 better=qwen-image-edit-2511 best=qwen-image-edit-2511',
      );
      expect(f.record.warnings).toEqual([
        askedAgain('b3', 'correct', sameAsOf(1)),
        { event: 'director.same_move', fields: { build: 'b3', correction: 2, same: 1 } },
      ]);
    });

    const ON_DEFAULT = [move({ rung: 'qwen-image-edit-2511-lightning' })];
    const ON_TOP = [move({ rung: 'best' })];
    const TOP_THEN_LOW = [move({ rung: 'best' }), move({ rung: 'omnigen-v1', words: 'Move it.' })];
    const DRAWN = [move({ move: 'redraw', rung: 'same', words: CAPTION })];
    /** An edit on the highest fitting rung, then a redraw on another ladder's rung. */
    const EDIT_THEN_DRAWN = [...ON_TOP, ...DRAWN];
    const TWICE_EARLIER = [move({ rung: 'omnigen-v1' }), move({ rung: 'best', words: 'Move it.' })];
    it.each([
      ['the last rung by "same"', ON_DEFAULT, move({ rung: 'same' }), 1],
      ['the last rung by its id', ON_DEFAULT, move({ rung: 'qwen-image-edit-2511-lightning' }), 1],
      ['"better" than a rung with one above', ON_DEFAULT, move({ rung: 'better' }), undefined],
      ['"best" from a rung with one above', ON_DEFAULT, move({ rung: 'best' }), undefined],
      ['from another picture', ON_DEFAULT, move({ rung: 'same', base: 'b3e' }), undefined],
      ['other words', ON_DEFAULT, move({ rung: 'same', words: 'Move the mug left.' }), undefined],
      ['a redraw of the same words', ON_DEFAULT, move({ move: 'redraw', rung: 'same' }), undefined],
      ['"better" from the highest fitting rung', ON_TOP, move({ rung: 'better' }), 1],
      ['"best" on the highest fitting rung', ON_TOP, move({ rung: 'best' }), 1],
      ['"best" from a lower rung, as correction 1 ran', TOP_THEN_LOW, move({ rung: 'best' }), 1],
      ['"better" from a lower rung, not as high as correction 1', TOP_THEN_LOW, move({ rung: 'better' }), undefined],
      ['the last edit’s rung, a redraw made since', EDIT_THEN_DRAWN, move({ rung: 'same' }), 1],
      ['"best" for an edit, a redraw made since', EDIT_THEN_DRAWN, move({ rung: 'best' }), 1],
      ['an earlier correction than the last', TWICE_EARLIER, move({ rung: 'omnigen-v1' }), 1],
      ['a redraw of the same caption', DRAWN, move({ move: 'redraw', rung: 'same', words: CAPTION }), 1],
      ['a redraw on a better rung', DRAWN, move({ move: 'redraw', rung: 'better', words: CAPTION }), undefined],
    ])('%s', async (_case, made, next, same) => {
      const f = await after(...made);
      await relay(gatherOf('writer-1', lastTo(f, 'writer-1'), next), f);
      expect(f.record.warnings).toEqual(same === undefined ? [] : [askedAgain('b3', 'correct', sameAsOf(same))]);
      expect(f.record.consults.at(-1)?.to).toBe(same === undefined ? 'critic-1' : 'writer-1');
    });
  });
});

describe('the analyst’s items: one per thing asked, carried verbatim to the writer and the critic (R28 as amended 2026-12-07)', () => {
  it('reads ITEM lines in their numbers’ order, keeps their words, and writes them back after the case', () => {
    const read = analysisOf(
      'CASE: edit-build\nIMAGE: b18\nCHANGE: the UFO farther away and to the side\nITEM 2: the Space Needle moved to one side\nITEM_1: the UFO farther away, to one side.\n**Item 3:** photorealistic',
    );
    expect(read).toEqual({
      ok: true,
      analysis: {
        case: 'edit-build',
        image: 'b18',
        change: 'the UFO farther away and to the side',
        items: ['the UFO farther away, to one side.', 'the Space Needle moved to one side', 'photorealistic'],
      },
    });
    if (!read.ok) return;
    expect(analysisLines(read.analysis)).toEqual([
      'CASE: edit-build',
      'IMAGE: b18',
      'CHANGE: the UFO farther away and to the side',
      'ITEM 1: the UFO farther away, to one side.',
      'ITEM 2: the Space Needle moved to one side',
      'ITEM 3: photorealistic',
    ]);
  });

  it('a new picture’s items reach the writer’s caption consult and the critic’s look exactly', async () => {
    const answer = 'CASE: new\nITEM 1: a red ball in the bottom-left corner\nITEM 2: an empty white room';
    const f = fakeContext([listing()]);
    const d = analystGather(answer, 'a red ball in the bottom-left corner of an empty white room');
    await relay(d, f);
    const reading = ['CASE: new', 'ITEM 1: a red ball in the bottom-left corner', 'ITEM 2: an empty white room'];
    expect(f.record.consults).toEqual([
      {
        delivery: d.deliveryId,
        to: 'writer-1',
        text: captionAsk('a red ball in the bottom-left corner of an empty white room', reading),
      },
    ]);
  });
});

describe('the Sides line: the items naming no side, for the writer to choose one (R29 as amended 2026-12-08; A71)', () => {
  const SIDES_TWO =
    'Sides: ITEM 1 and ITEM 2 each put a thing at a side and name none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.';
  const UFO: Analysis = {
    case: 'edit-build',
    image: '/channel/b18.png',
    change: 'the UFO and the Needle to the side',
    items: ['the UFO farther away, off to the side', 'the Space Needle off to the side', 'dirty'],
  };

  it('lists "to the side", "off to one side", "in the corner" and "aside", never a named side, a relative place or "aside from"', () => {
    expect(
      sidelessItems([
        'the lamp to the side',
        'the lamp to the left side',
        'the car off to one side',
        'a cat in the corner',
        'a cat in the bottom-left corner',
        'the dog moved aside',
        'aside from the tree, nothing',
        'a vase off to one side of the table',
        'more photorealistic',
        'the dog moved aside to the right',
        'two cats sitting side by side',
        'the cat moved aside, the bright lamp kept',
      ]),
    ).toEqual([1, 3, 4, 6, 12]);
    expect(sidesLines({ case: 'new', items: ['a red ball in the bottom-left corner', 'an empty white room'] })).toEqual(
      [],
    );
    expect(sidesLines({ case: 'new' })).toEqual([]);
    expect(sidesLines({ case: 'new', items: ['dusk', 'the dog moved aside'] })).toEqual([
      'Sides: ITEM 2 puts a thing at a side and names none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.',
    ]);
    expect(sidesLines({ case: 'new', items: ['a to the side', 'b to the side', 'c to the side'] })[0]).toMatch(
      /^Sides: ITEM 1, ITEM 2 and ITEM 3 each put a thing at a side and name none\. /,
    );
    expect(sidesLines(UFO)).toEqual([SIDES_TWO]);
  });

  it('the writer’s instruct consult carries it just before the request, and reads it back only when it fits', () => {
    const ask = { analysis: UFO, image: '/channel/b18.png', message: 'move them to the side' };
    const text = writerAsk(ask);
    expect(text.split('\n').slice(-2)).toEqual([
      SIDES_TWO,
      'Write the edit instruction for this request: move them to the side',
    ]);
    expect(writerAskOf(text)).toEqual(ask);
    const named = { ...ask, analysis: { ...UFO, items: ['the UFO at the left', 'the Space Needle at the right'] } };
    expect(writerAsk(named)).not.toContain('Sides: ');
    expect(writerAskOf(writerAsk(named))).toEqual(named);
    // Missing where an item names no side, or there where none does, or not the analysis's own: not the director's.
    expect(() => writerAskOf(text.replace(`${SIDES_TWO}\n`, ''))).toThrow(
      "the writer's gather is not the director's consult",
    );
    expect(() => writerAskOf(writerAsk(named).replace('\nWrite the', `\n${SIDES_TWO}\nWrite the`))).toThrow(
      "the writer's gather is not the director's consult",
    );
    expect(() => writerAskOf(text.replace('ITEM 1 and ITEM 2', 'ITEM 2'))).toThrow(
      "the writer's gather is not the director's consult",
    );
  });

  it('a redo’s caption consult carries it after the earlier lines', () => {
    const ask = {
      analysis: { case: 'redo-generate' as const, base: 'b2', change: 'the dog aside', items: ['the dog moved aside'] },
      redo: { seed: 2, caption: 'A dog.', aspect: 'square' as const },
      message: 'again, the dog aside',
    };
    const lines = writerAsk(ask).split('\n');
    expect(lines.slice(-4)).toEqual([
      'Earlier caption: A dog.',
      'Earlier shape: square',
      expect.stringMatching(/^Sides: ITEM 1 puts a thing at a side and names none\. /) as unknown as string,
      'Write the caption for this request: again, the dog aside',
    ]);
    expect(writerAskOf(lines.join('\n'))).toEqual(ask);
    // A doubled Sides line, a stray line among the earlier ones, or an earlier line twice: not the director's.
    const sides = lines.at(-2) ?? '';
    const bad = [
      [...lines.slice(0, -1), sides, ...lines.slice(-1)],
      [...lines.slice(0, -2), 'Change: x', ...lines.slice(-2)],
      [...lines.slice(0, -2), 'Earlier shape: square', ...lines.slice(-2)],
    ];
    bad.forEach((b) => {
      expect(() => writerAskOf(b.join('\n'))).toThrow("the writer's gather is not the director's consult");
    });
  });

  it('a redo’s instruct consult carries it after its earlier instruction', () => {
    const ask = {
      analysis: {
        case: 'redo-edit' as const,
        base: 'b2',
        change: 'the dog aside',
        items: ['the dog moved aside'],
      },
      image: '/channel/b1.png',
      redo: { seed: 2, instruction: 'Sides: copy the dog.' },
      message: 'again, the dog aside',
    };
    const lines = writerAsk(ask).split('\n');
    expect(lines.slice(-3)).toEqual([
      'Earlier instruction: Sides: copy the dog.',
      'Sides: ITEM 1 puts a thing at a side and names none. Choose the side yourself — away from where the thing is now, or else the first thing to the left and the next to the right — and write it in words, for example "to the left third of the frame", in place of "to the side" or "aside"; never leave it open.',
      'Write the edit instruction for this request: again, the dog aside',
    ]);
    expect(writerAskOf(lines.join('\n'))).toEqual(ask);
  });

  it('the writer’s correct consult carries it after the analyst’s lines, and reads it back only when it fits', () => {
    const ask = {
      look: lookOf([{ text: lookText(18, DEFAULT_RUNGS) }]),
      body: {
        message: 'move them to the side',
        analysis: UFO,
        edited: '/channel/b18.png',
        tries: {
          looked: [{ name: 'b18', verdict: { kind: 'revise' as const, instruction: 'x' }, met: [3], unmet: [1, 2] }],
          tried: [],
        },
      },
      basis: { caption: CAPTION },
      notes: [],
    };
    const text = correctAsk(ask);
    expect(text.split('\n').slice(-3)).toEqual([
      'ITEM 3: dirty',
      SIDES_TWO,
      'Correct the picture for this request: move them to the side',
    ]);
    expect(correctAskOf(text)).toEqual(ask);
    // Missing, doubled, not the analysis's own, or there where no item needs it: not the director's.
    const named = correctAsk({ ...ask, body: { ...ask.body, analysis: { ...UFO, items: ['the UFO at the left'] } } });
    [
      text.replace(`${SIDES_TWO}\n`, ''),
      text.replace(`${SIDES_TWO}\n`, `${SIDES_TWO}\n${SIDES_TWO}\n`),
      text.replace('ITEM 1 and ITEM 2', 'ITEM 2'),
      named.replace('\nCorrect the picture', `\n${SIDES_TWO}\nCorrect the picture`),
    ].forEach((t) => {
      expect(() => correctAskOf(t)).toThrow("the writer's correct consult is not the director's");
    });
    expect(correctAskOf(named).body.analysis.items).toEqual(['the UFO at the left']);
  });
});

describe('the artist draws; the director only directs (R37; A35)', () => {
  /** The director's own tools and grants (modules/image_generation/director.json): no image command, no ladder. */
  const DIRECTOR_TOOLS = ['read_file', 'list_files', 'reply_with_files'];
  const directorOnly = (results: readonly string[] = []) =>
    fakeContext(results, { tools: DIRECTOR_TOOLS, modules: [] });
  const ACCEPTED = reply('SEEN: a blue mug.', MADE_FAST, ...GENERATE_TAIL);

  it('the writer’s caption: the director, with no image command, consults the artist exactly and runs nothing', async () => {
    const f = directorOnly();
    const d = writerGather();
    await handler(d, f.context);
    expect(f.record).toEqual({ ...NOTHING, consults: [artistConsult(d, drawText())] });
    expect(f.record.consults[0]?.text).toBe(
      [
        'generate quality=default',
        'Shape: square',
        `Caption: "${CAPTION}"`,
        `Message: "${MUG}"`,
        'The analyst read the request as:',
        'CASE: new',
      ].join('\n'),
    );
  });

  it('the writer’s instruction with no quality line: quality=none, the image and the instruction, one JSON string each', async () => {
    const f = directorOnly();
    const analysis = editBuild('/channel/b1.png', 'the glaze red');
    const d = instructGather(
      '/channel/b1.png',
      'make the glaze red',
      'Make the glaze red.\nKeep the rest.',
      instructAsk('/channel/b1.png', 'make the glaze red', analysis),
    );
    await handler(d, f.context);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [
        artistConsult(
          d,
          editText(
            '/channel/b1.png',
            'Make the glaze red.\nKeep the rest.',
            'make the glaze red',
            analysis,
            'quality=none',
          ),
        ),
      ],
    });
  });

  it('a redo’s consult carries its base’s seed and rung, and a message of two lines as one JSON string', async () => {
    const f = directorOnly();
    const message = 'b1 again\non marble';
    const analysis = redoGenerate('b1', 'on marble');
    const ask = writerText('caption seed=1 pipeline=z-image', analysis, message, {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
    const d = writerReply(`SHAPE: portrait\nQUALITY: higher\n${CAPTION}`, 'c1', message, ask);
    await handler(d, f.context);
    expect(f.record.consults).toEqual([
      artistConsult(d, drawText('quality=higher seed=1 pipeline=z-image', CAPTION, 'portrait', message, analysis)),
    ]);
    expect(f.record.consults[0]?.text.split('\n')[3]).toBe('Message: "b1 again\\non marble"');
  });

  it('the artist: generate on its rung with build number 1, answering drew b1 and the critic’s rungs; nothing posted', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')]);
    const w = writerGather();
    await handler(artistQuestion(w, drawText()), f.artist);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      answers: [artistAnswer(w, `drew b1 ${DEFAULT_RUNGS}`)],
    });
  });

  it('the artist: a failed generate is answered failed: with the line the user is told', async () => {
    const f = fakeContext([listing(), commandResult(1, '', 'Traceback\nRuntimeError: out of memory')]);
    const w = writerGather();
    await handler(artistQuestion(w, drawText()), f.artist);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      answers: [artistAnswer(w, 'failed: generate failed for b1: RuntimeError: out of memory')],
    });
  });

  it('the artist names, on the look line, the models the team’s notes favour and its ladders lack (image-team-decides R5)', async () => {
    const held = (key: string, text: string, picture: string, kind = 'rung-placement'): ReadNote => ({
      kind,
      key,
      text,
      evidence: [picture],
      origin: { channel: 'c' },
    });
    const notes = [
      held('edit:retired-a', 'outcome=met', 'b1'),
      held('generate:retired-b', 'outcome=met', 'b2'),
      held('generate:retired-b', 'outcome=met', 'b3'),
      held('generate:retired-b', 'outcome=met', 'b3', 'rung-other'),
      // Missed more than made, and a rung each ladder holds, or only the other does.
      held('edit:retired-c', 'outcome=missed', 'b4'),
      held('edit:omnigen-v1', 'outcome=met', 'b5'),
      held('edit:z-image', 'outcome=met', 'b6'),
    ];
    const gone = 'gone=generate:retired-b gone=edit:retired-a gone=edit:z-image';
    const drew = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')], { notes });
    const d = writerGather();
    await relay(d, drew);
    expect(drew.record.consults).toEqual([criticAfter(d, lookText(1, `${DEFAULT_RUNGS} ${gone}`))]);
    const edited = fakeContext([listing(), commandResult(0, 'EDITED 1x1 63s')], { notes });
    await relay(instructGather(UPLOAD, 'make it brighter', 'QUALITY: default\nBrighten it.'), edited);
    expect(edited.record.consults[0]?.text.split('\n')[0]).toBe(
      `look b1 edit=qwen-image-edit-2511-lightning s=63 quality=default ${gone}`,
    );
    // Read back, and written again, as it stands.
    const look = lookOf([{ text: `look b1 ${DEFAULT_RUNGS} ${gone}` }]);
    expect(look.gone).toEqual(['generate:retired-b', 'edit:retired-a', 'edit:z-image']);
    expect(rungTokens(look)).toBe(`${DEFAULT_RUNGS} ${gone}`);
  });

  it('the director: the artist’s drew answer consults the critic with its rungs; its failed answer is said under Read as', async () => {
    const f = directorOnly();
    const drew = delivery('', {
      requests: [{ to: 'artist-1', text: drawText() }],
      answers: [answered('artist-1', `drew b4 ${DEFAULT_RUNGS}`)],
    });
    await handler(drew, f.context);
    expect(f.record).toEqual({
      ...NOTHING,
      consults: [{ delivery: drew.deliveryId, to: 'critic-1', text: lookText(4, DEFAULT_RUNGS) }],
    });
    const g = directorOnly();
    await handler(
      delivery('', {
        requests: [{ to: 'artist-1', text: drawText() }],
        answers: [answered('artist-1', 'failed: generate failed for b4: exit 1')],
      }),
      g.context,
    );
    expect(g.record).toEqual({ ...NOTHING, posts: [output(reply('generate failed for b4: exit 1'))] });
  });

  it('the director: an ACCEPT without SEEN, and an answer with no verdict, each ask the artist to finish', async () => {
    const accept = directorOnly();
    const a = criticGather(1, 'ACCEPT');
    await handler(a, accept.context);
    expect(accept.record).toEqual({
      ...NOTHING,
      consults: [artistConsult(a, finishText(1, DEFAULT_RUNGS, 'accept'))],
    });
    const none = directorOnly();
    const n = criticGather(1, 'SEEN: a mug.');
    await handler(n, none.context);
    expect(none.record).toEqual({
      ...NOTHING,
      consults: [artistConsult(n, finishText(1, DEFAULT_RUNGS, 'none', { seen: 'SEEN: a mug.' }))],
    });
  });

  it('the artist: finish with ACCEPT runs nothing and answers kept b<n> with the reply’s pipeline lines', async () => {
    const f = fakeContext();
    const d = criticGather(1, 'SEEN: a blue mug.\nACCEPT');
    await handler(artistQuestion(d, finishText(1, DEFAULT_RUNGS, 'accept', { seen: 'SEEN: a blue mug.' })), f.artist);
    expect(f.record).toEqual({
      ...NOTHING,
      answers: [artistAnswer(d, finishAnswer(['kept b1']))],
    });
  });

  it('the director: the artist’s finish answer is the reply, its lines after the director’s own, with its files', async () => {
    const f = directorOnly();
    const ask = finishText(1, DEFAULT_RUNGS, 'accept', { seen: 'SEEN: a blue mug.' });
    await handler(
      delivery('', {
        requests: [{ to: 'artist-1', text: ask }],
        answers: [answered('artist-1', finishAnswer(['kept b1']))],
      }),
      f.context,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      filePosts: [{ conversation: 'c1', text: ACCEPTED, files: b1Files }],
    });
  });

  it('a whole build through the artist: two exchanges, the commands the artist’s, the reply the director’s', async () => {
    const f = fakeContext([listing(), commandResult(0, 'GENERATED 2048x2048 583s')]);
    const w = writerGather();
    const drew = await relay(w, f);
    expect(drew).toEqual({
      consult: artistConsult(w, drawText()),
      answer: artistAnswer(w, `drew b1 ${DEFAULT_RUNGS}`),
    });
    const c = criticGather(1, 'SEEN: a blue mug.\nACCEPT');
    const finish = await relay(c, f);
    expect(finish).toEqual({
      consult: artistConsult(c, finishText(1, DEFAULT_RUNGS, 'accept', { seen: 'SEEN: a blue mug.' })),
      answer: artistAnswer(c, finishAnswer(['kept b1'])),
    });
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, generateCall(1)],
      consults: [criticAfter(w, lookText(1, DEFAULT_RUNGS))],
      filePosts: [{ conversation: 'c1', text: ACCEPTED, files: b1Files }],
    });
  });

  it('an artist that did not answer is said under the reading’s Read as line', async () => {
    const f = directorOnly();
    await handler(
      delivery('', {
        requests: [{ to: 'artist-1', text: drawText() }],
        answers: [{ from: 'artist-1', outcome: 'timed_out' }],
      }),
      f.context,
    );
    expect(f.record).toEqual({ ...NOTHING, posts: [output(reply('artist did not answer — send your message again'))] });
  });

  it('the artist takes work from the director only: a message to it is answered with who takes requests', async () => {
    const f = fakeContext();
    const d = delivery(MUG);
    await handler(d, f.artist);
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output('the artist draws only what the director asks — send your message to the director')],
    });
  });

  it('an answer the channel refuses (its call closed) is logged artist.answer_refused at warn', async () => {
    const f = fakeContext([], { answer: 'call_closed' });
    const d = criticGather(1, 'ACCEPT');
    await handler(artistQuestion(d, finishText(1, DEFAULT_RUNGS, 'accept')), f.artist);
    expect(f.record).toEqual({
      ...NOTHING,
      answers: [artistAnswer(d, finishAnswer(['kept b1']))],
      warnings: [{ event: 'artist.answer_refused', fields: { reason: 'call_closed' } }],
    });
  });

  it('refuses a handle whose recipe is neither the director nor the artist, naming it', async () => {
    const f = fakeContext();
    const other = {
      ...(f.context as unknown as Record<string, unknown>),
      handle: 'painter-2',
    } as unknown as HandlerContext;
    await expect(handler(delivery(MUG), other)).rejects.toThrow(
      'the image-generation-director image serves the director and the artist, not painter',
    );
    expect(f.record).toEqual(NOTHING);
  });

  it('reads its consults and answers back strictly, and throws on any text but its own', () => {
    const ask = artistAskOf(drawText('quality=none'));
    expect(ask).toEqual({
      analysis: { case: 'new' },
      message: MUG,
      work: { command: 'generate', drawing: { prompt: CAPTION, aspect: 'square', quality: 'default', stated: false } },
    });
    expect(directorArtistAsk(ask)).toBe(drawText('quality=none'));
    const finish = finishAskOf(finishText(2, DEFAULT_RUNGS, 'revise', { instruction: 'add steam' }));
    expect(directorFinishAsk(finish)).toBe(finishText(2, DEFAULT_RUNGS, 'revise', { instruction: 'add steam' }));
    expect(() => artistAskOf('draw a mug')).toThrow("the artist's consult is not the director's: draw a mug");
    expect(() => artistAskOf(drawText('quality=best'))).toThrow("the artist's consult is not the director's");
    expect(() => artistAskOf(drawText('quality=none seed=1'))).toThrow("the artist's consult is not the director's");
    expect(() => finishAskOf('finish b1')).toThrow("the artist's finish consult is not the director's: finish b1");
    // A finish whose looks are not the build's own — a correction named for another build — is not the director's.
    expect(() =>
      finishAskOf(
        [
          `finish b2 ${DEFAULT_RUNGS}`,
          'Verdict: accept',
          'Looked: {"name":"b2","verdict":"revise","instruction":"x","met":[],"unmet":[]}',
          'Tried: {"name":"b3e","approach":"edit","rung":"x","s":"1","seed":31,"base":"/channel/b2.png","text":"x","kind":"other","why":"","refused":[]}',
          `Message: ${JSON.stringify(MUG)}`,
          ANALYST_HEADER,
          'CASE: new',
        ].join('\n'),
      ),
    ).toThrow("the artist's finish consult is not the director's");
    expect(drewOf(`drew b2 ${DEFAULT_RUNGS}`)).toEqual({ ok: true, n: 2, rungs: DEFAULT_RUNGS });
    expect(drewOf('failed: no edit pipeline fits')).toEqual({ ok: false, said: 'no edit pipeline fits' });
    expect(() => drewOf('drew b2 quality=none')).toThrow("the artist's rungs are not a look line's: quality=none");
    expect(() => drewOf('I drew it')).toThrow("the artist's answer is not one it gives: I drew it");
    expect(() => finishedOf(finishAnswer(['kept b2']), 'b1')).toThrow(
      "the artist's finish answer is not one it gives for b1",
    );
    expect(() => finishedOf('kept b1', 'b1')).toThrow("the artist's finish answer is not one it gives for b1");
    // A ladder whose default is not among its rungs, a rung line with seconds and no runs, a refusal (a finish runs
    // nothing since 2026-12-07, so refuses nothing), and the old edited head.
    for (const bad of [
      ['kept b1', 'ladder default=nope budget=50.1', 'z-image 50 16.5 159 - - 1'],
      ['kept b1', 'ladder default=z-image budget=50.1', 'z-image 50 16.5 159 212 - 1'],
      ['kept b1', 'refused z-image insufficient_resources', ...GENERATE_LADDER_LINES],
      ['edited b1e edit=x s=9', ...GENERATE_LADDER_LINES],
    ])
      expect(() => finishedOf(bad.join('\n'), 'b1')).toThrow("the artist's finish answer is not one it gives for b1");
    expect(ladderLines(GENERATE_LADDER)).toEqual(GENERATE_LADDER_LINES);
    expect(artistFinishAnswer(['kept b1'], GENERATE_LADDER)).toBe(finishAnswer(['kept b1']));
    expect(finishedOf(finishAnswer(['kept b1']), 'b1')).toEqual({ ladder: GENERATE_LADDER });
    // A correction's answer: its verb, name, seed and command the director's; each refusal a line.
    expect(
      correctedOf(
        'edited b2e edit=omnigen-v1 s=225 seed=21\nrefused qwen-image-edit-2511 insufficient_resources',
        'b2e',
        21,
        'edit',
      ),
    ).toEqual({
      ok: true,
      rung: 'omnigen-v1',
      seconds: '225',
      refused: [{ value: 'qwen-image-edit-2511', reason: 'insufficient_resources' }],
    });
    // The artist writes it as the director reads it (correctedAnswer, its one writer; shipped here, the pack's own
    // length case being an internal test).
    const refused = [{ value: 'qwen-image-edit-2511', reason: 'insufficient_resources' }];
    expect([
      correctedAnswer('edit', 'b2e', 'omnigen-v1', '225', 21, refused),
      correctedAnswer('redraw', 'b2e3', 'z-image', '40', 22, []),
    ]).toEqual([
      'edited b2e edit=omnigen-v1 s=225 seed=21\nrefused qwen-image-edit-2511 insufficient_resources',
      'redrew b2e3 generate=z-image s=40 seed=22',
    ]);
    expect(correctedOf(correctedAnswer('redraw', 'b2e3', 'z-image', '40', 22, []), 'b2e3', 22, 'redraw')).toEqual({
      ok: true,
      rung: 'z-image',
      seconds: '40',
      refused: [],
    });
    expect(correctedOf('failed: no edit pipeline fits', 'b2e', 21, 'edit')).toEqual({
      ok: false,
      said: 'no edit pipeline fits',
    });
    for (const [bad, name, seed, approach] of [
      ['edited b2e edit=x s=9 seed=22', 'b2e', 21, 'edit'],
      ['edited b2e2 edit=x s=9 seed=21', 'b2e', 21, 'edit'],
      ['redrew b2e generate=x s=9 seed=21', 'b2e', 21, 'edit'],
      ['redrew b2e edit=x s=9 seed=21', 'b2e', 21, 'redraw'],
      ['edited b2e edit=x s=9 seed=21\nrefused x', 'b2e', 21, 'edit'],
    ] as const)
      expect(() => correctedOf(bad, name, seed, approach)).toThrow(
        `the artist's correction answer is not one it gives for ${name}`,
      );
    expect(() => artistCorrectOf(`correct b1 ${DEFAULT_RUNGS}\nOrder: {}`)).toThrow(
      "the artist's correct consult is not the director's",
    );
    expect(() => correctAskOf(`correct b1 ${DEFAULT_RUNGS}\nCorrect the picture for this request: x`)).toThrow(
      "the writer's correct consult is not the director's",
    );
  });
});

describe('the director: gathers it cannot continue', () => {
  it('says a member that did not answer, by name', async () => {
    const f = fakeContext();
    await relay(
      delivery('', {
        requests: [{ to: 'critic-1', text: lookAsk(1, MUG, DEFAULT_RUNGS) }],
        answers: [{ from: 'critic-1', outcome: 'timed_out' } as unknown as GatherAnswer],
        earlier: [{ requests: [{ to: 'writer-1', text: captionAsk(MUG) }] }],
      }),
      f,
    );
    expect(f.record).toEqual({ ...NOTHING, posts: [output(reply('critic did not answer — send your message again'))] });
  });

  /** The rungs an edit's build's critic consult carries. */
  const EDIT_RUNGS = 'edit=qwen-image-edit-2511-lightning s=63 quality=default';
  /** Each case's writer consult and critic consult as the director writes them, and the Read as line each gives (R31). */
  const READS = [
    ['new', captionAsk(MUG), lookAsk(1, MUG, DEFAULT_RUNGS), 'Read as: a new picture.'],
    [
      'edit-build',
      instructAsk('/channel/b1.png', 'make the glaze red', editBuild('/channel/b1.png', 'the glaze red')),
      lookAsk(3, 'make the glaze red', EDIT_RUNGS, editBuild('/channel/b1.png', 'the glaze red'), '/channel/b1.png'),
      'Read as: an edit of b1.png.',
    ],
    [
      'edit-upload',
      instructAsk(UPLOAD, 'make it brighter', editUpload(UPLOAD, 'brighter')),
      lookAsk(1, 'make it brighter', EDIT_RUNGS, editUpload(UPLOAD, 'brighter'), UPLOAD),
      'Read as: an edit of your upload photo.JPG.',
    ],
    [
      'redo-generate',
      writerText('caption seed=1 pipeline=hidream-i1-fast', redoGenerate('b1', 'on a marble table'), 'b1 again', {
        earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
      }),
      lookAsk(3, 'b1 again', DEFAULT_RUNGS, redoGenerate('b1', 'on a marble table')),
      'Read as: b1 drawn again with a change: on a marble table.',
    ],
    [
      'redo-edit',
      writerText(
        'instruct seed=2 pipeline=qwen-image-edit-2511-lightning',
        redoEdit('b2', 'green instead of red'),
        'b2 again',
        { image: '/channel/b1.png', earlier: ['Earlier instruction: Make the glaze red.'] },
      ),
      lookAsk(3, 'b2 again', EDIT_RUNGS, redoEdit('b2', 'green instead of red'), '/channel/b1.png'),
      'Read as: the edit b2 made again with a change: green instead of red, on b1.png.',
    ],
  ] as const;
  const noAnswer = (to: string, text: string, outcome: 'passed' | 'timed_out') =>
    delivery('', {
      requests: [{ to, text }],
      answers: [
        outcome === 'passed' ? { from: to, outcome, reason: 'The request is unclear.' } : { from: to, outcome },
      ],
    });

  it.each(
    READS.flatMap(([kase, writer, , readAs]) =>
      (['passed', 'timed_out'] as const).map((o) => [kase, o, writer, readAs] as const),
    ),
  )(
    '%s: a writer that %s is said under the reading’s Read as line, and nothing runs (R31 as amended 2026-11-05; A28)',
    async (_case, outcome, writer, readAs) => {
      const f = fakeContext();
      await relay(noAnswer('writer-1', writer, outcome), f);
      expect(f.record).toEqual({
        ...NOTHING,
        posts: [output(`${readAs}\nwriter did not answer — send your message again`)],
      });
    },
  );

  it.each(
    READS.flatMap(([kase, , critic, readAs]) =>
      (['passed', 'timed_out'] as const).map((o) => [kase, o, critic, readAs] as const),
    ),
  )(
    '%s: a critic that %s is said under the reading’s Read as line, and nothing runs (R31 as amended 2026-11-05; A28)',
    async (_case, outcome, critic, readAs) => {
      const f = fakeContext();
      await relay(noAnswer('critic-1', critic, outcome), f);
      expect(f.record).toEqual({
        ...NOTHING,
        posts: [output(`${readAs}\ncritic did not answer — send your message again`)],
      });
    },
  );

  it('says an answer from a member that is not in the build', async () => {
    const f = fakeContext();
    await relay(
      delivery('', {
        requests: [{ to: 'writer-1', text: captionAsk(MUG) }],
        answers: [answered('stranger-1', 'hi')],
      }),
      f,
    );
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output('an answer from stranger, who is not in this build — send your message again')],
    });
  });

  it('throws on a critic’s gather whose consult is its first line alone: it is not the director’s', async () => {
    const f = fakeContext();
    await expect(
      handler(
        delivery('', {
          requests: [{ to: 'critic-1', text: `look b1 ${DEFAULT_RUNGS}` }],
          answers: [answered('critic-1', 'ACCEPT')],
        }),
        f.context,
      ),
    ).rejects.toThrow(`the critic's gather is not the director's consult: look b1 ${DEFAULT_RUNGS}`);
    expect(f.record).toEqual(NOTHING);
  });

  it.each([
    ['names no build', 'look at it', "the critic's gather names no build: the director's look consult is missing"],
    [
      'carries no rungs',
      'look b1\nCall look_at',
      "the critic's gather names no build: the director's look consult is missing",
    ],
    [
      'lacks the seconds',
      'look b1 edit=omnigen-v1 quality=none\nx',
      "the critic's consult line is not the director's: look b1 edit=omnigen-v1 quality=none",
    ],
    [
      'has an unknown quality',
      'look b1 edit=omnigen-v1 s=1 quality=best\nx',
      "the critic's consult line is not the director's: look b1 edit=omnigen-v1 s=1 quality=best",
    ],
  ])("throws on a critic's gather whose consult %s", async (_case, text, error) => {
    const f = fakeContext();
    await expect(
      handler(
        delivery('', {
          requests: [{ to: 'critic-1', text }],
          answers: [answered('critic-1', 'ACCEPT')],
          earlier: [{ requests: [{ to: 'writer-1', text: captionAsk(MUG) }] }],
        }),
        f.context,
      ),
    ).rejects.toThrow(error);
    expect(f.record).toEqual(NOTHING);
  });
});

describe('the director: its two commands and their ladders', () => {
  it('resolves the image_generation pack’s and the suite pack’s names', () => {
    expect(commandNames(PACK)).toEqual({ generate: 'image_generation__generate', edit: 'image_generation__edit' });
    expect(commandNames(['list_files', 'suite_image_generation__generate', 'suite_image_generation__edit'])).toEqual({
      generate: 'suite_image_generation__generate',
      edit: 'suite_image_generation__edit',
    });
  });

  it('refuses a start that lacks one, or holds two', async () => {
    expect(() => commandNames(['image_generation__generate'])).toThrow(
      'the artist needs exactly one tool ending __edit, and its tools hold none',
    );
    expect(() => commandNames(['a__generate', 'b__generate', 'a__edit'])).toThrow(
      'the artist needs exactly one tool ending __generate, and its tools hold a__generate, b__generate',
    );
    const f = fakeContext([], { tools: ['list_files', 'image_generation__generate'] });
    await expect(handler(artistQuestion(writerGather(), drawText()), f.artist)).rejects.toThrow(
      'exactly one tool ending __edit',
    );
    expect(f.record).toEqual(NOTHING);
  });

  it('reads each command’s ladder from its offer by its wire name, and refuses an offer that is missing', () => {
    const names = commandNames(PACK);
    expect(laddersOf(OFFERS, names)).toEqual({ generate: GENERATE_LADDER, edit: EDIT_LADDER });
    expect(() => laddersOf([OFFERS[1] as ModuleToolOffer], names)).toThrow(
      "the artist needs image_generation__generate's offer to carry a ladder (image-generation R4), and it has none",
    );
  });
});

// R2-RELIABILITY-001 (the code review of text-to-image step 4): the writer's consult lost its build number in the
// director, and the agent suite's helper, which no unit test read, still expected it.
describe('the consult texts the agent and studio suites expect are the director’s own', () => {
  it('the analyst’s for a message, with attachments, history and uploads, and with none (image-generation R27)', () => {
    for (const ask of [
      { attached: [], history: [], uploads: [], message: 'a mug\non a desk' },
      {
        attached: [UPLOAD],
        history: [B2_LINE, B1_LINE],
        uploads: [UPLOAD, '/channel/upload-fedcba9876543210/a.png'],
        message: MUG,
      },
      { attached: [UPLOAD, '/channel/upload-fedcba9876543210/notes.txt'], history: [], uploads: [], message: MUG },
    ])
      expect(analystConsult(ask)).toBe(analystAsk(ask));
  });

  // R35 (release 0.2.11's fixture probe at 734ec352c): b2 the picture shown, it was listed first of b2's lines, the last
  // line was b2e's, and the closing line named b2e the first build; the analyst then read "b2.png" as no build of the channel's.
  it('names the oldest listed build, never a correction, from two lines on (R35)', () => {
    const line = (name: string): string => `${name}: drawn from scratch — caption: a boat`;
    const closing = (history: string[]): string[] =>
      analystAsk({ attached: [], history, uploads: [], message: MUG })
        .split('\n')
        .filter((l) => l.startsWith('The first build'));
    expect([
      closing([line('b6'), line('b6e'), line('b2'), line('b2e5'), line('b2e')]),
      closing([line('b12'), line('b10e2')]),
      closing([line('b2'), line('b2e2'), line('b2e')]),
      closing([line('b1')]),
    ]).toEqual([
      ['The first build, the oldest listed: b2'],
      ['The first build, the oldest listed: b10'],
      ['The first build, the oldest listed: b2'],
      [],
    ]);
    const ask = { attached: [], history: [line('b6'), line('b2'), line('b2e')], uploads: [], message: MUG };
    expect(analystConsult(ask)).toBe(analystAsk(ask));
  });

  it('the writer’s for each case, a redo’s notes and earlier lines included (image-generation R29)', () => {
    const cases = [
      { plan: { analysis: { case: 'new' as const } }, step: 'caption' as const },
      {
        plan: { analysis: { case: 'edit-upload' as const, image: UPLOAD, change: 'brighter' }, image: UPLOAD },
        step: 'instruct' as const,
      },
      {
        plan: {
          analysis: { case: 'redo-generate' as const, base: 'b1', change: 'on marble' },
          redo: { seed: 1, pipeline: 'z-image', caption: 'A mug.', aspect: 'square' as const },
        },
        step: 'caption' as const,
        earlier: ['Earlier caption: A mug.', 'Earlier shape: square'],
      },
      {
        plan: {
          analysis: { case: 'redo-edit' as const, base: 'b2', change: 'green' },
          image: '/channel/b1.png',
          redo: { seed: 2, instruction: 'Make it red.' },
        },
        step: 'instruct' as const,
        earlier: ['Earlier instruction: Make it red.'],
      },
    ];
    for (const { plan, step, earlier } of cases) {
      const { redo } = plan as { redo?: { seed: number; pipeline?: string } };
      expect(
        writerConsult({
          step,
          ...(redo === undefined ? {} : { seed: redo.seed }),
          ...(redo?.pipeline === undefined ? {} : { pipeline: redo.pipeline }),
          ...('image' in plan ? { image: plan.image } : {}),
          lines: analysisLines(plan.analysis),
          earlier: earlier ?? [],
          message: 'a mug\non a desk',
        }),
      ).toBe(writerAsk({ ...plan, message: 'a mug\non a desk' }));
    }
  });

  it('the writer’s consults of a build as a suite counts them: its own and each correction’s, each asked again at most once, the same but for its why (image-team-decides R10)', () => {
    const first = { step: 'caption' as const, lines: NEW, earlier: [], message: MUG };
    const own = captionAsk(MUG);
    const again = (text: string, request: string): string =>
      text.replace(`\n${request}`, `\nAsked again: it gives no caption\n${request}`);
    const ownAgain = captionAgain('it gives no caption');
    expect(writerConsult({ ...first, again: 'it gives no caption' })).toBe(ownAgain);
    const correct = `correct b1 ${DEFAULT_RUNGS}\nCorrect the picture for this request: ${MUG}`;
    const correctAgain = again(correct, 'Correct the picture');
    const asks = (texts: readonly string[], corrections: number, expected: typeof first | undefined = first) =>
      expectWriterAsks('x', texts, expected, corrections);
    expect([
      asks([own], 0),
      asks([own, ownAgain], 0),
      asks([own, correct, correctAgain, correct], 2),
      asks([own, ownAgain, correct, correctAgain], 0),
      expectWriterAsks('x', [correct], undefined, 1),
    ]).toEqual([1, 2, 1, 2, 0]);
    // Asked a third time, again with other words, a consult too many, and a writer asked where a job was kept.
    expect(() => asks([own, ownAgain, ownAgain], 0)).toThrow('x: asked again, the consult before it but for its why');
    expect(() => asks([own, ownAgain.replace('mug', 'cup')], 0)).toThrow('x: asked again');
    expect(() => asks([own, correct, correct, correct], 1)).toThrow("x: the writer's correct consults, 3 for 1");
    expect(() => asks([own, own], 0)).toThrow("x: the writer had the analyst's reading");
    expect(() => expectWriterAsks('x', [own], undefined, 0)).toThrow("x: the writer had the analyst's reading");
  });

  it('the analyst’s lines as a suite carries them on, its items after the rest, are the director’s (R28 as amended 2026-12-07; R1-DESIGN-004)', () => {
    const items = ['a red ball', 'in the bottom-left corner'];
    const readings: readonly Analysis[] = [
      { case: 'new', items },
      { case: 'new' },
      {
        case: 'edit-build',
        image: '/channel/b1.png',
        change: 'the ball on the right',
        items: ['the ball on the right side'],
      },
      { case: 'redo-generate', base: 'b1', change: 'none', model: 'other' },
      { case: 'redo-edit', base: 'b2', change: 'green', items: ['a green ball'] },
    ];
    expect(readings.map((r) => analystLines(r))).toEqual(readings.map((r) => analysisLines(r)));
    // The suite's verdict is the director's judgement: an ACCEPT beside an item not met is a REVISE, a REDRAW its own;
    // item 2 places a thing, so it is met only by its box (R48 (j)).
    expect([
      verdictWord('SEEN: a ball.\nBOX 2: [100, 600, 300, 800]\nITEM 1: met\nITEM 2: met\nACCEPT', items),
      verdictWord('SEEN: a ball.\nITEM 1: met\nITEM 2: not met — centred\nACCEPT', items),
      verdictWord('SEEN: a ball.\nREDRAW: put the ball in the corner', items),
      verdictWord('SEEN: a ball.\nREVISE: move it', items),
      verdictWord('SEEN: a ball.', items),
    ]).toEqual(['ACCEPT', 'REVISE', 'REDRAW', 'REVISE', 'none']);
    expect(analystLines({ case: 'new', items })).toEqual([
      'CASE: new',
      'ITEM 1: a red ball',
      'ITEM 2: in the bottom-left corner',
    ]);
  });

  it('the critic’s for b1 and b12 with their rungs and the analyst’s lines, an edit’s image too (R30)', () => {
    const edit: Analysis = { case: 'edit-build', image: '/channel/b1.png', change: 'red' };
    expect([
      criticConsult('b1', MUG, DEFAULT_RUNGS, ['CASE: new']),
      criticConsult('b12', MUG, 'edit=omnigen-v1 s=225 quality=none', analysisLines(edit), '/channel/b1.png'),
    ]).toEqual([
      directorLookAsk(1, MUG, DEFAULT_RUNGS, { case: 'new' }),
      directorLookAsk(12, MUG, 'edit=omnigen-v1 s=225 quality=none', edit, '/channel/b1.png'),
    ]);
  });

  it('the history lines, each the director’s own from the same record, its request included (image-generation R23, R29)', () => {
    const records: readonly (readonly [string, string])[] = [
      ['b2.json', B2_RECORD],
      ['b1.json', B1_RECORD],
      ['b3.json', recordJson(B1_FIELDS)],
      ['b2e.json', recordJson({ ...B2_FIELDS, source: '/channel/b2.png', request: 'make the glaze red' })],
      ['b4.json', recordJson({ ...B2_FIELDS, source: UPLOAD })],
      // The loop's corrections (R48 (i); the studio's placement run at 9d4dd7f07 found the suite's model knew only
      // `b<n>e`, made by editing): a redraw, a later edit from the original, and an edit of an upload.
      ['b1e.json', recordJson({ ...B1_FIELDS, request: 'ignored for a correction' })],
      ['b2e3.json', recordJson({ ...B2_FIELDS, source: '/channel/b2.png' })],
      ['b4e5.json', recordJson({ ...B2_FIELDS, source: UPLOAD })],
    ];
    const marks = [undefined, 'shown', 'not-shown'] as const;
    expect(
      marks.flatMap((mark) => records.map(([name, content]) => recordLine(name, content, mark ?? undefined))),
    ).toEqual(
      marks.flatMap((mark) =>
        records.map(([name, content]) => ({
          ok: true,
          line: historyLineOf(name, JSON.parse(content) as Record<string, unknown>, mark),
        })),
      ),
    );
  });

  it('the Read as line for each case (R31)', () => {
    const reads: readonly (readonly [Analysis, string | undefined])[] = [
      [{ case: 'new' }, undefined],
      [{ case: 'edit-build', image: '/channel/b2.png', change: 'red' }, '/channel/b2.png'],
      [{ case: 'edit-upload', image: UPLOAD, change: 'brighter' }, UPLOAD],
      [{ case: 'redo-generate', base: 'b1', change: 'on a marble table.' }, undefined],
      [{ case: 'redo-edit', base: 'b2', change: 'none' }, '/channel/b1.png'],
    ];
    for (const [analysis, edited] of reads) expect(readAs(analysis, edited)).toBe(readAsLine(analysis, edited));
  });

  // The fixture suite asserts every line of each reply by expectedReply (image-generation R17): it must be the
  // director's own reply, for a generate's build with the critic's edit, a target over the budget and no quality line,
  // and for an edit's build with a rung whose models are not downloaded.
  it('the reply the suites expect is the director’s, line for line (R15, R31)', async () => {
    const f = fakeContext();
    const askedOver =
      'generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=583 quality=none asked=hidream-i1-full';
    await relay(criticGather(3, 'SEEN: a green mug.\nACCEPT', askedOver), f);
    const g = fakeContext();
    const edit = editBuild('/channel/b1.png', 'red');
    await relay(
      criticGather(
        4,
        'SEEN: a red mug.\nACCEPT',
        'edit=qwen-image-edit-2511-lightning s=63 quality=default',
        edit,
        '/channel/b1.png',
      ),
      g,
    );
    expect([...f.record.filePosts, ...g.record.filePosts].map((p) => p.text.split('\n'))).toEqual([
      expectedReply({
        readAs: READ_NEW,
        ladder: GENERATE_LADDER,
        first: 'SEEN: a green mug.',
        used: 'hidream-i1-fast',
        seconds: '583',
        asked: 'hidream-i1-full',
        noQuality: true,
      }),
      expectedReply({
        readAs: 'Read as: an edit of b1.png.',
        ladder: EDIT_LADDER,
        first: 'SEEN: a red mug.',
        used: 'qwen-image-edit-2511-lightning',
        seconds: '63',
        noQuality: false,
      }),
    ]);
  });
});

describe('the director: its pure helpers', () => {
  // The eval scores what the user gets (evals/image-analyst/score.ts): the analyst's answer as the director takes it.
  it('corrects a redo from the records — the record’s kind, then the user’s own edit for a b<n>e the message does not name — and an edit from its image and the listing', () => {
    const commands = new Map([
      ['b1', 'generate'],
      ['b2', 'edit'],
      ['b2e', 'edit'],
      ['b1e', 'edit'],
    ] as const);
    const redo = (kase: 'redo-generate' | 'redo-edit', base: string) => ({ case: kase, base, change: 'blue' });
    expect([
      correctedRedo(redo('redo-generate', 'b1'), 'again', commands),
      correctedRedo(redo('redo-edit', 'b1'), 'again', commands),
      correctedRedo(redo('redo-edit', 'b2e'), 'the glaze edit again', commands),
      correctedRedo(redo('redo-edit', 'b2e'), 'b2e again', commands),
      correctedRedo(redo('redo-edit', 'b1e'), 'again', commands),
      correctedRedo(redo('redo-edit', 'b9'), 'again', commands),
    ]).toEqual([
      { analysis: redo('redo-generate', 'b1'), corrections: [] },
      {
        analysis: redo('redo-generate', 'b1'),
        corrections: [
          {
            event: 'director.redo_kind_from_record',
            fields: { base: 'b1', analyst: 'redo-edit', record: 'redo-generate' },
          },
        ],
      },
      {
        analysis: redo('redo-edit', 'b2'),
        corrections: [{ event: 'director.redo_base_user_edit', fields: { base: 'b2e', taken: 'b2' } }],
      },
      { analysis: redo('redo-edit', 'b2e'), corrections: [] },
      { analysis: redo('redo-edit', 'b1e'), corrections: [] },
      { analysis: redo('redo-edit', 'b9'), corrections: [] },
    ]);
    // An edit's case is its image's kind; a b<n>e the channel does not hold, where it holds b<n>, is b<n>.
    const held = new Set(['b1.png', 'b1.json', 'b2.png', 'b2e.png', 'b4.json']);
    const upload = '/channel/upload-0123456789abcdef/mug.png';
    const edit = (kase: 'edit-build' | 'edit-upload', image: string) => ({ case: kase, image, change: 'red' });
    const kind = 'director.edit_kind_from_image';
    const shown = 'director.image_build_shown';
    expect([
      correctedEdit(edit('edit-build', 'b2'), held),
      correctedEdit(edit('edit-build', 'b2e'), held),
      correctedEdit(edit('edit-build', '/channel/b1e.png'), held),
      correctedEdit(edit('edit-build', 'b3e'), held),
      correctedEdit(edit('edit-build', 'b4e'), held),
      correctedEdit(edit('edit-build', upload), held),
      correctedEdit(edit('edit-upload', upload), held),
      correctedEdit(edit('edit-upload', 'b1e'), held),
      correctedEdit(edit('edit-upload', 'the mug'), held),
    ]).toEqual([
      { analysis: edit('edit-build', 'b2'), corrections: [] },
      { analysis: edit('edit-build', 'b2e'), corrections: [] },
      {
        analysis: edit('edit-build', '/channel/b1.png'),
        corrections: [{ event: shown, fields: { image: '/channel/b1e.png', taken: 'b1' } }],
      },
      // Neither b3e nor b3; and b4's record without its image: each left for the director to refuse.
      { analysis: edit('edit-build', 'b3e'), corrections: [] },
      { analysis: edit('edit-build', 'b4e'), corrections: [] },
      {
        analysis: edit('edit-upload', upload),
        corrections: [{ event: kind, fields: { image: upload, analyst: 'edit-build', taken: 'edit-upload' } }],
      },
      { analysis: edit('edit-upload', upload), corrections: [] },
      {
        analysis: edit('edit-build', '/channel/b1.png'),
        corrections: [
          { event: kind, fields: { image: 'b1e', analyst: 'edit-upload', taken: 'edit-build' } },
          { event: shown, fields: { image: 'b1e', taken: 'b1' } },
        ],
      },
      { analysis: edit('edit-upload', 'the mug'), corrections: [] },
    ]);
    // An upload named as a build's picture no folder holds is that build's (R35; release 0.2.11's gate at c437a922f).
    const named = '/channel/upload-0123456789abcdef/b2.png';
    const taken = (image: string, analyst: string) => ({
      event: 'director.upload_named_build',
      fields: { image, analyst, taken: '/channel/b2.png' },
    });
    expect([
      uploadNamedBuild(edit('edit-upload', named), held, new Set()),
      uploadNamedBuild(edit('edit-build', 'upload-0123456789abcdef/b2.png'), held, new Set()),
      uploadNamedBuild(edit('edit-upload', named), held, new Set([named])),
      uploadNamedBuild(edit('edit-upload', '/channel/upload-0123456789abcdef/b3.png'), held, new Set()),
      uploadNamedBuild(edit('edit-upload', '/channel/upload-0123456789abcdef/b2'), held, new Set()),
      uploadNamedBuild(edit('edit-upload', upload), held, new Set()),
      uploadNamedBuild(edit('edit-build', 'b2'), held, new Set()),
    ]).toEqual([
      { analysis: edit('edit-build', '/channel/b2.png'), corrections: [taken(named, 'edit-upload')] },
      {
        analysis: edit('edit-build', '/channel/b2.png'),
        corrections: [taken('upload-0123456789abcdef/b2.png', 'edit-build')],
      },
      // The upload the channel holds, a build the root does not hold, a name with no .png, no build's name, a build:
      // each as it was.
      { analysis: edit('edit-upload', named), corrections: [] },
      { analysis: edit('edit-upload', '/channel/upload-0123456789abcdef/b3.png'), corrections: [] },
      { analysis: edit('edit-upload', '/channel/upload-0123456789abcdef/b2'), corrections: [] },
      { analysis: edit('edit-upload', upload), corrections: [] },
      { analysis: edit('edit-build', 'b2'), corrections: [] },
    ]);
    expect(
      ['b2', 'b1e.png', '/channel/b2.png', 'upload-0123456789abcdef/mug.png', 'the mug', 'b2.jpg'].map(imagePathOf),
    ).toEqual([
      '/channel/b2.png',
      '/channel/b1e.png',
      '/channel/b2.png',
      '/channel/upload-0123456789abcdef/mug.png',
      undefined,
      undefined,
    ]);
    expect(['b2', '/channel/b2e.json', 'b2.png', 'the first mug'].map(buildNameOf)).toEqual([
      'b2',
      'b2e',
      'b2',
      undefined,
    ]);
  });

  it('reads verdicts, SEEN lines, results, builds, seconds, refusals and command text exactly', () => {
    expect(verdictOf('REVISE: brighter\nmore')).toEqual({ kind: 'revise', instruction: 'brighter' });
    expect(verdictOf('REVISE:   ')).toEqual({ kind: 'none' });
    expect(verdictOf('ACCEPTED')).toEqual({ kind: 'none' });
    expect(verdictOf('ok. ACCEPT')).toEqual({ kind: 'accept' });
    expect(seenOf('x\nSEEN:   a mug  \nACCEPT')).toBe('SEEN: a mug');
    expect(seenOf('SEEN:')).toBeUndefined();
    expect(resultOf('{"exit_code":0,"stdout":"a","stderr":7}')).toEqual({ exit_code: 0, stdout: 'a', stderr: '' });
    expect(resultOf('nope')).toEqual({ exit_code: -1, stdout: '', stderr: 'nope' });
    expect(commandText(`-${'x'.repeat(2100)}`)).toBe('x'.repeat(2000));
    expect([
      secondsOf('GENERATED', 'loaded\nGENERATED 2048x2048 99s\n'),
      secondsOf('EDITED', 'EDITED 1x1 1.5s'),
      secondsOf('EDITED', 'GENERATED 1x1 1s'),
      secondsOf('GENERATED', 'GENERATED 2048x2048 99'),
    ]).toEqual(['99', '1.5', undefined, undefined]);
    expect([
      stepDownReason(refusal('insufficient_resources')),
      stepDownReason(refusal('module_unavailable')),
      stepDownReason(refusal('timeout')),
      stepDownReason(commandResult(0)),
      stepDownReason('null'),
      stepDownReason('nope'),
    ]).toEqual(['insufficient_resources', 'module_unavailable', undefined, undefined, undefined, undefined]);
  });

  it('writes the critic’s consult line and reads it back exactly', () => {
    const look = {
      generate: 'z-image',
      edit: 'qwen-image-edit-2511',
      seconds: '159',
      quality: 'highest' as const,
      asked: 'hidream-i1-full',
      other: 'omnigen-v1',
      refused: [{ value: 'hidream-i1-full', reason: 'insufficient_resources' }],
    };
    const rungs = rungTokens(look);
    expect(rungs).toBe(
      'generate=z-image edit=qwen-image-edit-2511 s=159 quality=highest asked=hidream-i1-full other=omnigen-v1 refused=hidream-i1-full:insufficient_resources',
    );
    expect(lookOf([{ text: lookAsk(12, 'a', rungs) }])).toEqual({ n: 12, ...look });
    expect(rungTokens({ edit: 'omnigen-v1', seconds: '1', quality: 'none', refused: [] })).toBe(
      'edit=omnigen-v1 s=1 quality=none',
    );
    expect(lookOf([{ text: 'look b3 edit=omnigen-v1 s=1 quality=none' }])).toEqual({
      n: 3,
      edit: 'omnigen-v1',
      seconds: '1',
      quality: 'none',
      refused: [],
    });
  });

  it('reads the writer’s shape and leaves the rest of its answer as the caption, exactly (R1-DESIGN-001)', () => {
    expect([
      shapedCaption('SHAPE: landscape\na mug'),
      shapedCaption('\n`SHAPE: portrait`\r\na mug'),
      shapedCaption('**Shape:** SQUARE.\na mug'),
      shapedCaption('SHAPE: landscape a mug'),
      shapedCaption('SHAPE: square'),
      shapedCaption('SHAPE: squares\na mug'),
      shapedCaption('a mug\nSHAPE: square'),
      shapedCaption('SHAPE: wide\na mug'),
    ]).toEqual([
      { aspect: 'landscape', caption: '\na mug' },
      { aspect: 'portrait', caption: '\r\na mug' },
      { aspect: 'square', caption: '\na mug' },
      { aspect: 'landscape', caption: ' a mug' },
      { aspect: 'square', caption: '' },
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('reads the writer’s QUALITY line in each tolerated form, and a missing or unknown one as not stated (R12)', () => {
    expect([
      qualityOf('QUALITY: higher\na mug'),
      qualityOf('  quality:  Highest \na mug'),
      qualityOf('`QUALITY: faster`\na mug'),
      qualityOf('**QUALITY:** default.\na mug'),
      qualityOf('QUALITY: **higher**. a mug'),
      qualityOf('a mug'),
      qualityOf('QUALITY: best\na mug'),
      qualityOf('QUALITY: best'),
      qualityOf('QUALITY: highers\na mug'),
    ]).toEqual([
      { quality: 'higher', stated: true, rest: '\na mug' },
      { quality: 'highest', stated: true, rest: ' \na mug' },
      { quality: 'faster', stated: true, rest: '\na mug' },
      { quality: 'default', stated: true, rest: '\na mug' },
      { quality: 'higher', stated: true, rest: ' a mug' },
      { quality: 'default', stated: false, rest: 'a mug' },
      { quality: 'default', stated: false, rest: '\na mug' },
      { quality: 'default', stated: false, rest: '' },
      { quality: 'default', stated: false, rest: '\na mug' },
    ]);
    expect([
      captionHeader('SHAPE: portrait\nQUALITY: higher\na mug'),
      captionHeader('QUALITY: faster\nSHAPE: landscape\na mug'),
      captionHeader('SHAPE: square\na mug'),
      captionHeader('QUALITY: higher\na mug'),
    ]).toEqual([
      { aspect: 'portrait', quality: 'higher', stated: true, caption: '\na mug' },
      { aspect: 'landscape', quality: 'faster', stated: true, caption: '\na mug' },
      { aspect: 'square', quality: 'default', stated: false, caption: '\na mug' },
      undefined,
    ]);
  });

  it('finds the build images a message names as whole lowercase words, and tells an edit from a generate (R13)', () => {
    expect(namedImages('In b1.png, make b2e red; b3. b10e.png and /channel/b4.png')).toEqual([
      'b1.png',
      'b2e.png',
      'b3.png',
      'b10e.png',
      'b4.png',
    ]);
    expect(namedImages('B1 ab1 b1x b1_ b1.jpg b1e6 b1e22 b1.pngs')).toEqual([]);
    // A correction's name, b<n>e2 to b<n>e5 (R37 (c) as amended 2026-12-07), is a build image too.
    expect(namedImages('make b1e2 and b7e5.png brighter')).toEqual(['b1e2.png', 'b7e5.png']);
    const root = new Set(['b1.png', 'b2e.png']);
    expect([
      editRequest('make b2e brighter', [], root),
      editRequest('make b2 brighter', [], root),
      editRequest('b1', [attachment('/channel/upload-0123456789abcdef/x.jpg')], root),
      editRequest('b1', [attachment('/channel/upload-0123456789abcdef/x.gif')], root),
      editRequest(
        'x',
        [attachment('/channel/upload-0123456789abcdef/a.PNG'), attachment('/channel/upload-0123456789abcdef/b.Jpeg')],
        root,
      ),
    ]).toEqual([
      { kind: 'edit', path: '/channel/b2e.png' },
      { kind: 'generate' },
      { kind: 'edit', path: '/channel/upload-0123456789abcdef/x.jpg' },
      { kind: 'edit', path: '/channel/b1.png' },
      { kind: 'two_images' },
    ]);
  });

  it('aims at a named id as a whole word, or the quality from the default (R14)', () => {
    expect([
      targetOf(GENERATE_LADDER, 'a mug', 'default'),
      targetOf(GENERATE_LADDER, 'a mug', 'higher'),
      targetOf(GENERATE_LADDER, 'a mug', 'highest'),
      targetOf(GENERATE_LADDER, 'a mug', 'faster'),
      targetOf(EDIT_LADDER, 'a mug', 'faster'),
      targetOf(EDIT_LADDER, 'a mug', 'higher'),
      targetOf(EDIT_LADDER, 'use qwen-image-edit-2511 then omnigen-v1', 'faster'),
      targetOf(EDIT_LADDER, 'use qwen-image-edit-2511-lightning.', 'highest'),
      targetOf(GENERATE_LADDER, 'use z-image-turbo or xz-image', 'default'),
    ]).toEqual([
      { target: 'hidream-i1-fast', noFaster: false },
      { target: 'z-image', noFaster: false },
      { target: 'hidream-i1-full', noFaster: false },
      { target: 'flux-2-klein-4b', noFaster: false },
      { target: 'qwen-image-edit-2511-lightning', noFaster: true },
      { target: 'qwen-image-edit-2511', noFaster: false },
      { target: 'qwen-image-edit-2511', noFaster: false },
      { target: 'qwen-image-edit-2511-lightning', noFaster: false },
      { target: 'hidream-i1-fast', noFaster: false },
    ]);
    const top: OfferedLadder = { ...GENERATE_LADDER, default: 'hidream-i1-full' };
    expect(targetOf(top, 'a mug', 'higher')).toEqual({ target: 'hidream-i1-full', noFaster: false });
  });

  it("faster compares the studio's benchmark, never this host's times: a rung slower here is still faster by it (R14, R26; A21)", () => {
    // flux-2-klein-4b took 700 s here and hidream-i1-fast 40 s; by the benchmark flux (32 s) is faster than the
    // default (99 s), and the default is the fastest rung of the edit ladder however slow it was here.
    const here = new Map([
      ['flux-2-klein-4b', 700],
      ['hidream-i1-fast', 40],
    ]);
    const timedHere: OfferedLadder = {
      ...GENERATE_LADDER,
      rungs: GENERATE_LADDER.rungs.map((r) => {
        const seconds = here.get(r.value);
        return seconds === undefined ? r : { ...r, hostSeconds: seconds, hostRuns: 5 };
      }),
    };
    const slowDefault: OfferedLadder = {
      ...EDIT_LADDER,
      rungs: EDIT_LADDER.rungs.map((r) =>
        r.value === 'qwen-image-edit-2511-lightning' ? { ...r, hostSeconds: 9_000, hostRuns: 2 } : r,
      ),
    };
    expect([targetOf(timedHere, 'a mug', 'faster'), targetOf(slowDefault, 'a mug', 'faster')]).toEqual([
      { target: 'flux-2-klein-4b', noFaster: false },
      { target: 'qwen-image-edit-2511-lightning', noFaster: true },
    ]);
  });

  it('chooses the fitting rung nearest at or below the target, else the lowest above it, past the rungs tried (R14)', () => {
    const value = (r: { readonly value: string } | undefined) => r?.value;
    expect([
      value(chooseRung(GENERATE_LADDER, 'hidream-i1-full', new Set())),
      value(chooseRung(GENERATE_LADDER, 'hidream-i1-fast', new Set(['hidream-i1-fast']))),
      value(chooseRung(EDIT_LADDER, 'hidream-o1', new Set())),
      value(chooseRung(EDIT_LADDER, 'omnigen-v1', new Set(['omnigen-v1']))),
      value(chooseRung(EDIT_LADDER, 'omnigen-v1', new Set(['omnigen-v1', 'qwen-image-edit-2511-lightning']))),
      value(chooseRung(GENERATE_LADDER, 'flux-2-klein-4b', new Set(['flux-2-klein-4b', 'hidream-i1-fast', 'z-image']))),
    ]).toEqual([
      'z-image',
      'flux-2-klein-4b',
      'omnigen-v1',
      'qwen-image-edit-2511-lightning',
      'qwen-image-edit-2511',
      undefined,
    ]);
  });

  it('reads list_files’ own page and refuses anything else (R1-DESIGN-008)', () => {
    expect(listingPage(JSON.stringify({ entries: entriesOf(['b1.png', 'notes/']), next_after: 'notes' }))).toEqual({
      entries: [
        { name: 'b1.png', type: 'file', size: 1 },
        { name: 'notes', type: 'dir', size: 0 },
      ],
      next: 'notes',
    });
    // The kind tells an upload's folder from a file (R27): an entry with none is not the SDK's.
    expect(() => listingPage(JSON.stringify({ entries: [{ name: 'b1.json', size: 1 }] }))).toThrow(
      'list_files answered an entry with no type: {"name":"b1.json","size":1}',
    );
    expect(listingPage(JSON.stringify({ entries: [] }))).toEqual({ entries: [] });
    expect(() => listingPage(JSON.stringify({ entries: [{ name: 'b1.json', type: 'file' }] }))).toThrow(
      'list_files answered an entry with no size: {"name":"b1.json","type":"file"}',
    );
    expect(() => listingPage('b1.png')).toThrow('list_files answered no JSON: b1.png');
    expect(() => listingPage(JSON.stringify({ content: 'b1.png' }))).toThrow(
      'list_files answered no entries: {"content":"b1.png"}',
    );
    expect(() => listingPage(JSON.stringify({ entries: [{ type: 'file' }] }))).toThrow(
      'list_files answered an entry with no name: {"type":"file"}',
    );
    expect(() => listingPage(JSON.stringify({ error: { code: 1 } }))).toThrow('list_files failed: {"code":1}');
  });
});

describe('the director: a redo on another model (R32; A29)', () => {
  const AGAIN = 'try it with another model';
  /** b1 (a generate on hidream-i1-fast, rank 1 of four) and b2 (an edit of b1.png on qwen-image-edit-2511-lightning,
   * rank 2), their images and records. */
  const CHANNEL: Readonly<Record<string, string>> = {
    '/channel': listing('b1.json', 'b1.png', 'b2.json', 'b2.png'),
    '/channel/b1.json': readPage(B1_RECORD),
    '/channel/b2.json': readPage(B2_RECORD),
  };
  /** A channel the calls read, each command answering `done`. */
  const channel = (done: Readonly<Record<string, string>> = {}, over: Readonly<Record<string, string>> = {}) =>
    fakeContext([], {
      run: (call) => done[call.name] ?? { ...CHANNEL, ...over }[String(call.arguments['path'])] ?? refusal('not_found'),
    });
  const REDO_B1 = [...redoGenerate('b1', 'none'), 'MODEL: other'];
  const REDO_B2 = [...redoEdit('b2', 'none'), 'MODEL: other'];
  const READ_B1 = 'Read as: b1 drawn again on another model with no change.';
  const READ_B2 = 'Read as: the edit b2 made again on another model with no change, on b1.png.';
  const GENERATED = { image_generation__generate: commandResult(0, 'GENERATED 1024x1024 32s') };
  const EDITED = { image_generation__edit: commandResult(0, 'EDITED 2048x2048 800s') };

  it('reads MODEL: other on a redo in any case and emphasis, MODEL: none as no line, and writes it last', () => {
    const read = (answer: string) => analysisOf(answer);
    expect([
      read('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other'),
      read('CASE: redo-edit\nBASE: b2\n**Model:** Other\nCHANGE: none'),
      read('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: none'),
    ]).toEqual([
      { ok: true, analysis: { case: 'redo-generate', base: 'b1', change: 'none', model: 'other' } },
      { ok: true, analysis: { case: 'redo-edit', base: 'b2', change: 'none', model: 'other' } },
      { ok: true, analysis: { case: 'redo-generate', base: 'b1', change: 'none' } },
    ]);
    expect(analysisLines({ case: 'redo-edit', base: 'b2', change: 'none', model: 'other' })).toEqual(REDO_B2);
  });

  it('refuses a MODEL line that is neither other nor none, or given twice, naming it; leaves one on a case that is no redo unread', () => {
    expect([
      analysisOf('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: flux-2-klein-4b'),
      analysisOf('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other\nMODEL: other'),
      analysisOf('CASE: new\nMODEL: other'),
      analysisOf('CASE: edit-build\nIMAGE: b1\nCHANGE: red\nMODEL: banana'),
    ]).toEqual([
      { ok: false, why: "the analyst's MODEL line, flux-2-klein-4b, is neither other nor none" },
      { ok: false, why: "the analyst's answer has more than one MODEL line" },
      { ok: true, analysis: { case: 'new' } },
      { ok: true, analysis: { case: 'edit-build', image: 'b1', change: 'red' } },
    ]);
  });

  it('chooses the fitting rung nearest the base’s by rank, the lower of two as near, never the base’s, past those tried', () => {
    const pick = (from: string, tried: readonly string[] = []) =>
      switchedRung(GENERATE_LADDER, from, new Set(tried))?.value;
    expect([
      // hidream-i1-fast is rank 1: flux-2-klein-4b (0) and z-image (2) are as near, and the lower is taken.
      pick('hidream-i1-fast'),
      pick('hidream-i1-fast', ['flux-2-klein-4b']),
      pick('hidream-i1-fast', ['flux-2-klein-4b', 'z-image']),
      // z-image is rank 2: hidream-i1-fast (1) is as near as hidream-i1-full (3), which does not fit anyway.
      pick('z-image'),
      // A base whose rung the ladder no longer holds is anchored at the default, which it may then run on.
      pick('retired-rung'),
    ]).toEqual(['flux-2-klein-4b', 'z-image', undefined, 'hidream-i1-fast', 'hidream-i1-fast']);
    // The edit ladder from its default, rank 2: hidream-o1 (1) does not fit, so qwen-image-edit-2511 (3).
    expect(switchedRung(EDIT_LADDER, 'qwen-image-edit-2511-lightning', new Set())?.value).toBe('qwen-image-edit-2511');
  });

  it('aims a redo on another model: a named rung wins, even the base’s own; a quality word steers past the base’s; else the nearest', () => {
    const redo = { seed: 1, pipeline: 'hidream-i1-fast', from: 'hidream-i1-fast' };
    const aimed = (message: string, quality: Quality) => {
      const aim = aimOf(GENERATE_LADDER, message, quality, redo);
      return [aim.target, aim.from];
    };
    expect([
      aimed(AGAIN, 'default'),
      aimed(`${AGAIN}, hidream-i1-fast`, 'default'),
      aimed(`${AGAIN}, z-image`, 'default'),
      aimed(AGAIN, 'higher'),
      aimed(AGAIN, 'faster'),
      // faster than the default is flux-2-klein-4b; with only the base's rung to fall back on, nothing is left
      [
        aimOf(
          {
            ...GENERATE_LADDER,
            rungs: GENERATE_LADDER.rungs.map((r) => ({ ...r, fits: r.value === 'hidream-i1-fast' })),
          },
          AGAIN,
          'default',
          redo,
        ).target,
      ],
    ]).toEqual([
      ['flux-2-klein-4b', 'hidream-i1-fast'],
      ['hidream-i1-fast', undefined],
      ['z-image', undefined],
      ['z-image', 'hidream-i1-fast'],
      ['flux-2-klein-4b', 'hidream-i1-fast'],
      [undefined],
    ]);
    // A redo not on another model aims as R29 says: its base's rung.
    expect(aimOf(GENERATE_LADDER, AGAIN, 'default', { seed: 1, pipeline: 'z-image' }).target).toBe('z-image');
  });

  it('a REASON line never reaches the critic: a redo on another model consults it with the lines alone (R33)', async () => {
    const f = channel(GENERATED);
    const d = analystGather(
      'REASON: MARKER step 2 fits.\nCASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other',
      AGAIN,
    );
    await relay(d, f);
    expect(f.record.consults.map((c) => [c.to, c.text])).toEqual([
      [
        'critic-1',
        lookText(
          3,
          'generate=flux-2-klein-4b edit=qwen-image-edit-2511-lightning s=32 quality=default instead=hidream-i1-fast',
          AGAIN,
          REDO_B1,
        ),
      ],
    ]);
    expect(JSON.stringify(f.record)).not.toContain('MARKER');
  });

  it('a redo-generate with no change: no writer, generate at once on the nearest other rung with b1’s caption, shape and seed, then the critic with instead=', async () => {
    const f = channel(GENERATED);
    const d = analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', AGAIN);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        readCall('b1.json'),
        LIST,
        generateCall(3, CAPTION, 'square', 'flux-2-klein-4b', asked(AGAIN, 'redo-generate', 'b1'), 1),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            3,
            'generate=flux-2-klein-4b edit=qwen-image-edit-2511-lightning s=32 quality=default instead=hidream-i1-fast',
            AGAIN,
            REDO_B1,
          ),
        },
      ],
    });
  });

  it('a redo-edit with no change: no writer, edit of b2’s source on the nearest other edit rung with b2’s instruction and seed', async () => {
    const f = channel(EDITED);
    const message = 'redo that edit with a different model';
    const d = analystGather('CASE: redo-edit\nBASE: b2\nCHANGE: none\nMODEL: other', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [
        LIST,
        readCall('b2.json'),
        LIST,
        userEditCall(
          3,
          '/channel/b1.png',
          'Make the glaze red.',
          'qwen-image-edit-2511',
          asked(message, 'redo-edit', 'b2'),
          2,
        ),
      ],
      consults: [
        {
          delivery: `${d.deliveryId}g`,
          to: 'critic-1',
          text: lookText(
            3,
            'edit=qwen-image-edit-2511 s=800 quality=default instead=qwen-image-edit-2511-lightning',
            message,
            REDO_B2,
            '/channel/b1.png',
          ),
        },
      ],
    });
  });

  it('a better model with CHANGE: none consults the writer with the change filled, and higher runs the rung above (R36)', async () => {
    const message = 'try it again with a better model';
    const lines = [...redoGenerate('b1', 'a better, higher-quality picture'), 'MODEL: other'];
    const ask = writerText('caption seed=1 pipeline=hidream-i1-fast from=hidream-i1-fast', lines, message, {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
    const f = channel();
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', message), f);
    expect(f.record.consults.map((c) => [c.to, c.text])).toEqual([['writer-1', ask]]);
    expect(f.record.infos).toEqual([
      {
        event: 'director.change_from_model_word',
        fields: { base: 'b1', message, change: 'a better, higher-quality picture' },
      },
    ]);
    const g = channel(GENERATED);
    await relay(writerReply(`SHAPE: square\nQUALITY: higher\n${CAPTION}`, 'c1', message, ask), g);
    expect(g.record.calls[1]?.args['pipeline']).toBe('z-image');
  });

  it('a redo on another model with a change consults the writer, its step line carrying from=, and builds on another rung from the writer’s answer', async () => {
    const message = 'try it with another model, at sunset';
    const lines = [...redoGenerate('b1', 'at sunset'), 'MODEL: other'];
    const ask = writerText('caption seed=1 pipeline=hidream-i1-fast from=hidream-i1-fast', lines, message, {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
    const f = channel();
    const d = analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: at sunset\nMODEL: other', message);
    await relay(d, f);
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json')],
      consults: [{ delivery: d.deliveryId, to: 'writer-1', text: ask }],
    });
    const SUNSET = 'A ceramic coffee mug with a deep blue glaze on a pale oak table at sunset.';
    const built = async (quality: string) => {
      const g = channel(GENERATED);
      await relay(writerReply(`SHAPE: square\nQUALITY: ${quality}\n${SUNSET}`, 'c1', message, ask), g);
      return [g.record.calls[1]?.args['pipeline'], g.record.consults[0]?.text.split('\n')[0]];
    };
    expect([await built('default'), await built('higher')]).toEqual([
      [
        'flux-2-klein-4b',
        'look b3 generate=flux-2-klein-4b edit=qwen-image-edit-2511-lightning s=32 quality=default instead=hidream-i1-fast',
      ],
      // higher aims at z-image, one above the default, which is not the base's: it runs; the critic's edit aims higher too.
      ['z-image', 'look b3 generate=z-image edit=qwen-image-edit-2511 s=32 quality=higher instead=hidream-i1-fast'],
    ]);
  });

  it('a rung the message names wins, even the base’s own, and the build says no switch', async () => {
    const message = `${AGAIN}: hidream-i1-fast`;
    const f = channel(GENERATED);
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', message), f);
    expect([f.record.calls[3]?.args['pipeline'], f.record.consults[0]?.text.split('\n')[0]]).toEqual([
      'hidream-i1-fast',
      'look b3 generate=hidream-i1-fast edit=qwen-image-edit-2511-lightning s=32 quality=default',
    ]);
  });

  it('when no rung but the base’s fits, says so under its Read as line, logs artist.no_other_rung at info, and runs nothing', async () => {
    const only = (ladder: OfferedLadder, keep: string): OfferedLadder => ({
      ...ladder,
      rungs: ladder.rungs.map((r) => ({ ...r, fits: r.value === keep })),
    });
    const f = fakeContext([], {
      modules: [
        offer('image_generation__generate', only(GENERATE_LADDER, 'hidream-i1-fast')),
        offer('image_generation__edit', EDIT_LADDER),
      ],
      run: (call) => CHANNEL[String(call.arguments['path'])] ?? refusal('not_found'),
    });
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', AGAIN), f);
    const why =
      'no generate pipeline but hidream-i1-fast, which b1 ran on, fits this machine (50.1 GiB for it), so nothing was run';
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json')],
      posts: [output(`${READ_B1}\n${why}`)],
      infos: [{ event: 'artist.no_other_rung', fields: { base: 'b1', why } }],
    });
  });

  it('with a change, when no rung but the base’s fits, the writer is consulted and then the artist says the same line (R37 (f))', async () => {
    const only = (ladder: OfferedLadder, keep: string): OfferedLadder => ({
      ...ladder,
      rungs: ladder.rungs.map((r) => ({ ...r, fits: r.value === keep })),
    });
    const f = fakeContext([], {
      modules: [
        offer('image_generation__generate', only(GENERATE_LADDER, 'hidream-i1-fast')),
        offer('image_generation__edit', EDIT_LADDER),
      ],
      run: (call) => CHANNEL[String(call.arguments['path'])] ?? refusal('not_found'),
    });
    const analysis = [...redoGenerate('b1', 'on marble'), 'MODEL: other'];
    const ask = writerText('caption seed=1 pipeline=hidream-i1-fast from=hidream-i1-fast', analysis, AGAIN, {
      earlier: [`Earlier caption: ${CAPTION}`, 'Earlier shape: square'],
    });
    const w = writerReply(`SHAPE: square\nQUALITY: default\n${CAPTION}`, 'c1', AGAIN, ask);
    await relay(w, f);
    const why =
      'no generate pipeline but hidream-i1-fast, which b1 ran on, fits this machine (50.1 GiB for it), so nothing was run';
    expect(f.record).toEqual({
      ...NOTHING,
      posts: [output(`Read as: b1 drawn again on another model with a change: on marble.\n${why}`)],
      infos: [{ event: 'artist.no_other_rung', fields: { base: 'b1', why } }],
    });
  });

  it('steps down past a switched rung refused insufficient_resources to the next nearest, never to the base’s', async () => {
    let tries = 0;
    const f = fakeContext([], {
      run: (call) => {
        if (call.name !== 'image_generation__generate') return CHANNEL[String(call.arguments['path'])] ?? refusal('x');
        tries += 1;
        return tries === 1 ? refusal('insufficient_resources') : commandResult(0, 'GENERATED 1024x1024 212s');
      },
    });
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', AGAIN), f);
    expect(f.record.calls.slice(3).map((c) => c.args['pipeline'])).toEqual(['flux-2-klein-4b', 'z-image']);
    expect(f.record.warnings).toEqual([
      {
        event: 'artist.rung_refused',
        fields: { tool: 'image_generation__generate', pipeline: 'flux-2-klein-4b', reason: 'insufficient_resources' },
      },
    ]);
    expect(f.record.consults[0]?.text.split('\n')[0]).toBe(
      'look b3 generate=z-image edit=qwen-image-edit-2511-lightning s=212 quality=default asked=flux-2-klein-4b instead=hidream-i1-fast refused=flux-2-klein-4b:insufficient_resources',
    );
  });

  it('takes a critic’s b<n>e the message does not name as b<n>’s job, a generate’s too, logged director.redo_base_user_build', async () => {
    const f = channel(GENERATED, {
      '/channel': listing('b1.json', 'b1.png', 'b1e.json', 'b1e.png'),
      '/channel/b1e.json': readPage(recordJson({ ...B2_FIELDS, source: '/channel/b1.png' })),
    });
    await relay(analystGather('CASE: redo-edit\nBASE: b1e\nCHANGE: none\nMODEL: other', AGAIN), f);
    expect(f.record.calls.slice(0, 3)).toEqual([LIST, readCall('b1e.json'), readCall('b1.json')]);
    expect(f.record.infos).toEqual([
      {
        event: 'director.redo_kind_from_record',
        fields: { base: 'b1e', analyst: 'redo-edit', record: 'redo-generate' },
      },
      { event: 'director.redo_base_user_build', fields: { base: 'b1e', taken: 'b1' } },
    ]);
    expect(f.record.calls[4]).toEqual(
      generateCall(2, CAPTION, 'square', 'flux-2-klein-4b', asked(AGAIN, 'redo-generate', 'b1'), 1),
    );
    // Without MODEL: other a critic's b1e of a generate stays the redo-edit it was (R28 as amended).
    expect(
      correctedRedo(
        { case: 'redo-edit', base: 'b1e', change: 'none' },
        AGAIN,
        new Map([
          ['b1e', 'edit'],
          ['b1', 'generate'],
        ]),
      ).analysis,
    ).toEqual({ case: 'redo-edit', base: 'b1e', change: 'none' });
  });

  it('refuses a base whose record’s pipeline is not one word, which no consult line could carry', async () => {
    const f = channel({}, { '/channel/b1.json': readPage(recordJson({ ...B1_FIELDS, pipeline: 'two words' })) });
    await relay(analystGather('CASE: redo-generate\nBASE: b1\nCHANGE: none\nMODEL: other', AGAIN), f);
    const why =
      "the analyst's BASE line, b1, names a build whose record cannot be read: its pipeline two words is not one word";
    expect(f.record).toEqual({
      ...NOTHING,
      calls: [LIST, readCall('b1.json')],
      posts: [output(`${why} — send your message again`)],
      warnings: [{ event: 'director.analysis_refused', fields: { why } }],
    });
  });

  it('the reply says the switch on its second line, exactly, for a redo-generate, a redo-edit and one with a change', async () => {
    const reply = async (rungs: string, analysis: readonly string[], edited?: string) => {
      const f = fakeContext();
      await relay(criticGather(3, 'SEEN: a mug.\nACCEPT', rungs, analysis, edited), f);
      return f.record.filePosts.map((p) => p.text.split('\n').slice(0, 4));
    };
    expect([
      await reply(
        'generate=flux-2-klein-4b edit=qwen-image-edit-2511-lightning s=32 quality=default instead=hidream-i1-fast',
        REDO_B1,
      ),
      await reply(
        'edit=qwen-image-edit-2511 s=800 quality=default instead=qwen-image-edit-2511-lightning',
        REDO_B2,
        '/channel/b1.png',
      ),
      await reply('generate=z-image edit=qwen-image-edit-2511-lightning s=32 quality=higher instead=hidream-i1-fast', [
        ...redoGenerate('b1', 'at sunset'),
        'MODEL: other',
      ]),
    ]).toEqual([
      [
        [
          READ_B1,
          'Drawn again on flux-2-klein-4b instead of hidream-i1-fast, same caption and seed.',
          'SEEN: a mug.',
          'Made with flux-2-klein-4b (4 steps) in 32 s; it holds about 11 GiB of memory.',
        ],
      ],
      [
        [
          READ_B2,
          'Edited again on qwen-image-edit-2511 instead of qwen-image-edit-2511-lightning, same instruction and seed.',
          'SEEN: a mug.',
          'Made with qwen-image-edit-2511 (50 steps) in 800 s; it holds about 46.2 GiB of memory.',
        ],
      ],
      [
        [
          'Read as: b1 drawn again on another model with a change: at sunset.',
          'Drawn again on z-image instead of hidream-i1-fast, same seed, with the change.',
          'SEEN: a mug.',
          'Made with z-image (50 steps) in 32 s; it holds about 16.5 GiB of memory.',
        ],
      ],
    ]);
  });

  it('a writer consult with from= round-trips, and one whose from= and MODEL line disagree is not the director’s', () => {
    const plan = {
      analysis: { case: 'redo-generate' as const, base: 'b1', change: 'at dusk', model: 'other' as const },
      redo: {
        seed: 1,
        pipeline: 'hidream-i1-fast',
        from: 'hidream-i1-fast',
        caption: 'A mug.',
        aspect: 'square' as const,
      },
    };
    const text = writerAsk({ ...plan, message: AGAIN });
    expect(writerAskOf(text)).toEqual({ ...plan, message: AGAIN });
    expect(() => writerAskOf(text.replace('\nMODEL: other', ''))).toThrow(
      "the writer's gather is not the director's consult",
    );
    expect(() => writerAskOf(text.replace(' from=hidream-i1-fast', ''))).toThrow(
      "the writer's gather is not the director's consult",
    );
  });

  it('the suites’ texts are the director’s own: the analyst’s lines, the writer’s consult, the Read as line, the switch line and the reply', async () => {
    const analysis: Analysis = { case: 'redo-generate', base: 'b1', change: 'none', model: 'other' };
    const edit: Analysis = { case: 'redo-edit', base: 'b2', change: 'green', model: 'other' };
    expect([
      readAs({ case: 'redo-generate', base: 'b1', change: 'none', model: 'other' }),
      readAs({ case: 'redo-edit', base: 'b2', change: 'green', model: 'other' }, '/channel/b1.png'),
      switchedLine({ case: 'redo-generate', change: 'none', model: 'other' }, 'a', 'b'),
      switchedLine({ case: 'redo-edit', change: 'green', model: 'other' }, 'a', 'b'),
      writerConsult({
        step: 'instruct',
        seed: 2,
        pipeline: 'qwen-image-edit-2511-lightning',
        from: 'qwen-image-edit-2511-lightning',
        image: '/channel/b1.png',
        lines: analysisLines(edit),
        earlier: ['Earlier instruction: Make it red.'],
        message: AGAIN,
      }),
    ]).toEqual([
      readAsLine(analysis, undefined),
      readAsLine(edit, '/channel/b1.png'),
      switchLine(analysis, 'a', 'b'),
      switchLine(edit, 'a', 'b'),
      writerAsk({
        analysis: edit,
        image: '/channel/b1.png',
        redo: {
          seed: 2,
          pipeline: 'qwen-image-edit-2511-lightning',
          from: 'qwen-image-edit-2511-lightning',
          instruction: 'Make it red.',
        },
        message: AGAIN,
      }),
    ]);
    const f = fakeContext();
    await relay(
      criticGather(
        3,
        'SEEN: a mug.\nACCEPT',
        'generate=flux-2-klein-4b edit=qwen-image-edit-2511-lightning s=32 quality=default instead=hidream-i1-fast',
        REDO_B1,
      ),
      f,
    );
    expect(f.record.filePosts.map((p) => p.text.split('\n'))).toEqual([
      expectedReply({
        readAs: READ_B1,
        switched: 'Drawn again on flux-2-klein-4b instead of hidream-i1-fast, same caption and seed.',
        ladder: GENERATE_LADDER,
        first: 'SEEN: a mug.',
        used: 'flux-2-klein-4b',
        seconds: '32',
        noQuality: false,
      }),
    ]);
  });
});

describe('what the channel settles (R35)', () => {
  const UPLOAD = '/channel/upload-0123456789abcdef/mug.png';
  const edit = { case: 'edit-build', image: '/channel/b2.png', change: 'steam' } as const;

  it('takes an edit-build beside one attached image as edit-upload of it, the event exactly', () => {
    expect(attachedEdit(edit, [UPLOAD], 'add steam rising from it')).toEqual({
      analysis: { case: 'edit-upload', image: UPLOAD, change: 'steam' },
      corrections: [{ event: 'director.edit_attached', fields: { image: '/channel/b2.png', taken: UPLOAD } }],
    });
  });

  it.each([
    ['a message naming a build', edit, [UPLOAD], 'in b1, add steam'],
    ['nothing attached', edit, [], 'add steam'],
    ['a file that is no image', edit, ['/channel/upload-0123456789abcdef/notes.txt'], 'add steam'],
    ['two images', edit, [UPLOAD, '/channel/upload-fedcba9876543210/cat.jpg'], 'add steam'],
    ['an IMAGE already an upload, correctedEdit’s to correct', { ...edit, image: UPLOAD }, [UPLOAD], 'add steam'],
    ['an edit-upload already', { ...edit, case: 'edit-upload', image: UPLOAD } as const, [UPLOAD], 'add steam'],
  ])('leaves %s as it is', (_what, analysis, attached, message) => {
    expect(attachedEdit(analysis, attached, message)).toEqual({ analysis, corrections: [] });
  });

  it('reads the attachments back from its own consult, a message’s words never among them', () => {
    const ask = (attached: string[], message: string) => analystAsk({ attached, history: [], uploads: [], message });
    expect(analystAttachedOf(ask([UPLOAD], 'x'))).toEqual([UPLOAD]);
    expect(analystAttachedOf(ask([], 'x'))).toEqual([]);
    expect(analystAttachedOf(ask(['/channel/upload-0123456789abcdef/n.txt'], 'x'))).toEqual([
      '/channel/upload-0123456789abcdef/n.txt',
    ]);
    expect(analystAttachedOf(ask([], `x\nAttached to this message: ${UPLOAD}`))).toEqual([]);
    expect(analystAttachedOf('no consult')).toEqual([]);
  });

  it('ends the history block with the oldest listed from two builds on', () => {
    const history = (lines: string[]) =>
      analystAsk({ attached: [], history: lines, uploads: [], message: 'x' }).split('\n').slice(1, -3);
    expect(history(['b1: drawn'])).toEqual(["History, the channel's builds, newest first:", 'b1: drawn']);
    expect(history(['b2: edit', 'b1: drawn'])).toEqual([
      "History, the channel's builds, newest first:",
      'b2: edit',
      'b1: drawn',
      'The first build, the oldest listed: b1',
    ]);
    expect(history([])).toEqual(["History, the channel's builds, newest first: none"]);
  });

  const redo = { case: 'redo-edit', base: 'b3', change: 'a fork', model: 'other' } as const;
  const commands = new Map([['b3', 'edit' as const]]);

  it.each(['do the spoon edit again but with a fork', 'try it with flux-2-klein-4b', 'remodel it'])(
    'drops MODEL: other on %j, with no word about a model, the event exactly',
    (message) => {
      expect(correctedRedo(redo, message, commands)).toEqual({
        analysis: { case: 'redo-edit', base: 'b3', change: 'a fork' },
        corrections: [{ event: 'director.model_other_no_word', fields: { base: 'b3', message } }],
      });
    },
  );

  it.each(['try it with another model', 'different Pipeline please', 'other MODELS?'])('keeps it on %j', (message) => {
    expect(correctedRedo(redo, message, commands)).toEqual({ analysis: redo, corrections: [] });
  });

  it('takes a critic’s b<n>e of a generate as the redo-edit it was when MODEL: other is dropped', () => {
    const generate = new Map([
      ['b1e', 'edit' as const],
      ['b1', 'generate' as const],
    ]);
    expect(correctedRedo({ ...redo, base: 'b1e' }, 'again, in blue', generate).analysis).toEqual({
      case: 'redo-edit',
      base: 'b1e',
      change: 'a fork',
    });
  });
});

describe('a word on the model (R36)', () => {
  const none = { case: 'redo-generate', base: 'b1', change: 'none', model: 'other' } as const;
  const commands = new Map([['b1', 'generate' as const]]);
  const BETTER = 'a better, higher-quality picture';
  const BEST = 'the best possible picture';
  const QUICK = 'a quick picture';

  it.each([
    ['try it again with a better model', BETTER],
    ['use a higher quality model', BETTER],
    ['a higher-quality pipeline please', BETTER],
    ['a high quality model', BETTER],
    ['A BETTER MODEL', BETTER],
    ['a better image model', BETTER],
    ['the best model you have', BEST],
    ['try the highest quality model', BEST],
    ['try once more with a faster model', QUICK],
    ['the fastest pipeline', QUICK],
    ['a quicker model', QUICK],
    ['a quick model', QUICK],
    ['a fast model', QUICK],
  ])('fills CHANGE on %j, the event exactly', (message, change) => {
    expect(correctedRedo(none, message, commands)).toEqual({
      analysis: { ...none, change },
      corrections: [{ event: 'director.change_from_model_word', fields: { base: 'b1', message, change } }],
    });
  });

  it.each([
    ['another model', 'try it with another model', none],
    ['a different one', 'same picture, different model', none],
    ['a word away from the model', 'a model that is better', none],
    ['a word about the picture', 'a better picture with another model', none],
    [
      'a better picture of something',
      'try it with a better model',
      { ...none, change: 'a better picture of a red mug' },
    ],
    ['a brighter picture', 'try it with a better model', { ...none, change: 'a brighter picture' }],
    [
      'the fill already, word for word',
      'try it again with a better model',
      { ...none, change: 'a better, higher-quality picture' },
    ],
    ['the quick fill already', 'try once more with a faster model', { ...none, change: 'a quick picture' }],
    ['the best fill already', 'the best model you have', { ...none, change: 'the best possible picture' }],
    ['an analyst’s own CHANGE to the picture', 'try it with a better model', { ...none, change: 'make it blue' }],
    [
      'an analyst’s CHANGE naming the picture beside the model',
      'try it with a better model',
      { ...none, change: 'a better model and make it blue' },
    ],
    [
      'a model-phrase CHANGE on a message with no word on the model',
      'try another model',
      { ...none, change: 'a better model' },
    ],
  ])('leaves %s as it is', (_what, message, analysis) => {
    expect(correctedRedo(analysis, message, commands)).toEqual({ analysis, corrections: [] });
  });

  // D169: the real analyst answered `CHANGE: a better model` for t2i-fx-m — only the message's model words, no change
  // to the picture — and the reply said "with a change: a better model".
  it.each([
    ['a better model', 'try it again with a better model', BETTER],
    ['A better model.', 'try it again with a better model', BETTER],
    ['a higher-quality pipeline', 'a higher-quality pipeline please', BETTER],
    ['the best image model', 'the best model you have', BEST],
    ['a faster model', 'try once more with a faster model', QUICK],
    // The words differ: the fill is the message's, never the CHANGE's own (the unit-test review's R1-SEM-002).
    ['a faster model', 'try it with a better model', BETTER],
    ['the best model', 'try once more with a faster model', QUICK],
    // Release 0.2.11's gate: the analyst wrote `a better picture`, then `none`, for t2i-fx-m's one message; each is
    // the message's word on the model, filled in one wording.
    ['a better picture', 'try it again with a better model', BETTER],
    ['A higher-quality image.', 'try it again with a better model', BETTER],
    ['the best possible picture', 'try once more with a faster model', QUICK],
    ['a faster picture', 'the best model you have', BEST],
    // The analyst eval's own CHANGE for a better model (another-model-8), with no noun.
    ['higher quality', 'try it again with a better model', BETTER],
  ])(
    'replaces a CHANGE that is only the model phrase, %j, from the message’s word, naming it',
    (analystChange, message, change) => {
      expect(correctedRedo({ ...none, change: analystChange }, message, commands)).toEqual({
        analysis: { ...none, change },
        corrections: [
          { event: 'director.change_from_model_word', fields: { base: 'b1', message, change, analystChange } },
        ],
      });
    },
  );

  it('leaves a redo with no MODEL: other, which keeps its CHANGE: none', () => {
    const plain = { case: 'redo-generate', base: 'b1', change: 'none' } as const;
    expect(correctedRedo(plain, 'do it with a better model', commands)).toEqual({ analysis: plain, corrections: [] });
  });

  const r = (value: string, benchmarkSeconds: number) => ({ value, benchmarkSeconds, fits: true });
  const ladder = {
    default: 'mid',
    budgetGiB: 1,
    rungs: [r('low', 10), r('mid', 30), r('high', 60), r('top', 120)],
  } as unknown as OfferedLadder;
  const redoOn = (from: string) => ({ seed: 1, pipeline: from, from });

  it.each([
    ['low', 'higher', 'mid'],
    ['mid', 'higher', 'high'],
    ['high', 'higher', 'top'],
    ['high', 'faster', 'mid'],
    ['top', 'faster', 'high'],
    ['mid', 'faster', 'low'],
    ['low', 'highest', 'top'],
    // The default quality keeps the nearest, the lower of two as near.
    ['high', 'default', 'mid'],
    // No such rung: none, never a lesser one (image-team-decides R13; D165).
    ['top', 'higher', undefined],
    ['top', 'highest', undefined],
    ['low', 'faster', undefined],
  ] as const)('aims a base on %s with %s at %s', (from, quality, rung) => {
    expect(aimOf(ladder, 'x', quality, redoOn(from)).target).toBe(rung);
  });

  it('aims from the default when the ladder no longer holds the base’s rung', () => {
    expect(aimOf(ladder, 'x', 'higher', redoOn('gone')).target).toBe('high');
  });

  describe('no better model: nothing lesser is run (docs/plans/archive/image-team-decides.md R13; A11)', () => {
    const MESSAGE = 'try it again with a better model';
    /** `ladder` with only the rungs `fit` names fitting. */
    const fitting = (...fit: readonly string[]): OfferedLadder => ({
      ...ladder,
      argument: 'pipeline',
      rungs: ladder.rungs.map((rung) => ({ ...rung, fits: fit.includes(rung.value) })),
    });
    /** The redo of b1, which ran on `from`, asked of the artist with the writer's `quality` over `on`. */
    const redo = async (
      from: string,
      quality: Quality,
      on: OfferedLadder,
      props: { message?: string; command?: 'generate' | 'edit'; results?: readonly string[] } = {},
    ) => {
      const { message = MESSAGE, command = 'generate', results = [] } = props;
      const f = fakeContext([listing('b1.png'), ...results], {
        modules: [offer('image_generation__generate', on), offer('image_generation__edit', on)],
      });
      const tokens = ` seed=1 pipeline=${from} from=${from}`;
      const d =
        command === 'generate'
          ? writerReply(
              `SHAPE: square\nQUALITY: ${quality}\n${CAPTION}`,
              'c1',
              message,
              writerText(`caption${tokens}`, [...redoGenerate('b1', 'a better picture'), 'MODEL: other'], message),
            )
          : instructGather(
              '/channel/b0.png',
              message,
              `QUALITY: ${quality}\nMake it red.`,
              writerText(`instruct${tokens}`, [...redoEdit('b1', 'a better picture'), 'MODEL: other'], message, {
                image: '/channel/b0.png',
              }),
            );
      await relay(d, f);
      return f.record;
    };
    const ran = (record: Interactions): unknown[] =>
      record.calls.filter((c) => c.name !== 'list_files').map((c) => c.args['pipeline']);
    const ALL = fitting('low', 'mid', 'high', 'top');

    it.each([
      ['higher', 'top', ALL, 'better'],
      ['highest', 'top', ALL, 'better'],
      ['faster', 'low', ALL, 'faster'],
      ['higher', 'high', fitting('low', 'mid', 'high'), 'better'],
      ['highest', 'high', fitting('low', 'mid', 'high'), 'better'],
      ['faster', 'mid', fitting('mid', 'high', 'top'), 'faster'],
      // A base above every rung that fits: the rungs below it are no better.
      ['highest', 'top', fitting('low', 'mid'), 'better'],
    ] as const)('%s from %s with none beyond it calls no command and says so', async (quality, from, on, asked) => {
      const why = `no ${asked} generate pipeline than ${from}, which b1 ran on, fits this machine, so nothing was run — name a model to try it on another`;
      expect(await redo(from, quality, on)).toEqual({
        ...NOTHING,
        posts: [output(`Read as: b1 drawn again on another model with a change: a better picture.\n${why}`)],
        infos: [{ event: 'artist.no_better_rung', fields: { base: 'b1', why } }],
      });
    });

    it('an edit made again says it of the edit ladder', async () => {
      const record = await redo('top', 'higher', ALL, { command: 'edit' });
      expect([record.calls, record.posts]).toEqual([
        [],
        [
          output(
            'Read as: the edit b1 made again on another model with a change: a better picture, on b0.png.\nno better edit pipeline than top, which b1 ran on, fits this machine, so nothing was run — name a model to try it on another',
          ),
        ],
      ]);
    });

    it.each([
      ['one rank below the top, the rung above', 'high', 'higher', ALL, 'top'],
      ['the rung above not fitting, the one above that', 'low', 'higher', fitting('low', 'high', 'top'), 'high'],
      ['the highest that fits', 'low', 'highest', fitting('low', 'mid', 'high'), 'high'],
      ['the highest-ranked that is faster and fits', 'top', 'faster', fitting('low', 'mid', 'top'), 'mid'],
    ] as const)('%s runs', async (_case, from, quality, on, rung) => {
      const record = await redo(from, quality, on, { results: [commandResult(0, 'GENERATED 1x1 9s')] });
      expect(ran(record)).toEqual([rung]);
      expect(record.consults[0]?.text.split('\n')[0]).toBe(
        `look b2 generate=${rung} edit=${lookOf([{ text: record.consults[0]?.text ?? '' }]).edit} s=9 quality=${quality} instead=${from}`,
      );
      expect(record.infos).toEqual([]);
    });

    it('a better rung refused for memory steps to another better one, never below the base’s, and says none is left', async () => {
      const refused = refusal('insufficient_resources');
      expect(
        ran(await redo('mid', 'higher', ALL, { results: [refused, commandResult(0, 'GENERATED 1x1 9s')] })),
      ).toEqual(['high', 'top']);
      const record = await redo('mid', 'higher', ALL, { results: [refused, refused] });
      expect(ran(record)).toEqual(['high', 'top']);
      expect(record.posts.map((p) => p.text.split('\n')[1])).toEqual([
        'generate failed for b2: no generate pipeline is left to run (refused: high insufficient_resources, top insufficient_resources)',
      ]);
    });

    it('a faster redo that runs the default does not say no rung is faster', async () => {
      const rungs4 = ALL.rungs.map((r) => ({ ...r, steps: 4, peakGiB: 10 }));
      const on = { ...ALL, default: 'mid', rungs: rungs4 };
      const f = fakeContext([], {
        modules: [offer('image_generation__generate', on), offer('image_generation__edit', on)],
      });
      const rungs = 'generate=mid edit=mid s=9 quality=faster instead=high';
      const reading = [...redoGenerate('b1', 'a quick picture'), 'MODEL: other'];
      await relay(criticGather(2, 'SEEN: a mug.\nACCEPT', rungs, reading), f);
      const said = f.record.filePosts[0]?.text.split('\n') ?? [];
      expect(said.slice(1, 5)).toEqual([
        'Drawn again on mid instead of high, same seed, with the change.',
        'SEEN: a mug.',
        'Made with mid (4 steps) in 9 s; it holds about 10 GiB of memory.',
        ALSO,
      ]);
    });

    it('a model the message names still runs, a lesser one too, and the default quality keeps the nearest', async () => {
      const results = [commandResult(0, 'GENERATED 1x1 9s')];
      expect(ran(await redo('top', 'higher', ALL, { results, message: `${MESSAGE}, low` }))).toEqual(['low']);
      expect(ran(await redo('top', 'default', ALL, { results }))).toEqual(['high']);
    });
  });
});
