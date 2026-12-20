// What every Image Generation suite asserts of one build (docs/plans/archive/text-to-image.md R7, R9, R10; image-generation R13,
// R15, R17, R18, R23, R27–R32): the gate's fixture suite (tests/agents/image-generation-fixture.test.ts), its workflow
// suite and the studio's evals (tests/studio/d02-image-generation.studio.test.ts, image-generation, image-ladder,
// image-upload and workflow-image-generation) send one message and check the machinery's records and the files the
// user receives — never the models' prose: the analyst's one consult first, carrying the message, its attachments, the
// channel's history (its earlier builds' records read from the channel before the send, each with its request) and its
// uploaded images; the analyst's answer read as the case the scenario expects, with its IMAGE or BASE; the writer's one
// consult carrying the analyst's lines (and an edit's image, a redo's seed, rung and earlier caption or instruction);
// one generate per new or redo-generate build, none for an edit, by the director; the user's edit reading exactly its
// image; then up to five corrections (R37 (c) as amended 2026-12-07), b<n>e to b<n>e5, each the writer's choice run by
// the artist and each looked at by the critic — the critic's first consult naming exactly the build's preview (an
// edit's source beside it) and carrying the analyst's lines, every later one read back by the director's own strict
// parser, one look_at each — each consult's text compared with the director's own in the unit suite; no call refused
// insufficient_resources (the director chooses by `fits`); the reply's files, every picture drawn, the headline last; the record's
// fields, its seed (a redo's base's), its request, case and base, the rung's models and steps, and the image's own
// sha256; the reply's first line saying how the request was read, exactly, and its third naming the rung the build ran
// on. A redo on another model (R32) — the analyst's MODEL: other — also asserts no writer consulted when nothing
// changes, the base's caption and shape (or instruction and source) and seed kept, a rung of the ladder that is not the
// base's, the critic's `instead=` token and the reply's switch line, its second. A case that knows its offer also
// asserts the critic's consult line and the reply's every line.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { expect, type TestContext } from 'vitest';

import {
  CORRECTIONS_MAX,
  analysisOf,
  captionHeader,
  correctAskOf,
  correctedOf,
  correctionName,
  correctionSeed,
  lookBodyOf,
  attachedEdit,
  correctedEdit,
  uploadNamedBuild,
  correctedRedo,
  commandText,
  judgementOf,
  lookOf,
  namedImages,
  placementOf,
  qualityOf,
  seenOf,
  shapedCaption,
  verdictOf,
  type Analysis,
  type Quality,
} from '../../images/image-generation-director/src/protocol.js';
import {
  buildsOf,
  kindsHeld,
  kindsOfItems,
  noteLines,
  outcomeNotes,
  type ItemKind,
  type NoteCommand,
  type ReadNote,
} from '../../images/image-generation-director/src/team-notes.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { OfferedLadder } from '../../src/shared/protocol.js';
import { REPO, agentLog, containerOf, parseTranscript, type AgentSuite } from './support.js';
import { daemonLog, internalText, pluginCalls, returnedInOrder } from './team-support.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';

const run = promisify(execFile);

/** A PNG's width and height: big-endian words at these offsets of its IHDR chunk (the signature, length and type first). */
const PNG_WIDTH_AT = 16;
const PNG_HEIGHT_AT = 20;
/** What a command's string argument admits (R5: `^[^-][\s\S]{0,1999}$`): its length bound. */
const TEXT_MAX = 2000;
/** How much of a failed send's stderr an assertion shows. */
const STDERR_TAIL = 400;
/** Each docker exec's bound, and the most bytes a channel file read returns (64 MiB). */
const DOCKER_MS = 30_000;
const FILE_MAX_BYTES = 64 * 1024 * 1024;

/** The two packs the suites launch: the real team and the gate's fixture variant. */
export type Pack = 'image_generation' | 'suite_image_generation';

/** One build's outcome, as the suites go on to check it: the files' name, the record and the image's bytes. */
export interface Build {
  /** The picture the reply leads with: `b<n>`, or the correction the critic accepted or judged closest. */
  readonly name: string;
  /** Whether that picture is a correction's, not b<n>'s own. */
  readonly edited: boolean;
  /** Every correction made, in order: b<n>e to b<n>e5 (R37 (c) as amended 2026-12-07). */
  readonly corrections: readonly string[];
  /** The returned record: the headline picture's. */
  readonly record: Record<string, unknown>;
  readonly png: Buffer;
  /** The run's wall time, ms. */
  readonly ms: number;
  /** The critic's last verdict in its answers to the director, as the director judges it (verdictWord). */
  readonly verdict: 'ACCEPT' | 'REVISE' | 'REDRAW' | 'none';
  /** The channel the build ran on. */
  readonly channel: string;
  /** The shape the writer's answer named (`shapedCaption`), or undefined when it named none or the build is an edit. */
  readonly shape: string | undefined;
  /** The image a user's edit edited (R13), or undefined for a generate. */
  readonly image: string | undefined;
  /** How the analyst read the request (R28), its lines as the director carried them on. */
  readonly analysis: readonly string[];
  /** The rung the build's command ran on: the reply's second line names it (R15, R18). */
  readonly rung: string;
  /** The reply's text, line by line, as the CLI printed it before the files' lines. */
  readonly reply: readonly string[];
}

/**
 * A build's size: the png exactly the size its record says it sampled, and — for a generate the critic did not edit —
 * the shape the writer named (square, wider or taller). Each rung samples its own sizes (image-generation R10), so no
 * size is pinned here; the shape is the writer's judgment (R7, amended 2026-11-04): d02-b's writer called a sailboat
 * on calm water landscape, and a square pin went red on a correct build (the studio, 2026-11-04, at af7b8357).
 */
/** The shape of a picture by the sign of its width less its height. */
const SHAPE_BY_SIGN: Readonly<Record<string, string>> = { '1': 'landscape', '0': 'square', '-1': 'portrait' };

export function expectShapedSize(build: Build, id: string): void {
  const sampled = build.record['sampled'] as { readonly width: number; readonly height: number } | undefined;
  expect(
    [build.png.readUInt32BE(PNG_WIDTH_AT), build.png.readUInt32BE(PNG_HEIGHT_AT)],
    `${id}: the image is its sampled size`,
  ).toEqual([sampled?.width, sampled?.height]);
  if (build.edited || build.image !== undefined || build.shape === undefined) return;
  expect(['square', 'portrait', 'landscape'], `${id}: the writer named a shape`).toContain(build.shape);
  const [width, height] = [sampled?.width ?? 0, sampled?.height ?? 0];
  const shape = SHAPE_BY_SIGN[String(Math.sign(width - height))];
  expect(shape, `${id}: the ${build.shape} shape, ${String(width)}x${String(height)}`).toBe(build.shape);
}

/** The ladders as an agent of this launch is offered them (image-generation R4), when a case knows its budget. */
export interface OfferedLadders {
  readonly generate: OfferedLadder;
  readonly edit: OfferedLadder;
}

/** One rung of a pack's manifest, the fields the record and the offer carry. */
interface ManifestRung {
  readonly value: string;
  readonly peakGiB: number;
  readonly benchmarkSeconds: number;
  readonly steps: number;
  readonly summary: string;
  readonly models: readonly string[];
}

interface ManifestCommand {
  readonly name: string;
  readonly ladder: { readonly argument: string; readonly default: string; readonly rungs: readonly ManifestRung[] };
}

/** A pack's command's ladder, read from its manifest. */
function manifestLadder(pack: Pack, command: string): ManifestCommand['ladder'] {
  const manifest = JSON.parse(readFileSync(join(REPO, 'modules', pack, 'module.json'), 'utf8')) as {
    commands: ManifestCommand[];
  };
  const found = manifest.commands.find((c) => c.name === command);
  if (found === undefined) throw new Error(`modules/${pack}/module.json has no command ${command}`);
  return found.ladder;
}

/**
 * Both ladders of `pack` as the launch offers them on a budget of `budgetGiB` — a `container` environment's is its
 * `limits.memoryGiB` (R4) — each rung fitting when its peak is within it (the suite pack loads no catalogue model, so
 * none is missing, R6). No rung carries a time on this host (R26): each suite's home is new, and the launch reads the
 * times before any call.
 */
export function offeredLadders(pack: Pack, budgetGiB: number): OfferedLadders {
  const offered = (command: string): OfferedLadder => {
    const ladder = manifestLadder(pack, command);
    return {
      argument: ladder.argument,
      default: ladder.default,
      budgetGiB,
      rungs: ladder.rungs.map((r) => ({
        value: r.value,
        peakGiB: r.peakGiB,
        benchmarkSeconds: r.benchmarkSeconds,
        steps: r.steps,
        summary: r.summary,
        fits: r.peakGiB <= budgetGiB,
      })),
    };
  };
  return { generate: offered('generate'), edit: offered('edit') };
}

/** What a record of `command` on `pipeline` must say it loaded and sampled (R10): the rung's models, each with its
 * catalogue entry's revision, in the rung's order, and the rung's steps. */
function rungRecord(pack: Pack, command: string, pipeline: unknown): { models: unknown; steps: unknown } {
  const rung = manifestLadder(pack, command).rungs.find((r) => r.value === pipeline);
  if (rung === undefined) return { models: `(no ${command} rung ${String(pipeline)})`, steps: undefined };
  const revision = (id: string): string =>
    (
      JSON.parse(readFileSync(join(REPO, 'modules', pack, 'catalogue', `${id}.json`), 'utf8')) as {
        revision: string;
      }
    ).revision;
  return { models: rung.models.map((id) => ({ id, revision: revision(id) })), steps: rung.steps };
}

/** The record's keys, in the engine's order (modules/image_generation/python/images/engine.py `run`, R10); the fixture's are
 * the same (modules/suite_image_generation/checks/fixture.py). */
const RECORD_KEYS = {
  generate: ['command', 'pipeline', 'models', 'prompt', 'aspect', 'seed', 'steps', 'guidance', 'sampled'],
  edit: ['command', 'pipeline', 'models', 'instruction', 'source', 'seed', 'steps', 'guidance', 'sampled'],
};
/** Then the request, the case and a redo's base, which every build of the director's carries (image-generation R29). */
const recordKeys = (command: unknown, redo: boolean, correction = false): string[] => [
  ...(command === 'edit' ? RECORD_KEYS.edit : RECORD_KEYS.generate),
  'duration_s',
  'image_sha256',
  'request',
  'case',
  ...(redo ? ['base'] : []),
  ...(correction ? ['correction'] : []),
];

/** What a case knows of its offer (R17): the ladders, the writer quality words it admits, and the rungs it expects. */
export interface Expectation {
  readonly ladders: OfferedLadders;
  /** The writer's quality words this case admits (R12): `none` for no quality line. The rungs follow from them. */
  readonly qualities: readonly (Quality | 'none')[];
  /** The rung the build's command runs on. */
  readonly used: string;
  /** The rung a critic's edit runs on. */
  readonly critic: string;
  /** The rung aimed at, when another ran because it does not fit (R14). */
  readonly asked?: string;
  /** A redo on another model's base's rung (R32), which the build did not run on. */
  readonly instead?: string;
  /** Each command's seconds, as its last line gives them. */
  readonly seconds: string;
}

export interface BuildProps {
  readonly suite: AgentSuite;
  readonly context: TestContext;
  /** The scenario id, named in every assertion. */
  readonly id: string;
  /** The build number the director must take: the channel's next. */
  readonly n: number;
  /** The command's words after ./asha: the page's own, or the suite's. */
  readonly args: readonly string[];
  /** The user's message the args carry. */
  readonly message: string;
  readonly timeoutMs: number;
  /** The folder the CLI saves returned files under (its cwd). */
  readonly work: string;
  /** The pack the team is: its manifest's ladders give each record's models and steps. */
  readonly pack: Pack;
  /** How the analyst must read the message (R28): its case and IMAGE or BASE; CHANGE is the model's words. */
  readonly reading: Reading;
  /** The images the send attaches, each by pattern: an upload's folder is the daemon's own `upload-<16 hex>`. */
  readonly attached?: readonly RegExp[];
  /** The case's offer and rungs, when it knows them: the critic's consult line and the reply asserted exactly. */
  readonly expect?: Expectation;
  /**
   * The channel the build ran on, read from the run's stdout: a workflow's run makes its own (docs/plans/archive/workflows.md
   * R3), new to the daemon, so its critic has looked at nothing before. Absent: the suite's channel.
   */
  readonly channelOf?: (stdout: string) => string;
}

/** The critic's verdict word, exactly as the director judges it (judgementOf, R37 (c) as amended 2026-12-07): a
 * `REDRAW:` or `REVISE:` with an instruction wins, and an ACCEPT beside an item marked not met is a REVISE; `none`
 * without a verdict (the short review's R1-DESIGN-004: the word alone let an ACCEPT with items not met pass). */
export function verdictWord(answer: string, items: readonly string[]): Build['verdict'] {
  const words = { accept: 'ACCEPT', revise: 'REVISE', redraw: 'REDRAW', none: 'none' } as const;
  return words[judgementOf(answer, items).verdict.kind];
}

/** The critic's look_at calls on record so far on `channel`: its log is not cut at a time, so a build counts the difference. */
const lookAts = (suite: AgentSuite, channel: string): number =>
  agentLog(suite.home, channel, 'critic-1').filter((r) => r['event'] === 'tool.called' && r['tool'] === 'look_at')
    .length;

/**
 * How a scenario expects the analyst to read its message (image-generation R28): the case, and an edit's image (an
 * upload's by pattern, its folder the daemon's) or a redo's base build; a redo-edit's `on` the image its base edited.
 */
export type Reading =
  | { readonly case: 'new' }
  | { readonly case: 'edit-build'; readonly image: string }
  | { readonly case: 'edit-upload'; readonly image: RegExp }
  | { readonly case: 'redo-generate'; readonly base: string; readonly other?: AnotherModel }
  | { readonly case: 'redo-edit'; readonly base: string; readonly on: string; readonly other?: AnotherModel };

/** A redo on another model, as a scenario expects it (image-generation R32): `MODEL: other` and its CHANGE as the
 * director takes it, exactly: `none`, so the director keeps the base's caption (or instruction) and consults no writer,
 * or what the director fills a word on the model with (R36: from `none`, a model phrase or a better or quicker picture
 * alike), so the writer is consulted. */
interface AnotherModel {
  readonly change: 'none' | 'a better, higher-quality picture';
}

/** The analyst's reading as the director carries it on: its case, its IMAGE as a `/channel` path, its BASE a build,
 * and a redo's `MODEL: other` (R32). */
export interface Read {
  readonly case: Reading['case'];
  readonly image?: string;
  readonly base?: string;
  readonly change?: string;
  readonly model?: 'other';
  /** The analyst's items (R28 as amended 2026-12-07), carried on after the rest of the reading. */
  readonly items?: readonly string[];
}

/** The build a history line is of: its name, a correction's (`b2e`, `b2e5`) cut to its build's (`b2`). */
const historyBuild = (line: string): string => (line.split(':')[0] ?? '').replace(/e\d*$/, '');

/**
 * The director's consult texts as every suite expects them, written out here rather than taken from the director's
 * code; tests/unit/image-generation-director.test.ts compares them with analystAsk, writerAsk, lookAsk and readAsLine,
 * so a change to the director that these do not follow fails the unit suite, not only this suite (the code review of
 * text-to-image step 4, R2-RELIABILITY-001: the writer's consult lost its build number and only the agent suite, not
 * run, would have said).
 *
 * The analyst's (R27, as amended after the A26 run of 2026-11-05): `classify`, the channel's history and its uploaded
 * images — each a header and a line per item, or ` none` — then each of the message's attachments on its own
 * `Attached to this message:` line, saying in words that the user sent it with the request (or the header with
 * ` none`), and the message, last, so the attachment sits next to the request.
 */
export function analystConsult(props: {
  readonly attached: readonly string[];
  readonly history: readonly string[];
  readonly uploads: readonly string[];
  readonly message: string;
}): string {
  const block = (header: string, items: readonly string[]): string[] =>
    items.length === 0 ? [`${header} none`] : [header, ...items];
  const sent = (path: string): string =>
    `${ATTACHED} ${path}${ATTACHED_SAID(IMAGE_FILE.test(path) ? 'image' : 'file')}`;
  return [
    'classify',
    ...block("History, the channel's builds, newest first:", [
      ...props.history,
      // R35: the oldest listed build, from two lines on; a correction's line, listed after its build's, names its build.
      ...(props.history.length < 2
        ? []
        : [`The first build, the oldest listed: ${historyBuild(props.history.at(-1) ?? '')}`]),
    ]),
    ...block('Uploaded images in this channel:', props.uploads),
    ...(props.attached.length === 0 ? [`${ATTACHED} none`] : props.attached.map(sent)),
    `Classify this request: ${props.message}`,
  ].join('\n');
}

/** The analyst's consult's attachment line's header, and what follows an attachment's path on it. */
const ATTACHED = 'Attached to this message:';
const ATTACHED_SAID = (what: 'image' | 'file'): string => ` — the user sent this ${what} with the request below`;

/** The analyst's lines (R28) as the director carries them on: CASE, then IMAGE or BASE, then CHANGE, then a redo's
 * `MODEL: other` (R32). */
export function analystLines(read: Read): string[] {
  const items = (read.items ?? []).map((item, i) => `ITEM ${String(i + 1)}: ${item}`);
  if (read.case === 'new') return ['CASE: new', ...items];
  const param = read.image === undefined ? `BASE: ${read.base ?? ''}` : `IMAGE: ${read.image}`;
  return [
    `CASE: ${read.case}`,
    param,
    `CHANGE: ${read.change ?? ''}`,
    ...(read.model === 'other' ? ['MODEL: other'] : []),
    ...items,
  ];
}

/** The writer's consult (R29), its parts. */
export interface WriterAsk {
  readonly step: 'caption' | 'instruct';
  /** A redo's base's seed and, when its ladder holds it, its rung; on another model, the rung its base ran on (R32). */
  readonly seed?: number;
  readonly pipeline?: string;
  readonly from?: string;
  /** The image an instruction edits. */
  readonly image?: string;
  readonly lines: readonly string[];
  /** A redo's earlier caption and shape, or instruction. */
  readonly earlier: readonly string[];
  /** The team's `Note:` lines (docs/plans/archive/image-team-decides.md R5). */
  readonly notes?: readonly string[];
  /** Why the writer is asked this again (docs/plans/archive/image-team-decides.md R10). */
  readonly again?: string;
  readonly message: string;
}

/** The writer's consult (R29): its step and a redo's notes; an instruction's image; the analyst's lines after their
 * header; a redo's earlier lines; the team's Note lines; the Asked again line of one asked again; then the message. */
export function writerConsult(ask: WriterAsk): string {
  const notes = [
    ...(ask.seed === undefined ? [] : [`seed=${String(ask.seed)}`]),
    ...(ask.pipeline === undefined ? [] : [`pipeline=${ask.pipeline}`]),
    ...(ask.from === undefined ? [] : [`from=${ask.from}`]),
  ];
  return [
    [ask.step, ...notes].join(' '),
    ...(ask.image === undefined ? [] : [`Image: ${ask.image}`]),
    'The analyst read the request as:',
    ...ask.lines,
    ...ask.earlier,
    ...(ask.notes ?? []),
    ...(ask.again === undefined ? [] : [`Asked again: ${ask.again}`]),
    `${ask.step === 'caption' ? 'Write the caption for this request: ' : 'Write the edit instruction for this request: '}${ask.message}`,
  ].join('\n');
}

/** The line of a consult asked again, its why captured (docs/plans/archive/image-team-decides.md R10): matches "Asked again: it
 * gives no caption" on a line of its own; rejects "asked again: x". Tester:
 * https://regex101.com/?regex=%5CnAsked%20again%3A%20(%5B%5E%5Cn%5D%2B)&testString=x%0AAsked%20again%3A%20it%20gives%20no%20caption%0Aasked%20again%3A%20x */
const AGAIN_LINE = /\nAsked again: ([^\n]+)/;

/**
 * The director's consults of the writer in one build, checked as R10 and R37 (c) give them and counted: the build's own
 * (`first`, none when the base's job is kept, R32), then one `correct` consult for each correction made, or one more
 * when the last choice could not be used; and after any of them, at most one more, the same text but for its Asked
 * again line (docs/plans/archive/image-team-decides.md R10). Returns how many times the build's own was asked: 0, 1 or 2.
 */
export function expectWriterAsks(
  id: string,
  asks: readonly string[],
  first: WriterAsk | undefined,
  corrections: number,
): number {
  const once = asks.filter((text) => !AGAIN_LINE.test(text));
  const correct = once.filter((text) => text.startsWith('correct '));
  expect(
    once.filter((text) => !text.startsWith('correct ')),
    `${id}: the writer had the analyst's reading, or no consult when the base's job is kept (R32)`,
  ).toEqual(first === undefined ? [] : [writerConsult(first)]);
  expect(
    [correct.length === corrections, correct.length === corrections + 1],
    `${id}: the writer's correct consults, ${String(correct.length)} for ${String(corrections)} corrections`,
  ).toContain(true);
  asks.forEach((text, i) => {
    if (AGAIN_LINE.test(text))
      expect(text.replace(AGAIN_LINE, ''), `${id}: asked again, the consult before it but for its why`).toBe(
        asks[i - 1],
      );
  });
  return asks.filter((text) => !text.startsWith('correct ')).length;
}

/** Each item's kind (docs/plans/archive/image-team-decides.md R2): placement when it says where a thing goes, else other. */
const itemKinds = (items: readonly string[]): ItemKind[] =>
  items.map((item) => (placementOf(item) === undefined ? 'other' : 'placement'));

/**
 * The notes a build's looks leave (docs/plans/archive/image-team-decides.md R2), one list a look, in order: from the director's
 * consults of the critic and the critic's answers alone, as the transcript gives them, each note of the model that drew
 * the picture looked at. A look the critic did not answer, or gave no verdict on, leaves none.
 */
export function lookNotes(channel: string, looks: readonly string[], answers: readonly string[]): ReadNote[][] {
  return looks.map((consult, i) => {
    const look = lookOf([{ text: consult }]);
    const { analysis, tries } = lookBodyOf(consult);
    const items = analysis.items ?? [];
    const { verdict, met, unmet } = judgementOf(answers[i] ?? '', items);
    if (verdict.kind === 'none') return [];
    const correction = tries?.tried.at(-1);
    const answered = tries?.looked.at(-1);
    const edits = correction === undefined ? look.generate === undefined : correction.approach === 'edit';
    const notes = outcomeNotes({
      picture: correction?.name ?? `b${String(look.n)}`,
      command: edits ? 'edit' : 'generate',
      rung: correction?.rung ?? look.generate ?? look.edit,
      kinds: itemKinds(items),
      marks: { met, unmet },
      accepted: verdict.kind === 'accept',
      ...(answered === undefined ? {} : { answered }),
    });
    return notes.map((n) => ({ ...n, evidence: n.evidence ?? [], origin: { channel } }));
  });
}

/** The most notes of a kind one read gives (docs/plans/archive/image-team-decides.md R4). */
const NOTES_READ = 50;

/** The `Note:` lines a consult must carry when the server holds `notes`, oldest first (docs/plans/archive/image-team-decides.md
 * R4, R5): the newest NOTES_READ of each kind counted in builds. */
export function expectedNoteLines(
  notes: readonly ReadNote[],
  commands: readonly NoteCommand[],
  kinds: readonly ItemKind[],
): string[] {
  const read = kinds.flatMap((kind) => notes.filter((n) => n.kind === `rung-${kind}`).slice(-NOTES_READ));
  return noteLines(buildsOf(read).counts, commands, kinds);
}

/** Each suite's server's notes as its builds' looks left them, oldest first: every build a suite sends is asserted by
 * assertBuild, and a suite's home is new, so this is all the server holds. */
const serverNotes = new WeakMap<AgentSuite, readonly ReadNote[]>();

/** Each `correct` consult's Note lines (docs/plans/archive/image-team-decides.md R4, R5): what the server held once the look it
 * follows was noted — `before` the build, then each of `noted`'s looks — of both commands and the kinds still missed. */
export function expectCorrectNotes(
  id: string,
  asks: readonly string[],
  before: readonly ReadNote[],
  noted: readonly (readonly ReadNote[])[],
): void {
  for (const text of asks.filter((t) => t.startsWith('correct '))) {
    const { body, notes } = correctAskOf(text);
    const looked = body.tries.looked.length;
    const unmet = body.tries.looked.at(-1)?.unmet ?? [];
    const held = [...before, ...noted.slice(0, looked).flat()];
    expect(notes, `${id}: the Note lines of the correction after look ${String(looked)}`).toEqual(
      expectedNoteLines(held, ['generate', 'edit'], kindsOfItems(itemKinds(body.analysis.items ?? []), unmet)),
    );
  }
}

/** White space, any run of it: matches "\n\n  " in "a\n\n  b"; rejects "ab". Tester:
 * https://regex101.com/?regex=%5Cs%2B&testString=a%0A%0A%20%20b%0Aab&flags=g */
const SPACES = /\s+/g;
/** A field of a record as the history line carries it: its white space runs made one space, trimmed. */
const flat = (value: unknown): string => String(value).replace(SPACES, ' ').trim();
/** The newest records the analyst's consult carries whatever the message names (R23); a named build's ride past them. */
const HISTORY_MAX = 8;

/** A build's image at the channel root, a build or a correction: matches "/channel/b2.png", "/channel/b2e.png" and
 * "/channel/b2e3.png"; rejects "/channel/x/b2.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2F(b%5Cd%2B(%3F%3Ae%5B2-5%5D%3F)%3F)%5C.png%24&testString=%2Fchannel%2Fb2.png%0A%2Fchannel%2Fb2e.png%0A%2Fchannel%2Fb2e3.png%0A%2Fchannel%2Fx%2Fb2.png */
const BUILD_PNG = /^\/channel\/(b\d+(?:e[2-5]?)?)\.png$/;

/** A correction's name and its build's: matches "b2e" (b2) and "b2e5"; rejects "b2". Tester:
 * https://regex101.com/?regex=%5E(b%5Cd%2B)e%5B2-5%5D%3F%24&testString=b2e%0Ab2e5%0Ab2 */
const CORRECTION = /^(b\d+)e[2-5]?$/;

/** Whether a history line says its picture was the one the user was shown: from the build's shown note (R48 (i)). */
export type Shown = 'shown' | 'not-shown';

/**
 * A build's record as its history line (R23, R27 as amended after the A26 run; R48 (i)), written out: builds by name,
 * never a path, and how each was made in words — `b<n>: drawn from scratch — caption: <prompt>`, `b<n>: made by editing
 * <b<k> or the uploaded image <file>> — instruction: <instruction>`, each then ` — the user asked: <request>` when the
 * record holds one; a critic's correction, `b<n>e` to `b<n>e5`, `b<n>e: the critic's correction of b<n>, made by
 * editing … — instruction: …` or `…, drawn again from scratch — caption: …`, with no request. Then, from the build's
 * shown note, ` — this is the picture the user was shown for b<n>` or ` — not the picture the user was shown for
 * b<n>`; with no note, a correction says it was shown and a build says nothing. `name` is the record's file.
 */
export function historyLineOf(name: string, record: Record<string, unknown>, shown?: Shown): string {
  const build = name.slice(0, -'.json'.length);
  const own = CORRECTION.exec(build)?.[1];
  const family = own ?? build;
  const mark = shown ?? (own === undefined ? undefined : 'shown');
  const words: Record<Shown, string> = {
    shown: ` — this is the picture the user was shown for ${family}`,
    'not-shown': ` — not the picture the user was shown for ${family}`,
  };
  const said = mark === undefined ? '' : words[mark];
  const request = record['request'];
  const asked =
    own === undefined && typeof request === 'string' && flat(request) !== ''
      ? ` — the user asked: ${flat(request)}`
      : '';
  const head = own === undefined ? `${build}: ` : `${build}: the critic's correction of ${own}, `;
  if (record['command'] === 'generate')
    return `${head}${own === undefined ? 'drawn from scratch' : 'drawn again from scratch'} — caption: ${flat(record['prompt'])}${asked}${said}`;
  const source = flat(record['source']);
  const from = BUILD_PNG.exec(source)?.[1] ?? `the uploaded image ${fileOf(source)}`;
  return `${head}made by editing ${from} — instruction: ${flat(record['instruction'])}${asked}${said}`;
}

/** A build's record at the channel root, its number and its correction's rank (0 the build, 1 `e`, k `e<k>`): matches
 * "b10.json", "b2e.json" and "b2e3.json"; rejects "b1-preview.json" and "b1e6.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)(e(%5B2-5%5D)%3F)%3F%5C.json%24&testString=b10.json%0Ab2e.json%0Ab2e3.json%0Ab1-preview.json%0Ab1e6.json */
const RECORD_NAME = /^b(\d+)(e([2-5])?)?\.json$/;

/** A build's shown note at the channel root: matches "b3-shown.json"; rejects "b3e-shown.json". Tester:
 * https://regex101.com/?regex=%5Eb(%5Cd%2B)-shown%5C.json%24&testString=b3-shown.json%0Ab3e-shown.json */
const SHOWN_NAME = /^b(\d+)-shown\.json$/;

/** A build's record at the channel root, parsed, read from inside the director's container. */
async function channelRecord(suite: AgentSuite, name: string): Promise<Record<string, unknown>> {
  return JSON.parse((await channelFile(suite, name)).toString('utf8')) as Record<string, unknown>;
}

/** A file at the channel root, as text, read from inside the director's container. */
async function channelText(suite: AgentSuite, name: string): Promise<string> {
  return (await channelFile(suite, name)).toString('utf8');
}

/** The shown picture of each build among `builds` whose note the root holds, by build number; a note that does not
 * name its build's picture fails the suite, since only the director writes one. */
async function shownNotes(
  suite: AgentSuite,
  root: readonly string[],
  builds: ReadonlySet<number>,
): Promise<Map<number, string>> {
  const notes = root.flatMap((name) => {
    const n = Number(SHOWN_NAME.exec(name)?.[1] ?? Number.NaN);
    return builds.has(n) ? [{ name, n }] : [];
  });
  return new Map(
    await Promise.all(
      notes.map(async ({ name, n }): Promise<[number, string]> => {
        const note = JSON.parse(await channelText(suite, name)) as Record<string, unknown>;
        const picture = note['shown'];
        if (
          typeof picture !== 'string' ||
          (picture !== `b${String(n)}` && CORRECTION.exec(picture)?.[1] !== `b${String(n)}`)
        )
          throw new Error(`${name} names no picture of b${String(n)}: ${JSON.stringify(note)}`);
        return [n, picture];
      }),
    ),
  );
}

/** A record's shown mark from its build's note: none without one, else whether the note names this picture. */
const markOf = (note: string | undefined, picture: string): Shown | undefined => {
  if (note === undefined) return undefined;
  return note === picture ? 'shown' : 'not-shown';
};

/** The history the director's analyst consult must carry (R23, R27): the channel root's newest eight records, by
 * number, a later correction before an earlier and each before its build's, and past them every record of each build
 * `message` names (R23 as amended 2026-12-07 and 2026-12-08: b3.json and b3e.json for "In b3.png, …" or "In b3e.png,
 * …"); then (R48 (i)) each build's shown picture moved first
 * among its build's records, and every record of a build with a shown note marked shown or not. */
async function channelHistory(suite: AgentSuite, message: string): Promise<string[]> {
  const named = new Set(namedImages(message).map((png) => Number.parseInt(png.slice('b'.length), 10)));
  const root = await channelRoot(suite);
  const records = root
    .map((name) => ({ name, head: RECORD_NAME.exec(name) }))
    .flatMap(({ name, head }) => {
      if (head === null) return [];
      const rank = head[2] === undefined ? 0 : Number(head[3] ?? 1);
      return [{ name, picture: name.slice(0, -'.json'.length), n: Number(head[1]), rank }];
    })
    .sort((a, b) => b.n - a.n || b.rank - a.rank)
    .filter((r, i) => i < HISTORY_MAX || named.has(r.n));
  const shown = await shownNotes(suite, root, new Set(records.map((r) => r.n)));
  const ordered = records
    .map((r, i) => ({ ...r, i, first: shown.get(r.n) === r.picture ? 0 : 1 }))
    .sort((a, b) => b.n - a.n || a.first - b.first || a.i - b.i);
  return Promise.all(
    ordered.map(async (r) => {
      const note = shown.get(r.n);
      const mark = markOf(note, r.picture);
      return historyLineOf(r.name, await channelRecord(suite, r.name), mark);
    }),
  );
}

/** An image an edit reads, PNG or JPEG by extension, any case: matches "a.PNG" and "b.jpeg"; rejects "c.gif". Tester:
 * https://regex101.com/?regex=%5C.(%3F%3Apng%7Cjpe%3Fg)%24&testString=a.PNG%0Ab.jpeg%0Ac.gif&flags=i */
const IMAGE_FILE = /\.(?:png|jpe?g)$/i;
/** An upload's file, in its own folder at the channel root (agent-files R9): matches
 * "/channel/upload-0123456789abcdef/mug.png"; rejects "/channel/upload-x/mug.png" and "/channel/b1.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2Fupload-%5B0-9a-f%5D%7B16%7D%5C%2F%5B%5E%2F%5D%2B%24&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fmug.png%0A%2Fchannel%2Fupload-x%2Fmug.png%0A%2Fchannel%2Fb1.png */
const UPLOADED_FILE = /^\/channel\/upload-[0-9a-f]{16}\/[^/]+$/;

/** The channel's uploaded images (R27), each `upload-<16 hex>/` folder's PNG and JPEG files, in the director's order:
 * the folders by name, then each folder's files by name — the same as the paths' code-unit order. */
async function channelUploads(suite: AgentSuite): Promise<string[]> {
  const container = containerOf(suite.home, suite.channel, 'director-1');
  const { stdout } = await run(
    'docker',
    ['exec', container, 'find', '/channel', '-mindepth', '2', '-maxdepth', '2', '-type', 'f'],
    {
      env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
      timeout: DOCKER_MS,
      killSignal: 'SIGKILL',
    },
  );
  return stdout
    .split('\n')
    .filter((l) => UPLOADED_FILE.test(l) && IMAGE_FILE.test(l))
    .sort(byCodeUnit);
}

/** A build image's name from its channel path: matches "/channel/b3.png" and "/channel/b3e2.png"; rejects an upload's
 * "/channel/upload-0123456789abcdef/a.png". Tester:
 * https://regex101.com/?regex=%5E%5C%2Fchannel%5C%2F(b%5Cd%2B(%3F%3Ae%5B2-5%5D%3F)%3F)%5C.png%24&testString=%2Fchannel%2Fb3.png%0A%2Fchannel%2Fb3e2.png%0A%2Fchannel%2Fupload-0123456789abcdef%2Fa.png */
const BUILD_IMAGE_PATH = /^\/channel\/(b\d+(?:e[2-5]?)?)\.png$/;

/** The critic's look's lead (R30 as amended 2026-12-07): the picture's preview and, for one made by editing a build's
 * image, that image's preview second. */
function lookLead(b: string, edited: string | undefined): string {
  const source = BUILD_IMAGE_PATH.exec(edited ?? '')?.[1];
  if (source === undefined) return `Call look_at once with exactly /channel/${b}-preview.png and nothing else.`;
  return `Call look_at once with exactly /channel/${b}-preview.png and /channel/${source}-preview.png, in that order, and nothing else: judge the first; the second is the picture it was edited from, to see what changed.`;
}

/** The critic's first consult (R13, R30): the step, build and rungs; the previews and the message; the analyst's lines;
 * and for an edit's build the image it edited. */
export const criticConsult = (
  b: string,
  message: string,
  rungs: string,
  lines: readonly string[],
  edited?: string,
): string =>
  [
    `look ${b} ${rungs}`,
    `${lookLead(b, edited)} The user asked for: ${message}`,
    'The analyst read the request as:',
    ...lines,
    ...(edited === undefined ? [] : [`Edited image: ${edited}`]),
  ].join('\n');

/** A path's last segment. */
const fileOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** An image as the reply names it (R31): an upload's as `your upload <file>`, a build's by its file. */
const imageWords = (path: string): string => (UPLOADED_FILE.test(path) ? `your upload ${fileOf(path)}` : fileOf(path));
/** A CHANGE as the reply says it: `with no change` for none, else `with a change: <it>`, its full stops cut. */
function changeWords(change: string): string {
  if (change.toLowerCase() === 'none') return 'with no change';
  const units = Array.from({ length: change.length }, (_, i) => change.charAt(i));
  return `with a change: ${change.slice(0, units.findLastIndex((c) => c !== '.') + 1)}`;
}

/** The reply's first line (R31), written out: the case in words and its parameters; `edited` a redo-edit's image; a
 * redo on another model says so (R32). */
export function readAs(read: Read, edited?: string): string {
  if (read.case === 'new') return 'Read as: a new picture.';
  if (read.case === 'edit-build' || read.case === 'edit-upload')
    return `Read as: an edit of ${imageWords(read.image ?? '')}.`;
  const change = changeWords(read.change ?? '');
  const again = read.model === 'other' ? 'again on another model' : 'again';
  if (read.case === 'redo-generate') return `Read as: ${read.base ?? ''} drawn ${again} ${change}.`;
  return `Read as: the edit ${read.base ?? ''} made ${again} ${change}, on ${imageWords(edited ?? '')}.`;
}

/** The reply's line for a redo run on another model (R32), written out: the rung it ran on, its base's, and what was
 * kept — the caption (a redo-generate's) or the instruction (a redo-edit's) and the seed when nothing else changed. */
export function switchedLine(read: Read, used: string, instead: string): string {
  const generated = read.case !== 'redo-edit';
  const kept = (read.change ?? '').toLowerCase() === 'none';
  const same = generated ? 'same caption and seed.' : 'same instruction and seed.';
  return `${generated ? 'Drawn' : 'Edited'} again on ${used} instead of ${instead}, ${kept ? same : 'same seed, with the change.'}`;
}

/** What the reply says (R15), written out here; the unit suite compares it with the director's reply. */
export interface ReplyProps {
  /** How the request was read (R31), the reply's first line. */
  readonly readAs: string;
  /** The ladder of the command the user asked for. */
  readonly ladder: OfferedLadder;
  readonly first: string;
  readonly used: string;
  readonly seconds: string;
  /** The rung aimed at, when it is over the budget and another ran. */
  readonly asked?: string;
  /** The writer gave no quality line. */
  readonly noQuality: boolean;
  /** A redo on another model's line (R32), right after the first. */
  readonly switched?: string;
}

/** Whether a rung can run here, as the reply says it (R15): over the budget, or within it with its models not on this
 * machine (R6). */
function availability(rung: OfferedLadder['rungs'][number], budgetGiB: number): string {
  if (rung.fits) return 'available';
  if (rung.peakGiB > budgetGiB) return `needs ${String(rung.peakGiB)} GiB, this machine has ${String(budgetGiB)} GiB`;
  return 'its models are not downloaded on this machine';
}

/** A rung's time as the reply says it (R26): this host's beside the studio's benchmark, or that it has not run here. */
function timeWords(rung: OfferedLadder['rungs'][number]): string {
  const benchmark = `${String(rung.benchmarkSeconds)} s on the M3 Ultra studio benchmark`;
  if (rung.hostSeconds === undefined) return `not yet run here (${benchmark})`;
  const runs = rung.hostRuns === 1 ? '1 run' : `${String(rung.hostRuns)} runs`;
  return `about ${String(rung.hostSeconds)} s here (${runs}; ${benchmark})`;
}

/** The reply's lines (R15) for a build the critic accepted, or gave no verdict on, at its first look — no correction —
 * no call of which was refused, the rung aimed at over the budget if another ran. */
export function expectedReply(props: ReplyProps): string[] {
  const { ladder } = props;
  const rung = (value: string) => {
    const found = ladder.rungs.find((r) => r.value === value);
    if (found === undefined) throw new Error(`the ladder has no rung ${value}`);
    return found;
  };
  const used = rung(props.used);
  const budget = String(ladder.budgetGiB);
  const asked = props.asked === undefined ? undefined : rung(props.asked);
  const others = ladder.rungs
    .filter((r) => r.value !== used.value)
    .map((r) => {
      const here = availability(r, ladder.budgetGiB);
      return `- ${r.value}: ${String(r.steps)} steps, about ${String(r.peakGiB)} GiB, ${timeWords(r)} — ${here}`;
    });
  return [
    props.readAs,
    ...(props.switched === undefined ? [] : [props.switched]),
    props.first,
    `Made with ${used.value} (${String(used.steps)} steps) in ${props.seconds} s; it holds about ${String(used.peakGiB)} GiB of memory.`,
    ...(asked === undefined
      ? []
      : [
          `${asked.value} was asked for, but it needs ${String(asked.peakGiB)} GiB and this machine has ${budget} GiB for it.`,
        ]),
    ...(props.noQuality ? ['The writer gave no quality line, so the default was used.'] : []),
    ...(others.length === 0
      ? []
      : ['Also here, faster to better:', ...others, 'Say "higher quality" or "faster", or name one, to use another.']),
  ];
}

/** The critic's line of a reply with no correction, as the director makes it from the critic's answer (R15). */
function firstLine(answer: string): string {
  const seen = seenOf(answer);
  if (verdictOf(answer).kind === 'accept') return seen ?? 'The critic accepted the image.';
  return `${seen ?? 'The critic looked at the image'} — the critic gave no verdict, so the image stands as drawn.`;
}

/** The verdict line of a reply after corrections (R37 (c) as amended 2026-12-07): ACCEPT naming the picture, or plainly
 * not what was asked. Matches "ACCEPT: b3e2, after 2 corrections." and "REVISE: not what you asked for — after 5 …";
 * rejects "ACCEPT". Tester:
 * https://regex101.com/?regex=%5E(%3F%3AACCEPT%3A%20(b%5Cd%2Be%5B2-5%5D%3F)%2C%20after%20%5Cd%20corrections%3F%5C.%7CREVISE%3A%20not%20what%20you%20asked%20for%20%E2%80%94%20.*%2C%20(b%5Cd%2B(%3F%3Ae%5B2-5%5D%3F)%3F)%5C.png%3B%20it%20is%20not%20what%20you%20asked%20for%5C.)%24&testString=ACCEPT%3A%20b3e2%2C%20after%202%20corrections.%0AREVISE%3A%20not%20what%20you%20asked%20for%20%E2%80%94%20after%205%20corrections%20x.%20The%20picture%20shown%20is%20the%20closest%20attempt%2C%20b3e3.png%3B%20it%20is%20not%20what%20you%20asked%20for.%0AACCEPT */
const STATUS_LINE =
  /^(?:ACCEPT: (b\d+e[2-5]?), after \d corrections?\.|REVISE: not what you asked for — .*, (b\d+(?:e[2-5]?)?)\.png; it is not what you asked for\.)$/;

/** The reply's lines in the run's stdout: from the line that is its first to the first `file:` line after it. */
function replyOf(stdout: string, first: string, id: string): string[] {
  const lines = stdout.split('\n');
  const start = lines.indexOf(first);
  expect(start, `${id}: the reply opens with ${first}\n${stdout}`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l.startsWith('file: '));
  return end === -1 ? lines.slice(start) : lines.slice(start, end);
}

/** The reply's second line (R15): the rung, its steps, the seconds and the peak. Matches "Made with fixture-default (4
 * steps) in 0 s; it holds about 0.5 GiB of memory."; rejects "Made with x in 0 s". Tester:
 * https://regex101.com/?regex=%5EMade%20with%20(%5CS%2B)%20%5C(%5Cd%2B%20steps%5C)%20in%20%5Cd%2B(%3F%3A%5C.%5Cd%2B)%3F%20s%3B%20it%20holds%20about%20%5Cd%2B(%3F%3A%5C.%5Cd)%3F%20GiB%20of%20memory%5C.%24&testString=Made%20with%20fixture-default%20(4%20steps)%20in%200%20s%3B%20it%20holds%20about%200.5%20GiB%20of%20memory.%0AMade%20with%20x%20in%200%20s */
const MADE = /^Made with (\S+) \(\d+ steps\) in \d+(?:\.\d+)? s; it holds about \d+(?:\.\d)? GiB of memory\.$/;

/**
 * The rungs the director's critic consult names after `look <b> ` on its first line (docs/plans/archive/image-generation.md
 * R13: `generate=<id> edit=<id> …`), or '' when the line is not `look <b> ` and tokens; the director's own reading,
 * lookOf, must accept them as its own, naming the same build.
 */
function consultRungs(text: string, b: string): string {
  const line = text.split('\n')[0] ?? '';
  const prefix = `look ${b} `;
  if (!line.startsWith(prefix)) return '';
  expect(lookOf([{ text }]).n, `the critic's consult names ${b}`).toBe(Number(b.slice(1)));
  return line.slice(prefix.length);
}

/** Whether a case's build runs generate (new and redo-generate) or the user's edit (the rest), R29. */
const generates = (kase: Reading['case']): boolean => kase === 'new' || kase === 'redo-generate';

/** The module calls of one build: the generate (a generate's alone) or the user's edit, then one call per correction
 * by its approach — an edit, or a generate for a picture drawn again — each the artist's and each exiting 0. */
function expectCalls(
  log: ReturnType<typeof daemonLog>,
  props: BuildProps,
  approaches: readonly string[],
): { readonly edits: ReturnType<typeof pluginCalls> } {
  const { id } = props;
  const generate = generates(props.reading.case);
  const edits = pluginCalls(log, 'edit');
  const redraws = approaches.filter((a) => a === 'redraw').length;
  const generated = (generate ? 1 : 0) + redraws;
  expect(
    pluginCalls(log, 'generate').map((c) => [c.agent, c.exitCode]),
    `${id}: ${generate ? 'one generate' : 'no generate for an edit'} and one per picture drawn again, by the artist (R37)`,
  ).toEqual(Array.from({ length: generated }, () => ['artist-1', 0]));
  expect(
    edits.map((e) => [e.agent, e.exitCode]),
    `${id}: the user's edit and one per edit correction, every edit the artist's (R37)`,
  ).toEqual(Array.from({ length: (generate ? 0 : 1) + approaches.length - redraws }, () => ['artist-1', 0]));
  // The artist chooses by `fits` (R14): no call of the build names a rung the launch cannot hold (R5).
  expect(
    log.filter((r) => r['event'] === 'module.insufficient_resources'),
    `${id}: no call refused insufficient_resources`,
  ).toEqual([]);
  return { edits };
}

/** A redo's base, read from the channel before the send (R29): its record's seed, rung, and earlier specification. */
interface Base {
  readonly seed: number;
  readonly pipeline: string;
  readonly record: Record<string, unknown>;
}

/** The record's own fields: its keys, image, seed, request, case and base, rung's models and steps, and what it was
 * drawn from. */
function expectRecord(
  props: BuildProps,
  record: Record<string, unknown>,
  png: Buffer,
  from: { readonly source?: string; readonly shape?: string; readonly seed: number },
): void {
  const { id, reading } = props;
  const base = 'base' in reading ? reading.base : undefined;
  expect(Object.keys(record), `${id}: the record's fields, the engine's`).toEqual(
    recordKeys(record['command'], base !== undefined),
  );
  expect(record['image_sha256'], `${id}: the record names its image`).toBe(
    createHash('sha256').update(png).digest('hex'),
  );
  expect(record['seed'], `${id}: the seed is the build number, or a redo's base's`).toBe(from.seed);
  expect(
    [record['request'], record['case'], record['base']],
    `${id}: the record's request, case and base (R29)`,
  ).toEqual([commandText(flat(props.message)), reading.case, base]);
  expect(
    { models: record['models'], steps: record['steps'] },
    `${id}: the record names its rung's models and steps`,
  ).toEqual(rungRecord(props.pack, String(record['command']), record['pipeline']));
  if (from.source !== undefined) {
    expect([record['command'], record['source']], `${id}: the edit's record and its source`).toEqual([
      'edit',
      from.source,
    ]);
    const instruction = record['instruction'];
    expect(typeof instruction === 'string' && instruction !== '', `${id}: the edit's instruction`).toBe(true);
    return;
  }
  // The shape is the writer's judgment (R7, amended 2026-11-04): the record's aspect is the shape its answer named,
  // never a value pinned here, so a writer that calls a sailboat landscape is not a red gate.
  expect([record['command'], record['aspect']], `${id}: the generate's record, the writer's shape`).toEqual([
    'generate',
    from.shape ?? '(the writer named no shape)',
  ]);
  // The writer's caption, as generate received it: present, no leading dash, within the command's bound.
  const prompt = String(record['prompt']);
  expect(
    prompt.length > 0 && prompt.length <= TEXT_MAX && !prompt.startsWith('-'),
    `${id}: the caption ${prompt}`,
  ).toBe(true);
}

/** The writer's quality as the director reads it (R12): its word, or `none` for no line. */
function writerQuality(answer: string, edit: boolean): Quality | 'none' {
  const read = edit ? qualityOf(answer) : captionHeader(answer);
  return read === undefined || !read.stated ? 'none' : read.quality;
}

/** A case that knows its offer: the critic's consult line and the reply, every line (R13, R15, R17, R31, R32). */
function expectOffered(
  props: BuildProps,
  e: Expectation,
  seen: {
    lookConsult: string;
    writerAnswer: string;
    criticAnswer: string;
    reply: string[];
    readAs: string;
    /** No writer was consulted (R32): the director's quality is the default. */
    kept: boolean;
    switched?: string;
  },
): void {
  const { id, n } = props;
  const isEdit = !generates(props.reading.case);
  const quality = seen.kept ? 'default' : writerQuality(seen.writerAnswer, isEdit);
  expect(e.qualities, `${id}: the writer's quality line ${quality}`).toContain(quality);
  expect(lookOf([{ text: seen.lookConsult }]), `${id}: the critic's consult line`).toEqual({
    n,
    ...(isEdit ? {} : { generate: e.used }),
    edit: isEdit ? e.used : e.critic,
    seconds: e.seconds,
    quality,
    ...(e.asked === undefined ? {} : { asked: e.asked }),
    ...(e.instead === undefined ? {} : { instead: e.instead }),
    refused: [],
  });
  expect(seen.reply, `${id}: the reply's lines`).toEqual(
    expectedReply({
      readAs: seen.readAs,
      ladder: isEdit ? e.ladders.edit : e.ladders.generate,
      first: firstLine(seen.criticAnswer),
      used: e.used,
      seconds: e.seconds,
      ...(e.asked === undefined ? {} : { asked: e.asked }),
      noQuality: quality === 'none',
      ...(seen.switched === undefined ? {} : { switched: seen.switched }),
    }),
  );
}

/** The analyst's consult's attachments: the path on each of its `Attached to this message:` lines, the words after it
 * taken off — none for the header's ` none`. */
function attachedOf(ask: string): string[] {
  const said = [ATTACHED_SAID('image'), ATTACHED_SAID('file')];
  return ask
    .split('\n')
    .filter((l) => l.startsWith(`${ATTACHED} `) && l !== `${ATTACHED} none`)
    .map((l) => {
      const path = l.slice(ATTACHED.length + 1);
      const end = said.find((s) => path.endsWith(s)) ?? '';
      return path.slice(0, path.length - end.length);
    });
}

/** A build's image or an upload as the analyst may write it, as the director checks it: a `/channel` path. */
function canonicalImage(value: string): string {
  const path = value.startsWith('/channel/') ? value : `/channel/${value}`;
  return UPLOADED_FILE.test(path) || path.endsWith('.png') ? path : `${path}.png`;
}

/** A build as the analyst may write it for BASE, as the director checks it: `b<n>` or `b<n>e`. */
function canonicalBase(value: string): string {
  const name = value.startsWith('/channel/') ? value.slice('/channel/'.length) : value;
  return name.replace(/\.(?:png|json)$/, '');
}

/** A redo's reading. */
type RedoAnalysis = Extract<Analysis, { readonly base: string }>;

/**
 * A redo's reading as the director takes it (R28, as amended after the A26 run of 2026-11-05): its two corrections,
 * by the director's own correctedRedo, from the channel's records of the base and, for a `b<n>e`, of `b<n>` — each
 * read when the channel root holds it. A workflow's channel is new, with no earlier build to redo.
 */
async function takenRedo(props: BuildProps, analysis: RedoAnalysis): Promise<RedoAnalysis> {
  if (props.channelOf !== undefined) return analysis;
  const root = new Set(await channelRoot(props.suite));
  const own = analysis.base.endsWith('e') ? analysis.base.slice(0, -1) : analysis.base;
  const names = [...new Set([analysis.base, own])].filter((name) => root.has(`${name}.json`));
  const read = await Promise.all(
    names.map(async (name) => [name, (await channelRecord(props.suite, `${name}.json`))['command']] as const),
  );
  const commands = new Map(
    read.flatMap(([name, command]) => (command === 'generate' || command === 'edit' ? [[name, command] as const] : [])),
  );
  return correctedRedo(analysis, props.message, commands).analysis;
}

/** An edit's reading. */
type EditAnalysis = Extract<Analysis, { readonly image: string }>;

/**
 * An edit's reading as the director takes it (R28, as amended after the third A26 run of 2026-11-05; R35), in the
 * director's order (checkedAnalysis): first the director's own attachedEdit — an edit-build beside one attached image,
 * the message naming no build, is edit-upload of the attachment — then its uploadNamedBuild (an upload named as a
 * build's picture that no upload the channel holds is that build's; the gate at c437a922f), then its correctedEdit,
 * from its image and the
 * channel root's files. A workflow's channel is new, with no earlier build: its root holds none the correction reads.
 * *(attachedEdit added 2026-12-07: the A14 run at 3350bd23 failed upload-b on an edit-build b1 beside mug.png, which
 * the director takes as edit-upload.)*
 */
async function takenEdit(
  props: BuildProps,
  analysis: EditAnalysis,
  attached: readonly string[],
  uploads: readonly string[],
): Promise<EditAnalysis> {
  const held = new Set(props.channelOf === undefined ? await channelRoot(props.suite) : []);
  const named = uploadNamedBuild(attachedEdit(analysis, attached, props.message).analysis, held, new Set(uploads));
  return correctedEdit(named.analysis, held).analysis;
}

/** The analyst's reading as the director takes it: a redo's and an edit's corrected, a new picture's as read;
 * `attached` the attachments' paths the analyst's consult named. */
async function takenAnalysis(
  props: BuildProps,
  analysis: Analysis,
  attached: readonly string[],
  uploads: readonly string[],
): Promise<Analysis> {
  if ('base' in analysis) return takenRedo(props, { ...analysis, base: canonicalBase(analysis.base) });
  if ('image' in analysis) return takenEdit(props, analysis, attached, uploads);
  return analysis;
}

/**
 * The analyst's consult and its answer (R27, R28): the consult its text exactly, from what was attached, the history
 * and the uploads read before the send; the answer read by the director's own parser and, for a redo or an edit,
 * corrected from the channel as the director corrects it — the case the scenario expects, with its IMAGE or BASE; returned as the
 * director carries it on.
 */
async function expectAnalysis(
  props: BuildProps,
  seen: {
    readonly ask: string;
    readonly answer: string;
    readonly past: readonly string[];
    readonly uploads: readonly string[];
  },
): Promise<Read> {
  const { id, message, reading } = props;
  const attached = attachedOf(seen.ask);
  const patterns = props.attached ?? [];
  expect(attached.length, `${id}: the analyst's consult names each attachment`).toBe(patterns.length);
  patterns.forEach((pattern, i) => {
    expect(attached[i], `${id}: attachment ${String(i + 1)}`).toMatch(pattern);
  });
  const uploads = [...seen.uploads, ...attached.filter((a) => IMAGE_FILE.test(a))].sort(byCodeUnit);
  expect(seen.ask, `${id}: the analyst had the message, its attachments, the history and the uploads`).toBe(
    analystConsult({ attached, history: seen.past, uploads, message }),
  );
  const parsed = analysisOf(seen.answer);
  if (!parsed.ok) throw new Error(`${id}: the analyst's answer does not parse: ${parsed.why}\n${seen.answer}`);
  const analysis = await takenAnalysis(props, parsed.analysis, attached, uploads);
  expect(analysis.case, `${id}: the director took the message as ${reading.case}: ${seen.answer}`).toBe(reading.case);
  if ('image' in analysis) {
    const image = canonicalImage(analysis.image);
    if (reading.case === 'edit-build') expect(image, `${id}: the analyst's IMAGE`).toBe(reading.image);
    if (reading.case === 'edit-upload') expect(image, `${id}: the analyst's IMAGE`).toMatch(reading.image);
    return { case: analysis.case, image, change: analysis.change, ...itemsOf(analysis) };
  }
  if ('base' in analysis) return redoRead(props, analysis, seen.answer);
  return { case: 'new', ...itemsOf(analysis) };
}

/** A reading's items as Read carries them: absent when the analyst gave none. */
const itemsOf = (analysis: Analysis): Pick<Read, 'items'> =>
  analysis.items === undefined || analysis.items.length === 0 ? {} : { items: analysis.items };

/** A redo's reading as the director took it: its BASE the scenario's, and its MODEL line — `other` with no other
 * change for a redo on another model (R32), none for any other redo. */
function redoRead(props: BuildProps, analysis: RedoAnalysis, answer: string): Read {
  const { id, reading } = props;
  if ('base' in reading) expect(analysis.base, `${id}: the BASE the director took`).toBe(reading.base);
  const other = 'other' in reading ? reading.other : undefined;
  expect(
    { model: analysis.model ?? 'none', ...(other === undefined ? {} : { change: analysis.change.toLowerCase() }) },
    `${id}: the analyst's MODEL line: ${answer}`,
  ).toEqual(other === undefined ? { model: 'none' } : { model: 'other', change: other.change });
  return {
    case: analysis.case,
    base: analysis.base,
    change: analysis.change,
    ...(analysis.model === undefined ? {} : { model: analysis.model }),
    ...itemsOf(analysis),
  };
}

/** The writer's consult the director must send for a reading (R29): a redo's notes and earlier lines from its base. */
function expectedWriterAsk(props: BuildProps, read: Read, base: Base | undefined): WriterAsk {
  const lines = analystLines(read);
  const { message, reading } = props;
  const step = generates(reading.case) ? 'caption' : 'instruct';
  const command = step === 'caption' ? 'generate' : 'edit';
  const onLadder =
    base !== undefined && manifestLadder(props.pack, command).rungs.some((r) => r.value === base.pipeline);
  const notes =
    base === undefined
      ? {}
      : {
          seed: base.seed,
          ...(onLadder ? { pipeline: base.pipeline } : {}),
          ...(read.model === 'other' ? { from: base.pipeline } : {}),
        };
  const image = reading.case === 'redo-edit' ? reading.on : read.image;
  return {
    step,
    ...notes,
    ...(image === undefined ? {} : { image }),
    lines,
    earlier: earlierLines(reading, base),
    message,
  };
}

/** A redo's earlier lines in the writer's consult (R29): its base's caption and shape, or its instruction. */
function earlierLines(reading: Reading, base: Base | undefined): string[] {
  if (base === undefined) return [];
  if (reading.case === 'redo-generate')
    return [`Earlier caption: ${flat(base.record['prompt'])}`, `Earlier shape: ${flat(base.record['aspect'])}`];
  return [`Earlier instruction: ${flat(base.record['instruction'])}`];
}

/** What a build's assertions read from the channel before the send: the critic's look_at count, the history and the
 * uploads the analyst's consult must carry (R23, R27), and a redo's base (R29) — a workflow's channel is new, with
 * none. */
async function beforeSend(
  props: BuildProps,
): Promise<{ looked: number; past: string[]; uploads: string[]; base: Base | undefined }> {
  const { suite, reading } = props;
  if (props.channelOf !== undefined) return { looked: 0, past: [], uploads: [], base: undefined };
  const record = 'base' in reading ? await channelRecord(suite, `${reading.base}.json`) : undefined;
  return {
    looked: lookAts(suite, suite.channel),
    past: await channelHistory(suite, props.message),
    uploads: await channelUploads(suite),
    base:
      record === undefined ? undefined : { seed: Number(record['seed']), pipeline: String(record['pipeline']), record },
  };
}

/**
 * A redo on another model's own record and consult line (R32): the build ran on a rung of its command's ladder that is
 * not its base's, which the critic's consult names as `instead`; on its base's seed; and with no change, on its base's
 * caption and shape (a redo-generate) or instruction and source (a redo-edit) exactly. Returns the reply's switch line
 * as the director must write it.
 */
function expectSwitched(
  props: BuildProps,
  read: Read,
  base: Base,
  seen: { readonly own: Record<string, unknown>; readonly look: ReturnType<typeof lookOf>; readonly kept: boolean },
): string {
  const { id } = props;
  const { own, look } = seen;
  const command = generates(props.reading.case) ? 'generate' : 'edit';
  const rungs = manifestLadder(props.pack, command).rungs.map((r) => r.value);
  const ran = String(own['pipeline']);
  expect(
    { onLadder: rungs.includes(ran), another: ran !== base.pipeline, instead: look.instead, consult: look[command] },
    `${id}: ${ran}, a rung of ${command}'s ladder other than ${base.pipeline}, b${String(props.n)}'s own record's`,
  ).toEqual({ onLadder: true, another: true, instead: base.pipeline, consult: ran });
  const job = command === 'generate' ? ['prompt', 'aspect'] : ['instruction', 'source'];
  const fields = (r: Record<string, unknown>, keys: readonly string[]) => keys.map((k) => r[k]);
  const what = seen.kept ? `the base's seed and ${job.join(' and ')}, exactly` : "the base's seed";
  expect(fields(own, ['seed', ...(seen.kept ? job : [])]), `${id}: ${what}`).toEqual([
    base.seed,
    ...(seen.kept ? fields(base.record, job) : []),
  ]);
  return switchedLine(read, ran, base.pipeline);
}

/**
 * The reply (R15, R31, R32, R37 (c) as amended 2026-12-07): its first line says how the request was read, exactly; a
 * redo on another model's second says the switch, its own record — b<n>.json — checked by expectSwitched; then the
 * critic's line: with no correction the first look's, exactly, and a case that knows its offer asserts every line
 * (expectOffered); after corrections the last look's SEEN line and the verdict line naming the headline picture. The
 * Made with line names the rung the build's command ran on, the one the critic's consult carries.
 */
async function expectReply(
  props: BuildProps,
  seen: {
    readonly stdout: string;
    readonly read: Read;
    readonly image: string | undefined;
    readonly base: Base | undefined;
    readonly kept: boolean;
    readonly lookConsult: string;
    readonly writerAnswer: string;
    readonly criticAnswer: string;
    readonly corrections: readonly string[];
    readonly headline: string;
    readonly record: Record<string, unknown>;
  },
): Promise<{ readonly reply: string[]; readonly rung: string | undefined }> {
  const { id } = props;
  const { read, base, record, corrections, headline } = seen;
  const b = `b${String(props.n)}`;
  const first = readAs(read, seen.image);
  const reply = replyOf(seen.stdout, first, id);
  const look = lookOf([{ text: seen.lookConsult }]);
  const rung = seen.image === undefined ? look.generate : look.edit;
  // Read only for a redo on another model: a workflow's build runs on a channel of its own, which channelRecord does
  // not read.
  const switchedOf = async (on: Base): Promise<string> =>
    expectSwitched(props, read, on, {
      own: headline === b ? record : await channelRecord(props.suite, `${b}.json`),
      look,
      kept: seen.kept,
    });
  const switched = read.model === 'other' && base !== undefined ? await switchedOf(base) : undefined;
  if (switched !== undefined) expect(reply[1], `${id}: the reply's second line says the switch`).toBe(switched);
  const at = switched === undefined ? 1 : 2;
  const verdict = verdictOf(seen.criticAnswer).kind;
  const looped = corrections.length > 0 || verdict === 'revise' || verdict === 'redraw';
  if (!looped) expect(reply[at], `${id}: the critic's line`).toBe(firstLine(seen.criticAnswer));
  else {
    const last = corrections.at(-1) ?? b;
    expect(reply[at], `${id}: the critic's last look's line`).toBe(
      seenOf(seen.criticAnswer) ?? `The critic looked at ${last}.`,
    );
    const status = STATUS_LINE.exec(reply[at + 1] ?? '');
    expect(status?.[1] ?? status?.[2], `${id}: the verdict line names the headline: ${reply.join('\n')}`).toBe(
      headline,
    );
  }
  expect(
    MADE.exec(reply.find((l) => MADE.test(l)) ?? '')?.[1],
    `${id}: the reply's Made with line names the build's rung: ${reply.join('\n')}`,
  ).toBe(rung);
  if (headline === b) expect(record['pipeline'], `${id}: the returned record's rung`).toBe(rung);
  if (props.expect !== undefined && !looped)
    expectOffered(props, props.expect, {
      lookConsult: seen.lookConsult,
      writerAnswer: seen.writerAnswer,
      criticAnswer: seen.criticAnswer,
      reply,
      readAs: first,
      kept: seen.kept,
      ...(switched === undefined ? {} : { switched }),
    });
  return { reply, rung };
}

/**
 * The corrections a build made (R37 (c) as amended 2026-12-07), from the transcript: the director asks the artist for
 * the build's command, then `correct` once per correction, then `finish`; the artist answers `drew`, then each
 * correction by the director's own strict reader, then `kept`. At most CORRECTIONS_MAX. Returns each correction's
 * approach, in order.
 */
function expectCorrections(
  id: string,
  n: number,
  command: string,
  asks: readonly string[],
  answers: readonly string[],
): string[] {
  const k = asks.filter((t) => t.startsWith('correct ')).length;
  expect(k, `${id}: at most ${String(CORRECTIONS_MAX)} corrections`).toBeLessThanOrEqual(CORRECTIONS_MAX);
  expect(
    asks.map((t) => t.split(' ')[0]),
    `${id}: the director asks the artist to draw, to correct each time, then to finish`,
  ).toEqual([command, ...Array.from({ length: k }, () => 'correct'), 'finish']);
  expect(answers.length, `${id}: the artist answered each`).toBe(k + 2);
  expect([answers[0]?.split(' ')[0], answers.at(-1)?.split('\n')[0]], `${id}: drew, then kept`).toEqual([
    'drew',
    `kept b${String(n)}`,
  ]);
  return answers.slice(1, -1).map((answer, i) => {
    const approach = answer.startsWith('redrew ') ? 'redraw' : 'edit';
    const made = correctedOf(answer, correctionName(n, i + 1), correctionSeed(n, i + 1), approach);
    expect(made.ok, `${id}: correction ${String(i + 1)} was made: ${answer}`).toBe(true);
    return approach;
  });
}

/** A correction's record (R37 (c) as amended 2026-12-07): its command by its approach, its own seed, the build's request,
 * case and base, and its facts — its number and the build it corrects. */
function expectCorrectionRecord(
  props: BuildProps,
  record: Record<string, unknown>,
  png: Buffer,
  name: string,
  k: number,
  approach: string,
): void {
  const { id, reading, n } = props;
  const base = 'base' in reading ? reading.base : undefined;
  const command = approach === 'redraw' ? 'generate' : 'edit';
  expect(Object.keys(record), `${id}: ${name}'s record's fields, the engine's`).toEqual(
    recordKeys(command, base !== undefined, true),
  );
  expect(record['image_sha256'], `${id}: ${name}'s record names its image`).toBe(
    createHash('sha256').update(png).digest('hex'),
  );
  const facts = record['correction'] as Record<string, unknown> | undefined;
  expect(
    [record['command'], record['seed'], record['request'], record['case'], record['base'], facts?.['k'], facts?.['of']],
    `${id}: ${name}'s command, seed, request, case, base and correction facts`,
  ).toEqual([command, correctionSeed(n, k), commandText(flat(props.message)), reading.case, base, k, `b${String(n)}`]);
}

/** One message, one build: every record R7, R13, R27–R31 and R37 name, the reply's files read back, and its lines. */
export async function assertBuild(props: BuildProps): Promise<Build> {
  const { suite, id, n, message } = props;
  const b = `b${String(n)}`;
  const { looked, past, uploads, base } = await beforeSend(props);
  const started = Date.now();
  const sent = await suite.send(props.context, [...props.args], props.timeoutMs, { cwd: props.work });
  const ms = Date.now() - started;
  expect(sent.code, `${id}: ${sent.stderr.slice(-STDERR_TAIL)}`).toBe(0);
  const channel = props.channelOf?.(sent.stdout) ?? suite.channel;
  const transcript = parseTranscript(sent.stderr, channel);
  const texts = (from: string, to: string): string[] =>
    transcript.flatMap((e) => (e.type === 'internal' && e.from === from && e.to === to ? [e.text] : []));
  // Noted before anything is asserted, so a build that fails a check below leaves the next ones' expected lines right.
  const held = serverNotes.get(suite) ?? [];
  const noted = lookNotes(channel, texts('director-1', 'critic-1'), texts('critic-1', 'director-1'));
  serverNotes.set(suite, [...held, ...noted.flat()]);
  const read = await expectAnalysis(props, {
    ask: internalText(transcript, 'director-1', 'analyst-1') ?? '',
    answer: internalText(transcript, 'analyst-1', 'director-1') ?? '',
    past,
    uploads,
  });
  const command = generates(read.case) ? 'generate' : 'edit';
  // The director only directs (R37): the artist draws, makes each correction the writer chose, and finishes.
  const approaches = expectCorrections(
    id,
    n,
    command,
    texts('director-1', 'artist-1'),
    texts('artist-1', 'director-1'),
  );
  const corrections = approaches.map((_, i) => correctionName(n, i + 1));
  const { edits } = expectCalls(daemonLog(suite.home, sent.startedAt), props, approaches);
  const writerAsk = {
    ...expectedWriterAsk(props, read, base),
    notes: expectedNoteLines(held, [command], kindsHeld(itemKinds(read.items ?? []))),
  };
  const image = writerAsk.image;
  // A redo on another model with no change keeps its base's caption or instruction: no writer is consulted (R32).
  const kept = read.model === 'other' && (read.change ?? '').toLowerCase() === 'none';
  const asked = expectWriterAsks(id, texts('director-1', 'writer-1'), kept ? undefined : writerAsk, corrections.length);
  expectCorrectNotes(id, texts('director-1', 'writer-1'), held, noted);
  if (image !== undefined) expect(edits[0]?.pathsIn, `${id}: the user's edit reads ${image}`).toEqual([image]);
  const lines = analystLines(read);
  const looks = texts('director-1', 'critic-1');
  const lookConsult = looks[0] ?? '';
  expect(lookConsult, `${id}: the critic first looks at ${b}'s preview, with the analyst's reading`).toBe(
    criticConsult(b, message, consultRungs(lookConsult, b), lines, image),
  );
  // Every correction is looked at (R37 (c) as amended 2026-12-07): look i carries the i corrections made so far.
  expect(
    looks.map((t) => lookBodyOf(t).tries?.tried.length ?? 0),
    `${id}: the critic looked once more after each correction`,
  ).toEqual(Array.from({ length: corrections.length + 1 }, (_, i) => i));
  expect(lookAts(suite, channel) - looked, `${id}: one look_at per look`).toBe(corrections.length + 1);
  // The answer the build was made from: the second when the first could not be used.
  const writerAnswer = texts('writer-1', 'director-1')[asked - 1] ?? '';
  const keptShape = kept ? String(base?.record['aspect']) : undefined;
  const shape = image === undefined ? (keptShape ?? shapedCaption(writerAnswer)?.aspect) : undefined;
  // Every picture the build drew, in order, the headline last, then the headline's record (applications R109; one
  // record since release 0.2.11's gate: six pictures with theirs were 12 files, past the 10 a reply returns).
  const returned = returnedInOrder(sent.stdout, channel);
  const name = (returned.at(-1) ?? '').replace(/\.json$/, '');
  const drawn = [b, ...corrections];
  expect(returned, `${id}: the reply's files, every picture drawn, the headline last`).toEqual([
    ...[...drawn.filter((d) => d !== name), name].map((d) => `${d}.png`),
    `${name}.json`,
  ]);
  const dir = join(props.work, 'asha-files', channel);
  const png = await readFile(join(dir, `${name}.png`));
  const record = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8')) as Record<string, unknown>;
  const k = corrections.indexOf(name) + 1;
  if (k === 0)
    expectRecord(props, record, png, {
      ...(image === undefined ? {} : { source: image }),
      shape,
      seed: base === undefined ? n : base.seed,
    });
  else expectCorrectionRecord(props, record, png, name, k, approaches[k - 1] ?? '');
  const criticAnswers = texts('critic-1', 'director-1');
  const criticAnswer = criticAnswers.at(-1) ?? '';
  const verdict = verdictWord(criticAnswer, read.items ?? []);
  const { reply, rung } = await expectReply(props, {
    stdout: sent.stdout,
    read,
    image,
    base,
    kept,
    lookConsult,
    writerAnswer,
    criticAnswer,
    corrections,
    headline: name,
    record,
  });
  return {
    name,
    edited: name !== b,
    corrections,
    record,
    png,
    ms,
    verdict,
    channel,
    shape,
    image,
    analysis: lines,
    rung: rung ?? '(the critic consult names no rung)',
    reply,
  };
}

/** The channel root's file names, from inside the director's container (every member mounts the space at /channel). */
export async function channelRoot(suite: AgentSuite, channel = suite.channel): Promise<string[]> {
  const container = containerOf(suite.home, channel, 'director-1');
  const { stdout } = await run('docker', ['exec', container, 'find', '/channel', '-maxdepth', '1', '-type', 'f'], {
    env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
    timeout: DOCKER_MS,
    killSignal: 'SIGKILL',
  });
  return stdout
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.slice('/channel/'.length))
    .sort(byCodeUnit);
}

/** Puts a file at the channel root, from the host, through the director's container (every member mounts the space at
 * /channel): an eval's fixture picture for a member to look at (evals/image-correction). */
export async function putChannelFile(
  suite: AgentSuite,
  from: string,
  name: string,
  channel = suite.channel,
): Promise<void> {
  const container = containerOf(suite.home, channel, 'director-1');
  await run('docker', ['cp', from, `${container}:/channel/${name}`], {
    env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
    timeout: DOCKER_MS,
    killSignal: 'SIGKILL',
  });
}

/** One file at the channel root, its bytes, from inside the director's container: what the reply does not return
 * (a build's preview, its first record after an edit). */
export async function channelFile(suite: AgentSuite, name: string, channel = suite.channel): Promise<Buffer> {
  const container = containerOf(suite.home, channel, 'director-1');
  const { stdout } = await run('docker', ['exec', container, 'cat', `/channel/${name}`], {
    env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
    timeout: DOCKER_MS,
    killSignal: 'SIGKILL',
    encoding: 'buffer',
    maxBuffer: FILE_MAX_BYTES,
  });
  return stdout;
}

/**
 * The files builds 1..k write at the channel root — each build's three and each correction's three, the commands'; and,
 * for a build that went into the correction loop, the director's note of the picture shown, `b<n>-shown.json` (R48 (i):
 * written when the build was corrected, stopped, or last asked to revise or redraw, as its `corrected` says).
 */
export function commandFiles(builds: readonly Build[]): string[] {
  return builds
    .flatMap((build, i) => [
      ...[`b${String(i + 1)}`, ...build.corrections].flatMap((d) => [`${d}.png`, `${d}-preview.png`, `${d}.json`]),
      ...(build.corrections.length > 0 || build.verdict === 'REVISE' || build.verdict === 'REDRAW'
        ? [`b${String(i + 1)}-shown.json`]
        : []),
    ])
    .sort(byCodeUnit);
}
